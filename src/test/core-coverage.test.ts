// Coverage measures beyond transitions (src/coverage.ts) on the counter and order examples.
import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { COVERAGE_KINDS, CoverageTracker, coverageMetrics, exploreTargets, exprText, parseCoverageMins } from "../coverage.js";
import { runFunctionalTests } from "../functional.js";
import { initialState, Params, State, step } from "../interpreter.js";
import { InterpreterOracle } from "../oracle.js";
import { loadSpec, Spec } from "../spec.js";
import { Sut } from "../sut.js";
import { buildReport, junitXml, summaryJson } from "../report.js";
import { orderDir, orderSpec, repo } from "./core-fixtures.js";

const counter = (): Spec => loadSpec(join(repo, "spec", "counter.yaml"));

// A SUT that is the reference interpreter itself.
function modelSut(spec: Spec): Sut {
  let s: State = initialState(spec);
  return {
    async reset(x) {
      s = x;
    },
    async step(e: string, p: Params) {
      const r = step(spec, s, e, p);
      s = r.next;
      return { applied: r.applied, state: r.next };
    },
    close() {},
  };
}

const metric = (ms: ReturnType<typeof coverageMetrics>, k: string) => ms.find((m) => m.kind === k)!;
const text = (spec: Spec, kind: string) => new CoverageTracker(spec).targets.filter((t) => t.kind === kind).map((t) => t.text);
const base = { seed: 1, count: 0, length: 0, shrink: false, shrinkBudget: 0, maxFailures: 1 };

test("coverage: targets are named for the counter's guards, edges, rejections and values", () => {
  const c = counter();
  assert.ok(text(c, "guards").includes('1:Tick "count + by < 10" just true (count + by == 10 - 1)'));
  assert.ok(text(c, "guards").includes('1:Tick "count + by < 10" just false (count + by == 10)'));
  assert.ok(text(c, "mcdc").includes('1:Tick "phase == RUNNING" decides the guard false'));
  assert.deepEqual(text(c, "rejections"), ["Start rejected (no transition enabled)", "Tick rejected (no transition enabled)"]);
  assert.ok(text(c, "values").includes("count = 10 (max)"));
  assert.ok(text(c, "values").includes("armed = true"));
  assert.ok(text(c, "invariants").includes('count_within_bounds: "count >= 0" at its edge (count == 0)'));
});

test("coverage: exprText keeps the precedence of the source", () => {
  assert.equal(
    exprText(orderSpec().transitions[2].when.expr),
    "(status == ACCEPTED || status == PARTIALLY_FILLED) && (qty > 0 && filledQty + qty <= orderQty)",
  );
});

test("coverage: a step is counted when observed, the initial state alone covers little", () => {
  const c = counter();
  const t = new CoverageTracker(c);
  t.observeState(initialState(c));
  const ms = coverageMetrics(t, new Set(exploreTargets(c).paths.keys()), {});
  assert.ok(metric(ms, "values").covered < metric(ms, "values").total);
  const fresh = t.observeStep(initialState(c), "Tick", { by: 1n });
  assert.ok(fresh.some((id) => t.targets[id].text === "Tick rejected (no transition enabled)"));
});

test("coverage: every target of the counter is reachable within its bounds", () => {
  const c = counter();
  assert.equal(exploreTargets(c).paths.size, new CoverageTracker(c).targets.length);
});

test("coverage: unreachable targets are listed and not counted", () => {
  const ms = coverageMetrics(new CoverageTracker(orderSpec()), new Set(), {});
  assert.ok(ms.every((m) => m.total === 0 && m.coverage === 1 && m.unreachable.length > 0));
});

test("test: default witness generation reaches full coverage on the counter, with the model as SUT", async () => {
  const c = counter();
  const r = await runFunctionalTests(c, new InterpreterOracle(c), modelSut(c), { ...base, witnesses: true, minCoverage: 1 });
  assert.equal(r.failed, 0);
  for (const m of r.metrics) assert.equal(m.coverage, 1, `${m.kind}: ${m.uncovered.join("; ")}`);
});

test("test: with no random walks the order example still reaches every reachable target", async () => {
  const o = orderSpec();
  const r = await runFunctionalTests(o, new InterpreterOracle(o), modelSut(o), { ...base, witnesses: true, minCoverage: 1 });
  assert.equal(r.failed, 0);
  assert.equal(r.coverage, 1);
  for (const m of r.metrics) assert.equal(m.uncovered.length, 0, `${m.kind}: ${m.uncovered.join("; ")}`);
  assert.ok(r.metrics.every((m) => m.total > 0));
});

test("test: without witnesses the extra measures are reported but low, and a minimum gates them", async () => {
  const o = orderSpec();
  const r = await runFunctionalTests(o, new InterpreterOracle(o), modelSut(o), {
    ...base, witnesses: false, minCoverage: 0, coverageMins: { values: 1 },
  });
  assert.equal(metric(r.metrics, "values").ok, false);
  assert.equal(r.metricsOk, false);
  assert.equal(metric(r.metrics, "guards").ok, true);
});

test("report: the order traces report each measure with its uncovered targets in JSON and JUnit", () => {
  const r = buildReport(orderSpec(), join(orderDir, "traces"), 0, { guards: 1 });
  assert.deepEqual(r.metrics.map((m) => m.kind), [...COVERAGE_KINDS]);
  assert.equal(r.coverageOk, true);
  const g = metric(r.metrics, "guards");
  assert.equal(g.ok, g.uncovered.length === 0);
  assert.equal(r.metricsOk, r.metrics.every((m) => m.ok));
  const json = JSON.parse(summaryJson(r));
  assert.deepEqual(Object.keys(json.coverageMeasures), [...COVERAGE_KINDS]);
  assert.deepEqual(json.coverageMeasures.guards.uncovered, g.uncovered);
  const xml = junitXml(r);
  for (const k of COVERAGE_KINDS) assert.match(xml, new RegExp(`name="${k}-coverage"`));
});

test("report: a measure without a minimum never fails, and a minimum above the result does", () => {
  const dir = join(orderDir, "traces");
  assert.equal(buildReport(orderSpec(), dir, 0).metricsOk, true);
  const r = buildReport(orderSpec(), dir, 0, { rejections: 1 });
  assert.ok(metric(r.metrics, "rejections").uncovered.length > 0);
  assert.equal(r.metricsOk, false);
  assert.match(junitXml(r), /<testcase [^>]*name="rejections-coverage"><failure/);
});

test("coverage: --min-coverage-<kind> flags parse and reject values outside 0..1", () => {
  assert.deepEqual(parseCoverageMins(["--min-coverage-guards", "0.5", "--min-coverage-values", "1"]), { guards: 0.5, values: 1 });
  assert.equal(typeof parseCoverageMins(["--min-coverage-mcdc", "2"]), "string");
  assert.equal(typeof parseCoverageMins(["--min-coverage-values"]), "string");
});
