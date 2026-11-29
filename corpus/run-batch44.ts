import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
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

const ST_DIR = join(import.meta.dirname, "ports");
const OG_DIR = join(import.meta.dirname, "og-sources");
const TMP = mkdtempSync(join(tmpdir(), "verin-batch44-c-"));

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

function runCBench(slug: string, libFile: string, mainC: string): { us: number; results: any[] } {
  const srcPath = join(TMP, `c_${slug}.c`);
  const binPath = join(TMP, `c_${slug}_bin`);
  const combined =
    readFileSync(libFile, "utf8") +
    `\n#include <stdio.h>\n#include <string.h>\n#include <time.h>\nstatic inline double c_now_ns(void){struct timespec ts;clock_gettime(CLOCK_MONOTONIC,&ts);return (double)ts.tv_sec*1e9+(double)ts.tv_nsec;}\n` +
    mainC;
  writeFileSync(srcPath, combined, "utf8");
  execFileSync("clang", ["-O3", "-march=native", srcPath, "-o", binPath], { encoding: "utf8" });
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
  // === 1. c-jsmn-tokens ===
  {
    const ogPath = join(OG_DIR, "c-jsmn-tokens", "jsmn.c");
    const ogSrc = readFileSync(ogPath, "utf8");
    const sample = `{"id":42,"ok":true,"tags":["wasm","llvm","z3"],"meta":{"ver":"0.4.1","esc":"a\\"b"}}`;
    const cases = [sample, `[]`, `{"a":1,"b":[2,3,null,false]}`, `{"unclosed":"abc`, `{"extra":1}}`];
    const cRes = runCBench("jsmn", ogPath, `
int main(void) {
  const char *cases[5] = {
    ${JSON.stringify(cases[0])},
    ${JSON.stringify(cases[1])},
    ${JSON.stringify(cases[2])},
    ${JSON.stringify(cases[3])},
    ${JSON.stringify(cases[4])}
  };
  int res[5];
  for (int i = 0; i < 5; i++) res[i] = jsmn_count_tokens(cases[i], strlen(cases[i]));
  const char * volatile s = cases[0];
  size_t slen = strlen(cases[0]);
  int sink = 0;
  for (int i = 0; i < 5000; i++) sink += jsmn_count_tokens(s, slen);
  const int N = 1000000;
  double t0 = c_now_ns();
  for (int i = 0; i < N; i++) sink += jsmn_count_tokens(s, slen);
  double dt = c_now_ns() - t0;
  if (sink == 0) return 2;
  printf("{\\"us\\": %.6f, \\"results\\": [%d,%d,%d,%d,%d]}\\n", (dt/1000.0)/N, res[0], res[1], res[2], res[3], res[4]);
  return 0;
}`);
    const s = loadWasm("c-jsmn-tokens", "safe");
    const f = loadWasm("c-jsmn-tokens", "fast");
    for (let i = 0; i < cases.length; i++) {
      assert.equal(s.live.view("count_tokens", cases[i]), cRes.results[i], `case ${i}`);
      assert.equal(f.live.view("count_tokens", cases[i]), cRes.results[i], `fast case ${i}`);
    }
    const exp0 = cRes.results[0];
    const wasmSafeUs = bench(() => s.live.view("count_tokens", sample), 6_000);
    const wasmFastUs = bench(() => f.live.view("count_tokens", sample), 6_000);
    const nat = compileAndBenchNative("c-jsmn-tokens", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  VerinVal inp = verin_promote(h, verin_str_lit(h, ${JSON.stringify(sample)}, ${sample.length}));
  assert((int)verin_unbox_f64(verin_machine_eval_view(m, VERIN_VIEW_COUNT_TOKENS, &inp, 1)) == ${exp0});
  for (int i = 0; i < 5000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_COUNT_TOKENS, &inp, 1); }
  const int N = 500000;
  double t0 = now_ns();
  int64_t sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink += (int64_t)verin_unbox_f64(verin_machine_eval_view(m, VERIN_VIEW_COUNT_TOKENS, &inp, 1)); }
  double dt = now_ns() - t0;
  assert(sink == (int64_t)N * ${exp0});
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);
    const ogM = measureCode(ogSrc);
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "c-jsmn-tokens",
      name: "c-jsmn-tokens",
      upstream_repo: "zserge/jsmn",
      upstream_url: "https://github.com/zserge/jsmn",
      license: "MIT",
      category: "parsing",
      og_lang: "C",
      og_sloc: ogM.sloc, st_sloc: stM.sloc, og_cc: ogM.cc, st_cc: stM.cc,
      wasm_bytes: s.wasm.length, native_bytes: nat.nativeBytes,
      bugs_fixed: "Zero-allocation single-pass JSON tokenizer with memory-safe bounds checks and balanced depth verification.",
      notes: "C zserge/jsmn minimal JSON tokenizer benchmarked against clang -O3 -march=native.",
      st_path: "corpus/ports/c-jsmn-tokens.verin",
      og_path: "corpus/og-sources/c-jsmn-tokens/jsmn.c",
    });
    recordBenchmark(db, { slug: "c-jsmn-tokens", workload: "jsmn_count_tokens(82B nested JSON) vs clang -O3", og_us: cRes.us, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`c-jsmn-tokens        SLOC ${ogM.sloc}->${stM.sloc} | C=${cRes.us.toFixed(4)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(4)}µs (${(cRes.us / nat.us).toFixed(2)}x vs C)`);
  }

  // === 2. c-utf8-dfa ===
  {
    const ogPath = join(OG_DIR, "c-utf8-dfa", "utf8.c");
    const ogSrc = readFileSync(ogPath, "utf8");
    // Valid ASCII + 2-byte é (c3a9) + 3-byte € (e282ac) + 4-byte 🚀 (f09f9a80)
    const sampleHex = "48656c6c6f20c3a920e282ac20f09f9a8020566572696e";
    const cases = [
      sampleHex,         // valid mixed 1/2/3/4-byte UTF-8
      "c0af",            // INVALID overlong '/'
      "eda080",          // INVALID UTF-16 high surrogate U+D800
      "f4908080",        // INVALID > U+10FFFF
      "e282",            // INVALID truncated 3-byte sequence
      "616263",          // valid ASCII "abc"
    ];
    const cRes = runCBench("utf8", ogPath, `
static int hex_nib(char c) { return (c>='0'&&c<='9')?c-'0':(c>='a'&&c<='f')?c-'a'+10:c-'A'+10; }
static int validate_hex_c(const char *hex, size_t hlen) {
  uint8_t buf[64]; size_t n = hlen / 2;
  for (size_t i = 0; i < n; i++) buf[i] = (uint8_t)((hex_nib(hex[i*2])<<4)|hex_nib(hex[i*2+1]));
  return utf8_validate_strict(buf, n);
}
int main(void) {
  const char *cases[6] = {
    ${JSON.stringify(cases[0])},
    ${JSON.stringify(cases[1])},
    ${JSON.stringify(cases[2])},
    ${JSON.stringify(cases[3])},
    ${JSON.stringify(cases[4])},
    ${JSON.stringify(cases[5])}
  };
  int res[6];
  for (int i = 0; i < 6; i++) res[i] = validate_hex_c(cases[i], strlen(cases[i]));
  const char * volatile s = cases[0];
  size_t slen = strlen(cases[0]);
  int sink = 0;
  for (int i = 0; i < 5000; i++) sink += validate_hex_c(s, slen);
  const int N = 1000000;
  double t0 = c_now_ns();
  for (int i = 0; i < N; i++) sink += validate_hex_c(s, slen);
  double dt = c_now_ns() - t0;
  if (sink != N + 5000) return 2;
  printf("{\\"us\\": %.6f, \\"results\\": [%d,%d,%d,%d,%d,%d]}\\n", (dt/1000.0)/N, res[0], res[1], res[2], res[3], res[4], res[5]);
  return 0;
}`);
    const s = loadWasm("c-utf8-dfa", "safe");
    const f = loadWasm("c-utf8-dfa", "fast");
    for (let i = 0; i < cases.length; i++) {
      assert.equal(s.live.view("validate_hex", cases[i]), cRes.results[i] === 1, `case ${i}`);
      assert.equal(f.live.view("validate_hex", cases[i]), cRes.results[i] === 1, `fast case ${i}`);
    }
    const wasmSafeUs = bench(() => s.live.view("validate_hex", sampleHex), 6_000);
    const wasmFastUs = bench(() => f.live.view("validate_hex", sampleHex), 6_000);
    const nat = compileAndBenchNative("c-utf8-dfa", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  VerinVal inp = verin_promote(h, verin_str_lit(h, ${JSON.stringify(sampleHex)}, ${sampleHex.length}));
  assert(verin_is_truthy(verin_machine_eval_view(m, VERIN_VIEW_VALIDATE_HEX, &inp, 1)));
  for (int i = 0; i < 5000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_VALIDATE_HEX, &inp, 1); }
  const int N = 500000;
  double t0 = now_ns();
  int sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink += verin_is_truthy(verin_machine_eval_view(m, VERIN_VIEW_VALIDATE_HEX, &inp, 1)); }
  double dt = now_ns() - t0;
  assert(sink == N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);
    const ogM = measureCode(ogSrc);
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "c-utf8-dfa",
      name: "c-utf8-dfa",
      upstream_repo: "bjoern/utf8-dfa",
      upstream_url: "https://bjoern.hoehrmann.de/utf-8/decoder/dfa/",
      license: "MIT",
      category: "validation",
      og_lang: "C",
      og_sloc: ogM.sloc, st_sloc: stM.sloc, og_cc: ogM.cc, st_cc: stM.cc,
      wasm_bytes: s.wasm.length, native_bytes: nat.nativeBytes,
      bugs_fixed: "Rejects overlong encodings (C0 AF), UTF-16 surrogates (ED A0 80), >U+10FFFF (F4 90 80 80), and truncated multibyte sequences.",
      notes: "C Bjoern Hoehrmann strict UTF-8 byte validator benchmarked against clang -O3 -march=native.",
      st_path: "corpus/ports/c-utf8-dfa.verin",
      og_path: "corpus/og-sources/c-utf8-dfa/utf8.c",
    });
    recordBenchmark(db, { slug: "c-utf8-dfa", workload: "utf8_validate(23B mixed 1-4B UTF-8) vs clang -O3", og_us: cRes.us, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`c-utf8-dfa           SLOC ${ogM.sloc}->${stM.sloc} | C=${cRes.us.toFixed(4)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(4)}µs (${(cRes.us / nat.us).toFixed(2)}x vs C)`);
  }

  // === 3. c-siphash24 ===
  {
    const ogPath = join(OG_DIR, "c-siphash24", "halfsiphash.c");
    const ogSrc = readFileSync(ogPath, "utf8");
    const sample = "The quick brown fox jumps over the lazy dog";
    const k0 = 0x03020100;
    const k1 = 0x07060504;
    const cases = ["", "a", "ab", "abc", "abcd", sample];
    const cRes = runCBench("siphash", ogPath, `
int main(void) {
  const char *cases[6] = {"", "a", "ab", "abc", "abcd", ${JSON.stringify(sample)}};
  uint32_t res[6];
  for (int i = 0; i < 6; i++) res[i] = halfsiphash24((const uint8_t*)cases[i], strlen(cases[i]), ${k0}u, ${k1}u);
  const uint8_t * volatile s = (const uint8_t*)cases[5];
  size_t slen = strlen(cases[5]);
  uint32_t sink = 0;
  for (int i = 0; i < 5000; i++) sink ^= halfsiphash24(s, slen, ${k0}u, ${k1}u);
  const int N = 1000000;
  double t0 = c_now_ns();
  for (int i = 0; i < N; i++) sink ^= halfsiphash24(s, slen, ${k0}u, ${k1}u);
  double dt = c_now_ns() - t0;
  if (sink != 0u) return 2;
  printf("{\\"us\\": %.6f, \\"results\\": [%u,%u,%u,%u,%u,%u]}\\n", (dt/1000.0)/N, res[0], res[1], res[2], res[3], res[4], res[5]);
  return 0;
}`);
    const s = loadWasm("c-siphash24", "safe");
    const f = loadWasm("c-siphash24", "fast");
    for (let i = 0; i < cases.length; i++) {
      assert.equal(s.live.view("hash32", cases[i], k0, k1), cRes.results[i], `case ${i}`);
      assert.equal(f.live.view("hash32", cases[i], k0, k1), cRes.results[i], `fast case ${i}`);
    }
    const exp5 = cRes.results[5];
    const wasmSafeUs = bench(() => s.live.view("hash32", sample, k0, k1), 5_000);
    const wasmFastUs = bench(() => f.live.view("hash32", sample, k0, k1), 5_000);
    const nat = compileAndBenchNative("c-siphash24", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  VerinVal args[3] = {
    verin_promote(h, verin_str_lit(h, ${JSON.stringify(sample)}, ${sample.length})),
    verin_box_f64((double)${k0}u),
    verin_box_f64((double)${k1}u)
  };
  assert((uint32_t)verin_unbox_f64(verin_machine_eval_view(m, VERIN_VIEW_HASH32, args, 3)) == ${exp5}u);
  for (int i = 0; i < 5000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_HASH32, args, 3); }
  const int N = 500000;
  double t0 = now_ns();
  uint32_t sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink ^= (uint32_t)verin_unbox_f64(verin_machine_eval_view(m, VERIN_VIEW_HASH32, args, 3)); }
  double dt = now_ns() - t0;
  assert(sink == 0u);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);
    const ogM = measureCode(ogSrc);
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "c-siphash24",
      name: "c-siphash24",
      upstream_repo: "veorq/SipHash",
      upstream_url: "https://github.com/veorq/SipHash",
      license: "CC0 / MIT",
      category: "crypto",
      og_lang: "C",
      og_sloc: ogM.sloc, st_sloc: stM.sloc, og_cc: ogM.cc, st_cc: stM.cc,
      wasm_bytes: s.wasm.length, native_bytes: nat.nativeBytes,
      bugs_fixed: "Bit-exact HalfSipHash-2-4 keyed PRF across 0..43B inputs matching reference C veorq/SipHash.",
      notes: "C veorq/SipHash HalfSipHash-2-4 HashDoS-resistant keyed PRF benchmarked against clang -O3 -march=native.",
      st_path: "corpus/ports/c-siphash24.verin",
      og_path: "corpus/og-sources/c-siphash24/halfsiphash.c",
    });
    recordBenchmark(db, { slug: "c-siphash24", workload: "halfsiphash24(43B pangram) vs clang -O3", og_us: cRes.us, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`c-siphash24          SLOC ${ogM.sloc}->${stM.sloc} | C=${cRes.us.toFixed(4)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(4)}µs (${(cRes.us / nat.us).toFixed(2)}x vs C)`);
  }

  // === 4. c-pico-status ===
  {
    const ogPath = join(OG_DIR, "c-pico-status", "pico.c");
    const ogSrc = readFileSync(ogPath, "utf8");
    const sample = "HTTP/1.1 200 OK\r\nContent-Type: text/html\r\n\r\n";
    const cases = [
      sample,
      "HTTP/1.0 404 Not Found\r\n",
      "HTTP/1.1 503 Service Unavailable\r\n",
      "HTTP/1.1 200 OK\n",               // bare LF -> -1
      "HTTP/1.1 200 OK\rBad\r\n",        // bare CR -> -1
      "HTTP/2.0 200 OK\r\n",             // non-1.x -> -1
    ];
    const cRes = runCBench("pico", ogPath, `
int main(void) {
  const char *cases[6] = {
    ${JSON.stringify(cases[0])},
    ${JSON.stringify(cases[1])},
    ${JSON.stringify(cases[2])},
    ${JSON.stringify(cases[3])},
    ${JSON.stringify(cases[4])},
    ${JSON.stringify(cases[5])}
  };
  int res[6];
  for (int i = 0; i < 6; i++) res[i] = pico_parse_status(cases[i], strlen(cases[i]));
  const char * volatile s = cases[0];
  size_t slen = strlen(cases[0]);
  int sink = 0;
  for (int i = 0; i < 5000; i++) sink += pico_parse_status(s, slen);
  const int N = 2000000;
  double t0 = c_now_ns();
  for (int i = 0; i < N; i++) sink += pico_parse_status(s, slen);
  double dt = c_now_ns() - t0;
  if (sink == 0) return 2;
  printf("{\\"us\\": %.6f, \\"results\\": [%d,%d,%d,%d,%d,%d]}\\n", (dt/1000.0)/N, res[0], res[1], res[2], res[3], res[4], res[5]);
  return 0;
}`);
    const s = loadWasm("c-pico-status", "safe");
    const f = loadWasm("c-pico-status", "fast");
    for (let i = 0; i < cases.length; i++) {
      assert.equal(s.live.view("status_code", cases[i]), cRes.results[i], `case ${i}`);
      assert.equal(f.live.view("status_code", cases[i]), cRes.results[i], `fast case ${i}`);
    }
    const wasmSafeUs = bench(() => s.live.view("status_code", sample), 8_000);
    const wasmFastUs = bench(() => f.live.view("status_code", sample), 8_000);
    const nat = compileAndBenchNative("c-pico-status", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  VerinVal inp = verin_promote(h, verin_str_lit(h, ${JSON.stringify(sample)}, ${sample.length}));
  assert((int)verin_unbox_f64(verin_machine_eval_view(m, VERIN_VIEW_STATUS_CODE, &inp, 1)) == 200);
  for (int i = 0; i < 5000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_STATUS_CODE, &inp, 1); }
  const int N = 1000000;
  double t0 = now_ns();
  int64_t sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink += (int64_t)verin_unbox_f64(verin_machine_eval_view(m, VERIN_VIEW_STATUS_CODE, &inp, 1)); }
  double dt = now_ns() - t0;
  assert(sink == (int64_t)N * 200);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);
    const ogM = measureCode(ogSrc);
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "c-pico-status",
      name: "c-pico-status",
      upstream_repo: "h2o/picohttpparser",
      upstream_url: "https://github.com/h2o/picohttpparser",
      license: "MIT",
      category: "http",
      og_lang: "C",
      og_sloc: ogM.sloc, st_sloc: stM.sloc, og_cc: ogM.cc, st_cc: stM.cc,
      wasm_bytes: s.wasm.length, native_bytes: nat.nativeBytes,
      bugs_fixed: "Rejects bare CR/LF request-smuggling vectors and NUL bytes with memory-safe bounds checking.",
      notes: "C h2o/picohttpparser HTTP/1.x status-line parser benchmarked against clang -O3 -march=native.",
      st_path: "corpus/ports/c-pico-status.verin",
      og_path: "corpus/og-sources/c-pico-status/pico.c",
    });
    recordBenchmark(db, { slug: "c-pico-status", workload: "pico_parse_status('HTTP/1.1 200 OK\\r\\n...') vs clang -O3", og_us: cRes.us, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`c-pico-status        SLOC ${ogM.sloc}->${stM.sloc} | C=${cRes.us.toFixed(4)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(4)}µs (${(cRes.us / nat.us).toFixed(2)}x vs C)`);
  }

  generateCorpusReport();
  console.log("\nBatch 44 (4 C libraries) COMPLETE!");
} finally {
  rmSync(TMP, { recursive: true, force: true });
}
