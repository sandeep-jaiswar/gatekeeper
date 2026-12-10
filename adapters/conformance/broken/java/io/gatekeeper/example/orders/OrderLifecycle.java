package io.gatekeeper.example.orders;

/**
 * A broken copy of the order-lifecycle facade, for the conformance suite. It has the same public API as the
 * generated facade but runs the transitions in plain Java, with ONE planted defect: Fill has no overfill guard
 * (spec transition "Fill ... guard: filledQty + qty <= orderQty" is missing). The suite must report it.
 */
public final class OrderLifecycle {
    private OrderLifecycle() {}

    public static OrderLifecycleState initial() {
        return new OrderLifecycleState(State.DRAFT, 0L, 0L);
    }

    public static OrderLifecycleResult apply(OrderLifecycleState s, OrderLifecycleEvent e, long... args) {
        long qty = args.length == 1 ? args[0] : 0L;
        switch (e) {
            case SUBMIT -> {
                if (s.status() == State.DRAFT && qty > 0) {
                    return applied(State.NEW, 0L, qty);
                }
            }
            case ACCEPT -> {
                if (s.status() == State.NEW) {
                    return applied(State.ACCEPTED, s.filledQty(), s.orderQty());
                }
            }
            case FILL -> {
                // PLANTED DEFECT: the guard "s.filledQty() + qty <= s.orderQty()" is missing, so overfill is applied.
                if (qty > 0 && (s.status() == State.ACCEPTED || s.status() == State.PARTIALLY_FILLED)) {
                    long filled = s.filledQty() + qty;
                    State next = filled == s.orderQty() ? State.FILLED : State.PARTIALLY_FILLED;
                    return applied(next, filled, s.orderQty());
                }
            }
            case CANCEL -> {
                if (s.status() == State.NEW || s.status() == State.ACCEPTED || s.status() == State.PARTIALLY_FILLED) {
                    return applied(State.CANCELLED, s.filledQty(), s.orderQty());
                }
            }
            case REJECT -> {
                if (s.status() == State.NEW) {
                    return applied(State.REJECTED, s.filledQty(), s.orderQty());
                }
            }
        }
        return new OrderLifecycleResult.Rejected();
    }

    private static OrderLifecycleResult applied(State status, long filled, long ordered) {
        return new OrderLifecycleResult.Applied(new OrderLifecycleState(status, filled, ordered));
    }
}
