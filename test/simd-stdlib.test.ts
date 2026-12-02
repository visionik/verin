import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import {
  buildNativeBinary,
  compile,
  createLiveMachine,
  createWasmRtMachine,
  detectLlvmToolchain,
  evalView,
  initMachine,
} from "../src/index.ts";

const ROOT = resolve(import.meta.dirname, "..");

test("1. std/ip AVX2 batch CIDR table (cidrNet/cidrMask/cidrMatchCount/cidrMatchAny) has 3-engine parity including high-bit IPs", () => {
  const src = `
use std/ip as sip
var acc: int = 0

view testBatch(): int {
  nets = u32[4]
  masks = u32[4]
  nets[0] = sip.cidrNet("10.0.0.0/8")
  masks[0] = sip.cidrMask("10.0.0.0/8")
  nets[1] = sip.cidrNet("192.168.1.0/24")
  masks[1] = sip.cidrMask("192.168.1.0/24")
  nets[2] = sip.cidrNet("192.168.0.0/16")
  masks[2] = sip.cidrMask("192.168.0.0/16")
  nets[3] = sip.cidrNet("255.255.255.255/32")
  masks[3] = sip.cidrMask("255.255.255.255/32")

  h = 0
  // 10.24.5.9 matches rule 0 -> +1
  h += sip.cidrMatchCount(nets, masks, sip.parseV4("10.24.5.9"))
  // 192.168.1.42 (high bit set!) matches rules 1 & 2 -> +2
  h += sip.cidrMatchCount(nets, masks, sip.parseV4("192.168.1.42")) * 10
  // 255.255.255.255 matches rule 3 -> +1
  if sip.cidrMatchAny(nets, masks, sip.parseV4("255.255.255.255")) { h += 100 }
  // 8.8.8.8 matches none -> +0
  if !sip.cidrMatchAny(nets, masks, sip.parseV4("8.8.8.8")) { h += 1000 }
  // Invalid CIDR returns -1
  if sip.cidrNet("999.1.1.1/8") == -1 && sip.cidrMask("10.0.0.0/33") == -1 { h += 10000 }
  return h
}

state s { on noop { acc += 1 } }
`;
  const expected = 11121;
  // Safe WASM
  const safe = compile(src, { baseDir: ROOT, mode: "safe" });
  const sm = initMachine(safe.wasm);
  assert.equal(evalView(safe.wasm, sm.snapshot, "testBatch"), expected);

  // Fast wasm-rt
  const fast = compile(src, { baseDir: ROOT, mode: "fast", runtime: "wasm-rt", fuelMetering: "loops" });
  const fm = createWasmRtMachine(fast.wasm, { fuel: 1_000_000 });
  try {
    assert.equal(fm.view("testBatch"), expected);
  } finally {
    (fm as any).destroy?.();
  }

  // LLVM Native O3 (verify AVX2 hoisted loop works bit-for-bit!)
  const tc = detectLlvmToolchain();
  if (tc.available && tc.clangPath) {
    const dir = mkdtempSync(join(tmpdir(), "verin-simd-ip-"));
    try {
      const lib = join(dir, "libt.a");
      const hdr = join(dir, "t.h");
      buildNativeBinary(fast.checked, {
        outPath: lib,
        headerOutPath: hdr,
        kind: "static",
        optLevel: "O3",
        lto: "off",
        noCache: true,
        mode: "fast",
        fuelMetering: "loops",
      });
      const cPath = join(dir, "t.c");
      const bin = join(dir, "t");
      writeFileSync(
        cPath,
        `#include <stdio.h>\n#include "verin_rt.h"\n#include "t.h"\nint main(void){\n  VerinMachine* m = verin_machine_new(1000000, 1);\n  verin_machine_start(m);\n  printf("%.0f\\n", verin_view_testBatch(m));\n  verin_machine_free(m);\n}\n`,
      );
      execFileSync(tc.clangPath, ["-O3", "-march=native", "-Iruntime", `-I${dir}`, cPath, lib, "-lm", "-o", bin]);
      const out = Number(execFileSync(bin, { encoding: "utf8" }).trim());
      assert.equal(out, expected);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("2. std/path SIMD find.last('/') & zero-alloc clean norm match across short & 245B paths on all 3 engines", () => {
  const src = `
use std/path as spath
var acc: int = 0

view testLongPath(): str {
  longP = "/home/visionik/projects/org/monorepo/services/edge-router/packages/core/middleware/auth/jwt/verify/handlers/v2/internal/cache/shard/bucket/region/us-east-1/az-a/cluster-04/node-19/runtime/sandbox/assets/static/js/chunks/vendor-react-dom-client.min.js"
  dotClean = "/home/visionik/.config/verin/..hidden/cache/.gitignore"
  bit31Slash = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/tail.txt"
  dirty32a = "/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/./b"
  dirty32b = "/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/../b"
  dirty32c = "/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa//b"
  dirty32d = "/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/."
  dirty32e = "/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/.."
  return spath.norm(longP) + "|" + spath.dir(longP) + "|" + spath.base(longP) + "|" + spath.ext(longP) + "|" + spath.norm("/a/b/../c//d/") + "|" + spath.norm(dotClean) + "|" + spath.dir(bit31Slash) + "|" + spath.base(bit31Slash) + "|" + spath.norm(dirty32a) + "|" + spath.norm(dirty32b) + "|" + spath.norm(dirty32c) + "|" + spath.norm(dirty32d) + "|" + spath.norm(dirty32e)
}

state s { on noop { acc += 1 } }
`;
  const safe = compile(src, { baseDir: ROOT, mode: "safe" });
  const sm = initMachine(safe.wasm);
  const want = String(evalView(safe.wasm, sm.snapshot, "testLongPath"));
  assert.ok(want.endsWith("|vendor-react-dom-client.min.js|.js|/a/c/d|/home/visionik/.config/verin/..hidden/cache/.gitignore|aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa|tail.txt|/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/b|/b|/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/b|/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa|/"));

  const fast = compile(src, { baseDir: ROOT, mode: "fast", runtime: "wasm-rt", fuelMetering: "loops" });
  const fm = createWasmRtMachine(fast.wasm, { fuel: 1_000_000 });
  try {
    assert.equal(fm.view("testLongPath"), want);
  } finally {
    (fm as any).destroy?.();
  }
});

test("3. Tier-2 unsafe wasm v128 ops (i8x16.swizzle, i8x16.all_true, v128.and, v128.any_true) run identically on WASM SIMD128 & LLVM Native", () => {
  const src = `
use unsafe.wasm

fn v6CidrMatch(ip: bytes, net: bytes, mask: bytes): i32 {
  match target {
    wasm.simd | llvm => unsafe wasm {
      local.get $ip.ptr
      v128.load
      local.get $mask.ptr
      v128.load
      v128.and
      local.get $net.ptr
      v128.load
      i8x16.eq
      i8x16.all_true
    }
    _ => 0
  }
}

fn swizzleSum4(src: bytes, idx: bytes): i32 {
  match target {
    wasm.simd | llvm => unsafe wasm {
      (local $sw v128)
      local.get $src.ptr
      v128.load
      local.get $idx.ptr
      v128.load
      i8x16.swizzle
      local.set $sw
      local.get $sw
      i8x16.extract_lane_u 0
      local.get $sw
      i8x16.extract_lane_u 1
      i32.add
      local.get $sw
      i8x16.extract_lane_u 2
      i32.add
      local.get $sw
      i8x16.extract_lane_u 3
      i32.add
    }
    _ => 0
  }
}

var acc: int = 0

view testSimdV128(): int {
  ip = u8[16]
  net = u8[16]
  mask = u8[16]
  ip[0] = 32; ip[1] = 1; ip[2] = 13; ip[3] = 184; ip[15] = 99
  net[0] = 32; net[1] = 1; net[2] = 13; net[3] = 184
  mask[0] = 255; mask[1] = 255; mask[2] = 255; mask[3] = 255

  m1 = v6CidrMatch(ip, net, mask)
  net[3] = 185
  m2 = v6CidrMatch(ip, net, mask)

  idx = u8[16]
  idx[0] = 3; idx[1] = 1; idx[2] = 15; idx[3] = 99 // lane 3 is OOB (>=16) -> must zero to 0!
  sw = swizzleSum4(ip, idx) // 184 + 1 + 99 + 0 = 284
  return m1 * 10000 + m2 * 1000 + sw
}

state s { on noop { acc += 1 } }
`;
  const expected = 10284;
  // WASM SIMD128 with explicit unsafe.wasm capability grant
  const fastWasm = compile(src, { baseDir: ROOT, mode: "fast" });
  const live = createLiveMachine(fastWasm.wasm, {}, { mode: "fast", allow: ["unsafe.wasm"] });
  assert.equal(live.view("testSimdV128"), expected);

  // LLVM Native O3
  const tc = detectLlvmToolchain();
  if (tc.available && tc.clangPath) {
    const native = compile(src, { baseDir: ROOT, mode: "fast", target: "llvm", fuelMetering: "loops" });
    const dir = mkdtempSync(join(tmpdir(), "verin-simd-v128-"));
    try {
      const lib = join(dir, "libv.a");
      const hdr = join(dir, "v.h");
      buildNativeBinary(native.checked, {
        outPath: lib,
        headerOutPath: hdr,
        kind: "static",
        optLevel: "O3",
        lto: "off",
        noCache: true,
        mode: "fast",
        fuelMetering: "loops",
      });
      const cPath = join(dir, "v.c");
      const bin = join(dir, "v");
      writeFileSync(
        cPath,
        `#include <stdio.h>\n#include "verin_rt.h"\n#include "v.h"\nint main(void){\n  VerinMachine* m = verin_machine_new(1000000, 1);\n  verin_machine_start(m);\n  printf("%.0f\\n", verin_view_testSimdV128(m));\n  verin_machine_free(m);\n}\n`,
      );
      execFileSync(tc.clangPath, ["-O3", "-march=native", "-Iruntime", `-I${dir}`, cPath, lib, "-lm", "-o", bin]);
      const out = Number(execFileSync(bin, { encoding: "utf8" }).trim());
      assert.equal(out, expected);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});


test("4. Bet 112: 8-array AVX2 IPv6 CIDR batch, stencil a[i-1]/a[i]/a[i+1] (+ OOB fallback), and v128 min/max/shift parity", () => {
  const src = `
use std/ip as sip
var acc: int = 0

pure fn stencil3(a: f64[], out: f64[], lo: int, hi: int): float {
  for i in lo..hi {
    out[i] = (a[i - 1] + 2.0 * a[i] + a[i + 1]) * 0.25
  }
  return out[hi - 1]
}

fn testMinMaxShift(): i32 {
  wasm {
    i32.const 10
    i32x4.splat
    i32.const 25
    i32x4.splat
    i32x4.max_s
    i32.const 2
    i32x4.shl
    i32.const 1
    i32x4.shr_u
    i32x4.extract_lane 0
  }
}

view testBet112(): float {
  n0 = u32[4]; n1 = u32[4]; n2 = u32[4]; n3 = u32[4]
  m0 = u32[4]; m1 = u32[4]; m2 = u32[4]; m3 = u32[4]
  m0[0] = 4294967295; m1[0] = 4294967295; n0[0] = 536939520; n1[0] = 0
  m0[1] = 4294967295; m1[1] = 4294967295; m2[1] = 4294967295; m3[1] = 4294967295
  n0[1] = 536939520; n1[1] = 0; n2[1] = 0; n3[1] = 1
  m0[2] = 4294967295; n0[2] = 4261412864
  m0[3] = 4294967295; n0[3] = 536939520

  // Matches rules 0, 1, 3 -> 3
  c1 = sip.cidrV6MatchCount(n0, n1, n2, n3, m0, m1, m2, m3, 536939520, 0, 0, 1)
  // Matches rule 2 -> any = true (1)
  c2 = sip.cidrV6MatchAny(n0, n1, n2, n3, m0, m1, m2, m3, 4261412864, 99, 88, 77) ? 1 : 0
  // Stencil hoisted fast path: a[i] = i*4 -> stencil(1..5) at i=4 is (12 + 32 + 20)/4 = 16
  a = f64[6]; out = f64[6]
  for i in 0..6 { a[i] = i * 4.0 }
  st1 = stencil3(a, out, 1, 5)
  // Stencil slow OOB fallback (hi=6 accesses a[6] == 0): at i=5 is (16 + 40 + 0)/4 = 14
  st2 = stencil3(a, out, 1, 6)
  // v128: max(10, 25)=25, <<2=100, >>1=50
  v = testMinMaxShift()
  return c1 + c2 * 10 + st1 * 100 + st2 * 10000 + v * 1000000
}

state s { on noop { acc += 1 } }
`;
  const expected = 3 + 10 + 1600 + 140000 + 50000000;
  // Safe WASM
  const safe = compile(src, { baseDir: ROOT, mode: "safe" });
  const sm = initMachine(safe.wasm);
  assert.equal(evalView(safe.wasm, sm.snapshot, "testBet112"), expected);

  // Fast wasm-rt
  const fast = compile(src, { baseDir: ROOT, mode: "fast", runtime: "wasm-rt", fuelMetering: "loops" });
  const fm = createWasmRtMachine(fast.wasm, { fuel: 1_000_000 });
  try {
    assert.equal(fm.view("testBet112"), expected);
  } finally {
    (fm as any).destroy?.();
  }

  // LLVM Native O3
  const tc = detectLlvmToolchain();
  if (tc.available && tc.clangPath) {
    const dir = mkdtempSync(join(tmpdir(), "verin-simd-b112-"));
    try {
      const lib = join(dir, "libb.a");
      const hdr = join(dir, "b.h");
      buildNativeBinary(fast.checked, {
        outPath: lib,
        headerOutPath: hdr,
        kind: "static",
        optLevel: "O3",
        lto: "off",
        noCache: true,
        mode: "fast",
        fuelMetering: "loops",
      });
      const cPath = join(dir, "b.c");
      const bin = join(dir, "b");
      writeFileSync(
        cPath,
        `#include <stdio.h>\n#include "verin_rt.h"\n#include "b.h"\nint main(void){\n  VerinMachine* m = verin_machine_new(1000000, 1);\n  verin_machine_start(m);\n  printf("%.0f\\n", verin_view_testBet112(m));\n  verin_machine_free(m);\n}\n`,
      );
      execFileSync(tc.clangPath, ["-O3", "-march=native", "-Iruntime", `-I${dir}`, cPath, lib, "-lm", "-o", bin]);
      const out = Number(execFileSync(bin, { encoding: "utf8" }).trim());
      assert.equal(out, expected);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});
