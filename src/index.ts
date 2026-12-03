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
 */

import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import { ALL_NAMES, FAMILIES, PLUGIN_VERSION } from "./families.js";
import { FogarState, type CatalogTool } from "./state.js";

type Api = Pick<OpenClawPluginApi, "registerGatewayMethod" | "registerTool" | "pluginConfig">;
type Handler = Parameters<Api["registerGatewayMethod"]>[1];
type ToolContext = { sessionKey?: string; agentId?: string; runId?: string };

const SCOPE = { scope: "operator.write" } as const;
const DEVICE_ID = /^[0-9a-f]{64}$/;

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

function makeTool(state: FogarState, spec: CatalogTool, ctx: ToolContext) {
  return {
    name: spec.name,
    label: spec.name,
    description: spec.description,
    parameters: spec.inputSchema,
    async execute(toolCallId: string, params: unknown, signal?: AbortSignal) {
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

/** Registra métodos y herramientas en `api`; devuelve el estado (para los tests). */
export function registerFogar(api: Api): FogarState {
  const state = new FogarState();
  const deviceId = gatewayDeviceId(api.pluginConfig);

  api.registerGatewayMethod(
    "fogar.hello",
    onlyGateway(deviceId, () => ({ version: PLUGIN_VERSION, families: FAMILIES })),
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

  api.registerGatewayMethod(
    "fogar.nextCall",
    onlyGateway(deviceId, ({ params, signal }) => state.nextCall(params.waitMs, signal)),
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

  api.registerTool(
    ((ctx: ToolContext) => {
      if (deviceId === undefined) return null;
      const tools = state.toolsFor(ctx.sessionKey);
      return tools.length ? tools.map((spec) => makeTool(state, spec, ctx)) : null;
    }) as unknown as Parameters<Api["registerTool"]>[0],
    { names: ALL_NAMES, workspaceAccess: false },
  );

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
