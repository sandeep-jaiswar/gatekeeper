// Coverage beyond transitions (docs/wiki/Reading-Results.md#coverage-measures).
//
// A coverage *target* is one thing a test suite should have shown. Targets come in kinds:
//   guards      every `when` decided true and false; with two or more conditions, every condition seen true
//               and false; every integer comparison seen at its edge, on both sides, while it decides the guard
//               (for `x < 10`: x == 9 and x == 10);
//   mcdc        with two or more conditions: every condition seen deciding the guard on its own, once toward
//               true and once toward false (flipping that condition alone would flip the guard);
//   rejections  every event seen rejected because no transition was enabled;
//   invariants  with two or more conditions: every condition seen holding the invariant up on its own (for
//               `status != FILLED || filledQty == orderQty`, a FILLED order); every integer comparison seen at
//               its edge on the side that keeps the invariant true (for `a <= b`, a == b);
//   values      every enum member and both bools reached by each field, and every int field's min and max.
//
// Targets are observed on steps (pre-state, event, parameters) and on reached states. A step counts only when
// the system agreed with the model on it. Targets that a bounded exploration from the initial state cannot hit
// (the same bounds and parameter plan as `check`) are reported as unreachable and left out of the percentage.
import { evaluate, Expr, Value } from "./expr.js";
import { SpecError } from "./errors.js";
import { inRange, initialState, Params, State, step, StepResult } from "./interpreter.js";
import { eventPlans, stateKey } from "./check.js";
import type { Spec } from "./spec.js";
import type { TraceStep } from "./traces.js";

export const COVERAGE_KINDS = ["guards", "mcdc", "rejections", "invariants", "values"] as const;
export type CoverageKind = (typeof COVERAGE_KINDS)[number];

export interface Target {
  id: number;
  kind: CoverageKind;
  text: string;
}

// ---- expressions -----------------------------------------------------------------------------------

const PREC: Record<string, number> = { "||": 1, "&&": 2, "==": 3, "!=": 3, "<": 4, "<=": 4, ">": 4, ">=": 4, "+": 6, "-": 6, "*": 7, "/": 7 };

// Source-like text of a typed expression, with the parentheses precedence needs.
export function exprText(e: Expr, outer = 0): string {
  const wrap = (s: string, p: number) => (p < outer ? `(${s})` : s);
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
      return `${e.op}${exprText(e.e, 9)}`;
    case "bin": {
      const p = PREC[e.op];
      return wrap(`${exprText(e.l, p)} ${e.op} ${exprText(e.r, p + 1)}`, p);
    }
    case "in":
      return wrap(`${exprText(e.e, 6)} in [${e.items.map((x) => exprText(x)).join(", ")}]`, 5);
    case "cond":
      return wrap(`${exprText(e.c, 1)} ? ${exprText(e.a)} : ${exprText(e.b)}`, 0);
  }
}

// The boolean skeleton of a condition: `&&`, `||` and `!` over atoms (every other boolean expression).
type Tree = { k: "atom"; i: number } | { k: "not"; e: Tree } | { k: "and" | "or"; l: Tree; r: Tree };

interface Atom {
  expr: Expr;
  text: string;
  // Parity of `!` above the atom: true when the atom must be true for the whole to be true on its own.
  positive: boolean;
}

function decompose(e: Expr): { tree: Tree; atoms: Atom[] } {
  const atoms: Atom[] = [];
  const walk = (x: Expr, positive: boolean): Tree => {
    if (x.k === "un" && x.op === "!") return { k: "not", e: walk(x.e, !positive) };
    if (x.k === "bin" && (x.op === "&&" || x.op === "||")) {
      return { k: x.op === "&&" ? "and" : "or", l: walk(x.l, positive), r: walk(x.r, positive) };
    }
    atoms.push({ expr: x, text: exprText(x), positive });
    return { k: "atom", i: atoms.length - 1 };
  };
  return { tree: walk(e, true), atoms };
}

function evalTree(t: Tree, v: boolean[]): boolean {
  switch (t.k) {
    case "atom":
      return v[t.i];
    case "not":
      return !evalTree(t.e, v);
    case "and":
      return evalTree(t.l, v) && evalTree(t.r, v);
    case "or":
      return evalTree(t.l, v) || evalTree(t.r, v);
  }
}

// Whether flipping atom i alone flips the whole condition.
function decides(t: Tree, v: boolean[], i: number): boolean {
  const flipped = [...v];
  flipped[i] = !flipped[i];
  return evalTree(t, flipped) !== evalTree(t, v);
}

// Integer comparisons have edges: the value closest to the boundary on the true side and on the false side.
// `undefined` when that side has no edge distinct from plain true or false (`x == y` true is just true).
type Edge = (d: bigint) => boolean; // d = left - right
const EDGES: Record<string, { t?: Edge; f?: Edge; tText?: string; fText?: string }> = {
  "<": { t: (d) => d === -1n, f: (d) => d === 0n, tText: "L == R - 1", fText: "L == R" },
  "<=": { t: (d) => d === 0n, f: (d) => d === 1n, tText: "L == R", fText: "L == R + 1" },
  ">": { t: (d) => d === 1n, f: (d) => d === 0n, tText: "L == R + 1", fText: "L == R" },
  ">=": { t: (d) => d === 0n, f: (d) => d === -1n, tText: "L == R", fText: "L == R - 1" },
  "==": { f: (d) => d === 1n || d === -1n, fText: "L and R differ by 1" },
  "!=": { t: (d) => d === 1n || d === -1n, tText: "L and R differ by 1" },
};

function intComparison(e: Expr): { op: string; l: Expr; r: Expr } | undefined {
  if (e.k !== "bin" || !(e.op in EDGES) || e.l.type !== "int") return undefined;
  return { op: e.op, l: e.l, r: e.r };
}

function edgeText(cmp: { op: string; l: Expr; r: Expr }, side: "t" | "f"): string {
  const t = (side === "t" ? EDGES[cmp.op].tText : EDGES[cmp.op].fText)!;
  return t.replace(/\b[LR]\b/g, (x) => exprText(x === "L" ? cmp.l : cmp.r, 6));
}

// ---- the tracker -------------------------------------------------------------------------------------

interface GuardModel {
  transition: number;
  tree: Tree;
  atoms: Atom[];
  decision: [number, number]; // targets: false, true
  conditions: [number, number][]; // per atom: false, true (only with two or more atoms)
  mcdc: [number, number][]; // per atom: decides toward false, toward true (only with two or more atoms)
  edges: { atom: number; side: "t" | "f"; target: number }[];
}

interface InvariantModel {
  tree: Tree;
  atoms: Atom[];
  holding: number[]; // per atom (only with two or more atoms), -1 when absent
  edges: { atom: number; side: "t" | "f"; target: number }[];
}

export class CoverageTracker {
  readonly targets: Target[] = [];
  readonly hit = new Set<number>();
  private guards = new Map<string, GuardModel[]>();
  private rejected = new Map<string, number>();
  private invariants: InvariantModel[] = [];
  private values: { field: string; value: Value; target: number }[] = [];

  constructor(private spec: Spec) {
    const add = (kind: CoverageKind, text: string): number => {
      this.targets.push({ id: this.targets.length, kind, text });
      return this.targets.length - 1;
    };
    for (const t of spec.transitions) {
      const { tree, atoms } = decompose(t.when.expr);
      const name = `${t.index}:${t.event}`;
      const many = atoms.length > 1;
      const g: GuardModel = {
        transition: t.index,
        tree,
        atoms,
        decision: [add("guards", `${name} guard false`), add("guards", `${name} guard true`)],
        conditions: many ? atoms.map((a) => [add("guards", `${name} "${a.text}" false`), add("guards", `${name} "${a.text}" true`)]) : [],
        mcdc: many ? atoms.map((a) => [add("mcdc", `${name} "${a.text}" decides the guard false`), add("mcdc", `${name} "${a.text}" decides the guard true`)]) : [],
        edges: [],
      };
      atoms.forEach((a, i) => {
        const cmp = intComparison(a.expr);
        if (!cmp) return;
        for (const side of ["t", "f"] as const) {
          if (!EDGES[cmp.op][side]) continue;
          g.edges.push({ atom: i, side, target: add("guards", `${name} "${a.text}" just ${side === "t" ? "true" : "false"} (${edgeText(cmp, side)})`) });
        }
      });
      if (!this.guards.has(t.event)) this.guards.set(t.event, []);
      this.guards.get(t.event)!.push(g);
    }
    for (const ev of spec.events) this.rejected.set(ev.name, add("rejections", `${ev.name} rejected (no transition enabled)`));
    for (const inv of spec.invariants) {
      const { tree, atoms } = decompose(inv.expr);
      const many = atoms.length > 1;
      const m: InvariantModel = {
        tree,
        atoms,
        holding: atoms.map((a) => (many ? add("invariants", `${inv.name}: "${a.text}" alone holds it`) : -1)),
        edges: [],
      };
      atoms.forEach((a, i) => {
        const cmp = intComparison(a.expr);
        const side = a.positive ? "t" : "f";
        if (!cmp || !EDGES[cmp.op][side]) return;
        m.edges.push({ atom: i, side, target: add("invariants", `${inv.name}: "${a.text}" at its edge (${edgeText(cmp, side)})`) });
      });
      this.invariants.push(m);
    }
    for (const f of spec.fields) {
      const t = f.type;
      const vals: [Value, string][] =
        t.kind === "bool" ? [[false, "false"], [true, "true"]]
          : t.kind === "enum" ? t.members.map((m) => [m, m])
          : t.min === t.max ? [[t.min, `${t.min} (min and max)`]]
          : [[t.min, `${t.min} (min)`], [t.max, `${t.max} (max)`]];
      for (const [value, text] of vals) this.values.push({ field: f.name, value, target: add("values", `${f.name} = ${text}`) });
    }
  }

  private mark(id: number, fresh: number[]): void {
    if (this.hit.has(id)) return;
    this.hit.add(id);
    fresh.push(id);
  }

  // A step the system agreed with the model on, taken from `pre`. Returns the targets it hit for the first time.
  observeStep(pre: State, event: string, params: Params): number[] {
    const fresh: number[] = [];
    const ev = this.spec.events.find((e) => e.name === event);
    if (!ev || ev.params.some((p) => !inRange(p.type, params[p.name]))) return fresh;
    const env: Record<string, Value> = { ...pre, ...params };
    let enabled = false;
    for (const g of this.guards.get(event) ?? []) {
      const v = g.atoms.map((a) => evaluate(a.expr, env) as boolean);
      const d = evalTree(g.tree, v);
      enabled ||= d;
      this.mark(g.decision[d ? 1 : 0], fresh);
      g.conditions.forEach((c, i) => this.mark(c[v[i] ? 1 : 0], fresh));
      g.mcdc.forEach((c, i) => {
        if (decides(g.tree, v, i)) this.mark(c[d ? 1 : 0], fresh);
      });
      for (const e of g.edges) {
        if (this.hit.has(e.target) || (g.atoms.length > 1 && !decides(g.tree, v, e.atom))) continue;
        const cmp = intComparison(g.atoms[e.atom].expr)!;
        if (EDGES[cmp.op][e.side]!((evaluate(cmp.l, env) as bigint) - (evaluate(cmp.r, env) as bigint))) this.mark(e.target, fresh);
      }
    }
    if (!enabled) this.mark(this.rejected.get(event)!, fresh);
    return fresh;
  }

  // A state the system was in (initial, or after a step it agreed with the model on).
  observeState(s: State): number[] {
    const fresh: number[] = [];
    for (const m of this.invariants) {
      const v = m.atoms.map((a) => evaluate(a.expr, s) as boolean);
      if (!evalTree(m.tree, v)) continue;
      m.holding.forEach((id, i) => {
        if (id >= 0 && decides(m.tree, v, i)) this.mark(id, fresh);
      });
      for (const e of m.edges) {
        if (this.hit.has(e.target) || (m.atoms.length > 1 && !decides(m.tree, v, e.atom))) continue;
        const cmp = intComparison(m.atoms[e.atom].expr)!;
        if (EDGES[cmp.op][e.side]!((evaluate(cmp.l, s) as bigint) - (evaluate(cmp.r, s) as bigint))) this.mark(e.target, fresh);
      }
    }
    for (const x of this.values) if (s[x.field] === x.value) this.mark(x.target, fresh);
    return fresh;
  }

  // Observes `init`, then the first `upTo` steps of an expected step list (the steps the system matched).
  observeTrace(init: State, steps: TraceStep[], upTo = steps.length): void {
    let state = init;
    this.observeState(state);
    for (let i = 0; i < Math.min(upTo, steps.length); i++) {
      this.observeStep(state, steps[i].event, steps[i].params);
      state = steps[i].expect.state;
      this.observeState(state);
    }
  }
}

// ---- reachability ----------------------------------------------------------------------------------

export interface Exploration {
  // Targets the bounded exploration hit, with a shortest step list from the initial state that hits each.
  paths: Map<number, TraceStep[]>;
  statesExplored: number;
}

// Breadth-first from the initial state within bounds.depth and bounds.maxTraces states, trying every event
// with the parameter plan `check` uses, rejected steps included.
export function exploreTargets(spec: Spec): Exploration {
  const tracker = new CoverageTracker(spec);
  const init = initialState(spec);
  const plans = eventPlans(spec);
  const paths = new Map<number, TraceStep[]>();
  const record = (ids: number[], steps: TraceStep[]) => ids.forEach((id) => paths.set(id, steps));
  record(tracker.observeState(init), []);
  const seen = new Set<string>([stateKey(spec, init)]);
  let frontier: { state: State; steps: TraceStep[] }[] = [{ state: init, steps: [] }];
  const all = tracker.targets.length;
  for (let d = 0; d < spec.bounds.depth && frontier.length > 0 && paths.size < all; d++) {
    const next: typeof frontier = [];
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
          const steps = [...node.steps, { event: ev.name, params, expect: { applied: r.applied, state: r.next } }];
          record(tracker.observeStep(node.state, ev.name, params), steps);
          if (!r.applied) continue;
          record(tracker.observeState(r.next), steps);
          const k = stateKey(spec, r.next);
          if (seen.has(k) || seen.size >= spec.bounds.maxTraces) continue;
          seen.add(k);
          next.push({ state: r.next, steps });
        }
      }
    }
    frontier = next;
  }
  return { paths, statesExplored: seen.size };
}

// ---- results ---------------------------------------------------------------------------------------

export interface Metric {
  kind: CoverageKind;
  total: number; // reachable targets
  covered: number;
  coverage: number;
  min: number;
  ok: boolean;
  uncovered: string[];
  unreachable: string[];
}

export type CoverageMins = Partial<Record<CoverageKind, number>>;

// Per-kind results. A covered target always counts as reachable, even if the exploration (sampled) missed it.
export function coverageMetrics(tracker: CoverageTracker, reachable: Set<number>, mins: CoverageMins): Metric[] {
  return COVERAGE_KINDS.map((kind) => {
    const ts = tracker.targets.filter((t) => t.kind === kind);
    const live = ts.filter((t) => reachable.has(t.id) || tracker.hit.has(t.id));
    const covered = live.filter((t) => tracker.hit.has(t.id)).length;
    const coverage = live.length === 0 ? 1 : covered / live.length;
    const min = mins[kind] ?? 0;
    return {
      kind,
      total: live.length,
      covered,
      coverage,
      min,
      ok: coverage + 1e-12 >= min,
      uncovered: live.filter((t) => !tracker.hit.has(t.id)).map((t) => t.text),
      unreachable: ts.filter((t) => !reachable.has(t.id) && !tracker.hit.has(t.id)).map((t) => t.text),
    };
  });
}

// One console line per kind; long lists are cut (the JSON report has them all).
export function metricLines(metrics: Metric[], limit = 8): string[] {
  return metrics.map((m) => {
    const list = m.uncovered.length > limit ? `${m.uncovered.slice(0, limit).join("; ")}; and ${m.uncovered.length - limit} more` : m.uncovered.join("; ");
    const req = m.min > 0 ? `, required ${(m.min * 100).toFixed(1)}%${m.ok ? "" : " BELOW"}` : "";
    const unr = m.unreachable.length ? ` [${m.unreachable.length} unreachable within bounds, not counted]` : "";
    return `${m.kind} coverage ${(m.coverage * 100).toFixed(1)}% (${m.covered}/${m.total})${req}${unr}${list ? `; uncovered: ${list}` : ""}`;
  });
}

export function metricsJson(metrics: Metric[]): Record<string, unknown> {
  return Object.fromEntries(
    metrics.map((m) => [
      m.kind,
      { total: m.total, covered: m.covered, coverage: Number(m.coverage.toFixed(6)), min: m.min, ok: m.ok, uncovered: m.uncovered, unreachable: m.unreachable },
    ]),
  );
}

function xmlEscape(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

// One JUnit testcase per kind, named `<kind>-coverage`; it fails when below its minimum. The uncovered and
// unreachable targets are listed in <system-out> either way.
export function metricsJunit(metrics: Metric[], cls: string): string[] {
  return metrics.map((m) => {
    const summary = `${m.kind} coverage ${(m.coverage * 100).toFixed(1)}% (${m.covered}/${m.total}), required ${(m.min * 100).toFixed(1)}%`;
    const out = [summary, ...m.uncovered.map((u) => `uncovered: ${u}`), ...m.unreachable.map((u) => `unreachable within bounds: ${u}`)].join("\n");
    const fail = m.ok ? "" : `<failure message="${xmlEscape(`${summary}; uncovered: ${m.uncovered.join("; ")}`)}"/>`;
    return `    <testcase classname="${cls}" name="${m.kind}-coverage">${fail}<system-out>${xmlEscape(out)}</system-out></testcase>`;
  });
}

// Parses `--min-coverage-<kind> X` flags. Returns an error message for a value outside [0, 1].
export function parseCoverageMins(args: string[]): CoverageMins | string {
  const mins: CoverageMins = {};
  for (const kind of COVERAGE_KINDS) {
    const name = `--min-coverage-${kind}`;
    const i = args.indexOf(name);
    if (i === -1) continue;
    const v = Number(args[i + 1]);
    if (args[i + 1] === undefined || !Number.isFinite(v) || v < 0 || v > 1) return `${name} must be between 0 and 1`;
    mins[kind] = v;
  }
  return mins;
}
