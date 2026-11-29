# Verin Agent Coding Eval Ledger (@deft/accretive)

> Generated from the code registry. Lifecycle: **`bet`** (`default: false`) → **`accretive`** (`default: true`) | **`dilutive`** (`default: false`) → **`banked`** (flag removed into core).
> Toggle at runtime with `VERIN_EVAL_BETS=+name,-other` · `VERIN_EVAL_BETS=all` (skips `dilutive`) · `VERIN_EVAL_BETS=baseline`.

| Stage | Count | Default |
|---|---:|---|
| **Accretive** (proven, live) | 0 | `true` |
| **Banked** (folded into core) | 0 | core |
| **Open Bets** (testing) | 5 | `false` |
| **Dilutive** (rejected tombstones) | 0 | `false` |

## Unit Economics Scorecard

- **Scorecard version:** `1.0`
- **Minimum sample floor:** `12`

| Kind | Metric | Direction | Rule |
|---|---|---|---|
| Guardrail | `passAt2` | higher | Whole-task pass rate after at most 1 deterministic compiler/verifier feedback round |
| Guardrail | `safetyCatchRate` | higher | Pass rate on edge-case security & invariant trap checks |
| Objective | `outputTokens` | lower | Total completion tokens generated across attempts |
| Objective | `sloc` | lower | Non-empty, non-comment source lines of generated solution |
| Objective | `passAt1` | higher | Single-shot cold-start pass rate before any compiler feedback |
| Objective | `totalTokens` | lower | Prompt + completion tokens across attempts |

## Accretive (Live Defaults) (0)

_None._

## Banked (Permanent Core) (0)

_None._

## Open Bets (Opt-in) (5)

| Bet | Metric | Hypothesis |
|---|---|---|
| `verin_skill_pass1` | outputTokens, sloc, passAt1, safetyCatchRate | With only the <1,500-token `verin skill` primer (single shot), an LLM produces fewer output tokens and SLOC with higher safety/invariant catch rate than TypeScript. |
| `verin_compiler_feedback_loop` | passAt2, safetyCatchRate, outputTokens, sloc | Adding 1 deterministic `verin check` + `verifyWasm` feedback round recovers cold-start syntax slips so Verin reaches non-inferior pass@2 vs TypeScript (also given 1 retry) while winning on SLOC, tokens, and safety traps. |
| `primer_pitfalls_block` | passAt1, totalTokens | Appending a ~200-token TS/Python reflex pitfalls block to `verin skill` lifts Verin pass@1 enough to reduce total tokens (prompt + retries). |
| `compiler_reflex_hints` | passAt2, totalTokens | Detecting common JS/TS/Python reflexes (`let`, `function`, `===`, `accept`) in Verin ParseError/CompileError lifts pass@2 recovery with zero prompt token cost. |
| `verify_counterexample_in_loop` | passAt2, safetyCatchRate | Feeding structured `verifyWasm` counterexample traces (not just syntax errors) on retry lifts pass@2 and safetyCatchRate on invariant/liveness tasks. |

## Dilutive (Rejected Tombstones) (0)

_None._
