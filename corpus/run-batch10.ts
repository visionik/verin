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
const TMP = mkdtempSync(join(tmpdir(), "ss-batch10-"));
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
writeFileSync(join(TMP, "ulid.cjs"), readFileSync(join(OG_DIR, "ulid-codec/index.js"), "utf8"));
writeFileSync(join(TMP, "levenshtein.cjs"), readFileSync(join(OG_DIR, "levenshtein/index.js"), "utf8"));
writeFileSync(join(TMP, "varint-enc.cjs"), readFileSync(join(OG_DIR, "varint-leb128/encode.js"), "utf8"));
writeFileSync(join(TMP, "varint-dec.cjs"), readFileSync(join(OG_DIR, "varint-leb128/decode.js"), "utf8"));
writeFileSync(
  join(TMP, "base32-enc.mjs"),
  readFileSync(join(OG_DIR, "base32-rfc4648/encode.js"), "utf8")
    .replace("import toDataView from 'to-data-view'", "const toDataView = (b) => new DataView(b.buffer, b.byteOffset, b.byteLength);"),
);
writeFileSync(join(TMP, "luhn.cjs"), readFileSync(join(OG_DIR, "luhn-card/luhn.js"), "utf8"));

const ogUlid = require(join(TMP, "ulid.cjs"));
const ogLev = require(join(TMP, "levenshtein.cjs"));
const ogVarEnc = require(join(TMP, "varint-enc.cjs"));
const ogVarDec = require(join(TMP, "varint-dec.cjs"));
const { default: ogB32Enc } = await import(join(TMP, "base32-enc.mjs"));
const ogLuhn = require(join(TMP, "luhn.cjs"));

const db = openCorpusDb();

try {
  // === 1. ulid-codec ===
  {
    const ts = 1700000000000;
    const sampleId = ogUlid.encodeTime(ts, 10) + "0123456789ABCDEF";
    assert.equal(ogUlid.decodeTime(sampleId), ts);
    const s = loadWasm("ulid-codec", {}, "safe");
    const f = loadWasm("ulid-codec", {}, "fast");
    assert.equal(s.live.view("encode_time", ts), ogUlid.encodeTime(ts, 10));
    assert.equal(s.live.view("decode_time", sampleId).time, ts);
    const e1 = s.live.step({ name: "next", args: [ts, "000000000000000A"] }).emits[0].args[0];
    const e2 = s.live.step({ name: "next", args: [ts, "000000000000000A"] }).emits[0].args[0];
    assert.ok(e2 > e1 && e2.endsWith("000000000000000B"));

    const ogUs = bench(() => ogUlid.decodeTime(sampleId), 100_000);
    const wasmSafeUs = bench(() => s.live.view("decode_time", sampleId), 8_000);
    const wasmFastUs = bench(() => f.live.view("decode_time", sampleId), 8_000);
    const nat = compileAndBenchNative("ulid-codec", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  const char* raw = "${sampleId}";
  VerinVal id = verin_promote(h, verin_str_lit(h, raw, 26));
  VerinVal args[1] = { id };
  VerinVal r0 = verin_machine_eval_view(m, VERIN_VIEW_DECODE_TIME, args, 1);
  assert(verin_get_prop_lit(h, r0, "ok", 2) == VERIN_TRUE);
  for (int i = 0; i < 2000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_DECODE_TIME, args, 1); }
  const int N = 400000;
  double t0 = now_ns();
  double sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); VerinVal r = verin_machine_eval_view(m, VERIN_VIEW_DECODE_TIME, args, 1); sink += verin_unbox_f64(verin_get_prop_lit(h, r, "time", 4)); }
  double dt = now_ns() - t0;
  assert(sink > 0);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const ogM = measureCode(readFileSync(join(OG_DIR, "ulid-codec/index.js"), "utf8"));
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "ulid-codec",
      name: "ulid-codec",
      upstream_repo: "ulid/javascript",
      upstream_url: "https://github.com/ulid/javascript",
      license: "MIT",
      category: "format",
      og_lang: "JavaScript",
      og_sloc: ogM.sloc,
      st_sloc: stM.sloc,
      og_cc: ogM.cc,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Durable monotonic ULID statechart with formal last_time >= 0 invariant, O(1) charCode Crockford lookup (no string split/reverse), and strict 48-bit overflow rejection.",
      notes: "Crockford Base32 ULID codec & monotonic generator.",
      st_path: "corpus/ports/ulid-codec.verin",
      og_path: "corpus/og-sources/ulid-codec/index.js",
    });
    recordBenchmark(db, { slug: "ulid-codec", workload: "decodeTime(26-char ULID)", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`ulid-codec    SLOC ${ogM.sloc}->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  // === 2. levenshtein ===
  {
    const a = "implementation", b = "interpolation";
    const ogOut = ogLev(a, b);
    const s = loadWasm("levenshtein", {}, "safe");
    const f = loadWasm("levenshtein", {}, "fast");
    assert.equal(s.live.view("distance", a, b), ogOut);
    assert.equal(s.live.view("distance", "kitten", "sitting"), 3);

    const ogUs = bench(() => ogLev(a, b), 100_000);
    const wasmSafeUs = bench(() => s.live.view("distance", a, b), 3_000);
    const wasmFastUs = bench(() => f.live.view("distance", a, b), 3_000);
    const nat = compileAndBenchNative("levenshtein", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  VerinVal sa = verin_promote(h, verin_str_lit(h, "implementation", 14));
  VerinVal sb = verin_promote(h, verin_str_lit(h, "interpolation", 13));
  VerinVal args[2] = { sa, sb };
  assert(verin_unbox_i32(verin_machine_eval_view(m, VERIN_VIEW_DISTANCE, args, 2)) == ${ogOut});
  for (int i = 0; i < 1000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_DISTANCE, args, 2); }
  const int N = 120000;
  double t0 = now_ns();
  int sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink += verin_unbox_i32(verin_machine_eval_view(m, VERIN_VIEW_DISTANCE, args, 2)); }
  double dt = now_ns() - t0;
  assert(sink == ${ogOut} * N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const ogM = measureCode(readFileSync(join(OG_DIR, "levenshtein/index.js"), "utf8"));
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "levenshtein",
      name: "levenshtein",
      upstream_repo: "gustf/js-levenshtein",
      upstream_url: "https://github.com/gustf/js-levenshtein",
      license: "MIT",
      category: "parser",
      og_lang: "JavaScript",
      og_sloc: ogM.sloc,
      st_sloc: stM.sloc,
      og_cc: ogM.cc,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Clean O(min(m,n)) space two-row DP with prefix/suffix trimming and normalized similarity score in [0,1].",
      notes: "Levenshtein edit distance & fuzzy similarity scorer.",
      st_path: "corpus/ports/levenshtein.verin",
      og_path: "corpus/og-sources/levenshtein/index.js",
    });
    recordBenchmark(db, { slug: "levenshtein", workload: "distance(14B, 13B)", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`levenshtein   SLOC ${ogM.sloc}->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  // === 3. varint-leb128 ===
  {
    const val = 1234567890;
    const ogEnc = ogVarEnc(val);
    assert.equal(ogVarDec(ogEnc), val);
    const s = loadWasm("varint-leb128", {}, "safe");
    const f = loadWasm("varint-leb128", {}, "fast");
    const stEnc = s.live.view("encode", val);
    assert.deepEqual(stEnc, ogEnc);
    assert.equal(s.live.view("decode", stEnc, 0).value, val);
    assert.equal(s.live.view("decode_signed", s.live.view("encode_signed", -99999), 0).value, -99999);

    const ogUs = bench(() => ogVarDec(ogVarEnc(val)), 200_000);
    const wasmSafeUs = bench(() => s.live.view("decode", s.live.view("encode", val), 0), 8_000);
    const wasmFastUs = bench(() => f.live.view("decode", f.live.view("encode", val), 0), 8_000);
    const nat = compileAndBenchNative("varint-leb128", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  VerinVal v = verin_box_f64(1234567890.0);
  VerinVal z = verin_box_f64(0.0);
  VerinVal enc = verin_machine_eval_view(m, VERIN_VIEW_ENCODE, &v, 1);
  VerinVal dargs[2] = { enc, z };
  VerinVal dec = verin_machine_eval_view(m, VERIN_VIEW_DECODE, dargs, 2);
  assert(verin_unbox_i32(verin_get_prop_lit(h, dec, "value", 5)) == 1234567890);
  for (int i = 0; i < 2000; i++) { verin_rt_reset_step(h); VerinVal e = verin_machine_eval_view(m, VERIN_VIEW_ENCODE, &v, 1); VerinVal da[2] = { e, z }; verin_machine_eval_view(m, VERIN_VIEW_DECODE, da, 2); }
  const int N = 500000;
  double t0 = now_ns();
  long long sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); VerinVal e = verin_machine_eval_view(m, VERIN_VIEW_ENCODE, &v, 1); VerinVal da[2] = { e, z }; VerinVal d = verin_machine_eval_view(m, VERIN_VIEW_DECODE, da, 2); sink += verin_unbox_i32(verin_get_prop_lit(h, d, "value", 5)); }
  double dt = now_ns() - t0;
  assert(sink == 1234567890LL * N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const ogM = measureCode(
      readFileSync(join(OG_DIR, "varint-leb128/encode.js"), "utf8") + "\n" +
      readFileSync(join(OG_DIR, "varint-leb128/decode.js"), "utf8"),
    );
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "varint-leb128",
      name: "varint-leb128",
      upstream_repo: "chrisdickinson/varint",
      upstream_url: "https://github.com/chrisdickinson/varint",
      license: "MIT",
      category: "protocol",
      og_lang: "JavaScript",
      og_sloc: ogM.sloc,
      st_sloc: stM.sloc,
      og_cc: ogM.cc,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Enforces strict max-8-byte continuation bound (blocks unbounded varint DoS) and adds ZigZag signed LEB128 support.",
      notes: "Protobuf/WASM unsigned & ZigZag signed LEB128 varint codec.",
      st_path: "corpus/ports/varint-leb128.verin",
      og_path: "corpus/og-sources/varint-leb128/encode.js",
    });
    recordBenchmark(db, { slug: "varint-leb128", workload: "encode+decode 5B LEB128", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`varint-leb128 SLOC ${ogM.sloc}->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  // === 4. base32-rfc4648 ===
  {
    const input = "Hello, Verin RFC4648!";
    const inputBuf = Buffer.from(input, "utf8");
    const ogOut = ogB32Enc(inputBuf, "RFC4648", { padding: true });
    const s = loadWasm("base32-rfc4648", {}, "safe");
    const f = loadWasm("base32-rfc4648", {}, "fast");
    const stOut = s.live.view("encode", input, "RFC4648", true);
    assert.equal(stOut, ogOut);
    const dec = s.live.view("decode", stOut, "RFC4648");
    assert.equal(dec.ok, true);
    assert.equal(Buffer.from(dec.bytes).toString("utf8"), input);

    const ogUs = bench(() => ogB32Enc(inputBuf, "RFC4648", { padding: true }), 100_000);
    const wasmSafeUs = bench(() => s.live.view("encode", input, "RFC4648", true), 5_000);
    const wasmFastUs = bench(() => f.live.view("encode", input, "RFC4648", true), 5_000);
    const nat = compileAndBenchNative("base32-rfc4648", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  const char* raw = "Hello, Verin RFC4648!";
  VerinVal inp = verin_promote(h, verin_str_lit(h, raw, (uint32_t)strlen(raw)));
  VerinVal var = verin_promote(h, verin_str_lit(h, "RFC4648", 7));
  VerinVal args[3] = { inp, var, VERIN_TRUE };
  VerinVal r0 = verin_machine_eval_view(m, VERIN_VIEW_ENCODE, args, 3);
  assert(verin_val_len(r0) == ${ogOut.length});
  for (int i = 0; i < 1000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_ENCODE, args, 3); }
  const int N = 200000;
  double t0 = now_ns();
  int sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink += verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_ENCODE, args, 3)); }
  double dt = now_ns() - t0;
  assert(sink == ${ogOut.length} * N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const ogM = measureCode(readFileSync(join(OG_DIR, "base32-rfc4648/encode.js"), "utf8"));
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "base32-rfc4648",
      name: "base32-rfc4648",
      upstream_repo: "LinusU/base32-encode",
      upstream_url: "https://github.com/LinusU/base32-encode",
      license: "MIT",
      category: "format",
      og_lang: "JavaScript",
      og_sloc: ogM.sloc,
      st_sloc: stM.sloc,
      og_cc: ogM.cc,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Unifies RFC 4648, RFC 4648-HEX, and Crockford Base32 encode + decode with strict alphabet validation in a single zero-dep module.",
      notes: "RFC 4648 / Crockford Base32 encoder & decoder.",
      st_path: "corpus/ports/base32-rfc4648.verin",
      og_path: "corpus/og-sources/base32-rfc4648/encode.js",
    });
    recordBenchmark(db, { slug: "base32-rfc4648", workload: "encode 27B RFC 4648 Base32", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`base32-4648   SLOC ${ogM.sloc}->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  // === 5. luhn-card ===
  {
    const card = "4532015112830366";
    assert.equal(ogLuhn(card), true);
    const s = loadWasm("luhn-card", {}, "safe");
    const f = loadWasm("luhn-card", {}, "fast");
    assert.equal(s.live.view("validate", card), true);
    assert.equal(s.live.view("validate", "4532-0151-1283-0366"), true);
    assert.equal(s.live.view("validate", "4532015112830367"), false);
    assert.equal(s.live.view("validate", "4532abc"), false);
    assert.equal(s.live.view("check_digit", "453201511283036"), 6);
    assert.equal(s.live.view("classify", card).network, "visa");

    const ogUs = bench(() => ogLuhn(card), 200_000);
    const wasmSafeUs = bench(() => s.live.view("validate", card), 8_000);
    const wasmFastUs = bench(() => f.live.view("validate", card), 8_000);
    const nat = compileAndBenchNative("luhn-card", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  VerinVal num = verin_promote(h, verin_str_lit(h, "4532015112830366", 16));
  VerinVal args[1] = { num };
  assert(verin_machine_eval_view(m, VERIN_VIEW_VALIDATE, args, 1) == VERIN_TRUE);
  for (int i = 0; i < 2000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_VALIDATE, args, 1); }
  const int N = 400000;
  double t0 = now_ns();
  int sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink += (verin_machine_eval_view(m, VERIN_VIEW_VALIDATE, args, 1) == VERIN_TRUE); }
  double dt = now_ns() - t0;
  assert(sink == N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const ogM = measureCode(readFileSync(join(OG_DIR, "luhn-card/luhn.js"), "utf8"));
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "luhn-card",
      name: "luhn-card",
      upstream_repo: "h2non/fast-luhn",
      upstream_url: "https://github.com/h2non/fast-luhn",
      license: "MIT",
      category: "parser",
      og_lang: "JavaScript",
      og_sloc: ogM.sloc,
      st_sloc: stM.sloc,
      og_cc: ogM.cc,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Rejects non-digit letters cleanly (OG fast-luhn produced NaN on letters), accepts formatted spaces/hyphens, adds check_digit generator & BIN classifier.",
      notes: "ISO/IEC 7812 Luhn validator, check-digit generator & card BIN classifier.",
      st_path: "corpus/ports/luhn-card.verin",
      og_path: "corpus/og-sources/luhn-card/luhn.js",
    });
    recordBenchmark(db, { slug: "luhn-card", workload: "validate 16-digit PAN", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`luhn-card     SLOC ${ogM.sloc}->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  generateCorpusReport();
  console.log("\nBatch 10 complete: 5 libraries verified, benchmarked, and saved to corpus/benchmarks.sqlite!");
} finally {
  db.close();
  rmSync(TMP, { recursive: true, force: true });
}
