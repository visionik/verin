import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { benchmarkVerin, check, parse } from "../src/index.ts";
import { emitLlvm } from "../src/llvm-emit.ts";

test("nonneg_i64_unsigned_cmp emits unsigned compares for provably non-negative scanners while keeping signed compares for negative-capable ints", () => {
  const ahoSrc = readFileSync("corpus/ports/rs-aho-find.verin", "utf8");
  const ahoIr = emitLlvm(check(parse(ahoSrc)), { mode: "fast" });
  // Interprocedural non-neg proof turns `i + pat.len > s.len` in match_at into unsigned `icmp ugt i64`
  assert.match(ahoIr, /icmp ugt i64/);
  assert.match(ahoIr, /add nuw nsw i64/);
  // Cycle 38: !range !0 metadata on VerinStr.len loads
  assert.match(ahoIr, /!range !0/);
  assert.match(ahoIr, /!0 = !\{i32 0, i32 2147483647\}/);

  // Cycle 38: non-negative math.floor(len / K) lowers to lshr i64 / udiv
  const floorDivSrc = `
fn half_len(s: str): int {
  return math.floor(s.len / 2)
}
view run(s: str): int = half_len(s)
final state ready {}
`;
  const utfIr = emitLlvm(check(parse(floorDivSrc)), { mode: "fast" });
  assert.match(utfIr, /lshr i64/);

  // Soundness check: negative-capable values (`-=`, negative literals, signed params, charCode -1) MUST stay signed!
  const edgeSrc = `
fn sub_and_check(x: int): int {
  depth = 0
  depth += 1
  depth -= 2
  neg_lit = -5
  a = depth < 0 ? 1 : 0
  b = neg_lit < 0 ? 10 : 0
  c = x < 0 ? 100 : 0
  oob = "hi".charCode(99) < 0 ? 1000 : 0
  return a + b + c + oob
}

view check_edges(x: int): int = sub_and_check(x)

final state ready {}
`;
  const edgeIr = emitLlvm(check(parse(edgeSrc)), { mode: "fast" });
  // Every `< 0` check on depth, neg_lit, signed param x, and charCode MUST remain `icmp slt i64`
  assert.equal((edgeIr.match(/icmp slt i64/g) ?? []).length >= 3, true);

  const rNeg = benchmarkVerin(edgeSrc, { view: "check_edges", args: [-7], iters: 5, warmup: 1 });
  assert.equal(rNeg.allParityOk, true);
  assert.equal(rNeg.expectedResult, 1111);

  const rPos = benchmarkVerin(edgeSrc, { view: "check_edges", args: [7], iters: 5, warmup: 1 });
  assert.equal(rPos.allParityOk, true);
  assert.equal(rPos.expectedResult, 1011);
});

test("inline_const_str_cmp_1char, inline_single_byte_slice, and compile-time RO ASCII table maintain 100% 3-engine parity across ASCII, UTF-8, OOB, negative, and list slices", () => {
  const src = `
fn cmp_one(s: str): record {
  return {
    lt: s < "b",
    le: s <= "b",
    gt: s > "b",
    ge: s >= "b",
    flt: "b" < s,
    fle: "b" <= s,
    fgt: "b" > s,
    fge: "b" >= s,
    ch0: s.slice(0, 1),
    ch1: s.slice(1, 2),
    oob: s.slice(9, 10),
    neg: s.slice(-1, 0),
    lo: s.slice(0, 1).lower(),
    hi: s.slice(0, 1).upper()
  }
}

fn slice_loop(s: str): list {
  out = []
  for i in 0..s.len {
    out = [...out, s.slice(i, i + 1)]
  }
  return out
}

fn chars_loop(s: str): list {
  out = []
  for ch in s.chars() {
    out = [...out, ch.upper()]
  }
  return out
}

fn list_slice(xs: list): list {
  return xs.slice(0, 1)
}

view run_all(): record {
  return {
    cmps: ["", "a", "b", "c", "ab", "ba", "bb", "B", "Z"] |> map(cmp_one(.)),
    utf8_gt: "é" > "b",
    utf8_lt: "é" < "b",
    utf8_ch0: "aéb".slice(0, 1),
    loop_ascii: slice_loop("aZ0!"),
    chars_up: chars_loop("aZ0!"),
    idx0: "hello"[0],
    idx_neg: "hello"[-1],
    split0: "abc".split(""),
    chars_arr: "xyz".chars(),
    first_s: "hello" |> first,
    last_s: "hello" |> last,
    lslice: list_slice([10, 20, 30])
  }
}
final state ready {}
`;
  const ir = emitLlvm(check(parse(src)), { mode: "fast" });
  assert.match(ir, /icsc_b8/);
  assert.match(ir, /@VERIN_ASCII_CHARS_RO/);
  assert.match(ir, /isbs_cp/);
  assert.match(ir, /cl_cp/);

  const rep = benchmarkVerin(src, { view: "run_all", args: [], iters: 5, warmup: 1 });
  assert.equal(rep.allParityOk, true);
  const res = rep.expectedResult as {
    cmps: unknown[];
    utf8_gt: boolean;
    utf8_lt: boolean;
    utf8_ch0: string;
    loop_ascii: string[];
    chars_up: string[];
    idx0: string;
    idx_neg: string;
    split0: string[];
    chars_arr: string[];
    first_s: string;
    last_s: string;
    lslice: number[];
  };
  assert.equal(res.cmps.length, 9);
  assert.equal(res.utf8_gt, true);
  assert.equal(res.utf8_lt, false);
  assert.equal(res.utf8_ch0, "a");
  assert.deepEqual(res.loop_ascii, ["a", "Z", "0", "!"]);
  assert.deepEqual(res.chars_up, ["A", "Z", "0", "!"]);
  assert.equal(res.idx0, "h");
  assert.equal(res.idx_neg, "o");
  assert.deepEqual(res.split0, ["a", "b", "c"]);
  assert.deepEqual(res.chars_arr, ["x", "y", "z"]);
  assert.equal(res.first_s, "h");
  assert.equal(res.last_s, "o");
  assert.deepEqual(res.lslice, [10]);
});
