import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { benchmarkVerin, formatBenchReport } from "../src/index.ts";

test("benchmarkVerin measures Safe WASM, Fast i64 WASM, and LLVM Native with 100% parity", () => {
  const src = readFileSync("corpus/ports/rs-percent-encode.verin", "utf8");
  const report = benchmarkVerin(src, {
    view: "encode",
    args: ["hello world / foo?a=1&b=2"],
    iters: 500,
  });

  assert.equal(report.view, "encode");
  assert.equal(report.expectedResult, "hello%20world%20%2F%20foo%3Fa%3D1%26b%3D2");
  assert.equal(report.allParityOk, true);
  assert.ok(report.engines.length >= 2);
  const safe = report.engines.find((e) => e.engine === "safe-wasm")!;
  const fast = report.engines.find((e) => e.engine === "fast-wasm")!;
  assert.ok(safe.usPerOp > 0 && fast.usPerOp > 0);
  assert.ok(fast.usPerOp < safe.usPerOp, `Expected fast-wasm (${fast.usPerOp}) < safe-wasm (${safe.usPerOp})`);

  const native = report.engines.find((e) => e.engine === "llvm-native");
  if (report.llvmAvailable) {
    assert.ok(native, "Expected llvm-native engine result when clang is available");
    assert.equal(native.parityOk, true);
    assert.ok(native.usPerOp < fast.usPerOp, `Expected llvm-native (${native.usPerOp}) < fast-wasm (${fast.usPerOp})`);
  }

  const formatted = formatBenchReport(report);
  assert.match(formatted, /Verin 3-Engine Benchmark: view encode/);
  assert.match(formatted, /Parity: PASS \(bit-for-bit identical\)/);
  assert.match(formatted, /safe-wasm/);
  assert.match(formatted, /fast-wasm/);
});

test("`verin bench` CLI works in both table and --json modes and supports --skip-native", () => {
  const jsonOut = execFileSync(
    process.execPath,
    [
      "src/cli.ts",
      "bench",
      "corpus/ports/c-pico-status.verin",
      "--args",
      '["HTTP/1.1 200 OK\\r\\nContent-Type: text/html\\r\\n\\r\\n"]',
      "--iters",
      "500",
      "--skip-native",
      "--json",
    ],
    { cwd: process.cwd(), encoding: "utf8" },
  );
  const parsed = JSON.parse(jsonOut);
  assert.equal(parsed.view, "status_code");
  assert.equal(parsed.expectedResult, 200);
  assert.equal(parsed.allParityOk, true);
  assert.equal(parsed.engines.length, 2);

  const tableOut = execFileSync(
    process.execPath,
    [
      "src/cli.ts",
      "bench",
      "corpus/ports/c-pico-status.verin",
      "--args",
      '["HTTP/1.1 200 OK\\r\\n\\r\\n"]',
      "--iters",
      "500",
      "--skip-native",
    ],
    { cwd: process.cwd(), encoding: "utf8" },
  );
  assert.match(tableOut, /Verin 3-Engine Benchmark: view status_code/);
  assert.match(tableOut, /safe-wasm/);
  assert.match(tableOut, /fast-wasm/);
});
