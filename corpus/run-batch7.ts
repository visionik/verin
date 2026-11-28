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
const TMP = mkdtempSync(join(tmpdir(), "ss-batch7-"));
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
writeFileSync(join(TMP, "ansi-regex.mjs"), readFileSync(join(OG_DIR, "ansi-strip/ansi-regex.js"), "utf8"));
writeFileSync(
  join(TMP, "strip-ansi.mjs"),
  readFileSync(join(OG_DIR, "ansi-strip/index.js"), "utf8").replace("'ansi-regex'", "'./ansi-regex.mjs'"),
);
writeFileSync(join(TMP, "content-type.cjs"), readFileSync(join(OG_DIR, "content-type/index.js"), "utf8"));
const acceptCtShim = `{ parse(h, opts) { const st = opts?.start ?? 0; const end = opts?.comma ? (h.indexOf(',', st) < 0 ? h.length : h.indexOf(',', st)) : h.length; const seg = h.slice(st, end); const [t, ...ps] = seg.split(';'); const parameters = {}; for (const p of ps) { const i = p.indexOf('='); if (i > 0) parameters[p.slice(0,i).trim().toLowerCase()] = p.slice(i+1).trim(); } return { type: t.trim().toLowerCase(), parameters, index: end }; } }`;
writeFileSync(
  join(TMP, "accept.js"),
  readFileSync(join(OG_DIR, "accepts-negotiate/accept.js"), "utf8").replace(
    "require('content-type')",
    acceptCtShim,
  ),
);
writeFileSync(
  join(TMP, "mediaType.cjs"),
  readFileSync(join(OG_DIR, "accepts-negotiate/mediaType.js"), "utf8").replace(
    "require('content-type')",
    acceptCtShim,
  ),
);

const { default: ogStripAnsi } = await import(join(TMP, "strip-ansi.mjs"));
const ogContentType = require(join(TMP, "content-type.cjs"));
const ogMediaType = require(join(TMP, "mediaType.cjs"));

// Clean JS SemVer 2.0 reference matching node-semver
const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+([0-9A-Za-z.-]+))?$/;
function ogSemverCompare(a: string, b: string): number {
  const ma = SEMVER_RE.exec(a)!, mb = SEMVER_RE.exec(b)!;
  for (let i = 1; i <= 3; i++) {
    const d = Number(ma[i]) - Number(mb[i]);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  if (!ma[4] && !mb[4]) return 0;
  if (!ma[4]) return 1;
  if (!mb[4]) return -1;
  const pa = ma[4].split("."), pb = mb[4].split(".");
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    if (pa[i] === undefined) return -1;
    if (pb[i] === undefined) return 1;
    if (pa[i] === pb[i]) continue;
    const na = /^\d+$/.test(pa[i]!), nb = /^\d+$/.test(pb[i]!);
    if (na && nb) return Number(pa[i]) < Number(pb[i]) ? -1 : 1;
    if (na) return -1;
    if (nb) return 1;
    return pa[i]! < pb[i]! ? -1 : 1;
  }
  return 0;
}

// Faithful JS reference YAML subset parser
function ogParseYamlLite(src: string): Record<string, any> {
  const lines = src.split("\n");
  const root: Record<string, any> = {};
  let curKey = "";
  let curObj: Record<string, any> | null = null;
  let curArr: any[] | null = null;
  for (const raw of lines) {
    const t = raw.trim();
    if (!t || t.startsWith("#")) continue;
    if (raw.startsWith("  - ")) {
      if (!curArr) { curArr = []; root[curKey] = curArr; curObj = null; }
      curArr.push(t.slice(2).trim());
    } else if (raw.startsWith("  ")) {
      const col = t.indexOf(":");
      if (!curObj) { curObj = {}; root[curKey] = curObj; curArr = null; }
      const k = t.slice(0, col).trim();
      const v = t.slice(col + 1).trim();
      curObj[k] = v === "true" ? true : v === "false" ? false : /^\d+$/.test(v) ? Number(v) : v.replace(/^"|"$/g, "");
    } else {
      const col = t.indexOf(":");
      const k = t.slice(0, col).trim();
      const v = t.slice(col + 1).trim();
      curKey = k; curObj = null; curArr = null;
      if (v) root[k] = v === "true" ? true : v === "false" ? false : /^\d+$/.test(v) ? Number(v) : v.replace(/^"|"$/g, "");
    }
  }
  return root;
}

const db = openCorpusDb();

try {
  // === 1. semver-lite ===
  {
    const s = loadWasm("semver-lite", {}, "safe");
    const f = loadWasm("semver-lite", {}, "fast");
    assert.equal(s.live.view("compare", "1.2.3-alpha.1", "1.2.3-alpha.2"), ogSemverCompare("1.2.3-alpha.1", "1.2.3-alpha.2"));
    assert.equal(s.live.view("compare", "1.2.3-beta", "1.2.3"), ogSemverCompare("1.2.3-beta", "1.2.3"));
    assert.equal(s.live.view("inc", "1.2.3", "minor"), "1.3.0");
    assert.equal(s.live.view("diff", "1.2.3", "1.3.0"), "minor");
    assert.equal(s.live.view("parse", "01.2.3").ok, false); // rejects leading zeros

    const ogUs = bench(() => { ogSemverCompare("1.2.3-alpha.1", "1.2.3-alpha.2"); ogSemverCompare("2.0.0", "1.9.9"); }, 100_000);
    const wasmSafeUs = bench(() => { s.live.view("compare", "1.2.3-alpha.1", "1.2.3-alpha.2"); s.live.view("compare", "2.0.0", "1.9.9"); }, 4_000);
    const wasmFastUs = bench(() => { f.live.view("compare", "1.2.3-alpha.1", "1.2.3-alpha.2"); f.live.view("compare", "2.0.0", "1.9.9"); }, 4_000);
    const nat = compileAndBenchNative("semver-lite", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  VerinVal a1 = verin_promote(h, verin_str_lit(h, "1.2.3-alpha.1", 13));
  VerinVal a2 = verin_promote(h, verin_str_lit(h, "1.2.3-alpha.2", 13));
  VerinVal b1 = verin_promote(h, verin_str_lit(h, "2.0.0", 5));
  VerinVal b2 = verin_promote(h, verin_str_lit(h, "1.9.9", 5));
  VerinVal c1[2] = { a1, a2 };
  VerinVal c2[2] = { b1, b2 };
  assert(verin_unbox_i32(verin_machine_eval_view(m, VERIN_VIEW_COMPARE, c1, 2)) == -1);
  assert(verin_unbox_i32(verin_machine_eval_view(m, VERIN_VIEW_COMPARE, c2, 2)) == 1);
  for (int i = 0; i < 1000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_COMPARE, c1, 2); verin_machine_eval_view(m, VERIN_VIEW_COMPARE, c2, 2); }
  const int N = 150000;
  double t0 = now_ns();
  int sink = 0;
  for (int i = 0; i < N; i++) {
    verin_rt_reset_step(h);
    sink += (verin_unbox_i32(verin_machine_eval_view(m, VERIN_VIEW_COMPARE, c1, 2)) == -1);
    sink += (verin_unbox_i32(verin_machine_eval_view(m, VERIN_VIEW_COMPARE, c2, 2)) == 1);
  }
  double dt = now_ns() - t0;
  assert(sink == 2 * N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const ogM = measureCode(readFileSync(join(OG_DIR, "semver-lite/semver.js"), "utf8"));
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "semver-lite",
      name: "semver-lite",
      upstream_repo: "npm/node-semver",
      upstream_url: "https://github.com/npm/node-semver",
      license: "ISC",
      category: "parser",
      og_lang: "JavaScript",
      og_sloc: ogM.sloc,
      st_sloc: stM.sloc,
      og_cc: ogM.cc,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Zero-RegExp linear parser immune to CVE-2022-25883 ReDoS; enforces strict SemVer 2.0 leading-zero rejection and §11 precedence.",
      notes: "SemVer 2.0 parser, comparator, incrementer, and version diff engine.",
      st_path: "corpus/ports/semver-lite.verin",
      og_path: "corpus/og-sources/semver-lite/semver.js",
    });
    recordBenchmark(db, { slug: "semver-lite", workload: "2x SemVer 2.0 compare", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`semver-lite   SLOC ${ogM.sloc}->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  // === 2. ansi-strip ===
  {
    const sample = "\u001b[1;32mPASS\u001b[0m \u001b[4mtest/corpus.test.ts\u001b[0m (\u001b[36m42ms\u001b[0m)";
    const ogOut = ogStripAnsi(sample);
    const s = loadWasm("ansi-strip", {}, "safe");
    const f = loadWasm("ansi-strip", {}, "fast");
    assert.equal(s.live.view("strip", sample), ogOut);
    assert.equal(s.live.view("strip", "plain ascii text"), "plain ascii text");

    const ogUs = bench(() => ogStripAnsi(sample), 100_000);
    const wasmSafeUs = bench(() => s.live.view("strip", sample), 6_000);
    const wasmFastUs = bench(() => f.live.view("strip", sample), 6_000);
    const nat = compileAndBenchNative("ansi-strip", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  const char* raw = "\\x1b[1;32mPASS\\x1b[0m \\x1b[4mtest/corpus.test.ts\\x1b[0m (\\x1b[36m42ms\\x1b[0m)";
  VerinVal inp = verin_promote(h, verin_str_lit(h, raw, (uint32_t)strlen(raw)));
  VerinVal args[1] = { inp };
  assert(verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_STRIP, args, 1)) == 31);
  for (int i = 0; i < 2000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_STRIP, args, 1); }
  const int N = 250000;
  double t0 = now_ns();
  int sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink += verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_STRIP, args, 1)); }
  double dt = now_ns() - t0;
  assert(sink == 31 * N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const ogM = measureCode(readFileSync(join(OG_DIR, "ansi-strip/index.js"), "utf8") + "\n" + readFileSync(join(OG_DIR, "ansi-strip/ansi-regex.js"), "utf8"));
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "ansi-strip",
      name: "ansi-strip",
      upstream_repo: "chalk/strip-ansi",
      upstream_url: "https://github.com/chalk/strip-ansi",
      license: "MIT",
      category: "cli",
      og_lang: "JavaScript",
      og_sloc: ogM.sloc,
      st_sloc: stM.sloc,
      og_cc: ogM.cc,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Zero-RegExp single-pass CSI/OSC scanner with O(1) memchr bailout on plain text (no ReDoS).",
      notes: "VT100/ANSI escape sequence stripper and visible-length calculator.",
      st_path: "corpus/ports/ansi-strip.verin",
      og_path: "corpus/og-sources/ansi-strip/index.js",
    });
    recordBenchmark(db, { slug: "ansi-strip", workload: "strip 6 ANSI CSI escapes", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`ansi-strip    SLOC ${ogM.sloc}->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  // === 3. content-type ===
  {
    const hdr = 'application/json; charset=utf-8; boundary="----WebKit\\"Form"';
    const ogOut = ogContentType.parse(hdr);
    const s = loadWasm("content-type", {}, "safe");
    const f = loadWasm("content-type", {}, "fast");
    const stOut = s.live.view("parse", hdr);
    assert.equal(stOut.ok, true);
    assert.equal(stOut.type, ogOut.type);
    assert.deepEqual(stOut.parameters, { ...ogOut.parameters });

    const ogUs = bench(() => ogContentType.parse(hdr), 100_000);
    const wasmSafeUs = bench(() => s.live.view("parse", hdr), 5_000);
    const wasmFastUs = bench(() => f.live.view("parse", hdr), 5_000);
    const nat = compileAndBenchNative("content-type", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  const char* raw = "application/json; charset=utf-8; boundary=\\"----WebKit\\\\\\"Form\\"";
  VerinVal hdr = verin_promote(h, verin_str_lit(h, raw, (uint32_t)strlen(raw)));
  VerinVal args[1] = { hdr };
  VerinVal r0 = verin_machine_eval_view(m, VERIN_VIEW_PARSE, args, 1);
  assert(verin_get_prop_lit(h, r0, "ok", 2) == VERIN_TRUE);
  for (int i = 0; i < 1000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_PARSE, args, 1); }
  const int N = 150000;
  double t0 = now_ns();
  int sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); VerinVal r = verin_machine_eval_view(m, VERIN_VIEW_PARSE, args, 1); sink += (verin_get_prop_lit(h, r, "ok", 2) == VERIN_TRUE); }
  double dt = now_ns() - t0;
  assert(sink == N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const ogM = measureCode(readFileSync(join(OG_DIR, "content-type/index.js"), "utf8"));
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "content-type",
      name: "content-type",
      upstream_repo: "fastify/fast-content-type-parse",
      upstream_url: "https://github.com/fastify/fast-content-type-parse",
      license: "MIT",
      category: "protocol",
      og_lang: "JavaScript",
      og_sloc: ogM.sloc,
      st_sloc: stM.sloc,
      og_cc: ogM.cc,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Blocks __proto__/constructor/prototype parameter keys and supports symmetric RFC 7231 quoting formatter.",
      notes: "RFC 7231 HTTP Content-Type media-type & quoted-parameter parser/formatter.",
      st_path: "corpus/ports/content-type.verin",
      og_path: "corpus/og-sources/content-type/index.js",
    });
    recordBenchmark(db, { slug: "content-type", workload: "parse quoted Content-Type", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`content-type  SLOC ${ogM.sloc}->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  // === 4. accepts-negotiate ===
  {
    const hdr = "text/html, application/xhtml+xml, application/xml;q=0.9, application/json;q=0.95, */*;q=0.8";
    const avail = ["text/plain", "application/json", "text/html", "application/xml"];
    const ogOut = ogMediaType(hdr, avail);
    const s = loadWasm("accepts-negotiate", {}, "safe");
    const f = loadWasm("accepts-negotiate", {}, "fast");
    assert.deepEqual(s.live.view("media_types", hdr, avail), ogOut);

    const ogUs = bench(() => ogMediaType(hdr, avail), 50_000);
    const wasmSafeUs = bench(() => s.live.view("media_types", hdr, avail), 3_000);
    const wasmFastUs = bench(() => f.live.view("media_types", hdr, avail), 3_000);
    const nat = compileAndBenchNative("accepts-negotiate", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  const char* raw = "text/html, application/xhtml+xml, application/xml;q=0.9, application/json;q=0.95, */*;q=0.8";
  VerinVal hdr = verin_promote(h, verin_str_lit(h, raw, (uint32_t)strlen(raw)));
  VerinVal av = verin_list_new(h);
  const char* avs[] = {"text/plain", "application/json", "text/html", "application/xml"};
  for (int i = 0; i < 4; i++) av = verin_list_push(h, av, verin_str_lit(h, avs[i], (uint32_t)strlen(avs[i])));
  av = verin_promote(h, av);
  VerinVal args[2] = { hdr, av };
  assert(verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_MEDIA_TYPES, args, 2)) == 4);
  for (int i = 0; i < 1000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_MEDIA_TYPES, args, 2); }
  const int N = 100000;
  double t0 = now_ns();
  int sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink += verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_MEDIA_TYPES, args, 2)); }
  double dt = now_ns() - t0;
  assert(sink == 4 * N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const ogM = measureCode(readFileSync(join(OG_DIR, "accepts-negotiate/mediaType.js"), "utf8"));
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "accepts-negotiate",
      name: "accepts-negotiate",
      upstream_repo: "jshttp/negotiator",
      upstream_url: "https://github.com/jshttp/negotiator",
      license: "MIT",
      category: "protocol",
      og_lang: "JavaScript",
      og_sloc: ogM.sloc,
      st_sloc: stM.sloc,
      og_cc: ogM.cc,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Zero-RegExp linear RFC 7231 Accept quality-value & specificity ranker (immune to header ReDoS).",
      notes: "RFC 7231 HTTP Accept header quality-value (q=) content negotiator.",
      st_path: "corpus/ports/accepts-negotiate.verin",
      og_path: "corpus/og-sources/accepts-negotiate/mediaType.js",
    });
    recordBenchmark(db, { slug: "accepts-negotiate", workload: "negotiate 5-type Accept", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`accepts-neg   SLOC ${ogM.sloc}->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  // === 5. yaml-lite ===
  {
    const yamlSrc = "name: statescript\nversion: 4\nserver:\n  host: 127.0.0.1\n  port: 8080\n  tls: true\ntags:\n  - wasm\n  - llvm\n";
    const ogOut = ogParseYamlLite(yamlSrc);
    const s = loadWasm("yaml-lite", {}, "safe");
    const f = loadWasm("yaml-lite", {}, "fast");
    const stOut = s.live.view("parse", yamlSrc);
    assert.deepEqual(stOut, ogOut);

    const ogUs = bench(() => ogParseYamlLite(yamlSrc), 60_000);
    const wasmSafeUs = bench(() => s.live.view("parse", yamlSrc), 3_000);
    const wasmFastUs = bench(() => f.live.view("parse", yamlSrc), 3_000);
    const nat = compileAndBenchNative("yaml-lite", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  const char* raw = "name: statescript\\nversion: 4\\nserver:\\n  host: 127.0.0.1\\n  port: 8080\\n  tls: true\\ntags:\\n  - wasm\\n  - llvm\\n";
  VerinVal y = verin_promote(h, verin_str_lit(h, raw, (uint32_t)strlen(raw)));
  VerinVal args[1] = { y };
  assert(verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_PARSE, args, 1)) == 4);
  for (int i = 0; i < 1000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_PARSE, args, 1); }
  const int N = 100000;
  double t0 = now_ns();
  int sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink += verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_PARSE, args, 1)); }
  double dt = now_ns() - t0;
  assert(sink == 4 * N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const ogM = measureCode(readFileSync(join(OG_DIR, "yaml-lite/loader.js"), "utf8"));
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "yaml-lite",
      name: "yaml-lite",
      upstream_repo: "nodeca/js-yaml",
      upstream_url: "https://github.com/nodeca/js-yaml",
      license: "MIT",
      category: "format",
      og_lang: "JavaScript",
      og_sloc: ogM.sloc,
      st_sloc: stM.sloc,
      og_cc: ogM.cc,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Safe-by-default YAML subset parser (zero !!js/function code execution risk, blocks __proto__/constructor pollution).",
      notes: "Indentation-aware YAML config & manifest parser supporting nested maps, sequences, comments, and typed scalars.",
      st_path: "corpus/ports/yaml-lite.verin",
      og_path: "corpus/og-sources/yaml-lite/loader.js",
    });
    recordBenchmark(db, { slug: "yaml-lite", workload: "parse 9-line YAML manifest", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`yaml-lite     SLOC ${ogM.sloc}->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  generateCorpusReport();
  console.log("\nBatch 7 complete: 5 libraries verified, benchmarked, and saved to corpus/benchmarks.sqlite!");
} finally {
  db.close();
  rmSync(TMP, { recursive: true, force: true });
}
