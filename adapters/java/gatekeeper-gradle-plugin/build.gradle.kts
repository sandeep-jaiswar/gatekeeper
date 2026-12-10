// The Gradle plugin that generates the Java 21 binding for a gatekeeper spec. It is built and tested locally;
// nothing here is published. It needs the code generator installed first: from adapters/java run `mvn install`.
plugins {
    `java-gradle-plugin`
}

group = "io.gatekeeper"
version = "0.1.0-SNAPSHOT"

java {
    toolchain {
        languageVersion.set(JavaLanguageVersion.of(21))
    }
}

repositories {
    mavenLocal()
    mavenCentral()
}

dependencies {
    implementation("io.gatekeeper:gatekeeper-codegen:0.1.0-SNAPSHOT")
    testImplementation(platform("org.junit:junit-bom:5.11.4"))
    testImplementation("org.junit.jupiter:junit-jupiter")
    testRuntimeOnly("org.junit.platform:junit-platform-launcher")
    testImplementation(gradleTestKit())
}

gradlePlugin {
    plugins {
        create("gatekeeper") {
            id = "io.gatekeeper"
            implementationClass = "io.gatekeeper.gradle.GatekeeperPlugin"
        }
    }
}

tasks.test {
    useJUnitPlatform()
    // The functional tests read the spec and traces from the repository root.
    systemProperty("gatekeeper.repo", rootDir.resolve("../../..").canonicalPath)
}
