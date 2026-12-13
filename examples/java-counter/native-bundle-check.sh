#!/usr/bin/env bash
# Checks the bundled native path end to end on Linux x64, macOS (arm64 or x64) and Windows x64: the JNI library and the
# Lean runtime are packed in a jar under META-INF/native/<os>-<arch>/ and loaded with no java.library.path. Three runs: a
# cold start (the runtime is copied into the cache), a warm start (the cache is reused), a start after the cached runtime
# was truncated, which must be detected and rewritten, and three concurrent cold starts on an empty cache, which must agree
# and leave one complete entry, then a jar with a SHA256SUMS manifest (must agree and use the same cache entry) and a jar
# whose manifest has one wrong digest (must fail). Every run that should succeed must print the same results.
#
# Environment: JDK 21 java, javac and jar on PATH (JAVA_HOME set by setup-java in CI); the Lean toolchain (elan) on PATH.
# On Windows the native library is built with the clang that ships with the Lean toolchain and Ninja, the same choice
# `gatekeeper build` makes, so no Visual Studio shell is needed; Ninja must be on PATH (pip install ninja).
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
repo="$(cd "$here/../.." && pwd)"
fail() { echo "native-bundle-check: $*" >&2; exit 1; }

# The platform name and the file names, as the generated loader expects them (platform() and mapLibraryName).
case "$(uname -s)" in
  Linux)                os=linux; jni=libgk_counter_jni.so;    runtime=(libleanshared.so) ;;
  Darwin)               os=osx;   jni=libgk_counter_jni.dylib; runtime=(libleanshared.dylib libInit_shared.dylib) ;;
  MINGW*|MSYS*|CYGWIN*) os=win;   jni=gk_counter_jni.dll;      runtime=(libInit_shared.dll libleanshared_1.dll libleanshared_2.dll libleanshared.dll) ;;
  *) fail "unsupported operating system $(uname -s)" ;;
esac
case "$(uname -m)" in
  x86_64|amd64)  cpu=x64 ;;
  arm64|aarch64) cpu=arm64 ;;
  *) fail "unsupported CPU $(uname -m)" ;;
esac
platform="$os-$cpu"

: "${JAVA_HOME:=$(dirname "$(dirname "$(readlink -f "$(command -v javac)")")")}"
export JAVA_HOME

# Loads Visual Studio's compiler environment (INCLUDE, LIB and the tool directories on PATH) from vcvars64.bat, so that
# the JNI library can include jni.h and the Windows SDK headers. The Lean toolchain's clang carries no hosted C headers,
# which is why the JNI library is built with Visual Studio's compiler (docs/wiki/Installation.md).
load_vs_environment() {
  local vswhere="/c/Program Files (x86)/Microsoft Visual Studio/Installer/vswhere.exe" vs vcvars line key val
  local -a parts
  local newpath=""
  [ -x "$vswhere" ] || fail "vswhere.exe not found: Visual Studio's C++ tools are needed for the JNI library on Windows"
  vs="$("$vswhere" -latest -products '*' -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath | tr -d '\r')"
  [ -n "$vs" ] || fail "no Visual Studio installation with the C++ tools"
  vcvars="$(cygpath -w "$vs/VC/Auxiliary/Build/vcvars64.bat")"
  # A small batch file runs vcvars and then prints the environment; quoting a call to cmd from bash is fragile.
  batch="$(mktemp --suffix=.cmd)"
  printf '@echo off\r\ncall "%s" > nul\r\nif errorlevel 1 exit /b 1\r\nset\r\n' "$vcvars" > "$batch"
  envdump="$(cmd //c "$(cygpath -w "$batch")" | tr -d '\r')" || { echo "$envdump" | head -20; fail "vcvars64.bat failed"; }
  rm -f "$batch"
  while IFS= read -r line; do
    key="${line%%=*}"
    val="${line#*=}"
    case "$key" in
      INCLUDE|LIB|LIBPATH) export "$key=$val" ;;
      Path|PATH)
        IFS=';' read -ra parts <<< "$val"
        for p in "${parts[@]}"; do
          [ -n "$p" ] && newpath="$newpath:$(cygpath -u "$p" 2>/dev/null || true)"
        done
        ;;
    esac
  done <<< "$envdump"
  [ -n "$newpath" ] || { echo "$envdump" | head -20; fail "vcvars64.bat did not set PATH"; }
  export PATH="${newpath#:}"
}

if [ "$os" = win ]; then
  load_vs_environment
  # Ninja, and the MSVC-compatible clang that ships with Visual Studio (clang-cl), or cl when clang-cl is not installed.
  # The Lean toolchain's clang is not used for the JNI library; see the note above.
  export CMAKE_GENERATOR="${CMAKE_GENERATOR:-Ninja}"
  if command -v clang-cl > /dev/null 2>&1; then cc=clang-cl; else cc=cl; fi
  export CC="${CC:-$cc}"
fi

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
if [ "$os" = win ]; then work="$(cygpath -m "$work")"; fi   # Java and jar read this path, so it must be a native one

size_of() { wc -c < "$1" | tr -d ' '; }

echo "== generate and compile the binding"
bash "$here/build.sh" > "$work/build.log" 2>&1 || { cat "$work/build.log"; fail "build.sh failed"; }
glue="$here/target/generated-sources/native/gk_counter_jni.c"
[ -f "$glue" ] || fail "no JNI glue at $glue"

echo "== build the native library (model, C ABI and JNI glue) for $platform"
bash "$repo/native/build-jni.sh" "$glue" "$work/native" > "$work/native.log" 2>&1 \
  || { cat "$work/native.log"; fail "native/build-jni.sh failed"; }
[ -f "$work/native/$jni" ] || fail "native build did not produce $jni"
for r in "${runtime[@]}"; do
  [ -f "$work/native/$r" ] || fail "native build did not copy the runtime library $r beside the JNI library"
done

echo "== pack the classes and the natives into a jar"
mkdir -p "$work/checkclasses" "$work/stage/META-INF/native/$platform"
javac -d "$work/checkclasses" -cp "$here/target/build/classes" "$here/tools/NativeBundleCheck.java"
cp -r "$here/target/build/classes/." "$work/stage/"
cp "$work/checkclasses/NativeBundleCheck.class" "$work/stage/"
cp "$work/native/$jni" "$work/stage/META-INF/native/$platform/"
for r in "${runtime[@]}"; do cp "$work/native/$r" "$work/stage/META-INF/native/$platform/"; done
jar cf "$work/counter-native.jar" -C "$work/stage" .

# A private temporary directory, so the cache under test is this run's only.
tmpdir="$work/tmp"
mkdir -p "$tmpdir"
run() { java -Djava.io.tmpdir="$tmpdir" -cp "$work/counter-native.jar" NativeBundleCheck 2>&1 | grep -v "JAVA_TOOL_OPTIONS\|_JAVA_OPTIONS"; }

if [ "$os" = win ]; then
  # Diagnostic for the DLL dependencies: the DLLs the Lean toolchain ships, and what each bundled library imports.
  # MSYS_NO_PATHCONV keeps Git Bash from rewriting dumpbin's /dependents switch into a path.
  prefix="$(cd "$repo/lean" && lean --print-prefix | tr '\\' '/')"
  echo "-- DLLs in the Lean toolchain bin ($prefix/bin):"
  ls "$prefix/bin" | grep -i '\.dll$' || true
  echo "-- dumpbin: $(command -v dumpbin || echo 'not on PATH')"
  for f in "${runtime[@]}" "$jni"; do
    echo "-- imports of $f"
    MSYS_NO_PATHCONV=1 dumpbin /dependents "$(cygpath -w "$work/native/$f")" 2>&1 | tr -d '\r' | grep -i '\.dll' || true
  done
fi

echo "== cold start"
cold="$(run)" || { echo "$cold"; fail "cold start failed"; }
echo "$cold"

echo "== warm start (cache reused)"
warm="$(run)" || { echo "$warm"; fail "warm start failed"; }
[ "$warm" = "$cold" ] || fail "warm start printed different results"

entries=("$tmpdir"/gatekeeper-native/*/)   # directories only: the lock file is not an entry
[ "${#entries[@]}" -eq 1 ] && [ -d "${entries[0]}" ] || fail "expected one cache entry, found ${#entries[@]}"
cache="${entries[0]}"
expected="$(size_of "$work/native/${runtime[0]}")"
[ "$(size_of "$cache/${runtime[0]}")" -eq "$expected" ] || fail "cached runtime has the wrong size"

echo "== damaged cache entry (runtime truncated) must be rewritten"
head -c 1000 "$cache/${runtime[0]}" > "$cache/damaged.part" && mv -f "$cache/damaged.part" "$cache/${runtime[0]}"
repaired="$(run)" || { echo "$repaired"; fail "start after damage failed"; }
[ "$repaired" = "$cold" ] || fail "start after damage printed different results"
[ "$(size_of "$cache/${runtime[0]}")" -eq "$expected" ] || fail "damaged runtime was not rewritten"

echo "== three concurrent cold starts on an empty cache must agree and leave one complete entry"
race="$work/race"   # under $work, so the EXIT trap removes it even when a check below fails
mkdir -p "$race/tmp"
for i in 1 2 3; do
  ( java -Djava.io.tmpdir="$race/tmp" -cp "$work/counter-native.jar" NativeBundleCheck > "$race/out.$i" 2>&1 ) &
done
wait
for i in 1 2 3; do
  grep -v "JAVA_TOOL_OPTIONS\|_JAVA_OPTIONS" "$race/out.$i" > "$race/clean.$i"
  [ "$(cat "$race/clean.$i")" = "$cold" ] || { cat "$race/out.$i"; fail "concurrent start $i printed different results"; }
done
raced=("$race"/tmp/gatekeeper-native/*/)
[ "${#raced[@]}" -eq 1 ] && [ -d "${raced[0]}" ] || fail "expected one cache entry after concurrent starts, found ${#raced[@]}"
leftovers=("$race"/tmp/gatekeeper-native/*.tmp-*)
[ "${#leftovers[@]}" -eq 1 ] && [ ! -e "${leftovers[0]}" ] || fail "temporary cache directories were left behind"
rm -rf "$race"

echo "== bundled SHA256SUMS: a correct manifest must agree and share the cache entry; a wrong digest must fail"
sha_of() { if command -v sha256sum > /dev/null 2>&1; then sha256sum "$1"; else shasum -a 256 "$1"; fi | cut -d' ' -f1; }
manifest="$work/stage/META-INF/native/$platform/SHA256SUMS"
( cd "$work/native" && for f in "$jni" "${runtime[@]}"; do printf '%s  %s\n' "$(sha_of "$f")" "$f"; done ) > "$manifest"
jar cf "$work/counter-manifest.jar" -C "$work/stage" .
mrun() { java -Djava.io.tmpdir="$1" -cp "$2" NativeBundleCheck 2>&1 | grep -v "JAVA_TOOL_OPTIONS\|_JAVA_OPTIONS"; }

mtmp="$work/tmp-manifest"
mkdir -p "$mtmp"
mout="$(mrun "$mtmp" "$work/counter-manifest.jar")" || { echo "$mout"; fail "start with a manifest failed"; }
[ "$mout" = "$cold" ] || fail "start with a manifest printed different results"
[ "$(ls -A "$mtmp/gatekeeper-native" | grep -v '\.lock$')" = "$(ls -A "$tmpdir/gatekeeper-native" | grep -v '\.lock$')" ] \
  || fail "a manifest and a computed digest must key the same cache entry"

# sha256sum --binary writes "hex *name"; the loader must read that record form too.
binstage="$work/binstage"
mkdir -p "$binstage"
cp -r "$work/stage/." "$binstage/"
sed 's/  / */' "$manifest" > "$binstage/META-INF/native/$platform/SHA256SUMS"
jar cf "$work/counter-binary.jar" -C "$binstage" .
bintmp="$work/tmp-binary"
mkdir -p "$bintmp"
binout="$(mrun "$bintmp" "$work/counter-binary.jar")" || { echo "$binout"; fail "start with a binary-mode manifest failed"; }
[ "$binout" = "$cold" ] || fail "start with a binary-mode manifest printed different results"

sed '1s/^[0-9a-f]\{64\}/0000000000000000000000000000000000000000000000000000000000000000/' "$manifest" > "$work/wrong-digest.sums"
badstage="$work/badstage"
mkdir -p "$badstage"
cp -r "$work/stage/." "$badstage/"
cp "$work/wrong-digest.sums" "$badstage/META-INF/native/$platform/SHA256SUMS"
jar cf "$work/counter-bad.jar" -C "$badstage" .
btmp="$work/tmp-bad"
mkdir -p "$btmp"
if bout="$(mrun "$btmp" "$work/counter-bad.jar")"; then fail "a wrong digest in the manifest was accepted"; fi
grep -q "does not match its digest" <<< "$bout" || { echo "$bout"; fail "a wrong digest failed without saying why"; }

echo "native-bundle-check: passed on $platform (cold, warm, damaged-cache, concurrent starts and bundled manifest agree; a wrong digest fails)"
