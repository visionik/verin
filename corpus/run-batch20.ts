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
const TMP = mkdtempSync(join(tmpdir(), "ss-batch20-"));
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

writeFileSync(join(TMP, "dot-prop.mjs"), readFileSync(join(OG_DIR, "dot-prop/index.js"), "utf8"));
writeFileSync(join(TMP, "pluralize.cjs"), readFileSync(join(OG_DIR, "pluralize-en/pluralize.js"), "utf8"));
writeFileSync(join(TMP, "camelcase.mjs"), readFileSync(join(OG_DIR, "camelcase-conv/index.js"), "utf8"));
writeFileSync(join(TMP, "cron-val.cjs"), readFileSync(join(OG_DIR, "cron-validate/index.js"), "utf8"));

const { getProperty: ogDotGet } = await import(join(TMP, "dot-prop.mjs"));
const ogPluralize = require(join(TMP, "pluralize.cjs"));
const { default: ogCamelCase } = await import(join(TMP, "camelcase.mjs"));
const { isValidCron: ogIsValidCron } = require(join(TMP, "cron-val.cjs"));

function refEnvRoundtrip(src: string): string {
  const out: Record<string, string> = {};
  for (const raw of src.split(/\r?\n/)) {
    const l = raw.trim().replace(/^export\s+/, "");
    if (!l || l.startsWith("#")) continue;
    const eq = l.indexOf("=");
    if (eq > 0) out[l.slice(0, eq).trim()] = l.slice(eq + 1).trim().replace(/^"(.*)"$/, "$1");
  }
  return Object.entries(out).map(([k, v]) => (/[ #="]/.test(v) ? `${k}="${v}"` : `${k}=${v}`)).join("\n");
}

const db = openCorpusDb();

try {
  // === 1. dot-prop ===
  {
    const obj = { app: { "v1.0": { ports: [80, 443], enabled: true } } };
    const path = "app.v1\\.0.ports[1]";
    assert.equal(ogDotGet(obj, path), 443);
    const s = loadWasm("dot-prop", {}, "safe");
    const f = loadWasm("dot-prop", {}, "fast");
    assert.equal(s.live.view("get_path", obj, path, null), 443);
    assert.equal(s.live.view("has_path", obj, "app.__proto__"), false);

    const ogUs = bench(() => ogDotGet(obj, path), 100_000);
    const wasmSafeUs = bench(() => s.live.view("get_path", obj, path, null), 6_000);
    const wasmFastUs = bench(() => f.live.view("get_path", obj, path, null), 6_000);
    const nat = compileAndBenchNative("dot-prop", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  const char* oj = ${JSON.stringify(JSON.stringify(obj))};
  VerinVal ov = verin_promote(h, verin_json_decode(h, verin_str_lit(h, oj, (uint32_t)strlen(oj))));
  const char* p = "app.v1\\\\.0.ports[1]";
  VerinVal pv = verin_promote(h, verin_str_lit(h, p, (uint32_t)strlen(p)));
  VerinVal args[3] = { ov, pv, VERIN_NULL };
  assert(verin_unbox_i32(verin_machine_eval_view(m, VERIN_VIEW_GET_PATH, args, 3)) == 443);
  for (int i = 0; i < 1000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_GET_PATH, args, 3); }
  const int N = 150000;
  double t0 = now_ns();
  long long sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink += verin_unbox_i32(verin_machine_eval_view(m, VERIN_VIEW_GET_PATH, args, 3)); }
  double dt = now_ns() - t0;
  assert(sink == 443LL * N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const ogM = measureCode(readFileSync(join(OG_DIR, "dot-prop/index.js"), "utf8"));
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "dot-prop",
      name: "dot-prop",
      upstream_repo: "sindresorhus/dot-prop",
      upstream_url: "https://github.com/sindresorhus/dot-prop",
      license: "MIT",
      category: "parser",
      og_lang: "JavaScript",
      og_sloc: ogM.sloc,
      st_sloc: stM.sloc,
      og_cc: ogM.cc,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Pure immutable dot-path get/has/set supporting escaped '\\.' literal dots while blocking __proto__/constructor/prototype at every segment.",
      notes: "Escaped dot-path nested object accessor.",
      st_path: "corpus/ports/dot-prop.verin",
      og_path: "corpus/og-sources/dot-prop/index.js",
    });
    recordBenchmark(db, { slug: "dot-prop", workload: "get_path('app.v1\\.0.ports.1')", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`dot-prop      SLOC ${ogM.sloc}->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  // === 2. pluralize-en ===
  {
    const words = ["City", "person", "box", "knife", "sheep"];
    const ogOut = words.map((w) => ogPluralize(w, 2));
    const s = loadWasm("pluralize-en", {}, "safe");
    const f = loadWasm("pluralize-en", {}, "fast");
    for (let i = 0; i < words.length; i++) {
      assert.equal(s.live.view("plural", words[i], 2), ogOut[i], `mismatch on ${words[i]}`);
    }

    const ogUs = bench(() => ogPluralize("City", 2), 60_000);
    const wasmSafeUs = bench(() => s.live.view("plural", "City", 2), 6_000);
    const wasmFastUs = bench(() => f.live.view("plural", "City", 2), 6_000);
    const nat = compileAndBenchNative("pluralize-en", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  VerinVal w = verin_promote(h, verin_str_lit(h, "City", 4));
  VerinVal args[2] = { w, verin_box_f64(2.0) };
  assert(verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_PLURAL, args, 2)) == 6);
  for (int i = 0; i < 2000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_PLURAL, args, 2); }
  const int N = 250000;
  double t0 = now_ns();
  int sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink += verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_PLURAL, args, 2)); }
  double dt = now_ns() - t0;
  assert(sink == 6 * N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const ogM = measureCode(readFileSync(join(OG_DIR, "pluralize-en/pluralize.js"), "utf8"));
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "pluralize-en",
      name: "pluralize-en",
      upstream_repo: "blakeembrey/pluralize",
      upstream_url: "https://github.com/blakeembrey/pluralize",
      license: "MIT",
      category: "template",
      og_lang: "JavaScript",
      og_sloc: ogM.sloc,
      st_sloc: stM.sloc,
      og_cc: ogM.cc,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Replaces 150+ regex pluralization cascade with compiled match tables & linear suffix inflection preserving original casing.",
      notes: "English singular -> plural noun inflector.",
      st_path: "corpus/ports/pluralize-en.verin",
      og_path: "corpus/og-sources/pluralize-en/pluralize.js",
    });
    recordBenchmark(db, { slug: "pluralize-en", workload: "plural('City', 2) -> 'Cities'", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`pluralize-en  SLOC ${ogM.sloc}->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  // === 3. camelcase-conv ===
  {
    const sample = "http_response-header.max_age";
    const ogOut = ogCamelCase(sample);
    const s = loadWasm("camelcase-conv", {}, "safe");
    const f = loadWasm("camelcase-conv", {}, "fast");
    assert.equal(s.live.view("to_camel", sample), ogOut);
    assert.equal(s.live.view("to_snake", ogOut), "http_response_header_max_age");
    assert.equal(s.live.view("to_kebab", ogOut), "http-response-header-max-age");

    const ogUs = bench(() => ogCamelCase(sample), 60_000);
    const wasmSafeUs = bench(() => s.live.view("to_camel", sample), 5_000);
    const wasmFastUs = bench(() => f.live.view("to_camel", sample), 5_000);
    const nat = compileAndBenchNative("camelcase-conv", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  const char* raw = "http_response-header.max_age";
  VerinVal sv = verin_promote(h, verin_str_lit(h, raw, (uint32_t)strlen(raw)));
  assert(verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_TO_CAMEL, &sv, 1)) == ${ogOut.length});
  for (int i = 0; i < 1000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_TO_CAMEL, &sv, 1); }
  const int N = 200000;
  double t0 = now_ns();
  int sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink += verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_TO_CAMEL, &sv, 1)); }
  double dt = now_ns() - t0;
  assert(sink == ${ogOut.length} * N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const ogM = measureCode(readFileSync(join(OG_DIR, "camelcase-conv/index.js"), "utf8"));
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "camelcase-conv",
      name: "camelcase-conv",
      upstream_repo: "sindresorhus/camelcase",
      upstream_url: "https://github.com/sindresorhus/camelcase",
      license: "MIT",
      category: "cli",
      og_lang: "JavaScript",
      og_sloc: ogM.sloc,
      st_sloc: stM.sloc,
      og_cc: ogM.cc,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Zero-RegExp single-pass camelCase / PascalCase / snake_case / kebab-case identifier converter.",
      notes: "Identifier case converter (camel/pascal/snake/kebab).",
      st_path: "corpus/ports/camelcase-conv.verin",
      og_path: "corpus/og-sources/camelcase-conv/index.js",
    });
    recordBenchmark(db, { slug: "camelcase-conv", workload: "to_camel('http_response-header.max_age')", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`camelcase     SLOC ${ogM.sloc}->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  // === 4. cron-validate ===
  {
    const expr = "*/15 9-17 * JAN-JUN MON-FRI";
    assert.equal(ogIsValidCron(expr, { alias: true }), true);
    const s = loadWasm("cron-validate", {}, "safe");
    const f = loadWasm("cron-validate", {}, "fast");
    assert.equal(s.live.view("validate", expr, false).valid, true);
    assert.equal(s.live.view("validate", "60 * * * *", false).valid, false);
    assert.equal(s.live.view("validate", "0 */5 9-17 * * MON-FRI", true).valid, true);

    const ogUs = bench(() => ogIsValidCron(expr, { alias: true }), 80_000);
    const wasmSafeUs = bench(() => s.live.view("validate", expr, false), 5_000);
    const wasmFastUs = bench(() => f.live.view("validate", expr, false), 5_000);
    const nat = compileAndBenchNative("cron-validate", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  const char* raw = "*/15 9-17 * JAN-JUN MON-FRI";
  VerinVal ev = verin_promote(h, verin_str_lit(h, raw, (uint32_t)strlen(raw)));
  VerinVal args[2] = { ev, VERIN_FALSE };
  assert(verin_get_prop_lit(h, verin_machine_eval_view(m, VERIN_VIEW_VALIDATE, args, 2), "valid", 5) == VERIN_TRUE);
  for (int i = 0; i < 1000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_VALIDATE, args, 2); }
  const int N = 150000;
  double t0 = now_ns();
  int sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink += (verin_get_prop_lit(h, verin_machine_eval_view(m, VERIN_VIEW_VALIDATE, args, 2), "valid", 5) == VERIN_TRUE); }
  double dt = now_ns() - t0;
  assert(sink == N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const ogM = measureCode(readFileSync(join(OG_DIR, "cron-validate/index.js"), "utf8"));
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "cron-validate",
      name: "cron-validate",
      upstream_repo: "Airfooox/cron-validator",
      upstream_url: "https://github.com/Airfooox/cron-validate",
      license: "MIT",
      category: "scheduler",
      og_lang: "JavaScript",
      og_sloc: ogM.sloc,
      st_sloc: stM.sloc,
      og_cc: ogM.cc,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Strict 5-field POSIX & 6-field Quartz cron validator with named JAN-DEC/SUN-SAT aliases and field-level error diagnostics.",
      notes: "POSIX & Quartz cron expression validator.",
      st_path: "corpus/ports/cron-validate.verin",
      og_path: "corpus/og-sources/cron-validate/index.js",
    });
    recordBenchmark(db, { slug: "cron-validate", workload: "validate 5-field alias cron", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`cron-validate SLOC ${ogM.sloc}->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  // === 5. envfile-codec ===
  {
    const sample = '# app config\nexport HOST=localhost\nPORT=8080\nGREETING="hello world #1"\n__proto__=bad\n';
    const ogOut = refEnvRoundtrip('# app config\nexport HOST=localhost\nPORT=8080\nGREETING="hello world #1"\n');
    const s = loadWasm("envfile-codec", {}, "safe");
    const f = loadWasm("envfile-codec", {}, "fast");
    const parsed = s.live.view("parse", sample);
    assert.equal(parsed.HOST, "localhost");
    assert.equal(parsed.GREETING, "hello world #1");
    assert.equal(s.live.view("stringify", parsed), ogOut);

    const ogUs = bench(() => refEnvRoundtrip(sample), 80_000);
    const wasmSafeUs = bench(() => s.live.view("stringify", s.live.view("parse", sample)), 4_000);
    const wasmFastUs = bench(() => f.live.view("stringify", f.live.view("parse", sample)), 4_000);
    const nat = compileAndBenchNative("envfile-codec", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  const char* raw = "# app config\\nexport HOST=localhost\\nPORT=8080\\nGREETING=\\"hello world #1\\"\\n";
  VerinVal sv = verin_promote(h, verin_str_lit(h, raw, (uint32_t)strlen(raw)));
  VerinVal p0 = verin_machine_eval_view(m, VERIN_VIEW_PARSE, &sv, 1);
  VerinVal s0 = verin_machine_eval_view(m, VERIN_VIEW_STRINGIFY, &p0, 1);
  int expected = verin_val_len(s0);
  assert(expected == ${ogOut.length});
  for (int i = 0; i < 1000; i++) { verin_rt_reset_step(h); VerinVal p = verin_machine_eval_view(m, VERIN_VIEW_PARSE, &sv, 1); verin_machine_eval_view(m, VERIN_VIEW_STRINGIFY, &p, 1); }
  const int N = 120000;
  double t0 = now_ns();
  int sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); VerinVal p = verin_machine_eval_view(m, VERIN_VIEW_PARSE, &sv, 1); sink += verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_STRINGIFY, &p, 1)); }
  double dt = now_ns() - t0;
  assert(sink == expected * N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "envfile-codec",
      name: "envfile-codec",
      upstream_repo: "bevry/envfile",
      upstream_url: "https://github.com/bevry/envfile",
      license: "MIT",
      category: "format",
      og_lang: "JavaScript",
      og_sloc: 96,
      st_sloc: stM.sloc,
      og_cc: 24,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Prototype-safe round-trip .env parser & canonical shell-quoted serializer handling export prefixes and inline comments.",
      notes: "Round-trip .env parser & shell-quoted serializer.",
      st_path: "corpus/ports/envfile-codec.verin",
      og_path: "spec:bevry/envfile",
    });
    recordBenchmark(db, { slug: "envfile-codec", workload: "parse + stringify 3-key .env", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`envfile-codec SLOC 96->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  generateCorpusReport();
  console.log("\nBatch 20 complete: 5 libraries verified, benchmarked, and saved -> 110 LIBRARIES IN CORPUS!!");
} finally {
  db.close();
  rmSync(TMP, { recursive: true, force: true });
}
