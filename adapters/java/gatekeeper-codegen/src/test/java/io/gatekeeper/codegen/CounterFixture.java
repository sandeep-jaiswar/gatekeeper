package io.gatekeeper.codegen;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;

/** Loads the sample IR (examples/java-counter) so the tests exercise the same fixture as the sample build. */
final class CounterFixture {
    private CounterFixture() {}

    static Path file() {
        return Path.of("../../../examples/java-counter/gatekeeper/counter.ir.json").toAbsolutePath().normalize();
    }

    static Ir ir() {
        try {
            return Ir.read(file().toFile());
        } catch (IOException e) {
            throw new IllegalStateException(e);
        }
    }

    static GenConfig config(Path output, String model, String nativeLibrary) {
        return new GenConfig("com.example.counter.gate", model, nativeLibrary, null, output);
    }

    /** The fixture with its enum renamed, to test name collisions. */
    static Ir irWithEnumNamed(String name) throws IOException {
        return read(text().replace("\"Phase\"", "\"" + name + "\""));
    }

    static Ir irWithVersion(int version) throws IOException {
        return read(text().replace("\"ir\": 1", "\"ir\": " + version));
    }

    static String text() throws IOException {
        return Files.readString(file());
    }

    private static Ir read(String json) throws IOException {
        Path tmp = Files.createTempFile("counter-ir", ".json");
        Files.writeString(tmp, json);
        return Ir.read(tmp.toFile());
    }
}
