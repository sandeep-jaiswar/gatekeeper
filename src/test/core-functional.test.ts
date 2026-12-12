// Functional testing (`gatekeeper test`, src/functional.ts): oracle generation, execution against a SUT
// process, shrinking, trace errors and oracle disagreement. The SUT is the hand-written counter in
// examples/counter-sut. Tests that need the Lean oracle run when it has been built (`lake build gk_oracle`
// in lean/), and are skipped otherwise; CI builds it in the Lean job.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  deriveExpected,
  functionalJson,
  functionalJunit,
  FunctionalOptions,
  runFunctionalTests,
  simplerValues,
  TestInput,
} from "../functional.js";
import { initialState } from "../interpreter.js";
import { buildIR, irJson } from "../ir.js";
import { generateLean, LAKEFILE, LEAN_TOOLCHAIN } from "../lean.js";
import { InterpreterOracle, LeanOracle, Oracle, OracleError, oracleExePath } from "../oracle.js";
import { loadSpec, Spec } from "../spec.js";
import { ProcessSut } from "../sut.js";
import { decodeTrace, encodeTrace, replayTrace } from "../traces.js";
import { repo } from "./core-fixtures.js";

const counterPath = join(repo, "spec", "counter.yaml");
const sutScript = join(repo, "examples", "counter-sut", "counter_sut.mjs");
const sutCmd = (bug?: string) => `node "${sutScript}"${bug ? ` --bug ${bug}` : ""}`;
const counter = (): Spec => loadSpec(counterPath);

const opts = (o: Partial<FunctionalOptions> = {}): FunctionalOptions => ({
  seed: 42,
  count: 20,
  length: 20,
  witnesses: true,
  shrink: true,
  shrinkBudget: 300,
  minCoverage: 1,
  maxFailures: 3,
  ...o,
});

async function run(spec: Spec, oracle: Oracle, bug?: string, o: Partial<FunctionalOptions> = {}) {
  const sut = new ProcessSut(spec, sutCmd(bug), 10_000);
  try {
    return await runFunctionalTests(spec, oracle, sut, opts(o));
  } finally {
    sut.close();
    oracle.close();
  }
}

test("lean: the generator emits the oracle executable and a lakefile that builds it", () => {
  const out = generateLean(JSON.parse(irJson(counter())));
  const oracle = out.files.get("lean/GatekeeperOracle.lean");
  assert.ok(oracle, "GatekeeperOracle.lean is generated");
  assert.match(oracle!, /import Gatekeeper\.Counter\.Model/);
  // Answers come from the proved definitions, not from a second implementation.
  assert.match(oracle!, /match step m e with/);
  assert.match(oracle!, /if conflicts m e then "err -4"/);
  assert.match(oracle!, /boundsHold m'/);
  assert.match(oracle!, new RegExp(`def abiVersion : Nat := ${buildIR(counter()).abiVersion >>> 0}`));
  assert.doesNotMatch(oracle!, /\b(sorry|admit)\b/);
  assert.equal(out.files.get("lean/lakefile.toml"), LAKEFILE);
  assert.match(LAKEFILE, /\[\[lean_exe\]\]\nname = "gk_oracle"\nroot = "GatekeeperOracle"/);
});

test("lean: the toolchain written to fresh projects is the one the repository's proofs are built with", () => {
  for (const dir of ["lean", "examples/order-lifecycle/lean", "examples/person-lifecycle/lean"]) {
    assert.equal(readFileSync(join(repo, dir, "lean-toolchain"), "utf8").trim(), LEAN_TOOLCHAIN, dir);
  }
});

test("functional: the correct counter passes every generated case with full transition coverage", async () => {
  const spec = counter();
  const r = await run(spec, new InterpreterOracle(spec));
  assert.equal(r.failed, 0);
  assert.equal(r.traceErrors, 0);
  assert.equal(r.passed, r.cases.length);
  assert.ok(r.cases.some((c) => c.source === "witness") && r.cases.some((c) => c.source === "random"));
  assert.equal(r.coverage, 1);
});

test("functional: a missing transition to DONE is caught and shrunk to a minimal counterexample", async () => {
  const spec = counter();
  const r = await run(spec, new InterpreterOracle(spec), "no-done");
  assert.ok(r.failed > 0);
  for (const c of r.cases.filter((x) => x.status === "fail")) {
    const cx = c.counterexample!;
    assert.ok(cx, "every failure is shrunk");
    // Reaching 10 with ticks of at most 3 needs Start and four ticks; the shrinker gets within one step of it.
    assert.ok(cx.steps.length >= 5 && cx.steps.length <= 6, `counterexample has ${cx.steps.length} steps`);
    assert.equal(cx.failure.step, cx.steps.length - 1, "the counterexample ends at the divergence");
    const last = cx.steps[cx.steps.length - 1];
    assert.equal(last.expect.state.phase, "DONE");
    assert.equal(cx.failure.actual?.state.phase, "RUNNING");
    // The counterexample records the model's behaviour, so it is a valid regression trace.
    const trace = decodeTrace(spec, encodeTrace(spec, { trace: "cx", init: cx.init, steps: cx.steps }));
    assert.equal(replayTrace(spec, trace), undefined);
  }
});

test("functional: an accepted Start after DONE is an applied mismatch, shrunk to Start, ticks to 10, Start", async () => {
  const spec = counter();
  const r = await run(spec, new InterpreterOracle(spec), "restart", { maxFailures: 1 });
  const c = r.cases.find((x) => x.status === "fail")!;
  const cx = c.counterexample!;
  assert.match(cx.failure.message, /Start\(\): applied is true, expected false/);
  assert.equal(cx.steps[0].event, "Start");
  assert.equal(cx.steps[cx.steps.length - 1].event, "Start");
  assert.ok(cx.steps.length <= 7, `counterexample has ${cx.steps.length} steps`);
  const json = JSON.parse(functionalJson(spec, r));
  assert.equal(json.failures[0].counterexample.divergesAt, cx.steps.length - 1);
  assert.match(functionalJunit(spec, r), /<failure type="divergence"/);
});

test("functional: a trace that contradicts the model is a trace error, not a SUT failure", async () => {
  const spec = counter();
  const dir = mkdtempSync(join(tmpdir(), "gk-functional-"));
  const init = initialState(spec);
  const lie = { trace: "start-is-rejected", init, steps: [{ event: "Start", params: {}, expect: { applied: false, state: init } }] };
  writeFileSync(join(dir, "lie.jsonl"), encodeTrace(spec, lie) + "\n");
  const r = await run(spec, new InterpreterOracle(spec), undefined, { traceDir: dir, count: 0, witnesses: false, minCoverage: 0 });
  assert.equal(r.traceErrors, 1);
  assert.equal(r.failed, 0);
  assert.match(r.cases[0].failure!.message, /the trace expects applied=false .* the Lean model gives applied=true/);
});

test("functional: an oracle that disagrees with the reference interpreter aborts the run", async () => {
  const spec = counter();
  const honest = new InterpreterOracle(spec);
  const lying: Oracle = {
    name: "lying",
    abi: async () => undefined,
    step: async (s, e, p) => {
      const r = await honest.step(s, e, p);
      return e === "Tick" && r.applied ? { applied: true, next: { ...r.next, armed: false } } : r;
    },
    close: () => undefined,
  };
  const inputs: TestInput[] = [{ event: "Start", params: {} }, { event: "Tick", params: { by: 1n } }];
  await assert.rejects(deriveExpected(spec, lying, initialState(spec), inputs), /oracle disagreement at Tick\(by=1\)/);
});

test("functional: a SUT that breaks the protocol fails its cases instead of crashing the run", async () => {
  const spec = counter();
  const sut = new ProcessSut(spec, `node -e "process.stdin.on('data',()=>console.log('hello'))"`, 5_000);
  const oracle = new InterpreterOracle(spec);
  try {
    const r = await runFunctionalTests(spec, oracle, sut, opts({ count: 2, maxFailures: 2 }));
    assert.equal(r.failed, 2);
    assert.match(r.cases[0].failure!.message, /answer is not JSON: hello/);
  } finally {
    sut.close();
  }
});

test("shrink: simpler values move toward zero, the first enum member and false", () => {
  const int = { kind: "int" as const, min: 0n, max: 100n };
  assert.deepEqual(simplerValues(int, 0n), []);
  const v = simplerValues(int, 40n) as bigint[];
  assert.equal(v[0], 0n);
  assert.ok(v.includes(39n) && v.every((x) => x < 40n && x >= 0n));
  assert.deepEqual(simplerValues({ kind: "int", min: 5n, max: 9n }, 7n)[0], 5n);
  assert.deepEqual(simplerValues({ kind: "enum", of: "E", members: ["A", "B", "C"] }, "C"), ["A", "B"]);
  assert.deepEqual(simplerValues({ kind: "bool" }, true), [false]);
  assert.deepEqual(simplerValues({ kind: "bool" }, false), []);
});

const leanExe = oracleExePath(join(repo, "lean"));

test("lean oracle: the proved model judges the counter and finds the same bug", { skip: !existsSync(leanExe) && "lean/ oracle not built (lake build gk_oracle)" }, async () => {
  const spec = counter();
  const lean = new LeanOracle(spec, leanExe);
  assert.equal(await lean.abi(), buildIR(spec).abiVersion >>> 0);
  const ok = await run(spec, new LeanOracle(spec, leanExe));
  assert.equal(ok.failed, 0);
  assert.equal(ok.oracle, "lean");
  const bad = await run(spec, lean, "no-done", { maxFailures: 1 });
  assert.equal(bad.failed, 1);
  assert.match(bad.cases.find((c) => c.status === "fail")!.failure!.message, /phase is RUNNING, expected DONE/);
});

// ---- parallel runs and timings -----------------------------------------------------------------------

const withoutTimes = (xml: string): string => xml.replace(/ time="[^"]*"/g, "");
const jsonWithoutTiming = (spec: Spec, r: Awaited<ReturnType<typeof runFunctionalTests>>) => {
  const { timing, ...rest } = JSON.parse(functionalJson(spec, r)) as { timing: unknown };
  assert.ok(timing);
  return rest;
};

async function runJobs(spec: Spec, oracle: Oracle, jobs: number, bug: string | undefined, o: Partial<FunctionalOptions> = {}) {
  const suts = Array.from({ length: jobs }, (_, w) => new ProcessSut(spec, sutCmd(bug), 10_000, undefined, {}, w));
  const seen: string[] = [];
  try {
    const r = await runFunctionalTests(spec, oracle, suts, opts({ ...o, onCase: (c) => seen.push(c.name) }));
    return { r, seen };
  } finally {
    suts.forEach((s) => s.close());
    oracle.close();
  }
}

for (const bug of [undefined, "no-done", "restart"]) {
  test(`parallel: jobs=4 gives the same cases, verdicts, counterexamples and reports as jobs=1 (${bug ?? "correct SUT"})`, async () => {
    const spec = counter();
    const one = await runJobs(spec, new InterpreterOracle(spec), 1, bug, { count: 30, maxFailures: 2 });
    const four = await runJobs(spec, new InterpreterOracle(spec), 4, bug, { count: 30, maxFailures: 2 });
    assert.deepEqual(four.seen, one.seen, "onCase is called in case order");
    assert.deepEqual(four.r.cases.map((c) => c.name), one.r.cases.map((c) => c.name));
    assert.deepEqual(jsonWithoutTiming(spec, four.r), jsonWithoutTiming(spec, one.r));
    assert.equal(withoutTimes(functionalJunit(spec, four.r)), withoutTimes(functionalJunit(spec, one.r)));
    assert.equal(four.r.timing.jobs, 4);
    assert.equal(one.r.timing.jobs, 1);
    if (bug) assert.equal(one.r.failed, 2);
    else assert.equal(one.r.failed, 0);
  });
}

test("parallel: timings are in the JSON and JUnit reports", async () => {
  const spec = counter();
  const { r } = await runJobs(spec, new InterpreterOracle(spec), 2, undefined, { count: 5 });
  const doc = JSON.parse(functionalJson(spec, r)) as {
    timing: { wallMs: number; jobs: number; cases: { case: string; ms: number; stepsMs: number; resetMs: number; oracleMs: number; shrinkMs: number }[]; events: Record<string, { steps: number; totalMs: number }>; slowest: { case: string }[] };
  };
  assert.equal(doc.timing.jobs, 2);
  assert.ok(doc.timing.wallMs > 0);
  assert.equal(doc.timing.cases.length, r.cases.length);
  assert.ok(doc.timing.cases.every((c) => c.ms > 0 && c.stepsMs >= 0 && c.resetMs >= 0));
  assert.ok(doc.timing.events.Tick.steps > 0 && doc.timing.events.Tick.totalMs >= 0);
  assert.ok(doc.timing.slowest.length > 0 && doc.timing.slowest.length <= 5);
  const xml = functionalJunit(spec, r);
  assert.match(xml, /<testsuite [^>]*time="\d+\.\d{3}"/);
  assert.equal((xml.match(/<testcase [^>]*time="\d+\.\d{3}"/g) ?? []).length, r.cases.length + 1);
});

test("parallel: a case that outlasts --case-timeout fails the case, not the run", async () => {
  const spec = counter();
  const hang = `node -e "process.stdin.on('data',()=>{})"`;
  const sut = new ProcessSut(spec, hang, 30_000);
  try {
    const t0 = Date.now();
    const r = await runFunctionalTests(spec, new InterpreterOracle(spec), sut, opts({ count: 2, witnesses: false, maxFailures: 0, shrink: false, caseTimeout: 300 }));
    assert.equal(r.failed, 2);
    assert.match(r.cases[0].failure!.message, /did not finish within 300 ms \(--case-timeout\)/);
    assert.ok(Date.now() - t0 < 20_000);
  } finally {
    sut.close();
  }
});

test("parallel: an oracle failure ends the run with the first failing case, whatever the workers", async () => {
  const spec = counter();
  const honest = new InterpreterOracle(spec);
  let calls = 0;
  const flaky: Oracle = {
    name: "flaky",
    abi: async () => undefined,
    step: async (s, e, p) => {
      if (++calls > 400) throw new OracleError("boom");
      return honest.step(s, e, p);
    },
    close: () => undefined,
  };
  const suts = Array.from({ length: 3 }, (_, w) => new ProcessSut(spec, sutCmd(), 10_000, undefined, {}, w));
  try {
    await assert.rejects(runFunctionalTests(spec, flaky, suts, opts({ count: 100 })), /boom/);
  } finally {
    suts.forEach((s) => s.close());
  }
});

test("parallel: the shared Lean oracle answers pipelined requests like one worker", { skip: !existsSync(leanExe) && "lean/ oracle not built (lake build gk_oracle)" }, async () => {
  const spec = counter();
  const a = await runJobs(spec, new LeanOracle(spec, leanExe), 1, "no-done", { count: 30, maxFailures: 2 });
  const b = await runJobs(spec, new LeanOracle(spec, leanExe), 4, "no-done", { count: 30, maxFailures: 2 });
  assert.deepEqual(jsonWithoutTiming(spec, b.r), jsonWithoutTiming(spec, a.r));
});
