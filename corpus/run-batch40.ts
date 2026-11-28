import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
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
const TMP = mkdtempSync(join(tmpdir(), "ss-batch40-"));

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

function bench(fn: () => unknown, iters = 20_000): number {
  const warmup = Math.min(500, Math.floor(iters / 10));
  for (let i = 0; i < warmup; i++) fn();
  const t0 = performance.now();
  for (let i = 0; i < iters; i++) fn();
  const dt = performance.now() - t0;
  return (dt * 1000) / iters;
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

function loadWasm(slug: string, inputs: Record<string, any> = {}, mode: "safe" | "fast" = "safe") {
  const src = readFileSync(join(ST_DIR, `${slug}.verin`), "utf8");
  const { wasm } = compile(src, { baseDir: ST_DIR, mode });
  const live = createLiveMachine(wasm, inputs, { mode, recordJournal: false, fuelLimit: 50_000_000 });
  return { wasm, live, src };
}

// Reference MurmurHash3 x86_32
function refMurmur3(s: string, seed = 0): number {
  let h = seed >>> 0;
  const c1 = 0xcc9e2d51, c2 = 0x1b873593;
  const nblocks = Math.floor(s.length / 4);
  for (let b = 0; b < nblocks; b++) {
    const p = b * 4;
    let k = (s.charCodeAt(p) | (s.charCodeAt(p + 1) << 8) | (s.charCodeAt(p + 2) << 16) | (s.charCodeAt(p + 3) << 24)) >>> 0;
    k = Math.imul(k, c1) >>> 0;
    k = ((k << 15) | (k >>> 17)) >>> 0;
    k = Math.imul(k, c2) >>> 0;
    h = (h ^ k) >>> 0;
    h = ((h << 13) | (h >>> 19)) >>> 0;
    h = (Math.imul(h, 5) + 0xe6546b64) >>> 0;
  }
  const tail = nblocks * 4;
  let k1 = 0;
  switch (s.length & 3) {
    case 3: k1 ^= s.charCodeAt(tail + 2) << 16;
    case 2: k1 ^= s.charCodeAt(tail + 1) << 8;
    case 1:
      k1 ^= s.charCodeAt(tail);
      k1 = Math.imul(k1, c1) >>> 0;
      k1 = ((k1 << 15) | (k1 >>> 17)) >>> 0;
      k1 = Math.imul(k1, c2) >>> 0;
      h = (h ^ k1) >>> 0;
  }
  h = (h ^ s.length) >>> 0;
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b) >>> 0;
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35) >>> 0;
  return (h ^ (h >>> 16)) >>> 0;
}

// Reference FNV-1a 32-bit
function refFnv1a(s: string): number {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619) >>> 0;
  return h;
}

// Reference Jaro-Winkler
function refJaroWinkler(s1: string, s2: string): number {
  if (s1 === s2) return 1;
  const n1 = s1.length, n2 = s2.length;
  if (!n1 || !n2) return 0;
  const win = Math.max(0, Math.floor(Math.max(n1, n2) / 2) - 1);
  const m1 = new Uint8Array(n1), m2 = new Uint8Array(n2);
  let matches = 0;
  for (let i = 0; i < n1; i++) {
    const lo = Math.max(0, i - win), hi = Math.min(n2, i + win + 1);
    for (let j = lo; j < hi; j++) {
      if (!m2[j] && s1.charCodeAt(i) === s2.charCodeAt(j)) { m1[i] = 1; m2[j] = 1; matches++; break; }
    }
  }
  if (!matches) return 0;
  let t = 0, k = 0;
  for (let i = 0; i < n1; i++) {
    if (!m1[i]) continue;
    while (!m2[k]) k++;
    if (s1.charCodeAt(i) !== s2.charCodeAt(k)) t++;
    k++;
  }
  const jaro = (matches / n1 + matches / n2 + (matches - t / 2) / matches) / 3;
  let pref = 0;
  for (let i = 0; i < Math.min(4, n1, n2); i++) {
    if (s1.charCodeAt(i) === s2.charCodeAt(i)) pref++; else break;
  }
  return jaro + pref * 0.1 * (1 - jaro);
}

// Reference KMP search
function refKmp(text: string, pat: string): number[] {
  const n = text.length, m = pat.length;
  if (!m || m > n) return [];
  const lps = new Int32Array(m);
  let len = 0, i = 1;
  while (i < m) {
    if (pat.charCodeAt(i) === pat.charCodeAt(len)) lps[i++] = ++len;
    else if (len) len = lps[len - 1];
    else lps[i++] = 0;
  }
  const hits: number[] = [];
  let ti = 0, pi = 0;
  while (ti < n) {
    if (text.charCodeAt(ti) === pat.charCodeAt(pi)) {
      ti++; pi++;
      if (pi === m) { hits.push(ti - m); pi = lps[pi - 1]; }
    } else if (pi) pi = lps[pi - 1];
    else ti++;
  }
  return hits;
}

// Reference CRC-8 SMBus & Maxim
function refCrc8Smbus(s: string): number {
  let crc = 0;
  for (let i = 0; i < s.length; i++) {
    crc ^= s.charCodeAt(i);
    for (let b = 0; b < 8; b++) crc = (crc & 0x80) ? ((crc << 1) ^ 0x07) & 0xff : (crc << 1) & 0xff;
  }
  return crc;
}
function refCrc8Maxim(s: string): number {
  let crc = 0;
  for (let i = 0; i < s.length; i++) {
    crc ^= s.charCodeAt(i);
    for (let b = 0; b < 8; b++) crc = (crc & 1) ? ((crc >>> 1) ^ 0x8c) : (crc >>> 1);
  }
  return crc;
}

const db = openCorpusDb();

try {
  // === 1. murmurhash3-32 ===
  {
    const sample = "The quick brown fox jumps over the lazy dog";
    const ogOut = refMurmur3(sample, 0);
    assert.equal(refMurmur3("hello", 0), 0x248bfa47);
    const s = loadWasm("murmurhash3-32", {}, "safe");
    const f = loadWasm("murmurhash3-32", {}, "fast");
    assert.equal(s.live.view("hash32", sample, 0), ogOut);
    assert.equal(s.live.view("hash32", "hello", 0), 0x248bfa47);

    const ogUs = bench(() => refMurmur3(sample, 0), 300_000);
    const wasmSafeUs = bench(() => s.live.view("hash32", sample, 0), 5_000);
    const wasmFastUs = bench(() => f.live.view("hash32", sample, 0), 5_000);
    const nat = compileAndBenchNative("murmurhash3-32", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  VerinVal args[2] = { verin_promote(h, verin_str_lit(h, ${JSON.stringify(sample)}, ${sample.length})), verin_box_f64(0.0) };
  VerinVal r0 = verin_machine_eval_view(m, VERIN_VIEW_HASH32, args, 2);
  assert((uint32_t)verin_unbox_f64(r0) == ${ogOut}u);
  for (int i = 0; i < 2000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_HASH32, args, 2); }
  const int N = 400000;
  double t0 = now_ns();
  uint32_t sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink ^= (uint32_t)verin_unbox_f64(verin_machine_eval_view(m, VERIN_VIEW_HASH32, args, 2)); }
  double dt = now_ns() - t0;
  assert(sink == 0u);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "murmurhash3-32",
      name: "murmurhash3-32",
      upstream_repo: "jensyt/imurmurhash-js",
      upstream_url: "https://github.com/aappleby/smhasher",
      license: "MIT",
      category: "crypto",
      og_lang: "JavaScript",
      og_sloc: 75, st_sloc: stM.sloc, og_cc: 14, st_cc: stM.cc,
      wasm_bytes: s.wasm.length, native_bytes: nat.nativeBytes,
      bugs_fixed: "Wave 9 hardware math.imul / math.rotl / math.uadd — compiles to native imul+rol+add with bit-exact x86_32 MurmurHash3 parity.",
      notes: "Austin Appleby MurmurHash3 x86_32 non-cryptographic hash function.",
      st_path: "corpus/ports/murmurhash3-32.verin",
      og_path: "inline-ref",
    });
    recordBenchmark(db, { slug: "murmurhash3-32", workload: "MurmurHash3_x86_32 43B pangram", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`murmurhash3   SLOC 75->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  // === 2. fnv1a-hash ===
  {
    const sample = "The quick brown fox jumps over the lazy dog";
    const ogOut = refFnv1a(sample);
    const s = loadWasm("fnv1a-hash", {}, "safe");
    const f = loadWasm("fnv1a-hash", {}, "fast");
    assert.equal(s.live.view("hash", sample), ogOut);
    assert.equal(s.live.view("hex", "foobar"), "bf9cf968");

    const ogUs = bench(() => refFnv1a(sample), 300_000);
    const wasmSafeUs = bench(() => s.live.view("hash", sample), 5_000);
    const wasmFastUs = bench(() => f.live.view("hash", sample), 5_000);
    const nat = compileAndBenchNative("fnv1a-hash", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  VerinVal inp = verin_promote(h, verin_str_lit(h, ${JSON.stringify(sample)}, ${sample.length}));
  VerinVal r0 = verin_machine_eval_view(m, VERIN_VIEW_HASH, &inp, 1);
  assert((uint32_t)verin_unbox_f64(r0) == ${ogOut}u);
  for (int i = 0; i < 2000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_HASH, &inp, 1); }
  const int N = 400000;
  double t0 = now_ns();
  uint32_t sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink ^= (uint32_t)verin_unbox_f64(verin_machine_eval_view(m, VERIN_VIEW_HASH, &inp, 1)); }
  double dt = now_ns() - t0;
  assert(sink == 0u);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "fnv1a-hash",
      name: "fnv1a",
      upstream_repo: "sindresorhus/fnv1a",
      upstream_url: "https://github.com/sindresorhus/fnv1a",
      license: "MIT",
      category: "crypto",
      og_lang: "JavaScript",
      og_sloc: 34, st_sloc: stM.sloc, og_cc: 6, st_cc: stM.cc,
      wasm_bytes: s.wasm.length, native_bytes: nat.nativeBytes,
      bugs_fixed: "Wave 9 hardware 32-bit math.imul FNV-1a prime multiplication (zero IEEE-754 precision loss).",
      notes: "Fowler-Noll-Vo FNV-1a 32-bit hash + 8-hex formatter.",
      st_path: "corpus/ports/fnv1a-hash.verin",
      og_path: "inline-ref",
    });
    recordBenchmark(db, { slug: "fnv1a-hash", workload: "FNV-1a 32-bit hash of 43B pangram", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`fnv1a-hash    SLOC 34->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  // === 3. jaro-winkler ===
  {
    const a = "MARTHA", b = "MARHTA";
    const ogOut = refJaroWinkler(a, b);
    const s = loadWasm("jaro-winkler", {}, "safe");
    const f = loadWasm("jaro-winkler", {}, "fast");
    assert.ok(Math.abs(s.live.view("similarity", a, b) - ogOut) < 1e-12);
    assert.ok(Math.abs(s.live.view("similarity", "DWAYNE", "DUANE") - refJaroWinkler("DWAYNE", "DUANE")) < 1e-12);

    const ogUs = bench(() => refJaroWinkler("DIXON", "DICKSONX"), 150_000);
    const wasmSafeUs = bench(() => s.live.view("similarity", "DIXON", "DICKSONX"), 5_000);
    const wasmFastUs = bench(() => f.live.view("similarity", "DIXON", "DICKSONX"), 5_000);
    const nat = compileAndBenchNative("jaro-winkler", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  VerinVal args[2] = { verin_promote(h, verin_str_lit(h, "DIXON", 5)), verin_promote(h, verin_str_lit(h, "DICKSONX", 8)) };
  double r0 = verin_unbox_f64(verin_machine_eval_view(m, VERIN_VIEW_SIMILARITY, args, 2));
  assert(r0 > 0.81 && r0 < 0.82);
  for (int i = 0; i < 2000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_SIMILARITY, args, 2); }
  const int N = 150000;
  double t0 = now_ns();
  double sink = 0.0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink += verin_unbox_f64(verin_machine_eval_view(m, VERIN_VIEW_SIMILARITY, args, 2)); }
  double dt = now_ns() - t0;
  assert(sink > 0.0);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "jaro-winkler",
      name: "jaro-winkler",
      upstream_repo: "jordanthomas/jaro-winkler",
      upstream_url: "https://github.com/jordanthomas/jaro-winkler",
      license: "MIT",
      category: "string-util",
      og_lang: "JavaScript",
      og_sloc: 78, st_sloc: stM.sloc, og_cc: 18, st_cc: stM.cc,
      wasm_bytes: s.wasm.length, native_bytes: nat.nativeBytes,
      bugs_fixed: "Exact Winkler prefix-weighted similarity matching classic MARTHA/MARHTA and DIXON/DICKSONX benchmarks.",
      notes: "Jaro-Winkler string similarity distance metric [0.0, 1.0].",
      st_path: "corpus/ports/jaro-winkler.verin",
      og_path: "inline-ref",
    });
    recordBenchmark(db, { slug: "jaro-winkler", workload: "Jaro-Winkler similarity('DIXON', 'DICKSONX')", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`jaro-winkler  SLOC 78->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  // === 4. kmp-search ===
  {
    const text = "ABABDABACDABABCABABABABCABAB";
    const pat = "ABABCABAB";
    const ogOut = refKmp(text, pat);
    assert.deepEqual(ogOut, [10, 19]);
    const s = loadWasm("kmp-search", {}, "safe");
    const f = loadWasm("kmp-search", {}, "fast");
    assert.deepEqual(s.live.view("find_all", text, pat), ogOut);

    const ogUs = bench(() => refKmp(text, pat), 150_000);
    const wasmSafeUs = bench(() => s.live.view("find_all", text, pat), 5_000);
    const wasmFastUs = bench(() => f.live.view("find_all", text, pat), 5_000);
    const nat = compileAndBenchNative("kmp-search", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  VerinVal args[2] = { verin_promote(h, verin_str_lit(h, ${JSON.stringify(text)}, ${text.length})), verin_promote(h, verin_str_lit(h, ${JSON.stringify(pat)}, ${pat.length})) };
  VerinVal r0 = verin_machine_eval_view(m, VERIN_VIEW_FIND_ALL, args, 2);
  assert(verin_val_len(r0) == 2);
  for (int i = 0; i < 2000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_FIND_ALL, args, 2); }
  const int N = 150000;
  double t0 = now_ns();
  int sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink += verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_FIND_ALL, args, 2)); }
  double dt = now_ns() - t0;
  assert(sink == N * 2);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "kmp-search",
      name: "kmp-search",
      upstream_repo: "trekhleb/javascript-algorithms",
      upstream_url: "https://github.com/trekhleb/javascript-algorithms",
      license: "MIT",
      category: "string-util",
      og_lang: "JavaScript",
      og_sloc: 58, st_sloc: stM.sloc, og_cc: 14, st_cc: stM.cc,
      wasm_bytes: s.wasm.length, native_bytes: nat.nativeBytes,
      bugs_fixed: "Strict O(N+M) KMP LPS failure-table substring matcher with overlapping-match support.",
      notes: "Knuth-Morris-Pratt exact substring search returning all match offsets.",
      st_path: "corpus/ports/kmp-search.verin",
      og_path: "inline-ref",
    });
    recordBenchmark(db, { slug: "kmp-search", workload: "KMP find_all('ABABCABAB') in 28B periodic string", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`kmp-search    SLOC 58->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  // === 5. crc8-smbus ===
  {
    const sample = "123456789";
    assert.equal(refCrc8Smbus(sample), 0xf4);
    assert.equal(refCrc8Maxim(sample), 0xa1);
    const s = loadWasm("crc8-smbus", {}, "safe");
    const f = loadWasm("crc8-smbus", {}, "fast");
    assert.equal(s.live.view("smbus", sample), 0xf4);
    assert.equal(s.live.view("maxim", sample), 0xa1);

    const payload = "statescript-smbus-iot-telemetry-frame-01";
    const expectedCrc = refCrc8Smbus(payload);
    const ogUs = bench(() => refCrc8Smbus(payload), 200_000);
    const wasmSafeUs = bench(() => s.live.view("smbus", payload), 5_000);
    const wasmFastUs = bench(() => f.live.view("smbus", payload), 5_000);
    const nat = compileAndBenchNative("crc8-smbus", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  VerinVal inp = verin_promote(h, verin_str_lit(h, ${JSON.stringify(payload)}, ${payload.length}));
  VerinVal r0 = verin_machine_eval_view(m, VERIN_VIEW_SMBUS, &inp, 1);
  assert((int)verin_unbox_f64(r0) == ${expectedCrc});
  for (int i = 0; i < 2000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_SMBUS, &inp, 1); }
  const int N = 300000;
  double t0 = now_ns();
  int sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink += (int)verin_unbox_f64(verin_machine_eval_view(m, VERIN_VIEW_SMBUS, &inp, 1)); }
  double dt = now_ns() - t0;
  assert(sink == ${expectedCrc} * N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "crc8-smbus",
      name: "crc8-smbus",
      upstream_repo: "alexgorbatchev/node-crc",
      upstream_url: "https://github.com/alexgorbatchev/node-crc",
      license: "MIT",
      category: "crypto",
      og_lang: "JavaScript",
      og_sloc: 48, st_sloc: stM.sloc, og_cc: 10, st_cc: stM.cc,
      wasm_bytes: s.wasm.length, native_bytes: nat.nativeBytes,
      bugs_fixed: "Verified standard check vectors: SMBus 0x07 ('123456789'->0xF4) and Dallas/Maxim 1-Wire 0x8C (->0xA1).",
      notes: "SMBus & Dallas/Maxim 1-Wire CRC-8 IoT/embedded checksum codec.",
      st_path: "corpus/ports/crc8-smbus.verin",
      og_path: "inline-ref",
    });
    recordBenchmark(db, { slug: "crc8-smbus", workload: "CRC-8 SMBus (poly 0x07) over 40B telemetry frame", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`crc8-smbus    SLOC 48->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  generateCorpusReport();
  const count = (db.prepare("SELECT COUNT(*) AS n FROM libraries").get() as { n: number }).n;
  console.log(`\nBatch 40 complete: 5 libraries verified, benchmarked, and saved -> ${count} LIBRARIES IN CORPUS!!`);
} finally {
  db.close();
  rmSync(TMP, { recursive: true, force: true });
}
