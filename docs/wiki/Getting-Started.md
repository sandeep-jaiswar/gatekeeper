# Getting Started

In about 15 minutes you will: install Gatekeeper, write a spec for a subscription, prove it, connect a Python
implementation, and watch Gatekeeper find and shrink a real bug.

## 1. Install

You need:

| Tool | Version | Why |
|---|---|---|
| Node.js | 20 or later | runs the `gatekeeper` command |
| elan (Lean toolchain manager) | any | installs the pinned Lean release on first use |
| Git | any | to get Gatekeeper |
| Your language | e.g. Python 3.9+, Java 21, Go 1.21+ | to run your code |

Install elan:

```bash
# Linux and macOS
curl -sSfL https://raw.githubusercontent.com/leanprover/elan/master/elan-init.sh | sh -s -- -y --default-toolchain none
# Windows: download and run elan-init.ps1 from https://github.com/leanprover/elan (see its README)
```

Install Gatekeeper and put `gatekeeper` on your PATH:

```bash
git clone https://github.com/sandeep-jaiswar/gatekeeper.git
cd gatekeeper
npm ci
npm run build
npm link          # makes the `gatekeeper` command available; or use: node /path/to/gatekeeper/dist/cli.js
```

Check it works:

```bash
gatekeeper validate spec/counter.yaml
# ok: counter (3 fields, 2 events, 3 transitions, 1 invariants)
```

## 2. Write a spec

In your own project, create `gatekeeper/subscription.yaml`:

```yaml
spec: 2
name: subscription
description: A paid subscription with a trial, payment retries, and cancellation.

enums:
  Status: [TRIAL, ACTIVE, PAST_DUE, CANCELLED]

fields:
  status:         { type: enum, of: Status, initial: TRIAL }
  seats:          { type: int, min: 1, max: 500, initial: 1 }
  failedPayments: { type: int, min: 0, max: 3, initial: 0 }

events:
  StartPaying: {}
  PaymentFailed: {}
  PaymentSucceeded: {}
  ChangeSeats:
    to: { type: int, min: 1, max: 500 }
  Cancel: {}

transitions:
  - on: StartPaying
    when: status == TRIAL
    set: { status: ACTIVE }
  - on: PaymentFailed
    when: (status == ACTIVE || status == PAST_DUE) && failedPayments < 2
    set: { status: PAST_DUE, failedPayments: failedPayments + 1 }
  - on: PaymentFailed            # the third failure cancels
    when: status == PAST_DUE && failedPayments == 2
    set: { status: CANCELLED, failedPayments: 3 }
  - on: PaymentSucceeded
    when: status == ACTIVE || status == PAST_DUE
    set: { status: ACTIVE, failedPayments: 0 }
  - on: ChangeSeats
    when: status == ACTIVE && to != seats
    set: { seats: to }
  - on: Cancel
    when: status != CANCELLED
    set: { status: CANCELLED }

invariants:
  - name: retries_only_when_past_due_or_cancelled
    expr: failedPayments == 0 || status == PAST_DUE || status == CANCELLED

bounds: { depth: 6, maxTraces: 20000 }
```

Validate and check it:

```text
$ gatekeeper validate gatekeeper/subscription.yaml
ok: subscription (3 fields, 5 events, 6 transitions, 1 invariants)

$ gatekeeper check gatekeeper/subscription.yaml
ok: subscription: 3501 states to depth 6, exhaustive over all parameter values
```

## 3. Prove it

```text
$ gatekeeper ir gatekeeper/subscription.yaml --out gatekeeper/subscription.ir.json
wrote IR v2 for subscription to gatekeeper/subscription.ir.json

$ gatekeeper lean gatekeeper/subscription.ir.json --out gatekeeper/lean --native gatekeeper/native
wrote gatekeeper/lean/lean-toolchain (leanprover/lean4:v4.36.0)
wrote 8 files for gk_subscription
proofs checked: 7 obligations discharged by lake build
```

The first run downloads the Lean release, which takes a few minutes. Later runs take seconds.

> **See a proof fail.** Change the `PaymentSucceeded` effect to `set: { status: ACTIVE }`, which forgets to
> reset the counter, and run `check` again:
> ```text
> invariant retries_only_when_past_due_or_cancelled violated after 3 steps
>   StartPaying({})
>   PaymentFailed({})
>   PaymentSucceeded({})
> ```
> `gatekeeper lean` reports the same mistake as `OBLIGATION FAILED preserves_PaymentSucceeded`. Put the
> line back before you continue.

## 4. Your code

Here is the production code to test. It has its own API and knows nothing about Gatekeeper. Save it as
`app/billing.py`, with an empty `app/__init__.py` next to it:

```python
class SubscriptionError(Exception):
    pass


class Subscription:
    MAX_RETRIES = 3

    def __init__(self, status="trial", seats=1, failed=0):
        self.status, self.seats, self.failed = status, seats, failed

    def start_paying(self):
        if self.status != "trial":
            raise SubscriptionError("not in trial")
        self.status = "active"

    def record_payment(self, ok: bool):
        if self.status not in ("active", "past_due"):
            raise SubscriptionError("no payment expected")
        if ok:
            self.status, self.failed = "active", 0
            return
        self.failed += 1
        self.status = "cancelled" if self.failed >= self.MAX_RETRIES else "past_due"

    def set_seats(self, n: int):
        if self.status != "active" or not 1 <= n <= 500 or n == self.seats:
            raise SubscriptionError("cannot change seats")
        self.seats = n

    def cancel(self):
        if self.status == "cancelled":
            raise SubscriptionError("already cancelled")
        self.status = "cancelled"
```

## 5. Generate the adapter and fill in three methods

```text
$ gatekeeper adapter gatekeeper/subscription.yaml --lang python --out gatekeeper/adapter
wrote gatekeeper/adapter/gatekeeper_adapter.py
wrote gatekeeper/adapter/subscription_types.py
wrote gatekeeper/adapter/subscription_adapter.py
wrote gatekeeper/adapter/subscription_model.py
```

`subscription_model.py` is yours. Gatekeeper never overwrites it. Replace its contents with:

```python
from app.billing import Subscription, SubscriptionError
from subscription_types import (
    Cancel, ChangeSeats, PaymentFailed, PaymentSucceeded, StartPaying,
    Status, SubscriptionEvent, SubscriptionState, initial_state,
)

# The spec's enum members and the production code's status strings.
TO_APP = {Status.TRIAL: "trial", Status.ACTIVE: "active", Status.PAST_DUE: "past_due", Status.CANCELLED: "cancelled"}
FROM_APP = {v: k for k, v in TO_APP.items()}


class SubscriptionModel:
    def __init__(self) -> None:
        self.reset(initial_state())

    def reset(self, state: SubscriptionState) -> None:
        self.sub = Subscription(TO_APP[state.status], state.seats, state.failedPayments)

    def apply(self, event: SubscriptionEvent) -> bool:
        try:
            if isinstance(event, StartPaying):
                self.sub.start_paying()
            elif isinstance(event, PaymentFailed):
                self.sub.record_payment(ok=False)
            elif isinstance(event, PaymentSucceeded):
                self.sub.record_payment(ok=True)
            elif isinstance(event, ChangeSeats):
                self.sub.set_seats(event.to)
            elif isinstance(event, Cancel):
                self.sub.cancel()
            return True
        except SubscriptionError:
            return False  # the production code refused the event: a rejected step

    def snapshot(self) -> SubscriptionState:
        return SubscriptionState(status=FROM_APP[self.sub.status], seats=self.sub.seats,
                                 failedPayments=self.sub.failed)
```

The adapter's whole job is translation: the spec's vocabulary in, your API's vocabulary out, and back again.

## 6. Test

Run from your project root. `PYTHONPATH=.` lets the adapter import `app.billing`.

```text
$ PYTHONPATH=. gatekeeper test gatekeeper/subscription.yaml --lean gatekeeper/lean \
    --sut "python gatekeeper/adapter/subscription_adapter.py"
oracle: Lean model gatekeeper/lean/.lake/build/bin/gk_oracle (abi 0x0d793330, proofs checked by lake build)
subscription: 106/106 cases pass against the Lean oracle; transition coverage 100.0% (6/6)
```

Gatekeeper ran 106 scenarios: 6 witnesses, one per transition, and 100 random walks of 20 steps. It checked
the applied flag and all three fields after every step against the proved model.

## 7. Watch it catch a bug

Introduce a realistic bug in `app/billing.py`. A successful payment no longer resets the retry counter:

```python
        if ok:
            self.status = "active"        # was: self.status, self.failed = "active", 0
            return
```

Run the test again and save the counterexample:

```text
$ PYTHONPATH=. gatekeeper test gatekeeper/subscription.yaml --lean gatekeeper/lean \
    --sut "python gatekeeper/adapter/subscription_adapter.py" --save-counterexamples gatekeeper/traces
FAIL random-42-0008: step 10 PaymentSucceeded(): failedPayments is 2, expected 0
  minimal counterexample (3 of 20 steps, 19 shrink runs):
    start {status: TRIAL, seats: 1, failedPayments: 0}
    0. StartPaying() -> applied=true {status: ACTIVE, seats: 1, failedPayments: 0}
    1. PaymentFailed() -> applied=true {status: PAST_DUE, seats: 1, failedPayments: 1}
    2. PaymentSucceeded() -> applied=true {status: ACTIVE, seats: 1, failedPayments: 0}  <-- diverges
    SUT gave applied=true {status: ACTIVE, seats: 1, failedPayments: 1}
    step 2 PaymentSucceeded(): failedPayments is 1, expected 0
wrote minimal counterexamples as trace v2 to gatekeeper/traces/counterexamples-subscription.jsonl
subscription: 14/15 cases pass against the Lean oracle, 1 fail; transition coverage 100.0% (6/6)
```

A random walk found the bug at step 10 of 20. Gatekeeper shrank it to 3 steps that tell the whole story:
start paying, fail once, succeed, and the counter is still 1. The exit code is 5, so CI would fail.

Fix the bug, then keep the counterexample as a permanent regression test:

```text
$ PYTHONPATH=. gatekeeper test gatekeeper/subscription.yaml --lean gatekeeper/lean \
    --sut "python gatekeeper/adapter/subscription_adapter.py" --traces gatekeeper/traces
subscription: 107/107 cases pass against the Lean oracle; transition coverage 100.0% (6/6)
```

## What to commit

| Commit | Do not commit |
|---|---|
| `gatekeeper/subscription.yaml` | `gatekeeper/lean/.lake/` (build output) |
| `gatekeeper/adapter/subscription_model.py` (your code) | |
| `gatekeeper/traces/*.jsonl` (your regression scenarios) | |
| optionally the generated files (`*.ir.json`, `lean/`, the rest of `adapter/`), or regenerate them in CI | |

## Next steps

- Write a spec for your own logic: [[Writing Specs|Writing-Specs]]
- Connect Java, Node, Go or a REST service: [[Connecting Your Code|Connecting-Your-Code]]
- Run it on every pull request: [[CI Integration|CI-Integration]]
