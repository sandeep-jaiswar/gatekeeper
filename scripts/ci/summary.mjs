#!/usr/bin/env node
// Writes the Gatekeeper results as Markdown for the GitHub job summary ($GITHUB_STEP_SUMMARY, or stdout when it
// is not set). Reads <report-dir>/steps.tsv (written by scripts/ci/run.sh) and the *.json reports beside it.
import { appendFileSync, existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const dir = process.argv[2] ?? "gatekeeper-reports";
const EXIT = { 0: "ok", 1: "spec invalid", 2: "invariant violated", 3: "proof or oracle failure", 4: "usage", 5: "diverged from the model", 6: "ABI mismatch", 7: "tool missing", 8: "coverage below the threshold" };
const esc = (s) => String(s).replace(/\\/g, "\\\\").replace(/\|/g, "\\|").replace(/\r?\n/g, " ");

const lines = ["## Gatekeeper", ""];
const tsv = join(dir, "steps.tsv");
const rows = existsSync(tsv)
  ? readFileSync(tsv, "utf8").split("\n").filter(Boolean).map((l) => l.split("\t"))
  : [];

if (rows.length === 0) {
  lines.push("No steps ran.");
} else {
  const failed = rows.filter((r) => r[2] !== "0").length;
  lines.push(failed === 0 ? `All ${rows.length} steps passed.` : `${failed} of ${rows.length} steps failed.`, "");
  lines.push("| Spec | Step | Result |", "| --- | --- | --- |");
  for (const [spec, step, code] of rows) {
    lines.push(`| \`${esc(spec)}\` | ${esc(step)} | ${code === "0" ? "pass" : `**fail** (exit ${esc(code)}: ${EXIT[code] ?? "error"})`} |`);
  }
}

const reports = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".json")).sort() : [];
const results = [];
for (const f of reports) {
  try {
    results.push([f, JSON.parse(readFileSync(join(dir, f), "utf8"))]);
  } catch {
    // not a Gatekeeper report (for example an IR file): skipped
  }
}
const withCov = results.filter(([, j]) => j.transitions && typeof j.coverage === "number");
if (withCov.length > 0) {
  lines.push("", "### Results and transition coverage", "", "| Report | Cases | Passed | Failed | Coverage |", "| --- | --- | --- | --- | --- |");
  for (const [f, j] of withCov) {
    const cases = j.cases ?? j.traces ?? 0;
    const failed = (j.failed ?? 0) + (j.traceErrors ?? 0);
    const cov = `${(j.coverage * 100).toFixed(1)}% (${j.transitions.covered}/${j.transitions.total})${j.coverageOk ? "" : " **below the threshold**"}`;
    lines.push(`| ${esc(f)} | ${cases} | ${j.passed ?? 0} | ${failed} | ${cov} |`);
  }
  for (const [f, j] of withCov) {
    const unc = j.transitions.uncovered ?? [];
    if (unc.length > 0) lines.push("", `Uncovered in ${esc(f)}: ${unc.map((u) => `\`${esc(u.index)}:${esc(u.event)}\``).join(", ")}`);
  }
  const fails = withCov.flatMap(([f, j]) => (j.failures ?? []).map((x) => [f, x]));
  if (fails.length > 0) {
    lines.push("", "### Failures", "");
    for (const [f, x] of fails.slice(0, 20)) lines.push(`- ${esc(f)}: ${esc(x.message ?? x.case ?? "failed")}`);
    if (fails.length > 20) lines.push(`- and ${fails.length - 20} more: see the HTML report`);
  }
}
if (existsSync(dir) && readdirSync(dir).some((f) => f.endsWith(".html"))) {
  lines.push("", "The HTML reports, JUnit files and any counterexample traces are in the uploaded artifact.");
}
lines.push("");

const text = lines.join("\n");
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, text);
else process.stdout.write(text);
