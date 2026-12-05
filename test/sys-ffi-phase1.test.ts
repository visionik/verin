import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  buildNativeBinary,
  check,
  compile,
  detectLlvmToolchain,
  emitLlvm,
  parse,
} from "../src/index.ts";
import { defaultLlvmTarget, defaultWasmTarget, type CompileTarget } from "../src/target.ts";
import { computeCStructLayout, lowerCParam, lowerCReturn } from "../src/c-abi.ts";

const tc = detectLlvmToolchain();

function runNativeSys(
  src: string,
  allowCapabilities: string[],
  extraLinkerFlags: string[] = [],
  extraCFlags: string[] = [],
): { emits: Array<{ port: string; args: unknown[] }>; raw: string } {
  const checked = check(parse(src), { target: defaultLlvmTarget() });
  const errs = checked.diagnostics.filter((d) => d.severity === "error");
  assert.equal(errs.length, 0, `Unexpected check errors:\n${errs.map((e) => e.message).join("\n")}`);
  const dir = mkdtempSync(join(tmpdir(), "verin-sys-test-"));
  try {
    const binPath = join(dir, "app");
    buildNativeBinary(checked, {
      outPath: binPath,
      kind: "exe",
      mode: "fast",
      optLevel: "O2",
      lto: "off",
      allowCapabilities,
      extraLinkerFlags,
      extraCFlags,
    });
    const raw = execFileSync(binPath, { encoding: "utf8" });
    const parsed = JSON.parse(raw.trim());
    return { emits: parsed.emits ?? [], raw };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("#49.1: quarantine gates (WASM rejection, missing use sys.*, missing --allow-cap, cstr NUL, invalid struct(c))", () => {
  // 1. WASM build must reject `use sys.ffi` and `use sys.mem`
  assert.throws(
    () => compile(`use sys.ffi\nextern "C" from "c" { fn strlen(s: Ptr[u8]): usize }\nreturn 0`),
    /quarantined to native targets/i,
  );
  assert.throws(
    () => compile(`use sys.mem\nv = sys.mem.alloc(64)\nsys.mem.free(v)\nreturn 0`),
    /quarantined to native targets/i,
  );

  // 2. Missing `use sys.ffi` must fail check on extern "C", export "C", c"...", struct(c), unit(raw)
  const missingExtern = check(parse(`extern "C" from "c" { fn strlen(s: Ptr[u8]): usize }\nreturn 0`), { target: defaultLlvmTarget() });
  assert.ok(missingExtern.diagnostics.some((d) => /requires 'use sys\.ffi'/i.test(d.message)));

  const missingCstr = check(parse(`p = c"/dev/kvm"\nreturn 0`), { target: defaultLlvmTarget() });
  assert.ok(missingCstr.diagnostics.some((d) => /sys\.ffi/i.test(d.message)));

  const missingStructC = check(parse(`struct(c) Foo { x: i32 }\nreturn 0`), { target: defaultLlvmTarget() });
  assert.ok(missingStructC.diagnostics.some((d) => /struct\(c\) 'Foo' requires 'use sys\.ffi'/i.test(d.message)));

  const missingUnitRaw = check(parse(`unit(raw) low\ninterface { fn f(): i32 }\nimpl { fn f(): i32 { return 1 } }`), { target: defaultLlvmTarget() });
  assert.ok(missingUnitRaw.diagnostics.some((d) => /unit\(raw\).*requires 'use sys\.ffi'/i.test(d.message)));

  // 3. Interior NUL in c"..." rejected at lex time
  assert.throws(() => parse(`use sys.ffi\np = c"abc\\0def"`), /interior NUL/i);
  assert.throws(() => parse(`use sys.ffi\np = c"abc\\x00def"`), /interior NUL/i);

  // 4. Invalid struct(c) fields (managed `str`, non-power-of-2 align, recursive cycle)
  const badField = check(parse(`use sys.ffi\nstruct(c) Bad { s: str }\nreturn 0`), { target: defaultLlvmTarget() });
  assert.ok(badField.diagnostics.some((d) => /not a valid C-ABI type/i.test(d.message)));

  const badAlign = check(parse(`use sys.ffi\nstruct(c, align: 3) BadA { x: i32 }\nreturn 0`), { target: defaultLlvmTarget() });
  assert.ok(badAlign.diagnostics.some((d) => /power of 2/i.test(d.message)));

  const badRec = check(parse(`use sys.ffi\nstruct(c) Node { next: Node }\nreturn 0`), { target: defaultLlvmTarget() });
  assert.ok(badRec.diagnostics.some((d) => /Recursive by-value struct\(c\)/i.test(d.message)));

  // 5. Native build denies sys.ffi / sys.mem unless granted via allowCapabilities
  if (tc.available) {
    const okChecked = check(parse(`use sys.ffi\nextern "C" from "c" { fn strlen(s: Ptr[u8]): usize }\nemit r(strlen(c"hi"))`), { target: defaultLlvmTarget() });
    assert.equal(okChecked.diagnostics.filter((d) => d.severity === "error").length, 0);
    const dir = mkdtempSync(join(tmpdir(), "verin-sys-deny-"));
    try {
      assert.throws(
        () => buildNativeBinary(okChecked, { outPath: join(dir, "denied"), kind: "exe", allowCapabilities: [] }),
        /quarantined sys capability 'sys\.ffi'/i,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    // 6. Pure Verin binary emits ZERO verin_sys_* declarations
    const pureChecked = check(parse(`emit ok(40 + 2)`), { target: defaultLlvmTarget() });
    const pureLl = emitLlvm(pureChecked, { mode: "fast" });
    assert.equal(pureLl.includes("verin_sys_"), false);
  }
});

test("#49.2: compile-time if/match on target.* prunes dead OS declarations & branches before type-checking", () => {
  const src = `
use sys.ffi

match target.os {
  "macos" => {
    extern "C" from framework("Hypervisor") {
      fn hv_only_macos(x: i32): i32
    }
    const PAGE_SIZE = 16384
  }
  "linux" => {
    extern "C" from "c" {
      fn strlen(s: Ptr[u8]): usize
    }
    const PAGE_SIZE = 4096
  }
}

if target.os == "macos" && target.arch == "aarch64" {
  const ARCH_TAG = "apple-silicon"
} else if target.os == "linux" && target.arch == "x86_64" {
  const ARCH_TAG = "linux-x64"
} else {
  const ARCH_TAG = "other"
}

fn pick(): i32 {
  if target.os == "macos" {
    return hv_only_macos(1)
  } else {
    return strlen(c"hello")
  }
}

emit info(PAGE_SIZE, ARCH_TAG, target.ptr.bytes, target.endian, target.kind)
`;

  // Simulate macOS ARM64: must prune `strlen`, keep `hv_only_macos`, PAGE_SIZE = 16384
  const macTarget: CompileTarget = { backend: "llvm", simd: true, arch: "arm64", os: "darwin" };
  const macChecked = check(parse(src), { target: macTarget });
  assert.equal(macChecked.diagnostics.filter((d) => d.severity === "error").length, 0);
  const macLl = emitLlvm(macChecked, { target: macTarget, mode: "fast" });
  assert.ok(macLl.includes("@hv_only_macos"));
  assert.equal(macLl.includes("@strlen"), false);

  // Simulate Linux x86-64: must prune `hv_only_macos`, keep `strlen`, PAGE_SIZE = 4096
  const linTarget: CompileTarget = { backend: "llvm", simd: true, arch: "x86_64", os: "linux" };
  const linChecked = check(parse(src), { target: linTarget });
  assert.equal(linChecked.diagnostics.filter((d) => d.severity === "error").length, 0);
  const linLl = emitLlvm(linChecked, { target: linTarget, mode: "fast" });
  assert.ok(linLl.includes("@strlen"));
  assert.equal(linLl.includes("@hv_only_macos"), false);

  // Live run on host
  if (tc.available && process.platform === "linux" && process.arch === "x64") {
    const { emits } = runNativeSys(src, ["sys.ffi"]);
    assert.deepEqual(emits[0]?.args, [4096, "linux-x64", 8, "little", "native"]);
  }
});

test("#49.3: c\"...\" literals, sys.ffi.cstr.* (stack + >512B heap), str.read, bytes.read, errno, export C qsort", (t) => {
  if (!tc.available) {
    t.skip("clang not available");
    return;
  }
  const src = `
use sys.ffi, sys.mem

extern "C" from "c" {
  fn strlen(s: Ptr[u8]): usize
  fn getenv(name: Ptr[u8]): Ptr[u8]
  fn qsort(base: PtrMut[u8], nmemb: usize, size: usize, cmp: FnPtr[(Ptr[i32], Ptr[i32]): i32])
}

export "C" fn cmp_i32(a: Ptr[i32], b: Ptr[i32]): i32 {
  av = a.read()
  bv = b.read()
  if av < bv { return -1 }
  if av > bv { return 1 }
  return 0
}

fn runAll(): str {
  // 1. Static c"..." literal
  nLit = strlen(c"verin-sys")

  // 2. Dynamic str -> cstr.with (stack <=511B path + >600B heap fallback path)
  dynShort = "hello-world"
  nShort = sys.ffi.cstr.with(dynShort, p => strlen(p))
  b = str.builder(cap: 700)
  for i in 0..60 { b.push("0123456789") }
  dynLong = b.str()
  nLong = sys.ffi.cstr.with(dynLong, p => strlen(p))

  // 3. Owned cstr.alloc + defer cstr.free + cstr.read (full & bounded max:) + str.read + bytes.read
  cp = sys.ffi.cstr.alloc("abcdef1234")
  defer sys.ffi.cstr.free(cp)
  fullRead = sys.ffi.cstr.read(cp) ?? "ERR"
  maxRead = sys.ffi.cstr.read(cp, max: 4) ?? "ERR"
  binRead = sys.ffi.str.read(cp, 6)
  rawBytes = sys.ffi.bytes.read(cp, 3)

  // 4. Null C string -> null -> ?? fallback
  missingEnv = sys.ffi.cstr.read(getenv(c"VERIN_DEFINITELY_UNSET_ENV_XYZ_999")) ?? "UNSET"

  // 5. Machineless export "C" fn passed as FnPtr to libc qsort
  buf = sys.mem.alloc(20, align: 8)
  defer sys.mem.free(buf)
  buf.write.i32le(0, 42)
  buf.write.i32le(4, -7)
  buf.write.i32le(8, 100)
  buf.write.i32le(12, 0)
  buf.write.i32le(16, 13)
  qsort(buf.ptr, 5, 4, cmp_i32)
  sorted = str(buf.as.i32le(0)) + "," + str(buf.as.i32le(4)) + "," + str(buf.as.i32le(8)) + "," + str(buf.as.i32le(12)) + "," + str(buf.as.i32le(16))

  return str(nLit) + "|" + str(nShort) + "|" + str(nLong) + "|" + fullRead + "|" + maxRead + "|" + binRead + "|" + str(len(rawBytes)) + "|" + missingEnv + "|" + sorted
}

emit out(runAll())
`;

  const { emits } = runNativeSys(src, ["sys.ffi", "sys.mem"], [], ["-fsanitize=address,undefined"]);
  assert.equal(emits.length, 1);
  assert.equal(
    emits[0]!.args[0],
    "9|11|600|abcdef1234|abcd|abcdef|3|UNSET|-7,0,13,42,100",
  );
});

test("#49.4: src/c-abi.ts layout & Clang differential C-ABI test (SysV + ARM64 HFA, packed, align, byval/sret, var out-params)", (t) => {
  // 1. Unit-check ARM64 AAPCS64 and x86-64 SysV ABI lowering rules directly
  const ast = parse(`
use sys.ffi
struct(c) S8 { a: i32; b: i32 }
struct(c) S12 { a: i32; b: i32; c: i32 }
struct(c) S16m { a: i64; b: f64 }
struct(c) HFA3 { x: f32; y: f32; z: f32 }
struct(c) S24 { a: i64; b: i64; c: i64 }
struct(c, packed) SPack { tag: u8; val: u64 }
struct(c, align: 16) SAlign { a: i32; b: i32 }
return 0
`);
  const cStructs = new Map((ast.structs ?? []).map((s) => [s.name, s]));
  assert.equal(computeCStructLayout("S8", cStructs).size, 8);
  assert.equal(computeCStructLayout("S12", cStructs).size, 12);
  assert.equal(computeCStructLayout("S16m", cStructs).size, 16);
  assert.equal(computeCStructLayout("HFA3", cStructs).size, 12);
  assert.equal(computeCStructLayout("S24", cStructs).size, 24);
  assert.equal(computeCStructLayout("SPack", cStructs).size, 9);
  assert.equal(computeCStructLayout("SPack", cStructs).fields[1]!.offset, 1);
  assert.equal(computeCStructLayout("SAlign", cStructs).size, 16);
  assert.equal(computeCStructLayout("SAlign", cStructs).align, 16);

  // x86-64 SysV expectations (matching Clang)
  assert.deepEqual(lowerCParam("S8", cStructs, "x86_64").kind, "direct");
  assert.deepEqual((lowerCParam("S12", cStructs, "x86_64") as any).llvmTypes, ["i64", "i32"]);
  assert.deepEqual((lowerCParam("S16m", cStructs, "x86_64") as any).llvmTypes, ["i64", "double"]);
  assert.deepEqual((lowerCParam("HFA3", cStructs, "x86_64") as any).llvmTypes, ["<2 x float>", "float"]);
  assert.equal(lowerCParam("S24", cStructs, "x86_64").kind, "byval");
  assert.equal(lowerCParam("SPack", cStructs, "x86_64").kind, "byval");
  assert.equal(lowerCReturn("S24", cStructs, "x86_64").kind, "sret");
  assert.equal((lowerCReturn("HFA3", cStructs, "x86_64") as any).llvmType, "{ <2 x float>, float }");

  // ARM64 AAPCS64 expectations (matching Clang)
  assert.deepEqual((lowerCParam("S12", cStructs, "arm64") as any).llvmTypes, ["[2 x i64]"]);
  assert.deepEqual((lowerCParam("S16m", cStructs, "arm64") as any).llvmTypes, ["[2 x i64]"]);
  assert.deepEqual((lowerCParam("HFA3", cStructs, "arm64") as any).llvmTypes, ["[3 x float]"]);
  assert.deepEqual((lowerCParam("SPack", cStructs, "arm64") as any).llvmTypes, ["[2 x i64]"]);
  assert.equal(lowerCParam("S24", cStructs, "arm64").kind, "indirect");
  assert.equal(lowerCReturn("S24", cStructs, "arm64").kind, "sret");
  assert.equal((lowerCReturn("HFA3", cStructs, "arm64") as any).llvmType, "[3 x float]");

  if (!tc.available) {
    t.skip("clang not available");
    return;
  }

  // 2. Live Clang differential test: compile C struct-ABI functions with `clang -c` and link with Verin!
  const dir = mkdtempSync(join(tmpdir(), "verin-cabi-diff-"));
  try {
    const cFile = join(dir, "abi_oracle.c");
    const cObj = join(dir, "abi_oracle.o");
    writeFileSync(
      cFile,
      `
#include <stdint.h>
#include <stddef.h>
#include <stdalign.h>

typedef struct { int32_t a; int32_t b; } S8;
typedef struct { int32_t a; int32_t b; int32_t c; } S12;
typedef struct { int64_t a; double b; } S16m;
typedef struct { float x; float y; float z; } HFA3;
typedef struct { int64_t a; int64_t b; int64_t c; } S24;
typedef struct __attribute__((packed)) { uint8_t tag; uint64_t val; } SPack;
typedef struct __attribute__((aligned(16))) { int32_t a; int32_t b; } SAlign;

S8 c_add_s8(S8 s) { return (S8){ s.a + 10, s.b * 3 }; }
S12 c_add_s12(S12 s) { return (S12){ s.a + 1, s.b + 2, s.c + 3 }; }
S16m c_add_s16m(S16m s) { return (S16m){ s.a + 100, s.b + 0.5 }; }
HFA3 c_scale_hfa3(HFA3 s, float k) { return (HFA3){ s.x * k, s.y * k, s.z * k }; }
S24 c_add_s24(S24 s) { return (S24){ s.a + 1, s.b + 2, s.c + 3 }; }
SPack c_flip_pack(SPack s) { return (SPack){ (uint8_t)(s.tag ^ 0xFFu), s.val + 7ULL }; }
int32_t c_check_out(int32_t in_v, int32_t* out_a, uint64_t* out_b) {
  *out_a = in_v * 5;
  *out_b = 0x1122334455667788ULL;
  return 1;
}
int32_t c_sizeof_pack(void) { return (int32_t)sizeof(SPack); }
int32_t c_sizeof_align(void) { return (int32_t)sizeof(SAlign); }

extern S16m verin_cb_s16m(S16m s);
extern S24 verin_cb_s24(S24 s);
int64_t c_call_verin_cbs(void) {
  S16m r1 = verin_cb_s16m((S16m){ 77, 1.25 });
  S24 r2 = verin_cb_s24((S24){ 10, 20, 30 });
  return r1.a + (int64_t)(r1.b * 4.0) + r2.a + r2.b + r2.c;
}
`,
      "utf8",
    );
    execFileSync(tc.clangPath, ["-std=c11", "-O2", "-c", cFile, "-o", cObj], { stdio: "pipe" });

    const verinSrc = `
use sys.ffi

struct(c) S8 { a: i32; b: i32 }
struct(c) S12 { a: i32; b: i32; c: i32 }
struct(c) S16m { a: i64; b: f64 }
struct(c) HFA3 { x: f32; y: f32; z: f32 }
struct(c) S24 { a: i64; b: i64; c: i64 }
struct(c, packed) SPack { tag: u8; val: u64 }
struct(c, align: 16) SAlign { a: i32; b: i32 }

extern "C" {
  fn c_add_s8(s: S8): S8
  fn c_add_s12(s: S12): S12
  fn c_add_s16m(s: S16m): S16m
  fn c_scale_hfa3(s: HFA3, k: f32): HFA3
  fn c_add_s24(s: S24): S24
  fn c_flip_pack(s: SPack): SPack
  fn c_check_out(in_v: i32, var out_a: i32, var out_b: u64): i32
  fn c_sizeof_pack(): i32
  fn c_sizeof_align(): i32
  fn c_call_verin_cbs(): i64
}

export "C" fn verin_cb_s16m(s: S16m): S16m {
  return S16m { a: s.a + 3, b: s.b + 0.75 }
}

export "C" fn verin_cb_s24(s: S24): S24 {
  return S24 { a: s.a * 2, b: s.b * 2, c: s.c * 2 }
}

s8 = c_add_s8(S8 { a: 5, b: 7 })
s12 = c_add_s12(S12 { a: 10, b: 20, c: 30 })
s16 = c_add_s16m(S16m { a: 42, b: 2.25 })
h3 = c_scale_hfa3(HFA3 { x: 1.5, y: 2.0, z: 3.5 }, 2.0)
s24 = c_add_s24(S24 { a: 100, b: 200, c: 300 })
sp = c_flip_pack(SPack { tag: 0x0F, val: 0x0102030405060700 })
outA: i32 = 0
outB: u64 = 0
okOut = c_check_out(9, outA, outB)
exactU64Ok = outB == 0x1122334455667788
packValOk = sp.val == 0x0102030405060707
cbSum = c_call_verin_cbs()

emit res1(
  s8.a, s8.b,
  s12.a + s12.b + s12.c,
  s16.a, s16.b,
  h3.x + h3.y + h3.z,
  s24.a + s24.b + s24.c,
  sp.tag
)
emit res2(
  packValOk,
  okOut, outA, exactU64Ok,
  c_sizeof_pack(), c_sizeof_align(), cbSum
)
`;
    const { emits } = runNativeSys(verinSrc, ["sys.ffi"], [cObj]);
    assert.equal(emits.length, 2);
    assert.equal(emits[0]!.args[0], 15);
    assert.equal(emits[0]!.args[1], 21);
    assert.equal(emits[0]!.args[2], 66);
    assert.equal(emits[0]!.args[3], 142);
    assert.equal(emits[0]!.args[4], 2.75);
    assert.equal(emits[0]!.args[5], 14);
    assert.equal(emits[0]!.args[6], 606);
    assert.equal(emits[0]!.args[7], 0xf0);
    assert.equal(emits[1]!.args[0], true);
    assert.equal(emits[1]!.args[1], 1);
    assert.equal(emits[1]!.args[2], 45);
    assert.equal(emits[1]!.args[3], true);
    assert.equal(emits[1]!.args[4], 9);
    assert.equal(emits[1]!.args[5], 16);
    assert.equal(emits[1]!.args[6], 208);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("#49.5: sys.mem (alloc/map/view/slice/endian/volatile/copy/fill/zero + exact 64-bit u64 > 2^53) under ASAN+UBSAN", (t) => {
  if (!tc.available) {
    t.skip("clang not available");
    return;
  }
  const src = `
use sys.mem

fn testMem(): str {
  // 1. Aligned alloc + defer free + exact 64-bit u64 round-trip (> 2^53)
  v = sys.mem.alloc(64, align: 64)
  defer sys.mem.free(v)

  big: u64 = 0xdeadbeefcafebabe
  v.write.u64le(0, big)
  gotLe: u64 = v.as.u64le(0)
  v.write.u64be(8, big)
  gotBe: u64 = v.as.u64be(8)
  u64Exact = (gotLe == 0xdeadbeefcafebabe) && (gotBe == 0xdeadbeefcafebabe) && ((gotLe & 0xffff) == 0xbabe)

  // 2. Endian u16/u32/f64 + volatile MMIO load/store
  v.write.u32be(16, 0x12345678)
  v.write.f64le(24, 3.25)
  v.volatile.write.u32(32, 0x00abcdef)
  mmio = v.volatile.read.u32(32)

  // 3. Zero-copy slice v[lo..hi] + sys.mem.fill / copy / zero
  sub = v[16..32]
  subLen = sub.len
  subVal = sub.as.u32be(0)
  sys.mem.fill(v.ptr.offset(40), 0x5a, 8)
  filled = v.as.u8(47)
  sys.mem.copy(v.ptr.offset(48), v.ptr.offset(40), 8)
  copied = v.as.u8(55)
  sys.mem.zero(v.ptr.offset(48), 8)
  zeroed = v.as.u8(55)

  // 4. Anonymous mmap + unmap
  page = sys.mem.map(4096, prot: .rw, flags: .private)
  defer sys.mem.unmap(page)
  page.write.u32le(4092, 0x778899aa)
  pageVal = page.as.u32le(4092)

  // 5. Ptr.addr() -> sys.mem.ptr() round-trip
  a: usize = v.ptr.addr()
  p2 = sys.mem.ptr(a)
  ptrMatch = p2 == v.ptr && p2 != null

  return (u64Exact ? "1" : "0") + "|" + str(subLen) + "|" + str(subVal) + "|" + str(mmio) + "|" + str(filled) + "|" + str(copied) + "|" + str(zeroed) + "|" + str(pageVal) + "|" + (ptrMatch ? "1" : "0") + "|" + str(v.as.f64le(24))
}

emit out(testMem())
`;
  const { emits } = runNativeSys(src, ["sys.mem"], [], ["-fsanitize=address,undefined"]);
  assert.equal(emits.length, 1);
  assert.equal(
    emits[0]!.args[0],
    `1|16|${0x12345678}|${0x00abcdef}|${0x5a}|${0x5a}|0|${0x778899aa}|1|3.25`,
  );
});
