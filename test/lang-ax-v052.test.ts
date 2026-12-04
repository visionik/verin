import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildNativeBinary,
  compile,
  emitLean4,
  emitSmtLib,
  emitTlaPlus,
  formatVerin,
  initMachine,
  verifyWasm,
} from "../src/index.ts";

function runAllThree(source: string, fuelLimit = 50_000): { safe: unknown; fast: unknown; native: unknown } {
  const safeComp = compile(source, { mode: "safe" });
  const safeRes = initMachine(safeComp.wasm, {}, { fuelLimit });
  assert.equal(safeRes.ok, true, `safe-wasm failed: ${JSON.stringify(safeRes)}`);

  const fastComp = compile(source, { mode: "fast" });
  const fastRes = initMachine(fastComp.wasm, {}, { fuelLimit });
  assert.equal(fastRes.ok, true, `fast-wasm failed: ${JSON.stringify(fastRes)}`);

  const dir = mkdtempSync(join(tmpdir(), "verin-ax-v052-"));
  try {
    const bin = join(dir, "prog");
    const driver = `#include "machine.h"
#include <stdio.h>
int main(void) {
  VerinMachine* m = verin_machine_new(${fuelLimit}, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  VerinVal j = verin_json_encode(h, h->output);
  VerinStr* js = (VerinStr*)(uintptr_t)(j & VERIN_PTR_MASK);
  fwrite(js->ptr, 1, js->len, stdout);
  verin_machine_free(m);
  return 0;
}`;
    buildNativeBinary(fastComp.checked, { outPath: bin, kind: "exe", mode: "fast", lto: "thin", driverCSource: driver });
    const out = execFileSync(bin, [], { encoding: "utf8" }).trim();
    return { safe: safeRes.output, fast: fastRes.output, native: JSON.parse(out) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("1. #6/#20: fuel-bounded while, while..max, and unified bitwise .and/.or/.xor/.shl/.shr/.shr.u match across all 3 engines", () => {
  const src = `
fn encode_int(val: int, prefix_bits: int, prefix_mask: int): list {
  max_prefix = 1.shl(prefix_bits) - 1
  if val < max_prefix { return [prefix_mask.or(val)] }
  out = [prefix_mask.or(max_prefix)]
  rem = val - max_prefix
  while rem >= 128 {
    out.push(rem.and(127).or(128))
    rem = rem.shr(7)
  }
  out.push(rem)
  return out
}

fn crc16_modbus(s: str): int {
  crc = 0xFFFF
  for i in 0..s.len {
    crc = crc.xor(s.charCode(i))
    for _b in 0..8 {
      if crc.and(1) != 0 {
        crc = crc.shr.u(1).xor(0xA001)
      } else {
        crc = crc.shr.u(1)
      }
    }
  }
  return crc.and(0xFFFF)
}

// Test while + continue + max bound
n = 0
sum = 0
while n < 100 max 10 {
  n += 1
  if n.and(1) == 0 { continue }
  sum += n
}

return {
  hpack: encode_int(1337, 5, 0),
  crc: crc16_modbus("123456789"),
  boundedSum: sum,
  boundedN: n,
}
`;
  const r = runAllThree(src);
  const expected = { hpack: [31, 154, 10], crc: 0x4b37, boundedSum: 25, boundedN: 10 };
  assert.deepEqual(r.safe, expected);
  assert.deepEqual(r.fast, expected);
  assert.deepEqual(r.native, expected);

  // Fuel exhaustion guard: infinite `while true` traps deterministically under fuel cap in Safe + Fast WASM
  const infSrc = `n = 0\nwhile true { n += 1 }\nreturn n\n`;
  const infSafe = compile(infSrc, { mode: "safe" });
  assert.throws(() => initMachine(infSafe.wasm, {}, { fuelLimit: 200 }), /fuel/i);
  const infFast = compile(infSrc, { mode: "fast" });
  assert.throws(() => initMachine(infFast.wasm, {}, { fuelLimit: 200 }), /fuel|unreachable/i);
});

test("2. #8: variadic in(s1, s2, ...) works in invariants, liveness, verifyWasm, and formal exports", () => {
  const okSrc = `
var approved = false
invariant !(in(deploying) && !approved)
eventually in(done, failed, aborted)
state review {
  on approve { approved = true } -> deploying
  on reject -> aborted
}
state deploying {
  on ok -> done
  on err -> failed
}
final state done
final state failed
final state aborted
`;
  const cOk = compile(okSrc, { mode: "safe" });
  const pOk = verifyWasm(cOk.wasm);
  assert.equal(pOk.ok, true, `expected proof pass: ${JSON.stringify(pOk)}`);
  assert.equal(pOk.exhaustive, true);
  assert.match(emitLean4(cOk.checked), /inductive State/);
  assert.match(emitTlaPlus(cOk.checked), /MODULE/);
  assert.match(emitSmtLib(cOk.checked), /check-sat/);

  // Negative check: deleting `approved = true` must be caught by `invariant !(in(deploying) && !approved)`
  const badSrc = okSrc.replace("approved = true", "");
  const cBad = compile(badSrc, { mode: "safe" });
  const pBad = verifyWasm(cBad.wasm);
  assert.equal(pBad.ok, false);
});

test("3. #7 Tier 1 + Tier 2: xs.push, reflex aliases, safe .length, and verin fmt canonicalization across all 3 engines", () => {
  const src = `
items = json.parse("[{\\"name\\":\\"Alpha\\",\\"score\\":10},{\\"name\\":\\"Beta\\",\\"score\\":30},{\\"name\\":\\"Gamma\\",\\"score\\":20}]")
top = items
  |> filter(.score >= 15)
  |> sort(-.score)
  |> limit(2)
  |> map(.name.toLowerCase())

xs = []
for name in top {
  if name.startsWith("b") || name.endsWith("a") {
    xs.push(name.substring(0, 3).toUpperCase())
  }
}
xs.push("BET", "GAM")
uniqOut = xs |> distinct

// Verify .length works on str/list AND never clobbers a real record .length field
rec = { length: 99 }
return {
  out: uniqOut,
  hasBet: uniqOut.includes("BET"),
  strLen: "hello".length,
  listLen: uniqOut.length,
  recField: rec.length,
  encoded: json.stringify(uniqOut),
}
`;
  const r = runAllThree(src);
  const expected = {
    out: ["BET", "GAM"],
    hasBet: true,
    strLen: 5,
    listLen: 2,
    recField: 99,
    encoded: '["BET","GAM"]',
  };
  assert.deepEqual(r.safe, expected);
  assert.deepEqual(r.fast, expected);
  assert.deepEqual(r.native, expected);

  // `verin fmt` normalizes unambiguous reflex aliases while preserving strings and comments verbatim!
  const messy = `// keep .startsWith in comment
msg = "keep .includes() in string"
if msg.startsWith("k") && msg.includes("string") {
  out = json.stringify([msg.toLowerCase()] |> filter(.endsWith("g")) |> limit(1) |> distinct)
}
`;
  const formatted = formatVerin(messy);
  assert.match(formatted, /\/\/ keep \.startsWith in comment/);
  assert.match(formatted, /"keep \.includes\(\) in string"/);
  assert.match(formatted, /msg\.starts\("k"\) && msg\.has\("string"\)/);
  assert.match(formatted, /json\.encode\(\[msg\.lower\(\)\] \|> where\(\.ends\("g"\)\) \|> take\(1\) \|> unique\)/);
  // Idempotent!
  assert.equal(formatVerin(formatted), formatted);
});
