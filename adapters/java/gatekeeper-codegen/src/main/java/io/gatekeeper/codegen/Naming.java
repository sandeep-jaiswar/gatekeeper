package io.gatekeeper.codegen;

import java.util.Map;
import java.util.Set;

/** Name mapping from spec identifiers to Java and C identifiers, plus a tiny {{placeholder}} renderer. */
final class Naming {
    private static final Set<String> JAVA_KEYWORDS = Set.of(
            "abstract", "assert", "boolean", "break", "byte", "case", "catch", "char", "class", "const",
            "continue", "default", "do", "double", "else", "enum", "extends", "final", "finally", "float",
            "for", "goto", "if", "implements", "import", "instanceof", "int", "interface", "long", "native",
            "new", "package", "private", "protected", "public", "return", "short", "static", "strictfp",
            "super", "switch", "synchronized", "this", "throw", "throws", "transient", "try", "void",
            "volatile", "while", "true", "false", "null", "var", "record", "yield", "sealed", "permits");

    private Naming() {}

    /** "counter-spec" and "counter_spec" become "CounterSpec". */
    static String pascal(String s) {
        StringBuilder out = new StringBuilder();
        for (String part : s.split("[-_\\s]+")) {
            if (part.isEmpty()) continue;
            out.append(Character.toUpperCase(part.charAt(0))).append(part.substring(1));
        }
        return out.toString();
    }

    /** "max_value" becomes "maxValue"; "filled" stays "filled". A Java keyword gets a trailing underscore. */
    static String javaIdent(String s) {
        String[] parts = s.split("[-_\\s]+");
        StringBuilder out = new StringBuilder(parts[0]);
        for (int i = 1; i < parts.length; i++) {
            if (parts[i].isEmpty()) continue;
            out.append(Character.toUpperCase(parts[i].charAt(0))).append(parts[i].substring(1));
        }
        String id = out.toString();
        return JAVA_KEYWORDS.contains(id) ? id + "_" : id;
    }

    static boolean isJavaKeyword(String s) {
        return JAVA_KEYWORDS.contains(s);
    }

    /** Escapes a value for a Java or C string literal. */
    static String stringLiteral(String s) {
        return "\"" + s.replace("\\", "\\\\").replace("\"", "\\\"") + "\"";
    }

    /** Replaces each {{key}} with its value. Unknown keys are an error, so a template typo cannot ship. */
    static String render(String template, Map<String, String> values) {
        StringBuilder out = new StringBuilder();
        int i = 0;
        while (true) {
            int open = template.indexOf("{{", i);
            if (open < 0) {
                out.append(template, i, template.length());
                break;
            }
            int close = template.indexOf("}}", open);
            if (close < 0) throw new IllegalStateException("unterminated placeholder in template");
            String key = template.substring(open + 2, close);
            if (!values.containsKey(key)) throw new IllegalStateException("unknown template key: " + key);
            out.append(template, i, open).append(values.get(key));
            i = close + 2;
        }
        return out.toString();
    }

    /** JNI symbol mangling for a fully qualified class and a method, per the JNI specification. */
    static String jniSymbol(String fqClass, String method) {
        return "Java_" + mangle(fqClass.replace('.', '/')) + "_" + mangle(method);
    }

    private static String mangle(String s) {
        StringBuilder out = new StringBuilder();
        for (char c : s.toCharArray()) {
            if (c == '/') out.append('_');
            else if (c == '_') out.append("_1");
            else if (c == ';') out.append("_2");
            else if (c == '[') out.append("_3");
            else if ((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9')) out.append(c);
            else out.append(String.format("_0%04x", (int) c));
        }
        return out.toString();
    }
}
