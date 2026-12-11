# Java Adapter

If you use Gatekeeper's Java binding, you already have the adapter. The generator that produces `<Name>Model`,
`<Name>State`, `<Name>Event` and the JUnit conformance test also produces **`<Name>TestAdapter`**, which runs
any `<Name>Model` implementation under `gatekeeper test`.

## Setup recap

The Java binding is generated from the spec's IR and a `gatekeeper.yaml` config by the Maven or Gradle plugin:

```yaml
# gatekeeper.yaml
spec: counter.ir.json
java:
  package: com.example.counter.gate
  model: CounterModel
  traces: ../traces
  output: ../target/generated-sources/gatekeeper
```

You implement the generated interface:

```java
public interface CounterModel {
    CounterState initial();
    CounterResult apply(CounterEvent event);   // applied = false for a rejected event
    CounterState snapshot();
}
```

## Run your implementation under `gatekeeper test`

No new code is needed:

```bash
mvn compile
gatekeeper test spec/counter.yaml --lean lean \
  --sut "java -cp target/classes com.example.counter.gate.CounterTestAdapter com.example.counter.CounterImpl"
```

The last argument is your implementation's class name. It needs a no-argument constructor. Add your
dependencies to `-cp` as usual (for example with `mvn dependency:build-classpath`).

To build the model yourself, for example to inject dependencies, call `serve` from your own main class:

```java
public static void main(String[] args) throws IOException {
    CounterTestAdapter.serve(() -> new CounterImpl(testClock(), inMemoryRepository()));
}
```

## Starting from any state: `<Name>Resettable`

Generated scenarios start from `initial()`. To replay traces that start elsewhere (incidents, saved
counterexamples), also implement the optional interface:

```java
public final class CounterImpl implements CounterModel, CounterResettable {
    private CounterState state = new CounterState(Phase.IDLE, 0, false);

    @Override
    public void reset(CounterState state) {
        this.state = state;
    }
    // initial(), apply(), snapshot() as before
}
```

Without it, a scenario that starts away from `initial()` fails with a message that tells you to implement
`CounterResettable`. `CounterModel` itself is unchanged, so existing implementations keep compiling.

## What the adapter checks for you

- Each scenario gets a **fresh** instance from your constructor or factory.
- The state returned by `apply()` must equal `snapshot()`. A mismatch is reported.
- Exceptions thrown by your model become a failure at that step, with the exception text.
- Anything your code prints to `System.out` is redirected to stderr, so logging cannot corrupt the protocol.

## JUnit conformance test versus `gatekeeper test`

They complement each other:

| | JUnit conformance test (`<Name>ConformanceTest`) | `gatekeeper test` with `<Name>TestAdapter` |
|---|---|---|
| Scenarios | your trace files | generated witnesses and random walks, plus your trace files |
| Expected results | written in the trace files | computed by the proved Lean model |
| Runs in | your normal `mvn test` / IDE | the CLI or CI |
| On failure | the failing trace and step | a **shrunk** minimal counterexample, which you can save as a trace |
| Best for | fast, offline regression in the build | finding new bugs, and coverage |

A typical loop: `gatekeeper test` finds a bug and saves the counterexample into your traces directory. The
JUnit conformance test then replays it forever as part of the normal build.

The Gatekeeper repository's `examples/java-counter` shows both, and its CI runs both.
