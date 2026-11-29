#!/usr/bin/env node
/**
 * Launcher for `verin mcp --stdio` from the Claude Code / Grok Build plugin.
 * Prefers local repo `dist/cli.js` -> global `verin` -> `npx -y verin-lang`.
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repoCli = resolve(here, "..", "..", "..", "dist", "cli.js");
const extraArgs = process.argv.slice(2);
const mcpArgs = ["mcp", "--stdio", ...(extraArgs.length ? extraArgs : ["--caps", "fs:ro"])];

let cmd = "npx";
let args = ["-y", "verin-lang", ...mcpArgs];
if (existsSync(repoCli)) {
  cmd = process.execPath;
  args = [repoCli, ...mcpArgs];
}

const child = spawn(cmd, args, { stdio: "inherit" });
child.on("exit", (code) => process.exit(code ?? 0));
child.on("error", (err) => {
  process.stderr.write(`verin-mcp launcher error: ${err.message}\n`);
  process.exit(1);
});
