# 00 — Overview

## Problem

Stateful business logic (order lifecycles, risk limit checks, reconciliation runs)
is usually specified in prose, tests and tickets. The code drifts from that intent, and
tests only sample behaviour. Writing Lean models by hand is too costly for product
teams.

## Idea

Keep one small, language-neutral spec as the source of truth. Generate a Lean model
from it, prove its invariants in Lean, compile the proven model to a native library, and
have the Java, TypeScript and C# services call that library for the modelled logic.

1. **Spec** — states, events, guarded transitions and invariants, in YAML.
2. **Lean model** — generated from the spec. It defines the step function and the
   invariants as theorems.
3. **Proofs** — Lean checks every invariant for all reachable states, not up to a bounded
   depth. Obligations the generator cannot discharge are reported with the goal.
4. **Compiled library** — Lean compiles the model to C. The C-callable functions take and
   return flat scalar structs, so every language can bind to them without Lean runtime
   objects in its code.
5. **Language bindings** — thin wrappers in Java, TypeScript and C# over that C ABI.
   Services call the wrapper where they previously had their own transition code.
6. **Gate** — CI runs the proof build, the binding tests and the shared trace replay.

## What is guaranteed, and what is not

Proven in Lean, for all states:
- the invariants in the spec hold in every reachable state;
- the step function is deterministic;
- every value a state can hold stays within its declared bounds. The validator requires those bounds
  to fit in 64 bits, so stored values never overflow the C representation. Intermediate arithmetic in
  the model is exact (unbounded `Int`), and a result outside the bounds is a spec error, not a wrap.

Tested, not proven:
- the bindings marshal values correctly across the C boundary;
- the compiled library is the one the spec describes (the generator and the shared traces
  guard this);
- the spec states the business intent. Domain owners review spec changes. Proofs cannot
  check that.

## Languages

> **Status.** Java is implemented. TypeScript and C# bindings are not implemented in this repository; the
> Node, Python and Go adapters use the JSON-lines protocol. See [07-roadmap.md](07-roadmap.md).

| Order | Language   | Binding technology                 | Packaging          |
|-------|------------|------------------------------------|--------------------|
| 1     | Java       | Foreign Function & Memory API (JDK 22+), JNI for 17/21 | Maven plugin |
| 2     | TypeScript | Node-API native addon              | npm package        |
| 3     | C#         | P/Invoke                           | NuGet package      |

Binding details: [03-adapter-contract.md](03-adapter-contract.md). Lean side:
[08-lean-backend.md](08-lean-backend.md).

## Documents

- [01 — Spec format](01-spec-format.md)
- [02 — Core architecture](02-core-architecture.md)
- [03 — Adapter (binding) contract](03-adapter-contract.md)
- [04 — Java adapter](04-adapter-java.md)
- [05 — TypeScript adapter](05-adapter-typescript.md)
- [06 — C# adapter](06-adapter-csharp.md)
- [07 — Roadmap](07-roadmap.md)
- [08 — Lean backend](08-lean-backend.md)
