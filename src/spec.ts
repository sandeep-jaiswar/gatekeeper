// Spec loader and validator (spec format 1). See docs/plan/09-generic-gate.md.
import { readFileSync } from "node:fs";
import { parse as parseYaml } from "yaml";
import { Expr, ExprError, TypeEnv, Value, ediv, parseExpr, typecheck, literalsIn } from "./expr.js";
import { SpecError } from "./errors.js";
import { findPriorityConflict } from "./domain.js";

export { SpecError } from "./errors.js";

export type ScalarType =
  | { kind: "int"; min: bigint; max: bigint }
  | { kind: "bool" }
  | { kind: "enum"; of: string; members: string[] };

export interface EnumDef {
  name: string;
  members: string[];
}

export interface Field {
  name: string;
  slot: number;
  type: ScalarType;
  initial: Value;
}

export interface Param {
  name: string;
  type: ScalarType;
}

export interface EventDef {
  name: string;
  index: number;
  params: Param[];
}

export interface SetItem {
  field: string;
  src: string;
  expr: Expr;
}

// Traceability metadata (optional on transitions and invariants). It documents which requirements a rule
// implements; it never changes behaviour, so it is excluded from the IR abiVersion (src/ir.ts).
export interface TraceMeta {
  id?: string;
  requirements: string[];
  description?: string;
}

export interface Transition extends TraceMeta {
  index: number;
  event: string;
  priority: number;
  when: { src: string; expr: Expr };
  set: SetItem[];
}

export interface Invariant extends TraceMeta {
  name: string;
  src: string;
  expr: Expr;
}

// Traceability id (`INV-ORDER-01`, `TR.submit`) and requirement reference (`REQ-123`, `JIRA:PAY-42`) shapes.
export const TRACE_ID = /^[A-Za-z][A-Za-z0-9_.:-]{0,63}$/;
export const REQUIREMENT_REF = /^[A-Za-z0-9][A-Za-z0-9_.:/#-]{0,127}$/;
const META_KEYS = ["id", "requirements", "description"];

export interface Spec {
  name: string;
  file: string;
  description?: string;
  enums: EnumDef[];
  fields: Field[];
  events: EventDef[];
  transitions: Transition[];
  invariants: Invariant[];
  bounds: { depth: number; maxTraces: number };
  // Non-fatal facts found while validating (for example a sampled disjointness check).
  notes: string[];
}

export function typeName(t: ScalarType): string {
  return t.kind === "int" ? "int" : t.kind === "bool" ? "bool" : t.of;
}

export function specEnum(spec: Spec, name: string): EnumDef {
  const e = spec.enums.find((x) => x.name === name);
  if (!e) throw new Error(`unknown enum ${name}`);
  return e;
}

const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SPEC_NAME = /^[A-Za-z][A-Za-z0-9_-]*$/;
const RESERVED = new Set(["int", "bool", "enum", "true", "false", "in"]);
const INT64_MIN = -(2n ** 63n);
const INT64_MAX = 2n ** 63n - 1n;
const TOP_KEYS = ["spec", "name", "description", "enums", "fields", "events", "transitions", "invariants", "bounds"];

export function loadSpec(file: string): Spec {
  let raw: unknown;
  try {
    raw = parseYaml(readFileSync(file, "utf8"));
  } catch (e) {
    throw new SpecError(file, "schema", `not valid YAML: ${(e as Error).message}`);
  }
  return specFromDocument(file, raw);
}

// Validates an already-parsed document. `file` is used in messages only.
export function specFromDocument(file: string, raw: unknown): Spec {
  const fail = (rule: string, msg: string): never => {
    throw new SpecError(file, rule, msg);
  };
  const obj = (v: unknown, where: string): Record<string, unknown> => {
    if (v === null || typeof v !== "object" || Array.isArray(v)) fail("schema", `${where} must be a mapping`);
    return v as Record<string, unknown>;
  };
  const keys = (o: Record<string, unknown>, allowed: string[], where: string): void => {
    for (const k of Object.keys(o)) {
      if (!allowed.includes(k)) fail("schema", `${where} has unknown key "${k}"`);
    }
  };
  const ident = (s: string, where: string): void => {
    if (!IDENT.test(s) || RESERVED.has(s)) fail("identifier", `${where}: "${s}" is not a valid identifier`);
  };
  // Optional traceability keys shared by transitions and invariants. Ids share one namespace.
  const traceIds = new Map<string, string>();
  const traceMeta = (o: Record<string, unknown>, where: string): TraceMeta => {
    const meta: TraceMeta = { requirements: [] };
    if (o.id !== undefined) {
      if (typeof o.id !== "string" || !TRACE_ID.test(o.id)) {
        fail("trace-id", `${where}: id ${JSON.stringify(o.id)} must match ${TRACE_ID.source}`);
      }
      const prev = traceIds.get(o.id as string);
      if (prev !== undefined) fail("trace-id", `${where}: id ${o.id} is already used by ${prev}`);
      traceIds.set(o.id as string, where);
      meta.id = o.id as string;
    }
    if (o.requirements !== undefined) {
      if (!Array.isArray(o.requirements)) fail("trace-id", `${where}: requirements must be a list`);
      for (const r of o.requirements as unknown[]) {
        if (typeof r !== "string" || !REQUIREMENT_REF.test(r)) {
          fail("trace-id", `${where}: requirement ${JSON.stringify(r)} must match ${REQUIREMENT_REF.source}`);
        }
        if (meta.requirements.includes(r as string)) fail("trace-id", `${where}: requirement ${r} is listed twice`);
        meta.requirements.push(r as string);
      }
    }
    if (o.description !== undefined) {
      if (typeof o.description !== "string") fail("schema", `${where}: description must be a string`);
      meta.description = o.description as string;
    }
    return meta;
  };
  const intLit = (v: unknown, where: string): bigint => {
    if (typeof v === "number" && Number.isSafeInteger(v)) return BigInt(v);
    if (typeof v === "string" && /^-?\d+$/.test(v)) return BigInt(v);
    return fail("schema", `${where} must be an integer, found ${JSON.stringify(v)}`);
  };

  const doc = obj(raw, "document");
  if (doc.spec !== 1) {
    fail("spec-version", `spec must be 1, found ${JSON.stringify(doc.spec)}`);
  }
  keys(doc, TOP_KEYS, "spec");
  if (typeof doc.name !== "string" || !SPEC_NAME.test(doc.name)) {
    fail("identifier", `name must match ${SPEC_NAME.source}`);
  }
  const name = doc.name as string;
  const description = doc.description === undefined ? undefined : String(doc.description);

  // Global namespace: enum names, enum members, fields and events must all be distinct.
  const claimed = new Map<string, string>();
  const claim = (n: string, kind: string): void => {
    const prev = claimed.get(n);
    if (prev !== undefined) fail("name-collision", `${kind} "${n}" clashes with ${prev}`);
    claimed.set(n, kind);
  };

  // Enums
  const enums: EnumDef[] = [];
  const enumByName = new Map<string, EnumDef>();
  const memberOwner = new Map<string, string>();
  for (const [en, members] of Object.entries(doc.enums === undefined ? {} : obj(doc.enums, "enums"))) {
    ident(en, `enum ${en}`);
    claim(en, `enum ${en}`);
    if (!Array.isArray(members) || members.length === 0) fail("schema", `enum ${en} needs a non-empty member list`);
    const list: string[] = [];
    for (const m of members as unknown[]) {
      if (typeof m !== "string") fail("schema", `enum ${en} has a non-string member`);
      ident(m as string, `member of enum ${en}`);
      claim(m as string, `member ${m} of enum ${en}`);
      memberOwner.set(m as string, en);
      list.push(m as string);
    }
    const def = { name: en, members: list };
    enums.push(def);
    enumByName.set(en, def);
  }

  // Scalar types: fields carry an initial value, event parameters do not.
  const scalar = (
    d: Record<string, unknown>,
    where: string,
    withInitial: boolean,
  ): { type: ScalarType; initial: Value | undefined } => {
    const allowed = (extra: string[]): string[] => ["type", ...extra, ...(withInitial ? ["initial"] : [])];
    if (d.type === "int") {
      keys(d, allowed(["min", "max"]), where);
      if (d.min === undefined || d.max === undefined) fail("schema", `${where} needs min and max`);
      const min = intLit(d.min, `${where}.min`);
      const max = intLit(d.max, `${where}.max`);
      if (min > max) fail("type-int-range", `${where}: min ${min} exceeds max ${max}`);
      if (min < INT64_MIN || max > INT64_MAX) fail("type-int-range", `${where}: bounds must fit in 64 bits`);
      let initial: bigint | undefined;
      if (withInitial) {
        if (d.initial === undefined) fail("schema", `${where} needs an initial value`);
        initial = intLit(d.initial, `${where}.initial`);
        if (initial < min || initial > max) {
          fail("type-int-range", `${where}: initial ${initial} is outside [${min}, ${max}]`);
        }
      }
      return { type: { kind: "int", min, max }, initial };
    }
    if (d.type === "bool") {
      keys(d, allowed([]), where);
      let initial: boolean | undefined;
      if (withInitial) {
        if (typeof d.initial !== "boolean") fail("schema", `${where}.initial must be true or false`);
        initial = d.initial as boolean;
      }
      return { type: { kind: "bool" }, initial };
    }
    if (d.type === "enum") {
      keys(d, allowed(["of"]), where);
      const of = typeof d.of === "string" ? d.of : "";
      const def = enumByName.get(of);
      if (!def) fail("no-unknown-names", `${where} uses unknown enum "${String(d.of)}"`);
      let initial: string | undefined;
      if (withInitial) {
        if (typeof d.initial !== "string" || !def!.members.includes(d.initial)) {
          fail("type-int-range", `${where}: initial ${String(d.initial)} is not a member of ${of}`);
        }
        initial = d.initial as string;
      }
      return { type: { kind: "enum", of, members: def!.members }, initial };
    }
    return fail("schema", `${where}: type must be int, bool or enum`);
  };

  // Fields, in declaration order = state slot order
  const fields: Field[] = [];
  for (const [fname, def] of Object.entries(doc.fields === undefined ? {} : obj(doc.fields, "fields"))) {
    ident(fname, `field ${fname}`);
    claim(fname, `field ${fname}`);
    const d = obj(def, `field ${fname}`);
    const { type, initial } = scalar(d, `field ${fname}`, true);
    fields.push({ name: fname, slot: fields.length, type, initial: initial as Value });
  }
  const fieldByName = new Map(fields.map((f) => [f.name, f]));

  // Events, in declaration order = event index
  const events: EventDef[] = [];
  for (const [ename, pdefs] of Object.entries(doc.events === undefined ? {} : obj(doc.events, "events"))) {
    ident(ename, `event ${ename}`);
    claim(ename, `event ${ename}`);
    const params: Param[] = [];
    const pmap = pdefs === null || pdefs === undefined ? {} : obj(pdefs, `event ${ename}`);
    for (const [pname, pdef] of Object.entries(pmap)) {
      ident(pname, `parameter ${ename}.${pname}`);
      if (fieldByName.has(pname) || memberOwner.has(pname) || enumByName.has(pname)) {
        fail("name-collision", `parameter ${ename}.${pname} clashes with a field, enum or member name`);
      }
      const { type } = scalar(obj(pdef, `parameter ${ename}.${pname}`), `parameter ${ename}.${pname}`, false);
      params.push({ name: pname, type });
    }
    events.push({ name: ename, index: events.length, params });
  }
  const eventByName = new Map(events.map((e) => [e.name, e]));

  // Typing environment: fields always, plus the parameters of the event in scope.
  const envFor = (ev?: EventDef): TypeEnv => ({
    ref(n) {
      const f = fieldByName.get(n);
      if (f) return { scope: "field", type: typeName(f.type) };
      const p = ev?.params.find((x) => x.name === n);
      if (p) return { scope: "param", type: typeName(p.type) };
      return undefined;
    },
    enumOf: (m) => memberOwner.get(m),
  });

  const compile = (src: string, env: TypeEnv, where: string): Expr => {
    try {
      return typecheck(parseExpr(src), env);
    } catch (e) {
      if (e instanceof ExprError) fail(e.rule, `${where}: ${e.message}`);
      throw e;
    }
  };

  // Interval of an integer expression, or undefined when it cannot be computed.
  const range = (ev?: EventDef) => (n: string): [bigint, bigint] | undefined => {
    const f = fieldByName.get(n);
    if (f && f.type.kind === "int") return [f.type.min, f.type.max];
    const p = ev?.params.find((x) => x.name === n);
    if (p && p.type.kind === "int") return [p.type.min, p.type.max];
    return undefined;
  };
  const intervalOf = (e: Expr, r: (n: string) => [bigint, bigint] | undefined): [bigint, bigint] | undefined => {
    switch (e.k) {
      case "int":
        return [e.v, e.v];
      case "ref":
        return r(e.name);
      case "un": {
        const x = intervalOf(e.e, r);
        return x && [-x[1], -x[0]];
      }
      case "cond": {
        const a = intervalOf(e.a, r);
        const b = intervalOf(e.b, r);
        return a && b && [a[0] < b[0] ? a[0] : b[0], a[1] > b[1] ? a[1] : b[1]];
      }
      case "bin": {
        if (!["+", "-", "*", "/"].includes(e.op)) return undefined;
        const l = intervalOf(e.l, r);
        if (!l) return undefined;
        if (e.op === "/") {
          // Only a positive constant divisor gives a monotone map, so only it is analysed.
          if (e.r.k !== "int" || e.r.v <= 0n) return undefined;
          return [ediv(l[0], e.r.v), ediv(l[1], e.r.v)];
        }
        const rr = intervalOf(e.r, r);
        if (!rr) return undefined;
        if (e.op === "+") return [l[0] + rr[0], l[1] + rr[1]];
        if (e.op === "-") return [l[0] - rr[1], l[1] - rr[0]];
        const ps = [l[0] * rr[0], l[0] * rr[1], l[1] * rr[0], l[1] * rr[1]];
        return [ps.reduce((a, b) => (a < b ? a : b)), ps.reduce((a, b) => (a > b ? a : b))];
      }
      default:
        return undefined;
    }
  };

  // Transitions
  const rawTransitions = doc.transitions === undefined ? [] : doc.transitions;
  if (!Array.isArray(rawTransitions)) fail("schema", "transitions must be a list");
  const transitions: Transition[] = [];
  (rawTransitions as unknown[]).forEach((item, index) => {
    const where = `transition ${index}`;
    const tr = obj(item, where);
    keys(tr, ["on", "when", "set", "priority", ...META_KEYS], where);
    const meta = traceMeta(tr, where);
    const on = typeof tr.on === "string" ? tr.on : String(tr.on);
    const ev = eventByName.get(on);
    if (!ev) fail("no-unknown-names", `${where} uses undeclared event "${on}"`);
    if (tr.when === undefined) fail("schema", `${where} needs a when clause`);
    const priority: number = tr.priority === undefined ? 0 : (tr.priority as number);
    if (typeof priority !== "number" || !Number.isSafeInteger(priority)) {
      fail("schema", `${where}: priority must be an integer`);
    }
    const whenSrc = String(tr.when);
    const when = compile(whenSrc, envFor(ev), `${where} when`);
    if (when.type !== "bool") fail("when-bool", `${where}: when must be bool, found ${when.type}`);
    const set: SetItem[] = [];
    for (const [target, rhs] of Object.entries(tr.set === undefined ? {} : obj(tr.set, `${where} set`))) {
      const f = fieldByName.get(target);
      if (!f) fail("set-types", `${where} assigns "${target}", which is not a state field`);
      const src = String(rhs);
      const expr = compile(src, envFor(ev), `${where} set ${target}`);
      if (expr.type !== typeName(f!.type)) {
        fail("set-types", `${where}: ${target} has type ${typeName(f!.type)}, right-hand side has type ${expr.type}`);
      }
      if (f!.type.kind === "int") {
        // Fits only when the interval is computable; an interval entirely outside the bounds is a
        // definite violation. Partial overlap is left to the bounded checker and to Lean.
        const iv = intervalOf(expr, range(ev));
        if (iv && (iv[1] < f!.type.min || iv[0] > f!.type.max)) {
          fail(
            "set-types",
            `${where}: ${target} is always outside [${f!.type.min}, ${f!.type.max}] (computed range [${iv[0]}, ${iv[1]}])`,
          );
        }
      }
      set.push({ field: target, src, expr });
    }
    transitions.push({ index, event: on, priority, when: { src: whenSrc, expr: when }, set, ...meta });
  });

  // Invariants: state only, no event parameters
  const invariants: Invariant[] = [];
  const invariantNames = new Set<string>();
  const rawInvariants = doc.invariants === undefined ? [] : doc.invariants;
  if (!Array.isArray(rawInvariants)) fail("schema", "invariants must be a list");
  for (const item of rawInvariants as unknown[]) {
    const inv = obj(item, "invariant");
    keys(inv, ["name", "expr", ...META_KEYS], "invariant");
    if (typeof inv.name !== "string") fail("schema", "invariant needs a name");
    const iname = inv.name as string;
    ident(iname, `invariant ${iname}`);
    if (invariantNames.has(iname)) fail("name-collision", `invariant ${iname} is declared twice`);
    invariantNames.add(iname);
    const meta = traceMeta(inv, `invariant ${iname}`);
    const src = String(inv.expr);
    const expr = compile(src, envFor(), `invariant ${iname}`);
    if (expr.type !== "bool") fail("when-bool", `invariant ${iname} must be bool, found ${expr.type}`);
    invariants.push({ name: iname, src, expr, ...meta });
  }

  // Bounds: checker limits only
  const bd = doc.bounds === undefined ? {} : obj(doc.bounds, "bounds");
  keys(bd, ["depth", "maxTraces"], "bounds");
  const depth: number = bd.depth === undefined ? 6 : (bd.depth as number);
  const maxTraces: number = bd.maxTraces === undefined ? 10000 : (bd.maxTraces as number);
  if (typeof depth !== "number" || !Number.isSafeInteger(depth) || depth < 0) fail("schema", "bounds.depth must be an integer >= 0");
  if (typeof maxTraces !== "number" || !Number.isSafeInteger(maxTraces) || maxTraces < 1) {
    fail("schema", "bounds.maxTraces must be an integer >= 1");
  }

  const spec: Spec = {
    name,
    file,
    description,
    enums,
    fields,
    events,
    transitions,
    invariants,
    bounds: { depth, maxTraces },
    notes: [],
  };

  // priority-disjoint: equal-priority transitions for one event must have mutually exclusive `when`.
  const literals = [
    ...transitions.flatMap((t) => [t.when.expr, ...t.set.map((s) => s.expr)]),
    ...invariants.map((i) => i.expr),
  ].flatMap((e) => literalsIn(e));
  for (const ev of events) {
    const own = transitions.filter((t) => t.event === ev.name);
    for (let i = 0; i < own.length; i++) {
      for (let j = i + 1; j < own.length; j++) {
        const a = own[i];
        const b = own[j];
        if (a.priority !== b.priority) continue;
        const res = findPriorityConflict(fields, ev, a, b, literals);
        if (res.witness) {
          const w = Object.entries(res.witness)
            .map(([k, v]) => `${k}=${String(v)}`)
            .join(", ");
          fail(
            "priority-disjoint",
            `${ev.name}: transitions ${a.index} and ${b.index} both enabled at priority ${a.priority} with ${w}`,
          );
        }
        if (!res.exhaustive) {
          spec.notes.push(
            `priority-disjoint ${ev.name} transitions ${a.index}/${b.index}: sampled ${res.sampled} of ${res.total} combinations; Lean proves it`,
          );
        }
      }
    }
  }
  return spec;
}
