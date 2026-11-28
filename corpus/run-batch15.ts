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
const TMP = mkdtempSync(join(tmpdir(), "ss-batch15-"));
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

// Prepare runnable OG modules
writeFileSync(
  join(TMP, "color-string.cjs"),
  readFileSync(join(OG_DIR, "color-parse/index.js"), "utf8")
    .replace("var colorNames = require('color-name');", "var colorNames = { red: [255,0,0], blue: [0,0,255] };")
    .replace("var swizzle = require('simple-swizzle');", "var swizzle = { wrap: (fn) => (...a) => fn(a.flat()) };"),
);
writeFileSync(join(TMP, "filesize.cjs"), readFileSync(join(OG_DIR, "human-filesize/filesize.cjs"), "utf8"));
writeFileSync(join(TMP, "escape-html.cjs"), readFileSync(join(OG_DIR, "escape-html/index.js"), "utf8"));
writeFileSync(join(TMP, "toposort.cjs"), readFileSync(join(OG_DIR, "toposort-dag/index.js"), "utf8"));
writeFileSync(join(TMP, "base-x.cjs"), readFileSync(join(OG_DIR, "base58-btc/index.js"), "utf8"));

const ogColor = require(join(TMP, "color-string.cjs"));
const { filesize: ogFilesize } = require(join(TMP, "filesize.cjs"));
const ogEscapeHtml = require(join(TMP, "escape-html.cjs"));
const ogToposort = require(join(TMP, "toposort.cjs"));
const ogBase58 = require(join(TMP, "base-x.cjs"))("123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz");

const db = openCorpusDb();

try {
  // === 1. color-parse ===
  {
    const sample = "rgba(30, 144, 255, 0.75)";
    const ogOut = ogColor.get(sample);
    const s = loadWasm("color-parse", {}, "safe");
    const f = loadWasm("color-parse", {}, "fast");
    const stOut = s.live.view("parse", sample);
    assert.equal(stOut.ok, true);
    assert.deepEqual([stOut.r, stOut.g, stOut.b, stOut.a], ogOut.value);
    assert.equal(s.live.view("to_hex", stOut.r, stOut.g, stOut.b), "#1E90FF");
    assert.equal(s.live.view("parse", "#1e90ff").g, 144);

    const ogUs = bench(() => ogColor.get(sample), 80_000);
    const wasmSafeUs = bench(() => s.live.view("parse", sample), 5_000);
    const wasmFastUs = bench(() => f.live.view("parse", sample), 5_000);
    const nat = compileAndBenchNative("color-parse", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  const char* raw = "rgba(30, 144, 255, 0.75)";
  VerinVal cv = verin_promote(h, verin_str_lit(h, raw, (uint32_t)strlen(raw)));
  VerinVal r0 = verin_machine_eval_view(m, VERIN_VIEW_PARSE, &cv, 1);
  assert(verin_unbox_i32(verin_get_prop_lit(h, r0, "g", 1)) == 144);
  for (int i = 0; i < 1000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_PARSE, &cv, 1); }
  const int N = 150000;
  double t0 = now_ns();
  long long sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); VerinVal r = verin_machine_eval_view(m, VERIN_VIEW_PARSE, &cv, 1); sink += verin_unbox_i32(verin_get_prop_lit(h, r, "g", 1)); }
  double dt = now_ns() - t0;
  assert(sink == 144LL * N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const ogM = measureCode(readFileSync(join(OG_DIR, "color-parse/index.js"), "utf8"));
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "color-parse",
      name: "color-parse",
      upstream_repo: "Qix-/color-string",
      upstream_url: "https://github.com/Qix-/color-string",
      license: "MIT",
      category: "parser",
      og_lang: "JavaScript",
      og_sloc: ogM.sloc,
      st_sloc: stM.sloc,
      og_cc: ogM.cc,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Zero-RegExp CSS hex/rgb/rgba color parser & hex formatter with strict [0..255] channel clamping.",
      notes: "CSS color string parser & hex formatter.",
      st_path: "corpus/ports/color-parse.verin",
      og_path: "corpus/og-sources/color-parse/index.js",
    });
    recordBenchmark(db, { slug: "color-parse", workload: "parse rgba(30, 144, 255, 0.75)", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`color-parse   SLOC ${ogM.sloc}->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  // === 2. human-filesize ===
  {
    const bytes = 1572864; // 1.5 MiB
    const ogOut = ogFilesize(bytes, { standard: "iec" });
    const s = loadWasm("human-filesize", {}, "safe");
    const f = loadWasm("human-filesize", {}, "fast");
    const stOut = s.live.view("format", bytes, "iec", 2);
    assert.equal(stOut, ogOut);
    assert.equal(s.live.view("format", 500, "jedec", 2), "500 B");

    const ogUs = bench(() => ogFilesize(bytes, { standard: "iec" }), 80_000);
    const wasmSafeUs = bench(() => s.live.view("format", bytes, "iec", 2), 6_000);
    const wasmFastUs = bench(() => f.live.view("format", bytes, "iec", 2), 6_000);
    const nat = compileAndBenchNative("human-filesize", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  VerinVal std = verin_promote(h, verin_str_lit(h, "iec", 3));
  VerinVal args[3] = { verin_box_f64(1572864.0), std, verin_box_f64(2.0) };
  VerinVal r0 = verin_machine_eval_view(m, VERIN_VIEW_FORMAT, args, 3);
  assert(verin_val_len(r0) == 7);
  for (int i = 0; i < 2000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_FORMAT, args, 3); }
  const int N = 300000;
  double t0 = now_ns();
  int sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink += verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_FORMAT, args, 3)); }
  double dt = now_ns() - t0;
  assert(sink == 7 * N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const ogM = measureCode(readFileSync(join(OG_DIR, "human-filesize/filesize.cjs"), "utf8"));
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "human-filesize",
      name: "human-filesize",
      upstream_repo: "avoidwork/filesize.js",
      upstream_url: "https://github.com/avoidwork/filesize.js",
      license: "BSD-3-Clause",
      category: "cli",
      og_lang: "JavaScript",
      og_sloc: ogM.sloc,
      st_sloc: stM.sloc,
      og_cc: ogM.cc,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Compresses 237-line UMD filesize formatter into pure zero-RegExp IEC/SI/JEDEC formatter.",
      notes: "Human-readable IEC/SI file size formatter.",
      st_path: "corpus/ports/human-filesize.verin",
      og_path: "corpus/og-sources/human-filesize/filesize.cjs",
    });
    recordBenchmark(db, { slug: "human-filesize", workload: "format(1.5 MiB, iec)", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`filesize      SLOC ${ogM.sloc}->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  // === 3. escape-html ===
  {
    const sample = `<div class="alert" data-x='a&b'>Hello & welcome!</div>`;
    const ogOut = ogEscapeHtml(sample);
    const s = loadWasm("escape-html", {}, "safe");
    const f = loadWasm("escape-html", {}, "fast");
    const stOut = s.live.view("escape", sample);
    assert.equal(stOut, ogOut);
    assert.equal(s.live.view("unescape", stOut), sample);

    const ogUs = bench(() => ogEscapeHtml(sample), 150_000);
    const wasmSafeUs = bench(() => s.live.view("escape", sample), 6_000);
    const wasmFastUs = bench(() => f.live.view("escape", sample), 6_000);
    const nat = compileAndBenchNative("escape-html", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  const char* raw = "<div class=\\"alert\\" data-x='a&b'>Hello & welcome!</div>";
  VerinVal sv = verin_promote(h, verin_str_lit(h, raw, (uint32_t)strlen(raw)));
  VerinVal r0 = verin_machine_eval_view(m, VERIN_VIEW_ESCAPE, &sv, 1);
  int expected = verin_val_len(r0);
  assert(expected == ${ogOut.length});
  for (int i = 0; i < 2000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_ESCAPE, &sv, 1); }
  const int N = 250000;
  double t0 = now_ns();
  int sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink += verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_ESCAPE, &sv, 1)); }
  double dt = now_ns() - t0;
  assert(sink == expected * N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const ogM = measureCode(readFileSync(join(OG_DIR, "escape-html/index.js"), "utf8"));
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "escape-html",
      name: "escape-html",
      upstream_repo: "component/escape-html",
      upstream_url: "https://github.com/component/escape-html",
      license: "MIT",
      category: "template",
      og_lang: "JavaScript",
      og_sloc: ogM.sloc,
      st_sloc: stM.sloc,
      og_cc: ogM.cc,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Zero-RegExp single-pass HTML escaper with zero-copy clean-string bailout plus symmetric entity unescaper.",
      notes: "HTML entity escaper & unescaper.",
      st_path: "corpus/ports/escape-html.verin",
      og_path: "corpus/og-sources/escape-html/index.js",
    });
    recordBenchmark(db, { slug: "escape-html", workload: "escape 54B HTML snippet (9 entities)", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`escape-html   SLOC ${ogM.sloc}->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  // === 4. toposort-dag ===
  {
    const edges = [["parse", "check"], ["check", "ir"], ["ir", "wasm"], ["ir", "llvm"], ["wasm", "pkg"], ["llvm", "pkg"]];
    const ogOut = ogToposort(edges);
    assert.equal(ogOut.length, 6);
    const s = loadWasm("toposort-dag", {}, "safe");
    const f = loadWasm("toposort-dag", {}, "fast");
    const stOut = s.live.view("sort", edges);
    assert.equal(stOut.ok, true);
    assert.equal(stOut.order.length, 6);
    for (const [u, v] of edges) assert.ok(stOut.order.indexOf(u) < stOut.order.indexOf(v));
    assert.equal(s.live.view("sort", [["a", "b"], ["b", "a"]]).ok, false);

    const ogUs = bench(() => ogToposort(edges), 50_000);
    const wasmSafeUs = bench(() => s.live.view("sort", edges), 3_000);
    const wasmFastUs = bench(() => f.live.view("sort", edges), 3_000);
    const nat = compileAndBenchNative("toposort-dag", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  const char* ej = ${JSON.stringify(JSON.stringify(edges))};
  VerinVal ev = verin_promote(h, verin_json_decode(h, verin_str_lit(h, ej, (uint32_t)strlen(ej))));
  VerinVal r0 = verin_machine_eval_view(m, VERIN_VIEW_SORT, &ev, 1);
  assert(verin_get_prop_lit(h, r0, "ok", 2) == VERIN_TRUE);
  assert(verin_val_len(verin_get_prop_lit(h, r0, "order", 5)) == 6);
  for (int i = 0; i < 1000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_SORT, &ev, 1); }
  const int N = 100000;
  double t0 = now_ns();
  int sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); VerinVal r = verin_machine_eval_view(m, VERIN_VIEW_SORT, &ev, 1); sink += verin_val_len(verin_get_prop_lit(h, r, "order", 5)); }
  double dt = now_ns() - t0;
  assert(sink == 6 * N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const ogM = measureCode(readFileSync(join(OG_DIR, "toposort-dag/index.js"), "utf8"));
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "toposort-dag",
      name: "toposort-dag",
      upstream_repo: "marcelklehr/toposort",
      upstream_url: "https://github.com/marcelklehr/toposort",
      license: "MIT",
      category: "scheduler",
      og_lang: "JavaScript",
      og_sloc: ogM.sloc,
      st_sloc: stM.sloc,
      og_cc: ogM.cc,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Returns structured {ok, order, error} on cycles instead of throwing; prefixes keys to prevent __proto__/constructor collisions.",
      notes: "Kahn's algorithm DAG topological sort & cycle detector.",
      st_path: "corpus/ports/toposort-dag.verin",
      og_path: "corpus/og-sources/toposort-dag/index.js",
    });
    recordBenchmark(db, { slug: "toposort-dag", workload: "toposort 6-node 6-edge DAG", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`toposort-dag  SLOC ${ogM.sloc}->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  // === 5. base58-btc ===
  {
    const bytes = [0, 0, 72, 101, 108, 108, 111, 32, 87, 111, 114, 108, 100]; // \0\0Hello World
    const ogOut = ogBase58.encode(Uint8Array.from(bytes));
    const s = loadWasm("base58-btc", {}, "safe");
    const f = loadWasm("base58-btc", {}, "fast");
    const stOut = s.live.view("encode", bytes);
    assert.equal(stOut, ogOut);
    const dec = s.live.view("decode", stOut);
    assert.equal(dec.ok, true);
    assert.deepEqual(dec.bytes, bytes);
    assert.equal(s.live.view("decode", "0OIl").ok, false);

    const ogUs = bench(() => ogBase58.encode(Uint8Array.from(bytes)), 100_000);
    const wasmSafeUs = bench(() => s.live.view("encode", bytes), 3_000);
    const wasmFastUs = bench(() => f.live.view("encode", bytes), 3_000);
    const nat = compileAndBenchNative("base58-btc", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  const char* bj = ${JSON.stringify(JSON.stringify(bytes))};
  VerinVal bv = verin_promote(h, verin_json_decode(h, verin_str_lit(h, bj, (uint32_t)strlen(bj))));
  VerinVal r0 = verin_machine_eval_view(m, VERIN_VIEW_ENCODE, &bv, 1);
  assert(verin_val_len(r0) == ${ogOut.length});
  for (int i = 0; i < 1000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_ENCODE, &bv, 1); }
  const int N = 80000;
  double t0 = now_ns();
  int sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink += verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_ENCODE, &bv, 1)); }
  double dt = now_ns() - t0;
  assert(sink == ${ogOut.length} * N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const ogM = measureCode(readFileSync(join(OG_DIR, "base58-btc/index.js"), "utf8"));
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "base58-btc",
      name: "base58-btc",
      upstream_repo: "cryptocoinjs/base-x",
      upstream_url: "https://github.com/cryptocoinjs/base-x",
      license: "MIT",
      category: "format",
      og_lang: "JavaScript",
      og_sloc: ogM.sloc,
      st_sloc: stM.sloc,
      og_cc: ogM.cc,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Bitcoin/IPFS Base58 encoder/decoder preserving leading 0x00 bytes and returning structured errors on ambiguous chars (0,O,I,l).",
      notes: "Bitcoin / IPFS Base58 encoder & decoder.",
      st_path: "corpus/ports/base58-btc.verin",
      og_path: "corpus/og-sources/base58-btc/index.js",
    });
    recordBenchmark(db, { slug: "base58-btc", workload: "Base58 encode 13B payload", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`base58-btc    SLOC ${ogM.sloc}->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  generateCorpusReport();
  console.log("\nBatch 15 complete: 5 libraries verified, benchmarked, and saved to corpus/benchmarks.sqlite!");
} finally {
  db.close();
  rmSync(TMP, { recursive: true, force: true });
}
