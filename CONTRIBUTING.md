# Contributing to Gatekeeper

Thank you for helping. Gatekeeper is free and open source under the Apache License 2.0, and contributions of
every size are welcome: bug reports, documentation fixes, examples, adapters and core changes.

## Before you start

- **Bugs:** open an issue with the output of `gatekeeper doctor`, the spec (or a reduced version), the command
  and its full output.
- **Features and larger changes:** open an issue first to agree on the approach. Changes to the spec format,
  the test protocol, the exit codes or the JSON reports are part of the 1.x compatibility promise (see
  `CHANGELOG.md`) and need a design discussion.
- **Security problems:** do not open an issue; follow `SECURITY.md`.

## Development setup

You need Node.js 20+, git and elan (see the [Installation](https://github.com/sandeep-jaiswar/gatekeeper/wiki/Installation)
page). Python 3.12, Go and a JDK 21 with Maven are needed only for the adapter tests that use them.

```sh
git clone https://github.com/sandeep-jaiswar/gatekeeper.git
cd gatekeeper
npm ci
npm test                    # builds, then runs the unit and end-to-end tests
node dist/cli.js doctor     # what is installed on this machine
```

Run the CLI from your checkout with `node dist/cli.js <command>`, or `npm link` to get `gatekeeper` on your
PATH.

## Where things are

| Path | Contents |
|---|---|
| `src/` | the CLI and core: spec loading, checker, IR, Lean generator, oracle, `test`, adapters |
| `src/test/` | tests, run by `npm test` (`node --test`) |
| `adapters/runtime/` | the protocol libraries vendored into generated Node, Python and Go adapters |
| `adapters/java/` | the Java code generator and the Maven and Gradle plugins |
| `examples/` | worked examples; `examples/legacy-v1` is kept for reference and not built by CI |
| `lean/`, `native/`, `spec/` | the counter example's spec and its committed, generated Lean and C files |
| `docs/plan/` | design notes |
| `docs/wiki/` | the user guide, published to the GitHub wiki by CI |

## Rules for a pull request

1. **Tests:** `npm test` passes, and new behaviour has a test.
2. **Generated files:** if you change a generator, regenerate the committed outputs. CI fails when they are
   stale. The commands are in the `drift check` step of `.github/workflows/ci.yml`.
3. **Proofs:** generated Lean must build with `lake build` and must not contain `sorry`, `admit` or new
   axioms.
4. **Documentation:** user-visible changes update `docs/wiki/` and add a line under the next version in
   `CHANGELOG.md`. Edit the wiki pages here, not on the wiki: CI overwrites the wiki from `docs/wiki/`.
5. **Small commits** with messages in the form `type: summary` (`feat:`, `fix:`, `docs:`, `test:`,
   `chore:`).

By submitting a contribution you agree that it is licensed under the Apache License 2.0, as section 5 of the
license describes.

## Supporting the project

Gatekeeper has no paid edition and never will. If it saves your team time, sponsoring the maintainer through
GitHub Sponsors (the **Sponsor** button on the repository) helps keep it maintained.
