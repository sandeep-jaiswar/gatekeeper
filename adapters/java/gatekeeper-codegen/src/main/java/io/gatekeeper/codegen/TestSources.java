package io.gatekeeper.codegen;

import io.gatekeeper.codegen.Ir.EnumType;
import io.gatekeeper.codegen.Ir.Event;
import io.gatekeeper.codegen.Ir.Field;
import io.gatekeeper.codegen.Ir.Kind;
import io.gatekeeper.codegen.Ir.Param;

import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.stream.Collectors;
import java.util.stream.Stream;

/**
 * Writes the trace conformance test. {@code <Name>ConformanceTest} is an abstract JUnit 5 class with one
 * {@code @TestFactory}: each line of each trace file becomes one dynamic test. The team writes a concrete subclass
 * that passes a model factory to the constructor. The trace files are copied into test resources, so the test
 * does not depend on the working directory and the generated output does not depend on where it is built.
 */
final class TestSources {
    static final String RESOURCE_DIR = "gatekeeper-traces";

    private final Ir ir;
    private final GenConfig cfg;
    private final Names n;
    private final JavaSources sources;

    TestSources(Ir ir, GenConfig cfg, Names n, JavaSources java) {
        this.ir = ir;
        this.cfg = cfg;
        this.n = n;
        this.sources = java;
    }

    /** The trace files (sorted by name) that the test replays. */
    static List<Path> traceFiles(Path traces) throws IOException {
        try (Stream<Path> s = Files.list(traces)) {
            List<Path> files = s.filter(p -> p.getFileName().toString().endsWith(".jsonl"))
                    .filter(Files::isRegularFile)
                    .sorted((a, b) -> a.getFileName().toString().compareTo(b.getFileName().toString()))
                    .collect(Collectors.toList());
            if (files.isEmpty()) throw new IOException("no .jsonl trace files in " + traces);
            return files;
        }
    }

    void write(Path testJavaRoot, Path testResourcesRoot, Path traces) throws IOException {
        List<Path> files = traceFiles(traces);
        Path dir = testJavaRoot.resolve(cfg.javaPackage().replace('.', '/'));
        Files.createDirectories(dir);
        JavaSources.put(dir.resolve("GkJson.java"), Naming.render(resource("gatekeeper/GkJson.java.tpl"),
                Map.of("package", cfg.javaPackage(), "class", "GkJson")));
        JavaSources.put(dir.resolve(n.conformanceTest() + ".java"), conformanceSource(files));

        Path resources = testResourcesRoot.resolve(RESOURCE_DIR);
        Files.createDirectories(resources);
        for (Path f : files) {
            Files.copy(f, resources.resolve(f.getFileName().toString()), StandardCopyOption.REPLACE_EXISTING);
        }
    }

    static String resource(String name) throws IOException {
        try (InputStream in = TestSources.class.getClassLoader().getResourceAsStream(name)) {
            if (in == null) throw new IOException("missing generator resource " + name);
            return new String(in.readAllBytes(), StandardCharsets.UTF_8);
        }
    }

    String conformanceSource(List<Path> files) {
        String traceFiles = files.stream()
                .map(p -> Naming.stringLiteral(p.getFileName().toString()))
                .collect(Collectors.joining(", ", "{ ", " }"));

        List<String> phaseDecode = new ArrayList<>();
        List<String> stateFieldKeys = new ArrayList<>();
        List<String> stateArgs = new ArrayList<>();
        for (Field f : ir.fields()) {
            String key = Naming.stringLiteral(f.name());
            stateFieldKeys.add(key);
            stateArgs.add(switch (f.kind()) {
                case INT -> "integer(m, " + key + ")";
                case BOOL -> "bool(m, " + key + ")";
                case ENUM -> "enumNamed(" + f.enumName() + ".class, m, " + key + ")";
            });
        }

        List<String> eventCases = new ArrayList<>();
        for (Event e : ir.events()) {
            List<String> keys = new ArrayList<>();
            List<String> args = new ArrayList<>();
            for (Param p : e.params()) {
                String key = Naming.stringLiteral(p.name());
                keys.add(key);
                args.add(switch (p.kind()) {
                    case INT -> "integer(params, " + key + ")";
                    case BOOL -> "bool(params, " + key + ")";
                    case ENUM -> "enumNamed(" + p.enumName() + ".class, params, " + key + ")";
                });
            }
            eventCases.add("            case " + Naming.stringLiteral(e.name()) + " -> {\n"
                    + "                requireExactly(params" + keys.stream().map(k -> ", " + k).collect(Collectors.joining())
                    + ");\n"
                    + "                return new " + n.event() + "." + Naming.pascal(e.name()) + "("
                    + String.join(", ", args) + ");\n"
                    + "            }");
        }

        String fieldKeysArr = String.join(", ", stateFieldKeys);
        return sources.pkg() + Naming.render("""
                import static org.junit.jupiter.api.Assertions.fail;

                import java.io.BufferedReader;
                import java.io.IOException;
                import java.io.InputStream;
                import java.io.InputStreamReader;
                import java.io.UncheckedIOException;
                import java.nio.charset.StandardCharsets;
                import java.util.ArrayList;
                import java.util.List;
                import java.util.Map;
                import java.util.Objects;
                import java.util.function.Supplier;
                import java.util.stream.Stream;

                import org.junit.jupiter.api.DynamicTest;
                import org.junit.jupiter.api.TestFactory;

                /**
                 * Trace conformance for {{model}}. Generated from the IR and the trace directory; do not edit.
                 *
                 * <p>To check an implementation, write one concrete subclass with a no-argument constructor:
                 * <pre>
                 * class MyModelConformanceTest extends {{conformance}} {
                 *     MyModelConformanceTest() {
                 *         super(MyModel::new);
                 *     }
                 * }
                 * </pre>
                 * Every line of every trace file is one dynamic test. Each trace gets a fresh model from the supplier.
                 */
                public abstract class {{conformance}} {
                    private static final String[] TRACE_FILES = {{traceFiles}};

                    private final Supplier<{{model}}> models;

                    /** @param models supplies a fresh implementation for each trace */
                    protected {{conformance}}(Supplier<{{model}}> models) {
                        this.models = Objects.requireNonNull(models, "models");
                    }

                    @TestFactory
                    Stream<DynamicTest> traces() {
                        List<DynamicTest> tests = new ArrayList<>();
                        for (String file : TRACE_FILES) {
                            List<String> lines = readLines(file);
                            for (int i = 0; i < lines.size(); i++) {
                                String line = lines.get(i);
                                if (line.isBlank()) continue;
                                String label = file + ":" + (i + 1);
                                tests.add(DynamicTest.dynamicTest(label, () -> replay(label, line)));
                            }
                        }
                        return tests.stream();
                    }

                    private void replay(String label, String line) {
                        Prepared p;
                        try {
                            p = prepare(label, line);
                        } catch (RuntimeException e) {
                            fail("trace error in " + label + ": " + e.getMessage());
                            return;
                        }
                        {{model}} model = models.get();
                        {{state}} actualInitial = model.initial();
                        if (!p.init().equals(actualInitial) || !p.init().equals(model.snapshot())) {
                            fail(p.where() + " before step 0 (init state): expected " + p.init()
                                    + " but actual initial() " + actualInitial + ", snapshot() " + model.snapshot());
                        }
                        for (Step s : p.steps()) {
                            {{result}} actual;
                            try {
                                actual = model.apply(s.input());
                            } catch (RuntimeException e) {
                                fail(p.where() + " step " + s.index() + " (" + s.event() + "): model threw " + e);
                                return;
                            }
                            {{state}} snapshot = model.snapshot();
                            if (actual.applied() != s.applied() || !actual.state().equals(s.state())
                                    || !snapshot.equals(s.state())) {
                                fail(p.where() + " step " + s.index() + " (" + s.event() + "): expected applied="
                                        + s.applied() + " state=" + s.state() + " but actual applied=" + actual.applied()
                                        + " state=" + actual.state()
                                        + (snapshot.equals(actual.state()) ? "" : " snapshot=" + snapshot));
                            }
                        }
                    }

                    private static Prepared prepare(String label, String line) {
                        Map<String, Object> trace = GkJson.object(GkJson.parse(line));
                        String where = "trace '" + str(trace, "trace") + "' (" + label + ")";
                        if (!Long.valueOf(2).equals(trace.get("format"))) {
                            throw new IllegalArgumentException("format must be 2 in " + where);
                        }
                        requirePresent(trace, "init", "steps");
                        {{state}} init = decodeState(GkJson.object(trace.get("init")));
                        List<Step> steps = new ArrayList<>();
                        int index = 0;
                        for (Object o : GkJson.list(trace.get("steps"))) {
                            Map<String, Object> step = GkJson.object(o);
                            requirePresent(step, "event", "expect");
                            String event = str(step, "event");
                            Map<String, Object> params = GkJson.object(step.get("params"));
                            Map<String, Object> expect = GkJson.object(step.get("expect"));
                            requirePresent(expect, "applied", "state");
                            steps.add(new Step(index++, event, decodeEvent(event, params),
                                    bool(expect, "applied"), decodeState(GkJson.object(expect.get("state")))));
                        }
                        return new Prepared(where, init, steps);
                    }

                    private static {{state}} decodeState(Map<String, Object> m) {
                        requireExactly(m{{stateKeys}});
                        return new {{state}}({{stateArgs}});
                    }

                    private static {{event}} decodeEvent(String name, Map<String, Object> params) {
                        switch (name) {
                {{eventCases}}
                            default -> throw new IllegalArgumentException("unknown event '" + name + "'");
                        }
                    }

                    private static List<String> readLines(String file) {
                        String resource = "/{{resourceDir}}/" + file;
                        try (InputStream in = {{conformance}}.class.getResourceAsStream(resource)) {
                            if (in == null) throw new IllegalStateException("missing trace resource " + resource);
                            return new BufferedReader(new InputStreamReader(in, StandardCharsets.UTF_8)).lines().toList();
                        } catch (IOException e) {
                            throw new UncheckedIOException(e);
                        }
                    }

                    private static String str(Map<String, Object> m, String key) {
                        if (!(m.get(key) instanceof String s)) {
                            throw new IllegalArgumentException("field '" + key + "' must be a string, got " + m.get(key));
                        }
                        return s;
                    }

                    /** Integers are decimal strings in the trace format. */
                    private static long integer(Map<String, Object> m, String key) {
                        return Long.parseLong(str(m, key));
                    }

                    private static boolean bool(Map<String, Object> m, String key) {
                        if (!(m.get(key) instanceof Boolean b)) {
                            throw new IllegalArgumentException("field '" + key + "' must be a JSON boolean, got " + m.get(key));
                        }
                        return b;
                    }

                    /** Enums are member names in the trace format. */
                    private static <E extends Enum<E>> E enumNamed(Class<E> type, Map<String, Object> m, String key) {
                        String name = str(m, key);
                        for (E e : type.getEnumConstants()) {
                            if (e.name().equals(name)) return e;
                        }
                        throw new IllegalArgumentException("'" + name + "' is not a member of " + type.getSimpleName()
                                + " (field '" + key + "')");
                    }

                    private static void requirePresent(Map<String, Object> m, String... keys) {
                        for (String k : keys) {
                            if (!m.containsKey(k)) throw new IllegalArgumentException("missing field '" + k + "' in " + m.keySet());
                        }
                    }

                    private static void requireExactly(Map<String, Object> m, String... keys) {
                        List<String> want = List.of(keys);
                        if (!m.keySet().equals(new java.util.HashSet<>(want))) {
                            throw new IllegalArgumentException("expected fields " + want + " but found " + m.keySet());
                        }
                    }

                    private record Step(int index, String event, {{eventRef}} input, boolean applied, {{state}} state) {}

                    private record Prepared(String where, {{state}} init, List<Step> steps) {}
                }
                """, m("model", n.model(), "conformance", n.conformanceTest(), "state", n.state(),
                "result", n.result(), "event", n.event(), "eventRef", n.event(),
                "traceFiles", traceFiles, "resourceDir", RESOURCE_DIR,
                "stateKeys", fieldKeysArr.isEmpty() ? "" : ", " + fieldKeysArr,
                "stateArgs", String.join(", ", stateArgs),
                "eventCases", String.join("\n", eventCases)));
    }

    private static Map<String, String> m(String... kv) {
        Map<String, String> out = new java.util.LinkedHashMap<>();
        for (int i = 0; i < kv.length; i += 2) out.put(kv[i], kv[i + 1]);
        return out;
    }
}
