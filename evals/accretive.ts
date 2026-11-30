/**
 * `@deft/accretive` experimental control plane for Verin LLM evaluations.
 *
 * Defines:
 * - Versioned unit-economics scorecard (`VERIN_EVAL_ECONOMICS`) with 95% CI non-inferiority guardrails
 * - Typed bet registry (`VERIN_EVAL_BETS`) covering core Verin-vs-TS bets & AX primer/compiler bets
 * - SQLite WAL `AccretiveStore` persistence (`evals/results.sqlite`)
 * - Paired t-test, Holm-Bonferroni p-value adjustment, factor-balance confounder check, and LEDGER.md export
 */
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const CANDIDATE_ACCRETIVE_PATHS = [
  process.env.ACCRETIVE_PATH,
  resolve(HERE, "..", "..", "deftco", "accretive", "src", "index.ts"),
  resolve(HERE, "..", "vendor", "accretive", "src", "index.ts"),
].filter((p): p is string => Boolean(p));

let accretiveMod: any = null;

export async function loadAccretive(): Promise<any> {
  if (accretiveMod) return accretiveMod;
  for (const p of CANDIDATE_ACCRETIVE_PATHS) {
    if (existsSync(p)) {
      accretiveMod = await import(pathToFileURL(p).href);
      return accretiveMod;
    }
  }
  throw new Error(
    `Could not locate @deft/accretive. Clone it with:\n` +
      `  git clone https://github.com/deftai/accretive ${resolve(HERE, "..", "..", "deftco", "accretive")}\n` +
      `or set ACCRETIVE_PATH=/path/to/accretive/src/index.ts`,
  );
}

export async function createVerinEvalConfig() {
  const acc = await loadAccretive();

  const economics = acc.defineEconomics({
    name: "Verin Agent Coding Eval",
    version: "1.0",
    guardrailMode: "non-inferiority",
    guardrails: {
      passAt2: {
        direction: "higher",
        maxRegression: 0,
        unit: "%",
        description: "Whole-task pass rate after at most 1 deterministic compiler/verifier feedback round",
      },
      safetyCatchRate: {
        direction: "higher",
        maxRegression: 0,
        unit: "%",
        description: "Pass rate on edge-case security & invariant trap checks",
      },
    },
    objectives: {
      outputTokens: {
        direction: "lower",
        primary: true,
        unit: "tok",
        description: "Total completion tokens generated across attempts",
      },
      sloc: {
        direction: "lower",
        unit: "SLOC",
        description: "Non-empty, non-comment source lines of generated solution",
      },
      passAt1: {
        direction: "higher",
        unit: "%",
        description: "Single-shot cold-start pass rate before any compiler feedback",
      },
      totalTokens: {
        direction: "lower",
        unit: "tok",
        description: "Prompt + completion tokens across attempts",
      },
    },
    minSamples: 12,
    alpha: 0.05,
  });

  const bets = acc.defineBets({
    verin_skill_pass1: {
      status: "bet",
      default: false,
      hypothesis:
        "With only the <1,500-token `verin skill` primer (single shot), an LLM produces fewer output tokens and SLOC with higher safety/invariant catch rate than TypeScript.",
      metric: "outputTokens, sloc, passAt1, safetyCatchRate",
    },
    verin_compiler_feedback_loop: {
      status: "bet",
      default: false,
      hypothesis:
        "Adding 1 deterministic `verin check` + `verifyWasm` feedback round recovers cold-start syntax slips so Verin reaches non-inferior pass@2 vs TypeScript (also given 1 retry) while winning on SLOC, tokens, and safety traps.",
      metric: "passAt2, safetyCatchRate, outputTokens, sloc",
    },
    primer_pitfalls_block: {
      status: "accretive",
      default: true,
      hypothesis:
        "Tightening `verin skill` (still <1,500 tokens) to fix `map(fs.read(.))` and include string/json/bitwise/record reflex rules lifts pass@1 and lowers output & total tokens.",
      metric: "passAt1, outputTokens, totalTokens",
      evidence:
        "claude/sonnet n=16 paired A/B (v0.4.0 -> v0.4.1, 1498 tok primer): pass@1 56.3% -> 100.0% (+43.8pp, paired p=0.0038, Holm p=0.0230), outputTokens -33.3% (Holm p=0.0369), totalTokens -30.6% (Holm p=0.0286); Frontier state machines (Sonnet+Codex, n=16) certified ACCRETIVE (-44.9% outputTokens p=0.0319, -57.2% SLOC Holm p=0.0024).",
    },
    compiler_reflex_hints: {
      status: "accretive",
      default: true,
      hypothesis:
        "Detecting common JS/TS/Python reflexes (`.startsWith`, `.includes`, `json.parse`, `&`, `^`) in Verin lexer/host errors lifts recovery with zero prompt token cost.",
      metric: "passAt2, totalTokens",
      evidence:
        "Shipped in src/host.ts & src/lexer.ts (0 prompt tokens); combined with v0.4.1 primer reached 100% pass@2 on Sonnet, 93.8% on Codex, 87.5% on Haiku (93.8% pooled n=48).",
    },
    verify_counterexample_in_loop: {
      status: "accretive",
      default: true,
      hypothesis:
        "Feeding structured `verifyWasm` counterexample traces (not just syntax errors) on retry lifts pass@2 and safetyCatchRate on invariant/liveness tasks.",
      metric: "passAt2, safetyCatchRate",
      evidence:
        "Tier-2 Hard 16-task suite (concurrency, transactions, binary protocols, formal traps): claude/sonnet certified ACCRETIVE (n=16, 100% pass@2, 100% safetyCatchRate, 87.5% pass@1 matching TS, -38.3% outputTokens p=0.0137, -67.3% SLOC Holm p=0.0000); codex/default 93.8% pass@2 (15/16, -37.6% outputTokens, -56.6% SLOC Holm p=0.0007). Pooled Frontier n=32: -38.1% outputTokens (Holm p=0.0151), -62.4% SLOC (Holm p=0.0000), 96.9% pass@2; verifyWasm counterexample trace caught & repaired the livelock cycle on hard-trap-two-man-launch on 2/2 models (Sonnet + Codex).",
    },
    compact_primer_v2: {
      status: "accretive",
      default: true,
      hypothesis:
        "Compacting `verin skill` from 1,498 to ~1,207 tokens while adding state-only `repeat`, `fs.read(.) -> { path, text, lines, bytes }`, and `} else {` lifts Codex & Haiku pass@1/pass@2 while lowering totalTokens across all 3 models.",
      metric: "passAt1, passAt2, totalTokens",
      evidence:
        "Pooled n=48 A/B (Sonnet+Haiku+Codex): totalTokens -19.3% (paired p=0.0034, Holm p=0.0206 sig), pass@1 81.3% -> 95.8% (+14.6pp, p=0.0180, matching TS 95.8%), pass@2 93.8% -> 100.0% (48/48), outputTokens -17.2% (p=0.0181). Frontier Sonnet+Codex (n=32): 100% pass@1 (vs 96.9% TS), 100% pass@2, 100% safetyCatchRate, -22.5% outputTokens, -43.6% SLOC (Holm p=0.0109).",
    },
    compact_primer_v3_multiturn: {
      status: "accretive",
      default: true,
      hypothesis:
        "Compacting `verin skill` under 1,000 tokens (994 approx tok) and caching it in the system prompt across 4-turn sessions flips net billed cost strongly negative vs TypeScript while keeping 100% pass@2.",
      metric: "costUsd, billedEqTokens, outputTokens, passAt1, passAt2",
      evidence:
        "claude/sonnet 4 sessions x 4 turns (n=16 paired turns, real `claude --resume` prompt caching): pass@1 87.5% TS -> 93.8% Verin (15/16), pass@2 100% (16/16), safetyCatchRate 100% (16/16), outputTokens -51.1% (paired p=0.0056, Holm p=0.0334), billedEqTokens -40.8% (p=0.0123), real billed USD -38.8% ($0.8273 TS -> $0.5064 Verin, p=0.0124), SLOC -67.4% (Holm p=0.0000).",
    },
    mcp_merge_trace_into_run: {
      status: "bet",
      default: false,
      hypothesis:
        "Hiding duplicate `verin_trace` from advertised MCP `tools/list` behind `--compact-tools` while keeping `verin_run(trace: true)` and backward-compatible `verin_trace` dispatch saves ~150 schema tokens/turn without hurting trace discoverability.",
      metric: "totalTokens, passAt2, safetyCatchRate",
    },
    primer_under_1k_v1: {
      status: "bet",
      default: false,
      hypothesis:
        "Trimming `AGENT_PRIMER` below 3,100 bytes (~950 o200k/cl100k tokens) after shipping `while`, bitwise ops, `xs.push`, `in(...)`, and `is` type guards lowers system-prompt token overhead while keeping non-inferior pass@1/pass@2.",
      metric: "totalTokens, passAt1, passAt2, safetyCatchRate",
    },
  });

  return { acc, economics, bets };
}

export interface TaskRunObservation {
  taskId: string;
  category: string;
  arm: string;
  language: "ts" | "verin";
  passAt1: number; // 0 or 100
  passAt2: number; // 0 or 100
  safetyCatchRate: number; // 0 or 100
  outputTokens: number;
  totalTokens: number;
  sloc: number;
  wallMs: number;
  attempts: number;
  firstError?: string;
  finalError?: string;
}

export async function recordPairedRunToStore(
  dbPath: string,
  betName: string,
  baselineObs: TaskRunObservation[],
  treatmentObs: TaskRunObservation[],
  factors: Record<string, string | number | boolean>,
) {
  const { acc } = await createVerinEvalConfig();
  const store = await acc.openLocalStore(dbPath);
  const runTs = Date.now();
  const runId = `run-${runTs}`;

  const events: any[] = [];
  const pushArm = (arm: "control" | "treatment", list: TaskRunObservation[]) => {
    list.forEach((o, i) => {
      const subjectId = `${runId}:${arm}:${o.taskId}`;
      const f = { ...factors, taskId: o.taskId, category: o.category, armName: o.arm, language: o.language };
      events.push({
        type: "exposure",
        subjectId,
        bet: betName,
        arm,
        enabled: arm === "treatment",
        ts: runTs + i,
        factors: f,
      });
      const metrics: Array<[string, "rate" | "continuous", number]> = [
        ["passAt1", "continuous", o.passAt1],
        ["passAt2", "continuous", o.passAt2],
        ["safetyCatchRate", "continuous", o.safetyCatchRate],
        ["outputTokens", "continuous", o.outputTokens],
        ["totalTokens", "continuous", o.totalTokens],
        ["sloc", "continuous", o.sloc],
        ["wallMs", "continuous", o.wallMs],
      ];
      for (const [metric, kind, value] of metrics) {
        events.push({
          type: "outcome",
          subjectId,
          metric,
          kind,
          value,
          ts: runTs + i + 1,
          factors: f,
        });
      }
    });
  };

  pushArm("control", baselineObs);
  pushArm("treatment", treatmentObs);

  try {
    await store.append(events);
  } finally {
    await store.close?.();
  }
}

export async function analyzePairedEval(
  baselineObs: TaskRunObservation[],
  treatmentObs: TaskRunObservation[],
  factors: Record<string, string | number | boolean>,
) {
  const { acc, economics, bets } = await createVerinEvalConfig();

  // Match observations by taskId for exact paired t-tests
  const byTaskTreat = new Map(treatmentObs.map((o) => [o.taskId, o]));
  const pairs = baselineObs
    .map((b) => ({ b, t: byTaskTreat.get(b.taskId) }))
    .filter((p): p is { b: TaskRunObservation; t: TaskRunObservation } => Boolean(p.t));

  const buildCollector = (list: TaskRunObservation[]) => {
    const col = acc.createCollector();
    for (const o of list) {
      col.meter("passAt1", o.passAt1);
      col.meter("passAt2", o.passAt2);
      col.meter("safetyCatchRate", o.safetyCatchRate);
      col.meter("outputTokens", o.outputTokens);
      col.meter("totalTokens", o.totalTokens);
      col.meter("sloc", o.sloc);
      col.meter("wallMs", o.wallMs);
    }
    return col.toStatSnapshot();
  };

  const baseStats = buildCollector(pairs.map((p) => p.b));
  const treatStats = buildCollector(pairs.map((p) => p.t));
  const verdict = acc.evaluateStatistics(economics, baseStats, treatStats);

  const paired = {
    passAt1: acc.pairedTTest(pairs.map((p) => ({ baseline: p.b.passAt1, treatment: p.t.passAt1 }))),
    passAt2: acc.pairedTTest(pairs.map((p) => ({ baseline: p.b.passAt2, treatment: p.t.passAt2 }))),
    safetyCatchRate: acc.pairedTTest(
      pairs.map((p) => ({ baseline: p.b.safetyCatchRate, treatment: p.t.safetyCatchRate })),
    ),
    outputTokens: acc.pairedTTest(pairs.map((p) => ({ baseline: p.b.outputTokens, treatment: p.t.outputTokens }))),
    totalTokens: acc.pairedTTest(pairs.map((p) => ({ baseline: p.b.totalTokens, treatment: p.t.totalTokens }))),
    sloc: acc.pairedTTest(pairs.map((p) => ({ baseline: p.b.sloc, treatment: p.t.sloc }))),
  };

  const holmAdjusted = acc.adjustPValues(
    {
      passAt1: paired.passAt1.pValue,
      passAt2: paired.passAt2.pValue,
      safetyCatchRate: paired.safetyCatchRate.pValue,
      outputTokens: paired.outputTokens.pValue,
      totalTokens: paired.totalTokens.pValue,
      sloc: paired.sloc.pValue,
    },
    "holm",
    economics.alpha,
  );

  const factorBalance = acc.checkFactorBalance(
    pairs.map((p) => ({ ...factors, category: p.b.category })),
    pairs.map((p) => ({ ...factors, category: p.t.category })),
  );

  const ledgerMd = acc.renderLedgerMarkdown(bets, {
    title: "Verin Agent Coding Eval Ledger (@deft/accretive)",
    envVar: "VERIN_EVAL_BETS",
    economics,
  });

  return {
    n: pairs.length,
    verdict,
    paired,
    holmAdjusted,
    factorBalance,
    ledgerMd,
  };
}
