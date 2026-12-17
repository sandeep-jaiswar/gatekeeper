import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BUILD_STALE, jniDirectory, MANIFEST_FILE, nativeArtifacts, PipelineOptions, runPipeline, Steps } from "../pipeline.js";
import { loadSpec } from "../spec.js";

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "gk-pipeline-"));
  const specPath = join(dir, "counter.yaml");
  writeFileSync(specPath, readFileSync("spec/counter.yaml"));
  const calls: string[] = [];
  const steps: Steps = {
    lean: (at) => {
      calls.push("lean");
      mkdirSync(at.lean, { recursive: true });
      writeFileSync(join(at.lean, "Model.lean"), "model");
      return 0;
    },
    java: () => 0,
    native: (_o, at) => {
      calls.push("native");
      mkdirSync(at.native, { recursive: true });
      writeFileSync(join(at.native, "libgk_counter.so"), "library");
      return 0;
    },
  };
  const options = (check = false): PipelineOptions => ({
    specPath, spec: loadSpec(specPath), out: join(dir, "out"), root: dir, cmakeArgs: [], check,
  });
  return { dir, specPath, calls, steps, options };
}

test("build records every artifact, and unchanged inputs do nothing", () => {
  const s = setup();
  assert.equal(runPipeline(s.options(), s.steps), 0);
  const manifest = JSON.parse(readFileSync(join(s.dir, "out", MANIFEST_FILE), "utf8"));
  assert.deepEqual(Object.keys(manifest.artifacts).sort(), ["ir.json", "lean/Model.lean", "native/libgk_counter.so"]);
  assert.equal(runPipeline(s.options(), s.steps), 0);
  assert.equal(runPipeline(s.options(true), s.steps), 0);
  assert.deepEqual(s.calls, ["lean", "native"]);
});

test("--check fails on a changed spec or artifact and writes nothing", () => {
  const s = setup();
  assert.equal(runPipeline(s.options(true), s.steps), BUILD_STALE);
  assert.equal(existsSync(join(s.dir, "out")), false);
  assert.equal(runPipeline(s.options(), s.steps), 0);

  writeFileSync(join(s.dir, "out", "native", "libgk_counter.so"), "tampered");
  assert.equal(runPipeline(s.options(true), s.steps), BUILD_STALE);
  assert.equal(runPipeline(s.options(), s.steps), 0);

  writeFileSync(s.specPath, readFileSync(s.specPath, "utf8") + "\n# edited\n");
  assert.equal(runPipeline(s.options(true), s.steps), BUILD_STALE);
});

test("a failed step leaves no manifest", () => {
  const s = setup();
  assert.equal(runPipeline(s.options(), s.steps), 0);
  writeFileSync(s.specPath, readFileSync(s.specPath, "utf8") + "\n# edited\n");
  assert.equal(runPipeline(s.options(), { ...s.steps, native: () => 3 }), 3);
  assert.equal(existsSync(join(s.dir, "out", MANIFEST_FILE)), false);
});

test("Java defaults resolve beside the config and contribute to the input digest", () => {
  const s = setup();
  const config = "java:\n  package: test.binding\n  nativeLibrary: custom\n";
  const first = join(s.dir, "gatekeeper.yaml");
  const second = join(mkdirSync(join(s.dir, "other"), { recursive: true })!, "gatekeeper.yaml");
  writeFileSync(first, config);
  writeFileSync(second, config);
  const options = { ...s.options(), javaConfig: first, codegenClasspath: "fixture" };
  const steps: Steps = {
    ...s.steps,
    java: (o) => {
      const src = join(o.javaConfig!, "..", "target/generated-sources/gatekeeper");
      const glue = join(o.out, "java/native");
      mkdirSync(src, { recursive: true });
      mkdirSync(glue, { recursive: true });
      writeFileSync(join(src, "Bridge.java"), "class Bridge {}");
      writeFileSync(join(glue, "custom_jni.c"), "jni");
      return 0;
    },
    native: (o, at, jniSource) => {
      assert.equal(jniSource, join(o.out, "java/native/custom_jni.c"));
      return s.steps.native(o, at, jniSource);
    },
  };

  assert.equal(runPipeline(options, steps), 0);
  const manifestPath = join(options.out, MANIFEST_FILE);
  const initial = JSON.parse(readFileSync(manifestPath, "utf8"));
  assert.equal(initial.java.sources, "../target/generated-sources/gatekeeper");
  assert.equal(runPipeline({ ...options, javaConfig: second, check: true }, steps), BUILD_STALE);
  assert.equal(runPipeline({ ...options, javaConfig: second }, steps), 0);
  const moved = JSON.parse(readFileSync(manifestPath, "utf8"));
  assert.notEqual(moved.inputsSha256, initial.inputsSha256);
  assert.equal(moved.java.sources, "../other/target/generated-sources/gatekeeper");
});

test("Java drift is read-only in check mode and a rebuild repairs managed roots", () => {
  const s = setup();
  const javaConfig = join(s.dir, "gatekeeper.yaml");
  const config = "java:\n  package: test.binding\n  output: generated\n";
  writeFileSync(javaConfig, config + "  traces: traces\n");
  const options = { ...s.options(), javaConfig, codegenClasspath: "fixture" };
  const steps: Steps = {
    ...s.steps,
    java: (o) => {
      const outputs = [join(s.dir, "generated/Bridge.java"), join(o.out, "java/native/gk_counter_jni.c")];
      if (readFileSync(javaConfig, "utf8").includes("traces:")) {
        outputs.push(join(o.out, "java/test/Test.java"), join(o.out, "java/test-resources/trace.jsonl"));
      }
      for (const file of outputs) {
        mkdirSync(join(file, ".."), { recursive: true });
        writeFileSync(file, "generated");
      }
      return 0;
    },
  };

  assert.equal(runPipeline(options, steps), 0);
  const manifestPath = join(options.out, MANIFEST_FILE);
  const initial = readFileSync(manifestPath, "utf8");
  const roots = JSON.parse(initial).java;
  assert.deepEqual([roots.sources, roots.testSources, roots.testResources],
    ["../generated", "java/test", "java/test-resources"]);
  const extras = [join(s.dir, "generated/Extra.java"), join(options.out, "java/test-resources/extra.jsonl")];
  for (const file of extras) writeFileSync(file, "extra");
  const unrelated = join(options.out, "java/keep.txt");
  writeFileSync(unrelated, "keep");
  assert.equal(runPipeline({ ...options, check: true }, steps), BUILD_STALE);
  assert.ok(extras.every(existsSync));
  assert.equal(readFileSync(manifestPath, "utf8"), initial);

  assert.equal(runPipeline(options, steps), 0);
  assert.ok(extras.every((file) => !existsSync(file)));
  assert.equal(runPipeline({ ...options, check: true }, steps), 0);

  writeFileSync(javaConfig, config);
  assert.equal(runPipeline({ ...options, check: true }, steps), BUILD_STALE);
  assert.ok(existsSync(join(options.out, roots.testSources)));
  assert.equal(runPipeline(options, steps), 0);
  const withoutTraces = JSON.parse(readFileSync(manifestPath, "utf8"));
  assert.equal(withoutTraces.java.testSources, undefined);
  assert.equal(withoutTraces.java.testResources, undefined);
  assert.ok(!existsSync(join(options.out, roots.testSources)));
  assert.ok(!existsSync(join(options.out, roots.testResources)));
  assert.equal(readFileSync(unrelated, "utf8"), "keep");
});

test("the JNI library is found where CMake says it is, including Release/", () => {
  const dir = mkdtempSync(join(tmpdir(), "gk-jni-"));
  assert.equal(jniDirectory(dir), dir);
  const release = join(dir, "Release");
  mkdirSync(release);
  writeFileSync(join(dir, "gk-jni-path-Release.txt"), join(release, "gk_counter_jni.dll") + "\r\n");
  writeFileSync(join(release, "gatekeeper-natives.txt"), "libInit_shared.dll\ngk_counter_jni.dll\n");
  assert.equal(jniDirectory(dir), release);
  assert.deepEqual(nativeArtifacts(dir),
    ["gatekeeper-natives.txt", "libInit_shared.dll", "gk_counter_jni.dll"].map((n) => join(release, n)));
});
