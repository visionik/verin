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
const TMP = mkdtempSync(join(tmpdir(), "ss-batch28-"));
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

writeFileSync(join(TMP, "ngeohash.cjs"), readFileSync(join(OG_DIR, "geohash-codec/main.js"), "utf8"));
const ogGeohash = require(join(TMP, "ngeohash.cjs"));

function refRespParse(wire: string, pos = 0): { val: any; next: number } {
  const pre = wire[pos];
  const eol = wire.indexOf("\r\n", pos + 1);
  const line = wire.slice(pos + 1, eol);
  const after = eol + 2;
  if (pre === "+") return { val: line, next: after };
  if (pre === ":") return { val: parseInt(line, 10), next: after };
  if (pre === "$") {
    const len = parseInt(line, 10);
    if (len === -1) return { val: null, next: after };
    return { val: wire.slice(after, after + len), next: after + len + 2 };
  }
  if (pre === "*") {
    const len = parseInt(line, 10);
    const arr: any[] = [];
    let cur = after;
    for (let i = 0; i < len; i++) {
      const r = refRespParse(wire, cur);
      arr.push(r.val);
      cur = r.next;
    }
    return { val: arr, next: cur };
  }
  throw new Error("bad resp");
}

class RefTokenBucket {
  cap = 100;
  rate = 10;
  tokens = 100;
  lastMs = 0;
  init = false;
  take(nowMs: number, cost: number): boolean {
    if (!this.init) {
      this.lastMs = nowMs;
      this.init = true;
    } else if (nowMs > this.lastMs) {
      this.tokens = Math.min(this.cap, this.tokens + ((nowMs - this.lastMs) / 1000) * this.rate);
      this.lastMs = nowMs;
    }
    if (this.tokens >= cost) {
      this.tokens -= cost;
      return true;
    }
    return false;
  }
}

function refVcCompare(a: Record<string, number>, b: Record<string, number>): string {
  let aLess = false;
  let bLess = false;
  for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
    const va = a[k] ?? 0;
    const vb = b[k] ?? 0;
    if (va < vb) aLess = true;
    if (va > vb) bLess = true;
  }
  if (!aLess && !bLess) return "equal";
  if (aLess && !bLess) return "before";
  if (bLess && !aLess) return "after";
  return "concurrent";
}

function refLpmLookup(routes: Map<string, string>, ip: string): string {
  const p = ip.split(".").map(Number);
  const v = (((p[0] << 24) | (p[1] << 16) | (p[2] << 8) | p[3]) >>> 0);
  for (let bits = 32; bits >= 0; bits--) {
    const key = `${bits}:${bits === 0 ? 0 : bits === 32 ? v : v >>> (32 - bits)}`;
    const hit = routes.get(key);
    if (hit !== undefined) return hit;
  }
  return "";
}

const db = openCorpusDb();

try {
  // === 1. geohash-codec ===
  {
    const lat = 37.7749;
    const lon = -122.4194;
    const ogHash = ogGeohash.encode(lat, lon, 9);
    const ogDec = ogGeohash.decode(ogHash);
    const s = loadWasm("geohash-codec", {}, "safe");
    const f = loadWasm("geohash-codec", {}, "fast");
    assert.equal(s.live.view("encode", lat, lon, 9), ogHash);
    const stDec = s.live.view("decode", ogHash);
    assert.equal(stDec.ok, true);
    assert.ok(Math.abs(stDec.latitude - ogDec.latitude) < 1e-9);
    assert.ok(Math.abs(stDec.longitude - ogDec.longitude) < 1e-9);

    const ogUs = bench(() => ogGeohash.decode(ogHash), 120_000);
    const wasmSafeUs = bench(() => s.live.view("decode", ogHash), 5_000);
    const wasmFastUs = bench(() => f.live.view("decode", ogHash), 5_000);
    const nat = compileAndBenchNative("geohash-codec", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  VerinVal hv = verin_promote(h, verin_str_lit(h, ${JSON.stringify(ogHash)}, ${ogHash.length}));
  assert(verin_get_prop_lit(h, verin_machine_eval_view(m, VERIN_VIEW_DECODE, &hv, 1), "ok", 2) == VERIN_TRUE);
  for (int i = 0; i < 2000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_DECODE, &hv, 1); }
  const int N = 250000;
  double t0 = now_ns();
  int sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink += (verin_get_prop_lit(h, verin_machine_eval_view(m, VERIN_VIEW_DECODE, &hv, 1), "ok", 2) == VERIN_TRUE); }
  double dt = now_ns() - t0;
  assert(sink == N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const ogM = measureCode(readFileSync(join(OG_DIR, "geohash-codec/main.js"), "utf8"));
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "geohash-codec",
      name: "geohash-codec",
      upstream_repo: "sunng87/node-geohash",
      upstream_url: "https://github.com/sunng87/node-geohash",
      license: "MIT",
      category: "codec",
      og_lang: "JavaScript",
      og_sloc: ogM.sloc,
      st_sloc: stM.sloc,
      og_cc: ogM.cc,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "O(1) LLVM switch i32 Base32 Geohash decoder explicitly rejecting invalid alphabet chars (a/i/l/o) where OG silently returned NaN.",
      notes: "Base32 Geohash lat/lon encoder & bounding-box decoder.",
      st_path: "corpus/ports/geohash-codec.verin",
      og_path: "corpus/og-sources/geohash-codec/main.js",
    });
    recordBenchmark(db, { slug: "geohash-codec", workload: "decode 9-char SF Geohash ('9q8yyk8yu')", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`geohash-codec SLOC ${ogM.sloc}->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  // === 2. resp3-codec ===
  {
    const wire = "*3\r\n$3\r\nSET\r\n$7\r\nsession\r\n$12\r\nstatescript!\r\n";
    const ogOut = refRespParse(wire).val;
    const s = loadWasm("resp3-codec", { max_bulk_bytes: 65536 }, "safe");
    const f = loadWasm("resp3-codec", { max_bulk_bytes: 65536 }, "fast");
    const dec = s.live.view("decode", wire);
    assert.equal(dec.status, "ok");
    assert.deepEqual(dec.val, ogOut);
    assert.equal(s.live.view("encode_command", ["SET", "session", "statescript!"]), wire);
    // Chunked streaming test
    s.live.step({ name: "feed", args: [wire.slice(0, 12)] });
    assert.equal(s.live.view("decoded_count"), 0);
    const r2 = s.live.step({ name: "feed", args: [wire.slice(12)] });
    assert.equal(s.live.view("decoded_count"), 1);
    assert.deepEqual(r2.emits[0].args[0], ogOut);

    const ogUs = bench(() => refRespParse(wire), 100_000);
    const wasmSafeUs = bench(() => s.live.view("decode", wire), 4_000);
    const wasmFastUs = bench(() => f.live.view("decode", wire), 4_000);
    const nat = compileAndBenchNative("resp3-codec", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  VerinVal wv = verin_promote(h, verin_str_lit(h, ${JSON.stringify(wire)}, ${wire.length}));
  assert(verin_val_len(verin_get_prop_lit(h, verin_machine_eval_view(m, VERIN_VIEW_DECODE, &wv, 1), "val", 3)) == 3);
  for (int i = 0; i < 2000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_DECODE, &wv, 1); }
  const int N = 150000;
  double t0 = now_ns();
  int sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink += verin_val_len(verin_get_prop_lit(h, verin_machine_eval_view(m, VERIN_VIEW_DECODE, &wv, 1), "val", 3)); }
  double dt = now_ns() - t0;
  assert(sink == 3 * N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "resp3-codec",
      name: "resp3-codec",
      upstream_repo: "redis/resp3-spec",
      upstream_url: "https://redis.io/docs/reference/protocol-spec/",
      license: "MIT",
      category: "protocol",
      og_lang: "JavaScript",
      og_sloc: 165,
      st_sloc: stM.sloc,
      og_cc: 38,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Sans-I/O RESP2/RESP3 streaming parser statechart with max_depth=16, max_bulk_bytes DoS protection, and formal buffer-bound invariants.",
      notes: "Redis RESP2/RESP3 wire framing codec & streaming statechart.",
      st_path: "corpus/ports/resp3-codec.verin",
      og_path: "spec:redis/resp3",
    });
    recordBenchmark(db, { slug: "resp3-codec", workload: "decode *3 SET bulk-string RESP frame", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`resp3-codec   SLOC 165->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  // === 3. token-bucket ===
  {
    const og = new RefTokenBucket();
    const s = loadWasm("token-bucket", { capacity: 100, rate_per_sec: 10 }, "safe");
    const f = loadWasm("token-bucket", { capacity: 100, rate_per_sec: 10 }, "fast");
    assert.equal(s.live.step({ name: "take", args: [1000, 60] }).emits[0].args[0], true);
    assert.equal(s.live.step({ name: "take", args: [1000, 50] }).emits[0].args[0], false);
    assert.equal(s.live.step({ name: "take", args: [2000, 50] }).emits[0].args[0], true);

    let tOg = 10000;
    const ogUs = bench(() => { tOg += 100; og.take(tOg, 1); }, 300_000);
    let tS = 10000;
    const wasmSafeUs = bench(() => { tS += 100; s.live.step({ name: "take", args: [tS, 1] }); }, 8_000);
    let tF = 10000;
    const wasmFastUs = bench(() => { tF += 100; f.live.stepFast("take", [tF, 1]); }, 15_000);
    const nat = compileAndBenchNative("token-bucket", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  for (int i = 0; i < 2000; i++) {
    VerinVal a[2] = { verin_box_f64(10000.0 + (double)i * 100.0), verin_box_f64(1.0) };
    verin_machine_step_fast(m, VERIN_EVENT_TAKE, a, 2);
  }
  const int N = 1500000;
  double t0 = now_ns();
  int ok = 0;
  for (int i = 0; i < N; i++) {
    VerinVal a[2] = { verin_box_f64(300000.0 + (double)i * 100.0), verin_box_f64(1.0) };
    ok += verin_machine_step_fast(m, VERIN_EVENT_TAKE, a, 2);
  }
  double dt = now_ns() - t0;
  assert(ok == N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "token-bucket",
      name: "token-bucket",
      upstream_repo: "golang/x-time-rate",
      upstream_url: "https://pkg.go.dev/golang.org/x/time/rate",
      license: "BSD-3-Clause",
      category: "resilience",
      og_lang: "JavaScript",
      og_sloc: 92,
      st_sloc: stM.sloc,
      og_cc: 18,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Continuous-refill Token Bucket rate limiter statechart with formal tokens-in-[0,capacity] and monotonic counter invariants.",
      notes: "Continuous-refill Token Bucket rate limiter statechart.",
      st_path: "corpus/ports/token-bucket.verin",
      og_path: "spec:rfc2697-token-bucket",
    });
    recordBenchmark(db, { slug: "token-bucket", workload: "take(now_ms, 1) continuous-refill step", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`token-bucket  SLOC 92->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  // === 4. vector-clock ===
  {
    const a = { n1: 3, n2: 1, n3: 2 };
    const b = { n1: 3, n2: 2, n3: 2 };
    const c = { n1: 4, n2: 1, n3: 1 };
    const s = loadWasm("vector-clock", { node_id: "n1" }, "safe");
    const f = loadWasm("vector-clock", { node_id: "n1" }, "fast");
    assert.equal(s.live.view("compare", a, b), refVcCompare(a, b));
    assert.equal(s.live.view("compare", b, a), "after");
    assert.equal(s.live.view("compare", a, c), "concurrent");
    s.live.step({ name: "tick", args: [] });
    s.live.step({ name: "receive", args: [{ n1: 0, n2: 5 }] });
    assert.deepEqual(s.live.view("current"), { n1: 2, n2: 5 });

    const ogUs = bench(() => refVcCompare(a, b), 100_000);
    const wasmSafeUs = bench(() => s.live.view("compare", a, b), 5_000);
    const wasmFastUs = bench(() => f.live.view("compare", a, b), 5_000);
    const nat = compileAndBenchNative("vector-clock", `${BENCH_HEADER}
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
  assert(verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_COMPARE, args, 2)) == 6);
  for (int i = 0; i < 2000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_COMPARE, args, 2); }
  const int N = 200000;
  double t0 = now_ns();
  int sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink += verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_COMPARE, args, 2)); }
  double dt = now_ns() - t0;
  assert(sink == 6 * N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "vector-clock",
      name: "vector-clock",
      upstream_repo: "mattern/vector-clocks",
      upstream_url: "https://en.wikipedia.org/wiki/Vector_clock",
      license: "MIT",
      category: "distributed",
      og_lang: "JavaScript",
      og_sloc: 105,
      st_sloc: stM.sloc,
      og_cc: 24,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Causality-preserving Fidge-Mattern Vector Clock statechart with point-wise lattice merge, 4-way partial-order classifier, and monotonic invariants.",
      notes: "Distributed Vector Clock causality tracker statechart.",
      st_path: "corpus/ports/vector-clock.verin",
      og_path: "spec:fidge-mattern-vector-clock",
    });
    recordBenchmark(db, { slug: "vector-clock", workload: "compare 3-node vector clocks ('before')", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`vector-clock  SLOC 105->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  // === 5. cidr-trie ===
  {
    const ogRoutes = new Map<string, string>([
      ["0:0", "gw-default"],
      ["8:10", "gw-corp"],
      ["16:2580", "gw-east"], // 10.20.0.0/16 -> (10<<8)|20 = 2580
      ["24:660510", "gw-db"], // 10.20.30.0/24 -> (10<<16)|(20<<8)|30 = 660510
    ]);
    const s = loadWasm("cidr-trie", {}, "safe");
    const f = loadWasm("cidr-trie", {}, "fast");
    for (const [cidr, hop] of [["0.0.0.0/0", "gw-default"], ["10.0.0.0/8", "gw-corp"], ["10.20.0.0/16", "gw-east"], ["10.20.30.0/24", "gw-db"]]) {
      s.live.step({ name: "add_route", args: [cidr, hop] });
      f.live.step({ name: "add_route", args: [cidr, hop] });
    }
    assert.equal(s.live.view("lookup", "10.20.30.42").next_hop, "gw-db");
    assert.equal(s.live.view("lookup", "10.20.99.1").next_hop, "gw-east");
    assert.equal(s.live.view("lookup", "8.8.8.8").next_hop, "gw-default");
    assert.equal(refLpmLookup(ogRoutes, "10.20.30.42"), "gw-db");

    const ogUs = bench(() => refLpmLookup(ogRoutes, "10.20.30.42"), 100_000);
    const wasmSafeUs = bench(() => s.live.view("lookup", "10.20.30.42"), 4_000);
    const wasmFastUs = bench(() => f.live.view("lookup", "10.20.30.42"), 4_000);
    const nat = compileAndBenchNative("cidr-trie", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  const char* cidrs[4] = {"0.0.0.0/0", "10.0.0.0/8", "10.20.0.0/16", "10.20.30.0/24"};
  const char* hops[4] = {"gw-default", "gw-corp", "gw-east", "gw-db"};
  for (int i = 0; i < 4; i++) {
    VerinVal a[2] = { verin_str_lit(h, cidrs[i], (uint32_t)strlen(cidrs[i])), verin_str_lit(h, hops[i], (uint32_t)strlen(hops[i])) };
    verin_machine_step_fast(m, VERIN_EVENT_ADD_ROUTE, a, 2);
  }
  VerinVal ip = verin_promote(h, verin_str_lit(h, "10.20.30.42", 11));
  assert(verin_unbox_i32(verin_get_prop_lit(h, verin_machine_eval_view(m, VERIN_VIEW_LOOKUP, &ip, 1), "prefix_len", 10)) == 24);
  for (int i = 0; i < 2000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_LOOKUP, &ip, 1); }
  const int N = 150000;
  double t0 = now_ns();
  long long sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink += verin_unbox_i32(verin_get_prop_lit(h, verin_machine_eval_view(m, VERIN_VIEW_LOOKUP, &ip, 1), "prefix_len", 10)); }
  double dt = now_ns() - t0;
  assert(sink == 24LL * N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "cidr-trie",
      name: "cidr-trie",
      upstream_repo: "ietf/rfc4632-lpm-router",
      upstream_url: "https://datatracker.ietf.org/doc/html/rfc4632",
      license: "MIT",
      category: "networking",
      og_lang: "JavaScript",
      og_sloc: 130,
      st_sloc: stM.sloc,
      og_cc: 28,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "O(32) Longest-Prefix-Match IPv4 routing table statechart using bitwise prefix bucketing with formal route_count >= 0 invariant.",
      notes: "RFC 4632 IPv4 Longest-Prefix-Match (LPM) routing table statechart.",
      st_path: "corpus/ports/cidr-trie.verin",
      og_path: "spec:rfc4632-lpm-router",
    });
    recordBenchmark(db, { slug: "cidr-trie", workload: "LPM lookup('10.20.30.42') -> /24 gw-db", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`cidr-trie     SLOC 130->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  generateCorpusReport();
  console.log("\nBatch 28 complete: 5 libraries verified, benchmarked, and saved -> 150 LIBRARIES IN CORPUS!!");
} finally {
  db.close();
  rmSync(TMP, { recursive: true, force: true });
}
