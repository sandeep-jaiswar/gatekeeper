# gatekeeper

**Free and open source (Apache-2.0) · version 1.0.0 · Linux, macOS, Windows**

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
[reading results](docs/wiki/Reading-Results.md) and [CI integration](docs/wiki/CI-Integration.md): a GitHub Action (`uses: sandeep-jaiswar/gatekeeper@main`), plus GitLab, Jenkins and Azure Pipelines files in [docs/ci](docs/ci).
The same pages are published to the [project wiki](https://github.com/sandeep-jaiswar/gatekeeper/wiki) by
`.github/workflows/wiki.yml` on every push to main; edit them here, not in the wiki editor.

Within 1.x, specs, adapters, build plugin settings and CI jobs keep working across upgrades; see
[Compatibility](docs/wiki/Compatibility.md) for what is covered and the deprecation policy.

## Install

```sh
# Linux and macOS
curl -sSfL https://raw.githubusercontent.com/sandeep-jaiswar/gatekeeper/main/scripts/install.sh | sh
```

```powershell
# Windows (PowerShell)
irm https://raw.githubusercontent.com/sandeep-jaiswar/gatekeeper/main/scripts/install.ps1 | iex
```

The script needs Node.js 20+ and git. It installs elan with the pinned Lean release and the `gatekeeper`
command, then runs `gatekeeper doctor`. Then:

```sh
gatekeeper init my-project      # a starter spec, and the commands that prove and test it
```

Pinning a release, internal mirrors, proxies and a manual install are covered in
[Installation](docs/wiki/Installation.md).

## Status

- **Core (spec format 1)**: validator, typed expressions, reference interpreter, bounded checker, trace
  format, IR, `report` (JUnit and JSON transition coverage), and requirement traceability (`id` and
  `requirements` on rules, `trace-matrix`; see the wiki page Traceability). `npm test` runs the unit and end-to-end tests.
- **Lean**: generic model and proofs generated from the IR. Obligations are discharged by `lake build`;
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
- **Not yet**: native (C library) bindings for Node, Python and Go. Their code is tested through generated
  `gatekeeper test` adapters (the JSON-lines protocol) rather than through the C library. The native C library
  is built and its trace replay run on Linux, macOS and Windows in CI.
- **Proof scope**: the generated proofs cover linear integer arithmetic only: `*` needs one constant operand,
  and `/` needs a positive constant divisor. An event whose proof would split more than 512 enum or bool
  combinations is also reported as `unsupported-shape`. Other shapes are reported at `lean` time.

## Working from a clone

For contributing, or to run the examples in this repository (see [CONTRIBUTING.md](CONTRIBUTING.md)):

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
  own Lean project and native output.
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
- `action.yml`, `scripts/ci/` — the composite GitHub Action and its helpers.
- `.github/workflows/ci.yml` — core, Lean, functional-testing, native and Java-sample jobs.

## Known limits

What a spec can express:

- Fields are bounded ints, bools and enums. There are no strings, decimals, lists, maps or nested
  objects; model the facts the rules use instead (a count, a total in cents, a flag). See
  [Writing Specs](docs/wiki/Writing-Specs.md#modelling-patterns).
- A spec is one sequential, deterministic state machine. Concurrency and races between machines are out
  of scope; time and randomness must come in as event parameters.
- Invariants are about the current state only. There are no temporal properties ("eventually",
  "never twice"); record the history you need in a field.

What the guarantees cover:

- The Lean proofs are about the **spec**: every reachable state keeps the invariants and bounds, and
  equal-priority transitions never overlap. Implementations are **tested** against the proved model,
  not proved. A pass means the code agreed with the model on every scenario that ran (one witness per
  transition, seeded random walks, and the team's traces), so the campaign size (`--count`, `--length`,
  traces) sets how strong it is.
- The bounded checker (`check`) is exhaustive only where the parameter domains are small. Otherwise it
  samples and says so; the Lean proof is the guarantee for all states.
- An invariant can hold in every reachable state and still fail its proof, if it does not imply itself
  after every step on its own. The fix is to state the supporting invariant; see
  [Writing Specs](docs/wiki/Writing-Specs.md#invariants-that-prove-the-inductive-step).

Tooling:

- The generated Lean projects pin `leanprover/lean4:v4.36.0` (`gatekeeper lean` writes `lean-toolchain`
  when a project has none). Proving needs elan; the first build downloads the toolchain.
- Adapters are generated for Node, Python and Go, and the Java binding has its own. Other languages
  implement the JSON-lines protocol by hand ([Test Protocol](docs/wiki/Test-Protocol.md)).
- CI runs the Maven plugin on the Java sample, and builds the Go adapter example. The Gradle plugin is
  not exercised by CI.

## License and support

Gatekeeper is free and open source under the [Apache License 2.0](LICENSE): use it, change it and ship it in
commercial products at no cost. There is no paid edition. If it helps your team, you can support its
maintenance through [GitHub Sponsors](https://github.com/sponsors/sandeep-jaiswar).

Contributions are welcome; see [CONTRIBUTING.md](CONTRIBUTING.md). Report security problems privately as
described in [SECURITY.md](SECURITY.md). Changes are listed in [CHANGELOG.md](CHANGELOG.md).
