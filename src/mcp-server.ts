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
import { emitLean4, emitTlaPlus } from "./formal-emit.ts";
import { formatVerin } from "./fmt.ts";
import { initMachine, readManifest, stepMachine, type HostOptions, type Snapshot } from "./host.ts";
import { resolveProgramImports } from "./modules.ts";
import { parse } from "./parser.ts";
import { getAgentPrimer } from "./skill.ts";
import { emitSmtLib, verifyWasm } from "./verify.ts";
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
const SERVER_INFO = { name: "verin-mcp", version: "0.4.0" };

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
    name: "verin_skill",
    description:
      "Return the compact (<1,500-token) Verin language primer (grammar, 5 laws, capability model, stdlib, and canonical examples) for authoring `.verin` code.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
];

function toolResult(payload: unknown, isError = false) {
  return {
    content: [
      {
        type: "text",
        text: typeof payload === "string" ? payload : JSON.stringify(payload, null, 2),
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
  const { allowCaps, fsReadOnly } = parseCapsPolicy(opts.caps ?? ["fs:ro", "pty"]);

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
    return { jsonrpc: "2.0", id, result: { tools: TOOL_DEFINITIONS } };
  }

  if (req.method === "tools/call") {
    const name = String(req.params?.name ?? "");
    const args = (req.params?.arguments ?? {}) as Record<string, any>;

    try {
      if (name === "verin_skill") {
        return { jsonrpc: "2.0", id, result: toolResult(getAgentPrimer()) };
      }

      if (name === "verin_check") {
        const source = String(args.source ?? "");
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
        return { jsonrpc: "2.0", id, result: toolResult(out, errors.length > 0) };
      }

      if (name === "verin_verify") {
        const source = String(args.source ?? "");
        const comp = compileSourceForMcp(source, rootDir);
        if (!comp.ok) {
          return { jsonrpc: "2.0", id, result: toolResult({ ok: false, diagnostics: comp.diagnostics }, true) };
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
        if (args.exportFormat === "lean") out.formal = emitLean4(comp.checked);
        else if (args.exportFormat === "tla") out.formal = emitTlaPlus(comp.checked);
        else if (args.exportFormat === "smt") out.formal = emitSmtLib(comp.checked);
        return { jsonrpc: "2.0", id, result: toolResult(out, !proof.ok) };
      }

      if (name === "verin_run") {
        const source = String(args.source ?? "");
        // Enforce server-level capability policy strictly before execution
        const comp = compileSourceForMcp(source, rootDir);
        if (!comp.ok) {
          return { jsonrpc: "2.0", id, result: toolResult({ ok: false, diagnostics: comp.diagnostics }, true) };
        }
        const denied = comp.manifest.capabilities.filter((c) => !allowCaps.includes(c));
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
            ),
          };
        }

        // Enforce monotonic fuel ceiling (caller may tighten, never widen!)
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

        const events = Array.isArray(args.events) ? args.events : [];
        let totalFuel = res.fuelUsed;
        const logs: string[] = res.ptyOutput ? [res.ptyOutput] : [];

        for (const ev of events) {
          if (res.done) break;
          res = stepMachine(
            comp.wasm,
            res.snapshot,
            { name: String(ev.name), args: Array.isArray(ev.args) ? ev.args : [] },
            hostOpts,
          );
          totalFuel += res.fuelUsed;
          if (res.ptyOutput) logs.push(res.ptyOutput);
        }

        return {
          jsonrpc: "2.0",
          id,
          result: toolResult({
            ok: res.ok,
            done: res.done,
            state: res.snapshot.state,
            output: res.output,
            ptyOutput: logs.join(""),
            fuelUsed: totalFuel,
            wasmBytes: comp.wasm.byteLength,
            capabilities: comp.manifest.capabilities,
            snapshot: res.snapshot,
            refused: res.refused ?? null,
          }),
        };
      }

      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Unknown tool: ${name}` },
      };
    } catch (err: any) {
      return {
        jsonrpc: "2.0",
        id,
        result: toolResult({ ok: false, error: err?.message ?? String(err) }, true),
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
 * Start a Streamable HTTP MCP server (`POST /mcp` JSON-RPC 2.0 + `GET /health`).
 */
export async function startMcpHttpServer(opts: McpServerOptions = {}): Promise<{
  host: string;
  port: number;
  url: string;
  close: () => Promise<void>;
}> {
  const host = opts.host ?? "127.0.0.1";
  const requestedPort = opts.port ?? 3100;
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
        }),
      );
      return;
    }

    if (req.method === "POST" && (urlPath === "/mcp" || urlPath === "/")) {
      const chunks: Buffer[] = [];
      let totalBytes = 0;
      req.on("data", (chunk: Buffer) => {
        totalBytes += chunk.length;
        if (totalBytes > 2_000_000) {
          res.writeHead(413, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Payload too large" } }));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on("end", () => {
        try {
          const raw = Buffer.concat(chunks).toString("utf8").trim();
          const parsed = JSON.parse(raw);
          if (Array.isArray(parsed)) {
            const responses = parsed
              .map((item) => handleMcpJsonRpc(item, opts))
              .filter((r): r is JsonRpcResponse => r !== null);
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
          res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: null,
              error: { code: -32700, message: `Parse error: ${err?.message ?? String(err)}` },
            }),
          );
        }
      });
      return;
    }

    res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ error: "Not found. POST JSON-RPC 2.0 requests to /mcp." }));
  });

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
    close: () => new Promise<void>((resClose, rejClose) => server.close((err) => (err ? rejClose(err) : resClose()))),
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
