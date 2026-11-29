#!/usr/bin/env node
/**
 * PostToolUse hook for Claude Code / Grok Build:
 * Automatically runs `verin check --json` whenever a `.verin` file is written or edited.
 * Instant no-op (exit 0) for all non-`.verin` files.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

let raw = "";
try {
  raw = readFileSync(0, "utf8");
} catch {
  process.exit(0);
}
if (!raw.trim()) process.exit(0);

let payload;
try {
  payload = JSON.parse(raw);
} catch {
  process.exit(0);
}

const filePath = String(
  payload?.tool_input?.file_path ??
    payload?.tool_input?.path ??
    payload?.file_path ??
    "",
);
if (!filePath.endsWith(".verin") || !existsSync(filePath)) {
  process.exit(0);
}

const here = dirname(fileURLToPath(import.meta.url));
const repoCli = resolve(here, "..", "..", "..", "dist", "cli.js");
const cmd = existsSync(repoCli) ? process.execPath : "npx";
const args = existsSync(repoCli) ? [repoCli, "check", filePath, "--json"] : ["-y", "verin-lang", "check", filePath, "--json"];

const res = spawnSync(cmd, args, { encoding: "utf8", timeout: 15_000 });
if (res.status !== 0) {
  const msg = (res.stderr || res.stdout || "verin check failed").trim();
  process.stderr.write(`Verin check failed on ${filePath}:\n${msg}\n`);
  process.exit(2);
}
process.exit(0);
