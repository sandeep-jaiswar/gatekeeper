# 05 — TypeScript binding (priority 2)

> **Historical.** This binding targeted the pre-release draft format and was removed before 1.0.0. Code in
> this language is tested through `gatekeeper test` adapters instead ([11-adapters.md](11-adapters.md)).

## Target users

Node.js services with stateful logic in TypeScript: BFF services, order-handling APIs, and
trading-desk backends.

## What the binding does

The service calls the Lean-compiled state machine through a Node-API addon. The addon wraps
the C ABI from `gk_order_lifecycle.h`.

## Native access

- **Node-API addon** (primary). Stable across Node versions, so one build covers Node 20
  and later. Built with `node-addon-api` and CMake.
- **WebAssembly** is not in the plan. Compiling the Lean runtime to WASM is unverified, so
  it stays out of phase 3 unless the spike shows it works.

## Packaging

- **npm package** `@gatekeeper/order-lifecycle` per spec, with prebuilt addons for
  linux-x64, linux-arm64, darwin-arm64, darwin-x64 and win32-x64, installed through
  `optionalDependencies` so each platform downloads only its own addon.
- **Generator** `gatekeeper generate --adapter typescript` writes the typed API and the
  addon source.
- **Vitest integration** `@gatekeeper/vitest`, which replays `spec/traces/` as tests.

## Generated code

```ts
// generated — do not edit
export type OrderStatus = "DRAFT" | "NEW" | "ACCEPTED" | "PARTIALLY_FILLED" | "FILLED" | "CANCELLED" | "REJECTED";
export type OrderEvent = "SUBMIT" | "ACCEPT" | "FILL" | "CANCEL" | "REJECT";
export interface OrderState { status: OrderStatus; filledQty: bigint; orderQty: bigint }
export type OrderResult =
  | { kind: "applied"; next: OrderState }
  | { kind: "rejected" };

export function apply(s: OrderState, e: OrderEvent, qty: bigint): OrderResult;
```

## Type mapping

| Spec type | ABI       | TypeScript                  |
|-----------|-----------|-----------------------------|
| int       | `uint64_t` | `bigint`                    |
| bool      | `uint8_t` | `boolean`                   |
| enum      | `uint8_t` | string-literal union        |

`bigint` is used for all 64-bit integers, because `number` cannot represent the full
range safely. The binding rejects values outside the spec's declared bounds before they
reach the addon.

## Trace harness

A Vitest file generated from the trace directory. Each trace is a `describe.each` case,
and each step is an `expect` with the step number in the message, so a divergence shows the
exact step in Vitest output.

## Configuration

```ts
// vitest.config.ts
import { defineConfig } from "vitest/config";
import { gatekeeper } from "@gatekeeper/vitest";

export default defineConfig({
  plugins: [gatekeeper({ spec: "../spec/order-lifecycle.yaml" })],
});
```

## Milestones

- T0 (spike): call a one-function Lean library from a Node-API addon on Linux and macOS.
- T1: Generator for the typed API and addon source, with bounds check.
- T2: Vitest harness with step-level assertions.
- T3: Conformance suite on Node 20 and 22, all five platforms built in CI.
- T4: `verify` script and sample in `examples/typescript-orders`.

## Definition of done

- A service imports the generated `apply` in place of its transition code and passes the
  trace harness.
- Changing a transition without regenerating the addon fails the build.
