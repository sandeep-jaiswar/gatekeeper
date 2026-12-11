package io.gatekeeper.codegen;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;

/**
 * Generates the Java binding for one spec from its IR v2 JSON and the {@code java:} config. Build tools (Maven,
 * Gradle) and the {@link Main} command line all call this, so the output is the same whichever tool runs it.
 * The output is deterministic: the same IR and config always produce byte-identical files.
 */
public final class Generator {
    private Generator() {}

    /**
     * Where each kind of file goes. {@code testJava} and {@code testResources} are used only when the config has
     * {@code traces}.
     *
     * @param java           root of the main Java sources (the package directories are created under it)
     * @param nativeC        directory for the JNI C file
     * @param testJava       root of the generated test sources
     * @param testResources  root of the test resources; trace files are copied under {@code gatekeeper-traces/}
     */
    public record Outputs(Path java, Path nativeC, Path testJava, Path testResources) {}

    /** What was generated. */
    public record Result(String name, String bridgeFqn, Path nativeFile) {}

    public static Result generate(Path ir, GenConfig cfg, Outputs out) throws IOException {
        Ir spec = Ir.read(ir.toFile());
        Names names = Names.of(spec, cfg);
        JavaSources java = new JavaSources(spec, cfg, names);
        java.write(out.java());
        new TestAdapterSources(spec, cfg, names, java).write(out.java());
        Files.createDirectories(out.nativeC());
        Path nativeFile = out.nativeC().resolve(names.nativeLibrary() + "_jni.c");
        Files.writeString(nativeFile, new JniSource(spec, java.bridgeFqn()).generate());
        if (cfg.traces() != null) {
            if (out.testJava() == null || out.testResources() == null) {
                throw new IllegalArgumentException("testJava and testResources are required when traces are configured");
            }
            new TestSources(spec, cfg, names, java).write(out.testJava(), out.testResources(), cfg.traces());
        }
        return new Result(names.name(), java.bridgeFqn(), nativeFile);
    }
}
