// The published JSON Schema for spec format 1 (schema/gatekeeper-spec-1.schema.json).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { Ajv2020 } from "ajv/dist/2020.js";
import { parse as parseYaml } from "yaml";
import { SCHEMA_URL, STARTER_SPEC } from "../init.js";
import { repo } from "./core-fixtures.js";

const schemaPath = join(repo, "schema", "gatekeeper-spec-1.schema.json");
const schema = JSON.parse(readFileSync(schemaPath, "utf8")) as object;
const validate = new Ajv2020({ allErrors: true, strict: true }).compile(schema);

const check = (text: string): boolean => validate(parseYaml(text)) as boolean;
const read = (...p: string[]): string => readFileSync(join(repo, ...p), "utf8");

const valid: [string, string][] = [
  ["spec/counter.yaml", read("spec", "counter.yaml")],
  ["spec/invalid/valid-base.yaml", read("spec", "invalid", "valid-base.yaml")],
  ["starter spec from init", STARTER_SPEC],
];
for (const ex of readdirSync(join(repo, "examples"), { withFileTypes: true })) {
  if (!ex.isDirectory()) continue;
  const dir = join(repo, "examples", ex.name, "spec");
  try {
    for (const f of readdirSync(dir).filter((x) => x.endsWith(".yaml"))) {
      valid.push([`examples/${ex.name}/spec/${f}`, read("examples", ex.name, "spec", f)]);
    }
  } catch {
    // an example without a spec directory
  }
}

for (const [name, text] of valid) {
  test(`schema accepts ${name}`, () => {
    assert.ok(check(text), JSON.stringify(validate.errors));
  });
}

test("the schema covers the shipped examples", () => {
  assert.ok(valid.some(([n]) => n.includes("order-lifecycle")));
  assert.ok(valid.some(([n]) => n.includes("person-lifecycle")));
});

test("schema rejects the structural invalid fixtures", () => {
  const dir = join(repo, "spec", "invalid");
  const fixtures = readdirSync(dir).filter((f) => f.startsWith("schema-") && f.endsWith(".yaml"));
  assert.ok(fixtures.length > 0);
  for (const f of fixtures) assert.equal(check(read("spec", "invalid", f)), false, f);
  // spec-version is structural too: only `spec: 1` is valid.
  assert.equal(check(read("spec", "invalid", "spec-version.yaml")), false);
});

test("schema rejects a few more structural defects", () => {
  const base = read("spec", "counter.yaml");
  assert.ok(check(base));
  assert.equal(check(base.replace(/^spec: 1/m, "spec: 2")), false);
  assert.equal(check(`${base}\nextra: 1\n`), false);
  assert.equal(check("spec: 1\nname: x\nfields:\n  a: { type: int, min: 0, max: 1 }\n"), false, "initial is required");
  assert.equal(check("spec: 1\nname: x\nenums:\n  E: []\n"), false, "an enum needs members");
  assert.equal(check("spec: 1\nname: x\nbounds: { depth: -1 }\n"), false);
});

test("init writes the schema modeline and it points at the schema on main", () => {
  assert.ok(STARTER_SPEC.startsWith(`# yaml-language-server: $schema=${SCHEMA_URL}\n`));
  assert.equal((schema as { $id: string }).$id, SCHEMA_URL);
  assert.ok(SCHEMA_URL.endsWith("/main/schema/gatekeeper-spec-1.schema.json"));
});

test("the schema is shipped in the package files", () => {
  const pkg = JSON.parse(read("package.json")) as { files: string[] };
  assert.ok(pkg.files.includes("schema"));
});
