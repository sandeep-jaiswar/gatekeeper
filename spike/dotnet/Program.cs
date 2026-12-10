// C0 spike: call the Lean-compiled order-lifecycle library through P/Invoke and replay the reference
// traces. Not the production binding; it exists to validate the native path.
// Usage: dotnet run -- <traces-dir>   (LD_LIBRARY_PATH must include the directory with libgk_order_lifecycle.so)
using System.Runtime.InteropServices;
using System.Text.Json;

// Index order must match the spec (types.State and the events list in spec/order-lifecycle.yaml).
string[] statusNames = { "DRAFT", "NEW", "ACCEPTED", "PARTIALLY_FILLED", "FILLED", "CANCELLED", "REJECTED" };
string[] eventNames = { "Submit", "Accept", "Fill", "Cancel", "Reject" };

if (args.Length != 1) {
    Console.Error.WriteLine("usage: dotnet run -- <traces-dir>");
    return 2;
}

NativeGk.gk_order_lifecycle_init();

int steps = 0;
int failures = 0;
foreach (string file in Directory.GetFiles(args[0], "*.json").OrderBy(f => f, StringComparer.Ordinal)) {
    using JsonDocument doc = JsonDocument.Parse(File.ReadAllText(file));
    JsonElement root = doc.RootElement;
    string name = root.GetProperty("name").GetString();
    NativeGk.State state = new NativeGk.State { Status = 0, FilledQty = 0, OrderQty = 0 };

    int index = 0;
    foreach (JsonElement st in root.GetProperty("steps").EnumerateArray()) {
        string eventName = st.GetProperty("event").GetString();
        byte ev = (byte)Array.IndexOf(eventNames, eventName);
        ulong qty = st.TryGetProperty("params", out JsonElement p) && p.TryGetProperty("qty", out JsonElement q)
            ? q.GetUInt64()
            : 0UL;

        NativeGk.Result r = NativeGk.gk_order_lifecycle_step(state, ev, qty);

        JsonElement exp = st.GetProperty("expect");
        JsonElement expState = exp.GetProperty("state");
        string gotResult = r.Applied != 0 ? "Applied" : "Rejected";
        string gotStatus = statusNames[r.Next.Status];

        bool ok = exp.GetProperty("result").GetString() == gotResult
            && expState.GetProperty("status").GetString() == gotStatus
            && expState.GetProperty("filledQty").GetUInt64() == r.Next.FilledQty
            && expState.GetProperty("orderQty").GetUInt64() == r.Next.OrderQty;

        steps++;
        if (!ok) {
            failures++;
            if (failures <= 5) {
                Console.WriteLine(
                    $"DIVERGE {name} step {index} ({eventName}): expected {exp.GetRawText()}, " +
                    $"got result={gotResult} status={gotStatus} filled={r.Next.FilledQty} order={r.Next.OrderQty}");
            }
        }
        state = r.Next;
        index++;
    }
}

Console.WriteLine($"{steps} steps checked, {failures} divergences");
return failures > 0 ? 1 : 0;

static class NativeGk {
    // Matches gk_order_lifecycle_state: uint8_t status; uint64_t filledQty; uint64_t orderQty;
    [StructLayout(LayoutKind.Sequential)]
    public struct State {
        public byte Status;
        public ulong FilledQty;
        public ulong OrderQty;
    }

    // Matches gk_order_lifecycle_result: uint8_t applied; gk_order_lifecycle_state next;
    [StructLayout(LayoutKind.Sequential)]
    public struct Result {
        public byte Applied;
        public State Next;
    }

    [DllImport("gk_order_lifecycle", CallingConvention = CallingConvention.Cdecl)]
    public static extern void gk_order_lifecycle_init();

    [DllImport("gk_order_lifecycle", CallingConvention = CallingConvention.Cdecl)]
    public static extern Result gk_order_lifecycle_step(State s, byte ev, ulong qty);
}
