// A small REST counter service: the kind of system `gatekeeper test --http` drives with no adapter code.
// It has its own vocabulary (lower-case statuses, "value" and "amount" instead of "count" and "by"); the
// mapping to spec/counter.yaml lives in gatekeeper-http.yaml.
//
//   GET  /counter          -> 200 {"status":"running","value":3,"armed":true}
//   POST /counter/start    -> 200 state | 409 {"error":...}
//   POST /counter/tick     {"amount":2} -> 200 state | 409 not allowed now | 422 invalid amount
//   PUT  /test/state       {"status":...,"value":...,"armed":...} -> 204   (test-only arrange endpoint)
//   POST /test/reset       -> 204   (test-only: back to the initial state, nothing else can be arranged)
//
//   node server.mjs [--port 8080] [--bug no-done] [--hide armed]
//
// --hide armed leaves "armed" out of every response and removes PUT /test/state: the partial-observation,
// reset-by-events variant (gatekeeper-http-partial.yaml).
import { createServer } from "node:http";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export function createCounterServer({ bug, hide } = {}) {
  let state = { status: "idle", value: 0, armed: false };
  const view = () => {
    if (hide !== "armed") return state;
    const { armed: _hidden, ...rest } = state;
    return rest;
  };
  const send = (res, code, body) => {
    res.writeHead(code, body === undefined ? {} : { "content-type": "application/json" });
    res.end(body === undefined ? undefined : JSON.stringify(body));
  };
  return createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    let body = {};
    try {
      body = text ? JSON.parse(text) : {};
    } catch {
      return send(res, 400, { error: "invalid JSON" });
    }
    const route = `${req.method} ${req.url}`;
    if (route === "GET /counter") return send(res, 200, view());
    if (route === "POST /test/reset") {
      state = { status: "idle", value: 0, armed: false };
      return send(res, 204);
    }
    if (route === "PUT /test/state" && hide === undefined) {
      state = { status: body.status, value: Number(body.value), armed: body.armed === true };
      return send(res, 204);
    }
    if (route === "POST /counter/start") {
      if (state.status !== "idle") return send(res, 409, { error: `cannot start when ${state.status}` });
      state = { ...state, status: "running", armed: true };
      return send(res, 200, view());
    }
    if (route === "POST /counter/tick") {
      const amount = body.amount;
      if (!Number.isInteger(amount) || amount < 0 || amount > 3) return send(res, 422, { error: "amount must be 0..3" });
      if (state.status !== "running") return send(res, 409, { error: `cannot tick when ${state.status}` });
      const next = state.value + amount;
      if (next > 10) return send(res, 409, { error: "would pass 10" });
      state = { ...state, value: next, status: next === 10 && bug !== "no-done" ? "done" : state.status };
      return send(res, 200, view());
    }
    return send(res, 404, { error: `no route ${route}` });
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const arg = (n, d) => (process.argv.includes(n) ? process.argv[process.argv.indexOf(n) + 1] : d);
  const port = Number(arg("--port", "8080"));
  createCounterServer({ bug: arg("--bug"), hide: arg("--hide") }).listen(port, "127.0.0.1", () => console.log(`counter service on http://127.0.0.1:${port}`));
}
