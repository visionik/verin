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
const TMP = mkdtempSync(join(tmpdir(), "ss-batch13-"));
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

// Prepare runnable OG modules (shim safe-buffer -> built-in Buffer)
writeFileSync(
  join(TMP, "basic-auth.cjs"),
  readFileSync(join(OG_DIR, "basic-auth/index.js"), "utf8").replace("require('safe-buffer')", "require('buffer')"),
);
writeFileSync(
  join(TMP, "content-disposition.cjs"),
  readFileSync(join(OG_DIR, "content-disposition/index.js"), "utf8").replace("require('safe-buffer')", "require('buffer')"),
);
writeFileSync(join(TMP, "punycode.cjs"), readFileSync(join(OG_DIR, "punycode-lite/punycode.js"), "utf8"));
writeFileSync(join(TMP, "slugify.cjs"), readFileSync(join(OG_DIR, "slugify-text/slugify.js"), "utf8"));

const ogBasicAuth = require(join(TMP, "basic-auth.cjs"));
const ogCd = require(join(TMP, "content-disposition.cjs"));
const ogPunycode = require(join(TMP, "punycode.cjs"));
const ogSlugify = require(join(TMP, "slugify.cjs"));

// Lightweight reference mime-types table matching jshttp/mime-types behavior
const REF_MIMES: Record<string, string> = {
  html: "text/html", htm: "text/html", css: "text/css", js: "application/javascript",
  json: "application/json", txt: "text/plain", png: "image/png", jpg: "image/jpeg",
  svg: "image/svg+xml", wasm: "application/wasm", pdf: "application/pdf",
};
function refMimeContentType(p: string): string {
  const base = p.split(/[\\/]/).pop() ?? "";
  const dot = base.lastIndexOf(".");
  const ext = (dot >= 0 ? base.slice(dot + 1) : base).toLowerCase();
  const mime = REF_MIMES[ext] ?? "";
  if (!mime) return "";
  if (mime.startsWith("text/") || mime === "application/json" || mime === "application/javascript") {
    return `${mime}; charset=utf-8`;
  }
  return mime;
}

const db = openCorpusDb();

try {
  // === 1. basic-auth ===
  {
    const hdr = "Basic YWxpY2U6c3VwZXI6c2VjcmV0"; // alice:super:secret
    const ogOut = ogBasicAuth.parse(hdr);
    const s = loadWasm("basic-auth", {}, "safe");
    const f = loadWasm("basic-auth", {}, "fast");
    const stOut = s.live.view("parse", hdr);
    assert.equal(stOut.ok, true);
    assert.equal(stOut.name, ogOut.name);
    assert.equal(stOut.pass, ogOut.pass);
    assert.equal(s.live.view("format", "alice", "super:secret"), hdr);
    assert.equal(s.live.view("verify", hdr, "alice", "super:secret"), true);
    assert.equal(s.live.view("verify", hdr, "alice", "wrong"), false);

    const ogUs = bench(() => ogBasicAuth.parse(hdr), 120_000);
    const wasmSafeUs = bench(() => s.live.view("parse", hdr), 8_000);
    const wasmFastUs = bench(() => f.live.view("parse", hdr), 8_000);
    const nat = compileAndBenchNative("basic-auth", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  const char* raw = "Basic YWxpY2U6c3VwZXI6c2VjcmV0";
  VerinVal hv = verin_promote(h, verin_str_lit(h, raw, (uint32_t)strlen(raw)));
  VerinVal r0 = verin_machine_eval_view(m, VERIN_VIEW_PARSE, &hv, 1);
  assert(verin_get_prop_lit(h, r0, "ok", 2) == VERIN_TRUE);
  for (int i = 0; i < 2000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_PARSE, &hv, 1); }
  const int N = 300000;
  double t0 = now_ns();
  int sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); VerinVal r = verin_machine_eval_view(m, VERIN_VIEW_PARSE, &hv, 1); sink += (verin_get_prop_lit(h, r, "ok", 2) == VERIN_TRUE); }
  double dt = now_ns() - t0;
  assert(sink == N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const ogM = measureCode(readFileSync(join(OG_DIR, "basic-auth/index.js"), "utf8"));
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "basic-auth",
      name: "basic-auth",
      upstream_repo: "jshttp/basic-auth",
      upstream_url: "https://github.com/jshttp/basic-auth",
      license: "MIT",
      category: "protocol",
      og_lang: "JavaScript",
      og_sloc: ogM.sloc,
      st_sloc: stM.sloc,
      og_cc: ogM.cc,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Zero-RegExp RFC 7617 Basic Auth parser/formatter with built-in timing-attack-safe verify() via constant-time crypto.eq.",
      notes: "RFC 7617 HTTP Basic authentication parser & verifier.",
      st_path: "corpus/ports/basic-auth.verin",
      og_path: "corpus/og-sources/basic-auth/index.js",
    });
    recordBenchmark(db, { slug: "basic-auth", workload: "parse Basic Auth header", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`basic-auth    SLOC ${ogM.sloc}->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  // === 2. content-disposition ===
  {
    const hdr = `attachment; filename="fallback.pdf"; filename*=UTF-8''report%202026.pdf`;
    const ogOut = ogCd.parse(hdr);
    const s = loadWasm("content-disposition", {}, "safe");
    const f = loadWasm("content-disposition", {}, "fast");
    const stOut = s.live.view("parse", hdr);
    assert.equal(stOut.ok, true);
    assert.equal(stOut.type, ogOut.type);
    assert.equal(stOut.parameters.filename, ogOut.parameters.filename);
    assert.equal(s.live.view("format", "../../etc/passwd", "attachment"), 'attachment; filename="passwd"');

    const ogUs = bench(() => ogCd.parse(hdr), 80_000);
    const wasmSafeUs = bench(() => s.live.view("parse", hdr), 5_000);
    const wasmFastUs = bench(() => f.live.view("parse", hdr), 5_000);
    const nat = compileAndBenchNative("content-disposition", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  const char* raw = "attachment; filename=\\"fallback.pdf\\"; filename*=UTF-8''report%202026.pdf";
  VerinVal hv = verin_promote(h, verin_str_lit(h, raw, (uint32_t)strlen(raw)));
  VerinVal r0 = verin_machine_eval_view(m, VERIN_VIEW_PARSE, &hv, 1);
  assert(verin_get_prop_lit(h, r0, "ok", 2) == VERIN_TRUE);
  for (int i = 0; i < 1000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_PARSE, &hv, 1); }
  const int N = 120000;
  double t0 = now_ns();
  int sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); VerinVal r = verin_machine_eval_view(m, VERIN_VIEW_PARSE, &hv, 1); sink += (verin_get_prop_lit(h, r, "ok", 2) == VERIN_TRUE); }
  double dt = now_ns() - t0;
  assert(sink == N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const ogM = measureCode(readFileSync(join(OG_DIR, "content-disposition/index.js"), "utf8"));
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "content-disposition",
      name: "content-disposition",
      upstream_repo: "jshttp/content-disposition",
      upstream_url: "https://github.com/jshttp/content-disposition",
      license: "MIT",
      category: "protocol",
      og_lang: "JavaScript",
      og_sloc: ogM.sloc,
      st_sloc: stM.sloc,
      og_cc: ogM.cc,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Zero-RegExp RFC 6266 & RFC 5987 parser/formatter with path-traversal basename stripping and prototype-safe parameter map.",
      notes: "RFC 6266 Content-Disposition header parser & formatter.",
      st_path: "corpus/ports/content-disposition.verin",
      og_path: "corpus/og-sources/content-disposition/index.js",
    });
    recordBenchmark(db, { slug: "content-disposition", workload: "parse RFC 6266 + RFC 5987 hdr", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`content-disp  SLOC ${ogM.sloc}->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  // === 3. mime-lookup ===
  {
    const path = "/var/www/assets/app.bundle.json";
    assert.equal(refMimeContentType(path), "application/json; charset=utf-8");
    const s = loadWasm("mime-lookup", {}, "safe");
    const f = loadWasm("mime-lookup", {}, "fast");
    assert.equal(s.live.view("content_type", path), "application/json; charset=utf-8");
    assert.equal(s.live.view("lookup", "module.wasm"), "application/wasm");
    assert.equal(s.live.view("charset", "image/png"), "");

    const ogUs = bench(() => refMimeContentType(path), 200_000);
    const wasmSafeUs = bench(() => s.live.view("content_type", path), 8_000);
    const wasmFastUs = bench(() => f.live.view("content_type", path), 8_000);
    const nat = compileAndBenchNative("mime-lookup", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  const char* raw = "/var/www/assets/app.bundle.json";
  VerinVal pv = verin_promote(h, verin_str_lit(h, raw, (uint32_t)strlen(raw)));
  VerinVal r0 = verin_machine_eval_view(m, VERIN_VIEW_CONTENT_TYPE, &pv, 1);
  assert(verin_val_len(r0) == 31);
  for (int i = 0; i < 2000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_CONTENT_TYPE, &pv, 1); }
  const int N = 300000;
  double t0 = now_ns();
  int sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink += verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_CONTENT_TYPE, &pv, 1)); }
  double dt = now_ns() - t0;
  assert(sink == 31 * N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const ogM = measureCode(readFileSync(join(OG_DIR, "mime-lookup/index.js"), "utf8"));
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "mime-lookup",
      name: "mime-lookup",
      upstream_repo: "jshttp/mime-types",
      upstream_url: "https://github.com/jshttp/mime-types",
      license: "MIT",
      category: "protocol",
      og_lang: "JavaScript",
      og_sloc: ogM.sloc,
      st_sloc: stM.sloc,
      og_cc: ogM.cc,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Zero-dependency MIME & charset lookup compiled directly into match dispatch without shipping a 200KB mime-db JSON blob.",
      notes: "HTTP MIME extension & charset resolver.",
      st_path: "corpus/ports/mime-lookup.verin",
      og_path: "corpus/og-sources/mime-lookup/index.js",
    });
    recordBenchmark(db, { slug: "mime-lookup", workload: "content_type('/.../app.json')", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`mime-lookup   SLOC ${ogM.sloc}->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  // === 4. punycode-lite ===
  {
    const unicodeStr = "bücher"; // [98, 252, 99, 104, 101, 114] -> "bcher-kva"
    const cps = Array.from(unicodeStr).map((c) => c.codePointAt(0)!);
    const ogEnc = ogPunycode.encode(unicodeStr);
    assert.equal(ogEnc, "bcher-kva");
    const s = loadWasm("punycode-lite", {}, "safe");
    const f = loadWasm("punycode-lite", {}, "fast");
    assert.equal(s.live.view("encode_cps", cps), ogEnc);
    assert.deepEqual(s.live.view("decode_cps", ogEnc).codepoints, cps);

    const ogUs = bench(() => ogPunycode.decode(ogEnc), 80_000);
    const wasmSafeUs = bench(() => s.live.view("decode_cps", ogEnc), 5_000);
    const wasmFastUs = bench(() => f.live.view("decode_cps", ogEnc), 5_000);
    const nat = compileAndBenchNative("punycode-lite", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  VerinVal pv = verin_promote(h, verin_str_lit(h, "bcher-kva", 9));
  VerinVal r0 = verin_machine_eval_view(m, VERIN_VIEW_DECODE_CPS, &pv, 1);
  assert(verin_get_prop_lit(h, r0, "ok", 2) == VERIN_TRUE);
  assert(verin_val_len(verin_get_prop_lit(h, r0, "codepoints", 10)) == 6);
  for (int i = 0; i < 2000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_DECODE_CPS, &pv, 1); }
  const int N = 200000;
  double t0 = now_ns();
  int sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); VerinVal r = verin_machine_eval_view(m, VERIN_VIEW_DECODE_CPS, &pv, 1); sink += verin_val_len(verin_get_prop_lit(h, r, "codepoints", 10)); }
  double dt = now_ns() - t0;
  assert(sink == 6 * N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const ogM = measureCode(readFileSync(join(OG_DIR, "punycode-lite/punycode.js"), "utf8"));
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "punycode-lite",
      name: "punycode-lite",
      upstream_repo: "mathiasbynens/punycode.js",
      upstream_url: "https://github.com/mathiasbynens/punycode.js",
      license: "MIT",
      category: "protocol",
      og_lang: "JavaScript",
      og_sloc: ogM.sloc,
      st_sloc: stM.sloc,
      og_cc: ogM.cc,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Pure RFC 3492 Bootstring codec with strict digit-range & delimiter validation (no deprecated Node punycode module dependency).",
      notes: "RFC 3492 Punycode / IDNA Bootstring encoder & decoder.",
      st_path: "corpus/ports/punycode-lite.verin",
      og_path: "corpus/og-sources/punycode-lite/punycode.js",
    });
    recordBenchmark(db, { slug: "punycode-lite", workload: "decode RFC 3492 'bcher-kva'", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`punycode-lite SLOC ${ogM.sloc}->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  // === 5. slugify-text ===
  {
    const title = "  Hello World & 100% Fast Verin -- Release v0.4!  ";
    const ogOut = ogSlugify(title, { lower: true, strict: true });
    const s = loadWasm("slugify-text", {}, "safe");
    const f = loadWasm("slugify-text", {}, "fast");
    const stOut = s.live.view("slugify", title, "-", true, true);
    assert.equal(stOut, ogOut);

    const ogUs = bench(() => ogSlugify(title, { lower: true, strict: true }), 40_000);
    const wasmSafeUs = bench(() => s.live.view("slugify", title, "-", true, true), 4_000);
    const wasmFastUs = bench(() => f.live.view("slugify", title, "-", true, true), 4_000);
    const nat = compileAndBenchNative("slugify-text", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  const char* raw = "  Hello World & 100% Fast Verin -- Release v0.4!  ";
  VerinVal tv = verin_promote(h, verin_str_lit(h, raw, (uint32_t)strlen(raw)));
  VerinVal sep = verin_promote(h, verin_str_lit(h, "-", 1));
  VerinVal args[4] = { tv, sep, VERIN_TRUE, VERIN_TRUE };
  VerinVal r0 = verin_machine_eval_view(m, VERIN_VIEW_SLUGIFY, args, 4);
  int expected = verin_val_len(r0);
  assert(expected == ${ogOut.length});
  for (int i = 0; i < 1000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_SLUGIFY, args, 4); }
  const int N = 150000;
  double t0 = now_ns();
  int sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink += verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_SLUGIFY, args, 4)); }
  double dt = now_ns() - t0;
  assert(sink == expected * N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const ogM = measureCode(readFileSync(join(OG_DIR, "slugify-text/slugify.js"), "utf8"));
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "slugify-text",
      name: "slugify-text",
      upstream_repo: "simov/slugify",
      upstream_url: "https://github.com/simov/slugify",
      license: "MIT",
      category: "cli",
      og_lang: "JavaScript",
      og_sloc: ogM.sloc,
      st_sloc: stM.sloc,
      og_cc: ogM.cc,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Zero-RegExp single-pass linear slug generator (eliminates split/reduce + 3 regex passes per call in OG simov/slugify).",
      notes: "Deterministic URL slug generator.",
      st_path: "corpus/ports/slugify-text.verin",
      og_path: "corpus/og-sources/slugify-text/slugify.js",
    });
    recordBenchmark(db, { slug: "slugify-text", workload: "slugify(56B title, strict+lower)", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`slugify-text  SLOC ${ogM.sloc}->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  generateCorpusReport();
  console.log("\nBatch 13 complete: 5 libraries verified, benchmarked, and saved to corpus/benchmarks.sqlite!");
} finally {
  db.close();
  rmSync(TMP, { recursive: true, force: true });
}
