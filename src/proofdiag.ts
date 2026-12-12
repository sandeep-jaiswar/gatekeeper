// Explains a failed proof in spec terms. `gatekeeper lean` maps a Lean error to the obligation (theorem) it
// belongs to (lean.ts failedObligations); this module then searches the model for the reason:
//   - a REACHABLE counterexample: a trace from the initial state, then one event whose transition breaks an
//     invariant or a bound. The spec is wrong.
//   - an INDUCTIVE-ONLY counterexample: a state that satisfies every invariant and bound but is not reachable,
//     from which one event breaks an invariant. The invariant is true but not inductive; a supporting
//     invariant is needed.
//   - nothing: the search was exhaustive and found no counterexample (the tactic could not close a true goal,
//     e.g. nonlinear arithmetic), or it was sampled and found none.
// It also parses proof timings from `lake build` output and from Lean's profiler.
//
// The input is the IR (what `gatekeeper lean` reads), converted back to a Spec so the reference interpreter's
// expression evaluator and value domains can be reused.
import { evaluate, Expr, Value } from "./expr.js";
import { collectLiterals, planVariables, Variable } from "./domain.js";
import { eventPlans, stateKey, TraceEvent } from "./check.js";
import { initialState, inRange, State } from "./interpreter.js";
import type { Ir, IrExpr, Obligation } from "./lean.js";
import type { ScalarType, Spec, Transition } from "./spec.js";

// Combinations tried by the inductive search when the state space is too large to enumerate.
export const INDUCTIVE_SAMPLE_BUDGET = 50_000;

// ---------- IR back to a Spec ----------

function exprOf(e: IrExpr): Expr {
  switch (e.k) {
    case "int":
      return { k: "int", v: BigInt(e.v), type: "int" };
    case "bool":
      return { k: "bool", v: e.v, type: "bool" };
    case "enum":
      return { k: "enum", enum: e.enum, member: e.member, type: e.type };
    case "ref":
      return { k: "ref", name: e.name, scope: e.scope, type: e.type };
    case "un":
      return { k: "un", op: e.op, e: exprOf(e.e), type: e.type };
    case "bin":
      return { k: "bin", op: e.op as never, l: exprOf(e.l), r: exprOf(e.r), type: e.type };
    case "cond":
      return { k: "cond", c: exprOf(e.c), a: exprOf(e.a), b: exprOf(e.b), type: e.type };
    case "in":
      return { k: "in", e: exprOf(e.e), items: e.items.map(exprOf), type: "bool" };
  }
}

const PREC: Record<string, number> = { "||": 1, "&&": 2, "==": 3, "!=": 3, "<": 4, "<=": 4, ">": 4, ">=": 4, "+": 5, "-": 5, "*": 6, "/": 6 };

// Spec-syntax text of an expression, with parentheses only where precedence needs them.
export function exprText(e: Expr): string {
  const wrap = (x: Expr, min: number): string => {
    const t = exprText(x);
    const p = x.k === "bin" ? PREC[x.op] : x.k === "cond" ? 0 : x.k === "in" ? 4.5 : 9;
    return p < min ? `(${t})` : t;
  };
  switch (e.k) {
    case "int":
      return e.v.toString();
    case "bool":
      return String(e.v);
    case "enum":
      return e.member;
    case "ref":
      return e.name;
    case "un":
      return `${e.op}${wrap(e.e, 7)}`;
    case "cond":
      return `${wrap(e.c, 1)} ? ${wrap(e.a, 1)} : ${wrap(e.b, 0)}`;
    case "in":
      return `${wrap(e.e, 5)} in [${e.items.map((i) => exprText(i)).join(", ")}]`;
    case "bin": {
      const p = PREC[e.op];
      return `${wrap(e.l, p)} ${e.op} ${wrap(e.r, p + 1)}`;
    }
  }
}

export function specFromIr(ir: Ir, file = `${ir.spec}.ir.json`): Spec {
  const enums = ir.enums.map((e) => ({ name: e.name, members: [...e.members] }));
  const typeOf = (t: string, enumName?: string, min?: string, max?: string): ScalarType => {
    if (t === "int") return { kind: "int", min: BigInt(min ?? "0"), max: BigInt(max ?? "0") };
    if (t === "bool") return { kind: "bool" };
    const en = enums.find((x) => x.name === enumName);
    if (!en) throw new Error(`unknown enum ${enumName}`);
    return { kind: "enum", of: en.name, members: en.members };
  };
  const fields = ir.fields.map((f) => {
    const type = typeOf(f.type, f.enum, f.min, f.max);
    let initial: Value;
    if (type.kind === "int") initial = BigInt(String(f.initial));
    else if (type.kind === "bool") initial = Number(f.initial) !== 0;
    else initial = type.members[Number(f.initial)];
    return { name: f.name, slot: f.slot, type, initial };
  });
  const transitions: Transition[] = ir.transitions.map((t) => {
    const when = exprOf(t.when);
    return {
      index: t.index,
      event: t.event,
      priority: t.priority,
      requirements: [],
      when: { src: exprText(when), expr: when },
      set: t.set.map((s) => {
        const expr = exprOf(s.expr);
        return { field: s.field, src: exprText(expr), expr };
      }),
    };
  });
  return {
    name: ir.spec,
    file,
    enums,
    fields,
    events: ir.events.map((e) => ({ name: e.name, index: e.index, params: e.params.map((p) => ({ name: p.name, type: typeOf(p.type, p.enum, p.min, p.max) })) })),
    transitions,
    invariants: ir.invariants.map((i) => {
      const expr = exprOf(i.expr);
      return { name: i.name, src: exprText(expr), expr, requirements: [] };
    }),
    bounds: { depth: Number(ir.bounds?.depth ?? 10), maxTraces: Number(ir.bounds?.maxTraces ?? 10000) },
    notes: [],
  };
}

// ---------- the model, as the generated Lean `step` and `invariantHolds` define it ----------

// The first broken part of invariantHolds: a field bound ("bounds of <field>") or a declared invariant.
interface Broken {
  invariant: string; // invariant name, or "bounds of <field>"
  src: string; // the rule in spec terms
}

function brokenRule(spec: Spec, s: State): Broken | undefined {
  for (const f of spec.fields) {
    if (!inRange(f.type, s[f.name])) {
      const range = f.type.kind === "int" ? `${f.name} in [${f.type.min}, ${f.type.max}]` : `${f.name} is a ${f.type.kind}`;
      return { invariant: `bounds of ${f.name}`, src: range };
    }
  }
  for (const inv of spec.invariants) {
    if (evaluate(inv.expr, s) !== true) return { invariant: inv.name, src: inv.src };
  }
  return undefined;
}

// Transitions of an event in the order the generated `step` tries them.
function ordered(spec: Spec, event: string): Transition[] {
  return spec.transitions.filter((t) => t.event === event).sort((a, b) => a.priority - b.priority || a.index - b.index);
}

// One step as the Lean model takes it: the first enabled transition in priority order applies; results are
// not range-checked (the proof is what shows they stay in range). Parameters are taken to be in range.
function apply(spec: Spec, s: State, event: string, params: Record<string, Value>): { t: Transition; next: State } | undefined {
  const env = { ...s, ...params };
  for (const t of ordered(spec, event)) {
    if (evaluate(t.when.expr, env) !== true) continue;
    const next: State = { ...s };
    for (const it of t.set) next[it.field] = evaluate(it.expr, env);
    return { t, next };
  }
  return undefined;
}

// ---------- diagnosis ----------

export type Verdict = "reachable" | "not-inductive" | "initial" | "overlap" | "no-counterexample" | "unknown";

export interface Diagnosis {
  obligation: string;
  kind: Obligation["kind"];
  event?: string;
  verdict: Verdict;
  invariant?: string;
  invariantSrc?: string;
  transition?: number;
  transitions?: number[];
  trace?: { event: string; params: Record<string, string> }[];
  state?: Record<string, string>;
  params?: Record<string, string>;
  next?: Record<string, string>;
  // Whether the search behind the verdict covered every combination.
  exhaustive: boolean;
  statesExplored?: number;
  lines: string[];
}

const show = (o: Record<string, Value>): Record<string, string> => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, String(v)]));
const fmt = (o: Record<string, Value>): string => `{ ${Object.entries(o).map(([k, v]) => `${k}: ${String(v)}`).join(", ")} }`;
const call = (e: TraceEvent): string => `${e.event}(${Object.entries(e.params).map(([k, v]) => `${k}: ${String(v)}`).join(", ")})`;

function where(t: Transition): string {
  return `transitions[${t.index}] (on ${t.event}, when ${t.when.src}${t.set.length ? `, set ${t.set.map((s) => `${s.field}: ${s.src}`).join(", ")}` : ""})`;
}
const rule = (b: Broken): string => (b.invariant.startsWith("bounds of ") ? `the bound ${b.src}` : `invariant ${b.invariant} (${b.src})`);

interface Reach {
  found?: { trace: TraceEvent[]; state: State; params: Record<string, Value>; t: Transition; next: State; broken: Broken };
  states: number;
  exhaustive: boolean;
}

// Breadth-first from the initial state, within the spec's bounds, looking for a reachable state where `event`
// breaks invariantHolds. Only states that satisfy invariantHolds are expanded.
function reachableBreak(spec: Spec, event: string): Reach {
  const plans = eventPlans(spec);
  const exhaustiveParams = [...plans.values()].every((p) => p.exhaustive);
  const init = initialState(spec);
  if (brokenRule(spec, init)) return { states: 1, exhaustive: false };
  const seen = new Set([stateKey(spec, init)]);
  let frontier: { s: State; trace: TraceEvent[] }[] = [{ s: init, trace: [] }];
  let truncated = false;
  for (let d = 0; d <= spec.bounds.depth && frontier.length; d++) {
    // The event under test is tried from every state found so far at this depth.
    for (const n of frontier) {
      for (const params of plans.get(event)!.combos()) {
        const r = apply(spec, n.s, event, params);
        if (!r) continue;
        const broken = brokenRule(spec, r.next);
        if (broken) return { found: { trace: n.trace, state: n.s, params, t: r.t, next: r.next, broken }, states: seen.size, exhaustive: false };
      }
    }
    if (d === spec.bounds.depth) break;
    const next: typeof frontier = [];
    for (const n of frontier) {
      for (const ev of spec.events) {
        for (const params of plans.get(ev.name)!.combos()) {
          const r = apply(spec, n.s, ev.name, params);
          if (!r || brokenRule(spec, r.next)) continue;
          const k = stateKey(spec, r.next);
          if (seen.has(k)) continue;
          if (seen.size >= spec.bounds.maxTraces) {
            truncated = true;
            continue;
          }
          seen.add(k);
          next.push({ s: r.next, trace: [...n.trace, { event: ev.name, params }] });
        }
      }
    }
    frontier = next;
  }
  return { states: seen.size, exhaustive: exhaustiveParams && !truncated };
}

function literalsOf(spec: Spec): bigint[] {
  return [
    ...spec.transitions.flatMap((t) => [t.when.expr, ...t.set.map((s) => s.expr)]),
    ...spec.invariants.map((i) => i.expr),
  ].flatMap((e) => collectLiterals(e));
}

// Variables for a search over every field and the event's parameters (parameters prefixed to avoid clashes).
function searchVars(spec: Spec, event: string): { vars: Variable[]; split: (c: Record<string, Value>) => { s: State; p: Record<string, Value> } } {
  const ev = spec.events.find((e) => e.name === event)!;
  const vars: Variable[] = [
    ...spec.fields.map((f) => ({ name: `f:${f.name}`, type: f.type })),
    ...ev.params.map((p) => ({ name: `p:${p.name}`, type: p.type })),
  ];
  const split = (c: Record<string, Value>): { s: State; p: Record<string, Value> } => {
    const s: State = {};
    const p: Record<string, Value> = {};
    for (const [k, v] of Object.entries(c)) (k.startsWith("f:") ? s : p)[k.slice(2)] = v;
    return { s, p };
  };
  return { vars, split };
}

function diagnoseInitial(spec: Spec, ob: Obligation): Diagnosis {
  const init = initialState(spec);
  const b = brokenRule(spec, init);
  if (!b) {
    return {
      obligation: ob.id, kind: ob.kind, verdict: "no-counterexample", exhaustive: true,
      lines: [`the initial state ${fmt(init)} satisfies every invariant here; see the raw Lean output`],
    };
  }
  return {
    obligation: ob.id, kind: ob.kind, verdict: "initial", invariant: b.invariant, invariantSrc: b.src, state: show(init), exhaustive: true,
    lines: [
      `the initial state breaks ${rule(b)}:`,
      `  initial   ${fmt(init)}`,
      `fix the field's initial value, or the invariant.`,
    ],
  };
}

function diagnosePreserve(spec: Spec, ob: Obligation, event: string): Diagnosis {
  const base = { obligation: ob.id, kind: ob.kind, event };
  const reach = reachableBreak(spec, event);
  if (reach.found) {
    const f = reach.found;
    const ev = { event, params: f.params };
    return {
      ...base, verdict: "reachable", invariant: f.broken.invariant, invariantSrc: f.broken.src, transition: f.t.index,
      trace: [...f.trace, ev].map((e) => ({ event: e.event, params: show(e.params) })), state: show(f.state), params: show(f.params), next: show(f.next), exhaustive: true, statesExplored: reach.states,
      lines: [
        `${rule(f.broken)} is broken by ${where(f.t)} in a reachable state:`,
        `  trace     ${f.trace.length ? f.trace.map(call).join(", ") : "(the initial state)"}`,
        `  state     ${fmt(f.state)}`,
        `  event     ${call(ev)}`,
        `  becomes   ${fmt(f.next)}, which breaks ${f.broken.invariant}`,
        `the spec is wrong here: fix the transition, or the invariant if it is stated too strongly. ` +
          `\`gatekeeper check <spec.yaml>\` finds a trace like this one.`,
      ],
    };
  }

  // Inductive search: any state that satisfies invariantHolds, any parameters.
  const { vars, split } = searchVars(spec, event);
  const plan = planVariables(vars, literalsOf(spec), INDUCTIVE_SAMPLE_BUDGET, 1);
  for (const c of plan.combos()) {
    const { s, p } = split(c);
    if (brokenRule(spec, s)) continue;
    const r = apply(spec, s, event, p);
    if (!r) continue;
    const broken = brokenRule(spec, r.next);
    if (!broken) continue;
    const ev = { event, params: p };
    const reachText = `${reach.states} states reachable within depth ${spec.bounds.depth}${reach.exhaustive ? "" : ", not an exhaustive search"}`;
    return {
      ...base, verdict: "not-inductive", invariant: broken.invariant, invariantSrc: broken.src, transition: r.t.index,
      state: show(s), params: show(p), next: show(r.next), exhaustive: plan.exhaustive, statesExplored: reach.states,
      lines: [
        `${rule(broken)} is not preserved by ${where(r.t)}.`,
        `it holds in every reachable state checked (${reachText}), but it is not inductive: the proof assumes only`,
        `the invariants and bounds, and this state satisfies all of them:`,
        `  state     ${fmt(s)}`,
        `  event     ${call(ev)}`,
        `  becomes   ${fmt(r.next)}, which breaks ${broken.invariant}`,
        `the state above is probably unreachable. Add a supporting invariant that rules it out (one that relates`,
        `the fields this transition reads), so the proof can use it; see Writing-Specs, "Invariants that prove the inductive step".`,
      ],
    };
  }
  return noCounterexample(base, plan.exhaustive, plan.count, plan.total);
}

function noCounterexample(base: Pick<Diagnosis, "obligation" | "kind" | "event">, exhaustive: boolean, count: number, total: bigint): Diagnosis {
  return {
    ...base, verdict: "no-counterexample", exhaustive,
    lines: exhaustive
      ? [
          `no counterexample exists: every one of ${total} states and parameter values was checked. The goal is true but`,
          `the generated tactic (decide, simp, omega) could not prove it, typically because of multiplication or division`,
          `of two variables. Simplify that arithmetic, or report it with the spec; the raw Lean output has the open goal.`,
        ]
      : [
          `no counterexample found in a sample of ${count} of ${total} states and parameter values (not exhaustive).`,
          `run \`gatekeeper check <spec.yaml>\` with a larger --depth, and read the raw Lean output for the open goal.`,
        ],
  };
}

function diagnoseDisjoint(spec: Spec, ob: Obligation, event: string, ids: number[]): Diagnosis {
  const base = { obligation: ob.id, kind: ob.kind, event };
  const [a, b] = ids.map((i) => spec.transitions.find((t) => t.index === i)!);
  const { vars, split } = searchVars(spec, event);
  const plan = planVariables(vars, literalsOf(spec), INDUCTIVE_SAMPLE_BUDGET, 1);
  for (const c of plan.combos()) {
    const { s, p } = split(c);
    const env = { ...s, ...p };
    if (evaluate(a.when.expr, env) === true && evaluate(b.when.expr, env) === true) {
      return {
        ...base, verdict: "overlap", transitions: ids, state: show(s), params: show(p), exhaustive: plan.exhaustive,
        lines: [
          `${where(a)} and ${where(b)} have the same priority ${a.priority} and can both be enabled:`,
          `  state     ${fmt(s)}`,
          `  event     ${call({ event, params: p })}`,
          `give one of them a different priority, or make the when clauses exclusive.`,
        ],
      };
    }
  }
  const d = noCounterexample(base, plan.exhaustive, plan.count, plan.total);
  d.lines.push(`note: this proof is over every Int, also values outside the declared bounds, which this search does not try.`);
  return { ...d, transitions: ids };
}

// One diagnosis per failed obligation. Never throws: a diagnosis that cannot be made says so.
export function diagnose(ir: Ir, failed: Obligation[], file?: string): Diagnosis[] {
  let spec: Spec;
  try {
    spec = specFromIr(ir, file);
  } catch (e) {
    return failed.map((ob) => ({ obligation: ob.id, kind: ob.kind, verdict: "unknown", exhaustive: false, lines: [`no diagnosis: ${(e as Error).message}`] }));
  }
  return failed.map((ob) => {
    try {
      if (ob.kind === "initial") return diagnoseInitial(spec, ob);
      if (ob.kind === "preserve" && ob.event) return diagnosePreserve(spec, ob, ob.event);
      if (ob.kind === "disjoint" && ob.event && ob.transitions) return diagnoseDisjoint(spec, ob, ob.event, ob.transitions);
    } catch (e) {
      return { obligation: ob.id, kind: ob.kind, event: ob.event, verdict: "unknown", exhaustive: false, lines: [`no diagnosis: ${(e as Error).message}`] };
    }
    return { obligation: ob.id, kind: ob.kind, event: ob.event, verdict: "unknown", exhaustive: false, lines: ["no diagnosis for this obligation"] };
  });
}

// ---------- timing ----------

export interface Timed {
  name: string;
  ms: number;
  ok?: boolean;
}

export interface ProofTiming {
  totalMs: number;
  modules: Timed[];
  theorems?: Timed[];
}

function toMs(n: string, unit: string): number {
  const v = Number(n);
  return unit === "ms" ? v : unit === "min" ? v * 60_000 : v * 1000;
}

// Lake prints one line per built module with its time, e.g. "✔ [4/10] Built Gatekeeper.Counter.Proofs (1.6s)",
// and "✖ [4/10] Building Gatekeeper.Counter.Proofs (2.1s)" for a module that failed.
export function parseLakeTimings(output: string): Timed[] {
  const out: Timed[] = [];
  for (const m of output.matchAll(/^\s*(\S+)\s+\[\d+\/\d+\]\s+(?:Built|Building|Compiled|Compiling)\s+(\S+)(?:\s+\S+)?\s+\((\d+(?:\.\d+)?)(ms|s|min)\)\s*$/gm)) {
    out.push({ name: m[2], ms: toMs(m[3], m[4]), ok: !m[1].includes("✖") });
  }
  return out;
}

// Lean's profiler (-Dtrace.profiler=true) prints "[Elab.async] [0.404455] ✅️ elaborating proof of <ns>.<name>"
// per theorem, with ❌️ for one that failed. Times are in seconds.
export function parseProfilerTimings(output: string): Timed[] {
  const out = new Map<string, Timed>();
  for (const m of output.matchAll(/\[(\d+(?:\.\d+)?)\]\s+(\S+)\s+elaborating proof of (\S+)/g)) {
    const name = m[3].split(".").pop()!;
    const prev = out.get(name);
    const ms = Number(m[1]) * 1000;
    out.set(name, { name, ms: (prev?.ms ?? 0) + ms, ok: (prev?.ok ?? true) && !m[2].includes("❌") });
  }
  return [...out.values()];
}

export function formatMs(ms: number): string {
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms)}ms`;
}
