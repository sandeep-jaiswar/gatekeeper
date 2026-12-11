# Why Gatekeeper

## The problem: stateful logic fails in sequences

Most expensive bugs in business logic are not in a single function. They are in a **sequence** of events:

- a payment fails, then succeeds, and the retry counter is never reset;
- an order is partially filled, cancelled, then filled again;
- a document is approved, edited, and keeps its approval;
- a device reconnects during a firmware update and ends up in a state nobody designed.

Each step looks correct on its own. The bug only exists on one particular path through the states.

## Why the usual tests miss these bugs

| Approach | What it checks | Why it misses sequence bugs |
|---|---|---|
| Unit tests | the cases the author thought of | the bug is on a path nobody thought of |
| Example-based integration tests | a few happy paths end to end | the number of paths grows exponentially with length |
| Code review | that the code looks right | reviewers check code against their memory of the rules, which differs from person to person |
| Property-based testing | random inputs against properties you write | you still have to write the expected behaviour, and the expectation code has bugs too |
| Formal verification of the code | that the code matches a proof | expensive, language-specific, and rarely possible for an existing codebase |

There are two root problems:

1. **Nobody has a precise, agreed definition of correct behaviour.** It lives in tickets, wikis and people's
   heads.
2. **Writing expected results by hand does not scale.** You cannot hand-write the expected state after every
   step of a thousand scenarios.

## What Gatekeeper does differently

### 1. The rules are written once, precisely

A Gatekeeper spec is a short YAML file. It reads like the business rules ("a payment can fail only while
the subscription is active or past due; the third failure cancels it"), but it is exact enough for a machine
to run. It becomes the single source of truth that product, engineering and QA all review.

### 2. The rules are proved, not assumed

Before any test runs, Gatekeeper translates the spec into the [Lean](https://lean-lang.org) theorem prover and
proves:

- the initial state satisfies every invariant and every bound;
- **every** transition, from **every** reachable state and with **every** parameter value, preserves the
  invariants. This is a proof over all states, not a sample;
- two transitions of equal priority can never both apply, so the behaviour is deterministic.

If the spec contradicts itself, you find out at design time, with the name of the transition and the rule it
breaks.

### 3. The proved model is the test oracle

This is the core idea. The **same Lean model** that was proved answers every "what should happen now?"
question during testing. You never write an expected result by hand, and the expected results cannot contain
a bug that the proof does not rule out.

Gatekeeper checks the oracle three ways before it judges your code. It rebuilds the proofs. It checks that the
oracle was built from this exact spec. It cross-checks every answer against an independent second
implementation of the semantics. If any check fails, the run stops instead of giving a verdict.

### 4. Your real code is tested, in any language

Gatekeeper does not ask you to rewrite anything in Lean. It drives your existing implementation (a Java class,
a Python service, a Go module, a REST API) through a small adapter, compares every step with the oracle, and
reports the first difference.

### 5. Failures are small and permanent

A failing 20-step scenario is automatically **shrunk** to the shortest scenario that still fails, often 3 or 4
steps. You can save it as a regression trace, so the bug can never come back unnoticed.

## What this buys you

- **Fewer escaped defects** in the parts of the system where defects are most expensive: money, orders,
  entitlements, workflow state.
- **Less test code to maintain.** The scenarios are generated from the spec, and when the spec changes, the
  tests change with it.
- **A shared language.** The spec is the reviewed contract between product and engineering, and
  between teams that implement the same logic.
- **Confidence in refactors and rewrites.** The old and the new implementation are judged by the same model.
- **Evidence for audits.** JUnit and JSON reports state what was proved, what was tested, and how much of the
  spec the tests covered.

## What Gatekeeper does not do

- It does not prove that **your code** is correct for every input. It proves that the **spec** is
  consistent, and it **tests** your code against the spec thoroughly. The guarantee on your code is
  as strong as the test campaign, which you control: more scenarios, longer walks, your own traces.
- It cannot tell you that the spec describes what the business wants. A wrong rule that is consistent will
  be proved and tested faithfully. Spec review by a domain owner remains essential.
- It is not a fit for every kind of code. See [[When to Use It|When-to-Use-It]].
