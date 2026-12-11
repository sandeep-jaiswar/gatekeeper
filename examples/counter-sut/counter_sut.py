"""The counter (spec/counter.yaml) in Python, speaking the gatekeeper test protocol on stdin/stdout.

Shows that the system under test can be written in any language: gatekeeper only needs a process that
reads one JSON request per line and writes one JSON answer per line.
    python counter_sut.py
"""
import json
import sys

state = {"phase": "IDLE", "count": 0, "armed": False}


def step(event, params):
    global state
    s = state
    if event == "Start":
        if s["phase"] == "IDLE":
            state = {**s, "phase": "RUNNING", "armed": True}
            return True
        return False
    if event == "Tick":
        by = int(params["by"])
        if not 0 <= by <= 3 or s["phase"] != "RUNNING":
            return False
        nxt = s["count"] + by
        if nxt < 10:
            state = {**s, "count": nxt}
            return True
        if nxt == 10:
            state = {**s, "count": 10, "phase": "DONE"}
            return True
        return False
    raise ValueError(f"unknown event {event}")


def wire():
    return {"phase": state["phase"], "count": str(state["count"]), "armed": state["armed"]}


for line in sys.stdin:
    if not line.strip():
        continue
    try:
        req = json.loads(line)
        if req["op"] == "reset":
            st = req["state"]
            state = {"phase": st["phase"], "count": int(st["count"]), "armed": st["armed"]}
            answer = {"ok": True}
        elif req["op"] == "step":
            answer = {"applied": step(req["event"], req.get("params", {})), "state": wire()}
        else:
            answer = {"error": f"unknown op {req['op']}"}
    except Exception as e:  # report, do not crash: the runner shows the message at the failing step
        answer = {"error": str(e)}
    sys.stdout.write(json.dumps(answer) + "\n")
    sys.stdout.flush()
