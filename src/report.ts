// Conformance report for CI: replays a trace set through the reference interpreter, measures which
// spec transitions the traces exercise, and writes JUnit XML and a JSON summary.
// The trace set is the team's evidence; the report says how much of the spec that evidence covers.
import { readdirSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { Spec } from "./spec.js";
import { SpecError } from "./errors.js";
import { step, initialState, State, Params } from "./interpreter.js";
import { readTraceFile, Trace } from "./traces.js";
import { caseProperties, coverageOf, junitProperties, type Coverage } from "./traceability.js";

export interface TraceOutcome {
  file: string;
  line: number;
  name: string;
  steps: number;
  transitions: number[];
  failure?: string;
}

export interface ReportResult {
  spec: string;
  traceFiles: number;
  traces: number;
  passed: number;
  failed: number;
  transitionsTotal: number;
  transitionsCovered: number;
  uncovered: { index: number; event: string }[];
  coverage: number;
  minCoverage: number;
  coverageOk: boolean;
  outcomes: TraceOutcome[];
  // Per transition and invariant: ids, requirements and how many passing traces exercised them.
  traceability: Coverage;
}

// Replays one trace, recording the transition index of every applied step.
export function replayRecording(spec: Spec, t: Trace): { transitions: number[]; failure?: string } {
  const transitions: number[] = [];
  let state: State = t.init;
  for (let i = 0; i < t.steps.length; i++) {
    const s = t.steps[i];
    let r;
    try {
      r = step(spec, state, s.event, s.params as Params);
    } catch (e) {
      if (e instanceof SpecError) return { transitions, failure: `step ${i} ${s.event}: [${e.rule}] ${e.message}` };
      throw e;
    }
    if (r.applied) transitions.push(r.transition);
    if (r.applied !== s.expect.applied) {
      return { transitions, failure: `step ${i} ${s.event}: applied is ${r.applied}, expected ${s.expect.applied}` };
    }
    for (const f of spec.fields) {
      if (r.next[f.name] !== s.expect.state[f.name]) {
        return {
          transitions,
          failure: `step ${i} ${s.event}: ${f.name} is ${String(r.next[f.name])}, expected ${String(s.expect.state[f.name])}`,
        };
      }
    }
    state = r.next;
  }
  return { transitions };
}

export function buildReport(spec: Spec, traceDir: string, minCoverage: number): ReportResult {
  if (!existsSync(traceDir)) throw new Error(`no such trace directory ${traceDir}`);
  const files = readdirSync(traceDir).filter((f) => f.endsWith(".jsonl")).sort();
  const outcomes: TraceOutcome[] = [];
  const covered = new Set<number>();
  for (const f of files) {
    const entries = readTraceFile(spec, readFileSync(join(traceDir, f), "utf8"));
    for (const entry of entries) {
      if (entry.trace === undefined) {
        outcomes.push({ file: f, line: entry.line, name: `${f}:${entry.line}`, steps: 0, transitions: [], failure: entry.error });
        continue;
      }
      const rec = replayRecording(spec, entry.trace);
      rec.transitions.forEach((t) => covered.add(t));
      outcomes.push({
        file: f,
        line: entry.line,
        name: entry.trace.trace,
        steps: entry.trace.steps.length,
        transitions: rec.transitions,
        failure: rec.failure,
      });
    }
  }
  const total = spec.transitions.length;
  const coverage = total === 0 ? 1 : covered.size / total;
  return {
    spec: spec.name,
    traceFiles: files.length,
    traces: outcomes.length,
    passed: outcomes.filter((o) => !o.failure).length,
    failed: outcomes.filter((o) => o.failure).length,
    transitionsTotal: total,
    transitionsCovered: covered.size,
    uncovered: spec.transitions.filter((t) => !covered.has(t.index)).map((t) => ({ index: t.index, event: t.event })),
    coverage,
    minCoverage,
    coverageOk: coverage + 1e-12 >= minCoverage,
    outcomes,
    traceability: coverageOf(
      spec,
      outcomes.map((o) => ({ passed: !o.failure, steps: o.steps, transitions: o.transitions })),
    ),
  };
}

function xmlEscape(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

// JUnit XML: one testcase per trace, plus one for transition coverage against the threshold.
export function junitXml(r: ReportResult, spec?: Spec): string {
  const cases: string[] = [];
  for (const o of r.outcomes) {
    const id = `${o.file}:${o.line} ${o.name}`;
    const props = spec ? junitProperties(caseProperties(spec, o.transitions)) : "";
    const open = `    <testcase classname="gatekeeper.${xmlEscape(r.spec)}" name="${xmlEscape(id)}"`;
    const failure = o.failure === undefined ? "" : `<failure message="${xmlEscape(o.failure)}"/>`;
    cases.push(!props && !failure ? `${open}/>` : `${open}>${props ? `\n${props}\n    ` : ""}${failure}</testcase>`);
  }
  const pct = (r.coverage * 100).toFixed(1);
  const covMsg = `transition coverage ${pct}% (${r.transitionsCovered}/${r.transitionsTotal}), required ${(r.minCoverage * 100).toFixed(1)}%; uncovered: ${r.uncovered.map((u) => `${u.index}:${u.event}`).join(", ") || "none"}`;
  cases.push(
    r.coverageOk
      ? `    <testcase classname="gatekeeper.${xmlEscape(r.spec)}" name="transition-coverage"/>`
      : `    <testcase classname="gatekeeper.${xmlEscape(r.spec)}" name="transition-coverage"><failure message="${xmlEscape(covMsg)}"/></testcase>`,
  );
  const failures = r.failed + (r.coverageOk ? 0 : 1);
  return [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<testsuite name="gatekeeper.${xmlEscape(r.spec)}" tests="${r.outcomes.length + 1}" failures="${failures}">`,
    ...cases,
    `</testsuite>`,
    "",
  ].join("\n");
}

export function summaryJson(r: ReportResult): string {
  return JSON.stringify(
    {
      spec: r.spec,
      traceFiles: r.traceFiles,
      traces: r.traces,
      passed: r.passed,
      failed: r.failed,
      transitions: { total: r.transitionsTotal, covered: r.transitionsCovered, uncovered: r.uncovered },
      coverage: Number(r.coverage.toFixed(6)),
      minCoverage: r.minCoverage,
      coverageOk: r.coverageOk,
      failures: r.outcomes.filter((o) => o.failure).map((o) => ({ file: o.file, line: o.line, message: o.failure })),
      traceability: r.traceability,
    },
    null,
    2,
  ) + "\n";
}
