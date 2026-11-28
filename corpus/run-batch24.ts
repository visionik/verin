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
const TMP = mkdtempSync(join(tmpdir(), "ss-batch24-"));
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

// Inline tiny `parse-ms` shim for pretty-ms OG
const parseMsShim = `function parseMilliseconds(ms) {
  const round = ms > 0 ? Math.floor : Math.ceil;
  return {
    days: round(ms / 86400000),
    hours: round(ms / 3600000) % 24,
    minutes: round(ms / 60000) % 60,
    seconds: round(ms / 1000) % 60,
    milliseconds: round(ms) % 1000,
    microseconds: round(ms * 1000) % 1000,
    nanoseconds: round(ms * 1e6) % 1000,
  };
}`;
const prettyMsSrc = readFileSync(join(OG_DIR, "pretty-ms/index.js"), "utf8").replace(
  "import parseMilliseconds from 'parse-ms';",
  parseMsShim,
);
writeFileSync(join(TMP, "pretty-ms.mjs"), prettyMsSrc);
writeFileSync(join(TMP, "utils.js"), readFileSync(join(OG_DIR, "compare-versions/utils.js"), "utf8"));
writeFileSync(join(TMP, "compareVersions.mjs"), readFileSync(join(OG_DIR, "compare-versions/compareVersions.js"), "utf8"));
writeFileSync(join(TMP, "set-cookie.cjs"), readFileSync(join(OG_DIR, "set-cookie-parser/set-cookie.js"), "utf8"));
writeFileSync(join(TMP, "ini.cjs"), readFileSync(join(OG_DIR, "ini-codec/ini.js"), "utf8"));
writeFileSync(join(TMP, "canonicalize.cjs"), readFileSync(join(OG_DIR, "json-canonicalize/canonicalize.js"), "utf8"));

const { default: ogPrettyMs } = await import(join(TMP, "pretty-ms.mjs"));
const { compareVersions: ogCompareVersions } = await import(join(TMP, "compareVersions.mjs"));
const ogSetCookie = require(join(TMP, "set-cookie.cjs"));
const ogIni = require(join(TMP, "ini.cjs"));
const ogCanonicalize = require(join(TMP, "canonicalize.cjs"));

const db = openCorpusDb();

try {
  // === 1. pretty-ms ===
  {
    const sample = 1152902500; // 13d 8h 15m 2.5s
    const ogOut = ogPrettyMs(sample);
    const s = loadWasm("pretty-ms", {}, "safe");
    const f = loadWasm("pretty-ms", {}, "fast");
    assert.equal(s.live.view("format", sample, false, false, false), ogOut);
    assert.equal(s.live.view("format", sample, true, false, false), ogPrettyMs(sample, { verbose: true }));
    assert.equal(s.live.view("format", sample, false, true, false), ogPrettyMs(sample, { compact: true }));
    assert.equal(s.live.view("format", 450, false, false, false), ogPrettyMs(450));

    const ogUs = bench(() => ogPrettyMs(sample), 80_000);
    const wasmSafeUs = bench(() => s.live.view("format", sample, false, false, false), 5_000);
    const wasmFastUs = bench(() => f.live.view("format", sample, false, false, false), 5_000);
    const nat = compileAndBenchNative("pretty-ms", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  VerinVal args[4] = { verin_box_f64(1152902500.0), VERIN_FALSE, VERIN_FALSE, VERIN_FALSE };
  assert(verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_FORMAT, args, 4)) == ${ogOut.length});
  for (int i = 0; i < 2000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_FORMAT, args, 4); }
  const int N = 200000;
  double t0 = now_ns();
  int sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink += verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_FORMAT, args, 4)); }
  double dt = now_ns() - t0;
  assert(sink == ${ogOut.length} * N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const ogM = measureCode(readFileSync(join(OG_DIR, "pretty-ms/index.js"), "utf8"));
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "pretty-ms",
      name: "pretty-ms",
      upstream_repo: "sindresorhus/pretty-ms",
      upstream_url: "https://github.com/sindresorhus/pretty-ms",
      license: "MIT",
      category: "template",
      og_lang: "JavaScript",
      og_sloc: ogM.sloc,
      st_sloc: stM.sloc,
      og_cc: ogM.cc,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Zero-dependency millisecond formatter eliminating parse-ms dep and BigInt allocations while supporting short/verbose/compact/colon modes.",
      notes: "Human-readable millisecond duration formatter.",
      st_path: "corpus/ports/pretty-ms.verin",
      og_path: "corpus/og-sources/pretty-ms/index.js",
    });
    recordBenchmark(db, { slug: "pretty-ms", workload: "format(1152902500) -> '13d 8h 15m 2.5s'", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`pretty-ms     SLOC ${ogM.sloc}->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  // === 2. compare-versions ===
  {
    const pairs: Array<[string, string]> = [
      ["v1.10.0", "1.2.0"],
      ["1.0.0-alpha.1", "1.0.0-alpha.2"],
      ["1.0.0-rc.1", "1.0.0"],
      ["2.0.x", "2.0.5"],
    ];
    const s = loadWasm("compare-versions", {}, "safe");
    const f = loadWasm("compare-versions", {}, "fast");
    for (const [a, b] of pairs) {
      assert.equal(s.live.view("compare", a, b), ogCompareVersions(a, b), `mismatch on ${a} vs ${b}`);
    }

    const ogUs = bench(() => ogCompareVersions("v1.10.0-beta.2", "1.10.0-beta.10"), 80_000);
    const wasmSafeUs = bench(() => s.live.view("compare", "v1.10.0-beta.2", "1.10.0-beta.10"), 5_000);
    const wasmFastUs = bench(() => f.live.view("compare", "v1.10.0-beta.2", "1.10.0-beta.10"), 5_000);
    const nat = compileAndBenchNative("compare-versions", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  VerinVal args[2] = {
    verin_promote(h, verin_str_lit(h, "v1.10.0-beta.2", 14)),
    verin_promote(h, verin_str_lit(h, "1.10.0-beta.10", 14))
  };
  assert(verin_unbox_i32(verin_machine_eval_view(m, VERIN_VIEW_COMPARE, args, 2)) == -1);
  for (int i = 0; i < 2000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_COMPARE, args, 2); }
  const int N = 200000;
  double t0 = now_ns();
  int sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink += verin_unbox_i32(verin_machine_eval_view(m, VERIN_VIEW_COMPARE, args, 2)); }
  double dt = now_ns() - t0;
  assert(sink == -N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const ogM1 = measureCode(readFileSync(join(OG_DIR, "compare-versions/compareVersions.js"), "utf8"));
    const ogM2 = measureCode(readFileSync(join(OG_DIR, "compare-versions/utils.js"), "utf8"));
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "compare-versions",
      name: "compare-versions",
      upstream_repo: "omichelsen/compare-versions",
      upstream_url: "https://github.com/omichelsen/compare-versions",
      license: "MIT",
      category: "semver",
      og_lang: "JavaScript",
      og_sloc: ogM1.sloc + ogM2.sloc,
      st_sloc: stM.sloc,
      og_cc: ogM1.cc + ogM2.cc,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Zero-RegExp flexible SemVer/dotted version comparator handling wildcards, prereleases, and build metadata without ReDoS.",
      notes: "Flexible SemVer & dotted version comparator.",
      st_path: "corpus/ports/compare-versions.verin",
      og_path: "corpus/og-sources/compare-versions/compareVersions.js",
    });
    recordBenchmark(db, { slug: "compare-versions", workload: "compare('v1.10.0-beta.2', '1.10.0-beta.10')", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`compare-ver   SLOC ${ogM1.sloc + ogM2.sloc}->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  // === 3. set-cookie-parser ===
  {
    const hdr = "sid=abc123; Path=/; HttpOnly; Secure; Max-Age=3600; SameSite=Lax; Expires=Wed, 21 Oct 2026 07:28:00 GMT, theme=dark; Path=/";
    const ogSplit = ogSetCookie.splitCookiesString(hdr);
    const ogParsed = ogSetCookie.parse(ogSplit, { decodeValues: false });
    const s = loadWasm("set-cookie-parser", {}, "safe");
    const f = loadWasm("set-cookie-parser", {}, "fast");
    const stParsed = s.live.view("parse", hdr);
    assert.equal(stParsed.length, 2);
    assert.equal(stParsed[0].name, ogParsed[0].name);
    assert.equal(stParsed[0].maxAge, ogParsed[0].maxAge);
    assert.equal(stParsed[0].httpOnly, true);
    assert.equal(stParsed[0].secure, true);
    assert.equal(stParsed[0].sameSite, "Lax");
    assert.equal(stParsed[1].name, "theme");
    assert.equal(stParsed[1].value, "dark");

    const ogUs = bench(() => ogSetCookie.parse(ogSetCookie.splitCookiesString(hdr), { decodeValues: false }), 50_000);
    const wasmSafeUs = bench(() => s.live.view("parse", hdr), 3_000);
    const wasmFastUs = bench(() => f.live.view("parse", hdr), 3_000);
    const nat = compileAndBenchNative("set-cookie-parser", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  VerinVal hv = verin_promote(h, verin_str_lit(h, ${JSON.stringify(hdr)}, ${hdr.length}));
  assert(verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_PARSE, &hv, 1)) == 2);
  for (int i = 0; i < 1000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_PARSE, &hv, 1); }
  const int N = 120000;
  double t0 = now_ns();
  int sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink += verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_PARSE, &hv, 1)); }
  double dt = now_ns() - t0;
  assert(sink == 2 * N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const ogM = measureCode(readFileSync(join(OG_DIR, "set-cookie-parser/set-cookie.js"), "utf8"));
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "set-cookie-parser",
      name: "set-cookie-parser",
      upstream_repo: "nfriedly/set-cookie-parser",
      upstream_url: "https://github.com/nfriedly/set-cookie-parser",
      license: "MIT",
      category: "http",
      og_lang: "JavaScript",
      og_sloc: ogM.sloc,
      st_sloc: stM.sloc,
      og_cc: ogM.cc,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Zero-RegExp Set-Cookie splitter & parser safely ignoring commas inside Expires dates and blocking prototype-polluting attribute keys.",
      notes: "RFC 6265bis HTTP Set-Cookie header splitter & parser.",
      st_path: "corpus/ports/set-cookie-parser.verin",
      og_path: "corpus/og-sources/set-cookie-parser/set-cookie.js",
    });
    recordBenchmark(db, { slug: "set-cookie-parser", workload: "split + parse 2 combined Set-Cookie headers", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`set-cookie    SLOC ${ogM.sloc}->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  // === 4. ini-codec ===
  {
    const sample = `; app config\nname=statescript\n[db.primary]\nhost=127.0.0.1\nssl=true\ntags[]=fast\ntags[]=safe\n[__proto__]\npolluted=yes\n`;
    const ogOut = ogIni.parse(sample);
    const s = loadWasm("ini-codec", {}, "safe");
    const f = loadWasm("ini-codec", {}, "fast");
    const stOut = s.live.view("parse", sample);
    assert.equal(stOut.name, ogOut.name);
    assert.equal(stOut.db.primary.host, ogOut.db.primary.host);
    assert.equal(stOut.db.primary.ssl, true);
    assert.deepEqual(stOut.db.primary.tags, ["fast", "safe"]);
    assert.equal(stOut.__proto__?.polluted, undefined);

    const ogUs = bench(() => ogIni.parse(sample), 50_000);
    const wasmSafeUs = bench(() => s.live.view("parse", sample), 3_000);
    const wasmFastUs = bench(() => f.live.view("parse", sample), 3_000);
    const nat = compileAndBenchNative("ini-codec", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  VerinVal sv = verin_promote(h, verin_str_lit(h, ${JSON.stringify(sample)}, ${sample.length}));
  assert(verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_PARSE, &sv, 1)) == 2);
  for (int i = 0; i < 1000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_PARSE, &sv, 1); }
  const int N = 120000;
  double t0 = now_ns();
  int sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink += verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_PARSE, &sv, 1)); }
  double dt = now_ns() - t0;
  assert(sink == 2 * N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const ogM = measureCode(readFileSync(join(OG_DIR, "ini-codec/ini.js"), "utf8"));
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "ini-codec",
      name: "ini-codec",
      upstream_repo: "npm/ini",
      upstream_url: "https://github.com/npm/ini",
      license: "ISC",
      category: "format",
      og_lang: "JavaScript",
      og_sloc: ogM.sloc,
      st_sloc: stM.sloc,
      og_cc: ogM.cc,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Zero-RegExp nested [section.sub] INI parser hardening against CVE-2020-7788 prototype pollution across every section & key segment.",
      notes: "Nested section INI configuration parser & serializer.",
      st_path: "corpus/ports/ini-codec.verin",
      og_path: "corpus/og-sources/ini-codec/ini.js",
    });
    recordBenchmark(db, { slug: "ini-codec", workload: "parse nested [db.primary] INI w/ arrays", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`ini-codec     SLOC ${ogM.sloc}->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  // === 5. json-canonicalize ===
  {
    const sample = { z: 1, a: { d: true, b: [3, 2, { y: "hi", x: null }] }, m: "ok" };
    const ogOut = ogCanonicalize(sample);
    const s = loadWasm("json-canonicalize", {}, "safe");
    const f = loadWasm("json-canonicalize", {}, "fast");
    assert.equal(s.live.view("canonicalize", sample), ogOut);

    const ogUs = bench(() => ogCanonicalize(sample), 80_000);
    const wasmSafeUs = bench(() => s.live.view("canonicalize", sample), 4_000);
    const wasmFastUs = bench(() => f.live.view("canonicalize", sample), 4_000);
    const nat = compileAndBenchNative("json-canonicalize", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  const char* sj = ${JSON.stringify(JSON.stringify(sample))};
  VerinVal sv = verin_promote(h, verin_json_decode(h, verin_str_lit(h, sj, (uint32_t)strlen(sj))));
  assert(verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_CANONICALIZE, &sv, 1)) == ${ogOut.length});
  for (int i = 0; i < 1000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_CANONICALIZE, &sv, 1); }
  const int N = 120000;
  double t0 = now_ns();
  int sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink += verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_CANONICALIZE, &sv, 1)); }
  double dt = now_ns() - t0;
  assert(sink == ${ogOut.length} * N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const ogM = measureCode(readFileSync(join(OG_DIR, "json-canonicalize/canonicalize.js"), "utf8"));
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "json-canonicalize",
      name: "json-canonicalize",
      upstream_repo: "erdtman/canonicalize",
      upstream_url: "https://github.com/erdtman/canonicalize",
      license: "Apache-2.0",
      category: "codec",
      og_lang: "JavaScript",
      og_sloc: ogM.sloc,
      st_sloc: stM.sloc,
      og_cc: ogM.cc,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Deterministic RFC 8785 JCS serializer with depth limit (32) preventing recursive stack-overflow DoS.",
      notes: "RFC 8785 JSON Canonicalization Scheme (JCS) serializer.",
      st_path: "corpus/ports/json-canonicalize.verin",
      og_path: "corpus/og-sources/json-canonicalize/canonicalize.js",
    });
    recordBenchmark(db, { slug: "json-canonicalize", workload: "RFC 8785 canonicalize nested object", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`json-canon    SLOC ${ogM.sloc}->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  generateCorpusReport();
  console.log("\nBatch 24 complete: 5 libraries verified, benchmarked, and saved -> 130 LIBRARIES IN CORPUS!!");
} finally {
  db.close();
  rmSync(TMP, { recursive: true, force: true });
}
