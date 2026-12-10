package io.gatekeeper.codegen;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.nio.file.Path;
import java.util.Map;
import org.junit.jupiter.api.Test;

class NamingTest {
    @Test
    void pascalJoinsHyphenAndUnderscoreParts() {
        assertEquals("CounterSpec", Naming.pascal("counter-spec"));
        assertEquals("CounterSpec", Naming.pascal("counter_spec"));
        assertEquals("Tick", Naming.pascal("tick"));
    }

    @Test
    void javaIdentCamelCasesAndEscapesKeywords() {
        assertEquals("maxValue", Naming.javaIdent("max_value"));
        assertEquals("filled", Naming.javaIdent("filled"));
        assertEquals("new_", Naming.javaIdent("new"));
        assertTrue(Naming.isJavaKeyword("class"));
        assertEquals(false, Naming.isJavaKeyword("counter"));
    }

    @Test
    void stringLiteralEscapesQuotesAndBackslashes() {
        assertEquals("\"a\\\"b\\\\c\"", Naming.stringLiteral("a\"b\\c"));
    }

    @Test
    void jniSymbolMangles_underscoresAndPackageDots() {
        assertEquals("Java_com_example_counter_gate_CounterBridge_nativeStep",
                Naming.jniSymbol("com.example.counter.gate.CounterBridge", "nativeStep"));
        assertEquals("Java_a_1b_c", Naming.jniSymbol("a_b", "c"));
    }

    @Test
    void renderReplacesPlaceholdersAndRejectsUnknownKeys() {
        assertEquals("x Counter y", Naming.render("x {{name}} y", Map.of("name", "Counter")));
        assertThrows(IllegalStateException.class, () -> Naming.render("{{typo}}", Map.of("name", "Counter")));
    }

    @Test
    void generatedNamesFollowTheModelSetting() {
        Ir ir = CounterFixture.ir();
        Names withInterface = Names.of(ir, CounterFixture.config(Path.of("out"), "CounterModel", null));
        assertEquals("Counter", withInterface.name());
        assertEquals("CounterModel", withInterface.model());
        assertEquals("CounterState", withInterface.state());
        assertEquals("CounterBridge", withInterface.bridge());
        assertEquals("CounterConformanceTest", withInterface.conformanceTest());
        assertEquals("gk_counter", withInterface.nativeLibrary());

        Names withPrefix = Names.of(ir, CounterFixture.config(Path.of("out"), "Counter", "gk_other"));
        assertEquals("CounterModel", withPrefix.model());
        assertEquals("gk_other", withPrefix.nativeLibrary());

        Names fromSpec = Names.of(ir, CounterFixture.config(Path.of("out"), null, null));
        assertEquals("Counter", fromSpec.name());
    }

    @Test
    void enumNamedLikeAGeneratedTypeIsRejected() throws java.io.IOException {
        Ir ir = CounterFixture.irWithEnumNamed("CounterState");
        assertThrows(IllegalArgumentException.class,
                () -> Names.of(ir, CounterFixture.config(Path.of("out"), null, null)));
    }
}
