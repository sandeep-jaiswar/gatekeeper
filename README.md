# gatekeeper

A conformance gate for stateful logic. Describe a state machine once, in a domain-neutral spec
(typed fields, enum states, events with typed parameters, guarded transitions, invariants). The gate:

1. **validates** the spec (types, names, determinism of transitions),
2. **proves** it in Lean: the initial state and every transition preserve the invariants and bounds,
   and transitions of equal priority are mutually exclusive,
3. **generates** a binding over the proved model (Java first) with a JUnit conformance test,
4. **replays** the team's trace set through their production implementation in CI, and reports
   which spec transitions the evidence covers,
5. **tests** any implementation, in any language, against the proved model: `gatekeeper test` generates
   test cases, takes every expected result from the Lean model (the oracle), drives the system under test
   over a JSON-lines protocol, and shrinks each failure to a minimal counterexample.

No domain vocabulary is built in. The design and the frozen contract are in
[docs/plan/09-generic-gate.md](docs/plan/09-generic-gate.md).

**New here? Read the user guide in [docs/wiki](docs/wiki/Home.md).** It covers why and when to use
Gatekeeper, a 15-minute [getting started](docs/wiki/Getting-Started.md) tutorial,
[writing specs](docs/wiki/Writing-Specs.md), [connecting your code](docs/wiki/Connecting-Your-Code.md),
[reading results](docs/wiki/Reading-Results.md) and [CI integration](docs/wiki/CI-Integration.md).
The same pages are published to the [project wiki](https://github.com/sandeep-jaiswar/gatekeeper/wiki) by
`.github/workflows/wiki.yml` on every push to main; edit them here, not in the wiki editor.

## Status

- **Core (spec v2)**: validator, typed expressions, reference interpreter, bounded checker, trace
  format v2, IR v2, `report` (JUnit and JSON transition coverage). 75 unit tests.
- **Lean**: generic model and proofs generated from IR v2. Obligations are discharged by `lake build`;
  a failing obligation prints its goal and exits 3.
- **Native**: generic C ABI (`<prefix>_init`, `<prefix>_abi_version`, `<prefix>_step`) built as a shared
  library. The example specs' traces replay through it with `tools/native_replay.py`.
- **Functional testing** (`gatekeeper test`): a generated Lean executable (`gk_oracle`) answers every
  expected result from the proved `step`; answers are cross-checked against the reference interpreter. Test
  cases are shortest witnesses, seeded random walks and trace files. Failures are shrunk and can be saved as
  regression traces. The SUT protocol is language-neutral; see
  [docs/plan/10-functional-testing.md](docs/plan/10-functional-testing.md) and `examples/counter-sut/`.
- **Adapters** ([docs/plan/11-adapters.md](docs/plan/11-adapters.md)): `gatekeeper adapter --lang node|python|go`
  generates typed state and event types, a vendored runtime that handles the protocol, and a skeleton with three
  methods to fill in (`reset`, `apply`, `snapshot`). `gatekeeper test --http config.yaml` tests a REST service from a
  YAML mapping with no code. The Java binding now includes `<Name>TestAdapter`, so an existing `<Name>Model`
  implementation runs under `gatekeeper test` as it is.
- **Java 21**: generator, JNI bridge, JUnit conformance test, Maven and Gradle plugins. Sample:
  `examples/java-counter` (its negative fixture must fail).
- **Not yet**: Windows and macOS native builds in CI, the TypeScript and C# bindings (next phases).
- **Legacy (v1, not built by CI)**: the domain bindings and samples moved to `examples/legacy-v1/`
  (order and person TypeScript and C# bindings, the Java order samples, the person service). They target the
  v1 spec format and will be ported with their phases. The generators in `src/adapters/` are the v1 code.

## Quick start

```
npm ci
npm test                                                     # core unit tests
node dist/cli.js validate spec/counter.yaml
node dist/cli.js check spec/counter.yaml                     # bounded check; exhaustive for this spec
node dist/cli.js replay spec/counter.yaml --traces examples/java-counter/traces
node dist/cli.js report spec/counter.yaml --traces examples/java-counter/traces --min-coverage 1 \
  --junit build/counter.junit.xml --json build/counter.json
node dist/cli.js ir spec/counter.yaml --out spec/counter.ir.json
node dist/cli.js lean spec/counter.ir.json --out lean --native native   # proofs run here
node dist/cli.js test spec/counter.yaml --sut "node examples/counter-sut/counter_sut.mjs"   # Lean is the oracle
node dist/cli.js test spec/counter.yaml --sut "node examples/counter-sut/counter_sut.mjs --bug no-done"  # exit 5
```

Connecting your own code (docs/plan/11-adapters.md):

```
node dist/cli.js adapter spec/counter.yaml --lang python --out my-adapter   # fill in my-adapter/counter_model.py
node dist/cli.js test spec/counter.yaml --sut "python my-adapter/counter_adapter.py"
node dist/cli.js test spec/counter.yaml --http examples/counter-http/gatekeeper-http.yaml   # REST, no code
```

`test` exit codes: 0 pass, 3 the Lean oracle failed to build or disagrees with the interpreter, 5 the system
under test diverges from the model (a minimal counterexample is printed), 6 the oracle is from a different
spec, 8 transition coverage below `--min-coverage`.

`report` exit codes: 0 pass, 5 a trace diverges from the model, 8 transition coverage below
`--min-coverage`. The other exit codes are in the contract.

## Repository layout

- `spec/` — the core's neutral example (`counter.yaml`, its IR), and `spec/invalid/` (fixtures that
  must be rejected).
- `examples/java-counter/` — the Java 21 sample with its trace set and a negative fixture.
- `examples/order-lifecycle/`, `examples/person-lifecycle/` — domain examples: spec, IR, traces, and their
  own Lean project and native output (`spec/v1/` keeps the v1 originals of order-lifecycle).
- `src/` — TypeScript core: spec loader and validator, expressions, interpreter, checker, traces, IR,
  report, the Lean generator (`lean.ts`), functional testing (`functional.ts`, `oracle.ts`, `sut.ts`), the adapter
  generator (`adaptergen.ts`) and the HTTP adapter (`httpsut.ts`).
- `examples/counter-sut/` — hand-written systems under test for `gatekeeper test` (Node with seeded bugs,
  Python).
- `tools/reference_sut.mjs` — a system under test for any spec, answered by the reference interpreter.
- `adapters/runtime/` — the adapter runtime libraries (Node, Python, Go) that generated adapters vendor.
- `examples/counter-adapters/` — generated Node, Python and Go adapters with filled-in models.
- `examples/counter-http/` — a REST counter service and the YAML mapping `gatekeeper test --http` reads.
- `lean/`, `native/` — the core's own Lean project (model, proofs, oracle executable) and C output, generated
  from `spec/counter.ir.json`.
- `adapters/java/` — code generator (binding, JUnit conformance test, `<Name>TestAdapter`), Maven plugin, Gradle plugin.
- `tools/native_replay.py` — replays a trace directory through a built shared library.
- `.github/workflows/ci.yml` — core, Lean, functional-testing, native and Java-sample jobs.

## Known limits

- The bounded checker is exhaustive only where the parameter domains are small. Otherwise it samples
  and says so; the Lean proof is the guarantee for all states.
- The example traces cover every transition of their spec (the report gates on 100%). Coverage of a
  team's own traces is that team's responsibility; the report measures it.
- The Java Maven plugin was verified with javac and the sample's own build script; the Maven path is
  exercised for the first time by CI.
