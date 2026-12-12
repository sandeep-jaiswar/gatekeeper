# Writing Specs

A spec is one YAML file that describes one state machine. This page explains every section, the expression
language, the modelling patterns that work well, and the mistakes to avoid.

## The shape of a spec

```yaml
spec: 1                          # format version; always 1
name: expense-approval           # used in messages and generated file names
description: optional free text

enums:                           # closed sets of names
  Stage: [DRAFT, SUBMITTED, APPROVED, REJECTED, PAID]

fields:                          # the state; every field has a type and an initial value
  stage:     { type: enum, of: Stage, initial: DRAFT }
  amount:    { type: int, min: 0, max: 1000000, initial: 0 }    # cents
  approvals: { type: int, min: 0, max: 2, initial: 0 }
  edited:    { type: bool, initial: false }

events:                          # what can happen, with typed parameters
  Submit:
    total: { type: int, min: 0, max: 1000000 }
  Approve: {}
  Reject: {}
  Edit: {}
  Pay: {}

transitions:                     # guard (when) and effect (set) per event
  - on: Submit
    when: stage in [DRAFT, REJECTED] && total > 0
    set: { stage: SUBMITTED, amount: total, approvals: 0, edited: false }
  - on: Approve                  # large expenses need two approvals
    when: stage == SUBMITTED && amount > 50000 && approvals == 0
    set: { approvals: 1 }
    priority: 0
  - on: Approve
    when: stage == SUBMITTED
    set: { stage: APPROVED, approvals: "approvals + 1 > 2 ? 2 : approvals + 1" }
    priority: 1
  - on: Reject
    when: stage == SUBMITTED
    set: { stage: REJECTED }
  - on: Edit
    when: stage in [SUBMITTED, APPROVED]
    set: { stage: DRAFT, edited: true, approvals: 0 }
  - on: Pay
    when: stage == APPROVED
    set: { stage: PAID }

invariants:                      # must hold in every reachable state
  - name: approved_has_approval
    expr: stage != APPROVED || approvals >= 1
  - name: big_approved_has_two
    expr: stage != APPROVED || amount <= 50000 || approvals == 2
  - name: paid_was_approved
    expr: stage != PAID || approvals >= 1
  - name: big_paid_needs_two
    expr: stage != PAID || amount <= 50000 || approvals == 2

bounds: { depth: 6, maxTraces: 20000 }   # limits for `gatekeeper check` only
```

This spec validates, checks and proves (6 obligations).

## Sections

### `enums`

Named, closed sets: `Stage: [DRAFT, SUBMITTED, ...]`. Member names must be unique across **all** enums, and
must not clash with field or parameter names. In expressions you write the bare member name (`DRAFT`).

### `fields`

The full state. Three types:

| Type | Declaration | Notes |
|---|---|---|
| int | `{ type: int, min: 0, max: 100, initial: 0 }` | bounds are required and must fit in 64 bits; quote values beyond 2^53: `max: "9000000000000000000"` |
| bool | `{ type: bool, initial: false }` | |
| enum | `{ type: enum, of: Stage, initial: DRAFT }` | |

The bounds are part of the contract. A transition that would push an int outside its bounds is a **spec
error**, which the proof rules out. Values never wrap around.

### `events`

Each event has zero or more typed parameters, declared like fields but without `initial`. Parameter bounds
define the valid domain. An event called with an out-of-range parameter is **rejected** (it does not apply),
and the tests check that your code rejects it too.

### `transitions`

| Key | Meaning |
|---|---|
| `on` | the event |
| `when` | required: a bool expression over fields, the event's parameters and enum members (`true` for always) |
| `set` | new values for some fields; fields not listed keep their value |
| `priority` | optional, default 0; lower wins when several transitions of the event are enabled |
| `id`, `requirements`, `description` | optional traceability keys, see [[Traceability]] |

Semantics of one step:

1. If a parameter is outside its declared range, the event is rejected.
2. The enabled transitions are those whose `when` is true.
3. If none is enabled, the event is rejected and the state is unchanged.
4. Otherwise the enabled transition with the **lowest priority** applies. Two enabled transitions with the same
   priority are a spec error: Gatekeeper proves this can never happen.
5. All `set` right-hand sides read the state **before** the step, and are assigned together. So
   `{ a: b, b: a }` swaps.

The order in which transitions are written does not matter; only `priority` does.

### `invariants`

Named bool expressions that must hold in every reachable state. They are what the proofs are about, and the
most valuable part of the spec. Write the rules the business actually cares about: "never paid without
approval", "a refund never exceeds the charge", "at most 3 retries".

Besides `name` and `expr`, an invariant may carry the optional `id`, `requirements` and `description` keys that
link it to your requirements; see [[Traceability]].

### `bounds`

`depth` and `maxTraces` limit the quick bounded checker (`gatekeeper check`). They do not affect the Lean
proofs or `gatekeeper test`.

## Expressions

| Kind | Syntax | Types |
|---|---|---|
| arithmetic | `a + b`, `a - b`, `a * b`, `a / b`, `-a` | ints; `/` is Euclidean division, and division by zero gives 0 |
| comparison | `<  <=  >  >=` | ints |
| equality | `==  !=` | two values of the same type |
| logic | `&&  \|\|  !` | bools |
| conditional | `c ? a : b` | `c` bool; `a` and `b` of the same type |
| membership | `x in [A, B, C]` | true if `x` equals any item |
| grouping | `( ... )` | |

Arithmetic is exact, with no overflow. Results are checked against the field's bounds instead.

Proofs cover linear integer arithmetic only. Multiply by a constant (`count * 2`), and divide by a positive constant
(`total / 100`). A product of two fields, or a division by a field, is accepted by `validate`, `check` and `test`,
but `lean` reports it as `unsupported-shape`.

Each event's proof splits the enum and bool fields it depends on (those its guards, effects and invariants read or set) into their
values, so its size is the product of those domain sizes. Fields it does not depend on are not split. Above 512 goals,
`lean` reports `unsupported-shape` rather than producing a proof that exceeds Lean's default budget: for example, five
enum fields of four members each, all read by an invariant, is 1024 goals.

> **YAML tip.** Inside a `{ ... }` flow mapping, an expression with `?` and `:` must be quoted:
> `set: { approvals: "approvals > 1 ? 2 : approvals + 1" }`. Otherwise YAML reads the `:` as a key separator.
> Quoting any expression is always safe.

## Invariants that prove: the inductive step

`gatekeeper check` explores **reachable** states. The Lean proof is stronger: it shows that **any** state
satisfying the invariants stays within them after any event, which covers every reachable state at once. This
has one practical consequence.

In the spec above, try deleting the two `APPROVED` invariants. `check` still says ok, but the proof fails:

```text
OBLIGATION FAILED preserves_Pay: event Pay: every applied transition keeps invariantHolds true
```

The proof considered an `APPROVED` large expense with only one approval. Such a state is unreachable, but
nothing in the remaining invariants rules it out, and `Pay` would then break `big_paid_needs_two`. The fix is
to **state the fact the rule depends on**: "an approved large expense has two approvals". This is normal, and
it is good. The supporting invariants document assumptions that were only implicit, and they are often
exactly where implementations go wrong.

When a `preserves_<Event>` obligation fails:

1. Run `gatekeeper check`. If it finds a counterexample, the spec really is wrong: fix the transition.
2. If `check` passes, ask: "which property of the state before `<Event>` am I relying on?" Add it as an
   invariant and prove again.

## Modelling patterns

| You have… | Model it as… |
|---|---|
| a list of items | the facts the rules use: a count (`openItems: int 0..1000`), a total, a flag |
| money | an int in the smallest unit (cents) with a realistic maximum |
| a timestamp or deadline | an event parameter (`Pay: { now: int }`) and fields for the deadline; the model stays deterministic |
| randomness or an external decision | an event parameter, or separate events (`PaymentSucceeded`, `PaymentFailed`) |
| an external call that can fail | two events, one per outcome |
| "the same rule from several states" | `when: stage in [SUBMITTED, APPROVED]` |
| an override or special case | a second transition with a lower `priority` number |
| a counter that must stop at a limit | a guard (`failedPayments < 2`) plus a separate transition for the limit |
| an audit flag ("was ever edited") | a bool field that transitions set and never clear |

Keep specs about **one** lifecycle. Two interacting machines are usually better as two specs, each with an
event that represents the other's effect.

## Naming

- Names are identifiers: letters, digits and `_`, not starting with a digit. Hyphens are allowed in `name`.
- Events read best as verbs or facts (`Submit`, `PaymentFailed`), enum members in UPPER case.
- Names that are keywords in a target language are fine (`class`, `from`). Generated code adapts them, for
  example `class_` in Python.

## Editor setup

Gatekeeper publishes a JSON Schema for spec format 1,
[`schema/gatekeeper-spec-1.schema.json`](https://github.com/sandeep-jaiswar/gatekeeper/blob/main/schema/gatekeeper-spec-1.schema.json),
which gives completion, hover help and red squiggles for structural mistakes (unknown keys, a missing
`initial`, a bad `type`). `gatekeeper init` writes the modeline for you; in any other spec add this as the
first line:

```yaml
# yaml-language-server: $schema=https://raw.githubusercontent.com/sandeep-jaiswar/gatekeeper/main/schema/gatekeeper-spec-1.schema.json
```

- **VS Code:** install the Red Hat "YAML" extension; it honours the modeline. To apply the schema to every spec
  without a modeline, add to `settings.json`:
  `"yaml.schemas": { "https://raw.githubusercontent.com/sandeep-jaiswar/gatekeeper/main/schema/gatekeeper-spec-1.schema.json": "gatekeeper/*.yaml" }`
- **JetBrains IDEs:** Settings, Languages & Frameworks, Schemas and DTDs, JSON Schema Mappings; add the schema
  URL (or the local file from a checkout), choose version "JSON Schema version 2020-12" and map it to your spec
  files or folder.

The schema checks structure only. Names that must resolve (an event in `on`, a field in `set`), expression
types and the priority rule are checked by `gatekeeper validate`.

## Workflow while editing

```bash
gatekeeper validate spec.yaml   # types and names; instant
gatekeeper check spec.yaml      # bounded search for violations; seconds
gatekeeper ir spec.yaml --out spec.ir.json && \
gatekeeper lean spec.ir.json --out lean --native native   # the proof
```

Errors name the file, line and column of the offending spot and a rule id in brackets, for example
`invalid: spec.yaml:7:44: [type-int-range] field a: initial 5 is outside [0, 3]`. For a problem inside an
expression the column points at the offending token where Gatekeeper can tell (a syntax error, an unknown
name) and at the start of the expression otherwise. `gatekeeper validate spec.yaml --format json` prints the
same diagnostics as JSON for editors and scripts, and `--format github` prints GitHub Actions `::error`
annotations (they are also printed automatically when `GITHUB_ACTIONS=true`).

| Rule | Meaning |
|---|---|
| `schema` | the YAML has the wrong shape: an unknown key, a missing `when`, invalid YAML |
| `spec-version` | `spec:` is missing or not `1` |
| `name-collision` | two enums, members, fields or parameters share a name |
| `expr-syntax` | an expression does not parse |
| `type-int-range` | `min <= initial <= max` is violated, or the bounds do not fit in 64 bits |
| `expr-types` | an expression mixes types, e.g. `stage + 1` |
| `set-types` | a `set` target is not a field, or the value has the wrong type |
| `when-bool` | a guard or invariant is not a bool |
| `no-unknown-names` | an identifier is not a field, a parameter of the event, or an enum member |
| `priority-disjoint` | two equal-priority transitions of one event can both be enabled |
| `bounds` | a transition can push an int outside its declared bounds; found by `check` (with the path) and by the proof |

Next: [[Connecting Your Code|Connecting-Your-Code]].
