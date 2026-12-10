// Expressions: parsing, typing, JSON serialisation with a type on every node, and evaluation.
import { test } from "node:test";
import assert from "node:assert/strict";
import { ediv, evaluate, exprJson, Expr, ExprError, parseExpr, typecheck, TypeEnv } from "../expr.js";

const env: TypeEnv = {
  ref(name) {
    const types: Record<string, string> = { a: "int", b: "int", s: "State", ok: "bool" };
    const scopeOf: Record<string, "field" | "param"> = { a: "field", b: "param", s: "field", ok: "field" };
    return name in types ? { scope: scopeOf[name], type: types[name] } : undefined;
  },
  enumOf: (m) => (["P", "Q"].includes(m) ? "State" : undefined),
};

const check = (src: string): Expr => typecheck(parseExpr(src), env);

function allNodesTyped(e: unknown): boolean {
  if (e === null || typeof e !== "object") return true;
  if (Array.isArray(e)) return e.every(allNodesTyped);
  const o = e as Record<string, unknown>;
  if ("k" in o && !("type" in o)) return false;
  return Object.values(o).every(allNodesTyped);
}

test("precedence: multiplication binds tighter than addition, comparison than logic", () => {
  const v = evaluate(check("a + b * 2 == 8 && !(a > b)"), { a: 2n, b: 3n, s: "P", ok: true }) as boolean;
  assert.equal(v, true);
  assert.equal(evaluate(check("1 + 2 * 3"), {}), 7n);
});

test("ternary and in-lists evaluate and type", () => {
  const e = check("s in [P, Q] ? a : 0");
  assert.equal(e.type, "int");
  assert.equal(evaluate(e, { a: 5n, s: "Q" }), 5n);
  assert.equal(evaluate(check("s in [Q]"), { s: "P" }), false);
});

test("enum members resolve to enum literals; names resolve to fields or parameters", () => {
  const e = check("b == a");
  assert.equal(e.type, "bool");
  assert.equal(check("s == P").type, "bool");
  assert.equal(exprJson(check("s == P")).type, "bool");
});

test("every node in the JSON carries a type, and integer values are decimal strings", () => {
  const json = exprJson(check("ok && (a + 10 > b ? true : a < -3)"));
  assert.ok(allNodesTyped(json));
  assert.match(JSON.stringify(json), /"v":"10"/);
});

test("typing: == needs operands of one type", () => {
  assert.throws(() => check("a == s"), (e: unknown) => e instanceof ExprError && e.rule === "expr-types");
});

test("typing: arithmetic needs ints, boolean operators need bools", () => {
  assert.throws(() => check("ok + 1"), (e: unknown) => e instanceof ExprError && e.rule === "expr-types");
  assert.throws(() => check("a && ok"), (e: unknown) => e instanceof ExprError && e.rule === "expr-types");
  assert.throws(() => check("!a"), (e: unknown) => e instanceof ExprError && e.rule === "expr-types");
});

test("typing: ternary branches must agree", () => {
  assert.throws(() => check("ok ? a : ok"), (e: unknown) => e instanceof ExprError && e.rule === "expr-types");
});

test("typing: a constant zero divisor is an error, a variable divisor is not", () => {
  assert.throws(() => check("a / 0"), (e: unknown) => e instanceof ExprError && e.rule === "expr-types");
  assert.equal(check("a / b").type, "int");
});

test("names: an unknown identifier is no-unknown-names", () => {
  assert.throws(() => check("a > zzz"), (e: unknown) => e instanceof ExprError && e.rule === "no-unknown-names");
});

test("syntax: malformed input is expr-syntax", () => {
  assert.throws(() => parseExpr("a +"), (e: unknown) => e instanceof ExprError && e.rule === "expr-syntax");
  assert.throws(() => parseExpr("a $ b"), (e: unknown) => e instanceof ExprError && e.rule === "expr-syntax");
});

test("euclidean division matches Lean's Int division; division by zero is 0", () => {
  assert.equal(ediv(-7n, 2n), -4n);
  assert.equal(ediv(7n, 2n), 3n);
  assert.equal(ediv(7n, -2n), -3n);
  assert.equal(ediv(-7n, -2n), 4n);
  assert.equal(ediv(5n, 0n), 0n);
});
