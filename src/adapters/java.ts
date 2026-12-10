// Java binding generator. Writes the generated enums, state record, result type, FFM loader and
// JUnit 5 trace harness for one spec. Every name, enum member and bound comes from the Spec.
import { mkdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { EnumType, IntType, Spec } from "../spec.js";
import { toPascal } from "../lean.js";

export const DEFAULT_JAVA_PACKAGE = "gatekeeper.generated";

const PACKAGE_RE = /^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)*$/;

// Spec spelling to Java constant: PartiallyFilled -> PARTIALLY_FILLED, filledQty -> FILLED_QTY.
const upperSnake = (s: string): string =>
  s
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/[-\s]+/g, "_")
    .toUpperCase();

interface Layout {
  exprs: string[];
  offsets: Record<string, number>;
  size: number;
  align: number;
}

// C struct layout with natural alignment, written as FFM struct members.
function layout(slots: { name: string; size: number; align: number; expr: string }[]): Layout {
  const exprs: string[] = [];
  const offsets: Record<string, number> = {};
  let off = 0;
  let align = 1;
  for (const s of slots) {
    align = Math.max(align, s.align);
    const pad = (s.align - (off % s.align)) % s.align;
    if (pad > 0) {
      exprs.push(`MemoryLayout.paddingLayout(${pad})`);
      off += pad;
    }
    offsets[s.name] = off;
    exprs.push(`${s.expr}.withName("${s.name}")`);
    off += s.size;
  }
  const tail = (align - (off % align)) % align;
  if (tail > 0) {
    exprs.push(`MemoryLayout.paddingLayout(${tail})`);
    off += tail;
  }
  return { exprs, offsets, size: off, align };
}

interface StateField {
  name: string;
  isEnum: boolean;
  min: bigint;
  max: bigint;
  initial: string; // Java expression
}

interface Model {
  pkg: string;
  source: string;
  cPrefix: string;
  statusName: string;
  eventName: string;
  stateName: string;
  resultName: string;
  lifecycleName: string;
  testName: string;
  statusField: string;
  members: { spec: string; java: string }[];
  events: { spec: string; java: string; param?: { name: string; min: bigint; max: bigint } }[];
  fields: StateField[];
  stateLayout: Layout;
  resultLayout: Layout;
  specName: string;
}

function buildModel(spec: Spec, pkg: string): Model {
  if (!PACKAGE_RE.test(pkg)) throw new Error(`invalid Java package name: ${pkg}`);

  const cSpec = spec.name.replace(/-/g, "_");
  const cPrefix = `gk_${cSpec}`;
  const lifecycleName = toPascal(spec.name);
  // Entity prefix for the generated names: order-lifecycle -> Order (OrderStatus, OrderEvent, ...).
  const entity = toPascal(spec.name.replace(/-lifecycle$/, "")) || lifecycleName;
  const statusField = spec.statusField;
  const statusName = `${entity}${toPascal(statusField)}`;
  const statusType = spec.types[spec.state[statusField].type] as EnumType;

  const members = statusType.members.map((m) => ({ spec: m, java: upperSnake(m) }));
  if (members.length > 256) throw new Error(`${spec.name}: ${statusName} has more than 256 members (uint8 ABI)`);
  assertUnique(members.map((m) => m.java), `${statusName} member`);

  const events = Object.entries(spec.events).map(([ev, params]) => {
    const entries = Object.entries(params);
    if (entries.length > 1)
      throw new Error(`event ${ev} has ${entries.length} parameters; the C ABI carries one quantity`);
    let param: { name: string; min: bigint; max: bigint } | undefined;
    if (entries.length === 1) {
      const [pname, tname] = entries[0];
      const td = spec.types[tname] as IntType;
      param = { name: pname, min: td.min, max: td.max };
    }
    return { spec: ev, java: upperSnake(ev), param };
  });
  assertUnique(events.map((e) => e.java), `${entity}Event constant`);

  const fields: StateField[] = Object.entries(spec.state).map(([name, s]) => {
    const td = spec.types[s.type];
    if (td.kind === "enum") {
      return {
        name,
        isEnum: true,
        min: 0n,
        max: 0n,
        initial: `${statusName}.${upperSnake(String(s.initial))}`,
      };
    }
    return { name, isEnum: false, min: td.min, max: td.max, initial: `${String(s.initial)}L` };
  });

  const stateLayout = layout(
    fields.map((f) =>
      f.isEnum
        ? { name: f.name, size: 1, align: 1, expr: "JAVA_BYTE" }
        : { name: f.name, size: 8, align: 8, expr: "JAVA_LONG" },
    ),
  );
  const resultLayout = layout([
    { name: "applied", size: 1, align: 1, expr: "JAVA_BYTE" },
    { name: "next", size: stateLayout.size, align: stateLayout.align, expr: "STATE_LAYOUT" },
  ]);

  return {
    pkg,
    source: basename(spec.file),
    cPrefix,
    statusName,
    eventName: `${entity}Event`,
    stateName: `${entity}State`,
    resultName: `${entity}Result`,
    lifecycleName,
    testName: `${lifecycleName}TraceTest`,
    statusField,
    members,
    events,
    fields,
    stateLayout,
    resultLayout,
    specName: spec.name,
  };
}

function assertUnique(names: string[], what: string): void {
  const seen = new Set<string>();
  for (const n of names) {
    if (seen.has(n)) throw new Error(`duplicate ${what}: ${n}`);
    seen.add(n);
  }
}

const header = (m: Model): string =>
  `// generated by gatekeeper, do not edit. Source: ${m.source}\npackage ${m.pkg};\n`;

function enumSource(m: Model, name: string, doc: string, constants: string[]): string {
  return `${header(m)}
/** ${doc} */
public enum ${name} {
${constants.map((c) => `    ${c}`).join(",\n")};
}
`;
}

function statusSource(m: Model): string {
  return enumSource(
    m,
    m.statusName,
    `Values of the ${m.statusField} field, in the spec's declared order. The ordinal is the C ABI index.`,
    m.members.map((x) => x.java),
  );
}

function eventSource(m: Model): string {
  return enumSource(
    m,
    m.eventName,
    "Events of the spec, in declared order. The ordinal is the C ABI event index.",
    m.events.map((e) => e.java),
  );
}

function stateSource(m: Model): string {
  const components = m.fields.map((f) => `${f.isEnum ? m.statusName : "long"} ${f.name}`).join(", ");
  const checks = m.fields
    .map((f) => {
      if (f.isEnum) return `        Objects.requireNonNull(${f.name}, "${f.name}");`;
      return `        if (${f.name} < ${f.min}L || ${f.name} > ${f.max}L) {
            throw new IllegalArgumentException("${f.name} must be in [${f.min}, ${f.max}], got " + ${f.name});
        }`;
    })
    .join("\n");
  return `${header(m)}
import java.util.Objects;

/** State of one machine instance. Construction rejects values outside the spec's bounds. */
public record ${m.stateName}(${components}) {
    public ${m.stateName} {
${checks}
    }
}
`;
}

function resultSource(m: Model): string {
  return `${header(m)}
/** Outcome of {@code ${m.lifecycleName}.apply}. */
public sealed interface ${m.resultName} permits ${m.resultName}.Applied, ${m.resultName}.Rejected {
    /** The event was applied; {@code next} is the new state. */
    record Applied(${m.stateName} next) implements ${m.resultName} {}

    /** The event was not applied; the state is unchanged. */
    record Rejected() implements ${m.resultName} {}
}
`;
}

function lifecycleSource(m: Model): string {
  const L = m.lifecycleName;
  const S = m.stateName;
  const E = m.eventName;
  const R = m.resultName;
  const offsetConsts = m.fields
    .map((f) => `    static final long STATE_${upperSnake(f.name)}_OFFSET = ${m.stateLayout.offsets[f.name]}L;`)
    .join("\n");
  const setLines = m.fields
    .map((f) =>
      f.isEnum
        ? `            in.set(JAVA_BYTE, STATE_${upperSnake(f.name)}_OFFSET, (byte) s.${f.name}().ordinal());`
        : `            in.set(JAVA_LONG, STATE_${upperSnake(f.name)}_OFFSET, s.${f.name}());`,
    )
    .join("\n");
  const decodeArgs = m.fields
    .map((f) =>
      f.isEnum
        ? `enumAt(seg, STATE_${upperSnake(f.name)}_OFFSET, ${m.statusName}.values())`
        : `seg.get(JAVA_LONG, STATE_${upperSnake(f.name)}_OFFSET)`,
    )
    .join(",\n                ");
  const quantityCases = m.events
    .map((e) =>
      e.param
        ? `            case ${e.java} -> requireRange(qty, ${e.param.min}L, ${e.param.max}L, "${e.spec}.${e.param.name}");`
        : `            case ${e.java} -> requireNoQuantity(e, qty);`,
    )
    .join("\n");
  const initial = m.fields.map((f) => f.initial).join(", ");

  return `${header(m)}
import java.lang.foreign.Arena;
import java.lang.foreign.FunctionDescriptor;
import java.lang.foreign.Linker;
import java.lang.foreign.MemoryLayout;
import java.lang.foreign.MemorySegment;
import java.lang.foreign.StructLayout;
import java.lang.foreign.SymbolLookup;
import java.lang.invoke.MethodHandle;
import java.nio.file.Path;
import java.util.Objects;

import static java.lang.foreign.ValueLayout.JAVA_BYTE;
import static java.lang.foreign.ValueLayout.JAVA_LONG;

/**
 * Applies ${m.specName} transitions through the Lean-compiled native library, C ABI prefix {@code ${m.cPrefix}}.
 *
 * <p>The library file is named by the system property {@code gatekeeper.library}, or passed to
 * {@link #load(Path)} before the first call. It is loaded and initialised once.
 * Run the JVM with {@code --enable-native-access=ALL-UNNAMED}.
 */
public final class ${L} {
    /** System property that names the native library file. */
    public static final String LIBRARY_PROPERTY = "gatekeeper.library";

    /** The spec's initial state. */
    public static final ${S} INITIAL = new ${S}(${initial});

    static final StructLayout STATE_LAYOUT = MemoryLayout.structLayout(
${m.stateLayout.exprs.map((e) => `            ${e}`).join(",\n")});
${offsetConsts}

    static final StructLayout RESULT_LAYOUT = MemoryLayout.structLayout(
${m.resultLayout.exprs.map((e) => `            ${e}`).join(",\n")});
    static final long RESULT_APPLIED_OFFSET = ${m.resultLayout.offsets["applied"]}L;
    static final long RESULT_NEXT_OFFSET = ${m.resultLayout.offsets["next"]}L;

    private record Natives(Path path, MethodHandle step) {}

    private static volatile Natives natives;

    private ${L}() {}

    /**
     * Loads the native library at {@code library} and calls {@code ${m.cPrefix}_init} once.
     * Loading the same path again does nothing; a different path is an error.
     */
    public static synchronized void load(Path library) {
        Objects.requireNonNull(library, "library");
        Path path = library.toAbsolutePath().normalize();
        if (natives != null) {
            if (natives.path().equals(path)) return;
            throw new IllegalStateException("native library already loaded from " + natives.path());
        }
        natives = open(path);
    }

    private static Natives natives() {
        Natives n = natives;
        if (n != null) return n;
        synchronized (${L}.class) {
            if (natives == null) {
                String property = System.getProperty(LIBRARY_PROPERTY);
                if (property == null || property.isBlank()) {
                    throw new IllegalStateException("no native library: set -D" + LIBRARY_PROPERTY + "=<path> or call load(Path)");
                }
                load(Path.of(property));
            }
            return natives;
        }
    }

    private static Natives open(Path path) {
        try {
            SymbolLookup symbols = SymbolLookup.libraryLookup(path, Arena.global());
            Linker linker = Linker.nativeLinker();
            MethodHandle init = linker.downcallHandle(
                    symbols.find("${m.cPrefix}_init")
                            .orElseThrow(() -> new IllegalStateException("missing symbol ${m.cPrefix}_init in " + path)),
                    FunctionDescriptor.ofVoid());
            MethodHandle step = linker.downcallHandle(
                    symbols.find("${m.cPrefix}_step")
                            .orElseThrow(() -> new IllegalStateException("missing symbol ${m.cPrefix}_step in " + path)),
                    FunctionDescriptor.of(RESULT_LAYOUT, STATE_LAYOUT, JAVA_BYTE, JAVA_LONG));
            init.invokeExact();
            return new Natives(path, step);
        } catch (IllegalStateException e) {
            throw e;
        } catch (Throwable t) {
            throw new IllegalStateException("cannot load " + path + ": " + t, t);
        }
    }

    /**
     * Applies one event. Throws IllegalArgumentException, without calling the native library, when the
     * quantity is outside the spec's bounds or is non-zero for an event that takes no quantity.
     */
    public static ${R} apply(${S} s, ${E} e, long qty) {
        Objects.requireNonNull(s, "s");
        Objects.requireNonNull(e, "e");
        checkQuantity(e, qty);
        Natives n = natives();
        try (Arena arena = Arena.ofConfined()) {
            MemorySegment in = arena.allocate(STATE_LAYOUT);
${setLines}
            // Struct return: the first argument is the allocator for the returned segment.
            MemorySegment out = (MemorySegment) n.step().invoke(arena, in, (byte) e.ordinal(), qty);
            if (out.get(JAVA_BYTE, RESULT_APPLIED_OFFSET) == 0) {
                return new ${R}.Rejected();
            }
            return new ${R}.Applied(decode(out.asSlice(RESULT_NEXT_OFFSET, STATE_LAYOUT.byteSize())));
        } catch (RuntimeException ex) {
            throw ex;
        } catch (Throwable t) {
            throw new IllegalStateException("native step failed: " + t, t);
        }
    }

    private static ${S} decode(MemorySegment seg) {
        return new ${S}(
                ${decodeArgs});
    }

    private static <T extends Enum<T>> T enumAt(MemorySegment seg, long offset, T[] values) {
        int index = Byte.toUnsignedInt(seg.get(JAVA_BYTE, offset));
        if (index >= values.length) {
            throw new IllegalStateException("native returned index " + index + " for " + values[0].getDeclaringClass().getSimpleName());
        }
        return values[index];
    }

    private static void checkQuantity(${E} e, long qty) {
        switch (e) {
${quantityCases}
        }
    }

    private static void requireRange(long value, long min, long max, String what) {
        if (value < min || value > max) {
            throw new IllegalArgumentException(what + " must be in [" + min + ", " + max + "], got " + value);
        }
    }

    private static void requireNoQuantity(${E} e, long qty) {
        if (qty != 0L) {
            throw new IllegalArgumentException(e + " takes no quantity, got " + qty);
        }
    }
}
`;
}

// Minimal JSON reader for the trace files. Numbers are kept as BigDecimal, objects as LinkedHashMap.
const JSON_JAVA = String.raw`
    static final class Json {
        private final String s;
        private int i;

        private Json(String s) {
            this.s = s;
        }

        static Object parse(String text) {
            Json p = new Json(text);
            Object v = p.value();
            p.ws();
            if (p.i != text.length()) throw p.err("trailing data");
            return v;
        }

        private void ws() {
            while (i < s.length() && Character.isWhitespace(s.charAt(i))) i++;
        }

        private IllegalArgumentException err(String message) {
            return new IllegalArgumentException("invalid JSON at offset " + i + ": " + message);
        }

        private void expect(char c) {
            ws();
            if (i >= s.length() || s.charAt(i) != c) throw err("expected '" + c + "'");
            i++;
        }

        private boolean peek(char c) {
            ws();
            return i < s.length() && s.charAt(i) == c;
        }

        private Object value() {
            ws();
            if (i >= s.length()) throw err("unexpected end");
            char c = s.charAt(i);
            switch (c) {
                case '{': return object();
                case '[': return array();
                case '"': return string();
                case 't': literal("true"); return Boolean.TRUE;
                case 'f': literal("false"); return Boolean.FALSE;
                case 'n': literal("null"); return null;
                default: return number();
            }
        }

        private void literal(String word) {
            if (!s.startsWith(word, i)) throw err("expected " + word);
            i += word.length();
        }

        private Map<String, Object> object() {
            Map<String, Object> m = new LinkedHashMap<>();
            expect('{');
            if (peek('}')) {
                i++;
                return m;
            }
            while (true) {
                ws();
                String key = string();
                expect(':');
                m.put(key, value());
                if (peek(',')) {
                    i++;
                    continue;
                }
                expect('}');
                return m;
            }
        }

        private List<Object> array() {
            List<Object> a = new ArrayList<>();
            expect('[');
            if (peek(']')) {
                i++;
                return a;
            }
            while (true) {
                a.add(value());
                if (peek(',')) {
                    i++;
                    continue;
                }
                expect(']');
                return a;
            }
        }

        private String string() {
            expect('"');
            StringBuilder b = new StringBuilder();
            while (true) {
                if (i >= s.length()) throw err("unterminated string");
                char c = s.charAt(i++);
                if (c == '"') return b.toString();
                if (c != '\\') {
                    b.append(c);
                    continue;
                }
                if (i >= s.length()) throw err("unterminated escape");
                char e = s.charAt(i++);
                switch (e) {
                    case '"', '\\', '/' -> b.append(e);
                    case 'b' -> b.append('\b');
                    case 'f' -> b.append('\f');
                    case 'n' -> b.append('\n');
                    case 'r' -> b.append('\r');
                    case 't' -> b.append('\t');
                    case 'u' -> {
                        b.append((char) Integer.parseInt(s.substring(i, i + 4), 16));
                        i += 4;
                    }
                    default -> throw err("bad escape");
                }
            }
        }

        private BigDecimal number() {
            int start = i;
            while (i < s.length() && "+-0123456789.eE".indexOf(s.charAt(i)) >= 0) i++;
            if (start == i) throw err("unexpected character");
            return new BigDecimal(s.substring(start, i));
        }
    }
`;

function testSource(m: Model): string {
  const L = m.lifecycleName;
  const E = m.eventName;
  const S = m.stateName;
  const R = m.resultName;
  const eventCases = m.events.map((e) => `            case "${e.spec}" -> ${E}.${e.java};`).join("\n");
  const statusCases = m.members.map((x) => `            case ${x.java} -> "${x.spec}";`).join("\n");
  const fieldCases = m.fields
    .map((f) =>
      f.isEnum
        ? `            case "${f.name}" -> specStatusName(s.${f.name}());`
        : `            case "${f.name}" -> Long.toString(s.${f.name}());`,
    )
    .join("\n");
  const describeParts = m.fields.map((f) => `"${f.name}=" + fieldValue(s, "${f.name}")`).join(", ");

  return `${header(m)}
` + String.raw`import org.junit.jupiter.api.DynamicTest;
import org.junit.jupiter.api.TestFactory;

import java.io.IOException;
import java.math.BigDecimal;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.stream.Stream;

/**
 * Replays every trace in the directory named by the system property {@code gatekeeper.traces}
 * through ${L}.apply. Each trace is one dynamic test; the first divergent step fails it, with the
 * expected and actual result and state. The native library is named by {@code gatekeeper.library}.
 *
 * <p>Run: {@code java --enable-native-access=ALL-UNNAMED -Dgatekeeper.library=... -Dgatekeeper.traces=... }
 * with JUnit 5, or run {@code main} directly.
 */
class ${m.testName} {
    static final String TRACES_PROPERTY = "gatekeeper.traces";

    @TestFactory
    Stream<DynamicTest> replaysEveryTrace() throws IOException {
        return traceFiles(tracesDir()).stream()
                .map(file -> DynamicTest.dynamicTest(file.getFileName().toString(), () -> replay(file)));
    }

    /** Command-line replay, without JUnit. Exit code 0 on match, 1 on divergence, 4 on binding error. */
    public static void main(String[] args) throws IOException {
        Path dir = args.length > 0 ? Path.of(args[0]) : tracesDir();
        int traces = 0;
        int steps = 0;
        int divergences = 0;
        try {
            for (Path file : traceFiles(dir)) {
                traces++;
                try {
                    steps += replay(file);
                } catch (AssertionError e) {
                    divergences++;
                    System.out.println("DIVERGE " + e.getMessage());
                }
            }
        } catch (IllegalStateException e) {
            System.out.println("BINDING ERROR " + e.getMessage());
            System.exit(4);
        }
        System.out.printf("%d traces, %d steps matched, %d divergences%n", traces, steps, divergences);
        if (divergences > 0) System.exit(1);
    }

    static Path tracesDir() {
        String p = System.getProperty(TRACES_PROPERTY);
        if (p == null || p.isBlank()) {
            throw new IllegalStateException("set -D" + TRACES_PROPERTY + "=<trace directory>");
        }
        return Path.of(p);
    }

    static List<Path> traceFiles(Path dir) throws IOException {
        try (Stream<Path> s = Files.list(dir)) {
            List<Path> files = s.filter(p -> p.getFileName().toString().endsWith(".json")).sorted().toList();
            if (files.isEmpty()) throw new IllegalStateException("no .json traces in " + dir);
            return files;
        }
    }

    /** Replays one trace from the initial state. Returns the number of steps matched. */
    static int replay(Path file) throws IOException {
        String name = file.getFileName().toString();
        Map<String, Object> trace = object(Json.parse(Files.readString(file)), name);
        if (!"${m.specName}".equals(trace.get("spec"))) {
            throw new IllegalStateException(name + ": trace is for spec " + trace.get("spec") + ", expected ${m.specName}");
        }
        List<Object> steps = array(trace.get("steps"), name + ": steps");
        ${S} current = ${L}.INITIAL;
        for (int i = 0; i < steps.size(); i++) {
            Map<String, Object> step = object(steps.get(i), name + ": step " + i);
            String eventName = string(step.get("event"), name + ": step " + i + " event");
            ${E} event = event(eventName);
            long qty = quantity(object(step.getOrDefault("params", new LinkedHashMap<String, Object>()), name + ": params"));
            Map<String, Object> expect = object(step.get("expect"), name + ": step " + i + " expect");
            String expResult = string(expect.get("result"), name + ": step " + i + " result");
            Map<String, Object> expState = object(expect.get("state"), name + ": step " + i + " state");

            ${R} actual = ${L}.apply(current, event, qty);
            String actResult;
            ${S} next;
            if (actual instanceof ${R}.Applied applied) {
                actResult = "Applied";
                next = applied.next();
            } else {
                actResult = "Rejected";
                next = current; // a rejected event leaves the state unchanged
            }

            boolean ok = expResult.equals(actResult);
            for (Map.Entry<String, Object> field : expState.entrySet()) {
                if (!ok) break;
                ok = expectedText(field.getValue()).equals(fieldValue(next, field.getKey()));
            }
            if (!ok) {
                throw new AssertionError(name + " step " + i + " (" + eventName + "): expected result "
                        + expResult + " " + expState + "; actual result " + actResult + " " + describe(next));
            }
            current = next;
        }
        return steps.size();
    }

    static ${E} event(String name) {
        return switch (name) {
${eventCases}
            default -> throw new IllegalArgumentException("trace uses unknown event " + name);
        };
    }

    static long quantity(Map<String, Object> params) {
        if (params.isEmpty()) return 0L;
        if (params.size() != 1) throw new IllegalArgumentException("expected one parameter, got " + params.keySet());
        Object v = params.values().iterator().next();
        if (!(v instanceof BigDecimal d)) throw new IllegalArgumentException("parameter is not a number: " + v);
        return d.longValueExact();
    }

    static String specStatusName(${m.statusName} s) {
        return switch (s) {
${statusCases}
        };
    }

    static String fieldValue(${S} s, String field) {
        return switch (field) {
${fieldCases}
            default -> throw new IllegalArgumentException("trace names unknown state field " + field);
        };
    }

    static String describe(${S} s) {
        return "{" + String.join(", ", ${describeParts}) + "}";
    }

    static String expectedText(Object v) {
        if (v == null) return "null";
        if (v instanceof BigDecimal d) return d.toPlainString();
        return v.toString();
    }

    static Map<String, Object> object(Object v, String where) {
        if (!(v instanceof Map)) throw new IllegalArgumentException(where + " must be an object");
        @SuppressWarnings("unchecked")
        Map<String, Object> m = (Map<String, Object>) v;
        return m;
    }

    static List<Object> array(Object v, String where) {
        if (!(v instanceof List)) throw new IllegalArgumentException(where + " must be an array");
        @SuppressWarnings("unchecked")
        List<Object> a = (List<Object>) v;
        return a;
    }

    static String string(Object v, String where) {
        if (!(v instanceof String str)) throw new IllegalArgumentException(where + " must be a string");
        return str;
    }
${JSON_JAVA}}
`;
}

/**
 * Writes the Java binding for `spec` into `outDir` (created if missing) and returns the paths written:
 * OrderStatus.java, OrderEvent.java, OrderState.java, OrderResult.java, OrderLifecycle.java and the
 * JUnit trace harness. Names come from the spec; `packageName` sets the Java package.
 */
export function generateJava(spec: Spec, outDir: string, packageName: string = DEFAULT_JAVA_PACKAGE): string[] {
  const m = buildModel(spec, packageName);
  const files: [string, string][] = [
    [`${m.statusName}.java`, statusSource(m)],
    [`${m.eventName}.java`, eventSource(m)],
    [`${m.stateName}.java`, stateSource(m)],
    [`${m.resultName}.java`, resultSource(m)],
    [`${m.lifecycleName}.java`, lifecycleSource(m)],
    [`${m.testName}.java`, testSource(m)],
  ];
  mkdirSync(outDir, { recursive: true });
  return files.map(([name, text]) => {
    const path = join(outDir, name);
    writeFileSync(path, text, "utf8");
    return path;
  });
}
