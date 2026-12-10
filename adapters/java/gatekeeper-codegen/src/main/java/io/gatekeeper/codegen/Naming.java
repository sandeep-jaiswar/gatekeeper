package io.gatekeeper.codegen;

import java.util.Locale;
import java.util.Map;

/** Name mapping from spec identifiers to Java and C identifiers, plus a tiny {{placeholder}} renderer. */
final class Naming {
    private Naming() {}

    /** "order-lifecycle" and "order_lifecycle" become "OrderLifecycle". */
    static String pascal(String s) {
        StringBuilder out = new StringBuilder();
        for (String part : s.split("[-_\\s]+")) {
            if (part.isEmpty()) continue;
            out.append(Character.toUpperCase(part.charAt(0))).append(part.substring(1));
        }
        return out.toString();
    }

    /** "Submit" becomes "SUBMIT"; "CancelAll" becomes "CANCEL_ALL". */
    static String upperSnake(String s) {
        return s.replaceAll("([a-z0-9])([A-Z])", "$1_$2").toUpperCase(Locale.ROOT);
    }

    /** "Submit" becomes "submit". */
    static String camel(String s) {
        return Character.toLowerCase(s.charAt(0)) + s.substring(1);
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
        // Package separators become '_' (the JNI '/' rule); a literal '_' in a name becomes "_1".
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
