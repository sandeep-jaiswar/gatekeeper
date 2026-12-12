# Changelog

All notable changes are listed here. Versions follow [Semantic Versioning](https://semver.org): within 1.x,
the spec format (`spec: 1`), the IR (`"ir": 1`), the trace format (`"format": 1`), the test protocol, the exit codes and the JSON report fields only gain
additions; anything that would break an existing spec, adapter or CI job waits for 2.0.

## 1.0.0 (unreleased)

The first release.

- **Specs:** YAML spec format 1 with bounded ints, bools and enums, events with parameters, guarded
  transitions with priorities, invariants and bounds. `validate` reports each problem with a rule id.
- **Checking and proving:** `check` (bounded exhaustive or sampled state search), `ir`, and `lean`, which
  generates a Lean 4 model and proves that the initial state satisfies the invariants, that every transition
  preserves them and that the transitions are deterministic. Lean is pinned to `leanprover/lean4:v4.36.0`.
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
- **Less control over the service under test:** `test --observe a,b` (and `http.observe`) compares only the
  fields the service exposes while the model tracks the rest; `test --reset initial` (and `http.reset.to`,
  inferred for a reset without state) reaches other start states by replaying a shortest event path, and
  reports unreachable ones as not run. Reports name the fields not observed. Opt-in, protocol version unchanged.
- **Traces and reports:** `traces`, `replay` and `report` with transition coverage.
- **Onboarding:** install scripts for Linux, macOS and Windows (`scripts/install.sh`,
  `scripts/install.ps1`), `gatekeeper doctor`, `gatekeeper init` and `gatekeeper --version`.
- **Authoring:** validation errors carry `file:line:col`, `validate --format json|github` emits diagnostics for
  editors and CI annotations, and a JSON Schema for spec format 1 (`schema/gatekeeper-spec-1.schema.json`) gives
  completion and checking in VS Code and JetBrains; `init` writes the schema modeline.
- **License:** Apache-2.0.
