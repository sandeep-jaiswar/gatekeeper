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
        String ir = repo().resolve("spec/order-lifecycle.ir.json").toString().replace('\\', '/');
        String traces = repo().resolve("spec/traces").toString().replace('\\', '/');
        Files.writeString(project.resolve("build.gradle.kts"), """
                plugins {
                    id("io.gatekeeper")
                }
                gatekeeper {
                    ir.set(file("%s"))
                    javaPackage.set("io.gatekeeper.example.orders")
                    traces.set(file("%s"))
                    %s
                }
                """.formatted(ir, traces, extraConfig));
    }

    @Test
    void generateWritesTheBindingAndTheTraceTest() throws IOException {
        writeProject("");
        var result = GradleRunner.create().withProjectDir(project.toFile())
                .withPluginClasspath().withArguments("gatekeeperGenerate").build();
        assertEquals(TaskOutcome.SUCCESS, result.task(":gatekeeperGenerate").getOutcome());
        Path pkg = project.resolve("build/generated/gatekeeper/main/java/io/gatekeeper/example/orders");
        assertTrue(Files.exists(pkg.resolve("OrderLifecycle.java")), "facade generated");
        assertTrue(Files.exists(project.resolve("build/generated/gatekeeper/native/gk_order_lifecycle_jni.c")),
                "JNI glue generated");
        assertTrue(Files.exists(project.resolve(
                "build/generated/gatekeeper/test/java/io/gatekeeper/example/orders/OrderLifecycleTraceTest.java")),
                "trace test generated");
    }

    @Test
    void bundlesNativesUnderThePlatformDirectory() throws IOException {
        Path natives = project.resolve("natives");
        Files.createDirectories(natives);
        Files.writeString(natives.resolve("gk_order_lifecycle_jni.dll"), "stub");
        Files.writeString(natives.resolve("libleanshared.dll"), "stub");
        writeProject("nativeDir.set(file(\"natives\"))\n    platform.set(\"win-x64\")");
        GradleRunner.create().withProjectDir(project.toFile())
                .withPluginClasspath().withArguments("processResources").build();
        Path out = project.resolve("build/resources/main/META-INF/native/win-x64");
        assertTrue(Files.exists(out.resolve("gk_order_lifecycle_jni.dll")), "JNI library bundled");
        assertTrue(Files.exists(out.resolve("libleanshared.dll")), "runtime bundled");
    }

    @Test
    void platformDefaultsToTheRunningJvm() {
        assertEquals("win-x64", Platforms.of("Windows 11", "amd64"));
        assertEquals("osx-arm64", Platforms.of("Mac OS X", "aarch64"));
        assertEquals("linux-x64", Platforms.of("Linux", "amd64"));
    }
}
