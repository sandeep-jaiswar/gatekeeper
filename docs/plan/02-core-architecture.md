# 02 — Core architecture

The core turns one spec into three artifacts: a Lean model with proofs, a compiled native
library, and trace files for the bindings. Language adapters only wrap the native library.

## Components

```
spec/*.yaml
   │
   ▼
[1] Parser + validator ──► errors (file:line, rule)
   │
   ▼
[2] IR (typed, normalised, bounds required on every int)
   │
   ├──► [3] Lean generator ──► lean/<spec>/Model.lean, Export.lean, Proofs.lean
   │         │
   │         ▼
   │    [4] Lean build (lake) ──► proof results; unsolved obligations with goal text
   │         │
   │         ▼
   │    [5] C build (CMake) ──► libgk_<spec>.{so,dylib,dll} + gk_<spec>.h
   │
   ├──► [6] Reference interpreter (test oracle for the generator, not production)
   │         │
   │         ▼
   │    [7] Trace generator ──► spec/traces/*.json (shared with all adapters)
   │
   ▼
[8] Adapter runner ──► each language binds the library and replays the traces
   │
   ▼
[9] Report ──► proof failures, binding failures, first divergent step
```

### 1. Parser and validator
Reads YAML and checks the rules in [01-spec-format.md](01-spec-format.md). Rejects any
`int` without bounds, since the overflow proof needs them.

### 2. IR
A typed, JSON-serialisable tree. The Lean generator, the interpreter and the trace
generator all read it, so they cannot disagree about the spec.

### 3. Lean generator
Writes `Model.lean` (types, `step`, `invariant`), `Export.lean` (scalar `@[export]`
functions) and `Proofs.lean` (an initial-state theorem, preservation theorems per event, and
disjointness theorems for equal-priority transitions). Details in [08-lean-backend.md](08-lean-backend.md).

### 4. Lean build
Runs `lake build`. Any unsolved obligation fails the build and names the transition and
the goal. The validator does not try to prove anything itself.

### 5. C build
Lean's C backend output is compiled with CMake into one shared library per spec per
platform, plus a C header. The header is the single ABI definition that every binding is
generated from.

### 6. Reference interpreter
A straightforward evaluator of the IR. It exists so the trace generator and the Lean
generator can be checked against an independent implementation. Production code never
calls it.

### 7. Trace generator
Produces event sequences with the expected state after each step, using seeded
exploration of the IR. Hand-written regression traces in `spec/traces/` are always
included. Traces are language-neutral JSON, so all bindings replay the same files.

### 8. Adapter runner
Invokes the binding generator and test harness for each target language. The core does
not run language code itself.

### 9. Report
Machine-readable JSON plus human-readable output. Proof failures carry the Lean goal.
Binding failures carry the trace, step, event, expected state and actual state.

## Exit codes

| Code | Meaning                                              |
|------|------------------------------------------------------|
| 0    | Spec valid, proofs check, library builds, traces match in all bindings |
| 1    | Spec invalid                                         |
| 2    | Proof obligation unsolved or failed (goal printed)   |
| 3    | Native library build failed                          |
| 4    | Binding or configuration error                       |
| 5    | Binding diverges from the reference traces           |

## CLI sketch

```
gatekeeper validate  spec/order-lifecycle.yaml
gatekeeper lean      spec/order-lifecycle.yaml --out lean/order-lifecycle   # generate model + proofs
gatekeeper build     --out build/order-lifecycle                             # lake + CMake, native library
gatekeeper traces    spec/order-lifecycle.yaml --out spec/traces --seed 42
gatekeeper verify    --spec spec/order-lifecycle.yaml --adapter java --project ./service-orders
```

`verify` runs every stage in order and stops at the first failure.

## Implementation language for the core

Still open (see O1 in [07-roadmap.md](07-roadmap.md)). The generators emit text, so any
language works. The leading option is TypeScript on Node: the interpreter and CLI are
simple, the trace format is JSON, and the TypeScript binding can share code with it.

## Non-goals for the core

- No proof search beyond the generated tactics. Hard obligations are reported, not
  guessed.
- No code generation for the business services themselves. Services call the library.
- No network calls. The gate runs offline in CI.
