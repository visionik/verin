#!/usr/bin/env node
/**
 * Zero-dependency npm build script for `verin`.
 * Strips TypeScript types from `src/*.ts` into `dist/*.js` using Node 22's built-in
 * `stripTypeScriptTypes` so `npx verin` and `import "verin"` work cleanly inside `node_modules/`
 * (where Node disables native `.ts` type-stripping by design).
 */
import { chmodSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SRC = join(ROOT, "src");
const DIST = join(ROOT, "dist");

rmSync(DIST, { recursive: true, force: true });
mkdirSync(DIST, { recursive: true });

const files = readdirSync(SRC).filter((f) => f.endsWith(".ts")).sort();
for (const f of files) {
  const raw = readFileSync(join(SRC, f), "utf8");
  const stripped = stripTypeScriptTypes(raw, { mode: "transform" });
  const js = stripped
    .replace(/(from\s+["']\.\/[^"']+)\.ts(["'])/g, "$1.js$2")
    .replace(/(import\(\s*["']\.\/[^"']+)\.ts(["']\s*\))/g, "$1.js$2");
  const outPath = join(DIST, f.replace(/\.ts$/, ".js"));
  writeFileSync(outPath, js, "utf8");
  if (f === "cli.ts") chmodSync(outPath, 0o755);
}

console.log(`Built ${files.length} JS modules -> ${DIST}`);
