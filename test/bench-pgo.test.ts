import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import {
  buildNativeBinary,
  compile,
  detectLlvmToolchain,
  formatBenchSuiteReport,
  runBenchBlocks,
} from "../src/index.ts";

const CLI_PATH = resolve(import.meta.dirname, "../src/cli.ts");
const tc = detectLlvmToolchain();

test("1. First-class bench blocks run across Safe WASM, Fast WASM, and LLVM Native with throughput MB/s and JSON output", () => {
  const src = `
pure fn sumBytes(n: int): int {
  buf = u8[256]
  acc = 0
  for i in 0..n {
    buf[i % 256] = u8(i)
    acc += buf[i % 256]
  }
  return acc
}

bench "checksum 4KB" {
  sumBytes(256)
}

bench "small sum" (bytes: 512) {
  sumBytes(64)
}
`;
  const suite = runBenchBlocks(src, { iters: 50, lto: "off" });
  assert.equal(suite.blocks.length, 2);
  assert.equal(suite.allParityOk, true);
  assert.equal(suite.blocks[0]!.name, "checksum 4KB");
  assert.equal(suite.blocks[0]!.bytesPerOp, 4096);
  assert.equal(suite.blocks[1]!.name, "small sum");
  assert.equal(suite.blocks[1]!.bytesPerOp, 512);
  assert.equal(suite.blocks[0]!.expectedResult, (255 * 256) / 2);

  for (const blk of suite.blocks) {
    assert.ok(blk.engines.length >= (tc.available ? 3 : 2));
    for (const eng of blk.engines) {
      assert.equal(eng.parityOk, true);
      assert.ok(eng.usPerOp > 0);
      assert.ok((eng.bestUsPerOp ?? 0) > 0);
      assert.ok((eng.mbPerSec ?? 0) > 0);
      assert.ok(eng.artifactBytes > 0);
    }
  }

  const formatted = formatBenchSuiteReport(suite);
  assert.ok(formatted.includes('bench "checksum 4KB"'));
  assert.ok(formatted.includes("MB/s") || formatted.includes("GB/s"));

  // CLI: `verin bench <file> --filter checksum --iters 20 --json`
  const dir = mkdtempSync(join(tmpdir(), "verin-bench-cli-"));
  try {
    const f = join(dir, "micro.verin");
    writeFileSync(f, src, "utf8");
    const r = spawnSync(process.execPath, [CLI_PATH, "bench", f, "--filter", "checksum", "--iters", "20", "--skip-native", "--json"], {
      encoding: "utf8",
    });
    assert.equal(r.status, 0, r.stderr);
    const parsed = JSON.parse(r.stdout);
    assert.equal(parsed.blocks.length, 1);
    assert.equal(parsed.blocks[0].name, "checksum 4KB");
    assert.equal(parsed.allParityOk, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("2. Auto-PGO (--pgo): 2-pass clang profile-generate -> train bench -> llvm-profdata merge -> profile-use", {
  skip: !tc.available || !tc.profdataPath,
}, () => {
  const src = `
pure fn classify(x: int): int {
  return match x % 4 {
    0 => x * 3 + 1
    1 => x * 2 + 5
    2 => x + 11
    _ => x * 5 - 3
  }
}

pure fn runWork(n: int): int {
  acc = 0
  for i in 0..n {
    acc += classify(i)
  }
  return acc
}

bench "classify loop" {
  runWork(200)
}

return runWork(100)
`;
  const { checked } = compile(src, { mode: "fast" });
  const dir = mkdtempSync(join(tmpdir(), "verin-pgo-"));
  try {
    const exe = join(dir, "pgo_bin");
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
    const res = buildNativeBinary(checked, {
      mode: "fast",
      lto: "thin",
      kind: "exe",
      outPath: exe,
      driverCSource: driver,
      pgo: true,
      pgoIters: 50,
    });
    assert.equal(res.pgoApplied, true, "Auto-PGO should apply merged llvm-profdata profile");
    assert.ok((res.pgoProfileBytes ?? 0) > 0, "Merged PGO profile should be non-empty");

    const stdout = execFileSync(exe, { encoding: "utf8" });
    let expected = 0;
    for (let i = 0; i < 100; i++) {
      const m = i % 4;
      expected += m === 0 ? i * 3 + 1 : m === 1 ? i * 2 + 5 : m === 2 ? i + 11 : i * 5 - 3;
    }
    assert.equal(JSON.parse(stdout), expected);

    // Also test CLI `verin compile <file> --target native --pgo -o <out>`
    const srcFile = join(dir, "prog.verin");
    const cliExe = join(dir, "cli_pgo_bin");
    writeFileSync(srcFile, src, "utf8");
    const cr = spawnSync(process.execPath, [CLI_PATH, "compile", srcFile, "--target", "native", "--pgo", "-o", cliExe], {
      encoding: "utf8",
    });
    assert.equal(cr.status, 0, cr.stdout + cr.stderr);
    assert.ok(cr.stdout.includes("PGO"), `Expected PGO confirmation in CLI output, got: ${cr.stdout}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
