// Validation: one negative test per rule id, plus the positive base fixture.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { loadSpec, SpecError, specFromDocument } from "../spec.js";
import { parse as parseYaml } from "yaml";
import { orderDir, repo } from "./core-fixtures.js";

const invalidDir = join(repo, "spec", "invalid");

// Each fixture under spec/invalid/ is a valid base spec with one defect, named after its rule.
const expectedRule: Record<string, string> = {
  "spec-version.yaml": "spec-version",
  "type-int-range.yaml": "type-int-range",
  "expr-types.yaml": "expr-types",
  "set-types.yaml": "set-types",
  "set-types-bounds.yaml": "set-types",
  "when-bool.yaml": "when-bool",
  "priority-disjoint.yaml": "priority-disjoint",
  "no-unknown-names.yaml": "no-unknown-names",
  "identifier.yaml": "identifier",
  "name-collision.yaml": "name-collision",
  "schema-v1-keys.yaml": "schema",
};

test("the valid base fixture loads", () => {
  const s = loadSpec(join(invalidDir, "valid-base.yaml"));
  assert.equal(s.name, "fixture");
  assert.deepEqual(s.notes, []);
});

for (const [file, rule] of Object.entries(expectedRule)) {
  test(`fixture ${file} is rejected with rule ${rule}`, () => {
    assert.throws(
      () => loadSpec(join(invalidDir, file)),
      (e: unknown) => e instanceof SpecError && e.rule === rule && e.file.endsWith(file),
    );
  });
}

test("every fixture file on disk has an expected rule", () => {
  for (const f of readdirSync(invalidDir).filter((x) => x.endsWith(".yaml"))) {
    if (f === "valid-base.yaml") continue;
    assert.ok(expectedRule[f], `no expected rule for ${f}`);
  }
});

test("every contract rule id has a negative test", () => {
  const contract = [
    "spec-version",
    "type-int-range",
    "expr-types",
    "set-types",
    "when-bool",
    "priority-disjoint",
    "no-unknown-names",
  ];
  const covered = new Set(Object.values(expectedRule));
  for (const rule of contract) assert.ok(covered.has(rule), `no negative test for ${rule}`);
});

// In-memory variants for rules whose defect is easiest to state as a document edit.
const doc = (fieldLine: string, extra = ""): unknown =>
  parseYaml(`
spec: 2
name: inline
fields:
  ${fieldLine}
events:
  Go: {}
transitions:
  - on: Go
    when: true
    set: {}
${extra}`);

test("type-int-range: an enum initial must be a member of its enum", () => {
  const d = parseYaml(`
spec: 2
name: inline
enums:
  E: [P, Q]
fields:
  f: { type: enum, of: E, initial: R }
events: {}
`);
  assert.throws(() => specFromDocument("inline", d), (e: unknown) => e instanceof SpecError && e.rule === "type-int-range");
});

test("type-int-range: min greater than max is rejected", () => {
  assert.throws(
    () => specFromDocument("inline", doc("x: { type: int, min: 5, max: 1, initial: 3 }")),
    (e: unknown) => e instanceof SpecError && e.rule === "type-int-range",
  );
});

test("spec-version: a missing spec key is rejected", () => {
  assert.throws(
    () => specFromDocument("inline", { name: "x", fields: {}, events: {} }),
    (e: unknown) => e instanceof SpecError && e.rule === "spec-version",
  );
});

test("spec-version: the v1 original order-lifecycle is rejected", () => {
  assert.throws(
    () => loadSpec(join(orderDir, "v1", "order-lifecycle.yaml")),
    (e: unknown) => e instanceof SpecError && e.rule === "spec-version",
  );
});

test("no-unknown-names: a parameter is not visible in invariants", () => {
  const d = parseYaml(`
spec: 2
name: inline
fields:
  x: { type: int, min: 0, max: 5, initial: 0 }
events:
  Go:
    qty: { type: int, min: 0, max: 5 }
transitions: []
invariants:
  - name: uses_param
    expr: x <= qty
`);
  assert.throws(() => specFromDocument("inline", d), (e: unknown) => e instanceof SpecError && e.rule === "no-unknown-names");
});

test("expr-types: a constant zero divisor is rejected", () => {
  const d = parseYaml(`
spec: 2
name: inline
fields:
  x: { type: int, min: 0, max: 5, initial: 0 }
events:
  Go: {}
transitions:
  - on: Go
    when: x / 0 == 0
    set: {}
`);
  assert.throws(() => specFromDocument("inline", d), (e: unknown) => e instanceof SpecError && e.rule === "expr-types");
});

test("a partially overlapping int result is accepted (left to the checker and Lean)", () => {
  const d = parseYaml(`
spec: 2
name: inline
fields:
  x: { type: int, min: 0, max: 5, initial: 0 }
events:
  Go:
    q: { type: int, min: 0, max: 5 }
transitions:
  - on: Go
    when: x + q <= 5
    set: { x: x + q }
`);
  assert.doesNotThrow(() => specFromDocument("inline", d));
});
