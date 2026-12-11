# counter-sut: systems under test for `gatekeeper test`

Hand-written implementations of [`spec/counter.yaml`](../../spec/counter.yaml) that speak the
`gatekeeper test` protocol (JSON lines on stdin/stdout; see
[docs/plan/10-functional-testing.md](../../docs/plan/10-functional-testing.md)). Nothing here is generated
from the spec: this is the "production code" that the proved Lean model judges.

| file | what it is |
|---|---|
| `counter_sut.mjs` | Node implementation. `--bug no-done` and `--bug restart` inject a fault each |
| `counter_sut.py` | the same counter in Python, to show the protocol is language-neutral |

```
npm run build
node dist/cli.js lean spec/counter.ir.json --out lean --native native    # model + proofs
node dist/cli.js test spec/counter.yaml --sut "node examples/counter-sut/counter_sut.mjs"
node dist/cli.js test spec/counter.yaml --sut "python examples/counter-sut/counter_sut.py"
node dist/cli.js test spec/counter.yaml --sut "node examples/counter-sut/counter_sut.mjs --bug no-done" \
  --save-counterexamples build/cx
```

The last run exits 5 and prints a minimal counterexample: `Start` and four ticks that reach 10, where the
model says `DONE` and the implementation stays `RUNNING`. The counterexample is saved as a trace v2 file
and can be committed as a regression trace.
