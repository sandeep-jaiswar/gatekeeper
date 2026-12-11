# How It Works

## The pipeline

```
  1. spec.yaml            you write it: states, events, transitions, invariants
        │ gatekeeper validate / check
        ▼
  2. IR (JSON)            a canonical, language-neutral form, with a version fingerprint (abiVersion)
        │ gatekeeper lean
        ▼
  3. Lean model + proofs  generated; `lake build` proves every obligation or names the one that fails
        │
        ▼
  4. Lean oracle          the proved model, compiled into a small program that answers "what happens now?"
        │
        │   gatekeeper test
        ▼
  5. scenarios ──▶ oracle gives the expected result ──▶ your code gives the actual result ──▶ compare
                                                                                           │
  6. report: pass / minimal counterexample, transition coverage, JUnit XML, JSON    ◀──────┘
```

## The parts

### Spec

A YAML file with five sections. See [[Writing Specs|Writing-Specs]].

- **fields**: the state. Each field is a bounded int, a bool or an enum, with an initial value.
- **events**: what can happen, with typed parameters.
- **transitions**: for an event, a guard (`when`) and an effect (`set`). An event with no enabled transition is
  **rejected**, and the state does not change. Rejection is normal, expected behaviour that the tests check too.
- **invariants**: rules that must hold in every reachable state.
- **bounds**: limits for the quick bounded checker (`check`). They do not limit the proofs.

### Checker (`gatekeeper check`)

A fast explorer that walks the reachable states up to a depth and reports the **shortest** sequence that
breaks an invariant. It runs in milliseconds and catches most mistakes while you edit the spec. It is a
search, not a proof, and it says when it sampled parameter values rather than trying them all.

### Proofs (`gatekeeper lean`)

The spec becomes a Lean model plus theorems, which Lean checks:

| Obligation | Meaning |
|---|---|
| `initial` | the start state satisfies every invariant and bound |
| `preserves_<Event>` | from any state that satisfies the invariants, every applied transition of the event leads to a state that satisfies them too |
| `disjoint_<Event>` | transitions of equal priority for the event can never be enabled together, so the behaviour is deterministic |

Together these cover **all** reachable states: by induction, no sequence of events can ever break an
invariant. A failing obligation is reported by name, for example
`OBLIGATION FAILED preserves_PaymentSucceeded`.

### Oracle

`gatekeeper lean` also generates a small Lean program, the oracle. It answers step queries by calling the
**same** functions the proofs are about. It contains no second implementation that could drift from the
proved one.

Before a test run judges anything, the oracle is checked three ways:

1. **Proved.** The proofs are rebuilt together with the oracle. If a proof fails, nothing runs (exit 3).
2. **Current.** The oracle reports the fingerprint of the spec it was built from. A stale oracle is refused
   (exit 6).
3. **Cross-checked.** Every answer is compared with Gatekeeper's independent reference interpreter. A
   disagreement stops the run (exit 3). This should never happen; it guards the guard.

### Scenarios

`gatekeeper test` builds three kinds of scenario (test case):

| Kind | What it is | Why |
|---|---|---|
| **Witnesses** | for every transition, a shortest path from the start that fires it | guarantees every rule is exercised at least once |
| **Random walks** | seeded random sequences of events, with parameters that favour boundary values | finds the paths nobody thought of; the same seed gives the same walks |
| **Traces** | your own scenarios in `.jsonl` files: incidents, important flows, saved counterexamples | your knowledge of what matters |

A scenario holds only inputs: a start state and a list of events. The expected result of every step is always
taken from the oracle at run time.

### Your code: the system under test

Your code runs as a separate process, or is reached over HTTP, through an **adapter** that answers three
requests:

| Request | Your code does |
|---|---|
| `reset(state)` | arrange this state (usually the initial one) |
| `apply(event)` | run the event; say whether it applied or was rejected |
| `snapshot()` | report the current state |

You rarely write this protocol yourself. See [[Connecting Your Code|Connecting-Your-Code]].

### Comparison and shrinking

After every step, Gatekeeper compares **whether the event applied** and **every field of the state** with the
oracle. On the first difference, it shrinks the scenario. It removes steps, then simplifies parameters, and
re-asks the oracle each time, until it has the shortest scenario that still fails. That counterexample is
always a correct test, so you can save it and replay it forever.

### Coverage

The report shows the fraction of the spec's transitions that the executed scenarios exercised. CI can require
a minimum (`--min-coverage`, default 100%).

## Glossary

| Term | Meaning |
|---|---|
| **Spec** | the YAML description of the state machine |
| **IR** | the JSON form of the spec that every generator reads |
| **abiVersion** | a fingerprint of the IR; any change to behaviour or layout changes it |
| **Invariant** | a rule that must hold in every reachable state |
| **Obligation** | one theorem Lean must prove about the spec |
| **Oracle** | the proved Lean model, answering step queries during testing |
| **SUT** | system under test: your implementation |
| **Adapter** | the thin layer that lets Gatekeeper drive your SUT |
| **Applied / rejected** | whether an event changed the state (a transition fired) or was refused |
| **Trace** | a recorded scenario with its expected results (trace format v2, JSON Lines) |
| **Witness** | a shortest scenario that fires a given transition |
| **Counterexample** | the shortest scenario on which your code and the oracle differ |
| **Transition coverage** | the share of the spec's transitions the test scenarios fired |
