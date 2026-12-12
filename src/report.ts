// Conformance report for CI: replays a trace set through the reference interpreter, measures which
// spec transitions the traces exercise, and writes JUnit XML and a JSON summary.
// The trace set is the team's evidence; the report says how much of the spec that evidence covers.
import { readdirSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { Spec } from "./spec.js";
import { SpecError } from "./errors.js";
import { step, initialState, State, Params } from "./interpreter.js";
import { readTraceFile, Trace, TraceStep } from "./traces.js";
import type { CaseOutcome, FunctionalResult } from "./functional.js";
import type { Value } from "./expr.js";
import { CoverageMins, CoverageTracker, coverageMetrics, exploreTargets, Metric, metricsJson, metricsJunit } from "./coverage.js";
import { caseProperties, coverageOf, junitProperties, type Coverage } from "./traceability.js";

export interface TraceOutcome {
  file: string;
  line: number;
  name: string;
  steps: number;
  transitions: number[];
  failure?: string;
  // For a trace that diverges from the model: its steps, the step that diverges, and what the model gave there.
  detail?: ReplayDetail;
}

export interface ReplayDetail {
  init: State;
  steps: TraceStep[];
  failedStep: number;
  actual?: { applied: boolean; state: State };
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
  // Guard, MC/DC, rejection, invariant and value coverage (src/coverage.ts); only --min-coverage-<kind> gates them.
  metrics: Metric[];
  metricsOk: boolean;
}

// Replays one trace, recording the transition index of every applied step.
export function replayRecording(spec: Spec, t: Trace): { transitions: number[]; failure?: string; failedStep?: number; detail?: ReplayDetail } {
  const transitions: number[] = [];
  let state: State = t.init;
  for (let i = 0; i < t.steps.length; i++) {
    const s = t.steps[i];
    const detail = (actual?: { applied: boolean; state: State }): ReplayDetail => ({ init: t.init, steps: t.steps.slice(0, i + 1), failedStep: i, actual });
    let r;
    try {
      r = step(spec, state, s.event, s.params as Params);
    } catch (e) {
      if (e instanceof SpecError) return { transitions, failedStep: i, failure: `step ${i} ${s.event}: [${e.rule}] ${e.message}`, detail: detail() };
      throw e;
    }
    if (r.applied) transitions.push(r.transition);
    const actual = { applied: r.applied, state: r.next };
    if (r.applied !== s.expect.applied) {
      return { transitions, failedStep: i, failure: `step ${i} ${s.event}: applied is ${r.applied}, expected ${s.expect.applied}`, detail: detail(actual) };
    }
    for (const f of spec.fields) {
      if (r.next[f.name] !== s.expect.state[f.name]) {
        return {
          transitions,
          failedStep: i,
          failure: `step ${i} ${s.event}: ${f.name} is ${String(r.next[f.name])}, expected ${String(s.expect.state[f.name])}`,
          detail: detail(actual),
        };
      }
    }
    state = r.next;
  }
  return { transitions };
}

export function buildReport(spec: Spec, traceDir: string, minCoverage: number, mins: CoverageMins = {}): ReportResult {
  if (!existsSync(traceDir)) throw new Error(`no such trace directory ${traceDir}`);
  const files = readdirSync(traceDir).filter((f) => f.endsWith(".jsonl")).sort();
  const outcomes: TraceOutcome[] = [];
  const covered = new Set<number>();
  const tracker = new CoverageTracker(spec);
  for (const f of files) {
    const entries = readTraceFile(spec, readFileSync(join(traceDir, f), "utf8"));
    for (const entry of entries) {
      if (entry.trace === undefined) {
        outcomes.push({ file: f, line: entry.line, name: `${f}:${entry.line}`, steps: 0, transitions: [], failure: entry.error });
        continue;
      }
      const rec = replayRecording(spec, entry.trace);
      rec.transitions.forEach((t) => covered.add(t));
      tracker.observeTrace(entry.trace.init, entry.trace.steps, rec.failedStep);
      outcomes.push({
        file: f,
        line: entry.line,
        name: entry.trace.trace,
        steps: entry.trace.steps.length,
        transitions: rec.transitions,
        failure: rec.failure,
        detail: rec.detail,
      });
    }
  }
  const total = spec.transitions.length;
  const coverage = total === 0 ? 1 : covered.size / total;
  const metrics = coverageMetrics(tracker, new Set(exploreTargets(spec).paths.keys()), mins);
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
    metrics,
    metricsOk: metrics.every((m) => m.ok),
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
  cases.push(...metricsJunit(r.metrics, `gatekeeper.${xmlEscape(r.spec)}`));
  const failures = r.failed + (r.coverageOk ? 0 : 1) + r.metrics.filter((m) => !m.ok).length;
  return [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<testsuite name="gatekeeper.${xmlEscape(r.spec)}" tests="${r.outcomes.length + 1 + r.metrics.length}" failures="${failures}">`,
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
      coverageMeasures: metricsJson(r.metrics),
      failures: r.outcomes.filter((o) => o.failure).map((o) => ({ file: o.file, line: o.line, message: o.failure })),
      traceability: r.traceability,
    },
    null,
    2,
  ) + "\n";
}

// ---- HTML report ----------------------------------------------------------------------------------
// One self-contained file for people: inline CSS, no scripts, no external assets, every piece of text escaped.
// The same renderer serves `report` (trace replay; expected = the trace file, actual = the model) and `test`
// (functional testing; expected = the oracle, actual = the system under test).

interface HtmlRow {
  label: string;
  call: string;
  applied?: boolean;
  state?: State;
  kind: "start" | "step" | "expected" | "actual";
  // Cells that differ from this row are marked (the actual row against the expected one).
  against?: { applied?: boolean; state?: State };
}

interface HtmlCase {
  name: string;
  where?: string;
  source?: string;
  status: "pass" | "fail" | "trace-error" | "unreachable";
  steps: number;
  message?: string;
  note?: string;
  rows?: HtmlRow[];
}

interface HtmlModel {
  title: string;
  kind: string;
  facts: [string, string][];
  ok: boolean;
  verdict: string;
  stats: [string, string, "good" | "bad" | "plain"][];
  expectedLabel: string;
  actualLabel: string;
  cases: HtmlCase[];
  hits: number[];
  minCoverage: number;
  coverage: number;
  coverageOk: boolean;
}

export function htmlEscape(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const showV = (v: Value | undefined): string => (v === undefined ? "" : typeof v === "bigint" ? v.toString() : String(v));
const showP = (event: string, params: Params): string =>
  `${event}(${Object.entries(params).map(([k, v]) => `${k}=${showV(v)}`).join(", ")})`;
const pct = (x: number): string => `${(x * 100).toFixed(1)}%`;

// The rows of a step-by-step table: the start state, every step as expected, and where it diverges the actual
// result directly under the expected one.
function stepRows(
  init: State,
  steps: TraceStep[],
  failedStep: number,
  actual: { applied: boolean; state: State } | undefined,
  labels: { expected: string; actual: string },
): HtmlRow[] {
  const rows: HtmlRow[] = [{ label: "start", call: "", state: init, kind: "start" }];
  if (failedStep < 0 && actual) {
    rows.push({ label: labels.actual, call: "reset", state: actual.state, kind: "actual", against: { state: init } });
  }
  steps.forEach((s, i) => {
    const failing = i === failedStep;
    rows.push({
      label: failing ? `${i} ${labels.expected}` : String(i),
      call: showP(s.event, s.params),
      applied: s.expect.applied,
      state: s.expect.state,
      kind: failing ? "expected" : "step",
    });
    if (failing && actual) {
      rows.push({
        label: `${i} ${labels.actual}`,
        call: "",
        applied: actual.applied,
        state: actual.state,
        kind: "actual",
        against: { applied: s.expect.applied, state: s.expect.state },
      });
    }
  });
  return rows;
}

const CSS = `
:root{--fg:#1f2328;--muted:#59636e;--bg:#fff;--panel:#f6f8fa;--line:#d1d9e0;--good:#1a7f37;--good-bg:#dafbe1;--bad:#cf222e;--bad-bg:#ffebe9;--warn-bg:#fff8c5}
@media (prefers-color-scheme:dark){:root{--fg:#e6edf3;--muted:#9198a1;--bg:#0d1117;--panel:#151b23;--line:#3d444d;--good:#3fb950;--good-bg:#12261e;--bad:#f85149;--bad-bg:#25171c;--warn-bg:#272115}}
*{box-sizing:border-box}
body{margin:0;padding:24px;font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Helvetica,Arial,sans-serif;color:var(--fg);background:var(--bg)}
main{max-width:1100px;margin:0 auto}
h1{font-size:22px;margin:0 0 4px}h2{font-size:17px;margin:28px 0 10px;padding-bottom:4px;border-bottom:1px solid var(--line)}
.mono{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12.5px}
.muted{color:var(--muted)}
.verdict{display:inline-block;margin:10px 0;padding:6px 12px;border-radius:6px;font-weight:600}
.ok{color:var(--good);background:var(--good-bg)}.ko{color:var(--bad);background:var(--bad-bg)}
.facts{margin:0;display:grid;grid-template-columns:max-content 1fr;gap:2px 14px}.facts dt{color:var(--muted)}.facts dd{margin:0}
.stats{display:flex;flex-wrap:wrap;gap:10px;margin:14px 0}
.stat{border:1px solid var(--line);border-radius:6px;padding:8px 14px;min-width:120px;background:var(--panel)}
.stat b{display:block;font-size:20px}.stat.good b{color:var(--good)}.stat.bad b{color:var(--bad)}
table{border-collapse:collapse;width:100%;margin:6px 0 12px}
th,td{border:1px solid var(--line);padding:4px 8px;text-align:left;vertical-align:top}
th{background:var(--panel);font-weight:600}
.badge{display:inline-block;padding:0 8px;border-radius:10px;font-size:12px;font-weight:600}
.badge.pass{color:var(--good);background:var(--good-bg)}.badge.fail,.badge.trace-error{color:var(--bad);background:var(--bad-bg)}
details.case{border:1px solid var(--line);border-radius:6px;margin:10px 0;padding:0 12px}
details.case>summary{cursor:pointer;padding:8px 0;font-weight:600}
tr.start td{color:var(--muted)}tr.expected td{background:var(--warn-bg)}tr.actual td{background:var(--bad-bg)}
td.diff{color:var(--bad);font-weight:700;outline:2px solid var(--bad);outline-offset:-2px}
.bar{height:10px;border-radius:5px;background:var(--bad-bg);overflow:hidden;margin:6px 0}.bar>span{display:block;height:100%;background:var(--good)}
`;

function renderRows(spec: Spec, rows: HtmlRow[]): string {
  const head = `<tr><th>step</th><th>event</th><th>applied</th>${spec.fields.map((f) => `<th>${htmlEscape(f.name)}</th>`).join("")}</tr>`;
  const body = rows.map((r) => {
    const diffApplied = r.against?.applied !== undefined && r.applied !== undefined && r.against.applied !== r.applied;
    const cells = spec.fields.map((f) => {
      const v = r.state?.[f.name];
      const diff = r.against?.state !== undefined && r.state !== undefined && r.against.state[f.name] !== v;
      return `<td class="mono${diff ? " diff" : ""}">${htmlEscape(showV(v))}</td>`;
    });
    return (
      `<tr class="${r.kind}"><td class="mono">${htmlEscape(r.label)}</td><td class="mono">${htmlEscape(r.call)}</td>` +
      `<td class="mono${diffApplied ? " diff" : ""}">${r.applied === undefined ? "" : String(r.applied)}</td>${cells.join("")}</tr>`
    );
  });
  return `<table>\n<thead>${head}</thead>\n<tbody>\n${body.join("\n")}\n</tbody>\n</table>`;
}

function renderHtml(spec: Spec, m: HtmlModel): string {
  const failing = m.cases.filter((c) => c.status !== "pass");
  const passing = m.cases.filter((c) => c.status === "pass");
  const caseTitle = (c: HtmlCase) => `${c.where ? `${c.where} ` : ""}${c.name}`;
  const failSections = failing.map((c) =>
    [
      `<details class="case" open><summary><span class="badge ${c.status}">${c.status === "trace-error" ? "trace error" : c.status === "unreachable" ? "not run" : "fail"}</span> ${htmlEscape(caseTitle(c))}</summary>`,
      c.message ? `<p class="mono">${htmlEscape(c.message)}</p>` : "",
      c.note ? `<p class="muted">${htmlEscape(c.note)}</p>` : "",
      c.rows
        ? `<p class="muted">Step by step: <b>${htmlEscape(m.expectedLabel)}</b> on each row; where it diverges, <b>${htmlEscape(m.actualLabel)}</b> on the row below, differing cells outlined.</p>\n${renderRows(spec, c.rows)}`
        : "",
      `</details>`,
    ]
      .filter(Boolean)
      .join("\n"),
  );
  const caseRows = m.cases.map(
    (c) =>
      `<tr><td><span class="badge ${c.status}">${htmlEscape(c.status)}</span></td><td class="mono">${htmlEscape(caseTitle(c))}</td>` +
      `<td>${htmlEscape(c.source ?? "")}</td><td>${c.steps}</td></tr>`,
  );
  const transitions = spec.transitions.map((t) => {
    const n = m.hits[t.index] ?? 0;
    return (
      `<tr><td>${t.index}</td><td class="mono">${htmlEscape(t.event)}</td><td class="mono">${htmlEscape(t.when.src)}</td>` +
      `<td>${t.priority}</td><td>${n}</td><td><span class="badge ${n > 0 ? "pass" : "fail"}">${n > 0 ? "covered" : "not covered"}</span></td></tr>`
    );
  });
  return [
    `<!DOCTYPE html>`,
    `<html lang="en">`,
    `<head>`,
    `<meta charset="utf-8">`,
    `<meta name="viewport" content="width=device-width, initial-scale=1">`,
    `<title>${htmlEscape(m.title)}</title>`,
    `<style>${CSS}</style>`,
    `</head>`,
    `<body>`,
    `<main>`,
    `<h1>${htmlEscape(m.title)}</h1>`,
    `<div class="muted">${htmlEscape(m.kind)}</div>`,
    `<div class="verdict ${m.ok ? "ok" : "ko"}">${htmlEscape(m.verdict)}</div>`,
    `<dl class="facts">${m.facts.map(([k, v]) => `<dt>${htmlEscape(k)}</dt><dd>${htmlEscape(v)}</dd>`).join("")}</dl>`,
    `<div class="stats">${m.stats.map(([k, v, tone]) => `<div class="stat ${tone}"><b>${htmlEscape(v)}</b>${htmlEscape(k)}</div>`).join("")}</div>`,
    `<h2>Failures and counterexamples</h2>`,
    failSections.length ? failSections.join("\n") : `<p class="muted">None.</p>`,
    `<h2>Transition coverage</h2>`,
    `<p>${pct(m.coverage)} of transitions exercised, ${pct(m.minCoverage)} required: ` +
      `<span class="badge ${m.coverageOk ? "pass" : "fail"}">${m.coverageOk ? "met" : "below threshold"}</span></p>`,
    `<div class="bar"><span style="width:${(m.coverage * 100).toFixed(1)}%"></span></div>`,
    `<table>`,
    `<thead><tr><th>#</th><th>event</th><th>when</th><th>priority</th><th>hits</th><th></th></tr></thead>`,
    `<tbody>\n${transitions.join("\n")}\n</tbody>`,
    `</table>`,
    `<h2>All cases (${m.cases.length})</h2>`,
    `<details${failing.length ? " open" : ""}><summary>${failing.length} not passing, ${passing.length} passing</summary>`,
    `<table>`,
    `<thead><tr><th>status</th><th>case</th><th>source</th><th>steps</th></tr></thead>`,
    `<tbody>\n${caseRows.join("\n")}\n</tbody>`,
    `</table>`,
    `</details>`,
    `</main>`,
    `</body>`,
    `</html>`,
    "",
  ].join("\n");
}

function hitsOf(outcomes: { transitions: number[] }[]): number[] {
  const hits: number[] = [];
  for (const o of outcomes) for (const t of o.transitions) hits[t] = (hits[t] ?? 0) + 1;
  return hits;
}

// HTML for `gatekeeper report`: the trace set replayed through the reference interpreter.
export function reportHtml(spec: Spec, r: ReportResult): string {
  const labels = { expected: "trace expects", actual: "model gives" };
  const ok = r.failed === 0 && r.coverageOk;
  return renderHtml(spec, {
    title: `Gatekeeper report: ${r.spec}`,
    kind: "Trace replay against the spec (gatekeeper report)",
    facts: [
      ["spec", r.spec],
      ["trace files", String(r.traceFiles)],
      ["checked by", "reference interpreter"],
    ],
    ok,
    verdict: ok ? "PASS" : r.failed > 0 ? `FAIL: ${r.failed} of ${r.traces} traces diverge from the spec` : "FAIL: transition coverage below the threshold",
    stats: [
      ["traces", String(r.traces), "plain"],
      ["match", String(r.passed), "good"],
      ["diverge", String(r.failed), r.failed ? "bad" : "plain"],
      ["transition coverage", `${pct(r.coverage)} (${r.transitionsCovered}/${r.transitionsTotal})`, r.coverageOk ? "good" : "bad"],
    ],
    expectedLabel: "what the trace file expects",
    actualLabel: "what the spec's model gives",
    cases: r.outcomes.map((o) => ({
      name: o.name,
      where: o.name === `${o.file}:${o.line}` ? undefined : `${o.file}:${o.line}`,
      source: "trace",
      status: o.failure === undefined ? "pass" : o.detail ? "fail" : "trace-error",
      steps: o.steps,
      message: o.failure,
      rows: o.detail ? stepRows(o.detail.init, o.detail.steps, o.detail.failedStep, o.detail.actual, labels) : undefined,
    })),
    hits: hitsOf(r.outcomes),
    minCoverage: r.minCoverage,
    coverage: r.coverage,
    coverageOk: r.coverageOk,
  });
}

function functionalCase(c: CaseOutcome, labels: { expected: string; actual: string }): HtmlCase {
  const base: HtmlCase = { name: c.name, where: c.where, source: c.source, status: c.status, steps: c.steps, message: c.failure?.message };
  const f = c.failure;
  if (!f) return base;
  if (c.counterexample) {
    const cx = c.counterexample;
    return {
      ...base,
      note: `Minimal counterexample: ${cx.steps.length} of ${cx.originalSteps} steps after ${cx.attempts} shrink runs; every step was judged by the oracle.`,
      rows: stepRows(cx.init, cx.steps, cx.failure.step, cx.failure.actual, labels),
    };
  }
  // Not shrunk, or a trace error: show the one step that diverges.
  if (f.event !== undefined && f.expected) {
    const rows: HtmlRow[] = [
      { label: `${f.step} ${labels.expected}`, call: showP(f.event, f.params ?? {}), applied: f.expected.applied, state: f.expected.state, kind: "expected" },
    ];
    if (f.actual) {
      rows.push({ label: `${f.step} ${labels.actual}`, call: "", applied: f.actual.applied, state: f.actual.state, kind: "actual", against: f.expected });
    }
    const note = c.status === "trace-error" ? "The trace file contradicts the model; the model's result is shown." : "Not shrunk; the diverging step is shown.";
    return { ...base, rows, note };
  }
  return base;
}

// HTML for `gatekeeper test`: the system under test judged by the oracle.
export function functionalHtml(spec: Spec, r: FunctionalResult): string {
  const lean = r.oracle === "lean";
  const labels = { expected: lean ? "Lean model" : "oracle", actual: "your code" };
  const ok = r.failed === 0 && r.traceErrors === 0 && r.coverageOk;
  const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;
  return renderHtml(spec, {
    title: `Gatekeeper test: ${r.spec}`,
    kind: "Functional test of the system under test against the model (gatekeeper test)",
    facts: [
      ["spec", r.spec],
      ["oracle", lean ? "Lean model (proved)" : r.oracle],
    ],
    ok,
    verdict: ok
      ? "PASS"
      : r.failed || r.traceErrors
        ? `FAIL: ${plural(r.failed, "diverging case")}${r.traceErrors ? `, ${plural(r.traceErrors, "trace error")}` : ""}`
        : "FAIL: transition coverage below the threshold",
    stats: [
      ["cases", String(r.cases.length), "plain"],
      ["pass", String(r.passed), "good"],
      ["fail", String(r.failed), r.failed ? "bad" : "plain"],
      ["trace errors", String(r.traceErrors), r.traceErrors ? "bad" : "plain"],
      ["transition coverage", `${pct(r.coverage)} (${r.transitionsCovered}/${r.transitionsTotal})`, r.coverageOk ? "good" : "bad"],
    ],
    expectedLabel: `what the ${labels.expected} expects`,
    actualLabel: "what your code returned",
    cases: r.cases.map((c) => functionalCase(c, labels)),
    hits: hitsOf(r.cases.filter((c) => c.status !== "trace-error" && c.status !== "unreachable")),
    minCoverage: r.minCoverage,
    coverage: r.coverage,
    coverageOk: r.coverageOk,
  });
}
