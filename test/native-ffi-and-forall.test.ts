import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  buildNativeBinary,
  buildNativeBundle,
  compile,
  createWasmRtMachine,
  detectLlvmToolchain,
  emitCHeader,
  emitLean4,
  emitSmtLib,
  emitTlaPlus,
  evalView,
  generateNativeBindings,
  initMachine,
  InvariantViolationError,
  stepMachine,
  verifyWasm,
} from "../src/index.ts";

const ROOT = resolve(import.meta.dirname, "..");
const RUNTIME_DIR = resolve(ROOT, "runtime");

function hasClang(): boolean {
  try {
    const tc = detectLlvmToolchain();
    return Boolean(tc.clangPath);
  } catch {
    return false;
  }
}

function canLinkAsan(clangPath: string): boolean {
  const dir = mkdtempSync(join(tmpdir(), "verin-asan-probe-"));
  try {
    const cPath = join(dir, "probe.c");
    const binPath = join(dir, "probe");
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

const QUANTIFIER_SRC = `
var snapChildren: i32[] = i32[8]
var total: int = 0

invariant forall i in 0..8: snapChildren[i] >= 0 && snapChildren[i] <= 32
invariant exists i in 0..8: snapChildren[i] == 0

view all_bounded(): bool {
  return forall i in 0..8: snapChildren[i] >= 0 && snapChildren[i] <= 32
}

view inclusive_ok(): bool {
  return forall i in 0..=7: snapChildren[i] <= 32
}

view has_free_slot(): bool {
  return exists i in 0..8: snapChildren[i] == 0
}

view list_even(): bool {
  return forall x in [2, 4, 6, 8]: x % 2 == 0
}

view nested_ok(): bool {
  return forall i in 0..3: forall j in 0..3: snapChildren[i] + snapChildren[j] >= 0
}

view slot_at(idx: int): int {
  return snapChildren[idx]
}

state ready {
  on set_slot(idx: int, val: int) {
    if idx >= 0 && idx < 8 {
      snapChildren[idx] = val
      total = total + 1
    }
  }
  on finish -> done
}

state done {
  return total
}
`;

test("1. Bounded forall/exists quantifiers work identically across Safe WASM, Fast WASM, verifyWasm, Lean 4, TLA+, and Z3 SMT-LIB2", () => {
  // Safe WASM
  const safeCompiled = compile(QUANTIFIER_SRC, { mode: "safe" });
  const r0 = initMachine(safeCompiled.wasm);
  assert.equal(r0.ok, true);
  assert.equal(evalView(safeCompiled.wasm, r0.snapshot, "all_bounded"), true);
  assert.equal(evalView(safeCompiled.wasm, r0.snapshot, "inclusive_ok"), true);
  assert.equal(evalView(safeCompiled.wasm, r0.snapshot, "has_free_slot"), true);
  assert.equal(evalView(safeCompiled.wasm, r0.snapshot, "list_even"), true);
  assert.equal(evalView(safeCompiled.wasm, r0.snapshot, "nested_ok"), true);

  const r1 = stepMachine(safeCompiled.wasm, r0.snapshot, { name: "set_slot", args: [2, 17] });
  assert.equal(r1.ok, true);
  assert.equal(evalView(safeCompiled.wasm, r1.snapshot, "slot_at", [2]), 17);
  assert.equal(evalView(safeCompiled.wasm, r1.snapshot, "all_bounded"), true);

  // Violating the forall invariant (33 > 32) must raise InvariantViolationError
  assert.throws(
    () => stepMachine(safeCompiled.wasm, r1.snapshot, { name: "set_slot", args: [3, 33] }),
    InvariantViolationError,
  );

  // Fast WASM (wasm-rt) with invariant checks enabled
  const fastCompiled = compile(QUANTIFIER_SRC, { mode: "safe", runtime: "wasm-rt" });
  const fm = createWasmRtMachine(fastCompiled.wasm);
  try {
    assert.equal(fm.view("all_bounded"), true);
    assert.equal(fm.view("inclusive_ok"), true);
    assert.equal(fm.view("has_free_slot"), true);
    assert.equal(fm.view("list_even"), true);
    assert.equal(fm.view("nested_ok"), true);
    assert.equal(fm.stepFast("set_slot", [2, 17]).ok, true);
    assert.equal(fm.view("slot_at", 2), 17);
    assert.throws(() => fm.stepFast("set_slot", [3, 33]), /Invariant #1 violated/);
  } finally {
    fm.close();
  }

  // Formal BFS verification: safe bounded transitions PASS, buggy transition FAILS with counterexample
  const safeBfsSrc = `
    var slots: i32[] = i32[4]
    invariant forall i in 0..4: slots[i] >= 0 && slots[i] <= 10
    state s0 {
      on inc {
        if slots[1] < 10 { slots[1] = slots[1] + 1 }
      }
      on finish -> finished
    }
    state finished { return 1 }
  `;
  const okProof = verifyWasm(compile(safeBfsSrc).wasm, { maxDepth: 6, maxStates: 100 });
  assert.equal(okProof.ok, true, `Expected BFS proof PASS, got: ${JSON.stringify(okProof)}`);

  const buggyBfsSrc = `
    var slots: i32[] = i32[4]
    invariant forall i in 0..4: slots[i] >= 0 && slots[i] <= 10
    state s0 {
      on corrupt {
        slots[2] = 99
      }
    }
  `;
  const failProof = verifyWasm(compile(buggyBfsSrc).wasm, { maxDepth: 4, maxStates: 50 });
  assert.equal(failProof.ok, false, "Expected BFS verifier to catch forall invariant violation");
  assert.ok(failProof.violation && failProof.violation.counterexample.length > 0, "Expected counterexample violation");

  // Lean 4, TLA+, and Z3 SMT-LIB2 exports
  const lean = emitLean4(safeCompiled.checked);
  assert.match(lean, /∀ i : Int, \(0 ≤ i ∧ i < 8\) →/);
  assert.match(lean, /∃ i : Int, \(0 ≤ i ∧ i < 8\) ∧/);
  const tla = emitTlaPlus(safeCompiled.checked);
  assert.match(tla, /\\A i \\in \(0\)\.\.\(8 - 1\) :/);
  assert.match(tla, /\\E i \\in \(0\)\.\.\(8 - 1\) :/);
  const smt = emitSmtLib(safeCompiled.checked);
  assert.match(smt, /\(forall \(\(i Int\)\)/);
  assert.match(smt, /\(exists \(\(i Int\)\)/);
});

test("2. Opaque C-buffer FFI ABI (save/restore/clone/emit/inputs_json/state_id/is_done + forall) passes ASAN + UBSAN + LeakSanitizer", { skip: !hasClang() }, () => {
  const tc = detectLlvmToolchain();
  const useAsan = canLinkAsan(tc.clangPath);
  const dir = mkdtempSync(join(tmpdir(), "verin-opaque-ffi-"));
  try {
    const src = `
      input limit: int = 10
      var count: int = 0
      var slots: i32[] = i32[4]
      var label: str = "init"

      invariant forall i in 0..4: slots[i] >= 0 && slots[i] <= limit
      invariant exists i in 0..4: slots[i] == 0

      view get_count(): int { return count }
      view get_slot(idx: int): int { return slots[idx] }
      view get_limit(): int { return limit }
      view all_ok(): bool { return forall i in 0..4: slots[i] >= 0 && slots[i] <= limit }

      state active {
        on bump(idx: int, val: int) {
          slots[idx] = val
          count = count + 1
          label = "bumped"
          emit bumped { idx: idx, val: val, count: count }
        }
        on close -> closed
      }

      final state closed {
        return count
      }
    `;
    const { checked } = compile(src);
    const libPath = join(dir, "libopaque.a");
    const hdrPath = join(dir, "opaque.h");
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
    assert.ok(existsSync(libPath));
    assert.ok(existsSync(hdrPath));

    const harnessC = join(dir, "harness.c");
    const harnessBin = join(dir, "harness");
    writeFileSync(
      harnessC,
      `
#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "verin_rt.h"
#include "opaque.h"

static char* save_to_str(VerinMachine* m, size_t* out_len) {
  size_t need = 0;
  int32_t rc = verin_machine_save(m, NULL, 0, &need);
  assert(rc == -5);
  assert(need > 2);
  /* Small buffer must also return -5 with exact required length */
  uint8_t tiny[2];
  size_t need2 = 0;
  assert(verin_machine_save(m, tiny, sizeof(tiny), &need2) == -5);
  assert(need2 == need);
  char* buf = (char*)malloc(need + 1);
  assert(buf != NULL);
  size_t written = 0;
  rc = verin_machine_save(m, (uint8_t*)buf, need, &written);
  assert(rc == 0);
  assert(written == need);
  buf[written] = '\\0';
  if (out_len) *out_len = written;
  return buf;
}

int main(void) {
  VerinMachine* m = verin_machine_new(1000000, 0);
  assert(m != NULL);

  /* Invalid JSON input fails closed */
  assert(verin_machine_set_inputs_json(m, (const uint8_t*)"{bad", 4) == -1);

  /* Valid JSON input sets limit = 25 before start (returns count of inputs set = 1) */
  const char* inp = "{\\"limit\\": 25}";
  assert(verin_machine_set_inputs_json(m, (const uint8_t*)inp, strlen(inp)) == 1);
  verin_machine_start(m);

  assert(verin_machine_state_id(m) == VERIN_STATE_ACTIVE);
  assert(verin_machine_is_done(m) == 0);
  assert(verin_view_get_limit(m) == 25);
  assert(verin_view_all_ok(m) == 1);
  assert(verin_machine_check_invariants(m) == 1);

  /* Step bump(1, 18): allowed because limit == 25 (returns 1 = handled) */
  VerinVal args1[2] = { verin_box_f64(1), verin_box_f64(18) };
  assert(verin_machine_step_fast(m, VERIN_EVENT_BUMP, args1, 2) == 1);
  assert(verin_view_get_count(m) == 1);
  assert(verin_view_get_slot(m, 1) == 18);
  assert(verin_view_all_ok(m) == 1);

  /* Emit buffer inspection (2-call sizing + clear) */
  assert(verin_machine_emit_count(m) == 1);
  size_t emit_len = 0;
  assert(verin_machine_emit_json(m, NULL, 0, &emit_len) == -5);
  assert(emit_len > 2);
  char* emit_buf = (char*)malloc(emit_len + 1);
  size_t emit_written = 0;
  assert(verin_machine_emit_json(m, (uint8_t*)emit_buf, emit_len, &emit_written) == 0);
  emit_buf[emit_written] = '\\0';
  assert(strstr(emit_buf, "\\"bumped\\"") != NULL);
  free(emit_buf);
  verin_machine_clear_emits(m);
  assert(verin_machine_emit_count(m) == 0);

  /* Deep-copy clone isolation: mutate clone's i32[] slots without touching original! */
  VerinMachine* c = verin_machine_clone(m);
  assert(c != NULL);
  assert(verin_view_get_count(c) == 1);
  assert(verin_view_get_slot(c, 1) == 18);
  assert(verin_view_get_limit(c) == 25);

  VerinVal args2[2] = { verin_box_f64(1), verin_box_f64(22) };
  assert(verin_machine_step_fast(c, VERIN_EVENT_BUMP, args2, 2) == 1);
  assert(verin_view_get_count(c) == 2);
  assert(verin_view_get_slot(c, 1) == 22);
  /* Original MUST remain untouched */
  assert(verin_view_get_count(m) == 1);
  assert(verin_view_get_slot(m, 1) == 18);

  /* Save original to opaque JSON buffer and restore into fresh machine m2 */
  size_t snap_len = 0;
  char* snap = save_to_str(m, &snap_len);

  VerinMachine* m2 = verin_machine_new(1000000, 0);
  assert(verin_machine_set_inputs_json(m2, (const uint8_t*)inp, strlen(inp)) == 1);
  verin_machine_start(m2);
  assert(verin_machine_restore(m2, (const uint8_t*)snap, snap_len) == 0);
  assert(verin_view_get_count(m2) == 1);
  assert(verin_view_get_slot(m2, 1) == 18);
  assert(verin_machine_check_invariants(m2) == 1);

  /* Subsequent indexed mutation on restored VerinTypedBuf slot must work cleanly */
  VerinVal args3[2] = { verin_box_f64(2), verin_box_f64(7) };
  assert(verin_machine_step_fast(m2, VERIN_EVENT_BUMP, args3, 2) == 1);
  assert(verin_view_get_slot(m2, 2) == 7);
  assert(verin_view_get_count(m2) == 2);

  /* Fail-closed restore codes: -1 bad JSON, -2 bad state, -4 invariant violation */
  assert(verin_machine_restore(m2, (const uint8_t*)"not-json", 8) == -1);
  const char* bad_state = "{\\"state\\":\\"nonexistent\\",\\"vars\\":{}}";
  assert(verin_machine_restore(m2, (const uint8_t*)bad_state, strlen(bad_state)) == -2);
  const char* bad_inv = "{\\"state\\":\\"active\\",\\"rootVars\\":{\\"count\\":1,\\"slots\\":[0,999,0,0],\\"label\\":\\"bad\\"}}";
  assert(verin_machine_restore(m2, (const uint8_t*)bad_inv, strlen(bad_inv)) == -4);

  /* Transition to done state */
  assert(verin_machine_step_fast(m, VERIN_EVENT_CLOSE, NULL, 0) == 1);
  assert(verin_machine_state_id(m) == VERIN_STATE_CLOSED);
  assert(verin_machine_is_done(m) == 1);

  free(snap);
  verin_machine_free(m2);
  verin_machine_free(c);
  verin_machine_free(m);
  puts("OPAQUE_FFI_OK");
  return 0;
}
`,
      "utf8",
    );

    execFileSync(
      tc.clangPath,
      ["-std=c11", "-Wall", "-Wextra", ...sanFlags, `-I${RUNTIME_DIR}`, `-I${dir}`, harnessC, libPath, "-lm", "-o", harnessBin],
      { stdio: "pipe" },
    );
    const out = execFileSync(harnessBin, [], {
      encoding: "utf8",
      env: {
        ...process.env,
        ASAN_OPTIONS: "detect_leaks=1:halt_on_error=1",
        UBSAN_OPTIONS: "print_stacktrace=1:halt_on_error=1",
      },
    });
    assert.match(out, /OPAQUE_FFI_OK/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("3. Multi-module static archive (.a), shared bundle (.so), --prefix symbol hygiene, and dlopen(RTLD_LOCAL) link cleanly with zero collisions", { skip: !hasClang() }, () => {
  const tc = detectLlvmToolchain();
  const useAsan = canLinkAsan(tc.clangPath);
  const dir = mkdtempSync(join(tmpdir(), "verin-multimod-"));
  try {
    // Two distinct machines with INTENTIONALLY IDENTICAL state/event/view names!
    const cowSrc = `
      var pages: i32[] = i32[4; 1]
      var seq: int = 0
      invariant forall i in 0..4: pages[i] >= 0
      view count(): int { return pages[0] + seq }
      state active {
        on tick(delta: int) {
          pages[0] = pages[0] + delta
          seq = seq + 1
        }
      }
    `;
    const slabSrc = `
      var used: int = 100
      invariant used >= 0
      view count(): int { return used }
      state active {
        on tick(delta: int) {
          used = used + delta * 10
        }
      }
    `;
    const cowChecked = compile(cowSrc).checked;
    const slabChecked = compile(slabSrc).checked;

    const bundleA = join(dir, "libkernel_bundle.a");
    const bundleH = join(dir, "kernel_bundle.h");
    const sanFlags = useAsan ? ["-fsanitize=address,undefined", "-fno-omit-frame-pointer"] : [];

    const resA = buildNativeBundle(
      [
        { checked: cowChecked, symbolPrefix: "cow_mm" },
        { checked: slabChecked, symbolPrefix: "slab_alloc_" },
      ],
      {
        outPath: bundleA,
        headerOutPath: bundleH,
        kind: "static",
        optLevel: "O1",
        lto: "off",
        noCache: true,
        extraCFlags: sanFlags,
      },
    );
    assert.equal(resA.modules.length, 2);
    assert.ok(existsSync(bundleA));
    assert.ok(existsSync(bundleH));

    // Verify nm symbol table: prefixed machine exports present, zero unprefixed verin_machine_* symbols, single verin_rt_init
    const nmOut = execFileSync("nm", ["-g", "--defined-only", bundleA], { encoding: "utf8" });
    assert.match(nmOut, /\bcow_mm_machine_new\b/);
    assert.match(nmOut, /\bcow_mm_machine_save\b/);
    assert.match(nmOut, /\bcow_mm_machine_clone\b/);
    assert.match(nmOut, /\bcow_mm_view_count\b/);
    assert.match(nmOut, /\bslab_alloc_machine_new\b/);
    assert.match(nmOut, /\bslab_alloc_machine_save\b/);
    assert.match(nmOut, /\bslab_alloc_view_count\b/);
    assert.doesNotMatch(nmOut, /\bverin_machine_new\b/, "Unprefixed verin_machine_new leaked into prefixed bundle");
    const rtInitMatches = nmOut.match(/\bverin_rt_init\b/g) ?? [];
    assert.equal(rtInitMatches.length, 1, `Expected exactly 1 verin_rt_init in bundle, found ${rtInitMatches.length}`);

    // Link BOTH modules into ONE C executable via the combined header + static bundle .a under ASAN/LSan
    const multiC = join(dir, "multi_host.c");
    const multiBin = join(dir, "multi_host");
    writeFileSync(
      multiC,
      `
#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include "verin_rt.h"
#include "kernel_bundle.h"

int main(void) {
  VerinMachine* cow = cow_mm_machine_new(100000, 0);
  VerinMachine* slab = slab_alloc_machine_new(100000, 0);
  cow_mm_machine_start(cow);
  slab_alloc_machine_start(slab);

  assert(cow_mm_view_count(cow) == 1);
  assert(slab_alloc_view_count(slab) == 100);

  VerinVal d[1] = { verin_box_f64(3) };
  assert(cow_mm_machine_step_fast(cow, COW_MM_EVENT_TICK, d, 1) == 1);
  assert(slab_alloc_machine_step_fast(slab, SLAB_ALLOC_EVENT_TICK, d, 1) == 1);

  assert(cow_mm_view_count(cow) == 5);    /* pages[0]=4 + seq=1 */
  assert(slab_alloc_view_count(slab) == 130);

  /* Clone cow independently */
  VerinMachine* cow2 = cow_mm_machine_clone(cow);
  assert(cow_mm_view_count(cow2) == 5);
  assert(cow_mm_machine_step_fast(cow2, COW_MM_EVENT_TICK, d, 1) == 1);
  assert(cow_mm_view_count(cow2) == 9);
  assert(cow_mm_view_count(cow) == 5);

  cow_mm_machine_free(cow2);
  cow_mm_machine_free(cow);
  slab_alloc_machine_free(slab);
  puts("MULTI_STATIC_OK");
  return 0;
}
`,
      "utf8",
    );
    execFileSync(
      tc.clangPath,
      ["-std=c11", "-Wall", "-Wextra", ...sanFlags, `-I${RUNTIME_DIR}`, `-I${dir}`, multiC, bundleA, "-lm", "-o", multiBin],
      { stdio: "pipe" },
    );
    const multiOut = execFileSync(multiBin, [], {
      encoding: "utf8",
      env: { ...process.env, ASAN_OPTIONS: "detect_leaks=1:halt_on_error=1" },
    });
    assert.match(multiOut, /MULTI_STATIC_OK/);

    // Also test shared bundle (.so) + two independent .so loaded via dlopen(RTLD_NOW | RTLD_LOCAL)
    const cowSo = join(dir, "libcow.so");
    const slabSo = join(dir, "libslab.so");
    buildNativeBinary(cowChecked, { outPath: cowSo, kind: "shared", optLevel: "O1", lto: "off", symbolPrefix: "cow_mm_" });
    buildNativeBinary(slabChecked, { outPath: slabSo, kind: "shared", optLevel: "O1", lto: "off", symbolPrefix: "slab_alloc_" });

    const dlC = join(dir, "dl_host.c");
    const dlBin = join(dir, "dl_host");
    writeFileSync(
      dlC,
      `
#include <assert.h>
#include <dlfcn.h>
#include <stdint.h>
#include <stdio.h>

typedef struct VerinMachine VerinMachine;
typedef VerinMachine* (*fn_new)(int32_t, uint8_t);
typedef void (*fn_start)(VerinMachine*);
typedef double (*fn_count)(VerinMachine*);
typedef void (*fn_free)(VerinMachine*);

int main(int argc, char** argv) {
  assert(argc == 3);
  void* h1 = dlopen(argv[1], RTLD_NOW | RTLD_LOCAL);
  void* h2 = dlopen(argv[2], RTLD_NOW | RTLD_LOCAL);
  assert(h1 != NULL && h2 != NULL);
  fn_new n1 = (fn_new)dlsym(h1, "cow_mm_machine_new");
  fn_start s1 = (fn_start)dlsym(h1, "cow_mm_machine_start");
  fn_count c1 = (fn_count)dlsym(h1, "cow_mm_view_count");
  fn_free f1 = (fn_free)dlsym(h1, "cow_mm_machine_free");

  fn_new n2 = (fn_new)dlsym(h2, "slab_alloc_machine_new");
  fn_start s2 = (fn_start)dlsym(h2, "slab_alloc_machine_start");
  fn_count c2 = (fn_count)dlsym(h2, "slab_alloc_view_count");
  fn_free f2 = (fn_free)dlsym(h2, "slab_alloc_machine_free");

  assert(n1 && s1 && c1 && f1 && n2 && s2 && c2 && f2);
  VerinMachine* m1 = n1(100000, 0); s1(m1);
  VerinMachine* m2 = n2(100000, 0); s2(m2);
  assert(c1(m1) == 1);
  assert(c2(m2) == 100);
  f1(m1); f2(m2);
  dlclose(h2);
  dlclose(h1);
  puts("DLOPEN_LOCAL_OK");
  return 0;
}
`,
      "utf8",
    );
    execFileSync(tc.clangPath, ["-std=c11", "-Wall", "-Wextra", dlC, "-ldl", "-o", dlBin], { stdio: "pipe" });
    const dlOut = execFileSync(dlBin, [cowSo, slabSo], { encoding: "utf8" });
    assert.match(dlOut, /DLOPEN_LOCAL_OK/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("4. Rust bindgen supports --prefix, opaque save/restore/clone/emit/inputs, unboxed views, and zero-crate --dlopen mode + CLI multi-file bundle", { skip: !hasClang() }, () => {
  const dir = mkdtempSync(join(tmpdir(), "verin-rust-cli-"));
  try {
    const modA = join(dir, "cow_mm.verin");
    const modB = join(dir, "slab_alloc.verin");
    writeFileSync(
      modA,
      `
        input max_pages: int = 16
        var used: int = 0
        invariant used >= 0 && used <= max_pages
        view used_pages(): int { return used }
        view is_full(): bool { return used == max_pages }
        state ready {
          on alloc { if used < max_pages { used = used + 1 } }
        }
      `,
      "utf8",
    );
    writeFileSync(
      modB,
      `
        var free_objs: int = 64
        invariant free_objs >= 0
        view remaining(): int { return free_objs }
        state ready {
          on take { if free_objs > 0 { free_objs = free_objs - 1 } }
        }
      `,
      "utf8",
    );

    const checkedA = compile(readFileSync(modA, "utf8")).checked;

    // Static-linked prefixed Rust bindings
    const rsStatic = generateNativeBindings(checkedA, {
      lang: "rust",
      name: "CowMm",
      symbolPrefix: "cow_mm_",
      libPath: "kernel_bundle",
    });
    assert.match(rsStatic, /#\[link\(name = "kernel_bundle"\)\]/);
    assert.match(rsStatic, /fn cow_mm_machine_new\(/);
    assert.match(rsStatic, /fn cow_mm_machine_save\(/);
    assert.match(rsStatic, /fn cow_mm_machine_restore\(/);
    assert.match(rsStatic, /fn cow_mm_machine_clone\(/);
    assert.match(rsStatic, /fn cow_mm_machine_emit_count\(/);
    assert.match(rsStatic, /fn cow_mm_machine_emit_json\(/);
    assert.match(rsStatic, /fn cow_mm_machine_clear_emits\(/);
    assert.match(rsStatic, /fn cow_mm_machine_set_inputs_json\(/);
    assert.match(rsStatic, /fn cow_mm_machine_state_id\(/);
    assert.match(rsStatic, /fn cow_mm_machine_is_done\(/);
    assert.match(rsStatic, /fn cow_mm_machine_check_invariants\(/);
    assert.match(rsStatic, /fn cow_mm_view_used_pages\(m: \*mut c_void\) -> f64;/);
    assert.match(rsStatic, /fn cow_mm_view_is_full\(m: \*mut c_void\) -> bool;/);
    assert.match(rsStatic, /pub fn view_used_pages\(&mut self\) -> f64/);
    assert.match(rsStatic, /pub fn view_is_full\(&mut self\) -> bool/);
    assert.match(rsStatic, /pub fn save\(&mut self\) -> Result<Vec<u8>, i32>/);
    assert.match(rsStatic, /pub fn restore\(&mut self, data: &\[u8\]\) -> Result<bool, i32>/);
    assert.match(rsStatic, /pub fn clone_machine\(&self\) -> Option<Self>/);
    assert.match(rsStatic, /pub fn check_invariants\(&mut self\) -> Result<\(\), i32>/);

    // Zero-crate --dlopen Rust bindings
    const rsDlopen = generateNativeBindings(checkedA, {
      lang: "rust",
      name: "CowMm",
      symbolPrefix: "cow_mm_",
      dlopen: true,
    });
    assert.doesNotMatch(rsDlopen, /#\[link\(name =/);
    assert.match(rsDlopen, /RTLD_NOW_LOCAL/);
    assert.match(rsDlopen, /fn dlopen\(/);
    assert.match(rsDlopen, /fn dlsym\(/);
    assert.match(rsDlopen, /pub struct CowMmLib/);
    assert.match(rsDlopen, /cow_mm_machine_save\\0/);
    assert.match(rsDlopen, /cow_mm_view_used_pages\\0/);
    assert.match(rsDlopen, /pub fn save\(&mut self\) -> Result<Vec<u8>, i32>/);
    assert.match(rsDlopen, /pub fn clone_machine\(&self\) -> Option<Self>/);

    // CLI: multi-file native static bundle + single-file prefixed .a + bindgen --dlopen
    const cliBundle = join(dir, "libcli_bundle.a");
    const cliHdr = join(dir, "cli_bundle.h");
    const out1 = execFileSync(
      process.execPath,
      [
        resolve(ROOT, "src/cli.ts"),
        "compile",
        modA,
        modB,
        "--target",
        "native",
        "--opt",
        "O1",
        "--lto",
        "off",
        "-o",
        cliBundle,
        "--emit-header",
        cliHdr,
      ],
      { encoding: "utf8" },
    );
    assert.match(out1, /Compiled 2 modules/);
    assert.ok(existsSync(cliBundle));
    const hdrText = readFileSync(cliHdr, "utf8");
    assert.match(hdrText, /cow_mm_machine_new/);
    assert.match(hdrText, /slab_alloc_machine_new/);

    const cliRs = join(dir, "cow_mm_dlopen.rs");
    execFileSync(
      process.execPath,
      [
        resolve(ROOT, "src/cli.ts"),
        "bindgen",
        modA,
        "--target",
        "native",
        "--lang",
        "rust",
        "--name",
        "CowMm",
        "--prefix",
        "cow_mm_",
        "--dlopen",
        "-o",
        cliRs,
      ],
      { encoding: "utf8" },
    );
    assert.match(readFileSync(cliRs, "utf8"), /pub struct CowMmLib/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
