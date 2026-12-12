# Installs Gatekeeper and the Lean toolchain it needs, on Windows.
#
#   irm https://raw.githubusercontent.com/sandeep-jaiswar/gatekeeper/main/scripts/install.ps1 | iex
#
# Environment:
#   GATEKEEPER_REF  git branch or tag to install (default: main; pin a release tag such as v1.0.0 in CI)
#   GATEKEEPER_REPO git URL to install from (default: the GitHub repository; point it at an internal mirror)
#   SKIP_ELAN=1     do not install elan or Lean (for machines that only run the checker)
#
# Needs: Node.js 20+, npm and git. Installs: elan (into %USERPROFILE%\.elan), Lean, and the `gatekeeper`
# command (cloned, built and packed in a temporary directory, then npm install -g of the package). No
# administrator rights are needed.
# Failures are detected from exit codes: under 'Stop', Windows PowerShell 5.1 treats any stderr line from
# a native tool (npm warnings, elan notes) as fatal.

$Ref = if ($env:GATEKEEPER_REF) { $env:GATEKEEPER_REF } else { 'main' }
$Repo = if ($env:GATEKEEPER_REPO) { $env:GATEKEEPER_REPO } else { 'https://github.com/sandeep-jaiswar/gatekeeper.git' }
$LeanToolchain = 'leanprover/lean4:v4.36.0'
# elan is installed from this release; its installer script must match the checksum before it runs.
# Keep in step with .github/actions/setup-lean/action.yml and scripts/install.sh.
$ElanVersion = 'v4.5.0'
$ElanInitSha256 = '1d3c66430d0e7b719b104e1dea80e395a066e96c37b886f2de4b0e9025a037fb'

function Say($m) { Write-Host "gatekeeper-install: $m" }
# throw, not exit: piped into iex, exit would close the caller's terminal.
function Fail($m) { throw "gatekeeper-install: error: $m" }

if (-not (Get-Command node -ErrorAction SilentlyContinue)) { Fail 'Node.js 20 or later is required: https://nodejs.org' }
if (-not (Get-Command npm -ErrorAction SilentlyContinue)) { Fail 'npm is required (it ships with Node.js)' }
if (-not (Get-Command git -ErrorAction SilentlyContinue)) { Fail 'git is required: the installer clones the Gatekeeper repository' }
$major = [int](node -p "process.versions.node.split('.')[0]")
if ($major -lt 20) { Fail "Node.js $(node -v) is too old; 20 or later is required" }

if ($env:SKIP_ELAN -ne '1') {
  $elanBin = Join-Path $env:USERPROFILE '.elan\bin'
  if (-not (Get-Command elan -ErrorAction SilentlyContinue) -and -not (Test-Path (Join-Path $elanBin 'elan.exe'))) {
    Say 'installing elan, the Lean toolchain manager, into %USERPROFILE%\.elan'
    $init = Join-Path ([System.IO.Path]::GetTempPath()) 'elan-init.ps1'
    Invoke-WebRequest -UseBasicParsing "https://raw.githubusercontent.com/leanprover/elan/$ElanVersion/elan-init.ps1" -OutFile $init -ErrorAction Stop
    $got = (Get-FileHash -Algorithm SHA256 $init).Hash.ToLowerInvariant()
    if ($got -ne $ElanInitSha256) {
      Remove-Item $init -ErrorAction SilentlyContinue
      Fail "elan-init.ps1 $ElanVersion has SHA-256 $got, expected $ElanInitSha256; not running it"
    }
    # -ElanVersion makes the script download this release's binary instead of the latest one.
    & $init -NoPrompt 1 -DefaultToolchain none -ElanVersion $ElanVersion.TrimStart('v')
    Remove-Item $init -ErrorAction SilentlyContinue
  }
  $env:Path = "$elanBin;$env:Path"
  Say "installing $LeanToolchain (a few hundred MB, once)"
  elan toolchain install $LeanToolchain
  if ($LASTEXITCODE -ne 0) { Fail "elan could not install $LeanToolchain" }
}

Say "building gatekeeper $Ref from $Repo"
$work = Join-Path ([System.IO.Path]::GetTempPath()) ("gatekeeper-" + [guid]::NewGuid())
try {
  git clone --quiet --depth 1 --branch $Ref $Repo "$work\gatekeeper"
  if ($LASTEXITCODE -ne 0) { Fail "git clone of $Repo ($Ref) failed" }
  Push-Location "$work\gatekeeper"
  try {
    npm ci --no-audit --no-fund --loglevel=error; if ($LASTEXITCODE -ne 0) { Fail 'npm ci failed' }
    npm run build --silent; if ($LASTEXITCODE -ne 0) { Fail 'the TypeScript build failed' }
    npm pack --silent --pack-destination $work | Out-Null; if ($LASTEXITCODE -ne 0) { Fail 'npm pack failed' }
  } finally { Pop-Location }
  Say 'installing the gatekeeper command (npm install -g)'
  $tgz = Get-ChildItem (Join-Path $work 'gatekeeper-*.tgz') | Select-Object -First 1
  npm install -g $tgz.FullName
  if ($LASTEXITCODE -ne 0) { Fail 'npm install -g failed; see the npm output above' }
} finally {
  Remove-Item -Recurse -Force $work -ErrorAction SilentlyContinue
}

gatekeeper doctor
Say 'done. Open a new terminal (so PATH includes the elan directory), then try: gatekeeper init my-project'
