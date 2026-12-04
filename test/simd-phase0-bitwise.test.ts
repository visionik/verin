import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import {
  compile,
  initMachine,
  formatVerin,
  migrateLegacyBitwise,
  parse,
  check,
  emitLean4,
  emitTlaPlus,
  emitSmtLib,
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
    const dir = mkdtempSync(join(tmpdir(), "verin-p0-bw-"));
    try {
      const exe = join(dir, "p0_bin");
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

test("1. #20 Phase 0: unified bitwise methods (.and, .or, .xor, .not, .and.not, .shl, type-directed .shr, .shr.u) & pipes match across Safe WASM, Fast WASM, and LLVM Native", () => {
  const src = `
pure fn shiftSigned(x: int, n: int): int {
  return x.shr(n)
}

pure fn shiftUnsignedParam(x: u32, n: int): int {
  return x.shr(n)
}

pure fn shiftLogicalSigned(x: int, n: int): int {
  return x.shr.u(n)
}

pure fn testAll(a: int, b: int): rec {
  u: u32 = u32(0x80000000)
  uInferred = u32(0x80000000)
  neg: int = -16
  pipeSigned = neg |> shr(2)
  pipeLogical = neg |> shr.u(2)
  pipeUnsigned = u |> shr(1)
  pipeAndNot = 0xF0 |> and.not(0x30)
  pipeMix = u32(0x12345678) |> xor(.shr.u(15)) |> and(0xFFFF)
  return {
    andVal: a.and(b),
    orVal: a.or(b),
    xorVal: a.xor(b),
    notVal: u32(0xFFFFFF00).not(),
    andNotVal: 0xFF.and.not(0x0F),
    shlVal: 1.shl(12),
    shrLitSigned: (-16).shr(2),
    shrVarSigned: neg.shr(2),
    shrFnSigned: shiftSigned(-16, 2),
    shrLitLogical: (-16).shr.u(2),
    shrVarLogical: neg.shr.u(2),
    shrFnLogical: shiftLogicalSigned(-16, 2),
    shrUnsignedLit: u32(0x80000000).shr(1),
    shrUnsignedVar: u.shr(1),
    shrUnsignedInferred: uInferred.shr(1),
    shrUnsignedParam: shiftUnsignedParam(u32(0x80000000), 1),
    pipeSigned: pipeSigned,
    pipeLogical: pipeLogical,
    pipeUnsigned: pipeUnsigned,
    pipeAndNot: pipeAndNot,
    pipeMix: pipeMix,
  }
}

return testAll(0xCA, 0x3F)
`;
  const r = runAllThree(src);
  const expected = {
    andVal: 0xca & 0x3f,
    orVal: 0xca | 0x3f,
    xorVal: 0xca ^ 0x3f,
    notVal: 0xff,
    andNotVal: 0xf0,
    shlVal: 4096,
    shrLitSigned: -4,
    shrVarSigned: -4,
    shrFnSigned: -4,
    shrLitLogical: 1073741820,
    shrVarLogical: 1073741820,
    shrFnLogical: 1073741820,
    shrUnsignedLit: 0x40000000,
    shrUnsignedVar: 0x40000000,
    shrUnsignedInferred: 0x40000000,
    shrUnsignedParam: 0x40000000,
    pipeSigned: -4,
    pipeLogical: 1073741820,
    pipeUnsigned: 0x40000000,
    pipeAndNot: 0xc0,
    pipeMix: ((0x12345678 ^ (0x12345678 >>> 15)) & 0xffff) >>> 0,
  };
  assert.deepEqual(r.safe, expected);
  assert.deepEqual(r.fast, expected);
  if (tc.available) {
    assert.deepEqual(r.native, expected);
  }
});

test("2. #20 Phase 0 + pre-1.0 bitwise: parser accepts infix &, |, ^, ~, <<, >>, >>>, |> pipes, and flow ==> wires while rejecting legacy flow >>", () => {
  assert.ok(parse(`return a & b`));
  assert.ok(parse(`return a | b`));
  assert.ok(parse(`return a ^ b`));
  assert.ok(parse(`return ~a`));
  assert.ok(parse(`return a << 4`));
  assert.ok(parse(`return a >> 4`));
  assert.ok(parse(`return a >>> 4`));

  // Pipes `|>` and `flow` `==>` wires are valid
  const pipeAst = parse(`return x |> and(0xFF) |> shr.u(2)`);
  assert.ok(pipeAst);
  const flowAst = parse(`
flow Pipe {
  a = A()
  b = B()
  a.out ==> b.in
}
`);
  assert.ok(flowAst);
  assert.throws(
    () =>
      parse(`
flow Pipe {
  a = A()
  b = B()
  a.out >> b.in
}
`),
    /==>/,
  );
});

test("3. #20 Phase 0 + pre-1.0: verin fmt preserves infix bitwise, |> pipes, and flow ==> wires while migrating legacy aliases", () => {
  const modern = `// keep comment: a & b ^ c << 1 >> 2
fn mix(a: int, b: int): int {
  s = "string with a & b >> 2"
  r = a & 255 ^ b << 4
  hi = r >> 2
  p = a |> and(0xFF)
  return hi + p
}
`;
  // Explicit migrateLegacyBitwise helper still works if invoked directly
  const migrated = migrateLegacyBitwise(modern);
  assert.ok(migrated.includes(`// keep comment: a & b ^ c << 1 >> 2`), "comments untouched");
  assert.ok(migrated.includes(`"string with a & b >> 2"`), "strings untouched");
  assert.ok(migrated.includes(`a.and(255).xor(b.shl(4))`), `precedence preserved: ${migrated}`);
  assert.ok(migrated.includes(`r.shr(2)`), `shift migrated: ${migrated}`);

  // Full formatVerin preserves infix bitwise verbatim and compiles cleanly!
  const formatted = formatVerin(modern);
  assert.ok(formatted.includes(`a & 255 ^ b << 4`), `infix bitwise preserved: ${formatted}`);
  assert.ok(formatted.includes(`r >> 2`), `shift preserved: ${formatted}`);
  assert.ok(formatted.includes(`a |> and(0xFF)`), `pipe preserved: ${formatted}`);
  const ast = parse(formatted);
  assert.ok(ast);

  // Flow `==>` wire is preserved
  const flowSrc = `flow Net {
  p = Prod()
  c = Cons()
  p.out ==> c.in
}
`;
  const flowFormatted = formatVerin(flowSrc);
  assert.ok(flowFormatted.includes(`p.out ==> c.in`), `flow wire preserved: ${flowFormatted}`);

  // Additional v0.8 migrator rules: |> par -> |> parallel, .band/.bor/.bxor/.bnot -> .and/.or/.xor/.not, pre-parse `let `, snake_case aliases
  const extraLegacy = `fn legacy(xs: list, s: str): int {
  let a = 0xFF.band(0x0F).bor(0x10).bxor(0x01).bnot()
  let ys = xs |> par(x => x + 1)
  let c = s.charCodeAt(0)
  return a + c + ys.len
}
`;
  const extraFmt = formatVerin(extraLegacy);
  assert.ok(!extraFmt.includes("let "), `let stripped: ${extraFmt}`);
  assert.ok(extraFmt.includes(".and(0x0F).or(0x10).xor(0x01).not()"), `bitwise aliases migrated: ${extraFmt}`);
  assert.ok(extraFmt.includes("|> parallel("), `|> par migrated to |> parallel: ${extraFmt}`);
  assert.ok(extraFmt.includes(".charCode(0)"), `charCodeAt migrated: ${extraFmt}`);
});

test("4. #20 Phase 0: Lean 4, TLA+, and Z3 SMT-LIB2 emit unified bitwise methods cleanly", () => {
  const src = `
var flags: int = 0
state idle {
  on set(v: int) {
    flags = v.and(255).or(1).xor(2).shr.u(1)
  }
}
invariant flags.and(255) >= 0 && flags.shr.u(1) >= 0
`;
  const prog = parse(src);
  const checked = check(prog);
  const lean = emitLean4(checked);
  const tla = emitTlaPlus(checked);
  const smt = emitSmtLib(checked);

  assert.ok(lean.includes("&&&") && lean.includes("|||") && lean.includes("^^^") && lean.includes(">>>"), `Lean 4 emitted bitwise: ${lean}`);
  assert.ok(tla.includes("\\div"), `TLA+ emitted bitwise: ${tla}`);
  assert.ok(smt.includes("(mod flags 256)") && smt.includes("(div (mod flags 4294967296) 2)"), `SMT-LIB2 emitted bitwise: ${smt}`);
});
