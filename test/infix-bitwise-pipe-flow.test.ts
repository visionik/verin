import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildNativeBinary,
  check,
  compile,
  createWasmRtMachine,
  detectLlvmToolchain,
  emitLean4,
  emitSmtLib,
  emitTlaPlus,
  FlowRunner,
  formatVerin,
  initMachine,
  parse,
} from "../src/index.ts";

const tc = detectLlvmToolchain();

function runAllThree(src: string): { safe: any; fast: any; native?: any } {
  const { wasm: wSafe } = compile(src, { mode: "safe" });
  const safe = initMachine(wSafe, {}).output;

  const { wasm: wFast, checked } = compile(src, { mode: "fast", runtime: "wasm-rt" });
  const fm = createWasmRtMachine(wFast, { mode: "fast" });
  let fast: any;
  try {
    fast = fm.snapshot.output;
  } finally {
    (fm as any).destroy?.();
  }

  let native: any = undefined;
  if (tc.available) {
    const dir = mkdtempSync(join(tmpdir(), "verin-bw-"));
    try {
      const exe = join(dir, "bw_bin");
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
      native = JSON.parse(execFileSync(exe, { encoding: "utf8" }));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  return { safe, fast, native };
}

describe("Pre-1.0 Infix Bitwise (& | ^ ~ << >> >>>), |> Pipe, and ==> Multi-Port Flow", () => {
  it("1. Infix bitwise operators (&, |, ^, ~, <<, >>, >>>) match across Safe WASM, Fast WASM, and LLVM Native with comparison-safe precedence", () => {
    const src = `
pure fn encodeArm64(rd: int, rn: int, rm: int): int {
  return 0x1E602800 | (rm & 31) << 16 | (rn & 31) << 5 | (rd & 31)
}

pure fn shiftU32(u: u32, n: int): int {
  return u >> n
}

pure fn testBitwise(a: int, b: int): record {
  neg: int = -16
  u: u32 = u32(0x80000000)
  flags = 0x05
  // Bitwise binds tighter than comparisons so no parens needed around flags & 0x04
  bitFlagSet = flags & 0x04 != 0
  bitFlagZero = flags & 0x02 == 0
  return {
    andV: a & b,
    orV: a | b,
    xorV: a ^ b,
    notV: ~u32(0xFFFFFF00),
    notMask: ~0x0F & 0xFF,
    shlV: 1 << 12,
    addShift: 1 + 2 << 3,
    shrSigned: neg >> 2,
    shrUnsigned: neg >>> 2,
    shrU32: u >> 1,
    shrU32Fn: shiftU32(u, 1),
    arm64: encodeArm64(3, 5, 7),
    bitFlagSet,
    bitFlagZero,
  }
}

return testBitwise(0xCA, 0x3F)
`;
    const r = runAllThree(src);
    const expected = {
      andV: 0xca & 0x3f,
      orV: 0xca | 0x3f,
      xorV: 0xca ^ 0x3f,
      notV: 0xff,
      notMask: 0xf0,
      shlV: 4096,
      addShift: 24,
      shrSigned: -4,
      shrUnsigned: 1073741820,
      shrU32: 0x40000000,
      shrU32Fn: 0x40000000,
      arm64: (0x1e602800 | ((7 & 31) << 16) | ((5 & 31) << 5) | (3 & 31)) >>> 0,
      bitFlagSet: true,
      bitFlagZero: true,
    };
    assert.deepEqual(r.safe, expected);
    assert.deepEqual(r.fast, expected);
    if (tc.available) assert.deepEqual(r.native, expected);

    // Formal verification exporters work identically on infix bitwise
    const formalSrc = `
var flags: int = 0
state idle {
  on set(v: int) {
    flags = ((v & 255) | 1 ^ 2) >>> 1
  }
}
invariant (flags & 255) >= 0 && (flags >>> 1) >= 0
`;
    const checked = check(parse(formalSrc));
    assert.ok(emitLean4(checked).includes("&&&"));
    assert.ok(emitTlaPlus(checked).includes("\\div"));
    assert.ok(emitSmtLib(checked).includes("(mod flags 256)"));

    // Formatter preserves infix bitwise verbatim (idempotent)
    const fmt = formatVerin(`fn f(a: int, b: int): int {\n  return (a & 0xFF) | (b << 8) ^ (~a >>> 2)\n}\n`);
    assert.ok(fmt.includes("(a & 0xFF) | (b << 8) ^ (~a >>> 2)"), `Formatter mangled bitwise:\n${fmt}`);
    assert.equal(formatVerin(fmt), fmt);
  });

  it("2. |> pipeline operator works single-line and multi-line alongside infix | bitwise OR across all 3 engines", () => {
    const src = `
pure fn double(x: int): int { return x * 2 }

nums = [1, 2, 3, 4, 5]
summed = nums
  |> map(. * 2)
  |> where(. > 4)
  |> sum

bits = (0xA0 | 0x05) |> double()
return { summed, bits }
`;
    const r = runAllThree(src);
    const expected = { summed: 24, bits: 330 };
    assert.deepEqual(r.safe, expected);
    assert.deepEqual(r.fast, expected);
    if (tc.available) assert.deepEqual(r.native, expected);

    const fmt = formatVerin(src);
    assert.ok(fmt.includes("  |> map(. * 2)"), `Expected indented |> continuation:\n${fmt}`);
    assert.equal(formatVerin(fmt), fmt);
  });

  it("3. New flow wiring: ==>, nodes/wire blocks, fan-out [...], fan-in [...], and per-node multi-port blocks", () => {
    const src = `
machine Router {
  var last: int = 0
  state Ready {
    on route(x: int) {
      last = x
      if x >= 0 {
        emit ok(x)
      } else {
        emit err(x)
      }
    } -> Ready
  }
}

machine Sink {
  var total: int = 0
  var count: int = 0
  state Ready {
    on item(v: int) {
      total = total + v
      count = count + 1
    } -> Ready
  }
}

flow MultiPortNet {
  nodes {
    r1 = Router()
    r2 = Router()
    goodA = Sink()
    goodB = Sink()
    dlq = Sink()
  }

  wire {
    // Per-node multi-output port wiring + fan-out
    r1 {
      ok  ==> [goodA.item, goodB.item]
      err ==> dlq.item
    }
    // Direct port wire
    r2.ok ==> goodA.item
    // Fan-in from multiple sources
    [r2.err] ==> dlq.item
  }
}
`;
    const prog = parse(src);
    assert.equal(prog.flows.length, 1);
    const fl = prog.flows[0]!;
    assert.equal(fl.nodes.length, 5);
    assert.equal(fl.wires.length, 4);
    assert.equal(fl.wires[0]!.from.node, "r1");
    assert.equal(fl.wires[0]!.from.port, "ok");
    assert.equal(fl.wires[0]!.targets.length, 2);

    const runner = new FlowRunner(prog);
    runner.send("r1", { name: "route", args: [10] });
    runner.send("r1", { name: "route", args: [-3] });
    runner.send("r2", { name: "route", args: [7] });
    runner.send("r2", { name: "route", args: [-5] });
    runner.drain();

    const snap = runner.summary().nodes;
    assert.equal(snap.goodA!.rootVars.total, 17);
    assert.equal(snap.goodA!.rootVars.count, 2);
    assert.equal(snap.goodB!.rootVars.total, 10);
    assert.equal(snap.goodB!.rootVars.count, 1);
    assert.equal(snap.dlq!.rootVars.total, -8);
    assert.equal(snap.dlq!.rootVars.count, 2);

    // Chained ==> also works
    const chained = parse(`
flow Chain {
  a = A()
  b = B()
  c = C()
  a.out ==> b.in ==> c.in
}
`);
    assert.equal(chained.flows[0]!.wires.length, 2);

    // Legacy >> inside flow throws targeted migration error
    assert.throws(
      () => parse(`flow Old { a = A(); b = B(); a.out >> b.in }`),
      /Flow feed operator moved from '>>' to '==>'/,
    );
  });
});
