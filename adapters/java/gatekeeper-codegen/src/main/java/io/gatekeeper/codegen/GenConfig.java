package io.gatekeeper.codegen;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.HashMap;
import java.util.Map;
import java.util.regex.Pattern;

/**
 * The {@code java:} block of {@code gatekeeper.yaml}. The generator reads this file itself (a flat
 * {@code key: value} subset is enough), so the Java side never needs a YAML library or the spec.
 *
 * <p>Relative {@code traces} and {@code output} paths are resolved against the directory of the config file.
 */
public record GenConfig(String javaPackage, String model, String nativeLibrary, Path traces, Path output) {

    static final Pattern PACKAGE = Pattern.compile("[A-Za-z_][A-Za-z0-9_]*(\\.[A-Za-z_][A-Za-z0-9_]*)*");

    /** Reads {@code java:} from a gatekeeper.yaml-style file. */
    public static GenConfig fromYaml(Path file) throws IOException {
        Path base = file.toAbsolutePath().getParent();
        Map<String, String> values = new HashMap<>();
        boolean inJava = false;
        int lineNo = 0;
        for (String raw : Files.readAllLines(file, StandardCharsets.UTF_8)) {
            lineNo++;
            String line = stripComment(raw);
            if (line.isBlank()) continue;
            if (!Character.isWhitespace(line.charAt(0))) {
                inJava = line.trim().equals("java:");
                continue;
            }
            if (!inJava) continue;
            int colon = line.indexOf(':');
            if (colon < 0) throw new IOException(file + ":" + lineNo + ": expected 'key: value' under java:");
            values.put(line.substring(0, colon).trim(), unquote(line.substring(colon + 1).trim()));
        }
        for (String key : values.keySet()) {
            if (!java.util.Set.of("package", "model", "nativeLibrary", "traces", "output").contains(key)) {
                throw new IOException(file + ": unknown key java." + key);
            }
        }
        String pkg = values.get("package");
        if (pkg == null || !PACKAGE.matcher(pkg).matches()) {
            throw new IOException(file + ": java.package is required and must be a Java package name");
        }
        String out = values.getOrDefault("output", "target/generated-sources/gatekeeper");
        String traces = values.get("traces");
        return new GenConfig(pkg, values.get("model"), values.get("nativeLibrary"),
                traces == null ? null : base.resolve(traces).normalize(),
                base.resolve(out).normalize());
    }

    private static String stripComment(String line) {
        String t = line.stripLeading();
        if (t.startsWith("#")) return "";
        int hash = line.indexOf(" #");
        return hash < 0 ? line : line.substring(0, hash);
    }

    private static String unquote(String v) {
        if (v.length() >= 2 && (v.startsWith("\"") && v.endsWith("\"") || v.startsWith("'") && v.endsWith("'"))) {
            return v.substring(1, v.length() - 1);
        }
        return v;
    }
}
