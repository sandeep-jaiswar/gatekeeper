# Connecting Your Code

Gatekeeper judges your implementation, the **system under test (SUT)**, by driving it through an
**adapter**. Pick the path that matches your code. All four produce the same thing: a SUT that Gatekeeper can
reset, step and read.

| Your code | What you write | Page |
|---|---|---|
| A REST/HTTP service | a YAML mapping, no code | [[HTTP Adapter|Adapter-HTTP]] |
| Java, already implementing Gatekeeper's `<Name>Model` | nothing | [[Java Adapter|Adapter-Java]] |
| Python, Node.js or Go | three typed methods in a generated file | [[Python, Node and Go Adapters|Adapter-Python-Node-Go]] |
| Anything else (C#, Rust, a CLI, a device simulator…) | a small JSON-lines loop | [[The Test Protocol|Test-Protocol]] |

## What every adapter does

| Operation | Meaning | Typical implementation |
|---|---|---|
| **reset(state)** | arrange this state before a scenario | construct a fresh object; seed a test database; call a test-only endpoint |
| **apply(event)** | perform the event; report **applied** (it changed the state) or **rejected** (refused, state unchanged) | call your API; map "refused" errors (validation, conflict, illegal state) to *rejected* |
| **snapshot()** | report the current state in the spec's vocabulary | read the object or the database; translate names and units |

### Translating vocabularies

Your code rarely uses the spec's names. The adapter translates:

| Spec | Your code | Where to translate |
|---|---|---|
| `Status.PAST_DUE` | `"past_due"` | a two-way map in the adapter |
| `count` | `value` | snapshot builds the spec state from your fields |
| *rejected* | `SubscriptionError`, HTTP 409, `return false` | `apply` catches the refusal and returns `False` |
| `amount` in cents | `Decimal("12.34")` | convert in `apply` and `snapshot` |

Keep the adapter thin. It should translate, not decide. If the adapter contains business logic, you are
testing the adapter.

### Applied versus rejected

This distinction is half of what Gatekeeper checks. Your code must **refuse** exactly the events the spec
refuses, and leave the state untouched when it does. Common rejection signals:

- an exception type for business-rule violations (catch only that type; let real crashes surface);
- an HTTP status such as 409 Conflict or 422 Unprocessable Entity;
- a `false` or `Result.failure` return value.

A crash, a timeout or an unexpected exception is **not** a rejection. Gatekeeper reports it as a failure at
that step.

### Arranging arbitrary states

Generated scenarios always start from the spec's initial state. Hand-written traces and saved counterexamples
may start anywhere. Supporting `reset` to any state, through a constructor, fixtures or a test-only endpoint,
lets you replay incidents directly from the state where they happened.

### Observing the state

By default `snapshot` reports **every** field in the spec. If your system cannot expose some field, you do not
have to expose it in a test build or drop it from the spec. Tell Gatekeeper which fields you do expose:

```bash
gatekeeper test <spec.yaml> --sut "<command>" --observe phase,count
```

Only those fields are compared with the Lean model. The model still tracks the others, so later steps are
judged correctly; accepted/rejected answers are always compared. A rule that depends only on a hidden field is
checked indirectly, through the effects you can see. Counterexamples and reports list the fields that were not
observed, so nobody reads a pass as covering them. With a generated adapter, `snapshot` returns a placeholder
for a hidden field (its value is ignored).

### When you cannot arrange a state

If `reset` can only bring the system back to its initial state (a fresh instance, a "wipe" endpoint), say so:

```bash
gatekeeper test <spec.yaml> --sut "<command>" --reset initial
```

Generated scenarios start from the initial state anyway. For a hand-written trace that starts elsewhere,
Gatekeeper replays a shortest sequence of events from the initial state to reach it, then runs the trace. If
the start state is not reachable within the spec's bounds, the trace is reported as **not run** (and marked
skipped in JUnit), never dropped silently. Both options can be combined and are optional: existing adapters
and CI jobs are unchanged.

## Running

Every path ends in the same command:

```bash
gatekeeper test <spec.yaml> --lean <lean-dir> --sut "<command that starts your adapter>"
gatekeeper test <spec.yaml> --lean <lean-dir> --http <mapping.yaml>          # HTTP services
```

See [[Reading Results|Reading-Results]] for what comes back, and [[Command Reference|Command-Reference]] for
every flag.
