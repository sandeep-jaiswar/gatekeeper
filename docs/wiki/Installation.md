# Installation

Gatekeeper is free and open source under the Apache License 2.0. You install it from its git repository: one
script installs the Lean toolchain and the `gatekeeper` command, and `gatekeeper doctor` tells you what is
still missing.

## What you need

| Tool | Version | Needed for |
|---|---|---|
| Node.js and npm | 20 or later | the `gatekeeper` command (required) |
| git | any | the installer clones the repository (required) |
| elan and Lean | Lean 4.36.0, installed by the script | proofs (`gatekeeper lean`) and the test oracle (`gatekeeper test`) |
| Python | 3.9 or later | Python adapters only |
| Go | 1.21 or later | Go adapters only |
| JDK and Maven | JDK 17+, Maven 3.9+ | the Java binding only |

Gatekeeper runs on Linux, macOS and Windows. The Lean release takes a few hundred MB of disk and is
downloaded once.

Every release is tested on Ubuntu, macOS and Windows in CI: validation, the checker, the Lean proofs, functional
testing with the Lean oracle (Node, Python, Go and HTTP adapters), the install scripts and the native C ABI
library. Two points are specific to Windows:

- `gatekeeper build` compiles the native library with the clang that ships inside the Lean toolchain, so Visual
  Studio is not needed, but it needs [Ninja](https://ninja-build.org) and CMake on `PATH` (`pip install ninja cmake`,
  or `winget install Ninja-build.Ninja Kitware.CMake`). To use Visual Studio instead, pass your own generator:
  `gatekeeper build --cmake-arg -G --cmake-arg "Visual Studio 17 2022"`.
- The JNI library of the Java binding is built with Visual Studio's compiler (it needs the JDK headers, which
  require hosted C headers that the Lean clang does not carry).

## Install with one command

**Linux and macOS**

```sh
curl -sSfL https://raw.githubusercontent.com/sandeep-jaiswar/gatekeeper/main/scripts/install.sh | sh
```

**Windows (PowerShell)**

```powershell
irm https://raw.githubusercontent.com/sandeep-jaiswar/gatekeeper/main/scripts/install.ps1 | iex
```

The script:

1. checks for Node.js 20+, npm and git, and stops with a clear message if one is missing;
2. installs [elan](https://github.com/leanprover/elan), the Lean toolchain manager, into your home directory
   if it is not there, then the pinned Lean release `leanprover/lean4:v4.36.0`;
3. clones Gatekeeper into a temporary directory, builds it, and installs the `gatekeeper` command with
   `npm install -g`;
4. runs `gatekeeper doctor`.

No administrator rights are needed, unless your npm global directory needs them (see
[Troubleshooting](#troubleshooting)). Open a new terminal afterwards so that `PATH` includes elan.

If your security policy does not allow piping a script into a shell, download it, read it, then run it:
`sh install.sh` or `.\install.ps1`.

### Options

Set these environment variables before running the script.

| Variable | Default | Use |
|---|---|---|
| `GATEKEEPER_REF` | `main` | a branch or release tag to install, such as `v1.0.0`. Pin a tag in CI and on shared build machines. |
| `GATEKEEPER_REPO` | the GitHub repository | a git URL to install from, such as an internal mirror |
| `SKIP_ELAN` | unset | `1` skips elan and Lean, for machines that only run `validate` and `check` |

```sh
GATEKEEPER_REF=v1.0.0 sh install.sh
```

```powershell
$env:GATEKEEPER_REF = 'v1.0.0'; .\install.ps1
```

## Check the installation

```text
$ gatekeeper doctor
gatekeeper 1.0.0 on linux-x64
  ok      Node.js      v22.11.0
  ok      elan         elan 4.5.0
  ok      Lean v4.36.0 leanprover/lean4:v4.36.0
  ok      Python       Python 3.12.3
  absent  Go           not found (needed only for Go adapters)
                       -> install Go 1.21 or later from https://go.dev/dl
  ...
ready: every required tool is installed
```

`doctor` exits 0 when every required tool is present and 7 when one is missing, so you can run it as the
first step of a CI job. Missing optional tools are listed with what needs them but do not fail the check.

## Your first project

```sh
gatekeeper init my-project
```

This writes a small, complete spec, `my-project/gatekeeper/ticket.yaml`, and prints the commands that
validate it, prove it in Lean and generate an adapter for it. It never overwrites a file. Then follow
[[Getting Started|Getting-Started]] or go straight to [[Writing Specs|Writing-Specs]].

## Install by hand

The scripts do nothing more than this:

```sh
elan toolchain install leanprover/lean4:v4.36.0     # after installing elan
git clone --depth 1 --branch v1.0.0 https://github.com/sandeep-jaiswar/gatekeeper.git
cd gatekeeper
npm ci && npm run build && npm pack
npm install -g ./gatekeeper-1.0.0.tgz
gatekeeper doctor
```

To work on Gatekeeper itself, clone it, run `npm ci` and `npm test`, and use `node dist/cli.js` or
`npm link`. See `CONTRIBUTING.md` in the repository.

## In CI

Install once per job, pinned to a release tag, and cache elan's directory (`~/.elan`) so that the Lean
release is not downloaded every time. [[CI Integration|CI-Integration]] has a complete GitHub Actions
workflow; other CI systems run the same shell steps.

## Upgrade and uninstall

- **Upgrade:** run the script again with the new `GATEKEEPER_REF`. The Lean release changes only when a
  Gatekeeper release says so, and `gatekeeper lean` writes the right `lean-toolchain` file for new projects.
- **Uninstall:** `npm uninstall -g gatekeeper`. To remove Lean as well: `elan self uninstall`.

## Troubleshooting

| Symptom | Fix |
|---|---|
| `npm install -g` fails with `EACCES` (Linux, macOS) | your npm global directory belongs to root. Use a user directory: `npm config set prefix "$HOME/.npm-global"`, add `$HOME/.npm-global/bin` to `PATH`, and run the script again. A Node version manager (nvm, fnm, volta) avoids this too. |
| `gatekeeper: command not found` after installing | the npm global bin directory is not on `PATH`. `npm prefix -g` prints it; add its `bin` subdirectory (on Windows, the directory itself). |
| `elan: command not found` | open a new terminal, or add `~/.elan/bin` (Windows: `%USERPROFILE%\.elan\bin`) to `PATH`. |
| a download is blocked by a corporate proxy | set `HTTPS_PROXY` (and `HTTP_PROXY`) before running the script, and configure npm and git for the proxy if they are not already (`npm config set proxy`, `git config --global http.proxy`). |
| `doctor` says `Lean v4.36.0 not installed yet` | run `elan toolchain install leanprover/lean4:v4.36.0`. Otherwise the first `gatekeeper lean` downloads it. |

More problems and answers: [[FAQ and Troubleshooting|FAQ-and-Troubleshooting]].
