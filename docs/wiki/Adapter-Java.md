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

## Running the proven model: `<Name>NativeModel`

The generator also writes **`<Name>NativeModel`**, a `<Name>Model` whose transitions run in the Lean-compiled
library instead of your code. A service that wants the proven transitions uses it:

```java
CounterModel counter = new CounterNativeModel();   // loads the native library once
CounterResult r = counter.apply(new CounterEvent.Tick(1));
```

Its constructor calls `<Name>Bridge.load()`, which finds the library in one of two ways:

- **Bundled.** The JNI library and the Lean runtime are in the jar under `META-INF/native/<os>-<arch>/`
  (for example `linux-x64`). The loader copies them once into `<java.io.tmpdir>/gatekeeper-native/` and loads the
  runtime first, then the JNI library. Later starts reuse that copy, so a warm start does not copy the runtime
  again. The directory name carries a digest of the JNI library, so a rebuilt library gets a new directory. A
  copy whose files are missing or have the wrong size is replaced.
- **Not bundled.** The loader calls `System.loadLibrary` and looks for the library on `java.library.path`.

Either way the loader refuses a library whose ABI version differs from the spec, so rebuild the native library
when the spec changes.

Generate the binding and the natives in one step:

```sh
gatekeeper build "$SPEC" --out "$OUT" --java "$JAVA_CONFIG" --codegen-cp "$CODEGEN_CP" "${CMAKE_ARGS[@]}"
```

Set `manifestDir` (Gradle) or `-Dgatekeeper.manifestDirectory=<dir>` (Maven) to the same output directory, and set
`spec`. The plugin checks the spec and artifact digests, then compiles the recorded sources. Gradle also bundles
the natives and checks the ABI if `nativeDir` points to a different directory.

In CI, repeat all the build arguments, including any `--cmake-arg` options in the Bash array `CMAKE_ARGS`, and append
`--check`. This also checks for changes to Gatekeeper itself or the build options.

```sh
gatekeeper build "$SPEC" --out "$OUT" --java "$JAVA_CONFIG" --codegen-cp "$CODEGEN_CP" "${CMAKE_ARGS[@]}" --check
```

Requirements and limits:

- JDK 21 or later. The native calls use JNI, which works on every JDK from 21 on. The FFM backend for JDK 22+
  is not built yet.
- Bundled natives are checked on Linux x64, macOS and Windows x64 by `examples/java-counter/native-bundle-check.sh`
  in CI. No runtime library name is kept by hand. `native/build-jni.sh` writes `gatekeeper-natives.txt` beside the JNI
  library from the built library's dependency graph (`readelf -d`, `otool -L` or `dumpbin /dependents`): one file name
  per line in load order, dependencies first and the JNI library last, listing only the libraries that sit in the build
  folder. The Gradle plugin bundles exactly the files it lists, and fails when a listed file is missing or the manifest
  is absent. The loader reads the manifest from the bundle and fails with a clear message when it is missing, lists a
  library that is not bundled, or does not end with the selected JNI library. After a Lean upgrade, rebuild the native
  library and the list follows. A hand-built jar must include `gatekeeper-natives.txt` beside the libraries.
- The bundled libraries are copied to `gatekeeper-native` in the temporary directory, into a directory named by a
  SHA-256 digest of every bundled file's name and contents. A changed runtime, even one of the same size, gets a new
  directory, so a stale copy is never loaded. Each copy is built in a private temporary directory and moved into place
  with one atomic rename, so concurrent JVMs never load a partial copy.
- Each library has a lock file (`<LIBRARY>.lock`) that a JVM holds shared from its completeness check to its last
  load. A JVM removes cache directories of other versions of the same library, and temporary directories older than an
  hour, only while no JVM holds that lock; otherwise it skips cleanup and a later start tries again. A runtime another
  JVM still has loaded may not be removable on Windows; it is removed by a later start.
- The Gradle plugin records each native's SHA-256 in `META-INF/native/<platform>/SHA256SUMS` (sha256sum format) when it
  bundles them. The loader reads that manifest instead of hashing the libraries, so a warm start reads a few hundred
  bytes, and it checks every file it copies against its digest, so a jar whose manifest does not match its libraries
  fails with "does not match its digest". A jar without a manifest, such as one built by hand or by an older plugin,
  still works: the loader hashes the bundled files itself, about 240 MB per platform, on every start. The Maven plugin
  does not bundle natives, so a hand-built jar should include the manifest.
- The completeness check compares file lengths, so a copy damaged in place with the same length is not detected.
  Hashing the cached copy as well would catch that, at the cost of a second full read.

## Catching drift: `verify`

The generated binding is only correct while the spec, its IR, the generated sources and the native library describe
the same rules. The `verify` goal checks all three and fails the build with the step to rerun when they disagree.

- **Spec digest.** `gatekeeper ir` records the SHA-256 of the spec file in the IR (`source.specSha256`). Editing the
  spec without regenerating the IR fails verification. The digest is excluded from `abiVersion`, so reformatting a
  spec does not change the ABI. Changing a rule does.
- **Generated sources.** Verification regenerates the binding into a scratch directory and compares it with what is
  on disk. A file that is missing or out of date fails the build.
- **Native library.** When `nativeLibraryDirectory` (Maven) or `nativeDir` (Gradle) is set, the generated bridge
  runs in a child JVM with that directory on `java.library.path`. It loads the library exactly as the service does,
  so a missing library, or one whose ABI version differs from the IR, fails the build. When the directory is not set,
  this check is skipped with a warning.

Maven, in a project that already uses the `generate` goal:

```xml
<configuration>
  <ir>${project.basedir}/gatekeeper/counter.ir.json</ir>
  <spec>${project.basedir}/spec/counter.yaml</spec>
  <nativeLibraryDirectory>${project.basedir}/native</nativeLibraryDirectory>
</configuration>
<executions>
  <execution>
    <id>verify</id>
    <goals><goal>verify</goal></goals>
  </execution>
</executions>
```

Gradle, in the `gatekeeper { }` block: set `spec.set(file("spec/counter.yaml"))` and, for the native check,
`nativeDir.set(file("native"))`. The `gatekeeperVerify` task runs as part of `check`.

When verification reports a changed spec, run `gatekeeper ir <spec> --out <ir>` and build again. A stale generated
file is reported, and the next build's generate step rewrites it.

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
