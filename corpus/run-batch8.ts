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
const TMP = mkdtempSync(join(tmpdir(), "ss-batch8-"));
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
writeFileSync(
  join(TMP, "irc-message.cjs"),
  readFileSync(join(OG_DIR, "irc-parser/index.js"), "utf8")
    .replace("var through = require('through2')", "var through = { obj: () => ({}) }")
    .replace("var parsePrefix = require('irc-prefix-parser')", "var parsePrefix = (x) => x")
    .replace("var iso8601 = require('iso8601-convert')", "var iso8601 = { toDate: (x) => new Date(x) }"),
);
writeFileSync(join(TMP, "syslog-parse.cjs"), readFileSync(join(OG_DIR, "syslog-rfc5424/parse.js"), "utf8"));
writeFileSync(join(TMP, "bloomfilter.mjs"), readFileSync(join(OG_DIR, "bloom-filter/bloomfilter.js"), "utf8"));
writeFileSync(join(TMP, "ringbuffer.cjs"), readFileSync(join(OG_DIR, "ring-buffer/index.js"), "utf8"));
writeFileSync(join(TMP, "jsonrpc.cjs"), readFileSync(join(OG_DIR, "jsonrpc2/jsonrpc.js"), "utf8"));

const ogIrc = require(join(TMP, "irc-message.cjs"));
const ogSyslog = require(join(TMP, "syslog-parse.cjs"));
const { BloomFilter: OgBloom } = await import(join(TMP, "bloomfilter.mjs"));
const OgRingBuffer = require(join(TMP, "ringbuffer.cjs"));
const ogJsonRpc = require(join(TMP, "jsonrpc.cjs"));

const db = openCorpusDb();

try {
  // === 1. irc-parser ===
  {
    const line = "@badge-info=;color=#FF0000;display-name=Alice :alice!u@host.irc PRIVMSG #general :hello world!";
    const ogOut = ogIrc.parse(line);
    const s = loadWasm("irc-parser", {}, "safe");
    const f = loadWasm("irc-parser", {}, "fast");
    const stOut = s.live.view("parse", line);
    assert.equal(stOut.ok, true);
    assert.equal(stOut.command, ogOut.command);
    assert.equal(stOut.prefix, ogOut.prefix);
    assert.deepEqual(stOut.params, ogOut.params);
    assert.equal(stOut.tags.color, "#FF0000");

    const ogUs = bench(() => ogIrc.parse(line), 80_000);
    const wasmSafeUs = bench(() => s.live.view("parse", line), 5_000);
    const wasmFastUs = bench(() => f.live.view("parse", line), 5_000);
    const nat = compileAndBenchNative("irc-parser", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  const char* raw = "@badge-info=;color=#FF0000;display-name=Alice :alice!u@host.irc PRIVMSG #general :hello world!";
  VerinVal ln = verin_promote(h, verin_str_lit(h, raw, (uint32_t)strlen(raw)));
  VerinVal args[1] = { ln };
  VerinVal r0 = verin_machine_eval_view(m, VERIN_VIEW_PARSE, args, 1);
  assert(verin_get_prop_lit(h, r0, "ok", 2) == VERIN_TRUE);
  for (int i = 0; i < 1000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_PARSE, args, 1); }
  const int N = 150000;
  double t0 = now_ns();
  int sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); VerinVal r = verin_machine_eval_view(m, VERIN_VIEW_PARSE, args, 1); sink += verin_val_len(verin_get_prop_lit(h, r, "params", 6)); }
  double dt = now_ns() - t0;
  assert(sink == 2 * N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const ogM = measureCode(readFileSync(join(OG_DIR, "irc-parser/index.js"), "utf8"));
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "irc-parser",
      name: "irc-parser",
      upstream_repo: "sigkell/irc-message",
      upstream_url: "https://github.com/sigkell/irc-message",
      license: "MIT",
      category: "protocol",
      og_lang: "JavaScript",
      og_sloc: ogM.sloc,
      st_sloc: stM.sloc,
      og_cc: ogM.cc,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Adds IRCv3.2 tag unescaping (\\:, \\s, \\\\, \\r, \\n) and prototype-safe tag map insertion.",
      notes: "RFC 1459 / IRCv3.2 message parser with tags, prefix, command, params, and trailing text.",
      st_path: "corpus/ports/irc-parser.verin",
      og_path: "corpus/og-sources/irc-parser/index.js",
    });
    recordBenchmark(db, { slug: "irc-parser", workload: "parse IRCv3 PRIVMSG+tags", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`irc-parser    SLOC ${ogM.sloc}->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  // === 2. syslog-rfc5424 ===
  {
    const logLine = '<165>1 2026-11-27T00:15:00Z host01 appd 4812 ID47 [meta env="prod" region="us"] Service started cleanly';
    const ogOut = ogSyslog.parse(logLine);
    const s = loadWasm("syslog-rfc5424", {}, "safe");
    const f = loadWasm("syslog-rfc5424", {}, "fast");
    const stOut = s.live.view("parse", logLine);
    assert.equal(stOut.ok, true);
    assert.equal(stOut.pri, 165);
    assert.equal(stOut.facility, 20);
    assert.equal(stOut.severity, 5);
    assert.equal(stOut.host, ogOut.host);
    assert.equal(stOut.app, ogOut.appName);
    assert.equal(stOut.structured_data.meta.env, "prod");
    assert.equal(stOut.message, "Service started cleanly");

    const ogUs = bench(() => ogSyslog.parse(logLine), 40_000);
    const wasmSafeUs = bench(() => s.live.view("parse", logLine), 4_000);
    const wasmFastUs = bench(() => f.live.view("parse", logLine), 4_000);
    const nat = compileAndBenchNative("syslog-rfc5424", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  const char* raw = "<165>1 2026-11-27T00:15:00Z host01 appd 4812 ID47 [meta env=\\"prod\\" region=\\"us\\"] Service started cleanly";
  VerinVal ln = verin_promote(h, verin_str_lit(h, raw, (uint32_t)strlen(raw)));
  VerinVal args[1] = { ln };
  VerinVal r0 = verin_machine_eval_view(m, VERIN_VIEW_PARSE, args, 1);
  assert(verin_unbox_i32(verin_get_prop_lit(h, r0, "pri", 3)) == 165);
  for (int i = 0; i < 1000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_PARSE, args, 1); }
  const int N = 150000;
  double t0 = now_ns();
  int sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); VerinVal r = verin_machine_eval_view(m, VERIN_VIEW_PARSE, args, 1); sink += verin_unbox_i32(verin_get_prop_lit(h, r, "facility", 8)); }
  double dt = now_ns() - t0;
  assert(sink == 20 * N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const ogM = measureCode(readFileSync(join(OG_DIR, "syslog-rfc5424/parse.js"), "utf8"));
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "syslog-rfc5424",
      name: "syslog-rfc5424",
      upstream_repo: "squeeks/glossy",
      upstream_url: "https://github.com/squeeks/glossy",
      license: "MIT",
      category: "protocol",
      og_lang: "JavaScript",
      og_sloc: ogM.sloc,
      st_sloc: stM.sloc,
      og_cc: ogM.cc,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Strict PRI 0..191 bounds validation and zero-RegExp linear RFC 5424 header + structured-data parser.",
      notes: "RFC 5424 Syslog frame parser extracting PRI, facility, severity, header fields, structured data, and message.",
      st_path: "corpus/ports/syslog-rfc5424.verin",
      og_path: "corpus/og-sources/syslog-rfc5424/parse.js",
    });
    recordBenchmark(db, { slug: "syslog-rfc5424", workload: "parse RFC 5424 syslog+SD", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`syslog-5424   SLOC ${ogM.sloc}->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  // === 3. bloom-filter ===
  {
    const ogBf = new OgBloom(256, 4);
    const s = loadWasm("bloom-filter", { num_bits: 256, num_hashes: 4 }, "safe");
    const f = loadWasm("bloom-filter", { num_bits: 256, num_hashes: 4 }, "fast");
    for (const k of ["alpha", "beta", "gamma", "delta"]) {
      ogBf.add(k);
      s.live.step({ name: "add", args: [k] });
      f.live.stepFast("add", [k]);
    }
    assert.equal(s.live.view("might_contain", "alpha"), true);
    assert.equal(s.live.view("might_contain", "gamma"), true);
    assert.equal(s.live.view("might_contain", "definitely_not_inserted_xyz"), false);

    const ogUs = bench(() => { ogBf.test("alpha"); ogBf.test("missing_key"); }, 150_000);
    const wasmSafeUs = bench(() => { s.live.view("might_contain", "alpha"); s.live.view("might_contain", "missing_key"); }, 3_000);
    const wasmFastUs = bench(() => { f.live.view("might_contain", "alpha"); f.live.view("might_contain", "missing_key"); }, 3_000);
    const nat = compileAndBenchNative("bloom-filter", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_set_input_num_bits(m, verin_box_f64(256.0));
  verin_machine_set_input_num_hashes(m, verin_box_f64(4.0));
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  const char* ks[] = {"alpha", "beta", "gamma", "delta"};
  for (int i = 0; i < 4; i++) { VerinVal a[1] = { verin_promote(h, verin_str_lit(h, ks[i], (uint32_t)strlen(ks[i]))) }; verin_machine_step_fast(m, VERIN_EVENT_ADD, a, 1); }
  VerinVal hit = verin_promote(h, verin_str_lit(h, "alpha", 5));
  VerinVal miss = verin_promote(h, verin_str_lit(h, "missing_key", 11));
  VerinVal ha[1] = { hit }, ma[1] = { miss };
  assert(verin_machine_eval_view(m, VERIN_VIEW_MIGHT_CONTAIN, ha, 1) == VERIN_TRUE);
  assert(verin_machine_eval_view(m, VERIN_VIEW_MIGHT_CONTAIN, ma, 1) == VERIN_FALSE);
  for (int i = 0; i < 1000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_MIGHT_CONTAIN, ha, 1); verin_machine_eval_view(m, VERIN_VIEW_MIGHT_CONTAIN, ma, 1); }
  const int N = 150000;
  double t0 = now_ns();
  int sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink += (verin_machine_eval_view(m, VERIN_VIEW_MIGHT_CONTAIN, ha, 1) == VERIN_TRUE) + (verin_machine_eval_view(m, VERIN_VIEW_MIGHT_CONTAIN, ma, 1) == VERIN_FALSE); }
  double dt = now_ns() - t0;
  assert(sink == 2 * N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const ogM = measureCode(readFileSync(join(OG_DIR, "bloom-filter/bloomfilter.js"), "utf8"));
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "bloom-filter",
      name: "bloom-filter",
      upstream_repo: "jasondavies/bloomfilter.js",
      upstream_url: "https://github.com/jasondavies/bloomfilter.js",
      license: "BSD-3-Clause",
      category: "cache",
      og_lang: "JavaScript",
      og_sloc: ogM.sloc,
      st_sloc: stM.sloc,
      og_cc: ogM.cc,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Durable JSON-snapshottable Bloom filter with Kirsch-Mitzenmacher double hashing and formal bit/hash invariants.",
      notes: "Double-hashing Bloom filter statechart powered by hardware math.bxor/band/bor/bshl intrinsics.",
      st_path: "corpus/ports/bloom-filter.verin",
      og_path: "corpus/og-sources/bloom-filter/bloomfilter.js",
    });
    recordBenchmark(db, { slug: "bloom-filter", workload: "hit + miss membership test", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`bloom-filter  SLOC ${ogM.sloc}->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  // === 4. ring-buffer ===
  {
    const ogRb = new OgRingBuffer(16);
    const s = loadWasm("ring-buffer", { capacity: 16 }, "safe");
    const f = loadWasm("ring-buffer", { capacity: 16 }, "fast");
    s.live.step({ name: "enq", args: [10] });
    s.live.step({ name: "enq", args: [20] });
    assert.equal(s.live.view("peek"), 10);
    assert.equal(s.live.step({ name: "deq", args: [] }).emits[0].args[0], 10);
    assert.equal(s.live.step({ name: "deq", args: [] }).emits[0].args[0], 20);
    assert.equal(s.live.view("is_empty"), true);

    const ogUs = bench((i) => { ogRb.enq(i); ogRb.deq(); }, 200_000);
    const wasmSafeUs = bench((i) => { s.live.step({ name: "enq", args: [i] }); s.live.step({ name: "deq", args: [] }); }, 10_000);
    const wasmFastUs = bench((i) => { f.live.stepFast("enq", [i]); f.live.stepFast("deq"); }, 20_000);
    const nat = compileAndBenchNative("ring-buffer", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_set_input_capacity(m, verin_box_f64(16.0));
  verin_machine_start(m);
  for (int i = 0; i < 2000; i++) { VerinVal a[1] = { verin_box_f64((double)i) }; verin_machine_step_fast(m, VERIN_EVENT_ENQ, a, 1); verin_machine_step_fast(m, VERIN_EVENT_DEQ, NULL, 0); }
  const int N = 500000;
  double t0 = now_ns();
  int ok = 0;
  for (int i = 0; i < N; i++) { VerinVal a[1] = { verin_box_f64((double)i) }; ok += verin_machine_step_fast(m, VERIN_EVENT_ENQ, a, 1); ok += verin_machine_step_fast(m, VERIN_EVENT_DEQ, NULL, 0); }
  double dt = now_ns() - t0;
  assert(ok == 2 * N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const ogM = measureCode(readFileSync(join(OG_DIR, "ring-buffer/index.js"), "utf8"));
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "ring-buffer",
      name: "ring-buffer",
      upstream_repo: "janogonzalez/ringbufferjs",
      upstream_url: "https://github.com/janogonzalez/ringbufferjs",
      license: "MIT",
      category: "cache",
      og_lang: "JavaScript",
      og_sloc: ogM.sloc,
      st_sloc: stM.sloc,
      og_cc: ogM.cc,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Formally proves 0 <= size <= capacity and 0 <= head < capacity at every transition; emits evicted(old) cleanly instead of throwing on empty.",
      notes: "Fixed-capacity circular ring buffer statechart with eviction notification.",
      st_path: "corpus/ports/ring-buffer.verin",
      og_path: "corpus/og-sources/ring-buffer/index.js",
    });
    recordBenchmark(db, { slug: "ring-buffer", workload: "enq + deq cycle (cap=16)", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`ring-buffer   SLOC ${ogM.sloc}->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  // === 5. jsonrpc2 ===
  {
    const reqJson = '{"jsonrpc":"2.0","id":7,"method":"math.add","params":[10,20]}';
    const ogOut = ogJsonRpc.parse(reqJson);
    const s = loadWasm("jsonrpc2", {}, "safe");
    const f = loadWasm("jsonrpc2", {}, "fast");
    const stOut = s.live.view("parse", reqJson);
    assert.equal(stOut.type, ogOut.type);
    assert.equal(stOut.payload.method, "math.add");
    assert.equal(s.live.view("parse", '{"jsonrpc":"2.0","method":"ping"}').type, "notification");
    assert.equal(s.live.view("parse", '{"jsonrpc":"1.0","id":1,"method":"x"}').type, "invalid");
    assert.equal(s.live.view("parse", '[{"jsonrpc":"2.0","id":1,"method":"a"},{"jsonrpc":"2.0","method":"b"}]').type, "batch");

    const ogUs = bench(() => ogJsonRpc.parse(reqJson), 100_000);
    const wasmSafeUs = bench(() => s.live.view("parse", reqJson), 6_000);
    const wasmFastUs = bench(() => f.live.view("parse", reqJson), 6_000);
    const nat = compileAndBenchNative("jsonrpc2", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  const char* raw = "{\\"jsonrpc\\":\\"2.0\\",\\"id\\":7,\\"method\\":\\"math.add\\",\\"params\\":[10,20]}";
  VerinVal j = verin_promote(h, verin_str_lit(h, raw, (uint32_t)strlen(raw)));
  VerinVal args[1] = { j };
  VerinVal r0 = verin_machine_eval_view(m, VERIN_VIEW_PARSE, args, 1);
  assert(verin_val_len(verin_get_prop_lit(h, r0, "type", 4)) == 7);
  for (int i = 0; i < 1000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_PARSE, args, 1); }
  const int N = 150000;
  double t0 = now_ns();
  int sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); VerinVal r = verin_machine_eval_view(m, VERIN_VIEW_PARSE, args, 1); sink += verin_val_len(verin_get_prop_lit(h, r, "type", 4)); }
  double dt = now_ns() - t0;
  assert(sink == 7 * N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const ogM = measureCode(readFileSync(join(OG_DIR, "jsonrpc2/jsonrpc.js"), "utf8"));
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "jsonrpc2",
      name: "jsonrpc2",
      upstream_repo: "teambition/jsonrpc-lite",
      upstream_url: "https://github.com/teambition/jsonrpc-lite",
      license: "MIT",
      category: "protocol",
      og_lang: "JavaScript",
      og_sloc: ogM.sloc,
      st_sloc: stM.sloc,
      og_cc: ogM.cc,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Strict RFC JSON-RPC 2.0 classification rejecting empty batches, mixed request/response fields, and non-2.0 versions in 62 SLOC vs 280+.",
      notes: "JSON-RPC 2.0 request/notification/response/error/batch parser and builder.",
      st_path: "corpus/ports/jsonrpc2.verin",
      og_path: "corpus/og-sources/jsonrpc2/jsonrpc.js",
    });
    recordBenchmark(db, { slug: "jsonrpc2", workload: "parse+validate RPC request", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`jsonrpc2      SLOC ${ogM.sloc}->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  generateCorpusReport();
  console.log("\nBatch 8 complete: 5 libraries verified, benchmarked, and saved to corpus/benchmarks.sqlite!");
} finally {
  db.close();
  rmSync(TMP, { recursive: true, force: true });
}
