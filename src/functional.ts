// Functional testing with the Lean model as the oracle (`gatekeeper test`, docs/plan/10-functional-testing.md).
//
//   1. Test cases: shortest witnesses for every transition, seeded random walks, and the team's own traces.
//      A case is only inputs: a start state and a list of events with parameters.
//   2. Expected results: every step is answered by the Lean oracle (the proved `step`), and cross-checked
//      against the reference interpreter. A disagreement aborts the run: the gate never judges code with an
//      oracle it cannot trust.
//   3. Execution: each case is replayed through the system under test over the line protocol (src/sut.ts);
//      `applied` and the full resulting state are compared after every step.
//   4. Shrinking: a failing case is reduced (fewer steps, then simpler parameters) to a minimal counterexample,
//      every candidate re-judged by the oracle, so the counterexample is always a correct test.
//   5. Coverage: which spec transitions the executed cases exercise.
import { readdirSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { SpecError } from "./errors.js";
import type { Value } from "./expr.js";
import { initialState as initialStateOf, Params, State, step as interpret } from "./interpreter.js";
import { Oracle, OracleError } from "./oracle.js";
import type { ScalarType, Spec } from "./spec.js";
import { Sut, SutError } from "./sut.js";
import { CoverageMins, CoverageTracker, coverageMetrics, exploreTargets, Metric, metricsJson, metricsJunit } from "./coverage.js";
import { encodeTrace, randomWalks, readTraceFile, Trace, TraceStep, witnessTraces } from "./traces.js";

export interface TestInput {
  event: string;
  params: Params;
}

export type CaseSource = "witness" | "random" | "trace";

export interface TestCase {
  name: string;
  source: CaseSource;
  init: State;
  inputs: TestInput[];
  // Expectations written in a trace file; checked against the oracle before the case runs.
  stated?: TraceStep[];
  where?: string;
}

export interface Expected {
  steps: TraceStep[];
  transitions: number[];
}

// Where the SUT first differs from the oracle. step -1 is the reset.
export interface Failure {
  step: number;
  event?: string;
  params?: Params;
  expected?: { applied: boolean; state: State };
  actual?: { applied: boolean; state: State };
  message: string;
}

export interface Counterexample {
  init: State;
  steps: TraceStep[];
  failure: Failure;
  originalSteps: number;
  attempts: number;
}

export interface CaseOutcome {
  name: string;
  source: CaseSource;
  where?: string;
  steps: number;
  transitions: number[];
  status: "pass" | "fail" | "trace-error";
  failure?: Failure;
  counterexample?: Counterexample;
}

export interface FunctionalOptions {
  seed: number;
  count: number;
  length: number;
  traceDir?: string;
  witnesses: boolean;
  shrink: boolean;
  shrinkBudget: number;
  minCoverage: number;
  // Minimums for the other coverage measures (src/coverage.ts); unset kinds are reported, not gated.
  coverageMins?: CoverageMins;
  // Stop executing new cases after this many failures (each is still shrunk). 0 = never stop.
  maxFailures: number;
  onCase?: (o: CaseOutcome) => void;
}

export interface FunctionalResult {
  spec: string;
  oracle: string;
  cases: CaseOutcome[];
  passed: number;
  failed: number;
  traceErrors: number;
  transitionsTotal: number;
  transitionsCovered: number;
  uncovered: { index: number; event: string }[];
  coverage: number;
  minCoverage: number;
  coverageOk: boolean;
  metrics: Metric[];
  metricsOk: boolean;
}

// ---- formatting ----------------------------------------------------------------------------------

export function showValue(v: Value): string {
  return typeof v === "bigint" ? v.toString() : String(v);
}

export function showState(spec: Spec, s: State): string {
  return `{${spec.fields.map((f) => `${f.name}: ${showValue(s[f.name])}`).join(", ")}}`;
}

export function showCall(event: string, params: Params): string {
  const ps = Object.entries(params).map(([k, v]) => `${k}=${showValue(v)}`);
  return `${event}(${ps.join(", ")})`;
}

// ---- test case generation ------------------------------------------------------------------------

const inputsOf = (t: Trace): TestInput[] => t.steps.map((s) => ({ event: s.event, params: s.params }));

export function generateCases(spec: Spec, opts: Pick<FunctionalOptions, "seed" | "count" | "length" | "traceDir" | "witnesses">): {
  cases: TestCase[];
  traceErrors: CaseOutcome[];
} {
  const cases: TestCase[] = [];
  const traceErrors: CaseOutcome[] = [];
  if (opts.traceDir !== undefined) {
    if (!existsSync(opts.traceDir)) throw new Error(`no such trace directory ${opts.traceDir}`);
    for (const f of readdirSync(opts.traceDir).filter((x) => x.endsWith(".jsonl")).sort()) {
      for (const entry of readTraceFile(spec, readFileSync(join(opts.traceDir, f), "utf8"))) {
        const where = `${f}:${entry.line}`;
        if (entry.trace === undefined) {
          traceErrors.push({
            name: where, source: "trace", where, steps: 0, transitions: [], status: "trace-error",
            failure: { step: -1, message: `trace error: ${entry.error}` },
          });
          continue;
        }
        const t = entry.trace;
        cases.push({ name: t.trace, source: "trace", where, init: t.init, inputs: inputsOf(t), stated: t.steps });
      }
    }
  }
  if (opts.witnesses) {
    for (const t of witnessTraces(spec)) cases.push({ name: t.trace, source: "witness", init: t.init, inputs: inputsOf(t) });
  }
  for (const t of randomWalks(spec, opts.seed, opts.count, opts.length)) {
    cases.push({ name: t.trace, source: "random", init: t.init, inputs: inputsOf(t) });
  }
  return { cases, traceErrors };
}

// Extra witness cases for coverage targets (guard branches and edges, rejections, invariant edges, boundary values)
// that the cases generated so far leave uncovered and that the bounded exploration can reach. Planned with the
// reference interpreter, which the oracle is cross-checked against; each case is only inputs, like any other.
export function targetCases(spec: Spec, planned: TestCase[], paths: Map<number, TraceStep[]>): TestCase[] {
  const tracker = new CoverageTracker(spec);
  for (const c of planned) {
    let state = c.init;
    tracker.observeState(state);
    for (const i of c.inputs) {
      tracker.observeStep(state, i.event, i.params);
      try {
        state = interpret(spec, state, i.event, i.params).next;
      } catch (e) {
        if (e instanceof SpecError) break;
        throw e;
      }
      tracker.observeState(state);
    }
  }
  const out: TestCase[] = [];
  const start = initialStateOf(spec);
  for (const t of tracker.targets) {
    const steps = paths.get(t.id);
    if (!steps || tracker.hit.has(t.id)) continue;
    // Replaying the path marks everything else it reaches, so later targets it covers add no case.
    let state = start;
    tracker.observeState(state);
    for (const s of steps) {
      tracker.observeStep(state, s.event, s.params);
      state = s.expect.state;
      tracker.observeState(state);
    }
    out.push({ name: `cover-${String(out.length).padStart(3, "0")}-${t.kind}`, source: "witness", init: start, inputs: steps.map((s) => ({ event: s.event, params: s.params })) });
  }
  return out;
}

// ---- oracle ----------------------------------------------------------------------------------------

const sameState = (spec: Spec, a: State, b: State): boolean => spec.fields.every((f) => a[f.name] === b[f.name]);

// Expected results for a list of inputs, step by step from `init`, answered by the oracle and cross-checked
// against the reference interpreter (which also names the transition, for coverage).
export async function deriveExpected(spec: Spec, oracle: Oracle, init: State, inputs: TestInput[]): Promise<Expected> {
  const steps: TraceStep[] = [];
  const transitions: number[] = [];
  let state = init;
  for (let i = 0; i < inputs.length; i++) {
    const { event, params } = inputs[i];
    const o = await oracle.step(state, event, params);
    let ref;
    try {
      ref = interpret(spec, state, event, params);
    } catch (e) {
      if (e instanceof SpecError) {
        throw new OracleError(`oracle disagreement at ${showCall(event, params)} from ${showState(spec, state)}: ${oracle.name} answered, the reference interpreter raised [${e.rule}] ${e.message}`);
      }
      throw e;
    }
    if (ref.applied !== o.applied || !sameState(spec, ref.next, o.next)) {
      throw new OracleError(
        `oracle disagreement at ${showCall(event, params)} from ${showState(spec, state)}: ` +
          `${oracle.name} gives applied=${o.applied} ${showState(spec, o.next)}, ` +
          `the reference interpreter gives applied=${ref.applied} ${showState(spec, ref.next)}`,
      );
    }
    if (ref.applied) transitions.push(ref.transition);
    steps.push({ event, params, expect: { applied: o.applied, state: o.next } });
    state = o.next;
  }
  return { steps, transitions };
}

// ---- execution -------------------------------------------------------------------------------------

function diffFields(spec: Spec, want: State, got: State): string[] {
  return spec.fields.filter((f) => want[f.name] !== got[f.name]).map((f) => f.name);
}

// Replays expected steps through the SUT. Returns the first divergence, or undefined when every step matches.
export async function runOnSut(spec: Spec, sut: Sut, init: State, expected: TraceStep[]): Promise<Failure | undefined> {
  try {
    await sut.reset(init);
  } catch (e) {
    if (e instanceof SutError) return { step: -1, message: `reset to ${showState(spec, init)}: ${e.message}` };
    throw e;
  }
  for (let i = 0; i < expected.length; i++) {
    const s = expected[i];
    const call = showCall(s.event, s.params);
    let got;
    try {
      got = await sut.step(s.event, s.params);
    } catch (e) {
      if (e instanceof SutError) return { step: i, event: s.event, params: s.params, expected: s.expect, message: `step ${i} ${call}: ${e.message}` };
      throw e;
    }
    const fields = diffFields(spec, s.expect.state, got.state);
    if (got.applied !== s.expect.applied || fields.length > 0) {
      const what = [
        ...(got.applied !== s.expect.applied ? [`applied is ${got.applied}, expected ${s.expect.applied}`] : []),
        ...fields.map((f) => `${f} is ${showValue(got.state[f])}, expected ${showValue(s.expect.state[f])}`),
      ];
      return {
        step: i,
        event: s.event,
        params: s.params,
        expected: s.expect,
        actual: got,
        message: `step ${i} ${call}: ${what.join("; ")}`,
      };
    }
  }
  return undefined;
}

// ---- shrinking -------------------------------------------------------------------------------------

// Simpler values for one parameter, simplest first: toward 0 (or the bound nearest 0) for ints, the first
// member for enums, false for bools.
export function simplerValues(t: ScalarType, v: Value): Value[] {
  if (t.kind === "bool") return v === true ? [false] : [];
  if (t.kind === "enum") return t.members.slice(0, Math.max(0, t.members.indexOf(v as string)));
  const x = v as bigint;
  const target = t.min > 0n ? t.min : t.max < 0n ? t.max : 0n;
  if (x === target) return [];
  const out = new Set<bigint>([target]);
  let d = (x - target) / 2n;
  while (d !== 0n) {
    out.add(x - d);
    d /= 2n;
  }
  out.add(x > target ? x - 1n : x + 1n);
  out.delete(x);
  return [...out];
}

export async function shrink(
  spec: Spec,
  oracle: Oracle,
  sut: Sut,
  init: State,
  inputs: TestInput[],
  failure: Failure,
  budget: number,
): Promise<Counterexample> {
  const cut = (xs: TestInput[], f: Failure) => xs.slice(0, Math.max(0, f.step + 1));
  let best = cut(inputs, failure);
  let bestFailure = failure;
  let attempts = 0;

  const attempt = async (cand: TestInput[]): Promise<Failure | undefined> => {
    if (attempts >= budget) return undefined;
    attempts++;
    const exp = await deriveExpected(spec, oracle, init, cand);
    return runOnSut(spec, sut, init, exp.steps);
  };

  // 1. Remove chunks of steps, halving the chunk size when no chunk can go.
  let chunk = Math.max(1, Math.ceil(best.length / 2));
  while (chunk >= 1 && best.length > 0 && attempts < budget) {
    let removed = false;
    for (let i = 0; i < best.length; i += chunk) {
      const cand = [...best.slice(0, i), ...best.slice(i + chunk)];
      const f = await attempt(cand);
      if (f) {
        best = cut(cand, f);
        bestFailure = f;
        removed = true;
        break;
      }
    }
    if (!removed) chunk = chunk === 1 ? 0 : Math.floor(chunk / 2);
    else chunk = Math.min(chunk, Math.max(1, best.length));
  }

  // 2. Simplify parameters, one at a time, until none gets simpler.
  let improved = true;
  while (improved && attempts < budget) {
    improved = false;
    for (let i = 0; i < best.length; i++) {
      const ev = spec.events.find((e) => e.name === best[i].event)!;
      for (const p of ev.params) {
        for (const v of simplerValues(p.type, best[i].params[p.name])) {
          const cand = best.map((s, j) => (j === i ? { event: s.event, params: { ...s.params, [p.name]: v } } : s));
          const f = await attempt(cand);
          if (f) {
            best = cut(cand, f);
            bestFailure = f;
            improved = true;
            break;
          }
        }
        if (i >= best.length) break;
      }
    }
  }

  const exp = await deriveExpected(spec, oracle, init, best);
  return { init, steps: exp.steps, failure: bestFailure, originalSteps: inputs.length, attempts };
}

// ---- the run ---------------------------------------------------------------------------------------

const stepsEqual = (spec: Spec, a: TraceStep, b: TraceStep): boolean =>
  a.expect.applied === b.expect.applied && sameState(spec, a.expect.state, b.expect.state);

export async function runFunctionalTests(spec: Spec, oracle: Oracle, sut: Sut, opts: FunctionalOptions): Promise<FunctionalResult> {
  const { cases, traceErrors } = generateCases(spec, opts);
  const outcomes: CaseOutcome[] = [...traceErrors];
  traceErrors.forEach((o) => opts.onCase?.(o));
  const covered = new Set<number>();
  const tracker = new CoverageTracker(spec);
  const exploration = exploreTargets(spec);
  if (opts.witnesses) cases.push(...targetCases(spec, cases, exploration.paths));
  let failures = 0;

  for (const c of cases) {
    if (opts.maxFailures > 0 && failures >= opts.maxFailures) break;
    const exp = await deriveExpected(spec, oracle, c.init, c.inputs);
    let outcome: CaseOutcome;
    // A hand-written trace whose expectations contradict the proved model is the trace's fault, not the SUT's.
    const wrong = c.stated?.findIndex((s, i) => !stepsEqual(spec, s, exp.steps[i])) ?? -1;
    if (c.stated && wrong !== -1) {
      const s = c.stated[wrong];
      const e = exp.steps[wrong];
      outcome = {
        name: c.name, source: c.source, where: c.where, steps: c.inputs.length, transitions: exp.transitions, status: "trace-error",
        failure: {
          step: wrong, event: s.event, params: s.params, expected: e.expect,
          message: `step ${wrong} ${showCall(s.event, s.params)}: the trace expects applied=${s.expect.applied} ${showState(spec, s.expect.state)}, the Lean model gives applied=${e.expect.applied} ${showState(spec, e.expect.state)}`,
        },
      };
    } else {
      exp.transitions.forEach((t) => covered.add(t));
      const failure = await runOnSut(spec, sut, c.init, exp.steps);
      tracker.observeTrace(c.init, exp.steps, failure ? failure.step : exp.steps.length);
      outcome = { name: c.name, source: c.source, where: c.where, steps: c.inputs.length, transitions: exp.transitions, status: failure ? "fail" : "pass", failure };
      if (failure) {
        failures++;
        if (opts.shrink) outcome.counterexample = await shrink(spec, oracle, sut, c.init, c.inputs, failure, opts.shrinkBudget);
      }
    }
    outcomes.push(outcome);
    opts.onCase?.(outcome);
  }

  const total = spec.transitions.length;
  const coverage = total === 0 ? 1 : covered.size / total;
  const metrics = coverageMetrics(tracker, new Set(exploration.paths.keys()), opts.coverageMins ?? {});
  return {
    spec: spec.name,
    oracle: oracle.name,
    cases: outcomes,
    passed: outcomes.filter((o) => o.status === "pass").length,
    failed: outcomes.filter((o) => o.status === "fail").length,
    traceErrors: outcomes.filter((o) => o.status === "trace-error").length,
    transitionsTotal: total,
    transitionsCovered: covered.size,
    uncovered: spec.transitions.filter((t) => !covered.has(t.index)).map((t) => ({ index: t.index, event: t.event })),
    coverage,
    minCoverage: opts.minCoverage,
    coverageOk: coverage + 1e-12 >= opts.minCoverage,
    metrics,
    metricsOk: metrics.every((m) => m.ok),
  };
}

// ---- reports ---------------------------------------------------------------------------------------

function xmlEscape(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

export function describeCounterexample(spec: Spec, cx: Counterexample): string[] {
  const lines = [`minimal counterexample (${cx.steps.length} of ${cx.originalSteps} steps, ${cx.attempts} shrink runs):`, `  start ${showState(spec, cx.init)}`];
  cx.steps.forEach((s, i) => {
    const mark = i === cx.failure.step ? "  <-- diverges" : "";
    lines.push(`  ${i}. ${showCall(s.event, s.params)} -> applied=${s.expect.applied} ${showState(spec, s.expect.state)}${mark}`);
  });
  if (cx.failure.actual) lines.push(`  SUT gave applied=${cx.failure.actual.applied} ${showState(spec, cx.failure.actual.state)}`);
  lines.push(`  ${cx.failure.message}`);
  return lines;
}

export function functionalJunit(spec: Spec, r: FunctionalResult): string {
  const cls = `gatekeeper.test.${xmlEscape(r.spec)}`;
  const cases = r.cases.map((o) => {
    const name = xmlEscape(o.where ? `${o.where} ${o.name}` : o.name);
    if (!o.failure) return `    <testcase classname="${cls}" name="${name}"/>`;
    const body = o.counterexample ? describeCounterexample(spec, o.counterexample).join("\n") : o.failure.message;
    const kind = o.status === "trace-error" ? "trace-error" : "divergence";
    return `    <testcase classname="${cls}" name="${name}"><failure type="${kind}" message="${xmlEscape(o.failure.message)}">${xmlEscape(body)}</failure></testcase>`;
  });
  const covMsg = `transition coverage ${(r.coverage * 100).toFixed(1)}% (${r.transitionsCovered}/${r.transitionsTotal}), required ${(r.minCoverage * 100).toFixed(1)}%`;
  cases.push(
    r.coverageOk
      ? `    <testcase classname="${cls}" name="transition-coverage"/>`
      : `    <testcase classname="${cls}" name="transition-coverage"><failure message="${xmlEscape(covMsg)}"/></testcase>`,
  );
  cases.push(...metricsJunit(r.metrics, cls));
  const failures = r.failed + r.traceErrors + (r.coverageOk ? 0 : 1) + r.metrics.filter((m) => !m.ok).length;
  return [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<testsuite name="${cls}" tests="${r.cases.length + 1 + r.metrics.length}" failures="${failures}">`,
    `  <properties><property name="oracle" value="${xmlEscape(r.oracle)}"/></properties>`,
    ...cases,
    `</testsuite>`,
    "",
  ].join("\n");
}

export function functionalJson(spec: Spec, r: FunctionalResult): string {
  const enc = (s: State) => Object.fromEntries(spec.fields.map((f) => [f.name, showValue(s[f.name])]));
  return (
    JSON.stringify(
      {
        spec: r.spec,
        oracle: r.oracle,
        cases: r.cases.length,
        passed: r.passed,
        failed: r.failed,
        traceErrors: r.traceErrors,
        transitions: { total: r.transitionsTotal, covered: r.transitionsCovered, uncovered: r.uncovered },
        coverageMeasures: metricsJson(r.metrics),
        coverage: Number(r.coverage.toFixed(6)),
        minCoverage: r.minCoverage,
        coverageOk: r.coverageOk,
        failures: r.cases
          .filter((o) => o.failure)
          .map((o) => ({
            case: o.name,
            source: o.source,
            where: o.where,
            status: o.status,
            message: o.failure!.message,
            counterexample: o.counterexample && {
              init: enc(o.counterexample.init),
              steps: o.counterexample.steps.map((s) => ({
                event: s.event,
                params: Object.fromEntries(Object.entries(s.params).map(([k, v]) => [k, showValue(v)])),
                expect: { applied: s.expect.applied, state: enc(s.expect.state) },
              })),
              divergesAt: o.counterexample.failure.step,
              message: o.counterexample.failure.message,
            },
          })),
      },
      null,
      2,
    ) + "\n"
  );
}

// Minimal counterexamples as trace lines: correct behaviour per the proved model, ready to commit as
// regression traces for `gatekeeper report`, `gatekeeper test --traces` and the generated JUnit tests.
export function counterexampleTraces(spec: Spec, r: FunctionalResult): string {
  return r.cases
    .filter((o) => o.counterexample)
    .map((o) => encodeTrace(spec, { trace: `counterexample-${o.name}`, init: o.counterexample!.init, steps: o.counterexample!.steps }))
    .map((l) => l + "\n")
    .join("");
}

