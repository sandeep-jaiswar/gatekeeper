# Gatekeeper

**Gatekeeper tests your code against a model that has been proved correct.**

You describe how a piece of stateful logic must behave (a subscription, an order, an approval flow, a device)
in a short YAML spec. Gatekeeper proves, with the Lean theorem prover, that the spec keeps its own rules. It
then uses that proved model as the judge of your real code: it generates hundreds of test scenarios, asks the
model what must happen at every step, runs your code, and reports any difference as the shortest sequence of
steps that shows it.

```
spec.yaml ──▶ proved in Lean ──▶ the oracle ──judges──▶ your code (any language, or a REST service)
                                       ▲
                     generated scenarios: every transition, random walks, your own traces
```

## Start here

| I want to… | Read |
|---|---|
| understand what problem this solves | [[Why Gatekeeper|Why-Gatekeeper]] |
| decide whether it fits my system | [[When to Use It|When-to-Use-It]] |
| see how the pieces fit together | [[How It Works|How-It-Works]] |
| install it | [[Installation]] |
| try it in 15 minutes | [[Getting Started|Getting-Started]] |
| write a spec for my own logic | [[Writing Specs|Writing-Specs]] |
| connect my code (Java, Python, Node, Go, REST) | [[Connecting Your Code|Connecting-Your-Code]] |
| understand a failure | [[Reading Results|Reading-Results]] |
| run it on every pull request | [[CI Integration|CI-Integration]] |
| look up a command or flag | [[Command Reference|Command-Reference]] |
| know what stays stable across upgrades | [[Compatibility]] |
| fix a problem | [[FAQ and Troubleshooting|FAQ-and-Troubleshooting]] |

## In one minute

- **You write** a spec: the state (typed fields), the events (with parameters), the transitions (guard and
  effect), and the rules that must always hold (invariants).
- **Gatekeeper proves** that the start state satisfies every rule, that every transition preserves them, and
  that the spec is deterministic. If a proof fails, it tells you which transition breaks which rule.
- **Gatekeeper tests** your implementation against the proved model. It runs on every pull request, and every
  failure comes with a minimal counterexample that you can keep as a regression test.
- **You connect your code** with three small methods (`reset`, `apply`, `snapshot`) in a generated adapter,
  with no code at all for a REST service, or with nothing extra if you already use Gatekeeper's Java binding.

## What you get

- A **specification you can trust**: checked by a proof, not by review alone.
- **Tests you did not have to write**, including the edge cases nobody thought of.
- **Failures you can act on**: the 3-step story of the bug, not a 20-step random walk.
- **One spec for every implementation**: the Java service, the Python worker and the mobile client are
  judged by the same proved model.
