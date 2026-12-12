// Onboarding commands: `gatekeeper init` (src/init.ts), `gatekeeper doctor` (src/doctor.ts) and --version.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { check } from "../check.js";
import { runDoctor } from "../doctor.js";
import { init } from "../init.js";
import { LEAN_TOOLCHAIN } from "../lean.js";
import { loadSpec } from "../spec.js";
import { repo } from "./core-fixtures.js";

const cli = join(repo, "dist", "cli.js");

test("init: writes a starter spec that validates and whose invariant holds", () => {
  const dir = mkdtempSync(join(tmpdir(), "gk-init-"));
  const r = init(dir);
  assert.equal(r.code, 0);
  const spec = loadSpec(join(dir, "gatekeeper", "ticket.yaml"));
  assert.equal(spec.name, "ticket");
  const c = check(spec);
  assert.ok(c.ok, "the starter spec's invariant must hold");
  assert.ok(c.exhaustive, "the starter spec is small enough to check exhaustively");
});

test("init: never overwrites an existing spec", () => {
  const dir = mkdtempSync(join(tmpdir(), "gk-init-"));
  assert.equal(init(dir).code, 0);
  const r = init(dir);
  assert.equal(r.code, 4);
  assert.match(r.lines.join("\n"), /already exists/);
});

test("doctor: checks Node, elan and the pinned Lean release as required tools", () => {
  const checks = runDoctor();
  const required = checks.filter((c) => c.required).map((c) => c.name);
  assert.deepEqual(required, ["Node.js", "elan", `Lean ${LEAN_TOOLCHAIN.split(":")[1]}`]);
  const node = checks.find((c) => c.name === "Node.js")!;
  assert.ok(node.ok, "the tests run on a supported Node.js");
  for (const c of checks) if (!c.ok) assert.ok(c.fix, `${c.name} is missing but has no fix hint`);
});

test("cli: --version prints the package version", () => {
  const pkg = JSON.parse(readFileSync(join(repo, "package.json"), "utf8")) as { version: string };
  const r = spawnSync(process.execPath, [cli, "--version"], { encoding: "utf8" });
  assert.equal(r.status, 0);
  assert.equal(r.stdout.trim(), pkg.version);
});

test("cli: --help prints usage and exits 0", () => {
  const r = spawnSync(process.execPath, [cli, "--help"], { encoding: "utf8" });
  assert.equal(r.status, 0);
  assert.match(r.stdout, /gatekeeper init/);
  assert.match(r.stdout, /gatekeeper doctor/);
});

test("build: the Windows toolchain selection reports a missing compiler and uses Ninja with Lean's clang", async () => {
  const { windowsToolchainArgs } = await import("../build.js");
  const missing = windowsToolchainArgs(join(tmpdir(), "no-such-lean-prefix"));
  assert.ok("error" in missing);
  assert.match(missing.error, /clang\.exe not found/);
  const dir = mkdtempSync(join(tmpdir(), "gk-prefix-"));
  mkdirSync(join(dir, "bin"));
  writeFileSync(join(dir, "bin", "clang.exe"), "");
  const r = windowsToolchainArgs(dir);
  // Ninja may be absent on the machine running the tests; either answer must be well formed.
  if ("args" in r) {
    assert.deepEqual(r.args.slice(0, 2), ["-G", "Ninja"]);
    assert.ok(r.args[2].startsWith("-DCMAKE_C_COMPILER=") && !r.args[2].includes("\\"));
  } else {
    assert.match(r.error, /ninja not found/);
  }
});
