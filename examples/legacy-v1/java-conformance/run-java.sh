#!/usr/bin/env bash
# Conformance check for the Java binding.
#
#   run-java.sh <path to libgk_order_lifecycle_jni.so>
#
# Needs the sample project's generated sources first:
#   mvn -f examples/java-orders/pom.xml generate-sources
#
# 1. The reference (the generated binding, running the Lean model) must pass every trace in spec/traces.
# 2. The broken copy (adapters/conformance/broken) must fail, with exactly expected/java-broken.txt.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
repo="$(cd "$here/../.." && pwd)"
lib="${1:?usage: run-java.sh <path to libgk_order_lifecycle_jni.so>}"

gen="$repo/examples/java-orders/target/generated-sources/gatekeeper"
gen_pkg="$gen/io/gatekeeper/example/orders"
gen_test="$repo/examples/java-orders/target/generated-test-sources/gatekeeper/io/gatekeeper/example/orders"
runner="$here/java/io/gatekeeper/example/orders/ConformanceMain.java"
traces="$repo/spec/traces"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

echo "== reference: the generated binding must pass every trace"
mkdir -p "$work/ref"
# shellcheck disable=SC2046
javac -d "$work/ref" $(find "$gen" -name '*.java') "$gen_test/GkJson.java" "$runner"
java -cp "$work/ref" -Dgatekeeper.library.path="$lib" io.gatekeeper.example.orders.ConformanceMain "$traces"

echo "== broken copy: must fail with the expected report"
mkdir -p "$work/broken"
javac -d "$work/broken" \
  "$here/broken/java/io/gatekeeper/example/orders/OrderLifecycle.java" \
  "$gen_pkg/State.java" "$gen_pkg/OrderLifecycleState.java" "$gen_pkg/OrderLifecycleEvent.java" \
  "$gen_pkg/OrderLifecycleResult.java" "$gen_test/GkJson.java" "$runner"
status=0
java -cp "$work/broken" io.gatekeeper.example.orders.ConformanceMain "$traces" > "$work/broken.txt" || status=$?
if [ "$status" -ne 1 ]; then
  echo "broken copy exited with $status, expected 1"
  cat "$work/broken.txt"
  exit 1
fi
# Java prints the platform line separator (CRLF on Windows); compare with LF on every platform.
tr -d '\r' < "$work/broken.txt" > "$work/broken-lf.txt"
if ! diff -u "$here/expected/java-broken.txt" "$work/broken-lf.txt"; then
  echo "broken copy's report differs from expected/java-broken.txt"
  exit 1
fi

echo "conformance: java passes (reference passes; broken copy fails as expected)"
