import { Spec } from "./spec.js";
import { initialState, Params, State, step } from "./interpreter.js";
import { candidateValues } from "./check.js";

export interface TraceStep {
  event: string;
  params: Record<string, string>;
  expect: { result: "Applied" | "Rejected"; state: Record<string, string> };
}

export interface Trace {
  spec: string;
  specVersion: 1;
  name: string;
  seed: number;
  steps: TraceStep[];
}

// Small deterministic PRNG (mulberry32), so the same seed gives the same traces on every machine.
export function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const str = (s: State): Record<string, string> =>
  Object.fromEntries(Object.entries(s).map(([k, v]) => [k, String(v)]));

// Random walks from the initial state. Parameter values are drawn from the candidate boundary set,
// so guard edges are exercised. Expected results come from the reference interpreter.
export function generateTraces(spec: Spec, seed: number, count: number, length: number): Trace[] {
  const rnd = prng(seed);
  const pick = <T>(xs: T[]): T => xs[Math.floor(rnd() * xs.length)];
  const events = Object.keys(spec.events);
  const candidates: Record<string, Record<string, bigint[]>> = {};
  for (const ev of events) {
    candidates[ev] = Object.fromEntries(
      Object.entries(spec.events[ev]).map(([p, t]) => [p, candidateValues(spec, t)]),
    );
  }
  const traces: Trace[] = [];
  for (let n = 0; n < count; n++) {
    let state: State = initialState(spec);
    const steps: TraceStep[] = [];
    for (let i = 0; i < length; i++) {
      const ev = pick(events);
      const params: Params = {};
      for (const [p, vs] of Object.entries(candidates[ev])) params[p] = pick(vs);
      const r = step(spec, state, ev, params);
      steps.push({
        event: ev,
        params: Object.fromEntries(Object.entries(params).map(([p, v]) => [p, v.toString()])),
        expect: { result: r.applied ? "Applied" : "Rejected", state: str(r.next) },
      });
      state = r.next;
    }
    traces.push({ spec: spec.name, specVersion: 1, name: `random-${seed}-${n}`, seed, steps });
  }
  return traces;
}

export interface ReplayFailure {
  trace: string;
  step: number;
  message: string;
}

// Replays traces through the interpreter. Used by the core's own tests and as the reference
// that every binding's harness is compared against.
export function replay(spec: Spec, trace: Trace): ReplayFailure | undefined {
  let state: State = initialState(spec);
  for (let i = 0; i < trace.steps.length; i++) {
    const s = trace.steps[i];
    const params: Params = Object.fromEntries(
      Object.entries(s.params).map(([p, v]) => [p, BigInt(v)]),
    );
    const r = step(spec, state, s.event, params);
    const result = r.applied ? "Applied" : "Rejected";
    if (result !== s.expect.result)
      return { trace: trace.name, step: i, message: `result ${result}, expected ${s.expect.result}` };
    const actual = str(r.next);
    for (const [k, v] of Object.entries(s.expect.state)) {
      if (actual[k] !== String(v))
        return { trace: trace.name, step: i, message: `${k} is ${actual[k]}, expected ${v}` };
    }
    state = r.next;
  }
  return undefined;
}
