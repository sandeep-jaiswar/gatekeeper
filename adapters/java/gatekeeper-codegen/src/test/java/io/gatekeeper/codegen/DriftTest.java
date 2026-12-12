package io.gatekeeper.codegen;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

class DriftTest {
    private static final Path SPEC = Path.of("../../../spec/counter.yaml").toAbsolutePath().normalize();

    @TempDir
    Path tmp;

    /** Writes the counter IR with the given spec digest recorded (null records none). */
    private Path ir(String digest) throws IOException {
        ObjectMapper json = new ObjectMapper();
        ObjectNode root = (ObjectNode) json.readTree(CounterFixture.file().toFile());
        if (digest == null) root.remove("source");
        else root.putObject("source").put("specSha256", digest);
        Path file = tmp.resolve("counter.ir.json");
        Files.writeString(file, json.writerWithDefaultPrettyPrinter().writeValueAsString(root));
        return file;
    }

    private Path generatedJava() {
        return tmp.resolve("java");
    }

    private Path generatedNative() {
        return tmp.resolve("native");
    }

    /** Generates the binding for the IR into the java and native directories, as the build does. */
    private void generate(Path ir) throws IOException {
        GenConfig cfg = CounterFixture.config(tmp.resolve("out"), null, null);
        Generator.generate(ir, cfg, new Generator.Outputs(generatedJava(), generatedNative(),
                tmp.resolve("test-java"), tmp.resolve("test-resources")));
    }

    private Drift.Report check(Path ir) throws IOException {
        return Drift.binding(ir, SPEC, CounterFixture.config(tmp.resolve("out"), null, null),
                generatedJava(), generatedNative());
    }

    @Test
    void anIRWithoutADigestIsReported() throws IOException {
        Path ir = ir(null);
        generate(ir);
        Drift.Report r = check(ir);
        assertTrue(r.problems().stream().anyMatch(p -> p.contains("records no spec digest")), r.problems().toString());
    }

    @Test
    void aSpecEditedAfterTheIrIsReported() throws IOException {
        Path ir = ir("00".repeat(32));
        generate(ir);
        Drift.Report r = check(ir);
        assertTrue(r.problems().stream().anyMatch(p -> p.contains("changed after the IR")), r.problems().toString());
    }

    @Test
    void aCurrentBindingHasNoProblemsAndNamesItsBridge() throws IOException {
        Path ir = ir(Drift.sha256(SPEC));
        generate(ir);
        Drift.Report r = check(ir);
        assertTrue(r.problems().isEmpty(), r.problems().toString());
        assertNotNull(r.bridgeFqn());
        assertTrue(r.bridgeFqn().endsWith("CounterBridge"), r.bridgeFqn());
    }

    @Test
    void staleAndMissingGeneratedFilesAreReported() throws IOException {
        Path ir = ir(Drift.sha256(SPEC));
        generate(ir);
        Path bridge = Files.walk(generatedJava()).filter(p -> p.getFileName().toString().equals("CounterBridge.java"))
                .findFirst().orElseThrow();
        Files.writeString(bridge, Files.readString(bridge) + "// stale\n");
        Path state = Files.walk(generatedJava()).filter(p -> p.getFileName().toString().equals("CounterState.java"))
                .findFirst().orElseThrow();
        Files.delete(state);

        Drift.Report r = check(ir);
        assertTrue(r.problems().stream().anyMatch(p -> p.contains("CounterBridge.java is out of date")), r.problems().toString());
        assertTrue(r.problems().stream().anyMatch(p -> p.contains("CounterState.java is missing")), r.problems().toString());
    }

    @Test
    void theLaunchersPathIsTheRunningJvm() throws IOException {
        assertTrue(Drift.javaExecutable().toString().contains("java"), Drift.javaExecutable().toString());
        assertEquals(64, Drift.sha256(SPEC).length());
    }

    @Test
    void theCounterIrRecordsTheDigestOfItsSpec() throws IOException {
        JsonNode source = new ObjectMapper().readTree(Files.readString(CounterFixture.file())).path("source");
        assertEquals(Drift.sha256(SPEC), source.path("specSha256").asText());
    }
}
