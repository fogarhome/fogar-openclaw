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
 */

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

/** The approval OpenClaw asks for before a `sensitive` tool runs. Name and description come from
 * the device's catalog; the call's arguments are never shown (they may be private). */
export function approvalFor(spec: CatalogTool) {
  return {
    title: `Fogar: ${spec.name}`.slice(0, TITLE_MAX),
    // User-facing (es) fallback.
    description: (spec.description.trim() || "Una acción sensible de un aparato de Fogar.").slice(
      0,
      DESCRIPTION_MAX,
    ),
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
    // El esquema llega del aparato (JSON Schema ya validado por el gateway), no de TypeBox.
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
      return { requireApproval: approvalFor(spec) };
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
