#!/usr/bin/env node
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { availableParallelism } from "node:os";
import { fileURLToPath } from "node:url";
import { printDoctor, runDoctor } from "./doctor.js";
import { init } from "./init.js";
import { diagnosticOf, githubAnnotation, OUTPUT_FORMATS, OutputFormat } from "./diagnostics.js";
import { build } from "./build.js";
import { runPipeline } from "./pipeline.js";
import { check, CheckResult } from "./check.js";
import { buildIR, irJson } from "./ir.js";
import { runLeanCommand } from "./lean.js";
import { loadSpec, SpecError, Spec } from "./spec.js";
import { randomWalks, readTraceFile, replayTrace, witnessTraces, encodeTrace } from "./traces.js";
import { buildReport, functionalHtml, junitXml, reportHtml, summaryJson } from "./report.js";
import { counterexampleTraces, describeCounterexample, functionalJson, functionalJunit, runFunctionalTests, slowestCases } from "./functional.js";
import { buildOracle, InterpreterOracle, LeanOracle, Oracle, OracleError } from "./oracle.js";
import { ProcessSut, Sut, SutCapabilities } from "./sut.js";
import { ADAPTER_LANGS, AdapterLang, generateAdapter, writeAdapter } from "./adaptergen.js";
import { HttpSut, loadHttpConfig } from "./httpsut.js";
import { COVERAGE_KINDS, exploreTargets, CoverageTracker, metricLines, parseCoverageMins } from "./coverage.js";
import type { Ir } from "./lean.js";
import {
  buildMatrix, checkJson, checkJunit, coverageFromResults, coverageOf, mergeCoverage, matrixCsv, matrixJson, matrixMarkdown,
  proofStatus, type Coverage,
} from "./traceability.js";

// Exit codes (docs/plan/09-generic-gate.md).
const OK = 0;
const SPEC_INVALID = 1;
const INVARIANT_VIOLATED = 2;
const ORACLE_FAILED = 3;
const USAGE = 4;
const DIVERGES = 5;
const ABI_MISMATCH = 6;
const ENV_MISSING = 7;
const COVERAGE_LOW = 8;

// The version in package.json, which sits one directory above dist/cli.js.
function version(): string {
  const pkg = join(dirname(fileURLToPath(import.meta.url)), "..", "package.json");
  return (JSON.parse(readFileSync(pkg, "utf8")) as { version: string }).version;
}

function usage(code = USAGE): never {
  (code === 0 ? console.log : console.error)(`usage:
  gatekeeper init     [dir]                       write a starter spec to <dir>/gatekeeper/ticket.yaml
  gatekeeper doctor                               check that Node, elan and Lean are installed
  gatekeeper --version
  gatekeeper validate <spec.yaml> [--format text|json|github]
  gatekeeper check    <spec.yaml> [--depth N] [--coverage] [--junit out.xml] [--json out.json] [--lean lean] [--coverage]
  gatekeeper traces   <spec.yaml> --out <dir> [--seed N] [--count N] [--length N]
  gatekeeper replay   <spec.yaml> --traces <dir>
  gatekeeper report   <spec.yaml> --traces <dir> [--min-coverage 0..1] [--min-coverage-<kind> 0..1] [--junit out.xml] [--json out.json]
                      [--html out.html]
  gatekeeper trace-matrix <spec.yaml> [--traces <dir>] [--results test.json]... [--lean <dir> [--build]] [--no-check]
                      [--format md|csv|json] [--out file] [--strict]
  gatekeeper adapter  <spec.yaml> --lang node|python|go --out <dir> [--name <Pascal>]
  gatekeeper test     <spec.yaml> (--sut "<command>" | --http <config.yaml>) [--lean lean | --oracle <exe> | --oracle interpreter]
                      [--traces <dir>] [--seed N] [--count N] [--length N] [--no-witnesses] [--min-coverage 0..1] [--min-coverage-<kind> 0..1]
                      [--no-shrink] [--shrink-budget N] [--max-failures N] [--timeout ms] [--case-timeout ms] [--jobs N|auto]
                      [--observe <field,...>] [--reset initial|any]
                      [--junit out.xml] [--json out.json] [--html out.html] [--save-counterexamples <dir>] [--verbose]
  gatekeeper ir       <spec.yaml> [--out <file.json>]
  gatekeeper verify   <spec.yaml> [--depth N]
  gatekeeper lean     <ir.json> --out lean --native native [--no-prove] [--verbose] [--profile] [--json out.json]
  gatekeeper build    <spec.yaml> [--out <dir>] [--java <gatekeeper.yaml> --codegen-cp <classpath>] [--cmake-arg <arg>]... [--check]
  gatekeeper build    [--lean lean] [--native native] [--out build/native] [--target <name>] [--cmake-arg <arg>]...`);
  process.exit(code);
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
  if (r.sampled.length === 0 && !r.depthLimited) parts.push("exhaustive over all parameter values");
  else if (r.sampled.length === 0) parts.push("all parameter values covered at each state explored");
  if (r.sampled.length > 0) parts.push(`sampled: ${r.sampled.map((s) => `${s.event} ${s.sampled} of ${s.total} values`).join("; ")}`);
  if (r.truncated) parts.push("truncated at maxTraces, not exhaustive over states");
  if (r.depthLimited) parts.push(`stopped at depth ${r.depth} with states unexplored, not exhaustive over states`);
  return parts.join(", ");
}

// Runs the bounded check and prints the result. Returns the exit code.
function runCheck(spec: Spec, depth?: number, reports: { junit?: string; json?: string; lean?: string } = {}): number {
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
  if (reports.junit) writeOut(reports.junit, checkJunit(spec, r));
  if (reports.json) writeOut(reports.json, checkJson(spec, r, reports.lean === undefined ? undefined : proofStatus(spec, reports.lean)));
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

function writeOut(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

// `gatekeeper test`: functional testing of a system under test against the Lean model (src/functional.ts).
// Exit 0 pass, 3 oracle unavailable or untrustworthy, 5 the SUT diverges or a trace contradicts the model,
// 6 the oracle was built from a different spec, 8 transition coverage below --min-coverage.
async function runTest(spec: Spec, rest: string[]): Promise<number> {
  const sutCmd = flag(rest, "--sut");
  const httpConfig = flag(rest, "--http");
  if (!sutCmd === !httpConfig) {
    console.error("give exactly one of --sut \"<command>\" and --http <config.yaml>");
    return USAGE;
  }
  const minCoverage = Number(flag(rest, "--min-coverage", "1"));
  if (!Number.isFinite(minCoverage) || minCoverage < 0 || minCoverage > 1) {
    console.error("--min-coverage must be between 0 and 1");
    return USAGE;
  }
  const mins = parseCoverageMins(rest);
  if (typeof mins === "string") {
    console.error(mins);
    return USAGE;
  }
  const timeout = intFlag(rest, "--timeout", 10_000);
  const caseTimeout = intFlag(rest, "--case-timeout", 0);
  const jobsFlag = flag(rest, "--jobs", "1")!;
  let jobs = jobsFlag === "auto" ? Math.max(1, availableParallelism()) : Number(jobsFlag);
  if (!Number.isSafeInteger(jobs) || jobs < 1) {
    console.error("--jobs must be a positive integer or auto");
    return USAGE;
  }
  const verbose = rest.includes("--verbose");
  // Partial observation and reset-by-events (opt-in; for --http they override the config's observe and reset.to).
  const caps: SutCapabilities = {};
  const observeFlag = flag(rest, "--observe");
  if (rest.includes("--observe")) {
    if (!observeFlag || observeFlag.startsWith("--")) {
      console.error("--observe needs a comma-separated list of field names");
      return USAGE;
    }
    caps.observe = observeFlag.split(",").map((x) => x.trim()).filter((x) => x !== "");
  }
  const resetFlag = flag(rest, "--reset");
  if (rest.includes("--reset")) {
    if (resetFlag !== "initial" && resetFlag !== "any") {
      console.error("--reset must be initial or any");
      return USAGE;
    }
    caps.resetsTo = resetFlag;
  }

  let oracle: Oracle;
  const oracleFlag = flag(rest, "--oracle");
  if (oracleFlag === "interpreter") {
    oracle = new InterpreterOracle(spec);
    console.log("oracle: reference interpreter (NOT the proved Lean model; use for local iteration only)");
  } else {
    let exe = oracleFlag;
    if (!exe) {
      const leanDir = flag(rest, "--lean", "lean")!;
      const built = buildOracle(leanDir);
      if (!built.exe) {
        console.error(built.error);
        return ORACLE_FAILED;
      }
      exe = built.exe;
    } else if (!existsSync(exe)) {
      console.error(`no such oracle executable ${exe}`);
      return USAGE;
    }
    oracle = new LeanOracle(spec, exe, timeout);
    const want = buildIR(spec).abiVersion >>> 0;
    let got: number | undefined;
    try {
      got = await oracle.abi();
    } catch (e) {
      console.error(`Lean oracle failed: ${(e as Error).message}`);
      oracle.close();
      return ORACLE_FAILED;
    }
    if (got !== want) {
      console.error(
        `ABI mismatch: the Lean oracle was built from a different spec (oracle 0x${(got ?? 0).toString(16)}, ${spec.name} 0x${want.toString(16)}). ` +
          `Regenerate: gatekeeper ir <spec.yaml> --out <spec.ir.json>, then gatekeeper lean <spec.ir.json> --out <lean dir>`,
      );
      oracle.close();
      return ABI_MISMATCH;
    }
    console.log(`oracle: Lean model ${exe} (abi 0x${want.toString(16).padStart(8, "0")}, proofs checked by lake build)`);
  }

  let suts: Sut[];
  if (httpConfig) {
    try {
      const cfg = loadHttpConfig(spec, httpConfig);
      if (jobs > cfg.maxWorkers) {
        console.log(
          cfg.maxWorkers === 1
            ? `note: --jobs ${jobs} ignored for ${httpConfig}: the service must keep separate state per worker; name one base URL per worker (http.baseUrls) or use {{worker}} in the config to run in parallel`
            : `note: --jobs lowered to ${cfg.maxWorkers}, the number of http.baseUrls`,
        );
        jobs = cfg.maxWorkers;
      }
      suts = Array.from({ length: jobs }, (_, w) => new HttpSut(spec, cfg, timeout, caps, w, { log: verbose && w === 0 ? (l) => console.log(l) : undefined, warn: w === 0 ? undefined : () => undefined }));
    } catch (e) {
      console.error(`invalid HTTP adapter config ${httpConfig}: ${(e as Error).message}`);
      oracle.close();
      return USAGE;
    }
  } else {
    try {
      suts = Array.from({ length: jobs }, (_, w) => new ProcessSut(spec, sutCmd!, timeout, undefined, caps, w));
    } catch (e) {
      console.error(`--observe: ${(e as Error).message}`);
      oracle.close();
      return USAGE;
    }
  }
  const sut = suts[0];
  if (sut.observe) {
    const hidden = spec.fields.map((f) => f.name).filter((n) => !sut.observe!.includes(n));
    console.log(`observing ${sut.observe.join(", ")}; not observed (tracked by the model only): ${hidden.join(", ") || "none"}`);
  }
  if (sut.resetsTo === "initial") console.log("the SUT resets only to the initial state; other start states are reached by events");
  let r;
  try {
    r = await runFunctionalTests(spec, oracle, suts, {
      seed: intFlag(rest, "--seed", 42),
      count: intFlag(rest, "--count", 100),
      length: intFlag(rest, "--length", 20),
      traceDir: flag(rest, "--traces"),
      witnesses: !rest.includes("--no-witnesses"),
      shrink: !rest.includes("--no-shrink"),
      shrinkBudget: intFlag(rest, "--shrink-budget", 500),
      maxFailures: intFlag(rest, "--max-failures", 5),
      caseTimeout,
      minCoverage,
      coverageMins: mins,
      onCase: (o) => {
        if (o.status === "pass") {
          if (verbose) console.log(`pass ${o.name} (${o.steps} steps${o.reachedBy ? `, start state reached by ${o.reachedBy} events` : ""})`);
          return;
        }
        console.log(`${o.status === "trace-error" ? "TRACE ERROR" : o.status === "unreachable" ? "NOT RUN" : "FAIL"} ${o.where ? `${o.where} ` : ""}${o.name}: ${o.failure!.message}`);
        if (o.counterexample) for (const l of describeCounterexample(spec, o.counterexample)) console.log(`  ${l}`);
      },
    });
  } catch (e) {
    if (e instanceof OracleError) {
      console.error(`oracle failure: ${e.message}`);
      return ORACLE_FAILED;
    }
    throw e;
  } finally {
    suts.forEach((x) => x.close());
    oracle.close();
  }

  const junit = flag(rest, "--junit");
  const json = flag(rest, "--json");
  const cxDir = flag(rest, "--save-counterexamples");
  if (junit) writeOut(junit, functionalJunit(spec, r));
  if (json) writeOut(json, functionalJson(spec, r));
  const html = flag(rest, "--html");
  if (html) writeOut(html, functionalHtml(spec, r));
  if (cxDir && r.cases.some((o) => o.counterexample)) {
    const file = join(cxDir, `counterexamples-${spec.name}.jsonl`);
    writeOut(file, counterexampleTraces(spec, r));
    console.log(`wrote minimal counterexamples as trace files to ${file}`);
  }

  console.log(
    `${spec.name}: ${r.passed}/${r.cases.length} cases pass against the ${r.oracle === "lean" ? "Lean" : "interpreter"} oracle` +
      `${r.failed ? `, ${r.failed} fail` : ""}${r.traceErrors ? `, ${r.traceErrors} trace errors` : ""}` +
      `${r.unreachable ? `, ${r.unreachable} not run (start state unreachable from the initial state)` : ""}; ` +
      `transition coverage ${(r.coverage * 100).toFixed(1)}% (${r.transitionsCovered}/${r.transitionsTotal})`,
  );
  const secs = (ms: number) => (ms >= 1000 ? `${(ms / 1000).toFixed(2)} s` : `${ms.toFixed(0)} ms`);
  console.log(`time: ${secs(r.timing.wallMs)} wall, ${r.timing.jobs} ${r.timing.jobs === 1 ? "worker" : "workers"}`);
  const slow = slowestCases(r, 3);
  if (slow.length > 0) console.log(`slowest cases: ${slow.map((o) => `${o.name} ${secs(o.timing!.ms)}`).join(", ")}`);
  for (const l of metricLines(r.metrics)) console.log(l);
  if (r.failed > 0 || r.traceErrors > 0) return DIVERGES;
  if (!r.coverageOk) {
    console.log(`coverage below the required ${(minCoverage * 100).toFixed(1)}%; uncovered: ${r.uncovered.map((u) => `${u.index}:${u.event}`).join(", ")}`);
    return COVERAGE_LOW;
  }
  if (!r.metricsOk) {
    console.log(`coverage below the required minimum for: ${r.metrics.filter((m) => !m.ok).map((m) => m.kind).join(", ")}`);
    return COVERAGE_LOW;
  }
  return OK;
}

// `gatekeeper trace-matrix`: requirement -> rule -> proof -> model check -> passing tests, for auditors.
// Exit 0 normally; with --strict, exit 8 when a requirement is not verified (proved and tested) or a rule names none.
function runTraceMatrix(spec: Spec, rest: string[]): number {
  const format = flag(rest, "--format", "md")!;
  if (!["md", "csv", "json"].includes(format)) {
    console.error("--format must be md, csv or json");
    return USAGE;
  }
  const sources: string[] = [];
  let coverage: Coverage = coverageOf(spec, []);
  let cases = 0;
  let passed = 0;
  const traces = flag(rest, "--traces");
  if (traces) {
    if (!existsSync(traces)) {
      console.error(`no such trace directory ${traces}`);
      return USAGE;
    }
    const r = buildReport(spec, traces, 0);
    coverage = mergeCoverage(coverage, r.traceability);
    cases += r.traces;
    passed += r.passed;
    sources.push(`traces ${traces}`);
  }
  for (const file of repeated(rest, "--results")) {
    try {
      const x = coverageFromResults(spec, file);
      coverage = mergeCoverage(coverage, x.coverage);
      cases += x.cases;
      passed += x.passed;
      sources.push(`results ${file}`);
    } catch (e) {
      console.error(`cannot use --results ${file}: ${(e as Error).message}`);
      return USAGE;
    }
  }
  const lean = flag(rest, "--lean");
  const proof = proofStatus(spec, lean, { build: rest.includes("--build") });
  let checked: CheckResult | undefined;
  if (!rest.includes("--no-check")) checked = check(spec);
  const m = buildMatrix(spec, { proof, check: checked, coverage, tests: { sources, cases, passed, failed: cases - passed } });
  const text = format === "json" ? matrixJson(m) : format === "csv" ? matrixCsv(m) : matrixMarkdown(m);
  const out = flag(rest, "--out");
  if (out) {
    writeOut(out, text);
    console.log(`wrote the traceability matrix for ${spec.name} to ${out}`);
  } else {
    process.stdout.write(text);
  }
  if (rest.includes("--strict")) {
    const open = m.requirements.filter((r) => r.status !== "verified");
    if (open.length || m.untraced.length || m.requirements.length === 0) {
      console.error(
        `not fully traced: ${open.map((r) => `${r.requirement} (${r.status})`).join(", ") || "no requirements declared"}` +
          `${m.untraced.length ? `; ${m.untraced.length} rules name no requirement` : ""}`,
      );
      return COVERAGE_LOW;
    }
  }
  return OK;
}

function main(argv: string[]): number | Promise<number> {
  if (argv[0] === "--version" || argv[0] === "-v" || argv[0] === "version") {
    console.log(version());
    return OK;
  }
  if (argv[0] === "--help" || argv[0] === "-h" || argv[0] === "help") usage(OK);
  if (argv[0] === "doctor") return printDoctor(runDoctor(), version()) ? OK : ENV_MISSING;
  if (argv[0] === "init") {
    const r = init(argv[1] ?? ".");
    for (const l of r.lines) (r.code === OK ? console.log : console.error)(l);
    return r.code;
  }
  if (argv[0] === "lean") {
    // Reads IR JSON (not YAML); the lean owner implements the command and its exit codes.
    return runLeanCommand(argv.slice(1));
  }
  if (argv[0] === "build" && (argv[1] === undefined || argv[1].startsWith("-"))) {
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
  let format: OutputFormat = "text";
  if (cmd === "validate") {
    const f = flag(rest, "--format", "text") as OutputFormat;
    if (!OUTPUT_FORMATS.includes(f)) {
      console.error(`--format must be one of ${OUTPUT_FORMATS.join(", ")}`);
      return USAGE;
    }
    format = f;
  }
  let spec: Spec;
  try {
    spec = loadSpec(specPath);
  } catch (e) {
    if (e instanceof SpecError) {
      const d = diagnosticOf(e);
      if (format === "json") {
        console.log(JSON.stringify({ ok: false, diagnostics: [d] }, null, 2));
      } else if (format === "github") {
        console.log(githubAnnotation(d));
      } else {
        console.error(`invalid: ${e.message}`);
        // On GitHub Actions the error also becomes an inline annotation on the spec file.
        if (process.env.GITHUB_ACTIONS === "true") console.log(githubAnnotation(d));
      }
      return SPEC_INVALID;
    }
    throw e;
  }

  switch (cmd) {
    case "build":
      return runPipeline({
        specPath,
        spec,
        out: flag(rest, "--out", join("build", "gatekeeper", spec.name))!,
        // The installation directory sits one above dist/cli.js.
        root: join(dirname(fileURLToPath(import.meta.url)), ".."),
        javaConfig: flag(rest, "--java"),
        codegenClasspath: flag(rest, "--codegen-cp", process.env.GATEKEEPER_CODEGEN_CP),
        cmakeArgs: repeated(rest, "--cmake-arg"),
        check: rest.includes("--check"),
      });

    case "validate": {
      if (format === "json") {
        console.log(JSON.stringify({ ok: true, spec: spec.name, diagnostics: [], notes: spec.notes }, null, 2));
        return OK;
      }
      console.log(
        `ok: ${spec.name} (${spec.fields.length} fields, ${spec.events.length} events, ${spec.transitions.length} transitions, ${spec.invariants.length} invariants)`,
      );
      for (const n of spec.notes) console.log(`note: ${n}`);
      return OK;
    }

    case "test":
      return runTest(spec, rest);

    case "adapter": {
      // Typed adapter skeleton for `gatekeeper test` (src/adaptergen.ts). Generated files are rewritten; the
      // model file, the team's code, is written only once.
      const lang = flag(rest, "--lang") as AdapterLang | undefined;
      const out = flag(rest, "--out");
      if (!lang || !out) usage();
      if (!ADAPTER_LANGS.includes(lang)) {
        console.error(`--lang must be one of ${ADAPTER_LANGS.join(", ")}${(lang as string) === "java" ? " (Java: the Java generator emits <Name>TestAdapter for your <Name>Model; see docs/plan/11-adapters.md)" : ""}`);
        return USAGE;
      }
      let gen;
      try {
        gen = generateAdapter(JSON.parse(irJson(spec)) as Ir, lang, flag(rest, "--name"));
      } catch (e) {
        console.error(`adapter generation failed: ${(e as Error).message}`);
        return SPEC_INVALID;
      }
      const r = writeAdapter(gen, out);
      for (const f of r.written) console.log(`wrote ${join(out, f)}`);
      for (const f of r.kept) console.log(`kept  ${join(out, f)} (yours; not overwritten)`);
      console.log(`fill in reset, apply and snapshot in the model file, then run:\n  gatekeeper test ${specPath} --sut "${gen.run(out)}"`);
      return OK;
    }

    case "check": {
      const code = runCheck(spec, flag(rest, "--depth") === undefined ? undefined : intFlag(rest, "--depth", 0), {
        junit: flag(rest, "--junit"),
        json: flag(rest, "--json"),
        lean: flag(rest, "--lean"),
      });
      if (code === OK && rest.includes("--coverage")) {
        // What a test suite can reach: targets the bounded exploration cannot hit are dead branches or unreachable values.
        const reach = new Set(exploreTargets(spec).paths.keys());
        for (const kind of COVERAGE_KINDS) {
          const t = new CoverageTracker(spec).targets.filter((x) => x.kind === kind);
          const miss = t.filter((x) => !reach.has(x.id));
          console.log(`${kind}: ${t.length - miss.length}/${t.length} targets reachable${miss.length ? `; unreachable: ${miss.map((x) => x.text).join("; ")}` : ""}`);
        }
      }
      return code;
    }

    case "trace-matrix":
      return runTraceMatrix(spec, rest);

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
      // The digest of the spec file's bytes lets the Java verify goal detect a spec edited after this IR was made.
      const specSha256 = createHash("sha256").update(readFileSync(specPath)).digest("hex");
      const text = irJson(spec, { specSha256 });
      if (out) {
        writeFileSync(out, text);
        console.log(`wrote IR for ${spec.name} to ${out}`);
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
      const mins = parseCoverageMins(rest);
      if (typeof mins === "string") {
        console.error(mins);
        return USAGE;
      }
      const r = buildReport(spec, dir, minCoverage, mins);
      const junit = flag(rest, "--junit");
      const json = flag(rest, "--json");
      // Reports go to paths the CI job names; create their folders so a fresh checkout works.
      if (junit) {
        mkdirSync(dirname(junit), { recursive: true });
        writeFileSync(junit, junitXml(r, spec));
      }
      if (json) {
        mkdirSync(dirname(json), { recursive: true });
        writeFileSync(json, summaryJson(r));
      }
      const html = flag(rest, "--html");
      if (html) writeOut(html, reportHtml(spec, r));
      console.log(
        `${spec.name}: ${r.passed}/${r.traces} traces match, transition coverage ${(r.coverage * 100).toFixed(1)}% (${r.transitionsCovered}/${r.transitionsTotal})`,
      );
      for (const l of metricLines(r.metrics)) console.log(l);
      for (const o of r.outcomes.filter((x) => x.failure))
        console.log(`FAIL ${o.file}:${o.line} ${o.name}: ${o.failure}`);
      if (r.failed > 0) return DIVERGES;
      if (!r.coverageOk) {
        console.log(`coverage below the required ${(minCoverage * 100).toFixed(1)}%; uncovered: ${r.uncovered.map((u) => `${u.index}:${u.event}`).join(", ")}`);
        return COVERAGE_LOW;
      }
      if (!r.metricsOk) {
        console.log(`coverage below the required minimum for: ${r.metrics.filter((m) => !m.ok).map((m) => m.kind).join(", ")}`);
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

Promise.resolve(main(process.argv.slice(2))).then(
  (code) => {
    process.exitCode = code;
  },
  (e) => {
    console.error(e);
    process.exitCode = 1;
  },
);
