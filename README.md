# gatekeeper

Verification gate for stateful business logic (orders, risk limits, reconciliation).

Teams describe a state machine and its invariants once, in a language-neutral spec.
gatekeeper checks the spec itself, then differentially tests the production code in
Java, TypeScript and C# against a reference model derived from that spec. A drift
between code and spec fails the build.

Status: planning. See [docs/plan](docs/plan/00-overview.md).

## Planned layout

```
spec/            language-neutral specs (YAML)
core/            spec parser, validator, reference interpreter, model checker, trace generator
adapters/
  java/          Maven plugin + JUnit driver binding
  typescript/    npm package + Vitest driver binding
  csharp/        NuGet package + xUnit driver binding
docs/plan/       design documents and roadmap
examples/        worked examples
```

## Supported languages (in order)

1. Java
2. TypeScript
3. C#

Adding a language means implementing the adapter contract in
[docs/plan/03-adapter-contract.md](docs/plan/03-adapter-contract.md).
