package io.gatekeeper.gradle;

import org.gradle.api.Plugin;
import org.gradle.api.Project;
import org.gradle.api.plugins.JavaPluginExtension;
import org.gradle.api.tasks.SourceSet;
import org.gradle.api.tasks.TaskProvider;
import org.gradle.language.jvm.tasks.ProcessResources;

import java.util.List;

/**
 * Applies the Java plugin, adds {@code gatekeeperGenerate} (which runs before compilation), puts the generated
 * sources on the source sets, and bundles the natives from {@code gatekeeper.nativeDir} into the jar.
 */
public final class GatekeeperPlugin implements Plugin<Project> {
    static final String GENERATE_TASK = "gatekeeperGenerate";
    static final String VERIFY_TASK = "gatekeeperVerify";
    static final String DIGESTS_TASK = "gatekeeperNativeDigests";
    /** Only the shared libraries: the build folder also holds import libraries and .def files. */
    static final String[] NATIVE_PATTERNS = {"libgk_*_jni.so", "libgk_*_jni.dylib", "gk_*_jni.dll",
            "libleanshared*.so", "libleanshared*.dylib", "libleanshared*.dll",
            "libInit_shared.dylib", "libInit_shared.dll"};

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
        main.getJava().srcDir(generate.flatMap(GenerateTask::getJavaOutput));
        test.getJava().srcDir(generate.flatMap(GenerateTask::getTestOutput));
        test.getResources().srcDir(generate.flatMap(GenerateTask::getTestResourcesOutput));
        project.getTasks().named("compileJava", t -> t.dependsOn(generate));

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
        project.getTasks().named("check", t -> t.dependsOn(verify));

        // The manifest records each native's SHA-256, so the loader need not hash the libraries at every start.
        TaskProvider<NativeDigestsTask> digests = project.getTasks().register(DIGESTS_TASK, NativeDigestsTask.class, t -> {
            t.setGroup("gatekeeper");
            t.setDescription("Writes SHA256SUMS for the bundled natives.");
            t.getNatives().from(project.provider(() -> ext.getNativeDir().isPresent()
                    ? project.fileTree(ext.getNativeDir().get().getAsFile(), tree -> tree.include(NATIVE_PATTERNS))
                    : project.files()));
            t.getOutputDir().set(project.getLayout().getBuildDirectory().dir("gatekeeper/native-manifest"));
        });

        project.getTasks().named("processResources", ProcessResources.class, pr -> {
            pr.from(project.provider(() -> ext.getNativeDir().isPresent()
                    ? List.of(ext.getNativeDir().get().getAsFile())
                    : List.of()), spec -> {
                spec.include(NATIVE_PATTERNS);
                spec.into(ext.getPlatform().map(p -> "META-INF/native/" + p));
            });
            pr.from(digests.flatMap(NativeDigestsTask::getOutputDir),
                    spec -> spec.into(ext.getPlatform().map(p -> "META-INF/native/" + p)));
        });
    }
}
