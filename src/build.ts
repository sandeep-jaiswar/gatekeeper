// Stage 4 and 5 of the core: `lake build` for the generated Lean model, then CMake for the native library.
// Exit codes follow docs/plan/02-core-architecture.md: 2 = proof obligation failed, 3 = native build failed,
// 4 = a required tool is missing or misconfigured.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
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
  /** C prefix of the spec (e.g. gk_counter). Omitted = the CMakeLists default. */
  prefix?: string;
  /** C ABI test source for that spec. Empty string = no test. Omitted = the CMakeLists default. */
  cTest?: string;
  /** Directory holding the spec's generated C shim. Omitted = the native directory. */
  shimDir?: string;
  /** Generated JNI glue; omitted = build only the C ABI. */
  jniSource?: string;
  /** JNI library base name, without the _jni suffix; empty or omitted = use the C prefix. */
  jniLibrary?: string;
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

/** Runs `lake build` in a Lake package directory. Proof failures come back as BUILD_PROOF_FAILED. */
export function lakeBuild(leanDir: string): BuildResult {
  const dir = resolve(leanDir);
  const lake = run("lake", ["build"], dir);
  if (lake.missing) {
    return { code: BUILD_CONFIG, message: "lake not found on PATH. Install elan; the toolchain is pinned in lean/lean-toolchain." };
  }
  if (!lake.ok) {
    return { code: BUILD_PROOF_FAILED, message: `lake build failed:\n${lake.output}` };
  }
  return { code: BUILD_OK, message: lake.output };
}

/**
 * CMake arguments for Windows when the caller chose none: Ninja and the clang that ships with the Lean toolchain.
 * That needs no Visual Studio (dumpbin, a Developer shell); the sysroot flags live in native/CMakeLists.txt.
 * Returns an error message when Ninja is missing, because CMake would otherwise fall back to Visual Studio.
 */
export function windowsToolchainArgs(leanPrefix: string): { args: string[] } | { error: string } {
  const clang = join(leanPrefix, "bin", "clang.exe");
  if (!existsSync(clang)) {
    return { error: `${clang} not found. Pass --cmake-arg to choose a generator and compiler (for example a Visual Studio Developer shell).` };
  }
  if (run("ninja", ["--version"]).missing) {
    return {
      error:
        "ninja not found on PATH. On Windows `gatekeeper build` compiles with the clang that ships with Lean and needs Ninja: " +
        "pip install ninja, or winget install Ninja-build.Ninja. Alternatively pass --cmake-arg options to choose another generator.",
    };
  }
  return { args: ["-G", "Ninja", `-DCMAKE_C_COMPILER=${clang.replace(/\\/g, "/")}`] };
}

export function build(opts: BuildOptions): BuildResult {
  const leanDir = resolve(opts.lean);
  const nativeDir = resolve(opts.native);
  const outDir = resolve(opts.out);

  const lake = lakeBuild(leanDir);
  if (lake.code !== BUILD_OK) return lake;

  const prefix = run("lean", ["--print-prefix"], leanDir);
  if (!prefix.ok) {
    return { code: BUILD_CONFIG, message: `lean --print-prefix failed: ${prefix.output}` };
  }
  const leanPrefix = prefix.output.trim();
  const irDir = join(leanDir, ".lake", "build", "ir");

  mkdirSync(outDir, { recursive: true });
  const specArgs = [
    ...(opts.prefix ? [`-DGK_SPEC=${opts.prefix}`] : []),
    ...(opts.cTest !== undefined ? [`-DGK_C_TEST=${opts.cTest}`] : []),
    ...(opts.shimDir ? [`-DGK_SHIM_DIR=${resolve(opts.shimDir).replace(/\\/g, "/")}`] : []),
  ];
  const jniArgs = [
    `-DGK_JNI_SOURCE=${opts.jniSource ? resolve(opts.jniSource).replace(/\\/g, "/") : ""}`,
    `-DGK_JNI_LIBRARY=${opts.jniLibrary ?? ""}`,
  ];
  let cmakeArgs = opts.cmakeArgs;
  if (process.platform === "win32" && cmakeArgs.length === 0) {
    const win = windowsToolchainArgs(leanPrefix);
    if ("error" in win) return { code: BUILD_CONFIG, message: win.error };
    cmakeArgs = win.args;
  }
  const configure = run("cmake", [
    "-S", nativeDir, "-B", outDir, `-DLEAN_PREFIX=${leanPrefix}`, `-DLEAN_IR_DIR=${irDir}`, ...specArgs,
    // The legacy command accepts explicit overrides; the spec-driven build owns its JNI source and name.
    ...(opts.jniLibrary === undefined ? [...jniArgs, ...cmakeArgs] : [...cmakeArgs, ...jniArgs]),
  ]);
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
