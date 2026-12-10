import ctypes, json, sys, glob, os
# usage: python tools/native_replay.py <shared-library> <ir.json> <traces-dir>
lib, ir_path, traces_dir = sys.argv[1], sys.argv[2], sys.argv[3]
dll = ctypes.CDLL(lib)
ir = json.load(open(ir_path))
prefix = ir["cPrefix"]
step = getattr(dll, prefix + "_step"); step.restype = ctypes.c_int32
step.argtypes = [ctypes.POINTER(ctypes.c_int64), ctypes.c_uint32, ctypes.POINTER(ctypes.c_int64), ctypes.POINTER(ctypes.c_int64)]
abi = getattr(dll, prefix + "_abi_version"); abi.restype = ctypes.c_uint32
init = getattr(dll, prefix + "_init"); init.restype = ctypes.c_int32
assert init() == 0, "init failed"
assert abi() == int(ir["abiVersion"]), "abi mismatch"
enums = {e["name"]: e["members"] for e in ir["enums"]}
fields = ir["fields"]
events = {e["name"]: e for e in ir["events"]}
def enc_field(f, v):
    if f["type"] == "enum": return enums[f["enum"]].index(v)
    if f["type"] == "bool": return 1 if v else 0
    return int(v)
def dec_field(f, x):
    if f["type"] == "enum": return enums[f["enum"]][x]
    if f["type"] == "bool": return bool(x)
    return str(x)
total = bad = 0
for path in sorted(glob.glob(os.path.join(traces_dir, "*.jsonl"))):
    for line in open(path, encoding="utf8"):
        if not line.strip(): continue
        t = json.loads(line)
        st = (ctypes.c_int64 * len(fields))(*[enc_field(f, t["init"][f["name"]]) for f in fields])
        for i, s in enumerate(t["steps"]):
            ev = events[s["event"]]
            ps = [int(s["params"][p["name"]]) for p in ev["params"]]
            pa = (ctypes.c_int64 * max(1, len(ps)))(*ps)
            out = (ctypes.c_int64 * (len(fields) + 1))()
            rc = step(st, ev["index"], pa, out)
            total += 1
            got_applied = bool(out[0]) if rc == 0 else None
            exp = s["expect"]
            got_state = {f["name"]: dec_field(f, out[j + 1]) for j, f in enumerate(fields)}
            ok = rc == 0 and got_applied == exp["applied"] and all(
                str(got_state[f["name"]]) == str(exp["state"][f["name"]]) for f in fields)
            if not ok:
                bad += 1
                print("MISMATCH", os.path.basename(path), t["trace"], i, rc, got_applied, got_state, exp)
            for j in range(len(fields)): st[j] = out[j + 1]
print(f"native steps: {total}, mismatches: {bad}")
sys.exit(1 if bad else 0)
