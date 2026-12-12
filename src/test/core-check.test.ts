// Checker: exhaustive vs sampled labelling, shortest counterexamples, and truncation.
import { test } from "node:test";
import assert from "node:assert/strict";
import { check } from "../check.js";
import { loadSpec } from "../spec.js";
import { mutatedSpec, orderPath, orderSpec, personPath } from "./core-fixtures.js";

test("order-lifecycle holds its invariants to depth 6 and says it is sampled", () => {
  const r = check(orderSpec());
  assert.equal(r.ok, true, JSON.stringify(r.violation));
  assert.ok(r.statesExplored > 1);
  assert.equal(r.exhaustive, false, "parameters are 1e9-valued, so the checker must not claim exhaustive");
  assert.deepEqual(r.sampled.map((s) => s.event), ["Submit", "Fill"]);
  assert.equal(r.sampled[0].total, 1000000001n);
});

test("person-lifecycle has no sampled parameters and is exhaustive", () => {
  const r = check(loadSpec(personPath));
  assert.equal(r.ok, true);
  assert.equal(r.exhaustive, true);
  assert.equal(r.truncated, false);
  assert.equal(r.statesExplored, 3);
});

test("a missing zero-quantity guard is caught, with the shortest counterexample", () => {
  const broken = mutatedSpec(orderPath, [["(qty > 0 && filledQty + qty <= orderQty)", "(filledQty + qty <= orderQty)"]]);
  const r = check(broken, { depth: 6 });
  assert.equal(r.ok, false);
  assert.equal(r.violation?.kind, "invariant");
  assert.equal(r.violation?.invariant, "partial_means_some_filled");
  // Submit, Accept, then a zero-quantity Fill: nothing shorter can violate it.
  assert.equal(r.violation?.trace.length, 3);
  assert.deepEqual(r.violation?.trace.map((s) => s.event), ["Submit", "Accept", "Fill"]);
  assert.equal(r.violation?.trace[2].params.qty, 0n);
});

test("removing the fill bound lets the order overfill, caught as an invariant violation", () => {
  const broken = mutatedSpec(orderPath, [["filledQty + qty <= orderQty)", "true)"]]);
  const r = check(broken, { depth: 6 });
  assert.equal(r.ok, false);
  assert.equal(r.violation?.invariant, "filled_within_order");
});

test("a state cap is reported as truncated, not as exhaustive", () => {
  const r = check(orderSpec(), { maxStates: 20 });
  assert.equal(r.truncated, true);
  assert.equal(r.exhaustive, false);
});

test("the depth option bounds exploration", () => {
  const shallow = check(loadSpec(personPath), { depth: 0 });
  const deep = check(loadSpec(personPath), { depth: 4 });
  assert.equal(shallow.statesExplored, 1);
  assert.equal(deep.statesExplored, 3);
  assert.equal(shallow.depth, 0);
});

test("a depth bound that stops the search is not reported as exhaustive", () => {
  // person-lifecycle has successors beyond depth 1, so a depth-1 search stops with states still unexpanded.
  const shallow = check(loadSpec(personPath), { depth: 1 });
  assert.equal(shallow.ok, true);
  assert.equal(shallow.depthLimited, true);
  assert.equal(shallow.exhaustive, false, "states remain unexpanded at the depth bound, so the result must not claim exhaustive");
  assert.equal(check(loadSpec(personPath), { depth: 50 }).exhaustive, true, "with room to finish, it is exhaustive again");
});

test("a state-cap stop is truncated, not depth-limited", () => {
  const r = check(loadSpec(personPath), { depth: 50, maxStates: 2 });
  assert.equal(r.truncated, true);
  assert.equal(r.depthLimited, false, "the search stopped at the state cap, not at the depth bound");
  assert.equal(r.exhaustive, false);
});
