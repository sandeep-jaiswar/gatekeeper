# HTTP Adapter

For REST services, you describe in YAML how the spec maps onto your API. Gatekeeper then drives the running
service directly. **No adapter code.**

```bash
gatekeeper test spec.yaml --lean lean --http gatekeeper-http.yaml
```

## Example

Take a counter service with its own vocabulary: lower-case statuses, `value` instead of `count`, and `amount`
instead of `by`.

```text
GET  /counter          -> 200 {"status":"running","value":3,"armed":true}
POST /counter/start    -> 200 state | 409 not allowed now
POST /counter/tick     {"amount":2} -> 200 state | 409 not allowed now | 422 invalid amount
PUT  /test/state       {"status":..,"value":..,"armed":..} -> 204       (test-only)
```

The mapping:

```yaml
http:
  baseUrl: ${env:COUNTER_URL:-http://127.0.0.1:8080}

  # How to arrange a start state before each scenario.
  reset:
    method: PUT
    path: /test/state
    body: { status: "{{state.phase}}", value: "{{state.count}}", armed: "{{state.armed}}" }

  # One request per spec event.
  events:
    Start: { method: POST, path: /counter/start }
    Tick:  { method: POST, path: /counter/tick, body: { amount: "{{params.by}}" } }

  # Which responses mean "applied" and which mean "rejected".
  outcome: { applied: [200], rejected: [409, 422] }

  # How to read the state back, and translate it to the spec's names.
  state:
    request: { method: GET, path: /counter }
    fields:
      phase: { path: $.status, map: { idle: IDLE, running: RUNNING, done: DONE } }
      count: $.value
      armed: $.armed
```

## Reference

### `baseUrl`, `headers`

```yaml
baseUrl: https://staging.example.com/api
headers: { Authorization: "Bearer ${env:API_TOKEN}", X-Tenant: test }
```

`${env:NAME}` reads an environment variable, and `${env:NAME:-default}` falls back to a default. They work
anywhere in the file. A missing variable with no default is an error before the run starts.

### Requests (`reset`, `events.*`, `state.request`)

| Key | Default | Notes |
|---|---|---|
| `method` | `POST` | any HTTP method |
| `path` | (required) | appended to `baseUrl`; templates are URL-encoded here: `/orders/{{params.id}}` |
| `body` | none | any JSON; sent with `content-type: application/json` |
| `headers` | none | added to the global headers |
| `expect` | 2xx | `reset` only: the statuses that mean the reset worked |

### Templates

| Template | Becomes |
|---|---|
| `"{{state.<field>}}"` | the field's value as typed JSON (number, bool, or enum name) |
| `"{{params.<param>}}"` | the event parameter's value as typed JSON |
| `"{{state.count|string}}"` | the value as a JSON string |
| `"/items?limit={{params.n}}"` | substituted as text inside a longer string |

When a state field has a `map`, enum values are translated to **your** service's words in templates too. So
`{{state.phase}}` sends `"running"`, not `"RUNNING"`. Ints beyond 2^53 are sent as strings.

### `outcome`

```yaml
outcome: { applied: [200, 201], rejected: [409, 422] }   # by status
outcome: { appliedPath: $.accepted }                      # or by a boolean in the response body
```

Defaults: any 2xx means applied; 409 and 422 mean rejected. Any other status fails the step, with the response
body in the message. You can override `outcome` per event:

```yaml
events:
  Cancel: { method: DELETE, path: /subscription, outcome: { applied: [204], rejected: [404, 409] } }
```

### `state`

```yaml
state:
  request: { method: GET, path: /counter }   # optional: without it, the step's own response body is read
  fields:
    count: $.value                           # a JSON path
    phase: { path: $.status, map: { idle: IDLE, running: RUNNING, done: DONE } }
```

JSON paths support `$`, `.key`, `[0]` and `['key-with-dashes']`. The `map` translates service values to spec
enum members. Ints may be JSON numbers or numeric strings. Bools may be JSON booleans or `"true"`/`"false"`.

Use `state.request` when rejected requests do not return the state, which is usually the case.

Every event and every field must be mapped. Unknown names are reported before the run starts.

## Less control: hidden fields and reset to initial only

Both are optional and independent. `examples/counter-http/gatekeeper-http-partial.yaml` uses both against the
same service started with `--hide armed`.

```yaml
http:
  observe: [phase, count]                      # the fields the service exposes
  reset: { method: POST, path: /test/reset }   # no state: it can only restore the initial state
  state:
    fields:                                    # only the observed fields are mapped
      phase: { path: $.status, map: { idle: IDLE, running: RUNNING, done: DONE } }
      count: $.value
```

- `observe` lists the spec fields the service exposes. Only they are mapped under `state.fields` and compared
  with the Lean model; the model still tracks the others. Without `observe`, every field must be mapped, as
  before. Failures and reports list the fields that were not observed. `--observe a,b` overrides the list.
- `reset.to: initial` (also inferred when the reset request has no `{{state.*}}` template) says the reset can
  only restore the initial state. A scenario that starts elsewhere, such as a trace from an incident, is run by
  replaying a shortest event path from the initial state; if its start state is not reachable within the
  spec's bounds it is reported as not run. `reset.to: any` is the default for a reset that sends the state.
  `--reset initial|any` overrides it.

## Parallel runs

`gatekeeper test --jobs N` runs N scenarios at once. Each worker resets and reads the service, so workers that
share one instance would overwrite each other's state. Unless the config says how workers are kept apart, the
HTTP adapter runs one scenario at a time and prints a note. Two ways to opt in:

```yaml
baseUrls: [http://127.0.0.1:8080, http://127.0.0.1:8081, http://127.0.0.1:8082]   # one instance per worker
```

```yaml
baseUrl: http://127.0.0.1:808{{worker}}          # or a tenant per worker:
headers: { X-Tenant: "test-{{worker}}" }
reset: { method: PUT, path: "/tenants/{{worker}}/state", body: { ... } }
```

`{{worker}}` is the worker number, 0 to N-1, and works in the base URL, headers, paths and bodies (a body value
that is exactly `"{{worker}}"` becomes a JSON number). With `baseUrls`, `--jobs` is lowered to the number of
URLs. The service must hold independent state per instance or tenant.

## The test-only reset endpoint

Gatekeeper must put the service into a known state before each scenario. Expose an endpoint that exists only
in test builds or test environments, for example `PUT /test/state`, that overwrites the state of the entity
under test. Alternatives:

- reset to the initial state by creating a new entity per scenario (`POST /subscriptions`), then address it
  by id. Use a stable id or a per-run tenant;
- restore a database fixture in the reset handler.

Never expose state-arranging endpoints in production.

## Tips

- Run against a dedicated test instance. Gatekeeper sends hundreds of requests per run.
- Keep timeouts realistic with `--timeout <ms>` (default 10 s per request).
- If the service is slow, lower `--count` locally and keep the full campaign in CI.
- The Gatekeeper repository's `examples/counter-http/` contains this exact service and mapping.
