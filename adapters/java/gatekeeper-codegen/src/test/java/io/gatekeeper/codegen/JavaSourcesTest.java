package io.gatekeeper.codegen;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

class JavaSourcesTest {
    private static final String PKG = "com.example.counter.gate";

    @TempDir
    Path tmp;

    private String generated(String file) throws IOException {
        return Files.readString(tmp.resolve("java").resolve(PKG.replace('.', '/')).resolve(file));
    }

    private void writeSources() throws IOException {
        Ir ir = CounterFixture.ir();
        GenConfig cfg = CounterFixture.config(tmp.resolve("out"), null, null);
        new JavaSources(ir, cfg, Names.of(ir, cfg)).write(tmp.resolve("java"));
    }

    @Test
    void eventRecordsCarryTheirParameters() throws IOException {
        writeSources();
        String events = generated("CounterEvent.java");
        assertTrue(events.contains("public sealed interface CounterEvent permits CounterEvent.Start, CounterEvent.Tick {"));
        assertTrue(events.contains("record Start() implements CounterEvent {}"));
        assertTrue(events.contains("record Tick(long by) implements CounterEvent {}"));
    }

    @Test
    void intFieldsGetABoundsCheckInTheStateRecord() throws IOException {
        writeSources();
        String state = generated("CounterState.java");
        assertTrue(state.contains("public record CounterState("));
        assertTrue(state.contains("checkRange(\"count\", count, 0L, 10L);"));
        assertTrue(state.contains("Objects.requireNonNull(phase, \"phase\");"));
        assertTrue(state.contains("long count,"));
    }

    @Test
    void enumsAndResultAndModelAreGenerated() throws IOException {
        writeSources();
        assertTrue(generated("Phase.java").contains("public enum Phase {"));
        assertTrue(generated("Phase.java").contains("IDLE"));
        assertTrue(generated("CounterResult.java").contains("public record CounterResult(boolean applied, CounterState state) {}"));
        String model = generated("CounterModel.java");
        assertTrue(model.contains("public interface CounterModel {"));
        assertTrue(model.contains("CounterState initial();"));
        assertTrue(model.contains("CounterResult apply(CounterEvent event);"));
        assertTrue(model.contains("CounterState snapshot();"));
    }

    @Test
    void bridgeIsPackagePrivateAndChecksTheAbiAtLoad() throws IOException {
        writeSources();
        String bridge = generated("CounterBridge.java");
        assertTrue(bridge.contains("final class CounterBridge {"));
        assertTrue(bridge.contains("static final long ABI_VERSION = 2943966065L;"));
        assertTrue(bridge.contains("if (abi != ABI_VERSION) {"));
        assertTrue(bridge.contains("private static native int nativeStep(long[] state, int event, long[] params, long[] out);"));
        assertTrue(bridge.contains("if (params[i] < PARAM_MIN[index][i] || params[i] > PARAM_MAX[index][i])"));
        assertTrue(bridge.contains("private static final long[][] PARAM_MAX = { {}, { 3L } };"));
    }

    @Test
    void jniSignaturesMatchTheContract() {
        String c = new JniSource(CounterFixture.ir(), PKG + ".CounterBridge").generate();
        assertTrue(c.contains("#include \"gk_counter.h\""));
        assertTrue(c.contains("JNIEXPORT jint JNICALL Java_com_example_counter_gate_CounterBridge_nativeAbiVersion(JNIEnv *env, jclass cls) {"));
        assertTrue(c.contains("return (jint)gk_counter_abi_version();"));
        assertTrue(c.contains("return (jint)gk_counter_init();"));
        assertTrue(c.contains("JNIEXPORT jint JNICALL Java_com_example_counter_gate_CounterBridge_nativeStep(JNIEnv *env, jclass cls, jlongArray state, jint event, jlongArray params, jlongArray out) {"));
        assertTrue(c.contains("rc = gk_counter_step(st, (uint32_t)event, np > 0 ? pv : NULL, res);"));
        assertTrue(c.contains("#define GK_BAD_ARGUMENTS (-100)"));
    }

    @Test
    void conformanceTestIsAbstractAndTakesTheModelFactory() throws IOException {
        Path traces = Path.of("../../../examples/java-counter/traces").toAbsolutePath().normalize();
        Ir ir = CounterFixture.ir();
        GenConfig cfg = new GenConfig(PKG, null, null, traces, tmp.resolve("out"));
        new TestSources(ir, cfg, Names.of(ir, cfg), new JavaSources(ir, cfg, Names.of(ir, cfg)))
                .write(tmp.resolve("test"), tmp.resolve("res"), traces);
        String test = Files.readString(tmp.resolve("test").resolve(PKG.replace('.', '/')).resolve("CounterConformanceTest.java"));
        assertTrue(test.contains("public abstract class CounterConformanceTest {"));
        assertTrue(test.contains("protected CounterConformanceTest(Supplier<CounterModel> models) {"));
        assertTrue(test.contains("@TestFactory"));
        assertTrue(test.contains("private static final String[] TRACE_FILES = { \"count-limit-reached.jsonl\", "
                + "\"param-range-rejected.jsonl\", \"start-tick-done.jsonl\" };"));
        assertTrue(test.contains("expected applied="));
        assertTrue(Files.exists(tmp.resolve("res").resolve("gatekeeper-traces").resolve("start-tick-done.jsonl")));
    }

    @Test
    void generationIsDeterministic() throws IOException {
        Ir ir = CounterFixture.ir();
        GenConfig cfg = CounterFixture.config(tmp.resolve("a"), null, null);
        new JavaSources(ir, cfg, Names.of(ir, cfg)).write(tmp.resolve("a"));
        new JavaSources(ir, cfg, Names.of(ir, cfg)).write(tmp.resolve("b"));
        assertEquals(Files.readString(tmp.resolve("a").resolve(PKG.replace('.', '/')).resolve("CounterBridge.java")),
                Files.readString(tmp.resolve("b").resolve(PKG.replace('.', '/')).resolve("CounterBridge.java")));
        assertEquals(new JniSource(ir, PKG + ".CounterBridge").generate(), new JniSource(ir, PKG + ".CounterBridge").generate());
    }

    @Test
    void unsupportedIrVersionIsRejected() {
        assertThrows(IOException.class, () -> CounterFixture.irWithVersion(1));
    }

    @Test
    void configReadsTheJavaBlockAndResolvesPathsFromTheConfigFile() throws IOException {
        Path cfgFile = tmp.resolve("gatekeeper.yaml");
        Files.writeString(cfgFile, """
                spec: counter.ir.json
                java:
                  package: com.example.gate   # generated package
                  model: CounterModel
                  nativeLibrary: "gk_counter"
                  traces: traces
                  output: target/gen
                """);
        GenConfig cfg = GenConfig.fromYaml(cfgFile);
        assertEquals("com.example.gate", cfg.javaPackage());
        assertEquals("CounterModel", cfg.model());
        assertEquals("gk_counter", cfg.nativeLibrary());
        assertEquals(tmp.resolve("traces").toAbsolutePath().normalize(), cfg.traces());
        assertEquals(tmp.resolve("target/gen").toAbsolutePath().normalize(), cfg.output());
    }

    @Test
    void configRejectsAMissingPackageAndUnknownKeys() throws IOException {
        Path noPackage = tmp.resolve("a.yaml");
        Files.writeString(noPackage, "java:\n  model: CounterModel\n");
        assertThrows(IOException.class, () -> GenConfig.fromYaml(noPackage));
        Path unknown = tmp.resolve("b.yaml");
        Files.writeString(unknown, "java:\n  package: a.b\n  colour: red\n");
        assertThrows(IOException.class, () -> GenConfig.fromYaml(unknown));
    }

    @Test
    void traceFilesAreSortedAndOnlyJsonLines() throws IOException {
        Path dir = tmp.resolve("traces");
        Files.createDirectories(dir);
        Files.writeString(dir.resolve("b.jsonl"), "{}\n");
        Files.writeString(dir.resolve("a.jsonl"), "{}\n");
        Files.writeString(dir.resolve("notes.txt"), "x");
        List<String> names = TestSources.traceFiles(dir).stream().map(p -> p.getFileName().toString()).toList();
        assertEquals(List.of("a.jsonl", "b.jsonl"), names);
        assertFalse(names.contains("notes.txt"));
    }
}
