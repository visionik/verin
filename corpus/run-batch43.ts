import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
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

const ST_DIR = join(import.meta.dirname, "ports");
const OG_DIR = join(import.meta.dirname, "og-sources");
const TMP = mkdtempSync(join(tmpdir(), "verin-batch43-rs-"));
const RUSTC = process.env.RUSTC_BIN || join(homedir(), ".cargo", "bin", "rustc");

const BENCH_HEADER = `#include "machine.h"
#include <assert.h>
#include <stdio.h>
#include <string.h>
#include <time.h>
static inline double now_ns(void) {
  struct timespec ts;
  clock_gettime(CLOCK_MONOTONIC, &ts);
  return (double)ts.tv_sec * 1e9 + (double)ts.tv_nsec;
}
`;

function bench(fn: () => unknown, iters = 8_000): number {
  const warmup = Math.min(300, Math.floor(iters / 10));
  for (let i = 0; i < warmup; i++) fn();
  const t0 = performance.now();
  for (let i = 0; i < iters; i++) fn();
  return ((performance.now() - t0) * 1000) / iters;
}

function runRustBench(slug: string, libFile: string, mainRs: string): { us: number; results: any[] } {
  const srcPath = join(TMP, `rs_${slug}.rs`);
  const binPath = join(TMP, `rs_${slug}_bin`);
  const combined = readFileSync(libFile, "utf8") + "\n\n" + mainRs;
  writeFileSync(srcPath, combined, "utf8");
  execFileSync(RUSTC, ["-O", srcPath, "-o", binPath], { encoding: "utf8" });
  const out = execFileSync(binPath, { encoding: "utf8" }).trim();
  return JSON.parse(out);
}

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

function loadWasm(slug: string, mode: "safe" | "fast" = "safe") {
  const src = readFileSync(join(ST_DIR, `${slug}.verin`), "utf8");
  const { wasm } = compile(src, { baseDir: ST_DIR, mode });
  const live = createLiveMachine(wasm, {}, { mode, recordJournal: false, fuelLimit: 50_000_000 });
  return { wasm, live, src };
}

const db = openCorpusDb();

try {
  // === 1. rs-percent-encode ===
  {
    const ogPath = join(OG_DIR, "rs-percent-encode", "percent.rs");
    const ogSrc = readFileSync(ogPath, "utf8");
    const sample = "hello world/foo?a=1&b=2+3%20~test_1.0";
    const cases = [sample, "plain-AZ_09.~", "100% pure & safe!", ""];
    const rs = runRustBench("percent", ogPath, `
use std::time::Instant;
fn main() {
    let cases = [
        "hello world/foo?a=1&b=2+3%20~test_1.0",
        "plain-AZ_09.~",
        "100% pure & safe!",
        ""
    ];
    let mut encs = Vec::new();
    for c in cases { encs.push(percent_encode(c)); }
    let s = std::hint::black_box(cases[0]);
    let mut sink = 0usize;
    for _ in 0..2000 { sink += percent_encode(s).len(); }
    let n = 400_000usize;
    let t0 = Instant::now();
    for _ in 0..n { sink += percent_encode(s).len(); }
    let dt = t0.elapsed().as_nanos() as f64;
    assert!(sink > 0);
    let json_arr: Vec<String> = encs.iter().map(|e| format!("\\"{}\\"", e)).collect();
    println!("{{\\"us\\": {:.6}, \\"results\\": [{}]}}", (dt / 1000.0) / (n as f64), json_arr.join(","));
}`);
    const s = loadWasm("rs-percent-encode", "safe");
    const f = loadWasm("rs-percent-encode", "fast");
    for (let i = 0; i < cases.length; i++) {
      assert.equal(s.live.view("encode", cases[i]), rs.results[i], `enc ${i}`);
      assert.equal(f.live.view("encode", cases[i]), rs.results[i], `fast enc ${i}`);
      assert.equal(s.live.view("decode", rs.results[i]), cases[i], `dec ${i}`);
    }
    const expLen = rs.results[0].length;
    const wasmSafeUs = bench(() => s.live.view("encode", sample), 5_000);
    const wasmFastUs = bench(() => f.live.view("encode", sample), 5_000);
    const nat = compileAndBenchNative("rs-percent-encode", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  VerinVal inp = verin_promote(h, verin_str_lit(h, ${JSON.stringify(sample)}, ${sample.length}));
  assert(verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_ENCODE, &inp, 1)) == ${expLen});
  for (int i = 0; i < 2000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_ENCODE, &inp, 1); }
  const int N = 200000;
  double t0 = now_ns();
  size_t sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink += verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_ENCODE, &inp, 1)); }
  double dt = now_ns() - t0;
  assert(sink == (size_t)N * ${expLen});
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);
    const ogM = measureCode(ogSrc);
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "rs-percent-encode",
      name: "rs-percent-encode",
      upstream_repo: "servo/rust-url (percent-encoding)",
      upstream_url: "https://github.com/servo/rust-url",
      license: "MIT / Apache-2.0",
      category: "encoding",
      og_lang: "Rust",
      og_sloc: ogM.sloc, st_sloc: stM.sloc, og_cc: ogM.cc, st_cc: stM.cc,
      wasm_bytes: s.wasm.length, native_bytes: nat.nativeBytes,
      bugs_fixed: "Strict RFC 3986 unreserved set with uppercase hex encoding and safe invalid-% passthrough.",
      notes: "Rust servo/rust-url RFC 3986 percent-encoding codec benchmarked against rustc -O.",
      st_path: "corpus/ports/rs-percent-encode.verin",
      og_path: "corpus/og-sources/rs-percent-encode/percent.rs",
    });
    recordBenchmark(db, { slug: "rs-percent-encode", workload: "percent_encode(37B URL query) vs rustc -O", og_us: rs.us, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`rs-percent-encode    SLOC ${ogM.sloc}->${stM.sloc} | Rust=${rs.us.toFixed(4)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(4)}µs (${(rs.us / nat.us).toFixed(2)}x vs Rust)`);
  }

  // === 2. rs-zigzag-varint ===
  {
    const ogPath = join(OG_DIR, "rs-zigzag-varint", "varint.rs");
    const ogSrc = readFileSync(ogPath, "utf8");
    const cases = [0, -1, 1, -2, 2, -64, 64, 150, -100000, 2147483647, -214748364];
    const rs = runRustBench("varint", ogPath, `
use std::time::Instant;
fn main() {
    let cases = [0, -1, 1, -2, 2, -64, 64, 150, -100000, 2147483647, -214748364];
    let encs: Vec<String> = cases.iter().map(|&x| encode_varint_hex(x)).collect();
    for (i, &c) in cases.iter().enumerate() { assert_eq!(decode_varint_hex(&encs[i]), c); }
    let x = std::hint::black_box(-100000i32);
    let mut sink = 0usize;
    for _ in 0..2000 { sink += encode_varint_hex(x).len(); }
    let n = 400_000usize;
    let t0 = Instant::now();
    for _ in 0..n { sink += encode_varint_hex(x).len(); }
    let dt = t0.elapsed().as_nanos() as f64;
    assert!(sink > 0);
    let json_arr: Vec<String> = encs.iter().map(|e| format!("\\"{}\\"", e)).collect();
    println!("{{\\"us\\": {:.6}, \\"results\\": [{}]}}", (dt / 1000.0) / (n as f64), json_arr.join(","));
}`);
    const s = loadWasm("rs-zigzag-varint", "safe");
    const f = loadWasm("rs-zigzag-varint", "fast");
    for (let i = 0; i < cases.length; i++) {
      assert.equal(s.live.view("enc_hex", cases[i]), rs.results[i], `enc ${i}`);
      assert.equal(f.live.view("enc_hex", cases[i]), rs.results[i], `fast enc ${i}`);
      assert.equal(s.live.view("dec_hex", rs.results[i]), cases[i], `dec ${i}`);
    }
    const expLen = rs.results[8].length;
    const wasmSafeUs = bench(() => s.live.view("enc_hex", -100000), 6_000);
    const wasmFastUs = bench(() => f.live.view("enc_hex", -100000), 6_000);
    const nat = compileAndBenchNative("rs-zigzag-varint", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  VerinVal arg = verin_box_f64(-100000.0);
  assert(verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_ENC_HEX, &arg, 1)) == ${expLen});
  for (int i = 0; i < 2000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_ENC_HEX, &arg, 1); }
  const int N = 300000;
  double t0 = now_ns();
  size_t sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink += verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_ENC_HEX, &arg, 1)); }
  double dt = now_ns() - t0;
  assert(sink == (size_t)N * ${expLen});
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);
    const ogM = measureCode(ogSrc);
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "rs-zigzag-varint",
      name: "rs-zigzag-varint",
      upstream_repo: "tokio-rs/prost",
      upstream_url: "https://github.com/tokio-rs/prost",
      license: "Apache-2.0",
      category: "encoding",
      og_lang: "Rust",
      og_sloc: ogM.sloc, st_sloc: stM.sloc, og_cc: ogM.cc, st_cc: stM.cc,
      wasm_bytes: s.wasm.length, native_bytes: nat.nativeBytes,
      bugs_fixed: "Exact Protobuf ZigZag + unsigned LEB128 roundtrip across signed 32-bit integers.",
      notes: "Rust tokio-rs/prost Protobuf ZigZag + LEB128 varint codec benchmarked against rustc -O.",
      st_path: "corpus/ports/rs-zigzag-varint.verin",
      og_path: "corpus/og-sources/rs-zigzag-varint/varint.rs",
    });
    recordBenchmark(db, { slug: "rs-zigzag-varint", workload: "encode_varint_hex(-100000) vs rustc -O", og_us: rs.us, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`rs-zigzag-varint     SLOC ${ogM.sloc}->${stM.sloc} | Rust=${rs.us.toFixed(4)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(4)}µs (${(rs.us / nat.us).toFixed(2)}x vs Rust)`);
  }

  // === 3. rs-aho-find ===
  {
    const ogPath = join(OG_DIR, "rs-aho-find", "aho.rs");
    const ogSrc = readFileSync(ogPath, "utf8");
    const sample = "INFO boot ok; WARN retry; ERROR db conn TIMEOUT; INFO ok; FATAL kernel PANIC; auth DENIED; INFO done";
    const cases = [sample, "all clean info log line", "ERRORFATALPANICTIMEOUTDENIED", ""];
    const rs = runRustBench("aho", ogPath, `
use std::time::Instant;
fn main() {
    let cases = [
        "INFO boot ok; WARN retry; ERROR db conn TIMEOUT; INFO ok; FATAL kernel PANIC; auth DENIED; INFO done",
        "all clean info log line",
        "ERRORFATALPANICTIMEOUTDENIED",
        ""
    ];
    let res: Vec<usize> = cases.iter().map(|c| count_keywords(c)).collect();
    let s = std::hint::black_box(cases[0]);
    let mut sink = 0usize;
    for _ in 0..5000 { sink += count_keywords(s); }
    let n = 1_000_000usize;
    let t0 = Instant::now();
    for _ in 0..n { sink += count_keywords(s); }
    let dt = t0.elapsed().as_nanos() as f64;
    assert!(sink > 0);
    let json_arr: Vec<String> = res.iter().map(|v| v.to_string()).collect();
    println!("{{\\"us\\": {:.6}, \\"results\\": [{}]}}", (dt / 1000.0) / (n as f64), json_arr.join(","));
}`);
    const s = loadWasm("rs-aho-find", "safe");
    const f = loadWasm("rs-aho-find", "fast");
    for (let i = 0; i < cases.length; i++) {
      assert.equal(s.live.view("count", cases[i]), rs.results[i], `case ${i}`);
      assert.equal(f.live.view("count", cases[i]), rs.results[i], `fast case ${i}`);
    }
    const exp0 = rs.results[0];
    const wasmSafeUs = bench(() => s.live.view("count", sample), 6_000);
    const wasmFastUs = bench(() => f.live.view("count", sample), 6_000);
    const nat = compileAndBenchNative("rs-aho-find", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  VerinVal inp = verin_promote(h, verin_str_lit(h, ${JSON.stringify(sample)}, ${sample.length}));
  assert((int)verin_unbox_f64(verin_machine_eval_view(m, VERIN_VIEW_COUNT, &inp, 1)) == ${exp0});
  for (int i = 0; i < 5000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_COUNT, &inp, 1); }
  const int N = 500000;
  double t0 = now_ns();
  int64_t sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink += (int64_t)verin_unbox_f64(verin_machine_eval_view(m, VERIN_VIEW_COUNT, &inp, 1)); }
  double dt = now_ns() - t0;
  assert(sink == (int64_t)N * ${exp0});
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);
    const ogM = measureCode(ogSrc);
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "rs-aho-find",
      name: "rs-aho-find",
      upstream_repo: "BurntSushi/aho-corasick",
      upstream_url: "https://github.com/BurntSushi/aho-corasick",
      license: "MIT / Unlicense",
      category: "matching",
      og_lang: "Rust",
      og_sloc: ogM.sloc, st_sloc: stM.sloc, og_cc: ogM.cc, st_cc: stM.cc,
      wasm_bytes: s.wasm.length, native_bytes: nat.nativeBytes,
      bugs_fixed: "Zero-allocation leftmost-first multi-keyword scanner with O(N) single-pass byte dispatch.",
      notes: "Rust BurntSushi/aho-corasick-style multi-pattern keyword scanner benchmarked against rustc -O.",
      st_path: "corpus/ports/rs-aho-find.verin",
      og_path: "corpus/og-sources/rs-aho-find/aho.rs",
    });
    recordBenchmark(db, { slug: "rs-aho-find", workload: "count_keywords(102B log line, 5 patterns) vs rustc -O", og_us: rs.us, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`rs-aho-find          SLOC ${ogM.sloc}->${stM.sloc} | Rust=${rs.us.toFixed(4)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(4)}µs (${(rs.us / nat.us).toFixed(2)}x vs Rust)`);
  }

  // === 4. rs-crc32c-castagnoli ===
  {
    const ogPath = join(OG_DIR, "rs-crc32c-castagnoli", "crc32c.rs");
    const ogSrc = readFileSync(ogPath, "utf8");
    const sample = "123456789"; // Official RFC 3720 / iSCSI Castagnoli CRC-32C check value = 0xE3069283!
    const sampleLong = "The quick brown fox jumps over the lazy dog";
    const cases = [sample, sampleLong, "", "verin-lang"];
    const rs = runRustBench("crc32c", ogPath, `
use std::time::Instant;
fn main() {
    let cases = ["123456789", "The quick brown fox jumps over the lazy dog", "", "verin-lang"];
    let res: Vec<u32> = cases.iter().map(|c| crc32c_sw(c.as_bytes())).collect();
    assert_eq!(res[0], 0xe306_9283);
    let s = std::hint::black_box(cases[1].as_bytes());
    let mut sink: u32 = 0;
    for _ in 0..5000 { sink ^= crc32c_sw(s); }
    let n = 500_000usize;
    let t0 = Instant::now();
    for _ in 0..n { sink ^= crc32c_sw(s); }
    let dt = t0.elapsed().as_nanos() as f64;
    assert_eq!(sink, 0);
    let json_arr: Vec<String> = res.iter().map(|v| v.to_string()).collect();
    println!("{{\\"us\\": {:.6}, \\"results\\": [{}]}}", (dt / 1000.0) / (n as f64), json_arr.join(","));
}`);
    const s = loadWasm("rs-crc32c-castagnoli", "safe");
    const f = loadWasm("rs-crc32c-castagnoli", "fast");
    for (let i = 0; i < cases.length; i++) {
      assert.equal(s.live.view("checksum", cases[i]), rs.results[i], `case ${i}`);
      assert.equal(f.live.view("checksum", cases[i]), rs.results[i], `fast case ${i}`);
    }
    assert.equal(s.live.view("checksum", "123456789"), 0xe3069283);
    const expLong = rs.results[1];
    const wasmSafeUs = bench(() => s.live.view("checksum", sampleLong), 5_000);
    const wasmFastUs = bench(() => f.live.view("checksum", sampleLong), 5_000);
    const nat = compileAndBenchNative("rs-crc32c-castagnoli", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  VerinVal inp = verin_promote(h, verin_str_lit(h, ${JSON.stringify(sampleLong)}, ${sampleLong.length}));
  assert((uint32_t)verin_unbox_f64(verin_machine_eval_view(m, VERIN_VIEW_CHECKSUM, &inp, 1)) == ${expLong}u);
  for (int i = 0; i < 2000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_CHECKSUM, &inp, 1); }
  const int N = 300000;
  double t0 = now_ns();
  uint32_t sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink ^= (uint32_t)verin_unbox_f64(verin_machine_eval_view(m, VERIN_VIEW_CHECKSUM, &inp, 1)); }
  double dt = now_ns() - t0;
  assert(sink == 0u);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);
    const ogM = measureCode(ogSrc);
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "rs-crc32c-castagnoli",
      name: "rs-crc32c-castagnoli",
      upstream_repo: "zowens/crc32c",
      upstream_url: "https://github.com/zowens/crc32c",
      license: "MIT / Apache-2.0",
      category: "crypto",
      og_lang: "Rust",
      og_sloc: ogM.sloc, st_sloc: stM.sloc, og_cc: ogM.cc, st_cc: stM.cc,
      wasm_bytes: s.wasm.length, native_bytes: nat.nativeBytes,
      bugs_fixed: "Bit-exact RFC 3720 / iSCSI Castagnoli CRC-32C check value (0xE3069283 on '123456789').",
      notes: "Rust zowens/crc32c Castagnoli CRC-32C checksum benchmarked against rustc -O.",
      st_path: "corpus/ports/rs-crc32c-castagnoli.verin",
      og_path: "corpus/og-sources/rs-crc32c-castagnoli/crc32c.rs",
    });
    recordBenchmark(db, { slug: "rs-crc32c-castagnoli", workload: "crc32c(43B pangram) vs rustc -O", og_us: rs.us, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`rs-crc32c-castagnoli SLOC ${ogM.sloc}->${stM.sloc} | Rust=${rs.us.toFixed(4)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(4)}µs (${(rs.us / nat.us).toFixed(2)}x vs Rust)`);
  }

  generateCorpusReport();
  console.log("\nBatch 43 (4 Rust libraries) COMPLETE!");
} finally {
  rmSync(TMP, { recursive: true, force: true });
}
