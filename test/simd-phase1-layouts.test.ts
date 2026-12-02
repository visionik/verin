import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import {
  compile,
  initMachine,
  parse,
  check,
  buildNativeBinary,
  detectLlvmToolchain,
} from "../src/index.ts";

const tc = detectLlvmToolchain();

function runAllThree(src: string): { safe: any; fast: any; native?: any } {
  const { wasm: wSafe } = compile(src, { mode: "wasm_safe" });
  const safe = initMachine(wSafe, {}).output;

  const { wasm: wFast, checked } = compile(src, { mode: "wasm_fast" });
  const fast = initMachine(wFast, {}).output;

  let native: any = undefined;
  if (tc.available) {
    const dir = mkdtempSync(join(tmpdir(), "verin-p1-lay-"));
    try {
      const exe = join(dir, "p1_bin");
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

test("1. #20 Phase 1: 64B-aligned VerinTypedBuf + 64B zeroed tail slack + arena slab guard zone verified under ASAN + UBSAN + LSan", { skip: !tc.available }, () => {
  const dir = mkdtempSync(join(tmpdir(), "verin-p1-asan-"));
  try {
    const src = `
var durableBytes: u8[] = u8[5]
state idle {
  on init() -> done(durableBytes.len)
}
final state done(n)
`;
    const { checked } = compile(src, { mode: "fast" });
    const exe = join(dir, "p1_asan");
    const driver = `#include "machine.h"
#include <stdio.h>
#include <stdlib.h>
#include <stdint.h>
#include <assert.h>

static void check_tbuf(VerinVal tv, const char* label) {
  assert(verin_is_tbuf_v(tv));
  VerinTypedBuf* tb = verin_as_tbuf(tv);
  if (((uintptr_t)tb->data & 63u) != 0) {
    fprintf(stderr, "FAIL %s: data ptr %p not 64B aligned\\n", label, (void*)tb->data);
    abort();
  }
  size_t used = (size_t)tb->len * (size_t)tb->elem_size;
  for (size_t k = 0; k < 64u; k++) {
    if (tb->data[used + k] != 0) {
      fprintf(stderr, "FAIL %s: tail byte +%zu = %u (expected 0)\\n", label, k, (unsigned)tb->data[used + k]);
      abort();
    }
  }
}

int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;

  /* 1. Arena TypedBuf: small u8, f32, i32, bool buffers */
  VerinVal b1 = verin_tbuf_new(h, VERIN_ELEM_U8, 3, 3, 1, verin_box_f64(0xAB));
  check_tbuf(b1, "arena u8[3] filled");

  VerinVal f1 = verin_tbuf_new(h, VERIN_ELEM_F32, 5, 5, 1, verin_box_f64(3.5));
  check_tbuf(f1, "arena f32[5] filled");

  VerinVal bo = verin_tbuf_new(h, VERIN_ELEM_BOOL, 7, 7, 1, VERIN_TRUE);
  check_tbuf(bo, "arena bool[7] filled");

  /* 2. Growth preserves 64B alignment & 64B zeroed tail slack */
  for (int i = 0; i < 40; i++) {
    verin_tbuf_push(h, b1, verin_box_f64((double)(i + 1)));
  }
  check_tbuf(b1, "arena u8 grown to 43");

  /* 3. Pop re-zeros vacated tail; consume preserves zero-copy slices & 64B cap guard */
  verin_tbuf_pop(h, b1);
  check_tbuf(b1, "arena u8 after pop");
  verin_tbuf_consume(h, b1, 10);
  {
    VerinTypedBuf* tb = verin_as_tbuf(b1);
    assert(((uintptr_t)tb->data & 63u) == 0);
    size_t capBytes = (size_t)tb->cap * (size_t)tb->elem_size;
    for (size_t k = 0; k < 64u; k++) assert(tb->data[capBytes + k] == 0);
  }

  /* 4. Durable heap promotion, clone, & shared freeze preserve 64B alignment & 64B zeroed tail */
  VerinVal dur = verin_promote(h, b1);
  check_tbuf(dur, "durable promoted u8");
  VerinVal cln = verin_clone_durable(h, dur);
  check_tbuf(cln, "cloned durable u8");
  VerinVal shr = verin_freeze_shared(h, dur);
  check_tbuf(shr, "frozen shared u8");

  /* 5. Verify arena slab 64B zeroed guard zone past s->cap */
  VerinArenaSlab* s = h->arena.head;
  assert(s != NULL && s->cap > 0);
  for (size_t k = 0; k < 64u; k++) {
    if (s->data[s->cap + k] != 0) {
      fprintf(stderr, "FAIL slab guard +%zu = %u\\n", k, (unsigned)s->data[s->cap + k]);
      abort();
    }
  }

  /* Release heap-promoted values so LSan verifies 0 leaks */
  verin_store_durable(h, &dur, VERIN_NULL);
  verin_store_durable(h, &cln, VERIN_NULL);
  verin_store_durable(h, &shr, VERIN_NULL);
  verin_machine_free(m);
  printf("ASAN_PHASE1_OK\\n");
  return 0;
}`;
    buildNativeBinary(checked, {
      mode: "fast",
      kind: "exe",
      outPath: exe,
      driverCSource: driver,
      extraCFlags: ["-fsanitize=address,undefined", "-fno-omit-frame-pointer"],
    });
    const out = execFileSync(exe, { encoding: "utf8" }).trim();
    assert.equal(out, "ASAN_PHASE1_OK");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("2. #20 Phase 1: Auto-SoA promotes non-escaping primitive Struct[] while aos Struct[] and escaping Struct[] stay AoS across all 3 engines", () => {
  const src = `
struct Vec2 {
  x: f64
  y: f64
}

pure fn sumAutoSoa(n: int): float {
  pts = Vec2[n]
  for i in 0..n {
    pts[i].x = float(i)
    pts[i].y = float(i) * 2.0
  }
  acc = 0.0
  for i in 0..n {
    acc += pts[i].x + pts[i].y
  }
  return acc
}

pure fn sumAosOptOut(): float {
  pts = aos Vec2[]
  pts.push(Vec2 { x: 1.5, y: 2.5 })
  pts.push(Vec2 { x: 3.0, y: 4.0 })
  p0 = pts[0]
  p1 = pts[1]
  return p0.x + p0.y + p1.x + p1.y
}

pure fn makeEscaping(): list {
  pts = Vec2[]
  pts.push(Vec2 { x: 10.0, y: 20.0 })
  return pts
}

return {
  autoSoa: sumAutoSoa(64),
  aosOptOut: sumAosOptOut(),
  escapedLen: makeEscaping().len,
}
`;
  // Verify AST layout promotion vs opt-out
  const checked = check(parse(src));
  const fnAuto = checked.program.fns.find((f) => f.name === "sumAutoSoa")!;
  const autoInit = fnAuto.body[0]!;
  assert.equal(autoInit.kind, "assign");
  assert.equal(autoInit.value.kind, "typed_array");
  assert.equal(autoInit.value.soa, true, "non-escaping primitive Struct[] must auto-promote to SoA");

  const fnAos = checked.program.fns.find((f) => f.name === "sumAosOptOut")!;
  const aosInit = fnAos.body[0]!;
  assert.equal(aosInit.kind, "assign");
  assert.equal(aosInit.value.kind, "typed_array");
  assert.ok(!aosInit.value.soa, "aos Struct[] opt-out must NOT promote to SoA");

  const fnEsc = checked.program.fns.find((f) => f.name === "makeEscaping")!;
  const escInit = fnEsc.body[0]!;
  assert.equal(escInit.kind, "assign");
  assert.equal(escInit.value.kind, "typed_array");
  assert.ok(!escInit.value.soa, "escaping Struct[] must NOT promote to SoA");

  // Verify 3-engine bit-exact runtime parity!
  const r = runAllThree(src);
  const expected = {
    autoSoa: 3 * (63 * 64) / 2,
    aosOptOut: 11,
    escapedLen: 1,
  };
  assert.deepEqual(r.safe, expected);
  assert.deepEqual(r.fast, expected);
  if (tc.available) {
    assert.deepEqual(r.native, expected);
  }
});

test("3. #20 Phase 1: Static unboxed homogeneous typed lists & packed bool[] match across Safe WASM, Fast WASM, and LLVM Native", () => {
  const src = `
pure fn runTypedLists(): rec {
  fs: f32[] = [1.5, 2.5, 3.5, 4.5]
  ns: i32[] = [10, 20, 30, 40]
  bs: bool[] = [true, false, true, true]
  flags = bool[4]
  flags[0] = true
  flags[2] = true
  fsum = 0.0
  for i in 0..fs.len { fsum += fs[i] }
  nsum = 0
  for i in 0..ns.len { nsum += ns[i] }
  tcnt = 0
  for i in 0..bs.len { if bs[i] { tcnt += 1 } }
  fcnt = 0
  for i in 0..flags.len { if flags[i] { fcnt += 1 } }
  return {
    fsum: fsum,
    nsum: nsum,
    tcnt: tcnt,
    fcnt: fcnt,
    bs: bs,
  }
}

return runTypedLists()
`;
  // Verify AST lowered `fs: f32[] = [...]` and `bs: bool[] = [...]` to unboxed typed_array
  const checked = check(parse(src));
  const fn = checked.program.fns.find((f) => f.name === "runTypedLists")!;
  const fsDecl = fn.body[0]!;
  assert.equal(fsDecl.kind, "assign");
  assert.equal(fsDecl.value.kind, "typed_array");
  assert.equal(fsDecl.value.elemType, "f32");

  const r = runAllThree(src);
  const expected = {
    fsum: 12,
    nsum: 100,
    tcnt: 3,
    fcnt: 2,
    bs: [true, false, true, true],
  };
  assert.deepEqual(r.safe, expected);
  assert.deepEqual(r.fast, expected);
  if (tc.available) {
    assert.deepEqual(r.native, expected);
  }
});
