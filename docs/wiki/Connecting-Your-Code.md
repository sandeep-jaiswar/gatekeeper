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

### Full-state observation

`snapshot` must report **every** field in the spec. If a field cannot be observed in your system, either
expose it in a test build, or remove it from the spec and express the rule through fields you can observe.

## Running

Every path ends in the same command:

```bash
gatekeeper test <spec.yaml> --lean <lean-dir> --sut "<command that starts your adapter>"
gatekeeper test <spec.yaml> --lean <lean-dir> --http <mapping.yaml>          # HTTP services
```

See [[Reading Results|Reading-Results]] for what comes back, and [[Command Reference|Command-Reference]] for
every flag.
