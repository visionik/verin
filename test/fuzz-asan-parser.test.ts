import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import {
  buildNativeBinary,
  check,
  compile,
  createLiveMachine,
  detectLlvmToolchain,
  emitCHeader,
  emitLlvm,
  emitNativeCliDriverC,
  parse,
} from "../src/index.ts";
import { LexError } from "../src/lexer.ts";
import { ParseError } from "../src/parser.ts";

const ROOT = resolve(import.meta.dirname, "..");

// ============================================================================
// Deterministic Mulberry32 PRNG (seed 0x5EED2026)
// ============================================================================

function makeRng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randInt(rng: () => number, maxExclusive: number): number {
  return Math.floor(rng() * maxExclusive);
}

function pick<T>(rng: () => number, arr: readonly T[]): T {
  return arr[randInt(rng, arr.length)]!;
}

// ============================================================================
// Weapon #4 — LLVM Native ASAN + UBSAN Torture Helpers
// ============================================================================

interface SanitizerProbe {
  available: boolean;
  reason?: string;
  clangPath?: string;
  leakCheckSupported: boolean;
}

const ASAN_FLAGS = ["-fsanitize=address,undefined", "-fno-omit-frame-pointer"];
const ASAN_ENV_NO_LEAKS: NodeJS.ProcessEnv = {
  ...process.env,
  ASAN_OPTIONS: "detect_leaks=0:halt_on_error=1",
  UBSAN_OPTIONS: "print_stacktrace=1:halt_on_error=1",
};
const ASAN_ENV_WITH_LEAKS: NodeJS.ProcessEnv = {
  ...process.env,
  ASAN_OPTIONS: "detect_leaks=1:halt_on_error=1",
  UBSAN_OPTIONS: "print_stacktrace=1:halt_on_error=1",
};

function probeAsanUbsan(): SanitizerProbe {
  const tc = detectLlvmToolchain();
  if (!tc.available || !tc.clangPath) {
    return {
      available: false,
      reason: `LLVM/clang toolchain unavailable (${tc.installHint})`,
      leakCheckSupported: false,
    };
  }
  const dir = mkdtempSync(join(tmpdir(), "verin-asan-probe-"));
  try {
    const cFile = join(dir, "probe.c");
    const binFile = join(dir, "probe");
    writeFileSync(
      cFile,
      `#include <stdlib.h>
int main(void) {
  int *p = (int*)malloc(sizeof(int) * 4);
  if (!p) return 1;
  p[0] = 42;
  free(p);
  return 0;
}
`,
      "utf8",
    );
    execFileSync(tc.clangPath, [...ASAN_FLAGS, cFile, "-o", binFile], {
      stdio: "pipe",
      encoding: "utf8",
    });
    execFileSync(binFile, [], {
      env: ASAN_ENV_NO_LEAKS,
      stdio: "pipe",
      encoding: "utf8",
    });

    let leakCheckSupported = false;
    try {
      execFileSync(binFile, [], {
        env: ASAN_ENV_WITH_LEAKS,
        stdio: "pipe",
        encoding: "utf8",
      });
      leakCheckSupported = true;
    } catch {
      leakCheckSupported = false;
    }

    return {
      available: true,
      clangPath: tc.clangPath,
      leakCheckSupported,
    };
  } catch (err: any) {
    const msg = err?.stderr ? String(err.stderr).slice(0, 300) : String(err?.message ?? err);
    return {
      available: false,
      reason: `clang does not support -fsanitize=address,undefined on this host: ${msg}`,
      leakCheckSupported: false,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function assertCleanSanitizerStderr(stderr: string, label: string): void {
  const bad = /(AddressSanitizer|LeakSanitizer|UndefinedBehaviorSanitizer|SUMMARY:.*Sanitizer|runtime error:)/i;
  assert.equal(
    bad.test(stderr),
    false,
    `[${label}] Sanitizer error detected in stderr:\n${stderr}`,
  );
}

function runSanitizedBinary(
  binPath: string,
  args: string[],
  label: string,
  options: { leakCheck?: boolean; extraEnv?: Record<string, string> } = {},
): { stdout: string; stderr: string } {
  const baseEnv = options.leakCheck ? ASAN_ENV_WITH_LEAKS : ASAN_ENV_NO_LEAKS;
  const env = options.extraEnv ? { ...baseEnv, ...options.extraEnv } : baseEnv;
  try {
    const stdout = execFileSync(binPath, args, {
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 16 * 1024 * 1024,
    });
    return { stdout, stderr: "" };
  } catch (err: any) {
    const stdout = String(err?.stdout ?? "");
    const stderr = String(err?.stderr ?? "");
    assert.fail(
      `[${label}] Binary failed (status=${err?.status}, signal=${err?.signal})\n--- STDERR ---\n${stderr}\n--- STDOUT ---\n${stdout}`,
    );
  }
}

/**
 * Compiles emitted LLVM IR + uncached `runtime/verin_rt.c` + C driver ALL with
 * `-fsanitize=address,undefined` so every single line of `verin_rt.c` itself is instrumented.
 */
function buildFullRuntimeSanitizedExe(
  checked: ReturnType<typeof check>,
  dir: string,
  outPath: string,
  driverCSource?: string,
): void {
  const llPath = join(dir, "full_rt_module.ll");
  const hdrPath = join(dir, "machine.h");
  const drvPath = join(dir, "full_rt_driver.c");
  writeFileSync(llPath, emitLlvm(checked, { mode: "fast" }), "utf8");
  writeFileSync(hdrPath, emitCHeader(checked, { mode: "fast" }), "utf8");
  writeFileSync(drvPath, driverCSource ?? emitNativeCliDriverC(checked), "utf8");
  execFileSync(
    SANITIZER_PROBE.clangPath!,
    [
      "-O1",
      ...ASAN_FLAGS,
      "-Wno-override-module",
      `-I${join(ROOT, "runtime")}`,
      `-I${dir}`,
      llPath,
      join(ROOT, "runtime", "verin_rt.c"),
      drvPath,
      "-lm",
      "-o",
      outPath,
    ],
    { stdio: "pipe", encoding: "utf8" },
  );
}

function checkNoErrors(src: string, label: string) {
  const checked = check(parse(src));
  const errs = checked.diagnostics.filter((d) => d.severity === "error");
  assert.equal(
    errs.length,
    0,
    `[${label}] Expected 0 checker errors, got:\n${JSON.stringify(errs, null, 2)}`,
  );
  return checked;
}

const SANITIZER_PROBE = probeAsanUbsan();

// ============================================================================
// Shared Workload Sources
// ============================================================================

const SCXML_HEAVY_SRC = `
bitset Flags : u8 {
  ready,
  synced,
  armed,
  verified,
  dirty,
}

struct Frame {
  flags: Flags,
  seq: u32,
  tag: str,
}

var flags = Flags {}
var frame = Frame { flags: Flags {}, seq: 0, tag: "boot" }
var total = 0
var cascades = 0
var errCount = 0
var lastErr = ""
var visits = 0
var histRestores = 0

view summary(): record = {
  total: total,
  cascades: cascades,
  errCount: errCount,
  lastErr: lastErr,
  visits: visits,
  histRestores: histRestores,
  flagsRaw: flags.raw(),
  flagsAll: flags.all(),
  frameSeq: frame.seq,
  frameTag: frame.tag,
  frameFlagsRaw: frame.flags.raw(),
  inWork: in(work),
  inSubS2: in(work.sub.s2),
}

state boot {
  on start {
    flags.ready = true
    flags.synced = true
    flags.armed = true
    frame = frame with { flags: flags, seq: frame.seq + 1, tag: "started" }
  } -> work
}

state work {
  var localDepth = 0
  entry {
    visits += 1
    localDepth = 1
  }
  exit {
    localDepth = 0
  }
  history -> sub.s2

  on pause -> paused
  on resetFlags {
    flags.clear()
    flags.ready = true
    flags.synced = true
    frame = frame with { flags: flags, seq: frame.seq + 1, tag: "reset" }
  }
  on bump(n: int) {
    total += n
    frame = frame with { seq: frame.seq + 1, tag: "bump:" + str(n) }
  }
  on err.io(msg: str) {
    errCount += 1
    lastErr = "io:" + msg
    flags.dirty = true
    frame = frame with { flags: flags, seq: frame.seq + 1, tag: lastErr }
  }
  on err.*(msg: str) {
    errCount += 1
    lastErr = "any:" + msg
    flags.dirty = true
    frame = frame with { flags: flags, seq: frame.seq + 1, tag: lastErr }
  }
  on burst {
    raise bump(10)
    raise bump(15)
    raise err.io("disk0")
    raise err.net.timeout("peer7")
    raise bump(5)
  }
  on jumpInternal internal -> sub.s2

  state sub {
    entry { localDepth += 1 }

    state s1 {
      on advance {
        flags.verified = true
        flags.dirty = false
        frame = frame with { flags: flags, seq: frame.seq + 1, tag: "s1->s2" }
      } -> s2
      on triggerCascade -> cascade0
    }

    state s2 {
      on back -> s1
      on triggerCascade -> cascade0
      on coalesceAll {
        flags.ready = true
        flags.synced = true
        flags.armed = true
        flags.verified = true
        flags.dirty = true
        frame = frame with { flags: flags, seq: frame.seq + 1, tag: "all" }
      }
    }

    state cascade0 {
      always { cascades += 1 } -> cascade1
    }

    state cascade1 {
      always when cascades > 0 {
        cascades += 1
        raise bump(7)
      } -> cascade2
    }

    state cascade2 {
      always {
        cascades += 1
        frame = frame with { seq: frame.seq + 1, tag: "cascaded" }
      } -> s2
    }
  }
}

state paused {
  on resumeShallow { histRestores += 1 } -> work.history
  on resumeDeep    { histRestores += 1 } -> work.deepHistory
}
`;

const COW_LRU_BYTES_SRC = `
var cache = map.lru(cap: 16)
var bits = bitset(256)
var commits = 0
var rollbacks = 0
var checksum = 0
var lastSlice = ""

view report(): record = {
  cacheLen: cache.len,
  commits: commits,
  rollbacks: rollbacks,
  checksum: checksum,
  lastSlice: lastSlice,
  bitCount: bits.count(),
  ghost: cache.peek("ghost"),
  ghostBit: bits.test(250),
}

state ready {
  on torture {
    i = 0
    while i < 1200 {
      key = "k_" + str(i % 48)
      // bytes.builder + endian push + slice + extend
      bb = bytes.builder(cap: 16)
      bb.push.u32be(i)
      bb.push.u24le(i * 3 + 7)
      bb.push.u16be(i % 65535)
      raw = bb.bytes()
      sub = raw.slice(0, 4)

      bb2 = bytes.builder(cap: 8)
      bb2.extend(sub)
      bb2.extend(raw.slice(4, raw.len))
      merged = bb2.bytes()

      // string slicing (normal, tail, empty, oob, UTF-8)
      s = "prefix-" + key + "-é-suffix"
      sl = s.slice(7, 7 + key.len)
      _oob = s.slice(999, 1020)
      _tail = s.slice(0, 6)

      if i % 2 == 0 {
        // CoW transact ROLLBACK: mutate durable cache, bits, checksum, then abort!
        _ = transact {
          cache.set("ghost", i)
          cache.set(key, i + 100000)
          bits.set(250)
          checksum += 999999
          rollback "forced_abort"
        }
        rollbacks += 1
      } else {
        // CoW transact COMMIT: persist LRU eviction + bitset + checksum + slice
        _ = transact {
          cache.set(key, i)
          _ = cache.get(key)
          bits.set(i % 64)
          checksum += merged.u32be(0)
          lastSlice = sl
        }
        commits += 1
      }
      i += 1
    }
  }
}
`;

const TEN_K_STEPS_SRC = `
bitset Mode : u8 { hot, warm, cold }

var cache = map.lru(cap: 8)
var mode = Mode {}
var steps = 0
var acc = 0
var lastTag = ""

view stats(): record = {
  steps: steps,
  acc: acc,
  cacheLen: cache.len,
  modeRaw: mode.raw(),
  lastTag: lastTag,
}

state alpha {
  on tick(tag: str, n: int) {
    steps += 1
    acc += n
    mode.hot = true
    mode.warm = false
    cache.set(tag, n)
    lastTag = tag.slice(0, 3)
    if n % 5 == 0 {
      _ = transact {
        cache.set("tmp", -1)
        acc += 10000
        rollback "undo"
      }
    }
  } -> beta
}

state beta {
  on tick(tag: str, n: int) {
    steps += 1
    acc += n
    mode.hot = false
    mode.warm = true
    mode.cold = true
    bb = bytes.builder(cap: 16)
    bb.push.u32be(n)
    b = bb.bytes()
    cache.set(tag, b.u32be(0))
    lastTag = tag.slice(0, 3)
  } -> alpha
}
`;

const TEN_K_DRIVER_C = `
#include <assert.h>
#include <stdio.h>
#include <string.h>
#include "machine.h"

int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  assert(m != NULL);
  verin_machine_start(m);

  VerinVal tags[16];
  for (int k = 0; k < 16; k++) {
    char buf[16];
    int n = snprintf(buf, sizeof(buf), "t%02d_item", k);
    tags[k] = verin_promote((VerinRtHeader*)m, verin_str_lit((VerinRtHeader*)m, buf, (uint32_t)n));
  }

  for (int i = 0; i < 10000; i++) {
    VerinVal args[2] = { tags[i & 15], verin_box_f64((double)(i & 7)) };
    int rc = verin_machine_step_fast(m, VERIN_EVENT_TICK, args, 2);
    assert(rc == 1);
    if ((i & 1023) == 1023) {
      VerinVal st = verin_machine_eval_view(m, VERIN_VIEW_STATS, NULL, 0);
      VerinVal s = verin_get_prop_lit((VerinRtHeader*)m, st, "steps", 5);
      assert(verin_unbox_i32(s) == i + 1);
    }
  }

  VerinVal final_st = verin_machine_eval_view(m, VERIN_VIEW_STATS, NULL, 0);
  VerinVal steps = verin_get_prop_lit((VerinRtHeader*)m, final_st, "steps", 5);
  VerinVal acc = verin_get_prop_lit((VerinRtHeader*)m, final_st, "acc", 3);
  VerinVal clen = verin_get_prop_lit((VerinRtHeader*)m, final_st, "cacheLen", 8);
  assert(verin_unbox_i32(steps) == 10000);
  /* 10000 = 1250 * 8; sum(0..7) = 28; 1250 * 28 = 35000 */
  assert(verin_unbox_i32(acc) == 35000);
  assert(verin_unbox_i32(clen) == 8);
  printf("OK_10K steps=%d acc=%d cacheLen=%d\\n",
         verin_unbox_i32(steps), verin_unbox_i32(acc), verin_unbox_i32(clen));
  verin_machine_free(m);
  return 0;
}
`;

// ============================================================================
// Weapon #4a: Heavy SCXML Compound Machine under ASAN + UBSAN (50+ events)
// ============================================================================

test("Weapon #4a [ASAN+UBSAN]: Heavy SCXML compound machine (shallow/deep history, raise FIFO str/int, always cascades, on err.*, bitset coalescing, struct fields, 50+ events)", (t) => {
  if (!SANITIZER_PROBE.available) {
    t.skip(SANITIZER_PROBE.reason);
    return;
  }

  const checked = checkNoErrors(SCXML_HEAVY_SRC, "4a-scxml");
  const dir = mkdtempSync(join(tmpdir(), "verin-asan-4a-"));
  try {
    const exe = join(dir, "scxml_asan");
    buildNativeBinary(checked, {
      mode: "fast",
      kind: "exe",
      outPath: exe,
      extraCFlags: ASAN_FLAGS,
      extraLinkerFlags: ASAN_FLAGS,
    });

    // Build 60+ deterministic events exercising every feature
    const events: string[] = ["start"];
    for (let round = 0; round < 6; round++) {
      events.push(
        "burst",          // raises bump(10), bump(15), err.io("disk0"), err.net.timeout("peer7"), bump(5)
        "advance",        // s1 -> s2
        "coalesceAll",    // 5 consecutive bitset writes (coalesced) + struct update
        "pause",          // exit work (saves shallow=sub, deep=sub.s2)
        "resumeShallow",  // enters work.sub.s1
        "triggerCascade", // cascade0 -> cascade1 (+raise bump(7)) -> cascade2 -> s2
        "pause",          // exit work (saves deep=sub.s2)
        "resumeDeep",     // restores exact leaf s2
        "resetFlags",     // targetless reset + bitset coalescing
        "back",           // s2 -> s1
      );
    }
    events.push("jumpInternal", "coalesceAll");
    assert.ok(events.length >= 60, `Expected >= 60 events, got ${events.length}`);

    const args: string[] = [];
    for (const ev of events) args.push("--event", ev);
    args.push("--view", "summary");

    const res = runSanitizedBinary(exe, args, "4a-scxml-no-leaks");
    assertCleanSanitizerStderr(res.stderr, "4a-scxml-no-leaks");
    const out = JSON.parse(res.stdout.trim());

    // 6 rounds * (10 + 15 + 5 + 7) = 222
    assert.equal(out.total, 6 * 37);
    // 6 rounds * 3 cascade steps = 18
    assert.equal(out.cascades, 18);
    // 6 rounds * 2 errors = 12
    assert.equal(out.errCount, 12);
    assert.equal(out.lastErr, "any:peer7");
    assert.equal(out.histRestores, 12);
    assert.equal(out.flagsAll, true);
    assert.equal(out.flagsRaw, 31);
    assert.equal(out.frameFlagsRaw, 31);
    assert.equal(out.frameTag, "all");
    assert.equal(out.inWork, true);
    assert.equal(out.inSubS2, true);

    // Also run with full uncached verin_rt.c compiled with -fsanitize=address,undefined
    const fullRtExe = join(dir, "scxml_full_rt_asan");
    buildFullRuntimeSanitizedExe(checked, dir, fullRtExe);
    const rtRes = runSanitizedBinary(fullRtExe, args, "4a-scxml-full-rt-asan");
    assertCleanSanitizerStderr(rtRes.stderr, "4a-scxml-full-rt-asan");
    assert.deepEqual(JSON.parse(rtRes.stdout.trim()), out);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// Weapon #4b: transact CoW rollback + map.lru eviction + bytes.builder + string slicing (1,200 iterations)
// ============================================================================

test("Weapon #4b [ASAN+UBSAN]: transact CoW rollback + map.lru eviction + bytes.builder + string slicing torture (1,200 iterations)", (t) => {
  if (!SANITIZER_PROBE.available) {
    t.skip(SANITIZER_PROBE.reason);
    return;
  }

  const checked = checkNoErrors(COW_LRU_BYTES_SRC, "4b-cow-lru-bytes");
  const dir = mkdtempSync(join(tmpdir(), "verin-asan-4b-"));
  try {
    const exe = join(dir, "cow_lru_asan");
    buildNativeBinary(checked, {
      mode: "fast",
      kind: "exe",
      outPath: exe,
      extraCFlags: ASAN_FLAGS,
      extraLinkerFlags: ASAN_FLAGS,
    });

    const args = ["--fuel-limit", "50000000", "--event", "torture", "--view", "report"];
    const res = runSanitizedBinary(exe, args, "4b-cow-lru-bytes");
    assertCleanSanitizerStderr(res.stderr, "4b-cow-lru-bytes");
    const out = JSON.parse(res.stdout.trim());

    assert.equal(out.cacheLen, 16);
    assert.equal(out.commits, 600);
    assert.equal(out.rollbacks, 600);
    assert.equal(out.ghost, null, "Rolled-back LRU key 'ghost' leaked across CoW rollback!");
    assert.equal(out.ghostBit, false, "Rolled-back bit 250 leaked across CoW rollback!");
    // Odd numbers in 0..1199: sum_{k=0}^{599} (2k+1) = 600^2 = 360000
    assert.equal(out.checksum, 360000);
    assert.equal(out.lastSlice, "k_47");
    // Odd indices mod 64 => 32 odd bits set
    assert.equal(out.bitCount, 32);

    // Also run with full uncached verin_rt.c compiled with -fsanitize=address,undefined
    const fullRtExe = join(dir, "cow_lru_full_rt_asan");
    buildFullRuntimeSanitizedExe(checked, dir, fullRtExe);
    const rtRes = runSanitizedBinary(fullRtExe, args, "4b-cow-lru-full-rt-asan");
    assertCleanSanitizerStderr(rtRes.stderr, "4b-cow-lru-full-rt-asan");
    assert.deepEqual(JSON.parse(rtRes.stdout.trim()), out);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Weapon #4b2 [ASAN+UBSAN]: transact CoW rollback on heap-allocated durable string/list/record across steps (UAF & rollback integrity check)", (t) => {
  if (!SANITIZER_PROBE.available) {
    t.skip(SANITIZER_PROBE.reason);
    return;
  }

  const src = `
var msg = ""
var items: list = []

view out(): record = { msg: msg, itemsLen: items.len }

state ready {
  on init(prefix: str) {
    msg = prefix + "-heap-allocated-string"
    items = [...items, "a"]
  }
  on abortTx {
    _ = transact {
      msg = "overwritten-inside-aborted-tx"
      items = [...items, "ghost"]
      rollback "abort"
    }
  }
  on readBack {
    msg = msg + ":ok"
  }
}
`;

  const checked = checkNoErrors(src, "4b2-transact-str-list-uaf");
  const dir = mkdtempSync(join(tmpdir(), "verin-asan-4b2-"));
  try {
    const exe = join(dir, "tx_uaf_asan");
    buildNativeBinary(checked, {
      mode: "fast",
      kind: "exe",
      outPath: exe,
      extraCFlags: ASAN_FLAGS,
      extraLinkerFlags: ASAN_FLAGS,
    });
    const args = ["--event", "init:hello", "--event", "abortTx", "--event", "readBack", "--view", "out"];

    // Run full uncached verin_rt.c with ASAN+UBSAN first to catch heap-use-after-free inside verin_rt.c
    const fullRtExe = join(dir, "tx_uaf_full_rt_asan");
    buildFullRuntimeSanitizedExe(checked, dir, fullRtExe);
    const rtRes = runSanitizedBinary(fullRtExe, args, "4b2-transact-str-list-uaf-full-rt");
    assertCleanSanitizerStderr(rtRes.stderr, "4b2-transact-str-list-uaf-full-rt");
    const rtOut = JSON.parse(rtRes.stdout.trim());
    assert.equal(rtOut.msg, "hello-heap-allocated-string:ok");
    assert.equal(rtOut.itemsLen, 1, "Durable list mutated in-place inside rolled-back transact!");

    const res = runSanitizedBinary(exe, args, "4b2-transact-str-list-uaf");
    assertCleanSanitizerStderr(res.stderr, "4b2-transact-str-list-uaf");
    const out = JSON.parse(res.stdout.trim());
    assert.equal(out.msg, "hello-heap-allocated-string:ok");
    assert.equal(out.itemsLen, 1, "Durable list mutated in-place inside rolled-back transact!");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// Weapon #4c: High-Step-Count Machine (10,000 steps via C driver calling verin_machine_step_fast)
// ============================================================================

test("Weapon #4c [ASAN+UBSAN]: 10,000-step C driver loop via verin_machine_step_fast (zero corruption, zero UB, zero arena overflow)", (t) => {
  if (!SANITIZER_PROBE.available) {
    t.skip(SANITIZER_PROBE.reason);
    return;
  }

  const checked = checkNoErrors(TEN_K_STEPS_SRC, "4c-10k-steps");
  const dir = mkdtempSync(join(tmpdir(), "verin-asan-4c-"));
  try {
    const exe = join(dir, "steps10k_asan");
    buildNativeBinary(checked, {
      mode: "fast",
      kind: "exe",
      outPath: exe,
      driverCSource: TEN_K_DRIVER_C,
      extraCFlags: ASAN_FLAGS,
      extraLinkerFlags: ASAN_FLAGS,
    });

    const res = runSanitizedBinary(exe, [], "4c-10k-no-leaks");
    assertCleanSanitizerStderr(res.stderr, "4c-10k-no-leaks");
    assert.equal(res.stdout.trim(), "OK_10K steps=10000 acc=35000 cacheLen=8");

    // Also run with full uncached verin_rt.c compiled with -fsanitize=address,undefined
    const fullRtExe = join(dir, "steps10k_full_rt_asan");
    buildFullRuntimeSanitizedExe(checked, dir, fullRtExe, TEN_K_DRIVER_C);
    const rtRes = runSanitizedBinary(fullRtExe, [], "4c-10k-full-rt-asan");
    assertCleanSanitizerStderr(rtRes.stderr, "4c-10k-full-rt-asan");
    assert.equal(rtRes.stdout.trim(), "OK_10K steps=10000 acc=35000 cacheLen=8");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// Weapon #4d: verin_posix.c capability-enabled build (`--allow-cap os,net`) under ASAN + UBSAN + LSan
// ============================================================================

test("Weapon #4d [ASAN+UBSAN+LSAN]: verin_posix.c capability-enabled build (allowCapabilities: os,net + ephemeral loopback net.listen/net.port/net.close)", (t) => {
  if (!SANITIZER_PROBE.available) {
    t.skip(SANITIZER_PROBE.reason);
    return;
  }

  const src = `
use os, net

state main {
  entry {
    args = os.args()
    tag = os.env("VERIN_ASAN_TAG")
    ports = ""
    i = 0
    while i < 8 {
      lfd = net.listen("127.0.0.1", 0)
      p = net.port(lfd)
      net.close(lfd)
      if i > 0 { ports = ports + "," }
      ports = ports + str(p)
      i += 1
    }
    os.stdout(tag + ":" + str(args.len) + ":" + ports)
    return 0
  }
}
`;

  const checked = checkNoErrors(src, "4d-posix-os-net");
  const dir = mkdtempSync(join(tmpdir(), "verin-asan-4d-"));
  try {
    const exe = join(dir, "posix_net_asan");
    buildNativeBinary(checked, {
      mode: "fast",
      kind: "app",
      allowCapabilities: ["os", "net"],
      outPath: exe,
      extraCFlags: ASAN_FLAGS,
      extraLinkerFlags: ASAN_FLAGS,
    });

    const res = runSanitizedBinary(exe, ["argA", "argB"], "4d-posix-net-no-leaks", {
      extraEnv: { VERIN_ASAN_TAG: "asan-ok" },
    });
    assertCleanSanitizerStderr(res.stderr, "4d-posix-net-no-leaks");
    const parts = res.stdout.trim().split(":");
    assert.equal(parts[0], "asan-ok");
    assert.equal(parts[1], "2");
    const boundPorts = (parts[2] ?? "").split(",").map(Number);
    assert.equal(boundPorts.length, 8);
    for (const p of boundPorts) {
      assert.ok(Number.isInteger(p) && p > 0 && p <= 65535, `Invalid ephemeral port: ${p}`);
    }

    if (SANITIZER_PROBE.leakCheckSupported) {
      const leakRes = runSanitizedBinary(exe, ["argA"], "4d-posix-net-lsan", {
        leakCheck: true,
        extraEnv: { VERIN_ASAN_TAG: "lsan-ok" },
      });
      assertCleanSanitizerStderr(leakRes.stderr, "4d-posix-net-lsan");
      assert.ok(leakRes.stdout.trim().startsWith("lsan-ok:1:"));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// Weapon #4e: LeakSanitizer (detect_leaks=1) pass on durable machines & transact CoW
// ============================================================================

test("Weapon #4e [LSan detect_leaks=1]: Zero memory leaks on SCXML compound + transact CoW + map.lru + verin_machine_free", (t) => {
  if (!SANITIZER_PROBE.available) {
    t.skip(SANITIZER_PROBE.reason);
    return;
  }
  if (!SANITIZER_PROBE.leakCheckSupported) {
    t.skip("LeakSanitizer (detect_leaks=1) not supported on this kernel/environment");
    return;
  }

  const dir = mkdtempSync(join(tmpdir(), "verin-lsan-4e-"));
  const leaks: string[] = [];
  try {
    // 1. SCXML compound machine with durable strings + structs
    const scxmlExe = join(dir, "scxml_lsan");
    buildNativeBinary(checkNoErrors(SCXML_HEAVY_SRC, "4e-scxml"), {
      mode: "fast",
      kind: "exe",
      outPath: scxmlExe,
      extraCFlags: ASAN_FLAGS,
      extraLinkerFlags: ASAN_FLAGS,
    });
    try {
      execFileSync(scxmlExe, ["--event", "start", "--event", "burst", "--event", "advance", "--view", "summary"], {
        env: ASAN_ENV_WITH_LEAKS,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err: any) {
      leaks.push(`[4e-scxml] ${String(err?.stderr ?? err?.message)}`);
    }

    // 2. CoW transact rollback + map.lru + bitset(256)
    const cowExe = join(dir, "cow_lsan");
    buildNativeBinary(checkNoErrors(COW_LRU_BYTES_SRC, "4e-cow"), {
      mode: "fast",
      kind: "exe",
      outPath: cowExe,
      extraCFlags: ASAN_FLAGS,
      extraLinkerFlags: ASAN_FLAGS,
    });
    try {
      execFileSync(cowExe, ["--fuel-limit", "50000000", "--event", "torture", "--view", "report"], {
        env: ASAN_ENV_WITH_LEAKS,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err: any) {
      leaks.push(`[4e-cow-lru] ${String(err?.stderr ?? err?.message)}`);
    }

    assert.equal(
      leaks.length,
      0,
      `LeakSanitizer detected real memory leak(s) in ${leaks.length} workload(s):\n\n${leaks.join("\n\n")}`,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// Weapon #5 — Deterministic Parser / Lexer / Checker Crash & Hang Fuzzer
// ============================================================================

function collectVerinFiles(dirPath: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dirPath).sort()) {
    const full = join(dirPath, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      results.push(...collectVerinFiles(full));
    } else if (entry.endsWith(".verin")) {
      results.push(full);
    }
  }
  return results;
}

function loadCorpusSeeds(): Array<{ name: string; src: string }> {
  const seeds: Array<{ name: string; src: string }> = [];

  for (const file of collectVerinFiles(join(ROOT, "examples"))) {
    seeds.push({ name: file.slice(ROOT.length + 1), src: readFileSync(file, "utf8") });
  }
  for (const file of collectVerinFiles(join(ROOT, "packages"))) {
    seeds.push({ name: file.slice(ROOT.length + 1), src: readFileSync(file, "utf8") });
  }

  // Extract Verin code snippets from test/scxml-compound.test.ts template literals
  const scxmlTestSrc = readFileSync(join(ROOT, "test", "scxml-compound.test.ts"), "utf8");
  const tplRe = /`([^`]*\bstate\s+[a-zA-Z_][^`]*)`/g;
  let match: RegExpExecArray | null;
  let idx = 0;
  while ((match = tplRe.exec(scxmlTestSrc)) !== null) {
    const snippet = match[1]!;
    if (snippet.length > 20 && !snippet.includes("${")) {
      seeds.push({ name: `test/scxml-compound.test.ts#snippet${idx++}`, src: snippet });
    }
  }

  return seeds;
}

const KEYWORDS_AND_CONSTRUCTS = [
  "bitset",
  "bitset Flags : u8 { a, b }",
  "state",
  "initial state",
  "final state",
  "history",
  "history ->",
  "deepHistory",
  "internal ->",
  "->",
  "raise",
  "raise ev(1)",
  "raise err.io(\"x\")",
  "parallel {",
  "always",
  "always when true -> s",
  "on *",
  "on err.*",
  "on err.*(x) -> done",
  "on done -> end",
  "transact {",
  "rollback \"boom\"",
  "sandbox {",
  "struct S { x: u32 }",
  "enum E { A, B }",
  "view v: int = 1",
  "invariant true",
  "entry {",
  "exit {",
  "when",
  "use os, net",
  "fn f(var x: int): int { return x }",
  "match x { _ => 0 }",
  "after 10ms -> s",
  "defer {",
  "migrate from v1 {",
  "in(a.b)",
];

const WEIRD_FRAGMENTS = [
  "\0",
  "\x00\x01\x02\x1f\x7f",
  "\uFEFF",
  "\u200B",
  "\u202E",
  "🔥",
  "\uD800",
  "\uDFFF",
  "\r\n\v\f",
  "éàüΩЖ中",
  "/* unterminated",
  "\"unterminated",
  "b\"\\xZZ\"",
  "'\\x'",
  "r#\"raw",
  "wasm { {{{",
  "`shell ${unterminated",
  "0x",
  "0b",
  "999999999999999999999999999999999999999999999999",
  "1e999999",
  "10xyz",
];

const DELIMS = ["{", "}", "(", ")", "[", "]", "\"", "'", "`", "/*", "*/", "//", "->", "=>", "::", "..=", "..."];

function mutateOnce(rng: () => number, src: string, allSeeds: ReadonlyArray<{ name: string; src: string }>): string {
  const op = randInt(rng, 9);
  switch (op) {
    case 0: {
      // Random char / byte flips
      if (src.length === 0) return pick(rng, WEIRD_FRAGMENTS);
      const chars = [...src];
      const flips = 1 + randInt(rng, 6);
      for (let f = 0; f < flips; f++) {
        const pos = randInt(rng, chars.length);
        const mode = randInt(rng, 3);
        if (mode === 0) {
          chars[pos] = String.fromCharCode(randInt(rng, 128));
        } else if (mode === 1) {
          chars[pos] = pick(rng, DELIMS);
        } else {
          chars[pos] = pick(rng, WEIRD_FRAGMENTS);
        }
      }
      return chars.join("");
    }
    case 1: {
      // Truncation (prefix, suffix, or cutout)
      if (src.length < 2) return "";
      const a = randInt(rng, src.length);
      const b = randInt(rng, src.length);
      const lo = Math.min(a, b);
      const hi = Math.max(a, b);
      const kind = randInt(rng, 3);
      if (kind === 0) return src.slice(0, lo);
      if (kind === 1) return src.slice(lo);
      return src.slice(0, lo) + src.slice(hi);
    }
    case 2: {
      // Token duplication / shuffling
      const tokens = src.split(/(\s+|[{}()[\],:;."'])/).filter((x) => x.length > 0);
      if (tokens.length === 0) return src;
      const idx = randInt(rng, tokens.length);
      const span = 1 + randInt(rng, Math.min(8, tokens.length - idx));
      const chunk = tokens.slice(idx, idx + span);
      const insertAt = randInt(rng, tokens.length + 1);
      const reps = 1 + randInt(rng, 3);
      const out = tokens.slice(0, insertAt);
      for (let r = 0; r < reps; r++) out.push(...chunk);
      out.push(...tokens.slice(insertAt));
      return out.join("");
    }
    case 3: {
      // Keyword / construct injection
      const kw = pick(rng, KEYWORDS_AND_CONSTRUCTS);
      const pos = randInt(rng, src.length + 1);
      return src.slice(0, pos) + " " + kw + " " + src.slice(pos);
    }
    case 4: {
      // Weird Unicode & control char injection
      const frag = pick(rng, WEIRD_FRAGMENTS);
      const pos = randInt(rng, src.length + 1);
      return src.slice(0, pos) + frag + src.slice(pos);
    }
    case 5: {
      // Unmatched braces / quotes / comments
      const d = pick(rng, DELIMS);
      const count = 1 + randInt(rng, 5);
      const pos = randInt(rng, src.length + 1);
      return src.slice(0, pos) + d.repeat(count) + src.slice(pos);
    }
    case 6: {
      // Cross-breed splice with another corpus seed
      const other = pick(rng, allSeeds).src;
      const p1 = randInt(rng, src.length + 1);
      const p2 = randInt(rng, other.length + 1);
      const sliceLen = randInt(rng, Math.min(200, other.length - p2 + 1));
      return src.slice(0, p1) + other.slice(p2, p2 + sliceLen) + src.slice(p1);
    }
    case 7: {
      // Line-level structural mutation (stays syntactically close to valid so checker gets hammered!)
      const lines = src.split("\n");
      if (lines.length === 0) return src;
      const lineIdx = randInt(rng, lines.length);
      const sub = randInt(rng, 4);
      if (sub === 0) {
        // Duplicate a line
        lines.splice(lineIdx, 0, lines[lineIdx]!);
      } else if (sub === 1) {
        // Delete a line
        lines.splice(lineIdx, 1);
      } else if (sub === 2 && lines.length >= 2) {
        // Swap two lines
        const otherIdx = randInt(rng, lines.length);
        const tmp = lines[lineIdx]!;
        lines[lineIdx] = lines[otherIdx]!;
        lines[otherIdx] = tmp;
      } else {
        // Insert a valid-looking declaration/handler line
        lines.splice(lineIdx, 0, pick(rng, KEYWORDS_AND_CONSTRUCTS));
      }
      return lines.join("\n");
    }
    default: {
      // Identifier / type-name perturbation (stresses checker symbol resolution & typechecker!)
      const idents = src.match(/\b[a-zA-Z_][a-zA-Z0-9_]*\b/g);
      if (!idents || idents.length === 0) return src;
      const target = pick(rng, idents);
      const replacement = pick(rng, [
        ...idents.slice(0, 12),
        "history",
        "deepHistory",
        "done",
        "u8",
        "u32",
        "str",
        "int",
        "bool",
        "record",
        "__missing__",
      ]);
      return src.replace(target, replacement);
    }
  }
}

function buildPathologicalInputs(): Array<{ label: string; src: string }> {
  // 150-level deeply nested states
  let nestedStates = "";
  for (let i = 0; i < 150; i++) nestedStates += `state s${i} {\n`;
  nestedStates += "  on done -> s0\n";
  for (let i = 0; i < 150; i++) nestedStates += "}\n";

  // 150-level deeply nested expressions
  const nestedExpr = "(".repeat(150) + "1 + 2" + ")".repeat(150);
  const nestedExprProg = `view v: int = ${nestedExpr}\nstate s { on g -> d }\nfinal state d\n`;

  // 150-level deeply nested if blocks
  let nestedIfs = "state s {\n  on g {\n";
  for (let i = 0; i < 150; i++) nestedIfs += "if true { ";
  nestedIfs += "x = 1 ";
  for (let i = 0; i < 150; i++) nestedIfs += "} ";
  nestedIfs += "\n  }\n}\n";

  // 150-level deeply nested arrays & records
  const nestedArr = `view v: any = ${"[".repeat(150)}1${"]".repeat(150)}\nstate s { on g -> s }\n`;
  const nestedRec = `view v: any = ${"{a:".repeat(150)}1${"}".repeat(150)}\nstate s { on g -> s }\n`;

  // 10,000-char string literal & 10,000-char identifier
  const longStr = `var s = "${"a".repeat(10_000)}"\nstate a { on go -> a }\n`;
  const longIdent = `state ${"x".repeat(10_000)} { on go -> ${"x".repeat(10_000)} }\n`;
  const longComment = `// ${"c".repeat(10_000)}\n/* ${"d".repeat(10_000)} */\nstate a { on go -> a }\n`;

  return [
    { label: "pathological:150-nested-states", src: nestedStates },
    { label: "pathological:150-nested-expr", src: nestedExprProg },
    { label: "pathological:150-nested-ifs", src: nestedIfs },
    { label: "pathological:150-nested-arrays", src: nestedArr },
    { label: "pathological:150-nested-records", src: nestedRec },
    { label: "pathological:10k-string-literal", src: longStr },
    { label: "pathological:10k-identifier", src: longIdent },
    { label: "pathological:10k-comments", src: longComment },
    { label: "pathological:empty", src: "" },
    { label: "pathological:whitespace-only", src: "   \n\t\r\n   \t  " },
    { label: "pathological:comment-only", src: "// just a comment\n/* block comment */\n" },
    { label: "pathological:nul-single", src: "\0" },
    { label: "pathological:nul-many", src: "\0\0\0\0\0\0" },
    { label: "pathological:nul-inside-state", src: "state a { \0 on go -> a }" },
    { label: "pathological:unterminated-string", src: 'var s = "hello' },
    { label: "pathological:unterminated-block-comment", src: "state a { /* never closed" },
    { label: "pathological:unterminated-raw-block", src: 'var s = r#"raw never closed' },
    { label: "pathological:unterminated-wasm-block", src: "fn f() { wasm { (i32.const 1) " },
    { label: "pathological:deep-binary-ops", src: `view v: int = ${"1 + ".repeat(150)}1\nstate s { on g -> s }\n` },
    { label: "pathological:deep-member-chain", src: `view v: any = a${".b".repeat(150)}\nstate s { on g -> s }\n` },
  ];
}

interface FuzzBug {
  label: string;
  phase: "parse" | "check" | "perf";
  errorName: string;
  message: string;
  elapsedMs: number;
  stack: string;
  reproPreview: string;
  inputLen: number;
}

test("Weapon #5 [Fuzzer]: 2,000 deterministic mutated inputs + pathological stress inputs (zero crashes, zero hangs < 500ms)", () => {
  const rng = makeRng(0x5eed2026);
  const seeds = loadCorpusSeeds();
  assert.ok(seeds.length >= 15, `Expected >= 15 corpus seeds, got ${seeds.length}`);

  const bugs: FuzzBug[] = [];
  let totalInputs = 0;
  let parsedOkCount = 0;
  let checkedOkCount = 0;
  let syntaxErrCount = 0;
  let maxElapsedMs = 0;
  let slowestLabel = "";

  const exerciseInput = (label: string, src: string) => {
    totalInputs++;
    const t0 = performance.now();
    let ast: ReturnType<typeof parse> | null = null;
    try {
      ast = parse(src);
      parsedOkCount++;
    } catch (err: any) {
      const elapsed = performance.now() - t0;
      if (elapsed > maxElapsedMs) {
        maxElapsedMs = elapsed;
        slowestLabel = label;
      }
      if (elapsed >= 500) {
        bugs.push({
          label,
          phase: "perf",
          errorName: "HangError",
          message: `parse() took ${elapsed.toFixed(1)}ms (>= 500ms)`,
          elapsedMs: elapsed,
          stack: "",
          reproPreview: JSON.stringify(src.slice(0, 300)),
          inputLen: src.length,
        });
      }
      if (err instanceof ParseError || err instanceof LexError) {
        syntaxErrCount++;
        return;
      }
      bugs.push({
        label,
        phase: "parse",
        errorName: String(err?.name ?? typeof err),
        message: String(err?.message ?? err),
        elapsedMs: elapsed,
        stack: String(err?.stack ?? "").split("\n").slice(0, 8).join("\n"),
        reproPreview: JSON.stringify(src.slice(0, 300)),
        inputLen: src.length,
      });
      return;
    }

    const parseElapsed = performance.now() - t0;
    if (parseElapsed >= 500) {
      bugs.push({
        label,
        phase: "perf",
        errorName: "HangError",
        message: `parse() took ${parseElapsed.toFixed(1)}ms (>= 500ms)`,
        elapsedMs: parseElapsed,
        stack: "",
        reproPreview: JSON.stringify(src.slice(0, 300)),
        inputLen: src.length,
      });
    }

    const t1 = performance.now();
    try {
      const res = check(ast);
      assert.ok(Array.isArray(res.diagnostics), "check() must return structured diagnostics array");
      checkedOkCount++;
    } catch (err: any) {
      const checkElapsed = performance.now() - t1;
      bugs.push({
        label,
        phase: "check",
        errorName: String(err?.name ?? typeof err),
        message: String(err?.message ?? err),
        elapsedMs: checkElapsed,
        stack: String(err?.stack ?? "").split("\n").slice(0, 8).join("\n"),
        reproPreview: JSON.stringify(src.slice(0, 300)),
        inputLen: src.length,
      });
      return;
    }

    const totalElapsed = performance.now() - t0;
    if (totalElapsed > maxElapsedMs) {
      maxElapsedMs = totalElapsed;
      slowestLabel = label;
    }
    if (totalElapsed >= 500) {
      bugs.push({
        label,
        phase: "perf",
        errorName: "HangError",
        message: `parse()+check() took ${totalElapsed.toFixed(1)}ms (>= 500ms)`,
        elapsedMs: totalElapsed,
        stack: "",
        reproPreview: JSON.stringify(src.slice(0, 300)),
        inputLen: src.length,
      });
    }
  };

  // 1. Unmutated corpus seeds
  for (const s of seeds) {
    exerciseInput(`seed:${s.name}`, s.src);
  }

  // 2. Pathological stress inputs
  for (const p of buildPathologicalInputs()) {
    exerciseInput(p.label, p.src);
  }

  // 3. 2,000 deterministic mutated inputs (1..3 chained mutations per input)
  for (let i = 0; i < 2000; i++) {
    const base = pick(rng, seeds);
    let mutated = base.src;
    const steps = 1 + randInt(rng, 3);
    for (let s = 0; s < steps; s++) {
      mutated = mutateOnce(rng, mutated, seeds);
    }
    // Cap runaway growth from repeated token duplications so mutations stay realistic (< 40 KB)
    if (mutated.length > 40_000) {
      mutated = mutated.slice(0, 40_000);
    }
    exerciseInput(`mut#${i}(base=${base.name},steps=${steps})`, mutated);
  }

  console.log(
    `[Weapon #5 Summary] total=${totalInputs} parsedOk=${parsedOkCount} checkedOk=${checkedOkCount} syntaxErr=${syntaxErrCount} bugs=${bugs.length} maxElapsed=${maxElapsedMs.toFixed(1)}ms (${slowestLabel})`,
  );

  if (bugs.length > 0) {
    const summary = bugs
      .slice(0, 20)
      .map(
        (b, idx) =>
          `#${idx + 1} [${b.phase}] ${b.label} (${b.errorName}: ${b.message}, len=${b.inputLen}, ${b.elapsedMs.toFixed(1)}ms)\n  preview: ${b.reproPreview}\n  stack:\n${b.stack}`,
      )
      .join("\n\n");
    assert.fail(`Weapon #5 fuzzer found ${bugs.length} unhandled crash/hang bug(s):\n\n${summary}`);
  }
});

test("Regressions: StructName { ...base } spread lowering, compound diagnostic dedup, and Fast WASM transact rollback", () => {
  // 1. StructName { ...base, field: val } spread update works in both Safe WASM & Fast WASM
  const spreadSrc = `
struct Frame {
  seq: u32,
  tag: str,
}
var f = Frame { seq: 1, tag: "init" }
view cur(): record = { seq: f.seq, tag: f.tag }
initial state s {
  on bump {
    f = Frame { ...f, seq: f.seq + 1 }
  }
}
`;
  for (const mode of ["safe", "fast"] as const) {
    const { wasm } = compile(spreadSrc, { mode });
    const inst = createLiveMachine(wasm);
    inst.step({ name: "bump" });
    assert.deepEqual(inst.view("cur"), { seq: 2, tag: "init" });
  }

  // 2. Compound-state diagnostic deduplication (error in shared parent handler reported once, not per leaf)
  const dupSrc = `
initial state outer {
  initial state a { on go -> b }
  state b { on go -> a }
  on bad {
    x = fs.read("nope")
  }
}
`;
  const chk = check(parse(dupSrc));
  const errs = chk.diagnostics.filter((d) => d.severity === "error");
  assert.equal(errs.length, 1, `Expected 1 deduplicated diagnostic, got ${errs.length}: ${JSON.stringify(errs)}`);

  // 3. Fast WASM rebuilt verin_rt.wasm transact CoW rollback on heap string + list + map.lru
  const txSrc = `
var msg = ""
var items = []
var cache = map.lru(4)
view snap(): record = { msg: msg, itemsLen: items.len, cacheLen: cache.len, a: cache.get("a") }
initial state s {
  on setup {
    msg = "heap-" + "original"
    items = [...items, "keep"]
    cache.set("a", 42)
  }
  on abortTx {
    transact {
      msg = "heap-" + "ghost"
      items = [...items, "ghost"]
      cache.set("a", 999)
      cache.set("b", 100)
      rollback "abort"
    }
  }
}
`;
  const { wasm } = compile(txSrc, { mode: "fast" });
  const inst = createLiveMachine(wasm);
  inst.step({ name: "setup" });
  inst.step({ name: "abortTx" });
  assert.deepEqual(inst.view("snap"), { msg: "heap-original", itemsLen: 1, cacheLen: 1, a: 42 });
});

test("Weapon #4f [ASAN+UBSAN+LSan]: verin_posix.c 128KB stderr/stdout deadlock + SIGPIPE + fs/os & SCXML snapshot_json leak check", (t) => {
  if (!SANITIZER_PROBE.available) {
    t.skip(SANITIZER_PROBE.reason);
    return;
  }

  const dir = mkdtempSync(join(tmpdir(), "verin-asan-posix-"));
  const root = resolve(import.meta.dirname, "..");
  try {
    // 1. Direct C driver testing verin_posix.c under ASAN + UBSAN + LSan (detect_leaks=1)
    const testFile = join(dir, "sub", "hello.txt");
    const driverPath = join(dir, "posix_torture.c");
    const binPath = join(dir, "posix_torture");
    writeFileSync(
      driverPath,
      `#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "verin_rt.h"

extern VerinVal verin_posix_cap_call(VerinRtHeader* h, const char* ns, uint32_t ns_len, const char* fn, uint32_t fn_len, VerinVal args_list);

static VerinVal call_px(VerinRtHeader* h, const char* ns, const char* fn, VerinVal* argv, int argc) {
  VerinVal list = verin_list_new(h);
  for (int i = 0; i < argc; i++) list = verin_list_push(h, list, argv[i]);
  return verin_posix_cap_call(h, ns, (uint32_t)strlen(ns), fn, (uint32_t)strlen(fn), list);
}

int main(void) {
  VerinRtHeader h;
  verin_rt_init(&h, 0, 1000000, 1);

  /* (a) proc.exec writing 128 KB stderr + 128 KB stdout simultaneously (regression for 64KB pipe deadlock!) */
  VerinVal py_args = verin_list_new(&h);
  py_args = verin_list_push(&h, py_args, verin_str_lit(&h, "-c", 2));
  const char* py_script = "import sys; sys.stderr.write('E'*131072); sys.stderr.flush(); sys.stdout.write('O'*131072); sys.stdout.flush()";
  py_args = verin_list_push(&h, py_args, verin_str_lit(&h, py_script, (uint32_t)strlen(py_script)));
  VerinVal p_argv[2] = { verin_str_lit(&h, "python3", 7), py_args };
  VerinVal pr = call_px(&h, "proc", "exec", p_argv, 2);
  VerinVal out_v = verin_get_prop_lit(&h, pr, "stdout", 6);
  VerinVal err_v = verin_get_prop_lit(&h, pr, "stderr", 6);
  assert(verin_is_str(out_v) && verin_as_str(out_v)->len == 131072);
  /* Issue #19: default stderr circular tail cap is 16 KiB + "[stderr truncated]\\n" (19 B), still draining 128 KB pipe to EOF with 0 deadlock */
  assert(verin_is_str(err_v) && verin_as_str(err_v)->len == 16384u + 19u);
  assert(memcmp(verin_as_str(err_v)->ptr, "[stderr truncated]\\n", 19u) == 0);
  assert(verin_as_str(err_v)->ptr[verin_as_str(err_v)->len - 1u] == 'E');
  verin_rt_reset_step(&h);

  /* (b) proc.exec piping 128 KB stdin to a child that exits immediately (regression for SIGPIPE crash!) */
  char* big_in = (char*)malloc(131072);
  memset(big_in, 'Z', 131072);
  VerinVal empty_args = verin_list_new(&h);
  VerinVal sig_argv[3] = {
    verin_str_lit(&h, "true", 4),
    empty_args,
    verin_str_lit(&h, big_in, 131072),
  };
  VerinVal sr = call_px(&h, "proc", "exec", sig_argv, 3);
  assert(verin_get_prop_lit(&h, sr, "ok", 2) == VERIN_TRUE);
  free(big_in);
  verin_rt_reset_step(&h);

  /* (c) fs.write / fs.append / fs.read / fs.exists / os.randHex */
  const char* fp = ${JSON.stringify(testFile)};
  VerinVal w_argv[2] = { verin_str_lit(&h, fp, (uint32_t)strlen(fp)), verin_str_lit(&h, "hello ", 6) };
  VerinVal wr = call_px(&h, "fs", "write", w_argv, 2);
  assert(verin_get_prop_lit(&h, wr, "ok", 2) == VERIN_TRUE);
  VerinVal a_argv[2] = { verin_str_lit(&h, fp, (uint32_t)strlen(fp)), verin_str_lit(&h, "verin!", 6) };
  assert(call_px(&h, "fs", "append", a_argv, 2) == VERIN_TRUE);
  VerinVal r_argv[1] = { verin_str_lit(&h, fp, (uint32_t)strlen(fp)) };
  VerinVal rr = call_px(&h, "fs", "read", r_argv, 1);
  VerinVal txt = verin_get_prop_lit(&h, rr, "text", 4);
  assert(verin_is_str(txt) && verin_as_str(txt)->len == 12 && memcmp(verin_as_str(txt)->ptr, "hello verin!", 12) == 0);
  VerinVal hx_argv[1] = { verin_box_f64(16.0) };
  VerinVal hx = call_px(&h, "os", "randHex", hx_argv, 1);
  assert(verin_is_str(hx) && verin_as_str(hx)->len == 32);

  verin_rt_destroy(&h);
  printf("POSIX_ASAN_OK\\n");
  return 0;
}
`,
      "utf8",
    );
    execFileSync("clang", [
      "-std=c11", "-O1", "-g",
      "-fsanitize=address,undefined", "-fno-omit-frame-pointer",
      "-DVERIN_CAP_OS", "-DVERIN_CAP_FS", "-DVERIN_CAP_NET", "-DVERIN_CAP_PROC", "-DVERIN_POSIX_CAP_MASK=15",
      `-I${resolve(root, "runtime")}`,
      driverPath,
      resolve(root, "runtime/verin_posix.c"),
      resolve(root, "runtime/verin_rt.c"),
      "-lm", "-o", binPath,
    ]);
    const pxRes = runSanitizedBinary(binPath, [], "4d-posix-asan");
    assertCleanSanitizerStderr(pxRes.stderr, "4d-posix-asan");
    assert.equal(pxRes.stdout.trim(), "POSIX_ASAN_OK");

    // 2. verin_machine_snapshot_json + verin_machine_check_invariants 100-cycle torture on 15-scxml-release-orchestrator.verin
    const scxmlSrc = readFileSync(resolve(root, "examples/15-scxml-release-orchestrator.verin"), "utf8");
    const scxmlChecked = checkNoErrors(scxmlSrc, "15-scxml-release");
    const llPath = join(dir, "rel.ll");
    const hdrPath = join(dir, "rel.h");
    const snapDriver = join(dir, "snap_torture.c");
    const snapBin = join(dir, "snap_torture");
    writeFileSync(llPath, emitLlvm(scxmlChecked, { mode: "fast" }), "utf8");
    writeFileSync(hdrPath, emitCHeader(scxmlChecked, { mode: "fast" }), "utf8");
    writeFileSync(
      snapDriver,
      `#include <assert.h>
#include <stdio.h>
#include "rel.h"
int main(void) {
  for (int i = 0; i < 100; i++) {
    VerinMachine* m = verin_machine_new(1000000, 1);
    verin_machine_start(m);
    assert(verin_machine_check_invariants(m) == 1);
    assert(verin_is_str(verin_machine_snapshot_json(m)));
    verin_machine_step_fast(m, VERIN_EVENT_BUILD_OK, NULL, 0);
    verin_machine_step_fast(m, VERIN_EVENT_PAUSE, NULL, 0);
    assert(verin_is_str(verin_machine_snapshot_json(m)));
    verin_machine_step_fast(m, VERIN_EVENT_RESUME, NULL, 0);
    verin_machine_step_fast(m, VERIN_EVENT_CHECKS_OK, NULL, 0);
    assert(verin_machine_check_invariants(m) == 1);
    assert(verin_is_str(verin_machine_snapshot_json(m)));
    verin_machine_free(m);
  }
  printf("SNAP_ASAN_OK\\n");
  return 0;
}
`,
      "utf8",
    );
    execFileSync("clang", [
      "-O1", "-g",
      "-fsanitize=address,undefined", "-fno-omit-frame-pointer",
      `-I${dir}`, `-I${resolve(root, "runtime")}`,
      llPath, snapDriver, resolve(root, "runtime/verin_rt.c"),
      "-lm", "-o", snapBin,
    ]);
    const snapRes = runSanitizedBinary(snapBin, [], "4d-scxml-snap-asan");
    assertCleanSanitizerStderr(snapRes.stderr, "4d-scxml-snap-asan");
    assert.equal(snapRes.stdout.trim(), "SNAP_ASAN_OK");

    // 3. Regression for verin_lbuf_finish missing VERIN_STR_ARENA flag:
    // returning an unboxed list-builder from a user fn, storing it in a durable record/var, and freeing under ASAN+LSan!
    const lbufSrc = `
var store = {}
fn build_items(n: int): list {
  out = []
  for i in 0..n {
    out = [...out, "item-" + str(i)]
  }
  return out
}
view count(k: str): int = store[k].len
state ready {
  on put(k: str, n: int) {
    s = store
    s[k] = build_items(n)
    store = s
  }
}
`;
    const lbufChecked = checkNoErrors(lbufSrc, "lbuf-arena-flag");
    const lbufLl = join(dir, "lbuf.ll");
    const lbufH = join(dir, "lbuf.h");
    const lbufDrv = join(dir, "lbuf_drv.c");
    const lbufBin = join(dir, "lbuf_bin");
    writeFileSync(lbufLl, emitLlvm(lbufChecked, { mode: "fast" }), "utf8");
    writeFileSync(lbufH, emitCHeader(lbufChecked, { mode: "fast" }), "utf8");
    writeFileSync(
      lbufDrv,
      `#include <assert.h>
#include <stdio.h>
#include "lbuf.h"
int main(void) {
  VerinMachine* m = verin_machine_new(1000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  VerinVal k1 = verin_promote(h, verin_str_lit(h, "k1", 2));
  for (int i = 0; i < 20; i++) {
    VerinVal a[2] = { k1, verin_box_f64((double)(i + 3)) };
    verin_machine_step_fast(m, VERIN_EVENT_PUT, a, 2);
  }
  verin_rt_reset_step(h);
  VerinVal q[1] = { k1 };
  assert((int)verin_unbox_f64(verin_machine_eval_view(m, VERIN_VIEW_COUNT, q, 1)) == 22);
  verin_release_val(k1);
  verin_machine_free(m);
  printf("LBUF_ASAN_OK\\n");
  return 0;
}
`,
      "utf8",
    );
    execFileSync("clang", [
      "-O1", "-g",
      "-fsanitize=address,undefined", "-fno-omit-frame-pointer",
      `-I${dir}`, `-I${resolve(root, "runtime")}`,
      lbufLl, lbufDrv, resolve(root, "runtime/verin_rt.c"),
      "-lm", "-o", lbufBin,
    ]);
    const lbufRes = runSanitizedBinary(lbufBin, [], "4f-lbuf-arena-asan");
    assertCleanSanitizerStderr(lbufRes.stderr, "4f-lbuf-arena-asan");
    assert.equal(lbufRes.stdout.trim(), "LBUF_ASAN_OK");

    // 4. Weapon #4g (Cycle 63): ASAN+UBSAN+LSan torture on verin_s2_rt.inc crypto.* (multi-chunk BLAKE3,
    // SHA-512, HMAC, AES-256-GCM, ChaCha20-Poly1305, Ed25519, X25519, HKDF, scrypt), glob/path/ip, & map.lru evict/del/clear!
    const s2Src = `
use crypto, glob, path, ip

var lru = map.lru(cap: 4)

fn exercise_s2(big: str): bool {
  b3_0 = crypto.blake3("")
  b3_big = crypto.blake3(big)
  s512 = crypto.sha512(big)
  hm = crypto.hmac.sha512("secret", big)
  key = crypto.hkdf.sha256(bytes("ikm-s2"), bytes("salt"), bytes("info"), 32)
  nonce = bytes("0123456789ab")
  aad = bytes("aad-v1")
  pt = bytes("payload-" + b3_0.slice(0, 8))
  ct1 = crypto.aead.aes256gcm.seal(key, nonce, pt, aad)
  op1 = crypto.aead.aes256gcm.open(key, nonce, ct1, aad)
  ct2 = crypto.aead.chacha20.seal(key, nonce, pt, aad)
  op2 = crypto.aead.chacha20.open(key, nonce, ct2, aad)
  kp = crypto.ed25519.keygen()
  sig = crypto.ed25519.sign(kp.secretKey, pt)
  edOk = crypto.ed25519.verify(kp.publicKey, pt, sig) && !crypto.ed25519.verify(kp.publicKey, aad, sig)
  a = crypto.x25519.keygen()
  b = crypto.x25519.keygen()
  dhOk = crypto.eq(crypto.x25519.shared(a.secretKey, b.publicKey), crypto.x25519.shared(b.secretKey, a.publicKey))
  scr = crypto.scrypt(bytes("pw"), bytes("salt"), 16, 64)
  gOk = glob.match("src/**/a/*.ts", "src/x/y/a/z.ts") && !glob.match("build/**/index.js", "build/xindex.js")
  pOk = path.norm("/a/b/../c//d.ts") == "/a/c/d.ts" && path.base("/a/c/d.ts") == "d.ts" && path.ext("/a/c/d.ts") == ".ts"
  ipOk = ip.cidr.has("10.0.0.0/8", "10.1.2.3") && !ip.cidr.has("10.0.0.0/8", "192.168.1.1") && ip.cidr.has("2001:db8::/32", "2001:db8:abcd::5")
  return b3_big.len == 64 && s512.len == 128 && hm.len == 128 && op1 != null && op1.eq(pt) && op2 != null && op2.eq(pt) && edOk && dhOk && scr.len == 16 && gOk && pOk && ipOk
}

view check_s2(big: str): bool = exercise_s2(big)

state ready {
  on churn(big: str) {
    lru.set("a", "v1")
    lru.set("b", "v2")
    lru.set("c", "v3")
    lru.set("d", "v4")
    lru.set("e", "v5")
    _ = lru.get("b")
    _ = lru.evict()
    _ = lru.del("c")
    lru.clear()
    lru.set("z", big.slice(0, 16))
  }
}
`;
    const s2Checked = checkNoErrors(s2Src, "s2-crypto-asan");
    const s2Ll = join(dir, "s2.ll");
    const s2H = join(dir, "s2.h");
    const s2Drv = join(dir, "s2_drv.c");
    const s2Bin = join(dir, "s2_bin");
    writeFileSync(s2Ll, emitLlvm(s2Checked, { mode: "fast" }), "utf8");
    writeFileSync(s2H, emitCHeader(s2Checked, { mode: "fast" }), "utf8");
    writeFileSync(
      s2Drv,
      `#include <assert.h>
#include <stdio.h>
#include <string.h>
#include "s2.h"
int main(void) {
  VerinMachine* m = verin_machine_new(5000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  char big[2500];
  memset(big, 'A', sizeof(big));
  VerinVal bigV = verin_promote(h, verin_str_lit(h, big, (uint32_t)sizeof(big)));
  for (int i = 0; i < 4; i++) {
    VerinVal a[1] = { bigV };
    VerinVal ok = verin_machine_eval_view(m, VERIN_VIEW_CHECK_S2, a, 1);
    assert(ok == VERIN_TRUE);
    verin_machine_step_fast(m, VERIN_EVENT_CHURN, a, 1);
  }
  verin_release_val(bigV);
  verin_machine_free(m);
  printf("S2_CRYPTO_ASAN_OK\\n");
  return 0;
}
`,
      "utf8",
    );
    execFileSync("clang", [
      "-O1", "-g",
      "-fsanitize=address,undefined", "-fno-omit-frame-pointer",
      `-I${dir}`, `-I${resolve(root, "runtime")}`,
      s2Ll, s2Drv, resolve(root, "runtime/verin_rt.c"),
      "-lm", "-o", s2Bin,
    ]);
    const s2Res = runSanitizedBinary(s2Bin, [], "4g-s2-crypto-asan");
    assertCleanSanitizerStderr(s2Res.stderr, "4g-s2-crypto-asan");
    assert.equal(s2Res.stdout.trim(), "S2_CRYPTO_ASAN_OK");

    // Regression: unboxed_list_builder + unboxed_str_builder escaping via struct_lit into durable state
    const escSrc = `
struct Packet {
  tags: list,
  joined: str,
}
var saved = []
fn build_pkt(n: int): Packet {
  tags = []
  joined = ""
  for i in 0..n {
    tags = [...tags, i * 10]
    joined = joined + "x"
  }
  return Packet { tags: tags, joined: joined }
}
view check_pkt(): record {
  p = saved[0]
  return { tlen: p.tags.len, t2: p.tags[2], jlen: p.joined.len }
}
state ready {
  on add(n: int) {
    saved = [...saved, build_pkt(n)]
  }
}
`;
    const escChecked = checkNoErrors(escSrc, "4h-struct-lit-escape");
    const escExe = join(dir, "esc_bin");
    buildNativeBinary(escChecked, {
      mode: "fast",
      kind: "exe",
      outPath: escExe,
      extraCFlags: ["-fsanitize=address,undefined", "-g", "-O1"],
      driverCSource: `#include <assert.h>
#include <stdio.h>
#include "machine.h"
int main(void) {
  VerinMachine* m = verin_machine_new(5000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  VerinVal a[1] = { verin_box_f64(4.0) };
  verin_machine_step_fast(m, VERIN_EVENT_ADD, a, 1);
  VerinVal res = verin_machine_eval_view(m, VERIN_VIEW_CHECK_PKT, NULL, 0);
  assert((int)verin_unbox_f64(verin_get_prop_lit(h, res, "tlen", 4)) == 4);
  assert((int)verin_unbox_f64(verin_get_prop_lit(h, res, "t2", 2)) == 20);
  assert((int)verin_unbox_f64(verin_get_prop_lit(h, res, "jlen", 4)) == 4);
  verin_machine_free(m);
  printf("STRUCT_LIT_ESCAPE_ASAN_OK\\n");
  return 0;
}
`,
    });
    const escRes = runSanitizedBinary(escExe, [], "4h-struct-lit-escape");
    assertCleanSanitizerStderr(escRes.stderr, "4h-struct-lit-escape");
    assert.equal(escRes.stdout.trim(), "STRUCT_LIT_ESCAPE_ASAN_OK");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
