#!/usr/bin/env node
/**
 * Minimal zero-dependency Read-Only Raw Filesystem MCP Server (stdio JSON-RPC 2.0).
 * Control arm for `evals/codemode-bench.ts`: exposes standard atomic file tools
 * (`fs_glob`, `fs_list`, `fs_stat`, `fs_read`) confined strictly to `--root <dir>`.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { relative, resolve, sep } from "node:path";
import { createInterface } from "node:readline";
import { fsGlob } from "../src/stdlib.ts";

const args = process.argv.slice(2);
let root = process.cwd();
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--root" && args[i + 1]) root = resolve(args[++i]);
}

function confine(relPath: string): string {
  const full = resolve(root, relPath || ".");
  if (full !== root && !full.startsWith(root + sep)) {
    throw new Error(`Path escapes sandbox root: ${relPath}`);
  }
  return full;
}

const RO_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

const TOOLS = [
  {
    name: "fs_glob",
    description: "Find files matching a glob pattern (e.g. 'src/**/*.ts', 'logs/*.ndjson') relative to the workspace root.",
    annotations: RO_ANNOTATIONS,
    inputSchema: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "Glob pattern relative to workspace root." },
      },
      required: ["pattern"],
    },
  },
  {
    name: "fs_list",
    description: "List entries in a directory relative to the workspace root.",
    annotations: RO_ANNOTATIONS,
    inputSchema: {
      type: "object",
      properties: {
        dir: { type: "string", description: "Directory path relative to workspace root (default '.')." },
      },
    },
  },
  {
    name: "fs_stat",
    description: "Return size and type metadata for a file or directory.",
    annotations: RO_ANNOTATIONS,
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Path relative to workspace root." },
      },
      required: ["path"],
    },
  },
  {
    name: "fs_read",
    description: "Read the full UTF-8 contents of a file relative to the workspace root.",
    annotations: RO_ANNOTATIONS,
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "File path relative to workspace root." },
      },
      required: ["path"],
    },
  },
];

function toolResult(payload: unknown, isError = false) {
  return {
    content: [{ type: "text", text: typeof payload === "string" ? payload : JSON.stringify(payload, null, 2) }],
    isError,
  };
}

function handleRequest(req: any): any | null {
  const id = req.id ?? null;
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
        protocolVersion: "2025-03-26",
        capabilities: { tools: {} },
        serverInfo: { name: "raw-fs-mcp", version: "1.0.0" },
      },
    };
  }
  if (req.method === "tools/list") {
    return { jsonrpc: "2.0", id, result: { tools: TOOLS } };
  }
  if (req.method === "tools/call") {
    const name = String(req.params?.name ?? "");
    const a = (req.params?.arguments ?? {}) as Record<string, any>;
    try {
      if (name === "fs_glob") {
        const pattern = String(a.pattern ?? "**/*");
        const matches = fsGlob(root, pattern).sort();
        return { jsonrpc: "2.0", id, result: toolResult({ pattern, count: matches.length, files: matches }) };
      }
      if (name === "fs_list") {
        const dirRel = String(a.dir ?? ".");
        const abs = confine(dirRel);
        const entries = readdirSync(abs, { withFileTypes: true })
          .map((e) => {
            const st = statSync(resolve(abs, e.name));
            return { name: e.name, kind: e.isDirectory() ? "dir" : "file", size: st.size };
          })
          .sort((x, y) => x.name.localeCompare(y.name));
        return { jsonrpc: "2.0", id, result: toolResult({ dir: dirRel, entries }) };
      }
      if (name === "fs_stat") {
        const p = String(a.path ?? ".");
        const abs = confine(p);
        if (!existsSync(abs)) {
          return { jsonrpc: "2.0", id, result: toolResult({ path: p, exists: false }) };
        }
        const st = statSync(abs);
        return {
          jsonrpc: "2.0",
          id,
          result: toolResult({
            path: relative(root, abs) || ".",
            exists: true,
            isFile: st.isFile(),
            isDir: st.isDirectory(),
            size: st.size,
          }),
        };
      }
      if (name === "fs_read") {
        const p = String(a.path ?? "");
        const abs = confine(p);
        const text = readFileSync(abs, "utf8");
        const lines = text.length === 0 ? 0 : text.split("\n").length;
        return {
          jsonrpc: "2.0",
          id,
          result: toolResult({ path: p, lines, bytes: Buffer.byteLength(text, "utf8"), text }),
        };
      }
      return { jsonrpc: "2.0", id, result: toolResult({ error: `Unknown tool: ${name}` }, true) };
    } catch (err) {
      return {
        jsonrpc: "2.0",
        id,
        result: toolResult({ error: err instanceof Error ? err.message : String(err) }, true),
      };
    }
  }
  return {
    jsonrpc: "2.0",
    id,
    error: { code: -32601, message: `Method not found: ${req.method}` },
  };
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  try {
    const req = JSON.parse(trimmed);
    const resp = handleRequest(req);
    if (resp !== null) {
      process.stdout.write(JSON.stringify(resp) + "\n");
    }
  } catch (err) {
    process.stdout.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: err instanceof Error ? err.message : String(err) },
      }) + "\n",
    );
  }
});
