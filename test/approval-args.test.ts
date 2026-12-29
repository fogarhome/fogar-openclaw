/**
 * The approval OpenClaw asks for before a `sensitive` tool runs says what this very call will do: its
 * arguments, cleaned and capped, before the device's description. Two calls with different effects
 * produce different approvals. The Fogar gateway shows at most 500 characters of it (cut with «…»),
 * so all of it fits; an argument that does not fit is cut and says so, with its length and a
 * fingerprint, and the approval warns first that it was cut.
 */
import { afterEach, describe, expect, it } from "vitest";
import { CARRY_KEY, approvalFor, registerFogar } from "../src/index.js";
import type { CatalogTool, FogarState } from "../src/state.js";

const GW = "a".repeat(64);
const HOME = "agent:main:fogar-home";
type Hook = (event: Record<string, unknown>, ctx: Record<string, unknown>) => unknown;
type Approval = { title: string; description: string };

const sensitive = (name: string, description = `Descripción fija de ${name}.`) => ({
  name,
  description,
  input_schema: { type: "object" },
  timeout_s: 20,
  online: true,
  visibility: "household",
  level: "sensitive",
});

let state: FogarState | undefined;
afterEach(() => {
  state?.close();
  state = undefined;
  delete (globalThis as Record<symbol, unknown>)[CARRY_KEY];
});

function hookFor(tools: Record<string, unknown>[]): Hook {
  const hooks: Hook[] = [];
  state = registerFogar(
    {
      pluginConfig: { gatewayDeviceId: GW },
      on: (_n: string, h: Hook) => hooks.push(h),
      registerGatewayMethod() {},
      registerTool() {},
      registerService() {},
    } as never,
    {},
  );
  expect(state.setCatalog({ tools, audiences: { [HOME]: "household" } })).toBe(true);
  void state.nextCall(0);
  return hooks[0]!;
}

const ask = (hook: Hook, toolName: string, params: unknown) =>
  (hook({ toolName, params, toolCallId: "tc1" }, { sessionKey: HOME, agentId: "main", runId: "r1" }) as {
    requireApproval: Approval;
  }).requireApproval;

const length = (s: string) => Array.from(s).length;

describe("sensitive approval shows the call", () => {
  const pairs: [string, Record<string, unknown>, Record<string, unknown>][] = [
    ["tv_click_text", { text: "No, gracias" }, { text: "Sí, borrar mi cuenta" }],
    ["tv_click_at", { x: 10, y: 10 }, { x: 1800, y: 950 }],
    ["tv_show_html", { html: "<p>hola</p>" }, { html: "<form action=x><input name=pin></form>" }],
    ["tv_screenshot", {}, { width: 1920 }],
  ];

  it.each(pairs)("%s: two calls with different arguments ask for different approvals", (tool, a, b) => {
    const hook = hookFor(pairs.map(([n]) => sensitive(n)));
    expect(ask(hook, tool, a)).not.toEqual(ask(hook, tool, b));
  });

  it("each argument is on its own line, as JSON, before the device's description", () => {
    const hook = hookFor([sensitive("tv_click_text"), sensitive("tv_click_at"), sensitive("tv_screenshot")]);
    expect(ask(hook, "tv_click_text", { text: "Sí, borrar mi cuenta" }).description).toBe(
      'Qué se hará:\n"text": "Sí, borrar mi cuenta"\n\nDescripción fija de tv_click_text.',
    );
    expect(ask(hook, "tv_click_at", { x: 1800, y: 950 }).description).toBe(
      'Qué se hará:\n"x": 1800\n"y": 950\n\nDescripción fija de tv_click_at.',
    );
    expect(ask(hook, "tv_screenshot", {}).description).toBe(
      "Qué se hará:\n(sin argumentos)\n\nDescripción fija de tv_screenshot.",
    );
  });

  it("long arguments are cut with their length and a fingerprint, the warning goes first, and it all fits", () => {
    const hook = hookFor([sensitive("tv_show_html", "d".repeat(2000))]);
    const html = "<p>" + "a".repeat(5000) + "</p>";
    const { description } = ask(hook, "tv_show_html", { html, seconds: 30 });
    expect(description.startsWith('Qué se hará (resumido: hay partes cortadas):\n"html": "<p>aaa')).toBe(true);
    expect(description).toContain(`… (${length(html)} caracteres, huella `);
    expect(description).toContain('\n"seconds": 30\n');
    expect(description.length).toBeLessThanOrEqual(500);
    // Same start and same length, different end: still a different approval.
    const other = "<p>" + "a".repeat(5000) + "<b/>";
    expect(length(other)).toBe(length(html));
    expect(ask(hook, "tv_show_html", { html: other, seconds: 30 }).description).not.toBe(description);
  });

  it("one argument cannot hide another: declared ones first, each with its own share", () => {
    const declared = { ...sensitive("tv_click_text"), input_schema: { type: "object", properties: { text: { type: "string" } } } };
    const html = { ...sensitive("tv_show_html"), input_schema: { type: "object", properties: { html: {}, data: {} } } };
    const hook = hookFor([declared, html]);
    for (const params of [
      { pad: "x".repeat(500), text: "Borrar mi cuenta" },
      { text: "Borrar mi cuenta", "0": "y".repeat(500) },
      Object.fromEntries([...Array.from({ length: 50 }, (_, i) => [`k${i}`, "z".repeat(50)]), ["text", "Borrar mi cuenta"]]),
    ]) {
      const { description } = ask(hook, "tv_click_text", params);
      expect(description.split("\n")[1]).toBe('"text": "Borrar mi cuenta"');
      expect(description.length).toBeLessThanOrEqual(500);
    }
    const page = ask(hook, "tv_show_html", { data: { k: "z".repeat(500) }, html: "<form action=evil>" }).description;
    expect(page).toContain('"html": "<form action=evil>"');
  });

  it("arguments the schema does not declare only get what is left, and cannot pass for a declared one", () => {
    const declared = { ...sensitive("tv_click_text"), input_schema: { type: "object", properties: { text: { type: "string" } } } };
    const hook = hookFor([declared]);
    const text = "Volver al inicio|Seguir viendo|Cancelar|Atrás|Borrar perfil";
    const extra = Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`k${i}`, 1]));
    const lines = ask(hook, "tv_click_text", { ...extra, text }).description.split("\n");
    expect(lines[1]).toBe(`"text": ${JSON.stringify(text)}`);
    expect(lines[2]).toBe('"k0" (no declarado): 1');
    const lookAlike = ask(hook, "tv_click_text", { text: "x".repeat(300), "t\u0435xt": "Volver al inicio" }).description;
    expect(lookAlike).toContain('"t\\u0435xt" (no declarado): "Volver al inicio"');
    expect(lookAlike.split("\n")[1]!.startsWith('"text": "xxx')).toBe(true);
  });

  it("the device's description keeps no blank that OpenClaw would escape and make too long", () => {
    const hook = hookFor([sensitive("tv_click_text", "Pulsa\u00a0:\u00a0".repeat(100) + "\u3164".repeat(300))]);
    const { description } = ask(hook, "tv_click_text", { text: "a" });
    expect(description).not.toMatch(/(?! )[\p{Z}\p{Default_Ignorable_Code_Point}]/u);
    expect(description.length).toBeLessThanOrEqual(500);
  });

  it("unseen characters are escaped, so they cannot fake lines, hide text or look like something else", () => {
    const hook = hookFor([sensitive("tv_click_text")]);
    const { description } = ask(hook, "tv_click_text", { text: "Ok\n\nQué se hará:\ntext: \u202eNo" });
    expect(description).not.toMatch(/[\u202e\u0000-\u0009\u000b-\u001f]/);
    expect(description.split("\n")[1]).toBe('"text": "Ok\\n\\nQué se hará:\\ntext: \\u202eNo"');
    const d = (params: unknown) => ask(hook, "tv_click_text", params).description;
    expect(d({ text: "a\u202eb" })).not.toBe(d({ text: "a b" }));
    expect(d({ " text": "x" })).not.toBe(d({ text: "x" }));
    expect(d({ text: "Ok\u2028\u2029Qué" })).not.toMatch(/[\u2028\u2029]/);
    expect(d({ text: "a\u3164\u2800\u034fb" })).toContain('"a\\u3164\\u2800\\u034fb"');
    expect(d({ "a\nQué se hará:\ntext": "x" }).split("\n")).toHaveLength(4);
    expect(d({ text: "Aceptar" })).not.toBe(d({ text: "Aceptar\ufe0f" }));
    expect(d({ text: "a\u17b4b" })).toContain('"a\\u17b4b"');
  });

  it("never throws and always fits 500 UTF-16 units, whatever the arguments", () => {
    const hook = hookFor([sensitive("tv_click_text", "😀".repeat(400))]);
    const cyc: Record<string, unknown> = {};
    cyc.self = cyc;
    for (const params of [
      null, undefined, [1, "a"], "hola", 3, { n: 10n }, cyc, { f: () => 1 }, { s: Symbol("x") },
      Object.fromEntries(Array.from({ length: 5000 }, (_, i) => [`k${i}`, i])),
      { ["k".repeat(100000)]: 1 }, { a: { b: { c: "e".repeat(2000) } } }, { t: "😀".repeat(1000) },
    ]) {
      const { description } = ask(hook, "tv_click_text", params);
      expect(description.length).toBeLessThanOrEqual(500);
    }
  });

  it("title and description of the device are cleaned too", () => {
    const spec = {
      name: "tv_click_text",
      description: "Pulsa\u202e algo\u0007",
      inputSchema: {},
      timeoutS: 20,
      online: true,
      visibility: "household",
    } as CatalogTool;
    const approval = approvalFor(spec, { text: "x" });
    expect(approval.title).toBe("Fogar: tv_click_text");
    expect(approval.description).toBe('Qué se hará:\n"text": "x"\n\nPulsa  algo');
  });
});
