// Spec loader and validator (spec format 1). See docs/plan/09-generic-gate.md.
import { readFileSync } from "node:fs";
import { Document, LineCounter, Node, Pair, isMap, isScalar, isSeq, parseDocument } from "yaml";
import { Expr, ExprError, TypeEnv, Value, ediv, parseExpr, typecheck, literalsIn } from "./expr.js";
import { SpecError, SpecLocation, SpecPath } from "./errors.js";
import { findPriorityConflict } from "./domain.js";

export { SpecError } from "./errors.js";
export type { SpecLocation, SpecPath } from "./errors.js";

// Maps a document path to a source location. `key` asks for the mapping key of the last segment
// rather than its value; `offset` is a 0-based offset inside a scalar value (an expression).
export type SpecLocator = (path: SpecPath, at?: { key?: boolean; offset?: number }) => SpecLocation | undefined;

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
  return parseSpecText(file, readFileSync(file, "utf8"));
}

// Parses and validates spec text. Errors carry the file, line and column of the offending node.
export function parseSpecText(file: string, text: string): Spec {
  const lineCounter = new LineCounter();
  const document = parseDocument(text, { lineCounter });
  const yamlError = document.errors[0];
  if (yamlError) {
    const lp = yamlError.linePos?.[0];
    throw new SpecError(
      file,
      "schema",
      `not valid YAML: ${yamlError.message}`,
      lp ? { line: lp.line, column: lp.col } : undefined,
    );
  }
  return specFromDocument(file, document.toJS(), yamlLocator(document, lineCounter, text));
}

// Finds the YAML node at a document path. Stops at the deepest node that exists, so an error about a
// missing key points at the mapping that lacks it.
export function yamlLocator(document: Document, lineCounter: LineCounter, text: string): SpecLocator {
  const emptyScalar = (n: unknown): boolean => isScalar(n) && n.value === null && !n.source;
  return (path, at = {}) => {
    let node: unknown = document.contents;
    let found: Node | undefined = isMap(node) || isSeq(node) || isScalar(node) ? (node as Node) : undefined;
    let complete = true;
    for (let i = 0; i < path.length; i++) {
      const seg = path[i];
      const last = i === path.length - 1;
      if (isMap(node)) {
        const pair = (node.items as Pair[]).find((p) => String(isScalar(p.key) ? p.key.value : p.key) === String(seg));
        if (!pair) {
          complete = false;
          break;
        }
        node = pair.value;
        // The key, when asked for, or when the value is empty (`Start:` with nothing after it).
        if ((last && at.key) || node === null || emptyScalar(node)) {
          if (isScalar(pair.key)) found = pair.key;
          complete = last;
          break;
        }
      } else if (isSeq(node) && typeof seg === "number" && seg < node.items.length) {
        node = node.items[seg];
      } else {
        complete = false;
        break;
      }
      if (isMap(node) || isSeq(node) || isScalar(node)) found = node as Node;
    }
    const range = found?.range;
    if (!range) return undefined;
    let offset = range[0];
    // A column inside a single-line scalar: the expression's text must sit verbatim in the source.
    if (complete && !at.key && at.offset !== undefined && isScalar(found) && typeof found.value === "string") {
      const q = found.type === "QUOTE_DOUBLE" || found.type === "QUOTE_SINGLE" ? 1 : found.type === "PLAIN" ? 0 : -1;
      const start = range[0] + q;
      if (q >= 0 && text.slice(start, start + found.value.length) === found.value) offset = start + at.offset;
    }
    const lp = lineCounter.linePos(offset);
    return { line: lp.line, column: lp.col };
  };
}

// Validates an already-parsed document. `file` is used in messages only; `locate`, when given, maps
// document paths to source positions so errors can name a line and column.
export function specFromDocument(file: string, raw: unknown, locate?: SpecLocator): Spec {
  const fail = (rule: string, msg: string, path: SpecPath = [], at: { key?: boolean; offset?: number } = {}): never => {
    throw new SpecError(file, rule, msg, locate?.(path, at), path);
  };
  const obj = (v: unknown, where: string, path: SpecPath): Record<string, unknown> => {
    if (v === null || typeof v !== "object" || Array.isArray(v)) fail("schema", `${where} must be a mapping`, path);
    return v as Record<string, unknown>;
  };
  const keys = (o: Record<string, unknown>, allowed: string[], where: string, path: SpecPath): void => {
    for (const k of Object.keys(o)) {
      if (!allowed.includes(k)) fail("schema", `${where} has unknown key "${k}"`, [...path, k], { key: true });
    }
  };
  // A mapping key names the thing by default; pass key=false for a name that is a value.
  const ident = (s: string, where: string, path: SpecPath, key = true): void => {
    if (!IDENT.test(s) || RESERVED.has(s)) fail("identifier", `${where}: "${s}" is not a valid identifier`, path, { key });
  };
  // Optional traceability keys shared by transitions and invariants. Ids share one namespace.
  const traceIds = new Map<string, string>();
  const traceMeta = (o: Record<string, unknown>, where: string, at: SpecPath): TraceMeta => {
    const meta: TraceMeta = { requirements: [] };
    if (o.id !== undefined) {
      if (typeof o.id !== "string" || !TRACE_ID.test(o.id)) {
        fail("trace-id", `${where}: id ${JSON.stringify(o.id)} must match ${TRACE_ID.source}`, at);
      }
      const prev = traceIds.get(o.id as string);
      if (prev !== undefined) fail("trace-id", `${where}: id ${o.id} is already used by ${prev}`, at);
      traceIds.set(o.id as string, where);
      meta.id = o.id as string;
    }
    if (o.requirements !== undefined) {
      if (!Array.isArray(o.requirements)) fail("trace-id", `${where}: requirements must be a list`, at);
      for (const r of o.requirements as unknown[]) {
        if (typeof r !== "string" || !REQUIREMENT_REF.test(r)) {
          fail("trace-id", `${where}: requirement ${JSON.stringify(r)} must match ${REQUIREMENT_REF.source}`, at);
        }
        if (meta.requirements.includes(r as string)) fail("trace-id", `${where}: requirement ${r} is listed twice`, at);
        meta.requirements.push(r as string);
      }
    }
    if (o.description !== undefined) {
      if (typeof o.description !== "string") fail("schema", `${where}: description must be a string`, at);
      meta.description = o.description as string;
    }
    return meta;
  };
  const intLit = (v: unknown, where: string, path: SpecPath): bigint => {
    if (typeof v === "number" && Number.isSafeInteger(v)) return BigInt(v);
    if (typeof v === "string" && /^-?\d+$/.test(v)) return BigInt(v);
    return fail("schema", `${where} must be an integer, found ${JSON.stringify(v)}`, path);
  };

  const doc = obj(raw, "document", []);
  if (doc.spec !== 1) {
    fail("spec-version", `spec must be 1, found ${JSON.stringify(doc.spec)}`, ["spec"]);
  }
  keys(doc, TOP_KEYS, "spec", []);
  if (typeof doc.name !== "string" || !SPEC_NAME.test(doc.name)) {
    fail("identifier", `name must match ${SPEC_NAME.source}`, ["name"]);
  }
  const name = doc.name as string;
  const description = doc.description === undefined ? undefined : String(doc.description);

  // Global namespace: enum names, enum members, fields and events must all be distinct.
  const claimed = new Map<string, string>();
  const claim = (n: string, kind: string, path: SpecPath, key = true): void => {
    const prev = claimed.get(n);
    if (prev !== undefined) fail("name-collision", `${kind} "${n}" clashes with ${prev}`, path, { key });
    claimed.set(n, kind);
  };

  // Enums
  const enums: EnumDef[] = [];
  const enumByName = new Map<string, EnumDef>();
  const memberOwner = new Map<string, string>();
  for (const [en, members] of Object.entries(doc.enums === undefined ? {} : obj(doc.enums, "enums", ["enums"]))) {
    const at: SpecPath = ["enums", en];
    ident(en, `enum ${en}`, at);
    claim(en, `enum ${en}`, at);
    if (!Array.isArray(members) || members.length === 0) fail("schema", `enum ${en} needs a non-empty member list`, at);
    const list: string[] = [];
    for (const [mi, m] of (members as unknown[]).entries()) {
      if (typeof m !== "string") fail("schema", `enum ${en} has a non-string member`, [...at, mi]);
      ident(m as string, `member of enum ${en}`, [...at, mi], false);
      claim(m as string, `member ${m} of enum ${en}`, [...at, mi], false);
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
    path: SpecPath,
  ): { type: ScalarType; initial: Value | undefined } => {
    const allowed = (extra: string[]): string[] => ["type", ...extra, ...(withInitial ? ["initial"] : [])];
    const sub = (k: string): SpecPath => [...path, k];
    if (d.type === "int") {
      keys(d, allowed(["min", "max"]), where, path);
      if (d.min === undefined || d.max === undefined) fail("schema", `${where} needs min and max`, path);
      const min = intLit(d.min, `${where}.min`, sub("min"));
      const max = intLit(d.max, `${where}.max`, sub("max"));
      if (min > max) fail("type-int-range", `${where}: min ${min} exceeds max ${max}`, sub("min"));
      if (min < INT64_MIN || max > INT64_MAX) {
        fail("type-int-range", `${where}: bounds must fit in 64 bits`, min < INT64_MIN ? sub("min") : sub("max"));
      }
      let initial: bigint | undefined;
      if (withInitial) {
        if (d.initial === undefined) fail("schema", `${where} needs an initial value`, path);
        initial = intLit(d.initial, `${where}.initial`, sub("initial"));
        if (initial < min || initial > max) {
          fail("type-int-range", `${where}: initial ${initial} is outside [${min}, ${max}]`, sub("initial"));
        }
      }
      return { type: { kind: "int", min, max }, initial };
    }
    if (d.type === "bool") {
      keys(d, allowed([]), where, path);
      let initial: boolean | undefined;
      if (withInitial) {
        if (typeof d.initial !== "boolean") fail("schema", `${where}.initial must be true or false`, sub("initial"));
        initial = d.initial as boolean;
      }
      return { type: { kind: "bool" }, initial };
    }
    if (d.type === "enum") {
      keys(d, allowed(["of"]), where, path);
      const of = typeof d.of === "string" ? d.of : "";
      const def = enumByName.get(of);
      if (!def) fail("no-unknown-names", `${where} uses unknown enum "${String(d.of)}"`, sub("of"));
      let initial: string | undefined;
      if (withInitial) {
        if (typeof d.initial !== "string" || !def!.members.includes(d.initial)) {
          fail("type-int-range", `${where}: initial ${String(d.initial)} is not a member of ${of}`, sub("initial"));
        }
        initial = d.initial as string;
      }
      return { type: { kind: "enum", of, members: def!.members }, initial };
    }
    return fail("schema", `${where}: type must be int, bool or enum`, sub("type"));
  };

  // Fields, in declaration order = state slot order
  const fields: Field[] = [];
  for (const [fname, def] of Object.entries(doc.fields === undefined ? {} : obj(doc.fields, "fields", ["fields"]))) {
    const at: SpecPath = ["fields", fname];
    ident(fname, `field ${fname}`, at);
    claim(fname, `field ${fname}`, at);
    const d = obj(def, `field ${fname}`, at);
    const { type, initial } = scalar(d, `field ${fname}`, true, at);
    fields.push({ name: fname, slot: fields.length, type, initial: initial as Value });
  }
  const fieldByName = new Map(fields.map((f) => [f.name, f]));

  // Events, in declaration order = event index
  const events: EventDef[] = [];
  for (const [ename, pdefs] of Object.entries(doc.events === undefined ? {} : obj(doc.events, "events", ["events"]))) {
    const at: SpecPath = ["events", ename];
    ident(ename, `event ${ename}`, at);
    claim(ename, `event ${ename}`, at);
    const params: Param[] = [];
    const pmap = pdefs === null || pdefs === undefined ? {} : obj(pdefs, `event ${ename}`, at);
    for (const [pname, pdef] of Object.entries(pmap)) {
      const pat: SpecPath = [...at, pname];
      const where = `parameter ${ename}.${pname}`;
      ident(pname, where, pat);
      if (fieldByName.has(pname) || memberOwner.has(pname) || enumByName.has(pname)) {
        fail("name-collision", `${where} clashes with a field, enum or member name`, pat, { key: true });
      }
      const { type } = scalar(obj(pdef, where, pat), where, false, pat);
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

  const compile = (src: string, env: TypeEnv, where: string, path: SpecPath): Expr => {
    try {
      return typecheck(parseExpr(src), env);
    } catch (e) {
      if (e instanceof ExprError) {
        let offset = e.pos;
        // An unknown name: point at its first whole-word occurrence in the expression.
        const unknown = e.rule === "no-unknown-names" ? /unknown name "([A-Za-z0-9_]+)"/.exec(e.message) : null;
        if (unknown) {
          const m = new RegExp(`(?<![A-Za-z0-9_])${unknown[1]}(?![A-Za-z0-9_])`).exec(src);
          if (m) offset = m.index;
        }
        // Skip leading whitespace so the column lands on a token.
        while (offset !== undefined && offset < src.length && /\s/.test(src[offset])) offset++;
        fail(e.rule, `${where}: ${e.message}`, path, { offset });
      }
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
  if (!Array.isArray(rawTransitions)) fail("schema", "transitions must be a list", ["transitions"]);
  const transitions: Transition[] = [];
  (rawTransitions as unknown[]).forEach((item, index) => {
    const where = `transition ${index}`;
    const at: SpecPath = ["transitions", index];
    const tr = obj(item, where, at);
    keys(tr, ["on", "when", "set", "priority", ...META_KEYS], where, at);
    const meta = traceMeta(tr, where, at);
    const on = typeof tr.on === "string" ? tr.on : String(tr.on);
    const ev = eventByName.get(on);
    if (!ev) fail("no-unknown-names", `${where} uses undeclared event "${on}"`, [...at, "on"]);
    if (tr.when === undefined) fail("schema", `${where} needs a when clause`, at);
    const priority: number = tr.priority === undefined ? 0 : (tr.priority as number);
    if (typeof priority !== "number" || !Number.isSafeInteger(priority)) {
      fail("schema", `${where}: priority must be an integer`, [...at, "priority"]);
    }
    const whenSrc = String(tr.when);
    const when = compile(whenSrc, envFor(ev), `${where} when`, [...at, "when"]);
    if (when.type !== "bool") fail("when-bool", `${where}: when must be bool, found ${when.type}`, [...at, "when"]);
    const set: SetItem[] = [];
    const setAt: SpecPath = [...at, "set"];
    for (const [target, rhs] of Object.entries(tr.set === undefined ? {} : obj(tr.set, `${where} set`, setAt))) {
      const f = fieldByName.get(target);
      if (!f) fail("set-types", `${where} assigns "${target}", which is not a state field`, [...setAt, target], { key: true });
      const src = String(rhs);
      const expr = compile(src, envFor(ev), `${where} set ${target}`, [...setAt, target]);
      if (expr.type !== typeName(f!.type)) {
        fail(
          "set-types",
          `${where}: ${target} has type ${typeName(f!.type)}, right-hand side has type ${expr.type}`,
          [...setAt, target],
        );
      }
      if (f!.type.kind === "int") {
        // Fits only when the interval is computable; an interval entirely outside the bounds is a
        // definite violation. Partial overlap is left to the bounded checker and to Lean.
        const iv = intervalOf(expr, range(ev));
        if (iv && (iv[1] < f!.type.min || iv[0] > f!.type.max)) {
          fail(
            "set-types",
            `${where}: ${target} is always outside [${f!.type.min}, ${f!.type.max}] (computed range [${iv[0]}, ${iv[1]}])`,
            [...setAt, target],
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
  if (!Array.isArray(rawInvariants)) fail("schema", "invariants must be a list", ["invariants"]);
  for (const [ii, item] of (rawInvariants as unknown[]).entries()) {
    const at: SpecPath = ["invariants", ii];
    const inv = obj(item, "invariant", at);
    keys(inv, ["name", "expr", ...META_KEYS], "invariant", at);
    if (typeof inv.name !== "string") fail("schema", "invariant needs a name", [...at, "name"]);
    const iname = inv.name as string;
    ident(iname, `invariant ${iname}`, [...at, "name"], false);
    if (invariantNames.has(iname)) fail("name-collision", `invariant ${iname} is declared twice`, [...at, "name"]);
    invariantNames.add(iname);
    const meta = traceMeta(inv, `invariant ${iname}`, at);
    const src = String(inv.expr);
    const expr = compile(src, envFor(), `invariant ${iname}`, [...at, "expr"]);
    if (expr.type !== "bool") fail("when-bool", `invariant ${iname} must be bool, found ${expr.type}`, [...at, "expr"]);
    invariants.push({ name: iname, src, expr, ...meta });
  }

  // Bounds: checker limits only
  const bd = doc.bounds === undefined ? {} : obj(doc.bounds, "bounds", ["bounds"]);
  keys(bd, ["depth", "maxTraces"], "bounds", ["bounds"]);
  const depth: number = bd.depth === undefined ? 6 : (bd.depth as number);
  const maxTraces: number = bd.maxTraces === undefined ? 10000 : (bd.maxTraces as number);
  if (typeof depth !== "number" || !Number.isSafeInteger(depth) || depth < 0) {
    fail("schema", "bounds.depth must be an integer >= 0", ["bounds", "depth"]);
  }
  if (typeof maxTraces !== "number" || !Number.isSafeInteger(maxTraces) || maxTraces < 1) {
    fail("schema", "bounds.maxTraces must be an integer >= 1", ["bounds", "maxTraces"]);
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
            ["transitions", b.index],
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
