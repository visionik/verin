#!/usr/bin/env node
/**
 * Zero-dependency static site generator & browser compiler bundler for statescript.org.
 * Outputs a 100% static site to `website/dist/` that runs StateScript compilation,
 * WASM execution, BFS model checking, diagramming, and Lean 4/TLA+/Z3 export
 * completely client-side in the browser!
 */
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { highlightCode, highlightStateScript } from "./assets/highlight.js";

const REPO_BLOB = "https://github.com/visionik/statescript/blob/main";
const SERVER_ST_URL = `${REPO_BLOB}/website/server.st`;
const HTTP2_ST_URL = `${REPO_BLOB}/website/lib/http2.st`;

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
for (const f of ["styles.css", "site.js", "highlight.js", "playground.js", "docs.js", "corpus.js", "stats.js"]) {
  buildHasher.update(readFileSync(join(HERE, "assets", f)));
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
for (const f of ["styles.css", "site.js", "highlight.js", "playground.js", "docs.js", "corpus.js", "stats.js"]) {
  if (f.endsWith(".js")) {
    const raw = readFileSync(join(HERE, "assets", f), "utf8");
    const bust = raw.replace(/(from\s+["']\/(?:engine|assets)\/[^"']+\.js)(["'])/g, `$1?v=${BUILD_VER}$2`);
    writeFileSync(join(DIST, "assets", f), bust, "utf8");
  } else {
    copyFileSync(join(HERE, "assets", f), join(DIST, "assets", f));
  }
}

// 1b. Bundle repo `.st` library modules into the browser VFS so pasting `website/server.st`
// (or any snippet using `use ./lib/http2`, `use ../examples/lib/http`, `use acp/client`, etc.)
// compiles and verifies 100% client-side in the Playground!
const bundledModules: Record<string, string> = {};
if (existsSync(join(HERE, "lib", "http2.st"))) {
  const h2 = readFileSync(join(HERE, "lib", "http2.st"), "utf8");
  bundledModules["/workspace/lib/http2.st"] = h2;
  bundledModules["/workspace/website/lib/http2.st"] = h2;
}
if (existsSync(join(ROOT, "examples", "lib", "http.st"))) {
  const h1 = readFileSync(join(ROOT, "examples", "lib", "http.st"), "utf8");
  bundledModules["/examples/lib/http.st"] = h1;
  bundledModules["/workspace/examples/lib/http.st"] = h1;
}
const PKG_DIR = join(ROOT, "packages");
if (existsSync(PKG_DIR)) {
  for (const pkg of readdirSync(PKG_DIR)) {
    const pdir = join(PKG_DIR, pkg);
    if (!statSync(pdir).isDirectory()) continue;
    for (const f of readdirSync(pdir)) {
      if (!f.endsWith(".st")) continue;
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
  "compose.ts",
  "checker.ts",
  "typecheck.ts",
  "policy.ts",
  "codec.ts",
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
  "modules.ts",
  "host.ts",
  "verify.ts",
  "diagram.ts",
  "fmt.ts",
  "formal-emit.ts",
  "test-runner.ts",
];

function rewriteImportsForBrowser(js: string, prependInit: boolean): string {
  const mapped = js
    .replace(/from\s+["']node:crypto["']/g, `from "./shims/node-crypto.js?v=${BUILD_VER}"`)
    .replace(/from\s+["']node:fs["']/g, `from "./shims/node-fs.js?v=${BUILD_VER}"`)
    .replace(/from\s+["']node:path["']/g, `from "./shims/node-path.js?v=${BUILD_VER}"`)
    .replace(/from\s+["']node:(?:child_process|net|zlib|module|worker_threads)["']/g, `from "./shims/node-misc.js?v=${BUILD_VER}"`)
    .replace(/(from\s+["']\.\/[^"']+)\.ts(["'])/g, `$1.js?v=${BUILD_VER}$2`)
    // Strip unused `import ... from "./wasm-rt.ts"` in browser host.ts (wasm_safe runs standalone in browser!)
    .replace(/import\s+\{[^}]*\}\s+from\s+["']\.\/wasm-rt\.js(?:\?v=[^"']*)?["'];?/g, "const readWasmRtMeta = () => null; const createWasmRtMachine = () => { throw new Error('wasm-rt requires Node'); };");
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

// 3. Export live 208-library corpus data from `corpus/benchmarks.sqlite` (read-only so git stays clean!)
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

// Preload run-batch*.ts reference helpers once for the libraries without vendored `corpus/og-sources/<slug>/` files
const batchSrcs = readdirSync(CORPUS_DIR)
  .filter((f) => f.startsWith("run-batch") && f.endsWith(".ts"))
  .map((file) => ({ file, text: readFileSync(join(CORPUS_DIR, file), "utf8") }));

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
  // Resolve StateScript port source (.st)
  const stRel = lib.st_path && existsSync(join(ROOT, lib.st_path))
    ? lib.st_path
    : (existsSync(join(CORPUS_DIR, "ports", `${lib.slug}.st`))
      ? `corpus/ports/${lib.slug}.st`
      : `ports/${lib.slug}.st`);
  const stAbs = join(ROOT, stRel);
  const stCode = existsSync(stAbs) ? readFileSync(stAbs, "utf8") : "";
  const stHtml = highlightStateScript(stCode);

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
  lib.og_kind = ogKind;
  lib.st_rel = stRel;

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
      wasm_fast_us: lib.wasm_fast_us,
      llvm_us: lib.llvm_us,
      workload: lib.workload,
      bugs_fixed: lib.bugs_fixed,
      notes: lib.notes,
      st: {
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
const avgWasmKb = (corpusLibs.reduce((a, r) => a + r.wasm_bytes, 0) / corpusLibs.length / 1024).toFixed(1);
const avgNativeKb = (corpusLibs.reduce((a, r) => a + (r.native_bytes || 0), 0) / corpusLibs.length / 1024).toFixed(1);

const corpusSummary = {
  count: corpusLibs.length,
  totalOgSloc,
  totalStSloc,
  slocPct,
  ccPct,
  beatV8,
  medRatio,
  avgWasmKb,
  avgNativeKb,
};
writeFileSync(join(DIST, "corpus-data.json"), JSON.stringify({ summary: corpusSummary, libraries: corpusLibs }), "utf8");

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
  { id: "intro", file: "statescript-intro.md", title: "Introduction & Quickstart", group: "Start Here" },
  { id: "agent-primer", file: "AGENT_PRIMER.md", title: "AI Agent Primer", group: "Start Here" },
  { id: "language-spec", file: "language-spec.md", title: "Language Specification", group: "Language & Semantics" },
  { id: "stdlib-interop", file: "stdlib-and-interop.md", title: "Stdlib, Bindgen & Interop", group: "Language & Semantics" },
  { id: "protocols", file: "protocols.md", title: "Sans-I/O Protocols & Wire Codecs", group: "Language & Semantics" },
  { id: "security", file: "security.md", title: "Capabilities, Policies & Sandboxing", group: "Safety & Architecture" },
  { id: "architecture", file: "architecture.md", title: "Compiler & Runtime Architecture", group: "Safety & Architecture" },
  { id: "platform", file: "platform.md", title: "Durability, Snapshots & Platform", group: "Safety & Architecture" },
  { id: "v05-perf", file: "v0.5-high-perf-spec.md", title: "v0.5 High-Performance Primitives", group: "Performance & Targets" },
  { id: "v06-targets", file: "v0.6-targets-and-inline-wasm.md", title: "v0.6 Targets & Inline WASM SIMD", group: "Performance & Targets" },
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
function renderNav(active: "home" | "playground" | "docs" | "corpus" | "stats"): string {
  return `<header class="nav">
  <div class="container nav-inner">
    <a class="brand" href="/">
      <span class="brand-mark">st</span>
      <span>StateScript</span>
    </a>
    <nav class="nav-links" aria-label="Primary">
      <a href="/" class="${active === "home" ? "active" : ""}">Why StateScript</a>
      <a href="/playground" class="${active === "playground" ? "active" : ""}">Playground</a>
      <a href="/docs" class="${active === "docs" ? "active" : ""}">Docs</a>
      <a href="/corpus" class="${active === "corpus" ? "active" : ""}">208-Port Corpus</a>
      <a href="/stats" class="${active === "stats" ? "active" : ""}">Live Stats</a>
    </nav>
    <div class="nav-actions">
      <a class="btn btn-sm btn-ghost" href="https://github.com/visionik/statescript" target="_blank" rel="noopener">GitHub</a>
      <a class="btn btn-sm btn-primary" href="/playground">Try Live</a>
      <button id="theme-toggle" class="theme-toggle" type="button" title="Toggle theme">☾</button>
    </div>
  </div>
</header>`;
}

function renderFooter(): string {
  return `<footer class="footer">
  <div class="container footer-inner">
    <div>
      <strong>statescript.org</strong> &middot; MIT License &middot; Served by a verified StateScript HTTP/2 + HTTP/1.1 WASM server (<a href="${SERVER_ST_URL}" target="_blank" rel="noopener"><code>website/server.st</code></a> + <a href="${HTTP2_ST_URL}" target="_blank" rel="noopener"><code>http2.st</code></a>) behind Cloudflare.
    </div>
    <div class="footer-links">
      <a href="/playground">Playground</a>
      <a href="/docs">Documentation</a>
      <a href="/corpus">208-Library Benchmarks</a>
      <a href="/stats">Live Server Stats</a>
      <a href="${SERVER_ST_URL}" target="_blank" rel="noopener">Server Source</a>
      <a href="https://github.com/visionik/statescript" target="_blank" rel="noopener">GitHub</a>
    </div>
  </div>
</footer>`;
}

function pageShell(opts: {
  title: string;
  description: string;
  active: "home" | "playground" | "docs" | "corpus" | "stats";
  body: string;
  scripts?: string[];
  noFooter?: boolean;
}): string {
  return `<!doctype html>
<html lang="en" data-theme="light">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escHtml(opts.title)}</title>
  <meta name="description" content="${escHtml(opts.description)}" />
  <link rel="icon" type="image/svg+xml" href="/favicon.svg" />
  <link rel="stylesheet" href="${assetUrl("/assets/styles.css")}" />
</head>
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
const indexHtml = pageShell({
  title: "StateScript | Software AI Agents Can Write, and Humans Can Actually Trust",
  description: "Durable workflows, strict capability sandboxing, built-in formal verification, and half the code, compiling to tiny WebAssembly and fast native binaries.",
  active: "home",
  body: `
<section class="hero">
  <div class="container hero-grid">
    <div>
      <span class="pill pill-ok"><span class="dot"></span>Built for the AI era &middot; Humans &amp; Agents</span>
      <h1>Software AI agents can write, and humans can actually trust.</h1>
      <p class="hero-sub">
        AI can now generate thousands of lines of glue code in seconds, but reviewing it, sandboxing it,
        and keeping long-running workflows from breaking in production is a nightmare.
        <strong>StateScript</strong> gives teams and agents one small, verifiable language that enforces permissions,
        survives crashes cleanly, and cuts codebase size in half.
      </p>
      <div class="hero-cta">
        <a class="btn btn-primary" href="/playground">Launch Interactive Playground &rarr;</a>
        <a class="btn" href="/docs">Read the Docs</a>
        <a class="btn btn-ghost" href="/corpus">See ${corpusSummary.count} Real Ports</a>
      </div>
      <div class="hero-stats">
        <div>
          <div class="stat-val">${corpusSummary.slocPct}%</div>
          <div class="stat-lbl">Less code across ${corpusSummary.count} real OSS ports</div>
        </div>
        <div>
          <div class="stat-val">${corpusSummary.avgWasmKb} KB</div>
          <div class="stat-lbl">Avg sandboxed .wasm binary</div>
        </div>
        <div>
          <div class="stat-val">${corpusSummary.beatV8}/${corpusSummary.count}</div>
          <div class="stat-lbl">Ports faster than V8 in native LLVM (${corpusSummary.medRatio}&times; med)</div>
        </div>
        <div>
          <div class="stat-val">0</div>
          <div class="stat-lbl">Runtime npm dependencies</div>
        </div>
      </div>
    </div>

    <div class="panel">
      <div class="panel-bar">
        <span class="panel-dots"><span></span><span></span><span></span>&nbsp;deploy-gate.st</span>
        <span><span class="hud-ok">&#10003; VERIFIED</span> &middot; <a href="/playground#example=verified-deploy" style="color:#7dd3fc">Run live &rarr;</a></span>
      </div>
      <pre class="panel-code">${highlightStateScript(`// Permissions are explicit. Budgets cannot be escalated.
use fs, sh
policy ci = budget(fuel: 50000, time: 30s), caps(fs: "ro")

var approved = false
view canShip: bool = approved

// Proven BEFORE a single line runs in production:
invariant !(inState(deploying) && !canShip)
eventually inState(live) || inState(aborted) || inState(timedOut)

state review {
  on approve { approved = true } -> deploying
  on reject                      -> aborted
  after 24h                      -> timedOut
}

state deploying {
  entry {
    transact {
      unwind { sh.run("rollback-release") }
      res = try sh.run("deploy-prod")
      if res.ok { -> live } else { -> aborted }
    }
  }
}`)}</pre>
      <div class="panel-hud">
        <span><span class="hud-ok">PROOF: PASS</span> (all states checked)</span>
        <span><span class="hud-info">.WASM: 4.8 KB</span></span>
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
      Here is what breaks with general-purpose glue code, and what StateScript solves out of the box.
    </p>
    <div class="pillars">
      <div class="card">
        <div class="card-kicker">01 &middot; Strict Sandboxing</div>
        <h3>Agents can&rsquo;t go rogue, even if they hallucinate</h3>
        <p>
          Giving an LLM bash or Python means trusting a prompt not to touch production. In StateScript, every file declares
          the exact permissions it needs (<code>use fs</code>) and runs under monotonic <code>policy</code> limits inside a
          WebAssembly sandbox that can tighten budgets, never widen them.
        </p>
        <div class="card-proof">Inspectable <strong>.wasm capability manifest</strong> checked before the first instruction runs.</div>
      </div>

      <div class="card">
        <div class="card-kicker">02 &middot; Real Durability</div>
        <h3>Pause for 5 seconds or 5 days, with no replay traps</h3>
        <p>
          Long-running workflows crash, deploy mid-flight, or wait 24 hours for a human click. Instead of replaying
          code from line 1 and exploding on nondeterminism, StateScript pauses into a tiny, inspectable JSON snapshot
          and resumes right where it stopped, with <code>transact</code> + <code>unwind</code> automatic rollback on failure.
        </p>
        <div class="card-proof">Try clicking <strong>&ldquo;Simulate Crash &amp; Restore&rdquo;</strong> live in the Playground.</div>
      </div>

      <div class="card">
        <div class="card-kicker">03 &middot; Half the Code</div>
        <h3>Less for humans to review. Fewer tokens for agents to burn.</h3>
        <p>
          Verbose boilerplate slows down human code review and fills AI context windows with noise. Compact pipelines
          (<code>|</code>), pattern matching, and first-class states cut real production libraries by more than half
          while eliminating entire classes of bugs.
        </p>
        <div class="card-proof">Measured on <strong>${corpusSummary.count} real OSS ports</strong>: ${corpusSummary.totalOgSloc.toLocaleString()} &rarr; <strong>${corpusSummary.totalStSloc.toLocaleString()} SLOC (${corpusSummary.slocPct}%)</strong>, complexity <strong>${corpusSummary.ccPct}%</strong>.</div>
      </div>

      <div class="card">
        <div class="card-kicker">04 &middot; Tiny &amp; Fast Everywhere</div>
        <h3>Zero-dependency WASM in browsers, native LLVM speed on servers</h3>
        <p>
          One source file compiles directly to a ~${corpusSummary.avgWasmKb} KB sandboxed <code>.wasm</code> module (with zero C toolchain required)
          or to a standalone ~${corpusSummary.avgNativeKb} KB Full-LTO LLVM native binary that outperforms Node/V8 on the majority of real workloads.
        </p>
        <div class="card-proof">Beats V8 outright on <strong>${corpusSummary.beatV8} / ${corpusSummary.count} libraries</strong> (median <strong>${corpusSummary.medRatio}&times; faster</strong>).</div>
      </div>

      <div class="card">
        <div class="card-kicker">05 &middot; Proofs, Not Just Spot Checks</div>
        <h3>Catch the one-in-a-million edge case before it ships</h3>
        <p>
          Unit tests only check the paths someone remembered to write, while AI-generated code loves hiding bugs in rare
          retry, timeout, or approval sequences. StateScript automatically checks every reachable state before deployment
          and exports 1:1 proofs to <strong>Lean 4</strong>, <strong>TLA+</strong>, and <strong>Z3</strong> so critical rules are proven true, not just hoped true.
        </p>
        <div class="card-proof">Try breaking <code>approved = true</code> in the <a href="/playground#example=verified-deploy">Playground</a> to watch the checker catch it.</div>
      </div>

      <div class="card">
        <div class="card-kicker">06 &middot; Auditable by Humans</div>
        <h3>Every file draws its own state diagram and wire spec</h3>
        <p>
          Reviewing AI-written code shouldn&rsquo;t mean reverse-engineering tangled callbacks. Every StateScript module
          auto-generates clear Mermaid state diagrams, produces RFC-style ASCII packet diagrams from declarative binary
          <code>frame</code> and <code>grammar</code> rules, and embeds its exact permission manifest into the binary.
        </p>
        <div class="card-proof">See it live on this site&rsquo;s own HTTP/2 server (<a href="${SERVER_ST_URL}" target="_blank" rel="noopener"><code>website/server.st</code></a> &middot; <a href="/stats">Live Stats</a>).</div>
      </div>
    </div>
  </div>
</section>

<section class="section section-subtle">
  <div class="container">
    <div class="section-eyebrow">Real-World Before &amp; After</div>
    <h2 class="section-title">What teams actually replace with StateScript</h2>
    <p class="section-lead">Pick a real scenario to compare typical production glue code against one verifiable StateScript module.</p>

    <div class="tabs" role="tablist">
      <button class="tab-btn active" data-tab="agent">AI Agent Code-Mode Sandbox</button>
      <button class="tab-btn" data-tab="durability">Crash-Proof Rollback (unwind)</button>
      <button class="tab-btn" data-tab="protocol">Protocol / Parser Compression</button>
    </div>

    <div class="compare-pane active" data-pane="agent">
      <div class="compare-grid">
        <div class="panel">
          <div class="panel-bar"><span>Typical Agent Tool Loop (Python / TS + 5 MCP calls)</span><span class="hud-warn">~18,000 tokens burned</span></div>
          <pre class="panel-code"><span class="tok-cmt"># 1. Agent calls list_files() -> dumps 400 paths into context</span>
<span class="tok-cmt"># 2. Agent calls read_file() 12 times -> 60 KB raw code in context</span>
<span class="tok-cmt"># 3. Runs unsandboxed shell with full env vars &amp; write access</span>
<span class="tok-cmt"># 4. No hard fuel/time cap; runaway loop burns $$$</span>
files = glob.glob("src/**/*.ts", recursive=True)
results = []
for f in files:
    txt = open(f).read() # hope prompt didn't ask for /etc/passwd!
    lines = txt.count("\\n")
    if lines &gt; 100:
        results.append({"path": f, "lines": lines, "bytes": len(txt)})
results.sort(key=lambda r: -r["lines"])
print(json.dumps(results[:5]))</pre>
        </div>
        <div class="panel">
          <div class="panel-bar"><span>StateScript (1 sandboxed .wasm call)</span><span class="hud-ok">~180 tokens &middot; fs:ro enforced</span></div>
          <pre class="panel-code"><span class="tok-kw">use</span> fs

<span class="tok-kw">policy</span> audit = budget(fuel: <span class="tok-num">50000</span>, calls: <span class="tok-num">200</span>, time: <span class="tok-num">5s</span>),
               caps(fs: <span class="tok-str">"ro"</span>)

<span class="tok-kw">return</span> <span class="tok-kw">under</span> audit {
  fs.glob(<span class="tok-str">"src/**/*.ts"</span>)
    <span class="tok-op">|</span> map(fs.read(.))
    <span class="tok-op">|</span> where(.lines &gt; <span class="tok-num">100</span>)
    <span class="tok-op">|</span> select(<span class="tok-str">"path"</span>, <span class="tok-str">"lines"</span>, <span class="tok-str">"bytes"</span>)
    <span class="tok-op">|</span> sort(-.lines)
    <span class="tok-op">|</span> take(<span class="tok-num">5</span>)
}</pre>
          <div class="panel-hud">
            <span><span class="hud-ok">Bulk file text never enters LLM context</span></span>
            <a href="/playground#example=ai-audit" style="color:#7dd3fc">Run in Playground &rarr;</a>
          </div>
        </div>
      </div>
      <div class="compare-note"><strong>Why it matters:</strong> The host enforces <code>caps(fs: "ro")</code> and <code>fuel: 50000</code> at the WASM boundary, so even a prompt-injected agent literally cannot write files, leak secrets, or infinite-loop.</div>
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
          <div class="panel-bar"><span>StateScript (transact + unwind)</span><span class="hud-ok">Atomic state + LIFO undo</span></div>
          <pre class="panel-code"><span class="tok-kw">transact</span> {
  reserved += amount
  <span class="tok-kw">unwind</span> { releaseInventory(orderId) }

  charge = <span class="tok-kw">try</span> chargeCard(orderId)
  <span class="tok-kw">if</span> !charge.ok { <span class="tok-kw">return</span> err(charge.error) }
  charged += amount
}</pre>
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
          <div class="panel-bar"><span>Upstream Open-Source JS/TS Libraries</span><span class="hud-warn">Heavy boilerplate + edge-case bugs</span></div>
          <pre class="panel-code">NodeRedis/node-redis-parser : 370 SLOC (bare CR smuggling bug)
websockets/ws frame parser  : 522 SLOC (JS Buffer state sprawl)
nats-io/nats.js protocol    : 704 SLOC (167 cyclomatic complexity)
motdotla/dotenv parser      : 302 SLOC (prototype &amp; escape quirks)
sindresorhus/quick-lru      : 258 SLOC (2x hidden memory overhead)</pre>
        </div>
        <div class="panel">
          <div class="panel-bar"><span>StateScript Ports (Verified + Faster in Native LLVM)</span><span class="hud-ok">-55% SLOC &middot; 147/208 beat V8</span></div>
          <pre class="panel-code">redis-parser.st  :  97 SLOC (-74%) &middot;  7.5 KB .wasm &middot; strict CRLF
ws-frame.st      : 107 SLOC (-80%) &middot; 12.8 KB .wasm &middot; RFC 6455 guard
nats-protocol.st : 127 SLOC (-82%) &middot;  7.0 KB .wasm &middot; 31 CC (-81%)
dotenv.st        :  90 SLOC (-70%) &middot;  5.4 KB .wasm &middot; 2.74&times; vs V8
quick-lru.st     :  98 SLOC (-62%) &middot;  6.6 KB .wasm &middot; exact cap inv</pre>
          <div class="panel-hud">
            <span><span class="hud-ok">Real tested ports, not toy Fibonacci benchmarks</span></span>
            <a href="/corpus" style="color:#7dd3fc">Explore all ${corpusSummary.count} ports &rarr;</a>
          </div>
        </div>
      </div>
      <div class="compare-note"><strong>Why it matters:</strong> Every claim on this page is backed by ${corpusSummary.count} permissively licensed open-source libraries ported, parity-tested, and benchmarked against their upstream V8 implementations.</div>
    </div>
  </div>
</section>

<section class="section">
  <div class="container">
    <div style="display:flex;justify-content:space-between;align-items:flex-end;flex-wrap:wrap;gap:1rem;margin-bottom:1.5rem">
      <div>
        <div class="section-eyebrow">Real Evidence, Not Micro-Benchmarks</div>
        <h2 class="section-title" style="margin-bottom:0.35rem">${corpusSummary.count} Real Open-Source Libraries Ported &amp; Measured</h2>
        <p style="margin:0;color:var(--ink-muted)">Live data exported directly from <code>corpus/benchmarks.sqlite</code>.</p>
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
            <th class="num">Native Bin</th>
            <th class="num">LLVM vs V8</th>
          </tr>
        </thead>
        <tbody id="landing-corpus-body">
          <tr><td colspan="6" style="color:var(--ink-soft)">Loading live corpus metrics&hellip;</td></tr>
        </tbody>
      </table>
    </div>
  </div>
</section>

<section class="section section-subtle">
  <div class="container">
    <div class="section-eyebrow">Get Started in 30 Seconds</div>
    <h2 class="section-title">Zero dependencies. One CLI. Compiles to WASM or Native.</h2>
    <p class="section-lead">Requires Node 22+ (zero npm runtime packages). Add Clang/LLVM only if you want standalone native binaries.</p>
    <div class="install-box">
      <code>git clone https://github.com/visionik/statescript &amp;&amp; cd statescript &amp;&amp; node src/cli.ts verify examples/11-verified-deploy.st</code>
      <button class="btn btn-sm" type="button" data-copy="git clone https://github.com/visionik/statescript && cd statescript && node src/cli.ts verify examples/11-verified-deploy.st">Copy</button>
    </div>
    <div style="display:flex;flex-wrap:wrap;gap:0.75rem;margin-top:1.25rem">
      <a class="btn btn-primary" href="/playground">Try in Browser Playground &rarr;</a>
      <a class="btn" href="/docs#intro">Read Introduction</a>
      <a class="btn" href="/docs#agent-primer">AI Agent Primer (SKILL.md)</a>
    </div>
  </div>
</section>
`,
});
writeFileSync(join(DIST, "index.html"), indexHtml, "utf8");

// 7. Generate `playground.html` — Interactive Playground + Live Telemetry HUD
const playgroundHtml = pageShell({
  title: "Playground | StateScript",
  description: "Write, compile to WebAssembly, step events, inspect JSON durability snapshots, and formally verify StateScript right in your browser.",
  active: "playground",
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
      <span class="pill" style="background:#0c1f1a;border-color:#065f46;color:#6ee7b7" title="Zero server round-trips: the actual StateScript .st to .wasm compiler, WebAssembly runtime, and model checker run locally in your browser tab.">
        <span class="dot"></span>Real .st &rarr; .wasm compiler running in your browser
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
      <div id="pg-desc" class="pg-example-desc">Loading StateScript compiler in your browser&hellip;</div>
      <div class="pg-editor-wrap">
        <pre id="pg-editor-hl" class="pg-editor-hl" aria-hidden="true"></pre>
        <textarea id="pg-editor" class="pg-editor" spellcheck="false" autocomplete="off" autocorrect="off" autocapitalize="off" aria-label="StateScript code editor"></textarea>
      </div>
    </div>

    <div class="pg-out-pane">
      <div class="pg-tabs" role="tablist">
        <button class="pg-tab active" data-tab="run">Run &amp; Events</button>
        <button class="pg-tab" data-tab="diagram">Statechart</button>
        <button class="pg-tab" data-tab="snapshot">Durability Snapshot</button>
        <button class="pg-tab" data-tab="proof">Proof &amp; Formal</button>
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

// 8. Generate `docs.html` — Technical Documentation Portal
const docsHtml = pageShell({
  title: "Documentation | StateScript",
  description: "Complete StateScript language specification, AI agent primer, durability & rollback guide, security sandbox model, and compiler architecture.",
  active: "docs",
  scripts: ['<script src="/assets/docs.js"></script>'],
  body: `
<div class="container docs-layout">
  <aside class="docs-sidebar" aria-label="Documentation Navigation">
    <input id="docs-search" class="docs-search" type="search" placeholder="Search docs..." aria-label="Search documentation" />
    <div id="docs-nav"></div>
  </aside>
  <main>
    <article id="docs-content" class="docs-article">
      <p style="color:var(--ink-soft)">Loading documentation&hellip;</p>
    </article>
  </main>
</div>
`,
});
writeFileSync(join(DIST, "docs.html"), docsHtml, "utf8");

// 9. Generate `corpus.html` — Interactive 208-Library Corpus Explorer
const corpusHtml = pageShell({
  title: `208-Library Corpus & Benchmarks | StateScript`,
  description: `All ${corpusSummary.count} real permissively-licensed open-source libraries ported to StateScript, with SLOC compression, WASM footprint, and V8 vs LLVM benchmarks.`,
  active: "corpus",
  scripts: ['<script src="/assets/corpus.js"></script>'],
  body: `
<section class="section" style="padding:2.5rem 0 4rem;border-bottom:none">
  <div class="container">
    <div class="section-eyebrow">Empirical Corpus Evidence</div>
    <h1 class="section-title" style="margin-bottom:0.5rem">${corpusSummary.count} Real Open-Source Libraries Ported &amp; Benchmarked</h1>
    <p class="section-lead" style="margin-bottom:1.5rem">
      Every library below is permissively licensed (MIT / ISC / BSD / Apache-2.0), parity-tested against upstream,
      and measured across V8 JS/TS, zero-clang <code>i64</code> WASM, and Full-LTO LLVM Native.
      Total SLOC: <strong>${corpusSummary.totalOgSloc.toLocaleString()} &rarr; ${corpusSummary.totalStSloc.toLocaleString()} (${corpusSummary.slocPct}%)</strong> &middot;
      LLVM beats V8 on <strong>${corpusSummary.beatV8}/${corpusSummary.count}</strong> (median <strong>${corpusSummary.medRatio}&times;</strong>) &middot;
      Avg <code>.wasm</code>: <strong>${corpusSummary.avgWasmKb} KB</strong>.
    </p>

    <div class="filter-row">
      <input id="corpus-search" class="filter-input" type="search" placeholder="Filter by slug, upstream repo, category, or bug fix..." aria-label="Filter corpus libraries" />
      <span id="corpus-count" class="pill">Loading&hellip;</span>
    </div>
    <div id="corpus-cats" class="cat-pills"></div>

    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th class="sortable" data-sort="slug">Library &amp; Fixes &#8597;</th>
            <th>Category</th>
            <th class="num sortable" data-sort="sloc_delta">SLOC &#8597;</th>
            <th class="num sortable" data-sort="wasm_bytes">.wasm &#8597;</th>
            <th class="num">OG V8</th>
            <th class="num sortable" data-sort="wasm_fast_us">WASM i64 &#8597;</th>
            <th class="num sortable" data-sort="llvm_us">LLVM Native &#8597;</th>
            <th class="num sortable" data-sort="speedup">LLVM vs V8 &#8597;</th>
            <th class="num">Code</th>
          </tr>
        </thead>
        <tbody id="corpus-tbody">
          <tr><td colspan="9" style="color:var(--ink-soft)">Loading ${corpusSummary.count} libraries&hellip;</td></tr>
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
        <a id="cm-playground" class="pg-btn pg-btn-run" href="/playground">Open .st in Playground &rarr;</a>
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
            <span id="cm-st-label" class="diff-pane-title">StateScript (.st)</span>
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

// 9b. Generate `stats.html` — Live Server Telemetry HUD (served by StateScript itself!)
const statsHtml = pageShell({
  title: "Live Server Stats | StateScript",
  description: "Real-time telemetry from the verified StateScript HTTP/2 + HTTP/1.1 WebAssembly server serving statescript.org: requests served, bytes in/out, .wasm footprint, fuel, latency, and formal proof status.",
  active: "stats",
  scripts: ['<script src="/assets/stats.js"></script>'],
  body: `
<section class="section" style="padding:2.5rem 0 4rem;border-bottom:none">
  <div class="container">
    <div style="display:flex;align-items:flex-start;justify-content:space-between;gap:1rem;flex-wrap:wrap;margin-bottom:1.5rem">
      <div>
        <div class="section-eyebrow">Dogfooded Production Telemetry</div>
        <h1 class="section-title" style="margin-bottom:0.4rem">Live StateScript Server Stats</h1>
        <p class="section-lead" style="margin:0">
          Real-time metrics streamed from <a href="/api/stats"><code>/api/stats</code></a> by the verified StateScript HTTP/2 + HTTP/1.1 WebAssembly server (<a href="${SERVER_ST_URL}" target="_blank" rel="noopener"><code>website/server.st</code></a> + <a href="${HTTP2_ST_URL}" target="_blank" rel="noopener"><code>website/lib/http2.st</code></a>) serving this exact page.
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
          <a class="btn btn-sm" style="font-size:0.74rem;padding:0.22rem 0.55rem" href="${SERVER_ST_URL}" target="_blank" rel="noopener">server.st ↗</a>
          <a class="btn btn-sm" style="font-size:0.74rem;padding:0.22rem 0.55rem" href="${HTTP2_ST_URL}" target="_blank" rel="noopener">http2.st ↗</a>
          <a class="btn btn-sm" style="font-size:0.74rem;padding:0.22rem 0.55rem" href="/api/stats">/api/stats</a>
        </div>
      </div>
    </div>
  </div>
</section>
`,
});
writeFileSync(join(DIST, "stats.html"), statsHtml, "utf8");

// 10. Favicon & robots.txt
writeFileSync(
  join(DIST, "favicon.svg"),
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="8" fill="#0e131b"/><text x="16" y="21" text-anchor="middle" font-family="monospace" font-size="14" font-weight="700" fill="#34d399">st</text></svg>`,
  "utf8",
);
writeFileSync(join(DIST, "robots.txt"), "User-agent: *\nAllow: /\n", "utf8");

console.log(
  `Built statescript.org static site -> ${DIST}\n` +
  `  Pages  : index.html, playground.html, docs.html, corpus.html, stats.html\n` +
  `  Engine : ${ENGINE_FILES.length + 1} browser ESM compiler modules + 5 shims\n` +
  `  Docs   : ${docsData.length} markdown guides compiled to docs-data.json\n` +
  `  Corpus : ${corpusSummary.count} real libraries exported (${corpusSummary.slocPct}% SLOC, ${corpusSummary.beatV8}/${corpusSummary.count} beat V8, ${corpusSideBySideCount}/${corpusSummary.count} side-by-side bundles)`,
);
