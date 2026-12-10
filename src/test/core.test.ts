import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseExpr, evaluate, euclidDiv } from "../expr.js";
import { loadSpec, SpecError } from "../spec.js";
import { initialState, step } from "../interpreter.js";
import { check } from "../check.js";
import { generateLean } from "../lean.js";
import { buildIR, irJson } from "../ir.js";
import { generateTraces, replay, Trace } from "../traces.js";

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, "../..");
const specPath = join(repo, "spec", "order-lifecycle.yaml");
const spec = loadSpec(specPath);

function withSpec(mutate: (yaml: string) => string): string {
  const dir = mkdtempSync(join(tmpdir(), "gk-"));
  const file = join(dir, "spec.yaml");
  // Normalise line endings so the string edits below match on Windows checkouts (core.autocrlf).
  writeFileSync(file, mutate(readFileSync(specPath, "utf8").replace(/\r\n/g, "\n")));
  return file;
}

test("expressions: precedence, ternary, in-lists and enum constants", () => {
  const env = { a: 2n, b: 3n, s: "FILLED", FILLED: "FILLED", NEW: "NEW" };
  assert.equal(evaluate(parseExpr("a + b * 2"), env), 8n);
  assert.equal(evaluate(parseExpr("a < b && !(a == b)"), env), true);
  assert.equal(evaluate(parseExpr("a == 2 ? 10 : 20"), env), 10n);
  assert.equal(evaluate(parseExpr("s in [FILLED, NEW]"), env), true);
});

test("euclidean division matches Lean Int division for negative dividends", () => {
  assert.equal(euclidDiv(-7n, 2n), -4n);
  assert.equal(euclidDiv(7n, 2n), 3n);
});

test("validator rejects an int type without bounds", () => {
  const file = withSpec((y) => y.replace("Qty:   { type: int, min: 0, max: 1000000000 }", "Qty: { type: int, min: 0 }"));
  assert.throws(() => loadSpec(file), (e: unknown) => e instanceof SpecError && /int-bounds/.test(e.message));
});

test("validator rejects overlapping transitions without disjoint guards", () => {
  const file = withSpec((y) => y.replace("  - on: Accept\n    from: NEW\n", "  - on: Accept\n    from: NEW\n  - on: Accept\n    from: NEW\n"));
  assert.throws(() => loadSpec(file), /determinism/);
});

test("validator rejects a type error in a guard", () => {
  const file = withSpec((y) => y.replace("guard: qty > 0", "guard: status + 1"));
  assert.throws(() => loadSpec(file), /type/);
});

test("interpreter: partial fill then complete reaches FILLED", () => {
  let s = initialState(spec);
  s = step(spec, s, "Submit", { qty: 100n }).next;
  s = step(spec, s, "Accept", {}).next;
  const partial = step(spec, s, "Fill", { qty: 40n });
  assert.equal(partial.applied, true);
  const done = step(spec, partial.next, "Fill", { qty: 60n });
  assert.equal(done.next.status, "FILLED");
});

test("interpreter: overfill is rejected and state is unchanged", () => {
  let s = initialState(spec);
  s = step(spec, s, "Submit", { qty: 100n }).next;
  s = step(spec, s, "Accept", {}).next;
  const r = step(spec, s, "Fill", { qty: 150n });
  assert.equal(r.applied, false);
  assert.deepEqual(r.next, s);
});

test("interpreter: parameter outside its declared range is rejected", () => {
  const r = step(spec, initialState(spec), "Submit", { qty: 2000000000n });
  assert.equal(r.applied, false);
});

test("model checker: the order-lifecycle spec holds its invariants to depth 6", () => {
  const r = check(spec);
  assert.equal(r.ok, true, JSON.stringify(r.violation));
  assert.ok(r.statesExplored > 1);
});

test("model checker: a spec missing the fill guard is caught with a counterexample", () => {
  const file = withSpec((y) => y.replace(/    guard: qty > 0 && filledQty \+ qty <= orderQty\r?\n/, ""));
  const broken = loadSpec(file);
  const r = check(broken, 4);
  assert.equal(r.ok, false);
  // Either guard-protected invariant may be reported first: a zero-quantity fill breaks the second.
  assert.ok(["filled-within-order", "partial-means-some-filled"].includes(r.violation?.invariant ?? ""));
});

test("model checker: a spec missing only the zero-quantity guard is caught", () => {
  const file = withSpec((y) => y.replace("guard: qty > 0 && filledQty + qty <= orderQty", "guard: filledQty + qty <= orderQty"));
  const broken = loadSpec(file);
  const r = check(broken, 4);
  assert.equal(r.ok, false);
  assert.equal(r.violation?.invariant, "partial-means-some-filled");
});

test("regression traces in spec/traces all replay cleanly", () => {
  const dir = join(repo, "spec", "traces");
  for (const f of readdirSync(dir).filter((x) => x.endsWith(".json"))) {
    const trace = JSON.parse(readFileSync(join(dir, f), "utf8")) as Trace;
    assert.equal(replay(spec, trace), undefined, f);
  }
});

test("generated traces replay against the interpreter (self-consistency)", () => {
  for (const t of generateTraces(spec, 7, 25, 10)) {
    assert.equal(replay(spec, t), undefined, t.name);
  }
});

test("trace generation is deterministic for a given seed", () => {
  const a = JSON.stringify(generateTraces(spec, 42, 5, 8));
  const b = JSON.stringify(generateTraces(spec, 42, 5, 8));
  assert.equal(a, b);
});

test("Lean generation is deterministic and names the proof obligations", () => {
  const a = generateLean(spec);
  const b = generateLean(spec);
  assert.equal(a.model, b.model);
  assert.match(a.model, /def step \(s : Machine\) : Event → Result/);
  assert.match(a.model, /def invariantHolds \(s : Machine\) : Bool/);
  assert.match(a.proofs, /theorem step_preserves/);
  assert.match(a.exports, /@\[export order_lifecycle_applied\]/);
  assert.match(a.header, /gk_order_lifecycle_step/);
});

test("IR: deterministic, carries bounds and an ABI version that tracks the spec", () => {
  const a = irJson(spec);
  assert.equal(a, irJson(spec));
  const ir = JSON.parse(a);
  assert.equal(ir.ir, 1);
  assert.equal(ir.cPrefix, "gk_order_lifecycle");
  assert.equal(ir.events.map((e: { name: string }) => e.name).join(","), "Submit,Accept,Fill,Cancel,Reject");
  assert.deepEqual(ir.state.find((f: { name: string }) => f.name === "filledQty").max, "1000000000");
  assert.equal(typeof ir.abiVersion, "number");
  assert.ok(ir.abiVersion >= 0 && ir.abiVersion <= 0xffffffff);

  // Changing a bound changes the ABI version, so a stale native library is detected.
  const changed = loadSpec(withSpec((y) => y.replace("max: 1000000000", "max: 999999999")));
  assert.notEqual(buildIR(changed).abiVersion, ir.abiVersion);
});

test("C ABI: header declares abi_version and init returns a status; shim initialises once, thread-safely", () => {
  const g = generateLean(spec);
  const version = buildIR(spec).abiVersion;
  assert.match(g.header, /uint32_t gk_order_lifecycle_abi_version\(void\);/);
  assert.match(g.header, new RegExp(`GK_ORDER_LIFECYCLE_ABI_VERSION ${version}u`));
  assert.match(g.header, /int gk_order_lifecycle_init\(void\);/);
  assert.match(g.shim, /pthread_once\(&init_once, init_body\)/);
  assert.match(g.shim, /InitOnceExecuteOnce\(&init_once, init_once_cb/);
  assert.doesNotMatch(g.shim, /static int initialised/);
});

test("build: a missing toolchain is a configuration error (exit 4), not a proof failure", () => {
  const cli = join(here, "..", "cli.js");
  // An empty PATH means `lake` cannot be found, whatever is installed on the machine.
  const r = spawnSync(process.execPath, [cli, "build", "--lean", join(repo, "lean")], {
    env: { PATH: "" },
    encoding: "utf8",
  });
  assert.equal(r.status, 4, r.stderr);
  assert.match(r.stderr, /lake not found on PATH/);
});
