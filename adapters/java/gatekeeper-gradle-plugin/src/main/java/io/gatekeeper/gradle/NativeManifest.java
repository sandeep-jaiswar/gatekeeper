package io.gatekeeper.gradle;

import org.gradle.api.GradleException;

import java.io.File;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.ArrayList;
import java.util.List;

/**
 * Reads {@code gatekeeper-natives.txt}, the list of native libraries in load order that the native build writes from the
 * built library's dependency graph ({@code native/write-manifest.sh}). The plugin bundles exactly the files it lists and
 * fails when the list and the directory disagree, so no library name is kept by hand.
 */
final class NativeManifest {
    static final String FILE = "gatekeeper-natives.txt";

    private NativeManifest() {}

    /** The listed library names in load order, the JNI library last. Fails when the list is absent, empty or names a missing file. */
    static List<String> read(File nativeDir) {
        File manifest = new File(nativeDir, FILE);
        if (!manifest.isFile()) {
            throw new GradleException("gatekeeper: " + manifest + " is missing. native/build-jni.sh writes it from the "
                    + "built library's dependency graph; rebuild the native library with it.");
        }
        List<String> names = new ArrayList<>();
        try {
            for (String line : Files.readAllLines(manifest.toPath(), StandardCharsets.UTF_8)) {
                String n = line.trim();
                if (!n.isEmpty() && !n.startsWith("#")) names.add(n);
            }
        } catch (IOException e) {
            throw new GradleException("gatekeeper: cannot read " + manifest, e);
        }
        if (names.isEmpty()) throw new GradleException("gatekeeper: " + manifest + " lists no libraries");
        for (String n : names) {
            if (n.contains("/") || n.contains("\\")) {
                throw new GradleException("gatekeeper: " + manifest + " must list file names only, not " + n);
            }
            if (!new File(nativeDir, n).isFile()) {
                throw new GradleException("gatekeeper: " + manifest + " lists " + n + ", but " + new File(nativeDir, n)
                        + " does not exist; the manifest and the build output disagree. Rebuild the native library.");
            }
        }
        return names;
    }

    /** The files to bundle: every listed library, and the manifest itself. */
    static List<File> bundled(File nativeDir) {
        List<File> files = new ArrayList<>();
        for (String n : read(nativeDir)) files.add(new File(nativeDir, n));
        files.add(new File(nativeDir, FILE));
        return files;
    }
}
