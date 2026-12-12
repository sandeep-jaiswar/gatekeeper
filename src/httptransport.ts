// The network layer of the config-only HTTP adapter (src/httpsut.ts), for services behind corporate networks:
// custom CA bundles and mutual TLS, HTTP(S)_PROXY / NO_PROXY and explicit proxies (CONNECT tunnels for https),
// retries with exponential backoff and jitter, OAuth 2.0 client-credentials tokens, and secret redaction.
// Node built-ins only (node:http, node:https, node:tls): no new dependency.
import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";

// ---- secret redaction --------------------------------------------------------------------------------

export const REDACTED = "***";

// Header names whose values are always secret, whatever their source.
export const SENSITIVE_HEADER = /^(authorization|proxy-authorization|cookie|set-cookie)$|token|secret|passw|api[-_]?key|session/i;

// Replaces every known secret in a text with ***. Secrets are registered as they become known (config values
// from ${env:...}, auth credentials, OAuth tokens fetched at run time); each is also matched URL-encoded,
// JSON-escaped and base64-encoded, the forms in which a server most often echoes it back.
export class Redactor {
  private secrets = new Set<string>();
  private sorted: string[] = [];

  add(secret: string | undefined): void {
    if (secret === undefined || secret === "") return;
    for (const v of [secret, encodeURIComponent(secret), JSON.stringify(secret).slice(1, -1), Buffer.from(secret).toString("base64")]) {
      if (v !== "") this.secrets.add(v);
    }
    this.sorted = [...this.secrets].sort((a, b) => b.length - a.length);
  }

  redact(text: string): string {
    let out = text;
    for (const s of this.sorted) out = out.split(s).join(REDACTED);
    return out;
  }

  // A header map with sensitive headers replaced by *** and known secrets redacted in the rest.
  headers(h: Record<string, string>): Record<string, string> {
    return Object.fromEntries(Object.entries(h).map(([k, v]) => [k, SENSITIVE_HEADER.test(k) ? REDACTED : this.redact(v)]));
  }
}

// A URL for display: user info is masked and known secrets are redacted.
export function showUrl(url: URL | string, redactor?: Redactor): string {
  const u = new URL(String(url));
  if (u.username || u.password) {
    u.username = u.username ? REDACTED : "";
    u.password = u.password ? REDACTED : "";
  }
  const text = u.href.replace(/%2A%2A%2A/g, REDACTED);
  return redactor ? redactor.redact(text) : text;
}

// ---- configuration -------------------------------------------------------------------------------------

export interface TlsSettings {
  ca?: string[]; // PEM text, added to Node's built-in roots
  cert?: string; // PEM text
  key?: string; // PEM text
  passphrase?: string;
  insecureSkipVerify?: boolean;
}

export type ProxySetting = { mode: "env" } | { mode: "none" } | { mode: "url"; url: string; noProxy?: string[] };

export interface RetrySettings {
  retries: number; // extra attempts after the first
  statuses: number[];
  baseDelayMs: number;
  maxDelayMs: number;
}

export const NO_RETRY: RetrySettings = { retries: 0, statuses: [], baseDelayMs: 0, maxDelayMs: 0 };
export const RETRY_DEFAULTS: RetrySettings = { retries: 3, statuses: [502, 503, 504], baseDelayMs: 100, maxDelayMs: 2000 };

// Methods that RFC 9110 defines as idempotent: repeating one has the same effect on the server as sending it
// once. Only these are retried unless a request opts in with `retry: true`.
export const IDEMPOTENT = new Set(["GET", "HEAD", "OPTIONS", "TRACE", "PUT", "DELETE"]);

// ---- proxies -------------------------------------------------------------------------------------------

function hostOnly(h: string): string {
  return h.replace(/^\[|\]$/g, "").toLowerCase();
}

// True when NO_PROXY-style entries exempt the target: "*", a host name (which also matches its subdomains),
// ".example.com" or "*.example.com", an IP address, each optionally with ":port".
export function noProxyMatches(target: URL, entries: string[]): boolean {
  const host = hostOnly(target.hostname);
  const port = target.port || (target.protocol === "https:" ? "443" : "80");
  for (const raw of entries) {
    let e = raw.trim().toLowerCase();
    if (e === "") continue;
    if (e === "*") return true;
    let ePort: string | undefined;
    const m = /^(\[[^\]]+\]|[^:]+):(\d+)$/.exec(e);
    if (m) {
      e = m[1];
      ePort = m[2];
    }
    e = hostOnly(e).replace(/^\*?\./, "");
    if (ePort !== undefined && ePort !== port) continue;
    if (host === e || host.endsWith(`.${e}`)) return true;
  }
  return false;
}

const splitList = (v: string | undefined): string[] => (v ? v.split(",").map((s) => s.trim()).filter((s) => s !== "") : []);

// The proxy for a target URL, or undefined for a direct connection. With the default setting the standard
// environment variables decide: HTTPS_PROXY for https targets, HTTP_PROXY for http targets (upper or lower
// case), minus the NO_PROXY exemptions.
export function proxyFor(target: URL, setting: ProxySetting, env: NodeJS.ProcessEnv = process.env): URL | undefined {
  if (setting.mode === "none") return undefined;
  // An explicit proxy in the config is used as written: its own noProxy list decides exemptions, and the
  // environment's NO_PROXY is not consulted. Only the default setting reads NO_PROXY.
  const noProxy = setting.mode === "url" ? setting.noProxy ?? [] : splitList(env.NO_PROXY ?? env.no_proxy);
  let proxy: string | undefined;
  if (setting.mode === "url") proxy = setting.url;
  else proxy = target.protocol === "https:" ? (env.HTTPS_PROXY ?? env.https_proxy) : (env.HTTP_PROXY ?? env.http_proxy);
  if (!proxy) return undefined;
  if (noProxyMatches(target, noProxy)) return undefined;
  const u = new URL(/^[a-z]+:\/\//i.test(proxy) ? proxy : `http://${proxy}`);
  if (u.protocol !== "http:") throw new TransportError(`proxy ${showUrl(u)}: only http:// proxies are supported`, "PROXY_CONFIG");
  return u;
}

function proxyAuthorization(proxy: URL): Record<string, string> {
  if (!proxy.username && !proxy.password) return {};
  const cred = `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`;
  return { "proxy-authorization": `Basic ${Buffer.from(cred).toString("base64")}` };
}

// ---- requests ------------------------------------------------------------------------------------------

export class TransportError extends Error {
  constructor(
    message: string,
    public code: string,
  ) {
    super(message);
    this.name = "TransportError";
  }
}

// Errors where the request may simply be sent again: the connection failed or broke, or the attempt timed out.
const RETRYABLE_CODES = new Set(["ECONNREFUSED", "ECONNRESET", "EPIPE", "ETIMEDOUT", "EAI_AGAIN", "ENETUNREACH", "EHOSTUNREACH", "ECONNABORTED", "TIMEOUT", "PROXY_UNAVAILABLE"]);

const TLS_HINT = /CERT|SELF_SIGNED|UNABLE_TO_(GET|VERIFY)|ALTNAME/;

export interface RawResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  text: string;
}

export interface SendOptions {
  url: URL;
  method: string;
  headers: Record<string, string>; // lower-case names
  body?: string;
  timeoutMs: number;
  retry: RetrySettings;
  retryAllowed: boolean;
  what: string; // for log lines, e.g. "step Tick"
}

export interface TransportOptions {
  tls?: TlsSettings;
  proxy: ProxySetting;
  redactor: Redactor;
  log?: (line: string) => void;
  env?: NodeJS.ProcessEnv;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
}

const sleepMs = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export class Transport {
  private httpAgent = new http.Agent({ keepAlive: true });
  private httpsAgent: https.Agent;
  private tlsOptions: tls.ConnectionOptions;
  private inflight = new Set<AbortController>();
  private abortSeq = 0;

  constructor(private o: TransportOptions) {
    const t = o.tls ?? {};
    this.tlsOptions = {
      ...(t.ca ? { ca: [...tls.rootCertificates, ...t.ca] } : {}),
      ...(t.cert ? { cert: t.cert, key: t.key, passphrase: t.passphrase } : {}),
      rejectUnauthorized: !t.insecureSkipVerify,
    };
    this.httpsAgent = new https.Agent({ keepAlive: true, ...this.tlsOptions });
  }

  private log(line: string): void {
    this.o.log?.(this.o.redactor.redact(line));
  }

  // Retries use exponential backoff with jitter: a random delay between half and all of
  // min(max, base * 2^attempt). A numeric Retry-After header is honoured up to the same cap.
  async send(s: SendOptions): Promise<RawResponse> {
    const random = this.o.random ?? Math.random;
    const sleep = this.o.sleep ?? sleepMs;
    const delay = (attempt: number, retryAfter?: string): number => {
      const cap = Math.min(s.retry.maxDelayMs, s.retry.baseDelayMs * 2 ** attempt);
      const ra = retryAfter !== undefined && /^\d+$/.test(retryAfter.trim()) ? Number(retryAfter) * 1000 : undefined;
      if (ra !== undefined) return Math.min(s.retry.maxDelayMs, ra);
      return Math.round(cap / 2 + (random() * cap) / 2);
    };
    const retries = s.retryAllowed ? s.retry.retries : 0;
    const seq = this.abortSeq;
    for (let attempt = 0; ; attempt++) {
      if (this.abortSeq !== seq) throw new TransportError("aborted (the case timed out)", "ABORTED");
      try {
        const r = await this.follow(s);
        if (attempt < retries && s.retry.statuses.includes(r.status)) {
          const ms = delay(attempt, r.headers["retry-after"] as string | undefined);
          this.log(`http: ${s.what}: ${s.method} ${showUrl(s.url)} answered HTTP ${r.status}; retry ${attempt + 1}/${retries} in ${ms} ms`);
          await sleep(ms);
          continue;
        }
        return r;
      } catch (e) {
        const code = e instanceof TransportError ? e.code : "";
        if (attempt < retries && RETRYABLE_CODES.has(code)) {
          const ms = delay(attempt);
          this.log(`http: ${s.what}: ${s.method} ${showUrl(s.url)} failed (${(e as Error).message}); retry ${attempt + 1}/${retries} in ${ms} ms`);
          await sleep(ms);
          continue;
        }
        throw e;
      }
    }
  }

  // One attempt, following redirects the way fetch does: 303 (and 301/302 after a POST) become a GET without
  // a body; credentials are dropped when a redirect leaves the origin.
  private async follow(s: SendOptions): Promise<RawResponse> {
    let url = s.url;
    let method = s.method;
    let body = s.body;
    let headers = { ...s.headers };
    for (let hop = 0; hop <= 20; hop++) {
      const r = await this.once(url, method, headers, body, s.timeoutMs);
      const loc = r.headers.location;
      if (![301, 302, 303, 307, 308].includes(r.status) || typeof loc !== "string") return r;
      const next = new URL(loc, url);
      if ((r.status === 303 && method !== "HEAD") || ((r.status === 301 || r.status === 302) && method === "POST")) {
        method = "GET";
        body = undefined;
        const { "content-type": _ct, "content-length": _cl, ...rest } = headers;
        headers = rest;
      }
      if (next.origin !== url.origin) {
        const { authorization: _a, cookie: _c, ...rest } = headers;
        headers = rest;
      }
      url = next;
    }
    throw new TransportError(`too many redirects from ${showUrl(s.url)}`, "REDIRECTS");
  }

  private once(url: URL, method: string, headers: Record<string, string>, body: string | undefined, timeoutMs: number): Promise<RawResponse> {
    const ac = new AbortController();
    this.inflight.add(ac);
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    const proxy = proxyFor(url, this.o.proxy, this.o.env);
    const payload = body === undefined ? undefined : Buffer.from(body, "utf8");
    const h: Record<string, string> = { ...headers, ...(payload ? { "content-length": String(payload.length) } : {}) };
    const fail = (e: unknown): TransportError => {
      if (ac.signal.aborted) return new TransportError(`no answer within ${timeoutMs} ms`, "TIMEOUT");
      if (e instanceof TransportError) return e;
      const code = (e as { code?: string }).code ?? "ERROR";
      const msg = (e as Error).message;
      const hint = TLS_HINT.test(code) ? " (for a corporate or private CA, set http.tls.ca to its PEM bundle)" : "";
      return new TransportError(`${code === "ERROR" || msg.includes(code) ? msg : `${code}: ${msg}`}${hint}`, code);
    };
    const run = async (): Promise<RawResponse> => {
      let req: http.ClientRequest;
      if (url.protocol === "https:" && proxy) {
        const socket = await this.tunnel(proxy, url, ac.signal);
        const host = hostOnly(url.hostname);
        req = https.request(url, {
          method,
          headers: h,
          agent: null as unknown as undefined, // an agent would ignore createConnection; null means "use mine"
          signal: ac.signal,
          createConnection: () => tls.connect({ ...this.tlsOptions, socket, host, servername: net.isIP(host) ? undefined : host }),
        });
      } else if (proxy) {
        const target = new URL(url.href);
        target.username = "";
        target.password = "";
        req = http.request({
          host: hostOnly(proxy.hostname),
          port: proxy.port || 80,
          path: target.href,
          method,
          headers: { ...h, host: url.host, ...proxyAuthorization(proxy) },
          agent: this.httpAgent,
          signal: ac.signal,
        });
      } else if (url.protocol === "https:") {
        req = https.request(url, { method, headers: h, agent: this.httpsAgent, signal: ac.signal });
      } else if (url.protocol === "http:") {
        req = http.request(url, { method, headers: h, agent: this.httpAgent, signal: ac.signal });
      } else {
        throw new TransportError(`unsupported URL scheme ${url.protocol}`, "SCHEME");
      }
      return await new Promise<RawResponse>((resolve, reject) => {
        req.once("error", reject);
        req.once("response", (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.once("error", reject);
          res.once("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, text: Buffer.concat(chunks).toString("utf8") }));
        });
        req.end(payload);
      });
    };
    return run()
      .catch((e: unknown) => {
        throw fail(e);
      })
      .finally(() => {
        clearTimeout(timer);
        this.inflight.delete(ac);
      });
  }

  // Opens a CONNECT tunnel through an http:// proxy to the target's host and port.
  private tunnel(proxy: URL, target: URL, signal: AbortSignal): Promise<net.Socket> {
    const authority = `${target.hostname}:${target.port || 443}`;
    return new Promise((resolve, reject) => {
      const req = http.request({
        host: hostOnly(proxy.hostname),
        port: proxy.port || 80,
        method: "CONNECT",
        path: authority,
        headers: { host: authority, ...proxyAuthorization(proxy) },
        agent: false,
        signal,
      });
      const refused = (status: number | undefined): TransportError =>
        new TransportError(`proxy ${showUrl(proxy)} refused CONNECT ${authority}: HTTP ${status}`, [502, 503, 504].includes(status ?? 0) ? "PROXY_UNAVAILABLE" : "PROXY");
      req.once("connect", (res, socket) => {
        if (res.statusCode === 200) return resolve(socket);
        socket.destroy();
        reject(refused(res.statusCode));
      });
      // Some Node versions deliver a refusal as an ordinary response.
      req.once("response", (res) => {
        res.resume();
        reject(refused(res.statusCode));
      });
      req.once("error", (e) => {
        const code = (e as { code?: string }).code ?? "ERROR";
        reject(new TransportError(`proxy ${showUrl(proxy)}: ${code === "ERROR" ? e.message : code}`, code));
      });
      req.end();
    });
  }

  // Fails every request in flight now, and stops the retries of the ones waiting to be retried.
  abortAll(): void {
    this.abortSeq++;
    for (const ac of this.inflight) ac.abort();
  }

  close(): void {
    this.httpAgent.destroy();
    this.httpsAgent.destroy();
  }
}

// ---- authentication ------------------------------------------------------------------------------------

export type AuthSettings =
  | { kind: "bearer"; token: string }
  | { kind: "basic"; username: string; password: string }
  | {
      kind: "oauth2";
      tokenUrl: string;
      clientId: string;
      clientSecret: string;
      scope?: string;
      audience?: string;
      clientAuth: "body" | "basic";
      params?: Record<string, string>;
    };

// Produces the Authorization header value. OAuth 2.0 client-credentials tokens are fetched on first use,
// cached, and fetched again shortly before they expire (or when the service answers 401).
export class Authenticator {
  private token?: { value: string; refreshAt: number };
  private inflight?: Promise<string>;

  constructor(
    private auth: AuthSettings,
    private transport: Transport,
    private redactor: Redactor,
    private opts: { timeoutMs: number; retry: RetrySettings; log?: (line: string) => void; now?: () => number },
  ) {}

  get refreshable(): boolean {
    return this.auth.kind === "oauth2";
  }

  invalidate(): void {
    this.token = undefined;
  }

  async header(): Promise<string> {
    const a = this.auth;
    if (a.kind === "bearer") return `Bearer ${a.token}`;
    if (a.kind === "basic") return `Basic ${Buffer.from(`${a.username}:${a.password}`).toString("base64")}`;
    const now = (this.opts.now ?? Date.now)();
    if (this.token && now < this.token.refreshAt) return `Bearer ${this.token.value}`;
    this.inflight ??= this.fetchToken().finally(() => (this.inflight = undefined));
    return `Bearer ${await this.inflight}`;
  }

  private async fetchToken(): Promise<string> {
    const a = this.auth as Extract<AuthSettings, { kind: "oauth2" }>;
    const form = new URLSearchParams({ grant_type: "client_credentials" });
    if (a.scope) form.set("scope", a.scope);
    if (a.audience) form.set("audience", a.audience);
    for (const [k, v] of Object.entries(a.params ?? {})) form.set(k, v);
    const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded", accept: "application/json" };
    if (a.clientAuth === "basic") {
      headers.authorization = `Basic ${Buffer.from(`${encodeURIComponent(a.clientId)}:${encodeURIComponent(a.clientSecret)}`).toString("base64")}`;
    } else {
      form.set("client_id", a.clientId);
      form.set("client_secret", a.clientSecret);
    }
    const body = form.toString();
    this.redactor.add(body.match(/client_secret=([^&]*)/)?.[1]);
    const url = new URL(a.tokenUrl);
    const started = (this.opts.now ?? Date.now)();
    let r: RawResponse;
    try {
      // Asking for a token twice is harmless, so the token request is always retried on transient failures.
      r = await this.transport.send({ url, method: "POST", headers, body, timeoutMs: this.opts.timeoutMs, retry: this.opts.retry, retryAllowed: true, what: "OAuth token" });
    } catch (e) {
      throw new TransportError(`OAuth token request to ${showUrl(url)} failed: ${(e as Error).message}`, (e as TransportError).code ?? "ERROR");
    }
    let doc: Record<string, unknown> | undefined;
    try {
      doc = JSON.parse(r.text) as Record<string, unknown>;
    } catch {
      doc = undefined;
    }
    const token = doc?.access_token;
    if (r.status < 200 || r.status >= 300 || typeof token !== "string" || token === "") {
      const why = r.status >= 200 && r.status < 300 ? "the answer has no access_token" : `HTTP ${r.status}`;
      throw new TransportError(`OAuth token request to ${showUrl(url)} failed: ${why} ${r.text.slice(0, 200)}`, "AUTH");
    }
    this.redactor.add(token);
    const ttl = Number(doc?.expires_in);
    // Refresh before expiry: a tenth of the lifetime early, at most a minute early.
    const lifetime = Number.isFinite(ttl) && ttl > 0 ? ttl * 1000 : Infinity;
    const refreshAt = lifetime === Infinity ? Infinity : started + lifetime - Math.min(60_000, lifetime / 10);
    this.token = { value: token, refreshAt };
    this.opts.log?.(this.redactor.redact(`http: fetched an OAuth token from ${showUrl(url)}${lifetime === Infinity ? "" : `, valid for ${ttl} s`}`));
    return token;
  }
}
