// The system under test (SUT): any program, in any language, that speaks the gatekeeper test protocol
// over stdin/stdout, one JSON object per line (docs/plan/10-functional-testing.md):
//
//   -> {"op":"reset","state":{...full state...}}            <- {"ok":true}
//   -> {"op":"step","event":"E","params":{...}}             <- {"applied":true|false,"state":{...full state...}}
//
// Two opt-in extensions (same protocol version, chosen for the run, never required of a SUT):
//   observe   the SUT reports only some fields. The reset request then carries "observe":["f",...]; answers
//             must contain those fields, other spec fields are ignored if present. Only they are compared.
//   initial   the SUT can only reset to the spec's initial state. The reset request then carries
//             "initial":true (and still the full initial state); other start states are reached by events.
//
// Values use the trace encoding: enum member names, ints as decimal strings (JSON numbers are accepted
// in answers), bools as JSON booleans. An answer {"error":"..."} is a failure of that step. End of input
// means the run is over; the SUT should exit.
import type { Value } from "./expr.js";
import type { Params, State } from "./interpreter.js";
import { LineProcess, LineProcessError } from "./lineproc.js";
import type { ScalarType, Spec } from "./spec.js";

export interface SutStep {
  applied: boolean;
  state: State;
}

// What a SUT can do. `observe` lists the fields it reports (undefined: every field); `resetsTo` says whether
// reset can arrange any state ("any", the default) or only the spec's initial state ("initial").
export interface SutCapabilities {
  observe?: string[];
  resetsTo?: "any" | "initial";
}

export interface Sut extends SutCapabilities {
  reset(state: State): Promise<void>;
  step(event: string, params: Params): Promise<SutStep>;
  close(): void;
  // Gives up on the request in flight (a case ran past --case-timeout): the next request starts afresh.
  abort?(): void;
}

// The SUT broke the protocol, crashed, timed out or reported an error. It is a test failure, never an
// oracle failure.
export class SutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SutError";
  }
}

export function encodeWire(t: ScalarType, v: Value): string | boolean {
  return t.kind === "int" ? String(v) : (v as string | boolean);
}

export function encodeState(spec: Spec, s: State): Record<string, string | boolean> {
  return Object.fromEntries(spec.fields.map((f) => [f.name, encodeWire(f.type, s[f.name])]));
}

export function encodeParams(spec: Spec, event: string, p: Params): Record<string, string | boolean> {
  const ev = spec.events.find((e) => e.name === event)!;
  return Object.fromEntries(ev.params.map((x) => [x.name, encodeWire(x.type, p[x.name])]));
}

// Checks an `observe` list against the spec (known names, no duplicates, at least one) and returns it in
// field order.
export function checkObserve(spec: Spec, observe: string[], where: string): string[] {
  if (observe.length === 0) throw new Error(`${where} must name at least one field`);
  for (const n of observe) {
    if (!spec.fields.some((f) => f.name === n)) throw new Error(`${where}: ${n} is not a field of ${spec.name}`);
  }
  if (new Set(observe).size !== observe.length) throw new Error(`${where} names a field twice`);
  return spec.fields.map((f) => f.name).filter((n) => observe.includes(n));
}

// Decodes a state from an SUT answer. Any value of the right JSON type is accepted (an out-of-range int is a
// divergence the comparison reports, not a protocol error); a missing or mistyped field is a protocol error.
// With `observe`, only those fields are read (and required); other spec fields are ignored.
export function decodeSutState(spec: Spec, raw: unknown, observe?: string[]): State {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) throw new SutError("state must be an object");
  const o = raw as Record<string, unknown>;
  const s: State = {};
  for (const f of spec.fields) {
    if (observe && !observe.includes(f.name)) continue;
    const v = o[f.name];
    if (v === undefined) throw new SutError(`state is missing field "${f.name}"`);
    if (f.type.kind === "int") {
      if (typeof v === "number" && Number.isSafeInteger(v)) s[f.name] = BigInt(v);
      else if (typeof v === "string" && /^-?\d+$/.test(v)) s[f.name] = BigInt(v);
      else throw new SutError(`field "${f.name}" must be an integer, found ${JSON.stringify(v)}`);
    } else if (f.type.kind === "bool") {
      if (typeof v !== "boolean") throw new SutError(`field "${f.name}" must be true or false, found ${JSON.stringify(v)}`);
      s[f.name] = v;
    } else {
      if (typeof v !== "string") throw new SutError(`field "${f.name}" must be a member name of ${f.type.of}, found ${JSON.stringify(v)}`);
      s[f.name] = v;
    }
  }
  const extra = Object.keys(o).filter((k) => !spec.fields.some((f) => f.name === k));
  if (extra.length) throw new SutError(`state has unknown field "${extra[0]}"`);
  return s;
}

function parseAnswer(line: string): Record<string, unknown> {
  let doc: unknown;
  try {
    doc = JSON.parse(line);
  } catch {
    throw new SutError(`answer is not JSON: ${line.slice(0, 200)}`);
  }
  if (doc === null || typeof doc !== "object" || Array.isArray(doc)) throw new SutError(`answer must be a JSON object: ${line.slice(0, 200)}`);
  const o = doc as Record<string, unknown>;
  if (o.error !== undefined) throw new SutError(`SUT reported an error: ${String(o.error)}`);
  return o;
}

// A SUT started from a shell command line. It is restarted after a crash or a timeout, so one bad test
// case does not fail the rest of the run. With `--jobs N` each worker has its own process; the process sees
// its worker number (0 to N-1) in the environment variable GATEKEEPER_WORKER, for any per-worker resource
// (a scratch database, a port) it needs.
export class ProcessSut implements Sut {
  private proc: LineProcess | undefined;
  readonly observe?: string[];
  readonly resetsTo: "any" | "initial";

  constructor(
    private spec: Spec,
    readonly command: string,
    private timeoutMs = 10_000,
    private cwd?: string,
    caps: SutCapabilities = {},
    readonly worker?: number,
  ) {
    this.observe = caps.observe && checkObserve(spec, caps.observe, "observe");
    this.resetsTo = caps.resetsTo ?? "any";
  }

  private live(): LineProcess {
    if (!this.proc || !this.proc.alive) {
      const env = this.worker === undefined ? undefined : { ...process.env, GATEKEEPER_WORKER: String(this.worker) };
      this.proc = new LineProcess("SUT", this.command, [], { shell: true, cwd: this.cwd, env });
    }
    return this.proc;
  }

  private async call(req: object): Promise<Record<string, unknown>> {
    let line: string;
    try {
      line = await this.live().request(JSON.stringify(req), this.timeoutMs);
    } catch (e) {
      if (e instanceof LineProcessError) throw new SutError(e.message);
      throw e;
    }
    return parseAnswer(line);
  }

  async reset(state: State): Promise<void> {
    const o = await this.call({
      op: "reset",
      state: encodeState(this.spec, state),
      ...(this.observe ? { observe: this.observe } : {}),
      ...(this.resetsTo === "initial" ? { initial: true } : {}),
    });
    if (o.ok !== true) throw new SutError(`reset must answer {"ok":true}, got ${JSON.stringify(o)}`);
  }

  async step(event: string, params: Params): Promise<SutStep> {
    const o = await this.call({ op: "step", event, params: encodeParams(this.spec, event, params) });
    if (typeof o.applied !== "boolean") throw new SutError(`step answer needs "applied": true or false, got ${JSON.stringify(o)}`);
    return { applied: o.applied, state: decodeSutState(this.spec, o.state, this.observe) };
  }

  abort(): void {
    this.proc?.kill();
  }

  close(): void {
    this.proc?.close();
  }
}
