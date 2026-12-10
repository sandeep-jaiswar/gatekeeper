plugins {
    id("io.gatekeeper")
}

// Natives built by native/build-jni.sh for this platform. Override with -Pgatekeeper.native=<dir>.
val osName = System.getProperty("os.name")
val isArm = System.getProperty("os.arch").let { it == "aarch64" || it == "arm64" }
val defaultNative = when {
    osName.startsWith("Windows") -> "../../build/jni-win"
    osName.startsWith("Mac") -> if (isArm) "../../build/jni-osx-arm64" else "../../build/jni-osx-x64"
    else -> "../../build/jni"
}

gatekeeper {
    ir.set(file("../../spec/order-lifecycle.ir.json"))
    javaPackage.set("io.gatekeeper.example.orders")
    traces.set(file("../../spec/traces"))
    nativeDir.set(file(providers.gradleProperty("gatekeeper.native").getOrElse(defaultNative)))
}

java {
    toolchain {
        languageVersion.set(JavaLanguageVersion.of(21))
    }
}

repositories {
    mavenCentral()
}

dependencies {
    testImplementation(platform("org.junit:junit-bom:5.11.4"))
    testImplementation("org.junit.jupiter:junit-jupiter")
    testRuntimeOnly("org.junit.platform:junit-platform-launcher")
}

// The sample's hand-written tests are shared with the Maven sample, so both build tools run the same checks.
sourceSets {
    test {
        java.srcDir("../java-orders/src/test/java")
    }
}

tasks.test {
    useJUnitPlatform()
}
