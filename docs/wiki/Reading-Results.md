# Reading Results

Every Gatekeeper command ends with an **exit code** that CI acts on, and a summary line that people read. This
page explains each outcome and what to do about it.

## Exit codes

| Code | Meaning | Who should act | Typical commands |
|---|---|---|---|
| **0** | everything passed | – | all |
| **1** | the spec is invalid (types, names, bounds, priority conflict) | spec author | `validate`, `check`, `ir`, `lean`, `adapter` |
| **2** | the bounded checker found an invariant violation | spec author | `check`, `verify` |
| **3** | a proof failed, or the Lean oracle could not be built or trusted | spec author / tooling | `lean`, `test` |
| **4** | usage error: a missing flag, file or tool, or an invalid HTTP mapping | whoever runs it | all |
| **5** | your code diverged from the model, or a trace contradicts the model | developer (or trace author) | `test`, `replay`, `report` |
| **6** | the oracle was built from a different version of the spec | tooling: regenerate | `test` |
| **7** | a required tool (Node.js, elan, Lean) is missing | whoever set up the machine | `doctor` |
| **8** | transition coverage is below `--min-coverage` | test author | `test`, `report` |

## A passing run

```text
oracle: Lean model gatekeeper/lean/.lake/build/bin/gk_oracle (abi 0x0d793330, proofs checked by lake build)
subscription: 106/106 cases pass against the Lean oracle; transition coverage 100.0% (6/6)
```

- **oracle line**: the expected results came from the proved Lean model, and `abi` identifies the spec version.
  If you see `oracle: reference interpreter (NOT the proved Lean model ...)`, the run used `--oracle
  interpreter`. That is fine for local iteration, but it is not a proved result.
- **cases**: witnesses, one per transition, plus random walks plus your trace files.
- **transition coverage**: how many of the spec's transitions the scenarios fired.

## Your code diverged (exit 5)

```text
FAIL random-42-0008: step 10 PaymentSucceeded(): failedPayments is 2, expected 0
  minimal counterexample (3 of 20 steps, 19 shrink runs):
    start {status: TRIAL, seats: 1, failedPayments: 0}
    0. StartPaying() -> applied=true {status: ACTIVE, seats: 1, failedPayments: 0}
    1. PaymentFailed() -> applied=true {status: PAST_DUE, seats: 1, failedPayments: 1}
    2. PaymentSucceeded() -> applied=true {status: ACTIVE, seats: 1, failedPayments: 0}  <-- diverges
    SUT gave applied=true {status: ACTIVE, seats: 1, failedPayments: 1}
    step 2 PaymentSucceeded(): failedPayments is 1, expected 0
```

How to read it:

1. **The first line** is where the original scenario failed: random walk `random-42-0008`, at step 10.
2. **The minimal counterexample** is the same bug reduced to the fewest steps. Each line shows the event and
   the state the **proved model** says must follow.
3. **`<-- diverges`** marks the step where your code differed.
4. **`SUT gave`** is what your code reported instead.
5. **The last line** names exactly what differs: here, `failedPayments`.

Kinds of divergence:

| Message | Meaning |
|---|---|
| `applied is true, expected false` | your code accepted an event the spec forbids in this state |
| `applied is false, expected true` | your code refused an event the spec allows |
| `<field> is X, expected Y` | the event applied, but your code computed a different state |
| `SUT reported an error: ...` | your adapter or code threw, or returned `{"error": ...}` |
| `SUT did not answer within N ms` | a hang or a slow call; see `--timeout` |
| `SUT exited (code 1); stderr: ...` | your program crashed; the end of its stderr is shown |
| `reset to {...}: ...` | your code could not arrange the start state |

What to do:

- **Reproduce it**: add `--save-counterexamples <dir>`. The counterexample is written as a trace file. Run
  `gatekeeper test ... --traces <dir> --count 0 --no-witnesses` to run only that scenario.
- **Fix the code**, or, if the spec is what is wrong, fix the spec, re-prove it and rerun.
- **Keep the trace** in your traces directory, so the scenario runs on every future build.

## Timings

Every run ends with the total time and the slowest scenarios:

```text
time: 4.21 s wall, 4 workers
slowest cases: random-42-0003 812 ms, witness-002-Tick 640 ms, random-42-0017 590 ms
```

A scenario that outlasts `--case-timeout` fails with `the case did not finish within N ms (--case-timeout)`.
The reports carry the same numbers, in milliseconds (JSON) or seconds (JUnit `time`):

- JSON `timing.wallMs`, `timing.jobs`, `timing.slowest`.
- JSON `timing.cases[]`: `ms` for the whole scenario, split into `oracleMs` (asking the model), `resetMs`,
  `stepsMs` (the SUT's steps) and `shrinkMs`.
- JSON `timing.events`: per event, the number of SUT steps and their `totalMs` and `maxMs`, to find the slow
  endpoint.
- JUnit `time` on every `<testcase>` and on the `<testsuite>`.

Everything in the JSON outside `timing`, and the JUnit file apart from `time`, is identical for any `--jobs`.

## A trace contradicts the model (exit 5, `TRACE ERROR`)

```text
TRACE ERROR incidents.jsonl:1 refund-after-close: step 6 Start(): the trace expects applied=true {...},
  the Lean model gives applied=false {...}
```

A hand-written trace states an expectation that the proved model disagrees with. Your code was **not**
blamed and was not run for this trace. Either the trace is wrong (fix the trace), or the spec does not say
what the trace author believes (discuss it with the domain owner, and change one of them).

## Coverage below the threshold (exit 8)

```text
coverage below the required 100.0%; uncovered: 4:ChangeSeats
```

Some transitions were never fired by the executed scenarios. The listed transitions are numbered in spec order,
starting at 0. Fixes: more or longer random walks (`--count`, `--length`); a trace that reaches the
transition; or, if the transition is unreachable, a spec review, because unreachable rules are usually a
mistake. Witnesses are generated up to the spec's `bounds.depth`, so raise it for transitions that are only
reachable after many steps.

## Spec problems (exit 1, 2, 3)

```text
$ gatekeeper check spec.yaml
invariant retries_only_when_past_due_or_cancelled violated after 3 steps
  StartPaying({})
  PaymentFailed({})
  PaymentSucceeded({})
```

The checker found a reachable state that breaks an invariant, with the shortest path to it. Fix the
transition, or fix the invariant if it was stated too strongly.

```text
$ gatekeeper lean spec.ir.json --out lean --native native
OBLIGATION FAILED preserves_Pay: event Pay: every applied transition keeps invariantHolds true
```

A proof failed. Run `check` first: if it finds a violation, fix that. If `check` passes, the invariants are
probably not strong enough to be proved one step at a time. Add the supporting invariant, as explained in
[Writing Specs](Writing-Specs#invariants-that-prove-the-inductive-step).

| Obligation | What failed |
|---|---|
| `initial` | the initial values break an invariant or a bound |
| `preserves_<Event>` | some transition of `<Event>` can break an invariant or a bound |
| `disjoint_<Event>` | two equal-priority transitions of `<Event>` can both be enabled |

## Oracle problems (exit 3 and 6)

| Message | Cause | Fix |
|---|---|---|
| `ABI mismatch: the Lean oracle was built from a different spec` | the spec changed after `gatekeeper lean` ran | rerun `gatekeeper ir` and `gatekeeper lean` |
| `lake build Gatekeeper gk_oracle failed (a proof or the oracle did not build)` | a proof fails, or the Lean project is incomplete | run `gatekeeper lean` to see which obligation fails |
| `oracle failure: oracle disagreement at ...` | the proved model and the reference interpreter disagree | this is a Gatekeeper bug: please report it with the spec |
| `lake not found on PATH` | elan is not installed | see [[Getting Started|Getting-Started]] |

## Report files

| Flag | Content | Use |
|---|---|---|
| `--junit out.xml` | one test case per scenario plus one for coverage; failures include the counterexample | CI test dashboards |
| `--json out.json` | totals, coverage, uncovered transitions, every failure with its counterexample | bots, custom reports, audits |
| `--save-counterexamples <dir>` | minimal counterexamples as trace files | regression tests |
