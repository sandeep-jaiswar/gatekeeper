package io.gatekeeper.example.orders;

import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import java.util.Map;
import java.util.stream.Stream;

/**
 * Replays every trace in a directory against the {@link OrderLifecycle} facade on the classpath and prints
 * one line per failing trace, then a summary. Exit status 0 means every trace passed.
 *
 * <p>It lives in the generated package because the generated JSON reader is package-private. The same
 * file is compiled against the reference binding and against each broken copy (see run-java.sh).
 */
public final class ConformanceMain {
    private ConformanceMain() {}

    public static void main(String[] args) throws Exception {
        Path dir = Path.of(args.length > 0 ? args[0] : "spec/traces");
        List<Path> files;
        try (Stream<Path> s = Files.list(dir)) {
            files = s.filter(p -> p.getFileName().toString().endsWith(".json")).sorted().toList();
        }
        int failing = 0;
        for (Path f : files) {
            String failure = check(f);
            if (failure != null) {
                failing++;
                System.out.println(failure);
            }
        }
        System.out.printf("traces: %d, failing: %d%n", files.size(), failing);
        System.exit(failing == 0 ? 0 : 1);
    }

    /** Returns null when the trace passes, otherwise a report line naming the trace and the first bad step. */
    static String check(Path file) throws Exception {
        Map<String, Object> trace = GkJson.object(GkJson.parse(Files.readString(file)));
        String name = (String) trace.get("name");
        OrderLifecycleState state = OrderLifecycle.initial();
        List<Object> steps = GkJson.list(trace.get("steps"));
        for (int i = 0; i < steps.size(); i++) {
            Map<String, Object> step = GkJson.object(steps.get(i));
            OrderLifecycleEvent event = OrderLifecycleEvent.fromSpecName((String) step.get("event"));
            long[] args = GkJson.object(step.get("params")).values().stream()
                    .mapToLong(v -> ((Number) v).longValue()).toArray();
            OrderLifecycleResult result = OrderLifecycle.apply(state, event, args);
            String actual = result instanceof OrderLifecycleResult.Applied ? "Applied" : "Rejected";
            if (result instanceof OrderLifecycleResult.Applied applied) {
                state = applied.next();
            }
            Map<String, Object> expect = GkJson.object(step.get("expect"));
            String wanted = (String) expect.get("result");
            if (!actual.equals(wanted)) {
                return fail(name, i, "result " + actual + ", expected " + wanted);
            }
            Map<String, Object> want = GkJson.object(expect.get("state"));
            if (!state.status().name().equals(want.get("status"))) {
                return fail(name, i, "status is " + state.status() + ", expected " + want.get("status"));
            }
            if (state.filledQty() != ((Number) want.get("filledQty")).longValue()) {
                return fail(name, i, "filledQty is " + state.filledQty() + ", expected " + want.get("filledQty"));
            }
            if (state.orderQty() != ((Number) want.get("orderQty")).longValue()) {
                return fail(name, i, "orderQty is " + state.orderQty() + ", expected " + want.get("orderQty"));
            }
        }
        return null;
    }

    private static String fail(String trace, int step, String message) {
        return "FAIL " + trace + " step " + step + ": " + message;
    }
}
