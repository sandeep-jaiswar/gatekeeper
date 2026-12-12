// Source locations in validation errors, and `validate --format json|github`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { githubAnnotation, diagnosticOf } from "../diagnostics.js";
import { parseSpecText, SpecError } from "../spec.js";
import { repo } from "./core-fixtures.js";

const cli = join(repo, "dist", "cli.js");

const BASE = `spec: 1
name: loc
enums:
  Color: [RED, GREEN]
fields:
  count: { type: int, min: 0, max: 5, initial: 0 }
  color: { type: enum, of: Color, initial: RED }
events:
  Inc: {}
  Paint:
    to: { type: enum, of: Color }
transitions:
  - on: Inc
    when: count < 5
    set: { count: count + 1 }
  - on: Paint
    when: color != to
    set: { color: to }
invariants:
  - name: bounded
    expr: count <= 5
`;

function errorOf(text: string): SpecError {
  try {
    parseSpecText("x.yaml", text);
  } catch (e) {
    if (e instanceof SpecError) return e;
    throw e;
  }
  assert.fail("expected a SpecError");
}

const replaced = (a: string, b: string): string => {
  assert.ok(BASE.includes(a), a);
  return BASE.replace(a, b);
};

test("the base spec loads", () => {
  assert.equal(parseSpecText("x.yaml", BASE).name, "loc");
});

test("a bad initial value points at the initial value", () => {
  const e = errorOf(replaced("max: 5, initial: 0", "max: 5, initial: 9"));
  assert.equal(e.rule, "type-int-range");
  assert.equal(e.line, 6);
  assert.equal(e.column, 48);
  assert.equal(e.path.join("."), "fields.count.initial");
  assert.match(e.message, /^x\.yaml:6:48: \[type-int-range\] field count: initial 9 is outside \[0, 5\]$/);
});

test("an unknown key points at the key", () => {
  const e = errorOf(replaced("    when: count < 5\n", "    when: count < 5\n    frm: A\n"));
  assert.equal(e.rule, "schema");
  assert.equal(`${e.line}:${e.column}`, "15:5");
});

test("an unknown name inside an expression points at the name", () => {
  const e = errorOf(replaced("when: count < 5", "when: count < nope"));
  assert.equal(e.rule, "no-unknown-names");
  assert.equal(`${e.line}:${e.column}`, "14:19");
});

test("a syntax error inside a quoted expression points at the offending token", () => {
  const e = errorOf(replaced("when: count < 5", 'when: "count < < 5"'));
  assert.equal(e.rule, "expr-syntax");
  // `when: "count < < 5"`: the second < is offset 8 of the expression, after the opening quote.
  assert.equal(`${e.line}:${e.column}`, "14:20");
});

test("a type error points at the start of the expression", () => {
  const e = errorOf(replaced("set: { count: count + 1 }", "set: { count: color }"));
  assert.equal(e.rule, "set-types");
  assert.equal(e.line, 15);
});

test("a missing when clause points at the transition", () => {
  const e = errorOf(replaced("    when: count < 5\n", ""));
  assert.equal(e.rule, "schema");
  assert.equal(e.line, 13);
});

test("a YAML syntax error carries a position", () => {
  const e = errorOf("spec: 1\nname: [oops\n");
  assert.equal(e.rule, "schema");
  assert.ok(e.line !== undefined && e.column !== undefined);
});

test("diagnostics render as JSON data and GitHub annotations", () => {
  const e = errorOf(replaced("when: count < 5", "when: count < nope"));
  const d = diagnosticOf(e);
  assert.deepEqual(d, {
    severity: "error",
    file: "x.yaml",
    line: 14,
    column: 19,
    rule: "no-unknown-names",
    message: 'transition 0 when: unknown name "nope"',
    path: "transitions[0].when",
  });
  assert.equal(
    githubAnnotation(d),
    '::error file=x.yaml,line=14,col=19,title=gatekeeper [no-unknown-names]::transition 0 when: unknown name "nope"',
  );
});

function run(args: string[], env: Record<string, string> = {}) {
  return spawnSync(process.execPath, [cli, ...args], { encoding: "utf8", env: { ...process.env, GITHUB_ACTIONS: "", ...env } });
}

test("cli validate: text, json and github formats", () => {
  const dir = mkdtempSync(join(tmpdir(), "gk-loc-"));
  const bad = join(dir, "bad.yaml");
  writeFileSync(bad, replaced("when: count < 5", "when: count < nope"));
  const good = join(dir, "good.yaml");
  writeFileSync(good, BASE);

  const text = run(["validate", bad]);
  assert.equal(text.status, 1);
  assert.match(text.stderr, /bad\.yaml:14:19: \[no-unknown-names\]/);

  const json = run(["validate", bad, "--format", "json"]);
  assert.equal(json.status, 1);
  const out = JSON.parse(json.stdout);
  assert.equal(out.ok, false);
  assert.equal(out.diagnostics[0].line, 14);
  assert.equal(out.diagnostics[0].rule, "no-unknown-names");
  assert.equal(out.diagnostics[0].path, "transitions[0].when");

  const ok = JSON.parse(run(["validate", good, "--format", "json"]).stdout);
  assert.equal(ok.ok, true);

  const gh = run(["validate", bad, "--format", "github"]);
  assert.equal(gh.status, 1);
  assert.match(gh.stdout, /^::error file=.*bad\.yaml,line=14,col=19,title=/);

  const auto = run(["validate", bad], { GITHUB_ACTIONS: "true" });
  assert.match(auto.stdout, /^::error file=/);
  assert.match(auto.stderr, /^invalid: /);

  assert.equal(run(["validate", bad, "--format", "xml"]).status, 4);
});
