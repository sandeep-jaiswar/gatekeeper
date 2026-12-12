// The IR (version 1): the only input the Lean, native and Java generators read (docs/plan/09-generic-gate.md).
// Deterministic: the same spec gives the same bytes. Integers are decimal strings, except enum and
// bool `initial` values, which are ordinals (enum) or 0/1 (bool), as the contract's example shows.
import { createHash } from "node:crypto";
import { exprJson } from "./expr.js";
import { specEnum, type ScalarType, type Spec } from "./spec.js";

export const IR_VERSION = 1;

export interface IRDocument {
  ir: number;
  spec: string;
  abiVersion: number;
  enums: { name: string; members: string[] }[];
  fields: Record<string, unknown>[];
  events: { name: string; index: number; params: Record<string, unknown>[] }[];
  transitions: {
    index: number;
    event: string;
    priority: number;
    when: Record<string, unknown>;
    set: { field: string; expr: Record<string, unknown> }[];
  }[];
  invariants: { name: string; expr: Record<string, unknown> }[];
  bounds: { depth: string; maxTraces: string };
  cPrefix: string;
  cStateSlots: number;
  cMaxParams: number;
  // Traceability metadata (ids, requirement references, descriptions). Present only when the spec declares
  // some. It does NOT take part in abiVersion: it documents the rules, it does not change their behaviour,
  // so tagging a rule with a requirement never invalidates a built oracle or a generated binding.
  metadata?: IRMetadata;
  // Where the IR came from: the SHA-256 of the spec file it was built from. Lets a build detect a spec that
  // changed after its IR was generated. Like metadata it is excluded from abiVersion: it names the source, it
  // does not change behaviour, so a reformatted spec with the same rules keeps its ABI.
  source?: IRSource;
}

export interface IRSource {
  specSha256: string;
}

export interface IRMetaEntry {
  id?: string;
  requirements: string[];
  description?: string;
}

export interface IRMetadata {
  transitions: ({ index: number } & IRMetaEntry)[];
  invariants: ({ name: string } & IRMetaEntry)[];
}

// The C prefix: gk_ plus the spec name with "-" replaced by "_".
export function cPrefixOf(spec: Spec): string {
  return `gk_${spec.name.replace(/-/g, "_")}`;
}

// Slot range of a scalar type, as decimal strings.
function slotRange(spec: Spec, t: ScalarType): { min: string; max: string } {
  if (t.kind === "int") return { min: t.min.toString(), max: t.max.toString() };
  if (t.kind === "bool") return { min: "0", max: "1" };
  return { min: "0", max: String(specEnum(spec, t.of).members.length - 1) };
}

// Ordinal of a scalar value: enum members by position, bool as 0/1, ints unchanged.
function ordinal(spec: Spec, t: ScalarType, v: unknown): number {
  if (t.kind === "bool") return v === true ? 1 : 0;
  return specEnum(spec, (t as { of: string }).of).members.indexOf(v as string);
}

// Canonical JSON: object keys sorted at every level, no whitespace. This is what abiVersion hashes.
export function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  if (v !== null && typeof v === "object") {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(v);
}

// First 32 bits of SHA-256 over the canonical JSON of everything except abiVersion, metadata and source, read
// big-endian. Metadata and source are excluded explicitly: they carry no behaviour (see IRDocument).
export function abiVersionOf(content: Omit<IRDocument, "abiVersion">): number {
  const { metadata: _metadata, source: _source, ...behaviour } = content;
  return createHash("sha256").update(canonicalJson(behaviour)).digest().readUInt32BE(0);
}

const metaEntry = (m: { id?: string; requirements: string[]; description?: string }): IRMetaEntry | undefined => {
  if (m.id === undefined && m.requirements.length === 0 && m.description === undefined) return undefined;
  return {
    ...(m.id !== undefined ? { id: m.id } : {}),
    requirements: [...m.requirements],
    ...(m.description !== undefined ? { description: m.description } : {}),
  };
};

// The traceability metadata of a spec, or undefined when it declares none.
export function metadataOf(spec: Spec): IRMetadata | undefined {
  const transitions = spec.transitions.flatMap((t) => {
    const e = metaEntry(t);
    return e ? [{ index: t.index, ...e }] : [];
  });
  const invariants = spec.invariants.flatMap((i) => {
    const e = metaEntry(i);
    return e ? [{ name: i.name, ...e }] : [];
  });
  return transitions.length || invariants.length ? { transitions, invariants } : undefined;
}

// source is the digest of the spec file, when the caller read it; buildIR cannot compute it from the parsed spec.
export function buildIR(spec: Spec, source?: IRSource): IRDocument {
  const fields = spec.fields.map((f) => {
    const range = slotRange(spec, f.type);
    if (f.type.kind === "enum") {
      return {
        name: f.name,
        slot: f.slot,
        type: "enum",
        enum: f.type.of,
        initial: ordinal(spec, f.type, f.initial),
        min: range.min,
        max: range.max,
      };
    }
    if (f.type.kind === "bool") {
      return { name: f.name, slot: f.slot, type: "bool", initial: f.initial === true ? 1 : 0, min: range.min, max: range.max };
    }
    return {
      name: f.name,
      slot: f.slot,
      type: "int",
      initial: String(f.initial),
      min: range.min,
      max: range.max,
    };
  });

  const events = spec.events.map((e) => ({
    name: e.name,
    index: e.index,
    params: e.params.map((p) => {
      const range = slotRange(spec, p.type);
      if (p.type.kind === "enum") {
        return { name: p.name, type: "enum", enum: p.type.of, min: range.min, max: range.max };
      }
      return { name: p.name, type: p.type.kind, min: range.min, max: range.max };
    }),
  }));

  const transitions = spec.transitions.map((t) => ({
    index: t.index,
    event: t.event,
    priority: t.priority,
    when: exprJson(t.when.expr),
    set: t.set.map((s) => ({ field: s.field, expr: exprJson(s.expr) })),
  }));

  const content = {
    ir: IR_VERSION,
    spec: spec.name,
    enums: spec.enums.map((e) => ({ name: e.name, members: [...e.members] })),
    fields,
    events,
    transitions,
    invariants: spec.invariants.map((i) => ({ name: i.name, expr: exprJson(i.expr) })),
    bounds: { depth: String(spec.bounds.depth), maxTraces: String(spec.bounds.maxTraces) },
    cPrefix: cPrefixOf(spec),
    cStateSlots: spec.fields.length,
    cMaxParams: Math.max(0, ...spec.events.map((e) => e.params.length)),
  };
  // abiVersion is written second, after the spec name, but is computed over everything else except metadata.
  const metadata = metadataOf(spec);
  const { ir, spec: specName, ...rest } = content;
  return {
    ir,
    spec: specName,
    abiVersion: abiVersionOf(content as Omit<IRDocument, "abiVersion">),
    ...rest,
    ...(metadata ? { metadata } : {}),
    ...(source ? { source } : {}),
  } as IRDocument;
}

export function irJson(spec: Spec, source?: IRSource): string {
  return JSON.stringify(buildIR(spec, source), null, 2) + "\n";
}
