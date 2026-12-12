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

## Corporate networks: auth, TLS, proxies, retries

Everything in this section is optional and additive: a config without these keys behaves exactly as before.
All keys sit under `http:` next to `baseUrl`. Secrets should come from the environment with `${env:NAME}`;
relative file paths are resolved against the directory of the config file.

### `auth`

Exactly one of three forms. Gatekeeper sends the result as the `Authorization` header on every request
(a request's own `headers: { Authorization: ... }` overrides it; combining `auth` with a global
`Authorization` header is an error).

```yaml
auth:                                   # OAuth 2.0 client credentials (RFC 6749 section 4.4)
  oauth2:
    tokenUrl: https://idp.example.com/oauth2/token
    clientId: ${env:CLIENT_ID}
    clientSecret: ${env:CLIENT_SECRET}
    scope: [orders.read, orders.write]  # a string or a list; sent space-separated
    audience: https://api.example.com   # optional (Auth0 and similar)
    clientAuth: body                    # body (default) or basic (HTTP Basic to the token endpoint)
    params: { resource: urn:orders }    # optional extra form fields
# auth: { bearer: "${env:API_TOKEN}" }
# auth: { basic: { username: ${env:SVC_USER}, password: ${env:SVC_PASS} } }
```

The token is fetched on first use, cached, and fetched again shortly before `expires_in` runs out (a tenth of
the lifetime early, at most a minute). If the service answers 401, the token is dropped and that request is
sent once more with a fresh token; a 401 means nothing was applied, so this is safe for a POST too.

### `tls`

```yaml
tls:
  ca: certs/corporate-ca.pem            # a file or a list; added to Node's built-in roots
  cert: certs/client.pem                # mutual TLS: client certificate and key together
  key: certs/client.key
  passphrase: ${env:CLIENT_KEY_PASSPHRASE}
  # insecureSkipVerify: true            # last resort, see below
```

`ca` is the right answer for a private or corporate CA (`NODE_EXTRA_CA_CERTS` also works). A certificate error
suggests it. `insecureSkipVerify: true` turns verification off and prints a `WARNING` to stderr on every run:
anyone on the network path can then impersonate the service and read the credentials Gatekeeper sends. Do not
use it outside a throwaway test environment.

### `proxy`

By default `HTTPS_PROXY` (for https URLs), `HTTP_PROXY` (for http URLs) and `NO_PROXY` are honoured, in upper or
lower case. `NO_PROXY` takes comma-separated hosts (a name also covers its subdomains), `.domain` and
`*.domain` forms, IP addresses, optional `:port`, and `*`. CIDR ranges are not supported. An explicit setting
wins, and it does not read the environment: its own `noProxy` list is the only exemption list it uses:

```yaml
proxy: http://user:${env:PROXY_PASS}@proxy.corp:3128   # credentials become Proxy-Authorization
# proxy: { url: http://proxy.corp:3128, noProxy: [localhost, .corp.internal] }
# proxy: none                                           # ignore the environment
```

Only `http://` proxies are supported. https services are reached through a `CONNECT` tunnel, and TLS is then
negotiated end to end, so `tls.ca` still applies to the service.

### `retry` and `timeoutMs`

```yaml
timeoutMs: 5000                         # per request attempt; overrides --timeout
retry:                                  # without this block nothing is retried
  retries: 3                            # extra attempts, 0 to 10 (default 3)
  statuses: [502, 503, 504]             # the default
  baseDelayMs: 100                      # delay before retry n: random between 50% and 100% of
  maxDelayMs: 2000                      #   min(maxDelayMs, baseDelayMs * 2^n); a numeric Retry-After is honoured
events:
  Tick: { method: POST, path: /counter/tick, body: { amount: "{{params.by}}" }, retry: true }
```

Connection resets, refusals, DNS failures and timeouts are retried like the listed statuses. TLS verification
errors are not.

Only idempotent methods (`GET`, `HEAD`, `OPTIONS`, `TRACE`, `PUT`, `DELETE`) are retried. A `POST` is **not**
retried unless that event (or `reset`, or `state.request`) sets `retry: true`: if the first attempt reached the
service and only the answer was lost, a retry would apply the event twice, and Gatekeeper would report a
divergence that is not a bug in the service. Set `retry: true` only for endpoints that deduplicate (for
example by an idempotency key header), and `retry: false` to switch retries off for one request.

### Secrets never reach the output

Gatekeeper masks secrets as `***` in the console, `--verbose` output, `--json` and `--junit` reports,
counterexample files and error messages, including text a service echoes back in an error body. Masked:

- the values of `Authorization`, `Proxy-Authorization`, `Cookie`, `Set-Cookie` and any header whose name
  contains `token`, `secret`, `password`, `api-key` or `session`;
- everything under `auth`, `tls.passphrase` and proxy passwords, and every OAuth token fetched at run time
  (also in its Base64, URL-encoded and JSON-escaped forms);
- any `${env:...}` value of 4 or more characters that ends up in a header, a request body, a path, or those
  settings. A `baseUrl` taken from the environment is not masked, so error messages keep naming the host.

`--verbose` also logs transport events (token fetches, retries, the proxy in use), never the credentials.
Secrets written literally into a body or a path of the config file are not detected; use `${env:...}`.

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
- Keep timeouts realistic with `--timeout <ms>` (default 10 s per request) or `http.timeoutMs`.
- If the service is slow, lower `--count` locally and keep the full campaign in CI.
- The Gatekeeper repository's `examples/counter-http/` contains this exact service and mapping.
