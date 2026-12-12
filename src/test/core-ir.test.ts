// IR: deterministic bytes, the contract's shape, and an abiVersion that tracks behaviour.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { buildIR, canonicalJson, irJson } from "../ir.js";
import { mutatedSpec, orderDir, orderPath, orderSpec, personPath } from "./core-fixtures.js";
import { loadSpec } from "../spec.js";

const spec = orderSpec();

function everyNodeTyped(e: unknown): boolean {
  if (e === null || typeof e !== "object") return true;
  if (Array.isArray(e)) return e.every(everyNodeTyped);
  const o = e as Record<string, unknown>;
  if ("k" in o && !("type" in o)) return false;
  return Object.values(o).every(everyNodeTyped);
}

test("two emits of the same spec are byte-identical", () => {
  assert.equal(irJson(orderSpec()), irJson(orderSpec()));
  assert.equal(irJson(loadSpec(personPath)), irJson(loadSpec(personPath)));
});

test("the document has the contract's top-level shape and derived names", () => {
  const ir = buildIR(spec);
  assert.equal(ir.ir, 1);
  assert.equal(ir.spec, "order-lifecycle");
  assert.equal(ir.cPrefix, "gk_order_lifecycle");
  assert.equal(ir.cStateSlots, 3);
  assert.equal(ir.cMaxParams, 1);
  assert.deepEqual(ir.bounds, { depth: "6", maxTraces: "10000" });
  assert.deepEqual(Object.keys(ir), [
    "ir",
    "spec",
    "abiVersion",
    "enums",
    "fields",
    "events",
    "transitions",
    "invariants",
    "bounds",
    "cPrefix",
    "cStateSlots",
    "cMaxParams",
    "metadata", // the order example declares ids and requirements; absent for specs that do not
  ]);
});

test("fields carry slot, type, initial and slot range; enum initial is an ordinal", () => {
  const ir = buildIR(spec);
  const status = ir.fields[0] as Record<string, unknown>;
  assert.deepEqual(status, { name: "status", slot: 0, type: "enum", enum: "State", initial: 0, min: "0", max: "6" });
  const filled = ir.fields[1] as Record<string, unknown>;
  assert.deepEqual(filled, { name: "filledQty", slot: 1, type: "int", initial: "0", min: "0", max: "1000000000" });
  const person = buildIR(loadSpec(personPath));
  assert.equal((person.fields[0] as Record<string, unknown>).max, "2");
});

test("events carry index and typed params; transitions carry index, event and priority", () => {
  const ir = buildIR(spec);
  assert.deepEqual(ir.events.map((e) => e.name), ["Submit", "Accept", "Fill", "Cancel", "Reject"]);
  assert.deepEqual(ir.events[0].params, [{ name: "qty", type: "int", min: "0", max: "1000000000" }]);
  assert.equal(ir.transitions[0].event, "Submit");
  assert.equal(ir.transitions[0].priority, 0);
});

test("every expression node in the IR carries a type", () => {
  const ir = buildIR(spec);
  assert.ok(everyNodeTyped(ir.transitions));
  assert.ok(everyNodeTyped(ir.invariants));
});

test("abiVersion is the first 32 bits of SHA-256 over the canonical content (minus metadata), big-endian", () => {
  const ir = buildIR(spec) as unknown as Record<string, unknown>;
  const { abiVersion, metadata: _metadata, ...content } = ir;
  const digest = createHash("sha256").update(canonicalJson(content)).digest();
  assert.equal(abiVersion, digest.readUInt32BE(0));
  assert.ok(Number.isInteger(abiVersion) && (abiVersion as number) >= 0 && (abiVersion as number) <= 0xffffffff);
});

test("abiVersion changes when a guard changes", () => {
  const base = buildIR(spec).abiVersion;
  const changed = buildIR(mutatedSpec(orderPath, [["when: status == DRAFT && (qty > 0)", "when: status == DRAFT && (qty > 1)"]])).abiVersion;
  assert.notEqual(changed, base);
});

test("abiVersion changes when a bound changes", () => {
  const base = buildIR(spec).abiVersion;
  const changed = buildIR(mutatedSpec(orderPath, [["max: 1000000000", "max: 999999999"]])).abiVersion;
  assert.notEqual(changed, base);
});

test("abiVersion changes when an assignment changes", () => {
  const base = buildIR(spec).abiVersion;
  const changed = buildIR(mutatedSpec(orderPath, [["      status: NEW\n", "      status: ACCEPTED\n"]])).abiVersion;
  assert.notEqual(changed, base);
});

test("the emitted file on disk parses as IR version 1", () => {
  const onDisk = JSON.parse(readFileSync(join(orderDir, "order-lifecycle.ir.json"), "utf8"));
  assert.equal(onDisk.ir, 1);
  assert.equal(typeof onDisk.abiVersion, "number");
});

test("the source digest is recorded when given and does not change abiVersion", () => {
  const plain = buildIR(spec);
  const digest = "ab".repeat(32);
  const withSource = buildIR(spec, { specSha256: digest });
  assert.deepEqual(withSource.source, { specSha256: digest });
  assert.equal(withSource.abiVersion, plain.abiVersion);
  assert.equal(plain.source, undefined);
  assert.equal("source" in JSON.parse(JSON.stringify(plain)), false);
});
