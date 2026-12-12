// The HTML report (`report --html`, `test --html`, src/report.ts): one self-contained file, every piece of text
// escaped, with the per-case results, the step-by-step counterexamples and the transition coverage.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FunctionalOptions, runFunctionalTests } from "../functional.js";
import { InterpreterOracle } from "../oracle.js";
import { buildReport, functionalHtml, htmlEscape, reportHtml } from "../report.js";
import { loadSpec, Spec } from "../spec.js";
import { ProcessSut } from "../sut.js";
import { orderDir, orderSpec, repo } from "./core-fixtures.js";

const traces = join(orderDir, "traces");
const cli = join(repo, "dist", "cli.js");
const counterPath = join(repo, "spec", "counter.yaml");
const sutScript = join(repo, "examples", "counter-sut", "counter_sut.mjs");

// Self-contained: no scripts, no links to anything outside the file.
function assertSelfContained(html: string): void {
  assert.match(html, /^<!DOCTYPE html>/);
  assert.match(html, /<style>/);
  assert.doesNotMatch(html, /<script/i);
  assert.doesNotMatch(html, /<link\b/i);
  assert.doesNotMatch(html, /\b(src|href)\s*=/i);
  assert.doesNotMatch(html, /@import|url\(/i);
}

function corruptedTraceDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "gk-html-"));
  const src = readdirSync(traces).filter((f) => f.endsWith(".jsonl"))[0];
  const text = readFileSync(join(traces, src), "utf8");
  writeFileSync(join(dir, src), text.replace(/"filledQty":"\d+"/, '"filledQty":"999"'));
  return dir;
}

test("html: escapes the five characters that matter", () => {
  assert.equal(htmlEscape(`<a href="x">'&'</a>`), "&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;");
});

test("html report: a passing trace set is a self-contained page with summary, cases and coverage", () => {
  const spec = orderSpec();
  const r = buildReport(spec, traces, 0);
  const html = reportHtml(spec, r);
  assertSelfContained(html);
  assert.match(html, /<div class="verdict ok">PASS<\/div>/);
  assert.match(html, /Transition coverage/);
  // One coverage row per spec transition, one case row per trace.
  const coverageRows = html.match(/<span class="badge (pass|fail)">(covered|not covered)<\/span>/g) ?? [];
  assert.equal(coverageRows.length, spec.transitions.length);
  for (const o of r.outcomes) assert.ok(html.includes(htmlEscape(o.name)), `case ${o.name} is listed`);
  assert.match(html, /Failures and counterexamples<\/h2>\n<p class="muted">None\.<\/p>/);
});

test("html report: a diverging trace shows the step-by-step expected and actual state", () => {
  const spec = orderSpec();
  const r = buildReport(spec, corruptedTraceDir(), 0);
  assert.ok(r.failed >= 1);
  const bad = r.outcomes.find((o) => o.failure)!;
  assert.ok(bad.detail, "a diverging trace carries its steps");
  const html = reportHtml(spec, r);
  assertSelfContained(html);
  assert.match(html, /class="verdict ko">FAIL/);
  assert.match(html, /<tr class="expected">/);
  assert.match(html, /<tr class="actual">/);
  // The corrupted field is outlined: the trace expects 999, the model gives something else.
  assert.match(html, /<td class="mono diff">/);
  assert.ok(html.includes(htmlEscape(bad.failure!)));
});

test("html report: names and messages from trace files are escaped, never markup", () => {
  const spec = orderSpec();
  const dir = mkdtempSync(join(tmpdir(), "gk-html-"));
  const src = readdirSync(traces).filter((f) => f.endsWith(".jsonl"))[0];
  const text = readFileSync(join(traces, src), "utf8");
  writeFileSync(join(dir, src), text.replace(/"trace":"[^"]*"/, '"trace":"<script>alert(1)</script>"') + "{not json<i>x</i>\n");
  const html = reportHtml(spec, buildReport(spec, dir, 0));
  assertSelfContained(html);
  assert.ok(html.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
  assert.doesNotMatch(html, /<i>/);
});

const opts = (o: Partial<FunctionalOptions> = {}): FunctionalOptions => ({
  seed: 42,
  count: 10,
  length: 15,
  witnesses: true,
  shrink: true,
  shrinkBudget: 300,
  minCoverage: 1,
  maxFailures: 1,
  ...o,
});

async function runCounter(spec: Spec, bug: string | undefined, o: Partial<FunctionalOptions>) {
  const oracle = new InterpreterOracle(spec);
  const sut = new ProcessSut(spec, `node "${sutScript}"${bug ? ` --bug ${bug}` : ""}`, 10_000);
  try {
    return await runFunctionalTests(spec, oracle, sut, opts(o));
  } finally {
    sut.close();
    oracle.close();
  }
}

test("html test: a seeded bug shows the minimal counterexample with the SUT's state under the oracle's", async () => {
  const spec = loadSpec(counterPath);
  const r = await runCounter(spec, "no-done", {});
  assert.ok(r.failed >= 1);
  const html = functionalHtml(spec, r);
  assertSelfContained(html);
  assert.match(html, /class="verdict ko">FAIL: 1 diverging case/);
  assert.match(html, /Minimal counterexample: \d+ of \d+ steps/);
  assert.match(html, /<tr class="start">/);
  assert.match(html, /<tr class="actual"><td class="mono">\d+ your code<\/td>/);
  assert.match(html, /<td class="mono( diff)?">/);
  assert.match(html, /diff/);
});

test("html test: without shrinking the diverging step alone is shown", async () => {
  const spec = loadSpec(counterPath);
  const r = await runCounter(spec, "no-done", { shrink: false });
  const html = functionalHtml(spec, r);
  assert.match(html, /Not shrunk; the diverging step is shown\./);
  assert.match(html, /<tr class="expected">/);
  assert.match(html, /<tr class="actual">/);
});

test("html test: a correct implementation passes with full coverage", async () => {
  const spec = loadSpec(counterPath);
  const r = await runCounter(spec, undefined, { count: 20 });
  const html = functionalHtml(spec, r);
  assertSelfContained(html);
  assert.match(html, /<div class="verdict ok">PASS<\/div>/);
  assert.doesNotMatch(html, /not covered/);
});

test("cli: report and test write the HTML file with --html", () => {
  const dir = mkdtempSync(join(tmpdir(), "gk-html-cli-"));
  const reportOut = join(dir, "nested", "report.html");
  const a = spawnSync(process.execPath, [cli, "report", join(orderDir, "order-lifecycle.yaml"), "--traces", traces, "--min-coverage", "0", "--html", reportOut], { encoding: "utf8" });
  assert.equal(a.status, 0, a.stderr);
  assert.ok(existsSync(reportOut));
  assertSelfContained(readFileSync(reportOut, "utf8"));

  const testOut = join(dir, "test.html");
  const b = spawnSync(
    process.execPath,
    [cli, "test", counterPath, "--oracle", "interpreter", "--sut", `node "${sutScript}" --bug no-done`, "--count", "5", "--max-failures", "1", "--min-coverage", "0", "--html", testOut],
    { encoding: "utf8" },
  );
  assert.equal(b.status, 5, b.stderr);
  const html = readFileSync(testOut, "utf8");
  assertSelfContained(html);
  assert.match(html, /<tr class="actual">/);
});

test("ci summary: renders steps, results and coverage as Markdown", () => {
  const dir = mkdtempSync(join(tmpdir(), "gk-summary-"));
  writeFileSync(join(dir, "steps.tsv"), "spec/a.yaml\tvalidate\t0\nspec/a.yaml\ttest\t5\n");
  writeFileSync(
    join(dir, "a.test.json"),
    JSON.stringify({
      cases: 4,
      passed: 3,
      failed: 1,
      traceErrors: 0,
      coverage: 0.5,
      coverageOk: false,
      transitions: { total: 2, covered: 1, uncovered: [{ index: 1, event: "Done" }] },
      failures: [{ message: "step 2 Tick | bad" }],
    }),
  );
  const out = spawnSync(process.execPath, [join(repo, "scripts", "ci", "summary.mjs"), dir], {
    encoding: "utf8",
    env: { ...process.env, GITHUB_STEP_SUMMARY: "" },
  });
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /1 of 2 steps failed/);
  assert.match(out.stdout, /\*\*fail\*\* \(exit 5: diverged from the model\)/);
  assert.match(out.stdout, /50\.0% \(1\/2\) \*\*below the threshold\*\*/);
  assert.match(out.stdout, /`1:Done`/);
  assert.match(out.stdout, /step 2 Tick \\\| bad/);
});
