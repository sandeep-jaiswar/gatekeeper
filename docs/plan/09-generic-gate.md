# 09 — Generic conformance gate (spec format 1) — frozen contract

Status: **frozen for implementation.** Changes to this document require updating every
consumer listed under "Ownership". Supersedes the domain-specific shapes in `01-spec-format.md`.

## Goal

A domain-neutral gate, run as a CI job against a team's own production code in Java (first),
TypeScript and C# (later). Any state machine can be described. The tool contains no domain
vocabulary: no "order", "person", "qty" or "status" is required or special.

Decisions:

- The Lean proof path is **required**. Every gate run proves the model.
- **Java is first.** TypeScript and C# follow after the Java gate ships.

## What the gate answers

1. **Is the spec sound?** Validation, determinism, and Lean proofs of: initial state satisfies
   the invariants and bounds; every transition preserves them; transitions of equal priority for
   one event are mutually exclusive.
2. **Does the production code match the spec?** Trace replay through the team's implementation.
   Each step compares `applied` and the full resulting state.
3. **How much of the spec is exercised?** Transition and invariant coverage, as a number.

Output: exit code, JUnit XML, JSON summary. Failures include the shortest counterexample.

## Spec format 1 (YAML)

```yaml
spec: 1
name: <identifier>                  # messages and file names only
enums:
  <EnumName>: [<Member>, ...]       # member names are unique across ALL enums, fields and events
fields:                             # state, in declaration order = state slot order
  <name>: { type: int,  min: <int>, max: <int>, initial: <int> }
  <name>: { type: bool, initial: <true|false> }
  <name>: { type: enum, of: <EnumName>, initial: <Member> }
events:                             # in declaration order = event index
  <Name>: {}                        # no parameters
  <Name>:
    <param>: { type: int,  min: <int>, max: <int> }
    <param>: { type: bool }
    <param>: { type: enum, of: <EnumName> }
transitions:                        # no index semantics; order is irrelevant to behaviour
  - on: <Event>
    when: <expr>                    # bool expression over fields, params, enum members
    set: { <field>: <expr>, ... }   # unlisted fields keep their value; all rhs read the pre-state
    priority: <int>                 # optional, default 0
invariants:
  - name: <identifier>
    expr: <bool expr>
bounds: { depth: <int>, maxTraces: <int> }   # checker limits only
```

Names: fields, params, events, enum names, enum members and invariant names are identifiers
`[A-Za-z_][A-Za-z0-9_]*`. A field name, param name or enum member must not collide with another
of the same kind, and a field or param must not share a name with an enum member.

Validation rules (errors, each with a rule id):

- `spec-version`: `spec` must be `2`.
- `type-int-range`: `min <= initial <= max`; `min <= max`. Enum `initial` must be a member of `of`.
- `expr-types`: every expression type-checks. Operators: `+ - *` and `/` on ints; `< <= > >=` on
  ints; `== !=` on two operands of the same type; `&& || !` on bools; `?:` with bool condition
  and equal branch types; `-` unary on ints. `/` by a constant zero is an error.
- `set-types`: each `set` target is an existing field; the rhs type equals the field type; an
  int rhs must fit the field's bounds when its interval can be computed (otherwise Lean decides).
- `when-bool`: `when` and invariants are bool.
- `priority-disjoint`: for each event, transitions with equal priority have mutually exclusive
  `when` clauses. Checked by the bounded checker and proved by Lean.
- `no-unknown-names`: every identifier resolves to a field, a parameter of the event, or an enum member.

Semantics of one step `step(state, event, params)`:

1. Each param must be within its declared range, else the result is `applied = false` with
   reason `param-range`.
2. Enabled transitions are those for `event` whose `when` is true in the pre-state with these params.
3. If none is enabled, the result is `applied = false`, reason `no-transition`.
4. Otherwise the enabled transition with the lowest `priority` is applied. Two enabled
   transitions with equal lowest priority is a spec error (the Lean proof rules this out).
5. The `set` expressions are evaluated against the pre-state and assigned simultaneously.
6. If any resulting int falls outside its bounds, that is a spec error (`bounds` violation),
   not a silent wrap. The Lean proof rules this out for valid inputs.

## IR version 1 (JSON, output of `gatekeeper ir`)

This is the **only** input the Lean, native and Java generators read. They do not parse YAML.
Integers are decimal strings (64-bit safe). The document is deterministic for the same spec.

```json
{
  "ir": 2,
  "spec": "order-lifecycle",
  "abiVersion": 3735928559,
  "enums":  [ { "name": "State", "members": ["DRAFT", "NEW"] } ],
  "fields": [
    { "name": "status", "slot": 0, "type": "enum", "enum": "State", "initial": 0,
      "min": "0", "max": "6" },
    { "name": "filled", "slot": 1, "type": "int", "initial": "0", "min": "0", "max": "1000000000" },
    { "name": "open",   "slot": 2, "type": "bool", "initial": 0, "min": "0", "max": "1" }
  ],
  "events": [
    { "name": "Submit", "index": 0,
      "params": [ { "name": "qty", "type": "int", "min": "0", "max": "1000000000" } ] }
  ],
  "transitions": [
    { "index": 0, "event": "Submit", "priority": 0,
      "when": { "k": "bin", "op": "&&", "l": { ... }, "r": { ... } },
      "set": [ { "field": "status", "expr": { ... } } ] }
  ],
  "invariants": [ { "name": "filled-within-order", "expr": { ... } } ],
  "bounds": { "depth": "6", "maxTraces": "10000" },
  "cPrefix": "gk_order_lifecycle",
  "cStateSlots": 3,
  "cMaxParams": 1
}
```

- `enum` fields and enum values are the member **ordinal** (`initial` is the ordinal, a number).
  Bool `initial` is 0 or 1. `min`/`max` are the slot range: for enums `0` and `members-1`, for
  bool `0` and `1`, for int the declared bounds.
- `cPrefix` is `gk_` plus the spec name with `-` replaced by `_`, unless the config overrides it
  (see "Configuration"). `cStateSlots` = number of fields. `cMaxParams` = the largest parameter
  count of any event.
- `abiVersion` = first 32 bits of SHA-256 of the canonical IR content (everything except
  `abiVersion`), read big-endian. Any change to behaviour or layout changes it.
- The optional top-level `metadata` object (traceability ids, requirement references and descriptions of
  transitions and invariants) is **excluded** from `abiVersion`: it documents rules without changing what they
  do, so tagging a rule never invalidates a built oracle or binding. It is present only when the spec declares
  some, and generators may ignore it (the Lean generator turns it into doc comments).

### Expression AST (JSON)

Every expression is one of:

| `k`     | fields                         | meaning |
|---------|--------------------------------|---------|
| `int`   | `v`: decimal string            | integer literal |
| `bool`  | `v`: boolean                   | `true` / `false` |
| `enum`  | `enum`, `member`               | enum member literal (resolved by the validator) |
| `ref`   | `name`, `scope`: `field`\|`param` | reference to a field or event parameter |
| `un`    | `op`: `!` \| `-`, `e`          | unary |
| `bin`   | `op`, `l`, `r`                 | binary: `+ - * / < <= > >= == != && \|\|` |
| `cond`  | `c`, `a`, `b`                  | `c ? a : b` |
| `in`    | `e`, `items`                   | `e in [items]` |

Every node also carries `type`: `int`, `bool`, or the enum name. Generators never re-infer types.

## C ABI (generated, one entry point)

Header `native/<prefix>.h`, implemented in Lean-generated code plus a generated shim:

```c
#include <stdint.h>
#define <PREFIX_UPPER>_ABI_VERSION  0x........u     /* same value as IR abiVersion */
#define <PREFIX_UPPER>_STATE_SLOTS  <cStateSlots>
#define <PREFIX_UPPER>_MAX_PARAMS   <cMaxParams>

int32_t <prefix>_init(void);     /* 0 on success; initialises the Lean runtime once */
uint32_t <prefix>_abi_version(void);

/* state:  STATE_SLOTS values in field slot order.
   params: the event's parameter count of values (may be 0; pointer may be NULL then).
   out:    STATE_SLOTS + 1 values. out[0] = applied (0 or 1); out[1..] = the resulting state.
   Returns 0 on success, or a negative error:
     -1 invalid event index, -2 input state out of bounds, -3 a result out of bounds
     (spec error), -4 two equal-priority transitions enabled (spec error). */
int32_t <prefix>_step(const int64_t *state, uint32_t event,
                      const int64_t *params, int64_t *out);
```

On `applied = 0` the output state equals the input state. Enum values are ordinals; bools are 0/1.
Lean's internal export signature is up to the Lean backend, provided this public contract holds.

## Java binding (first target)

Generated from IR and `gatekeeper.yaml`. Names come from configuration, never from the spec name.

- `<Name>State` (record over the field values), `<Name>Event` (sealed interface, one record per
  event carrying its params), `<Name>Result` (`applied` + new state), enums per spec enum.
- `<Name>Model` (interface the team implements): `initial()`, `apply(event) -> Result`,
  `snapshot() -> State`.
- `<Name>Bridge`: package-private JNI wrapper over `<prefix>_step`, with the bounds check in Java first.
- `<Name>ConformanceTest`: JUnit 5 test over the trace set, one dynamic test per trace, a
  per-step failure message that names the trace, step index, expected and actual.
- The native library is bundled in the jar under `META-INF/native/<os>-<arch>/`.
  JDK 21 uses JNI. The loader checks `abi_version` against the IR value at load and refuses a mismatch.

## Trace format 1 (language-neutral, JSON Lines)

One trace per line:

```json
{"trace":"submit-then-fill","format":1,
 "init":{"status":"DRAFT","filled":"0","open":false},
 "steps":[
   {"event":"Submit","params":{"qty":"10"},
    "expect":{"applied":true,"state":{"status":"NEW","filled":"0","open":false}}}
 ]}
```

- Enums are written as member **names** in traces (human-readable); ints as decimal strings;
  bools as JSON booleans. Generators map names to ordinals.
- Traces are checked against the model when loaded: an unknown name or a mismatch between the
  trace and the reference interpreter is reported as a trace error, not a binding failure.
- Sources: hand-written; `gatekeeper traces` (shortest witnesses and seeded random walks);
  `gatekeeper traces import` from logs (later).

## Configuration: `gatekeeper.yaml` (in the team's repo, read by the generators)

```yaml
spec: spec/orders.yaml
java:
  package: com.acme.orders.gate          # generated package
  model: OrdersModel                     # prefix of the generated names (default: from spec name)
  nativeLibrary: gk_orders               # JNI library base name (default: cPrefix)
  traces: spec/traces                    # trace directory for the conformance test
  output: target/generated-sources/gatekeeper
coverage:
  minTransitions: 1.0                    # fraction required by `gatekeeper report`
```

## CLI (`gatekeeper`)

```
gatekeeper validate  <spec.yaml>                       # rules above; exit 1 on error
gatekeeper check     <spec.yaml> [--depth N]           # bounded exploration; exit 2 on violation
gatekeeper traces    <spec.yaml> --out <dir> [--seed N] [--count N] [--length N]
gatekeeper replay    <spec.yaml> --traces <dir>        # reference interpreter; exit 5 on divergence
gatekeeper ir        <spec.yaml> [--out <file.json>]
gatekeeper lean      <ir.json> --out lean --native native   # Lean model, proofs, C shim, header
gatekeeper build     [--lean lean] [--native native] [--out build/native]
gatekeeper java      --config gatekeeper.yaml          # Java sources, JNI C, resources
gatekeeper verify    <spec.yaml>                       # validate + ir + lean build + check
gatekeeper report    <spec.yaml> --traces <dir> [--min-coverage 0..1] [--junit out.xml] [--json out.json]
gatekeeper test      <spec.yaml> --sut "<command>" [--lean lean] ...   # functional testing, Lean as oracle
```

`test` is specified in [10-functional-testing.md](10-functional-testing.md). It uses the exit codes below.
`gatekeeper lean` also writes `GatekeeperOracle.lean` and the package's `lakefile.toml`, which declares the
`gk_oracle` executable next to the library.

`report` replays the trace set and measures transition coverage; it does not read `gatekeeper.yaml`
(the coverage threshold is a flag). Exit codes: 0 ok, 1 spec invalid, 2 invariant violated, 3 proof or
build failed, 4 usage, 5 trace divergence, 6 ABI mismatch, 8 transition coverage below the threshold.

## Ownership (parallel work, no shared files)

| Area | Owner | Files |
|------|-------|-------|
| Spec parser/validator, expression typing, interpreter, checker, traces, IR emitter, CLI core, TS unit tests | **core** | `src/spec.ts`, `src/expr.ts`, `src/interpreter.ts`, `src/check.ts`, `src/traces.ts`, `src/ir.ts`, `src/cli.ts`, `src/test/core*.ts`, `spec/*.yaml`, `spec/traces*/` |
| Lean generator, C ABI shim, native build, Lean proofs | **lean** | `src/lean.ts`, `src/build.ts`, `lean/**`, `native/**` (reads IR JSON only) |
| Java generator, JNI C, JUnit conformance, Maven and Gradle plugins, sample project | **java** | `adapters/java/**`, `examples/java-*`, `src/java-config.ts` (config reader, if needed) |
| CI workflow and docs | **lead** (integration) | `.github/workflows/ci.yml`, `README.md`, `docs/plan/**` |

The TypeScript and C# bindings of the pre-release draft format were removed before 1.0.0; they remain
in git history. Node, Python and Go code is tested through `gatekeeper test` adapters (doc 11).

## Phases

1. Core: parser, validator, interpreter, checker, traces, IR, the two example specs.
2. Lean: generic model, proofs (including priority disjointness), C ABI shim, native library build.
3. Java: generator, JNI bridge, JUnit conformance, sample project, Maven and Gradle wiring.
4. Gate: `verify`, `report` (JUnit and JSON, coverage), CI job and GitHub Action.
5. Later: TypeScript binding, C# binding, Windows native build in CI, macOS.

## Open questions (decided here; revisit only with a reason)

- No quantifiers in invariants. Revisit when a team needs "for all items", which requires a
  collection type not in format 1.
- Time and randomness are explicit event parameters. The model is pure.
- Overflow: expression arithmetic is mathematical (unbounded) in the model; results are checked
  against bounds, so overflow shows up as a bounds violation, never a wrap.
