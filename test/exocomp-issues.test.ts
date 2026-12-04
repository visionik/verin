import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { check, compile, initMachine, stepMachine, evalView, createWasmRtMachine, detectLlvmToolchain, buildNativeBinary, parse, resolveProgramImports } from "../src/index.ts";

function checkSrc(src: string, opts?: { virtualModules?: Record<string, string> }) {
  const res = check(resolveProgramImports(parse(src), opts));
  const errors = res.diagnostics.filter((d) => d.severity === "error");
  return { ...res, ok: errors.length === 0, errors };
}

describe("Exocomp Issue Regression Suite (#35 through #39)", () => {
  it("#35: auto-SIMD never hoists/splats impure function calls across Safe WASM, Fast WASM, and LLVM Native", () => {
    const src = `
struct Asm { lblOff: i32[] }
fn newLabel(a: Asm): int {
  id = a.lblOff.len
  a.lblOff.push(-1)
  return id
}
pure fn testFn(): str {
  a = Asm { lblOff: i32[](cap: 4) }
  a.lblOff = i32[](cap: 25)
  bbLbls = i32[9]
  for bi in 0..9 { bbLbls[bi] = newLabel(a) }
  sb = str.builder(cap: 64)
  sb.push("len="); sb.push(str(a.lblOff.len)); sb.push(" arr=")
  for i in 0..9 { sb.push(str(bbLbls[i])); sb.push(",") }
  return sb.str()
}
view go(): str = testFn()
final state ready
`;
    const expected = "len=9 arr=0,1,2,3,4,5,6,7,8,";

    // Safe WASM
    const safeComp = compile(src, { mode: "safe" });
    const safeSnap = initMachine(safeComp.wasm);
    assert.equal(evalView(safeComp.wasm, safeSnap.snapshot, "go"), expected, "Safe WASM must execute newLabel(a) 9 times");

    // Fast wasm-rt
    const fastComp = compile(src, { mode: "fast", runtime: "wasm-rt" });
    const fm = createWasmRtMachine(fastComp.wasm, { mode: "fast" });
    try {
      assert.equal(fm.view("go"), expected, "Fast WASM must execute newLabel(a) 9 times");
    } finally {
      (fm as any).destroy?.();
    }

    // LLVM Native
    if (detectLlvmToolchain().available) {
      const dir = mkdtempSync(join(tmpdir(), "verin-i35-"));
      try {
        const bin = join(dir, "i35");
        const appSrc = `use pty\n${src.replace("view go(): str = testFn()\nfinal state ready", "pty.writeln(testFn())\nreturn 0")}`;
        const comp = compile(appSrc, { mode: "fast" });
        buildNativeBinary(comp.checked, { mode: "fast", kind: "app", outPath: bin, allowCapabilities: ["pty"] });
        const out = execFileSync(bin, [], { encoding: "utf8" }).trim();
        assert.equal(out, expected);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it("#36: cross-unit struct field typos fail verin check with actionable did-you-mean diagnostics", () => {
    const virtualModules = {
      "./regalloc.verin": `
unit regalloc
interface {
  struct FnRegPlan {
    readonly usedCsrGpMask: int
    readonly usedCsrFpMask: int
  }
  pure fn makePlan(): FnRegPlan
}
impl {
  fn makePlan {
    return FnRegPlan { usedCsrGpMask: 7, usedCsrFpMask: 3 }
  }
}
`,
    };
    const badRoot = `
use ./regalloc as ra
fn emit(): int {
  plan = ra.makePlan()
  return plan.usedCsrGp + plan.usedCsrFp
}
return emit()
`;
    const res = checkSrc(badRoot, { virtualModules });
    assert.equal(res.ok, false, "Cross-unit struct field typo must fail check");
    const msgs = res.diagnostics.map((d) => d.message).join("\n");
    assert.ok(msgs.includes("has no field 'usedCsrGp'"), `Expected unknown field error, got:\n${msgs}`);
    assert.ok(msgs.includes("usedCsrGpMask"), `Expected did-you-mean hint, got:\n${msgs}`);
  });

  it("#37: imported unit locals are isolated from root statechart durable vars and transitive unit imports work without manual ordering", () => {
    const virtualModules = {
      "./leaf.verin": `
unit leaf
interface {
  const MAGIC: int = 40
  pure fn helper(x: int): int
}
impl {
  fn helper {
    staticMemBytes = x + MAGIC
    return staticMemBytes
  }
}
`,
      "./mid.verin": `
unit mid
use ./leaf as leaf
interface {
  pure fn compute(x: int): int
}
impl {
  fn compute {
    staticMemBytes = leaf.helper(x)
    return staticMemBytes + 2
  }
}
`,
    };
    // Root only imports `./mid` (NOT `./leaf`) AND declares a durable `var staticMemBytes`!
    const root = `
use ./mid as mid
var staticMemBytes: int = 0

initial state Idle {
  on run(x: int) {
    staticMemBytes = mid.compute(x)
  } -> Done
}
final state Done
`;
    const checked = checkSrc(root, { virtualModules });
    assert.equal(checked.ok, true, `Expected clean check, got: ${checked.diagnostics.map((d) => d.message).join("; ")}`);

    // Safe WASM
    const safeComp = compile(root, { virtualModules, mode: "safe" });
    const safeInit = initMachine(safeComp.wasm);
    const step = stepMachine(safeComp.wasm, safeInit.snapshot, { name: "run", args: [10] });
    assert.equal(step.ok, true);
    assert.equal(step.snapshot.rootVars.staticMemBytes, 52);

    // Fast wasm-rt
    const fastComp = compile(root, { virtualModules, mode: "fast", runtime: "wasm-rt" });
    const fm = createWasmRtMachine(fastComp.wasm, { mode: "fast" });
    try {
      fm.step("run", [10]);
      assert.equal(fm.snapshot.rootVars.staticMemBytes, 52);
    } finally {
      (fm as any).destroy?.();
    }
  });

  it("#38: mutating fields on non-var struct parameter emits a compile-time error while var struct parameter succeeds", () => {
    const badSrc = `
struct FnWork { bbCount: int }
fn addBlock(w: FnWork): int {
  id = w.bbCount
  w.bbCount += 1
  return id
}
return addBlock(FnWork { bbCount: 0 })
`;
    const badRes = checkSrc(badSrc);
    assert.equal(badRes.ok, false, "Mutating field on non-var struct param must fail check");
    assert.ok(
      badRes.diagnostics.some((d) => d.message.includes("non-var struct parameter 'w'")),
      `Unexpected diagnostics: ${badRes.diagnostics.map((d) => d.message).join("; ")}`,
    );

    const goodSrc = `
struct FnWork { bbCount: int }
fn addBlock(var w: FnWork): int {
  id = w.bbCount
  w.bbCount += 1
  return id
}
w = FnWork { bbCount: 0 }
a = addBlock(w)
b = addBlock(w)
return a * 10 + b + w.bbCount * 100
`;
    const fastComp = compile(goodSrc, { mode: "fast", runtime: "wasm-rt" });
    const fm = createWasmRtMachine(fastComp.wasm, { mode: "fast" });
    try {
      assert.equal(fm.snapshot.output, 201);
    } finally {
      (fm as any).destroy?.();
    }
  });

  it("#39: parses if mod.CONST {, multi-line ternary ? :, and /// doc comments inside state blocks", () => {
    const virtualModules = {
      "./ops.verin": `
unit ops
interface {
  const OP_FNEG: int = 7
}
impl {}
`,
    };
    const src = `
use ./ops as ops
pure fn evalOp(rop: int): int {
  if rop != ops.OP_FNEG {
    return rop > 0
      ? rop * 2
      : -1
  }
  return 0
}

initial state Ready {
  /// Handle incoming evaluate event
  on go -> Done
}
final state Done
`;
    const res = checkSrc(src, { virtualModules });
    assert.equal(res.ok, true, `Expected #39 syntax to parse & check cleanly: ${res.diagnostics.map((d) => d.message).join("; ")}`);
  });
});
