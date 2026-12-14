package io.gatekeeper.gradle;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.MessageDigest;
import java.util.HexFormat;
import io.gatekeeper.codegen.GenConfig;
import io.gatekeeper.codegen.Generator;
import org.gradle.testkit.runner.GradleRunner;
import org.gradle.testkit.runner.TaskOutcome;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

/** Runs the plugin in throwaway Gradle projects with TestKit. The repository root comes from the build. */
class GatekeeperPluginTest {
    @TempDir
    Path project;

    private static Path repo() {
        return Path.of(System.getProperty("gatekeeper.repo")).toAbsolutePath();
    }

    private void writeProject(String extraConfig) throws IOException {
        Files.writeString(project.resolve("settings.gradle.kts"), "rootProject.name = \"sample\"\n");
        String ir = repo().resolve("examples/java-counter/gatekeeper/counter.ir.json").toString().replace('\\', '/');
        String traces = repo().resolve("examples/java-counter/traces").toString().replace('\\', '/');
        String spec = repo().resolve("spec/counter.yaml").toString().replace('\\', '/');
        Files.writeString(project.resolve("build.gradle.kts"), """
                plugins {
                    id("io.gatekeeper")
                }
                gatekeeper {
                    ir.set(file("%s"))
                    javaPackage.set("com.example.counter.gate")
                    spec.set(file("%s"))
                    traces.set(file("%s"))
                    %s
                }
                """.formatted(ir, spec, traces, extraConfig));
    }

    @Test
    void generateWritesTheBindingAndTheTraceTest() throws IOException {
        writeProject("");
        var result = GradleRunner.create().withProjectDir(project.toFile())
                .withPluginClasspath().withArguments("gatekeeperGenerate").build();
        assertEquals(TaskOutcome.SUCCESS, result.task(":gatekeeperGenerate").getOutcome());
        Path pkg = project.resolve("build/generated/gatekeeper/main/java/com/example/counter/gate");
        assertTrue(Files.exists(pkg.resolve("CounterState.java")), "state type generated");
        assertTrue(Files.exists(pkg.resolve("CounterBridge.java")), "bridge generated");
        assertTrue(Files.exists(project.resolve("build/generated/gatekeeper/native/gk_counter_jni.c")),
                "JNI glue generated");
        assertTrue(Files.exists(project.resolve(
                "build/generated/gatekeeper/test/java/com/example/counter/gate/CounterConformanceTest.java")),
                "conformance test generated");
        assertTrue(Files.exists(project.resolve(
                "build/generated/gatekeeper/test/resources/gatekeeper-traces/start-tick-done.jsonl")),
                "trace files copied as test resources");
    }

    @Test
    void verifyPassesForACurrentBinding() throws IOException {
        writeProject("");
        var result = GradleRunner.create().withProjectDir(project.toFile())
                .withPluginClasspath().withArguments("gatekeeperVerify").build();
        assertEquals(TaskOutcome.SUCCESS, result.task(":gatekeeperVerify").getOutcome());
        assertTrue(result.getOutput().contains("spec, IR, binding and native library agree"), result.getOutput());
    }

    @Test
    void verifyFailsWhenTheSpecChangedAfterTheIrWasGenerated() throws IOException {
        Files.writeString(project.resolve("drifted.yaml"),
                Files.readString(repo().resolve("spec/counter.yaml")) + "\n# edited after the IR\n");
        writeProject("spec.set(file(\"drifted.yaml\"))");
        var result = GradleRunner.create().withProjectDir(project.toFile())
                .withPluginClasspath().withArguments("gatekeeperVerify").buildAndFail();
        assertEquals(TaskOutcome.FAILED, result.task(":gatekeeperVerify").getOutcome());
        assertTrue(result.getOutput().contains("changed after the IR"), result.getOutput());
    }

    @Test
    void bundlesNativesUnderThePlatformDirectory() throws IOException {
        Path natives = project.resolve("natives");
        Files.createDirectories(natives);
        Files.writeString(natives.resolve("gk_counter_jni.dll"), "stub");
        Files.writeString(natives.resolve("libleanshared.dll"), "stub");
        Files.writeString(natives.resolve("gatekeeper-natives.txt"), "libleanshared.dll\ngk_counter_jni.dll\n");
        writeProject("nativeDir.set(file(\"natives\"))\n    platform.set(\"win-x64\")");
        GradleRunner.create().withProjectDir(project.toFile())
                .withPluginClasspath().withArguments("processResources").build();
        Path out = project.resolve("build/resources/main/META-INF/native/win-x64");
        assertTrue(Files.exists(out.resolve("gk_counter_jni.dll")), "JNI library bundled");
        assertTrue(Files.exists(out.resolve("libleanshared.dll")), "runtime bundled");
        assertTrue(Files.exists(out.resolve("gatekeeper-natives.txt")), "load order bundled");
    }

    @Test
    void bundlesOnlyWhatTheManifestListsAndFailsWhenTheyDisagree() throws IOException {
        Path natives = project.resolve("natives");
        Files.createDirectories(natives);
        Files.writeString(natives.resolve("libgk_counter_jni.so"), "jni");
        Files.writeString(natives.resolve("libleanshared.so"), "runtime");
        Files.writeString(natives.resolve("gatekeeper-natives.txt"), "libleanshared.so\nlibgk_counter_jni.so\nlibgone.so\n");
        writeProject("nativeDir.set(file(\"natives\"))\n        platform.set(\"linux-x64\")");
        var result = GradleRunner.create().withProjectDir(project.toFile())
                .withPluginClasspath().withArguments("processResources").buildAndFail();
        assertTrue(result.getOutput().contains("lists libgone.so"), result.getOutput());

        var missing = project.resolve("natives/gatekeeper-natives.txt");
        Files.delete(missing);
        var noManifest = GradleRunner.create().withProjectDir(project.toFile())
                .withPluginClasspath().withArguments("processResources").buildAndFail();
        assertTrue(noManifest.getOutput().contains("gatekeeper-natives.txt is missing"), noManifest.getOutput());
    }

    @Test
    void manifestDirCompilesTheRecordedSourcesAndFailsWhenTheyAreStale() throws Exception {
        Files.writeString(project.resolve("spec.yaml"), "spec");
        Path src = Files.createDirectories(project.resolve("gk/src"));
        Files.writeString(src.resolve("Built.java"), "public class Built {}");
        Files.writeString(project.resolve("gk/gatekeeper-manifest.json"), "{\"manifest\":1,\"specSha256\":\""
                + sha256Of("spec") + "\",\"artifacts\":{\"src/Built.java\":\"" + sha256Of("public class Built {}")
                + "\"},\"java\":{\"sources\":\"src\",\"nativeDir\":\"native\"}}");
        Files.createDirectories(project.resolve("gk/native"));
        Files.writeString(project.resolve("gk/native/gatekeeper-natives.txt"), "libgk_counter_jni.so\n");
        Files.writeString(project.resolve("gk/native/libgk_counter_jni.so"), "jni");
        writeProject("manifestDir.set(file(\"gk\"))\n    spec.set(file(\"spec.yaml\"))\n    platform.set(\"linux-x64\")");

        var built = GradleRunner.create().withProjectDir(project.toFile())
                .withPluginClasspath().withArguments("build").build();
        assertEquals(TaskOutcome.SUCCESS, built.task(":gatekeeperCheckManifest").getOutcome());
        assertEquals(null, built.task(":gatekeeperGenerate"), "nothing is generated");
        assertTrue(Files.exists(project.resolve("build/classes/java/main/Built.class")), "recorded sources compiled");
        assertTrue(Files.exists(project.resolve("build/resources/main/META-INF/native/linux-x64/libgk_counter_jni.so")),
                "recorded natives bundled");

        Files.writeString(project.resolve("spec.yaml"), "edited");
        var stale = GradleRunner.create().withProjectDir(project.toFile())
                .withPluginClasspath().withArguments("build").buildAndFail();
        assertTrue(stale.getOutput().contains("changed after it was built"), stale.getOutput());
    }

    @Test
    void rejectsIncompatibleOverrideBeforeCreatingTheJar() throws Exception {
        Path out = Files.createDirectories(project.resolve("gk"));
        Path src = out.resolve("src");
        Path spec = repo().resolve("spec/counter.yaml");
        Generator.generate(repo().resolve("examples/java-counter/gatekeeper/counter.ir.json"),
                new GenConfig("com.example.counter.gate", null, null, null, src),
                new Generator.Outputs(src, out.resolve("glue"), null, null));
        var artifacts = new java.util.StringJoiner(",");
        try (var files = Files.walk(src)) {
            for (Path file : files.filter(Files::isRegularFile).toList()) {
                artifacts.add("\"" + out.relativize(file).toString().replace('\\', '/') + "\":\""
                        + sha256Of(Files.readString(file)) + "\"");
            }
        }
        Files.writeString(out.resolve("gatekeeper-manifest.json"), "{\"manifest\":1,\"specSha256\":\""
                + sha256Of(Files.readString(spec)) + "\",\"artifacts\":{" + artifacts
                + "},\"java\":{\"sources\":\"src\",\"nativeDir\":\"native\"}}");
        Path override = Files.createDirectories(project.resolve("override"));
        String library = System.mapLibraryName("gk_counter_jni");
        Files.writeString(override.resolve(library), "incompatible");
        Files.writeString(override.resolve("gatekeeper-natives.txt"), library + "\n");
        writeProject("manifestDir.set(file(\"gk\"))\n    nativeDir.set(file(\"override\"))");

        var result = GradleRunner.create().withProjectDir(project.toFile())
                .withPluginClasspath().withArguments("jar").buildAndFail();
        assertEquals(TaskOutcome.SUCCESS, result.task(":gatekeeperCheckManifest").getOutcome());
        assertEquals(TaskOutcome.FAILED, result.task(":gatekeeperVerifyManifestNatives").getOutcome());
        assertTrue(result.getOutput().contains("cannot bundle " + override), result.getOutput());
        assertTrue(Files.notExists(project.resolve("build/libs/sample.jar")), "no jar was created");
    }

    @Test
    void platformDefaultsToTheRunningJvm() {
        assertEquals("win-x64", Platforms.of("Windows 11", "amd64"));
        assertEquals("osx-arm64", Platforms.of("Mac OS X", "aarch64"));
        assertEquals("linux-x64", Platforms.of("Linux", "amd64"));
    }

    private static String sha256Of(String text) throws Exception {
        return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(text.getBytes(StandardCharsets.UTF_8)));
    }

    @Test
    void processResourcesBundlesTheDigestsOfTheNatives() throws Exception {
        Path natives = project.resolve("natives");
        Files.createDirectories(natives);
        Files.writeString(natives.resolve("libgk_counter_jni.so"), "jni bytes");
        Files.writeString(natives.resolve("libleanshared.so"), "runtime bytes");
        Files.writeString(natives.resolve("libgk_counter_jni.lib"), "import library, not bundled");
        Files.writeString(natives.resolve("gatekeeper-natives.txt"), "libleanshared.so\nlibgk_counter_jni.so\n");
        writeProject("nativeDir.set(file(\"natives\"))\n        platform.set(\"linux-x64\")");
        var result = GradleRunner.create().withProjectDir(project.toFile())
                .withPluginClasspath().withArguments("processResources").build();
        assertEquals(TaskOutcome.SUCCESS, result.task(":processResources").getOutcome());
        Path bundled = project.resolve("build/resources/main/META-INF/native/linux-x64");
        String manifest = Files.readString(bundled.resolve("SHA256SUMS"), StandardCharsets.UTF_8);
        assertEquals(sha256Of("jni bytes") + "  libgk_counter_jni.so\n"
                + sha256Of("runtime bytes") + "  libleanshared.so\n", manifest,
                "one line per bundled native, in sha256sum format, and nothing for files that are not bundled");
        assertTrue(Files.exists(bundled.resolve("libgk_counter_jni.so")), "the native itself is bundled");
    }
}
