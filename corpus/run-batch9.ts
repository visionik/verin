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
const TMP = mkdtempSync(join(tmpdir(), "ss-batch9-"));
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
writeFileSync(join(TMP, "forwarded.cjs"), readFileSync(join(OG_DIR, "forwarded-parse/index.js"), "utf8"));
writeFileSync(join(TMP, "range-parser.cjs"), readFileSync(join(OG_DIR, "range-parser/index.js"), "utf8"));
writeFileSync(join(TMP, "etag.cjs"), readFileSync(join(OG_DIR, "etag-gen/index.js"), "utf8"));
writeFileSync(join(TMP, "cache-control.ts"), readFileSync(join(OG_DIR, "cache-control/index.js"), "utf8"));
writeFileSync(join(TMP, "url-template.mjs"), readFileSync(join(OG_DIR, "url-template/url-template.js"), "utf8"));

const ogForwarded = require(join(TMP, "forwarded.cjs"));
const ogRange = require(join(TMP, "range-parser.cjs"));
const ogEtag = require(join(TMP, "etag.cjs"));
const { parse: ogCcParse } = await import(join(TMP, "cache-control.ts"));
const { parseTemplate: ogUrlTpl } = await import(join(TMP, "url-template.mjs"));

const db = openCorpusDb();

try {
  // === 1. forwarded-parse ===
  {
    const req = { socket: { remoteAddress: "127.0.0.1" }, headers: { "x-forwarded-for": "203.0.113.195, 70.41.3.18, 150.172.238.178" } };
    const ogOut = ogForwarded(req);
    const s = loadWasm("forwarded-parse", {}, "safe");
    const f = loadWasm("forwarded-parse", {}, "fast");
    const stOut = s.live.view("parse", "127.0.0.1", req.headers["x-forwarded-for"]);
    assert.deepEqual(stOut, ogOut);
    assert.equal(s.live.view("parse_7239", 'for=192.0.2.60;proto=https;by=203.0.113.43')[0].proto, "https");

    const ogUs = bench(() => ogForwarded(req), 200_000);
    const wasmSafeUs = bench(() => s.live.view("parse", "127.0.0.1", req.headers["x-forwarded-for"]), 8_000);
    const wasmFastUs = bench(() => f.live.view("parse", "127.0.0.1", req.headers["x-forwarded-for"]), 8_000);
    const nat = compileAndBenchNative("forwarded-parse", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  VerinVal sock = verin_promote(h, verin_str_lit(h, "127.0.0.1", 9));
  const char* xff_s = "203.0.113.195, 70.41.3.18, 150.172.238.178";
  VerinVal xff = verin_promote(h, verin_str_lit(h, xff_s, (uint32_t)strlen(xff_s)));
  VerinVal args[2] = { sock, xff };
  VerinVal r0 = verin_machine_eval_view(m, VERIN_VIEW_PARSE, args, 2);
  assert(verin_val_len(r0) == 4);
  for (int i = 0; i < 2000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_PARSE, args, 2); }
  const int N = 300000;
  double t0 = now_ns();
  int sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink += verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_PARSE, args, 2)); }
  double dt = now_ns() - t0;
  assert(sink == 4 * N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const ogM = measureCode(readFileSync(join(OG_DIR, "forwarded-parse/index.js"), "utf8"));
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "forwarded-parse",
      name: "forwarded-parse",
      upstream_repo: "jshttp/forwarded",
      upstream_url: "https://github.com/jshttp/forwarded",
      license: "MIT",
      category: "protocol",
      og_lang: "JavaScript",
      og_sloc: ogM.sloc,
      st_sloc: stM.sloc,
      og_cc: ogM.cc,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Adds full RFC 7239 Forwarded header parsing with prototype-safe key guards alongside X-Forwarded-For chain extraction.",
      notes: "Reverse-proxy client IP chain & RFC 7239 parser.",
      st_path: "corpus/ports/forwarded-parse.verin",
      og_path: "corpus/og-sources/forwarded-parse/index.js",
    });
    recordBenchmark(db, { slug: "forwarded-parse", workload: "parse 3-hop X-Forwarded-For", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`forwarded     SLOC ${ogM.sloc}->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  // === 2. range-parser ===
  {
    const hdr = "bytes=0-499, 500-999, 800-1200, -100";
    const ogOut = ogRange(2000, hdr, { combine: true });
    const s = loadWasm("range-parser", {}, "safe");
    const f = loadWasm("range-parser", {}, "fast");
    const stOut = s.live.view("parse", 2000, hdr, true);
    assert.equal(stOut.code, 0);
    assert.equal(stOut.type, "bytes");
    assert.deepEqual(stOut.ranges, Array.from(ogOut));
    // Bug fix check: rejects trailing garbage
    assert.equal(s.live.view("parse", 2000, "bytes=10abc-20", false).code, -1);

    const ogUs = bench(() => ogRange(2000, hdr, { combine: true }), 100_000);
    const wasmSafeUs = bench(() => s.live.view("parse", 2000, hdr, true), 5_000);
    const wasmFastUs = bench(() => f.live.view("parse", 2000, hdr, true), 5_000);
    const nat = compileAndBenchNative("range-parser", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  const char* raw = "bytes=0-499, 500-999, 800-1200, -100";
  VerinVal hdr = verin_promote(h, verin_str_lit(h, raw, (uint32_t)strlen(raw)));
  VerinVal args[3] = { verin_box_f64(2000.0), hdr, VERIN_TRUE };
  VerinVal r0 = verin_machine_eval_view(m, VERIN_VIEW_PARSE, args, 3);
  assert(verin_val_len(verin_get_prop_lit(h, r0, "ranges", 6)) == 2);
  for (int i = 0; i < 1000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_PARSE, args, 3); }
  const int N = 150000;
  double t0 = now_ns();
  int sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); VerinVal r = verin_machine_eval_view(m, VERIN_VIEW_PARSE, args, 3); sink += verin_val_len(verin_get_prop_lit(h, r, "ranges", 6)); }
  double dt = now_ns() - t0;
  assert(sink == 2 * N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const ogM = measureCode(readFileSync(join(OG_DIR, "range-parser/index.js"), "utf8"));
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "range-parser",
      name: "range-parser",
      upstream_repo: "jshttp/range-parser",
      upstream_url: "https://github.com/jshttp/range-parser",
      license: "MIT",
      category: "protocol",
      og_lang: "JavaScript",
      og_sloc: ogM.sloc,
      st_sloc: stM.sloc,
      og_cc: ogM.cc,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Rejects non-digit trailing garbage in byte positions (OG parseInt('10abc',10) silently accepted 10).",
      notes: "RFC 7233 HTTP Range header parser & interval combiner.",
      st_path: "corpus/ports/range-parser.verin",
      og_path: "corpus/og-sources/range-parser/index.js",
    });
    recordBenchmark(db, { slug: "range-parser", workload: "parse+combine 4 byte ranges", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`range-parser  SLOC ${ogM.sloc}->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  // === 3. etag-gen ===
  {
    const body = '{"status":"ok","items":[1,2,3,4,5],"message":"Hello Verin HTTP ETag!"}';
    const ogOut = ogEtag(body);
    const s = loadWasm("etag-gen", {}, "safe");
    const f = loadWasm("etag-gen", {}, "fast");
    const stOut = s.live.view("generate", body, false);
    assert.ok(ogOut.startsWith('"46-'));
    assert.ok(stOut.startsWith('"46-'));
    assert.equal(s.live.view("matches", "W/" + stOut, stOut, true), true);
    assert.equal(s.live.view("matches", "W/" + stOut, stOut, false), false);

    const ogUs = bench(() => ogEtag(body), 80_000);
    const wasmSafeUs = bench(() => s.live.view("generate", body, false), 5_000);
    const wasmFastUs = bench(() => f.live.view("generate", body, false), 5_000);
    const nat = compileAndBenchNative("etag-gen", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  const char* raw = "{\\"status\\":\\"ok\\",\\"items\\":[1,2,3,4,5],\\"message\\":\\"Hello Verin HTTP ETag!\\"}";
  VerinVal body = verin_promote(h, verin_str_lit(h, raw, (uint32_t)strlen(raw)));
  VerinVal args[2] = { body, VERIN_FALSE };
  VerinVal r0 = verin_machine_eval_view(m, VERIN_VIEW_GENERATE, args, 2);
  assert(verin_val_len(r0) == 32);
  for (int i = 0; i < 2000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_GENERATE, args, 2); }
  const int N = 200000;
  double t0 = now_ns();
  int sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink += verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_GENERATE, args, 2)); }
  double dt = now_ns() - t0;
  assert(sink == 32 * N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const ogM = measureCode(readFileSync(join(OG_DIR, "etag-gen/index.js"), "utf8"));
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "etag-gen",
      name: "etag-gen",
      upstream_repo: "jshttp/etag",
      upstream_url: "https://github.com/jshttp/etag",
      license: "MIT",
      category: "protocol",
      og_lang: "JavaScript",
      og_sloc: ogM.sloc,
      st_sloc: stM.sloc,
      og_cc: ogM.cc,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Upgrades legacy SHA-1 digest to collision-resistant SHA-256 and adds RFC 7232 §2.3.2 strong/weak ETag matching.",
      notes: "RFC 7232 HTTP ETag generator & comparator.",
      st_path: "corpus/ports/etag-gen.verin",
      og_path: "corpus/og-sources/etag-gen/index.js",
    });
    recordBenchmark(db, { slug: "etag-gen", workload: "generate SHA-256 ETag (76B)", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`etag-gen      SLOC ${ogM.sloc}->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  // === 4. cache-control ===
  {
    const hdr = 'public, max-age=3600, s-maxage=600, stale-while-revalidate=60, must-revalidate, immutable';
    const ogOut = ogCcParse(hdr);
    const s = loadWasm("cache-control", {}, "safe");
    const f = loadWasm("cache-control", {}, "fast");
    const stOut = s.live.view("parse", hdr);
    assert.equal(stOut.public, ogOut.public);
    assert.equal(stOut.maxAge, ogOut.maxAge);
    assert.equal(stOut.sharedMaxAge, ogOut.sharedMaxAge);
    assert.equal(stOut.staleWhileRevalidate, ogOut.staleWhileRevalidate);
    assert.equal(stOut.mustRevalidate, ogOut.mustRevalidate);
    assert.equal(stOut.immutable, ogOut.immutable);
    assert.equal(s.live.view("parse", "max-age=60abc").maxAge, null); // OG parseInt bug fixed

    const ogUs = bench(() => ogCcParse(hdr), 80_000);
    const wasmSafeUs = bench(() => s.live.view("parse", hdr), 4_000);
    const wasmFastUs = bench(() => f.live.view("parse", hdr), 4_000);
    const nat = compileAndBenchNative("cache-control", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  const char* raw = "public, max-age=3600, s-maxage=600, stale-while-revalidate=60, must-revalidate, immutable";
  VerinVal hdr = verin_promote(h, verin_str_lit(h, raw, (uint32_t)strlen(raw)));
  VerinVal args[1] = { hdr };
  VerinVal r0 = verin_machine_eval_view(m, VERIN_VIEW_PARSE, args, 1);
  assert(verin_unbox_i32(verin_get_prop_lit(h, r0, "maxAge", 6)) == 3600);
  for (int i = 0; i < 1000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_PARSE, args, 1); }
  const int N = 120000;
  double t0 = now_ns();
  long long sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); VerinVal r = verin_machine_eval_view(m, VERIN_VIEW_PARSE, args, 1); sink += verin_unbox_i32(verin_get_prop_lit(h, r, "maxAge", 6)); }
  double dt = now_ns() - t0;
  assert(sink == 3600LL * N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const ogM = measureCode(readFileSync(join(OG_DIR, "cache-control/index.js"), "utf8"));
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "cache-control",
      name: "cache-control",
      upstream_repo: "tusbar/cache-control",
      upstream_url: "https://github.com/tusbar/cache-control",
      license: "MIT",
      category: "protocol",
      og_lang: "TypeScript",
      og_sloc: ogM.sloc,
      st_sloc: stM.sloc,
      og_cc: ogM.cc,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Zero-RegExp linear scanner (no header ReDoS) + rejects trailing non-digits in duration directives (OG parseInt('60abc') accepted 60).",
      notes: "RFC 9111 HTTP Cache-Control parser & formatter.",
      st_path: "corpus/ports/cache-control.verin",
      og_path: "corpus/og-sources/cache-control/index.js",
    });
    recordBenchmark(db, { slug: "cache-control", workload: "parse 6-directive Cache-Control", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`cache-control SLOC ${ogM.sloc}->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  // === 5. url-template ===
  {
    const tpl = "https://api.example.com{/version,resource}/{id}{?lang,tags*,limit}";
    const ctx = { version: "v2", resource: "users", id: "alice smith", lang: "en", tags: ["admin", "dev"], limit: 25 };
    const ogOut = ogUrlTpl(tpl).expand(ctx);
    const s = loadWasm("url-template", {}, "safe");
    const f = loadWasm("url-template", {}, "fast");
    const stOut = s.live.view("expand", tpl, ctx);
    assert.equal(stOut, ogOut);

    const ogUs = bench(() => ogUrlTpl(tpl).expand(ctx), 40_000);
    const wasmSafeUs = bench(() => s.live.view("expand", tpl, ctx), 3_000);
    const wasmFastUs = bench(() => f.live.view("expand", tpl, ctx), 3_000);
    const nat = compileAndBenchNative("url-template", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  const char* tpl_s = "https://api.example.com{/version,resource}/{id}{?lang,tags*,limit}";
  VerinVal tpl = verin_promote(h, verin_str_lit(h, tpl_s, (uint32_t)strlen(tpl_s)));
  const char* ctx_j = "{\\"version\\":\\"v2\\",\\"resource\\":\\"users\\",\\"id\\":\\"alice smith\\",\\"lang\\":\\"en\\",\\"tags\\":[\\"admin\\",\\"dev\\"],\\"limit\\":25}";
  VerinVal ctx = verin_promote(h, verin_json_decode(h, verin_str_lit(h, ctx_j, (uint32_t)strlen(ctx_j))));
  VerinVal args[2] = { tpl, ctx };
  VerinVal r0 = verin_machine_eval_view(m, VERIN_VIEW_EXPAND, args, 2);
  assert(verin_val_len(r0) > 60);
  int expected_len = verin_val_len(r0);
  for (int i = 0; i < 1000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_EXPAND, args, 2); }
  const int N = 80000;
  double t0 = now_ns();
  int sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink += verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_EXPAND, args, 2)); }
  double dt = now_ns() - t0;
  assert(sink == expected_len * N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const ogM = measureCode(readFileSync(join(OG_DIR, "url-template/url-template.js"), "utf8"));
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "url-template",
      name: "url-template",
      upstream_repo: "bramstein/url-template",
      upstream_url: "https://github.com/bramstein/url-template",
      license: "BSD-3-Clause",
      category: "protocol",
      og_lang: "JavaScript",
      og_sloc: ogM.sloc,
      st_sloc: stM.sloc,
      og_cc: ogM.cc,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Zero-RegExp RFC 6570 URI Template Level 1-4 expander with strict RFC 3986 percent-encoding (eliminates regex replace callbacks).",
      notes: "RFC 6570 URI Template expander.",
      st_path: "corpus/ports/url-template.verin",
      og_path: "corpus/og-sources/url-template/url-template.js",
    });
    recordBenchmark(db, { slug: "url-template", workload: "expand RFC 6570 path+query*", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`url-template  SLOC ${ogM.sloc}->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  generateCorpusReport();
  console.log("\nBatch 9 complete: 5 libraries verified, benchmarked, and saved to corpus/benchmarks.sqlite!");
} finally {
  db.close();
  rmSync(TMP, { recursive: true, force: true });
}
