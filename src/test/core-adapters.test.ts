// Adapters for `gatekeeper test` (docs/plan/11-adapters.md): generated skeletons (src/adaptergen.ts), their
// runtime libraries (adapters/runtime), and the config-driven HTTP adapter (src/httpsut.ts). The oracle here is
// the reference interpreter, so the tests run without a Lean build; the Lean oracle tests are in
// core-functional.test.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { ADAPTER_LANGS, generateAdapter, writeAdapter } from "../adaptergen.js";
import { FunctionalOptions, runFunctionalTests } from "../functional.js";
import { HttpSut, jsonPath, parseHttpConfig } from "../httpsut.js";
import { initialState } from "../interpreter.js";
import { irJson } from "../ir.js";
import type { Ir } from "../lean.js";
import { InterpreterOracle } from "../oracle.js";
import { loadSpec, Spec } from "../spec.js";
import { ProcessSut, Sut } from "../sut.js";
import { repo } from "./core-fixtures.js";

const counterPath = join(repo, "spec", "counter.yaml");
const counter = (): Spec => loadSpec(counterPath);
const irOf = (spec: Spec): Ir => JSON.parse(irJson(spec)) as Ir;
const python = process.platform === "win32" ? "python" : "python3";
const has = (cmd: string, arg = "--version"): boolean => spawnSync(cmd, [arg], { stdio: "ignore", shell: process.platform === "win32" }).status === 0;

const opts = (o: Partial<FunctionalOptions> = {}): FunctionalOptions => ({
  seed: 7, count: 40, length: 15, witnesses: true, shrink: true, shrinkBudget: 200, minCoverage: 1, maxFailures: 2, ...o,
});

async function judge(spec: Spec, sut: Sut, o: Partial<FunctionalOptions> = {}) {
  const oracle = new InterpreterOracle(spec);
  try {
    return await runFunctionalTests(spec, oracle, sut, opts(o));
  } finally {
    sut.close();
    oracle.close();
  }
}

// ---- generated skeletons ---------------------------------------------------------------------------

for (const lang of ADAPTER_LANGS) {
  test(`adapter ${lang}: the committed example matches a fresh generation (only the model is hand-written)`, () => {
    const out = generateAdapter(irOf(counter()), lang);
    for (const f of out.files.filter((x) => !x.once)) {
      const committed = readFileSync(join(repo, "examples", "counter-adapters", lang, f.path), "utf8").replace(/\r\n/g, "\n");
      assert.equal(committed, f.text, `${lang}/${f.path} is stale: regenerate with gatekeeper adapter spec/counter.yaml --lang ${lang} --out examples/counter-adapters/${lang}`);
    }
  });
}

test("adapter: regenerating rewrites generated files and never the model", () => {
  const dir = mkdtempSync(join(tmpdir(), "gk-adapter-"));
  const out = generateAdapter(irOf(counter()), "node");
  assert.deepEqual(writeAdapter(out, dir).kept, []);
  writeFileSync(join(dir, "counter.model.mjs"), "// mine\n");
  writeFileSync(join(dir, "counter.types.mjs"), "// stale\n");
  const again = writeAdapter(out, dir);
  assert.deepEqual(again.kept, ["counter.model.mjs"]);
  assert.equal(readFileSync(join(dir, "counter.model.mjs"), "utf8"), "// mine\n");
  assert.notEqual(readFileSync(join(dir, "counter.types.mjs"), "utf8"), "// stale\n");
});

test("adapter node: the example counter adapter passes every generated case", async () => {
  const spec = counter();
  const r = await judge(spec, new ProcessSut(spec, `node "${join(repo, "examples", "counter-adapters", "node", "counter.adapter.mjs")}"`));
  assert.equal(r.failed, 0);
  assert.equal(r.coverage, 1);
});

test("adapter python: the example counter adapter passes every generated case", { skip: !has(python) && `${python} not found` }, async () => {
  const spec = counter();
  const r = await judge(spec, new ProcessSut(spec, `${python} "${join(repo, "examples", "counter-adapters", "python", "counter_adapter.py")}"`));
  assert.equal(r.failed, 0);
});

test("adapter go: the example counter adapter passes every generated case", { skip: !has("go", "version") && "go not found" }, async () => {
  const spec = counter();
  const dir = join(repo, "examples", "counter-adapters", "go");
  const bin = join(mkdtempSync(join(tmpdir(), "gk-go-")), process.platform === "win32" ? "adapter.exe" : "adapter");
  const b = spawnSync("go", ["build", "-o", bin, "."], { cwd: dir, encoding: "utf8" });
  assert.equal(b.status, 0, b.stderr);
  const r = await judge(spec, new ProcessSut(spec, `"${bin}"`));
  assert.equal(r.failed, 0);
});

test("adapter: an unfilled skeleton fails with the event that is not implemented", async () => {
  const spec = counter();
  const dir = mkdtempSync(join(tmpdir(), "gk-adapter-"));
  writeAdapter(generateAdapter(irOf(spec), "node"), dir);
  const r = await judge(spec, new ProcessSut(spec, `node "${join(dir, "counter.adapter.mjs")}"`), { witnesses: true, count: 0, shrink: false, maxFailures: 1 });
  assert.match(r.cases.find((c) => c.status === "fail")!.failure!.message, /SUT reported an error: Start: not implemented/);
});

// A spec that exercises every codec path: enum and bool parameters, an int beyond 2^53, negative ints, and
// names that are keywords in the target languages (class, lambda, from, None).
const KITCHEN_SINK = `spec: 1
name: kitchen-sink
enums:
  Color: [RED, GREEN, None]
fields:
  class: { type: int, min: -5, max: 5, initial: 0 }
  big: { type: int, min: 0, max: "9000000000000000000", initial: 0 }
  color: { type: enum, of: Color, initial: RED }
  lambda: { type: bool, initial: false }
events:
  Paint:
    to: { type: enum, of: Color }
    from: { type: bool }
  Add:
    n: { type: int, min: 0, max: "4000000000000000000" }
  Shift:
    by: { type: int, min: -2, max: 2 }
transitions:
  - on: Paint
    when: from == lambda && to != color
    set: { color: to, lambda: "!lambda" }
  - on: Add
    when: big + n <= 9000000000000000000
    set: { big: big + n }
  - on: Shift
    when: class + by >= -5 && class + by <= 5
    set: { class: class + by }
invariants:
  - name: big_nonnegative
    expr: big >= 0
bounds: { depth: 3, maxTraces: 1000 }
`;

function kitchenSink(): { spec: Spec; path: string } {
  const dir = mkdtempSync(join(tmpdir(), "gk-sink-"));
  const path = join(dir, "kitchen-sink.yaml");
  writeFileSync(path, KITCHEN_SINK);
  return { spec: loadSpec(path), path };
}

test("adapter node: typed values round-trip for enum and bool parameters, big ints and keyword names", async () => {
  const { spec, path } = kitchenSink();
  const dir = mkdtempSync(join(tmpdir(), "gk-sink-node-"));
  writeAdapter(generateAdapter(irOf(spec), "node"), dir);
  const types = readFileSync(join(dir, "kitchen-sink.types.mjs"), "utf8");
  assert.match(types, /big: bigint/);
  assert.match(types, /"class": number|class: number/);
  // A model that delegates to the reference interpreter: if the codec loses or mistypes anything, steps diverge.
  const dist = (f: string) => pathToFileURL(join(repo, "dist", f)).href;
  writeFileSync(
    join(dir, "kitchen-sink.model.mjs"),
    `import { loadSpec } from "${dist("spec.js")}";
import { step } from "${dist("interpreter.js")}";
import { schema } from "./kitchen-sink.types.mjs";
const spec = loadSpec(${JSON.stringify(path)});
const types = Object.fromEntries(schema.fields.map((f) => [f.name, f.type]));
export class KitchenSinkModel {
  reset(s) { this.s = s; }
  apply(e) {
    const toSpec = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, typeof v === "number" ? BigInt(v) : v]));
    const { type, ...params } = e;
    if (typeof this.s.big !== "bigint") throw new Error("big must arrive as a BigInt");
    const r = step(spec, toSpec(this.s), type, toSpec(params));
    this.s = Object.fromEntries(Object.entries(r.next).map(([k, v]) => [k, typeof v === "bigint" && types[k].max.length < 16 ? Number(v) : v]));
    return r.applied;
  }
  snapshot() { return this.s; }
}
`,
  );
  const r = await judge(spec, new ProcessSut(spec, `node "${join(dir, "kitchen-sink.adapter.mjs")}"`), { count: 60 });
  assert.equal(r.failed, 0, r.cases.find((c) => c.failure)?.failure?.message);
  assert.equal(r.coverage, 1);
});

test("adapter python: typed values round-trip for enum and bool parameters, big ints and keyword names", { skip: !has(python) && `${python} not found` }, async () => {
  const { spec } = kitchenSink();
  const dir = mkdtempSync(join(tmpdir(), "gk-sink-py-"));
  writeAdapter(generateAdapter(irOf(spec), "python"), dir);
  const types = readFileSync(join(dir, "kitchen_sink_types.py"), "utf8");
  assert.match(types, /class_: int/);
  assert.match(types, /None_ = "None"/);
  assert.match(types, /gk\.Bool\("from", attr="from_"\)/);
  // An echo model: rejects every event. The state that comes back must equal the state that went in.
  writeFileSync(
    join(dir, "kitchen_sink_model.py"),
    `from kitchen_sink_types import Color, KitchenSinkState, Paint, Add, Shift
class KitchenSinkModel:
    def reset(self, state):
        assert isinstance(state.color, Color) and isinstance(state.big, int) and isinstance(state.lambda_, bool)
        self.state = state
    def apply(self, event):
        assert isinstance(event, (Paint, Add, Shift))
        if isinstance(event, Paint):
            assert isinstance(event.to, Color) and isinstance(event.from_, bool)
        return False
    def snapshot(self):
        return self.state
`,
  );
  const sut = new ProcessSut(spec, `${python} "${join(dir, "kitchen_sink_adapter.py")}"`);
  try {
    const s = { ...initialState(spec), class: -4n, big: 8999999999999999999n, color: "None", lambda: true };
    await sut.reset(s);
    for (const [event, params] of [["Paint", { to: "GREEN", from: true }], ["Add", { n: 3999999999999999999n }], ["Shift", { by: -2n }]] as const) {
      const got = await sut.step(event, params);
      assert.equal(got.applied, false);
      assert.deepEqual(got.state, s);
    }
  } finally {
    sut.close();
  }
});

// ---- HTTP adapter ------------------------------------------------------------------------------------

async function withServer<T>(bug: string | undefined, fn: (url: string) => Promise<T>): Promise<T> {
  const mod = (await import(pathToFileURL(join(repo, "examples", "counter-http", "server.mjs")).href)) as {
    createCounterServer: (o: { bug?: string }) => import("node:http").Server;
  };
  const server = mod.createCounterServer({ bug });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    return await fn(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

const httpConfigText = (): string => readFileSync(join(repo, "examples", "counter-http", "gatekeeper-http.yaml"), "utf8");

test("http: the example REST service passes through the YAML mapping, with no adapter code", async () => {
  const spec = counter();
  await withServer(undefined, async (url) => {
    process.env.COUNTER_URL = url;
    const r = await judge(spec, new HttpSut(spec, parseHttpConfig(spec, httpConfigText())));
    assert.equal(r.failed, 0, r.cases.find((c) => c.failure)?.failure?.message);
    assert.equal(r.coverage, 1);
  });
});

test("http: a service that never reaches done is caught and shrunk", async () => {
  const spec = counter();
  await withServer("no-done", async (url) => {
    process.env.COUNTER_URL = url;
    const r = await judge(spec, new HttpSut(spec, parseHttpConfig(spec, httpConfigText())), { maxFailures: 1 });
    const c = r.cases.find((x) => x.status === "fail")!;
    assert.match(c.failure!.message, /phase is RUNNING, expected DONE/);
    assert.ok(c.counterexample!.steps.length <= 6);
  });
});

test("http: templates map spec values to the service's words and back", async () => {
  const spec = counter();
  const cfg = parseHttpConfig(spec, httpConfigText().replace("${env:COUNTER_URL:-http://127.0.0.1:8080}", "http://127.0.0.1:1"));
  assert.equal(cfg.baseUrl, "http://127.0.0.1:1");
  assert.deepEqual(cfg.state.fields.phase.map, { idle: "IDLE", running: "RUNNING", done: "DONE" });
  // The service is not running: the reset fails with the URL, not with an exception.
  const sut = new HttpSut(spec, cfg, 2000);
  await assert.rejects(sut.reset(initialState(spec)), /reset: PUT http:\/\/127\.0\.0\.1:1\/test\/state failed/);
});

test("http: config errors name what is missing", () => {
  const spec = counter();
  assert.throws(() => parseHttpConfig(spec, "http:\n  baseUrl: http://x\n  reset: { path: /r }\n  events: { Start: { path: /s } }\n  state: { fields: {} }\n"), /no entry for event Tick/);
  assert.throws(() => parseHttpConfig(spec, "http:\n  baseUrl: http://x\n  events: {}\n  state: { fields: {} }\n"), /http\.reset is required/);
  assert.throws(() => parseHttpConfig(spec, "http:\n  baseUrl: ${env:GK_SURELY_UNSET_VAR}\n"), /GK_SURELY_UNSET_VAR is not set/);
});

test("http: JSON paths read keys, indices and quoted keys", () => {
  const doc = { a: { b: [10, { "c-d": true }] } };
  assert.equal(jsonPath(doc, "$.a.b[0]"), 10);
  assert.equal(jsonPath(doc, "$.a.b[1]['c-d']"), true);
  assert.equal(jsonPath(doc, "$.a.missing.x"), undefined);
  assert.deepEqual(jsonPath(doc, "$"), doc);
});

// ---- parallel HTTP workers ----------------------------------------------------------------------------

test("http: --jobs needs a config that isolates state per worker (baseUrls or {{worker}})", () => {
  const spec = counter();
  assert.equal(parseHttpConfig(spec, httpConfigText()).maxWorkers, 1);
  assert.equal(parseHttpConfig(spec, httpConfigText().replace("baseUrl: ${env:COUNTER_URL:-http://127.0.0.1:8080}", "baseUrls: [http://a/, http://b]")).maxWorkers, 2);
  const cfg = parseHttpConfig(spec, httpConfigText().replace("${env:COUNTER_URL:-http://127.0.0.1:8080}", "http://127.0.0.1:808{{worker}}"));
  assert.equal(cfg.maxWorkers, Infinity);
  assert.equal(cfg.baseUrls, undefined);
  assert.throws(() => parseHttpConfig(spec, httpConfigText().replace("baseUrl:", "baseUrls: []\n  baseUrl:")), /baseUrls must be a non-empty list/);
});

test("http: each worker talks to its own base URL, and the result is the same as one worker", async () => {
  const spec = counter();
  await withServer("no-done", async (u0) =>
    withServer("no-done", async (u1) => {
      const text = httpConfigText().replace("baseUrl: ${env:COUNTER_URL:-http://127.0.0.1:8080}", `baseUrls: ["${u0}", "${u1}"]`);
      const cfg = parseHttpConfig(spec, text);
      const seq = await judge(spec, new HttpSut(spec, cfg, 10_000, {}, 0), { count: 20, maxFailures: 2 });
      const oracle = new InterpreterOracle(spec);
      const suts = [new HttpSut(spec, cfg, 10_000, {}, 0), new HttpSut(spec, cfg, 10_000, {}, 1)];
      const par = await runFunctionalTests(spec, oracle, suts, opts({ count: 20, maxFailures: 2 }));
      assert.equal(par.timing.jobs, 2);
      assert.deepEqual(par.cases.map((c) => [c.name, c.status, c.failure?.message, c.counterexample?.steps.length]), seq.cases.map((c) => [c.name, c.status, c.failure?.message, c.counterexample?.steps.length]));
      assert.equal(seq.failed, 2);
    }),
  );
});

test("http: {{worker}} is filled in base URLs, headers, paths and bodies", async () => {
  const spec = counter();
  const seen: { url: string; auth: string | null; body: string }[] = [];
  const { createServer } = await import("node:http");
  const server = createServer((req, res) => {
    let b = "";
    req.on("data", (c) => (b += c));
    req.on("end", () => {
      seen.push({ url: req.url ?? "", auth: req.headers["x-tenant"] as string | null, body: b });
      res.writeHead(204).end();
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  try {
    const port = (server.address() as AddressInfo).port;
    const text = `http:
  baseUrl: http://127.0.0.1:${port}
  headers: { X-Tenant: "t{{worker}}" }
  reset: { method: PUT, path: "/w{{worker}}/state", body: { tenant: "{{worker}}", tag: "w-{{worker}}" } }
  events: { Start: { path: /s }, Tick: { path: /t } }
  state: { fields: { phase: $.a, count: $.b, armed: $.c } }
`;
    const cfg = parseHttpConfig(spec, text);
    assert.equal(cfg.maxWorkers, Infinity);
    await new HttpSut(spec, cfg, 2000, {}, 3).reset(initialState(spec));
    assert.deepEqual(seen[0].url, "/w3/state");
    assert.equal(seen[0].auth, "t3");
    assert.deepEqual(JSON.parse(seen[0].body), { tenant: 3, tag: "w-3" });
  } finally {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
});
