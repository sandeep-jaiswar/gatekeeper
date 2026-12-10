# gatekeeper

A conformance gate for stateful logic. Describe a state machine once, in a domain-neutral spec
(typed fields, enum states, events with typed parameters, guarded transitions, invariants). The gate:

1. **validates** the spec (types, names, determinism of transitions),
2. **proves** it in Lean: the initial state and every transition preserve the invariants and bounds,
   and transitions of equal priority are mutually exclusive,
3. **generates** a binding over the proved model (Java first) with a JUnit conformance test,
4. **replays** the team's trace set through their production implementation in CI, and reports
   which spec transitions the evidence covers.

No domain vocabulary is built in. The design and the frozen contract are in
[docs/plan/09-generic-gate.md](docs/plan/09-generic-gate.md).

## Status

- **Core (spec v2)**: validator, typed expressions, reference interpreter, bounded checker, trace
  format v2, IR v2, `report` (JUnit and JSON transition coverage). 75 unit tests.
- **Lean**: generic model and proofs generated from IR v2. Obligations are discharged by `lake build`;
  a failing obligation prints its goal and exits 3.
- **Native**: generic C ABI (`<prefix>_init`, `<prefix>_abi_version`, `<prefix>_step`) built as a shared
  library. The example specs' traces replay through it with `tools/native_replay.py`.
- **Java 21**: generator, JNI bridge, JUnit conformance test, Maven and Gradle plugins. Sample:
  `examples/java-counter` (its negative fixture must fail).
- **Not yet**: Windows and macOS native builds in CI, the TypeScript and C# bindings (next phases).
- **Legacy (v1, not built by CI)**: `src/adapters/*.ts`, `adapters/csharp`, `adapters/typescript`,
  `adapters/person-lifecycle`, `examples/java-orders`, `examples/java-orders-gradle`,
  `examples/person-service`. They target the v1 spec format and will be ported with their phases.

## Quick start

```
npm ci
npm test                                                     # core unit tests
node dist/cli.js verify spec/order-lifecycle.yaml            # validate + IR + bounded check
node dist/cli.js replay spec/order-lifecycle.yaml --traces spec/traces
node dist/cli.js report spec/order-lifecycle.yaml --traces spec/traces --min-coverage 1 \
  --junit build/order.junit.xml --json build/order.json
node dist/cli.js ir spec/order-lifecycle.yaml --out spec/order-lifecycle.ir.json
node dist/cli.js lean spec/order-lifecycle.ir.json --out lean --native native   # proofs run here
```

`report` exit codes: 0 pass, 5 a trace diverges from the model, 8 transition coverage below
`--min-coverage`. The other exit codes are in the contract.

## Repository layout

- `spec/` — example specs (v2), trace sets, the IR JSON the generators read, and `spec/invalid/`
  (fixtures that must be rejected). `spec/v1/` keeps the originals.
- `src/` — TypeScript core: spec loader and validator, expressions, interpreter, checker, traces,
  IR, report, and the Lean generator (`lean.ts`).
- `lean/` — Lean project. `Gatekeeper/<Spec>/` is generated, proofs included.
- `native/` — generated C header and shim per spec; `tests/` holds the C ABI test.
- `adapters/java/` — code generator, Maven plugin, Gradle plugin.
- `examples/java-counter/` — domain-neutral Java sample, with a negative fixture.
- `tools/native_replay.py` — replays a trace directory through a built shared library.
- `.github/workflows/ci.yml` — core, Lean, native and Java-sample jobs.

## Known limits

- The bounded checker is exhaustive only where the parameter domains are small. Otherwise it samples
  and says so; the Lean proof is the guarantee for all states.
- The example `order-lifecycle` traces cover every transition (the report gates on 100%). Coverage
  of a team's traces is that team's responsibility; the report measures it.
- The Java Maven plugin was verified with javac and the sample's own build script; the Maven path is
  exercised for the first time by CI.
