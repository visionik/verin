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
      status: "bet",
      default: false,
      hypothesis:
        "Appending a ~200-token TS/Python reflex pitfalls block to `verin skill` lifts Verin pass@1 enough to reduce total tokens (prompt + retries).",
      metric: "passAt1, totalTokens",
    },
    compiler_reflex_hints: {
      status: "bet",
      default: false,
      hypothesis:
        "Detecting common JS/TS/Python reflexes (`let`, `function`, `===`, `accept`) in Verin ParseError/CompileError lifts pass@2 recovery with zero prompt token cost.",
      metric: "passAt2, totalTokens",
    },
    verify_counterexample_in_loop: {
      status: "bet",
      default: false,
      hypothesis:
        "Feeding structured `verifyWasm` counterexample traces (not just syntax errors) on retry lifts pass@2 and safetyCatchRate on invariant/liveness tasks.",
      metric: "passAt2, safetyCatchRate",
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
