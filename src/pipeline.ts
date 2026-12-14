// `gatekeeper build <spec.yaml>`: IR, Lean model with proofs, native library and (optionally) the Java binding from one
// spec, recorded in a manifest of digests. An unchanged build does nothing; `--check` fails when anything is stale.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, delimiter, dirname, join, relative, resolve } from "node:path";
import { parse } from "yaml";
import { build, BUILD_CONFIG, BUILD_NATIVE_FAILED, BUILD_OK } from "./build.js";
import { cPrefixOf, irJson } from "./ir.js";
import { runLeanCommand } from "./lean.js";
import type { Spec } from "./spec.js";

export const BUILD_STALE = 5;
export const MANIFEST_FILE = "gatekeeper-manifest.json";

export interface PipelineOptions {
  specPath: string;
  spec: Spec;
  /** Build directory: everything generated goes under it, except the Java sources (the Java config says where). */
  out: string;
  /** The Gatekeeper installation: its native/ and dist/ directories. */
  root: string;
  /** Java generator config (gatekeeper.yaml). Omitted = no Java binding. */
  javaConfig?: string;
  /** Classpath of gatekeeper-codegen and its dependencies; required with javaConfig. */
  codegenClasspath?: string;
  cmakeArgs: string[];
  /** Only report whether the build is current; write nothing. */
  check: boolean;
}

export interface Manifest {
  manifest: 1;
  spec: string;
  specSha256: string;
  /** Digest of everything else that shapes the output: Gatekeeper itself, options and the Java config. */
  inputsSha256: string;
  /** Path relative to the build directory (forward slashes) to SHA-256. */
  artifacts: Record<string, string>;
  /** Where the Java build finds what was generated, relative to the build directory. Present with --java. */
  java?: { sources: string; testSources?: string; testResources?: string; nativeDir: string };
}

export interface Layout {
  ir: string;
  lean: string;
  shim: string;
  native: string;
}

/** The steps that need external tools, separated so tests can replace them. Each returns an exit code. */
export interface Steps {
  lean(at: Layout): number;
  java(o: PipelineOptions, at: Layout): number;
  native(o: PipelineOptions, at: Layout, jniSource: string | undefined): number;
}

function sha256(data: string | Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

/** Every file under a path (or the path itself when it is a file), sorted. */
function filesUnder(path: string, skip: (name: string) => boolean = () => false): string[] {
  if (!existsSync(path)) return [];
  if (statSync(path).isFile()) return [path];
  return readdirSync(path)
    .filter((n) => !skip(n))
    .sort()
    .flatMap((n) => filesUnder(join(path, n), skip));
}

interface JavaPaths {
  output: string;
  traces?: string;
  nativeLibrary?: string;
}

/** The paths in a Java generator config, resolved against the config's directory as the generator resolves them. */
function javaPaths(config: string): JavaPaths {
  const doc = parse(readFileSync(config, "utf8"), { schema: "failsafe" }) as { java?: JavaPaths } | null;
  const base = dirname(resolve(config));
  const java = doc?.java;
  return {
    output: resolve(base, java?.output ?? "target/generated-sources/gatekeeper"),
    traces: java?.traces !== undefined ? resolve(base, java.traces) : undefined,
    nativeLibrary: java?.nativeLibrary,
  };
}

function inputsDigest(o: PipelineOptions, java: JavaPaths | undefined): string {
  const h = createHash("sha256");
  const add = (label: string, data: string | Buffer) => h.update(`${label}\0${sha256(data)}\n`);
  add("cmake", JSON.stringify(o.cmakeArgs));
  const addFiles = (label: string, path: string) => {
    for (const f of filesUnder(path, (n) => n === "test" || n === "tests")) {
      add(`${label}/${relative(path, f).replace(/\\/g, "/")}`, readFileSync(f));
    }
  };
  addFiles("dist", join(o.root, "dist"));
  addFiles("native", join(o.root, "native"));
  if (java) {
    add("java-config", readFileSync(o.javaConfig!));
    add("java-output", java.output);
    if (java.traces) addFiles("traces", java.traces);
    for (const entry of (o.codegenClasspath ?? "").split(delimiter).filter(Boolean)) addFiles(`codegen:${entry}`, entry);
  }
  return h.digest("hex");
}

/** Walk a Java root, including a linked root, without descending into linked subdirectories. */
function javaFiles(root: string): string[] {
  if (!existsSync(root) || !statSync(root).isDirectory()) return [];
  const entries = readdirSync(root, { withFileTypes: true }).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  return entries.flatMap((entry) => {
    const file = join(root, entry.name);
    if (entry.isDirectory()) return javaFiles(file);
    return entry.isFile() || (entry.isSymbolicLink() && existsSync(file) && statSync(file).isFile()) ? [file] : [];
  });
}

function javaRoots(out: string, java: Manifest["java"]): string[] {
  return [java?.sources, java?.testSources, java?.testResources]
    .filter((p): p is string => p !== undefined)
    .map((p) => resolve(out, p));
}

function checkManifest(out: string, specSha256: string, inputsSha256: string):
    { reasons: string[]; unlisted: Map<string, string[]> } {
  const file = join(out, MANIFEST_FILE);
  const unlisted = new Map<string, string[]>();
  if (!existsSync(file)) return { reasons: [`no ${MANIFEST_FILE} in ${out}`], unlisted };
  let m: Manifest;
  try {
    m = JSON.parse(readFileSync(file, "utf8")) as Manifest;
  } catch {
    return { reasons: [`${file} is not valid JSON`], unlisted };
  }
  const reasons: string[] = [];
  if (m.specSha256 !== specSha256) reasons.push("the spec changed");
  if (m.inputsSha256 !== inputsSha256) reasons.push("Gatekeeper, the build options or the Java inputs changed");
  const listed = new Set<string>();
  for (const [path, digest] of Object.entries(m.artifacts ?? {})) {
    const p = resolve(out, path);
    listed.add(p);
    if (!existsSync(p) || !statSync(p).isFile()) reasons.push(`${path} is missing`);
    else if (sha256(readFileSync(p)) !== digest) reasons.push(`${path} was changed`);
  }
  for (const root of javaRoots(out, m.java)) {
    const extra = javaFiles(root).filter((p) => !listed.has(p));
    unlisted.set(root, extra);
    for (const p of extra) reasons.push(`${relative(out, p)} is not in the build manifest`);
  }
  return { reasons, unlisted };
}

/** Why the recorded build is out of date, or nothing when it is current. */
export function staleReasons(out: string, specSha256: string, inputsSha256: string): string[] {
  return checkManifest(out, specSha256, inputsSha256).reasons;
}

/**
 * The directory holding the JNI library. CMake writes the library's path out, because a multi-configuration generator
 * such as Visual Studio puts it in Release/.
 */
export function jniDirectory(nativeDir: string): string {
  const file = join(nativeDir, "gk-jni-path-Release.txt");
  if (!existsSync(file)) return nativeDir;
  return dirname(readFileSync(file, "utf8").trim());
}

/** The shared libraries of a native build: those its load-order manifest lists, else every library it produced. */
export function nativeArtifacts(nativeDir: string, cOnlyPrefix?: string): string[] {
  const dir = cOnlyPrefix === undefined ? jniDirectory(nativeDir) : nativeDir;
  const order = join(dir, "gatekeeper-natives.txt");
  if (cOnlyPrefix === undefined && existsSync(order)) {
    const names = readFileSync(order, "utf8").split(/\r?\n/).filter(Boolean);
    return [order, ...names.map((n) => join(dir, n))];
  }
  // Multi-configuration generators (Visual Studio) put the libraries in Release/.
  return [dir, join(dir, "Release")]
    .filter((d) => existsSync(d))
    .flatMap((d) => readdirSync(d).filter((n) => {
      if (!/\.(so|dylib|dll)$/.test(n)) return false;
      if (cOnlyPrefix === undefined) return true;
      // Ignore JNI bundles left behind by a previous Java build in this CMake directory.
      const stem = n.slice(0, n.lastIndexOf("."));
      return stem === cOnlyPrefix || stem === `lib${cOnlyPrefix}`
        || /^lib(?:Init_shared|leanshared(?:_\d+)?)\.dll$/.test(n);
    }).sort().map((n) => join(d, n)));
}

function writeManifestOfNatives(o: PipelineOptions, at: Layout, library: string): number {
  const r = spawnSync("bash", [join(o.root, "native", "write-manifest.sh"), jniDirectory(at.native), library], { stdio: "inherit" });
  if (r.status === 0) return BUILD_OK;
  if (r.error) console.error(`cannot run native/write-manifest.sh: ${r.error.message}`);
  return BUILD_NATIVE_FAILED;
}

export function defaultSteps(): Steps {
  return {
    // Proves here, not in the native step, so a failed obligation is explained in spec terms.
    lean: (at) => runLeanCommand([at.ir, "--out", at.lean, "--native", at.shim]),
    java: (o, at) => {
      const out = join(o.out, "java");
      const r = spawnSync("java", [
        "-cp", o.codegenClasspath!, "io.gatekeeper.codegen.Main", "--ir", at.ir, "--config", resolve(o.javaConfig!),
        "--native-out", join(out, "native"), "--test-out", join(out, "test"), "--test-resources-out", join(out, "test-resources"),
      ], { stdio: "inherit" });
      if (r.error) {
        console.error(`cannot run java: ${r.error.message}`);
        return BUILD_CONFIG;
      }
      return r.status ?? BUILD_CONFIG;
    },
    native: (o, at, jniSource) => {
      const prefix = cPrefixOf(o.spec);
      const jniLibrary = jniSource ? basename(jniSource, "_jni.c") : undefined;
      // The shim and JNI source are options of build(), not cmakeArgs, so its Windows toolchain choice still applies.
      const r = build({
        lean: at.lean,
        native: join(o.root, "native"),
        out: at.native,
        cmakeArgs: o.cmakeArgs,
        prefix,
        cTest: "",
        shimDir: at.shim,
        jniSource,
        jniLibrary: jniLibrary ?? "",
      });
      if (r.code !== BUILD_OK) {
        console.error(r.message);
        return r.code;
      }
      if (!jniSource) return BUILD_OK;
      const ext = process.platform === "win32" ? "dll" : process.platform === "darwin" ? "dylib" : "so";
      const library = `${process.platform === "win32" ? "" : "lib"}${jniLibrary}_jni.${ext}`;
      return writeManifestOfNatives(o, at, library);
    },
  };
}

export function runPipeline(o: PipelineOptions, steps: Steps = defaultSteps()): number {
  if (o.javaConfig && !o.codegenClasspath) {
    console.error("--java needs the code generator: pass --codegen-cp <classpath> or set GATEKEEPER_CODEGEN_CP");
    return BUILD_CONFIG;
  }
  const out = resolve(o.out);
  const specSha256 = sha256(readFileSync(o.specPath));
  let inputsSha256: string;
  let java: JavaPaths | undefined;
  try {
    java = o.javaConfig ? javaPaths(o.javaConfig) : undefined;
    if (java?.nativeLibrary !== undefined && !/^[A-Za-z0-9_.-]+$/.test(java.nativeLibrary)) {
      throw new Error("java.nativeLibrary must be a library base name using letters, digits, dots, underscores or hyphens");
    }
    inputsSha256 = inputsDigest(o, java);
  } catch (e) {
    console.error((e as Error).message);
    return BUILD_CONFIG;
  }

  const { reasons, unlisted } = checkManifest(out, specSha256, inputsSha256);
  if (reasons.length === 0) {
    console.log(`up to date: ${o.spec.name} in ${out}`);
    return BUILD_OK;
  }
  if (o.check) {
    console.error(`stale: ${o.spec.name} in ${out}`);
    for (const r of reasons) console.error(`  ${r}`);
    return BUILD_STALE;
  }

  const at: Layout = { ir: join(out, "ir.json"), lean: join(out, "lean"), shim: join(out, "shim"), native: join(out, "native") };
  mkdirSync(out, { recursive: true });
  // Removed first, so a build that fails part way is never reported as current.
  rmSync(join(out, MANIFEST_FILE), { force: true });
  writeFileSync(at.ir, irJson(o.spec, { specSha256 }));

  let code = steps.lean(at);
  if (code !== BUILD_OK) return code;
  let jniSource: string | undefined;
  const tests = join(out, "java", "test");
  const resources = join(out, "java", "test-resources");
  if (!java?.traces) {
    rmSync(tests, { recursive: true, force: true });
    rmSync(resources, { recursive: true, force: true });
  }
  if (java) {
    // Only repair roots the current configuration still owns.
    for (const root of [java.output, ...(java.traces ? [tests, resources] : [])]) {
      for (const file of unlisted.get(root) ?? []) rmSync(file, { force: true });
    }
    code = steps.java({ ...o, out }, at);
    if (code !== BUILD_OK) return code;
    jniSource = join(out, "java", "native", `${java.nativeLibrary ?? cPrefixOf(o.spec)}_jni.c`);
    if (!existsSync(jniSource)) {
      console.error(`the Java generator wrote no ${jniSource}`);
      return BUILD_CONFIG;
    }
  }
  code = steps.native({ ...o, out }, at, jniSource);
  if (code !== BUILD_OK) return code;

  const files = [
    at.ir,
    ...filesUnder(at.lean, (n) => n === ".lake" || n === "lake-manifest.json"),
    ...filesUnder(at.shim),
    ...nativeArtifacts(at.native, java ? undefined : cPrefixOf(o.spec)),
    ...(java ? [...javaFiles(java.output), jniSource!, ...(java.traces ? [...javaFiles(tests), ...javaFiles(resources)] : [])] : []),
  ];
  const artifacts: Record<string, string> = {};
  const rel = (p: string) => relative(out, p).replace(/\\/g, "/");
  for (const f of [...new Set(files)]) artifacts[rel(f)] = sha256(readFileSync(f));
  const manifest: Manifest = { manifest: 1, spec: o.spec.name, specSha256, inputsSha256, artifacts };
  if (java) {
    manifest.java = {
      sources: rel(java.output),
      ...(java.traces && existsSync(tests) ? { testSources: rel(tests) } : {}),
      ...(java.traces && existsSync(resources) ? { testResources: rel(resources) } : {}),
      nativeDir: rel(jniDirectory(at.native)),
    };
  }
  writeFileSync(join(out, MANIFEST_FILE), JSON.stringify(manifest, null, 2) + "\n");
  console.log(`built ${o.spec.name}: ${Object.keys(artifacts).length} artifacts recorded in ${join(out, MANIFEST_FILE)}`);
  return BUILD_OK;
}
