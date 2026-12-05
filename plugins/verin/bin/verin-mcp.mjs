#!/usr/bin/env node
/**
 * Launcher for `verin mcp --stdio` from the Claude Code / Grok Build plugin.
 * Prefers local repo `dist/cli.js` -> global `verin` -> `npx -y verin-lang`.
 */
import { spawn } from "node:child_process";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveVerinLauncher } from "./resolve-verin.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const extraArgs = process.argv.slice(2);
const mcpArgs = ["mcp", "--stdio", ...(extraArgs.length ? extraArgs : ["--caps", "fs:ro"])];
const launcher = resolveVerinLauncher(here);

const child = spawn(launcher.cmd, [...launcher.prefixArgs, ...mcpArgs], {
  stdio: "inherit",
  shell: launcher.shell,
});
child.on("exit", (code) => process.exit(code ?? 0));
child.on("error", (err) => {
  process.stderr.write(`verin-mcp launcher error (${launcher.cmd}): ${err.message}\n`);
  process.exit(1);
});
