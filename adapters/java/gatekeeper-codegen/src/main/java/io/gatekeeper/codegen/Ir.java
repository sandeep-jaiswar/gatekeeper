package io.gatekeeper.codegen;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;

import java.io.File;
import java.io.IOException;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import java.util.regex.Pattern;

/**
 * The spec IR (version 1) written by {@code gatekeeper ir} (JSON). This is the only spec input the Java side reads.
 * Transitions and invariants are not needed to generate the binding, so they are not loaded.
 */
public record Ir(
        String spec,
        String cPrefix,
        long abiVersion,
        int stateSlots,
        int maxParams,
        List<EnumType> enums,
        List<Field> fields,
        List<Event> events) {

    static final Pattern IDENT = Pattern.compile("[A-Za-z_][A-Za-z0-9_]*");
    static final Pattern C_PREFIX = Pattern.compile("gk_[a-z0-9_]+");

    public enum Kind { INT, BOOL, ENUM }

    public record EnumType(String name, List<String> members) {}

    /** A state field in slot sequence. For ENUM, initial and the range are ordinals; for BOOL, 0 or 1. */
    public record Field(String name, Kind kind, String enumName, long initial, long min, long max) {}

    /** An event parameter. For ENUM the range is over ordinals. */
    public record Param(String name, Kind kind, String enumName, long min, long max) {}

    public record Event(String name, int index, List<Param> params) {}

    /** The only IR version this generator reads. */
    public static final int VERSION = 1;

    private static final ObjectMapper JSON = new ObjectMapper();

    public static Ir read(File file) throws IOException {
        JsonNode root = JSON.readTree(file);
        if (root.path("ir").asInt(-1) != VERSION) {
            throw new IOException("unsupported IR version " + root.path("ir") + " in " + file + " (expected " + VERSION + ")");
        }
        List<EnumType> enums = new ArrayList<>();
        for (JsonNode e : root.path("enums")) {
            List<String> members = new ArrayList<>();
            e.path("members").forEach(m -> members.add(m.asText()));
            enums.add(new EnumType(e.path("name").asText(), members));
        }

        List<Field> fields = new ArrayList<>();
        for (JsonNode f : root.path("fields")) {
            String type = f.path("type").asText();
            switch (type) {
                case "int" -> fields.add(new Field(f.path("name").asText(), Kind.INT, null,
                        longOf(f.path("initial")), longOf(f.path("min")), longOf(f.path("max"))));
                case "bool" -> fields.add(new Field(f.path("name").asText(), Kind.BOOL, null,
                        longOf(f.path("initial")), 0, 1));
                case "enum" -> fields.add(new Field(f.path("name").asText(), Kind.ENUM, f.path("enum").asText(),
                        longOf(f.path("initial")), 0, 0));
                default -> throw new IOException("field " + f.path("name") + ": unknown type '" + type + "'");
            }
        }

        List<Event> events = new ArrayList<>();
        for (JsonNode e : root.path("events")) {
            List<Param> params = new ArrayList<>();
            for (JsonNode p : e.path("params")) {
                String type = p.path("type").asText();
                switch (type) {
                    case "int" -> params.add(new Param(p.path("name").asText(), Kind.INT, null,
                            longOf(p.path("min")), longOf(p.path("max"))));
                    case "bool" -> params.add(new Param(p.path("name").asText(), Kind.BOOL, null, 0, 1));
                    case "enum" -> params.add(new Param(p.path("name").asText(), Kind.ENUM, p.path("enum").asText(),
                            0, 0));
                    default -> throw new IOException("event " + e.path("name") + ": param " + p.path("name")
                            + " has unknown type '" + type + "'");
                }
            }
            events.add(new Event(e.path("name").asText(), e.path("index").asInt(-1), params));
        }

        // Enum parameter and field ranges come from the enum table, which the IR lists first.
        for (int i = 0; i < fields.size(); i++) {
            Field f = fields.get(i);
            if (f.kind() == Kind.ENUM) {
                fields.set(i, new Field(f.name(), f.kind(), f.enumName(), f.initial(), 0, memberCount(enums, f.enumName()) - 1L));
            }
        }
        for (int i = 0; i < events.size(); i++) {
            Event e = events.get(i);
            List<Param> fixed = new ArrayList<>();
            for (Param p : e.params()) {
                fixed.add(p.kind() == Kind.ENUM
                        ? new Param(p.name(), p.kind(), p.enumName(), 0, memberCount(enums, p.enumName()) - 1L)
                        : p);
            }
            events.set(i, new Event(e.name(), e.index(), fixed));
        }

        Ir ir = new Ir(
                root.path("spec").asText(),
                root.path("cPrefix").asText(),
                root.path("abiVersion").asLong(),
                root.path("cStateSlots").asInt(-1),
                root.path("cMaxParams").asInt(-1),
                enums,
                fields,
                events);
        ir.validate(file);
        return ir;
    }

    private static long longOf(JsonNode n) {
        if (n.isBoolean()) return n.asBoolean() ? 1 : 0;
        return Long.parseLong(n.asText());
    }

    private static long memberCount(List<EnumType> enums, String name) {
        for (EnumType e : enums) {
            if (e.name().equals(name)) return e.members().size();
        }
        throw new IllegalArgumentException("unknown enum '" + name + "'");
    }

    /** Rejects shapes the generator cannot express, with a message that names the spec element. */
    void validate(File file) throws IOException {
        String where = "IR " + file + " (spec " + spec + "): ";
        if (!C_PREFIX.matcher(cPrefix).matches()) throw new IOException(where + "bad cPrefix '" + cPrefix + "'");
        if (fields.size() != stateSlots) {
            throw new IOException(where + "cStateSlots is " + stateSlots + " but there are " + fields.size() + " fields");
        }
        if (events.isEmpty()) throw new IOException(where + "the spec has no events; the generated event type would be empty");
        int maxSeen = 0;
        for (Event e : events) maxSeen = Math.max(maxSeen, e.params().size());
        if (maxSeen != maxParams) throw new IOException(where + "cMaxParams is " + maxParams + " but the largest event has " + maxSeen);
        for (int i = 0; i < events.size(); i++) {
            if (events.get(i).index() != i) throw new IOException(where + "event " + events.get(i).name() + " has index " + events.get(i).index() + ", expected " + i);
        }
        Set<String> names = new HashSet<>();
        for (EnumType e : enums) {
            ident(where, e.name());
            for (String m : e.members()) ident(where, m);
            if (e.members().isEmpty()) throw new IOException(where + "enum " + e.name() + " has no members");
        }
        for (Field f : fields) {
            ident(where, f.name());
            if (f.kind() == Kind.ENUM) memberCount(enums, f.enumName());
            if (f.kind() == Kind.INT && f.min() > f.max()) throw new IOException(where + "field " + f.name() + " has min > max");
            if (!names.add(f.name())) throw new IOException(where + "duplicate field " + f.name());
        }
        for (Event e : events) {
            ident(where, e.name());
            Set<String> pnames = new HashSet<>();
            for (Param p : e.params()) {
                ident(where, p.name());
                if (!pnames.add(p.name())) throw new IOException(where + "duplicate param " + p.name() + " in " + e.name());
            }
        }
    }

    private static void ident(String where, String s) throws IOException {
        if (!IDENT.matcher(s).matches()) throw new IOException(where + "'" + s + "' is not an identifier");
    }
}
