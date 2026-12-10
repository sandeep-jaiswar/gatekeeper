plugins {
	java
	id("org.springframework.boot") version "4.2.0"
	id("io.spring.dependency-management") version "1.1.7"
	id("io.gatekeeper")
}

group = "io.example"
version = "0.0.1-SNAPSHOT"

// Generates the binding for spec/person-lifecycle.yaml and a JUnit test that replays spec/person-traces against it.
// Natives built by native/build-jni.sh (GK_SPEC=gk_person_lifecycle) for this platform; override with -Pgatekeeper.native.
val osName = System.getProperty("os.name")
val isArm = System.getProperty("os.arch").let { it == "aarch64" || it == "arm64" }
val defaultNative = when {
	osName.startsWith("Windows") -> "../../build/jni-person-win"
	osName.startsWith("Mac") -> if (isArm) "../../build/jni-person-osx-arm64" else "../../build/jni-person-osx-x64"
	else -> "../../build/jni-person"
}

gatekeeper {
	ir.set(file("../../spec/person-lifecycle.ir.json"))
	javaPackage.set("io.example.person.lifecycle")
	traces.set(file("../../spec/person-traces"))
	nativeDir.set(file(providers.gradleProperty("gatekeeper.native").getOrElse(defaultNative)))
}

java {
	toolchain {
		languageVersion = JavaLanguageVersion.of(21)
	}
}

repositories {
	mavenCentral()
}

dependencies {
	implementation("org.springframework.boot:spring-boot-h2console")
	implementation("org.springframework.boot:spring-boot-starter-actuator")
	implementation("org.springframework.boot:spring-boot-starter-data-jpa")
	implementation("org.springframework.boot:spring-boot-starter-validation")
	implementation("org.springframework.boot:spring-boot-starter-webmvc")
	runtimeOnly("com.h2database:h2")
	testImplementation("org.springframework.boot:spring-boot-starter-actuator-test")
	testImplementation("org.springframework.boot:spring-boot-starter-data-jpa-test")
	testImplementation("org.springframework.boot:spring-boot-starter-validation-test")
	testImplementation("org.springframework.boot:spring-boot-starter-webmvc-test")
	testRuntimeOnly("org.junit.platform:junit-platform-launcher")
}

tasks.withType<Test> {
	useJUnitPlatform()
}
