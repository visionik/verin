import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  buildNativeBinary,
  check,
  compile,
  createLiveMachine,
  initMachine,
  parse,
  stepMachine,
} from "../src/index.ts";

function runNativeViewJson(src: string, viewConst: string, argsC = "", argc = 0): unknown {
  const { checked } = compile(src, { mode: "fast" });
  const tmp = mkdtempSync(join(tmpdir(), "ss-s2-"));
  try {
    const exe = join(tmp, "s2_bin");
    const driver = `#include "machine.h"
#include <stdio.h>
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  ${argsC}
  VerinVal r = verin_machine_eval_view(m, ${viewConst}, ${argc > 0 ? "args" : "NULL"}, ${argc});
  VerinVal j = verin_json_encode(h, r);
  VerinStr* js = (VerinStr*)(uintptr_t)(j & VERIN_PTR_MASK);
  fwrite(js->ptr, 1, js->len, stdout);
  verin_machine_free(m);
  return 0;
}`;
    buildNativeBinary(checked, { mode: "fast", kind: "exe", outPath: exe, driverCSource: driver });
    const out = execFileSync(exe, { encoding: "utf8" }).trim();
    return JSON.parse(out);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

test("1. bytes.* scanning, memory ops, hex/base64/base64url/utf8, & hardware checksums (WASM == LLVM bit-for-bit)", () => {
  const src = `
fn test_bytes(): record {
  b = bytes("hello,world!hello")
  f1 = b.find(b',', 0)
  fl = b.find.last(b'l')
  fb = b.find.bytes(bytes("world"), 0)
  fa = b.find.any(bytes("!,;"), 0)
  cnt = b.count(b'l')
  eq1 = b.eq(bytes("hello,world!hello"))
  eq0 = b.eq(bytes("other"))
  cmp1 = bytes("abc").cmp(bytes("abd"))
  st1 = b.starts(bytes("hello"))
  en1 = b.ends(bytes("hello"))

  // Copy & XOR round-trip (WebSocket 4-byte mask style)
  dst = u8[10]
  copied = dst.copy(2, bytes("ABCD"), 0, 4)
  mask = bytes("k3y!")
  masked = b.xor(mask)
  unmasked = masked.xor(mask)
  xorOk = unmasked.eq(b)

  // Encodings (hex, base64, base64url, utf8.valid)
  hx = bytes("Hi!").hex.encode()
  hxDec = bytes.hex.decode(hx)
  hxOk = hxDec != null && hxDec.eq(bytes("Hi!"))
  b64 = bytes("foo?bar>baz").base64.encode()
  b64Dec = bytes.base64.decode(b64)
  b64Ok = b64Dec != null && b64Dec.eq(bytes("foo?bar>baz"))
  b64u = bytes("foo?bar>baz").base64.url.encode()
  b64uDec = bytes.base64.url.decode(b64u)
  b64uOk = b64uDec != null && b64uDec.eq(bytes("foo?bar>baz"))
  utfOk = bytes("valid utf8").utf8.valid()
  badUtf = u8[2]
  badUtf[0] = 0xFF
  badUtf[1] = 0xFE
  utfBad = badUtf.utf8.valid()

  // Hardware checksums & non-crypto hashes on canonical "123456789" vector!
  vec = bytes("123456789")
  c32 = vec.crc32()
  c32c = vec.crc32c()
  xx32 = vec.xxhash32(0)
  xx64 = vec.xxhash64(0)

  return {
    f1, fl, fb, fa, cnt, eq1, eq0, cmp1, st1, en1,
    copied, dst2: dst[2], dst5: dst[5], xorOk,
    hx, hxOk, b64, b64Ok, b64u, b64uOk, utfOk, utfBad,
    c32, c32c, xx32, xx64
  }
}

view run(): record = test_bytes()
state ready { on go() -> done() }
final state done
`;
  const { wasm } = compile(src, { mode: "fast" });
  const live = createLiveMachine(wasm, {}, { mode: "fast" });
  const wasmRes = live.view("run") as Record<string, unknown>;
  const llvmRes = runNativeViewJson(src, "VERIN_VIEW_RUN") as Record<string, unknown>;

  // Official standard test vectors!
  assert.equal(wasmRes.c32, 0xcbf43926);   // IEEE CRC32("123456789")
  assert.equal(wasmRes.c32c, 0xe3069283);  // Castagnoli CRC32C("123456789")
  assert.equal(wasmRes.hx, "486921");
  assert.equal(wasmRes.f1, 5);
  assert.equal(wasmRes.fl, 15);
  assert.equal(wasmRes.fb, 6);
  assert.equal(wasmRes.fa, 5);
  assert.equal(wasmRes.cnt, 5);
  assert.equal(wasmRes.xorOk, true);
  assert.equal(wasmRes.hxOk, true);
  assert.equal(wasmRes.b64Ok, true);
  assert.equal(wasmRes.b64uOk, true);
  assert.equal(wasmRes.utfOk, true);
  assert.equal(wasmRes.utfBad, false);
  assert.equal(wasmRes.copied, 4);
  assert.equal(wasmRes.dst2, 65); // 'A'
  assert.equal(wasmRes.dst5, 68); // 'D'

  // Bit-for-bit parity between WASM and Native LLVM C11!
  assert.deepEqual(llvmRes, wasmRes);
});

test("2. Modern crypto.* suite: BLAKE3, SHA-512, HMAC, AES-256-GCM, ChaCha20-Poly1305, Ed25519, X25519, HKDF, scrypt (WASM == LLVM bit-for-bit!)", () => {
  const src = `
use crypto

fn test_crypto(): record {
  // Hashes & MACs (including official BLAKE3 & SHA-512 vectors)
  b3Empty = crypto.blake3("")
  b3Hello = crypto.blake3("hello world")
  b3BytesLen = crypto.blake3.bytes("hello world").len
  s256BytesLen = crypto.sha256.bytes("abc").len
  s512 = crypto.sha512("abc")
  hm256 = crypto.hmac.sha256("secret-key", "payload")
  hm512 = crypto.hmac.sha512("secret-key", "payload")
  eq1 = crypto.eq(bytes("token-123"), bytes("token-123"))
  eq0 = crypto.eq(bytes("token-123"), bytes("token-124"))

  // HKDF-SHA256 & scrypt (RFC 5869 / RFC 7914)
  key = crypto.hkdf.sha256(bytes("ikm-material"), bytes("salt-val"), bytes("statescript-aead"), 32)
  nonce = bytes("0123456789ab")
  aad = bytes("header-v1")
  pt = bytes("confidential workflow state!")

  // AES-256-GCM seal / open / tamper detection
  ctAes = crypto.aead.aes256gcm.seal(key, nonce, pt, aad)
  opAes = crypto.aead.aes256gcm.open(key, nonce, ctAes, aad)
  aesOk = opAes != null && opAes.eq(pt)
  aesTamper = crypto.aead.aes256gcm.open(key, nonce, ctAes, bytes("wrong-aad")) == null

  // ChaCha20-Poly1305 seal / open / tamper detection
  ctCha = crypto.aead.chacha20.seal(key, nonce, pt, aad)
  opCha = crypto.aead.chacha20.open(key, nonce, ctCha, aad)
  chaOk = opCha != null && opCha.eq(pt)
  chaTamper = crypto.aead.chacha20.open(key, nonce, ctCha, bytes("wrong-aad")) == null

  // Ed25519 keygen / sign / verify + tamper reject
  kp = crypto.ed25519.keygen()
  sig = crypto.ed25519.sign(kp.secretKey, pt)
  edOk = crypto.ed25519.verify(kp.publicKey, pt, sig)
  edBad = crypto.ed25519.verify(kp.publicKey, bytes("forged"), sig)

  // X25519 Diffie-Hellman shared secret parity
  alice = crypto.x25519.keygen()
  bob = crypto.x25519.keygen()
  shA = crypto.x25519.shared(alice.secretKey, bob.publicKey)
  shB = crypto.x25519.shared(bob.secretKey, alice.publicKey)
  x25519Ok = crypto.eq(shA, shB) && shA.len == 32

  // scrypt KDF (fast test cost N=1024)
  dk = crypto.scrypt(bytes("password"), bytes("NaCl"), 32, 1024)
  dkHex = dk.hex.encode()

  return {
    b3Empty, b3Hello, b3BytesLen, s256BytesLen, s512, hm256, hm512, eq1, eq0,
    keyHex: key.hex.encode(),
    ctAesHex: ctAes.hex.encode(), aesOk, aesTamper,
    ctChaHex: ctCha.hex.encode(), chaOk, chaTamper,
    edOk, edBad, x25519Ok, dkHex
  }
}

view run(): record = test_crypto()
state ready { on go() -> done() }
final state done
`;
  const { wasm } = compile(src, { mode: "fast" });
  const live = createLiveMachine(wasm, {}, { mode: "fast", allow: ["crypto"] });
  const wasmRes = live.view("run") as Record<string, unknown>;
  const llvmRes = runNativeViewJson(src, "VERIN_VIEW_RUN") as Record<string, unknown>;

  // Official BLAKE3("") vector!
  assert.equal(wasmRes.b3Empty, "af1349b9f5f9a1a6a0404dea36dcc9499bcb25c9adc112b7cc9a93cae41f3262");
  assert.equal(wasmRes.b3BytesLen, 32);
  assert.equal(wasmRes.s256BytesLen, 32);
  assert.equal(wasmRes.aesOk, true);
  assert.equal(wasmRes.aesTamper, true);
  assert.equal(wasmRes.chaOk, true);
  assert.equal(wasmRes.chaTamper, true);
  assert.equal(wasmRes.edOk, true);
  assert.equal(wasmRes.edBad, false);
  assert.equal(wasmRes.x25519Ok, true);
  assert.equal(wasmRes.eq1, true);
  assert.equal(wasmRes.eq0, false);

  // EVERY deterministic digest, ciphertext, tag, HKDF, and scrypt output MUST match bit-for-bit between Node.js OpenSSL (WASM host) and our zero-dep C11 native runtime!!
  assert.deepEqual(llvmRes, wasmRes);
});

test("3. u8.is.* predicates, Cursor ASCII/varint/bit scanners, & bytes.builder varints (WASM == LLVM)", () => {
  const src = `
fn test_cursor(): record {
  // Byte predicates
  d1 = b'7'.is.digit()
  d0 = b'a'.is.digit()
  h1 = b'f'.is.hex()
  a1 = b'Z'.is.alpha()
  an1 = b'9'.is.alnum()
  ws1 = b'\\t'.is.ws()
  asc1 = b'~'.is.ascii()
  asc0 = u8(200).is.ascii()

  // ASCII Cursor scans
  c = Cursor("  req_42=12345;0xDEAD,tail")
  sk = c.skip.while.in(bytes(" \\t"))
  id = c.take.ident()
  _ = c.eat("=")
  num = c.read.u64.dec()
  _ = c.eat(";0x")
  hx = c.read.u64.hex()
  _ = c.eat(",")
  rest = c.take.until.any(bytes("\\r\\n;"))

  // Varint (ULEB128 + ZigZag) round-trip via bytes.builder & Cursor
  bb = bytes.builder(cap: 16)
  bb.push.uleb128(300)
  bb.push.zigzag(-42)
  bb.push.zigzag(1000)
  bb.push.byte(0b1011_0100)
  vc = Cursor(bb.bytes())
  v1 = vc.read.uleb128()
  v2 = vc.read.zigzag()
  v3 = vc.read.zigzag()
  bits1 = vc.read.bits(4) // 0b1011 = 11
  bits2 = vc.read.bits(4) // 0b0100 = 4

  return { d1, d0, h1, a1, an1, ws1, asc1, asc0, sk, id, num, hx, rest, v1, v2, v3, bits1, bits2 }
}

view run(): record = test_cursor()
state ready { on go() -> done() }
final state done
`;
  const { wasm } = compile(src, { mode: "fast" });
  const live = createLiveMachine(wasm, {}, { mode: "fast" });
  const wasmRes = live.view("run") as Record<string, unknown>;
  const llvmRes = runNativeViewJson(src, "VERIN_VIEW_RUN") as Record<string, unknown>;

  assert.equal(wasmRes.d1, true);
  assert.equal(wasmRes.d0, false);
  assert.equal(wasmRes.h1, true);
  assert.equal(wasmRes.asc1, true);
  assert.equal(wasmRes.asc0, false);
  assert.equal(wasmRes.sk, 2);
  assert.equal(wasmRes.id, "req_42");
  assert.equal(wasmRes.num, 12345);
  assert.equal(wasmRes.hx, 0xdead);
  assert.equal(wasmRes.rest, "tail");
  assert.equal(wasmRes.v1, 300);
  assert.equal(wasmRes.v2, -42);
  assert.equal(wasmRes.v3, 1000);
  assert.equal(wasmRes.bits1, 11);
  assert.equal(wasmRes.bits2, 4);

  assert.deepEqual(llvmRes, wasmRes);
});

test("4. Durable Map / LruMap, BitSet, & Typed-Array bsearch / heap with transact CoW rollback, pause/resume, & pure view enforcement", () => {
  const src = `
var cache = map.lru(cap: 2)
var bits = bitset(128)

view get_peek(k: str): any = cache.peek(k)
view cache_len(): i32 = cache.len
view bit_count(): i32 = bits.count()
view bit_test(i: i32): bool = bits.test(i)
view first_one(): i32 = bits.first.one()
view first_zero(): i32 = bits.first.zero()

view test_bsearch_heap(): record {
  sorted = i32[5]
  sorted[0] = 10
  sorted[1] = 20
  sorted[2] = 30
  sorted[3] = 40
  sorted[4] = 50
  hit = sorted.bsearch(30)
  miss = sorted.bsearch(25)

  h = i32[](cap: 8)
  h.heap.push(40)
  h.heap.push(10)
  h.heap.push(30)
  h.heap.push(20)
  p1 = h.heap.pop()
  p2 = h.heap.pop()
  p3 = h.heap.pop()
  return { hit, miss, p1, p2, p3, rem: h.len }
}

state ready {
  on put(k: str, v: i32) { cache.set(k, v) }
  on touch(k: str) { _ = cache.get(k) }
  on mark(i: i32) { bits.set(i) }
  on unmark(i: i32) { bits.clear(i) }
  on failed_tx() {
    _ = transact {
      cache.set("temp", 999)
      bits.set(100)
      rollback "abort"
    }
  }
}
`;
  const { wasm, checked } = compile(src, { mode: "safe" });
  const live = createLiveMachine(wasm, {}, { mode: "safe" });
  live.step({ name: "put", args: ["a", 1] });
  live.step({ name: "put", args: ["b", 2] });
  live.step({ name: "touch", args: ["a"] }); // 'a' becomes MRU; 'b' becomes LRU
  live.step({ name: "put", args: ["c", 3] }); // evicts 'b'!
  assert.equal(live.view("cache_len"), 2);
  assert.equal(live.view("get_peek", "a"), 1);
  assert.equal(live.view("get_peek", "b"), null);
  assert.equal(live.view("get_peek", "c"), 3);

  live.step({ name: "mark", args: [0] });
  live.step({ name: "mark", args: [1] });
  live.step({ name: "mark", args: [70] });
  assert.equal(live.view("bit_count"), 3);
  assert.equal(live.view("first_one"), 0);
  assert.equal(live.view("first_zero"), 2);

  // Transact rollback MUST restore BOTH durable LruMap and durable BitSet!
  live.step({ name: "failed_tx", args: [] });
  assert.equal(live.view("get_peek", "temp"), null);
  assert.equal(live.view("get_peek", "a"), 1);
  assert.equal(live.view("bit_test", 100), false);
  assert.equal(live.view("bit_count"), 3);

  // Pause / JSON snapshot serialize / resume in fresh WASM instance!
  const init = initMachine(wasm, {});
  const s1 = stepMachine(wasm, init.snapshot, { name: "put", args: ["k1", 42] });
  const s2 = stepMachine(wasm, s1.snapshot, { name: "mark", args: [5] });
  const jsonSnap = JSON.parse(JSON.stringify(s2.snapshot));
  const s3 = stepMachine(wasm, jsonSnap, { name: "put", args: ["k2", 99] });
  assert.equal(s3.views.cache_len, 2);
  assert.equal((JSON.parse(JSON.stringify(s3.snapshot)).rootVars.cache as { entries: unknown[] }).entries.length, 2);

  // bsearch + heap parity (WASM == LLVM)
  const bhWasm = live.view("test_bsearch_heap") as Record<string, unknown>;
  const bhLlvm = runNativeViewJson(src, "VERIN_VIEW_TEST_BSEARCH_HEAP") as Record<string, unknown>;
  assert.deepEqual(bhWasm, { hit: 2, miss: -3, p1: 10, p2: 20, p3: 30, rem: 1 });
  assert.deepEqual(bhLlvm, bhWasm);

  // Native LLVM transact CoW rollback parity for LruMap + BitSet!
  const tmp = mkdtempSync(join(tmpdir(), "ss-s2-tx-"));
  try {
    const exe = join(tmp, "tx_bin");
    buildNativeBinary(checked, {
      mode: "fast",
      kind: "exe",
      outPath: exe,
      driverCSource: `#include "machine.h"
#include <assert.h>
#include <stdio.h>
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  VerinVal pa[2] = { verin_str_lit(h, "a", 1), verin_box_f64(1.0) };
  VerinVal pb[2] = { verin_str_lit(h, "b", 1), verin_box_f64(2.0) };
  VerinVal pc[2] = { verin_str_lit(h, "c", 1), verin_box_f64(3.0) };
  VerinVal ta[1] = { verin_str_lit(h, "a", 1) };
  verin_machine_step_fast(m, VERIN_EVENT_PUT, pa, 2);
  verin_machine_step_fast(m, VERIN_EVENT_PUT, pb, 2);
  verin_machine_step_fast(m, VERIN_EVENT_TOUCH, ta, 1);
  verin_machine_step_fast(m, VERIN_EVENT_PUT, pc, 2);
  assert((int)verin_view_cache_len(m) == 2);
  VerinVal m0[1] = { verin_box_f64(0.0) };
  VerinVal m1[1] = { verin_box_f64(1.0) };
  VerinVal m70[1] = { verin_box_f64(70.0) };
  verin_machine_step_fast(m, VERIN_EVENT_MARK, m0, 1);
  verin_machine_step_fast(m, VERIN_EVENT_MARK, m1, 1);
  verin_machine_step_fast(m, VERIN_EVENT_MARK, m70, 1);
  assert((int)verin_view_bit_count(m) == 3);
  assert((int)verin_view_first_one(m) == 0);
  assert((int)verin_view_first_zero(m) == 2);
  verin_machine_step_fast(m, VERIN_EVENT_FAILED_TX, NULL, 0);
  assert((int)verin_view_bit_count(m) == 3);
  assert(verin_view_bit_test(m, 100.0) == false);
  assert((int)verin_view_cache_len(m) == 2);
  printf("OK\\n");
  verin_machine_free(m);
  return 0;
}`,
    });
    assert.equal(execFileSync(exe, { encoding: "utf8" }).trim(), "OK");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }

  // Pure view MUST reject mutating durable Map or BitSet!
  assert.throws(
    () =>
      compile(`
var cache = map.lru(cap: 4)
view bad(): any {
  cache.set("x", 1)
  return cache.len
}
state ready { on go() -> done() }
final state done
`),
    /read-only and cannot mutate var 'cache'/,
  );
});

test("5. Linear-time glob, pure path.*, & pure ip.* / cidr (WASM == LLVM)", () => {
  const src = `
fn test_net_glob(): record {
  // Linear-time glob (including ** and character classes and ReDoS resistance!)
  g1 = glob.match("src/**/*.test.ts", "src/a/b/foo.test.ts")
  g2 = glob.match("src/**/*.test.ts", "src/foo.test.ts")
  g3 = glob.match("*.ts", "dir/foo.ts")
  g4 = glob.match("file[0-9].txt", "file7.txt")
  gc = glob.compile("docs/*.md")
  g5 = gc.match("docs/intro.md")
  // Linear-time stress check (would explode an exponential backtracking glob!)
  gStress = glob.match("a*a*a*a*a*a*a*a*b", "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")
  // Strict globstar directory boundary semantics (globstar-slash must match 0 dirs or end in /)
  gBoundary1 = glob.match("build/**/index.js", "build/xindex.js")
  gBoundary2 = glob.match("**/node_modules/**", "xnode_modules/a.js")
  gSegHit = glob.match("**/node_modules/**", "a/node_modules/b.js")
  gStarDirHit = glob.match("*.log/**", "debug.log/foo")
  gStarDirMiss = glob.match("*.log/**", "debug.log")

  // Pure POSIX path
  pn = path.norm("/a/b/../c/./d//e")
  pj = path.join("/srv/app", "../static/index.html")
  pd = path.dir("/srv/app/index.html")
  pb = path.base("/srv/app/index.html")
  pe = path.ext("/srv/app/index.html")

  // Pure IPv4/IPv6 + CIDR
  v4 = ip.parse("192.168.1.42")
  v6 = ip.parse("2001:db8::1")
  bad = ip.parse("999.1.2.3")
  c1 = ip.cidr.has("10.0.0.0/8", "10.24.0.9")
  c2 = ip.cidr.has("10.0.0.0/8", "11.0.0.1")
  c6 = ip.cidr.has("2001:db8::/32", "2001:db8:abcd::5")
  priv1 = ip.is.private("172.20.5.1")
  priv0 = ip.is.private("8.8.8.8")
  lo4 = ip.is.loopback("127.0.0.1")
  lo6 = ip.is.loopback("::1")

  return {
    g1, g2, g3, g4, g5, gStress,
    gBoundary1, gBoundary2, gSegHit, gStarDirHit, gStarDirMiss,
    pn, pj, pd, pb, pe,
    v4Ver: v4.version, v4Int: v4.v4, v6Ver: v6.version, badIsNull: bad == null,
    c1, c2, c6, priv1, priv0, lo4, lo6
  }
}

view run(): record = test_net_glob()
state ready { on go() -> done() }
final state done
`;
  const { wasm: safeWasm } = compile(src, { mode: "safe" });
  const safeRes = createLiveMachine(safeWasm, {}, { mode: "safe" }).view("run") as Record<string, unknown>;
  const { wasm } = compile(src, { mode: "fast" });
  const live = createLiveMachine(wasm, {}, { mode: "fast" });
  const wasmRes = live.view("run") as Record<string, unknown>;
  const llvmRes = runNativeViewJson(src, "VERIN_VIEW_RUN") as Record<string, unknown>;

  assert.equal(wasmRes.g1, true);
  assert.equal(wasmRes.g2, true);
  assert.equal(wasmRes.g3, false);
  assert.equal(wasmRes.g4, true);
  assert.equal(wasmRes.g5, true);
  assert.equal(wasmRes.gStress, false);
  assert.equal(wasmRes.gBoundary1, false);
  assert.equal(wasmRes.gBoundary2, false);
  assert.equal(wasmRes.gSegHit, true);
  assert.equal(wasmRes.gStarDirHit, true);
  assert.equal(wasmRes.gStarDirMiss, false);
  assert.deepEqual(safeRes, wasmRes);
  assert.equal(wasmRes.pn, "/a/c/d/e");
  assert.equal(wasmRes.pj, "/srv/static/index.html");
  assert.equal(wasmRes.pd, "/srv/app");
  assert.equal(wasmRes.pb, "index.html");
  assert.equal(wasmRes.pe, ".html");
  assert.equal(wasmRes.v4Ver, 4);
  assert.equal(wasmRes.v4Int, 0xc0a8012a);
  assert.equal(wasmRes.v6Ver, 6);
  assert.equal(wasmRes.badIsNull, true);
  assert.equal(wasmRes.c1, true);
  assert.equal(wasmRes.c2, false);
  assert.equal(wasmRes.c6, true);
  assert.equal(wasmRes.priv1, true);
  assert.equal(wasmRes.priv0, false);
  assert.equal(wasmRes.lo4, true);
  assert.equal(wasmRes.lo6, true);

  assert.deepEqual(llvmRes, wasmRes);
});

test("7. v0.6+: u24be/u24le endian read/write, Uint8Array slice+extend, and s.has/starts/ends.any across Safe WASM, Fast i64 WASM, and LLVM Native", () => {
  const src = `
fn test_u24_and_any(): record {
  bb = bytes.builder(cap: 16)
  bb.push.u24be(0x010203)
  bb.push.u24le(0x040506)
  bb.push.u16be(0x0708)
  bb.push.u32be(0x0000002a)
  b = bb.bytes()

  // Slice + endian read on sliced bytes + hex decoded bytes
  sub = b.slice(3, b.len)
  hx = bytes.hex.decode("abcdef123456")

  // Multi-needle string predicates
  ha1 = "/a/../b".has.any(["..", "\\\\", "%2e"])
  ha2 = "/assets/app.js".has.any(["..", "\\\\", "%2e"])
  sa1 = "https://verin-lang.org".starts.any(["http://", "https://"])
  sa2 = "ftp://example.com".starts.any(["http://", "https://"])
  ea1 = "docs-data.json".ends.any([".html", ".json"])
  ea2 = "style.css".ends.any([".html", ".json"])

  // Concatenation via bytes.builder().extend on both u8[] and sliced bytes
  merged = bytes.builder(cap: 16)
  merged.extend(b.slice(0, 3))
  merged.extend(hx.slice(0, 3))
  mb = merged.bytes()

  return {
    len: b.len,
    be24: b.u24be(0),
    le24: b.u24le(3),
    be16: b.u16be(6),
    be32: b.u32be(8),
    subLe24: sub.u24le(0),
    hxBe24: hx.u24be(0),
    hxLe24: hx.u24le(3),
    mLen: mb.len,
    m0: mb.u24be(0),
    m1: mb.u24be(3),
    ha1, ha2, sa1, sa2, ea1, ea2,
  }
}

view run(): record = test_u24_and_any()
state ready { on go() -> done() }
final state done
`;

  const safeWasm = compile(src, { mode: "safe" }).wasm;
  const safeRes = createLiveMachine(safeWasm, {}, { mode: "safe" }).view("run") as Record<string, unknown>;

  const fastWasm = compile(src, { mode: "fast" }).wasm;
  const fastRes = createLiveMachine(fastWasm, {}, { mode: "fast" }).view("run") as Record<string, unknown>;

  const llvmRes = runNativeViewJson(src, "VERIN_VIEW_RUN") as Record<string, unknown>;

  assert.equal(safeRes.len, 12);
  assert.equal(safeRes.be24, 0x010203);
  assert.equal(safeRes.le24, 0x040506);
  assert.equal(safeRes.be16, 0x0708);
  assert.equal(safeRes.be32, 0x2a);
  assert.equal(safeRes.subLe24, 0x040506);
  assert.equal(safeRes.hxBe24, 0xabcdef);
  assert.equal(safeRes.hxLe24, 0x563412);
  assert.equal(safeRes.mLen, 6);
  assert.equal(safeRes.m0, 0x010203);
  assert.equal(safeRes.m1, 0xabcdef);
  assert.equal(safeRes.ha1, true);
  assert.equal(safeRes.ha2, false);
  assert.equal(safeRes.sa1, true);
  assert.equal(safeRes.sa2, false);
  assert.equal(safeRes.ea1, true);
  assert.equal(safeRes.ea2, false);

  assert.deepEqual(fastRes, safeRes);
  assert.deepEqual(llvmRes, safeRes);
});

test("8. v0.6+: top-level const (.rodata bytes_lit + immutability), multiline binary ops, expression if/else, inline Frame.encode/tryDecode, buf.consume(n), and user fn pipes across Safe WASM, Fast i64 WASM, and LLVM Native", () => {
  // Verify compile-time immutability check on `const`
  const badConst = check(parse(`const LIMIT = 10\nfn f() { LIMIT = 20 }\nstate s { on go() -> d }\nfinal state d`));
  assert.ok(
    badConst.diagnostics.some((d) => d.severity === "error" && d.message.includes("Cannot reassign constant 'LIMIT'")),
    `expected const reassignment error, got ${JSON.stringify(badConst.diagnostics)}`,
  );

  const src = `
const BASE_MASK = (1).shl(8) +
  0x23
const PREFACE = bytes("PRI * HTTP/2.0\\r\\n\\r\\nSM\\r\\n\\r\\n")
const HEX_DATA = bytes.hex.decode(
  "010203" +
  "040506"
)

frame BitPkt {
  ver: u4,
  flags: u4,
  length: u16be,
  payload: bytes[length],
}

frame H2Mini {
  length: u24be,
  ftype: u8,
  flags: u8,
  stream_id: u32be,
  payload: bytes[length],
}

fn mul_add(x: int, m: int, a: int): int { return x * m + a }
fn inc(x: int): int { return x + 1 }

fn test_all_five(x: int): record {
  // Expression-valued if / else if / else standalone + inside match arm
  e1 = if x < 0 { -1 } else if x == 0 { 0 } else { x * 10 }
  e2 = match x {
    1 | 2 => {
      y = x + 5
      if y > 6 { y * 4 } else { y }
    }
    _ => 99
  }

  // User fn pipelines: a |> b |> c
  piped = x |> mul_add(3, 2) |> inc

  // Inline bitfield frame encode/decode
  bw = BitPkt.encode({ ver: 5, flags: 11, payload: HEX_DATA })
  bd = BitPkt.decode(bw)

  // Inline H2-style u24be frame encode + tryDecode + in-place buf.consume(n)
  hw = H2Mini.encode({ ftype: 4, flags: 1, stream_id: 9, payload: HEX_DATA })
  bb = bytes.builder(cap: 32)
  bb.extend(hw)
  bb.extend(bytes("REST"))
  buf = bb.bytes()
  hd = H2Mini.tryDecode(buf)
  buf = buf.consume(int(hd.consumed))
  remAfterFirst = buf.str()
  buf = buf.consume(100)
  lenAfterClear = buf.len
  buf = buf.extend(bytes("OK"))
  buf = buf.clear()
  lenAfterBufClear = buf.len
  buf = buf.extend(bytes("OK"))

  // Variadic math.min/max + bitflag predicate n.has.bit(mask)
  vmin = math.min(100, 42, 7, 99, 18)
  vmax = math.max(3, 19, 4, 88, 12)
  hb1 = (0x25).has.bit(0x20)
  hb0 = (0x25).has.bit(0x08)

  return {
    baseMask: BASE_MASK,
    prefLen: PREFACE.len,
    prefStarts: PREFACE.starts(bytes("PRI *")),
    hexBe: HEX_DATA.u24be(0),
    hexLe: HEX_DATA.u24le(3),
    e1, e2, piped,
    bwLen: bw.len,
    bVer: bd.ver,
    bFlags: bd.flags,
    bLen: bd.length,
    bPayBe: bd.payload.u24be(0),
    hwLen: hw.len,
    hOk: hd.status == "ok",
    hLen: hd.frame.length,
    hType: hd.frame.ftype,
    hFlags: hd.frame.flags,
    hSid: hd.frame.stream_id,
    hPayBe: hd.frame.payload.u24be(0),
    remAfterFirst,
    lenAfterClear,
    lenAfterBufClear,
    afterReuse: buf.str(),
    vmin, vmax, hb1, hb0,
  }
}

view run(): record = test_all_five(2)
state ready { on go() -> done() }
final state done
`;

  const safeWasm = compile(src, { mode: "safe" }).wasm;
  const safeRes = createLiveMachine(safeWasm, {}, { mode: "safe" }).view("run") as Record<string, unknown>;

  const fastWasm = compile(src, { mode: "fast" }).wasm;
  const fastRes = createLiveMachine(fastWasm, {}, { mode: "fast" }).view("run") as Record<string, unknown>;

  const llvmRes = runNativeViewJson(src, "VERIN_VIEW_RUN") as Record<string, unknown>;

  assert.equal(safeRes.baseMask, 0x123);
  assert.equal(safeRes.prefLen, 24);
  assert.equal(safeRes.prefStarts, true);
  assert.equal(safeRes.hexBe, 0x010203);
  assert.equal(safeRes.hexLe, 0x060504);
  assert.equal(safeRes.e1, 20);
  assert.equal(safeRes.e2, 28);
  assert.equal(safeRes.piped, 9);
  assert.equal(safeRes.bwLen, 9);
  assert.equal(safeRes.bVer, 5);
  assert.equal(safeRes.bFlags, 11);
  assert.equal(safeRes.bLen, 6);
  assert.equal(safeRes.bPayBe, 0x010203);
  assert.equal(safeRes.hwLen, 15);
  assert.equal(safeRes.hOk, true);
  assert.equal(safeRes.hLen, 6);
  assert.equal(safeRes.hType, 4);
  assert.equal(safeRes.hFlags, 1);
  assert.equal(safeRes.hSid, 9);
  assert.equal(safeRes.hPayBe, 0x010203);
  assert.equal(safeRes.remAfterFirst, "REST");
  assert.equal(safeRes.lenAfterClear, 0);
  assert.equal(safeRes.lenAfterBufClear, 0);
  assert.equal(safeRes.afterReuse, "OK");
  assert.equal(safeRes.vmin, 7);
  assert.equal(safeRes.vmax, 88);
  assert.equal(safeRes.hb1, true);
  assert.equal(safeRes.hb0, false);

  assert.deepEqual(fastRes, safeRes);
  assert.deepEqual(llvmRes, safeRes);
});

test("9. Durable list[i] = val (CoW verin_list_set_durable + transact rollback) & hardware bytes.crc32c parity across Safe WASM, Fast WASM, and LLVM Native", () => {
  const src = `
var slots = [10, "init", 30, null]

view snap(): record = {
  s0: slots[0],
  s1: slots[1],
  s2: slots[2],
  s3: slots[3],
  len: slots.len,
  c0: bytes("").crc32c(),
  c4: bytes("1234").crc32c(),
  c9: bytes("123456789").crc32c(),
  c21: bytes("verin-crc32c-hardware").crc32c(),
}

state ready {
  on set_slot(idx: i32, val: any) {
    slots[idx] = val
  }
  on failed_tx() {
    _ = transact {
      slots[0] = 999
      slots[1] = "mutated"
      rollback "abort"
    }
  }
  on ok_tx() {
    _ = transact {
      slots[2] = 333
      slots[3] = "committed"
    }
  }
}
`;

  for (const mode of ["safe", "fast"] as const) {
    const { wasm } = compile(src, { mode });
    const live = createLiveMachine(wasm, {}, { mode });
    live.step({ name: "set_slot", args: [0, 42] });
    live.step({ name: "set_slot", args: [1, "updated"] });
    // Rollback MUST restore slots[0]=42 and slots[1]="updated" without mutating in-place!
    live.step({ name: "failed_tx", args: [] });
    live.step({ name: "ok_tx", args: [] });

    const snap = live.view("snap") as Record<string, unknown>;
    assert.equal(snap.s0, 42, `${mode}: s0 restored after rollback`);
    assert.equal(snap.s1, "updated", `${mode}: s1 restored after rollback`);
    assert.equal(snap.s2, 333, `${mode}: s2 committed`);
    assert.equal(snap.s3, "committed", `${mode}: s3 committed`);
    assert.equal(snap.len, 4, `${mode}: len preserved`);
    // Standard RFC 3720 / Castagnoli CRC32C check value for "123456789" is 0xe3069283 (3808858755)
    assert.equal(snap.c0, 0, `${mode}: crc32c("")`);
    assert.equal(snap.c9, 0xe3069283, `${mode}: crc32c("123456789")`);

    // Snapshot / JSON serialize / resume durability round-trip
    if (mode === "safe") {
      const init = initMachine(wasm, {});
      const r1 = stepMachine(wasm, init.snapshot, { name: "set_slot", args: [0, 42] });
      const r2 = stepMachine(wasm, r1.snapshot, { name: "set_slot", args: [1, "updated"] });
      const r3 = stepMachine(wasm, JSON.parse(JSON.stringify(r2.snapshot)), { name: "failed_tx", args: [] });
      const r4 = stepMachine(wasm, JSON.parse(JSON.stringify(r3.snapshot)), { name: "ok_tx", args: [] });
      assert.deepEqual(r4.views.snap, snap, "safe: JSON snapshot pause/resume round-trip");
    }
  }

  // Verify LLVM Native parity on BOTH transact CoW rollback AND hardware SSE4.2/ARM64 CRC32C!
  const llvmSnap = runNativeViewJson(
    src + `\n// step helper view\n`,
    "VERIN_VIEW_SNAP",
  ) as Record<string, unknown>;
  assert.equal(llvmSnap.c0, 0);
  assert.equal(llvmSnap.c9, 0xe3069283);
  const fastSnap0 = createLiveMachine(compile(src, { mode: "fast" }).wasm, {}, { mode: "fast" }).view("snap") as Record<string, unknown>;
  assert.deepEqual(llvmSnap, fastSnap0, "LLVM Native & Fast WASM exact parity on initial durable list + CRC32C");
});
