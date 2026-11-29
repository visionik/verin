# Verin vs. TypeScript Multi-Model Paired LLM Evaluation Harness

A reproducible, paired LLM coding benchmark comparing **TypeScript (`ts_baseline`)** against **Verin + `verin skill` primer (`verin_skill`)** across **3 models / 2 vendors (`n = 48` paired tasks: Anthropic Claude Sonnet, Anthropic Claude Haiku, OpenAI Codex)**, governed by [`@deft/accretive`](https://github.com/deftai/accretive) unit-economics, paired t-tests, Holm-Bonferroni correction, 95% CI non-inferiority guardrails, and factor-balance checking.

## Multi-Model Results (`compact_primer_v2`, 1,207 approx tokens, `n = 48` paired tasks)

| Model (Provider) | `pass@1` (TS -> Verin) | `pass@2` (TS -> Verin) | `safetyCatchRate` | `outputTokens` (TS -> Verin) | `SLOC` (TS -> Verin) | Report |
|---|---:|---:|---:|---:|---:|---|
| **Claude Sonnet** (`claude`) | 100.0% -> **100.0% (16/16)** | 100.0% -> **100.0%** | **100.0%** | `862 -> 729` (**-15.5%**) | `35.5 -> 16.9` (**-52.3%**, Holm `p=0.0393`) | [sonnet-v2.json](./results-claude-sonnet-v2.json) |
| **OpenAI Codex** (`codex`) | 93.8% -> **100.0% (16/16)** | 100.0% -> **100.0%** | **100.0%** | `391 -> 242` (**-38.1%**) | `30.1 -> 20.1` (**-33.4%**) | [codex-v2.json](./results-codex-v2.json) |
| **Claude Haiku** (`claude`) | 93.8% -> **87.5% (14/16)** | 100.0% -> **100.0% (16/16)** | 93.8% | `1223 -> 1076` (**-12.0%**) | `41.3 -> 20.7` (**-49.9%**, Holm `p=0.0293`) | [haiku-v2.json](./results-claude-haiku-v2.json) |
| **Frontier (`Sonnet + Codex`, `n = 32`)** | 96.9% -> **100.0% (32/32)** | 100.0% -> **100.0%** | **100.0%** | `627 -> 486` (**-22.5%**) | `32.8 -> 18.5` (**-43.6%**, Holm `p=0.0109`) | Pooled Frontier |
| **Pooled All 3 Models (`n = 48`)** | 95.8% -> **95.8% (46/48)** | 100.0% -> **100.0% (48/48)** | 97.9% | `826 -> 683` (**-17.3%**) | `35.6 -> 19.2` (**-46.1%**, Holm `p=0.0001`) | Pooled All |

## Controlled `@deft/accretive` Bet Progression (`n = 48` Multi-Model)

1. **Bet 1 (`primer_pitfalls_block` + `compiler_reflex_hints`, Sonnet `n=16`):** Fixed `map(fs.read(.))` bug in `src/skill.ts` and added zero-token-cost reflex hints in `src/host.ts` / `src/lexer.ts`. Lifted Sonnet `pass@1` `56.3% -> 100.0%` (Holm `p=0.0230`), cut `outputTokens` `-33.3%` (Holm `p=0.0369`), and cut `totalTokens` `-30.6%` (Holm `p=0.0286`).
2. **Bet 2 (`compact_primer_v2`, ALL 3 Models `n=48`):** Compacted `verin skill` from `1,498` -> `1,207` approx tokens (`-19.4%`) while clarifying state-only `repeat`, `fs.read(.) -> { path, text, lines, bytes }`, and `} else {` formatting + stripping leading `./` in `fs.glob`. Direct paired A/B vs `v0.4.1` (`n=48`):
   - `totalTokens`: `11,619.5 -> 9,373.5` (**`-19.3%`**, paired `p = 0.0034`, **Holm-Bonferroni significant `p = 0.0206`**)
   - `pass@1`: `81.3% -> 95.8%` (**`+14.6 pp`**, paired `p = 0.0180`, matching TypeScript `95.8%`)
   - `pass@2`: `93.8% -> 100.0%` (**`48/48`**, zero failures across Sonnet, Codex, and Haiku)
   - `outputTokens`: `823.9 -> 682.5` (**`-17.2%`**, paired `p = 0.0181`)

## Reproducing

```bash
# 1. Verify all 16 graders deterministically (32 golden solutions + 32 negative checks)
node evals/run.ts --verify-graders

# 2. Re-run the paired eval on Claude Sonnet, Claude Haiku, or OpenAI Codex
node evals/run.ts --provider claude --model sonnet --concurrency 4 --out evals/results-claude-sonnet-v2.json
node evals/run.ts --provider claude --model haiku  --concurrency 4 --out evals/results-claude-haiku-v2.json
node evals/run.ts --provider codex  --model default --concurrency 3 --out evals/results-codex-v2.json
```
