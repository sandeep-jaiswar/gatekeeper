# 04 — Java adapter (priority 1)

## Target users

Backend teams on Java 17+ building services with stateful domain logic (order management,
risk checks, settlement or reconciliation services).

## Packaging

- **Maven plugin** `io.spec-gate:spec-gate-maven-plugin`, with a Gradle plugin following
  once the Maven version is stable.
- Goals:
  - `spec-gate:generate` — emits the driver interface and harness into
    `target/generated-test-sources/spec-gate`.
  - `spec-gate:verify` — runs the core (validate, check, traces) and then the test
    harness. Bound to the `verify` phase by default.

The plugin calls the `spec-gate` core as a CLI. The core is shipped as a
platform-independent artifact so the Java build does not need Node or Rust installed.
Open question O2 covers how to ship the core to JVM builds.

## Generated code

For spec `order-lifecycle`:

```java
// generated — do not edit
public interface OrderLifecycleDriver {
    void reset();
    ApplyResult apply(OrderLifecycleEvent event, Map<String, Object> params);
    Map<String, Object> snapshot();
}

public enum OrderLifecycleEvent { SUBMIT, ACCEPT, FILL, CANCEL, REJECT }
public enum ApplyResult { APPLIED, REJECTED }
```

The team writes one class `OrderLifecycleDriverImpl implements OrderLifecycleDriver`
that calls the real service. The harness is a JUnit 5 `@TestFactory` that:

1. loads every trace file from the configured directory;
2. calls `reset()` before each trace;
3. replays each step and compares result and snapshot;
4. reports the first divergent step as a JUnit failure with expected and actual values.

## Type mapping

`int` → `long`, `bool` → `boolean`, `string` → `String`, enum → Java `enum`, following
[03-adapter-contract.md](03-adapter-contract.md). Overflow is checked against the spec
bounds at generation time.

## Configuration

```xml
<plugin>
  <groupId>io.spec-gate</groupId>
  <artifactId>spec-gate-maven-plugin</artifactId>
  <configuration>
    <spec>${project.basedir}/../spec/order-lifecycle.yaml</spec>
    <driver>com.example.orders.spec.OrderLifecycleDriverImpl</driver>
  </configuration>
</plugin>
```

## Milestones

- J1: Maven plugin skeleton, `generate` goal for enums and driver interface.
- J2: JUnit harness that replays traces and reports divergences.
- J3: Passes the conformance suite on Java 17 and 21.
- J4: `verify` goal with model checking; CI sample in `examples/java-orders`.
- J5: Gradle plugin.

## Definition of done

- A team can add the plugin, write one driver class, and get a failing build when the
  service changes a transition.
- The conformance suite passes on the reference implementation and fails on the broken
  one, with the expected report.
