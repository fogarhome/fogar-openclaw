import { afterEach, describe, expect, it, vi } from "vitest";
import entry, {
  APPROVAL_TIMEOUT_MS,
  AUTOMATIONS_BLOCK_REASON,
  CAPABILITIES,
  CARRY_KEY,
  SESSION_TOOLS,
  registerFogar,
} from "../src/index.js";
import { ALL_NAMES, FAMILIES, PLUGIN_VERSION } from "../src/families.js";
import { FogarState } from "../src/state.js";

type Handler = (opts: {
  params: Record<string, unknown>;
  respond: (...a: unknown[]) => void;
  signal?: AbortSignal;
  client: unknown;
}) => unknown;

/** El id de dispositivo de OpenClaw del gateway (SHA-256 en hex de su clave pública). */
const GW = "a".repeat(64);
const gatewayClient = (deviceId: string | null = GW) => ({
  connect: { client: { id: "gateway-client", mode: "backend" }, device: deviceId ? { id: deviceId } : undefined },
});

/** `managed: false` is a host without a managed instance: no `api.lifecycle`. */
function fakeApi(pluginConfig: Record<string, unknown> = { gatewayDeviceId: GW }, { managed = true } = {}) {
  const methods = new Map<string, { handler: Handler; opts: Record<string, unknown> }>();
  const tools: { factory: (ctx: Record<string, unknown>) => unknown; opts: Record<string, unknown> }[] = [];
  const services: { id: string; start: () => void; stop?: () => void }[] = [];
  const disposers: (() => void)[] = [];
  type Hook = (event: Record<string, unknown>, ctx: Record<string, unknown>) => unknown;
  const hooks: { name: string; handler: Hook; opts: Record<string, unknown> }[] = [];
  const api = {
    pluginConfig,
    on: (name: string, handler: Hook, opts: Record<string, unknown>) => hooks.push({ name, handler, opts }),
    ...(managed && { lifecycle: { onDispose: (fn: () => void) => (disposers.push(fn), () => undefined) } }),
    registerGatewayMethod: (name: string, handler: Handler, opts: Record<string, unknown>) =>
      methods.set(name, { handler, opts }),
    registerTool: (factory: (ctx: Record<string, unknown>) => unknown, opts: Record<string, unknown>) =>
      tools.push({ factory, opts }),
    registerService: (service: { id: string; start: () => void; stop?: () => void }) => services.push(service),
  };
  /** Llama a un método como lo haría OpenClaw: devuelve [ok, payload, error] cuando llega la
   * respuesta, sea por `respond` (también más tarde) o por el valor devuelto si no es undefined. */
  const call = (
    name: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
    client: unknown = gatewayClient(),
  ) =>
    new Promise<unknown[]>((resolve, reject) => {
      let responded = false;
      const respond = (...a: unknown[]) => {
        if (!responded) resolve(a);
        responded = true;
      };
      let value: unknown;
      try {
        value = methods.get(name)!.handler({ params, signal, client, respond });
      } catch (e) {
        reject(e);
        return;
      }
      Promise.resolve(value).then((v) => {
        if (!responded && v !== undefined) respond(true, v);
      }, reject);
    });
  return { api, methods, tools, services, disposers, hooks, call };
}

const catalog = {
  tools: [
    {
      name: "tv_netflix",
      description: "Netflix",
      input_schema: { type: "object", properties: { action: { type: "string" } } },
      timeout_s: 20,
      online: true,
      visibility: "household",
    },
  ],
  audiences: { "agent:main:fogar-home": "household" },
};

describe("plugin fogar", () => {
  let state: FogarState | undefined;
  afterEach(() => {
    state?.close();
    // Lo que hereda una instancia al recargar vive en el proceso: no debe pasar de un test a otro.
    delete (globalThis as Record<symbol, unknown>)[CARRY_KEY];
  });

  it("entry id is fogar", () => {
    expect(entry.id).toBe("fogar");
  });

  it("registers the four methods with operator.write and the tool factory with every name", () => {
    const f = fakeApi();
    state = registerFogar(f.api as never);
    expect([...f.methods.keys()].sort()).toEqual([
      "fogar.catalog",
      "fogar.hello",
      "fogar.nextCall",
      "fogar.result",
    ]);
    for (const { opts } of f.methods.values()) expect(opts.scope).toBe("operator.write");
    expect(f.tools).toHaveLength(1);
    expect(f.tools[0].opts.names).toEqual(ALL_NAMES);
  });

  it("the service stop closes the state: a call already delivered ends with timeout", async () => {
    vi.useFakeTimers();
    try {
      const f = fakeApi();
      state = registerFogar(f.api as never);
      expect(f.services.map((s) => s.id)).toEqual(["fogar"]);
      await f.call("fogar.catalog", catalog);
      const poll = f.call("fogar.nextCall", { waitMs: 55_000 });
      const [tool] = f.tools[0].factory({ sessionKey: "agent:main:fogar-home" }) as {
        execute: (id: string, params: unknown) => Promise<{ details: unknown }>;
      }[];
      const running = tool.execute("tc1", {});
      await poll;
      f.services[0].stop!();
      expect((await running).details).toEqual({ ok: false, error: "timeout" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("onDispose closes the state too (reload handover), and a later service stop is harmless", async () => {
    vi.useFakeTimers();
    try {
      const f = fakeApi();
      state = registerFogar(f.api as never);
      expect(f.disposers).toHaveLength(1);
      await f.call("fogar.catalog", catalog);
      const poll = f.call("fogar.nextCall", { waitMs: 55_000 });
      const [tool] = f.tools[0].factory({ sessionKey: "agent:main:fogar-home" }) as {
        execute: (id: string, params: unknown) => Promise<{ details: unknown }>;
      }[];
      const running = tool.execute("tc1", {});
      await poll;
      f.disposers[0]();
      f.services[0].stop!();
      expect((await running).details).toEqual({ ok: false, error: "timeout" });
    } finally {
      vi.useRealTimers();
    }
  });

  describe("long waits and reload (managed instance)", () => {
    type Exec = { execute: (id: string, params: unknown) => Promise<{ details: unknown }> };
    const home = { sessionKey: "agent:main:fogar-home" };
    /** Calls the nextCall handler directly: what it returns and what it sent through `respond`. */
    const open = (
      f: ReturnType<typeof fakeApi>,
      params: Record<string, unknown>,
      { connectionSignal, signal }: { connectionSignal?: AbortSignal; signal?: AbortSignal } = {},
    ) => {
      const responses: unknown[][] = [];
      const returned = f.methods.get("fogar.nextCall")!.handler({
        params,
        ...(signal && { signal }),
        client: { ...gatewayClient(), ...(connectionSignal && { connectionSignal }) },
        respond: (...a: unknown[]) => responses.push(a),
      });
      return { returned, responses };
    };

    it("the handler returns at once (nothing admitted for OpenClaw to wait on) and answers through respond", async () => {
      vi.useFakeTimers();
      try {
        const f = fakeApi();
        state = registerFogar(f.api as never);
        await f.call("fogar.catalog", catalog);
        const wait = open(f, { waitMs: 25_000 });
        expect(wait.returned).toBeUndefined();
        expect(state.gatewayAlive()).toBe(true);
        const [tool] = f.tools[0].factory(home) as Exec[];
        const running = tool.execute("tc1", { action: "open" });
        await vi.advanceTimersByTimeAsync(0);
        expect(wait.responses).toHaveLength(1);
        const [ok, payload] = wait.responses[0] as [boolean, { call: Record<string, unknown> }];
        expect(ok).toBe(true);
        expect(payload.call).toMatchObject({ toolCallId: "tc1", tool: "tv_netflix", args: { action: "open" } });
        // a delivered call is answered as before
        expect(await f.call("fogar.result", { callId: payload.call.callId, ok: true, result: 1 })).toEqual([
          true,
          { ok: true },
        ]);
        expect((await running).details).toEqual({ ok: true, result: 1 });
      } finally {
        vi.useRealTimers();
      }
    });

    it("an idle wait still ends with { call: null } after its waitMs", async () => {
      vi.useFakeTimers();
      try {
        const f = fakeApi();
        state = registerFogar(f.api as never);
        const wait = open(f, { waitMs: 25_000 });
        await vi.advanceTimersByTimeAsync(24_999);
        expect(wait.responses).toEqual([]);
        await vi.advanceTimersByTimeAsync(1);
        expect(wait.responses).toEqual([[true, { call: null }]]);
      } finally {
        vi.useRealTimers();
      }
    });

    it("a queued call or a catalog request is answered through respond too, with the same payload", async () => {
      const f = fakeApi();
      state = registerFogar(f.api as never);
      const ask = open(f, { waitMs: 25_000, catalogAware: true });
      await Promise.resolve();
      expect(ask.responses).toEqual([[true, { call: null, needCatalog: true }]]);
      await f.call("fogar.catalog", catalog);
      void open(f, { waitMs: 0 }); // the gateway was here a moment ago
      const [tool] = f.tools[0].factory(home) as Exec[];
      void tool.execute("tc2", {});
      const next = open(f, { waitMs: 25_000 });
      expect(next.returned).toBeUndefined();
      await Promise.resolve();
      expect(next.responses).toHaveLength(1);
      expect((next.responses[0][1] as { call: { toolCallId: string } }).call.toolCallId).toBe("tc2");
    });

    it("onDispose releases the open waits at once with { call: null } and ends delivered calls in timeout", async () => {
      vi.useFakeTimers();
      try {
        const f = fakeApi();
        state = registerFogar(f.api as never);
        await f.call("fogar.catalog", catalog);
        const first = open(f, { waitMs: 25_000 });
        const [tool] = f.tools[0].factory(home) as Exec[];
        const delivered = tool.execute("tc1", {}); // goes to the first wait
        await vi.advanceTimersByTimeAsync(0);
        const second = open(f, { waitMs: 25_000 });
        const delivered2 = tool.execute("tc2", {}); // goes to the second wait
        await vi.advanceTimersByTimeAsync(0);
        const third = open(f, { waitMs: 25_000 }); // still open at dispose
        f.disposers[0]();
        await vi.advanceTimersByTimeAsync(0);
        expect(first.responses).toHaveLength(1);
        expect(second.responses).toHaveLength(1);
        expect(third.responses).toEqual([[true, { call: null }]]);
        // the gateway already has both and may still run them: timeout, not "not done"
        expect((await delivered).details).toEqual({ ok: false, error: "timeout" });
        expect((await delivered2).details).toEqual({ ok: false, error: "timeout" });
        // no call is left in the state and nothing else is sent later
        expect(state.queued()).toBe(0);
        await vi.advanceTimersByTimeAsync(60_000);
        expect(third.responses).toHaveLength(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it("a respond that throws (request gone) breaks nothing: the call ends like an unanswered one", async () => {
      vi.useFakeTimers();
      try {
        const f = fakeApi();
        state = registerFogar(f.api as never);
        await f.call("fogar.catalog", catalog);
        f.methods.get("fogar.nextCall")!.handler({
          params: { waitMs: 25_000 },
          client: gatewayClient(),
          respond: () => {
            throw new Error("connection closed");
          },
        });
        const [tool] = f.tools[0].factory(home) as Exec[];
        const running = tool.execute("tc1", {});
        await vi.advanceTimersByTimeAsync(20_000 + 5_000);
        expect((await running).details).toEqual({ ok: false, error: "timeout" });
      } finally {
        vi.useRealTimers();
      }
    });

    describe("the gateway's connection closes (client.connectionSignal aborts)", () => {
      /** A call straight on the state, as a turn that already holds the tool would make it. */
      const ask = () =>
        state!.call(
          { toolCallId: "tcX", tool: "tv_netflix", args: {}, sessionKey: home.sessionKey, agentId: undefined, runId: undefined },
          20,
        );

      it("with its two waits open: lost at once, no tools offered, a call held by a turn fails right away", async () => {
        vi.useFakeTimers();
        try {
          const f = fakeApi();
          state = registerFogar(f.api as never);
          await f.call("fogar.catalog", catalog);
          const conn = new AbortController();
          const a = open(f, { waitMs: 25_000 }, { connectionSignal: conn.signal });
          const b = open(f, { waitMs: 25_000 }, { connectionSignal: conn.signal });
          expect(a.returned).toBeUndefined();
          const [tool] = f.tools[0].factory(home) as Exec[]; // a turn that already has the tool
          conn.abort();
          await vi.advanceTimersByTimeAsync(0);
          // the same replies as before go out (OpenClaw drops them on a closed socket)
          expect(a.responses).toEqual([[true, { call: null }]]);
          expect(b.responses).toEqual([[true, { call: null }]]);
          expect(state.gatewayAlive()).toBe(false);
          expect(f.tools[0].factory(home)).toBeNull();
          expect((await tool.execute("tc1", {})).details).toEqual({ ok: false, error: "fogar_unavailable" });
          // the gateway reconnects: a wait on the new connection brings everything back
          void open(f, { waitMs: 25_000 }, { connectionSignal: new AbortController().signal });
          expect(f.tools[0].factory(home)).not.toBeNull();
        } finally {
          vi.useRealTimers();
        }
      });

      it("a call delivered to one wait just before the close still ends in timeout; the next one fails at once", async () => {
        vi.useFakeTimers();
        try {
          const f = fakeApi();
          state = registerFogar(f.api as never);
          await f.call("fogar.catalog", catalog);
          const conn = new AbortController();
          void open(f, { waitMs: 25_000 }, { connectionSignal: conn.signal });
          const b = open(f, { waitMs: 25_000 }, { connectionSignal: conn.signal });
          const [tool] = f.tools[0].factory(home) as Exec[];
          const delivered = tool.execute("tc1", {}); // to the newest wait
          await vi.advanceTimersByTimeAsync(0);
          expect(b.responses).toHaveLength(1); // sent while the connection was still open
          conn.abort(); // the other wait drops: lost
          expect(await ask()).toEqual({ ok: false, error: "fogar_unavailable" });
          // the gateway may have got tc1 (and may still answer it), so it is left to its timeout
          await vi.advanceTimersByTimeAsync(20_000 + 5_000);
          expect((await delivered).details).toEqual({ ok: false, error: "timeout" });
        } finally {
          vi.useRealTimers();
        }
      });

      it("a request whose connection is already closed: { call: null } at once, the queued call stays", async () => {
        vi.useFakeTimers();
        try {
          const f = fakeApi();
          state = registerFogar(f.api as never);
          await f.call("fogar.catalog", catalog);
          void open(f, { waitMs: 0 }); // the gateway was here a moment ago
          const [tool] = f.tools[0].factory(home) as Exec[];
          void tool.execute("tc1", {}).catch(() => undefined);
          expect(state.queued()).toBe(1);
          const dead = new AbortController();
          dead.abort();
          const late = open(f, { waitMs: 25_000 }, { connectionSignal: dead.signal });
          await vi.advanceTimersByTimeAsync(0);
          expect(late.responses).toEqual([[true, { call: null }]]);
          expect(state.queued()).toBe(1);
          const live = open(f, { waitMs: 25_000 }, { connectionSignal: new AbortController().signal });
          await vi.advanceTimersByTimeAsync(0);
          expect((live.responses[0][1] as { call: { toolCallId: string } }).call.toolCallId).toBe("tc1");
        } finally {
          vi.useRealTimers();
        }
      });

      it("thousands of waits on one connection leave no listener on it", async () => {
        vi.useFakeTimers();
        try {
          const f = fakeApi();
          state = registerFogar(f.api as never);
          await f.call("fogar.catalog", catalog);
          const conn = new AbortController();
          let live = 0;
          const add = conn.signal.addEventListener.bind(conn.signal);
          const remove = conn.signal.removeEventListener.bind(conn.signal);
          conn.signal.addEventListener = ((...x: Parameters<typeof add>) => (live++, add(...x))) as typeof add;
          conn.signal.removeEventListener = ((...x: Parameters<typeof remove>) => (live--, remove(...x))) as typeof remove;
          for (let i = 0; i < 2000; i++) open(f, { waitMs: 10 }, { connectionSignal: conn.signal });
          expect(live).toBe(4); // at most MAX_WAITERS open; the rest answer at once without a listener
          await vi.advanceTimersByTimeAsync(10);
          expect(live).toBe(0);
          for (let i = 0; i < 1000; i++) {
            const w = open(f, { waitMs: 25_000 }, { connectionSignal: conn.signal });
            void ask().catch(() => undefined);
            await vi.advanceTimersByTimeAsync(0);
            expect(w.responses).toHaveLength(1);
          }
          expect(live).toBe(0);
        } finally {
          vi.useRealTimers();
        }
      });

      it("with a request signal too, either one aborting ends the wait as lost", async () => {
        const f = fakeApi();
        state = registerFogar(f.api as never);
        await f.call("fogar.catalog", catalog);
        for (const which of ["request", "connection"] as const) {
          const req = new AbortController();
          const conn = new AbortController();
          const w = open(f, { waitMs: 25_000 }, { signal: req.signal, connectionSignal: conn.signal });
          expect(state.gatewayAlive()).toBe(true);
          (which === "request" ? req : conn).abort();
          await Promise.resolve();
          await Promise.resolve();
          expect(w.responses).toEqual([[true, { call: null }]]);
          expect(state.gatewayAlive()).toBe(false);
        }
      });

      it("without api.lifecycle (the wait's promise is returned) the close is seen just the same", async () => {
        const f = fakeApi(undefined, { managed: false });
        state = registerFogar(f.api as never);
        await f.call("fogar.catalog", catalog);
        const conn = new AbortController();
        const w = open(f, { waitMs: 25_000 }, { connectionSignal: conn.signal });
        conn.abort();
        expect(await w.returned).toEqual({ call: null });
        expect(state.gatewayAlive()).toBe(false);
      });
    });

    it("without api.lifecycle the handler returns the wait's promise as before (admitted work)", async () => {
      vi.useFakeTimers();
      try {
        const f = fakeApi(undefined, { managed: false });
        state = registerFogar(f.api as never);
        expect(f.disposers).toHaveLength(0);
        await f.call("fogar.catalog", catalog);
        const wait = open(f, { waitMs: 25_000 });
        expect(wait.returned).toBeInstanceOf(Promise);
        const [tool] = f.tools[0].factory(home) as Exec[];
        const running = tool.execute("tc1", {});
        const reply = (await wait.returned) as { call: Record<string, unknown> };
        expect(reply.call).toMatchObject({ toolCallId: "tc1" });
        expect(wait.responses).toEqual([]);
        const idle = open(f, { waitMs: 25_000 });
        f.services[0].stop!();
        expect(await idle.returned).toEqual({ call: null });
        expect(idle.responses).toEqual([]);
        expect((await running).details).toEqual({ ok: false, error: "timeout" }); // the gateway has it
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it("a reloaded instance inherits the catalog: a turn that moves to it keeps its tools", async () => {
    const old = fakeApi();
    state = registerFogar(old.api as never);
    await old.call("fogar.catalog", catalog);
    void old.call("fogar.nextCall", { waitMs: 0 });
    state.close(); // la instancia vieja se desmonta
    const fresh = fakeApi();
    state = registerFogar(fresh.api as never);
    const tools = fresh.tools[0].factory({ sessionKey: "agent:main:fogar-home" }) as { name: string }[];
    expect(tools.map((t) => t.name)).toEqual(["tv_netflix"]);
    expect(await fresh.call("fogar.nextCall", { waitMs: 0, catalogAware: true })).toEqual([true, { call: null }]);
  });

  it("nextCall passes catalogAware through: a fresh instance asks for its catalog", async () => {
    const f = fakeApi();
    state = registerFogar(f.api as never);
    expect(await f.call("fogar.nextCall", { waitMs: 55_000, catalogAware: true })).toEqual([
      true,
      { call: null, needCatalog: true },
    ]);
  });

  it("hello says version and families", async () => {
    const f = fakeApi();
    state = registerFogar(f.api as never);
    expect(await f.call("fogar.hello", {})).toEqual([
      true,
      { version: PLUGIN_VERSION, families: FAMILIES, capabilities: CAPABILITIES },
    ]);
    expect(CAPABILITIES).toContain("sensitive_approval");
    expect(CAPABILITIES).toContain("call_check");
    expect(FAMILIES).not.toHaveProperty("ui");
    expect(Object.keys(FAMILIES)).toEqual(["tv", "ha", "reminders"]);
  });

  describe("checked tools ask the gateway before they run", () => {
    const home = "agent:main:fogar-home";
    type Verdict = Record<string, unknown>;
    const checked = (extra: Record<string, unknown> = {}) => ({
      tools: [
        { ...catalog.tools[0], name: "ha_act", description: "ha_act desc", level: "operate", check: true, ...extra },
        { ...catalog.tools[0], name: "ha_overview", level: "read" },
        { ...catalog.tools[0], name: "tv_screenshot", level: "sensitive", check: true },
      ],
      audiences: catalog.audiences,
    });
    async function setUp(cat = checked()) {
      vi.useFakeTimers();
      const f = fakeApi();
      state = registerFogar(f.api as never);
      await f.call("fogar.catalog", cat);
      const poll = f.call("fogar.nextCall", { waitMs: 55_000 });
      const run = (toolName = "ha_act", params: Record<string, unknown> = { entity: "light.x", pin: "1234" }) =>
        f.hooks[0]!.handler(
          { toolName, params, toolCallId: "tc7", runId: "r1" },
          { sessionKey: home, agentId: "main" },
        ) as Promise<Verdict | undefined> | Verdict | undefined;
      /** The gateway answers the check it picks up from the queue. */
      const answer = async (result: Record<string, unknown>) => {
        const [, payload] = (await poll) as [boolean, { call: Record<string, unknown> }];
        await f.call("fogar.result", { callId: payload.call.callId, ...result });
        return payload.call;
      };
      return { f, run, answer, poll };
    }
    afterEach(() => vi.useRealTimers());
    const BLOCK = { block: true, blockReason: "Fogar did not allow this action." };

    it("sends a kind: check message on the nextCall queue with the call's context", async () => {
      const { run, answer } = await setUp();
      const verdict = run();
      expect(await answer({ ok: true, result: { decision: "allow" } })).toEqual({
        callId: expect.any(String),
        kind: "check",
        tool: "ha_act",
        args: { entity: "light.x", pin: "1234" },
        sessionKey: home,
        agentId: "main",
        runId: "r1",
        toolCallId: "tc7",
      });
      await verdict;
    });

    it("allow: no decision", async () => {
      const { run, answer } = await setUp();
      const verdict = run();
      await answer({ ok: true, result: { decision: "allow" } });
      expect(await verdict).toBeUndefined();
    });

    it("approval: critical requireApproval with the gateway's title and description, cut to size", async () => {
      const { run, answer } = await setUp();
      const verdict = run();
      await answer({ ok: true, result: { decision: "approval", title: "t".repeat(200), description: "d".repeat(900) } });
      expect(await verdict).toEqual({
        requireApproval: {
          title: "t".repeat(80),
          description: "d".repeat(512),
          severity: "critical",
          allowedDecisions: ["allow-once", "deny"],
          timeoutMs: APPROVAL_TIMEOUT_MS,
        },
      });
    });

    it("approval without usable title or description falls back to a generic one", async () => {
      const { run, answer } = await setUp();
      const verdict = run();
      await answer({ ok: true, result: { decision: "approval", title: 5 } });
      const r = (await verdict) as { requireApproval: { title: string; description: string } };
      expect(r.requireApproval.title).toBe("Fogar: ha_act");
      expect(r.requireApproval.description.length).toBeGreaterThan(0);
    });

    it("deny: block, with the gateway's reason only if short and plain", async () => {
      for (const [reason, expected] of [
        ["Not allowed for guests.", "Not allowed for guests."],
        ["x".repeat(500), BLOCK.blockReason],
        ["line1\nline2", BLOCK.blockReason],
        [undefined, BLOCK.blockReason],
      ] as const) {
        const { run, answer } = await setUp();
        const verdict = run();
        await answer({ ok: true, result: { decision: "deny", reason } });
        expect(await verdict).toEqual({ block: true, blockReason: expected });
        state!.close();
        vi.useRealTimers();
      }
    });

    it("ok: false and malformed answers block, without echoing anything", async () => {
      for (const result of [
        { ok: false, error: "device_error" },
        { ok: true, result: null },
        { ok: true, result: "allow" },
        { ok: true, result: ["allow"] },
        { ok: true, result: { decision: "maybe", reason: "nope" } },
        { ok: true, result: {} },
      ]) {
        const { run, answer } = await setUp();
        const verdict = run();
        await answer(result);
        expect(await verdict).toEqual(BLOCK);
        state!.close();
        vi.useRealTimers();
      }
    });

    it("no answer within 10 s blocks, below OpenClaw's 15 s hook timeout, and nothing stays pending", async () => {
      const { f, run, poll } = await setUp();
      const verdict = run();
      const [, picked] = (await poll) as [boolean, { call: { callId: string } }];
      await vi.advanceTimersByTimeAsync(9999);
      let done = false;
      void Promise.resolve(verdict).then(() => (done = true));
      await vi.advanceTimersByTimeAsync(0);
      expect(done).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(await verdict).toEqual(BLOCK);
      expect(state!.queued()).toBe(0);
      // a late answer is refused: the check is closed
      const [ok, , error] = await f.call("fogar.result", {
        callId: picked.call.callId,
        ok: true,
        result: { decision: "allow" },
      });
      expect(ok).toBe(false);
      expect(error).toMatchObject({ details: { reason: "unknown_call" } });
    });

    it("plugin closed while checking, or the tool call cancelled: block", async () => {
      const { f, run } = await setUp();
      const closing = run();
      f.disposers[0]();
      expect(await closing).toEqual(BLOCK);
      const ac = new AbortController();
      const f2 = fakeApi();
      state = registerFogar(f2.api as never);
      await f2.call("fogar.catalog", checked());
      void f2.call("fogar.nextCall", { waitMs: 55_000 });
      const cancelled = f2.hooks[0]!.handler(
        { toolName: "ha_act", params: {}, toolCallId: "tc8" },
        { sessionKey: home, abortSignal: ac.signal },
      ) as Promise<unknown>;
      ac.abort(new Error("cancelled"));
      expect(await cancelled).toEqual(BLOCK);
      expect(state.queued()).toBe(0);
    });

    it("tools without check ask nothing; a tool not offered to the session right now is blocked", async () => {
      const { f, run } = await setUp();
      expect(run("ha_overview")).toBeUndefined();
      expect(
        f.hooks[0]!.handler({ toolName: "ha_act", params: {}, toolCallId: "tc1" }, { sessionKey: "agent:main:other" }),
      ).toEqual(BLOCK);
      expect(state!.queued()).toBe(0);
    });

    it("a checked call without a tool call id is blocked without asking", async () => {
      const { f } = await setUp();
      expect(f.hooks[0]!.handler({ toolName: "ha_act", params: {} }, { sessionKey: home })).toEqual(BLOCK);
      expect(state!.queued()).toBe(0);
    });

    it("approval text from the gateway: control and bidi characters become spaces, cut by code point", async () => {
      const { run, answer } = await setUp();
      const verdict = run();
      await answer({
        ok: true,
        result: { decision: "approval", title: "Abrir\n‮edrta\tEntrada" + "🚪".repeat(100), description: "a\nb‮c" },
      });
      const r = (await verdict) as { requireApproval: { title: string; description: string } };
      expect(r.requireApproval.title).not.toMatch(/\p{C}/u);
      expect(r.requireApproval.title.startsWith("Abrir  edrta Entrada")).toBe(true);
      expect(Array.from(r.requireApproval.title)).toHaveLength(80);
      expect(r.requireApproval.description).toBe("a\nb c");
    });

    it("check wins over sensitive: the gateway's answer replaces the fixed approval", async () => {
      const { run, answer } = await setUp();
      const verdict = run("tv_screenshot");
      expect(await answer({ ok: true, result: { decision: "allow" } })).toMatchObject({ kind: "check", tool: "tv_screenshot" });
      expect(await verdict).toBeUndefined();
    });
  });

  describe("sensitive tools ask for approval before they run", () => {
    const home = "agent:main:fogar-home";
    const withLevels = (levels: Record<string, string>) => ({
      tools: Object.entries(levels).map(([name, level]) => ({
        ...catalog.tools[0],
        name,
        description: `${name} desc`,
        level,
      })),
      audiences: catalog.audiences,
    });
    async function setUp(levels: Record<string, string>) {
      const f = fakeApi();
      state = registerFogar(f.api as never);
      await f.call("fogar.catalog", withLevels(levels));
      void f.call("fogar.nextCall", { waitMs: 0 });
      const [hook] = f.hooks;
      return { f, hook: hook! };
    }

    it("registers before_tool_call hooks for Fogar's tool names, automations, session tools and all", async () => {
      const { f, hook } = await setUp({ tv_state: "read" });
      expect(f.hooks.map((h) => h.name)).toEqual(Array(4).fill("before_tool_call"));
      expect(f.hooks[3]!.opts?.matcher).toBeUndefined();
      expect(hook.opts.matcher).toEqual(ALL_NAMES);
      expect(f.hooks[1]!.opts.matcher).toEqual(["automations", "cron"]);
      expect(f.hooks[2]!.opts.matcher).toEqual(SESSION_TOOLS);
    });

    it("a sensitive tool: critical approval, once or deny, with what the call will do and the device's description", async () => {
      const { f, hook } = await setUp({ tv_screenshot: "sensitive", tv_state: "read" });
      const offered = f.tools[0].factory({ sessionKey: home }) as { name: string }[];
      expect(offered.map((t) => t.name)).toEqual(["tv_screenshot", "tv_state"]);
      const result = hook.handler(
        { toolName: "tv_screenshot", params: { secret: "pin-1234" }, toolCallId: "tc1" },
        { sessionKey: home },
      ) as { requireApproval: Record<string, unknown> };
      expect(result.requireApproval).toEqual({
        title: "Fogar: tv_screenshot",
        description: 'Qué se hará:\n"secret" (no declarado): "pin-1234"\n\ntv_screenshot desc',
        severity: "critical",
        allowedDecisions: ["allow-once", "deny"],
        timeoutMs: APPROVAL_TIMEOUT_MS,
      });
    });

    it("read/operate tools: no decision; not offered to that session (or manage): blocked", async () => {
      const { hook } = await setUp({ tv_state: "read", tv_toast: "operate", tv_key: "manage" });
      for (const toolName of ["tv_state", "tv_toast"]) {
        expect(hook.handler({ toolName, params: {} }, { sessionKey: home })).toBeUndefined();
      }
      for (const [toolName, sessionKey] of [
        ["tv_key", home],
        ["tv_screenshot", home],
        ["tv_state", "agent:main:other"],
      ]) {
        expect(hook.handler({ toolName, params: {} }, { sessionKey })).toEqual({
          block: true,
          blockReason: "Fogar did not allow this action.",
        });
      }
    });

    it("title and description stay within OpenClaw's limits", async () => {
      const f = fakeApi();
      state = registerFogar(f.api as never);
      await f.call("fogar.catalog", {
        tools: [{ ...catalog.tools[0], name: "tv_screenshot", description: "x".repeat(2000), level: "sensitive" }],
        audiences: catalog.audiences,
      });
      void f.call("fogar.nextCall", { waitMs: 0 });
      const r = f.hooks[0]!.handler({ toolName: "tv_screenshot", params: {} }, { sessionKey: home }) as {
        requireApproval: { title: string; description: string };
      };
      expect(r.requireApproval.title.length).toBeLessThanOrEqual(80);
      expect(r.requireApproval.description.length).toBeLessThanOrEqual(512);
    });
  });

  describe("automations cannot create or change jobs where reminder_set is offered", () => {
    const home = "agent:main:fogar-home";
    const withReminder = (extra: Record<string, unknown> = {}) => ({
      tools: [{ ...catalog.tools[0], name: "reminder_set", level: "operate", ...extra }],
      audiences: catalog.audiences,
    });
    const BLOCK = { block: true, blockReason: AUTOMATIONS_BLOCK_REASON };
    async function setUp(cat: Record<string, unknown> = withReminder()) {
      const f = fakeApi();
      state = registerFogar(f.api as never);
      await f.call("fogar.catalog", cat);
      void f.call("fogar.nextCall", { waitMs: 0 });
      return (params: unknown, sessionKey: string | undefined = home, toolName = "automations") =>
        f.hooks[1]!.handler({ toolName, params }, { sessionKey });
    }

    it("blocks what is not reading, running or removing, also unknown or missing actions, and points to reminder_set", async () => {
      const run = await setUp();
      expect(AUTOMATIONS_BLOCK_REASON).toContain("reminder_set");
      for (const toolName of ["automations", "cron"]) {
        for (const action of [
          ...["plan", "add", "update", "wake", "bind"],
          ...["create", "LIST", "", undefined, null, ["list"]],
        ]) {
          expect(run({ action }, home, toolName)).toEqual(BLOCK);
        }
        for (const action of [
          ...["status", "list", "get", "run", "runs", "remove"],
          ...["scratch_get", "scratch_set", "record_result", "next_check"], // a running job, on itself
        ]) {
          expect(run({ action }, home, toolName)).toBeUndefined();
        }
      }
      expect(run(undefined)).toEqual(BLOCK);
    });

    it("other conversations are untouched", async () => {
      const run = await setUp();
      expect(run({ action: "add" }, "agent:main:other")).toBeUndefined();
      const f = fakeApi();
      state = registerFogar(f.api as never);
      expect(f.hooks[1]!.handler({ toolName: "automations", params: { action: "add" } }, {})).toBeUndefined();
    });

    it("without reminder_set on offer right now, nothing is blocked", async () => {
      for (const cat of [
        catalog,
        withReminder({ online: false }),
        withReminder({ level: "manage" }),
        withReminder({ visibility: "person:u1" }),
      ]) {
        const run = await setUp(cat);
        expect(run({ action: "add" })).toBeUndefined();
      }
    });

    it("the last long wait is cut mid-turn: nothing is blocked from that moment", async () => {
      const f = fakeApi();
      state = registerFogar(f.api as never);
      await f.call("fogar.catalog", withReminder());
      const conn = new AbortController();
      const poll = f.call("fogar.nextCall", { waitMs: 25_000 }, conn.signal);
      const add = () =>
        f.hooks[1]!.handler({ toolName: "automations", params: { action: "add" } }, { sessionKey: home });
      expect(add()).toEqual(BLOCK);
      conn.abort();
      expect(add()).toBeUndefined();
      await poll;
    });

    it("gateway gone for more than 60 s, or no gatewayDeviceId after a reload: nothing is blocked", async () => {
      vi.useFakeTimers();
      try {
        const run = await setUp();
        expect(run({ action: "add" })).toEqual(BLOCK);
        const unset = fakeApi({});
        const other = registerFogar(unset.api as never); // inherits the catalog
        expect(other.toolFor(home, "reminder_set")).toBeDefined();
        expect(
          unset.hooks[1]!.handler({ toolName: "automations", params: { action: "add" } }, { sessionKey: home }),
        ).toBeUndefined();
        other.close();
        vi.advanceTimersByTime(60_001);
        expect(run({ action: "add" })).toBeUndefined();
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it("bad catalog and bad result answer with an SDK error code and a stable reason", async () => {
    const f = fakeApi();
    state = registerFogar(f.api as never);
    const [ok, , error] = await f.call("fogar.catalog", { tools: "nope" });
    expect(ok).toBe(false);
    expect(error).toMatchObject({ code: "INVALID_REQUEST", details: { reason: "invalid_catalog" } });
    const [ok2, , error2] = await f.call("fogar.result", { callId: "x", ok: true, result: 1 });
    expect(ok2).toBe(false);
    expect(error2).toMatchObject({ code: "INVALID_REQUEST", details: { reason: "unknown_call" } });
    const [ok3, , error3] = await f.call("fogar.result", { callId: 1, ok: true });
    expect(ok3).toBe(false);
    expect(error3).toMatchObject({ code: "INVALID_REQUEST", details: { reason: "invalid_result" } });
  });

  it("only the configured gateway device may call the four methods; nothing changes otherwise", async () => {
    vi.useFakeTimers();
    try {
      const f = fakeApi();
      state = registerFogar(f.api as never);
      const strangers = [
        null,
        {},
        gatewayClient(null), // sin bloque de dispositivo
        gatewayClient("b".repeat(64)), // otro dispositivo con operator.write
        { connect: { client: { id: GW }, device: { id: "x" } } }, // client.id no vale de identidad
      ];
      for (const client of strangers) {
        for (const [name, params] of [
          ["fogar.hello", {}],
          ["fogar.catalog", catalog],
          ["fogar.nextCall", { waitMs: 0 }],
          ["fogar.result", { callId: "x", ok: true }],
        ] as const) {
          const [ok, , error] = await f.call(name, params, undefined, client);
          expect(ok).toBe(false);
          expect(error).toMatchObject({ code: "FORBIDDEN", details: { reason: "not_gateway" } });
        }
      }
      // ni catálogo ni espera de un extraño: el agente no ve nada
      expect(f.tools[0].factory({ sessionKey: "agent:main:fogar-home" })).toBeNull();
      expect(state.gatewayAlive()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("without gatewayDeviceId configured: fails closed", async () => {
    for (const config of [{}, { gatewayDeviceId: "" }, { gatewayDeviceId: "NOT-HEX" }]) {
      const f = fakeApi(config);
      state = registerFogar(f.api as never);
      const [ok, , error] = await f.call("fogar.hello", {});
      expect(ok).toBe(false);
      expect(error).toMatchObject({ code: "FORBIDDEN", details: { reason: "not_configured" } });
      expect((await f.call("fogar.nextCall", { waitMs: 0 }))[0]).toBe(false);
      // aunque el estado tuviera catálogo y espera, la factoría no ofrece nada
      state.setCatalog(catalog);
      void state.nextCall(55_000);
      expect(f.tools[0].factory({ sessionKey: "agent:main:fogar-home" })).toBeNull();
      state.close();
    }
  });

  it("end to end: factory tool → nextCall → result → agent sees JSON", async () => {
    vi.useFakeTimers();
    try {
      const f = fakeApi();
      state = registerFogar(f.api as never);
      expect(await f.call("fogar.catalog", catalog)).toEqual([true, { ok: true }]);
      const poll = f.call("fogar.nextCall", { waitMs: 55_000 });

      const factory = f.tools[0].factory;
      expect(factory({ sessionKey: "agent:main:other" })).toBeNull();
      const tools = factory({ sessionKey: "agent:main:fogar-home", agentId: "main", runId: "r1" }) as {
        name: string;
        parameters: unknown;
        execute: (id: string, params: unknown, signal?: AbortSignal) => Promise<unknown>;
      }[];
      expect(tools.map((t) => t.name)).toEqual(["tv_netflix"]);
      expect(tools[0].parameters).toEqual(catalog.tools[0].input_schema);

      const running = tools[0].execute("tc9", { action: "open" });
      const [, payload] = (await poll) as [boolean, { call: Record<string, unknown> }];
      expect(payload.call).toMatchObject({
        toolCallId: "tc9",
        tool: "tv_netflix",
        args: { action: "open" },
        sessionKey: "agent:main:fogar-home",
        agentId: "main",
        runId: "r1",
      });
      expect(
        await f.call("fogar.result", { callId: payload.call.callId, ok: true, result: { opened: true } }),
      ).toEqual([true, { ok: true }]);
      const r = { ok: true, result: { opened: true } };
      expect(await running).toEqual({ content: [{ type: "text", text: JSON.stringify(r) }], details: r });
    } finally {
      vi.useRealTimers();
    }
  });
});
