package io.gatekeeper.gradle;

import io.gatekeeper.codegen.Drift;
import org.gradle.api.DefaultTask;
import org.gradle.api.GradleException;
import org.gradle.api.file.ConfigurableFileCollection;
import org.gradle.api.file.DirectoryProperty;
import org.gradle.api.file.FileSystemOperations;
import org.gradle.api.provider.Property;
import org.gradle.api.tasks.Classpath;
import org.gradle.api.tasks.Internal;
import org.gradle.api.tasks.TaskAction;

import javax.inject.Inject;
import java.io.File;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import java.util.stream.Stream;

/** Loads the same files that processResources will bundle, using the bridge compiled from the manifest. */
public abstract class VerifyManifestNativesTask extends DefaultTask {
    @Internal
    public abstract DirectoryProperty getSources();

    @Internal
    public abstract DirectoryProperty getNativeDir();

    @Internal
    public abstract Property<String> getPlatform();

    @Classpath
    public abstract ConfigurableFileCollection getRuntimeClasspath();

    @Inject
    protected abstract FileSystemOperations getFileSystem();

    @TaskAction
    public void verify() {
        File nativeDir = getNativeDir().get().getAsFile();
        String platform = getPlatform().get();
        if (!platform.equals(Platforms.current())) {
            throw new GradleException("gatekeeper: cannot check nativeDir " + nativeDir + " for " + platform
                    + " on " + Platforms.current());
        }
        try {
            Path sources = getSources().get().getAsFile().toPath().toRealPath();
            List<Path> bridges;
            try (Stream<Path> files = Files.walk(sources)) {
                bridges = files.filter(p -> p.getFileName().toString().endsWith("Bridge.java"))
                        .filter(Files::isRegularFile).toList();
            }
            if (bridges.size() != 1) {
                throw new GradleException("gatekeeper: expected one generated bridge in " + sources + " to check " + nativeDir);
            }
            String bridge = sources.relativize(bridges.getFirst()).toString()
                    .replace(File.separatorChar, '.').replaceFirst("\\.java$", "");

            // Use a fresh classpath resource tree so the bridge loads the selected bundle, including its load order.
            Path bundle = getTemporaryDir().toPath().resolve("bundle");
            getFileSystem().sync(s -> {
                s.from(NativeManifest.bundled(nativeDir));
                s.into(bundle.resolve("META-INF/native").resolve(platform));
            });
            List<Path> classpath = new ArrayList<>();
            classpath.add(bundle);
            for (File file : getRuntimeClasspath().getFiles()) classpath.add(file.toPath());
            String error = Drift.nativeLoad(Drift.javaExecutable(), classpath, bundle, bridge);
            if (error != null) throw new GradleException("gatekeeper: cannot bundle " + nativeDir + ": " + error);
        } catch (IOException e) {
            throw new GradleException("gatekeeper: cannot check nativeDir " + nativeDir, e);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new GradleException("gatekeeper: interrupted while checking nativeDir " + nativeDir, e);
        }
    }
}
