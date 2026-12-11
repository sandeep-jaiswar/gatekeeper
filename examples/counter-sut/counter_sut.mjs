// A hand-written counter (spec/counter.yaml) speaking the gatekeeper test protocol on stdin/stdout.
// It is the "production code" under test: nothing here is generated from the spec.
//   node counter_sut.mjs              correct implementation
//   node counter_sut.mjs --bug no-done   reaching 10 leaves the counter RUNNING (should become DONE)
//   node counter_sut.mjs --bug restart   Start is accepted again once DONE (should be rejected)
import { createInterface } from "node:readline";

const bug = process.argv.includes("--bug") ? process.argv[process.argv.indexOf("--bug") + 1] : undefined;

let state = { phase: "IDLE", count: 0, armed: false };

function step(event, params) {
  const s = state;
  if (event === "Start") {
    if (s.phase === "IDLE" || (bug === "restart" && s.phase === "DONE")) {
      state = { ...s, phase: "RUNNING", armed: true };
      return true;
    }
    return false;
  }
  if (event === "Tick") {
    const by = Number(params.by);
    if (!Number.isInteger(by) || by < 0 || by > 3) return false;
    if (s.phase !== "RUNNING") return false;
    const next = s.count + by;
    if (next < 10) {
      state = { ...s, count: next };
      return true;
    }
    if (next === 10) {
      state = { ...s, count: 10, phase: bug === "no-done" ? "RUNNING" : "DONE" };
      return true;
    }
    return false;
  }
  throw new Error(`unknown event ${event}`);
}

const wire = () => ({ phase: state.phase, count: String(state.count), armed: state.armed });

const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  let answer;
  try {
    const req = JSON.parse(line);
    if (req.op === "reset") {
      state = { phase: req.state.phase, count: Number(req.state.count), armed: req.state.armed };
      answer = { ok: true };
    } else if (req.op === "step") {
      const applied = step(req.event, req.params ?? {});
      answer = { applied, state: wire() };
    } else {
      answer = { error: `unknown op ${req.op}` };
    }
  } catch (e) {
    answer = { error: String(e.message ?? e) };
  }
  process.stdout.write(JSON.stringify(answer) + "\n");
});
