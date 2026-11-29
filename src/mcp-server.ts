/**
 * Zero-dependency Verin Code-Mode MCP Server (Streamable HTTP + stdio).
 *
 * Lets any MCP-compatible AI agent (Claude Code, Cursor, Codex, Antigravity, or remote HTTP agents)
 * submit compact `.verin` code that Verin compiles to `.wasm`, verifies, and executes inside a
 * strict capability + fuel sandbox — returning only compact JSON results instead of flooding the
 * LLM context window with raw files.
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { check } from "./checker.ts";
import { diffManifests, formatSemanticDiff } from "./diff.ts";
import { emitLean4, emitTlaPlus } from "./formal-emit.ts";
import { formatVerin } from "./fmt.ts";
import { initMachine, readManifest, stepMachine, type HostOptions, type Snapshot } from "./host.ts";
import { resolveProgramImports } from "./modules.ts";
import { parse } from "./parser.ts";
import { getAgentPrimer } from "./skill.ts";
import { formatTraceTimeline, traceExecution } from "./trace.ts";
import { emitSmtLib, formatVerifyExplanation, verifyWasm } from "./verify.ts";
import { emitWasm } from "./wasm-emit.ts";

export interface McpServerOptions {
  /** Workspace root directory confined for `fs` access (default: process.cwd()). */
  root?: string;
  /** Allowed capability specs, e.g. `["fs:ro", "pty"]` (default: `["fs:ro", "pty"]`). */
  caps?: string[];
  /** Maximum WASM fuel budget per execution (default: 100_000). */
  fuelLimit?: number;
  /** Host bind address for HTTP mode (default: "127.0.0.1"). */
  host?: string;
  /** TCP port for HTTP mode (default: 3100, 0 = ephemeral). */
  port?: number;
  /** Sustained per-IP requests/sec token-bucket refill rate (default: 30; 0/Infinity disables). */
  rateLimitRps?: number;
  /** Per-IP token-bucket burst capacity (default: 60). */
  rateLimitBurst?: number;
  /** Maximum distinct client IPs tracked in the rate-limiter table (default: 4096). */
  maxTrackedIps?: number;
  /** Trust leftmost X-Forwarded-For IP behind a reverse proxy (default: false). */
  trustProxy?: boolean;
  /** Maximum concurrent in-flight POST /mcp requests (default: 16). */
  maxConcurrent?: number;
  /** Maximum HTTP request body size in bytes (default: 262_144 = 256 KB). */
  maxBodyBytes?: number;
  /** Maximum `.verin` source length in bytes (default: 65_536 = 64 KB). */
  maxSourceBytes?: number;
  /** Maximum tool output text size in bytes (default: 262_144 = 256 KB). */
  maxOutputBytes?: number;
  /** Maximum JSON-RPC batch array length (default: 16). */
  maxBatchSize?: number;
  /** Maximum events allowed in a single `verin_run` call (default: 64). */
  maxEvents?: number;
  /** Slowloris protection: max time to read HTTP request body in ms (default: 5_000). */
  bodyTimeoutMs?: number;
  /** Wall-clock budget in ms for multi-event / batch execution (default: 5_000). */
  maxWallTimeMs?: number;
}

export interface McpGuardStats {
  activeRequests: number;
  totalRequests: number;
  rejectedRateLimit: number;
  rejectedConcurrency: number;
  rejectedPayload: number;
  rejectedBatch: number;
  rejectedTimeout: number;
}

const DEFAULT_MAX_BODY_BYTES = 262_144;
const DEFAULT_MAX_SOURCE_BYTES = 65_536;
const DEFAULT_MAX_OUTPUT_BYTES = 262_144;
const DEFAULT_MAX_BATCH_SIZE = 16;
const DEFAULT_MAX_EVENTS = 64;
const DEFAULT_RATE_LIMIT_RPS = 30;
const DEFAULT_RATE_LIMIT_BURST = 60;
const DEFAULT_MAX_TRACKED_IPS = 4096;
const DEFAULT_MAX_CONCURRENT = 16;
const DEFAULT_BODY_TIMEOUT_MS = 5_000;
const DEFAULT_MAX_WALL_TIME_MS = 5_000;

/**
 * Bounded-memory O(1) per-IP token-bucket rate limiter (zero external dependencies).
 * Evicts the oldest entry when distinct IPs exceed `maxTrackedIps` so IP spoofing cannot OOM the server.
 */
class IpTokenBucket {
  private buckets = new Map<string, { tokens: number; lastMs: number }>();
  private readonly rps: number;
  private readonly burst: number;
  private readonly maxIps: number;

  constructor(rps: number, burst: number, maxIps: number) {
    this.rps = rps;
    this.burst = Math.max(1, burst);
    this.maxIps = Math.max(16, maxIps);
  }

  consume(ip: string, cost = 1, nowMs = Date.now()): { allowed: boolean; retryAfterSec: number } {
    if (!Number.isFinite(this.rps) || this.rps <= 0) {
      return { allowed: true, retryAfterSec: 0 };
    }
    let entry = this.buckets.get(ip);
    if (!entry) {
      if (this.buckets.size >= this.maxIps) {
        const oldestKey = this.buckets.keys().next().value;
        if (oldestKey !== undefined) this.buckets.delete(oldestKey);
      }
      entry = { tokens: this.burst, lastMs: nowMs };
      this.buckets.set(ip, entry);
    } else {
      const elapsedSec = Math.max(0, (nowMs - entry.lastMs) / 1000);
      entry.tokens = Math.min(this.burst, entry.tokens + elapsedSec * this.rps);
      entry.lastMs = nowMs;
      // Refresh insertion order for approximate LRU eviction
      this.buckets.delete(ip);
      this.buckets.set(ip, entry);
    }
    if (entry.tokens >= cost) {
      entry.tokens -= cost;
      return { allowed: true, retryAfterSec: 0 };
    }
    const deficit = cost - entry.tokens;
    return { allowed: false, retryAfterSec: Math.max(1, Math.ceil(deficit / this.rps)) };
  }
}

export interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method: string;
  params?: Record<string, any>;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

const MCP_PROTOCOL_VERSION = "2025-03-26";
const SERVER_INFO = { name: "verin-mcp", version: "0.5.0" };

function parseCapsPolicy(capsList: string[] = ["fs:ro", "pty"]): {
  allowCaps: string[];
  fsReadOnly: boolean;
} {
  const allowCaps = new Set<string>();
  let fsReadOnly = true;
  for (const raw of capsList) {
    const token = raw.trim().toLowerCase();
    if (!token) continue;
    if (token === "fs:ro" || token === "fs=ro") {
      allowCaps.add("fs");
      fsReadOnly = true;
    } else if (token === "fs:rw" || token === "fs=rw" || token === "fs") {
      allowCaps.add("fs");
      fsReadOnly = false;
    } else {
      allowCaps.add(token.split(":")[0]);
    }
  }
  return { allowCaps: Array.from(allowCaps), fsReadOnly };
}

const TOOL_DEFINITIONS = [
  {
    name: "verin_run",
    description:
      "Compile and execute a `.verin` program inside a capability-sandboxed WebAssembly VM under strict fuel and permission limits. Use this for read-only codebase audits, data pipelines, protocol parsing, or stepping durable statecharts without dumping raw files into LLM context.",
    inputSchema: {
      type: "object",
      properties: {
        source: { type: "string", description: "Complete `.verin` source code to compile and run." },
        inputs: { type: "object", description: "Optional immutable `input` parameters passed to the machine." },
        events: {
          type: "array",
          description: "Optional sequence of events `{ name, args? }` to send after initialization.",
          items: {
            type: "object",
            properties: {
              name: { type: "string" },
              args: { type: "array", items: {} },
            },
            required: ["name"],
          },
        },
        snapshot: { type: "object", description: "Optional saved JSON durability snapshot to resume from." },
        includeSnapshot: { type: "boolean", description: "Include full snapshot JSON even when execution finishes (`done: true`). Defaults to false to keep responses compact." },
        fuelLimit: { type: "number", description: "Optional tighter fuel budget (cannot exceed server cap)." },
      },
      required: ["source"],
    },
  },
  {
    name: "verin_verify",
    description:
      "Compile a `.verin` program to `.wasm` and run built-in BFS model checking (`verifyWasm`) on its `invariant`, `ensure`, and `eventually` rules. Optionally export 1:1 Lean 4, TLA+, or Z3 SMT-LIB2 formal models.",
    inputSchema: {
      type: "object",
      properties: {
        source: { type: "string", description: "Complete `.verin` source code to verify." },
        maxStates: { type: "number", description: "Optional BFS state bound (default 2000)." },
        maxDepth: { type: "number", description: "Optional BFS depth bound (default 20)." },
        exportFormat: {
          type: "string",
          enum: ["lean", "tla", "smt"],
          description: "Optional formal model export format.",
        },
      },
      required: ["source"],
    },
  },
  {
    name: "verin_check",
    description:
      "Parse and statically check a `.verin` program (types, capabilities, loop bounds, invariants) without executing it. Returns structured diagnostics and optionally canonical formatted source.",
    inputSchema: {
      type: "object",
      properties: {
        source: { type: "string", description: "`.verin` source code to validate." },
        format: { type: "boolean", description: "If true, also return canonically formatted source." },
      },
      required: ["source"],
    },
  },
  {
    name: "verin_diff",
    description:
      "Compute a semantic diff between two versions of a `.verin` workflow (`oldSource` vs `newSource`), flagging breaking state removals, capability escalations, removed events/views/invariants, and migration compatibility.",
    inputSchema: {
      type: "object",
      properties: {
        oldSource: { type: "string", description: "Baseline `.verin` source code (before)." },
        newSource: { type: "string", description: "Updated `.verin` source code (after)." },
      },
      required: ["oldSource", "newSource"],
    },
  },
  {
    name: "verin_trace",
    description:
      "Step through a `.verin` statechart with a sequence of events (use `@timer` to advance active timers) and return per-step transitions, `var` diffs, emitted events, fuel usage, and a formatted execution timeline.",
    inputSchema: {
      type: "object",
      properties: {
        source: { type: "string", description: "Complete `.verin` source code to trace." },
        inputs: { type: "object", description: "Optional immutable `input` parameters." },
        events: {
          type: "array",
          description: "Optional sequence of `{ name, args? }` events (`@timer` advances the active timer).",
          items: {
            type: "object",
            properties: {
              name: { type: "string" },
              args: { type: "array", items: {} },
            },
            required: ["name"],
          },
        },
        fuelLimit: { type: "number", description: "Optional tighter fuel budget (cannot exceed server cap)." },
      },
      required: ["source"],
    },
  },
  {
    name: "verin_skill",
    description:
      "Return the compact (<1,000-token) Verin language primer (grammar, 5 laws, capability model, stdlib, and canonical examples) for authoring `.verin` code.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
];

function extractSourceArg(args: Record<string, any>): { ok: true; source: string } | { ok: false; error: string } {
  const raw = args.source ?? args.script ?? args.code;
  if (typeof raw !== "string" || !raw.trim()) {
    const keys = Object.keys(args);
    return {
      ok: false,
      error: `Missing non-empty 'source' parameter (pass .verin code in 'source'${keys.length ? `; received keys: [${keys.join(", ")}]` : ""})`,
    };
  }
  return { ok: true, source: raw };
}

function toolResult(payload: unknown, isError = false, maxOutputBytes = DEFAULT_MAX_OUTPUT_BYTES) {
  let text = typeof payload === "string" ? payload : JSON.stringify(payload, null, 2);
  if (Number.isFinite(maxOutputBytes) && maxOutputBytes > 0 && Buffer.byteLength(text, "utf8") > maxOutputBytes) {
    const previewBudget = Math.max(0, Math.min(512, maxOutputBytes - 200));
    const preview = text.slice(0, previewBudget);
    text = JSON.stringify(
      {
        ok: false,
        error: `Output size (${Buffer.byteLength(text, "utf8")} bytes) exceeded maxOutputBytes (${maxOutputBytes})`,
        outputTruncated: true,
        maxOutputBytes,
        preview,
      },
      null,
      2,
    );
    isError = true;
  }
  return {
    content: [
      {
        type: "text",
        text,
      },
    ],
    isError,
  };
}

function compileSourceForMcp(source: string, rootDir: string) {
  const ast = resolveProgramImports(parse(source), { baseDir: rootDir });
  const checked = check(ast);
  const errs = checked.diagnostics.filter((d) => d.severity === "error");
  if (errs.length > 0) {
    return { ok: false as const, diagnostics: checked.diagnostics };
  }
  const wasm = emitWasm(checked, { mode: "safe" });
  const manifest = readManifest(wasm);
  return { ok: true as const, ast, checked, wasm, manifest };
}

export function handleMcpJsonRpc(
  req: JsonRpcRequest,
  opts: McpServerOptions = {},
): JsonRpcResponse | null {
  const id = req.id ?? null;
  const rootDir = resolve(opts.root ?? process.cwd());
  const maxFuel = opts.fuelLimit ?? 100_000;
  const maxSourceBytes = opts.maxSourceBytes ?? DEFAULT_MAX_SOURCE_BYTES;
  const maxOutputBytes = opts.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  const maxEvents = opts.maxEvents ?? DEFAULT_MAX_EVENTS;
  const maxWallTimeMs = opts.maxWallTimeMs ?? DEFAULT_MAX_WALL_TIME_MS;
  const { allowCaps, fsReadOnly } = parseCapsPolicy(opts.caps ?? ["fs:ro", "pty"]);
  const startedAt = Date.now();

  const checkSourceSize = (source: string): JsonRpcResponse | null => {
    const byteLen = Buffer.byteLength(source, "utf8");
    if (Number.isFinite(maxSourceBytes) && maxSourceBytes > 0 && byteLen > maxSourceBytes) {
      return {
        jsonrpc: "2.0",
        id,
        result: toolResult(
          {
            ok: false,
            error: `Source size (${byteLen} bytes) exceeded maxSourceBytes (${maxSourceBytes})`,
          },
          true,
          maxOutputBytes,
        ),
      };
    }
    return null;
  };

  // JSON-RPC notifications (no id) get no response body
  if (req.method === "notifications/initialized" || req.method === "notifications/cancelled") {
    return null;
  }

  if (req.method === "ping") {
    return { jsonrpc: "2.0", id, result: {} };
  }

  if (req.method === "initialize") {
    return {
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
        instructions:
          "Verin Code-Mode Sandbox: call `verin_skill` first if you need syntax reference, then `verin_run` or `verin_verify` to execute or model-check compact `.verin` modules under strict capability and fuel bounds.",
      },
    };
  }

  if (req.method === "tools/list") {
    const capSet = new Set(allowCaps);
    const runReadOnly =
      (!capSet.has("fs") || fsReadOnly) &&
      !capSet.has("sh") &&
      !capSet.has("web") &&
      !capSet.has("git") &&
      !capSet.has("sql") &&
      !capSet.has("kv");
    const runOpenWorld = capSet.has("web") || capSet.has("sh");
    const tools = TOOL_DEFINITIONS.map((t) =>
      t.name === "verin_run" || t.name === "verin_trace"
        ? {
            ...t,
            annotations: {
              readOnlyHint: runReadOnly,
              destructiveHint: !runReadOnly,
              idempotentHint: runReadOnly,
              openWorldHint: runOpenWorld,
            },
          }
        : {
            ...t,
            annotations: {
              readOnlyHint: true,
              destructiveHint: false,
              idempotentHint: true,
              openWorldHint: false,
            },
          },
    );
    return { jsonrpc: "2.0", id, result: { tools } };
  }

  if (req.method === "tools/call") {
    const name = String(req.params?.name ?? "");
    const args = (req.params?.arguments ?? {}) as Record<string, any>;

    try {
      if (name === "verin_skill") {
        return { jsonrpc: "2.0", id, result: toolResult(getAgentPrimer(), false, maxOutputBytes) };
      }

      if (name === "verin_trace") {
        const srcExt = extractSourceArg(args);
        if (!srcExt.ok) {
          return { jsonrpc: "2.0", id, result: toolResult({ ok: false, error: srcExt.error }, true, maxOutputBytes) };
        }
        const szErr = checkSourceSize(srcExt.source);
        if (szErr) return szErr;
        const events = Array.isArray(args.events)
          ? args.events.map((e: any) => ({ name: String(e?.name ?? ""), args: Array.isArray(e?.args) ? e.args : [] }))
          : [];
        if (events.length > maxEvents) {
          return {
            jsonrpc: "2.0",
            id,
            result: toolResult({ ok: false, error: `Too many events (${events.length} > maxEvents ${maxEvents})` }, true, maxOutputBytes),
          };
        }
        const reqFuel = typeof args.fuelLimit === "number" && args.fuelLimit > 0 ? Math.min(args.fuelLimit, maxFuel) : maxFuel;
        const inputs = args.inputs && typeof args.inputs === "object" ? args.inputs : {};
        const report = traceExecution(srcExt.source, {
          label: "mcp-trace.verin",
          baseDir: rootDir,
          inputs,
          events,
          hostOptions: {
            cwd: rootDir,
            allow: allowCaps,
            fsReadOnly,
            fuelLimit: reqFuel,
          },
        });
        return {
          jsonrpc: "2.0",
          id,
          result: toolResult({ ok: report.allAccepted, report, timeline: formatTraceTimeline(report) }, false, maxOutputBytes),
        };
      }

      if (name === "verin_diff") {
        const oldRaw = args.oldSource ?? args.before ?? args.old;
        const newRaw = args.newSource ?? args.after ?? args.new;
        if (typeof oldRaw !== "string" || !oldRaw.trim() || typeof newRaw !== "string" || !newRaw.trim()) {
          return {
            jsonrpc: "2.0",
            id,
            result: toolResult(
              { ok: false, error: "Missing required non-empty 'oldSource' and 'newSource' parameters" },
              true,
              maxOutputBytes,
            ),
          };
        }
        const bigOld = checkSourceSize(oldRaw);
        if (bigOld) return bigOld;
        const bigNew = checkSourceSize(newRaw);
        if (bigNew) return bigNew;
        const oldComp = compileSourceForMcp(oldRaw, rootDir);
        if (!oldComp.ok) {
          return { jsonrpc: "2.0", id, result: toolResult({ ok: false, which: "oldSource", diagnostics: oldComp.diagnostics }, true, maxOutputBytes) };
        }
        const newComp = compileSourceForMcp(newRaw, rootDir);
        if (!newComp.ok) {
          return { jsonrpc: "2.0", id, result: toolResult({ ok: false, which: "newSource", diagnostics: newComp.diagnostics }, true, maxOutputBytes) };
        }
        const diff = diffManifests(oldComp.manifest, newComp.manifest);
        return {
          jsonrpc: "2.0",
          id,
          result: toolResult({ ok: true, compatible: diff.compatible, diff, summary: formatSemanticDiff(diff) }, false, maxOutputBytes),
        };
      }

      if (name === "verin_check") {
        const srcArg = extractSourceArg(args);
        if (!srcArg.ok) return { jsonrpc: "2.0", id, result: toolResult({ ok: false, error: srcArg.error }, true, maxOutputBytes) };
        const source = srcArg.source;
        const tooBig = checkSourceSize(source);
        if (tooBig) return tooBig;
        const ast = resolveProgramImports(parse(source), { baseDir: rootDir });
        const checked = check(ast);
        const errors = checked.diagnostics.filter((d) => d.severity === "error");
        const out: Record<string, unknown> = {
          ok: errors.length === 0,
          diagnostics: checked.diagnostics,
        };
        if (args.format && errors.length === 0) {
          out.formatted = formatVerin(source);
        }
        return { jsonrpc: "2.0", id, result: toolResult(out, errors.length > 0, maxOutputBytes) };
      }

      if (name === "verin_verify") {
        const srcArg = extractSourceArg(args);
        if (!srcArg.ok) return { jsonrpc: "2.0", id, result: toolResult({ ok: false, error: srcArg.error }, true, maxOutputBytes) };
        const source = srcArg.source;
        const tooBig = checkSourceSize(source);
        if (tooBig) return tooBig;
        const comp = compileSourceForMcp(source, rootDir);
        if (!comp.ok) {
          return { jsonrpc: "2.0", id, result: toolResult({ ok: false, diagnostics: comp.diagnostics }, true, maxOutputBytes) };
        }
        const proof = verifyWasm(comp.wasm, {
          maxStates: typeof args.maxStates === "number" ? Math.min(args.maxStates, 10_000) : 2000,
          maxDepth: typeof args.maxDepth === "number" ? Math.min(args.maxDepth, 50) : 20,
        });
        const out: Record<string, unknown> = {
          ...proof,
          wasmBytes: comp.wasm.byteLength,
          capabilities: comp.manifest.capabilities,
        };
        if (!proof.ok) out.explanation = formatVerifyExplanation(proof);
        if (args.exportFormat === "lean") out.formal = emitLean4(comp.checked);
        else if (args.exportFormat === "tla") out.formal = emitTlaPlus(comp.checked);
        else if (args.exportFormat === "smt") out.formal = emitSmtLib(comp.checked);
        return { jsonrpc: "2.0", id, result: toolResult(out, !proof.ok, maxOutputBytes) };
      }

      if (name === "verin_run") {
        const srcArg = extractSourceArg(args);
        if (!srcArg.ok) return { jsonrpc: "2.0", id, result: toolResult({ ok: false, error: srcArg.error }, true, maxOutputBytes) };
        const source = srcArg.source;
        const tooBig = checkSourceSize(source);
        if (tooBig) return tooBig;
        const events = Array.isArray(args.events) ? args.events : [];
        if (Number.isFinite(maxEvents) && maxEvents >= 0 && events.length > maxEvents) {
          return {
            jsonrpc: "2.0",
            id,
            result: toolResult(
              {
                ok: false,
                error: `Too many events (${events.length}) in verin_run call (maxEvents: ${maxEvents})`,
              },
              true,
              maxOutputBytes,
            ),
          };
        }
        // Enforce server-level capability policy strictly before execution
        const comp = compileSourceForMcp(source, rootDir);
        if (!comp.ok) {
          return { jsonrpc: "2.0", id, result: toolResult({ ok: false, diagnostics: comp.diagnostics }, true, maxOutputBytes) };
        }
        const pureBuiltins = new Set(["data", "json", "math", "bytes", "path", "ip", "glob", "map", "crypto"]);
        const denied = comp.manifest.capabilities.filter((c) => !pureBuiltins.has(c) && !allowCaps.includes(c));
        if (denied.length > 0) {
          return {
            jsonrpc: "2.0",
            id,
            result: toolResult(
              {
                ok: false,
                error: `Capability denied by MCP sandbox policy: [${denied.join(", ")}] (allowed: [${allowCaps.join(", ")}])`,
                requestedCapabilities: comp.manifest.capabilities,
                allowedCapabilities: allowCaps,
              },
              true,
              maxOutputBytes,
            ),
          };
        }

        // Enforce monotonic fuel ceiling across init + ALL events (caller may tighten, never widen!)
        const reqFuel = typeof args.fuelLimit === "number" && args.fuelLimit > 0 ? args.fuelLimit : maxFuel;
        const fuelLimit = Math.min(reqFuel, maxFuel);

        // If fs is read-only at the MCP policy level, reject fs.write/mkdir/rm calls in the host!
        const hostOpts: HostOptions = {
          cwd: rootDir,
          allow: allowCaps,
          fuelLimit,
          fsReadOnly,
        };

        let res = args.snapshot
          ? stepMachine(comp.wasm, args.snapshot as Snapshot, { name: "__noop__" }, hostOpts)
          : initMachine(comp.wasm, (args.inputs ?? {}) as Record<string, unknown>, hostOpts);

        let totalFuel = res.fuelUsed;
        const logs: string[] = res.ptyOutput ? [res.ptyOutput] : [];

        for (const ev of events) {
          if (res.done) break;
          if (Number.isFinite(maxWallTimeMs) && maxWallTimeMs > 0 && Date.now() - startedAt > maxWallTimeMs) {
            return {
              jsonrpc: "2.0",
              id,
              result: toolResult(
                {
                  ok: false,
                  error: `Execution exceeded maxWallTimeMs (${maxWallTimeMs}ms)`,
                  fuelUsed: totalFuel,
                },
                true,
                maxOutputBytes,
              ),
            };
          }
          const remainingFuel = Math.max(0, fuelLimit - totalFuel);
          if (remainingFuel <= 0) {
            return {
              jsonrpc: "2.0",
              id,
              result: toolResult(
                {
                  ok: false,
                  error: `Total fuel budget exhausted across events (${totalFuel}/${fuelLimit})`,
                  fuelUsed: totalFuel,
                  fuelLimit,
                },
                true,
                maxOutputBytes,
              ),
            };
          }
          res = stepMachine(
            comp.wasm,
            res.snapshot,
            { name: String(ev.name), args: Array.isArray(ev.args) ? ev.args : [] },
            { ...hostOpts, fuelLimit: remainingFuel },
          );
          totalFuel += res.fuelUsed;
          if (res.ptyOutput) logs.push(res.ptyOutput);
        }

        const ptyOut = logs.join("");
        const includeSnap = !res.done || Boolean(args.includeSnapshot);
        const lastJournal = res.snapshot.journal[res.snapshot.journal.length - 1];
        const payload: Record<string, unknown> = {
          ok: res.ok,
          done: res.done,
          output: res.output,
          fuelUsed: totalFuel,
          wasmBytes: comp.wasm.byteLength,
          capabilities: comp.manifest.capabilities,
        };
        if (ptyOut) payload.ptyOutput = ptyOut;
        if (res.refused) payload.refused = res.refused;
        if (lastJournal?.hash) payload.journalHash = lastJournal.hash;
        if (includeSnap) {
          payload.state = res.snapshot.state;
          payload.snapshot = res.snapshot;
        }
        return {
          jsonrpc: "2.0",
          id,
          result: toolResult(payload, false, maxOutputBytes),
        };
      }

      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Unknown tool: ${name}` },
      };
    } catch (err: any) {
      const msg = err?.message ?? String(err);
      let hint: string | undefined;
      if (/ParseError/i.test(msg)) {
        hint = "Verin syntax: no let/const/function/while/===; use x = 1, fn f(a) { ... }, for i in 0..n { if c { break } }, ==/!=, r[k] = v, r.a = v.";
      } else if (/Unknown host call/i.test(msg) && !/hint:/i.test(msg)) {
        hint = "Built-ins: int/float/num/str/keys/values/entries/uniq, json.decode/encode, data.csv/ndjson, .starts/.ends/.has/.slice/.split/.trim.";
      } else if (/string|number|NaN|type/i.test(msg)) {
        hint = "data.csv() cells are strings (convert via num(r.col) or int(r.col)); concatenate numbers via str(n) or \"${n}\".";
      }
      return {
        jsonrpc: "2.0",
        id,
        result: toolResult({ ok: false, error: msg, ...(hint ? { hint } : {}) }, true, maxOutputBytes),
      };
    }
  }

  return {
    jsonrpc: "2.0",
    id,
    error: { code: -32601, message: `Method not found: ${req.method}` },
  };
}

/**
 * Start a Streamable HTTP MCP server (`POST /mcp` JSON-RPC 2.0 + `GET /health`)
 * with built-in DDoS / abuse protection (per-IP token bucket, concurrency cap,
 * request/output byte caps, batch amplification guard, and Slowloris timeouts).
 */
export async function startMcpHttpServer(opts: McpServerOptions = {}): Promise<{
  host: string;
  port: number;
  url: string;
  stats: () => McpGuardStats;
  close: () => Promise<void>;
}> {
  const host = opts.host ?? "127.0.0.1";
  const requestedPort = opts.port ?? 3100;
  const rateLimitRps = opts.rateLimitRps ?? DEFAULT_RATE_LIMIT_RPS;
  const rateLimitBurst = opts.rateLimitBurst ?? DEFAULT_RATE_LIMIT_BURST;
  const maxTrackedIps = opts.maxTrackedIps ?? DEFAULT_MAX_TRACKED_IPS;
  const trustProxy = opts.trustProxy ?? false;
  const maxConcurrent = opts.maxConcurrent ?? DEFAULT_MAX_CONCURRENT;
  const maxBodyBytes = opts.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const maxOutputBytes = opts.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  const maxBatchSize = opts.maxBatchSize ?? DEFAULT_MAX_BATCH_SIZE;
  const maxEvents = opts.maxEvents ?? DEFAULT_MAX_EVENTS;
  const bodyTimeoutMs = opts.bodyTimeoutMs ?? DEFAULT_BODY_TIMEOUT_MS;
  const maxWallTimeMs = opts.maxWallTimeMs ?? DEFAULT_MAX_WALL_TIME_MS;

  const limiter = new IpTokenBucket(rateLimitRps, rateLimitBurst, maxTrackedIps);
  const guardStats: McpGuardStats = {
    activeRequests: 0,
    totalRequests: 0,
    rejectedRateLimit: 0,
    rejectedConcurrency: 0,
    rejectedPayload: 0,
    rejectedBatch: 0,
    rejectedTimeout: 0,
  };

  const clientIpOf = (req: IncomingMessage): string => {
    if (trustProxy) {
      const xff = req.headers["x-forwarded-for"];
      const raw = Array.isArray(xff) ? xff[0] : xff;
      if (raw) {
        const first = raw.split(",")[0]?.trim();
        if (first) return first;
      }
    }
    return req.socket?.remoteAddress ?? "unknown";
  };

  const sendJsonError = (
    res: ServerResponse,
    status: number,
    code: number,
    message: string,
    extraHeaders?: Record<string, string>,
  ) => {
    if (res.writableEnded || res.destroyed) return;
    res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", ...extraHeaders });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code, message } }));
  };

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const urlPath = (req.url ?? "/").split("?")[0];

    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "POST, GET, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Accept, Mcp-Session-Id");

    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    if (req.method === "GET" && urlPath === "/health") {
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(
        JSON.stringify({
          ok: true,
          server: SERVER_INFO,
          transport: "streamable-http",
          caps: opts.caps ?? ["fs:ro", "pty"],
          fuelLimit: opts.fuelLimit ?? 100_000,
          limits: {
            rateLimitRps,
            rateLimitBurst,
            maxConcurrent,
            maxBodyBytes,
            maxOutputBytes,
            maxBatchSize,
            maxEvents,
            bodyTimeoutMs,
            maxWallTimeMs,
          },
          stats: { ...guardStats },
        }),
      );
      return;
    }

    if (req.method === "POST" && (urlPath === "/mcp" || urlPath === "/")) {
      guardStats.totalRequests++;
      const ip = clientIpOf(req);

      // Guard 1: Per-IP token-bucket rate limiter
      const rl = limiter.consume(ip, 1);
      if (!rl.allowed) {
        guardStats.rejectedRateLimit++;
        sendJsonError(res, 429, -32029, "Rate limit exceeded", { "Retry-After": String(rl.retryAfterSec) });
        return;
      }

      // Guard 2: In-flight concurrency cap
      if (Number.isFinite(maxConcurrent) && maxConcurrent > 0 && guardStats.activeRequests >= maxConcurrent) {
        guardStats.rejectedConcurrency++;
        sendJsonError(res, 503, -32053, "Server busy: max concurrent requests reached", { "Retry-After": "1" });
        return;
      }

      // Guard 3: Content-Length pre-check before buffering any chunks
      const clHeader = req.headers["content-length"];
      const declaredLen = clHeader !== undefined ? Number(Array.isArray(clHeader) ? clHeader[0] : clHeader) : NaN;
      if (Number.isFinite(declaredLen) && declaredLen > maxBodyBytes) {
        guardStats.rejectedPayload++;
        sendJsonError(res, 413, -32600, `Payload too large (maxBodyBytes: ${maxBodyBytes})`);
        req.resume();
        return;
      }

      guardStats.activeRequests++;
      let released = false;
      let aborted = false;
      let bodyTimer: ReturnType<typeof setTimeout> | null = null;
      const release = () => {
        if (bodyTimer) {
          clearTimeout(bodyTimer);
          bodyTimer = null;
        }
        if (!released) {
          released = true;
          guardStats.activeRequests = Math.max(0, guardStats.activeRequests - 1);
        }
      };
      res.once("close", release);
      req.once("error", release);

      // Guard 4: Slowloris request body read timeout
      if (Number.isFinite(bodyTimeoutMs) && bodyTimeoutMs > 0) {
        bodyTimer = setTimeout(() => {
          if (aborted || res.writableEnded) return;
          aborted = true;
          guardStats.rejectedTimeout++;
          sendJsonError(res, 408, -32008, `Request body timeout (${bodyTimeoutMs}ms)`);
          release();
          req.destroy();
        }, bodyTimeoutMs);
        bodyTimer.unref?.();
      }

      const chunks: Buffer[] = [];
      let totalBytes = 0;
      req.on("data", (chunk: Buffer) => {
        if (aborted) return;
        totalBytes += chunk.length;
        if (totalBytes > maxBodyBytes) {
          aborted = true;
          guardStats.rejectedPayload++;
          sendJsonError(res, 413, -32600, `Payload too large (maxBodyBytes: ${maxBodyBytes})`);
          release();
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on("end", () => {
        if (aborted) return;
        if (bodyTimer) {
          clearTimeout(bodyTimer);
          bodyTimer = null;
        }
        try {
          const raw = Buffer.concat(chunks).toString("utf8").trim();
          const parsed = JSON.parse(raw);
          if (Array.isArray(parsed)) {
            // Guard 5: JSON-RPC batch size cap & per-item token accounting (blocks batch amplification)
            if (parsed.length === 0) {
              guardStats.rejectedBatch++;
              sendJsonError(res, 400, -32600, "Invalid Request: empty JSON-RPC batch");
              return;
            }
            if (Number.isFinite(maxBatchSize) && maxBatchSize > 0 && parsed.length > maxBatchSize) {
              guardStats.rejectedBatch++;
              sendJsonError(res, 400, -32600, `Batch too large (${parsed.length}, maxBatchSize: ${maxBatchSize})`);
              return;
            }
            if (parsed.length > 1) {
              const extra = limiter.consume(ip, parsed.length - 1);
              if (!extra.allowed) {
                guardStats.rejectedRateLimit++;
                sendJsonError(res, 429, -32029, "Rate limit exceeded for JSON-RPC batch", {
                  "Retry-After": String(extra.retryAfterSec),
                });
                return;
              }
            }
            const batchStart = Date.now();
            const responses: JsonRpcResponse[] = [];
            for (const item of parsed) {
              if (Number.isFinite(maxWallTimeMs) && maxWallTimeMs > 0 && Date.now() - batchStart > maxWallTimeMs) {
                guardStats.rejectedTimeout++;
                sendJsonError(res, 504, -32008, `Batch execution exceeded maxWallTimeMs (${maxWallTimeMs}ms)`);
                return;
              }
              const r = handleMcpJsonRpc(item, opts);
              if (r !== null) responses.push(r);
            }
            res.writeHead(responses.length > 0 ? 200 : 202, { "Content-Type": "application/json; charset=utf-8" });
            res.end(responses.length > 0 ? JSON.stringify(responses) : "");
          } else {
            const resp = handleMcpJsonRpc(parsed, opts);
            if (!resp) {
              res.writeHead(202);
              res.end();
            } else {
              res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
              res.end(JSON.stringify(resp));
            }
          }
        } catch (err: any) {
          sendJsonError(res, 400, -32700, `Parse error: ${err?.message ?? String(err)}`);
        } finally {
          release();
        }
      });
      return;
    }

    res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ error: "Not found. POST JSON-RPC 2.0 requests to /mcp." }));
  });

  server.headersTimeout = Math.max(bodyTimeoutMs, 5_000);
  server.requestTimeout = Math.max(bodyTimeoutMs + maxWallTimeMs + 5_000, 15_000);
  server.keepAliveTimeout = 5_000;

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(requestedPort, host, () => resolveListen());
  });
  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : requestedPort;
  return {
    host,
    port: actualPort,
    url: `http://${host}:${actualPort}/mcp`,
    stats: () => ({ ...guardStats }),
    close: () =>
      new Promise<void>((resClose, rejClose) => {
        (server as any).closeIdleConnections?.();
        server.close((err) => (err ? rejClose(err) : resClose()));
      }),
  };
}

/**
 * Start a line-delimited JSON-RPC 2.0 MCP server over stdio (for local IDE / CLI MCP clients).
 */
export function startMcpStdioServer(opts: McpServerOptions = {}): void {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    try {
      const req = JSON.parse(trimmed) as JsonRpcRequest;
      const resp = handleMcpJsonRpc(req, opts);
      if (resp) process.stdout.write(JSON.stringify(resp) + "\n");
    } catch (err: any) {
      const errResp: JsonRpcResponse = {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: `Parse error: ${err?.message ?? String(err)}` },
      };
      process.stdout.write(JSON.stringify(errResp) + "\n");
    }
  });
}
