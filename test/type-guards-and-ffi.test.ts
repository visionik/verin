import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildNativeBinary, check, parse, runSource } from "../src/index.ts";

test("type-guard 'is' and 'is not' work identically across Interpreter, WASM, and LLVM Native", () => {
  const src = `
    var out = []
    fn classify(v): str {
      if v is null { return "null" }
      if v is str { return "str" }
      if v is record { return "rec" }
      if v is list { return "list" }
      if v is bool { return "bool" }
      if v is int { return "num" }
      return "other"
    }
    view checkNotNull(v) =
      v is not null && v is not bool

    state idle {
      entry {
        out = [
          classify(null),
          classify("hi"),
          classify({ a: 1 }),
          classify([1, 2]),
          classify(true),
          classify(42),
          checkNotNull("ok"),
          checkNotNull(null),
          type("hello"),
        ]
        return out
      }
    }
  `;

  const checked = check(parse(src));
  assert.equal(checked.diagnostics.length, 0);

  const expected = ["null", "str", "rec", "list", "bool", "num", true, false, "string"];

  // 1. Interpreter (WASM VM) & safe/fast
  const safeRes = runSource(src, {}, { mode: "safe" });
  assert.deepEqual(safeRes.output, expected);

  const fastRes = runSource(src, {}, { mode: "fast" });
  assert.deepEqual(fastRes.output, expected);

  // 2. LLVM Native (also tests verin_rt.h inline tag helpers & extraCFlags/extraLinkerFlags)
  const dir = mkdtempSync(join(tmpdir(), "verin-tg-"));
  try {
    const exePath = join(dir, "tg");
    const driver = `
      #include <stdio.h>
      #include "machine.h"
      int main(void) {
        VerinMachine* m = verin_machine_new(10000, 1);
        verin_machine_start(m);
        VerinRtHeader* h = (VerinRtHeader*)m;
        VerinVal out = h->output;
        if (!verin_is_list_v(out)) return 2;
        VerinVal js = verin_json_encode(h, out);
        if (!verin_is_str(js)) return 3;
        VerinStr* s = verin_as_str(js);
        fwrite(s->ptr, 1, s->len, stdout);
        verin_machine_free(m);
        return 0;
      }
    `;
    buildNativeBinary(checked, {
      outPath: exePath,
      kind: "exe",
      mode: "fast",
      lto: "thin",
      driverCSource: driver,
      extraCFlags: ["-DVERIN_TEST_FLAG=1"],
      extraLinkerFlags: ["-lm"],
    });
    const nativeOut = execFileSync(exePath, { encoding: "utf8" });
    assert.deepEqual(JSON.parse(nativeOut), expected);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("checker warns on unknown bare calls and 'try json.decode(...)' while allowing 'is' as identifier", () => {
  const badCall = `
    state idle {
      entry { x = typo_fn(1); return x }
    }
  `;
  const c1 = check(parse(badCall));
  assert.ok(c1.diagnostics.some((w) => w.severity === "warning" && w.message.includes("Unknown function call 'typo_fn(...)'")));

  const badTryJson = `
    state idle {
      entry { x = try json.decode("{}"); return x }
    }
  `;
  const c2 = check(parse(badTryJson));
  assert.ok(c2.diagnostics.some((w) => w.severity === "warning" && w.message.includes("json.decode")));

  // 'is' still works as a plain variable name!
  const isIdent = `
    state idle {
      entry { is = 7; y = is + 1; return y }
    }
  `;
  const res = runSource(isIdent);
  assert.equal(res.output, 8);
});
