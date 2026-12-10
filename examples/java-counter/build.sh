#!/usr/bin/env bash
# Builds and tests the counter sample without Maven or Gradle: generate the binding, javac everything, run the
# conformance test through the JUnit Platform launcher, then run the negative fixture, which must fail.
#
# Environment:
#   M2_REPO  Maven repository holding Jackson 2.18.11 and JUnit 5.11.4 / platform 1.11.4 jars
#            (default: $HOME/.m2/repository)
#   JDK 21 java and javac on PATH.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
repo="$(cd "$here/../.." && pwd)"
m2="${M2_REPO:-$HOME/.m2/repository}"
codegen_src="$repo/adapters/java/gatekeeper-codegen/src/main/java"
codegen_res="$repo/adapters/java/gatekeeper-codegen/src/main/resources"
target="$here/target"

jackson="$m2/com/fasterxml/jackson/core/jackson-databind/2.18.11/jackson-databind-2.18.11.jar"
jackson="$jackson:$m2/com/fasterxml/jackson/core/jackson-core/2.18.11/jackson-core-2.18.11.jar"
jackson="$jackson:$m2/com/fasterxml/jackson/core/jackson-annotations/2.18.11/jackson-annotations-2.18.11.jar"
junit="$m2/org/junit/jupiter/junit-jupiter-api/5.11.4/junit-jupiter-api-5.11.4.jar"
junit="$junit:$m2/org/junit/jupiter/junit-jupiter-engine/5.11.4/junit-jupiter-engine-5.11.4.jar"
junit="$junit:$m2/org/junit/platform/junit-platform-commons/1.11.4/junit-platform-commons-1.11.4.jar"
junit="$junit:$m2/org/junit/platform/junit-platform-engine/1.11.4/junit-platform-engine-1.11.4.jar"
junit="$junit:$m2/org/junit/platform/junit-platform-launcher/1.11.4/junit-platform-launcher-1.11.4.jar"
junit="$junit:$m2/org/opentest4j/opentest4j/1.3.0/opentest4j-1.3.0.jar"
junit="$junit:$m2/org/apiguardian/apiguardian-api/1.1.2/apiguardian-api-1.1.2.jar"

rm -rf "$target"
mkdir -p "$target/codegen"

echo "== build the generator"
javac -d "$target/codegen" -cp "$jackson" $(find "$codegen_src" -name '*.java')
cp -r "$codegen_res/." "$target/codegen/"

# generate <config> <build-dir>: writes the binding for one config and returns the generator's exit code.
generate() {
  java -cp "$target/codegen:$jackson" io.gatekeeper.codegen.Main \
    --ir "$here/gatekeeper/counter.ir.json" --config "$1"
}

# compile_and_test <build-dir> <generated-root>: javac the main, the generated test, the team's test subclass; run it.
compile_and_test() {
  local out="$1" gen="$2"
  rm -rf "$out"; mkdir -p "$out/classes" "$out/test-classes" "$out/tools"
  javac -d "$out/classes" -cp "$jackson" $(find "$gen/gatekeeper" "$here/src/main/java" -name '*.java')
  javac -d "$out/test-classes" -cp "$out/classes:$junit" $(find "$gen/test" "$here/src/test/java" -name '*.java')
  cp -r "$gen/test-resources/." "$out/test-classes/"
  javac -d "$out/tools" -cp "$junit" "$here/tools/RunTests.java"
  java -cp "$out/tools:$out/test-classes:$out/classes:$junit" RunTests com.example.counter.CounterImplConformanceTest
}

echo "== generate the binding (gatekeeper/gatekeeper.yaml)"
generate "$here/gatekeeper/gatekeeper.yaml"
echo "== compile and run the conformance test"
compile_and_test "$target/build" "$target/generated-sources"

echo "== negative fixture (gatekeeper/gatekeeper-negative.yaml): the test must FAIL"
generate "$here/gatekeeper/gatekeeper-negative.yaml"
set +e
compile_and_test "$target/negative/build" "$target/negative/generated-sources" > "$target/negative/run.log" 2>&1
code=$?
set -e
cat "$target/negative/run.log"
if [ "$code" -eq 0 ] || ! grep -q "expected applied=" "$target/negative/run.log"; then
  echo "negative fixture did not fail with the per-step message" >&2
  exit 1
fi
echo "negative fixture failed as expected (exit $code)"
