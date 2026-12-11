# 01 — Spec format (IR)

> **Historical.** This is the pre-release draft format, never released. The released spec format 1, the
> IR and the trace format are defined in [09-generic-gate.md](09-generic-gate.md).

Specs are YAML files under `spec/`. One file describes one state machine. The format is
deliberately small so that every language adapter and the reference interpreter
implement the same semantics.

## Top-level shape

```yaml
spec: 1                     # format version
name: order-lifecycle
description: Lifecycle of a client order from submission to terminal state.

types:                      # closed enums and typed fields
  State: [DRAFT, NEW, ACCEPTED, PARTIALLY_FILLED, FILLED, CANCELLED, REJECTED]
  Qty:   { type: int, min: 0, max: 1000000000 }

state:                      # the machine's variables
  status: { type: State, initial: DRAFT }
  filledQty: { type: Qty, initial: 0 }
  orderQty: { type: Qty, initial: 0 }

events:                     # event parameters
  Submit: { qty: Qty }
  Accept: {}
  Fill:   { qty: Qty }
  Cancel: {}
  Reject: {}

transitions:                # guarded, deterministic rules
  - on: Submit
    from: DRAFT
    guard: qty > 0
    do: { orderQty: qty, status: NEW }
  - on: Accept
    from: NEW
    do: { status: ACCEPTED }
  - on: Fill
    from: [ACCEPTED, PARTIALLY_FILLED]
    guard: filledQty + qty <= orderQty
    do:
      filledQty: filledQty + qty
      status: "filledQty + qty == orderQty ? FILLED : PARTIALLY_FILLED"
  - on: Cancel
    from: [NEW, ACCEPTED, PARTIALLY_FILLED]
    do: { status: CANCELLED }
  - on: Reject
    from: NEW
    do: { status: REJECTED }

invariants:                 # must hold in every reachable state
  - name: filled-within-order
    expr: filledQty <= orderQty
  - name: filled-means-complete
    expr: "status != FILLED || filledQty == orderQty"

bounds:                     # defaults for model checking and trace generation
  depth: 6
  maxTraces: 10000
```

## Semantics

- **Expressions** use a small, total, side-effect-free grammar: literals, state and
  event variables, `+ - * /` on ints, comparisons, `&& || !`, `in [..]`, and the
  ternary `? :`. No loops, no function calls, no I/O. Integer division by zero makes the
  guard false.
- **Determinism**: for a given state and event, at most one transition may be enabled.
  The validator rejects specs where two transitions for the same event and `from` state
  can both be enabled, unless their guards are provably disjoint by the validator's
  simple checks. Otherwise it asks for a guard fix.
- **Step**: an event is applied only if exactly one transition matches (event, current
  status in `from`, guard true). If none matches, the event is *rejected* and the state
  does not change. Production code must match that outcome, so "no transition" is
  observable behaviour, not an error.
- **Assignment** in `do` is simultaneous: right-hand sides read the pre-state.
- **Initial state** must satisfy all invariants; the validator checks this.

## Validation rules (core)

1. Every name referenced in an expression is declared.
2. Every `from` and `do` target is a declared state variable or enum member.
3. Every event declared in `events` has at least one transition, or a comment-marked
   `ignored: true` declaration.
4. Invariants reference only state variables.
5. Enum members are unique within their type.
6. Deterministic transition check as described above.
7. Initial state satisfies all invariants.

Validation errors name the file, the line, and the rule that failed.

## Versioning

`spec:` is the format version. The core rejects unknown versions. Breaking changes to
the IR require a new version and a migration note in `docs/plan/`.
