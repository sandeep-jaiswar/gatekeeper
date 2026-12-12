// Typed expression language for `when` clauses, `set` right-hand sides and invariants.
//
// Grammar (lowest to highest precedence):
//   cond    := or ('?' cond ':' cond)?
//   or      := and ('||' and)*
//   and     := eq ('&&' eq)*
//   eq      := cmp (('==' | '!=') cmp)*
//   cmp     := in (('<' | '<=' | '>' | '>=') in)*
//   in      := add ('in' '[' cond (',' cond)* ']')?
//   add     := mul (('+' | '-') mul)*
//   mul     := unary (('*' | '/') unary)*
//   unary   := ('!' | '-') unary | primary
//   primary := INT | IDENT | 'true' | 'false' | '(' cond ')'
//
// Parsing produces a RawExpr (names unresolved). typecheck() resolves names against a TypeEnv and
// produces a typed Expr in which every node carries its type. Generators never re-infer types.

export type Value = bigint | boolean | string; // int, bool, enum member name

export type ExprType = "int" | "bool" | string; // a string here is an enum name

export type BinOp = "+" | "-" | "*" | "/" | "<" | "<=" | ">" | ">=" | "==" | "!=" | "&&" | "||";

export type RawExpr =
  | { k: "int"; v: bigint }
  | { k: "bool"; v: boolean }
  | { k: "id"; name: string }
  | { k: "un"; op: "!" | "-"; e: RawExpr }
  | { k: "bin"; op: BinOp; l: RawExpr; r: RawExpr }
  | { k: "in"; e: RawExpr; items: RawExpr[] }
  | { k: "cond"; c: RawExpr; a: RawExpr; b: RawExpr };

export type Expr =
  | { k: "int"; v: bigint; type: "int" }
  | { k: "bool"; v: boolean; type: "bool" }
  | { k: "enum"; enum: string; member: string; type: string }
  | { k: "ref"; name: string; scope: "field" | "param"; type: ExprType }
  | { k: "un"; op: "!" | "-"; e: Expr; type: ExprType }
  | { k: "bin"; op: BinOp; l: Expr; r: Expr; type: ExprType }
  | { k: "cond"; c: Expr; a: Expr; b: Expr; type: ExprType }
  | { k: "in"; e: Expr; items: Expr[]; type: "bool" };

// rule is a rule id from the spec contract: expr-syntax, expr-types or no-unknown-names. pos, when
// known, is the 0-based offset in the expression source where the problem is.
export class ExprError extends Error {
  constructor(
    public rule: string,
    message: string,
    public pos?: number,
  ) {
    super(message);
    this.name = "ExprError";
  }
}

export interface TypeEnv {
  // A field or parameter visible in the current scope.
  ref(name: string): { scope: "field" | "param"; type: ExprType } | undefined;
  // The enum that owns a member name.
  enumOf(member: string): string | undefined;
}

type Tok = { t: "int" | "id" | "op" | "eof"; v: string; pos: number };

const TOKEN = /\s*(?:(\d+)|([A-Za-z_][A-Za-z0-9_]*)|(==|!=|<=|>=|&&|\|\||[-+*/<>!?:,()[\]]))/y;

function tokenize(src: string): Tok[] {
  const out: Tok[] = [];
  let pos = 0;
  while (pos < src.length) {
    if (/^\s*$/.test(src.slice(pos))) break;
    TOKEN.lastIndex = pos;
    const m = TOKEN.exec(src);
    if (!m) throw new ExprError("expr-syntax", `unexpected character at ${pos} in "${src}"`, pos);
    if (m[1] !== undefined) out.push({ t: "int", v: m[1], pos });
    else if (m[2] !== undefined) out.push({ t: "id", v: m[2], pos });
    else out.push({ t: "op", v: m[3], pos });
    pos = TOKEN.lastIndex;
  }
  out.push({ t: "eof", v: "", pos: src.length });
  return out;
}

export function parseExpr(src: string): RawExpr {
  const toks = tokenize(src);
  let i = 0;
  const peek = (): Tok => toks[i];
  const isOp = (v: string): boolean => peek().t === "op" && peek().v === v;
  const isKw = (v: string): boolean => peek().t === "id" && peek().v === v;
  const eat = (v: string): void => {
    if (!isOp(v)) throw new ExprError("expr-syntax", `expected "${v}" at ${peek().pos} in "${src}"`, peek().pos);
    i++;
  };

  function cond(): RawExpr {
    const c = or();
    if (isOp("?")) {
      i++;
      const a = cond();
      eat(":");
      const b = cond();
      return { k: "cond", c, a, b };
    }
    return c;
  }
  function binary(next: () => RawExpr, ops: BinOp[]): RawExpr {
    let l = next();
    while (peek().t === "op" && ops.includes(peek().v as BinOp)) {
      const op = peek().v as BinOp;
      i++;
      l = { k: "bin", op, l, r: next() };
    }
    return l;
  }
  const or = (): RawExpr => binary(and, ["||"]);
  const and = (): RawExpr => binary(eq, ["&&"]);
  const eq = (): RawExpr => binary(cmp, ["==", "!="]);
  const cmp = (): RawExpr => binary(inExpr, ["<", "<=", ">", ">="]);
  function inExpr(): RawExpr {
    const e = add();
    if (isKw("in")) {
      i++;
      eat("[");
      const items: RawExpr[] = [cond()];
      while (isOp(",")) {
        i++;
        items.push(cond());
      }
      eat("]");
      return { k: "in", e, items };
    }
    return e;
  }
  const add = (): RawExpr => binary(mul, ["+", "-"]);
  const mul = (): RawExpr => binary(unary, ["*", "/"]);
  function unary(): RawExpr {
    if (isOp("!") || isOp("-")) {
      const op = peek().v as "!" | "-";
      i++;
      return { k: "un", op, e: unary() };
    }
    return primary();
  }
  function primary(): RawExpr {
    const t = peek();
    if (t.t === "int") {
      i++;
      return { k: "int", v: BigInt(t.v) };
    }
    if (t.t === "id") {
      i++;
      if (t.v === "true") return { k: "bool", v: true };
      if (t.v === "false") return { k: "bool", v: false };
      return { k: "id", name: t.v };
    }
    if (isOp("(")) {
      i++;
      const e = cond();
      eat(")");
      return e;
    }
    throw new ExprError("expr-syntax", `unexpected token "${t.v}" at ${t.pos} in "${src}"`, t.pos);
  }

  const result = cond();
  if (peek().t !== "eof") throw new ExprError("expr-syntax", `trailing input at ${peek().pos} in "${src}"`, peek().pos);
  return result;
}

// Resolves names and checks types. Throws ExprError with rule expr-types or no-unknown-names.
export function typecheck(raw: RawExpr, env: TypeEnv): Expr {
  const need = (e: Expr, t: ExprType, what: string): void => {
    if (e.type !== t) throw new ExprError("expr-types", `${what} needs ${t}, found ${e.type}`);
  };
  const tc = (r: RawExpr): Expr => {
    switch (r.k) {
      case "int":
        return { k: "int", v: r.v, type: "int" };
      case "bool":
        return { k: "bool", v: r.v, type: "bool" };
      case "id": {
        const ref = env.ref(r.name);
        if (ref) return { k: "ref", name: r.name, scope: ref.scope, type: ref.type };
        const en = env.enumOf(r.name);
        if (en !== undefined) return { k: "enum", enum: en, member: r.name, type: en };
        throw new ExprError("no-unknown-names", `unknown name "${r.name}"`);
      }
      case "un": {
        const e = tc(r.e);
        if (r.op === "!") {
          need(e, "bool", "!");
          return { k: "un", op: "!", e, type: "bool" };
        }
        need(e, "int", "unary -");
        return { k: "un", op: "-", e, type: "int" };
      }
      case "cond": {
        const c = tc(r.c);
        need(c, "bool", "condition of ?:");
        const a = tc(r.a);
        const b = tc(r.b);
        if (a.type !== b.type) throw new ExprError("expr-types", `?: branches differ (${a.type} vs ${b.type})`);
        return { k: "cond", c, a, b, type: a.type };
      }
      case "in": {
        const e = tc(r.e);
        const items = r.items.map(tc);
        for (const x of items) {
          if (x.type !== e.type) throw new ExprError("expr-types", `in-list item has type ${x.type}, expected ${e.type}`);
        }
        return { k: "in", e, items, type: "bool" };
      }
      case "bin": {
        const l = tc(r.l);
        const rr = tc(r.r);
        const op = r.op;
        if (op === "&&" || op === "||") {
          need(l, "bool", op);
          need(rr, "bool", op);
          return { k: "bin", op, l, r: rr, type: "bool" };
        }
        if (op === "==" || op === "!=") {
          if (l.type !== rr.type) throw new ExprError("expr-types", `${op} compares ${l.type} with ${rr.type}`);
          return { k: "bin", op, l, r: rr, type: "bool" };
        }
        need(l, "int", op);
        need(rr, "int", op);
        if (op === "/") {
          const d = constInt(rr);
          if (d !== undefined && d === 0n) throw new ExprError("expr-types", "division by a constant zero");
        }
        if (op === "<" || op === "<=" || op === ">" || op === ">=") return { k: "bin", op, l, r: rr, type: "bool" };
        return { k: "bin", op, l, r: rr, type: "int" };
      }
    }
  };
  return tc(raw);
}

// The value of an integer constant expression (a literal, possibly negated), or undefined.
export function constInt(e: Expr): bigint | undefined {
  if (e.k === "int") return e.v;
  if (e.k === "un" && e.op === "-") {
    const v = constInt(e.e);
    return v === undefined ? undefined : -v;
  }
  return undefined;
}

// All integer literals in an expression (used to pick boundary candidates).
export function literalsIn(e: Expr, out: bigint[] = []): bigint[] {
  switch (e.k) {
    case "int":
      out.push(e.v);
      break;
    case "un":
      literalsIn(e.e, out);
      break;
    case "bin":
      literalsIn(e.l, out);
      literalsIn(e.r, out);
      break;
    case "in":
      literalsIn(e.e, out);
      e.items.forEach((x) => literalsIn(x, out));
      break;
    case "cond":
      literalsIn(e.c, out);
      literalsIn(e.a, out);
      literalsIn(e.b, out);
      break;
    default:
      break;
  }
  return out;
}

// Canonical JSON form used by the IR. Every node carries its type; integers are decimal strings.
export function exprJson(e: Expr): Record<string, unknown> {
  switch (e.k) {
    case "int":
      return { k: "int", v: e.v.toString(), type: "int" };
    case "bool":
      return { k: "bool", v: e.v, type: "bool" };
    case "enum":
      return { k: "enum", enum: e.enum, member: e.member, type: e.type };
    case "ref":
      return { k: "ref", name: e.name, scope: e.scope, type: e.type };
    case "un":
      return { k: "un", op: e.op, e: exprJson(e.e), type: e.type };
    case "bin":
      return { k: "bin", op: e.op, l: exprJson(e.l), r: exprJson(e.r), type: e.type };
    case "cond":
      return { k: "cond", c: exprJson(e.c), a: exprJson(e.a), b: exprJson(e.b), type: e.type };
    case "in":
      return { k: "in", e: exprJson(e.e), items: e.items.map(exprJson), type: "bool" };
  }
}

// Evaluates a typed expression. Integer arithmetic is unbounded (mathematical), as the contract
// requires; results are range-checked by the caller when stored. Division is Euclidean, matching
// Lean's Int division, and division by zero yields 0 (also Lean's convention).
export function evaluate(e: Expr, env: Record<string, Value>): Value {
  switch (e.k) {
    case "int":
      return e.v;
    case "bool":
      return e.v;
    case "enum":
      return e.member;
    case "ref": {
      const v = env[e.name];
      if (v === undefined) throw new Error(`no value for "${e.name}"`);
      return v;
    }
    case "un": {
      const v = evaluate(e.e, env);
      if (e.op === "!") return !(v as boolean);
      return -(v as bigint);
    }
    case "cond":
      return evaluate(e.c, env) ? evaluate(e.a, env) : evaluate(e.b, env);
    case "in": {
      const v = evaluate(e.e, env);
      return e.items.some((x) => evaluate(x, env) === v);
    }
    case "bin": {
      if (e.op === "&&") return (evaluate(e.l, env) as boolean) && (evaluate(e.r, env) as boolean);
      if (e.op === "||") return (evaluate(e.l, env) as boolean) || (evaluate(e.r, env) as boolean);
      const l = evaluate(e.l, env);
      const r = evaluate(e.r, env);
      switch (e.op) {
        case "==":
          return l === r;
        case "!=":
          return l !== r;
        case "<":
          return (l as bigint) < (r as bigint);
        case "<=":
          return (l as bigint) <= (r as bigint);
        case ">":
          return (l as bigint) > (r as bigint);
        case ">=":
          return (l as bigint) >= (r as bigint);
        case "+":
          return (l as bigint) + (r as bigint);
        case "-":
          return (l as bigint) - (r as bigint);
        case "*":
          return (l as bigint) * (r as bigint);
        case "/":
          return ediv(l as bigint, r as bigint);
      }
      throw new Error(`unknown operator ${e.op}`);
    }
  }
}

// Euclidean division (Lean's Int `/`): the remainder is always non-negative. Division by zero is 0.
export function ediv(a: bigint, b: bigint): bigint {
  if (b === 0n) return 0n;
  const q = a / b; // truncates toward zero
  const r = a - b * q;
  if (r >= 0n) return q;
  return b > 0n ? q - 1n : q + 1n;
}
