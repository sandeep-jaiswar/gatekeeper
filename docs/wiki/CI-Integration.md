# CI Integration

Run Gatekeeper on every pull request so that a change that breaks a rule cannot merge. The job does three
things: prove the spec, test the implementation against the proved model, and publish the report.

## GitHub Actions

This workflow assumes the layout from [[Getting Started|Getting-Started]]: the spec in `gatekeeper/`, the
adapter's model file committed, and traces in `gatekeeper/traces/`. Pin Gatekeeper to a tag or commit you
have tested with, and use the action versions your organisation has approved.

```yaml
name: gatekeeper

on:
  pull_request:
  push:
    branches: [main]

jobs:
  gatekeeper:
    runs-on: ubuntu-latest
    env:
      GK: node .gatekeeper/dist/cli.js
      SPEC: gatekeeper/subscription.yaml
    steps:
      - uses: actions/checkout@v7

      - name: get Gatekeeper (pinned)
        uses: actions/checkout@v7
        with:
          repository: sandeep-jaiswar/gatekeeper
          ref: <tag-or-commit>
          path: .gatekeeper

      - uses: actions/setup-node@v7
        with:
          node-version: 22

      - uses: actions/setup-python@v7        # your language's runtime
        with:
          python-version: '3.12'

      - name: install elan (Lean toolchain manager)
        run: |
          curl -sSfL https://raw.githubusercontent.com/leanprover/elan/master/elan-init.sh -o elan-init.sh
          sh elan-init.sh -y --default-toolchain none
          echo "$HOME/.elan/bin" >> "$GITHUB_PATH"

      - name: cache Lean and the proof build
        uses: actions/cache@v4
        with:
          path: |
            ~/.elan
            gatekeeper/lean/.lake
          key: lean-${{ runner.os }}-${{ hashFiles('gatekeeper/*.yaml') }}
          restore-keys: lean-${{ runner.os }}-

      - name: build Gatekeeper
        run: (cd .gatekeeper && npm ci && npm run build)

      - name: check and prove the spec
        run: |
          $GK validate $SPEC
          $GK check $SPEC
          $GK ir $SPEC --out gatekeeper/subscription.ir.json
          $GK lean gatekeeper/subscription.ir.json --out gatekeeper/lean --native gatekeeper/native

      - name: test the implementation against the proved model
        run: |
          $GK adapter $SPEC --lang python --out gatekeeper/adapter
          PYTHONPATH=. $GK test $SPEC --lean gatekeeper/lean \
            --sut "python gatekeeper/adapter/subscription_adapter.py" \
            --traces gatekeeper/traces --count 500 --length 30 --min-coverage 1 \
            --junit build/gatekeeper.junit.xml --json build/gatekeeper.json \
            --save-counterexamples build/counterexamples

      - name: publish the report
        if: always()
        uses: actions/upload-artifact@v4
        with:
          name: gatekeeper-report
          path: build/
```

When the job fails, download `gatekeeper-report`. `counterexamples/*.jsonl` holds the minimal failing
scenarios, ready to copy into `gatekeeper/traces/` once the bug is fixed.

## Variations

**HTTP service.** Start the service (or a container) in an earlier step, then:

```bash
COUNTER_URL=http://127.0.0.1:8080 $GK test $SPEC --lean gatekeeper/lean --http gatekeeper/http.yaml --count 300
```

**Java with Maven.** After `mvn compile`:

```bash
$GK test $SPEC --lean gatekeeper/lean \
  --sut "java -cp target/classes:$(cat cp.txt) com.acme.gate.SubscriptionTestAdapter com.acme.SubscriptionImpl"
```

Write `cp.txt` first with `mvn dependency:build-classpath -Dmdep.outputFile=cp.txt`.

**Go.** Build the adapter binary once (`go build -o gk-adapter ./gatekeeper/adapter`) and pass it to `--sut`.

**Other CI systems.** The job is plain shell. Install Node and elan, cache `~/.elan` and the `.lake`
directory, and treat a non-zero exit code as a failure. The JUnit file works with GitLab, Jenkins, Azure
DevOps and others.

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
$GK ir $SPEC --out gatekeeper/subscription.ir.json
$GK lean gatekeeper/subscription.ir.json --out gatekeeper/lean --native gatekeeper/native --no-prove
$GK adapter $SPEC --lang python --out gatekeeper/adapter
git diff --exit-code -- gatekeeper/ || { echo "generated files are stale: regenerate and commit"; exit 1; }
```

Committing them makes spec changes visible in code review: reviewers see the generated types change. Either
way, add `gatekeeper/lean/.lake/` to `.gitignore`.

## Time and cost

- `--jobs auto` (or `--jobs 4`) runs scenarios in parallel, one SUT process per worker. Verdicts and reports do
  not change with the number of workers, so it is safe to turn on. HTTP services need `baseUrls` or
  `{{worker}}` in the config first ([HTTP Adapter](Adapter-HTTP#parallel-runs)). Add `--case-timeout 30000` so a
  hung service fails one scenario instead of stalling the job. The JUnit `time` attributes and the JSON `timing`
  block show which scenarios dominate the run.

- The first run downloads the Lean release (a few minutes). Cached runs prove a typical spec in seconds.
- Test runs take seconds for hundreds of scenarios against an in-process adapter. HTTP runs are bounded by
  your service's latency.
