package io.gatekeeper.codegen;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;

/**
 * Generates the Java 21 binding for one spec from its IR (see {@code gatekeeper ir}): the typed API and the JNI
 * bridge under {@code javaPackage}, the JNI C file, and, when {@code traces} is set, a JUnit trace test.
 * Build tools (Maven, Gradle) call this; the output is the same whichever tool runs it.
 */
public final class Generator {
    private Generator() {}

    /** What was generated: the facade's name prefix (e.g. "OrderLifecycle") and the fully qualified bridge class. */
    public record Result(String prefix, String bridgeFqn) {}

    /**
     * @param ir            the spec IR JSON file
     * @param javaPackage   package for the generated API
     * @param javaOut       root for the Java main sources (added to the compile source roots by the caller)
     * @param nativeOut     directory for the JNI C file
     * @param testOut       root for the generated JUnit trace test; null when {@code traces} is null
     * @param traces        directory of trace JSON files; null to skip the trace test
     */
    public static Result generate(Path ir, String javaPackage, Path javaOut, Path nativeOut, Path testOut, Path traces)
            throws IOException {
        Ir spec = Ir.read(ir.toFile());
        JavaSources java = new JavaSources(spec, javaPackage);
        java.writeMain(javaOut);
        Files.createDirectories(nativeOut);
        Files.writeString(nativeOut.resolve(spec.cPrefix() + "_jni.c"), new JniSource(spec).generate());
        if (traces != null) {
            if (testOut == null) throw new IllegalArgumentException("testOut is required when traces is set");
            java.writeTest(testOut, traces.toAbsolutePath());
        }
        return new Result(java.prefix(), java.bridgeFqn());
    }
}
