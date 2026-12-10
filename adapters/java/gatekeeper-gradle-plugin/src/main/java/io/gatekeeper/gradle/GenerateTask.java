package io.gatekeeper.gradle;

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
import java.nio.file.Path;

/** Generates the Java binding, the JNI glue and (when traces are set) the trace test from the spec IR. */
public abstract class GenerateTask extends DefaultTask {
    @InputFile
    @PathSensitive(PathSensitivity.RELATIVE)
    public abstract RegularFileProperty getIr();

    @Input
    public abstract Property<String> getJavaPackage();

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

    @TaskAction
    public void generate() {
        try {
            Path traces = getTraces().isPresent() ? getTraces().get().getAsFile().toPath() : null;
            Path test = traces == null ? null : getTestOutput().get().getAsFile().toPath();
            Generator.generate(
                    getIr().get().getAsFile().toPath(),
                    getJavaPackage().get(),
                    getJavaOutput().get().getAsFile().toPath(),
                    getNativeOutput().get().getAsFile().toPath(),
                    test,
                    traces);
        } catch (IOException e) {
            throw new org.gradle.api.GradleException("gatekeeper: cannot generate from " + getIr().get() + ": " + e.getMessage(), e);
        }
    }
}
