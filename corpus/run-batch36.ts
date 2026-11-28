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

const require = createRequire(import.meta.url);
const ST_DIR = join(import.meta.dirname, "ports");
const OG_DIR = join(import.meta.dirname, "og-sources");
const TMP = mkdtempSync(join(tmpdir(), "ss-batch36-"));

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

writeFileSync(join(TMP, "forwarded.cjs"), readFileSync(join(OG_DIR, "http-forwarded/index.js"), "utf8"));
writeFileSync(join(TMP, "vary.cjs"), readFileSync(join(OG_DIR, "http-vary/index.js"), "utf8"));
writeFileSync(join(TMP, "encodeurl.cjs"), readFileSync(join(OG_DIR, "encode-url/index.js"), "utf8"));
writeFileSync(join(TMP, "parseurl.cjs"), readFileSync(join(OG_DIR, "parse-url-fast/index.js"), "utf8"));

const ogForwarded = require(join(TMP, "forwarded.cjs"));
const ogVary = require(join(TMP, "vary.cjs"));
const ogEncodeUrl = require(join(TMP, "encodeurl.cjs"));
const ogParseUrl = require(join(TMP, "parseurl.cjs"));

// Self-contained type-is reference matching jshttp/type-is@1.6.18 without mime-db
function refTypeIs(ct: string, types: string[]): string | false {
  const base = ct.split(";")[0].trim().toLowerCase();
  if (!base || base.split("/").length !== 2) return false;
  const [at, ast] = base.split("/");
  const map: Record<string, string> = {
    urlencoded: "application/x-www-form-urlencoded",
    multipart: "multipart/*",
    json: "application/json",
    html: "text/html",
    txt: "text/plain",
    xml: "application/xml",
  };
  for (const cand of types) {
    let norm = cand.startsWith("+") ? "*/*" + cand : cand.includes("/") ? cand.toLowerCase() : (map[cand.toLowerCase()] || "");
    if (!norm) continue;
    const [et, est] = norm.split("/");
    if (et !== "*" && et !== at) continue;
    if (est.startsWith("*+")) {
      if (ast.endsWith(est.slice(1))) return base;
      continue;
    }
    if (est !== "*" && est !== ast) continue;
    return cand.startsWith("+") || cand.includes("*") ? base : cand;
  }
  return false;
}

const db = openCorpusDb();

try {
  // === 1. http-forwarded ===
  {
    const req = { socket: { remoteAddress: "127.0.0.1" }, headers: { "x-forwarded-for": "203.0.113.195, 70.41.3.18, 150.172.238.178" } };
    const ogOut = ogForwarded(req);
    const s = loadWasm("http-forwarded", {}, "safe");
    const f = loadWasm("http-forwarded", {}, "fast");
    assert.deepEqual(s.live.view("parse", "127.0.0.1", req.headers["x-forwarded-for"]), ogOut);
    assert.deepEqual(s.live.view("parse", "10.0.0.1", ""), ogForwarded({ socket: { remoteAddress: "10.0.0.1" }, headers: {} }));

    const ogUs = bench(() => ogForwarded(req), 150_000);
    const wasmSafeUs = bench(() => s.live.view("parse", "127.0.0.1", req.headers["x-forwarded-for"]), 5_000);
    const wasmFastUs = bench(() => f.live.view("parse", "127.0.0.1", req.headers["x-forwarded-for"]), 5_000);
    const xff = req.headers["x-forwarded-for"];
    const nat = compileAndBenchNative("http-forwarded", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  VerinVal args[2] = {
    verin_promote(h, verin_str_lit(h, "127.0.0.1", 9)),
    verin_promote(h, verin_str_lit(h, ${JSON.stringify(xff)}, ${xff.length}))
  };
  VerinVal r0 = verin_machine_eval_view(m, VERIN_VIEW_PARSE, args, 2);
  assert(verin_val_len(r0) == 4);
  for (int i = 0; i < 2000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_PARSE, args, 2); }
  const int N = 200000;
  double t0 = now_ns();
  int sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink += verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_PARSE, args, 2)); }
  double dt = now_ns() - t0;
  assert(sink == N * 4);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);
    const ogM = measureCode(readFileSync(join(OG_DIR, "http-forwarded/index.js"), "utf8"));
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "http-forwarded",
      name: "forwarded",
      upstream_repo: "jshttp/forwarded",
      upstream_url: "https://github.com/jshttp/forwarded",
      license: "MIT",
      category: "protocol",
      og_lang: "JavaScript",
      og_sloc: ogM.sloc, st_sloc: stM.sloc, og_cc: ogM.cc, st_cc: stM.cc,
      wasm_bytes: s.wasm.length, native_bytes: nat.nativeBytes,
      bugs_fixed: "Single reverse-pass X-Forwarded-For parser matching jshttp/forwarded@0.2.0.",
      notes: "Express proxy address extractor ([socketAddr, ...reversed XFF]).",
      st_path: "corpus/ports/http-forwarded.verin",
      og_path: "corpus/og-sources/http-forwarded/index.js",
    });
    recordBenchmark(db, { slug: "http-forwarded", workload: "parse 3-hop X-Forwarded-For proxy chain", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`forwarded     SLOC ${ogM.sloc}->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  // === 2. http-vary ===
  {
    const header = "Accept, Accept-Encoding, Origin";
    const field = "accept-encoding, User-Agent, Accept-Language";
    const ogOut = ogVary.append(header, field);
    const s = loadWasm("http-vary", {}, "safe");
    const f = loadWasm("http-vary", {}, "fast");
    assert.equal(s.live.view("append", header, field), ogOut);
    assert.equal(s.live.view("append", header, "*"), "*");
    assert.equal(s.live.view("append", "*", "Accept"), "*");
    assert.equal(s.live.view("append", header, "bad header!"), null);

    const ogUs = bench(() => ogVary.append(header, field), 100_000);
    const wasmSafeUs = bench(() => s.live.view("append", header, field), 5_000);
    const wasmFastUs = bench(() => f.live.view("append", header, field), 5_000);
    const nat = compileAndBenchNative("http-vary", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  VerinVal args[2] = {
    verin_promote(h, verin_str_lit(h, ${JSON.stringify(header)}, ${header.length})),
    verin_promote(h, verin_str_lit(h, ${JSON.stringify(field)}, ${field.length}))
  };
  VerinVal r0 = verin_machine_eval_view(m, VERIN_VIEW_APPEND, args, 2);
  assert(verin_val_eq_i32(r0, verin_str_lit(h, ${JSON.stringify(ogOut)}, ${ogOut.length})) == 1);
  for (int i = 0; i < 2000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_APPEND, args, 2); }
  const int N = 150000;
  double t0 = now_ns();
  int sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink += verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_APPEND, args, 2)); }
  double dt = now_ns() - t0;
  assert(sink == N * ${ogOut.length});
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);
    const ogM = measureCode(readFileSync(join(OG_DIR, "http-vary/index.js"), "utf8"));
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "http-vary",
      name: "vary",
      upstream_repo: "jshttp/vary",
      upstream_url: "https://github.com/jshttp/vary",
      license: "MIT",
      category: "protocol",
      og_lang: "JavaScript",
      og_sloc: ogM.sloc, st_sloc: stM.sloc, og_cc: ogM.cc, st_cc: stM.cc,
      wasm_bytes: s.wasm.length, native_bytes: nat.nativeBytes,
      bugs_fixed: "Zero-regex RFC 7230 token validator + O(1) hash-set deduplication replacing O(N^2) indexOf scans.",
      notes: "Express HTTP Vary header merger with case-preserving deduplication & wildcard absorption.",
      st_path: "corpus/ports/http-vary.verin",
      og_path: "corpus/og-sources/http-vary/index.js",
    });
    recordBenchmark(db, { slug: "http-vary", workload: "merge + deduplicate 6 HTTP Vary header tokens", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`http-vary     SLOC ${ogM.sloc}->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  // === 3. encode-url ===
  {
    const sample = "https://example.com/hello world/path%20ok/%zz/query?a=1&b=[2]";
    const ogOut = ogEncodeUrl(sample);
    const s = loadWasm("encode-url", {}, "safe");
    const f = loadWasm("encode-url", {}, "fast");
    assert.equal(s.live.view("encode", sample), ogOut);
    assert.equal(s.live.view("encode", "/already/clean/path?x=1"), "/already/clean/path?x=1");

    const ogUs = bench(() => ogEncodeUrl(sample), 100_000);
    const wasmSafeUs = bench(() => s.live.view("encode", sample), 5_000);
    const wasmFastUs = bench(() => f.live.view("encode", sample), 5_000);
    const nat = compileAndBenchNative("encode-url", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  VerinVal inp = verin_promote(h, verin_str_lit(h, ${JSON.stringify(sample)}, ${sample.length}));
  VerinVal r0 = verin_machine_eval_view(m, VERIN_VIEW_ENCODE, &inp, 1);
  assert(verin_val_eq_i32(r0, verin_str_lit(h, ${JSON.stringify(ogOut)}, ${ogOut.length})) == 1);
  for (int i = 0; i < 2000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_ENCODE, &inp, 1); }
  const int N = 200000;
  double t0 = now_ns();
  int sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink += verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_ENCODE, &inp, 1)); }
  double dt = now_ns() - t0;
  assert(sink == N * ${ogOut.length});
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);
    const ogM = measureCode(readFileSync(join(OG_DIR, "encode-url/index.js"), "utf8"));
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "encode-url",
      name: "encodeurl",
      upstream_repo: "pillarjs/encodeurl",
      upstream_url: "https://github.com/pillarjs/encodeurl",
      license: "MIT",
      category: "codec",
      og_lang: "JavaScript",
      og_sloc: ogM.sloc, st_sloc: stM.sloc, og_cc: ogM.cc, st_cc: stM.cc,
      wasm_bytes: s.wasm.length, native_bytes: nat.nativeBytes,
      bugs_fixed: "Zero-regex single-pass URL percent-encoder with zero-copy fast path for clean URLs; parity with pillarjs/encodeurl@2.0.0.",
      notes: "Express safe URL percent-encoder preserving valid %XX sequences while escaping raw % and non-URL chars.",
      st_path: "corpus/ports/encode-url.verin",
      og_path: "corpus/og-sources/encode-url/index.js",
    });
    recordBenchmark(db, { slug: "encode-url", workload: "encode URL with spaces, %20, malformed %zz, brackets", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`encode-url    SLOC ${ogM.sloc}->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  // === 4. parse-url-fast ===
  {
    const sample = "/api/v2/projects/statescript/runs?limit=50&offset=100&sort=desc";
    const ogOut = ogParseUrl({ url: sample });
    const s = loadWasm("parse-url-fast", {}, "safe");
    const f = loadWasm("parse-url-fast", {}, "fast");
    const stOut = s.live.view("parse", sample);
    assert.equal(stOut.pathname, ogOut.pathname);
    assert.equal(stOut.search, ogOut.search);
    assert.equal(stOut.query, ogOut.query);
    assert.equal(stOut.path, ogOut.path);

    const ogUs = bench(() => ogParseUrl({ url: sample }), 150_000);
    const wasmSafeUs = bench(() => s.live.view("parse", sample), 5_000);
    const wasmFastUs = bench(() => f.live.view("parse", sample), 5_000);
    const nat = compileAndBenchNative("parse-url-fast", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  VerinVal inp = verin_promote(h, verin_str_lit(h, ${JSON.stringify(sample)}, ${sample.length}));
  VerinVal r0 = verin_machine_eval_view(m, VERIN_VIEW_PARSE, &inp, 1);
  assert(verin_val_eq_i32(verin_get_prop_lit(h, r0, "pathname", 8), verin_str_lit(h, ${JSON.stringify(ogOut.pathname)}, ${ogOut.pathname.length})) == 1);
  for (int i = 0; i < 2000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_PARSE, &inp, 1); }
  const int N = 250000;
  double t0 = now_ns();
  int sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink += verin_val_len(verin_get_prop_lit(h, verin_machine_eval_view(m, VERIN_VIEW_PARSE, &inp, 1), "query", 5)); }
  double dt = now_ns() - t0;
  assert(sink == N * ${ogOut.query.length});
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);
    const ogM = measureCode(readFileSync(join(OG_DIR, "parse-url-fast/index.js"), "utf8"));
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "parse-url-fast",
      name: "parseurl",
      upstream_repo: "pillarjs/parseurl",
      upstream_url: "https://github.com/pillarjs/parseurl",
      license: "MIT",
      category: "parser",
      og_lang: "JavaScript",
      og_sloc: ogM.sloc, st_sloc: stM.sloc, og_cc: ogM.cc, st_cc: stM.cc,
      wasm_bytes: s.wasm.length, native_bytes: nat.nativeBytes,
      bugs_fixed: "Zero-dependency single-pass URL pathname/search/query splitter (eliminates deprecated node:url.parse fallback).",
      notes: "Express fast-path request URL parser matching pillarjs/parseurl@1.3.3.",
      st_path: "corpus/ports/parse-url-fast.verin",
      og_path: "corpus/og-sources/parse-url-fast/index.js",
    });
    recordBenchmark(db, { slug: "parse-url-fast", workload: "fast-parse /api/v2/.../runs?limit=50&offset=100&sort=desc", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`parseurl      SLOC ${ogM.sloc}->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  // === 5. mime-type-is ===
  {
    const ct = "application/vnd.api+json; charset=utf-8";
    const candidates = ["html", "urlencoded", "text/*", "+json"];
    const ogOut = refTypeIs(ct, candidates);
    const s = loadWasm("mime-type-is", {}, "safe");
    const f = loadWasm("mime-type-is", {}, "fast");
    assert.equal(s.live.view("is_type", ct, candidates), ogOut);
    assert.equal(ogOut, "application/vnd.api+json");
    assert.equal(s.live.view("is_type", "text/html; charset=utf-8", ["json", "html"]), "html");
    assert.equal(s.live.view("is_type", "image/png", ["json", "text/*"]), false);

    const ogUs = bench(() => refTypeIs(ct, candidates), 100_000);
    const wasmSafeUs = bench(() => s.live.view("is_type", ct, candidates), 5_000);
    const wasmFastUs = bench(() => f.live.view("is_type", ct, candidates), 5_000);
    const candsJson = JSON.stringify(candidates);
    const nat = compileAndBenchNative("mime-type-is", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  VerinVal args[2] = {
    verin_promote(h, verin_str_lit(h, ${JSON.stringify(ct)}, ${ct.length})),
    verin_promote(h, verin_json_decode(h, verin_str_lit(h, ${JSON.stringify(candsJson)}, ${candsJson.length})))
  };
  VerinVal r0 = verin_machine_eval_view(m, VERIN_VIEW_IS_TYPE, args, 2);
  assert(verin_val_eq_i32(r0, verin_str_lit(h, "application/vnd.api+json", 24)) == 1);
  for (int i = 0; i < 2000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_IS_TYPE, args, 2); }
  const int N = 200000;
  double t0 = now_ns();
  int sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink += verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_IS_TYPE, args, 2)); }
  double dt = now_ns() - t0;
  assert(sink == N * 24);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);
    const ogM = measureCode(readFileSync(join(OG_DIR, "mime-type-is/index.js"), "utf8"));
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "mime-type-is",
      name: "type-is",
      upstream_repo: "jshttp/type-is",
      upstream_url: "https://github.com/jshttp/type-is",
      license: "MIT",
      category: "protocol",
      og_lang: "JavaScript",
      og_sloc: ogM.sloc, st_sloc: stM.sloc, og_cc: ogM.cc, st_cc: stM.cc,
      wasm_bytes: s.wasm.length, native_bytes: nat.nativeBytes,
      bugs_fixed: "Zero-dependency MIME wildcard & +suffix matcher (eliminates media-typer + mime-types + mime-db).",
      notes: "Express Content-Type matcher supporting shorthands, wildcards (text/*), and structured suffixes (+json).",
      st_path: "corpus/ports/mime-type-is.verin",
      og_path: "corpus/og-sources/mime-type-is/index.js",
    });
    recordBenchmark(db, { slug: "mime-type-is", workload: "match application/vnd.api+json against 4 candidates (+json)", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`mime-type-is  SLOC ${ogM.sloc}->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  generateCorpusReport();
  const count = (db.prepare("SELECT COUNT(*) AS n FROM libraries").get() as { n: number }).n;
  console.log(`\nBatch 36 complete: 5 libraries verified, benchmarked, and saved -> ${count} LIBRARIES IN CORPUS!!`);
} finally {
  db.close();
  rmSync(TMP, { recursive: true, force: true });
}
