// T0 spike: replay spec/traces/*.json through the Node-API addon and compare every step.
// Usage: node replay.mjs <path-to-gk_addon.node> <traces-dir>
import { createRequire } from "node:module";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const require = createRequire(import.meta.url);
const { step } = require(process.argv[2]);
const dir = process.argv[3];

// Index order must match the spec (types.State and the events list).
const STATUS = ["DRAFT", "NEW", "ACCEPTED", "PARTIALLY_FILLED", "FILLED", "CANCELLED", "REJECTED"];
const EVENT = ["Submit", "Accept", "Fill", "Cancel", "Reject"];

let steps = 0;
let failures = 0;
for (const file of readdirSync(dir).filter((f) => f.endsWith(".json")).sort()) {
  const trace = JSON.parse(readFileSync(join(dir, file), "utf8"));
  let state = { status: 0, filledQty: 0, orderQty: 0 };
  trace.steps.forEach((st, i) => {
    const r = step(state, EVENT.indexOf(st.event), st.params?.qty ?? 0);
    const got = {
      result: r.applied ? "Applied" : "Rejected",
      state: { status: STATUS[r.next.status], filledQty: r.next.filledQty, orderQty: r.next.orderQty },
    };
    const exp = st.expect;
    steps++;
    const ok =
      exp.result === got.result &&
      exp.state.status === got.state.status &&
      exp.state.filledQty === got.state.filledQty &&
      exp.state.orderQty === got.state.orderQty;
    if (!ok) {
      failures++;
      if (failures <= 5) {
        console.log(`DIVERGE ${trace.name} step ${i} (${st.event}): expected ${JSON.stringify(exp)}, got ${JSON.stringify(got)}`);
      }
    }
    state = r.next;
  });
}
console.log(`${steps} steps checked, ${failures} divergences`);
process.exit(failures > 0 ? 1 : 0);
