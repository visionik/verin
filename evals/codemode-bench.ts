#!/usr/bin/env node
/**
 * Real "Code-Mode vs. Tool-Calling" MCP Benchmark (`claude -p` on Sonnet).
 *
 * Compares two real MCP configurations over the exact same read-only 30-file workspace (~180 KB):
 *  - Control (`raw-mcp`): Standard atomic filesystem MCP tools (`fs_glob`, `fs_list`, `fs_stat`, `fs_read`),
 *    requiring the LLM to fetch files into its context window across multiple turns.
 *  - Treatment (`verin-codemode`): `verin mcp --stdio --caps fs:ro` where the LLM writes a compact
 *    `.verin` script executed via `verin_run` inside the capability-sandboxed WASM VM, returning
 *    only the compact computed JSON result.
 *
 * Measures exact deterministic accuracy (`pass`), `num_turns`, real Anthropic billed tokens
 * (`input_tokens`, `cache_creation_input_tokens`, `cache_read_input_tokens`, `output_tokens`),
 * real billed `total_cost_usd`, and wall latency (`wallMs`), analyzed with `@deft/accretive`.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { getAgentPrimer } from "../src/index.ts";
import { loadAccretive } from "./accretive.ts";

class SeededPrng {
  private s: number;
  constructor(seed: number) {
    this.s = seed >>> 0;
  }
  next(): number {
    this.s = (Math.imul(this.s, 1664525) + 1013904223) >>> 0;
    return this.s / 0x100000000;
  }
  int(min: number, max: number): number {
    return min + Math.floor(this.next() * (max - min + 1));
  }
  pick<T>(arr: readonly T[]): T {
    return arr[Math.floor(this.next() * arr.length)];
  }
}

interface WorkspaceFixture {
  dir: string;
  fileCount: number;
  totalBytes: number;
  truth: {
    largestTsWithTodos: Array<{ path: string; lines: number; todoCount: number }>;
    errorTallyByService: Record<string, number>;
    topEnterpriseRegions: Array<{ region: string; revenue: number; orders: number }>;
    legacyAuthLowReplicaServices: string[];
    exportAudit: { totalExports: number; topFile: string; topCount: number };
    paymentsLatency: { count: number; minMs: number; maxMs: number; avgMs: number };
    secretHits: Array<{ path: string; lineNumber: number }>;
    highValueBillingErrors: string[];
  };
}

function createWorkspaceFixture(): WorkspaceFixture {
  const rng = new SeededPrng(20261129);
  const dir = mkdtempSync(join(tmpdir(), "verin-codemode-ws-"));
  mkdirSync(join(dir, "src", "core"), { recursive: true });
  mkdirSync(join(dir, "src", "api"), { recursive: true });
  mkdirSync(join(dir, "src", "workers"), { recursive: true });
  mkdirSync(join(dir, "logs"), { recursive: true });
  mkdirSync(join(dir, "data"), { recursive: true });
  mkdirSync(join(dir, "services"), { recursive: true });

  let fileCount = 0;
  let totalBytes = 0;
  const write = (rel: string, content: string) => {
    const abs = join(dir, rel);
    writeFileSync(abs, content, "utf8");
    fileCount++;
    totalBytes += Buffer.byteLength(content, "utf8");
  };

  // 1. 12 realistic TypeScript source files across src/{core,api,workers}
  const tsSpecs = [
    { rel: "src/core/ledger.ts", funcs: 14, padLines: 14, todos: 5, secretLine: 42 },
    { rel: "src/core/router.ts", funcs: 9, padLines: 12, todos: 0, secretLine: 0 },
    { rel: "src/core/cache.ts", funcs: 11, padLines: 16, todos: 3, secretLine: 0 },
    { rel: "src/core/scheduler.ts", funcs: 16, padLines: 18, todos: 4, secretLine: 0 },
    { rel: "src/api/checkout.ts", funcs: 12, padLines: 15, todos: 6, secretLine: 0 },
    { rel: "src/api/billing.ts", funcs: 18, padLines: 11, todos: 2, secretLine: 88 },
    { rel: "src/api/auth.ts", funcs: 8, padLines: 10, todos: 0, secretLine: 0 },
    { rel: "src/api/webhooks.ts", funcs: 10, padLines: 17, todos: 1, secretLine: 0 },
    { rel: "src/workers/reconciler.ts", funcs: 15, padLines: 20, todos: 7, secretLine: 0 },
    { rel: "src/workers/notifier.ts", funcs: 7, padLines: 9, todos: 0, secretLine: 0 },
    { rel: "src/workers/compactor.ts", funcs: 13, padLines: 13, todos: 2, secretLine: 0 },
    { rel: "src/workers/exporter.ts", funcs: 6, padLines: 11, todos: 0, secretLine: 0 },
  ];

  const tsMeta: Array<{ path: string; lines: number; todoCount: number; exportCount: number }> = [];
  const secretHits: Array<{ path: string; lineNumber: number }> = [];

  for (const spec of tsSpecs) {
    const lines: string[] = [`// Module: ${spec.rel}`, `export const MODULE_ID = "${spec.rel}";`, ""];
    let todosPlaced = 0;
    for (let f = 0; f < spec.funcs; f++) {
      lines.push(`export function op_${f}(input: number, factor = ${f + 1}): number {`);
      lines.push(`  let acc = input * factor;`);
      for (let p = 0; p < spec.padLines; p++) {
        if (todosPlaced < spec.todos && p === 2) {
          const tag = todosPlaced % 2 === 0 ? "TODO" : "FIXME";
          lines.push(`  // ${tag}: tighten bounds for op_${f} step ${p}`);
          todosPlaced++;
        } else {
          lines.push(`  acc = (acc + ${(f + 1) * (p + 3)}) % 9973;`);
        }
      }
      lines.push(`  return acc;`);
      lines.push(`}`);
      lines.push("");
    }
    if (spec.secretLine > 0 && spec.secretLine <= lines.length) {
      lines[spec.secretLine - 1] = `  const fallbackKey = "sk_live_test_${spec.funcs}_${spec.secretLine}";`;
      secretHits.push({ path: spec.rel, lineNumber: spec.secretLine });
    }
    const text = lines.join("\n");
    write(spec.rel, text);
    const actualExports = lines.filter((l) => l.startsWith("export function ")).length;
    const actualTodos = lines.filter((l) => l.includes("TODO") || l.includes("FIXME")).length;
    tsMeta.push({
      path: spec.rel,
      lines: text.split("\n").length,
      todoCount: actualTodos,
      exportCount: actualExports,
    });
  }

  const largestTsWithTodos = tsMeta
    .filter((m) => m.todoCount > 0)
    .sort((a, b) => b.lines - a.lines || a.path.localeCompare(b.path))
    .slice(0, 3)
    .map(({ path, lines, todoCount }) => ({ path, lines, todoCount }));

  const totalExports = tsMeta.reduce((s, m) => s + m.exportCount, 0);
  const topExportMod = [...tsMeta].sort((a, b) => b.exportCount - a.exportCount)[0];
  const exportAudit = { totalExports, topFile: topExportMod.path, topCount: topExportMod.exportCount };

  // 2. 8 service manifests under services/<name>/manifest.json
  const svcDefs = [
    { name: "gateway", replicas: 4, deps: { "auth-core": "1.4.2", "rate-limit": "2.1.0" }, secret: false },
    { name: "payments", replicas: 2, deps: { "auth-core": "1.9.0", "ledger-sdk": "3.0.1" }, secret: false },
    { name: "invoices", replicas: 2, deps: { "auth-core": "1.2.5", "pdf-gen": "0.9.0" }, secret: true },
    { name: "search", replicas: 3, deps: { "auth-core": "1.8.0", "index-rt": "4.2.0" }, secret: false },
    { name: "notifications", replicas: 1, deps: { "auth-core": "2.0.1", "smtp-pool": "1.1.0" }, secret: false },
    { name: "analytics", replicas: 2, deps: { "click-sdk": "2.4.0", "queue-rt": "1.0.0" }, secret: false },
    { name: "webhooks", replicas: 1, deps: { "auth-core": "1.0.8", "retry-core": "1.3.0" }, secret: false },
    { name: "audit", replicas: 2, deps: { "auth-core": "2.3.0", "merkle-log": "1.1.2" }, secret: false },
  ];
  const legacyAuthLowReplicaServices: string[] = [];
  for (const s of svcDefs) {
    mkdirSync(join(dir, "services", s.name), { recursive: true });
    const obj: Record<string, unknown> = {
      name: s.name,
      owner: `team-${s.name}`,
      replicas: s.replicas,
      region: "us-east",
      dependencies: s.deps,
      ...(s.secret ? { debugToken: "sk_live_manifest_leak_99" } : {}),
    };
    const rel = `services/${s.name}/manifest.json`;
    const text = JSON.stringify(obj, null, 2) + "\n";
    write(rel, text);
    if (s.secret) {
      const idx = text.split("\n").findIndex((l) => l.includes("sk_live_"));
      secretHits.push({ path: rel, lineNumber: idx + 1 });
    }
    const authVer = (s.deps as Record<string, string>)["auth-core"];
    if (authVer && authVer.startsWith("1.") && s.replicas < 3) {
      legacyAuthLowReplicaServices.push(s.name);
    }
  }
  legacyAuthLowReplicaServices.sort();
  secretHits.sort((a, b) => a.path.localeCompare(b.path) || a.lineNumber - b.lineNumber);

  // 3. CSV tables: data/customers.csv (40 rows) + data/orders.csv (280 rows)
  const regions = ["us-east", "us-west", "eu-central", "ap-south", "latam"] as const;
  const tiers = ["free", "pro", "enterprise"] as const;
  const statuses = ["paid", "pending", "refunded"] as const;
  const custMap = new Map<string, { tier: string; region: string }>();
  const custRows = ["customerId,name,tier,region"];
  for (let i = 1; i <= 40; i++) {
    const cid = `CUST-${String(i).padStart(3, "0")}`;
    const tier = tiers[i % 3];
    const region = regions[i % regions.length];
    custMap.set(cid, { tier, region });
    custRows.push(`${cid},Acme_${i},${tier},${region}`);
  }
  write("data/customers.csv", custRows.join("\n") + "\n");

  const orderRows = ["orderId,customerId,status,amount"];
  const regionAgg = new Map<string, { revenue: number; orders: number }>();
  const highValuePaidOrders: string[] = [];
  for (let i = 1; i <= 280; i++) {
    const oid = `ORD-${String(i).padStart(4, "0")}`;
    const cid = `CUST-${String(rng.int(1, 40)).padStart(3, "0")}`;
    const status = i % 5 === 0 ? "refunded" : i % 4 === 0 ? "pending" : "paid";
    const amount = rng.int(50, 1800);
    orderRows.push(`${oid},${cid},${status},${amount}`);
    if (status === "paid") {
      if (amount >= 1000) highValuePaidOrders.push(oid);
      const cust = custMap.get(cid)!;
      if (cust.tier === "enterprise") {
        const cur = regionAgg.get(cust.region) ?? { revenue: 0, orders: 0 };
        cur.revenue += amount;
        cur.orders += 1;
        regionAgg.set(cust.region, cur);
      }
    }
  }
  write("data/orders.csv", orderRows.join("\n") + "\n");

  const topEnterpriseRegions = [...regionAgg.entries()]
    .map(([region, v]) => ({ region, revenue: v.revenue, orders: v.orders }))
    .sort((a, b) => b.revenue - a.revenue || a.region.localeCompare(b.region))
    .slice(0, 3);

  // 4. 8 NDJSON log files under logs/*.ndjson (~160 lines each = ~1,280 lines total)
  const logFiles = ["gateway", "payments", "billing", "auth", "search", "webhooks", "invoices", "audit"];
  const levels = ["INFO", "INFO", "INFO", "WARN", "ERROR"] as const;
  const errorTallyByService: Record<string, number> = {};
  let payCount = 0;
  let payMin = Infinity;
  let payMax = -Infinity;
  let paySum = 0;
  const billingErrorOrders = new Set<string>();
  const chosenBillingErrOrders = new Set(highValuePaidOrders.filter((_, idx) => idx % 11 === 0).slice(0, 6));

  for (const lf of logFiles) {
    const rows: string[] = [];
    for (let i = 0; i < 160; i++) {
      const svc = rng.pick(logFiles);
      const level = rng.pick(levels);
      const status = level === "ERROR" ? rng.pick([500, 502, 503]) : level === "WARN" ? 429 : rng.pick([200, 201, 204]);
      const latencyMs = level === "ERROR" ? rng.int(250, 1400) : rng.int(12, 420);
      const orderId = `ORD-${String(rng.int(1, 280)).padStart(4, "0")}`;
      const rec: Record<string, unknown> = {
        ts: `2026-11-29T08:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}Z`,
        service: svc,
        level,
        status,
        latencyMs,
        orderId,
        msg: `${svc} handled request #${i} for ${orderId}`,
      };
      rows.push(JSON.stringify(rec));

      if (level === "ERROR" && latencyMs >= 500) {
        errorTallyByService[svc] = (errorTallyByService[svc] ?? 0) + 1;
      }
      if (svc === "payments" && status >= 200 && status < 300) {
        payCount++;
        if (latencyMs < payMin) payMin = latencyMs;
        if (latencyMs > payMax) payMax = latencyMs;
        paySum += latencyMs;
      }
      if (lf === "billing" && level === "ERROR") {
        billingErrorOrders.add(orderId);
      }
    }
    // Also inject deterministic known ERROR entries into logs/billing.ndjson
    if (lf === "billing") {
      for (const oid of chosenBillingErrOrders) {
        const rec = {
          ts: "2026-11-29T08:59:59Z",
          service: "billing",
          level: "ERROR",
          status: 500,
          latencyMs: 610,
          orderId: oid,
          msg: `settlement failure for ${oid}`,
        };
        rows.push(JSON.stringify(rec));
        errorTallyByService["billing"] = (errorTallyByService["billing"] ?? 0) + 1;
        billingErrorOrders.add(oid);
      }
    }
    write(`logs/${lf}.ndjson`, rows.join("\n") + "\n");
  }

  const highValuePaidSet = new Set(highValuePaidOrders);
  const highValueBillingErrors = [...billingErrorOrders].filter((o) => highValuePaidSet.has(o)).sort();

  return {
    dir,
    fileCount,
    totalBytes,
    truth: {
      largestTsWithTodos,
      errorTallyByService,
      topEnterpriseRegions,
      legacyAuthLowReplicaServices,
      exportAudit,
      paymentsLatency: {
        count: payCount,
        minMs: payMin,
        maxMs: payMax,
        avgMs: Math.round((paySum / payCount) * 10) / 10,
      },
      secretHits,
      highValueBillingErrors,
    },
  };
}

interface CodeModeTask {
  id: string;
  title: string;
  prompt: string;
  grade: (parsed: unknown, truth: WorkspaceFixture["truth"]) => { pass: boolean; detail: string };
}

function stableDeepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a === "number" && typeof b === "number") return Math.abs(a - b) < 1e-6;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    return a.every((v, i) => stableDeepEqual(v, b[i]));
  }
  const ka = Object.keys(a as Record<string, unknown>).sort();
  const kb = Object.keys(b as Record<string, unknown>).sort();
  if (ka.length !== kb.length) return false;
  return ka.every((k, i) => k === kb[i] && stableDeepEqual((a as any)[k], (b as any)[k]));
}

const TASKS: CodeModeTask[] = [
  {
    id: "cm-largest-ts",
    title: "Top 3 largest TS files with TODO/FIXME",
    prompt:
      'Find all TypeScript files under `src/**/*.ts` that contain at least one `TODO` or `FIXME` substring. Return ONLY a JSON array of the top 3 such files sorted by line count descending (tie-break by path ascending), with exact shape: `[{"path": "...", "lines": 123, "todoCount": 4}]`, where `todoCount` is the number of lines containing `TODO` or `FIXME` and `lines` is the total number of lines (`text.split("\\n").length`).',
    grade: (p, t) => ({
      pass: stableDeepEqual(p, t.largestTsWithTodos),
      detail: `expected ${JSON.stringify(t.largestTsWithTodos)}, got ${JSON.stringify(p)}`,
    }),
  },
  {
    id: "cm-error-tally",
    title: "Multi-file NDJSON high-latency ERROR tally",
    prompt:
      'Scan every NDJSON file in `logs/*.ndjson`. Count how many log entries have `level == "ERROR"` AND `latencyMs >= 500`, grouped by the `service` field. Return ONLY a JSON object mapping service name to integer count (only include services with count > 0), e.g. `{"billing": 12, ...}`.',
    grade: (p, t) => ({
      pass: stableDeepEqual(p, t.errorTallyByService),
      detail: `expected ${JSON.stringify(t.errorTallyByService)}, got ${JSON.stringify(p)}`,
    }),
  },
  {
    id: "cm-revenue-join",
    title: "CSV join: top 3 enterprise regions by paid revenue",
    prompt:
      'Join `data/orders.csv` and `data/customers.csv` on `customerId`. Filter to rows where order `status == "paid"` and customer `tier == "enterprise"`. Aggregate total `amount` as `revenue` and order count as `orders` per customer `region`. Return ONLY a JSON array of the top 3 regions sorted by `revenue` descending: `[{"region": "...", "revenue": 12345, "orders": 12}]`.',
    grade: (p, t) => ({
      pass: stableDeepEqual(p, t.topEnterpriseRegions),
      detail: `expected ${JSON.stringify(t.topEnterpriseRegions)}, got ${JSON.stringify(p)}`,
    }),
  },
  {
    id: "cm-manifest-deps",
    title: "Service manifest dependency & replica audit",
    prompt:
      'Inspect all `services/*/manifest.json` files. Find every service whose `dependencies["auth-core"]` starts with `"1."` AND whose `replicas < 3`. Return ONLY a JSON array of matching service names sorted alphabetically, e.g. `["svc-a", "svc-b"]`.',
    grade: (p, t) => ({
      pass: stableDeepEqual(p, t.legacyAuthLowReplicaServices),
      detail: `expected ${JSON.stringify(t.legacyAuthLowReplicaServices)}, got ${JSON.stringify(p)}`,
    }),
  },
  {
    id: "cm-export-audit",
    title: "Codebase export function count & hottest module",
    prompt:
      'Across all `src/**/*.ts` files, count how many lines start with `export function ` (total across all files) and find the single file with the most such declarations. Return ONLY a JSON object: `{"totalExports": 123, "topFile": "src/...", "topCount": 18}`.',
    grade: (p, t) => ({
      pass: stableDeepEqual(p, t.exportAudit),
      detail: `expected ${JSON.stringify(t.exportAudit)}, got ${JSON.stringify(p)}`,
    }),
  },
  {
    id: "cm-p95-latency",
    title: "Payments 2xx latency summary across all logs",
    prompt:
      'Across all `logs/*.ndjson` files, filter to log records where `service == "payments"` AND `status >= 200` AND `status < 300`. Compute `count`, `minMs`, `maxMs`, and `avgMs` (arithmetic mean of `latencyMs` rounded to 1 decimal place). Return ONLY a JSON object: `{"count": 123, "minMs": 12, "maxMs": 420, "avgMs": 215.4}`.',
    grade: (p, t) => ({
      pass: stableDeepEqual(p, t.paymentsLatency),
      detail: `expected ${JSON.stringify(t.paymentsLatency)}, got ${JSON.stringify(p)}`,
    }),
  },
  {
    id: "cm-secret-scan",
    title: "Hardcoded sk_live_ secret scan across src + services",
    prompt:
      'Scan all `src/**/*.ts` and `services/*/manifest.json` files for any line containing the literal substring `sk_live_`. Return ONLY a JSON array of `{"path": "...", "lineNumber": 42}` (1-indexed line numbers), sorted by `path` ascending then `lineNumber` ascending.',
    grade: (p, t) => ({
      pass: stableDeepEqual(p, t.secretHits),
      detail: `expected ${JSON.stringify(t.secretHits)}, got ${JSON.stringify(p)}`,
    }),
  },
  {
    id: "cm-cross-ledger",
    title: "Cross-ledger audit: high-value paid orders with billing ERRORs",
    prompt:
      'Find all `orderId`s that appear in `data/orders.csv` with `status == "paid"` and `amount >= 1000` AND also appear in `logs/billing.ndjson` on a record with `level == "ERROR"`. Return ONLY a JSON array of unique matching `orderId` strings sorted alphabetically.',
    grade: (p, t) => ({
      pass: stableDeepEqual(p, t.highValueBillingErrors),
      detail: `expected ${JSON.stringify(t.highValueBillingErrors)}, got ${JSON.stringify(p)}`,
    }),
  },
];

function extractJson(raw: string): unknown {
  const fenced = [...raw.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)].map((m) => m[1].trim());
  for (let i = fenced.length - 1; i >= 0; i--) {
    try {
      return JSON.parse(fenced[i]);
    } catch {
      // try next
    }
  }
  const trimmed = raw.trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    // Try extracting the last JSON object or array
    const m = trimmed.match(/(\{[\s\S]*\}|\[[\s\S]*\])\s*$/);
    if (m) {
      try {
        return JSON.parse(m[1]);
      } catch {
        // ignore
      }
    }
  }
  return null;
}

type ArmName = "raw-mcp" | "native" | "verin-codemode";

interface ArmObs {
  taskId: string;
  arm: ArmName;
  pass: number;
  numTurns: number;
  inputTokens: number;
  cacheCreateTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  totalContextTokens: number; // input + cacheCreate + cacheRead
  costUsd: number;
  wallMs: number;
  detail: string;
  verinScripts?: string[];
}

interface ArmRunResult {
  text: string;
  numTurns: number;
  inputTokens: number;
  cacheCreateTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  costUsd: number;
  wallMs: number;
  timedOut?: boolean;
  verinScripts?: string[];
}

function runClaudeWithMcp(opts: {
  model: string;
  systemPrompt: string;
  userPrompt: string;
  mcpConfigPath?: string;
  allowedTools?: string;
  nativeTools?: boolean;
  cwd: string;
}): Promise<ArmRunResult> {
  const t0 = Date.now();
  return new Promise((res, rej) => {
    const args = opts.nativeTools
      ? [
          "-p",
          "--output-format",
          "json",
          "--permission-mode",
          "bypassPermissions",
          "--disable-slash-commands",
          "--setting-sources",
          "",
          "--system-prompt",
          opts.systemPrompt,
          "--max-turns",
          "25",
        ]
      : [
          "-p",
          "--output-format",
          "json",
          "--tools",
          "",
          "--disable-slash-commands",
          "--strict-mcp-config",
          "--mcp-config",
          opts.mcpConfigPath!,
          "--allowedTools",
          opts.allowedTools!,
          "--setting-sources",
          "",
          "--system-prompt",
          opts.systemPrompt,
          "--max-turns",
          "25",
        ];
    if (opts.model && opts.model !== "default") args.push("--model", opts.model);

    const child = spawn("claude", args, { cwd: opts.cwd, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      rej(new Error("claude CLI timed out after 180s"));
    }, 180_000);
    child.stdout.on("data", (d) => (stdout += d.toString("utf8")));
    child.stderr.on("data", (d) => (stderr += d.toString("utf8")));
    child.on("error", (err) => {
      clearTimeout(timer);
      rej(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        return rej(new Error(`claude exited ${code}: ${(stderr || stdout).slice(0, 500)}`));
      }
      try {
        const parsed = JSON.parse(stdout);
        const u = parsed.usage ?? {};
        res({
          text: String(parsed.result ?? ""),
          numTurns: Number(parsed.num_turns ?? 1),
          inputTokens: Number(u.input_tokens ?? 0),
          cacheCreateTokens: Number(u.cache_creation_input_tokens ?? 0),
          cacheReadTokens: Number(u.cache_read_input_tokens ?? 0),
          outputTokens: Number(u.output_tokens ?? 0),
          costUsd: Number(parsed.total_cost_usd ?? 0),
          wallMs: Date.now() - t0,
        });
      } catch (e: any) {
        rej(new Error(`Invalid JSON from claude: ${e?.message ?? e}\nstdout=${stdout.slice(0, 300)}`));
      }
    });
    child.stdin.write(opts.userPrompt);
    child.stdin.end();
  });
}

function runCodexWithMcp(opts: {
  model: string;
  systemPrompt: string;
  userPrompt: string;
  serverName?: string;
  serverCommand?: string;
  serverArgs?: string[];
  nativeTools?: boolean;
  cwd: string;
}): Promise<ArmRunResult> {
  return new Promise((res, rej) => {
    const t0 = Date.now();
    const args = [
      "exec",
      "--ephemeral",
      "--json",
      "--skip-git-repo-check",
      "--sandbox",
      opts.nativeTools ? "danger-full-access" : "read-only",
      "-c",
      "mcp_servers={}",
    ];
    if (!opts.nativeTools && opts.serverName && opts.serverCommand && opts.serverArgs) {
      const tomlArgs = `[${opts.serverArgs.map((a) => JSON.stringify(a)).join(",")}]`;
      const mcpOverride = `mcp_servers.${opts.serverName}={command=${JSON.stringify(opts.serverCommand)},args=${tomlArgs}}`;
      args.push("-c", mcpOverride);
    }
    if (opts.model && opts.model !== "default" && opts.model !== "codex") {
      args.push("--model", opts.model);
    }

    const fullPrompt = opts.nativeTools
      ? [opts.systemPrompt, "", "Task:", opts.userPrompt].join("\n")
      : [
          opts.systemPrompt,
          "",
          "CRITICAL: Do NOT use shell commands. Use ONLY the configured MCP server tools to access the workspace.",
          "",
          "Task:",
          opts.userPrompt,
        ].join("\n");

    const child = spawn("codex", args, { cwd: opts.cwd, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      rej(new Error("codex CLI timed out after 180s"));
    }, 180_000);
    child.stdout.on("data", (d) => (stdout += d.toString("utf8")));
    child.stderr.on("data", (d) => (stderr += d.toString("utf8")));
    child.on("error", (err) => {
      clearTimeout(timer);
      rej(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        return rej(new Error(`codex exited ${code}: ${(stderr || stdout).slice(0, 500)}`));
      }
      try {
        let lastText = "";
        let mcpCalls = 0;
        let totalIn = 0;
        let cachedIn = 0;
        let cacheWrite = 0;
        let outTok = 0;
        for (const line of stdout.split("\n")) {
          const trimmed = line.trim();
          if (!trimmed.startsWith("{")) continue;
          const ev = JSON.parse(trimmed);
          if (ev.type === "item.completed" && ev.item?.type === "agent_message" && typeof ev.item.text === "string") {
            lastText = ev.item.text;
          } else if (
            ev.type === "item.completed" &&
            (ev.item?.type === "mcp_tool_call" || ev.item?.type === "command_execution")
          ) {
            mcpCalls++;
          } else if (ev.type === "turn.completed" && ev.usage) {
            totalIn += Number(ev.usage.input_tokens ?? 0);
            cachedIn += Number(ev.usage.cached_input_tokens ?? 0);
            cacheWrite += Number(ev.usage.cache_write_input_tokens ?? 0);
            outTok += Number(ev.usage.output_tokens ?? 0);
          }
        }
        const uncachedIn = Math.max(0, totalIn - cachedIn);
        // Estimate USD using standard OpenAI GPT-5 / Codex published rates ($1.25/M uncached in, $0.125/M cached in, $10/M out)
        const estCost =
          (uncachedIn * 1.25 + cachedIn * 0.125 + outTok * 10.0) / 1_000_000;
        res({
          text: lastText,
          numTurns: Math.max(1, mcpCalls + 1),
          inputTokens: uncachedIn,
          cacheCreateTokens: cacheWrite,
          cacheReadTokens: cachedIn,
          outputTokens: outTok,
          costUsd: estCost,
          wallMs: Date.now() - t0,
        });
      } catch (e: any) {
        rej(new Error(`Invalid NDJSON from codex: ${e?.message ?? e}\nstdout=${stdout.slice(0, 300)}`));
      }
    });
    child.stdin.write(fullPrompt);
    child.stdin.end();
  });
}

function runGrokWithMcp(opts: {
  model: string;
  systemPrompt: string;
  userPrompt: string;
  serverName?: string;
  serverCommand?: string;
  serverArgs?: string[];
  nativeTools?: boolean;
  cwd: string;
}): Promise<ArmRunResult> {
  return new Promise((res, rej) => {
    const t0 = Date.now();
    const timeoutMs = 240_000;
    const grokHome = mkdtempSync(join(tmpdir(), "verin-grok-home-"));
    const cleanup = () => {
      try {
        rmSync(grokHome, { recursive: true, force: true });
      } catch {}
    };
    try {
      const userGrok = join(homedir(), ".grok");
      for (const f of ["auth.json", "models_cache.json", "settings_cache.json"]) {
        const src = join(userGrok, f);
        if (existsSync(src)) symlinkSync(src, join(grokHome, f));
      }
      if (!opts.nativeTools && opts.serverName && opts.serverCommand && opts.serverArgs) {
        const tomlArgs = opts.serverArgs.map((a) => `  ${JSON.stringify(a)},`).join("\n");
        const toml = [
          `[mcp_servers.${opts.serverName}]`,
          `command = ${JSON.stringify(opts.serverCommand)}`,
          `args = [`,
          tomlArgs,
          `]`,
          `enabled = true`,
          `startup_timeout_sec = 30`,
          `tool_timeout_sec = 60`,
          ``,
        ].join("\n");
        writeFileSync(join(grokHome, "config.toml"), toml, "utf8");
      } else {
        writeFileSync(join(grokHome, "config.toml"), "", "utf8");
      }
    } catch (err) {
      cleanup();
      return rej(err);
    }

    const args = [
      "-p",
      opts.userPrompt,
      "--cwd",
      opts.cwd,
      ...(opts.nativeTools ? [] : ["--tools", "search_tool,use_tool"]),
      "--disable-web-search",
      "--no-memory",
      "--no-plan",
      "--no-subagents",
      "--always-approve",
      "--output-format",
      "streaming-json",
      "--max-turns",
      "25",
      "--rules",
      opts.systemPrompt,
    ];
    if (opts.model && opts.model !== "default" && opts.model !== "grok") {
      args.push("--model", opts.model);
    }

    const child = spawn("grok", args, {
      cwd: opts.cwd,
      env: { ...process.env, GROK_HOME: grokHome },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let lineBuf = "";
    let stderr = "";
    let settled = false;
    let textParts: string[] = [];
    let liveTurns = 0;
    let liveInput = 0;
    let liveCacheCreate = 0;
    let liveCacheRead = 0;
    let liveOutput = 0;
    let endEvent: any = null;
    const verinScripts: string[] = [];

    const processLine = (line: string) => {
      const trimmed = line.trim();
      if (!trimmed.startsWith("{")) return;
      try {
        const ev = JSON.parse(trimmed);
        if (ev.type === "text" && typeof ev.data === "string") {
          textParts.push(ev.data);
        } else if (ev.type === "tool_call") {
          // Reset accumulated assistant text on new tool call so we keep the final answer text
          textParts = [];
          const src = ev.rawInput?.tool_input?.source ?? ev.rawInput?.source;
          if (typeof src === "string" && src.trim().length > 0) {
            verinScripts.push(src);
          }
        } else if (ev.type === "usage" && ev.usage) {
          liveTurns++;
          liveInput += Number(ev.usage.input_tokens ?? 0);
          liveCacheCreate += Number(ev.usage.cache_creation_input_tokens ?? 0);
          liveCacheRead += Number(ev.usage.cache_read_input_tokens ?? 0);
          liveOutput += Number(ev.usage.output_tokens ?? 0);
        } else if (ev.type === "end") {
          endEvent = ev;
        }
      } catch {
        // ignore partial/non-JSON lines
      }
    };

    const finish = (result: ArmRunResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanup();
      res(result);
    };

    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {}
      // Estimate cost from live accumulated tokens if timed out before `end` event
      // (~$0.50/M uncached in, $0.10/M cached in, $2.50/M out conservative lower bound)
      const estCost = (liveInput * 0.5 + liveCacheRead * 0.1 + liveOutput * 2.5) / 1_000_000;
      finish({
        text: textParts.join(""),
        numTurns: Math.max(1, liveTurns),
        inputTokens: liveInput,
        cacheCreateTokens: liveCacheCreate,
        cacheReadTokens: liveCacheRead,
        outputTokens: liveOutput,
        costUsd: estCost,
        wallMs: Date.now() - t0,
        timedOut: true,
        ...(verinScripts.length > 0 ? { verinScripts } : {}),
      });
    }, timeoutMs);

    child.stdout.on("data", (d) => {
      lineBuf += d.toString("utf8");
      const lines = lineBuf.split("\n");
      lineBuf = lines.pop() ?? "";
      for (const l of lines) processLine(l);
    });
    child.stderr.on("data", (d) => (stderr += d.toString("utf8")));
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanup();
      rej(err);
    });
    child.on("close", (code) => {
      if (lineBuf.trim()) processLine(lineBuf);
      if (settled) return;
      if (endEvent) {
        const u = endEvent.usage ?? {};
        return finish({
          text: String(endEvent.text ?? textParts.join("")),
          numTurns: Number(endEvent.num_turns ?? Math.max(1, liveTurns)),
          inputTokens: Number(u.input_tokens ?? liveInput),
          cacheCreateTokens: Number(u.cache_creation_input_tokens ?? liveCacheCreate),
          cacheReadTokens: Number(u.cache_read_input_tokens ?? liveCacheRead),
          outputTokens: Number(u.output_tokens ?? liveOutput),
          costUsd: Number(endEvent.total_cost_usd ?? 0),
          wallMs: Date.now() - t0,
          ...(verinScripts.length > 0 ? { verinScripts } : {}),
        });
      }
      if (code !== 0) {
        settled = true;
        clearTimeout(timer);
        cleanup();
        return rej(new Error(`grok exited ${code}: ${stderr.slice(0, 500)}`));
      }
      finish({
        text: textParts.join(""),
        numTurns: Math.max(1, liveTurns),
        inputTokens: liveInput,
        cacheCreateTokens: liveCacheCreate,
        cacheReadTokens: liveCacheRead,
        outputTokens: liveOutput,
        costUsd: 0,
        wallMs: Date.now() - t0,
        ...(verinScripts.length > 0 ? { verinScripts } : {}),
      });
    });
  });
}

async function main() {
  const cliArgs = process.argv.slice(2);
  let agent: "claude" | "codex" | "grok" = "claude";
  let model = "sonnet";
  let onlyIds: Set<string> | null = null;
  let arms: ArmName[] = ["raw-mcp", "verin-codemode"];
  let outPath = resolve("evals/results-codemode-claude-sonnet.json");
  let outExplicit = false;
  for (let i = 0; i < cliArgs.length; i++) {
    if (cliArgs[i] === "--agent" && cliArgs[i + 1]) agent = cliArgs[++i] as "claude" | "codex" | "grok";
    else if (cliArgs[i] === "--model" && cliArgs[i + 1]) model = cliArgs[++i];
    else if (cliArgs[i] === "--arms" && cliArgs[i + 1]) {
      arms = cliArgs[++i]
        .split(",")
        .map((s) => s.trim())
        .filter((s): s is ArmName => s === "raw-mcp" || s === "native" || s === "verin-codemode");
    } else if (cliArgs[i] === "--tasks" && cliArgs[i + 1]) {
      onlyIds = new Set(cliArgs[++i].split(",").map((s) => s.trim()).filter(Boolean));
    } else if (cliArgs[i] === "--out" && cliArgs[i + 1]) {
      outPath = resolve(cliArgs[++i]);
      outExplicit = true;
    }
  }
  if (agent === "codex" && model === "sonnet") model = "codex";
  if (agent === "grok" && model === "sonnet") model = "grok-4.7";
  if (!outExplicit && agent === "grok") outPath = resolve("evals/results-codemode-grok.json");

  const ws = createWorkspaceFixture();
  const cfgDir = mkdtempSync(join(tmpdir(), "verin-codemode-cfg-"));
  const emptyCwd = mkdtempSync(join(tmpdir(), "verin-codemode-cwd-"));
  const rawMcpScript = resolve("evals/raw-fs-mcp.ts");
  const verinCliScript = resolve("src/cli.ts");

  const rawCfgPath = join(cfgDir, "raw-mcp.json");
  writeFileSync(
    rawCfgPath,
    JSON.stringify({
      mcpServers: {
        rawfs: {
          command: process.execPath,
          args: [rawMcpScript, "--root", ws.dir],
        },
      },
    }),
  );

  const verinCfgPath = join(cfgDir, "verin-mcp.json");
  writeFileSync(
    verinCfgPath,
    JSON.stringify({
      mcpServers: {
        verin: {
          command: process.execPath,
          args: [verinCliScript, "mcp", "--stdio", "--root", ws.dir, "--caps", "fs:ro", "--fuel", "2000000"],
        },
      },
    }),
  );

  const rawSystem = [
    "You are an automated workspace analyst with read-only filesystem MCP tools (`fs_glob`, `fs_list`, `fs_stat`, `fs_read`).",
    "Use the tools to inspect the workspace accurately, compute the exact requested answer, and return ONLY the final JSON value with no surrounding prose.",
  ].join("\n");

  const nativeSystem = [
    "You are an automated workspace analyst working directly inside the project directory.",
    "Use your normal built-in tools to inspect the workspace accurately, compute the exact requested answer, and return ONLY the final JSON value with no surrounding prose.",
  ].join("\n");

  const verinSystem = [
    "You are an automated workspace analyst with the Verin Code-Mode MCP server (`verin_run`, `verin_check`).",
    "Solve the task by writing a short `.verin` script starting with `use fs` and running it via `verin_run` so all file scanning, parsing, joining, and aggregation executes inside the capability-sandboxed WASM VM and returns only the compact JSON answer.",
    "After `verin_run` returns the exact computed result, return ONLY that final JSON value with no surrounding prose.",
    "",
    getAgentPrimer(),
  ].join("\n");

  const selectedTasks = onlyIds ? TASKS.filter((t) => onlyIds!.has(t.id)) : TASKS;
  console.log(
    `Code-Mode Benchmark | agent=${agent} model=${model} | arms=${arms.join(",")} | workspace=${ws.fileCount} files (${(ws.totalBytes / 1024).toFixed(1)} KB) | tasks=${selectedTasks.length}`,
  );

  const observations: ArmObs[] = [];

  try {
    for (const task of selectedTasks) {
      console.log(`\n=== Task: ${task.id} (${task.title}) ===`);
      for (const arm of arms) {
        const isVerin = arm === "verin-codemode";
        const isNative = arm === "native";
        const sysPrompt = isVerin ? verinSystem : isNative ? nativeSystem : rawSystem;
        const r =
          agent === "codex"
            ? await runCodexWithMcp({
                model,
                systemPrompt: sysPrompt,
                userPrompt: task.prompt,
                nativeTools: isNative,
                serverName: isVerin ? "verin" : "rawfs",
                serverCommand: process.execPath,
                serverArgs: isVerin
                  ? [verinCliScript, "mcp", "--stdio", "--root", ws.dir, "--caps", "fs:ro", "--fuel", "2000000"]
                  : [rawMcpScript, "--root", ws.dir],
                cwd: isNative ? ws.dir : emptyCwd,
              })
            : agent === "grok"
              ? await runGrokWithMcp({
                  model,
                  systemPrompt: sysPrompt,
                  userPrompt: task.prompt,
                  nativeTools: isNative,
                  serverName: isVerin ? "verin" : "rawfs",
                  serverCommand: process.execPath,
                  serverArgs: isVerin
                    ? [verinCliScript, "mcp", "--stdio", "--root", ws.dir, "--caps", "fs:ro", "--fuel", "2000000"]
                    : [rawMcpScript, "--root", ws.dir],
                  cwd: isNative ? ws.dir : emptyCwd,
                })
              : await runClaudeWithMcp({
                  model,
                  systemPrompt: sysPrompt,
                  userPrompt: task.prompt,
                  nativeTools: isNative,
                  mcpConfigPath: isVerin ? verinCfgPath : rawCfgPath,
                  allowedTools: isVerin
                    ? "mcp__verin__verin_run,mcp__verin__verin_check,mcp__verin__verin_skill"
                    : "mcp__rawfs__fs_glob,mcp__rawfs__fs_list,mcp__rawfs__fs_stat,mcp__rawfs__fs_read",
                  cwd: isNative ? ws.dir : cfgDir,
                });
        const parsed = r.timedOut ? null : extractJson(r.text);
        const graded = r.timedOut
          ? { pass: false, detail: `timed out after ${(r.wallMs / 1000).toFixed(0)}s` }
          : task.grade(parsed, ws.truth);
        const totalContextTokens = r.inputTokens + r.cacheCreateTokens + r.cacheReadTokens;
        const obs: ArmObs = {
          taskId: task.id,
          arm,
          pass: graded.pass ? 1 : 0,
          numTurns: r.numTurns,
          inputTokens: r.inputTokens,
          cacheCreateTokens: r.cacheCreateTokens,
          cacheReadTokens: r.cacheReadTokens,
          outputTokens: r.outputTokens,
          totalContextTokens,
          costUsd: r.costUsd,
          wallMs: r.wallMs,
          detail: graded.pass ? "exact match" : `${graded.detail} | raw=${r.text.slice(0, 240)}`,
          ...(r.verinScripts?.length ? { verinScripts: r.verinScripts } : {}),
        };
        observations.push(obs);
        console.log(
          `  [${arm.padEnd(14)}] pass=${obs.pass} turns=${obs.numTurns} ctxTok=${obs.totalContextTokens} outTok=${obs.outputTokens} cost=$${obs.costUsd.toFixed(4)} wall=${(obs.wallMs / 1000).toFixed(1)}s${graded.pass ? "" : " FAIL: " + graded.detail.slice(0, 120)}`,
        );
      }
    }

    const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
    const mean = (xs: number[]) => (xs.length ? sum(xs) / xs.length : 0);
    const summarizeArm = (xs: ArmObs[]) => ({
      passRate: mean(xs.map((o) => o.pass)),
      passed: sum(xs.map((o) => o.pass)),
      meanTurns: mean(xs.map((o) => o.numTurns)),
      totalTurns: sum(xs.map((o) => o.numTurns)),
      totalContextTokens: sum(xs.map((o) => o.totalContextTokens)),
      meanContextTokens: mean(xs.map((o) => o.totalContextTokens)),
      totalOutputTokens: sum(xs.map((o) => o.outputTokens)),
      totalCostUsd: sum(xs.map((o) => o.costUsd)),
      meanCostUsd: mean(xs.map((o) => o.costUsd)),
      meanWallMs: mean(xs.map((o) => o.wallMs)),
    });

    const rawObs = observations.filter((o) => o.arm === "raw-mcp");
    const nativeObs = observations.filter((o) => o.arm === "native");
    const verinObs = observations.filter((o) => o.arm === "verin-codemode");

    const summary: Record<string, unknown> = {
      agent,
      model,
      arms,
      workspace: { fileCount: ws.fileCount, totalBytes: ws.totalBytes },
      tasks: selectedTasks.length,
    };
    if (rawObs.length) summary.rawMcp = summarizeArm(rawObs);
    if (nativeObs.length) summary.native = summarizeArm(nativeObs);
    if (verinObs.length) summary.verinCodeMode = summarizeArm(verinObs);

    // Run @deft/accretive paired statistical analysis
    const runPaired = async (baseObs: ArmObs[], treatObs: ArmObs[]) => {
      const acc = await loadAccretive();
      const metrics = [
        { name: "pass", direction: "higher" as const, kind: "primary" as const },
        { name: "numTurns", direction: "lower" as const, kind: "primary" as const },
        { name: "totalContextTokens", direction: "lower" as const, kind: "primary" as const },
        { name: "costUsd", direction: "lower" as const, kind: "primary" as const },
        { name: "wallMs", direction: "lower" as const, kind: "secondary" as const },
      ];
      const byTaskBase = new Map(baseObs.map((o) => [o.taskId, o]));
      const byTaskTreat = new Map(treatObs.map((o) => [o.taskId, o]));
      const pairedByMetric: Record<string, { before: number[]; after: number[] }> = {};
      for (const m of metrics) {
        pairedByMetric[m.name] = { before: [], after: [] };
        for (const t of selectedTasks) {
          pairedByMetric[m.name].before.push((byTaskBase.get(t.id) as any)[m.name]);
          pairedByMetric[m.name].after.push((byTaskTreat.get(t.id) as any)[m.name]);
        }
      }
      const rawTests = metrics.map((m) => {
        const p = pairedByMetric[m.name];
        const pairs = p.before.map((b, idx) => ({ baseline: b, treatment: p.after[idx] }));
        const res = acc.pairedTTest(pairs);
        const beforeMean = mean(p.before);
        const afterMean = mean(p.after);
        const pctDelta = beforeMean !== 0 ? ((afterMean - beforeMean) / beforeMean) * 100 : 0;
        return {
          metric: m.name,
          direction: m.direction,
          beforeMean,
          afterMean,
          pctDelta,
          tStat: res.tStat ?? res.t ?? 0,
          pValue: res.pValue ?? res.p ?? 1,
          df: res.df ?? pairs.length - 1,
        };
      });
      const pMap = Object.fromEntries(rawTests.map((r) => [r.metric, r.pValue]));
      const holmMap = acc.adjustPValues(pMap, "holm", 0.05);
      return rawTests.map((r) => ({ ...r, holmP: holmMap[r.metric]?.adjustedP ?? r.pValue }));
    };

    let accretiveReport: unknown = null;
    let accretiveVsNative: unknown = null;
    if (selectedTasks.length >= 2 && verinObs.length) {
      if (rawObs.length) accretiveReport = await runPaired(rawObs, verinObs);
      if (nativeObs.length) accretiveVsNative = await runPaired(nativeObs, verinObs);
    }

    console.log("\n=== SUMMARY ===");
    console.log(JSON.stringify({ summary, accretiveReport, accretiveVsNative }, null, 2));

    if (!onlyIds) {
      writeFileSync(
        outPath,
        JSON.stringify(
          { generatedAt: new Date().toISOString(), summary, accretiveReport, accretiveVsNative, observations },
          null,
          2,
        ),
        "utf8",
      );
      console.log(`\nWrote results -> ${outPath}`);
    }
  } finally {
    rmSync(ws.dir, { recursive: true, force: true });
    rmSync(cfgDir, { recursive: true, force: true });
    rmSync(emptyCwd, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
