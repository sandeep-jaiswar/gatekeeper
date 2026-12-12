// `gatekeeper init [dir]`: writes a small, complete starter spec into <dir>/gatekeeper/ so a new user has a
// working example to validate, prove and edit. It never overwrites a file.
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const SCHEMA_URL =
  "https://raw.githubusercontent.com/sandeep-jaiswar/gatekeeper/main/schema/gatekeeper-spec-1.schema.json";

export const STARTER_SPEC = `# yaml-language-server: $schema=${SCHEMA_URL}
# A starter spec written by \`gatekeeper init\`. Rename it and replace the model with your own.
# Format: https://github.com/sandeep-jaiswar/gatekeeper/wiki/Writing-Specs
spec: 1
name: ticket
description: A support ticket that is assigned, resolved, reopened at most three times, and closed.

enums:
  Status: [OPEN, IN_PROGRESS, RESOLVED, CLOSED]

fields:
  status:   { type: enum, of: Status, initial: OPEN }
  assigned: { type: bool, initial: false }
  priority: { type: int, min: 1, max: 4, initial: 3 }
  reopened: { type: int, min: 0, max: 3, initial: 0 }

events:
  Assign: {}
  Resolve: {}
  Reopen: {}
  Close: {}
  SetPriority:
    to: { type: int, min: 1, max: 4 }

transitions:
  - on: Assign
    when: status == OPEN
    set: { status: IN_PROGRESS, assigned: true }
  - on: Resolve
    when: status == IN_PROGRESS
    set: { status: RESOLVED }
  - on: Reopen
    when: status == RESOLVED && reopened < 3
    set: { status: OPEN, assigned: false, reopened: reopened + 1 }
  - on: Close
    when: status == RESOLVED
    set: { status: CLOSED }
  - on: SetPriority
    when: status != CLOSED && to != priority
    set: { priority: to }

invariants:
  - name: only_open_tickets_lack_an_assignee
    expr: status == OPEN || assigned

bounds: { depth: 16, maxTraces: 20000 }
`;

export interface InitResult {
  code: number;
  lines: string[];
}

export function init(dir: string): InitResult {
  const specDir = join(dir, "gatekeeper");
  const specFile = join(specDir, "ticket.yaml");
  if (existsSync(specFile)) {
    return { code: 4, lines: [`${specFile} already exists; init never overwrites a file`] };
  }
  mkdirSync(specDir, { recursive: true });
  writeFileSync(specFile, STARTER_SPEC);
  const p = (f: string) => join(specDir, f).replace(/\\/g, "/");
  return {
    code: 0,
    lines: [
      `wrote ${p("ticket.yaml")}`,
      "",
      "next steps:",
      `  gatekeeper validate ${p("ticket.yaml")}                 # the spec is well formed`,
      `  gatekeeper check    ${p("ticket.yaml")}                 # the invariant holds in every reachable state`,
      `  gatekeeper ir       ${p("ticket.yaml")} --out ${p("ticket.ir.json")}`,
      `  gatekeeper lean     ${p("ticket.ir.json")} --out ${p("lean")} --native ${p("native")}   # prove it in Lean`,
      `  gatekeeper adapter  ${p("ticket.yaml")} --lang python --out ${p("adapter")}           # or node, go`,
      "",
      "guide: https://github.com/sandeep-jaiswar/gatekeeper/wiki/Getting-Started",
    ],
  };
}
