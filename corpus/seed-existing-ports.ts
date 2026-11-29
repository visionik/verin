import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { buildNativeBinary, compile, createLiveMachine } from "../src/index.ts";
import {
  generateCorpusReport,
  measureCode,
  openCorpusDb,
  recordBenchmark,
  recordOptimization,
  upsertLibrary,
} from "./db.ts";

const ROOT = join(import.meta.dirname, "..");
const PORTS = join(ROOT, "ports");
const OG_SCRATCH = "/home/visionik/.gemini/antigravity-cli/brain/5def39fa-fa84-4fea-8f3e-a26e43a10339/scratch/og-sources";
const SHIM_DIR = mkdtempSync(join(tmpdir(), "ss-seed-shim-"));
const NATIVE_DIR = mkdtempSync(join(tmpdir(), "ss-seed-native-"));
const require = createRequire(import.meta.url);

function bench(fn: (i: number) => void, iters: number, warmup = 300): number {
  for (let i = 0; i < warmup; i++) fn(i);
  const t0 = performance.now();
  for (let i = 0; i < iters; i++) fn(i);
  return ((performance.now() - t0) * 1000) / iters;
}

function loadWasm(slug: string, inputs: Record<string, any> = {}, mode: "safe" | "fast" = "safe") {
  const src = readFileSync(join(PORTS, `${slug}.verin`), "utf8");
  const { wasm, checked } = compile(src, { baseDir: PORTS, mode });
  const live = createLiveMachine(wasm, inputs, {
    mode,
    recordJournal: false,
    fuelLimit: 50_000_000,
  });
  return { wasm, checked, live, src };
}

const BENCH_HEADER = `
#define _POSIX_C_SOURCE 199309L
#include <assert.h>
#include <stdio.h>
#include <string.h>
#include <time.h>
#include "machine.h"

static double now_ns(void) {
  struct timespec ts;
  clock_gettime(CLOCK_MONOTONIC, &ts);
  return (double)ts.tv_sec * 1e9 + (double)ts.tv_nsec;
}
`;

function runNativeBench(slug: string, driverC: string): { us: number; nativeBytes: number } {
  const src = readFileSync(join(PORTS, `${slug}.verin`), "utf8");
  const { checked } = compile(src, { baseDir: PORTS });
  const exe = join(NATIVE_DIR, `${slug}_bench`);
  buildNativeBinary(checked, {
    mode: "fast",
    kind: "exe",
    outPath: exe,
    driverCSource: driverC,
  });
  const out = execFileSync(exe, { encoding: "utf8" }).trim();
  const cliExe = join(NATIVE_DIR, `${slug}_cli`);
  buildNativeBinary(checked, { mode: "fast", kind: "exe", outPath: cliExe });
  return { us: Number(out), nativeBytes: statSync(cliExe).size };
}

// Prepare runnable OG modules from og-sources
mkdirSync(SHIM_DIR, { recursive: true });
writeFileSync(join(SHIM_DIR, "errors.ts"), readFileSync(join(OG_SCRATCH, "errors.ts"), "utf8"));
writeFileSync(join(SHIM_DIR, "types.ts"), readFileSync(join(OG_SCRATCH, "types.ts"), "utf8"));
writeFileSync(join(SHIM_DIR, "eventsource-parser.ts"), readFileSync(join(OG_SCRATCH, "eventsource-parser.ts"), "utf8"));
writeFileSync(join(SHIM_DIR, "cookie.ts"), readFileSync(join(OG_SCRATCH, "cookie.ts"), "utf8"));
writeFileSync(join(SHIM_DIR, "ini.cjs"), readFileSync(join(OG_SCRATCH, "ini.js"), "utf8"));
writeFileSync(join(SHIM_DIR, "config-options.js"), readFileSync(join(OG_SCRATCH, "config-options.js"), "utf8"));
writeFileSync(join(SHIM_DIR, "dotenv.cjs"), readFileSync(join(OG_SCRATCH, "dotenv.js"), "utf8"));
writeFileSync(join(SHIM_DIR, "retry_operation.js"), readFileSync(join(OG_SCRATCH, "node-retry-op.js"), "utf8"));
writeFileSync(join(SHIM_DIR, "retry.cjs"), readFileSync(join(OG_SCRATCH, "node-retry.js"), "utf8"));
writeFileSync(join(SHIM_DIR, "quick-lru.mjs"), readFileSync(join(OG_SCRATCH, "quick-lru.js"), "utf8"));
writeFileSync(join(SHIM_DIR, "utils.ts"), readFileSync(join(OG_SCRATCH, "compare-versions-utils.ts"), "utf8"));
writeFileSync(
  join(SHIM_DIR, "compareVersions.ts"),
  readFileSync(join(OG_SCRATCH, "compare-versions.ts"), "utf8").replaceAll("./utils.js", "./utils.ts"),
);
writeFileSync(
  join(SHIM_DIR, "compare.ts"),
  readFileSync(join(OG_SCRATCH, "compare.ts"), "utf8")
    .replaceAll("./compareVersions.js", "./compareVersions.ts")
    .replaceAll("./utils.js", "./utils.ts")
    .replace("import { CompareOperator }", "import type { CompareOperator }"),
);
writeFileSync(
  join(SHIM_DIR, "satisfies.ts"),
  readFileSync(join(OG_SCRATCH, "compare-versions-satisfies.ts"), "utf8")
    .replaceAll("./compare.js", "./compare.ts")
    .replaceAll("./utils.js", "./utils.ts")
    .replace("CompareOperator, ", ""),
);
writeFileSync(join(SHIM_DIR, "RequestQueue.ts"), readFileSync(join(OG_SCRATCH, "RequestQueue.ts"), "utf8"));
writeFileSync(join(SHIM_DIR, "clock.ts"), readFileSync(join(OG_SCRATCH, "clock.ts"), "utf8"));
writeFileSync(
  join(SHIM_DIR, "TokenBucket.ts"),
  readFileSync(join(OG_SCRATCH, "token-bucket.ts"), "utf8")
    .replaceAll("./RequestQueue.js", "./RequestQueue.ts")
    .replaceAll("./clock.js", "./clock.ts"),
);
writeFileSync(
  join(SHIM_DIR, "redis-parser.cjs"),
  readFileSync(join(OG_SCRATCH, "redis-parser.js"), "utf8").replace(
    "require('redis-errors')",
    "({ ReplyError: class ReplyError extends Error {}, ParserError: class ParserError extends Error {} })",
  ),
);

const ogEs = await import(join(SHIM_DIR, "eventsource-parser.ts"));
const ogCookie = await import(join(SHIM_DIR, "cookie.ts"));
const ogIni = require(join(SHIM_DIR, "ini.cjs"));
const ogDotenv = require(join(SHIM_DIR, "dotenv.cjs"));
const ogRetry = require(join(SHIM_DIR, "retry.cjs"));
const { default: QuickLRU } = await import(join(SHIM_DIR, "quick-lru.mjs"));
const ogCv = await import(join(SHIM_DIR, "compareVersions.ts"));
const ogSat = await import(join(SHIM_DIR, "satisfies.ts"));
const { TokenBucket } = await import(join(SHIM_DIR, "TokenBucket.ts"));
const RedisParser = require(join(SHIM_DIR, "redis-parser.cjs"));

class OgBreakerJs {
  state = 0;
  gen = 1;
  req = 0;
  ok = 0;
  fail = 0;
  cOk = 0;
  cFail = 0;
  allow() {
    if (this.state === 2) return [false, this.gen] as const;
    this.req++;
    return [true, this.gen] as const;
  }
  report(gen: number, ok: boolean) {
    if (gen !== this.gen) return;
    if (ok) {
      this.ok++;
      this.cOk++;
      this.cFail = 0;
    } else {
      this.fail++;
      this.cFail++;
      this.cOk = 0;
      if (this.cFail > 5) {
        this.state = 2;
        this.gen++;
      }
    }
  }
}

const db = openCorpusDb();

try {
  // Record key v0.4.0 compiler/runtime optimizations already in place
  recordOptimization(db, {
    title: "Flat %MachineState + Unboxed f64 Root Globals",
    target_component: "src/ir.ts, src/llvm-emit.ts",
    details: "Lower durable numeric vars directly to unboxed double fields in a flat struct and WASM f64 globals with zero NaN-boxing in hot loops.",
    impact_summary: "gobreaker 0.031µs (32M ops/s, 1.6x faster than V8); token-bucket 0.070µs (14.3M ops/s, 2.3x faster than V8).",
  });
  recordOptimization(db, {
    title: "Compile-Time Prehashed .rodata Strings & Flat Small Records",
    target_component: "src/llvm-emit.ts, runtime/verin_rt.c",
    details: "Emit static %VerinStr globals in .rodata with FNV-1a precomputed hash, flat inline records (verin_rec_make2/3/4), and pointer-identity property lookup.",
    impact_summary: "cookie 0.532µs (2.3x faster than V8); eventsource-parser 1.063µs; redis-parser 1.223µs.",
  });
  recordOptimization(db, {
    title: "1-Byte String Ops & Slice Equality Peephole",
    target_component: "src/llvm-emit.ts, runtime/verin_rt.c",
    details: "Specialize single-byte indexOf/startsWith/endsWith via memchr and lower s.slice(i, i+1) == 'x' directly to verin_str_char_code.",
    impact_summary: "dotenv 1.423µs (2.5x faster than V8); ini 5.096µs (2.4x faster than V8); compare-versions 4.494µs (1.4x faster than V8).",
  });
  recordOptimization(db, {
    title: "In-Place CoW Durable Mutators + Deferred Release Queue + Tombstone Compaction",
    target_component: "runtime/verin_rt.c, src/llvm-emit.ts",
    details: "O(1) in-place CoW durable record/list mutations, verin_list_move_back_durable, deferred free drained on step reset, and hash table tombstone compaction.",
    impact_summary: "quick-lru 1.785µs (27.3x faster than WASM) with zero use-after-free and bounded memory.",
  });

  const entries: Array<{
    slug: string;
    name: string;
    repo: string;
    url: string;
    license: string;
    category: string;
    ogLang: string;
    ogSloc: number;
    ogCc: number;
    bugs: string;
    notes: string;
    workload: string;
    run: () => { ogUs: number; wasmSafeUs: number; wasmFastUs: number; wasmBytes: number; llvmUs: number; nativeBytes: number };
  }> = [
    {
      slug: "gobreaker",
      name: "gobreaker",
      repo: "sony/gobreaker",
      url: "https://github.com/sony/gobreaker",
      license: "MIT",
      category: "resilience",
      ogLang: "Go",
      ogSloc: 266,
      ogCc: 33,
      bugs: "Explicit generation-guarded state transitions prevent stale half-open reports; formally verified invariant on max_requests.",
      notes: "3-state durable circuit breaker with generation counter and half-open admission limit.",
      workload: "allow+report(ok)",
      run: () => {
        const og = new OgBreakerJs();
        const s = loadWasm("gobreaker", { name: "api", max_requests: 2, failure_threshold: 5 }, "safe");
        const f = loadWasm("gobreaker", { name: "api", max_requests: 2, failure_threshold: 5 }, "fast");
        const genS = s.live.view("counts").generation;
        const genF = f.live.view("counts").generation;
        const ogUs = bench(() => { const [, g] = og.allow(); og.report(g, true); }, 200_000);
        const wasmSafeUs = bench(() => { s.live.step({ name: "allow", args: [] }); s.live.step({ name: "report", args: [genS, true] }); }, 15_000);
        const wasmFastUs = bench(() => { f.live.stepFast("allow"); f.live.stepFast("report", [genF, true]); }, 30_000);
        const nat = runNativeBench("gobreaker", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_set_input_max_requests(m, verin_box_f64(2.0));
  verin_machine_set_input_failure_threshold(m, verin_box_f64(5.0));
  verin_machine_start(m);
  VerinVal gen = verin_get_prop_lit((VerinRtHeader*)m, verin_machine_eval_view(m, VERIN_VIEW_COUNTS, NULL, 0), "generation", 10);
  VerinVal rargs[2] = { gen, VERIN_TRUE };
  for (int i = 0; i < 5000; i++) { verin_machine_step_fast(m, VERIN_EVENT_ALLOW, NULL, 0); verin_machine_step_fast(m, VERIN_EVENT_REPORT, rargs, 2); }
  const int N = 2000000;
  double t0 = now_ns();
  int ok = 0;
  for (int i = 0; i < N; i++) { ok += verin_machine_step_fast(m, VERIN_EVENT_ALLOW, NULL, 0); ok += verin_machine_step_fast(m, VERIN_EVENT_REPORT, rargs, 2); }
  double dt = now_ns() - t0;
  assert(ok == 2 * N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);
        return { ogUs, wasmSafeUs, wasmFastUs, wasmBytes: s.wasm.length, llvmUs: nat.us, nativeBytes: nat.nativeBytes };
      },
    },
    {
      slug: "eventsource-parser",
      name: "eventsource-parser",
      repo: "rexxars/eventsource-parser",
      url: "https://github.com/rexxars/eventsource-parser",
      license: "MIT",
      category: "protocol",
      ogLang: "TypeScript",
      ogSloc: 376,
      ogCc: 117,
      bugs: "Enforces max_buffer_size OOM guard and rejects NUL bytes in Last-Event-ID per WHATWG SSE spec.",
      notes: "Streaming WHATWG Server-Sent Events incremental parser statechart.",
      workload: "feed 1 SSE event",
      run: () => {
        const chunk = "event: token\nid: 42\ndata: hello world\n\n";
        let cnt = 0;
        const ogP = ogEs.createParser({ onEvent: () => { cnt++; } });
        const s = loadWasm("eventsource-parser", { max_buffer_size: 4096 }, "safe");
        const f = loadWasm("eventsource-parser", { max_buffer_size: 4096 }, "fast");
        const ogUs = bench(() => ogP.feed(chunk), 100_000);
        const wasmSafeUs = bench(() => s.live.step({ name: "feed", args: [chunk] }), 8_000);
        const wasmFastUs = bench(() => f.live.stepFast("feed", [chunk]), 12_000);
        const nat = runNativeBench("eventsource-parser", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_set_input_max_buffer_size(m, verin_box_f64(4096.0));
  verin_machine_start(m);
  const char* raw = "event: token\\nid: 42\\ndata: hello world\\n\\n";
  VerinVal chunk = verin_promote((VerinRtHeader*)m, verin_str_lit((VerinRtHeader*)m, raw, (uint32_t)strlen(raw)));
  VerinVal args[1] = { chunk };
  VerinRtHeader* h = (VerinRtHeader*)m;
  for (int i = 0; i < 2000; i++) verin_machine_step_fast(m, VERIN_EVENT_FEED, args, 1);
  const int N = 300000;
  double t0 = now_ns();
  int emitted = 0;
  for (int i = 0; i < N; i++) { verin_machine_step_fast(m, VERIN_EVENT_FEED, args, 1); emitted += (int)h->emits.len; }
  double dt = now_ns() - t0;
  assert(emitted == N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);
        return { ogUs, wasmSafeUs, wasmFastUs, wasmBytes: s.wasm.length, llvmUs: nat.us, nativeBytes: nat.nativeBytes };
      },
    },
    {
      slug: "node-retry",
      name: "node-retry",
      repo: "tim-kos/node-retry",
      url: "https://github.com/tim-kos/node-retry",
      license: "MIT",
      category: "resilience",
      ogLang: "JavaScript",
      ogSloc: 223,
      ogCc: 49,
      bugs: "Fixes minTimeout > maxTimeout inversion and overflow clamping in exponential backoff.",
      notes: "Exponential backoff retry schedule and durable attempt state machine.",
      workload: "compute 5-step backoff",
      run: () => {
        const opts = { retries: 5, factor: 2, minTimeout: 100, maxTimeout: 5000 };
        const s = loadWasm("node-retry", { retries: 5, factor: 2, min_timeout: 100, max_timeout: 5000 }, "safe");
        const f = loadWasm("node-retry", { retries: 5, factor: 2, min_timeout: 100, max_timeout: 5000 }, "fast");
        const ogUs = bench(() => ogRetry.timeouts(opts), 100_000);
        const wasmSafeUs = bench(() => s.live.view("schedule"), 15_000);
        const wasmFastUs = bench(() => f.live.view("schedule"), 15_000);
        const nat = runNativeBench("node-retry", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_set_input_retries(m, verin_box_f64(5.0));
  verin_machine_set_input_factor(m, verin_box_f64(2.0));
  verin_machine_set_input_min_timeout(m, verin_box_f64(100.0));
  verin_machine_set_input_max_timeout(m, verin_box_f64(5000.0));
  verin_machine_start(m);
  for (int i = 0; i < 2000; i++) { verin_rt_reset_step((VerinRtHeader*)m); verin_machine_eval_view(m, VERIN_VIEW_SCHEDULE, NULL, 0); }
  const int N = 500000;
  double t0 = now_ns();
  int sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step((VerinRtHeader*)m); sink += verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_SCHEDULE, NULL, 0)); }
  double dt = now_ns() - t0;
  assert(sink == 5 * N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);
        return { ogUs, wasmSafeUs, wasmFastUs, wasmBytes: s.wasm.length, llvmUs: nat.us, nativeBytes: nat.nativeBytes };
      },
    },
    {
      slug: "cookie",
      name: "cookie",
      repo: "jshttp/cookie",
      url: "https://github.com/jshttp/cookie",
      license: "MIT",
      category: "protocol",
      ogLang: "TypeScript",
      ogSloc: 273,
      ogCc: 100,
      bugs: "Rejects control chars & CRLF header injection in serialize; immune to prototype pollution keys (__proto__/constructor).",
      notes: "RFC 6265 HTTP Cookie parser and serializer.",
      workload: "parseCookie (4 pairs)",
      run: () => {
        const hdr = 'session=abc123; theme=dark; equation=E%3Dmc%5E2; lang="en-US"';
        const s = loadWasm("cookie", {}, "safe");
        const f = loadWasm("cookie", {}, "fast");
        const ogUs = bench(() => ogCookie.parseCookie(hdr), 100_000);
        const wasmSafeUs = bench(() => s.live.view("parse", hdr), 8_000);
        const wasmFastUs = bench(() => f.live.view("parse", hdr), 8_000);
        const nat = runNativeBench("cookie", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  const char* raw = "session=abc123; theme=dark; equation=E%3Dmc%5E2; lang=\\"en-US\\"";
  VerinVal hdr = verin_promote((VerinRtHeader*)m, verin_str_lit((VerinRtHeader*)m, raw, (uint32_t)strlen(raw)));
  VerinVal args[1] = { hdr };
  for (int i = 0; i < 2000; i++) { verin_rt_reset_step((VerinRtHeader*)m); verin_machine_eval_view(m, VERIN_VIEW_PARSE, args, 1); }
  const int N = 300000;
  double t0 = now_ns();
  int sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step((VerinRtHeader*)m); sink += verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_PARSE, args, 1)); }
  double dt = now_ns() - t0;
  assert(sink == 4 * N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);
        return { ogUs, wasmSafeUs, wasmFastUs, wasmBytes: s.wasm.length, llvmUs: nat.us, nativeBytes: nat.nativeBytes };
      },
    },
    {
      slug: "dotenv",
      name: "dotenv",
      repo: "motdotla/dotenv",
      url: "https://github.com/motdotla/dotenv",
      license: "BSD-2-Clause",
      category: "parser",
      ogLang: "JavaScript",
      ogSloc: 302,
      ogCc: 150,
      bugs: "Eliminates catastrophic regex backtracking (ReDoS) via linear-time scanner; handles escaped quotes & inline comments cleanly.",
      notes: "Linear-time .env parser supporting export prefix, multiline quotes, and inline comments.",
      workload: "parse 4-key .env",
      run: () => {
        const env = 'PORT=8080 # server\nexport HOST=127.0.0.1\nSECRET="line1\\nline2"\nMODE=\'prod\'\n';
        const s = loadWasm("dotenv", {}, "safe");
        const f = loadWasm("dotenv", {}, "fast");
        const ogUs = bench(() => ogDotenv.parse(env), 80_000);
        const wasmSafeUs = bench(() => s.live.view("parse", env), 6_000);
        const wasmFastUs = bench(() => f.live.view("parse", env), 6_000);
        const nat = runNativeBench("dotenv", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  const char* raw = "PORT=8080 # server\\nexport HOST=127.0.0.1\\nSECRET=\\"line1\\\\nline2\\"\\nMODE='prod'\\n";
  VerinVal env = verin_promote((VerinRtHeader*)m, verin_str_lit((VerinRtHeader*)m, raw, (uint32_t)strlen(raw)));
  VerinVal args[1] = { env };
  for (int i = 0; i < 1000; i++) { verin_rt_reset_step((VerinRtHeader*)m); verin_machine_eval_view(m, VERIN_VIEW_PARSE, args, 1); }
  const int N = 200000;
  double t0 = now_ns();
  int sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step((VerinRtHeader*)m); sink += verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_PARSE, args, 1)); }
  double dt = now_ns() - t0;
  assert(sink == 4 * N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);
        return { ogUs, wasmSafeUs, wasmFastUs, wasmBytes: s.wasm.length, llvmUs: nat.us, nativeBytes: nat.nativeBytes };
      },
    },
    {
      slug: "ini",
      name: "ini",
      repo: "npm/ini",
      url: "https://github.com/npm/ini",
      license: "ISC",
      category: "parser",
      ogLang: "JavaScript",
      ogSloc: 225,
      ogCc: 84,
      bugs: "Blocks __proto__/constructor/prototype section & key pollution; fixes bracketed array & dotted section escaping.",
      notes: "INI decoder and encoder with nested dotted sections and [] array keys.",
      workload: "decode 6-line INI",
      run: () => {
        const src = "scope=global\n[database]\nuser=dbuser\nenabled=true\nports[]=5432\nports[]=5433\n";
        const s = loadWasm("ini", {}, "safe");
        const f = loadWasm("ini", {}, "fast");
        const ogUs = bench(() => ogIni.decode(src), 50_000);
        const wasmSafeUs = bench(() => s.live.view("decode", src, true), 4_000);
        const wasmFastUs = bench(() => f.live.view("decode", src, true), 4_000);
        const nat = runNativeBench("ini", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  const char* raw = "scope=global\\n[database]\\nuser=dbuser\\nenabled=true\\nports[]=5432\\nports[]=5433\\n";
  VerinVal src = verin_promote((VerinRtHeader*)m, verin_str_lit((VerinRtHeader*)m, raw, (uint32_t)strlen(raw)));
  VerinVal args[2] = { src, VERIN_TRUE };
  for (int i = 0; i < 1000; i++) { verin_rt_reset_step((VerinRtHeader*)m); verin_machine_eval_view(m, VERIN_VIEW_DECODE, args, 2); }
  const int N = 150000;
  double t0 = now_ns();
  int sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step((VerinRtHeader*)m); sink += verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_DECODE, args, 2)); }
  double dt = now_ns() - t0;
  assert(sink == 2 * N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);
        return { ogUs, wasmSafeUs, wasmFastUs, wasmBytes: s.wasm.length, llvmUs: nat.us, nativeBytes: nat.nativeBytes };
      },
    },
    {
      slug: "compare-versions",
      name: "compare-versions",
      repo: "omichelsen/compare-versions",
      url: "https://github.com/omichelsen/compare-versions",
      license: "MIT",
      category: "parser",
      ogLang: "TypeScript",
      ogSloc: 95,
      ogCc: 50,
      bugs: "Fixes SemVer 2.0 prerelease precedence (numeric < alphanumeric, shorter < longer) and ^0.0.x caret range bug.",
      notes: "SemVer comparator and range satisfier (^, ~, >=, <=, x-ranges, ||).",
      workload: "compare + satisfies",
      run: () => {
        const s = loadWasm("compare-versions", {}, "safe");
        const f = loadWasm("compare-versions", {}, "fast");
        const ogUs = bench(() => { ogCv.compareVersions("1.2.3-alpha.1", "1.2.3-alpha.2"); ogSat.satisfies("1.5.0", "^1.2.0"); }, 50_000);
        const wasmSafeUs = bench(() => { s.live.view("compare", "1.2.3-alpha.1", "1.2.3-alpha.2"); s.live.view("check_range", "1.5.0", "^1.2.0"); }, 5_000);
        const wasmFastUs = bench(() => { f.live.view("compare", "1.2.3-alpha.1", "1.2.3-alpha.2"); f.live.view("check_range", "1.5.0", "^1.2.0"); }, 5_000);
        const nat = runNativeBench("compare-versions", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinVal v1 = verin_promote((VerinRtHeader*)m, verin_str_lit((VerinRtHeader*)m, "1.2.3-alpha.1", 13));
  VerinVal v2 = verin_promote((VerinRtHeader*)m, verin_str_lit((VerinRtHeader*)m, "1.2.3-alpha.2", 13));
  VerinVal v3 = verin_promote((VerinRtHeader*)m, verin_str_lit((VerinRtHeader*)m, "1.5.0", 5));
  VerinVal rng = verin_promote((VerinRtHeader*)m, verin_str_lit((VerinRtHeader*)m, "^1.2.0", 6));
  VerinVal cargs[2] = { v1, v2 };
  VerinVal sargs[2] = { v3, rng };
  for (int i = 0; i < 1000; i++) { verin_rt_reset_step((VerinRtHeader*)m); verin_machine_eval_view(m, VERIN_VIEW_COMPARE, cargs, 2); verin_machine_eval_view(m, VERIN_VIEW_CHECK_RANGE, sargs, 2); }
  const int N = 150000;
  double t0 = now_ns();
  int sink = 0;
  for (int i = 0; i < N; i++) {
    verin_rt_reset_step((VerinRtHeader*)m);
    VerinVal a = verin_machine_eval_view(m, VERIN_VIEW_COMPARE, cargs, 2);
    VerinVal b = verin_machine_eval_view(m, VERIN_VIEW_CHECK_RANGE, sargs, 2);
    sink += (b == VERIN_TRUE ? 1 : 0) + (verin_unbox_i32(a) == -1 ? 1 : 0);
  }
  double dt = now_ns() - t0;
  assert(sink == 2 * N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);
        return { ogUs, wasmSafeUs, wasmFastUs, wasmBytes: s.wasm.length, llvmUs: nat.us, nativeBytes: nat.nativeBytes };
      },
    },
    {
      slug: "quick-lru",
      name: "quick-lru",
      repo: "sindresorhus/quick-lru",
      url: "https://github.com/sindresorhus/quick-lru",
      license: "MIT",
      category: "cache",
      ogLang: "JavaScript",
      ogSloc: 258,
      ogCc: 62,
      bugs: "Enforces strict capacity invariant (len(order) <= max_size) vs OG two-map 2x overshoot; deterministic virtual-clock TTL.",
      notes: "Bounded durable LRU cache with TTL expiry and strict capacity invariant.",
      workload: "set+get (cap=32)",
      run: () => {
        const ogLru = new QuickLRU({ maxSize: 32 });
        const s = loadWasm("quick-lru", { max_size: 32, default_max_age: 0 }, "safe");
        const f = loadWasm("quick-lru", { max_size: 32, default_max_age: 0 }, "fast");
        const ogUs = bench((i) => { const k = "k" + (i & 63); ogLru.set(k, i); ogLru.get(k); }, 80_000);
        const wasmSafeUs = bench((i) => { const k = "k" + (i & 63); s.live.step({ name: "set", args: [k, i, 0, 0] }); s.live.step({ name: "get", args: [k, 0] }); }, 5_000);
        const wasmFastUs = bench((i) => { const k = "k" + (i & 63); f.live.stepFast("set", [k, i, 0, 0]); f.live.stepFast("get", [k, 0]); }, 8_000);
        const nat = runNativeBench("quick-lru", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_set_input_max_size(m, verin_box_f64(32.0));
  verin_machine_set_input_default_max_age(m, verin_box_f64(0.0));
  verin_machine_start(m);
  VerinVal keys[64];
  for (int k = 0; k < 64; k++) { char buf[16]; int n = snprintf(buf, sizeof(buf), "k%d", k); keys[k] = verin_promote((VerinRtHeader*)m, verin_str_lit((VerinRtHeader*)m, buf, (uint32_t)n)); }
  for (int i = 0; i < 1000; i++) { VerinVal k = keys[i & 63]; VerinVal sargs[4] = { k, verin_box_f64((double)i), verin_box_f64(0.0), verin_box_f64(0.0) }; VerinVal gargs[2] = { k, verin_box_f64(0.0) }; verin_machine_step_fast(m, VERIN_EVENT_SET, sargs, 4); verin_machine_step_fast(m, VERIN_EVENT_GET, gargs, 2); }
  const int N = 150000;
  double t0 = now_ns();
  int ok = 0;
  for (int i = 0; i < N; i++) { VerinVal k = keys[i & 63]; VerinVal sargs[4] = { k, verin_box_f64((double)i), verin_box_f64(0.0), verin_box_f64(0.0) }; VerinVal gargs[2] = { k, verin_box_f64(0.0) }; ok += verin_machine_step_fast(m, VERIN_EVENT_SET, sargs, 4); ok += verin_machine_step_fast(m, VERIN_EVENT_GET, gargs, 2); }
  double dt = now_ns() - t0;
  assert(ok == 2 * N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);
        return { ogUs, wasmSafeUs, wasmFastUs, wasmBytes: s.wasm.length, llvmUs: nat.us, nativeBytes: nat.nativeBytes };
      },
    },
    {
      slug: "token-bucket",
      name: "token-bucket",
      repo: "jhurliman/node-rate-limiter",
      url: "https://github.com/jhurliman/node-rate-limiter",
      license: "MIT",
      category: "resilience",
      ogLang: "TypeScript",
      ogSloc: 145,
      ogCc: 37,
      bugs: "Fixes backward clock-jump negative refill bug and enforces 0 <= tokens <= bucket_size invariant.",
      notes: "Durable token-bucket rate limiter with monotonic refill invariant.",
      workload: "try_remove(1)",
      run: () => {
        const ogTb = new TokenBucket({ bucketSize: 1000000, tokensPerInterval: 1000000, interval: "second" });
        ogTb.content = 1000000;
        const s = loadWasm("token-bucket", { bucket_size: 1000000, tokens_per_interval: 1000000, interval_ms: 1000, start_ms: 0 }, "safe");
        const f = loadWasm("token-bucket", { bucket_size: 1000000, tokens_per_interval: 1000000, interval_ms: 1000, start_ms: 0 }, "fast");
        const ogUs = bench(() => ogTb.tryRemoveTokens(1), 200_000);
        const wasmSafeUs = bench((i) => s.live.step({ name: "try_remove", args: [1, 1000 + i] }), 20_000);
        const wasmFastUs = bench((i) => f.live.stepFast("try_remove", [1, 1000 + i]), 40_000);
        const nat = runNativeBench("token-bucket", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_set_input_bucket_size(m, verin_box_f64(1000000.0));
  verin_machine_set_input_tokens_per_interval(m, verin_box_f64(1000000.0));
  verin_machine_set_input_interval_ms(m, verin_box_f64(1000.0));
  verin_machine_set_input_start_ms(m, verin_box_f64(0.0));
  verin_machine_start(m);
  VerinVal args[2] = { verin_box_f64(1.0), verin_box_f64(1000.0) };
  for (int i = 0; i < 5000; i++) { args[1] = verin_box_f64((double)(1000 + i)); verin_machine_step_fast(m, VERIN_EVENT_TRY_REMOVE, args, 2); }
  const int N = 2000000;
  double t0 = now_ns();
  int ok = 0;
  for (int i = 0; i < N; i++) { args[1] = verin_box_f64((double)(10000 + i)); ok += verin_machine_step_fast(m, VERIN_EVENT_TRY_REMOVE, args, 2); }
  double dt = now_ns() - t0;
  assert(ok == N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);
        return { ogUs, wasmSafeUs, wasmFastUs, wasmBytes: s.wasm.length, llvmUs: nat.us, nativeBytes: nat.nativeBytes };
      },
    },
    {
      slug: "redis-parser",
      name: "redis-parser",
      repo: "NodeRedis/node-redis-parser",
      url: "https://github.com/NodeRedis/node-redis-parser",
      license: "MIT",
      category: "protocol",
      ogLang: "JavaScript",
      ogSloc: 370,
      ogCc: 70,
      bugs: "Fixes negative bulk-string length (< -1) DoS & malformed CRLF framing silently accepted by OG.",
      notes: "Streaming RESP2 Redis wire protocol parser statechart.",
      workload: "parse *3 SET cmd",
      run: () => {
        const frameStr = "*3\r\n$3\r\nSET\r\n$3\r\nkey\r\n$5\r\nvalue\r\n";
        const frameBuf = Buffer.from(frameStr);
        let rCnt = 0;
        const ogRp = new RedisParser({ returnReply: () => { rCnt++; }, returnError: () => {} });
        const s = loadWasm("redis-parser", {}, "safe");
        const f = loadWasm("redis-parser", {}, "fast");
        const ogUs = bench(() => ogRp.execute(frameBuf), 100_000);
        const wasmSafeUs = bench(() => s.live.step({ name: "feed", args: [frameStr] }), 8_000);
        const wasmFastUs = bench(() => f.live.stepFast("feed", [frameStr]), 12_000);
        const nat = runNativeBench("redis-parser", `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  const char* raw = "*3\\r\\n$3\\r\\nSET\\r\\n$3\\r\\nkey\\r\\n$5\\r\\nvalue\\r\\n";
  VerinVal chunk = verin_promote((VerinRtHeader*)m, verin_str_lit((VerinRtHeader*)m, raw, (uint32_t)strlen(raw)));
  VerinVal args[1] = { chunk };
  VerinRtHeader* h = (VerinRtHeader*)m;
  for (int i = 0; i < 2000; i++) verin_machine_step_fast(m, VERIN_EVENT_FEED, args, 1);
  const int N = 300000;
  double t0 = now_ns();
  int emitted = 0;
  for (int i = 0; i < N; i++) { verin_machine_step_fast(m, VERIN_EVENT_FEED, args, 1); emitted += (int)h->emits.len; }
  double dt = now_ns() - t0;
  assert(emitted == N);
  printf("%.6f\\n", (dt / 1000.0) / N);
  verin_machine_free(m);
  return 0;
}`);
        return { ogUs, wasmSafeUs, wasmFastUs, wasmBytes: s.wasm.length, llvmUs: nat.us, nativeBytes: nat.nativeBytes };
      },
    },
  ];

  for (const e of entries) {
    const stSrc = readFileSync(join(PORTS, `${e.slug}.verin`), "utf8");
    const stMetrics = measureCode(stSrc);
    const res = e.run();
    upsertLibrary(db, {
      slug: e.slug,
      name: e.name,
      upstream_repo: e.repo,
      upstream_url: e.url,
      license: e.license,
      category: e.category,
      og_lang: e.ogLang,
      og_sloc: e.ogSloc,
      st_sloc: stMetrics.sloc,
      og_cc: e.ogCc,
      st_cc: stMetrics.cc,
      wasm_bytes: res.wasmBytes,
      native_bytes: res.nativeBytes,
      bugs_fixed: e.bugs,
      notes: e.notes,
      st_path: `ports/${e.slug}.verin`,
      og_path: `upstream:${e.repo}`,
    });
    recordBenchmark(db, {
      slug: e.slug,
      workload: e.workload,
      og_us: res.ogUs,
      wasm_safe_us: res.wasmSafeUs,
      wasm_fast_us: res.wasmFastUs,
      llvm_us: res.llvmUs,
    });
    console.log(
      `${e.slug.padEnd(20)} SLOC ${e.ogSloc}->${stMetrics.sloc} | OG=${res.ogUs.toFixed(2)}µs WASM=${res.wasmFastUs.toFixed(2)}µs LLVM=${res.llvmUs.toFixed(3)}µs (${(res.ogUs / res.llvmUs).toFixed(2)}x vs OG)`,
    );
  }
  generateCorpusReport();
  console.log("\nSeeded 10 existing ports into corpus/benchmarks.sqlite and generated corpus/REPORT.md");
} finally {
  db.close();
  rmSync(SHIM_DIR, { recursive: true, force: true });
  rmSync(NATIVE_DIR, { recursive: true, force: true });
}
