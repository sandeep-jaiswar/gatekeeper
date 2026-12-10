// Person service. The gatekeeper Gradle plugin is built from this repo (includeBuild) and nothing is downloaded from a
// plugin portal. The code generator is installed locally by `mvn install` in adapters/java (not published).
pluginManagement {
    includeBuild("../../adapters/java/gatekeeper-gradle-plugin")
    repositories {
        mavenLocal()
        gradlePluginPortal()
    }
}

rootProject.name = "person-service"
