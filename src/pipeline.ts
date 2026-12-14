// `gatekeeper build <spec.yaml>`: IR, Lean model with proofs, native library and (optionally) the Java binding from one
// spec, recorded in a manifest of digests. An unchanged build does nothing; `--check` fails when anything is stale.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join, relative, resolve } from "node:path";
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
}

/** The paths in a Java generator config, resolved against the config's directory as the generator resolves them. */
function javaPaths(config: string): JavaPaths {
  const doc = parse(readFileSync(config, "utf8")) as { java?: { output?: string; traces?: string } };
  const base = dirname(resolve(config));
  if (!doc.java?.output) throw new Error(`${config}: java.output is required`);
  return { output: resolve(base, doc.java.output), traces: doc.java.traces ? resolve(base, doc.java.traces) : undefined };
}

function inputsDigest(o: PipelineOptions): string {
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
  if (o.javaConfig) {
    add("java-config", readFileSync(o.javaConfig));
    const traces = javaPaths(o.javaConfig).traces;
    if (traces) addFiles("traces", traces);
    for (const entry of (o.codegenClasspath ?? "").split(delimiter).filter(Boolean)) addFiles(`codegen:${entry}`, entry);
  }
  return h.digest("hex");
}

/** Why the recorded build is out of date, or nothing when it is current. */
export function staleReasons(out: string, specSha256: string, inputsSha256: string): string[] {
  const file = join(out, MANIFEST_FILE);
  if (!existsSync(file)) return [`no ${MANIFEST_FILE} in ${out}`];
  let m: Manifest;
  try {
    m = JSON.parse(readFileSync(file, "utf8")) as Manifest;
  } catch {
    return [`${file} is not valid JSON`];
  }
  const reasons: string[] = [];
  if (m.specSha256 !== specSha256) reasons.push("the spec changed");
  if (m.inputsSha256 !== inputsSha256) reasons.push("Gatekeeper, the build options or the Java inputs changed");
  for (const [path, digest] of Object.entries(m.artifacts ?? {})) {
    const p = resolve(out, path);
    if (!existsSync(p)) reasons.push(`${path} is missing`);
    else if (sha256(readFileSync(p)) !== digest) reasons.push(`${path} was changed`);
  }
  return reasons;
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
export function nativeArtifacts(nativeDir: string): string[] {
  const dir = jniDirectory(nativeDir);
  const order = join(dir, "gatekeeper-natives.txt");
  if (existsSync(order)) {
    const names = readFileSync(order, "utf8").split(/\r?\n/).filter(Boolean);
    return [order, ...names.map((n) => join(dir, n))];
  }
  // Multi-configuration generators (Visual Studio) put the libraries in Release/.
  return [dir, join(dir, "Release")]
    .filter((d) => existsSync(d))
    .flatMap((d) => readdirSync(d).filter((n) => /\.(so|dylib|dll)$/.test(n)).sort().map((n) => join(d, n)));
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
      });
      if (r.code !== BUILD_OK) {
        console.error(r.message);
        return r.code;
      }
      if (!jniSource) return BUILD_OK;
      const ext = process.platform === "win32" ? "dll" : process.platform === "darwin" ? "dylib" : "so";
      const library = `${process.platform === "win32" ? "" : "lib"}${prefix}_jni.${ext}`;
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
    inputsSha256 = inputsDigest(o);
    java = o.javaConfig ? javaPaths(o.javaConfig) : undefined;
  } catch (e) {
    console.error((e as Error).message);
    return BUILD_CONFIG;
  }

  const reasons = staleReasons(out, specSha256, inputsSha256);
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
  if (java) {
    code = steps.java({ ...o, out }, at);
    if (code !== BUILD_OK) return code;
    jniSource = join(out, "java", "native", `${javaLibrary(o)}_jni.c`);
    if (!existsSync(jniSource)) {
      console.error(`the Java generator wrote no ${jniSource}; java.nativeLibrary must be ${cPrefixOf(o.spec)}`);
      return BUILD_CONFIG;
    }
  }
  code = steps.native({ ...o, out }, at, jniSource);
  if (code !== BUILD_OK) return code;

  const files = [
    at.ir,
    ...filesUnder(at.lean, (n) => n === ".lake" || n === "lake-manifest.json"),
    ...filesUnder(at.shim),
    ...nativeArtifacts(at.native),
    ...(java ? [...filesUnder(java.output), ...filesUnder(join(out, "java"))] : []),
  ];
  const artifacts: Record<string, string> = {};
  const rel = (p: string) => relative(out, p).replace(/\\/g, "/");
  for (const f of [...new Set(files)]) artifacts[rel(f)] = sha256(readFileSync(f));
  const manifest: Manifest = { manifest: 1, spec: o.spec.name, specSha256, inputsSha256, artifacts };
  if (java) {
    const tests = join(out, "java", "test");
    const resources = join(out, "java", "test-resources");
    manifest.java = {
      sources: rel(java.output),
      ...(existsSync(tests) ? { testSources: rel(tests) } : {}),
      ...(existsSync(resources) ? { testResources: rel(resources) } : {}),
      nativeDir: rel(jniDirectory(at.native)),
    };
  }
  writeFileSync(join(out, MANIFEST_FILE), JSON.stringify(manifest, null, 2) + "\n");
  console.log(`built ${o.spec.name}: ${Object.keys(artifacts).length} artifacts recorded in ${join(out, MANIFEST_FILE)}`);
  return BUILD_OK;
}

/** The JNI library base name the Java config asks for; it defaults to the spec's C prefix. */
function javaLibrary(o: PipelineOptions): string {
  const doc = parse(readFileSync(o.javaConfig!, "utf8")) as { java?: { nativeLibrary?: string } };
  return doc.java?.nativeLibrary ?? cPrefixOf(o.spec);
}
