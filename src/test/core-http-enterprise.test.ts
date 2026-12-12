// The HTTP adapter for corporate networks (src/httpsut.ts, src/httptransport.ts): OAuth 2.0 client credentials,
// static bearer/basic auth, custom CA and mutual TLS, proxies, retries and timeouts, and secret redaction.
// Every test runs against local servers: plain http, https with the throwaway certificates in
// src/test/fixtures/tls (regenerate with gen.sh), a fake OAuth token endpoint, a flaky endpoint and a small
// CONNECT proxy.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { FunctionalOptions, runFunctionalTests, functionalJson, functionalJunit, counterexampleTraces } from "../functional.js";
import { HttpSut, parseHttpConfig } from "../httpsut.js";
import { Authenticator, noProxyMatches, proxyFor, Redactor, Transport, NO_RETRY } from "../httptransport.js";
import { initialState } from "../interpreter.js";
import { InterpreterOracle } from "../oracle.js";
import { loadSpec, Spec } from "../spec.js";
import type { Sut } from "../sut.js";
import { repo } from "./core-fixtures.js";

const spec = (): Spec => loadSpec(join(repo, "spec", "counter.yaml"));
const fx = (name: string): string => join(repo, "src", "test", "fixtures", "tls", name);
const pem = (name: string): string => readFileSync(fx(name), "utf8");
const baseYaml = readFileSync(join(repo, "examples", "counter-http", "gatekeeper-http.yaml"), "utf8");
const noWait = async (): Promise<void> => {};

const opts = (o: Partial<FunctionalOptions> = {}): FunctionalOptions => ({
  seed: 7, count: 20, length: 12, witnesses: true, shrink: true, shrinkBudget: 100, minCoverage: 1, maxFailures: 1, ...o,
});

async function judge(sut: Sut, o: Partial<FunctionalOptions> = {}) {
  const s = spec();
  const oracle = new InterpreterOracle(s);
  try {
    return await runFunctionalTests(s, oracle, sut, opts(o));
  } finally {
    sut.close();
    oracle.close();
  }
}

type Handler = (req: http.IncomingMessage, res: http.ServerResponse, next: () => void) => void;
type Listener = http.Server | https.Server;

// A server in front of the example counter service. `front` may answer a request itself or call next().
async function counterServer(front: Handler, kind: { https?: https.ServerOptions } = {}, bug?: string): Promise<{ server: Listener; url: string; hits: string[]; close: () => Promise<void> }> {
  const mod = (await import(pathToFileURL(join(repo, "examples", "counter-http", "server.mjs")).href)) as {
    createCounterServer: (o: { bug?: string }) => http.Server;
  };
  const counter = mod.createCounterServer({ bug });
  const hits: string[] = [];
  const handler = (req: http.IncomingMessage, res: http.ServerResponse): void => {
    hits.push(`${req.method} ${req.url}`);
    front(req, res, () => counter.emit("request", req, res));
  };
  const server: Listener = kind.https ? https.createServer(kind.https, handler) : http.createServer(handler);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  return {
    server,
    url: `${kind.https ? "https" : "http"}://127.0.0.1:${port}`,
    hits,
    close: async () => {
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    },
  };
}

const passThrough: Handler = (_q, _s, next) => next();

// The config, with extra top-level keys of `http:` appended.
const cfgText = (url: string, extra = ""): string => baseYaml.replace("${env:COUNTER_URL:-http://127.0.0.1:8080}", url) + extra;
const parse = (text: string) => parseHttpConfig(spec(), text, fx("."));

function tokenEndpoint(opt: { expiresIn?: number } = {}) {
  const requests: { headers: http.IncomingHttpHeaders; form: URLSearchParams }[] = [];
  const issued: string[] = [];
  const server = http.createServer(async (req, res) => {
    let text = "";
    for await (const c of req) text += c;
    requests.push({ headers: req.headers, form: new URLSearchParams(text) });
    const token = `tok-${issued.length + 1}-SECRETTOKEN`;
    issued.push(token);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ access_token: token, token_type: "Bearer", expires_in: opt.expiresIn ?? 3600 }));
  });
  return { server, requests, issued };
}

async function listen(server: net.Server): Promise<number> {
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return (server.address() as AddressInfo).port;
}
const stop = (server: http.Server): Promise<void> => {
  server.closeAllConnections();
  return new Promise((r) => server.close(() => r()));
};

// ---- auth ----------------------------------------------------------------------------------------------

test("http auth: OAuth client credentials fetch one token, cache it and send it as the Authorization header", async () => {
  const idp = tokenEndpoint();
  const idpPort = await listen(idp.server);
  const api = await counterServer((req, res, next) => {
    if (req.headers.authorization !== `Bearer ${idp.issued[0]}`) {
      res.writeHead(401).end();
      return;
    }
    next();
  });
  process.env.GK_T_CLIENT_ID = "client-abc";
  process.env.GK_T_CLIENT_SECRET = "s3cr3t-value";
  try {
    const cfg = parse(
      cfgText(
        api.url,
        `\n  auth:\n    oauth2:\n      tokenUrl: http://127.0.0.1:${idpPort}/token\n      clientId: \${env:GK_T_CLIENT_ID}\n      clientSecret: \${env:GK_T_CLIENT_SECRET}\n      scope: [read, write]\n      audience: https://api.example.com\n`,
      ),
    );
    assert.equal(cfg.auth?.kind, "oauth2");
    const r = await judge(new HttpSut(spec(), cfg));
    assert.equal(r.failed, 0, r.cases.find((c) => c.failure)?.failure?.message);
    assert.equal(idp.requests.length, 1, "the token is cached across hundreds of requests");
    const f = idp.requests[0].form;
    assert.equal(f.get("grant_type"), "client_credentials");
    assert.equal(f.get("client_id"), "client-abc");
    assert.equal(f.get("client_secret"), "s3cr3t-value");
    assert.equal(f.get("scope"), "read write");
    assert.equal(f.get("audience"), "https://api.example.com");
  } finally {
    await api.close();
    await stop(idp.server);
  }
});

test("http auth: OAuth clientAuth basic sends the credentials in the Authorization header, not the body", async () => {
  const idp = tokenEndpoint();
  const port = await listen(idp.server);
  const t = new Transport({ proxy: { mode: "none" }, redactor: new Redactor() });
  try {
    const a = new Authenticator(
      { kind: "oauth2", tokenUrl: `http://127.0.0.1:${port}/t`, clientId: "id", clientSecret: "pw", clientAuth: "basic" },
      t,
      new Redactor(),
      { timeoutMs: 2000, retry: NO_RETRY },
    );
    assert.equal(await a.header(), `Bearer ${"tok-1-SECRETTOKEN"}`);
    assert.equal(idp.requests[0].headers.authorization, `Basic ${Buffer.from("id:pw").toString("base64")}`);
    assert.equal(idp.requests[0].form.get("client_secret"), null);
  } finally {
    t.close();
    await stop(idp.server);
  }
});

test("http auth: a token is refreshed before it expires", async () => {
  const idp = tokenEndpoint({ expiresIn: 100 });
  const port = await listen(idp.server);
  const t = new Transport({ proxy: { mode: "none" }, redactor: new Redactor() });
  let clock = 1_000_000;
  try {
    const a = new Authenticator({ kind: "oauth2", tokenUrl: `http://127.0.0.1:${port}/t`, clientId: "id", clientSecret: "pw", clientAuth: "body" }, t, new Redactor(), {
      timeoutMs: 2000,
      retry: NO_RETRY,
      now: () => clock,
    });
    assert.match(await a.header(), /tok-1/);
    clock += 80_000; // 100 s lifetime, refreshed 10 s early: still valid at 80 s
    assert.match(await a.header(), /tok-1/);
    assert.equal(idp.requests.length, 1);
    clock += 15_000; // 95 s: inside the early-refresh window
    assert.match(await a.header(), /tok-2/);
    assert.equal(idp.requests.length, 2);
  } finally {
    t.close();
    await stop(idp.server);
  }
});

test("http auth: a 401 invalidates the token and the request is repeated once with a fresh one", async () => {
  const idp = tokenEndpoint();
  const idpPort = await listen(idp.server);
  const api = await counterServer((req, res, next) => {
    // The first token was revoked at the service.
    if (req.headers.authorization === `Bearer ${idp.issued[0]}` && idp.issued.length < 2) {
      res.writeHead(401).end();
      return;
    }
    next();
  });
  try {
    const sut = new HttpSut(spec(), parse(cfgText(api.url, `\n  auth: { oauth2: { tokenUrl: "http://127.0.0.1:${idpPort}/t", clientId: a, clientSecret: b } }\n`)));
    await sut.reset(initialState(spec()));
    assert.equal(idp.requests.length, 2);
    sut.close();
  } finally {
    await api.close();
    await stop(idp.server);
  }
});

test("http auth: static bearer and basic credentials", async () => {
  const seen: string[] = [];
  const api = await counterServer((req, _res, next) => {
    seen.push(String(req.headers.authorization));
    next();
  });
  try {
    for (const auth of ["{ bearer: static-token-1 }", "{ basic: { username: alice, password: pw-1234 } }"]) {
      const sut = new HttpSut(spec(), parse(cfgText(api.url, `\n  auth: ${auth}\n`)));
      await sut.reset(initialState(spec()));
      sut.close();
    }
    assert.deepEqual(seen, ["Bearer static-token-1", `Basic ${Buffer.from("alice:pw-1234").toString("base64")}`]);
  } finally {
    await api.close();
  }
});

test("http auth: configuration errors", () => {
  assert.throws(() => parse(cfgText("http://x", "\n  auth: { bearer: a, basic: { username: u, password: p } }\n")), /exactly one of bearer, basic, oauth2/);
  assert.throws(() => parse(cfgText("http://x", "\n  auth: { bearer: a }\n  headers: { Authorization: x }\n")), /either http.auth or an Authorization header/);
  assert.throws(() => parse(cfgText("http://x", "\n  auth: { oauth2: { tokenUrl: ftp://x, clientId: a, clientSecret: b } }\n")), /tokenUrl must be an http\(s\) URL/);
});

// ---- TLS -----------------------------------------------------------------------------------------------

const serverTls = (): https.ServerOptions => ({ key: pem("server.key"), cert: pem("server.crt") });

test("http tls: a private CA is rejected until http.tls.ca names it; insecureSkipVerify works but warns loudly", async () => {
  const api = await counterServer(passThrough, { https: serverTls() });
  try {
    const bad = new HttpSut(spec(), parse(cfgText(api.url)));
    await assert.rejects(bad.reset(initialState(spec())), /http\.tls\.ca/);
    bad.close();

    const good = new HttpSut(spec(), parse(cfgText(api.url, "\n  tls: { ca: ca.crt }\n")));
    await good.reset(initialState(spec()));
    good.close();
    const r = await judge(new HttpSut(spec(), parse(cfgText(api.url, `\n  tls: { ca: [${JSON.stringify(fx("ca.crt"))}] }\n`))));
    assert.equal(r.failed, 0, r.cases.find((c) => c.failure)?.failure?.message);

    const warnings: string[] = [];
    const skip = new HttpSut(spec(), parse(cfgText(api.url, "\n  tls: { insecureSkipVerify: true }\n")), 5000, {}, 0, { warn: (l: string) => warnings.push(l) });
    await skip.reset(initialState(spec()));
    skip.close();
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /WARNING.*insecureSkipVerify.*NOT verified/);
  } finally {
    await api.close();
  }
});

test("http tls: mutual TLS with a client certificate and a passphrase from the environment", async () => {
  const api = await counterServer(
    (req, res, next) => {
      const sock = req.socket as import("node:tls").TLSSocket;
      if (!sock.authorized) {
        res.writeHead(403).end();
        return;
      }
      next();
    },
    { https: { ...serverTls(), ca: pem("ca.crt"), requestCert: true, rejectUnauthorized: false } },
  );
  process.env.GK_T_KEY_PASS = "test-passphrase";
  try {
    const noCert = new HttpSut(spec(), parse(cfgText(api.url, "\n  tls: { ca: ca.crt }\n")));
    await assert.rejects(noCert.reset(initialState(spec())), /reset: HTTP 403/);
    const mtls = new HttpSut(spec(), parse(cfgText(api.url, "\n  tls: { ca: ca.crt, cert: client.crt, key: client.key, passphrase: ${env:GK_T_KEY_PASS} }\n")));
    await mtls.reset(initialState(spec()));
    mtls.close();
  } finally {
    await api.close();
  }
  assert.throws(() => parse(cfgText("http://x", "\n  tls: { cert: client.crt }\n")), /given together/);
  assert.throws(() => parse(cfgText("http://x", "\n  tls: { ca: nope.pem }\n")), /cannot read/);
});

// ---- proxies -------------------------------------------------------------------------------------------

// A minimal forward proxy: CONNECT tunnels for https and absolute-URI forwarding for http.
async function proxyServer(requireAuth?: string) {
  const log: string[] = [];
  const tunnels = new Set<import("node:stream").Duplex>();
  const proxy = http.createServer((req, res) => {
    log.push(`${req.method} ${req.url}`);
    if (requireAuth && req.headers["proxy-authorization"] !== requireAuth) {
      res.writeHead(407).end();
      return;
    }
    const u = new URL(req.url!);
    const { "proxy-authorization": _pa, ...fwd } = req.headers;
    const up = http.request({ host: u.hostname, port: u.port, path: u.pathname + u.search, method: req.method, headers: fwd }, (r) => {
      res.writeHead(r.statusCode!, r.headers);
      r.pipe(res);
    });
    req.pipe(up);
  });
  proxy.on("connect", (req, client, head) => {
    log.push(`CONNECT ${req.url}`);
    if (requireAuth && req.headers["proxy-authorization"] !== requireAuth) {
      client.end("HTTP/1.1 407 Proxy Authentication Required\r\n\r\n");
      return;
    }
    const [host, port] = req.url!.split(":");
    const up = net.connect(Number(port), host, () => {
      tunnels.add(up).add(client);
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      up.write(head);
      up.pipe(client);
      client.pipe(up);
    });
    up.on("error", () => client.destroy());
    client.on("error", () => up.destroy());
  });
  const port = await listen(proxy);
  return { url: `http://127.0.0.1:${port}`, log, port, close: () => {
      for (const t of tunnels) t.destroy();
      return stop(proxy);
    },
  };
}

test("http proxy: NO_PROXY matching and environment selection", () => {
  const u = (s: string) => new URL(s);
  assert.ok(noProxyMatches(u("http://api.example.com"), ["example.com"]));
  assert.ok(noProxyMatches(u("http://api.example.com"), [".example.com"]));
  assert.ok(noProxyMatches(u("http://api.example.com"), ["*.example.com"]));
  assert.ok(!noProxyMatches(u("http://badexample.com"), ["example.com"]));
  assert.ok(noProxyMatches(u("http://10.0.0.1:8080"), ["10.0.0.1:8080"]));
  assert.ok(!noProxyMatches(u("http://10.0.0.1:9090"), ["10.0.0.1:8080"]));
  assert.ok(noProxyMatches(u("https://anything"), ["*"]));
  const env = { HTTPS_PROXY: "http://p:3128", http_proxy: "http://q:3129", NO_PROXY: "internal.test" };
  assert.equal(proxyFor(u("https://svc.example.com"), { mode: "env" }, env)?.host, "p:3128");
  assert.equal(proxyFor(u("http://svc.example.com"), { mode: "env" }, env)?.host, "q:3129");
  assert.equal(proxyFor(u("https://x.internal.test"), { mode: "env" }, env), undefined);
  assert.equal(proxyFor(u("https://svc.example.com"), { mode: "none" }, env), undefined);
  assert.equal(proxyFor(u("https://svc.example.com"), { mode: "url", url: "r:81" }, {})?.host, "r:81");
  assert.throws(() => proxyFor(u("http://a"), { mode: "url", url: "https://p" }, {}), /only http:\/\/ proxies/);
});

test("http proxy: an https service through an explicit proxy (CONNECT), with proxy credentials", async () => {
  const api = await counterServer(passThrough, { https: serverTls() });
  const auth = `Basic ${Buffer.from("pu:pp-secret").toString("base64")}`;
  const proxy = await proxyServer(auth);
  try {
    const url = `http://pu:pp-secret@127.0.0.1:${proxy.port}`;
    const sut = new HttpSut(spec(), parse(cfgText(api.url, `\n  tls: { ca: ca.crt }\n  proxy: ${url}\n`)));
    await sut.reset(initialState(spec()));
    sut.close();
    assert.ok(proxy.log[0].startsWith("CONNECT 127.0.0.1:"), proxy.log.join());
    assert.equal(api.hits.length, 1);

    const denied = new HttpSut(spec(), parse(cfgText(api.url, `\n  tls: { ca: ca.crt }\n  proxy: http://127.0.0.1:${proxy.port}\n`)));
    await assert.rejects(denied.reset(initialState(spec())), /refused CONNECT.*HTTP 407/);
  } finally {
    await api.close();
    await proxy.close();
  }
});

test("http proxy: HTTP_PROXY and NO_PROXY from the environment, and proxy: none", async () => {
  const api = await counterServer(passThrough);
  const proxy = await proxyServer();
  try {
    const viaEnv = new HttpSut(spec(), parse(cfgText(api.url)), 5000, {}, 0, { env: { HTTP_PROXY: proxy.url } });
    await viaEnv.reset(initialState(spec()));
    viaEnv.close();
    assert.equal(proxy.log.length, 1);
    assert.match(proxy.log[0], /^PUT http:\/\/127\.0\.0\.1:\d+\/test\/state$/);

    for (const [text, env] of [
      [cfgText(api.url), { HTTP_PROXY: proxy.url, NO_PROXY: "127.0.0.1" }],
      [cfgText(api.url, "\n  proxy: none\n"), { HTTP_PROXY: proxy.url }],
    ] as const) {
      const direct = new HttpSut(spec(), parse(text), 5000, {}, 0, { env });
      await direct.reset(initialState(spec()));
      direct.close();
    }
    assert.equal(proxy.log.length, 1, "the bypassed requests did not touch the proxy");
    assert.equal(api.hits.length, 3);
  } finally {
    await api.close();
    await proxy.close();
  }
});

// ---- retries and timeouts --------------------------------------------------------------------------------

// Fails the first `n` requests to a route with `how`, then lets them through.
function flaky(route: RegExp, n: number, how: "503" | "reset"): Handler {
  let left = n;
  return (req, res, next) => {
    if (route.test(`${req.method} ${req.url}`) && left-- > 0) {
      if (how === "reset") req.socket.destroy();
      else res.writeHead(503, { "retry-after": "0" }).end("busy");
      return;
    }
    next();
  };
}

const RETRY = "\n  retry: { retries: 3, baseDelayMs: 1, maxDelayMs: 4 }\n";

test("http retry: idempotent requests are retried on 503 and on connection resets", async () => {
  for (const how of ["503", "reset"] as const) {
    const api = await counterServer(flaky(/^PUT /, 2, how));
    try {
      const sut = new HttpSut(spec(), parse(cfgText(api.url, RETRY)));
      await sut.reset(initialState(spec()));
      sut.close();
      assert.equal(api.hits.length, 3, how);
    } finally {
      await api.close();
    }
  }
});

test("http retry: a non-idempotent POST is never retried unless the event opts in", async () => {
  const api = await counterServer(flaky(/^POST \/counter\/start/, 1, "503"));
  try {
    const cfg = parse(cfgText(api.url, RETRY));
    const sut = new HttpSut(spec(), cfg);
    await sut.reset(initialState(spec()));
    await assert.rejects(sut.step("Start", {}), /Start: unexpected HTTP 503/);
    assert.equal(api.hits.filter((h) => h.startsWith("POST")).length, 1, "sent exactly once");

    const optIn = parse(cfgText(api.url, RETRY).replace("Start: { method: POST, path: /counter/start }", "Start: { method: POST, path: /counter/start, retry: true }"));
    const sut2 = new HttpSut(spec(), optIn);
    await sut2.reset(initialState(spec()));
    const before = api.hits.length;
    const r = await sut2.step("Start", {});
    assert.equal(r.applied, true);
    assert.equal(api.hits.slice(before).filter((h) => h.startsWith("POST")).length, 1, "the 503 had been consumed; one POST succeeded");
    sut.close();
    sut2.close();
  } finally {
    await api.close();
  }
  // opt in with a server that keeps failing: retried up to the cap, then reported
  const bad = await counterServer(flaky(/^POST \/counter\/start/, 99, "503"));
  try {
    const cfg = parse(cfgText(bad.url, "\n  retry: { retries: 2, baseDelayMs: 1, maxDelayMs: 2 }\n").replace("Start: { method: POST, path: /counter/start }", "Start: { method: POST, path: /counter/start, retry: true }"));
    const sut = new HttpSut(spec(), cfg);
    await sut.reset(initialState(spec()));
    await assert.rejects(sut.step("Start", {}), /unexpected HTTP 503/);
    assert.equal(bad.hits.filter((h) => h.startsWith("POST")).length, 3, "1 attempt + 2 retries is the cap");
    sut.close();
  } finally {
    await bad.close();
  }
});

test("http retry: without a retry block nothing is retried, and statuses are configurable", async () => {
  const api = await counterServer(flaky(/^PUT /, 2, "503"));
  try {
    const sut = new HttpSut(spec(), parse(cfgText(api.url)));
    await assert.rejects(sut.reset(initialState(spec())), /reset: HTTP 503/);
    assert.equal(api.hits.length, 1);
    const sut2 = new HttpSut(spec(), parse(cfgText(api.url, "\n  retry: { statuses: [500], baseDelayMs: 1, maxDelayMs: 1 }\n")));
    await assert.rejects(sut2.reset(initialState(spec())), /reset: HTTP 503/);
    assert.equal(api.hits.length, 2, "503 is not in the configured list");
  } finally {
    await api.close();
  }
  assert.throws(() => parse(cfgText("http://x", "\n  retry: { retries: 50 }\n")), /retries must be an integer from 0 to 10/);
});

test("http retry: backoff is exponential, jittered and capped", async () => {
  const delays: number[] = [];
  const api = await counterServer((_q, res) => void res.writeHead(503).end());
  const t = new Transport({ proxy: { mode: "none" }, redactor: new Redactor(), sleep: async (ms) => void delays.push(ms), random: () => 1 });
  const t0 = new Transport({ proxy: { mode: "none" }, redactor: new Redactor(), sleep: async (ms) => void delays.push(ms), random: () => 0 });
  try {
    const send = (tr: Transport) =>
      tr.send({ url: new URL(`${api.url}/x`), method: "GET", headers: {}, timeoutMs: 2000, retry: { retries: 5, statuses: [503], baseDelayMs: 100, maxDelayMs: 500 }, retryAllowed: true, what: "t" });
    assert.equal((await send(t)).status, 503);
    assert.deepEqual(delays, [100, 200, 400, 500, 500], "doubles, then capped at maxDelayMs");
    delays.length = 0;
    await send(t0);
    assert.deepEqual(delays, [50, 100, 200, 250, 250], "jitter spans half to all of the step");
  } finally {
    t.close();
    t0.close();
    await api.close();
  }
});

test("http timeout: a per-request timeout bounds a service that never answers", async () => {
  const api = await counterServer(() => {});
  try {
    const t0 = Date.now();
    const sut = new HttpSut(spec(), parse(cfgText(api.url, "\n  timeoutMs: 150\n")), 10_000);
    await assert.rejects(sut.reset(initialState(spec())), /no answer within 150 ms/);
    assert.ok(Date.now() - t0 < 3000);
    sut.close();
  } finally {
    await api.close();
  }
});

// ---- redaction -------------------------------------------------------------------------------------------

const spawnCli = (args: string[], env: Record<string, string>): Promise<{ code: number; out: string }> =>
  new Promise((resolve) => {
    execFile(process.execPath, [join(repo, "dist", "cli.js"), ...args], { env: { ...process.env, ...env }, timeout: 120_000 }, (err, stdout, stderr) => {
      resolve({ code: (err as { code?: number } | null)?.code ?? 0, out: `${stdout}\n${stderr}` });
    });
  });

const SECRETS = {
  GK_T_API_KEY: "apikey-7f3a9c1e-VALUE",
  GK_T_BODY_SECRET: "bodysecret-55aa-VALUE",
  GK_T_CS: "clientsecret-99zz-VALUE",
  GK_T_COOKIE: "sessionid-abc123-VALUE",
};

function readAll(dir: string): string {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((d) => d.isFile())
    .map((d) => readFileSync(join(d.parentPath, d.name), "utf8"))
    .join("\n");
}

test("http redaction: no secret reaches the console, --verbose output, reports or counterexample files", async () => {
  const idp = tokenEndpoint();
  const idpPort = await listen(idp.server);
  // The service echoes every credential it receives into its error bodies, the worst case for leaks, and has
  // the "no-done" bug so the run diverges and writes a counterexample.
  const api = await counterServer(
    (req, res, next) => {
      const echo = `echo auth=${req.headers.authorization} key=${req.headers["x-api-key"]} cookie=${req.headers.cookie} body-secret=${SECRETS.GK_T_BODY_SECRET}`;
      if (req.method === "GET" && req.url === "/counter" && api.hits.length % 7 === 0) {
        res.writeHead(500, { "set-cookie": `s=${SECRETS.GK_T_COOKIE}` }).end(echo);
        return;
      }
      next();
    },
    {},
    "no-done",
  );
  const dir = mkdtempSync(join(tmpdir(), "gk-redact-"));
  const cfgFile = join(dir, "http.yaml");
  writeFileSync(
    cfgFile,
    cfgText(
      api.url,
      `\n  headers: { X-Api-Key: "\${env:GK_T_API_KEY}", Cookie: "sid=\${env:GK_T_COOKIE}" }\n  auth: { oauth2: { tokenUrl: "http://127.0.0.1:${idpPort}/t", clientId: cid, clientSecret: "\${env:GK_T_CS}" } }\n  retry: { baseDelayMs: 1, maxDelayMs: 2 }\n`,
    ).replace("armed: \"{{state.armed}}\" }", `armed: "{{state.armed}}", note: "\${env:GK_T_BODY_SECRET}" }`),
  );
  const out = join(dir, "out");
  try {
    const r = await spawnCli(
      ["test", join(repo, "spec", "counter.yaml"), "--http", cfgFile, "--oracle", "interpreter", "--verbose", "--count", "30", "--json", join(out, "r.json"), "--junit", join(out, "r.xml"), "--save-counterexamples", out],
      SECRETS,
    );
    assert.ok(r.code === 5 || r.code === 0, r.out);
    const text = `${r.out}\n${readAll(out)}`;
    const leaked = [...Object.values(SECRETS), ...idp.issued, ...idp.issued.map((t) => Buffer.from(t).toString("base64"))].filter((s) => text.includes(s));
    assert.deepEqual(leaked, [], `secrets leaked into the outputs:\n${text.slice(0, 3000)}`);
    assert.ok(idp.issued.length >= 1);
    assert.match(text, /\*\*\*/, "the echoed credentials appear redacted");
    assert.match(text, /fetched an OAuth token from/);
  } finally {
    await api.close();
    await stop(idp.server);
  }
});

test("http redaction: config errors and in-process reports never carry the secret", async () => {
  process.env.GK_T_API_KEY = SECRETS.GK_T_API_KEY;
  // A YAML syntax error quotes the offending line, which holds the expanded secret.
  const broken = cfgText("http://x").replace("http:\n", `http:\n  headers: { X-Api-Key: \${env:GK_T_API_KEY}, : [ }\n`);
  let message = "";
  try {
    parse(broken);
  } catch (e) {
    message = (e as Error).message;
  }
  assert.ok(message.length > 0);
  assert.ok(!message.includes(SECRETS.GK_T_API_KEY), message);

  // Reports built from a failing run.
  const api = await counterServer((req, res) => void res.writeHead(500).end(`bad key ${req.headers["x-api-key"]} ${req.headers.authorization}`));
  try {
    const s = spec();
    const sut = new HttpSut(s, parse(cfgText(api.url, `\n  headers: { X-Api-Key: "\${env:GK_T_API_KEY}" }\n  auth: { bearer: static-bearer-VALUE }\n`)));
    const oracle = new InterpreterOracle(s);
    const r = await runFunctionalTests(s, oracle, sut, opts());
    sut.close();
    const all = [functionalJson(s, r), functionalJunit(s, r), counterexampleTraces(s, r), r.cases.map((c) => c.failure?.message).join("\n")].join("\n");
    assert.match(all, /bad key \*\*\* Bearer \*\*\*/);
    for (const secret of [SECRETS.GK_T_API_KEY, "static-bearer-VALUE", Buffer.from("static-bearer-VALUE").toString("base64")]) assert.ok(!all.includes(secret), secret);
  } finally {
    await api.close();
  }
});

test("http redaction: sensitive header names are redacted whatever their value", () => {
  const r = new Redactor();
  r.add("tok-12345678");
  const h = r.headers({ Authorization: "Bearer x", Cookie: "a=b", "Set-Cookie": "c=d", "Proxy-Authorization": "Basic y", "X-Api-Key": "k", "X-Tenant": "acme tok-12345678" });
  assert.deepEqual(h, { Authorization: "***", Cookie: "***", "Set-Cookie": "***", "Proxy-Authorization": "***", "X-Api-Key": "***", "X-Tenant": "acme ***" });
  const cfg = parse(cfgText("http://x", "\n  headers: { Cookie: 'session=literal-cookie-value' }\n"));
  assert.ok(cfg.secrets?.includes("session=literal-cookie-value"));
});

test("http proxy: an explicit proxy ignores the environment's NO_PROXY and uses its own noProxy list", () => {
  const target = new URL("http://127.0.0.1:9");
  const env = { NO_PROXY: "127.0.0.1" };
  assert.equal(proxyFor(target, { mode: "url", url: "http://proxy.corp:3128" }, env)?.host, "proxy.corp:3128");
  assert.equal(proxyFor(target, { mode: "url", url: "http://proxy.corp:3128", noProxy: ["127.0.0.1"] }, env), undefined);
  assert.equal(proxyFor(target, { mode: "env" }, env), undefined, "the default setting still honours NO_PROXY");
});
