# Conformance suite

Shared checks that every language adapter must pass before release.

## Contents (planned)

- `reference/` — a minimal implementation of the `order-lifecycle` spec in each
  language, used as the passing case.
- `broken/` — the same implementation with one planted defect (overfill allowed).
  Must fail with the expected report.
- `expected/` — expected report output for the broken implementation, per adapter.

## Rules

- The suite uses only trace files from `spec/traces/` plus generated traces with a fixed seed.
- An adapter passes only when the reference passes all traces and the broken
  implementation fails with the expected report.
- Each adapter's CI runs the suite. See [docs/plan/03-adapter-contract.md](../../docs/plan/03-adapter-contract.md).
