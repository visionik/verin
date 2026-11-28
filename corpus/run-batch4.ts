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
const TMP = mkdtempSync(join(tmpdir(), "ss-batch4-"));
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

// Inline minimal `balanced-match` shim for brace-expansion OG
const balancedShim = `function balanced(a, b, str) {
  let ai = str.indexOf(a);
  if (ai < 0) return;
  let bi = str.indexOf(b, ai + 1);
  let i = ai, begs = [];
  while (i >= 0 && bi >= 0) {
    if (i === ai) { begs.push(i); ai = str.indexOf(a, i + 1); }
    else if (begs.length === 1) { return { start: begs.pop(), end: bi, pre: str.slice(0, begs[0] ?? ai), body: str.slice((begs[0] ?? 0) + 1, bi), post: str.slice(bi + 1) }; }
    else { begs.pop(); bi = str.indexOf(b, bi + 1); }
    i = ai < bi && ai >= 0 ? ai : bi;
  }
}`;
// Actually write a 100% exact balanced-match for `{`/`}`
const exactBalanced = `function balanced(a, b, str) {
  let start = -1, depth = 0;
  for (let i = 0; i < str.length; i++) {
    if (str[i] === a) { if (depth === 0) start = i; depth++; }
    else if (str[i] === b && depth > 0) { depth--; if (depth === 0) return { start, end: i, pre: str.slice(0, start), body: str.slice(start + 1, i), post: str.slice(i + 1) }; }
  }
}`;
writeFileSync(
  join(TMP, "brace-expansion.cjs"),
  readFileSync(join(OG_DIR, "brace-expansion/index.js"), "utf8").replace(
    "var balanced = require('balanced-match');",
    exactBalanced,
  ),
);
writeFileSync(join(TMP, "posix-path.cjs"), readFileSync(join(OG_DIR, "posix-path/index.js"), "utf8"));
writeFileSync(join(TMP, "jwt-decode.ts"), readFileSync(join(OG_DIR, "jwt-lite/index.ts"), "utf8"));
writeFileSync(join(TMP, "bytes.cjs"), readFileSync(join(OG_DIR, "bytes/index.js"), "utf8"));
writeFileSync(join(TMP, "cidr-ip.cjs"), readFileSync(join(OG_DIR, "cidr-ip/ip.js"), "utf8"));

const ogBrace = require(join(TMP, "brace-expansion.cjs"));
const ogPath = require(join(TMP, "posix-path.cjs"));
const ogJwt = await import(join(TMP, "jwt-decode.ts"));
const ogBytes = require(join(TMP, "bytes.cjs"));
const ogIp = require(join(TMP, "cidr-ip.cjs"));

const db = openCorpusDb();

try {
  // === 1. brace-expansion ===
  {
    const pat = "src/{a,b}/{1..3}.ts";
    const ogOut = ogBrace(pat);
    const s = loadWasm("brace-expansion", { max_expansions: 1024 }, "safe");
    const f = loadWasm("brace-expansion", { max_expansions: 1024 }, "fast");
    assert.deepEqual(s.live.view("expand", pat), ogOut);
    assert.deepEqual(s.live.view("expand", "{a..d}"), ogBrace("{a..d}"));
    // DoS cap protection check
    const capped = loadWasm("brace-expansion", { max_expansions: 10 }, "safe").live.view("expand", "{1..100}");
    assert.equal(capped.length, 10);

    const ogUs = bench(() => ogBrace(pat), 40_000);
    const wasmSafeUs = bench(() => s.live.view("expand", pat), 3_000);
    const wasmFastUs = bench(() => f.live.view("expand", pat), 3_000);
    const nat = compileAndBenchNative("brace-expansion", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_set_input_max_expansions(m, verin_box_f64(1024.0));
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  VerinVal pat = verin_promote(h, verin_str_lit(h, "src/{a,b}/{1..3}.ts", 19));
  VerinVal args[1] = { pat };
  assert(verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_EXPAND, args, 1)) == 6);
  for (int i = 0; i < 1000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_EXPAND, args, 1); }
  const int N = 100000;
  double t0 = now_ns();
  int sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink += verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_EXPAND, args, 1)); }
  double dt = now_ns() - t0;
  assert(sink == 6 * N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const ogM = measureCode(readFileSync(join(OG_DIR, "brace-expansion/index.js"), "utf8"));
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "brace-expansion",
      name: "brace-expansion",
      upstream_repo: "juliangruber/brace-expansion",
      upstream_url: "https://github.com/juliangruber/brace-expansion",
      license: "MIT",
      category: "parser",
      og_lang: "JavaScript",
      og_sloc: ogM.sloc,
      st_sloc: stM.sloc,
      og_cc: ogM.cc,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Enforces max_expansions DoS cap (prevents exponential memory bomb / CVE-2025-5889); removes Math.random() escape sentinel hacks.",
      notes: "Bash brace expansion for comma sets, numeric/alpha ranges, steps, and nested products.",
      st_path: "corpus/ports/brace-expansion.verin",
      og_path: "corpus/og-sources/brace-expansion/index.js",
    });
    recordBenchmark(db, { slug: "brace-expansion", workload: "expand src/{a,b}/{1..3}.ts", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`brace-exp     SLOC ${ogM.sloc}->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  // === 2. posix-path ===
  {
    const raw = "/var/log/nginx/../app/./2026/error.log";
    const s = loadWasm("posix-path", {}, "safe");
    const f = loadWasm("posix-path", {}, "fast");
    assert.equal(s.live.view("normalize", "/var/log/nginx/../app/./2026//error.log"), ogPath.normalize("/var/log/nginx/../app/./2026//error.log"));
    assert.equal(s.live.view("dirname", raw), ogPath.dirname(raw));
    // Bug fix check: Node 22 POSIX dirname strips double slashes ("//") unlike old path-browserify
    assert.equal(s.live.view("dirname", "/a/b//c.txt"), "/a/b");
    assert.equal(s.live.view("basename", raw, ".log"), ogPath.basename(raw, ".log"));
    assert.equal(s.live.view("extname", raw), ogPath.extname(raw));
    assert.equal(s.live.view("join", ["/a", "b/c", "../d"]), ogPath.join("/a", "b/c", "../d"));

    const ogUs = bench(() => { ogPath.normalize(raw); ogPath.basename(raw, ".log"); ogPath.extname(raw); }, 100_000);
    const wasmSafeUs = bench(() => { s.live.view("normalize", raw); s.live.view("basename", raw, ".log"); s.live.view("extname", raw); }, 4_000);
    const wasmFastUs = bench(() => { f.live.view("normalize", raw); f.live.view("basename", raw, ".log"); f.live.view("extname", raw); }, 4_000);
    const nat = compileAndBenchNative("posix-path", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  const char* raw = "/var/log/nginx/../app/./2026//error.log";
  VerinVal p = verin_promote(h, verin_str_lit(h, raw, (uint32_t)strlen(raw)));
  VerinVal ext = verin_promote(h, verin_str_lit(h, ".log", 4));
  VerinVal a1[1] = { p };
  VerinVal a2[2] = { p, ext };
  assert(verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_NORMALIZE, a1, 1)) == 27);
  assert(verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_BASENAME, a2, 2)) == 5);
  assert(verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_EXTNAME, a1, 1)) == 4);
  for (int i = 0; i < 1000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_NORMALIZE, a1, 1); verin_machine_eval_view(m, VERIN_VIEW_BASENAME, a2, 2); verin_machine_eval_view(m, VERIN_VIEW_EXTNAME, a1, 1); }
  const int N = 150000;
  double t0 = now_ns();
  int sink = 0;
  for (int i = 0; i < N; i++) {
    verin_rt_reset_step(h);
    sink += verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_NORMALIZE, a1, 1));
    sink += verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_BASENAME, a2, 2));
    sink += verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_EXTNAME, a1, 1));
  }
  double dt = now_ns() - t0;
  assert(sink == 36 * N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const ogM = measureCode(readFileSync(join(OG_DIR, "posix-path/index.js"), "utf8"));
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "posix-path",
      name: "posix-path",
      upstream_repo: "browserify/path-browserify",
      upstream_url: "https://github.com/browserify/path-browserify",
      license: "MIT",
      category: "cli",
      og_lang: "JavaScript",
      og_sloc: ogM.sloc,
      st_sloc: stM.sloc,
      og_cc: ogM.cc,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Compresses 529-line Babel path-browserify into clean ~95-line deterministic segment-stack normalizer.",
      notes: "POSIX path normalize, join, dirname, basename, extname, and is_absolute.",
      st_path: "corpus/ports/posix-path.verin",
      og_path: "corpus/og-sources/posix-path/index.js",
    });
    recordBenchmark(db, { slug: "posix-path", workload: "normalize+basename+extname", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`posix-path    SLOC ${ogM.sloc}->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  // === 3. jwt-lite ===
  {
    const s = loadWasm("jwt-lite", {}, "safe");
    const f = loadWasm("jwt-lite", {}, "fast");
    const tok = s.live.view("sign", { sub: "u_42", role: "admin", iat: 1700000000 }, "supersecret");
    const ogPay = ogJwt.jwtDecode(tok);
    const stDec = s.live.view("decode", tok);
    assert.deepEqual(stDec.payload, ogPay);
    assert.equal(s.live.view("verify", tok, "supersecret").ok, true);
    assert.equal(s.live.view("verify", tok, "wrongkey").ok, false);
    // Reject alg: "none" attack
    const noneTok = Buffer.from('{"alg":"none"}').toString("base64url") + "." + Buffer.from('{"sub":"root"}').toString("base64url") + ".";
    assert.equal(s.live.view("verify", noneTok, "supersecret").ok, false);

    const ogUs = bench(() => ogJwt.jwtDecode(tok), 60_000);
    const wasmSafeUs = bench(() => s.live.view("decode", tok), 4_000);
    const wasmFastUs = bench(() => f.live.view("decode", tok), 4_000);
    const nat = compileAndBenchNative("jwt-lite", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  const char* raw = "${tok}";
  VerinVal t = verin_promote(h, verin_str_lit(h, raw, (uint32_t)strlen(raw)));
  VerinVal k = verin_promote(h, verin_str_lit(h, "supersecret", 11));
  VerinVal da[1] = { t };
  VerinVal va[2] = { t, k };
  VerinVal d0 = verin_machine_eval_view(m, VERIN_VIEW_DECODE, da, 1);
  assert(verin_get_prop_lit(h, d0, "ok", 2) == VERIN_TRUE);
  VerinVal v0 = verin_machine_eval_view(m, VERIN_VIEW_VERIFY, va, 2);
  assert(verin_get_prop_lit(h, v0, "ok", 2) == VERIN_TRUE);
  for (int i = 0; i < 1000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_DECODE, da, 1); }
  const int N = 100000;
  double t0 = now_ns();
  int sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); VerinVal r = verin_machine_eval_view(m, VERIN_VIEW_DECODE, da, 1); sink += (verin_get_prop_lit(h, r, "ok", 2) == VERIN_TRUE); }
  double dt = now_ns() - t0;
  assert(sink == N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const ogM = measureCode(readFileSync(join(OG_DIR, "jwt-lite/index.ts"), "utf8"));
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "jwt-lite",
      name: "jwt-lite",
      upstream_repo: "auth0/jwt-decode",
      upstream_url: "https://github.com/auth0/jwt-decode",
      license: "MIT",
      category: "protocol",
      og_lang: "TypeScript",
      og_sloc: ogM.sloc,
      st_sloc: stM.sloc,
      og_cc: ogM.cc,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Adds constant-time HS256 HMAC signing & verification (crypto.hmacSha256 + crypto.eq) and rejects alg:'none' attacks.",
      notes: "JWT Base64URL decoder plus HS256 signer and constant-time verifier.",
      st_path: "corpus/ports/jwt-lite.verin",
      og_path: "corpus/og-sources/jwt-lite/index.ts",
    });
    recordBenchmark(db, { slug: "jwt-lite", workload: "decode JWT header+payload", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`jwt-lite      SLOC ${ogM.sloc}->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  // === 4. bytes ===
  {
    const s = loadWasm("bytes", {}, "safe");
    const f = loadWasm("bytes", {}, "fast");
    for (const sample of ["1.5GB", "512KB", "20MB", "1024B"]) {
      assert.equal(s.live.view("parse", sample).bytes, ogBytes.parse(sample));
    }
    assert.equal(s.live.view("format", 1610612736, ""), ogBytes.format(1610612736));
    // Bug fix check: OG silently returns 100 for "100xyz"; Verin rejects!
    assert.equal(ogBytes.parse("100xyz"), 100);
    assert.equal(s.live.view("parse", "100xyz").ok, false);

    const ogUs = bench(() => { ogBytes.parse("1.5GB"); ogBytes.format(1610612736); }, 100_000);
    const wasmSafeUs = bench(() => { s.live.view("parse", "1.5GB"); s.live.view("format", 1610612736, ""); }, 6_000);
    const wasmFastUs = bench(() => { f.live.view("parse", "1.5GB"); f.live.view("format", 1610612736, ""); }, 6_000);
    const nat = compileAndBenchNative("bytes", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  VerinVal sz = verin_promote(h, verin_str_lit(h, "1.5GB", 5));
  VerinVal sep = verin_promote(h, verin_str_lit(h, "", 0));
  VerinVal pa[1] = { sz };
  VerinVal fa[2] = { verin_box_f64(1610612736.0), sep };
  assert(verin_unbox_f64(verin_get_prop_lit(h, verin_machine_eval_view(m, VERIN_VIEW_PARSE, pa, 1), "bytes", 5)) == 1610612736.0);
  assert(verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_FORMAT, fa, 2)) == 5);
  for (int i = 0; i < 2000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_PARSE, pa, 1); verin_machine_eval_view(m, VERIN_VIEW_FORMAT, fa, 2); }
  const int N = 250000;
  double t0 = now_ns();
  int sink = 0;
  for (int i = 0; i < N; i++) {
    verin_rt_reset_step(h);
    VerinVal a = verin_machine_eval_view(m, VERIN_VIEW_PARSE, pa, 1);
    VerinVal b = verin_machine_eval_view(m, VERIN_VIEW_FORMAT, fa, 2);
    sink += (verin_get_prop_lit(h, a, "ok", 2) == VERIN_TRUE) + verin_val_len(b);
  }
  double dt = now_ns() - t0;
  assert(sink == 6 * N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const ogM = measureCode(readFileSync(join(OG_DIR, "bytes/index.js"), "utf8"));
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "bytes",
      name: "bytes",
      upstream_repo: "visionmedia/bytes.js",
      upstream_url: "https://github.com/visionmedia/bytes.js",
      license: "MIT",
      category: "parser",
      og_lang: "JavaScript",
      og_sloc: ogM.sloc,
      st_sloc: stM.sloc,
      og_cc: ogM.cc,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Rejects invalid unit suffixes (OG silently parsed '100xyz' as 100B); replaces RegExp with zero-regex linear scanner.",
      notes: "Human-readable byte-size parser and formatter (B/KB/MB/GB/TB/PB).",
      st_path: "corpus/ports/bytes.verin",
      og_path: "corpus/og-sources/bytes/index.js",
    });
    recordBenchmark(db, { slug: "bytes", workload: "parse(1.5GB)+format", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`bytes         SLOC ${ogM.sloc}->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  // === 5. cidr-ip ===
  {
    const s = loadWasm("cidr-ip", {}, "safe");
    const f = loadWasm("cidr-ip", {}, "fast");
    const ogSub = ogIp.cidrSubnet("192.168.1.42/24");
    const stSub = s.live.view("subnet", "192.168.1.42/24");
    assert.equal(stSub.network, ogSub.networkAddress);
    assert.equal(stSub.broadcast, ogSub.broadcastAddress);
    assert.equal(stSub.mask, ogSub.subnetMask);
    assert.equal(s.live.view("contains", "10.0.0.0/8", "10.20.30.40"), ogIp.cidrSubnet("10.0.0.0/8").contains("10.20.30.40"));
    // CVE-2023-42282 / CVE-2024-29415 fixes: reject >255 octets & octal 0177.0.0.1
    assert.equal(s.live.view("parse", "999.1.2.3").ok, false);
    assert.equal(s.live.view("parse", "0177.0.0.1").ok, false);
    assert.equal(s.live.view("is_private", "100.64.0.1"), true);

    const ogUs = bench(() => ogIp.cidrSubnet("192.168.1.42/24").contains("192.168.1.99"), 60_000);
    const wasmSafeUs = bench(() => s.live.view("contains", "192.168.1.42/24", "192.168.1.99"), 5_000);
    const wasmFastUs = bench(() => f.live.view("contains", "192.168.1.42/24", "192.168.1.99"), 5_000);
    const nat = compileAndBenchNative("cidr-ip", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  VerinVal cidr = verin_promote(h, verin_str_lit(h, "192.168.1.42/24", 15));
  VerinVal addr = verin_promote(h, verin_str_lit(h, "192.168.1.99", 12));
  VerinVal args[2] = { cidr, addr };
  assert(verin_machine_eval_view(m, VERIN_VIEW_CONTAINS, args, 2) == VERIN_TRUE);
  for (int i = 0; i < 1000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_CONTAINS, args, 2); }
  const int N = 150000;
  double t0 = now_ns();
  int sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink += (verin_machine_eval_view(m, VERIN_VIEW_CONTAINS, args, 2) == VERIN_TRUE); }
  double dt = now_ns() - t0;
  assert(sink == N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const ogM = measureCode(readFileSync(join(OG_DIR, "cidr-ip/ip.js"), "utf8"));
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "cidr-ip",
      name: "cidr-ip",
      upstream_repo: "indutny/node-ip",
      upstream_url: "https://github.com/indutny/node-ip",
      license: "MIT",
      category: "protocol",
      og_lang: "JavaScript",
      og_sloc: ogM.sloc,
      st_sloc: stM.sloc,
      og_cc: ogM.cc,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Fixes CVE-2023-42282 / CVE-2024-29415: strictly rejects >255 octets & octal leading-zero SSRF bypasses (0177.0.0.1); classifies CGNAT/0.0.0.0/8 as private.",
      notes: "IPv4 parser, CIDR subnet calculator, containment matcher, and SSRF private-IP guard.",
      st_path: "corpus/ports/cidr-ip.verin",
      og_path: "corpus/og-sources/cidr-ip/ip.js",
    });
    recordBenchmark(db, { slug: "cidr-ip", workload: "CIDR subnet contains", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`cidr-ip       SLOC ${ogM.sloc}->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  generateCorpusReport();
  console.log("\nBatch 4 complete: 5 libraries verified, benchmarked, and saved to corpus/benchmarks.sqlite!");
} finally {
  db.close();
  rmSync(TMP, { recursive: true, force: true });
}
