package io.gatekeeper.codegen;

import static org.junit.jupiter.api.Assertions.assertEquals;

import org.junit.jupiter.api.Test;

class NamingTest {
    @Test
    void pascalJoinsHyphenAndUnderscoreParts() {
        assertEquals("OrderLifecycle", Naming.pascal("order-lifecycle"));
        assertEquals("OrderLifecycle", Naming.pascal("order_lifecycle"));
        assertEquals("Submit", Naming.pascal("submit"));
    }

    @Test
    void upperSnakeSplitsCamelCase() {
        assertEquals("SUBMIT", Naming.upperSnake("Submit"));
        assertEquals("CANCEL_ALL", Naming.upperSnake("CancelAll"));
    }

    @Test
    void camelLowersTheFirstLetter() {
        assertEquals("submit", Naming.camel("Submit"));
    }

    @Test
    void stringLiteralEscapesQuotesAndBackslashes() {
        assertEquals("\"a\\\"b\\\\c\"", Naming.stringLiteral("a\"b\\c"));
    }

    @Test
    void jniSymbolMangles_underscoresAndPackageDots() {
        assertEquals("Java_io_gatekeeper_bridge_OrderLifecycleBridge_step",
                Naming.jniSymbol("io.gatekeeper.bridge.OrderLifecycleBridge", "step"));
        assertEquals("Java_a_1b_c", Naming.jniSymbol("a_b", "c"));
    }
}
