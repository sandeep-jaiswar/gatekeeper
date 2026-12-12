#!/usr/bin/env bash
# Checks the bundled native path end to end (Linux x64): the JNI library and the Lean runtime are packed in a jar under
# META-INF/native/linux-x64/ and loaded with no java.library.path. Three runs: a cold start (the runtime is copied into
# the cache), a warm start (the cache is reused), and a start after the cached runtime was truncated, which must be
# detected and rewritten. All three must print the same results.
#
# Environment: JDK 21 java, javac and jar on PATH; the Lean toolchain (elan) on PATH for native/build-jni.sh.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
repo="$(cd "$here/../.." && pwd)"

if [ "$(uname -s)" != "Linux" ] || [ "$(uname -m)" != "x86_64" ]; then
  echo "native-bundle-check: only Linux x64 is covered so far" >&2
  exit 1
fi
: "${JAVA_HOME:=$(dirname "$(dirname "$(readlink -f "$(command -v javac)")")")}"
export JAVA_HOME

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
fail() { echo "native-bundle-check: $*" >&2; exit 1; }

echo "== generate and compile the binding"
bash "$here/build.sh" > "$work/build.log" 2>&1 || { cat "$work/build.log"; fail "build.sh failed"; }
glue="$here/target/generated-sources/native/gk_counter_jni.c"
[ -f "$glue" ] || fail "no JNI glue at $glue"

echo "== build the native library (model, C ABI and JNI glue)"
bash "$repo/native/build-jni.sh" "$glue" "$work/native" > "$work/native.log" 2>&1 \
  || { cat "$work/native.log"; fail "native/build-jni.sh failed"; }
jni="$work/native/libgk_counter_jni.so"
runtime="$work/native/libleanshared.so"
[ -f "$jni" ] && [ -f "$runtime" ] || fail "native build did not produce the JNI library and the runtime"

echo "== pack the classes and the natives into a jar"
mkdir -p "$work/checkclasses" "$work/stage/META-INF/native/linux-x64"
javac -d "$work/checkclasses" -cp "$here/target/build/classes" "$here/tools/NativeBundleCheck.java"
cp -r "$here/target/build/classes/." "$work/stage/"
cp "$work/checkclasses/NativeBundleCheck.class" "$work/stage/"
cp "$jni" "$runtime" "$work/stage/META-INF/native/linux-x64/"
jar cf "$work/counter-native.jar" -C "$work/stage" .

# A private temporary directory, so the cache under test is this run's only.
tmpdir="$work/tmp"
mkdir -p "$tmpdir"
run() { java -Djava.io.tmpdir="$tmpdir" -cp "$work/counter-native.jar" NativeBundleCheck 2>&1 | grep -v "JAVA_TOOL_OPTIONS\|_JAVA_OPTIONS"; }

echo "== cold start"
cold="$(run)" || { echo "$cold"; fail "cold start failed"; }
echo "$cold"

echo "== warm start (cache reused)"
warm="$(run)" || { echo "$warm"; fail "warm start failed"; }
[ "$warm" = "$cold" ] || fail "warm start printed different results"

entries=("$tmpdir"/gatekeeper-native/*)
[ "${#entries[@]}" -eq 1 ] && [ -d "${entries[0]}" ] || fail "expected one cache entry, found ${#entries[@]}"
cache="${entries[0]}"
[ "$(stat -c %s "$cache/libleanshared.so")" -eq "$(stat -c %s "$runtime")" ] || fail "cached runtime has the wrong size"

echo "== damaged cache entry (runtime truncated) must be rewritten"
truncate -s 1000 "$cache/libleanshared.so"
repaired="$(run)" || { echo "$repaired"; fail "start after damage failed"; }
[ "$repaired" = "$cold" ] || fail "start after damage printed different results"
[ "$(stat -c %s "$cache/libleanshared.so")" -eq "$(stat -c %s "$runtime")" ] || fail "damaged runtime was not rewritten"

echo "native-bundle-check: passed (cold, warm and damaged-cache starts agree)"
