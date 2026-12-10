package io.gatekeeper.codegen;

import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;

/**
 * Writes the Java 21 API for one spec: enums, the state record, the sealed result, the event enum,
 * the facade with bounds checks, and the bridge class that owns the JNI natives and the loader.
 * Every file is a pure function of the IR, so the output is deterministic.
 */
public final class JavaSources {
    /** Fixed package of the bridge class. Its JNI symbols are fixed too, so one native build serves every consumer. */
    static final String BRIDGE_PACKAGE = "io.gatekeeper.bridge";

    private final Ir ir;
    private final String pkg;
    private final String prefix; // e.g. OrderLifecycle
    private final String bridge; // e.g. OrderLifecycleBridge

    public JavaSources(Ir ir, String pkg) {
        this.ir = ir;
        this.pkg = pkg;
        this.prefix = Naming.pascal(ir.spec());
        this.bridge = prefix + "Bridge";
    }

    public String prefix() { return prefix; }
    String bridgeClass() { return bridge; }
    public String bridgeFqn() { return BRIDGE_PACKAGE + "." + bridge; }
    String libraryName() { return ir.cPrefix() + "_jni"; }

    /** Writes every main-source file under {@code root}, which is a source root (not the package directory). */
    public void writeMain(Path root) throws IOException {
        Path dir = root.resolve(pkg.replace('.', '/'));
        Files.createDirectories(dir);
        for (Ir.EnumType e : ir.enums().values()) {
            write(dir.resolve(Naming.pascal(e.name()) + ".java"), enumType(e));
        }
        write(dir.resolve(prefix + "State.java"), stateRecord());
        write(dir.resolve(prefix + "Event.java"), eventEnum());
        write(dir.resolve(prefix + "Result.java"), resultType());
        write(dir.resolve(prefix + ".java"), facade());
        Path bridgeDir = root.resolve(BRIDGE_PACKAGE.replace('.', '/'));
        Files.createDirectories(bridgeDir);
        write(bridgeDir.resolve(bridge + ".java"), bridgeSource());
    }

    /** Writes the test-side files: the JSON reader and the trace replay test. */
    public void writeTest(Path root, Path traces) throws IOException {
        Path dir = root.resolve(pkg.replace('.', '/'));
        Files.createDirectories(dir);
        write(dir.resolve("GkJson.java"), Naming.render(resource("gatekeeper/GkJson.java.tpl"), Map.of("package", pkg)));
        write(dir.resolve(prefix + "TraceTest.java"), traceTest(traces));
    }

    // ---- main sources ----

    private String javaType(Ir.Field f) {
        return f.isEnum() ? Naming.pascal(f.type()) : "long";
    }

    private String enumType(Ir.EnumType e) {
        return header() + "public enum " + Naming.pascal(e.name()) + " {\n    "
                + String.join(", ", e.members()) + ";\n}\n";
    }

    private String stateRecord() {
        StringBuilder comps = new StringBuilder();
        for (Ir.Field f : ir.state()) {
            if (comps.length() > 0) comps.append(", ");
            comps.append(javaType(f)).append(' ').append(f.name());
        }
        return header() + "public record " + prefix + "State(" + comps + ") {}\n";
    }

    private String eventEnum() {
        StringBuilder consts = new StringBuilder();
        for (Ir.Event e : ir.events()) {
            if (consts.length() > 0) consts.append(",\n    ");
            consts.append(Naming.upperSnake(e.name())).append('(')
                    .append(Naming.stringLiteral(e.name())).append(", ").append(e.params().size()).append(')');
        }
        return header() + "public enum " + prefix + "Event {\n    " + consts + ";\n\n"
                + "    private final String specName;\n"
                + "    private final int arity;\n\n"
                + "    " + prefix + "Event(String specName, int arity) {\n"
                + "        this.specName = specName;\n"
                + "        this.arity = arity;\n"
                + "    }\n\n"
                + "    /** The event's name in the spec. */\n"
                + "    public String specName() { return specName; }\n\n"
                + "    /** Number of parameters the event takes. */\n"
                + "    public int arity() { return arity; }\n\n"
                + "    /** Looks an event up by its spec name, as used in trace files. */\n"
                + "    public static " + prefix + "Event fromSpecName(String name) {\n"
                + "        for (" + prefix + "Event e : values()) {\n"
                + "            if (e.specName.equals(name)) return e;\n"
                + "        }\n"
                + "        throw new IllegalArgumentException(\"unknown event: \" + name);\n"
                + "    }\n"
                + "}\n";
    }

    private String resultType() {
        return header() + "/** Outcome of one event: the next state, or a rejection that leaves the state unchanged. */\n"
                + "public sealed interface " + prefix + "Result permits " + prefix + "Result.Applied, " + prefix + "Result.Rejected {\n"
                + "    record Applied(" + prefix + "State next) implements " + prefix + "Result {}\n\n"
                + "    record Rejected() implements " + prefix + "Result {}\n"
                + "}\n";
    }

    private String facade() {
        StringBuilder initial = new StringBuilder();
        for (Ir.Field f : ir.state()) {
            if (initial.length() > 0) initial.append(", ");
            initial.append(f.isEnum()
                    ? Naming.pascal(f.type()) + "." + f.initial()
                    : f.initial() + "L");
        }

        StringBuilder cases = new StringBuilder();
        StringBuilder methods = new StringBuilder();
        for (Ir.Event e : ir.events()) {
            String constant = prefix + "Event." + Naming.upperSnake(e.name());
            if (e.params().isEmpty()) {
                cases.append("            case ").append(Naming.upperSnake(e.name())).append(" -> arity(e, args, 0);\n");
                methods.append(String.format(
                        "    /** %s: no parameters. */%n    public static %sResult %s(%sState s) {%n        return apply(s, %s);%n    }%n%n",
                        e.name(), prefix, Naming.camel(e.name()), prefix, constant));
            } else {
                Ir.Param p = e.params().get(0);
                cases.append("            case ").append(Naming.upperSnake(e.name())).append(" -> {\n")
                        .append("                arity(e, args, 1);\n")
                        .append("                qty = checked(\"").append(p.name()).append("\", args[0], ")
                        .append(p.min()).append("L, ").append(p.max()).append("L);\n")
                        .append("            }\n");
                methods.append(String.format(
                        "    /** %s(%s): %s is checked against [%d, %d]. */%n    public static %sResult %s(%sState s, long %s) {%n        return apply(s, %s, %s);%n    }%n%n",
                        e.name(), p.name(), p.name(), p.min(), p.max(), prefix, Naming.camel(e.name()), prefix,
                        p.name(), constant, p.name()));
            }
        }

        StringBuilder stateArgs = new StringBuilder();
        StringBuilder stepArgs = new StringBuilder("s." + ir.statusField() + "().ordinal()");
        int intIndex = 0;
        for (Ir.Field f : ir.state()) {
            if (f.isEnum()) {
                if (stateArgs.length() > 0) stateArgs.append(", ");
                stateArgs.append(Naming.pascal(f.type())).append(".values()[(int) r[1]]");
            } else {
                intIndex++;
                if (stateArgs.length() > 0) stateArgs.append(", ");
                stateArgs.append("r[").append(1 + intIndex).append(']');
                stepArgs.append(", s.").append(f.name()).append("()");
            }
        }

        return header()
                + "import " + bridgeFqn() + ";\n\n"
                + "/**\n"
                + " * Typed entry point for the {@code " + ir.spec() + "} state machine.\n"
                + " * Every transition runs in the Lean-compiled model, not in Java.\n"
                + " */\n"
                + "public final class " + prefix + " {\n"
                + "    private " + prefix + "() {}\n\n"
                + "    /** The initial state declared in the spec. */\n"
                + "    public static " + prefix + "State initial() {\n"
                + "        return new " + prefix + "State(" + initial + ");\n"
                + "    }\n\n"
                + "    /**\n"
                + "     * Applies one event. Parameters are checked against the spec's bounds before the native call;\n"
                + "     * an out-of-range value throws IllegalArgumentException and nothing is applied.\n"
                + "     */\n"
                + "    public static " + prefix + "Result apply(" + prefix + "State s, " + prefix + "Event e, long... args) {\n"
                + "        java.util.Objects.requireNonNull(s, \"state\");\n"
                + "        java.util.Objects.requireNonNull(e, \"event\");\n"
                + "        long qty = 0L;\n"
                + "        switch (e) {\n"
                + cases
                + "        }\n"
                + "        long[] r = " + bridge + ".step(" + stepArgs + ", e.ordinal(), qty);\n"
                + "        if (r[0] == 0) return new " + prefix + "Result.Rejected();\n"
                + "        return new " + prefix + "Result.Applied(new " + prefix + "State(" + stateArgs + "));\n"
                + "    }\n\n"
                + methods
                + "    private static void arity(" + prefix + "Event e, long[] args, int expected) {\n"
                + "        if (args.length != expected) {\n"
                + "            throw new IllegalArgumentException(e.specName() + \" takes \" + expected + \" argument(s), got \" + args.length);\n"
                + "        }\n"
                + "    }\n\n"
                + "    private static long checked(String name, long value, long min, long max) {\n"
                + "        if (value < min || value > max) {\n"
                + "            throw new IllegalArgumentException(name + \"=\" + value + \" is outside [\" + min + \", \" + max + \"]\");\n"
                + "        }\n"
                + "        return value;\n"
                + "    }\n"
                + "}\n";
    }

    private String bridgeSource() {
        StringBuilder nativeParams = new StringBuilder("int " + ir.statusField());
        StringBuilder stepParams = new StringBuilder("int " + ir.statusField());
        for (Ir.Field f : ir.state()) {
            if (!f.isEnum()) {
                nativeParams.append(", long ").append(f.name());
                stepParams.append(", long ").append(f.name());
            }
        }
        StringBuilder callArgs = new StringBuilder(ir.statusField());
        for (Ir.Field f : ir.state()) {
            if (!f.isEnum()) callArgs.append(", ").append(f.name());
        }
        return "// GENERATED by gatekeeper-maven-plugin from spec " + ir.spec() + " (ABI " + ir.abiVersion() + "). Do not edit.\n"
                + "package " + BRIDGE_PACKAGE + ";\n\n"
                + "/**\n"
                + " * JNI bridge to the compiled Lean model for {@code " + ir.spec() + "}, and its loader.\n"
                + " * The natives are bound by symbol name to the library built from this spec, so this class\n"
                + " * must keep this package and name (see the generated C file).\n"
                + " */\n"
                + "public final class " + bridge + " {\n"
                + "    /** ABI version this binding was generated from. The loaded library must report the same value. */\n"
                + "    public static final int ABI_VERSION = " + ir.abiVersion() + ";\n\n"
                + "    private static final String LIBRARY = " + Naming.stringLiteral(libraryName()) + ";\n"
                + "    /**\n"
                + "     * Runtime libraries bundled beside the JNI library, in dependency order (each one's dependencies come\n"
                + "     * first), so they are loaded by full path before the JNI library needs them. Names a platform does not\n"
                + "     * bundle are skipped: Linux ships libleanshared.so, Windows the libleanshared*.dll set, macOS the\n"
                + "     * libleanshared*.dylib set.\n"
                + "     */\n"
                + "    private static final String[] SIDECARS = {\n"
                + "        \"libInit_shared.dll\", \"libleanshared_1.dll\", \"libleanshared_2.dll\", \"libleanshared.dll\",\n"
                + "        \"libInit_shared.dylib\", \"libleanshared_1.dylib\", \"libleanshared_2.dylib\", \"libleanshared.dylib\",\n"
                + "        \"libleanshared.so\"\n"
                + "    };\n"
                + "    private static final Object LOCK = new Object();\n"
                + "    /** Set once the library is loaded and initialised; read without the lock on every call. */\n"
                + "    private static volatile boolean loaded;\n\n"
                + "    private " + bridge + "() {}\n\n"
                + "    /** Loads the native library once, checks the ABI version, and initialises the Lean runtime. */\n"
                + "    public static void ensureLoaded() {\n"
                + "        if (loaded) return;\n"
                + "        synchronized (LOCK) {\n"
                + "            if (!loaded) {\n"
                + "                load();\n"
                + "                loaded = true;\n"
                + "            }\n"
                + "        }\n"
                + "    }\n\n"
                + "    /** Applies one step in the native model. Returns {applied, status, ints...}. */\n"
                + "    public static long[] step(" + stepParams + ", int event, long qty) {\n"
                + "        ensureLoaded();\n"
                + "        return nativeStep(" + callArgs + ", event, qty);\n"
                + "    }\n\n"
                + "    private static void load() {\n"
                + "        String override = System.getProperty(\"gatekeeper.library.path\");\n"
                + "        if (override != null) {\n"
                + "            java.nio.file.Path lib = java.nio.file.Paths.get(override).toAbsolutePath();\n"
                + "            for (String side : SIDECARS) {\n"
                + "                java.nio.file.Path p = lib.getParent().resolve(side);\n"
                + "                if (java.nio.file.Files.exists(p)) System.load(p.toString());\n"
                + "            }\n"
                + "            System.load(lib.toString());\n"
                + "        } else {\n"
                + "            loadFromJar();\n"
                + "        }\n"
                + "        int abi = nativeAbiVersion();\n"
                + "        if (abi != ABI_VERSION) {\n"
                + "            throw new IllegalStateException(\"native library \" + LIBRARY + \" has ABI version \" + Integer.toUnsignedString(abi)\n"
                + "                    + \" but this binding was generated for \" + ABI_VERSION + \"; regenerate the bindings from the same spec\");\n"
                + "        }\n"
                + "        int status = nativeInit();\n"
                + "        if (status != 0) {\n"
                + "            throw new IllegalStateException(\"Lean runtime failed to initialise (status \" + status + \")\");\n"
                + "        }\n"
                + "    }\n\n"
                + "    /**\n"
                + "     * Extracts the bundled runtime and the JNI library into a cache directory keyed by library, ABI version and\n"
                + "     * platform, so the files are written once and later JVMs reuse them. Each file is written to a temporary name\n"
                + "     * and moved into place, so a finished file is never half-written.\n"
                + "     */\n"
                + "    private static void loadFromJar() {\n"
                + "        try {\n"
                + "            java.nio.file.Path dir = java.nio.file.Paths.get(System.getProperty(\"java.io.tmpdir\"), \"gatekeeper\",\n"
                + "                    LIBRARY + \"-\" + Integer.toUnsignedString(ABI_VERSION) + \"-\" + platform());\n"
                + "            java.nio.file.Files.createDirectories(dir);"
                + "            for (String side : SIDECARS) {\n"
                + "                java.nio.file.Path p = extract(side, dir);\n"
                + "                if (p != null) System.load(p.toString());\n"
                + "            }\n"
                + "            java.nio.file.Path main = extract(System.mapLibraryName(LIBRARY), dir);\n"
                + "            if (main == null) {\n"
                + "                System.loadLibrary(LIBRARY);\n"
                + "            } else {\n"
                + "                System.load(main.toString());\n"
                + "            }\n"
                + "        } catch (java.io.IOException e) {\n"
                + "            throw new IllegalStateException(\"cannot extract the bundled native library for \" + platform(), e);\n"
                + "        }\n"
                + "    }\n\n"
                + "    /**\n"
                + "     * Copies one bundled file into {@code dir} unless a copy is already there; returns null when this platform\n"
                + "     * does not bundle it. An existing copy is kept, since it may be loaded by another JVM (Windows locks it).\n"
                + "     */\n"
                + "    private static java.nio.file.Path extract(String name, java.nio.file.Path dir) throws java.io.IOException {\n"
                + "        java.nio.file.Path out = dir.resolve(name);\n"
                + "        if (java.nio.file.Files.exists(out)) return out;\n"
                + "        try (java.io.InputStream in = " + bridge + ".class.getResourceAsStream(\"/META-INF/native/\" + platform() + \"/\" + name)) {\n"
                + "            if (in == null) return null;\n"
                + "            java.nio.file.Path tmp = java.nio.file.Files.createTempFile(dir, name, \".tmp\");\n"
                + "            try {\n"
                + "                java.nio.file.Files.copy(in, tmp, java.nio.file.StandardCopyOption.REPLACE_EXISTING);\n"
                + "                java.nio.file.Files.move(tmp, out, java.nio.file.StandardCopyOption.ATOMIC_MOVE);\n"
                + "            } catch (java.nio.file.FileAlreadyExistsException | java.nio.file.AccessDeniedException e) {\n"
                + "                // Another JVM put the same file in place first; use it.\n"
                + "                java.nio.file.Files.deleteIfExists(tmp);\n"
                + "            } finally {\n"
                + "                java.nio.file.Files.deleteIfExists(tmp);\n"
                + "            }\n"
                + "            return out;\n"
                + "        }\n"
                + "    }\n\n"
                + "    private static String platform() {\n"
                + "        String os = System.getProperty(\"os.name\").toLowerCase(java.util.Locale.ROOT);\n"
                + "        String name = os.contains(\"win\") ? \"win\" : os.contains(\"mac\") ? \"osx\" : \"linux\";\n"
                + "        String arch = System.getProperty(\"os.arch\");\n"
                + "        String cpu = (arch.equals(\"amd64\") || arch.equals(\"x86_64\")) ? \"x64\"\n"
                + "                : (arch.equals(\"aarch64\") || arch.equals(\"arm64\")) ? \"arm64\" : arch;\n"
                + "        return name + \"-\" + cpu;\n"
                + "    }\n\n"
                + "    static native int nativeAbiVersion();\n\n"
                + "    static native int nativeInit();\n\n"
                + "    static native long[] nativeStep(" + nativeParams + ", int event, long qty);\n"
                + "}\n";
    }

    // ---- test sources ----

    private String traceTest(Path traces) {
        StringBuilder fieldCases = new StringBuilder();
        for (Ir.Field f : ir.state()) {
            String value = f.isEnum() ? "s." + f.name() + "().name()" : "String.valueOf(s." + f.name() + "())";
            fieldCases.append("            case ").append(Naming.stringLiteral(f.name())).append(" -> ").append(value).append(";\n");
        }
        StringBuilder argCases = new StringBuilder();
        for (Ir.Event e : ir.events()) {
            String constant = Naming.upperSnake(e.name());
            if (e.params().isEmpty()) {
                argCases.append("            case ").append(constant).append(" -> new long[0];\n");
            } else {
                Ir.Param p = e.params().get(0);
                argCases.append("            case ").append(constant).append(" -> new long[] { number(params, ")
                        .append(Naming.stringLiteral(p.name())).append(") };\n");
            }
        }
        return header()
                + "import static org.junit.jupiter.api.Assertions.assertEquals;\n\n"
                + "import java.nio.file.Files;\n"
                + "import java.nio.file.Path;\n"
                + "import java.util.List;\n"
                + "import java.util.Map;\n"
                + "import java.util.stream.Stream;\n"
                + "import org.junit.jupiter.api.DynamicTest;\n"
                + "import org.junit.jupiter.api.TestFactory;\n\n"
                + "/**\n"
                + " * Replays every trace file through the generated API. Generated from {@code spec/traces}; a step\n"
                + " * whose result or state differs from the trace fails with the expected and actual values.\n"
                + " * Override the directory with -Dgatekeeper.traces=&lt;dir&gt;.\n"
                + " */\n"
                + "class " + prefix + "TraceTest {\n"
                + "    @TestFactory\n"
                + "    Stream<DynamicTest> traces() throws Exception {\n"
                + "        Path dir = Path.of(System.getProperty(\"gatekeeper.traces\", " + Naming.stringLiteral(traces.toString()) + "));\n"
                + "        List<Path> files;\n"
                + "        try (Stream<Path> s = Files.list(dir)) {\n"
                + "            files = s.filter(p -> p.toString().endsWith(\".json\")).sorted().toList();\n"
                + "        }\n"
                + "        if (files.isEmpty()) throw new IllegalStateException(\"no trace files in \" + dir);\n"
                + "        return files.stream().map(p -> DynamicTest.dynamicTest(p.getFileName().toString(), () -> replay(p)));\n"
                + "    }\n\n"
                + "    private static void replay(Path file) throws Exception {\n"
                + "        Map<String, Object> trace = GkJson.object(GkJson.parse(Files.readString(file)));\n"
                + "        List<Object> steps = GkJson.list(trace.get(\"steps\"));\n"
                + "        " + prefix + "State current = " + prefix + ".initial();\n"
                + "        for (int i = 0; i < steps.size(); i++) {\n"
                + "            Map<String, Object> step = GkJson.object(steps.get(i));\n"
                + "            String event = (String) step.get(\"event\");\n"
                + "            String where = file.getFileName() + \" step \" + i + \" (\" + event + \")\";\n"
                + "            " + prefix + "Event e = " + prefix + "Event.fromSpecName(event);\n"
                + "            Map<String, Object> expect = GkJson.object(step.get(\"expect\"));\n"
                + "            " + prefix + "Result result = " + prefix + ".apply(current, e, args(e, GkJson.object(step.get(\"params\"))));\n"
                + "            String actual = result instanceof " + prefix + "Result.Applied ? \"Applied\" : \"Rejected\";\n"
                + "            assertEquals(expect.get(\"result\"), actual, where + \": result\");\n"
                + "            if (result instanceof " + prefix + "Result.Applied applied) current = applied.next();\n"
                + "            for (Map.Entry<String, Object> kv : GkJson.object(expect.get(\"state\")).entrySet()) {\n"
                + "                assertEquals(String.valueOf(kv.getValue()), field(current, kv.getKey()), where + \": state.\" + kv.getKey());\n"
                + "            }\n"
                + "        }\n"
                + "    }\n\n"
                + "    private static long[] args(" + prefix + "Event e, Map<String, Object> params) {\n"
                + "        return switch (e) {\n"
                + argCases
                + "        };\n"
                + "    }\n\n"
                + "    private static long number(Map<String, Object> params, String name) {\n"
                + "        return ((Number) params.get(name)).longValue();\n"
                + "    }\n\n"
                + "    private static String field(" + prefix + "State s, String key) {\n"
                + "        return switch (key) {\n"
                + fieldCases
                + "            default -> throw new IllegalArgumentException(\"unknown state field: \" + key);\n"
                + "        };\n"
                + "    }\n"
                + "}\n";
    }

    // ---- helpers ----

    private String header() {
        return "// GENERATED by gatekeeper-maven-plugin from spec " + ir.spec() + " (ABI " + ir.abiVersion() + "). Do not edit.\n"
                + (pkg.isEmpty() ? "" : "package " + pkg + ";\n\n");
    }

    private static void write(Path file, String text) throws IOException {
        Files.writeString(file, text, StandardCharsets.UTF_8);
    }

    static String resource(String name) throws IOException {
        try (InputStream in = JavaSources.class.getClassLoader().getResourceAsStream(name)) {
            if (in == null) throw new IOException("missing plugin resource " + name);
            return new String(in.readAllBytes(), StandardCharsets.UTF_8);
        }
    }
}
