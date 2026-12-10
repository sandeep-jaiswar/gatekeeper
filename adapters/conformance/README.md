# Conformance suite

Shared checks that every language adapter must pass before release.

## Contents

- `java/` — `ConformanceMain`: replays every trace in `spec/traces/` against the `OrderLifecycle` facade
  on the classpath, prints one `FAIL <trace> step <n>: <reason>` line per failing trace, and exits 1 on any failure.
- `broken/java/` — the same facade with one planted defect: `Fill` has no overfill guard. It is written in
  plain Java, so it does not need the native library.
- `expected/java-broken.txt` — the exact report the broken copy must produce.
- `run-java.sh` — runs both: the generated reference binding must pass every trace, and the broken copy must
  exit 1 with output identical to `expected/java-broken.txt`.

## Running it

```bash
mvn -f examples/java-orders/pom.xml generate-sources            # generated binding, JDK 21+
bash native/build-jni.sh examples/java-orders/target/generated-sources/gatekeeper-native/gk_order_lifecycle_jni.c build/jni
bash adapters/conformance/run-java.sh "$PWD/build/jni/libgk_order_lifecycle_jni.so"
```

CI runs this in the `java` job of `.github/workflows/ci.yml`.

## Rules

- The suite uses only trace files from `spec/traces/`. Generated traces with a fixed seed are not added yet.
- An adapter passes only when the reference passes all traces and the broken implementation fails with the expected report.
- Other adapters (TypeScript, C#) add their own `reference/`, `broken/` and `expected/` entries here when they exist.
  See [docs/plan/03-adapter-contract.md](../../docs/plan/03-adapter-contract.md).
