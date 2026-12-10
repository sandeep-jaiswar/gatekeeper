#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { build } from "./build.js";
import { check, CheckResult } from "./check.js";
import { buildIR, irJson } from "./ir.js";
import { runLeanCommand } from "./lean.js";
import { loadSpec, SpecError, Spec } from "./spec.js";
import { randomWalks, readTraceFile, replayTrace, witnessTraces, encodeTrace } from "./traces.js";
import { buildReport, junitXml, summaryJson } from "./report.js";

// Exit codes (docs/plan/09-generic-gate.md).
const OK = 0;
const SPEC_INVALID = 1;
const INVARIANT_VIOLATED = 2;
const USAGE = 4;
const DIVERGES = 5;
const COVERAGE_LOW = 8;

function usage(): never {
  console.error(`usage:
  gatekeeper validate <spec.yaml>
  gatekeeper check    <spec.yaml> [--depth N]
  gatekeeper traces   <spec.yaml> --out <dir> [--seed N] [--count N] [--length N]
  gatekeeper replay   <spec.yaml> --traces <dir>
  gatekeeper report   <spec.yaml> --traces <dir> [--min-coverage 0..1] [--junit out.xml] [--json out.json]
  gatekeeper ir       <spec.yaml> [--out <file.json>]
  gatekeeper verify   <spec.yaml> [--depth N]
  gatekeeper lean     <ir.json> --out lean --native native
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

function intFlag(args: string[], name: string, fallback: number): number {
  const v = flag(args, name);
  if (v === undefined) return fallback;
  const n = Number(v);
  if (!Number.isSafeInteger(n) || n < 0) {
    console.error(`${name} must be a non-negative integer`);
    process.exit(USAGE);
  }
  return n;
}

// Summarises whether the check was exhaustive or sampled, in one line.
function coverageText(r: CheckResult): string {
  const parts: string[] = [];
  if (r.sampled.length === 0) parts.push("exhaustive over all parameter values");
  else parts.push(`sampled: ${r.sampled.map((s) => `${s.event} ${s.sampled} of ${s.total} values`).join("; ")}`);
  if (r.truncated) parts.push("truncated at maxTraces, not exhaustive over states");
  return parts.join(", ");
}

// Runs the bounded check and prints the result. Returns the exit code.
function runCheck(spec: Spec, depth?: number): number {
  let r: CheckResult;
  try {
    r = check(spec, { depth });
  } catch (e) {
    if (e instanceof SpecError) {
      console.error(`invalid: ${e.message}`);
      return SPEC_INVALID;
    }
    throw e;
  }
  if (r.violation) {
    const v = r.violation;
    if (v.kind === "bounds" || v.kind === "priority-disjoint") {
      console.error(`invalid: ${v.message}`);
      printTrace(v.trace);
      return SPEC_INVALID;
    }
    console.error(`invariant ${v.invariant} violated after ${v.trace.length} steps: ${v.message}`);
    printTrace(v.trace);
    return INVARIANT_VIOLATED;
  }
  console.log(`ok: ${spec.name}: ${r.statesExplored} states to depth ${r.depth}, ${coverageText(r)}`);
  return OK;
}

function printTrace(trace: { event: string; params: Record<string, unknown> }[]): void {
  for (const s of trace) {
    const params = Object.fromEntries(Object.entries(s.params).map(([k, v]) => [k, String(v)]));
    console.error(`  ${s.event}(${JSON.stringify(params)})`);
  }
}

function main(argv: string[]): number {
  if (argv[0] === "lean") {
    // Reads IR JSON (not YAML); the lean owner implements the command and its exit codes.
    return runLeanCommand(argv.slice(1));
  }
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
  let spec: Spec;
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
    case "validate": {
      console.log(
        `ok: ${spec.name} (${spec.fields.length} fields, ${spec.events.length} events, ${spec.transitions.length} transitions, ${spec.invariants.length} invariants)`,
      );
      for (const n of spec.notes) console.log(`note: ${n}`);
      return OK;
    }

    case "check":
      return runCheck(spec, flag(rest, "--depth") === undefined ? undefined : intFlag(rest, "--depth", 0));

    case "traces": {
      const out = flag(rest, "--out");
      if (!out) usage();
      const seed = intFlag(rest, "--seed", 42);
      const count = intFlag(rest, "--count", 50);
      const length = intFlag(rest, "--length", 12);
      mkdirSync(out, { recursive: true });
      const witnesses = witnessTraces(spec);
      const walks = randomWalks(spec, seed, count, length);
      writeFileSync(join(out, "witnesses.jsonl"), witnesses.map((t) => encodeTrace(spec, t)).join("\n") + (witnesses.length ? "\n" : ""));
      writeFileSync(join(out, `random-${seed}.jsonl`), walks.map((t) => encodeTrace(spec, t)).join("\n") + (walks.length ? "\n" : ""));
      console.log(`wrote ${witnesses.length} witness traces and ${walks.length} random traces to ${out}`);
      return OK;
    }

    case "ir": {
      // Language-neutral description of the spec for generators. Deterministic output.
      const out = flag(rest, "--out");
      const text = irJson(spec);
      if (out) {
        writeFileSync(out, text);
        console.log(`wrote IR v2 for ${spec.name} to ${out}`);
      } else {
        process.stdout.write(text);
      }
      return OK;
    }

    case "verify": {
      // validate, then ir, then check. The Lean build is run by the lead, not here.
      console.log(`ok: ${spec.name} validates (${spec.transitions.length} transitions)`);
      for (const n of spec.notes) console.log(`note: ${n}`);
      const ir = buildIR(spec);
      console.log(`ir: abiVersion 0x${ir.abiVersion.toString(16).padStart(8, "0")}, cPrefix ${ir.cPrefix}`);
      return runCheck(spec, flag(rest, "--depth") === undefined ? undefined : intFlag(rest, "--depth", 0));
    }

    case "report": {
      // CI evidence: replays the trace set, reports transition coverage, writes JUnit and JSON.
      // Exit 5 when a trace diverges from the model; exit 8 when coverage is below --min-coverage.
      const dir = flag(rest, "--traces");
      if (!dir) usage();
      const minCoverage = Number(flag(rest, "--min-coverage", "1"));
      if (!Number.isFinite(minCoverage) || minCoverage < 0 || minCoverage > 1) {
        console.error("--min-coverage must be between 0 and 1");
        return USAGE;
      }
      const r = buildReport(spec, dir, minCoverage);
      const junit = flag(rest, "--junit");
      const json = flag(rest, "--json");
      // Reports go to paths the CI job names; create their folders so a fresh checkout works.
      if (junit) {
        mkdirSync(dirname(junit), { recursive: true });
        writeFileSync(junit, junitXml(r));
      }
      if (json) {
        mkdirSync(dirname(json), { recursive: true });
        writeFileSync(json, summaryJson(r));
      }
      console.log(
        `${spec.name}: ${r.passed}/${r.traces} traces match, transition coverage ${(r.coverage * 100).toFixed(1)}% (${r.transitionsCovered}/${r.transitionsTotal})`,
      );
      for (const o of r.outcomes.filter((x) => x.failure))
        console.log(`FAIL ${o.file}:${o.line} ${o.name}: ${o.failure}`);
      if (r.failed > 0) return DIVERGES;
      if (!r.coverageOk) {
        console.log(`coverage below the required ${(minCoverage * 100).toFixed(1)}%; uncovered: ${r.uncovered.map((u) => `${u.index}:${u.event}`).join(", ")}`);
        return COVERAGE_LOW;
      }
      return OK;
    }

    case "replay": {
      const dir = flag(rest, "--traces");
      if (!dir) usage();
      if (!existsSync(dir)) {
        console.error(`no such trace directory ${dir}`);
        return USAGE;
      }
      const files = readdirSync(dir).filter((f) => f.endsWith(".jsonl")).sort();
      let total = 0;
      let failures = 0;
      for (const f of files) {
        for (const entry of readTraceFile(spec, readFileSync(join(dir, f), "utf8"))) {
          total++;
          const where = `${f}:${entry.line}`;
          if (entry.error !== undefined || entry.trace === undefined) {
            failures++;
            console.error(`FAIL ${where}: trace error: ${entry.error}`);
            continue;
          }
          const bad = replayTrace(spec, entry.trace);
          if (bad) {
            failures++;
            console.error(`FAIL ${where} (${entry.trace.trace}): ${bad}`);
          }
        }
      }
      console.log(`${total - failures}/${total} traces match`);
      return failures === 0 ? OK : DIVERGES;
    }

    default:
      usage();
  }
}

process.exitCode = main(process.argv.slice(2));
