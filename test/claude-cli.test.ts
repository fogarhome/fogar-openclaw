/**
 * The `automations` block on the `claude-cli` route: Claude Code calls OpenClaw's tools through its
 * loopback MCP server, so this drives that server's real `tools/call` handler and hook runner (from the
 * `openclaw` dev dependency) with this plugin's hooks and a fake `automations` tool. No gateway, no
 * accounts, no `claude` process.
 *
 * The handler is not public API: it is found by file name. If an OpenClaw bump breaks this, check that
 * its loopback `tools/call` still runs `before_tool_call` before updating the test.
 */
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { AUTOMATIONS_BLOCK_REASON, SESSIONS_BLOCK_REASON, registerFogar } from "../src/index.js";
import type { FogarState } from "../src/state.js";

const home = "agent:main:fogar-home";
const ana = "agent:main:fogar-ana";
const GW = "a".repeat(64);
type Rpc = { result: { isError?: boolean; content: { text: string }[] } };

describe("automations through OpenClaw's loopback MCP server", () => {
  let dir: string;
  let state: FogarState;
  let reset: () => void;
  let handle: (request: Record<string, unknown>) => Promise<Rpc>;
  const execute = vi.fn(async () => ({ content: [{ type: "text", text: "ran" }] }));

  beforeAll(async () => {
    // Never this machine's own OpenClaw state.
    dir = mkdtempSync(join(tmpdir(), "fogar-openclaw-"));
    vi.stubEnv("HOME", dir);
    vi.stubEnv("OPENCLAW_HOME", dir);
    vi.stubEnv("OPENCLAW_STATE_DIR", dir);
    vi.stubEnv("OPENCLAW_CONFIG_PATH", join(dir, "openclaw.json"));

    const dist = fileURLToPath(new URL("../node_modules/openclaw/dist/", import.meta.url));
    const files = readdirSync(dist).filter((f) => /^mcp-http\.handlers-.*\.mjs$/.test(f));
    expect(files).toHaveLength(1);
    handle = (await import(join(dist, files[0]!))).handleMcpJsonRpc;
    const hooks = await import("openclaw/plugin-sdk/hook-runtime");
    reset = hooks.resetGlobalHookRunner;

    const typedHooks: Record<string, unknown>[] = [];
    state = registerFogar(
      {
        pluginConfig: { gatewayDeviceId: GW },
        registerGatewayMethod() {},
        registerTool() {},
        registerService() {},
        on: (hookName: string, handler: unknown, opts: object) =>
          typedHooks.push({ pluginId: "fogar", hookName, handler, source: "test", ...opts }),
      } as never,
      {},
    );
    state.setCatalog({
      tools: [
        {
          name: "reminder_set",
          description: "",
          input_schema: { type: "object" },
          timeout_s: 20,
          online: true,
          visibility: "household",
        },
      ],
      audiences: { [home]: "household", [ana]: "person:ana" },
    });
    void state.nextCall(0);
    hooks.initializeGlobalHookRunner({ hooks: [], typedHooks, plugins: [] } as never);
  }, 60_000);

  afterAll(() => {
    reset?.();
    state?.close();
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  const call = async (name: string, action: string, sessionKey = home) => {
    execute.mockClear();
    const { result } = await handle({
      message: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: { action } } },
      tools: [{ name: "automations", description: "", parameters: { type: "object" }, execute }],
      toolSchema: [{ name: "automations", description: "", inputSchema: { type: "object" } }],
      hookContext: { agentId: "main", sessionKey, config: {} },
    });
    return { ran: execute.mock.calls.length, isError: result.isError, text: result.content[0]!.text };
  };

  it("add is refused with the reason and never runs, also as cron", async () => {
    for (const name of ["automations", "cron"]) {
      expect(await call(name, "add")).toEqual({ ran: 0, isError: true, text: AUTOMATIONS_BLOCK_REASON });
    }
  });

  it("list, run and remove go through in a private conversation; add does too outside Fogar's conversations", async () => {
    const ran = { ran: 1, isError: false, text: "ran" };
    expect(await call("automations", "list", ana)).toEqual(ran);
    expect(await call("automations", "run", ana)).toEqual(ran);
    expect(await call("automations", "remove", ana)).toEqual(ran);
    expect(await call("automations", "add", "agent:main:other")).toEqual(ran);
  });

  it("in the household conversation nothing of automations runs (only Fogar's tools and the web there)", async () => {
    for (const action of ["list", "run", "remove"]) {
      expect(await call("automations", action)).toEqual({ ran: 0, isError: true, text: SESSIONS_BLOCK_REASON });
    }
  });
});
