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

// A spec with `k` enum fields of `m` members each, plus an int counter. `reads` says whether the invariant reads
// every enum field (which forces the proof to split them) or none of them.
function enumSpec(k: number, m: number, reads: boolean): string {
  const enums = Array.from({ length: k }, (_, i) => `  E${i + 1}: [${Array.from({ length: m }, (_, j) => `E${i + 1}M${j}`).join(", ")}]`);
  const fields = Array.from({ length: k }, (_, i) => `  e${i + 1}: { type: enum, of: E${i + 1}, initial: E${i + 1}M0 }`);
  const reading = reads ? Array.from({ length: k }, (_, i) => ` && (e${i + 1} == E${i + 1}M0 || e${i + 1} != E${i + 1}M0)`).join("") : "";
  return `spec: 1
name: enums
enums:
${enums.join("\n")}
fields:
${fields.join("\n")}
  c: { type: int, min: 0, max: 3, initial: 0 }
events:
  Step: {}
transitions:
  - on: Step
    when: c < 3
    set: { c: c + 1 }
invariants:
  - name: c_ok
    expr: c >= 0 && c <= 3${reading}
bounds: { depth: 3, maxTraces: 100 }
`;
}

test("enum fields the proof does not depend on are not case-split", () => {
  const ir = JSON.parse(irJson(loadSpec(tempFile("enums.yaml", enumSpec(5, 4, false))))) as Ir;
  const out = generateLean(ir);
  const proofs = [...out.files.entries()].find(([path]) => path.endsWith("/Proofs.lean"))?.[1] ?? "";
  assert.match(proofs, /preserves_Step/);
  assert.doesNotMatch(proofs, /cases st_e\d/, "unread enum fields must not be split");
});

test("a proof whose case split exceeds the generator's limit is reported as unsupported-shape", () => {
  const ir = JSON.parse(irJson(loadSpec(tempFile("enums-read.yaml", enumSpec(5, 4, true))))) as Ir;
  assert.throws(
    () => generateLean(ir),
    (e: unknown) => e instanceof SpecError && e.rule === "unsupported-shape" && /1024 goals; the generator's limit is 512/.test(e.message),
  );
});
