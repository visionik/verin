import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import {
  compile,
  createWasmRtMachine,
  initMachine,
  parse,
  check,
  buildNativeBinary,
  detectLlvmToolchain,
} from "../src/index.ts";

const tc = detectLlvmToolchain();

function runAllThree(src: string): { safe: any; fast: any; native?: any } {
  const { wasm: wSafe } = compile(src, { mode: "safe" });
  const safe = initMachine(wSafe, {}).output;

  const { wasm: wFast, checked } = compile(src, { mode: "fast", runtime: "wasm-rt" });
  const fm = createWasmRtMachine(wFast);
  let fast: any;
  try {
    fast = fm.snapshot.output;
  } finally {
    (fm as any).destroy?.();
  }

  let native: any = undefined;
  if (tc.available) {
    const dir = mkdtempSync(join(tmpdir(), "verin-simd-p2-"));
    try {
      const exe = join(dir, "p2_bin");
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
      const stdout = execFileSync(exe, { encoding: "utf8" });
      native = JSON.parse(stdout);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  return { safe, fast, native };
}

test("1. #20 Phase 2: all 24 vector types (128/256/512b) constructors, load/store, arithmetic, auto-splat, lanes, reductions match across all 3 engines", () => {
  const src = `
fn sumAllTypes(): int {
  a8: u8x16 = u8x16.splat(3) + 2
  b8: u8x32 = u8x32.splat(4) * 2
  c8: u8x64 = u8x64.splat(1) + u8x64.splat(2)
  d8: i8x16 = i8x16.splat(-3) + 5
  e8: i8x32 = i8x32.splat(-2) * -3
  f8: i8x64 = i8x64.splat(1) - 2

  a16: u16x8 = u16x8.splat(10) + 5
  b16: u16x16 = u16x16.splat(7) * 3
  c16: u16x32 = u16x32.splat(2) + 1
  d16: i16x8 = i16x8.splat(-10) + 4
  e16: i16x16 = i16x16.splat(-5) * -2
  f16: i16x32 = i16x32.splat(3) - 5

  a32: u32x4 = u32x4(1, 2, 3, 4) + 10
  b32: u32x8 = u32x8.splat(5) * 2
  c32: u32x16 = u32x16.splat(1) + 2
  d32: i32x4 = i32x4(-4, -2, 6, 8) / 2
  e32: i32x8 = i32x8.splat(-3) + 1
  f32v: i32x16 = i32x16.splat(4) - 1

  af32: f32x4 = f32x4(1.5, 2.5, 3.5, 4.5) * 2.0
  bf32: f32x8 = f32x8.splat(1.25) + 0.75
  cf32: f32x16 = f32x16.splat(0.5) * 2.0
  af64: f64x2 = f64x2(10.0, 20.0) / 2.0
  bf64: f64x4 = f64x4(1.0, 2.0, 3.0, 4.0) + 1.0
  cf64: f64x8 = f64x8.splat(2.0) - 0.5

  buf = u32[8]
  a32.store(buf, 0)
  z4: u32x4 = u32x4.zero()
  z4.store(buf, 4)
  ld: u32x4 = u32x4.load(buf, 0)
  ld2: u32x4 = ld.with(1, 100)
  laneCheck = ld2[1] + ld2.min() + ld2.max()

  s1 = a8.sum() + b8.sum() + c8.sum() + d8.sum() + e8.sum() + f8.sum()
  s2 = a16.sum() + b16.sum() + c16.sum() + d16.sum() + e16.sum() + f16.sum()
  s3 = a32.sum() + b32.sum() + c32.sum() + d32.sum() + e32.sum() + f32v.sum()
  s4 = af32.sum() + bf32.sum() + cf32.sum() + af64.sum() + bf64.sum() + cf64.sum()
  return int(s1 + s2 + s3 + s4 + laneCheck)
}

state Start {
  entry {
    -> Done(sumAllTypes())
  }
}
final state Done(out)
`;
  const expected =
    80 + 256 + 192 + 32 + 192 - 64 +
    120 + 336 + 96 - 48 + 160 - 64 +
    50 + 80 + 48 + 4 - 16 + 48 +
    24 + 16 + 16 + 15 + 14 + 12 +
    211;
  const r = runAllThree(src);
  assert.equal(r.safe, expected);
  assert.equal(r.fast, expected);
  if (tc.available) assert.equal(r.native, expected);
});

test("2. #20 Phase 2: saturating add/sub, FMA, bitwise (.and/.or/.xor/.not/.and.not/.shl/.shr/.shr.u), pmin/pmax/abs/sqrt/clamp match across all 3 engines", () => {
  const src = `
fn compute(): int {
  u1: u8x16 = u8x16.splat(200)
  u2: u8x16 = u8x16.splat(100)
  usatAdd = u1.add.sat(u2)
  usatSub = u2.sub.sat(u1)

  s1: i16x8 = i16x8.splat(30000)
  s2: i16x8 = i16x8.splat(10000)
  ssatAdd = s1.add.sat(s2)
  ssatSub = i16x8.splat(-30000).sub.sat(s2)

  neg: i32x4 = i32x4(-16, -8, -4, 16)
  sar = neg.shr(2)
  slr = neg.shr.u(28)

  uv: u32x4 = u32x4(255, 240, 15, 170)
  uandnot = uv.and.not(u32x4.splat(15))
  uxor = uv.xor(u32x4.splat(255)).and(u32x4.splat(255))

  fa: f32x4 = f32x4(-4.0, 9.0, -16.0, 25.0)
  fabs = fa.abs()
  fsqrt = fabs.sqrt()
  ffma = fsqrt.fma(f32x4.splat(2.0), f32x4.splat(1.0))
  fcl = ffma.clamp(4.0, 9.0)
  fp = fcl.min(f32x4.splat(8.0)).max(f32x4.splat(5.0))

  return int(usatAdd[0] + usatSub[0] + ssatAdd[0] + ssatSub[0] + sar.sum() + slr.sum() + uandnot.sum() + uxor.sum() + fp.sum())
}

state Start {
  entry {
    -> Done(compute())
  }
}
final state Done(out)
`;
  const expected = 255 + 0 + 32767 - 32768 - 3 + 45 + 640 + 340 + 28;
  const r = runAllThree(src);
  assert.equal(r.safe, expected);
  assert.equal(r.fast, expected);
  if (tc.available) assert.equal(r.native, expected);
});

test("3. #20 Phase 2: all 6 mask types (boolx2..boolx64), eager &&/||/!, .any/.all/.none/.count/.bitmask/.first/.select, and SIMD fn params/returns match across all 3 engines", () => {
  const src = `
fn blendDouble(v: f32x8, thresh: f32): f32x8 {
  m: boolx8 = v > thresh
  return m.select(v * 2.0, v)
}

fn maskSummary(x: i32x4, y: i32x4): int {
  m1: boolx4 = x > 0
  m2: boolx4 = y < 10
  mc = (m1 && m2) || !m2
  return int(mc.count() * 100 + mc.bitmask() * 10 + mc.first())
}

fn runAll(): int {
  m2: boolx2 = f64x2(1.0, 5.0) > 2.0
  c2 = m2.count() + (m2.any() ? 10 : 0) + (m2.all() ? 100 : 0) + (m2.none() ? 1000 : 0) + m2.first()

  s4 = maskSummary(i32x4(-1, 2, 3, -4), i32x4(5, 5, 20, 5))

  bv: f32x8 = f32x8(1.0, 2.0, 3.0, 4.0, 5.0, 6.0, 7.0, 8.0)
  bl = blendDouble(bv, 4.0)

  m16: boolx16 = u8x16.splat(10).with(3, 99).with(12, 99) == 99
  c16 = m16.count() + m16.first() * 10 + (m16.bitmask() == (8 + 4096) ? 1 : 0)

  m32: boolx32 = u8x32.splat(0).with(20, 7) == 7
  c32 = m32.count() + m32.first()

  m64: boolx64 = u8x64.splat(0).with(50, 9) == 9
  c64 = m64.count() + m64.first()

  mNone: boolx4 = i32x4.splat(1) > 10
  cNone = (mNone.none() ? 7 : 0) + mNone.first()

  return int(c2 + s4 + bl.sum() + c16 + c32 + c64 + cNone)
}

state Start {
  entry {
    -> Done(runAll())
  }
}
final state Done(out)
`;
  const expected = 12 + 261 + 62 + 33 + 21 + 51 + 6;
  const r = runAllThree(src);
  assert.equal(r.safe, expected);
  assert.equal(r.fast, expected);
  if (tc.available) assert.equal(r.native, expected);
});

test("4. #20 Phase 2: strict compile-time validation rejects wrong lane count, mismatched widths, bitwise on float, and impure mask operands", () => {
  const cases: Array<{ name: string; src: string; expectSub: string }> = [
    {
      name: "wrong lane count",
      src: `
fn f(): int {
  v: i32x4 = i32x4(1, 2, 3)
  return v[0]
}
state S { entry { -> D(f()) } }
final state D(x)
`,
      expectSub: "expects exactly 4",
    },
    {
      name: "mismatched vector types",
      src: `
fn f(): int {
  a: i32x4 = i32x4.splat(1)
  b: u32x4 = u32x4.splat(2)
  c = a + b
  return c[0]
}
state S { entry { -> D(f()) } }
final state D(x)
`,
      expectSub: "mismatch",
    },
    {
      name: "bitwise on float vector",
      src: `
fn f(): f32 {
  a: f32x4 = f32x4.splat(1.0)
  b = a.and(a)
  return b[0]
}
state S { entry { -> D(f()) } }
final state D(x)
`,
      expectSub: "float",
    },
    {
      name: "impure operand in eager mask &&",
      src: `
var hits: int = 0
fn bump(): boolx4 {
  hits += 1
  return boolx4.splat(true)
}
fn f(): bool {
  m: boolx4 = boolx4.splat(false)
  r = m && bump()
  return r.any()
}
state S { entry { -> D(f()) } }
final state D(x)
`,
      expectSub: "pure",
    },
  ];

  for (const tcCase of cases) {
    const checked = check(parse(tcCase.src));
    const errs = checked.diagnostics.filter((d) => d.severity === "error");
    assert.ok(errs.length > 0, `${tcCase.name}: expected compile-time error`);
    assert.ok(
      errs.some((e) => e.message.toLowerCase().includes(tcCase.expectSub.toLowerCase())),
      `${tcCase.name}: expected '${tcCase.expectSub}', got: ${errs.map((e) => e.message).join("; ")}`,
    );
  }
});

test("5. 64-bit integer SIMD (u64x2, i64x2, u64x4, i64x4, u64x8, i64x8): arithmetic, unsigned/signed cmp, sat, shifts, casts, & bitcasts match across all 3 engines", () => {
  const src = `
pure fn runI64Simd(): record {
  // Exact 64-bit wraparound & high-bit unsigned comparison via u32x4 -> u64x2 bitcast
  ua: u64x2 = u32x4(1, 0, 4294967295, 2147483648).as.u64x2() // [1, 0x80000000ffffffff]
  ub: u64x2 = u32x4(2, 0, 10, 0).as.u64x2()                  // [2, 10]
  ucmpLt: boolx2 = ua < ub   // [true, false] (unsigned: 0x80000000ffffffff > 10!)
  ucmpGt: boolx2 = ua > ub   // [false, true]
  umax: u64x2 = ua.max(ub)   // [2, 0x80000000ffffffff]
  umin: u64x2 = ua.min(ub)   // [1, 10]
  umax32: u32x4 = umax.as.u32x4()
  umin32: u32x4 = umin.as.u32x4()

  // Signed i64x2 arithmetic, neg, abs, div (incl. div-by-zero -> 0), sat add/sub, shifts
  sa: i64x2 = i64x2(-100, 42)
  sb: i64x2 = i64x2(3, 0)
  sadd: i64x2 = sa + i64x2(20, -10)
  ssub: i64x2 = sa - i64x2(5, 2)
  smul: i64x2 = i64x2(100000, -7) * i64x2(200000, 6)
  sdiv: i64x2 = sa / sb
  sabs: i64x2 = sa.abs()
  sneg: i64x2 = -sa
  sshr: i64x2 = i64x2(-16, 64).shr(2)
  ushr: u64x2 = u64x2(16, 64).shr.u(2)
  vshl: u64x2 = u64x2(1, 3).shl(u64x2(4, 2))
  sfma: i64x2 = i64x2(3, 4).fma(i64x2(5, 6), i64x2(1, 2))
  usatSub: u64x2 = u64x2(5, 20).sub.sat(u64x2(10, 7))
  uMaxVec: u64x2 = u32x4(4294967295, 4294967295, 10, 0).as.u64x2()
  usatAdd: u64x2 = uMaxVec.add.sat(u64x2(5, 7))
  usatAdd32: u32x4 = usatAdd.as.u32x4()

  // 256-bit u64x4 + join/lo/hi + casts + sum/min/max + with
  qLo: u64x2 = u64x2(10, 20)
  qHi: u64x2 = u64x2(30, 40)
  q4: u64x4 = u64x4.join(qLo, qHi)
  q4m: u64x4 = (q4 * u64x4.splat(2)).with(1, 99)
  q4ToI32: i32x4 = q4m.to.i32()
  q4ToF64: f64x4 = q4.to.f64()
  fromI32: i64x4 = i32x4(-5, 0, 7, 11).to.i64()

  // 512-bit u64x8 load/store round-trip
  raw = u8[64]
  for i in 0..64 { raw[i] = i + 1 }
  v8: u64x8 = u8x64.load(raw, 0).as.u64x8()
  v8x: u64x8 = v8.xor(u64x8.splat(0))
  out8 = u8[64]
  v8x.as.u8x64().store(out8, 0)

  return {
    ucmpLtBm: ucmpLt.bitmask(),
    ucmpGtBm: ucmpGt.bitmask(),
    umaxHi: umax32[3],
    umin1: umin32[2],
    sadd0: sadd[0],
    sadd1: sadd[1],
    ssub0: ssub[0],
    smul0: smul[0],
    smul1: smul[1],
    sdiv0: sdiv[0],
    sdiv1: sdiv[1],
    sabs0: sabs[0],
    sneg0: sneg[0],
    sshr0: sshr[0],
    sshr1: sshr[1],
    ushr0: ushr[0],
    vshl0: vshl[0],
    vshl1: vshl[1],
    sfma0: sfma[0],
    sfma1: sfma[1],
    usatSub0: usatSub[0],
    usatSub1: usatSub[1],
    usatAdd0Lo: usatAdd32[0],
    usatAdd0Hi: usatAdd32[1],
    usatAdd1Lo: usatAdd32[2],
    q4Sum: q4m.sum(),
    q4Min: q4m.min(),
    q4Max: q4m.max(),
    q4ToI32_1: q4ToI32[1],
    q4ToF64_3: q4ToF64[3],
    fromI32Sum: fromI32.sum(),
    out8Last: out8[63]
  }
}
state S { entry { -> D(runI64Simd()) } }
final state D(res)
`;
  const r = runAllThree(src);
  assert.deepEqual(r.safe, {
    ucmpLtBm: 1,
    ucmpGtBm: 2,
    umaxHi: 2147483648,
    umin1: 10,
    sadd0: -80,
    sadd1: 32,
    ssub0: -105,
    smul0: 20000000000,
    smul1: -42,
    sdiv0: -33,
    sdiv1: 0,
    sabs0: 100,
    sneg0: 100,
    sshr0: -4,
    sshr1: 16,
    ushr0: 4,
    vshl0: 16,
    vshl1: 12,
    sfma0: 16,
    sfma1: 26,
    usatSub0: 0,
    usatSub1: 13,
    usatAdd0Lo: 4294967295,
    usatAdd0Hi: 4294967295,
    usatAdd1Lo: 17,
    q4Sum: 259,
    q4Min: 20,
    q4Max: 99,
    q4ToI32_1: 99,
    q4ToF64_3: 40,
    fromI32Sum: 13,
    out8Last: 64,
  });
  assert.deepEqual(r.fast, r.safe);
  if (tc.available) assert.deepEqual(r.native, r.safe);
});
