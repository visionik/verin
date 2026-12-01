#!/usr/bin/env node
/**
 * `@deft/accretive` SIMD Optimization Loop Registry & Quantitative Scorer (Bets 94+).
 * Uses `defineEconomics`, `defineBets`, and `renderLedgerMarkdown` from `deftai/accretive`.
 */
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const ROOT = resolve(import.meta.dirname, "..");
const accPath = resolve(ROOT, "..", "deftco", "accretive", "src", "index.ts");
const acc = await import(pathToFileURL(accPath).href);

const economics = acc.defineEconomics({
  name: "Verin SIMD Optimization Accretive Loop (Bets 94+)",
  version: "1.0",
  guardrailMode: "non-inferiority",
  guardrails: {
    testPassRate: {
      direction: "higher",
      maxRegression: 0,
      unit: "%",
      description: "Full test suite pass rate (Safe WASM, Fast wasm-rt, LLVM Native, ASAN/UBSAN/LSan, parity)",
    },
    clangWarnings: {
      direction: "lower",
      maxRegression: 0,
      unit: "warnings",
      description: "clang --analyze -Wall -Wextra -Werror warnings on runtime/verin_rt.c & runtime/verin_posix.c",
    },
    crossEngineParity: {
      direction: "higher",
      maxRegression: 0,
      unit: "%",
      description: "Bit-exact parity across Safe WASM, Fast wasm-rt (SIMD128), and LLVM Native (SSE2/SSSE3/AVX2)",
    },
  },
  objectives: {
    nativeLatencyNs: {
      direction: "lower",
      primary: true,
      unit: "ns/op",
      description: "LLVM Native (x86_64 SSE2/SSSE3/AVX2) per-operation latency",
    },
    wasmSimdLatencyNs: {
      direction: "lower",
      unit: "ns/op",
      description: "WASM SIMD128 (Safe WASM wasm-lm and Fast wasm-rt) per-operation latency",
    },
    throughputGBs: {
      direction: "higher",
      unit: "GB/s",
      description: "Effective data-processing throughput on bulk buffers/strings/typed arrays",
    },
  },
  minSamples: 20,
  alpha: 0.05,
});

const registry = acc.defineBets({
  bet94_tbuf_avx2_hoist_path_ip_wat_v128: {
    status: "accretive",
    default: true,
    hypothesis:
      "Hoisting loop-invariant read-only VerinTypedBuf ptr/len in src/llvm-emit.ts unlocks automatic 16-wide AVX2 on pure .verin loops (std/ip CIDR batch), while SSE2/WASM-SIMD128 find.last('/') + clean-path fast return accelerates std/path and full v128 WAT->LLVM lowering enables cross-backend SIMD.",
    metric: "nativeLatencyNs, wasmSimdLatencyNs, crossEngineParity",
    evidence:
      "std/ip.cidrMatchCount (1024 rules): 2,145 -> 203-213 ns (0.208 ns/rule, 10.56x faster via 16-wide AVX2 vpand/vpcmpeqd/vpaddq). std/path.norm 245B clean path: 100.7 ns vs 711.5 ns C (7.07x faster). 3/3 simd-stdlib parity tests pass.",
  },
  bet95_simd_json_escape_and_decode: {
    status: "accretive",
    default: true,
    hypothesis:
      "Replacing byte-by-byte JSON string scanning in runtime/verin_rt.c sb_append_json_str and jp_str with AVX2/SSE2/WASM-SIMD128 clean-span scanning accelerates both JSON encoding and decoding.",
    metric: "nativeLatencyNs, clangWarnings",
    evidence:
      "9.1 KB JSON payload: json_encode 27,327 -> 18,627 ns (1.47x, -31.8%); json_decode 34,259 -> 10,650 ns (3.22x, -68.9%). 0 clang --analyze -Werror warnings; llvm-parity tests pass.",
  },
  bet96_simd_ascii_nocase_utf8_casefold: {
    status: "accretive",
    default: true,
    hypothesis:
      "Adding AVX2/SSE2 SIMD paths (using <immintrin.h>) to verin_str_is_ascii, verin_str_eq_nocase, verin_str_lower, verin_str_upper, and verin_bytes_utf8_valid eliminates scalar native loops.",
    metric: "nativeLatencyNs, throughputGBs",
    evidence:
      "1 KB inputs: str_is_ascii 580.0 -> 27.6 ns (21.0x), str_eq_nocase 1,656.4 -> 89.4 ns (18.5x), bytes_utf8_valid 515.6 -> 24.2 ns (21.3x), str_lower 83.8 -> 67.8 ns (1.24x). 8/8 v06-stdlib-perf tests pass.",
  },
  bet97_simd_bytes_count_xor_findlast_findany: {
    status: "accretive",
    default: true,
    hypothesis:
      "Vectorizing verin_bytes_count, verin_bytes_xor (1/2/4/8/16B power-of-2 masks including WebSocket 4B), verin_bytes_find_last, verin_bytes_find_any, and WASM-SIMD verin_bytes_find with AVX2/SSE2/SIMD128 speeds up network and binary protocols.",
    metric: "nativeLatencyNs, wasmSimdLatencyNs",
    evidence:
      "4 KB buffers: bytes_count 505.1 -> 157.9 ns (3.20x), bytes_xor4 637.9 -> 277.2 ns (2.30x), bytes_find_last 8.1 -> 5.5 ns (1.47x). Rebuilt verin_rt.wasm; v06-stdlib-perf passes.",
  },
  bet98_simd_hex_base64_encode_lazy_hash: {
    status: "accretive",
    default: true,
    hypothesis:
      "Implementing SSSE3/WASM-SIMD128 pshufb/swizzle hex encode/decode and SSSE3 base64 encode (std + URL-safe) plus lazy VerinStr hash=0 eliminates scalar nibble/sextet loops and wasted FNV-1a hashing.",
    metric: "nativeLatencyNs, wasmSimdLatencyNs, crossEngineParity",
    evidence:
      "4 KB buffers: hex_encode 17,148.1 -> 2,097.6 ns (8.18x), hex_decode 14,563.0 -> 1,400.4 ns (10.40x), base64_encode 15,671.1 -> 1,057.0 ns (14.83x). Bit-exact across all 256 byte values and invalid lanes on WASM & LLVM.",
  },
  bet99_simd_base64_decode_and_tbuf_fill: {
    status: "accretive",
    default: true,
    hypothesis:
      "Adding SSSE3 16->12B base64 decoder writing directly to VerinTypedBuf and AVX2/SSE2/WASM-SIMD128 verin_tbuf_fill (memset for 1B, 8-wide i32/f32, 4-wide i64/f64) accelerates binary codecs and array initialization.",
    metric: "nativeLatencyNs, throughputGBs",
    evidence:
      "base64_decode 4 KB: 13,610.0 -> 2,175.7 ns (6.26x). tbuf_fill 4K u32 (16 KB): 17,166.5 -> 433.2 ns (39.63x, 37.8 GB/s). Rebuilt verin_rt.wasm; verified WASM + LLVM parity.",
  },
  bet100_llvm_rw_tbuf_hoist_autovec: {
    status: "accretive",
    default: true,
    hypothesis:
      "Extending loop-invariant VerinTypedBuf ptr/len hoisting in src/llvm-emit.ts to read-write indexed writes (dst[i] = ..., dst[i] += ...) unlocks automatic LLVM AVX2 FMA & vector bitwise codegen in pure .verin loops.",
    metric: "nativeLatencyNs, throughputGBs",
    evidence:
      "4K element pure .verin loops: f64[] SAXPY 5,415.4 -> 1,435.6 ns (3.77x, ~67 GB/s AVX2 FMA); u32[] XOR 3,946.1 -> 785.7 ns (5.02x, ~61 GB/s AVX2 vpxor). Verified aliased in-place and OOB fallback.",
  },
  bet101_simd_split_blank_replace_skipws: {
    status: "accretive",
    default: true,
    hypothesis:
      "Vectorizing verin_str_split_byte_len, verin_str_is_blank, single-pass 1B->1B verin_str_replace, and verin_cursor_skip_ws across AVX2/SSE2/WASM-SIMD128 eliminates scalar byte loops in text parsing.",
    metric: "nativeLatencyNs, throughputGBs",
    evidence:
      "split_byte_len 4 KB: 4,119.5 -> 165.1 ns (24.95x). is_blank 1 KB: 1,186.3 -> 54.2 ns (21.89x). replace 1B->1B 4 KB: 11,247.8 -> 203.2 ns (55.35x, 20 GB/s). Cursor tests pass.",
  },
  bet102_hw_vpshufb_swizzle_and_tbuf_reductions: {
    status: "accretive",
    default: true,
    hypothesis:
      "Lowering WASM i8x16.swizzle directly to @llvm.x86.ssse3.pshuf.b.128 on x86_64 and vectorizing VerinTypedBuf sum/avg/min/max with AVX2/SSE2/WASM-SIMD128 eliminates scalar fallback overhead.",
    metric: "nativeLatencyNs, throughputGBs",
    evidence:
      "x64 i8x16.swizzle asm reduced 92 -> 27 lines (4 vector instructions). tbuf u8[4K] sum 141.7 ns (28.9 GB/s); i32[4K] min 456.8 ns (35.9 GB/s). 3/3 simd-stdlib tests pass.",
  },
  bet103_simd_uri_encode_decode_wasm_b64: {
    status: "accretive",
    default: true,
    hypothesis:
      "Adding AVX2/SSE2/WASM-SIMD128 fast-path verin_str_uri_encode (zero-copy when clean) + span-memcpy verin_str_uri_decode and WASM SIMD128 base64 encode/decode speeds up HTTP/URL handling and WASM codecs.",
    metric: "nativeLatencyNs, wasmSimdLatencyNs",
    evidence:
      "uri_encode 1 KB clean: 1,484.2 -> 96.4 ns (15.40x); mixed: 1,598.7 -> 341.4 ns (4.68x). uri_decode 1 KB: 1,092.6 -> 249.8 ns (4.37x). wasm-rt base64 roundtrip 4 KB: 46,229 -> 19,028 ns (2.43x).",
  },
  bet104_simd_first_last_substring_search: {
    status: "accretive",
    default: true,
    hypothesis:
      "Using AVX2/SSE2/WASM-SIMD128 first+last-byte dual-mask search (verin_simd_memmem) in verin_str_index_of and verin_bytes_find_bytes skips non-matching chunks at 32 bytes/iter.",
    metric: "nativeLatencyNs, wasmSimdLatencyNs",
    evidence:
      "indexOf('\\r\\n\\r\\n') in 1.7 KB HTTP: 441.8 -> 157.5 ns (2.81x). indexOf('</html>') in 4.2 KB HTML: 1,964.7 -> 380.3 ns (5.17x).",
  },
  bet105_llvm_durable_tbuf_and_str_byte_hoist: {
    status: "accretive",
    default: true,
    hypothesis:
      "Extending loop-invariant AVX2 hoisting to durable var typed arrays (write-hoisted when !hasTransact) and string data pointers for s.byte(i) unlocks full SIMD on stateful Verin specs.",
    metric: "nativeLatencyNs, crossEngineParity",
    evidence:
      "Durable CIDR table 1K rules: 2,154.7 -> 200.6 ns (10.74x faster, 0.196 ns/rule). Durable transact rollback verified intact; 7/7 simd-stdlib tests pass.",
  },
  bet106_safe_wasm_v128_cursor_streq_and_is_int: {
    status: "accretive",
    default: true,
    hypothesis:
      "Vectorizing Safe-WASM wasm-lm helpers lm_cursor_skip_until, lm_cursor_skip_ws, and lm_str_eq with v128 SIMD128 plus adding AVX2/SSE2/SIMD128 verin_str_is_int accelerates safe sandboxed string/cursor workloads.",
    metric: "wasmSimdLatencyNs, nativeLatencyNs, testPassRate",
    evidence:
      "Safe-WASM 2 KB buffers: lm_cursor_skip_until 260 ns, lm_cursor_skip_ws 336 ns, lm_str_eq 305 ns. 13/13 v05-perf-primitives + wasm-lm-safety tests pass.",
  },
});

const md = acc.renderLedgerMarkdown(registry, {
  title: "Verin SIMD Optimization Accretive Bet Ledger (Bets 94+)",
  envVar: "VERIN_SIMD_BETS",
  economics,
});

writeFileSync(resolve(ROOT, "evals", "SIMD-ACCRETIVE-LEDGER.md"), md, "utf8");
console.log(
  `Generated evals/SIMD-ACCRETIVE-LEDGER.md (${md.length} bytes, ${Object.keys(registry).length} bets scored via @deft/accretive)`
);
