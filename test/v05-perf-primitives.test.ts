import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  buildNativeBinary,
  compile,
  createLiveMachine,
  detectLlvmToolchain,
} from "../src/index.ts";

function runDual(src: string, viewName: string, args: unknown[] = []): { wasm: any; llvm: any } {
  const { wasm, checked } = compile(src, { baseDir: process.cwd() });
  const live = createLiveMachine(wasm, {}, { fuelLimit: 5_000_000 });
  const wasmOut = live.view(viewName, ...args);
  if (!detectLlvmToolchain().available) {
    return { wasm: wasmOut, llvm: wasmOut };
  }
  const dir = mkdtempSync(join(tmpdir(), "ss-v05-"));
  try {
    const exe = join(dir, "test_bin");
    buildNativeBinary(checked, { mode: "fast", kind: "exe", outPath: exe });
    const cliArgs = ["--view", args.length ? `${viewName}:${args.map((a) => String(a)).join(",")}` : viewName];
    const out = execFileSync(exe, cliArgs, { encoding: "utf8" }).trim();
    return { wasm: wasmOut, llvm: JSON.parse(out) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("1. Hex/binary/underscore literals, ASCII byte literals b'a', scalar types, and casts work in WASM & LLVM", () => {
  const src = `
fn check_literals(x: u32, y: i16, ok: bool, f: f32): record {
  hex_v: u32 = 0x9E37_79B1
  bin_v: u8 = 0b1100_0011
  dec_v: i64 = 1_000_000
  ch_a: u8 = b'A'
  ch_nl: u8 = b'\\n'
  ch_sq: u8 = b'\\''
  ch_x: u8 = b'\\x7f'
  return {
    hex: hex_v,
    bin: bin_v,
    dec: dec_v,
    a: ch_a,
    nl: ch_nl,
    sq: ch_sq,
    hx: ch_x,
    u8_mask: u8(300),
    i8_sign: i8(255),
    u16_mask: u16(70000),
    ok: ok,
    sum: x + y + int(f)
  }
}
view run(): record = check_literals(10, -3, true, 2.5)
state ready { on go() -> done(check_literals(10, -3, true, 2.5)) }
final state done(r)
`;
  const { wasm, llvm } = runDual(src, "run");
  const expected = {
    hex: 0x9e3779b1,
    bin: 0xc3,
    dec: 1000000,
    a: 65,
    nl: 10,
    sq: 39,
    hx: 127,
    u8_mask: 44,
    i8_sign: -1,
    u16_mask: 4464,
    ok: true,
    sum: 9,
  };
  assert.deepEqual(wasm, expected);
  assert.deepEqual(llvm, expected);
});

test("2. Uniform method & piped bitwise, wrapping, clamping, and bit-query ops match bit-for-bit in WASM & LLVM", () => {
  const src = `
fn test_ops(): record {
  a: u32 = 0x8000_0001
  flags: u8 = 0b1100_0101
  // Method form
  m_and = flags.band(0xC0)
  m_or  = flags.bor(0x0A)
  m_xor = flags.bxor(0xFF)
  m_not = u32(0xFFFF_FF00).bnot()
  m_shl = u32(1).shl(8)
  m_shr = u32(0xF000).shr(12)
  m_rl  = a.rotl(1)
  m_rr  = a.rotr(1)
  m_wa  = u32(0xFFFF_FFFF).wrap.add(5)
  m_ws  = u32(2).wrap.sub(5)
  m_wm  = u32(2654435761).wrap.mul(2246822519)
  m_ca  = u32(0xFFFF_FFFE).clamp.add(10)
  m_cs  = u32(10).clamp.sub(50)
  m_pop = u32(0b1011_0101).popcnt()
  m_clz = u32(0x0001_0000).clz()
  m_ctz = u32(0x0001_0000).ctz()
  m_bsw = u32(0x1234_5678).bswap()

  // Piped xxHash32 avalanche with '.' subject!
  h0: u32 = 0x1234_5678
  h_piped = h0
    | bxor(.shr(15)) | wrap.mul(2246822519)
    | bxor(.shr(13)) | wrap.mul(3266489917)
    | bxor(.shr(16))

  return {
    m_and: m_and, m_or: m_or, m_xor: m_xor, m_not: m_not,
    m_shl: m_shl, m_shr: m_shr, m_rl: m_rl, m_rr: m_rr,
    m_wa: m_wa, m_ws: m_ws, m_wm: m_wm, m_ca: m_ca, m_cs: m_cs,
    m_pop: m_pop, m_clz: m_clz, m_ctz: m_ctz, m_bsw: m_bsw,
    h_piped: h_piped
  }
}
view run(): record = test_ops()
state ready { on go() -> done(test_ops()) }
final state done(r)
`;
  let h = 0x12345678 >>> 0;
  h = Math.imul(h ^ (h >>> 15), 2246822519) >>> 0;
  h = Math.imul(h ^ (h >>> 13), 3266489917) >>> 0;
  h = (h ^ (h >>> 16)) >>> 0;

  const expected = {
    m_and: 0xc0,
    m_or: 0xcf,
    m_xor: 0x3a,
    m_not: 0xff,
    m_shl: 256,
    m_shr: 15,
    m_rl: 3,
    m_rr: 0xc0000000,
    m_wa: 4,
    m_ws: 0xfffffffd,
    m_wm: Math.imul(2654435761 | 0, 2246822519 | 0) >>> 0,
    m_ca: 0xffffffff,
    m_cs: 0,
    m_pop: 5,
    m_clz: 15,
    m_ctz: 16,
    m_bsw: 0x78563412,
    h_piped: h,
  };
  const { wasm, llvm } = runDual(src, "run");
  assert.deepEqual(wasm, expected);
  assert.deepEqual(llvm, expected);
});

test("3. Zero-underscore str dot-namespaces, str.builder(), v.type(), and repeat until limit work in WASM & LLVM", () => {
  const src = `
fn test_strings_and_loop(): record {
  s = "  Content-Type: text/html; charset=utf-8  "
  b = str.builder(cap: 64)
  i = 0
  raw = "a<b&c>10"
  repeat until i >= raw.len limit 100 {
    ch = raw.byte(i)
    if ch == b'<' {
      b.push("&lt;")
    } else if ch == b'>' {
      b.push("&gt;")
    } else if ch == b'&' {
      b.push("&amp;")
    } else {
      b.push.byte(ch)
    }
    i += 1
  }
  b.push("#")
  b.push.int(42)
  b.push(":0x")
  b.push.hex(255)

  return {
    built: b.str(),
    trim_s: s.trim.start(),
    trim_e: s.trim.end(),
    pre_ok: "https://ex.com".strip.prefix("https://"),
    pre_no: "http://ex.com".strip.prefix("https://"),
    suf_ok: "file.tar.gz".strip.suffix(".gz"),
    eq_nc: "Content-Type".eq.nocase("content-type"),
    find_1: "a/b/c".find("/"),
    find_l: "a/b/c".find.last("/"),
    uri_e: "a b".uri.encode(),
    uri_d: "a%20b".uri.decode(),
    is_e: "".is.empty(),
    is_b: " \t\n".is.blank(),
    is_i: "-42".is.int(),
    is_a: "hello!".is.ascii(),
    p_i64: "-12345".parse.i64(),
    p_bad: "10abc".parse.i64(),
    p_u64: "9876".parse.u64(),
    p_neg_u: "-1".parse.u64(),
    p_f64: "3.25".parse.f64(),
    p_hex: "0xdead".parse.hex(),
    ty: [42.type(), "hi".type(), [1].type(), { a: 1 }.type()]
  }
}
view run(): record = test_strings_and_loop()
state ready { on go() -> done(test_strings_and_loop()) }
final state done(r)
`;
  const expected = {
    built: "a&lt;b&amp;c&gt;10#42:0xff",
    trim_s: "Content-Type: text/html; charset=utf-8  ",
    trim_e: "  Content-Type: text/html; charset=utf-8",
    pre_ok: "ex.com",
    pre_no: null,
    suf_ok: "file.tar",
    eq_nc: true,
    find_1: 1,
    find_l: 3,
    uri_e: "a%20b",
    uri_d: "a b",
    is_e: true,
    is_b: true,
    is_i: true,
    is_a: true,
    p_i64: -12345,
    p_bad: null,
    p_u64: 9876,
    p_neg_u: null,
    p_f64: 3.25,
    p_hex: 0xdead,
    ty: ["number", "string", "list", "record"],
  };
  const { wasm, llvm } = runDual(src, "run");
  assert.deepEqual(wasm, expected);
  assert.deepEqual(llvm, expected);
});
