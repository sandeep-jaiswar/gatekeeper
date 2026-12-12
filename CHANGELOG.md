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
- **Functional testing:** `test` runs witness scenarios for every transition, seeded random walks and your
  own traces against your implementation, with the proved Lean model as the oracle (cross-checked against a
  reference interpreter), shrinks failures to minimal counterexamples, and writes JUnit and JSON reports.
- **Adapters:** generated, typed adapters for Node, Python and Go (`adapter`), a configuration-only HTTP
  adapter (`test --http`), and the Java binding with Maven and Gradle plugins.
- **Traces and reports:** `traces`, `replay` and `report` with transition coverage.
- **Coverage measures:** `test` and `report` also measure guard coverage (decisions, conditions, comparison edges),
  a simplified MC/DC, rejected events, invariant coverage and field-value coverage, each listed with its uncovered
  targets in console, JSON (`coverageMeasures`) and JUnit. `--min-coverage` still means transition coverage;
  `--min-coverage-<kind>` gates the others (exit 8). `test` witnesses target the uncovered ones. `check --coverage`
  lists unreachable targets.
- **Onboarding:** install scripts for Linux, macOS and Windows (`scripts/install.sh`,
  `scripts/install.ps1`), `gatekeeper doctor`, `gatekeeper init` and `gatekeeper --version`.
- **License:** Apache-2.0.
