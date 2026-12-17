package io.gatekeeper.gradle;

import io.gatekeeper.codegen.BuildManifest;
import org.gradle.api.DefaultTask;
import org.gradle.api.GradleException;
import org.gradle.api.file.DirectoryProperty;
import org.gradle.api.file.RegularFileProperty;
import org.gradle.api.tasks.Internal;
import org.gradle.api.tasks.TaskAction;

import java.io.IOException;

/**
 * Fails the build when what {@code gatekeeper build} produced is out of date. It reads every recorded file and has no
 * outputs, so it runs on every build that needs it.
 */
public abstract class CheckManifestTask extends DefaultTask {
    @Internal
    public abstract RegularFileProperty getSpec();

    @Internal
    public abstract DirectoryProperty getManifestDir();

    @TaskAction
    public void check() {
        if (!getSpec().isPresent()) throw new GradleException("gatekeeper: spec is required with manifestDir");
        try {
            BuildManifest m = BuildManifest.check(getManifestDir().get().getAsFile().toPath(),
                    getSpec().get().getAsFile().toPath());
            if (!m.problems().isEmpty()) {
                throw new GradleException("gatekeeper: the build is stale:\n  - " + String.join("\n  - ", m.problems()));
            }
            getLogger().lifecycle("gatekeeper: the build manifest is current");
        } catch (IOException e) {
            throw new GradleException("gatekeeper: cannot check the build manifest: " + e.getMessage(), e);
        }
    }
}
