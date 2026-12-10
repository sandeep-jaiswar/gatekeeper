// A consumer project in Gradle: it uses the generated Java 21 binding for spec/order-lifecycle.yaml.
// The plugin is built from this repo (includeBuild); nothing is downloaded from a plugin portal.
pluginManagement {
    includeBuild("../../adapters/java/gatekeeper-gradle-plugin")
    repositories {
        // The code generator is installed locally by `mvn install` in adapters/java (not published).
        mavenLocal()
        gradlePluginPortal()
    }
}

rootProject.name = "java-orders-gradle"
