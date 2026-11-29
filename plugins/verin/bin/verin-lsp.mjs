#!/usr/bin/env node
/**
 * Launcher for `verin lsp` from the Claude Code / Grok Build plugin.
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repoCli = resolve(here, "..", "..", "..", "dist", "cli.js");

let cmd = "npx";
let args = ["-y", "verin-lang", "lsp"];
if (existsSync(repoCli)) {
  cmd = process.execPath;
  args = [repoCli, "lsp"];
}

const child = spawn(cmd, args, { stdio: "inherit" });
child.on("exit", (code) => process.exit(code ?? 0));
child.on("error", (err) => {
  process.stderr.write(`verin-lsp launcher error: ${err.message}\n`);
  process.exit(1);
});
