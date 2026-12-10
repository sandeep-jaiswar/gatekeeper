# Phase 0.5 spike results

Validates the riskiest assumptions in `docs/plan/08-lean-backend.md` and `docs/plan/03-adapter-contract.md`.
Scope: the `order-lifecycle` step function, compiled by Lean's C backend into `libgk_order_lifecycle`, called from
three host languages. Each host replays every reference trace in `spec/traces/` and compares each step's result and
state with the expected values.

## Correctness

| Binding | Platform | Result |
|---|---|---|
| Java 25, FFM (`spike/java/OrderLifecycleSpike.java`) | Linux x64 (WSL Ubuntu) | 9/9 steps match |
| Java 27, FFM | Windows x64 (`leanc`-built DLL) | 9/9 steps match |
| Node 22, Node-API addon (`spike/node/`) | Linux x64 | 9/9 steps match |
| .NET 10, P/Invoke (`spike/dotnet/`) | Linux x64 | 9/9 steps match |
| C, `ctest` (`native/tests/`) | Linux x64 | 1/1 pass |

Each replay was also run once on a copy with one expected value corrupted. Each one reported the divergence and
exited non-zero, so the 0-divergence results are not vacuous.

## Build

- Linux x64: `lake build` and the CMake build of `libgk_order_lifecycle.so` succeed with the pinned toolchain
  (Lean v4.36.0).
- Windows x64: `lake build` succeeds. The shared library builds with the toolchain's bundled `leanc` (clang 23) and
  links against the Windows SDK import libraries (`winspool`, `oleaut32`, `uuid`, `comdlg32`), which the
  toolchain's own link flags do not provide. The C test does not build with `leanc` alone because the toolchain
  supplies no C standard library headers. Windows `ctest` is therefore not run yet (see open items).

## Overhead

Measured in 20M calls per round, best of 5 rounds, same input sequence for every implementation.

| Measurement | ns/call |
|---|---|
| Lean step from C, default CMake build (no build type) | 2344 |
| Lean step via Java FFM, default CMake build | 2321 |
| Lean step from C, Release build (`-O3`) | 149 |
| Lean step via Java FFM, Release build | 163 |
| Hand-written transition in plain Java (what the service would otherwise use) | 6.4 |

- **The default build was about 15x slower than necessary.** `native/CMakeLists.txt` set no build type, so Lean's
  generated C compiled at `-O0`. `native/CMakeLists.txt` now defaults to Release for single-config generators.
- **The FFM boundary adds about 14 ns per call** over a direct C call on the same Release library.
- **Most of the remaining cost is in the Lean code, not the boundary.** `native/gk_order_lifecycle_shim.c` calls four
  exported Lean functions per step, and each one re-runs the whole transition on boxed `Int` values. A single export
  that returns all fields would probably cut this roughly four-fold. Not measured yet.
- Node-API and P/Invoke overhead were not measured. The C baseline and the Java numbers are the only timing results.

## Open items

- Java JNI path for JDK 17 and 21 (milestone J0, second half). Not built.
- Windows `ctest` and the Node-API and P/Invoke replays on Windows. Not run.
- Reduce the per-step cost (single export or other shim change) before any performance claim goes into the bindings.
- Decide the Windows test build: MinGW or MSVC for the C test, since `leanc` has no C headers for it.
