package io.gatekeeper.gradle;

import io.gatekeeper.codegen.BuildManifest;
import org.gradle.api.Plugin;
import org.gradle.api.Project;
import org.gradle.api.plugins.JavaPluginExtension;
import org.gradle.api.tasks.SourceSet;
import org.gradle.api.tasks.TaskProvider;
import org.gradle.api.tasks.compile.JavaCompile;
import org.gradle.language.jvm.tasks.ProcessResources;

import java.io.IOException;
import java.io.UncheckedIOException;
import java.util.List;
import java.util.concurrent.Callable;
import java.util.function.Function;

/**
 * Applies the Java plugin, adds {@code gatekeeperGenerate} (which runs before compilation), puts the generated
 * sources on the source sets, and bundles the natives from {@code gatekeeper.nativeDir} into the jar.
 */
public final class GatekeeperPlugin implements Plugin<Project> {
    static final String GENERATE_TASK = "gatekeeperGenerate";
    static final String VERIFY_TASK = "gatekeeperVerify";
    static final String CHECK_MANIFEST_TASK = "gatekeeperCheckManifest";
    static final String DIGESTS_TASK = "gatekeeperNativeDigests";
    @Override
    public void apply(Project project) {
        project.getPluginManager().apply("java");
        GatekeeperExtension ext = project.getExtensions().create("gatekeeper", GatekeeperExtension.class);

        TaskProvider<GenerateTask> generate = project.getTasks().register(GENERATE_TASK, GenerateTask.class, t -> {
            t.setGroup("gatekeeper");
            t.setDescription("Generates the Java binding and JNI glue from the spec IR.");
            t.getIr().set(ext.getIr());
            t.getJavaPackage().set(ext.getJavaPackage());
            t.getModel().set(ext.getModel());
            t.getNativeLibrary().set(ext.getNativeLibrary());
            t.getTraces().set(ext.getTraces());
            t.getJavaOutput().set(project.getLayout().getBuildDirectory().dir("generated/gatekeeper/main/java"));
            t.getNativeOutput().set(project.getLayout().getBuildDirectory().dir("generated/gatekeeper/native"));
            t.getTestOutput().set(project.getLayout().getBuildDirectory().dir("generated/gatekeeper/test/java"));
            t.getTestResourcesOutput().set(project.getLayout().getBuildDirectory().dir("generated/gatekeeper/test/resources"));
        });

        JavaPluginExtension javaExt = project.getExtensions().getByType(JavaPluginExtension.class);
        SourceSet main = javaExt.getSourceSets().getByName(SourceSet.MAIN_SOURCE_SET_NAME);
        SourceSet test = javaExt.getSourceSets().getByName(SourceSet.TEST_SOURCE_SET_NAME);
        // With manifestDir set, `gatekeeper build` has generated everything: check it instead of generating. The choice
        // is made lazily, because the build script configures the extension after the plugin is applied.
        TaskProvider<CheckManifestTask> checkManifest = project.getTasks().register(CHECK_MANIFEST_TASK,
                CheckManifestTask.class, t -> {
                    t.setGroup("gatekeeper");
                    t.setDescription("Fails when the output of `gatekeeper build` is out of date.");
                    t.getSpec().set(ext.getSpec());
                    t.getManifestDir().set(ext.getManifestDir());
                });
        ext.getNativeDir().convention(project.getLayout().dir(ext.getManifestDir().map(d -> {
            java.nio.file.Path dir = recorded(ext, BuildManifest::nativeDir);
            return dir == null ? null : dir.toFile();
        })));
        main.getJava().srcDir(sources(project, ext, BuildManifest::sources, generate.flatMap(GenerateTask::getJavaOutput)));
        test.getJava().srcDir(sources(project, ext, BuildManifest::testSources, generate.flatMap(GenerateTask::getTestOutput)));
        test.getResources().srcDir(sources(project, ext, BuildManifest::testResources,
                generate.flatMap(GenerateTask::getTestResourcesOutput)));
        Callable<Object> prepare = () -> ext.getManifestDir().isPresent() ? checkManifest : generate;
        for (String name : List.of("compileJava", "processResources", "processTestResources")) {
            project.getTasks().named(name, t -> t.dependsOn(prepare));
        }

        // The verify task reads the generated outputs, so it runs after generation. It needs compiled classes only
        // when a native directory is set, which is when the classpath becomes an input.
        TaskProvider<VerifyTask> verify = project.getTasks().register(VERIFY_TASK, VerifyTask.class, t -> {
            t.setGroup("gatekeeper");
            t.setDescription("Fails when the spec, IR, generated binding or native library have drifted apart.");
            t.getSpec().set(ext.getSpec());
            t.getIr().set(ext.getIr());
            t.getJavaPackage().set(ext.getJavaPackage());
            t.getModel().set(ext.getModel());
            t.getNativeLibrary().set(ext.getNativeLibrary());
            t.getTraces().set(ext.getTraces());
            t.getJavaOutput().set(generate.flatMap(GenerateTask::getJavaOutput));
            t.getNativeOutput().set(generate.flatMap(GenerateTask::getNativeOutput));
            t.getNativeDir().set(ext.getNativeDir());
            t.getRuntimeClasspath().from(project.provider(() -> ext.getNativeDir().isPresent()
                    ? main.getRuntimeClasspath()
                    : project.files()));
        });
        TaskProvider<VerifyManifestNativesTask> verifyManifestNatives = project.getTasks().register(
                "gatekeeperVerifyManifestNatives", VerifyManifestNativesTask.class, t -> {
                    t.setGroup("gatekeeper");
                    t.setDescription("Checks the ABI of the native bundle selected in manifest mode.");
                    t.dependsOn(checkManifest);
                    t.getSources().set(project.getLayout().dir(ext.getManifestDir().map(d -> {
                        var dir = recorded(ext, BuildManifest::sources);
                        return dir == null ? null : dir.toFile();
                    })));
                    t.getNativeDir().set(ext.getNativeDir());
                    t.getPlatform().set(ext.getPlatform());
                    t.getRuntimeClasspath().from(project.getTasks().named("compileJava", JavaCompile.class)
                            .flatMap(JavaCompile::getDestinationDirectory));
                    t.getRuntimeClasspath().from(project.getConfigurations().getByName(main.getRuntimeClasspathConfigurationName()));
                });
        Callable<Object> manifestChecks = () -> {
            var nativeDir = ext.getNativeDir().getOrNull();
            return nativeDir != null && !nativeDir.getAsFile().toPath().toAbsolutePath().normalize()
                    .equals(recorded(ext, BuildManifest::nativeDir))
                    ? verifyManifestNatives : checkManifest;
        };
        Callable<Object> checked = () -> ext.getManifestDir().isPresent() ? manifestChecks.call() : verify;
        project.getTasks().named("check", t -> t.dependsOn(checked));

        // The manifest records each native's SHA-256, so the loader need not hash the libraries at every start.
        TaskProvider<NativeDigestsTask> digests = project.getTasks().register(DIGESTS_TASK, NativeDigestsTask.class, t -> {
            t.setGroup("gatekeeper");
            t.setDescription("Writes SHA256SUMS for the bundled natives.");
            // The libraries the native build's manifest lists, not a name pattern: the build folder also holds import
            // libraries and .def files, and the runtime's file names change between Lean versions.
            t.getNatives().from(project.provider(() -> ext.getNativeDir().isPresent()
                    ? NativeManifest.read(ext.getNativeDir().get().getAsFile()).stream()
                            .map(n -> new java.io.File(ext.getNativeDir().get().getAsFile(), n)).toList()
                    : List.of()));
            t.getOutputDir().set(project.getLayout().getBuildDirectory().dir("gatekeeper/native-manifest"));
        });

        project.getTasks().named("processResources", ProcessResources.class, pr -> {
            pr.dependsOn((Callable<Object>) () -> ext.getManifestDir().isPresent() ? manifestChecks.call() : List.of());
            pr.from(project.provider(() -> ext.getNativeDir().isPresent()
                    ? NativeManifest.bundled(ext.getNativeDir().get().getAsFile())
                    : List.of()), spec -> spec.into(ext.getPlatform().map(p -> "META-INF/native/" + p)));
            pr.from(digests.flatMap(NativeDigestsTask::getOutputDir),
                    spec -> spec.into(ext.getPlatform().map(p -> "META-INF/native/" + p)));
        });
    }

    private static Callable<Object> sources(Project project, GatekeeperExtension ext,
            Function<BuildManifest, java.nio.file.Path> recorded, Object generated) {
        return () -> {
            if (!ext.getManifestDir().isPresent()) return generated;
            java.nio.file.Path dir = recorded(ext, recorded);
            return dir == null ? project.files() : dir.toFile();
        };
    }

    /** A directory the build manifest records, or null. Problems with the manifest are left to the check task. */
    private static java.nio.file.Path recorded(GatekeeperExtension ext, Function<BuildManifest, java.nio.file.Path> get) {
        if (!ext.getSpec().isPresent()) return null;
        try {
            return get.apply(BuildManifest.check(ext.getManifestDir().get().getAsFile().toPath(),
                    ext.getSpec().get().getAsFile().toPath()));
        } catch (IOException e) {
            throw new UncheckedIOException("gatekeeper: cannot read the build manifest", e);
        }
    }
}
