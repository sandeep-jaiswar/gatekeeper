# 00 — Overview

## Problem

Stateful business logic (order lifecycles, risk limit checks, reconciliation runs)
is usually specified in prose, tests, and tickets. Those drift apart from the code.
Formal verification would catch this, but writing Lean or TLA+ models by hand is too
costly for most product teams.

## Idea

Keep one small, language-neutral spec as the source of truth. Derive everything else
from it:

1. **Spec checks** — the spec itself is validated (no dead states, every event handled,
   invariants well-formed).
2. **Reference model** — an interpreter of the spec, the oracle for "what should happen".
3. **Model checking** — bounded exhaustive exploration of the reference model checks
   invariants for all event sequences up to a depth.
4. **Differential testing** — generated event traces are replayed against the production
   code, through a thin per-language driver. Any state mismatch fails the build.
5. **Gate** — a CLI and CI step that runs 1–4 and exits non-zero on any failure.

## Scope of the guarantee

- The gate shows that the production code matches the spec on the traces tested, and
  that the spec's invariants hold for all traces up to the checked depth.
- It does not show that the spec captures the business intent. Spec review by domain
  owners remains a human step.
- Phase 1 is bounded and test-based. A formal backend (Lean) is a later option, reusing
  the same IR.

## Languages

| Order | Language   | Adapter test framework | Packaging        |
|-------|------------|------------------------|------------------|
| 1     | Java       | JUnit 5                | Maven plugin     |
| 2     | TypeScript | Vitest                 | npm package      |
| 3     | C#         | xUnit                  | NuGet package    |

The core is language-independent and never imports a language runtime. Each adapter is
a thin layer that:

- provides a driver that maps spec events to calls on the user's code and reads the
  resulting state back;
- runs the generated traces inside that language's test runner;
- reports mismatches in that language's native format.

Contract details: [03-adapter-contract.md](03-adapter-contract.md).

## Documents

- [01 — Spec format (IR)](01-spec-format.md)
- [02 — Core architecture](02-core-architecture.md)
- [03 — Adapter contract](03-adapter-contract.md)
- [04 — Java adapter](04-adapter-java.md)
- [05 — TypeScript adapter](05-adapter-typescript.md)
- [06 — C# adapter](06-adapter-csharp.md)
- [07 — Roadmap](07-roadmap.md)
