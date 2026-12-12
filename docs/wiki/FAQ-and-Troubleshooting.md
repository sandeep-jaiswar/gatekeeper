# FAQ and Troubleshooting

## Questions

**Is Gatekeeper free? Can we use it at work?**
Yes. Gatekeeper is open source under the Apache License 2.0: you can use it, change it and ship it inside
commercial products, at no cost. The license includes a patent grant. There is no paid edition. If your team
gets value from it, you can support the project through GitHub Sponsors.

**How do I install it?**
One script for Linux, macOS and Windows installs Lean and the `gatekeeper` command; `gatekeeper doctor`
checks the result. See [[Installation]].

**Which platforms are supported?**
Linux, macOS and Windows (x64), all three tested in CI on every change. On Windows everything works with Node
and the elan install; `gatekeeper build` (the native library) additionally needs CMake and Ninja there,
and uses the clang that ships with Lean, not Visual Studio. In CI on Windows runners use `shell: bash`
for POSIX scripts. See [[Installation]].

**Do I need to know Lean?**
No. You write YAML. Gatekeeper generates the Lean model and proofs and runs Lean for you. Lean only becomes
visible when a proof fails, and then Gatekeeper names the transition and the rule involved. See
[Writing Specs](Writing-Specs#invariants-that-prove-the-inductive-step).

**Does Gatekeeper prove my code correct?**
It proves the **spec** correct: consistent, deterministic, invariants always preserved. It **tests** your code
against that proved spec. A passing run means your code matched the model on every scenario that ran, which
are hundreds or thousands of them, chosen to cover every transition and to explore at random. It is not a proof
over every possible sequence. Raise `--count` and `--length`, add traces, and run nightly with changing seeds
to strengthen it.

**Why not just use property-based testing?**
Property-based testing needs you to write the expected behaviour as code, and that code can be wrong.
Gatekeeper's expected behaviour comes from a model that is proved consistent and is cross-checked against a
second implementation. You also get coverage of the spec's transitions, minimal counterexamples, and one spec
shared by every language.

**What about TLA+ or Alloy?**
They are excellent for designs, especially concurrent and distributed ones, but they do not test your code.
Gatekeeper's focus is the step from a checked model to the real implementation. If you need concurrency
modelling, use those tools for the design, and use Gatekeeper for the sequential state machines inside each
component.

**Our logic is bigger than one spec.**
Split it by lifecycle: one spec per entity (order, payment, shipment). Interactions become events: the order
spec has `PaymentConfirmed`, without modelling the payment's internals.

**The spec needs a string or a list.**
Model the facts the rules use instead: a length, a count, a flag, an enum for a small set of categories. See
[[Writing Specs|Writing-Specs]].

**How long does a run take?**
Proving a typical spec takes seconds once Lean is cached (the first download takes minutes). A test run with
an in-process adapter takes seconds for hundreds of scenarios. HTTP runs depend on your service's latency.

**Can I use it on legacy code?**
Yes. That is a common use. Write the spec as the code is *supposed* to behave, connect the legacy code, and
let Gatekeeper show where it differs. Each difference is either a bug or a rule nobody wrote down.

**Is my code or data sent anywhere?**
No. Everything runs locally or in your CI. The only download is the Lean toolchain from its official release
page, the first time.

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| anything to do with the installation | a missing or outdated tool | run `gatekeeper doctor`; it names the missing tool and how to install it. See [Installation](Installation#troubleshooting) |
| `lake not found on PATH` | elan is not installed, or not on PATH | install elan; restart the shell, or add `~/.elan/bin` to PATH |
| `error: no default toolchain configured` | an old Lean project without a `lean-toolchain` file | rerun `gatekeeper lean`, which writes it; or `elan default leanprover/lean4:v4.36.0` |
| `not valid YAML: Block collections are not allowed within flow collections` | an unquoted `? :` expression inside `{ ... }` | quote the expression |
| `[schema] transition 0 needs a when clause` | every transition needs `when` | add `when: true` for "always" |
| a YAML value beginning with `!` is rejected | `!` starts a YAML tag | quote it: `when: "!armed"` |
| a large int is rounded | YAML reads numbers beyond 2^53 as floats | quote it: `max: "9000000000000000000"` |
| `OBLIGATION FAILED preserves_X` but `check` passes | an invariant is true but not inductive | the message shows an unreachable state that breaks it; add the supporting invariant that excludes it ([Writing Specs](Writing-Specs#invariants-that-prove-the-inductive-step)) |
| `OBLIGATION FAILED preserves_X ... no counterexample exists` | the goal is true but the tactic (decide, simp, omega) cannot prove it, usually from `*` or `/` of two variables | simplify the arithmetic, or report it with the spec |
| I need the raw Lean error | it is hidden by default | `gatekeeper lean ... --verbose`, or read `<lean dir>/.lake/gatekeeper-lake-build.log` |
| the proofs are slow | one theorem dominates | `gatekeeper lean ... --profile` prints the time of each theorem |
| `ABI mismatch` | the spec changed since `gatekeeper lean` ran | rerun `gatekeeper ir` and `gatekeeper lean` |
| `SUT did not answer within 10000 ms` | the adapter is not flushing stdout, is waiting on something, or the service is slow | flush after each answer; check stderr; raise `--timeout` |
| `SUT exited (code 1); stderr: ... ModuleNotFoundError` | Python cannot import your code | set `PYTHONPATH` to your project root |
| `SUT reported an error: NotImplementedError: StartPaying` | the generated model still has the placeholders | implement `apply` for that event |
| `answer is not JSON: ...` | something other than the protocol was printed to stdout | log to stderr |
| every `apply` is reported as rejected | the adapter catches too broadly (e.g. `except Exception`) | catch only your business-rule exception type |
| `reset to {...}: ...` on traces | your `reset` cannot arrange that state | support arbitrary states (Java: implement `<Name>Resettable`; HTTP: a test-only state endpoint) |
| `connect ECONNREFUSED` (HTTP) | the service is not running at `baseUrl` | start it; check the `${env:...}` value |
| `unexpected HTTP 500` (HTTP) | the service crashed on this step | a real bug, or a missing route in the mapping |
| coverage below 100% | a transition was never fired | raise `bounds.depth` (witness depth), `--count` or `--length`; or check whether the transition is reachable at all |
| a failure does not reproduce | the scenario depends on state that leaked from earlier scenarios | make `reset` rebuild everything; avoid shared singletons and caches |

## Getting help

Open an issue on the Gatekeeper repository with the output of `gatekeeper doctor`, the spec (or a reduced
version), the command you ran, and the full output. Counterexample traces from `--save-counterexamples` are the most useful attachment.
