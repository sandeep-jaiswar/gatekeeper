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
