import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  buildNativeBinary,
  compile,
  createWasmRtMachine,
  detectLlvmToolchain,
  emitLean4,
  emitLlvm,
  emitSmtLib,
  emitTlaPlus,
  evalView,
  formatVerifyExplanation,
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
    return Boolean(detectLlvmToolchain().clangPath);
  } catch {
    return false;
  }
}

function canLinkAsan(clangPath: string): boolean {
  const dir = mkdtempSync(join(tmpdir(), "verin-roc-asan-probe-"));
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

test("1. pure fn enforces strict purity (no caps, no durable mutation, no host fn, transitive checks) and works in views & invariants", () => {
  const okSrc = `
    var pages: i32[] = i32[4]
    var limit: int = 16

    pure fn isValidPfn(pfn: int, maxPfn: int): bool {
      return pfn >= 0 && pfn < maxPfn
    }

    pure fn doubleStep(n: int): int {
      var acc: int = 0
      for i in 0..n {
        acc += 2
      }
      return acc
    }

    invariant forall i in 0..4: isValidPfn(pages[i], limit)

    view doubled(): int {
      return doubleStep(pages[0])
    }

    state ready {
      on setPage(idx: int, pfn: int) {
        if idx >= 0 && idx < 4 {
          pages[idx] = pfn
        }
      }
    }
  `;

  // Safe WASM
  const safe = compile(okSrc, { mode: "safe" });
  const r0 = initMachine(safe.wasm);
  const r1 = stepMachine(safe.wasm, r0.snapshot, { name: "setPage", args: [0, 5] });
  assert.equal(r1.ok, true);
  assert.equal(evalView(safe.wasm, r1.snapshot, "doubled"), 10);

  // Fast WASM (wasm-rt)
  const fast = compile(okSrc, { mode: "fast", runtime: "wasm-rt" });
  const fm = createWasmRtMachine(fast.wasm);
  try {
    assert.equal(fm.stepFast("setPage", [0, 6]).ok, true);
    assert.equal(fm.view("doubled"), 12);
  } finally {
    fm.close();
  }

  // Reject pure fn using capability
  assert.throws(
    () =>
      compile(`
        use fs
        pure fn badCap(): bool {
          return fs.exists("/etc/hosts")
        }
        state ready { on noop {} }
      `),
    /pure fn 'badCap' is not pure.*capability 'fs'/,
  );

  // Reject pure fn mutating durable var
  assert.throws(
    () =>
      compile(`
        var counter: int = 0
        pure fn badMut(): int {
          counter = counter + 1
          return counter
        }
        state ready { on noop {} }
      `),
    /pure fn 'badMut' is not pure.*mutates durable variable 'counter'/,
  );

  // Reject transitive impurity
  assert.throws(
    () =>
      compile(`
        var counter: int = 0
        fn bump(): int {
          counter = counter + 1
          return counter
        }
        pure fn badTransitive(): int {
          return bump()
        }
        state ready { on noop {} }
      `),
    /pure fn 'badTransitive' is not pure.*calls impure fn 'bump'/,
  );

  // Reject pure fn / invariant / view calling host fn
  assert.throws(
    () =>
      compile(`
        host fn pmmAllocPage(order: i32): i32
        pure fn badHost(): int { return pmmAllocPage(0) }
        state ready { on noop {} }
      `),
    /pure fn 'badHost' is not pure.*calls host fn 'pmmAllocPage'/,
  );
  assert.throws(
    () =>
      compile(`
        host fn pmmAllocPage(order: i32): i32
        invariant pmmAllocPage(0) >= 0
        state ready { on noop {} }
      `),
    /Invariant must be pure.*calls host fn 'pmmAllocPage'/,
  );
  assert.throws(
    () =>
      compile(`
        host fn pmmAllocPage(order: i32): i32
        view badView(): int { return pmmAllocPage(0) }
        state ready { on noop {} }
      `),
    /View 'badView' must be pure.*calls host fn 'pmmAllocPage'/,
  );
});

test("2. Compile-time evaluation folds pure fn const initializers (CRC32 lookup table, recursion, bytes) into .rodata across WASM & LLVM", () => {
  const comptimeSrc = `
    pure fn buildCrcTable(): u32[] {
      var tbl: u32[] = u32[256]
      for n in 0..256 {
        var c: int = n
        for k in 0..8 {
          if c.and(1) != 0 {
            c = 3988292384.xor(c.shr.u(1))
          } else {
            c = c.shr.u(1)
          }
        }
        tbl[n] = c
      }
      return tbl
    }

    pure fn fib(n: int): int {
      if n <= 1 { return n }
      return fib(n - 1) + fib(n - 2)
    }

    pure fn makeMagic(): u8[] {
      var buf: u8[] = u8[4]
      buf[0] = 86
      buf[1] = 69
      buf[2] = 82
      buf[3] = 78
      return buf
    }

    const crcTable: u32[] = buildCrcTable()
    const fib10: int = fib(10)
    const magicBytes: u8[] = makeMagic()
    const crcTableNonNeg: bool = forall i in 0..16: crcTable[i] >= 0

    view crcAt(idx: int): int { return crcTable[idx] }
    view getFib(): int { return fib10 }
    view magicByte(idx: int): int { return magicBytes[idx] }
    view tableOk(): bool { return crcTableNonNeg }

    state ready {
      on noop {}
    }
  `;

  const safe = compile(comptimeSrc, { mode: "safe" });
  const r0 = initMachine(safe.wasm);
  assert.equal(evalView(safe.wasm, r0.snapshot, "crcAt", [0]), 0);
  assert.equal(evalView(safe.wasm, r0.snapshot, "crcAt", [1]), 0x77073096);
  assert.equal(evalView(safe.wasm, r0.snapshot, "crcAt", [255]), 0x2d02ef8d);
  assert.equal(evalView(safe.wasm, r0.snapshot, "getFib"), 55);
  assert.equal(evalView(safe.wasm, r0.snapshot, "magicByte", [0]), 86); // 'V'
  assert.equal(evalView(safe.wasm, r0.snapshot, "magicByte", [3]), 78); // 'N'
  assert.equal(evalView(safe.wasm, r0.snapshot, "tableOk"), true);

  // Fast WASM (wasm-rt)
  const fast = compile(comptimeSrc, { mode: "fast", runtime: "wasm-rt" });
  const fm = createWasmRtMachine(fast.wasm);
  try {
    assert.equal(fm.view("crcAt", 1), 0x77073096);
    assert.equal(fm.view("crcAt", 255), 0x2d02ef8d);
    assert.equal(fm.view("getFib"), 55);
    assert.equal(fm.view("tableOk"), true);
  } finally {
    fm.close();
  }

  // LLVM IR: verify fib10 folded to literal 55.0 and crcTable folded into static .rodata without runtime call to buildCrcTable
  const ll = emitLlvm(safe.checked);
  assert.match(ll, /define double @verin_view_getFib[\s\S]*?ret double 55\.0/);
  const viewCrcIr = ll.slice(ll.indexOf("define double @verin_view_crcAt"), ll.indexOf("define double @verin_view_getFib"));
  assert.doesNotMatch(viewCrcIr, /@verin_fn_buildCrcTable/, "crcTable must be folded at compile time, not recomputed at runtime");

  // Compile-time traps & purity rejections
  assert.throws(
    () =>
      compile(`
        pure fn spin(): int {
          var i: int = 0
          while true { i += 1 }
          return i
        }
        const stuck: int = spin()
        state ready { on noop {} }
      `),
    /exceeded fuel limit/i,
  );
  assert.throws(
    () =>
      compile(`
        pure fn badDiv(a: int, b: int): int { return a / b }
        const boom: int = badDiv(10, 0)
        state ready { on noop {} }
      `),
    /Division by zero/i,
  );
  assert.throws(
    () =>
      compile(`
        host fn getRand(): int
        const bad: int = getRand()
        state ready { on noop {} }
      `),
    /Const 'bad' initializer must be pure/i,
  );
});

test("3. host fn + ensures assume-guarantee contracts work across Safe WASM, verifyWasm BFS, Lean 4, TLA+, Z3, Rust bindgen, and LLVM Native (ASAN/LSan)", () => {
  const guardedSrc = `
    host fn pmmAllocPage(order: i32): i32
      ensures result >= -1 && result < 32

    host fn pmmZeroPage(pfn: i32): bool

    var pages: i32[] = i32[4]
    var allocCount: int = 0
    var oomCount: int = 0

    invariant forall i in 0..4: pages[i] >= 0 && pages[i] < 32

    view pageAt(slot: int): int { return pages[slot] }
    view getAllocs(): int { return allocCount }
    view getOoms(): int { return oomCount }

    state ready {
      on cowFault(slot: int) {
        if slot >= 0 && slot < 4 {
          let pfn = pmmAllocPage(0)
          if pfn >= 0 {
            let zeroed = pmmZeroPage(pfn)
            if zeroed {
              pages[slot] = pfn
              allocCount += 1
            }
          } else {
            oomCount += 1
          }
        }
      }
    }
  `;

  // 1. Safe WASM execution + runtime ensures enforcement
  const safe = compile(guardedSrc, { mode: "safe" });
  const r0 = initMachine(safe.wasm);
  let nextPfn = 7;
  const r1 = stepMachine(
    safe.wasm,
    r0.snapshot,
    { name: "cowFault", args: [1] },
    {
      hostFns: {
        pmmAllocPage: () => nextPfn++,
        pmmZeroPage: () => true,
      },
    },
  );
  assert.equal(r1.ok, true);
  assert.equal(evalView(safe.wasm, r1.snapshot, "pageAt", [1]), 7);
  assert.equal(evalView(safe.wasm, r1.snapshot, "getAllocs"), 1);

  // Missing host fn fails closed
  assert.throws(
    () => stepMachine(safe.wasm, r0.snapshot, { name: "cowFault", args: [1] }),
    /Host function 'pmmAllocPage' was called but not provided/,
  );

  // Host returning 99 (violating `ensures result < 32`) traps at the FFI boundary!
  assert.throws(
    () =>
      stepMachine(
        safe.wasm,
        r0.snapshot,
        { name: "cowFault", args: [1] },
        {
          hostFns: {
            pmmAllocPage: () => 99,
            pmmZeroPage: () => true,
          },
        },
      ),
    InvariantViolationError,
  );

  // 2. Assume-guarantee BFS verification:
  //    a) Guarded machine PASSES across all symbolic host outcomes and reports assumptions!
  const okProof = verifyWasm(safe.wasm, {
    maxDepth: 3,
    maxStates: 80,
    eventDomains: { cowFault: [[0]] },
  });
  assert.equal(okProof.ok, true, `Expected guarded host fn BFS PASS, got: ${JSON.stringify(okProof)}`);
  assert.ok(okProof.assumptions && okProof.assumptions.length === 2);
  assert.match(formatVerifyExplanation(okProof), /Host assumptions \(runtime-checked\):/);

  //    b) Unguarded machine that forgets to check `pfn >= 0` FAILS BFS when symbolic host returns -1 (OOM)!
  const buggySrc = `
    host fn pmmAllocPage(order: i32): i32
      ensures result >= -1 && result < 32

    var pages: i32[] = i32[4]
    invariant forall i in 0..4: pages[i] >= 0 && pages[i] < 32

    state ready {
      on cowFault {
        let pfn = pmmAllocPage(0)
        pages[0] = pfn
      }
    }
  `;
  const failProof = verifyWasm(compile(buggySrc).wasm, { maxDepth: 2, maxStates: 40 });
  assert.equal(failProof.ok, false, "BFS must catch unguarded OOM (-1) host fn return!");
  assert.equal(failProof.violation?.kind, "safety");

  // 3. Formal exports: Lean 4, TLA+, Z3 SMT-LIB2
  const lean = emitLean4(safe.checked);
  assert.match(lean, /axiom pmmAllocPage : Int32 -> Int32/);
  assert.match(lean, /axiom pmmAllocPage_ensures_1 : ∀ \(order : Int32\),/);
  assert.match(lean, /axiom pmmZeroPage : Int32 -> Bool/);

  const tla = emitTlaPlus(safe.checked);
  assert.match(tla, /pmmAllocPage_Domain == Int/);
  assert.match(tla, /pmmZeroPage_Domain == BOOLEAN/);
  assert.match(tla, /ensures:/);

  const smt = emitSmtLib(safe.checked);
  assert.match(smt, /\(declare-fun pmmAllocPage \(\(_ BitVec 32\)\) \(_ BitVec 32\)\)/);
  assert.match(smt, /\(assert \(forall \(\(order \(_ BitVec 32\)\)\)/);
  assert.match(smt, /\(declare-fun pmmZeroPage \(\(_ BitVec 32\)\) Bool\)/);

  // 4. Rust bindgen (static + --dlopen) emits #[repr(C)] HostFns struct + set_host_fns
  const rsStatic = generateNativeBindings(safe.checked, { lang: "rust", name: "CowMm", symbolPrefix: "cow_mm_" });
  assert.match(rsStatic, /#\[repr\(C\)\]\npub struct CowMmHostFns \{/);
  assert.match(rsStatic, /pub pmm_alloc_page: Option<unsafe extern "C" fn\(\*mut c_void, f64\) -> f64>,/);
  assert.match(rsStatic, /pub pmm_zero_page: Option<unsafe extern "C" fn\(\*mut c_void, f64\) -> bool>,/);
  assert.match(rsStatic, /pub fn set_host_fns\(&mut self, fns: \*const CowMmHostFns, user_data: \*mut c_void\)/);

  const rsDlopen = generateNativeBindings(safe.checked, { lang: "rust", name: "CowMm", symbolPrefix: "cow_mm_", dlopen: true });
  assert.match(rsDlopen, /pub struct CowMmHostFns \{/);
  assert.match(rsDlopen, /cow_mm_machine_set_host_fns\\0/);
  assert.match(rsDlopen, /pub fn set_host_fns\(&mut self, fns: \*const CowMmHostFns, user_data: \*mut c_void\)/);

  // 5. LLVM Native static archive + C harness under ASAN + UBSAN + LeakSanitizer (including runtime ensures trap test!)
  if (hasClang()) {
    const tc = detectLlvmToolchain();
    const useAsan = canLinkAsan(tc.clangPath);
    const dir = mkdtempSync(join(tmpdir(), "verin-hostfn-native-"));
    try {
      const libPath = join(dir, "libcow_host.a");
      const hdrPath = join(dir, "cow_host.h");
      const sanFlags = useAsan ? ["-fsanitize=address,undefined", "-fno-omit-frame-pointer"] : [];
      buildNativeBinary(safe.checked, {
        outPath: libPath,
        headerOutPath: hdrPath,
        kind: "static",
        symbolPrefix: "cow_mm_",
        optLevel: "O1",
        lto: "off",
        noCache: true,
        extraCFlags: sanFlags,
      });
      assert.ok(existsSync(libPath));
      assert.match(readFileSync(hdrPath, "utf8"), /typedef struct CowMmHostFns \{/);
      assert.match(readFileSync(hdrPath, "utf8"), /cow_mm_machine_set_host_fns/);

      const cPath = join(dir, "host_harness.c");
      const binPath = join(dir, "host_harness");
      writeFileSync(
        cPath,
        `
#include <assert.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "verin_rt.h"
#include "cow_host.h"

typedef struct {
  int next_pfn;
  int zero_calls;
  bool bad_mode;
} HostCtx;

static double host_alloc(void* ud, double order) {
  HostCtx* c = (HostCtx*)ud;
  (void)order;
  if (c->bad_mode) return 99.0; /* Violates ensures result < 32! */
  return (double)(c->next_pfn++);
}

static bool host_zero(void* ud, double pfn) {
  HostCtx* c = (HostCtx*)ud;
  (void)pfn;
  c->zero_calls++;
  return true;
}

int main(int argc, char** argv) {
  HostCtx ctx = { 12, 0, (argc > 1 && strcmp(argv[1], "--bad") == 0) };
  CowMmHostFns fns = { host_alloc, host_zero };

  VerinMachine* m = cow_mm_machine_new(100000, 0);
  cow_mm_machine_set_host_fns(m, &fns, &ctx);
  cow_mm_machine_start(m);

  VerinVal a0[1] = { verin_box_f64(2) };
  assert(cow_mm_machine_step_fast(m, COW_MM_EVENT_COWFAULT, a0, 1) == 1);
  assert(cow_mm_view_pageAt(m, 2) == 12.0);
  assert(cow_mm_view_getAllocs(m) == 1.0);
  assert(ctx.zero_calls == 1);

  /* Clone inherits host_fns + user_data cleanly */
  VerinMachine* c = cow_mm_machine_clone(m);
  VerinVal a1[1] = { verin_box_f64(3) };
  assert(cow_mm_machine_step_fast(c, COW_MM_EVENT_COWFAULT, a1, 1) == 1);
  assert(cow_mm_view_pageAt(c, 3) == 13.0);
  assert(cow_mm_view_pageAt(m, 3) == 0.0);
  assert(ctx.zero_calls == 2);

  cow_mm_machine_free(c);
  cow_mm_machine_free(m);
  puts("NATIVE_HOSTFN_OK");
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

      // Happy path passes ASAN + UBSAN + LeakSanitizer with 0 leaked bytes
      const okOut = execFileSync(binPath, [], {
        encoding: "utf8",
        env: { ...process.env, ASAN_OPTIONS: "detect_leaks=1:halt_on_error=1" },
      });
      assert.match(okOut, /NATIVE_HOSTFN_OK/);

      // Out-of-contract host return (99 >= 32) MUST trap via verin_trap_invariant!
      const badRun = spawnSync(binPath, ["--bad"], { encoding: "utf8" });
      assert.notEqual(badRun.status, 0, "Out-of-contract native host fn return must trap non-zero!");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});
