package io.gatekeeper.codegen;

import java.io.IOException;
import java.nio.file.Path;
import java.util.HashMap;
import java.util.Map;

/**
 * Command line for the generator, used by the sample and by anyone without Maven or Gradle.
 *
 * <pre>
 * java -cp gatekeeper-codegen.jar io.gatekeeper.codegen.Main --ir counter.ir.json --config gatekeeper.yaml
 * </pre>
 *
 * Output roots default to siblings of the configured {@code output}: {@code native}, {@code test} and
 * {@code test-resources}. Exit codes follow the gatekeeper CLI: 0 ok, 1 invalid spec or config, 4 usage.
 */
public final class Main {
    private Main() {}

    public static void main(String[] args) {
        System.exit(run(args));
    }

    static int run(String[] args) {
        Map<String, String> opts = new HashMap<>();
        for (int i = 0; i < args.length; i += 2) {
            if (!args[i].startsWith("--") || i + 1 >= args.length) {
                System.err.println("usage: Main --ir <ir.json> --config <gatekeeper.yaml> [--native-out D] [--test-out D] [--test-resources-out D]");
                return 4;
            }
            opts.put(args[i].substring(2), args[i + 1]);
        }
        if (!opts.containsKey("ir") || !opts.containsKey("config")) {
            System.err.println("usage: Main --ir <ir.json> --config <gatekeeper.yaml> [--native-out D] [--test-out D] [--test-resources-out D]");
            return 4;
        }
        try {
            GenConfig cfg = GenConfig.fromYaml(Path.of(opts.get("config")));
            Path java = cfg.output();
            Generator.Outputs out = new Generator.Outputs(
                    java,
                    path(opts, "native-out", java.resolveSibling("native")),
                    path(opts, "test-out", java.resolveSibling("test")),
                    path(opts, "test-resources-out", java.resolveSibling("test-resources")));
            Generator.Result r = Generator.generate(Path.of(opts.get("ir")), cfg, out);
            System.out.println("gatekeeper: generated " + cfg.javaPackage() + "." + r.name() + " (bridge " + r.bridgeFqn() + ")");
            System.out.println("gatekeeper: JNI C " + r.nativeFile());
            return 0;
        } catch (IOException | IllegalArgumentException | IllegalStateException e) {
            System.err.println("gatekeeper: " + e.getMessage());
            return 1;
        }
    }

    private static Path path(Map<String, String> opts, String key, Path fallback) {
        return opts.containsKey(key) ? Path.of(opts.get(key)) : fallback;
    }
}
