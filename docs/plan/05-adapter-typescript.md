# 05 — TypeScript adapter (priority 2)

## Target users

Node.js services and front-end-heavy teams with stateful logic in TypeScript (order
UIs with client-side state rules, BFF services, trading-desk web tools).

## Packaging

- **npm package** `@spec-gate/vitest` as the primary integration, with a
  `@spec-gate/jest` variant later if demand appears.
- Scripts:
  - `spec-gate generate --adapter typescript` writes `*.spec-gate.ts` driver stubs and the
    Vitest harness file.
  - `vitest run` executes the harness like any other test file.

Because the core is a Node CLI in the leading option (see
[02-core-architecture.md](02-core-architecture.md)), this adapter needs no extra runtime.

## Generated code

```ts
// generated — do not edit
export type OrderLifecycleEvent = "Submit" | "Accept" | "Fill" | "Cancel" | "Reject";
export type ApplyResult = "Applied" | "Rejected";

export interface OrderLifecycleDriver {
  reset(): void;
  apply(event: OrderLifecycleEvent, params: Record<string, number | string | boolean>): ApplyResult;
  snapshot(): Record<string, number | string | boolean>;
}
```

The team implements `OrderLifecycleDriverImpl` against the real module. The harness is a
Vitest file using `describe.each` over trace files, with `expect` calls on each step so
failures show the exact step in Vitest output.

## Type mapping

`int` → `number`, guarded at generation time: bounds above `Number.MAX_SAFE_INTEGER`
are rejected, since silent precision loss would hide real divergences. `bool` →
`boolean`, `string` → `string`, enum → string-literal union.

## Configuration

```ts
// vitest.config.ts
import { defineConfig } from "vitest/config";
import { specGate } from "@spec-gate/vitest";

export default defineConfig({
  plugins: [
    specGate({
      spec: "../spec/order-lifecycle.yaml",
      driver: "./src/spec/orderLifecycleDriver.ts",
    }),
  ],
});
```

## Milestones

- T1: Driver stub generator and type mapping, with bounds check.
- T2: Vitest harness replaying traces with step-level assertions.
- T3: Passes the conformance suite on Node 20 and 22.
- T4: `verify` script and a sample in `examples/typescript-orders`.
- T5: Shared trace-file reader reused by the core test suite, so the TypeScript core and
  adapter stay in sync.

## Definition of done

- A team adds the package, writes one driver file, and gets step-level failures in
  Vitest output when a transition changes.
- The conformance suite passes on the reference implementation and fails on the broken
  one, with the expected report.
