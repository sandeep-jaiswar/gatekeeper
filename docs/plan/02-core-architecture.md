# 02 — Core architecture

The core is a language-independent CLI, `spec-gate`. It owns the spec, the reference
model, and the traces. Adapters only translate and execute.

## Components

```
spec/*.yaml
   │
   ▼
[1] Parser + validator ──► errors (file:line, rule)
   │
   ▼
[2] IR (typed, normalised)
   │
   ├──► [3] Reference interpreter   (the oracle)
   │         │
   │         ▼
   │    [4] Bounded model checker  ──► invariant counterexamples (minimal trace)
   │
   └──► [5] Trace generator  ──► traces/*.json  (events + expected states)
              │
              ▼
        [6] Adapter runner  ──► language adapter executes traces against production code
              │
              ▼
        [7] Report  ──► mismatches (first divergent step, expected vs actual)
```

### 1. Parser and validator
Reads YAML, checks the rules in [01-spec-format.md](01-spec-format.md), and produces a
typed IR. Pure function, no I/O beyond reading the spec.

### 2. IR
A JSON-serialisable tree: types, state, events, transitions with compiled expression
trees, invariants, bounds. The IR is the only thing adapters see. It is versioned.

### 3. Reference interpreter
Applies an event to a state and returns either the next state or `Rejected`. It is the
single source of expected behaviour for the whole tool.

### 4. Bounded model checker
Breadth-first exploration of reachable states from the initial state up to `bounds.depth`,
deduplicating states. Checks every invariant in every reachable state. On failure it
returns the shortest event sequence that violates it.

### 5. Trace generator
Produces event sequences with the expected state after each step. Strategies:
- exhaustive prefixes up to a depth (small specs);
- seeded random walks biased toward guard boundaries (large specs);
- hand-written regression traces kept in `spec/traces/`.

Traces are language-neutral JSON, so every adapter replays the same files. Same seed,
same traces, on every machine.

### 6. Adapter runner
Invokes the adapter for the target language, passing the IR and the trace directory.
The core does not run language code itself.

### 7. Report
Human-readable output plus a machine-readable JSON report. A mismatch names the trace,
the step, the event, the expected state, and the actual state reported by the driver.

## Exit codes

| Code | Meaning                                  |
|------|------------------------------------------|
| 0    | Spec valid, invariants hold, all traces match |
| 1    | Spec invalid                             |
| 2    | Invariant violated (counterexample printed) |
| 3    | Production code diverges from the spec   |
| 4    | Adapter or configuration error           |

## CLI sketch

```
spec-gate validate  spec/order-lifecycle.yaml
spec-gate check     spec/order-lifecycle.yaml --depth 6        # model checking
spec-gate traces    spec/order-lifecycle.yaml --out .spec-gate/traces --seed 42
spec-gate verify    --spec spec/order-lifecycle.yaml \
                    --adapter java --project ./service-orders   # full gate
```

`verify` runs validate, check, traces, and the adapter in order, and stops at the first
failing stage.

## Implementation language for the core

Decision pending (see [07-roadmap.md](07-roadmap.md), open question O1). Leading option:
TypeScript on Node, because the interpreter and CLI are simple, the JSON trace format is
native, and the TypeScript adapter can share code with it. Rust is the alternative if
single-binary distribution matters more.

## Non-goals for the core

- No code generation of production code.
- No Lean output in phase 1. The IR is designed so a Lean backend can be added later.
- No network calls. The gate runs offline in CI.
