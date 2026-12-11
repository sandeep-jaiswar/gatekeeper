package com.example.counter;

import com.example.counter.gate.CounterEvent;
import com.example.counter.gate.CounterModel;
import com.example.counter.gate.CounterResettable;
import com.example.counter.gate.CounterResult;
import com.example.counter.gate.CounterState;
import com.example.counter.gate.Phase;

/**
 * The team's production implementation of the counter model. It is ordinary Java with no dependency on the
 * generated bridge: the generated {@link CounterModel} interface is the only contract. The conformance test
 * replays the trace files against this class, and {@code gatekeeper test} drives it through the generated
 * {@code CounterTestAdapter}. {@link CounterResettable} is optional: it lets a test case start from any state.
 */
public final class CounterImpl implements CounterModel, CounterResettable {
    private CounterState state = new CounterState(Phase.IDLE, 0, false);

    @Override
    public CounterState initial() {
        return new CounterState(Phase.IDLE, 0, false);
    }

    @Override
    public CounterResult apply(CounterEvent event) {
        return switch (event) {
            case CounterEvent.Start start -> start();
            case CounterEvent.Tick tick -> tick(tick.by());
        };
    }

    @Override
    public CounterState snapshot() {
        return state;
    }

    @Override
    public void reset(CounterState state) {
        this.state = state;
    }

    private CounterResult start() {
        if (state.phase() != Phase.IDLE) return rejected();
        state = new CounterState(Phase.RUNNING, state.count(), true);
        return new CounterResult(true, state);
    }

    private CounterResult tick(long by) {
        if (by < 0 || by > 3) return rejected();
        if (state.phase() != Phase.RUNNING) return rejected();
        long next = state.count() + by;
        if (next < 10) {
            state = new CounterState(Phase.RUNNING, next, state.armed());
        } else if (next == 10) {
            state = new CounterState(Phase.DONE, 10, state.armed());
        } else {
            return rejected();
        }
        return new CounterResult(true, state);
    }

    private CounterResult rejected() {
        return new CounterResult(false, state);
    }
}
