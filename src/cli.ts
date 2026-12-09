#!/usr/bin/env node
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, basename } from "node:path";
import { check } from "./check.js";
import { generateLean } from "./lean.js";
import { loadSpec, SpecError } from "./spec.js";
import { generateTraces, replay, Trace } from "./traces.js";

// Exit codes (see docs/plan/02-core-architecture.md).
const OK = 0;
const SPEC_INVALID = 1;
const INVARIANT_VIOLATED = 2;
const DIVERGES = 5;
const USAGE = 4;

function usage(): never {
  console.error(`usage:
  gatekeeper validate <spec.yaml>
  gatekeeper check    <spec.yaml> [--depth N]
  gatekeeper traces   <spec.yaml> --out <dir> [--seed N] [--count N] [--length N]
  gatekeeper replay   <spec.yaml> --traces <dir>
  gatekeeper lean     <spec.yaml> [--out lean] [--native native]`);
  process.exit(USAGE);
}

function flag(args: string[], name: string, fallback?: string): string | undefined {
  const i = args.indexOf(name);
  if (i === -1) return fallback;
  return args[i + 1];
}

function main(argv: string[]): number {
  const [cmd, specPath, ...rest] = argv;
  if (!cmd || !specPath) usage();
  let spec;
  try {
    spec = loadSpec(specPath);
  } catch (e) {
    if (e instanceof SpecError) {
      console.error(`invalid: ${e.message}`);
      return SPEC_INVALID;
    }
    throw e;
  }

  switch (cmd) {
    case "validate":
      console.log(`ok: ${spec.name} (${spec.transitions.length} transitions, ${spec.invariants.length} invariants)`);
      return OK;

    case "check": {
      const depth = flag(rest, "--depth");
      const r = check(spec, depth ? Number(depth) : undefined);
      if (r.initialViolation) {
        console.error(`initial state violates ${r.initialViolation}`);
        return INVARIANT_VIOLATED;
      }
      if (!r.ok && r.violation) {
        console.error(`invariant ${r.violation.invariant} violated after ${r.violation.trace.length} steps:`);
        for (const s of r.violation.trace) console.error(`  ${s.event}(${JSON.stringify(s.params)})`);
        return INVARIANT_VIOLATED;
      }
      console.log(`ok: ${r.statesExplored} states explored to depth ${r.depth}`);
      return OK;
    }

    case "traces": {
      const out = flag(rest, "--out");
      if (!out) usage();
      const seed = Number(flag(rest, "--seed", "42"));
      const count = Number(flag(rest, "--count", "50"));
      const length = Number(flag(rest, "--length", "12"));
      mkdirSync(out, { recursive: true });
      const traces = generateTraces(spec, seed, count, length);
      traces.forEach((t, i) => writeFileSync(join(out, `${String(i).padStart(4, "0")}.json`), JSON.stringify(t, null, 2) + "\n"));
      console.log(`wrote ${traces.length} traces to ${out}`);
      return OK;
    }

    case "replay": {
      const dir = flag(rest, "--traces");
      if (!dir) usage();
      const files = readdirSync(dir).filter((f) => f.endsWith(".json")).sort();
      let failures = 0;
      for (const f of files) {
        const trace = JSON.parse(readFileSync(join(dir, f), "utf8")) as Trace;
        if (trace.name === undefined) trace.name = basename(f);
        const bad = replay(spec, trace);
        if (bad) {
          failures++;
          console.error(`FAIL ${f} step ${bad.step}: ${bad.message}`);
        }
      }
      console.log(`${files.length - failures}/${files.length} traces match`);
      return failures === 0 ? OK : DIVERGES;
    }

    case "lean": {
      const out = flag(rest, "--out", "lean")!;
      const native = flag(rest, "--native", "native")!;
      const g = generateLean(spec);
      const dir = join(out, "Gatekeeper", g.moduleName);
      mkdirSync(dir, { recursive: true });
      mkdirSync(native, { recursive: true });
      writeFileSync(join(dir, "Model.lean"), g.model);
      writeFileSync(join(dir, "Proofs.lean"), g.proofs);
      writeFileSync(join(dir, "Export.lean"), g.exports);
      writeFileSync(join(native, `${g.cPrefix}.h`), g.header);
      writeFileSync(join(native, `${g.cPrefix}_shim.c`), g.shim);
      console.log(`wrote Lean model, proofs (${out}) and C ABI (${native}) for ${spec.name}`);
      return OK;
    }

    default:
      usage();
  }
}

process.exitCode = main(process.argv.slice(2));
