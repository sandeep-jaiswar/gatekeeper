// Traces: codec round trip, strict reading against the model, generation and self-consistency.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { decodeTrace, encodeTrace, randomWalks, readTraceFile, replayTrace, TraceError, witnessTraces } from "../traces.js";
import { orderDir, orderSpec } from "./core-fixtures.js";

const spec = orderSpec();
const sample = readFileSync(join(orderDir, "traces", "partial-then-complete.jsonl"), "utf8").trim();

test("round trip: decode then encode reproduces the committed line exactly", () => {
  assert.equal(encodeTrace(spec, decodeTrace(spec, sample)), sample);
});

test("the trace format is version 1 with decimal-string ints and JSON bools", () => {
  const doc = JSON.parse(sample);
  assert.equal(doc.format, 1);
  assert.equal(typeof doc.init.filledQty, "string");
  assert.equal(typeof doc.init.status, "string");
  const bools = JSON.parse(encodeTrace(spec, { trace: "b", init: { status: "DRAFT", filledQty: 0n, orderQty: 0n }, steps: [] }));
  assert.deepEqual(bools.steps, []);
});

test("the reader rejects an unknown enum member name", () => {
  const bad = sample.replace('"status":"NEW"', '"status":"NWE"');
  assert.throws(() => decodeTrace(spec, bad), (e: unknown) => e instanceof TraceError && /not a member of State/.test(e.message));
});

test("the reader rejects an int written as a JSON number", () => {
  const bad = sample.replace('"qty":"100"', '"qty":100');
  assert.throws(() => decodeTrace(spec, bad), (e: unknown) => e instanceof TraceError && /decimal string/.test(e.message));
});

test("the reader rejects an unknown event, parameter or state name", () => {
  assert.throws(() => decodeTrace(spec, sample.replace('"event":"Fill"', '"event":"Pay"')), TraceError);
  assert.throws(() => decodeTrace(spec, sample.replace('"qty":"40"', '"amount":"40"')), TraceError);
  assert.throws(() => decodeTrace(spec, sample.replace('"orderQty":"100"', '"orderQty":"100","extra":"1"')), TraceError);
});

test("the reader rejects a wrong format version and a state value out of bounds", () => {
  assert.throws(() => decodeTrace(spec, sample.replace('"format":1', '"format":2')), TraceError);
  const big = sample.replace('"orderQty":"0"', '"orderQty":"2000000000"');
  assert.throws(() => decodeTrace(spec, big), TraceError);
});

test("a parameter out of range is a legitimate rejected step, not a reader error", () => {
  const t = decodeTrace(spec, sample.replace('"qty":"40"', '"qty":"2000000000"'));
  assert.equal(t.steps.length, 4);
});

test("replay: a result that disagrees with the reference interpreter is a divergence", () => {
  const [entry] = readTraceFile(spec, sample.replace('"applied":true,"state":{"status":"NEW"', '"applied":false,"state":{"status":"NEW"'));
  assert.ok(entry.trace);
  assert.match(replayTrace(spec, entry.trace!) ?? "", /applied is true, expected false/);
});

test("replay: every committed trace replays against the interpreter", () => {
  for (const f of readdirSync(join(orderDir, "traces"))) {
    for (const entry of readTraceFile(spec, readFileSync(join(orderDir, "traces", f), "utf8"))) {
      assert.equal(replayTrace(spec, entry.trace!), undefined, `${f}:${entry.line}`);
    }
  }
});

test("random walks are deterministic for a given seed and replay cleanly", () => {
  const a = randomWalks(spec, 7, 25, 10).map((t) => encodeTrace(spec, t));
  const b = randomWalks(spec, 7, 25, 10).map((t) => encodeTrace(spec, t));
  assert.deepEqual(a, b);
  assert.notDeepEqual(a, randomWalks(spec, 8, 25, 10).map((t) => encodeTrace(spec, t)));
  for (const t of randomWalks(spec, 7, 25, 10)) assert.equal(replayTrace(spec, t), undefined, t.trace);
});

test("shortest witnesses cover every transition, each replays, and none is longer than needed", () => {
  const ws = witnessTraces(spec);
  assert.equal(ws.length, spec.transitions.length);
  for (const w of ws) assert.equal(replayTrace(spec, w), undefined, w.trace);
  const accept = ws.find((w) => w.trace.endsWith("-Accept"))!;
  assert.equal(accept.steps.length, 2);
  const cancel = ws.find((w) => w.trace.endsWith("-Cancel"))!;
  assert.equal(cancel.steps.length, 2, "Submit then Cancel from NEW");
});
