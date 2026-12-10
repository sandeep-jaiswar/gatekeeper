package io.gatekeeper.maven;

import org.apache.maven.plugin.AbstractMojo;
import org.apache.maven.plugin.MojoExecutionException;
import org.apache.maven.plugin.MojoFailureException;
import org.apache.maven.plugins.annotations.LifecyclePhase;
import org.apache.maven.plugins.annotations.Mojo;
import org.apache.maven.plugins.annotations.Parameter;
import org.apache.maven.project.MavenProject;

import java.io.File;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;

/**
 * Generates the Java 21 binding for one spec from its IR (see {@code gatekeeper ir}):
 * the typed API under {@code javaPackage}, the JNI bridge class, the JNI C file, and,
 * when {@code traces} is set, a JUnit trace test.
 */
@Mojo(name = "generate", defaultPhase = LifecyclePhase.GENERATE_SOURCES, threadSafe = true)
public class GenerateMojo extends AbstractMojo {

    /** The spec IR JSON produced by {@code gatekeeper ir <spec> --out <file>}. */
    @Parameter(property = "gatekeeper.ir", required = true)
    private File ir;

    /** Package for the generated API. */
    @Parameter(property = "gatekeeper.javaPackage", defaultValue = "io.gatekeeper.generated")
    private String javaPackage;

    /** Where the Java sources are written; added to the compile source roots. */
    @Parameter(property = "gatekeeper.outputDirectory",
            defaultValue = "${project.build.directory}/generated-sources/gatekeeper")
    private File outputDirectory;

    /** Where the JNI C file is written. Build it with the native CMake project. */
    @Parameter(property = "gatekeeper.nativeOutputDirectory",
            defaultValue = "${project.build.directory}/generated-sources/gatekeeper-native")
    private File nativeOutputDirectory;

    /** Directory of trace JSON files. When set, a JUnit trace test is generated. */
    @Parameter(property = "gatekeeper.traces")
    private File traces;

    /** Where the generated test sources are written; added to the test compile source roots. */
    @Parameter(property = "gatekeeper.testOutputDirectory",
            defaultValue = "${project.build.directory}/generated-test-sources/gatekeeper")
    private File testOutputDirectory;

    @Parameter(defaultValue = "${project}", readonly = true)
    private MavenProject project;

    @Override
    public void execute() throws MojoExecutionException, MojoFailureException {
        try {
            Ir spec = Ir.read(ir);
            JavaSources java = new JavaSources(spec, javaPackage);

            java.writeMain(outputDirectory.toPath());
            Files.createDirectories(nativeOutputDirectory.toPath());
            Path cFile = nativeOutputDirectory.toPath().resolve(spec.cPrefix() + "_jni.c");
            Files.writeString(cFile, new JniSource(spec).generate());
            project.addCompileSourceRoot(outputDirectory.getAbsolutePath());

            if (traces != null) {
                java.writeTest(testOutputDirectory.toPath(), traces.toPath().toAbsolutePath());
                project.addTestCompileSourceRoot(testOutputDirectory.getAbsolutePath());
            }
            getLog().info("gatekeeper: generated " + javaPackage + "." + java.prefix() + " and " + java.bridgeFqn());
        } catch (IOException e) {
            throw new MojoExecutionException("gatekeeper: cannot generate from " + ir + ": " + e.getMessage(), e);
        }
    }
}
