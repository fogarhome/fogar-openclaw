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
 *   como mucho, en `timeout` (timeout_s + 5 s), también al cerrar: el gateway aún puede ejecutarlo.
 *   Ninguna llamada queda colgada.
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
import { ALL_NAMES, FAMILIES } from "./families.js";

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
/** The key of every Fogar conversation, household or private: `agent:<agent>:fogar-<id>`
 * (`session_key_for` in fogar-gateway's `services/conversations.py`). OpenClaw lowercases keys. */
const FOGAR_KEY = /^agent:[^:]+:fogar-/i;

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

// A device's input schema becomes the tool's `parameters` in OpenClaw, which normalizes it for every
// turn and validates the agent's arguments with it, in its own process. Only keywords whose cost is
// small and linear are allowed: no `$ref`, no regular expressions, no pairwise `uniqueItems`, no
// nested combinators, with caps on what each node checks. A tool whose schema uses anything else is
// not offered (the rest of the catalog is). This is the gateway's own list (`_schema_ok` in
// fogar-gateway's `services/tools/catalog.py`), so both accept the same schemas. The tools the gateway
// makes itself (`ha`, `reminders`: families no device may declare) are not checked, as in the gateway.
export const MAX_SCHEMA_BYTES = 16 * 1024;
const MAX_SCHEMA_DEPTH = 6;
const MAX_NODE_ITEMS = 32; // properties, required, enum and prefixItems of one node
const MAX_ANY_OF = 4;
const GATEWAY_MADE: ReadonlySet<string> = new Set<string>([...FAMILIES.ha, ...FAMILIES.reminders]);
const ANNOTATIONS = [
  ...["description", "title", "default", "examples", "$schema", "$comment", "format", "deprecated"],
  ...["readOnly", "writeOnly"],
];
const SCALAR: ReadonlySet<string> = new Set([
  ...["type", "enum", "const", "minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum"],
  ...["minLength", "maxLength", "minItems", "maxItems", "minProperties", "maxProperties"],
  ...ANNOTATIONS,
]);
const KEYWORDS: ReadonlySet<string> = new Set([
  ...SCALAR,
  ...["properties", "required", "additionalProperties", "items", "prefixItems", "anyOf", "propertyNames"],
]);
const CHILD = ["items", "additionalProperties"]; // each matches any number of argument values

const isScalar = (v: unknown) => v === null || ["string", "number", "boolean"].includes(typeof v);

/** `repeated`: under `items`/`additionalProperties`, where a node checks many values; `leaf`: inside
 * `anyOf` or `propertyNames`, where only `SCALAR` keywords are allowed. */
function schemaOk(node: unknown, depth = 0, repeated = false, leaf = false): boolean {
  if (typeof node === "boolean") return true;
  if (!isObject(node) || depth >= MAX_SCHEMA_DEPTH) return false;
  const keys = Object.keys(node);
  const allowed = leaf ? SCALAR : KEYWORDS;
  if (!keys.every((k) => allowed.has(k))) return false;
  // A key present with any value (even null) is checked as given, as in the gateway.
  const own = (k: string, absent: unknown) => (Object.hasOwn(node, k) ? node[k] : absent);
  const properties = own("properties", {});
  const lists = ["required", "enum", "prefixItems"].map((k) => own(k, []));
  if (!isObject(properties) || !lists.every(Array.isArray)) return false;
  const [, values, prefixItems] = lists as unknown[][];
  if ([Object.keys(properties), ...lists].some((l) => (l as unknown[]).length > MAX_NODE_ITEMS)) return false;
  if (!values!.every(isScalar) || (Object.hasOwn(node, "const") && !isScalar(node.const))) return false;
  const subs = [...Object.values(properties), ...prefixItems!];
  if (!subs.every((v) => schemaOk(v, depth + 1, repeated))) return false;
  if (!CHILD.every((k) => !Object.hasOwn(node, k) || schemaOk(node[k], depth + 1, true))) return false;
  if (Object.hasOwn(node, "propertyNames") && !schemaOk(node.propertyNames, depth + 1, true, true)) {
    return false;
  }
  if (Object.hasOwn(node, "anyOf")) {
    const branches = node.anyOf;
    if (
      repeated ||
      !keys.every((k) => k === "anyOf" || SCALAR.has(k)) || // only beside a value's keywords (nullable)
      !Array.isArray(branches) ||
      branches.length < 1 ||
      branches.length > MAX_ANY_OF
    ) {
      return false;
    }
    return branches.every((b) => schemaOk(b, depth + 1, repeated, true));
  }
  return true;
}

/** Whether `tool` may be offered as far as its schema goes (see `schemaOk`). */
function offerable(tool: CatalogTool): boolean {
  if (GATEWAY_MADE.has(tool.name)) return true;
  if (tool.inputSchema.type !== "object") return false; // the gateway's `not_object`
  try {
    if (Buffer.byteLength(JSON.stringify(tool.inputSchema), "utf8") > MAX_SCHEMA_BYTES) return false;
  } catch {
    return false;
  }
  return schemaOk(tool.inputSchema);
}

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
      // One we do not know cannot be offered; nor one whose schema is not simple (`offerable`).
      if (KNOWN.has(tool.name) && offerable(tool)) tools.push(tool);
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
    // A request already cut off (its connection closed before it got here) takes nothing from the
    // queue nor spends the catalog ask, and does not count as a sign of life: its answer would reach
    // no one.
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

  /** Whether `sessionKey` is Fogar's household conversation, for the `sessions_*` block in `index.ts`:
   * by the audience the gateway announced (even if it is gone now), or else by the key's shape
   * (`FOGAR_KEY`): a Fogar conversation not announced (cold start, older than the gateway's window, no
   * gateway) counts as the household's. A person's private one (`person:<id>`) never does, nor any key
   * that is not Fogar's. */
  isHousehold(sessionKey: string | undefined): boolean {
    if (!sessionKey) return false;
    const audience = this.audiences.get(sessionKey);
    return audience === undefined ? FOGAR_KEY.test(sessionKey) : !audience.startsWith("person:");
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

      // The newest wait: an older one may be left from a connection that dropped without its
      // signal aborting (a host without `client.connectionSignal`: see `fogar.nextCall` in index.ts).
      const waiter = this.waiters.at(-1);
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

  /** Cierre del plugin: suelta esperas y cierra toda llamada (`failAll`). */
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

  /** Only what never left the queue certainly did not happen (`fogar_unavailable`). A call already
   * handed to the gateway may still run there: it ends as `timeout`, as it would have later, so the
   * agent is not told it failed. */
  private failAll() {
    const queued = new Set(this.queue);
    for (const entry of [...this.pending.values()]) {
      entry.settle({ ok: false, error: queued.has(entry.call) ? "fogar_unavailable" : "timeout" });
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
