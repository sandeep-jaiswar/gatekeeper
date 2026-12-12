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
//     # Optional, for corporate networks (docs/wiki/Adapter-HTTP.md): auth (bearer, basic, oauth2 client
//     # credentials), tls (ca, cert, key, passphrase, insecureSkipVerify), proxy, retry, timeoutMs.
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
import { dirname, resolve as resolvePath } from "node:path";
import { parse as parseYaml } from "yaml";
import type { Value } from "./expr.js";
import type { Params, State } from "./interpreter.js";
import type { ScalarType, Spec } from "./spec.js";
import { checkObserve, Sut, SutCapabilities, SutError, SutStep } from "./sut.js";
import {
  AuthSettings, Authenticator, IDEMPOTENT, NO_RETRY, ProxySetting, RETRY_DEFAULTS, Redactor, RetrySettings, SENSITIVE_HEADER, TlsSettings,
  Transport, showUrl,
} from "./httptransport.js";

export interface HttpRequestSpec {
  method: string;
  path: string;
  body?: unknown;
  headers?: Record<string, string>;
  // Allow (true) or forbid (false) retrying this request; the default retries idempotent methods only.
  retry?: boolean;
  timeoutMs?: number;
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
  // All optional; see docs/wiki/Adapter-HTTP.md.
  timeoutMs?: number;
  auth?: AuthSettings;
  tls?: TlsSettings;
  proxy?: ProxySetting;
  retry?: RetrySettings;
  // Values that must never appear in any output: credentials, ${env:...} values used in headers, bodies or paths.
  secrets?: string[];
}

// ---- config ----------------------------------------------------------------------------------------

function expandEnv(text: string, used: string[] = []): string {
  return text.replace(/\$\{env:([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g, (_, name: string, dflt?: string) => {
    const v = process.env[name];
    if (v !== undefined && v !== "") {
      used.push(v);
      return v;
    }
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
  if (o.retry !== undefined && typeof o.retry !== "boolean") throw new Error(`${where}.retry must be true or false`);
  const timeoutMs = positiveInt(o.timeoutMs, `${where}.timeoutMs`);
  return { method, path: o.path, body: o.body, headers, retry: o.retry, timeoutMs };
}

function positiveInt(v: unknown, where: string): number | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== "number" || !Number.isInteger(v) || v <= 0) throw new Error(`${where} must be a positive integer`);
  return v;
}

const str = (v: unknown, where: string): string => {
  if (typeof v !== "string" || v === "") throw new Error(`${where} must be a non-empty string`);
  return v;
};

const optStr = (v: unknown, where: string): string | undefined => (v === undefined ? undefined : str(v, where));

function strList(v: unknown, where: string): string[] {
  const l = Array.isArray(v) ? v : [v];
  return l.map((x, i) => str(x, `${where}[${i}]`));
}

function parseAuth(v: unknown): AuthSettings | undefined {
  if (v === undefined) return undefined;
  const o = obj(v, "http.auth");
  const kinds = ["bearer", "basic", "oauth2"].filter((k) => o[k] !== undefined);
  if (kinds.length !== 1 || Object.keys(o).length !== 1) throw new Error("http.auth must have exactly one of bearer, basic, oauth2");
  if (kinds[0] === "bearer") return { kind: "bearer", token: str(o.bearer, "http.auth.bearer") };
  if (kinds[0] === "basic") {
    const b = obj(o.basic, "http.auth.basic");
    return { kind: "basic", username: str(b.username, "http.auth.basic.username"), password: str(b.password, "http.auth.basic.password") };
  }
  const a = obj(o.oauth2, "http.auth.oauth2");
  const tokenUrl = str(a.tokenUrl, "http.auth.oauth2.tokenUrl");
  if (!/^https?:\/\//i.test(tokenUrl)) throw new Error("http.auth.oauth2.tokenUrl must be an http(s) URL");
  const clientAuth = a.clientAuth === undefined ? "body" : a.clientAuth;
  if (clientAuth !== "body" && clientAuth !== "basic") throw new Error("http.auth.oauth2.clientAuth must be body or basic");
  const params = a.params === undefined ? undefined : Object.fromEntries(Object.entries(obj(a.params, "http.auth.oauth2.params")).map(([k, x]) => [k, String(x)]));
  return {
    kind: "oauth2",
    tokenUrl,
    clientId: str(a.clientId, "http.auth.oauth2.clientId"),
    clientSecret: str(a.clientSecret, "http.auth.oauth2.clientSecret"),
    scope: a.scope === undefined ? undefined : strList(a.scope, "http.auth.oauth2.scope").join(" "),
    audience: optStr(a.audience, "http.auth.oauth2.audience"),
    clientAuth,
    params,
  };
}

function parseTls(v: unknown, baseDir: string): TlsSettings | undefined {
  if (v === undefined) return undefined;
  const o = obj(v, "http.tls");
  const read = (p: unknown, where: string): string => {
    const file = resolvePath(baseDir, str(p, where));
    try {
      return readFileSync(file, "utf8");
    } catch {
      throw new Error(`${where}: cannot read ${file}`);
    }
  };
  if ((o.cert === undefined) !== (o.key === undefined)) throw new Error("http.tls.cert and http.tls.key must be given together");
  if (o.insecureSkipVerify !== undefined && typeof o.insecureSkipVerify !== "boolean") throw new Error("http.tls.insecureSkipVerify must be true or false");
  return {
    ca: o.ca === undefined ? undefined : strList(o.ca, "http.tls.ca").map((p, i) => read(p, `http.tls.ca[${i}]`)),
    cert: o.cert === undefined ? undefined : read(o.cert, "http.tls.cert"),
    key: o.key === undefined ? undefined : read(o.key, "http.tls.key"),
    passphrase: optStr(o.passphrase, "http.tls.passphrase"),
    insecureSkipVerify: o.insecureSkipVerify === true,
  };
}

function parseProxy(v: unknown): ProxySetting | undefined {
  if (v === undefined) return undefined;
  if (v === false || v === "none") return { mode: "none" };
  const o = typeof v === "string" ? { url: v } : obj(v, "http.proxy");
  const url = str(o.url, "http.proxy.url");
  if (!/^(http:\/\/)?[^/]+/i.test(url) || /^https:/i.test(url)) throw new Error("http.proxy must be an http:// proxy URL (or none)");
  return { mode: "url", url, noProxy: o.noProxy === undefined ? undefined : strList(o.noProxy, "http.proxy.noProxy").flatMap((x) => x.split(",")).map((x) => x.trim()).filter((x) => x) };
}

function parseRetry(v: unknown): RetrySettings | undefined {
  if (v === undefined) return undefined;
  if (v === false) return NO_RETRY;
  const o = v === true ? {} : obj(v, "http.retry");
  const n = (k: string, d: number, min: number, max: number): number => {
    const x = o[k] ?? d;
    if (typeof x !== "number" || !Number.isInteger(x) || x < min || x > max) throw new Error(`http.retry.${k} must be an integer from ${min} to ${max}`);
    return x;
  };
  const st = statuses(o.statuses, "http.retry.statuses") ?? RETRY_DEFAULTS.statuses;
  const r = { retries: n("retries", RETRY_DEFAULTS.retries, 0, 10), statuses: st, baseDelayMs: n("baseDelayMs", RETRY_DEFAULTS.baseDelayMs, 0, 60_000), maxDelayMs: n("maxDelayMs", RETRY_DEFAULTS.maxDelayMs, 0, 300_000) };
  if (r.maxDelayMs < r.baseDelayMs) throw new Error("http.retry.maxDelayMs must be at least baseDelayMs");
  return r;
}

// Every string a ${env:...} value may have ended up in, besides the base URL: headers, bodies, paths, auth,
// the key passphrase and the proxy.
function collectSecrets(cfg: HttpConfig, used: string[]): string[] {
  const hay: string[] = [];
  const reqs = [cfg.reset, ...Object.values(cfg.events), ...(cfg.state.request ? [cfg.state.request] : [])];
  for (const r of reqs) hay.push(r.path, JSON.stringify(r.body ?? ""), ...Object.values(r.headers ?? {}));
  hay.push(...Object.values(cfg.headers));
  const a = cfg.auth;
  if (a?.kind === "bearer") hay.push(a.token);
  if (a?.kind === "basic") hay.push(a.username, a.password);
  if (a?.kind === "oauth2") hay.push(a.clientId, a.clientSecret, ...Object.values(a.params ?? {}));
  if (cfg.tls?.passphrase) hay.push(cfg.tls.passphrase);
  if (cfg.proxy?.mode === "url") hay.push(cfg.proxy.url);
  const secrets = new Set<string>();
  for (const v of used) if (v.length >= 4 && hay.some((h) => h.includes(v) || h.includes(JSON.stringify(v).slice(1, -1)))) secrets.add(v);
  // Sensitive headers are secret whatever their source; keep the credential after a scheme word too.
  for (const hs of [cfg.headers, ...reqs.map((r) => r.headers ?? {})]) {
    for (const [k, v] of Object.entries(hs)) {
      if (!SENSITIVE_HEADER.test(k) || typeof v !== "string") continue;
      secrets.add(v);
      const m = /^\s*\w+\s+(\S.*)$/.exec(v);
      if (m) secrets.add(m[1]);
    }
  }
  if (a?.kind === "bearer") secrets.add(a.token);
  if (a?.kind === "basic") {
    secrets.add(a.password);
    secrets.add(Buffer.from(`${a.username}:${a.password}`).toString("base64"));
  }
  if (a?.kind === "oauth2") secrets.add(a.clientSecret);
  if (cfg.tls?.passphrase) secrets.add(cfg.tls.passphrase);
  for (const u of [cfg.baseUrl, cfg.proxy?.mode === "url" ? cfg.proxy.url : "", a?.kind === "oauth2" ? a.tokenUrl : ""]) {
    try {
      const url = new URL(/^[a-z]+:\/\//i.test(u) ? u : `http://${u}`);
      if (url.password) secrets.add(decodeURIComponent(url.password));
    } catch {
      /* not a URL */
    }
  }
  return [...secrets].filter((x) => x !== "");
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

// Errors never carry a secret: whatever was substituted from the environment is masked in the message, since a
// YAML syntax error quotes the offending line.
export function parseHttpConfig(spec: Spec, text: string, baseDir: string = process.cwd()): HttpConfig {
  const used: string[] = [];
  try {
    return parseExpanded(spec, text, baseDir, used);
  } catch (e) {
    const r = new Redactor();
    for (const v of used) if (v.length >= 4) r.add(v);
    throw new Error(r.redact((e as Error).message));
  }
}

function parseExpanded(spec: Spec, text: string, baseDir: string, used: string[]): HttpConfig {
  const doc = obj(parseYaml(expandEnv(text, used)), "config");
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

  const cfg: HttpConfig = {
    baseUrl: h.baseUrl.replace(/\/+$/, ""),
    baseUrls,
    maxWorkers: baseUrls ? baseUrls.length : WORKER.test(JSON.stringify(h)) ? Number.POSITIVE_INFINITY : 1,
    headers: h.headers === undefined ? {} : (obj(h.headers, "http.headers") as Record<string, string>),
    reset,
    observe,
    events,
    outcome: outcome(h.outcome, "http.outcome"),
    state: { request: st.request === undefined ? undefined : request(st.request, "http.state.request"), fields },
    timeoutMs: positiveInt(h.timeoutMs, "http.timeoutMs"),
    auth: parseAuth(h.auth),
    tls: parseTls(h.tls, baseDir),
    proxy: parseProxy(h.proxy),
    retry: parseRetry(h.retry),
  };
  if (cfg.auth && Object.keys(cfg.headers).some((k) => k.toLowerCase() === "authorization")) {
    throw new Error("give either http.auth or an Authorization header in http.headers, not both");
  }
  cfg.secrets = collectSecrets(cfg, used);
  return cfg;
}

export function loadHttpConfig(spec: Spec, path: string): HttpConfig {
  return parseHttpConfig(spec, readFileSync(path, "utf8"), dirname(resolvePath(path)));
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

export interface HttpSutOptions {
  log?: (line: string) => void; // transport events (token fetches, retries); never carries a secret
  warn?: (line: string) => void; // defaults to stderr
  env?: NodeJS.ProcessEnv; // proxy variables; defaults to process.env
  sleep?: (ms: number) => Promise<void>;
}

export class HttpSut implements Sut {
  private readonly baseUrl: string;
  private readonly headers: Record<string, string>;
  readonly observe?: string[];
  readonly resetsTo: "any" | "initial";
  private redactor = new Redactor();
  private transport: Transport;
  private auth?: Authenticator;
  private timeoutMs: number;
  private retry: RetrySettings;

  // `caps` (from the command line) overrides the config's `observe` and `reset.to`. `worker` is this instance's
  // worker number in a parallel run: it picks the entry of baseUrls and fills {{worker}} templates.
  constructor(
    private spec: Spec,
    private cfg: HttpConfig,
    timeoutMs = 10_000,
    caps: SutCapabilities = {},
    readonly worker = 0,
    opts: HttpSutOptions = {},
  ) {
    const w = String(worker);
    this.baseUrl = (cfg.baseUrls?.[worker] ?? cfg.baseUrl).replace(WORKER_ALL, w);
    this.headers = Object.fromEntries(Object.entries(cfg.headers).map(([k, v]) => [k, String(v).replace(WORKER_ALL, w)]));
    this.observe = caps.observe ? checkObserve(spec, caps.observe, "observe") : cfg.observe;
    for (const f of this.observe ?? spec.fields.map((x) => x.name)) {
      if (!cfg.state.fields[f]) throw new Error(`field ${f} is observed but http.state.fields has no entry for it`);
    }
    this.resetsTo = caps.resetsTo ?? cfg.reset.to;
    for (const x of cfg.secrets ?? []) this.redactor.add(x);
    this.timeoutMs = cfg.timeoutMs ?? timeoutMs;
    this.retry = cfg.retry ?? NO_RETRY;
    const log = opts.log ? (l: string) => opts.log!(this.redactor.redact(l)) : undefined;
    if (cfg.tls?.insecureSkipVerify) {
      (opts.warn ?? ((l: string) => console.error(l)))(
        "WARNING: http.tls.insecureSkipVerify is true: TLS certificates are NOT verified, so anyone on the network path can impersonate the service " +
          "and read the credentials sent to it. Use http.tls.ca with your CA bundle instead.",
      );
    }
    this.transport = new Transport({ tls: cfg.tls, proxy: cfg.proxy ?? { mode: "env" }, redactor: this.redactor, log, env: opts.env, sleep: opts.sleep });
    if (cfg.auth) this.auth = new Authenticator(cfg.auth, this.transport, this.redactor, { timeoutMs: this.timeoutMs, retry: this.retry, log });
    if (cfg.proxy?.mode === "url") log?.(`http: using proxy ${showUrl(/^[a-z]+:\/\//i.test(cfg.proxy.url) ? cfg.proxy.url : `http://${cfg.proxy.url}`)}`);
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
    try {
      return await this.sendRaw(req, what, state, params, event);
    } catch (e) {
      if (e instanceof SutError) throw new SutError(this.redactor.redact(e.message));
      throw new SutError(this.redactor.redact(`${what}: ${(e as Error).message}`));
    }
  }

  private async sendRaw(req: HttpRequestSpec, what: string, state?: State, params?: Params, event?: string): Promise<{ status: number; body: unknown; text: string }> {
    const urlText = this.baseUrl + (this.fill(req.path, state, params, event, true) as string);
    const body = req.body === undefined ? undefined : JSON.stringify(this.fill(req.body, state, params, event));
    let url: URL;
    try {
      url = new URL(urlText);
    } catch {
      throw new SutError(`${what}: ${req.method} ${urlText} is not a valid URL`);
    }
    const lower = (h: Record<string, string> | undefined): Record<string, string> => Object.fromEntries(Object.entries(h ?? {}).map(([k, v]) => [k.toLowerCase(), String(v)]));
    const retryAllowed = req.retry ?? IDEMPOTENT.has(req.method);
    const timeoutMs = req.timeoutMs ?? this.timeoutMs;
    const attempt = async (): Promise<{ status: number; text: string }> => {
      const headers: Record<string, string> = {
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
        ...(this.auth ? { authorization: await this.auth.header() } : {}),
        ...lower(this.headers),
        ...lower(this.fillHeaders(req.headers)),
      };
      try {
        const r = await this.transport.send({ url, method: req.method, headers, body, timeoutMs, retry: this.retry, retryAllowed, what });
        return { status: r.status, text: r.text };
      } catch (e) {
        throw new SutError(`${what}: ${req.method} ${showUrl(url)} failed: ${(e as Error).message}`);
      }
    };
    let res = await attempt();
    if (res.status === 401 && this.auth?.refreshable) {
      // The token may have been revoked or have expired early. A 401 means nothing was applied, so asking again
      // with a fresh token is safe even for a POST.
      this.auth.invalidate();
      res = await attempt();
    }
    let parsed: unknown;
    try {
      parsed = res.text.trim() === "" ? undefined : JSON.parse(res.text);
    } catch {
      parsed = undefined;
    }
    return { status: res.status, body: parsed, text: res.text };
  }

  // Every message that leaves the adapter passes through the redactor: response bodies may echo credentials.
  private async guard<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof SutError) throw new SutError(this.redactor.redact(e.message));
      throw e;
    }
  }

  reset(state: State): Promise<void> {
    return this.guard(() => this.resetRaw(state));
  }

  step(event: string, params: Params): Promise<SutStep> {
    return this.guard(() => this.stepRaw(event, params));
  }

  private async resetRaw(state: State): Promise<void> {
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

  private async stepRaw(event: string, params: Params): Promise<SutStep> {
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

  close(): void {
    this.transport.close();
  }

  private fillHeaders(h: Record<string, string> | undefined): Record<string, string> {
    if (!h) return {};
    return Object.fromEntries(Object.entries(h).map(([k, v]) => [k, String(v).replace(WORKER_ALL, String(this.worker))]));
  }

  // Called when a case runs past --case-timeout: the requests in flight fail and are not retried.
  abort(): void {
    this.transport.abortAll();
  }
}
