# Verin Agent Coding Eval Ledger (@deft/accretive)

> Generated from the code registry. Lifecycle: **`bet`** (`default: false`) → **`accretive`** (`default: true`) | **`dilutive`** (`default: false`) → **`banked`** (flag removed into core).
> Toggle at runtime with `VERIN_EVAL_BETS=+name,-other` · `VERIN_EVAL_BETS=all` (skips `dilutive`) · `VERIN_EVAL_BETS=baseline`.

| Stage | Count | Default |
|---|---:|---|
| **Accretive** (proven, live) | 5 | `true` |
| **Banked** (folded into core) | 0 | core |
| **Open Bets** (testing) | 2 | `false` |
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

## Accretive (Live Defaults) (5)

| Bet | Metric | Evidence |
|---|---|---|
| `primer_pitfalls_block` | passAt1, outputTokens, totalTokens | claude/sonnet n=16 paired A/B (v0.4.0 -> v0.4.1, 1498 tok primer): pass@1 56.3% -> 100.0% (+43.8pp, paired p=0.0038, Holm p=0.0230), outputTokens -33.3% (Holm p=0.0369), totalTokens -30.6% (Holm p=0.0286); Frontier state machines (Sonnet+Codex, n=16) certified ACCRETIVE (-44.9% outputTokens p=0.0319, -57.2% SLOC Holm p=0.0024). |
| `compiler_reflex_hints` | passAt2, totalTokens | Shipped in src/host.ts & src/lexer.ts (0 prompt tokens); combined with v0.4.1 primer reached 100% pass@2 on Sonnet, 93.8% on Codex, 87.5% on Haiku (93.8% pooled n=48). |
| `verify_counterexample_in_loop` | passAt2, safetyCatchRate | Tier-2 Hard 16-task suite (concurrency, transactions, binary protocols, formal traps): claude/sonnet certified ACCRETIVE (n=16, 100% pass@2, 100% safetyCatchRate, 87.5% pass@1 matching TS, -38.3% outputTokens p=0.0137, -67.3% SLOC Holm p=0.0000); codex/default 93.8% pass@2 (15/16, -37.6% outputTokens, -56.6% SLOC Holm p=0.0007). Pooled Frontier n=32: -38.1% outputTokens (Holm p=0.0151), -62.4% SLOC (Holm p=0.0000), 96.9% pass@2; verifyWasm counterexample trace caught & repaired the livelock cycle on hard-trap-two-man-launch on 2/2 models (Sonnet + Codex). |
| `compact_primer_v2` | passAt1, passAt2, totalTokens | Pooled n=48 A/B (Sonnet+Haiku+Codex): totalTokens -19.3% (paired p=0.0034, Holm p=0.0206 sig), pass@1 81.3% -> 95.8% (+14.6pp, p=0.0180, matching TS 95.8%), pass@2 93.8% -> 100.0% (48/48), outputTokens -17.2% (p=0.0181). Frontier Sonnet+Codex (n=32): 100% pass@1 (vs 96.9% TS), 100% pass@2, 100% safetyCatchRate, -22.5% outputTokens, -43.6% SLOC (Holm p=0.0109). |
| `compact_primer_v3_multiturn` | costUsd, billedEqTokens, outputTokens, passAt1, passAt2 | claude/sonnet 4 sessions x 4 turns (n=16 paired turns, real `claude --resume` prompt caching): pass@1 87.5% TS -> 93.8% Verin (15/16), pass@2 100% (16/16), safetyCatchRate 100% (16/16), outputTokens -51.1% (paired p=0.0056, Holm p=0.0334), billedEqTokens -40.8% (p=0.0123), real billed USD -38.8% ($0.8273 TS -> $0.5064 Verin, p=0.0124), SLOC -67.4% (Holm p=0.0000). |

## Banked (Permanent Core) (0)

_None._

## Open Bets (Opt-in) (2)

| Bet | Metric | Hypothesis |
|---|---|---|
| `verin_skill_pass1` | outputTokens, sloc, passAt1, safetyCatchRate | With only the <1,500-token `verin skill` primer (single shot), an LLM produces fewer output tokens and SLOC with higher safety/invariant catch rate than TypeScript. |
| `verin_compiler_feedback_loop` | passAt2, safetyCatchRate, outputTokens, sloc | Adding 1 deterministic `verin check` + `verifyWasm` feedback round recovers cold-start syntax slips so Verin reaches non-inferior pass@2 vs TypeScript (also given 1 retry) while winning on SLOC, tokens, and safety traps. |

## Dilutive (Rejected Tombstones) (0)

_None._
