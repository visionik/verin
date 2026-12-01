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
  formatVerin,
  parse,
} from "../src/index.ts";

const tc = detectLlvmToolchain();

test("1. Chained broadcast (=), parallel (a, b = ...), swaps, and zero-value typed decls across Safe WASM, Fast WASM, and LLVM Native", () => {
  const src = `
version v1

var totalReqs, totalH2, totalH1: int
var a = b = c = 7
var host, port = "127.0.0.1", 8080
transient var fd1 = fd2 = -1
transient var tHost: str, tPort: int = "localhost", 9000
var calls = 0

fn nextVal(var n: int): int {
  n += 1
  return n * 10
}

fn fib(n: int): int {
  x, y: int = 0, 1
  for _i in 0..n {
    x, y = y, x + y
  }
  return x
}

fn runChecks(): record {
  // Local chained broadcast (pure literals, negative literal, CoW empty lists)
  code = first = idx = clen = 0
  n1 = n2 = -1
  xs = ys = []
  xs.push(42)

  // Local chained broadcast of side-effecting call: must execute ONCE!
  cCalls = 0
  p = q = nextVal(cCalls)

  // Local zero-value typed multi-decl
  z1, z2, z3: int
  s1, s2: str

  // Parallel multi-assign & swap
  u, v, w = 1, 2, 3
  u, v = v, u

  return {
    zeros: code + first + idx + clen + z1 + z2 + z3,
    neg: n1 + n2,
    xsLen: xs.len,
    ysLen: ys.len,
    p: p,
    q: q,
    calls: cCalls,
    sEmpty: s1 == "" && s2 == "",
    swapped: u * 100 + v * 10 + w,
    fib10: fib(10),
    durableSum: a + b + c + totalReqs + totalH2 + totalH1,
    host: host,
    port: port,
    transientSum: fd1 + fd2 + tPort,
    tHost: tHost,
  }
}

var lastRes: record

state running {
  on check {
    lastRes = runChecks()
    totalReqs += 1
    totalH1 += 1
  }
}

view result: record = lastRes
`;

  // Formatter preserves all new forms idempotently
  const formatted = formatVerin(src);
  assert.ok(formatted.includes("code = first = idx = clen = 0"));
  assert.ok(formatted.includes("x, y = y, x + y"));
  assert.ok(formatted.includes("var totalReqs, totalH2, totalH1: int"));
  assert.equal(formatVerin(formatted), formatted);

  const expected = {
    zeros: 0,
    neg: -2,
    xsLen: 1,
    ysLen: 0,
    p: 10,
    q: 10,
    calls: 1,
    sEmpty: true,
    swapped: 213,
    fib10: 55,
    durableSum: 21,
    host: "127.0.0.1",
    port: 8080,
    transientSum: 8998,
    tHost: "localhost",
  };

  // Safe WASM
  const { wasm: safeWasm, checked } = compile(src, { mode: "safe" });
  const sm = createLiveMachine(safeWasm);
  const sRes = sm.step({ name: "check" });
  assert.equal(sRes.ok, true);
  assert.deepEqual(sm.view("result"), expected);

  // Verify transient multi-decls are omitted from snapshot while durable multi-decls persist
  const snap = sm.getSnapshot();
  assert.equal(snap.rootVars.a, 7);
  assert.equal(snap.rootVars.b, 7);
  assert.equal(snap.rootVars.c, 7);
  assert.equal(snap.rootVars.host, "127.0.0.1");
  assert.equal(snap.rootVars.port, 8080);
  assert.equal(snap.rootVars.totalReqs, 1);
  assert.equal("fd1" in snap.rootVars, false);
  assert.equal("fd2" in snap.rootVars, false);
  assert.equal("tHost" in snap.rootVars, false);
  assert.equal("tPort" in snap.rootVars, false);

  // Fast WASM
  const { wasm: fastWasm } = compile(src, { mode: "fast" });
  const fm = createLiveMachine(fastWasm);
  const fRes = fm.step({ name: "check" });
  assert.equal(fRes.ok, true);
  assert.deepEqual(fm.view("result"), expected);

  // LLVM Native
  if (tc.available) {
    const dir = mkdtempSync(join(tmpdir(), "verin-multi-assign-"));
    try {
      const binPath = join(dir, "multi_test");
      const driverC = `
#include <assert.h>
#include <stdio.h>
#include <string.h>
#include "machine.h"

int main(void) {
  VerinMachine* m = verin_machine_new(1000000, 1);
  VerinRtHeader* h = (VerinRtHeader*)m;
  verin_machine_start(m);
  verin_machine_step_fast(m, VERIN_EVENT_CHECK, NULL, 0);
  VerinVal res = verin_machine_eval_view(m, VERIN_VIEW_RESULT, NULL, 0);
  VerinVal json = verin_json_encode(h, res);
  VerinStr* s = verin_as_str(json);
  printf("%.*s\\n", (int)s->len, s->ptr);
  verin_machine_free(m);
  return 0;
}
`;
      buildNativeBinary(checked, {
        outPath: binPath,
        kind: "cli",
        driverCSource: driverC,
        lto: "off",
      });
      const out = execFileSync(binPath, [], { encoding: "utf8" }).trim();
      assert.deepEqual(JSON.parse(out), expected);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("2. Strict conflict-free rejection: comma-left broadcast and arity mismatches fail cleanly", () => {
  // Comma-left with 1 RHS must fail and suggest chained '=' (reserving `a, b = fn()` for future multi-return!)
  assert.throws(
    () => parse(`state s {\n  entry {\n    a, b = 0\n  }\n}`),
    /chained '=': a = b = <value>/,
  );
  assert.throws(
    () => parse(`var a, b = 0\nstate s {}`),
    /chained '=': var a = b = <value>/,
  );
  // Arity mismatch
  assert.throws(
    () => parse(`state s {\n  entry {\n    a, b, c = 1, 2\n  }\n}`),
    /expects 3 values, got 2/,
  );
  assert.throws(
    () => parse(`var a, b, c = 1, 2\nstate s {}`),
    /expects 3 values, got 2/,
  );
  // Assignment remains statement-only (never valid inside `if` condition)
  assert.throws(() => parse(`state s {\n  entry {\n    if a = 1 { }\n  }\n}`));
});
