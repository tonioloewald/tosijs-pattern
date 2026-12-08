# The Lean 4 model of the engine

The first slice of the specification proposed in `docs-src/formal.md`: the engine's kernel as a
Lean 4 function, four machine-checked theorems about it, and a harness that runs the same
patterns on the model and on the shipping TypeScript engine.

**What this is not.** It does not prove `src/engine.ts`. It proves properties of a model, and
tests that the engine agrees with the model. It says nothing about the JavaScript engine
underneath: how long a host string method takes, or what a substring keeps alive, is outside any
model of the pattern semantics.

## What is modelled

`PatternSpec/Engine.lean`: twelve of the engine's twenty-five node kinds.

| Modelled | Not yet |
| --- | --- |
| `literal`, `chars`, `anyChar`, `sequence`, `oneOf`, `repeat`, `followedBy`, `notFollowedBy`, `capture`, `start`, `end`, `until` | `precededBy`, `notPrecededBy`, `describedAs`, `lineStart`, `lineEnd`, `startAt`, `quoted`, `balanced`, `separatedBy`, `columns`, `indentedBlock`, `number`, `integer`; `caseless` literals |

Positions are UTF-16 code units, and a character is read as `codePointAt` reads it, so positions
agree with JavaScript's, lone surrogates included. Steps are counted where `engine.ts` counts
them. Captures are modelled as spans of the input (their text); a node's computed VALUE is not
modelled.

## What is proved

`PatternSpec/Theorems.lean`. `#print axioms` at the end of the file shows only Lean's three
standard axioms, so nothing is assumed and no proof is skipped.

| Theorem | In words |
| --- | --- |
| `run_total` | A run ends in a hit, a miss or the budget error, and nothing else. The model's functions are total (Lean accepts them), and the bound that makes them total is never what stops a run: the step budget always runs out first. So matching always halts, within the caller's budget. |
| `run_within_budget` | A run that does not report the budget error counted at most `maxSteps` steps. The engine cannot do more work than its caller allowed and then answer normally. |
| `run_bounds` | A hit ends at or after where the run started, and at or before the end of the input. The engine never reads past its text, and a repetition only moves forward. |
| `steps_mono`, `node_progress` | The step count never goes down, and every visit to a node is paid for with at least one step. |

Determinism needs no theorem: `run` is a function of the pattern, the input and the position.

Not proved yet: a step BOUND from the pattern's shape (how many steps a pattern can take on an
input of a given length, with no budget), that a capture is never silently lost, and the JSON
round trip.

## How the model is held to the engine

```bash
cd formal && lake build          # the proofs and the reference program
bun formal/differential.ts       # 20,000 generated cases; [cases] [seed] to change
```

`differential.ts` generates patterns over the modelled kinds and inputs that include a surrogate
pair and lone surrogates, runs each on `src/engine.ts` and on the model, and compares the
outcome, the end position, each capture's text and the exact step count, a quarter of the cases
under a budget small enough to trip. Measured 2026-12-08 on 0.1.0: 220,000 cases over four
seeds, no difference. With one branch of the model changed on purpose (the zero-width
repetition rule), the same run reports 307 differences, so the comparison can fail.

Needs Lean 4.36 (`lean-toolchain`; install with `elan`). Nothing here ships in the package.
