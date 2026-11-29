# Accretive Code Ledger

> Generated from the code registry. Lifecycle: **`bet`** (`default: false`) → **`accretive`** (`default: true`) | **`dilutive`** (`default: false`) → **`banked`** (flag removed into core).
> Toggle at runtime with `ACCRETIVE_BETS=+name,-other` · `ACCRETIVE_BETS=all` (skips `dilutive`) · `ACCRETIVE_BETS=baseline`.

| Stage | Count | Default |
|---|---:|---|
| **Accretive** (proven, live) | 3 | `true` |
| **Banked** (folded into core) | 0 | core |
| **Open Bets** (testing) | 3 | `false` |
| **Dilutive** (rejected tombstones) | 0 | `false` |

## Accretive (Live Defaults) (3)

| Bet | Metric | Evidence |
|---|---|---|
| `primer_pitfalls_block` | passAt1, outputTokens, totalTokens | claude/sonnet n=16 paired A/B (v0.4.0 -> v0.4.1, 1498 tok primer): pass@1 56.3% -> 100.0% (+43.8pp, paired p=0.0038, Holm p=0.0230), outputTokens -33.3% (Holm p=0.0369), totalTokens -30.6% (Holm p=0.0286); Frontier state machines (Sonnet+Codex, n=16) certified ACCRETIVE (-44.9% outputTokens p=0.0319, -57.2% SLOC Holm p=0.0024). |
| `compiler_reflex_hints` | passAt2, totalTokens | Shipped in src/host.ts & src/lexer.ts (0 prompt tokens); combined with v0.4.1 primer reached 100% pass@2 on Sonnet, 93.8% on Codex, 87.5% on Haiku (93.8% pooled n=48). |
| `compact_primer_v2` | passAt1, passAt2, totalTokens | Pooled n=48 A/B (Sonnet+Haiku+Codex): totalTokens -19.3% (paired p=0.0034, Holm p=0.0206 sig), pass@1 81.3% -> 95.8% (+14.6pp, p=0.0180, matching TS 95.8%), pass@2 93.8% -> 100.0% (48/48), outputTokens -17.2% (p=0.0181). Frontier Sonnet+Codex (n=32): 100% pass@1 (vs 96.9% TS), 100% pass@2, 100% safetyCatchRate, -22.5% outputTokens, -43.6% SLOC (Holm p=0.0109). |

## Banked (Permanent Core) (0)

_None._

## Open Bets (Opt-in) (3)

| Bet | Metric | Hypothesis |
|---|---|---|
| `verin_skill_pass1` | outputTokens, sloc, passAt1, safetyCatchRate | With only the <1,500-token `verin skill` primer (single shot), an LLM produces fewer output tokens and SLOC with higher safety/invariant catch rate than TypeScript. |
| `verin_compiler_feedback_loop` | passAt2, safetyCatchRate, outputTokens, sloc | Adding 1 deterministic `verin check` + `verifyWasm` feedback round recovers cold-start syntax slips so Verin reaches non-inferior pass@2 vs TypeScript (also given 1 retry) while winning on SLOC, tokens, and safety traps. |
| `verify_counterexample_in_loop` | passAt2, safetyCatchRate | Feeding structured `verifyWasm` counterexample traces (not just syntax errors) on retry lifts pass@2 and safetyCatchRate on invariant/liveness tasks. |

## Dilutive (Rejected Tombstones) (0)

_None._
