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
- **HTTP adapter for corporate networks:** optional `auth` (OAuth 2.0 client credentials with a cached,
  early-refreshed token; static bearer or basic), `tls` (CA bundle, mutual TLS with a passphrase from the
  environment, a loud `insecureSkipVerify`), `proxy` and the standard `HTTPS_PROXY`/`HTTP_PROXY`/`NO_PROXY`
  variables, `retry` with exponential backoff and jitter (idempotent requests only unless an event sets
  `retry: true`) and `timeoutMs`. Credentials, `Authorization`/`Cookie`-style headers and `${env:...}` values
  in headers, bodies and paths are redacted (`***`) from every message, report and counterexample file.
  The adapter now uses `node:http`/`node:https` instead of `fetch`; existing configs behave as before.
- **Traces and reports:** `traces`, `replay` and `report` with transition coverage.
- **Onboarding:** install scripts for Linux, macOS and Windows (`scripts/install.sh`,
  `scripts/install.ps1`), `gatekeeper doctor`, `gatekeeper init` and `gatekeeper --version`.
- **License:** Apache-2.0.
