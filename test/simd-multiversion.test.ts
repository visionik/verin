import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import {
  buildNativeBinary,
  compile,
  detectLlvmToolchain,
  emitLlvm,
} from "../src/index.ts";

const tc = detectLlvmToolchain();

test("1. Selective SIMD multi-version IR emission: clones SIMD/crypto fns across x86-64 & ARM64 tiers with zero bloat for non-SIMD fns", () => {
  const src = `
pure fn plainScalar(x: int): int {
  return x * 3 + 7
}

pure fn xorVec16(a: u8[], b: u8[]): int {
  va = u8x16.load(a, 0)
  vb = u8x16.load(b, 0)
  vc = va.xor(vb)
  out = u8[16]
  vc.store(out, 0)
  return out[0] + out[15]
}

a = u8[16]
b = u8[16]
a[0] = 0x55
b[0] = 0x0f
return { s: plainScalar(5), v: xorVec16(a, b) }
`;
  const { checked } = compile(src, { mode: "fast" });

  // x86-64 multi-version IR
  const llX86 = emitLlvm(checked, { mode: "fast", simdDispatch: "auto", mvArch: "x86_64" });
  assert.ok(!llX86.includes("@verin_fn_plainScalar__tier_"), "Non-SIMD fn must NOT be multi-versioned (0 bloat)");
  assert.ok(llX86.includes("@verin_fn_xorVec16__tier_baseline"));
  assert.ok(llX86.includes("@verin_fn_xorVec16__tier_avx2("));
  assert.ok(llX86.includes("@verin_fn_xorVec16__tier_avx2_crypto"));
  assert.ok(llX86.includes("@verin_fn_xorVec16__tier_avx512"));
  assert.ok(llX86.includes("@verin_mv_slot_xorVec16"));
  assert.ok(llX86.includes("declare i32 @verin_cpu_tier_id()"));
  assert.ok(llX86.includes('"target-features"="+sse2"'));
  assert.ok(llX86.includes('"target-features"="+avx2,+fma,+bmi2,+aes,+pclmul"'));
  assert.ok(llX86.includes('"target-features"="+avx512f,+avx512bw,+avx512vl,+avx512dq,+avx2,+fma,+bmi2,+aes,+pclmul,+vaes,+vpclmulqdq"'));

  // ARM64 multi-version IR
  const llArm = emitLlvm(checked, { mode: "fast", simdDispatch: "auto", mvArch: "arm64" });
  assert.ok(!llArm.includes("@verin_fn_plainScalar__tier_"));
  assert.ok(llArm.includes("@verin_fn_xorVec16__tier_baseline"));
  assert.ok(llArm.includes("@verin_fn_xorVec16__tier_crypto"));
  assert.ok(llArm.includes('"target-features"="+neon"'));
  assert.ok(llArm.includes('"target-features"="+neon,+aes,+pmull,+sha2"'));
});

test("2. Portable native binary (--arch portable) executes AES-256-GCM + BLAKE3 + SIMD with bit-exact parity across VERIN_CPU_TIER=baseline|avx2|avx2_crypto|avx512", {
  skip: !tc.available,
}, () => {
  const src = `
pure fn simdDot4(a: f32[], b: f32[]): float {
  va = f32x4.load(a, 0)
  vb = f32x4.load(b, 0)
  vp = va * vb
  return vp.sum()
}

k = u8[32]
nc = u8[12]
pt = bytes("Verin portable multi-version SIMD test payload!")
aad = bytes("hdr")
ct = crypto.aead.aes256gcm.seal(k, nc, pt, aad)
dec = crypto.aead.aes256gcm.open(k, nc, ct, aad)
h = crypto.blake3(pt)
fa = f32[4]
fb = f32[4]
fa[0] = 1.0; fa[1] = 2.0; fa[2] = 3.0; fa[3] = 4.0
fb[0] = 5.0; fb[1] = 6.0; fb[2] = 7.0; fb[3] = 8.0
return {
  ctHex: bytes.hex.encode(ct),
  decOk: dec.str() == "Verin portable multi-version SIMD test payload!",
  b3: bytes.hex.encode(h),
  dot: simdDot4(fa, fb),
}
`;
  const { checked } = compile(src, { mode: "fast" });
  const dir = mkdtempSync(join(tmpdir(), "verin-mv-"));
  try {
    const exe = join(dir, "portable_simd_bin");
    const driver = `#include "machine.h"
#include <stdio.h>
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  VerinVal j = verin_json_encode(h, h->output);
  VerinStr* s = (VerinStr*)(uintptr_t)(j & VERIN_PTR_MASK);
  printf("%d|%.*s\\n", (int)verin_cpu_tier_id(), (int)s->len, s->ptr);
  verin_machine_free(m);
  return 0;
}`;
    buildNativeBinary(checked, {
      mode: "fast",
      arch: "portable",
      lto: "thin",
      kind: "exe",
      outPath: exe,
      driverCSource: driver,
    });

    const runWithTier = (tierEnv?: string) => {
      const env = { ...process.env };
      if (tierEnv === undefined) delete env.VERIN_CPU_TIER;
      else env.VERIN_CPU_TIER = tierEnv;
      const line = execFileSync(exe, { encoding: "utf8", env }).trim();
      const sep = line.indexOf("|");
      return { tier: Number(line.slice(0, sep)), out: JSON.parse(line.slice(sep + 1)) };
    };

    const rBase = runWithTier("baseline");
    const rAvx2 = runWithTier("avx2");
    const rAvx2c = runWithTier("avx2_crypto");
    const rAvx512 = runWithTier("avx512");
    const rAuto = runWithTier(undefined);

    assert.equal(rBase.tier, 0, "baseline env must select tier 0");
    assert.equal(rBase.out.decOk, true);
    assert.equal(rBase.out.dot, 70);
    // Bit-exact identical output across ALL tiers!
    assert.deepEqual(rAvx2.out, rBase.out, "avx2 tier must match baseline bit-for-bit");
    assert.deepEqual(rAvx2c.out, rBase.out, "avx2_crypto tier must match baseline bit-for-bit");
    assert.deepEqual(rAvx512.out, rBase.out, "avx512 tier must match baseline bit-for-bit");
    assert.deepEqual(rAuto.out, rBase.out, "auto-detected tier must match baseline bit-for-bit");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
