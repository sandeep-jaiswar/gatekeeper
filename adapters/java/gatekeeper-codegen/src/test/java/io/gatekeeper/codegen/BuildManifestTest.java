package io.gatekeeper.codegen;

import org.junit.jupiter.api.Assumptions;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

class BuildManifestTest {
    @TempDir
    Path dir;

    @Test
    void currentBuildPassesAndEveryKindOfDriftIsReported() throws IOException {
        Path spec = Files.writeString(dir.resolve("spec.yaml"), "spec");
        Path src = Files.createDirectories(dir.resolve("out/src"));
        Path java = Files.writeString(src.resolve("A.java"), "class A {}");
        Files.writeString(dir.resolve("out/" + BuildManifest.FILE), "{\"manifest\":1,\"specSha256\":\"" + Drift.sha256(spec)
                + "\",\"artifacts\":{\"src/A.java\":\"" + Drift.sha256(java) + "\"},"
                + "\"java\":{\"sources\":\"src\",\"nativeDir\":\"native\"}}");

        BuildManifest current = BuildManifest.check(dir.resolve("out"), spec);
        assertEquals(java.getParent().toAbsolutePath(), current.sources());
        assertTrue(current.problems().isEmpty(), current.problems().toString());

        Files.writeString(spec, "edited");
        Files.writeString(java, "class A { int x; }");
        Files.writeString(src.resolve("B.java"), "class B {}");
        String all = String.join("\n", BuildManifest.check(dir.resolve("out"), spec).problems());
        assertTrue(all.contains("changed after it was built"), all);
        assertTrue(all.contains("was changed after the build"), all);
        assertTrue(all.contains("not in the build manifest"), all);
    }

    @Test
    void checksUnlistedFilesThroughALinkedSourceRoot() throws IOException {
        Path spec = Files.writeString(dir.resolve("spec.yaml"), "spec");
        Path src = Files.createDirectories(dir.resolve("generated"));
        Path java = Files.writeString(src.resolve("A.java"), "class A {}");
        Path out = Files.createDirectories(dir.resolve("out"));
        try {
            Files.createSymbolicLink(out.resolve("src"), src);
        } catch (IOException | UnsupportedOperationException e) {
            Assumptions.assumeTrue(false, "directory symlinks unavailable: " + e);
        }
        Files.writeString(out.resolve(BuildManifest.FILE), "{\"manifest\":1,\"specSha256\":\"" + Drift.sha256(spec)
                + "\",\"artifacts\":{\"src/A.java\":\"" + Drift.sha256(java) + "\"},"
                + "\"java\":{\"sources\":\"src\"}}");
        assertTrue(BuildManifest.check(out, spec).problems().isEmpty());
        Files.writeString(src.resolve("B.java"), "class B {}");
        assertTrue(BuildManifest.check(out, spec).problems().stream()
                .anyMatch(p -> p.contains("B.java") && p.contains("not in the build manifest")));
    }

    @Test
    void aMissingManifestIsReported() throws IOException {
        Path spec = Files.writeString(dir.resolve("spec.yaml"), "spec");
        assertTrue(BuildManifest.check(dir, spec).problems().get(0).contains("is missing"));
    }
}
