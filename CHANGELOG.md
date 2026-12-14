# Changelog

All notable changes are listed here. Versions follow [Semantic Versioning](https://semver.org): within 1.x,
the spec format (`spec: 1`), the IR (`"ir": 1`), the trace format (`"format": 1`), the test protocol, the exit codes, the JSON report fields,
the adapter runtime libraries (`adapters/runtime` for Node, Python and Go), the generated adapter interfaces, the Java binding
with its Maven and Gradle plugin parameters, and the HTTP adapter configuration format only gain additions;
anything that would break an existing spec, adapter, build configuration or CI job waits for 2.0. Deprecations
happen in a minor release and removals only in the next major. The full list is in
[docs/wiki/Compatibility.md](docs/wiki/Compatibility.md).

## 1.0.0 (unreleased)

The first release.

- **Specs:** YAML spec format 1 with bounded ints, bools and enums, events with parameters, guarded
  transitions with priorities, invariants and bounds. `validate` reports each problem with a rule id.
- **Checking and proving:** `check` (bounded exhaustive or sampled state search), `ir`, and `lean`, which
  generates a Lean 4 model and proves that the initial state satisfies the invariants, that every transition
  preserves them and that the transitions are deterministic. Lean is pinned to `leanprover/lean4:v4.36.0`.
- **One-step build:** `gatekeeper build <spec.yaml>` produces the IR, the proved model, the native library and
  optionally the Java binding, records their digests in `gatekeeper-manifest.json`, and `--check` fails on stale output.
  It also detects extra Java files, honors the configured JNI library name, and checks Gradle native overrides before bundling.
- **Proof diagnostics:** a failed proof is explained in spec terms: which invariant is broken by which
  transition, with a reachable counterexample trace, or, when the invariant is true but not inductive, an
  unreachable state and a hint to add a supporting invariant. `lean` prints proof time (total and per module;
  `--profile` per theorem), keeps the raw Lean output in a log file (`--verbose` prints it) and writes
  `--json`. Exit code 3 is unchanged.
- **Functional testing:** `test` runs witness scenarios for every transition, seeded random walks and your
  own traces against your implementation, with the proved Lean model as the oracle (cross-checked against a
  reference interpreter), shrinks failures to minimal counterexamples, and writes JUnit and JSON reports.
- **Adapters:** generated, typed adapters for Node, Python and Go (`adapter`), a configuration-only HTTP
  adapter (`test --http`), and the Java binding with Maven and Gradle plugins.
- **CI integration:** a composite GitHub Action at the repository root (`uses: sandeep-jaiswar/gatekeeper@<ref>`)
  that builds Gatekeeper from its own checkout, installs a checksum-pinned elan and the pinned Lean toolchain
  with caching, runs validate, check, prove, test and report, uploads the reports and writes a job summary;
  `report` and `test` gain `--html out.html` (a self-contained report with step-by-step counterexamples);
  ready-to-copy GitLab CI, Jenkins and Azure Pipelines files in `docs/ci/`.
- **Less control over the service under test:** `test --observe a,b` (and `http.observe`) compares only the
  fields the service exposes while the model tracks the rest; `test --reset initial` (and `http.reset.to`,
  inferred for a reset without state) reaches other start states by replaying a shortest event path, and
  reports unreachable ones as not run. Reports name the fields not observed. Opt-in, protocol version unchanged.
- **HTTP adapter for corporate networks:** optional `auth` (OAuth 2.0 client credentials with a cached,
  early-refreshed token; static bearer or basic), `tls` (CA bundle, mutual TLS with a passphrase from the
  environment, a loud `insecureSkipVerify`), `proxy` and the standard `HTTPS_PROXY`/`HTTP_PROXY`/`NO_PROXY`
  variables, `retry` with exponential backoff and jitter (idempotent requests only unless an event sets
  `retry: true`) and `timeoutMs`. Credentials, `Authorization`/`Cookie`-style headers and `${env:...}` values
  in headers, bodies and paths are redacted (`***`) from every message, report and counterexample file.
  The adapter now uses `node:http`/`node:https` instead of `fetch`; existing configs behave as before.
- **Traces and reports:** `traces`, `replay` and `report` with transition coverage.
- **Coverage measures:** `test` and `report` also measure guard coverage (decisions, conditions, comparison edges),
  a simplified MC/DC, rejected events, invariant coverage and field-value coverage, each listed with its uncovered
  targets in console, JSON (`coverageMeasures`) and JUnit. `--min-coverage` still means transition coverage;
  `--min-coverage-<kind>` gates the others (exit 8). `test` witnesses target the uncovered ones. `check --coverage`
  lists unreachable targets.
- **Onboarding:** install scripts for Linux, macOS and Windows (`scripts/install.sh`,
  `scripts/install.ps1`), `gatekeeper doctor`, `gatekeeper init` and `gatekeeper --version`.
- **Supply chain:** the elan installer is pinned to release v4.5.0 and checked against a SHA-256 before it
  runs, in `scripts/install.sh`, `scripts/install.ps1` and the CI action `.github/actions/setup-lean` (it
  used to come from elan's master branch). The pre-release `spike/` experiments are removed.
- **Governance:** `.github/CODEOWNERS`, and a CI Integration section on having domain owners approve spec
  changes. New wiki page Compatibility lists every public interface and the deprecation policy.
- **Authoring:** validation errors carry `file:line:col`, `validate --format json|github` emits diagnostics for
  editors and CI annotations, and a JSON Schema for spec format 1 (`schema/gatekeeper-spec-1.schema.json`) gives
  completion and checking in VS Code and JetBrains; `init` writes the schema modeline.
- **Parallel tests and timings:** `test --jobs N|auto` runs cases on N workers (a SUT process each, one shared
  oracle; HTTP needs `baseUrls` or `{{worker}}`), with verdicts, counterexamples and reports identical for any N.
  `--case-timeout` fails a hung case. JSON and JUnit reports carry per-case timings, and the console prints the
  total time and the slowest cases.
- **Traceability:** optional `id`, `requirements` and `description` on transitions and invariants (additive
  to spec format 1; ids must be unique and well formed). They are carried in the IR as `metadata` (excluded from
  `abiVersion`), written as doc comments on the generated Lean, listed in the `check`, `report` and `test` JSON
  and JUnit reports, and joined with proof status and test counts by `gatekeeper trace-matrix`
  (Markdown, CSV or JSON).
- **Platforms:** CI runs the core, Lean, functional, native and Java jobs on Ubuntu, macOS and Windows.
  `gatekeeper build` works on Windows without Visual Studio (Lean's bundled clang with Ninja), and the generated
  C shim no longer includes `<windows.h>`.
- **License:** Apache-2.0.
