import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import {
  buildNativeBinary,
  compile,
  createWasmRtMachine,
  detectLlvmToolchain,
  emitCHeader,
  emitLlvm,
  generateNativeBindings,
  generateTypeScriptBindings,
  initMachine,
} from "../src/index.ts";

const tc = detectLlvmToolchain();

function runAllThree(src: string): { safe: any; fast: any; native?: any } {
  const safeRes = compile(src, { mode: "safe" });
  const safe = initMachine(safeRes.wasm).output;

  const fastRes = compile(src, { mode: "fast", runtime: "wasm-rt" });
  const fm = createWasmRtMachine(fastRes.wasm, { mode: "fast" });
  let fast: any;
  try {
    fast = fm.snapshot.output;
  } finally {
    fm.close();
  }

  let native: any = undefined;
  if (tc.available) {
    const dir = mkdtempSync(join(tmpdir(), "verin-p2-"));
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
      buildNativeBinary(fastRes.checked, { mode: "fast", kind: "exe", outPath: exe, driverCSource: driver });
      const stdout = execFileSync(exe, { encoding: "utf8" });
      native = JSON.parse(stdout);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  return { safe, fast, native };
}

function assertAllThreeEqual(src: string, expected: unknown): void {
  const res = runAllThree(src);
  assert.deepEqual(res.safe, expected, "Safe WASM mismatch");
  assert.deepEqual(res.fast, expected, "Fast WASM mismatch");
  if (tc.available) assert.deepEqual(res.native, expected, "LLVM Native mismatch");
}

test("#42: strict arity/type checks in wasm-rt.js step()/view(), direct methods, and snake_case C header aliases", () => {
  const src = `
var total: int = 0
state ready {
  on add(label: str, amount: int) {
    total += amount
    -> ready
  }
}
view getTotal(bonus: int): int = total + bonus
view currentTotal(): int = total
`;
  const compiled = compile(src, { mode: "fast", runtime: "wasm-rt" });
  const m = createWasmRtMachine(compiled.wasm, { mode: "fast" });
  try {
    // Direct ergonomic methods work without string dispatch
    assert.equal(m.add("tax", 15), true);
    assert.equal(m.getTotal(5), 20);
    assert.equal(m.currentTotal(), 15);
    assert.equal(m.events.add("shipping", 10), true);
    assert.equal(m.getTotal(0), 25);

    // Classic step/view with valid args still work
    assert.equal(m.step("add", ["tip", 5]), true);
    assert.equal(m.view("getTotal", 10), 40);

    // Strict TypeError on non-array / extra positional args to step()
    assert.throws(() => (m.step as any)("add", "tax", 15), TypeError);
    assert.throws(() => (m.step as any)("add", "tax"), TypeError);
    assert.throws(() => m.step("add", ["onlyOne"]), TypeError);
    assert.throws(() => m.step("add", ["a", 1, 2]), TypeError);
    assert.throws(() => (m.stepFast as any)("add", "tax", 15), TypeError);

    // Strict TypeError on wrong arity or wrong scalar type in view()
    assert.throws(() => m.view("getTotal"), TypeError);
    assert.throws(() => m.view("getTotal", 1, 2), TypeError);
    assert.throws(() => m.view("getTotal", "not-a-number"), TypeError);
    assert.throws(() => m.view("currentTotal", 99), TypeError);
  } finally {
    m.close();
  }

  // C header emits both exact verin_view_getTotal and snake_case alias #define verin_view_get_total
  const hdr = emitCHeader(compiled.checked, { symbolPrefix: "exocomp_" });
  assert.ok(hdr.includes("double exocomp_view_getTotal("));
  assert.ok(hdr.includes("#define exocomp_view_get_total exocomp_view_getTotal"));
});

test("#45 & #41: u8[] raw.as.<endian>(off), write, push, align, utf8.at/len, +%/-%/*% wrapping ops, and explicit enum (3-engine parity)", () => {
  const src = `
enum Opcode : u8 {
  Nop = 0
  Add = 2
  Mov = 37
}

pure fn opWeight(op: Opcode): int {
  return match op {
    .Nop => 0
    .Add => 10
    .Mov => 20
  }
}

pure fn fnv1a32(data: u8[]): int {
  h = 2166136261
  for i in 0..data.len {
    h = (h ^ data[i]) *% 16777619
  }
  return h >>> 0
}

out = u8[](cap: 64)
out.push.u32be(0x00010000)
out.push.i16be(-120)
out.push.u16le(0x1234)
out.push.i32le(-50000)
out.push(0x90)
out.align(4, 0xAA)
out.write.u16le(6, 0x5678)

magic   = out.as.u32be(0)
ascent  = out.as.i16be(4)
flags   = out.as.u16le(6)
neg32   = out.as.i32le(8)
padByte = out[13]
alignedLen = out.len

// UTF-8 decoding on bytes(str): ASCII 'A' (1B), 'é' U+00E9 (2B), '€' U+20AC (3B), '😀' U+1F600 (4B)
utf = bytes("Aé€😀")
c0 = utf.utf8.at(0); l0 = utf.utf8.len(0)
c1 = utf.utf8.at(1); l1 = utf.utf8.len(1)
c2 = utf.utf8.at(3); l2 = utf.utf8.len(3)
c3 = utf.utf8.at(6); l3 = utf.utf8.len(6)

// Wrapping arithmetic +% -% *% (32-bit exact wrap across all 3 engines)
wAdd = (0x7fffffff +% 1)
wSub = (0 -% 1)
wMul = (0x10000 *% 0x10000)
hAbc = fnv1a32(bytes("abc"))

// Explicit-discriminant enum
ew = opWeight(Opcode.Mov) + int(Opcode.Mov)

// resize / clear on typed arrays
scratch = i32[](cap: 16)
scratch.push(10); scratch.push(20); scratch.push(30)
scratch.resize(2)
lenAfterShrink = scratch.len
scratch.resize(4)
grownVal = scratch[3]
scratch.clear()
lenAfterClear = scratch.len

return {
  magic, ascent, flags, neg32, padByte, alignedLen,
  c0, l0, c1, l1, c2, l2, c3, l3,
  wAdd, wSub, wMul, hAbc, ew,
  lenAfterShrink, grownVal, lenAfterClear,
}
`;
  // FNV-1a 32-bit of "abc" = 0x1a47e90b (440920331)
  assertAllThreeEqual(src, {
    magic: 0x00010000,
    ascent: -120,
    flags: 0x5678,
    neg32: -50000,
    padByte: 0xaa,
    alignedLen: 16,
    c0: 0x41, l0: 1,
    c1: 0xe9, l1: 2,
    c2: 0x20ac, l2: 3,
    c3: 0x1f600, l3: 4,
    wAdd: 2147483648,
    wSub: 4294967295,
    wMul: 0,
    hAbc: 0x1a47e90b,
    ew: 57,
    lenAfterShrink: 2,
    grownVal: 0,
    lenAfterClear: 0,
  });
});

test("#46: stateless unit libraries & export fn mutating transient var (WASM + LLVM Native + durable-var safety check)", () => {
  // 1. Stateless unit library: 0 new keywords, no dummy statechart, no transient needed
  const unitLibSrc = `
unit mathlib

interface {
  var buf: f64[] = f64[8]
  fn fillScale(n: i32, scale: f64): f64
  pure fn getAt(i: i32): f64
}

impl {
  fn fillScale {
    sum = 0.0
    for i in 0..n {
      v = (i + 1) * scale
      buf[i] = v
      sum += v
    }
    return sum
  }
  fn getAt {
    return buf[i]
  }
}
`;
  const compiledLib = compile(unitLibSrc, { mode: "fast", runtime: "wasm-rt" });
  const libM = createWasmRtMachine(compiledLib.wasm, { mode: "fast" });
  try {
    assert.equal(libM.fillScale(4, 2.5), 25); // (1+2+3+4)*2.5 = 25
    assert.equal(libM.getAt(3), 10);
    assert.throws(() => libM.fillScale(4), TypeError);
  } finally {
    libM.close();
  }

  // LLVM Native C header & native binary call to exported unit fns
  if (tc.available) {
    const hdr = emitCHeader(compiledLib.checked, { symbolPrefix: "mathlib_" });
    assert.ok(hdr.includes("double mathlib_fillScale("));
    assert.ok(hdr.includes("#define mathlib_fill_scale mathlib_fillScale"));
    const dir = mkdtempSync(join(tmpdir(), "verin-p2-46-"));
    try {
      const exe = join(dir, "lib_bin");
      const driver = `#include "machine.h"
#include <stdio.h>
int main(void) {
  VerinMachine* m = mathlib_machine_new(50000000, 1);
  mathlib_machine_start(m);
  double s = mathlib_fill_scale(m, 4.0, 2.5);
  double v = mathlib_get_at(m, 3.0);
  printf("%.1f,%.1f", s, v);
  mathlib_machine_free(m);
  return 0;
}`;
      buildNativeBinary(compiledLib.checked, {
        mode: "fast",
        kind: "exe",
        outPath: exe,
        symbolPrefix: "mathlib_",
        driverCSource: driver,
      });
      assert.equal(execFileSync(exe, { encoding: "utf8" }), "25.0,10.0");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // 2. Explicit `export fn` inside a statechart may mutate `transient var` buffers
  const hybridSrc = `
var durableCount: int = 10
transient var scratch: i32[] = i32[4]

export fn compute(k: i32): i32 {
  scratch[0] = k * 3
  return scratch[0] + durableCount
}

state ready {
  on bump() { durableCount += 1; -> ready }
}
`;
  const hybrid = compile(hybridSrc, { mode: "fast", runtime: "wasm-rt" });
  const hm = createWasmRtMachine(hybrid.wasm, { mode: "fast" });
  try {
    assert.equal(hm.compute(5), 25);
    hm.bump();
    assert.equal(hm.compute(5), 26);
  } finally {
    hm.close();
  }

  // 3. Negative: `export fn` inside a statechart CANNOT mutate a durable `var`
  assert.throws(
    () =>
      compile(`
var durableCount: int = 0
export fn badMut(): int {
  durableCount += 1
  return durableCount
}
state ready { on noop() -> ready }
`),
    /export fn 'badMut' cannot mutate durable 'var durableCount'/,
  );
});

test("#40: dynamic soa Struct[] with .push/.resize/.clear and tuple returns (lo, hi) = ... (3-engine parity)", () => {
  const src = `
struct LineItem {
  qty: i32
  priceCents: i32
  taxCents: i32
}

pure fn priceRange(ps: i32[]): (i32, i32) {
  lo = ps[0]
  hi = ps[0]
  for i in 1..ps.len {
    if ps[i] < lo { lo = ps[i] }
    if ps[i] > hi { hi = ps[i] }
  }
  return (lo, hi)
}

pure fn runInvoice(): record {
  items: soa LineItem[] = soa LineItem[](cap: 16)
  items.push(LineItem { qty: 2, priceCents: 1500, taxCents: 120 })
  items.push(LineItem { qty: 5, priceCents: 400, taxCents: 32 })
  items.push(LineItem { qty: 1, priceCents: 3200, taxCents: 256 })

  total = 0
  for i in 0..items.len {
    total += items.qty[i] * items.priceCents[i] + items.taxCents[i]
  }
  (lo, hi) = priceRange(items.priceCents)
  (onlyLo, _) = priceRange(items.priceCents)

  items.resize(2)
  afterShrink = items.len
  items.clear()
  afterClear = items.len
  return { total, lo, hi, onlyLo, afterShrink, afterClear }
}

return runInvoice()
`;
  // total = (2*1500+120) + (5*400+32) + (1*3200+256) = 3120 + 2032 + 3456 = 8608
  assertAllThreeEqual(src, {
    total: 8608,
    lo: 400,
    hi: 3200,
    onlyLo: 400,
    afterShrink: 2,
    afterClear: 0,
  });
});

test("#44: zero-copy host bindings for typed arrays & soa Struct[] (WASM + LLVM Native + TS, Swift, C# bindgen)", () => {
  const src = `
unit invoice

interface {
  struct Row {
    qty: i32
    priceCents: i32
  }
  var rows: soa Row[] = soa Row[16]
  var weights: f64[] = f64[4]
  fn sumTotal(count: i32): i32
}

impl {
  fn sumTotal {
    total = 0
    for i in 0..count {
      total += rows.qty[i] * rows.priceCents[i]
    }
    return total
  }
}
`;
  const compiled = compile(src, { mode: "fast", runtime: "wasm-rt" });

  // 1. Live zero-copy WASM host view (no unsafe wasm, no manual stride math)
  const m = createWasmRtMachine(compiled.wasm, { mode: "fast" });
  try {
    assert.equal(m.rows.len, 16);
    assert.equal(m.weights.length, 4);
    m.rows.set(0, { qty: 3, priceCents: 1999 });
    m.rows.set(1, { qty: 2, priceCents: 500 });
    m.weights[0] = 1.5;
    assert.deepEqual(m.rows.get(0), { qty: 3, priceCents: 1999 });
    assert.equal(m.rows.qty[1], 2);
    assert.equal(m.sumTotal(2), 6997);
  } finally {
    m.close();
  }

  // 2. Generated TypeScript, Swift, and C# zero-copy schema-locked bindings
  const tsCode = generateTypeScriptBindings(compiled.wasm, { name: "Invoice", inlineWasm: true });
  assert.ok(tsCode.includes("export interface Row {"));
  assert.ok(tsCode.includes("readonly qty: Int32Array;"));
  assert.ok(tsCode.includes("readonly weights: Float64Array;"));
  assert.ok(tsCode.includes("sumTotal(a0: number): number;"));
  assert.ok(tsCode.includes("export function createInvoice("));

  const swiftCode = generateNativeBindings(compiled.checked, { name: "Invoice", lang: "swift", symbolPrefix: "inv_" });
  assert.ok(swiftCode.includes("public struct Row {"));
  assert.ok(swiftCode.includes('inv_buf_ptr_rows_qty'));
  assert.ok(swiftCode.includes("UnsafeMutableBufferPointer<Int32>"));
  assert.ok(swiftCode.includes("UnsafeMutableBufferPointer<Double>"));
  assert.ok(swiftCode.includes("public func sumTotal("));

  const csCode = generateNativeBindings(compiled.checked, { name: "Invoice", lang: "cs", symbolPrefix: "inv_", libPath: "inv.dll" });
  assert.ok(csCode.includes("public readonly record struct Row(int Qty, int PriceCents);"));
  assert.ok(csCode.includes('EntryPoint = "inv_buf_ptr_rows_qty"'));
  assert.ok(csCode.includes("public Span<int> Rows_Qty"));
  assert.ok(csCode.includes("public Span<double> Weights"));
  assert.ok(csCode.includes("public double SumTotal("));

  // 3. LLVM Native zero-copy C driver using auto-generated buf_ptr_* / buf_len_* + inv_sum_total
  if (tc.available) {
    const hdr = emitCHeader(compiled.checked, { symbolPrefix: "inv_" });
    assert.ok(hdr.includes("int32_t* inv_buf_ptr_rows_qty(VerinMachine* m);"));
    assert.ok(hdr.includes("double* inv_buf_ptr_weights(VerinMachine* m);"));
    const dir = mkdtempSync(join(tmpdir(), "verin-p2-44-"));
    try {
      const exe = join(dir, "inv_bin");
      const driver = `#include "machine.h"
#include <stdio.h>
int main(void) {
  VerinMachine* m = inv_machine_new(50000000, 1);
  inv_machine_start(m);
  int32_t* qty = inv_buf_ptr_rows_qty(m);
  int32_t* price = inv_buf_ptr_rows_priceCents(m);
  qty[0] = 3; price[0] = 1999;
  qty[1] = 2; price[1] = 500;
  double total = inv_sum_total(m, 2.0);
  printf("%.0f,%d", total, inv_buf_len_rows(m));
  inv_machine_free(m);
  return 0;
}`;
      buildNativeBinary(compiled.checked, {
        mode: "fast",
        kind: "exe",
        outPath: exe,
        symbolPrefix: "inv_",
        driverCSource: driver,
      });
      assert.equal(execFileSync(exe, { encoding: "utf8" }), "6997,16");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("#43: VerinBytesView C FFI, incremental module .o cache, stack arrays, leaf alwaysinline, and v128 bitset auto-SIMD", () => {
  // 1. Purity-checked v128 bitset auto-SIMD (`out[i] = out[i] | mask[i]`, `&`, `^`) across all 3 engines
  const bitsetSrc = `
pure fn runBitset(): record {
  n = 37
  a = u32[37]
  b = u32[37]
  c = u32[37]
  for i in 0..n {
    a[i] = (i * 3) + 1
    b[i] = (i * 5) + 2
    c[i] = 0xff
  }
  for i in 0..n {
    a[i] = a[i] | b[i]
  }
  for i in 0..n {
    c[i] = a[i] & c[i]
  }
  for i in 0..n {
    c[i] = c[i] ^ b[i]
  }
  sum = 0
  for i in 0..n {
    sum += c[i]
  }
  return { sum, first: c[0], last: c[36] }
}
return runBitset()
`;
  let expSum = 0;
  let expFirst = 0;
  let expLast = 0;
  for (let i = 0; i < 37; i++) {
    const a = ((i * 3 + 1) | (i * 5 + 2)) >>> 0;
    const c = ((a & 0xff) ^ (i * 5 + 2)) >>> 0;
    expSum += c;
    if (i === 0) expFirst = c;
    if (i === 36) expLast = c;
  }
  assertAllThreeEqual(bitsetSrc, { sum: expSum, first: expFirst, last: expLast });

  // 2. Stack-promoted local fixed arrays (`alloca [16 x i32]`) + safe escape on `.resize()` + leaf `alwaysinline`
  const irSrc = `
pure fn modrm(mod: i32, reg: i32, rm: i32): i32 {
  return ((mod & 3) << 6) | ((reg & 7) << 3) | (rm & 7)
}
pure fn stackSum(x: i32): i32 {
  tmp = i32[16]
  for i in 0..16 { tmp[i] = x + i }
  s = 0
  for i in 0..16 { s += tmp[i] }
  return s + modrm(3, 1, 2)
}
pure fn escapedResize(): i32 {
  dyn = i32[16]
  dyn.resize(4)
  return dyn.len
}
return stackSum(10) + escapedResize()
`;
  const irCompiled = compile(irSrc, { mode: "fast" });
  const ll = emitLlvm(irCompiled.checked, { mode: "fast" });
  assert.ok(ll.includes("alloca [16 x i32]"), "expected fixed local i32[16] to be stack-promoted");
  assert.ok(/define internal fastcc [^\n]*@verin_fn_modrm\([^\n]*\)\s+alwaysinline/.test(ll), "expected tiny leaf helper to get alwaysinline");
  assertAllThreeEqual(irSrc, 16 * 10 + 120 + ((3 << 6) | (1 << 3) | 2) + 4);

  // 3. Zero-copy VerinBytesView C FFI + incremental content-hashed module .o cache
  if (tc.available) {
    const bytesSrc = `
var magic: i32 = 0x12345678
view getPayload(): bytes {
  out = u8[](cap: 16)
  out.push.u32be(magic)
  out.push.u16le(0xabcd)
  return out
}
state ready {
  on noop() -> ready
}
`;
    const compiled1 = compile(bytesSrc, { mode: "fast" });
    const hdr = emitCHeader(compiled1.checked, { symbolPrefix: "bv_" });
    assert.ok(hdr.includes("static inline VerinBytesView bv_view_getPayload_bytes("));
    assert.ok(hdr.includes("#define bv_view_get_payload_bytes bv_view_getPayload_bytes"));

    const dir = mkdtempSync(join(tmpdir(), "verin-p2-43-"));
    const cacheDir = join(dir, "cache");
    try {
      const exe = join(dir, "bv_bin");
      const driver = `#include "machine.h"
#include <stdio.h>
int main(void) {
  VerinMachine* m = bv_machine_new(50000000, 1);
  bv_machine_start(m);
  VerinBytesView bv = bv_view_get_payload_bytes(m);
  printf("%u:%02x%02x%02x%02x%02x%02x", bv.len,
    bv.ptr[0], bv.ptr[1], bv.ptr[2], bv.ptr[3], bv.ptr[4], bv.ptr[5]);
  bv_machine_free(m);
  return 0;
}`;
      const r1 = buildNativeBinary(compiled1.checked, {
        mode: "fast",
        profile: "dev",
        kind: "exe",
        outPath: exe,
        symbolPrefix: "bv_",
        cacheDir,
        driverCSource: driver,
      });
      assert.equal(r1.moduleCacheHit, false);
      assert.equal(execFileSync(exe, { encoding: "utf8" }), "6:12345678cdab");

      // Second identical build hits both runtime and module .o cache
      const r2 = buildNativeBinary(compiled1.checked, {
        mode: "fast",
        profile: "dev",
        kind: "exe",
        outPath: exe,
        symbolPrefix: "bv_",
        cacheDir,
        driverCSource: driver,
      });
      assert.equal(r2.moduleCacheHit, true);
      assert.equal(r2.runtimeCacheHit, true);

      // Modified source invalidates module .o cache cleanly
      const compiled2 = compile(bytesSrc.replace("0x12345678", "0xdeadbeef"), { mode: "fast" });
      const r3 = buildNativeBinary(compiled2.checked, {
        mode: "fast",
        profile: "dev",
        kind: "exe",
        outPath: exe,
        symbolPrefix: "bv_",
        cacheDir,
        driverCSource: driver,
      });
      assert.equal(r3.moduleCacheHit, false);
      assert.equal(execFileSync(exe, { encoding: "utf8" }), "6:deadbeefcdab");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});




