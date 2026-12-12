// Traceability: id and requirement validation, IR metadata that leaves abiVersion alone, Lean doc comments,
// report/check output, and the requirements traceability matrix.
import { test } from "node:test";
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { check } from "../check.js";
import { buildIR, irJson } from "../ir.js";
import { generateLean, type Ir } from "../lean.js";
import { buildReport, junitXml, summaryJson } from "../report.js";
import { SpecError, loadSpec } from "../spec.js";
import {
  buildMatrix, checkJson, checkJunit, coverageOf, matrixCsv, matrixJson, matrixMarkdown, proofStatus, theoremsOf,
} from "../traceability.js";
import { mutatedSpec, orderDir, orderPath, orderSpec, personPath, repo, tempFile } from "./core-fixtures.js";

const traces = join(orderDir, "traces");
const leanDir = join(repo, "examples", "order-lifecycle", "lean");

const rejects = (fn: () => unknown, rule: string, msg?: RegExp): void =>
  assert.throws(fn, (e: unknown) => e instanceof SpecError && e.rule === rule && (msg === undefined || msg.test(e.message)));

test("the order example carries ids and requirements on transitions and invariants", () => {
  const s = orderSpec();
  assert.equal(s.transitions[0].id, "TR-ORDER-SUBMIT");
  assert.deepEqual(s.transitions[2].requirements, ["REQ-ORD-003", "REQ-ORD-004"]);
  assert.equal(s.invariants[0].id, "INV-ORDER-01");
  assert.equal(s.invariants[0].description, "Never more filled than ordered.");
});

test("validation: ids are unique across transitions and invariants", () => {
  rejects(() => mutatedSpec(orderPath, [["id: TR-ORDER-ACCEPT", "id: TR-ORDER-SUBMIT"]]), "trace-id", /already used/);
  rejects(() => mutatedSpec(orderPath, [["id: INV-ORDER-01", "id: TR-ORDER-SUBMIT"]]), "trace-id", /already used/);
});

test("validation: ids and requirement references must be well formed", () => {
  rejects(() => mutatedSpec(orderPath, [["id: INV-ORDER-01", "id: 1-bad"]]), "trace-id", /must match/);
  rejects(() => mutatedSpec(orderPath, [["id: INV-ORDER-01", 'id: "has space"']]), "trace-id");
  rejects(() => mutatedSpec(orderPath, [["requirements: [REQ-ORD-003, REQ-ORD-004]", 'requirements: ["bad req"]']]), "trace-id", /requirement/);
  rejects(() => mutatedSpec(orderPath, [["requirements: [REQ-ORD-003, REQ-ORD-004]", "requirements: [REQ-1, REQ-1]"]]), "trace-id", /twice/);
  rejects(() => mutatedSpec(orderPath, [["requirements: [REQ-ORD-003, REQ-ORD-004]", "requirements: REQ-1"]]), "trace-id", /list/);
});

test("validation: external tracker references are accepted", () => {
  const s = mutatedSpec(orderPath, [["requirements: [REQ-ORD-003, REQ-ORD-004]", 'requirements: [REQ-123, "JIRA:PAY-42"]']]);
  assert.deepEqual(s.transitions[2].requirements, ["REQ-123", "JIRA:PAY-42"]);
});

test("validation: unknown keys are still rejected everywhere else", () => {
  rejects(() => mutatedSpec(orderPath, [["    initial: DRAFT\n", "    initial: DRAFT\n    id: X\n"]]), "schema", /unknown key "id"/);
  rejects(() => mutatedSpec(orderPath, [["    set:\n      status: ACCEPTED\n", "    set:\n      status: ACCEPTED\n    owner: me\n"]]), "schema", /unknown key "owner"/);
});

test("a spec without metadata still loads, with empty requirements and no IR metadata key", () => {
  const person = loadSpec(personPath);
  assert.deepEqual(person.transitions[0].requirements, []);
  assert.equal(person.transitions[0].id, undefined);
  assert.equal("metadata" in buildIR(person), false);
});

test("IR carries the metadata but abiVersion ignores it", () => {
  const ir = buildIR(orderSpec());
  assert.equal(ir.metadata?.transitions.length, 5);
  assert.equal(ir.metadata?.invariants[0].id, "INV-ORDER-01");
  // Strip every trace key from the spec: behaviour is identical, so the ABI hash must be too.
  const text = readFileSync(orderPath, "utf8")
    .replace(/\r\n/g, "\n")
    .split("\n")
    .filter((l) => !/^ {4}(id|requirements|description): /.test(l))
    .join("\n");
  const bare = loadSpec(tempFile("order-bare.yaml", text));
  assert.equal(bare.transitions[0].id, undefined);
  assert.equal(buildIR(bare).abiVersion, ir.abiVersion);
  // Adding or editing requirements does not move it either.
  const more = mutatedSpec(orderPath, [["requirements: [REQ-ORD-001]\n    description: A draft", "requirements: [REQ-ORD-001, REQ-NEW]\n    description: A changed draft"]]);
  assert.equal(buildIR(more).abiVersion, ir.abiVersion);
  assert.notEqual(irJson(more), irJson(orderSpec()));
  // Behaviour still moves it.
  const changed = mutatedSpec(orderPath, [["when: status == DRAFT && (qty > 0)", "when: status == DRAFT && (qty > 1)"]]);
  assert.notEqual(buildIR(changed).abiVersion, ir.abiVersion);
});

test("Lean: ids and requirements appear in doc comments; specs without metadata generate no doc comments", () => {
  const out = generateLean(JSON.parse(irJson(orderSpec())) as Ir);
  const proofs = out.files.get("lean/Gatekeeper/OrderLifecycle/Proofs.lean")!;
  const model = out.files.get("lean/Gatekeeper/OrderLifecycle/Model.lean")!;
  assert.match(proofs, /\/-- Event Fill keeps every invariant\. Transitions: `TR-ORDER-FILL` \[REQ-ORD-003, REQ-ORD-004\]/);
  assert.match(model, /\/-- Invariant filled_within_order\. Id: `INV-ORDER-01`\. Requirements: REQ-ORD-003\./);
  const plain = generateLean(JSON.parse(irJson(loadSpec(personPath))) as Ir);
  assert.equal([...plain.files.values()].some((t) => t.includes("/--")), false);
});

test("Lean: the committed example files match the spec (no drift)", () => {
  const out = generateLean(JSON.parse(irJson(orderSpec())) as Ir);
  for (const f of ["Model.lean", "Proofs.lean"]) {
    const disk = readFileSync(join(leanDir, "Gatekeeper", "OrderLifecycle", f), "utf8").replace(/\r\n/g, "\n");
    assert.equal(disk, out.files.get(`lean/Gatekeeper/OrderLifecycle/${f}`));
  }
});

test("Lean: a description cannot close the doc comment", () => {
  const s = mutatedSpec(orderPath, [["description: Never more filled than ordered.", 'description: "evil -/ def x := 1"']]);
  const model = generateLean(JSON.parse(irJson(s)) as Ir).files.get("lean/Gatekeeper/OrderLifecycle/Model.lean")!;
  assert.doesNotMatch(model, /evil -\//);
});

test("report: JSON lists ids, requirements and coverage counts per transition and invariant", () => {
  const r = buildReport(orderSpec(), traces, 0);
  const json = JSON.parse(summaryJson(r));
  const fill = json.traceability.transitions.find((t: { id?: string }) => t.id === "TR-ORDER-FILL");
  assert.deepEqual(fill.requirements, ["REQ-ORD-003", "REQ-ORD-004"]);
  assert.ok(fill.cases > 0 && fill.steps >= fill.cases);
  const inv = json.traceability.invariants.find((i: { id?: string }) => i.id === "INV-ORDER-01");
  assert.ok(inv.statesChecked > 0 && inv.steps > 0);
});

test("report: JUnit testcases carry transition, invariant and requirement properties", () => {
  const spec = orderSpec();
  const r = buildReport(spec, traces, 0);
  const xml = junitXml(r, spec);
  assert.match(xml, /<property name="transition" value="TR-ORDER-FILL"\/>/);
  assert.match(xml, /<property name="invariant" value="INV-ORDER-01"\/>/);
  assert.match(xml, /<property name="requirement" value="REQ-ORD-003"\/>/);
  assert.equal(xml.match(/<testcase /g)!.length, r.outcomes.length + 1 + r.metrics.length);
});

test("check: JSON and JUnit reports list invariants and transitions with their requirements", () => {
  const spec = orderSpec();
  const r = check(spec, { depth: 4 });
  assert.ok(r.fired.every((n) => n > 0));
  const json = JSON.parse(checkJson(spec, r));
  assert.equal(json.invariants[0].id, "INV-ORDER-01");
  assert.equal(json.invariants[0].modelCheck, "ok");
  assert.equal(json.transitions[2].fired > 0, true);
  const xml = checkJunit(spec, r);
  assert.match(xml, /name="invariant INV-ORDER-01"/);
  assert.match(xml, /<property name="requirement" value="REQ-ORD-004"\/>/);
  assert.match(xml, /failures="0"/);
});

test("theorems: an invariant is covered by every event's preservation theorem, a transition by its event's", () => {
  const t = theoremsOf(orderSpec());
  assert.deepEqual(t.transitions[2], ["preserves_Fill"]);
  assert.ok(t.invariants[0].includes("initial_holds") && t.invariants[0].includes("preserves_Cancel"));
});

test("proof status: missing, stale and generated directories are told apart", () => {
  const spec = orderSpec();
  assert.equal(proofStatus(spec, undefined).state, "not-checked");
  assert.equal(proofStatus(spec, join(tmpdir(), "gk-no-such-lean")).state, "missing");
  const copy = mkdtempSync(join(tmpdir(), "gk-lean-"));
  cpSync(join(leanDir, "Gatekeeper"), join(copy, "Gatekeeper"), { recursive: true });
  assert.equal(proofStatus(spec, copy).state, "generated"); // current, never built
  const proofs = join(copy, "Gatekeeper", "OrderLifecycle", "Proofs.lean");
  writeFileSync(proofs, readFileSync(proofs, "utf8") + "-- edited\n");
  assert.equal(proofStatus(spec, copy).state, "stale");
  assert.ok(["proved", "generated"].includes(proofStatus(spec, leanDir).state));
});

function matrixOf(lean?: string) {
  const spec = orderSpec();
  const rep = buildReport(spec, traces, 0);
  return buildMatrix(spec, {
    proof: proofStatus(spec, lean),
    check: check(spec, { depth: 4 }),
    coverage: rep.traceability,
    tests: { sources: [`traces ${traces}`], cases: rep.traces, passed: rep.passed, failed: rep.failed },
  });
}

test("matrix: requirements map to rules with proof, model check and test counts", () => {
  const m = matrixOf();
  assert.deepEqual(m.requirements.map((r) => r.requirement), ["REQ-ORD-001", "REQ-ORD-002", "REQ-ORD-003", "REQ-ORD-004", "REQ-ORD-005"]);
  const r3 = m.requirements.find((r) => r.requirement === "REQ-ORD-003")!;
  assert.deepEqual(r3.items.map((i) => i.id), ["TR-ORDER-FILL", "INV-ORDER-01"]);
  assert.ok(r3.items.every((i) => i.tested.steps > 0));
  assert.equal(r3.status, "tested-unproved"); // no Lean directory given
  assert.equal(m.untraced.length, 0);
  assert.equal(m.tests.failed, 0);
});

test("matrix: with built proofs a fully tested requirement is verified; without tests it is only proved", () => {
  const spec = orderSpec();
  const lean = proofStatus(spec, leanDir, {});
  if (lean.state !== "proved") return; // proofs not built in this checkout; CI's lean job covers it
  const m = matrixOf(leanDir);
  assert.ok(m.requirements.every((r) => r.status === "verified"));
  const none = buildMatrix(spec, { proof: lean, coverage: coverageOf(spec, []), tests: { sources: [], cases: 0, passed: 0, failed: 0 } });
  assert.ok(none.requirements.every((r) => r.status === "proved-untested"));
});

test("matrix: rules without a requirement are listed as untraced", () => {
  const spec = loadSpec(personPath);
  const m = buildMatrix(spec, { proof: proofStatus(spec, undefined), coverage: coverageOf(spec, []), tests: { sources: [], cases: 0, passed: 0, failed: 0 } });
  assert.equal(m.requirements.length, 0);
  assert.equal(m.untraced.length, spec.transitions.length + spec.invariants.length);
});

test("matrix: markdown, CSV and JSON renderings", () => {
  const m = matrixOf();
  const md = matrixMarkdown(m);
  assert.match(md, /\| REQ-ORD-003 \| tested-unproved \| TR-ORDER-FILL \(t2:Fill\) \| transition \|/);
  const csv = matrixCsv(m).trimEnd().split("\n");
  assert.equal(csv[0], "requirement,status,kind,id,rule,proof,theorems,model_check,tested_cases,tested_steps");
  assert.equal(csv.length, 1 + m.requirements.reduce((n, r) => n + r.items.length, 0));
  assert.equal(JSON.parse(matrixJson(m)).spec, "order-lifecycle");
});

test("CLI: trace-matrix writes the matrix; --strict exits 8 while a requirement is unproved", () => {
  const cli = join(repo, "dist", "cli.js");
  const out = join(mkdtempSync(join(tmpdir(), "gk-matrix-")), "m.csv");
  const run = (...a: string[]) =>
    spawnSync(process.execPath, [cli, "trace-matrix", orderPath, "--traces", traces, "--no-check", ...a], { encoding: "utf8" });
  const ok = run("--format", "csv", "--out", out);
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(readFileSync(out, "utf8"), /REQ-ORD-001,tested-unproved,transition,TR-ORDER-SUBMIT/);
  assert.equal(run("--strict").status, 8);
  assert.equal(run("--format", "xml").status, 4);
});
