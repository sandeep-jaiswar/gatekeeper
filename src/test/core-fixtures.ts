// Shared helpers for the core tests. Not a test file itself (no ".test." in the name).
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import { loadSpec, specFromDocument, Spec } from "../spec.js";

const here = dirname(fileURLToPath(import.meta.url));
export const repo = resolve(here, "../..");
export const specDir = join(repo, "spec");

export const orderPath = join(specDir, "order-lifecycle.yaml");
export const personPath = join(specDir, "person-lifecycle.yaml");

export function orderSpec(): Spec {
  return loadSpec(orderPath);
}

// Reads an example or fixture file, normalising line endings so string edits match on Windows.
export function readText(path: string): string {
  return readFileSync(path, "utf8").replace(/\r\n/g, "\n");
}

// Applies exact string replacements to a file's text and validates the result as an in-memory spec.
// Each `from` must occur in the text; a missing occurrence fails the test loudly.
export function mutatedSpec(path: string, replacements: [string, string][]): Spec {
  let text = readText(path);
  for (const [from, to] of replacements) {
    if (!text.includes(from)) throw new Error(`fixture text not found: ${from}`);
    text = text.split(from).join(to);
  }
  return specFromDocument(path, parseYaml(text));
}

// Writes text to a fresh temporary file and returns its path.
export function tempFile(name: string, text: string): string {
  const dir = mkdtempSync(join(tmpdir(), "gk-core-"));
  const file = join(dir, name);
  writeFileSync(file, text);
  return file;
}
