import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { buildNativeBinary, compile, createLiveMachine, verifyWasm } from "../src/index.ts";
import {
  generateCorpusReport,
  measureCode,
  openCorpusDb,
  recordBenchmark,
  upsertLibrary,
} from "./db.ts";
import { runOrderSequence } from "./og-sources/scxml-order-machine/machine.js";
import { buildSynAck, classifyFlags, scoreBatch } from "./og-sources/tcp-flags-bitset/flags.js";

const ST_DIR = join(import.meta.dirname, "ports");
const OG_DIR = join(import.meta.dirname, "og-sources");
const TMP = mkdtempSync(join(tmpdir(), "verin-batch45-"));

const BENCH_HEADER = `#include "machine.h"
#include <assert.h>
#include <stdio.h>
#include <string.h>
#include <time.h>
static inline double now_ns(void) {
  struct timespec ts;
  clock_gettime(CLOCK_MONOTONIC, &ts);
  return (double)ts.tv_sec * 1e9 + (double)ts.tv_nsec;
}
`;

function bench(fn: () => unknown, iters = 10_000): number {
  const warmup = Math.min(300, Math.floor(iters / 10));
  for (let i = 0; i < warmup; i++) fn();
  const t0 = performance.now();
  for (let i = 0; i < iters; i++) fn();
  return ((performance.now() - t0) * 1000) / iters;
}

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

function loadWasm(slug: string, mode: "safe" | "fast" = "safe") {
  const src = readFileSync(join(ST_DIR, `${slug}.verin`), "utf8");
  const { wasm } = compile(src, { baseDir: ST_DIR, mode });
  const live = createLiveMachine(wasm, {}, { mode, recordJournal: false, fuelLimit: 50_000_000 });
  return { wasm, live, src };
}

const db = openCorpusDb();

try {
  // === 1. scxml-order-machine ===
  {
    const slug = "scxml-order-machine";
    const ogSrc = readFileSync(join(OG_DIR, slug, "machine.js"), "utf8");
    const stSrc = readFileSync(join(ST_DIR, `${slug}.verin`), "utf8");
    const safeComp = compile(stSrc, { baseDir: ST_DIR, mode: "safe" });
    const fastComp = compile(stSrc, { baseDir: ST_DIR, mode: "fast" });
    const verify = verifyWasm(safeComp.wasm, { maxStates: 1500 });
    assert.equal(verify.ok, true, `scxml-order-machine verifyWasm failed: ${JSON.stringify(verify)}`);

    const prices = [1200, 3500, 499];
    const ogRes = runOrderSequence(prices);

    const runWasmSeq = (wasm: Uint8Array, mode: "safe" | "fast") => {
      const m = createLiveMachine(wasm, {}, { mode, recordJournal: false, fuelLimit: 5_000_000 });
      for (const p of prices) m.step({ name: "add_item", args: [p] });
      m.step({ name: "checkout" });
      m.step({ name: "pay_fail" });
      m.step({ name: "hold" });
      m.step({ name: "resume" });
      m.step({ name: "pay_ok" });
      const snap = m.getSnapshot();
      return { state: snap.state, done: snap.done, ...(m.view("summary") as any) };
    };

    const safeRes = runWasmSeq(safeComp.wasm, "safe");
    const fastRes = runWasmSeq(fastComp.wasm, "fast");
    assert.deepEqual(safeRes, ogRes, "scxml-order-machine Safe WASM parity mismatch");
    assert.deepEqual(fastRes, ogRes, "scxml-order-machine Fast WASM parity mismatch");

    const ogUs = bench(() => runOrderSequence(prices), 50_000);
    const wasmSafeUs = bench(() => runWasmSeq(safeComp.wasm, "safe"), 500);
    const wasmFastUs = bench(() => runWasmSeq(fastComp.wasm, "fast"), 500);

    const { us: llvmUs, nativeBytes } = compileAndBenchNative(
      slug,
      BENCH_HEADER + `
static void run_one(void) {
  VerinMachine* m = verin_machine_new(5000000, 1);
  verin_machine_start(m);
  VerinVal p0 = verin_box_f64(1200.0);
  VerinVal p1 = verin_box_f64(3500.0);
  VerinVal p2 = verin_box_f64(499.0);
  verin_machine_step_fast(m, VERIN_EVENT_ADD_ITEM, &p0, 1);
  verin_machine_step_fast(m, VERIN_EVENT_ADD_ITEM, &p1, 1);
  verin_machine_step_fast(m, VERIN_EVENT_ADD_ITEM, &p2, 1);
  verin_machine_step_fast(m, VERIN_EVENT_CHECKOUT, NULL, 0);
  verin_machine_step_fast(m, VERIN_EVENT_PAY_FAIL, NULL, 0);
  verin_machine_step_fast(m, VERIN_EVENT_HOLD, NULL, 0);
  verin_machine_step_fast(m, VERIN_EVENT_RESUME, NULL, 0);
  verin_machine_step_fast(m, VERIN_EVENT_PAY_OK, NULL, 0);
  VerinVal s = verin_machine_eval_view(m, VERIN_VIEW_SUMMARY, NULL, 0);
  VerinVal rcpt = verin_get_prop_lit((VerinRtHeader*)m, s, "receipt", 7);
  assert(verin_unbox_i32(rcpt) == 5199);
  assert(((VerinRtHeader*)m)->done == 1);
  verin_machine_free(m);
}
int main(void) {
  for (int i = 0; i < 200; i++) run_one();
  const int N = 20000;
  double t0 = now_ns();
  for (int i = 0; i < N; i++) run_one();
  double dt = now_ns() - t0;
  printf("%.6f\\n", (dt / 1000.0) / N);
  return 0;
}
`,
    );

    const ogM = measureCode(ogSrc);
    const stM = measureCode(stSrc);
    upsertLibrary(db, {
      slug,
      name: "SCXML Order Fulfillment Statechart",
      upstream_repo: "w3c/scxml-checkout-ref",
      upstream_url: "https://www.w3.org/TR/scxml/",
      license: "MIT",
      category: "statecharts",
      og_lang: "JavaScript",
      og_sloc: ogM.sloc,
      st_sloc: stM.sloc,
      og_cc: ogM.cc,
      st_cc: stM.cc,
      wasm_bytes: safeComp.wasm.length,
      native_bytes: nativeBytes,
      bugs_fixed:
        "Enforces compile-time & BFS-verified safety invariant !(in(shipped) && !paid), deterministic FIFO internal raise queue, and automatic deep history restoration without manual state-string switching.",
      notes:
        "Verin v0.6.0 W3C SCXML compound states, deepHistory, eventless always, raise err.payment, dot-prefix on err.*, multi-event handlers, and compound final payload -> on done(total).",
      st_path: `corpus/ports/${slug}.verin`,
      og_path: `corpus/og-sources/${slug}/machine.js`,
    });
    recordBenchmark(db, {
      slug,
      workload: "8-step hierarchical checkout + raise err.* + deepHistory resume",
      og_us: ogUs,
      wasm_safe_us: wasmSafeUs,
      wasm_fast_us: wasmFastUs,
      llvm_us: llvmUs,
    });
    console.log(
      `[batch45] ${slug}: SLOC ${ogM.sloc}->${stM.sloc}, OG=${ogUs.toFixed(3)}us, WASM-safe=${wasmSafeUs.toFixed(3)}us, WASM-fast=${wasmFastUs.toFixed(3)}us, LLVM=${llvmUs.toFixed(3)}us`,
    );
  }

  // === 2. tcp-flags-bitset ===
  {
    const slug = "tcp-flags-bitset";
    const ogSrc = readFileSync(join(OG_DIR, slug, "flags.js"), "utf8");
    const stSrc = readFileSync(join(ST_DIR, `${slug}.verin`), "utf8");
    const safe = loadWasm(slug, "safe");
    const fast = loadWasm(slug, "fast");

    const sampleRaws = [0x02, 0x12, 0x10, 0x18, 0x11, 0x04, 0x00, 0x29, 0x03, 0x06, 0xd2, 0x50];
    for (const r of sampleRaws) {
      assert.deepEqual(safe.live.view("classify", r), classifyFlags(r), `Safe WASM classify(${r}) mismatch`);
      assert.deepEqual(fast.live.view("classify", r), classifyFlags(r), `Fast WASM classify(${r}) mismatch`);
    }
    assert.equal(safe.live.view("make_syn_ack", true), buildSynAck(true));
    assert.equal(fast.live.view("make_syn_ack", false), buildSynAck(false));
    assert.equal(safe.live.view("score", sampleRaws), scoreBatch(sampleRaws));
    assert.equal(fast.live.view("score", sampleRaws), scoreBatch(sampleRaws));

    const ogUs = bench(() => scoreBatch(sampleRaws), 100_000);
    const wasmSafeUs = bench(() => safe.live.view("score", sampleRaws), 10_000);
    const wasmFastUs = bench(() => fast.live.view("score", sampleRaws), 10_000);

    const { us: llvmUs, nativeBytes } = compileAndBenchNative(
      slug,
      BENCH_HEADER + `
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 0);
  verin_machine_start(m);
  const int raws[12] = {0x02, 0x12, 0x10, 0x18, 0x11, 0x04, 0x00, 0x29, 0x03, 0x06, 0xd2, 0x50};
  VerinVal lst = verin_list_new((VerinRtHeader*)m);
  for (int i = 0; i < 12; i++) verin_list_push((VerinRtHeader*)m, lst, verin_box_f64((double)raws[i]));
  lst = verin_promote((VerinRtHeader*)m, lst);
  VerinVal args[1] = { lst };
  VerinVal expected = verin_machine_eval_view(m, VERIN_VIEW_SCORE, args, 1);
  assert(verin_unbox_i32(expected) == ${scoreBatch(sampleRaws)});
  for (int i = 0; i < 2000; i++) verin_machine_eval_view(m, VERIN_VIEW_SCORE, args, 1);
  const int N = 200000;
  int sink = 0;
  double t0 = now_ns();
  for (int i = 0; i < N; i++) {
    sink += verin_unbox_i32(verin_machine_eval_view(m, VERIN_VIEW_SCORE, args, 1));
  }
  double dt = now_ns() - t0;
  if (sink == 0) return 2;
  verin_release_val(lst);
  verin_machine_free(m);
  printf("%.6f\\n", (dt / 1000.0) / N);
  return 0;
}
`,
    );

    const ogM = measureCode(ogSrc);
    const stM = measureCode(stSrc);
    upsertLibrary(db, {
      slug,
      name: "RFC 9293 TCP Control Flags (Packed Bitset)",
      upstream_repo: "ietf/rfc9293-tcp-flags",
      upstream_url: "https://datatracker.ietf.org/doc/html/rfc9293",
      license: "MIT",
      category: "networking",
      og_lang: "JavaScript",
      og_sloc: ogM.sloc,
      st_sloc: stM.sloc,
      og_cc: ogM.cc,
      st_cc: stM.cc,
      wasm_bytes: safe.wasm.length,
      native_bytes: nativeBytes,
      bugs_fixed:
        "Eliminates hand-rolled bit-shift masks with named packed bitset TcpFlags : u8 (auto-masked width, zero heap allocation, hardware bitfield ops, and Z3/Lean/TLA+ formal bitvector semantics).",
      notes:
        "Verin v0.6.0 named packed bitset TcpFlags : u8 with fromRaw(), .has(), .none(), .raw(), and coalesced multi-flag assignments.",
      st_path: `corpus/ports/${slug}.verin`,
      og_path: `corpus/og-sources/${slug}/flags.js`,
    });
    recordBenchmark(db, {
      slug,
      workload: "12-packet RFC 9293 TCP flag classification & scan detection",
      og_us: ogUs,
      wasm_safe_us: wasmSafeUs,
      wasm_fast_us: wasmFastUs,
      llvm_us: llvmUs,
    });
    console.log(
      `[batch45] ${slug}: SLOC ${ogM.sloc}->${stM.sloc}, OG=${ogUs.toFixed(3)}us, WASM-safe=${wasmSafeUs.toFixed(3)}us, WASM-fast=${wasmFastUs.toFixed(3)}us, LLVM=${llvmUs.toFixed(3)}us`,
    );
  }

  generateCorpusReport();
  console.log("[batch45] Updated corpus/benchmarks.sqlite and corpus/REPORT.md");
} finally {
  rmSync(TMP, { recursive: true, force: true });
}
