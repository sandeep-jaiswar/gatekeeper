#!/usr/bin/env bash
# Builds libgk_<spec>_jni.so: the compiled Lean model, the C ABI shim and the JNI glue, for Linux.
#
# Usage: native/build-jni.sh <jni-glue.c> <build-dir>
#   JAVA_HOME  JDK whose headers provide jni.h (JDK 17+; the library itself runs on any JDK 17+)
#   LEAN_PREFIX  defaults to the elan toolchain pinned in lean/lean-toolchain
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
repo="$(cd "$here/.." && pwd)"
glue="${1:?usage: build-jni.sh <jni-glue.c> <build-dir>}"
build="${2:?usage: build-jni.sh <jni-glue.c> <build-dir>}"

: "${JAVA_HOME:?set JAVA_HOME to a JDK 17+ installation}"
if [ -z "${LEAN_PREFIX:-}" ]; then
  LEAN_PREFIX="$(cd "$repo/lean" && lean --print-prefix)"
fi

cmake -S "$here" -B "$build" \
  -DCMAKE_BUILD_TYPE=Release \
  -DLEAN_PREFIX="$LEAN_PREFIX" \
  -DLEAN_IR_DIR="$repo/lean/.lake/build/ir" \
  -DGK_JNI_SOURCE="$(cd "$(dirname "$glue")" && pwd)/$(basename "$glue")"
cmake --build "$build" --config Release
echo "built: $(ls "$build"/libgk_*_jni.so)"
