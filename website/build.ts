#!/usr/bin/env node
/**
 * Zero-dependency static site generator & browser compiler bundler for verin-lang.org.
 * Outputs a 100% static site to `website/dist/` that runs Verin compilation,
 * WASM execution, BFS model checking, diagramming, and Lean 4/TLA+/Z3 export
 * completely client-side in the browser!
 */
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { compile, verifyWasm } from "../src/index.ts";
import { highlightCode, highlightVerin } from "./assets/highlight.js";

const REPO_BLOB = "https://github.com/visionik/verin/blob/main";
const SERVER_ST_URL = `${REPO_BLOB}/website/server.verin`;
const HTTP2_ST_URL = `${REPO_BLOB}/website/lib/http2.verin`;

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..");
const SRC = join(ROOT, "src");
const DOCS = join(ROOT, "docs");
const DIST = join(HERE, "dist");

rmSync(DIST, { recursive: true, force: true });
mkdirSync(join(DIST, "assets"), { recursive: true });
mkdirSync(join(DIST, "engine", "shims"), { recursive: true });

// Compute deterministic build hash for cache-busting all CSS/JS/ESM URLs (prevents 24h stale browser cache!)
const buildHasher = createHash("sha256");
for (const f of ["browser-init.js", "node-crypto.js", "node-fs.js", "node-path.js", "node-misc.js"]) {
  buildHasher.update(readFileSync(join(HERE, "shims", f)));
}
for (const f of ["styles.css", "site.js", "highlight.js", "playground.js", "tutorial.js", "tutorial-lessons.js", "docs.js", "corpus.js", "stats.js"]) {
  buildHasher.update(readFileSync(join(HERE, "assets", f)));
}
for (const f of readdirSync(DOCS).sort()) {
  if (f.endsWith(".md")) buildHasher.update(readFileSync(join(DOCS, f)));
}
buildHasher.update(readFileSync(join(HERE, "browser-entry.ts")));
const BUILD_VER = buildHasher.digest("hex").slice(0, 8);
const assetUrl = (p: string) => `${p}?v=${BUILD_VER}`;

// 1. Copy shims & static assets (rewriting absolute/relative ESM imports with ?v=BUILD_VER for instant cache-busting)
for (const f of ["browser-init.js", "node-crypto.js", "node-fs.js", "node-path.js", "node-misc.js"]) {
  const raw = readFileSync(join(HERE, "shims", f), "utf8");
  const bust = raw.replace(/(from\s+["']\.\/[^"']+\.js)(["'])/g, `$1?v=${BUILD_VER}$2`)
    .replace(/(import\s+["']\.\/[^"']+\.js)(["'])/g, `$1?v=${BUILD_VER}$2`);
  writeFileSync(join(DIST, "engine", "shims", f), bust, "utf8");
}
for (const f of ["styles.css", "site.js", "highlight.js", "playground.js", "tutorial.js", "tutorial-lessons.js", "docs.js", "corpus.js", "stats.js"]) {
  if (f.endsWith(".js")) {
    const raw = readFileSync(join(HERE, "assets", f), "utf8");
    const bust = raw
      .replace(/(from\s+["']\/(?:engine|assets)\/[^"']+\.js)(["'])/g, `$1?v=${BUILD_VER}$2`)
      .replace(/(fetch\(["']\/(?:docs-data|corpus-data)\.json)(["']\))/g, `$1?v=${BUILD_VER}$2`);
    writeFileSync(join(DIST, "assets", f), bust, "utf8");
  } else {
    copyFileSync(join(HERE, "assets", f), join(DIST, "assets", f));
  }
}

// 1b. Bundle repo `.verin` library modules into the browser VFS so pasting `website/server.verin`
// (or any snippet using `use ./lib/http2`, `use ../examples/lib/http`, `use acp/client`, etc.)
// compiles and verifies 100% client-side in the Playground!
const bundledModules: Record<string, string> = {};
if (existsSync(join(HERE, "lib", "http2.verin"))) {
  const h2 = readFileSync(join(HERE, "lib", "http2.verin"), "utf8");
  bundledModules["/workspace/lib/http2.verin"] = h2;
  bundledModules["/workspace/website/lib/http2.verin"] = h2;
}
if (existsSync(join(ROOT, "examples", "lib", "http.verin"))) {
  const h1 = readFileSync(join(ROOT, "examples", "lib", "http.verin"), "utf8");
  bundledModules["/examples/lib/http.verin"] = h1;
  bundledModules["/workspace/examples/lib/http.verin"] = h1;
}
const PKG_DIR = join(ROOT, "packages");
if (existsSync(PKG_DIR)) {
  for (const pkg of readdirSync(PKG_DIR)) {
    const pdir = join(PKG_DIR, pkg);
    if (!statSync(pdir).isDirectory()) continue;
    for (const f of readdirSync(pdir)) {
      if (!f.endsWith(".verin") && !f.endsWith(".st")) continue;
      bundledModules[`/workspace/packages/${pkg}/${f}`] = readFileSync(join(pdir, f), "utf8");
    }
  }
}
writeFileSync(
  join(DIST, "engine", "shims", "vfs-modules.js"),
  `export const BUNDLED_MODULES = ${JSON.stringify(bundledModules)};\n`,
  "utf8",
);

// 2. Transpile pure-TS compiler modules into browser-ready ESM using Node 22 `stripTypeScriptTypes`!
const ENGINE_FILES = [
  "ast.ts",
  "lexer.ts",
  "parser.ts",
  "simd.ts",
  "simd-wasm.ts",
  "compose.ts",
  "comptime.ts",
  "protocols.ts",
  "light-oop.ts",
  "generics.ts",
  "gpu-offload.ts",
  "gpu.ts",
  "webgpu-rt.ts",
  "c-abi.ts",
  "checker.ts",
  "typecheck.ts",
  "policy.ts",
  "codec.ts",
  "docopt.ts",
  "target.ts",
  "wat.ts",
  "wasm-lm.ts",
  "wasm-emit.ts",
  "s2-stdlib.ts",
  "stdlib.ts",
  "stream.ts",
  "otel.ts",
  "flow.ts",
  "docgen.ts",
  "std-linker.ts",
  "modules.ts",
  "host.ts",
  "verify.ts",
  "diagram.ts",
  "fmt.ts",
  "formal-emit.ts",
  "test-runner.ts",
  "trace.ts",
];

function rewriteImportsForBrowser(js: string, prependInit: boolean): string {
  const mapped = js
    .replace(/from\s+["']node:crypto["']/g, `from "./shims/node-crypto.js?v=${BUILD_VER}"`)
    .replace(/from\s+["']node:fs["']/g, `from "./shims/node-fs.js?v=${BUILD_VER}"`)
    .replace(/from\s+["']node:path["']/g, `from "./shims/node-path.js?v=${BUILD_VER}"`)
    .replace(/from\s+["']node:(?:child_process|net|zlib|module|worker_threads|perf_hooks|os)["']/g, `from "./shims/node-misc.js?v=${BUILD_VER}"`)
    .replace(/(from\s+["']\.\/[^"']+)\.ts(["'])/g, `$1.js?v=${BUILD_VER}$2`)
    // Strip unused `import ... from "./wasm-rt.ts"` in browser host.ts (wasm_safe runs standalone in browser!)
    .replace(/import\s+\{[^}]*\}\s+from\s+["']\.\/wasm-rt\.js(?:\?v=[^"']*)?["'];?/g, "const readWasmRtMeta = () => null; const createWasmRtMachine = () => { throw new Error('wasm-rt requires Node'); };")
    .replace(/from\s+["']\.\/shell-worker\.js(?:\?v=[^"']*)?["']/g, `from "./shims/node-misc.js?v=${BUILD_VER}"`)
    .replace(/from\s+["']\.\/wasm-pool\.js(?:\?v=[^"']*)?["']/g, `from "./shims/node-misc.js?v=${BUILD_VER}"`);
  return (prependInit ? `import "./shims/browser-init.js?v=${BUILD_VER}";\n` : "") + mapped;
}

for (const file of ENGINE_FILES) {
  const rawTs = readFileSync(join(SRC, file), "utf8");
  const stripped = stripTypeScriptTypes(rawTs, { mode: "transform" });
  const browserJs = rewriteImportsForBrowser(stripped, file === "wasm-emit.ts" || file === "host.ts");
  writeFileSync(join(DIST, "engine", file.replace(/\.ts$/, ".js")), browserJs, "utf8");
}

// Transpile `website/browser-entry.ts`
const entryTs = readFileSync(join(HERE, "browser-entry.ts"), "utf8");
const entryJs = stripTypeScriptTypes(entryTs, { mode: "transform" })
  .replace(/(from\s+["']\.\/[^"']+\.js)(["'])/g, `$1?v=${BUILD_VER}$2`)
  .replace(/(import\s+["']\.\/[^"']+\.js)(["'])/g, `$1?v=${BUILD_VER}$2`);
writeFileSync(join(DIST, "engine", "browser-entry.js"), entryJs, "utf8");

// 3. Export live corpus data from `corpus/benchmarks.sqlite` (read-only so git stays clean!)
const db = new DatabaseSync(join(ROOT, "corpus", "benchmarks.sqlite"), { readOnly: true });
const corpusLibs = db.prepare(`
  SELECT l.rowid AS id, l.slug, l.name, l.category, l.upstream_repo, l.upstream_url, l.license,
         l.og_lang, l.og_sloc, l.st_sloc, l.og_cc, l.st_cc, l.wasm_bytes, l.native_bytes,
         l.bugs_fixed, l.notes, l.st_path, l.og_path,
         b.workload, b.og_us, b.wasm_safe_us, b.wasm_fast_us, b.llvm_us
  FROM libraries l
  JOIN benchmarks b ON b.id = (SELECT MAX(id) FROM benchmarks WHERE slug = l.slug)
  ORDER BY l.rowid ASC
`).all() as Array<Record<string, any>>;
db.close();

// 3b. Generate per-library lazy-loaded side-by-side source bundles (`website/dist/corpus-src/<slug>.json`)
const CORPUS_DIR = join(ROOT, "corpus");
const CORPUS_SRC_DIST = join(DIST, "corpus-src");
mkdirSync(CORPUS_SRC_DIST, { recursive: true });

// Preload run-batch*.ts + seed-existing-ports.ts once for reference helpers & exact parity-runner provenance
const runnerFiles = [
  ...(existsSync(join(CORPUS_DIR, "seed-existing-ports.ts")) ? ["seed-existing-ports.ts"] : []),
  ...readdirSync(CORPUS_DIR).filter((f) => f.startsWith("run-batch") && f.endsWith(".ts")).sort(),
];
const batchSrcs = runnerFiles.map((file) => ({ file, text: readFileSync(join(CORPUS_DIR, file), "utf8") }));

function findParityRunner(slug: string): { file: string; line: number; githubUrl: string } | null {
  for (const b of batchSrcs) {
    let idx = b.text.indexOf(`"${slug}"`);
    if (idx === -1) idx = b.text.indexOf(`'${slug}'`);
    if (idx !== -1) {
      const line = b.text.slice(0, idx).split("\n").length;
      const rel = `corpus/${b.file}`;
      return { file: rel, line, githubUrl: `${REPO_BLOB}/${rel}#L${line}` };
    }
  }
  return null;
}

function extractTopLevelDecls(src: string): Array<{ name: string; code: string }> {
  const decls: Array<{ name: string; code: string }> = [];
  const re = /^(?:export\s+)?(?:class|function)\s+([A-Za-z0-9_]+)/gm;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src))) {
    const start = m.index;
    let i = src.indexOf("{", start);
    if (i === -1) continue;
    let depth = 0;
    let inStr: string | null = null;
    for (; i < src.length; i++) {
      const c = src[i];
      if (inStr) {
        if (c === "\\") { i++; continue; }
        if (c === inStr) inStr = null;
        continue;
      }
      if (c === '"' || c === "'" || c === "`") { inStr = c; continue; }
      if (c === "/" && src[i + 1] === "/") { while (i < src.length && src[i] !== "\n") i++; continue; }
      if (c === "{") depth++;
      else if (c === "}") { depth--; if (depth === 0) { i++; break; } }
    }
    decls.push({ name: m[1], code: src.slice(start, i) });
  }
  return decls;
}

const batchDeclCache = new Map<string, Array<{ name: string; code: string }>>();
function getBatchDecls(file: string, text: string) {
  let d = batchDeclCache.get(file);
  if (!d) {
    d = extractTopLevelDecls(text);
    batchDeclCache.set(file, d);
  }
  return d;
}

function collectOgFilesFromDir(dir: string, prefix = ""): Array<{ name: string; lang: string; code: string; html: string }> {
  const out: Array<{ name: string; lang: string; code: string; html: string }> = [];
  for (const ent of readdirSync(dir).sort()) {
    const full = join(dir, ent);
    const st = statSync(full);
    if (st.isDirectory()) {
      out.push(...collectOgFilesFromDir(full, prefix ? `${prefix}/${ent}` : ent));
    } else if (/\.(js|mjs|cjs|ts|go|py|c|h|rs)$/i.test(ent)) {
      const code = readFileSync(full, "utf8");
      const ext = ent.split(".").pop()?.toLowerCase() || "js";
      out.push({
        name: prefix ? `${prefix}/${ent}` : ent,
        lang: ext,
        code,
        html: highlightCode(code, ext),
      });
    }
  }
  return out;
}

let corpusSideBySideCount = 0;
for (const lib of corpusLibs) {
  // Resolve Verin port source (.verin)
  const stRel = lib.st_path && existsSync(join(ROOT, lib.st_path))
    ? lib.st_path
    : (existsSync(join(CORPUS_DIR, "ports", `${lib.slug}.verin`))
      ? `corpus/ports/${lib.slug}.verin`
      : `ports/${lib.slug}.verin`);
  const stAbs = join(ROOT, stRel);
  const stCode = existsSync(stAbs) ? readFileSync(stAbs, "utf8") : "";
  const stHtml = highlightVerin(stCode);

  // Resolve Original / Reference source
  let ogKind: "upstream" | "reference" = "upstream";
  let ogFiles: Array<{ name: string; lang: string; code: string; html: string }> = [];
  const ogDir = join(CORPUS_DIR, "og-sources", lib.slug);
  if (existsSync(ogDir) && statSync(ogDir).isDirectory()) {
    ogFiles = collectOgFilesFromDir(ogDir);
  }
  if (ogFiles.length === 0 && lib.og_path && existsSync(join(ROOT, lib.og_path)) && statSync(join(ROOT, lib.og_path)).isFile()) {
    const code = readFileSync(join(ROOT, lib.og_path), "utf8");
    const name = lib.og_path.split("/").pop() || "index.js";
    const ext = name.split(".").pop()?.toLowerCase() || "js";
    ogFiles = [{ name, lang: ext, code, html: highlightCode(code, ext) }];
  }
  if (ogFiles.length === 0) {
    ogKind = "reference";
    for (const b of batchSrcs) {
      const idx = b.text.indexOf(`"${lib.slug}"`);
      if (idx === -1) continue;
      const win = b.text.slice(Math.max(0, idx - 2200), Math.min(b.text.length, idx + 2200));
      const refNames = new Set([...win.matchAll(/\b([Rr]ef[A-Z][A-Za-z0-9_]*|[Oo]g[A-Z][A-Za-z0-9_]*)\b/g)].map((m) => m[1]));
      const decls = getBatchDecls(b.file, b.text).filter((d) => refNames.has(d.name));
      if (decls.length > 0) {
        const code = decls.map((d) => d.code).join("\n\n");
        ogFiles = [{ name: `${b.file} (${decls.map((d) => d.name).join(", ")})`, lang: "ts", code, html: highlightCode(code, "ts") }];
        break;
      }
      // Fallback: inline snippet right before `loadWasm("<slug>"` inside the section block
      const loadIdx = b.text.indexOf(`loadWasm("${lib.slug}"`);
      if (loadIdx !== -1) {
        const secStart = b.text.lastIndexOf("// ===", loadIdx);
        if (secStart !== -1 && loadIdx - secStart < 2500) {
          const code = b.text.slice(secStart, loadIdx).trim();
          ogFiles = [{ name: `${b.file} (inline benchmark reference)`, lang: "ts", code, html: highlightCode(code, "ts") }];
          break;
        }
      }
    }
  }

  if (ogFiles.length > 0 && stCode) corpusSideBySideCount++;
  const parityRunner = findParityRunner(lib.slug);
  lib.og_kind = ogKind;
  lib.st_rel = stRel;
  lib.parity_runner = parityRunner;

  writeFileSync(
    join(CORPUS_SRC_DIST, `${lib.slug}.json`),
    JSON.stringify({
      slug: lib.slug,
      name: lib.name,
      category: lib.category,
      license: lib.license,
      upstream_repo: lib.upstream_repo,
      upstream_url: lib.upstream_url,
      og_lang: lib.og_lang || "JavaScript",
      og_kind: ogKind,
      og_sloc: lib.og_sloc,
      st_sloc: lib.st_sloc,
      og_cc: lib.og_cc,
      st_cc: lib.st_cc,
      wasm_bytes: lib.wasm_bytes,
      native_bytes: lib.native_bytes,
      og_us: lib.og_us,
      wasm_safe_us: lib.wasm_safe_us,
      wasm_fast_us: lib.wasm_fast_us,
      llvm_us: lib.llvm_us,
      workload: lib.workload,
      bugs_fixed: lib.bugs_fixed,
      notes: lib.notes,
      parity_runner: parityRunner,
      verin: {
        path: stRel,
        githubUrl: `${REPO_BLOB}/${stRel}`,
        code: stCode,
        html: stHtml,
      },
      og: {
        kind: ogKind,
        files: ogFiles,
      },
    }),
    "utf8",
  );
}

const totalOgSloc = corpusLibs.reduce((a, r) => a + r.og_sloc, 0);
const totalStSloc = corpusLibs.reduce((a, r) => a + r.st_sloc, 0);
const totalOgCc = corpusLibs.reduce((a, r) => a + r.og_cc, 0);
const totalStCc = corpusLibs.reduce((a, r) => a + r.st_cc, 0);
const slocPct = (((totalStSloc - totalOgSloc) / totalOgSloc) * 100).toFixed(1);
const ccPct = (((totalStCc - totalOgCc) / totalOgCc) * 100).toFixed(1);
const beatV8 = corpusLibs.filter((r) => r.llvm_us > 0 && r.og_us / r.llvm_us >= 1.0).length;
const ratios = corpusLibs.filter((r) => r.llvm_us > 0).map((r) => r.og_us / r.llvm_us).sort((a, b) => a - b);
const medRatio = ratios[Math.floor(ratios.length / 2)].toFixed(2);
const maxLlvmRatio = ratios[ratios.length - 1].toFixed(2);
const beatOgWasm = corpusLibs.filter((r) => r.wasm_fast_us > 0 && r.og_us / r.wasm_fast_us >= 1.0).length;
const wasmRatios = corpusLibs.filter((r) => r.wasm_fast_us > 0).map((r) => r.og_us / r.wasm_fast_us).sort((a, b) => a - b);
const medWasmRatio = wasmRatios[Math.floor(wasmRatios.length / 2)].toFixed(2);
const maxWasmRatio = wasmRatios[wasmRatios.length - 1].toFixed(2);
const avgWasmKb = (corpusLibs.reduce((a, r) => a + r.wasm_bytes, 0) / corpusLibs.length / 1024).toFixed(1);
const avgNativeKb = (corpusLibs.reduce((a, r) => a + (r.native_bytes || 0), 0) / corpusLibs.length / 1024).toFixed(1);
const langCounts: Record<string, number> = {};
for (const r of corpusLibs) langCounts[r.og_lang] = (langCounts[r.og_lang] || 0) + 1;

const corpusSummary = {
  count: corpusLibs.length,
  totalOgSloc,
  totalStSloc,
  slocPct,
  ccPct,
  beatV8,
  medRatio,
  maxLlvmRatio,
  beatOgWasm,
  medWasmRatio,
  maxWasmRatio,
  avgWasmKb,
  avgNativeKb,
  langCounts,
};
writeFileSync(join(DIST, "corpus-data.json"), JSON.stringify({ summary: corpusSummary, libraries: corpusLibs }), "utf8");

// Helper to render live measured rows for the homepage Before/After Protocol tab directly from benchmarks.sqlite
const bySlug = new Map(corpusLibs.map((l) => [l.slug, l]));
const protocolShowcaseSlugs = ["redis-parser", "ws-frame", "nats-protocol", "dotenv", "quick-lru"];
const protocolBeforeLines = protocolShowcaseSlugs.map((slug) => {
  const l = bySlug.get(slug)!;
  const label = `${l.upstream_repo} (${l.og_lang})`.padEnd(36);
  return `${label}: ${String(l.og_sloc).padStart(3)} SLOC &middot; ${String(l.og_cc).padStart(3)} CC &middot; ${l.og_us.toFixed(2)} &micro;s`;
}).join("\n");
const protocolAfterLines = protocolShowcaseSlugs.map((slug) => {
  const l = bySlug.get(slug)!;
  const name = `${l.slug}.verin`.padEnd(20);
  const delta = Math.round(((l.st_sloc - l.og_sloc) / l.og_sloc) * 100);
  const wasmKb = (l.wasm_bytes / 1024).toFixed(1).padStart(4);
  const wasmX = (l.og_us / l.wasm_fast_us).toFixed(2);
  const llvmX = (l.og_us / l.llvm_us).toFixed(2);
  return `${name}: ${String(l.st_sloc).padStart(3)} SLOC (${delta}%) &middot; ${wasmKb} KB .wasm &middot; WASM ${wasmX}&times; &middot; LLVM ${llvmX}&times;`;
}).join("\n");

// Pre-render the 10-library featured corpus table statically into index.html for SEO & JS-off crawlers!
const FEATURED_LANDING_SLUGS = [
  "p-limit", "redis-parser", "ws-frame", "dotenv", "quick-lru",
  "gobreaker", "nats-protocol", "jwt-lite", "glob-match", "base64url-codec",
];
const landingCorpusRowsHtml = FEATURED_LANDING_SLUGS
  .map((s) => bySlug.get(s))
  .filter(Boolean)
  .map((l: any) => {
    const slocPct = Math.round(((l.st_sloc - l.og_sloc) / l.og_sloc) * 100);
    const wasmRatio = l.wasm_fast_us > 0 ? (l.og_us / l.wasm_fast_us) : 0;
    const speedup = l.llvm_us > 0 ? (l.og_us / l.llvm_us) : 0;
    return `<tr>
              <td><a href="/corpus#${encodeURIComponent(l.slug)}"><strong>${escHtml(l.slug)}</strong></a><br><span style="color:var(--ink-soft);font-size:0.78rem">${escHtml(l.upstream_repo)} (${escHtml(l.og_lang)} &middot; ${escHtml(l.license)})</span></td>
              <td><span class="pill">${escHtml(l.category)}</span></td>
              <td class="num">${l.og_sloc} &rarr; <strong>${l.st_sloc}</strong> <span class="delta-good">(${slocPct}%)</span></td>
              <td class="num">${(l.wasm_bytes / 1024).toFixed(1)} KB</td>
              <td class="num ${wasmRatio >= 1 ? "delta-fast" : ""}">${wasmRatio.toFixed(2)}&times;</td>
              <td class="num ${speedup >= 1 ? "delta-fast" : ""}">${speedup.toFixed(2)}&times;</td>
            </tr>`;
  })
  .join("\n");

// Compile & verify the exact hero deploy-gate.verin snippet at build time so HUD stats are 100% real!
const HERO_SNIPPET = `// Explicit capabilities & monotonic budget (baked into the .wasm manifest)
use fs, sh                                             // Only fs + shell allowed
policy ci = budget(fuel: 50000, time: 30s), caps(fs: "ro") // Read-only + fuel cap

var approved = false                                   // Durable state (saved in JSON)
view canShip: bool = approved                          // Read-only query for callers

// Formal rules checked by verifyWasm before deployment:
invariant !(inState(deploying) && !canShip)            // Never deploy unapproved
eventually inState(live) || inState(aborted) || inState(timedOut) // Must finish

// First state is the entry point; pauses cleanly as JSON while waiting
state review {
  on approve { approved = true } -> deploying          // Handle event & transition
  on reject                      -> aborted
  after 24h                      -> timedOut           // Durable virtual timer
}

state deploying {
  on health_ok   -> live                               // Release verified
  on health_fail -> aborted                            // Trigger fallback path
}

final state live                                       // Terminal states end the run
final state aborted
final state timedOut`;
const heroCompiled = compile(HERO_SNIPPET, { mode: "safe" });
const heroProof = verifyWasm(heroCompiled.wasm);
if (!heroProof.ok) {
  throw new Error(`Hero snippet failed verifyWasm: ${JSON.stringify(heroProof)}`);
}
const heroWasmKb = (heroCompiled.wasm.byteLength / 1024).toFixed(1);
const heroProofLabel = heroProof.exhaustive
  ? `PASS (${heroProof.statesExplored} states, exhaustive)`
  : `PASS (${heroProof.statesExplored} states, bounded)`;

// 4. Convert all `docs/*.md` into searchable `docs-data.json`
function escHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
}

function inlineMd(s: string): string {
  return escHtml(s)
    .replace(/`([^`]+)`/g, "<code>$1</code>")
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/\*([^*]+)\*/g, "<em>$1</em>")
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>')
    .replace(/\[([^\]]+)\]\((\/[^)]+)\)/g, '<a href="$2">$1</a>')
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, "<strong>$1</strong>");
}

function mdToHtml(md: string): string {
  const lines = md.split(/\r?\n/);
  const out: string[] = [];
  let inCode = false;
  let codeLang = "";
  let codeBuf: string[] = [];
  let inList = false;
  let inTable = false;
  let tableHeaderDone = false;

  const closeList = () => { if (inList) { out.push("</ul>"); inList = false; } };
  const closeTable = () => { if (inTable) { out.push("</tbody></table></div>"); inTable = false; tableHeaderDone = false; } };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith("```")) {
      closeList(); closeTable();
      if (!inCode) {
        inCode = true;
        codeLang = line.slice(3).trim();
        codeBuf = [];
      } else {
        inCode = false;
        const rawCode = codeBuf.join("\n");
        if (codeLang.toLowerCase() === "mermaid") {
          out.push(`<div class="mermaid-wrap"><div class="mermaid" data-mermaid="${escHtml(rawCode)}">${escHtml(rawCode)}</div></div>`);
        } else {
          out.push(`<pre><code class="lang-${escHtml(codeLang || "text")}">${highlightCode(rawCode, codeLang)}</code></pre>`);
        }
      }
      continue;
    }
    if (inCode) { codeBuf.push(line); continue; }

    if (/^\s*\|/.test(line) && line.includes("|")) {
      closeList();
      const cells = line.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim());
      if (cells.every((c) => /^:?-+:?$/.test(c))) continue;
      if (!inTable) {
        inTable = true;
        tableHeaderDone = false;
        out.push('<div class="table-wrap"><table><thead><tr>' + cells.map((c) => `<th>${inlineMd(c)}</th>`).join("") + "</tr></thead><tbody>");
        tableHeaderDone = true;
      } else {
        out.push("<tr>" + cells.map((c) => `<td>${inlineMd(c)}</td>`).join("") + "</tr>");
      }
      continue;
    } else {
      closeTable();
    }

    if (/^#{1,4}\s+/.test(line)) {
      closeList();
      const lvl = line.match(/^(#+)/)![1].length;
      const text = line.replace(/^#+\s+/, "");
      const id = text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
      out.push(`<h${lvl} id="${id}">${inlineMd(text)}</h${lvl}>`);
      continue;
    }
    if (/^\s*[-*]\s+/.test(line)) {
      if (!inList) { out.push("<ul>"); inList = true; }
      out.push(`<li>${inlineMd(line.replace(/^\s*[-*]\s+/, ""))}</li>`);
      continue;
    }
    if (/^\s*>\s?/.test(line)) {
      closeList();
      out.push(`<blockquote>${inlineMd(line.replace(/^\s*>\s?/, ""))}</blockquote>`);
      continue;
    }
    if (/^---+$/.test(line.trim())) {
      closeList();
      out.push("<hr>");
      continue;
    }
    if (line.trim() === "") {
      closeList();
      continue;
    }
    closeList();
    out.push(`<p>${inlineMd(line)}</p>`);
  }
  closeList();
  closeTable();
  return out.join("\n");
}

const DOC_MANIFEST = [
  { id: "intro", file: "verin-intro.md", title: "Introduction & Quickstart", group: "Start Here" },
  { id: "faq", file: "faq.md", title: "Frequently Asked Questions", group: "Start Here" },
  { id: "agent-primer", file: "AGENT_PRIMER.md", title: "AI Agent Primer", group: "Start Here" },
  { id: "language-spec", file: "language-spec.md", title: "Language Specification", group: "Language & Semantics" },
  { id: "stdlib-interop", file: "stdlib-and-interop.md", title: "Stdlib, Bindgen & Interop", group: "Language & Semantics" },
  { id: "protocols", file: "protocols.md", title: "Sans-I/O Protocols & Wire Codecs", group: "Language & Semantics" },
  { id: "security", file: "security.md", title: "Capabilities, Policies & Sandboxing", group: "Safety & Architecture" },
  { id: "architecture", file: "architecture.md", title: "Compiler & Runtime Architecture", group: "Safety & Architecture" },
  { id: "platform", file: "platform.md", title: "Durability, Snapshots & Platform", group: "Safety & Architecture" },
  { id: "v05-perf", file: "v0.5-high-perf-spec.md", title: "v0.5 High-Performance Primitives", group: "Performance & Targets" },
  { id: "v06-targets", file: "v0.6-targets-and-inline-wasm.md", title: "v0.6 Targets & Inline WASM SIMD", group: "Performance & Targets" },
  { id: "v07-features", file: "v0.7-services-ffi-and-roc.md", title: "v0.7 Services, FFI, Quantifiers & Roc/Elixir", group: "Performance & Targets" },
  { id: "v09-features", file: "v0.9-oop-generics-concurrency-gpu.md", title: "v0.9.0 Light-OOP, Generics, Concurrency & GPU", group: "Performance & Targets" },
  { id: "whitepaper", file: "whitepaper.md", title: "Technical Whitepaper", group: "Deep Dive" },
];

const docsData = DOC_MANIFEST.filter((d) => existsSync(join(DOCS, d.file))).map((d) => {
  const md = readFileSync(join(DOCS, d.file), "utf8");
  return {
    ...d,
    html: mdToHtml(md),
    plainText: md.replace(/```[\s\S]*?```/g, " ").replace(/[#*_`>|]/g, " ").slice(0, 12000),
  };
});
writeFileSync(join(DIST, "docs-data.json"), JSON.stringify({ docs: docsData }), "utf8");

// 5. Shared chrome (navbar & footer)
function renderNav(active: "home" | "tutorial" | "playground" | "docs" | "faq" | "corpus" | "evals" | "stats"): string {
  return `<header class="nav">
  <div class="container nav-inner">
    <a class="brand" href="/">
      <span class="brand-mark">vn</span>
      <span>Verin</span>
    </a>
    <nav class="nav-links" aria-label="Primary">
      <a href="/" class="${active === "home" ? "active" : ""}">Why Verin</a>
      <a href="/tutorial" class="${active === "tutorial" ? "active" : ""}">Tutorial</a>
      <a href="/playground" class="${active === "playground" ? "active" : ""}">Playground</a>
      <a href="/docs" id="nav-docs" class="${active === "docs" ? "active" : ""}">Docs</a>
      <a href="/faq" id="nav-faq" class="${active === "faq" ? "active" : ""}">FAQ</a>
      <a href="/corpus" class="${active === "corpus" ? "active" : ""}">Corpus</a>
      <a href="/evals" class="${active === "evals" ? "active" : ""}">Agent Evals</a>
      <a href="/stats" class="${active === "stats" ? "active" : ""}">Live Stats</a>
    </nav>
    <div class="nav-actions">
      <a class="btn btn-sm btn-ghost" href="https://github.com/visionik/verin" target="_blank" rel="noopener">GitHub</a>
      <a class="btn btn-sm btn-primary" href="/tutorial">Start Tutorial</a>
      <button id="theme-toggle" class="theme-toggle" type="button" title="Toggle theme">☾</button>
    </div>
  </div>
</header>`;
}

function renderFooter(): string {
  return `<footer class="footer">
  <div class="container footer-inner">
    <div>
      <strong>verin-lang.org</strong> &middot; MIT License &middot; Served by a standalone Full-LTO LLVM Native Verin HTTP/2 + HTTP/1.1 server (<a href="https://github.com/visionik/verin/blob/main/website/native-server.verin" target="_blank" rel="noopener"><code>native-server.verin</code></a>, WASM ref <a href="${SERVER_ST_URL}" target="_blank" rel="noopener"><code>website/server.verin</code></a> + <a href="${HTTP2_ST_URL}" target="_blank" rel="noopener"><code>http2.verin</code></a>) behind Cloudflare.
    </div>
    <div class="footer-links">
      <a href="/tutorial">Interactive Tutorial</a>
      <a href="/playground">Playground</a>
      <a href="/docs">Documentation</a>
      <a href="/faq">FAQ</a>
      <a href="/corpus">Corpus Benchmarks</a>
      <a href="/evals">Agent Evals</a>
      <a href="/stats">Live Server Stats</a>
      <a href="/llms.txt">llms.txt</a>
      <a href="${SERVER_ST_URL}" target="_blank" rel="noopener">Server Source</a>
      <a href="https://github.com/visionik/verin" target="_blank" rel="noopener">GitHub</a>
    </div>
  </div>
</footer>`;
}

function pageShell(opts: {
  title: string;
  description: string;
  active: "home" | "tutorial" | "playground" | "docs" | "faq" | "corpus" | "evals" | "stats";
  canonicalPath?: string;
  extraHead?: string;
  body: string;
  scripts?: string[];
  noFooter?: boolean;
}): string {
  const canonPath = opts.canonicalPath ?? "/";
  const canonical = `https://verin-lang.org${canonPath}`;
  const mdPath = canonPath === "/" ? "/index.md" : `${canonPath.replace(/\/$/, "")}.md`;
  const ogImg = `https://verin-lang.org/og-card.svg`;
  return `<!doctype html>
<html lang="en" data-theme="light">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escHtml(opts.title)}</title>
  <meta name="description" content="${escHtml(opts.description)}" />
  <link rel="canonical" href="${escHtml(canonical)}" />
  <link rel="alternate" type="text/markdown" href="${escHtml(mdPath)}" title="Markdown representation" />
  <link rel="alternate" type="text/plain" href="/llms.txt" title="LLM site index (llms.txt)" />
  <meta property="og:type" content="website" />
  <meta property="og:site_name" content="Verin" />
  <meta property="og:title" content="${escHtml(opts.title)}" />
  <meta property="og:description" content="${escHtml(opts.description)}" />
  <meta property="og:url" content="${escHtml(canonical)}" />
  <meta property="og:image" content="${ogImg}" />
  <meta name="twitter:card" content="summary_large_image" />
  <meta name="twitter:title" content="${escHtml(opts.title)}" />
  <meta name="twitter:description" content="${escHtml(opts.description)}" />
  <meta name="twitter:image" content="${ogImg}" />
  <link rel="icon" type="image/svg+xml" href="/favicon.svg" />
  <link rel="stylesheet" href="${assetUrl("/assets/styles.css")}" />
${opts.extraHead ? `  ${opts.extraHead}\n` : ""}</head>
<body>
${renderNav(opts.active)}
${opts.body}
${opts.noFooter ? "" : renderFooter()}
<script src="${assetUrl("/assets/site.js")}"></script>
${(opts.scripts ?? []).map((s) => s.replace(/(src="\/assets\/[^"]+\.js)(")/g, `$1?v=${BUILD_VER}$2`)).join("\n")}
</body>
</html>`;
}

// 6. Generate `index.html` (Outcome-First Real-World Landing Page)
const langShortOrder: Array<[string, string]> = [
  ["JavaScript", "JS"],
  ["TypeScript", "TS"],
  ["Go", "Go"],
  ["Python", "Python"],
  ["Rust", "Rust"],
  ["C", "C"],
];
const langBreakdownStr = langShortOrder
  .map(([full, short]) => [corpusSummary.langCounts?.[full] ?? 0, short] as const)
  .filter(([n]) => n > 0)
  .map(([n, short]) => `${n} ${short}`)
  .join(", ");

const pkgVersion = (() => {
  try {
    return JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version ?? "0.9.0";
  } catch {
    return "0.9.0";
  }
})();

const homeJsonLd = JSON.stringify({
  "@context": "https://schema.org",
  "@type": "SoftwareApplication",
  name: "Verin",
  applicationCategory: "DeveloperApplication",
  operatingSystem: "Linux, macOS, Windows, WebAssembly",
  softwareVersion: pkgVersion,
  license: "https://opensource.org/licenses/MIT",
  url: "https://verin-lang.org",
  codeRepository: "https://github.com/visionik/verin",
  downloadUrl: "https://www.npmjs.com/package/verin-lang",
  description:
    "Capability-sandboxed, durable statechart programming language with Light-OOP, bracket-free generics, race-free concurrency, built-in formal model checking, and portable WebAssembly, Full-LTO LLVM Native, and verified GPU shader compilation.",
  offers: {
    "@type": "Offer",
    price: "0",
    priceCurrency: "USD",
  },
});

const indexHtml = pageShell({
  title: "Verin | Software AI Agents Can Write, and Humans Can Actually Trust",
  description: "Durable workflows, strict capability sandboxing, Light-OOP & generics, race-free concurrency, built-in formal verification, and verified GPU kernels compiling to tiny WebAssembly and fast LLVM native binaries.",
  active: "home",
  extraHead: `<script type="application/ld+json">${homeJsonLd}</script>`,
  body: `
<section class="hero">
  <div class="container hero-grid">
    <div>
      <span class="pill pill-ok"><span class="dot"></span>v${escHtml(pkgVersion)} &middot; Built for the AI era &middot; Humans &amp; Agents</span>
      <h1>Software AI agents can write, and humans can actually trust.</h1>
      <p class="hero-sub">
        AI can now generate thousands of lines of code in seconds, but reviewing it, sandboxing it,
        and keeping long-running workflows from breaking in production is a nightmare.
        <strong>Verin</strong> gives teams and agents one small, verifiable language that enforces permissions,
        survives crashes cleanly, and cuts codebase size in half.
      </p>
      <div class="hero-cta">
        <a class="btn btn-primary" href="/tutorial">Interactive Notebook Tutorial &rarr;</a>
        <a class="btn" href="/playground">Launch Playground</a>
        <a class="btn btn-ghost" href="/docs">Docs</a>
        <a class="btn btn-ghost" href="/corpus">See ${corpusSummary.count} Real Ports</a>
      </div>
      <div class="hero-stats">
        <div>
          <div class="stat-val">${corpusSummary.slocPct}%</div>
          <div class="stat-lbl">Less code across ${corpusSummary.count} OSS ports</div>
        </div>
        <div>
          <div class="stat-val">${corpusSummary.avgWasmKb} KB</div>
          <div class="stat-lbl">Avg sandboxed .wasm (WASM ${corpusSummary.medWasmRatio}&times; med vs OG)</div>
        </div>
        <div>
          <div class="stat-val">${corpusSummary.beatV8}/${corpusSummary.count}</div>
          <div class="stat-lbl">Faster than OG in LLVM Native (${corpusSummary.medRatio}&times; med)</div>
        </div>
        <div>
          <div class="stat-val">0</div>
          <div class="stat-lbl">Runtime npm dependencies</div>
        </div>
      </div>
    </div>

    <div class="panel">
      <div class="panel-bar">
        <span class="panel-dots"><span></span><span></span><span></span>&nbsp;deploy-gate.verin</span>
        <span><span class="hud-ok">&#10003; VERIFIED</span> &middot; <a href="/playground#example=verified-deploy" style="color:#7dd3fc">Run live &rarr;</a></span>
      </div>
      <pre class="panel-code">${highlightVerin(HERO_SNIPPET)}</pre>
      <div class="panel-hud">
        <span><span class="hud-ok">PROOF: ${heroProofLabel}</span></span>
        <span><span class="hud-info">.WASM: ${heroWasmKb} KB</span></span>
        <span><span class="hud-warn">SANDBOX: fs:ro</span></span>
        <span>DURABLE: JSON snapshot</span>
      </div>
    </div>
  </div>
</section>

<section class="section">
  <div class="container">
    <div class="section-eyebrow">The Skeptic&rsquo;s Question</div>
    <h2 class="section-title">&ldquo;Why on earth do we need another programming language?&rdquo;</h2>
    <p class="section-lead">
      You don&rsquo;t need another syntax for writing for-loops. You need a way to ship reliable automation when
      AI agents are writing code, touching real systems, waiting hours for humans, and burning through context windows.
      Here is what breaks with general-purpose code, and what Verin enforces by construction.
    </p>
    <div class="pillars">
      <div class="card">
        <div class="card-kicker">01 &middot; Strict Sandboxing</div>
        <h3>Capabilities enforced at the boundary, not by prompts</h3>
        <p>
          Giving an LLM bash or Python means trusting a prompt not to touch production. In Verin, every file declares
          the exact capabilities it requests (<code>use fs</code>) and runs under monotonic <code>policy</code> budgets
          inside a WebAssembly sandbox where nested scopes can only tighten limits, never widen them.
        </p>
        <div class="card-proof">Inspectable <strong>.wasm capability manifest</strong> checked before the first instruction runs.</div>
      </div>

      <div class="card">
        <div class="card-kicker">02 &middot; Real Durability</div>
        <h3>Pause and resume via JSON snapshots, not history replay</h3>
        <p>
          Long-running workflows crash, restart mid-flight, or wait 24 hours for a human click. Instead of replaying
          a call stack from line 1 and hitting nondeterminism errors, Verin persists explicit statechart variables as an
          inspectable JSON snapshot and supports <code>transact</code> + <code>unwind</code> LIFO rollback on failure.
        </p>
        <div class="card-proof">Try clicking <strong>&ldquo;Simulate Crash &amp; Restore&rdquo;</strong> live in the Playground.</div>
      </div>

      <div class="card">
        <div class="card-kicker">03 &middot; Shorter Code to Review</div>
        <h3>Less boilerplate for humans to audit and agents to generate</h3>
        <p>
          Verbose code slows down human review and fills agent context windows. Data pipelines
          (<code>|</code>), pattern matching, bounded loops, and explicit statecharts cut real libraries by over half
          while keeping control flow flat and inspectable.
        </p>
        <div class="card-proof">Measured on <strong>${corpusSummary.count} OSS ports</strong> (${langBreakdownStr}): ${corpusSummary.totalOgSloc.toLocaleString()} &rarr; <strong>${corpusSummary.totalStSloc.toLocaleString()} SLOC (${corpusSummary.slocPct}%)</strong>, complexity <strong>${corpusSummary.ccPct}%</strong>.</div>
      </div>

      <div class="card">
        <div class="card-kicker">04 &middot; Two Targets, Honest Tradeoffs</div>
        <h3>Sandboxed WASM for portability, LLVM Native for hot paths</h3>
        <p>
          One source file compiles with zero C toolchain to a ~${corpusSummary.avgWasmKb} KB sandboxed <code>.wasm</code> module
          (median <strong>${corpusSummary.medWasmRatio}&times;</strong> vs OG in Node due to JS-to-WASM marshaling and fuel metering; faster on ${corpusSummary.beatOgWasm}/${corpusSummary.count}),
          or to a ~${corpusSummary.avgNativeKb} KB Full-LTO LLVM native binary when raw server throughput matters. Unlike bare-metal benchmarks, Verin keeps fuel metering, bounds safety, capability sandboxing, and durability active throughout.
        </p>
        <div class="card-proof">LLVM Native beats OG on <strong>${corpusSummary.beatV8} / ${corpusSummary.count}</strong> libraries across 6 languages (median <strong>${corpusSummary.medRatio}&times;</strong>, up to ${corpusSummary.maxLlvmRatio}&times;). <a href="/corpus">See both in the Corpus &rarr;</a></div>
      </div>

      <div class="card">
        <div class="card-kicker">05 &middot; W3C SCXML &amp; Model Checking</div>
        <h3>Hierarchical statecharts verified on the compiled binary</h3>
        <p>
          Full W3C SCXML compound states, shallow/deep history, eventless <code>always</code>, FIFO <code>raise</code>,
          <code>on err.*</code> wildcards, and packed <code>bitset</code> flags compile statically to WASM and LLVM.
          Verin&rsquo;s built-in BFS checker (<code>verifyWasm</code>) proves <code>invariant</code> and <code>eventually</code> rules,
          and exports to <strong>Lean 4</strong>, <strong>TLA+</strong>, and <strong>Z3</strong>.
        </p>
        <div class="card-proof">Try the <a href="/playground#example=scxml-bitset">SCXML + Bitset Showcase</a> or delete <code>approved = true</code> in <a href="/playground#example=verified-deploy">Deploy Gate</a>.</div>
      </div>

      <div class="card">
        <div class="card-kicker">06 &middot; Auditable by Humans</div>
        <h3>Every file generates its own state diagram and wire spec</h3>
        <p>
          Reviewing AI-written code shouldn&rsquo;t mean reverse-engineering tangled callbacks. Every Verin module
          generates Mermaid state diagrams, RFC-style ASCII packet layouts from declarative binary
          <code>frame</code> and <code>grammar</code> rules, and an embedded binary capability manifest.
        </p>
        <div class="card-proof">See it live on this site&rsquo;s own HTTP/2 server (<a href="${SERVER_ST_URL}" target="_blank" rel="noopener"><code>website/server.verin</code></a> &middot; <a href="/stats">Live Stats</a>).</div>
      </div>

      <div class="card">
        <div class="card-kicker">07 &middot; Light-OOP, ADTs &amp; Generics [T]</div>
        <h3>Clean modules, payload enums, and zero-cost bracket-free generics</h3>
        <p>
          Organize code with clean <code>interface { ... }</code> / <code>impl { ... }</code>
          units and <code>object</code> encapsulation (<code>readonly</code>/<code>private</code>, <code>var self</code>),
          algebraic payload-bearing <code>enum</code>s with exhaustive <code>match</code>, and monomorphized
          <code>[T]</code> generics with optional compile-time const sizes (<code>Matrix[T, rows: int, cols: int]</code>).
        </p>
        <div class="card-proof"><a href="/tutorial#light-oop-generics">Walk through Chapter 5 in Tutorial &rarr;</a> &middot; <a href="/playground#example=light-oop-generics">Playground</a></div>
      </div>

      <div class="card">
        <div class="card-kicker">08 &middot; Race-Free Concurrency &amp; Hardware Placement</div>
        <h3>Verified <code>parallel for</code>, deterministic <code>priority</code>, and <code>place</code></h3>
        <p>
          Write data-parallel loops with compile-time disjointness proofs (<code>parallel for</code> lowering to
          multithreaded native chunking), strict top-to-bottom <code>priority { ... }</code> handlers reflected in TLA+,
          automatic zero-copy <code>emit</code> ownership transfer, and declarative <code>place { A -&gt; cpu(0); B -&gt; pool(4); C -&gt; gpu(0) }</code> flows.
        </p>
        <div class="card-proof"><a href="/tutorial#actors-flows-concurrency">Try Chapter 7 in Tutorial &rarr;</a> &middot; <a href="/playground#example=race-free-concurrency">Playground</a></div>
      </div>

      <div class="card">
        <div class="card-kicker">09 &middot; Verified GPU Kernels, Auto-Offload &amp; SIMD</div>
        <h3>Portable <code>kernel fn</code> (WGSL + NVPTX + AMDGPU), fusion &amp; <code>linalg.*</code></h3>
        <p>
          Write portable GPU kernels (<code>kernel(tile: 16x16) fn</code>, <code>shared</code>, <code>gpu.barrier()</code>)
          checked by 3 compile-time proofs (bounds elimination, disjoint writes, warp-uniform barriers). Under <code>use gpu</code>,
          <code>parallel for</code> loops auto-offload above cost thresholds, promote to Auto-SoA, fuse inside <code>gpu.batch</code>,
          and power single-source <code>packages/std/linalg.verin</code> alongside portable multi-versioned CPU SIMD &amp; Auto-PGO.
        </p>
        <div class="card-proof"><a href="/tutorial#simd-gpu-linalg">Try Chapter 8 in Tutorial &rarr;</a> &middot; <a href="/playground#example=gpu-kernels">Inspect live WGSL/NVPTX &rarr;</a></div>
      </div>
    </div>
  </div>
</section>

<section class="section section-subtle">
  <div class="container">
    <div class="section-eyebrow">Real-World Before &amp; After</div>
    <h2 class="section-title">What teams actually replace with Verin</h2>
    <p class="section-lead">Pick a real scenario to compare typical production code against one verifiable Verin module.</p>

    <div class="tabs" role="tablist">
      <button class="tab-btn active" data-tab="agent">AI Agent Code-Mode Sandbox</button>
      <button class="tab-btn" data-tab="durability">Crash-Proof Rollback (unwind)</button>
      <button class="tab-btn" data-tab="protocol">Protocol / Parser Compression</button>
    </div>

    <div class="compare-pane active" data-pane="agent">
      <div class="compare-grid">
        <div class="panel">
          <div class="panel-bar"><span>Typical Agent Tool Loop (Python / TS + multi-call MCP)</span><span class="hud-warn">Raw files enter LLM context</span></div>
          <pre class="panel-code"><span class="tok-cmt"># 1. Agent calls list_files() -> returns full path listing to context</span>
<span class="tok-cmt"># 2. Agent calls read_file() in a loop -> raw source text fills context</span>
<span class="tok-cmt"># 3. Unsandboxed scripts inherit ambient process permissions &amp; env</span>
<span class="tok-cmt"># 4. No fuel cap at the VM boundary for runaway loops</span>
files = glob.glob("src/**/*.ts", recursive=True)
results = []
for f in files:
    txt = open(f).read() # no read-only or path policy enforced by VM
    lines = txt.count("\\n")
    if lines &gt; 100:
        results.append({"path": f, "lines": lines, "bytes": len(txt)})
results.sort(key=lambda r: -r["lines"])
print(json.dumps(results[:5]))</pre>
        </div>
        <div class="panel">
          <div class="panel-bar"><span>Verin (1 sandboxed .wasm call)</span><span class="hud-ok">JSON summary only &middot; fs:ro enforced</span></div>
          <pre class="panel-code">${highlightVerin(`// Declare needed permissions up front (enforced by host)
use fs                                    // Filesystem capability only

// Monotonic policy: nested code can tighten limits, never widen them
policy audit = budget(fuel: 50000, calls: 200, time: 5s),
               caps(fs: "ro")             // Read-only access

// Filter inside the sandbox; \`|\` pipes output, \`.\` is the current item
return under audit {                      // Run block under strict policy
  fs.glob("src/**/*.ts")                  // List matching paths
    |> map(fs.read(.))                     // Read each file in host
    |> where(.lines > 100)                 // Keep files > 100 lines
    |> select("path", "lines", "bytes")    // Metadata only, no raw text
    |> sort(-.lines)                       // Descending by line count
    |> take(5)                             // Return top 5 as JSON
}`)}</pre>
          <div class="panel-hud">
            <span><span class="hud-ok">Bulk file text stays inside the WASM host</span></span>
            <a href="/playground#example=ai-audit" style="color:#7dd3fc">Run in Playground &rarr;</a>
          </div>
        </div>
      </div>
      <div class="compare-note"><strong>Why it matters:</strong> The host enforces <code>caps(fs: "ro")</code> and <code>fuel: 50000</code> at the WASM boundary, rejecting write calls and trapping runaway computation while returning only the filtered JSON summary.</div>
    </div>

    <div class="compare-pane" data-pane="durability">
      <div class="compare-grid">
        <div class="panel">
          <div class="panel-bar"><span>Typical Async Workflow + Manual Compensation</span><span class="hud-warn">Half-applied state on crash</span></div>
          <pre class="panel-code"><span class="tok-cmt">// Forget one finally/catch branch and inventory stays locked forever</span>
let reserved = false;
try {
  await reserveInventory(orderId);
  reserved = true;
  await chargeCard(orderId);
  await sendReceipt(orderId);
} catch (err) {
  if (reserved) {
    try { await releaseInventory(orderId); } catch {}
  }
  throw err;
}</pre>
        </div>
        <div class="panel">
          <div class="panel-bar"><span>Verin (transact + unwind)</span><span class="hud-ok">Atomic state + LIFO undo</span></div>
          <pre class="panel-code">${highlightVerin(`// Atomic transaction: if any step fails, durable vars restore
// automatically and \`unwind\` hooks run in reverse (LIFO) order.
transact {
  reserved += amount                      // Durable var (auto-rolled back)
  unwind { releaseInventory(orderId) }    // Runs ONLY if transact fails

  charge = try chargeCard(orderId)        // Captures error as { ok, error }
  if !charge.ok { return err(charge.error) } // Aborts & triggers unwind
  charged += amount                       // Commits atomically on success
}`)}</pre>
          <div class="panel-hud">
            <span><span class="hud-ok">Durable vars auto-rollback + unwind runs only on failure</span></span>
            <a href="/playground#example=transact-unwind" style="color:#7dd3fc">Run in Playground &rarr;</a>
          </div>
        </div>
      </div>
      <div class="compare-note"><strong>Why it matters:</strong> <code>unwind</code> executes only when a scope fails or rolls back, keeping cleanup right next to the action it undoes, while <code>transact</code> snapshots and restores durable variables automatically.</div>
    </div>

    <div class="compare-pane" data-pane="protocol">
      <div class="compare-grid">
        <div class="panel">
          <div class="panel-bar"><span>Upstream Open-Source JS/TS Libraries</span><span class="hud-warn">Measured from benchmarks.sqlite</span></div>
          <pre class="panel-code">${protocolBeforeLines}</pre>
        </div>
        <div class="panel">
          <div class="panel-bar"><span>Verin Ports (Both WASM &amp; LLVM Shown)</span><span class="hud-ok">${corpusSummary.slocPct}% SLOC overall &middot; ${corpusSummary.beatV8}/${corpusSummary.count} LLVM &ge;1&times;</span></div>
          <pre class="panel-code">${protocolAfterLines}</pre>
          <div class="panel-hud">
            <span><span class="hud-ok">Exact measured numbers (including ports slower than V8)</span></span>
            <a href="/corpus" style="color:#7dd3fc">Explore all ${corpusSummary.count} ports &rarr;</a>
          </div>
        </div>
      </div>
      <div class="compare-note"><strong>Why it matters:</strong> All numbers above are generated directly from <code>corpus/benchmarks.sqlite</code> across ${corpusSummary.count} permissively licensed libraries (${langBreakdownStr}), showing both sandboxed WASM and LLVM Native side by side against upstream.</div>
    </div>
  </div>
</section>

<section class="section">
  <div class="container">
    <div style="display:flex;justify-content:space-between;align-items:flex-end;flex-wrap:wrap;gap:1rem;margin-bottom:1.5rem">
      <div>
        <div class="section-eyebrow">Empirical Corpus Evidence</div>
        <h2 class="section-title" style="margin-bottom:0.35rem">${corpusSummary.count} Open-Source Libraries Ported &amp; Measured</h2>
        <p style="margin:0;color:var(--ink-muted)">Live data exported directly from <code>corpus/benchmarks.sqlite</code> (both WASM <code>i64</code> and LLVM Native compared against OG).</p>
      </div>
      <a class="btn" href="/corpus">Explore Full ${corpusSummary.count}-Library Table &rarr;</a>
    </div>
    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th>Library</th>
            <th>Category</th>
            <th class="num">SLOC Compression</th>
            <th class="num">.wasm Size</th>
            <th class="num">WASM vs OG</th>
            <th class="num">LLVM vs OG</th>
          </tr>
        </thead>
        <tbody id="landing-corpus-body">
          ${landingCorpusRowsHtml}
        </tbody>
      </table>
    </div>
  </div>
</section>

<section class="section section-subtle" id="quickstart">
  <div class="container">
    <div class="section-eyebrow">Quick Start</div>
    <h2 class="section-title">Zero runtime dependencies. One CLI or native coding-agent plugin.</h2>
    <p class="section-lead">Requires Node 22+ (zero npm runtime packages). Add Clang/LLVM only if you want standalone native binaries.</p>

    <div class="tabs" role="tablist" style="margin-bottom:0.9rem">
      <button class="tab-btn active" data-tab="qs-cli">CLI / Standalone</button>
      <button class="tab-btn" data-tab="qs-claude">Claude Code</button>
      <button class="tab-btn" data-tab="qs-grok">xAI Grok Build</button>
      <button class="tab-btn" data-tab="qs-pi">Pi (pi.dev)</button>
      <button class="tab-btn" data-tab="qs-mcp">MCP / Codex</button>
    </div>

    <div class="compare-pane active" data-pane="qs-cli">
      <div class="install-box">
        <code>npm i -g verin-lang &amp;&amp; verin skill</code>
        <button class="btn btn-sm" type="button" data-copy="npm i -g verin-lang && verin skill">Copy</button>
      </div>
      <p style="margin:0.7rem 0 0;font-size:0.86rem;color:var(--ink-muted)">
        Includes compiler (WASM + Full-LTO LLVM Native + GPU WGSL/NVPTX/AMDGPU), <code>verin verify</code>, <code>verin trace</code>, <code>verin doc --interface</code>, <code>verin check --fix</code>, <code>verin doctor</code>, LSP, and MCP server &middot; <a href="https://www.npmjs.com/package/verin-lang" target="_blank" rel="noopener">npm: verin-lang &#x2197;</a>
      </p>
    </div>

    <div class="compare-pane" data-pane="qs-claude">
      <div class="install-box">
        <code>/plugin install verin --marketplace visionik/verin</code>
        <button class="btn btn-sm" type="button" data-copy="/plugin install verin --marketplace visionik/verin">Copy</button>
      </div>
      <p style="margin:0.7rem 0 0;font-size:0.86rem;color:var(--ink-muted)">
        Or two-step: <code>/plugin marketplace add visionik/verin</code> then <code>/plugin install verin@verin</code>. Bundles read-only <code>verin mcp</code>, <code>.verin</code> LSP diagnostics, lazy skill (~43 tokens always-on), and post-edit <code>verin check</code> hook.
      </p>
    </div>

    <div class="compare-pane" data-pane="qs-grok">
      <div class="install-box">
        <code>grok plugin marketplace add visionik/verin &amp;&amp; grok plugin install verin@verin --trust</code>
        <button class="btn btn-sm" type="button" data-copy="grok plugin marketplace add visionik/verin && grok plugin install verin@verin --trust">Copy</button>
      </div>
      <p style="margin:0.7rem 0 0;font-size:0.86rem;color:var(--ink-muted)">
        Installs the verified Verin plugin bundle (read-only WASM MCP Code-Mode sandbox, <code>.verin</code> LSP, lazy skill, and post-edit check hook) straight from GitHub.
      </p>
    </div>

    <div class="compare-pane" data-pane="qs-pi">
      <div class="install-box">
        <code>pi install npm:verin-lang</code>
        <button class="btn btn-sm" type="button" data-copy="pi install npm:verin-lang">Copy</button>
      </div>
      <p style="margin:0.7rem 0 0;font-size:0.86rem;color:var(--ink-muted)">
        Native in-process WASM tools (<code>verin_run</code>, <code>verin_verify</code>, <code>verin_trace</code>, <code>verin_diff</code>) with zero MCP overhead, lazy skill, <code>/verin-doctor</code>, and <code>/verin-sandbox</code> (or <code>pi --no-builtin-tools</code>).
      </p>
    </div>

    <div class="compare-pane" data-pane="qs-mcp">
      <div class="install-box">
        <code>npx -y verin-lang mcp --stdio --caps fs:ro</code>
        <button class="btn btn-sm" type="button" data-copy="npx -y verin-lang mcp --stdio --caps fs:ro">Copy</button>
      </div>
      <p style="margin:0.7rem 0 0;font-size:0.86rem;color:var(--ink-muted)">
        Works with OpenAI Codex or any MCP client without installing globally. Use <code>--http --port 3100</code> for Streamable HTTP with built-in rate limits.
      </p>
    </div>

    <div style="display:flex;flex-wrap:wrap;gap:0.75rem;margin-top:1.25rem">
      <a class="btn btn-primary" href="/tutorial">Start Interactive Notebook Tutorial &rarr;</a>
      <a class="btn" href="/playground">Open Browser Playground</a>
      <a class="btn" href="/evals">Agent Evals</a>
      <a class="btn" href="/docs/intro">Read Introduction</a>
      <a class="btn" href="/faq">Read FAQ</a>
      <a class="btn" href="/docs/agent-primer">AI Agent Primer (SKILL.md)</a>
    </div>
  </div>
</section>
`,
});
writeFileSync(join(DIST, "index.html"), indexHtml, "utf8");

// 7. Generate `playground.html` — Interactive Playground + Live Telemetry HUD
const playgroundHtml = pageShell({
  title: "Playground | Verin",
  description: "Write, compile to WebAssembly, step events, inspect JSON durability snapshots, and formally verify Verin right in your browser.",
  active: "playground",
  canonicalPath: "/playground",
  noFooter: true,
  scripts: ['<script type="module" src="/assets/playground.js"></script>'],
  body: `
<div class="pg-shell">
  <div class="pg-toolbar">
    <div class="pg-toolbar-group">
      <select id="pg-example" class="pg-select" aria-label="Choose example"></select>
      <button id="pg-run" class="pg-btn pg-btn-run" type="button" title="Compile & Run (Ctrl+Enter)">&#9654; Run</button>
      <button id="pg-verify" class="pg-btn pg-btn-verify" type="button">Verify Proof</button>
      <button id="pg-fmt" class="pg-btn" type="button">Format</button>
    </div>
    <div class="pg-toolbar-group">
      <span class="pill" style="background:#0c1f1a;border-color:#065f46;color:#6ee7b7" title="Zero server round-trips: the actual Verin .verin to .wasm compiler, WebAssembly runtime, and model checker run locally in your browser tab.">
        <span class="dot"></span>Real .verin &rarr; .wasm compiler running in your browser
      </span>
      <button id="pg-share" class="pg-btn" type="button">Share URL</button>
      <button id="pg-dl" class="pg-btn" type="button">Download .wasm</button>
    </div>
  </div>

  <div class="hud-bar" aria-label="Live Telemetry HUD">
    <div class="hud-cell"><span class="hud-label">Compile (Browser)</span><span id="hud-compile" class="hud-value">&mdash;</span></div>
    <div class="hud-cell"><span class="hud-label">.wasm Footprint</span><span id="hud-wasm" class="hud-value">&mdash;</span></div>
    <div class="hud-cell"><span class="hud-label">Fuel Consumed</span><span id="hud-fuel" class="hud-value">0</span></div>
    <div class="hud-cell"><span class="hud-label">Safety Proof</span><span id="hud-proof" class="hud-value">&mdash;</span></div>
    <div class="hud-cell"><span class="hud-label">Capabilities</span><span id="hud-caps" class="hud-value">&mdash;</span></div>
    <div class="hud-cell"><span class="hud-label">SLOC</span><span id="hud-sloc" class="hud-value">&mdash;</span></div>
    <div class="hud-cell"><span class="hud-label">Active State</span><span id="hud-state" class="hud-value">&mdash;</span></div>
  </div>

  <div class="pg-main">
    <div class="pg-editor-pane">
      <div id="pg-desc" class="pg-example-desc">Loading Verin compiler in your browser&hellip;</div>
      <div class="pg-editor-wrap">
        <pre id="pg-editor-hl" class="pg-editor-hl" aria-hidden="true"></pre>
        <textarea id="pg-editor" class="pg-editor" spellcheck="false" autocomplete="off" autocorrect="off" autocapitalize="off" aria-label="Verin code editor"></textarea>
      </div>
    </div>

    <div class="pg-out-pane">
      <div class="pg-tabs" role="tablist">
        <button class="pg-tab active" data-tab="run">Run &amp; Events</button>
        <button class="pg-tab" data-tab="trace">Trace</button>
        <button class="pg-tab" data-tab="diagram">Statechart</button>
        <button class="pg-tab" data-tab="snapshot">Durability Snapshot</button>
        <button class="pg-tab" data-tab="proof">Proof &amp; Formal</button>
        <button class="pg-tab" data-tab="gpu">GPU / WGSL &amp; Interface</button>
        <button class="pg-tab" data-tab="tests">Inline Tests</button>
      </div>

      <div class="pg-tab-panel active" data-panel="run">
        <div id="out-error" class="pg-error" style="display:none;margin-bottom:0.75rem"></div>
        <div class="pg-section-hdr">Console &amp; Output</div>
        <pre id="out-console" class="pg-console">Booting in-browser WASM runtime&hellip;</pre>
        <div class="pg-section-hdr">Interactive Events &amp; Virtual Clock</div>
        <div id="out-events" class="pg-events-grid"></div>
        <div class="pg-section-hdr">Live Compiled Views</div>
        <div id="out-views" class="pg-views-grid"></div>
      </div>

      <div class="pg-tab-panel" data-panel="trace">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:0.5rem;margin-bottom:0.65rem">
          <div class="pg-section-hdr" style="margin:0">Interactive Execution Trace &amp; Variable Diffs (100% Client-Side WASM)</div>
          <button id="pg-trace-reset" class="pg-btn" type="button">&#8634; Reset Trace</button>
        </div>
        <div id="out-trace-actions" class="pg-events-grid" style="margin-bottom:0.75rem"></div>
        <pre id="out-trace" class="pg-console" style="max-height:420px"></pre>
      </div>

      <div class="pg-tab-panel" data-panel="diagram">
        <div class="pg-section-hdr">Live Statechart (Active State Highlighted)</div>
        <div id="out-diagram" class="pg-diagram-box"></div>
        <div class="pg-section-hdr">Generated Mermaid Diagram (Rendered)</div>
        <div id="out-mermaid-svg" class="pg-diagram-box" style="margin-bottom:0.65rem"></div>
        <details>
          <summary style="cursor:pointer;color:var(--panel-muted);font-family:var(--font-mono);font-size:0.75rem;margin-bottom:0.35rem">Mermaid source</summary>
          <pre id="out-mermaid" class="pg-console"></pre>
        </details>
      </div>

      <div class="pg-tab-panel" data-panel="snapshot">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:0.5rem;margin-bottom:0.65rem">
          <div class="pg-section-hdr" style="margin:0">Inspectable JSON Durability Snapshot</div>
          <button id="pg-crash-restore" class="pg-btn" type="button" style="border-color:#059669;color:#34d399">&#9889; Simulate Crash &amp; Restore</button>
        </div>
        <pre id="out-snapshot" class="pg-console" style="max-height:430px"></pre>
      </div>

      <div class="pg-tab-panel" data-panel="proof">
        <div class="pg-section-hdr">Exhaustive BFS Model Checker (verifyWasm)</div>
        <pre id="out-proof" class="pg-console"></pre>
        <div class="pg-section-hdr">1:1 Lean 4 Export</div>
        <pre id="out-lean" class="pg-console" style="max-height:180px"></pre>
        <div class="pg-section-hdr">1:1 TLA+ Export</div>
        <pre id="out-tla" class="pg-console" style="max-height:180px"></pre>
        <div class="pg-section-hdr">1:1 Z3 SMT-LIB2 Export</div>
        <pre id="out-smt" class="pg-console" style="max-height:180px"></pre>
      </div>

      <div class="pg-tab-panel" data-panel="gpu">
        <div class="pg-section-hdr">Verified GPU Shaders (WebGPU WGSL / LLVM NVPTX / AMDGPU)</div>
        <pre id="out-gpu" class="pg-console" style="max-height:300px"></pre>
        <div class="pg-section-hdr">Unit &amp; Type Interface Summary (verin doc --interface)</div>
        <pre id="out-iface" class="pg-console" style="max-height:220px"></pre>
      </div>

      <div class="pg-tab-panel" data-panel="tests">
        <div class="pg-section-hdr">Embedded Inline Tests</div>
        <pre id="out-tests" class="pg-console" style="max-height:440px"></pre>
      </div>
    </div>
  </div>
</div>
`,
});
writeFileSync(join(DIST, "playground.html"), playgroundHtml, "utf8");

// 7b. Generate `tutorial.html` — Interactive Jupyter-Style Verin Notebook Tutorial
const tutorialHtml = pageShell({
  title: "Interactive Tutorial | Verin",
  description: "Learn Verin step by step in an interactive Jupyter-style WebAssembly notebook: from Hello World & Code Mode to stdlib, CLI, protocols, Light-OOP, statecharts, multi-machine flows, SIMD, and verified GPU kernels.",
  active: "tutorial",
  canonicalPath: "/tutorial",
  scripts: ['<script type="module" src="/assets/tutorial.js"></script>'],
  body: `
<div class="container nb-layout">
  <aside class="nb-sidebar" aria-label="Tutorial Chapters">
    <div class="nb-sidebar-hdr">
      <strong>Verin Notebook</strong>
      <span id="nb-progress-text" class="nb-progress-text">0 / 26 cells run</span>
    </div>
    <div class="nb-progress-bar"><div id="nb-progress-fill" class="nb-progress-fill"></div></div>
    <div id="nb-toc" class="nb-toc"></div>
    <div style="margin-top:0.9rem;padding-top:0.75rem;border-top:1px solid var(--border);font-size:0.76rem;color:var(--ink-soft);line-height:1.45">
      <strong>Shortcuts:</strong> <code>Ctrl+Enter</code> runs a cell; <code>Shift+Enter</code> runs &amp; advances. 100% client-side <code>.verin &rarr; .wasm</code>.
    </div>
  </aside>
  <main id="nb-chapter-host" class="nb-main" aria-live="polite">
    <div class="nb-ch-header">
      <h1>Loading Interactive Verin Notebook&hellip;</h1>
      <p class="nb-ch-summary">Booting client-side WebAssembly compiler.</p>
    </div>
  </main>
</div>
`,
});
writeFileSync(join(DIST, "tutorial.html"), tutorialHtml, "utf8");

// 8. Generate `docs.html`, `faq.html`, and individual SEO-friendly `docs/<id>.html` pages!
function renderDocsPage(doc: typeof docsData[number], canonicalPath: string, navActive: "docs" | "faq" = "docs"): string {
  const groups = new Map<string, typeof docsData>();
  for (const d of docsData) {
    if (!groups.has(d.group)) groups.set(d.group, []);
    groups.get(d.group)!.push(d);
  }
  let navHtml = "";
  for (const [grp, items] of groups.entries()) {
    navHtml += `<div class="docs-group-title">${escHtml(grp)}</div>`;
    for (const d of items) {
      const cls = d.id === doc.id ? "docs-nav-btn active" : "docs-nav-btn";
      const href = d.id === "faq" ? "/faq" : `/docs/${escHtml(d.id)}`;
      navHtml += `<a class="${cls}" href="${href}" data-doc="${escHtml(d.id)}" style="display:block;text-decoration:none">${escHtml(d.title)}</a>`;
    }
  }
  const articleHtml = `<div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:0.5rem;margin-bottom:0.75rem">
        <span class="pill">${escHtml(doc.group)}</span>
        <a href="https://github.com/visionik/verin/blob/main/docs/${escHtml(doc.file)}" target="_blank" rel="noopener" style="font-family:var(--font-mono);font-size:0.78rem;color:var(--ink-soft)">docs/${escHtml(doc.file)} ↗</a>
      </div>
      ${doc.html}`;
  const desc = doc.id === "faq"
    ? `Frequently asked questions about Verin: Alan Kay OOP, LLM cold-start, ${corpusSummary.count}-port benchmarks, durability across code upgrades, crash idempotency, formal verification bounds, and business adoption.`
    : `${doc.title} — Verin language documentation, examples, and technical reference.`;
  return pageShell({
    title: `${doc.title} | Verin`,
    description: desc,
    active: navActive,
    canonicalPath,
    scripts: ['<script src="/assets/docs.js"></script>'],
    body: `
<div class="container docs-layout">
  <aside class="docs-sidebar" aria-label="Documentation Navigation">
    <input id="docs-search" class="docs-search" type="search" placeholder="Search docs..." aria-label="Search documentation" />
    <div id="docs-nav">${navHtml}</div>
  </aside>
  <main>
    <article id="docs-content" class="docs-article" data-initial-doc="${escHtml(doc.id)}">
      ${articleHtml}
    </article>
  </main>
</div>
`,
  });
}

mkdirSync(join(DIST, "docs"), { recursive: true });
writeFileSync(join(DIST, "docs.html"), renderDocsPage(docsData[0], "/docs", "docs"), "utf8");
for (const d of docsData) {
  const isFaq = d.id === "faq";
  writeFileSync(
    join(DIST, "docs", `${d.id}.html`),
    renderDocsPage(d, isFaq ? "/faq" : `/docs/${d.id}`, isFaq ? "faq" : "docs"),
    "utf8",
  );
  if (isFaq) {
    writeFileSync(join(DIST, "faq.html"), renderDocsPage(d, "/faq", "faq"), "utf8");
  }
}

const langSummaryStr = Object.entries(corpusSummary.langCounts)
  .sort((a, b) => b[1] - a[1])
  .map(([lang, n]) => `${n} ${lang}`)
  .join(", ");

// 9. Generate `corpus.html` — Interactive Multi-Language Corpus Explorer
const corpusHtml = pageShell({
  title: `${corpusSummary.count}-Library Corpus & Benchmarks | Verin`,
  description: `All ${corpusSummary.count} permissively-licensed open-source libraries (${langSummaryStr}) ported to Verin, with SLOC compression, WASM footprint, and fair OG vs Verin WASM and LLVM Native benchmarks.`,
  active: "corpus",
  canonicalPath: "/corpus",
  scripts: ['<script src="/assets/corpus.js"></script>'],
  body: `
<section class="section" style="padding:2.5rem 0 4rem;border-bottom:none">
  <div class="container">
    <div class="section-eyebrow">Empirical Corpus Evidence</div>
    <h1 class="section-title" style="margin-bottom:0.5rem">${corpusSummary.count} Open-Source Libraries Ported &amp; Benchmarked</h1>
    <p class="section-lead" style="margin-bottom:1.15rem">
      Every library below is permissively licensed (MIT / ISC / BSD / Apache-2.0 / PSF-2.0; ${escHtml(langSummaryStr)}), parity-tested against its native upstream runtime (Node.js V8, Python 3.14, Go 1.24, rustc -O, clang -O3),
      and measured across OG, sandboxed <code>i64</code> WASM, and Full-LTO LLVM Native.
      Total SLOC: <strong>${corpusSummary.totalOgSloc.toLocaleString()} &rarr; ${corpusSummary.totalStSloc.toLocaleString()} (${corpusSummary.slocPct}%)</strong> &middot;
      Avg <code>.wasm</code>: <strong>${corpusSummary.avgWasmKb} KB</strong>.
    </p>
    <p style="margin:0 0 1.5rem;color:var(--ink-muted);font-size:0.93rem">
      <strong>Fair speed comparison (both targets vs OG):</strong>
      <strong>Verin WASM (<code>i64</code>):</strong> faster than OG on <strong>${corpusSummary.beatOgWasm}/${corpusSummary.count}</strong> libraries (median <strong>${corpusSummary.medWasmRatio}&times;</strong>, max <strong>${corpusSummary.maxWasmRatio}&times;</strong>; slower on most micro-calls due to JS-to-WASM marshaling and fuel metering) &middot;
      <strong>Verin LLVM Native:</strong> faster than OG on <strong>${corpusSummary.beatV8}/${corpusSummary.count}</strong> libraries (median <strong>${corpusSummary.medRatio}&times;</strong>, max <strong>${corpusSummary.maxLlvmRatio}&times;</strong>).
    </p>

    <div class="filter-row">
      <input id="corpus-search" class="filter-input" type="search" placeholder="Filter by slug, language (Python, Go, Rust, C), upstream repo, category, or fix..." aria-label="Filter corpus libraries" />
      <span id="corpus-count" class="pill">Loading&hellip;</span>
    </div>
    <div id="corpus-langs" class="cat-pills" style="margin-bottom:0.5rem"></div>
    <div id="corpus-cats" class="cat-pills"></div>

    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th class="sortable" data-sort="slug">Library &amp; Fixes &#8597;</th>
            <th>Category</th>
            <th class="num sortable" data-sort="sloc_delta">SLOC &#8597;</th>
            <th class="num sortable" data-sort="wasm_bytes">.wasm &#8597;</th>
            <th class="num">OG (Runtime)</th>
            <th class="num sortable" data-sort="wasm_fast_us">WASM i64 &#8597;</th>
            <th class="num sortable" data-sort="wasm_speedup">WASM vs OG &#8597;</th>
            <th class="num sortable" data-sort="llvm_us">LLVM Native &#8597;</th>
            <th class="num sortable" data-sort="speedup">LLVM vs OG &#8597;</th>
            <th class="num">Code</th>
          </tr>
        </thead>
        <tbody id="corpus-tbody">
          <tr><td colspan="10" style="color:var(--ink-soft)">Loading ${corpusSummary.count} libraries&hellip;</td></tr>
        </tbody>
      </table>
    </div>
  </div>
</section>

<!-- Side-by-Side Source Comparison Modal -->
<div id="corpus-modal" class="diff-modal" hidden role="dialog" aria-modal="true" aria-labelledby="cm-title">
  <div class="diff-backdrop" data-close="1"></div>
  <div class="diff-dialog">
    <div class="diff-hdr">
      <div class="diff-hdr-left">
        <div style="display:flex;align-items:center;gap:0.55rem;flex-wrap:wrap">
          <h2 id="cm-title" class="diff-title"></h2>
          <span id="cm-cat" class="pill"></span>
          <span id="cm-lic" class="pill"></span>
          <a id="cm-upstream" class="diff-link" href="#" target="_blank" rel="noopener">upstream ↗</a>
        </div>
        <div id="cm-metrics" class="diff-metrics"></div>
      </div>
      <div class="diff-hdr-actions">
        <a id="cm-playground" class="pg-btn pg-btn-run" href="/playground">Open .verin in Playground &rarr;</a>
        <button id="cm-prev" class="pg-btn" type="button" title="Previous library (←)">&larr;</button>
        <button id="cm-next" class="pg-btn" type="button" title="Next library (→)">&rarr;</button>
        <button id="cm-close" class="pg-btn" type="button" title="Close (Esc)">&#10005;</button>
      </div>
    </div>
    <div id="cm-note" class="diff-note" hidden></div>
    <div class="diff-panes">
      <div class="diff-pane">
        <div class="diff-pane-bar">
          <div style="display:flex;align-items:center;gap:0.5rem;flex-wrap:wrap;min-width:0">
            <span id="cm-og-label" class="diff-pane-title">Original</span>
            <div id="cm-og-tabs" class="diff-file-tabs"></div>
          </div>
          <button id="cm-copy-og" class="pg-btn" style="padding:0.2rem 0.55rem;font-size:0.74rem" type="button">Copy</button>
        </div>
        <div id="cm-og-code" class="diff-code-wrap"></div>
      </div>
      <div class="diff-pane">
        <div class="diff-pane-bar">
          <div style="display:flex;align-items:center;gap:0.55rem;flex-wrap:wrap;min-width:0">
            <span id="cm-st-label" class="diff-pane-title">Verin (.verin)</span>
            <a id="cm-st-gh" class="diff-link" href="#" target="_blank" rel="noopener">GitHub ↗</a>
          </div>
          <button id="cm-copy-st" class="pg-btn" style="padding:0.2rem 0.55rem;font-size:0.74rem" type="button">Copy</button>
        </div>
        <div id="cm-st-code" class="diff-code-wrap"></div>
      </div>
    </div>
  </div>
</div>
`,
});
writeFileSync(join(DIST, "corpus.html"), corpusHtml, "utf8");

// 9b. Generate `stats.html` — Live Server Telemetry HUD (served by Verin itself!)
const statsHtml = pageShell({
  title: "Live Server Stats | Verin",
  description: "Real-time telemetry from the verified Verin HTTP/2 + HTTP/1.1 WebAssembly server serving verin-lang.org: requests served, bytes in/out, .wasm footprint, fuel, latency, and formal proof status.",
  active: "stats",
  canonicalPath: "/stats",
  scripts: ['<script src="/assets/stats.js"></script>'],
  body: `
<section class="section" style="padding:2.5rem 0 4rem;border-bottom:none">
  <div class="container">
    <div style="display:flex;align-items:flex-start;justify-content:space-between;gap:1rem;flex-wrap:wrap;margin-bottom:1.5rem">
      <div>
        <div class="section-eyebrow">Dogfooded Production Telemetry</div>
        <h1 class="section-title" style="margin-bottom:0.4rem">Live Verin Server Stats</h1>
        <p class="section-lead" style="margin:0">
          Real-time metrics streamed from <a href="/api/stats"><code>/api/stats</code></a> by the verified Verin HTTP/2 + HTTP/1.1 WebAssembly server (<a href="${SERVER_ST_URL}" target="_blank" rel="noopener"><code>website/server.verin</code></a> + <a href="${HTTP2_ST_URL}" target="_blank" rel="noopener"><code>website/lib/http2.verin</code></a>) serving this exact page.
        </p>
      </div>
      <div style="display:flex;align-items:center;gap:0.6rem;flex-wrap:wrap;padding-top:0.5rem">
        <span id="st-status-pill" class="pill pill-ok"><span class="dot"></span><span id="st-status-label">Connecting&hellip;</span></span>
        <button id="st-refresh" class="btn btn-sm" type="button">Refresh</button>
        <button id="st-toggle" class="btn btn-sm" type="button">Pause</button>
      </div>
    </div>

    <div class="grid-3" style="margin-bottom:1.15rem">
      <div class="kpi-card">
        <div class="kpi-card-top">
          <span class="kpi-label">Requests Served</span>
          <span id="st-proto-pill" class="pill">H2 + H1</span>
        </div>
        <div id="st-reqs-total" class="kpi-val">—</div>
        <div class="kpi-bar" title="HTTP/2 (green) vs HTTP/1.1 (blue)">
          <div id="st-bar-h2" class="kpi-bar-seg-a" style="width:50%"></div>
          <div id="st-bar-h1" class="kpi-bar-seg-b" style="width:50%"></div>
        </div>
        <div id="st-reqs-split" class="kpi-sub">HTTP/2: — · HTTP/1.1: —</div>
        <div class="kpi-sub" style="font-size:0.72rem;color:var(--ink-soft)">Cloudflare edge serves H2/H3 to browsers and proxies H1.1 to origin; server supports native h2c + H1.1.</div>
      </div>

      <div class="kpi-card">
        <div class="kpi-card-top">
          <span class="kpi-label">Bytes In</span>
          <span class="pill" style="color:var(--ok)">RX</span>
        </div>
        <div id="st-bytes-in" class="kpi-val">—</div>
        <div id="st-bytes-in-raw" class="kpi-sub">— bytes received</div>
      </div>

      <div class="kpi-card">
        <div class="kpi-card-top">
          <span class="kpi-label">Bytes Out</span>
          <span class="pill" style="color:var(--blue)">TX</span>
        </div>
        <div id="st-bytes-out" class="kpi-val">—</div>
        <div id="st-bytes-out-raw" class="kpi-sub">— bytes transmitted</div>
      </div>

      <div class="kpi-card">
        <div class="kpi-card-top">
          <span class="kpi-label">Server .wasm Binary</span>
          <a class="pill" href="${SERVER_ST_URL}" target="_blank" rel="noopener">source ↗</a>
        </div>
        <div id="st-wasm-size" class="kpi-val">—</div>
        <div id="st-wasm-raw" class="kpi-sub">— bytes · — SLOC</div>
      </div>

      <div class="kpi-card">
        <div class="kpi-card-top">
          <span class="kpi-label">Active Connections</span>
          <span id="st-err-pill" class="pill pill-ok">0 errors</span>
        </div>
        <div id="st-conns-active" class="kpi-val">—</div>
        <div id="st-conns-total" class="kpi-sub">— total</div>
      </div>

      <div class="kpi-card">
        <div class="kpi-card-top">
          <span class="kpi-label">Server Uptime</span>
          <span id="st-updated-at" class="kpi-sub">—</span>
        </div>
        <div id="st-uptime" class="kpi-val">—</div>
        <div id="st-started" class="kpi-sub">—</div>
      </div>
    </div>

    <div class="grid-2" style="margin-bottom:0.5rem">
      <div class="hud-panel">
        <div class="chart-hdr">
          <div>
            <div class="section-eyebrow" style="color:#34d399;margin:0">Live Throughput (req/s)</div>
            <div class="chart-legend" style="margin-top:0.25rem">
              <span class="legend-item"><span class="legend-swatch" style="background:#34d399"></span>Now: <strong id="st-rps-now" style="color:#e8edf5">0.0 req/s</strong></span>
              <span class="legend-item">Peak: <strong id="st-rps-peak" style="color:#cbd5e1">0.0 req/s</strong></span>
            </div>
          </div>
          <span class="pill" style="background:#101826;border-color:#253041;color:#93a1b8">2s window</span>
        </div>
        <svg id="st-spark-rps" class="chart-svg" viewBox="0 0 460 155" role="img" aria-label="Live requests per second chart"></svg>
      </div>

      <div class="hud-panel">
        <div class="chart-hdr">
          <div>
            <div class="section-eyebrow" style="color:#60a5fa;margin:0">Live Wire Bandwidth (B/s · KB/s · MB/s · GB/s)</div>
            <div class="chart-legend" style="margin-top:0.25rem">
              <span class="legend-item"><span class="legend-swatch" style="background:#60a5fa"></span>Out: <strong id="st-bw-out-now" style="color:#e8edf5">0 B/s</strong></span>
              <span class="legend-item"><span class="legend-swatch" style="background:#34d399"></span>In: <strong id="st-bw-in-now" style="color:#e8edf5">0 B/s</strong></span>
              <span class="legend-item">Peak: <strong id="st-bw-peak" style="color:#cbd5e1">0 B/s</strong></span>
            </div>
          </div>
          <code id="st-bw-now" style="color:#93c5fd;background:transparent;font-size:0.82rem">0 B/s total</code>
        </div>
        <svg id="st-spark-bw" class="chart-svg" viewBox="0 0 460 155" role="img" aria-label="Live wire bandwidth chart"></svg>
      </div>
    </div>

    <div class="dash-section-hdr">
      <span class="dash-section-title">Durable Statechart Persistence (SiteFlow &middot; SiteStats)</span>
    </div>
    <div class="grid-4" style="margin-bottom:0.5rem">
      <div class="kpi-card">
        <div class="kpi-card-top">
          <span class="kpi-label">Lifetime Requests</span>
          <span id="st-dur-flow" class="pill pill-ok">SiteFlow</span>
        </div>
        <div id="st-dur-reqs" class="kpi-val">-</div>
        <div id="st-dur-split" class="kpi-sub">HTTP/2: - · HTTP/1.1: -</div>
      </div>

      <div class="kpi-card">
        <div class="kpi-card-top">
          <span class="kpi-label">Restarts Survived</span>
          <span class="pill">durable</span>
        </div>
        <div id="st-dur-restarts" class="kpi-val">-</div>
        <div id="st-dur-lastproto" class="kpi-sub">Last protocol: -</div>
      </div>

      <div class="kpi-card">
        <div class="kpi-card-top">
          <span class="kpi-label">Actor Schema</span>
          <span id="st-dur-state" class="pill pill-ok">tracking</span>
        </div>
        <div id="st-dur-ver" class="kpi-val kpi-val-sm">-</div>
        <div id="st-dur-mig" class="kpi-sub">Auto-migration ready</div>
      </div>

      <div class="kpi-card">
        <div class="kpi-label">JSON Snapshot</div>
        <div id="st-dur-saved" class="kpi-val kpi-val-sm">-</div>
        <div class="kpi-sub"><code id="st-dur-path" style="font-size:0.71rem;word-break:break-word">-</code></div>
      </div>
    </div>

    <div class="dash-section-hdr">
      <span class="dash-section-title">WASM Execution &amp; Runtime</span>
    </div>
    <div class="grid-4">
      <div class="kpi-card">
        <div class="kpi-label">WASM Step Latency</div>
        <div class="kpi-pair">
          <div class="kpi-mini"><div class="kpi-mini-k">p50</div><div id="st-lat-p50" class="kpi-mini-v">—</div></div>
          <div class="kpi-mini"><div class="kpi-mini-k">p95</div><div id="st-lat-p95" class="kpi-mini-v">—</div></div>
        </div>
        <div class="kpi-sub">avg <strong id="st-lat-avg">—</strong> · max <strong id="st-lat-max">—</strong></div>
      </div>

      <div class="kpi-card">
        <div class="kpi-card-top">
          <span class="kpi-label">WASM Fuel Burned</span>
          <strong id="st-fuel-total" style="font-family:var(--font-mono);font-size:0.9rem;color:var(--ink)">—</strong>
        </div>
        <div class="kpi-pair">
          <div class="kpi-mini"><div class="kpi-mini-k">Avg / Step</div><div id="st-fuel-avg" class="kpi-mini-v">—</div></div>
          <div class="kpi-mini"><div class="kpi-mini-k">Max / Step</div><div id="st-fuel-max" class="kpi-mini-v">—</div></div>
        </div>
        <div class="kpi-sub">Deterministic gas metering per step</div>
      </div>

      <div class="kpi-card">
        <div class="kpi-label">Statechart Activity</div>
        <div class="kpi-pair">
          <div class="kpi-mini"><div class="kpi-mini-k">Steps</div><div id="st-steps-total" class="kpi-mini-v">—</div></div>
          <div class="kpi-mini"><div class="kpi-mini-k">Emits</div><div id="st-emits-total" class="kpi-mini-v">—</div></div>
        </div>
        <div class="kpi-sub">Errors: <strong id="st-errors-total">0</strong> · States: <strong id="st-states-count">—</strong></div>
      </div>

      <div class="kpi-card">
        <div class="kpi-label">Host Memory &amp; Runtime</div>
        <div class="kpi-pair">
          <div class="kpi-mini"><div class="kpi-mini-k">RSS</div><div id="st-mem-rss" class="kpi-mini-v">—</div></div>
          <div class="kpi-mini"><div class="kpi-mini-k">V8 Heap</div><div id="st-mem-heap" class="kpi-mini-v">—</div></div>
        </div>
        <div class="kpi-sub">Host runtime: <code id="st-node-ver">—</code></div>
      </div>
    </div>

    <div class="dash-section-hdr">
      <span class="dash-section-title">Formal Verification, Sandbox &amp; Provenance</span>
    </div>
    <div class="grid-4">
      <div class="kpi-card">
        <div class="kpi-card-top">
          <span class="kpi-label">verifyWasm Proof</span>
          <span class="pill pill-ok">BFS</span>
        </div>
        <div id="st-verify-badge" class="kpi-val kpi-val-sm" style="color:var(--ok)">—</div>
        <div id="st-verify-states" class="kpi-sub">—</div>
        <div id="st-verify-inv" class="kpi-sub">—</div>
        <div class="kpi-sub" style="font-size:0.72rem;color:var(--ink-soft)">Top-level protocol lifecycle states; H2/H1 framing runs in pure functions.</div>
      </div>

      <div class="kpi-card">
        <div class="kpi-label">Capability Sandbox</div>
        <div class="kpi-pills">
          <span class="pill pill-ok">fs: ro</span>
          <span class="pill pill-warn">shell: denied</span>
          <span class="pill pill-warn">net: denied</span>
        </div>
        <div class="kpi-sub" style="margin-top:0.25rem"><code id="st-policy" style="font-size:0.71rem;word-break:break-word">—</code></div>
      </div>

      <div class="kpi-card">
        <div class="kpi-label">Wire Frames &amp; Source</div>
        <div class="kpi-pills">
          <span class="pill">frame <strong id="st-frames">—</strong></span>
        </div>
        <div id="st-sloc-split" class="kpi-sub" style="margin-top:0.25rem">—</div>
      </div>

      <div class="kpi-card">
        <div class="kpi-label">Binary Provenance</div>
        <div class="kpi-sub">SHA-256: <code id="st-wasm-sha">—</code></div>
        <div class="kpi-pills" style="margin-top:0.35rem">
          <a class="btn btn-sm" style="font-size:0.74rem;padding:0.22rem 0.55rem" href="${SERVER_ST_URL}" target="_blank" rel="noopener">server.verin ↗</a>
          <a class="btn btn-sm" style="font-size:0.74rem;padding:0.22rem 0.55rem" href="${HTTP2_ST_URL}" target="_blank" rel="noopener">http2.verin ↗</a>
          <a class="btn btn-sm" style="font-size:0.74rem;padding:0.22rem 0.55rem" href="/api/stats">/api/stats</a>
        </div>
      </div>
    </div>
  </div>
</section>
`,
});
writeFileSync(join(DIST, "stats.html"), statsHtml, "utf8");

// 9b. Generate `evals.html` from real multi-model paired JSON results in `evals/`
interface EvalRunFile {
  factors: Record<string, unknown>;
  baseObs: Array<{
    taskId: string;
    category: string;
    passAt1: number;
    passAt2: number;
    safetyCatchRate: number;
    outputTokens: number;
    totalTokens: number;
    sloc: number;
  }>;
  treatObs: Array<{
    taskId: string;
    category: string;
    passAt1: number;
    passAt2: number;
    safetyCatchRate: number;
    outputTokens: number;
    totalTokens: number;
    sloc: number;
  }>;
}

function loadEvalJson(name: string): EvalRunFile | null {
  const p = join(ROOT, "evals", name);
  if (!existsSync(p)) return null;
  return JSON.parse(readFileSync(p, "utf8")) as EvalRunFile;
}

function avgField(arr: Array<Record<string, any>>, k: string): number {
  return arr.length ? arr.reduce((a, b) => a + Number(b[k] ?? 0), 0) / arr.length : 0;
}

const evalBase = loadEvalJson("results-claude-sonnet-baseline.json");
const evalModels = [
  { id: "claude-sonnet", label: "Claude Sonnet", vendor: "Anthropic", file: "results-claude-sonnet-v2.json", data: loadEvalJson("results-claude-sonnet-v2.json") },
  { id: "codex", label: "OpenAI Codex", vendor: "OpenAI", file: "results-codex-v2.json", data: loadEvalJson("results-codex-v2.json") },
  { id: "claude-haiku", label: "Claude Haiku", vendor: "Anthropic", file: "results-claude-haiku-v2.json", data: loadEvalJson("results-claude-haiku-v2.json") },
].filter((m) => m.data !== null) as Array<{ id: string; label: string; vendor: string; file: string; data: EvalRunFile }>;

const pooledBase = evalModels.flatMap((m) => m.data.baseObs);
const pooledTreat = evalModels.flatMap((m) => m.data.treatObs);
const frontierModels = evalModels.filter((m) => m.id === "claude-sonnet" || m.id === "codex");
const isStateMachine = (o: { category: string }) => o.category === "durable" || o.category === "safety";
const frontSmBase = frontierModels.flatMap((m) => m.data.baseObs.filter(isStateMachine));
const frontSmTreat = frontierModels.flatMap((m) => m.data.treatObs.filter(isStateMachine));

const pctDeltaStr = (b: number, t: number): string => {
  if (!b) return "0.0%";
  const pct = ((t - b) / Math.abs(b)) * 100;
  return `${pct >= 0 ? "+" : ""}${pct.toFixed(1)}%`;
};

const modelRowsHtml = evalModels
  .map((m) => {
    const b = m.data.baseObs;
    const t = m.data.treatObs;
    const bP1 = avgField(b, "passAt1");
    const tP1 = avgField(t, "passAt1");
    const tP2 = avgField(t, "passAt2");
    const tSafe = avgField(t, "safetyCatchRate");
    const bOut = avgField(b, "outputTokens");
    const tOut = avgField(t, "outputTokens");
    const bSloc = avgField(b, "sloc");
    const tSloc = avgField(t, "sloc");
    return `<tr>
      <td><strong>${escHtml(m.label)}</strong><br><span style="font-size:0.78rem;color:var(--ink-soft)">${escHtml(m.vendor)} &middot; n=${b.length}</span></td>
      <td>${bP1.toFixed(1)}% &rarr; <strong>${tP1.toFixed(1)}%</strong></td>
      <td><strong>${tP2.toFixed(1)}%</strong></td>
      <td>${tSafe.toFixed(1)}%</td>
      <td>${bOut.toFixed(0)} &rarr; ${tOut.toFixed(0)} <span style="color:var(--ink-soft)">(${pctDeltaStr(bOut, tOut)})</span></td>
      <td>${bSloc.toFixed(1)} &rarr; <strong>${tSloc.toFixed(1)}</strong> <span class="badge-fast">${pctDeltaStr(bSloc, tSloc)}</span></td>
      <td><a href="https://github.com/visionik/verin/blob/main/evals/${escHtml(m.file)}" target="_blank" rel="noopener" style="font-family:var(--font-mono);font-size:0.78rem">JSON &#x2197;</a></td>
    </tr>`;
  })
  .join("\n");

const catOrder: Array<{ key: string; label: string }> = [
  { key: "durable", label: "Durable Workflows (dur-*)" },
  { key: "safety", label: "Safety & Invariants (safe-*)" },
  { key: "pipeline", label: "Data Pipelines (pipe-*)" },
  { key: "protocol", label: "Protocol & Parsing (proto-*)" },
];
const catRowsHtml = catOrder
  .map((c) => {
    const b = pooledBase.filter((o) => o.category === c.key);
    const t = pooledTreat.filter((o) => o.category === c.key);
    const bOut = avgField(b, "outputTokens");
    const tOut = avgField(t, "outputTokens");
    const bSloc = avgField(b, "sloc");
    const tSloc = avgField(t, "sloc");
    return `<tr>
      <td><strong>${escHtml(c.label)}</strong> <span style="color:var(--ink-soft);font-size:0.78rem">(n=${b.length})</span></td>
      <td>${avgField(b, "passAt1").toFixed(1)}% &rarr; <strong>${avgField(t, "passAt1").toFixed(1)}%</strong></td>
      <td><strong>${avgField(t, "passAt2").toFixed(1)}%</strong></td>
      <td>${bOut.toFixed(0)} &rarr; <strong>${tOut.toFixed(0)}</strong> <span style="color:var(--ink-soft)">(${pctDeltaStr(bOut, tOut)})</span></td>
      <td>${bSloc.toFixed(1)} &rarr; <strong>${tSloc.toFixed(1)}</strong> <span class="badge-fast">${pctDeltaStr(bSloc, tSloc)}</span></td>
    </tr>`;
  })
  .join("\n");

const cmModels = [
  { id: "sonnet", label: "Claude Sonnet", file: "results-codemode-claude-sonnet.json" },
  { id: "codex", label: "OpenAI Codex", file: "results-codemode-codex.json" },
  { id: "grok", label: "xAI Grok 4.7", file: "results-codemode-grok.json" },
  { id: "haiku", label: "Claude Haiku", file: "results-codemode-claude-haiku.json" },
]
  .map((m) => {
    const p = join(ROOT, "evals", m.file);
    return existsSync(p) ? { ...m, data: JSON.parse(readFileSync(p, "utf8")) as any } : null;
  })
  .filter((x): x is { id: string; label: string; file: string; data: any } => Boolean(x));

const nativeVsVerinModels = [
  { id: "sonnet", label: "Claude Sonnet", file: "results-native-vs-verin-sonnet.json" },
  { id: "codex", label: "OpenAI Codex", file: "results-native-vs-verin-codex.json" },
  { id: "grok", label: "xAI Grok 4.7", file: "results-native-vs-verin-grok.json" },
]
  .map((m) => {
    const p = join(ROOT, "evals", m.file);
    return existsSync(p) ? { ...m, data: JSON.parse(readFileSync(p, "utf8")) as any } : null;
  })
  .filter((x): x is { id: string; label: string; file: string; data: any } => Boolean(x));

const cmData = cmModels[0]?.data ?? null;
const codeModeSectionHtml = cmModels.length > 0
  ? (() => {
      const modelSummaryRows = cmModels
        .map((m) => {
          const sRaw = m.data.summary?.rawMcp ?? {};
          const sVerin = m.data.summary?.verinCodeMode ?? {};
          const nTasks = m.data.summary?.tasks ?? 8;
          const turnsStat = (m.data.accretiveReport ?? []).find((x: any) => x.metric === "numTurns");
          const costX = sVerin.totalCostUsd > 0 ? (sRaw.totalCostUsd / sVerin.totalCostUsd).toFixed(1) : "1.0";
          const latDelta = pctDeltaStr(Number(sRaw.meanWallMs), Number(sVerin.meanWallMs));
          return `<tr>
            <td><strong>${escHtml(m.label)}</strong> <a href="https://github.com/visionik/verin/blob/main/evals/${escHtml(m.file)}" target="_blank" rel="noopener" style="font-size:0.78rem">JSON &#x2197;</a></td>
            <td>${sRaw.passed}/${nTasks} &rarr; <strong>${sVerin.passed}/${nTasks}</strong>${sVerin.passed > sRaw.passed ? ` <span class="badge-fast">+${sVerin.passed - sRaw.passed}</span>` : ""}</td>
            <td>${Number(sRaw.meanTurns).toFixed(2)} &rarr; <strong>${Number(sVerin.meanTurns).toFixed(2)}</strong> <span class="badge-fast">${pctDeltaStr(Number(sRaw.totalTurns), Number(sVerin.totalTurns))}</span> <span style="font-size:0.78rem;color:var(--ink-soft)">(p=${Number(turnsStat?.pValue ?? 0).toFixed(4)})</span></td>
            <td>${(Number(sRaw.meanWallMs) / 1000).toFixed(1)}s &rarr; <strong>${(Number(sVerin.meanWallMs) / 1000).toFixed(1)}s</strong> <span class="badge-fast">${latDelta}</span></td>
            <td>$${Number(sRaw.totalCostUsd).toFixed(4)} &rarr; <strong>$${Number(sVerin.totalCostUsd).toFixed(4)}</strong> <span class="badge-fast">${pctDeltaStr(Number(sRaw.totalCostUsd), Number(sVerin.totalCostUsd))} (${costX}x)</span></td>
          </tr>`;
        })
        .join("\n");

      const primary = cmModels[0]!;
      const obs: Array<Record<string, any>> = primary.data.observations ?? [];
      const rawObs = obs.filter((o) => o.arm === "raw-mcp");
      const verinObs = obs.filter((o) => o.arm === "verin-codemode");
      const haikuModel = cmModels.find((m) => m.id === "haiku");
      const codexModel = cmModels.find((m) => m.id === "codex");
      const haikuRawObs: Array<Record<string, any>> = haikuModel ? (haikuModel.data.observations ?? []).filter((o: any) => o.arm === "raw-mcp") : [];
      const haikuVerinObs: Array<Record<string, any>> = haikuModel ? (haikuModel.data.observations ?? []).filter((o: any) => o.arm === "verin-codemode") : [];
      const codexRawObs: Array<Record<string, any>> = codexModel ? (codexModel.data.observations ?? []).filter((o: any) => o.arm === "raw-mcp") : [];
      const codexVerinObs: Array<Record<string, any>> = codexModel ? (codexModel.data.observations ?? []).filter((o: any) => o.arm === "verin-codemode") : [];
      const taskRows = rawObs
        .map((r) => {
          const v = verinObs.find((x) => x.taskId === r.taskId) ?? {};
          const rCost = Number(r.costUsd ?? 0);
          const vCost = Number(v.costUsd ?? 0);
          const hr = haikuRawObs.find((x) => x.taskId === r.taskId);
          const hv = haikuVerinObs.find((x) => x.taskId === r.taskId);
          const cr = codexRawObs.find((x) => x.taskId === r.taskId);
          const cv = codexVerinObs.find((x) => x.taskId === r.taskId);
          const codexCell = cr && cv
            ? `<td>${cr.numTurns} &rarr; <strong>${cv.numTurns}</strong> <span class="badge-fast">${pctDeltaStr(Number(cr.numTurns), Number(cv.numTurns))}</span> &middot; ${(Number(cr.wallMs) / 1000).toFixed(1)}s &rarr; <strong>${(Number(cv.wallMs) / 1000).toFixed(1)}s</strong></td>`
            : "";
          const haikuCell = hr && hv
            ? `<td>${hr.pass ? "PASS" : "<strong>FAIL</strong>"} / <strong>${hv.pass ? "PASS" : "FAIL"}</strong> &middot; $${Number(hr.costUsd).toFixed(4)} &rarr; <strong>$${Number(hv.costUsd).toFixed(4)}</strong> <span class="badge-fast">${pctDeltaStr(Number(hr.costUsd), Number(hv.costUsd))}</span></td>`
            : "";
          return `<tr>
            <td><code>${escHtml(String(r.taskId))}</code></td>
            <td>${r.pass ? "PASS" : "FAIL"} / <strong>${v.pass ? "PASS" : "FAIL"}</strong></td>
            <td>${r.numTurns} &rarr; <strong>${v.numTurns}</strong> <span class="badge-fast">${pctDeltaStr(Number(r.numTurns), Number(v.numTurns))}</span></td>
            <td>$${rCost.toFixed(4)} &rarr; <strong>$${vCost.toFixed(4)}</strong> <span class="${vCost <= rCost ? "badge-fast" : ""}">${pctDeltaStr(rCost, vCost)}</span></td>
            ${codexCell}
            ${haikuCell}
          </tr>`;
        })
        .join("\n");
      const sRaw = primary.data.summary?.rawMcp ?? {};
      const sVerin = primary.data.summary?.verinCodeMode ?? {};
      const speedupX = sVerin.totalCostUsd > 0 ? (sRaw.totalCostUsd / sVerin.totalCostUsd).toFixed(1) : "1.0";
      const cRaw = codexModel?.data.summary?.rawMcp;
      const cVerin = codexModel?.data.summary?.verinCodeMode;
      const hRaw = haikuModel?.data.summary?.rawMcp;
      const hVerin = haikuModel?.data.summary?.verinCodeMode;
      const grokModel = cmModels.find((m) => m.id === "grok");
      const gRaw = grokModel?.data.summary?.rawMcp;
      const gVerin = grokModel?.data.summary?.verinCodeMode;
      const gSpeedupX = gRaw && gVerin && gVerin.totalCostUsd > 0 ? (gRaw.totalCostUsd / gVerin.totalCostUsd).toFixed(1) : null;
      const hSpeedupX = hRaw && hVerin && hVerin.totalCostUsd > 0 ? (hRaw.totalCostUsd / hVerin.totalCostUsd).toFixed(1) : null;
      const hRawPct = hRaw ? (Number(hRaw.passRate ?? 0) * 100).toFixed(1) : "0.0";
      const hVerinPct = hVerin ? (Number(hVerin.passRate ?? 0) * 100).toFixed(1) : "100.0";
      const totalCmTasks = cmModels.reduce((a, m) => a + Number(m.data.summary?.tasks ?? 8), 0);
      const totalCmVerinPass = cmModels.reduce((a, m) => a + Number(m.data.summary?.verinCodeMode?.passed ?? 0), 0);
      const nativeRowsHtml = nativeVsVerinModels
        .map((m) => {
          const sn = m.data.summary?.native ?? {};
          const sv = m.data.summary?.verinCodeMode ?? {};
          const nTasks = m.data.summary?.tasks ?? 8;
          const ctxBadge = Number(sv.totalContextTokens) <= Number(sn.totalContextTokens) ? "badge-fast" : "";
          const costBadge = Number(sv.totalCostUsd) <= Number(sn.totalCostUsd) ? "badge-fast" : "";
          const latBadge = Number(sv.meanWallMs) <= Number(sn.meanWallMs) ? "badge-fast" : "";
          return `<tr>
            <td><strong>${escHtml(m.label)}</strong> <a href="https://github.com/visionik/verin/blob/main/evals/${escHtml(m.file)}" target="_blank" rel="noopener" style="font-size:0.78rem">JSON &#x2197;</a></td>
            <td>${sn.passed}/${nTasks} vs <strong>${sv.passed}/${nTasks}</strong></td>
            <td>${Number(sn.meanTurns).toFixed(2)} vs <strong>${Number(sv.meanTurns).toFixed(2)}</strong></td>
            <td>${(Number(sn.totalContextTokens) / 1000).toFixed(1)}k vs <strong>${(Number(sv.totalContextTokens) / 1000).toFixed(1)}k</strong> <span class="${ctxBadge}">${pctDeltaStr(Number(sn.totalContextTokens), Number(sv.totalContextTokens))}</span></td>
            <td>$${Number(sn.totalCostUsd).toFixed(4)} vs <strong>$${Number(sv.totalCostUsd).toFixed(4)}</strong> <span class="${costBadge}">${pctDeltaStr(Number(sn.totalCostUsd), Number(sv.totalCostUsd))}</span></td>
            <td>${(Number(sn.meanWallMs) / 1000).toFixed(1)}s vs <strong>${(Number(sv.meanWallMs) / 1000).toFixed(1)}s</strong> <span class="${latBadge}">${pctDeltaStr(Number(sn.meanWallMs), Number(sv.meanWallMs))}</span></td>
          </tr>`;
        })
        .join("\n");
      const nativeGrok = nativeVsVerinModels.find((m) => m.id === "grok");
      const nativeGrokCtxPct = nativeGrok?.data.summary?.native?.totalContextTokens
        ? (((Number(nativeGrok.data.summary.native.totalContextTokens) - Number(nativeGrok.data.summary.verinCodeMode?.totalContextTokens ?? 0)) / Number(nativeGrok.data.summary.native.totalContextTokens)) * 100).toFixed(1)
        : "4.5";
      const nativeSectionHtml = nativeVsVerinModels.length > 0
        ? `<div id="native" style="margin-top:1.5rem;padding-top:1.25rem;border-top:1px solid var(--border)">
        <div class="section-eyebrow">Head-to-Head vs. Native Agent (Default OS Bash / Python / Grep Tools)</div>
        <h3 style="margin:0.25rem 0 0.5rem;font-size:1.12rem">Sandboxed Verin Code-Mode vs. Unsandboxed Native Shell Across All 3 Frontier Vendors</h3>
        <p style="color:var(--ink-soft);margin:0 0 0.85rem;font-size:0.9rem">
          To test the hardest realistic baseline, we also benchmarked <code>verin mcp --stdio --caps fs:ro</code> directly against each CLI agent's default native tools (OS bash, Python, grep, file read) on the same 8 tasks. Across all 3 vendors (24/24 = <strong>100% accuracy</strong> on both arms), Verin beat normal Claude Code across the board (<strong>-67.1% context tokens</strong>, Holm p=0.0024; <strong>-43.9% USD</strong>; <strong>-10.6% wall time</strong>), tied OpenAI Codex on turns (2.25 vs 2.25) with ~$0.005/task overhead, and used ${nativeGrokCtxPct}% fewer context tokens on xAI Grok 4.7 while trading extra reasoning time for strict 8 KB read-only WASM sandboxing.
        </p>
        <div class="corpus-table-wrap">
          <table class="corpus-table">
            <thead><tr><th>Frontier Model (Native Shell vs Verin)</th><th>Accuracy</th><th>Mean Turns</th><th>Context Tokens</th><th>Total USD</th><th>Mean Wall</th></tr></thead>
            <tbody>${nativeRowsHtml}</tbody>
          </table>
        </div>
      </div>`
        : "";
      return `<div id="codemode" class="card" style="padding:1.5rem;margin-top:1.5rem">
      <div class="section-eyebrow">Code-Mode vs. Raw MCP Tool-Calling (3 Vendors, ${cmModels.length} Models: Claude Sonnet, OpenAI Codex, xAI Grok 4.7 &amp; Claude Haiku, ${primary.data.summary?.workspace?.fileCount ?? 30}-File Workspace)</div>
      <h2 style="margin:0.25rem 0 0.5rem;font-size:1.35rem">Sandboxed Verin Code-Mode: ${speedupX}x Cheaper on Sonnet${cRaw && cVerin ? `, ${pctDeltaStr(Number(cRaw.totalTurns), Number(cVerin.totalTurns))} Turns on Codex` : ""}${gSpeedupX ? `, ${gSpeedupX}x Cheaper &amp; 8/8 vs 5/8 on Grok 4.7` : ""}${hSpeedupX ? `, ${hSpeedupX}x Cheaper on Haiku` : ""}</h2>
      <p style="color:var(--ink-soft);margin:0 0 1rem;font-size:0.95rem">
        Instead of flooding the LLM context window with raw source files, CSV tables, and NDJSON logs via atomic file tools (<code>fs_glob</code>, <code>fs_list</code>, <code>fs_stat</code>, <code>fs_read</code>), <code>verin mcp --stdio --caps fs:ro</code> lets the agent send a short <code>.verin</code> program that executes inside a read-only fuel-metered WebAssembly sandbox and returns only the compact computed JSON answer. Across 8 paired multi-file audit tasks (${totalCmVerinPass}/${totalCmTasks} = <strong>100% exact accuracy</strong> across all ${cmModels.length} models), <strong>Claude Sonnet</strong> cut real billed USD by <strong>${pctDeltaStr(Number(sRaw.totalCostUsd), Number(sVerin.totalCostUsd))} (${speedupX}x cheaper)</strong> and turns by <strong>${pctDeltaStr(Number(sRaw.totalTurns), Number(sVerin.totalTurns))}</strong>${cRaw && cVerin ? `, <strong>OpenAI Codex</strong> cut tool turns by <strong>${pctDeltaStr(Number(cRaw.totalTurns), Number(cVerin.totalTurns))}</strong> (7/8 tasks solved in 1 single <code>verin_run</code> call, Holm p=0.0207) and wall latency by <strong>${pctDeltaStr(Number(cRaw.meanWallMs), Number(cVerin.meanWallMs))}</strong> (Holm p=0.0012)` : ""}${gRaw && gVerin && gSpeedupX ? `, <strong>xAI Grok 4.7</strong> raised accuracy from <strong>${gRaw.passed}/8 to ${gVerin.passed}/8</strong> while cutting context tokens by <strong>${pctDeltaStr(Number(gRaw.totalContextTokens), Number(gVerin.totalContextTokens))}</strong> and real USD by <strong>${pctDeltaStr(Number(gRaw.totalCostUsd), Number(gVerin.totalCostUsd))} (${gSpeedupX}x cheaper, p=0.0424)</strong>` : ""}${hRaw && hVerin && hSpeedupX ? `, and <strong>Claude Haiku</strong> improved exact accuracy from <strong>${hRaw.passed}/8 (${hRawPct}%) to ${hVerin.passed}/8 (${hVerinPct}%)</strong> while cutting real billed USD by <strong>${pctDeltaStr(Number(hRaw.totalCostUsd), Number(hVerin.totalCostUsd))} (${hSpeedupX}x cheaper)</strong>` : ""}.
      </p>
      <div class="corpus-table-wrap" style="margin-bottom:1.1rem">
        <table class="corpus-table">
          <thead><tr><th>Model (8 Paired Workspace Tasks)</th><th>Exact Accuracy</th><th>Mean Turns</th><th>Mean Wall Latency</th><th>Total USD</th></tr></thead>
          <tbody>${modelSummaryRows}</tbody>
        </table>
      </div>
      <div class="corpus-table-wrap">
        <table class="corpus-table">
          <thead><tr><th>Workspace Task</th><th>Sonnet Pass</th><th>Sonnet Turns</th><th>Sonnet USD</th>${codexModel ? "<th>Codex Turns &amp; Wall</th>" : ""}${haikuModel ? "<th>Haiku Pass &amp; USD</th>" : ""}</tr></thead>
          <tbody>
            ${taskRows}
            <tr style="background:var(--surface-2);font-weight:600">
              <td>Total Across All ${primary.data.summary?.tasks ?? 8} Tasks</td>
              <td>${sRaw.passed}/${primary.data.summary?.tasks ?? 8} / ${sVerin.passed}/${primary.data.summary?.tasks ?? 8}</td>
              <td>${sRaw.totalTurns} &rarr; ${sVerin.totalTurns} <span class="badge-fast">${pctDeltaStr(Number(sRaw.totalTurns), Number(sVerin.totalTurns))}</span></td>
              <td>$${Number(sRaw.totalCostUsd).toFixed(4)} &rarr; $${Number(sVerin.totalCostUsd).toFixed(4)} <span class="badge-fast">${pctDeltaStr(Number(sRaw.totalCostUsd), Number(sVerin.totalCostUsd))}</span></td>
              ${cRaw && cVerin ? `<td>${cRaw.totalTurns} &rarr; <strong>${cVerin.totalTurns}</strong> <span class="badge-fast">${pctDeltaStr(Number(cRaw.totalTurns), Number(cVerin.totalTurns))}</span> &middot; ${(Number(cRaw.meanWallMs) / 1000).toFixed(1)}s &rarr; <strong>${(Number(cVerin.meanWallMs) / 1000).toFixed(1)}s</strong></td>` : ""}
              ${hRaw && hVerin ? `<td>${hRaw.passed}/8 / <strong>${hVerin.passed}/8</strong> &middot; $${Number(hRaw.totalCostUsd).toFixed(4)} &rarr; <strong>$${Number(hVerin.totalCostUsd).toFixed(4)}</strong> <span class="badge-fast">${pctDeltaStr(Number(hRaw.totalCostUsd), Number(hVerin.totalCostUsd))}</span></td>` : ""}
            </tr>
          </tbody>
        </table>
      </div>
      ${nativeSectionHtml}
      <p style="color:var(--ink-soft);margin:0.85rem 0 0;font-size:0.86rem">
        Reproduce directly with <code>node evals/codemode-bench.ts --model sonnet</code>, <code>--agent codex</code>, <code>--agent grok</code>, or <code>--arms native,verin-codemode</code>.
      </p>
    </div>`;
    })()
  : "";

const mtPath = join(ROOT, "evals", "results-multiturn-claude-sonnet.json");
const mtData = existsSync(mtPath) ? (JSON.parse(readFileSync(mtPath, "utf8")) as any) : null;
const multiTurnSectionHtml = mtData
  ? (() => {
      const tsObs: Array<Record<string, any>> = mtData.tsObs ?? [];
      const vObs: Array<Record<string, any>> = mtData.verinObs ?? [];
      const sessions: Array<{ id: string; title: string; taskIds: string[] }> = mtData.sessions ?? [];
      const sessRows = sessions
        .map((s) => {
          const tsS = tsObs.filter((o) => o.sessionId === s.id);
          const vS = vObs.filter((o) => o.sessionId === s.id);
          const tsCost = tsS.reduce((a, b) => a + Number(b.costUsd), 0);
          const vCost = vS.reduce((a, b) => a + Number(b.costUsd), 0);
          const tsOut = tsS.reduce((a, b) => a + Number(b.outputTokens), 0);
          const vOut = vS.reduce((a, b) => a + Number(b.outputTokens), 0);
          const vPass = vS.filter((o) => o.passAt2 === 100).length;
          return `<tr>
            <td><strong>${escHtml(s.title)}</strong></td>
            <td><strong>${vPass}/${s.taskIds.length}</strong></td>
            <td>${tsOut} &rarr; <strong>${vOut}</strong> <span class="badge-fast">${pctDeltaStr(tsOut, vOut)}</span></td>
            <td>$${tsCost.toFixed(4)} &rarr; <strong>$${vCost.toFixed(4)}</strong> <span class="${vCost <= tsCost ? "badge-fast" : ""}">${pctDeltaStr(tsCost, vCost)}</span></td>
          </tr>`;
        })
        .join("\n");
      const tsCostTot = Number(mtData.summary?.tsTotalCostUsd ?? 0);
      const vCostTot = Number(mtData.summary?.verinTotalCostUsd ?? 0);
      const tsOutTot = Number(mtData.summary?.tsTotalOutputTokens ?? 0);
      const vOutTot = Number(mtData.summary?.verinTotalOutputTokens ?? 0);
      const tsP1 = avgField(tsObs, "passAt1");
      const vP1 = avgField(vObs, "passAt1");
      const vP2 = avgField(vObs, "passAt2");
      const tsSloc = avgField(tsObs, "sloc");
      const vSloc = avgField(vObs, "sloc");
      return `<div class="card" style="padding:1.5rem;margin-top:2rem">
      <div class="section-eyebrow">Multi-Turn Cached Session Economics (Real Prompt Caching, ${mtData.primerApproxTokens}-Token Primer)</div>
      <h2 style="margin:0.25rem 0 0.5rem;font-size:1.35rem">4-Turn Cached Sessions: Verin Cuts Real Billed USD by ${pctDeltaStr(tsCostTot, vCostTot)}</h2>
      <p style="color:var(--ink-soft);margin:0 0 1rem;font-size:0.95rem">
        In isolated single-turn prompts, Verin pays the one-time <code>verin skill</code> primer cost fresh every call. In real multi-turn agent sessions (4 independent 4-turn sprints on Claude Sonnet = 16 paired turns per arm via <code>claude --resume</code>), the ${mtData.primerApproxTokens}-token primer is prompt-cached once on Turn 1 and reused at 0.1x cache-read cost on Turns 2 to 4, while shorter generated code (${tsSloc.toFixed(1)} &rarr; <strong>${vSloc.toFixed(1)} SLOC</strong>, ${pctDeltaStr(tsSloc, vSloc)}) shrinks both conversation history and output tokens (<strong>${pctDeltaStr(tsOutTot, vOutTot)}</strong>, Holm p=0.0334). Result: <strong>${vP1.toFixed(1)}% pass@1</strong> (beating TS ${tsP1.toFixed(1)}%), <strong>${vP2.toFixed(0)}% pass@2 (16/16)</strong>, and <strong>$${tsCostTot.toFixed(4)} &rarr; $${vCostTot.toFixed(4)}</strong> real billed USD (<strong>${pctDeltaStr(tsCostTot, vCostTot)}</strong>, paired p=0.0124).
      </p>
      <div class="corpus-table-wrap">
        <table class="corpus-table">
          <thead><tr><th>4-Turn Cached Sprint (Claude Sonnet)</th><th>Verin pass@2</th><th>Total Output Tokens</th><th>Real Billed USD (TS &rarr; Verin)</th></tr></thead>
          <tbody>
            ${sessRows}
            <tr style="background:var(--surface-2);font-weight:600">
              <td>Total Across All 4 Sessions (16 Paired Turns)</td>
              <td>16/16 (100%)</td>
              <td>${tsOutTot} &rarr; ${vOutTot} <span class="badge-fast">${pctDeltaStr(tsOutTot, vOutTot)}</span></td>
              <td>$${tsCostTot.toFixed(4)} &rarr; $${vCostTot.toFixed(4)} <span class="badge-fast">${pctDeltaStr(tsCostTot, vCostTot)}</span></td>
            </tr>
          </tbody>
        </table>
      </div>
      <p style="color:var(--ink-soft);margin:0.85rem 0 0;font-size:0.86rem">
        Reproduce directly with <code>node evals/multiturn.ts --model sonnet</code> (<a href="https://github.com/visionik/verin/blob/main/evals/results-multiturn-claude-sonnet.json" target="_blank" rel="noopener">raw JSON &#x2197;</a>).
      </p>
    </div>`;
    })()
  : "";

const hardEvalModels = [
  { id: "claude-sonnet", label: "Claude Sonnet", vendor: "Anthropic", file: "results-hard-claude-sonnet.json", data: loadEvalJson("results-hard-claude-sonnet.json") },
  { id: "codex", label: "OpenAI Codex", vendor: "OpenAI", file: "results-hard-codex.json", data: loadEvalJson("results-hard-codex.json") },
].filter((m) => m.data !== null) as Array<{ id: string; label: string; vendor: string; file: string; data: EvalRunFile }>;

const hardPooledBase = hardEvalModels.flatMap((m) => m.data.baseObs);
const hardPooledTreat = hardEvalModels.flatMap((m) => m.data.treatObs);
const hardModelRowsHtml = hardEvalModels
  .map((m) => {
    const b = m.data.baseObs;
    const t = m.data.treatObs;
    const bP1 = avgField(b, "passAt1");
    const tP1 = avgField(t, "passAt1");
    const tP2 = avgField(t, "passAt2");
    const tSafe = avgField(t, "safetyCatchRate");
    const bOut = avgField(b, "outputTokens");
    const tOut = avgField(t, "outputTokens");
    const bSloc = avgField(b, "sloc");
    const tSloc = avgField(t, "sloc");
    return `<tr>
      <td><strong>${escHtml(m.label)}</strong><br><span style="font-size:0.78rem;color:var(--ink-soft)">${escHtml(m.vendor)} &middot; n=${b.length}</span></td>
      <td>${bP1.toFixed(1)}% &rarr; <strong>${tP1.toFixed(1)}%</strong></td>
      <td><strong>${tP2.toFixed(1)}%</strong></td>
      <td>${tSafe.toFixed(1)}%</td>
      <td>${bOut.toFixed(0)} &rarr; <strong>${tOut.toFixed(0)}</strong> <span class="badge-fast">${pctDeltaStr(bOut, tOut)}</span></td>
      <td>${bSloc.toFixed(1)} &rarr; <strong>${tSloc.toFixed(1)}</strong> <span class="badge-fast">${pctDeltaStr(bSloc, tSloc)}</span></td>
      <td><a href="https://github.com/visionik/verin/blob/main/evals/${escHtml(m.file)}" target="_blank" rel="noopener" style="font-family:var(--font-mono);font-size:0.78rem">JSON &#x2197;</a></td>
    </tr>`;
  })
  .join("\n");

const hardSectionHtml =
  hardEvalModels.length > 0
    ? `<div class="card" style="padding:1.5rem;margin-top:2rem">
      <div class="section-eyebrow">Tier-2 Hard Suite (16 Tasks: Concurrency, Transactions, Binary Protocols &amp; Formal Traps)</div>
      <h2 style="margin:0.25rem 0 0.5rem;font-size:1.35rem">Hard Statecharts, Binary Codecs &amp; Counterexample-Guided Repair (n=${hardPooledBase.length} Paired Tasks)</h2>
      <p style="color:var(--ink-soft);margin:0 0 1rem;font-size:0.95rem">
        To stress-test Verin where hand-rolled TypeScript gets verbose and bug-prone, the 16-task Tier-2 Hard suite covers durable <code>parallel</code>/<code>race</code> regions, <code>postpone</code> FIFO handshakes, <code>transact</code> + <code>unwind</code> rollbacks, schema <code>migrate from</code>, parameterized <code>view</code>s, HTTP/2 <code>u24be</code> streaming <code>frame</code> codecs, <code>Cursor</code> + varint decoding, <code>sealed</code> HMAC auth, and 4 formal safety/liveness traps with <code>verifyWasm</code> counterexample feedback on retry.
        Across both Frontier vendors (n=${hardPooledBase.length}), Verin cut completion tokens by <strong>${pctDeltaStr(avgField(hardPooledBase, "outputTokens"), avgField(hardPooledTreat, "outputTokens"))}</strong> (Holm p=0.0151) and SLOC by <strong>${pctDeltaStr(avgField(hardPooledBase, "sloc"), avgField(hardPooledTreat, "sloc"))}</strong> (Holm p=0.0000). On <code>hard-trap-two-man-launch</code>, <code>verifyWasm</code> caught a subtle 3-step livelock cycle on Attempt 1 and guided both Claude Sonnet and OpenAI Codex to an exhaustive proof on Attempt 2.
      </p>
      <div class="corpus-table-wrap">
        <table class="corpus-table">
          <thead>
            <tr>
              <th>Model (Tier-2 Hard)</th>
              <th>pass@1 (TS &rarr; Verin)</th>
              <th>Verin pass@2</th>
              <th>Safety Catch</th>
              <th>Output Tokens</th>
              <th>SLOC</th>
              <th>Raw Data</th>
            </tr>
          </thead>
          <tbody>
            ${hardModelRowsHtml}
            <tr style="background:var(--surface-2);font-weight:600">
              <td>Pooled Frontier Hard (n=${hardPooledBase.length})</td>
              <td>${avgField(hardPooledBase, "passAt1").toFixed(1)}% &rarr; ${avgField(hardPooledTreat, "passAt1").toFixed(1)}%</td>
              <td>${avgField(hardPooledTreat, "passAt2").toFixed(1)}%</td>
              <td>${avgField(hardPooledTreat, "safetyCatchRate").toFixed(1)}%</td>
              <td>${avgField(hardPooledBase, "outputTokens").toFixed(0)} &rarr; ${avgField(hardPooledTreat, "outputTokens").toFixed(0)} <span class="badge-fast">${pctDeltaStr(avgField(hardPooledBase, "outputTokens"), avgField(hardPooledTreat, "outputTokens"))}</span></td>
              <td>${avgField(hardPooledBase, "sloc").toFixed(1)} &rarr; ${avgField(hardPooledTreat, "sloc").toFixed(1)} <span class="badge-fast">${pctDeltaStr(avgField(hardPooledBase, "sloc"), avgField(hardPooledTreat, "sloc"))}</span></td>
              <td><a href="https://github.com/visionik/verin/blob/main/evals/tasks-hard.ts" target="_blank" rel="noopener" style="font-family:var(--font-mono);font-size:0.78rem">Suite &#x2197;</a></td>
            </tr>
          </tbody>
        </table>
      </div>
      <p style="color:var(--ink-soft);margin:0.85rem 0 0;font-size:0.86rem">
        <strong>Honest notes:</strong> Claude Sonnet reached <strong>100.0% pass@2 (16/16)</strong> and was certified <code>ACCRETIVE</code> (-38.3% output tokens p=0.0137, -67.3% SLOC Holm p=0.0000). OpenAI Codex reached <strong>93.8% pass@2 (15/16)</strong> with 1 miss on <code>hard-h2-u24-frame</code> (calling <code>bytes.fromHex</code> instead of <code>bytes.hex.decode</code>; a zero-token host hint has since been added).
      </p>
    </div>`
    : "";

    const abSectionHtml =
  evalBase && evalModels[0]
    ? (() => {
        const v0 = evalBase.treatObs;
        const v1 = evalModels[0].data.treatObs;
        return `<div class="card" style="padding:1.5rem;margin-top:2rem">
      <div class="section-eyebrow">Controlled @deft/accretive Primer Evolution (1,480 &rarr; 1,207 tokens)</div>
      <h2 style="margin:0.25rem 0 0.5rem;font-size:1.35rem">Baseline Primer &rarr; Compact Primer v2 + Zero-Token Reflex Hints</h2>
      <p style="color:var(--ink-soft);margin:0 0 1rem;font-size:0.95rem">
        Two Accretive bet iterations on <code>src/skill.ts</code> plus zero-prompt-cost reflex hints in <code>src/host.ts</code> &amp; <code>src/lexer.ts</code> fixed <code>map(fs.read(.))</code>, clarified <code>repeat</code> (state-only) vs bounded <code>for</code> loops, documented <code>fs.read(.)</code> fields, and cut primer size from 1,498 to <strong>1,207 approx tokens</strong>. Across all 3 models (n=48 paired tasks), <code>compact_primer_v2</code> cut <code>totalTokens</code> by <strong>-19.3%</strong> (Holm p=0.0206), lifted pooled <code>pass@1</code> from 81.3% to <strong>95.8%</strong> (matching TypeScript), and lifted pooled <code>pass@2</code> to <strong>100.0% (48/48)</strong>. On Claude Sonnet (n=16 baseline &rarr; v2):
      </p>
      <div class="corpus-table-wrap">
        <table class="corpus-table">
          <thead><tr><th>Metric (Claude Sonnet n=16)</th><th>Initial Baseline</th><th>Compact Primer v2 (1,207 tok)</th><th>Delta</th></tr></thead>
          <tbody>
            <tr><td><strong>pass@1</strong></td><td>${avgField(v0, "passAt1").toFixed(1)}%</td><td><strong>${avgField(v1, "passAt1").toFixed(1)}%</strong></td><td><span class="badge-fast">+${(avgField(v1, "passAt1") - avgField(v0, "passAt1")).toFixed(1)} pp</span></td></tr>
            <tr><td><strong>pass@2</strong></td><td>${avgField(v0, "passAt2").toFixed(1)}%</td><td><strong>${avgField(v1, "passAt2").toFixed(1)}%</strong></td><td><span class="badge-fast">+${(avgField(v1, "passAt2") - avgField(v0, "passAt2")).toFixed(1)} pp</span></td></tr>
            <tr><td><strong>outputTokens</strong></td><td>${avgField(v0, "outputTokens").toFixed(1)}</td><td><strong>${avgField(v1, "outputTokens").toFixed(1)}</strong></td><td><span class="badge-fast">${pctDeltaStr(avgField(v0, "outputTokens"), avgField(v1, "outputTokens"))}</span></td></tr>
            <tr><td><strong>totalTokens</strong></td><td>${avgField(v0, "totalTokens").toFixed(1)}</td><td><strong>${avgField(v1, "totalTokens").toFixed(1)}</strong></td><td><span class="badge-fast">${pctDeltaStr(avgField(v0, "totalTokens"), avgField(v1, "totalTokens"))}</span></td></tr>
          </tbody>
        </table>
      </div>
    </div>`;
      })()
    : "";

const evalsHtml = pageShell({
  title: `Can AI Agents Write Verin? (Agent Evals) | Verin`,
  description: `Reproducible multi-vendor AI agent benchmarks across Anthropic Claude, OpenAI Codex, and xAI Grok 4.7: Code-Mode vs Raw MCP, Code-Mode vs Native Bash/Python, and Cold-Start Coding vs TypeScript.`,
  active: "evals",
  canonicalPath: "/evals",
  body: `
<section class="section" style="padding:2.5rem 0 4rem;border-bottom:none">
  <div class="container">
    <div class="section-eyebrow">Agent Evals &middot; Reproducible Multi-Vendor Evidence (Anthropic &middot; OpenAI &middot; xAI)</div>
    <h1 class="section-title" style="margin-bottom:0.5rem">Can AI Agents Write Verin?</h1>
    <p class="section-lead" style="margin-bottom:1.25rem">
      <strong>Short answer: Yes, AI agents write Verin with 100% accuracy, and Verin Code-Mode crushes standard MCP tools (3x to 29x cheaper). Against normal unrestricted bash/Python agents, it beats Claude Code across the board, ties Codex on turns, and trades some speed on Grok 4.7 in exchange for strict 8 KB read-only WASM sandboxing.</strong> All results below come from automated paired benchmarks with raw JSON transcripts linked in the repo.
    </p>

    <div class="card" style="padding:1.35rem 1.5rem;margin-bottom:1.5rem;border-color:rgba(52,211,153,0.45);background:linear-gradient(135deg,rgba(16,185,129,0.08),rgba(56,189,248,0.04))">
      <div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:0.5rem;margin-bottom:0.65rem">
        <span class="section-eyebrow" style="margin:0;color:var(--accent)">TL;DR Executive Summary</span>
        <span style="font-size:0.82rem;color:var(--ink-soft)">Jump to: <a href="#codemode">Code-Mode vs MCP</a> &middot; <a href="#native">vs Native Bash</a> &middot; <a href="#coding">vs TypeScript</a> &middot; <a href="#hard">Hard Suite</a></span>
      </div>
      <ul style="margin:0;padding-left:1.2rem;line-height:1.65;font-size:0.95rem">
        <li><strong>Can AI agents write Verin reliably? <span class="badge-fast">YES</span></strong> &nbsp;<strong>32 / 32 (100%)</strong> on Code-Mode tasks across 3 vendors (4 models), and <strong>100% <code>pass@2</code> (48 / 48)</strong> cold-start vs. TypeScript (<strong>95.8% <code>pass@1</code></strong>, <strong>100%</strong> on Sonnet &amp; Codex) with <strong>46% to 62% fewer lines of code</strong>.</li>
        <li><strong>Faster &amp; cheaper than standard file-reading MCP? <span class="badge-fast">YES</span></strong> &nbsp;<strong>32 / 32 (100%)</strong> vs. <strong>27 / 32 (84%)</strong> accuracy, <strong>57% to 81% fewer turns</strong>, up to <strong>88% fewer context tokens</strong>, and <strong>3.3x to 28.7x lower cost</strong>.</li>
        <li><strong>Faster &amp; cheaper than normal bash/Python agents? <span class="badge-fast">YES ON CLAUDE · MIXED ON OTHERS</span></strong> &nbsp;Tied at <strong>24 / 24 (100%)</strong> accuracy across Sonnet, Codex, and Grok 4.7. Beat normal Claude Code on <strong>tokens (-67%), cost (-44%), and speed (-11%)</strong>; tied Codex on turns (2.25 vs. 2.25); slower than native Python on Grok 4.7 (54s vs. 19s) while enforcing strict read-only WASM sandboxing everywhere.</li>
      </ul>
    </div>

    <div class="grid-4" style="margin-bottom:2rem">
      <div class="kpi-card">
        <div class="kpi-card-top">
          <span class="kpi-label">Code-Mode Accuracy</span>
          <span class="badge-fast">100%</span>
        </div>
        <div class="kpi-val" style="color:var(--ok)">32 / 32</div>
        <div class="kpi-sub">Sonnet, Codex, Grok 4.7 &amp; Haiku &middot; vs 27/32 Raw MCP &middot; 3x to 29x cheaper</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-card-top">
          <span class="kpi-label">vs. Native Claude Code</span>
          <span class="badge-fast">WASM</span>
        </div>
        <div class="kpi-val" style="color:var(--ok)">-44% USD</div>
        <div class="kpi-sub">-67% tokens (Holm p=0.0024) &middot; -11% faster &middot; 8 KB read-only sandbox</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-card-top">
          <span class="kpi-label">Cold-Start pass@2</span>
          <span class="badge-fast">vs TS</span>
        </div>
        <div class="kpi-val" style="color:var(--ok)">${avgField(pooledTreat, "passAt2").toFixed(0)}%</div>
        <div class="kpi-sub">48/48 passing &middot; ${avgField(pooledTreat, "passAt1").toFixed(1)}% pass@1 (100% Sonnet &amp; Codex)</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-card-top">
          <span class="kpi-label">Code Compression</span>
          <span class="badge-fast">SLOC</span>
        </div>
        <div class="kpi-val" style="color:var(--ok)">${pctDeltaStr(avgField(pooledBase, "sloc"), avgField(pooledTreat, "sloc"))}</div>
        <div class="kpi-sub">${pctDeltaStr(avgField(pooledBase, "outputTokens"), avgField(pooledTreat, "outputTokens"))} output tokens (-38% / -62% SLOC on Hard Suite)</div>
      </div>
    </div>

    ${codeModeSectionHtml}

    <div id="coding" style="margin-top:2.25rem">
      <div class="section-eyebrow">Cold-Start Coding Eval (n=${pooledBase.length} Paired Tasks Across ${evalModels.length} Models)</div>
      <h2 style="font-size:1.35rem;margin:0.25rem 0 0.75rem">Verin vs. TypeScript: Per-Model Results (16 Paired Tasks Each)</h2>
      <p style="color:var(--ink-soft);margin:0 0 1rem;font-size:0.95rem">
        Both TypeScript and Verin run in isolated <code>/tmp</code> sandboxes with zero repo access and receive Attempt 1 (<code>pass@1</code>) plus at most 1 deterministic compiler/test retry (<code>pass@2</code>) using only the compact <code>verin skill</code> primer.
      </p>
      <div class="corpus-table-wrap">
        <table class="corpus-table">
          <thead>
            <tr>
              <th>Model</th>
              <th>pass@1 (TS &rarr; Verin)</th>
              <th>Verin pass@2</th>
              <th>Safety Catch</th>
              <th>Output Tokens</th>
              <th>SLOC</th>
              <th>Raw Data</th>
            </tr>
          </thead>
          <tbody>
            ${modelRowsHtml}
            <tr style="background:var(--surface-2);font-weight:600">
              <td>Pooled All 3 Models (n=${pooledBase.length})</td>
              <td>${avgField(pooledBase, "passAt1").toFixed(1)}% &rarr; ${avgField(pooledTreat, "passAt1").toFixed(1)}%</td>
              <td>${avgField(pooledTreat, "passAt2").toFixed(1)}%</td>
              <td>${avgField(pooledTreat, "safetyCatchRate").toFixed(1)}%</td>
              <td>${avgField(pooledBase, "outputTokens").toFixed(0)} &rarr; ${avgField(pooledTreat, "outputTokens").toFixed(0)} (${pctDeltaStr(avgField(pooledBase, "outputTokens"), avgField(pooledTreat, "outputTokens"))})</td>
              <td>${avgField(pooledBase, "sloc").toFixed(1)} &rarr; ${avgField(pooledTreat, "sloc").toFixed(1)} <span class="badge-fast">${pctDeltaStr(avgField(pooledBase, "sloc"), avgField(pooledTreat, "sloc"))}</span></td>
              <td><a href="https://github.com/visionik/verin/blob/main/evals/README.md" target="_blank" rel="noopener" style="font-family:var(--font-mono);font-size:0.78rem">README &#x2197;</a></td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>

    <h2 style="font-size:1.35rem;margin:2rem 0 0.75rem">Breakdown by Domain (Pooled Across All 3 Models)</h2>
    <div class="corpus-table-wrap">
      <table class="corpus-table">
        <thead>
          <tr>
            <th>Domain</th>
            <th>pass@1 (TS &rarr; Verin)</th>
            <th>Verin pass@2</th>
            <th>Output Tokens</th>
            <th>SLOC</th>
          </tr>
        </thead>
        <tbody>
          ${catRowsHtml}
        </tbody>
      </table>
    </div>

    ${multiTurnSectionHtml}

    <div id="hard">${hardSectionHtml}</div>

    ${abSectionHtml}

    <div class="card" style="padding:1.5rem;margin-top:2rem">
      <h2 style="margin:0 0 0.5rem;font-size:1.25rem">Honest Tradeoffs &amp; Reproduction</h2>
      <ul style="margin:0 0 1rem;padding-left:1.25rem;color:var(--ink-soft);line-height:1.65">
        <li><strong>Single-turn totalTokens overhead:</strong> On isolated one-shot prompts, Verin pays a one-time 1,207-token <code>verin skill</code> prompt cost (+24.2% pooled totalTokens; +13.8% on Frontier Sonnet + Codex, Holm p=0.1089). In multi-turn cached agent sessions, the primer is cached once and amortized while output-token (-17.3% pooled v1, -38.1% pooled Frontier Tier-2 Hard) and SLOC (-46.1% v1, -62.4% Tier-2 Hard) savings compound.</li>
        <li><strong>Small models:</strong> On <code>claude/haiku</code>, cold-start <code>pass@1</code> reached 87.5% (14/16 vs 93.8% TS) and recovered to <strong>100.0% (16/16) on <code>pass@2</code></strong> with 1 safety-check miss (93.8% safetyCatchRate).</li>
        <li><strong>Frontier models (Sonnet + Codex, n=32 across all 4 domains):</strong> <strong>100.0% <code>pass@1</code> (32/32, beating TypeScript 96.9%)</strong>, <strong>100.0% <code>pass@2</code></strong>, <strong>100.0% <code>safetyCatchRate</code></strong>, <strong>-22.5% output tokens</strong>, and <strong>-43.6% SLOC</strong> (Holm p=0.0109).</li>
      </ul>
      <pre style="margin:0;padding:0.9rem 1rem;background:var(--code-bg);border-radius:10px;overflow-x:auto;font-size:0.84rem"><code># Verify all 32 graders deterministically (v1 + Tier-2 Hard: 64 golden solutions + 64 negative checks)
node evals/run.ts --verify-graders --suite all

# Re-run the paired eval on your own model (v1 or Tier-2 Hard)
node evals/run.ts --provider claude --model sonnet --concurrency 4
node evals/run.ts --suite hard --provider claude --model sonnet --concurrency 4
node evals/run.ts --suite hard --provider codex  --model default --concurrency 3</code></pre>
    </div>
  </div>
</section>
`,
});
writeFileSync(join(DIST, "evals.html"), evalsHtml, "utf8");

// 9b. Generate Markdown mirrors (.md), /llms.txt, and /llms-full.txt for AI agents & Accept: text/markdown
mkdirSync(join(DIST, "docs"), { recursive: true });
const rawDocsById = new Map<string, string>();
for (const d of docsData) {
  const rawMd = readFileSync(join(DOCS, d.file), "utf8");
  rawDocsById.set(d.id, rawMd);
  writeFileSync(join(DIST, "docs", `${d.id}.md`), rawMd, "utf8");
}
if (rawDocsById.has("faq")) {
  writeFileSync(join(DIST, "faq.md"), rawDocsById.get("faq")!, "utf8");
}

// Compute per-language corpus stats for corpus.md & index.md
const geoMean = (vals: number[]) =>
  vals.length > 0 ? Math.exp(vals.reduce((a, v) => a + Math.log(v), 0) / vals.length) : 0;
const llvmGeomeanAll = geoMean(ratios).toFixed(2);
const langOrderMd = ["Python", "TypeScript", "JavaScript", "Go", "Rust", "C"];
const langTableRowsMd = langOrderMd
  .map((lang) => {
    const sub = corpusLibs.filter((r) => r.og_lang === lang && r.llvm_us > 0);
    if (sub.length === 0) return null;
    const subRatios = sub.map((r) => r.og_us / r.llvm_us);
    const wins = subRatios.filter((v) => v >= 1.0).length;
    const gm = geoMean(subRatios).toFixed(2);
    const top = [...sub]
      .sort((a, b) => b.og_us / b.llvm_us - a.og_us / a.llvm_us)
      .slice(0, 3)
      .map((r) => `\`${r.slug}\` ${(r.og_us / r.llvm_us).toFixed(2)}x`)
      .join(", ");
    return `| ${lang} | ${sub.length} | ${wins} / ${sub.length} | ${gm}x | ${top} |`;
  })
  .filter(Boolean)
  .join("\n");

const indexMd = `# Verin

> Software AI agents can write, and humans can actually trust. Capability-sandboxed WebAssembly, JSON-snapshot durability, built-in formal model checking, and Full-LTO LLVM Native speed with zero npm runtime dependencies.

- Website: https://verin-lang.org
- Repository: https://github.com/visionik/verin
- npm: https://www.npmjs.com/package/verin-lang (MIT License, Node 22+, zero runtime dependencies)
- LLM Index: https://verin-lang.org/llms.txt (full docs bundle: https://verin-lang.org/llms-full.txt)

## Key Measured Results

- **${corpusSummary.count}-Library Polyglot Corpus (${langBreakdownStr}):** ${corpusSummary.totalOgSloc.toLocaleString()} -> ${corpusSummary.totalStSloc.toLocaleString()} SLOC (${corpusSummary.slocPct}%), cyclomatic complexity ${corpusSummary.ccPct}%.
- **LLVM Native Performance (not bare-metal):** Faster than upstream on **${corpusSummary.beatV8} / ${corpusSummary.count} (${((corpusSummary.beatV8 / corpusSummary.count) * 100).toFixed(1)}%)** libraries (median **${corpusSummary.medRatio}x**, geomean **${llvmGeomeanAll}x**, up to **${corpusSummary.maxLlvmRatio}x**), while enforcing fuel metering, bounds safety without a GC or borrow checker, capability sandboxing, durable rollback, and formal verification.
- **Sandboxed WebAssembly:** Avg **${corpusSummary.avgWasmKb} KB** \`.wasm\` (zero C toolchain, faster than upstream on ${corpusSummary.beatOgWasm}/${corpusSummary.count}, median ${corpusSummary.medWasmRatio}x vs OG in Node due to JS-to-WASM marshaling and fuel metering).
- **Agent Evals (3 Vendors, 4 Frontier Models):** **32 / 32 (100%)** Code-Mode accuracy vs 27/32 Raw MCP (3.3x to 28.7x cheaper); beats native Claude Code Bash/Python across every metric (-67.1% context tokens, -43.9% USD, -10.6% wall time); **100% pass@2** (95.8% pass@1, 100% on Sonnet & Codex) vs TypeScript with -46.1% shorter code.

## Quick Start

### CLI / Standalone
\`\`\`bash
npm i -g verin-lang && verin skill
\`\`\`

### Claude Code Plugin
\`\`\`
/plugin install verin --marketplace visionik/verin
\`\`\`
(Or two-step: \`/plugin marketplace add visionik/verin\` then \`/plugin install verin@verin\`.)

### xAI Grok Build Plugin
\`\`\`bash
grok plugin marketplace add visionik/verin && grok plugin install verin@verin --trust
\`\`\`

### Pi (pi.dev) Native Extension (In-Process WASM, Zero MCP)
\`\`\`bash
pi install npm:verin-lang
\`\`\`

### MCP / OpenAI Codex (No Global Install)
\`\`\`bash
npx -y verin-lang mcp --stdio --caps fs:ro
\`\`\`

## Nine Core Properties

1. **Strict Sandboxing:** Explicit file-level \`use fs\` capabilities and monotonic \`policy\` budgets enforced at the WebAssembly boundary before the first instruction runs.
2. **Real Durability:** Explicit statechart variables persisted as inspectable JSON snapshots plus atomic \`transact\` and LIFO \`unwind\` rollback on failure.
3. **Shorter Code to Review:** Pipelines (\`|\`), pattern matching, bounded loops, and statecharts cut real libraries by ${corpusSummary.slocPct}% SLOC.
4. **Multiple Targets, Honest Tradeoffs:** ~${corpusSummary.avgWasmKb} KB sandboxed \`.wasm\` (zero C toolchain), ~${corpusSummary.avgNativeKb} KB Full-LTO LLVM Native binaries with \`--arch portable\` SIMD multi-versioning & Auto-PGO, and verified portable GPU shaders (WGSL/NVPTX/AMDGPU).
5. **Model Checking & Formal Exports:** Built-in BFS \`verifyWasm\` on the compiled \`.wasm\` binary with shortest counterexamples, plus 1:1 export to Lean 4, TLA+, and Z3.
6. **Auditable by Humans:** Auto-generated Mermaid state diagrams, RFC-style ASCII packet layouts from declarative \`frame\`/\`grammar\` codecs, concise unit interfaces (\`verin doc --interface\`), and embedded binary capability manifests.
7. **Light-OOP, Payload Enums & Generics \`[T]\`:** Encapsulated \`object\`/\`struct\` modules (\`readonly\`/\`private\`, \`var self\`, \`interface\`/\`impl\`), algebraic payload \`enum\`s with exhaustive \`match\`, and zero-cost bracket-free generics \`[T]\` with const size parameters.
8. **Race-Free Concurrency & Placement:** Compile-time disjointness proofs for \`parallel for\`, deterministic top-to-bottom \`priority { ... }\` selection, zero-copy \`emit\` ownership transfer, and \`flow\` pipelines (\`A >> B >> C\`) with \`place { ... }\`.
9. **Verified GPU Kernels, Fusion & Pure-Verin Stdlib:** Portable \`kernel fn\` / \`kernel(tile: WxH)\` with \`shared\` + \`gpu.barrier()\` checked by 3 compile-time proofs, automatic \`gpu.batch\` kernel fusion & Auto-SoA, and single-source \`packages/std/\` (\`crypto\`, \`linalg\`, \`encoding\`, \`glob\`, \`ip\`, \`data\`).

## Pages (Markdown Available via \`Accept: text/markdown\` or \`.md\` Suffix)

- [Interactive Notebook Tutorial](https://verin-lang.org/tutorial.md)
- [v0.9.0 Light-OOP, Generics, Concurrency & GPU](https://verin-lang.org/docs/v09-features.md)
- [Agent Primer (SKILL.md)](https://verin-lang.org/docs/agent-primer.md)
- [Can AI Agents Write Verin? (Agent Evals)](https://verin-lang.org/evals.md)
- [${corpusSummary.count}-Port Benchmark Corpus](https://verin-lang.org/corpus.md)
- [Frequently Asked Questions](https://verin-lang.org/faq.md)
- [Documentation Index](https://verin-lang.org/docs.md)
- [Browser Playground](https://verin-lang.org/playground.md)
- [Live Server Stats](https://verin-lang.org/stats.md)
`;
writeFileSync(join(DIST, "index.md"), indexMd, "utf8");

const cmRowsMd = cmModels
  .map((m) => {
    const r = m.data.summary?.rawMcp ?? {};
    const v = m.data.summary?.verinCodeMode ?? {};
    const n = m.data.summary?.tasks ?? 8;
    const costX = v.totalCostUsd > 0 ? `${(r.totalCostUsd / v.totalCostUsd).toFixed(1)}x cheaper` : "";
    return `| ${m.label} | ${r.passed}/${n} -> **${v.passed}/${n}** | ${Number(r.meanTurns).toFixed(2)} -> **${Number(v.meanTurns).toFixed(2)}** | ${(Number(r.totalContextTokens) / 1000).toFixed(1)}k -> **${(Number(v.totalContextTokens) / 1000).toFixed(1)}k** | $${Number(r.totalCostUsd).toFixed(4)} -> **$${Number(v.totalCostUsd).toFixed(4)}** (${costX}) | ${(Number(r.meanWallMs) / 1000).toFixed(1)}s -> **${(Number(v.meanWallMs) / 1000).toFixed(1)}s** |`;
  })
  .join("\n");

const nativeRowsMd = nativeVsVerinModels
  .map((m) => {
    const sn = m.data.summary?.native ?? {};
    const sv = m.data.summary?.verinCodeMode ?? {};
    const n = m.data.summary?.tasks ?? 8;
    const ctxPct = sn.totalContextTokens > 0 ? `${(((sv.totalContextTokens - sn.totalContextTokens) / sn.totalContextTokens) * 100).toFixed(1)}%` : "0%";
    const costPct = sn.totalCostUsd > 0 ? `${(((sv.totalCostUsd - sn.totalCostUsd) / sn.totalCostUsd) * 100).toFixed(1)}%` : "0%";
    const wallPct = sn.meanWallMs > 0 ? `${(((sv.meanWallMs - sn.meanWallMs) / sn.meanWallMs) * 100).toFixed(1)}%` : "0%";
    return `| ${m.label} | ${sn.passed}/${n} vs **${sv.passed}/${n}** | ${Number(sn.meanTurns).toFixed(2)} vs **${Number(sv.meanTurns).toFixed(2)}** | ${(Number(sn.totalContextTokens) / 1000).toFixed(1)}k vs **${(Number(sv.totalContextTokens) / 1000).toFixed(1)}k** (${ctxPct}) | $${Number(sn.totalCostUsd).toFixed(4)} vs **$${Number(sv.totalCostUsd).toFixed(4)}** (${costPct}) | ${(Number(sn.meanWallMs) / 1000).toFixed(1)}s vs **${(Number(sv.meanWallMs) / 1000).toFixed(1)}s** (${wallPct}) |`;
  })
  .join("\n");

const evalsMd = `# Can AI Agents Write Verin? (Agent Evals)

> Short answer: **Yes.** Across 80+ automated paired tasks on Claude, OpenAI Codex, and xAI Grok, frontier models write Verin reliably cold-start (**100% pass@2**, **95.8% pass@1**, **-46.1% shorter code** than TypeScript), achieve **32/32 (100%)** in sandboxed Verin Code-Mode vs **27/32** for Raw MCP (3.3x to 28.7x cheaper), and beat normal unsandboxed Claude Code Bash/Python on tokens (-67.1%), cost (-43.9%), and speed (-10.6%).

- HTML page: https://verin-lang.org/evals
- Raw JSON transcripts & ledger: https://github.com/visionik/verin/tree/main/evals

## TL;DR Executive Summary

1. **Can AI agents write Verin reliably?** **YES:** 100% pass@2 (48/48 passing), 95.8% pass@1 (100% on Claude Sonnet & OpenAI Codex) with -46.1% fewer lines of code and -17.3% fewer output tokens than TypeScript (-38.1% output tokens / -62.4% SLOC on the Tier-2 Hard Suite).
2. **Is Verin Code-Mode faster and cheaper than Raw MCP?** **YES:** 32/32 (100%) accuracy vs 27/32 for Raw MCP across 3 vendors and 4 models, cutting tool turns by 57% to 81%, context tokens by up to 96%, and real USD cost by 3.3x to 28.7x.
3. **Is Verin Code-Mode faster and cheaper than native OS Bash/Python agents?** **YES ON CLAUDE, MIXED ON OTHERS:** Beats native Claude Code across every metric (-67.1% context tokens Holm p=0.0024, -43.9% USD, -10.6% faster); ties OpenAI Codex on turns (2.25 vs 2.25); uses fewer context tokens on xAI Grok 4.7 while native Python is faster on wall time, with Verin enforcing an 8 KB read-only WASM sandbox.

## 1. Sandboxed Verin Code-Mode vs. Raw MCP (3 Vendors, 4 Models, 32 Paired Runs)

| Model | Accuracy (Raw -> Verin) | Mean Turns | Context Tokens | Total Cost (USD) | Mean Wall Time |
| :--- | :---: | :---: | :---: | :---: | :---: |
${cmRowsMd}

## 2. Sandboxed Verin Code-Mode vs. Unsandboxed Native Agent (Bash / Python / Grep, 24 Paired Runs)

| Vendor / Model | Accuracy (Native vs Verin) | Mean Turns | Context Tokens | Total Cost (USD) | Mean Wall Time |
| :--- | :---: | :---: | :---: | :---: | :---: |
${nativeRowsMd}

## 3. Cold-Start Verin vs. TypeScript (n=48 Paired Tasks)

- **Overall pass@1:** 95.8% (100% on Claude Sonnet 4.6 and OpenAI Codex; 87.5% on Claude Haiku 4.5).
- **Overall pass@2:** **100.0% (48/48)** after compiler diagnostic feedback.
- **Conciseness:** **-46.1% SLOC** and **-17.3% output tokens** on v1; **-62.4% SLOC** and **-38.1% output tokens** on the Tier-2 Hard Suite (protocols, binary framing, durable rollback, formal invariants).
- **Multi-turn cached sessions (Claude Sonnet, 16 paired turns):** 93.8% pass@1 (vs 87.5% TS), 100% pass@2, -51.1% output tokens (Holm p=0.0334), -67.4% SLOC, -38.8% billed USD.
`;
writeFileSync(join(DIST, "evals.md"), evalsMd, "utf8");

const corpusMd = `# Verin ${corpusSummary.count}-Library Polyglot Benchmark Corpus

> Empirical comparison of ${corpusSummary.count} parity-tested open-source libraries across 6 languages (${langBreakdownStr}) ported to Verin and measured in \`corpus/benchmarks.sqlite\`.

- Interactive table & side-by-side source viewer: https://verin-lang.org/corpus
- Full machine-readable dataset (JSON): https://verin-lang.org/corpus-data.json

## Summary Metrics (n=${corpusSummary.count})

| Metric | Measured Result |
| :--- | :--- |
| Source lines (SLOC) | ${corpusSummary.totalOgSloc.toLocaleString()} -> ${corpusSummary.totalStSloc.toLocaleString()} (**${corpusSummary.slocPct}%**) |
| Cyclomatic complexity | ${totalOgCc.toLocaleString()} -> ${totalStCc.toLocaleString()} (**${corpusSummary.ccPct}%**) |
| Sandboxed \`.wasm\` size | **${corpusSummary.avgWasmKb} KB** avg |
| LLVM Native binary size | **${corpusSummary.avgNativeKb} KB** avg |
| Verin LLVM Native vs OG | Faster on **${corpusSummary.beatV8} / ${corpusSummary.count} (${((corpusSummary.beatV8 / corpusSummary.count) * 100).toFixed(1)}%)** (median **${corpusSummary.medRatio}x**, geomean **${llvmGeomeanAll}x**, up to **${corpusSummary.maxLlvmRatio}x**) |
| Verin WASM (\`i64\`) vs OG | Faster on **${corpusSummary.beatOgWasm} / ${corpusSummary.count}** (median **${corpusSummary.medWasmRatio}x**, max **${corpusSummary.maxWasmRatio}x**; pays JS-to-WASM marshaling + fuel metering in Node) |

> **Why these speed numbers matter (not bare-metal benchmarking):** Verin beats ${((corpusSummary.beatV8 / corpusSummary.count) * 100).toFixed(1)}% of bare upstream libraries *while* enforcing deterministic fuel metering, memory and bounds safety without a GC or borrow checker, capability sandboxing, durable JSON snapshots with \`transact\`/\`unwind\` rollback, and model-checkable statecharts, all in ${corpusSummary.slocPct}% fewer lines of code.

## Breakdown by Upstream Language

| Original Language | Libraries | LLVM Faster | LLVM Geomean vs OG | Top Standouts |
| :--- | :---: | :---: | :---: | :--- |
${langTableRowsMd}
`;
writeFileSync(join(DIST, "corpus.md"), corpusMd, "utf8");

const docsIndexMd = `# Verin Documentation

> Complete language, runtime, security, protocol, and interop documentation for Verin. Every guide is available as HTML or Markdown (append \`.md\` or send \`Accept: text/markdown\`).

${docsData.map((d) => `- [${d.title}](https://verin-lang.org/docs/${d.id}.md) (${d.group})`).join("\n")}
`;
writeFileSync(join(DIST, "docs.md"), docsIndexMd, "utf8");

const playgroundMd = `# Verin Interactive Browser Playground

> Compile \`.verin\` to WebAssembly, step statecharts and virtual timers, inspect live execution traces and variable diffs, simulate crash-and-restore JSON snapshots, and run built-in BFS formal model checking (\`verifyWasm\`) 100% client-side in your browser.

- Live Playground: https://verin-lang.org/playground
- Agent Primer (syntax reference): https://verin-lang.org/docs/agent-primer.md

## Local CLI Equivalents

\`\`\`bash
npm i -g verin-lang
verin run file.verin            # Run in capability-sandboxed WASM VM
verin verify file.verin --explain # BFS safety & liveness proof with counterexample trace
verin trace file.verin          # Per-step state transitions and variable diffs
verin compile file.verin --target native -o ./app # Full-LTO LLVM Native binary
\`\`\`
`;
writeFileSync(join(DIST, "playground.md"), playgroundMd, "utf8");

const tutorialMd = `# Verin Interactive Notebook Tutorial

> Step-by-step Jupyter-style interactive WebAssembly notebook running 100% client-side in your browser at https://verin-lang.org/tutorial.

## Chapters

0. **Welcome: What is Verin?** (\`/tutorial#intro\`): Why Verin exists, its core capabilities, live benchmark/compression charts from the ${corpusSummary.count}-library corpus, and quick comparison table.
1. **Hello, World & Code Mode** (\`/tutorial#code-mode\`): PTY output (\`use pty\`, \`pty.writeln\`), variables & Verin's 5 Laws, \`fn\`/\`pure fn\` & data pipelines (\`|\`), bounded loops & pattern \`match\`.
2. **The Standard Library** (\`/tutorial#stdlib\`): Single-source \`packages/std/\` (\`str.*\`, \`path.*\`, \`glob.match\`, \`encoding\`, \`bytes.crc32\`, \`json.decode\`, \`data.csv\`, pure-Verin \`crypto.*\` & \`ip.cidr.has\`).
3. **CLI Tools & Capability Sandboxing** (\`/tutorial#cli-sandbox\`): Typed \`input\` args, \`use fs\`, monotonic \`policy\` budgets (\`under\`), \`try\` error handling & inline \`test\` blocks.
4. **Protocols, Binary Frames & Parsers** (\`/tutorial#protocols-parsers\`): Zero-copy \`frame\` wire codecs, declarative \`grammar\` parsers, and exhaustive \`protocol\` contracts.
5. **Light-OOP, Payload Enums & Generics** (\`/tutorial#light-oop-generics\`): Clean \`object\`/\`interface\`/\`impl\` encapsulation + \`///\` docgen, algebraic payload \`enum\`s with exhaustive \`match\`, and zero-cost bracket-free generics \`[T]\` + const sizes.
6. **State Machines, Invariants & Verification** (\`/tutorial#statecharts-formal\`): Interactive \`state\`/\`->\` stepping, durable \`var\` JSON snapshots, \`view\`s, virtual timers, \`invariant\`/\`eventually\` BFS + Lean 4 / TLA+ / Z3 export, \`transact\`+\`unwind\` LIFO rollback, and full Harel / W3C SCXML compound statecharts with \`history\`, \`raise\`, and \`on err.*\` wildcards (100% of ported W3C SCXML tests passing).
7. **Actors, Flows & Race-Free Concurrency** (\`/tutorial#actors-flows-concurrency\`): Multi-machine \`flow\` pipelines (\`A >> B >> C\`, \`place { ... }\`), deterministic \`priority { ... }\` selection, and race-free \`parallel for\`.
8. **SIMD, Comptime & Verified GPU Kernels** (\`/tutorial#simd-gpu-linalg\`): Portable \`f32x4\` SIMD + \`comptime\` \`.rodata\` tables, verified \`kernel fn\` & tiled \`shared\` + \`gpu.barrier()\` emitting WebGPU WGSL / LLVM NVPTX / AMDGPU, kernel fusion inside \`gpu.batch\`, and \`packages/std/linalg.verin\`.
9. **WebAssembly Anywhere (Inline \`wasm { ... }\` -> WASM & LLVM)** (\`/tutorial#wasm-anywhere\`): Embed raw WebAssembly text (\`wasm { ... }\` Tier 1 safe scalar + \`v128\` SIMD and \`unsafe wasm { ... }\` Tier 2 16-byte/cycle \`v128.load\` byte scanner with \`use unsafe.wasm\`) compiled directly to WASM bytecode OR native LLVM IR/machine code via compile-time \`match target\`.
10. **Bitsets, Benchmarks & Production** (\`/tutorial#production-extras\`): Packed \`bitset\` flags, \`bench\` blocks & 2-pass Auto-PGO, \`verin check --fix\`, \`verin doc --interface\`, and native LLVM builds.
`;
writeFileSync(join(DIST, "tutorial.md"), tutorialMd, "utf8");

const statsMd = `# Verin Live Server Telemetry

> \`verin-lang.org\` is served in production by a standalone Full-LTO LLVM Native Verin HTTP/2 (RFC 9113) + HTTP/1.1 server (\`website/native-server.verin\` + \`website/lib/http2.verin\`, paired with the WASM reference server \`website/server.verin\`) running with durable JSON snapshots and scale-to-zero systemd socket activation.

- Live Dashboard (HTML): https://verin-lang.org/stats
- Live Telemetry JSON: https://verin-lang.org/api/stats
- Health Check JSON: https://verin-lang.org/health
- Native Server Source: https://github.com/visionik/verin/blob/main/website/native-server.verin
- WASM Server Source: https://github.com/visionik/verin/blob/main/website/server.verin
- HTTP/2 Codec Source: https://github.com/visionik/verin/blob/main/website/lib/http2.verin
`;
writeFileSync(join(DIST, "stats.md"), statsMd, "utf8");

// Generate /llms.txt (llmstxt.org standard)
const optionalIds = new Set(["whitepaper", "v05-perf", "v06-targets"]);
const primaryDocsLinks = docsData
  .filter((d) => !optionalIds.has(d.id) && d.id !== "faq")
  .map((d) => `- [${d.title}](https://verin-lang.org/docs/${d.id}.md): ${d.group} guide.`)
  .join("\n");
const optionalDocsLinks = docsData
  .filter((d) => optionalIds.has(d.id))
  .map((d) => `- [${d.title}](https://verin-lang.org/docs/${d.id}.md): ${d.group} reference.`)
  .join("\n");

const llmsTxt = `# Verin

> Verin (v${pkgVersion}) is an MIT-licensed, zero-dependency programming language built for AI agents to write and humans to audit. It combines capability-sandboxed WebAssembly execution, JSON-snapshot durability with \`transact\`/\`unwind\` rollback, Light-OOP & bracket-free \`[T]\` generics, race-free concurrency (\`parallel for\`, \`priority\`, \`place\`), built-in BFS formal model checking (plus Lean 4 / TLA+ / Z3 export), Full-LTO LLVM Native compilation with portable SIMD multi-versioning, and formally verified portable GPU kernels (WGSL / NVPTX / AMDGPU).

Any page on \`verin-lang.org\` returns clean Markdown when requested with \`Accept: text/markdown\` or by appending \`.md\` to the URL.

- Install CLI: \`npm i -g verin-lang && verin skill\`
- Claude Code Plugin: \`/plugin install verin --marketplace visionik/verin\`
- xAI Grok Build Plugin: \`grok plugin marketplace add visionik/verin && grok plugin install verin@verin --trust\`
- Pi (\`pi.dev\`) Extension: \`pi install npm:verin-lang\`
- MCP / OpenAI Codex: \`npx -y verin-lang mcp --stdio --caps fs:ro\`

## Core

- [Home Overview](https://verin-lang.org/index.md): Value proposition, verified results, and Quick Start for CLI and coding agents.
- [Interactive Notebook Tutorial](https://verin-lang.org/tutorial.md): 11-chapter (0 to 10) hands-on curriculum from Hello World and Code Mode through stdlib, Docopt CLI, protocols, Light-OOP, generics, Harel/SCXML compound statecharts, multi-machine flows, SIMD, verified GPU kernels, inline WebAssembly Anywhere (\`wasm { ... }\` -> WASM & LLVM), and production bitsets/Auto-PGO.
- [AI Agent Primer (SKILL.md)](https://verin-lang.org/docs/agent-primer.md): Compact (<1,000-token) complete syntax, capability, and stdlib primer for writing Verin reliably on the first try.
- [Can AI Agents Write Verin? (Agent Evals)](https://verin-lang.org/evals.md): Paired benchmarks across Claude Sonnet/Haiku, OpenAI Codex, and xAI Grok 4.7 (Code-Mode vs Raw MCP, vs Native Bash/Python, and Cold-Start vs TypeScript).
- [Frequently Asked Questions](https://verin-lang.org/faq.md): Honest answers on sandboxing, durability, WASM vs LLVM tradeoffs, and production readiness.
- [${corpusSummary.count}-Port Benchmark Corpus](https://verin-lang.org/corpus.md): Summary and per-language benchmarks across 6 languages (full JSON at https://verin-lang.org/corpus-data.json).

## Documentation

${primaryDocsLinks}

## Optional

${optionalDocsLinks}
- [Full Documentation Bundle (llms-full.txt)](https://verin-lang.org/llms-full.txt): Single-fetch concatenation of the overview, Agent Primer, Agent Evals, Corpus summary, FAQ, and core technical guides (excludes the 63 KB academic whitepaper).
- [Interactive Browser Playground](https://verin-lang.org/playground.md): Client-side WASM compiler, trace stepper, and formal verifier.
- [Live Server Stats](https://verin-lang.org/stats.md): Telemetry and source links for \`website/server.verin\`.
`;
writeFileSync(join(DIST, "llms.txt"), llmsTxt, "utf8");

// Generate /llms-full.txt (focused single-fetch bundle of high-signal docs, excluding 63 KB whitepaper)
const fullBundleIds = ["agent-primer", "intro", "v09-features", "faq", "language-spec", "stdlib-interop", "protocols", "security", "architecture", "platform"];
const llmsFullTxt = [
  indexMd.trim(),
  evalsMd.trim(),
  corpusMd.trim(),
  ...fullBundleIds
    .map((id) => rawDocsById.get(id)?.trim())
    .filter((s): s is string => Boolean(s)),
  `# Additional Deep-Dive References\n\n- [Technical Whitepaper](https://verin-lang.org/docs/whitepaper.md)\n- [v0.5 High-Performance Primitives](https://verin-lang.org/docs/v05-perf.md)\n- [v0.6 Targets & Inline WASM SIMD](https://verin-lang.org/docs/v06-targets.md)\n- [v0.7 Services, FFI, Quantifiers & Roc/Elixir](https://verin-lang.org/docs/v07-features.md)\n- [v0.9.0 Light-OOP, Generics, Concurrency & GPU](https://verin-lang.org/docs/v09-features.md)\n- [Full ${corpusSummary.count}-Library Corpus JSON](https://verin-lang.org/corpus-data.json)\n`,
].join("\n\n---\n\n") + "\n";
writeFileSync(join(DIST, "llms-full.txt"), llmsFullTxt, "utf8");

// 10. Favicon, OpenGraph social preview card, robots.txt & sitemap.xml
writeFileSync(
  join(DIST, "favicon.svg"),
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="8" fill="#0e131b"/><text x="16" y="21" text-anchor="middle" font-family="monospace" font-size="14" font-weight="700" fill="#34d399">vn</text></svg>`,
  "utf8",
);
writeFileSync(
  join(DIST, "og-card.svg"),
  `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" viewBox="0 0 1200 630">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#0b111b"/>
      <stop offset="100%" stop-color="#132234"/>
    </linearGradient>
  </defs>
  <rect width="1200" height="630" fill="url(#bg)"/>
  <rect x="64" y="64" width="68" height="68" rx="16" fill="#10252b" stroke="#34d399" stroke-width="2.5"/>
  <text x="98" y="110" text-anchor="middle" font-family="ui-monospace, monospace" font-size="30" font-weight="700" fill="#34d399">vn</text>
  <text x="152" y="111" font-family="system-ui, -apple-system, sans-serif" font-size="38" font-weight="700" fill="#f8fafc">Verin</text>
  <text x="278" y="111" font-family="ui-monospace, monospace" font-size="22" fill="#94a3b8">verin-lang.org</text>
  <text x="64" y="228" font-family="system-ui, -apple-system, sans-serif" font-size="54" font-weight="800" fill="#ffffff">Software AI agents can write,</text>
  <text x="64" y="294" font-family="system-ui, -apple-system, sans-serif" font-size="54" font-weight="800" fill="#34d399">and humans can actually trust.</text>
  <text x="64" y="362" font-family="system-ui, -apple-system, sans-serif" font-size="26" fill="#cbd5e1">Capability-sandboxed WASM &middot; JSON-snapshot durability &middot; Built-in model checking &middot; LLVM Native</text>
  <g transform="translate(64, 428)">
    <rect width="248" height="118" rx="14" fill="#111b2a" stroke="#1e293b" stroke-width="2"/>
    <text x="22" y="54" font-family="ui-monospace, monospace" font-size="34" font-weight="700" fill="#34d399">${corpusSummary.slocPct}%</text>
    <text x="22" y="88" font-family="system-ui, sans-serif" font-size="17" fill="#94a3b8">SLOC across ${corpusSummary.count} OSS ports</text>
  </g>
  <g transform="translate(336, 428)">
    <rect width="248" height="118" rx="14" fill="#111b2a" stroke="#1e293b" stroke-width="2"/>
    <text x="22" y="54" font-family="ui-monospace, monospace" font-size="34" font-weight="700" fill="#60a5fa">${corpusSummary.avgWasmKb} KB</text>
    <text x="22" y="88" font-family="system-ui, sans-serif" font-size="17" fill="#94a3b8">Avg sandboxed .wasm</text>
  </g>
  <g transform="translate(608, 428)">
    <rect width="268" height="118" rx="14" fill="#111b2a" stroke="#1e293b" stroke-width="2"/>
    <text x="22" y="54" font-family="ui-monospace, monospace" font-size="34" font-weight="700" fill="#34d399">${corpusSummary.beatV8}/${corpusSummary.count}</text>
    <text x="22" y="88" font-family="system-ui, sans-serif" font-size="17" fill="#94a3b8">LLVM faster (${corpusSummary.medRatio}x med)</text>
  </g>
  <g transform="translate(900, 428)">
    <rect width="236" height="118" rx="14" fill="#111b2a" stroke="#1e293b" stroke-width="2"/>
    <text x="22" y="54" font-family="ui-monospace, monospace" font-size="34" font-weight="700" fill="#f8fafc">0 deps</text>
    <text x="22" y="88" font-family="system-ui, sans-serif" font-size="17" fill="#94a3b8">MIT &middot; Node 22+ / LLVM</text>
  </g>
</svg>`,
  "utf8",
);
writeFileSync(
  join(DIST, "robots.txt"),
  "User-agent: *\nAllow: /\nContent-Signal: search=yes, ai-input=yes, ai-train=yes\n\nSitemap: https://verin-lang.org/sitemap.xml\n",
  "utf8",
);

// 10b. Agent Readiness Level-4 discovery manifests (/.well-known/agent-skills, /.well-known/api-catalog, /openapi.json)
mkdirSync(join(DIST, ".well-known", "agent-skills", "verin"), { recursive: true });
const skillSrcPath = existsSync(join(ROOT, "skills", "verin", "SKILL.md"))
  ? join(ROOT, "skills", "verin", "SKILL.md")
  : join(DOCS, "AGENT_PRIMER.md");
const skillBytes = readFileSync(skillSrcPath);
const skillDigest = `sha256:${createHash("sha256").update(skillBytes).digest("hex")}`;
writeFileSync(join(DIST, ".well-known", "agent-skills", "verin", "SKILL.md"), skillBytes);
writeFileSync(
  join(DIST, ".well-known", "agent-skills", "index.json"),
  JSON.stringify(
    {
      $schema: "https://schemas.agentskills.io/discovery/0.2.0/schema.json",
      skills: [
        {
          name: "verin",
          type: "skill-md",
          description:
            "Write, run, formally verify, trace, and diff capability-sandboxed Verin (.verin) scripts and durable workflows via verin_run, verin_verify, verin_trace, and verin_diff.",
          url: "/.well-known/agent-skills/verin/SKILL.md",
          digest: skillDigest,
        },
      ],
    },
    null,
    2,
  ) + "\n",
  "utf8",
);

writeFileSync(
  join(DIST, "openapi.json"),
  JSON.stringify(
    {
      openapi: "3.1.0",
      info: {
        title: "verin-lang.org Public Read-Only Data & Telemetry API",
        version: pkgVersion,
        license: { name: "MIT", url: "https://opensource.org/licenses/MIT" },
        description:
          "Read-only JSON endpoints served by the verified Verin HTTP/2 + HTTP/1.1 WebAssembly server (website/server.verin) under caps(fs: \"ro\").",
      },
      servers: [{ url: "https://verin-lang.org" }],
      paths: {
        "/health": {
          get: {
            operationId: "getHealth",
            summary: "Server health check and negotiated HTTP protocol",
            responses: {
              "200": {
                description: "Healthy Verin WASM server status",
                content: { "application/json": { schema: { type: "object" } } },
              },
            },
          },
        },
        "/api/stats": {
          get: {
            operationId: "getLiveStats",
            summary: "Live traffic, HTTP/2 vs HTTP/1.1 counters, and compiled .wasm SHA-256 telemetry",
            responses: {
              "200": {
                description: "Live server telemetry JSON",
                content: { "application/json": { schema: { type: "object" } } },
              },
            },
          },
        },
        "/corpus-data.json": {
          get: {
            operationId: "getCorpusBenchmarks",
            summary: `Full ${corpusSummary.count}-library polyglot benchmark corpus (SLOC, complexity, WASM vs OG, LLVM Native vs OG)`,
            responses: {
              "200": {
                description: "Corpus summary and per-library benchmark records",
                content: { "application/json": { schema: { type: "object" } } },
              },
            },
          },
        },
        "/docs-data.json": {
          get: {
            operationId: "getDocsCatalog",
            summary: "Searchable catalog of all Verin documentation guides",
            responses: {
              "200": {
                description: "Documentation index and rendered HTML/plain-text entries",
                content: { "application/json": { schema: { type: "object" } } },
              },
            },
          },
        },
      },
    },
    null,
    2,
  ) + "\n",
  "utf8",
);

writeFileSync(
  join(DIST, ".well-known", "api-catalog"),
  JSON.stringify(
    {
      linkset: [
        {
          anchor: "https://verin-lang.org",
          "service-desc": [
            {
              href: "https://verin-lang.org/openapi.json",
              type: "application/openapi+json;version=3.1",
            },
          ],
          "service-doc": [
            {
              href: "https://verin-lang.org/docs",
              type: "text/html",
            },
            {
              href: "https://verin-lang.org/llms.txt",
              type: "text/plain",
            },
          ],
          status: [
            {
              href: "https://verin-lang.org/health",
              type: "application/json",
            },
          ],
        },
      ],
    },
    null,
    2,
  ) + "\n",
  "utf8",
);
const sitemapPaths = [
  "/",
  "/playground",
  "/docs",
  "/faq",
  "/corpus",
  "/evals",
  "/stats",
  ...docsData.filter((d) => d.id !== "faq").map((d) => `/docs/${d.id}`),
];
writeFileSync(
  join(DIST, "sitemap.xml"),
  `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n` +
    sitemapPaths.map((p) => `  <url><loc>https://verin-lang.org${p}</loc></url>`).join("\n") +
    `\n</urlset>\n`,
  "utf8",
);

console.log(
  `Built verin-lang.org static site -> ${DIST}\n` +
  `  Pages  : index.html, playground.html, docs.html, corpus.html, stats.html\n` +
  `  Engine : ${ENGINE_FILES.length + 1} browser ESM compiler modules + 5 shims\n` +
  `  Docs   : ${docsData.length} markdown guides compiled to docs-data.json\n` +
  `  Corpus : ${corpusSummary.count} real libraries exported (${corpusSummary.slocPct}% SLOC, ${corpusSummary.beatV8}/${corpusSummary.count} beat V8, ${corpusSideBySideCount}/${corpusSummary.count} side-by-side bundles)`,
);
