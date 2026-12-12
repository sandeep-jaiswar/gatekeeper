// Partial observation (`observe`) and reset-by-events (`resetsTo: "initial"`): src/functional.ts, src/sut.ts,
// src/httpsut.ts, src/traces.ts (reachability). The oracle is the reference interpreter; no Lean build needed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { AddressInfo } from "node:net";
import { describeCounterexample, functionalJson, functionalJunit, FunctionalOptions, runFunctionalTests } from "../functional.js";
import { HttpSut, parseHttpConfig } from "../httpsut.js";
import { initialState, Params, State, step as interpret } from "../interpreter.js";
import { InterpreterOracle } from "../oracle.js";
import { loadSpec, Spec } from "../spec.js";
import { checkObserve, decodeSutState, Sut, SutStep } from "../sut.js";
import { encodeTrace, reachability } from "../traces.js";
import { repo } from "./core-fixtures.js";

const spec: Spec = loadSpec(join(repo, "spec", "counter.yaml"));
const init = initialState(spec);

const opts = (o: Partial<FunctionalOptions> = {}): FunctionalOptions => ({
  seed: 3, count: 30, length: 15, witnesses: true, shrink: true, shrinkBudget: 300, minCoverage: 1, maxFailures: 2, ...o,
});

// An in-process counter that follows the spec, with optional seeded faults. `armedBug` corrupts only `armed`.
class FakeSut implements Sut {
  state: State = init;
  resets: State[] = [];
  constructor(
    readonly observe?: string[],
    readonly resetsTo: "any" | "initial" = "any",
    private bug?: "armed" | "no-done",
  ) {}
  async reset(s: State) {
    this.resets.push(s);
    this.state = s;
  }
  async step(event: string, params: Params): Promise<SutStep> {
    const r = interpret(spec, this.state, event, params);
    let next = r.next;
    if (this.bug === "armed" && event === "Start") next = { ...next, armed: false };
    if (this.bug === "no-done" && next.phase === "DONE") next = { ...next, phase: "RUNNING" };
    this.state = r.applied ? next : this.state;
    const state: State = { ...this.state };
    // An SUT that does not expose a field really does not report it.
    if (this.observe) for (const f of spec.fields) if (!this.observe.includes(f.name)) delete state[f.name];
    return { applied: r.applied, state };
  }
  close() {}
}

const judge = (sut: Sut, o: Partial<FunctionalOptions> = {}) => runFunctionalTests(spec, new InterpreterOracle(spec), sut, opts(o));

// ---- partial observation ----------------------------------------------------------------------------

test("observe: a fault in an unobserved field is invisible, the same fault is caught when observed", async () => {
  const hidden = await judge(new FakeSut(["phase", "count"], "any", "armed"));
  assert.equal(hidden.failed, 0);
  assert.deepEqual(hidden.unobserved, ["armed"]);
  assert.deepEqual(hidden.observed, ["phase", "count"]);
  const seen = await judge(new FakeSut(undefined, "any", "armed"));
  assert.ok(seen.failed > 0);
  assert.deepEqual(seen.unobserved, []);
});

test("observe: observed faults are caught, shrunk, and the report names the fields not observed", async () => {
  const r = await judge(new FakeSut(["phase", "count"], "any", "no-done"), { maxFailures: 1 });
  const c = r.cases.find((x) => x.status === "fail")!;
  assert.match(c.failure!.message, /phase is RUNNING, expected DONE/);
  const cx = c.counterexample!;
  assert.deepEqual(cx.unobserved, ["armed"]);
  assert.ok(cx.steps.length <= 6, `counterexample has ${cx.steps.length} steps`);
  const text = describeCounterexample(spec, cx).join("\n");
  assert.match(text, /SUT gave applied=true \{phase: RUNNING, count: 10, armed: \?\}/);
  assert.match(text, /not observed \(model values only, never compared\): armed/);
  const json = JSON.parse(functionalJson(spec, r));
  assert.deepEqual(json.unobserved, ["armed"]);
  assert.deepEqual(json.failures[0].counterexample.unobserved, ["armed"]);
  assert.match(functionalJunit(spec, r), /<property name="unobserved" value="armed"\/>/);
});

test("observe: a full run keeps the old report shape (no unobserved fields, no extra keys on failures)", async () => {
  const r = await judge(new FakeSut());
  assert.equal(r.failed, 0);
  assert.deepEqual(r.unobserved, []);
  assert.doesNotMatch(functionalJunit(spec, r), /unobserved/);
});

test("observe: lists are validated and decoding reads only the observed fields", () => {
  assert.deepEqual(checkObserve(spec, ["count", "phase"], "observe"), ["phase", "count"]);
  assert.throws(() => checkObserve(spec, ["nope"], "observe"), /nope is not a field of counter/);
  assert.throws(() => checkObserve(spec, [], "observe"), /at least one/);
  assert.throws(() => checkObserve(spec, ["phase", "phase"], "observe"), /twice/);
  const s = decodeSutState(spec, { phase: "IDLE", count: 3 }, ["phase", "count"]);
  assert.throws(() => decodeSutState(spec, { phase: "IDLE", count: 3, extra: 1 }, ["phase", "count"]), /unknown field "extra"/);
  assert.deepEqual(s, { phase: "IDLE", count: 3n });
  assert.throws(() => decodeSutState(spec, { phase: "IDLE" }, ["phase", "count"]), /missing field "count"/);
  // A SUT that still reports every field is fine while some are not observed.
  assert.deepEqual(decodeSutState(spec, { phase: "IDLE", count: "0", armed: true }, ["phase"]), { phase: "IDLE" });
});

// ---- reset-by-events --------------------------------------------------------------------------------

function traceDir(...cases: { name: string; init: State }[]): string {
  const dir = mkdtempSync(join(tmpdir(), "gk-partial-"));
  const lines = cases.map((c) => {
    const r = interpret(spec, c.init, "Tick", { by: 0n });
    return encodeTrace(spec, { trace: c.name, init: c.init, steps: [{ event: "Tick", params: { by: 0n }, expect: { applied: r.applied, state: r.next } }] });
  });
  writeFileSync(join(dir, "t.jsonl"), lines.join("\n") + "\n");
  return dir;
}

test("reset-by-events: a start state off the initial state is reached by a shortest path, and the SUT only ever gets the initial state", async () => {
  const reach = reachability(spec);
  const mid: State = { phase: "RUNNING", count: 3n, armed: true };
  const path = reach.pathTo(mid)!;
  assert.deepEqual(path.map((s) => s.event), ["Start", "Tick"]);
  assert.deepEqual(path[path.length - 1].expect.state, mid);
  assert.deepEqual(reach.pathTo(init), []);
  assert.equal(reach.pathTo({ phase: "RUNNING", count: 10n, armed: true }), undefined);

  const sut = new FakeSut(undefined, "initial");
  const r = await judge(sut, { witnesses: false, count: 0, minCoverage: 0, traceDir: traceDir({ name: "mid", init: mid }) });
  assert.equal(r.failed, 0);
  assert.equal(r.passed, 1);
  assert.equal(r.cases[0].reachedBy, path.length);
  assert.ok(sut.resets.every((s) => JSON.stringify(s, (_, v) => (typeof v === "bigint" ? String(v) : v)) === JSON.stringify(init, (_, v) => (typeof v === "bigint" ? String(v) : v))));
  assert.equal(r.resetsTo, "initial");
});

test("reset-by-events: an unreachable start state is reported as not run, never silently skipped", async () => {
  const dir = traceDir({ name: "impossible", init: { phase: "RUNNING", count: 10n, armed: true } }, { name: "ok", init });
  const r = await judge(new FakeSut(undefined, "initial"), { witnesses: false, count: 0, minCoverage: 0, traceDir: dir });
  assert.equal(r.unreachable, 1);
  assert.equal(r.passed, 1);
  assert.equal(r.failed, 0);
  const c = r.cases.find((x) => x.status === "unreachable")!;
  assert.match(c.failure!.message, /not run: the SUT can only reset to the initial state, and the start state .* not reachable from it within depth 6/);
  assert.match(functionalJunit(spec, r), /<skipped message="not run: /);
  assert.match(functionalJunit(spec, r), /skipped="1"/);
  assert.equal(JSON.parse(functionalJson(spec, r)).unreachable, 1);
});

test("reset-by-events: faults after the replayed path are caught and shrunk from the initial state", async () => {
  const mid: State = { phase: "RUNNING", count: 9n, armed: true };
  const dir = mkdtempSync(join(tmpdir(), "gk-partial-"));
  const r1 = interpret(spec, mid, "Tick", { by: 1n });
  writeFileSync(join(dir, "t.jsonl"), encodeTrace(spec, { trace: "to-done", init: mid, steps: [{ event: "Tick", params: { by: 1n }, expect: { applied: true, state: r1.next } }] }) + "\n");
  const r = await judge(new FakeSut(["phase", "count"], "initial", "no-done"), { witnesses: false, count: 0, minCoverage: 0, traceDir: dir, maxFailures: 1 });
  const c = r.cases.find((x) => x.status === "fail")!;
  assert.deepEqual(c.counterexample!.init, init);
  assert.ok(c.counterexample!.steps.length <= 6);
  assert.match(c.failure!.message, /phase is RUNNING, expected DONE/);
});

test("reset-by-events: ordinary runs (witnesses, random walks) never need a path", async () => {
  const sut = new FakeSut(undefined, "initial");
  const r = await judge(sut);
  assert.equal(r.failed, 0);
  assert.equal(r.unreachable, 0);
  assert.equal(r.coverage, 1);
  assert.equal(r.cases.filter((c) => c.reachedBy).length, 0);
});

// ---- HTTP adapter -----------------------------------------------------------------------------------

async function withServer<T>(o: { bug?: string; hide?: string }, fn: (url: string) => Promise<T>): Promise<T> {
  const mod = (await import(pathToFileURL(join(repo, "examples", "counter-http", "server.mjs")).href)) as {
    createCounterServer: (o: { bug?: string; hide?: string }) => import("node:http").Server;
  };
  const server = mod.createCounterServer(o);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    return await fn(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

const partialText = (): string => readFileSync(join(repo, "examples", "counter-http", "gatekeeper-http-partial.yaml"), "utf8");

test("http: observe and a state-free reset configure partial observation and reset-to-initial", () => {
  const cfg = parseHttpConfig(spec, partialText());
  assert.deepEqual(cfg.observe, ["phase", "count"]);
  assert.equal(cfg.reset.to, "initial");
  const sut = new HttpSut(spec, cfg);
  assert.deepEqual(sut.observe, ["phase", "count"]);
  assert.equal(sut.resetsTo, "initial");
  // Inferred: no {{state.*}} in the reset request. Full-state reset stays the default for existing configs.
  const full = readFileSync(join(repo, "examples", "counter-http", "gatekeeper-http.yaml"), "utf8");
  assert.equal(parseHttpConfig(spec, full).reset.to, "any");
  assert.equal(parseHttpConfig(spec, partialText().replace(", to: initial", "")).reset.to, "initial");
  // The command line overrides the file.
  assert.deepEqual(new HttpSut(spec, cfg, 1000, { observe: ["phase"], resetsTo: "any" }).observe, ["phase"]);
});

test("http: config errors for observe and reset.to", () => {
  assert.throws(() => parseHttpConfig(spec, partialText().replace("[phase, count]", "[phase, nope]")), /nope is not a field of counter/);
  assert.throws(() => parseHttpConfig(spec, partialText().replace("path: /test/reset, to: initial", "path: /test/reset, to: later")), /reset\.to must be initial or any/);
  assert.throws(() => parseHttpConfig(spec, partialText().replace("[phase, count]", "[phase, count, armed]")), /no entry for field armed \(it is in http\.observe\)/);
  const cfg = parseHttpConfig(spec, partialText());
  assert.throws(() => new HttpSut(spec, cfg, 1000, { observe: ["armed"] }), /armed is observed but http\.state\.fields has no entry/);
});

test("http: a service that hides a field and resets only to initial passes through the partial config", async () => {
  await withServer({ hide: "armed" }, async (url) => {
    process.env.COUNTER_URL = url;
    const mid = { name: "mid", init: { phase: "RUNNING", count: 7n, armed: true } as State };
    const r = await judge(new HttpSut(spec, parseHttpConfig(spec, partialText())), { traceDir: traceDir(mid) });
    assert.equal(r.failed, 0, r.cases.find((c) => c.failure)?.failure?.message);
    assert.equal(r.coverage, 1);
    assert.deepEqual(r.unobserved, ["armed"]);
    assert.ok(r.cases.some((c) => c.reachedBy));
  });
});

test("http: the hiding service with a bug is caught and the counterexample says armed was not observed", async () => {
  await withServer({ hide: "armed", bug: "no-done" }, async (url) => {
    process.env.COUNTER_URL = url;
    const r = await judge(new HttpSut(spec, parseHttpConfig(spec, partialText())), { maxFailures: 1 });
    const c = r.cases.find((x) => x.status === "fail")!;
    assert.match(c.failure!.message, /phase is RUNNING, expected DONE/);
    assert.match(describeCounterexample(spec, c.counterexample!).join("\n"), /not observed .*: armed/);
  });
});
