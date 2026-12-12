# 10 — Functional testing with Lean as the oracle (`gatekeeper test`)

Status: **implemented.** Extends the frozen contract in [09-generic-gate.md](09-generic-gate.md) with one
command, one generated Lean executable and one language-neutral protocol. Nothing in 09 changes meaning.

## Idea

A functional test needs three things: inputs, the expected outputs, and the system that is judged. Gatekeeper
already has the spec and a Lean model whose invariants are proved. `gatekeeper test` makes that proved model
the **test oracle**: every expected result in every test comes from the Lean `step` function that
`Proofs.lean` is about. The system under test (SUT) is the team's own code in any language. Gatekeeper
generates the inputs, asks Lean what must happen, drives the SUT, and reduces any failure to a minimal
counterexample.

```
spec.yaml ──ir──▶ IR ──lean──▶ Model.lean + Proofs.lean ──lake build──▶ proofs checked
                                   │
                                   └─ GatekeeperOracle.lean ──▶ gk_oracle (the proved step, as a process)
                                                                    │ expected results
test cases (witnesses, random walks, traces) ──▶ gatekeeper test ◀──┘
                                                     │ JSON lines
                                                     ▼
                                     SUT: your implementation (any language)
```

The run is only as trustworthy as the oracle, so the oracle is checked three ways:

1. **Proofs.** `gatekeeper test --lean <dir>` runs `lake build Gatekeeper gk_oracle`. The library target
   includes `Proofs.lean`, so a model whose proofs fail never answers a test (exit 3).
2. **Identity.** The oracle reports the IR `abiVersion` it was generated from. A different value from the
   spec being tested is exit 6. A stale oracle cannot judge code.
3. **Differential.** Every oracle answer is cross-checked against the reference interpreter
   (`src/interpreter.ts`), an independent implementation of the same semantics. Any disagreement aborts the
   run with exit 3 and both answers. A generator bug cannot silently become a wrong verdict.

## The oracle executable

`gatekeeper lean` now also writes `GatekeeperOracle.lean` and a `lakefile.toml` with a `gk_oracle`
executable. The proof target stays the default; the oracle is built on demand. The oracle imports the model
and calls `step`, `conflicts` and `boundsHold`. It contains no second implementation of the semantics.

Line protocol on stdin/stdout (integers: enum ordinal, bool 0/1, int value; the C ABI's encoding):

| request | answer |
|---|---|
| `abi` | `abi <abiVersion>` |
| `step <event> <slot_0..slot_n-1> <params...>` | `ok <applied 0\|1> <slot_0..slot_n-1>` or `err <code>` |

Error codes: `-1` invalid event index, `-2` input state out of bounds, `-3` result out of bounds (spec
error), `-4` equal-priority conflict (spec error), `-6` malformed request, `-7` wrong parameter count. A
parameter outside its declared domain is a rejected step (`ok 0 ...`), as in the C ABI.

The root module lives outside `Gatekeeper/`, so the native CMake build (which globs `Gatekeeper/**/*.c`)
never links the oracle's `main`.

## The SUT protocol

The SUT is any process started from a command line (`--sut "<command>"`, run through the shell). It reads
one JSON request per line on stdin and writes one JSON answer per line on stdout:

```
-> {"op":"reset","state":{"phase":"IDLE","count":"0","armed":false}}
<- {"ok":true}
-> {"op":"step","event":"Tick","params":{"by":"3"}}
<- {"applied":true,"state":{"phase":"RUNNING","count":"3","armed":true}}
```

- Values use the trace encoding: enum member names, ints as decimal strings, bools as JSON booleans.
  In answers, ints may also be JSON numbers.
- `reset` carries a full state. Generated cases start from the spec's initial state. Hand-written traces
  may start anywhere, so the SUT must be able to arrange any valid state (the "arrange" of a functional
  test).
- `state` in a step answer is the full state after the step, whether or not it applied.
- `{"error":"..."}` fails that step with the message. Invalid JSON, a missing field, a crash or a timeout
  (`--timeout`, default 10 s) fail the case. The SUT is then restarted for the next case.
- End of input ends the run; a SUT still alive after 1 s is stopped with its whole process tree.

For a service, the SUT is a thin harness: `reset` arranges the service's state (fixtures, a test
database, an in-memory instance), and `step` calls the real API and reads the state back. The harness maps
the service's vocabulary to the spec's.

Teams rarely write this loop: [11-adapters.md](11-adapters.md) generates typed adapters (Node, Python, Go), a
Java adapter over an existing `<Name>Model`, and a no-code HTTP adapter (`--http`).

`tools/reference_sut.mjs` answers from the reference interpreter for any spec. It is useful to self-test
a run, and it shows the protocol in about 40 lines. `examples/counter-sut/` has hand-written Node and
Python implementations of `spec/counter.yaml`.

## Test cases

A case is only inputs: a start state and a list of events with parameters. Expectations are always
derived from the oracle.

- **Witnesses**: for every transition, a shortest path from the initial state that fires it
  (`--no-witnesses` turns them off).
- **Random walks**: `--count` walks of `--length` steps from `--seed`. Parameters mix boundary and literal
  candidates with uniform draws, so rejected steps (guards false, parameters out of range) are tested too.
- **Traces**: every `.jsonl` file under `--traces` (trace format 1). A trace's written expectations are
  compared with the oracle first. If they contradict the proved model, the case is a **trace error**, not
  a SUT failure.

## Shrinking

A failing case is cut at the first divergence, then reduced: chunks of steps are removed (halving the chunk
size), then each parameter is simplified (ints toward 0 or the nearest bound, enums toward the first member,
bools to false). A candidate is kept when it still fails. Every candidate is re-judged by the oracle, so a
counterexample always records correct behaviour. `--shrink-budget` caps SUT runs per failure (default 500);
`--no-shrink` turns shrinking off.

`--save-counterexamples <dir>` writes the minimal counterexamples as trace lines. Commit them as
regression traces: they replay with `gatekeeper replay` and `report`, feed `gatekeeper test --traces`, and
drive the generated Java conformance test.

## CLI

```
gatekeeper test <spec.yaml> (--sut "<command>" | --http <config.yaml>)
    [--lean <dir>]                   Lake package with the generated model (default: lean)
    [--oracle <exe>]                 an already built gk_oracle instead of --lean
    [--oracle interpreter]           reference interpreter as oracle: local iteration only, reported as such
    [--traces <dir>] [--seed N] [--count N] [--length N] [--no-witnesses]
    [--min-coverage 0..1]            transition coverage required of the executed cases (default 1)
    [--no-shrink] [--shrink-budget N] [--max-failures N] [--timeout ms]
    [--junit out.xml] [--json out.json] [--save-counterexamples <dir>] [--verbose]
```

Exit codes (the 09 contract's codes): 0 pass, 3 the oracle could not be built or is not trustworthy (proof
failure, crash, differential disagreement), 4 usage, 5 the SUT diverges or a trace contradicts the model,
6 the oracle was built from a different spec, 8 transition coverage below `--min-coverage`.

`--max-failures` (default 5) stops running new cases after that many failures. Each failure is still shrunk.

## Code

| File | Role |
|---|---|
| `src/lean.ts` (`generateOracle`, `LAKEFILE`) | generates `GatekeeperOracle.lean` and the lakefile |
| `src/oracle.ts` | `LeanOracle` (the process client), `InterpreterOracle`, `buildOracle` |
| `src/sut.ts` | the SUT protocol and `ProcessSut` |
| `src/lineproc.ts` | line-oriented child processes, timeouts, process-tree cleanup |
| `src/functional.ts` | case generation, oracle derivation and cross-check, execution, shrinking, reports |
| `src/test/core-functional.test.ts` | unit tests; the Lean oracle test runs when `lean/` has a built oracle |
| `examples/counter-sut/` | hand-written SUTs (Node with seeded bugs, Python) |
| `tools/reference_sut.mjs` | interpreter-backed SUT for any spec |

## Limits and next steps

- Partial observation is supported: an `observe` list (`--observe`, `http.observe`) names the fields the SUT
  exposes. The oracle still judges and tracks the full state; only observed fields are compared, and reports
  name the rest. Reset-by-events (`--reset initial`, `http.reset.to`) reaches non-initial start states by a
  shortest event path (`reachability` in `src/traces.ts`), and reports unreachable ones as not run.
- Expected results are exact. Specs with nondeterminism (time, randomness) must make it an explicit event
  parameter, as 09 already requires.
- Coverage is transition coverage of the executed cases. Invariant and guard-branch (MC/DC-style) coverage
  are natural next measures; the cross-check already names the transition of every step.
- Shrinking is greedy. It is minimal with respect to single removals and single simplifications, not
  globally.
