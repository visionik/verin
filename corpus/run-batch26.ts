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
const TMP = mkdtempSync(join(tmpdir(), "ss-batch26-"));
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

writeFileSync(join(TMP, "cookie.cjs"), readFileSync(join(OG_DIR, "cookie-rfc6265/index.js"), "utf8"));
writeFileSync(join(TMP, "media-typer.cjs"), readFileSync(join(OG_DIR, "media-typer/index.js"), "utf8"));
writeFileSync(join(TMP, "glob2re.cjs"), readFileSync(join(OG_DIR, "glob-to-regexp/index.js"), "utf8"));
writeFileSync(join(TMP, "txml.cjs"), readFileSync(join(OG_DIR, "txml-parser/txml.js"), "utf8"));
writeFileSync(join(TMP, "nanoid.mjs"), readFileSync(join(OG_DIR, "nanoid-gen/index.js"), "utf8"));

const ogCookie = require(join(TMP, "cookie.cjs"));
const ogMediaTyper = require(join(TMP, "media-typer.cjs"));
const ogGlobToRe = require(join(TMP, "glob2re.cjs"));
const ogTxml = require(join(TMP, "txml.cjs"));
const { nanoid: ogNanoid } = await import(join(TMP, "nanoid.mjs"));

const db = openCorpusDb();

try {
  // === 1. cookie-rfc6265 ===
  {
    const hdr = "sid=abc123; theme=dark%20mode; sid=ignored_dup; lang=en-US";
    const ogOut = ogCookie.parse(hdr);
    const s = loadWasm("cookie-rfc6265", {}, "safe");
    const f = loadWasm("cookie-rfc6265", {}, "fast");
    const stOut = s.live.view("parse", hdr);
    assert.equal(stOut.sid, ogOut.sid);
    assert.equal(stOut.theme, ogOut.theme);
    assert.equal(stOut.lang, ogOut.lang);
    assert.equal(
      s.live.view("serialize", "sid", "abc 123", { httpOnly: true, secure: true, sameSite: "lax", path: "/" }).header,
      ogCookie.serialize("sid", "abc 123", { httpOnly: true, secure: true, sameSite: "lax", path: "/" }),
    );

    const ogUs = bench(() => ogCookie.parse(hdr), 100_000);
    const wasmSafeUs = bench(() => s.live.view("parse", hdr), 5_000);
    const wasmFastUs = bench(() => f.live.view("parse", hdr), 5_000);
    const nat = compileAndBenchNative("cookie-rfc6265", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  VerinVal hv = verin_promote(h, verin_str_lit(h, ${JSON.stringify(hdr)}, ${hdr.length}));
  assert(verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_PARSE, &hv, 1)) == 3);
  for (int i = 0; i < 2000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_PARSE, &hv, 1); }
  const int N = 200000;
  double t0 = now_ns();
  int sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink += verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_PARSE, &hv, 1)); }
  double dt = now_ns() - t0;
  assert(sink == 3 * N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const ogM = measureCode(readFileSync(join(OG_DIR, "cookie-rfc6265/index.js"), "utf8"));
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "cookie-rfc6265",
      name: "cookie-rfc6265",
      upstream_repo: "jshttp/cookie",
      upstream_url: "https://github.com/jshttp/cookie",
      license: "MIT",
      category: "http",
      og_lang: "JavaScript",
      og_sloc: ogM.sloc,
      st_sloc: stM.sloc,
      og_cc: ogM.cc,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Zero-RegExp RFC 6265 Cookie parser & Set-Cookie serializer with prototype-pollution blocking and header-injection CRLF/semicolon validation.",
      notes: "RFC 6265 HTTP Cookie parser & Set-Cookie serializer.",
      st_path: "corpus/ports/cookie-rfc6265.verin",
      og_path: "corpus/og-sources/cookie-rfc6265/index.js",
    });
    recordBenchmark(db, { slug: "cookie-rfc6265", workload: "parse 4-pair Cookie header w/ %20 + dup", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`cookie-6265   SLOC ${ogM.sloc}->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  // === 2. media-typer ===
  {
    const sample = "application/vnd.api+json";
    const ogOut = ogMediaTyper.parse(sample);
    const s = loadWasm("media-typer", {}, "safe");
    const f = loadWasm("media-typer", {}, "fast");
    const stOut = s.live.view("parse", sample);
    assert.equal(stOut.ok, true);
    assert.equal(stOut.type, ogOut.type);
    assert.equal(stOut.subtype, ogOut.subtype);
    assert.equal(stOut.suffix, ogOut.suffix);
    assert.equal(s.live.view("format", "application", "vnd.api", "json").media_type, ogMediaTyper.format(ogOut));
    assert.equal(s.live.view("test_type", "bad/type/extra"), false);

    const ogUs = bench(() => ogMediaTyper.parse(sample), 120_000);
    const wasmSafeUs = bench(() => s.live.view("parse", sample), 6_000);
    const wasmFastUs = bench(() => f.live.view("parse", sample), 6_000);
    const nat = compileAndBenchNative("media-typer", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  VerinVal sv = verin_promote(h, verin_str_lit(h, ${JSON.stringify(sample)}, ${sample.length}));
  assert(verin_get_prop_lit(h, verin_machine_eval_view(m, VERIN_VIEW_PARSE, &sv, 1), "ok", 2) == VERIN_TRUE);
  for (int i = 0; i < 2000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_PARSE, &sv, 1); }
  const int N = 250000;
  double t0 = now_ns();
  int sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink += (verin_get_prop_lit(h, verin_machine_eval_view(m, VERIN_VIEW_PARSE, &sv, 1), "ok", 2) == VERIN_TRUE); }
  double dt = now_ns() - t0;
  assert(sink == N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const ogM = measureCode(readFileSync(join(OG_DIR, "media-typer/index.js"), "utf8"));
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "media-typer",
      name: "media-typer",
      upstream_repo: "jshttp/media-typer",
      upstream_url: "https://github.com/jshttp/media-typer",
      license: "MIT",
      category: "http",
      og_lang: "JavaScript",
      og_sloc: ogM.sloc,
      st_sloc: stM.sloc,
      og_cc: ogM.cc,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Zero-RegExp RFC 6838 strict media-type validator, parser & formatter using O(1) LLVM switch i32 character dispatch.",
      notes: "RFC 6838 MIME media type parser & formatter.",
      st_path: "corpus/ports/media-typer.verin",
      og_path: "corpus/og-sources/media-typer/index.js",
    });
    recordBenchmark(db, { slug: "media-typer", workload: "parse('application/vnd.api+json')", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`media-typer   SLOC ${ogM.sloc}->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  // === 3. glob-to-regexp ===
  {
    const sample = "src/**/test_*.{ts,js,st}";
    const ogOut = ogGlobToRe(sample, { extended: true, globstar: true }).source.replace(/\\\//g, "/");
    const s = loadWasm("glob-to-regexp", {}, "safe");
    const f = loadWasm("glob-to-regexp", {}, "fast");
    const stOut = s.live.view("to_regexp", sample, true, true, false).replace(/\\\//g, "/");
    assert.equal(stOut, ogOut);

    const ogUs = bench(() => ogGlobToRe(sample, { extended: true, globstar: true }), 80_000);
    const wasmSafeUs = bench(() => s.live.view("to_regexp", sample, true, true, false), 5_000);
    const wasmFastUs = bench(() => f.live.view("to_regexp", sample, true, true, false), 5_000);
    const nat = compileAndBenchNative("glob-to-regexp", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  VerinVal args[4] = { verin_promote(h, verin_str_lit(h, ${JSON.stringify(sample)}, ${sample.length})), VERIN_TRUE, VERIN_TRUE, VERIN_FALSE };
  int exp_len = verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_TO_REGEXP, args, 4));
  assert(exp_len > 20);
  for (int i = 0; i < 2000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_TO_REGEXP, args, 4); }
  const int N = 200000;
  double t0 = now_ns();
  int sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink += verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_TO_REGEXP, args, 4)); }
  double dt = now_ns() - t0;
  assert(sink == exp_len * N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const ogM = measureCode(readFileSync(join(OG_DIR, "glob-to-regexp/index.js"), "utf8"));
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "glob-to-regexp",
      name: "glob-to-regexp",
      upstream_repo: "fitzgen/glob-to-regexp",
      upstream_url: "https://github.com/fitzgen/glob-to-regexp",
      license: "BSD-2-Clause",
      category: "glob",
      og_lang: "JavaScript",
      og_sloc: ogM.sloc,
      st_sloc: stM.sloc,
      og_cc: ogM.cc,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Single-pass extended+globstar glob-to-RegExp translator powered by O(1) LLVM switch i32 character dispatch.",
      notes: "Shell glob -> RegExp pattern compiler (extended + globstar).",
      st_path: "corpus/ports/glob-to-regexp.verin",
      og_path: "corpus/og-sources/glob-to-regexp/index.js",
    });
    recordBenchmark(db, { slug: "glob-to-regexp", workload: "compile 'src/**/test_*.{ts,js,st}'", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`glob-to-re    SLOC ${ogM.sloc}->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  // === 4. txml-parser ===
  {
    const xml = '<feed lang="en"><!-- hdr --><entry id="42"><title>Hello</title><link href="/a"/><data><![CDATA[x<y]]></data></entry></feed>';
    const ogOut = ogTxml.parse(xml);
    const s = loadWasm("txml-parser", {}, "safe");
    const f = loadWasm("txml-parser", {}, "fast");
    const stOut = s.live.view("parse", xml);
    assert.equal(stOut.ok, true);
    assert.deepEqual(stOut.children, ogOut);

    const ogUs = bench(() => ogTxml.parse(xml), 60_000);
    const wasmSafeUs = bench(() => s.live.view("parse", xml), 3_000);
    const wasmFastUs = bench(() => f.live.view("parse", xml), 3_000);
    const nat = compileAndBenchNative("txml-parser", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  VerinVal xv = verin_promote(h, verin_str_lit(h, ${JSON.stringify(xml)}, ${xml.length}));
  assert(verin_get_prop_lit(h, verin_machine_eval_view(m, VERIN_VIEW_PARSE, &xv, 1), "ok", 2) == VERIN_TRUE);
  for (int i = 0; i < 1000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_PARSE, &xv, 1); }
  const int N = 120000;
  double t0 = now_ns();
  int sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink += (verin_get_prop_lit(h, verin_machine_eval_view(m, VERIN_VIEW_PARSE, &xv, 1), "ok", 2) == VERIN_TRUE); }
  double dt = now_ns() - t0;
  assert(sink == N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const ogM = measureCode(readFileSync(join(OG_DIR, "txml-parser/txml.js"), "utf8"));
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "txml-parser",
      name: "txml-parser",
      upstream_repo: "TobiasNickel/tXml",
      upstream_url: "https://github.com/TobiasNickel/tXml",
      license: "MIT",
      category: "parser",
      og_lang: "JavaScript",
      og_sloc: ogM.sloc,
      st_sloc: stM.sloc,
      og_cc: ogM.cc,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Pure recursive XML/HTML DOM parser enforcing max_depth=32 DoS bound and blocking prototype-polluting attribute names.",
      notes: "Lightweight XML/HTML DOM parser with comments, CDATA & attributes.",
      st_path: "corpus/ports/txml-parser.verin",
      og_path: "corpus/og-sources/txml-parser/txml.js",
    });
    recordBenchmark(db, { slug: "txml-parser", workload: "parse nested XML feed w/ CDATA + comments + attrs", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`txml-parser   SLOC ${ogM.sloc}->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  // === 5. nanoid-gen ===
  {
    const s = loadWasm("nanoid-gen", {}, "safe");
    const f = loadWasm("nanoid-gen", {}, "fast");
    const id1 = s.live.view("generate", 21);
    const id2 = s.live.view("generate", 21);
    assert.equal(id1.length, 21);
    assert.notEqual(id1, id2);
    const hexId = s.live.view("custom", "0123456789abcdef", 16);
    assert.match(hexId, /^[0-9a-f]{16}$/);

    const ogUs = bench(() => ogNanoid(21), 120_000);
    const wasmSafeUs = bench(() => s.live.view("generate", 21), 6_000);
    const wasmFastUs = bench(() => f.live.view("generate", 21), 6_000);
    const nat = compileAndBenchNative("nanoid-gen", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  VerinVal sz = verin_box_f64(21.0);
  assert(verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_GENERATE, &sz, 1)) == 21);
  for (int i = 0; i < 2000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_GENERATE, &sz, 1); }
  const int N = 200000;
  double t0 = now_ns();
  int sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink += verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_GENERATE, &sz, 1)); }
  double dt = now_ns() - t0;
  assert(sink == 21 * N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const ogM = measureCode(readFileSync(join(OG_DIR, "nanoid-gen/index.js"), "utf8"));
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "nanoid-gen",
      name: "nanoid-gen",
      upstream_repo: "ai/nanoid",
      upstream_url: "https://github.com/ai/nanoid",
      license: "MIT",
      category: "id",
      og_lang: "JavaScript",
      og_sloc: ogM.sloc,
      st_sloc: stM.sloc,
      og_cc: ogM.cc,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Deterministic replayable NanoID & custom-alphabet generator statechart using seeded xorshift64* PRNG with bounded length guard.",
      notes: "URL-safe NanoID & custom-alphabet ID generator.",
      st_path: "corpus/ports/nanoid-gen.verin",
      og_path: "corpus/og-sources/nanoid-gen/index.js",
    });
    recordBenchmark(db, { slug: "nanoid-gen", workload: "generate 21-char URL-safe NanoID", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`nanoid-gen    SLOC ${ogM.sloc}->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  generateCorpusReport();
  console.log("\nBatch 26 complete: 5 libraries verified, benchmarked, and saved -> 140 LIBRARIES IN CORPUS!!");
} finally {
  db.close();
  rmSync(TMP, { recursive: true, force: true });
}
