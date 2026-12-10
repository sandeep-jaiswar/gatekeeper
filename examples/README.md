# Examples

Each example is a self-contained spec with its own traces, and the Lean and native output generated from it.
None of them is part of the core. The core's neutral example is `spec/counter.yaml`.

| Example | What it shows | Status |
|---------|---------------|--------|
| `java-counter/` | A team's Java implementation checked by the generated JUnit conformance test, including a negative fixture | built and tested in CI |
| `order-lifecycle/` | A spec with bounded integer quantities, guards and invariants, with its own Lean project and native library | built and tested in CI |
| `person-lifecycle/` | A small spec with a terminal state | built and tested in CI |
| `legacy-v1/` | The v1 bindings and samples (TypeScript and C# bindings, Java order samples, a person service) | not built; ported in later phases |

To run an example's gate, follow the commands in the root README, replacing `spec/counter.yaml` with the
example's spec under `examples/<name>/spec/`.
