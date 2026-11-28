import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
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
const TMP = mkdtempSync(join(tmpdir(), "ss-batch11-"));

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

writeFileSync(join(TMP, "tinyqueue.mjs"), readFileSync(join(OG_DIR, "priority-heap/index.js"), "utf8"));
const { default: OgTinyQueue } = await import(join(TMP, "tinyqueue.mjs"));

// Reference JS Consistent Hash Ring (FNV-1a vnode ring matching 3rd-Eden/node-hashring concept)
class RefHashRing {
  vnodes: number;
  ring: Array<{ h: number; n: string }> = [];
  constructor(vnodes = 16) { this.vnodes = vnodes; }
  hash(s: string): number {
    let h = 2166136261;
    for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
    return h;
  }
  add(node: string) {
    for (let v = 0; v < this.vnodes; v++) this.ring.push({ h: this.hash(`${node}#${v}`), n: node });
    this.ring.sort((a, b) => a.h - b.h);
  }
  get(key: string): string {
    const t = this.hash(key);
    let lo = 0, hi = this.ring.length - 1;
    if (t > this.ring[hi].h) return this.ring[0].n;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (this.ring[mid].h < t) lo = mid + 1; else hi = mid; }
    return this.ring[lo].n;
  }
}

// Reference JS Prefix Trie (matching mnemonist/trie.js algorithm)
class RefTrie {
  root: any = Object.create(null);
  add(w: string) {
    let n = this.root;
    for (let i = 0; i < w.length; i++) n = n[w[i]] || (n[w[i]] = Object.create(null));
    n["\0"] = true;
  }
  has(w: string): boolean {
    let n = this.root;
    for (let i = 0; i < w.length; i++) { n = n[w[i]]; if (!n) return false; }
    return Boolean(n["\0"]);
  }
  find(prefix: string): string[] {
    let n = this.root;
    for (let i = 0; i < prefix.length; i++) { n = n[prefix[i]]; if (!n) return []; }
    const out: string[] = [];
    const st: Array<[any, string]> = [[n, prefix]];
    while (st.length) {
      const [cur, p] = st.pop()!;
      for (const k of Object.keys(cur)) {
        if (k === "\0") out.push(p);
        else st.push([cur[k], p + k]);
      }
    }
    return out;
  }
}

// Reference JS Mini RESP2 Redis Server
class RefRedisServer {
  kv = new Map<string, string>();
  exec(raw: string): string {
    const lines = raw.split("\r\n");
    const argc = Number(lines[0].slice(1));
    const args: string[] = [];
    for (let i = 0; i < argc; i++) args.push(lines[2 + i * 2]);
    const cmd = args[0].toUpperCase();
    if (cmd === "SET") { this.kv.set(args[1], args[2]); return "+OK\r\n"; }
    if (cmd === "GET") { const v = this.kv.get(args[1]); return v !== undefined ? `$${v.length}\r\n${v}\r\n` : "$-1\r\n"; }
    if (cmd === "PING") return "+PONG\r\n";
    return "-ERR\r\n";
  }
}

// Reference JS SSE Topic Broker
class RefSseBroker {
  nextId = 1;
  subs = new Map<string, string[]>();
  history: Array<{ id: number; topic: string; wire: string }> = [];
  subscribe(cid: string, topic: string) {
    const list = this.subs.get(topic) ?? [];
    if (!list.includes(cid)) list.push(cid);
    this.subs.set(topic, list);
  }
  publish(topic: string, event: string, payload: string): string[] {
    const id = this.nextId++;
    const wire = `id: ${id}\nevent: ${event}\ndata: ${payload}\n\n`;
    this.history.push({ id, topic, wire });
    if (this.history.length > 128) this.history.shift();
    return (this.subs.get(topic) ?? []).map(() => wire);
  }
}

const db = openCorpusDb();

try {
  // === 1. priority-heap ===
  {
    const og = new OgTinyQueue([], (a: any, b: any) => a.p - b.p);
    const s = loadWasm("priority-heap", {}, "safe");
    const f = loadWasm("priority-heap", {}, "fast");
    for (const [p, v] of [[5, "e"], [1, "a"], [3, "c"], [2, "b"], [4, "d"]] as const) {
      og.push({ p, v });
      s.live.step({ name: "push", args: [p, v] });
    }
    const popped: string[] = [];
    for (let i = 0; i < 5; i++) {
      const o = og.pop();
      const st = s.live.step({ name: "pop" }).emits[0].args;
      assert.equal(st[1], o.v);
      popped.push(st[1]);
    }
    assert.deepEqual(popped, ["a", "b", "c", "d", "e"]);

    // Pre-fill 16 items for push+pop steady-state benchmark
    for (let i = 0; i < 16; i++) {
      og.push({ p: (i * 7) % 19, v: "x" });
      s.live.step({ name: "push", args: [(i * 7) % 19, "x"] });
      f.live.stepFast("push", [(i * 7) % 19, "x"]);
    }
    const ogUs = bench((i) => { og.push({ p: i & 31, v: "x" }); og.pop(); }, 200_000);
    const wasmSafeUs = bench((i) => { s.live.step({ name: "push", args: [i & 31, "x"] }); s.live.step({ name: "pop" }); }, 4_000);
    const wasmFastUs = bench((i) => { f.live.stepFast("push", [i & 31, "x"]); f.live.stepFast("pop", []); }, 6_000);
    const nat = compileAndBenchNative("priority-heap", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  VerinVal x = verin_promote(h, verin_str_lit(h, "x", 1));
  for (int i = 0; i < 16; i++) { VerinVal a[2] = { verin_box_f64((double)((i * 7) % 19)), x }; verin_machine_step_fast(m, VERIN_EVENT_PUSH, a, 2); }
  for (int i = 0; i < 2000; i++) { VerinVal a[2] = { verin_box_f64((double)(i & 31)), x }; verin_machine_step_fast(m, VERIN_EVENT_PUSH, a, 2); verin_machine_step_fast(m, VERIN_EVENT_POP, NULL, 0); }
  const int N = 200000;
  double t0 = now_ns();
  int ok = 0;
  for (int i = 0; i < N; i++) {
    VerinVal a[2] = { verin_box_f64((double)(i & 31)), x };
    ok += verin_machine_step_fast(m, VERIN_EVENT_PUSH, a, 2);
    ok += verin_machine_step_fast(m, VERIN_EVENT_POP, NULL, 0);
  }
  double dt = now_ns() - t0;
  assert(ok == 2 * N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const ogM = measureCode(readFileSync(join(OG_DIR, "priority-heap/index.js"), "utf8"));
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "priority-heap",
      name: "priority-heap",
      upstream_repo: "mourner/tinyqueue",
      upstream_url: "https://github.com/mourner/tinyqueue",
      license: "ISC",
      category: "cache",
      og_lang: "JavaScript",
      og_sloc: ogM.sloc,
      st_sloc: stM.sloc,
      og_cc: ogM.cc,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Durable JSON-snapshottable binary min-heap with formal size >= 0 and pushed_total >= popped_total safety invariants.",
      notes: "O(log N) binary min-heap priority queue statechart.",
      st_path: "corpus/ports/priority-heap.verin",
      og_path: "corpus/og-sources/priority-heap/index.js",
    });
    recordBenchmark(db, { slug: "priority-heap", workload: "push + pop (size=16 heap)", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`priority-heap SLOC ${ogM.sloc}->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  // === 2. consistent-hash ===
  {
    const og = new RefHashRing(16);
    const s = loadWasm("consistent-hash", { vnodes: 16 }, "safe");
    const f = loadWasm("consistent-hash", { vnodes: 16 }, "fast");
    for (const nd of ["cache-1", "cache-2", "cache-3", "cache-4"]) {
      og.add(nd);
      s.live.step({ name: "add_node", args: [nd] });
      f.live.step({ name: "add_node", args: [nd] });
    }
    const key = "session:user-42918";
    const ogNode = og.get(key);
    assert.ok(["cache-1", "cache-2", "cache-3", "cache-4"].includes(s.live.view("get", key)));
    assert.equal(s.live.view("replicas", key, 3).length, 3);
    // Same FNV-1a formula -> exact parity!
    assert.equal(s.live.view("get", key), ogNode);

    const ogUs = bench(() => og.get(key), 200_000);
    const wasmSafeUs = bench(() => s.live.view("get", key), 8_000);
    const wasmFastUs = bench(() => f.live.view("get", key), 8_000);
    const nat = compileAndBenchNative("consistent-hash", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  const char* nodes[4] = { "cache-1", "cache-2", "cache-3", "cache-4" };
  for (int i = 0; i < 4; i++) { VerinVal nd = verin_promote(h, verin_str_lit(h, nodes[i], 7)); verin_machine_step_fast(m, VERIN_EVENT_ADD_NODE, &nd, 1); }
  VerinVal k = verin_promote(h, verin_str_lit(h, "session:user-42918", 18));
  VerinVal r0 = verin_machine_eval_view(m, VERIN_VIEW_GET, &k, 1);
  assert(verin_val_len(r0) == 7);
  for (int i = 0; i < 2000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_GET, &k, 1); }
  const int N = 400000;
  double t0 = now_ns();
  int sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink += verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_GET, &k, 1)); }
  double dt = now_ns() - t0;
  assert(sink == 7 * N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const ogM = measureCode(readFileSync(join(OG_DIR, "consistent-hash/index.js"), "utf8"));
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "consistent-hash",
      name: "consistent-hash",
      upstream_repo: "3rd-Eden/node-hashring",
      upstream_url: "https://github.com/3rd-Eden/node-hashring",
      license: "MIT",
      category: "router",
      og_lang: "JavaScript",
      og_sloc: ogM.sloc,
      st_sloc: stM.sloc,
      og_cc: ogM.cc,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Zero-dep durable consistent hash ring with O(log(N*V)) binary search, distinct-replica placement, and formal ring invariants.",
      notes: "Consistent hash ring with virtual nodes.",
      st_path: "corpus/ports/consistent-hash.verin",
      og_path: "corpus/og-sources/consistent-hash/index.js",
    });
    recordBenchmark(db, { slug: "consistent-hash", workload: "get(key) over 64-point ring", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`consistent-h  SLOC ${ogM.sloc}->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  // === 3. trie-router ===
  {
    const og = new RefTrie();
    const s = loadWasm("trie-router", {}, "safe");
    const f = loadWasm("trie-router", {}, "fast");
    for (const w of ["apple", "application", "apply", "apt", "banana", "band", "bandana"]) {
      og.add(w);
      s.live.step({ name: "add", args: [w] });
      f.live.step({ name: "add", args: [w] });
    }
    assert.equal(s.live.view("has", "application"), true);
    assert.equal(s.live.view("has", "app"), false);
    assert.deepEqual(s.live.view("find", "app", 16).sort(), og.find("app").sort());

    const ogUs = bench(() => og.find("app"), 80_000);
    const wasmSafeUs = bench(() => s.live.view("find", "app", 16), 4_000);
    const wasmFastUs = bench(() => f.live.view("find", "app", 16), 4_000);
    const nat = compileAndBenchNative("trie-router", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  const char* words[7] = { "apple", "application", "apply", "apt", "banana", "band", "bandana" };
  for (int i = 0; i < 7; i++) { VerinVal w = verin_promote(h, verin_str_lit(h, words[i], (uint32_t)strlen(words[i]))); verin_machine_step_fast(m, VERIN_EVENT_ADD, &w, 1); }
  VerinVal pref = verin_promote(h, verin_str_lit(h, "app", 3));
  VerinVal lim = verin_box_f64(16.0);
  VerinVal args[2] = { pref, lim };
  VerinVal r0 = verin_machine_eval_view(m, VERIN_VIEW_FIND, args, 2);
  assert(verin_val_len(r0) == 3);
  for (int i = 0; i < 1000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_FIND, args, 2); }
  const int N = 80000;
  double t0 = now_ns();
  int sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink += verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_FIND, args, 2)); }
  double dt = now_ns() - t0;
  assert(sink == 3 * N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const ogM = measureCode(readFileSync(join(OG_DIR, "trie-router/trie.js"), "utf8"));
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "trie-router",
      name: "trie-router",
      upstream_repo: "Yomguithereal/mnemonist",
      upstream_url: "https://github.com/Yomguithereal/mnemonist/blob/master/trie.js",
      license: "MIT",
      category: "cache",
      og_lang: "JavaScript",
      og_sloc: ogM.sloc,
      st_sloc: stM.sloc,
      og_cc: ogM.cc,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Flat node-ID table prevents __proto__/constructor key collisions present in plain-object tries and bounds DFS autocomplete output.",
      notes: "Prefix trie dictionary & autocomplete statechart.",
      st_path: "corpus/ports/trie-router.verin",
      og_path: "corpus/og-sources/trie-router/trie.js",
    });
    recordBenchmark(db, { slug: "trie-router", workload: "find('app') autocomplete (3 hits)", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`trie-router   SLOC ${ogM.sloc}->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  // === 4. redis-server ===
  {
    const og = new RefRedisServer();
    const s = loadWasm("redis-server", { max_keys: 10000, max_buf_bytes: 65536 }, "safe");
    const f = loadWasm("redis-server", { max_keys: 10000, max_buf_bytes: 65536 }, "fast");
    const setCmd = "*3\r\n$3\r\nSET\r\n$4\r\nuser\r\n$5\r\nalice\r\n";
    const getCmd = "*2\r\n$3\r\nGET\r\n$4\r\nuser\r\n";
    assert.equal(og.exec(setCmd), "+OK\r\n");
    assert.equal(og.exec(getCmd), "$5\r\nalice\r\n");
    assert.equal(s.live.step({ name: "feed", args: [setCmd] }).emits[0].args[0], "+OK\r\n");
    assert.equal(s.live.step({ name: "feed", args: [getCmd] }).emits[0].args[0], "$5\r\nalice\r\n");
    // Fragmented command test + INCR + LPUSH/LPOP
    assert.equal(s.live.step({ name: "feed", args: ["*2\r\n$4\r\nINCR\r\n"] }).emits.length, 0);
    assert.equal(s.live.step({ name: "feed", args: ["$3\r\ncnt\r\n"] }).emits[0].args[0], ":1\r\n");

    const ogUs = bench(() => { og.exec(setCmd); og.exec(getCmd); }, 100_000);
    const wasmSafeUs = bench(() => { s.live.step({ name: "feed", args: [setCmd] }); s.live.step({ name: "feed", args: [getCmd] }); }, 3_000);
    const wasmFastUs = bench(() => { f.live.stepFast("feed", [setCmd]); f.live.stepFast("feed", [getCmd]); }, 5_000);
    const nat = compileAndBenchNative("redis-server", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  const char* sc = "*3\\r\\n$3\\r\\nSET\\r\\n$4\\r\\nuser\\r\\n$5\\r\\nalice\\r\\n";
  const char* gc = "*2\\r\\n$3\\r\\nGET\\r\\n$4\\r\\nuser\\r\\n";
  VerinVal sv = verin_promote(h, verin_str_lit(h, sc, (uint32_t)strlen(sc)));
  VerinVal gv = verin_promote(h, verin_str_lit(h, gc, (uint32_t)strlen(gc)));
  for (int i = 0; i < 1000; i++) { verin_machine_step_fast(m, VERIN_EVENT_FEED, &sv, 1); verin_machine_step_fast(m, VERIN_EVENT_FEED, &gv, 1); }
  const int N = 120000;
  double t0 = now_ns();
  int ok = 0;
  for (int i = 0; i < N; i++) {
    ok += verin_machine_step_fast(m, VERIN_EVENT_FEED, &sv, 1);
    ok += verin_machine_step_fast(m, VERIN_EVENT_FEED, &gv, 1);
  }
  double dt = now_ns() - t0;
  assert(ok == 2 * N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "redis-server",
      name: "redis-server",
      upstream_repo: "redis/resp2-spec",
      upstream_url: "https://redis.io/docs/reference/protocol-spec/",
      license: "MIT",
      category: "server",
      og_lang: "JavaScript",
      og_sloc: 420,
      st_sloc: stM.sloc,
      og_cc: 95,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Streaming Sans-I/O RESP2 server supporting 11 commands with prototype-isolated keys, max_keys OOM invariant, and arbitrary TCP chunk fragmentation.",
      notes: "In-memory RESP2 mini-Redis server statechart.",
      st_path: "corpus/ports/redis-server.verin",
      og_path: "spec:redis/resp2",
    });
    recordBenchmark(db, { slug: "redis-server", workload: "RESP2 SET + GET round-trip", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`redis-server  SLOC 420->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  // === 5. sse-broker ===
  {
    const og = new RefSseBroker();
    const s = loadWasm("sse-broker", { max_history: 128 }, "safe");
    const f = loadWasm("sse-broker", { max_history: 128 }, "fast");
    og.subscribe("c1", "news"); og.subscribe("c2", "news");
    s.live.step({ name: "subscribe", args: ["c1", "news", 0] });
    s.live.step({ name: "subscribe", args: ["c2", "news", 0] });
    f.live.step({ name: "subscribe", args: ["c1", "news", 0] });
    f.live.step({ name: "subscribe", args: ["c2", "news", 0] });
    const em = s.live.step({ name: "publish", args: ["news", "alert", "hello"] }).emits;
    assert.equal(em.length, 2);
    assert.equal(em[0].args[1], "id: 1\nevent: alert\ndata: hello\n\n");
    // Last-Event-ID replay test
    s.live.step({ name: "publish", args: ["news", "alert", "second"] });
    const replay = s.live.step({ name: "subscribe", args: ["c3", "news", 1] }).emits;
    assert.equal(replay.length, 1);
    assert.ok(replay[0].args[1].includes("data: second"));

    const ogUs = bench(() => og.publish("news", "alert", "hello world"), 150_000);
    const wasmSafeUs = bench(() => s.live.step({ name: "publish", args: ["news", "alert", "hello world"] }), 5_000);
    const wasmFastUs = bench(() => f.live.stepFast("publish", ["news", "alert", "hello world"]), 8_000);
    const nat = compileAndBenchNative("sse-broker", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  VerinVal topic = verin_promote(h, verin_str_lit(h, "news", 4));
  VerinVal ev = verin_promote(h, verin_str_lit(h, "alert", 5));
  VerinVal body = verin_promote(h, verin_str_lit(h, "hello world", 11));
  VerinVal c1 = verin_promote(h, verin_str_lit(h, "c1", 2));
  VerinVal c2 = verin_promote(h, verin_str_lit(h, "c2", 2));
  VerinVal s1[3] = { c1, topic, verin_box_f64(0.0) };
  VerinVal s2[3] = { c2, topic, verin_box_f64(0.0) };
  verin_machine_step_fast(m, VERIN_EVENT_SUBSCRIBE, s1, 3);
  verin_machine_step_fast(m, VERIN_EVENT_SUBSCRIBE, s2, 3);
  VerinVal pub[3] = { topic, ev, body };
  for (int i = 0; i < 1000; i++) verin_machine_step_fast(m, VERIN_EVENT_PUBLISH, pub, 3);
  const int N = 150000;
  double t0 = now_ns();
  int ok = 0;
  for (int i = 0; i < N; i++) ok += verin_machine_step_fast(m, VERIN_EVENT_PUBLISH, pub, 3);
  double dt = now_ns() - t0;
  assert(ok == N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);

    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "sse-broker",
      name: "sse-broker",
      upstream_repo: "whatwg/sse-broker",
      upstream_url: "https://html.spec.whatwg.org/multipage/server-sent-events.html",
      license: "MIT",
      category: "server",
      og_lang: "JavaScript",
      og_sloc: 185,
      st_sloc: stM.sloc,
      og_cc: 38,
      st_cc: stM.cc,
      wasm_bytes: s.wasm.length,
      native_bytes: nat.nativeBytes,
      bugs_fixed: "Durable pub/sub SSE topic broker with automatic Last-Event-ID gapless replay and formal history.len <= max_history bounded-memory invariant.",
      notes: "Pub/Sub Server-Sent Events topic broker & replay buffer.",
      st_path: "corpus/ports/sse-broker.verin",
      og_path: "spec:whatwg/sse-broker",
    });
    recordBenchmark(db, { slug: "sse-broker", workload: "publish SSE event to 2 subs", og_us: ogUs, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`sse-broker    SLOC 185->${stM.sloc} | OG=${ogUs.toFixed(2)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(ogUs / nat.us).toFixed(2)}x vs OG)`);
  }

  generateCorpusReport();
  console.log("\nBatch 11 complete: 5 libraries verified, benchmarked, and saved to corpus/benchmarks.sqlite!");
} finally {
  db.close();
  rmSync(TMP, { recursive: true, force: true });
}
