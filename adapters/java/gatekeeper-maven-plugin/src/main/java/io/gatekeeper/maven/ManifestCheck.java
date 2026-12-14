package io.gatekeeper.maven;

import io.gatekeeper.codegen.BuildManifest;

import org.apache.maven.plugin.MojoExecutionException;
import org.apache.maven.plugin.MojoFailureException;

import java.io.File;
import java.io.IOException;

/** Checks the manifest of a {@code gatekeeper build} directory for the goals that use one. */
final class ManifestCheck {
    private ManifestCheck() {}

    static BuildManifest run(File manifestDirectory, File spec) throws MojoExecutionException, MojoFailureException {
        if (spec == null) throw new MojoExecutionException("gatekeeper: spec is required with manifestDirectory");
        try {
            BuildManifest m = BuildManifest.check(manifestDirectory.toPath(), spec.toPath());
            if (!m.problems().isEmpty()) {
                throw new MojoFailureException("gatekeeper: the build is stale:\n  - " + String.join("\n  - ", m.problems()));
            }
            return m;
        } catch (IOException e) {
            throw new MojoExecutionException("gatekeeper: cannot check the build manifest: " + e.getMessage(), e);
        }
    }
}
