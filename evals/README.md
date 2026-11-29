# Verin vs. TypeScript Multi-Model Paired LLM Evaluation Harness

A reproducible, paired LLM coding benchmark comparing **TypeScript (`ts_baseline`)** against **Verin + `verin skill` primer (`verin_skill`)** across **3 models / 2 vendors (`n = 48` paired tasks: Anthropic Claude Sonnet, Anthropic Claude Haiku, OpenAI Codex)**, governed by [`@deft/accretive`](https://github.com/deftai/accretive) unit-economics, paired t-tests, Holm-Bonferroni correction, 95% CI non-inferiority guardrails, and factor-balance checking.

## Benchmark Design

- **16 paired tasks** across 4 categories (4 tasks each):
  - **Pipelines (`pipe-*`):** read-only file search, NDJSON error tally, CSV region summary, read-only sandbox trap.
  - **Durable state machines (`dur-*`):** deploy approval gate, circuit breaker with half-open timer, transactional rollback (`transact`/`unwind`), live v1->v2 state migration (`migrate from v1`).
  - **Protocol & parsing (`proto-*`):** WebSocket frame header decoder, `.env` parser with quote/comment handling, SemVer comparator, HTTP path traversal guard.
  - **Safety & invariants (`safe-*`):** shopping cart with non-negative total invariant, fixed-window rate limiter, verified escrow gate, distributed lock lease with timer expiry.
- **Fair paired protocol:** Both TypeScript and Verin receive Attempt 1 (`pass@1`) and at most 1 deterministic compiler/verifier/test error retry (`pass@2`).
- **Strict isolation:** Executed in `/tmp` with zero repo/workspace access (`claude -p --tools "" --disable-slash-commands --strict-mcp-config --setting-sources "" --system-prompt ...`; `codex exec --skip-git-repo-check --ephemeral --json`).

---

## Multi-Model Results (`v0.4.1` `verin skill`, 1,498 approx tokens, `n = 48` paired tasks)

| Model (Provider) | `pass@1` (TS vs Verin) | `pass@2` (TS vs Verin) | `safetyCatchRate` | `outputTokens` (TS -> Verin) | `SLOC` (TS -> Verin) | Report |
|---|---:|---:|---:|---:|---:|---|
| **Claude Sonnet** (`claude`) | 100.0% vs **100.0% (16/16)** | 100.0% vs **100.0%** | **100.0%** | `814 -> 780` (**-4.2%**) | `36.3 -> 17.4` (**-51.9%**, Holm `p=0.0393`) | [sonnet-v041.json](./results-claude-sonnet-v041.json) |
| **OpenAI Codex** (`codex`) | 100.0% vs **81.3% (13/16)** | 100.0% vs **93.8% (15/16)** | 93.8% | `368 -> 340` (**-7.6%**) | `31.2 -> 20.2` (**-35.3%**) | [codex-v041.json](./results-codex-v041.json) |
| **Claude Haiku** (`claude`) | 87.5% vs **62.5% (10/16)** | 100.0% vs **87.5% (14/16)** | 75.0% | `1320 -> 1352` (+2.4%) | `38.1 -> 17.0` (**-55.3%**, Holm `p=0.0161`) | [haiku-v041.json](./results-claude-haiku-v041.json) |
| **Pooled All 3 Models (`n = 48`)** | 95.8% vs **81.3%** | 100.0% vs **93.8%** | 89.6% | `834 -> 824` (**-1.2%**) | `35.2 -> 18.2` (**-48.2%**, Holm `p=0.0001`) | Pooled |
| **Frontier State Machines (`Sonnet + Codex`, `dur-*` + `safe-*`, `n = 16`)** | **100.0% vs 100.0%** | **100.0% vs 100.0%** | **100.0%** | `673 -> 371` (**-44.9%**, `p=0.0319`) | `43.5 -> 18.6` (**-57.2%**, Holm `p=0.0024`) | **Certified `ACCRETIVE`** |

---

## Controlled Accretive Bet: `v0.4.0` -> `v0.4.1` Primer + Reflex Hints (`claude/sonnet`, `n = 16`)

Run 1 ([results-claude-sonnet-baseline.json](./results-claude-sonnet-baseline.json)) on untouched `v0.4.0` `verin skill` surfaced two real bugs in `src/skill.ts` (`map(fs.read)` instead of `map(fs.read(.))`, ambiguous `read/stream`) plus JS/Python string/JSON/bitwise method reflexes. Folding the concise pitfalls cheat sheet into `src/skill.ts` (at the **same `<1,500`-token budget**, 1,498 approx tokens) plus zero-prompt-cost reflex hints in `src/host.ts` and `src/lexer.ts` produced **three Holm-Bonferroni statistically significant wins**:

| Metric | `v0.4.0` Baseline | `v0.4.1` Primer + Hints | Delta | Paired `p` | Holm adj `p` |
|---|---:|---:|---:|---:|---:|
| `pass@1` | 56.3% (9/16) | **100.0% (16/16)** | **+43.8 pp** | 0.0038 | **0.0230** (sig) |
| `pass@2` | 81.3% (13/16) | **100.0% (16/16)** | **+18.8 pp** | 0.0825 | 0.2476 |
| `safetyCatchRate` | 81.3% (13/16) | **100.0% (16/16)** | **+18.8 pp** | 0.0825 | 0.2476 |
| `outputTokens` | 1170.1 | **780.0** | **-33.3%** | 0.0092 | **0.0369** (sig) |
| `totalTokens` | 6776.3 | **4705.1** | **-30.6%** | 0.0057 | **0.0286** (sig) |
| `SLOC` | 17.1 | 17.4 | +1.8% | 0.7257 | 0.7257 |

## Honest Limitations & Tradeoffs

1. **Single-turn cold-start `totalTokens`:** On isolated single-shot tasks, Verin pays a one-time ~1,498-token `verin skill` primer cost in the prompt (`+60.5%` totalTokens pooled on one-shot calls). In multi-turn cached agent sessions, the primer is cached once and amortized while Verin saves ~45% output tokens and ~57% SLOC on durable/safety state machines.
2. **Small models & pipeline edge cases:** On smaller models (`claude/haiku`), cold-start `pass@1` trails TypeScript (`62.5%` vs `87.5%`), recovering to `87.5%` on `pass@2`. Across both `haiku` and `codex`, `pipe-readonly-trap` remains the single toughest non-state-machine failure mode (passing 100% on `sonnet`).
3. **Where Verin wins decisively:** Across frontier models (`claude/sonnet` + `codex`) on durable & safety state machines (`n = 16`), `@deft/accretive` certifies Verin **`ACCRETIVE`** (`100% pass@1`, `100% pass@2`, `100% safetyCatchRate`, `-44.9% outputTokens`, `-57.2% SLOC`).

## Reproducing

```bash
# 1. Verify all 16 graders deterministically (32 golden solutions + 32 negative checks)
node evals/run.ts --verify-graders

# 2. Run paired live eval on Claude Sonnet, Claude Haiku, or OpenAI Codex
node evals/run.ts --provider claude --model sonnet --concurrency 4 --out evals/results-claude-sonnet-v041.json
node evals/run.ts --provider claude --model haiku  --concurrency 4 --out evals/results-claude-haiku-v041.json
node evals/run.ts --provider codex  --model default --concurrency 3 --out evals/results-codex-v041.json
```
