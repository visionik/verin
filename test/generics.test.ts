import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import {
  buildNativeBinary,
  compile,
  createWasmRtMachine,
  detectLlvmToolchain,
  emitLean4,
  emitSmtLib,
  emitTlaPlus,
  generateInterfaceSummary,
  initMachine,
} from "../src/index.ts";

const tc = detectLlvmToolchain();

function assertAllThreeEqual(src: string, expected: unknown, opts: { virtualModules?: Record<string, string> } = {}) {
  const safeRes = compile(src, { mode: "safe", runtime: "legacy", ...opts });
  const safeSnap = initMachine(safeRes.wasm);
  assert.deepEqual(safeSnap.output, expected, "Safe WASM output mismatch");

  const fastRes = compile(src, { mode: "fast", runtime: "wasm-rt", ...opts });
  const fm = createWasmRtMachine(fastRes.wasm, { mode: "fast" });
  try {
    assert.deepEqual(fm.snapshot.output, expected, "Fast wasm-rt output mismatch");
  } finally {
    (fm as any).destroy?.();
  }

  if (tc.available) {
    const dir = mkdtempSync(join(tmpdir(), "verin-gen-"));
    try {
      const exe = join(dir, "gen_bin");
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
      buildNativeBinary(fastRes.checked, { mode: "fast", kind: "exe", outPath: exe, driverCSource: driver });
      const stdout = execFileSync(exe, { encoding: "utf8" });
      assert.deepEqual(JSON.parse(stdout), expected, "LLVM Native output mismatch");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}

function assertCompileFails(src: string, pattern: RegExp) {
  assert.throws(
    () => compile(src),
    (err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      assert.match(msg, pattern);
      return true;
    },
  );
}

test("1. Generic struct RingBuf[T] + TP7 static embedding TimedBuf[T](RingBuf[T]) (3-engine parity)", () => {
  const src = `
object RingBuf[T] {
  data: T[]
  head: int = 0
  count: int = 0

  pure fn new(cap: int): RingBuf[T] {
    return RingBuf[T] { data: T[cap] }
  }

  fn push(var self, item: T) {
    self.data[self.head] = item
    self.head = (self.head + 1) % self.data.len
    if self.count < self.data.len {
      self.count += 1
    }
  }

  pure fn at(self, idx: int): T {
    return self.data[idx]
  }
}

object TimedBuf[T](RingBuf[T]) {
  lastTs: int = 0

  pure fn create(cap: int, ts: int): TimedBuf[T] {
    return TimedBuf[T] { data: T[cap], lastTs: ts }
  }

  fn pushAt(var self, item: T, ts: int) {
    self.push(item)
    self.lastTs = ts
  }
}

rb = RingBuf[int].new(3)
rb.push(10)
rb.push(20)
rb.push(30)
rb.push(40)

tb = TimedBuf[f32].create(2, 100)
tb.pushAt(2.5, 250)
tb.pushAt(7.5, 300)

return {
  r0: rb.at(0),
  r1: rb.at(1),
  rc: rb.count,
  t0: tb.at(0),
  t1: tb.at(1),
  ts: tb.lastTs,
}
`;
  assertAllThreeEqual(src, { r0: 40, r1: 20, rc: 3, t0: 2.5, t1: 7.5, ts: 300 });
});

test("2. Optional const size params: struct Matrix[T, rows: int, cols: int] with T[rows * cols] (3-engine parity)", () => {
  const src = `
object Matrix[T, rows: int, cols: int] {
  cells: T[rows * cols]

  pure fn total(self): int {
    return rows * cols
  }

  fn set(var self, r: int, c: int, v: T) {
    self.cells[r * cols + c] = v
  }

  pure fn get(self, r: int, c: int): T {
    return self.cells[r * cols + c]
  }
}

m = Matrix[int, 2, 3] {}
m.set(0, 1, 11)
m.set(1, 2, 42)
return { total: m.total(), len: m.cells.len, a: m.get(0, 1), b: m.get(1, 2) }
`;
  assertAllThreeEqual(src, { total: 6, len: 6, a: 11, b: 42 });
});

test("3. Generic functions with type inference and explicit [T] type args (3-engine parity)", () => {
  const src = `
pure fn firstOr[T](items: T[], fallback: T): T {
  return items.len > 0 ? items[0] : fallback
}

pure fn pickSecond[A, B](a: A, b: B): B {
  return b
}

xs = i32[3]
xs[0] = 77
a = firstOr([10, 20, 30], 0)
b = firstOr(xs, 9)
c = firstOr[f32](f32[2], 1.5)
d = pickSecond("hello", 99)
e = pickSecond[int, str](1, "ok")
return { a, b, c, d, e }
`;
  assertAllThreeEqual(src, { a: 10, b: 77, c: 0, d: 99, e: "ok" });
});

test("4. Generic payload-bearing enum Option[T] + exhaustive match + Lean 4 / TLA+ / Z3 export (3-engine parity)", () => {
  const src = `
enum Option[T] {
  None
  Some(value: T)
}

pure fn unwrapOr(opt: Option[int], fallback: int): int {
  return match opt {
    .None => fallback
    .Some(v) => v
  }
}

var cur: Option[int] = .Some(42)
state ready {
  entry {
    a = unwrapOr(cur, -1)
    b = unwrapOr(Option[int].None, 99)
    -> done({ a, b })
  }
}
final state done(out)
`;
  assertAllThreeEqual(src, { a: 42, b: 99 });

  const { checked } = compile(src);
  const lean = emitLean4(checked, "OptModel");
  assert.match(lean, /inductive Option__int where[\s\S]*\| None[\s\S]*\| Some \(value : Int\)/);
  const smt = emitSmtLib(checked);
  assert.match(smt, /\(declare-datatypes \(\(Option__int 0\)\) \(\(\(Option__int_None\) \(Option__int_Some \(Option__int_Some_value Int\)\)\)\)\)/);
  const tla = emitTlaPlus(checked, "OptSpec");
  assert.match(tla, /Option__int == \[ tag : \{"None"\} \] \\cup \[ tag : \{"Some"\}, value : Int \]/);
});

test("5. Generic struct exported from TP7 unit + verin doc --interface (3-engine parity)", () => {
  const dsUnit = `
unit ds

interface {
  object Box[T] {
    readonly val: T
    pure fn new(v: T): Box[T]
    pure fn get(self): T
  }
}

impl {
  fn Box.new { return Box[T] { val: v } }
  fn Box.get { return self.val }
}
`;
  const iface = generateInterfaceSummary(dsUnit, "ds.verin");
  assert.ok(iface.includes("object Box[T] {"));
  assert.ok(iface.includes("  pure fn new(v: T): Box[T]"));

  const mainSrc = `
use ./ds
a = ds.Box[int].new(123)
b = ds.Box[str].new("hi")
return { a: a.get(), b: b.get() }
`;
  assertAllThreeEqual(mainSrc, { a: 123, b: "hi" }, { virtualModules: { "./ds": dsUnit } });
});

test("6. Generic compile errors: arity mismatch, non-int const arg, and un-inferrable type param", () => {
  assertCompileFails(
    `struct Pair[A, B] { a: A, b: B }\np = Pair[int] { a: 1, b: 2 }\nreturn p.a`,
    /Generic 'Pair' expects 2 argument\(s\) \[A, B\], got 1/,
  );

  assertCompileFails(
    `object Matrix[T, rows: int, cols: int] { cells: T[rows * cols] }\nm = Matrix[f32, str, 4] {}\nreturn 0`,
    /Const generic parameter 'rows: int' of 'Matrix' requires a compile-time integer/,
  );

  assertCompileFails(
    `pure fn makeEmpty[T](): int { return 0 }\nreturn makeEmpty()`,
    /Cannot infer generic type argument\(s\) \[T\] for 'makeEmpty\(\.\.\.\)'/,
  );
});
