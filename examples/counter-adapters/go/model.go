// Written once by gatekeeper adapter. This file is yours: regenerating never overwrites it.
// The adapter between `gatekeeper test` and your implementation of the counter spec. Fill in the three
// methods by calling your production code; the protocol, JSON and value encoding are handled for you.

package main

import "fmt"

// CounterModelImpl adapts your implementation.
type CounterModelImpl struct {
	state CounterState
}

// NewCounterModel returns the adapter the test program serves.
func NewCounterModel() *CounterModelImpl {
	return &CounterModelImpl{state: InitialCounterState()}
}

// Reset arranges this state before a test case. Generated cases start from InitialCounterState(); hand-written
// traces may start anywhere.
func (m *CounterModelImpl) Reset(state CounterState) error {
	m.state = state
	return nil
}

// Apply runs one event: true when it applied, false when your code rejected it (state unchanged).
func (m *CounterModelImpl) Apply(event CounterEvent) (bool, error) {
	// A real adapter calls the production code here; this example implements the counter inline.
	s := m.state
	switch e := event.(type) {
	case Start:
		if s.Phase != PhaseIDLE {
			return false, nil
		}
		s.Phase, s.Armed = PhaseRUNNING, true
		m.state = s
		return true, nil
	case Tick:
		if e.By < 0 || e.By > 3 || s.Phase != PhaseRUNNING || s.Count+e.By > 10 {
			return false, nil
		}
		s.Count += e.By
		if s.Count == 10 {
			s.Phase = PhaseDONE
		}
		m.state = s
		return true, nil
	}
	return false, fmt.Errorf("unknown event %T", event)
}

// Snapshot is the current state, read back from your implementation.
func (m *CounterModelImpl) Snapshot() CounterState {
	return m.state
}
