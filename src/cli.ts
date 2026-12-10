#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, basename } from "node:path";
import { build } from "./build.js";
import { check } from "./check.js";
import { irJson } from "./ir.js";
import { generateCSharp } from "./adapters/csharp.js";
import { generateTypescript } from "./adapters/typescript.js";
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
  gatekeeper ir       <spec.yaml> [--out <file.json>]
  gatekeeper lean     <spec.yaml> [--out lean] [--native native]
  gatekeeper generate <spec.yaml> --adapter typescript|csharp [--out <dir>] [--namespace <ns>] [--traces <dir>]
  gatekeeper build    [--lean lean] [--native native] [--out build/native] [--target <name>] [--cmake-arg <arg>]...`);
  process.exit(USAGE);
}

function flag(args: string[], name: string, fallback?: string): string | undefined {
  const i = args.indexOf(name);
  if (i === -1) return fallback;
  return args[i + 1];
}

// Collects every value of a repeatable flag, in either `--flag value` or `--flag=value` form.
function repeated(args: string[], name: string): string[] {
  const values: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === name) {
      if (args[i + 1] === undefined) usage();
      values.push(args[++i]);
    } else if (args[i].startsWith(`${name}=`)) {
      values.push(args[i].slice(name.length + 1));
    }
  }
  return values;
}

function main(argv: string[]): number {
  if (argv[0] === "build") {
    // Builds the generated model and native library; takes no spec argument.
    const r = build({
      lean: flag(argv, "--lean", "lean")!,
      native: flag(argv, "--native", "native")!,
      out: flag(argv, "--out", join("build", "native"))!,
      cmakeArgs: repeated(argv, "--cmake-arg"),
      target: flag(argv, "--target"),
    });
    if (r.code === 0) console.log(r.message);
    else console.error(r.message);
    return r.code;
  }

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

    case "ir": {
      // Language-neutral description of the spec for binding generators. Deterministic output.
      const out = flag(rest, "--out");
      const text = irJson(spec);
      if (out) {
        writeFileSync(out, text);
        console.log(`wrote IR for ${spec.name} to ${out}`);
      } else {
        process.stdout.write(text);
      }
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
      // Library root: imports every generated module (one per spec) so `lake build` covers them all.
      const modules = readdirSync(join(out, "Gatekeeper"), { withFileTypes: true })
        .filter((d) => d.isDirectory() && existsSync(join(out, "Gatekeeper", d.name, "Model.lean")))
        .map((d) => d.name)
        .sort();
      const imports = modules.flatMap((m) => [
        `import Gatekeeper.${m}.Model`,
        `import Gatekeeper.${m}.Export`,
        `import Gatekeeper.${m}.Proofs`,
      ]);
      writeFileSync(join(out, "Gatekeeper.lean"), `-- GENERATED by gatekeeper. Do not edit.\n${imports.join("\n")}\n`);
      writeFileSync(join(native, `${g.cPrefix}.h`), g.header);
      writeFileSync(join(native, `${g.cPrefix}_shim.c`), g.shim);
      console.log(`wrote Lean model, proofs (${out}) and C ABI (${native}) for ${spec.name}`);
      return OK;
    }

    case "generate": {
      const adapter = flag(rest, "--adapter");
      const out = flag(rest, "--out");
      if (!adapter || !["typescript", "csharp"].includes(adapter)) usage();
      const dir = out ?? join("adapters", adapter);
      // Default trace folder is spec/traces beside the spec; a spec with its own folder passes --traces.
      const tracesDir = flag(rest, "--traces");
      const files =
        adapter === "typescript"
          ? generateTypescript(spec, dir, tracesDir)
          : generateCSharp(spec, dir, flag(rest, "--namespace"), tracesDir);
      console.log(`wrote ${files.length} ${adapter} files to ${dir}`);
      return OK;
    }

    default:
      usage();
  }
}

process.exitCode = main(process.argv.slice(2));
