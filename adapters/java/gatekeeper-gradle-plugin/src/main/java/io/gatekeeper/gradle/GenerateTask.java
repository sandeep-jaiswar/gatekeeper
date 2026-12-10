package io.gatekeeper.gradle;

import io.gatekeeper.codegen.GenConfig;
import io.gatekeeper.codegen.Generator;
import org.gradle.api.DefaultTask;
import org.gradle.api.file.DirectoryProperty;
import org.gradle.api.file.RegularFileProperty;
import org.gradle.api.provider.Property;
import org.gradle.api.tasks.Input;
import org.gradle.api.tasks.InputDirectory;
import org.gradle.api.tasks.InputFile;
import org.gradle.api.tasks.Optional;
import org.gradle.api.tasks.OutputDirectory;
import org.gradle.api.tasks.PathSensitive;
import org.gradle.api.tasks.PathSensitivity;
import org.gradle.api.tasks.TaskAction;

import java.io.IOException;

/** Generates the Java binding, the JNI glue and (when traces are set) the conformance test from the spec IR. */
public abstract class GenerateTask extends DefaultTask {
    @InputFile
    @PathSensitive(PathSensitivity.RELATIVE)
    public abstract RegularFileProperty getIr();

    @Input
    public abstract Property<String> getJavaPackage();

    @Input
    @Optional
    public abstract Property<String> getModel();

    @Input
    @Optional
    public abstract Property<String> getNativeLibrary();

    @InputDirectory
    @Optional
    @PathSensitive(PathSensitivity.RELATIVE)
    public abstract DirectoryProperty getTraces();

    @OutputDirectory
    public abstract DirectoryProperty getJavaOutput();

    @OutputDirectory
    public abstract DirectoryProperty getNativeOutput();

    @OutputDirectory
    @Optional
    public abstract DirectoryProperty getTestOutput();

    @OutputDirectory
    @Optional
    public abstract DirectoryProperty getTestResourcesOutput();

    @TaskAction
    public void generate() {
        boolean withTraces = getTraces().isPresent();
        try {
            GenConfig cfg = new GenConfig(
                    getJavaPackage().get(),
                    getModel().getOrNull(),
                    getNativeLibrary().getOrNull(),
                    withTraces ? getTraces().get().getAsFile().toPath() : null,
                    getJavaOutput().get().getAsFile().toPath());
            Generator.generate(
                    getIr().get().getAsFile().toPath(),
                    cfg,
                    new Generator.Outputs(
                            getJavaOutput().get().getAsFile().toPath(),
                            getNativeOutput().get().getAsFile().toPath(),
                            withTraces ? getTestOutput().get().getAsFile().toPath() : null,
                            withTraces ? getTestResourcesOutput().get().getAsFile().toPath() : null));
        } catch (IOException | IllegalArgumentException | IllegalStateException e) {
            throw new org.gradle.api.GradleException("gatekeeper: cannot generate from " + getIr().get() + ": " + e.getMessage(), e);
        }
    }
}
