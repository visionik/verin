# Verin vs. TypeScript Paired LLM Evaluation Harness

A reproducible, paired LLM coding benchmark comparing **TypeScript (`ts_baseline`)** against **Verin + `verin skill` primer (`verin_skill` / `verin_pitfalls`)**, governed by [`@deft/accretive`](https://github.com/deftai/accretive) unit-economics, paired t-tests, Holm-Bonferroni correction, 95% CI non-inferiority guardrails, and factor-balance checking.

## Benchmark Design

- **16 paired tasks** across 4 categories (4 tasks each):
  - **Pipelines (`pipe-*`):** read-only file search, NDJSON error tally, CSV region summary, read-only sandbox trap.
  - **Durable state machines (`dur-*`):** deploy approval gate, circuit breaker with half-open timer, transactional rollback (`transact`/`unwind`), live v1->v2 state migration (`migrate from v1`).
  - **Protocol & parsing (`proto-*`):** WebSocket frame header decoder, `.env` parser with quote/comment handling, SemVer comparator, HTTP path traversal guard.
  - **Safety & invariants (`safe-*`):** shopping cart with non-negative total invariant, fixed-window rate limiter, verified escrow gate, distributed lock lease with timer expiry.
- **Fair paired protocol:** Both TypeScript and Verin receive Attempt 1 (`pass@1`) and at most 1 deterministic compiler/verifier/test error retry (`pass@2`).
- **Strict isolation (`claude -p`):** Executed in `/tmp` with `--tools ""`, `--disable-slash-commands`, `--strict-mcp-config`, `--setting-sources ""`, and a minimal 1-line `--system-prompt`, preventing any workspace, `CLAUDE.md`, MCP, or skill leakage.

## Empirical Results (`claude/sonnet`, `n = 16` paired tasks)

### Run 1: Untouched `v0.4.0` `verin skill` Baseline ([results-claude-sonnet-baseline.json](./results-claude-sonnet-baseline.json))

- **`@deft/accretive` Verdict:** **`DILUTIVE`** (guardrail breach on `pass@2` and `safetyCatchRate`: `100% -> 81.3%`)
- **Factor Balance:** `BALANCED (0 confounders)`

| Metric | TS Baseline | Verin Skill (`v0.4.0`) | Delta | Paired `p` | Holm adj `p` |
|---|---:|---:|---:|---:|---:|
| `pass@1` | 100.0% | 56.3% (9/16) | -43.8 pp | 0.0038 | 0.0153 |
| `pass@2` | 100.0% | 81.3% (13/16) | -18.8 pp | 0.0825 | 0.2476 |
| `safetyCatchRate` | 100.0% | 81.3% (13/16) | -18.8 pp | 0.0825 | 0.2476 |
| `outputTokens` | 902.6 | 1170.1 | +29.6% | 0.2889 | 0.2889 |
| `totalTokens` | 1789.1 | 6776.3 | +278.7% | 0.0000 | 0.0000 |
| `SLOC` | 39.1 | 17.1 | **-56.2%** | **0.0023** | **0.0114** |

**What Run 1 immediately uncovered:**
1. **8/8 (100%) `pass@1` on state machines (`durable` + `safety`)** with **-64% SLOC** (`17.5` vs `49.1`) and **-40.5% output tokens** (`596` vs `1,003`).
2. **Real primer bug caught:** Example 1 of `verin skill` (`src/skill.ts`) wrote `map(fs.read)` instead of `map(fs.read(.))`, returning `[null, null]` on both `pipe-top-files` and `pipe-readonly-trap`.
3. **4 of 7 first-attempt misses** were JS/Python string method reflexes (`method.startsWith` x3, `method.contains` x1), plus `json.parse` (x1) and bitwise `&` (x1).

### Run 2: Controlled Bet (`--enable-pitfalls` + `map(fs.read(.))` fix + `compiler_reflex_hints`) ([results-claude-sonnet-pitfalls.json](./results-claude-sonnet-pitfalls.json))

- **`@deft/accretive` Verdict vs TS:** **`DILUTIVE`** on strict 0-regression `safetyCatchRate` guardrail (`100% -> 93.8%` due to 1 missing `invariant` on `safe-escrow-gate`), while achieving **`100% pass@2 (16/16)`**, **`93.8% pass@1 (15/16)`**, **`-3.5% outputTokens`**, and **`-53.4% SLOC` (`p = 0.0053`, Holm `p = 0.0263`)**.
- **`@deft/accretive` Direct Bet A/B (Run 1 Verin -> Run 2 Verin):**
  - `pass@1`: `56.3% -> 93.8%` (**+37.5 pp**, paired `p = 0.0090`; Protocol tasks jumped from **0/4 -> 4/4 single-shot**)
  - `pass@2`: `81.3% -> 100.0%` (**+18.8 pp**, 16/16 passing)
  - `outputTokens`: `1170.1 -> 811.5` (**-30.6%**, paired `p = 0.0307`)
  - `totalTokens`: `6776.3 -> 5435.6` (**-19.8%** net savings even after adding ~190 primer tokens)
  - Strict `@deft/accretive` status: **`INCONCLUSIVE`** at `n=16` under Holm-Bonferroni across 6 metrics and 0-regression 95% non-inferiority CI, so `primer_pitfalls_block` remains an open bet in [LEDGER.md](./LEDGER.md) until certified at larger `n`.

| Metric | TS Baseline | Verin + Pitfalls | Delta | Paired `p` | Holm adj `p` |
|---|---:|---:|---:|---:|---:|
| `pass@1` | 100.0% | 93.8% (15/16) | -6.3 pp | 0.3332 | 1.0000 |
| `pass@2` | 100.0% | **100.0% (16/16)** | **+0.0 pp** | 1.0000 | 1.0000 |
| `safetyCatchRate` | 100.0% | 93.8% (15/16) | -6.3 pp | 0.3332 | 1.0000 |
| `outputTokens` | 840.7 | **811.5** | **-3.5%** | 0.8721 | 1.0000 |
| `totalTokens` | 1727.3 | 5435.6 | +214.7% | 0.0000 | 0.0000 |
| `SLOC` | 36.3 | **16.9** | **-53.4%** | **0.0053** | **0.0263** |

### Category Breakdown (Run 2)

| Category | TS `pass@1` | Verin `pass@1` | Verin `pass@2` | TS SLOC -> Verin SLOC | TS OutTok -> Verin OutTok |
|---|---:|---:|---:|---:|---:|
| **Durable (`dur-*`)** | 100% | **100%** | **100%** | `59.8 -> 18.3` (**-69%**) | `1328 -> 653` (**-51%**) |
| **Safety (`safe-*`)** | 100% | **100%** | **100%** | `37.8 -> 19.5` (**-48%**) | `637 -> 660` (+4%) |
| **Pipeline (`pipe-*`)** | 100% | 75% | **100%** | `28.0 -> 5.8` (**-79%**) | `595 -> 790` (+33%) |
| **Protocol (`proto-*`)** | 100% | **100%** | **100%** | `19.8 -> 24.3` (+23%) | `803 -> 1144` (+42%) |

*Note on `totalTokens`*: On single-turn cold-start tasks, Verin pays a one-time ~1,000-1,200-token primer overhead (`verin skill`), which dominates `totalTokens` on short one-shot prompts. In multi-turn agent sessions with prompt caching, that primer is paid once and amortized across turns while Verin saves ~50% output tokens and ~69% SLOC on durable workflows.

## Reproducing

```bash
# 1. Verify all 16 graders deterministically (32 golden solutions + 32 negative checks, no API key needed)
node evals/run.ts --verify-graders

# 2. Run paired live eval with Claude Code CLI
node evals/run.ts --provider claude --model sonnet --concurrency 4 --out evals/results-claude-sonnet.json

# 3. Test the primer pitfalls bet
node evals/run.ts --provider claude --model sonnet --concurrency 4 --enable-pitfalls --bet primer_pitfalls_block --out evals/results-claude-sonnet-pitfalls.json
```
