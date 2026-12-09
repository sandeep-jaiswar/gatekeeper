# 04 — Java binding (priority 1)

## Target users

Backend teams on Java 17+ with stateful domain logic: order management, risk checks,
settlement and reconciliation services.

## What the binding does

The service calls the Lean-compiled state machine instead of its own transition code.
The binding wraps the C ABI from `sg_order_lifecycle.h` (see
[03-adapter-contract.md](03-adapter-contract.md)).

## Native access

- **JDK 22 and later:** the Foreign Function & Memory API, no native glue code needed.
- **JDK 17 and 21:** JNI, with a small generated C shim. JDK 21 has FFM only as a preview,
  so it is not used.

Both paths are generated. The team chooses the JDK; the generator picks the matching
backend.

## Packaging

- **Maven plugin** `io.gatekeeper:gatekeeper-maven-plugin`, Gradle plugin later (J5).
- Goals:
  - `gatekeeper:generate` — writes the Java API and loader under
    `target/generated-sources/gatekeeper`, and the JNI shim if JDK 17/21 is targeted.
  - `gatekeeper:verify` — runs the trace harness against the bundled native library.
- The native library for each platform is bundled in the jar under
  `META-INF/native/<os>-<arch>/`, and the loader extracts it at first use.

## Generated code

```java
// generated — do not edit
public enum OrderStatus { DRAFT, NEW, ACCEPTED, PARTIALLY_FILLED, FILLED, CANCELLED, REJECTED }
public enum OrderEvent  { SUBMIT, ACCEPT, FILL, CANCEL, REJECT }
public record OrderState(OrderStatus status, long filledQty, long orderQty) {}
public sealed interface OrderResult permits Applied, Rejected {}
public record Applied(OrderState next) implements OrderResult {}
public record Rejected() implements OrderResult {}

public final class OrderLifecycle {
    public static OrderResult apply(OrderState s, OrderEvent e, long qty) { ... }
}
```

The service replaces its transition code with `OrderLifecycle.apply(...)`. The service
still owns persistence and I/O; it only asks the proven model what the next state is.

## Type mapping

| Spec type | ABI       | Java      |
|-----------|-----------|-----------|
| int       | `uint64_t` | `long`    |
| bool      | `uint8_t` | `boolean` |
| enum      | `uint8_t` | `enum`    |

## Trace harness

A JUnit 5 `@TestFactory` loads every file in `spec/traces/`, replays each step through
`OrderLifecycle.apply`, and checks result and state. The first divergent step is reported
as a JUnit failure with expected and actual values.

## Configuration

```xml
<plugin>
  <groupId>io.gatekeeper</groupId>
  <artifactId>gatekeeper-maven-plugin</artifactId>
  <configuration>
    <spec>${project.basedir}/../spec/order-lifecycle.yaml</spec>
    <jdk>22</jdk>
  </configuration>
</plugin>
```

## Milestones

- J0 (spike): call a one-function Lean library from JDK 22 FFM and from JNI on Linux.
- J1: Generated enums, records and loader.
- J2: Trace harness with step-level failures.
- J3: Conformance suite on JDK 17, 21 and 22+.
- J4: `verify` goal and sample in `examples/java-orders`.
- J5: Gradle plugin.

## Definition of done

- A service replaces its transition code with the generated API and passes the trace
  harness.
- Changing a transition in the spec without regenerating and re-proving fails the build.
- The conformance suite fails on a library built from a different spec version.
