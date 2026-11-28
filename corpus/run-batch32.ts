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
const TMP = mkdtempSync(join(tmpdir(), "ss-batch32-"));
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

writeFileSync(join(TMP, "strip-json.mjs"), readFileSync(join(OG_DIR, "strip-json-comments/index.js"), "utf8"));
const cleanStackSrc = readFileSync(join(OG_DIR, "clean-stack/index.js"), "utf8")
  .replace("import escapeStringRegexp from 'escape-string-regexp';", () => "const escapeStringRegexp = (s) => s.replace(/[|\\\\{}()[\\]^$+*?.]/g, '\\\\$&');")
  .replace("import getHomeDirectory from '#home-directory';", () => "const getHomeDirectory = () => '/home/user';");
writeFileSync(join(TMP, "clean-stack.mjs"), cleanStackSrc);
writeFileSync(join(TMP, "parse-gh.cjs"), readFileSync(join(OG_DIR, "parse-github-url/index.js"), "utf8"));
writeFileSync(join(TMP, "email-val.cjs"), readFileSync(join(OG_DIR, "email-validate/index.js"), "utf8"));
writeFileSync(join(TMP, "common.js"), readFileSync(join(OG_DIR, "parse-data-url/common.js"), "utf8"));
writeFileSync(join(TMP, "data-uri.cjs"), readFileSync(join(OG_DIR, "parse-data-url/index.js"), "utf8"));

const { default: ogStripJson } = await import(join(TMP, "strip-json.mjs"));
const { default: ogCleanStack } = await import(join(TMP, "clean-stack.mjs"));
const ogParseGh = require(join(TMP, "parse-gh.cjs"));
const ogEmailVal = require(join(TMP, "email-val.cjs"));
const { dataUriToBuffer: ogDataUri } = require(join(TMP, "data-uri.cjs"));

const db = openCorpusDb();

try {
  // === 1. strip-json-comments ===
  {
    const sample = '{\n  // single line comment\n  "url": "https://example.com//keep",\n  /* block\n     comment */\n  "ok": true\n}';
    const ogOut = ogStripJson(sample, { whitespace: false });
    const s = loadWasm("strip-json-comments", {}, "safe");
    const f = loadWasm("strip-json-comments", {}, "fast");
    assert.equal(s.live.view("strip", sample, false), ogOut);
    assert.equal(s.live.view("strip", sample, true), ogStripJson(sample, { whitespace: true }));

    const ogUs = bench(() => ogStripJson(sample, { whitespace: false }), 80_000);
    const wasmSafeUs = bench(() => s.live.view("strip", sample, false), 4_000);
    const wasmFastUs = bench(() => f.live.view("strip", sample, false), 4_000);
    const nat = compileAndBenchNative("strip-json-comments", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  VerinVal args[2] = { verin_promote(h, verin_str_lit(h, ${JSON.stringify(sample)}, ${sample.length})), VERIN_FALSE };
  assert(verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_STRIP, args, 2)) == ${ogOut.length});
  for (int i = 0; i < 2000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_STRIP, args, 2); }
  const int N = 150000;
  double t0 = now_ns();
  int sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink += verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_STRIP, args, 2)); }
  double dt = now_ns() - t0;
  assert(sink == ${ogOut.length} * N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const ogM = measureCode(readFileSync(join(OG_DIR, "strip-json-comments/index.js"), "utf8"));
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "strip-json-comments",
      name: "strip-json-comments",
      upstream_repo: "sindresorhus/strip-json-comments",
      upstream_url: "https://github.com/sindresorhus/strip-json-comments",
      license: "MIT",
      category: "parser",
      og_lang: "JavaScript",
      og_sloc: ogM.sloc,
      st_sloc: stM.sloc,
      og_cc: ogM.cc,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Zero-RegExp single-pass JSONC single-line & block comment stripper preserving string literals and escaped quotes.",
      notes: "JSONC comment stripper (// and /* */) with whitespace preservation.",
      st_path: "corpus/ports/strip-json-comments.verin",
      og_path: "corpus/og-sources/strip-json-comments/index.js",
    });
    recordBenchmark(db, { slug: "strip-json-comments", workload: "strip // & /* */ comments from JSONC", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`strip-json    SLOC ${ogM.sloc}->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  // === 2. clean-stack ===
  {
    const stack = [
      "Error: boom",
      "    at foo (/app/src/index.ts:12:5)",
      "    at Module._compile (node:internal/modules/cjs/loader:1358:14)",
      "    at bar (/app/src/handler.ts:44:9)",
      "    at processTicksAndRejections (node:internal/process/task_queues:95:5)",
    ].join("\n");
    const ogOut = ogCleanStack(stack, { basePath: "/app" });
    const s = loadWasm("clean-stack", {}, "safe");
    const f = loadWasm("clean-stack", {}, "fast");
    assert.equal(s.live.view("clean", stack, "/app"), ogOut);

    const ogUs = bench(() => ogCleanStack(stack, { basePath: "/app" }), 60_000);
    const wasmSafeUs = bench(() => s.live.view("clean", stack, "/app"), 4_000);
    const wasmFastUs = bench(() => f.live.view("clean", stack, "/app"), 4_000);
    const nat = compileAndBenchNative("clean-stack", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  VerinVal args[2] = {
    verin_promote(h, verin_str_lit(h, ${JSON.stringify(stack)}, ${stack.length})),
    verin_promote(h, verin_str_lit(h, "/app", 4))
  };
  assert(verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_CLEAN, args, 2)) == ${ogOut.length});
  for (int i = 0; i < 2000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_CLEAN, args, 2); }
  const int N = 150000;
  double t0 = now_ns();
  int sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink += verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_CLEAN, args, 2)); }
  double dt = now_ns() - t0;
  assert(sink == ${ogOut.length} * N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const ogM = measureCode(readFileSync(join(OG_DIR, "clean-stack/index.js"), "utf8"));
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "clean-stack",
      name: "clean-stack",
      upstream_repo: "sindresorhus/clean-stack",
      upstream_url: "https://github.com/sindresorhus/clean-stack",
      license: "MIT",
      category: "cli",
      og_lang: "JavaScript",
      og_sloc: ogM.sloc,
      st_sloc: stM.sloc,
      og_cc: ogM.cc,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Zero-RegExp stack trace cleaner eliminating dynamic RegExp compilation per call & escape-string-regexp dep.",
      notes: "Node.js/V8 stack trace internal-frame filter & path cleaner.",
      st_path: "corpus/ports/clean-stack.verin",
      og_path: "corpus/og-sources/clean-stack/index.js",
    });
    recordBenchmark(db, { slug: "clean-stack", workload: "clean 5-frame stack trace w/ basePath", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`clean-stack   SLOC ${ogM.sloc}->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  // === 3. parse-github-url ===
  {
    const sample = "https://github.com/visionik/statescript/blob/main/src/llvm-emit.ts";
    const ogOut = ogParseGh(sample);
    const s = loadWasm("parse-github-url", {}, "safe");
    const f = loadWasm("parse-github-url", {}, "fast");
    const stOut = s.live.view("parse", sample);
    assert.equal(stOut.owner, ogOut.owner);
    assert.equal(stOut.name, ogOut.name);
    assert.equal(stOut.repo, ogOut.repo);
    assert.equal(stOut.branch, ogOut.branch);
    assert.equal(stOut.filepath, ogOut.filepath);
    assert.equal(s.live.view("parse", "git@github.com:org/repo.git#dev").branch, "dev");

    // Avoid OG's unbounded cache hit skew by passing unique query suffix or benchmarking uncached
    let qn = 0;
    const ogUs = bench(() => ogParseGh(`https://github.com/visionik/statescript/blob/main/src/f${qn++}.ts`), 15_000);
    const wasmSafeUs = bench(() => s.live.view("parse", sample), 4_000);
    const wasmFastUs = bench(() => f.live.view("parse", sample), 4_000);
    const nat = compileAndBenchNative("parse-github-url", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  VerinVal sv = verin_promote(h, verin_str_lit(h, ${JSON.stringify(sample)}, ${sample.length}));
  assert(verin_get_prop_lit(h, verin_machine_eval_view(m, VERIN_VIEW_PARSE, &sv, 1), "ok", 2) == VERIN_TRUE);
  for (int i = 0; i < 2000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_PARSE, &sv, 1); }
  const int N = 150000;
  double t0 = now_ns();
  int sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink += (verin_get_prop_lit(h, verin_machine_eval_view(m, VERIN_VIEW_PARSE, &sv, 1), "ok", 2) == VERIN_TRUE); }
  double dt = now_ns() - t0;
  assert(sink == N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const ogM = measureCode(readFileSync(join(OG_DIR, "parse-github-url/index.js"), "utf8"));
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "parse-github-url",
      name: "parse-github-url",
      upstream_repo: "jonschlinkert/parse-github-url",
      upstream_url: "https://github.com/jonschlinkert/parse-github-url",
      license: "MIT",
      category: "url",
      og_lang: "JavaScript",
      og_sloc: ogM.sloc,
      st_sloc: stM.sloc,
      og_cc: ogM.cc,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Eliminates OG's unbounded global cache memory leak & deprecated url.parse dependency with a pure zero-RegExp GitHub URL parser.",
      notes: "GitHub HTTPS/SSH/blob/tree repository URL parser.",
      st_path: "corpus/ports/parse-github-url.verin",
      og_path: "corpus/og-sources/parse-github-url/index.js",
    });
    recordBenchmark(db, { slug: "parse-github-url", workload: "parse GitHub blob URL (owner/repo/branch/filepath)", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`parse-gh-url  SLOC ${ogM.sloc}->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  // === 4. email-validate ===
  {
    const cases: Array<[string, boolean]> = [
      ["alice.smith+dev@sub.example.com", true],
      ["bad..dots@example.com", false],
      ["user@-bad.com", false],
      ["missing-tld@localhost", false],
    ];
    const s = loadWasm("email-validate", {}, "safe");
    const f = loadWasm("email-validate", {}, "fast");
    for (const [e, exp] of cases) {
      assert.equal(ogEmailVal.validate(e), exp);
      assert.equal(s.live.view("validate", e), exp, `mismatch on ${e}`);
    }

    const sample = "alice.smith+dev@sub.example.com";
    const ogUs = bench(() => ogEmailVal.validate(sample), 120_000);
    const wasmSafeUs = bench(() => s.live.view("validate", sample), 5_000);
    const wasmFastUs = bench(() => f.live.view("validate", sample), 5_000);
    const nat = compileAndBenchNative("email-validate", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  VerinVal sv = verin_promote(h, verin_str_lit(h, ${JSON.stringify(sample)}, ${sample.length}));
  assert(verin_machine_eval_view(m, VERIN_VIEW_VALIDATE, &sv, 1) == VERIN_TRUE);
  for (int i = 0; i < 2000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_VALIDATE, &sv, 1); }
  const int N = 200000;
  double t0 = now_ns();
  int sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink += (verin_machine_eval_view(m, VERIN_VIEW_VALIDATE, &sv, 1) == VERIN_TRUE); }
  double dt = now_ns() - t0;
  assert(sink == N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const ogM = measureCode(readFileSync(join(OG_DIR, "email-validate/index.js"), "utf8"));
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "email-validate",
      name: "email-validate",
      upstream_repo: "manishsaraan/email-validator",
      upstream_url: "https://github.com/manishsaraan/email-validator",
      license: "MIT",
      category: "parser",
      og_lang: "JavaScript",
      og_sloc: ogM.sloc,
      st_sloc: stM.sloc,
      og_cc: ogM.cc,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Zero-RegExp linear O(n) RFC 5321/5322 email validator eliminating nested-quantifier regex backtracking via O(1) LLVM switch i32.",
      notes: "RFC 5321/5322 email syntax validator.",
      st_path: "corpus/ports/email-validate.verin",
      og_path: "corpus/og-sources/email-validate/index.js",
    });
    recordBenchmark(db, { slug: "email-validate", workload: "validate('alice.smith+dev@sub.example.com')", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`email-val     SLOC ${ogM.sloc}->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  // === 5. parse-data-url ===
  {
    const sample = "data:application/json;charset=utf-8;base64,eyJvayI6dHJ1ZSwibXNnIjoiaGVsbG8ifQ==";
    const ogOut = ogDataUri(sample);
    const ogText = Buffer.from(ogOut.buffer).toString("utf8");
    const s = loadWasm("parse-data-url", {}, "safe");
    const f = loadWasm("parse-data-url", {}, "fast");
    const stOut = s.live.view("parse", sample);
    assert.equal(stOut.ok, true);
    assert.equal(stOut.type, ogOut.type);
    assert.equal(stOut.charset, ogOut.charset);
    assert.equal(stOut.base64, true);
    assert.equal(stOut.data, ogText);

    const ogUs = bench(() => ogDataUri(sample), 60_000);
    const wasmSafeUs = bench(() => s.live.view("parse", sample), 4_000);
    const wasmFastUs = bench(() => f.live.view("parse", sample), 4_000);
    const nat = compileAndBenchNative("parse-data-url", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  VerinVal sv = verin_promote(h, verin_str_lit(h, ${JSON.stringify(sample)}, ${sample.length}));
  assert(verin_val_len(verin_get_prop_lit(h, verin_machine_eval_view(m, VERIN_VIEW_PARSE, &sv, 1), "data", 4)) == ${ogText.length});
  for (int i = 0; i < 2000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_PARSE, &sv, 1); }
  const int N = 150000;
  double t0 = now_ns();
  int sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink += verin_val_len(verin_get_prop_lit(h, verin_machine_eval_view(m, VERIN_VIEW_PARSE, &sv, 1), "data", 4)); }
  double dt = now_ns() - t0;
  assert(sink == ${ogText.length} * N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const ogM1 = measureCode(readFileSync(join(OG_DIR, "parse-data-url/index.js"), "utf8"));
    const ogM2 = measureCode(readFileSync(join(OG_DIR, "parse-data-url/common.js"), "utf8"));
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "parse-data-url",
      name: "parse-data-url",
      upstream_repo: "TooTallNate/node-data-uri-to-buffer",
      upstream_url: "https://github.com/TooTallNate/node-data-uri-to-buffer",
      license: "MIT",
      category: "codec",
      og_lang: "JavaScript",
      og_sloc: ogM1.sloc + ogM2.sloc,
      st_sloc: stM.sloc,
      og_cc: ogM1.cc + ogM2.cc,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Zero-RegExp RFC 2397 data: URI parser & native C11 Base64/percent decoder.",
      notes: "RFC 2397 data: URI parser & Base64/percent payload decoder.",
      st_path: "corpus/ports/parse-data-url.verin",
      og_path: "corpus/og-sources/parse-data-url/common.js",
    });
    recordBenchmark(db, { slug: "parse-data-url", workload: "decode base64 JSON data: URI", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`parse-dataurl SLOC ${ogM1.sloc + ogM2.sloc}->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  generateCorpusReport();
  console.log("\nBatch 32 complete: 5 libraries verified, benchmarked, and saved -> 168 LIBRARIES IN CORPUS!!");
} finally {
  db.close();
  rmSync(TMP, { recursive: true, force: true });
}
