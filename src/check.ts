import { evaluate } from "./expr.js";
import { Spec } from "./spec.js";
import { environment, initialState, Params, State, step } from "./interpreter.js";

export interface Violation {
  invariant: string;
  trace: { event: string; params: Record<string, string> }[];
  state: State;
}

export interface CheckResult {
  ok: boolean;
  statesExplored: number;
  depth: number;
  violation?: Violation;
  initialViolation?: string;
}

const key = (s: State): string =>
  JSON.stringify(Object.keys(s).sort().map((k) => [k, String(s[k])]));

// Candidate parameter values: range boundaries, their neighbours, zero, and every integer literal
// in the spec (plus or minus one) that falls inside the range. This samples the boundaries where
// guards change truth value; it is not exhaustive over the full range.
export function candidateValues(spec: Spec, type: string): bigint[] {
  const td = spec.types[type];
  if (td.kind !== "int") return [];
  const literals = new Set<bigint>();
  const collect = (src: string) => {
    for (const m of src.matchAll(/\d+/g)) {
      const v = BigInt(m[0]);
      literals.add(v);
      literals.add(v - 1n);
      literals.add(v + 1n);
    }
  };
  spec.transitions.forEach((t) => {
    if (t.guard) collect(t.guard.src);
    t.assign.forEach((a) => collect(a.src));
  });
  spec.invariants.forEach((i) => collect(i.src));
  const base = [td.min, td.min + 1n, td.max, td.max - 1n, 0n, 1n];
  const all = [...base, ...literals].filter((v) => v >= td.min && v <= td.max);
  return [...new Set(all.map((v) => v.toString()))].map((s) => BigInt(s)).sort((a, b) => (a < b ? -1 : 1));
}

export function checkInvariants(spec: Spec, state: State): string | undefined {
  const env = environment(spec, state);
  for (const [f, d] of Object.entries(spec.state)) {
    const td = spec.types[d.type];
    if (td.kind === "int") {
      const v = state[f] as bigint;
      if (v < td.min || v > td.max) return `bounds:${f}`;
    }
  }
  for (const inv of spec.invariants) {
    if (!(evaluate(inv.expr, env) as boolean)) return inv.name;
  }
  return undefined;
}

// Breadth-first exploration of reachable states up to spec.depth events, checking every invariant
// in every reachable state. Returns the shortest violating trace when one exists.
export function check(spec: Spec, depthOverride?: number): CheckResult {
  const depth = depthOverride ?? spec.depth;
  const init = initialState(spec);
  const initViolation = checkInvariants(spec, init);
  if (initViolation) return { ok: false, statesExplored: 1, depth, initialViolation: initViolation };

  const paramValues: Record<string, Record<string, bigint[]>> = {};
  for (const [ev, params] of Object.entries(spec.events)) {
    paramValues[ev] = {};
    for (const [p, t] of Object.entries(params)) paramValues[ev][p] = candidateValues(spec, t);
  }

  type Node = { state: State; trace: Violation["trace"] };
  const seen = new Set<string>([key(init)]);
  let frontier: Node[] = [{ state: init, trace: [] }];
  for (let d = 0; d < depth && frontier.length > 0; d++) {
    const next: Node[] = [];
    for (const node of frontier) {
      for (const ev of Object.keys(spec.events)) {
        for (const params of cartesian(paramValues[ev])) {
          const r = step(spec, node.state, ev, params);
          if (!r.applied) continue;
          const k = key(r.next);
          if (seen.has(k)) continue;
          seen.add(k);
          const trace = [
            ...node.trace,
            {
              event: ev,
              params: Object.fromEntries(Object.entries(params).map(([p, v]) => [p, v.toString()])),
            },
          ];
          const bad = checkInvariants(spec, r.next);
          if (bad) return { ok: false, statesExplored: seen.size, depth, violation: { invariant: bad, trace, state: r.next } };
          if (seen.size > spec.maxTraces * 10) throw new Error("state space exceeds the configured limit");
          next.push({ state: r.next, trace });
        }
      }
    }
    frontier = next;
  }
  return { ok: true, statesExplored: seen.size, depth };
}

function cartesian(options: Record<string, bigint[]>): Params[] {
  const names = Object.keys(options);
  let acc: Params[] = [{}];
  for (const n of names) {
    acc = acc.flatMap((a) => options[n].map((v) => ({ ...a, [n]: v })));
  }
  return acc;
}
