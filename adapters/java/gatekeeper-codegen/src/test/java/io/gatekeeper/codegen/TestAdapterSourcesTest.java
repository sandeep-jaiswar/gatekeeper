package io.gatekeeper.codegen;

import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

class TestAdapterSourcesTest {
    private static final String PKG = "com.example.counter.gate";

    @TempDir
    Path tmp;

    private String generated(String file) throws IOException {
        Ir ir = CounterFixture.ir();
        GenConfig cfg = CounterFixture.config(tmp.resolve("out"), null, null);
        Names names = Names.of(ir, cfg);
        new TestAdapterSources(ir, cfg, names, new JavaSources(ir, cfg, names)).write(tmp.resolve("java"));
        return Files.readString(tmp.resolve("java").resolve(PKG.replace('.', '/')).resolve(file));
    }

    @Test
    void theAdapterServesAnyModelImplementation() throws IOException {
        String a = generated("CounterTestAdapter.java");
        assertTrue(a.contains("public final class CounterTestAdapter {"));
        assertTrue(a.contains("public static void serve(Supplier<? extends CounterModel> models)"));
        assertTrue(a.contains("Class.forName(args[0]).asSubclass(CounterModel.class)"));
        // Model output on System.out cannot corrupt the protocol stream.
        assertTrue(a.contains("System.setOut(System.err);"));
    }

    @Test
    void eventsAndStateAreDecodedFromTheWireAndEncodedBack() throws IOException {
        String a = generated("CounterTestAdapter.java");
        assertTrue(a.contains("case \"Start\" -> new CounterEvent.Start();"));
        assertTrue(a.contains("case \"Tick\" -> new CounterEvent.Tick(integer(params, \"by\"));"));
        assertTrue(a.contains("new CounterState(enumNamed(Phase.class, m, \"phase\"), integer(m, \"count\"), bool(m, \"armed\"))"));
        assertTrue(a.contains("quote(\"count\") + \":\" + quote(Long.toString(s.count()))"));
    }

    @Test
    void startingAwayFromInitialNeedsResettable() throws IOException {
        String a = generated("CounterTestAdapter.java");
        assertTrue(a.contains("if (fresh instanceof CounterResettable r) {"));
        assertTrue(a.contains("implement CounterResettable to start from any state"));
        assertTrue(generated("CounterResettable.java").contains("void reset(CounterState state);"));
    }

    @Test
    void theWireReaderIsSeparateFromTheTestReader() throws IOException {
        String w = generated("GkWire.java");
        assertTrue(w.contains("final class GkWire {"));
        assertFalse(w.contains("GkJson"));
        assertFalse(w.contains("{{"));
    }
}
