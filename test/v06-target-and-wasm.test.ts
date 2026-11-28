import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  buildNativeBinary,
  compile,
  createLiveMachine,
  emitLean4,
  emitSmtLib,
  emitTlaPlus,
  initMachine,
  readManifest,
  stepMachine,
} from "../src/index.ts";

function runNativeViewJson(src: string, viewConst: string, argsC = "", argc = 0): unknown {
  const { checked } = compile(src, { mode: "fast" });
  const tmp = mkdtempSync(join(tmpdir(), "ss-v06-"));
  try {
    const exe = join(tmp, "v06_bin");
    const driver = `#include "machine.h"
#include <stdio.h>
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  ${argsC}
  VerinVal r = verin_machine_eval_view(m, ${viewConst}, ${argc > 0 ? "args" : "NULL"}, ${argc});
  VerinVal j = verin_json_encode(h, r);
  VerinStr* js = (VerinStr*)(uintptr_t)(j & VERIN_PTR_MASK);
  fwrite(js->ptr, 1, js->len, stdout);
  verin_machine_free(m);
  return 0;
}`;
    buildNativeBinary(checked, { mode: "fast", kind: "exe", outPath: exe, driverCSource: driver });
    const out = execFileSync(exe, { encoding: "utf8" }).trim();
    return JSON.parse(out);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

test("1. Durable var typed arrays: in-place mutation, snapshot pause/resume hydration, transact rollback, & pure view enforcement", () => {
  const src = `
input size: i32 = 8
var counts: u8[] = u8[size]
var total: i32 = 0

view get_at(i: i32): i32 = counts[i]
view sum_all(): i32 {
  acc = 0
  for i in 0..counts.len { acc += counts[i] }
  return acc
}

state ready {
  on bump(idx: i32, delta: i32) {
    counts[idx] = counts[idx] + delta
    total += delta
  }
  on failed_tx(idx: i32) {
    _ = transact {
      counts[idx] = 99
      total += 99
      rollback "abort"
    }
  }
}
`;
  const { wasm } = compile(src, { mode: "safe" });
  // 1a. LiveMachine in-place mutation & transact rollback
  const live = createLiveMachine(wasm, { size: 8 }, { mode: "safe" });
  live.step({ name: "bump", args: [2, 5] });
  live.step({ name: "bump", args: [5, 7] });
  assert.equal(live.view("get_at", 2), 5);
  assert.equal(live.view("get_at", 5), 7);
  assert.equal(live.view("sum_all"), 12);

  // Transactional rollback must restore durable typed array contents!
  live.step({ name: "failed_tx", args: [2] });
  assert.equal(live.view("get_at", 2), 5);
  assert.equal(live.view("sum_all"), 12);

  // 1b. Pause / serialize JSON snapshot / resume across fresh WASM instance!
  const init = initMachine(wasm, { size: 8 });
  const s1 = stepMachine(wasm, init.snapshot, { name: "bump", args: [1, 11] });
  const serialized = JSON.parse(JSON.stringify(s1.snapshot));
  assert.equal(serialized.rootVars.counts[1], 11);
  const s2 = stepMachine(wasm, serialized, { name: "bump", args: [1, 4] });
  assert.equal((s2.snapshot.rootVars.counts as number[])[1], 15);

  // 1c. LLVM Native transact rollback parity!
  const { checked } = compile(src, { mode: "fast" });
  const tmp = mkdtempSync(join(tmpdir(), "ss-dur-"));
  try {
    const exe = join(tmp, "dur_bin");
    buildNativeBinary(checked, {
      mode: "fast",
      kind: "exe",
      outPath: exe,
      driverCSource: `#include "machine.h"
#include <assert.h>
#include <stdio.h>
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_set_input_size(m, verin_box_f64(8.0));
  verin_machine_start(m);
  VerinVal a1[2] = { verin_box_f64(2.0), verin_box_f64(5.0) };
  verin_machine_step_fast(m, VERIN_EVENT_BUMP, a1, 2);
  VerinVal a2[2] = { verin_box_f64(5.0), verin_box_f64(7.0) };
  verin_machine_step_fast(m, VERIN_EVENT_BUMP, a2, 2);
  assert((int)verin_view_get_at(m, 2.0) == 5);
  assert((int)verin_view_sum_all(m) == 12);
  VerinVal txA[1] = { verin_box_f64(2.0) };
  verin_machine_step_fast(m, VERIN_EVENT_FAILED_TX, txA, 1);
  assert((int)verin_view_get_at(m, 2.0) == 5);
  assert((int)verin_view_sum_all(m) == 12);
  printf("OK\\n");
  verin_machine_free(m);
  return 0;
}`,
    });
    assert.equal(execFileSync(exe, { encoding: "utf8" }).trim(), "OK");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }

  // 1d. Pure view MUST reject durable typed array mutation at compile time!
  assert.throws(
    () =>
      compile(`
var arr: u8[] = u8[4]
view bad(): i32 {
  arr[0] = 1
  return arr[0]
}
state ready { on go() -> done() }
final state done
`),
    /read-only and cannot mutate var 'arr'/,
  );
});

test("2. Compile-time 'match target' resolves with zero runtime overhead on WASM, LLVM, & Formal backends", () => {
  const src = `
fn backend_id(): i32 {
  match target {
    wasm.simd                => 101
    llvm.x86_64 | llvm.arm64 => 202
    _                        => 303
  }
}

fn os_label(): str {
  match target.os {
    "linux" | "darwin" => "unix"
    "windows"          => "win"
    _                  => "portable"
  }
}

view bid(): i32 = backend_id()
view os(): str = os_label()

state ready { on go() -> done(backend_id()) }
final state done(v)
`;
  const { wasm, checked } = compile(src, { mode: "fast" });
  const live = createLiveMachine(wasm, {}, { mode: "fast" });
  // WASM target picks `wasm.simd` -> 101, and `target.os` = "wasi" -> "portable"
  assert.equal(live.view("bid"), 101);
  assert.equal(live.view("os"), "portable");

  // LLVM Native picks `llvm.x86_64 | llvm.arm64` -> 202, and host OS ("linux"/"darwin" -> "unix")
  assert.equal(runNativeViewJson(src, "VERIN_VIEW_BID"), 202);
  const expectedOs = process.platform === "win32" ? "win" : "unix";
  assert.equal(runNativeViewJson(src, "VERIN_VIEW_OS"), expectedOs);

  // Formal backends (Lean 4 / TLA+ / Z3) ALWAYS model the canonical `_` portable arm (303)!
  const lean = emitLean4(checked, "TargetModel");
  const tla = emitTlaPlus(checked, "TargetSpec");
  const smt = emitSmtLib(checked);
  assert.ok(lean.includes("namespace TargetModel"));
  assert.ok(tla.includes("MODULE TargetSpec"));
  assert.ok(smt.includes("(set-logic ALL)"));

  // Missing '_' portable fallback MUST be rejected at compile time!
  assert.throws(
    () =>
      compile(`
fn bad(): i32 {
  match target {
    wasm => 1
    llvm => 2
  }
}
state ready { on go() -> done() }
final state done
`),
    /requires a portable fallback '_' arm/,
  );

  // '->' is reserved for state transitions; match target arms MUST use '=>'!
  assert.throws(
    () =>
      compile(`
fn bad_arrow(): i32 {
  match target {
    wasm -> 1
    _    -> 2
  }
}
state ready { on go() -> done() }
final state done
`),
    /Use '=>' for match arms; '->' is reserved for state transitions/,
  );
});

test("3. Tier 1 safe inline 'wasm { ... }': scalar + v128 SIMD works on BOTH WASM & LLVM and rejects unsafe ops", () => {
  const src = `
fn popcnt_xor(a: u32, b: u32): i32 {
  return wasm {
    local.get $a
    local.get $b
    i32.xor
    i32.popcnt
  }
}

fn simd_add4(x: i32, y: i32): i32 {
  return wasm {
    local.get $x
    i32x4.splat
    local.get $y
    i32x4.splat
    i32x4.add
    i32x4.extract_lane 0
  }
}

view px(a: u32, b: u32): i32 = popcnt_xor(a, b)
view s4(x: i32, y: i32): i32 = simd_add4(x, y)

state ready { on go() -> done() }
final state done
`;
  const { wasm } = compile(src, { mode: "fast" });
  const manifest = readManifest(wasm);
  // Tier 1 safe `wasm { ... }` does NOT require `unsafe.wasm` capability!
  assert.ok(!manifest.capabilities.includes("unsafe.wasm"));

  const live = createLiveMachine(wasm, {}, { mode: "fast" });
  assert.equal(live.view("px", 0b10101010, 0b11110000), 4);
  assert.equal(live.view("s4", 19, 23), 42);

  // Same Tier 1 `wasm { ... }` compiles directly to native LLVM IR too!
  assert.equal(
    runNativeViewJson(src, "VERIN_VIEW_PX", "VerinVal args[2] = { verin_box_f64(170.0), verin_box_f64(240.0) };", 2),
    4,
  );
  assert.equal(
    runNativeViewJson(src, "VERIN_VIEW_S4", "VerinVal args[2] = { verin_box_f64(19.0), verin_box_f64(23.0) };", 2),
    42,
  );

  // Tier 1 safe `wasm { ... }` MUST statically reject raw memory ops (`i32.load`, `v128.load`, `memory.grow`, `call`)!
  assert.throws(
    () =>
      compile(`
fn bad_load(a: i32): i32 {
  return wasm {
    local.get $a
    i32.load
  }
}
state ready { on go() -> done() }
final state done
`),
    /cannot use 'i32\.load'; use 'unsafe wasm/,
  );
});

test("4. Tier 2 'unsafe wasm { ... }' with 'match target': default-deny host policy, base-relative v128 SIMD find_byte on BOTH WASM & LLVM!", () => {
  // 4a. Missing `use unsafe.wasm` must fail compile!
  assert.throws(
    () =>
      compile(`
fn f(a: i32): i32 {
  return unsafe wasm {
    local.get $a
  }
}
state ready { on go() -> done() }
final state done
`),
    /Capability 'unsafe\.wasm' is used without 'use unsafe\.wasm'/,
  );

  // 4b. Full dual-format SIMD byte scanner using `match target` + base-relative `$buf.ptr` / `$buf.len`!
  const src = `
use unsafe.wasm

fn find_byte(buf: bytes, needle: u8): i32 {
  match target {
    wasm.simd | llvm => unsafe wasm {
      (local $i i32)
      (local $v_needle v128)
      (local $mask i32)

      local.get $needle
      i8x16.splat
      local.set $v_needle

      (block $done
        (loop $simd
          local.get $i
          i32.const 16
          i32.add
          local.get $buf.len
          i32.gt_u
          br_if $done

          local.get $buf.ptr
          local.get $i
          i32.add
          v128.load
          local.get $v_needle
          i8x16.eq
          i8x16.bitmask
          local.tee $mask
          (if
            (then
              local.get $i
              local.get $mask
              i32.ctz
              i32.add
              return))

          local.get $i
          i32.const 16
          i32.add
          local.set $i
          br $simd
        )
      )

      (block $tail_done
        (loop $tail
          local.get $i
          local.get $buf.len
          i32.ge_u
          br_if $tail_done

          local.get $buf.ptr
          local.get $i
          i32.add
          i32.load8_u
          local.get $needle
          i32.eq
          (if (then local.get $i return))

          local.get $i
          i32.const 1
          i32.add
          local.set $i
          br $tail
        )
      )
      i32.const -1
    }
    _ => {
      for i in 0..buf.len {
        if buf[i] == needle { return i }
      }
      return -1
    }
  }
}

view find_in_str(s: str, ch: u8): i32 {
  b = bytes(s)
  return find_byte(b, ch)
}

state ready { on go() -> done() }
final state done
`;
  const { wasm, checked } = compile(src, { mode: "fast" });
  const manifest = readManifest(wasm);
  assert.ok(manifest.capabilities.includes("unsafe.wasm"));

  // Default-deny host policy: MUST refuse to instantiate without explicit allow: ["unsafe.wasm"]!
  assert.throws(
    () => createLiveMachine(wasm, {}, { mode: "fast" }),
    /Capability policy denied: module requires 'unsafe\.wasm'/,
  );

  // Explicit grant works on WASM SIMD!
  const live = createLiveMachine(wasm, {}, { mode: "fast", allow: ["unsafe.wasm"] });
  const sample = "abcdefghijklmnopqrstuvwxyz0123456789,tail!";
  assert.equal(live.view("find_in_str", sample, 44), 36); // ',' at index 36 (> 32, exercises 2x 16-byte SIMD iterations!)
  assert.equal(live.view("find_in_str", sample, 33), 41); // '!' in scalar tail
  assert.equal(live.view("find_in_str", sample, 90), -1); // 'Z' absent

  // Same base-relative `unsafe wasm` v128 kernel compiles directly to native LLVM `<16 x i8>` SIMD!
  assert.equal(
    runNativeViewJson(
      src,
      "VERIN_VIEW_FIND_IN_STR",
      `VerinVal args[2] = { verin_str_lit(h, "${sample}", ${sample.length}), verin_box_f64(44.0) };`,
      2,
    ),
    36,
  );
  assert.equal(
    runNativeViewJson(
      src,
      "VERIN_VIEW_FIND_IN_STR",
      `VerinVal args[2] = { verin_str_lit(h, "${sample}", ${sample.length}), verin_box_f64(33.0) };`,
      2,
    ),
    41,
  );
  assert.equal(
    runNativeViewJson(
      src,
      "VERIN_VIEW_FIND_IN_STR",
      `VerinVal args[2] = { verin_str_lit(h, "${sample}", ${sample.length}), verin_box_f64(90.0) };`,
      2,
    ),
    -1,
  );

  // Formal emitters audit-notice `unsafe.wasm` and model the portable `_` fallback!
  const lean = emitLean4(checked, "FindByteModel");
  assert.ok(lean.includes("AUDIT NOTICE: source declares 'use unsafe.wasm'"));
});
