// Flattens spec/traces/*.json into one tab-separated line per step, for the Java FFM spike.
// Columns: trace, stepIndex, event, qty, expectedResult, expectedStatus, expectedFilledQty, expectedOrderQty
// Usage: node flatten-traces.mjs <traces-dir>
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const dir = process.argv[2];
if (!dir) {
  console.error("usage: node flatten-traces.mjs <traces-dir>");
  process.exit(2);
}

for (const file of readdirSync(dir).filter((f) => f.endsWith(".json")).sort()) {
  const trace = JSON.parse(readFileSync(join(dir, file), "utf8"));
  trace.steps.forEach((step, i) => {
    const e = step.expect;
    console.log(
      [
        trace.name,
        i,
        step.event,
        step.params?.qty ?? 0,
        e.result,
        e.state.status,
        e.state.filledQty,
        e.state.orderQty,
      ].join("\t"),
    );
  });
}
