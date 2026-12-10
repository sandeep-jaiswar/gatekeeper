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

        project.getTasks().named("processResources", ProcessResources.class, pr ->
                pr.from(project.provider(() -> ext.getNativeDir().isPresent()
                        ? List.of(ext.getNativeDir().get().getAsFile())
                        : List.of()), spec -> {
                    // Only the shared libraries: the build folder also holds import libraries and .def files.
                    spec.include("libgk_*_jni.so", "libgk_*_jni.dylib", "gk_*_jni.dll",
                            "libleanshared*.so", "libleanshared*.dylib", "libleanshared*.dll",
                            "libInit_shared.dylib", "libInit_shared.dll");
                    spec.into(ext.getPlatform().map(p -> "META-INF/native/" + p));
                }));
    }
}
