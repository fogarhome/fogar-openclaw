/**
 * Plugin «Fogar» de OpenClaw (#480): ofrece al agente las herramientas que los aparatos de
 * Fogar declaran al gateway, y le pasa las llamadas al gateway.
 *
 * El gateway habla con el plugin por su conexión de operador con cuatro métodos
 * (`operator.write`): `fogar.hello`, `fogar.catalog`, `fogar.nextCall` (espera larga) y
 * `fogar.result`. El plugin no decide permisos: solo filtra qué ofrece en cada turno con lo que
 * le dice el gateway, que vuelve a comprobarlo en cada llamada.
 *
 * Solo el gateway puede llamar a esos métodos (con ellos se recogen los argumentos de las
 * conversaciones y se contestan las llamadas): su id de dispositivo de OpenClaw va en la
 * config (`gatewayDeviceId`) y cada petición se compara con `client.connect.device.id`, que
 * OpenClaw verifica en el handshake (deriva de la clave pública y va firmado). Sin config,
 * todo se rechaza y no se ofrece ninguna herramienta.
 *
 * Sensitive tools (a lock, the alarm): offered to the agent, but before one runs the
 * `before_tool_call` hook asks OpenClaw for a native approval (`plugin.approval.*`), which the
 * Fogar gateway brings to the chat. The gateway runs the call only if a person approved it, as that
 * person; the plugin never authorises anything.
 *
 * Checked tools (`check: true` in the catalog, e.g. `ha_act`): `before_tool_call` asks the gateway
 * first, through the same queue (`kind: "check"`), and the gateway answers allow, approval or deny
 * for that very call. Anything but a clear allow or approval blocks the call. A tool with both
 * `check` and `sensitive` follows the check: the gateway's answer already includes the approval.
 *
 * OpenClaw's own `automations` tool: in a conversation that is offered `reminder_set`, a second
 * `before_tool_call` hook lets it only read, run and remove existing jobs, so new reminders go to the gateway.
 *
 * OpenClaw's session tools (`SESSION_TOOLS`: `sessions_list`, `sessions_history`, `sessions_send`…): a
 * third hook blocks them in Fogar's household conversation, whatever OpenClaw's own settings say. A
 * fourth one, with no matcher, lets only this plugin's tools, web_search and web_fetch run there.
 */

import { createHash } from "node:crypto";
import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import type {
  AnyAgentTool,
  OpenClawPluginApi,
  OpenClawPluginToolContext,
  OpenClawPluginToolFactory,
} from "openclaw/plugin-sdk/plugin-entry";
import { ALL_NAMES, FAMILIES, PLUGIN_VERSION } from "./families.js";
import { FogarState, type CallOutcome, type CatalogTool, type Carry } from "./state.js";

type Api = Pick<
  OpenClawPluginApi,
  "registerGatewayMethod" | "registerTool" | "registerService" | "pluginConfig" | "on"
> & { lifecycle?: { onDispose?: (dispose: () => void | Promise<void>) => () => void } };
type Handler = Parameters<Api["registerGatewayMethod"]>[1];

const SCOPE = { scope: "operator.write" } as const;
const DEVICE_ID = /^[0-9a-f]{64}$/;
/** What this plugin can do beyond its families; the gateway sends `sensitive` tools only with it. */
export const CAPABILITIES = ["sensitive_approval", "call_check"] as const;
// OpenClaw caps an approval title at 80 and its description at 512 characters.
const TITLE_MAX = 80;
const DESCRIPTION_MAX = 512;
export const APPROVAL_TIMEOUT_MS = 120_000;
const REASON_MAX = 200;
const BLOCK_REASON = "Fogar did not allow this action.";
/** OpenClaw's scheduler tool and its alias (OpenClaw 2026.12 reports both as `automations`). */
const AUTOMATIONS_TOOLS: [string, ...string[]] = ["automations", "cron"];
/** Its actions that read, run or remove an existing job (`run` takes a job id and nothing that edits
 * it), and those a running job uses on itself: OpenClaw refuses them outside that run and ignores any
 * other job id. A job may run in a Fogar conversation. Any other action, known or not, is blocked. */
const AUTOMATIONS_ALLOWED: ReadonlySet<unknown> = new Set([
  ...["status", "list", "get", "run", "runs", "remove"],
  ...["scratch_get", "scratch_set", "record_result", "next_check"],
]);
export const AUTOMATIONS_BLOCK_REASON =
  "In Fogar conversations, existing automations can be listed, read, run or removed, but not created or changed. " +
  "To set a timer or reminder, use the reminder_set tool instead.";

/** OpenClaw's tools that reach other conversations, or open new ones that would be out of this block's
 * reach, and `presence` (people, their devices, addresses and rough location): its `group:sessions` in
 * 2026.12.5 without `github_*`, `suggest_task` and `dismiss_task`. Blocked in the household conversation whatever OpenClaw's `tools.sessions` settings
 * say. A hook matcher takes exact names only, no patterns: test/sessions-block.test.ts reads the group
 * from the installed OpenClaw and fails when a new tool appears there, until it is added here or
 * listed in the test as harmless. */
export const SESSION_TOOLS: [string, ...string[]] = [
  "sessions", "sessions_create", "sessions_list", "sessions_history", "sessions_search", "sessions_send",
  "sessions_spawn", "sessions_yield", "session_status", "session_project", "subagents", "agents_wait",
  "conversations_list", "conversations_send", "conversations_turn", "presence",
];
export const SESSIONS_BLOCK_REASON = "This tool is not available in this conversation.";
/** All the household conversation may use besides this plugin's tools (`ALL_NAMES`): what an agent
 * closed by the Fogar gateway has (its `closed_agents.GROUPS`: web, tv, home, reminders), and the
 * controls of OpenClaw's Tool Search, whose `dispatch_action` runs each tool through the same
 * `before_tool_call` hooks under that tool's own name. Exact names. */
const HOUSEHOLD_ALLOWED: ReadonlySet<string> = new Set([
  ...ALL_NAMES,
  ...["web_search", "web_fetch", "tool_search", "tool_describe", "dispatch_action"],
]);

/** The Fogar gateway shows at most 500 characters of an approval's description (it cuts the rest):
 * the whole of it fits, counted in UTF-16 units (never fewer than code points, which the gateway
 * counts), and the call's arguments take about `ARGS_TEXT_MAX` of it. */
const APPROVAL_TEXT_MAX = Math.min(DESCRIPTION_MAX, 500);
const ARGS_TEXT_MAX = 400;
const ARG_TEXT_MIN = 60; // what each argument gets at least, while there is room
const KEY_TEXT_MAX = 40;
/** Shown escaped (`\uXXXX`) instead of as is: controls, format and bidi characters, separators other
 * than the plain space, and every default-ignorable or blank-looking mark (fillers, variation
 * selectors…). An argument's name shows only printable ASCII as is (`NAME_SEEN`): a look-alike name
 * cannot pass for the one the schema declares. */
const UNSEEN = /(?! )[\p{C}\p{Z}\p{Default_Ignorable_Code_Point}\u2800]/gu;
const NAME_SEEN = /[^\x20-\x7e]/gu;
/** What OpenClaw would escape in the device's description, making it too long: shown as a space. */
const WIDE_BLANKS = /(?! )[\p{Z}\p{Default_Ignorable_Code_Point}\u2800]/gu;

const escapeUnseen = (s: string, unseen = UNSEEN) =>
  s.replace(unseen, (c) => {
    const cp = c.codePointAt(0)!;
    return cp > 0xffff ? `\\u{${cp.toString(16)}}` : `\\u${cp.toString(16).padStart(4, "0")}`;
  });

/** The longest prefix of `s`, whole code points only, that fits in `max` UTF-16 units. */
function fit(s: string, max: number): string {
  let out = "";
  for (const c of s) {
    if (out.length + c.length > max) break;
    out += c;
  }
  return out;
}

function asJson(v: unknown): string {
  try {
    return JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x)) ?? String(v);
  } catch {
    return "?";
  }
}

/** What this very call will do, for whoever approves it: one line per argument, `"name": value` in
 * JSON with unseen characters escaped. The arguments the tool's schema declares go first, in its
 * order, and share the room among themselves; the others get what is left, marked as not declared.
 * One that does not fit is cut and says its length and a short fingerprint; those with no room left
 * are counted. `cut` is true if anything was left out. */
export function argsText(params: unknown, declared: readonly string[] = []): { text: string; cut: boolean } {
  const p = params ?? {};
  let entries: [string, unknown][];
  let first = 0; // how many of `entries` are declared
  if (typeof p === "object" && !Array.isArray(p)) {
    const own = Object.keys(p);
    const known = declared.filter((k) => Object.hasOwn(p, k));
    first = known.length;
    entries = [...known, ...own.filter((k) => !declared.includes(k))].map((k) => [k, (p as Record<string, unknown>)[k]]);
  } else {
    entries = [["", p]];
  }
  // User-facing (es).
  if (entries.length === 0) return { text: "(sin argumentos)", cut: false };
  const lines: string[] = [];
  let used = 0;
  let cut = false;
  for (const [i, [key, value]] of entries.entries()) {
    const left = (i < first ? first : entries.length) - i;
    const room = ARGS_TEXT_MAX - used;
    if (room < ARG_TEXT_MIN + 20) {
      const rest = entries.length - i;
      lines.push(`(y ${rest} argumento${rest === 1 ? "" : "s"} más que no caben)`);
      cut = true;
      break;
    }
    const share = Math.max(ARG_TEXT_MIN, Math.floor(room / left));
    const mark = i >= first && declared.length > 0 ? " (no declarado)" : "";
    const label = key === "" && entries.length === 1 ? "" : `${escapeUnseen(asJson(key), NAME_SEEN)}${mark}: `;
    const keyCut = label.length > KEY_TEXT_MAX + mark.length;
    const shortLabel = keyCut ? `${fit(label, KEY_TEXT_MAX - 3)}…${mark}: ` : label;
    const raw = asJson(value);
    let line = shortLabel + escapeUnseen(raw);
    if (keyCut || line.length > share) {
      cut = true;
      const print = createHash("sha256").update(raw).update("\0").update(key).digest("hex").slice(0, 12);
      const keyNote = ` (nombre cortado, huella ${print})`;
      if (line.length + keyNote.length <= share) {
        line += keyNote;
      } else {
        const total = Array.from(typeof value === "string" ? value : raw).length;
        const note = `… (${total} caracteres${keyCut ? ", nombre cortado" : ""}, huella ${print})`;
        line = fit(line, share - note.length) + note;
      }
    }
    lines.push(line);
    used += line.length + 1;
  }
  return { text: lines.join("\n"), cut };
}

/** The approval OpenClaw asks for before a `sensitive` tool runs: what this call will do
 * (`argsText`, with a warning first if part of it was cut), then the description the device gives in
 * its catalog, cleaned (`clean`). */
export function approvalFor(spec: CatalogTool, params: unknown) {
  const props = spec.inputSchema.properties;
  const declared = typeof props === "object" && props !== null && !Array.isArray(props) ? Object.keys(props) : [];
  const { text, cut } = argsText(params, declared);
  // User-facing (es).
  const what = `${cut ? "Qué se hará (resumido: hay partes cortadas):" : "Qué se hará:"}\n${text}`;
  const room = APPROVAL_TEXT_MAX - what.length - 2;
  const about = fit(clean(spec.description, DESCRIPTION_MAX, true).replace(WIDE_BLANKS, " "), room);
  return {
    title: clean(`Fogar: ${spec.name}`, TITLE_MAX, false),
    // User-facing (es) fallback.
    description: `${what}\n\n${about || fit("Una acción sensible de un aparato de Fogar.", room)}`,
    severity: "critical" as const,
    allowedDecisions: ["allow-once", "deny"] as Array<"allow-once" | "deny">,
    timeoutMs: APPROVAL_TIMEOUT_MS,
  };
}

/** Gateway text shown in an approval: control, format and bidi characters become spaces (the
 * description keeps its line breaks), then it is cut by code point so no character is split. */
export function clean(v: unknown, max: number, keepNewlines: boolean): string {
  if (typeof v !== "string") return "";
  const flat = keepNewlines ? v.replace(/[^\P{C}\n]/gu, " ") : v.replace(/\p{C}/gu, " ");
  return Array.from(flat.trim()).slice(0, max).join("").trim();
}

/** What the `before_tool_call` hook returns for a checked call: the gateway's decision, or a block.
 * Only a well-formed `allow`, `approval` or `deny` is believed; every other outcome (error, timeout,
 * gateway offline, odd shape) blocks. The call's arguments never leave through here. */
function decide(outcome: CallOutcome, tool: string) {
  const r = outcome.ok ? outcome.result : undefined;
  const d = typeof r === "object" && r !== null && !Array.isArray(r) ? (r as Record<string, unknown>) : {};
  if (d.decision === "allow") return undefined;
  if (d.decision === "approval") {
    return {
      requireApproval: {
        title: clean(d.title, TITLE_MAX, false) || `Fogar: ${tool}`.slice(0, TITLE_MAX),
        // User-facing (es) fallback.
        description:
          clean(d.description, DESCRIPTION_MAX, true) || "Una acción de Fogar que necesita tu aprobación.",
        severity: "critical" as const,
        allowedDecisions: ["allow-once", "deny"] as Array<"allow-once" | "deny">,
        timeoutMs: APPROVAL_TIMEOUT_MS,
      },
    };
  }
  // The gateway's reason is shown to the agent only if it is short, single-line text.
  const reason = d.decision === "deny" && typeof d.reason === "string" ? d.reason.trim() : "";
  const safe = reason.length > 0 && reason.length <= REASON_MAX && !/\p{C}/u.test(reason);
  return { block: true as const, blockReason: safe ? reason : BLOCK_REASON };
}

/** El id de dispositivo del gateway de la config, o undefined si falta o no es válido. */
function gatewayDeviceId(config: Record<string, unknown> | undefined): string | undefined {
  const id = config?.gatewayDeviceId;
  return typeof id === "string" && DEVICE_ID.test(id) ? id : undefined;
}

/** `handler` solo para el gateway; cualquier otro cliente recibe FORBIDDEN y no toca nada. */
function onlyGateway(deviceId: string | undefined, handler: Handler): Handler {
  return (opts) => {
    if (deviceId === undefined || opts.client?.connect?.device?.id !== deviceId) {
      opts.respond(false, undefined, {
        code: "FORBIDDEN",
        message: "solo el gateway de Fogar puede usar este método",
        details: { reason: deviceId === undefined ? "not_configured" : "not_gateway" },
      });
      return undefined;
    }
    return handler(opts);
  };
}

/**
 * Un error de petición con un código de `ErrorCodes` del SDK y un motivo estable en
 * `details.reason`. Solo `INVALID_REQUEST` encaja aquí (los demás significan permiso, emparejado
 * o servicio caído), y es seguro: el gateway solo lee `INVALID_REQUEST` como «plugin ausente»
 * en `fogar.hello` y `fogar.nextCall`, y ninguno de los dos lo devuelve nunca por esta vía.
 */
function invalid(reason: "invalid_catalog" | "invalid_result" | "unknown_call", message: string) {
  return { code: "INVALID_REQUEST", message, details: { reason } };
}

function makeTool(state: FogarState, spec: CatalogTool, ctx: OpenClawPluginToolContext): AnyAgentTool {
  return {
    name: spec.name,
    label: spec.name,
    description: spec.description,
    // The schema comes from the device (or the gateway), not from TypeBox: validated by the gateway,
    // and a device's only offered if it uses simple keywords (`offerable` in state.ts).
    parameters: spec.inputSchema as AnyAgentTool["parameters"],
    async execute(toolCallId, params, signal) {
      const outcome = await state.call(
        {
          toolCallId,
          tool: spec.name,
          args: params ?? {},
          sessionKey: ctx.sessionKey,
          agentId: ctx.agentId,
          runId: ctx.runId,
        },
        spec.timeoutS,
        signal,
      );
      return { content: [{ type: "text" as const, text: JSON.stringify(outcome) }], details: outcome };
    },
  };
}

/** Dónde vive `Carry`: en el proceso (`globalThis`), no en el módulo, porque una recarga carga
 * otro módulo. Un reinicio de OpenClaw lo vacía; entonces el gateway reconecta y lo reenvía. */
export const CARRY_KEY = Symbol.for("fogarhome.openclaw-plugin-fogar.carry");

function processCarry(): Carry {
  const g = globalThis as { [CARRY_KEY]?: Carry };
  return (g[CARRY_KEY] ??= {});
}

/** Registra métodos y herramientas en `api`; devuelve el estado (para los tests). */
export function registerFogar(api: Api, carry: Carry = processCarry()): FogarState {
  const state = new FogarState(carry);
  const deviceId = gatewayDeviceId(api.pluginConfig);

  api.registerGatewayMethod(
    "fogar.hello",
    onlyGateway(deviceId, () => ({ version: PLUGIN_VERSION, families: FAMILIES, capabilities: CAPABILITIES })),
    SCOPE,
  );

  api.registerGatewayMethod(
    "fogar.catalog",
    onlyGateway(deviceId, ({ params, respond }) => {
      if (state.setCatalog(params)) return { ok: true };
      respond(false, undefined, invalid("invalid_catalog", "catálogo mal formado"));
      return undefined;
    }),
    SCOPE,
  );

  // With a managed instance (`api.lifecycle.onDispose`) the long wait is not admitted work: the
  // handler returns at once and answers through `respond`. OpenClaw counts a gateway call as admitted
  // until the promise its handler returns settles, and a reload waits for admitted calls before it
  // stops services and disposes the old instance; an open wait would hold every reload (and the new
  // agent runs queued behind it) for up to MAX_WAIT_MS. Detached, the reload goes straight to
  // `stop`/`onDispose`, whose `close()` answers the open waits with `{ call: null }`. The gateway sees
  // the same replies. Without a managed instance (tests, other hosts) the promise is returned as before.
  const detachWaits = typeof api.lifecycle?.onDispose === "function";
  api.registerGatewayMethod(
    "fogar.nextCall",
    onlyGateway(deviceId, ({ params, signal, client, respond }) => {
      // OpenClaw (2026.12) does not abort a plugin method's `signal` when the client goes away (it is
      // undefined unless an operator access policy applies), and `respond` to a closed connection
      // neither throws nor tells. What does abort, on the socket's `close`, is
      // `client.connectionSignal`: the wait ends with it, so a dropped gateway counts as lost at once
      // (see `FogarState.nextCall`). The state removes its listener when the wait ends, so the
      // long-lived connection signal collects no listeners; nor does it keep the short-lived
      // `AbortSignal.any` composites (used only when both signals exist) alive once they are dropped.
      const gone = client?.connectionSignal;
      const lost = signal && gone ? AbortSignal.any([signal, gone]) : (signal ?? gone);
      const reply = state.nextCall(params?.waitMs, lost, params?.catalogAware === true);
      if (!detachWaits) return reply;
      void reply.then((r) => {
        try {
          respond(true, r);
        } catch {
          // OpenClaw 2026.12 does not throw here; if a host does, a call it carried ends like any
          // unanswered one (`timeout` or `close`).
        }
      });
      return undefined;
    }),
    SCOPE,
  );

  api.registerGatewayMethod(
    "fogar.result",
    onlyGateway(deviceId, ({ params, respond }) => {
      const r = state.result(params);
      if (r === "ok") return { ok: true };
      respond(
        false,
        undefined,
        r === "unknown"
          ? invalid("unknown_call", "llamada desconocida o ya cerrada")
          : invalid("invalid_result", "resultado mal formado"),
      );
      return undefined;
    }),
    SCOPE,
  );

  const factory: OpenClawPluginToolFactory = (ctx) => {
    if (deviceId === undefined) return null;
    const tools = state.toolsFor(ctx.sessionKey);
    return tools.length ? tools.map((spec) => makeTool(state, spec, ctx)) : null;
  };
  api.registerTool(factory, { names: ALL_NAMES, workspaceAccess: false });

  // A `sensitive` tool waits for a person's approval before it runs; a `check` tool asks the gateway
  // first. The gateway still decides again when the call itself arrives.
  api.on(
    "before_tool_call",
    (event, ctx) => {
      const spec = state.toolFor(ctx.sessionKey, event.toolName);
      // Not offered to this session right now (catalog changed mid-turn, gateway gone): a tool the
      // agent still holds must not run unchecked, so it is blocked here.
      if (!spec) return { block: true as const, blockReason: BLOCK_REASON };
      if (spec.check) {
        // The gateway ties its verdict (and any approval) to this id: without one, nothing to tie.
        const toolCallId = event.toolCallId ?? ctx.toolCallId;
        if (!toolCallId) return { block: true as const, blockReason: BLOCK_REASON };
        return state
          .check(
            {
              toolCallId,
              tool: spec.name,
              args: event.params ?? {},
              sessionKey: ctx.sessionKey,
              agentId: ctx.agentId,
              runId: event.runId ?? ctx.runId,
            },
            ctx.abortSignal,
          )
          .catch((): CallOutcome => ({ ok: false, error: "aborted" })) // aborted: block, never run
          .then((outcome) => decide(outcome, spec.name));
      }
      if (spec.level !== "sensitive") return undefined;
      return { requireApproval: approvalFor(spec, event.params) };
    },
    { matcher: ALL_NAMES as [string, ...string[]] }, // never empty: families.ts has tools
  );

  api.on(
    "before_tool_call",
    (event, ctx) => {
      // Without a device id the factory offers nothing, even with a catalog inherited on reload.
      if (deviceId === undefined || !state.toolFor(ctx.sessionKey, "reminder_set")) return undefined;
      if (AUTOMATIONS_ALLOWED.has(event.params?.action)) return undefined;
      return { block: true as const, blockReason: AUTOMATIONS_BLOCK_REASON };
    },
    { matcher: AUTOMATIONS_TOOLS },
  );

  // Fogar's household conversation (where a guest may speak at the TV) never reaches other sessions,
  // with or without a gateway, a catalog or a config (`FogarState.isHousehold`).
  api.on(
    "before_tool_call",
    (_event, ctx) =>
      state.isHousehold(ctx.sessionKey) ? { block: true as const, blockReason: SESSIONS_BLOCK_REASON } : undefined,
    { matcher: SESSION_TOOLS },
  );

  // And no tool at all there but Fogar's, web_search and web_fetch (`HOUSEHOLD_ALLOWED`): no matcher,
  // so the hook sees every tool, also those of other plugins or of a later OpenClaw.
  api.on("before_tool_call", (event, ctx) =>
    state.isHousehold(ctx.sessionKey) && !HOUSEHOLD_ALLOWED.has(event.toolName)
      ? { block: true as const, blockReason: SESSIONS_BLOCK_REASON }
      : undefined,
  );

  // Al parar o recargar el plugin: suelta las esperas y cierra las llamadas abiertas. El estado
  // sigue usable si OpenClaw vuelve a arrancar el servicio (rollback): start no hace nada.
  // `onDispose` es lo que pide `reload.turnHandover` (la instancia vieja se desmonta tras sus
  // llamadas admitidas, entre las que ya no están las esperas: ver `fogar.nextCall`); `close` es
  // idempotente, así que no importa cuál llegue primero.
  api.registerService({ id: "fogar", start() {}, stop: () => state.close() });
  api.lifecycle?.onDispose?.(() => state.close());

  return state;
}

export default definePluginEntry({
  id: "fogar",
  name: "Fogar",
  description: "Herramientas de los aparatos de Fogar (la tele) a través del gateway de Fogar.",
  register(api) {
    registerFogar(api);
  },
});
