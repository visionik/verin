import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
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
const TMP = mkdtempSync(join(tmpdir(), "verin-batch42-go-"));
const GO_BIN = process.env.GO_BIN || join(homedir(), ".local", "go", "bin", "go");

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

function bench(fn: () => unknown, iters = 10_000): number {
  const warmup = Math.min(300, Math.floor(iters / 10));
  for (let i = 0; i < warmup; i++) fn();
  const t0 = performance.now();
  for (let i = 0; i < iters; i++) fn();
  return ((performance.now() - t0) * 1000) / iters;
}

function runGoBench(slug: string, libFile: string, mainGo: string): { us: number; results: any[] } {
  const dir = join(TMP, `go_${slug}`);
  execFileSync("mkdir", ["-p", dir]);
  writeFileSync(join(dir, "go.mod"), `module bench\ngo 1.22\n`, "utf8");
  writeFileSync(join(dir, "lib.go"), readFileSync(libFile, "utf8"), "utf8");
  writeFileSync(join(dir, "main.go"), mainGo, "utf8");
  const bin = join(dir, "bench_bin");
  execFileSync(GO_BIN, ["build", "-o", bin, "."], { cwd: dir, encoding: "utf8" });
  const out = execFileSync(bin, { encoding: "utf8" }).trim();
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
  // === 1. go-backoff-exp ===
  {
    const ogPath = join(OG_DIR, "go-backoff-exp", "backoff.go");
    const ogSrc = readFileSync(ogPath, "utf8");
    const attempts = [0, 1, 2, 3, 5, 8, 12, 20];
    const goRes = runGoBench("backoff", ogPath, `package main
import ("encoding/json"; "fmt"; "time")
func main() {
  cases := []int{0, 1, 2, 3, 5, 8, 12, 20}
  res := make([]int64, len(cases))
  for i, a := range cases { res[i] = int64(NextBackOff(500.0, 60000.0, 1.5, a)) }
  var sink float64
  for i := 0; i < 5000; i++ { sink += NextBackOff(500.0, 60000.0, 1.5, 8) }
  const N = 2000000
  t0 := time.Now()
  for i := 0; i < N; i++ { sink += NextBackOff(500.0, 60000.0, 1.5, 8) }
  dt := time.Since(t0).Nanoseconds()
  if sink == 0 { panic("zero") }
  b, _ := json.Marshal(map[string]any{"us": float64(dt)/1000.0/float64(N), "results": res})
  fmt.Println(string(b))
}`);
    const s = loadWasm("go-backoff-exp", "safe");
    const f = loadWasm("go-backoff-exp", "fast");
    for (let i = 0; i < attempts.length; i++) {
      assert.equal(s.live.view("next_ms", 500.0, 60000.0, 1.5, attempts[i]), goRes.results[i]);
      assert.equal(f.live.view("next_ms", 500.0, 60000.0, 1.5, attempts[i]), goRes.results[i]);
    }
    const exp8 = goRes.results[5];
    const wasmSafeUs = bench(() => s.live.view("next_ms", 500.0, 60000.0, 1.5, 8), 8_000);
    const wasmFastUs = bench(() => f.live.view("next_ms", 500.0, 60000.0, 1.5, 8), 8_000);
    const nat = compileAndBenchNative("go-backoff-exp", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  VerinVal args[4] = { verin_box_f64(500.0), verin_box_f64(60000.0), verin_box_f64(1.5), verin_box_f64(8.0) };
  assert((int64_t)verin_unbox_f64(verin_machine_eval_view(m, VERIN_VIEW_NEXT_MS, args, 4)) == ${exp8});
  for (int i = 0; i < 5000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_NEXT_MS, args, 4); }
  const int N = 1000000;
  double t0 = now_ns();
  int64_t sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink += (int64_t)verin_unbox_f64(verin_machine_eval_view(m, VERIN_VIEW_NEXT_MS, args, 4)); }
  double dt = now_ns() - t0;
  assert(sink == (int64_t)N * ${exp8});
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);
    const ogM = measureCode(ogSrc);
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "go-backoff-exp",
      name: "go-backoff-exp",
      upstream_repo: "cenkalti/backoff",
      upstream_url: "https://github.com/cenkalti/backoff",
      license: "MIT",
      category: "resilience",
      og_lang: "Go",
      og_sloc: ogM.sloc, st_sloc: stM.sloc, og_cc: ogM.cc, st_cc: stM.cc,
      wasm_bytes: s.wasm.length, native_bytes: nat.nativeBytes,
      bugs_fixed: "Exact IEEE-754 exponential cap arithmetic matching Go cenkalti/backoff without overflow.",
      notes: "Go cenkalti/backoff exponential interval calculator benchmarked against compiled Go 1.24.",
      st_path: "corpus/ports/go-backoff-exp.verin",
      og_path: "corpus/og-sources/go-backoff-exp/backoff.go",
    });
    recordBenchmark(db, { slug: "go-backoff-exp", workload: "NextBackOff(attempt=8) vs Go 1.24", og_us: goRes.us, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`go-backoff-exp       SLOC ${ogM.sloc}->${stM.sloc} | Go=${goRes.us.toFixed(4)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(4)}µs (${(goRes.us / nat.us).toFixed(2)}x vs Go)`);
  }

  // === 2. go-filepath-clean ===
  {
    const ogPath = join(OG_DIR, "go-filepath-clean", "clean.go");
    const ogSrc = readFileSync(ogPath, "utf8");
    const cases = [
      "/a/b/../c/./d//e/..",
      "../../a/b/../c",
      "/../../../etc/passwd",
      "",
      "/",
      "a/b/c/../../..",
      "./a//b/./c/",
    ];
    const goRes = runGoBench("clean", ogPath, `package main
import ("encoding/json"; "fmt"; "time")
func main() {
  cases := []string{"/a/b/../c/./d//e/..", "../../a/b/../c", "/../../../etc/passwd", "", "/", "a/b/c/../../..", "./a//b/./c/"}
  res := make([]string, len(cases))
  for i, c := range cases { res[i] = CleanPath(c) }
  sample := cases[0]
  var sink int
  for i := 0; i < 2000; i++ { sink += len(CleanPath(sample)) }
  const N = 300000
  t0 := time.Now()
  for i := 0; i < N; i++ { sink += len(CleanPath(sample)) }
  dt := time.Since(t0).Nanoseconds()
  if sink == 0 { panic("zero") }
  b, _ := json.Marshal(map[string]any{"us": float64(dt)/1000.0/float64(N), "results": res})
  fmt.Println(string(b))
}`);
    const s = loadWasm("go-filepath-clean", "safe");
    const f = loadWasm("go-filepath-clean", "fast");
    for (let i = 0; i < cases.length; i++) {
      assert.equal(s.live.view("clean", cases[i]), goRes.results[i], `case ${i}`);
      assert.equal(f.live.view("clean", cases[i]), goRes.results[i], `fast case ${i}`);
    }
    const sample = cases[0];
    const expLen = goRes.results[0].length;
    const wasmSafeUs = bench(() => s.live.view("clean", sample), 5_000);
    const wasmFastUs = bench(() => f.live.view("clean", sample), 5_000);
    const nat = compileAndBenchNative("go-filepath-clean", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  VerinVal inp = verin_promote(h, verin_str_lit(h, ${JSON.stringify(sample)}, ${sample.length}));
  assert(verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_CLEAN, &inp, 1)) == ${expLen});
  for (int i = 0; i < 2000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_CLEAN, &inp, 1); }
  const int N = 200000;
  double t0 = now_ns();
  size_t sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink += verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_CLEAN, &inp, 1)); }
  double dt = now_ns() - t0;
  assert(sink == (size_t)N * ${expLen});
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);
    const ogM = measureCode(ogSrc);
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "go-filepath-clean",
      name: "go-filepath-clean",
      upstream_repo: "golang/go (src/path/path.go)",
      upstream_url: "https://github.com/golang/go/blob/master/src/path/path.go",
      license: "BSD-3-Clause",
      category: "paths",
      og_lang: "Go",
      og_sloc: ogM.sloc, st_sloc: stM.sloc, og_cc: ogM.cc, st_cc: stM.cc,
      wasm_bytes: s.wasm.length, native_bytes: nat.nativeBytes,
      bugs_fixed: "Exact Go path.Clean rooted vs relative dot-dot traversal semantics.",
      notes: "Go stdlib path.Clean lexical POSIX normalizer benchmarked against compiled Go 1.24.",
      st_path: "corpus/ports/go-filepath-clean.verin",
      og_path: "corpus/og-sources/go-filepath-clean/clean.go",
    });
    recordBenchmark(db, { slug: "go-filepath-clean", workload: "path.Clean('/a/b/../c/./d//e/..') vs Go 1.24", og_us: goRes.us, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`go-filepath-clean    SLOC ${ogM.sloc}->${stM.sloc} | Go=${goRes.us.toFixed(4)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(4)}µs (${(goRes.us / nat.us).toFixed(2)}x vs Go)`);
  }

  // === 3. go-strconv-atoi ===
  {
    const ogPath = join(OG_DIR, "go-strconv-atoi", "atoi.go");
    const ogSrc = readFileSync(ogPath, "utf8");
    const cases: Array<[string, number]> = [
      ["0xdead_beef", 0],
      ["-1_000_000", 0],
      ["0b1010_0101", 0],
      ["0o755", 0],
      ["+42", 10],
      ["zz", 36],
      ["12__34", 10],
      ["_123", 10],
      ["123_", 10],
      ["", 10],
    ];
    const goRes = runGoBench("atoi", ogPath, `package main
import ("encoding/json"; "fmt"; "time")
type C struct { s string; b int }
func main() {
  cases := []C{{"0xdead_beef",0},{"-1_000_000",0},{"0b1010_0101",0},{"0o755",0},{"+42",10},{"zz",36},{"12__34",10},{"_123",10},{"123_",10},{"",10}}
  res := make([]int64, len(cases))
  for i, c := range cases {
    v, ok := ParseIntBase(c.s, c.b)
    if !ok { res[i] = -999999999 } else { res[i] = v }
  }
  var sink int64
  for i := 0; i < 5000; i++ { v, _ := ParseIntBase("0xdead_beef", 0); sink += v }
  const N = 2000000
  t0 := time.Now()
  for i := 0; i < N; i++ { v, _ := ParseIntBase("0xdead_beef", 0); sink += v }
  dt := time.Since(t0).Nanoseconds()
  if sink == 0 { panic("zero") }
  b, _ := json.Marshal(map[string]any{"us": float64(dt)/1000.0/float64(N), "results": res})
  fmt.Println(string(b))
}`);
    const s = loadWasm("go-strconv-atoi", "safe");
    const f = loadWasm("go-strconv-atoi", "fast");
    for (let i = 0; i < cases.length; i++) {
      assert.equal(s.live.view("parse_int", cases[i][0], cases[i][1]), goRes.results[i], `case ${i}`);
      assert.equal(f.live.view("parse_int", cases[i][0], cases[i][1]), goRes.results[i], `fast case ${i}`);
    }
    const sample = "0xdead_beef";
    const expVal = goRes.results[0];
    const wasmSafeUs = bench(() => s.live.view("parse_int", sample, 0), 8_000);
    const wasmFastUs = bench(() => f.live.view("parse_int", sample, 0), 8_000);
    const nat = compileAndBenchNative("go-strconv-atoi", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  VerinVal args[2] = { verin_promote(h, verin_str_lit(h, ${JSON.stringify(sample)}, ${sample.length})), verin_box_f64(0.0) };
  assert((int64_t)verin_unbox_f64(verin_machine_eval_view(m, VERIN_VIEW_PARSE_INT, args, 2)) == ${expVal}LL);
  for (int i = 0; i < 5000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_PARSE_INT, args, 2); }
  const int N = 1000000;
  double t0 = now_ns();
  int64_t sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink ^= (int64_t)verin_unbox_f64(verin_machine_eval_view(m, VERIN_VIEW_PARSE_INT, args, 2)); }
  double dt = now_ns() - t0;
  assert(sink == 0);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);
    const ogM = measureCode(ogSrc);
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "go-strconv-atoi",
      name: "go-strconv-atoi",
      upstream_repo: "golang/go (src/strconv/atoi.go)",
      upstream_url: "https://github.com/golang/go/blob/master/src/strconv/atoi.go",
      license: "BSD-3-Clause",
      category: "parsing",
      og_lang: "Go",
      og_sloc: ogM.sloc, st_sloc: stM.sloc, og_cc: ogM.cc, st_cc: stM.cc,
      wasm_bytes: s.wasm.length, native_bytes: nat.nativeBytes,
      bugs_fixed: "Exact Go 1.13+ underscore separator validation (rejecting leading/trailing/double underscores) and 0x/0b/0o auto-base parsing.",
      notes: "Go stdlib strconv.ParseInt multi-base integer parser benchmarked against compiled Go 1.24.",
      st_path: "corpus/ports/go-strconv-atoi.verin",
      og_path: "corpus/og-sources/go-strconv-atoi/atoi.go",
    });
    recordBenchmark(db, { slug: "go-strconv-atoi", workload: "ParseInt('0xdead_beef', 0) vs Go 1.24", og_us: goRes.us, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`go-strconv-atoi      SLOC ${ogM.sloc}->${stM.sloc} | Go=${goRes.us.toFixed(4)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(4)}µs (${(goRes.us / nat.us).toFixed(2)}x vs Go)`);
  }

  // === 4. go-net-ip4 ===
  {
    const ogPath = join(OG_DIR, "go-net-ip4", "ip4.go");
    const ogSrc = readFileSync(ogPath, "utf8");
    const cases = [
      "192.168.1.42",
      "0.0.0.0",
      "255.255.255.255",
      "127.0.0.1",
      "0177.0.0.1", // CVE-2021-29923 octal leading zero -> MUST reject (-1)
      "192.168.01.1",
      "256.0.0.1",
      "1.2.3",
      "1.2.3.4.5",
      "1.2.3.a",
    ];
    const goRes = runGoBench("ip4", ogPath, `package main
import ("encoding/json"; "fmt"; "time")
func main() {
  cases := []string{"192.168.1.42","0.0.0.0","255.255.255.255","127.0.0.1","0177.0.0.1","192.168.01.1","256.0.0.1","1.2.3","1.2.3.4.5","1.2.3.a"}
  res := make([]int64, len(cases))
  for i, c := range cases { res[i] = ParseIPv4Strict(c) }
  var sink int64
  for i := 0; i < 5000; i++ { sink += ParseIPv4Strict("192.168.1.42") }
  const N = 2000000
  t0 := time.Now()
  for i := 0; i < N; i++ { sink += ParseIPv4Strict("192.168.1.42") }
  dt := time.Since(t0).Nanoseconds()
  if sink == 0 { panic("zero") }
  b, _ := json.Marshal(map[string]any{"us": float64(dt)/1000.0/float64(N), "results": res})
  fmt.Println(string(b))
}`);
    const s = loadWasm("go-net-ip4", "safe");
    const f = loadWasm("go-net-ip4", "fast");
    for (let i = 0; i < cases.length; i++) {
      assert.equal(s.live.view("parse4", cases[i]), goRes.results[i], `case ${i}`);
      assert.equal(f.live.view("parse4", cases[i]), goRes.results[i], `fast case ${i}`);
    }
    const sample = "192.168.1.42";
    const expIp = goRes.results[0];
    const wasmSafeUs = bench(() => s.live.view("parse4", sample), 8_000);
    const wasmFastUs = bench(() => f.live.view("parse4", sample), 8_000);
    const nat = compileAndBenchNative("go-net-ip4", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  VerinVal inp = verin_promote(h, verin_str_lit(h, ${JSON.stringify(sample)}, ${sample.length}));
  assert((int64_t)verin_unbox_f64(verin_machine_eval_view(m, VERIN_VIEW_PARSE4, &inp, 1)) == ${expIp}LL);
  for (int i = 0; i < 5000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_PARSE4, &inp, 1); }
  const int N = 1000000;
  double t0 = now_ns();
  int64_t sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink ^= (int64_t)verin_unbox_f64(verin_machine_eval_view(m, VERIN_VIEW_PARSE4, &inp, 1)); }
  double dt = now_ns() - t0;
  assert(sink == 0);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);
    const ogM = measureCode(ogSrc);
    const stM = measureCode(s.src);
    upsertLibrary(db, {
      slug: "go-net-ip4",
      name: "go-net-ip4",
      upstream_repo: "golang/go (src/net/netip)",
      upstream_url: "https://github.com/golang/go/blob/master/src/net/netip/netip.go",
      license: "BSD-3-Clause",
      category: "networking",
      og_lang: "Go",
      og_sloc: ogM.sloc, st_sloc: stM.sloc, og_cc: ogM.cc, st_cc: stM.cc,
      wasm_bytes: s.wasm.length, native_bytes: nat.nativeBytes,
      bugs_fixed: "Rejects octal leading-zero IPv4 SSRF bypasses (CVE-2021-29923) identically to Go net/netip.ParseAddr.",
      notes: "Go stdlib net/netip strict IPv4 parser benchmarked against compiled Go 1.24.",
      st_path: "corpus/ports/go-net-ip4.verin",
      og_path: "corpus/og-sources/go-net-ip4/ip4.go",
    });
    recordBenchmark(db, { slug: "go-net-ip4", workload: "ParseIPv4Strict('192.168.1.42') vs Go 1.24", og_us: goRes.us, wasm_safe_us: wasmSafeUs, wasm_fast_us: wasmFastUs, llvm_us: nat.us });
    console.log(`go-net-ip4           SLOC ${ogM.sloc}->${stM.sloc} | Go=${goRes.us.toFixed(4)}µs WASM=${wasmFastUs.toFixed(2)}µs LLVM=${nat.us.toFixed(4)}µs (${(goRes.us / nat.us).toFixed(2)}x vs Go)`);
  }

  generateCorpusReport();
  console.log("\nBatch 42 (4 Go libraries) COMPLETE!");
} finally {
  rmSync(TMP, { recursive: true, force: true });
}
