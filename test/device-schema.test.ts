/**
 * A device's input schema (today the TV's) reaches OpenClaw, which normalizes it for every turn and
 * validates the agent's arguments with it. Only simple keywords with small, linear cost are offered:
 * the same list as the gateway's `_schema_ok` (fogar-gateway, `services/tools/catalog.py`), so both
 * accept the same schemas. Tools the gateway makes itself (`ha`, `reminders`) are not filtered, as
 * in the gateway. `fixtures/tv_tools_catalog.json` is the real catalog of fogar-tv 1.2.0.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { validateToolArguments } from "openclaw/plugin-sdk/llm";
import { normalizeToolParameterSchema } from "@openclaw/ai/internal/tool-schema";
import { registerFogar } from "../src/index.js";
import { FogarState, MAX_SCHEMA_BYTES } from "../src/state.js";

const HOME = "agent:main:fogar-home";
const GW = "a".repeat(64);
const TV = JSON.parse(readFileSync(new URL("./fixtures/tv_tools_catalog.json", import.meta.url), "utf8"));

const tool = (name: string, input_schema: unknown) => ({
  name,
  description: `desc ${name}`,
  input_schema,
  timeout_s: 20,
  online: true,
  visibility: "household",
});

function offered(tools: unknown[], carry = {}): string[] {
  const state = new FogarState(carry);
  expect(state.setCatalog({ tools, audiences: { [HOME]: "household" } })).toBe(true);
  void state.nextCall(0);
  const names = state.toolsFor(HOME).map((t) => t.name);
  state.close();
  return names;
}

const isOffered = (schema: unknown, name = "tv_volume") => offered([tool(name, schema)]).includes(name);
const obj = (properties: Record<string, unknown>) => ({ type: "object", properties });

function bomb(k: number) {
  const defs: Record<string, unknown> = { d0: {} };
  for (let i = 1; i <= k; i++) {
    defs[`d${i}`] = { allOf: [{ $ref: `#/$defs/d${i - 1}` }, { $ref: `#/$defs/d${i - 1}` }] };
  }
  return { type: "object", $defs: defs, allOf: [{ $ref: `#/$defs/d${k}` }] };
}

const range = (n: number) => Array.from({ length: n }, (_, i) => i);

describe("device schemas: only simple keywords are offered", () => {
  it("the real TV catalog is offered whole and unchanged", () => {
    const tools = TV.tools.map((t: { name: string; input_schema: unknown }) => tool(t.name, t.input_schema));
    const state = new FogarState();
    expect(state.setCatalog({ tools, audiences: { [HOME]: "household" } })).toBe(true);
    void state.nextCall(0);
    const got = new Map(state.toolsFor(HOME).map((t) => [t.name, t.inputSchema]));
    state.close();
    // tv_admin_link is offered too here: the level filter is not what this test is about.
    expect([...got.keys()]).toEqual(TV.tools.map((t: { name: string }) => t.name));
    for (const t of TV.tools) expect(got.get(t.name)).toEqual(t.input_schema);
  });

  it.each([
    ["pattern", obj({ q: { type: "string", pattern: "^(x+)+$" } })],
    ["patternProperties", { type: "object", patternProperties: { "^(x+)+$": {} } }],
    ["pattern in anyOf", obj({ q: { anyOf: [{ type: "string", pattern: "^(x+)+$" }] } })],
    ["pattern in items", obj({ xs: { type: "array", items: { type: "string", pattern: "^(x+)+$" } } })],
    ["pattern in $defs", { type: "object", $defs: { s: { pattern: "^(x+)+$" } }, properties: { q: { $ref: "#/$defs/s" } } }],
    ["chained $ref", bomb(3)],
    ["$ref", { type: "object", $ref: "#" }],
    ["$dynamicRef", { type: "object", $dynamicRef: "#x" }],
    ["$recursiveRef", { type: "object", $recursiveRef: "#" }],
    ["uniqueItems", obj({ xs: { type: "array", uniqueItems: true } })],
    ["contains", obj({ xs: { type: "array", contains: { type: "string" } } })],
    ["allOf", { type: "object", allOf: [{}] }],
    ["oneOf", { type: "object", oneOf: [{}] }],
    ["not", { type: "object", not: {} }],
    ["if/then", { type: "object", if: {}, then: {} }],
    ["dependentSchemas", { type: "object", dependentSchemas: { a: {} } }],
    ["unevaluatedProperties", { type: "object", unevaluatedProperties: false }],
    ["multipleOf", obj({ n: { type: "number", multipleOf: 1e-300 } })],
    ["nested anyOf", obj({ a: { anyOf: [{ anyOf: [{}, {}] }, {}] } })],
    ["anyOf with a structured branch", obj({ a: { anyOf: [{ type: "object", properties: { b: {} } }, {}] } })],
    ["anyOf with 5 branches", obj({ a: { anyOf: range(5).map((i) => ({ enum: [i] })) } })],
    ["anyOf beside required", { type: "object", properties: { a: {} }, anyOf: [{ required: ["a"] }] }],
    ["anyOf beside properties", obj({ a: { type: "object", properties: { b: {} }, anyOf: [{ type: "object" }] } })],
    ["anyOf under items", obj({ xs: { type: "array", items: { anyOf: [{ type: "string" }, { type: "null" }] } } })],
    ["anyOf under additionalProperties", { type: "object", additionalProperties: { anyOf: [{ type: "string" }, {}] } }],
    ["propertyNames.pattern", obj({ d: { type: "object", propertyNames: { pattern: "^(x+)+$" } } })],
    ["33 enum values", obj({ a: { enum: range(33) } })],
    ["an object in enum", obj({ a: { enum: [{ x: 1 }] } })],
    ["an array const", obj({ a: { const: [1, 2] } })],
    ["33 properties", { type: "object", properties: Object.fromEntries(range(33).map((i) => [`p${i}`, {}])) }],
    ["33 required", { type: "object", required: range(33).map((i) => `p${i}`) }],
    ["7 levels", obj({ a: obj({ b: obj({ c: obj({ d: obj({ e: obj({ f: {} }) }) }) }) }) })],
    ["properties that is not an object", { type: "object", properties: [{ pattern: "x" }] }],
    ["items that is not a schema", obj({ xs: { type: "array", items: "x" } })],
    ["prefixItems that is not a list", obj({ xs: { type: "array", prefixItems: { a: { pattern: "x" } } } })],
    ["a __proto__ keyword", JSON.parse('{"type":"object","__proto__":{"pattern":"^(x+)+$"}}')],
    ["over 16 KiB", obj({ a: { type: "string", description: "x".repeat(16 * 1024) } })],
    ["a root that is not type object", { properties: { a: {} } }],
    ["null properties", { type: "object", properties: null }],
    ["null required", { type: "object", required: null }],
    ["null enum", obj({ a: { enum: null } })],
    ["null prefixItems", obj({ xs: { type: "array", prefixItems: null } })],
    ["a root of type array", { type: "array", items: {} }],
  ])("%s → not offered", (_, schema) => {
    expect(isOffered(schema)).toBe(false);
  });

  it("a refused tool does not take the rest of the catalog with it", () => {
    const bad = obj({ q: { type: "string", pattern: "^(x+)+$" } });
    expect(offered([tool("tv_type", bad), tool("tv_state", obj({}))])).toEqual(["tv_state"]);
  });

  it("keyword names used as property names are fine", () => {
    expect(
      isOffered(obj({ pattern: { type: "string" }, $ref: { type: "string" }, uniqueItems: { type: "boolean" }, allOf: { type: "number" } })),
    ).toBe(true);
  });

  it("six levels fit, and the size cap is the gateway's", () => {
    expect(isOffered(obj({ a: obj({ b: obj({ c: obj({ d: obj({ e: {} }) }) }) }) }))).toBe(true);
    expect(MAX_SCHEMA_BYTES).toBe(16 * 1024);
    expect(isOffered(obj({ a: { type: "string", description: "x".repeat(16 * 1024 - 100) } }))).toBe(true);
  });

  it("annotations are not walked as schemas", () => {
    const schema = obj({
      a: {
        type: "string",
        default: { pattern: "x" },
        examples: [{ $ref: "#" }],
        description: "pattern",
        format: "uri",
        $comment: "x",
        deprecated: false,
        readOnly: true,
      },
    });
    expect(isOffered(schema)).toBe(true);
  });

  it("the gateway's own tools keep their schemas (it makes them; devices cannot use those families)", () => {
    const haAct = obj({
      entity_id: { type: "string", maxLength: 255, pattern: "^[a-z0-9_]+\\.[a-z0-9_]+$" },
      data: { type: "object", maxProperties: 8, propertyNames: { pattern: "^[a-z_]{1,32}$" } },
    });
    expect(offered([tool("ha_act", haAct), tool("ha_search", haAct), tool("reminder_set", obj({}))])).toEqual([
      "ha_act",
      "ha_search",
      "reminder_set",
    ]);
  });

  it("a schema refused here is not offered after a reload either (carry)", () => {
    const carry: { catalog?: unknown } = {};
    offered([tool("tv_type", bomb(16)), tool("tv_state", obj({}))], carry);
    expect(carry.catalog).toBeDefined();
    const state = new FogarState(carry);
    void state.nextCall(0);
    expect(state.toolsFor(HOME).map((t) => t.name)).toEqual(["tv_state"]);
    state.close();
  });
});

describe("what OpenClaw gets from the factory", () => {
  function factoryTools(inputSchema: unknown) {
    let factory: ((ctx: Record<string, unknown>) => unknown) | undefined;
    const state = registerFogar(
      {
        pluginConfig: { gatewayDeviceId: GW },
        registerGatewayMethod() {},
        registerTool: (f: (ctx: Record<string, unknown>) => unknown) => (factory = f),
        registerService() {},
        on() {},
      } as never,
      {},
    );
    state.setCatalog({ tools: [tool("tv_type", inputSchema)], audiences: { [HOME]: "household" } });
    void state.nextCall(0);
    const tools = (factory!({ sessionKey: HOME, agentId: "main", runId: "r1" }) ?? []) as {
      name: string;
      parameters: unknown;
    }[];
    state.close();
    return tools;
  }

  it("a backtracking pattern never reaches OpenClaw's validator", () => {
    expect(factoryTools(obj({ q: { type: "string", pattern: "^(x+)+$" } }))).toEqual([]);
  });

  it("chained local $ref never reach OpenClaw's normalization", () => {
    expect(factoryTools(bomb(16))).toEqual([]);
  });

  it("the costliest accepted schema normalizes and validates fast for every provider", () => {
    const wide = Object.fromEntries(range(32).map((i) => [`p${i}`, { enum: range(32).map((j) => `v${j}`) }]));
    const schema = obj({ xs: { type: "array", items: { type: "object", properties: wide, required: Object.keys(wide) } } });
    const [t] = factoryTools(schema);
    expect(t).toBeDefined();
    const row = Object.fromEntries(Object.keys(wide).map((k) => [k, "v31"]));
    const args = { xs: Array.from({ length: 200 }, () => row) };
    for (const provider of ["anthropic", "openai", "ollama", undefined]) {
      const t0 = performance.now();
      const parameters = normalizeToolParameterSchema(t!.parameters as never, { modelProvider: provider, toolName: "tv_type" } as never);
      validateToolArguments({ ...t!, parameters } as never, { type: "toolCall", id: "c1", name: "tv_type", arguments: args } as never);
      expect(performance.now() - t0).toBeLessThan(250);
    }
  });
});
