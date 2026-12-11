#!/usr/bin/env node
// A system under test for any spec, answered by gatekeeper's reference interpreter. It speaks the test
// protocol (src/sut.ts) and is useful to self-test a run: `gatekeeper test <spec> --sut "node
// tools/reference_sut.mjs <spec>"` must pass, and every step of it cross-checks the Lean oracle against the
// interpreter. It also shows the protocol in ~40 lines. Requires `npm run build`.
import { createInterface } from "node:readline";
import { loadSpec } from "../dist/spec.js";
import { step } from "../dist/interpreter.js";
import { decodeSutState, encodeState } from "../dist/sut.js";

const spec = loadSpec(process.argv[2]);
let state;

function decodeParams(event, raw) {
  const ev = spec.events.find((e) => e.name === event);
  if (!ev) throw new Error(`unknown event ${event}`);
  const out = {};
  for (const p of ev.params) {
    const v = raw[p.name];
    out[p.name] = p.type.kind === "int" ? BigInt(v) : v;
  }
  return out;
}

createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  let answer;
  try {
    const req = JSON.parse(line);
    if (req.op === "reset") {
      state = decodeSutState(spec, req.state);
      answer = { ok: true };
    } else if (req.op === "step") {
      const r = step(spec, state, req.event, decodeParams(req.event, req.params ?? {}));
      state = r.next;
      answer = { applied: r.applied, state: encodeState(spec, state) };
    } else {
      answer = { error: `unknown op ${req.op}` };
    }
  } catch (e) {
    answer = { error: String(e.message ?? e) };
  }
  process.stdout.write(JSON.stringify(answer) + "\n");
});
