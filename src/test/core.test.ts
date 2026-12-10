// Core: the example specs, interpreter semantics, and the migrated regression traces.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { initialState, Params, State, step } from "../interpreter.js";
import { loadSpec, SpecError, specFromDocument } from "../spec.js";
import { readTraceFile, replayTrace } from "../traces.js";
import { orderPath, orderSpec, personPath, specDir } from "./core-fixtures.js";

const spec = orderSpec();

function run(s: State, event: string, params: Params = {}): { applied: boolean; next: State; reason?: string } {
  const r = step(spec, s, event, params);
  return r.applied ? { applied: true, next: r.next } : { applied: false, next: r.next, reason: r.reason };
}

test("both migrated example specs load and validate", () => {
  assert.equal(orderSpec().transitions.length, 5);
  assert.equal(loadSpec(personPath).transitions.length, 3);
});

test("interpreter: partial fill then complete reaches FILLED", () => {
  let s = initialState(spec);
  s = run(s, "Submit", { qty: 100n }).next;
  s = run(s, "Accept").next;
  const partial = run(s, "Fill", { qty: 40n });
  assert.equal(partial.applied, true);
  assert.equal(partial.next.status, "PARTIALLY_FILLED");
  const done = run(partial.next, "Fill", { qty: 60n });
  assert.equal(done.next.status, "FILLED");
  assert.equal(done.next.filledQty, 100n);
});

test("interpreter: overfill is rejected with applied = false and the state unchanged", () => {
  let s = initialState(spec);
  s = run(s, "Submit", { qty: 100n }).next;
  s = run(s, "Accept").next;
  const r = run(s, "Fill", { qty: 150n });
  assert.equal(r.applied, false);
  assert.equal(r.reason, "no-transition");
  assert.deepEqual(r.next, s);
});

test("interpreter: a parameter outside its declared range is param-range", () => {
  const r = run(initialState(spec), "Submit", { qty: 2000000000n });
  assert.equal(r.applied, false);
  assert.equal(r.reason, "param-range");
});

test("interpreter: a missing parameter is param-range", () => {
  const r = run(initialState(spec), "Submit", {});
  assert.equal(r.reason, "param-range");
});

test("interpreter: an event with no enabled transition is no-transition", () => {
  const r = run(initialState(spec), "Accept");
  assert.equal(r.reason, "no-transition");
});

const swapSpec = specFromDocument("swap.yaml", parseYaml(`
spec: 2
name: swap
fields:
  a: { type: int, min: 0, max: 9, initial: 1 }
  b: { type: int, min: 0, max: 9, initial: 2 }
events:
  Swap: {}
transitions:
  - on: Swap
    when: a >= 0
    set: { a: b, b: a }
`));

test("interpreter: set right-hand sides read the pre-state and are simultaneous", () => {
  const r = step(swapSpec, { a: 1n, b: 2n }, "Swap", {});
  assert.equal(r.applied, true);
  assert.deepEqual(r.next, { a: 2n, b: 1n });
});

const priSpec = specFromDocument("priority.yaml", parseYaml(`
spec: 2
name: priority
fields:
  x: { type: int, min: 0, max: 9, initial: 0 }
events:
  Go:
    qty: { type: int, min: 0, max: 9 }
transitions:
  - on: Go
    when: qty > 5
    set: { x: 1 }
    priority: 0
  - on: Go
    when: true
    set: { x: 2 }
    priority: 1
`));

test("interpreter: the lowest priority among enabled transitions wins", () => {
  assert.equal(step(priSpec, { x: 0n }, "Go", { qty: 9n }).next.x, 1n);
  assert.equal(step(priSpec, { x: 0n }, "Go", { qty: 3n }).next.x, 2n);
});

const boundsSpec = specFromDocument("bounds.yaml", parseYaml(`
spec: 2
name: bounds
fields:
  x: { type: int, min: 0, max: 5, initial: 0 }
events:
  Inc: {}
transitions:
  - on: Inc
    when: true
    set: { x: x + 1 }
`));

test("interpreter: a result outside the bounds throws a bounds spec error, it does not wrap", () => {
  assert.equal(step(boundsSpec, { x: 4n }, "Inc", {}).next.x, 5n);
  assert.throws(
    () => step(boundsSpec, { x: 5n }, "Inc", {}),
    (e: unknown) => e instanceof SpecError && e.rule === "bounds",
  );
});

test("regression: every migrated trace in spec/traces and spec/person-traces replays", () => {
  const cases: [string, string][] = [
    [orderPath, join(specDir, "traces")],
    [personPath, join(specDir, "person-traces")],
  ];
  for (const [specFile, dir] of cases) {
    const s = loadSpec(specFile);
    let total = 0;
    for (const f of readdirSync(dir).filter((x) => x.endsWith(".jsonl"))) {
      for (const entry of readTraceFile(s, readFileSync(join(dir, f), "utf8"))) {
        total++;
        assert.ok(entry.trace, `${f}:${entry.line}: ${entry.error}`);
        assert.equal(replayTrace(s, entry.trace!), undefined, `${f}:${entry.line}`);
      }
    }
    assert.ok(total > 0, `no traces in ${dir}`);
  }
});

test("a corrupted expectation in a trace is a divergence", () => {
  const line = readFileSync(join(specDir, "traces", "partial-then-complete.jsonl"), "utf8").trim();
  const corrupted = line.replace('"filledQty":"40"', '"filledQty":"41"');
  assert.notEqual(corrupted, line);
  const [entry] = readTraceFile(spec, corrupted);
  assert.ok(entry.trace);
  assert.match(replayTrace(spec, entry.trace!) ?? "", /filledQty is 40, expected 41/);
});

test("the v1 original is rejected by the v2 loader", () => {
  assert.throws(
    () => loadSpec(join(specDir, "v1", "order-lifecycle.yaml")),
    (e: unknown) => e instanceof SpecError && e.rule === "spec-version",
  );
});
