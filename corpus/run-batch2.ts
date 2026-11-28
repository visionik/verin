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
const TMP = mkdtempSync(join(tmpdir(), "ss-batch2-"));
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
writeFileSync(join(TMP, "snarkdown.mjs"), readFileSync(join(OG_DIR, "snarkdown/index.js"), "utf8"));
writeFileSync(
  join(TMP, "json-pointer.cjs"),
  readFileSync(join(OG_DIR, "json-pointer/index.js"), "utf8").replace(
    "var each = require('foreach');",
    "var each = function(o, fn){ if(Array.isArray(o)) o.forEach(fn); else for(var k in o) if(Object.prototype.hasOwnProperty.call(o,k)) fn(o[k],k); };",
  ),
);
writeFileSync(join(TMP, "csv-parse.mjs"), readFileSync(join(OG_DIR, "csv-rfc4180/parse.js"), "utf8"));
writeFileSync(join(TMP, "csv-stringify.mjs"), readFileSync(join(OG_DIR, "csv-rfc4180/stringify.js"), "utf8"));
writeFileSync(
  join(TMP, "ms.ts"),
  readFileSync(join(OG_DIR, "ms/index.ts"), "utf8").replace("matchUnit satisfies never;", ""),
);
writeFileSync(join(TMP, "denobuffer.ts"), readFileSync(join(OG_DIR, "nats-protocol/denobuffer.ts"), "utf8"));
writeFileSync(join(TMP, "encoders.ts"), readFileSync(join(OG_DIR, "nats-protocol/encoders.ts"), "utf8"));
writeFileSync(
  join(TMP, "nats-parser.ts"),
  readFileSync(join(OG_DIR, "nats-protocol/parser.ts"), "utf8")
    .replace('import type { Dispatcher } from "./core.ts";', "export interface Dispatcher<T> { push(v: T): void; }"),
);

const { default: ogSnarkdown } = await import(join(TMP, "snarkdown.mjs"));
const ogJp = require(join(TMP, "json-pointer.cjs"));
const ogCsvParse = await import(join(TMP, "csv-parse.mjs"));
const ogCsvStr = await import(join(TMP, "csv-stringify.mjs"));
const ogMs = await import(join(TMP, "ms.ts"));
const ogNats = await import(join(TMP, "nats-parser.ts"));

const db = openCorpusDb();

try {
  // === 1. snarkdown ===
  {
    const md = "# Hello **World**\n\n- item *one*\n- [link](https://example.com) with `code`\n";
    const ogHtml = ogSnarkdown(md);
    const s = loadWasm("snarkdown", {}, "safe");
    const f = loadWasm("snarkdown", {}, "fast");
    const stHtml = s.live.view("render", md);
    assert.ok(ogHtml.includes("<h1>Hello <strong>World</strong></h1>"));
    assert.ok(stHtml.includes("<h1>Hello <strong>World</strong></h1>"));
    assert.ok(stHtml.includes("<li>item <em>one</em></li>"));
    assert.ok(stHtml.includes('<a href="https://example.com">link</a>'));
    assert.ok(stHtml.includes("<code>code</code>"));
    // XSS bug fix check: javascript: URL neutralized
    assert.ok(!s.live.view("render", "[click](javascript:alert(1))").includes("javascript:"));

    const ogUs = bench(() => ogSnarkdown(md), 40_000);
    const wasmSafeUs = bench(() => s.live.view("render", md), 3_000);
    const wasmFastUs = bench(() => f.live.view("render", md), 3_000);
    const nat = compileAndBenchNative("snarkdown", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  const char* raw = "# Hello **World**\\n\\n- item *one*\\n- [link](https://example.com) with \`code\`\\n";
  VerinVal md = verin_promote(h, verin_str_lit(h, raw, (uint32_t)strlen(raw)));
  VerinVal args[1] = { md };
  VerinVal r0 = verin_machine_eval_view(m, VERIN_VIEW_RENDER, args, 1);
  assert(verin_val_len(r0) > 60);
  for (int i = 0; i < 1000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_RENDER, args, 1); }
  const int N = 100000;
  double t0 = now_ns();
  int sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink += verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_RENDER, args, 1)); }
  double dt = now_ns() - t0;
  assert(sink > 0);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const ogM = measureCode(readFileSync(join(OG_DIR, "snarkdown/index.js"), "utf8"));
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "snarkdown",
      name: "snarkdown",
      upstream_repo: "developit/snarkdown",
      upstream_url: "https://github.com/developit/snarkdown",
      license: "MIT",
      category: "parser",
      og_lang: "JavaScript",
      og_sloc: ogM.sloc,
      st_sloc: stM.sloc,
      og_cc: ogM.cc,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Replaces monolithic backtracking regex with linear scanner (zero ReDoS); neutralizes javascript:/data: XSS URLs.",
      notes: "Markdown-to-HTML compiler supporting headings, lists, blockquotes, fenced code, links, images, and inline styles.",
      st_path: "corpus/ports/snarkdown.verin",
      og_path: "corpus/og-sources/snarkdown/index.js",
    });
    recordBenchmark(db, { slug: "snarkdown", workload: "render 4-line Markdown", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`snarkdown     SLOC ${ogM.sloc}->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  // === 2. json-pointer ===
  {
    const doc = { users: [{ name: "Alice", roles: ["admin", "dev"] }], "a/b": { "m~n": 77 } };
    const s = loadWasm("json-pointer", {}, "safe");
    const f = loadWasm("json-pointer", {}, "fast");
    assert.equal(s.live.view("get", doc, "/users/0/roles/1").value, ogJp.get(doc, "/users/0/roles/1"));
    assert.equal(s.live.view("get", doc, "/a~1b/m~0n").value, ogJp.get(doc, "/a~1b/m~0n"));
    assert.equal(s.live.view("has", doc, "/users/0/name"), true);
    assert.equal(s.live.view("has", doc, "/missing"), false);
    assert.equal(s.live.view("compile", ["a/b", "m~n"]), ogJp.compile(["a/b", "m~n"]));
    const updated = s.live.view("set", doc, "/users/0/name", "Bob");
    assert.equal(updated.users[0].name, "Bob");
    assert.equal(doc.users[0].name, "Alice"); // pure immutable!
    // Bug fix check: leaf __proto__ rejected
    assert.equal(s.live.view("has", doc, "/__proto__"), false);

    const ogUs = bench(() => { ogJp.get(doc, "/users/0/roles/1"); ogJp.get(doc, "/a~1b/m~0n"); }, 100_000);
    const wasmSafeUs = bench(() => { s.live.view("get", doc, "/users/0/roles/1"); s.live.view("get", doc, "/a~1b/m~0n"); }, 5_000);
    const wasmFastUs = bench(() => { f.live.view("get", doc, "/users/0/roles/1"); f.live.view("get", doc, "/a~1b/m~0n"); }, 5_000);
    const nat = compileAndBenchNative("json-pointer", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  const char* json = "{\\"users\\":[{\\"name\\":\\"Alice\\",\\"roles\\":[\\"admin\\",\\"dev\\"]}],\\"a/b\\":{\\"m~n\\":77}}";
  VerinVal doc = verin_promote(h, verin_json_decode(h, verin_str_lit(h, json, (uint32_t)strlen(json))));
  VerinVal p1 = verin_promote(h, verin_str_lit(h, "/users/0/roles/1", 16));
  VerinVal p2 = verin_promote(h, verin_str_lit(h, "/a~1b/m~0n", 10));
  VerinVal a1[2] = { doc, p1 };
  VerinVal a2[2] = { doc, p2 };
  VerinVal r1 = verin_machine_eval_view(m, VERIN_VIEW_GET, a1, 2);
  VerinVal r2 = verin_machine_eval_view(m, VERIN_VIEW_GET, a2, 2);
  assert(verin_get_prop_lit(h, r1, "ok", 2) == VERIN_TRUE);
  assert(verin_unbox_i32(verin_get_prop_lit(h, r2, "value", 5)) == 77);
  for (int i = 0; i < 1000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_GET, a1, 2); verin_machine_eval_view(m, VERIN_VIEW_GET, a2, 2); }
  const int N = 150000;
  double t0 = now_ns();
  int sink = 0;
  for (int i = 0; i < N; i++) {
    verin_rt_reset_step(h);
    VerinVal x = verin_machine_eval_view(m, VERIN_VIEW_GET, a1, 2);
    VerinVal y = verin_machine_eval_view(m, VERIN_VIEW_GET, a2, 2);
    sink += (verin_get_prop_lit(h, x, "ok", 2) == VERIN_TRUE) + verin_unbox_i32(verin_get_prop_lit(h, y, "value", 5));
  }
  double dt = now_ns() - t0;
  assert(sink == 78 * N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const ogM = measureCode(readFileSync(join(OG_DIR, "json-pointer/index.js"), "utf8"));
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "json-pointer",
      name: "json-pointer",
      upstream_repo: "manuelstofer/json-pointer",
      upstream_url: "https://github.com/manuelstofer/json-pointer",
      license: "MIT",
      category: "parser",
      og_lang: "JavaScript",
      og_sloc: ogM.sloc,
      st_sloc: stM.sloc,
      og_cc: ogM.cc,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Fixes leaf-segment prototype pollution in OG set() (`/__proto__`); provides pure immutable set().",
      notes: "RFC 6901 JSON Pointer parser, compiler, lookup, and immutable setter.",
      st_path: "corpus/ports/json-pointer.verin",
      og_path: "corpus/og-sources/json-pointer/index.js",
    });
    recordBenchmark(db, { slug: "json-pointer", workload: "2x nested RFC 6901 get", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`json-pointer  SLOC ${ogM.sloc}->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  // === 3. csv-rfc4180 ===
  {
    const csv = 'name,age,note,active\nAlice,30,"hello, ""world""",true\nBob,42,"line1\nline2",false\n';
    const ogRows = ogCsvParse.parse(csv);
    const s = loadWasm("csv-rfc4180", {}, "safe");
    const f = loadWasm("csv-rfc4180", {}, "fast");
    const stRows = s.live.view("parse", csv, false);
    assert.deepEqual(stRows, ogRows);
    assert.equal(s.live.view("stringify", stRows, true), ogCsvStr.stringify(ogRows));
    // Bug fix check: OG turns "user42" into NaN when typed=true; Verin keeps "user42"!
    const typedRows = s.live.view("parse", "user42,3.14,true\n", true);
    assert.deepEqual(typedRows, [["user42", 3.14, true]]);
    assert.ok(Number.isNaN(ogCsvParse.parse("user42,3.14,true\n", { typed: true })[0][0]));

    const ogUs = bench(() => ogCsvParse.parse(csv), 50_000);
    const wasmSafeUs = bench(() => s.live.view("parse", csv, false), 3_000);
    const wasmFastUs = bench(() => f.live.view("parse", csv, false), 3_000);
    const nat = compileAndBenchNative("csv-rfc4180", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  const char* raw = "name,age,note,active\\nAlice,30,\\"hello, \\"\\"world\\"\\"\\",true\\nBob,42,\\"line1\\nline2\\",false\\n";
  VerinVal src = verin_promote(h, verin_str_lit(h, raw, (uint32_t)strlen(raw)));
  VerinVal args[2] = { src, VERIN_FALSE };
  VerinVal r0 = verin_machine_eval_view(m, VERIN_VIEW_PARSE, args, 2);
  assert(verin_val_len(r0) == 3);
  for (int i = 0; i < 1000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_PARSE, args, 2); }
  const int N = 100000;
  double t0 = now_ns();
  int sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink += verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_PARSE, args, 2)); }
  double dt = now_ns() - t0;
  assert(sink == 3 * N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const ogSrc = readFileSync(join(OG_DIR, "csv-rfc4180/parse.js"), "utf8") + "\n" + readFileSync(join(OG_DIR, "csv-rfc4180/stringify.js"), "utf8");
    const ogM = measureCode(ogSrc);
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "csv-rfc4180",
      name: "csv-rfc4180",
      upstream_repo: "vanillaes/csv",
      upstream_url: "https://github.com/vanillaes/csv",
      license: "MIT",
      category: "format",
      og_lang: "JavaScript",
      og_sloc: ogM.sloc,
      st_sloc: stM.sloc,
      og_cc: ogM.cc,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Fixes unanchored float regex in OG inferType() that corrupted alphanumeric strings like 'user42' into NaN.",
      notes: "RFC 4180 CSV finite-state parser and serializer with quoted fields, doubled quotes, and typed mode.",
      st_path: "corpus/ports/csv-rfc4180.verin",
      og_path: "corpus/og-sources/csv-rfc4180/parse.js",
    });
    recordBenchmark(db, { slug: "csv-rfc4180", workload: "parse 3-row quoted CSV", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`csv-rfc4180   SLOC ${ogM.sloc}->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  // === 4. ms ===
  {
    const s = loadWasm("ms", {}, "safe");
    const f = loadWasm("ms", {}, "fast");
    for (const sample of ["2 days", "1.5h", "500ms", "-3m", "10s", "1y"]) {
      assert.equal(s.live.view("parse", sample).ms, ogMs.parse(sample));
    }
    assert.equal(s.live.view("format", 60000, false), ogMs.format(60000));
    assert.equal(s.live.view("format", 172800000, true), ogMs.format(172800000, { long: true }));

    const ogUs = bench(() => { ogMs.parse("2 days"); ogMs.format(172800000, { long: true }); }, 100_000);
    const wasmSafeUs = bench(() => { s.live.view("parse", "2 days"); s.live.view("format", 172800000, true); }, 8_000);
    const wasmFastUs = bench(() => { f.live.view("parse", "2 days"); f.live.view("format", 172800000, true); }, 8_000);
    const nat = compileAndBenchNative("ms", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  VerinVal d = verin_promote(h, verin_str_lit(h, "2 days", 6));
  VerinVal pa[1] = { d };
  VerinVal fa[2] = { verin_box_f64(172800000.0), VERIN_TRUE };
  VerinVal p0 = verin_machine_eval_view(m, VERIN_VIEW_PARSE, pa, 1);
  assert(verin_unbox_f64(verin_get_prop_lit(h, p0, "ms", 2)) == 172800000.0);
  VerinVal f0 = verin_machine_eval_view(m, VERIN_VIEW_FORMAT, fa, 2);
  assert(verin_val_len(f0) == 6);
  for (int i = 0; i < 2000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_PARSE, pa, 1); verin_machine_eval_view(m, VERIN_VIEW_FORMAT, fa, 2); }
  const int N = 300000;
  double t0 = now_ns();
  int sink = 0;
  for (int i = 0; i < N; i++) {
    verin_rt_reset_step(h);
    VerinVal a = verin_machine_eval_view(m, VERIN_VIEW_PARSE, pa, 1);
    VerinVal b = verin_machine_eval_view(m, VERIN_VIEW_FORMAT, fa, 2);
    sink += (verin_get_prop_lit(h, a, "ok", 2) == VERIN_TRUE) + verin_val_len(b);
  }
  double dt = now_ns() - t0;
  assert(sink == 7 * N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const ogM = measureCode(readFileSync(join(OG_DIR, "ms/index.ts"), "utf8"));
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "ms",
      name: "ms",
      upstream_repo: "vercel/ms",
      upstream_url: "https://github.com/vercel/ms",
      license: "MIT",
      category: "parser",
      og_lang: "TypeScript",
      og_sloc: ogM.sloc,
      st_sloc: stM.sloc,
      og_cc: ogM.cc,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Replaces RegExp with zero-regex linear scanner and structured {ok, ms} error reporting.",
      notes: "Human-readable duration parser and short/long formatter.",
      st_path: "corpus/ports/ms.verin",
      og_path: "corpus/og-sources/ms/index.ts",
    });
    recordBenchmark(db, { slug: "ms", workload: "parse + format(long)", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`ms            SLOC ${ogM.sloc}->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  // === 5. nats-protocol ===
  {
    const wireStr = "MSG orders.created 42 reply.1 11\r\nhello world\r\nPING\r\n";
    const wireBytes = new TextEncoder().encode(wireStr);
    const ogEvs: any[] = [];
    const ogP = new ogNats.Parser({ push: (e: any) => ogEvs.push(e) });
    ogP.parse(wireBytes);
    assert.equal(ogEvs.length, 2);
    assert.equal(ogEvs[0].kind, ogNats.Kind.MSG);
    assert.equal(ogEvs[1].kind, ogNats.Kind.PING);

    const s = loadWasm("nats-protocol", { max_payload: 65536 }, "safe");
    const f = loadWasm("nats-protocol", { max_payload: 65536 }, "fast");
    const step1 = s.live.step({ name: "feed", args: [wireStr] });
    assert.equal(step1.emits.length, 2);
    assert.equal(step1.emits[0].port, "msg");
    assert.deepEqual(step1.emits[0].args, ["orders.created", 42, "reply.1", "hello world", -1]);
    assert.equal(step1.emits[1].port, "ping");

    // Verify arbitrary chunk fragmentation parity
    const frag = loadWasm("nats-protocol", { max_payload: 65536 }, "safe").live;
    let fragMsgs = 0;
    for (let i = 0; i < wireStr.length; i += 3) {
      const r = frag.step({ name: "feed", args: [wireStr.slice(i, i + 3)] });
      fragMsgs += r.emits.length;
    }
    assert.equal(fragMsgs, 2);

    let ogCnt = 0;
    const ogBenchP = new ogNats.Parser({ push: () => { ogCnt++; } });
    const ogUs = bench(() => ogBenchP.parse(wireBytes), 100_000);
    const wasmSafeUs = bench(() => s.live.step({ name: "feed", args: [wireStr] }), 6_000);
    const wasmFastUs = bench(() => f.live.stepFast("feed", [wireStr]), 10_000);
    const nat = compileAndBenchNative("nats-protocol", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_set_input_max_payload(m, verin_box_f64(65536.0));
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  const char* raw = "MSG orders.created 42 reply.1 11\\r\\nhello world\\r\\nPING\\r\\n";
  VerinVal chunk = verin_promote(h, verin_str_lit(h, raw, (uint32_t)strlen(raw)));
  VerinVal args[1] = { chunk };
  assert(verin_machine_step_fast(m, VERIN_EVENT_FEED, args, 1) == 1);
  assert(h->emits.len == 2);
  for (int i = 0; i < 2000; i++) verin_machine_step_fast(m, VERIN_EVENT_FEED, args, 1);
  const int N = 250000;
  double t0 = now_ns();
  int emitted = 0;
  for (int i = 0; i < N; i++) { verin_machine_step_fast(m, VERIN_EVENT_FEED, args, 1); emitted += (int)h->emits.len; }
  double dt = now_ns() - t0;
  assert(emitted == 2 * N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const ogM = measureCode(readFileSync(join(OG_DIR, "nats-protocol/parser.ts"), "utf8"));
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "nats-protocol",
      name: "nats-protocol",
      upstream_repo: "nats-io/nats.js",
      upstream_url: "https://github.com/nats-io/nats.js",
      license: "Apache-2.0",
      category: "protocol",
      og_lang: "TypeScript",
      og_sloc: ogM.sloc,
      st_sloc: stM.sloc,
      og_cc: ogM.cc,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Enforces configurable max_payload DoS invariant and strict trailing CRLF verification; compresses 756-line 35-state switch into compact statechart.",
      notes: "Incremental streaming NATS wire protocol parser statechart (INFO/PING/PONG/+OK/-ERR/MSG/HMSG).",
      st_path: "corpus/ports/nats-protocol.verin",
      og_path: "corpus/og-sources/nats-protocol/parser.ts",
    });
    recordBenchmark(db, { slug: "nats-protocol", workload: "parse MSG+PING frames", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`nats-protocol SLOC ${ogM.sloc}->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  generateCorpusReport();
  console.log("\nBatch 2 complete: 5 libraries verified, benchmarked, and saved to corpus/benchmarks.sqlite!");
} finally {
  db.close();
  rmSync(TMP, { recursive: true, force: true });
}
