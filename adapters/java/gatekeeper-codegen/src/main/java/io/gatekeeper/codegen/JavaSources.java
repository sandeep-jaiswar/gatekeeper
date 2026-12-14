package io.gatekeeper.codegen;

import io.gatekeeper.codegen.Ir.EnumType;
import io.gatekeeper.codegen.Ir.Event;
import io.gatekeeper.codegen.Ir.Field;
import io.gatekeeper.codegen.Ir.Kind;
import io.gatekeeper.codegen.Ir.Param;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.stream.Collectors;

/**
 * Writes the main Java sources for one spec: one enum per spec enum, the state record, the sealed event
 * interface, the result record, the model interface the team implements, the package-private JNI bridge,
 * and a native-backed model. Every file is a pure function of the IR and the config, so output is deterministic.
 */
final class JavaSources {
    private final Ir ir;
    private final GenConfig cfg;
    private final Names n;

    JavaSources(Ir ir, GenConfig cfg, Names n) {
        this.ir = ir;
        this.cfg = cfg;
        this.n = n;
        Set<String> idents = new HashSet<>();
        for (Field f : ir.fields()) {
            if (!idents.add(fieldIdent(f))) {
                throw new IllegalArgumentException("fields '" + f.name() + "' and another field map to the same Java name");
            }
        }
        for (Event e : ir.events()) {
            if (!Names.TYPE.matcher(eventClass(e)).matches() || eventClass(e).isEmpty()) {
                throw new IllegalArgumentException("event '" + e.name() + "' does not map to a valid Java type name");
            }
        }
    }

    /** The bridge's fully qualified name; the JNI symbols are derived from it. */
    String bridgeFqn() {
        return cfg.javaPackage() + "." + n.bridge();
    }

    void write(Path javaRoot) throws IOException {
        Path dir = javaRoot.resolve(cfg.javaPackage().replace('.', '/'));
        Files.createDirectories(dir);
        for (EnumType e : ir.enums()) {
            put(dir.resolve(e.name() + ".java"), enumSource(e));
        }
        put(dir.resolve(n.state() + ".java"), stateSource());
        put(dir.resolve(n.event() + ".java"), eventSource());
        put(dir.resolve(n.result() + ".java"), resultSource());
        put(dir.resolve(n.model() + ".java"), modelSource());
        put(dir.resolve(n.bridge() + ".java"), bridgeSource());
        put(dir.resolve(n.nativeModel() + ".java"), nativeModelSource());
    }

    static void put(Path file, String text) throws IOException {
        Files.writeString(file, text, StandardCharsets.UTF_8);
    }

    // ---- naming helpers -------------------------------------------------------------------------

    String fieldIdent(Field f) {
        return Naming.javaIdent(f.name());
    }

    String paramIdent(Param p) {
        return Naming.javaIdent(p.name());
    }

    String eventClass(Event e) {
        return Naming.pascal(e.name());
    }

    static String javaType(Kind kind, String enumName) {
        return switch (kind) {
            case INT -> "long";
            case BOOL -> "boolean";
            case ENUM -> enumName;
        };
    }

    static String literal(long v) {
        return v + "L";
    }

    private static final String BRIDGE_IMPORTS = """
            import java.io.BufferedReader;
            import java.io.FileNotFoundException;
            import java.io.IOException;
            import java.io.InputStream;
            import java.io.InputStreamReader;
            import java.io.UncheckedIOException;
            import java.nio.charset.StandardCharsets;
            import java.net.JarURLConnection;
            import java.net.URL;
            import java.net.URLConnection;
            import java.nio.channels.FileChannel;
            import java.nio.channels.FileLock;
            import java.nio.channels.OverlappingFileLockException;
            import java.nio.file.Files;
            import java.nio.file.Path;
            import java.nio.file.StandardCopyOption;
            import java.nio.file.StandardOpenOption;
            import java.security.MessageDigest;
            import java.security.NoSuchAlgorithmException;
            import java.util.ArrayList;
            import java.util.Comparator;
            import java.util.HashMap;
            import java.util.HexFormat;
            import java.util.List;
            import java.util.Map;
            import java.util.jar.JarEntry;
            import java.util.Locale;
            import java.util.regex.Pattern;
            import java.util.stream.Stream;

            """;

    String pkg() {
        return "package " + cfg.javaPackage() + ";\n\n";
    }

    static String render(String template, Map<String, String> values) {
        return Naming.render(template, values);
    }

    private static Map<String, String> m(String... kv) {
        Map<String, String> out = new java.util.LinkedHashMap<>();
        for (int i = 0; i < kv.length; i += 2) out.put(kv[i], kv[i + 1]);
        return out;
    }

    // ---- generated files ------------------------------------------------------------------------

    String enumSource(EnumType e) {
        String members = e.members().stream().collect(Collectors.joining(",\n    "));
        return pkg() + render("""
                /** A member of the spec enum {{enum}}. Trace files name members as these constants. Generated; do not edit. */
                public enum {{enum}} {
                    {{members}}
                }
                """, m("enum", e.name(), "members", members));
    }

    String stateSource() {
        List<String> comps = new ArrayList<>();
        List<String> checks = new ArrayList<>();
        for (Field f : ir.fields()) {
            comps.add("    " + javaType(f.kind(), f.enumName()) + " " + fieldIdent(f));
            switch (f.kind()) {
                case ENUM -> checks.add("        Objects.requireNonNull(" + fieldIdent(f) + ", " + Naming.stringLiteral(f.name()) + ");");
                case INT -> checks.add("        checkRange(" + Naming.stringLiteral(f.name()) + ", " + fieldIdent(f)
                        + ", " + literal(f.min()) + ", " + literal(f.max()) + ");");
                case BOOL -> { }
            }
        }
        return pkg() + render("""
                import java.util.Objects;

                /**
                 * The state of the spec: one component per field, in slot sequence. A record is always within its declared
                 * bounds: an out-of-range int throws IllegalArgumentException when it is constructed. Generated; do not edit.
                 */
                public record {{state}}(
                {{components}}) {

                    public {{state}} {
                {{checks}}
                    }

                    private static void checkRange(String field, long value, long min, long max) {
                        if (value < min || value > max) {
                            throw new IllegalArgumentException("state field " + field + " = " + value
                                    + " is outside [" + min + ", " + max + "]");
                        }
                    }
                }
                """, m("state", n.state(), "components", String.join(",\n", comps),
                "checks", checks.isEmpty() ? "" : String.join("\n", checks)));
    }

    String eventSource() {
        List<String> permits = new ArrayList<>();
        List<String> records = new ArrayList<>();
        int index = 0;
        for (Event e : ir.events()) {
            permits.add(n.event() + "." + eventClass(e));
            List<String> comps = new ArrayList<>();
            for (Param p : e.params()) {
                comps.add(javaType(p.kind(), p.enumName()) + " " + paramIdent(p));
            }
            records.add("    /** Event " + e.name() + ", index " + index++ + ". */\n    record " + eventClass(e)
                    + "(" + String.join(", ", comps) + ") implements " + n.event() + " {}");
        }
        return pkg() + render("""
                /** The events of the spec, one record per event. Generated; do not edit. */
                public sealed interface {{event}} permits {{permits}} {
                {{records}}
                }
                """, m("event", n.event(), "permits", String.join(", ", permits),
                "records", String.join("\n\n", records)));
    }

    String resultSource() {
        return pkg() + render("""
                /** The outcome of one step: whether the transition applied, and the state after it. Generated; do not edit. */
                public record {{result}}(boolean applied, {{state}} state) {}
                """, m("result", n.result(), "state", n.state()));
    }

    String modelSource() {
        return pkg() + render("""
                /**
                 * The model the team implements. It is the production code under test: a pure state machine over
                 * {{state}}, driven by {{event}} values. Generated; do not edit (write the implementation elsewhere).
                 *
                 * <ul>
                 *   <li>{@link #initial()} is the state before any event.</li>
                 *   <li>{@link #apply} runs one event. Out-of-range parameters and events with no enabled transition
                 *       are not errors: they return applied = false and leave the state unchanged.</li>
                 *   <li>{@link #snapshot()} is the current state.</li>
                 * </ul>
                 */
                public interface {{model}} {
                    {{state}} initial();

                    {{result}} apply({{event}} event);

                    {{state}} snapshot();
                }
                """, m("model", n.model(), "state", n.state(), "event", n.event(), "result", n.result()));
    }

    String bridgeSource() {
        List<String> indexCases = new ArrayList<>();
        List<String> paramCases = new ArrayList<>();
        List<String> mins = new ArrayList<>();
        List<String> maxs = new ArrayList<>();
        int index = 0;
        for (Event e : ir.events()) {
            String cls = n.event() + "." + eventClass(e);
            indexCases.add("            case " + cls + " e -> " + index + ";");
            List<String> args = new ArrayList<>();
            List<String> lo = new ArrayList<>();
            List<String> hi = new ArrayList<>();
            for (Param p : e.params()) {
                String acc = "e." + paramIdent(p) + "()";
                args.add(switch (p.kind()) {
                    case INT -> acc;
                    case BOOL -> "(" + acc + " ? 1L : 0L)";
                    case ENUM -> acc + ".ordinal()";
                });
                lo.add(literal(p.min()));
                hi.add(literal(p.max()));
            }
            paramCases.add("            case " + cls + " e -> " + (args.isEmpty() ? "new long[0];"
                    : "new long[] { " + String.join(", ", args) + " };"));
            mins.add(lo.isEmpty() ? "{}" : "{ " + String.join(", ", lo) + " }");
            maxs.add(hi.isEmpty() ? "{}" : "{ " + String.join(", ", hi) + " }");
            index++;
        }

        List<String> encode = new ArrayList<>();
        List<String> decode = new ArrayList<>();
        for (int i = 0; i < ir.fields().size(); i++) {
            Field f = ir.fields().get(i);
            String acc = "s." + fieldIdent(f) + "()";
            switch (f.kind()) {
                case INT -> { encode.add(acc); decode.add("v[" + i + "]"); }
                case BOOL -> { encode.add("(" + acc + " ? 1L : 0L)"); decode.add("v[" + i + "] != 0"); }
                case ENUM -> {
                    encode.add(acc + ".ordinal()");
                    decode.add(f.enumName() + ".values()[(int) v[" + i + "]]");
                }
            }
        }

        return pkg() + BRIDGE_IMPORTS + render("""
                /**
                 * Package-private JNI bridge over the generated C ABI (the {{prefix}}_step entry point). Values cross as
                 * int64 arrays in slot sequence; enums are ordinals and bools are 0 or 1. Generated; do not edit.
                 */
                final class {{bridge}} {
                    static final long ABI_VERSION = {{abi}};
                    static final int STATE_SLOTS = {{slots}};
                    private static final String LIBRARY = {{library}};
                    private static final String MANIFEST = "SHA256SUMS";
                    private static final String LOAD_ORDER = "gatekeeper-natives.txt";
                    private static final long[][] PARAM_MIN = { {{mins}} };
                    private static final long[][] PARAM_MAX = { {{maxs}} };
                    private static volatile boolean loaded;

                    private {{bridge}}() {}

                    /**
                     * Loads the native library once: from META-INF/native/{os}-{arch}/ when bundled, else from
                     * java.library.path. Refuses a library whose ABI version differs from the IR, then runs init.
                     */
                    static synchronized void load() {
                        if (loaded) return;
                        String file = System.mapLibraryName(LIBRARY);
                        String dir = "META-INF/native/" + platform() + "/";
                        if ({{bridge}}.class.getClassLoader().getResource(dir + file) != null) {
                            loadBundled(dir, file);
                        } else {
                            System.loadLibrary(LIBRARY);
                        }
                        long abi = Integer.toUnsignedLong(nativeAbiVersion());
                        if (abi != ABI_VERSION) {
                            throw new IllegalStateException("gatekeeper ABI mismatch: library " + file + " reports 0x"
                                    + Long.toHexString(abi) + " but the spec IR is 0x" + Long.toHexString(ABI_VERSION)
                                    + "; rebuild the native library from the same spec");
                        }
                        int rc = nativeInit();
                        if (rc != 0) throw new IllegalStateException("gatekeeper native init failed with " + rc);
                        loaded = true;
                    }

                    /** One step through the native model. Parameters outside their range give applied = false without a call. */
                    static {{result}} step({{state}} state, {{event}} event) {
                        int index = indexOf(event);
                        long[] params = paramsOf(event);
                        for (int i = 0; i < params.length; i++) {
                            if (params[i] < PARAM_MIN[index][i] || params[i] > PARAM_MAX[index][i]) {
                                return new {{result}}(false, state);
                            }
                        }
                        load();
                        long[] out = new long[STATE_SLOTS + 1];
                        int rc = nativeStep(encode(state), index, params, out);
                        switch (rc) {
                            case 0 -> { }
                            case -1 -> throw new IllegalArgumentException("native step: invalid event index " + index);
                            case -2 -> throw new IllegalArgumentException("native step: input state out of bounds");
                            case -3 -> throw new IllegalStateException("native step: a result is out of bounds (spec error)");
                            case -4 -> throw new IllegalStateException("native step: two equal-priority transitions enabled (spec error)");
                            default -> throw new IllegalStateException("native step failed with " + rc);
                        }
                        return new {{result}}(out[0] != 0, decode(out));
                    }

                    static int indexOf({{event}} event) {
                        return switch (event) {
                {{indexCases}}
                        };
                    }

                    static long[] paramsOf({{event}} event) {
                        return switch (event) {
                {{paramCases}}
                        };
                    }

                    static long[] encode({{state}} s) {
                        return new long[] { {{encode}} };
                    }

                    static {{state}} decode(long[] v) {
                        return new {{state}}({{decode}});
                    }

                    /**
                     * Copies the bundled libraries into a cache directory keyed by a SHA-256 digest of their contents, then
                     * loads them in order: the runtime first, since the JNI library links against it. A changed runtime,
                     * even one with the same size, gets a new directory, so a stale entry is never reused. A directory
                     * becomes visible only by one atomic move from a private temporary directory, so two JVMs starting
                     * together never see a partial copy. Each copied file is checked against its digest before the move.
                     * A per-library lock file is held shared from before the completeness check until the last
                     * System.load, so cleanup in another JVM never deletes an entry that is being loaded.
                     */
                    private static void loadBundled(String dir, String file) {
                        ClassLoader cl = {{bridge}}.class.getClassLoader();
                        List<String> names = loadOrder(cl, dir, file);
                        Map<String, String> digests = digests(cl, dir, file, names);
                        Path base = Path.of(System.getProperty("java.io.tmpdir"), "gatekeeper-native");
                        Path root = base.resolve(LIBRARY + "-" + fingerprint(names, digests));
                        Path lock = base.resolve(LIBRARY + ".lock");
                        try {
                            Files.createDirectories(base);
                            try (FileChannel ch = FileChannel.open(lock, StandardOpenOption.CREATE, StandardOpenOption.READ,
                                    StandardOpenOption.WRITE)) {
                                tidy(ch, base, root);
                                try (FileLock held = sharedLock(ch)) {
                                    if (!complete(root, cl, dir, names)) populate(base, root, cl, dir, names, digests);
                                    for (String n : names) System.load(root.resolve(n).toAbsolutePath().toString());
                                }
                            }
                        } catch (IOException e) {
                            throw new UncheckedIOException("cannot cache the bundled native libraries in " + root, e);
                        }
                    }

                    /**
                     * Removes other versions only when no JVM holds this library's lock, that is, no JVM is between its
                     * completeness check and its last System.load. If another JVM holds it, cleanup is skipped and a
                     * later start tries again.
                     */
                    private static void tidy(FileChannel ch, Path base, Path keep) {
                        FileLock exclusive;
                        try {
                            exclusive = ch.tryLock();
                        } catch (IOException | OverlappingFileLockException e) {
                            return;
                        }
                        if (exclusive == null) return;
                        try {
                            removeOtherVersions(base, keep);
                        } finally {
                            try {
                                exclusive.release();
                            } catch (IOException ignored) {
                                // The lock is released when the channel closes.
                            }
                        }
                    }

                    /** A shared lock on the library's lock file, or null when this JVM already holds an overlapping lock. */
                    private static FileLock sharedLock(FileChannel ch) throws IOException {
                        try {
                            return ch.lock(0L, Long.MAX_VALUE, true);
                        } catch (OverlappingFileLockException e) {
                            return null;
                        }
                    }

                    private static void populate(Path base, Path root, ClassLoader cl, String dir, List<String> names,
                            Map<String, String> digests) throws IOException {
                        Files.createDirectories(base);
                        Path tmp = Files.createTempDirectory(base, root.getFileName() + ".tmp-");
                        try {
                            for (String n : names) {
                                copyBundled(cl, dir + n, tmp.resolve(n));
                                if (!sha256(Files.newInputStream(tmp.resolve(n))).equals(digests.get(n))) {
                                    throw new IllegalStateException("bundled " + n + " does not match its digest in " + dir
                                            + MANIFEST + "; rebuild the jar");
                                }
                            }
                            // An incomplete root can only come from outside damage: moves are atomic. Remove it first.
                            if (Files.exists(root) && !complete(root, cl, dir, names)) deleteTree(root);
                            try {
                                Files.move(tmp, root, StandardCopyOption.ATOMIC_MOVE);
                            } catch (IOException raced) {
                                // Another JVM moved its complete copy into place first. It is checked below.
                            }
                        } finally {
                            deleteTree(tmp);
                        }
                        if (!complete(root, cl, dir, names)) {
                            throw new IllegalStateException("gatekeeper native cache " + root + " is incomplete");
                        }
                    }

                    /** True when every file is present with the length of its bundled copy. */
                    private static boolean complete(Path root, ClassLoader cl, String dir, List<String> names) throws IOException {
                        for (String n : names) {
                            Path p = root.resolve(n);
                            if (!Files.isRegularFile(p) || Files.size(p) != sizeOf(cl, dir + n)) return false;
                        }
                        return true;
                    }

                    /**
                     * The SHA-256 of each bundled file, from the {@code SHA256SUMS} manifest that packaging writes. Without
                     * a manifest, each file is read once and digested here. The result is the same either way, so a jar
                     * with or without a manifest shares a cache entry.
                     */
                    private static Map<String, String> digests(ClassLoader cl, String dir, String file, List<String> names) {
                        Map<String, String> out = new HashMap<>();
                        try (InputStream manifest = manifestOf(cl, dir, file)) {
                            if (manifest == null) {
                                for (String n : names) out.put(n, digestOf(cl, dir + n));
                                return out;
                            }
                            try (BufferedReader r = new BufferedReader(new InputStreamReader(manifest, StandardCharsets.UTF_8))) {
                                for (String line; (line = r.readLine()) != null; ) {
                                    // Both sha256sum record forms: "hex  name" (text mode) and "hex *name" (binary mode).
                                    int sep = line.indexOf(' ');
                                    if (sep > 0 && sep + 2 <= line.length()) {
                                        out.put(line.substring(sep + 2), line.substring(0, sep).toLowerCase(Locale.ROOT));
                                    }
                                }
                            }
                        } catch (IOException e) {
                            throw new UncheckedIOException("cannot read " + dir + MANIFEST, e);
                        }
                        for (String n : names) {
                            if (!out.containsKey(n)) throw new IllegalStateException(dir + MANIFEST + " does not list " + n);
                        }
                        return out;
                    }

                    /**
                     * The manifest beside the selected JNI library, resolved from that library's own URL, so it always comes
                     * from the same bundle. Null when that bundle has none.
                     */
                    private static InputStream manifestOf(ClassLoader cl, String dir, String file) throws IOException {
                        return siblingOf(cl, dir, file, MANIFEST);
                    }

                    /** A file bundled beside the selected JNI library, resolved from that library's own URL. Null when absent. */
                    private static InputStream siblingOf(ClassLoader cl, String dir, String file, String name) throws IOException {
                        URL library = cl.getResource(dir + file);
                        if (library == null) return null;
                        try {
                            return new URL(library, name).openStream();
                        } catch (FileNotFoundException e) {
                            return null;
                        }
                    }

                    /** SHA-256 over each bundled file's name and digest, as a 32-character hex string. */
                    private static String fingerprint(List<String> names, Map<String, String> digests) {
                        try {
                            MessageDigest md = MessageDigest.getInstance("SHA-256");
                            for (String n : names) {
                                md.update((n + ":" + digests.get(n) + "\\n").getBytes(StandardCharsets.UTF_8));
                            }
                            return HexFormat.of().formatHex(md.digest()).substring(0, 32);
                        } catch (NoSuchAlgorithmException e) {
                            throw new IllegalStateException("SHA-256 is not available", e);
                        }
                    }

                    /** SHA-256 of a bundled resource's content, as hex. The whole resource is read. */
                    private static String digestOf(ClassLoader cl, String resource) {
                        try (InputStream in = openBundled(cl, resource)) {
                            return sha256(in);
                        } catch (IOException e) {
                            throw new UncheckedIOException("cannot read bundled " + resource, e);
                        }
                    }

                    /** SHA-256 of a stream's bytes, as lowercase hex. Closes the stream. */
                    private static String sha256(InputStream in) throws IOException {
                        try (in) {
                            MessageDigest md = MessageDigest.getInstance("SHA-256");
                            byte[] buf = new byte[1 << 16];
                            for (int r; (r = in.read(buf)) >= 0; ) md.update(buf, 0, r);
                            return HexFormat.of().formatHex(md.digest());
                        } catch (NoSuchAlgorithmException e) {
                            throw new IllegalStateException("SHA-256 is not available", e);
                        }
                    }

                    /**
                     * Length of a bundled resource. A jar entry carries it, so nothing is read; any other resource is
                     * read once to count it.
                     */
                    private static long sizeOf(ClassLoader cl, String resource) {
                        URL url = cl.getResource(resource);
                        if (url == null) throw new IllegalStateException("missing bundled " + resource);
                        try {
                            URLConnection c = url.openConnection();
                            if (c instanceof JarURLConnection j) {
                                JarEntry e = j.getJarEntry();
                                if (e.getSize() >= 0) return e.getSize();
                            }
                            long length = 0;
                            try (InputStream in = c.getInputStream()) {
                                byte[] buf = new byte[1 << 16];
                                for (int r; (r = in.read(buf)) >= 0; ) length += r;
                            }
                            return length;
                        } catch (IOException e) {
                            throw new UncheckedIOException("cannot read " + resource, e);
                        }
                    }

                    private static InputStream openBundled(ClassLoader cl, String resource) throws IOException {
                        InputStream in = cl.getResourceAsStream(resource);
                        if (in == null) throw new IllegalStateException("missing bundled " + resource);
                        return in;
                    }

                    private static void copyBundled(ClassLoader cl, String resource, Path target) throws IOException {
                        try (InputStream in = cl.getResourceAsStream(resource)) {
                            if (in == null) throw new IllegalStateException("missing bundled " + resource);
                            Files.copy(in, target);
                        }
                    }

                    /**
                     * Best-effort cleanup, run only while no JVM holds this library's lock: removes cache entries of other
                     * versions of this library and abandoned temporary directories older than an hour. Names must match
                     * this library exactly, so another library's entries are left alone. An entry that cannot be checked
                     * or deleted is skipped. A runtime another JVM still has loaded may not delete on Windows; the next
                     * start removes it.
                     */
                    private static void removeOtherVersions(Path base, Path keep) {
                        if (!Files.isDirectory(base)) return;
                        String version = Pattern.quote(LIBRARY) + "-[0-9a-f]{32}";
                        String temporary = version + Pattern.quote(".tmp-") + ".+";
                        long hourAgo = System.currentTimeMillis() - 3_600_000L;
                        try (Stream<Path> entries = Files.list(base)) {
                            for (Path p : entries.toList()) {
                                if (p.equals(keep)) continue;
                                try {
                                    String name = p.getFileName().toString();
                                    if (name.matches(version)) {
                                        deleteTree(p);
                                    } else if (name.matches(temporary) && Files.getLastModifiedTime(p).toMillis() < hourAgo) {
                                        deleteTree(p);
                                    }
                                } catch (IOException ignored) {
                                    // Removed by someone else, or not readable: skip it.
                                }
                            }
                        } catch (IOException ignored) {
                            // The directory cannot be listed: cleanup is best-effort, so the load goes on.
                        }
                    }

                    private static void deleteTree(Path p) {
                        if (!Files.exists(p)) return;
                        try (Stream<Path> walk = Files.walk(p)) {
                            walk.sorted(Comparator.reverseOrder()).forEach(q -> q.toFile().delete());
                        } catch (IOException ignored) {
                            // A leftover temporary directory is harmless; the next load writes a new one.
                        }
                    }

                    /**
                     * The libraries to load, in load order, from the {@code gatekeeper-natives.txt} that the native build
                     * writes from the built library's dependency graph (native/write-manifest.sh). The selected JNI library
                     * must be the last entry. The file is read from beside that library's own URL, so it always comes from
                     * the same bundle.
                     */
                    private static List<String> loadOrder(ClassLoader cl, String dir, String file) {
                        List<String> names = new ArrayList<>();
                        try (InputStream in = siblingOf(cl, dir, file, LOAD_ORDER)) {
                            if (in == null) {
                                throw new IllegalStateException(dir + LOAD_ORDER + " is missing; rebuild the native library "
                                        + "with native/build-jni.sh and bundle the file with it");
                            }
                            try (BufferedReader r = new BufferedReader(new InputStreamReader(in, StandardCharsets.UTF_8))) {
                                for (String line; (line = r.readLine()) != null; ) {
                                    String n = line.trim();
                                    if (!n.isEmpty() && !n.startsWith("#")) names.add(n);
                                }
                            }
                        } catch (IOException e) {
                            throw new UncheckedIOException("cannot read " + dir + LOAD_ORDER, e);
                        }
                        if (names.isEmpty() || !names.get(names.size() - 1).equals(file)) {
                            throw new IllegalStateException(dir + LOAD_ORDER + " must end with " + file + ", but lists " + names);
                        }
                        for (String n : names) {
                            if (cl.getResource(dir + n) == null) {
                                throw new IllegalStateException(dir + LOAD_ORDER + " lists " + n + ", which is not bundled");
                            }
                        }
                        return names;
                    }

                    private static String platform() {
                        String os = System.getProperty("os.name", "").toLowerCase(Locale.ROOT);
                        String arch = System.getProperty("os.arch", "");
                        String name = os.contains("win") ? "win" : os.contains("mac") ? "osx" : "linux";
                        String cpu = arch.equals("amd64") || arch.equals("x86_64") ? "x64"
                                : arch.equals("aarch64") || arch.equals("arm64") ? "arm64" : arch;
                        return name + "-" + cpu;
                    }

                    /**
                     * Entry point for the build's verify goal: loads the library exactly as the service does, so a
                     * missing or mismatched library fails here. Exits normally only when the library loads and its
                     * ABI version matches the IR.
                     */
                    public static void main(String[] args) {
                        load();
                        System.out.println("gatekeeper: " + LIBRARY + " loads with ABI 0x" + Long.toHexString(ABI_VERSION));
                    }

                    private static native int nativeAbiVersion();

                    private static native int nativeInit();

                    private static native int nativeStep(long[] state, int event, long[] params, long[] out);
                }
                """, m("prefix", ir.cPrefix(), "bridge", n.bridge(), "abi", literal(ir.abiVersion()),
                "slots", String.valueOf(ir.stateSlots()), "library", Naming.stringLiteral(n.nativeLibrary() + "_jni"),
                "mins", String.join(", ", mins), "maxs", String.join(", ", maxs),
                "result", n.result(), "state", n.state(), "event", n.event(),
                "indexCases", String.join("\n", indexCases), "paramCases", String.join("\n", paramCases),
                "encode", String.join(", ", encode), "decode", String.join(", ", decode)));
    }

    String nativeModelSource() {
        List<String> init = new ArrayList<>();
        for (Field f : ir.fields()) {
            init.add(switch (f.kind()) {
                case INT -> literal(f.initial());
                case BOOL -> f.initial() != 0 ? "true" : "false";
                case ENUM -> f.enumName() + "." + enumMember(f.enumName(), f.initial());
            });
        }
        return pkg() + render("""
                /**
                 * A {{model}} backed by the Lean-proved model through the native library. Use it to run the
                 * conformance test against the proved model, or as the reference implementation. Generated; do not edit.
                 */
                public final class {{nativeModel}} implements {{model}} {
                    private static final {{state}} INITIAL = new {{state}}({{initial}});
                    private {{state}} state;

                    public {{nativeModel}}() {
                        {{bridge}}.load();
                        state = INITIAL;
                    }

                    @Override
                    public {{state}} initial() {
                        return INITIAL;
                    }

                    @Override
                    public {{result}} apply({{event}} event) {
                        {{result}} result = {{bridge}}.step(state, event);
                        state = result.state();
                        return result;
                    }

                    @Override
                    public {{state}} snapshot() {
                        return state;
                    }
                }
                """, m("model", n.model(), "nativeModel", n.nativeModel(), "state", n.state(),
                "initial", String.join(", ", init), "bridge", n.bridge(), "result", n.result(), "event", n.event()));
    }

    private String enumMember(String enumName, long ordinal) {
        for (EnumType e : ir.enums()) {
            if (e.name().equals(enumName)) return e.members().get((int) ordinal);
        }
        throw new IllegalArgumentException("unknown enum " + enumName);
    }
}
