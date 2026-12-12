# 08 — Lean backend

Lean is the verification backend for all three languages. This document covers what the
generator emits, what Lean proves, and how the compiled library is produced.

## Why Lean sits in the middle

Lean does not read Java, TypeScript or C# source. The Rust tools in the Lean use cases
(Aeneas, Hax) extract only from Rust. So the spec is the input, and the bindings connect
the proven model to each service. This is the same split AWS uses for Cedar: a Lean model
next to the production code, with proofs about the model and tests tying it to the code.
Here the tie is stronger, because the services call the compiled model.

## Generated Lean model

For `order-lifecycle`, the generator writes `lean/OrderLifecycle/Model.lean`:

```lean
inductive Status where
  | draft | new | accepted | partiallyFilled | filled | cancelled | rejected
  deriving DecidableEq, Repr

inductive Event where
  | submit (qty : Int) | accept | fill (qty : Int) | cancel | reject

structure State where
  status    : Status
  filledQty : Int
  orderQty  : Int

inductive Result where
  | applied (s : State) | rejected

def step (s : State) : Event → Result
  | .submit q =>
      if s.status = .draft ∧ q > 0 then .applied { s with orderQty := q, status := .new }
      else .rejected
  | .accept =>
      if s.status = .new then .applied { s with status := .accepted } else .rejected
  | .fill q =>
      if (s.status = .accepted ∨ s.status = .partiallyFilled) ∧ s.filledQty + q ≤ s.orderQty then
        let f := s.filledQty + q
        .applied { s with filledQty := f,
                          status := if f = s.orderQty then .filled else .partiallyFilled }
      else .rejected
  | .cancel =>
      if s.status ∈ [.new, .accepted, .partiallyFilled] then .applied { s with status := .cancelled }
      else .rejected
  | .reject =>
      if s.status = .new then .applied { s with status := .rejected } else .rejected

def invariant (s : State) : Prop :=
  s.filledQty ≤ s.orderQty ∧ (s.status = .filled → s.filledQty = s.orderQty)
```

The generator writes the transition definitions mechanically from the spec's `transitions`
block, so a reviewer checks the spec and the generated model follows it.

## Proof obligations

For each invariant the generator emits:

1. **Initial state** — `invariant initState`.
2. **Preservation** — for every event `e` and state `s`, if `invariant s` and
   `step s e = .applied s'`, then `invariant s'`.
3. **Bounds (no overflow)** — preservation of the bounds is part of `invariantHolds`, so every
   applied transition leaves each field within its declared range. The validator requires those
   ranges to fit in 64 bits, so no stored value overflows the C ABI's 64-bit slots. There is no
   separate overflow theorem; the bounds obligation is the mechanism.
4. **Determinism** — follows from `step` being a function. The `disjoint_` obligations prove that
   no two equal-priority transitions of one event are enabled together, so `step` never has to
   choose between them.

Obligations 1–3 are proved by `omega`, `simp` and `decide` where they apply, and by a
generated induction proof for preservation. When automation fails, the build reports the
unsolved goal and the transition it came from. Those are the cases where a person writes
a proof hint.

## Compiled library

`lean/OrderLifecycle/Export.lean` exposes the model to C through `@[export]` functions
that take and return scalars only:

```lean
@[export gk_order_lifecycle_applied]
def appliedC (status : UInt8) (filled orderQty : Int64) (ev : UInt8) (qty : Int64) : UInt8 := ...

@[export gk_order_lifecycle_next_status]
def nextStatusC (status : UInt8) (filled orderQty : Int64) (ev : UInt8) (qty : Int64) : UInt8 := ...

@[export gk_order_lifecycle_next_filledQty]
def nextFilledC (status : UInt8) (filled orderQty : Int64) (ev : UInt8) (qty : Int64) : Int64 := ...
```

Lean's `@[export]` returns one value per function, so the generated C shim
(`gk_order_lifecycle_step`) calls these and packs the results into a flat C struct:

```c
typedef struct { uint8_t status; uint64_t filledQty; uint64_t orderQty; } gk_order_lifecycle_state;
typedef struct { uint8_t applied; gk_order_lifecycle_state next; } gk_order_lifecycle_result;
gk_order_lifecycle_result gk_order_lifecycle_step(gk_order_lifecycle_state s, uint8_t ev, uint64_t qty);
```

Design rules for the boundary:
- status is a `UInt8` index into the enum, never a string;
- state and parameters are plain integers, so no Lean objects cross the boundary;
- the public C function returns one flat struct, which is the only shape bindings see;
- `gk_order_lifecycle_init` initialises the Lean runtime, and every binding calls it once.

Build: `lake build` produces C code through Lean's C backend, and the generator adds a
`CMakeLists.txt` that links the Lean runtime and produces one shared library per spec per
platform (`libgk_order_lifecycle.so`, `.dylib`, `.dll`).

## Versioning

The library exports a version function, and each binding checks it at load time.
A binding built against spec version N refuses to load a library built from version M.

## Open technical risks (to resolve in the spike)

- **Runtime initialisation.** Lean code needs its runtime initialised once per process.
  The binding must call the init function before any `gk_` call, including from JVM
  and Node threads.
- **Platform builds.** The Lean runtime must link cleanly on Linux, macOS and Windows for
  each target. CI must build all three.
- **Proof automation coverage.** Preservation proofs for arbitrary specs are not
  automatic. Phase 1 covers spec shapes like order-lifecycle; the generator reports
  unsupported shapes rather than guessing.
- **Overflow proofs under arbitrary bounds.** Specs without declared bounds cannot pass
  obligation 3. The validator requires bounds on every `int` type.
