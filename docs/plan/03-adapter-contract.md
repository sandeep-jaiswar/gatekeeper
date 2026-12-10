# 03 — Adapter (binding) contract

Every language binding wraps the same generated C ABI. The core never changes when a
language is added.

## What a binding provides

1. **Generated C-ABI wrapper** — typed functions in the language that call the native
   library's `gk_<spec>_*` functions. Generated from `gk_<spec>.h`, never hand-written.
2. **Loader** — finds the native library for the current platform, calls the init
   function once, and checks the library version against the spec version.
3. **Service-facing API** — a typed object the service uses in place of its own
   transition logic, for example `OrderLifecycle.apply(state, event)`.
4. **Trace harness** — the language's test runner replays the shared trace files through
   the API and asserts each step.
5. **Packaging** — the build plug-in that bundles the native library and the wrapper
   (Maven plugin, npm package, NuGet package).

## The C ABI (generated, one per spec)

```c
typedef struct { uint8_t status; uint64_t filledQty; uint64_t orderQty; } gk_order_lifecycle_state;
typedef struct { uint8_t applied; gk_order_lifecycle_state next; } gk_order_lifecycle_result;

uint32_t gk_order_lifecycle_abi_version(void);  /* must equal GK_ORDER_LIFECYCLE_ABI_VERSION */
int      gk_order_lifecycle_init(void);         /* 0 = ok; safe from any thread, runs once */
gk_order_lifecycle_result gk_order_lifecycle_step(gk_order_lifecycle_state s, uint8_t event, uint64_t qty);
```

The generated header is the source of truth (`native/gk_order_lifecycle.h`). Field names
follow the spec's state names. `GK_ORDER_LIFECYCLE_ABI_VERSION` is a 32-bit hash of the
canonical IR (`gatekeeper ir`), so any change to the spec changes it.

- `status` and `event` are indices into the enums declared in the spec.
- The ABI version is checked at load time. A mismatch is a configuration error, not a
  silent misbehaviour.
- Bindings never see Lean objects, strings or allocated memory crossing the boundary.

## Language-side API shape

Each binding generates the same three things, in the language's idiom:

```
enum OrderStatus { Draft, New, Accepted, PartiallyFilled, Filled, Cancelled, Rejected }
enum OrderEvent  { Submit, Accept, Fill, Cancel, Reject }
record OrderState(OrderStatus Status, long FilledQty, long OrderQty)

OrderResult apply(OrderState s, OrderEvent e, long qty)   // Applied(next) | Rejected
```

Java uses records and sealed results, TypeScript uses discriminated unions, C# uses
records and a result type. The shape is the same in all three.

## Type mapping

The spec's types map to the ABI first, then to each language.

| Spec type | C ABI     | Java    | TypeScript                   | C#      |
|-----------|-----------|---------|------------------------------|---------|
| int       | `uint64_t` | `long`  | `bigint`                     | `long`  |
| bool      | `uint8_t` | `boolean` | `boolean`                  | `bool`  |
| enum      | `uint8_t` | `enum`  | string-literal union         | `enum`  |

TypeScript uses `bigint` for 64-bit integers, because `number` cannot represent the full
range safely. Service code that uses `number` converts explicitly at the boundary, and the
binding refuses values outside the spec's declared bounds.

Strings do not appear in the ABI. Specs that need string data keep it outside the state
machine, and that is a validator rule.

## Comparison rules for the trace harness

- A step passes when the binding's `Applied`/`Rejected` result equals `expect.result`
  **and** the returned state equals `expect.state` on every key the trace lists.
- A rejected event must return the previous state unchanged. The trace checks that too.
- A binding error (load failure, ABI mismatch, native crash) fails the run with exit
  code 4, not as a state divergence.

## Shared traces

A trace is a JSON object with a `steps` array. Each step has an `event`, its `params`, and
an `expect` block with the `result` and the expected `state`. Every binding replays the same
files from `spec/traces/`. Adapters do not generate their own traces.

## Conformance suite

Before a binding is released it must pass `adapters/conformance/`:

- the generated library and the binding pass every trace in `spec/traces/`;
- the binding rejects a library built from a different spec version;
- a binding called before init fails with a clear error, not a crash.

## Packaging the native library

Each binding ships the native library for its supported platforms. Build matrix: Linux
x64 and arm64, macOS arm64 and x64, Windows x64. Open question O2 in the roadmap covers
whether the libraries ship inside each package or are downloaded at build time.

## Adding a new language

1. Write the type mapping table for the language.
2. Generate the ABI wrapper and the service-facing API from the header.
3. Implement the loader and the trace harness.
4. Pass the conformance suite on every supported platform.
5. Document the binding as a numbered file in `docs/plan/`.
