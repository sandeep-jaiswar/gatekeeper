# The Test Protocol

Use this page if your language has no generated adapter. Any program that reads JSON lines on stdin and writes
JSON lines on stdout can be tested: C#, Rust, Ruby, a shell wrapper around a CLI, a hardware simulator.

## Requests and answers

One JSON object per line in each direction. Gatekeeper waits for each answer before it sends the next
request.

```text
-> {"op":"reset","state":{"status":"TRIAL","seats":"1","failedPayments":"0"}}
<- {"ok":true}

-> {"op":"step","event":"ChangeSeats","params":{"to":"5"}}
<- {"applied":false,"state":{"status":"TRIAL","seats":"1","failedPayments":"0"}}

-> {"op":"step","event":"StartPaying","params":{}}
<- {"applied":true,"state":{"status":"ACTIVE","seats":"1","failedPayments":"0"}}
```

| Request | Answer |
|---|---|
| `{"op":"reset","state":{...}}` | `{"ok":true}` once the state is arranged |
| `{"op":"step","event":"<Event>","params":{...}}` | `{"applied":true\|false,"state":{...}}`, the full state **after** the step |
| anything your code cannot handle | `{"error":"<message>"}`: that step fails with the message |

When stdin closes, the run is over and your program should exit. A program still running one second later
is stopped, together with any processes it started.

## Values

| Spec type | On the wire |
|---|---|
| int | decimal string, `"42"` (in answers, a JSON number `42` is accepted too) |
| bool | `true` / `false` |
| enum | the member name, `"PAST_DUE"` |

`state` must contain exactly the spec's fields. A missing field, an unknown field or a wrong type fails the step
and names the field.

## Robustness

- **Flush after every answer.** Buffered output looks like a hang. The default timeout is 10 s per request
  (`--timeout`).
- **Never write anything else to stdout.** Send logs to stderr. The last lines of stderr are shown when the
  process crashes.
- **Crashes are contained.** If your program exits or times out, that scenario fails and Gatekeeper starts a
  fresh process for the next one.

## A complete example (Python, by hand)

```python
import json, sys

state = None
for line in sys.stdin:
    req = json.loads(line)
    try:
        if req["op"] == "reset":
            state = dict(req["state"])
            answer = {"ok": True}
        else:
            applied = my_apply(state, req["event"], req["params"])   # your logic; mutates state
            answer = {"applied": applied, "state": state}
    except Exception as e:
        answer = {"error": str(e)}
    print(json.dumps(answer), flush=True)
```

The Gatekeeper repository also has a ready reference: `tools/reference_sut.mjs` implements the protocol for
any spec in about 40 lines.
