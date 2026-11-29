import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { check } from "./checker.ts";
import { createLiveMachine } from "./host.ts";
import { resolveProgramImports } from "./modules.ts";
import { buildNativeBinary, detectLlvmToolchain } from "./native-build.ts";
import { parse } from "./parser.ts";
import { emitWasm } from "./wasm-emit.ts";
import { emitWasmRt } from "./wasm-rt-emit.ts";

export interface BenchOptions {
  baseDir?: string;
  view?: string;
  args?: unknown[];
  iters?: number;
  skipNative?: boolean;
  lto?: "off" | "thin" | "full";
}

export interface EngineBenchMetric {
  engine: "safe-wasm" | "fast-wasm" | "llvm-native";
  usPerOp: number;
  opsPerSec: number;
  iters: number;
  artifactBytes: number;
  parityOk: boolean;
  compileMs: number;
  result?: unknown;
}

export interface BenchReport {
  view: string;
  args: unknown[];
  expectedResult: unknown;
  allParityOk: boolean;
  engines: EngineBenchMetric[];
  llvmAvailable: boolean;
}

function escapeCString(s: string): string {
  let out = "";
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code === 0x5c) out += "\\\\";
    else if (code === 0x22) out += '\\"';
    else if (code === 0x0a) out += "\\n";
    else if (code === 0x0d) out += "\\r";
    else if (code === 0x09) out += "\\t";
    else if (code < 0x20 || code >= 0x7f) out += `\\x${code.toString(16).padStart(2, "0")}`;
    else out += s[i];
  }
  return out;
}

function toCUpperSym(name: string): string {
  return name.replace(/[^a-zA-Z0-9_]/g, "_").toUpperCase();
}

function emitCArgInit(arg: unknown, idx: number): string {
  if (arg === null || arg === undefined) {
    return `  argv[${idx}] = VERIN_NULL;`;
  }
  if (typeof arg === "boolean") {
    return `  argv[${idx}] = ${arg ? "VERIN_TRUE" : "VERIN_FALSE"};`;
  }
  if (typeof arg === "number") {
    return `  argv[${idx}] = verin_box_f64(${Number.isFinite(arg) ? String(arg) : "0.0"});`;
  }
  if (typeof arg === "string") {
    const bytes = Buffer.from(arg, "utf8");
    const esc = escapeCString(arg);
    return `  argv[${idx}] = verin_promote(h, verin_str_lit(h, "${esc}", ${bytes.length}u));`;
  }
  const json = JSON.stringify(arg);
  const bytes = Buffer.from(json, "utf8");
  const esc = escapeCString(json);
  return `  argv[${idx}] = verin_promote(h, verin_json_decode(h, verin_str_lit(h, "${esc}", ${bytes.length}u)));`;
}

function timeWasmView(
  live: ReturnType<typeof createLiveMachine>,
  view: string,
  args: unknown[],
  explicitIters?: number,
): { usPerOp: number; iters: number; result: unknown } {
  const result = live.view(view, ...args);
  const warmStart = performance.now();
  let warmCalls = 0;
  while (warmCalls < 2000 && performance.now() - warmStart < 35) {
    live.view(view, ...args);
    warmCalls++;
  }
  const approxUs = ((performance.now() - warmStart) * 1000) / Math.max(1, warmCalls);
  const iters =
    explicitIters ??
    Math.max(500, Math.min(200_000, Math.ceil(25_000 / Math.max(approxUs, 0.25))));
  const samples: number[] = [];
  for (let s = 0; s < 3; s++) {
    const t0 = performance.now();
    for (let i = 0; i < iters; i++) live.view(view, ...args);
    samples.push(((performance.now() - t0) * 1000) / iters);
  }
  samples.sort((a, b) => a - b);
  return { usPerOp: samples[1], iters, result };
}

export function benchmarkVerin(source: string, options: BenchOptions = {}): BenchReport {
  const tSafe0 = performance.now();
  const ast = resolveProgramImports(parse(source), { baseDir: options.baseDir });
  const checked = check(ast);
  const errs = checked.diagnostics.filter((d) => d.severity === "error");
  if (errs.length > 0) {
    throw new Error(errs.map((d) => d.message).join("\n"));
  }
  const safeWasm = emitWasm(checked, { mode: "safe" });
  const safeCompileMs = performance.now() - tSafe0;

  const views = checked.manifest.views ?? [];
  if (views.length === 0) {
    throw new Error("No `view` declarations found in this Verin file. Add a `view` to benchmark.");
  }
  const viewName = options.view ?? views[0].name;
  const viewMeta = views.find((v) => v.name === viewName);
  if (!viewMeta) {
    throw new Error(
      `View '${viewName}' not found. Available views: ${views.map((v) => v.name).join(", ")}`,
    );
  }
  const args = options.args ?? [];

  const safeLive = createLiveMachine(safeWasm, {}, { mode: "safe", recordJournal: false, fuelLimit: 50_000_000 });
  const safeRun = timeWasmView(safeLive, viewName, args, options.iters);
  const expectedJson = canonicalJson(safeRun.result);

  const engines: EngineBenchMetric[] = [
    {
      engine: "safe-wasm",
      usPerOp: safeRun.usPerOp,
      opsPerSec: 1_000_000 / Math.max(safeRun.usPerOp, 1e-9),
      iters: safeRun.iters,
      artifactBytes: safeWasm.length,
      parityOk: true,
      compileMs: safeCompileMs,
      result: safeRun.result,
    },
  ];

  // Fast i64 WASM (wasm-rt when eligible, else legacy fast mode)
  const tFast0 = performance.now();
  let fastWasm: Uint8Array;
  try {
    fastWasm = emitWasmRt(checked, { mode: "fast" }).wasm;
  } catch {
    fastWasm = emitWasm(checked, { mode: "fast" });
  }
  const fastCompileMs = performance.now() - tFast0;
  const fastLive = createLiveMachine(fastWasm, {}, { mode: "fast", recordJournal: false, fuelLimit: 50_000_000 });
  const fastRun = timeWasmView(fastLive, viewName, args, options.iters);
  engines.push({
    engine: "fast-wasm",
    usPerOp: fastRun.usPerOp,
    opsPerSec: 1_000_000 / Math.max(fastRun.usPerOp, 1e-9),
    iters: fastRun.iters,
    artifactBytes: fastWasm.length,
    parityOk: canonicalJson(fastRun.result) === expectedJson,
    compileMs: fastCompileMs,
    result: fastRun.result,
  });

  // LLVM Native (clang + Full-LTO)
  const tc = detectLlvmToolchain();
  const llvmAvailable = tc.available;
  if (!options.skipNative && llvmAvailable) {
    const tmp = mkdtempSync(join(tmpdir(), "verin-bench-"));
    try {
      const viewConst = `VERIN_VIEW_${toCUpperSym(viewName)}`;
      const argc = args.length;
      const argInits = args.map((a, i) => emitCArgInit(a, i)).join("\n");
      const nativeIters = options.iters ?? 200_000;
      const driverC = `
#include <stdio.h>
#include <stdint.h>
#include <string.h>
#include <time.h>
#include "verin_rt.h"
#include "machine.h"

static double now_ns(void) {
  struct timespec ts;
  clock_gettime(CLOCK_MONOTONIC, &ts);
  return (double)ts.tv_sec * 1e9 + (double)ts.tv_nsec;
}

int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  VerinVal argv[${Math.max(1, argc)}];
${argInits}
  VerinVal first = verin_machine_eval_view(m, ${viewConst}, argv, ${argc});
  VerinVal jv = verin_json_encode(h, first);
  const VerinStr* js = (const VerinStr*)(uintptr_t)(jv & VERIN_PTR_MASK);
  printf("RESULT:%.*s\\n", (int)js->len, js->ptr);
  verin_rt_reset_step(h);

  for (int i = 0; i < 2000; i++) {
    verin_rt_reset_step(h);
    verin_machine_eval_view(m, ${viewConst}, argv, ${argc});
  }
  double t_cal0 = now_ns();
  int cal_n = 2000;
  for (int i = 0; i < cal_n; i++) {
    verin_rt_reset_step(h);
    verin_machine_eval_view(m, ${viewConst}, argv, ${argc});
  }
  double approx_us = ((now_ns() - t_cal0) / 1000.0) / cal_n;
  int N = ${options.iters ? String(nativeIters) : "200000"};
  ${options.iters ? "" : "if (approx_us > 0.05) { int target = (int)(30000.0 / approx_us); if (target < 2000) target = 2000; if (target > 1000000) target = 1000000; N = target; } else { N = 1000000; }"}

  volatile uint64_t sink = 0;
  for (int s = 0; s < 3; s++) {
    double t0 = now_ns();
    for (int i = 0; i < N; i++) {
      verin_rt_reset_step(h);
      sink += (uint64_t)verin_machine_eval_view(m, ${viewConst}, argv, ${argc});
    }
    double dt = now_ns() - t0;
    printf("SAMPLE:%.6f:%d\\n", (dt / 1000.0) / N, N);
  }
  (void)sink;
  verin_machine_free(m);
  return 0;
}
`;
      const exePath = join(tmp, "verin_bench_bin");
      const tLlvm0 = performance.now();
      buildNativeBinary(checked, {
        mode: "fast",
        profile: "release",
        lto: options.lto ?? "full",
        kind: "exe",
        outPath: exePath,
        driverCSource: driverC,
      });
      const llvmCompileMs = performance.now() - tLlvm0;
      const binBytes = statSync(exePath).size;
      const out = execFileSync(exePath, { encoding: "utf8" });
      let nativeResultJson = "null";
      const samples: number[] = [];
      let actualIters = nativeIters;
      for (const line of out.split(/\r?\n/)) {
        if (line.startsWith("RESULT:")) nativeResultJson = line.slice(7);
        else if (line.startsWith("SAMPLE:")) {
          const [, usStr, nStr] = line.split(":");
          samples.push(Number(usStr));
          actualIters = Number(nStr);
        }
      }
      samples.sort((a, b) => a - b);
      const medUs = samples[Math.floor(samples.length / 2)] ?? 0;
      let parsedNative: unknown = nativeResultJson;
      try {
        parsedNative = JSON.parse(nativeResultJson);
      } catch {
        // leave string
      }
      engines.push({
        engine: "llvm-native",
        usPerOp: medUs,
        opsPerSec: 1_000_000 / Math.max(medUs, 1e-9),
        iters: actualIters,
        artifactBytes: binBytes,
        parityOk: canonicalJson(parsedNative) === expectedJson,
        compileMs: llvmCompileMs,
        result: parsedNative,
      });
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  return {
    view: viewName,
    args,
    expectedResult: safeRun.result,
    allParityOk: engines.every((e) => e.parityOk),
    engines,
    llvmAvailable,
  };
}

function canonicalJson(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return "[" + v.map(canonicalJson).join(",") + "]";
  const keys = Object.keys(v as Record<string, unknown>).sort();
  return "{" + keys.map((k) => JSON.stringify(k) + ":" + canonicalJson((v as Record<string, unknown>)[k])).join(",") + "}";
}

function fmtOps(ops: number): string {
  if (ops >= 1e6) return `${(ops / 1e6).toFixed(2)}M/s`;
  if (ops >= 1e3) return `${(ops / 1e3).toFixed(1)}K/s`;
  return `${ops.toFixed(0)}/s`;
}

function fmtBytes(b: number): string {
  if (b >= 1024 * 1024) return `${(b / (1024 * 1024)).toFixed(2)} MB`;
  if (b >= 1024) return `${(b / 1024).toFixed(1)} KB`;
  return `${b} B`;
}

export function formatBenchReport(report: BenchReport): string {
  const safeUs = report.engines[0]?.usPerOp ?? 1;
  const lines: string[] = [];
  const argPreview = JSON.stringify(report.args);
  const resPreview = JSON.stringify(report.expectedResult);
  lines.push(`Verin 3-Engine Benchmark: view ${report.view}(${argPreview.slice(1, -1)})`);
  lines.push(`Result: ${resPreview.length > 90 ? resPreview.slice(0, 87) + "..." : resPreview}  |  Parity: ${report.allParityOk ? "PASS (bit-for-bit identical)" : "MISMATCH"}`);
  lines.push("");
  lines.push(
    `${"Engine".padEnd(14)} ${"Latency".padStart(11)} ${"Throughput".padStart(12)} ${"vs Safe".padStart(9)} ${"Artifact".padStart(10)} ${"Parity".padStart(8)}`,
  );
  lines.push("-".repeat(69));
  for (const e of report.engines) {
    const sp = safeUs / Math.max(e.usPerOp, 1e-9);
    const lat = e.usPerOp < 1 ? `${(e.usPerOp * 1000).toFixed(1)} ns` : `${e.usPerOp.toFixed(3)} us`;
    lines.push(
      `${e.engine.padEnd(14)} ${lat.padStart(11)} ${fmtOps(e.opsPerSec).padStart(12)} ${(sp.toFixed(2) + "x").padStart(9)} ${fmtBytes(e.artifactBytes).padStart(10)} ${(e.parityOk ? "OK" : "FAIL").padStart(8)}`,
    );
  }
  if (!report.llvmAvailable) {
    lines.push("");
    lines.push("(LLVM Native skipped: clang not found on PATH)");
  }
  return lines.join("\n") + "\n";
}
