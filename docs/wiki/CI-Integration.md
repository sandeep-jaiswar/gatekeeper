# CI Integration

Run Gatekeeper on every pull request so that a change that breaks a rule cannot merge. The job does three
things: prove the spec, test the implementation against the proved model, and publish the report. On GitHub
that is one step: the Gatekeeper Action.

## GitHub Actions: the Gatekeeper Action

The action lives at the root of this repository (`action.yml`). It builds Gatekeeper from its own checkout, so
nothing is installed from a package registry and `@<ref>` decides exactly which Gatekeeper runs. Pin a release
tag once one exists (`@v1`), a commit SHA for the strictest setting, or `@main` until then.

```yaml
name: gatekeeper
on:
  pull_request:
  push:
    branches: [main]

jobs:
  gatekeeper:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - uses: actions/setup-python@v7        # your language's runtime
        with:
          python-version: '3.12'
      - uses: sandeep-jaiswar/gatekeeper@main
        with:
          spec: gatekeeper/ticket.yaml
          steps: validate,check,prove,test,report
          sut: python gatekeeper/adapter/ticket_adapter.py
          traces: gatekeeper/traces
          count: 300
```

The layout is the one from [[Getting Started|Getting-Started]]: the spec in `gatekeeper/`, the generated Lean
project in `gatekeeper/lean`, the adapter's model file committed, traces in `gatekeeper/traces/`.

To also gate the other [[coverage measures|Reading-Results#coverage-measures]], add for example
`--min-coverage-guards 1 --min-coverage-values 1`. With the default witnesses a run reaches every reachable
target, so these gates fail only when something changed. The JUnit report has a `<kind>-coverage` testcase for each.

When the job fails, download `gatekeeper-report`. `counterexamples/*.jsonl` holds the minimal failing
scenarios, ready to copy into `gatekeeper/traces/` once the bug is fixed.

What the action does:

1. Installs Node, then (for the `prove` and `test` steps) elan from a pinned release tag, verified by SHA-256
   before it runs, and the Lean toolchain pinned in this repository.
2. Caches `~/.elan` and the spec's `.lake` build directory between runs.
3. Builds Gatekeeper from the action's own checkout.
4. Runs the steps you chose, for each spec, and keeps going after a failure so the reports always exist. The
   job fails at the end with the first non-zero Gatekeeper exit code (see [[Reading Results|Reading-Results]]).
5. Uploads the reports as an artifact and writes a job summary: a table of steps, results and transition
   coverage per report, uncovered transitions and the first failures.

### Inputs

| Input | Default | Meaning |
|---|---|---|
| `spec` | required | spec file(s), one per line or space separated |
| `steps` | `validate,check` | any of `validate`, `check`, `prove` (generate the Lean model and `lake build`), `test` (your implementation against the Lean oracle), `report` (replay traces and measure coverage) |
| `working-directory` | `.` | the directory the other paths are relative to |
| `gatekeeper-ref` | the action's own ref | build a different Gatekeeper branch, tag or commit |
| `lean-dir`, `native-dir` | `gatekeeper/lean`, `gatekeeper/native` | where the Lean project and the C shim live |
| `sut` / `http` | none | the adapter command, or an HTTP adapter config file, for `test` (give one) |
| `traces` | none | trace directory for `test` and `report` |
| `count`, `length`, `seed` | 200, 20, 42 | random walks, steps per walk, seed for `test` |
| `min-coverage` | `1` | minimum transition coverage (exit code 8 below it) |
| `test-args` | none | extra flags for `gatekeeper test`, for example `--timeout 20000` |
| `report-dir`, `formats` | `gatekeeper-reports`, `junit,json,html` | where reports go and which to write |
| `upload-artifact`, `artifact-name`, `summary` | `true`, `gatekeeper-reports`, `true` | artifact upload and job summary |

Reports are named `<spec>.test.junit.xml`, `<spec>.test.json`, `<spec>.test.html` and
`<spec>.report.*`; minimal counterexamples are saved under `counterexamples/` as trace files, ready to copy
into `gatekeeper/traces/` once the bug is fixed. The output `exit-code` holds the first non-zero exit code.

Linux and macOS runners are supported. Several specs in one step share `lean-dir`, `sut` and `traces`; for
specs with their own Lean projects or adapters, use one action step per spec.

### Examples

**Just validate and model-check** (no Lean, no adapter; seconds):

```yaml
- uses: sandeep-jaiswar/gatekeeper@main
  with:
    spec: gatekeeper/ticket.yaml
```

**HTTP service.** Start the service in an earlier step, then:

```yaml
- uses: sandeep-jaiswar/gatekeeper@main
  env:
    COUNTER_URL: http://127.0.0.1:8080
  with:
    spec: gatekeeper/ticket.yaml
    steps: test
    http: gatekeeper/http.yaml
    count: 300
```

**Java with Maven.** After `mvn compile` and writing the classpath with
`mvn dependency:build-classpath -Dmdep.outputFile=cp.txt`:

```yaml
- uses: sandeep-jaiswar/gatekeeper@main
  with:
    spec: gatekeeper/ticket.yaml
    steps: test
    sut: java -cp target/classes:$(cat cp.txt) com.acme.gate.TicketTestAdapter com.acme.TicketImpl
```

**Go.** Build the adapter binary once (`go build -o gk-adapter ./gatekeeper/adapter`) and pass `sut: ./gk-adapter`.

**Nightly, with a new seed each time**:

```yaml
    count: 5000
    length: 60
    seed: ${{ github.run_number }}
```

## Other CI systems

Ready-to-copy files install Gatekeeper with `scripts/install.sh` (pinned to a tag), run the same steps, and
publish the JUnit and HTML reports:

- GitLab CI: [`docs/ci/gitlab-ci.yml`](https://github.com/sandeep-jaiswar/gatekeeper/blob/main/docs/ci/gitlab-ci.yml)
- Jenkins: [`docs/ci/Jenkinsfile`](https://github.com/sandeep-jaiswar/gatekeeper/blob/main/docs/ci/Jenkinsfile)
- Azure Pipelines: [`docs/ci/azure-pipelines.yml`](https://github.com/sandeep-jaiswar/gatekeeper/blob/main/docs/ci/azure-pipelines.yml)

For any other system the job is plain shell: install Node and elan (`scripts/install.sh`), cache `~/.elan` and
the `.lake` directory, run the commands below, and treat a non-zero exit code as a failure. The JUnit file
works with GitLab, Jenkins, Azure DevOps and others.

## The commands behind the action

```bash
gatekeeper validate gatekeeper/ticket.yaml
gatekeeper check gatekeeper/ticket.yaml
gatekeeper ir gatekeeper/ticket.yaml --out gatekeeper/ticket.ir.json
gatekeeper lean gatekeeper/ticket.ir.json --out gatekeeper/lean --native gatekeeper/native   # also runs lake build
gatekeeper test gatekeeper/ticket.yaml --lean gatekeeper/lean --sut "python gatekeeper/adapter/ticket_adapter.py" \
  --traces gatekeeper/traces --count 500 --length 30 --min-coverage 1 \
  --junit build/gatekeeper.junit.xml --json build/gatekeeper.json --html build/gatekeeper.html \
  --save-counterexamples build/counterexamples
```

## The HTML report

`--html out.html` on `gatekeeper test` and `gatekeeper report` writes one self-contained page: inline CSS, no
scripts, no external files, safe to open from a CI artifact or attach to a ticket. It shows the verdict and
totals, every case, each failure's counterexample step by step (the model's expected state on each row, your
code's actual state under the step that diverges, differing fields outlined) and a per-transition coverage
table with hit counts. All text from specs and traces is escaped.

## Choosing campaign size

| Setting | Pull request | Nightly |
|---|---|---|
| `--count` (random walks) | 200–500 | 5 000+ |
| `--length` (steps per walk) | 20–30 | 50–100 |
| `--seed` | fixed (default 42): the same scenarios on every run | vary it, e.g. `--seed $GITHUB_RUN_NUMBER`, to explore new paths |
| `--max-failures` | 5 (default) | 20 |

A fixed seed keeps pull-request runs reproducible. A nightly job with a changing seed keeps searching new
paths, and anything it finds becomes a trace.

## Keeping generated files honest

You can either **regenerate** the IR, the Lean project and the adapter in CI, as above, or **commit** them and
fail the build when they are stale:

```bash
gatekeeper ir gatekeeper/ticket.yaml --out gatekeeper/ticket.ir.json
gatekeeper lean gatekeeper/ticket.ir.json --out gatekeeper/lean --native gatekeeper/native --no-prove
gatekeeper adapter gatekeeper/ticket.yaml --lang python --out gatekeeper/adapter
git diff --exit-code -- gatekeeper/ || { echo "generated files are stale: regenerate and commit"; exit 1; }
```

Committing them makes spec changes visible in code review: reviewers see the generated types change. Either
way, add `gatekeeper/lean/.lake/` to `.gitignore`. (The action's `prove` step regenerates the Lean files in
the job's checkout; run the drift check above before it, or as a separate step, to fail on stale files.)

## Who approves a spec change

The spec is the rule set that every implementation is judged against. A change to it changes what "correct"
means, so the people who own the business rules should approve it, not only the engineer who edited the
code. On GitHub, do that with a `CODEOWNERS` file and branch protection:

1. Add `.github/CODEOWNERS` to your repository and assign the spec files to the domain team:

   ```
   # Everything else: the service team
   *                          @your-org/billing-service-team

   # The rules: the domain owners approve every change
   /gatekeeper/*.yaml         @your-org/billing-domain-owners
   /gatekeeper/traces/        @your-org/billing-domain-owners
   ```

   The last matching pattern wins, so put the spec lines after the broad ones. If you commit the generated IR
   and Lean project (see above), add `/gatekeeper/*.ir.json` and `/gatekeeper/lean/` too: a reviewer then
   sees the generated change next to the spec change. If the HTTP mapping file belongs to the service team
   rather than the domain owners, add a line for it after the spec lines.
2. In the repository settings, protect the main branch and turn on **Require a pull request before merging**
   and **Require review from Code Owners**. Also make the Gatekeeper job a **required status check**, so a
   change that breaks a rule cannot merge even with approval.

The two together mean: the domain team decides what the rules are, and the proof and the test decide whether
the code follows them. GitLab (`CODEOWNERS` with approval rules) and Bitbucket (code owners with merge checks)
work the same way.

Gatekeeper's own repository has a `.github/CODEOWNERS` with these lines as a commented example.

## Time and cost

- `--jobs auto` (or `--jobs 4`) runs scenarios in parallel, one SUT process per worker. Verdicts and reports do
  not change with the number of workers, so it is safe to turn on. HTTP services need `baseUrls` or
  `{{worker}}` in the config first ([HTTP Adapter](Adapter-HTTP#parallel-runs)). Add `--case-timeout 30000` so a
  hung service fails one scenario instead of stalling the job. The JUnit `time` attributes and the JSON `timing`
  block show which scenarios dominate the run.

- The first run downloads the Lean release (a few minutes). Cached runs prove a typical spec in seconds.
- Test runs take seconds for hundreds of scenarios against an in-process adapter. HTTP runs are bounded by
  your service's latency.
