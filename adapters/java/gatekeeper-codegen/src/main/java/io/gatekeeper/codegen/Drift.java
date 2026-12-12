package io.gatekeeper.codegen;

import com.fasterxml.jackson.databind.ObjectMapper;

import java.io.File;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Comparator;
import java.util.HexFormat;
import java.util.List;
import java.util.stream.Collectors;
import java.util.stream.Stream;

/**
 * The checks behind the build's verify goal. They answer one question: do the spec, its IR, the generated binding
 * and the native library still describe the same rules? Each problem is a plain sentence that says what to rerun.
 */
public final class Drift {
    private static final ObjectMapper JSON = new ObjectMapper();

    private Drift() {}

    /**
     * The binding check's result: the problems found (empty when the binding is current) and the bridge class
     * name the native check runs.
     */
    public record Report(List<String> problems, String bridgeFqn) {}

    /**
     * Checks the spec digest recorded in the IR against the spec file, then regenerates the binding into a scratch
     * directory and compares it with the files on disk. Stale generated code is reported, never overwritten.
     */
    public static Report binding(Path ir, Path spec, GenConfig cfg, Path javaOut, Path nativeOut) throws IOException {
        List<String> problems = new ArrayList<>();
        String recorded = JSON.readTree(ir.toFile()).path("source").path("specSha256").asText("");
        String actual = sha256(spec);
        if (recorded.isEmpty()) {
            problems.add("the IR " + ir + " records no spec digest: regenerate it with gatekeeper ir " + spec + " --out " + ir);
        } else if (!recorded.equals(actual)) {
            problems.add("the spec " + spec + " changed after the IR " + ir + " was generated: regenerate the IR with"
                    + " gatekeeper ir " + spec + " --out " + ir);
        }

        Path scratch = Files.createTempDirectory("gatekeeper-verify");
        try {
            Generator.Result r = Generator.generate(ir, cfg, new Generator.Outputs(
                    scratch.resolve("java"), scratch.resolve("native"),
                    scratch.resolve("test-java"), scratch.resolve("test-resources")));
            compare(scratch.resolve("java"), javaOut, "generated Java", problems);
            compare(scratch.resolve("native"), nativeOut, "JNI glue", problems);
            return new Report(problems, r.bridgeFqn());
        } finally {
            deleteTree(scratch);
        }
    }

    /**
     * Loads the bridge exactly as the service does, in a child JVM whose java.library.path is {@code libDir}, and
     * returns null when the library loads with the IR's ABI version. Otherwise returns what the child printed.
     */
    public static String nativeLoad(Path launcher, List<Path> classpath, Path libDir, String bridgeFqn)
            throws IOException, InterruptedException {
        String cp = classpath.stream().map(Path::toString).collect(Collectors.joining(File.pathSeparator));
        ProcessBuilder pb = new ProcessBuilder(launcher.toString(), "-cp", cp,
                "-Djava.library.path=" + libDir.toAbsolutePath(), bridgeFqn).redirectErrorStream(true);
        // Windows resolves a DLL's own imports from PATH, so the Lean runtime in libDir must be on it.
        String path = System.getenv("PATH");
        pb.environment().put("PATH", libDir.toAbsolutePath() + File.pathSeparator + (path == null ? "" : path));
        Process p = pb.start();
        String out = new String(p.getInputStream().readAllBytes(), StandardCharsets.UTF_8);
        if (p.waitFor() == 0) return null;
        // JAVA_TOOL_OPTIONS and _JAVA_OPTIONS announce themselves on stderr; they are not part of the failure.
        String detail = out.lines().filter(l -> !l.startsWith("Picked up ")).collect(Collectors.joining("\n")).strip();
        return "the native library in " + libDir + " does not load or does not match the IR: " + detail;
    }

    /** The java launcher of the running JVM, which runs the bridge check. */
    public static Path javaExecutable() {
        boolean windows = System.getProperty("os.name", "").toLowerCase(java.util.Locale.ROOT).contains("win");
        return Path.of(System.getProperty("java.home"), "bin", windows ? "java.exe" : "java");
    }

    /** SHA-256 of a file's bytes as lowercase hex. */
    public static String sha256(Path file) throws IOException {
        try {
            return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(Files.readAllBytes(file)));
        } catch (NoSuchAlgorithmException e) {
            throw new IllegalStateException("SHA-256 is required by every Java runtime", e);
        }
    }

    private static void compare(Path expected, Path actual, String what, List<String> problems) throws IOException {
        try (Stream<Path> files = Files.walk(expected)) {
            for (Path p : files.filter(Files::isRegularFile).sorted().toList()) {
                Path rel = expected.relativize(p);
                Path got = actual.resolve(rel);
                if (!Files.isRegularFile(got)) {
                    problems.add(what + " file " + rel + " is missing: rerun generate");
                } else if (!Arrays.equals(Files.readAllBytes(p), Files.readAllBytes(got))) {
                    problems.add(what + " file " + rel + " is out of date with the IR: rerun generate");
                }
            }
        }
    }

    private static void deleteTree(Path root) throws IOException {
        try (Stream<Path> files = Files.walk(root)) {
            for (Path p : files.sorted(Comparator.reverseOrder()).toList()) Files.delete(p);
        }
    }
}
