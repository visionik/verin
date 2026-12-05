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

  let native: any;
  if (tc.available) {
    const dir = mkdtempSync(join(tmpdir(), "verin-p2-stress-"));
    try {
      const bin = join(dir, "prog");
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
      buildNativeBinary(fastRes.checked, {
        mode: "fast",
        profile: "dev",
        kind: "exe",
        outPath: bin,
        driverCSource: driver,
      });
      const out = execFileSync(bin, { encoding: "utf8" }).trim();
      native = JSON.parse(out);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  return { safe, fast, native };
}

function assertAllThreeEqual(src: string, expected: any) {
  const r = runAllThree(src);
  assert.deepEqual(r.safe, expected, "Safe WASM mismatch");
  assert.deepEqual(r.fast, expected, "Fast WASM mismatch");
  if (tc.available) {
    assert.deepEqual(r.native, expected, "LLVM Native mismatch");
  }
}

test("stress 1: endian as/write/push/align across unaligned offsets, signed negatives, growth, and OOB (3-engine parity)", () => {
  const src = `
pure fn runEndianStress(): record {
  // Start with tiny cap=4 to force multiple reallocs during push.* and align()
  buf = u8[](cap: 4)
  buf.push(0xaa) // offset 0 -> forces unaligned offset 1 for all following reads/writes
  buf.push.i16be(-1)
  buf.push.i16le(-32768)
  buf.push.u24be(0x123456)
  buf.push.u24le(0xabcdef)
  buf.push.i32be(-2147483648)
  buf.push.i32le(-123456789)
  buf.push.u32be(0xdeadbeef)
  buf.push.u32le(0xcafebabe)
  buf.push.u16be(0x1234)
  buf.push.u16le(0x5678)
  lenBeforeAlign = buf.len // 1+2+2+3+3+4+4+4+4+2+2 = 31

  buf.align(16, 0x90) // 31 -> 32 (1 pad byte)
  lenAfterAlign1 = buf.len
  padByte = buf[31]
  buf.align(16, 0x90) // already aligned -> stays 32
  lenAfterAlign2 = buf.len

  // Patch in-place at unaligned offset 1 and verify
  buf.write.i16be(1, -1234)
  buf.write.u32le(19, 0x11223344)

  // Empty buffer align stays 0
  empty = u8[](cap: 4)
  empty.align(16, 0x90)

  // OOB read and OOB write safety
  oobRead = buf.as.u32be(30)
  oobNeg = buf.as.u16le(-1)
  buf.write.u32be(30, 0x99999999)

  return {
    lenBeforeAlign,
    lenAfterAlign1,
    lenAfterAlign2,
    padByte,
    emptyLen: empty.len,
    i16bePatched: buf.as.i16be(1),
    i16leMin: buf.as.i16le(3),
    u24beVal: buf.as.u24be(5),
    u24leVal: buf.as.u24le(8),
    i32beMin: buf.as.i32be(11),
    i32leNeg: buf.as.i32le(15),
    u32bePatched: buf.as.u32le(19),
    u32leVal: buf.as.u32le(23),
    u16beVal: buf.as.u16be(27),
    u16leVal: buf.as.u16le(29),
    oobRead,
    oobNeg,
    tailIntact: buf[31],
  }
}
return runEndianStress()
`;
  assertAllThreeEqual(src, {
    lenBeforeAlign: 31,
    lenAfterAlign1: 32,
    lenAfterAlign2: 32,
    padByte: 0x90,
    emptyLen: 0,
    i16bePatched: -1234,
    i16leMin: -32768,
    u24beVal: 0x123456,
    u24leVal: 0xabcdef,
    i32beMin: -2147483648,
    i32leNeg: -123456789,
    u32bePatched: 0x11223344,
    u32leVal: 0xcafebabe,
    u16beVal: 0x1234,
    u16leVal: 0x5678,
    oobRead: 0,
    oobNeg: 0,
    tailIntact: 0x90,
  });
});

test("stress 2: raw.utf8.at & raw.utf8.len across 1/2/3/4-byte valid and malformed UTF-8 (3-engine parity)", () => {
  const src = `
pure fn runUtf8Stress(): record {
  // Valid: 'A' (1B), U+00E9 (2B: c3 a9), U+20AC (3B: e2 82 ac), U+1F680 (4B: f0 9f 9a 80)
  // Invalid: lone cont (0x80), overlong 2B (0xc0 0xaf), surrogate (0xed 0xa0 0x80), >U+10FFFF (0xf4 0x90 0x80 0x80), truncated 3B (0xe2 0x82)
  b = u8[](cap: 32)
  b.push(0x41)
  b.push(0xc3); b.push(0xa9)
  b.push(0xe2); b.push(0x82); b.push(0xac)
  b.push(0xf0); b.push(0x9f); b.push(0x9a); b.push(0x80)
  // offset 10: lone continuation
  b.push(0x80)
  // offset 11: overlong
  b.push(0xc0); b.push(0xaf)
  // offset 13: surrogate U+D800
  b.push(0xed); b.push(0xa0); b.push(0x80)
  // offset 16: out of range U+110000
  b.push(0xf4); b.push(0x90); b.push(0x80); b.push(0x80)
  // offset 20: truncated 3-byte at EOF
  b.push(0xe2); b.push(0x82)

  return {
    c1: b.utf8.at(0), l1: b.utf8.len(0),
    c2: b.utf8.at(1), l2: b.utf8.len(1),
    c3: b.utf8.at(3), l3: b.utf8.len(3),
    c4: b.utf8.at(6), l4: b.utf8.len(6),
    invCont: b.utf8.at(10), invContL: b.utf8.len(10),
    invOver: b.utf8.at(11), invOverL: b.utf8.len(11),
    invSurr: b.utf8.at(13), invSurrL: b.utf8.len(13),
    invHigh: b.utf8.at(16), invHighL: b.utf8.len(16),
    invTrunc: b.utf8.at(20), invTruncL: b.utf8.len(20),
    oobAt: b.utf8.at(99), oobLen: b.utf8.len(99),
  }
}
return runUtf8Stress()
`;
  assertAllThreeEqual(src, {
    c1: 0x41, l1: 1,
    c2: 0x00e9, l2: 2,
    c3: 0x20ac, l3: 3,
    c4: 0x1f680, l4: 4,
    invCont: 0xfffd, invContL: 1,
    invOver: 0xfffd, invOverL: 1,
    invSurr: 0xfffd, invSurrL: 1,
    invHigh: 0xfffd, invHighL: 1,
    invTrunc: 0xfffd, invTruncL: 1,
    oobAt: -1, oobLen: 0,
  });
});

test("stress 3: wrapping arithmetic +%/-%/*% precedence, chaining, and mixing with bitwise ops (3-engine parity)", () => {
  const src = `
pure fn runWrapStress(): record {
  prec = 1 +% 2 *% 3
  zeroWrap = 0x80000000 +% 0x80000000
  negOneSq = (0 -% 1) *% (0 -% 1)
  bigMul = 0x10001 *% 0x10001
  chained = 10 +% 20 -% 35
  // FNV-1a-like step mixing ^ and *%
  h = 2166136261
  for i in 0..8 {
    h = (h ^ (i + 65)) *% 16777619
  }
  return { prec, zeroWrap, negOneSq, bigMul, chained, h }
}
return runWrapStress()
`;
  let h = 2166136261 >>> 0;
  for (let i = 0; i < 8; i++) {
    h = Math.imul((h ^ (i + 65)) >>> 0, 16777619) >>> 0;
  }
  assertAllThreeEqual(src, {
    prec: 7,
    zeroWrap: 0,
    negOneSq: 1,
    bigMul: 0x20001,
    chained: 0xfffffffb,
    h,
  });
});

test("stress 4: dynamic soa Struct[] growth beyond cap, shrink/grow .resize(n) zero-fill, .clear(), and 3-tuples (3-engine parity)", () => {
  const src = `
struct Entry {
  id: i32
  weight: f64
  tag: u8
}

pure fn stats3(xs: i32[], n: i32): (i32, i32, i32) {
  if n == 0 { return (0, 0, 0) }
  lo = xs[0]
  hi = xs[0]
  tot = 0
  for i in 0..n {
    v = xs[i]
    if v < lo { lo = v }
    if v > hi { hi = v }
    tot += v
  }
  return (lo, hi, tot)
}

pure fn runSoaStress(): record {
  rows: soa Entry[] = soa Entry[](cap: 2)
  for i in 0..20 {
    rows.push(Entry { id: i * 10, weight: i * 0.5, tag: i & 255 })
  }
  len20 = rows.len
  (lo1, hi1, sum1) = stats3(rows.id, rows.len)

  // Shrink then grow back -> newly grown slots [5..9] must be zero-filled
  rows.resize(5)
  rows.resize(10)
  grownZeroId = rows.id[7]
  grownZeroWeight = rows.weight[9]
  grownZeroTag = rows.tag[8]
  keptId4 = rows.id[4]

  // Clear and re-push
  rows.clear()
  lenCleared = rows.len
  rows.push(Entry { id: 777, weight: 2.5, tag: 9 })
  (_, onlyHi, _) = stats3(rows.id, rows.len)

  // Loop tuple destructuring
  acc = 0
  for k in 0..3 {
    (a, _, c) = stats3(rows.id, rows.len)
    acc += a + c + k
  }
  return { len20, lo1, hi1, sum1, grownZeroId, grownZeroWeight, grownZeroTag, keptId4, lenCleared, onlyHi, acc }
}
return runSoaStress()
`;
  assertAllThreeEqual(src, {
    len20: 20,
    lo1: 0,
    hi1: 190,
    sum1: 1900,
    grownZeroId: 0,
    grownZeroWeight: 0,
    grownZeroTag: 0,
    keptId4: 40,
    lenCleared: 0,
    onlyHi: 777,
    acc: 3 * (777 + 777) + 3,
  });
});

test("stress 5: v128 bitset auto-SIMD on overlapping slices and boundary sizes (3-engine parity)", () => {
  const src = `
pure fn runBitsetEdges(): record {
  // Overlapping slice forward-propagation: dst = buf[1..35], src = buf[0..34]
  // Scalar semantics propagate bit 0 from buf[0] through all 35 elements!
  // A buggy SIMD loop without overlap guard would fail to propagate across 16B lanes.
  buf = u32[36]
  buf[0] = 1
  dst = buf[1..35]
  src = buf[0..34]
  for i in 0..34 {
    dst[i] = dst[i] | src[i]
  }
  overlapSum = 0
  for i in 0..36 { overlapSum += buf[i] }

  // Odd lengths for u8[], u16[], u64[]
  u8a = u8[33]
  u8b = u8[33]
  for i in 0..33 { u8a[i] = i; u8b[i] = 0xa5 }
  for i in 0..33 { u8a[i] = u8a[i] ^ u8b[i] }
  u8Sum = 0
  for i in 0..33 { u8Sum += u8a[i] }

  u16a = u16[19]
  u16b = u16[19]
  for i in 0..19 { u16a[i] = (i * 17) & 0xffff; u16b[i] = 0x0f0f }
  for i in 0..19 { u16a[i] = u16a[i] & u16b[i] }
  u16Sum = 0
  for i in 0..19 { u16Sum += u16a[i] }

  return { overlapSum, u8Sum, u16Sum }
}
return runBitsetEdges()
`;
  let u8Sum = 0;
  for (let i = 0; i < 33; i++) u8Sum += (i ^ 0xa5) & 0xff;
  let u16Sum = 0;
  for (let i = 0; i < 19; i++) u16Sum += ((i * 17) & 0xffff) & 0x0f0f;
  assertAllThreeEqual(src, { overlapSum: 35, u8Sum, u16Sum });
});

test("stress 6: export fn + transient var snapshot isolation + live WASM buffer view after growth", () => {
  const src = `
var durableHits: i32 = 0
transient var scratch: u8[] = u8[](cap: 4)

export fn writePacket(v: i32): i32 {
  scratch.clear()
  scratch.push.u32be(v)
  scratch.push.u32be(v +% 1)
  scratch.align(16, 0x55)
  return scratch.len
}

view readFirst(): i32 {
  return scratch.as.u32be(0)
}

state ready {
  on hit(n: i32) { durableHits += n } -> ready
}
`;
  const compiled = compile(src, { mode: "fast", runtime: "wasm-rt" });
  const m = createWasmRtMachine(compiled.wasm, { mode: "fast" });
  try {
    m.hit(5);
    assert.equal(m.writePacket(0x11223344), 16);
    assert.equal(m.readFirst(), 0x11223344);
    assert.equal(m.scratch.length, 16);
    assert.equal(m.scratch[0], 0x11);
    assert.equal(m.scratch[15], 0x55);
    // Durable snapshot must NOT include transient var `scratch`
    const snap = m.snapshot;
    assert.equal(snap.rootVars.durableHits, 5);
    assert.equal("scratch" in snap.rootVars, false);
  } finally {
    m.close();
  }
});

test("stress 7: ASAN + UBSAN + LSan on VerinBytesView, push.*, align, and dynamic soa Struct[]", (t) => {
  if (!tc.available) {
    t.skip("clang not available");
    return;
  }
  const src = `
struct Pair {
  a: i32
  b: i32
}

transient var outBuf: u8[] = u8[](cap: 4)
transient var pairs: soa Pair[] = soa Pair[](cap: 2)

export fn encodeBatch(n: i32): bytes {
  outBuf.clear()
  pairs.clear()
  for i in 0..n {
    pairs.push(Pair { a: i, b: i *% 7 })
  }
  for i in 0..pairs.len {
    outBuf.push.u32le(pairs.a[i])
    outBuf.push.u32le(pairs.b[i])
  }
  outBuf.align(16, 0x00)
  return outBuf
}

state ready {
  on noop() -> ready
}
`;
  const compiled = compile(src, { mode: "fast" });
  const hdr = emitCHeader(compiled.checked, { symbolPrefix: "st_" });
  assert.ok(hdr.includes("static inline VerinBytesView st_encodeBatch_bytes("));
  assert.ok(hdr.includes("#define st_encode_batch_bytes st_encodeBatch_bytes"));

  const dir = mkdtempSync(join(tmpdir(), "verin-p2-asan-"));
  try {
    const exe = join(dir, "asan_bin");
    const driver = `#include "machine.h"
#include <stdio.h>
int main(void) {
  VerinMachine* m = st_machine_new(50000000, 1);
  st_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  uint64_t checksum = 0;
  for (int iter = 0; iter < 150; iter++) {
    verin_rt_reset_step(h);
    VerinBytesView bv = st_encode_batch_bytes(m, (double)((iter % 12) + 1));
    for (uint32_t j = 0; j < bv.len; j++) checksum += bv.ptr[j];
  }
  printf("%llu", (unsigned long long)checksum);
  st_machine_free(m);
  return 0;
}`;
    buildNativeBinary(compiled.checked, {
      mode: "fast",
      profile: "dev",
      kind: "exe",
      outPath: exe,
      symbolPrefix: "st_",
      driverCSource: driver,
      noCache: true,
      extraCFlags: ["-fsanitize=address,undefined", "-fno-omit-frame-pointer"],
      extraLinkerFlags: ["-fsanitize=address,undefined"],
    });
    const out = execFileSync(exe, {
      encoding: "utf8",
      env: { ...process.env, ASAN_OPTIONS: "detect_leaks=1:halt_on_error=1", UBSAN_OPTIONS: "print_stacktrace=1:halt_on_error=1" },
    });
    assert.ok(Number(out) > 0, `expected positive checksum, got ${out}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("#48: soa Struct[] stored in struct & object fields (.len, .push, .clear, .resize, .col[i], [i], var self methods, 3-engine parity)", () => {
  // 1. Exact unit reproducer from issue #48 (stateless unit library in wasm-rt)
  const unitSrc = `
unit t

interface {
  struct Fix { pos: i32; lbl: i32; kind: u8 }
  struct Asm { lblOff: i32[]; fixes: soa Fix[] }
  pure fn testLocal(): record
  pure fn testField(): record
}

impl {
  fn testLocal {
    f = soa Fix[](cap: 8)
    f.push(Fix { pos: 4, lbl: 0, kind: 1 })
    n1 = f.len
    f.clear()
    n2 = f.len
    f.push(Fix { pos: 8, lbl: 0, kind: 2 })
    return { n1, n2, n3: f.len, p: f.pos[0], k: f.kind[0] }
  }

  fn testField {
    a = Asm { lblOff: i32[](cap: 8), fixes: soa Fix[](cap: 8) }
    a.lblOff.push(100)
    a.lblOff.clear()
    a.lblOff.push(200)

    a.fixes.push(Fix { pos: 4, lbl: 0, kind: 1 })
    n1 = a.fixes.len
    a.fixes.clear()
    n2 = a.fixes.len
    a.fixes.push(Fix { pos: 8, lbl: 0, kind: 2 })
    return {
      n1, n2, n3: a.fixes.len,
      p: a.fixes.pos[0], k: a.fixes.kind[0],
      lLen: a.lblOff.len, l0: a.lblOff[0]
    }
  }
}
`;
  const uc = compile(unitSrc, { mode: "fast", runtime: "wasm-rt" });
  const um = createWasmRtMachine(uc.wasm, { mode: "fast" });
  try {
    assert.deepEqual(um.testLocal(), { n1: 1, n2: 0, n3: 1, p: 8, k: 2 });
    assert.deepEqual(um.testField(), { n1: 1, n2: 0, n3: 1, p: 8, k: 2, lLen: 1, l0: 200 });
  } finally {
    um.close();
  }

  // 2. Full 3-engine parity: struct field, nested struct field, object with var self methods, .resize(), col write, row [i]
  const fullSrc = `
struct Fix {
  pos: i32
  lbl: i32
  kind: u8
}

struct Asm {
  lblOff: i32[]
  fixes: soa Fix[]
}

struct Outer {
  inner: Asm
}

object Builder {
  fixes: soa Fix[]
  fn addFix(var self, pos: i32, lbl: i32, kind: u8) {
    self.fixes.push(Fix { pos, lbl, kind })
  }
  fn resetFixes(var self) {
    self.fixes.clear()
  }
  pure fn totalPos(self): i32 {
    s = 0
    for i in 0..self.fixes.len {
      s += self.fixes.pos[i]
    }
    return s
  }
}

pure fn runAll(): record {
  a = Asm { lblOff: i32[](cap: 8), fixes: soa Fix[](cap: 4) }
  a.fixes.push(Fix { pos: 10, lbl: 1, kind: 2 })
  a.fixes.push(Fix { pos: 20, lbl: 2, kind: 3 })
  n2 = a.fixes.len
  a.fixes.pos[1] = 25
  row1 = a.fixes[1]
  a.fixes.resize(1)
  n1 = a.fixes.len
  a.fixes.clear()
  n0 = a.fixes.len
  a.fixes.push(Fix { pos: 99, lbl: 7, kind: 4 })

  // Nested struct field
  o = Outer { inner: Asm { lblOff: i32[](cap: 2), fixes: soa Fix[](cap: 4) } }
  o.inner.fixes.push(Fix { pos: 300, lbl: 9, kind: 5 })

  // Object with var self + self methods
  b = Builder { fixes: soa Fix[](cap: 4) }
  b.addFix(10, 0, 1)
  b.addFix(20, 1, 2)
  bSum1 = b.totalPos()
  b.resetFixes()
  bLenAfterClear = b.fixes.len
  b.addFix(42, 2, 3)
  bSum2 = b.totalPos()

  return {
    n2, n1, n0,
    afterPushLen: a.fixes.len,
    afterPushPos: a.fixes.pos[0],
    afterPushKind: a.fixes.kind[0],
    row1Pos: row1.pos,
    row1Lbl: row1.lbl,
    nestedPos: o.inner.fixes.pos[0],
    nestedLen: o.inner.fixes.len,
    bSum1,
    bLenAfterClear,
    bSum2,
  }
}

return runAll()
`;
  assertAllThreeEqual(fullSrc, {
    n2: 2,
    n1: 1,
    n0: 0,
    afterPushLen: 1,
    afterPushPos: 99,
    afterPushKind: 4,
    row1Pos: 25,
    row1Lbl: 2,
    nestedPos: 300,
    nestedLen: 1,
    bSum1: 30,
    bLenAfterClear: 0,
    bSum2: 42,
  });
});

test("stress 9 (#51): locals & params reassigned inside match arms must not be falsely hoisted", () => {
  const src = `
fn strLenHelper(s: str): i32 {
  return len(s)
}

fn pickAndCheck(src: str): str {
  k = src.slice(0, 5)
  out = ""
  match k {
    "realm" => { out = "R_val" }
    "service" => { out = "S_val" }
    "scope" => { out = "C_val" }
    _ => {}
  }
  if out == "" { return "EMPTY" }
  return out + ":" + str(len(out)) + ":" + str(strLenHelper(out)) + ":" + (out.starts("R_") ? "1" : "0")
}

fn mutateParamInMatch(s: str, tag: str): i32 {
  match tag {
    "a" => { s = "override_longer" }
    "b" => { s = "bb" }
    "c" => { s = "ccc" }
    _ => {}
  }
  return len(s) + strLenHelper(s)
}

fn mutateListInMatch(tag: str): i32 {
  xs = [1, 2, 3]
  match tag {
    "a" => { xs = [10, 20] }
    "b" => { xs = [99] }
    "c" => { xs = [4, 5, 6, 7] }
    _ => {}
  }
  return xs[0] + len(xs)
}

fn parseChallenge(hdr: str): str {
  n = len(hdr)
  i = 0
  realm = ""
  service = ""
  scope = ""
  while i < n max 200 {
    while i < n && (hdr.byte(i) == 32 || hdr.byte(i) == 44) max 200 { i += 1 }
    ks = i
    while i < n && hdr.byte(i) != 61 max 200 { i += 1 }
    if i >= n { break }
    k = hdr.slice(ks, i)
    i += 1
    if i < n && hdr.byte(i) == 34 { i += 1 }
    vs = i
    while i < n && hdr.byte(i) != 34 max 200 { i += 1 }
    v = hdr.slice(vs, i)
    if i < n && hdr.byte(i) == 34 { i += 1 }
    match k {
      "realm" => { realm = v }
      "service" => { service = v }
      "scope" => { scope = v }
      _ => {}
    }
  }
  if realm == "" || service == "" || scope == "" { return "MISSING" }
  return realm + "|" + service + "|" + scope + "|" + str(len(realm))
}

return {
  r1: pickAndCheck("realm=https://auth.example.com"),
  r2: pickAndCheck("scope=repo:pull"),
  r3: pickAndCheck("other=123"),
  p1: mutateParamInMatch("x", "a"),
  p2: mutateParamInMatch("x", "z"),
  l1: mutateListInMatch("a"),
  l2: mutateListInMatch("z"),
  ch: parseChallenge("realm=\\"https://auth.io\\",service=\\"reg.io\\",scope=\\"repo:pull\\""),
}
`;
  assertAllThreeEqual(src, {
    r1: "R_val:5:5:1",
    r2: "C_val:5:5:0",
    r3: "EMPTY",
    p1: 30,
    p2: 2,
    l1: 12,
    l2: 4,
    ch: "https://auth.io|reg.io|repo:pull|15",
  });
});

test("stress 10: match-arm local inference, float ternary (: float preservation), and f64.truncSat32/truncSat (3-engine parity)", () => {
  const src = `
pure fn bigMod(a: float, b: float): float {
  qF: float = a / b
  q: float = qF < 0.0 ? math.ceil(qF) : math.floor(qF)
  return a - q * b
}

pure fn matchArmLocals(tag: int, arr: u32[]): int {
  out = 0
  match tag {
    1 => {
      ks = u32[2]
      ks[0] = 11
      ks[1] = 22
      out = ks[0] + ks[1]
    }
    2 => {
      ks = arr[0] + 5
      out = ks
    }
    3 => {
      flag = arr[0] > 10
      out = flag ? 100 : 50
    }
    4 => {
      s = "abcdef"
      sub = s.slice(1, 4)
      out = sub.len
    }
    _ => {
      out = -1
    }
  }
  return out
}

pure fn satChecks(): any {
  nanV: float = f64.fromHalves(0, 2146959360)
  posInf: float = f64.fromHalves(0, 2146435072)
  negInf: float = f64.fromHalves(0, 4293918720)
  return {
    nan32: f64.truncSat32(nanV),
    pinf32: f64.truncSat32(posInf),
    ninf32: f64.truncSat32(negInf),
    big32: f64.truncSat32(1000000000000000000000000000000.0),
    nbig32: f64.truncSat32(-1000000000000000000000000000000.0),
    pos32: f64.truncSat32(42.9),
    neg32: f64.truncSat32(-42.9),
    nan64: f64.truncSat(nanV),
    pos64: f64.truncSat(123456789012.75),
    neg64: f64.truncSat(-123456789012.75),
  }
}

a = u32[2]
a[0] = 15
a[1] = 3
return {
  mPos: bigMod(1000000000000000000000000000000.0, 2.0),
  mNeg: bigMod(-1000000000000000000000000000000.0, 2.0),
  mFrac: bigMod(7.5, 2.0),
  k1: matchArmLocals(1, a),
  k2: matchArmLocals(2, a),
  k3: matchArmLocals(3, a),
  k4: matchArmLocals(4, a),
  sat: satChecks(),
}
`;
  assertAllThreeEqual(src, {
    mPos: 0,
    mNeg: 0,
    mFrac: 1.5,
    k1: 33,
    k2: 20,
    k3: 100,
    k4: 3,
    sat: {
      nan32: 0,
      pinf32: 2147483647,
      ninf32: -2147483648,
      big32: 2147483647,
      nbig32: -2147483648,
      pos32: 42,
      neg32: -42,
      nan64: 0,
      pos64: 123456789012,
      neg64: -123456789012,
    },
  });
});
