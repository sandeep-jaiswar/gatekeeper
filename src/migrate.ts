// One-off converter from spec v1 (and v1 JSON traces) to spec v2 and trace format v2.
// Not part of the gate. Usage (run from the repo root after `npm run build`):
//   node dist/migrate.js <v1-spec.yaml> <v2-spec.yaml> [<v1-traces-dir> <v2-traces-dir>]
// Every migrated trace expectation is checked against the v2 reference interpreter; a mismatch
// aborts the migration, so a successful run preserves every v1 expectation.
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, basename, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { initialState, step, State, Params } from "./interpreter.js";
import { loadSpec, Spec } from "./spec.js";
import { encodeTrace, Trace, TraceStep } from "./traces.js";

type V1 = Record<string, any>;

// Converts a v1 spec document into a v2 document (plain object, ready for YAML).
export function migrateSpecDocument(v1: V1): Record<string, unknown> {
  if (v1.spec !== 1) throw new Error(`expected a v1 spec, found spec: ${String(v1.spec)}`);
  const enums: Record<string, string[]> = {};
  const ints: Record<string, { min: number | string; max: number | string }> = {};
  for (const [name, def] of Object.entries((v1.types ?? {}) as Record<string, any>)) {
    if (Array.isArray(def)) enums[name] = def.map(String);
    else if (def && def.type === "int") ints[name] = { min: def.min, max: def.max };
    else throw new Error(`unsupported v1 type ${name}`);
  }
  const scalarOf = (typeName: string, initial?: unknown): Record<string, unknown> => {
    if (typeName in enums) {
      return initial === undefined ? { type: "enum", of: typeName } : { type: "enum", of: typeName, initial: String(initial) };
    }
    const r = ints[typeName];
    if (!r) throw new Error(`unknown v1 type ${typeName}`);
    return initial === undefined
      ? { type: "int", min: r.min, max: r.max }
      : { type: "int", min: r.min, max: r.max, initial };
  };

  // The one enum-typed state field is the status field that from-lists become conditions on.
  const fields: Record<string, unknown> = {};
  let statusField: string | undefined;
  for (const [f, def] of Object.entries((v1.state ?? {}) as Record<string, any>)) {
    if (def.type in enums) {
      if (statusField !== undefined) throw new Error("v1 spec has more than one enum state field");
      statusField = f;
      fields[f] = scalarOf(def.type, def.initial);
    } else {
      fields[f] = scalarOf(def.type, def.initial);
    }
  }
  if (statusField === undefined) throw new Error("v1 spec has no enum state field");

  const events: Record<string, Record<string, unknown>> = {};
  for (const [ev, params] of Object.entries((v1.events ?? {}) as Record<string, Record<string, string>>)) {
    events[ev] = Object.fromEntries(Object.entries(params ?? {}).map(([p, t]) => [p, scalarOf(t)]));
  }

  const transitions = ((v1.transitions ?? []) as V1[]).map((t) => {
    const from = (Array.isArray(t.from) ? t.from : [t.from]).map(String);
    const clause = from.map((m) => `${statusField} == ${m}`).join(" || ");
    const guarded = from.length > 1 ? `(${clause})` : clause;
    const when = t.guard !== undefined ? `${guarded} && (${String(t.guard)})` : guarded;
    const set: Record<string, string> = {};
    for (const [f, rhs] of Object.entries((t.do ?? {}) as Record<string, unknown>)) set[f] = String(rhs);
    return { on: String(t.on), when, set };
  });

  const doc: Record<string, unknown> = { spec: 2, name: v1.name };
  if (v1.description !== undefined) doc.description = v1.description;
  if (Object.keys(enums).length) doc.enums = enums;
  doc.fields = fields;
  doc.events = events;
  doc.transitions = transitions;
  if (v1.invariants?.length) doc.invariants = v1.invariants.map((i: V1) => ({ name: String(i.name).replace(/-/g, "_"), expr: String(i.expr) }));
  if (v1.bounds) doc.bounds = v1.bounds;
  return doc;
}

// Converts one v1 JSON trace, checking every expectation against the v2 interpreter.
export function migrateTrace(spec: Spec, v1: V1): Trace {
  const name = String(v1.name ?? "unnamed");
  let state: State = initialState(spec);
  const init = state;
  const steps: TraceStep[] = [];
  (v1.steps as V1[]).forEach((s, i) => {
    const params: Params = Object.fromEntries(
      Object.entries(s.params ?? {}).map(([p, v]) => [p, BigInt(v as number | string)]),
    );
    const r = step(spec, state, String(s.event), params);
    const want = s.expect.result === "Applied";
    if (r.applied !== want) throw new Error(`${name} step ${i}: v2 applied=${r.applied}, v1 expected ${s.expect.result}`);
    for (const [k, v] of Object.entries((s.expect.state ?? {}) as Record<string, unknown>)) {
      if (String(r.next[k]) !== String(v)) {
        throw new Error(`${name} step ${i}: ${k} is ${String(r.next[k])} in v2, v1 expected ${String(v)}`);
      }
    }
    steps.push({ event: String(s.event), params, expect: { applied: r.applied, state: r.next } });
    state = r.next;
  });
  return { trace: name, init, steps };
}

function main(argv: string[]): void {
  const [v1Spec, v2Spec, v1Dir, v2Dir] = argv;
  if (!v1Spec || !v2Spec) throw new Error("usage: migrate.js <v1-spec.yaml> <v2-spec.yaml> [<v1-traces> <v2-traces>]");
  const doc = migrateSpecDocument(parseYaml(readFileSync(v1Spec, "utf8")) as V1);
  const header = `# Spec v2, migrated from ${basename(v1Spec)} (v1 original kept under spec/v1/).\n`;
  writeFileSync(v2Spec, header + stringifyYaml(doc, { lineWidth: 0 }));
  const spec = loadSpec(v2Spec);
  console.log(`migrated ${v1Spec} -> ${v2Spec} (${spec.fields.length} fields, ${spec.transitions.length} transitions)`);
  if (v1Dir && v2Dir) {
    mkdirSync(v2Dir, { recursive: true });
    if (!existsSync(v1Dir)) throw new Error(`no such directory ${v1Dir}`);
    const files = readdirSync(v1Dir).filter((f) => f.endsWith(".json")).sort();
    for (const f of files) {
      const t = migrateTrace(spec, JSON.parse(readFileSync(join(v1Dir, f), "utf8")) as V1);
      const out = join(v2Dir, f.replace(/\.json$/, ".jsonl"));
      writeFileSync(out, encodeTrace(spec, t) + "\n");
    }
    console.log(`migrated ${files.length} traces from ${resolve(v1Dir)} to ${resolve(v2Dir)}`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    main(process.argv.slice(2));
  } catch (e) {
    console.error((e as Error).message);
    process.exitCode = 1;
  }
}
