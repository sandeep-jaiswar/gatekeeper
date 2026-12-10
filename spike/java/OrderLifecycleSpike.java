// J0 spike: call the Lean-compiled order-lifecycle step function from JDK FFM and replay the
// reference traces. Not the production binding; it exists to validate the native path.
//
// Usage (from a shell, JDK 22+):
//   node flatten-traces.mjs <traces-dir> > steps.tsv
//   java --enable-native-access=ALL-UNNAMED OrderLifecycleSpike.java <libgk_order_lifecycle.so> steps.tsv
import java.lang.foreign.Arena;
import java.lang.foreign.FunctionDescriptor;
import java.lang.foreign.Linker;
import java.lang.foreign.MemoryLayout;
import java.lang.foreign.MemorySegment;
import java.lang.foreign.SegmentAllocator;
import java.lang.foreign.StructLayout;
import java.lang.foreign.SymbolLookup;
import java.lang.invoke.MethodHandle;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;

import static java.lang.foreign.ValueLayout.JAVA_BYTE;
import static java.lang.foreign.ValueLayout.JAVA_LONG;

public class OrderLifecycleSpike {
    // Index order must match the spec: types.State and the events list in spec/order-lifecycle.yaml.
    static final String[] STATUS = {"DRAFT", "NEW", "ACCEPTED", "PARTIALLY_FILLED", "FILLED", "CANCELLED", "REJECTED"};
    static final String[] EVENT = {"Submit", "Accept", "Fill", "Cancel", "Reject"};

    // gk_order_lifecycle_state { uint8_t status; uint64_t filledQty; uint64_t orderQty; }
    static final StructLayout STATE = MemoryLayout.structLayout(
            JAVA_BYTE.withName("status"),
            MemoryLayout.paddingLayout(7),
            JAVA_LONG.withName("filledQty"),
            JAVA_LONG.withName("orderQty"));

    // gk_order_lifecycle_result { uint8_t applied; gk_order_lifecycle_state next; }
    static final StructLayout RESULT = MemoryLayout.structLayout(
            JAVA_BYTE.withName("applied"),
            MemoryLayout.paddingLayout(7),
            STATE.withName("next"));

    record State(int status, long filled, long order) {}

    public static void main(String[] args) throws Throwable {
        Path lib = Path.of(args[0]);
        boolean bench = args[1].equals("bench");
        List<String> lines = bench ? List.of() : Files.readAllLines(Path.of(args[1]));

        try (Arena arena = Arena.ofConfined()) {
            SymbolLookup symbols = SymbolLookup.libraryLookup(lib, arena);
            Linker linker = Linker.nativeLinker();

            MethodHandle init = linker.downcallHandle(
                    symbols.find("gk_order_lifecycle_init").orElseThrow(),
                    FunctionDescriptor.ofVoid());
            // Struct return: the first argument is the allocator for the returned segment.
            MethodHandle step = linker.downcallHandle(
                    symbols.find("gk_order_lifecycle_step").orElseThrow(),
                    FunctionDescriptor.of(RESULT, STATE, JAVA_BYTE, JAVA_LONG));

            init.invokeExact();

            if (bench) {
                bench(step, arena);
                return;
            }

            MemorySegment stateIn = arena.allocate(STATE);
            State current = new State(0, 0, 0);
            int steps = 0;
            int failures = 0;
            String currentTrace = null;

            for (String line : lines) {
                if (line.isBlank()) continue;
                String[] c = line.split("\t");
                String trace = c[0];
                int index = Integer.parseInt(c[1]);
                int event = indexOf(EVENT, c[2]);
                long qty = Long.parseLong(c[3]);
                String expResult = c[4];
                String expStatus = c[5];
                long expFilled = Long.parseLong(c[6]);
                long expOrder = Long.parseLong(c[7]);

                if (index == 0) {
                    // Every trace starts from the spec's initial state.
                    currentTrace = trace;
                    current = new State(0, 0, 0);
                }

                stateIn.set(JAVA_BYTE, 0, (byte) current.status());
                stateIn.set(JAVA_LONG, 8, current.filled());
                stateIn.set(JAVA_LONG, 16, current.order());

                MemorySegment result = (MemorySegment) step.invoke(arena, stateIn, (byte) event, qty);
                boolean applied = result.get(JAVA_BYTE, 0) != 0;
                MemorySegment next = result.asSlice(8, STATE.byteSize());
                State actual = new State(
                        Byte.toUnsignedInt(next.get(JAVA_BYTE, 0)),
                        next.get(JAVA_LONG, 8),
                        next.get(JAVA_LONG, 16));

                String actResult = applied ? "Applied" : "Rejected";
                String actStatus = STATUS[actual.status()];
                steps++;

                boolean ok = expResult.equals(actResult)
                        && expStatus.equals(actStatus)
                        && expFilled == actual.filled()
                        && expOrder == actual.order();
                if (!ok) {
                    failures++;
                    if (failures <= 5) {
                        System.out.printf("DIVERGE %s step %d (%s): expected %s %s filled=%d order=%d; got %s %s filled=%d order=%d%n",
                                trace, index, EVENT[event], expResult, expStatus, expFilled, expOrder,
                                actResult, actStatus, actual.filled(), actual.order());
                    }
                }
                current = actual;
            }

            System.out.printf("%d steps checked, %d divergences%n", steps, failures);
            if (failures > 0) System.exit(1);
        }
    }

    // Hand-written transition in plain Java, the code a service would use without Lean. Same rules as the spec.
    static State refStep(State s, int ev, long qty, boolean[] applied) {
        applied[0] = false;
        int st = s.status();
        switch (ev) {
            case 0 -> { // Submit(qty): DRAFT, qty > 0 -> NEW, orderQty = qty
                if (st == 0 && qty > 0) { applied[0] = true; return new State(1, 0, qty); }
            }
            case 1 -> { // Accept: NEW -> ACCEPTED
                if (st == 1) { applied[0] = true; return new State(2, s.filled(), s.order()); }
            }
            case 2 -> { // Fill(qty): ACCEPTED|PARTIALLY_FILLED, filled + qty <= order
                if ((st == 2 || st == 3) && s.filled() + qty <= s.order()) {
                    applied[0] = true;
                    long f = s.filled() + qty;
                    return new State(f == s.order() ? 4 : 3, f, s.order());
                }
            }
            case 3 -> { // Cancel: NEW|ACCEPTED|PARTIALLY_FILLED -> CANCELLED
                if (st == 1 || st == 2 || st == 3) { applied[0] = true; return new State(5, s.filled(), s.order()); }
            }
            case 4 -> { // Reject: NEW -> REJECTED
                if (st == 1) { applied[0] = true; return new State(6, s.filled(), s.order()); }
            }
            default -> { }
        }
        return s;
    }

    // Overhead measurement: Lean through FFM vs the hand-written Java transition, same input sequence.
    static void bench(MethodHandle step, Arena arena) throws Throwable {
        final int calls = 20_000_000;
        final int[] events = {0, 1, 2, 2};
        final long[] qtys = {100, 0, 40, 60};
        MemorySegment in = arena.allocate(STATE);
        MemorySegment out = arena.allocate(RESULT);
        SegmentAllocator reuse = (size, align) -> out; // avoids growing the arena on every call
        boolean[] applied = new boolean[1];

        double bestFfm = Double.MAX_VALUE;
        double bestRef = Double.MAX_VALUE;
        long ffmChecksum = 0;
        long refChecksum = 0;
        for (int round = 0; round < 5; round++) {
            State s = new State(0, 0, 0);
            long sum = 0;
            long t0 = System.nanoTime();
            for (int i = 0; i < calls; i++) {
                int k = i & 3;
                if (k == 0) s = new State(0, 0, 0);
                in.set(JAVA_BYTE, 0, (byte) s.status());
                in.set(JAVA_LONG, 8, s.filled());
                in.set(JAVA_LONG, 16, s.order());
                MemorySegment r = (MemorySegment) step.invoke(reuse, in, (byte) events[k], qtys[k]);
                s = new State(Byte.toUnsignedInt(r.get(JAVA_BYTE, 8)), r.get(JAVA_LONG, 16), r.get(JAVA_LONG, 24));
                sum += s.status() + s.filled() + s.order();
            }
            long t1 = System.nanoTime();
            bestFfm = Math.min(bestFfm, (t1 - t0) / (double) calls);
            ffmChecksum = sum;

            s = new State(0, 0, 0);
            sum = 0;
            t0 = System.nanoTime();
            for (int i = 0; i < calls; i++) {
                int k = i & 3;
                if (k == 0) s = new State(0, 0, 0);
                s = refStep(s, events[k], qtys[k], applied);
                sum += s.status() + s.filled() + s.order();
            }
            t1 = System.nanoTime();
            bestRef = Math.min(bestRef, (t1 - t0) / (double) calls);
            refChecksum = sum;
        }

        System.out.printf("calls per round: %d (best of 5)%n", calls);
        System.out.printf("lean via FFM:          %.1f ns/call%n", bestFfm);
        System.out.printf("hand-written Java:     %.1f ns/call%n", bestRef);
        System.out.printf("overhead per call:     %.1f ns%n", bestFfm - bestRef);
        System.out.printf("checksums agree: %b (%d)%n", ffmChecksum == refChecksum, ffmChecksum);
        if (ffmChecksum != refChecksum) System.exit(1);
    }

    static int indexOf(String[] names, String name) {
        for (int i = 0; i < names.length; i++) if (names[i].equals(name)) return i;
        throw new IllegalArgumentException("unknown name: " + name);
    }
}
