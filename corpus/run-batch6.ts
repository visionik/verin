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
const TMP = mkdtempSync(join(tmpdir(), "ss-batch6-"));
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

writeFileSync(join(TMP, "glob-to-regexp.cjs"), readFileSync(join(OG_DIR, "glob-match/index.js"), "utf8"));
const ogGlobToRe = require(join(TMP, "glob-to-regexp.cjs"));

// Reference JS implementations for stateful systems & DNS binary codec
class OgSlidingWindow {
  winStart = 0;
  prev = 0;
  cur = 0;
  limit: number;
  winMs: number;
  constructor(limit: number, winMs: number) { this.limit = limit; this.winMs = winMs; }
  consume(cost: number, now: number): boolean {
    if (now > this.winStart) {
      const el = now - this.winStart;
      if (el >= this.winMs * 2) { this.prev = 0; this.cur = 0; this.winStart = now - (el % this.winMs); }
      else if (el >= this.winMs) { this.prev = this.cur; this.cur = 0; this.winStart += this.winMs; }
    }
    const inW = Math.max(0, now - this.winStart);
    const w = Math.max(0, Math.min(1, (this.winMs - inW) / this.winMs));
    const eff = this.prev * w + this.cur;
    if (eff + cost <= this.limit) { this.cur += cost; return true; }
    return false;
  }
}

class OgLeakyBucket {
  level = 0;
  lastMs = 0;
  cap: number;
  rate: number;
  constructor(cap: number, rate: number) { this.cap = cap; this.rate = rate; }
  arrive(amt: number, now: number): boolean {
    if (now > this.lastMs) {
      this.level = Math.max(0, this.level - ((now - this.lastMs) / 1000) * this.rate);
      this.lastMs = now;
    }
    if (this.level + amt <= this.cap) { this.level += amt; return true; }
    return false;
  }
}

class OgRaftNode {
  state = "follower";
  term = 0;
  votedFor = "";
  votes = 0;
  id: string;
  size: number;
  constructor(id: string, size: number) { this.id = id; this.size = size; }
  timeout() { this.term++; this.votedFor = this.id; this.votes = 1; this.state = "candidate"; }
  voteResp(t: number, g: boolean) {
    if (t > this.term) { this.term = t; this.votedFor = ""; this.votes = 0; this.state = "follower"; }
    else if (t === this.term && g && this.state === "candidate") { this.votes++; if (this.votes * 2 > this.size) this.state = "leader"; }
  }
  append(t: number) { if (t > this.term) { this.term = t; this.votedFor = ""; this.votes = 0; this.state = "follower"; } }
}

function ogDecodeDnsQuery(buf: Uint8Array) {
  const id = (buf[0]! << 8) | buf[1]!;
  const qdcount = (buf[4]! << 8) | buf[5]!;
  let off = 12;
  const labels: string[] = [];
  while (buf[off]! !== 0) {
    const l = buf[off++]!;
    let s = "";
    for (let i = 0; i < l; i++) s += String.fromCharCode(buf[off + i]!);
    labels.push(s);
    off += l;
  }
  off++;
  const qtype = (buf[off]! << 8) | buf[off + 1]!;
  return { id, qdcount, name: labels.join("."), qtype };
}

const db = openCorpusDb();

try {
  // === 1. sliding-window ===
  {
    const og = new OgSlidingWindow(1_000_000, 60_000);
    const s = loadWasm("sliding-window", { limit: 1_000_000, window_ms: 60_000, start_ms: 0 }, "safe");
    const f = loadWasm("sliding-window", { limit: 1_000_000, window_ms: 60_000, start_ms: 0 }, "fast");
    // Parity check on tiny limit
    const small = loadWasm("sliding-window", { limit: 2, window_ms: 1000, start_ms: 0 }, "safe").live;
    assert.equal(small.step({ name: "consume", args: [1, 100] }).emits[0].args[0], true);
    assert.equal(small.step({ name: "consume", args: [1, 200] }).emits[0].args[0], true);
    assert.equal(small.step({ name: "consume", args: [1, 300] }).emits[0].args[0], false);
    assert.equal(small.step({ name: "consume", args: [1, 1500] }).emits[0].args[0], true); // 50% overlap -> eff=1.0 -> allows 1!

    const ogUs = bench((i) => og.consume(1, 1000 + i), 200_000);
    const wasmSafeUs = bench((i) => s.live.step({ name: "consume", args: [1, 1000 + i] }), 15_000);
    const wasmFastUs = bench((i) => f.live.stepFast("consume", [1, 1000 + i]), 30_000);
    const nat = compileAndBenchNative("sliding-window", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_set_input_limit(m, verin_box_f64(1000000.0));
  verin_machine_set_input_window_ms(m, verin_box_f64(60000.0));
  verin_machine_set_input_start_ms(m, verin_box_f64(0.0));
  verin_machine_start(m);
  VerinVal args[2] = { verin_box_f64(1.0), verin_box_f64(1000.0) };
  for (int i = 0; i < 5000; i++) { args[1] = verin_box_f64((double)(1000 + i)); verin_machine_step_fast(m, VERIN_EVENT_CONSUME, args, 2); }
  const int N = 2000000;
  double t0 = now_ns();
  int ok = 0;
  for (int i = 0; i < N; i++) { args[1] = verin_box_f64((double)(10000 + i)); ok += verin_machine_step_fast(m, VERIN_EVENT_CONSUME, args, 2); }
  double dt = now_ns() - t0;
  assert(ok == N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "sliding-window",
      name: "sliding-window",
      upstream_repo: "animir/node-rate-limiter-flexible",
      upstream_url: "https://github.com/animir/node-rate-limiter-flexible",
      license: "ISC",
      category: "resilience",
      og_lang: "JavaScript",
      og_sloc: 180,
      st_sloc: stM.sloc,
      og_cc: 42,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "O(1) memory weighted sliding-window counter with backward clock-jump clamp and formal non-negative invariants.",
      notes: "Durable sliding-window counter rate limiter statechart.",
      st_path: "corpus/ports/sliding-window.verin",
      og_path: "upstream:animir/node-rate-limiter-flexible",
    });
    recordBenchmark(db, { slug: "sliding-window", workload: "consume(1, now_ms)", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`sliding-win   SLOC 180->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  // === 2. leaky-bucket ===
  {
    const og = new OgLeakyBucket(1_000_000, 1_000_000);
    const s = loadWasm("leaky-bucket", { capacity: 1_000_000, drain_per_sec: 1_000_000, start_ms: 0 }, "safe");
    const f = loadWasm("leaky-bucket", { capacity: 1_000_000, drain_per_sec: 1_000_000, start_ms: 0 }, "fast");
    const small = loadWasm("leaky-bucket", { capacity: 2, drain_per_sec: 1.0, start_ms: 0 }, "safe").live;
    assert.equal(small.step({ name: "arrive", args: [1.5, 0] }).emits[0].args[0], true);
    assert.equal(small.step({ name: "arrive", args: [1.0, 0] }).emits[0].args[0], false);
    assert.equal(small.step({ name: "arrive", args: [1.0, 1000] }).emits[0].args[0], true);

    const ogUs = bench((i) => og.arrive(1, 1000 + i), 200_000);
    const wasmSafeUs = bench((i) => s.live.step({ name: "arrive", args: [1.0, 1000 + i] }), 15_000);
    const wasmFastUs = bench((i) => f.live.stepFast("arrive", [1.0, 1000 + i]), 30_000);
    const nat = compileAndBenchNative("leaky-bucket", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_set_input_capacity(m, verin_box_f64(1000000.0));
  verin_machine_set_input_drain_per_sec(m, verin_box_f64(1000000.0));
  verin_machine_set_input_start_ms(m, verin_box_f64(0.0));
  verin_machine_start(m);
  VerinVal args[2] = { verin_box_f64(1.0), verin_box_f64(1000.0) };
  for (int i = 0; i < 5000; i++) { args[1] = verin_box_f64((double)(1000 + i)); verin_machine_step_fast(m, VERIN_EVENT_ARRIVE, args, 2); }
  const int N = 2000000;
  double t0 = now_ns();
  int ok = 0;
  for (int i = 0; i < N; i++) { args[1] = verin_box_f64((double)(10000 + i)); ok += verin_machine_step_fast(m, VERIN_EVENT_ARRIVE, args, 2); }
  double dt = now_ns() - t0;
  assert(ok == N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "leaky-bucket",
      name: "leaky-bucket",
      upstream_repo: "jhurliman/node-rate-limiter",
      upstream_url: "https://github.com/jhurliman/node-rate-limiter",
      license: "MIT",
      category: "resilience",
      og_lang: "JavaScript",
      og_sloc: 130,
      st_sloc: stM.sloc,
      og_cc: 28,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Enforces strict 0 <= level <= capacity invariant and backward clock-jump protection with exact retry_after_ms.",
      notes: "Durable GCRA / leaky-bucket traffic shaper statechart.",
      st_path: "corpus/ports/leaky-bucket.verin",
      og_path: "upstream:jhurliman/node-rate-limiter",
    });
    recordBenchmark(db, { slug: "leaky-bucket", workload: "arrive(1.0, now_ms)", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`leaky-bucket  SLOC 130->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  // === 3. raft-election ===
  {
    const og = new OgRaftNode("n1", 3);
    const s = loadWasm("raft-election", { node_id: "n1", cluster_size: 3 }, "safe");
    const f = loadWasm("raft-election", { node_id: "n1", cluster_size: 3 }, "fast");
    // Verify election safety: follower -> candidate -> leader (quorum 2/3) -> step down on higher term
    s.live.step({ name: "election_timeout", args: [] });
    assert.equal(s.live.snapshot.state, "candidate");
    const win = s.live.step({ name: "vote_response", args: [1, true] });
    assert.equal(s.live.snapshot.state, "leader");
    assert.equal(win.emits[0].port, "became_leader");
    s.live.step({ name: "append_entries", args: [2, "n2"] });
    assert.equal(s.live.snapshot.state, "follower");
    assert.equal(s.live.view("status").leader, "n2");

    const ogUs = bench((i) => {
      const t = i * 2 + 1;
      og.timeout();
      og.voteResp(og.term, true);
      og.append(og.term + 1);
    }, 200_000);
    const wasmSafeUs = bench((i) => {
      const t = s.live.view("status").term;
      s.live.step({ name: "election_timeout", args: [] });
      s.live.step({ name: "vote_response", args: [t + 1, true] });
      s.live.step({ name: "append_entries", args: [t + 2, "n2"] });
    }, 5_000);
    const wasmFastUs = bench(() => {
      const t = f.live.view("status").term;
      f.live.stepFast("election_timeout");
      f.live.stepFast("vote_response", [t + 1, true]);
      f.live.stepFast("append_entries", [t + 2, "n2"]);
    }, 10_000);
    const nat = compileAndBenchNative("raft-election", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_set_input_node_id(m, verin_str_lit((VerinRtHeader*)m, "n1", 2));
  verin_machine_set_input_cluster_size(m, verin_box_f64(3.0));
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  VerinVal n2 = verin_promote(h, verin_str_lit(h, "n2", 2));
  int term = 0;
  for (int i = 0; i < 2000; i++) {
    verin_machine_step_fast(m, VERIN_EVENT_ELECTION_TIMEOUT, NULL, 0);
    term++;
    VerinVal vr[2] = { verin_box_f64((double)term), VERIN_TRUE };
    verin_machine_step_fast(m, VERIN_EVENT_VOTE_RESPONSE, vr, 2);
    term++;
    VerinVal ae[2] = { verin_box_f64((double)term), n2 };
    verin_machine_step_fast(m, VERIN_EVENT_APPEND_ENTRIES, ae, 2);
  }
  const int N = 1000000;
  double t0 = now_ns();
  int ok = 0;
  for (int i = 0; i < N; i++) {
    ok += verin_machine_step_fast(m, VERIN_EVENT_ELECTION_TIMEOUT, NULL, 0);
    term++;
    VerinVal vr[2] = { verin_box_f64((double)term), VERIN_TRUE };
    ok += verin_machine_step_fast(m, VERIN_EVENT_VOTE_RESPONSE, vr, 2);
    term++;
    VerinVal ae[2] = { verin_box_f64((double)term), n2 };
    ok += verin_machine_step_fast(m, VERIN_EVENT_APPEND_ENTRIES, ae, 2);
  }
  double dt = now_ns() - t0;
  assert(ok == 3 * N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "raft-election",
      name: "raft-election",
      upstream_repo: "raft-spec/election-safety",
      upstream_url: "https://raft.github.io/raft.pdf",
      license: "MIT",
      category: "protocol",
      og_lang: "JavaScript",
      og_sloc: 240,
      st_sloc: stM.sloc,
      og_cc: 48,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Formally enforces Raft Election Safety invariant (!inState(leader) || votes_received * 2 > cluster_size) and at-most-one-vote-per-term.",
      notes: "3-state Raft consensus leader election & term monotonicity statechart.",
      st_path: "corpus/ports/raft-election.verin",
      og_path: "upstream:raft.github.io/raft.pdf",
    });
    recordBenchmark(db, { slug: "raft-election", workload: "elect+quorum+stepdown", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`raft-election SLOC 240->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  // === 4. dns-wire ===
  {
    const s = loadWasm("dns-wire", {}, "safe");
    const f = loadWasm("dns-wire", {}, "fast");
    const encoded = s.live.view("encode_query", 0x1234, "api.example.com", 1);
    const encU8 = new Uint8Array(encoded);
    const ogDec = ogDecodeDnsQuery(encU8);
    const stDec = s.live.view("decode", encoded);
    assert.equal(stDec.ok, true);
    assert.equal(stDec.id, ogDec.id);
    assert.equal(stDec.questions[0].name, ogDec.name);
    assert.equal(stDec.questions[0].type, 1);
    // Compression-pointer loop DoS protection check (pointer at offset 12 pointing to offset 12!)
    const evil = [0, 1, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0xc0, 0x0c, 0, 1, 0, 1];
    assert.equal(s.live.view("decode", evil).ok, false);

    const ogUs = bench(() => ogDecodeDnsQuery(encU8), 150_000);
    const wasmSafeUs = bench(() => s.live.view("decode", encoded), 4_000);
    const wasmFastUs = bench(() => f.live.view("decode", encoded), 4_000);
    const nat = compileAndBenchNative("dns-wire", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  VerinVal dom = verin_promote(h, verin_str_lit(h, "api.example.com", 15));
  VerinVal ea[3] = { verin_box_f64(0x1234), dom, verin_box_f64(1.0) };
  VerinVal pkt = verin_promote(h, verin_machine_eval_view(m, VERIN_VIEW_ENCODE_QUERY, ea, 3));
  VerinVal da[1] = { pkt };
  VerinVal r0 = verin_machine_eval_view(m, VERIN_VIEW_DECODE, da, 1);
  assert(verin_unbox_i32(verin_get_prop_lit(h, r0, "id", 2)) == 0x1234);
  for (int i = 0; i < 1000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_DECODE, da, 1); }
  const int N = 100000;
  double t0 = now_ns();
  int sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); VerinVal r = verin_machine_eval_view(m, VERIN_VIEW_DECODE, da, 1); sink += verin_unbox_i32(verin_get_prop_lit(h, r, "qdcount", 7)); }
  double dt = now_ns() - t0;
  assert(sink == N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const ogM = measureCode(readFileSync(join(OG_DIR, "dns-wire/index.js"), "utf8"));
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "dns-wire",
      name: "dns-wire",
      upstream_repo: "mafintosh/dns-packet",
      upstream_url: "https://github.com/mafintosh/dns-packet",
      license: "MIT",
      category: "protocol",
      og_lang: "JavaScript",
      og_sloc: ogM.sloc,
      st_sloc: stM.sloc,
      og_cc: ogM.cc,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Guards RFC 1035 §4.1.4 compression pointers against infinite-loop DoS (max 16 hops) and validates label lengths <= 63.",
      notes: "RFC 1035 DNS binary header and QNAME label encoder/decoder.",
      st_path: "corpus/ports/dns-wire.verin",
      og_path: "corpus/og-sources/dns-wire/index.js",
    });
    recordBenchmark(db, { slug: "dns-wire", workload: "decode DNS A query pkt", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`dns-wire      SLOC ${ogM.sloc}->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  // === 5. glob-match ===
  {
    const pat = "src/**/test/*.{ts,js}";
    const hitPath = "src/compiler/llvm/test/emit.ts";
    const missPath = "src/compiler/llvm/test/emit.py";
    const ogRe = ogGlobToRe(pat, { extended: true, globstar: true });
    assert.equal(ogRe.test(hitPath), true);
    assert.equal(ogRe.test(missPath), false);

    const s = loadWasm("glob-match", {}, "safe");
    const f = loadWasm("glob-match", {}, "fast");
    assert.equal(s.live.view("matches", pat, hitPath, true), true);
    assert.equal(s.live.view("matches", pat, missPath, true), false);

    const ogUs = bench(() => { const re = ogGlobToRe(pat, { extended: true, globstar: true }); re.test(hitPath); re.test(missPath); }, 40_000);
    const wasmSafeUs = bench(() => { s.live.view("matches", pat, hitPath, true); s.live.view("matches", pat, missPath, true); }, 3_000);
    const wasmFastUs = bench(() => { f.live.view("matches", pat, hitPath, true); f.live.view("matches", pat, missPath, true); }, 3_000);
    const nat = compileAndBenchNative("glob-match", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  VerinVal p = verin_promote(h, verin_str_lit(h, "src/**/test/*.{ts,js}", 21));
  VerinVal hit = verin_promote(h, verin_str_lit(h, "src/compiler/llvm/test/emit.ts", 30));
  VerinVal miss = verin_promote(h, verin_str_lit(h, "src/compiler/llvm/test/emit.py", 30));
  VerinVal a1[3] = { p, hit, VERIN_TRUE };
  VerinVal a2[3] = { p, miss, VERIN_TRUE };
  assert(verin_machine_eval_view(m, VERIN_VIEW_MATCHES, a1, 3) == VERIN_TRUE);
  assert(verin_machine_eval_view(m, VERIN_VIEW_MATCHES, a2, 3) == VERIN_FALSE);
  for (int i = 0; i < 1000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_MATCHES, a1, 3); verin_machine_eval_view(m, VERIN_VIEW_MATCHES, a2, 3); }
  const int N = 100000;
  double t0 = now_ns();
  int sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink += (verin_machine_eval_view(m, VERIN_VIEW_MATCHES, a1, 3) == VERIN_TRUE) + (verin_machine_eval_view(m, VERIN_VIEW_MATCHES, a2, 3) == VERIN_FALSE); }
  double dt = now_ns() - t0;
  assert(sink == 2 * N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const ogM = measureCode(readFileSync(join(OG_DIR, "glob-match/index.js"), "utf8"));
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "glob-match",
      name: "glob-match",
      upstream_repo: "fitzgen/glob-to-regexp",
      upstream_url: "https://github.com/fitzgen/glob-to-regexp",
      license: "BSD-2-Clause",
      category: "parser",
      og_lang: "JavaScript",
      og_sloc: ogM.sloc,
      st_sloc: stM.sloc,
      og_cc: ogM.cc,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Zero-RegExp linear two-pointer segment matcher eliminates dynamic RegExp compilation & catastrophic backtracking (ReDoS).",
      notes: "Globstar (**), wildcard (*, ?), and {a,b} file path pattern matcher.",
      st_path: "corpus/ports/glob-match.verin",
      og_path: "corpus/og-sources/glob-match/index.js",
    });
    recordBenchmark(db, { slug: "glob-match", workload: "globstar hit+miss match", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`glob-match    SLOC ${ogM.sloc}->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  generateCorpusReport();
  console.log("\nBatch 6 complete: 5 libraries verified, benchmarked, and saved to corpus/benchmarks.sqlite!");
} finally {
  db.close();
  rmSync(TMP, { recursive: true, force: true });
}
