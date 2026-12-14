#!/usr/bin/env bash
# Writes gatekeeper-natives.txt beside the JNI library: the libraries it needs at run time, in load order.
#
# The order is read from the built library's own dependency graph, not from a list kept by hand: readelf -d (Linux),
# otool -L (macOS) or dumpbin /dependents (Windows). A library that another one imports is listed before it, and the JNI
# library is last. Only libraries that sit in the build directory are listed; system libraries are the loader's business.
#
# Usage: native/write-manifest.sh <build-dir> <jni-library-file-name>
#   DUMPBIN  optional path to dumpbin.exe on Windows when it is not on PATH
#   GK_DEPS_CMD  optional command that prints one dependency per line for the file given as its argument (for tests)
set -euo pipefail

dir="${1:?usage: write-manifest.sh <build-dir> <jni-library-file-name>}"
jni="${2:?usage: write-manifest.sh <build-dir> <jni-library-file-name>}"
out="$dir/gatekeeper-natives.txt"
[ -f "$dir/$jni" ] || { echo "write-manifest: $dir/$jni does not exist" >&2; exit 1; }

# Direct dependencies of one file, by base name, one per line.
deps_of() {
  if [ -n "${GK_DEPS_CMD:-}" ]; then "$GK_DEPS_CMD" "$1"; return; fi
  case "$(uname -s)" in
    Linux)
      command -v readelf > /dev/null || { echo "write-manifest: readelf not found (install binutils)" >&2; exit 1; }
      readelf -d "$1" | sed -n 's/.*(NEEDED).*\[\(.*\)\].*/\1/p'
      ;;
    Darwin)
      # First line is the file itself; each following line is "<path> (compatibility version ...)".
      command -v otool > /dev/null || { echo "write-manifest: otool not found (install the Xcode command line tools)" >&2; exit 1; }
      otool -L "$1" | tail -n +2 | awk '{print $1}' | sed 's|.*/||'
      ;;
    MINGW*|MSYS*|CYGWIN*)
      local tool="${DUMPBIN:-dumpbin}" winpath
      command -v "$tool" > /dev/null || { echo "write-manifest: dumpbin not found; run from a Visual Studio Developer shell or set DUMPBIN" >&2; exit 1; }
      winpath="$(cygpath -w "$1")" || return
      # MSYS_NO_PATHCONV keeps Git Bash from rewriting dumpbin's /dependents switch into a path.
      MSYS_NO_PATHCONV=1 "$tool" /dependents "$winpath" | tr -d '\r' | sed -n 's/^[[:space:]]*\([^[:space:]]*\.[dD][lL][lL]\)[[:space:]]*$/\1/p'
      ;;
    *) echo "write-manifest: unsupported operating system $(uname -s)" >&2; exit 1 ;;
  esac
}

# The file in the build directory that matches a dependency name, ignoring case (Windows names are case-insensitive).
local_file() {
  local want f
  want="$(printf '%s' "$1" | tr 'A-Z' 'a-z')"
  for f in "$dir"/*; do
    [ -f "$f" ] || continue
    if [ "$(basename "$f" | tr 'A-Z' 'a-z')" = "$want" ]; then basename "$f"; return; fi
  done
}

order=()
seen=" "
visit() {
  local file="$1" deps dep actual
  seen="$seen$file "
  deps="$(deps_of "$dir/$file")" || {
    echo "write-manifest: dependency scan failed for $dir/$file" >&2
    return 1
  }
  while IFS= read -r dep; do
    [ -n "$dep" ] || continue
    actual="$(local_file "$dep")"
    [ -n "$actual" ] || continue
    case "$seen" in *" $actual "*) continue ;; esac
    visit "$actual" || return
  done <<< "$deps"
  order+=("$file")
}
visit "$jni"

tmp="$out.tmp"
printf '%s\n' "${order[@]}" > "$tmp"
mv -f "$tmp" "$out"
echo "manifest: $(tr '\n' ' ' < "$out")"
