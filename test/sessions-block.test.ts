/**
 * OpenClaw's own session tools (`sessions_list`, `sessions_history`, `sessions_send`…) in Fogar's
 * household conversation: blocked by this plugin's `before_tool_call` hook, whatever OpenClaw's
 * `tools.sessions` settings say. Driven through OpenClaw's real loopback MCP `tools/call` handler and
 * hook runner (as in claude-cli.test.ts), with fake tools that only count their runs. No gateway, no
 * accounts.
 *
 * The list of tools comes from the installed OpenClaw's `group:sessions`: a new tool there fails the
 * first test until it is blocked (`SESSION_TOOLS` in src/index.ts) or listed below as harmless.
 * On top of that, the household allows only Fogar's tools, web_search and web_fetch (last test).
 */
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { SESSIONS_BLOCK_REASON, registerFogar } from "../src/index.js";
import { ALL_NAMES } from "../src/families.js";
import type { FogarState } from "../src/state.js";

const home = "agent:main:fogar-home";
const ana = "agent:main:fogar-ana";
const GW = "a".repeat(64);
/** In OpenClaw's `group:sessions` but limited to this conversation or unrelated to other sessions. */
const NOT_BLOCKED = ["github_identity_status", "github_publish", "suggest_task", "dismiss_task"];
type Rpc = { result: { isError?: boolean; content: { text: string }[] } };

const announced = {
  tools: [
    {
      name: "tv_state",
      description: "",
      input_schema: { type: "object" },
      timeout_s: 20,
      online: true,
      visibility: "household",
    },
  ],
  audiences: { [home]: "household", [ana]: "person:ana" },
};

describe("OpenClaw's session tools in Fogar's household conversation", () => {
  let dir: string;
  let dist: string;
  let handle: (request: Record<string, unknown>) => Promise<Rpc>;
  let hooks: typeof import("openclaw/plugin-sdk/hook-runtime");
  let sessionTools: string[];
  let state: FogarState | undefined;
  let loaded: Record<string, unknown>[] = [];
  const execute = vi.fn(async () => ({ content: [{ type: "text", text: "ran" }] }));

  beforeAll(async () => {
    // Never this machine's own OpenClaw state.
    dir = mkdtempSync(join(tmpdir(), "fogar-openclaw-"));
    vi.stubEnv("HOME", dir);
    vi.stubEnv("OPENCLAW_HOME", dir);
    vi.stubEnv("OPENCLAW_STATE_DIR", dir);
    vi.stubEnv("OPENCLAW_CONFIG_PATH", join(dir, "openclaw.json"));
    dist = fileURLToPath(new URL("../node_modules/openclaw/dist/", import.meta.url));
    const only = async (re: RegExp) => {
      const files = readdirSync(dist).filter((f) => re.test(f));
      expect(files).toHaveLength(1);
      return (await import(join(dist, files[0]!))) as Record<string, unknown>;
    };
    handle = (await only(/^mcp-http\.handlers-.*\.mjs$/)).handleMcpJsonRpc as typeof handle;
    // Not public API: the module whose exports hold OpenClaw's tool groups (`tool-catalog-*` in
    // 2026.12.5, `core-tool-facts-*` in 2026.12.22).
    let groups: Record<string, string[]> | undefined;
    for (const file of readdirSync(dist).filter((f) => /^(tool-catalog|core-tool-facts)-.*\.mjs$/.test(f))) {
      groups ??= Object.values((await import(join(dist, file))) as Record<string, unknown>).find(
        (v) => typeof v === "object" && v !== null && "group:sessions" in v,
      ) as Record<string, string[]> | undefined;
    }
    expect(groups).toBeDefined();
    sessionTools = groups!["group:sessions"]!;
    hooks = await import("openclaw/plugin-sdk/hook-runtime");
  }, 60_000);

  afterEach(() => {
    hooks.resetGlobalHookRunner();
    state?.close();
    state = undefined;
  });

  afterAll(() => {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  /** The plugin as OpenClaw would load it, its hooks in OpenClaw's real hook runner. */
  function load(pluginConfig: Record<string, unknown> = { gatewayDeviceId: GW }, catalog?: unknown) {
    const typedHooks: Record<string, unknown>[] = [];
    state = registerFogar(
      {
        pluginConfig,
        registerGatewayMethod() {},
        registerTool() {},
        registerService() {},
        on: (hookName: string, handler: unknown, opts: object) =>
          typedHooks.push({ pluginId: "fogar", hookName, handler, source: "test", ...opts }),
      } as never,
      {},
    );
    if (catalog !== undefined) expect(state.setCatalog(catalog)).toBe(true);
    loaded = typedHooks;
    hooks.initializeGlobalHookRunner({ hooks: [], typedHooks, plugins: [] } as never);
    return state;
  }

  const call = async (name: string, sessionKey: string) => {
    execute.mockClear();
    const { result } = await handle({
      message: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: {} } },
      tools: [{ name, description: "", parameters: { type: "object" }, execute }],
      toolSchema: [{ name, description: "", inputSchema: { type: "object" } }],
      hookContext: { agentId: "main", sessionKey, config: {} },
    });
    return { ran: execute.mock.calls.length, isError: result.isError, text: result.content[0]!.text };
  };
  const RAN = { ran: 1, isError: false, text: "ran" };
  const blocked = () => ({ ran: 0, isError: true, text: SESSIONS_BLOCK_REASON });

  it("each one is blocked in the household conversation and never runs; the reason is neutral", async () => {
    load(undefined, announced);
    expect(sessionTools).toEqual(
      expect.arrayContaining(["sessions_list", "sessions_history", "sessions_send", "presence"]),
    );
    for (const name of sessionTools.filter((t) => !NOT_BLOCKED.includes(t))) {
      expect([name, await call(name, home)]).toEqual([name, blocked()]);
    }
    // Not session tools, but not Fogar's either: the household allowlist blocks them too (see below).
    for (const name of NOT_BLOCKED) expect([name, await call(name, home)]).toEqual([name, blocked()]);
    expect(typeof SESSIONS_BLOCK_REASON).toBe("string");
    expect(SESSIONS_BLOCK_REASON).not.toMatch(/household|guest|person|private|fogar-/i);
  });

  it("a person's private conversation, OpenClaw's other conversations and other tools are untouched", async () => {
    load(undefined, announced);
    for (const key of [ana, "agent:main:main", "agent:main:telegram:direct:123", "agent:fogar:main"]) {
      for (const name of ["sessions_list", "sessions_history", "sessions_send", "session_status"]) {
        expect([key, name, await call(name, key)]).toEqual([key, name, RAN]);
      }
    }
    expect(await call("web_search", home)).toEqual(RAN);
  });

  it("a Fogar conversation the gateway has not announced counts as the household's: cold start, no gateway, no config", async () => {
    for (const config of [{ gatewayDeviceId: GW }, {}]) {
      load(config); // no catalog: OpenClaw restarted and the gateway has not reconnected
      expect(await call("sessions_history", home)).toEqual(blocked());
      expect(await call("sessions_send", "AGENT:Ana:FOGAR-x")).toEqual(blocked());
      expect(await call("sessions_history", "agent:main:main")).toEqual(RAN);
      hooks.resetGlobalHookRunner();
      state?.close();
    }
    // Announced, then the gateway goes away: the household stays blocked and the private untouched.
    vi.useFakeTimers();
    try {
      const s = load(undefined, announced);
      void s.nextCall(0);
      vi.advanceTimersByTime(120_000);
      expect(s.gatewayAlive()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
    expect(await call("sessions_list", home)).toEqual(blocked());
    expect(await call("sessions_list", "agent:main:fogar-older")).toEqual(blocked());
    expect(await call("sessions_list", ana)).toEqual(RAN);
  });

  it("in the household only Fogar's tools, web_search, web_fetch and Tool Search's controls run", async () => {
    const s = load(undefined, announced);
    void s.nextCall(0); // the gateway is there: tv_state is on offer
    const others = [
      ...["read", "exec", "process", "write", "memory_search", "memory_get", "message", "agents_list"],
      ...["automations", "cron", "x_search", "browser", "gateway", "wait", "another_plugin_tool"],
    ];
    for (const key of [home, "agent:main:fogar-unannounced"]) {
      for (const name of others) expect([key, name, await call(name, key)]).toEqual([key, name, blocked()]);
    }
    for (const name of ["tv_state", "web_search", "web_fetch", "tool_search", "tool_describe", "dispatch_action"]) {
      expect([name, await call(name, home)]).toEqual([name, RAN]);
    }
    for (const key of [ana, "agent:main:main", "agent:main:telegram:direct:123"]) {
      for (const name of ["read", "exec", "message", "automations", "presence"]) {
        expect([key, name, await call(name, key)]).toEqual([key, name, RAN]);
      }
    }
    // What an agent closed by the gateway has (fogar-gateway `closed_agents.GROUPS`: web_search,
    // web_fetch, tv_*, ha_*, reminder_*) is never blocked by the allowlist, offered or not.
    const all = loaded.filter((h) => h.hookName === "before_tool_call" && h.matcher === undefined);
    expect(all).toHaveLength(1);
    const allow = all[0]!.handler as (e: object, c: object) => unknown;
    for (const toolName of [...ALL_NAMES, "web_search", "web_fetch"]) {
      expect([toolName, allow({ toolName, params: {} }, { sessionKey: home })]).toEqual([toolName, undefined]);
    }
  });
});
