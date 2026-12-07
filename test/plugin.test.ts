import { afterEach, describe, expect, it, vi } from "vitest";
import entry, { APPROVAL_TIMEOUT_MS, CAPABILITIES, CARRY_KEY, registerFogar } from "../src/index.js";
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

function fakeApi(pluginConfig: Record<string, unknown> = { gatewayDeviceId: GW }) {
  const methods = new Map<string, { handler: Handler; opts: Record<string, unknown> }>();
  const tools: { factory: (ctx: Record<string, unknown>) => unknown; opts: Record<string, unknown> }[] = [];
  const services: { id: string; start: () => void; stop?: () => void }[] = [];
  const disposers: (() => void)[] = [];
  type Hook = (event: Record<string, unknown>, ctx: Record<string, unknown>) => unknown;
  const hooks: { name: string; handler: Hook; opts: Record<string, unknown> }[] = [];
  const api = {
    pluginConfig,
    on: (name: string, handler: Hook, opts: Record<string, unknown>) => hooks.push({ name, handler, opts }),
    lifecycle: { onDispose: (fn: () => void) => (disposers.push(fn), () => undefined) },
    registerGatewayMethod: (name: string, handler: Handler, opts: Record<string, unknown>) =>
      methods.set(name, { handler, opts }),
    registerTool: (factory: (ctx: Record<string, unknown>) => unknown, opts: Record<string, unknown>) =>
      tools.push({ factory, opts }),
    registerService: (service: { id: string; start: () => void; stop?: () => void }) => services.push(service),
  };
  /** Llama a un método como lo haría el gateway: devuelve [ok, payload, error]. */
  const call = async (
    name: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
    client: unknown = gatewayClient(),
  ) => {
    let responded: unknown[] | undefined;
    const value = await methods.get(name)!.handler({
      params,
      signal,
      client,
      respond: (...a: unknown[]) => (responded = a),
    });
    return responded ?? [true, value];
  };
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

  it("the service stop closes the state: open calls end with fogar_unavailable", async () => {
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
      expect((await running).details).toEqual({ ok: false, error: "fogar_unavailable" });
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
      expect((await running).details).toEqual({ ok: false, error: "fogar_unavailable" });
    } finally {
      vi.useRealTimers();
    }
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

    it("registers one before_tool_call hook limited to Fogar's tool names", async () => {
      const { f, hook } = await setUp({ tv_state: "read" });
      expect(f.hooks).toHaveLength(1);
      expect(hook.name).toBe("before_tool_call");
      expect(hook.opts.matcher).toEqual(ALL_NAMES);
    });

    it("a sensitive tool: critical approval, once or deny, with the device's description and no args", async () => {
      const { f, hook } = await setUp({ tv_screenshot: "sensitive", tv_state: "read" });
      const offered = f.tools[0].factory({ sessionKey: home }) as { name: string }[];
      expect(offered.map((t) => t.name)).toEqual(["tv_screenshot", "tv_state"]);
      const result = hook.handler(
        { toolName: "tv_screenshot", params: { secret: "pin-1234" }, toolCallId: "tc1" },
        { sessionKey: home },
      ) as { requireApproval: Record<string, unknown> };
      expect(result.requireApproval).toEqual({
        title: "Fogar: tv_screenshot",
        description: "tv_screenshot desc",
        severity: "critical",
        allowedDecisions: ["allow-once", "deny"],
        timeoutMs: APPROVAL_TIMEOUT_MS,
      });
      expect(JSON.stringify(result)).not.toContain("pin-1234");
    });

    it("read/operate tools, a tool not offered to that session and manage ones: no decision", async () => {
      const { hook } = await setUp({ tv_state: "read", tv_toast: "operate", tv_key: "manage" });
      for (const [toolName, sessionKey] of [
        ["tv_state", home],
        ["tv_toast", home],
        ["tv_key", home],
        ["tv_screenshot", home],
        ["tv_state", "agent:main:other"],
      ]) {
        expect(hook.handler({ toolName, params: {} }, { sessionKey })).toBeUndefined();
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
