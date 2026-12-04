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
  resolveProgramImports,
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
    const dir = mkdtempSync(join(tmpdir(), "verin-std-t2-"));
    try {
      const exe = join(dir, "t2_bin");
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

test("1. Tier 2 std-linker tree-shakes json, collections, and bytes modules independently", () => {
  const onlyBsearch = resolveProgramImports(parse(`
fn f(): int {
  a = i32[3]
  a[0] = 1; a[1] = 5; a[2] = 9
  return a.bsearch(5)
}
state S { entry { -> D(f()) } }
final state D(res)
`));
  assert.deepEqual(
    onlyBsearch.fns.filter((f) => f.name.startsWith("__std_")).map((f) => f.name),
    ["__std_collections__bsearch"],
  );

  const onlyEq = resolveProgramImports(parse(`
fn f(): bool { return bytes("abc").eq(bytes("abc")) }
state S { entry { -> D(f()) } }
final state D(res)
`));
  assert.deepEqual(
    onlyEq.fns.filter((f) => f.name.startsWith("__std_")).map((f) => f.name),
    ["__std_bytes__eq"],
  );

  // crypto.eq(a, b) must link __std_crypto__eq, NOT __std_bytes__eq
  const cryptoEq = resolveProgramImports(parse(`
use crypto
fn f(): bool { return crypto.eq("abc", "abc") }
state S { entry { -> D(f()) } }
final state D(res)
`));
  const cryptoEqFns = cryptoEq.fns.filter((f) => f.name.startsWith("__std_")).map((f) => f.name);
  assert.ok(cryptoEqFns.includes("__std_crypto__eq"));
  assert.ok(!cryptoEqFns.includes("__std_bytes__eq"));

  // json.decode pulls only decoder helpers, NOT encoder helpers
  const onlyDec = resolveProgramImports(parse(`
fn f(s: str): any { return json.decode(s) }
state S { entry { -> D(f("{}")) } }
final state D(res)
`));
  const decFns = onlyDec.fns.filter((f) => f.name.startsWith("__std_")).map((f) => f.name);
  assert.ok(decFns.includes("__std_json__decode"));
  assert.ok(!decFns.includes("__std_json__encode"));
  assert.ok(!decFns.includes("__std_json__appendJsonVal"));
});

test("2. Tier 2 packages/std/json.verin: RFC 8259 SIMD decode & std/json.encode match across all 3 engines", () => {
  const src = `
use std/json as jstd

fn testJson(): record {
  // Primitives & whitespace
  pNull = json.decode("  null \\n\\t ")
  pTrue = json.decode("true")
  pFalse = json.decode(" false ")
  pZero = json.decode("0")
  pNeg = json.decode("-42")
  pBigInt = json.decode("900719925474099")
  pFloat = json.decode("3.14159")
  pExp = json.decode("1.5e-4")

  // Long unescaped string (>32B exercises u8x16 SIMD scanStrStop zero-copy fast path)
  longRaw = "\\"abcdefghijklmnopqrstuvwxyz0123456789_ABCDEFGHIJKLMNOPQRSTUVWXYZ_long_simd_fast_path\\""
  longStr = json.decode(longRaw)

  // Escapes + BMP unicode + UTF-16 surrogate pair emoji (U+1F680 rocket)
  esc = json.decode(${JSON.stringify('"a\\\\b\\/c\\b\\f\\n\\r\\t\\"\\u0041\\u03B1\\uD83D\\uDE80"')})

  // Nested objects and arrays
  obj = json.decode("{\\"name\\":\\"verin\\",\\"nums\\":[1,-2,3.5],\\"meta\\":{\\"ok\\":true,\\"empty\\":{},\\"arr\\":[]}}")

  // Syntax errors must return null
  e1 = json.decode("")
  e2 = json.decode("{")
  e3 = json.decode("[1, 2,]")
  e4 = json.decode("01")
  e5 = json.decode("123 trailing")
  e6 = json.decode("\\"unclosed")
  e7 = json.decode("{\\"a\\": 1,}")

  // Explicit pure std/json.encode round-trip (clean SIMD string + escaped string + nested)
  enc1 = jstd.encode({ msg: "hello world with more than sixteen ascii bytes", esc: "line1\\n\\"q\\"", arr: [1, true, null, false] })
  rt = json.decode(enc1)

  return {
    pNull: pNull == null,
    pTrue: pTrue,
    pFalse: pFalse,
    pZero: pZero,
    pNeg: pNeg,
    pBigInt: pBigInt,
    pFloatOk: pFloat > 3.1415 && pFloat < 3.1416,
    pExpOk: pExp > 0.000149 && pExp < 0.000151,
    longLen: longStr.len,
    longOk: longStr == "abcdefghijklmnopqrstuvwxyz0123456789_ABCDEFGHIJKLMNOPQRSTUVWXYZ_long_simd_fast_path",
    esc: esc,
    escHasRocket: esc.has("Aα🚀"),
    objName: obj.name,
    objNum1: obj.nums[1],
    objMetaOk: obj.meta.ok,
    objArrLen: obj.meta.arr.len,
    errsNull: e1 == null && e2 == null && e3 == null && e4 == null && e5 == null && e6 == null && e7 == null,
    rtMsg: rt.msg,
    rtEsc: rt.esc,
    rtArrLen: rt.arr.len,
    rtArr2Null: rt.arr[2] == null,
  }
}

state Run { entry { -> Done(testJson()) } }
final state Done(res)
`;

  const { safe, fast, native } = runAllThree(src);
  const expected = {
    pNull: true,
    pTrue: true,
    pFalse: false,
    pZero: 0,
    pNeg: -42,
    pBigInt: 900719925474099,
    pFloatOk: true,
    pExpOk: true,
    longLen: 83,
    longOk: true,
    esc: "a\\b/c\b\f\n\r\t\"Aα🚀",
    escHasRocket: true,
    objName: "verin",
    objNum1: -2,
    objMetaOk: true,
    objArrLen: 0,
    errsNull: true,
    rtMsg: "hello world with more than sixteen ascii bytes",
    rtEsc: 'line1\n"q"',
    rtArrLen: 4,
    rtArr2Null: true,
  };
  assert.deepEqual(safe, expected, "Safe WASM json mismatch");
  assert.deepEqual(fast, expected, "Fast i64 WASM json mismatch");
  if (tc.available) {
    assert.deepEqual(native, expected, "LLVM Native json mismatch");
  }
});

test("3. Tier 2 packages/std/collections.verin: bsearch & min-heap match across all 3 engines", () => {
  const src = `
fn testCollections(): record {
  a = i32[6]
  a[0] = 10; a[1] = 20; a[2] = 30; a[3] = 40; a[4] = 50; a[5] = 60
  hit0 = a.bsearch(10)
  hitMid = a.bsearch(40)
  hitEnd = a.bsearch(60)
  missStart = a.bsearch(5)
  missMid = a.bsearch(35)
  missEnd = a.bsearch(99)

  empty = i32[0]
  missEmpty = empty.bsearch(1)

  fa = f64[3]
  fa[0] = 1.5; fa[1] = 2.5; fa[2] = 3.5
  fHit = fa.bsearch(2.5)
  fMiss = fa.bsearch(3.0)

  h = i32[](cap: 16)
  h.heap.push(50)
  h.heap.push(10)
  h.heap.push(40)
  h.heap.push(20)
  h.heap.push(30)
  h.heap.push(15)
  p0 = h.heap.pop()
  p1 = h.heap.pop()
  p2 = h.heap.pop()
  p3 = h.heap.pop()
  p4 = h.heap.pop()
  p5 = h.heap.pop()
  pEmpty = h.heap.pop()

  revList = [1, 2, 3, 4].reverse()
  revPipe = [10, 20, 30] |> reverse
  revEmpty = "".reverse()
  revShort = "verin".reverse()
  revSimd = "0123456789abcdefABCDEFGHIJKLMNOPxyz".reverse()

  return {
    hit0: hit0,
    hitMid: hitMid,
    hitEnd: hitEnd,
    missStart: missStart,
    missMid: missMid,
    missEnd: missEnd,
    missEmpty: missEmpty,
    fHit: fHit,
    fMiss: fMiss,
    popped: [p0, p1, p2, p3, p4, p5],
    emptyPopNull: pEmpty == null,
    revList: revList,
    revPipe: revPipe,
    revEmpty: revEmpty,
    revShort: revShort,
    revSimd: revSimd,
  }
}

state Run { entry { -> Done(testCollections()) } }
final state Done(res)
`;

  const { safe, fast, native } = runAllThree(src);
  const expected = {
    hit0: 0,
    hitMid: 3,
    hitEnd: 5,
    missStart: -1,
    missMid: -4,
    missEnd: -7,
    missEmpty: -1,
    fHit: 1,
    fMiss: -3,
    popped: [10, 15, 20, 30, 40, 50],
    emptyPopNull: true,
    revList: [4, 3, 2, 1],
    revPipe: [30, 20, 10],
    revEmpty: "",
    revShort: "nirev",
    revSimd: "zyxPONMLKJIHGFEDCBAfedcba9876543210",
  };
  assert.deepEqual(safe, expected, "Safe WASM collections mismatch");
  assert.deepEqual(fast, expected, "Fast i64 WASM collections mismatch");
  if (tc.available) {
    assert.deepEqual(native, expected, "LLVM Native collections mismatch");
  }
});

test("4. Tier 2 packages/std/bytes.verin: SIMD find, findBytes, findAny, count, eq, cmp, starts, ends, copy, xorMask match across all 3 engines", () => {
  const src = `
fn testBytes(): record {
  // 40-byte buffer (> 2x u8x16 SIMD lanes + tail)
  buf = bytes("0123456789abcdef_HELLO_0123456789abcdef!")
  f1 = bytes.find(buf, 72)
  f2 = bytes.find(buf, 48, 5)
  fMiss = bytes.find(buf, 90)
  fLast = bytes.find.last(buf, 97)
  fb1 = buf.find.bytes(bytes("HELLO"))
  fb2 = buf.find.bytes(bytes("0123"), 5)
  fbMiss = buf.find.bytes(bytes("WORLD"))
  fa1 = buf.find.any(bytes("!?H"))
  fa2 = buf.find.any(bytes("!?"), 20)
  cnt0 = bytes.count(buf, 48)
  cntUnderscore = bytes.count(buf, 95)

  eqSame = buf.eq(bytes("0123456789abcdef_HELLO_0123456789abcdef!"))
  eqDiffTail = buf.eq(bytes("0123456789abcdef_HELLO_0123456789abcdef?"))
  eqDiffMid = buf.eq(bytes("0123456789abcdef_HELLX_0123456789abcdef!"))
  cmpLt = bytes("0123456789abcdef_a").cmp(bytes("0123456789abcdef_b"))
  cmpGt = bytes("0123456789abcdef_b").cmp(bytes("0123456789abcdef_a"))
  cmpEq = buf.cmp(bytes("0123456789abcdef_HELLO_0123456789abcdef!"))
  cmpLen = bytes("abc").cmp(bytes("abcd"))

  stOk = bytes.starts(buf, bytes("0123456789abcdef_H"))
  stNo = bytes.starts(buf, bytes("0123456789abcdef_X"))
  enOk = bytes.ends(buf, bytes("0123456789abcdef!"))
  enNo = bytes.ends(buf, bytes("0123456789abcdef?"))

  // SIMD copy + overlapping memmove-style copy
  dst = u8[24]
  copied = bytes.copy(dst, 2, bytes("ABCDEFGHIJKLMNOPQRST"), 0, 20)
  // Overlapping forward shift inside dst: dst[4..12] <- dst[2..10] ("ABCDEFGH")
  ovCopied = bytes.copy(dst, 4, dst, 2, 8)

  // SIMD repeating-key XOR (4-byte WebSocket-style mask + 3-byte non-pow2 fallback)
  m4 = bytes.xor(buf, bytes("MASK"))
  u4 = bytes.xor(m4, bytes("MASK"))
  m3 = bytes.xor(buf, bytes("KEY"))
  u3 = bytes.xor(m3, bytes("KEY"))

  // 256-bit SIMD findBytes bit-31 hit + 5+ ASCII swizzle bitmap + non-ASCII fallback
  big = u8[64]
  for k in 0..64 { big[k] = 97 }
  big[31] = 120; big[32] = 121; big[33] = 122
  big[50] = 200
  fbBit31 = big.find.bytes(bytes("xyz"), 0)
  faAscii10 = big.find.any(bytes("0123456789y"), 0)
  hiSet = u8[6]
  hiSet[0] = 48; hiSet[1] = 49; hiSet[2] = 50; hiSet[3] = 51; hiSet[4] = 52; hiSet[5] = 200
  faNonAscii = big.find.any(hiSet, 0)

  return {
    f1: f1,
    f2: f2,
    fMiss: fMiss,
    fLast: fLast,
    fb1: fb1,
    fb2: fb2,
    fbMiss: fbMiss,
    fa1: fa1,
    fa2: fa2,
    cnt0: cnt0,
    cntUnderscore: cntUnderscore,
    eqSame: eqSame,
    eqDiffTail: eqDiffTail,
    eqDiffMid: eqDiffMid,
    cmpLt: cmpLt,
    cmpGt: cmpGt,
    cmpEq: cmpEq,
    cmpLen: cmpLen,
    stOk: stOk,
    stNo: stNo,
    enOk: enOk,
    enNo: enNo,
    copied: copied,
    ovCopied: ovCopied,
    dstSliceOk: dst.slice(2, 12).eq(bytes("ABABCDEFGH")),
    xor4Ok: u4.eq(buf) && !m4.eq(buf),
    xor3Ok: u3.eq(buf) && !m3.eq(buf),
    fbBit31: fbBit31,
    faAscii10: faAscii10,
    faNonAscii: faNonAscii,
  }
}

state Run { entry { -> Done(testBytes()) } }
final state Done(res)
`;

  const { safe, fast, native } = runAllThree(src);
  const expected = {
    f1: 17,
    f2: 23,
    fMiss: -1,
    fLast: 33,
    fb1: 17,
    fb2: 23,
    fbMiss: -1,
    fa1: 17,
    fa2: 39,
    cnt0: 2,
    cntUnderscore: 2,
    eqSame: true,
    eqDiffTail: false,
    eqDiffMid: false,
    cmpLt: -1,
    cmpGt: 1,
    cmpEq: 0,
    cmpLen: -1,
    stOk: true,
    stNo: false,
    enOk: true,
    enNo: false,
    copied: 20,
    ovCopied: 8,
    dstSliceOk: true,
    xor4Ok: true,
    xor3Ok: true,
    fbBit31: 31,
    faAscii10: 32,
    faNonAscii: 50,
  };
  assert.deepEqual(safe, expected, "Safe WASM bytes mismatch");
  assert.deepEqual(fast, expected, "Fast i64 WASM bytes mismatch");
  if (tc.available) {
    assert.deepEqual(native, expected, "LLVM Native bytes mismatch");
  }
});
