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
| **8** | transition coverage is below `--min-coverage`, or another measure is below its `--min-coverage-<kind>` | test author | `test`, `report` |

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

## Coverage measures

Besides transition coverage, `test` and `report` print and record five more measures. Each is a list of
**targets**, and a target counts when a scenario showed it **and your code agreed with the model on that step**
(`report` counts the steps of a trace that replay correctly).

```text
order-lifecycle: 6/6 traces match, transition coverage 100.0% (5/5)
guards coverage 70.6% (24/34); uncovered: 0:Submit "status == DRAFT" false; 1:Accept guard false; ...
values coverage 81.8% (9/11); uncovered: filledQty = 1000000000 (max); orderQty = 1000000000 (max)
```

| Measure | Targets |
|---|---|
| `guards` | each transition's `when` seen true and false (`1:Accept guard false`); when it has two or more conditions joined by `&&`, `\|\|`, `!`, each condition seen true and false; each integer comparison seen **at its edge**, on both sides, while it decides the guard. For `count + by < 10` that is `== 9` (just true) and `== 10` (just false), which catches `<` written as `<=` |
| `mcdc` | for guards with two or more conditions, each condition seen **deciding the guard on its own**, once toward true and once toward false: flipping only that condition would have flipped the guard (a simplified MC/DC) |
| `rejections` | each event seen rejected because no transition was enabled, so your code is shown to refuse it |
| `invariants` | for invariants with two or more conditions, each condition seen **holding the invariant up on its own** (for `status != FILLED \|\| filledQty == orderQty`, a FILLED order is the case where the right side carries it); each integer comparison seen at its edge on the side that keeps it true (`a <= b`: `a == b`) |
| `values` | each field: every enum member, both bool values, an int's min and max |

Targets that the bounded search cannot reach from the initial state (same `bounds` and parameter sampling as
`check`) are listed as `unreachable within bounds` and **not counted**, so the percentage means "of what can be
shown, how much was". An unexpected unreachable target is worth a look: it can be a dead branch or a state
the spec never allows. `gatekeeper check <spec.yaml> --coverage` lists them without running tests.

By default `test` generates extra short witness scenarios for every reachable target the random walks and your
traces leave open, so a default run reaches 100% of the reachable targets. They are skipped with `--no-witnesses`.

Gating: `--min-coverage` keeps meaning **transition** coverage (default 1). The other measures are reported
but gate nothing until you ask: `--min-coverage-guards 1`, `--min-coverage-mcdc`, `--min-coverage-rejections`,
`--min-coverage-invariants`, `--min-coverage-values`. Below its minimum, a measure gives exit 8.

The JSON report has the same data under `coverageMeasures.<kind>` (`total`, `covered`, `coverage`, `min`, `ok`,
`uncovered`, `unreachable`), and the JUnit report one testcase per measure named `<kind>-coverage`, with the
uncovered targets in its `system-out`. Existing keys and the `transition-coverage` testcase are unchanged.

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

The same exit code is used when another measure is below its `--min-coverage-<kind>`; the line names the
measure and the uncovered targets are printed above it.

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

A proof failed. Gatekeeper then searches the model for the reason and explains it in spec terms, with
the Lean error kept out of the way. There are two cases.

**The spec is wrong.** An invariant is broken from a reachable state:

```text
OBLIGATION FAILED preserves_Add: event Add: every applied transition keeps invariantHolds true
  invariant total_at_most_5 (total <= 5) is broken by transitions[0] (on Add, when open && total + n <= 10, set total: total + n) in a reachable state:
    trace     Add(n: 3)
    state     { total: 3, open: true }
    event     Add(n: 3)
    becomes   { total: 6, open: true }, which breaks total_at_most_5
  the spec is wrong here: fix the transition, or the invariant if it is stated too strongly. ...
```

`transitions[0]` is the position in your `transitions:` list. Fix the transition, or the invariant if it was
stated too strongly.

**The invariant is true but not inductive.** It holds in every reachable state, yet the proof only assumes the
invariants, so it also considers states the machine can never reach:

```text
OBLIGATION FAILED preserves_Step: event Step: every applied transition keeps invariantHolds true
  invariant small (b <= 5) is not preserved by transitions[0] (on Step, when a < 5, set a: a + 1, b: b + 1).
  it holds in every reachable state checked (6 states reachable within depth 8), but it is not inductive: ...
    state     { a: 0, b: 5 }
    event     Step()
    becomes   { a: 1, b: 6 }, which breaks small
  the state above is probably unreachable. Add a supporting invariant that rules it out ...
```

The state shown is the hint: add an invariant that excludes it (here `a == b`), as explained in
[Writing Specs](Writing-Specs#invariants-that-prove-the-inductive-step). If neither search finds anything,
Gatekeeper says so: with an exhaustive search that means the goal is true and the generated tactic could not
prove it (usually multiplication or division of two variables).

The raw Lean output is saved to `<lean dir>/.lake/gatekeeper-lake-build.log`; add `--verbose` to print it.
Exit code 3 is unchanged.

**Proof time.** Every `gatekeeper lean` run ends with the time `lake build` took, in total and per module
(`proof time: 3.4s total (lake build); Model 1.6s, Export 1.5s, Proofs 1.6s`). `--profile` adds the time of
every theorem, slowest first, at the cost of one more pass over the proofs. `--json <file>` writes the result,
the diagnoses and the timings (`timing.totalMs`, `timing.modules`, `timing.theorems`, `failed[]`) for CI.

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
| `--html out.html` | one self-contained page (inline CSS, no scripts): summary, every case, counterexamples step by step with the differing state outlined, per-transition coverage | people: open it from the CI artifacts |
| `--save-counterexamples <dir>` | minimal counterexamples as trace files | regression tests |

When the spec carries ids and requirements ([[Traceability]]), the JSON and JUnit reports of `check`, `report`
and `test` also list them: the JSON has a `traceability` section with, for each transition and invariant, its
`id`, `requirements`, and how many passing cases and steps exercised it; each JUnit test case has `transition`,
`invariant` and `requirement` properties. `gatekeeper trace-matrix` joins them with the proof status.
