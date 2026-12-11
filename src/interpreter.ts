// Reference interpreter for the spec: one step, exactly as docs/plan/09-generic-gate.md defines it.
//   1. each parameter must lie in its declared range, else applied = false (param-range);
//   2. enabled transitions are those for the event whose `when` holds in the pre-state;
//   3. none enabled: applied = false (no-transition);
//   4. the enabled transition with the lowest priority applies; two enabled at that priority is a
//      spec error (rule priority-disjoint);
//   5. `set` right-hand sides read the pre-state and are assigned simultaneously;
//   6. an int result outside its bounds is a spec error (rule bounds), never a wrap.
import { evaluate, Value } from "./expr.js";
import { SpecError } from "./errors.js";
import type { ScalarType, Spec } from "./spec.js";

export type State = Record<string, Value>;
export type Params = Record<string, Value>;

export type StepResult =
  | { applied: true; next: State; transition: number }
  | { applied: false; next: State; reason: "param-range" | "no-transition" };

export function initialState(spec: Spec): State {
  const s: State = {};
  for (const f of spec.fields) s[f.name] = f.initial;
  return s;
}

// True when a value is a legal value of the scalar type.
export function inRange(t: ScalarType, v: Value | undefined): boolean {
  if (v === undefined) return false;
  switch (t.kind) {
    case "int":
      return typeof v === "bigint" && v >= t.min && v <= t.max;
    case "bool":
      return typeof v === "boolean";
    case "enum":
      return typeof v === "string" && t.members.includes(v);
  }
}

export function stateEquals(spec: Spec, a: State, b: State): boolean {
  return spec.fields.every((f) => a[f.name] === b[f.name]);
}

export function step(spec: Spec, state: State, event: string, params: Params): StepResult {
  const ev = spec.events.find((e) => e.name === event);
  if (!ev) throw new Error(`unknown event ${event}`);

  for (const p of ev.params) {
    if (!inRange(p.type, params[p.name])) return { applied: false, next: state, reason: "param-range" };
  }

  const env: Record<string, Value> = { ...state, ...params };
  const enabled = spec.transitions.filter(
    (t) => t.event === event && (evaluate(t.when.expr, env) as boolean) === true,
  );
  if (enabled.length === 0) return { applied: false, next: state, reason: "no-transition" };

  const lowest = Math.min(...enabled.map((t) => t.priority));
  const chosen = enabled.filter((t) => t.priority === lowest);
  if (chosen.length > 1) {
    throw new SpecError(
      spec.file,
      "priority-disjoint",
      `${event}: transitions ${chosen.map((t) => t.index).join(" and ")} are both enabled at priority ${lowest}`,
    );
  }

  const t = chosen[0];
  const values = t.set.map((s) => [s.field, evaluate(s.expr, env)] as const);
  const next: State = { ...state };
  for (const [field, v] of values) {
    const f = spec.fields.find((x) => x.name === field)!;
    if (!inRange(f.type, v)) {
      const bounds = f.type.kind === "int" ? ` outside [${f.type.min}, ${f.type.max}]` : "";
      throw new SpecError(
        spec.file,
        "bounds",
        `${event}: transition ${t.index} sets ${field} to ${String(v)}${bounds}`,
      );
    }
    next[field] = v;
  }
  return { applied: true, next, transition: t.index };
}
