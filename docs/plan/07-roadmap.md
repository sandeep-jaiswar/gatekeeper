# 07 — Roadmap

Phases are ordered by dependency. Each phase ends with a demo the team can run.

**Status in this repository.** Phases 1 and 2 are implemented (Java binding and the generic core; the Node,
Python and Go adapters use the JSON-lines protocol instead of native bindings). Phase 0.5 (the binding spike)
and phases 3 and 4 (TypeScript Node-API and C# P/Invoke bindings) are not implemented. Whether to keep or drop
them is an open decision; until it is recorded, treat those phases as planned, not delivered.

## Phase 0 — Foundations (repo, spec, plan)

- Repository, README, plan documents (this folder).
- Example spec `spec/order-lifecycle.yaml` and its hand-written regression traces.
- **Exit:** plan reviewed by the team; spec reviewed by a domain owner.

## Phase 0.5 — Lean and binding spike (gate for the architecture)

Validates the riskiest assumptions in [08-lean-backend.md](08-lean-backend.md) and
[03-adapter-contract.md](03-adapter-contract.md) before the core is built.

- Install the Lean toolchain (elan, pinned version) on Linux x64 and macOS arm64.
- Compile one hand-written `order-lifecycle` step function through Lean's C backend and
  build a shared library with CMake.
- Call it from JDK 22 FFM, a Node-API addon, and a P/Invoke test in .NET.
- Measure per-call overhead against a native implementation of the same function.
- Check the library builds on Windows x64 and Linux arm64.
- **Exit:** all three bindings return the same results as the reference traces, and the
  overhead and build results are written up. If a platform fails, that language falls back
  to the test-only approach (A) and the decision is recorded as an ADR.

## Phase 1 — Core

- Parser and validator for the IR (spec format v1), requiring bounds on every `int`.
- Lean generator: `Model.lean`, `Export.lean`, `Proofs.lean`.
- Lean build with proof obligations reported by goal.
- Scalar C ABI generation and the CMake build.
- Reference interpreter and trace generator.
- `gatekeeper validate | lean | build | traces` commands.
- **Exit:** the order-lifecycle spec generates a Lean model whose invariants and bounds
  preservation are proved, and the shared library builds on Linux and macOS.

## Phase 2 — Java binding

Milestones J0–J4 in [04-adapter-java.md](04-adapter-java.md).
- **Exit:** a sample Java order service calls the generated `apply`, passes the trace
  harness, and fails the build when a transition is changed in the spec without
  regenerating.

## Phase 3 — TypeScript binding

Milestones T0–T4 in [05-adapter-typescript.md](05-adapter-typescript.md).
- **Exit:** the same library and traces pass through the Node-API addon on five platforms.

## Phase 4 — C# binding

Milestones C0–C4 in [06-adapter-csharp.md](06-adapter-csharp.md).
- **Exit:** the same library and traces pass through P/Invoke, and all three sample
  services produce identical verdicts on the same trace set.

## Phase 5 — Hardening and CI

- Conformance suite run in CI for all three bindings.
- Trace-file compatibility tests across core versions.
- Library version checks enforced at load time.
- Documentation site generated from `docs/plan/`.

## Later (not committed)

- Proof automation for spec shapes beyond order-lifecycle.
- Aeneas path for Rust services, consistent with the Cedar approach of keeping models
  next to production code.
- Additional languages (Go, Python, Kotlin) using the same C ABI.

## Open questions

| ID | Question | Needed by |
|----|----------|-----------|
| O1 | Core implementation language: TypeScript (leading) or Rust? | Phase 1 start |
| O2 | Ship native libraries inside each package, or download at build time? | Phase 2 start |
| O3 | Is `order-lifecycle` the first real domain, or should a team's actual service be the pilot? | Phase 0 exit |
| O4 | Hosting: public open source, or private to the organisation? | Before first public push |
| O5 | Pinned Lean version, and how often to upgrade it | Phase 0.5 start |

## Risks

- **Native library reliability.** A crash in the native code takes down the service. The
  spike measures this; the mitigation is a conformance suite that runs under load.
- **Lean toolchain maturity for C output.** Unverified in this repo so far. Phase 0.5
  is the test.
- **Proof automation coverage.** Preservation proofs are not automatic for arbitrary
  specs. The generator reports unsupported shapes instead of guessing.
- **Spec drift is a people problem.** The gate catches code diverging from the spec, not a
  spec that is wrong. Mitigation: domain owners approve spec changes.
- **Platform matrix cost.** Five native targets for each spec. Mitigation: one CI matrix
  shared by all bindings.
