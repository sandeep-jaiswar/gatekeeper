package io.gatekeeper.maven;

import io.gatekeeper.codegen.BuildManifest;
import io.gatekeeper.codegen.GenConfig;
import io.gatekeeper.codegen.Generator;

import org.apache.maven.model.Resource;
import org.apache.maven.plugin.AbstractMojo;
import org.apache.maven.plugin.MojoExecutionException;
import org.apache.maven.plugin.MojoFailureException;
import org.apache.maven.plugins.annotations.LifecyclePhase;
import org.apache.maven.plugins.annotations.Mojo;
import org.apache.maven.plugins.annotations.Parameter;
import org.apache.maven.project.MavenProject;

import java.io.File;
import java.io.IOException;

/**
 * Generates the Java binding for one spec from its IR JSON: the typed API, the package-private JNI bridge
 * and a native-backed model under {@code javaPackage}, the JNI C file, and, when {@code traces} is set, the
 * conformance test plus the trace files as test resources.
 */
@Mojo(name = "generate", defaultPhase = LifecyclePhase.GENERATE_SOURCES, threadSafe = true)
public class GenerateMojo extends AbstractMojo {

    /**
     * The build directory of {@code gatekeeper build <spec> --java <config>}. When set, nothing is generated here: the
     * goal checks that directory's manifest and adds the sources it records. {@code spec} is then required.
     */
    @Parameter(property = "gatekeeper.manifestDirectory")
    private File manifestDirectory;

    /** The spec file; only read with {@code manifestDirectory}. */
    @Parameter(property = "gatekeeper.spec")
    private File spec;

    /** The spec IR JSON produced by {@code gatekeeper ir <spec> --out <file>}. Required without manifestDirectory. */
    @Parameter(property = "gatekeeper.ir")
    private File ir;

    /** Package for the generated API. */
    @Parameter(property = "gatekeeper.javaPackage", defaultValue = "io.gatekeeper.generated")
    private String javaPackage;

    /**
     * Interface name of the model the team implements, for example {@code CounterModel}; the generated prefix
     * is {@code Counter}. Defaults to the spec name in PascalCase.
     */
    @Parameter(property = "gatekeeper.model")
    private String model;

    /** JNI library base name. Defaults to the IR's cPrefix. */
    @Parameter(property = "gatekeeper.nativeLibrary")
    private String nativeLibrary;

    /** Where the Java sources are written; added to the compile source roots. */
    @Parameter(property = "gatekeeper.outputDirectory",
            defaultValue = "${project.build.directory}/generated-sources/gatekeeper")
    private File outputDirectory;

    /** Where the JNI C file is written. Build it with the native CMake project. */
    @Parameter(property = "gatekeeper.nativeOutputDirectory",
            defaultValue = "${project.build.directory}/generated-sources/native")
    private File nativeOutputDirectory;

    /** Directory of trace JSON Lines files (*.jsonl). When set, the conformance test is generated. */
    @Parameter(property = "gatekeeper.traces")
    private File traces;

    /** Where the generated test sources are written; added to the test compile source roots. */
    @Parameter(property = "gatekeeper.testOutputDirectory",
            defaultValue = "${project.build.directory}/generated-test-sources/gatekeeper")
    private File testOutputDirectory;

    /** Where the trace files are copied as test resources; added to the test resource roots. */
    @Parameter(property = "gatekeeper.testResourcesOutputDirectory",
            defaultValue = "${project.build.directory}/generated-test-resources/gatekeeper")
    private File testResourcesOutputDirectory;

    @Parameter(defaultValue = "${project}", readonly = true)
    private MavenProject project;

    @Override
    public void execute() throws MojoExecutionException, MojoFailureException {
        if (manifestDirectory != null) {
            useBuild();
            return;
        }
        if (ir == null) throw new MojoExecutionException("gatekeeper: ir is required");
        try {
            GenConfig cfg = new GenConfig(javaPackage, model, nativeLibrary,
                    traces == null ? null : traces.toPath(), outputDirectory.toPath());
            Generator.Result r = Generator.generate(ir.toPath(), cfg, new Generator.Outputs(
                    outputDirectory.toPath(), nativeOutputDirectory.toPath(),
                    testOutputDirectory.toPath(), testResourcesOutputDirectory.toPath()));
            project.addCompileSourceRoot(outputDirectory.getAbsolutePath());
            if (traces != null) {
                project.addTestCompileSourceRoot(testOutputDirectory.getAbsolutePath());
                Resource resource = new Resource();
                resource.setDirectory(testResourcesOutputDirectory.getAbsolutePath());
                project.addTestResource(resource);
            }
            getLog().info("gatekeeper: generated " + javaPackage + "." + r.name() + " and " + r.bridgeFqn());
        } catch (IOException | IllegalArgumentException | IllegalStateException e) {
            throw new MojoExecutionException("gatekeeper: cannot generate from " + ir + ": " + e.getMessage(), e);
        }
    }

    private void useBuild() throws MojoExecutionException, MojoFailureException {
        BuildManifest m = ManifestCheck.run(manifestDirectory, spec);
        project.addCompileSourceRoot(m.sources().toString());
        if (m.testSources() != null) project.addTestCompileSourceRoot(m.testSources().toString());
        if (m.testResources() != null) {
            Resource resource = new Resource();
            resource.setDirectory(m.testResources().toString());
            project.addTestResource(resource);
        }
    }
}
