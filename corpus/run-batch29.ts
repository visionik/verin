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
const TMP = mkdtempSync(join(tmpdir(), "ss-batch29-"));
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

writeFileSync(join(TMP, "pretty-bytes.mjs"), readFileSync(join(OG_DIR, "pretty-bytes/index.js"), "utf8"));
writeFileSync(join(TMP, "fuzzy.cjs"), readFileSync(join(OG_DIR, "fuzzy-match/fuzzy.js"), "utf8"));
writeFileSync(join(TMP, "deepmerge.cjs"), readFileSync(join(OG_DIR, "deepmerge/cjs.js"), "utf8"));
// Inline util shims for validator's isFQDN
const fqdnSrc = readFileSync(join(OG_DIR, "valid-domain/isFQDN.js"), "utf8")
  .replace('require("./util/assertString")', '((s) => { if (typeof s !== "string") throw new TypeError(); })')
  .replace('require("./util/merge")', '((a, b) => Object.assign({}, b, a))');
writeFileSync(join(TMP, "isFQDN.cjs"), fqdnSrc);
// Inline author-regex for parse-author (matches jonschlinkert/author-regex capture groups)
const authorSrc = readFileSync(join(OG_DIR, "parse-author/index.js"), "utf8").replace(
  "require('author-regex')",
  "(() => /^([^<(]+?)?[ \\t]*(?:(<)([^>(]+?)>)?[ \\t]*(?:(\\()([^)]+?)\\)|$)/)",
);
writeFileSync(join(TMP, "parse-author.cjs"), authorSrc);

const { default: ogPrettyBytes } = await import(join(TMP, "pretty-bytes.mjs"));
const ogFuzzy = require(join(TMP, "fuzzy.cjs"));
const ogDeepmerge = require(join(TMP, "deepmerge.cjs"));
const ogIsFqdn = require(join(TMP, "isFQDN.cjs"));
const ogParseAuthor = require(join(TMP, "parse-author.cjs"));

const db = openCorpusDb();

try {
  // === 1. pretty-bytes ===
  {
    const sample = 1337000;
    const ogOut = ogPrettyBytes(sample);
    const s = loadWasm("pretty-bytes", {}, "safe");
    const f = loadWasm("pretty-bytes", {}, "fast");
    assert.equal(s.live.view("format", sample, false, false, false), ogOut);
    assert.equal(s.live.view("format", 1048576, false, true, false), ogPrettyBytes(1048576, { binary: true }));
    assert.equal(s.live.view("format", 1337, true, false, true), ogPrettyBytes(1337, { bits: true, signed: true }));

    const ogUs = bench(() => ogPrettyBytes(sample), 100_000);
    const wasmSafeUs = bench(() => s.live.view("format", sample, false, false, false), 6_000);
    const wasmFastUs = bench(() => f.live.view("format", sample, false, false, false), 6_000);
    const nat = compileAndBenchNative("pretty-bytes", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  VerinVal args[4] = { verin_box_f64(1337000.0), VERIN_FALSE, VERIN_FALSE, VERIN_FALSE };
  assert(verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_FORMAT, args, 4)) == ${ogOut.length});
  for (int i = 0; i < 2000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_FORMAT, args, 4); }
  const int N = 250000;
  double t0 = now_ns();
  int sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink += verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_FORMAT, args, 4)); }
  double dt = now_ns() - t0;
  assert(sink == ${ogOut.length} * N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const ogM = measureCode(readFileSync(join(OG_DIR, "pretty-bytes/index.js"), "utf8"));
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "pretty-bytes",
      name: "pretty-bytes",
      upstream_repo: "sindresorhus/pretty-bytes",
      upstream_url: "https://github.com/sindresorhus/pretty-bytes",
      license: "MIT",
      category: "template",
      og_lang: "JavaScript",
      og_sloc: ogM.sloc,
      st_sloc: stM.sloc,
      og_cc: ogM.cc,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Zero-Intl SI/IEC byte & bit formatter with compiled LLVM switch i32 unit tables and exact 3-sig-fig formatting.",
      notes: "Human-readable SI & IEC byte/bit size formatter.",
      st_path: "corpus/ports/pretty-bytes.verin",
      og_path: "corpus/og-sources/pretty-bytes/index.js",
    });
    recordBenchmark(db, { slug: "pretty-bytes", workload: "format(1337000) -> '1.34 MB'", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`pretty-bytes  SLOC ${ogM.sloc}->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  // === 2. fuzzy-match ===
  {
    const list = ["statescript", "start_server", "stream_stats", "static_site", "hello_world"];
    const ogOut = ogFuzzy.filter("sst", list, { pre: "<b>", post: "</b>" });
    const s = loadWasm("fuzzy-match", {}, "safe");
    const f = loadWasm("fuzzy-match", {}, "fast");
    const stOut = s.live.view("filter", "sst", list, "<b>", "</b>");
    assert.equal(stOut.length, ogOut.length);
    assert.equal(stOut[0].original, ogOut[0].original);
    assert.equal(stOut[0].string, ogOut[0].string);
    assert.equal(stOut[0].score, ogOut[0].score);

    const ogUs = bench(() => ogFuzzy.filter("sst", list, { pre: "<b>", post: "</b>" }), 50_000);
    const wasmSafeUs = bench(() => s.live.view("filter", "sst", list, "<b>", "</b>"), 3_000);
    const wasmFastUs = bench(() => f.live.view("filter", "sst", list, "<b>", "</b>"), 3_000);
    const nat = compileAndBenchNative("fuzzy-match", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  VerinVal ls = verin_list_new(h);
  const char* items[5] = {"statescript", "start_server", "stream_stats", "static_site", "hello_world"};
  for (int i = 0; i < 5; i++) verin_list_push(h, ls, verin_str_lit(h, items[i], (uint32_t)strlen(items[i])));
  VerinVal args[4] = {
    verin_promote(h, verin_str_lit(h, "sst", 3)),
    verin_promote(h, ls),
    verin_promote(h, verin_str_lit(h, "<b>", 3)),
    verin_promote(h, verin_str_lit(h, "</b>", 4))
  };
  assert(verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_FILTER, args, 4)) == ${ogOut.length});
  for (int i = 0; i < 1000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_FILTER, args, 4); }
  const int N = 100000;
  double t0 = now_ns();
  int sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink += verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_FILTER, args, 4)); }
  double dt = now_ns() - t0;
  assert(sink == ${ogOut.length} * N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const ogM = measureCode(readFileSync(join(OG_DIR, "fuzzy-match/fuzzy.js"), "utf8"));
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "fuzzy-match",
      name: "fuzzy-match",
      upstream_repo: "myork/fuzzy",
      upstream_url: "https://github.com/myork/fuzzy",
      license: "MIT",
      category: "search",
      og_lang: "JavaScript",
      og_sloc: ogM.sloc,
      st_sloc: stM.sloc,
      og_cc: ogM.cc,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Deterministic single-pass fuzzy subsequence scorer, HTML highlighter & stable ranker with zero temporary char arrays.",
      notes: "Fuzzy subsequence string matcher, scorer & highlighter.",
      st_path: "corpus/ports/fuzzy-match.verin",
      og_path: "corpus/og-sources/fuzzy-match/fuzzy.js",
    });
    recordBenchmark(db, { slug: "fuzzy-match", workload: "filter + highlight 5 candidates for 'sst'", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`fuzzy-match   SLOC ${ogM.sloc}->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  // === 3. deepmerge ===
  {
    const a = { db: { host: "localhost", ports: [5432] }, flags: { fast: true } };
    const b = { db: { port: 5433, ports: [5433] }, flags: { safe: true }, mode: "prod" };
    const ogOut = ogDeepmerge(a, b);
    const s = loadWasm("deepmerge", {}, "safe");
    const f = loadWasm("deepmerge", {}, "fast");
    assert.deepEqual(s.live.view("merge", a, b), ogOut);

    const ogUs = bench(() => ogDeepmerge(a, b), 60_000);
    const wasmSafeUs = bench(() => s.live.view("merge", a, b), 3_000);
    const wasmFastUs = bench(() => f.live.view("merge", a, b), 3_000);
    const nat = compileAndBenchNative("deepmerge", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  const char* ja = ${JSON.stringify(JSON.stringify(a))};
  const char* jb = ${JSON.stringify(JSON.stringify(b))};
  VerinVal args[2] = {
    verin_promote(h, verin_json_decode(h, verin_str_lit(h, ja, (uint32_t)strlen(ja)))),
    verin_promote(h, verin_json_decode(h, verin_str_lit(h, jb, (uint32_t)strlen(jb))))
  };
  assert(verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_MERGE, args, 2)) == 3);
  for (int i = 0; i < 1000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_MERGE, args, 2); }
  const int N = 120000;
  double t0 = now_ns();
  int sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink += verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_MERGE, args, 2)); }
  double dt = now_ns() - t0;
  assert(sink == 3 * N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const ogM = measureCode(readFileSync(join(OG_DIR, "deepmerge/cjs.js"), "utf8"));
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "deepmerge",
      name: "deepmerge",
      upstream_repo: "TehShrike/deepmerge",
      upstream_url: "https://github.com/TehShrike/deepmerge",
      license: "MIT",
      category: "algorithm",
      og_lang: "JavaScript",
      og_sloc: ogM.sloc,
      st_sloc: stM.sloc,
      og_cc: ogM.cc,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Immutable recursive JSON deep merge blocking __proto__/constructor/prototype at every depth with max_depth=32 DoS bound.",
      notes: "Immutable recursive nested JSON object & array deep merger.",
      st_path: "corpus/ports/deepmerge.verin",
      og_path: "corpus/og-sources/deepmerge/cjs.js",
    });
    recordBenchmark(db, { slug: "deepmerge", workload: "deep merge 2 nested config records + arrays", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`deepmerge     SLOC ${ogM.sloc}->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  // === 4. valid-domain ===
  {
    const cases: Array<[string, boolean]> = [
      ["api.v2.statescript.dev", true],
      ["-bad.example.com", false],
      ["example.123", false],
      ["xn--nxasmq6b.example.org", true],
    ];
    const s = loadWasm("valid-domain", {}, "safe");
    const f = loadWasm("valid-domain", {}, "fast");
    for (const [d, exp] of cases) {
      assert.equal(ogIsFqdn(d), exp);
      assert.equal(s.live.view("is_fqdn", d, true, false, false), exp, `mismatch on ${d}`);
    }

    const sample = "api.v2.statescript.dev";
    const ogUs = bench(() => ogIsFqdn(sample), 100_000);
    const wasmSafeUs = bench(() => s.live.view("is_fqdn", sample, true, false, false), 5_000);
    const wasmFastUs = bench(() => f.live.view("is_fqdn", sample, true, false, false), 5_000);
    const nat = compileAndBenchNative("valid-domain", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  VerinVal args[4] = { verin_promote(h, verin_str_lit(h, ${JSON.stringify(sample)}, ${sample.length})), VERIN_TRUE, VERIN_FALSE, VERIN_FALSE };
  assert(verin_machine_eval_view(m, VERIN_VIEW_IS_FQDN, args, 4) == VERIN_TRUE);
  for (int i = 0; i < 2000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_IS_FQDN, args, 4); }
  const int N = 200000;
  double t0 = now_ns();
  int sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink += (verin_machine_eval_view(m, VERIN_VIEW_IS_FQDN, args, 4) == VERIN_TRUE); }
  double dt = now_ns() - t0;
  assert(sink == N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const ogM = measureCode(readFileSync(join(OG_DIR, "valid-domain/isFQDN.js"), "utf8"));
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "valid-domain",
      name: "valid-domain",
      upstream_repo: "validatorjs/validator.js",
      upstream_url: "https://github.com/validatorjs/validator.js/blob/master/src/lib/isFQDN.js",
      license: "MIT",
      category: "networking",
      og_lang: "JavaScript",
      og_sloc: ogM.sloc,
      st_sloc: stM.sloc,
      og_cc: ogM.cc,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Zero-RegExp RFC 1035/1123 FQDN validator enforcing 253-byte max domain length (missing in OG!) and strict label/TLD/Punycode rules.",
      notes: "RFC 1035/1123 FQDN DNS domain name validator.",
      st_path: "corpus/ports/valid-domain.verin",
      og_path: "corpus/og-sources/valid-domain/isFQDN.js",
    });
    recordBenchmark(db, { slug: "valid-domain", workload: "is_fqdn('api.v2.statescript.dev')", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`valid-domain  SLOC ${ogM.sloc}->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  // === 5. parse-author ===
  {
    const sample = "Jon Schlinkert <jon@example.com> (https://github.com/jonschlinkert)";
    const ogOut = ogParseAuthor(sample);
    const s = loadWasm("parse-author", {}, "safe");
    const f = loadWasm("parse-author", {}, "fast");
    assert.deepEqual(s.live.view("parse", sample), ogOut);

    const ogUs = bench(() => ogParseAuthor(sample), 80_000);
    const wasmSafeUs = bench(() => s.live.view("parse", sample), 4_000);
    const wasmFastUs = bench(() => f.live.view("parse", sample), 4_000);
    const nat = compileAndBenchNative("parse-author", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  VerinVal sv = verin_promote(h, verin_str_lit(h, ${JSON.stringify(sample)}, ${sample.length}));
  assert(verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_PARSE, &sv, 1)) == 3);
  for (int i = 0; i < 2000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_PARSE, &sv, 1); }
  const int N = 150000;
  double t0 = now_ns();
  int sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink += verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_PARSE, &sv, 1)); }
  double dt = now_ns() - t0;
  assert(sink == 3 * N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const ogM = measureCode(readFileSync(join(OG_DIR, "parse-author/index.js"), "utf8"));
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "parse-author",
      name: "parse-author",
      upstream_repo: "jonschlinkert/parse-author",
      upstream_url: "https://github.com/jonschlinkert/parse-author",
      license: "MIT",
      category: "parser",
      og_lang: "JavaScript",
      og_sloc: ogM.sloc,
      st_sloc: stM.sloc,
      og_cc: ogM.cc,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Zero-RegExp single-pass package.json author string parser eliminating author-regex dependency and ReDoS backtracking.",
      notes: "npm/package.json author string parser ('Name <email> (url)').",
      st_path: "corpus/ports/parse-author.verin",
      og_path: "corpus/og-sources/parse-author/index.js",
    });
    recordBenchmark(db, { slug: "parse-author", workload: "parse 'Name <email> (url)' author string", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`parse-author  SLOC ${ogM.sloc}->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  generateCorpusReport();
  console.log("\nBatch 29 complete: 5 libraries verified, benchmarked, and saved -> 153 LIBRARIES IN CORPUS!!");
} finally {
  db.close();
  rmSync(TMP, { recursive: true, force: true });
}
