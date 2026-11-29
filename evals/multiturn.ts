#!/usr/bin/env node
/**
 * Reproducible Multi-Turn Cached Agent Session Eval (Verin vs. TypeScript).
 *
 * Unlike isolated single-turn prompts (where the ~1,000-token `verin skill` primer is paid
 * fresh on every prompt), real agent sessions put `verin skill` in the cached system prompt
 * ONCE on Turn 1 and reuse the prompt cache across Turns 2..4 via `claude --resume <session_id>`.
 *
 * Runs 4 independent 4-turn engineering sprints (16 paired turns per arm = 32 graded turns),
 * recording real Anthropic usage counters (`input_tokens`, `cache_creation_input_tokens`,
 * `cache_read_input_tokens`, `output_tokens`, `total_cost_usd`), deterministic pass@1 / pass@2 /
 * safetyCatchRate, and SLOC — analyzed with `@deft/accretive` paired t-tests & Holm adjustment.
 */
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { compile, getAgentPrimer, verifyWasm } from "../src/index.ts";
import { loadAccretive } from "./accretive.ts";
import { EVAL_TASKS_HARD } from "./tasks-hard.ts";
import { countSloc, EVAL_TASKS, type EvalTask } from "./tasks.ts";

interface SessionSpec {
  id: string;
  title: string;
  taskIds: string[];
}

const SESSIONS: SessionSpec[] = [
  {
    id: "sess-durable-concurrency",
    title: "Durable Workflows & Concurrent Statecharts (4 turns)",
    taskIds: ["dur-deploy-gate", "dur-circuit-breaker", "hard-par-preflight", "hard-race-quote"],
  },
  {
    id: "sess-safety-transact",
    title: "Transactions & Formally Verified Safety Traps (4 turns)",
    taskIds: ["safe-escrow-gate", "hard-transact-saga", "hard-trap-double-refund", "hard-trap-two-man-launch"],
  },
  {
    id: "sess-binary-protocols",
    title: "Wire Protocols & Binary Frame Codecs (4 turns)",
    taskIds: ["proto-ws-frame", "hard-frame-codec", "hard-h2-u24-frame", "hard-cursor-kv-varint"],
  },
  {
    id: "sess-evolution-views",
    title: "Handshakes, List-Match Queues, Migrations & Views (4 turns)",
    taskIds: ["hard-postpone-handshake", "hard-list-match-queue", "hard-migrate-v2", "hard-param-views-inventory"],
  },
];

const ALL_TASKS = new Map<string, EvalTask>([...EVAL_TASKS, ...EVAL_TASKS_HARD].map((t) => [t.id, t]));

interface ClaudeTurnResult {
  sessionId: string;
  text: string;
  inputTokens: number;
  cacheCreateTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  costUsd: number;
  wallMs: number;
}

function extractCode(raw: string): string {
  const fences = [...raw.matchAll(/```[a-zA-Z0-9_-]*\n([\s\S]*?)```/g)].map((m) => m[1].trim());
  if (fences.length > 0) return fences.sort((a, b) => b.length - a.length)[0];
  return raw.trim();
}

function buildVerinCounterexampleHint(code: string): string {
  try {
    const { wasm } = compile(code, { mode: "safe" });
    const proof = verifyWasm(wasm, { maxDepth: 12, maxStates: 500 });
    if (!proof.ok && proof.violation) {
      const trace = (proof.violation.counterexample ?? [])
        .map((s: any, i: number) => `  ${i + 1}. ${s.from} --[${s.event}(${(s.args ?? []).join(", ")})]--> ${s.to}`)
        .join("\n");
      return (
        `\n\n[verifyWasm formal counterexample]\n` +
        `Kind: ${proof.violation.kind}\n` +
        `Message: ${proof.violation.message}\n` +
        (trace ? `Counterexample trace:\n${trace}\n` : "") +
        `Fix the transition/guard/invariant so this counterexample is impossible.`
      );
    }
  } catch {
    // Compiler/parse error already in grader message
  }
  return "";
}

function callClaudeSession(
  model: string,
  systemPrompt: string,
  userPrompt: string,
  cwd: string,
  sessionId?: string,
): Promise<ClaudeTurnResult> {
  const t0 = Date.now();
  return new Promise((res, rej) => {
    const args = [
      "-p",
      "--output-format",
      "json",
      "--tools",
      "",
      "--disable-slash-commands",
      "--strict-mcp-config",
      "--setting-sources",
      "",
      "--system-prompt",
      systemPrompt,
    ];
    if (model && model !== "default") args.push("--model", model);
    if (sessionId) args.push("--resume", sessionId);

    const child = spawn("claude", args, { cwd, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      rej(new Error("claude CLI timed out after 120s"));
    }, 120_000);
    child.stdout.on("data", (d) => (stdout += d.toString("utf8")));
    child.stderr.on("data", (d) => (stderr += d.toString("utf8")));
    child.on("error", (err) => {
      clearTimeout(timer);
      rej(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        return rej(new Error(`claude exited ${code}: ${(stderr || stdout).slice(0, 400)}`));
      }
      try {
        const parsed = JSON.parse(stdout);
        const u = parsed.usage ?? {};
        res({
          sessionId: String(parsed.session_id ?? sessionId ?? ""),
          text: String(parsed.result ?? ""),
          inputTokens: Number(u.input_tokens ?? 0),
          cacheCreateTokens: Number(u.cache_creation_input_tokens ?? 0),
          cacheReadTokens: Number(u.cache_read_input_tokens ?? 0),
          outputTokens: Number(u.output_tokens ?? 0),
          costUsd: Number(parsed.total_cost_usd ?? 0),
          wallMs: Date.now() - t0,
        });
      } catch (e: any) {
        rej(new Error(`Invalid JSON from claude: ${e?.message ?? e}`));
      }
    });
    child.stdin.write(userPrompt);
    child.stdin.end();
  });
}

interface TurnObs {
  sessionId: string;
  turn: number;
  taskId: string;
  arm: "ts" | "verin";
  passAt1: number;
  passAt2: number;
  safetyCatchRate: number;
  sloc: number;
  inputTokens: number;
  cacheCreateTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  billedEqTokens: number; // input + 1.25*cacheCreate + 0.1*cacheRead + 5*output (Anthropic Sonnet weight)
  costUsd: number;
  wallMs: number;
  attempts: number;
  finalError?: string;
}

async function runSessionArm(spec: SessionSpec, arm: "ts" | "verin", model: string): Promise<TurnObs[]> {
  const workDir = mkdtempSync(join(tmpdir(), `verin-mt-${arm}-${spec.id}-`));
  const systemPrompt =
    arm === "ts"
      ? "You are a precise TypeScript (Node 22) code generator. For each task, return ONLY a single ```ts fenced code block with zero surrounding prose."
      : `You are a precise Verin (.verin) code generator. For each task, return ONLY a single \`\`\`verin fenced code block with zero surrounding prose.\n\n${getAgentPrimer()}`;

  const obs: TurnObs[] = [];
  let claudeSessionId: string | undefined;
  try {
    for (let idx = 0; idx < spec.taskIds.length; idx++) {
      const task = ALL_TASKS.get(spec.taskIds[idx])!;
      const taskPrompt =
        arm === "ts"
          ? `Task ${idx + 1}: ${task.title}\n\n${task.promptCommon}\n\nTypeScript Contract:\n${task.promptTsContract}\n\nReturn ONLY a single \`\`\`ts fenced code block.`
          : `Task ${idx + 1}: ${task.title}\n\n${task.promptCommon}\n\nVerin Contract:\n${task.promptVerinContract}\n\nReturn ONLY a single \`\`\`verin fenced code block.`;

      const r1 = await callClaudeSession(model, systemPrompt, taskPrompt, workDir, claudeSessionId);
      claudeSessionId = r1.sessionId;
      let code = extractCode(r1.text);
      let g = arm === "ts" ? await task.gradeTs(code) : await task.gradeVerin(code);

      let inputTokens = r1.inputTokens;
      let cacheCreateTokens = r1.cacheCreateTokens;
      let cacheReadTokens = r1.cacheReadTokens;
      let outputTokens = r1.outputTokens;
      let costUsd = r1.costUsd;
      let wallMs = r1.wallMs;
      let attempts = 1;
      const passAt1 = g.passed ? 100 : 0;

      if (!g.passed) {
        const extraHint = arm === "verin" ? buildVerinCounterexampleHint(code) : "";
        const retryPrompt =
          `Your previous ${arm === "ts" ? "TypeScript" : "Verin"} solution for Task ${idx + 1} (${task.id}) failed deterministic verification with:\n` +
          `${g.error ?? "assertion failure"}${extraHint}\n\n` +
          `Fix the issue and return ONLY the corrected \`\`\`${arm === "ts" ? "ts" : "verin"} fenced code block.`;
        const r2 = await callClaudeSession(model, systemPrompt, retryPrompt, workDir, claudeSessionId);
        claudeSessionId = r2.sessionId;
        code = extractCode(r2.text);
        g = arm === "ts" ? await task.gradeTs(code) : await task.gradeVerin(code);
        inputTokens += r2.inputTokens;
        cacheCreateTokens += r2.cacheCreateTokens;
        cacheReadTokens += r2.cacheReadTokens;
        outputTokens += r2.outputTokens;
        costUsd += r2.costUsd;
        wallMs += r2.wallMs;
        attempts = 2;
      }

      const billedEqTokens =
        inputTokens + 1.25 * cacheCreateTokens + 0.1 * cacheReadTokens + 5.0 * outputTokens;
      obs.push({
        sessionId: spec.id,
        turn: idx + 1,
        taskId: task.id,
        arm,
        passAt1,
        passAt2: g.passed ? 100 : 0,
        safetyCatchRate: g.safetyPassed ? 100 : 0,
        sloc: countSloc(code),
        inputTokens,
        cacheCreateTokens,
        cacheReadTokens,
        outputTokens,
        billedEqTokens,
        costUsd,
        wallMs,
        attempts,
        finalError: g.passed ? undefined : g.error,
      });
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
  return obs;
}

async function main() {
  const args = process.argv.slice(2);
  const getArg = (flag: string, fallback: string) => {
    const i = args.indexOf(flag);
    return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
  };
  const model = getArg("--model", "sonnet");
  const outPath = getArg("--out", resolve("evals", `results-multiturn-claude-${model}.json`));

  console.log(
    `Running 4 multi-turn cached sessions (16 paired turns/arm, primer=${Math.ceil(getAgentPrimer().length / 4)} approx tok) via claude/${model}...`,
  );

  // Run the 4 independent sessions in parallel (each session runs TS and Verin sequentially inside its own temp dir)
  const results = await Promise.all(
    SESSIONS.map(async (spec) => {
      const [tsObs, verinObs] = await Promise.all([
        runSessionArm(spec, "ts", model),
        runSessionArm(spec, "verin", model),
      ]);
      const tsCost = tsObs.reduce((a, b) => a + b.costUsd, 0);
      const vCost = verinObs.reduce((a, b) => a + b.costUsd, 0);
      const tsOut = tsObs.reduce((a, b) => a + b.outputTokens, 0);
      const vOut = verinObs.reduce((a, b) => a + b.outputTokens, 0);
      const tsPass = tsObs.filter((o) => o.passAt2 === 100).length;
      const vPass = verinObs.filter((o) => o.passAt2 === 100).length;
      console.log(
        `  [${spec.id}] TS: ${tsPass}/4 ($${tsCost.toFixed(4)}, ${tsOut} out) | Verin: ${vPass}/4 ($${vCost.toFixed(4)}, ${vOut} out)`,
      );
      return { spec, tsObs, verinObs };
    }),
  );

  const tsAll = results.flatMap((r) => r.tsObs);
  const verinAll = results.flatMap((r) => r.verinObs);

  const acc = await loadAccretive();
  const pairMetric = (key: keyof TurnObs) =>
    acc.pairedTTest(
      tsAll.map((b, i) => ({
        baseline: Number(b[key]),
        treatment: Number(verinAll[i][key]),
      })),
    );

  const metrics = {
    passAt1: pairMetric("passAt1"),
    passAt2: pairMetric("passAt2"),
    safetyCatchRate: pairMetric("safetyCatchRate"),
    outputTokens: pairMetric("outputTokens"),
    billedEqTokens: pairMetric("billedEqTokens"),
    costUsd: pairMetric("costUsd"),
    sloc: pairMetric("sloc"),
  };
  const holm = acc.adjustPValues(
    Object.fromEntries(Object.entries(metrics).map(([k, v]: [string, any]) => [k, v.pValue])),
    "holm",
    0.05,
  );

  const avg = (list: TurnObs[], k: keyof TurnObs) =>
    list.reduce((a, o) => a + Number(o[k]), 0) / list.length;
  const sum = (list: TurnObs[], k: keyof TurnObs) =>
    list.reduce((a, o) => a + Number(o[k]), 0);

  console.log(`\n=== Multi-Turn Cached Session Eval: Verin vs TypeScript (claude/${model}, 4 sessions x 4 turns = 16 paired turns) ===`);
  const rows: Array<[string, keyof TurnObs, (n: number) => string]> = [
    ["pass@1", "passAt1", (n) => `${n.toFixed(1)}%`],
    ["pass@2", "passAt2", (n) => `${n.toFixed(1)}%`],
    ["safetyCatchRate", "safetyCatchRate", (n) => `${n.toFixed(1)}%`],
    ["outputTokens/turn", "outputTokens", (n) => n.toFixed(1)],
    ["billedEqTok/turn", "billedEqTokens", (n) => n.toFixed(1)],
    ["costUsd/turn", "costUsd", (n) => `$${n.toFixed(4)}`],
    ["SLOC/turn", "sloc", (n) => n.toFixed(1)],
  ];
  console.log("Metric             | TS Baseline | Verin Cached | Delta     | Paired p | Holm p");
  console.log("-------------------|-------------|--------------|-----------|----------|-------");
  for (const [label, key, fmt] of rows) {
    const b = avg(tsAll, key);
    const t = avg(verinAll, key);
    const pct = b ? `${t >= b ? "+" : ""}${(((t - b) / Math.abs(b)) * 100).toFixed(1)}%` : "0.0%";
    const p = (metrics as any)[key].pValue;
    const hp = (holm as any)[key].adjustedP;
    console.log(
      `${label.padEnd(18)} | ${fmt(b).padStart(11)} | ${fmt(t).padStart(12)} | ${pct.padStart(9)} | ${p.toFixed(4).padStart(8)} | ${hp.toFixed(4).padStart(6)}`,
    );
  }
  console.log(
    `\nTotal 4-session billed USD: TS=$${sum(tsAll, "costUsd").toFixed(4)} -> Verin=$${sum(verinAll, "costUsd").toFixed(4)} (${(((sum(verinAll, "costUsd") - sum(tsAll, "costUsd")) / sum(tsAll, "costUsd")) * 100).toFixed(1)}%)`,
  );
  console.log(
    `Total cache hits (Turns 2-4): TS=${sum(tsAll.filter((o) => o.turn > 1), "cacheReadTokens")} tok | Verin=${sum(verinAll.filter((o) => o.turn > 1), "cacheReadTokens")} tok`,
  );

  writeFileSync(
    outPath,
    JSON.stringify(
      {
        model,
        primerChars: getAgentPrimer().length,
        primerApproxTokens: Math.ceil(getAgentPrimer().length / 4),
        sessions: SESSIONS,
        tsObs: tsAll,
        verinObs: verinAll,
        summary: {
          tsTotalCostUsd: sum(tsAll, "costUsd"),
          verinTotalCostUsd: sum(verinAll, "costUsd"),
          tsTotalOutputTokens: sum(tsAll, "outputTokens"),
          verinTotalOutputTokens: sum(verinAll, "outputTokens"),
          tsTotalBilledEqTokens: sum(tsAll, "billedEqTokens"),
          verinTotalBilledEqTokens: sum(verinAll, "billedEqTokens"),
        },
        metrics,
        holm,
      },
      null,
      2,
    ),
    "utf8",
  );
  console.log(`Saved multi-turn results -> ${outPath}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
