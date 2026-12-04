import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { compile, createWasmRtMachine, detectLlvmToolchain } from "../src/index.ts";

const ROOT = resolve(import.meta.dirname, "..");
const CLI = join(ROOT, "src/cli.ts");
const COMPILER_DIR = join(ROOT, "compiler");

describe("Self-Hosted Verin 0.9.1 Compiler Spike (compiler/)", () => {
  it("1. All 6 Light-OOP units, compound SCXML pipeline, and Docopt CLI pass `verin check`, `verin test`, and `verin verify`", () => {
    const files = [
      "compiler/tokens.verin",
      "compiler/lexer.verin",
      "compiler/ast.verin",
      "compiler/parser.verin",
      "compiler/checker.verin",
      "compiler/wasm_emit.verin",
      "compiler/pipeline.verin",
      "compiler/verinc.verin",
    ];
    for (const f of files) {
      const out = execFileSync(process.execPath, [CLI, "check", join(ROOT, f)], {
        cwd: ROOT,
        encoding: "utf8",
      });
      assert.ok(out.startsWith("OK "), `Expected OK for ${f}, got: ${out}`);
    }

    const testOut = execFileSync(process.execPath, [CLI, "test", join(COMPILER_DIR, "pipeline.verin")], {
      cwd: ROOT,
      encoding: "utf8",
    });
    assert.ok(testOut.includes("2 passed, 0 failed"), `pipeline.verin tests failed:\n${testOut}`);

    const verifyJson = execFileSync(process.execPath, [CLI, "verify", join(COMPILER_DIR, "pipeline.verin")], {
      cwd: ROOT,
      encoding: "utf8",
    });
    const vr = JSON.parse(verifyJson);
    assert.equal(vr.ok, true);
    assert.ok(vr.terminalStates.includes("Succeeded"));
    assert.ok(vr.terminalStates.includes("Failed"));
  });

  it("2. Fast i64 WASM engine runs self-hosted wasm_emit.compile.source and produces V8-executable .wasm bytecode", async () => {
    const driver = `
use ./wasm_emit as w
sample = <<<s
pure fn square(x: int): int { return x * x }
pure fn classify(code: int): int {
  return match code {
    200, 201, 204 => 1
    401, 403 => 2
    _ => 0
  }
}
s>>>
res = w.compile.source(sample)
return { ok: res.ok, hex: res.hex, byteLength: res.byteLength, fns: res.fnNames.len }
`;
    const compiled = compile(driver, { baseDir: COMPILER_DIR, mode: "fast", runtime: "wasm-rt" });
    const fm = createWasmRtMachine(compiled.wasm, { mode: "fast" });
    let out: any;
    try {
      out = fm.snapshot.output;
    } finally {
      (fm as any).destroy?.();
    }
    assert.equal(out.ok, true);
    assert.equal(out.fns, 2);
    assert.ok(out.byteLength > 40);

    const bytes = Buffer.from(out.hex, "hex");
    const { instance } = await WebAssembly.instantiate(bytes);
    const ex = instance.exports as Record<string, (...a: number[]) => number>;
    assert.equal(ex.square!(9), 81);
    assert.equal(ex.classify!(200), 1);
    assert.equal(ex.classify!(204), 1);
    assert.equal(ex.classify!(403), 2);
    assert.equal(ex.classify!(500), 0);
  });

  it("3. Standalone native LLVM `verinc` binary self-checks all 8 compiler files, catches semantic errors, compiles binary .wasm to disk, and executes in V8", async () => {
    if (!detectLlvmToolchain().available) return;

    const dir = mkdtempSync(join(tmpdir(), "verin-selfhost-"));
    try {
      const bin = join(dir, "verinc");
      execFileSync(
        process.execPath,
        [
          CLI,
          "compile",
          join(COMPILER_DIR, "verinc.verin"),
          "--target",
          "native",
          "--app",
          "--mode",
          "fast",
          "--fuel",
          "off",
          "--allow-cap",
          "fs,os,pty,proc",
          "-o",
          bin,
        ],
        { cwd: ROOT, stdio: "pipe" },
      );

      // 3a. Verbatim Docopt --help
      const help = execFileSync(bin, ["--help"], { encoding: "utf8" });
      assert.ok(help.includes("verinc - Self-hosted Verin 0.9.1 compiler spike"));
      assert.ok(help.includes("verinc compile <file>"));

      // 3b. Built-in self-test
      const st = execFileSync(bin, ["self-test"], { encoding: "utf8" });
      assert.ok(st.includes("ok=true fns=3"));

      // 3c. Self-check ALL 8 compiler source files
      const compilerFiles = [
        "tokens.verin",
        "lexer.verin",
        "ast.verin",
        "parser.verin",
        "checker.verin",
        "wasm_emit.verin",
        "pipeline.verin",
        "verinc.verin",
      ];
      for (const f of compilerFiles) {
        const res = execFileSync(bin, ["check", join(COMPILER_DIR, f)], { encoding: "utf8" });
        assert.ok(res.startsWith("OK "), `verinc check ${f} failed: ${res}`);
      }

      // 3d. Semantic error detection (missing capability + pure fn cap + unknown state target)
      const badFile = join(dir, "bad.verin");
      writeFileSync(
        badFile,
        `pure fn sneaky(): int {
  pty.writeln("nope")
  return 0
}
state A {
  on go -> MissingState
}
`,
        "utf8",
      );
      const badRun = spawnSync(bin, ["check", badFile], { encoding: "utf8" });
      assert.equal(badRun.status, 1);
      assert.ok(badRun.stdout.includes("Pure function 'sneaky' cannot invoke capability 'pty.writeln'"));
      assert.ok(badRun.stdout.includes("Unknown transition target state 'MissingState'"));

      // 3e. Compile Verin program directly to binary .wasm on disk and execute in V8
      const progFile = join(dir, "prog.verin");
      const outWasm = join(dir, "prog.wasm");
      writeFileSync(
        progFile,
        `pure fn fib(n: int): int {
  if n <= 1 { return n }
  return fib(n - 1) + fib(n - 2)
}

pure fn classify(code: int): int {
  return match code {
    200, 201, 204 => 1
    401, 403 => 2
    _ => 0
  }
}

pure fn sumRange(n: int): int {
  acc = 0
  for i in 1..=n {
    acc += i
  }
  return acc
}

pure fn gcd(a: int, b: int): int {
  while b != 0 {
    t = a % b
    a = b
    b = t
  }
  return a
}

pure fn combo(n: int): int {
  return fib(n) + sumRange(n)
}
`,
        "utf8",
      );
      const compOut = execFileSync(bin, ["compile", progFile, `-o=${outWasm}`], { encoding: "utf8" });
      assert.ok(compOut.includes("COMPILED "));
      const wasmBytes = readFileSync(outWasm);
      assert.deepEqual([...wasmBytes.slice(0, 8)], [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);

      const { instance } = await WebAssembly.instantiate(wasmBytes);
      const ex = instance.exports as Record<string, (...a: number[]) => number>;
      assert.equal(ex.fib!(10), 55);
      assert.equal(ex.classify!(200), 1);
      assert.equal(ex.classify!(201), 1);
      assert.equal(ex.classify!(204), 1);
      assert.equal(ex.classify!(401), 2);
      assert.equal(ex.classify!(403), 2);
      assert.equal(ex.classify!(500), 0);
      assert.equal(ex.sumRange!(100), 5050);
      assert.equal(ex.gcd!(48, 18), 6);
      assert.equal(ex.combo!(10), 110);

      // 3f. Compact SoA SIMD lexer benchmark subcommand works cleanly
      const benchOut = execFileSync(bin, ["bench", join(COMPILER_DIR, "parser.verin"), "--iters=5", "--compact"], {
        encoding: "utf8",
      });
      assert.ok(benchOut.includes("BENCH-COMPACT "));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
