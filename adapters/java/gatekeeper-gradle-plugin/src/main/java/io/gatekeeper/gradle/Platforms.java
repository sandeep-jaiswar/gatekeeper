package io.gatekeeper.gradle;

import java.util.Locale;

/** The platform directory a native library is bundled under, as the generated loader looks it up. */
final class Platforms {
    private Platforms() {}

    /** "win-x64", "osx-arm64", "linux-x64" and so on, for the JVM running the build. */
    static String current() {
        return of(System.getProperty("os.name"), System.getProperty("os.arch"));
    }

    static String of(String osName, String osArch) {
        String os = osName.toLowerCase(Locale.ROOT);
        String name = os.contains("win") ? "win" : os.contains("mac") ? "osx" : "linux";
        String cpu = (osArch.equals("amd64") || osArch.equals("x86_64")) ? "x64"
                : (osArch.equals("aarch64") || osArch.equals("arm64")) ? "arm64" : osArch;
        return name + "-" + cpu;
    }
}
