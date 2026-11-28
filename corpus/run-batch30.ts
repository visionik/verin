import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { buildNativeBinary, compile, createLiveMachine } from "../src/index.ts";
import {
  generateCorpusReport,
  measureCode,
  openCorpusDb,
  recordBenchmark,
  upsertLibrary,
} from "./db.ts";

const OG_DIR = join(import.meta.dirname, "og-sources");
const ST_DIR = join(import.meta.dirname, "ports");
const TMP = mkdtempSync(join(tmpdir(), "ss-batch30-"));
const require = createRequire(import.meta.url);

function bench(fn: (i: number) => void, iters: number, warmup = 300): number {
  for (let i = 0; i < warmup; i++) fn(i);
  const t0 = performance.now();
  for (let i = 0; i < iters; i++) fn(i);
  return ((performance.now() - t0) * 1000) / iters;
}

const BENCH_HEADER = `
#define _POSIX_C_SOURCE 199309L
#include <assert.h>
#include <stdio.h>
#include <string.h>
#include <time.h>
#include "machine.h"

static double now_ns(void) {
  struct timespec ts;
  clock_gettime(CLOCK_MONOTONIC, &ts);
  return (double)ts.tv_sec * 1e9 + (double)ts.tv_nsec;
}
`;

function compileAndBenchNative(slug: string, driverC: string): { us: number; nativeBytes: number } {
  const src = readFileSync(join(ST_DIR, `${slug}.verin`), "utf8");
  const { checked } = compile(src, { baseDir: ST_DIR });
  const exe = join(TMP, `${slug}_bench`);
  buildNativeBinary(checked, { mode: "fast", kind: "exe", outPath: exe, driverCSource: driverC });
  const out = execFileSync(exe, { encoding: "utf8" }).trim();
  const cli = join(TMP, `${slug}_cli`);
  buildNativeBinary(checked, { mode: "fast", kind: "exe", outPath: cli });
  return { us: Number(out), nativeBytes: statSync(cli).size };
}

function loadWasm(slug: string, inputs: Record<string, any> = {}, mode: "safe" | "fast" = "safe") {
  const src = readFileSync(join(ST_DIR, `${slug}.verin`), "utf8");
  const { wasm } = compile(src, { baseDir: ST_DIR, mode });
  const live = createLiveMachine(wasm, inputs, { mode, recordJournal: false, fuelLimit: 50_000_000 });
  return { wasm, live, src };
}

writeFileSync(join(TMP, "escape-latex.cjs"), readFileSync(join(OG_DIR, "escape-latex/index.js"), "utf8"));
writeFileSync(join(TMP, "natural-compare.cjs"), readFileSync(join(OG_DIR, "natural-compare/index.js"), "utf8"));
writeFileSync(join(TMP, "decamelize.mjs"), readFileSync(join(OG_DIR, "decamelize/index.js"), "utf8"));
writeFileSync(join(TMP, "title-case.mjs"), readFileSync(join(OG_DIR, "title-case/index.js"), "utf8"));
writeFileSync(join(TMP, "normalize-path.cjs"), readFileSync(join(OG_DIR, "normalize-path/index.js"), "utf8"));

const ogEscLatex = require(join(TMP, "escape-latex.cjs"));
const ogNatCmp = require(join(TMP, "natural-compare.cjs"));
const { default: ogDecamelize } = await import(join(TMP, "decamelize.mjs"));
const { titleCase: ogTitleCase } = await import(join(TMP, "title-case.mjs"));
const ogNormPath = require(join(TMP, "normalize-path.cjs"));

const db = openCorpusDb();

try {
  // === 1. escape-latex ===
  {
    const sample = "Price: $100 & 20% off #1_deal {a^b}~\\end";
    const ogOut = ogEscLatex(sample);
    const s = loadWasm("escape-latex", {}, "safe");
    const f = loadWasm("escape-latex", {}, "fast");
    assert.equal(s.live.view("escape", sample, false), ogOut);

    const ogUs = bench(() => ogEscLatex(sample), 40_000);
    const wasmSafeUs = bench(() => s.live.view("escape", sample, false), 4_000);
    const wasmFastUs = bench(() => f.live.view("escape", sample, false), 4_000);
    const nat = compileAndBenchNative("escape-latex", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  VerinVal args[2] = { verin_promote(h, verin_str_lit(h, ${JSON.stringify(sample)}, ${sample.length})), VERIN_FALSE };
  assert(verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_ESCAPE, args, 2)) == ${ogOut.length});
  for (int i = 0; i < 2000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_ESCAPE, args, 2); }
  const int N = 200000;
  double t0 = now_ns();
  int sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink += verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_ESCAPE, args, 2)); }
  double dt = now_ns() - t0;
  assert(sink == ${ogOut.length} * N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const ogM = measureCode(readFileSync(join(OG_DIR, "escape-latex/index.js"), "utf8"));
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "escape-latex",
      name: "escape-latex",
      upstream_repo: "dangmai/escape-latex",
      upstream_url: "https://github.com/dangmai/escape-latex",
      license: "MIT",
      category: "template",
      og_lang: "JavaScript",
      og_sloc: ogM.sloc,
      st_sloc: stM.sloc,
      og_cc: ogM.cc,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Replaces OG's O(n^2) slice loop across 10 keys with single-pass O(n) LLVM switch i32 char dispatch.",
      notes: "O(n) LaTeX special-character escaper.",
      st_path: "corpus/ports/escape-latex.verin",
      og_path: "corpus/og-sources/escape-latex/index.js",
    });
    recordBenchmark(db, { slug: "escape-latex", workload: "escape 40-char LaTeX string w/ 10 specials", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`escape-latex  SLOC ${ogM.sloc}->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  // === 2. natural-compare ===
  {
    const list = ["file10.txt", "file2.txt", "file1.txt", "file20.txt", "file3.txt"];
    const ogSorted = [...list].sort(ogNatCmp);
    const s = loadWasm("natural-compare", {}, "safe");
    const f = loadWasm("natural-compare", {}, "fast");
    assert.deepEqual(s.live.view("sort", list), ogSorted);
    assert.equal(s.live.view("compare", "release-v1.2.10", "release-v1.2.2"), 1);

    const ogUs = bench(() => ogNatCmp("release-v1.2.10", "release-v1.2.2"), 120_000);
    const wasmSafeUs = bench(() => s.live.view("compare", "release-v1.2.10", "release-v1.2.2"), 5_000);
    const wasmFastUs = bench(() => f.live.view("compare", "release-v1.2.10", "release-v1.2.2"), 5_000);
    const nat = compileAndBenchNative("natural-compare", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  VerinVal args[2] = {
    verin_promote(h, verin_str_lit(h, "release-v1.2.10", 15)),
    verin_promote(h, verin_str_lit(h, "release-v1.2.2", 14))
  };
  assert(verin_unbox_i32(verin_machine_eval_view(m, VERIN_VIEW_COMPARE, args, 2)) == 1);
  for (int i = 0; i < 2000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_COMPARE, args, 2); }
  const int N = 250000;
  double t0 = now_ns();
  int sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink += verin_unbox_i32(verin_machine_eval_view(m, VERIN_VIEW_COMPARE, args, 2)); }
  double dt = now_ns() - t0;
  assert(sink == N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const ogM = measureCode(readFileSync(join(OG_DIR, "natural-compare/index.js"), "utf8"));
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "natural-compare",
      name: "natural-compare",
      upstream_repo: "litejs/natural-compare-lite",
      upstream_url: "https://github.com/litejs/natural-compare-lite",
      license: "MIT",
      category: "algorithm",
      og_lang: "JavaScript",
      og_sloc: ogM.sloc,
      st_sloc: stM.sloc,
      og_cc: ogM.cc,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Pure natural alphanumeric comparator & sorter avoiding OG's global String.alphabet mutation.",
      notes: "Natural alphanumeric comparator & sorter ('file2' < 'file10').",
      st_path: "corpus/ports/natural-compare.verin",
      og_path: "corpus/og-sources/natural-compare/index.js",
    });
    recordBenchmark(db, { slug: "natural-compare", workload: "compare('release-v1.2.10', 'release-v1.2.2')", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`natural-cmp   SLOC ${ogM.sloc}->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  // === 3. decamelize ===
  {
    const sample = "dataForUSACountiesAndXMLHttpRequest";
    const ogOut = ogDecamelize(sample);
    const s = loadWasm("decamelize", {}, "safe");
    const f = loadWasm("decamelize", {}, "fast");
    assert.equal(s.live.view("convert", sample, "_", false), ogOut);
    assert.equal(s.live.view("convert", "dataForUSACounties", "_", true), ogDecamelize("dataForUSACounties", { preserveConsecutiveUppercase: true }));

    const ogUs = bench(() => ogDecamelize(sample), 60_000);
    const wasmSafeUs = bench(() => s.live.view("convert", sample, "_", false), 4_000);
    const wasmFastUs = bench(() => f.live.view("convert", sample, "_", false), 4_000);
    const nat = compileAndBenchNative("decamelize", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  VerinVal args[3] = {
    verin_promote(h, verin_str_lit(h, ${JSON.stringify(sample)}, ${sample.length})),
    verin_promote(h, verin_str_lit(h, "_", 1)),
    VERIN_FALSE
  };
  assert(verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_CONVERT, args, 3)) == ${ogOut.length});
  for (int i = 0; i < 2000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_CONVERT, args, 3); }
  const int N = 200000;
  double t0 = now_ns();
  int sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink += verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_CONVERT, args, 3)); }
  double dt = now_ns() - t0;
  assert(sink == ${ogOut.length} * N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const ogM = measureCode(readFileSync(join(OG_DIR, "decamelize/index.js"), "utf8"));
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "decamelize",
      name: "decamelize",
      upstream_repo: "sindresorhus/decamelize",
      upstream_url: "https://github.com/sindresorhus/decamelize",
      license: "MIT",
      category: "cli",
      og_lang: "JavaScript",
      og_sloc: ogM.sloc,
      st_sloc: stM.sloc,
      og_cc: ogM.cc,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Zero-RegExp single-pass decamelizer eliminating 4 Unicode lookbehind/lookahead regex passes.",
      notes: "Acronym-aware camelCase/PascalCase to snake_case converter.",
      st_path: "corpus/ports/decamelize.verin",
      og_path: "corpus/og-sources/decamelize/index.js",
    });
    recordBenchmark(db, { slug: "decamelize", workload: "decamelize('dataForUSACountiesAndXMLHttpRequest')", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`decamelize    SLOC ${ogM.sloc}->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  // === 4. title-case ===
  {
    const sample = "a guide to building fast state-of-the-art compilers with iPhone and example.com";
    const ogOut = ogTitleCase(sample);
    const s = loadWasm("title-case", {}, "safe");
    const f = loadWasm("title-case", {}, "fast");
    assert.equal(s.live.view("title_case", sample), ogOut);

    const ogUs = bench(() => ogTitleCase(sample), 25_000);
    const wasmSafeUs = bench(() => s.live.view("title_case", sample), 3_000);
    const wasmFastUs = bench(() => f.live.view("title_case", sample), 3_000);
    const nat = compileAndBenchNative("title-case", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  VerinVal sv = verin_promote(h, verin_str_lit(h, ${JSON.stringify(sample)}, ${sample.length}));
  assert(verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_TITLE_CASE, &sv, 1)) == ${ogOut.length});
  for (int i = 0; i < 1000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_TITLE_CASE, &sv, 1); }
  const int N = 120000;
  double t0 = now_ns();
  int sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink += verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_TITLE_CASE, &sv, 1)); }
  double dt = now_ns() - t0;
  assert(sink == ${ogOut.length} * N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const ogM = measureCode(readFileSync(join(OG_DIR, "title-case/index.js"), "utf8"));
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "title-case",
      name: "title-case",
      upstream_repo: "blakeembrey/change-case",
      upstream_url: "https://github.com/blakeembrey/change-case/tree/main/packages/title-case",
      license: "MIT",
      category: "template",
      og_lang: "JavaScript",
      og_sloc: ogM.sloc,
      st_sloc: stM.sloc,
      og_cc: ogM.cc,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Zero-RegExp AP/Chicago English Title Case formatter eliminating matchAll/Unicode regexes and preserving brand casing and domains.",
      notes: "AP/Chicago English Title Case formatter.",
      st_path: "corpus/ports/title-case.verin",
      og_path: "corpus/og-sources/title-case/index.js",
    });
    recordBenchmark(db, { slug: "title-case", workload: "title_case 12-word sentence w/ hyphens & brands", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`title-case    SLOC ${ogM.sloc}->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  // === 5. normalize-path ===
  {
    const sample = "\\\\?\\C:\\Users\\\\alice//projects\\statescript///";
    const ogOut = ogNormPath(sample);
    const s = loadWasm("normalize-path", {}, "safe");
    const f = loadWasm("normalize-path", {}, "fast");
    assert.equal(s.live.view("normalize", sample, true), ogOut);
    assert.equal(s.live.view("normalize", "foo\\\\bar///baz/", false), ogNormPath("foo\\\\bar///baz/", false));

    const ogUs = bench(() => ogNormPath(sample), 120_000);
    const wasmSafeUs = bench(() => s.live.view("normalize", sample, true), 5_000);
    const wasmFastUs = bench(() => f.live.view("normalize", sample, true), 5_000);
    const nat = compileAndBenchNative("normalize-path", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  VerinVal args[2] = { verin_promote(h, verin_str_lit(h, ${JSON.stringify(sample)}, ${sample.length})), VERIN_TRUE };
  assert(verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_NORMALIZE, args, 2)) == ${ogOut.length});
  for (int i = 0; i < 2000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_NORMALIZE, args, 2); }
  const int N = 200000;
  double t0 = now_ns();
  int sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink += verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_NORMALIZE, args, 2)); }
  double dt = now_ns() - t0;
  assert(sink == ${ogOut.length} * N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const ogM = measureCode(readFileSync(join(OG_DIR, "normalize-path/index.js"), "utf8"));
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "normalize-path",
      name: "normalize-path",
      upstream_repo: "jonschlinkert/normalize-path",
      upstream_url: "https://github.com/jonschlinkert/normalize-path",
      license: "MIT",
      category: "path",
      og_lang: "JavaScript",
      og_sloc: ogM.sloc,
      st_sloc: stM.sloc,
      og_cc: ogM.cc,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Zero-RegExp single-pass path normalizer preserving Win32 device namespaces (\\\\?\\) without split/join intermediate arrays.",
      notes: "Cross-platform Windows/POSIX path slash normalizer.",
      st_path: "corpus/ports/normalize-path.verin",
      og_path: "corpus/og-sources/normalize-path/index.js",
    });
    recordBenchmark(db, { slug: "normalize-path", workload: "normalize Win32 namespace path w/ mixed slashes", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`normalize-pth SLOC ${ogM.sloc}->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  generateCorpusReport();
  console.log("\nBatch 30 complete: 5 libraries verified, benchmarked, and saved -> 158 LIBRARIES IN CORPUS!!");
} finally {
  db.close();
  rmSync(TMP, { recursive: true, force: true });
}
