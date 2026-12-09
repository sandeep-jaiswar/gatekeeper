import { evaluate, Value } from "./expr.js";
import { Spec } from "./spec.js";

export type State = Record<string, Value>;
export type Params = Record<string, bigint>;

export type StepResult =
  | { applied: true; next: State; transition: number }
  | { applied: false; next: State; reason: "param-range" | "no-transition" };

// Environment for evaluation: enum members evaluate to their own names, then state and params on top.
export function environment(spec: Spec, state: State, params: Params = {}): Record<string, Value> {
  const env: Record<string, Value> = Object.fromEntries(Object.keys(spec.enumMembers).map((m) => [m, m]));
  return { ...env, ...state, ...params };
}

export function initialState(spec: Spec): State {
  const s: State = {};
  for (const [f, d] of Object.entries(spec.state)) s[f] = d.initial;
  return s;
}

// Applies one event. Mirrors the generated Lean step function exactly:
// 1. parameters must lie in their declared ranges;
// 2. exactly one transition for the event must be enabled (from-state and guard);
// 3. right-hand sides read the pre-state and are assigned simultaneously.
export function step(spec: Spec, state: State, event: string, params: Params): StepResult {
  const paramTypes = spec.events[event];
  for (const [p, t] of Object.entries(paramTypes)) {
    const td = spec.types[t];
    if (td.kind !== "int") continue;
    const v = params[p];
    if (v === undefined || v < td.min || v > td.max) return { applied: false, next: state, reason: "param-range" };
  }

  const env = environment(spec, state, params);
  const status = String(state[spec.statusField]);
  const enabled = spec.transitions.filter(
    (t) =>
      t.on === event &&
      t.from.includes(status) &&
      (t.guard === undefined || (evaluate(t.guard.expr, env) as boolean)),
  );
  if (enabled.length === 0) return { applied: false, next: state, reason: "no-transition" };
  if (enabled.length > 1) throw new Error(`non-deterministic spec: ${enabled.length} transitions enabled`);

  const t = enabled[0];
  const next: State = { ...state };
  for (const a of t.assign) next[a.field] = evaluate(a.expr, env);
  return { applied: true, next, transition: t.index };
}
