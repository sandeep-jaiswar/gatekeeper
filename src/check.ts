// Bounded breadth-first checker over the model. Explores states reachable within `depth` events,
// checks every invariant in every reached state, and keeps the shortest counterexample (BFS order).
//
// Parameter values per event are enumerated EXHAUSTIVELY when the product of their domains is at
// most EXHAUSTIVE_LIMIT; otherwise the event is SAMPLED (see domain.ts) and the result says so.
// `exhaustive` is true only when no event was sampled and the exploration was not truncated.
import { evaluate } from "./expr.js";
import { SpecError } from "./errors.js";
import { CHECK_SAMPLE_BUDGET, Plan, collectLiterals, planVariables } from "./domain.js";
import { initialState, Params, State, step } from "./interpreter.js";
import type { Spec } from "./spec.js";

export interface TraceEvent {
  event: string;
  params: Params;
}

export interface Violation {
  kind: "invariant" | "bounds" | "priority-disjoint";
  invariant?: string;
  message: string;
  trace: TraceEvent[];
  state: State;
}

export interface SampledEvent {
  event: string;
  sampled: number;
  total: bigint;
}

export interface CheckResult {
  ok: boolean;
  statesExplored: number;
  depth: number;
  exhaustive: boolean;
  truncated: boolean;
  // True when the depth bound stopped the search with reached states still unexpanded.
  depthLimited: boolean;
  sampled: SampledEvent[];
  violation?: Violation;
  // How often each transition (by index) applied during the exploration. A transition that never
  // applies within the depth bound is unreachable there; the traceability matrix reports it.
  fired: number[];
}

export function stateKey(spec: Spec, s: State): string {
  return JSON.stringify(spec.fields.map((f) => String(s[f.name])));
}

export function eventPlans(spec: Spec, budget = CHECK_SAMPLE_BUDGET, seed = 1): Map<string, Plan> {
  const literals = [
    ...spec.transitions.flatMap((t) => [t.when.expr, ...t.set.map((s) => s.expr)]),
    ...spec.invariants.map((i) => i.expr),
  ].flatMap((e) => collectLiterals(e));
  const plans = new Map<string, Plan>();
  for (const ev of spec.events) {
    const vars = ev.params.map((p) => ({ name: p.name, type: p.type }));
    plans.set(ev.name, planVariables(vars, literals, budget, seed));
  }
  return plans;
}

// The first invariant violated in a state, or undefined.
export function violatedInvariant(spec: Spec, state: State): string | undefined {
  for (const inv of spec.invariants) {
    if ((evaluate(inv.expr, state) as boolean) !== true) return inv.name;
  }
  return undefined;
}

export function check(spec: Spec, opts: { depth?: number; maxStates?: number } = {}): CheckResult {
  const depth = opts.depth ?? spec.bounds.depth;
  const maxStates = opts.maxStates ?? spec.bounds.maxTraces;
  const init = initialState(spec);
  const sampled: SampledEvent[] = [];
  const plans = eventPlans(spec);
  const fired = spec.transitions.map(() => 0);
  for (const ev of spec.events) {
    const p = plans.get(ev.name)!;
    if (!p.exhaustive) sampled.push({ event: ev.name, sampled: p.count, total: p.total });
  }

  const bad0 = violatedInvariant(spec, init);
  if (bad0) {
    return {
      ok: false,
      statesExplored: 1,
      depth,
      exhaustive: false,
      truncated: false,
      depthLimited: false,
      sampled,
      fired,
      violation: { kind: "invariant", invariant: bad0, message: `initial state violates ${bad0}`, trace: [], state: init },
    };
  }

  type Node = { state: State; trace: TraceEvent[] };
  const seen = new Set<string>([stateKey(spec, init)]);
  let frontier: Node[] = [{ state: init, trace: [] }];
  let truncated = false;

  for (let d = 0; d < depth && frontier.length > 0 && !truncated; d++) {
    const next: Node[] = [];
    for (const node of frontier) {
      for (const ev of spec.events) {
        for (const params of plans.get(ev.name)!.combos()) {
          const trace = [...node.trace, { event: ev.name, params }];
          let r;
          try {
            r = step(spec, node.state, ev.name, params);
          } catch (e) {
            if (e instanceof SpecError) {
              return {
                ok: false,
                statesExplored: seen.size,
                depth,
                exhaustive: false,
                truncated,
                depthLimited: false,
                sampled,
                fired,
                violation: {
                  kind: e.rule === "bounds" ? "bounds" : "priority-disjoint",
                  message: e.message,
                  trace,
                  state: node.state,
                },
              };
            }
            throw e;
          }
          if (!r.applied) continue;
          fired[r.transition]++;
          const key = stateKey(spec, r.next);
          if (seen.has(key)) continue;
          if (seen.size >= maxStates) {
            truncated = true;
            break;
          }
          seen.add(key);
          const bad = violatedInvariant(spec, r.next);
          if (bad) {
            return {
              ok: false,
              statesExplored: seen.size,
              depth,
              exhaustive: false,
              truncated,
              depthLimited: false,
              sampled,
              fired,
              violation: { kind: "invariant", invariant: bad, message: `invariant ${bad} violated`, trace, state: r.next },
            };
          }
          next.push({ state: r.next, trace });
        }
        if (truncated) break;
      }
      if (truncated) break;
    }
    frontier = next;
  }

  // The frontier is empty only when every reached state was expanded. If the depth bound stopped the search
  // while states were still waiting to be expanded, the search is incomplete and must not claim exhaustiveness.
  // A state-cap stop (truncated) also leaves a frontier; that is not a depth stop.
  const depthLimited = !truncated && frontier.length > 0;
  return {
    ok: true,
    statesExplored: seen.size,
    depth,
    exhaustive: sampled.length === 0 && !truncated && !depthLimited,
    truncated,
    depthLimited,
    sampled,
    fired,
  };
}
