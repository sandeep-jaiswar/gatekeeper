# Traceability

Regulated teams must show, for every requirement, which rule implements it, that the rule is proved, and that
passing tests exercise it. Gatekeeper lets you tag rules with requirement references and then reports the whole
chain: **requirement, rule, proof, test**.

## Tagging rules

Transitions and invariants accept three optional keys:

```yaml
transitions:
  - on: Fill
    id: TR-ORDER-FILL
    requirements: [REQ-ORD-003, "JIRA:PAY-42"]
    description: A fill never exceeds the ordered quantity.
    when: ...
invariants:
  - name: filled_within_order
    id: INV-ORDER-01
    requirements: [REQ-ORD-003]
    expr: filledQty <= orderQty
```

| Key | Rule |
|---|---|
| `id` | starts with a letter, then letters, digits, `_ . : -`, at most 64 characters; **unique** across all transitions and invariants |
| `requirements` | a list of references such as `REQ-123`, `JIRA:PAY-42`, `doc/4.2#a`: no spaces, at most 128 characters, no duplicates in one list |
| `description` | free text |

A problem is reported as rule `trace-id` (exit 1). The keys are optional, and other unknown keys are still
rejected. A spec without them behaves exactly as before.

The tags never change behaviour, so they are **not part of the IR `abiVersion`**: adding a requirement to a rule
does not invalidate a built Lean oracle or a generated binding. The IR carries them in a top-level `metadata`
object, which the Lean generator writes as doc comments on the guards, the invariants and the theorems
(`initial_holds`, `preserves_<Event>`, `disjoint_...`) so the proofs name the requirements they cover.
Regenerating Lean after tagging changes only comments; the proofs still pass.

## What the reports contain

- `gatekeeper check --json f --junit f`: one entry per invariant and transition with id, requirements, whether
  the invariant held and how often the transition applied during the search. With `--lean <dir>` the JSON also
  lists the covering theorems and the proof status.
- `gatekeeper report` and `gatekeeper test` JSON: a `traceability` section. For each transition: `cases` and
  `steps` (passing cases that apply it, and applications). For each invariant: `statesChecked` (states of passing
  cases, which equal the proved model's states), and `cases` and `steps` that applied a transition writing a field
  the invariant reads, that is, steps that could have broken it.
- JUnit from all three: each test case has `<property>` elements named `transition`, `invariant` and
  `requirement`.

## The traceability matrix

```
gatekeeper trace-matrix order-lifecycle.yaml \
  --traces spec/traces --results build/test.json --lean lean --format md --out build/matrix.md --strict
```

| Option | Meaning |
|---|---|
| `--traces <dir>` | replay a trace set and count its passing cases and steps |
| `--results <file>` | use the `traceability` section of a `gatekeeper test --json` or `report --json` file; repeatable; counts add to `--traces` |
| `--lean <dir>` | check the generated proofs in that directory; `--build` runs `lake build` first |
| `--no-check` | skip the bounded model check |
| `--format md\|csv\|json` | output format (default `md`); `--out <file>` writes it to a file |
| `--strict` | exit 8 unless every requirement is verified and every rule names a requirement |

Each row is one requirement and one rule that cites it. Columns: requirement status, rule (id and position),
proof state, covering theorems, model check, and tests (passing cases / steps).

**Proof state.** `proved`: the Lean files in `--lean` are exactly what the spec generates now, and
`lake build` has checked them (it is not rebuilt unless `--build` is given). `generated`: current but not built.
`stale`: differs from the spec; regenerate with `gatekeeper ir` and `gatekeeper lean`. `missing`, `failed` (build
failure, or `sorry`/`admit`), `not-checked` (no `--lean`).

**Requirement status.** `verified`: every rule citing it is proved and exercised by at least one passing step.
`proved-untested`, `tested-unproved`, or `open` otherwise. Rules that cite no requirement are listed separately as
untraced, so unexplained behaviour is visible.

An invariant is proved by `initial_holds` plus the preservation theorem of every event; a transition by its event's
`preserves_<Event>` theorem and any disjointness theorems it takes part in.

Passing tests counted here are the trace replays (`--traces`) and the oracle-judged cases of `gatekeeper test`
(`--results`), so a requirement can be followed from the spec to the proof to a green run against your code.
