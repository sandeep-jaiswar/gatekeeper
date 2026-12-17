package io.gatekeeper.maven;

import io.gatekeeper.codegen.Drift;
import io.gatekeeper.codegen.GenConfig;

import org.apache.maven.plugin.AbstractMojo;
import org.apache.maven.plugin.MojoExecutionException;
import org.apache.maven.plugin.MojoFailureException;
import org.apache.maven.plugins.annotations.LifecyclePhase;
import org.apache.maven.plugins.annotations.Mojo;
import org.apache.maven.plugins.annotations.Parameter;
import org.apache.maven.plugins.annotations.ResolutionScope;
import org.apache.maven.project.MavenProject;

import java.io.File;
import java.io.IOException;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;

/**
 * Fails the build when the spec, its IR, the generated binding or the native library have drifted apart: the spec
 * changed after the IR was generated, the generated sources are not what the IR produces, or the native library
 * does not load with the IR's ABI version. Runs in the verify phase, after the classes are compiled.
 */
@Mojo(name = "verify", defaultPhase = LifecyclePhase.VERIFY, threadSafe = true,
        requiresDependencyResolution = ResolutionScope.RUNTIME)
public class VerifyMojo extends AbstractMojo {

    /** As for the generate goal. When set, only the build manifest is checked. */
    @Parameter(property = "gatekeeper.manifestDirectory")
    private File manifestDirectory;

    /** The spec file the IR was generated from. Its digest is compared with the one the IR records. */
    @Parameter(property = "gatekeeper.spec", required = true)
    private File spec;

    /** The spec IR JSON produced by {@code gatekeeper ir <spec> --out <file>}. Required without manifestDirectory. */
    @Parameter(property = "gatekeeper.ir")
    private File ir;

    /** Package for the generated API; must match the generate goal. */
    @Parameter(property = "gatekeeper.javaPackage", defaultValue = "io.gatekeeper.generated")
    private String javaPackage;

    /** Model interface name; must match the generate goal. */
    @Parameter(property = "gatekeeper.model")
    private String model;

    /** JNI library base name; must match the generate goal. */
    @Parameter(property = "gatekeeper.nativeLibrary")
    private String nativeLibrary;

    /**
     * Directory holding the natives built for this platform (the JNI library and the Lean runtime, see
     * native/build-jni.sh). When set, the bridge is loaded from it in a child JVM and the ABI version is compared
     * with the IR. When unset, that check is skipped with a warning.
     */
    @Parameter(property = "gatekeeper.nativeLibraryDirectory")
    private File nativeLibraryDirectory;

    /** Directory of trace files; must match the generate goal, so the regenerated binding is the same. */
    @Parameter(property = "gatekeeper.traces")
    private File traces;

    /** Where the generate goal wrote the Java sources. */
    @Parameter(property = "gatekeeper.outputDirectory",
            defaultValue = "${project.build.directory}/generated-sources/gatekeeper")
    private File outputDirectory;

    /** Where the generate goal wrote the JNI C file. */
    @Parameter(property = "gatekeeper.nativeOutputDirectory",
            defaultValue = "${project.build.directory}/generated-sources/native")
    private File nativeOutputDirectory;

    @Parameter(defaultValue = "${project}", readonly = true)
    private MavenProject project;

    @Override
    public void execute() throws MojoExecutionException, MojoFailureException {
        if (manifestDirectory != null) {
            ManifestCheck.run(manifestDirectory, spec);
            getLog().info("gatekeeper: the build manifest is current");
            return;
        }
        if (ir == null) throw new MojoExecutionException("gatekeeper: ir is required");
        try {
            GenConfig cfg = new GenConfig(javaPackage, model, nativeLibrary,
                    traces == null ? null : traces.toPath(), outputDirectory.toPath());
            Drift.Report report = Drift.binding(ir.toPath(), spec.toPath(), cfg,
                    outputDirectory.toPath(), nativeOutputDirectory.toPath());
            List<String> problems = new ArrayList<>(report.problems());
            if (nativeLibraryDirectory == null) {
                getLog().warn("gatekeeper: nativeLibraryDirectory is not set, so the native library's ABI was not checked");
            } else {
                List<Path> classpath = new ArrayList<>();
                for (String entry : project.getRuntimeClasspathElements()) classpath.add(Path.of(entry));
                String error = Drift.nativeLoad(Drift.javaExecutable(), classpath,
                        nativeLibraryDirectory.toPath(), report.bridgeFqn());
                if (error != null) problems.add(error);
            }
            if (!problems.isEmpty()) {
                throw new MojoFailureException("gatekeeper: " + problems.size() + " drift problem(s):\n  - "
                        + String.join("\n  - ", problems));
            }
            getLog().info("gatekeeper: spec, IR, binding and native library agree");
        } catch (org.apache.maven.artifact.DependencyResolutionRequiredException e) {
            throw new MojoExecutionException("gatekeeper: cannot read the runtime classpath: " + e.getMessage(), e);
        } catch (IOException | InterruptedException | IllegalArgumentException | IllegalStateException e) {
            if (e instanceof InterruptedException) Thread.currentThread().interrupt();
            throw new MojoExecutionException("gatekeeper: cannot verify " + ir + ": " + e.getMessage(), e);
        }
    }
}
