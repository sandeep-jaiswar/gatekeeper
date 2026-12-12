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
- **Functional testing:** `test` runs witness scenarios for every transition, seeded random walks and your
  own traces against your implementation, with the proved Lean model as the oracle (cross-checked against a
  reference interpreter), shrinks failures to minimal counterexamples, and writes JUnit and JSON reports.
- **Adapters:** generated, typed adapters for Node, Python and Go (`adapter`), a configuration-only HTTP
  adapter (`test --http`), and the Java binding with Maven and Gradle plugins.
- **Traces and reports:** `traces`, `replay` and `report` with transition coverage.
- **Onboarding:** install scripts for Linux, macOS and Windows (`scripts/install.sh`,
  `scripts/install.ps1`), `gatekeeper doctor`, `gatekeeper init` and `gatekeeper --version`.
- **Supply chain:** the elan installer is pinned to release v4.5.0 and checked against a SHA-256 before it
  runs, in `scripts/install.sh`, `scripts/install.ps1` and the CI action `.github/actions/setup-lean` (it
  used to come from elan's master branch). The pre-release `spike/` experiments are removed.
- **Governance:** `.github/CODEOWNERS`, and a CI Integration section on having domain owners approve spec
  changes. New wiki page Compatibility lists every public interface and the deprecation policy.
- **License:** Apache-2.0.
