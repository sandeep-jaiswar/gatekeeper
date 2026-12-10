package io.gatekeeper.codegen;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;

import java.io.File;
import java.io.IOException;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * The spec IR written by {@code gatekeeper ir}. This is the only input the Java side needs:
 * the plugin never parses YAML and never runs Node.js.
 */
public record Ir(
        String spec,
        String cPrefix,
        long abiVersion,
        String statusField,
        String statusType,
        Map<String, EnumType> enums,
        List<Field> state,
        List<Event> events) {

    public record EnumType(String name, List<String> members) {}

    /** A state field. Enum fields have no bounds; int fields carry the spec's inclusive range. */
    public record Field(String name, String type, boolean isEnum, String initial, long min, long max) {}

    public record Param(String name, long min, long max) {}

    public record Event(String name, int index, List<Param> params) {}

    private static final ObjectMapper JSON = new ObjectMapper();

    public static Ir read(File file) throws IOException {
        JsonNode root = JSON.readTree(file);
        if (root.path("ir").asInt() != 1) {
            throw new IOException("unsupported IR version " + root.path("ir") + " in " + file + " (expected 1)");
        }
        Map<String, EnumType> enums = new LinkedHashMap<>();
        Map<String, long[]> intBounds = new LinkedHashMap<>();
        root.path("types").fields().forEachRemaining(entry -> {
            JsonNode t = entry.getValue();
            if ("enum".equals(t.path("kind").asText())) {
                List<String> members = new ArrayList<>();
                t.path("members").forEach(m -> members.add(m.asText()));
                enums.put(entry.getKey(), new EnumType(entry.getKey(), members));
            } else {
                intBounds.put(entry.getKey(), new long[] {
                        Long.parseLong(t.path("min").asText()),
                        Long.parseLong(t.path("max").asText())});
            }
        });

        List<Field> state = new ArrayList<>();
        for (JsonNode f : root.path("state")) {
            String type = f.path("type").asText();
            String initial = f.path("initial").asText();
            if ("enum".equals(f.path("kind").asText())) {
                state.add(new Field(f.path("name").asText(), type, true, initial, 0, 0));
            } else {
                long[] b = intBounds.get(type);
                state.add(new Field(f.path("name").asText(), type, false, initial, b[0], b[1]));
            }
        }

        List<Event> events = new ArrayList<>();
        for (JsonNode e : root.path("events")) {
            List<Param> params = new ArrayList<>();
            for (JsonNode p : e.path("params")) {
                params.add(new Param(p.path("name").asText(),
                        Long.parseLong(p.path("min").asText()),
                        Long.parseLong(p.path("max").asText())));
            }
            events.add(new Event(e.path("name").asText(), e.path("index").asInt(), params));
        }

        Ir ir = new Ir(
                root.path("spec").asText(),
                root.path("cPrefix").asText(),
                root.path("abiVersion").asLong(),
                root.path("statusField").asText(),
                root.path("statusType").asText(),
                enums,
                state,
                events);
        ir.validate();
        return ir;
    }

    /** Rejects shapes the C ABI cannot express, with a message that names the spec element. */
    void validate() throws IOException {
        if (!"status".equals(statusField)) {
            throw new IOException("spec " + spec + ": the status field must be named 'status' (the C ABI struct uses that name), found '"
                    + statusField + "'");
        }
        if (!enums.containsKey(statusType)) {
            throw new IOException("spec " + spec + ": status type '" + statusType + "' is not an enum");
        }
        for (Field f : state) {
            if (!f.isEnum() && f.name().equals(statusField)) {
                throw new IOException("spec " + spec + ": status field must be an enum");
            }
            if (f.isEnum() && !f.name().equals(statusField)) {
                throw new IOException("spec " + spec + ": only one enum state field is supported by the C ABI, found '" + f.name() + "'");
            }
        }
        for (Event e : events) {
            if (e.params().size() > 1) {
                throw new IOException("spec " + spec + ": event " + e.name() + " has " + e.params().size()
                        + " parameters; the C ABI takes at most one");
            }
        }
    }
}
