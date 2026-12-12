// Functional testing with the Lean model as the oracle (`gatekeeper test`, docs/plan/10-functional-testing.md).
//
//   1. Test cases: shortest witnesses for every transition, seeded random walks, and the team's own traces.
//      A case is only inputs: a start state and a list of events with parameters.
//   2. Expected results: every step is answered by the Lean oracle (the proved `step`), and cross-checked
//      against the reference interpreter. A disagreement aborts the run: the gate never judges code with an
//      oracle it cannot trust.
//   3. Execution: each case is replayed through the system under test over the line protocol (src/sut.ts);
//      `applied` and the resulting state are compared after every step. A SUT that exposes only some fields
//      (`observe`) is compared on those; the oracle still tracks every field. A SUT that can only reset to the
//      initial state reaches other start states by replaying a shortest event path from it.
//   4. Shrinking: a failing case is reduced (fewer steps, then simpler parameters) to a minimal counterexample,
//      every candidate re-judged by the oracle, so the counterexample is always a correct test.
//   5. Coverage: which spec transitions the executed cases exercise.
//
// Parallel runs (`--jobs N`): cases are handed out in order to N workers, each with its own SUT; the oracle is
// shared (the Lean oracle answers every request from the state in it, so one process can serve all workers).
// Outcomes are kept in case order, and the --max-failures cut is applied as if the cases ran one after another,
// so the verdicts, the counterexamples and the reports (apart from the timings) do not depend on N.
import { performance } from "node:perf_hooks";
import { readdirSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { SpecError } from "./errors.js";
import type { Value } from "./expr.js";
import { initialState, Params, State, step as interpret } from "./interpreter.js";
import { Oracle, OracleError } from "./oracle.js";
import type { ScalarType, Spec } from "./spec.js";
import { Sut, SutError } from "./sut.js";
import { caseProperties, coverageOf, junitProperties, type Coverage } from "./traceability.js";
import { CoverageMins, CoverageTracker, coverageMetrics, exploreTargets, Metric, metricsJson, metricsJunit } from "./coverage.js";
import { encodeTrace, randomWalks, reachability, Reachability, readTraceFile, Trace, TraceStep, witnessTraces } from "./traces.js";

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
  // Fields the SUT does not expose: in the steps they are the model's values, never compared.
  unobserved?: string[];
}

// Wall-clock milliseconds spent on one case. `ms` is the whole case; the parts: asking the oracle, resetting
// the SUT, the SUT's steps, and shrinking a failure.
export interface CaseTiming {
  ms: number;
  oracleMs: number;
  resetMs: number;
  stepsMs: number;
  shrinkMs: number;
}

export interface CaseOutcome {
  name: string;
  source: CaseSource;
  where?: string;
  steps: number;
  transitions: number[];
  // "unreachable": the SUT can only reset to the initial state and the case's start state is not reached
  // from it within the spec's bounds, so the case was not run (reported, never silently dropped).
  status: "pass" | "fail" | "trace-error" | "unreachable";
  failure?: Failure;
  counterexample?: Counterexample;
  // The run replayed this many events from the initial state to reach the case's start state (steps
  // 0..reachedBy-1 in messages); 0 or absent when the SUT was reset to the start state directly.
  reachedBy?: number;
  timing?: CaseTiming;
}

// SUT time per event, summed over the executed cases (shrink runs not included).
export interface EventTiming {
  steps: number;
  totalMs: number;
  maxMs: number;
}

export interface RunTiming {
  wallMs: number;
  jobs: number;
  events: Record<string, EventTiming>;
}

// Where runOnSut reports the time it spent.
export interface SutTiming {
  resetMs: number;
  steps: { event: string; ms: number }[];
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
  // A case whose SUT calls take longer than this in total fails, and its worker's SUT is restarted. 0 = no limit.
  caseTimeout?: number;
  // Called once per case, in case order, whatever the number of workers.
  onCase?: (o: CaseOutcome) => void;
}

export interface FunctionalResult {
  spec: string;
  oracle: string;
  cases: CaseOutcome[];
  passed: number;
  failed: number;
  traceErrors: number;
  unreachable: number;
  // The fields compared against the oracle, and those tracked by the oracle only.
  observed: string[];
  unobserved: string[];
  resetsTo: "any" | "initial";
  transitionsTotal: number;
  transitionsCovered: number;
  uncovered: { index: number; event: string }[];
  coverage: number;
  minCoverage: number;
  coverageOk: boolean;
  // Per transition and invariant: ids, requirements and how many passing cases exercised them.
  traceability: Coverage;
  timing: RunTiming;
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

// A state as the SUT reported it: fields it does not expose are shown as "?".
export function showObserved(spec: Spec, s: State, observed?: string[]): string {
  return `{${spec.fields.map((f) => `${f.name}: ${observed && !observed.includes(f.name) ? "?" : showValue(s[f.name])}`).join(", ")}}`;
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
  const start = initialState(spec);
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

function diffFields(spec: Spec, want: State, got: State, observed?: string[]): string[] {
  return spec.fields.filter((f) => (!observed || observed.includes(f.name)) && want[f.name] !== got[f.name]).map((f) => f.name);
}

export interface RunLimits {
  // Total milliseconds the SUT may take for the case (reset and every step); 0 or undefined = no limit.
  caseTimeout?: number;
  timing?: SutTiming;
  // The first `reachedBy` steps replay the path from the initial state to the case's start state (named so in messages).
  reachedBy?: number;
}

// Waits for a SUT call, but not past the case deadline: then the SUT is told to abort and the call fails.
async function beforeDeadline<T>(sut: Sut, call: Promise<T>, deadline: number | undefined, limit: number): Promise<T> {
  if (deadline === undefined) return call;
  call.catch(() => undefined); // an aborted call rejects after the race is decided
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      sut.abort?.();
      reject(new SutError(`the case did not finish within ${limit} ms (--case-timeout)`));
    }, Math.max(0, deadline - performance.now()));
  });
  try {
    return await Promise.race([call, expired]);
  } finally {
    clearTimeout(timer);
  }
}

// Replays expected steps through the SUT. Returns the first divergence, or undefined when every step matches.
export async function runOnSut(spec: Spec, sut: Sut, init: State, expected: TraceStep[], limits: RunLimits = {}): Promise<Failure | undefined> {
  if (sut.resetsTo === "initial" && !sameState(spec, init, initialState(spec))) {
    throw new Error(`internal: ${showState(spec, init)} is not the initial state, and the SUT can only reset to it`);
  }
  const reachedBy = limits.reachedBy ?? 0;
  const limit = limits.caseTimeout ?? 0;
  const deadline = limit > 0 ? performance.now() + limit : undefined;
  const t0 = performance.now();
  try {
    await beforeDeadline(sut, sut.reset(init), deadline, limit);
  } catch (e) {
    if (e instanceof SutError) return { step: -1, message: `reset to ${sut.resetsTo === "initial" ? "the initial state " : ""}${showState(spec, init)}: ${e.message}` };
    throw e;
  } finally {
    if (limits.timing) limits.timing.resetMs += performance.now() - t0;
  }
  for (let i = 0; i < expected.length; i++) {
    const s = expected[i];
    const call = showCall(s.event, s.params) + (i < reachedBy ? " (on the path to the start state)" : "");
    let got;
    const t1 = performance.now();
    try {
      got = await beforeDeadline(sut, sut.step(s.event, s.params), deadline, limit);
    } catch (e) {
      if (e instanceof SutError) return { step: i, event: s.event, params: s.params, expected: s.expect, message: `step ${i} ${call}: ${e.message}` };
      throw e;
    } finally {
      limits.timing?.steps.push({ event: s.event, ms: performance.now() - t1 });
    }
    const fields = diffFields(spec, s.expect.state, got.state, sut.observe);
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
  caseTimeout = 0,
): Promise<Counterexample> {
  const cut = (xs: TestInput[], f: Failure) => xs.slice(0, Math.max(0, f.step + 1));
  let best = cut(inputs, failure);
  let bestFailure = failure;
  let attempts = 0;

  const attempt = async (cand: TestInput[]): Promise<Failure | undefined> => {
    if (attempts >= budget) return undefined;
    attempts++;
    const exp = await deriveExpected(spec, oracle, init, cand);
    return runOnSut(spec, sut, init, exp.steps, { caseTimeout });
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
  const unobserved = sut.observe && spec.fields.map((f) => f.name).filter((n) => !sut.observe!.includes(n));
  return { init, steps: exp.steps, failure: bestFailure, originalSteps: inputs.length, attempts, ...(unobserved ? { unobserved } : {}) };
}

// ---- the run ---------------------------------------------------------------------------------------

const stepsEqual = (spec: Spec, a: TraceStep, b: TraceStep): boolean =>
  a.expect.applied === b.expect.applied && sameState(spec, a.expect.state, b.expect.state);

// One case, start to finish, on one worker's SUT: expected results, the run, and shrinking a failure.
// What a case observed, for the coverage measures: the start state, the expected steps and how many ran.
interface Observed {
  init: State;
  steps: TraceStep[];
  upTo: number;
}

// Shared by the workers; the exploration is computed once, on first need.
interface ReachCache {
  init0: State;
  r?: Reachability;
}

async function runCase(
  spec: Spec,
  oracle: Oracle,
  sut: Sut,
  c: TestCase,
  opts: FunctionalOptions,
  reach: ReachCache,
): Promise<{ outcome: CaseOutcome; sut: SutTiming; obs?: Observed }> {
  const t0 = performance.now();
  const sutTiming: SutTiming = { resetMs: 0, steps: [] };
  const exp = await deriveExpected(spec, oracle, c.init, c.inputs);
  const oracleMs = performance.now() - t0;
  let outcome: CaseOutcome;
  let shrinkMs = 0;
  let obs: Observed | undefined;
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
    // A SUT that resets only to the initial state reaches the case's start state by a shortest event path.
    let init = c.init;
    let inputs = c.inputs;
    let run = exp;
    let path: TraceStep[] | undefined = [];
    if (sut.resetsTo === "initial" && !sameState(spec, c.init, reach.init0)) {
      reach.r ??= reachability(spec);
      path = reach.r.pathTo(c.init);
      if (path) {
        init = reach.init0;
        inputs = [...inputsOf({ trace: c.name, init: init, steps: path }), ...c.inputs];
        run = await deriveExpected(spec, oracle, init, inputs);
      }
    }
    if (!path) {
      const r = reach.r!;
      outcome = {
        name: c.name, source: c.source, where: c.where, steps: c.inputs.length, transitions: exp.transitions, status: "unreachable",
        failure: {
          step: -1,
          message:
            `not run: the SUT can only reset to the initial state, and the start state ${showState(spec, c.init)} is not reachable from it ` +
            `within depth ${r.depth}${r.truncated ? ` (exploration stopped at ${r.states} states)` : ""}`,
        },
      };
    } else {
      const reachedBy = path.length;
      const failure = await runOnSut(spec, sut, init, run.steps, { caseTimeout: opts.caseTimeout, timing: sutTiming, reachedBy });
      obs = { init, steps: run.steps, upTo: failure ? failure.step : run.steps.length };
      outcome = {
        name: c.name, source: c.source, where: c.where, steps: c.inputs.length, transitions: run.transitions, status: failure ? "fail" : "pass", failure,
        ...(reachedBy > 0 ? { reachedBy } : {}),
      };
      if (failure && opts.shrink) {
        const t1 = performance.now();
        outcome.counterexample = await shrink(spec, oracle, sut, init, inputs, failure, opts.shrinkBudget, opts.caseTimeout ?? 0);
        shrinkMs = performance.now() - t1;
      }
    }
  }
  const stepsMs = sutTiming.steps.reduce((a, x) => a + x.ms, 0);
  outcome.timing = { ms: performance.now() - t0, oracleMs, resetMs: sutTiming.resetMs, stepsMs, shrinkMs };
  return { outcome, sut: sutTiming, obs };
}

// `sut` is one SUT, or one per worker: with N SUTs, N cases run at a time. Every SUT must be the same
// program, each with state of its own.
export async function runFunctionalTests(spec: Spec, oracle: Oracle, sut: Sut | Sut[], opts: FunctionalOptions): Promise<FunctionalResult> {
  const started = performance.now();
  const suts = Array.isArray(sut) ? sut : [sut];
  if (suts.length === 0) throw new Error("runFunctionalTests needs at least one SUT");
  const { cases, traceErrors } = generateCases(spec, opts);
  const outcomes: CaseOutcome[] = [...traceErrors];
  traceErrors.forEach((o) => opts.onCase?.(o));
  const tracker = new CoverageTracker(spec);
  const exploration = exploreTargets(spec);
  if (opts.witnesses) cases.push(...targetCases(spec, cases, exploration.paths));
  const reach: ReachCache = { init0: initialState(spec) };

  // Results by case index. A case that threw (an oracle failure) ends the run, as it would sequentially,
  // unless --max-failures cuts the run before that case.
  type Slot = { outcome: CaseOutcome; sut: SutTiming; obs?: Observed } | { error: unknown };
  const slots: (Slot | undefined)[] = new Array(cases.length);
  const failedAt: number[] = [];
  let next = 0;
  let firstError = Number.POSITIVE_INFINITY;
  const limited = opts.maxFailures > 0;
  // Case i is not started when finished cases before it already reach --max-failures (a sequential run would
  // have stopped before i), or when an earlier case threw.
  const blocked = (i: number) => i > firstError || (limited && failedAt.filter((j) => j < i).length >= opts.maxFailures);

  // Outcomes are kept, and reported, strictly in case order.
  let kept = 0;
  let failures = 0;
  let stopped = false;
  let fatal: { error: unknown } | undefined;
  const covered = new Set<number>();
  const events: Record<string, EventTiming> = {};
  const flush = () => {
    while (!stopped && kept < cases.length && slots[kept] !== undefined) {
      const slot = slots[kept]!;
      if (limited && failures >= opts.maxFailures) stopped = true;
      else if ("error" in slot) {
        stopped = true;
        fatal = slot;
      } else {
        const o = slot.outcome;
        if (o.status !== "trace-error" && o.status !== "unreachable") o.transitions.forEach((t) => covered.add(t));
        if (slot.obs) tracker.observeTrace(slot.obs.init, slot.obs.steps, slot.obs.upTo);
        if (o.status === "fail") failures++;
        for (const st of slot.sut.steps) {
          const e = (events[st.event] ??= { steps: 0, totalMs: 0, maxMs: 0 });
          e.steps++;
          e.totalMs += st.ms;
          e.maxMs = Math.max(e.maxMs, st.ms);
        }
        outcomes.push(o);
        opts.onCase?.(o);
        kept++;
      }
    }
  };

  const worker = async (w: number): Promise<void> => {
    for (;;) {
      const i = next;
      if (i >= cases.length || blocked(i)) return;
      next++;
      try {
        const r = await runCase(spec, oracle, suts[w], cases[i], opts, reach);
        slots[i] = r;
        if (r.outcome.status === "fail") failedAt.push(i);
      } catch (e) {
        slots[i] = { error: e };
        firstError = Math.min(firstError, i);
      }
      flush();
    }
  };
  await Promise.all(suts.map((_, w) => worker(w)));
  flush();
  if (fatal) throw fatal.error;

  const total = spec.transitions.length;
  const coverage = total === 0 ? 1 : covered.size / total;
  const metrics = coverageMetrics(tracker, new Set(exploration.paths.keys()), opts.coverageMins ?? {});
  const names = spec.fields.map((f) => f.name);
  return {
    spec: spec.name,
    oracle: oracle.name,
    cases: outcomes,
    passed: outcomes.filter((o) => o.status === "pass").length,
    failed: outcomes.filter((o) => o.status === "fail").length,
    traceErrors: outcomes.filter((o) => o.status === "trace-error").length,
    unreachable: outcomes.filter((o) => o.status === "unreachable").length,
    observed: suts[0].observe ? names.filter((n) => suts[0].observe!.includes(n)) : names,
    unobserved: suts[0].observe ? names.filter((n) => !suts[0].observe!.includes(n)) : [],
    resetsTo: suts[0].resetsTo ?? "any",
    transitionsTotal: total,
    transitionsCovered: covered.size,
    uncovered: spec.transitions.filter((t) => !covered.has(t.index)).map((t) => ({ index: t.index, event: t.event })),
    coverage,
    minCoverage: opts.minCoverage,
    coverageOk: coverage + 1e-12 >= opts.minCoverage,
    traceability: coverageOf(
      spec,
      outcomes.map((o) => ({ passed: o.status === "pass", steps: o.steps, transitions: o.transitions })),
    ),
    timing: { wallMs: performance.now() - started, jobs: suts.length, events },
    metrics,
    metricsOk: metrics.every((m) => m.ok),
  };
}

// The slowest cases, slowest first (ties in case order).
export function slowestCases(r: FunctionalResult, n = 5): CaseOutcome[] {
  return r.cases
    .map((o, i) => ({ o, i }))
    .filter((x) => x.o.timing !== undefined)
    .sort((a, b) => b.o.timing!.ms - a.o.timing!.ms || a.i - b.i)
    .slice(0, n)
    .map((x) => x.o);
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
  const observed = cx.unobserved && spec.fields.map((f) => f.name).filter((n) => !cx.unobserved!.includes(n));
  if (cx.failure.actual) lines.push(`  SUT gave applied=${cx.failure.actual.applied} ${showObserved(spec, cx.failure.actual.state, observed)}`);
  if (cx.unobserved?.length) lines.push(`  not observed (model values only, never compared): ${cx.unobserved.join(", ")}`);
  lines.push(`  ${cx.failure.message}`);
  return lines;
}

const seconds = (ms: number): string => (ms / 1000).toFixed(3);
const round = (ms: number): number => Number(ms.toFixed(1));

export function functionalJunit(spec: Spec, r: FunctionalResult): string {
  const cls = `gatekeeper.test.${xmlEscape(r.spec)}`;
  const cases = r.cases.map((o) => {
    const name = xmlEscape(o.where ? `${o.where} ${o.name}` : o.name);
    const props = junitProperties(caseProperties(spec, o.transitions));
    const time = ` time="${seconds(o.timing?.ms ?? 0)}"`;
    if (!o.failure) return props ? `    <testcase classname="${cls}" name="${name}"${time}>\n${props}\n    </testcase>` : `    <testcase classname="${cls}" name="${name}"${time}/>`;
    if (o.status === "unreachable") return `    <testcase classname="${cls}" name="${name}"${time}><skipped message="${xmlEscape(o.failure!.message)}"/></testcase>`;
    const body = o.counterexample ? describeCounterexample(spec, o.counterexample).join("\n") : o.failure.message;
    const kind = o.status === "trace-error" ? "trace-error" : "divergence";
    return `    <testcase classname="${cls}" name="${name}"${time}>${props ? `>\n${props}\n    ` : ">"}<failure type="${kind}" message="${xmlEscape(o.failure.message)}">${xmlEscape(body)}</failure></testcase>`;
  });
  const covMsg = `transition coverage ${(r.coverage * 100).toFixed(1)}% (${r.transitionsCovered}/${r.transitionsTotal}), required ${(r.minCoverage * 100).toFixed(1)}%`;
  cases.push(
    r.coverageOk
      ? `    <testcase classname="${cls}" name="transition-coverage" time="0.000"/>`
      : `    <testcase classname="${cls}" name="transition-coverage" time="0.000"><failure message="${xmlEscape(covMsg)}"/></testcase>`,
  );
  cases.push(...metricsJunit(r.metrics, cls));
  const failures = r.failed + r.traceErrors + (r.coverageOk ? 0 : 1) + r.metrics.filter((x) => !x.ok).length;
  const props = [
    `<property name="oracle" value="${xmlEscape(r.oracle)}"/>`,
    ...(r.unobserved.length ? [`<property name="unobserved" value="${xmlEscape(r.unobserved.join(","))}"/>`] : []),
    ...(r.resetsTo === "initial" ? [`<property name="resetsTo" value="initial"/>`] : []),
  ];
  return [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<testsuite name="${cls}" tests="${r.cases.length + 1 + r.metrics.length}" failures="${failures}"${r.unreachable ? ` skipped="${r.unreachable}"` : ""} time="${seconds(r.timing.wallMs)}">`,
    `  <properties>${props.join("")}</properties>`,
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
        unreachable: r.unreachable,
        observed: r.observed,
        unobserved: r.unobserved,
        resetsTo: r.resetsTo,
        transitions: { total: r.transitionsTotal, covered: r.transitionsCovered, uncovered: r.uncovered },
        coverageMeasures: metricsJson(r.metrics),
        coverage: Number(r.coverage.toFixed(6)),
        minCoverage: r.minCoverage,
        coverageOk: r.coverageOk,
        traceability: r.traceability,
        failures: r.cases
          .filter((o) => o.failure)
          .map((o) => ({
            case: o.name,
            source: o.source,
            where: o.where,
            status: o.status,
            message: o.failure!.message,
            reachedBy: o.reachedBy,
            counterexample: o.counterexample && {
              init: enc(o.counterexample.init),
              steps: o.counterexample.steps.map((s) => ({
                event: s.event,
                params: Object.fromEntries(Object.entries(s.params).map(([k, v]) => [k, showValue(v)])),
                expect: { applied: s.expect.applied, state: enc(s.expect.state) },
              })),
              divergesAt: o.counterexample.failure.step,
              message: o.counterexample.failure.message,
              unobserved: o.counterexample.unobserved,
            },
          })),
        // Everything above is the same for every --jobs. Timings are wall-clock milliseconds and vary run to run.
        timing: {
          wallMs: round(r.timing.wallMs),
          jobs: r.timing.jobs,
          events: Object.fromEntries(
            Object.entries(r.timing.events).map(([k, e]) => [k, { steps: e.steps, totalMs: round(e.totalMs), maxMs: round(e.maxMs) }]),
          ),
          cases: r.cases.map((o) => ({
            case: o.name,
            source: o.source,
            where: o.where,
            status: o.status,
            steps: o.steps,
            ms: round(o.timing?.ms ?? 0),
            oracleMs: round(o.timing?.oracleMs ?? 0),
            resetMs: round(o.timing?.resetMs ?? 0),
            stepsMs: round(o.timing?.stepsMs ?? 0),
            shrinkMs: round(o.timing?.shrinkMs ?? 0),
          })),
          slowest: slowestCases(r).map((o) => ({ case: o.name, ms: round(o.timing!.ms) })),
        },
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

