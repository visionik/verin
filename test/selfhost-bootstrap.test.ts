import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { detectLlvmToolchain } from "../src/index.ts";

const ROOT = resolve(import.meta.dirname, "..");
const CLI = join(ROOT, "src/cli.ts");
const COMPILER_DIR = join(ROOT, "compiler");

function sha256File(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function makeNoNodeEnv(dir: string): Record<string, string> {
  const noNodeBin = join(dir, "no-node-bin");
  mkdirSync(noNodeBin, { recursive: true });
  for (const blocked of ["node", "nodejs", "npm", "npx", "tsx", "ts-node"]) {
    const p = join(noNodeBin, blocked);
    writeFileSync(p, "#!/bin/sh\necho \"BLOCKED: " + blocked + " must not be invoked during self-hosting\" >&2\nexit 99\n", "utf8");
    chmodSync(p, 0o755);
  }
  return {
    ...process.env,
    PATH: `${noNodeBin}:/usr/bin:/bin`,
  };
}

describe("Verin 0.9.1 True 3-Stage Self-Hosting Bootstrap (verinc0 -> verinc1 -> verinc2 -> verinc3)", () => {
  it("reaches byte-identical LLVM IR fixed point with zero Node.js at runtime and passes full functional parity", async () => {
    if (!detectLlvmToolchain().available) return;

    const dir = mkdtempSync(join(tmpdir(), "verin-bootstrap-"));
    const noNodeEnv = makeNoNodeEnv(dir);

    // Sanity check that our blocked PATH truly rejects `node`
    const probe = spawnSync("node", ["-v"], { env: noNodeEnv, encoding: "utf8" });
    assert.equal(probe.status, 99, "Expected blocked PATH to reject node");

    try {
      const verinc0 = join(dir, "verinc0");
      const verinc1 = join(dir, "verinc1");
      const verinc2 = join(dir, "verinc2");
      const verinc3 = join(dir, "verinc3");
      const ll1 = join(dir, "verinc1.ll");
      const ll2 = join(dir, "verinc2.ll");
      const ll3 = join(dir, "verinc3.ll");

      // Stage 0: TypeScript host compiler compiles compiler/verinc.verin -> verinc0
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
          verinc0,
        ],
        { cwd: ROOT, stdio: "pipe" },
      );

      // Stage 1: verinc0 compiles compiler/verinc.verin -> verinc1 (ZERO Node.js)
      const out1 = execFileSync(
        verinc0,
        ["build", "compiler/verinc.verin", `--emit-ll=${ll1}`, `-o=${verinc1}`],
        { cwd: ROOT, env: noNodeEnv, encoding: "utf8" },
      );
      assert.ok(out1.includes("BUILT compiler/verinc.verin"), `Stage 1 failed: ${out1}`);

      // Stage 2: verinc1 compiles compiler/verinc.verin -> verinc2 (ZERO Node.js)
      const out2 = execFileSync(
        verinc1,
        ["build", "compiler/verinc.verin", `--emit-ll=${ll2}`, `-o=${verinc2}`],
        { cwd: ROOT, env: noNodeEnv, encoding: "utf8" },
      );
      assert.ok(out2.includes("BUILT compiler/verinc.verin"), `Stage 2 failed: ${out2}`);

      // Stage 3: verinc2 compiles compiler/verinc.verin -> verinc3 (ZERO Node.js)
      const out3 = execFileSync(
        verinc2,
        ["build", "compiler/verinc.verin", `--emit-ll=${ll3}`, `-o=${verinc3}`],
        { cwd: ROOT, env: noNodeEnv, encoding: "utf8" },
      );
      assert.ok(out3.includes("BUILT compiler/verinc.verin"), `Stage 3 failed: ${out3}`);

      // Fixed-point proof: byte-identical LLVM IR across Stage 1, Stage 2, and Stage 3
      const hash1 = sha256File(ll1);
      const hash2 = sha256File(ll2);
      const hash3 = sha256File(ll3);
      assert.equal(hash2, hash3, `Stage 2 and Stage 3 LLVM IR diverged: ${hash2} vs ${hash3}`);
      assert.equal(hash1, hash2, `Stage 1 and Stage 2 LLVM IR diverged: ${hash1} vs ${hash2}`);
      assert.equal(Buffer.compare(readFileSync(ll2), readFileSync(ll3)), 0);

      // Functional test 1: Docopt --help on verinc2
      const helpOut = execFileSync(verinc2, ["--help"], { cwd: ROOT, env: noNodeEnv, encoding: "utf8" });
      assert.ok(helpOut.includes("verinc - Self-hosted Verin 0.9.1 compiler spike"));
      assert.ok(helpOut.includes("verinc build <file>"));
      assert.ok(helpOut.includes("verinc compile <file>"));

      // Functional test 2: Built-in self-test on verinc2
      const selfTestOut = execFileSync(verinc2, ["self-test"], { cwd: ROOT, env: noNodeEnv, encoding: "utf8" });
      assert.ok(selfTestOut.includes("verinc self-test: ok=true fns=3"), `Unexpected self-test output: ${selfTestOut}`);

      // Functional test 3: verinc2 checks every compiler/*.verin source file (12/12)
      const compilerFiles = [
        "compiler/tokens.verin",
        "compiler/lexer.verin",
        "compiler/ast.verin",
        "compiler/parser.verin",
        "compiler/modules.verin",
        "compiler/docopt.verin",
        "compiler/light_oop.verin",
        "compiler/checker.verin",
        "compiler/wasm_emit.verin",
        "compiler/llvm_emit.verin",
        "compiler/pipeline.verin",
        "compiler/verinc.verin",
      ];
      for (const f of compilerFiles) {
        const chkOut = execFileSync(verinc2, ["check", f], { cwd: ROOT, env: noNodeEnv, encoding: "utf8" });
        assert.ok(chkOut.startsWith("OK "), `verinc2 check ${f} failed: ${chkOut}`);
      }

      // Functional test 4: verinc2 compile emits valid V8-executable .wasm bytecode
      const wasmSrc = join(dir, "prog.verin");
      const wasmOut = join(dir, "prog.wasm");
      writeFileSync(
        wasmSrc,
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
      const compOut = execFileSync(verinc2, ["compile", wasmSrc, `-o=${wasmOut}`], {
        cwd: ROOT,
        env: noNodeEnv,
        encoding: "utf8",
      });
      assert.ok(compOut.includes("COMPILED "), `verinc2 compile failed: ${compOut}`);
      const wasmBytes = readFileSync(wasmOut);
      assert.deepEqual([...wasmBytes.slice(0, 8)], [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
      const { instance } = await WebAssembly.instantiate(wasmBytes);
      const ex = instance.exports as Record<string, (...a: number[]) => number>;
      assert.equal(ex.fib!(10), 55);
      assert.equal(ex.classify!(200), 1);
      assert.equal(ex.classify!(204), 1);
      assert.equal(ex.classify!(403), 2);
      assert.equal(ex.classify!(500), 0);
      assert.equal(ex.sumRange!(100), 5050);
      assert.equal(ex.gcd!(48, 18), 6);
      assert.equal(ex.combo!(10), 110);

      // Functional test 5: verinc2 build compiles an external multi-unit Verin program
      // (unit/interface/impl, struct self + var self, enum, u8x16 SIMD, inline wasm popcnt,
      // comma match, Docopt CLI) and produces 100% output parity with the .ts compiler.
      const appDir = join(dir, "extapp");
      mkdirSync(appDir, { recursive: true });
      writeFileSync(
        join(appDir, "metrics.verin"),
        `unit metrics

interface {
  enum Grade { Low, Mid, High }

  object Tally {
    readonly tag: str
    count: int = 0
    fn new(tag: str): Tally
    fn add(var self, n: int)
    fn score(self): int
  }

  pure fn count.spaces(s: str): int
  pure fn classify.grade(score: int): Grade
}

impl {
  pure fn popcnt32(mask: int): int {
    return wasm {
      local.get $mask
      i32.popcnt
    }
  }

  fn Tally.new {
    return Tally { tag, count: 0 }
  }

  fn Tally.add {
    self.count += n
  }

  fn Tally.score {
    return self.count * 2
  }

  fn count.spaces {
    n = s.len
    i = 0
    total = 0
    if n >= 16 {
      vSp: u8x16 = u8x16.splat(32)
      while i + 16 <= n {
        v: u8x16 = u8x16.load(s, i)
        eq: boolx16 = v == vSp
        bm = eq.bitmask()
        if bm != 0 { total += popcnt32(bm) }
        i += 16
      }
    }
    while i < n {
      if s.byte(i) == 32 { total += 1 }
      i += 1
    }
    return total
  }

  fn classify.grade {
    return match score {
      0, 1, 2, 3, 4 => Grade.Low
      5, 6, 7, 8, 9 => Grade.Mid
      _ => Grade.High
    }
  }
}
`,
        "utf8",
      );
      writeFileSync(
        join(appDir, "main.verin"),
        `use os, pty
use ./metrics as m

grammar AppCli : docopt <<<docopt
extapp - Multi-unit parity test binary.

Usage:
  extapp run <label> [--bonus=<n: int>]
  extapp (-h | --help)

Options:
  --bonus=<n: int>  Bonus count [default: 3]
  -h --help         Show help
docopt>>>

parsed = os.args() |> parse(AppCli)
if parsed.help {
  pty.writeln(parsed.helpText)
  return 0
}

t = m.Tally.new(parsed.named.label)
t.add(m.count.spaces("one two three four five six seven eight nine"))
t.add(parsed.flags.bonus)
sc = t.score()
g = m.classify.grade(sc)
gName = match g {
  m.Grade.Low => "Low"
  m.Grade.Mid => "Mid"
  _ => "High"
}
// Infix bitwise + wrapping +%/-%/*% + comparison-safe precedence parity (verinc2 == .ts)
flags = (sc & 0xFF) | (3 << 8) ^ (1 << 4)
shifted = (-16 >> 2) + (-16 >>> 30)
masked = (~0xFFFFFFF0) & 0xFF
precOk = flags & 0xFF != 0
wrapped = (0 -% 1) +% 2 *% 3
pty.writeln(t.tag + ":" + str(sc) + ":" + gName + ":" + str(flags) + ":" + str(shifted) + ":" + str(masked) + ":" + str(precOk) + ":" + str(wrapped))
return 0
`,
        "utf8",
      );

      const extMain = join(appDir, "main.verin");
      const extBinV2 = join(dir, "extapp-v2");
      const extBinTs = join(dir, "extapp-ts");

      execFileSync(verinc2, ["build", extMain, `-o=${extBinV2}`, `--runtime-dir=${join(ROOT, "runtime")}`], {
        cwd: ROOT,
        env: noNodeEnv,
        stdio: "pipe",
      });
      execFileSync(
        process.execPath,
        [CLI, "compile", extMain, "--target", "native", "--app", "--mode", "fast", "--fuel", "off", "--allow-cap", "os,pty", "-o", extBinTs],
        { cwd: ROOT, stdio: "pipe" },
      );

      const v2Run = execFileSync(extBinV2, ["run", "alpha", "--bonus=2"], { env: noNodeEnv, encoding: "utf8" });
      const tsRun = execFileSync(extBinTs, ["run", "alpha", "--bonus=2"], { env: noNodeEnv, encoding: "utf8" });
      assert.equal(v2Run, "alpha:20:High:788:-1:15:true:5\n");
      assert.equal(v2Run, tsRun, "verinc2 binary output must match .ts compiler binary output");

      const v2Def = execFileSync(extBinV2, ["run", "beta"], { env: noNodeEnv, encoding: "utf8" });
      const tsDef = execFileSync(extBinTs, ["run", "beta"], { env: noNodeEnv, encoding: "utf8" });
      assert.equal(v2Def, "beta:22:High:790:-1:15:true:5\n");
      assert.equal(v2Def, tsDef);

      const v2Help = execFileSync(extBinV2, ["--help"], { env: noNodeEnv, encoding: "utf8" });
      const tsHelp = execFileSync(extBinTs, ["--help"], { env: noNodeEnv, encoding: "utf8" });
      assert.equal(v2Help.trim(), tsHelp.trim());

      // Functional test 6: SIMD compact lexer handles 136KB UTF-8 file quickly
      const benchOut = execFileSync(
        verinc2,
        ["bench", "packages/std/crypto.verin", "--iters=5", "--compact"],
        { cwd: ROOT, env: noNodeEnv, encoding: "utf8" },
      );
      assert.ok(benchOut.includes("BENCH-COMPACT packages/std/crypto.verin: iters=5"));
      const cryptoBytes = readFileSync(join(ROOT, "packages/std/crypto.verin")).byteLength;
      assert.ok(benchOut.includes(`bytes=${cryptoBytes}`));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
