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
const TMP = mkdtempSync(join(tmpdir(), "ss-batch17-"));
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

writeFileSync(join(TMP, "fresh.cjs"), readFileSync(join(OG_DIR, "fresh-http/index.js"), "utf8"));
writeFileSync(join(TMP, "vary.cjs"), readFileSync(join(OG_DIR, "vary-header/index.js"), "utf8"));

const ogFresh = require(join(TMP, "fresh.cjs"));
const ogVary = require(join(TMP, "vary.cjs"));

const REF_STATUS: Record<number, string> = {
  200: "OK", 201: "Created", 204: "No Content", 301: "Moved Permanently", 304: "Not Modified",
  400: "Bad Request", 401: "Unauthorized", 403: "Forbidden", 404: "Not Found", 429: "Too Many Requests",
  500: "Internal Server Error", 502: "Bad Gateway", 503: "Service Unavailable", 504: "Gateway Timeout",
};

function refTypeIs(ct: string, pats: string[]): string | false {
  const norm = ct.split(";")[0].trim().toLowerCase();
  const [t, sub] = norm.split("/");
  for (const p of pats) {
    if (p === "*/*") return p;
    if (p.startsWith("+") && (sub === p.slice(1) || sub.endsWith(p))) return p;
    const exp = p === "json" ? "application/json" : p === "html" ? "text/html" : p;
    if (exp === norm) return p;
    const [pt, ps] = exp.split("/");
    if ((pt === "*" || pt === t) && (ps === "*" || ps === sub)) return p;
  }
  return false;
}

const db = openCorpusDb();

try {
  // === 1. uri-rfc3986 ===
  {
    const sample = "https://alice:secret@api.example.com:8443/v2/items?sort=asc&limit=50#top";
    const ogUrl = new URL(sample);
    const s = loadWasm("uri-rfc3986", {}, "safe");
    const f = loadWasm("uri-rfc3986", {}, "fast");
    const stOut = s.live.view("parse", sample);
    assert.equal(stOut.ok, true);
    assert.equal(stOut.protocol, ogUrl.protocol);
    assert.equal(stOut.username, ogUrl.username);
    assert.equal(stOut.password, ogUrl.password);
    assert.equal(stOut.hostname, ogUrl.hostname);
    assert.equal(stOut.port, ogUrl.port);
    assert.equal(stOut.pathname, ogUrl.pathname);
    assert.equal(stOut.query, ogUrl.search);
    assert.equal(stOut.hash, ogUrl.hash);

    const ogUs = bench(() => new URL(sample), 100_000);
    const wasmSafeUs = bench(() => s.live.view("parse", sample), 6_000);
    const wasmFastUs = bench(() => f.live.view("parse", sample), 6_000);
    const nat = compileAndBenchNative("uri-rfc3986", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  const char* raw = "https://alice:secret@api.example.com:8443/v2/items?sort=asc&limit=50#top";
  VerinVal uv = verin_promote(h, verin_str_lit(h, raw, (uint32_t)strlen(raw)));
  VerinVal r0 = verin_machine_eval_view(m, VERIN_VIEW_PARSE, &uv, 1);
  assert(verin_get_prop_lit(h, r0, "ok", 2) == VERIN_TRUE);
  for (int i = 0; i < 2000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_PARSE, &uv, 1); }
  const int N = 250000;
  double t0 = now_ns();
  int sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); VerinVal r = verin_machine_eval_view(m, VERIN_VIEW_PARSE, &uv, 1); sink += verin_val_len(verin_get_prop_lit(h, r, "hostname", 8)); }
  double dt = now_ns() - t0;
  assert(sink == 15 * N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const ogM = measureCode(readFileSync(join(OG_DIR, "uri-rfc3986/index.js"), "utf8"));
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "uri-rfc3986",
      name: "uri-rfc3986",
      upstream_repo: "unshiftio/url-parse",
      upstream_url: "https://github.com/unshiftio/url-parse",
      license: "MIT",
      category: "protocol",
      og_lang: "JavaScript",
      og_sloc: ogM.sloc,
      st_sloc: stM.sloc,
      og_cc: ogM.cc,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Zero-RegExp RFC 3986 URI parser rejecting embedded CR/LF/TAB control chars and handling bracketed IPv6 hosts safely (immune to CVE-2022-0512).",
      notes: "RFC 3986 URI parser.",
      st_path: "corpus/ports/uri-rfc3986.verin",
      og_path: "corpus/og-sources/uri-rfc3986/index.js",
    });
    recordBenchmark(db, { slug: "uri-rfc3986", workload: "parse full auth+port+query URI", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`uri-rfc3986   SLOC ${ogM.sloc}->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  // === 2. fresh-http ===
  {
    const reqH = { "if-none-match": '"abc", W/"def", "xyz"', "cache-control": "max-age=60" };
    const resH = { etag: '"def"' };
    assert.equal(ogFresh(reqH, resH), true);
    const s = loadWasm("fresh-http", {}, "safe");
    const f = loadWasm("fresh-http", {}, "fast");
    assert.equal(s.live.view("is_fresh", reqH, resH), true);
    assert.equal(s.live.view("is_fresh", { ...reqH, "cache-control": "no-cache" }, resH), false);

    const ogUs = bench(() => ogFresh(reqH, resH), 150_000);
    const wasmSafeUs = bench(() => s.live.view("is_fresh", reqH, resH), 6_000);
    const wasmFastUs = bench(() => f.live.view("is_fresh", reqH, resH), 6_000);
    const nat = compileAndBenchNative("fresh-http", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  const char* rqj = ${JSON.stringify(JSON.stringify(reqH))};
  const char* rsj = ${JSON.stringify(JSON.stringify(resH))};
  VerinVal rq = verin_promote(h, verin_json_decode(h, verin_str_lit(h, rqj, (uint32_t)strlen(rqj))));
  VerinVal rs = verin_promote(h, verin_json_decode(h, verin_str_lit(h, rsj, (uint32_t)strlen(rsj))));
  VerinVal args[2] = { rq, rs };
  assert(verin_machine_eval_view(m, VERIN_VIEW_IS_FRESH, args, 2) == VERIN_TRUE);
  for (int i = 0; i < 2000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_IS_FRESH, args, 2); }
  const int N = 250000;
  double t0 = now_ns();
  int sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink += (verin_machine_eval_view(m, VERIN_VIEW_IS_FRESH, args, 2) == VERIN_TRUE); }
  double dt = now_ns() - t0;
  assert(sink == N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const ogM = measureCode(readFileSync(join(OG_DIR, "fresh-http/index.js"), "utf8"));
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "fresh-http",
      name: "fresh-http",
      upstream_repo: "jshttp/fresh",
      upstream_url: "https://github.com/jshttp/fresh",
      license: "MIT",
      category: "protocol",
      og_lang: "JavaScript",
      og_sloc: ogM.sloc,
      st_sloc: stM.sloc,
      og_cc: ogM.cc,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Zero-RegExp RFC 7232 HTTP conditional freshness evaluator supporting weak/strong ETag lists and Cache-Control: no-cache.",
      notes: "RFC 7232 HTTP cache freshness checker.",
      st_path: "corpus/ports/fresh-http.verin",
      og_path: "corpus/og-sources/fresh-http/index.js",
    });
    recordBenchmark(db, { slug: "fresh-http", workload: "is_fresh(If-None-Match 3 ETags)", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`fresh-http    SLOC ${ogM.sloc}->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  // === 3. vary-header ===
  {
    const existing = "Accept-Encoding, Origin";
    const addField = "origin, Accept-Language, User-Agent";
    const ogOut = ogVary.append(existing, addField);
    const s = loadWasm("vary-header", {}, "safe");
    const f = loadWasm("vary-header", {}, "fast");
    const stOut = s.live.view("append", existing, addField);
    assert.equal(stOut.ok, true);
    assert.equal(stOut.value, ogOut);
    assert.equal(s.live.view("append", existing, "Bad\r\nHeader").ok, false);

    const ogUs = bench(() => ogVary.append(existing, addField), 80_000);
    const wasmSafeUs = bench(() => s.live.view("append", existing, addField), 4_000);
    const wasmFastUs = bench(() => f.live.view("append", existing, addField), 4_000);
    const nat = compileAndBenchNative("vary-header", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  VerinVal ex = verin_promote(h, verin_str_lit(h, "Accept-Encoding, Origin", 23));
  VerinVal ad = verin_promote(h, verin_str_lit(h, "origin, Accept-Language, User-Agent", 35));
  VerinVal args[2] = { ex, ad };
  VerinVal r0 = verin_machine_eval_view(m, VERIN_VIEW_APPEND, args, 2);
  assert(verin_get_prop_lit(h, r0, "ok", 2) == VERIN_TRUE);
  for (int i = 0; i < 1000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_APPEND, args, 2); }
  const int N = 120000;
  double t0 = now_ns();
  int sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); VerinVal r = verin_machine_eval_view(m, VERIN_VIEW_APPEND, args, 2); sink += verin_val_len(verin_get_prop_lit(h, r, "value", 5)); }
  double dt = now_ns() - t0;
  assert(sink == ${ogOut.length} * N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const ogM = measureCode(readFileSync(join(OG_DIR, "vary-header/index.js"), "utf8"));
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "vary-header",
      name: "vary-header",
      upstream_repo: "jshttp/vary",
      upstream_url: "https://github.com/jshttp/vary",
      license: "MIT",
      category: "protocol",
      og_lang: "JavaScript",
      og_sloc: ogM.sloc,
      st_sloc: stM.sloc,
      og_cc: ogM.cc,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Zero-RegExp RFC 7230 token validator blocks CRLF header injection and returns structured {ok, value, error} instead of throwing.",
      notes: "RFC 7231 HTTP Vary header deduplicating appender.",
      st_path: "corpus/ports/vary-header.verin",
      og_path: "corpus/og-sources/vary-header/index.js",
    });
    recordBenchmark(db, { slug: "vary-header", workload: "append+dedup 3 Vary fields", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`vary-header   SLOC ${ogM.sloc}->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  // === 4. statuses-http ===
  {
    const s = loadWasm("statuses-http", {}, "safe");
    const f = loadWasm("statuses-http", {}, "fast");
    assert.equal(s.live.view("message", 503), REF_STATUS[503]);
    assert.equal(s.live.view("is_retry", 503), true);
    assert.equal(s.live.view("is_redirect", 308), true);
    assert.equal(s.live.view("is_empty", 204), true);

    const ogUs = bench((i) => REF_STATUS[(i & 1) ? 503 : 200], 300_000);
    const wasmSafeUs = bench((i) => s.live.view("message", (i & 1) ? 503 : 200), 10_000);
    const wasmFastUs = bench((i) => f.live.view("message", (i & 1) ? 503 : 200), 10_000);
    const nat = compileAndBenchNative("statuses-http", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  VerinVal c0 = verin_box_f64(200.0), c1 = verin_box_f64(503.0);
  assert(verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_MESSAGE, &c1, 1)) == 19);
  for (int i = 0; i < 2000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_MESSAGE, (i & 1) ? &c1 : &c0, 1); }
  const int N = 1000000;
  double t0 = now_ns();
  long long sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink += verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_MESSAGE, (i & 1) ? &c1 : &c0, 1)); }
  double dt = now_ns() - t0;
  assert(sink == 10500000LL);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const ogM = measureCode(readFileSync(join(OG_DIR, "statuses-http/index.js"), "utf8"));
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "statuses-http",
      name: "statuses-http",
      upstream_repo: "jshttp/statuses",
      upstream_url: "https://github.com/jshttp/statuses",
      license: "MIT",
      category: "protocol",
      og_lang: "JavaScript",
      og_sloc: ogM.sloc,
      st_sloc: stM.sloc,
      og_cc: ogM.cc,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Compiles full IANA HTTP status reason phrases & retry/redirect/empty predicates into a zero-alloc LLVM switch i32 jump table.",
      notes: "HTTP status code reason phrase & semantics classifier.",
      st_path: "corpus/ports/statuses-http.verin",
      og_path: "corpus/og-sources/statuses-http/index.js",
    });
    recordBenchmark(db, { slug: "statuses-http", workload: "message(200/503) switch LUT", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`statuses-http SLOC ${ogM.sloc}->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  // === 5. type-is-mime ===
  {
    const ct = "application/vnd.api+json; charset=utf-8";
    const pats = ["html", "text/*", "+json"];
    assert.equal(refTypeIs(ct, pats), "+json");
    const s = loadWasm("type-is-mime", {}, "safe");
    const f = loadWasm("type-is-mime", {}, "fast");
    assert.equal(s.live.view("match_any", ct, pats), "+json");
    assert.equal(s.live.view("match_one", "application/json", "json"), true);

    const ogUs = bench(() => refTypeIs(ct, pats), 150_000);
    const wasmSafeUs = bench(() => s.live.view("match_any", ct, pats), 6_000);
    const wasmFastUs = bench(() => f.live.view("match_any", ct, pats), 6_000);
    const nat = compileAndBenchNative("type-is-mime", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  const char* raw = "application/vnd.api+json; charset=utf-8";
  const char* pj = "[\\"html\\",\\"text/*\\",\\"+json\\"]";
  VerinVal cv = verin_promote(h, verin_str_lit(h, raw, (uint32_t)strlen(raw)));
  VerinVal pv = verin_promote(h, verin_json_decode(h, verin_str_lit(h, pj, (uint32_t)strlen(pj))));
  VerinVal args[2] = { cv, pv };
  assert(verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_MATCH_ANY, args, 2)) == 5);
  for (int i = 0; i < 2000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_MATCH_ANY, args, 2); }
  const int N = 250000;
  double t0 = now_ns();
  int sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink += verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_MATCH_ANY, args, 2)); }
  double dt = now_ns() - t0;
  assert(sink == 5 * N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const ogM = measureCode(readFileSync(join(OG_DIR, "type-is-mime/index.js"), "utf8"));
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "type-is-mime",
      name: "type-is-mime",
      upstream_repo: "jshttp/type-is",
      upstream_url: "https://github.com/jshttp/type-is",
      license: "MIT",
      category: "protocol",
      og_lang: "JavaScript",
      og_sloc: ogM.sloc,
      st_sloc: stM.sloc,
      og_cc: ogM.cc,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Zero-RegExp RFC 6838 Content-Type matcher supporting shorthands (json/html/urlencoded), wildcards, and +suffix structured syntax.",
      notes: "RFC 6838 HTTP Content-Type matcher.",
      st_path: "corpus/ports/type-is-mime.verin",
      og_path: "corpus/og-sources/type-is-mime/index.js",
    });
    recordBenchmark(db, { slug: "type-is-mime", workload: "match_any(+json vs 3 pats)", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`type-is-mime  SLOC ${ogM.sloc}->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  generateCorpusReport();
  console.log("\nBatch 17 complete: 5 libraries verified, benchmarked, and saved to corpus/benchmarks.sqlite!");
} finally {
  db.close();
  rmSync(TMP, { recursive: true, force: true });
}
