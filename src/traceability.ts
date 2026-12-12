// Traceability for regulated work: requirement -> rule (transition or invariant) -> proof -> passing tests.
//
// Spec authors tag transitions and invariants with an `id`, `requirements` and a `description` (src/spec.ts).
// This module turns that metadata plus the evidence Gatekeeper already produces into per-rule records:
//   - proof: the Lean theorems that cover a rule, and whether the generated proofs in a Lean directory are
//     current for the spec and have been checked by `lake build`;
//   - model check: whether the bounded checker reached the transition / found the invariant violated;
//   - tests: how many passing cases and steps exercised each transition, and how many passing steps put
//     each invariant at risk (applied a transition that writes a field the invariant reads).
// The records feed the JSON and JUnit reports of check, report and test, and `gatekeeper trace-matrix`.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { BUILD_OK, lakeBuild } from "./build.js";
import type { CheckResult } from "./check.js";
import type { Expr } from "./expr.js";
import { buildIR } from "./ir.js";
import { generateLean, toPascal, type Ir } from "./lean.js";
import type { Invariant, Spec, Transition } from "./spec.js";

// ---- labels and properties -----------------------------------------------------------------------

export function transitionKey(t: Transition): string {
  return `t${t.index}:${t.event}`;
}

// The id when the author gave one, otherwise a stable positional name.
export function transitionLabel(t: Transition): string {
  return t.id ?? transitionKey(t);
}

export function invariantLabel(i: Invariant): string {
  return i.id ?? i.name;
}

export function hasTraceMetadata(spec: Spec): boolean {
  const any = (m: { id?: string; requirements: string[]; description?: string }): boolean =>
    m.id !== undefined || m.requirements.length > 0 || m.description !== undefined;
  return spec.transitions.some(any) || spec.invariants.some(any);
}

function xmlEscape(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

// A JUnit <properties> element, or "" when there is nothing to say.
export function junitProperties(props: [string, string][], indent = "      "): string {
  if (props.length === 0) return "";
  return [
    `${indent}<properties>`,
    ...props.map(([n, v]) => `${indent}  <property name="${xmlEscape(n)}" value="${xmlEscape(v)}"/>`),
    `${indent}</properties>`,
  ].join("\n");
}

// Fields an expression reads.
export function fieldsRead(e: Expr, out = new Set<string>()): Set<string> {
  switch (e.k) {
    case "ref":
      if (e.scope === "field") out.add(e.name);
      break;
    case "un":
      fieldsRead(e.e, out);
      break;
    case "bin":
      fieldsRead(e.l, out);
      fieldsRead(e.r, out);
      break;
    case "in":
      fieldsRead(e.e, out);
      e.items.forEach((x) => fieldsRead(x, out));
      break;
    case "cond":
      fieldsRead(e.c, out);
      fieldsRead(e.a, out);
      fieldsRead(e.b, out);
      break;
    default:
      break;
  }
  return out;
}

// For each invariant (by position), the transitions that write a field it reads: the steps that can break it.
export function invariantRisk(spec: Spec): Set<number>[] {
  return spec.invariants.map((inv) => {
    const reads = fieldsRead(inv.expr);
    return new Set(spec.transitions.filter((t) => t.set.some((s) => reads.has(s.field))).map((t) => t.index));
  });
}

// JUnit properties for one executed case: the transitions it exercised, the invariants it put at risk,
// and the requirements behind them.
export function caseProperties(spec: Spec, transitions: number[]): [string, string][] {
  const used = [...new Set(transitions)].sort((a, b) => a - b);
  const risk = invariantRisk(spec);
  const props: [string, string][] = [];
  const reqs = new Set<string>();
  for (const i of used) {
    const t = spec.transitions[i];
    props.push(["transition", transitionLabel(t)]);
    t.requirements.forEach((r) => reqs.add(r));
  }
  spec.invariants.forEach((inv, k) => {
    if (used.some((i) => risk[k].has(i))) {
      props.push(["invariant", invariantLabel(inv)]);
      inv.requirements.forEach((r) => reqs.add(r));
    }
  });
  for (const r of [...reqs].sort()) props.push(["requirement", r]);
  return props;
}

// ---- test coverage --------------------------------------------------------------------------------

// One executed case (a replayed trace or a functional test case).
export interface RunEvidence {
  passed: boolean;
  steps: number; // events sent, applied or not
  transitions: number[]; // applied transition indices, in order
}

export interface TransitionCoverage {
  index: number;
  event: string;
  key: string;
  id?: string;
  requirements: string[];
  description?: string;
  cases: number; // passing cases that apply it at least once
  steps: number; // applications of it in passing cases
}

export interface InvariantCoverage {
  name: string;
  id?: string;
  requirements: string[];
  description?: string;
  // Every state of a passing case equals the model's state; statesChecked counts those states (one per step
  // plus the initial state of each case).
  statesChecked: number;
  cases: number; // passing cases with at least one step that can break it
  steps: number; // steps in passing cases that applied a transition writing a field it reads
}

export interface Coverage {
  transitions: TransitionCoverage[];
  invariants: InvariantCoverage[];
}

export function coverageOf(spec: Spec, runs: RunEvidence[]): Coverage {
  const risk = invariantRisk(spec);
  const transitions: TransitionCoverage[] = spec.transitions.map((t) => ({
    index: t.index,
    event: t.event,
    key: transitionKey(t),
    ...(t.id !== undefined ? { id: t.id } : {}),
    requirements: [...t.requirements],
    ...(t.description !== undefined ? { description: t.description } : {}),
    cases: 0,
    steps: 0,
  }));
  const invariants: InvariantCoverage[] = spec.invariants.map((i) => ({
    name: i.name,
    ...(i.id !== undefined ? { id: i.id } : {}),
    requirements: [...i.requirements],
    ...(i.description !== undefined ? { description: i.description } : {}),
    statesChecked: 0,
    cases: 0,
    steps: 0,
  }));
  for (const run of runs.filter((r) => r.passed)) {
    for (const i of new Set(run.transitions)) transitions[i].cases++;
    for (const i of run.transitions) transitions[i].steps++;
    invariants.forEach((cov, k) => {
      cov.statesChecked += run.steps + 1;
      const n = run.transitions.filter((i) => risk[k].has(i)).length;
      cov.steps += n;
      if (n > 0) cov.cases++;
    });
  }
  return { transitions, invariants };
}

// Adds the counts of `b` into `a` (same spec).
export function mergeCoverage(a: Coverage, b: Coverage): Coverage {
  return {
    transitions: a.transitions.map((t, i) => ({ ...t, cases: t.cases + b.transitions[i].cases, steps: t.steps + b.transitions[i].steps })),
    invariants: a.invariants.map((v, i) => ({
      ...v,
      statesChecked: v.statesChecked + b.invariants[i].statesChecked,
      cases: v.cases + b.invariants[i].cases,
      steps: v.steps + b.invariants[i].steps,
    })),
  };
}

// ---- proof status ---------------------------------------------------------------------------------

// proved: the Lean files in the directory are exactly what the spec generates and `lake build` has checked
//         them (compiled Proofs.olean newer than Proofs.lean, or --build succeeded);
// generated: current, but not built since they last changed;
// stale: the files differ from what the spec generates now (regenerate with `gatekeeper ir` + `gatekeeper lean`);
// missing: no generated proofs in the directory;  failed: `lake build` failed or a proof uses sorry/admit;
// not-checked: no Lean directory was given.
export type ProofState = "proved" | "generated" | "stale" | "missing" | "failed" | "not-checked";

export interface ProofStatus {
  state: ProofState;
  leanDir?: string;
  detail: string;
  transitions: string[][]; // theorem names per transition index
  invariants: string[][]; // theorem names per invariant position
}

// The Lean theorems that establish each rule: an invariant holds initially and is preserved by every event;
// a transition is covered by its event's preservation theorem and the disjointness theorems it takes part in.
export function theoremsOf(spec: Spec): { transitions: string[][]; invariants: string[][] } {
  const out = generateLean(JSON.parse(JSON.stringify(buildIR(spec))) as Ir);
  const preserve = out.obligations.filter((o) => o.kind === "preserve").map((o) => o.id);
  const disjoint = out.obligations.filter((o) => o.kind === "disjoint");
  const transitions = spec.transitions.map((t) => [
    `preserves_${t.event.replace(/-/g, "_")}`,
    ...disjoint.filter((o) => new RegExp(`_t${t.index}(_|$)`).test(o.id)).map((o) => o.id),
  ]);
  const invariants = spec.invariants.map(() => ["initial_holds", ...preserve]);
  return { transitions, invariants };
}

const norm = (s: string): string => s.replace(/\r\n/g, "\n");

export function proofStatus(spec: Spec, leanDir: string | undefined, opts: { build?: boolean } = {}): ProofStatus {
  const thm = theoremsOf(spec);
  const base = { transitions: thm.transitions, invariants: thm.invariants };
  if (leanDir === undefined) return { state: "not-checked", detail: "no Lean directory given (--lean)", ...base };
  const dir = resolve(leanDir);
  const mod = toPascal(spec.name);
  const gen = generateLean(JSON.parse(JSON.stringify(buildIR(spec))) as Ir);
  const proofsPath = join(dir, "Gatekeeper", mod, "Proofs.lean");
  if (!existsSync(proofsPath)) {
    return { state: "missing", leanDir, detail: `${proofsPath} does not exist; run gatekeeper lean`, ...base };
  }
  for (const f of ["Model.lean", "Proofs.lean"]) {
    const want = gen.files.get(`lean/Gatekeeper/${mod}/${f}`);
    const path = join(dir, "Gatekeeper", mod, f);
    if (want === undefined || !existsSync(path) || norm(readFileSync(path, "utf8")) !== norm(want)) {
      return {
        state: "stale",
        leanDir,
        detail: `${path} does not match the spec; regenerate with gatekeeper ir and gatekeeper lean`,
        ...base,
      };
    }
  }
  if (/\b(sorry|admit)\b/.test(readFileSync(proofsPath, "utf8"))) {
    return { state: "failed", leanDir, detail: `${proofsPath} contains sorry or admit`, ...base };
  }
  if (opts.build) {
    const r = lakeBuild(dir);
    if (r.code === BUILD_OK) return { state: "proved", leanDir, detail: "lake build checked every proof", ...base };
    return { state: "failed", leanDir, detail: r.message.split("\n").slice(0, 20).join("\n"), ...base };
  }
  const olean = join(dir, ".lake", "build", "lib", "lean", "Gatekeeper", mod, "Proofs.olean");
  if (existsSync(olean)) {
    // `lake build --no-build` exits 0 only when every target, Proofs included, is already built from the
    // current sources; it checks content hashes, so regenerating identical files does not count as a change.
    const r = spawnSync("lake", ["build", "Gatekeeper", "--no-build"], { cwd: dir, encoding: "utf8" });
    const lakeMissing = (r.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
    const built = lakeMissing ? statSync(olean).mtimeMs >= statSync(proofsPath).mtimeMs : r.status === 0;
    if (built) return { state: "proved", leanDir, detail: "proofs are current and were checked by lake build", ...base };
  }
  return {
    state: "generated",
    leanDir,
    detail: "proofs are current but not built since they changed; run lake build (or pass --build)",
    ...base,
  };
}

// ---- model check status ---------------------------------------------------------------------------

export type CheckState = "ok" | "violated" | "unreached" | "not-checked";

export function transitionCheckState(r: CheckResult | undefined, index: number): CheckState {
  if (!r) return "not-checked";
  return r.fired[index] > 0 ? "ok" : "unreached";
}

export function invariantCheckState(r: CheckResult | undefined, name: string): CheckState {
  if (!r) return "not-checked";
  return r.violation?.invariant === name ? "violated" : r.violation ? "not-checked" : "ok";
}

// ---- the traceability matrix ----------------------------------------------------------------------

export interface MatrixItem {
  kind: "transition" | "invariant";
  key: string; // t<index>:<event> or the invariant name
  id?: string;
  description?: string;
  requirements: string[];
  proof: ProofState;
  theorems: string[];
  modelCheck: CheckState;
  tested: { cases: number; steps: number };
}

export type RequirementStatus = "verified" | "proved-untested" | "tested-unproved" | "open";

export interface MatrixRequirement {
  requirement: string;
  status: RequirementStatus;
  items: MatrixItem[];
}

export interface Matrix {
  spec: string;
  abiVersion: string;
  proof: { state: ProofState; leanDir?: string; detail: string };
  modelCheck?: { ok: boolean; statesExplored: number; depth: number; exhaustive: boolean; violation?: string };
  tests: { sources: string[]; cases: number; passed: number; failed: number };
  requirements: MatrixRequirement[];
  // Rules that name no requirement: an auditor sees them as unexplained behaviour.
  untraced: MatrixItem[];
}

export interface MatrixInput {
  proof: ProofStatus;
  check?: CheckResult;
  coverage: Coverage;
  tests: { sources: string[]; cases: number; passed: number; failed: number };
}

function itemStatus(items: MatrixItem[]): RequirementStatus {
  const proved = items.every((i) => i.proof === "proved");
  const tested = items.every((i) => i.tested.steps > 0);
  return proved && tested ? "verified" : proved ? "proved-untested" : tested ? "tested-unproved" : "open";
}

export function buildMatrix(spec: Spec, input: MatrixInput): Matrix {
  const items: MatrixItem[] = [
    ...spec.transitions.map((t) => {
      const cov = input.coverage.transitions[t.index];
      return {
        kind: "transition" as const,
        key: transitionKey(t),
        ...(t.id !== undefined ? { id: t.id } : {}),
        ...(t.description !== undefined ? { description: t.description } : {}),
        requirements: [...t.requirements],
        proof: input.proof.state,
        theorems: input.proof.transitions[t.index],
        modelCheck: transitionCheckState(input.check, t.index),
        tested: { cases: cov.cases, steps: cov.steps },
      };
    }),
    ...spec.invariants.map((inv, k) => {
      const cov = input.coverage.invariants[k];
      return {
        kind: "invariant" as const,
        key: inv.name,
        ...(inv.id !== undefined ? { id: inv.id } : {}),
        ...(inv.description !== undefined ? { description: inv.description } : {}),
        requirements: [...inv.requirements],
        proof: input.proof.state,
        theorems: input.proof.invariants[k],
        modelCheck: invariantCheckState(input.check, inv.name),
        tested: { cases: cov.cases, steps: cov.steps },
      };
    }),
  ];
  const reqs = [...new Set(items.flatMap((i) => i.requirements))].sort();
  const ir = buildIR(spec);
  const c = input.check;
  return {
    spec: spec.name,
    abiVersion: `0x${(ir.abiVersion >>> 0).toString(16).padStart(8, "0")}`,
    proof: { state: input.proof.state, ...(input.proof.leanDir ? { leanDir: input.proof.leanDir } : {}), detail: input.proof.detail },
    ...(c
      ? {
          modelCheck: {
            ok: c.ok,
            statesExplored: c.statesExplored,
            depth: c.depth,
            exhaustive: c.exhaustive,
            ...(c.violation ? { violation: c.violation.message } : {}),
          },
        }
      : {}),
    tests: input.tests,
    requirements: reqs.map((r) => {
      const its = items.filter((i) => i.requirements.includes(r));
      return { requirement: r, status: itemStatus(its), items: its };
    }),
    untraced: items.filter((i) => i.requirements.length === 0),
  };
}

const itemName = (i: MatrixItem): string => (i.id ? `${i.id} (${i.key})` : i.key);

export function matrixJson(m: Matrix): string {
  return JSON.stringify(m, null, 2) + "\n";
}

function csvCell(s: string): string {
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function matrixCsv(m: Matrix): string {
  const head = ["requirement", "status", "kind", "id", "rule", "proof", "theorems", "model_check", "tested_cases", "tested_steps"];
  const row = (req: string, status: string, i: MatrixItem): string[] => [
    req,
    status,
    i.kind,
    i.id ?? "",
    i.key,
    i.proof,
    i.theorems.join(" "),
    i.modelCheck,
    String(i.tested.cases),
    String(i.tested.steps),
  ];
  const rows = [
    ...m.requirements.flatMap((r) => r.items.map((i) => row(r.requirement, r.status, i))),
    ...m.untraced.map((i) => row("", "untraced", i)),
  ];
  return [head, ...rows].map((r) => r.map(csvCell).join(",")).join("\n") + "\n";
}

function mdCell(s: string): string {
  return s.replace(/\|/g, "\\|").replace(/\s+/g, " ");
}

export function matrixMarkdown(m: Matrix): string {
  const out: string[] = [];
  out.push(`# Requirements traceability: ${m.spec}`, "");
  out.push(`- abiVersion: \`${m.abiVersion}\``);
  out.push(`- Lean proofs: **${m.proof.state}**${m.proof.leanDir ? ` (${mdCell(m.proof.leanDir)})` : ""}: ${mdCell(m.proof.detail)}`);
  if (m.modelCheck) {
    out.push(
      `- bounded model check: **${m.modelCheck.ok ? "ok" : "failed"}**, ${m.modelCheck.statesExplored} states to depth ${m.modelCheck.depth}` +
        `${m.modelCheck.exhaustive ? ", exhaustive" : ", not exhaustive"}${m.modelCheck.violation ? `: ${mdCell(m.modelCheck.violation)}` : ""}`,
    );
  } else {
    out.push(`- bounded model check: not run`);
  }
  out.push(
    `- tests: ${m.tests.passed}/${m.tests.cases} passing cases` +
      `${m.tests.sources.length ? ` from ${m.tests.sources.map(mdCell).join(", ")}` : " (no evidence given: --traces or --results)"}`,
    "",
  );
  out.push("| Requirement | Status | Rule | Kind | Proof | Theorems | Model check | Tested (cases / steps) |");
  out.push("|---|---|---|---|---|---|---|---|");
  const line = (req: string, status: string, i: MatrixItem): string =>
    `| ${mdCell(req)} | ${status} | ${mdCell(itemName(i))} | ${i.kind} | ${i.proof} | ${mdCell(i.theorems.join(", "))} | ${i.modelCheck} | ${i.tested.cases} / ${i.tested.steps} |`;
  for (const r of m.requirements) for (const i of r.items) out.push(line(r.requirement, r.status, i));
  if (m.requirements.length === 0) out.push("| (none declared) | | | | | | | |");
  out.push("");
  if (m.untraced.length) {
    out.push("## Rules without a requirement", "");
    out.push("| Rule | Kind | Proof | Model check | Tested (cases / steps) |");
    out.push("|---|---|---|---|---|");
    for (const i of m.untraced) out.push(`| ${mdCell(itemName(i))} | ${i.kind} | ${i.proof} | ${i.modelCheck} | ${i.tested.cases} / ${i.tested.steps} |`);
    out.push("");
  }
  return out.join("\n");
}

// Reads the `traceability` section of a `gatekeeper test --json` or `gatekeeper report --json` file as coverage.
export function coverageFromResults(spec: Spec, file: string): { coverage: Coverage; cases: number; passed: number; failed: number } {
  const doc = JSON.parse(readFileSync(file, "utf8")) as {
    spec?: string;
    cases?: number;
    traces?: number;
    passed?: number;
    failed?: number;
    traceErrors?: number;
    traceability?: { transitions?: Partial<TransitionCoverage>[]; invariants?: Partial<InvariantCoverage>[] };
  };
  if (doc.spec !== spec.name) throw new Error(`${file} is a report for spec ${String(doc.spec)}, not ${spec.name}`);
  const tr = doc.traceability;
  if (!tr || !Array.isArray(tr.transitions) || !Array.isArray(tr.invariants)) {
    throw new Error(`${file} has no traceability section; regenerate it with this version of gatekeeper`);
  }
  const base = coverageOf(spec, []);
  const byKey = new Map(tr.transitions.map((t) => [t.key, t]));
  const byName = new Map(tr.invariants.map((i) => [i.name, i]));
  const coverage: Coverage = {
    transitions: base.transitions.map((t) => {
      const x = byKey.get(t.key);
      return { ...t, cases: Number(x?.cases ?? 0), steps: Number(x?.steps ?? 0) };
    }),
    invariants: base.invariants.map((i) => {
      const x = byName.get(i.name);
      return { ...i, statesChecked: Number(x?.statesChecked ?? 0), cases: Number(x?.cases ?? 0), steps: Number(x?.steps ?? 0) };
    }),
  };
  const cases = Number(doc.cases ?? doc.traces ?? 0);
  const passed = Number(doc.passed ?? 0);
  return { coverage, cases, passed, failed: cases - passed };
}

// ---- reports for `gatekeeper check` ----------------------------------------------------------------

export function checkJson(spec: Spec, r: CheckResult, proof?: ProofStatus): string {
  return (
    JSON.stringify(
      {
        spec: spec.name,
        ok: r.ok,
        statesExplored: r.statesExplored,
        depth: r.depth,
        exhaustive: r.exhaustive,
        truncated: r.truncated,
        ...(r.violation ? { violation: { kind: r.violation.kind, invariant: r.violation.invariant, message: r.violation.message } } : {}),
        ...(proof ? { proof: { state: proof.state, detail: proof.detail } } : {}),
        transitions: spec.transitions.map((t) => ({
          key: transitionKey(t),
          ...(t.id !== undefined ? { id: t.id } : {}),
          requirements: t.requirements,
          ...(t.description !== undefined ? { description: t.description } : {}),
          modelCheck: transitionCheckState(r, t.index),
          fired: r.fired[t.index],
          ...(proof ? { theorems: proof.transitions[t.index] } : {}),
        })),
        invariants: spec.invariants.map((i, k) => ({
          name: i.name,
          ...(i.id !== undefined ? { id: i.id } : {}),
          requirements: i.requirements,
          ...(i.description !== undefined ? { description: i.description } : {}),
          modelCheck: invariantCheckState(r, i.name),
          statesChecked: r.statesExplored,
          ...(proof ? { theorems: proof.invariants[k] } : {}),
        })),
      },
      null,
      2,
    ) + "\n"
  );
}

// One testcase per invariant (fails when violated) and per transition (fails when never reached).
export function checkJunit(spec: Spec, r: CheckResult): string {
  const cls = `gatekeeper.check.${xmlEscape(spec.name)}`;
  const cases: string[] = [];
  const add = (name: string, props: [string, string][], failure?: string): void => {
    const p = junitProperties(props);
    const body = `${p ? `\n${p}\n    ` : ""}${failure ? `<failure message="${xmlEscape(failure)}"/>` : ""}`;
    cases.push(body ? `    <testcase classname="${cls}" name="${xmlEscape(name)}">${body}</testcase>` : `    <testcase classname="${cls}" name="${xmlEscape(name)}"/>`);
  };
  const metaProps = (m: { id?: string; requirements: string[] }): [string, string][] => [
    ...(m.id ? ([["id", m.id]] as [string, string][]) : []),
    ...m.requirements.map((q) => ["requirement", q] as [string, string]),
  ];
  for (const i of spec.invariants) {
    const bad = r.violation?.invariant === i.name;
    add(`invariant ${invariantLabel(i)}`, [["kind", "invariant"], ["rule", i.name], ...metaProps(i), ["states-checked", String(r.statesExplored)]], bad ? r.violation!.message : undefined);
  }
  for (const t of spec.transitions) {
    const fired = r.fired[t.index];
    add(`transition ${transitionLabel(t)}`, [["kind", "transition"], ["rule", transitionKey(t)], ...metaProps(t), ["fired", String(fired)]], fired > 0 || !r.ok ? undefined : `transition never applies within depth ${r.depth}`);
  }
  const failures = spec.invariants.filter((i) => r.violation?.invariant === i.name).length + spec.transitions.filter((t) => r.ok && r.fired[t.index] === 0).length;
  return [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<testsuite name="${cls}" tests="${cases.length}" failures="${failures}">`,
    ...cases,
    `</testsuite>`,
    "",
  ].join("\n");
}
