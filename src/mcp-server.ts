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
import { filterUserVars } from "./target.ts";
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
  /** Pretty-print JSON tool responses (default: false for compact token-efficient JSON). */
  pretty?: boolean;
  /** Hide separate `verin_trace` from tools/list (use `verin_run` with `trace: true`; server still dispatches `verin_trace`). */
  compactTools?: boolean;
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
const SERVER_INFO = { name: "verin-mcp", version: "0.6.0" };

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

export const TOOL_DEFINITIONS = [
  {
    name: "verin_run",
    description:
      "Compile & run `.verin` in a sandboxed WASM VM (cap/fuel bounded). Use for read-only audits, pipelines, or stepping/tracing statecharts.",
    inputSchema: {
      type: "object",
      properties: {
        code: { type: "string", description: "Verin source (aliases: source, script)." },
        inputs: { type: "object", description: "Machine `input` params." },
        events: {
          type: "array",
          description: "Events `{name,args?}` (`@timer` advances timers).",
          items: {
            type: "object",
            properties: {
              name: { type: "string" },
              args: { type: "array", items: {} },
            },
            required: ["name"],
          },
        },
        snapshot: { type: "object", description: "Resume snapshot JSON." },
        fuel: { type: "number", description: "Tighter fuel cap (<= server cap)." },
        full: { type: "boolean", description: "Include full snapshot when done (default false)." },
        trace: { type: "boolean", description: "Run step-by-step statechart tracer." },
      },
      required: ["code"],
    },
  },
  {
    name: "verin_verify",
    description:
      "BFS model-check `.verin` invariants/liveness on compiled `.wasm`; optionally export Lean 4, TLA+, or Z3 SMT.",
    inputSchema: {
      type: "object",
      properties: {
        code: { type: "string", description: "Verin source." },
        states: { type: "number", description: "Max BFS states (default 2000)." },
        depth: { type: "number", description: "Max BFS depth (default 20)." },
        format: { type: "string", enum: ["lean", "tla", "smt"], description: "Formal export." },
      },
      required: ["code"],
    },
  },
  {
    name: "verin_check",
    description: "Statically check `.verin` (types, caps, bounds, invariants) without running.",
    inputSchema: {
      type: "object",
      properties: {
        code: { type: "string", description: "Verin source." },
        format: { type: "boolean", description: "Return formatted source." },
      },
      required: ["code"],
    },
  },
  {
    name: "verin_diff",
    description: "Semantic diff between two `.verin` versions (breaking state/cap/invariant changes).",
    inputSchema: {
      type: "object",
      properties: {
        old: { type: "string", description: "Before source (aliases: oldSource, before)." },
        new: { type: "string", description: "After source (aliases: newSource, after)." },
        format: { type: "string", enum: ["compact", "json"], description: "Output format (default compact)." },
      },
      required: ["old", "new"],
    },
  },
  {
    name: "verin_trace",
    description: "Trace `.verin` statechart transitions, var diffs, emits, and `@timer` ticks.",
    inputSchema: {
      type: "object",
      properties: {
        code: { type: "string", description: "Verin source." },
        inputs: { type: "object", description: "Machine `input` params." },
        events: {
          type: "array",
          description: "Events `{name,args?}` (`@timer` advances timers).",
          items: {
            type: "object",
            properties: {
              name: { type: "string" },
              args: { type: "array", items: {} },
            },
            required: ["name"],
          },
        },
        fuel: { type: "number", description: "Tighter fuel cap." },
        format: { type: "string", enum: ["compact", "json"], description: "Output format (default compact)." },
      },
      required: ["code"],
    },
  },
  {
    name: "verin_skill",
    description: "Return compact Verin syntax, caps, stdlib, and examples primer.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
];

function extractSourceArg(args: Record<string, any>): { ok: true; source: string } | { ok: false; error: string } {
  const raw = args.code ?? args.source ?? args.script;
  if (typeof raw !== "string" || !raw.trim()) {
    const keys = Object.keys(args);
    return {
      ok: false,
      error: `Missing non-empty 'code' parameter (pass .verin code in 'code' or 'source'${keys.length ? `; received keys: [${keys.join(", ")}]` : ""})`,
    };
  }
  return { ok: true, source: raw };
}

function compactDiagnostics(diags: Array<{ severity: string; message: string; span?: { line: number; col: number }; hint?: string }>) {
  return diags.map((d) => {
    const out: Record<string, unknown> = { severity: d.severity, message: d.message };
    if (d.span) out.loc = `${d.span.line}:${d.span.col}`;
    if (d.hint) out.hint = d.hint;
    return out;
  });
}

function toolResult(payload: unknown, isError = false, maxOutputBytes = DEFAULT_MAX_OUTPUT_BYTES, pretty = false) {
  let text = typeof payload === "string" ? payload : pretty ? JSON.stringify(payload, null, 2) : JSON.stringify(payload);
  if (Number.isFinite(maxOutputBytes) && maxOutputBytes > 0 && Buffer.byteLength(text, "utf8") > maxOutputBytes) {
    const previewBudget = Math.max(0, Math.min(512, maxOutputBytes - 200));
    const preview = text.slice(0, previewBudget);
    const trunc = {
      ok: false,
      error: `Output size (${Buffer.byteLength(text, "utf8")} bytes) exceeded maxOutputBytes (${maxOutputBytes})`,
      outputTruncated: true,
      maxOutputBytes,
      preview,
    };
    text = pretty ? JSON.stringify(trunc, null, 2) : JSON.stringify(trunc);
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
  const pretty = Boolean(opts.pretty);
  const compactTools = Boolean(opts.compactTools);
  const { allowCaps, fsReadOnly } = parseCapsPolicy(opts.caps ?? ["fs:ro", "pty"]);
  const startedAt = Date.now();
  const respond = (payload: unknown, isError = false) => toolResult(payload, isError, maxOutputBytes, pretty);

  const checkSourceSize = (source: string): JsonRpcResponse | null => {
    const byteLen = Buffer.byteLength(source, "utf8");
    if (Number.isFinite(maxSourceBytes) && maxSourceBytes > 0 && byteLen > maxSourceBytes) {
      return {
        jsonrpc: "2.0",
        id,
        result: respond(
          {
            ok: false,
            error: `Source size (${byteLen} bytes) exceeded maxSourceBytes (${maxSourceBytes})`,
          },
          true,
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
    const advertised = compactTools ? TOOL_DEFINITIONS.filter((t) => t.name !== "verin_trace") : TOOL_DEFINITIONS;
    const tools = advertised.map((t) =>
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
        return { jsonrpc: "2.0", id, result: respond(getAgentPrimer(), false) };
      }

      if (name === "verin_trace" || (name === "verin_run" && Boolean(args.trace))) {
        const srcExt = extractSourceArg(args);
        if (!srcExt.ok) {
          return { jsonrpc: "2.0", id, result: respond({ ok: false, error: srcExt.error }, true) };
        }
        const szErr = checkSourceSize(srcExt.source);
        if (szErr) return szErr;
        const events = Array.isArray(args.events)
          ? args.events.map((e: any) =>
              typeof e === "string"
                ? { name: e, args: [] }
                : { name: String(e?.name ?? ""), args: Array.isArray(e?.args) ? e.args : [] },
            )
          : [];
        if (events.length > maxEvents) {
          return {
            jsonrpc: "2.0",
            id,
            result: respond({ ok: false, error: `Too many events (${events.length} > maxEvents ${maxEvents})` }, true),
          };
        }
        const rawFuel = args.fuel ?? args.fuelLimit;
        const reqFuel = typeof rawFuel === "number" && rawFuel > 0 ? Math.min(rawFuel, maxFuel) : maxFuel;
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
        const fmt = args.format === "json" ? "json" : "compact";
        const payload =
          fmt === "json"
            ? { ok: report.allAccepted, report }
            : { ok: report.allAccepted, finalState: report.finalState, timeline: formatTraceTimeline(report, { compact: true }) };
        return { jsonrpc: "2.0", id, result: respond(payload, false) };
      }

      if (name === "verin_diff") {
        const oldRaw = args.old ?? args.oldSource ?? args.before;
        const newRaw = args.new ?? args.newSource ?? args.after;
        if (typeof oldRaw !== "string" || !oldRaw.trim() || typeof newRaw !== "string" || !newRaw.trim()) {
          return {
            jsonrpc: "2.0",
            id,
            result: respond({ ok: false, error: "Missing required non-empty 'old' and 'new' parameters" }, true),
          };
        }
        const bigOld = checkSourceSize(oldRaw);
        if (bigOld) return bigOld;
        const bigNew = checkSourceSize(newRaw);
        if (bigNew) return bigNew;
        const oldComp = compileSourceForMcp(oldRaw, rootDir);
        if (!oldComp.ok) {
          return { jsonrpc: "2.0", id, result: respond({ ok: false, which: "old", diagnostics: compactDiagnostics(oldComp.diagnostics) }, true) };
        }
        const newComp = compileSourceForMcp(newRaw, rootDir);
        if (!newComp.ok) {
          return { jsonrpc: "2.0", id, result: respond({ ok: false, which: "new", diagnostics: compactDiagnostics(newComp.diagnostics) }, true) };
        }
        const diff = diffManifests(oldComp.manifest, newComp.manifest);
        const fmt = args.format === "json" ? "json" : "compact";
        const payload =
          fmt === "json"
            ? { ok: true, compatible: diff.compatible, diff }
            : { ok: true, compatible: diff.compatible, summary: formatSemanticDiff(diff) };
        return { jsonrpc: "2.0", id, result: respond(payload, false) };
      }

      if (name === "verin_check") {
        const srcArg = extractSourceArg(args);
        if (!srcArg.ok) return { jsonrpc: "2.0", id, result: respond({ ok: false, error: srcArg.error }, true) };
        const source = srcArg.source;
        const tooBig = checkSourceSize(source);
        if (tooBig) return tooBig;
        const ast = resolveProgramImports(parse(source), { baseDir: rootDir });
        const checked = check(ast);
        const errors = checked.diagnostics.filter((d) => d.severity === "error");
        const out: Record<string, unknown> = {
          ok: errors.length === 0,
        };
        if (checked.diagnostics.length > 0) out.diagnostics = compactDiagnostics(checked.diagnostics);
        if (args.format && errors.length === 0) {
          out.formatted = formatVerin(source);
        }
        return { jsonrpc: "2.0", id, result: respond(out, errors.length > 0) };
      }

      if (name === "verin_verify") {
        const srcArg = extractSourceArg(args);
        if (!srcArg.ok) return { jsonrpc: "2.0", id, result: respond({ ok: false, error: srcArg.error }, true) };
        const source = srcArg.source;
        const tooBig = checkSourceSize(source);
        if (tooBig) return tooBig;
        const comp = compileSourceForMcp(source, rootDir);
        if (!comp.ok) {
          return { jsonrpc: "2.0", id, result: respond({ ok: false, diagnostics: compactDiagnostics(comp.diagnostics) }, true) };
        }
        const rawStates = args.states ?? args.maxStates;
        const rawDepth = args.depth ?? args.maxDepth;
        const exportFmt = args.format ?? args.exportFormat;
        const proof = verifyWasm(comp.wasm, {
          maxStates: typeof rawStates === "number" ? Math.min(rawStates, 10_000) : 2000,
          maxDepth: typeof rawDepth === "number" ? Math.min(rawDepth, 50) : 20,
        });
        const out: Record<string, unknown> = {
          ...proof,
          wasmBytes: comp.wasm.byteLength,
        };
        if (comp.manifest.capabilities.length > 0) out.capabilities = comp.manifest.capabilities;
        if (!proof.ok) out.explanation = formatVerifyExplanation(proof);
        if (exportFmt === "lean") out.formal = emitLean4(comp.checked);
        else if (exportFmt === "tla") out.formal = emitTlaPlus(comp.checked);
        else if (exportFmt === "smt") out.formal = emitSmtLib(comp.checked);
        return { jsonrpc: "2.0", id, result: respond(out, !proof.ok) };
      }

      if (name === "verin_run") {
        const srcArg = extractSourceArg(args);
        if (!srcArg.ok) return { jsonrpc: "2.0", id, result: respond({ ok: false, error: srcArg.error }, true) };
        const source = srcArg.source;
        const tooBig = checkSourceSize(source);
        if (tooBig) return tooBig;
        const events = Array.isArray(args.events) ? args.events : [];
        if (Number.isFinite(maxEvents) && maxEvents >= 0 && events.length > maxEvents) {
          return {
            jsonrpc: "2.0",
            id,
            result: respond(
              {
                ok: false,
                error: `Too many events (${events.length}) in verin_run call (maxEvents: ${maxEvents})`,
              },
              true,
            ),
          };
        }
        // Enforce server-level capability policy strictly before execution
        const comp = compileSourceForMcp(source, rootDir);
        if (!comp.ok) {
          return { jsonrpc: "2.0", id, result: respond({ ok: false, diagnostics: compactDiagnostics(comp.diagnostics) }, true) };
        }
        const pureBuiltins = new Set(["data", "json", "math", "bytes", "path", "ip", "glob", "map", "crypto"]);
        const denied = comp.manifest.capabilities.filter((c) => !pureBuiltins.has(c) && !allowCaps.includes(c));
        if (denied.length > 0) {
          return {
            jsonrpc: "2.0",
            id,
            result: respond(
              {
                ok: false,
                error: `Capability denied by MCP sandbox policy: [${denied.join(", ")}] (allowed: [${allowCaps.join(", ")}])`,
                requestedCapabilities: comp.manifest.capabilities,
                allowedCapabilities: allowCaps,
              },
              true,
            ),
          };
        }

        // Enforce monotonic fuel ceiling across init + ALL events (caller may tighten, never widen!)
        const rawFuel = args.fuel ?? args.fuelLimit;
        const reqFuel = typeof rawFuel === "number" && rawFuel > 0 ? rawFuel : maxFuel;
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
              result: respond(
                {
                  ok: false,
                  error: `Execution exceeded maxWallTimeMs (${maxWallTimeMs}ms)`,
                  fuelUsed: totalFuel,
                },
                true,
              ),
            };
          }
          const remainingFuel = Math.max(0, fuelLimit - totalFuel);
          if (remainingFuel <= 0) {
            return {
              jsonrpc: "2.0",
              id,
              result: respond(
                {
                  ok: false,
                  error: `Total fuel budget exhausted across events (${totalFuel}/${fuelLimit})`,
                  fuelUsed: totalFuel,
                  fuelLimit,
                },
                true,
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
        const includeSnap = !res.done || Boolean(args.full ?? args.includeSnapshot);
        const lastJournal = res.snapshot.journal[res.snapshot.journal.length - 1];
        const payload: Record<string, unknown> = {
          ok: res.ok,
          done: res.done,
          output: res.output,
          fuelUsed: totalFuel,
        };
        if (ptyOut) payload.ptyOutput = ptyOut;
        if (res.refused) payload.refused = res.refused;
        if (includeSnap) {
          payload.wasmBytes = comp.wasm.byteLength;
          if (comp.manifest.capabilities.length > 0) payload.capabilities = comp.manifest.capabilities;
          if (lastJournal?.hash) payload.journalHash = lastJournal.hash;
          payload.state = res.snapshot.state;
          const userVars = filterUserVars(res.snapshot.rootVars ?? {});
          if (Object.keys(userVars).length > 0) payload.vars = userVars;
          payload.snapshot = res.snapshot;
        }
        return {
          jsonrpc: "2.0",
          id,
          result: respond(payload, false),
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
        hint = "Verin syntax: no let/const/function/===; use x = 1, fn f(a) { ... }, while cond { ... }, bitset F : u8 { a, b }, initial state s { always when cond -> t }, raise ev(), ==/!=, r[k] = v, r.a = v.";
      } else if (/Unknown host call/i.test(msg) && !/hint:/i.test(msg)) {
        hint = "Built-ins: int/float/num/str/keys/values/entries/uniq, json.decode/encode, data.csv/ndjson, .starts/.ends/.has/.slice/.split/.trim.";
      } else if (/string|number|NaN|type/i.test(msg)) {
        hint = "data.csv() cells are strings (convert via num(r.col) or int(r.col)); concatenate numbers via str(n) or \"${n}\".";
      }
      return {
        jsonrpc: "2.0",
        id,
        result: respond({ ok: false, error: msg, ...(hint ? { hint } : {}) }, true),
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
