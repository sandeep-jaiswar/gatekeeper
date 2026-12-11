# Python, Node and Go Adapters

`gatekeeper adapter` generates a typed adapter from your spec. You fill in three methods. The protocol, JSON
and value encoding are handled for you.

```bash
gatekeeper adapter <spec.yaml> --lang python|node|go --out <dir> [--name <PascalName>]
```

The command prints the exact `--sut` command to use afterwards. `--name` changes the type prefix, which
defaults to the spec name in PascalCase (`subscription` becomes `Subscription`).

## What is generated

| Purpose | Python | Node | Go | Rewritten on regenerate? |
|---|---|---|---|---|
| Types: enums, state, one type per event | `<spec>_types.py` | `<spec>.types.mjs` | `types.go` | yes |
| Runtime: protocol loop and codec | `gatekeeper_adapter.py` | `gatekeeper-adapter.mjs` | `gkadapter/gkadapter.go` | yes |
| Entry point that `--sut` runs | `<spec>_adapter.py` | `<spec>.adapter.mjs` | `main.go` | yes |
| **Your model** | `<spec>_model.py` | `<spec>.model.mjs` | `model.go`, `go.mod` | **never** |

When the spec changes, run the same command again. The generated files are updated and your model is kept,
so your type checker or the first test run shows what the change affects.

The runtime has no dependencies beyond the language's standard library (Python 3.9+, Node 20+, Go 1.21+).

## Typed values

| Spec type | Python | Node | Go |
|---|---|---|---|
| int | `int` | `number`, or `bigint` if the range exceeds 2^53 | `int64` |
| bool | `bool` | `boolean` | `bool` |
| enum `Status` | `Status.ACTIVE` (an `enum.Enum`) | `"ACTIVE"`, with constants in `Status.ACTIVE` | `StatusACTIVE` (type `Status string`) |
| state | frozen dataclass `SubscriptionState` | plain object | struct `SubscriptionState` |
| event `ChangeSeats(to)` | dataclass `ChangeSeats(to=5)` | `{ type: "ChangeSeats", to: 5 }` | struct `ChangeSeats{To: 5}` |

Names that are reserved words get a trailing underscore in Python (`class_`, `from_`, `None_`). Go names are
PascalCase (`failedPayments` becomes `FailedPayments`).

## Python

```python
# subscription_model.py
from app.billing import Subscription, SubscriptionError
from subscription_types import (Cancel, ChangeSeats, PaymentFailed, PaymentSucceeded, StartPaying,
                                Status, SubscriptionEvent, SubscriptionState, initial_state)

TO_APP = {Status.TRIAL: "trial", Status.ACTIVE: "active", Status.PAST_DUE: "past_due", Status.CANCELLED: "cancelled"}
FROM_APP = {v: k for k, v in TO_APP.items()}

class SubscriptionModel:
    def __init__(self):
        self.reset(initial_state())

    def reset(self, state: SubscriptionState) -> None:
        self.sub = Subscription(TO_APP[state.status], state.seats, state.failedPayments)

    def apply(self, event: SubscriptionEvent) -> bool:
        try:
            if isinstance(event, StartPaying):
                self.sub.start_paying()
            elif isinstance(event, ChangeSeats):
                self.sub.set_seats(event.to)
            # ... one branch per event
            return True
        except SubscriptionError:
            return False

    def snapshot(self) -> SubscriptionState:
        return SubscriptionState(status=FROM_APP[self.sub.status], seats=self.sub.seats,
                                 failedPayments=self.sub.failed)
```

Run it, with your packages importable:

```bash
PYTHONPATH=. gatekeeper test gatekeeper/subscription.yaml --lean gatekeeper/lean \
  --sut "python gatekeeper/adapter/subscription_adapter.py"
```

## Node

```js
// subscription.model.mjs
import { initialState } from "./subscription.types.mjs";
import { Subscription, SubscriptionError } from "../../src/billing.js";

export class SubscriptionModel {
  reset(state) { this.sub = Subscription.restore(state); }

  apply(event) {               // may also be async
    try {
      switch (event.type) {
        case "StartPaying": this.sub.startPaying(); break;
        case "ChangeSeats": this.sub.setSeats(event.to); break;
        // ... one case per event
      }
      return true;
    } catch (e) {
      if (e instanceof SubscriptionError) return false;
      throw e;
    }
  }

  snapshot() { return { status: this.sub.status, seats: this.sub.seats, failedPayments: this.sub.failed }; }
}
```

```bash
gatekeeper test gatekeeper/subscription.yaml --lean gatekeeper/lean --sut "node gatekeeper/adapter/subscription.adapter.mjs"
```

`apply`, `reset` and `snapshot` may return promises, so you can call async services directly.

## Go

```go
// model.go
func (m *SubscriptionModelImpl) Apply(event SubscriptionEvent) (bool, error) {
	switch e := event.(type) {
	case StartPaying:
		return m.sub.StartPaying() == nil, nil
	case ChangeSeats:
		return m.sub.SetSeats(int(e.To)) == nil, nil
	// ... one case per event
	}
	return false, fmt.Errorf("unknown event %T", event)
}
```

Return `(false, nil)` for a rejection, and `(false, err)` only for a real failure. Build once, then pass the
binary, which avoids recompiling for every run:

```bash
(cd gatekeeper/adapter && go build -o subscription-adapter .)
gatekeeper test gatekeeper/subscription.yaml --lean gatekeeper/lean --sut "gatekeeper/adapter/subscription-adapter"
```

## Working examples

The Gatekeeper repository has filled-in adapters for its `counter` spec in `examples/counter-adapters/`
(Node, Python, Go). Its CI regenerates them and runs them against the Lean oracle.

## Tips

- **Errors.** Any exception (Python, Node) or returned error or panic (Go) becomes a failure at that step,
  with the message shown. Catch only the exceptions that mean "rejected".
- **Logging.** Write logs to stderr. In Python and Node, stdout carries the protocol, so a stray `print` to
  stdout corrupts it.
- **Fresh state.** `reset` is called before every scenario. Make sure no state leaks between scenarios
  (caches, singletons, database rows).
