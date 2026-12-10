# gatekeeper

Verification gate for stateful business logic (orders, risk limits, reconciliation).

Teams describe a state machine and its invariants once, in a language-neutral spec.
gatekeeper checks the spec itself, then differentially tests the production code in
Java, TypeScript and C# against a reference model derived from that spec. A drift
between code and spec fails the build.

Status:

- Done: spec validator, reference interpreter, bounded model checker, trace generator,
  Lean model and proofs, C ABI (Linux), IR for binding generators, C# and TypeScript
  binding generators.
- Done for Java 21 on Linux x64 and Windows x64: Maven plugin generating a JNI binding, sample project with
  the native library bundled in the jar, conformance suite (reference passes, planted defect fails).
- Done: a Gradle plugin (`adapters/java/gatekeeper-gradle-plugin`) sharing the generator with the Maven plugin, with a sample in `examples/java-orders-gradle`.
- Not done: macOS native libraries (built in CI, not yet verified), the JDK 22+ FFM backend. Nothing is published; the generator and plugins are installed locally.
  The Java check runs in CI on Linux only; Windows was built and tested locally (MSVC, JDK 21).

See [docs/plan](docs/plan/00-overview.md) for the design.

## Quick start

```
npm ci
npm test                                      # unit tests
node dist/cli.js validate spec/order-lifecycle.yaml
node dist/cli.js check spec/order-lifecycle.yaml   # bounded invariant check
node dist/cli.js replay spec/order-lifecycle.yaml --traces spec/traces
node dist/cli.js lean spec/order-lifecycle.yaml    # regenerate lean/ and native/
cd lean && lake build                         # needs the Lean toolchain (elan)
```

## Repository layout

- `spec/` — specs and hand-written regression traces
- `src/` — TypeScript core: validator, interpreter, checker, trace generator, Lean generator
- `lean/` — Lean project; `Gatekeeper/<Spec>/` is generated, proofs included
- `native/` — generated C header and shim for the compiled Lean library
- `.github/workflows/ci.yml` — core tests, drift check, and Lean build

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
