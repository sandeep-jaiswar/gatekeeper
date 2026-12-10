// Stage 4 and 5 of the core: `lake build` for the generated Lean model, then CMake for the native library.
// Exit codes follow docs/plan/02-core-architecture.md: 2 = proof obligation failed, 3 = native build failed,
// 4 = a required tool is missing or misconfigured.
import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";

export const BUILD_OK = 0;
export const BUILD_PROOF_FAILED = 2;
export const BUILD_NATIVE_FAILED = 3;
export const BUILD_CONFIG = 4;

export interface BuildOptions {
  /** Lake package directory (contains lakefile.toml and lean-toolchain). */
  lean: string;
  /** Directory that holds the native CMakeLists.txt and the generated C shim. */
  native: string;
  /** CMake build directory for the native library. */
  out: string;
  /** Extra arguments passed to the CMake configure step, e.g. ["-G", "Ninja"] on Windows. */
  cmakeArgs: string[];
  /** CMake target to build. Omitted = all targets, including the C ABI test. */
  target?: string;
}

export interface BuildResult {
  code: number;
  message: string;
}

interface RunResult {
  ok: boolean;
  missing: boolean;
  output: string;
}

function run(cmd: string, args: string[], cwd?: string): RunResult {
  const r = spawnSync(cmd, args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (r.error) {
    const missing = (r.error as NodeJS.ErrnoException).code === "ENOENT";
    return { ok: false, missing, output: missing ? `${cmd} not found on PATH` : String(r.error) };
  }
  return { ok: r.status === 0, missing: false, output: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}

export function build(opts: BuildOptions): BuildResult {
  const leanDir = resolve(opts.lean);
  const nativeDir = resolve(opts.native);
  const outDir = resolve(opts.out);

  const lake = run("lake", ["build"], leanDir);
  if (lake.missing) {
    return { code: BUILD_CONFIG, message: "lake not found on PATH. Install elan; the toolchain is pinned in lean/lean-toolchain." };
  }
  if (!lake.ok) {
    return { code: BUILD_PROOF_FAILED, message: `lake build failed:\n${lake.output}` };
  }

  const prefix = run("lean", ["--print-prefix"], leanDir);
  if (!prefix.ok) {
    return { code: BUILD_CONFIG, message: `lean --print-prefix failed: ${prefix.output}` };
  }
  const leanPrefix = prefix.output.trim();
  const irDir = join(leanDir, ".lake", "build", "ir");

  mkdirSync(outDir, { recursive: true });
  const configure = run(
    "cmake",
    ["-S", nativeDir, "-B", outDir, `-DLEAN_PREFIX=${leanPrefix}`, `-DLEAN_IR_DIR=${irDir}`, ...opts.cmakeArgs],
  );
  if (configure.missing) {
    return { code: BUILD_CONFIG, message: "cmake not found on PATH." };
  }
  if (!configure.ok) {
    return { code: BUILD_NATIVE_FAILED, message: `cmake configure failed:\n${configure.output}` };
  }

  const compile = run("cmake", [
    "--build", outDir, "--config", "Release",
    ...(opts.target ? ["--target", opts.target] : []),
  ]);
  if (!compile.ok) {
    return { code: BUILD_NATIVE_FAILED, message: `cmake build failed:\n${compile.output}` };
  }
  return { code: BUILD_OK, message: `built native library in ${outDir}` };
}
