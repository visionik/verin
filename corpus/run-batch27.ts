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
const TMP = mkdtempSync(join(tmpdir(), "ss-batch27-"));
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

writeFileSync(join(TMP, "csp.cjs"), readFileSync(join(OG_DIR, "csp-parser/index.js"), "utf8"));
writeFileSync(join(TMP, "flat.mjs"), readFileSync(join(OG_DIR, "flat-json/index.js"), "utf8"));
writeFileSync(join(TMP, "url-join.mjs"), readFileSync(join(OG_DIR, "url-join/url-join.js"), "utf8"));
writeFileSync(join(TMP, "reserved.txt"), "select\nfrom\nwhere\ntable\nuser\norder\ngroup\nlimit\n");
writeFileSync(join(TMP, "pg-escape.cjs"), readFileSync(join(OG_DIR, "pg-escape/index.js"), "utf8"));
writeFileSync(join(TMP, "deep-eq.cjs"), readFileSync(join(OG_DIR, "fast-deep-equal/index.js"), "utf8"));

const ogCsp = require(join(TMP, "csp.cjs"));
const { flatten: ogFlatten } = await import(join(TMP, "flat.mjs"));
const { default: ogUrlJoin } = await import(join(TMP, "url-join.mjs"));
const ogPgEscape = require(join(TMP, "pg-escape.cjs"));
const ogDeepEq = require(join(TMP, "deep-eq.cjs"));

const db = openCorpusDb();

try {
  // === 1. csp-parser ===
  {
    const policy = "default-src 'self'; script-src https://cdn.example 'unsafe-inline'; img-src * data:; upgrade-insecure-requests";
    const ogOut = ogCsp(policy);
    const s = loadWasm("csp-parser", {}, "safe");
    const f = loadWasm("csp-parser", {}, "fast");
    assert.deepEqual(s.live.view("parse", policy), ogOut);

    const ogUs = bench(() => ogCsp(policy), 80_000);
    const wasmSafeUs = bench(() => s.live.view("parse", policy), 4_000);
    const wasmFastUs = bench(() => f.live.view("parse", policy), 4_000);
    const nat = compileAndBenchNative("csp-parser", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  VerinVal pv = verin_promote(h, verin_str_lit(h, ${JSON.stringify(policy)}, ${policy.length}));
  assert(verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_PARSE, &pv, 1)) == 4);
  for (int i = 0; i < 2000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_PARSE, &pv, 1); }
  const int N = 150000;
  double t0 = now_ns();
  int sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink += verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_PARSE, &pv, 1)); }
  double dt = now_ns() - t0;
  assert(sink == 4 * N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const ogM = measureCode(readFileSync(join(OG_DIR, "csp-parser/index.js"), "utf8"));
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "csp-parser",
      name: "csp-parser",
      upstream_repo: "helmetjs/content-security-policy-parser",
      upstream_url: "https://github.com/helmetjs/content-security-policy-parser",
      license: "MIT",
      category: "security",
      og_lang: "JavaScript",
      og_sloc: ogM.sloc,
      st_sloc: stM.sloc,
      og_cc: ogM.cc,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Zero-RegExp W3C CSP3 directive parser & canonical serializer enforcing first-occurrence-wins and blocking prototype-polluting directive names.",
      notes: "W3C Content-Security-Policy (CSP) header parser & serializer.",
      st_path: "corpus/ports/csp-parser.verin",
      og_path: "corpus/og-sources/csp-parser/index.js",
    });
    recordBenchmark(db, { slug: "csp-parser", workload: "parse 4-directive W3C CSP header", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`csp-parser    SLOC ${ogM.sloc}->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  // === 2. flat-json ===
  {
    const obj = { app: { name: "ss", ports: [80, 443], tls: { enabled: true } } };
    const ogOut = ogFlatten(obj);
    const s = loadWasm("flat-json", {}, "safe");
    const f = loadWasm("flat-json", {}, "fast");
    assert.deepEqual(s.live.view("flatten", obj, "."), ogOut);
    assert.equal(s.live.view("unflatten", { "a.b": 1, "__proto__.x": 2 }, ".").a.b, 1);

    const ogUs = bench(() => ogFlatten(obj), 60_000);
    const wasmSafeUs = bench(() => s.live.view("flatten", obj, "."), 3_000);
    const wasmFastUs = bench(() => f.live.view("flatten", obj, "."), 3_000);
    const nat = compileAndBenchNative("flat-json", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  const char* oj = ${JSON.stringify(JSON.stringify(obj))};
  VerinVal args[2] = {
    verin_promote(h, verin_json_decode(h, verin_str_lit(h, oj, (uint32_t)strlen(oj)))),
    verin_promote(h, verin_str_lit(h, ".", 1))
  };
  assert(verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_FLATTEN, args, 2)) == 4);
  for (int i = 0; i < 1000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_FLATTEN, args, 2); }
  const int N = 120000;
  double t0 = now_ns();
  int sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink += verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_FLATTEN, args, 2)); }
  double dt = now_ns() - t0;
  assert(sink == 4 * N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const ogM = measureCode(readFileSync(join(OG_DIR, "flat-json/index.js"), "utf8"));
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "flat-json",
      name: "flat-json",
      upstream_repo: "hughsk/flat",
      upstream_url: "https://github.com/hughsk/flat",
      license: "BSD-3-Clause",
      category: "format",
      og_lang: "JavaScript",
      og_sloc: ogM.sloc,
      st_sloc: stM.sloc,
      og_cc: ogM.cc,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Pure recursive JSON flatten/unflatten enforcing max_depth=32 DoS bound and blocking __proto__/constructor/prototype at every path segment.",
      notes: "Nested JSON object flattener & unflattener.",
      st_path: "corpus/ports/flat-json.verin",
      og_path: "corpus/og-sources/flat-json/index.js",
    });
    recordBenchmark(db, { slug: "flat-json", workload: "flatten nested 4-leaf object+array", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`flat-json     SLOC ${ogM.sloc}->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  // === 3. url-join ===
  {
    const segs = ["https://api.example.com/", "/v1/", "/users/", "?active=true", "?limit=20", "#top"];
    const ogOut = ogUrlJoin(segs);
    const s = loadWasm("url-join", {}, "safe");
    const f = loadWasm("url-join", {}, "fast");
    assert.equal(s.live.view("join", segs), ogOut);
    assert.equal(s.live.view("join", ["file:///", "var/", "/log/app.log"]), ogUrlJoin(["file:///", "var/", "/log/app.log"]));

    const ogUs = bench(() => ogUrlJoin(segs), 80_000);
    const wasmSafeUs = bench(() => s.live.view("join", segs), 4_000);
    const wasmFastUs = bench(() => f.live.view("join", segs), 4_000);
    const nat = compileAndBenchNative("url-join", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  VerinVal ls = verin_list_new(h);
  const char* parts[6] = {"https://api.example.com/", "/v1/", "/users/", "?active=true", "?limit=20", "#top"};
  for (int i = 0; i < 6; i++) verin_list_push(h, ls, verin_str_lit(h, parts[i], (uint32_t)strlen(parts[i])));
  VerinVal arg = verin_promote(h, ls);
  assert(verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_JOIN, &arg, 1)) == ${ogOut.length});
  for (int i = 0; i < 2000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_JOIN, &arg, 1); }
  const int N = 150000;
  double t0 = now_ns();
  int sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink += verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_JOIN, &arg, 1)); }
  double dt = now_ns() - t0;
  assert(sink == ${ogOut.length} * N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const ogM = measureCode(readFileSync(join(OG_DIR, "url-join/url-join.js"), "utf8"));
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "url-join",
      name: "url-join",
      upstream_repo: "jfromaniello/url-join",
      upstream_url: "https://github.com/jfromaniello/url-join",
      license: "MIT",
      category: "url",
      og_lang: "JavaScript",
      og_sloc: ogM.sloc,
      st_sloc: stM.sloc,
      og_cc: ogM.cc,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Zero-RegExp URL segment joiner preserving protocols, normalizing slashes, and merging repeated '?' queries into '&' without mutating input arrays.",
      notes: "RFC-aware URL segment joiner & normalizer.",
      st_path: "corpus/ports/url-join.verin",
      og_path: "corpus/og-sources/url-join/url-join.js",
    });
    recordBenchmark(db, { slug: "url-join", workload: "join 6-part HTTPS URL + query merge + hash", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`url-join      SLOC ${ogM.sloc}->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  // === 4. pg-escape ===
  {
    const fmt = "SELECT %I FROM %I WHERE name = %L AND role = %L LIMIT %s";
    const args = ["user", "audit-logs", "O'Reilly", "ops\\admin", 25];
    const ogOut = ogPgEscape(fmt, ...args);
    const s = loadWasm("pg-escape", {}, "safe");
    const f = loadWasm("pg-escape", {}, "fast");
    assert.equal(s.live.view("format", fmt, args), ogOut);

    const ogUs = bench(() => ogPgEscape(fmt, ...args), 80_000);
    const wasmSafeUs = bench(() => s.live.view("format", fmt, args), 4_000);
    const wasmFastUs = bench(() => f.live.view("format", fmt, args), 4_000);
    const nat = compileAndBenchNative("pg-escape", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  VerinVal al = verin_list_new(h);
  verin_list_push(h, al, verin_str_lit(h, "user", 4));
  verin_list_push(h, al, verin_str_lit(h, "audit-logs", 10));
  verin_list_push(h, al, verin_str_lit(h, "O'Reilly", 8));
  verin_list_push(h, al, verin_str_lit(h, "ops\\\\admin", 9));
  verin_list_push(h, al, verin_box_f64(25.0));
  VerinVal fa[2] = { verin_promote(h, verin_str_lit(h, ${JSON.stringify(fmt)}, ${fmt.length})), verin_promote(h, al) };
  assert(verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_FORMAT, fa, 2)) == ${ogOut.length});
  for (int i = 0; i < 2000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_FORMAT, fa, 2); }
  const int N = 150000;
  double t0 = now_ns();
  int sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink += verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_FORMAT, fa, 2)); }
  double dt = now_ns() - t0;
  assert(sink == ${ogOut.length} * N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const ogM = measureCode(readFileSync(join(OG_DIR, "pg-escape/index.js"), "utf8"));
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "pg-escape",
      name: "pg-escape",
      upstream_repo: "segmentio/pg-escape",
      upstream_url: "https://github.com/segmentio/pg-escape",
      license: "MIT",
      category: "security",
      og_lang: "JavaScript",
      og_sloc: ogM.sloc,
      st_sloc: stM.sloc,
      og_cc: ogM.cc,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Zero-RegExp, zero-FS-I/O PostgreSQL %I/%L/%s formatter & SQL-injection escaper with compiled reserved-word match table.",
      notes: "PostgreSQL SQL identifier, literal & format() escaper.",
      st_path: "corpus/ports/pg-escape.verin",
      og_path: "corpus/og-sources/pg-escape/index.js",
    });
    recordBenchmark(db, { slug: "pg-escape", workload: "format SELECT %I/%L/%s w/ quotes & backslashes", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`pg-escape     SLOC ${ogM.sloc}->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  // === 5. fast-deep-equal ===
  {
    const a = { user: { id: 42, roles: ["admin", "ops"], meta: { active: true, score: 9.5 } }, tags: [1, 2, 3] };
    const b = { tags: [1, 2, 3], user: { meta: { score: 9.5, active: true }, roles: ["admin", "ops"], id: 42 } };
    const c = { tags: [1, 2, 4], user: { meta: { score: 9.5, active: true }, roles: ["admin", "ops"], id: 42 } };
    assert.equal(ogDeepEq(a, b), true);
    assert.equal(ogDeepEq(a, c), false);
    const s = loadWasm("fast-deep-equal", {}, "safe");
    const f = loadWasm("fast-deep-equal", {}, "fast");
    assert.equal(s.live.view("equal", a, b), true);
    assert.equal(s.live.view("equal", a, c), false);

    const ogUs = bench(() => ogDeepEq(a, b), 120_000);
    const wasmSafeUs = bench(() => s.live.view("equal", a, b), 4_000);
    const wasmFastUs = bench(() => f.live.view("equal", a, b), 4_000);
    const nat = compileAndBenchNative("fast-deep-equal", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  const char* ja = ${JSON.stringify(JSON.stringify(a))};
  const char* jb = ${JSON.stringify(JSON.stringify(b))};
  VerinVal args[2] = {
    verin_promote(h, verin_json_decode(h, verin_str_lit(h, ja, (uint32_t)strlen(ja)))),
    verin_promote(h, verin_json_decode(h, verin_str_lit(h, jb, (uint32_t)strlen(jb))))
  };
  assert(verin_machine_eval_view(m, VERIN_VIEW_EQUAL, args, 2) == VERIN_TRUE);
  for (int i = 0; i < 1000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_EQUAL, args, 2); }
  const int N = 120000;
  double t0 = now_ns();
  int sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink += (verin_machine_eval_view(m, VERIN_VIEW_EQUAL, args, 2) == VERIN_TRUE); }
  double dt = now_ns() - t0;
  assert(sink == N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const ogM = measureCode(readFileSync(join(OG_DIR, "fast-deep-equal/index.js"), "utf8"));
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "fast-deep-equal",
      name: "fast-deep-equal",
      upstream_repo: "epoberezkin/fast-deep-equal",
      upstream_url: "https://github.com/epoberezkin/fast-deep-equal",
      license: "MIT",
      category: "algorithm",
      og_lang: "JavaScript",
      og_sloc: ogM.sloc,
      st_sloc: stM.sloc,
      og_cc: ogM.cc,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Order-independent structural deep equality with max_depth=32 stack-overflow DoS bound.",
      notes: "Structural deep equality comparator for nested JSON structures.",
      st_path: "corpus/ports/fast-deep-equal.verin",
      og_path: "corpus/og-sources/fast-deep-equal/index.js",
    });
    recordBenchmark(db, { slug: "fast-deep-equal", workload: "deep-equal 3-level reordered nested object", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`fast-deep-eq  SLOC ${ogM.sloc}->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  generateCorpusReport();
  console.log("\nBatch 27 complete: 5 libraries verified, benchmarked, and saved -> 145 LIBRARIES IN CORPUS!!");
} finally {
  db.close();
  rmSync(TMP, { recursive: true, force: true });
}
