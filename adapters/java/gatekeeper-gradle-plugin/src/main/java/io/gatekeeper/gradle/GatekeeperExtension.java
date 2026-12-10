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

    /** Package for the generated API. */
    public abstract Property<String> getJavaPackage();

    /** Directory of trace JSON files. When set, a JUnit trace test is generated into the test sources. */
    public abstract DirectoryProperty getTraces();

    /**
     * Directory holding the natives built for this platform: the JNI library and the Lean runtime libraries
     * (see native/build-jni.sh). They are bundled into the jar under META-INF/native/{@link #getPlatform()}.
     */
    public abstract DirectoryProperty getNativeDir();

    /** Platform directory inside the jar; defaults to the platform of the JVM running the build. */
    public abstract Property<String> getPlatform();
}
