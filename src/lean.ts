import { Expr } from "./expr.js";
import { buildIR } from "./ir.js";
import { Spec, Transition } from "./spec.js";

// Code generation for the Lean model, its proofs, and the scalar C export layer.
// Names: enum members and events become lowerCamel constructors; the machine record is `Machine`.

export interface GeneratedLean {
  moduleName: string; // e.g. OrderLifecycle
  cPrefix: string; // e.g. gk_order_lifecycle
  model: string; // Model.lean
  proofs: string; // Proofs.lean
  exports: string; // Export.lean
  header: string; // gatekeeper_<spec>.h
  shim: string; // gatekeeper_<spec>_shim.c
}

export const toPascal = (s: string): string =>
  s
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((w) => w[0].toUpperCase() + w.slice(1))
    .join("");

export const toCamel = (s: string): string => {
  const lower = s.toLowerCase();
  return lower.replace(/_([a-z0-9])/g, (_, c: string) => c.toUpperCase());
};

const toSnake = (s: string): string => s.replace(/-/g, "_");

// Lean spelling of an enum member or event constructor.
const ctor = (name: string): string => toCamel(name);

// Reserved-looking names must not clash with Lean keywords.
const leanIdent = (name: string): string => (["new", "at", "from", "fun"].includes(name) ? `${name}_` : name);

export function generateLean(spec: Spec): GeneratedLean {
  const moduleName = toPascal(spec.name);
  const cPrefix = `gk_${toSnake(spec.name)}`;
  const abiVersion = buildIR(spec).abiVersion;
  const statusEnum = spec.state[spec.statusField].type;
  const members = (spec.types[statusEnum] as { members: string[] }).members;
  const events = Object.keys(spec.events);
  const intFields = Object.entries(spec.state).filter(([, d]) => spec.types[d.type].kind === "int");

  // Enforced in the validator: non-negative int ranges (the C ABI uses uint64_t).
  for (const [name, td] of Object.entries(spec.types)) {
    if (td.kind === "int" && td.min < 0n) throw new Error(`type ${name}: negative minimum not supported by the C ABI`);
  }

  // ---- expression translation (Lean Bool / Int / enum-valued terms) ----
  // Parameters and state fields are in scope by their Lean names; state fields are read through `s`.
  const translate = (e: Expr, params: Set<string>): string => {
    const tr = (x: Expr): string => translate(x, params);
    switch (e.k) {
      case "int":
        return `(${e.v.toString()} : Int)`;
      case "bool":
        return e.v ? "true" : "false";
      case "id": {
        if (params.has(e.name)) return leanIdent(e.name);
        if (e.name in spec.state) return `s.${e.name}`;
        if (e.name in spec.enumMembers) return `.${ctor(e.name)}`;
        throw new Error(`unknown identifier ${e.name}`);
      }
      case "un":
        return e.op === "!" ? `(!${tr(e.e)})` : `(-${tr(e.e)})`;
      case "cond":
        return `(if ${tr(e.c)} then ${tr(e.a)} else ${tr(e.b)})`;
      case "in": {
        const v = tr(e.e);
        return `(${e.items.map((i) => `decide (${v} = ${tr(i)})`).join(" || ")})`;
      }
      case "bin": {
        const l = tr(e.l);
        const r = tr(e.r);
        switch (e.op) {
          case "&&":
            return `(${l} && ${r})`;
          case "||":
            return `(${l} || ${r})`;
          case "==":
            return `(decide (${l} = ${r}))`;
          case "!=":
            return `(!decide (${l} = ${r}))`;
          case "<":
            return `(decide (${l} < ${r}))`;
          case "<=":
            return `(decide (${l} ≤ ${r}))`;
          case ">":
            return `(decide (${l} > ${r}))`;
          case ">=":
            return `(decide (${l} ≥ ${r}))`;
          case "+":
            return `(${l} + ${r})`;
          case "-":
            return `(${l} - ${r})`;
          case "*":
            return `(${l} * ${r})`;
          case "/":
            return `(${l} / ${r})`;
        }
        throw new Error(`unknown operator ${e.op}`);
      }
    }
  };

  const enumInductive = (name: string, ms: string[]) =>
    `inductive ${name} where\n${ms.map((m) => `  | ${ctor(m)}`).join("\n")}\n  deriving DecidableEq, Repr, Inhabited\n`;

  // Parameter range guard for one event.
  const paramRangeChecks = (ev: string): string[] =>
    Object.entries(spec.events[ev])
      .filter(([, t]) => spec.types[t].kind === "int")
      .map(([p, t]) => {
        const td = spec.types[t] as { min: bigint; max: bigint };
        return `decide (${td.min} ≤ ${leanIdent(p)}) && decide (${leanIdent(p)} ≤ ${td.max})`;
      });

  const eventCtor = (ev: string): string => {
    const params = Object.keys(spec.events[ev]);
    return params.length === 0 ? `| .${ctor(ev)}` : `| .${ctor(ev)} ${params.map(leanIdent).join(" ")}`;
  };
  const eventArgs = (ev: string): string[] => Object.keys(spec.events[ev]);

  // Body of one event: a chain of if/else over its transitions, in declaration order.
  const eventBody = (ev: string): string => {
    const ts: Transition[] = spec.transitions.filter((t) => t.on === ev);
    const params = new Set(eventArgs(ev));
    if (ts.length === 0) return ".rejected";
    const chain = ts
      .map((t) => {
        const conds: string[] = [];
        conds.push(...paramRangeChecks(ev));
        conds.push(
          `(${t.from
            .map((f) => `decide (s.${spec.statusField} = .${ctor(f)})`)
            .join(" || ")})`,
        );
        if (t.guard) conds.push(translate(t.guard.expr, params));
        const updates = t.assign.map((a) => `${a.field} := ${translate(a.expr, params)}`);
        const next = updates.length === 0 ? "s" : `{ s with ${updates.join(", ")} }`;
        return { cond: conds.join(" && "), next };
      })
      .reverse()
      .reduce<string>((acc, { cond, next }) => `if ${cond} then .applied ${next} else ${acc}`, ".rejected");
    return chain;
  };

  const stateFieldDecls = Object.entries(spec.state).map(([f, d]) => {
    const td = spec.types[d.type];
    const lt = td.kind === "int" ? "Int" : statusEnum;
    return `  ${f} : ${lt}`;
  });

  const initialFields = Object.entries(spec.state).map(([f, d]) => {
    const v = d.initial;
    const val = typeof v === "bigint" ? `(${v.toString()} : Int)` : `.${ctor(String(v))}`;
    return `${f} := ${val}`;
  });

  const bounds = intFields.map(([f, d]) => {
    const td = spec.types[d.type] as { min: bigint; max: bigint };
    return `(decide (${td.min} ≤ s.${f}) && decide (s.${f} ≤ ${td.max}))`;
  });
  const userInv = spec.invariants.map((i) => translate(i.expr, new Set()));
  const allInv = [...bounds, ...userInv];

  const model = `-- GENERATED by gatekeeper from spec/${spec.name}.yaml. Do not edit.

namespace Gatekeeper.${moduleName}

${enumInductive(statusEnum, members)}
inductive Event where
${events
  .map((ev) => {
    const args = Object.entries(spec.events[ev]).map(([p]) => ` (${leanIdent(p)} : Int)`).join("");
    return `  | ${ctor(ev)}${args}`;
  })
  .join("\n")}
  deriving DecidableEq, Repr

structure Machine where
${stateFieldDecls.join("\n")}
  deriving DecidableEq, Repr

inductive Result where
  | applied (m : Machine)
  | rejected
  deriving Repr

def initial : Machine := { ${initialFields.join(", ")} }

-- One event applied to a machine. Mirrors the interpreter in gatekeeper's TypeScript core:
-- parameter ranges are checked first, then exactly one transition must be enabled.
def step (s : Machine) : Event → Result
${events.map((ev) => `  ${eventCtor(ev)} => ${eventBody(ev)}`).join("\n")}

-- The conjunction of declared bounds and invariants; every reachable machine satisfies it.
def invariantHolds (s : Machine) : Bool :=
  ${allInv.length ? allInv.join(" &&\n  ") : "true"}

end Gatekeeper.${moduleName}
`;

  // Preservation proof, written per event. The step body is a chain of `if` expressions, one per
  // transition in declaration order, ending in `rejected`. For each event we split on each condition
  // in turn; an applied branch is closed by unfolding the invariant and letting omega finish the
  // arithmetic. The final branch is `rejected`, which contradicts `applied` by `cases`.
  const closeBranch = "simp_all [invariantHolds] <;> (try split) <;> (try simp_all [invariantHolds]) <;> omega";
  const proofCases = events
    .map((ev) => {
      const ts = spec.transitions.filter((t) => t.on === ev);
      const lines = [`  | ${ctor(ev)}${eventArgs(ev).length ? " " + eventArgs(ev).map(leanIdent).join(" ") : ""} =>`];
      lines.push("    simp only [step] at hs");
      for (let i = 0; i < ts.length; i++) {
        lines.push("    split at hs");
        lines.push("    · cases hs");
        lines.push(`      ${closeBranch}`);
      }
      lines.push("    cases hs");
      return lines.join("\n");
    })
    .join("\n");

  const proofs = `-- GENERATED by gatekeeper. Do not edit.
import Gatekeeper.${moduleName}.Model

namespace Gatekeeper.${moduleName}

theorem initial_holds : invariantHolds initial = true := by
  decide

-- Every event preserves the joint invariant (declared bounds and invariants).
theorem step_preserves (s s' : Machine) (e : Event)
    (h : invariantHolds s = true) (hs : step s e = .applied s') :
    invariantHolds s' = true := by
  cases e with
${proofCases}

end Gatekeeper.${moduleName}
`;

  // ---- scalar exports for the C ABI ----
  const eventIndex = events.map((ev, i) => `  | ${i} => ${eventCtor(ev).replace(/^\| /, "").replace(/^\.?/, ".")}`);
  void eventIndex;
  const decodeEvent = events
    .map((ev, i) => {
      const args = eventArgs(ev);
      const expr = args.length === 0 ? `.${ctor(ev)}` : `.${ctor(ev)} ${args.map(() => "qty").join(" ")}`;
      return `  | ${i} => ${expr}`;
    })
    .join("\n");
  const decodeStatus = members.map((m, i) => `  | ${i} => .${ctor(m)}`).join("\n");
  const encodeStatus = members.map((m, i) => `  | .${ctor(m)} => ${i}`).join("\n");
  const fieldNames = Object.keys(spec.state);
  const statusFieldName = spec.statusField;
  const intFieldNames = fieldNames.filter((f) => f !== statusFieldName);

  const exportsSrc = `-- GENERATED by gatekeeper. Do not edit.
-- Scalar-only exports for the C ABI. No Lean objects cross the boundary.
import Gatekeeper.${moduleName}.Model

namespace Gatekeeper.${moduleName}

def decodeStatus : UInt8 → ${statusEnum}
${decodeStatus}
  | _ => .${ctor(members[0])}

def encodeStatus : ${statusEnum} → UInt8
${encodeStatus}

def decodeEvent (ev : UInt8) (qty : Int) : Event :=
  match ev with
${decodeEvent}
  | _ => .${ctor(events[0])}${eventArgs(events[0]).length ? " qty" : ""}

def machineOf (status : UInt8) ${intFieldNames.map((f) => `(${f} : UInt64)`).join(" ")} : Machine :=
  { ${statusFieldName} := decodeStatus status${intFieldNames.map((f) => `, ${f} := (${f}.toNat : Int)`).join("")} }

def runC (status : UInt8) ${intFieldNames.map((f) => `(${f} : UInt64)`).join(" ")} (ev : UInt8) (qty : UInt64) : Result :=
  step (machineOf status ${intFieldNames.join(" ")}) (decodeEvent ev (qty.toNat : Int))

@[export ${toSnake(spec.name)}_applied]
def appliedC (status : UInt8) ${intFieldNames.map((f) => `(${f} : UInt64)`).join(" ")} (ev : UInt8) (qty : UInt64) : UInt8 :=
  match runC status ${intFieldNames.join(" ")} ev qty with
  | .applied _ => 1
  | .rejected => 0

@[export ${toSnake(spec.name)}_next_status]
def nextStatusC (status : UInt8) ${intFieldNames.map((f) => `(${f} : UInt64)`).join(" ")} (ev : UInt8) (qty : UInt64) : UInt8 :=
  match runC status ${intFieldNames.join(" ")} ev qty with
  | .applied m => encodeStatus m.${statusFieldName}
  | .rejected => status

${intFieldNames
  .map(
    (f) => `@[export ${toSnake(spec.name)}_next_${toSnake(f)}]
def next${toPascal(f)}C (status : UInt8) ${intFieldNames.map((g) => `(${g} : UInt64)`).join(" ")} (ev : UInt8) (qty : UInt64) : UInt64 :=
  match runC status ${intFieldNames.join(" ")} ev qty with
  | .applied m => UInt64.ofNat m.${f}.toNat
  | .rejected => ${f}`,
  )
  .join("\n\n")}

end Gatekeeper.${moduleName}
`;

  // ---- C header: the single ABI definition ----
  const stateStructFields = [
    "  uint8_t status;",
    ...intFieldNames.map((f) => `  uint64_t ${toSnake(f)};`),
  ].join("\n");
  const header = `/* GENERATED by gatekeeper from spec/${spec.name}.yaml. Do not edit. */
#ifndef GATEKEEPER_${toSnake(spec.name).toUpperCase()}_H
#define GATEKEEPER_${toSnake(spec.name).toUpperCase()}_H

#include <stdint.h>

typedef struct {
${stateStructFields}
} ${cPrefix}_state;

typedef struct {
  uint8_t applied;
  ${cPrefix}_state next;
} ${cPrefix}_result;

/* Exported symbols are visible from the shared library on every platform (dllexport/dllimport on Windows). */
#if defined(_WIN32)
#  ifdef ${cPrefix}_EXPORTS
#    define ${cPrefix.toUpperCase()}_API __declspec(dllexport)
#  else
#    define ${cPrefix.toUpperCase()}_API __declspec(dllimport)
#  endif
#else
#  define ${cPrefix.toUpperCase()}_API __attribute__((visibility("default")))
#endif

#ifdef __cplusplus
extern "C" {
#endif

/* ABI version of this library, derived from the spec. Bindings compare it with the value they were generated from. */
#define ${cPrefix.toUpperCase()}_ABI_VERSION ${abiVersion}u
${cPrefix.toUpperCase()}_API uint32_t ${cPrefix}_abi_version(void);

/* Initialises the Lean runtime. Safe to call from any thread, any number of times; the first call does the work.
 * Returns 0 on success and non-zero if the runtime failed to initialise. Call before any other function. */
${cPrefix.toUpperCase()}_API int ${cPrefix}_init(void);

/* Applies one event. event: index into the declared events, in spec order. */
${cPrefix.toUpperCase()}_API ${cPrefix}_result ${cPrefix}_step(${cPrefix}_state s, uint8_t event, uint64_t qty);

#ifdef __cplusplus
}
#endif

#endif
`;

  const shim = `/* GENERATED by gatekeeper from spec/${spec.name}.yaml. Do not edit. */
#ifdef _WIN32
/* windows.h must come before lean.h: lean.h includes <stdnoreturn.h>, which makes noreturn a macro and breaks
 * windows.h's DECLSPEC_NORETURN under clang-cl. */
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#endif
#include "${cPrefix}.h"
#include <lean/lean.h>

/* Exports from the compiled Lean library (see Export.lean). */
extern uint8_t ${toSnake(spec.name)}_applied(uint8_t, ${intFieldNames.map(() => "uint64_t").join(", ")}${intFieldNames.length ? ", " : ""}uint8_t, uint64_t);
extern uint8_t ${toSnake(spec.name)}_next_status(uint8_t, ${intFieldNames.map(() => "uint64_t").join(", ")}${intFieldNames.length ? ", " : ""}uint8_t, uint64_t);
${intFieldNames
  .map(
    (f) =>
      `extern uint64_t ${toSnake(spec.name)}_next_${toSnake(f)}(uint8_t, ${intFieldNames.map(() => "uint64_t").join(", ")}${intFieldNames.length ? ", " : ""}uint8_t, uint64_t);`,
  )
  .join("\n")}

/* Lean runtime and module initialisers, emitted by the Lean C backend. */
/* Same sequence as the main() that Lean's C backend emits for an executable. */
extern void lean_initialize_runtime_module(void);
/* Root module initialiser for the Lake package "gatekeeper": initialises every imported module, as lake's own executables do. */
extern lean_object *initialize_gatekeeper_Gatekeeper(uint8_t builtin);

uint32_t ${cPrefix}_abi_version(void) {
  return ${cPrefix.toUpperCase()}_ABI_VERSION;
}

/* Runs the Lean initialisers exactly once per process, even when called concurrently from several threads. */
static int init_result = -1; /* -1 = not run yet, 0 = ok, 1 = failed */

static void init_body(void) {
  lean_initialize_runtime_module();
  lean_object *res = initialize_gatekeeper_Gatekeeper(1);
  lean_io_mark_end_initialization();
  if (lean_io_result_is_error(res)) {
    lean_io_result_show_error(res);
    lean_dec_ref(res);
    init_result = 1;
    return;
  }
  lean_dec_ref(res);
  init_result = 0;
}

#ifdef _WIN32
static INIT_ONCE init_once = INIT_ONCE_STATIC_INIT;
static BOOL CALLBACK init_once_cb(PINIT_ONCE once, PVOID param, PVOID *context) {
  (void)once; (void)param; (void)context;
  init_body();
  return TRUE;
}
int ${cPrefix}_init(void) {
  if (!InitOnceExecuteOnce(&init_once, init_once_cb, NULL, NULL)) return 1;
  return init_result;
}
#else
#include <pthread.h>
static pthread_once_t init_once = PTHREAD_ONCE_INIT;
int ${cPrefix}_init(void) {
  pthread_once(&init_once, init_body);
  return init_result;
}
#endif

${cPrefix}_result ${cPrefix}_step(${cPrefix}_state s, uint8_t event, uint64_t qty) {
  ${cPrefix}_result r;
  /* Without a running Lean runtime the model cannot be evaluated: refuse the event and leave the state as it is. */
  if (${cPrefix}_init() != 0) {
    r.applied = 0;
    r.next = s;
    return r;
  }
  uint8_t args_status = s.status;
${intFieldNames.map((f) => `  uint64_t args_${toSnake(f)} = s.${toSnake(f)};`).join("\n")}
  r.applied = ${toSnake(spec.name)}_applied(args_status${intFieldNames.map((f) => `, args_${toSnake(f)}`).join("")}, event, qty);
  r.next.status = ${toSnake(spec.name)}_next_status(args_status${intFieldNames.map((f) => `, args_${toSnake(f)}`).join("")}, event, qty);
${intFieldNames
  .map(
    (f) =>
      `  r.next.${toSnake(f)} = ${toSnake(spec.name)}_next_${toSnake(f)}(args_status${intFieldNames.map((g) => `, args_${toSnake(g)}`).join("")}, event, qty);`,
  )
  .join("\n")}
  return r;
}
`;

  return { moduleName, cPrefix, model, proofs, exports: exportsSrc, header, shim };
}
