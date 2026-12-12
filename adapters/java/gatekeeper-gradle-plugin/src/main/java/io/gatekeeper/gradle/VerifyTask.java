package io.gatekeeper.gradle;

import io.gatekeeper.codegen.Drift;
import io.gatekeeper.codegen.GenConfig;
import org.gradle.api.DefaultTask;
import org.gradle.api.GradleException;
import org.gradle.api.file.ConfigurableFileCollection;
import org.gradle.api.file.DirectoryProperty;
import org.gradle.api.file.RegularFileProperty;
import org.gradle.api.provider.Property;
import org.gradle.api.tasks.Classpath;
import org.gradle.api.tasks.Input;
import org.gradle.api.tasks.InputDirectory;
import org.gradle.api.tasks.InputFile;
import org.gradle.api.tasks.Optional;
import org.gradle.api.tasks.PathSensitive;
import org.gradle.api.tasks.PathSensitivity;
import org.gradle.api.tasks.TaskAction;

import java.io.IOException;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;

/**
 * Fails the build when the spec, its IR, the generated binding or the native library have drifted apart. Has no
 * outputs, so it runs whenever it is requested; the generated sources it reads are the generate task's outputs.
 */
public abstract class VerifyTask extends DefaultTask {
    @InputFile
    @PathSensitive(PathSensitivity.RELATIVE)
    public abstract RegularFileProperty getSpec();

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

    @InputDirectory
    @PathSensitive(PathSensitivity.RELATIVE)
    public abstract DirectoryProperty getJavaOutput();

    @InputDirectory
    @PathSensitive(PathSensitivity.RELATIVE)
    public abstract DirectoryProperty getNativeOutput();

    /** The natives for this platform; when set, the bridge is loaded from here and its ABI checked. */
    @InputDirectory
    @Optional
    @PathSensitive(PathSensitivity.RELATIVE)
    public abstract DirectoryProperty getNativeDir();

    /** Compiled classes and dependencies, needed to run the bridge check. Empty unless a native directory is set. */
    @Classpath
    public abstract ConfigurableFileCollection getRuntimeClasspath();

    @TaskAction
    public void verify() {
        try {
            GenConfig cfg = new GenConfig(getJavaPackage().get(), getModel().getOrNull(), getNativeLibrary().getOrNull(),
                    getTraces().isPresent() ? getTraces().get().getAsFile().toPath() : null,
                    getJavaOutput().get().getAsFile().toPath());
            Drift.Report report = Drift.binding(getIr().get().getAsFile().toPath(), getSpec().get().getAsFile().toPath(),
                    cfg, getJavaOutput().get().getAsFile().toPath(), getNativeOutput().get().getAsFile().toPath());
            List<String> problems = new ArrayList<>(report.problems());
            if (getNativeDir().isPresent()) {
                List<Path> classpath = new ArrayList<>();
                for (java.io.File f : getRuntimeClasspath().getFiles()) classpath.add(f.toPath());
                String error = Drift.nativeLoad(Drift.javaExecutable(), classpath,
                        getNativeDir().get().getAsFile().toPath(), report.bridgeFqn());
                if (error != null) problems.add(error);
            } else {
                getLogger().warn("gatekeeper: nativeDir is not set, so the native library's ABI was not checked");
            }
            if (!problems.isEmpty()) {
                throw new GradleException("gatekeeper: " + problems.size() + " drift problem(s):\n  - "
                        + String.join("\n  - ", problems));
            }
            getLogger().lifecycle("gatekeeper: spec, IR, binding and native library agree");
        } catch (IOException e) {
            throw new GradleException("gatekeeper: cannot verify " + getIr().get() + ": " + e.getMessage(), e);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new GradleException("gatekeeper: interrupted while checking the native library", e);
        }
    }
}
