// Proof generator: the shapes it can discharge (linear integer arithmetic) generate, and the rest are reported as
// unsupported-shape instead of producing a proof script that fails later.
import { test } from "node:test";
import assert from "node:assert/strict";
import { irJson } from "../ir.js";
import { generateLean, Ir } from "../lean.js";
import { loadSpec } from "../spec.js";
import { SpecError } from "../errors.js";
import { tempFile } from "./core-fixtures.js";

function specWith(whenExpr: string, setExpr: string): string {
  return `spec: 1
name: shapes
fields:
  a: { type: int, min: 0, max: 10, initial: 0 }
  b: { type: int, min: 0, max: 10, initial: 1 }
events:
  Go: {}
transitions:
  - on: Go
    when: ${whenExpr}
    set: { a: ${setExpr} }
invariants:
  - name: a_in_range
    expr: a >= 0 && a <= 10
bounds: { depth: 3, maxTraces: 100 }
`;
}

function generate(whenExpr: string, setExpr: string) {
  const path = tempFile("shapes.yaml", specWith(whenExpr, setExpr));
  return generateLean(JSON.parse(irJson(loadSpec(path))) as Ir);
}

test("linear shapes (constant multiplier, constant divisor) generate a Lean model", () => {
  assert.doesNotThrow(() => generate("a / 2 < 5", "a * 2 - 1"));
  assert.doesNotThrow(() => generate("a * -3 < 5", "a + 1"));
});

test("a product of two non-constant terms is reported as unsupported-shape", () => {
  assert.throws(
    () => generate("a * b < 10", "a + 1"),
    (e: unknown) => e instanceof SpecError && e.rule === "unsupported-shape" && /product of two non-constant/.test(e.message),
  );
});

test("division by a non-constant or non-positive divisor is reported as unsupported-shape", () => {
  assert.throws(() => generate("a / b < 5", "a + 1"), (e: unknown) => e instanceof SpecError && e.rule === "unsupported-shape");
  assert.throws(() => generate("a / -2 < 5", "a + 1"), (e: unknown) => e instanceof SpecError && e.rule === "unsupported-shape");
});
