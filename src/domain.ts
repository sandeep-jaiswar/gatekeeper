// Finite value domains for the checker, the trace generator and the priority-disjointness check.
//
// A plan over a set of variables is EXHAUSTIVE when the product of their domain sizes is at most
// EXHAUSTIVE_LIMIT. Otherwise it is a deterministic SAMPLE of at most `budget` combinations, made
// of boundary and literal candidates first and seeded random values after. A sampled plan must be
// reported as sampled; it never counts as exhaustive.
import { evaluate, Expr, Value } from "./expr.js";
import type { EventDef, Field, ScalarType, Transition } from "./spec.js";

export const EXHAUSTIVE_LIMIT = 1_000_000n;
export const CHECK_SAMPLE_BUDGET = 64;
export const DISJOINT_SAMPLE_BUDGET = 4096;

// Small deterministic PRNG (mulberry32): the same seed gives the same sequence on every machine.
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

export function domainSize(t: ScalarType): bigint {
  if (t.kind === "int") return t.max - t.min + 1n;
  if (t.kind === "bool") return 2n;
  return BigInt(t.members.length);
}


export function allValues(t: ScalarType): Value[] {
  if (t.kind === "bool") return [false, true];
  if (t.kind === "enum") return t.members;
  const out: Value[] = [];
  for (let v = t.min; v <= t.max; v++) out.push(v);
  return out;
}

// Boundary and literal candidates for an integer type; every value of other types.
export function candidateValues(t: ScalarType, literals: bigint[]): Value[] {
  if (t.kind !== "int") return allValues(t);
  const set = new Set<bigint>([t.min, t.min + 1n, t.max, t.max - 1n, 0n, 1n]);
  for (const v of literals) {
    set.add(v - 1n);
    set.add(v);
    set.add(v + 1n);
  }
  return [...set].filter((v) => v >= t.min && v <= t.max).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

export interface Variable {
  name: string;
  type: ScalarType;
}

export interface Plan {
  exhaustive: boolean;
  total: bigint; // product of the domain sizes
  count: number; // combinations this plan tries
  combos(): Iterable<Record<string, Value>>;
}

export function planVariables(vars: Variable[], literals: bigint[], budget: number, seed: number): Plan {
  let total = 1n;
  for (const v of vars) total *= domainSize(v.type);
  if (total <= EXHAUSTIVE_LIMIT) {
    const count = Number(total);
    return {
      exhaustive: true,
      total,
      count,
      combos: () => cartesian(vars, (v) => allValues(v.type)),
    };
  }
  const cand = vars.map((v) => candidateValues(v.type, literals));
  const seen = new Set<string>();
  const picked: Record<string, Value>[] = [];
  const add = (c: Record<string, Value>): void => {
    if (picked.length >= budget) return;
    const k = JSON.stringify(vars.map((v) => String(c[v.name])));
    if (seen.has(k)) return;
    seen.add(k);
    picked.push(c);
  };
  for (const c of cartesian(vars, (_v, i) => cand[i])) {
    if (picked.length >= budget) break;
    add(c);
  }
  const rnd = prng(seed);
  for (let attempt = 0; picked.length < budget && attempt < budget * 20; attempt++) {
    const c: Record<string, Value> = {};
    for (const v of vars) c[v.name] = randomValue(v.type, rnd);
    add(c);
  }
  return { exhaustive: false, total, count: picked.length, combos: () => picked };
}

export function randomValue(t: ScalarType, rnd: () => number): Value {
  if (t.kind === "bool") return rnd() < 0.5;
  if (t.kind === "enum") {
    const m = t.members;
    return m[Math.floor(rnd() * m.length)];
  }
  const size = t.max - t.min + 1n;
  const cap = size > 2n ** 52n ? 2n ** 52n : size;
  return t.min + BigInt(Math.floor(rnd() * Number(cap)));
}

// Odometer over the per-variable value lists.
function* cartesian(vars: Variable[], valuesOf: (v: Variable, i: number) => Value[]): Generator<Record<string, Value>> {
  const lists = vars.map((v, i) => valuesOf(v, i));
  if (lists.some((l) => l.length === 0)) return;
  const idx = vars.map(() => 0);
  for (;;) {
    const c: Record<string, Value> = {};
    vars.forEach((v, i) => (c[v.name] = lists[i][idx[i]]));
    yield c;
    let k = vars.length - 1;
    while (k >= 0) {
      idx[k]++;
      if (idx[k] < lists[k].length) break;
      idx[k] = 0;
      k--;
    }
    if (k < 0) return;
  }
}

export function collectLiterals(e: Expr): bigint[] {
  const out: bigint[] = [];
  const walk = (x: Expr): void => {
    switch (x.k) {
      case "int":
        out.push(x.v);
        break;
      case "un":
        walk(x.e);
        break;
      case "bin":
        walk(x.l);
        walk(x.r);
        break;
      case "in":
        walk(x.e);
        x.items.forEach(walk);
        break;
      case "cond":
        walk(x.c);
        walk(x.a);
        walk(x.b);
        break;
      default:
        break;
    }
  };
  walk(e);
  return out;
}

export interface PriorityResult {
  witness?: Record<string, Value>;
  exhaustive: boolean;
  total: bigint;
  sampled: number;
}

// Looks for a state and parameter combination where both transitions' `when` clauses hold.
export function findPriorityConflict(
  fields: Field[],
  ev: EventDef,
  a: Transition,
  b: Transition,
  literals: bigint[],
): PriorityResult {
  const vars: Variable[] = [
    ...fields.map((f) => ({ name: f.name, type: f.type })),
    ...ev.params.map((p) => ({ name: p.name, type: p.type })),
  ];
  const plan = planVariables(vars, literals, DISJOINT_SAMPLE_BUDGET, 1);
  for (const env of plan.combos()) {
    if (evaluate(a.when.expr, env) === true && evaluate(b.when.expr, env) === true) {
      return { witness: env, exhaustive: plan.exhaustive, total: plan.total, sampled: plan.count };
    }
  }
  return { exhaustive: plan.exhaustive, total: plan.total, sampled: plan.count };
}
