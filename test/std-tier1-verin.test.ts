import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { bytesXxhash32, bytesXxhash64Hex } from "../src/s2-stdlib.ts";
import { emitLlvm } from "../src/llvm-emit.ts";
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

function runAllThree(src: string, fuelLimit?: number): { safe: any; fast: any; native?: any } {
  const { wasm: wSafe } = compile(src, { mode: "safe" });
  const safe = initMachine(wSafe, {}, fuelLimit ? { fuelLimit } : undefined).output;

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
    const dir = mkdtempSync(join(tmpdir(), "verin-std-t1-"));
    try {
      const exe = join(dir, "t1_bin");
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

test("1. Tier 1 std-linker tree-shakes unused stdlib functions and preserves local shadowing", () => {
  const onlyExt = resolveProgramImports(parse(`
fn f(p: str): str { return path.ext(p) }
state S { entry { -> D(f("/a/b.ts")) } }
final state D(res)
`));
  const stdFns = onlyExt.fns.filter((f) => f.name.startsWith("__std_")).map((f) => f.name).sort();
  assert.deepEqual(stdFns, ["__std_path__ext", "__std_path__rfindSlash"]);

  const none = resolveProgramImports(parse(`
fn f(x: int): int { return x + 1 }
state S { entry { -> D(f(41)) } }
final state D(res)
`));
  assert.equal(none.fns.filter((f) => f.name.startsWith("__std_")).length, 0);

  const shadowed = resolveProgramImports(parse(`
fn f(): str {
  path = { ext: "local" }
  return path.ext
}
state S { entry { -> D(f()) } }
final state D(res)
`));
  assert.equal(shadowed.fns.filter((f) => f.name.startsWith("__std_")).length, 0);
});

test("2. Tier 1 packages/std/encoding.verin: SIMD hex, base64/base64url, SIMD utf8Valid, uriEncode/Decode match across all 3 engines", () => {
  const src = `
fn testEncoding(): record {
  // 0B, 3B, 16B, and 19B SIMD hex round-trips
  h0 = bytes("").hex.encode()
  h3 = bytes("Hi!").hex.encode()
  h19 = bytes("0123456789abcdefXYZ").hex.encode()
  hdOk = bytes.hex.decode(h19).str() == "0123456789abcdefXYZ"
  hdOdd = bytes.hex.decode("abc") == null
  hdBad = bytes.hex.decode("zz") == null

  // Base64 & Base64URL across rem 0, 1, 2
  b64_0 = bytes("abc").base64.encode()
  b64_1 = bytes("a").base64.encode()
  b64_2 = bytes("ab").base64.encode()
  b64_u = bytes("foo?bar>baz").base64.url.encode()
  b64Ok = bytes.base64.decode(" " + b64_1 + "\\n").str() == "a" && bytes.base64.decode(b64_2).str() == "ab"
  b64uOk = bytes.base64.url.decode(b64_u).str() == "foo?bar>baz"
  // Boundary lengths (15B -> 20 b64 chars, 16B -> 22 url chars, 17B -> 23 url chars, 33B -> 44 chars)
  b64Bnd = bytes.base64.url.decode(bytes("0123456789abcde").base64.url.encode()).str() == "0123456789abcde" &&
    bytes.base64.url.decode(bytes("0123456789abcdef").base64.url.encode()).str() == "0123456789abcdef" &&
    bytes.base64.decode(bytes("0123456789abcdefg").base64.encode()).str() == "0123456789abcdefg" &&
    bytes.base64.decode(bytes("0123456789abcdef0123456789abcdefX").base64.encode()).str() == "0123456789abcdef0123456789abcdefX"
  b64Bad = bytes.base64.decode("@@@!") == null

  // SIMD UTF-8 fast-skip (>32B ASCII) + valid multibyte + invalid overlong/surrogate
  longAscii = bytes("The quick brown fox jumps over the lazy dog 1234567890!").utf8.valid()
  badSur = u8[3]
  badSur[0] = 237
  badSur[1] = 160
  badSur[2] = 128
  surInvalid = badSur.utf8.valid()

  // URI encode / decode
  uEnc = "hello world/a?b=1&c=2~_-.!".uri.encode()
  uDec = uEnc.uri.decode()

  return { h0, h3, h19, hdOk, hdOdd, hdBad, b64_0, b64_1, b64_2, b64_u, b64Ok, b64uOk, b64Bnd, b64Bad, longAscii, surInvalid, uEnc, uDec }
}
state Start { entry { -> Done(testEncoding()) } }
final state Done(res)
`;
  const r = runAllThree(src);
  assert.equal(r.safe.h0, "");
  assert.equal(r.safe.h3, "486921");
  assert.equal(r.safe.h19, Buffer.from("0123456789abcdefXYZ").toString("hex"));
  assert.equal(r.safe.hdOk, true);
  assert.equal(r.safe.hdOdd, true);
  assert.equal(r.safe.hdBad, true);
  assert.equal(r.safe.b64_0, "YWJj");
  assert.equal(r.safe.b64_1, "YQ==");
  assert.equal(r.safe.b64_2, "YWI=");
  assert.equal(r.safe.b64_u, Buffer.from("foo?bar>baz").toString("base64url"));
  assert.equal(r.safe.b64Ok, true);
  assert.equal(r.safe.b64uOk, true);
  assert.equal(r.safe.b64Bnd, true);
  assert.equal(r.safe.b64Bad, true);
  assert.equal(r.safe.longAscii, true);
  assert.equal(r.safe.surInvalid, false);
  assert.equal(r.safe.uEnc, "hello%20world%2Fa%3Fb%3D1%26c%3D2~_-.%21");
  assert.equal(r.safe.uDec, "hello world/a?b=1&c=2~_-.!");
  assert.deepEqual(r.fast, r.safe);
  if (tc.available) assert.deepEqual(r.native, r.safe);
});

test("3. Tier 1 packages/std/checksum.verin: crc32, crc32c, xxhash32 (short & >=16B) match across all 3 engines", () => {
  const src = `
fn testChecksums(): record {
  v = bytes("123456789")
  longV = bytes("The quick brown fox jumps over the lazy dog!")
  return {
    c32: v.crc32(),
    c32c: v.crc32c(),
    xxShort: v.xxhash32(0),
    xxSeed: v.xxhash32(42),
    xxLong: longV.xxhash32(0),
    c32Empty: bytes("").crc32(),
    xx64Empty: bytes("").xxhash64(0),
    xx64Short: v.xxhash64(0),
    xx64Seed: v.xxhash64(42),
    xx64Long: longV.xxhash64(0),
    xx64LongSeed: longV.xxhash64(42)
  }
}
state Start { entry { -> Done(testChecksums()) } }
final state Done(res)
`;
  const r = runAllThree(src);
  assert.equal(r.safe.c32, 0xcbf43926);
  assert.equal(r.safe.c32c, 0xe3069283);
  assert.equal(r.safe.c32Empty, 0);
  assert.equal(r.safe.xxShort, 0x937bad67);
  assert.equal(r.safe.xxSeed, bytesXxhash32(Buffer.from("123456789"), 42));
  assert.equal(r.safe.xxLong, bytesXxhash32(Buffer.from("The quick brown fox jumps over the lazy dog!"), 0));
  assert.equal(r.safe.xx64Empty, bytesXxhash64Hex(Buffer.from(""), 0));
  assert.equal(r.safe.xx64Short, bytesXxhash64Hex(Buffer.from("123456789"), 0));
  assert.equal(r.safe.xx64Seed, bytesXxhash64Hex(Buffer.from("123456789"), 42));
  assert.equal(r.safe.xx64Long, bytesXxhash64Hex(Buffer.from("The quick brown fox jumps over the lazy dog!"), 0));
  assert.equal(r.safe.xx64LongSeed, bytesXxhash64Hex(Buffer.from("The quick brown fox jumps over the lazy dog!"), 42));
  assert.deepEqual(r.fast, r.safe);
  if (tc.available) assert.deepEqual(r.native, r.safe);
});

test("4. Tier 1 packages/std/data.verin: data.csv & data.ndjson match across Safe WASM, Fast i64 WASM, and LLVM Native", () => {
  const src = `
fn testData(): record {
  csvSrc = " name , role , note \\r\\nalice,admin,\\"hello, \\"\\"world\\"\\"\\"\\r\\nbob,user,ok\\r\\n\\r\\n"
  rows = data.csv(csvSrc)
  ndSrc = "{\\"id\\":1,\\"k\\":\\"a\\"}\\n\\n{\\"id\\":2,\\"k\\":\\"b\\"}\\r\\n"
  items = data.ndjson(ndSrc)
  return {
    csvLen: rows.len,
    r0Name: rows[0].name,
    r0Note: rows[0].note,
    r1Role: rows[1].role,
    ndLen: items.len,
    n0Id: items[0].id,
    n1K: items[1].k
  }
}
state Start { entry { -> Done(testData()) } }
final state Done(res)
`;
  const r = runAllThree(src);
  assert.deepEqual(r.safe, {
    csvLen: 2,
    r0Name: "alice",
    r0Note: 'hello, "world"',
    r1Role: "user",
    ndLen: 2,
    n0Id: 1,
    n1K: "b",
  });
  assert.deepEqual(r.fast, r.safe);
  if (tc.available) assert.deepEqual(r.native, r.safe);
});

test("5. Tier 1 packages/std/str.verin: SIMD lower/upper/isAscii/eqNocase + trim/strip/before/after match across all 3 engines", () => {
  const src = `
fn testStr(): record {
  s = "Hello, Verin SIMD World 2026!"
  return {
    lo: s.lower(),
    up: s.upper(),
    asc1: str.isAscii(s),
    eqNc1: s.eq.nocase("hello, verin simd world 2026!"),
    eqNc0: s.eq.nocase("hello, verin simd world 2025!"),
    blk1: "  \\t\\n\\r ".is.blank(),
    blk0: "  x ".is.blank(),
    int1: "-4209".is.int(),
    int0: "12a3".is.int(),
    tr: "  hi there \\t\\n".trim(),
    ts: "  hi  ".trim.start(),
    te: "  hi  ".trim.end(),
    sp: "prefix:val".strip.prefix("prefix:"),
    ss: "file.verin".strip.suffix(".verin"),
    bf: "key=val=2".before("="),
    af: "key=val=2".after("=")
  }
}
state Start { entry { -> Done(testStr()) } }
final state Done(res)
`;
  const r = runAllThree(src);
  assert.deepEqual(r.safe, {
    lo: "hello, verin simd world 2026!",
    up: "HELLO, VERIN SIMD WORLD 2026!",
    asc1: true,
    eqNc1: true,
    eqNc0: false,
    blk1: true,
    blk0: false,
    int1: true,
    int0: false,
    tr: "hi there",
    ts: "hi  ",
    te: "  hi",
    sp: "val",
    ss: "file",
    bf: "key",
    af: "val=2",
  });
  assert.deepEqual(r.fast, r.safe);
  if (tc.available) assert.deepEqual(r.native, r.safe);
});

test("6. Tier 1 packages/std/str.verin: SIMD 1B->1B & general replace match across all 3 engines", () => {
  const src = `
fn testReplace(): record {
  longStr = "a-b-c-d-e-f-g-h-i-j-k-l-m-n-o-p-q-r-s-t-u-v-w-x-y-z"
  return {
    emptyFrom: "abc".replace("", "X"),
    absent: "hello world".replace("xyz", "123"),
    same1: "hello".replace("l", "l"),
    simd1to1: longStr.replace("-", "_"),
    oneToMany: "a,b,c".replace(",", ", "),
    oneToEmpty: "a-b-c-".replace("-", ""),
    multiToShorter: "foo::bar::baz".replace("::", "/"),
    multiToLonger: "foo/bar/baz".replace("/", "::"),
    nonOverlap: "aaaa".replace("aa", "b"),
    nonOverlapOdd: "aaa".replace("aa", "b"),
    nsCall: str.replace("one-two-three", "-", "."),
    flByteLong: longStr.find.last("-"),
    flByteNone: longStr.find.last("?"),
    flEmpty: "abc".find.last(""),
    flTooLong: "ab".find.last("abc"),
    flMultiLong: "alpha::beta::gamma::delta::epsilon::zeta::eta::theta".find.last("::"),
    flMultiMid: "0123456789abcdef_needle_0123456789abcdef_needle_tail".find.last("needle"),
    flMultiNone: "0123456789abcdef_0123456789abcdef".find.last("xyz"),
    flBytes: bytes("0123456789abcdef!0123456789abcdef!end").find.last(33),
    flBytesNone: bytes("0123456789abcdef0123456789abcdef").find.last(33),
    flNs: str.find.last("a/b/c/d", "/")
  }
}
state Start { entry { -> Done(testReplace()) } }
final state Done(res)
`;
  const r = runAllThree(src);
  assert.deepEqual(r.safe, {
    emptyFrom: "abc",
    absent: "hello world",
    same1: "hello",
    simd1to1: "a_b_c_d_e_f_g_h_i_j_k_l_m_n_o_p_q_r_s_t_u_v_w_x_y_z",
    oneToMany: "a, b, c",
    oneToEmpty: "abc",
    multiToShorter: "foo/bar/baz",
    multiToLonger: "foo::bar::baz",
    nonOverlap: "bb",
    nonOverlapOdd: "ba",
    nsCall: "one.two.three",
    flByteLong: 49,
    flByteNone: -1,
    flEmpty: 3,
    flTooLong: -1,
    flMultiLong: 45,
    flMultiMid: 41,
    flMultiNone: -1,
    flBytes: 33,
    flBytesNone: -1,
    flNs: 5,
  });
  assert.deepEqual(r.fast, r.safe);
  if (tc.available) assert.deepEqual(r.native, r.safe);
});

test("7. Tier 1 packages/std/glob.verin: bit-parallel NFA, pre-compiled charTab, >30-token fallback, & ReDoS immunity match across all 3 engines", () => {
  const src = `
fn testGlob(): record {
  g1 = glob.compile("src/**/test_[0-9]?_*.verin")
  g2 = glob.compile("foo/[!a-z]*/bar")
  gLit = glob.compile("exact/path/file.txt")
  gExt = glob.compile("**/*.verin")
  gPre = glob.compile("packages/std/components/**")
  gFlat = glob.compile("*.verin")
  gSeg = glob.compile("**/node_modules/**")
  gLeaf = glob.compile("**/Makefile")
  gMid = glob.compile("src/*.verin")
  gLong = glob.compile("a*b*c*d*e*f*g*h*i*j*k*l*m*n*o*p*q")
  gRedos = glob.compile("a*a*a*a*a*a*a*a*b")
  return {
    c1Hit: g1.match("src/pkg/sub/test_4x_parser.verin"),
    c1ZeroSeg: g1.match("src/test_0a_x.verin"),
    c1Miss: g1.match("src/pkg/sub/test_ax_parser.verin"),
    c2Hit: g2.match("foo/999/bar"),
    c2Miss: g2.match("foo/abc/bar"),
    litHit: gLit.match("exact/path/file.txt"),
    litMiss: gLit.match("exact/path/other.txt"),
    extHit: gExt.match("a/b/c/very_long_filename_for_32byte_simd_path_check.verin"),
    extMiss: gExt.match("a/b/c/file.ts"),
    preHit: gPre.match("packages/std/components/widgets/very_deep_nested_file.verin"),
    preMiss: gPre.match("packages/std/components"),
    flatHit: gFlat.match("very_long_flat_filename_exceeding_32_bytes_for_simd_hasSlash.verin"),
    flatMiss: gFlat.match("dir/very_long_flat_filename_exceeding_32_bytes_for_simd.verin"),
    segStart: gSeg.match("node_modules/pkg/index.js"),
    segMid: gSeg.match("a/b/node_modules/c/d.js"),
    segNoTrail: gSeg.match("a/b/node_modules"),
    segPart: gSeg.match("a/my_node_modules_dir/index.js"),
    leafRoot: gLeaf.match("Makefile"),
    leafSub: gLeaf.match("a/b/Makefile"),
    leafMiss: gLeaf.match("a/b/MyMakefile"),
    midHit: gMid.match("src/parser_very_long_name_0123456789abcdef.verin"),
    midMiss: gMid.match("src/sub/parser.verin"),
    longHit: gLong.match("a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6q"),
    longMiss: gLong.match("a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6z"),
    redosFalse: gRedos.match("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"),
    oneShot: glob.match("api/*/v[1-3]/**/items/*.json", "api/prod/v2/us/east/items/order.json"),
    oneShotMiss: glob.match("api/*/v[1-3]/**/items/*.json", "api/prod/v4/us/east/items/order.json")
  }
}
state Start { entry { -> Done(testGlob()) } }
final state Done(res)
`;
  const r = runAllThree(src);
  assert.deepEqual(r.safe, {
    c1Hit: true,
    c1ZeroSeg: true,
    c1Miss: false,
    c2Hit: true,
    c2Miss: false,
    litHit: true,
    litMiss: false,
    extHit: true,
    extMiss: false,
    preHit: true,
    preMiss: false,
    flatHit: true,
    flatMiss: false,
    segStart: true,
    segMid: true,
    segNoTrail: false,
    segPart: false,
    leafRoot: true,
    leafSub: true,
    leafMiss: false,
    midHit: true,
    midMiss: false,
    longHit: true,
    longMiss: false,
    redosFalse: false,
    oneShot: true,
    oneShotMiss: false,
  });
  assert.deepEqual(r.fast, r.safe);
  if (tc.available) assert.deepEqual(r.native, r.safe);
});

test("8. Tier 1 packages/std/crypto.verin: 8-way SIMD BLAKE3 official vectors across <=64B, 1KB, 8KB, 16KB+ boundaries match across all 3 engines", () => {
  const src = `
use crypto
fn makePat(n: int): bytes {
  b = u8[n]
  for i in 0..n { b[i] = i % 251 }
  return b
}
fn testBlake3() {
  b8k = makePat(8192)
  raw8k = crypto.blake3.bytes(b8k)
  return {
    b0: crypto.blake3(makePat(0)),
    b64: crypto.blake3(makePat(64)),
    b65: crypto.blake3(makePat(65)),
    b1024: crypto.blake3(makePat(1024)),
    b1025: crypto.blake3(makePat(1025)),
    b8192: crypto.blake3(b8k),
    b9000: crypto.blake3(makePat(9000)),
    b16384: crypto.blake3(makePat(16384)),
    b20000: crypto.blake3(makePat(20000)),
    rawLen: raw8k.len,
    rawB0: raw8k[0],
    rawB31: raw8k[31]
  }
}
state Start { entry { -> Done(testBlake3()) } }
final state Done(res)
`;
  const r = runAllThree(src);
  assert.deepEqual(r.safe, {
    b0: "af1349b9f5f9a1a6a0404dea36dcc9499bcb25c9adc112b7cc9a93cae41f3262",
    b64: "4eed7141ea4a5cd4b788606bd23f46e212af9cacebacdc7d1f4c6dc7f2511b98",
    b65: "de1e5fa0be70df6d2be8fffd0e99ceaa8eb6e8c93a63f2d8d1c30ecb6b263dee",
    b1024: "42214739f095a406f3fc83deb889744ac00df831c10daa55189b5d121c855af7",
    b1025: "d00278ae47eb27b34faecf67b4fe263f82d5412916c1ffd97c8cb7fb814b8444",
    b8192: "aae792484c8efe4f19e2ca7d371d8c467ffb10748d8a5a1ae579948f718a2a63",
    b9000: "e9daa1ff8a19d7618f9721c83a17cffd6976a323aa116d030aac239c98b6a046",
    b16384: "f875d6646de28985646f34ee13be9a576fd515f76b5b0a26bb324735041ddde4",
    b20000: "dc2d2e3d3dc2da545071887b7c8b1208967d6690daef412de911c25b1afc40fd",
    rawLen: 32,
    rawB0: 0xaa,
    rawB31: 0x63,
  });
  assert.deepEqual(r.fast, r.safe);
  if (tc.available) assert.deepEqual(r.native, r.safe);
});

test("9. Tier 1 packages/std/crypto.verin: RFC 8439 ChaCha20-Poly1305 AEAD (4-block u32x8 + 4-way u64x4 Poly1305) matches OpenSSL & rejects tampering across all 3 engines", () => {
  const src = `
use crypto
fn testChacha() {
  // RFC 8439 Section 2.8.2 official test vector
  rfcKey = bytes.hex.decode("808182838485868788898a8b8c8d8e8f909192939495969798999a9b9c9d9e9f")
  rfcNonce = bytes.hex.decode("070000004041424344454647")
  rfcAad = bytes.hex.decode("50515253c0c1c2c3c4c5c6c7")
  rfcPt = bytes("Ladies and Gentlemen of the class of '99: If I could offer you only one tip for the future, sunscreen would be it.")
  rfcSealed = crypto.aead.chacha20.seal(rfcKey, rfcNonce, rfcPt, rfcAad)
  rfcOpened = crypto.aead.chacha20.open(rfcKey, rfcNonce, rfcSealed, rfcAad)

  // Multi-size roundtrip exercising 0B, 10B, 64B, 128B (2-blk), 256B (4-blk), 300B (4-blk + tail)
  key = u8[32]
  for i in 0..32 { key[i] = (i * 7 + 3).and(255) }
  nonce = u8[12]
  for i in 0..12 { nonce[i] = (i * 11 + 5).and(255) }
  aad = bytes("header-v1-auth-data")
  pt300 = u8[300]
  for i in 0..300 { pt300[i] = (i * 13 + 9).and(255) }
  ct300 = crypto.aead.chacha20.seal(key, nonce, pt300, aad)
  op300 = crypto.aead.chacha20.open(key, nonce, ct300, aad)

  // Tampering checks: flip tag byte, flip ciphertext byte, wrong AAD, omitted AAD, bad key/nonce
  badTag = u8[316]
  for i in 0..316 { badTag[i] = ct300[i] }
  badTag[305] = badTag[305].xor(1)
  badCt = u8[316]
  for i in 0..316 { badCt[i] = ct300[i] }
  badCt[100] = badCt[100].xor(1)
  noAadCt = crypto.aead.chacha20.seal(key, nonce, bytes("hello"))
  noAadPt = crypto.aead.chacha20.open(key, nonce, noAadCt)

  return {
    rfcTag: bytes.hex.encode(rfcSealed.slice(rfcPt.len, rfcSealed.len)),
    rfcCtHead: bytes.hex.encode(rfcSealed.slice(0, 16)),
    rfcOk: rfcOpened != null && rfcOpened.eq(rfcPt),
    tag300: bytes.hex.encode(ct300.slice(300, 316)),
    ok300: op300 != null && op300.eq(pt300),
    rejectTag: crypto.aead.chacha20.open(key, nonce, badTag, aad) == null,
    rejectCt: crypto.aead.chacha20.open(key, nonce, badCt, aad) == null,
    rejectAad: crypto.aead.chacha20.open(key, nonce, ct300, bytes("wrong")) == null,
    rejectShort: crypto.aead.chacha20.open(key, nonce, u8[15], aad) == null,
    rejectBadKey: crypto.aead.chacha20.seal(u8[16], nonce, pt300, aad) == null,
    noAadOk: noAadPt != null && noAadPt.str() == "hello"
  }
}
state Start { entry { -> Done(testChacha()) } }
final state Done(res)
`;
  const r = runAllThree(src);
  assert.deepEqual(r.safe, {
    rfcTag: "1ae10b594f09e26a7e902ecbd0600691",
    rfcCtHead: "d31a8d34648e60db7b86afbc53ef7ec2",
    rfcOk: true,
    tag300: "0c0d44b5a863bd78d711706baa9b1b72",
    ok300: true,
    rejectTag: true,
    rejectCt: true,
    rejectAad: true,
    rejectShort: true,
    rejectBadKey: true,
    noAadOk: true,
  });
  assert.deepEqual(r.fast, r.safe);
  if (tc.available) assert.deepEqual(r.native, r.safe);
});

test("10. Tier 1 packages/std/crypto.verin: Curve25519 (X25519 RFC 7748 + Ed25519 RFC 8032) with i32x4->i64x4 SIMD matches across all 3 engines", () => {
  const src = `
use crypto
fn testCurve25519() {
  // RFC 7748 Section 6.1 official X25519 Diffie-Hellman vector
  skA = bytes.hex.decode("77076d0a7318a57d3c16c17251b26645df4c2f87ebc0992ab177fba51db92c2a")
  pkB = bytes.hex.decode("de9edb7d7b7dc1b4d35b61c2ece435373f8343c85b78674dadfc7e146f882b4f")
  sh = crypto.x25519.shared(skA, pkB)

  // Live X25519 keygen DH agreement
  ka = crypto.x25519.keygen()
  kb = crypto.x25519.keygen()
  shAB = crypto.x25519.shared(ka.secretKey, kb.publicKey)
  shBA = crypto.x25519.shared(kb.secretKey, ka.publicKey)

  // RFC 8032 Section 7.1 TEST 1 (empty message) & TEST 2 (1-byte 0x72)
  edSk1 = bytes.hex.decode("9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60")
  edPk1 = bytes.hex.decode("d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a")
  sig1 = crypto.ed25519.sign(edSk1, u8[0])
  edSk2 = bytes.hex.decode("4ccd089b28ff96da9db6c346ec114e0f5b8a319f35aba624da8cf6ed4fb8a6fb")
  edPk2 = bytes.hex.decode("3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c")
  msg2 = bytes.hex.decode("72")
  sig2 = crypto.ed25519.sign(edSk2, msg2)

  // Tampered sig & message rejection + live keygen roundtrip
  badSig = u8[64]
  for i in 0..64 { badSig[i] = sig1[i] }
  badSig[10] = badSig[10].xor(1)
  ek = crypto.ed25519.keygen()
  em = bytes("verin-ed25519-live-msg")
  esig = crypto.ed25519.sign(ek.secretKey, em)

  return {
    x25519Rfc: bytes.hex.encode(sh),
    x25519Agree: shAB != null && shBA != null && shAB.len == 32 && shAB.eq(shBA),
    x25519BadLen: crypto.x25519.shared(u8[16], pkB) == null,
    edSig1: bytes.hex.encode(sig1),
    edVerify1: crypto.ed25519.verify(edPk1, u8[0], sig1),
    edSig2Head: bytes.hex.encode(sig2.slice(0, 16)),
    edVerify2: crypto.ed25519.verify(edPk2, msg2, sig2),
    edRejectBadSig: !crypto.ed25519.verify(edPk1, u8[0], badSig),
    edRejectBadMsg: !crypto.ed25519.verify(edPk1, msg2, sig1),
    edRejectBadLen: !crypto.ed25519.verify(u8[16], u8[0], sig1),
    edLiveOk: crypto.ed25519.verify(ek.publicKey, em, esig)
  }
}
state Start { entry { -> Done(testCurve25519()) } }
final state Done(res)
`;
  const r = runAllThree(src, 200_000_000);
  assert.deepEqual(r.safe, {
    x25519Rfc: "4a5d9d5ba4ce2de1728e3bf480350f25e07e21c947d19e3376f09b3c1e161742",
    x25519Agree: true,
    x25519BadLen: true,
    edSig1: "e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b",
    edVerify1: true,
    edSig2Head: "92a009a9f0d4cab8720e820b5f642540",
    edVerify2: true,
    edRejectBadSig: true,
    edRejectBadMsg: true,
    edRejectBadLen: true,
    edLiveOk: true,
  });
  assert.deepEqual(r.fast, r.safe);
  if (tc.available) assert.deepEqual(r.native, r.safe);
});

test("11. Tier 1 packages/std/crypto.verin: FIPS 180-4 SHA-512 (u64x4/u64x2 SIMD) across 0B, 3B, 111B, 112B (2-blk pad), 128B, 1000B matches across all 3 engines", () => {
  const src = `
use crypto
fn makePat(n: int): bytes {
  b = u8[n]
  for i in 0..n { b[i] = (i * 37 + 11).and(255) }
  return b
}
fn testSha512() {
  rawAbc = crypto.sha512.bytes("abc")
  return {
    empty: crypto.sha512(""),
    abc: crypto.sha512("abc"),
    s111: crypto.sha512(makePat(111)),
    s112: crypto.sha512(makePat(112)),
    s128: crypto.sha512(makePat(128)),
    s1000: crypto.sha512(makePat(1000)),
    rawLen: rawAbc.len,
    raw0: rawAbc[0],
    raw63: rawAbc[63]
  }
}
state Start { entry { -> Done(testSha512()) } }
final state Done(res)
`;
  const r = runAllThree(src, 10_000_000);
  assert.equal(r.safe.empty, "cf83e1357eefb8bdf1542850d66d8007d620e4050b5715dc83f4a921d36ce9ce47d0d13c5d85f2b0ff8318d2877eec2f63b931bd47417a81a538327af927da3e");
  assert.equal(r.safe.abc, "ddaf35a193617abacc417349ae20413112e6fa4e89a97ea20a9eeee64b55d39a2192992a274fc1a836ba3c23a3feebbd454d4423643ce80e2a9ac94fa54ca49f");
  assert.equal(r.safe.rawLen, 64);
  assert.equal(r.safe.raw0, 0xdd);
  assert.equal(r.safe.raw63, 0x9f);
  assert.deepEqual(r.fast, r.safe);
  if (tc.available) assert.deepEqual(r.native, r.safe);
});

test("12. Tier 1 packages/std/crypto.verin: FIPS 180-4 SHA-256 (u32x4 SIMD + u32 rotr) & u8x32 crypto.eq across all boundary sizes match OpenSSL on all 3 engines", () => {
  const src = `
use crypto
fn makePat(n: int): bytes {
  b = u8[n]
  for i in 0..n { b[i] = (i * 37 + 11).and(255) }
  return b
}
fn flipAt(src: bytes, idx: int): bytes {
  b = u8[src.len]
  for i in 0..src.len { b[i] = src[i] }
  b[idx] = b[idx].xor(1)
  return b
}
fn testSha256AndEq() {
  rawAbc = crypto.sha256.bytes("abc")
  p32 = makePat(32)
  p65 = makePat(65)
  p15 = makePat(15)
  eqOk = crypto.eq("", "") &&
    crypto.eq(p15, makePat(15)) && !crypto.eq(p15, flipAt(p15, 0)) && !crypto.eq(p15, flipAt(p15, 14)) &&
    crypto.eq(p32, makePat(32)) && !crypto.eq(p32, flipAt(p32, 0)) && !crypto.eq(p32, flipAt(p32, 31)) &&
    crypto.eq(p65, makePat(65)) && !crypto.eq(p65, flipAt(p65, 64)) && !crypto.eq(p32, p65)
  return {
    empty: crypto.sha256(""),
    abc: crypto.sha256("abc"),
    s55: crypto.sha256(makePat(55)),
    s56: crypto.sha256(makePat(56)),
    s64: crypto.sha256(makePat(64)),
    s1000: crypto.sha256(makePat(1000)),
    rawLen: rawAbc.len,
    raw0: rawAbc[0],
    raw31: rawAbc[31],
    eqOk: eqOk
  }
}
state Start { entry { -> Done(testSha256AndEq()) } }
final state Done(res)
`;
  const r = runAllThree(src, 10_000_000);
  assert.deepEqual(r.safe, {
    empty: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    abc: "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    s55: "2900465fcb533e05a158fd2b3be0e5e3b03740d83060aa3580e0d98a96bf2384",
    s56: "31454ff48ef36af2f08fd511bdc37d9d5855ac23e992e5ff5445cb6b7674a674",
    s64: "94eb5de4943613fd048dc93393ab06877405faa39c11f53e9386083339833e7e",
    s1000: "57799de80e3dd6e2ac4d40c41a150d1662f7f87d0d994776a2fdc37c39b0ea4e",
    rawLen: 32,
    raw0: 0xba,
    raw31: 0xad,
    eqOk: true,
  });
  assert.deepEqual(r.fast, r.safe);
  if (tc.available) assert.deepEqual(r.native, r.safe);
});

test("13. Linked __std_* pure fns are lexically isolated from user durable vars (key/nonce/out/b/n/s) across all 3 engines", () => {
  const src = `
use crypto
var key = u8[32]
var nonce = u8[12]
var out = 999
var b = "untouched"
var n = 777
var s = "KEEP"

state Start {
  entry {
    k = u8[32]; for i in 0..32 { k[i] = i + 1 }
    nc = u8[12]; for i in 0..12 { nc[i] = i + 2 }
    key = k
    nonce = nc
    ct = crypto.aead.chacha20.seal(key, nonce, "secret payload for isolation test", "aad")
    pt = crypto.aead.chacha20.open(key, nonce, ct, "aad")
    lo = s.lower()
    -> Done({ pt: pt.str(), lo: lo, out: out, b: b, n: n, s: s, k0: key[0] })
  }
}
final state Done(res)
`;
  const r = runAllThree(src, 10_000_000);
  assert.deepEqual(r.safe, {
    pt: "secret payload for isolation test",
    lo: "keep",
    out: 999,
    b: "untouched",
    n: 777,
    s: "KEEP",
    k0: 1,
  });
  assert.deepEqual(r.fast, r.safe);
  if (tc.available) assert.deepEqual(r.native, r.safe);
});

test("14. Auto zero-copy `return buf.str()` move preserves immutability, durable promotion, & aliasing safety across all 3 engines", () => {
  const src = `
var saved: str = ""

pure fn movedAscii(): str {
  out = u8[5]
  out[0] = 104; out[1] = 101; out[2] = 108; out[3] = 108; out[4] = 111
  return out.str()
}

pure fn movedUtf8(): str {
  out = u8[2]
  out[0] = 195; out[1] = 169
  return out.str()
}

pure fn movedEmpty(): str {
  out = u8[0]
  return out.str()
}

pure fn mutateAfterStr(): str {
  buf = u8[3]
  buf[0] = 65; buf[1] = 66; buf[2] = 67
  s = buf.str()
  buf[0] = 90
  return s
}

state Start {
  entry {
    saved = movedAscii()
    -> Done({
      saved: saved,
      utf8: movedUtf8(),
      empty: movedEmpty(),
      immut: mutateAfterStr(),
      lower: "Hello_WORLD_123".lower(),
      hex: bytes.hex.encode(bytes("Verin")),
      b64: bytes.base64.encode(bytes("Verin")),
    })
  }
}
final state Done(res)
`;
  const r = runAllThree(src, 10_000_000);
  assert.deepEqual(r.safe, {
    saved: "hello",
    utf8: "\u00e9",
    empty: "",
    immut: "ABC",
    lower: "hello_world_123",
    hex: "566572696e",
    b64: "VmVyaW4=",
  });
  assert.deepEqual(r.fast, r.safe);
  if (tc.available) assert.deepEqual(r.native, r.safe);
});

test("15. Auto zero-copy read-only `bytes(str)` view preserves string immutability on mutation across all 3 engines", () => {
  const src = `
use crypto

pure fn sumReadOnly(s: str): int {
  b = bytes(s)
  tot = 0
  for i in 0..b.len { tot += b[i] }
  return tot
}

pure fn mutateBytesCopy(s: str): str {
  b = bytes(s)
  b[0] = 88
  return b.str()
}

state Start {
  entry {
    orig = "Hello_Verin_ZeroCopy_View_0123456789!"
    roSum = sumReadOnly(orig)
    mutated = mutateBytesCopy(orig)
    -> Done({
      orig: orig,
      mutated: mutated,
      roSum: roSum,
      crc: bytes.crc32(orig),
      utf8: bytes.utf8.valid(orig),
      cnt: bytes.count(orig, 95),
      hex: bytes.hex.encode(orig),
      sha: crypto.sha256(orig),
    })
  }
}
final state Done(res)
`;
  const r = runAllThree(src, 10_000_000);
  assert.equal(r.safe.orig, "Hello_Verin_ZeroCopy_View_0123456789!");
  assert.equal(r.safe.mutated, "Xello_Verin_ZeroCopy_View_0123456789!");
  assert.equal(r.safe.utf8, true);
  assert.equal(r.safe.cnt, 4);
  assert.deepEqual(r.fast, r.safe);
  if (tc.available) assert.deepEqual(r.native, r.safe);
});

test("16. Auto full-overwrite `u8[n]` uninit allocation preserves zero-init on partial/read-before-write buffers across all 3 engines", () => {
  const src = `
pure fn fullWriteSimd(s: str): str {
  n = s.len
  out = u8[n]
  i = 0
  while i + 16 <= n {
    v: u8x16 = u8x16.load(s, i)
    v.xor(u8x16.splat(32)).store(out, i)
    i += 16
  }
  while i < n {
    out[i] = s.byte(i).xor(32)
    i += 1
  }
  return out.str()
}

pure fn partialWrite(n: int): int {
  out = u8[n]
  i = 0
  while i < n {
    out[i] = 77
    i += 2
  }
  sum = 0
  for k in 0..n { sum += out[k] }
  return sum
}

pure fn readBeforeWrite(n: int): int {
  out = u8[n]
  before = out[n - 1]
  for k in 0..n { out[k] = 5 }
  return before * 1000 + out[n - 1]
}

state Start {
  entry {
    dirty = u8[4096]
    for k in 0..4096 { dirty[k] = 171 }
    s = "abcdefghijklmnopqrstuvwxyz_0123456789"
    -> Done({
      dirtyLen: dirty.len,
      full: fullWriteSimd(s),
      partial: partialWrite(32),
      rbw: readBeforeWrite(32),
      lo: "HeLLo_WoRLd_0123456789_ABCDEFGHIJKLMNOP".lower(),
      hi: "HeLLo_WoRLd_0123456789_abcdefghijklmnop".upper(),
      hx: bytes.hex.encode(bytes("Verin_ZeroMemset_Test_0123456789!")),
      rv: "0123456789abcdef0123456789ABCDEF!".reverse(),
    })
  }
}
final state Done(res)
`;
  const compiled = compile(src, { mode: "fast", runtime: "wasm-rt" });
  const ll = emitLlvm(compiled.checked, { mode: "fast" });
  const fullFnIr = ll.match(/define internal (?:fastcc )?i64 @verin_fn_fullWriteSimd[\s\S]*?\n\}/)?.[0] ?? "";
  const partialFnIr = ll.match(/define internal (?:fastcc )?i64 @verin_fn_partialWrite[\s\S]*?\n\}/)?.[0] ?? "";
  const rbwFnIr = ll.match(/define internal (?:fastcc )?i64 @verin_fn_readBeforeWrite[\s\S]*?\n\}/)?.[0] ?? "";
  assert.ok(fullFnIr.length > 0 && partialFnIr.length > 0 && rbwFnIr.length > 0);
  assert.match(fullFnIr, /@verin_tbuf_new_uninit_u8/);
  assert.doesNotMatch(partialFnIr, /@verin_tbuf_new_uninit_u8/);
  assert.doesNotMatch(rbwFnIr, /@verin_tbuf_new_uninit_u8/);

  const r = runAllThree(src, 10_000_000);
  assert.equal(r.safe.partial, 16 * 77);
  assert.equal(r.safe.rbw, 5);
  assert.equal(r.safe.lo, "hello_world_0123456789_abcdefghijklmnop");
  assert.equal(r.safe.hi, "HELLO_WORLD_0123456789_ABCDEFGHIJKLMNOP");
  assert.equal(r.safe.rv, "!FEDCBA9876543210fedcba9876543210");
  assert.deepEqual(r.fast, r.safe);
  if (tc.available) assert.deepEqual(r.native, r.safe);
});

test("17. Pure-Verin AES-256-GCM AEAD (NIST SP 800-38D TC 13-16, 8-way GHASH, tamper rejection, zero-memset, 3-engine + SW fallback)", () => {
  const src = `
use crypto

pure fn makeBuf(n: int, seed: int): bytes {
  b = u8[n]
  for i in 0..n { b[i] = (i * 31 + seed).and(255) }
  return b
}

state Start {
  entry {
    k0 = u8[32]
    n0 = u8[12]
    // NIST SP 800-38D Test Case 13: empty pt, empty aad
    c13 = crypto.aead.aes256gcm.seal(k0, n0, u8[0])
    p13 = crypto.aead.aes256gcm.open(k0, n0, c13)
    // NIST SP 800-38D Test Case 14: 16B zero pt, empty aad
    c14 = crypto.aead.aes256gcm.seal(k0, n0, u8[16])
    p14 = crypto.aead.aes256gcm.open(k0, n0, c14)
    // NIST SP 800-38D Test Case 15: 64B pt, empty aad
    k15 = bytes.hex.decode("feffe9928665731c6d6a8f9467308308feffe9928665731c6d6a8f9467308308")
    n15 = bytes.hex.decode("cafebabefacedbaddecaf888")
    pt15 = bytes.hex.decode("d9313225f88406e5a55909c5aff5269a86a7a9531534f7da2e4c303d8a318a721c3c0c95956809532fcf0e2449a6b525b16aedf5aa0de657ba637b391aafd255")
    c15 = crypto.aead.aes256gcm.seal(k15, n15, pt15)
    p15 = crypto.aead.aes256gcm.open(k15, n15, c15)
    // NIST SP 800-38D Test Case 16: 60B pt + 20B aad
    pt16 = bytes.hex.decode("d9313225f88406e5a55909c5aff5269a86a7a9531534f7da2e4c303d8a318a721c3c0c95956809532fcf0e2449a6b525b16aedf5aa0de657ba637b39")
    aad16 = bytes.hex.decode("feedfacedeadbeeffeedfacedeadbeefabaddad2")
    c16 = crypto.aead.aes256gcm.seal(k15, n15, pt16, aad16)
    p16 = crypto.aead.aes256gcm.open(k15, n15, c16, aad16)

    // Multi-block roundtrip across 8-way/4-way/1-way/partial boundaries
    aadBig = makeBuf(137, 7)
    okSizes = 0
    for sz in [0, 1, 15, 16, 17, 63, 64, 65, 127, 128, 129, 300] {
      pt = makeBuf(sz, sz + 3)
      ct = crypto.aead.aes256gcm.seal(k15, n15, pt, aadBig)
      dec = crypto.aead.aes256gcm.open(k15, n15, ct, aadBig)
      if dec != null && dec.len == sz && crypto.eq(dec, pt) { okSizes += 1 }
    }

    // Tamper & invalid-input rejection
    badCt2 = bytes.hex.decode(bytes.hex.encode(c16))
    badCt2[0] = (badCt2[0] + 1) % 256
    badTag = bytes.hex.decode(bytes.hex.encode(c16))
    badTag[badTag.len - 1] = (badTag[badTag.len - 1] + 1) % 256

    -> Done({
      c13: bytes.hex.encode(c13),
      p13Len: p13.len,
      c14: bytes.hex.encode(c14),
      p14Ok: crypto.eq(p14, u8[16]),
      c15: bytes.hex.encode(c15),
      p15Ok: crypto.eq(p15, pt15),
      c16: bytes.hex.encode(c16),
      p16Ok: crypto.eq(p16, pt16),
      okSizes: okSizes,
      rejCt: crypto.aead.aes256gcm.open(k15, n15, badCt2, aad16) == null,
      rejTag: crypto.aead.aes256gcm.open(k15, n15, badTag, aad16) == null,
      rejAad: crypto.aead.aes256gcm.open(k15, n15, c16, u8[1]) == null,
      rejShort: crypto.aead.aes256gcm.open(k15, n15, u8[15], aad16) == null,
      rejKey: crypto.aead.aes256gcm.seal(u8[16], n15, pt16) == null,
      rejNonce: crypto.aead.aes256gcm.seal(k15, u8[8], pt16) == null,
    })
  }
}
final state Done(res)
`;
  const compiled = compile(src, { mode: "fast", runtime: "wasm-rt" });
  const ll = emitLlvm(compiled.checked, { mode: "fast" });
  const sealIr = ll.match(/define internal (?:fastcc )?i64 @verin_fn___std_crypto__aes256GcmSeal[\s\S]*?\n\}/)?.[0] ?? "";
  const cryptIr = ll.match(/define internal (?:fastcc )?i64 @verin_fn___std_crypto__aes256GcmCryptAlloc[\s\S]*?\n\}/)?.[0] ?? "";
  assert.match(sealIr, /@verin_tbuf_new_uninit_u8/);
  assert.match(cryptIr, /@verin_tbuf_new_uninit_u8/);

  const r = runAllThree(src, 20_000_000);
  // NIST SP 800-38D official vectors
  assert.equal(r.safe.c13, "530f8afbc74536b9a963b4f1c4cb738b");
  assert.equal(r.safe.p13Len, 0);
  assert.equal(r.safe.c14, "cea7403d4d606b6e074ec5d3baf39d18d0d1c8a799996bf0265b98b5d48ab919");
  assert.equal(r.safe.p14Ok, true);
  assert.equal(
    r.safe.c15,
    "522dc1f099567d07f47f37a32a84427d643a8cdcbfe5c0c97598a2bd2555d1aa8cb08e48590dbb3da7b08b1056828838c5f61e6393ba7a0abcc9f662898015adb094dac5d93471bdec1a502270e3cc6c",
  );
  assert.equal(r.safe.p15Ok, true);
  assert.equal(
    r.safe.c16,
    "522dc1f099567d07f47f37a32a84427d643a8cdcbfe5c0c97598a2bd2555d1aa8cb08e48590dbb3da7b08b1056828838c5f61e6393ba7a0abcc9f66276fc6ece0f4e1768cddf8853bb2d551b",
  );
  assert.equal(r.safe.p16Ok, true);
  assert.equal(r.safe.okSizes, 12);
  assert.equal(r.safe.rejCt, true);
  assert.equal(r.safe.rejTag, true);
  assert.equal(r.safe.rejAad, true);
  assert.equal(r.safe.rejShort, true);
  assert.equal(r.safe.rejKey, true);
  assert.equal(r.safe.rejNonce, true);
  assert.deepEqual(r.fast, r.safe);
  if (tc.available) {
    assert.deepEqual(r.native, r.safe);
    // Verify LLVM portable software fallback IR emits @__verin_aes_round_sw and @__verin_clmul64_sw
    const llSw = emitLlvm(compiled.checked, {
      mode: "fast",
      cryptoTarget: { aesni: false, pclmul: false, armCrypto: false },
    });
    assert.match(llSw, /@__verin_aes_round_sw/);
    assert.match(llSw, /@__verin_clmul64_sw/);
  }
});
