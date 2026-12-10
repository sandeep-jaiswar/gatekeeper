package io.gatekeeper.example.orders;

import static org.junit.jupiter.api.Assertions.assertThrows;

import org.junit.jupiter.api.Test;

/**
 * Bounds are checked in Java before the native call, so these tests run without the native library.
 */
class OrderBoundsTest {

    @Test
    void negativeQuantitySubmitIsRejectedBeforeNativeCall() {
        assertThrows(IllegalArgumentException.class,
                () -> OrderLifecycle.submit(OrderLifecycle.initial(), -1L));
    }

    @Test
    void quantityAboveTheSpecMaximumIsRejectedBeforeNativeCall() {
        assertThrows(IllegalArgumentException.class,
                () -> OrderLifecycle.submit(OrderLifecycle.initial(), 1_000_000_001L));
    }

    @Test
    void wrongArityIsRejectedBeforeNativeCall() {
        assertThrows(IllegalArgumentException.class,
                () -> OrderLifecycle.apply(OrderLifecycle.initial(), OrderLifecycleEvent.ACCEPT, 5L));
    }
}
