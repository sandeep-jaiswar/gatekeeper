#!/bin/sh
# Installs Gatekeeper and the Lean toolchain it needs, on Linux and macOS.
#
#   curl -sSfL https://raw.githubusercontent.com/sandeep-jaiswar/gatekeeper/main/scripts/install.sh | sh
#
# Environment:
#   GATEKEEPER_REF  git branch or tag to install (default: main; pin a release tag such as v1.0.0 in CI)
#   GATEKEEPER_REPO git URL to install from (default: the GitHub repository; point it at an internal mirror)
#   SKIP_ELAN=1     do not install elan or Lean (for machines that only run the checker)
#
# Needs: Node.js 20+, npm and git. Installs: elan (into ~/.elan), Lean, and the `gatekeeper` command
# (cloned, built and packed in a temporary directory, then npm install -g of the package). Nothing here
# needs root unless your npm global prefix does.
set -eu

REF="${GATEKEEPER_REF:-main}"
REPO="${GATEKEEPER_REPO:-https://github.com/sandeep-jaiswar/gatekeeper.git}"
LEAN_TOOLCHAIN="leanprover/lean4:v4.36.0"

say() { printf '%s\n' "gatekeeper-install: $*"; }
die() { printf '%s\n' "gatekeeper-install: error: $*" >&2; exit 1; }

command -v node >/dev/null 2>&1 || die "Node.js 20 or later is required: https://nodejs.org"
command -v npm  >/dev/null 2>&1 || die "npm is required (it ships with Node.js)"
command -v git  >/dev/null 2>&1 || die "git is required: the installer clones the Gatekeeper repository"
major="$(node -p 'process.versions.node.split(".")[0]')"
[ "$major" -ge 20 ] || die "Node.js $(node -v) is too old; 20 or later is required"

if [ "${SKIP_ELAN:-0}" != "1" ]; then
  if ! command -v elan >/dev/null 2>&1 && [ ! -x "$HOME/.elan/bin/elan" ]; then
    say "installing elan, the Lean toolchain manager, into ~/.elan"
    curl -sSfL https://raw.githubusercontent.com/leanprover/elan/master/elan-init.sh -o /tmp/elan-init.$$.sh
    sh /tmp/elan-init.$$.sh -y --default-toolchain none
    rm -f /tmp/elan-init.$$.sh
  fi
  PATH="$HOME/.elan/bin:$PATH"; export PATH
  say "installing $LEAN_TOOLCHAIN (a few hundred MB, once)"
  elan toolchain install "$LEAN_TOOLCHAIN"
fi

say "building gatekeeper $REF from $REPO"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
git clone --quiet --depth 1 --branch "$REF" "$REPO" "$work/gatekeeper"
(cd "$work/gatekeeper" && npm ci --no-audit --no-fund --loglevel=error && npm run build --silent && npm pack --silent --pack-destination "$work" >/dev/null)
say "installing the gatekeeper command (npm install -g)"
if ! npm install -g "$work"/gatekeeper-*.tgz; then
  die "npm install -g failed. If it was a permissions error, set a user prefix and retry:
  npm config set prefix \"\$HOME/.npm-global\" && export PATH=\"\$HOME/.npm-global/bin:\$PATH\""
fi

if command -v gatekeeper >/dev/null 2>&1; then
  gatekeeper doctor || true
else
  say "installed into $(npm prefix -g)/bin, which is not on your PATH yet: add it, then run gatekeeper doctor"
fi
say "done. Open a new shell (so PATH includes ~/.elan/bin), then try: gatekeeper init my-project"
