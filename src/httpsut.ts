// A config-driven system under test for HTTP services (`gatekeeper test --http <config.yaml>`). No adapter code:
// a YAML file maps the spec onto the service's API (docs/plan/11-adapters.md).
//
//   http:
//     baseUrl: ${env:COUNTER_URL:-http://127.0.0.1:8080}
//     headers: { Authorization: "Bearer ${env:TOKEN}" }
//     reset:                                  # arrange a state before each test case
//       method: PUT
//       path: /test/state
//       body: { status: "{{state.phase}}", value: "{{state.count}}", armed: "{{state.armed}}" }
//     events:
//       Start: { method: POST, path: /counter/start }
//       Tick:  { method: POST, path: /counter/tick, body: { amount: "{{params.by}}" } }
//     outcome: { applied: [200], rejected: [409, 422] }     # or { appliedPath: $.applied }
//     state:
//       request: { method: GET, path: /counter }           # optional: default reads the step response body
//       fields:
//         phase: { path: $.status, map: { idle: IDLE, running: RUNNING, done: DONE } }
//         count: $.value
//         armed: $.armed
//
// Templates: a string that is exactly "{{state.<field>}}" or "{{params.<param>}}" becomes a typed JSON value
// (int: number, or a decimal string beyond 2^53; bool; enum: the member name, or the service's word when the
// field has a `map`). Inside a longer string, or in a path, the value is substituted as text (URL-encoded in
// paths). `|string` forces a string: "{{state.count|string}}". `${env:NAME}` and `${env:NAME:-default}` read
// environment variables anywhere in the file.
//
// Parallel runs (`gatekeeper test --jobs N`): N workers run test cases at the same time, so each needs state of
// its own. A config opts in by naming one base URL per worker (`baseUrls: [..]`), or by using `{{worker}}` (the
// worker number, 0 to N-1) anywhere in the base URL, headers, paths or bodies, for example a tenant per
// worker. A config with neither runs sequentially, whatever --jobs says.
// Services that do not give full control (both optional, docs/wiki/Adapter-HTTP.md):
//   observe: [phase, count]                   # the fields the service exposes; only they are compared
//   reset: { method: POST, path: /test/reset, to: initial }   # can only reset to the spec's initial state
// A reset request with no {{state.*}} template can only reset to the initial state, so `to: initial` is inferred.
import { readFileSync } from "node:fs";
import { parse as parseYaml } from "yaml";
import type { Value } from "./expr.js";
import type { Params, State } from "./interpreter.js";
import type { ScalarType, Spec } from "./spec.js";
import { checkObserve, Sut, SutCapabilities, SutError, SutStep } from "./sut.js";

export interface HttpRequestSpec {
  method: string;
  path: string;
  body?: unknown;
  headers?: Record<string, string>;
}

export interface HttpOutcome {
  applied?: number[];
  rejected?: number[];
  appliedPath?: string;
}

export interface HttpFieldMap {
  path: string;
  // service value (as text) -> spec value (as text)
  map?: Record<string, string>;
}

export interface HttpConfig {
  baseUrl: string;
  // One base URL per worker, for parallel runs; baseUrl is the first.
  baseUrls?: string[];
  // How many workers the config can serve with isolated state: baseUrls.length, unlimited with {{worker}}, else 1.
  maxWorkers: number;
  headers: Record<string, string>;
  reset: HttpRequestSpec & { expect?: number[]; to: "any" | "initial" };
  // The fields the service exposes, in spec order; undefined: every field.
  observe?: string[];
  events: Record<string, HttpRequestSpec & { outcome?: HttpOutcome }>;
  outcome: HttpOutcome;
  state: { request?: HttpRequestSpec; fields: Record<string, HttpFieldMap> };
}

// ---- config ----------------------------------------------------------------------------------------

function expandEnv(text: string): string {
  return text.replace(/\$\{env:([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g, (_, name: string, dflt?: string) => {
    const v = process.env[name];
    if (v !== undefined && v !== "") return v;
    if (dflt !== undefined) return dflt;
    throw new Error(`environment variable ${name} is not set`);
  });
}

const obj = (v: unknown, where: string): Record<string, unknown> => {
  if (v === null || typeof v !== "object" || Array.isArray(v)) throw new Error(`${where} must be a mapping`);
  return v as Record<string, unknown>;
};

function request(v: unknown, where: string): HttpRequestSpec {
  const o = obj(v, where);
  if (typeof o.path !== "string") throw new Error(`${where}.path must be a string`);
  const method = typeof o.method === "string" ? o.method.toUpperCase() : "POST";
  const headers = o.headers === undefined ? undefined : (obj(o.headers, `${where}.headers`) as Record<string, string>);
  return { method, path: o.path, body: o.body, headers };
}

function statuses(v: unknown, where: string): number[] | undefined {
  if (v === undefined) return undefined;
  if (!Array.isArray(v) || !v.every((x) => Number.isInteger(x))) throw new Error(`${where} must be a list of HTTP status codes`);
  return v as number[];
}

function outcome(v: unknown, where: string): HttpOutcome {
  if (v === undefined) return {};
  const o = obj(v, where);
  return {
    applied: statuses(o.applied, `${where}.applied`),
    rejected: statuses(o.rejected, `${where}.rejected`),
    appliedPath: typeof o.appliedPath === "string" ? o.appliedPath : undefined,
  };
}

export function parseHttpConfig(spec: Spec, text: string): HttpConfig {
  const doc = obj(parseYaml(expandEnv(text)), "config");
  const h = obj(doc.http ?? doc, "http");
  let baseUrls: string[] | undefined;
  if (h.baseUrls !== undefined) {
    if (!Array.isArray(h.baseUrls) || h.baseUrls.length === 0 || !h.baseUrls.every((u) => typeof u === "string")) {
      throw new Error("http.baseUrls must be a non-empty list of URLs, one per parallel worker");
    }
    baseUrls = (h.baseUrls as string[]).map((u) => u.replace(/\/+$/, ""));
    if (h.baseUrl === undefined) h.baseUrl = baseUrls[0];
  }
  if (typeof h.baseUrl !== "string") throw new Error("http.baseUrl must be a string");
  if (h.reset === undefined) throw new Error("http.reset is required: the run resets the service before every test case");
  const resetRaw = obj(h.reset, "http.reset");
  const resetReq = request(h.reset, "http.reset");
  if (resetRaw.to !== undefined && resetRaw.to !== "initial" && resetRaw.to !== "any") throw new Error("http.reset.to must be initial or any");
  // A reset that cannot carry a state can only bring the service back to its initial state.
  const carriesState = /\{\{\s*state\./.test(JSON.stringify([resetReq.path, resetReq.body ?? null, resetReq.headers ?? null]));
  const to = (resetRaw.to as "initial" | "any" | undefined) ?? (carriesState ? "any" : "initial");
  const reset = { ...resetReq, expect: statuses(resetRaw.expect, "http.reset.expect"), to };

  let observe: string[] | undefined;
  if (h.observe !== undefined) {
    if (!Array.isArray(h.observe) || !h.observe.every((x) => typeof x === "string")) throw new Error("http.observe must be a list of field names");
    observe = checkObserve(spec, h.observe as string[], "http.observe");
  }

  const evs = obj(h.events, "http.events");
  const events: HttpConfig["events"] = {};
  for (const ev of spec.events) {
    if (evs[ev.name] === undefined) throw new Error(`http.events has no entry for event ${ev.name}`);
    events[ev.name] = { ...request(evs[ev.name], `http.events.${ev.name}`), outcome: outcome(obj(evs[ev.name], ev.name).outcome, `http.events.${ev.name}.outcome`) };
  }
  for (const k of Object.keys(evs)) if (!spec.events.some((e) => e.name === k)) throw new Error(`http.events.${k} is not an event of ${spec.name}`);

  const st = obj(h.state, "http.state");
  const fieldsRaw = obj(st.fields, "http.state.fields");
  const fields: Record<string, HttpFieldMap> = {};
  for (const f of spec.fields) {
    const raw = fieldsRaw[f.name];
    if (raw === undefined) {
      if (observe && !observe.includes(f.name)) continue;
      throw new Error(`http.state.fields has no entry for field ${f.name}${observe ? " (it is in http.observe)" : ""}`);
    }
    if (typeof raw === "string") fields[f.name] = { path: raw };
    else {
      const o = obj(raw, `http.state.fields.${f.name}`);
      if (typeof o.path !== "string") throw new Error(`http.state.fields.${f.name}.path must be a string`);
      const map = o.map === undefined ? undefined : Object.fromEntries(Object.entries(obj(o.map, `${f.name}.map`)).map(([k, v]) => [k, String(v)]));
      fields[f.name] = { path: o.path, map };
    }
  }
  for (const k of Object.keys(fieldsRaw)) if (!spec.fields.some((f) => f.name === k)) throw new Error(`http.state.fields.${k} is not a field of ${spec.name}`);

  return {
    baseUrl: h.baseUrl.replace(/\/+$/, ""),
    baseUrls,
    maxWorkers: baseUrls ? baseUrls.length : WORKER.test(JSON.stringify(h)) ? Number.POSITIVE_INFINITY : 1,
    headers: h.headers === undefined ? {} : (obj(h.headers, "http.headers") as Record<string, string>),
    reset,
    observe,
    events,
    outcome: outcome(h.outcome, "http.outcome"),
    state: { request: st.request === undefined ? undefined : request(st.request, "http.state.request"), fields },
  };
}

export function loadHttpConfig(spec: Spec, path: string): HttpConfig {
  return parseHttpConfig(spec, readFileSync(path, "utf8"));
}

// ---- JSON paths ($, .key, ['key'], [n]) --------------------------------------------------------------

export function jsonPath(doc: unknown, path: string): unknown {
  if (!path.startsWith("$")) throw new SutError(`JSON path ${path} must start with $`);
  let cur: unknown = doc;
  const re = /\.([A-Za-z_$][A-Za-z0-9_$-]*)|\[(\d+)\]|\['([^']*)'\]|\["([^"]*)"\]/y;
  let i = 1;
  while (i < path.length) {
    re.lastIndex = i;
    const m = re.exec(path);
    if (!m) throw new SutError(`cannot parse JSON path ${path} at "${path.slice(i)}"`);
    i = re.lastIndex;
    if (cur === null || typeof cur !== "object") return undefined;
    const key = m[1] ?? m[3] ?? m[4];
    cur = key !== undefined ? (cur as Record<string, unknown>)[key] : (cur as unknown[])[Number(m[2])];
  }
  return cur;
}

// ---- the SUT -----------------------------------------------------------------------------------------

const SAFE = BigInt(Number.MAX_SAFE_INTEGER);
const WORKER = /\{\{\s*worker\s*\}\}/;
const WORKER_ALL = new RegExp(WORKER.source, "g");
const WORKER_WHOLE = new RegExp(`^${WORKER.source}$`);

export class HttpSut implements Sut {
  private readonly baseUrl: string;
  private readonly headers: Record<string, string>;
  private ctl = new AbortController();
  readonly observe?: string[];
  readonly resetsTo: "any" | "initial";

  // `caps` (from the command line) overrides the config's `observe` and `reset.to`. `worker` is this instance's worker number in a parallel run: it picks the entry of baseUrls and fills
  // {{worker}} templates.
  constructor(
    private spec: Spec,
    private cfg: HttpConfig,
    private timeoutMs = 10_000,
    caps: SutCapabilities = {},
    readonly worker = 0,
  ) {
    const w = String(worker);
    this.baseUrl = (cfg.baseUrls?.[worker] ?? cfg.baseUrl).replace(WORKER_ALL, w);
    this.headers = Object.fromEntries(Object.entries(cfg.headers).map(([k, v]) => [k, String(v).replace(WORKER_ALL, w)]));
    this.observe = caps.observe ? checkObserve(spec, caps.observe, "observe") : cfg.observe;
    for (const f of this.observe ?? spec.fields.map((x) => x.name)) {
      if (!cfg.state.fields[f]) throw new Error(`field ${f} is observed but http.state.fields has no entry for it`);
    }
    this.resetsTo = caps.resetsTo ?? cfg.reset.to;
  }

  // Spec value -> service value for a state field (inverse of its `map`), as text.
  private outward(field: string | undefined, v: Value): string {
    const text = typeof v === "bigint" ? v.toString() : String(v);
    const map = field ? this.cfg.state.fields[field]?.map : undefined;
    if (!map) return text;
    const hit = Object.entries(map).find(([, spec]) => spec === text);
    return hit ? hit[0] : text;
  }

  private typed(t: ScalarType, field: string | undefined, v: Value, forceString: boolean): unknown {
    const out = this.outward(field, v);
    if (forceString) return out;
    if (out !== String(typeof v === "bigint" ? v.toString() : v)) return out; // mapped to the service's word
    if (t.kind === "int") {
      const b = v as bigint;
      return b >= -SAFE && b <= SAFE ? Number(b) : b.toString();
    }
    return v;
  }

  private lookup(ref: string, state: State | undefined, params: Params | undefined, event?: string): { t: ScalarType; v: Value; field?: string } {
    const [scope, name] = ref.split(".", 2);
    if (scope === "state" && state) {
      const f = this.spec.fields.find((x) => x.name === name);
      if (f) return { t: f.type, v: state[f.name], field: f.name };
    }
    if (scope === "params" && params && event) {
      const p = this.spec.events.find((e) => e.name === event)?.params.find((x) => x.name === name);
      if (p) return { t: p.type, v: params[p.name] };
    }
    throw new SutError(`template {{${ref}}} does not name a ${scope === "params" ? `parameter of ${event}` : "state field"}`);
  }

  // Fills {{...}} templates in a body (typed) or a string (text).
  private fill(input: unknown, state?: State, params?: Params, event?: string, inPath = false): unknown {
    let x = input;
    if (typeof x === "string") {
      if (WORKER.test(x)) {
        if (!inPath && WORKER_WHOLE.test(x)) return this.worker;
        x = x.replace(WORKER_ALL, String(this.worker));
      }
      if (typeof x !== "string") return x;
      const whole = /^\{\{\s*([A-Za-z_][\w]*\.[A-Za-z_][\w]*)\s*(\|\s*string\s*)?\}\}$/.exec(x);
      if (whole && !inPath) {
        const r = this.lookup(whole[1], state, params, event);
        return this.typed(r.t, r.field, r.v, whole[2] !== undefined);
      }
      return x.replace(/\{\{\s*([A-Za-z_][\w]*\.[A-Za-z_][\w]*)\s*(\|\s*string\s*)?\}\}/g, (_, ref: string) => {
        const r = this.lookup(ref, state, params, event);
        const text = this.outward(r.field, r.v);
        return inPath ? encodeURIComponent(text) : text;
      });
    }
    if (Array.isArray(x)) return x.map((y) => this.fill(y, state, params, event));
    if (x !== null && typeof x === "object") {
      return Object.fromEntries(Object.entries(x).map(([k, v]) => [k, this.fill(v, state, params, event)]));
    }
    return x;
  }

  private async send(req: HttpRequestSpec, what: string, state?: State, params?: Params, event?: string): Promise<{ status: number; body: unknown; text: string }> {
    const url = this.baseUrl + (this.fill(req.path, state, params, event, true) as string);
    const body = req.body === undefined ? undefined : JSON.stringify(this.fill(req.body, state, params, event));
    let res: Response;
    try {
      res = await fetch(url, {
        method: req.method,
        headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...this.headers, ...this.fillHeaders(req.headers) },
        body,
        signal: AbortSignal.any([AbortSignal.timeout(this.timeoutMs), this.ctl.signal]),
      });
    } catch (e) {
      const cause = (e as { cause?: { code?: string } }).cause?.code;
      throw new SutError(`${what}: ${req.method} ${url} failed: ${cause ?? (e as Error).message}`);
    }
    const text = await res.text();
    let parsed: unknown;
    try {
      parsed = text.trim() === "" ? undefined : JSON.parse(text);
    } catch {
      parsed = undefined;
    }
    return { status: res.status, body: parsed, text };
  }

  async reset(state: State): Promise<void> {
    const r = await this.send(this.cfg.reset, "reset", state);
    const ok = this.cfg.reset.expect ? this.cfg.reset.expect.includes(r.status) : r.status >= 200 && r.status < 300;
    if (!ok) throw new SutError(`reset: HTTP ${r.status} ${r.text.slice(0, 200)}`);
  }

  private decodeField(name: string, raw: unknown): Value {
    const f = this.spec.fields.find((x) => x.name === name)!;
    const m = this.cfg.state.fields[name];
    const mapped = m.map && raw !== undefined && raw !== null && String(raw) in m.map ? m.map[String(raw)] : raw;
    const where = `state field ${name} (${m.path})`;
    if (mapped === undefined) throw new SutError(`${where} is missing from the response`);
    if (f.type.kind === "int") {
      if (typeof mapped === "number" && Number.isSafeInteger(mapped)) return BigInt(mapped);
      if (typeof mapped === "string" && /^-?\d+$/.test(mapped)) return BigInt(mapped);
      throw new SutError(`${where} must be an integer, found ${JSON.stringify(mapped)}`);
    }
    if (f.type.kind === "bool") {
      if (typeof mapped === "boolean") return mapped;
      if (mapped === "true" || mapped === "false") return mapped === "true";
      throw new SutError(`${where} must be true or false, found ${JSON.stringify(mapped)}`);
    }
    if (typeof mapped !== "string") throw new SutError(`${where} must be a member name of ${f.type.of}, found ${JSON.stringify(mapped)}`);
    return mapped;
  }

  private stateFrom(doc: unknown): State {
    const s: State = {};
    for (const f of this.spec.fields) {
      if (this.observe && !this.observe.includes(f.name)) continue;
      s[f.name] = this.decodeField(f.name, jsonPath(doc, this.cfg.state.fields[f.name].path));
    }
    return s;
  }

  async step(event: string, params: Params): Promise<SutStep> {
    const ev = this.cfg.events[event];
    const r = await this.send(ev, `step ${event}`, undefined, params, event);
    const oc = { ...this.cfg.outcome, ...Object.fromEntries(Object.entries(ev.outcome ?? {}).filter(([, v]) => v !== undefined)) } as HttpOutcome;
    let applied: boolean;
    if (oc.appliedPath) {
      const v = jsonPath(r.body, oc.appliedPath);
      if (typeof v !== "boolean") throw new SutError(`${oc.appliedPath} must be true or false in the ${event} response (HTTP ${r.status})`);
      applied = v;
    } else if ((oc.applied ?? []).includes(r.status) || (oc.applied === undefined && r.status >= 200 && r.status < 300)) {
      applied = true;
    } else if ((oc.rejected ?? [409, 422]).includes(r.status)) {
      applied = false;
    } else {
      throw new SutError(`${event}: unexpected HTTP ${r.status} ${r.text.slice(0, 200)}`);
    }
    let doc = r.body;
    if (this.cfg.state.request) {
      const s = await this.send(this.cfg.state.request, "read state");
      if (s.status < 200 || s.status >= 300) throw new SutError(`read state: HTTP ${s.status} ${s.text.slice(0, 200)}`);
      doc = s.body;
    }
    return { applied, state: this.stateFrom(doc) };
  }

  private fillHeaders(h: Record<string, string> | undefined): Record<string, string> {
    if (!h) return {};
    return Object.fromEntries(Object.entries(h).map(([k, v]) => [k, String(v).replace(WORKER_ALL, String(this.worker))]));
  }

  abort(): void {
    this.ctl.abort();
    this.ctl = new AbortController();
  }

  close(): void {}
}
