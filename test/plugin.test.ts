import { afterEach, describe, expect, it, vi } from "vitest";
import entry, { registerFogar } from "../src/index.js";
import { ALL_NAMES, FAMILIES, PLUGIN_VERSION } from "../src/families.js";
import { FogarState } from "../src/state.js";

type Handler = (opts: {
  params: Record<string, unknown>;
  respond: (...a: unknown[]) => void;
  signal?: AbortSignal;
}) => unknown;

function fakeApi() {
  const methods = new Map<string, { handler: Handler; opts: Record<string, unknown> }>();
  const tools: { factory: (ctx: Record<string, unknown>) => unknown; opts: Record<string, unknown> }[] = [];
  const api = {
    registerGatewayMethod: (name: string, handler: Handler, opts: Record<string, unknown>) =>
      methods.set(name, { handler, opts }),
    registerTool: (factory: (ctx: Record<string, unknown>) => unknown, opts: Record<string, unknown>) =>
      tools.push({ factory, opts }),
  };
  /** Llama a un método como lo haría el gateway: devuelve [ok, payload, error]. */
  const call = async (name: string, params: Record<string, unknown>, signal?: AbortSignal) => {
    let responded: unknown[] | undefined;
    const value = await methods.get(name)!.handler({
      params,
      signal,
      respond: (...a: unknown[]) => (responded = a),
    });
    return responded ?? [true, value];
  };
  return { api, methods, tools, call };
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
  afterEach(() => state?.close());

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

  it("hello says version and families", async () => {
    const f = fakeApi();
    state = registerFogar(f.api as never);
    expect(await f.call("fogar.hello", {})).toEqual([
      true,
      { version: PLUGIN_VERSION, families: FAMILIES },
    ]);
  });

  it("bad catalog and bad result answer with a stable error code", async () => {
    const f = fakeApi();
    state = registerFogar(f.api as never);
    const [ok, , error] = await f.call("fogar.catalog", { tools: "nope" });
    expect(ok).toBe(false);
    expect(error).toMatchObject({ code: "INVALID_PARAMS" });
    const [ok2, , error2] = await f.call("fogar.result", { callId: "x", ok: true, result: 1 });
    expect(ok2).toBe(false);
    expect(error2).toMatchObject({ code: "UNKNOWN_CALL" });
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
