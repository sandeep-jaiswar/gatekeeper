// The test oracle. Expected results in `gatekeeper test` come from the Lean model: the generated executable
// gk_oracle (lean/GatekeeperOracle.lean) answers each step with the proved `step` function. The reference
// interpreter is kept as a second, independent implementation: every oracle answer is cross-checked against it,
// so a fault in either generator shows up as an oracle disagreement instead of a wrong verdict.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Value } from "./expr.js";
import { step as interpret, Params, State } from "./interpreter.js";
import { ORACLE_ERRORS } from "./lean.js";
import { LineProcess } from "./lineproc.js";
import type { ScalarType, Spec } from "./spec.js";

export interface OracleStep {
  applied: boolean;
  next: State;
}

export interface Oracle {
  readonly name: string;
  abi(): Promise<number | undefined>;
  step(state: State, event: string, params: Params): Promise<OracleStep>;
  close(): void;
}

// The oracle could not answer: a protocol fault, a crash, or a spec error the proofs should have ruled out.
export class OracleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OracleError";
  }
}

// ---- integer slot codec (the oracle's wire format, the same values as the C ABI) ----

export function toSlot(t: ScalarType, v: Value): string {
  if (t.kind === "int") return String(v);
  if (t.kind === "bool") return v ? "1" : "0";
  const i = t.members.indexOf(v as string);
  // An out-of-domain enum value is sent as an impossible ordinal; the oracle rejects it.
  return String(i === -1 ? t.members.length : i);
}

export function fromSlot(t: ScalarType, s: string): Value {
  if (!/^-?\d+$/.test(s)) throw new OracleError(`not an integer: ${s}`);
  if (t.kind === "int") return BigInt(s);
  if (t.kind === "bool") return s === "1";
  const m = t.members[Number(s)];
  if (m === undefined) throw new OracleError(`enum ordinal ${s} out of range for ${t.of}`);
  return m;
}

const DEFAULT_TIMEOUT_MS = 10_000;

export class LeanOracle implements Oracle {
  readonly name = "lean";
  private proc: LineProcess;

  constructor(
    private spec: Spec,
    readonly exe: string,
    private timeoutMs = DEFAULT_TIMEOUT_MS,
  ) {
    this.proc = new LineProcess("Lean oracle", exe, []);
  }

  async abi(): Promise<number> {
    const a = await this.proc.request("abi", this.timeoutMs);
    const m = /^abi (\d+)$/.exec(a);
    if (!m) throw new OracleError(`unexpected answer to abi: ${a}`);
    return Number(m[1]);
  }

  async step(state: State, event: string, params: Params): Promise<OracleStep> {
    const ev = this.spec.events.find((e) => e.name === event);
    if (!ev) throw new OracleError(`unknown event ${event}`);
    const words = [
      "step",
      String(ev.index),
      ...this.spec.fields.map((f) => toSlot(f.type, state[f.name])),
      ...ev.params.map((p) => toSlot(p.type, params[p.name])),
    ];
    let answer: string;
    try {
      answer = await this.proc.request(words.join(" "), this.timeoutMs);
    } catch (e) {
      throw new OracleError((e as Error).message);
    }
    const parts = answer.trim().split(/\s+/);
    if (parts[0] === "err") {
      throw new OracleError(`Lean oracle: ${ORACLE_ERRORS[parts[1]] ?? `error ${parts[1]}`} (${event})`);
    }
    if (parts[0] !== "ok" || parts.length !== this.spec.fields.length + 2) {
      throw new OracleError(`malformed oracle answer: ${answer}`);
    }
    const next: State = {};
    this.spec.fields.forEach((f, i) => (next[f.name] = fromSlot(f.type, parts[i + 2])));
    return { applied: parts[1] === "1", next };
  }

  close(): void {
    this.proc.close();
  }
}

// The reference interpreter as an oracle. Used by unit tests and by `--oracle interpreter` for a quick local
// loop without a Lean build; a run with it is reported as unproved.
export class InterpreterOracle implements Oracle {
  readonly name = "interpreter";
  constructor(private spec: Spec) {}
  async abi(): Promise<undefined> {
    return undefined;
  }
  async step(state: State, event: string, params: Params): Promise<OracleStep> {
    try {
      const r = interpret(this.spec, state, event, params);
      return { applied: r.applied, next: r.next };
    } catch (e) {
      throw new OracleError((e as Error).message);
    }
  }
  close(): void {}
}

export function oracleExePath(leanDir: string): string {
  const exe = process.platform === "win32" ? "gk_oracle.exe" : "gk_oracle";
  return join(resolve(leanDir), ".lake", "build", "bin", exe);
}

// Builds the proofs and the oracle executable in a Lake package directory (incremental). The library target
// includes Proofs.lean, so a model whose proofs fail never answers a test. Returns the executable path or an error.
export function buildOracle(leanDir: string): { exe?: string; error?: string } {
  const dir = resolve(leanDir);
  if (!existsSync(join(dir, "GatekeeperOracle.lean"))) {
    return { error: `${dir} has no GatekeeperOracle.lean; regenerate it with: gatekeeper lean <spec.ir.json> --out ${leanDir}` };
  }
  const r = spawnSync("lake", ["build", "Gatekeeper", "gk_oracle"], { cwd: dir, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (r.error) {
    const missing = (r.error as NodeJS.ErrnoException).code === "ENOENT";
    return { error: missing ? "lake not found on PATH. Install elan; the toolchain is pinned in lean-toolchain." : String(r.error) };
  }
  if (r.status !== 0) return { error: `lake build Gatekeeper gk_oracle failed (a proof or the oracle did not build):\n${r.stdout}${r.stderr}` };
  const exe = oracleExePath(dir);
  if (!existsSync(exe)) return { error: `lake build succeeded but ${exe} is missing` };
  return { exe };
}
