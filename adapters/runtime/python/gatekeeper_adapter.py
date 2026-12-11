"""gatekeeper adapter runtime for Python (3.9+, standard library only).

Serves an implementation over the ``gatekeeper test`` protocol (docs/plan/10-functional-testing.md): one JSON
request per line on stdin, one JSON answer per line on stdout. The implementation never sees JSON. It gets
typed values and implements three methods:

    reset(state)    arrange this state (generated cases start from the initial state)
    apply(event)    run one event; return True when it applied, False when it was rejected
    snapshot()      return the current state

Values: ints are ``int``, bools are ``bool``, enum values are members of the generated ``enum.Enum`` classes,
the state is the generated (frozen) dataclass and each event is its own dataclass.

Usage with generated types (``gatekeeper adapter <spec> --lang python``)::

    import gatekeeper_adapter as gk
    from counter_types import SCHEMA
    gk.serve(MyCounter(), SCHEMA)
"""
from __future__ import annotations

import enum
import json
import sys
from dataclasses import dataclass
from typing import Any, Callable, Dict, List, Optional, Sequence, TextIO

RUNTIME_VERSION = 1


@dataclass(frozen=True)
class Int:
    name: str
    min: int
    max: int
    attr: Optional[str] = None


@dataclass(frozen=True)
class Bool:
    name: str
    attr: Optional[str] = None


@dataclass(frozen=True)
class Enum:
    name: str
    of: type
    attr: Optional[str] = None


Scalar = Any  # Int | Bool | Enum


@dataclass(frozen=True)
class EventSpec:
    name: str
    cls: type
    params: Sequence[Scalar]


@dataclass(frozen=True)
class Schema:
    state: Callable[..., Any]
    fields: Sequence[Scalar]
    events: Sequence[EventSpec]


def _attr(s: Scalar) -> str:
    return s.attr or s.name


def _decode(s: Scalar, raw: Any, where: str) -> Any:
    if isinstance(s, Int):
        if isinstance(raw, bool):
            raise ValueError(f"{where}: expected an integer, got {raw!r}")
        if isinstance(raw, int):
            return raw
        if isinstance(raw, str):
            try:
                return int(raw, 10)
            except ValueError:
                pass
        raise ValueError(f"{where}: expected an integer, got {raw!r}")
    if isinstance(s, Bool):
        if not isinstance(raw, bool):
            raise ValueError(f"{where}: expected true or false, got {raw!r}")
        return raw
    try:
        return s.of(raw)
    except ValueError:
        members = ", ".join(m.value for m in s.of)
        raise ValueError(f"{where}: expected one of {members}, got {raw!r}") from None


def _encode(s: Scalar, v: Any, where: str) -> Any:
    if isinstance(s, Int):
        if isinstance(v, bool) or not isinstance(v, int):
            raise ValueError(f"{where}: expected an integer, got {v!r}")
        return str(v)
    if isinstance(s, Bool):
        if not isinstance(v, bool):
            raise ValueError(f"{where}: expected True or False, got {v!r}")
        return v
    if isinstance(v, enum.Enum) and isinstance(v, s.of):
        return v.value
    if isinstance(v, str) and v in {m.value for m in s.of}:
        return v
    raise ValueError(f"{where}: {v!r} is not a member of {s.of.__name__}")


class Codec:
    def __init__(self, schema: Schema) -> None:
        self.schema = schema
        self.events: Dict[str, EventSpec] = {e.name: e for e in schema.events}

    def decode_state(self, raw: Any) -> Any:
        if not isinstance(raw, dict):
            raise ValueError("state must be an object")
        values = {_attr(f): _decode(f, raw.get(f.name), f"state.{f.name}") for f in self.schema.fields}
        return self.schema.state(**values)

    def encode_state(self, state: Any) -> Dict[str, Any]:
        out = {}
        for f in self.schema.fields:
            if not hasattr(state, _attr(f)):
                raise ValueError(f"snapshot() is missing field {f.name}")
            out[f.name] = _encode(f, getattr(state, _attr(f)), f"snapshot().{f.name}")
        return out

    def decode_event(self, name: Any, raw: Any) -> Any:
        spec = self.events.get(name)
        if spec is None:
            raise ValueError(f"unknown event {name}")
        params = raw or {}
        values = {_attr(p): _decode(p, params.get(p.name), f"{name}.{p.name}") for p in spec.params}
        return spec.cls(**values)


def handle(model: Any, codec: Codec, line: str) -> Dict[str, Any]:
    """Answers one request line. Exported for tests and for hosts that own their own transport."""
    try:
        req = json.loads(line)
    except ValueError:
        return {"error": "request is not JSON"}
    try:
        op = req.get("op") if isinstance(req, dict) else None
        if op == "reset":
            model.reset(codec.decode_state(req.get("state")))
            return {"ok": True}
        if op == "step":
            applied = model.apply(codec.decode_event(req.get("event"), req.get("params")))
            if not isinstance(applied, bool):
                raise ValueError(f"apply() must return True or False, got {applied!r}")
            return {"applied": applied, "state": codec.encode_state(model.snapshot())}
        return {"error": f"unknown op {op!r}"}
    except Exception as e:  # every failure is an answer; the runner reports it at the step
        return {"error": f"{type(e).__name__}: {e}"}


def serve(model: Any, schema: Schema, input: TextIO = sys.stdin, output: TextIO = sys.stdout) -> None:
    """Serves the protocol until end of input."""
    codec = Codec(schema)
    for line in input:
        if not line.strip():
            continue
        output.write(json.dumps(handle(model, codec, line)) + "\n")
        output.flush()


__all__: List[str] = ["Int", "Bool", "Enum", "EventSpec", "Schema", "Codec", "handle", "serve", "RUNTIME_VERSION"]
