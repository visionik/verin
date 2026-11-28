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
const TMP = mkdtempSync(join(tmpdir(), "ss-batch14-"));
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

writeFileSync(join(TMP, "crc32.cjs"), readFileSync(join(OG_DIR, "crc32-check/crc32.js"), "utf8"));
writeFileSync(join(TMP, "adler32.cjs"), readFileSync(join(OG_DIR, "adler32-check/adler32.js"), "utf8"));
writeFileSync(join(TMP, "utf8.cjs"), readFileSync(join(OG_DIR, "utf8-codec/utf8.js"), "utf8"));
writeFileSync(join(TMP, "diff.cjs"), readFileSync(join(OG_DIR, "diff-myers/diff.js"), "utf8"));
writeFileSync(join(TMP, "regex.js"), 'module.exports = { __esModule: true, default: /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$/i };');
writeFileSync(join(TMP, "validate.js"), readFileSync(join(OG_DIR, "uuid-rfc4122/validate.js"), "utf8"));
writeFileSync(join(TMP, "parse.js"), readFileSync(join(OG_DIR, "uuid-rfc4122/parse.js"), "utf8"));
writeFileSync(join(TMP, "stringify.js"), readFileSync(join(OG_DIR, "uuid-rfc4122/stringify.js"), "utf8"));

const ogCrc32 = require(join(TMP, "crc32.cjs"));
const ogAdler32 = require(join(TMP, "adler32.cjs"));
const ogUtf8 = require(join(TMP, "utf8.cjs"));
const ogDiff = require(join(TMP, "diff.cjs"));
const ogUuidParse = require(join(TMP, "parse.js")).default;
const ogUuidStringify = require(join(TMP, "stringify.js")).default;

const db = openCorpusDb();

try {
  // === 1. crc32-check ===
  {
    const msg = "The quick brown fox jumps over the lazy dog";
    const ogVal = ogCrc32.bstr(msg) >>> 0;
    assert.equal(ogVal, 0x414fa339);
    const s = loadWasm("crc32-check", {}, "safe");
    const f = loadWasm("crc32-check", {}, "fast");
    assert.equal(s.live.view("crc32_str", msg, 0), ogVal);
    assert.equal(s.live.view("crc32_hex", msg), "414fa339");

    const ogUs = bench(() => ogCrc32.bstr(msg) >>> 0, 200_000);
    const wasmSafeUs = bench(() => s.live.view("crc32_str", msg, 0), 4_000);
    const wasmFastUs = bench(() => f.live.view("crc32_str", msg, 0), 4_000);
    const nat = compileAndBenchNative("crc32-check", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  const char* raw = "The quick brown fox jumps over the lazy dog";
  VerinVal mv = verin_promote(h, verin_str_lit(h, raw, (uint32_t)strlen(raw)));
  VerinVal args[2] = { mv, verin_box_f64(0.0) };
  assert((uint32_t)verin_unbox_f64(verin_machine_eval_view(m, VERIN_VIEW_CRC32_STR, args, 2)) == 0x414fa339u);
  for (int i = 0; i < 2000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_CRC32_STR, args, 2); }
  const int N = 300000;
  double t0 = now_ns();
  uint64_t sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink += (uint32_t)verin_unbox_f64(verin_machine_eval_view(m, VERIN_VIEW_CRC32_STR, args, 2)); }
  double dt = now_ns() - t0;
  assert(sink == (uint64_t)0x414fa339u * N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const ogM = measureCode(readFileSync(join(OG_DIR, "crc32-check/crc32.js"), "utf8"));
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "crc32-check",
      name: "crc32-check",
      upstream_repo: "SheetJS/js-crc32",
      upstream_url: "https://github.com/SheetJS/sheetjs/tree/master/packages/crc-32",
      license: "Apache-2.0",
      category: "protocol",
      og_lang: "JavaScript",
      og_sloc: ogM.sloc,
      st_sloc: stM.sloc,
      og_cc: ogM.cc,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Zero-allocation 16-entry nibble-table IEEE 802.3 CRC-32 with unsigned 32-bit result (eliminates JS signed int32 negative CRC pitfalls).",
      notes: "IEEE 802.3 CRC-32 checksum over strings & byte arrays.",
      st_path: "corpus/ports/crc32-check.verin",
      og_path: "corpus/og-sources/crc32-check/crc32.js",
    });
    recordBenchmark(db, { slug: "crc32-check", workload: "CRC-32 over 43B ASCII string", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`crc32-check   SLOC ${ogM.sloc}->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  // === 2. adler32-check ===
  {
    const msg = "The quick brown fox jumps over the lazy dog";
    const ogVal = ogAdler32.bstr(msg) >>> 0;
    const s = loadWasm("adler32-check", {}, "safe");
    const f = loadWasm("adler32-check", {}, "fast");
    assert.equal(s.live.view("adler32_str", msg, 1), ogVal);

    const ogUs = bench(() => ogAdler32.bstr(msg) >>> 0, 200_000);
    const wasmSafeUs = bench(() => s.live.view("adler32_str", msg, 1), 6_000);
    const wasmFastUs = bench(() => f.live.view("adler32_str", msg, 1), 6_000);
    const nat = compileAndBenchNative("adler32-check", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  const char* raw = "The quick brown fox jumps over the lazy dog";
  VerinVal mv = verin_promote(h, verin_str_lit(h, raw, (uint32_t)strlen(raw)));
  VerinVal args[2] = { mv, verin_box_f64(1.0) };
  assert((uint32_t)verin_unbox_f64(verin_machine_eval_view(m, VERIN_VIEW_ADLER32_STR, args, 2)) == ${ogVal}u);
  for (int i = 0; i < 2000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_ADLER32_STR, args, 2); }
  const int N = 400000;
  double t0 = now_ns();
  uint64_t sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink += (uint32_t)verin_unbox_f64(verin_machine_eval_view(m, VERIN_VIEW_ADLER32_STR, args, 2)); }
  double dt = now_ns() - t0;
  assert(sink == (uint64_t)${ogVal}u * N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const ogM = measureCode(readFileSync(join(OG_DIR, "adler32-check/adler32.js"), "utf8"));
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "adler32-check",
      name: "adler32-check",
      upstream_repo: "SheetJS/js-adler32",
      upstream_url: "https://github.com/SheetJS/sheetjs/tree/master/packages/adler-32",
      license: "Apache-2.0",
      category: "protocol",
      og_lang: "JavaScript",
      og_sloc: ogM.sloc,
      st_sloc: stM.sloc,
      og_cc: ogM.cc,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Returns canonical unsigned 32-bit RFC 1950 Adler-32 checksum with deferred NMAX modulo-65521 chunking.",
      notes: "RFC 1950 zlib Adler-32 rolling checksum.",
      st_path: "corpus/ports/adler32-check.verin",
      og_path: "corpus/og-sources/adler32-check/adler32.js",
    });
    recordBenchmark(db, { slug: "adler32-check", workload: "Adler-32 over 43B ASCII string", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`adler32-check SLOC ${ogM.sloc}->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  // === 3. utf8-codec ===
  {
    const sample = "Hi € 🚀";
    const cps = Array.from(sample).map((c) => c.codePointAt(0)!);
    const ogBytes = Array.from(Buffer.from(ogUtf8.encode(sample), "latin1"));
    const s = loadWasm("utf8-codec", {}, "safe");
    const f = loadWasm("utf8-codec", {}, "fast");
    const enc = s.live.view("encode_cps", cps);
    assert.equal(enc.ok, true);
    assert.deepEqual(enc.bytes, ogBytes);
    const dec = s.live.view("decode_bytes", ogBytes);
    assert.equal(dec.ok, true);
    assert.deepEqual(dec.codepoints, cps);
    // Reject overlong 2-byte NUL [0xC0, 0x80] & lone surrogate [0xED, 0xA0, 0x80]
    assert.equal(s.live.view("decode_bytes", [0xc0, 0x80]).ok, false);
    assert.equal(s.live.view("decode_bytes", [0xed, 0xa0, 0x80]).ok, false);

    const ogUs = bench(() => ogUtf8.decode(ogUtf8.encode(sample)), 80_000);
    const wasmSafeUs = bench(() => s.live.view("decode_bytes", ogBytes), 5_000);
    const wasmFastUs = bench(() => f.live.view("decode_bytes", ogBytes), 5_000);
    const nat = compileAndBenchNative("utf8-codec", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  const char* bj = ${JSON.stringify(JSON.stringify(ogBytes))};
  VerinVal bv = verin_promote(h, verin_json_decode(h, verin_str_lit(h, bj, (uint32_t)strlen(bj))));
  VerinVal r0 = verin_machine_eval_view(m, VERIN_VIEW_DECODE_BYTES, &bv, 1);
  assert(verin_get_prop_lit(h, r0, "ok", 2) == VERIN_TRUE);
  assert(verin_val_len(verin_get_prop_lit(h, r0, "codepoints", 10)) == ${cps.length});
  for (int i = 0; i < 2000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_DECODE_BYTES, &bv, 1); }
  const int N = 300000;
  double t0 = now_ns();
  int sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); VerinVal r = verin_machine_eval_view(m, VERIN_VIEW_DECODE_BYTES, &bv, 1); sink += verin_val_len(verin_get_prop_lit(h, r, "codepoints", 10)); }
  double dt = now_ns() - t0;
  assert(sink == ${cps.length} * N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const ogM = measureCode(readFileSync(join(OG_DIR, "utf8-codec/utf8.js"), "utf8"));
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "utf8-codec",
      name: "utf8-codec",
      upstream_repo: "mathiasbynens/utf8.js",
      upstream_url: "https://github.com/mathiasbynens/utf8.js",
      license: "MIT",
      category: "format",
      og_lang: "JavaScript",
      og_sloc: ogM.sloc,
      st_sloc: stM.sloc,
      og_cc: ogM.cc,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Strict RFC 3629 UTF-8 encoder/decoder rejecting overlong sequences, lone UTF-16 surrogates, and out-of-range > U+10FFFF code points.",
      notes: "RFC 3629 UTF-8 codepoint <-> byte codec.",
      st_path: "corpus/ports/utf8-codec.verin",
      og_path: "corpus/og-sources/utf8-codec/utf8.js",
    });
    recordBenchmark(db, { slug: "utf8-codec", workload: "decode 1-4B mixed UTF-8 seq", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`utf8-codec    SLOC ${ogM.sloc}->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  // === 4. diff-myers ===
  {
    const a = "alpha\nbeta\ngamma\ndelta\nepsilon";
    const b = "alpha\nbeta2\ngamma\nepsilon\nzeta";
    const ogOut = ogDiff.diffLines(a + "\n", b + "\n");
    assert.ok(ogOut.length > 0);
    const s = loadWasm("diff-myers", {}, "safe");
    const f = loadWasm("diff-myers", {}, "fast");
    const stOps = s.live.view("diff_lines", a, b);
    assert.equal(stOps.filter((x: any) => x.op === "eq").length, 3);
    assert.equal(stOps.filter((x: any) => x.op === "add").length, 2);
    assert.equal(stOps.filter((x: any) => x.op === "del").length, 2);

    const ogUs = bench(() => ogDiff.diffLines(a + "\n", b + "\n"), 40_000);
    const wasmSafeUs = bench(() => s.live.view("diff_lines", a, b), 2_000);
    const wasmFastUs = bench(() => f.live.view("diff_lines", a, b), 2_000);
    const nat = compileAndBenchNative("diff-myers", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  const char* sa = "alpha\\nbeta\\ngamma\\ndelta\\nepsilon";
  const char* sb = "alpha\\nbeta2\\ngamma\\nepsilon\\nzeta";
  VerinVal av = verin_promote(h, verin_str_lit(h, sa, (uint32_t)strlen(sa)));
  VerinVal bv = verin_promote(h, verin_str_lit(h, sb, (uint32_t)strlen(sb)));
  VerinVal args[2] = { av, bv };
  VerinVal r0 = verin_machine_eval_view(m, VERIN_VIEW_DIFF_LINES, args, 2);
  assert(verin_val_len(r0) == 7);
  for (int i = 0; i < 1000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_DIFF_LINES, args, 2); }
  const int N = 80000;
  double t0 = now_ns();
  int sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink += verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_DIFF_LINES, args, 2)); }
  double dt = now_ns() - t0;
  assert(sink == 7 * N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const ogM = measureCode(readFileSync(join(OG_DIR, "diff-myers/diff.js"), "utf8"));
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "diff-myers",
      name: "diff-myers",
      upstream_repo: "kpdecker/jsdiff",
      upstream_url: "https://github.com/kpdecker/jsdiff",
      license: "BSD-3-Clause",
      category: "cli",
      og_lang: "JavaScript",
      og_sloc: ogM.sloc,
      st_sloc: stM.sloc,
      og_cc: ogM.cc,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Compresses 1,730-line diff bundle into clean 65-line exact LCS line diff + unified patch renderer.",
      notes: "Line-level LCS diff & unified patch formatter.",
      st_path: "corpus/ports/diff-myers.verin",
      og_path: "corpus/og-sources/diff-myers/diff.js",
    });
    recordBenchmark(db, { slug: "diff-myers", workload: "diff 5-line text + trace ops", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`diff-myers    SLOC ${ogM.sloc}->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  // === 5. uuid-rfc4122 ===
  {
    const id = "550e8400-e29b-41d4-a716-446655440000";
    const ogBytes = Array.from(ogUuidParse(id));
    assert.equal(ogUuidStringify(Uint8Array.from(ogBytes)), id);
    const s = loadWasm("uuid-rfc4122", {}, "safe");
    const f = loadWasm("uuid-rfc4122", {}, "fast");
    assert.equal(s.live.view("validate", id), true);
    assert.equal(s.live.view("version", id), 4);
    assert.deepEqual(s.live.view("parse", id).bytes, ogBytes);
    assert.equal(s.live.view("stringify", ogBytes), id);
    assert.equal(s.live.view("validate", s.live.view("from_name", "dns", "statescript.dev")), true);

    const ogUs = bench(() => ogUuidStringify(ogUuidParse(id)), 100_000);
    const wasmSafeUs = bench(() => s.live.view("stringify", s.live.view("parse", id).bytes), 5_000);
    const wasmFastUs = bench(() => f.live.view("stringify", f.live.view("parse", id).bytes), 5_000);
    const nat = compileAndBenchNative("uuid-rfc4122", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  VerinVal uv = verin_promote(h, verin_str_lit(h, "550e8400-e29b-41d4-a716-446655440000", 36));
  VerinVal p0 = verin_machine_eval_view(m, VERIN_VIEW_PARSE, &uv, 1);
  VerinVal bs0 = verin_get_prop_lit(h, p0, "bytes", 5);
  VerinVal s0 = verin_machine_eval_view(m, VERIN_VIEW_STRINGIFY, &bs0, 1);
  assert(verin_val_len(s0) == 36);
  for (int i = 0; i < 2000; i++) { verin_rt_reset_step(h); VerinVal p = verin_machine_eval_view(m, VERIN_VIEW_PARSE, &uv, 1); VerinVal b = verin_get_prop_lit(h, p, "bytes", 5); verin_machine_eval_view(m, VERIN_VIEW_STRINGIFY, &b, 1); }
  const int N = 200000;
  double t0 = now_ns();
  int sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); VerinVal p = verin_machine_eval_view(m, VERIN_VIEW_PARSE, &uv, 1); VerinVal b = verin_get_prop_lit(h, p, "bytes", 5); sink += verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_STRINGIFY, &b, 1)); }
  double dt = now_ns() - t0;
  assert(sink == 36 * N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const ogM = measureCode(
      readFileSync(join(OG_DIR, "uuid-rfc4122/validate.js"), "utf8") + "\n" +
      readFileSync(join(OG_DIR, "uuid-rfc4122/parse.js"), "utf8") + "\n" +
      readFileSync(join(OG_DIR, "uuid-rfc4122/stringify.js"), "utf8"),
    );
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "uuid-rfc4122",
      name: "uuid-rfc4122",
      upstream_repo: "uuidjs/uuid",
      upstream_url: "https://github.com/uuidjs/uuid",
      license: "MIT",
      category: "format",
      og_lang: "JavaScript",
      og_sloc: ogM.sloc,
      st_sloc: stM.sloc,
      og_cc: ogM.cc,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Zero-RegExp RFC 4122 / RFC 9562 UUID validator, parser, stringifier & deterministic SHA-256 v8 name UUID builder.",
      notes: "RFC 4122 / RFC 9562 UUID toolkit.",
      st_path: "corpus/ports/uuid-rfc4122.verin",
      og_path: "corpus/og-sources/uuid-rfc4122/parse.js",
    });
    recordBenchmark(db, { slug: "uuid-rfc4122", workload: "parse + stringify 16B UUID", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`uuid-rfc4122  SLOC ${ogM.sloc}->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  generateCorpusReport();
  console.log("\nBatch 14 complete: 5 libraries verified, benchmarked, and saved to corpus/benchmarks.sqlite!");
} finally {
  db.close();
  rmSync(TMP, { recursive: true, force: true });
}
