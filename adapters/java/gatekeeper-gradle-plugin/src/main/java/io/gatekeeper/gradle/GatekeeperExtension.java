package io.gatekeeper.gradle;

import org.gradle.api.file.DirectoryProperty;
import org.gradle.api.file.RegularFileProperty;
import org.gradle.api.model.ObjectFactory;
import org.gradle.api.provider.Property;

import javax.inject.Inject;

/** The {@code gatekeeper { }} block in a build script. */
public abstract class GatekeeperExtension {
    @Inject
    public GatekeeperExtension(ObjectFactory objects) {
        getJavaPackage().convention("io.gatekeeper.generated");
        getPlatform().convention(Platforms.current());
    }

    /** The spec IR JSON, produced by {@code gatekeeper ir <spec> --out <file>}. Required. */
    public abstract RegularFileProperty getIr();

    /**
     * The spec file the IR was generated from. Required by the verify task, which compares its digest with the one
     * the IR records.
     */
    public abstract RegularFileProperty getSpec();

    /**
     * The build directory of {@code gatekeeper build <spec> --java <config>}. When set, nothing is generated here: the
     * plugin checks that directory's manifest and compiles the sources it records. {@link #getSpec()} is then required,
     * and {@link #getNativeDir()} defaults to the natives that build produced.
     */
    public abstract DirectoryProperty getManifestDir();

    /** Package for the generated API. */
    public abstract Property<String> getJavaPackage();

    /**
     * Interface name of the model the team implements, for example {@code CounterModel}; the generated prefix is
     * {@code Counter}. Defaults to the spec name in PascalCase.
     */
    public abstract Property<String> getModel();

    /** JNI library base name. Defaults to the IR's cPrefix. */
    public abstract Property<String> getNativeLibrary();

    /** Directory of trace JSON Lines files (*.jsonl). When set, the conformance test is generated into the test sources. */
    public abstract DirectoryProperty getTraces();

    /**
     * Directory holding the natives built for this platform: the JNI library and the Lean runtime libraries
     * (see native/build-jni.sh). They are bundled into the jar under META-INF/native/{@link #getPlatform()}.
     */
    public abstract DirectoryProperty getNativeDir();

    /** Platform directory inside the jar; defaults to the platform of the JVM running the build. */
    public abstract Property<String> getPlatform();
}
