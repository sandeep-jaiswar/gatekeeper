// Supply-chain pins: the CI setup action and both install scripts fetch the elan installer from one pinned
// release and check its SHA-256 before running it. These tests keep the three places in step.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { LEAN_TOOLCHAIN } from "../lean.js";
import { repo } from "./core-fixtures.js";

const read = (...p: string[]) => readFileSync(join(repo, ...p), "utf8");
const action = read(".github", "actions", "setup-lean", "action.yml");
const sh = read("scripts", "install.sh");
const ps1 = read("scripts", "install.ps1");
const ci = read(".github", "workflows", "ci.yml");

function pick(text: string, re: RegExp, what: string): string {
  const m = re.exec(text);
  assert.ok(m, `${what} not found`);
  return m[1];
}

test("supply chain: the CI action and both install scripts pin the same elan release", () => {
  const fromAction = pick(action, /ELAN_VERSION:\s*(v\d+\.\d+\.\d+)/, "ELAN_VERSION in the setup-lean action");
  const fromSh = pick(sh, /^ELAN_VERSION="(v\d+\.\d+\.\d+)"/m, "ELAN_VERSION in install.sh");
  const fromPs1 = pick(ps1, /^\$ElanVersion = '(v\d+\.\d+\.\d+)'/m, "$ElanVersion in install.ps1");
  assert.equal(fromSh, fromAction);
  assert.equal(fromPs1, fromAction);
});

test("supply chain: the shell installer checksum is shared by CI and install.sh, and every pin is a SHA-256", () => {
  const fromAction = pick(action, /ELAN_INIT_SHA256:\s*([0-9a-f]+)/, "ELAN_INIT_SHA256 in the setup-lean action");
  const fromSh = pick(sh, /^ELAN_INIT_SHA256="([0-9a-f]+)"/m, "ELAN_INIT_SHA256 in install.sh");
  const fromPs1 = pick(ps1, /^\$ElanInitSha256 = '([0-9a-f]+)'/m, "$ElanInitSha256 in install.ps1");
  assert.equal(fromSh, fromAction, "CI and install.sh run the same elan-init.sh");
  for (const h of [fromAction, fromPs1]) assert.match(h, /^[0-9a-f]{64}$/);
});

test("supply chain: nothing fetches the elan installer from a moving branch", () => {
  for (const [name, text] of [["ci.yml", ci], ["action.yml", action], ["install.sh", sh], ["install.ps1", ps1]]) {
    assert.doesNotMatch(text, /leanprover\/elan\/(master|main)\//, `${name} fetches elan from a branch`);
  }
  assert.doesNotMatch(ci, /elan-init/, "CI jobs install elan through .github/actions/setup-lean only");
});

test("supply chain: both install scripts install the Lean toolchain the generator targets", () => {
  assert.equal(pick(sh, /^LEAN_TOOLCHAIN="([^"]+)"/m, "LEAN_TOOLCHAIN in install.sh"), LEAN_TOOLCHAIN);
  assert.equal(pick(ps1, /^\$LeanToolchain = '([^']+)'/m, "$LeanToolchain in install.ps1"), LEAN_TOOLCHAIN);
});
