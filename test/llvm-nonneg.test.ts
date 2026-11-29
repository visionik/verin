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

  // Cycle 38: non-negative math.floor(len / K) lowers to lshr / udiv
  const utfSrc = readFileSync("corpus/ports/c-utf8-dfa.verin", "utf8");
  const utfIr = emitLlvm(check(parse(utfSrc)), { mode: "fast" });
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

test("inline_const_str_cmp_1char and static ASCII single-char cache maintain 100% 3-engine parity across empty, 1-char, and multi-char strings", () => {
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
    lo: s.slice(0, 1).lower(),
    hi: s.slice(0, 1).upper()
  }
}

view run_all(): list {
  return ["", "a", "b", "c", "ab", "ba", "bb", "B", "Z"] | map(cmp_one(.))
}
final state ready {}
`;
  const ir = emitLlvm(check(parse(src)), { mode: "fast" });
  assert.match(ir, /icsc_b8/);

  const rep = benchmarkVerin(src, { view: "run_all", args: [], iters: 5, warmup: 1 });
  assert.equal(rep.allParityOk, true);
  assert.equal((rep.expectedResult as unknown[]).length, 9);
});
