package io.gatekeeper.codegen;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.stream.Stream;

/**
 * Checks the {@code gatekeeper-manifest.json} that {@code gatekeeper build} writes, so that a Java build can use what
 * that command generated without generating it again. The spec and every recorded artifact must still have the recorded
 * digest, and the generated source directories must hold nothing else.
 *
 * <p>Changes to Gatekeeper itself or to the build options are not visible from here; {@code gatekeeper build --check}
 * reports those.
 */
public record BuildManifest(List<String> problems, Path sources, Path testSources, Path testResources, Path nativeDir) {
    public static final String FILE = "gatekeeper-manifest.json";

    /** Reads and checks the manifest in {@code buildDir}. The paths are null when the manifest does not give them. */
    public static BuildManifest check(Path buildDir, Path spec) throws IOException {
        Path dir = buildDir.toAbsolutePath().normalize();
        Path file = dir.resolve(FILE);
        if (!Files.isRegularFile(file)) {
            return failed(file + " is missing; run `gatekeeper build <spec.yaml> --out " + dir + " --java <gatekeeper.yaml>`");
        }
        JsonNode m = new ObjectMapper().readTree(file.toFile());
        if (m.path("manifest").asInt() != 1) return failed(file + " is not a version 1 build manifest");
        JsonNode java = m.path("java");
        if (!java.hasNonNull("sources")) return failed(file + " records no Java binding; build it with --java");

        List<String> problems = new ArrayList<>();
        if (!Drift.sha256(spec).equals(m.path("specSha256").asText())) {
            problems.add(spec + " changed after it was built; run `gatekeeper build` again");
        }
        Set<Path> listed = new HashSet<>();
        for (Map.Entry<String, JsonNode> e : m.path("artifacts").properties()) {
            Path p = dir.resolve(e.getKey()).normalize();
            listed.add(p);
            if (!Files.isRegularFile(p)) problems.add(p + " is missing");
            else if (!Drift.sha256(p).equals(e.getValue().asText())) problems.add(p + " was changed after the build");
        }
        Path sources = path(dir, java, "sources");
        Path testSources = path(dir, java, "testSources");
        Path testResources = path(dir, java, "testResources");
        for (Path root : new Path[] {sources, testSources, testResources}) {
            if (root == null || !Files.isDirectory(root)) continue;
            // Resolve the root link without following directory links inside the generated tree.
            Path target = root.toRealPath();
            try (Stream<Path> walk = Files.walk(target)) {
                walk.filter(Files::isRegularFile).map(p -> root.resolve(target.relativize(p)))
                        .filter(p -> !listed.contains(p.normalize()))
                        .forEach(p -> problems.add(p + " is not in the build manifest"));
            }
        }
        return new BuildManifest(problems, sources, testSources, testResources, path(dir, java, "nativeDir"));
    }

    private static Path path(Path dir, JsonNode java, String key) {
        return java.hasNonNull(key) ? dir.resolve(java.get(key).asText()).normalize() : null;
    }

    private static BuildManifest failed(String problem) {
        return new BuildManifest(List.of(problem), null, null, null, null);
    }
}
