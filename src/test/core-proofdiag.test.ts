// Failed proofs explained in spec terms (src/proofdiag.ts), and the `gatekeeper lean` failure output.
// The diagnosis tests need no Lean. The end-to-end tests run `lake build` and are skipped without lake.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { buildIR, irJson } from "../ir.js";
import { generateLean, Ir } from "../lean.js";
import { diagnose, parseLakeTimings, parseProfilerTimings } from "../proofdiag.js";
import { loadSpec } from "../spec.js";
import { repo } from "./core-fixtures.js";

const nonInductive = join(repo, "spec", "proof-failures", "non-inductive.yaml");
const wrong = join(repo, "spec", "proof-failures", "wrong-invariant.yaml");

function irOf(path: string): Ir {
  return JSON.parse(irJson(loadSpec(path))) as Ir;
}
function diagnoseObligation(path: string, id: string) {
  const ir = irOf(path);
  const ob = generateLean(ir).obligations.find((o) => o.id === id)!;
  return diagnose(ir, [ob])[0];
}

test("obligations record the event and transitions they are about", () => {
  const obs = generateLean(irOf(wrong)).obligations;
  assert.equal(obs.find((o) => o.id === "preserves_Add")!.event, "Add");
  assert.ok(buildIR(loadSpec(nonInductive)).invariants.length === 1);
});

test("diagnosis: a genuinely wrong invariant gets a reachable counterexample trace", () => {
  const d = diagnoseObligation(wrong, "preserves_Add");
  assert.equal(d.verdict, "reachable");
  assert.equal(d.invariant, "total_at_most_5");
  assert.equal(d.transition, 0);
  assert.deepEqual(d.state, { total: "3", open: "true" });
  assert.deepEqual(d.next, { total: "6", open: "true" });
  const text = d.lines.join("\n");
  assert.match(text, /invariant total_at_most_5 \(total <= 5\) is broken by transitions\[0\] \(on Add, when open && total \+ n <= 10/);
  assert.match(text, /trace +Add\(n: 3\)/);
  assert.match(text, /the spec is wrong/);
  JSON.stringify(d); // serialisable: no BigInt left in it
});

test("diagnosis: a true but non-inductive invariant gets an unreachable state and a hint", () => {
  const d = diagnoseObligation(nonInductive, "preserves_Step");
  assert.equal(d.verdict, "not-inductive");
  assert.equal(d.invariant, "small");
  assert.deepEqual(d.state, { a: "0", b: "5" });
  assert.deepEqual(d.next, { a: "1", b: "6" });
  const text = d.lines.join("\n");
  assert.match(text, /not inductive/);
  assert.match(text, /supporting invariant/);
  assert.match(text, /transitions\[0\] \(on Step, when a < 5/);
});

test("diagnosis: an initial state that breaks an invariant, and a bound that a transition overflows", () => {
  const ir = irOf(wrong);
  ir.invariants[0].expr = { k: "bin", op: ">", l: { k: "ref", name: "total", scope: "field", type: "int" }, r: { k: "int", v: "0", type: "int" }, type: "bool" };
  const initial = generateLean(ir).obligations.find((o) => o.kind === "initial")!;
  const d = diagnose(ir, [initial])[0];
  assert.equal(d.verdict, "initial");
  assert.match(d.lines.join("\n"), /initial state breaks invariant total_at_most_5 \(total > 0\)/);

  const ir2 = irOf(wrong);
  ir2.invariants = [];
  const ob = generateLean(ir2).obligations.find((o) => o.id === "preserves_Add")!;
  // Remove the guard's protection against overflow: total + n <= 10 becomes always true.
  ir2.transitions[0].when = { k: "ref", name: "open", scope: "field", type: "bool" };
  const b = diagnose(ir2, [ob])[0];
  assert.equal(b.verdict, "reachable");
  assert.equal(b.invariant, "bounds of total");
  assert.match(b.lines.join("\n"), /the bound total in \[0, 10\]/);
});

test("diagnosis: a proof that fails with no counterexample says the tactic is at fault", () => {
  const ir = irOf(wrong);
  ir.invariants[0].expr = { k: "bool", v: true, type: "bool" };
  const ob = generateLean(ir).obligations.find((o) => o.id === "preserves_Add")!;
  const d = diagnose(ir, [ob])[0];
  assert.equal(d.verdict, "no-counterexample");
  assert.equal(d.exhaustive, true);
  assert.match(d.lines.join("\n"), /no counterexample exists/);
});

test("timings: lake and profiler output are parsed", () => {
  const lake = parseLakeTimings(
    "✔ [2/10] Built Gatekeeper.Counter.Model (1.6s)\n✖ [4/10] Building Gatekeeper.Counter.Proofs (900ms)\nerror: x\n",
  );
  assert.deepEqual(lake, [
    { name: "Gatekeeper.Counter.Model", ms: 1600, ok: true },
    { name: "Gatekeeper.Counter.Proofs", ms: 900, ok: false },
  ]);
  const prof = parseProfilerTimings(
    "[Elab.async] [0.404455] ✅️ elaborating proof of Gatekeeper.Counter.preserves_Tick\n[Elab.async] [0.1] ❌️ elaborating proof of Gatekeeper.Counter.preserves_Start\n",
  );
  assert.equal(prof[0].name, "preserves_Tick");
  assert.equal(Math.round(prof[0].ms), 404);
  assert.equal(prof[1].ok, false);
});

// ---- end to end: needs lake ----

const hasLake = spawnSync("lake", ["--version"], { encoding: "utf8", cwd: join(repo, "lean") }).status === 0;
const cli = resolve(dirname(fileURLToPath(import.meta.url)), "..", "cli.js");

function runLean(specPath: string, extra: string[] = []) {
  const dir = mkdtempSync(join(tmpdir(), "gk-proofdiag-"));
  const irFile = join(dir, "spec.ir.json");
  const ir = spawnSync(process.execPath, [cli, "ir", specPath, "--out", irFile], { encoding: "utf8" });
  assert.equal(ir.status, 0, ir.stderr);
  const r = spawnSync(process.execPath, [cli, "lean", irFile, "--out", join(dir, "lean"), "--native", join(dir, "native"), "--json", join(dir, "r.json"), ...extra], {
    encoding: "utf8",
    timeout: 300_000,
  });
  return { dir, r, json: existsSync(join(dir, "r.json")) ? JSON.parse(readFileSync(join(dir, "r.json"), "utf8")) : undefined };
}

test("lean: a wrong invariant exits 3 with a counterexample, timing and the raw log kept aside", { skip: !hasLake && "lake not found", timeout: 300_000 }, () => {
  const { dir, r, json } = runLean(wrong);
  assert.equal(r.status, 3);
  assert.match(r.stderr, /OBLIGATION FAILED preserves_Add/);
  assert.match(r.stderr, /invariant total_at_most_5 \(total <= 5\) is broken by transitions\[0\]/);
  assert.match(r.stderr, /raw Lean output: /);
  assert.doesNotMatch(r.stdout + r.stderr, /omega could not prove/); // raw output only behind --verbose
  assert.match(r.stdout, /proof time: [\d.]+m?s total/);
  assert.equal(json.ok, false);
  assert.equal(json.failed[0].verdict, "reachable");
  assert.ok(json.timing.totalMs > 0);
  assert.match(readFileSync(json.log, "utf8"), /error: .*Proofs\.lean/);
  assert.ok(dir);
});

test("lean: a non-inductive invariant exits 3 with an unreachable state and --verbose shows the raw output", { skip: !hasLake && "lake not found", timeout: 300_000 }, () => {
  const { r, json } = runLean(nonInductive, ["--verbose", "--profile"]);
  assert.equal(r.status, 3);
  assert.match(r.stderr, /OBLIGATION FAILED preserves_Step/);
  assert.match(r.stderr, /not inductive/);
  assert.match(r.stderr, /state +\{ a: 0, b: 5 \}/);
  assert.match(r.stdout, /error: .*Proofs\.lean/);
  assert.equal(json.failed[0].verdict, "not-inductive");
  assert.ok(json.timing.theorems.some((t: { name: string }) => t.name === "preserves_Step"));
});

test("lean: a passing spec prints proof time and exits 0", { skip: !hasLake && "lake not found", timeout: 300_000 }, () => {
  const { r, json } = runLean(join(repo, "spec", "counter.yaml"));
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /proofs checked: \d+ obligations/);
  assert.match(r.stdout, /proof time: /);
  assert.equal(json.ok, true);
});
