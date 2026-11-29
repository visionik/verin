#!/usr/bin/env node
/**
 * `@deft/accretive` Compiler Optimization Benchmark Harness on the 16 Polyglot Libraries
 * (4 Python, 4 Go, 4 Rust, 4 C).
 *
 * Usage:
 *   node corpus/accretive-bench.ts --save /tmp/opt-baseline.json
 *   VERIN_OPT_BETS=+math_bitwise_i32_fusion node corpus/accretive-bench.ts --compare /tmp/opt-baseline.json --bet math_bitwise_i32_fusion
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { cpus, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { performance } from "node:perf_hooks";
import { buildNativeBinary, compile, createLiveMachine, emitLlvm } from "../src/index.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const ST_DIR = join(HERE, "ports");

async function loadAccretive(): Promise<any> {
  const candidate =
    process.env.ACCRETIVE_PATH ||
    resolve(HERE, "..", "..", "deftco", "accretive", "src", "index.ts");
  if (!existsSync(candidate)) throw new Error(`@deft/accretive not found at ${candidate}`);
  return import(pathToFileURL(candidate).href);
}

export async function createCompilerBetConfig(wasmOnly = false) {
  const acc = await loadAccretive();
  const economics = acc.defineEconomics({
    version: "1.0",
    guardrailMode: "non-inferiority",
    guardrails: {
      parityPct: {
        direction: "higher",
        maxRegression: 0,
        unit: "%",
        description: "Exact functional parity across all 16 polyglot test suites",
      },
    },
    objectives: wasmOnly
      ? {
          wasmFastUs: {
            direction: "lower",
            primary: true,
            unit: "µs",
            description: "Sandboxed i64 WASM runtime per call",
          },
          irLines: {
            direction: "lower",
            unit: "bytes",
            description: "Generated WASM binary footprint",
          },
        }
      : {
          llvmUs: {
            direction: "lower",
            primary: true,
            unit: "µs",
            description: "LLVM Full-LTO native runtime per call across 16 polyglot libraries",
          },
          wasmFastUs: {
            direction: "lower",
            unit: "µs",
            description: "Sandboxed i64 WASM runtime per call",
          },
          irLines: {
            direction: "lower",
            unit: "lines",
            description: "Generated LLVM IR instruction/line footprint",
          },
        },
    minSamples: 12,
    alpha: 0.05,
  });

  const bets = acc.defineBets({
    math_bitwise_i32_fusion: {
      status: "bet",
      default: false,
      hypothesis:
        "Routing math.bxor/band/bor/bshl/bshr/imul/uadd/rotl through tryEmitBitwiseCallI32 eliminates redundant uitofp/fptosi double round-trips inside bitwise expressions.",
      metric: "llvmUs, irLines",
    },
    auto_infer_u32_locals: {
      status: "bet",
      default: false,
      hypothesis:
        "Automatically promoting pure bitwise locals (crc, v0..v3, m, b) to native i32 SSA allocas eliminates double<->i32 conversions across loop iterations.",
      metric: "llvmUs, irLines",
    },
    chained_str_append: {
      status: "accretive",
      default: true,
      hypothesis:
        "Flattening chained `out = out + a + b + ...` into sequential verin_str_append_local calls and lowering 1-byte `s.slice(i, i+1)` appends into verin_str_append_byte removes O(N) intermediate VerinStr allocations.",
      metric: "llvmUs, irLines",
    },
    hoist_str_param_ptr_len: {
      status: "accretive",
      default: true,
      hypothesis:
        "Hoisting `(ptr, len, isStr)` once on function entry for non-reassigned `: str` params (and single-assignment string-literal locals) eliminates repeated NaN-box tag checks and struct reloads inside byte loops.",
      metric: "llvmUs, irLines",
    },
    i64_fn_abi: {
      status: "accretive",
      default: true,
      hypothesis:
        "Passing and returning `: int` params/returns as native `i64` in internal `fastcc` functions eliminates call-boundary `sitofp`/`fptosi` conversions and unlocks pure integer arithmetic inside helpers.",
      metric: "llvmUs, irLines",
    },
    str_fn_abi: {
      status: "accretive",
      default: true,
      hypothesis:
        "Passing `(val, dp, len, isStr)` in registers for non-reassigned `: str` params on internal `fastcc` functions lets LLVM constant-fold string literal arguments (e.g., `match_at(s, i, \"ERROR\")`) into fixed-width comparisons.",
      metric: "llvmUs, irLines",
    },
    hoist_const_inner_fuel: {
      status: "accretive",
      default: true,
      hypothesis:
        "Folding unconditional constant-trip inner range loops (`0..8`, `0..4`, `0..2`) into the enclosing loop's single upfront fuel deduction removes hot `m->fuel` memory writes and enables full LLVM unrolling.",
      metric: "llvmUs, irLines",
    },
    inline_str_starts_ends_const: {
      status: "accretive",
      default: true,
      hypothesis:
        "Inlining constant ASCII `.starts(...)` and `.ends(...)` checks (len 1..16) on entry-hoisted strings removes runtime calls on parsers (`c-pico-status` -25.7%).",
      metric: "llvmUs",
    },
    inline_const_str_eq: {
      status: "accretive",
      default: true,
      hypothesis:
        "Inlining short constant ASCII string equality (`==` / `!=`, len 0..8) eliminates `verin_val_eq_i32` calls (`go-filepath-clean` -24.4%).",
      metric: "llvmUs",
    },
    list_pop_and_split_len: {
      status: "accretive",
      default: true,
      hypothesis:
        "Lowering `xs = xs.slice(0, xs.len - 1)` to O(1) CoW `verin_list_pop_local`, `s.split(byte)` to `verin_str_split_byte`, and `s.split(byte).len` to zero-alloc `verin_str_split_byte_len` eliminates list copies (`go-filepath-clean` -18.4%; combined -30.4%, beating Go 1.24).",
      metric: "llvmUs",
    },
    str_append_slice_and_noop: {
      status: "accretive",
      default: true,
      hypothesis:
        "Lowering `out = out + s.slice(a, b)` directly to `verin_str_append_slice` and skipping `out = out + \"\"` removes intermediate VerinStr allocations (`py-textwrap-dedent` -15.7%, `py-humanize-ordinal` -9.6%).",
      metric: "llvmUs",
    },
    const_list_rodata: {
      status: "accretive",
      default: true,
      hypothesis:
        "Hoisting immutable constant literal int/str lists (`[1000, 900, ...]`, `[\"M\", \"CM\", ...]`) inside functions to module-level `.rodata` arrays eliminates per-call list heap allocation and push loops (`roman-numerals` 6.25x faster).",
      metric: "llvmUs",
    },
    coerce_hoisted_str_entry: {
      status: "accretive",
      default: true,
      hypothesis:
        "Coercing non-string values once on entry in `emitHoistStrValue` guarantees `isStrReg = true` across the entire function, eliminating all cold `verin_val_len`/`verin_str_char_code` calls and unlocking LLVM loop bounds-check elimination (`c-pico-status` -27.7%, `py-fnmatch-glob` -23.7%, `go-strconv-atoi` -22.2%, `go-net-ip4` -18.6%).",
      metric: "llvmUs, irLines",
    },
    auto_infer_i1_locals: {
      status: "accretive",
      default: true,
      hypothesis:
        "Automatically inferring pure boolean locals (`closed`, `inTok`, `hasMargin`, `rooted`) as native `i1` allocas eliminates `verin_is_truthy` calls and NaN-box boolean tagging inside hot loops.",
      metric: "llvmUs, irLines",
    },
    coalesce_str_append_bytes: {
      status: "accretive",
      default: true,
      hypothesis:
        "Coalescing 2-3 consecutive single-byte appends in `chained_str_append` into `verin_str_append_bytes2`/`bytes3` cuts builder header checks and length/NUL writes (`rs-percent-encode` -14.1%).",
      metric: "llvmUs, irLines",
    },
    wasm_math_bitwise_i32: {
      status: "accretive",
      default: true,
      hypothesis:
        "Routing math.bxor/band/bor/bshl/bshr/imul/uadd/rotl/rotr/bnot through tryEmitI32Call in wasm-rt-emit.ts removes redundant f64<->i32 conversions inside bitwise expressions.",
      metric: "wasmFastUs",
    },
    wasm_auto_u32_i64_locals: {
      status: "accretive",
      default: true,
      hypothesis:
        "Auto-inferring pure bitwise locals as native WASM i32 (`u32`) and pure integer counters/indices as native WASM i64 (`i64`) eliminates f64 conversions and uses native integer ops & comparisons in loops.",
      metric: "wasmFastUs",
    },
    wasm_chained_str_append: {
      status: "accretive",
      default: true,
      hypothesis:
        "Flattening chained `out = out + a + b + ...` and lowering 1-byte `s.slice(i, i + 1)` and 1-byte ASCII literals to `verin_str_append_byte` eliminates per-byte VerinStr heap allocations in WASM.",
      metric: "wasmFastUs",
    },
    wasm_hoist_str_params: {
      status: "accretive",
      default: true,
      hypothesis:
        "Hoisting `(dp, len, isStr)` once on function entry for non-reassigned `: str` params and single-assignment string-literal locals eliminates per-iteration i64 tag checks and struct loads in WASM byte loops.",
      metric: "wasmFastUs",
    },
    wasm_hoist_const_inner_fuel: {
      status: "accretive",
      default: true,
      hypothesis:
        "Folding unconditional constant-trip inner range loops (`0..8`, `0..4`, `0..2`) into the enclosing loop's single fuel deduction removes inner-loop linear-memory fuel updates in WASM.",
      metric: "wasmFastUs",
    },
    wasm_i64_fn_abi: {
      status: "accretive",
      default: true,
      hypothesis:
        "Passing and returning `: int` params/returns as native WASM `i64` in internal user functions eliminates call-boundary `f64<->i64` conversions.",
      metric: "wasmFastUs",
    },
  });

  return { acc, economics, bets };
}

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

interface PolySpec {
  slug: string;
  lang: "Python" | "Go" | "Rust" | "C";
  view: string;
  args: any[];
  expect: any;
  wasmIters: number;
  driverBody: string;
}

const SPECS: PolySpec[] = [
  {
    slug: "py-humanize-ordinal",
    lang: "Python",
    view: "format_comma",
    args: [1234567],
    expect: "1,234,567",
    wasmIters: 4000,
    driverBody: `
  VerinVal arg = verin_box_f64(1234567.0);
  assert(verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_FORMAT_COMMA, &arg, 1)) == 9);
  for (int i = 0; i < 3000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_FORMAT_COMMA, &arg, 1); }
  const int N = 300000; double t0 = now_ns(); size_t sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink += verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_FORMAT_COMMA, &arg, 1)); }
  double dt = now_ns() - t0; assert(sink == (size_t)N * 9); printf("%.6f\\n", (dt / 1000.0) / N);`,
  },
  {
    slug: "py-fnmatch-glob",
    lang: "Python",
    view: "matches",
    args: ["report_2026_05.csv", "report_[0-9][0-9][0-9][0-9]_*.csv"],
    expect: true,
    wasmIters: 4000,
    driverBody: `
  VerinVal args[2] = { verin_promote(h, verin_str_lit(h, "report_2026_05.csv", 18)), verin_promote(h, verin_str_lit(h, "report_[0-9][0-9][0-9][0-9]_*.csv", 33)) };
  assert(verin_is_truthy(verin_machine_eval_view(m, VERIN_VIEW_MATCHES, args, 2)));
  for (int i = 0; i < 3000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_MATCHES, args, 2); }
  const int N = 300000; double t0 = now_ns(); int sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink += verin_is_truthy(verin_machine_eval_view(m, VERIN_VIEW_MATCHES, args, 2)); }
  double dt = now_ns() - t0; assert(sink == N); printf("%.6f\\n", (dt / 1000.0) / N);`,
  },
  {
    slug: "py-textwrap-dedent",
    lang: "Python",
    view: "run_dedent",
    args: ["    def greet(name):\n        if name:\n            return f'hi {name}'\n    \n        return 'hi'\n"],
    expect: "def greet(name):\n    if name:\n        return f'hi {name}'\n\n    return 'hi'\n",
    wasmIters: 3000,
    driverBody: `
  const char *s = "    def greet(name):\\n        if name:\\n            return f'hi {name}'\\n    \\n        return 'hi'\\n";
  VerinVal inp = verin_promote(h, verin_str_lit(h, s, (uint32_t)strlen(s)));
  assert(verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_RUN_DEDENT, &inp, 1)) == 75);
  for (int i = 0; i < 2000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_RUN_DEDENT, &inp, 1); }
  const int N = 150000; double t0 = now_ns(); size_t sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink += verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_RUN_DEDENT, &inp, 1)); }
  double dt = now_ns() - t0; assert(sink == (size_t)N * 75); printf("%.6f\\n", (dt / 1000.0) / N);`,
  },
  {
    slug: "py-shlex-split",
    lang: "Python",
    view: "split_joined",
    args: [`git commit -m "fix: handle \\"quoted\\" args" --author='Viz <v@pobox.com>' foo\\ bar`],
    expect: `git\x1fcommit\x1f-m\x1ffix: handle "quoted" args\x1f--author=Viz <v@pobox.com>\x1ffoo bar`,
    wasmIters: 3000,
    driverBody: `
  const char *s = ${JSON.stringify(`git commit -m "fix: handle \\"quoted\\" args" --author='Viz <v@pobox.com>' foo\\ bar`)};
  const size_t expLen = ${`git\x1fcommit\x1f-m\x1ffix: handle "quoted" args\x1f--author=Viz <v@pobox.com>\x1ffoo bar`.length};
  VerinVal inp = verin_promote(h, verin_str_lit(h, s, (uint32_t)strlen(s)));
  assert(verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_SPLIT_JOINED, &inp, 1)) == expLen);
  for (int i = 0; i < 2000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_SPLIT_JOINED, &inp, 1); }
  const int N = 150000; double t0 = now_ns(); size_t sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink += verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_SPLIT_JOINED, &inp, 1)); }
  double dt = now_ns() - t0; assert(sink == (size_t)N * expLen); printf("%.6f\\n", (dt / 1000.0) / N);`,
  },
  {
    slug: "go-backoff-exp",
    lang: "Go",
    view: "next_ms",
    args: [500.0, 60000.0, 1.5, 8],
    expect: 12814,
    wasmIters: 5000,
    driverBody: `
  VerinVal args[4] = { verin_box_f64(500.0), verin_box_f64(60000.0), verin_box_f64(1.5), verin_box_f64(8.0) };
  assert((int64_t)verin_unbox_f64(verin_machine_eval_view(m, VERIN_VIEW_NEXT_MS, args, 4)) == 12814);
  for (int i = 0; i < 5000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_NEXT_MS, args, 4); }
  const int N = 1000000; double t0 = now_ns(); int64_t sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink += (int64_t)verin_unbox_f64(verin_machine_eval_view(m, VERIN_VIEW_NEXT_MS, args, 4)); }
  double dt = now_ns() - t0; assert(sink == (int64_t)N * 12814); printf("%.6f\\n", (dt / 1000.0) / N);`,
  },
  {
    slug: "go-filepath-clean",
    lang: "Go",
    view: "clean",
    args: ["/a/b/../c/./d//e/.."],
    expect: "/a/c/d",
    wasmIters: 4000,
    driverBody: `
  VerinVal inp = verin_promote(h, verin_str_lit(h, "/a/b/../c/./d//e/..", 19));
  assert(verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_CLEAN, &inp, 1)) == 6);
  for (int i = 0; i < 2000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_CLEAN, &inp, 1); }
  const int N = 200000; double t0 = now_ns(); size_t sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink += verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_CLEAN, &inp, 1)); }
  double dt = now_ns() - t0; assert(sink == (size_t)N * 6); printf("%.6f\\n", (dt / 1000.0) / N);`,
  },
  {
    slug: "go-strconv-atoi",
    lang: "Go",
    view: "parse_int",
    args: ["0xdead_beef", 0],
    expect: 0xdeadbeef,
    wasmIters: 5000,
    driverBody: `
  VerinVal args[2] = { verin_promote(h, verin_str_lit(h, "0xdead_beef", 11)), verin_box_f64(0.0) };
  assert((int64_t)verin_unbox_f64(verin_machine_eval_view(m, VERIN_VIEW_PARSE_INT, args, 2)) == 3735928559LL);
  for (int i = 0; i < 5000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_PARSE_INT, args, 2); }
  const int N = 1000000; double t0 = now_ns(); int64_t sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink ^= (int64_t)verin_unbox_f64(verin_machine_eval_view(m, VERIN_VIEW_PARSE_INT, args, 2)); }
  double dt = now_ns() - t0; assert(sink == 0); printf("%.6f\\n", (dt / 1000.0) / N);`,
  },
  {
    slug: "go-net-ip4",
    lang: "Go",
    view: "parse4",
    args: ["192.168.1.42"],
    expect: 3232235818,
    wasmIters: 5000,
    driverBody: `
  VerinVal inp = verin_promote(h, verin_str_lit(h, "192.168.1.42", 12));
  assert((int64_t)verin_unbox_f64(verin_machine_eval_view(m, VERIN_VIEW_PARSE4, &inp, 1)) == 3232235818LL);
  for (int i = 0; i < 5000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_PARSE4, &inp, 1); }
  const int N = 1000000; double t0 = now_ns(); int64_t sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink ^= (int64_t)verin_unbox_f64(verin_machine_eval_view(m, VERIN_VIEW_PARSE4, &inp, 1)); }
  double dt = now_ns() - t0; assert(sink == 0); printf("%.6f\\n", (dt / 1000.0) / N);`,
  },
  {
    slug: "rs-percent-encode",
    lang: "Rust",
    view: "encode",
    args: ["hello world/foo?a=1&b=2+3%20~test_1.0"],
    expect: "hello%20world%2Ffoo%3Fa%3D1%26b%3D2%2B3%2520~test_1.0",
    wasmIters: 4000,
    driverBody: `
  const char *s = "hello world/foo?a=1&b=2+3%20~test_1.0";
  VerinVal inp = verin_promote(h, verin_str_lit(h, s, 37));
  assert(verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_ENCODE, &inp, 1)) == 53);
  for (int i = 0; i < 3000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_ENCODE, &inp, 1); }
  const int N = 300000; double t0 = now_ns(); size_t sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink += verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_ENCODE, &inp, 1)); }
  double dt = now_ns() - t0; assert(sink == (size_t)N * 53); printf("%.6f\\n", (dt / 1000.0) / N);`,
  },
  {
    slug: "rs-zigzag-varint",
    lang: "Rust",
    view: "enc_hex",
    args: [-100000],
    expect: "bf9a0c",
    wasmIters: 5000,
    driverBody: `
  VerinVal arg = verin_box_f64(-100000.0);
  assert(verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_ENC_HEX, &arg, 1)) == 6);
  for (int i = 0; i < 3000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_ENC_HEX, &arg, 1); }
  const int N = 400000; double t0 = now_ns(); size_t sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink += verin_val_len(verin_machine_eval_view(m, VERIN_VIEW_ENC_HEX, &arg, 1)); }
  double dt = now_ns() - t0; assert(sink == (size_t)N * 6); printf("%.6f\\n", (dt / 1000.0) / N);`,
  },
  {
    slug: "rs-aho-find",
    lang: "Rust",
    view: "count",
    args: ["INFO boot ok; WARN retry; ERROR db conn TIMEOUT; INFO ok; FATAL kernel PANIC; auth DENIED; INFO done"],
    expect: 5,
    wasmIters: 4000,
    driverBody: `
  const char *s = "INFO boot ok; WARN retry; ERROR db conn TIMEOUT; INFO ok; FATAL kernel PANIC; auth DENIED; INFO done";
  VerinVal inp = verin_promote(h, verin_str_lit(h, s, (uint32_t)strlen(s)));
  assert((int)verin_unbox_f64(verin_machine_eval_view(m, VERIN_VIEW_COUNT, &inp, 1)) == 5);
  for (int i = 0; i < 5000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_COUNT, &inp, 1); }
  const int N = 500000; double t0 = now_ns(); int64_t sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink += (int64_t)verin_unbox_f64(verin_machine_eval_view(m, VERIN_VIEW_COUNT, &inp, 1)); }
  double dt = now_ns() - t0; assert(sink == (int64_t)N * 5); printf("%.6f\\n", (dt / 1000.0) / N);`,
  },
  {
    slug: "rs-crc32c-castagnoli",
    lang: "Rust",
    view: "checksum",
    args: ["The quick brown fox jumps over the lazy dog"],
    expect: 0x22620404,
    wasmIters: 4000,
    driverBody: `
  const char *s = "The quick brown fox jumps over the lazy dog";
  VerinVal inp = verin_promote(h, verin_str_lit(h, s, 43));
  assert((uint32_t)verin_unbox_f64(verin_machine_eval_view(m, VERIN_VIEW_CHECKSUM, &inp, 1)) == 0x22620404u);
  for (int i = 0; i < 3000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_CHECKSUM, &inp, 1); }
  const int N = 400000; double t0 = now_ns(); uint32_t sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink ^= (uint32_t)verin_unbox_f64(verin_machine_eval_view(m, VERIN_VIEW_CHECKSUM, &inp, 1)); }
  double dt = now_ns() - t0; assert(sink == 0u); printf("%.6f\\n", (dt / 1000.0) / N);`,
  },
  {
    slug: "c-jsmn-tokens",
    lang: "C",
    view: "count_tokens",
    args: [`{"id":42,"ok":true,"tags":["wasm","llvm","z3"],"meta":{"ver":"0.4.1","esc":"a\\"b"}}`],
    expect: 16,
    wasmIters: 4000,
    driverBody: `
  const char *s = "{\\"id\\":42,\\"ok\\":true,\\"tags\\":[\\"wasm\\",\\"llvm\\",\\"z3\\"],\\"meta\\":{\\"ver\\":\\"0.4.1\\",\\"esc\\":\\"a\\\\\\"b\\"}}";
  VerinVal inp = verin_promote(h, verin_str_lit(h, s, (uint32_t)strlen(s)));
  assert((int)verin_unbox_f64(verin_machine_eval_view(m, VERIN_VIEW_COUNT_TOKENS, &inp, 1)) == 16);
  for (int i = 0; i < 5000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_COUNT_TOKENS, &inp, 1); }
  const int N = 500000; double t0 = now_ns(); int64_t sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink += (int64_t)verin_unbox_f64(verin_machine_eval_view(m, VERIN_VIEW_COUNT_TOKENS, &inp, 1)); }
  double dt = now_ns() - t0; assert(sink == (int64_t)N * 16); printf("%.6f\\n", (dt / 1000.0) / N);`,
  },
  {
    slug: "c-utf8-dfa",
    lang: "C",
    view: "validate_hex",
    args: ["48656c6c6f20c3a920e282ac20f09f9a8020566572696e"],
    expect: true,
    wasmIters: 4000,
    driverBody: `
  const char *s = "48656c6c6f20c3a920e282ac20f09f9a8020566572696e";
  VerinVal inp = verin_promote(h, verin_str_lit(h, s, 46));
  assert(verin_is_truthy(verin_machine_eval_view(m, VERIN_VIEW_VALIDATE_HEX, &inp, 1)));
  for (int i = 0; i < 5000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_VALIDATE_HEX, &inp, 1); }
  const int N = 500000; double t0 = now_ns(); int sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink += verin_is_truthy(verin_machine_eval_view(m, VERIN_VIEW_VALIDATE_HEX, &inp, 1)); }
  double dt = now_ns() - t0; assert(sink == N); printf("%.6f\\n", (dt / 1000.0) / N);`,
  },
  {
    slug: "c-siphash24",
    lang: "C",
    view: "hash32",
    args: ["The quick brown fox jumps over the lazy dog", 0x03020100, 0x07060504],
    expect: 952079018,
    wasmIters: 4000,
    driverBody: `
  const char *s = "The quick brown fox jumps over the lazy dog";
  VerinVal args[3] = { verin_promote(h, verin_str_lit(h, s, 43)), verin_box_f64((double)0x03020100u), verin_box_f64((double)0x07060504u) };
  assert((uint32_t)verin_unbox_f64(verin_machine_eval_view(m, VERIN_VIEW_HASH32, args, 3)) == 952079018u);
  for (int i = 0; i < 5000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_HASH32, args, 3); }
  const int N = 500000; double t0 = now_ns(); uint32_t sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink ^= (uint32_t)verin_unbox_f64(verin_machine_eval_view(m, VERIN_VIEW_HASH32, args, 3)); }
  double dt = now_ns() - t0; assert(sink == 0u); printf("%.6f\\n", (dt / 1000.0) / N);`,
  },
  {
    slug: "c-pico-status",
    lang: "C",
    view: "status_code",
    args: ["HTTP/1.1 200 OK\r\nContent-Type: text/html\r\n\r\n"],
    expect: 200,
    wasmIters: 5000,
    driverBody: `
  const char *s = "HTTP/1.1 200 OK\\r\\nContent-Type: text/html\\r\\n\\r\\n";
  VerinVal inp = verin_promote(h, verin_str_lit(h, s, (uint32_t)strlen(s)));
  assert((int)verin_unbox_f64(verin_machine_eval_view(m, VERIN_VIEW_STATUS_CODE, &inp, 1)) == 200);
  for (int i = 0; i < 5000; i++) { verin_rt_reset_step(h); verin_machine_eval_view(m, VERIN_VIEW_STATUS_CODE, &inp, 1); }
  const int N = 1000000; double t0 = now_ns(); int64_t sink = 0;
  for (int i = 0; i < N; i++) { verin_rt_reset_step(h); sink += (int64_t)verin_unbox_f64(verin_machine_eval_view(m, VERIN_VIEW_STATUS_CODE, &inp, 1)); }
  double dt = now_ns() - t0; assert(sink == (int64_t)N * 200); printf("%.6f\\n", (dt / 1000.0) / N);`,
  },
];

interface Obs {
  slug: string;
  lang: string;
  parityPct: number;
  llvmUs: number;
  wasmFastUs: number;
  irLines: number;
}

function measureAll(wasmOnly = false): Obs[] {
  const tmp = mkdtempSync(join(tmpdir(), "verin-opt-bench-"));
  try {
    const out: Obs[] = [];
    for (const sp of SPECS) {
      const src = readFileSync(join(ST_DIR, `${sp.slug}.verin`), "utf8");
      const { checked, wasm } = compile(src, { baseDir: ST_DIR, mode: "fast" });
      const live = createLiveMachine(wasm, {}, { mode: "fast", recordJournal: false, fuelLimit: 50_000_000 });
      const got = live.view(sp.view, ...sp.args);
      assert.equal(got, sp.expect, `WASM parity failed on ${sp.slug}`);
      // Warm up until V8 TurboFan tier-up completes (at least 40ms and 3000 calls)
      const warmStart = performance.now();
      let warmCalls = 0;
      while (warmCalls < 3000 || performance.now() - warmStart < 40) {
        live.view(sp.view, ...sp.args);
        warmCalls++;
      }
      // Calibrate iteration count so each timed sample runs ~25ms for <2% noise
      const approxUs = ((performance.now() - warmStart) * 1000) / warmCalls;
      const sampleIters = Math.max(sp.wasmIters, Math.min(200_000, Math.ceil(25_000 / Math.max(approxUs, 0.2))));
      const wRuns = [0, 1, 2].map(() => {
        const t0 = performance.now();
        for (let i = 0; i < sampleIters; i++) live.view(sp.view, ...sp.args);
        return ((performance.now() - t0) * 1000) / sampleIters;
      }).sort((a, b) => a - b);
      const wasmFastUs = wRuns[1];

      let llvmUs = 0;
      let irLines = wasm.length;
      if (!wasmOnly) {
        const driverC = `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  ${sp.driverBody}
  verin_machine_free(m);
  return 0;
}`;
        const exe = join(tmp, `${sp.slug}_bench`);
        buildNativeBinary(checked, { mode: "fast", kind: "exe", outPath: exe, driverCSource: driverC });
        // Take median of 3 runs to eliminate thermal/scheduler jitter
        const runs = [0, 1, 2].map(() => Number(execFileSync(exe, { encoding: "utf8" }).trim())).sort((a, b) => a - b);
        llvmUs = runs[1];
        irLines = emitLlvm(checked, { mode: "fast" }).split("\n").length;
      }
      out.push({ slug: sp.slug, lang: sp.lang, parityPct: 100, llvmUs, wasmFastUs, irLines });
      if (wasmOnly) {
        console.log(`  ${sp.slug.padEnd(22)} WASM=${wasmFastUs.toFixed(3)}µs  size=${wasm.length}B`);
      } else {
        console.log(`  ${sp.slug.padEnd(22)} LLVM=${llvmUs.toFixed(4)}µs  WASM=${wasmFastUs.toFixed(2)}µs  IR=${irLines} lines`);
      }
    }
    return out;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

function measurePairedWasm(treatBetSpec: string, baseBetSpec = ""): { base: Obs[]; treat: Obs[] } {
  const baseOut: Obs[] = [];
  const treatOut: Obs[] = [];
  const prevEnv = process.env.VERIN_WASM_BETS;
  try {
    for (const sp of SPECS) {
      const src = readFileSync(join(ST_DIR, `${sp.slug}.verin`), "utf8");
      if (baseBetSpec) process.env.VERIN_WASM_BETS = baseBetSpec;
      else delete process.env.VERIN_WASM_BETS;
      const baseComp = compile(src, { baseDir: ST_DIR, mode: "fast" });
      process.env.VERIN_WASM_BETS = treatBetSpec;
      const treatComp = compile(src, { baseDir: ST_DIR, mode: "fast" });

      const baseLive = createLiveMachine(baseComp.wasm, {}, { mode: "fast", recordJournal: false, fuelLimit: 50_000_000 });
      const treatLive = createLiveMachine(treatComp.wasm, {}, { mode: "fast", recordJournal: false, fuelLimit: 50_000_000 });
      const baseFn = baseLive.rawView(sp.view);
      const treatFn = treatLive.rawView(sp.view);
      assert.equal(baseFn(...sp.args), sp.expect, `WASM baseline parity failed on ${sp.slug}`);
      assert.equal(treatFn(...sp.args), sp.expect, `WASM treatment parity failed on ${sp.slug}`);

      const a0 = sp.args[0];
      const a1 = sp.args[1];
      const a2 = sp.args[2];
      const argc = sp.args.length;
      const runBatch = (fn: (...xs: unknown[]) => unknown, n: number): number => {
        const t0 = performance.now();
        if (argc === 0) for (let i = 0; i < n; i++) fn();
        else if (argc === 1) for (let i = 0; i < n; i++) fn(a0);
        else if (argc === 2) for (let i = 0; i < n; i++) fn(a0, a1);
        else if (argc === 3) for (let i = 0; i < n; i++) fn(a0, a1, a2);
        else for (let i = 0; i < n; i++) fn(...sp.args);
        return ((performance.now() - t0) * 1000) / n;
      };

      // Warm up both instances thoroughly so TurboFan tiers up both equally
      const warmStart = performance.now();
      let warmCalls = 0;
      while (warmCalls < 6000 || performance.now() - warmStart < 60) {
        runBatch(baseFn, 200);
        runBatch(treatFn, 200);
        warmCalls += 200;
      }
      const approxUs = ((performance.now() - warmStart) * 1000) / (warmCalls * 2);
      const sampleIters = Math.max(sp.wasmIters, Math.min(200_000, Math.ceil(30_000 / Math.max(approxUs, 0.2))));

      const bRuns: number[] = [];
      const tRuns: number[] = [];
      for (let r = 0; r < 7; r++) {
        if (r % 2 === 0) {
          bRuns.push(runBatch(baseFn, sampleIters));
          tRuns.push(runBatch(treatFn, sampleIters));
        } else {
          tRuns.push(runBatch(treatFn, sampleIters));
          bRuns.push(runBatch(baseFn, sampleIters));
        }
      }
      bRuns.sort((a, b) => a - b);
      tRuns.sort((a, b) => a - b);
      const bMed = bRuns[3];
      const tMed = tRuns[3];
      (baseLive as any).close?.();
      (treatLive as any).close?.();

      baseOut.push({ slug: sp.slug, lang: sp.lang, parityPct: 100, llvmUs: 0, wasmFastUs: bMed, irLines: baseComp.wasm.length });
      treatOut.push({ slug: sp.slug, lang: sp.lang, parityPct: 100, llvmUs: 0, wasmFastUs: tMed, irLines: treatComp.wasm.length });
      const pct = ((tMed - bMed) / bMed) * 100;
      console.log(
        `  ${sp.slug.padEnd(22)} ${bMed.toFixed(3)}µs -> ${tMed.toFixed(3)}µs (${pct >= 0 ? "+" : ""}${pct.toFixed(1)}%)  size=${baseComp.wasm.length}B->${treatComp.wasm.length}B`,
      );
    }
  } finally {
    if (prevEnv === undefined) delete process.env.VERIN_WASM_BETS;
    else process.env.VERIN_WASM_BETS = prevEnv;
  }
  return { base: baseOut, treat: treatOut };
}

function measurePairedLlvm(treatBetSpec: string, baseBetSpec = ""): { base: Obs[]; treat: Obs[] } {
  const tmp = mkdtempSync(join(tmpdir(), "verin-paired-llvm-"));
  const baseOut: Obs[] = [];
  const treatOut: Obs[] = [];
  const prevEnv = process.env.VERIN_OPT_BETS;
  try {
    for (const sp of SPECS) {
      const src = readFileSync(join(ST_DIR, `${sp.slug}.verin`), "utf8");
      const driverC = `${BENCH_HEADER}
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  ${sp.driverBody}
  verin_machine_free(m);
  return 0;
}`;
      if (baseBetSpec) process.env.VERIN_OPT_BETS = baseBetSpec;
      else delete process.env.VERIN_OPT_BETS;
      const baseChecked = compile(src, { baseDir: ST_DIR, mode: "fast" }).checked;
      const baseExe = join(tmp, `${sp.slug}_base`);
      buildNativeBinary(baseChecked, { mode: "fast", kind: "exe", outPath: baseExe, driverCSource: driverC });
      const baseIr = emitLlvm(baseChecked, { mode: "fast" }).split("\n").length;

      if (treatBetSpec) process.env.VERIN_OPT_BETS = treatBetSpec;
      else delete process.env.VERIN_OPT_BETS;
      const treatChecked = compile(src, { baseDir: ST_DIR, mode: "fast" }).checked;
      const treatExe = join(tmp, `${sp.slug}_treat`);
      buildNativeBinary(treatChecked, { mode: "fast", kind: "exe", outPath: treatExe, driverCSource: driverC });
      const treatIr = emitLlvm(treatChecked, { mode: "fast" }).split("\n").length;

      const bRuns: number[] = [];
      const tRuns: number[] = [];
      for (let r = 0; r < 5; r++) {
        if (r % 2 === 0) {
          bRuns.push(Number(execFileSync(baseExe, { encoding: "utf8" }).trim()));
          tRuns.push(Number(execFileSync(treatExe, { encoding: "utf8" }).trim()));
        } else {
          tRuns.push(Number(execFileSync(treatExe, { encoding: "utf8" }).trim()));
          bRuns.push(Number(execFileSync(baseExe, { encoding: "utf8" }).trim()));
        }
      }
      bRuns.sort((a, b) => a - b);
      tRuns.sort((a, b) => a - b);
      const bMed = bRuns[2];
      const tMed = tRuns[2];
      baseOut.push({ slug: sp.slug, lang: sp.lang, parityPct: 100, llvmUs: bMed, wasmFastUs: 0, irLines: baseIr });
      treatOut.push({ slug: sp.slug, lang: sp.lang, parityPct: 100, llvmUs: tMed, wasmFastUs: 0, irLines: treatIr });
      const pct = ((tMed - bMed) / bMed) * 100;
      console.log(
        `  ${sp.slug.padEnd(22)} ${bMed.toFixed(4)}µs -> ${tMed.toFixed(4)}µs (${pct >= 0 ? "+" : ""}${pct.toFixed(1)}%, ${(bMed / tMed).toFixed(2)}x)  IR=${baseIr}->${treatIr}`,
      );
    }
  } finally {
    if (prevEnv === undefined) delete process.env.VERIN_OPT_BETS;
    else process.env.VERIN_OPT_BETS = prevEnv;
    rmSync(tmp, { recursive: true, force: true });
  }
  return { base: baseOut, treat: treatOut };
}

async function main() {
  const argv = process.argv.slice(2);
  let savePath = "";
  let comparePath = "";
  let treatPath = "";
  let pairedWasmSpec = "";
  let pairedLlvmSpec = "";
  let betName = "baseline";
  let wasmOnly = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--save") savePath = argv[++i];
    else if (argv[i] === "--compare") comparePath = argv[++i];
    else if (argv[i] === "--treat") treatPath = argv[++i];
    else if (argv[i] === "--paired-wasm") { pairedWasmSpec = argv[++i]; wasmOnly = true; }
    else if (argv[i] === "--paired-llvm") { pairedLlvmSpec = argv[++i]; }
    else if (argv[i] === "--bet") betName = argv[++i];
    else if (argv[i] === "--wasm-only") wasmOnly = true;
  }

  let obs: Obs[];
  let pairedBase: Obs[] | null = null;
  if (pairedLlvmSpec) {
    const [bSpec, tSpec] = pairedLlvmSpec.includes("::") ? pairedLlvmSpec.split("::") : ["", pairedLlvmSpec];
    console.log(`Paired interleaved LLVM A/B (bet=${betName}, base=${bSpec || "default"}, treat=${tSpec || "default"})...`);
    const p = measurePairedLlvm(tSpec === "default" ? "" : tSpec, bSpec === "default" ? "" : bSpec);
    pairedBase = p.base;
    obs = p.treat;
  } else if (pairedWasmSpec) {
    console.log(`Paired interleaved WASM A/B (bet=${betName}, treat=${pairedWasmSpec})...`);
    const p = measurePairedWasm(pairedWasmSpec);
    pairedBase = p.base;
    obs = p.treat;
  } else if (treatPath) {
    obs = (JSON.parse(readFileSync(treatPath, "utf8")) as { obs: Obs[] }).obs;
  } else {
    console.log(`Measuring 16 polyglot libraries (bet=${betName}, mode=${wasmOnly ? "wasm-only" : "full"}, VERIN_OPT_BETS=${process.env.VERIN_OPT_BETS || "default"}, VERIN_WASM_BETS=${process.env.VERIN_WASM_BETS || "default"}, cores=${cpus().length})...`);
    obs = measureAll(wasmOnly);
    if (savePath) {
      writeFileSync(savePath, JSON.stringify({ betName, obs }, null, 2), "utf8");
      console.log(`Saved ${obs.length} observations -> ${savePath}`);
    }
  }

  if (comparePath || pairedBase) {
    const base = pairedBase ?? (JSON.parse(readFileSync(comparePath, "utf8")) as { obs: Obs[] }).obs;
    const { acc, economics } = await createCompilerBetConfig(wasmOnly);
    const metrics = wasmOnly
      ? (["parityPct", "wasmFastUs", "irLines"] as const)
      : (["parityPct", "llvmUs", "wasmFastUs", "irLines"] as const);
    const baseCol = acc.createCollector();
    const treatCol = acc.createCollector();
    const paired: Record<string, any> = {};
    const rawP: Record<string, number> = {};
    for (const m of metrics) {
      const pairs = base.map((b, idx) => ({ baseline: b[m], treatment: obs[idx][m] }));
      for (const p of pairs) {
        baseCol.meter(m, p.baseline);
        treatCol.meter(m, p.treatment);
      }
      paired[m] = acc.pairedTTest(pairs);
      rawP[m] = paired[m].pValue;
    }
    const holm = acc.adjustPValues(rawP, "holm", 0.05);
    const verdict = acc.evaluateStatistics(economics, baseCol.toStatSnapshot(), treatCol.toStatSnapshot());

    console.log(`\n=== @deft/accretive Compiler Bet Verdict: ${betName} (n=${obs.length}) ===`);
    console.log(`Verdict: ${verdict.outcome.toUpperCase()} — ${verdict.summary}`);
    for (const m of metrics) {
      const t = paired[m];
      const h = holm[m];
      console.log(
        `  ${m.padEnd(12)} ${t.baselineMean.toFixed(4)} -> ${t.treatmentMean.toFixed(4)} (${t.pctDelta >= 0 ? "+" : ""}${t.pctDelta.toFixed(1)}%)  paired_p=${t.pValue.toFixed(4)}  holm_p=${h.adjustedP.toFixed(4)}`,
      );
    }
    const focusKey = wasmOnly ? "wasmFastUs" : "llvmUs";
    console.log(`\nPer-Library ${wasmOnly ? "WASM Fast" : "LLVM Native"} Deltas:`);
    for (let i = 0; i < obs.length; i++) {
      const b = base[i][focusKey];
      const t = obs[i][focusKey];
      const spd = b / t;
      const pct = ((t - b) / b) * 100;
      console.log(
        `  ${obs[i].slug.padEnd(22)} ${b.toFixed(4)}µs -> ${t.toFixed(4)}µs  (${pct >= 0 ? "+" : ""}${pct.toFixed(1)}%, ${spd.toFixed(2)}x)`,
      );
    }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
