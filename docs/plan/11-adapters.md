# 11 — Adapters for `gatekeeper test`

Status: **implemented** (Node, Python, Java, HTTP verified locally and in CI; Go verified in CI only, since the
development machine had no Go toolchain). Builds on [10-functional-testing.md](10-functional-testing.md):
the protocol is unchanged, and teams stop writing it by hand.

A team connects its code to the Lean oracle in one of four ways, from least to most code:

| Situation | What the team writes | Gatekeeper provides |
|---|---|---|
| A REST service | a YAML mapping, no code | `gatekeeper test --http config.yaml` |
| Java, already has `<Name>Model` for the JUnit conformance test | nothing (optionally `reset`) | `<Name>TestAdapter`, generated with the binding |
| Node, Python or Go | three typed methods | `gatekeeper adapter --lang ...`: types, runtime, entry point, skeleton |
| Anything else | the JSON-lines loop | the protocol in doc 10; the runtimes below as reference |

## 1. Generated skeletons: `gatekeeper adapter`

```
gatekeeper adapter <spec.yaml> --lang node|python|go --out <dir> [--name <Pascal>]
```

Generated from the IR, like the Java binding. The team fills in three methods:

- `reset(state)` arranges a state before a test case.
- `apply(event) -> bool` runs one event and returns whether it applied.
- `snapshot() -> state` reads the state back.

| file | Node | Python | Go | regenerated? |
|---|---|---|---|---|
| types: enums, state, one type per event, codec schema, `initial` | `<spec>.types.mjs` | `<spec>_types.py` | `types.go` | yes |
| runtime library (vendored copy of `adapters/runtime/<lang>`) | `gatekeeper-adapter.mjs` | `gatekeeper_adapter.py` | `gkadapter/gkadapter.go` | yes |
| entry point that `--sut` runs | `<spec>.adapter.mjs` | `<spec>_adapter.py` | `main.go` | yes |
| the model: **your code** | `<spec>.model.mjs` | `<spec>_model.py` | `model.go` (+ `go.mod`) | **never** |

Regenerating after a spec change rewrites the generated files and leaves the model alone. The type checker or
the first test run then points at what the change broke. The command prints the `--sut` line to use.

Typed values per language:

| spec type | Node | Python | Go |
|---|---|---|---|
| int | `number`, or `bigint` when the declared range exceeds 2^53 | `int` | `int64` |
| bool | `boolean` | `bool` | `bool` |
| enum | member-name string; frozen object of members | `enum.Enum` subclass | `type E string` with constants `E<Member>` |
| state | plain object | frozen `@dataclass` | struct |
| event | `{ type: "<Event>", ...params }` | one frozen `@dataclass` per event | one struct per event, sealed by a marker method |

Names that are keywords in the target language get a trailing underscore in Python (`class_`, `None_`), and the
wire names stay the spec's. Go names are PascalCase. Any collision is an error that names both.

Examples: `examples/counter-adapters/{node,python,go}`, with filled-in models. CI regenerates them and fails on
drift (`src/test/core-adapters.test.ts`).

## 2. Runtime libraries

`adapters/runtime/node/gatekeeper-adapter.mjs`, `adapters/runtime/python/gatekeeper_adapter.py` and
`adapters/runtime/go/gkadapter` each implement the protocol once: the line loop, JSON parsing, value decoding
and encoding, and turning any exception or panic into an `{"error": ...}` answer at that step. They use no
dependencies beyond the standard library (Node 20, Python 3.9, Go 1.21). Each is usable without generated
code: the Node and Python codecs are driven by a schema object, which can be written by hand.

The generator vendors a copy into the output directory, so nothing has to be published or installed.
Publishing them as packages (npm, PyPI, a Go module) is a release decision, not a code change.

## 3. HTTP adapter: `gatekeeper test --http config.yaml`

For a REST service, a YAML file maps the spec onto the API. No code runs on the service's side beyond the
service itself, plus one test-only endpoint to arrange a state.

```yaml
http:
  baseUrl: ${env:COUNTER_URL:-http://127.0.0.1:8080}
  headers: { Authorization: "Bearer ${env:TOKEN}" }
  reset: { method: PUT, path: /test/state,
           body: { status: "{{state.phase}}", value: "{{state.count}}", armed: "{{state.armed}}" } }
  events:
    Start: { method: POST, path: /counter/start }
    Tick:  { method: POST, path: /counter/tick, body: { amount: "{{params.by}}" } }
  outcome: { applied: [200], rejected: [409, 422] }      # or appliedPath: $.applied
  state:
    request: { method: GET, path: /counter }            # omit to read the step's response body
    fields:
      phase: { path: $.status, map: { idle: IDLE, running: RUNNING, done: DONE } }
      count: $.value
      armed: $.armed
```

- **Templates.** `"{{state.f}}"` and `"{{params.p}}"` as a whole string become typed JSON: ints as numbers
  (decimal strings beyond 2^53), bools, and enums as the member name, or the service's word when the field has
  a `map`. Inside a longer string or a path they are substituted as text (URL-encoded in paths). `|string`
  forces a string.
- **Outcome.** By default 2xx means applied, and 409 or 422 means rejected. Any other status fails the step
  with the response text. It can be set per event (`events.X.outcome`), or read from a JSON boolean
  (`appliedPath`).
- **State.** Each field is a JSON path (`$.a.b[0]`, `$['k-1']`) with an optional `map` from the service's
  values to spec members.
- **Environment.** `${env:NAME}` and `${env:NAME:-default}` are expanded anywhere in the file; a missing
  variable with no default is a config error.
- Every event and every field must be mapped; unknown names are rejected. The config is checked before the
  run starts (exit 4).

Example: `examples/counter-http/server.mjs` is a REST counter with its own vocabulary, and
`gatekeeper-http.yaml` is its mapping. `--bug no-done` seeds a bug, which the run catches and shrinks like any
other.

## 4. The Java bridge

The Java generator now also emits:

- `<Name>TestAdapter`, which serves any `<Name>Model` over the protocol:
  ```
  gatekeeper test spec.yaml --sut "java -cp <classpath> com.acme.gate.CounterTestAdapter com.acme.CounterImpl"
  ```
  It needs the implementation's class name and a no-argument constructor, or call `CounterTestAdapter.serve(CounterImpl::new)`
  from your own main. Each test case gets a fresh model. The adapter checks that `apply()`'s result state
  equals `snapshot()`. `System.out` is redirected to stderr, so logging cannot corrupt the protocol.
- `<Name>Resettable` (optional): `void reset(<Name>State)`. Without it, a case must start from `initial()`,
  which every generated case does; a hand-written trace that starts elsewhere fails with a message saying to
  implement it. `<Name>Model` is unchanged, so existing implementations keep compiling.
- `GkWire`, a dependency-free JSON reader in the main sources (the same template as the test sources'
  `GkJson`).

A team that already implements `<Name>Model` for the JUnit conformance test therefore gets functional testing
against the Lean oracle with no code. `examples/java-counter/CounterImpl` also implements `CounterResettable`,
in four lines.

## Choices

- **Skeletons use `reset(state)`, not `initial()`.** Functional tests must arrange arbitrary states
  (hand-written traces, counterexample regression traces). Java keeps `initial()` for compatibility and adds
  reset as an opt-in interface.
- **`apply` returns only `applied`.** The resulting state always comes from `snapshot()`, so the state the
  oracle judges is the state the implementation reports, never a value the adapter computed.
- **Vendored runtimes.** Generated output works with no registry access. The cost is a copy per adapter
  directory, refreshed on every regeneration.

## Limits

- Go output is gofmt-clean and checked by `go vet` in CI, but was not compiled on the machine that wrote it.
- The HTTP adapter observes the full state. A service that cannot expose a field cannot be mapped yet (doc 10
  lists partial observation as a next step).
- Event parameters that are enums are sent as spec member names. The HTTP `map` applies to state fields.
  A per-parameter map is a small extension if a service needs it.
