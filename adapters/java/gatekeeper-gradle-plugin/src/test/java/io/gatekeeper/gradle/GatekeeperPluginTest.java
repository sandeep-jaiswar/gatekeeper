package io.gatekeeper.gradle;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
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
        writeProject("nativeDir.set(file(\"natives\"))\n    platform.set(\"win-x64\")");
        GradleRunner.create().withProjectDir(project.toFile())
                .withPluginClasspath().withArguments("processResources").build();
        Path out = project.resolve("build/resources/main/META-INF/native/win-x64");
        assertTrue(Files.exists(out.resolve("gk_counter_jni.dll")), "JNI library bundled");
        assertTrue(Files.exists(out.resolve("libleanshared.dll")), "runtime bundled");
    }

    @Test
    void platformDefaultsToTheRunningJvm() {
        assertEquals("win-x64", Platforms.of("Windows 11", "amd64"));
        assertEquals("osx-arm64", Platforms.of("Mac OS X", "aarch64"));
        assertEquals("linux-x64", Platforms.of("Linux", "amd64"));
    }
}
