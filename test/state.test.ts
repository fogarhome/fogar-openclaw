import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  FogarState,
  MAX_AUDIENCES,
  MAX_TOOLS,
  MAX_WAITERS,
  MAX_WAIT_MS,
  OFFLINE_AFTER_MS,
} from "../src/state.js";

const tool = (name: string, extra: Record<string, unknown> = {}) => ({
  name,
  description: `desc ${name}`,
  input_schema: { type: "object", properties: {} },
  timeout_s: 20,
  online: true,
  visibility: "household",
  ...extra,
});

const catalog = {
  tools: [
    tool("tv_state"),
    tool("tv_netflix", { visibility: "person:u1" }),
    tool("tv_power", { online: false }),
    tool("tv_toast", { timeout_s: 1 }),
  ],
  audiences: { "agent:main:fogar-home": "household", "agent:main:fogar-u1": "person:u1" },
};

const req = (tool = "tv_state", sessionKey = "agent:main:fogar-home") => ({
  toolCallId: "tc1",
  tool,
  args: { secret: "no a los logs" },
  sessionKey,
  agentId: "main",
  runId: "run1",
});

/** Un poll abierto que se queda esperando: el gateway está vivo. */
function openPoll(state: FogarState, signal?: AbortSignal) {
  return state.nextCall(MAX_WAIT_MS, signal);
}

describe("FogarState", () => {
  let state: FogarState;
  beforeEach(() => {
    vi.useFakeTimers();
    state = new FogarState();
  });
  afterEach(() => {
    state.close();
    vi.useRealTimers();
  });

  describe("tool factory filter", () => {
    beforeEach(() => {
      expect(state.setCatalog(catalog)).toBe(true);
      void openPoll(state);
    });

    it("no audience → nothing", () => {
      expect(state.toolsFor("agent:main:telegram")).toEqual([]);
      expect(state.toolsFor(undefined)).toEqual([]);
    });

    it("household → only household, online", () => {
      expect(state.toolsFor("agent:main:fogar-home").map((t) => t.name)).toEqual([
        "tv_state",
        "tv_toast",
      ]);
    });

    it("person → theirs and the household's", () => {
      expect(state.toolsFor("agent:main:fogar-u1").map((t) => t.name)).toEqual([
        "tv_state",
        "tv_netflix",
        "tv_toast",
      ]);
    });

    it("offline tool is never offered", () => {
      const names = state.toolsFor("agent:main:fogar-u1").map((t) => t.name);
      expect(names).not.toContain("tv_power");
    });

    it("ha_* tools, as the gateway sends them, are offered in every Fogar conversation", () => {
      const ha = tool("ha_act", { timeout_s: 15, level: "operate", check: true });
      expect(state.setCatalog({ ...catalog, tools: [...catalog.tools, ha] })).toBe(true);
      expect(state.toolsFor("agent:main:fogar-home").map((t) => t.name)).toContain("ha_act");
      expect(state.toolsFor("agent:main:fogar-u1").map((t) => t.name)).toContain("ha_act");
      expect(state.toolsFor("agent:main:telegram")).toEqual([]);
    });

    it("ui_show is gone: an old gateway that still sends it is ignored", () => {
      const ui = tool("ui_show", { timeout_s: 5, level: "read" });
      expect(state.setCatalog({ ...catalog, tools: [...catalog.tools, ui] })).toBe(true);
      expect(state.toolsFor("agent:main:fogar-home").map((t) => t.name)).not.toContain("ui_show");
    });

    it("`check` is parsed; a flag present but unreadable counts as true (fails closed)", () => {
      const home = "agent:main:fogar-home";
      const checked = (extra: Record<string, unknown>) => {
        expect(state.setCatalog({ tools: [tool("ha_act", extra)], audiences: catalog.audiences })).toBe(true);
        void openPoll(state);
        return state.toolFor(home, "ha_act")?.check;
      };
      expect(checked({})).toBeUndefined();
      expect(checked({ check: false })).toBe(false);
      expect(checked({ check: true, future_field: 1 })).toBe(true);
      expect(checked({ check: "yes" })).toBe(true);
    });

    it("unknown names from the gateway are ignored", () => {
      expect(state.setCatalog({ tools: [tool("ha_light")], audiences: {} })).toBe(true);
      expect(state.toolsFor("agent:main:fogar-home")).toEqual([]);
    });
  });

  describe("tool level (techo operate del agente)", () => {
    const home = "agent:main:fogar-home";
    const offered = (levels: Record<string, unknown>) => {
      const tools = Object.entries(levels).map(([n, level]) => tool(n, levelOf(level)));
      expect(state.setCatalog({ tools, audiences: catalog.audiences })).toBe(true);
      void openPoll(state);
      return state.toolsFor(home).map((t) => t.name);
    };
    // `undefined` = el gateway no manda `level` (≤ 5.3)
    const levelOf = (level: unknown) => (level === undefined ? {} : { level });

    it("no level (gateway ≤ 5.3) → offered as before", () => {
      expect(offered({ tv_state: undefined, tv_toast: undefined })).toEqual(["tv_state", "tv_toast"]);
    });

    it("read and operate → offered", () => {
      expect(offered({ tv_state: "read", tv_toast: "operate" })).toEqual(["tv_state", "tv_toast"]);
    });

    it("sensitive is offered (behind an approval); manage and unknown levels never (fail closed)", () => {
      expect(
        offered({
          tv_state: "read",
          tv_screenshot: "sensitive",
          tv_admin_link: "manage",
          tv_key: "root",
          tv_type: "OPERATE",
          tv_click_at: 3,
          tv_close: null,
        }),
      ).toEqual(["tv_state", "tv_screenshot"]);
    });

    it("a manage entry does not hide a later operate one of the same name", () => {
      expect(
        state.setCatalog({
          tools: [tool("tv_state", { level: "manage" }), tool("tv_state", { level: "operate" })],
          audiences: catalog.audiences,
        }),
      ).toBe(true);
      void openPoll(state);
      expect(state.toolsFor(home).map((t) => t.level)).toEqual(["operate"]);
    });

    it("toolFor: the tool as offered to that session, or nothing", () => {
      state.setCatalog({
        tools: [tool("tv_state", { level: "sensitive" }), tool("tv_key", { level: "manage" })],
        audiences: catalog.audiences,
      });
      void openPoll(state);
      expect(state.toolFor(home, "tv_state")?.level).toBe("sensitive");
      expect(state.toolFor(home, "tv_key")).toBeUndefined();
      expect(state.toolFor("agent:main:other", "tv_state")).toBeUndefined();
      expect(state.toolFor(undefined, "tv_state")).toBeUndefined();
    });
  });

  it("no poll for 61 s → nothing offered", async () => {
    state.setCatalog(catalog);
    const poll = state.nextCall(1000);
    await vi.advanceTimersByTimeAsync(1000);
    expect(await poll).toEqual({ call: null });
    expect(state.toolsFor("agent:main:fogar-home")).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(OFFLINE_AFTER_MS + 1000);
    expect(state.toolsFor("agent:main:fogar-home")).toEqual([]);
  });

  it("an open long poll keeps the gateway alive past 60 s", async () => {
    state.setCatalog(catalog);
    void openPoll(state);
    await vi.advanceTimersByTimeAsync(MAX_WAIT_MS - 1);
    expect(state.toolsFor("agent:main:fogar-home")).toHaveLength(2);
  });

  it("rejects a malformed catalog and keeps the previous one", () => {
    state.setCatalog(catalog);
    void openPoll(state);
    for (const bad of [
      null,
      [],
      { tools: "x", audiences: {} },
      { tools: [tool("tv_state", { timeout_s: 0 })], audiences: {} },
      { tools: [tool("tv_state", { timeout_s: 61 })], audiences: {} },
      { tools: [tool("tv_state", { input_schema: [] })], audiences: {} },
      { tools: [tool("tv_state", { online: "yes" })], audiences: {} },
      { tools: [], audiences: { k: 1 } },
      { tools: [] },
    ]) {
      expect(state.setCatalog(bad)).toBe(false);
    }
    expect(state.toolsFor("agent:main:fogar-home")).toHaveLength(2);
  });

  it("rejects a whole catalog over the limits (tools, audiences)", () => {
    state.setCatalog(catalog);
    void openPoll(state);
    const many = Array.from({ length: MAX_TOOLS + 1 }, () => tool("tv_state"));
    expect(state.setCatalog({ tools: many, audiences: {} })).toBe(false);
    const audiences = Object.fromEntries(
      Array.from({ length: MAX_AUDIENCES + 1 }, (_, i) => [`agent:main:s${i}`, "household"]),
    );
    expect(state.setCatalog({ tools: [], audiences })).toBe(false);
    expect(state.toolsFor("agent:main:fogar-home")).toHaveLength(2);
    // en el límite exacto vale
    expect(state.setCatalog({ tools: many.slice(1), audiences: {} })).toBe(true);
  });

  it("duplicate names are offered once (the first that applies)", () => {
    expect(
      state.setCatalog({
        tools: [
          tool("tv_state", { visibility: "person:u1", description: "suya" }),
          tool("tv_state", { description: "hogar" }),
          tool("tv_state", { description: "otra" }),
        ],
        audiences: catalog.audiences,
      }),
    ).toBe(true);
    void openPoll(state);
    expect(state.toolsFor("agent:main:fogar-home").map((t) => t.description)).toEqual(["hogar"]);
    expect(state.toolsFor("agent:main:fogar-u1").map((t) => t.description)).toEqual(["suya"]);
  });

  it("at most MAX_WAITERS long polls wait; the rest answer at once with no call", async () => {
    const open = Array.from({ length: MAX_WAITERS }, () => openPoll(state));
    let extraDone = false;
    const extra = openPoll(state).then((r) => ((extraDone = true), r));
    await vi.advanceTimersByTimeAsync(0);
    expect(extraDone).toBe(true);
    expect(await extra).toEqual({ call: null });
    // las que esperan siguen recibiendo llamadas (la más reciente primero)
    const pending = state.call(req(), 20);
    const { call } = await open[MAX_WAITERS - 1];
    expect(call?.tool).toBe("tv_state");
    state.result({ callId: call!.callId, ok: true, result: 1 });
    expect(await pending).toEqual({ ok: true, result: 1 });
  });

  it("nextCall caps waitMs at MAX_WAIT_MS (25 s: fits OpenClaw's 60 s reload drain)", async () => {
    expect(MAX_WAIT_MS).toBeLessThanOrEqual(25_000);
    const poll = state.nextCall(10 * 60_000);
    let done = false;
    void poll.then(() => (done = true));
    await vi.advanceTimersByTimeAsync(MAX_WAIT_MS);
    expect(done).toBe(true);
  });

  it("execute resolved by fogar.result", async () => {
    state.setCatalog(catalog);
    const poll = openPoll(state);
    const pending = state.call(req(), 20);
    const { call } = await poll;
    expect(call).toMatchObject({
      toolCallId: "tc1",
      tool: "tv_state",
      args: { secret: "no a los logs" },
      sessionKey: "agent:main:fogar-home",
      agentId: "main",
      runId: "run1",
    });
    expect(state.result({ callId: call!.callId, ok: true, result: { power: "on" } })).toBe("ok");
    expect(await pending).toEqual({ ok: true, result: { power: "on" } });
  });

  it("a queued call waits for the next poll", async () => {
    state.setCatalog(catalog);
    const first = openPoll(state);
    const a = state.call(req(), 20);
    const callA = (await first).call!;
    const b = state.call(req("tv_toast"), 20);
    const callB = (await state.nextCall(1000)).call!;
    expect(callB.tool).toBe("tv_toast");
    state.result({ callId: callB.callId, ok: false, error: "device_error", code: "no_screen" });
    state.result({ callId: callA.callId, ok: true, result: 1 });
    expect(await b).toEqual({ ok: false, error: "device_error", code: "no_screen" });
    expect(await a).toEqual({ ok: true, result: 1 });
  });

  it("a call resolves only once; unknown ids are refused", async () => {
    const poll = openPoll(state);
    const pending = state.call(req(), 20);
    const { call } = await poll;
    expect(state.result({ callId: call!.callId, ok: true, result: "a" })).toBe("ok");
    expect(state.result({ callId: call!.callId, ok: true, result: "b" })).toBe("unknown");
    expect(state.result({ callId: "nope", ok: true, result: "c" })).toBe("unknown");
    expect(await pending).toEqual({ ok: true, result: "a" });
  });

  it("validates fogar.result at the boundary", async () => {
    const poll = openPoll(state);
    const pending = state.call(req(), 20);
    const id = (await poll).call!.callId;
    for (const bad of [
      null,
      { callId: 1, ok: true },
      { callId: id },
      { callId: id, ok: "true" },
      { callId: id, ok: false },
      { callId: id, ok: false, error: "Boom! stack trace" },
    ]) {
      expect(state.result(bad)).toBe("invalid");
    }
    // un code raro se descarta, el error vale
    expect(state.result({ callId: id, ok: false, error: "device_error", code: "x y" })).toBe("ok");
    expect(await pending).toEqual({ ok: false, error: "device_error" });
  });

  it("timeout at timeout_s + 5 s", async () => {
    void openPoll(state);
    const pending = state.call(req("tv_toast"), 1);
    let settled = false;
    void pending.then(() => (settled = true));
    await vi.advanceTimersByTimeAsync(5999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await pending).toEqual({ ok: false, error: "timeout" });
  });

  describe("call checks", () => {
    it("go out on the same queue, flagged kind: check, and are answered by fogar.result", async () => {
      const poll = openPoll(state);
      const pending = state.check(req("ha_act"));
      const { call } = await poll;
      expect(call).toEqual({ ...req("ha_act"), callId: expect.any(String), kind: "check" });
      expect(state.result({ callId: call!.callId, ok: true, result: { decision: "allow" } })).toBe("ok");
      expect(await pending).toEqual({ ok: true, result: { decision: "allow" } });
      // a normal call carries no kind
      const poll2 = openPoll(state);
      void state.call(req("tv_state"), 20);
      expect((await poll2).call).not.toHaveProperty("kind");
    });

    it("give up after 10 s with timeout, and release the slot", async () => {
      const poll = openPoll(state);
      const pending = state.check(req("ha_act"));
      const id = (await poll).call!.callId;
      await vi.advanceTimersByTimeAsync(9999);
      let settled = false;
      void pending.then(() => (settled = true));
      await vi.advanceTimersByTimeAsync(0);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(await pending).toEqual({ ok: false, error: "timeout" });
      expect(state.result({ callId: id, ok: true, result: { decision: "allow" } })).toBe("unknown");
    });

    it("close, a lost gateway and an abort never leave one pending", async () => {
      expect(await state.check(req("ha_act"))).toEqual({ ok: false, error: "fogar_unavailable" });
      void openPoll(state);
      const closed = state.check(req("ha_act"));
      state.close();
      expect(await closed).toEqual({ ok: false, error: "timeout" }); // delivered: blocks all the same
      const ac = new AbortController();
      void state.nextCall(MAX_WAIT_MS);
      const aborted = state.check(req("ha_act"), ac.signal);
      ac.abort(new Error("cancelled"));
      await expect(aborted).rejects.toThrow("cancelled");
      expect(state.queued()).toBe(0);
    });
  });

  it("a late result after the timeout is refused", async () => {
    const poll = openPoll(state);
    const pending = state.call(req("tv_toast"), 1);
    const id = (await poll).call!.callId;
    await vi.advanceTimersByTimeAsync(6000);
    expect(await pending).toEqual({ ok: false, error: "timeout" });
    expect(state.result({ callId: id, ok: true, result: 1 })).toBe("unknown");
  });

  it("fogar_unavailable without gateway", async () => {
    expect(await state.call(req(), 20)).toEqual({ ok: false, error: "fogar_unavailable" });
    const poll = state.nextCall(1000);
    await vi.advanceTimersByTimeAsync(1000);
    await poll;
    await vi.advanceTimersByTimeAsync(OFFLINE_AFTER_MS + 1);
    expect(await state.call(req(), 20)).toEqual({ ok: false, error: "fogar_unavailable" });
  });

  it("gateway lost with calls queued: none hangs (Review Focus 2)", async () => {
    const poll = openPoll(state);
    const delivered = state.call(req(), 60);
    const deliveredId = (await poll).call!.callId;
    // el gateway ya no vuelve a esperar (se reinicia): lo nuevo queda en cola
    const queued1 = state.call(req("tv_toast"), 60);
    const queued2 = state.call(req("tv_power"), 60);
    expect(state.queued()).toBe(2);
    await vi.advanceTimersByTimeAsync(OFFLINE_AFTER_MS + 1);
    expect(await queued1).toEqual({ ok: false, error: "fogar_unavailable" });
    expect(await queued2).toEqual({ ok: false, error: "fogar_unavailable" });
    expect(state.queued()).toBe(0);
    // lo ya entregado acaba en timeout_s + 5 s y su resultado tardío se rechaza
    await vi.advanceTimersByTimeAsync(4999);
    expect(await delivered).toEqual({ ok: false, error: "timeout" });
    expect(state.result({ callId: deliveredId, ok: true, result: 1 })).toBe("unknown");
  });

  it("a dropped long poll (its signal aborts) means the gateway is gone at once", async () => {
    state.setCatalog(catalog);
    const conn = new AbortController();
    const poll = openPoll(state, conn.signal);
    expect(state.toolsFor("agent:main:fogar-home")).toHaveLength(2);
    conn.abort();
    expect(await poll).toEqual({ call: null });
    expect(state.toolsFor("agent:main:fogar-home")).toEqual([]);
    expect(await state.call(req(), 20)).toEqual({ ok: false, error: "fogar_unavailable" });
    // vuelve: otra espera y todo sigue
    void openPoll(state);
    expect(state.toolsFor("agent:main:fogar-home")).toHaveLength(2);
  });

  it("two polls on one connection that closes: lost at once, the queue drains, no listener left", async () => {
    state.setCatalog(catalog);
    const conn = new AbortController();
    const add = vi.spyOn(conn.signal, "addEventListener");
    const remove = vi.spyOn(conn.signal, "removeEventListener");
    const a = openPoll(state, conn.signal);
    const b = openPoll(state, conn.signal);
    conn.abort();
    expect(await a).toEqual({ call: null });
    expect(await b).toEqual({ call: null });
    expect(state.toolsFor("agent:main:fogar-home")).toEqual([]);
    expect(await state.call(req(), 20)).toEqual({ ok: false, error: "fogar_unavailable" });
    expect(add).toHaveBeenCalledTimes(2);
    expect(remove).toHaveBeenCalledTimes(2);
  });

  it("many polls on one long-lived connection leave no listener behind", async () => {
    const conn = new AbortController();
    let live = 0;
    const add = conn.signal.addEventListener.bind(conn.signal);
    const remove = conn.signal.removeEventListener.bind(conn.signal);
    conn.signal.addEventListener = ((...a: Parameters<typeof add>) => (live++, add(...a))) as typeof add;
    conn.signal.removeEventListener = ((...a: Parameters<typeof remove>) => (live--, remove(...a))) as typeof remove;
    for (let i = 0; i < 100; i++) {
      const second = state.nextCall(MAX_WAIT_MS, conn.signal); // ends by its own timer
      const first = state.nextCall(1000, conn.signal); // the newest: ends with a call
      const done = state.call(req(), 20);
      const { call } = await first;
      expect(state.result({ callId: call!.callId, ok: true })).toBe("ok");
      await done;
      await vi.advanceTimersByTimeAsync(MAX_WAIT_MS);
      expect(await second).toEqual({ call: null });
    }
    expect(live).toBe(0);
  });

  it("a poll whose connection is already closed: no wait, no queued call taken, no liveness", async () => {
    state.setCatalog(catalog);
    await state.nextCall(0); // the gateway was here: a call gets queued
    const pending = state.call(req(), 60);
    expect(state.queued()).toBe(1);
    const conn = new AbortController();
    conn.abort();
    await vi.advanceTimersByTimeAsync(OFFLINE_AFTER_MS - 1000);
    expect(await state.nextCall(MAX_WAIT_MS, conn.signal)).toEqual({ call: null });
    expect(state.queued()).toBe(1); // the call stays for a live poll
    // and the dead request did not count as a poll: offline at 60 s from the last real one
    await vi.advanceTimersByTimeAsync(1001);
    expect(state.toolsFor("agent:main:fogar-home")).toEqual([]);
    expect(await pending).toEqual({ ok: false, error: "fogar_unavailable" });
  });

  it("one dropped poll is not a loss while the other is open", async () => {
    state.setCatalog(catalog);
    const a = new AbortController();
    void openPoll(state, a.signal);
    void openPoll(state);
    a.abort();
    expect(state.toolsFor("agent:main:fogar-home")).toHaveLength(2);
  });

  it("abort by signal removes the call from the queue", async () => {
    const poll = state.nextCall(1000);
    await vi.advanceTimersByTimeAsync(1000);
    await poll; // sin espera abierta, pero vivo
    const ctl = new AbortController();
    const pending = state.call(req(), 20, ctl.signal);
    expect(state.queued()).toBe(1);
    ctl.abort();
    await expect(pending).rejects.toThrow();
    expect(state.queued()).toBe(0);
    expect((await state.nextCall(0)).call).toBeNull();
  });

  it("abort of a call already delivered: a late result is unknown", async () => {
    const poll = openPoll(state);
    const ctl = new AbortController();
    const pending = state.call(req(), 20, ctl.signal);
    const id = (await poll).call!.callId;
    ctl.abort();
    await expect(pending).rejects.toThrow();
    expect(state.result({ callId: id, ok: true, result: 1 })).toBe("unknown");
  });

  it("two open polls get two calls, the newest poll first", async () => {
    const first = openPoll(state);
    const second = openPoll(state);
    void state.call(req("tv_state"), 20);
    void state.call(req("tv_toast"), 20);
    expect((await second).call?.tool).toBe("tv_state");
    expect((await first).call?.tool).toBe("tv_toast");
    expect(state.queued()).toBe(0);
  });

  it("a rejected catalog leaves the audiences as they were", () => {
    state.setCatalog(catalog);
    void openPoll(state);
    // forma válida de audiencias que daría acceso a otra conversación, pero una herramienta mala
    expect(
      state.setCatalog({
        tools: [tool("tv_state", { timeout_s: 0 })],
        audiences: { "agent:main:telegram": "household" },
      }),
    ).toBe(false);
    expect(state.toolsFor("agent:main:telegram")).toEqual([]);
    expect(state.toolsFor("agent:main:fogar-u1").map((t) => t.name)).toContain("tv_netflix");
  });

  it("an already aborted signal never queues", async () => {
    void openPoll(state);
    const ctl = new AbortController();
    ctl.abort();
    await expect(state.call(req(), 20, ctl.signal)).rejects.toThrow();
    expect(state.queued()).toBe(0);
  });

  describe("a new instance asks a catalogAware gateway for its catalog (reload handover)", () => {
    it("the first poll without a catalog answers at once with needCatalog", async () => {
      expect(await state.nextCall(MAX_WAIT_MS, undefined, true)).toEqual({ call: null, needCatalog: true });
    });

    it("later polls wait as usual but keep the flag: a rejected catalog never loops", async () => {
      await state.nextCall(MAX_WAIT_MS, undefined, true);
      expect(state.setCatalog({ tools: "no" })).toBe(false);
      let done = false;
      const poll = state.nextCall(MAX_WAIT_MS, undefined, true).then((r) => ((done = true), r));
      await vi.advanceTimersByTimeAsync(MAX_WAIT_MS - 1);
      expect(done).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(await poll).toEqual({ call: null, needCatalog: true });
    });

    it("once the catalog arrives the flag is gone", async () => {
      await state.nextCall(MAX_WAIT_MS, undefined, true);
      expect(state.setCatalog(catalog)).toBe(true);
      const poll = state.nextCall(MAX_WAIT_MS, undefined, true);
      await vi.advanceTimersByTimeAsync(MAX_WAIT_MS);
      expect(await poll).toEqual({ call: null });
    });

    it("a gateway that does not say catalogAware sees exactly what it saw before", async () => {
      const poll = state.nextCall(MAX_WAIT_MS);
      let done = false;
      void poll.then(() => (done = true));
      await vi.advanceTimersByTimeAsync(0);
      expect(done).toBe(false);
      await vi.advanceTimersByTimeAsync(MAX_WAIT_MS);
      expect(await poll).toEqual({ call: null });
    });

    it("a queued call goes out at once, flagged", async () => {
      await state.nextCall(0); // el gateway está vivo: la llamada se encola
      void state.call(req(), 20).catch(() => undefined);
      const r = await state.nextCall(MAX_WAIT_MS, undefined, true);
      expect(r.call?.tool).toBe("tv_state");
      expect(r.needCatalog).toBe(true);
    });

    it("an aborted poll does not spend the immediate ask", async () => {
      const ctl = new AbortController();
      ctl.abort();
      await state.nextCall(MAX_WAIT_MS, ctl.signal, true);
      expect(await state.nextCall(MAX_WAIT_MS, undefined, true)).toEqual({ call: null, needCatalog: true });
    });

    it("carry: a new instance starts with the last valid catalog and poll time", () => {
      const carry = {};
      const first = new FogarState(carry);
      expect(first.setCatalog(catalog)).toBe(true);
      void first.nextCall(0);
      first.close();
      const second = new FogarState(carry);
      expect(second.toolsFor("agent:main:fogar-home").map((t) => t.name)).toEqual(["tv_state", "tv_toast"]);
      second.close();
    });

    it("carry: a rejected catalog never replaces the carried one", () => {
      const carry: { catalog?: unknown } = {};
      const first = new FogarState(carry);
      first.setCatalog(catalog);
      first.setCatalog({ tools: "no" });
      expect(carry.catalog).toBe(catalog);
      first.close();
    });

    it("close is idempotent (onDispose and the service stop may both run)", async () => {
      state.setCatalog(catalog);
      const poll = openPoll(state);
      const pending = state.call(req(), 20);
      const { call } = await poll;
      state.close();
      state.close();
      expect(await pending).toEqual({ ok: false, error: "timeout" }); // delivered: maybe done
      expect(state.result({ callId: call!.callId, ok: true })).toBe("unknown");
    });
  });
});
