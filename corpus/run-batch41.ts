import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { buildNativeBinary, compile, createLiveMachine } from "../src/index.ts";
import {
  generateCorpusReport,
  measureCode,
  openCorpusDb,
  recordBenchmark,
  upsertLibrary,
} from "./db.ts";

const ST_DIR = join(import.meta.dirname, "ports");
const OG_DIR = join(import.meta.dirname, "og-sources");
const TMP = mkdtempSync(join(tmpdir(), "verin-batch41-py-"));

const BENCH_HEADER = `#include "machine.h"
#include <assert.h>
#include <stdio.h>
#include <string.h>
#include <time.h>
static inline double now_ns(void) {
  struct timespec ts;
  clock_gettime(CLOCK_MONOTONIC, &ts);
  return (double)ts.tv_sec * 1e9 + (double)ts.tv_nsec;
}
`;

function measurePy(src: string): { sloc: number; cc: number } {
  const lines = src.split(/\r?\n/).filter((l) => {
    const t = l.trim();
    return t.length > 0 && !t.startsWith("#");
  });
  const code = lines.join("\n");
  const matches = code.match(/\b(?:if|elif|for|while|except|and|or)\b/g);
  return { sloc: lines.length, cc: 1 + (matches ? matches.length : 0) };
}

function bench(fn: () => unknown, iters = 10_000): number {
  const warmup = Math.min(300, Math.floor(iters / 10));
  for (let i = 0; i < warmup; i++) fn();
  const t0 = performance.now();
  for (let i = 0; i < iters; i++) fn();
  return ((performance.now() - t0) * 1000) / iters;
}

function runPythonBench(script: string): { us: number; results: any[] } {
  const out = execFileSync("python3", ["-c", script], { encoding: "utf8" }).trim();
  return JSON.parse(out);
}

function compileAndBenchNative(slug: string, driverC: string): { us: number; nativeBytes: number } {
  const src = readFileSync(join(ST_DIR, `${slug}.verin`), "utf8");
  const { checked } = compile(src, { baseDir: ST_DIR });
  const exe = join(TMP, `${slug}_bench`);
  buildNativeBinary(checked, { mode: "fast", kind: "exe", outPath: exe, driverCSource: driverC });
  const out = execFileSync(exe, { encoding: "utf8" }).trim();
  const cli = join(TMP, `${slug}_cli`);
  buildNativeBinary(checked, { mode: "fast", kind: "exe", outPath: cli });
  return { us: Number(out), nativeBytes: statSync(cli).size };
}

function loadWasm(slug: string, mode: "safe" | "fast" = "safe") {
  const src = readFileSync(join(ST_DIR, `${slug}.verin`), "utf8");
  const { wasm } = compile(src, { baseDir: ST_DIR, mode });
  const live = createLiveMachine(wasm, {}, { mode, recordJournal: false, fuelLimit: 50_000_000 });
  return { wasm, live, src };
}

const db = openCorpusDb();

try {
  // === 1. py-humanize-ordinal ===
  {
    const ogPath = join(OG_DIR, "py-humanize-ordinal", "humanize.py");
    const ogSrc = readFileSync(ogPath, "utf8");
    const cases = [0, 1, 2, 3, 4, 11, 12, 13, 21, 22, 23, 111, 112, 113, 1001, -42, 1234567];
    const py = runPythonBench(`
import json, time, importlib.util
spec = importlib.util.spec_from_file_location("m", ${JSON.stringify(ogPath)})
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
cases = ${JSON.stringify(cases)}
res = [[m.ordinal(x), m.intcomma(x)] for x in cases]
for _ in range(2000): m.intcomma(1234567); m.ordinal(1234567)
N = 200000
t0 = time.perf_counter_ns()
for _ in range(N): m.intcomma(1234567)
dt = time.perf_counter_ns() - t0
print(json.dumps({"us": (dt / 1000.0) / N, "results": res}))
`);
    const s = loadWasm("py-humanize-ordinal", "safe");
    const f = loadWasm("py-humanize-ordinal", "fast");
    for (let i = 0; i < cases.length; i++) {
      assert.equal(s.live.view("format_ordinal", cases[i]), py.results[i][0]);
      assert.equal(s.live.view("format_comma", cases[i]), py.results[i][1]);
      assert.equal(f.live.view("format_comma", cases[i]), py.results[i][1]);
    }
    const wasmSafeUs = bench(() => s.live.view("format_comma", 1234567), 5_000);
    const wasmFastUs = bench(() => f.live.view("format_comma", 1234567), 5_000);
    const nat = compileAndBenchNative("py-humanize-ordinal", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  VerinVal arg = verin_box_f64(1234567.0);
  VerinVal r0 = verin_machine_eval_view(m, VERIN_VIEW_FORMAT_COMMA, &arg, 1);
  assert(verin_val_len(r0) == 9);
  for (int i = 0; i < 2000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_FORMAT_COMMA, &arg, 1); }
  const int N = 200000;
  double t0 = now_ns();
  size_t sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink += verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_FORMAT_COMMA, &arg, 1)); }
  double dt = now_ns() - t0;
  assert(sink == (size_t)N * 9);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);
    const ogM = measurePy(ogSrc);
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "py-humanize-ordinal",
      name: "py-humanize-ordinal",
      upstream_repo: "python-humanize/humanize",
      upstream_url: "https://github.com/python-humanize/humanize",
      license: "MIT",
      category: "formatting",
      og_lang: "Python",
      og_sloc: ogM.sloc, st_sloc: stM.sloc, og_cc: ogM.cc, st_cc: stM.cc,
      wasm_bytes: s.wasm.length, native_bytes: nat.nativeBytes,
      bugs_fixed: "Exact Python 3.14 parity on teen ordinals (11th-13th, 111th-113th), negative values, and thousands grouping.",
      notes: "Python humanize ordinal() and intcomma() integer formatters benchmarked against CPython 3.14.",
      st_path: "corpus/ports/py-humanize-ordinal.verin",
      og_path: "corpus/og-sources/py-humanize-ordinal/humanize.py",
    });
    recordBenchmark(db, { slug: "py-humanize-ordinal", workload: "intcomma(1234567) vs Python 3.14", og_us: py.us, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`py-humanize-ordinal  SLOC ${ogM.sloc}->${stM.sloc} | Py=${py.us.toFixed(3)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(py.us / nat.us).toFixed(1)}x vs Py)`);
  }

  // === 2. py-fnmatch-glob ===
  {
    const ogPath = join(OG_DIR, "py-fnmatch-glob", "fnmatch.py");
    const ogSrc = readFileSync(ogPath, "utf8");
    const cases: Array<[string, string]> = [
      ["report_2026_05.csv", "report_[0-9][0-9][0-9][0-9]_*.csv"],
      ["alpha.txt", "[!0-9]*.txt"],
      ["9alpha.txt", "[!0-9]*.txt"],
      ["src/app/main.verin", "src/*/main.?erin"],
      ["hello[world", "hello[*"],
      ["abcdef", "*c*f"],
      ["abcdeg", "*c*f"],
      ["", "*"],
      ["a", "?"],
      ["ab", "?"],
    ];
    const py = runPythonBench(`
import json, time, importlib.util
spec = importlib.util.spec_from_file_location("m", ${JSON.stringify(ogPath)})
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
cases = ${JSON.stringify(cases)}
res = [m.fnmatchcase(a, b) for a, b in cases]
s, p = "report_2026_05.csv", "report_[0-9][0-9][0-9][0-9]_*.csv"
for _ in range(1000): m.fnmatchcase(s, p)
N = 50000
t0 = time.perf_counter_ns()
for _ in range(N): m.fnmatchcase(s, p)
dt = time.perf_counter_ns() - t0
print(json.dumps({"us": (dt / 1000.0) / N, "results": res}))
`);
    const s = loadWasm("py-fnmatch-glob", "safe");
    const f = loadWasm("py-fnmatch-glob", "fast");
    for (let i = 0; i < cases.length; i++) {
      assert.equal(s.live.view("matches", cases[i][0], cases[i][1]), py.results[i], `case ${i}`);
      assert.equal(f.live.view("matches", cases[i][0], cases[i][1]), py.results[i], `fast case ${i}`);
    }
    const sampleN = "report_2026_05.csv";
    const sampleP = "report_[0-9][0-9][0-9][0-9]_*.csv";
    const wasmSafeUs = bench(() => s.live.view("matches", sampleN, sampleP), 5_000);
    const wasmFastUs = bench(() => f.live.view("matches", sampleN, sampleP), 5_000);
    const nat = compileAndBenchNative("py-fnmatch-glob", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  VerinVal args[2] = {
    verin_promote(h, verin_str_lit(h, ${JSON.stringify(sampleN)}, ${sampleN.length})),
    verin_promote(h, verin_str_lit(h, ${JSON.stringify(sampleP)}, ${sampleP.length}))
  };
  assert(verin_is_truthy(verin_machine_eval_view(m, VERIN_VIEW_MATCHES, args, 2)));
  for (int i = 0; i < 2000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_MATCHES, args, 2); }
  const int N = 200000;
  double t0 = now_ns();
  int sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink += verin_is_truthy(verin_machine_eval_view(m, VERIN_VIEW_MATCHES, args, 2)); }
  double dt = now_ns() - t0;
  assert(sink == N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);
    const ogM = measurePy(ogSrc);
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "py-fnmatch-glob",
      name: "py-fnmatch-glob",
      upstream_repo: "python/cpython (Lib/fnmatch.py)",
      upstream_url: "https://github.com/python/cpython/blob/main/Lib/fnmatch.py",
      license: "PSF-2.0",
      category: "matching",
      og_lang: "Python",
      og_sloc: ogM.sloc, st_sloc: stM.sloc, og_cc: ogM.cc, st_cc: stM.cc,
      wasm_bytes: s.wasm.length, native_bytes: nat.nativeBytes,
      bugs_fixed: "Zero-regex ReDoS-proof shell wildcard & char-class matcher with exact CPython fnmatchcase parity.",
      notes: "CPython Lib/fnmatch.py wildcard matcher supporting *, ?, [a-z], and [!0-9] benchmarked against Python 3.14.",
      st_path: "corpus/ports/py-fnmatch-glob.verin",
      og_path: "corpus/og-sources/py-fnmatch-glob/fnmatch.py",
    });
    recordBenchmark(db, { slug: "py-fnmatch-glob", workload: "fnmatchcase char-class glob vs Python 3.14", og_us: py.us, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`py-fnmatch-glob      SLOC ${ogM.sloc}->${stM.sloc} | Py=${py.us.toFixed(3)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(py.us / nat.us).toFixed(1)}x vs Py)`);
  }

  // === 3. py-textwrap-dedent ===
  {
    const ogPath = join(OG_DIR, "py-textwrap-dedent", "textwrap.py");
    const ogSrc = readFileSync(ogPath, "utf8");
    const sample = "    def greet(name):\n        if name:\n            return f'hi {name}'\n    \n        return 'hi'\n";
    const cases = [
      sample,
      "  a\n    b\n  c",
      "\t\thello\n\t\t  world\n\n\t\tend",
      "no indent\n  indented",
      "   \n   ",
    ];
    const py = runPythonBench(`
import json, time, importlib.util
spec = importlib.util.spec_from_file_location("m", ${JSON.stringify(ogPath)})
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
cases = ${JSON.stringify(cases)}
res = [m.dedent(c) for c in cases]
s = cases[0]
for _ in range(1000): m.dedent(s)
N = 80000
t0 = time.perf_counter_ns()
for _ in range(N): m.dedent(s)
dt = time.perf_counter_ns() - t0
print(json.dumps({"us": (dt / 1000.0) / N, "results": res}))
`);
    const s = loadWasm("py-textwrap-dedent", "safe");
    const f = loadWasm("py-textwrap-dedent", "fast");
    for (let i = 0; i < cases.length; i++) {
      assert.equal(s.live.view("run_dedent", cases[i]), py.results[i], `case ${i}`);
      assert.equal(f.live.view("run_dedent", cases[i]), py.results[i], `fast case ${i}`);
    }
    const expectedLen = py.results[0].length;
    const wasmSafeUs = bench(() => s.live.view("run_dedent", sample), 5_000);
    const wasmFastUs = bench(() => f.live.view("run_dedent", sample), 5_000);
    const nat = compileAndBenchNative("py-textwrap-dedent", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  VerinVal inp = verin_promote(h, verin_str_lit(h, ${JSON.stringify(sample)}, ${sample.length}));
  VerinVal r0 = verin_machine_eval_view(m, VERIN_VIEW_RUN_DEDENT, &inp, 1);
  assert(verin_val_len(r0) == ${expectedLen});
  for (int i = 0; i < 1000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_RUN_DEDENT, &inp, 1); }
  const int N = 100000;
  double t0 = now_ns();
  size_t sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink += verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_RUN_DEDENT, &inp, 1)); }
  double dt = now_ns() - t0;
  assert(sink == (size_t)N * ${expectedLen});
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);
    const ogM = measurePy(ogSrc);
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "py-textwrap-dedent",
      name: "py-textwrap-dedent",
      upstream_repo: "python/cpython (Lib/textwrap.py)",
      upstream_url: "https://github.com/python/cpython/blob/main/Lib/textwrap.py",
      license: "PSF-2.0",
      category: "text",
      og_lang: "Python",
      og_sloc: ogM.sloc, st_sloc: stM.sloc, og_cc: ogM.cc, st_cc: stM.cc,
      wasm_bytes: s.wasm.length, native_bytes: nat.nativeBytes,
      bugs_fixed: "Exact common-margin computation for mixed tabs/spaces and whitespace-only line normalization.",
      notes: "CPython Lib/textwrap.py dedent() common-indentation stripper benchmarked against Python 3.14.",
      st_path: "corpus/ports/py-textwrap-dedent.verin",
      og_path: "corpus/og-sources/py-textwrap-dedent/textwrap.py",
    });
    recordBenchmark(db, { slug: "py-textwrap-dedent", workload: "dedent(5-line Python block) vs Python 3.14", og_us: py.us, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`py-textwrap-dedent   SLOC ${ogM.sloc}->${stM.sloc} | Py=${py.us.toFixed(3)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(py.us / nat.us).toFixed(1)}x vs Py)`);
  }

  // === 4. py-shlex-split ===
  {
    const ogPath = join(OG_DIR, "py-shlex-split", "shlex.py");
    const ogSrc = readFileSync(ogPath, "utf8");
    const sample = `git commit -m "fix: handle \\"quoted\\" args" --author='Viz <v@pobox.com>' foo\\ bar`;
    const cases = [
      sample,
      `echo hello world`,
      `foo"bar baz"'qux'`,
      `a   b\tc`,
      ``,
    ];
    const py = runPythonBench(`
import json, time, importlib.util
spec = importlib.util.spec_from_file_location("m", ${JSON.stringify(ogPath)})
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
cases = ${JSON.stringify(cases)}
res = ["\\x1f".join(m.shlex_split(c)) for c in cases]
s = cases[0]
for _ in range(1000): m.shlex_split(s)
N = 40000
t0 = time.perf_counter_ns()
for _ in range(N): m.shlex_split(s)
dt = time.perf_counter_ns() - t0
print(json.dumps({"us": (dt / 1000.0) / N, "results": res}))
`);
    const s = loadWasm("py-shlex-split", "safe");
    const f = loadWasm("py-shlex-split", "fast");
    for (let i = 0; i < cases.length; i++) {
      assert.equal(s.live.view("split_joined", cases[i]), py.results[i], `case ${i}`);
      assert.equal(f.live.view("split_joined", cases[i]), py.results[i], `fast case ${i}`);
    }
    const expectedLen = py.results[0].length;
    const wasmSafeUs = bench(() => s.live.view("split_joined", sample), 4_000);
    const wasmFastUs = bench(() => f.live.view("split_joined", sample), 4_000);
    const nat = compileAndBenchNative("py-shlex-split", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  VerinVal inp = verin_promote(h, verin_str_lit(h, ${JSON.stringify(sample)}, ${sample.length}));
  VerinVal r0 = verin_machine_eval_view(m, VERIN_VIEW_SPLIT_JOINED, &inp, 1);
  assert(verin_val_len(r0) == ${expectedLen});
  for (int i = 0; i < 1000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_SPLIT_JOINED, &inp, 1); }
  const int N = 80000;
  double t0 = now_ns();
  size_t sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink += verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_SPLIT_JOINED, &inp, 1)); }
  double dt = now_ns() - t0;
  assert(sink == (size_t)N * ${expectedLen});
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);
    const ogM = measurePy(ogSrc);
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "py-shlex-split",
      name: "py-shlex-split",
      upstream_repo: "python/cpython (Lib/shlex.py)",
      upstream_url: "https://github.com/python/cpython/blob/main/Lib/shlex.py",
      license: "PSF-2.0",
      category: "parsing",
      og_lang: "Python",
      og_sloc: ogM.sloc, st_sloc: stM.sloc, og_cc: ogM.cc, st_cc: stM.cc,
      wasm_bytes: s.wasm.length, native_bytes: nat.nativeBytes,
      bugs_fixed: "Exact POSIX quote concatenation, double-quote escape rules, and single-quote literal preservation.",
      notes: "CPython Lib/shlex.py POSIX shell lexical splitter benchmarked against Python 3.14.",
      st_path: "corpus/ports/py-shlex-split.verin",
      og_path: "corpus/og-sources/py-shlex-split/shlex.py",
    });
    recordBenchmark(db, { slug: "py-shlex-split", workload: "shlex.split(git commit cmdline) vs Python 3.14", og_us: py.us, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`py-shlex-split       SLOC ${ogM.sloc}->${stM.sloc} | Py=${py.us.toFixed(3)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(3)}µs (${(py.us / nat.us).toFixed(1)}x vs Py)`);
  }

  generateCorpusReport();
  console.log("\nBatch 41 (4 Python libraries) COMPLETE!");
} finally {
  rmSync(TMP, { recursive: true, force: true });
}
