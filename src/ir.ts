import { createHash } from "node:crypto";
import { Spec } from "./spec.js";

// Language-neutral description of a spec for binding generators (the Java plugin reads this).
// It carries everything a binding needs to generate types, the C-ABI call and the bounds checks,
// so consumers never need Node.js or this parser. Output is deterministic: same spec, same bytes.
// 64-bit values are written as decimal strings so no precision is lost in any JSON reader.

export const IR_VERSION = 1;

export interface IRIntType {
  kind: "int";
  min: string;
  max: string;
}

export interface IREnumType {
  kind: "enum";
  members: string[];
}

export interface IRStateField {
  name: string;
  type: string;
  kind: "int" | "enum";
  initial: string;
  // C type used in the generated struct: uint8_t for enums, uint64_t for ints.
  ctype: "uint8_t" | "uint64_t";
  min?: string;
  max?: string;
}

export interface IREvent {
  name: string;
  index: number; // index in spec order; this is the `event` byte in the C ABI
  params: { name: string; type: string; min: string; max: string }[];
}

export interface SpecIR {
  ir: number;
  spec: string;
  cPrefix: string; // e.g. gk_order_lifecycle
  abiVersion: number; // uint32, derived from the rest of this document
  statusField: string;
  statusType: string;
  types: Record<string, IRIntType | IREnumType>;
  state: IRStateField[];
  events: IREvent[];
  // Layout of the C struct `${cPrefix}_state`, in field order.
  cStateStruct: string;
}

// Canonical content hashed into abiVersion. Anything that changes the C ABI or the generated
// binding API changes this value, so a binding built from one spec version refuses another.
function unversioned(spec: Spec): Omit<SpecIR, "abiVersion"> {
  const cPrefix = `gk_${spec.name.replace(/-/g, "_")}`;
  const types: Record<string, IRIntType | IREnumType> = {};
  for (const [name, td] of Object.entries(spec.types)) {
    types[name] =
      td.kind === "int"
        ? { kind: "int", min: td.min.toString(), max: td.max.toString() }
        : { kind: "enum", members: [...td.members] };
  }
  const state: IRStateField[] = Object.entries(spec.state).map(([name, d]) => {
    const td = spec.types[d.type];
    const base = {
      name,
      type: d.type,
      kind: td.kind === "int" ? ("int" as const) : ("enum" as const),
      initial: d.initial.toString(),
      ctype: td.kind === "int" ? ("uint64_t" as const) : ("uint8_t" as const),
    };
    return td.kind === "int" ? { ...base, min: td.min.toString(), max: td.max.toString() } : base;
  });
  const events: IREvent[] = Object.keys(spec.events).map((name, index) => ({
    name,
    index,
    params: Object.entries(spec.events[name]).map(([p, t]) => {
      const td = spec.types[t];
      if (td.kind !== "int") throw new Error(`event ${name}: parameter ${p} must be int (enum parameters are not supported)`);
      return { name: p, type: t, min: td.min.toString(), max: td.max.toString() };
    }),
  }));
  const cStateStruct = `${cPrefix}_state`;
  return {
    ir: IR_VERSION,
    spec: spec.name,
    cPrefix,
    statusField: spec.statusField,
    statusType: spec.state[spec.statusField].type,
    types,
    state,
    events,
    cStateStruct,
  };
}

// The transition and invariant source is hashed too: a change to a guard or an assignment changes
// the Lean model and the native library, so it must change the version even when the IR fields
// (types, state, events) stay the same. This is hashed only; it is not written into the IR document.
function semanticsOf(spec: Spec): unknown {
  return {
    transitions: spec.transitions.map((t) => ({
      on: t.on,
      from: t.from,
      guard: t.guard?.src ?? null,
      assign: t.assign.map((a) => ({ field: a.field, src: a.src })),
    })),
    invariants: spec.invariants.map((i) => ({ name: i.name, src: i.src })),
  };
}

// First 32 bits of SHA-256 over the canonical JSON, read big-endian.
function abiVersionOf(content: Omit<SpecIR, "abiVersion">, spec: Spec): number {
  const digest = createHash("sha256")
    .update(JSON.stringify({ content, semantics: semanticsOf(spec) }))
    .digest();
  return digest.readUInt32BE(0);
}

export function buildIR(spec: Spec): SpecIR {
  const content = unversioned(spec);
  return { ...content, abiVersion: abiVersionOf(content, spec) };
}

export function irJson(spec: Spec): string {
  return JSON.stringify(buildIR(spec), null, 2) + "\n";
}
