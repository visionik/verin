#!/usr/bin/env node
/**
 * Reproducible Paired LLM Evaluation Harness for Verin vs. TypeScript,
 * governed by `@deft/accretive` unit-economics & paired statistics.
 *
 * Usage:
 *   node evals/run.ts --verify-graders
 *   node evals/run.ts --provider claude --model sonnet --concurrency 4
 *   node evals/run.ts --provider codex --model gpt-5 --concurrency 4
 *   node evals/run.ts --provider openrouter --model anthropic/claude-sonnet-4
 */
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { compile, getAgentPrimer, verifyWasm } from "../src/index.ts";
import {
  analyzePairedEval,
  createVerinEvalConfig,
  recordPairedRunToStore,
  type TaskRunObservation,
} from "./accretive.ts";
import { EVAL_TASKS_HARD } from "./tasks-hard.ts";
import { countSloc, EVAL_TASKS, type EvalTask, type GradeOutcome } from "./tasks.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_DB = resolve(HERE, "results.sqlite");
const DEFAULT_LEDGER = resolve(HERE, "LEDGER.md");

const PITFALLS_BET_BLOCK = `
## Common TS/Python Reflexes to Avoid in Verin
- Do NOT write \`let\`, \`const\` inside functions, or \`function\`: assign locals directly (\`x = 1\`), declare functions with \`fn name(a: int): int { ... }\`.
- Use \`==\` and \`!=\` (never \`===\` or \`!==\`). Use \`for i in 0..n { ... }\` (never C-style \`for (let i = 0; i < n; i++)\`).
- String/list methods: \`.len\`, \`.starts(p)\`, \`.ends(s)\`, \`.has(sub)\`, \`.indexOf(sub)\`, \`.slice(a, b)\`, \`.split(sep)\`, \`.trim()\` (NEVER \`.startsWith\`, \`.endsWith\`, \`.includes\`, \`.contains\`).
- JSON/data/bitwise: \`json.decode(s)\`, \`json.encode(x)\`, \`data.csv(s)\`, \`data.ndjson(s)\`, \`math.band(a,b)\`, \`math.bor(a,b)\`, \`math.bxor(a,b)\`, \`math.bshl(a,n)\`, \`math.bshr(a,n)\` (no \`&\`/\`^\` bitwise operators; never \`json.parse\`).
- Pipe lambdas ALWAYS pass \`.\` explicitly: \`map(fs.read(.))\` (never bare \`map(fs.read)\`).
- Records are immutable: update dynamic keys with \`out = out.set(k, v)\` (not \`out[k] = v\`).
- Views use \`:\` and \`=\`: \`view total: int = subtotal - discount\`.
`;

interface LlmCallResult {
  text: string;
  inputTokens: number;
  outputTokens: number;
  wallMs: number;
}

type Provider = "claude" | "codex" | "anthropic" | "openai" | "gemini" | "openrouter";

function approxTokens(s: string): number {
  return Math.max(1, Math.ceil(s.length / 4));
}

function extractCode(raw: string, lang: "ts" | "verin"): string {
  const fences = [...raw.matchAll(/```[a-zA-Z0-9_-]*\n([\s\S]*?)```/g)].map((m) => m[1].trim());
  if (fences.length > 0) {
    // Prefer the longest fenced code block
    return fences.sort((a, b) => b.length - a.length)[0];
  }
  return raw.trim();
}

function runSubprocess(
  cmd: string,
  args: string[],
  stdinText?: string,
  timeoutMs = 120_000,
  cwd?: string,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((res, rej) => {
    const child = spawn(cmd, args, { stdio: ["pipe", "pipe", "pipe"], cwd });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      rej(new Error(`Subprocess timed out after ${timeoutMs}ms: ${cmd}`));
    }, timeoutMs);
    child.stdout.on("data", (d) => (stdout += d.toString("utf8")));
    child.stderr.on("data", (d) => (stderr += d.toString("utf8")));
    child.on("error", (err) => {
      clearTimeout(timer);
      rej(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      res({ code: code ?? 1, stdout, stderr });
    });
    if (stdinText !== undefined) {
      child.stdin.write(stdinText);
    }
    child.stdin.end();
  });
}

async function callLlm(provider: Provider, model: string, prompt: string): Promise<LlmCallResult> {
  const t0 = Date.now();

  if (provider === "claude") {
    const args = [
      "-p",
      "--output-format",
      "json",
      "--no-session-persistence",
      "--tools",
      "",
      "--disable-slash-commands",
      "--strict-mcp-config",
      "--setting-sources",
      "",
      "--system-prompt",
      "You are a precise code generator. Return ONLY the single requested fenced code block.",
    ];
    if (model && model !== "default") args.push("--model", model);
    const { code, stdout, stderr } = await runSubprocess("claude", args, prompt, 120_000, tmpdir());
    if (code !== 0) {
      throw new Error(`claude CLI exited ${code}: ${(stderr || stdout).slice(0, 400)}`);
    }
    const parsed = JSON.parse(stdout);
    const text = String(parsed.result ?? "");
    const u = parsed.usage ?? {};
    const inputTokens =
      Number(u.input_tokens ?? 0) +
      Number(u.cache_creation_input_tokens ?? 0) +
      Number(u.cache_read_input_tokens ?? 0) || approxTokens(prompt);
    const outputTokens = Number(u.output_tokens ?? 0) || approxTokens(text);
    return { text, inputTokens, outputTokens, wallMs: Date.now() - t0 };
  }

  if (provider === "codex") {
    const args = ["exec", "--skip-git-repo-check", "--ephemeral", "--json"];
    if (model && model !== "default") args.push("-m", model);
    args.push("-");
    const { code, stdout, stderr } = await runSubprocess("codex", args, prompt, 180_000, tmpdir());
    if (code !== 0) {
      throw new Error(`codex CLI exited ${code}: ${(stderr || stdout).slice(0, 400)}`);
    }
    let text = "";
    let inputTokens = 0;
    let outputTokens = 0;
    for (const line of stdout.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("{")) continue;
      try {
        const ev = JSON.parse(trimmed);
        if (ev.type === "item.completed" && ev.item?.type === "agent_message" && typeof ev.item.text === "string") {
          text = ev.item.text;
        } else if (ev.type === "turn.completed" && ev.usage) {
          inputTokens += Number(ev.usage.input_tokens ?? 0);
          outputTokens += Number(ev.usage.output_tokens ?? 0);
        }
      } catch {
        // ignore non-JSON log lines
      }
    }
    if (!text) text = stdout.trim();
    return {
      text,
      inputTokens: inputTokens || approxTokens(prompt),
      outputTokens: outputTokens || approxTokens(text),
      wallMs: Date.now() - t0,
    };
  }

  if (provider === "anthropic") {
    const key = process.env.ANTHROPIC_API_KEY;
    if (!key) throw new Error("ANTHROPIC_API_KEY not set");
    const r = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "x-api-key": key,
        "anthropic-version": "2023-06-01",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: model || "claude-sonnet-4-20250514",
        max_tokens: 2048,
        temperature: 0,
        messages: [{ role: "user", content: prompt }],
      }),
    });
    const j = (await r.json()) as any;
    if (!r.ok) throw new Error(`Anthropic API ${r.status}: ${JSON.stringify(j)}`);
    const text = (j.content ?? []).map((c: any) => c.text ?? "").join("");
    return {
      text,
      inputTokens: j.usage?.input_tokens ?? approxTokens(prompt),
      outputTokens: j.usage?.output_tokens ?? approxTokens(text),
      wallMs: Date.now() - t0,
    };
  }

  if (provider === "openai" || provider === "openrouter") {
    const isOr = provider === "openrouter";
    const key = isOr ? process.env.OPENROUTER_API_KEY : process.env.OPENAI_API_KEY;
    if (!key) throw new Error(`${isOr ? "OPENROUTER_API_KEY" : "OPENAI_API_KEY"} not set`);
    const url = isOr
      ? "https://openrouter.ai/api/v1/chat/completions"
      : "https://api.openai.com/v1/chat/completions";
    const r = await fetch(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: model || (isOr ? "anthropic/claude-sonnet-4" : "gpt-4o"),
        temperature: 0,
        messages: [{ role: "user", content: prompt }],
      }),
    });
    const j = (await r.json()) as any;
    if (!r.ok) throw new Error(`${provider} API ${r.status}: ${JSON.stringify(j)}`);
    const text = String(j.choices?.[0]?.message?.content ?? "");
    return {
      text,
      inputTokens: j.usage?.prompt_tokens ?? approxTokens(prompt),
      outputTokens: j.usage?.completion_tokens ?? approxTokens(text),
      wallMs: Date.now() - t0,
    };
  }

  if (provider === "gemini") {
    const key = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;
    if (!key) throw new Error("GEMINI_API_KEY not set");
    const m = model || "gemini-2.5-pro";
    const r = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(m)}:generateContent?key=${encodeURIComponent(key)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          generationConfig: { temperature: 0 },
          contents: [{ role: "user", parts: [{ text: prompt }] }],
        }),
      },
    );
    const j = (await r.json()) as any;
    if (!r.ok) throw new Error(`Gemini API ${r.status}: ${JSON.stringify(j)}`);
    const text = (j.candidates?.[0]?.content?.parts ?? []).map((p: any) => p.text ?? "").join("");
    return {
      text,
      inputTokens: j.usageMetadata?.promptTokenCount ?? approxTokens(prompt),
      outputTokens: j.usageMetadata?.candidatesTokenCount ?? approxTokens(text),
      wallMs: Date.now() - t0,
    };
  }

  throw new Error(`Unsupported provider: ${provider}`);
}

function buildInitialPrompt(task: EvalTask, lang: "ts" | "verin", includePitfalls: boolean): string {
  if (lang === "ts") {
    return [
      `You are writing a clean, self-contained Node 22 TypeScript (ESM, erasableSyntaxOnly) solution.`,
      `Return ONLY a single \`\`\`ts fenced code block with no extra commentary.`,
      ``,
      `## Task: ${task.title}`,
      task.promptCommon,
      ``,
      `## Required TypeScript Interface`,
      task.promptTsContract,
    ].join("\n");
  }
  const primer = getAgentPrimer() + (includePitfalls ? PITFALLS_BET_BLOCK : "");
  return [
    `You are writing a clean, self-contained Verin (.verin) program using the primer below.`,
    `Return ONLY a single \`\`\`verin fenced code block with no extra commentary.`,
    ``,
    primer,
    ``,
    `## Task: ${task.title}`,
    task.promptCommon,
    ``,
    `## Required Verin Interface`,
    task.promptVerinContract,
  ].join("\n");
}

function buildRetryPrompt(
  initialPrompt: string,
  prevCode: string,
  lang: "ts" | "verin",
  errorMsg: string,
): string {
  return [
    initialPrompt,
    ``,
    `## Your Previous Attempt`,
    `\`\`\`${lang}`,
    prevCode,
    `\`\`\``,
    ``,
    `## Compiler / Verification / Test Error`,
    errorMsg,
    ``,
    `Fix the error and return ONLY the complete corrected \`\`\`${lang} code block.`,
  ].join("\n");
}

function buildVerinCounterexampleHint(code: string): string | null {
  try {
    const { wasm } = compile(code, { mode: "safe" });
    const proof = verifyWasm(wasm, { maxDepth: 10, maxStates: 400 });
    if (proof.ok || !proof.violation) return null;
    const v = proof.violation;
    const steps =
      v.counterexample.length > 0
        ? v.counterexample
            .map(
              (st, idx) =>
                `  ${idx + 1}. state '${st.from}' --[${st.event}(${(st.args ?? []).map((a) => JSON.stringify(a)).join(", ")})]--> state '${st.to}'`,
            )
            .join("\n")
        : "  (initial state immediately violates property)";
    return [
      `## Structured verifyWasm Counterexample Trace`,
      `Violation kind: ${v.kind}`,
      `Message: ${v.message}`,
      `Shortest counterexample path:`,
      steps,
      `Fix the guards, state transitions, or liveness bounds so verifyWasm passes exhaustively.`,
    ].join("\n");
  } catch {
    return null;
  }
}

async function runSingleTaskArm(
  task: EvalTask,
  lang: "ts" | "verin",
  armName: string,
  provider: Provider,
  model: string,
  includePitfalls: boolean,
  useCounterexampleLoop = false,
): Promise<{ obs: TaskRunObservation; code: string }> {
  const grade = lang === "ts" ? task.gradeTs : task.gradeVerin;
  const p1 = buildInitialPrompt(task, lang, includePitfalls);

  const res1 = await callLlm(provider, model, p1);
  let code = extractCode(res1.text, lang);
  let g1: GradeOutcome = await grade(code);
  let totalIn = res1.inputTokens;
  let totalOut = res1.outputTokens;
  let totalWall = res1.wallMs;
  let attempts = 1;
  let finalGrade = g1;

  if (!g1.passed) {
    attempts = 2;
    let feedback = g1.error ?? "Test failed";
    if (lang === "verin" && useCounterexampleLoop) {
      const ce = buildVerinCounterexampleHint(code);
      if (ce) feedback = `${feedback}\n\n${ce}`;
    }
    const p2 = buildRetryPrompt(p1, code, lang, feedback);
    const res2 = await callLlm(provider, model, p2);
    code = extractCode(res2.text, lang);
    totalIn += res2.inputTokens;
    totalOut += res2.outputTokens;
    totalWall += res2.wallMs;
    finalGrade = await grade(code);
  }

  return {
    code,
    obs: {
      taskId: task.id,
      category: task.category,
      arm: armName,
      language: lang,
      passAt1: g1.passed ? 100 : 0,
      passAt2: finalGrade.passed ? 100 : 0,
      safetyCatchRate: finalGrade.safetyPassed ? 100 : 0,
      outputTokens: totalOut,
      totalTokens: totalIn + totalOut,
      sloc: countSloc(code),
      wallMs: totalWall,
      attempts,
      firstError: g1.passed ? undefined : g1.error,
      finalError: finalGrade.passed ? undefined : finalGrade.error,
    },
  };
}

export async function verifyAllGraders(suite: "v1" | "hard" | "all" = "v1"): Promise<{
  tasksVerified: number;
  goldenVerinAvgSloc: number;
  goldenTsAvgSloc: number;
  accretiveVerdict: string;
}> {
  const taskList = suite === "hard" ? EVAL_TASKS_HARD : suite === "all" ? [...EVAL_TASKS, ...EVAL_TASKS_HARD] : EVAL_TASKS;
  const tsObs: TaskRunObservation[] = [];
  const verinObs: TaskRunObservation[] = [];

  for (const task of taskList) {
    const gTs = await task.gradeTs(task.goldenTs);
    if (!gTs.passed || !gTs.safetyPassed) {
      throw new Error(`Golden TS failed on ${task.id}: ${gTs.error}`);
    }
    const gVerin = await task.gradeVerin(task.goldenVerin);
    if (!gVerin.passed || !gVerin.safetyPassed) {
      throw new Error(`Golden Verin failed on ${task.id}: ${gVerin.error}`);
    }
    // Sanity check: empty/broken code must FAIL both graders
    const badTs = await task.gradeTs("export const broken = 1;");
    if (badTs.passed) throw new Error(`TS grader accepted broken code on ${task.id}`);
    const badVerin = await task.gradeVerin("var x = 1\nstate s { on noop -> s }");
    if (badVerin.passed) throw new Error(`Verin grader accepted broken code on ${task.id}`);

    tsObs.push({
      taskId: task.id,
      category: task.category,
      arm: "ts_baseline",
      language: "ts",
      passAt1: 100,
      passAt2: 100,
      safetyCatchRate: 100,
      outputTokens: approxTokens(task.goldenTs),
      totalTokens: approxTokens(task.goldenTs) + 180,
      sloc: countSloc(task.goldenTs),
      wallMs: 1,
      attempts: 1,
    });
    verinObs.push({
      taskId: task.id,
      category: task.category,
      arm: "verin_skill",
      language: "verin",
      passAt1: 100,
      passAt2: 100,
      safetyCatchRate: 100,
      outputTokens: approxTokens(task.goldenVerin),
      totalTokens: approxTokens(task.goldenVerin) + 1200,
      sloc: countSloc(task.goldenVerin),
      wallMs: 1,
      attempts: 1,
    });
  }

  const analysis = await analyzePairedEval(tsObs, verinObs, {
    model: "golden-reference",
    provider: "deterministic",
    harness: `verin-eval-${suite}`,
  });

  return {
    tasksVerified: taskList.length,
    goldenVerinAvgSloc: analysis.paired.sloc.treatmentMean,
    goldenTsAvgSloc: analysis.paired.sloc.baselineMean,
    accretiveVerdict: `${analysis.verdict.outcome.toUpperCase()} — ${analysis.verdict.summary}`,
  };
}

async function runWithConcurrency<T, R>(items: T[], concurrency: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIdx = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (true) {
      const i = nextIdx++;
      if (i >= items.length) break;
      results[i] = await fn(items[i]);
    }
  });
  await Promise.all(workers);
  return results;
}

function formatReport(
  title: string,
  analysis: Awaited<ReturnType<typeof analyzePairedEval>>,
  baseObs: TaskRunObservation[],
  treatObs: TaskRunObservation[],
): string {
  const lines: string[] = [
    `=== ${title} (n=${analysis.n} paired tasks) ===`,
    `Scorecard Verdict : ${analysis.verdict.outcome.toUpperCase()} — ${analysis.verdict.summary}`,
    `Factor Balance    : ${analysis.factorBalance.confounded ? "CONFOUNDED" : "BALANCED (0 confounders)"}`,
    ``,
    `Metric              | TS Baseline | Verin Skill | Delta      | Paired p | Holm adj p`,
    `--------------------|-------------|-------------|------------|----------|-----------`,
  ];
  const row = (label: string, key: keyof typeof analysis.paired, unit = "") => {
    const p = analysis.paired[key];
    const adj = analysis.holmAdjusted[key];
    const pct = p.pctDelta === null ? "n/a" : `${p.pctDelta >= 0 ? "+" : ""}${p.pctDelta.toFixed(1)}%`;
    lines.push(
      `${label.padEnd(19)} | ${`${p.baselineMean.toFixed(1)}${unit}`.padStart(11)} | ${`${p.treatmentMean.toFixed(1)}${unit}`.padStart(11)} | ${pct.padStart(10)} | ${p.pValue.toFixed(4).padStart(8)} | ${adj.adjustedP.toFixed(4).padStart(10)}`,
    );
  };
  row("pass@1", "passAt1", "%");
  row("pass@2", "passAt2", "%");
  row("safetyCatchRate", "safetyCatchRate", "%");
  row("outputTokens", "outputTokens", "");
  row("totalTokens", "totalTokens", "");
  row("SLOC", "sloc", "");

  lines.push(``, `Per-Task Breakdown:`);
  const byTreat = new Map(treatObs.map((o) => [o.taskId, o]));
  for (const b of baseObs) {
    const t = byTreat.get(b.taskId)!;
    const bTag = b.passAt1 ? "P1" : b.passAt2 ? "P2" : "FAIL";
    const tTag = t.passAt1 ? "P1" : t.passAt2 ? "P2" : "FAIL";
    lines.push(
      `  ${b.taskId.padEnd(22)} TS=${bTag.padEnd(4)} (${String(b.sloc).padStart(2)} SLOC, ${String(b.outputTokens).padStart(4)} tok) | Verin=${tTag.padEnd(4)} (${String(t.sloc).padStart(2)} SLOC, ${String(t.outputTokens).padStart(4)} tok)${t.finalError ? `  ERR: ${t.finalError.slice(0, 90)}` : ""}`,
    );
  }
  return lines.join("\n");
}

async function main() {
  const args = process.argv.slice(2);
  const getArg = (flag: string, fallback: string) => {
    const idx = args.indexOf(flag);
    return idx >= 0 && args[idx + 1] ? args[idx + 1] : fallback;
  };
  const suite = getArg("--suite", "v1") as "v1" | "hard" | "all";
  const allSuiteTasks =
    suite === "hard" ? EVAL_TASKS_HARD : suite === "all" ? [...EVAL_TASKS, ...EVAL_TASKS_HARD] : EVAL_TASKS;

  if (args.includes("--verify-graders")) {
    const res = await verifyAllGraders(suite);
    console.log(
      `Verified ${res.tasksVerified}/${allSuiteTasks.length} paired tasks (${suite}: ${res.tasksVerified * 2} golden solutions + ${res.tasksVerified * 2} negative checks)\n` +
        `  Golden SLOC avg : TS=${res.goldenTsAvgSloc.toFixed(1)} -> Verin=${res.goldenVerinAvgSloc.toFixed(1)} (${(((res.goldenVerinAvgSloc - res.goldenTsAvgSloc) / res.goldenTsAvgSloc) * 100).toFixed(1)}%)\n` +
        `  Accretive check : ${res.accretiveVerdict}`,
    );
    return;
  }

  const provider = getArg("--provider", "claude") as Provider;
  const model = getArg("--model", "sonnet");
  const betName = getArg("--bet", "verin_compiler_feedback_loop");
  const concurrency = Math.max(1, Number(getArg("--concurrency", "4")));
  const includePitfalls = args.includes("--enable-pitfalls");
  const useCounterexampleLoop =
    !args.includes("--no-counterexample-loop") &&
    !(process.env.VERIN_EVAL_BETS ?? "").includes("-verify_counterexample_in_loop") &&
    !(process.env.ACCRETIVE_BETS ?? "").includes("-verify_counterexample_in_loop");
  const dbPath = resolve(getArg("--db", DEFAULT_DB));
  const outJson = getArg("--out", "");
  const taskFilter = getArg("--tasks", "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  const tasks = taskFilter.length > 0 ? allSuiteTasks.filter((t) => taskFilter.includes(t.id)) : allSuiteTasks;
  if (tasks.length === 0) throw new Error("No matching tasks selected");

  const { acc } = await createVerinEvalConfig();
  const factors = acc.detectRuntimeFactors({
    model,
    provider,
    harness: `verin-eval-${suite}`,
    includePitfalls,
    useCounterexampleLoop,
  });

  console.log(
    `Running ${tasks.length} paired tasks (suite=${suite}, TS vs Verin) via ${provider}/${model} (concurrency=${concurrency}, counterexampleLoop=${useCounterexampleLoop})...`,
  );

  const pairs = await runWithConcurrency(tasks, concurrency, async (task) => {
    const tsRes = await runSingleTaskArm(task, "ts", "ts_baseline", provider, model, false, false);
    const vRes = await runSingleTaskArm(
      task,
      "verin",
      useCounterexampleLoop ? "verin_ce_loop" : includePitfalls ? "verin_pitfalls" : "verin_skill",
      provider,
      model,
      includePitfalls,
      useCounterexampleLoop,
    );
    console.log(
      `  [${task.id}] TS: ${tsRes.obs.passAt1 ? "pass@1" : tsRes.obs.passAt2 ? "pass@2" : "FAIL"} (${tsRes.obs.sloc} SLOC) | Verin: ${vRes.obs.passAt1 ? "pass@1" : vRes.obs.passAt2 ? "pass@2" : "FAIL"} (${vRes.obs.sloc} SLOC)`,
    );
    return { task, ts: tsRes, verin: vRes };
  });

  const baseObs = pairs.map((p) => p.ts.obs);
  const treatObs = pairs.map((p) => p.verin.obs);

  await recordPairedRunToStore(dbPath, betName, baseObs, treatObs, factors);
  const analysis = await analyzePairedEval(baseObs, treatObs, factors);

  writeFileSync(DEFAULT_LEDGER, analysis.ledgerMd, "utf8");
  const reportText = formatReport(`Verin vs TypeScript (${provider}/${model})`, analysis, baseObs, treatObs);
  console.log("\n" + reportText);
  console.log(`\nPersisted ${pairs.length * 2} paired observations -> ${dbPath}`);
  console.log(`Updated Accretive ledger -> ${DEFAULT_LEDGER}`);

  if (outJson) {
    mkdirSync(dirname(resolve(outJson)), { recursive: true });
    writeFileSync(
      resolve(outJson),
      JSON.stringify({ factors, betName, analysis, baseObs, treatObs }, null, 2),
      "utf8",
    );
    console.log(`Saved full JSON results -> ${outJson}`);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
