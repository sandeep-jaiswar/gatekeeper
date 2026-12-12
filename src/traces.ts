// Trace format 1: JSON Lines, one trace per line (docs/plan/09-generic-gate.md).
//   {"trace":"name","format":1,"init":{...full state...},
//    "steps":[{"event":"E","params":{...},"expect":{"applied":true,"state":{...full state...}}}]}
// Enum values are member names, ints are decimal strings, bools are JSON booleans.
import { specEnum, ScalarType, Spec } from "./spec.js";
import { SpecError } from "./errors.js";
import { step, initialState, inRange, Params, State, StepResult } from "./interpreter.js";
import { candidateValues, collectLiterals, prng, randomValue } from "./domain.js";
import { eventPlans } from "./check.js";
import type { Value } from "./expr.js";

export const TRACE_FORMAT = 1;

// A trace that does not parse against the model, or that the reference interpreter contradicts.
export class TraceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TraceError";
  }
}

export interface TraceStep {
  event: string;
  params: Params;
  expect: { applied: boolean; state: State };
}

export interface Trace {
  trace: string;
  init: State;
  steps: TraceStep[];
}

// ---- value codec -------------------------------------------------------------------------------

function encodeValue(t: ScalarType, v: Value): string | boolean {
  if (t.kind === "int") return String(v);
  return v as string | boolean;
}

// Decodes one JSON value. For state values the range is enforced; for parameters only the type
// is, because an out-of-range parameter is a legitimate rejected step (param-range).
function decodeValue(spec: Spec, t: ScalarType, raw: unknown, where: string, isState: boolean): Value {
  if (t.kind === "int") {
    if (typeof raw !== "string" || !/^-?\d+$/.test(raw)) {
      throw new TraceError(`${where}: int must be a decimal string, found ${JSON.stringify(raw)}`);
    }
    const v = BigInt(raw);
    if (isState && !inRange(t, v)) throw new TraceError(`${where}: ${raw} is outside [${t.min}, ${t.max}]`);
    return v;
  }
  if (t.kind === "bool") {
    if (typeof raw !== "boolean") throw new TraceError(`${where}: bool must be true or false`);
    return raw;
  }
  const members = specEnum(spec, t.of).members;
  if (typeof raw !== "string" || !members.includes(raw)) {
    throw new TraceError(`${where}: "${String(raw)}" is not a member of ${t.of}`);
  }
  return raw;
}

function exactKeys(o: Record<string, unknown>, expected: string[], where: string): void {
  const extra = Object.keys(o).filter((k) => !expected.includes(k));
  const missing = expected.filter((k) => !(k in o));
  if (extra.length) throw new TraceError(`${where}: unknown name "${extra[0]}"`);
  if (missing.length) throw new TraceError(`${where}: missing "${missing[0]}"`);
}

function decodeState(spec: Spec, raw: unknown, where: string): State {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) throw new TraceError(`${where} must be an object`);
  const o = raw as Record<string, unknown>;
  exactKeys(o, spec.fields.map((f) => f.name), where);
  const s: State = {};
  for (const f of spec.fields) s[f.name] = decodeValue(spec, f.type, o[f.name], `${where}.${f.name}`, true);
  return s;
}

// ---- reading and writing -----------------------------------------------------------------------

export function encodeTrace(spec: Spec, t: Trace): string {
  const state = (s: State) => Object.fromEntries(spec.fields.map((f) => [f.name, encodeValue(f.type, s[f.name])]));
  const doc = {
    trace: t.trace,
    format: TRACE_FORMAT,
    init: state(t.init),
    steps: t.steps.map((s) => {
      const ev = spec.events.find((e) => e.name === s.event)!;
      return {
        event: s.event,
        params: Object.fromEntries(ev.params.map((p) => [p.name, encodeValue(p.type, s.params[p.name])])),
        expect: { applied: s.expect.applied, state: state(s.expect.state) },
      };
    }),
  };
  return JSON.stringify(doc);
}

// Parses one JSON Lines entry against the model. Throws TraceError on any mismatch of names,
// types or ranges; does not run the interpreter (see replayTrace).
export function decodeTrace(spec: Spec, line: string): Trace {
  let doc: unknown;
  try {
    doc = JSON.parse(line);
  } catch (e) {
    throw new TraceError(`not JSON: ${(e as Error).message}`);
  }
  if (doc === null || typeof doc !== "object" || Array.isArray(doc)) throw new TraceError("a trace must be an object");
  const o = doc as Record<string, unknown>;
  if (o.format !== TRACE_FORMAT) throw new TraceError(`format must be ${TRACE_FORMAT}, found ${JSON.stringify(o.format)}`);
  if (typeof o.trace !== "string") throw new TraceError("trace needs a name");
  const init = decodeState(spec, o.init, "init");
  if (!Array.isArray(o.steps)) throw new TraceError("steps must be a list");
  const steps: TraceStep[] = o.steps.map((raw: unknown, i: number) => {
    const where = `step ${i}`;
    if (raw === null || typeof raw !== "object") throw new TraceError(`${where} must be an object`);
    const s = raw as Record<string, unknown>;
    const ev = spec.events.find((e) => e.name === s.event);
    if (!ev) throw new TraceError(`${where}: unknown event "${String(s.event)}"`);
    const pr = (s.params ?? {}) as Record<string, unknown>;
    exactKeys(pr, ev.params.map((p) => p.name), `${where} params`);
    const params: Params = {};
    for (const p of ev.params) params[p.name] = decodeValue(spec, p.type, pr[p.name], `${where}.${p.name}`, false);
    const ex = s.expect as Record<string, unknown> | undefined;
    if (!ex || typeof ex.applied !== "boolean") throw new TraceError(`${where}: expect.applied must be true or false`);
    return {
      event: ev.name,
      params,
      expect: { applied: ex.applied, state: decodeState(spec, ex.state, `${where} expect.state`) },
    };
  });
  return { trace: o.trace, init, steps };
}

// Reads a whole .jsonl file. Blank lines are skipped; errors name the line.
export function readTraceFile(spec: Spec, text: string): { line: number; trace?: Trace; error?: string }[] {
  const out: { line: number; trace?: Trace; error?: string }[] = [];
  text.split(/\r?\n/).forEach((l, i) => {
    if (l.trim() === "") return;
    try {
      out.push({ line: i + 1, trace: decodeTrace(spec, l) });
    } catch (e) {
      out.push({ line: i + 1, error: (e as Error).message });
    }
  });
  return out;
}

// ---- replay ------------------------------------------------------------------------------------

// Runs a trace through the reference interpreter. Returns a divergence message, or undefined.
export function replayTrace(spec: Spec, t: Trace): string | undefined {
  let state: State = t.init;
  for (let i = 0; i < t.steps.length; i++) {
    const s = t.steps[i];
    let r: StepResult;
    try {
      r = step(spec, state, s.event, s.params);
    } catch (e) {
      if (e instanceof SpecError) return `step ${i} ${s.event}: reference interpreter raised [${e.rule}] ${e.message}`;
      throw e;
    }
    if (r.applied !== s.expect.applied) {
      return `step ${i} ${s.event}: applied is ${r.applied}, expected ${s.expect.applied}`;
    }
    for (const f of spec.fields) {
      if (r.next[f.name] !== s.expect.state[f.name]) {
        return `step ${i} ${s.event}: ${f.name} is ${String(r.next[f.name])}, expected ${String(s.expect.state[f.name])}`;
      }
    }
    state = r.next;
  }
  return undefined;
}

// ---- generation --------------------------------------------------------------------------------

function literalsOf(spec: Spec): bigint[] {
  return [
    ...spec.transitions.flatMap((t) => [t.when.expr, ...t.set.map((s) => s.expr)]),
    ...spec.invariants.map((i) => i.expr),
  ].flatMap((e) => collectLiterals(e));
}

// Shortest witnesses: for every transition, a shortest sequence of applied steps from the initial
// state that fires it. Breadth-first over the same (exhaustive or sampled) parameter plans as check().
export function witnessTraces(spec: Spec): Trace[] {
  const init = initialState(spec);
  const plans = eventPlans(spec);
  type Node = { state: State; steps: TraceStep[] };
  const covered = new Map<number, TraceStep[]>();
  const key = (s: State) => JSON.stringify(spec.fields.map((f) => String(s[f.name])));
  const seen = new Set<string>([key(init)]);
  let frontier: Node[] = [{ state: init, steps: [] }];
  for (let d = 0; d < spec.bounds.depth && frontier.length > 0 && covered.size < spec.transitions.length; d++) {
    const next: Node[] = [];
    for (const node of frontier) {
      for (const ev of spec.events) {
        for (const params of plans.get(ev.name)!.combos()) {
          let r: StepResult;
          try {
            r = step(spec, node.state, ev.name, params);
          } catch (e) {
            if (e instanceof SpecError) continue;
            throw e;
          }
          if (!r.applied) continue;
          const steps = [...node.steps, { event: ev.name, params, expect: { applied: true, state: r.next } }];
          if (!covered.has(r.transition)) covered.set(r.transition, steps);
          const k = key(r.next);
          if (seen.has(k)) continue;
          seen.add(k);
          next.push({ state: r.next, steps });
        }
      }
    }
    frontier = next;
  }
  return spec.transitions
    .filter((t) => covered.has(t.index))
    .map((t) => ({ trace: `witness-${String(t.index).padStart(3, "0")}-${t.event}`, init, steps: covered.get(t.index)! }));
}

// Shortest event paths from the initial state, for systems that can only reset to the initial state. One
// breadth-first exploration (same parameter plans and bounds as check(): spec.bounds.depth, maxTraces states)
// keeps a parent pointer per reached state; `pathTo` rebuilds the applied steps that reach a state, or
// returns undefined when the state is not reached within those bounds.
export interface Reachability {
  depth: number;
  states: number;
  truncated: boolean;
  pathTo(target: State): TraceStep[] | undefined;
}

export function reachability(spec: Spec): Reachability {
  const init = initialState(spec);
  const plans = eventPlans(spec);
  const key = (s: State) => JSON.stringify(spec.fields.map((f) => String(s[f.name])));
  const parent = new Map<string, { from: string; step: TraceStep } | null>([[key(init), null]]);
  let frontier: State[] = [init];
  let truncated = false;
  for (let d = 0; d < spec.bounds.depth && frontier.length > 0 && !truncated; d++) {
    const next: State[] = [];
    for (const state of frontier) {
      const from = key(state);
      for (const ev of spec.events) {
        for (const params of plans.get(ev.name)!.combos()) {
          let r: StepResult;
          try {
            r = step(spec, state, ev.name, params);
          } catch (e) {
            if (e instanceof SpecError) continue;
            throw e;
          }
          if (!r.applied) continue;
          const k = key(r.next);
          if (parent.has(k)) continue;
          if (parent.size >= spec.bounds.maxTraces) {
            truncated = true;
            break;
          }
          parent.set(k, { from, step: { event: ev.name, params, expect: { applied: true, state: r.next } } });
          next.push(r.next);
        }
        if (truncated) break;
      }
      if (truncated) break;
    }
    frontier = next;
  }
  return {
    depth: spec.bounds.depth,
    states: parent.size,
    truncated,
    pathTo(target: State): TraceStep[] | undefined {
      let k = key(target);
      if (!parent.has(k)) return undefined;
      const steps: TraceStep[] = [];
      for (let p = parent.get(k); p; p = parent.get(k)) {
        steps.unshift(p.step);
        k = p.from;
      }
      return steps;
    },
  };
}

// Seeded random walks from the initial state. Parameters mix boundary candidates and uniform draws.
// Expected results come from the reference interpreter. A walk stops early at a spec error.
export function randomWalks(spec: Spec, seed: number, count: number, length: number): Trace[] {
  if (spec.events.length === 0) return [];
  const rnd = prng(seed);
  const literals = literalsOf(spec);
  const init = initialState(spec);
  const traces: Trace[] = [];
  for (let n = 0; n < count; n++) {
    let state: State = init;
    const steps: TraceStep[] = [];
    for (let i = 0; i < length; i++) {
      const ev = spec.events[Math.floor(rnd() * spec.events.length)];
      const params: Params = {};
      for (const p of ev.params) {
        const cands = candidateValues(p.type, literals);
        params[p.name] =
          rnd() < 0.5 ? cands[Math.floor(rnd() * cands.length)] : randomValue(p.type, rnd);
      }
      let r: StepResult;
      try {
        r = step(spec, state, ev.name, params);
      } catch (e) {
        if (e instanceof SpecError) break;
        throw e;
      }
      steps.push({ event: ev.name, params, expect: { applied: r.applied, state: r.next } });
      state = r.next;
    }
    traces.push({ trace: `random-${seed}-${String(n).padStart(4, "0")}`, init, steps });
  }
  return traces;
}

