package io.gatekeeper.codegen;

import java.util.HashSet;
import java.util.Set;
import java.util.regex.Pattern;

/**
 * The generated type names. Everything is derived from {@code model} in the config (default: the spec name in
 * PascalCase), so the spec name never leaks into the API. {@code model} is either the interface name itself
 * ("CounterModel", which makes the prefix "Counter") or the prefix ("Counter", which makes the interface
 * "CounterModel").
 */
public record Names(
        String name,
        String model,
        String state,
        String event,
        String result,
        String bridge,
        String nativeModel,
        String conformanceTest,
        String nativeLibrary) {

    static final Pattern TYPE = Pattern.compile("[A-Z][A-Za-z0-9_]*");

    public static Names of(Ir ir, GenConfig cfg) {
        String base = cfg.model() != null ? cfg.model() : Naming.pascal(ir.spec());
        String name;
        String model;
        if (base.endsWith("Model") && base.length() > "Model".length()) {
            name = base.substring(0, base.length() - "Model".length());
            model = base;
        } else {
            name = base;
            model = base + "Model";
        }
        if (!TYPE.matcher(name).matches()) {
            throw new IllegalArgumentException("java.model '" + base + "' does not yield a valid Java type name");
        }
        String lib = cfg.nativeLibrary() != null ? cfg.nativeLibrary() : ir.cPrefix();
        Names n = new Names(name, model, name + "State", name + "Event", name + "Result", name + "Bridge",
                name + "NativeModel", name + "ConformanceTest", lib);

        Set<String> top = new HashSet<>();
        for (String t : new String[] {n.state(), n.event(), n.result(), model, n.bridge(), n.nativeModel(),
                n.conformanceTest(), "GkJson", TestAdapterSources.GK_WIRE, name + "TestAdapter", name + "Resettable"}) {
            top.add(t);
        }
        for (Ir.EnumType e : ir.enums()) {
            if (!top.add(e.name())) {
                throw new IllegalArgumentException("enum " + e.name() + " collides with a generated type; rename the enum");
            }
        }
        return n;
    }
}
