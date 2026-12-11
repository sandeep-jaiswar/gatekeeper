// gatekeeper adapter runtime for Node (ES module, no dependencies).
//
// Serves an implementation over the `gatekeeper test` protocol (docs/plan/10-functional-testing.md): one JSON
// request per line on stdin, one JSON answer per line on stdout. The implementation never sees JSON. It gets
// typed values and implements three methods:
//
//   reset(state)    arrange this state (generated cases start from the initial state)
//   apply(event)    run one event, return true when it applied, false when it was rejected
//   snapshot()      return the current state
//
// Values: ints are JS numbers when the declared range fits in a safe integer, BigInt otherwise; bools are
// booleans; enum values are member-name strings. An event is an object { type: "<Event>", ...params }.
//
// Usage with a generated schema (gatekeeper adapter <spec> --lang node):
//   import { serve } from "./gatekeeper-adapter.mjs";
//   import { schema } from "./counter.types.mjs";
//   serve(new MyCounter(), schema);
// The schema can also be written by hand; see makeCodec below.
import { createInterface } from "node:readline";

export const RUNTIME_VERSION = 1;

const SAFE_MIN = BigInt(Number.MIN_SAFE_INTEGER);
const SAFE_MAX = BigInt(Number.MAX_SAFE_INTEGER);

// A scalar type is { kind: "int", min: "<dec>", max: "<dec>" } | { kind: "bool" } | { kind: "enum", members: [...] }.
function isBig(t) {
  return t.kind === "int" && (BigInt(t.min) < SAFE_MIN || BigInt(t.max) > SAFE_MAX);
}

function decodeValue(t, raw, where) {
  if (t.kind === "int") {
    let v;
    if (typeof raw === "string" && /^-?\d+$/.test(raw)) v = BigInt(raw);
    else if (typeof raw === "number" && Number.isSafeInteger(raw)) v = BigInt(raw);
    else throw new Error(`${where}: expected an integer, got ${JSON.stringify(raw)}`);
    return isBig(t) ? v : Number(v);
  }
  if (t.kind === "bool") {
    if (typeof raw !== "boolean") throw new Error(`${where}: expected true or false, got ${JSON.stringify(raw)}`);
    return raw;
  }
  if (typeof raw !== "string" || !t.members.includes(raw)) {
    throw new Error(`${where}: expected one of ${t.members.join(", ")}, got ${JSON.stringify(raw)}`);
  }
  return raw;
}

function encodeValue(t, v, where) {
  if (t.kind === "int") {
    if (typeof v === "bigint") return v.toString();
    if (typeof v === "number" && Number.isInteger(v)) return String(v);
    throw new Error(`${where}: expected an integer, got ${String(v)}`);
  }
  if (t.kind === "bool") {
    if (typeof v !== "boolean") throw new Error(`${where}: expected true or false, got ${String(v)}`);
    return v;
  }
  if (!t.members.includes(v)) throw new Error(`${where}: ${String(v)} is not one of ${t.members.join(", ")}`);
  return v;
}

// schema: { fields: [{ name, type }], events: [{ name, params: [{ name, type }] }] }
export function makeCodec(schema) {
  const events = new Map(schema.events.map((e) => [e.name, e]));
  return {
    decodeState(raw) {
      if (raw === null || typeof raw !== "object") throw new Error("state must be an object");
      const s = {};
      for (const f of schema.fields) s[f.name] = decodeValue(f.type, raw[f.name], `state.${f.name}`);
      return s;
    },
    encodeState(s) {
      if (s === null || typeof s !== "object") throw new Error(`snapshot() must return a state object, got ${String(s)}`);
      const out = {};
      for (const f of schema.fields) {
        if (!(f.name in s)) throw new Error(`snapshot() is missing field ${f.name}`);
        out[f.name] = encodeValue(f.type, s[f.name], `snapshot().${f.name}`);
      }
      return out;
    },
    decodeEvent(name, raw) {
      const ev = events.get(name);
      if (!ev) throw new Error(`unknown event ${name}`);
      const e = { type: name };
      for (const p of ev.params) e[p.name] = decodeValue(p.type, (raw ?? {})[p.name], `${name}.${p.name}`);
      return e;
    },
  };
}

// Answers one request line. Exported for tests and for hosts that own their own transport.
export async function handle(model, codec, line) {
  let req;
  try {
    req = JSON.parse(line);
  } catch {
    return { error: "request is not JSON" };
  }
  try {
    if (req.op === "reset") {
      await model.reset(codec.decodeState(req.state));
      return { ok: true };
    }
    if (req.op === "step") {
      const applied = await model.apply(codec.decodeEvent(req.event, req.params));
      if (typeof applied !== "boolean") throw new Error(`apply() must return true or false, got ${String(applied)}`);
      return { applied, state: codec.encodeState(await model.snapshot()) };
    }
    return { error: `unknown op ${String(req.op)}` };
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) };
  }
}

// Serves the protocol until end of input. Requests are handled strictly in order, so apply() may be async.
export function serve(model, schemaOrCodec, { input = process.stdin, output = process.stdout } = {}) {
  const codec = "decodeState" in schemaOrCodec ? schemaOrCodec : makeCodec(schemaOrCodec);
  const rl = createInterface({ input });
  let chain = Promise.resolve();
  rl.on("line", (line) => {
    if (!line.trim()) return;
    chain = chain.then(async () => {
      const answer = await handle(model, codec, line);
      output.write(JSON.stringify(answer) + "\n");
    });
  });
  return new Promise((resolve) => rl.on("close", () => chain.then(resolve)));
}
