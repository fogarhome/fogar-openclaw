/**
 * Plugin «Fogar» de OpenClaw (#480): ofrece al agente las herramientas que los aparatos de
 * Fogar declaran al gateway, y le pasa las llamadas al gateway.
 *
 * El gateway habla con el plugin por su conexión de operador con cuatro métodos
 * (`operator.write`): `fogar.hello`, `fogar.catalog`, `fogar.nextCall` (espera larga) y
 * `fogar.result`. El plugin no decide permisos: solo filtra qué ofrece en cada turno con lo que
 * le dice el gateway, que vuelve a comprobarlo en cada llamada.
 */

import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import { ALL_NAMES, FAMILIES, PLUGIN_VERSION } from "./families.js";
import { FogarState, type CatalogTool } from "./state.js";

type Api = Pick<OpenClawPluginApi, "registerGatewayMethod" | "registerTool">;
type ToolContext = { sessionKey?: string; agentId?: string; runId?: string };

const SCOPE = { scope: "operator.write" } as const;

function invalid(message: string) {
  return { code: "INVALID_PARAMS", message };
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

  api.registerGatewayMethod("fogar.hello", () => ({ version: PLUGIN_VERSION, families: FAMILIES }), SCOPE);

  api.registerGatewayMethod(
    "fogar.catalog",
    ({ params, respond }) => {
      if (state.setCatalog(params)) return { ok: true };
      respond(false, undefined, invalid("catálogo mal formado"));
      return undefined;
    },
    SCOPE,
  );

  api.registerGatewayMethod(
    "fogar.nextCall",
    ({ params, signal }) => state.nextCall(params.waitMs, signal),
    SCOPE,
  );

  api.registerGatewayMethod(
    "fogar.result",
    ({ params, respond }) => {
      const r = state.result(params);
      if (r === "ok") return { ok: true };
      respond(
        false,
        undefined,
        r === "unknown"
          ? { code: "UNKNOWN_CALL", message: "llamada desconocida o ya cerrada" }
          : invalid("resultado mal formado"),
      );
      return undefined;
    },
    SCOPE,
  );

  api.registerTool(
    ((ctx: ToolContext) => {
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
