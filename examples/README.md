# Examples

Each example is a self-contained spec with its own traces, and the Lean and native output generated from it.
None of them is part of the core. The core's neutral example is `spec/counter.yaml`.

| Example | What it shows | Status |
|---------|---------------|--------|
| `java-counter/` | A team's Java implementation checked by the generated JUnit conformance test, including a negative fixture. `native-bundle-check.sh` also runs the Lean-proven model from a jar with bundled natives (cold, warm and damaged-cache starts) | built and tested in CI |
| `order-lifecycle/` | A spec with bounded integer quantities, guards and invariants, with its own Lean project and native library | built and tested in CI |
| `person-lifecycle/` | A small spec with a terminal state | built and tested in CI |

To run an example's gate, follow the commands in the root README, replacing `spec/counter.yaml` with the
example's spec under `examples/<name>/spec/`.
