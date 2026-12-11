package io.gatekeeper.codegen;

import io.gatekeeper.codegen.Ir.Event;
import io.gatekeeper.codegen.Ir.Field;
import io.gatekeeper.codegen.Ir.Param;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.stream.Collectors;

/**
 * Writes the bridge from the Java binding to {@code gatekeeper test} (docs/plan/11-adapters.md). A team that
 * implements {@code <Name>Model} for the JUnit conformance test gets the functional-test adapter with no further
 * code:
 *
 * <ul>
 *   <li>{@code <Name>TestAdapter}: serves any {@code <Name>Model} over the JSON-lines protocol. Run it as a main
 *       class with the implementation's class name, or call {@code serve(MyModel::new)} from your own main.</li>
 *   <li>{@code <Name>Resettable}: optional. Implement it next to {@code <Name>Model} to let a test case start
 *       from any state (hand-written traces may); without it, cases start from {@code initial()}, which every
 *       generated case does.</li>
 *   <li>{@code GkWire}: the dependency-free JSON reader it uses (main sources; the test sources keep GkJson).</li>
 * </ul>
 */
final class TestAdapterSources {
    static final String GK_WIRE = "GkWire";

    private final Ir ir;
    private final GenConfig cfg;
    private final Names n;
    private final JavaSources java;

    TestAdapterSources(Ir ir, GenConfig cfg, Names n, JavaSources java) {
        this.ir = ir;
        this.cfg = cfg;
        this.n = n;
        this.java = java;
    }

    String adapter() {
        return n.name() + "TestAdapter";
    }

    String resettable() {
        return n.name() + "Resettable";
    }

    void write(Path javaRoot) throws IOException {
        Path dir = javaRoot.resolve(cfg.javaPackage().replace('.', '/'));
        Files.createDirectories(dir);
        JavaSources.put(dir.resolve(GK_WIRE + ".java"), Naming.render(TestSources.resource("gatekeeper/GkJson.java.tpl"),
                Map.of("package", cfg.javaPackage(), "class", GK_WIRE)));
        JavaSources.put(dir.resolve(resettable() + ".java"), resettableSource());
        JavaSources.put(dir.resolve(adapter() + ".java"), adapterSource());
    }

    String resettableSource() {
        return java.pkg() + Naming.render("""
                /**
                 * Optional companion of {@link {{model}}}: lets {@code gatekeeper test} start a test case from any state.
                 * Generated test cases start from {@code initial()}; hand-written traces may start elsewhere, and
                 * {@link {{adapter}}} calls {@link #reset} on a fresh instance for those. Generated; do not edit.
                 */
                public interface {{resettable}} {
                    /** Arrange this state, as if the events that lead to it had been applied. */
                    void reset({{state}} state);
                }
                """, Map.of("model", n.model(), "adapter", adapter(), "resettable", resettable(), "state", n.state()));
    }

    String adapterSource() {
        List<String> stateArgs = new ArrayList<>();
        List<String> stateKeys = new ArrayList<>();
        List<String> encode = new ArrayList<>();
        for (Field f : ir.fields()) {
            String key = Naming.stringLiteral(f.name());
            stateKeys.add(key);
            String acc = "s." + java.fieldIdent(f) + "()";
            stateArgs.add(switch (f.kind()) {
                case INT -> "integer(m, " + key + ")";
                case BOOL -> "bool(m, " + key + ")";
                case ENUM -> "enumNamed(" + f.enumName() + ".class, m, " + key + ")";
            });
            String value = switch (f.kind()) {
                case INT -> "quote(Long.toString(" + acc + "))";
                case BOOL -> "Boolean.toString(" + acc + ")";
                case ENUM -> "quote(" + acc + ".name())";
            };
            encode.add("quote(" + key + ") + \":\" + " + value);
        }

        List<String> eventCases = new ArrayList<>();
        for (Event e : ir.events()) {
            List<String> args = new ArrayList<>();
            for (Param p : e.params()) {
                String key = Naming.stringLiteral(p.name());
                args.add(switch (p.kind()) {
                    case INT -> "integer(params, " + key + ")";
                    case BOOL -> "bool(params, " + key + ")";
                    case ENUM -> "enumNamed(" + p.enumName() + ".class, params, " + key + ")";
                });
            }
            eventCases.add("            case " + Naming.stringLiteral(e.name()) + " -> new " + n.event() + "."
                    + java.eventClass(e) + "(" + String.join(", ", args) + ");");
        }

        return java.pkg() + Naming.render("""
                import java.io.BufferedReader;
                import java.io.FileDescriptor;
                import java.io.FileOutputStream;
                import java.io.IOException;
                import java.io.InputStreamReader;
                import java.io.PrintStream;
                import java.lang.reflect.Constructor;
                import java.nio.charset.StandardCharsets;
                import java.util.Map;
                import java.util.Objects;
                import java.util.function.Supplier;

                /**
                 * Serves a {@link {{model}}} implementation over the {@code gatekeeper test} protocol (one JSON request per
                 * line on stdin, one answer per line on stdout), so the proved Lean model can judge it. Generated; do not edit.
                 *
                 * <p>Run it with the implementation's class name (it needs a no-argument constructor):
                 * <pre>
                 * gatekeeper test spec.yaml --sut "java -cp &lt;classpath&gt; {{fqn}} com.acme.MyModel"
                 * </pre>
                 * or serve a factory from your own main: {@code {{adapter}}.serve(MyModel::new)}.
                 *
                 * <p>Each test case gets a fresh model. A case that starts from a state other than {@code initial()} needs
                 * the model to implement {@link {{resettable}}}. Anything the model prints to {@code System.out} goes to
                 * stderr, so logging cannot break the protocol.
                 */
                public final class {{adapter}} {
                    private final Supplier<? extends {{model}}> models;
                    private {{model}} model;

                    public {{adapter}}(Supplier<? extends {{model}}> models) {
                        this.models = Objects.requireNonNull(models, "models");
                    }

                    public static void main(String[] args) throws IOException {
                        if (args.length != 1) {
                            System.err.println("usage: {{adapter}} <class implementing {{model}}, with a no-argument constructor>");
                            System.exit(4);
                        }
                        Constructor<? extends {{model}}> ctor;
                        try {
                            ctor = Class.forName(args[0]).asSubclass({{model}}.class).getDeclaredConstructor();
                            ctor.setAccessible(true);
                        } catch (ReflectiveOperationException | ClassCastException e) {
                            System.err.println("cannot use " + args[0] + " as a {{model}}: " + e);
                            System.exit(4);
                            return;
                        }
                        final Constructor<? extends {{model}}> c = ctor;
                        serve(() -> {
                            try {
                                return c.newInstance();
                            } catch (ReflectiveOperationException e) {
                                throw new IllegalStateException("cannot construct " + c.getDeclaringClass().getName() + ": " + e, e);
                            }
                        });
                    }

                    /** Serves the protocol on the process's stdin and stdout until end of input. */
                    public static void serve(Supplier<? extends {{model}}> models) throws IOException {
                        PrintStream protocol = new PrintStream(new FileOutputStream(FileDescriptor.out), false, StandardCharsets.UTF_8);
                        System.setOut(System.err);
                        new {{adapter}}(models).run(new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8)), protocol);
                    }

                    public void run(BufferedReader in, PrintStream out) throws IOException {
                        String line;
                        while ((line = in.readLine()) != null) {
                            if (line.isBlank()) continue;
                            out.print(handle(line));
                            out.print('\\n');
                            out.flush();
                        }
                    }

                    /** Answers one request line. */
                    public String handle(String line) {
                        try {
                            Map<String, Object> req = {{wire}}.object({{wire}}.parse(line));
                            Object op = req.get("op");
                            if ("reset".equals(op)) {
                                reset(decodeState({{wire}}.object(req.get("state"))));
                                return "{\\"ok\\":true}";
                            }
                            if ("step".equals(op)) {
                                if (model == null) throw new IllegalStateException("step before reset");
                                if (!(req.get("event") instanceof String name)) throw new IllegalArgumentException("step needs an event name");
                                {{result}} r = model.apply(decodeEvent(name, {{wire}}.object(req.get("params"))));
                                if (r == null) throw new IllegalStateException("apply() returned null");
                                {{state}} snapshot = model.snapshot();
                                if (!Objects.equals(r.state(), snapshot)) {
                                    throw new IllegalStateException("apply() returned state " + r.state() + " but snapshot() is " + snapshot);
                                }
                                return "{\\"applied\\":" + r.applied() + ",\\"state\\":" + encodeState(snapshot) + "}";
                            }
                            return error("unknown op " + op);
                        } catch (RuntimeException e) {
                            return error(e.toString());
                        }
                    }

                    private void reset({{state}} state) {
                        {{model}} fresh = models.get();
                        if (fresh instanceof {{resettable}} r) {
                            r.reset(state);
                        } else if (!state.equals(fresh.initial()) || !state.equals(fresh.snapshot())) {
                            throw new IllegalStateException("this test case starts from " + state + ", not from initial() "
                                    + fresh.initial() + "; implement {{resettable}} to start from any state");
                        }
                        model = fresh;
                    }

                    private static {{state}} decodeState(Map<String, Object> m) {
                        return new {{state}}({{stateArgs}});
                    }

                    private static {{event}} decodeEvent(String name, Map<String, Object> params) {
                        return switch (name) {
                {{eventCases}}
                            default -> throw new IllegalArgumentException("unknown event '" + name + "'");
                        };
                    }

                    private static String encodeState({{state}} s) {
                        return "{" + {{encode}} + "}";
                    }

                    /** Integers are decimal strings on the wire; JSON numbers are accepted too. */
                    private static long integer(Map<String, Object> m, String key) {
                        Object v = m.get(key);
                        if (v instanceof Long l) return l;
                        if (v instanceof String s) return Long.parseLong(s);
                        throw new IllegalArgumentException("'" + key + "' must be an integer, got " + v);
                    }

                    private static boolean bool(Map<String, Object> m, String key) {
                        if (!(m.get(key) instanceof Boolean b)) {
                            throw new IllegalArgumentException("'" + key + "' must be true or false, got " + m.get(key));
                        }
                        return b;
                    }

                    private static <E extends Enum<E>> E enumNamed(Class<E> type, Map<String, Object> m, String key) {
                        Object v = m.get(key);
                        for (E e : type.getEnumConstants()) {
                            if (e.name().equals(v)) return e;
                        }
                        throw new IllegalArgumentException("'" + key + "' must be a member of " + type.getSimpleName() + ", got " + v);
                    }

                    private static String error(String message) {
                        return "{\\"error\\":" + quote(message) + "}";
                    }

                    private static String quote(String s) {
                        StringBuilder b = new StringBuilder("\\"");
                        for (int i = 0; i < s.length(); i++) {
                            char c = s.charAt(i);
                            switch (c) {
                                case '"' -> b.append("\\\\\\"");
                                case '\\\\' -> b.append("\\\\\\\\");
                                case '\\n' -> b.append("\\\\n");
                                case '\\r' -> b.append("\\\\r");
                                case '\\t' -> b.append("\\\\t");
                                default -> {
                                    if (c < 0x20) b.append(String.format("\\\\u%04x", (int) c));
                                    else b.append(c);
                                }
                            }
                        }
                        return b.append('"').toString();
                    }
                }
                """, Map.ofEntries(
                Map.entry("model", n.model()), Map.entry("adapter", adapter()), Map.entry("resettable", resettable()),
                Map.entry("state", n.state()), Map.entry("event", n.event()), Map.entry("result", n.result()),
                Map.entry("wire", GK_WIRE), Map.entry("fqn", cfg.javaPackage() + "." + adapter()),
                Map.entry("stateArgs", String.join(", ", stateArgs)),
                Map.entry("eventCases", String.join("\n", eventCases)),
                Map.entry("encode", encode.isEmpty() ? "\"\"" : encode.stream().collect(Collectors.joining(" + \",\" + ")))));
    }
}
