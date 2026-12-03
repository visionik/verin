import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import {
  buildIr,
  buildNativeBinary,
  compile,
  createWasmRtMachine,
  detectLlvmToolchain,
  emitLlvm,
  initMachine,
} from "../src/index.ts";

const tc = detectLlvmToolchain();

function assertAllThreeEqual(src: string, expected: unknown) {
  const safeRes = compile(src, { mode: "safe", runtime: "legacy" });
  assert.deepEqual(initMachine(safeRes.wasm).output, expected, "Safe WASM mismatch");

  const fastRes = compile(src, { mode: "fast", runtime: "wasm-rt" });
  const fm = createWasmRtMachine(fastRes.wasm, { mode: "fast" });
  try {
    assert.deepEqual(fm.snapshot.output, expected, "Fast wasm-rt mismatch");
  } finally {
    (fm as any).destroy?.();
  }

  if (tc.available) {
    const dir = mkdtempSync(join(tmpdir(), "verin-s34-"));
    try {
      const exe = join(dir, "s34_bin");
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
      buildNativeBinary(fastRes.checked, { mode: "fast", kind: "exe", outPath: exe, driverCSource: driver });
      const stdout = execFileSync(exe, { encoding: "utf8" });
      assert.deepEqual(JSON.parse(stdout), expected, "LLVM Native mismatch");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}

test("1. Escape-analyzed stack promotion (alloca up to 4096B, 16/32/64B aligned, += & len() non-escaping, escaping/oversized stay arena)", () => {
  const src = `
pure fn stackWork(n: int): int {
  j0 = u8[16]
  rk = u8[240]
  counts = u32[1024]
  j0[0] = 7
  rk[239] = 9
  for i in 0..n {
    idx = i % len(counts)
    counts[idx] += 3
  }
  return j0[0] + rk[239] + counts[0] + counts[1] + len(rk)
}

pure fn escapingBuf(): u8[] {
  out = u8[16]
  out[0] = 55
  return out
}

pure fn oversizedBuf(): int {
  big = u8[4097]
  big[4096] = 12
  return big[4096]
}

b = escapingBuf()
return { sw: stackWork(1026), eb: b[0], ob: oversizedBuf() }
`;
  const { checked } = compile(src, { mode: "fast" });
  const ll = emitLlvm(checked, { mode: "fast" });

  // Extract the LLVM IR of @verin_fn_stackWork
  const stackFnMatch = ll.match(/define internal (?:fastcc )?[\s\S]*?@verin_fn_stackWork\([\s\S]*?\n\}/);
  assert.ok(stackFnMatch, "Expected @verin_fn_stackWork in LLVM IR");
  const stackFnIr = stackFnMatch![0];
  assert.match(stackFnIr, /alloca \[16 x i8\], align 16/);
  assert.match(stackFnIr, /alloca \[240 x i8\], align 64/);
  assert.match(stackFnIr, /alloca \[1024 x i32\], align 64/);
  assert.match(stackFnIr, /@llvm\.memset\.p0\.i64/);
  assert.ok(!stackFnIr.includes("@verin_tbuf_new"), "stackWork must make ZERO arena allocations");

  // Escaping buffer & oversized (> 4096 B) buffer MUST remain arena-allocated!
  const escFnMatch = ll.match(/define internal (?:fastcc )?[\s\S]*?@verin_fn_escapingBuf\([\s\S]*?\n\}/);
  assert.ok(escFnMatch && escFnMatch[0].includes("@verin_tbuf_new"), "escapingBuf must allocate on arena");
  const bigFnMatch = ll.match(/define internal (?:fastcc )?[\s\S]*?@verin_fn_oversizedBuf\([\s\S]*?\n\}/);
  assert.ok(bigFnMatch && bigFnMatch[0].includes("@verin_tbuf_new"), "oversizedBuf (>4096 B) must stay on arena");

  // 3-engine runtime parity
  assertAllThreeEqual(src, { sw: 7 + 9 + 6 + 6 + 240, eb: 55, ob: 12 });
});

test("2. General comptime pure fn evaluation into .rodata (CRC32 u32[256] table + u8[256] S-box + match/builtins)", () => {
  const src = `
pure fn buildCrc32Table(): u32[] {
  tbl = u32[256]
  for i in 0..256 {
    c = u32(i)
    for b in 0..8 {
      if c.and(1) != 0 {
        c = c.shr.u(1).xor(0xedb88320)
      } else {
        c = c.shr.u(1)
      }
    }
    tbl[i] = c
  }
  return tbl
}

pure fn buildByteLut(): u8[] {
  lut = u8[256]
  for i in 0..256 {
    v = match i {
      0 => 99
      1 => 42
      _ => i.xor(0x5a)
    }
    lut[i] = u8(v)
  }
  return lut
}

const CRC32_TBL = buildCrc32Table()
const BYTE_LUT = buildByteLut()

pure fn crc32Byte(b: int): int {
  return CRC32_TBL[b]
}

return {
  t0: crc32Byte(0),
  t1: crc32Byte(1),
  t255: crc32Byte(255),
  l0: BYTE_LUT[0],
  l1: BYTE_LUT[1],
  l2: BYTE_LUT[2],
  lutLen: len(BYTE_LUT),
}
`;
  const { checked } = compile(src, { mode: "fast" });
  const ll = emitLlvm(checked, { mode: "fast" });

  // Verify the comptime functions were folded into .rodata and NEVER called at runtime!
  assert.ok(!ll.includes("call ") || !/call [^\n]*@verin_fn_buildCrc32Table/.test(ll), "CRC32_TBL must be evaluated at comptime, not at runtime");
  assert.ok(!/call [^\n]*@verin_fn_buildByteLut/.test(ll), "BYTE_LUT must be evaluated at comptime, not at runtime");
  // Verify the folded bytes_lit for BYTE_LUT is embedded directly as a constant byte array in .rodata!
  assert.match(ll, /constant \[256 x i8\]/);

  // IEEE 802.3 CRC32 table reference values: tbl[0]=0, tbl[1]=0x77073096=1996959894, tbl[255]=0x2d02ef8d=755167117
  assertAllThreeEqual(src, {
    t0: 0,
    t1: 0x77073096,
    t255: 0x2d02ef8d,
    l0: 99,
    l1: 42,
    l2: 2 ^ 0x5a,
    lutLen: 256,
  });
});
