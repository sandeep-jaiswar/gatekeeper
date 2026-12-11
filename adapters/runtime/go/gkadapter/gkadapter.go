// Package gkadapter serves an implementation over the `gatekeeper test` protocol
// (docs/plan/10-functional-testing.md): one JSON request per line on stdin, one JSON answer per line on
// stdout. The implementation never sees JSON. It gets typed values and implements three methods:
//
//	Reset(state)   arrange this state (generated cases start from the initial state)
//	Apply(event)   run one event; return true when it applied, false when it was rejected
//	Snapshot()     return the current state
//
// `gatekeeper adapter <spec> --lang go` generates the typed state, events, enums and the Codec for a spec.
// Standard library only; Go 1.21 or later.
package gkadapter

import (
	"bufio"
	"encoding/json"
	"fmt"
	"io"
	"strconv"
	"strings"
)

// RuntimeVersion is the version of this runtime.
const RuntimeVersion = 1

// Model is the implementation under test.
type Model[S any, E any] interface {
	Reset(state S) error
	Apply(event E) (bool, error)
	Snapshot() S
}

// Codec converts between wire values and the typed state and events. Generated per spec.
type Codec[S any, E any] interface {
	DecodeState(raw map[string]any) (S, error)
	EncodeState(state S) (map[string]any, error)
	DecodeEvent(name string, params map[string]any) (E, error)
}

type request struct {
	Op     string         `json:"op"`
	State  map[string]any `json:"state"`
	Event  string         `json:"event"`
	Params map[string]any `json:"params"`
}

func errorAnswer(err error) map[string]any {
	return map[string]any{"error": err.Error()}
}

// Handle answers one request line. A panic in the model becomes an error answer.
func Handle[S any, E any](m Model[S, E], c Codec[S, E], line string) (answer map[string]any) {
	defer func() {
		if r := recover(); r != nil {
			answer = map[string]any{"error": fmt.Sprintf("panic: %v", r)}
		}
	}()
	var req request
	dec := json.NewDecoder(strings.NewReader(line))
	dec.UseNumber()
	if err := dec.Decode(&req); err != nil {
		return map[string]any{"error": "request is not JSON"}
	}
	switch req.Op {
	case "reset":
		s, err := c.DecodeState(req.State)
		if err != nil {
			return errorAnswer(err)
		}
		if err := m.Reset(s); err != nil {
			return errorAnswer(err)
		}
		return map[string]any{"ok": true}
	case "step":
		e, err := c.DecodeEvent(req.Event, req.Params)
		if err != nil {
			return errorAnswer(err)
		}
		applied, err := m.Apply(e)
		if err != nil {
			return errorAnswer(err)
		}
		st, err := c.EncodeState(m.Snapshot())
		if err != nil {
			return errorAnswer(err)
		}
		return map[string]any{"applied": applied, "state": st}
	default:
		return map[string]any{"error": fmt.Sprintf("unknown op %q", req.Op)}
	}
}

// Serve answers requests until end of input.
func Serve[S any, E any](m Model[S, E], c Codec[S, E], in io.Reader, out io.Writer) error {
	sc := bufio.NewScanner(in)
	sc.Buffer(make([]byte, 64*1024), 16*1024*1024)
	w := bufio.NewWriter(out)
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if line == "" {
			continue
		}
		b, err := json.Marshal(Handle(m, c, line))
		if err != nil {
			b, _ = json.Marshal(errorAnswer(err))
		}
		if _, err := w.Write(append(b, '\n')); err != nil {
			return err
		}
		if err := w.Flush(); err != nil {
			return err
		}
	}
	return sc.Err()
}

// ---- helpers for generated codecs ----

// Int reads an integer: a decimal string (the wire format) or a JSON number.
func Int(raw map[string]any, key, where string) (int64, error) {
	switch v := raw[key].(type) {
	case string:
		n, err := strconv.ParseInt(v, 10, 64)
		if err != nil {
			return 0, fmt.Errorf("%s: expected an integer, got %q", where, v)
		}
		return n, nil
	case json.Number:
		n, err := v.Int64()
		if err != nil {
			return 0, fmt.Errorf("%s: expected an integer, got %s", where, v)
		}
		return n, nil
	default:
		return 0, fmt.Errorf("%s: expected an integer, got %v", where, raw[key])
	}
}

// Bool reads a JSON boolean.
func Bool(raw map[string]any, key, where string) (bool, error) {
	b, ok := raw[key].(bool)
	if !ok {
		return false, fmt.Errorf("%s: expected true or false, got %v", where, raw[key])
	}
	return b, nil
}

// EnumName reads an enum member name and checks it is one of members.
func EnumName(raw map[string]any, key, where string, members []string) (string, error) {
	s, ok := raw[key].(string)
	if !ok {
		return "", fmt.Errorf("%s: expected one of %s, got %v", where, strings.Join(members, ", "), raw[key])
	}
	return s, CheckEnum(s, where, members)
}

// CheckEnum reports an error when s is not one of members.
func CheckEnum(s, where string, members []string) error {
	for _, m := range members {
		if m == s {
			return nil
		}
	}
	return fmt.Errorf("%s: %q is not one of %s", where, s, strings.Join(members, ", "))
}

// IntString is the wire encoding of an integer.
func IntString(v int64) string {
	return strconv.FormatInt(v, 10)
}
