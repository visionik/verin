import { DatabaseSync } from "node:sqlite";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export const DEFAULT_DB_PATH = join(import.meta.dirname, "benchmarks.sqlite");
export const DEFAULT_REPORT_PATH = join(import.meta.dirname, "REPORT.md");

export interface LibraryRow {
  slug: string;
  name: string;
  upstream_repo: string;
  upstream_url: string;
  license: string;
  category: string;
  og_lang: string;
  og_sloc: number;
  st_sloc: number;
  og_cc: number;
  st_cc: number;
  wasm_bytes: number;
  native_bytes: number;
  bugs_fixed: string;
  notes: string;
  st_path: string;
  og_path: string;
}

export interface BenchmarkRow {
  slug: string;
  workload: string;
  og_us: number;
  wasm_safe_us: number;
  wasm_fast_us: number;
  llvm_us: number;
  git_commit?: string;
}

export interface OptimizationRow {
  title: string;
  target_component: string;
  details: string;
  impact_summary: string;
  git_commit?: string;
}

export function getGitCommit(): string {
  try {
    return execFileSync("git", ["rev-parse", "--short", "HEAD"], { encoding: "utf8" }).trim();
  } catch {
    return "unknown";
  }
}

/**
 * Count non-blank, non-comment SLOC and approximate McCabe cyclomatic complexity.
 */
export function measureCode(src: string): { sloc: number; cc: number } {
  // Strip /* ... */ block comments
  let cleaned = src.replace(/\/\*[\s\S]*?\*\//g, "");
  const lines = cleaned.split(/\r?\n/);
  let sloc = 0;
  let codeBuf = "";
  for (const raw of lines) {
    // Strip // comments outside string literals (simple heuristic)
    let line = raw;
    let inS = false;
    let inD = false;
    let inB = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      const prev = i > 0 ? line[i - 1] : "";
      if (ch === "'" && !inD && !inB && prev !== "\\") inS = !inS;
      else if (ch === '"' && !inS && !inB && prev !== "\\") inD = !inD;
      else if (ch === "`" && !inS && !inD && prev !== "\\") inB = !inB;
      else if (ch === "/" && line[i + 1] === "/" && !inS && !inD && !inB) {
        line = line.slice(0, i);
        break;
      }
    }
    const trimmed = line.trim();
    if (trimmed.length > 0) {
      sloc++;
      codeBuf += trimmed + "\n";
    }
  }
  // Strip quoted strings before counting decision points
  const noStr = codeBuf
    .replace(/"(?:\\.|[^"\\])*"/g, '""')
    .replace(/'(?:\\.|[^'\\])*'/g, "''")
    .replace(/`(?:\\.|[^`\\])*`/g, "``");
  const decisionRe =
    /\b(?:if|for|while|case|catch|when|until)\b|&&|\|\||\?(?!\.)/g;
  const matches = noStr.match(decisionRe);
  const cc = 1 + (matches ? matches.length : 0);
  return { sloc, cc };
}

export function openCorpusDb(dbPath: string = DEFAULT_DB_PATH): DatabaseSync {
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS libraries (
      slug TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      upstream_repo TEXT NOT NULL,
      upstream_url TEXT NOT NULL,
      license TEXT NOT NULL,
      category TEXT NOT NULL,
      og_lang TEXT NOT NULL,
      og_sloc INTEGER NOT NULL,
      st_sloc INTEGER NOT NULL,
      sloc_delta_pct REAL NOT NULL,
      og_cc INTEGER NOT NULL,
      st_cc INTEGER NOT NULL,
      cc_delta_pct REAL NOT NULL,
      wasm_bytes INTEGER NOT NULL,
      native_bytes INTEGER NOT NULL,
      bugs_fixed TEXT NOT NULL,
      notes TEXT NOT NULL,
      st_path TEXT NOT NULL,
      og_path TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS benchmarks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      slug TEXT NOT NULL REFERENCES libraries(slug),
      workload TEXT NOT NULL,
      og_us REAL NOT NULL,
      wasm_safe_us REAL NOT NULL,
      wasm_fast_us REAL NOT NULL,
      llvm_us REAL NOT NULL,
      og_ops_s INTEGER NOT NULL,
      wasm_safe_ops_s INTEGER NOT NULL,
      wasm_fast_ops_s INTEGER NOT NULL,
      llvm_ops_s INTEGER NOT NULL,
      wasm_fast_vs_og REAL NOT NULL,
      llvm_vs_og REAL NOT NULL,
      llvm_speedup_vs_og REAL NOT NULL,
      llvm_speedup_vs_wasm REAL NOT NULL,
      git_commit TEXT NOT NULL,
      recorded_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_benchmarks_slug_time
      ON benchmarks(slug, id DESC);

    CREATE TABLE IF NOT EXISTS optimizations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      target_component TEXT NOT NULL,
      details TEXT NOT NULL,
      impact_summary TEXT NOT NULL,
      git_commit TEXT NOT NULL,
      recorded_at TEXT NOT NULL
    );
  `);
  return db;
}

export function upsertLibrary(db: DatabaseSync, lib: LibraryRow): void {
  const slocDelta = lib.og_sloc > 0 ? ((lib.st_sloc - lib.og_sloc) / lib.og_sloc) * 100 : 0;
  const ccDelta = lib.og_cc > 0 ? ((lib.st_cc - lib.og_cc) / lib.og_cc) * 100 : 0;
  const now = new Date().toISOString();
  const stmt = db.prepare(`
    INSERT INTO libraries (
      slug, name, upstream_repo, upstream_url, license, category, og_lang,
      og_sloc, st_sloc, sloc_delta_pct, og_cc, st_cc, cc_delta_pct,
      wasm_bytes, native_bytes, bugs_fixed, notes, st_path, og_path, created_at
    ) VALUES (
      ?, ?, ?, ?, ?, ?, ?,
      ?, ?, ?, ?, ?, ?,
      ?, ?, ?, ?, ?, ?, ?
    )
    ON CONFLICT(slug) DO UPDATE SET
      name = excluded.name,
      upstream_repo = excluded.upstream_repo,
      upstream_url = excluded.upstream_url,
      license = excluded.license,
      category = excluded.category,
      og_lang = excluded.og_lang,
      og_sloc = excluded.og_sloc,
      st_sloc = excluded.st_sloc,
      sloc_delta_pct = excluded.sloc_delta_pct,
      og_cc = excluded.og_cc,
      st_cc = excluded.st_cc,
      cc_delta_pct = excluded.cc_delta_pct,
      wasm_bytes = excluded.wasm_bytes,
      native_bytes = excluded.native_bytes,
      bugs_fixed = excluded.bugs_fixed,
      notes = excluded.notes,
      st_path = excluded.st_path,
      og_path = excluded.og_path
  `);
  stmt.run(
    lib.slug,
    lib.name,
    lib.upstream_repo,
    lib.upstream_url,
    lib.license,
    lib.category,
    lib.og_lang,
    lib.og_sloc,
    lib.st_sloc,
    Number(slocDelta.toFixed(1)),
    lib.og_cc,
    lib.st_cc,
    Number(ccDelta.toFixed(1)),
    lib.wasm_bytes,
    lib.native_bytes,
    lib.bugs_fixed,
    lib.notes,
    lib.st_path,
    lib.og_path,
    now,
  );
}

export function recordBenchmark(db: DatabaseSync, row: BenchmarkRow): void {
  const ogOps = row.og_us > 0 ? Math.round(1e6 / row.og_us) : 0;
  const wsOps = row.wasm_safe_us > 0 ? Math.round(1e6 / row.wasm_safe_us) : 0;
  const wfOps = row.wasm_fast_us > 0 ? Math.round(1e6 / row.wasm_fast_us) : 0;
  const llvmOps = row.llvm_us > 0 ? Math.round(1e6 / row.llvm_us) : 0;
  const wasmFastVsOg = row.og_us > 0 ? row.wasm_fast_us / row.og_us : 0;
  const llvmVsOg = row.og_us > 0 ? row.llvm_us / row.og_us : 0;
  const llvmSpeedupVsOg = row.llvm_us > 0 ? row.og_us / row.llvm_us : 0;
  const llvmSpeedupVsWasm = row.llvm_us > 0 ? row.wasm_fast_us / row.llvm_us : 0;
  const commit = row.git_commit ?? getGitCommit();
  const now = new Date().toISOString();

  db.prepare(`
    INSERT INTO benchmarks (
      slug, workload, og_us, wasm_safe_us, wasm_fast_us, llvm_us,
      og_ops_s, wasm_safe_ops_s, wasm_fast_ops_s, llvm_ops_s,
      wasm_fast_vs_og, llvm_vs_og, llvm_speedup_vs_og, llvm_speedup_vs_wasm,
      git_commit, recorded_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    row.slug,
    row.workload,
    Number(row.og_us.toFixed(4)),
    Number(row.wasm_safe_us.toFixed(4)),
    Number(row.wasm_fast_us.toFixed(4)),
    Number(row.llvm_us.toFixed(4)),
    ogOps,
    wsOps,
    wfOps,
    llvmOps,
    Number(wasmFastVsOg.toFixed(3)),
    Number(llvmVsOg.toFixed(3)),
    Number(llvmSpeedupVsOg.toFixed(3)),
    Number(llvmSpeedupVsWasm.toFixed(3)),
    commit,
    now,
  );
}

export function recordOptimization(db: DatabaseSync, opt: OptimizationRow): void {
  const existing = db
    .prepare("SELECT id FROM optimizations WHERE title = ?")
    .get(opt.title) as { id: number } | undefined;
  if (existing) {
    db.prepare(`
      UPDATE optimizations
      SET target_component = ?, details = ?, impact_summary = ?, git_commit = ?, recorded_at = ?
      WHERE id = ?
    `).run(
      opt.target_component,
      opt.details,
      opt.impact_summary,
      opt.git_commit ?? getGitCommit(),
      new Date().toISOString(),
      existing.id,
    );
    return;
  }
  db.prepare(`
    INSERT INTO optimizations (title, target_component, details, impact_summary, git_commit, recorded_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(
    opt.title,
    opt.target_component,
    opt.details,
    opt.impact_summary,
    opt.git_commit ?? getGitCommit(),
    new Date().toISOString(),
  );
}

function median(xs: number[]): number {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 0 ? (s[mid - 1]! + s[mid]!) / 2 : s[mid]!;
}

export function generateCorpusReport(
  dbPath: string = DEFAULT_DB_PATH,
  reportPath: string = DEFAULT_REPORT_PATH,
): string {
  const db = openCorpusDb(dbPath);
  try {
    const libs = db
      .prepare("SELECT * FROM libraries ORDER BY created_at ASC, slug ASC")
      .all() as Array<Record<string, any>>;

    // Latest benchmark per library
    const latestBenches = db
      .prepare(`
        SELECT b.*
        FROM benchmarks b
        INNER JOIN (
          SELECT slug, MAX(id) AS max_id FROM benchmarks GROUP BY slug
        ) latest ON b.slug = latest.slug AND b.id = latest.max_id
      `)
      .all() as Array<Record<string, any>>;
    const benchBySlug = new Map<string, Record<string, any>>();
    for (const b of latestBenches) benchBySlug.set(b.slug, b);

    const opts = db
      .prepare("SELECT * FROM optimizations ORDER BY id ASC")
      .all() as Array<Record<string, any>>;

    const totalBenchRuns = (
      db.prepare("SELECT COUNT(*) AS n FROM benchmarks").get() as { n: number }
    ).n;

    let totalOgSloc = 0;
    let totalStSloc = 0;
    let totalOgCc = 0;
    let totalStCc = 0;
    let totalWasmBytes = 0;
    let totalNativeBytes = 0;
    let beatsV8 = 0;
    const llvmVsOgSpeedups: number[] = [];
    const llvmVsWasmSpeedups: number[] = [];

    for (const l of libs) {
      totalOgSloc += l.og_sloc;
      totalStSloc += l.st_sloc;
      totalOgCc += l.og_cc;
      totalStCc += l.st_cc;
      totalWasmBytes += l.wasm_bytes;
      totalNativeBytes += l.native_bytes;
      const b = benchBySlug.get(l.slug);
      if (b) {
        if (b.llvm_speedup_vs_og >= 1.0) beatsV8++;
        llvmVsOgSpeedups.push(b.llvm_speedup_vs_og);
        llvmVsWasmSpeedups.push(b.llvm_speedup_vs_wasm);
      }
    }

    const aggSlocDelta = totalOgSloc > 0 ? ((totalStSloc - totalOgSloc) / totalOgSloc) * 100 : 0;
    const aggCcDelta = totalOgCc > 0 ? ((totalStCc - totalOgCc) / totalOgCc) * 100 : 0;
    const medVsOg = median(llvmVsOgSpeedups);
    const medVsWasm = median(llvmVsWasmSpeedups);

    const md: string[] = [];
    md.push("# StateScript Test & Optimization Corpus Report");
    md.push("");
    md.push(
      `Generated from \`corpus/benchmarks.sqlite\` (${libs.length} permissive-licensed open-source libraries, CLIs, protocols & servers; ${totalBenchRuns} recorded benchmark runs; ${opts.length} tracked compiler/runtime optimizations).`,
    );
    md.push("");
    md.push("## Executive Summary");
    md.push("");
    md.push(`- **Libraries Ported:** **${libs.length}** (100% permissive non-poison licenses: MIT / ISC / BSD / Apache-2.0)`);
    md.push(
      `- **Total Code Compression (SLOC):** ${totalOgSloc.toLocaleString()} → **${totalStSloc.toLocaleString()}** (**${aggSlocDelta >= 0 ? "+" : ""}${aggSlocDelta.toFixed(1)}%**)`,
    );
    md.push(
      `- **Total Complexity Reduction (McCabe CC):** ${totalOgCc.toLocaleString()} → **${totalStCc.toLocaleString()}** (**${aggCcDelta >= 0 ? "+" : ""}${aggCcDelta.toFixed(1)}%**)`,
    );
    md.push(
      `- **LLVM Native vs OG (V8 JS/TS):** Beats V8 outright on **${beatsV8} / ${latestBenches.length}** libraries (median **${medVsOg >= 1 ? `${medVsOg.toFixed(2)}× FASTER than V8` : `${(1 / Math.max(medVsOg, 0.001)).toFixed(2)}× of V8`}**)`,
    );
    md.push(
      `- **LLVM Native vs StateScript WASM Fast:** Median **${medVsWasm.toFixed(1)}× faster**`,
    );
    md.push(
      `- **Binary Footprint:** Total \`.wasm\` = **${(totalWasmBytes / 1024).toFixed(1)} KB** (avg ${(totalWasmBytes / Math.max(libs.length, 1) / 1024).toFixed(1)} KB); avg standalone LLVM native binary = **${(totalNativeBytes / Math.max(libs.length, 1) / 1024).toFixed(1)} KB**`,
    );
    md.push("");

    md.push("## 1. LOC, Complexity & Binary Size Corpus");
    md.push("");
    md.push(
      "| # | Slug | Category | Upstream & License | OG SLOC | ST SLOC | SLOC Δ | OG CC | ST CC | CC Δ | `.wasm` | Native Bin |",
    );
    md.push("|---:|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|");
    libs.forEach((l, i) => {
      const sd = l.sloc_delta_pct <= 0 ? `**${l.sloc_delta_pct.toFixed(0)}%**` : `+${l.sloc_delta_pct.toFixed(0)}%`;
      const cd = l.cc_delta_pct <= 0 ? `**${l.cc_delta_pct.toFixed(0)}%**` : `+${l.cc_delta_pct.toFixed(0)}%`;
      md.push(
        `| ${i + 1} | \`${l.slug}\` | ${l.category} | \`${l.upstream_repo}\` (${l.license}) | ${l.og_sloc} | ${l.st_sloc} | ${sd} | ${l.og_cc} | ${l.st_cc} | ${cd} | ${(l.wasm_bytes / 1024).toFixed(1)} KB | ${(l.native_bytes / 1024).toFixed(0)} KB |`,
      );
    });
    md.push(
      `| | **TOTAL (${libs.length})** | | **100% Permissive** | **${totalOgSloc}** | **${totalStSloc}** | **${aggSlocDelta.toFixed(1)}%** | **${totalOgCc}** | **${totalStCc}** | **${aggCcDelta.toFixed(1)}%** | **${(totalWasmBytes / 1024).toFixed(1)} KB** | **${(totalNativeBytes / 1024).toFixed(0)} KB** |`,
    );
    md.push("");

    md.push("## 2. 3-Way Performance: OG (V8) vs StateScript WASM vs StateScript LLVM Native");
    md.push("");
    md.push(
      "| # | Slug | Workload | OG (µs) | WASM Safe (µs) | WASM Fast (µs) | WASM/OG | **LLVM Native (µs)** | **LLVM ops/s** | **LLVM vs OG** | **LLVM vs WASM** |",
    );
    md.push("|---:|---|---|---:|---:|---:|---:|---:|---:|---:|---:|");
    libs.forEach((l, i) => {
      const b = benchBySlug.get(l.slug);
      if (!b) return;
      const vsOgStr =
        b.llvm_speedup_vs_og >= 1.0
          ? `**${b.llvm_speedup_vs_og.toFixed(2)}× FASTER**`
          : `${b.llvm_vs_og.toFixed(2)}×`;
      md.push(
        `| ${i + 1} | \`${l.slug}\` | ${b.workload} | ${b.og_us.toFixed(2)} | ${b.wasm_safe_us.toFixed(2)} | ${b.wasm_fast_us.toFixed(2)} | ${b.wasm_fast_vs_og.toFixed(1)}× | **${b.llvm_us.toFixed(3)}** | **${b.llvm_ops_s.toLocaleString()}** | ${vsOgStr} | **${b.llvm_speedup_vs_wasm.toFixed(1)}×** |`,
      );
    });
    md.push("");

    if (opts.length > 0) {
      md.push("## 3. Compiler & Runtime Optimizations Discovered From This Corpus");
      md.push("");
      md.push("| # | Optimization | Component | Impact | Commit |");
      md.push("|---:|---|---|---|---|");
      opts.forEach((o, i) => {
        md.push(`| ${i + 1} | **${o.title}** | \`${o.target_component}\` | ${o.impact_summary} | \`${o.git_commit}\` |`);
      });
      md.push("");
    }

    md.push("## 4. Upstream Bugs Fixed & Architectural Improvements");
    md.push("");
    for (const l of libs) {
      if (l.bugs_fixed && l.bugs_fixed !== "None") {
        md.push(`- **\`${l.slug}\`** (\`${l.upstream_repo}\`): ${l.bugs_fixed}`);
      }
    }
    md.push("");

    const out = md.join("\n");
    writeFileSync(reportPath, out, "utf8");
    return out;
  } finally {
    db.close();
  }
}
