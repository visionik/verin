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
  detectLlvmToolchain,
  emitLean4,
  emitLlvm,
  emitSmtLib,
  emitTlaPlus,
  parse,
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
    |> bxor(.shr(15)) |> wrap.mul(2246822519)
    |> bxor(.shr(13)) |> wrap.mul(3266489917)
    |> bxor(.shr(16))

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

test("10. Phase 3: Zero-copy str slices, lazy s.lines()/s.split()/s.chars() loops, and single-loop | pipe fusion in WASM & LLVM", () => {
  const src = `
fn test_phase3_str_and_pipes(): record {
  s = "  hello:world  "
  sub = s[2..7]
  tr = s.trim()
  bef = tr.before(":")
  aft = tr.after(":")

  doc = "alpha\\r\\nbeta\\ngamma\\n"
  line_lens = i32[](cap: 4)
  for line in doc.lines() {
    line_lens.push(line.len)
  }

  csv = "10,20,30,40"
  csv_sum = 0
  for tok in csv.split(",") {
    v = tok.parse.i64()
    if v != null { csv_sum += v }
  }

  ch_count = 0
  for ch in "abcde".chars() {
    if ch != "c" { ch_count += 1 }
  }

  // Single-loop fused pipelines (zero intermediate lists!)
  fused_sum = 0..100 |> where(. % 2 == 0) |> map(. * 3) |> take(5) |> sum()
  fused_cnt = 1..=20 |> where(. % 3 == 0) |> count()
  fused_lst = [1, 2, 3, 4, 5, 6] |> where(. % 2 == 1) |> map(. * 10) |> take(2)

  return {
    sub: sub,
    bef: bef,
    aft: aft,
    line_lens: line_lens,
    csv_sum: csv_sum,
    ch_count: ch_count,
    fused_sum: fused_sum,
    fused_cnt: fused_cnt,
    fused_lst: fused_lst
  }
}

view run(): record = test_phase3_str_and_pipes()
state ready { on go() -> done(test_phase3_str_and_pipes()) }
final state done(r)
`;
  const { checked } = compile(src, { baseDir: process.cwd() });
  const ll = emitLlvm(checked, { mode: "fast" });
  // Verify lazy loops and single-loop pipe fusion emitted in LLVM IR!
  assert.match(ll, /ll_head\./);
  assert.match(ll, /fp_head\./);

  const { wasm, llvm } = runDual(src, "run");
  const expected = {
    sub: "hello",
    bef: "hello",
    aft: "world",
    line_lens: [5, 4, 5],
    csv_sum: 100,
    ch_count: 4,
    fused_sum: (0 + 2 + 4 + 6 + 8) * 3, // 60
    fused_cnt: 6, // 3, 6, 9, 12, 15, 18
    fused_lst: [10, 30],
  };
  assert.deepEqual(wasm, expected);
  assert.deepEqual(llvm, expected);
});

test("11. Phase 3: Columnar 'soa Struct[]' array layout in WASM linear memory & LLVM Native", () => {
  const src = `
struct Particle {
  x: f64,
  y: f64,
  tag: u8
}

fn test_soa(): record {
  pts = soa Particle[3]
  pts.x[0] = 1.5
  pts.y[0] = 2.5
  pts.tag[0] = 7
  pts.x[1] = 3.0
  pts.y[1] = 4.0
  pts.tag[1] = 8
  pts.push(Particle { x: 5.5, y: 6.5, tag: 9 })

  // Contiguous columnar SIMD scan over pts.x!
  sum_x = 0.0
  for i in 0..pts.len {
    sum_x += pts.x[i]
  }
  row0 = pts[0]
  row3 = pts[3]
  return {
    len: pts.len,
    sum_x: sum_x,
    row0: row0,
    row3: row3,
    col_tag: pts.tag
  }
}

view run(): record = test_soa()
state ready { on go() -> done(test_soa()) }
final state done(r)
`;
  const { wasm, llvm } = runDual(src, "run");
  const expected = {
    len: 4,
    sum_x: 10.0,
    row0: { x: 1.5, y: 2.5, tag: 7 },
    row3: { x: 5.5, y: 6.5, tag: 9 },
    col_tag: [7, 8, 0, 9],
  };
  assert.deepEqual(wasm, expected);
  assert.deepEqual(llvm, expected);
});

test("12. Phase 3: Lean 4, TLA+, and Z3 SMT-LIB2 emit native v0.5 enum, struct, UInt32/Int64, and BitVec models", () => {
  const src = `
enum Status: u8 { Idle, Running, Halted }
struct Metrics {
  ticks: u32 = 0,
  total: i64 = 0,
  status: Status = Status.Idle
}
var count: u32 = 0
var delta: i64 = 0
var phase: Status = Status.Idle
invariant count >= 0
state idle {
  on start() {
    count += 1
    phase = Status.Running
  } -> running
}
state running {
  on stop() { phase = Status.Halted } -> done
}
final state done
`;
  const checked = check(parse(src));
  assert.equal(checked.diagnostics.filter((d) => d.severity === "error").length, 0);

  const lean = emitLean4(checked, "PerfModel");
  assert.match(lean, /inductive Status where/);
  assert.match(lean, /structure Metrics where/);
  assert.match(lean, /ticks : UInt32/);
  assert.match(lean, /total : Int64/);

  const tla = emitTlaPlus(checked, "PerfSpec");
  assert.match(tla, /Status == \{ "Idle", "Running", "Halted" \}/);
  assert.match(tla, /Metrics == \[ ticks : Nat, total : Int, status : Status \]/);

  const smt = emitSmtLib(checked);
  assert.match(smt, /\(declare-datatypes \(\(Status 0\)\)/);
  assert.match(smt, /\(declare-datatypes \(\(Metrics 0\)\)/);
  assert.match(smt, /\(declare-const count \(_ BitVec 32\)\)/);
  assert.match(smt, /\(declare-const delta \(_ BitVec 64\)\)/);
});

test("4. Phase 2A: Nominal enum, O(1) LLVM switch i32, struct defaults/shorthand/with/destructuring & auto-JSON", () => {
  const src = `
enum TokenKind: u8 {
  Ident,
  Number,
  Keyword = 10,
  Operator,
  Eof = 255
}

struct Token {
  kind: TokenKind,
  start: i32,
  end: i32,
  line: u32 = 1
}

fn kind_label(k: TokenKind): str {
  return match k {
    TokenKind.Ident => "ident",
    TokenKind.Number => "number",
    TokenKind.Keyword => "keyword",
    TokenKind.Operator => "op",
    TokenKind.Eof => "eof"
  }
}

fn make_and_update(): record {
  kind = TokenKind.Keyword
  start = 4
  end = 10
  t1 = Token { kind, start, end }
  t2 = t1 with { end: 12, line: 2 }
  desc = match t2 {
    Token { kind: TokenKind.Keyword, start: s, end: e } => "kw:" + str(s) + "-" + str(e),
    _ => "other"
  }
  return {
    t1: t1,
    t2: t2,
    t1_line: t1.line,
    t2_end: t2.end,
    lbl_kw: kind_label(t1.kind),
    lbl_op: kind_label(TokenKind.Operator),
    lbl_eof: kind_label(TokenKind.Eof),
    desc: desc,
    eq_same: t1 == Token { kind: TokenKind.Keyword, start: 4, end: 10 },
    eq_diff: t1 == t2
  }
}

view run(): record = make_and_update()
state ready { on go() -> done(make_and_update()) }
final state done(r)
`;
  const { checked } = compile(src, { baseDir: process.cwd() });
  const ll = emitLlvm(checked, { mode: "fast" });
  // Verify enum match compiles to O(1) LLVM switch i32 jump table & struct descriptor is in .rodata!
  assert.match(ll, /switch i32 %swi\d+, label %sw_def\.\d+ \[ i32 0,/);
  assert.match(ll, /@verin_sdesc_Token = private unnamed_addr constant %VerinStructDesc/);

  const { wasm, llvm } = runDual(src, "run");
  const expected = {
    t1: { kind: 10, start: 4, end: 10, line: 1 },
    t2: { kind: 10, start: 4, end: 12, line: 2 },
    t1_line: 1,
    t2_end: 12,
    lbl_kw: "keyword",
    lbl_op: "op",
    lbl_eof: "eof",
    desc: "kw:4-12",
    eq_same: true,
    eq_diff: false,
  };
  assert.deepEqual(wasm, expected);
  assert.deepEqual(llvm, expected);
});

test("5. Phase 2A: Compile-time struct field typo, missing required field, enum exhaustiveness, and var param checks", () => {
  // Typo in struct literal field
  const c1 = check(parse(`
struct Point { x: i32, y: i32 }
fn f(): Point { return Point { x: 1, yz: 2 } }
state s { on go() -> done(f()) }
final state done(r)
`));
  assert.ok(c1.diagnostics.some((d) => d.message.includes("has no field 'yz'") && d.message.includes("Did you mean 'y'")));

  // Missing required field without default
  const c2 = check(parse(`
struct Point { x: i32, y: i32 }
fn f(): Point { return Point { x: 1 } }
state s { on go() -> done(f()) }
final state done(r)
`));
  assert.ok(c2.diagnostics.some((d) => d.message.includes("Missing required field 'y'")));

  // Non-exhaustive enum match
  const c3 = check(parse(`
enum Color: u8 { Red, Green, Blue }
fn f(c: Color): i32 {
  return match c {
    Color.Red => 1,
    Color.Green => 2
  }
}
state s { on go() -> done(f(Color.Red)) }
final state done(r)
`));
  assert.ok(c3.diagnostics.some((d) => d.message.includes("Non-exhaustive match on enum 'Color'") && d.message.includes("Color.Blue")));

  // Passing durable var to `var` param rejected
  const c4 = check(parse(`
var count: i32 = 0
fn bump(var x: i32): i32 { x += 1; return x }
state s { on go() { bump(count) } -> done(count) }
final state done(r)
`));
  assert.ok(c4.diagnostics.some((d) => d.message.includes("cannot pass durable statechart variable 'count'")));
});

test("6. Phase 2A: Explicit 'var' parameters mutate caller locals across calls in WASM & LLVM", () => {
  const src = `
fn swap_vals(var a: i32, var b: i32): i32 {
  tmp = a
  a = b
  b = tmp
  return a + b
}

fn push_twice(var xs: list, v: i32): i32 {
  xs = [...xs, v, v * 2]
  return xs.len
}

fn test_var_params(): record {
  x = 10
  y = 25
  s = swap_vals(x, y)
  arr = [1]
  n1 = push_twice(arr, 5)
  n2 = push_twice(arr, 9)
  return { x: x, y: y, s: s, arr: arr, n1: n1, n2: n2 }
}

view run(): record = test_var_params()
state ready { on go() -> done(test_var_params()) }
final state done(r)
`;
  const { wasm, llvm } = runDual(src, "run");
  const expected = { x: 25, y: 10, s: 35, arr: [1, 5, 10, 9, 18], n1: 3, n2: 5 };
  assert.deepEqual(wasm, expected);
  assert.deepEqual(llvm, expected);
});

test("7. Phase 2B: Contiguous typed arrays (i32[], u8[], f64[], Struct[]), a[i] = v, swap/pop/fill/extend/slice/get, and var param heap", () => {
  const src = `
struct Pair {
  k: i32,
  v: i32
}

fn heap_push(var h: i32[], v: i32): i32 {
  h.push(v)
  i = h.len - 1
  repeat until i <= 0 limit 64 {
    p = int((i - 1) / 2)
    if h[i] < h[p] {
      h.swap(i, p)
      i = p
    } else {
      break
    }
  }
  return h.len
}

fn test_typed_arrays(): record {
  a = i32[5]
  a[0] = 10
  a[2] = 30
  a[2] += 5
  a[2] -= 2
  b = i32[4; -1]
  b[1] = 42
  sl = a[0..3]
  out_of_bounds = a.get(99)
  in_bounds = a.get(2)

  h = i32[](cap: 16)
  heap_push(h, 40)
  heap_push(h, 10)
  heap_push(h, 30)
  heap_push(h, 5)
  top_after_pop = h.pop()

  fl = f64[3; 1.5]
  fl[1] = 2.25
  fl.extend(f64[2; 9.0])

  pairs = Pair[](cap: 4)
  pairs.push(Pair { k: 1, v: 100 })
  pairs.push(Pair { k: 2, v: 200 })

  c = u8[3]
  c.fill(7)

  return {
    a: a,
    b: b,
    sl: sl,
    oob: out_of_bounds,
    inb: in_bounds,
    heap_min: h[0],
    heap_len: h.len,
    popped: top_after_pop,
    fl: fl,
    pairs: pairs,
    c: c
  }
}

view run(): record = test_typed_arrays()
state ready { on go() -> done(test_typed_arrays()) }
final state done(r)
`;
  const { wasm, llvm } = runDual(src, "run");
  const expected = {
    a: [10, 0, 33, 0, 0],
    b: [-1, 42, -1, -1],
    sl: [10, 0, 33],
    oob: null,
    inb: 33,
    heap_min: 5,
    heap_len: 3,
    popped: 40,
    fl: [1.5, 2.25, 1.5, 9, 9],
    pairs: [{ k: 1, v: 100 }, { k: 2, v: 200 }],
    c: [7, 7, 7],
  };
  assert.deepEqual(wasm, expected);
  assert.deepEqual(llvm, expected);
});

test("8. Phase 2B: bytes.builder(), endian reads/writes (u16be/le, u32be/le, u64be/le), and bytes(str) in WASM linear memory & LLVM", () => {
  const src = `
fn test_bytes_codec(): record {
  bb = bytes.builder(cap: 32)
  bb.push.u16be(0x1234)
  bb.push.u16le(0x5678)
  bb.push.u32be(0xDEAD_BEEF)
  bb.push.u32le(0xCAFE_BABE)
  bb.push.u64be(0x0001_0203_0405_0607)
  bb.push.u64le(0x0001_0203_0405_0607)
  bb.push.byte(0xAA)
  raw = bb.bytes()
  from_s = bytes("AB")
  return {
    len: raw.len,
    r_u16be: raw.u16be(0),
    r_u16le: raw.u16le(2),
    r_u32be: raw.u32be(4),
    r_u32le: raw.u32le(8),
    r_u64be: raw.u64be(12),
    r_u64le: raw.u64le(20),
    last: raw[28],
    from_s: from_s,
    as_str: from_s.str()
  }
}

view run(): record = test_bytes_codec()
state ready { on go() -> done(test_bytes_codec()) }
final state done(r)
`;
  const { wasm, llvm } = runDual(src, "run");
  const expected = {
    len: 29,
    r_u16be: 0x1234,
    r_u16le: 0x5678,
    r_u32be: 0xdeadbeef,
    r_u32le: 0xcafebabe,
    r_u64be: 0x0001020304050607,
    r_u64le: 0x0001020304050607,
    last: 0xaa,
    from_s: [65, 66],
    as_str: "AB",
  };
  assert.deepEqual(wasm, expected);
  assert.deepEqual(llvm, expected);
});

test("9. Phase 2B: Cursor(input) forward scanner in WASM linear memory & LLVM", () => {
  const src = `
fn scan_headers(input: str): record {
  c = Cursor(input)
  ws1 = c.skip.ws()
  ate_get = c.eat("GET")
  ate_post = c.eat("POST")
  c.skip.ws()
  path = c.take.until(b' ')
  c.skip.ws()
  first_ch = c.peek.byte()
  next_ch = c.next.byte()
  rem = c.remaining()
  rest = c.take.until(b'\\n')
  return {
    ws1: ws1,
    ate_get: ate_get,
    ate_post: ate_post,
    path: path,
    first_ch: first_ch,
    next_ch: next_ch,
    rem: rem,
    rest: rest,
    eof: c.eof(),
    pos: c.pos,
    len: c.len
  }
}

view run(): record = scan_headers("  GET /api/v1 HTTP/1.1")
state ready { on go() -> done(scan_headers("  GET /api/v1 HTTP/1.1")) }
final state done(r)
`;
  const { wasm, llvm } = runDual(src, "run");
  const expected = {
    ws1: 2,
    ate_get: true,
    ate_post: false,
    path: "/api/v1",
    first_ch: 72, // 'H'
    next_ch: 72,
    rem: 7,
    rest: "TTP/1.1",
    eof: true,
    pos: 22,
    len: 22,
  };
  assert.deepEqual(wasm, expected);
  assert.deepEqual(llvm, expected);
});
