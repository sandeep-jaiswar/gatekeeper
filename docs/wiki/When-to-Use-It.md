# When to Use It

Gatekeeper pays off where **state, rules and sequences** matter, and where a bug costs real money or trust.

## Strong fits

| Signal in your system | Examples |
|---|---|
| A lifecycle with named states | orders, subscriptions, claims, tickets, loans, shipments, user accounts |
| Rules that depend on history | retry limits, approval chains, "only after", "at most N times" |
| Counters and limits that must never be broken | balances, quotas, seat counts, fill quantities, stock levels |
| The same logic implemented more than once | backend and mobile client, old and new service, several regions |
| A rewrite or migration | judge the old and the new implementation against one model |
| Regulated or audited flows | payments, KYC, healthcare workflows, safety interlocks |
| Bugs that are "impossible to reproduce" | they are usually a rare sequence; Gatekeeper searches for it and shrinks it |

## Weak fits (use something else)

| Situation | Why | Better tool |
|---|---|---|
| Stateless transformations (formatting, parsing, mapping) | there is no sequence to get wrong | unit tests, property-based tests |
| Behaviour that depends on large or unbounded data (lists, strings, documents) | specs describe a fixed set of bounded fields | unit and integration tests around the data |
| Numerical or statistical correctness (pricing models, ML) | the rules are formulas, not states | domain-specific validation |
| Concurrency and distributed races | the model is one sequential state machine | model checkers like TLA+, Jepsen-style testing |
| UI layout and visual behaviour | not a state machine over typed fields | UI and visual tests |
| Logic that changes every week while the product is still being explored | specs are cheap, but not free | write the spec once the rules settle |

Many systems mix both kinds of logic. Apply Gatekeeper to the **stateful core**, such as the order lifecycle
inside the order service, and keep your usual tests for everything around it.

## What a spec can express today

| Can express | Cannot express (yet) |
|---|---|
| Fields of type bounded int, bool, enum | strings, decimals, lists, maps, nested objects |
| Events with typed parameters | events with collections as parameters |
| Guards and effects with `+ - * /`, comparisons, `&& \|\| !`, `?:`, `in [..]` | loops, quantifiers ("for all items") |
| Invariants over the current state | properties over time ("eventually", "never twice") |
| Priorities between transitions of one event | nondeterminism (time and randomness must be event parameters) |

Most lifecycles fit in these limits once you **abstract**. Model "the number of open items" rather than
the items themselves, or model "amount in cents within 0..10^9" rather than an arbitrary decimal. See
[[Writing Specs|Writing-Specs]].

## When in the lifecycle

| Phase | How to use Gatekeeper |
|---|---|
| **Design** | Write the spec with the domain owner. `gatekeeper check` and the Lean proof find contradictions before any code exists. |
| **Build** | Generate the adapter and run `gatekeeper test` locally while you implement. It tells you which rule you have not implemented yet. |
| **Pull requests** | Run `gatekeeper test` in CI. A change that breaks a rule fails the build with a minimal counterexample. |
| **Incident** | Write the incident as a trace and add it to the trace directory. It becomes a permanent regression test, and the oracle confirms what the right behaviour was. |
| **Rewrite or migration** | Point the same spec at the new implementation. When both pass, they behave the same on every tested path. |
| **Spec change** | Change the YAML, re-prove, regenerate. The tests follow the spec automatically. |

## Effort to expect

| Task | Typical effort |
|---|---|
| First spec for a lifecycle of 4–8 states | a few hours, mostly in agreeing the rules with the domain owner |
| Adapter for a REST service | a YAML mapping and one test-only "arrange state" endpoint |
| Adapter for Java code that already uses Gatekeeper's binding | none |
| Adapter for Python, Node or Go | three short methods in a generated file |
| CI job | one workflow step; the first Lean download takes a few minutes, then it is cached |
| Run time | seconds for hundreds of scenarios on a typical spec |

## A quick decision test

Answer these about the logic you have in mind:

1. Can you name its states?
2. Do the allowed actions depend on the current state?
3. Is there a number or condition that must never be violated?
4. Has a bug ever come from an unexpected order of events?
5. Would a bug here cost money, data, or customer trust?

Three or more "yes" answers mean Gatekeeper is likely worth it. Continue with
[[Getting Started|Getting-Started]].
