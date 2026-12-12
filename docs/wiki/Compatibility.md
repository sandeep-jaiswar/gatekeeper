# Compatibility

Gatekeeper follows [Semantic Versioning](https://semver.org). The short version: **within 1.x, upgrading
never breaks a spec, an adapter, a build plugin configuration or a CI job that worked on an earlier 1.x
release.** Anything that would break one waits for 2.0.

This page lists what that promise covers, what a minor or patch release may change, and how the versioned
formats evolve.

## What is covered

| Interface | Where it is described |
|---|---|
| The spec format (`spec: 1`) | [[Writing Specs|Writing-Specs]] |
| The IR (`"ir": 1`), including `abiVersion` and `cPrefix` | `src/ir.ts` |
| The IR's `source.specSha256` (the spec's digest; not part of `abiVersion`) | `src/ir.ts`, `src/cli.ts` |
| The trace format (`"format": 1`) | [[Reading Results|Reading-Results]] |
| The command line: commands, flags and their defaults | [[Command Reference|Command-Reference]] |
| The exit codes (0 to 8) | [[Reading Results|Reading-Results]] |
| The JUnit and JSON report fields | [[Reading Results|Reading-Results]] |
| The test protocol (JSON lines on stdin and stdout) | [[Test Protocol|Test-Protocol]] |
| The adapter runtime libraries: `adapters/runtime/node` (`serve`, `handle`, `makeCodec`), `adapters/runtime/python` (`serve`, `handle`, `Codec`, `Schema`, `Int`, `Bool`, `Enum`, `EventSpec`) and `adapters/runtime/go` (`gkadapter.Serve`, `Handle`, `Model`, `Codec` and the value helpers) | [[Python, Node, Go|Adapter-Python-Node-Go]] |
| The generated adapter interfaces: the generated types and the `reset`, `apply`, `snapshot` methods your model implements, and the rule that `gatekeeper adapter` never rewrites your model file | [[Python, Node, Go|Adapter-Python-Node-Go]] |
| The Java binding: the generated `<Name>Model`, `<Name>Resettable`, `<Name>State`, event and enum types, `<Name>TestAdapter` and the conformance test | [[Java|Adapter-Java]] |
| The Maven plugin parameters (`gatekeeper.ir`, `gatekeeper.javaPackage`, `gatekeeper.model`, `gatekeeper.nativeLibrary`, `gatekeeper.traces` and the output directories) and the Gradle `gatekeeper { }` extension properties | [[Java|Adapter-Java]] |
| The HTTP adapter configuration file read by `gatekeeper test --http` | [[HTTP|Adapter-HTTP]] |
| The native C ABI (`<prefix>_init`, `<prefix>_abi_version`, `<prefix>_step`) | `README.md` |
| The install scripts' environment variables (`GATEKEEPER_REF`, `GATEKEEPER_REPO`, `SKIP_ELAN`) | [[Installation]] |

Not covered: anything under `src/` that is not reached through the command line, the internal layout of the
generated Lean project (theorem and definition names may change; `lake build` passing is the contract), the
wording of human-readable messages (match on exit codes and report fields, not on text), the files under
`docs/plan/`, and the repository's own CI.

## What a minor or patch release may change

A **minor** release (1.1, 1.2, ...) may:

- add spec constructs, optional spec keys, commands, flags, report fields, IR fields, trace fields, exit
  codes for new situations, adapter runtime functions, Java types and methods with default implementations,
  build plugin parameters with defaults, and optional HTTP configuration keys;
- add a test protocol request that Gatekeeper sends only when you opt in (with a flag or a config key), so
  adapters written for an earlier release keep working without changes;
- make a check stricter **only** behind a new flag, never by default;
- deprecate an interface (see below);
- move the pinned Lean release forward, provided every spec that proved before still proves.

A **patch** release (1.0.1, ...) fixes bugs, documentation and dependencies. It adds no new interface. One
exception: if a bug made Gatekeeper accept something that the documentation says is invalid, or pass a test
that should have failed, the fix may turn that into an error. Such fixes are called out in the changelog.

Whatever the release, a spec, IR file or trace written for an earlier 1.x release reads the same, and an
implementation that passed `gatekeeper test` keeps passing unless it really disagrees with the model.

Readers should **ignore fields they do not know** in IR, trace and JSON report files, because minor releases
add them. Your adapters must keep answering with exactly the spec's fields (see
[[Test Protocol|Test-Protocol]]); that rule is about your spec, not about Gatekeeper's version.

## Deprecation policy

- An interface is **deprecated in a minor release** and **removed only in the next major release**. Within
  1.x a deprecated interface keeps working as documented.
- A deprecation is announced in the changelog, marked in the documentation, and, where there is a place to
  say it, reported as a warning (on stderr, never in the exit code, and never in a way that changes a
  report's pass or fail). Java APIs get `@Deprecated`.
- The replacement is available in the same release that deprecates the old interface, so you can migrate
  before you upgrade to the next major release.

## How the format versions evolve

The spec (`spec: 1`), IR (`"ir": 1`) and trace (`"format": 1`) files each carry a format number, and the
adapter runtimes carry `RUNTIME_VERSION = 1`.

- Within 1.x each of them **stays at 1**. New, optional content is added to the same format number; files
  written by an earlier 1.x release stay valid.
- Upgrade Gatekeeper before you use a feature that a later 1.x release added: an older release may reject
  a spec that uses a newer key.
- A format number goes up only when a change cannot be made additively. That happens only in a major release,
  which documents the migration and aims to keep reading the previous format number.
- The IR's `abiVersion` is a hash of a spec's content, not a format version: it changes whenever the spec
  changes, and a mismatch (exit 6) means the oracle or library was built from a different spec. Regenerate;
  no upgrade is involved.

## Pinning

Pin Gatekeeper to a release tag in CI (`GATEKEEPER_REF=v1.0.0`, see [[Installation]] and
[[CI Integration|CI-Integration]]) and upgrade deliberately. Read the changelog's entries between your version
and the new one; within 1.x they list additions, fixes and deprecations, never removals.
