// `gatekeeper doctor`: checks that this machine has what Gatekeeper needs and says how to install what is
// missing. Required: Node.js and elan with the pinned Lean release (proofs and the test oracle). Optional:
// the languages the generated adapters and the Java binding use.
import { spawnSync } from "node:child_process";
import { LEAN_TOOLCHAIN } from "./lean.js";

export interface Check {
  name: string;
  required: boolean;
  ok: boolean;
  detail: string;
  fix?: string;
}

const WIN = process.platform === "win32";

const ELAN_INSTALL = WIN
  ? "install elan: see https://github.com/leanprover/elan#installation, or run scripts/install.ps1 from the Gatekeeper repository"
  : "install elan: curl -sSfL https://raw.githubusercontent.com/leanprover/elan/master/elan-init.sh | sh -s -- -y --default-toolchain none";

// Runs a command and returns its first output line, or undefined when it cannot be run. Uses a shell on
// Windows so that .cmd launchers (mvn, npm) are found; the commands are fixed strings, never user input.
function run(cmd: string, args: string[]) {
  // With a shell, Node wants one command string rather than an argument list.
  return WIN
    ? spawnSync([cmd, ...args].join(" "), { encoding: "utf8", shell: true, timeout: 30_000 })
    : spawnSync(cmd, args, { encoding: "utf8", timeout: 30_000 });
}

function probe(cmd: string, args: string[]): string | undefined {
  const r = run(cmd, args);
  if (r.error || r.status !== 0) return undefined;
  const out = `${r.stdout ?? ""}\n${r.stderr ?? ""}`.trim();
  return out.split(/\r?\n/)[0]?.trim() ?? "";
}

function nodeCheck(): Check {
  const major = Number(process.versions.node.split(".")[0]);
  return {
    name: "Node.js",
    required: true,
    ok: major >= 20,
    detail: `v${process.versions.node}`,
    fix: major >= 20 ? undefined : "install Node.js 20 or later from https://nodejs.org",
  };
}

function elanChecks(): Check[] {
  const version = probe("elan", ["--version"]);
  if (version === undefined) {
    return [
      { name: "elan", required: true, ok: false, detail: "not found on PATH", fix: ELAN_INSTALL },
      { name: `Lean ${LEAN_TOOLCHAIN.split(":")[1]}`, required: true, ok: false, detail: "needs elan", fix: `after elan: elan toolchain install ${LEAN_TOOLCHAIN}` },
    ];
  }
  const r = run("elan", ["toolchain", "list"]);
  const installed = (r.stdout ?? "").split(/\r?\n/).some((l) => l.trim().startsWith(LEAN_TOOLCHAIN));
  return [
    { name: "elan", required: true, ok: true, detail: version },
    {
      name: `Lean ${LEAN_TOOLCHAIN.split(":")[1]}`,
      required: true,
      ok: installed,
      detail: installed ? LEAN_TOOLCHAIN : "not installed yet",
      fix: installed ? undefined : `elan toolchain install ${LEAN_TOOLCHAIN}   (otherwise the first proof run downloads it)`,
    },
  ];
}

function optional(name: string, usedFor: string, candidates: [string, string[]][], fix: string): Check {
  for (const [cmd, args] of candidates) {
    const v = probe(cmd, args);
    if (v !== undefined) return { name, required: false, ok: true, detail: v };
  }
  return { name, required: false, ok: false, detail: `not found (needed only for ${usedFor})`, fix };
}

export function runDoctor(): Check[] {
  return [
    nodeCheck(),
    ...elanChecks(),
    optional("Python", "Python adapters", [["python3", ["--version"]], ["python", ["--version"]]], "install Python 3.9 or later"),
    optional("Go", "Go adapters", [["go", ["version"]]], "install Go 1.21 or later from https://go.dev/dl"),
    optional("Java", "the Java binding", [["java", ["-version"]]], "install a JDK 17 or later"),
    optional("Maven", "the Java Maven plugin", [["mvn", ["-v"]]], "install Maven 3.9 or later"),
  ];
}

// Prints the report; returns true when every required check passed.
export function printDoctor(checks: Check[], version: string): boolean {
  console.log(`gatekeeper ${version} on ${process.platform}-${process.arch}`);
  for (const c of checks) {
    const mark = c.ok ? "ok     " : c.required ? "MISSING" : "absent ";
    console.log(`  ${mark} ${c.name.padEnd(12)} ${c.detail}`);
    if (!c.ok && c.fix) console.log(`          ${"".padEnd(12)} -> ${c.fix}`);
  }
  const ready = checks.every((c) => c.ok || !c.required);
  console.log(ready ? "ready: every required tool is installed" : "not ready: install the MISSING tools above, then run gatekeeper doctor again");
  return ready;
}
