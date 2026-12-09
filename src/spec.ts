import { readFileSync } from "node:fs";
import { parse as parseYaml } from "yaml";
import { Expr, identifiers, parseExpr } from "./expr.js";

export type IntType = { kind: "int"; min: bigint; max: bigint };
export type EnumType = { kind: "enum"; members: string[] };
export type TypeDef = IntType | EnumType;

// Type name used by expression checking: "int", "bool", or an enum type name.
export type ExprType = "int" | "bool" | string;

export interface Transition {
  index: number;
  on: string;
  from: string[];
  guard?: { src: string; expr: Expr };
  assign: { field: string; src: string; expr: Expr }[];
}

export interface Invariant {
  name: string;
  src: string;
  expr: Expr;
}

export interface Spec {
  name: string;
  file: string;
  types: Record<string, TypeDef>;
  // Maps an enum member name to the enum type it belongs to.
  enumMembers: Record<string, string>;
  state: Record<string, { type: string; initial: bigint | string }>;
  statusField: string; // the single enum-typed state field the machine moves through
  events: Record<string, Record<string, string>>; // event -> param -> type
  transitions: Transition[];
  invariants: Invariant[];
  depth: number;
  maxTraces: number;
}

export class SpecError extends Error {
  constructor(
    public file: string,
    public rule: string,
    message: string,
  ) {
    super(`${file}: [${rule}] ${message}`);
  }
}

const INT64_MAX = 9223372036854775807n;

export function loadSpec(file: string): Spec {
  const raw = parseYaml(readFileSync(file, "utf8")) as Record<string, unknown>;
  const fail = (rule: string, msg: string): never => {
    throw new SpecError(file, rule, msg);
  };
  if (raw.spec !== 1) fail("format-version", `unsupported spec version ${String(raw.spec)}`);
  const name = String(raw.name ?? fail("name", "missing name"));

  // Types
  const types: Record<string, TypeDef> = {};
  const enumMembers: Record<string, string> = {};
  for (const [tname, def] of Object.entries((raw.types ?? {}) as Record<string, unknown>)) {
    if (Array.isArray(def)) {
      const members = def.map(String);
      if (new Set(members).size !== members.length)
        fail("enum-unique", `duplicate member in ${tname}`);
      for (const m of members) {
        if (m in enumMembers)
          fail("enum-unique", `member ${m} appears in ${enumMembers[m]} and ${tname}`);
        enumMembers[m] = tname;
      }
      types[tname] = { kind: "enum", members };
    } else if (def && typeof def === "object" && (def as { type?: string }).type === "int") {
      const d = def as { min?: number | string; max?: number | string };
      if (d.min === undefined || d.max === undefined)
        fail("int-bounds", `int type ${tname} needs min and max`);
      const min = BigInt(d.min as number | string);
      const max = BigInt(d.max as number | string);
      if (min > max) fail("int-bounds", `int type ${tname} has min > max`);
      if (max > INT64_MAX) fail("int-bounds", `int type ${tname} exceeds 64-bit range`);
      if (min < 0n) fail("int-bounds", `int type ${tname} must have min >= 0 (the C ABI uses uint64_t)`);
      types[tname] = { kind: "int", min, max };
    } else {
      fail("type-def", `type ${tname} must be an enum list or an int with bounds`);
    }
  }

  const typeOfName = (t: string, where: string): TypeDef => {
    const d = types[t];
    if (!d) fail("unknown-type", `${where} references unknown type ${t}`);
    return d;
  };

  // State
  const state: Spec["state"] = {};
  for (const [f, def] of Object.entries((raw.state ?? {}) as Record<string, any>)) {
    const td = typeOfName(String(def.type), `state.${f}`);
    const initial = def.initial;
    if (td.kind === "int") {
      const v = BigInt(initial);
      if (v < td.min || v > td.max) fail("initial-bounds", `state.${f} initial out of bounds`);
      state[f] = { type: String(def.type), initial: v };
    } else {
      if (!td.members.includes(String(initial)))
        fail("initial-enum", `state.${f} initial ${String(initial)} is not a ${def.type} member`);
      state[f] = { type: String(def.type), initial: String(initial) };
    }
  }

  // Events
  const events: Spec["events"] = {};
  for (const [ev, params] of Object.entries((raw.events ?? {}) as Record<string, any>)) {
    events[ev] = {};
    for (const [p, t] of Object.entries((params ?? {}) as Record<string, string>)) {
      const td = typeOfName(String(t), `event ${ev}.${p}`);
      if (td.kind !== "int") fail("event-param", `event ${ev}.${p} must be int (enums unsupported in params)`);
      events[ev][p] = String(t);
    }
  }

  // Exactly one enum-typed state field drives the machine.
  const enumFields = Object.keys(state).filter((f) => types[state[f].type].kind === "enum");
  if (enumFields.length !== 1)
    fail("status-field", `exactly one enum-typed state field is required, found ${enumFields.length}`);
  const statusField = enumFields[0];
  const statusEnum = state[statusField].type;

  // Typing environment for state fields: int fields are "int", enum fields are "enum:<Type>".
  const stateEnv: Record<string, string> = Object.fromEntries(
    Object.entries(state).map(([f, s]) => [f, types[s.type].kind === "enum" ? `enum:${s.type}` : "int"]),
  );
  const paramsEnv = (ev: string): Record<string, string> =>
    Object.fromEntries(Object.entries(events[ev] ?? {}).map(([p]) => [p, "int"]));

  function typeCheck(expr: Expr, env: Record<string, string>, where: string): ExprType {
    const t = (e: Expr): ExprType => {
      switch (e.k) {
        case "int":
          return "int";
        case "bool":
          return "bool";
        case "id": {
          if (e.name in env) return env[e.name];
          if (e.name in enumMembers) return `enum:${enumMembers[e.name]}`;
          return fail("unknown-id", `${where} references unknown identifier ${e.name}`);
        }
        case "un": {
          const it = t(e.e);
          if (e.op === "!") {
            if (it !== "bool") fail("type", `${where}: ! needs bool`);
            return "bool";
          }
          if (it !== "int") fail("type", `${where}: unary - needs int`);
          return "int";
        }
        case "cond": {
          if (t(e.c) !== "bool") fail("type", `${where}: condition must be bool`);
          const a = t(e.a);
          const b = t(e.b);
          if (a !== b) fail("type", `${where}: ternary branches differ (${a} vs ${b})`);
          return a;
        }
        case "in": {
          const it = t(e.e);
          for (const x of e.items) {
            if (t(x) !== it) fail("type", `${where}: in-list item type mismatch`);
          }
          return "bool";
        }
        case "bin": {
          const lt = t(e.l);
          const rt = t(e.r);
          if (["&&", "||"].includes(e.op)) {
            if (lt !== "bool" || rt !== "bool") fail("type", `${where}: ${e.op} needs bool`);
            return "bool";
          }
          if (["==", "!="].includes(e.op)) {
            if (lt !== rt) fail("type", `${where}: comparing ${lt} with ${rt}`);
            return "bool";
          }
          if (["<", "<=", ">", ">="].includes(e.op)) {
            if (lt !== "int" || rt !== "int") fail("type", `${where}: ${e.op} needs int`);
            return "bool";
          }
          if (lt !== "int" || rt !== "int") fail("type", `${where}: ${e.op} needs int`);
          if (e.op === "/" && !(e.r.k === "int" && e.r.v > 0n))
            fail("division", `${where}: divisor must be a positive literal`);
          return "int";
        }
      }
    };
    return t(expr);
  }

  // Transitions
  const transitions: Transition[] = [];
  ((raw.transitions ?? []) as any[]).forEach((tr, index) => {
    const where = `transition ${index}`;
    const on = String(tr.on);
    if (!(on in events)) fail("unknown-event", `${where} uses undeclared event ${on}`);
    const from = (Array.isArray(tr.from) ? tr.from : [tr.from]).map(String);
    for (const f of from) {
      if (!(types[statusEnum] as EnumType).members.includes(f))
        fail("unknown-state", `${where} from state ${f} is not a ${statusEnum} member`);
    }
    const env: Record<string, string> = { ...paramsEnv(on), ...stateEnv };
    let guard: Transition["guard"];
    if (tr.guard !== undefined) {
      const src = String(tr.guard);
      const expr = parseExpr(src);
      if (typeCheck(expr, env, where) !== "bool") fail("type", `${where}: guard must be bool`);
      guard = { src, expr };
    }
    const assign: Transition["assign"] = [];
    for (const [f, rhs] of Object.entries((tr.do ?? {}) as Record<string, unknown>)) {
      if (!(f in state)) fail("unknown-field", `${where} assigns unknown state field ${f}`);
      const src = String(rhs);
      const expr = parseExpr(src);
      const rt = typeCheck(expr, env, where);
      const expected = stateEnv[f];
      if (rt !== expected) fail("type", `${where}: ${f} expects ${expected}, got ${rt}`);
      assign.push({ field: f, src, expr });
    }
    transitions.push({ index, on, from, guard, assign });
  });

  // Determinism: two transitions for the same event whose from-sets overlap must both have guards,
  // and the guards must be syntactically different. Conservative: the validator cannot prove disjointness.
  const byEvent = new Map<string, Transition[]>();
  for (const t of transitions) byEvent.set(t.on, [...(byEvent.get(t.on) ?? []), t]);
  for (const [ev, ts] of byEvent) {
    for (let i = 0; i < ts.length; i++) {
      for (let j = i + 1; j < ts.length; j++) {
        const a = ts[i];
        const b = ts[j];
        const overlap = a.from.some((s) => b.from.includes(s));
        if (!overlap) continue;
        if (!a.guard || !b.guard || a.guard.src === b.guard.src)
          fail(
            "determinism",
            `transitions ${a.index} and ${b.index} for ${ev} can both be enabled; add disjoint guards`,
          );
      }
    }
  }

  // Invariants
  const invariants: Invariant[] = [];
  for (const inv of (raw.invariants ?? []) as any[]) {
    const src = String(inv.expr);
    const expr = parseExpr(src);
    for (const id of identifiers(expr)) {
      if (!(id in state) && !(id in enumMembers))
        fail("invariant-ids", `invariant ${inv.name} references ${id}, which is not state`);
    }
    if (typeCheck(expr, stateEnv, `invariant ${inv.name}`) !== "bool")
      fail("type", `invariant ${inv.name} must be bool`);
    invariants.push({ name: String(inv.name), src, expr });
  }

  // Initial state must satisfy invariants (checked by the interpreter in check.ts).
  const bounds = (raw.bounds ?? {}) as { depth?: number; maxTraces?: number };
  const depth = Number(bounds.depth ?? 6);
  const maxTraces = Number(bounds.maxTraces ?? 10000);

  return {
    name,
    file,
    types,
    enumMembers,
    state,
    statusField,
    events,
    transitions,
    invariants,
    depth,
    maxTraces,
  };
}
