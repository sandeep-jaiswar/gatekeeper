import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildReport, junitXml, summaryJson } from "../report.js";
import { orderDir, orderSpec } from "./core-fixtures.js";

const traces = join(orderDir, "traces");

test("report: the order traces all match and report coverage per transition", () => {
  const r = buildReport(orderSpec(), traces, 0);
  assert.equal(r.failed, 0);
  assert.equal(r.transitionsTotal, orderSpec().transitions.length);
  assert.ok(r.transitionsCovered > 0 && r.transitionsCovered <= r.transitionsTotal);
  assert.equal(r.coverageOk, true);
});

test("report: a threshold above the achieved coverage fails the coverage gate", () => {
  const r = buildReport(orderSpec(), traces, 1);
  assert.equal(r.coverage < 1, r.uncovered.length > 0);
  assert.equal(r.coverageOk, r.uncovered.length === 0);
});

test("report: a corrupted expectation is a failed trace with its step in the message", () => {
  const dir = mkdtempSync(join(tmpdir(), "gk-report-"));
  const src = readdirSync(traces).filter((f) => f.endsWith(".jsonl"))[0];
  const text = readFileSync(join(traces, src), "utf8");
  writeFileSync(join(dir, src), text.replace(/"filledQty":"\d+"/, '"filledQty":"999"'));
  const r = buildReport(orderSpec(), dir, 0);
  assert.ok(r.failed >= 1);
  assert.match(r.outcomes.find((o) => o.failure)!.failure!, /step \d+/);
  const xml = junitXml(r);
  assert.match(xml, /<failure message=/);
  assert.match(xml, /<testsuite name="gatekeeper\.order-lifecycle"/);
  assert.equal(JSON.parse(summaryJson(r)).failed, r.failed);
});

test("report: JUnit output has one testcase per trace plus the coverage case", () => {
  const r = buildReport(orderSpec(), traces, 0);
  const xml = junitXml(r);
  const cases = xml.match(/<testcase /g)!.length;
  assert.equal(cases, r.outcomes.length + 1 + r.metrics.length);
  assert.match(xml, /name="transition-coverage"/);
});
