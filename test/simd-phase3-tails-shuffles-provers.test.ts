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
  emitLean4,
  emitTlaPlus,
  emitSmtLib,
  buildNativeBinary,
  detectLlvmToolchain,
} from "../src/index.ts";

const tc = detectLlvmToolchain();

function runAllThree(src: string, sanitize = false): { safe: any; fast: any; native?: any } {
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
    const dir = mkdtempSync(join(tmpdir(), "verin-simd-p3-"));
    try {
      const exe = join(dir, "p3_bin");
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
      buildNativeBinary(checked, {
        mode: "fast",
        kind: "exe",
        outPath: exe,
        driverCSource: driver,
        extraCFlags: sanitize ? ["-fsanitize=address,undefined", "-fno-omit-frame-pointer"] : undefined,
      });
      const stdout = execFileSync(exe, {
        encoding: "utf8",
        env: sanitize
          ? { ...process.env, ASAN_OPTIONS: "detect_leaks=1:abort_on_error=1", UBSAN_OPTIONS: "print_stacktrace=1:halt_on_error=1" }
          : process.env,
      });
      native = JSON.parse(stdout);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  return { safe, fast, native };
}

test("1. #20 Phase 3: safe tails load.pad & store.part on 1B/3B/17B buffers & strings match across all 3 engines + ASAN/UBSAN/LSan", () => {
  const src = `
fn testTails(s: str): int {
  v0: u8x16 = u8x16.load.pad(s, 0)
  vp: u8x16 = u8x16.load.pad(s, 0, 1)
  buf = u8[17]
  for i in 0..17 { buf[i] = i + 1 }
  t16: u8x16 = u8x16.load.pad(buf, 16)
  out = u8[5]
  vOut: u8x16 = u8x16.splat(42).with(0, 7).with(4, 9)
  vOut.store.part(out, 0, 5)
  outSum = out[0] + out[1] + out[2] + out[3] + out[4]

  fa = f32[3]
  fa[0] = 2.0
  fa[1] = 4.0
  fa[2] = 6.0
  fv: f32x8 = f32x8.load.pad(fa, 0, 1.0)

  return int(v0.sum() + vp.sum() + t16.sum() + outSum + fv.sum())
}

state Start {
  entry {
    -> Done(testTails("A"))
  }
}
final state Done(res)
`;
  const expected = 65 + 80 + 17 + 142 + 17;
  const r = runAllThree(src, true);
  assert.equal(r.safe, expected);
  assert.equal(r.fast, expected);
  if (tc.available) assert.equal(r.native, expected);
});

test("2. #20 Phase 3: shuffles (lut16.swizzle with OOB->0, slide const & dynamic, zip.lo/hi, unzip.even/odd) match across all 3 engines", () => {
  const src = `
fn testShuffles(): int {
  lut: u8x16 = u8x16(10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25)
  idx16: u8x16 = u8x16(0, 15, 16, 255, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12)
  sw16 = lut.swizzle(idx16)

  idx32: u8x32 = u8x32.splat(2).with(0, 15).with(17, 16).with(31, 0)
  sw32 = lut.swizzle(idx32)

  va: i32x4 = i32x4(1, 2, 3, 4)
  vb: i32x4 = i32x4(10, 20, 30, 40)
  sl1 = va.slide(vb, 1)
  k = 2
  sl2 = va.slide(vb, k)

  zlo = va.zip.lo(vb)
  zhi = va.zip.hi(vb)
  uev = zlo.unzip.even(zhi)
  uod = zlo.unzip.odd(zhi)

  return int(sw16.sum() + sw32.sum() + sl1.sum() + sl2.sum() + zlo[1] + zhi[3] + uev.sum() + uod.sum())
}

state Start {
  entry {
    -> Done(testShuffles())
  }
}
final state Done(res)
`;
  const expected = 233 + 383 + 19 + 37 + 10 + 40 + 10 + 100;
  const r = runAllThree(src);
  assert.equal(r.safe, expected);
  assert.equal(r.fast, expected);
  if (tc.available) assert.equal(r.native, expected);
});

test("3. #20 Phase 3: casts (.to.<elem>(), .lo()/.hi()/T.join, .as.<T>() bitcasts) match across all 3 engines", () => {
  const src = `
fn testCasts(): int {
  vi: i32x4 = i32x4(-3, 4, 5, 6)
  vf: f32x4 = vi.to.f32()
  vi2: i32x4 = (vf * 2.0).to.i32()

  v8: u8x32 = u8x32.splat(1).with(0, 10).with(16, 20)
  u8lo: u8x16 = v8.lo()
  u8hi: u8x16 = v8.hi()
  u16lo: u16x16 = u8lo.to.u16()
  u16hi: u16x16 = u8hi.to.u16()
  u16all: u16x32 = u16x32.join(u16lo, u16hi)
  // v8 sum = 30*1 + 10 + 20 = 60

  f1: f32x4 = f32x4.splat(1.0)
  bits: u32x4 = f1.as.u32x4()
  bitCheck = (bits[0] == 1065353216 ? 1000 : 0)
  back: f32x4 = bits.as.f32x4()

  return int(vi2.sum() + u16all.sum() + bitCheck + back.sum())
}

state Start {
  entry {
    -> Done(testCasts())
  }
}
final state Done(res)
`;
  const expected = 24 + 60 + 1000 + 4;
  const r = runAllThree(src);
  assert.equal(r.safe, expected);
  assert.equal(r.fast, expected);
  if (tc.available) assert.equal(r.native, expected);
});

test("4. #20 Phase 3: pure-Verin SIMD Hex Encoder (load.pad + shr.u + lut.swizzle + zip.lo/hi + store.part) matches across all 3 engines", () => {
  const input = "Hello, Verin SIMD!";
  const src = `
fn hexChecksum(s: str): int {
  hexLut: u8x16 = u8x16(48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 97, 98, 99, 100, 101, 102)
  n = s.len
  out = u8[n * 2]
  i = 0
  while i < n {
    chunk: u8x16 = u8x16.load.pad(s, i)
    hiNib: u8x16 = chunk.shr.u(4)
    loNib: u8x16 = chunk.and(15)
    hiAscii: u8x16 = hexLut.swizzle(hiNib)
    loAscii: u8x16 = hexLut.swizzle(loNib)
    outLo: u8x16 = hiAscii.zip.lo(loAscii)
    outHi: u8x16 = hiAscii.zip.hi(loAscii)
    rem = n - i
    if rem >= 16 {
      outLo.store(out, i * 2)
      outHi.store(out, i * 2 + 16)
    } else {
      outLo.store.part(out, i * 2, rem * 2)
      if rem > 8 {
        outHi.store.part(out, i * 2 + 16, (rem - 8) * 2)
      }
    }
    i += 16
  }
  acc = 0
  for j in 0..(n * 2) {
    acc += out[j] * (j + 1)
  }
  return acc
}

state Start {
  entry {
    -> Done(hexChecksum("${input}"))
  }
}
final state Done(res)
`;
  const hex = Buffer.from(input, "utf8").toString("hex");
  let expected = 0;
  for (let j = 0; j < hex.length; j++) expected += hex.charCodeAt(j) * (j + 1);
  const r = runAllThree(src);
  assert.equal(r.safe, expected);
  assert.equal(r.fast, expected);
  if (tc.available) assert.equal(r.native, expected);
});

test("5. #20 Phase 3: Lean 4, TLA+, and Z3 SMT-LIB2 emit SIMD vector/mask types and operations", () => {
  const src = `
var v: u32x4 = u32x4(1, 2, 3, 4)
var m: boolx4 = boolx4.splat(true)

invariant m.any()

state Ready {
  on step -> Ready {
    v = v.with(0, 9)
  }
}
`;
  const checked = check(parse(src));
  const lean = emitLean4(checked, "FormalSimd");
  const tla = emitTlaPlus(checked, "FormalSimd");
  const smt = emitSmtLib(checked);

  assert.match(lean, /Fin 4 -> UInt32/);
  assert.match(lean, /Fin 4 -> Bool/);
  assert.match(lean, /List\.finRange _ \|>\.any/);

  assert.match(tla, /<<1, 2, 3, 4>>/);
  assert.match(tla, /\[i \\in 0\.\.3 \|-> TRUE\]/);
  assert.match(tla, /\\E i \\in DOMAIN/);

  assert.match(smt, /\(Array Int \(_ BitVec 32\)\)/);
  assert.match(smt, /\(Array Int Bool\)/);
  assert.match(smt, /\(exists \(\(_i Int\)\)/);
});

test("6. Portable crypto-SIMD ops (u8x16.aes.enc/enclast + u64x2.clmul): FIPS-197 & all 4 imm modes match across Safe WASM, Fast WASM, LLVM HW, & LLVM SW fallback", () => {
  const src = `
const RK: bytes = bytes.hex.decode(<<<hex
2b7e151628aed2a6abf7158809cf4f3c
a0fafe1788542cb123a339392a6c7605
f2c295f27a96b9435935807a7359f67f
3d80477d4716fe3e1e237e446d7a883b
ef44a541a8525b7fb671253bdb0bad00
d4d1c6f87c839d87caf2b8bc11f915bc
6d88a37a110b3efddbf98641ca0093fd
4e54f70e5f5fc9f384a64fb24ea6dc4f
ead27321b58dbad2312bf5607f8d292f
ac7766f319fadc2128d12941575c006e
d014f9a8c9ee2589e13f0cc8b6630ca6
hex>>>)

pure fn runCryptoSimd(): record {
  pt = bytes.hex.decode("3243f6a8885a308d313198a2e0370734")
  st: u8x16 = u8x16.load(pt, 0).xor(u8x16.load(RK, 0))
  for r in 1..10 {
    st = st.aes.enc(u8x16.load(RK, r * 16))
  }
  st = st.aes.enclast(u8x16.load(RK, 160))
  out = u8[16]
  st.store(out, 0)

  vaB = bytes.hex.decode("0102030405060708ffffffffffffffff")
  vbB = bytes.hex.decode("8070605040302010deadbeefcafebabe")
  va: u64x2 = u8x16.load(vaB, 0).as.u64x2()
  vb: u64x2 = u8x16.load(vbB, 0).as.u64x2()
  c00: u8x16 = va.clmul(vb, 0).as.u8x16()
  c01: u8x16 = va.clmul(vb, 1).as.u8x16()
  c10: u8x16 = va.clmul(vb, 16).as.u8x16()
  c11: u8x16 = va.clmul(vb, 17).as.u8x16()
  co = u8[64]
  c00.store(co, 0)
  c01.store(co, 16)
  c10.store(co, 32)
  c11.store(co, 48)
  return { aesCt: bytes.hex.encode(out), clmul: bytes.hex.encode(co) }
}

state Start { entry { -> Done(runCryptoSimd()) } }
final state Done(res)
`;
  const r = runAllThree(src);
  assert.equal(r.safe.aesCt, "3925841d02dc09fbdc118597196a0b32");
  assert.deepEqual(r.fast, r.safe);
  if (tc.available) {
    assert.deepEqual(r.native, r.safe);
    // Also verify portable LLVM software fallback (-mno-aes / -mno-pclmul equivalent) matches bit-for-bit!
    const { checked } = compile(src, { mode: "fast", runtime: "wasm-rt" });
    const dir = mkdtempSync(join(tmpdir(), "verin-csimd-sw-"));
    try {
      const exe = join(dir, "sw_bin");
      const driver = `#include "machine.h"
#include <stdio.h>
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinVal j = verin_json_encode((VerinRtHeader*)m, ((VerinRtHeader*)m)->output);
  VerinStr* s = verin_as_str(j);
  fwrite(s->ptr, 1, s->len, stdout);
  verin_machine_free(m);
  return 0;
}`;
      buildNativeBinary(checked, {
        mode: "fast",
        kind: "exe",
        outPath: exe,
        driverCSource: driver,
        cryptoTarget: { aesni: false, pclmul: false, armAes: false, armPmull: false },
      });
      const sw = JSON.parse(execFileSync(exe, { encoding: "utf8" }));
      assert.deepEqual(sw, r.safe);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // Strict compile-time validation rejects wrong receiver & invalid clmul imm
  const badAes = check(parse(`
pure fn f(v: u32x4, rk: u8x16): u8x16 { return v.aes.enc(rk) }
state S { entry { -> D } }
final state D
`));
  assert.ok(badAes.diagnostics.some((d) => d.severity === "error" && d.message.includes("aes.enc")));

  const badClmul = check(parse(`
pure fn f(a: u64x2, b: u64x2): u64x2 { return a.clmul(b, 2) }
state S { entry { -> D } }
final state D
`));
  assert.ok(badClmul.diagnostics.some((d) => d.severity === "error" && d.message.includes("clmul")));
});
