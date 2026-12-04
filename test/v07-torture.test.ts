import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createConnection } from "node:net";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  buildNativeBinary,
  buildNativeBundle,
  check,
  compile,
  CompileError,
  createWasmRtMachine,
  detectLlvmToolchain,
  evalView,
  emitLean4,
  emitSmtLib,
  emitTlaPlus,
  FlowRunner,
  initMachine,
  inspectLiveServiceSocket,
  InvariantViolationError,
  parse,
  runInlineTests,
  stepMachine,
  verifyWasm,
} from "../src/index.ts";
import { LexError } from "../src/lexer.ts";
import { ParseError } from "../src/parser.ts";

const ROOT = resolve(import.meta.dirname, "..");
const RUNTIME_DIR = resolve(ROOT, "runtime");

function hasClang(): boolean {
  try {
    return Boolean(detectLlvmToolchain().clangPath);
  } catch {
    return false;
  }
}

function canLinkAsan(clangPath: string): boolean {
  const dir = mkdtempSync(join(tmpdir(), "verin-torture-asan-"));
  try {
    const cPath = join(dir, "p.c");
    const binPath = join(dir, "p");
    writeFileSync(cPath, "int main(void) { return 0; }\n", "utf8");
    execFileSync(clangPath, ["-fsanitize=address,undefined", cPath, "-o", binPath], { stdio: "pipe" });
    execFileSync(binPath, [], {
      stdio: "pipe",
      env: { ...process.env, ASAN_OPTIONS: "detect_leaks=1:halt_on_error=1" },
    });
    return true;
  } catch {
    return false;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("1. Differential 3-engine parity (Safe WASM == Fast wasm-rt == LLVM Native) across empty/nested quantifiers, shadowing, comptime consts, and multi-assign", () => {
  const src = `
    pure fn buildSquares(n: int): i32[] {
      var arr: i32[] = i32[8]
      for i in 0..n {
        arr[i] = i * i
      }
      return arr
    }

    const squares: i32[] = buildSquares(8)
    const sumSquares: int = squares[0] + squares[1] + squares[2] + squares[3]

    var a, b, c: int
    var i: int = 77
    var slots: i32[] = i32[6]

    invariant forall i in 0..6: slots[i] >= 0 && slots[i] <= 100
    invariant forall k in 5..3: slots[0] == -999
    invariant !(exists k in 5..3: slots[0] == 0)
    invariant forall k in 0..0: false
    invariant !(exists k in 0..0: true)

    view getState(): int { return a * 1000 + b * 100 + c * 10 + i }
    view emptyForallList(): bool { return forall x in []: x > 999 }
    view emptyExistsList(): bool { return exists x in []: x == 0 }
    view emptyInclRange(): bool { return forall k in 5..=4: false }
    view outerIShadowSafe(): int {
      let ok = forall i in 0..4: i >= 0
      return ok ? i : -1
    }
    view nestedMixed(): bool {
      return forall x in 0..3: exists y in 0..3: slots[x] + y >= 0
    }
    view constSum(): int { return sumSquares }
    view squareAt(idx: int): int { return squares[idx] }
    view slotAt(idx: int): int { return slots[idx] }

    state active {
      on resetAll(v: int) {
        a = b = c = v
      }
      on swapAB {
        a, b = b, a
      }
      on rotateABC {
        a, b, c = b, c, a
      }
      on writeSlot(idx: int, val: int) {
        if idx >= 0 && idx < 6 && val >= 0 && val <= 100 {
          slots[idx] = val
        }
      }
    }
  `;

  const events: Array<{ name: string; args: number[] }> = [
    { name: "resetAll", args: [3] },
    { name: "writeSlot", args: [0, 10] },
    { name: "writeSlot", args: [5, 42] },
    { name: "rotateABC", args: [] },
    { name: "swapAB", args: [] },
    { name: "resetAll", args: [1] },
    { name: "writeSlot", args: [2, 99] },
  ];

  // Safe WASM
  const safe = compile(src, { mode: "safe" });
  let snap = initMachine(safe.wasm).snapshot;
  const safeTrace: number[] = [];
  assert.equal(evalView(safe.wasm, snap, "emptyForallList"), true);
  assert.equal(evalView(safe.wasm, snap, "emptyExistsList"), false);
  assert.equal(evalView(safe.wasm, snap, "emptyInclRange"), true);
  assert.equal(evalView(safe.wasm, snap, "outerIShadowSafe"), 77);
  assert.equal(evalView(safe.wasm, snap, "nestedMixed"), true);
  assert.equal(evalView(safe.wasm, snap, "constSum"), 14);
  assert.equal(evalView(safe.wasm, snap, "squareAt", [7]), 49);

  for (const ev of events) {
    snap = stepMachine(safe.wasm, snap, ev).snapshot;
    safeTrace.push(Number(evalView(safe.wasm, snap, "getState")));
    safeTrace.push(Number(evalView(safe.wasm, snap, "slotAt", [0])));
    safeTrace.push(Number(evalView(safe.wasm, snap, "slotAt", [2])));
    safeTrace.push(Number(evalView(safe.wasm, snap, "slotAt", [5])));
  }

  // Fast WASM (wasm-rt)
  const fast = compile(src, { mode: "safe", runtime: "wasm-rt" });
  const fm = createWasmRtMachine(fast.wasm);
  const fastTrace: number[] = [];
  try {
    assert.equal(fm.view("emptyForallList"), true);
    assert.equal(fm.view("emptyExistsList"), false);
    assert.equal(fm.view("emptyInclRange"), true);
    assert.equal(fm.view("outerIShadowSafe"), 77);
    assert.equal(fm.view("nestedMixed"), true);
    assert.equal(fm.view("constSum"), 14);
    assert.equal(fm.view("squareAt", 7), 49);

    for (const ev of events) {
      assert.equal(fm.stepFast(ev.name, ev.args).ok, true);
      fastTrace.push(Number(fm.view("getState")));
      fastTrace.push(Number(fm.view("slotAt", 0)));
      fastTrace.push(Number(fm.view("slotAt", 2)));
      fastTrace.push(Number(fm.view("slotAt", 5)));
    }
  } finally {
    fm.close();
  }
  assert.deepEqual(fastTrace, safeTrace, "Fast wasm-rt diverged from Safe WASM!");

  // LLVM Native
  if (hasClang()) {
    const tc = detectLlvmToolchain();
    const dir = mkdtempSync(join(tmpdir(), "verin-parity3-"));
    try {
      const libPath = join(dir, "libpar.a");
      const hdrPath = join(dir, "par.h");
      buildNativeBinary(safe.checked, { outPath: libPath, headerOutPath: hdrPath, kind: "static", optLevel: "O1", lto: "off" });
      const cPath = join(dir, "run.c");
      const binPath = join(dir, "run");
      writeFileSync(
        cPath,
        `
#include <assert.h>
#include <stdio.h>
#include "verin_rt.h"
#include "par.h"
int main(void) {
  VerinMachine* m = verin_machine_new(1000000, 0);
  verin_machine_start(m);
  assert(verin_view_emptyForallList(m) == true);
  assert(verin_view_emptyExistsList(m) == false);
  assert(verin_view_emptyInclRange(m) == true);
  assert(verin_view_outerIShadowSafe(m) == 77.0);
  assert(verin_view_nestedMixed(m) == true);
  assert(verin_view_constSum(m) == 14.0);
  assert(verin_view_squareAt(m, 7.0) == 49.0);
  VerinVal a1[1] = { verin_box_f64(3) };
  VerinVal a2[2] = { verin_box_f64(0), verin_box_f64(10) };
  VerinVal a3[2] = { verin_box_f64(5), verin_box_f64(42) };
  VerinVal a6[1] = { verin_box_f64(1) };
  VerinVal a7[2] = { verin_box_f64(2), verin_box_f64(99) };
  int evs[7] = { VERIN_EVENT_RESETALL, VERIN_EVENT_WRITESLOT, VERIN_EVENT_WRITESLOT, VERIN_EVENT_ROTATEABC, VERIN_EVENT_SWAPAB, VERIN_EVENT_RESETALL, VERIN_EVENT_WRITESLOT };
  VerinVal* args[7] = { a1, a2, a3, NULL, NULL, a6, a7 };
  int argcs[7] = { 1, 2, 2, 0, 0, 1, 2 };
  for (int k = 0; k < 7; k++) {
    assert(verin_machine_step_fast(m, evs[k], args[k], argcs[k]) == 1);
    printf("%d,%d,%d,%d\\n",
      (int)verin_view_getState(m),
      (int)verin_view_slotAt(m, 0),
      (int)verin_view_slotAt(m, 2),
      (int)verin_view_slotAt(m, 5));
  }
  verin_machine_free(m);
  return 0;
}
`,
        "utf8",
      );
      execFileSync(tc.clangPath, ["-std=c11", "-Wall", "-Wextra", `-I${RUNTIME_DIR}`, `-I${dir}`, cPath, libPath, "-lm", "-o", binPath], { stdio: "pipe" });
      const lines = execFileSync(binPath, [], { encoding: "utf8" }).trim().split("\n");
      const nativeTrace = lines.flatMap((l) => l.split(",").map(Number));
      assert.deepEqual(nativeTrace, safeTrace, "LLVM Native diverged from Safe WASM!");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("2. Adversarial Native FFI torture (NULL guards, malformed JSON, 100x save/restore/clone cycles, 20-emit growth, and 4-thread pthread stress) under ASAN/UBSAN/LSan", { skip: !hasClang() }, () => {
  const tc = detectLlvmToolchain();
  const useAsan = canLinkAsan(tc.clangPath);
  const dir = mkdtempSync(join(tmpdir(), "verin-ffi-torture-"));
  try {
    const src = `
      input maxVal: int = 1000
      var seq: int = 0
      var slots: i32[] = i32[8]
      var tag: str = "boot"
      transient var scratch: int = 99

      invariant forall i in 0..8: slots[i] >= 0 && slots[i] <= maxVal

      view getSeq(): int { return seq }
      view getSlot(i: int): int { return slots[i] }
      view getScratch(): int { return scratch }

      state running {
        on work(idx: int, v: int) {
          if idx >= 0 && idx < 8 {
            slots[idx] = v
            seq += 1
            scratch += 1
            tag = "step:" + str(seq)
            emit tick { idx: idx, v: v, seq: seq }
          }
        }
        on burst(n: int) {
          for k in 0..n {
            emit tick { idx: k % 8, v: k, seq: seq }
          }
        }
      }
    `;
    const { checked } = compile(src);
    const libPath = join(dir, "libtorture.a");
    const hdrPath = join(dir, "torture.h");
    const sanFlags = useAsan ? ["-fsanitize=address,undefined", "-fno-omit-frame-pointer"] : [];
    buildNativeBinary(checked, {
      outPath: libPath,
      headerOutPath: hdrPath,
      kind: "static",
      optLevel: "O1",
      lto: "off",
      noCache: true,
      extraCFlags: sanFlags,
    });

    const cPath = join(dir, "torture.c");
    const binPath = join(dir, "torture");
    writeFileSync(
      cPath,
      `
#define _POSIX_C_SOURCE 200809L
#include <assert.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "verin_rt.h"
#include "torture.h"

typedef struct {
  VerinMachine* m;
  int tid;
} ThreadArg;

static void* worker_thread(void* raw) {
  ThreadArg* ta = (ThreadArg*)raw;
  for (int i = 0; i < 150; i++) {
    int slot = (ta->tid + i) % 8;
    int val = ta->tid * 100 + (i % 90);
    VerinVal args[2] = { verin_box_f64((double)slot), verin_box_f64((double)val) };
    assert(verin_machine_step_fast(ta->m, VERIN_EVENT_WORK, args, 2) == 1);
    if ((i % 25) == 0) {
      size_t need = 0;
      assert(verin_machine_save(ta->m, NULL, 0, &need) == -5);
      uint8_t* buf = (uint8_t*)malloc(need);
      size_t got = 0;
      assert(verin_machine_save(ta->m, buf, need, &got) == 0);
      assert(verin_machine_restore(ta->m, buf, got) == 0);
      /* transient var MUST reset to declared default 99 after restore! */
      assert(verin_view_getScratch(ta->m) == 99.0);
      free(buf);
      verin_machine_clear_emits(ta->m);
    }
  }
  assert(verin_view_getSeq(ta->m) == 151.0); /* 1 before clone + 150 steps */
  return NULL;
}

int main(void) {
  /* 1. NULL safety checks */
  size_t out_len = 0;
  assert(verin_machine_save(NULL, NULL, 0, &out_len) == -1);
  assert(verin_machine_restore(NULL, (const uint8_t*)"{}", 2) == -1);
  assert(verin_machine_clone(NULL) == NULL);
  assert(verin_machine_emit_count(NULL) == 0);
  assert(verin_machine_state_id(NULL) == -1);
  assert(verin_machine_is_done(NULL) == 0);
  verin_machine_free(NULL);

  VerinMachine* m = verin_machine_new(1000000, 0);
  verin_machine_start(m);

  /* 2. Adversarial malformed JSON inputs into restore & set_inputs_json */
  const char* bads[] = {
    "", "{", "{bad", "{\\"state\\":\\"running\\",\\"rootVars\\":[1,2",
    "{\\"a\\":\\"unterminated", "[]", "123", "null", "true", "{\\"x\\":}",
    "{\\"state\\":\\"running\\",\\"rootVars\\":{\\"slots\\":[1,2,3",
    "{\\"maxVal\\":10} trailing", "{\\"maxVal\\":NaN}", "{\\"maxVal\\":1.}",
    "{\\"a\\":[1,]}"
  };
  for (size_t i = 0; i < sizeof(bads) / sizeof(bads[0]); i++) {
    int32_t rc = verin_machine_restore(m, (const uint8_t*)bads[i], strlen(bads[i]));
    assert(rc < 0);
    int32_t irc = verin_machine_set_inputs_json(m, (const uint8_t*)bads[i], strlen(bads[i]));
    assert(irc == -1);
  }
  /* 2b. Deeply nested JSON (>128 depth) must fail closed without stack overflow */
  {
    char deep[512];
    for (int i = 0; i < 200; i++) deep[i] = '[';
    for (int i = 0; i < 200; i++) deep[200 + i] = ']';
    deep[400] = '\\0';
    assert(verin_machine_restore(m, (const uint8_t*)deep, 400) < 0);
    assert(verin_machine_set_inputs_json(m, (const uint8_t*)deep, 400) == -1);
  }

  /* 3. Emit growth past initial buffer capacity (20 emits) + empty emit_json */
  verin_machine_clear_emits(m);
  assert(verin_machine_emit_count(m) == 0);
  size_t elen = 0;
  assert(verin_machine_emit_json(m, NULL, 0, &elen) == -5);
  assert(elen == 2); /* "[]" */
  uint8_t ebuf[8];
  size_t egot = 0;
  assert(verin_machine_emit_json(m, ebuf, sizeof(ebuf), &egot) == 0);
  assert(egot == 2 && memcmp(ebuf, "[]", 2) == 0);

  /* Trigger emit buffer realloc growth (8 -> 16 -> 32) in a single step */
  {
    VerinVal bn[1] = { verin_box_f64(20.0) };
    assert(verin_machine_step_fast(m, VERIN_EVENT_BURST, bn, 1) == 1);
  }
  assert(verin_machine_emit_count(m) == 20);
  assert(verin_machine_emit_json(m, NULL, 0, &elen) == -5);
  assert(elen > 100);
  uint8_t* big_e = (uint8_t*)malloc(elen);
  assert(verin_machine_emit_json(m, big_e, elen, &egot) == 0);
  assert(egot == elen);
  free(big_e);
  verin_machine_clear_emits(m);
  assert(verin_machine_emit_count(m) == 0);

  for (int i = 0; i < 20; i++) {
    VerinVal a[2] = { verin_box_f64((double)(i % 8)), verin_box_f64((double)(i + 1)) };
    assert(verin_machine_step_fast(m, VERIN_EVENT_WORK, a, 2) == 1);
    assert(verin_machine_emit_count(m) == 1);
  }
  verin_machine_clear_emits(m);
  assert(verin_machine_emit_count(m) == 0);

  /* 4. 100x save -> restore -> clone -> free leak check */
  for (int iter = 0; iter < 100; iter++) {
    size_t need = 0;
    assert(verin_machine_save(m, NULL, 0, &need) == -5);
    uint8_t* buf = (uint8_t*)malloc(need);
    size_t got = 0;
    assert(verin_machine_save(m, buf, need, &got) == 0);
    VerinMachine* c = verin_machine_clone(m);
    assert(c != NULL);
    assert(verin_machine_restore(c, buf, got) == 0);
    assert(verin_view_getSeq(c) == 20.0);
    verin_machine_free(c);
    free(buf);
  }

  /* 5. 4-thread concurrent pthread isolation test on cloned machines! */
  VerinMachine* base = verin_machine_new(1000000, 0);
  verin_machine_start(base);
  VerinVal initA[2] = { verin_box_f64(0), verin_box_f64(7) };
  assert(verin_machine_step_fast(base, VERIN_EVENT_WORK, initA, 2) == 1);

  pthread_t tids[4];
  ThreadArg targs[4];
  for (int t = 0; t < 4; t++) {
    targs[t].m = verin_machine_clone(base);
    targs[t].tid = t + 1;
    assert(pthread_create(&tids[t], NULL, worker_thread, &targs[t]) == 0);
  }
  for (int t = 0; t < 4; t++) {
    assert(pthread_join(tids[t], NULL) == 0);
    verin_machine_free(targs[t].m);
  }
  /* Base machine MUST remain completely untouched after 600 concurrent mutations across 4 threads! */
  assert(verin_view_getSeq(base) == 1.0);
  assert(verin_view_getSlot(base, 0) == 7.0);

  verin_machine_free(base);
  verin_machine_free(m);
  puts("TORTURE_FFI_PTHREADS_OK");
  return 0;
}
`,
      "utf8",
    );
    execFileSync(
      tc.clangPath,
      ["-std=c11", "-Wall", "-Wextra", "-pthread", ...sanFlags, `-I${RUNTIME_DIR}`, `-I${dir}`, cPath, libPath, "-lm", "-o", binPath],
      { stdio: "pipe" },
    );
    const out = execFileSync(binPath, [], {
      encoding: "utf8",
      env: {
        ...process.env,
        ASAN_OPTIONS: "detect_leaks=1:halt_on_error=1",
        UBSAN_OPTIONS: "print_stacktrace=1:halt_on_error=1",
      },
    });
    assert.match(out, /TORTURE_FFI_PTHREADS_OK/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("3. Adversarial native host fn tests (NULL table trap, NULL fn-ptr trap, param-dependent ensures trap, and clone user_data override)", { skip: !hasClang() }, () => {
  const tc = detectLlvmToolchain();
  const useAsan = canLinkAsan(tc.clangPath);
  const dir = mkdtempSync(join(tmpdir(), "verin-hostfn-adv-"));
  try {
    const src = `
      host fn allocInRange(lo: i32, hi: i32): i32
        ensures result >= lo && result <= hi

      var lastVal: int = 0
      view getLast(): int { return lastVal }

      state ready {
        on grab(lo: int, hi: int) {
          lastVal = allocInRange(lo, hi)
        }
      }
    `;
    const { checked } = compile(src);
    const libPath = join(dir, "libadv.a");
    const hdrPath = join(dir, "adv.h");
    const sanFlags = useAsan ? ["-fsanitize=address,undefined", "-fno-omit-frame-pointer"] : [];
    buildNativeBinary(checked, {
      outPath: libPath,
      headerOutPath: hdrPath,
      kind: "static",
      symbolPrefix: "adv_",
      optLevel: "O1",
      lto: "off",
      noCache: true,
      extraCFlags: sanFlags,
    });

    const cPath = join(dir, "adv_host.c");
    const binPath = join(dir, "adv_host");
    writeFileSync(
      cPath,
      `
#include <assert.h>
#include <stdio.h>
#include <string.h>
#include "verin_rt.h"
#include "adv.h"

static double ret_val(void* ud, double lo, double hi) {
  (void)lo; (void)hi;
  return *(double*)ud;
}

int main(int argc, char** argv) {
  const char* mode = argc > 1 ? argv[1] : "ok";
  VerinMachine* m = adv_machine_new(100000, 0);
  adv_machine_start(m);

  VerinVal args[2] = { verin_box_f64(10), verin_box_f64(20) };

  if (strcmp(mode, "null_table") == 0) {
    /* Calling host fn with NULL table MUST trap cleanly */
    adv_machine_step_fast(m, ADV_EVENT_GRAB, args, 2);
    return 0;
  }
  if (strcmp(mode, "null_slot") == 0) {
    AdvHostFns empty = { NULL };
    adv_machine_set_host_fns(m, &empty, NULL);
    adv_machine_step_fast(m, ADV_EVENT_GRAB, args, 2);
    return 0;
  }
  if (strcmp(mode, "below_lo") == 0) {
    double v = 9.0; /* < lo(10) -> violates ensures result >= lo! */
    AdvHostFns fns = { ret_val };
    adv_machine_set_host_fns(m, &fns, &v);
    adv_machine_step_fast(m, ADV_EVENT_GRAB, args, 2);
    return 0;
  }
  if (strcmp(mode, "above_hi") == 0) {
    double v = 21.0; /* > hi(20) -> violates ensures result <= hi! */
    AdvHostFns fns = { ret_val };
    adv_machine_set_host_fns(m, &fns, &v);
    adv_machine_step_fast(m, ADV_EVENT_GRAB, args, 2);
    return 0;
  }

  /* Happy path + clone user_data independence */
  double v1 = 15.0;
  double v2 = 18.0;
  AdvHostFns fns = { ret_val };
  adv_machine_set_host_fns(m, &fns, &v1);
  assert(adv_machine_step_fast(m, ADV_EVENT_GRAB, args, 2) == 1);
  assert(adv_view_getLast(m) == 15.0);

  VerinMachine* c = adv_machine_clone(m);
  adv_machine_set_host_fns(c, &fns, &v2);
  assert(adv_machine_step_fast(c, ADV_EVENT_GRAB, args, 2) == 1);
  assert(adv_view_getLast(c) == 18.0);
  assert(adv_view_getLast(m) == 15.0);

  adv_machine_free(c);
  adv_machine_free(m);
  puts("ADV_HOSTFN_OK");
  return 0;
}
`,
      "utf8",
    );
    execFileSync(
      tc.clangPath,
      ["-std=c11", "-Wall", "-Wextra", ...sanFlags, `-I${RUNTIME_DIR}`, `-I${dir}`, cPath, libPath, "-lm", "-o", binPath],
      { stdio: "pipe" },
    );

    // Happy path
    const okOut = execFileSync(binPath, ["ok"], {
      encoding: "utf8",
      env: { ...process.env, ASAN_OPTIONS: "detect_leaks=1:halt_on_error=1" },
    });
    assert.match(okOut, /ADV_HOSTFN_OK/);

    // All 4 hostile modes must trap non-zero!
    for (const mode of ["null_table", "null_slot", "below_lo", "above_hi"]) {
      const r = spawnSync(binPath, [mode], { encoding: "utf8" });
      assert.notEqual(r.status, 0, `Mode '${mode}' should have trapped non-zero!`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("4. 6-module static archive bundle (colliding names + forall + host fn) links cleanly with single verin_rt_init and passes ASAN/LSan", { skip: !hasClang() }, () => {
  const tc = detectLlvmToolchain();
  const useAsan = canLinkAsan(tc.clangPath);
  const dir = mkdtempSync(join(tmpdir(), "verin-6mod-"));
  try {
    const prefixes = ["mm_cow", "mm_slab", "vfs_dentry", "net_tcp", "sched_cfs", "ipc_pipe"];
    const modules = prefixes.map((pfx, idx) => {
      const mult = idx + 1;
      const src = `
        var slots: i32[] = i32[4; ${mult}]
        var count: int = 0
        invariant forall i in 0..4: slots[i] >= 0
        view score(): int { return slots[0] + count }
        state active {
          on step(n: int) {
            slots[0] = slots[0] + n * ${mult}
            count += 1
          }
        }
      `;
      return { checked: compile(src).checked, prefix: pfx };
    });

    const bundleA = join(dir, "libos_core.a");
    const bundleH = join(dir, "os_core.h");
    const sanFlags = useAsan ? ["-fsanitize=address,undefined", "-fno-omit-frame-pointer"] : [];
    buildNativeBundle(modules, {
      outPath: bundleA,
      headerOutPath: bundleH,
      kind: "static",
      optLevel: "O1",
      lto: "off",
      noCache: true,
      extraCFlags: sanFlags,
    });

    const nmOut = execFileSync("nm", ["-g", "--defined-only", bundleA], { encoding: "utf8" });
    for (const pfx of prefixes) {
      assert.match(nmOut, new RegExp(`\\b${pfx}_machine_new\\b`));
      assert.match(nmOut, new RegExp(`\\b${pfx}_view_score\\b`));
    }
    assert.doesNotMatch(nmOut, /\bverin_machine_new\b/);
    assert.equal((nmOut.match(/\bverin_rt_init\b/g) ?? []).length, 1);

    const cPath = join(dir, "os_host.c");
    const binPath = join(dir, "os_host");
    writeFileSync(
      cPath,
      `
#include <assert.h>
#include <stdio.h>
#include "verin_rt.h"
#include "os_core.h"

int main(void) {
  VerinVal d[1] = { verin_box_f64(2) };
  ${prefixes
    .map(
      (p, i) => `
  VerinMachine* m_${i} = ${p}_machine_new(100000, 0);
  ${p}_machine_start(m_${i});
  assert(${p}_view_score(m_${i}) == ${(i + 1).toFixed(1)});
  assert(${p}_machine_step_fast(m_${i}, ${p.toUpperCase()}_EVENT_STEP, d, 1) == 1);
  assert(${p}_view_score(m_${i}) == ${(i + 1 + 2 * (i + 1) + 1).toFixed(1)});
  ${p}_machine_free(m_${i});`,
    )
    .join("\n")}
  puts("SIX_MODULE_OK");
  return 0;
}
`,
      "utf8",
    );
    execFileSync(
      tc.clangPath,
      ["-std=c11", "-Wall", "-Wextra", ...sanFlags, `-I${RUNTIME_DIR}`, `-I${dir}`, cPath, bundleA, "-lm", "-o", binPath],
      { stdio: "pipe" },
    );
    const out = execFileSync(binPath, [], {
      encoding: "utf8",
      env: { ...process.env, ASAN_OPTIONS: "detect_leaks=1:halt_on_error=1" },
    });
    assert.match(out, /SIX_MODULE_OK/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("5. Compile-time const edge cases (chained consts, break/continue, wraparound, recursion depth cap, oversized array cap)", () => {
  const src = `
    pure fn sumUntil(limit: int): int {
      var acc: int = 0
      var n: int = 0
      while n < 100 {
        n += 1
        if n % 2 == 0 { continue }
        if n > limit { break }
        acc += n
      }
      return acc
    }
    pure fn wrapByte(x: int): u8[] {
      var b: u8[] = u8[2]
      b[0] = x
      b[1] = x + 1
      return b
    }
    const oddSum: int = sumUntil(9)
    const doubled: int = oddSum * 2
    const wrapped: u8[] = wrapByte(255)

    view getDoubled(): int { return doubled }
    view getWrapped(i: int): int { return wrapped[i] }
    state ready { on noop {} }
  `;
  const c = compile(src);
  const snap = initMachine(c.wasm).snapshot;
  assert.equal(evalView(c.wasm, snap, "getDoubled"), 50); // (1+3+5+7+9)*2
  assert.equal(evalView(c.wasm, snap, "getWrapped", [0]), 255);
  assert.equal(evalView(c.wasm, snap, "getWrapped", [1]), 0);

  // Recursion depth > 64 fails cleanly at compile time
  assert.throws(
    () =>
      compile(`
        pure fn deep(n: int): int {
          if n <= 0 { return 0 }
          return 1 + deep(n - 1)
        }
        const x: int = deep(80)
        state ready { on noop {} }
      `),
    /call stack depth exceeded/i,
  );

  // Oversized compile-time typed array (> 65536) fails cleanly
  assert.throws(
    () =>
      compile(`
        pure fn huge(): i32[] { return i32[100000] }
        const x: i32[] = huge()
        state ready { on noop {} }
      `),
    /exceeds 65536/i,
  );

  // Referencing mutable var in const fails cleanly
  assert.throws(
    () =>
      compile(`
        var dyn: int = 5
        const bad: int = dyn + 1
        state ready { on noop {} }
      `),
    /must be pure and compile-time constant/i,
  );
});

test("6. Nested simulate scope isolation, mock contract violation detection, and multi-host-fn BFS counterexample", () => {
  const src = `
    host fn checkQuota(n: i32): bool
    host fn allocSlot(k: i32): i32
      ensures result >= -1 && result < 4

    var used: i32[] = i32[4]
    invariant forall i in 0..4: used[i] >= 0 && used[i] <= 1

    view isUsed(i: int): int { return used[i] }

    state ready {
      on reserve {
        if checkQuota(1) {
          let s = allocSlot(1)
          if s >= 0 {
            used[s] = 1
          }
        }
      }
    }

    test "nested simulate scopes do not leak inner mocks to outer scope" {
      simulate(seed: 1) {
        mock checkQuota(n) => true
        mock allocSlot(k) => 1

        simulate(seed: 2) {
          mock allocSlot(k) => 3
          mInner = start()
          mInner.send(reserve)
          assert mInner.isUsed(3) == 1
          assert mInner.isUsed(1) == 0
        }

        mOuter = start()
        mOuter.send(reserve)
        assert mOuter.isUsed(1) == 1
        assert mOuter.isUsed(3) == 0
      }
    }

    test "out-of-contract mock fails test cleanly via ensures check" {
      simulate(seed: 3) {
        mock checkQuota(n) => true
        mock allocSlot(k) => 99
        m = start()
        m.send(reserve)
      }
    }
  `;

  const suite = runInlineTests(src);
  assert.equal(suite.results[0]?.passed, true, `Nested scope test failed: ${suite.results[0]?.error}`);
  assert.equal(suite.results[1]?.passed, false, "Out-of-contract mock should have failed via ensures!");
  assert.match(suite.results[1]?.error ?? "", /violated ensures/);

  // Multi-host-fn BFS verification passes for guarded version
  const okProof = verifyWasm(compile(src).wasm, { maxDepth: 3, maxStates: 80 });
  assert.equal(okProof.ok, true);
  assert.equal(okProof.assumptions?.length, 2);
});

test("7. Flow supervise sliding-window expiration + crash recovery inside drain() wire routing", () => {
  const src = `
    machine Producer {
      state ready {
        on fire(v: int) { emit out(v) }
      }
    }
    machine Consumer {
      var total: int = 0
      invariant total >= 0
      state ready {
        on msg(v: int) {
          total = total + v
        }
      }
    }
    flow Wired {
      supervise {
        strategy: restForOne
        maxRestarts: 2
        window: 5s
        onEscalate: halt
      }
      prod = Producer
      cons = Consumer
      prod.out ==> cons.msg
    }
  `;
  let now = 1000;
  const runner = new FlowRunner(parse(src), undefined, { clockNow: () => now });

  // Normal wired delivery
  runner.send("prod", { name: "fire", args: [10] });
  assert.equal(runner.summary().nodes.cons.rootVars.total, 10);

  // Crash downstream consumer INSIDE drain() twice within 5s -> both recovered!
  runner.send("prod", { name: "fire", args: [-99] });
  assert.equal(runner.summary().nodes.cons.restarts, 1);
  assert.equal(runner.summary().nodes.cons.rootVars.total, 0);

  now += 1000;
  runner.send("prod", { name: "fire", args: [-99] });
  assert.equal(runner.summary().nodes.cons.restarts, 2);

  // Advance clock past 5s sliding window -> old timestamps expire -> 3rd crash recovers cleanly instead of halting!
  now += 6000;
  runner.send("prod", { name: "fire", args: [-99] });
  assert.equal(runner.summary().nodes.cons.restarts, 3);
  assert.equal(runner.halted, false);

  // Consumer continues working cleanly after recovery
  runner.send("prod", { name: "fire", args: [25] });
  assert.equal(runner.summary().nodes.cons.rootVars.total, 25);
});

test("8. Live verin service inspect handles 20 rapid connections, abrupt client disconnect (SIGPIPE safety), and atomic snapshot on SIGTERM", { skip: !hasClang() }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "verin-inspect-stress-"));
  const binPath = join(dir, "stress-svc");
  const sockPath = join(dir, "inspect.sock");
  const snapPath = join(dir, "snap.json");
  let child: ReturnType<typeof spawn> | null = null;
  try {
    const src = `
      use os, net, fs
      var ticks: int = 0
      view health(): str { return "ok" }
      view tickCount(): int { return ticks }
      state serving {
        on tick {
          ticks += 1
          os.sleepMs(5)
        }
      }
    `;
    const { checked } = compile(src);
    buildNativeBinary(checked, {
      outPath: binPath,
      kind: "app",
      optLevel: "O1",
      lto: "off",
      allowCapabilities: ["os", "net", "fs"],
    });

    child = spawn(binPath, ["--inspect-socket", sockPath, "--snapshot", snapPath], { stdio: "pipe" });
    const deadline = Date.now() + 3000;
    while (!existsSync(sockPath) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.ok(existsSync(sockPath));

    // Abrupt client disconnect (tests SIGPIPE immunity)
    const rogue = createConnection({ path: sockPath });
    rogue.on("error", () => {});
    rogue.destroy();

    // 20 rapid inspect queries (mix of parallel batches + sequential)
    let prevTicks = 0;
    for (let batch = 0; batch < 5; batch++) {
      const results = await Promise.all([
        inspectLiveServiceSocket(sockPath),
        inspectLiveServiceSocket(sockPath),
        inspectLiveServiceSocket(sockPath),
        inspectLiveServiceSocket(sockPath),
      ]);
      for (const r of results) {
        assert.equal(r.ok, true);
        assert.equal((r.views as any).health, "ok");
        const tcVal = Number((r.views as any).tickCount);
        assert.ok(tcVal >= prevTicks, `tickCount went backwards: ${tcVal} < ${prevTicks}`);
        prevTicks = Math.max(prevTicks, tcVal);
      }
    }
    assert.ok(prevTicks >= 1);

    const exitP = new Promise<number | null>((res) => child!.once("exit", (code) => res(code)));
    child.kill("SIGTERM");
    assert.equal(await exitP, 0);
    assert.equal(existsSync(sockPath), false);
    assert.equal(existsSync(snapPath), true);
    const saved = JSON.parse(readFileSync(snapPath, "utf8"));
    assert.equal(saved.state, "serving");
    assert.ok(Number(saved.rootVars.ticks) >= prevTicks);
  } finally {
    if (child && child.exitCode === null) child.kill("SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  }
});

test("9. Deterministic fuzzing (500 mutations) across all v0.7.0 syntax constructs produces zero uncaught exceptions", () => {
  const seeds = [
    `
      host fn pmmAlloc(order: int): int ensures result >= -1 && result < 64
      pure fn sq(x: int): int { return x * x }
      const tbl: i32[] = i32[4]
      var a, b: int
      var slots: i32[] = i32[4]
      invariant forall i in 0..4: slots[i] >= 0
      invariant !(exists j in 0..4: slots[j] < 0)
      state idle {
        on go(x: int) {
          a = b = x
          a, b = b, a
          let p = pmmAlloc(0)
          if p >= 0 { slots[0] = sq(2) }
        }
      }
      test "sim" {
        simulate(seed: 7) {
          mock pmmAlloc(order) => order + 1
          send(go(3))
          assert state == "idle"
          assert invariantsHold
        }
      }
    `,
    `
      flow pipeline {
        node a: "./a.verin"
        node b: "./b.verin"
        wire a.out -> b.in
        supervise {
          strategy: restForOne
          maxRestarts: 3
          window: 10s
          onEscalate: drain
        }
      }
    `,
  ];

  // Mulberry32 PRNG
  let s = 0x70702026 >>> 0;
  const rng = () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const tokens = [
    "forall", "exists", "pure", "host", "ensures", "const", "simulate", "mock",
    "supervise", "strategy", "oneForOne", "oneForAll", "restForOne", "onEscalate",
    "=>", "..", "..=", "=", ",", ":", "{", "}", "(", ")", "[", "]", "\n", "0", "-1",
    "\"", "'", "/*", "//", "&&", "||", "!", "?", "var", "in", "return",
  ];

  let parsedCount = 0;
  for (let i = 0; i < 500; i++) {
    let mut = seeds[i % seeds.length]!;
    const ops = 1 + Math.floor(rng() * 5);
    for (let op = 0; op < ops; op++) {
      const kind = Math.floor(rng() * 4);
      const pos = Math.floor(rng() * Math.max(1, mut.length));
      if (kind === 0) {
        // insert keyword/punctuation
        const tok = tokens[Math.floor(rng() * tokens.length)]!;
        mut = mut.slice(0, pos) + " " + tok + " " + mut.slice(pos);
      } else if (kind === 1) {
        // delete slice
        const delLen = 1 + Math.floor(rng() * 16);
        mut = mut.slice(0, pos) + mut.slice(pos + delLen);
      } else if (kind === 2) {
        // truncate
        mut = mut.slice(0, pos);
      } else {
        // byte flip
        const ch = String.fromCharCode(32 + Math.floor(rng() * 95));
        mut = mut.slice(0, pos) + ch + mut.slice(pos + 1);
      }
    }

    try {
      const prog = parse(mut);
      parsedCount++;
      try {
        check(prog);
      } catch (e) {
        if (!(e instanceof CompileError)) {
          throw new Error(`Uncaught non-CompileError in check() on iter ${i}: ${String(e)}\nInput:\n${mut}`);
        }
      }
    } catch (e) {
      if (!(e instanceof LexError) && !(e instanceof ParseError) && !(e instanceof CompileError)) {
        throw new Error(`Uncaught exception in parse() on iter ${i}: ${String(e)}\nInput:\n${mut}`);
      }
    }
  }
  assert.ok(parsedCount > 0, "expected at least some fuzz mutations to parse");
});

test("10. End-to-end CLI `verin test` with v0.7.0 features + Lean 4 / TLA+ / Z3 formal export consistency", () => {
  const dir = mkdtempSync(join(tmpdir(), "verin-v07-e2e-"));
  try {
    const src = `
      host fn fetchLimit(tier: int): int ensures result >= 10 && result <= 100
      pure fn doubled(n: int): int { return n * 2 }
      const baseQuota: int = doubled(5)

      var used: int = 0
      var cap: int = baseQuota
      var slots: i32[] = i32[4]

      invariant used >= 0 && used <= cap
      invariant forall i in 0..4: slots[i] >= 0

      state ready {
        on setTier(t: int) {
          let lim = fetchLimit(t)
          if lim >= used {
            cap = lim
          }
        }
        on consume(amt: int) {
          if amt > 0 && used + amt <= cap {
            used += amt
            slots[0] = used
          }
        }
      }

      test "cli simulate with pure const + host mock" {
        simulate(seed: 123) {
          mock fetchLimit(tier) => tier == 1 ? 50 : 20
          send(setTier(1))
          send(consume(25))
          assert state == "ready"
          assert invariantsHold
        }
      }
    `;
    const filePath = join(dir, "quota.verin");
    writeFileSync(filePath, src, "utf8");

    const cliRes = spawnSync(process.execPath, [resolve(ROOT, "src/cli.ts"), "test", filePath], {
      encoding: "utf8",
    });
    assert.equal(cliRes.status, 0, `verin test failed:\n${cliRes.stdout}\n${cliRes.stderr}`);
    assert.match(cliRes.stdout + cliRes.stderr, /PASS|1\/1|passed/i);

    const { checked } = compile(src);
    const lean = emitLean4(checked);
    const tla = emitTlaPlus(checked);
    const smt = emitSmtLib(checked);

    // Every formal backend must represent both the forall quantifier and the host fn contract
    assert.match(lean, /axiom\s+fetchLimit/);
    assert.match(lean, /forall|∀/);
    assert.match(tla, /fetchLimit_Domain/);
    assert.match(tla, /\\A/);
    assert.match(smt, /\(declare-fun\s+fetchLimit/);
    assert.match(smt, /\(forall/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
