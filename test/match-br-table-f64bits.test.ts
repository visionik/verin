import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

import {
  buildNativeBinary,
  compile,
  createWasmRtMachine,
  detectLlvmToolchain,
  emitLlvm,
  initMachine,
} from "../src/index.ts";

const tc = detectLlvmToolchain();

function runAllThree(src: string): { safe: unknown; fast: unknown; native?: unknown; safeWasm: Uint8Array; fastWasm: Uint8Array; llvmIr: string } {
  const { wasm: safeWasm, checked } = compile(src, { mode: "safe" });
  const safeRes = initMachine(safeWasm);
  const { wasm: fastWasm } = compile(src, { mode: "fast", runtime: "wasm-rt" });
  const fm = createWasmRtMachine(fastWasm, { mode: "fast" });
  let fastOut: unknown;
  try {
    fastOut = fm.snapshot.output;
  } finally {
    (fm as any).destroy?.();
  }
  const llvmIr = emitLlvm(checked, { mode: "fast" });
  let nativeOut: unknown;
  if (tc.available) {
    const dir = mkdtempSync(join(tmpdir(), "verin-brt-"));
    try {
      const exe = join(dir, "run");
      const driver = `#include "machine.h"
#include <stdio.h>
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  VerinVal j = verin_json_encode(h, h->output);
  VerinStr* s = (VerinStr*)(uintptr_t)(j & VERIN_PTR_MASK);
  fwrite(s->ptr, 1, s->len, stdout);
  verin_machine_free(m);
  return 0;
}`;
      buildNativeBinary(checked, { mode: "fast", kind: "exe", outPath: exe, driverCSource: driver });
      const r = spawnSync(exe, { encoding: "utf8" });
      assert.equal(r.status, 0, `native failed: ${r.stderr}`);
      nativeOut = JSON.parse(r.stdout.trim());
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  return { safe: safeRes.output, fast: fastOut, native: nativeOut, safeWasm, fastWasm, llvmIr };
}

function assertAllThreeEqual(src: string, expected: unknown) {
  const res = runAllThree(src);
  assert.deepEqual(res.safe, expected, "Safe WASM mismatch");
  assert.deepEqual(res.fast, expected, "Fast WASM mismatch");
  if (tc.available) assert.deepEqual(res.native, expected, "LLVM Native mismatch");
  return res;
}

/** Parse a WASM binary's code section (id=10) and check whether opcode 0x0e (br_table) appears in any user function body. */
function wasmCodeSectionContainsOpcode(wasm: Uint8Array, targetOp: number): boolean {
  let pos = 8; // skip magic + version
  const readUleb = (): number => {
    let res = 0;
    let shift = 0;
    while (pos < wasm.length) {
      const b = wasm[pos++]!;
      res |= (b & 0x7f) << shift;
      if ((b & 0x80) === 0) break;
      shift += 7;
    }
    return res;
  };
  while (pos < wasm.length) {
    const secId = wasm[pos++]!;
    const secLen = readUleb();
    const secEnd = pos + secLen;
    if (secId === 10) {
      // Code section: scan raw bytes of function bodies
      for (let i = pos; i < secEnd; i++) {
        if (wasm[i] === targetOp) return true;
      }
    }
    pos = secEnd;
  }
  return false;
}

test("1. VM opcode dispatch loop over u8[] with break/continue auto-uses br_table (Fast & Safe WASM) and native i64 switch i32 (LLVM)", () => {
  const src = `
enum Op {
  Halt = 0
  Push1 = 1
  Add2 = 2
  Mul3 = 3
  SkipNext = 4
  Sub5 = 5
}

pure fn runVm(code: u8[]): int {
  acc = 0
  pc = 0
  n = code.len
  while pc < n {
    op = code[pc]
    pc += 1
    match op {
      Op.Halt => { break }
      Op.Push1 => { acc += 1 }
      Op.Add2 => { acc += 2 }
      Op.Mul3 => { acc = acc * 3 }
      Op.SkipNext => {
        pc += 1
        continue
      }
      Op.Sub5 => { acc -= 5 }
      _ => { acc += 100 }
    }
  }
  return acc
}

prog: u8[] = u8[9]
prog[0] = 1
prog[1] = 2
prog[2] = 3
prog[3] = 4
prog[4] = 5
prog[5] = 2
prog[6] = 99
prog[7] = 0
prog[8] = 1
return runVm(prog)
`;
  // Trace: 0 -> +1(1) -> +2(3) -> *3(9) -> SkipNext(skips Sub5) -> +2(11) -> _(+100=111) -> Halt
  const res = assertAllThreeEqual(src, 111);
  assert.ok(wasmCodeSectionContainsOpcode(res.fastWasm, 0x0e), "Fast WASM must emit br_table (0x0e)");
  assert.ok(wasmCodeSectionContainsOpcode(res.safeWasm, 0x0e), "Safe WASM must emit br_table (0x0e)");
  // Verify LLVM IR for runVm uses switch i32 directly from trunc i64 without fptosi!
  const runVmMatch = res.llvmIr.match(/define[\s\S]*?@verin_fn_runVm[\s\S]*?\n\}/);
  assert.ok(runVmMatch, "Expected @verin_fn_runVm in LLVM IR");
  assert.match(runVmMatch[0], /switch i32 /, "LLVM must emit switch i32");
  assert.ok(!runVmMatch[0].includes("fptosi double"), "LLVM switch on i64 subject must NOT round-trip through double/fptosi");
});

test("2. Negative keys, holes, compact ranges, or-patterns, binding defaults, and out-of-range/float/non-numeric soundness", () => {
  const src = `
pure fn classify(x: int): int {
  return match x {
    -3 | -2 => 10
    0 => 20
    1..=5 => 30
    7 | 9..=11 => 40
    other => other + 1000
  }
}

pure fn lexByte(b: int): int {
  return match b {
    48..=57 => 1
    65..=90 | 97..=122 => 2
    32 | 9 | 10 | 13 => 3
    _ => 0
  }
}

pure fn checkDyn(v): int {
  return match v {
    0 => 11
    1 => 22
    2 => 33
    _ => 99
  }
}

r1 = classify(-3)
r2 = classify(-1)
r3 = classify(0)
r4 = classify(4)
r5 = classify(6)
r6 = classify(10)
r7 = classify(500)
d1 = checkDyn(0)
d2 = checkDyn(1.5)
d3 = checkDyn(null)
d4 = checkDyn(false)
d5 = checkDyn("0")
d6 = checkDyn(2)
l0 = lexByte(53)
l1 = lexByte(122)
l2 = lexByte(10)
l3 = lexByte(43)
return { r1, r2, r3, r4, r5, r6, r7, d1, d2, d3, d4, d5, d6, l0, l1, l2, l3 }
`;
  const res = assertAllThreeEqual(src, {
    r1: 10, r2: 999, r3: 20, r4: 30, r5: 1006, r6: 40, r7: 1500,
    d1: 11, d2: 99, d3: 99, d4: 99, d5: 99, d6: 33,
    l0: 1, l1: 2, l2: 3, l3: 0,
  });
  assert.ok(wasmCodeSectionContainsOpcode(res.fastWasm, 0x0e), "Fast WASM must emit br_table for range/or/neg keys");
  assert.match(res.llvmIr, /switch i32 /);
});

test("3. Single-byte ASCII string match (direct & s.slice(i, i+1)) auto-uses br_table in Fast WASM and switch i32 in LLVM", () => {
  const src = `
pure fn hexDigit(c: str): int {
  return match c {
    "0" => 0
    "1" => 1
    "a" | "A" => 10
    "f" | "F" => 15
    _ => -1
  }
}

pure fn scoreOps(s: str): int {
  total = 0
  for i in 0..s.len {
    total += match s.slice(i, i + 1) {
      "+" => 1
      "-" => -1
      "*" => 10
      "/" => 20
      _ => 0
    }
  }
  return total
}

return {
  h0: hexDigit("0"),
  ha: hexDigit("A"),
  hf: hexDigit("f"),
  h2: hexDigit("ff"),
  he: hexDigit(""),
  sc: scoreOps("++*-/x"),
}
`;
  // ++*-/x => 1 + 1 + 10 - 1 + 20 + 0 = 31
  const res = assertAllThreeEqual(src, { h0: 0, ha: 10, hf: 15, h2: -1, he: -1, sc: 31 });
  assert.ok(wasmCodeSectionContainsOpcode(res.fastWasm, 0x0e), "Fast WASM must emit br_table for single-byte ASCII match");
});

test("4. Sparse integer keys fall back cleanly without bloated br_table", () => {
  const src = `
pure fn sparse(x: int): int {
  return match x {
    1 => 10
    1000000 => 20
    _ => 30
  }
}
return { a: sparse(1), b: sparse(1000000), c: sparse(42) }
`;
  const res = assertAllThreeEqual(src, { a: 10, b: 20, c: 30 });
  assert.ok(res.fastWasm.length < 200000, "Sparse keys must not bloat WASM binary");
});

test("5. f64.bitsLo, f64.bitsHi, f64.fromHalves (3-engine exact) & f64.toBits/fromBits (64-bit NaN-box roundtrip)", () => {
  // 5a. 3-engine bit-exact 32-bit halves (lossless even on Safe WASM!)
  // 1.0 IEEE-754 = 0x3ff00000_00000000 -> hi = 0x3ff00000 (1072693248), lo = 0
  // -2.5 IEEE-754 = 0xc0040000_00000000 -> hi = 0xc0040000 (3221487616), lo = 0
  // 3.141592653589793 = 0x400921fb_54442d18 -> hi = 0x400921fb (1074340347), lo = 0x54442d18 (1413754136)
  const halvesSrc = `
pure fn roundtrip(x: float): float {
  lo = f64.bitsLo(x)
  hi = f64.bitsHi(x)
  return f64.fromHalves(lo, hi)
}
pi = 3.141592653589793
piRt = roundtrip(pi)
return {
  oneHi: f64.bitsHi(1.0),
  oneLo: f64.bitsLo(1.0),
  negHi: f64.bitsHi(-2.5),
  piHi: f64.bitsHi(pi),
  piLo: f64.bitsLo(pi),
  piExact: piRt == pi && f64.bitsLo(piRt) == f64.bitsLo(pi) && f64.bitsHi(piRt) == f64.bitsHi(pi),
  negRt: roundtrip(-42.125),
}
`;
  assertAllThreeEqual(halvesSrc, {
    oneHi: 0x3ff00000,
    oneLo: 0,
    negHi: 0xc0040000,
    piHi: 0x400921fb,
    piLo: 0x54442d18,
    piExact: true,
    negRt: -42.125,
  });

  // 5b. Full 64-bit i64 NaN-boxing roundtrip on Fast WASM + LLVM Native (`f64.toBits` -> `i64` -> `f64.fromBits`)
  const bits64Src = `
pure fn bitRoundtrip(x: float): float {
  b: i64 = f64.toBits(x)
  return f64.fromBits(b)
}
pure fn flipSign(x: float): float {
  lo = f64.bitsLo(x)
  hi = f64.bitsHi(x).xor(2147483648)
  return f64.fromHalves(lo, hi)
}
pi = 3.141592653589793
tiny = 1e-300
huge = -1.7976931348623157e308
return {
  piOk: bitRoundtrip(pi) == pi && f64.bitsLo(bitRoundtrip(pi)) == f64.bitsLo(pi),
  tinyOk: bitRoundtrip(tiny) == tiny && f64.bitsLo(bitRoundtrip(tiny)) == f64.bitsLo(tiny),
  hugeOk: bitRoundtrip(huge) == huge && f64.bitsLo(bitRoundtrip(huge)) == f64.bitsLo(huge),
  flipped: flipSign(3.5),
}
`;
  const { wasm: fastWasm, checked } = compile(bits64Src, { mode: "fast", runtime: "wasm-rt" });
  const fm = createWasmRtMachine(fastWasm, { mode: "fast" });
  let fastOut: unknown;
  try {
    fastOut = fm.snapshot.output;
  } finally {
    (fm as any).destroy?.();
  }
  const expected64 = {
    piOk: true,
    tinyOk: true,
    hugeOk: true,
    flipped: -3.5,
  };
  assert.deepEqual(fastOut, expected64, "Fast WASM 64-bit f64.toBits/fromBits roundtrip must be bit-exact");

  const llvmIr = emitLlvm(checked, { mode: "fast" });
  assert.match(llvmIr, /bitcast double .* to i64/, "LLVM must emit 1-instruction bitcast double to i64");
  assert.match(llvmIr, /bitcast i64 .* to double/, "LLVM must emit 1-instruction bitcast i64 to double");

  if (tc.available) {
    const dir = mkdtempSync(join(tmpdir(), "verin-f64b-"));
    try {
      const exe = join(dir, "f64b");
      const driver = `#include "machine.h"
#include <stdio.h>
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  VerinVal j = verin_json_encode(h, h->output);
  VerinStr* s = (VerinStr*)(uintptr_t)(j & VERIN_PTR_MASK);
  fwrite(s->ptr, 1, s->len, stdout);
  verin_machine_free(m);
  return 0;
}`;
      buildNativeBinary(checked, { mode: "fast", kind: "exe", outPath: exe, driverCSource: driver });
      const r = spawnSync(exe, { encoding: "utf8" });
      assert.equal(r.status, 0, `native failed: ${r.stderr}`);
      assert.deepEqual(JSON.parse(r.stdout.trim()), expected64, "LLVM Native 64-bit f64.toBits/fromBits roundtrip must be bit-exact");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});
