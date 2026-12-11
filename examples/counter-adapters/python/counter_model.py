# Written once by gatekeeper adapter. This file is yours: regenerating never overwrites it.
"""The adapter between `gatekeeper test` and your implementation of the counter spec.

Fill in the three methods by calling your production code; the protocol, JSON and value encoding are handled
for you.
"""
from __future__ import annotations

from dataclasses import replace

from counter_types import (
    CounterEvent,
    CounterState,
    Start,
    Tick,
    Phase,
    initial_state,
)


class CounterModel:
    def __init__(self) -> None:
        self.state = initial_state()

    def reset(self, state: CounterState) -> None:
        """Arrange this state before a test case. Generated cases start from initial_state(); hand-written
        traces may start anywhere. For a service: load fixtures, seed a test database, or build an instance."""
        self.state = state

    def apply(self, event: CounterEvent) -> bool:
        """Run one event. Return True when it applied, False when your code rejected it (state unchanged)."""
        # A real adapter calls the production code here; this example implements the counter inline.
        s = self.state
        if isinstance(event, Start):
            if s.phase is not Phase.IDLE:
                return False
            self.state = replace(s, phase=Phase.RUNNING, armed=True)
            return True
        if isinstance(event, Tick):
            if not 0 <= event.by <= 3 or s.phase is not Phase.RUNNING or s.count + event.by > 10:
                return False
            count = s.count + event.by
            self.state = replace(s, count=count, phase=Phase.DONE if count == 10 else Phase.RUNNING)
            return True
        raise ValueError(f"unknown event {event!r}")

    def snapshot(self) -> CounterState:
        """The current state, read back from your implementation."""
        return self.state
