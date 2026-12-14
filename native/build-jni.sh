#!/usr/bin/env bash
# Builds the compiled Lean model, the C ABI shim and the JNI glue into one shared library, for Linux, macOS or Windows.
#
# Usage: native/build-jni.sh <jni-glue.c> <build-dir>
#   JAVA_HOME  JDK whose headers provide jni.h (JDK 17+; the library itself runs on any JDK 17+)
#   LEAN_PREFIX  defaults to the elan toolchain pinned in lean/lean-toolchain
#   CMAKE_GENERATOR  optional, e.g. Ninja (needed on Windows, where the default generator is Visual Studio)
#   CC  optional C compiler; on Windows use clang-cl (MSVC-compatible; the new MSVC rejects some of Lean's generated C)
#   LINKER  optional linker; on Windows pass the MSVC link.exe, since a Git-for-Windows link on PATH shadows it
set -euo pipefail

# CMake on Windows cannot read Git Bash's /d/a/... paths, so directories are passed in their native form there (pwd -W).
dirof() { (cd "$1" && case "$(uname -s)" in MINGW*|MSYS*) pwd -W ;; CYGWIN*) cygpath -m "$(pwd)" ;; *) pwd ;; esac); }
here="$(dirof "$(dirname "$0")")"
repo="$(dirof "$here/..")"
glue="${1:?usage: build-jni.sh <jni-glue.c> <build-dir>}"
build="${2:?usage: build-jni.sh <jni-glue.c> <build-dir>}"
mkdir -p "$build"
build="$(dirof "$build")"
glue="$(dirof "$(dirname "$glue")")/$(basename "$glue")"

: "${JAVA_HOME:?set JAVA_HOME to a JDK 17+ installation}"
if [ -z "${LEAN_PREFIX:-}" ]; then
  LEAN_PREFIX="$(cd "$repo/lean" && lean --print-prefix | tr '\\' '/')"
fi

generator=()
if [ -n "${CMAKE_GENERATOR:-}" ]; then generator=(-G "$CMAKE_GENERATOR"); fi
compiler=()
if [ -n "${CC:-}" ]; then compiler=(-DCMAKE_C_COMPILER="$CC"); fi
linker=()
if [ -n "${LINKER:-}" ]; then linker=(-DCMAKE_LINKER="$LINKER"); fi
# GK_SPEC picks the spec's C prefix (default: order-lifecycle). The C ABI test is written for order-lifecycle, so a
# GK_SPEC build skips it unless GK_C_TEST names a test source.
spec=()
if [ -n "${GK_SPEC:-}" ]; then spec=(-DGK_SPEC="$GK_SPEC"); fi
c_test=()
if [ -n "${GK_C_TEST:-}" ]; then
  c_test=(-DGK_C_TEST="$GK_C_TEST")
elif [ -n "${GK_SPEC:-}" ]; then
  c_test=(-DGK_C_TEST=)
fi

# The ${arr[@]+...} form keeps empty arrays working under set -u on macOS's bash 3.2.
cmake -S "$here" -B "$build" ${generator[@]+"${generator[@]}"} ${compiler[@]+"${compiler[@]}"} ${linker[@]+"${linker[@]}"} \
  ${spec[@]+"${spec[@]}"} ${c_test[@]+"${c_test[@]}"} \
  -DCMAKE_BUILD_TYPE=Release \
  -DLEAN_PREFIX="$LEAN_PREFIX" \
  -DLEAN_IR_DIR="$repo/lean/.lake/build/ir" \
  -DGK_JNI_SOURCE="$glue"
cmake --build "$build" --config Release

case "$(uname -s)" in
  MINGW*|MSYS*|CYGWIN*) ext=dll ;;
  Darwin) ext=dylib ;;
  *) ext=so ;;
esac
jni_file="$(basename "$(ls "$build"/*gk_*_jni.$ext)")"
# The load order of the runtime libraries comes from the built library's dependency graph, not from a list kept by hand.
bash "$here/write-manifest.sh" "$build" "$jni_file"
echo "built: $build/$jni_file"
