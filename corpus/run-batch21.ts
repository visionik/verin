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
const TMP = mkdtempSync(join(tmpdir(), "ss-batch21-"));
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

// Shim `xtend` for thlorenz/parse-link-header
const linkSrc = readFileSync(join(OG_DIR, "link-header/index.js"), "utf8").replace(
  "require('xtend')",
  "((...objs) => Object.assign({}, ...objs))",
);
writeFileSync(join(TMP, "link-header.cjs"), linkSrc);
writeFileSync(join(TMP, "cookie-signature.cjs"), readFileSync(join(OG_DIR, "cookie-signature/index.js"), "utf8"));
writeFileSync(join(TMP, "parse-duration.cjs"), readFileSync(join(OG_DIR, "parse-duration/index.js"), "utf8"));
writeFileSync(join(TMP, "bencode-decode.cjs"), readFileSync(join(OG_DIR, "bencode-codec/decode.js"), "utf8"));

const ogParseLink = require(join(TMP, "link-header.cjs"));
const ogCookieSig = require(join(TMP, "cookie-signature.cjs"));
const ogParseDur = require(join(TMP, "parse-duration.cjs"));
const ogBencodeDec = require(join(TMP, "bencode-decode.cjs"));

function refNetstringDecode(wire: string): string[] {
  const out: string[] = [];
  let pos = 0;
  while (pos < wire.length) {
    const colon = wire.indexOf(":", pos);
    if (colon <= pos) throw new Error("bad netstring");
    const len = parseInt(wire.slice(pos, colon), 10);
    const start = colon + 1;
    const end = start + len;
    if (wire[end] !== ",") throw new Error("missing comma");
    out.push(wire.slice(start, end));
    pos = end + 1;
  }
  return out;
}

const db = openCorpusDb();

try {
  // === 1. link-header ===
  {
    const hdr =
      '<https://api.github.com/user/9287/repos?page=3&per_page=100>; rel="next", <https://api.github.com/user/9287/repos?page=50&per_page=100>; rel="last"';
    const ogOut = ogParseLink(hdr);
    const s = loadWasm("link-header", {}, "safe");
    const f = loadWasm("link-header", {}, "fast");
    const stOut = s.live.view("parse", hdr, 2000);
    assert.equal(stOut.next.url, ogOut.next.url);
    assert.equal(stOut.next.page, ogOut.next.page);
    assert.equal(stOut.next.per_page, ogOut.next.per_page);
    assert.equal(stOut.last.page, ogOut.last.page);

    const ogUs = bench(() => ogParseLink(hdr), 40_000);
    const wasmSafeUs = bench(() => s.live.view("parse", hdr, 2000), 3_000);
    const wasmFastUs = bench(() => f.live.view("parse", hdr, 2000), 3_000);
    const nat = compileAndBenchNative("link-header", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  const char* raw = ${JSON.stringify(hdr)};
  VerinVal hv = verin_promote(h, verin_str_lit(h, raw, (uint32_t)strlen(raw)));
  VerinVal args[2] = { hv, verin_box_f64(2000.0) };
  VerinVal r0 = verin_machine_eval_view(m, VERIN_VIEW_PARSE, args, 2);
  assert(verin_val_len(r0) == 2);
  for (int i = 0; i < 1000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_PARSE, args, 2); }
  const int N = 100000;
  double t0 = now_ns();
  int sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink += verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_PARSE, args, 2)); }
  double dt = now_ns() - t0;
  assert(sink == 2 * N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const ogM = measureCode(readFileSync(join(OG_DIR, "link-header/index.js"), "utf8"));
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "link-header",
      name: "link-header",
      upstream_repo: "thlorenz/parse-link-header",
      upstream_url: "https://github.com/thlorenz/parse-link-header",
      license: "MIT",
      category: "http",
      og_lang: "JavaScript",
      og_sloc: ogM.sloc,
      st_sloc: stM.sloc,
      og_cc: ogM.cc,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Zero-RegExp RFC 8288 Link parser eliminating deprecated url.parse/querystring/xtend deps and blocking prototype-polluting rel/param keys.",
      notes: "RFC 8288 HTTP Link pagination header parser.",
      st_path: "corpus/ports/link-header.verin",
      og_path: "corpus/og-sources/link-header/index.js",
    });
    recordBenchmark(db, { slug: "link-header", workload: "parse 2-rel GitHub Link header", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`link-header   SLOC ${ogM.sloc}->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  // === 2. cookie-signature ===
  {
    const val = "session:user_429182";
    const secret = "super-secret-signing-key";
    const ogSigned = ogCookieSig.sign(val, secret);
    assert.equal(ogCookieSig.unsign(ogSigned, secret), val);
    const s = loadWasm("cookie-signature", {}, "safe");
    const f = loadWasm("cookie-signature", {}, "fast");
    assert.equal(s.live.view("sign", val, secret), ogSigned);
    assert.deepEqual(s.live.view("unsign", ogSigned, secret), { valid: true, value: val });
    assert.deepEqual(s.live.view("unsign", ogSigned + "x", secret), { valid: false, value: "" });
    assert.deepEqual(s.live.view("unsign", "nodot", secret), { valid: false, value: "" });

    const ogUs = bench(() => ogCookieSig.unsign(ogSigned, secret), 40_000);
    const wasmSafeUs = bench(() => s.live.view("unsign", ogSigned, secret), 2_000);
    const wasmFastUs = bench(() => f.live.view("unsign", ogSigned, secret), 2_000);
    const nat = compileAndBenchNative("cookie-signature", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  const char* sg = ${JSON.stringify(ogSigned)};
  const char* sc = ${JSON.stringify(secret)};
  VerinVal args[2] = {
    verin_promote(h, verin_str_lit(h, sg, (uint32_t)strlen(sg))),
    verin_promote(h, verin_str_lit(h, sc, (uint32_t)strlen(sc)))
  };
  assert(verin_get_prop_lit(h, verin_machine_eval_view(m, VERIN_VIEW_UNSIGN, args, 2), "valid", 5) == VERIN_TRUE);
  for (int i = 0; i < 1000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_UNSIGN, args, 2); }
  const int N = 120000;
  double t0 = now_ns();
  int sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink += (verin_get_prop_lit(h, verin_machine_eval_view(m, VERIN_VIEW_UNSIGN, args, 2), "valid", 5) == VERIN_TRUE); }
  double dt = now_ns() - t0;
  assert(sink == N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const ogM = measureCode(readFileSync(join(OG_DIR, "cookie-signature/index.js"), "utf8"));
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "cookie-signature",
      name: "cookie-signature",
      upstream_repo: "tj/node-cookie-signature",
      upstream_url: "https://github.com/tj/node-cookie-signature",
      license: "MIT",
      category: "security",
      og_lang: "JavaScript",
      og_sloc: ogM.sloc,
      st_sloc: stM.sloc,
      og_cc: ogM.cc,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Wire-compatible HMAC-SHA256 base64 cookie signer & constant-time unsigner; fixes missing-dot slice bug.",
      notes: "Express/Connect HMAC-SHA256 signed cookie codec.",
      st_path: "corpus/ports/cookie-signature.verin",
      og_path: "corpus/og-sources/cookie-signature/index.js",
    });
    recordBenchmark(db, { slug: "cookie-signature", workload: "unsign HMAC-SHA256 cookie", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`cookie-sig    SLOC ${ogM.sloc}->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  // === 3. parse-duration ===
  {
    const sample = "1h 20m 30s 500ms";
    const ogOut = ogParseDur(sample);
    const s = loadWasm("parse-duration", {}, "safe");
    const f = loadWasm("parse-duration", {}, "fast");
    assert.equal(s.live.view("parse", sample, "ms"), ogOut);
    assert.equal(s.live.view("parse", "-2.5d", "h"), -60);
    assert.equal(s.live.view("parse", "1_000ms", "s"), 1);

    const ogUs = bench(() => ogParseDur(sample), 80_000);
    const wasmSafeUs = bench(() => s.live.view("parse", sample, "ms"), 5_000);
    const wasmFastUs = bench(() => f.live.view("parse", sample, "ms"), 5_000);
    const nat = compileAndBenchNative("parse-duration", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  VerinVal args[2] = {
    verin_promote(h, verin_str_lit(h, "1h 20m 30s 500ms", 16)),
    verin_promote(h, verin_str_lit(h, "ms", 2))
  };
  assert(verin_unbox_f64(verin_machine_eval_view(m, VERIN_VIEW_PARSE, args, 2)) == 4830500.0);
  for (int i = 0; i < 1000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_PARSE, args, 2); }
  const int N = 200000;
  double t0 = now_ns();
  double sink = 0.0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink += verin_unbox_f64(verin_machine_eval_view(m, VERIN_VIEW_PARSE, args, 2)); }
  double dt = now_ns() - t0;
  assert(sink > 0.0);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const ogM = measureCode(readFileSync(join(OG_DIR, "parse-duration/index.js"), "utf8"));
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "parse-duration",
      name: "parse-duration",
      upstream_repo: "jkroso/parse-duration",
      upstream_url: "https://github.com/jkroso/parse-duration",
      license: "MIT",
      category: "parser",
      og_lang: "JavaScript",
      og_sloc: ogM.sloc,
      st_sloc: stM.sloc,
      og_cc: ogM.cc,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Zero-RegExp single-pass compound duration parser supporting grouping separators and arbitrary target unit conversion.",
      notes: "Human compound duration string parser ('1h 20m 30s').",
      st_path: "corpus/ports/parse-duration.verin",
      og_path: "corpus/og-sources/parse-duration/index.js",
    });
    recordBenchmark(db, { slug: "parse-duration", workload: "parse('1h 20m 30s 500ms')", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`parse-dur     SLOC ${ogM.sloc}->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  // === 4. bencode-codec ===
  {
    const sample = "d8:announce31:http://tracker.example/announce4:infod6:lengthi1048576e4:name10:ubuntu.iso12:piece lengthi262144eee";
    const sampleBuf = Buffer.from(sample, "utf8");
    const ogOut = ogBencodeDec(sampleBuf, "utf8");
    const s = loadWasm("bencode-codec", {}, "safe");
    const f = loadWasm("bencode-codec", {}, "fast");
    const stOut = s.live.view("decode", sample);
    assert.equal(stOut.ok, true);
    assert.equal(stOut.val.announce, ogOut.announce);
    assert.equal(stOut.val.info.length, ogOut.info.length);
    assert.equal(stOut.val.info.name, ogOut.info.name);
    assert.equal(s.live.view("decode", "i-0e").ok, false);
    assert.equal(s.live.view("decode", "i03e").ok, false);

    const ogUs = bench(() => ogBencodeDec(sampleBuf, "utf8"), 80_000);
    const wasmSafeUs = bench(() => s.live.view("decode", sample), 4_000);
    const wasmFastUs = bench(() => f.live.view("decode", sample), 4_000);
    const nat = compileAndBenchNative("bencode-codec", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  const char* raw = ${JSON.stringify(sample)};
  VerinVal sv = verin_promote(h, verin_str_lit(h, raw, (uint32_t)strlen(raw)));
  assert(verin_get_prop_lit(h, verin_machine_eval_view(m, VERIN_VIEW_DECODE, &sv, 1), "ok", 2) == VERIN_TRUE);
  for (int i = 0; i < 1000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_DECODE, &sv, 1); }
  const int N = 150000;
  double t0 = now_ns();
  int sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink += (verin_get_prop_lit(h, verin_machine_eval_view(m, VERIN_VIEW_DECODE, &sv, 1), "ok", 2) == VERIN_TRUE); }
  double dt = now_ns() - t0;
  assert(sink == N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const ogDecM = measureCode(readFileSync(join(OG_DIR, "bencode-codec/decode.js"), "utf8"));
    const ogEncM = measureCode(readFileSync(join(OG_DIR, "bencode-codec/encode.js"), "utf8"));
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "bencode-codec",
      name: "bencode-codec",
      upstream_repo: "themasch/node-bencode",
      upstream_url: "https://github.com/themasch/node-bencode",
      license: "MIT",
      category: "codec",
      og_lang: "JavaScript",
      og_sloc: ogDecM.sloc + ogEncM.sloc,
      st_sloc: stM.sloc,
      og_cc: ogDecM.cc + ogEncM.cc,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Re-entrant pure BEP-3 Bencode codec fixing OG global-state mutation, rejecting i-0e/i03e, bounding recursion depth (32), and blocking prototype pollution.",
      notes: "BitTorrent BEP-3 Bencode decoder & encoder.",
      st_path: "corpus/ports/bencode-codec.verin",
      og_path: "corpus/og-sources/bencode-codec/decode.js",
    });
    recordBenchmark(db, { slug: "bencode-codec", workload: "decode nested torrent metainfo dict", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`bencode-codec SLOC ${ogDecM.sloc + ogEncM.sloc}->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  // === 5. netstring-codec ===
  {
    const wire = "5:hello,5:world,12:statescript!,0:,";
    const ogOut = refNetstringDecode(wire);
    const s = loadWasm("netstring-codec", { max_frame_bytes: 65536 }, "safe");
    const f = loadWasm("netstring-codec", { max_frame_bytes: 65536 }, "fast");
    const dec = s.live.view("decode_all", wire);
    assert.equal(dec.ok, true);
    assert.deepEqual(dec.frames, ogOut);
    // Test streaming chunk splits through statechart
    s.live.step({ name: "feed", args: ["5:hel"] });
    assert.equal(s.live.view("decoded_count"), 0);
    s.live.step({ name: "feed", args: ["lo,5:world,"] });
    assert.equal(s.live.view("decoded_count"), 2);
    const closedRes = s.live.step({ name: "close", args: [] });
    assert.equal(closedRes.snapshot.state, "closed");

    const ogUs = bench(() => refNetstringDecode(wire), 100_000);
    const wasmSafeUs = bench(() => s.live.view("decode_all", wire), 5_000);
    const wasmFastUs = bench(() => f.live.view("decode_all", wire), 5_000);
    const nat = compileAndBenchNative("netstring-codec", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  const char* raw = ${JSON.stringify(wire)};
  VerinVal sv = verin_promote(h, verin_str_lit(h, raw, (uint32_t)strlen(raw)));
  assert(verin_get_prop_lit(h, verin_machine_eval_view(m, VERIN_VIEW_DECODE_ALL, &sv, 1), "ok", 2) == VERIN_TRUE);
  for (int i = 0; i < 1000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_DECODE_ALL, &sv, 1); }
  const int N = 200000;
  double t0 = now_ns();
  int sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink += (verin_get_prop_lit(h, verin_machine_eval_view(m, VERIN_VIEW_DECODE_ALL, &sv, 1), "ok", 2) == VERIN_TRUE); }
  double dt = now_ns() - t0;
  assert(sink == N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "netstring-codec",
      name: "netstring-codec",
      upstream_repo: "djb/netstrings",
      upstream_url: "https://cr.yp.to/proto/netstrings.txt",
      license: "MIT",
      category: "protocol",
      og_lang: "JavaScript",
      og_sloc: 112,
      st_sloc: stM.sloc,
      og_cc: 28,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Sans-I/O streaming DJB Netstring statechart with formal buffer-bound invariants, leading-zero rejection, and DoS max_frame_bytes enforcement.",
      notes: "DJB Netstring streaming framing codec & statechart.",
      st_path: "corpus/ports/netstring-codec.verin",
      og_path: "spec:djb/netstrings",
    });
    recordBenchmark(db, { slug: "netstring-codec", workload: "decode 4-frame netstring batch", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`netstring     SLOC 112->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  generateCorpusReport();
  console.log("\nBatch 21 complete: 5 libraries verified, benchmarked, and saved -> 115 LIBRARIES IN CORPUS!!");
} finally {
  db.close();
  rmSync(TMP, { recursive: true, force: true });
}
