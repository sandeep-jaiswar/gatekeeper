// Expression language used in guards, assignments and invariants.
// Grammar (lowest to highest precedence):
//   cond    := or ('?' cond ':' cond)?
//   or      := and ('||' and)*
//   and     := eq ('&&' eq)*
//   eq      := cmp (('==' | '!=') cmp)*
//   cmp     := in (('<' | '<=' | '>' | '>=') in)*
//   in      := add ('in' '[' expr (',' expr)* ']')?
//   add     := mul (('+' | '-') mul)*
//   mul     := unary (('*' | '/') unary)*
//   unary   := ('!' | '-') unary | primary
//   primary := INT | IDENT | 'true' | 'false' | '(' cond ')'

export type Expr =
  | { k: "int"; v: bigint }
  | { k: "bool"; v: boolean }
  | { k: "id"; name: string }
  | { k: "un"; op: "!" | "-"; e: Expr }
  | { k: "bin"; op: string; l: Expr; r: Expr }
  | { k: "in"; e: Expr; items: Expr[] }
  | { k: "cond"; c: Expr; a: Expr; b: Expr };

export type Value = bigint | boolean | string;

export class ExprError extends Error {}

type Tok = { t: "int" | "id" | "op" | "eof"; v: string; pos: number };

const TOKEN = /\s*(?:(\d+)|([A-Za-z_][A-Za-z0-9_]*)|(==|!=|<=|>=|&&|\|\||[-+*/<>!?:,()[\]]))/y;

function tokenize(src: string): Tok[] {
  const out: Tok[] = [];
  let pos = 0;
  while (pos < src.length) {
    if (/^\s*$/.test(src.slice(pos))) break;
    TOKEN.lastIndex = pos;
    const m = TOKEN.exec(src);
    if (!m) throw new ExprError(`unexpected character at ${pos} in "${src}"`);
    if (m[1] !== undefined) out.push({ t: "int", v: m[1], pos });
    else if (m[2] !== undefined) out.push({ t: "id", v: m[2], pos });
    else out.push({ t: "op", v: m[3], pos });
    pos = TOKEN.lastIndex;
  }
  out.push({ t: "eof", v: "", pos: src.length });
  return out;
}

export function parseExpr(src: string): Expr {
  const toks = tokenize(src);
  let i = 0;
  const peek = (): Tok => toks[i];
  const isOp = (v: string): boolean => peek().t === "op" && peek().v === v;
  const isKw = (v: string): boolean => peek().t === "id" && peek().v === v;
  const eat = (v: string): void => {
    if (!isOp(v)) throw new ExprError(`expected "${v}" at ${peek().pos} in "${src}"`);
    i++;
  };

  function cond(): Expr {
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
  function binary(next: () => Expr, ops: string[]): Expr {
    let l = next();
    while (peek().t === "op" && ops.includes(peek().v)) {
      const op = peek().v;
      i++;
      l = { k: "bin", op, l, r: next() };
    }
    return l;
  }
  const or = (): Expr => binary(and, ["||"]);
  const and = (): Expr => binary(eq, ["&&"]);
  const eq = (): Expr => binary(cmp, ["==", "!="]);
  const cmp = (): Expr => binary(inExpr, ["<", "<=", ">", ">="]);
  function inExpr(): Expr {
    const e = add();
    if (isKw("in")) {
      i++;
      eat("[");
      const items: Expr[] = [cond()];
      while (isOp(",")) {
        i++;
        items.push(cond());
      }
      eat("]");
      return { k: "in", e, items };
    }
    return e;
  }
  const add = (): Expr => binary(mul, ["+", "-"]);
  const mul = (): Expr => binary(unary, ["*", "/"]);
  function unary(): Expr {
    if (isOp("!") || isOp("-")) {
      const op = peek().v as "!" | "-";
      i++;
      return { k: "un", op, e: unary() };
    }
    return primary();
  }
  function primary(): Expr {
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
    throw new ExprError(`unexpected token "${t.v}" at ${t.pos} in "${src}"`);
  }

  const result = cond();
  if (peek().t !== "eof") throw new ExprError(`trailing input at ${peek().pos} in "${src}"`);
  return result;
}

export function identifiers(e: Expr, out: Set<string> = new Set()): Set<string> {
  switch (e.k) {
    case "id":
      out.add(e.name);
      break;
    case "un":
      identifiers(e.e, out);
      break;
    case "bin":
      identifiers(e.l, out);
      identifiers(e.r, out);
      break;
    case "in":
      identifiers(e.e, out);
      e.items.forEach((x) => identifiers(x, out));
      break;
    case "cond":
      identifiers(e.c, out);
      identifiers(e.a, out);
      identifiers(e.b, out);
      break;
    default:
      break;
  }
  return out;
}

// Evaluates an expression. Identifiers resolve to params, then state, then enum members
// (which evaluate to their member name as a string).
export function evaluate(e: Expr, env: Record<string, Value>): Value {
  switch (e.k) {
    case "int":
      return e.v;
    case "bool":
      return e.v;
    case "id": {
      if (!(e.name in env)) throw new ExprError(`unknown identifier "${e.name}"`);
      return env[e.name];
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
          return euclidDiv(l as bigint, r as bigint);
      }
      throw new ExprError(`unknown operator ${e.op}`);
    }
  }
}

// Euclidean division, matching Lean's Int `/`. Divisors are positive literals (validator rule),
// so the remainder is always non-negative and the quotient rounds toward negative infinity.
export function euclidDiv(a: bigint, b: bigint): bigint {
  if (b <= 0n) throw new ExprError("division needs a positive divisor");
  const q = a / b;
  return a % b < 0n ? q - 1n : q;
}
