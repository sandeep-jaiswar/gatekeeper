# Command Reference

All commands take the spec file first. See [[Reading Results|Reading-Results]] for exit codes.

## The everyday commands

| Command | What it does |
|---|---|
| `gatekeeper init [dir]` | writes a starter spec (with the editor schema modeline) to `<dir>/gatekeeper/ticket.yaml` and prints the next commands; never overwrites a file |
| `gatekeeper doctor` | checks Node.js, elan and the pinned Lean release (required) and Python, Go, Java, Maven (optional); exit 7 when a required tool is missing |
| `gatekeeper --version` | prints the Gatekeeper version |
| `gatekeeper validate <spec.yaml> [--format text\|json\|github]` | parses and type-checks the spec; errors read `file:line:col: [rule] message`. `--format json` prints `{ok, diagnostics: [{file, line, column, rule, message, path}]}` on stdout; `--format github` prints `::error` annotations (also printed automatically when `GITHUB_ACTIONS=true`) |
| `gatekeeper check <spec.yaml> [--depth N] [--coverage] [--junit f] [--json f] [--lean dir]` | bounded search for invariant, bounds and priority violations; prints the shortest failing path. The reports list every invariant and transition with its id and requirements. `--coverage` also lists the coverage targets the bounded search cannot reach (dead guard branches, unreachable values) |
| `gatekeeper ir <spec.yaml> [--out <file.json>]` | writes the IR that the generators read |
| `gatekeeper lean <ir.json> [--out lean] [--native native] [--no-prove] [--verbose] [--profile] [--json out.json]` | writes the Lean model, proofs and oracle, then runs `lake build` to check the proofs |
| `gatekeeper adapter <spec.yaml> --lang node\|python\|go --out <dir> [--name <Pascal>]` | generates a typed adapter; your model file is written once and never overwritten |
| `gatekeeper test <spec.yaml> (--sut "<cmd>" \| --http <map.yaml>) [options]` | tests your implementation against the proved model |

## `gatekeeper test`

Exactly one of these chooses the system under test:

| Flag | Meaning |
|---|---|
| `--sut "<command>"` | a command that starts your adapter (JSON lines over stdin and stdout) |
| `--http <map.yaml>` | drive a running HTTP service through a YAML mapping |

The oracle:

| Flag | Default | Meaning |
|---|---|---|
| `--lean <dir>` | `lean` | the directory `gatekeeper lean` wrote; the proofs and the oracle are (re)built there |
| `--oracle <exe>` | | a prebuilt `gk_oracle` binary |
| `--oracle interpreter` | | the reference interpreter instead of the Lean model; fast and needs no Lean, but **not proved**, so use it for local iteration only |

Scenarios:

| Flag | Default | Meaning |
|---|---|---|
| `--traces <dir>` | none | also run every `.jsonl` trace file in the directory |
| `--count N` | 100 | number of random walks |
| `--length N` | 20 | steps per random walk |
| `--seed N` | 42 | random seed; the same seed gives the same walks |
| `--no-witnesses` | | skip the witnesses: one scenario per transition, plus short scenarios for guard branches, edges, rejections, invariant edges and boundary values that nothing else covers |

Failures and limits:

| Flag | Default | Meaning |
|---|---|---|
| `--max-failures N` | 5 | stop after this many failing scenarios |
| `--no-shrink` | | report failures without minimising them |
| `--shrink-budget N` | 500 | maximum re-runs spent shrinking one failure |
| `--timeout ms` | 10000 | per request to your adapter or service |
| `--case-timeout ms` | 0 (none) | total SUT time allowed for one scenario; a scenario that runs past it fails and its SUT is restarted, so a hung service fails the case, not the run |
| `--observe a,b` | all fields | the fields your system exposes; only they are compared (the model tracks the rest). For `--http` it overrides `observe` in the config |
| `--reset initial` | `any` | your reset can only restore the initial state; other start states are reached by replaying events. For `--http` it overrides `reset.to` |
| `--min-coverage 0..1` | 1 | required transition coverage; below it, exit 8 |
| `--min-coverage-<kind> 0..1` | 0 (reported, not gated) | required coverage for one more measure, `<kind>` being `guards`, `mcdc`, `rejections`, `invariants` or `values`; below it, exit 8 ([[what each measures|Reading-Results#coverage-measures]]) |

Speed:

| Flag | Default | Meaning |
|---|---|---|
| `--jobs N` | 1 | run N scenarios at the same time; `auto` uses the CPU count |

With `--sut`, each worker starts its own copy of your command (its worker number, 0 to N-1, is in the
environment variable `GATEKEEPER_WORKER`), so the copies must not share state such as a database file. The
oracle is one process shared by all workers. With `--http`, the service has to keep separate state per worker,
so `--jobs` is ignored (with a note) unless the config names one base URL per worker or uses `{{worker}}`; see
[HTTP Adapter](Adapter-HTTP#parallel-runs). Results do not depend on N: the scenarios, the seeds, the order of
the output, the `--max-failures` cut, the counterexamples and the reports (apart from the timing fields) are
the same for `--jobs 1` and `--jobs 8`.

Output:

| Flag | Meaning |
|---|---|
| `--junit <file.xml>` | JUnit report |
| `--json <file.json>` | machine-readable report |
| `--html <file.html>` | one self-contained HTML page: summary, per-case results, step-by-step counterexamples (expected against actual state) and transition coverage |
| `--save-counterexamples <dir>` | write minimal counterexamples as trace files |
| `--verbose` | print every scenario, not only failures |

## Trace and evidence commands

These work with recorded trace files and the reference semantics, without your code. Use them to curate a
trace suite, or to produce coverage evidence for the trace suite itself.

| Command | What it does |
|---|---|
| `gatekeeper traces <spec.yaml> --out <dir> [--seed N] [--count N] [--length N]` | writes generated traces (witnesses and random walks, defaults 50 × 12 steps) with their expected results |
| `gatekeeper replay <spec.yaml> --traces <dir>` | checks that every trace file agrees with the spec |
| `gatekeeper report <spec.yaml> --traces <dir> [--min-coverage 0..1] [--min-coverage-<kind> 0..1] [--junit f] [--json f] [--html f]` | replays traces and reports their transition coverage and the other [[coverage measures|Reading-Results#coverage-measures]], for CI evidence |
| `gatekeeper trace-matrix <spec.yaml> [--traces <dir>] [--results <test.json>] [--lean <dir> [--build]] [--no-check] [--format md\|csv\|json] [--out f] [--strict]` | requirements traceability matrix: requirement, rule, proof status, model check, passing tests; see [[Traceability]]. `--strict` exits 8 unless every requirement is proved and tested |
| `gatekeeper verify <spec.yaml> [--depth N]` | `validate`, `ir` and `check` in one step |

## Native embedding (advanced)

| Command | What it does |
|---|---|
| `gatekeeper build <spec.yaml> [--out <dir>] [--java <gatekeeper.yaml> --codegen-cp <classpath>] [--cmake-arg <arg>]... [--check]` | one step from spec to IR, proved Lean model, native library and, with `--java`, the Java binding; writes `gatekeeper-manifest.json` with the spec digest and every artifact digest (default directory `build/gatekeeper/<spec name>`). Unchanged inputs do nothing. `--check` writes nothing and exits 5 when anything is stale. The classpath may come from `GATEKEEPER_CODEGEN_CP` |
| `gatekeeper build [--lean lean] [--native native] [--out build/native] [--target <name>] [--cmake-arg <arg>]...` | builds the proved model as a native library with a C ABI, for embedding the model itself in an application (needs CMake and a C toolchain) |

This is separate from testing: `gatekeeper test` never needs it.

## Trace files

Trace files are JSON Lines, one scenario per line (trace format 1). Ints are strings:

```json
{"trace":"payment-retry-reset","format":1,
 "init":{"status":"TRIAL","seats":"1","failedPayments":"0"},
 "steps":[
   {"event":"StartPaying","params":{},"expect":{"applied":true,"state":{"status":"ACTIVE","seats":"1","failedPayments":"0"}}},
   {"event":"PaymentFailed","params":{},"expect":{"applied":true,"state":{"status":"PAST_DUE","seats":"1","failedPayments":"1"}}},
   {"event":"PaymentSucceeded","params":{},"expect":{"applied":true,"state":{"status":"ACTIVE","seats":"1","failedPayments":"0"}}}
 ]}
```

(shown wrapped; in the file each scenario is a single line)

- `init` is the start state. Your adapter's `reset` must support it if it is not the initial state.
- `expect` is what the trace author believes must happen. `gatekeeper test` checks it against the proved
  model first. A disagreement is a `TRACE ERROR`, and your code is not blamed.
- `--save-counterexamples` writes this format, so saved failures can go straight into your traces directory.
