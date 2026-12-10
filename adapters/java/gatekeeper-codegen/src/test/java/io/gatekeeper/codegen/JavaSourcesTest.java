package io.gatekeeper.codegen;

import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

/** Checks the generated Java and C sources for the loader and runtime behaviour, from the repo's order-lifecycle IR. */
class JavaSourcesTest {
    private static final Path IR = Path.of("../../../spec/order-lifecycle.ir.json");

    @TempDir
    Path out;

    private JavaSources sources() throws IOException {
        return new JavaSources(Ir.read(IR.toFile()), "io.gatekeeper.example.orders");
    }

    private String bridge() throws IOException {
        sources().writeMain(out);
        Path bridge = out.resolve("io/gatekeeper/bridge/OrderLifecycleBridge.java");
        return Files.readString(bridge);
    }

    @Test
    void fastPathIsVolatileAndTheLockIsOnlyTakenUntilLoaded() throws IOException {
        String src = bridge();
        assertTrue(src.contains("private static volatile boolean loaded;"), "loaded flag must be volatile");
        assertTrue(src.contains("if (loaded) return;"), "fast path must not take the lock");
    }

    @Test
    void extractionIsCachedAndWritesAtomically() throws IOException {
        String src = bridge();
        assertTrue(src.contains("ATOMIC_MOVE"), "extraction must move the finished file into place");
        assertTrue(src.contains("Files.exists(out)"), "an existing extracted copy must be reused");
        assertFalse(src.contains("deleteOnExit"), "extracted libraries must not be deleted on exit");
    }

    @Test
    void sidecarsCoverEveryPlatformInDependencyOrder() throws IOException {
        String src = bridge();
        int init = src.indexOf("\"libInit_shared.dll\"");
        int leanshared = src.indexOf("\"libleanshared.dll\"");
        assertTrue(init >= 0 && leanshared > init, "libInit_shared.dll must be loaded before libleanshared.dll");
        assertTrue(src.contains("\"libleanshared.so\""), "Linux runtime must be listed");
    }

    @Test
    void jniGlueBindsTheBridgeClassAndStep() throws IOException {
        String c = new JniSource(Ir.read(IR.toFile())).generate();
        assertTrue(c.contains("Java_io_gatekeeper_bridge_OrderLifecycleBridge_nativeStep"),
                "JNI glue must export nativeStep under the bridge class");
    }
}
