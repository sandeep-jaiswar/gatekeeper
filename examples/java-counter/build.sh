#!/usr/bin/env bash
# Builds and tests the counter sample without Maven or Gradle: generate the binding, javac everything, run the
# conformance test through the JUnit Platform launcher, then run the negative fixture, which must fail.
#
# Environment:
#   GATEKEEPER_M2  Maven repository holding the Jackson and JUnit jars named by the poms
#            (Not M2_REPO: some CI images preset that to a directory Maven does not use.)
#            (default: $HOME/.m2/repository). CI fills it by running `mvn install` on adapters/java first.
#   JDK 21 java and javac on PATH.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
repo="$(cd "$here/../.." && pwd)"
m2="${GATEKEEPER_M2:-$HOME/.m2/repository}"

# Windows (Git Bash): java and javac are native programs, so they need C:/... paths and ';' between classpath entries.
sep=:
case "$(uname -s)" in
  MINGW*|MSYS*|CYGWIN*)
    sep=';'
    here="$(cygpath -m "$here")"; repo="$(cygpath -m "$repo")"; m2="$(cygpath -m "$m2")" ;;
esac
codegen_src="$repo/adapters/java/gatekeeper-codegen/src/main/java"
codegen_res="$repo/adapters/java/gatekeeper-codegen/src/main/resources"
target="$here/target"

# The versions come from the poms, so a Dependabot bump of either one is picked up here too.
pom_version() { # pom_version <pom> <property>
  local v
  v="$(sed -n "s:.*<$2>\(.*\)</$2>.*:\1:p" "$1" | head -n 1 | tr -d '\r')"  # a Windows checkout may give the poms CRLF endings
  [ -n "$v" ] || { echo "no <$2> in $1" >&2; exit 1; }
  printf '%s' "$v"
}
codegen_pom="$repo/adapters/java/gatekeeper-codegen/pom.xml"
jackson_version="$(pom_version "$codegen_pom" jackson.version)"
jackson_annotations_version="$(pom_version "$codegen_pom" jackson.annotations.version)"
junit_version="$(pom_version "$here/pom.xml" junit.version)"

jackson="$m2/com/fasterxml/jackson/core/jackson-databind/$jackson_version/jackson-databind-$jackson_version.jar"
jackson="$jackson${sep}$m2/com/fasterxml/jackson/core/jackson-core/$jackson_version/jackson-core-$jackson_version.jar"
jackson="$jackson${sep}$m2/com/fasterxml/jackson/core/jackson-annotations/$jackson_annotations_version/jackson-annotations-$jackson_annotations_version.jar"
# JUnit 6 ships every module at one version; opentest4j and apiguardian are the fixed companions it pulls in.
junit="$m2/org/junit/jupiter/junit-jupiter-api/$junit_version/junit-jupiter-api-$junit_version.jar"
junit="$junit${sep}$m2/org/junit/jupiter/junit-jupiter-engine/$junit_version/junit-jupiter-engine-$junit_version.jar"
junit="$junit${sep}$m2/org/junit/platform/junit-platform-commons/$junit_version/junit-platform-commons-$junit_version.jar"
junit="$junit${sep}$m2/org/junit/platform/junit-platform-engine/$junit_version/junit-platform-engine-$junit_version.jar"
junit="$junit${sep}$m2/org/junit/platform/junit-platform-launcher/$junit_version/junit-platform-launcher-$junit_version.jar"
junit="$junit${sep}$m2/org/opentest4j/opentest4j/1.3.0/opentest4j-1.3.0.jar"
junit="$junit${sep}$m2/org/apiguardian/apiguardian-api/1.1.2/apiguardian-api-1.1.2.jar"

# Fail early and name the jar, instead of letting javac report a missing package.
IFS="$sep" read -r -a jars <<< "$jackson$sep$junit"
for j in "${jars[@]}"; do
  [ -f "$j" ] || { echo "missing jar: $j (maven repository=$m2, sep=$sep)" >&2; ls "$m2/com/fasterxml/jackson/core/jackson-databind" >&2 || true; exit 1; }
done

rm -rf "$target"
mkdir -p "$target/codegen"

echo "== build the generator"
javac -d "$target/codegen" -cp "$jackson" $(find "$codegen_src" -name '*.java')
cp -r "$codegen_res/." "$target/codegen/"

# generate <config> <build-dir>: writes the binding for one config and returns the generator's exit code.
generate() {
  java -cp "$target/codegen${sep}$jackson" io.gatekeeper.codegen.Main \
    --ir "$here/gatekeeper/counter.ir.json" --config "$1"
}

# compile_and_test <build-dir> <generated-root>: javac the main, the generated test, the team's test subclass; run it.
compile_and_test() {
  local out="$1" gen="$2"
  rm -rf "$out"; mkdir -p "$out/classes" "$out/test-classes" "$out/tools"
  javac -d "$out/classes" -cp "$jackson" $(find "$gen/gatekeeper" "$here/src/main/java" -name '*.java')
  javac -d "$out/test-classes" -cp "$out/classes${sep}$junit" $(find "$gen/test" "$here/src/test/java" -name '*.java')
  cp -r "$gen/test-resources/." "$out/test-classes/"
  javac -d "$out/tools" -cp "$junit" "$here/tools/RunTests.java"
  java -cp "$out/tools${sep}$out/test-classes${sep}$out/classes${sep}$junit" RunTests com.example.counter.CounterImplConformanceTest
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
