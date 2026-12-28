/**
 * El estado del plugin Fogar: catálogo y audiencias que manda el gateway, la cola de llamadas
 * del agente, las esperas largas abiertas del gateway (`fogar.nextCall`) y las llamadas
 * pendientes de `fogar.result`.
 *
 * Reglas:
 * - El gateway está «vivo» si tiene una espera abierta o la tuvo hace ≤ OFFLINE_AFTER_MS. Si
 *   una espera se corta (su `signal` aborta: `index.ts` le da la de la conexión, que OpenClaw
 *   aborta al cerrarse el socket) y no queda otra, está perdido en el acto. Una petición que llega
 *   ya cortada no cuenta como espera ni se lleva nada de la cola. Sin gateway no se ofrecen
 *   herramientas y una llamada da `fogar_unavailable`.
 * - Lo que queda en cola sin gateway se drena con `fogar_unavailable`; lo ya entregado acaba,
 *   como mucho, en `timeout` (timeout_s + 5 s). Ninguna llamada queda colgada.
 * - Cada llamada se resuelve una sola vez; un `fogar.result` de una llamada desconocida,
 *   cerrada o vencida se rechaza.
 * - Argumentos y resultados nunca salen de aquí a un log: este módulo no registra nada.
 * - Recarga (`reload.turnHandover`): el catálogo y la última espera pasan a la instancia nueva por
 *   `Carry` (memoria del proceso, no del módulo), para que un turno que sigue en la versión nueva
 *   no se quede sin herramientas. Si aún así no hay catálogo (arranque en frío), a un gateway que
 *   lo entiende (`catalogAware`) se le pide con `needCatalog: true` en `fogar.nextCall`: la primera
 *   vez en el acto, después solo marcando cada respuesta (un catálogo rechazado no hace bucle).
 * - Cada espera dura ≤ MAX_WAIT_MS (25 s). Con una instancia gestionada `index.ts` contesta la espera
 *   con `respond` y no la deja como trabajo admitido, así que una recarga no la espera: `close()` (en
 *   `stop`/`onDispose`) la suelta con `{ call: null }`. Sin instancia gestionada sí es trabajo
 *   admitido y OpenClaw la deja acabar antes de desmontar la instancia vieja (plazo de 60 s).
 */

import { randomUUID } from "node:crypto";
import { ALL_NAMES } from "./families.js";

export const MAX_WAIT_MS = 25_000;
export const OFFLINE_AFTER_MS = 60_000;
export const ABANDON_GRACE_MS = 5_000;
/** How long the gateway has to answer a call check: below OpenClaw's 15 s `before_tool_call` timeout. */
export const CHECK_TIMEOUT_MS = 10_000;
// Topes de lo que manda el gateway (él manda ≤ 64 herramientas por aparato y ≤ 200 audiencias):
// un catálogo que se pasa se rechaza entero. El gateway abre 2 esperas; las que pasen de 4
// contestan en el acto sin llamada, para que nadie acumule promesas abiertas.
export const MAX_TOOLS = 256;
export const MAX_AUDIENCES = 1000;
export const MAX_WAITERS = 4;
const MIN_TIMEOUT_S = 1;
const MAX_TIMEOUT_S = 60;
const CODE = /^[a-z_]{1,64}$/;

/** Nivel efectivo de una herramienta (ya con el suelo del gateway). `unknown`: llegó un valor
 * que no es ninguno de los cuatro. Sin `level` (gateway ≤ 5.3) la herramienta se ofrece como antes. */
export type ToolLevel = "read" | "operate" | "sensitive" | "manage";
const LEVELS: ReadonlySet<string> = new Set<ToolLevel>(["read", "operate", "sensitive", "manage"]);
/** The most the agent is offered. `sensitive` only behind a human approval (`before_tool_call` in
 * `index.ts`; the gateway also refuses it without one). Never `manage` nor an unknown level. */
const AGENT_LEVELS: ReadonlySet<string> = new Set<ToolLevel>(["read", "operate", "sensitive"]);

export interface CatalogTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  timeoutS: number;
  online: boolean;
  visibility: string;
  level?: ToolLevel | "unknown";
  /** The gateway decides, per call, whether this tool runs, needs a person's approval or is
   * refused (`before_tool_call` in `index.ts`, `FogarState.check`). */
  check?: boolean;
}

export interface CallRequest {
  toolCallId: string;
  tool: string;
  args: unknown;
  sessionKey: string | undefined;
  agentId: string | undefined;
  runId: string | undefined;
}

export interface QueuedCall extends CallRequest {
  callId: string;
  /** Set on a call check (answered with a decision, not run); absent on a normal call. */
  kind?: "check";
}

export type CallOutcome =
  | { ok: true; result: unknown }
  | { ok: false; error: string; code?: string };

interface Pending {
  call: QueuedCall;
  settle: (outcome: CallOutcome) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface Waiter {
  deliver: (call: QueuedCall | null) => void;
}

const KNOWN = new Set(ALL_NAMES);

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function parseTool(raw: unknown): CatalogTool | null {
  if (!isObject(raw)) return null;
  const { name, description, input_schema, timeout_s, online, visibility, level, check } = raw;
  if (typeof name !== "string" || typeof description !== "string") return null;
  if (!isObject(input_schema)) return null;
  if (
    typeof timeout_s !== "number" ||
    !Number.isInteger(timeout_s) ||
    timeout_s < MIN_TIMEOUT_S ||
    timeout_s > MAX_TIMEOUT_S
  ) {
    return null;
  }
  if (typeof online !== "boolean" || typeof visibility !== "string") return null;
  const tool: CatalogTool = {
    name,
    description,
    inputSchema: input_schema,
    timeoutS: timeout_s,
    online,
    visibility,
  };
  // Falta → como hoy. Presente pero ilegible → `unknown`, que no se ofrece (falla cerrado).
  if (level !== undefined) {
    tool.level = typeof level === "string" && LEVELS.has(level) ? (level as ToolLevel) : "unknown";
  }
  // Anything present but `false` counts as `true`: an unreadable flag must not skip the check.
  if (check !== undefined) tool.check = check !== false;
  return tool;
}

function unref(timer: ReturnType<typeof setTimeout>) {
  (timer as { unref?: () => void }).unref?.();
  return timer;
}

/** Lo que pasa de una instancia a la siguiente al recargar: el último catálogo válido (tal cual
 * llegó, se vuelve a validar) y la hora de la última espera. Sin secretos: nombres, esquemas y
 * claves de sesión. */
export interface Carry {
  catalog?: unknown;
  lastPollAt?: number;
}

export class FogarState {
  constructor(private readonly carry: Carry = {}) {
    if (carry.catalog !== undefined && !this.setCatalog(carry.catalog)) delete carry.catalog;
    if (typeof carry.lastPollAt === "number") this.lastPollAt = carry.lastPollAt;
  }

  private tools: CatalogTool[] = [];
  private audiences = new Map<string, string>();
  private queue: QueuedCall[] = [];
  private waiters: Waiter[] = [];
  private pending = new Map<string, Pending>();
  private lastPollAt = Number.NEGATIVE_INFINITY;
  private offlineTimer: ReturnType<typeof setTimeout> | undefined;
  private hasCatalog = false;
  private askedCatalog = false;

  // --- lado del gateway ------------------------------------------------------------------

  /** `fogar.catalog`. Valida todo; si algo no cuadra no cambia nada y devuelve false. */
  setCatalog(params: unknown): boolean {
    if (!isObject(params) || !Array.isArray(params.tools) || !isObject(params.audiences)) {
      return false;
    }
    if (params.tools.length > MAX_TOOLS) return false;
    const entries = Object.entries(params.audiences);
    if (entries.length > MAX_AUDIENCES) return false;
    const tools: CatalogTool[] = [];
    for (const raw of params.tools) {
      const tool = parseTool(raw);
      if (!tool) return false;
      if (KNOWN.has(tool.name)) tools.push(tool); // uno que no conocemos no se puede ofrecer
    }
    const audiences = new Map<string, string>();
    for (const [key, value] of entries) {
      if (typeof value !== "string") return false;
      audiences.set(key, value);
    }
    this.tools = tools;
    this.audiences = audiences;
    this.hasCatalog = true;
    this.carry.catalog = params;
    return true;
  }

  /** `fogar.nextCall`: la primera llamada de la cola, o espera hasta `waitMs` (≤ 25 s). Con
   * `catalogAware`, añade `needCatalog: true` mientras esta instancia no tenga catálogo. */
  nextCall(
    waitMs: unknown,
    signal?: AbortSignal,
    catalogAware = false,
  ): Promise<{ call: QueuedCall | null; needCatalog?: true }> {
    const wait =
      typeof waitMs === "number" && Number.isFinite(waitMs)
        ? Math.min(Math.max(waitMs, 0), MAX_WAIT_MS)
        : MAX_WAIT_MS;
    const reply = (call: QueuedCall | null) =>
      catalogAware && !this.hasCatalog ? { call, needCatalog: true as const } : { call };
    // Una petición ya cortada (su conexión cerró antes de llegar aquí): su respuesta no llegaría a
    // nadie, así que no cuenta como espera, no se lleva una llamada de la cola ni gasta el aviso.
    if (signal?.aborted) return Promise.resolve(reply(null));
    this.notePoll();
    const next = this.queue.shift();
    if (next) return Promise.resolve(reply(next));
    const askNow = catalogAware && !this.hasCatalog && !this.askedCatalog;
    if (askNow) this.askedCatalog = true;
    if (askNow || wait === 0 || this.waiters.length >= MAX_WAITERS) {
      return Promise.resolve(reply(null));
    }

    return new Promise((resolve) => {
      let done = false;
      const finish = (call: QueuedCall | null, lost = false) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        this.waiters = this.waiters.filter((w) => w !== waiter);
        this.notePoll();
        if (lost && this.waiters.length === 0) this.gatewayLost();
        else if (this.waiters.length === 0) this.armOfflineTimer();
        resolve(reply(call));
      };
      const onAbort = () => finish(null, true);
      const waiter: Waiter = { deliver: (call) => finish(call) };
      const timer = unref(setTimeout(() => finish(null), wait));
      signal?.addEventListener("abort", onAbort, { once: true });
      this.waiters.push(waiter);
    });
  }

  /** `fogar.result`. "ok" si resolvió la llamada; "unknown" si no existe o ya está cerrada;
   * "invalid" si la forma no cuadra (no toca la llamada). */
  result(params: unknown): "ok" | "unknown" | "invalid" {
    if (!isObject(params) || typeof params.callId !== "string" || typeof params.ok !== "boolean") {
      return "invalid";
    }
    let outcome: CallOutcome;
    if (params.ok) {
      outcome = { ok: true, result: params.result ?? null };
    } else {
      if (typeof params.error !== "string" || !CODE.test(params.error)) return "invalid";
      outcome = { ok: false, error: params.error };
      if (typeof params.code === "string" && CODE.test(params.code)) outcome.code = params.code;
    }
    const entry = this.pending.get(params.callId);
    if (!entry) return "unknown";
    entry.settle(outcome);
    return "ok";
  }

  // --- lado del agente -------------------------------------------------------------------

  gatewayAlive(): boolean {
    return this.waiters.length > 0 || Date.now() - this.lastPollAt <= OFFLINE_AFTER_MS;
  }

  /** What the agent sees in a conversation: nothing without a gateway or a known audience, never
   * `manage` or an unknown level, and `sensitive` only with approval (see `AGENT_LEVELS`). A repeated
   * name is offered once (the first valid one): OpenClaw does not accept two with the same name. */
  toolsFor(sessionKey: string | undefined): CatalogTool[] {
    if (!sessionKey || !this.gatewayAlive()) return [];
    const audience = this.audiences.get(sessionKey);
    if (audience === undefined) return [];
    const seen = new Set<string>();
    return this.tools.filter((t) => {
      if (!t.online || (t.visibility !== "household" && t.visibility !== audience)) return false;
      // The agent's ceiling (ADR authz §2.4): `manage` and unknown levels, never.
      if (t.level !== undefined && !AGENT_LEVELS.has(t.level)) return false;
      if (seen.has(t.name)) return false;
      seen.add(t.name);
      return true;
    });
  }

  /** The tool `name` as offered to `sessionKey` right now, or undefined (`before_tool_call`). */
  toolFor(sessionKey: string | undefined, name: string): CatalogTool | undefined {
    return this.toolsFor(sessionKey).find((t) => t.name === name);
  }

  /** Encola una llamada y espera su resultado. Abandona a `timeoutS` + 5 s. Si `signal`
   * aborta, la retira de la cola y rechaza con el motivo del abort. */
  call(request: CallRequest, timeoutS: number, signal?: AbortSignal): Promise<CallOutcome> {
    return this.enqueue(request, timeoutS * 1000 + ABANDON_GRACE_MS, undefined, signal);
  }

  /** Asks the gateway whether a call may run, on the same queue as the calls (`kind: "check"`).
   * Gives up after CHECK_TIMEOUT_MS (`timeout`); the outcome's `result` is the gateway's decision,
   * still unvalidated. Closes, drains and aborts like a call, so a check is never left pending. */
  check(request: CallRequest, signal?: AbortSignal): Promise<CallOutcome> {
    return this.enqueue(request, CHECK_TIMEOUT_MS, "check", signal);
  }

  private enqueue(
    request: CallRequest,
    timeoutMs: number,
    kind: "check" | undefined,
    signal?: AbortSignal,
  ): Promise<CallOutcome> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (!this.gatewayAlive()) return Promise.resolve({ ok: false, error: "fogar_unavailable" });

    const call: QueuedCall = { ...request, callId: randomUUID(), ...(kind && { kind }) };
    return new Promise<CallOutcome>((resolve, reject) => {
      const close = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        this.pending.delete(call.callId);
        this.queue = this.queue.filter((c) => c !== call);
      };
      const onAbort = () => {
        close();
        reject(signal!.reason);
      };
      const settle = (outcome: CallOutcome) => {
        close();
        resolve(outcome);
      };
      const timer = unref(setTimeout(() => settle({ ok: false, error: "timeout" }), timeoutMs));
      signal?.addEventListener("abort", onAbort, { once: true });
      this.pending.set(call.callId, { call, settle, timer });

      const waiter = this.waiters[0];
      if (waiter) {
        waiter.deliver(call);
      } else {
        this.queue.push(call);
        this.armOfflineTimer();
      }
    });
  }

  /** Cuántas llamadas esperan a que el gateway las recoja. */
  queued(): number {
    return this.queue.length;
  }

  /** Cierre del plugin: suelta esperas y cierra toda llamada con `fogar_unavailable`. */
  close(): void {
    clearTimeout(this.offlineTimer);
    for (const w of [...this.waiters]) w.deliver(null);
    this.failAll();
    clearTimeout(this.offlineTimer);
  }

  // --- interno ---------------------------------------------------------------------------

  private notePoll() {
    this.lastPollAt = Date.now();
    this.carry.lastPollAt = this.lastPollAt;
  }

  private gatewayLost() {
    this.lastPollAt = Number.NEGATIVE_INFINITY;
    this.carry.lastPollAt = this.lastPollAt;
    this.drainQueue();
  }

  private drainQueue() {
    for (const call of [...this.queue]) {
      this.pending.get(call.callId)?.settle({ ok: false, error: "fogar_unavailable" });
    }
    this.queue = [];
  }

  private failAll() {
    for (const entry of [...this.pending.values()]) {
      entry.settle({ ok: false, error: "fogar_unavailable" });
    }
    this.queue = [];
  }

  /** Sin esperas abiertas: cuando venzan los 60 s desde la última, la cola se drena. */
  private armOfflineTimer() {
    if (this.waiters.length > 0) return;
    clearTimeout(this.offlineTimer);
    const due = this.lastPollAt + OFFLINE_AFTER_MS - Date.now() + 1;
    if (!Number.isFinite(due)) return;
    this.offlineTimer = unref(
      setTimeout(() => {
        if (!this.gatewayAlive()) this.drainQueue();
        else this.armOfflineTimer();
      }, Math.max(due, 0)),
    );
  }
}
