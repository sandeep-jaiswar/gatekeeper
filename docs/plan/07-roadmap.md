# 07 — Roadmap

Phases are ordered by dependency. Each phase ends with a demo the team can run.

## Phase 0 — Foundations (repo, spec, plan)

- Repository, README, plan documents (this folder).
- Example spec `spec/order-lifecycle.yaml` and its hand-written regression traces.
- **Exit:** plan reviewed by the team; spec reviewed by a domain owner.

## Phase 1 — Core

- Parser and validator for the IR (spec format v1).
- Reference interpreter.
- Bounded model checker for invariants.
- Trace generator (exhaustive prefixes, seeded random walks).
- `spec-gate validate | check | traces` commands.
- **Exit:** the order-lifecycle spec validates; the checker finds a planted invariant bug
  and prints the shortest counterexample.

## Phase 2 — Java adapter

Milestones J1–J4 in [04-adapter-java.md](04-adapter-java.md).
- **Exit:** a sample Java order service fails the build when one transition is changed.

## Phase 3 — TypeScript adapter

Milestones T1–T4 in [05-adapter-typescript.md](05-adapter-typescript.md).
- **Exit:** the same spec and the same trace files pass against a TypeScript
  implementation and fail against a broken one.

## Phase 4 — C# adapter

Milestones C1–C4 in [06-adapter-csharp.md](06-adapter-csharp.md).
- **Exit:** the same spec and traces pass against a .NET implementation, and the three
  language samples produce identical verdicts on the same trace set.

## Phase 5 — Hardening and CI

- Conformance suite run in CI for all three adapters.
- Trace-file compatibility tests across core versions.
- Documentation site generated from `docs/plan/`.

## Later (not committed)

- Lean backend reusing the IR, for teams that want proofs rather than bounded tests.
- Aeneas path for Rust services, consistent with the Cedar approach of keeping models
  next to production code.
- Additional adapters (Go, Python, Kotlin) using the same contract.

## Open questions

| ID | Question | Needed by |
|----|----------|-----------|
| O1 | Core implementation language: TypeScript (leading) or Rust? | Phase 1 start |
| O2 | How to distribute the core inside JVM, npm and NuGet builds: bundled binary, or a runtime dependency? | Phase 2 start |
| O3 | Is `order-lifecycle` the first real domain, or should a team's actual service be the pilot? | Phase 0 exit |
| O4 | Hosting: public open source, or private to the organisation? | Before first public push |

## Risks

- **Spec drift is a people problem.** The gate only catches drift between spec and code,
  not a spec that is wrong. Mitigation: domain owners approve spec changes.
- **Trace coverage gaps.** Random walks may miss rare paths. Mitigation: hand-written
  regression traces and coverage reporting per transition.
- **Adapter maintenance cost ×3.** Mitigation: a single conformance suite and a shared
  trace format, with the adapter contract kept small.
