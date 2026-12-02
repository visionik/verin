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
  bet108_aesni_pclmul_gcm_and_avx2_chacha20: {
    status: "accretive",
    default: true,
    hypothesis:
      "Replacing scalar byte-by-byte AES-256-GCM and bit-by-bit GHASH in runtime/verin_s2_rt.inc with hardware AES-NI (4-block pipelined CTR) + PCLMULQDQ reflected GF(2^128) multiply, and vectorizing ChaCha20 with 4-block AVX2 / 4-row SSE2 & WASM-SIMD128 accelerates AEAD crypto by an order of magnitude.",
    metric: "nativeLatencyNs, wasmSimdLatencyNs, crossEngineParity",
    evidence:
      "4 KB payloads: aes256_gcm 506,883 -> 5,260 ns (96.37x faster, -98.96%); chacha20_xor 13,567 -> 2,428 ns (5.59x, 1.69 GB/s); chacha20_poly1305 16,863 -> 6,228 ns (2.71x). Bit-exact RFC vectors across Safe WASM, Fast wasm-rt, and LLVM Native.",
  },
  bet109_avx2_8way_blake3_and_simd_salsa20: {
    status: "accretive",
    default: true,
    hypothesis:
      "Adding 8-way AVX2 lockstep chunk hashing (verin_b3_hash8_chunks_avx2) + 4-lane SSE2/SIMD128 verin_b3_compress for BLAKE3 and 4-lane diagonal-parallel SSE2/SIMD128 Salsa20/8 for scrypt speeds up hashing and KDF workloads.",
    metric: "nativeLatencyNs, wasmSimdLatencyNs, throughputGBs",
    evidence:
      "blake3_8KB 19,689 -> 3,889 ns (5.06x, 2.11 GB/s); blake3_32KB 77,502 -> 15,984 ns (4.85x, 2.05 GB/s); blake3_1KB 2,163 -> 1,358 ns (1.59x); scrypt(1024,8,1) 2,602 -> 2,069 us (1.26x). Bit-exact parity across all 3 engines.",
  },
  bet110_simd_reverse_list_has_find_last_bitset: {
    status: "accretive",
    default: true,
    hypothesis:
      "Vectorizing verin_list_reverse (list & string), verin_val_has (4-wide i64 AVX2/SSE4.1/SIMD128 list search), verin_str_find_last (reverse dual-byte search), and verin_bitset_* (popcnt/first_one/first_zero/binop) eliminates scalar loops across collections and strings.",
    metric: "nativeLatencyNs, throughputGBs, crossEngineParity",
    evidence:
      "str_find_last 4KB 16,001 -> 346 ns (46.26x); str_reverse 4KB 3,798 -> 177 ns (21.44x, 23.1 GB/s); list_has 1K 4,386 -> 246 ns (17.82x, 33.3 GB/s); list_reverse 1K 5,305 -> 586 ns (9.05x); bitset_first_one 64K 2.65x; bitset_count 64K 1.31x.",
  },
  bet111_simd_cursor_scanners_and_str_trim: {
    status: "accretive",
    default: true,
    hypothesis:
      "Vectorizing cursor.take_digits, cursor.take_ident, cursor.take_until_any (<=4 delims zero-table), cursor.skip_while_in, and str.trim/trim_start/trim_end with AVX2 + SSE2 16B tail + WASM-SIMD128 removes 256B table memsets and scalar loops.",
    metric: "nativeLatencyNs, wasmSimdLatencyNs",
    evidence:
      "cursor_skip_while_500B 582 -> 39.0 ns (14.93x); str_trim_padded_267B 249 -> 21.4 ns (11.62x); cursor_until_any_1KB 1,276 -> 121 ns (10.58x); cursor_take_ident_60B 133 -> 49.7 ns (2.68x); cursor_until_any_24B 47.1 -> 39.3 ns (1.20x).",
  },
  bet112_llvm_8array_and_stencil_autovec_ipv6: {
    status: "accretive",
    default: true,
    hypothesis:
      "Raising LLVM loop-invariant typed-array hoist cap from 4 to 8 arrays and adding constant-offset a[i+-c] bounds hoisting unlocks pure-.verin AVX2 auto-vectorization for 8-array SoA IPv6 CIDR tables and stencil loops, plus adding v128 min/max/shift WAT->LLVM lowering.",
    metric: "nativeLatencyNs, crossEngineParity",
    evidence:
      "Pure .verin 1,024-rule 128-bit IPv6 CIDR table (std/ip.cidrV6MatchCount): 3,162 -> 604 ns (5.23x, 0.590 ns/rule). 4K f64 3-point stencil (a[i-1]/a[i]/a[i+1]): 9,482 -> 1,587 ns (5.98x, ~41 GB/s AVX2 FMA). 4/4 simd-stdlib 3-engine parity tests pass.",
  },
  bet113_safe_wasm_lm_memfill_and_v128_sums: {
    status: "accretive",
    default: true,
    hypothesis:
      "Using WASM bulk memory.fill for u8/i8 lm_tbuf_fill, v128 fill for u16/i16/f32, and v128 extadd_pairwise/i64x2 sums for u8[] & u32[] in src/wasm-lm.ts eliminates per-element JS unboxing calls in Safe WASM.",
    metric: "wasmSimdLatencyNs, testPassRate",
    evidence:
      "Safe WASM 4K buffers: fill_u8 96,120 -> 1,350 ns (71.21x); sum_u8 24,422 -> 1,585 ns (15.41x); sum_u32 31,259 -> 3,014 ns (10.37x). 13/13 v05-perf-primitives + wasm-lm-safety tests pass.",
  },
  bet114_ts_lexer_simd_indexof_and_lut: {
    status: "accretive",
    default: true,
    hypothesis:
      "Replacing per-character regexes and 1-char string allocations in src/lexer.ts with a Uint8Array(128) char-class LUT, V8 native SIMD indexOf for comments and plain strings, and zero-alloc charCodeAt dispatch accelerates compilation and LSP responsiveness.",
    metric: "throughputGBs, testPassRate",
    evidence:
      "72.2 KB across 6 real .verin files (18,047 tokens, 100% golden span parity): 7,016 -> 1,880 us (3.73x faster, 10.3 -> 38.4 MB/s). Weapon #5 2,052-input parser fuzzer worst-case dropped 186.2 -> 25.0 ms (7.45x); 17/17 ASAN/UBSAN/LSan/fuzz tests pass.",
  },
  bet115_pclmul_crc32_simd_path_clean_and_ipv4_lut: {
    status: "accretive",
    default: true,
    hypothesis:
      "Adding Intel PCLMULQDQ 4-way IEEE CRC-32 folding, AVX2/SSE2/SIMD128 zero-alloc clean-path detection in verin_path_norm, and SSSE3 256-entry perfect-hash LUT IPv4 parsing speeds up checksums, path handling, and IP parsing.",
    metric: "nativeLatencyNs, throughputGBs, crossEngineParity",
    evidence:
      "crc32_32KB 34,793 -> 1,912 ns (18.2x, 17.2 GB/s); crc32_4KB 4,378 -> 262 ns (16.7x, 16.0 GB/s); path_norm_clean_245B 907 -> 23.9 ns (38.0x); ip_parse_v4 30.7 -> 25.8 ns (1.19x). All 13 CRC32 lengths & 3-engine parity tests bit-exact.",
  },
  bet116_simd_tbuf_u8_u32_f32_minmax_sum_and_list_sum: {
    status: "accretive",
    default: true,
    hypothesis:
      "Adding AVX2/SSE2/SIMD128 min/max/sum across u8[], u32[], f32[], f64[] VerinTypedBuf and NaN-boxed 4-wide finite-double AVX2/SIMD128 sum on VerinList eliminates scalar boxing loops on array reductions.",
    metric: "nativeLatencyNs, throughputGBs, crossEngineParity",
    evidence:
      "4K typed arrays: tbuf_u8_min 17,039 -> 140.5 ns (121.27x, 29.2 GB/s); tbuf_u32_max 15,999 -> 508 ns (31.50x, 32.3 GB/s); tbuf_f32_min 19,480 -> 765 ns (25.45x); tbuf_f32_sum 15,417 -> 814 ns (18.94x); list_num_sum 2K 7,967 -> 769 ns (10.37x). 12/12 perf-primitives pass.",
  },
  bet118_simd_str_chars_lines_and_list_minmax_compact: {
    status: "accretive",
    default: true,
    hypothesis:
      "SIMD AVX2/SSE2/SIMD128 fast paths for str.chars (pre-allocated 1B ASCII slab), NaN-boxed 4-wide finite-double list.min/max, branchless list.compact, and single-slab SIMD str.lines eliminate per-item allocation and boxing overhead.",
    metric: "nativeLatencyNs, crossEngineParity",
    evidence:
      "str.chars 6,577 -> 544 ns (12.10x); list.min/max 9,216 -> 800 ns (11.52x); list.compact 9,073 -> 1,504 ns (6.03x); str.lines 3,151 -> 1,026 ns (3.07x). Zero warnings across native + portable builds.",
  },
  bet119_llvm_soa_columnar_avx2_hoist_and_unboxed_accum: {
    status: "accretive",
    default: true,
    hypothesis:
      "Extending LLVM loop-invariant typed-array hoisting to columnar 'soa Struct[]' fields (pts.col[i+-c]) and pre-populating preSoaTypes into unboxed f64/i64 accumulator inference unlocks pure-.verin AVX2 vectorization on SoA physics/analytics loops.",
    metric: "nativeLatencyNs, throughputGBs, crossEngineParity",
    evidence:
      "4,096-particle 'soa Particle[]' step + sum in pure .verin: 327,604.1 -> 9,398.7 ns/call (34.86x faster, -97.1%, 27.9 GB/s). 4/4 simd-stdlib + SoA parity tests pass.",
  },
  bet120_simd_str_split_slab_and_streaming_ssse3_sha256: {
    status: "accretive",
    default: true,
    hypothesis:
      "Single-slab AVX2/SSE2/SIMD128 str.split for >63 tokens and zero-malloc streaming SSSE3 message schedule in verin_sha256_raw eliminate per-token arena churn and SHA-256 heap copies.",
    metric: "nativeLatencyNs, crossEngineParity",
    evidence:
      "verin_str_split_byte (>63 tokens) 5,361 -> 2,132 ns (2.51x); verin_sha256_raw 23,530 -> 17,556 ns (1.34x). Crypto 3-engine parity verified.",
  },
  bet120b_xxhash32_sse41_reverted: {
    status: "dilutive",
    default: false,
    hypothesis:
      "Vectorizing the 4 independent XXHash32 lanes with SSE4.1 _mm_mullo_epi32 (pmulld) might beat 4-way scalar imul.",
    metric: "nativeLatencyNs",
    evidence:
      "REJECTED & REVERTED: Measured 793.8 -> 1,235.3 ns (-35% slower) on x86_64 because pmulld latency (10 cycles / 2 uops) exceeds 4-way scalar 32-bit imul throughput. Reverted cleanly to scalar.",
  },
  bet121_simd_json_decoder_and_zero_scan_list_join: {
    status: "accretive",
    default: true,
    hypothesis:
      "Adding AVX2+SSE2/SIMD128 jp_scan_str_stop with fused ASCII tracking, a zero-strtod exact-integer JSON number fast path, and zero-scan verin_list_join accelerates JSON decoding and string assembly.",
    metric: "nativeLatencyNs, crossEngineParity",
    evidence:
      "json_decode_15KB 73,520 -> 42,651 ns (1.72x); verin_list_join 4,166 -> 2,030 ns (2.05x). llvm-parity verified.",
  },
  bet121b_json_escape_avx2_reverted: {
    status: "dilutive",
    default: false,
    hypothesis:
      "Adding a 32-byte AVX2 path inside sb_append_json_str ahead of the 16-byte SSE2 path might speed up JSON encoding.",
    metric: "nativeLatencyNs",
    evidence:
      "REJECTED & REVERTED: Measured 34,194 -> 35,174-38,128 ns (icache bloat + YMM setup overhead on short 2..5B JSON object keys). Reverted cleanly to SSE2+SIMD128.",
  },
  bet122_safe_wasm_v128_tbuf_avg_and_minmax: {
    status: "accretive",
    default: true,
    hypothesis:
      "Adding Safe-WASM linear-memory v128 SIMD tbuf_avg_h and tbuf_minmax_h (u8 16B/iter, i32/u32 4/iter, f64 2/iter) and dispatching direct arr | avg()/min()/max() eliminates JS host boundary calls.",
    metric: "wasmSimdLatencyNs, testPassRate",
    evidence:
      "Safe WASM 4K arrays: min_u8 430,654 -> 2,114 ns (203.69x); max_i32 380,210 -> 1,148 ns (331.29x); min_u32 470,516 -> 1,252 ns (375.72x); max_f64 368,217 -> 3,573 ns (103.06x); avg_f64 430,943 -> 3,291 ns (130.95x). 17/17 tests + 19 edge cases pass.",
  },
  bet123_llvm_branchless_avx2_fused_pipe_over_tbuf_and_soa: {
    status: "accretive",
    default: true,
    hypothesis:
      "Emitting branchless unboxed SSA f64 loops with hoisted fuel and reassoc fadd for pure numeric where/map + sum/count/avg pipelines over contiguous typed arrays and soa Struct[] columns unlocks LLVM AVX2 FMA auto-vectorization (plus fixes a pre-existing localSlots lambda bug).",
    metric: "nativeLatencyNs, throughputGBs, crossEngineParity",
    evidence:
      "LLVM Native 4K arrays: directSumF64 26,192 -> 375.4 ns (69.77x, 87.3 GB/s); whereAvgI32 54,647 -> 932.8 ns (58.58x); mapSumF64 22,433 -> 640.5 ns (35.02x, 51.2 GB/s); whereMapSumF64 15,958 -> 638.7 ns (24.99x, 51.3 GB/s); whereCountF64 17,862 -> 829.2 ns (21.54x); soaWhereMapSum 24,249 -> 1,130.5 ns (21.45x); lambdaWhereMap 26,275 -> 1,319.3 ns (19.92x). 13/13 tests pass.",
  },
  bet124_avx2_4way_poly1305_curve25519_fe_mul_and_sha512: {
    status: "accretive",
    default: true,
    hypothesis:
      "Implementing 4-way AVX2 radix-2^26 Poly1305 with pure-AVX2 vector block loading, AVX2/SIMD128 sliding-window 16-limb Curve25519 fe_mul/add/sub/sel, and AVX2 SHA-512 message schedule accelerates AEAD, X25519, Ed25519, and SHA-512.",
    metric: "nativeLatencyNs, throughputGBs, crossEngineParity",
    evidence:
      "poly1305_4KB 5,048 -> 1,659 ns (3.04x, 2.47 GB/s); chacha20_poly1305_4KB 8,389 -> 3,919 ns (2.14x, 1.05 GB/s); x25519 691.5 -> 254.4 us (2.72x); ed25519_sign 3,650 -> 888.5 us (4.11x); ed25519_verify 2,282 -> 886.7 us (2.57x); sha512_32KB 110,860 -> 98,785 ns (1.12x). All 8/8 3-engine crypto parity tests bit-exact.",
  },
  bet125_4blk_karatsuba_ghash_8blk_aesni_and_midstate_pbkdf2: {
    status: "accretive",
    default: true,
    hypothesis:
      "Aggregating 4 blocks of Karatsuba PCLMULQDQ GHASH (1 GF(2^128) reduction per 64B), pipelining 8-block AES-NI CTR with vector counter increment, and caching HMAC ipad/opad midstates in zero-malloc PBKDF2-SHA256 saturates hardware crypto pipelines.",
    metric: "nativeLatencyNs, throughputGBs, crossEngineParity",
    evidence:
      "ghash_4KB 3,550 -> 874.4 ns (4.06x, 4.68 GB/s); ghash_32KB 27,155 -> 6,858 ns (3.96x, 4.78 GB/s); aes256_gcm_4KB 5,531 -> 2,351 ns (2.35x on top of Bet 108 = 215.6x total, 1.74 GB/s AEAD); pbkdf2_sha256_2000 2,947 -> 1,179 us (2.50x); hmac_sha256_4KB 22,940 -> 19,283 ns (1.19x). 8/8 3-engine crypto parity tests bit-exact.",
  },
  bet126_safe_wasm_v128_bytes_eq_xor_find_count: {
    status: "accretive",
    default: true,
    hypothesis:
      "Implementing Safe-WASM v128 SIMD linear-memory bytes.eq, bytes.xor (same-len + 1/2/4/8/16B splatted repeating masks), bytes.find, and bytes.count eliminates JS host marshaling on u8[] buffers.",
    metric: "wasmSimdLatencyNs, testPassRate",
    evidence:
      "Safe WASM 4KB u8[]: bytes.eq 464,831 -> 1,347 ns (345.03x); bytes.xor(same) 508,613 -> 2,114 ns (240.59x); bytes.find 198,927 -> 2,014 ns (98.78x); bytes.count 295,252 -> 3,675 ns (80.35x); bytes.xor(4B mask) 282,872 -> 4,415 ns (64.07x). 21/21 parity tests pass.",
  },
  bet127_safe_wasm_zero_host_lm_fused_pipes_and_v128_f32: {
    status: "accretive",
    default: true,
    hypothesis:
      "Adding a zero-host-call unboxed f64 linear-memory fast path (and LM tbuf_get_h fallback) to Safe-WASM tryEmitFusedPipe eliminates O(N^2) linear-memory-to-JS array copies on typed-array pipes, plus adding v128 f32[] SIMD sum and min/max.",
    metric: "wasmSimdLatencyNs, testPassRate",
    evidence:
      "Safe WASM 4K arrays: whereCountF64 1,003 ms -> 11.2 us (89,849x); mapSumF64 745 ms -> 16.8 us (44,271x); whereMapSumF64 716 ms -> 18.9 us (37,890x); soaWhereMapSum 732 ms -> 21.2 us (34,608x); whereAvgI32 676 ms -> 21.5 us (31,411x); f32[] sum 354 -> 4.30 us (82.3x); f32[] max 404 -> 4.91 us (82.4x). 14/14 parity tests pass.",
  },
  bet129_wasm_rt_zero_alloc_unboxed_fused_pipes: {
    status: "accretive",
    default: true,
    hypothesis:
      "Emitting zero-alloc unboxed f64 linear-memory loops for fused where/map + sum/count/avg pipes over VerinTypedBuf and lists in Fast i64 WASM (plus fixing pre-existing lambda support in where/map) eliminates per-element boxing and runtime calls.",
    metric: "wasmSimdLatencyNs, crossEngineParity",
    evidence:
      "Fast i64 WASM 4K arrays: whereMapSumF64 15.37x; whereAvgI32 10.16x; whereCountF64 9.74x; mapSumF64 9.69x. 17/17 3-engine parity tests pass.",
  },
  bet130_llvm_affine_strided_hoist_fma_and_branchless_select: {
    status: "accretive",
    default: true,
    hypothesis:
      "Hoisting affine strided array accesses (a[i*s+-c], 1<=s<=16, |c|<=1024), adding reassoc contract FMA + nnan nsz fcmp, and lowering conditional scalar updates to branchless select nnan nsz inside hoisted LLVM --mode fast loops unlocks AVX2 vmaxpd/vfmaddpd auto-vectorization.",
    metric: "nativeLatencyNs, throughputGBs, crossEngineParity",
    evidence:
      "LLVM Native anti-LICM 4K loops: handwrittenMaxF64 5,830 -> 372.3 ns (15.66x, 88.0 GB/s AVX2 vmaxpd); handwrittenSumPos 8,951 -> 888.7 ns (10.07x, 36.9 GB/s); rgbaLuma 4,035 -> 677.4 ns (5.96x); dotProductF64 6,207 -> 1,084.2 ns (5.72x, 60.4 GB/s AVX2 FMA); complexDot 4,682 -> 1,584.2 ns (2.96x, 41.4 GB/s). 26/26 tests pass.",
  },
  bet131_single_pass_simd_str_replace_and_swar_int_parse: {
    status: "accretive",
    default: true,
    hypothesis:
      "Replacing two-pass string replacement with a single-pass AVX2/SSE2/SIMD128 hits[256] collector with O(1) ASCII propagation and accelerating verin_str_parse_i64/u64 via Lemire/Mula 8-digit SWAR + 256-LUT 4-unroll parse_hex cuts string processing latency.",
    metric: "nativeLatencyNs, crossEngineParity",
    evidence:
      "replace_url_4KB 10,353 -> 1,847 ns (5.61x); replace_crlf_4KB 3,753 -> 1,298 ns (2.89x); replace_1to3_4KB 2,875 -> 1,341 ns (2.14x); parse_i64_x8 197.6 -> 100.1 ns (1.97x); parse_u64_x8 140.7 -> 76.1 ns (1.85x); parse_hex_x8 156.6 -> 127.9 ns (1.22x). Portable -Werror + 13/13 tests pass.",
  },
  bet131b_scrypt_avx2_xor_reverted: {
    status: "dilutive",
    default: false,
    hypothesis:
      "Manually vectorizing the 16-word scrypt blockmix XOR with AVX2 intrinsics might beat clang auto-vectorization.",
    metric: "nativeLatencyNs",
    evidence:
      "REJECTED & REVERTED: Measured 2,292 -> 2,470 us (flat/noisy, clang -O3 already auto-vectorizes the 16-word XOR loop). Reverted cleanly.",
  },
  bet132_wasm_rt_loop_invariant_affine_tbuf_hoisting: {
    status: "accretive",
    default: true,
    hypothesis:
      "Hoisting loop-invariant affine typed-array (dp, len) pointers for up to 8 arrays (u8, i32, u32, f64) with direct i32 reads/writes in Fast i64 WASM eliminates repeated bounds checks and header loads inside hot numeric loops.",
    metric: "wasmSimdLatencyNs, crossEngineParity",
    evidence:
      "Fast i64 WASM 4K loops: xorU32 67,260 -> 7,183 ns (9.36x); saxpyF64 24,952 -> 4,789 ns (5.21x); dotProductF64 33,968 -> 7,585 ns (4.48x); stencilF64 58,579 -> 14,643 ns (4.00x); rgbaLuma 13,392 -> 3,555 ns (3.77x). 16/16 3-engine parity tests pass.",
  },
  bet133_safe_wasm_affine_tbuf_and_soa_hoisting: {
    status: "accretive",
    default: true,
    hypothesis:
      "Hoisting loop-invariant affine typed-array and soa Struct[] column (dp, len) pointers with native i32 loop-index tracking (and fixing missing soa Struct[] column inference in isKnownNumericWith) eliminates f64-to-i32 round-trips and LM dispatch inside Safe-WASM loops.",
    metric: "wasmSimdLatencyNs, crossEngineParity",
    evidence:
      "Safe WASM 4K loops: soaStep 4,272,011 -> 33,743 ns (126.60x); stencilF64 191,229 -> 25,409 ns (7.53x); saxpyF64 146,535 -> 28,877 ns (5.07x); dotProductF64 96,186 -> 24,539 ns (3.92x); rgbaLuma 52,673 -> 23,135 ns (2.28x); xorU32 132,766 -> 67,967 ns (1.95x). 17/17 tests pass.",
  },
  bet134_2digit_u8_lut_direct_json_fmt_and_avx2_base64: {
    status: "accretive",
    default: true,
    hypothesis:
      "Replacing digit-by-digit /10 loops and per-element sb_append calls in JSON/int formatting with a 200-byte 2-digit LUT, a 256-entry 4-byte u8 comma LUT, single-reserve direct buffer loops, AVX2 clean-string scan, and upgrading base64 encode/decode (including crypto.base64Encode/Decode) to 256-bit AVX2 cuts serialization and encoding latency.",
    metric: "nativeLatencyNs, throughputGBs, crossEngineParity",
    evidence:
      "12/12 bit-exact benchmarks: json_encode_u8_4KB 78,910 -> 4,614 ns (17.10x); crypto_b64_dec_4KB 17,025 -> 1,011 ns (16.84x, 5.4 GB/s); crypto_b64_enc_4KB 6,876 -> 581 ns (11.83x, 7.0 GB/s); json_encode_u32_4KB 280,108 -> 54,998 ns (5.09x); intlist_1K 3.34x; f64_1K 3.18x; i32_4KB 2.82x; to_str_ints 2.04x; str_builder_int 1.99x; bytes_b64_dec 1.97x; bytes_b64_enc 1.79x; json_encode_str_4KB 1.76x (8.9 GB/s). Portable -Werror + 27/27 tests pass; verin_rt.wasm shrank 332K -> 330K.",
  },
  bet135_avx2_hex_nibble_lut_find_any_simd_path_and_streaming_hmac: {
    status: "accretive",
    default: true,
    hypothesis:
      "Upgrading verin_hex_encode_raw (32B->64B) and verin_bytes_hex_decode (64B->32B) to 256-bit AVX2, adding a zero-false-positive vpshufb/i8x16.swizzle nibble-LUT in verin_bytes_find_any for 5..8 delimiters, switching path.dir/base/ext to AVX2 reverse byte scan, and eliminating malloc in verin_hmac_sha256_hex speeds up encoding, scanning, and hashing.",
    metric: "nativeLatencyNs, throughputGBs, crossEngineParity",
    evidence:
      "6/6 bit-exact benchmarks: find_any_8delims_4KB 3,421 -> 275.6 ns (12.41x, 14.9 GB/s); path_dir_base_ext250 697.3 -> 73.9 ns (9.44x); hex_decode_4KB 1,506 -> 803.9 ns (1.87x, 10.2 GB/s); hex_encode_4KB 566.2 -> 327.9 ns (1.73x, 25.0 GB/s); sha256_hex_64B 1.07x; hmac_sha256_hex_4KB 1.06x (zero malloc). Portable -Werror + 8/8 3-engine tests pass.",
  },
  bet136_safe_wasm_direct_i32_bitwise_and_v128_bytes_suite: {
    status: "accretive",
    default: true,
    hypothesis:
      "Emitting direct i32 bitwise ops in Safe-WASM emitExprAsI32 (eliminating 6 f64<->i32 conversions per op) and implementing pure-WASM v128 SIMD linear-memory bytes.cmp, bytes.starts, bytes.ends, bytes.find.last, and bytes.utf8.valid eliminates JS host calls and unboxing overhead.",
    metric: "wasmSimdLatencyNs, testPassRate",
    evidence:
      "Safe WASM 4KB buffers + 4K u32[] loops (16/16 edge cases bit-exact): bytes.cmp 559,665 -> 1,433 ns (390.45x, 2.86 GB/s); bytes.starts+ends 614,530 -> 1,788 ns (343.75x); bytes.utf8.valid 309,158 -> 1,162 ns (266.01x, 3.52 GB/s); bytes.find.last 308,003 -> 2,869 ns (107.35x); bitMixU32 177,503 -> 59,161 ns (3.00x); xorU32 96,304 -> 49,993 ns (1.93x). 25/25 tests pass.",
  },
  bet137_ts_compiler_uint8array_bytewriter_and_zero_clone_target: {
    status: "accretive",
    default: true,
    hypothesis:
      "Replacing per-opcode uleb/sleb/f64/TextEncoder/Set array allocations and byte-by-byte number[] appendBytes in wasm-lm, wasm-emit, and wasm-rt-emit with growable Uint8Array ByteWriters (V8 SIMD TypedArray.set), shared FnMeta, and zero-clone target-match skipping accelerates WASM compilation while producing bit-exact binaries.",
    metric: "compileTimeMs, binaryExactness",
    evidence:
      "6/6 SHA-256 bit-exact WASM binaries across 3 steady-state runs: ip.verin emitWasm 11.40 -> 4.70 ms (2.43x); path.verin emitWasm 7.22 -> 3.17 ms (2.28x); server.verin emitWasm 15.72 -> 9.20 ms (1.71x); server.verin emitWasmRt 10.99 -> 8.39 ms (1.31x); ip.verin emitWasmRt 7.97 -> 6.24 ms (1.28x); path.verin emitWasmRt 4.13 -> 3.67 ms (1.12x).",
  },
  bet139_safe_wasm_v128_find_any_hex_and_geometric_alloc: {
    status: "accretive",
    default: true,
    hypothesis:
      "Implementing Safe-WASM v128 SIMD bytes.find.any (4-way i8x16.eq + 5..8 delim i8x16.swizzle nibble-LUT), v128 bytes.hex.encode (zero-copy LmStr) and 32->16B bytes.hex.decode, plus geometric lm_alloc memory growth eliminates JS boundary calls and O(N) memory.grow storms.",
    metric: "wasmSimdLatencyNs, testPassRate",
    evidence:
      "Safe WASM 4KB buffers: bytes.find.any(<=4) 212.16x; bytes.find.any(5..8) 177.86x; bytes.hex.encode 22.78x; bytes.hex.decode 7.15x. 9/9 tests pass.",
  },
  bet140_llvm_overflow_proof_i32_reductions: {
    status: "accretive",
    default: true,
    hypothesis:
      "Promoting overflow-proof loop-local integer reductions (count if cond { cnt += 1 }, bounded u8[]/s.byte(i) sum, and i32[]/u8[] min/max) from i64 to i32 inside hoisted LLVM fast loops unlocks 32-wide AVX2 vpcmpeqb+vpaddd and 32-wide memory-operand vpmaxsd/vpminsd.",
    metric: "nativeLatencyNs, throughputGBs, crossEngineParity",
    evidence:
      "LLVM Native anti-LICM 4K loops (Safe WASM == LLVM Native bit-exact): maxI32 787.9 -> 199.8 ns (3.94x, 82.0 GB/s AVX2 vpmaxsd); countEqU8 974.6 -> 284.9 ns (3.42x); countCharStr 986.2 -> 311.4 ns (3.17x); sumU8 451.8 -> 219.7 ns (2.06x). 16/16 tests pass.",
  },
  bet141_safe_wasm_v128_base64_and_cursor_digits_ident: {
    status: "accretive",
    default: true,
    hypothesis:
      "Implementing Safe-WASM v128 SIMD bytes.base64.encode/decode, bytes.base64.url.encode/decode (12B->16B Mula-Lemire swizzle), cursor.take.digits, and cursor.take.ident eliminates JS host boundary crossings on encoding and lexing hot paths.",
    metric: "wasmSimdLatencyNs, testPassRate",
    evidence:
      "Safe WASM (all edges bit-exact): takeDigits_320 23,143.7 -> 127.9 ns (180.95x, 2.50 GB/s); takeIdent_336 20,530.9 -> 146.2 ns (140.43x, 2.30 GB/s); b64UrlEnc_4KB 259,475.1 -> 3,352.5 ns (77.40x, 1.22 GB/s); b64Enc_4KB 361,386.9 -> 7,905.7 ns (45.71x); b64Dec_4KB 30,352.7 -> 6,525.8 ns (4.65x); b64UrlDec_4KB 19,855.9 -> 7,134.0 ns (2.78x). 21/21 tests pass.",
  },
  bet142_runtime_256bit_bitmap_nibble_lut_cursor_regex_and_avx2_rfind: {
    status: "accretive",
    default: true,
    hypothesis:
      "Adding shared AVX2/SSSE3/SIMD128 vpshufb/swizzle 2-table nibble-LUT (5..8 delims) and exact 256-bit bitmap lookup (9..256 bytes and anchored regex charclasses ^[...]+$/^[^...]+$) for cursor.take.until.any, cursor.skip.while.in, bytes.find.any, and str.matches, plus sharing AVX2 verin_rfind_byte_raw in verin_str_find_last_byte accelerates multi-byte scanning and regex validation.",
    metric: "nativeLatencyNs, throughputGBs, crossEngineParity",
    evidence:
      "8/8 bit-exact 4KB C runtime benchmarks (portable -Werror + 20/20 tests pass): str_matches_neg256 3,369.4 -> 315.3 ns (10.69x, 13.0 GB/s); str_matches_ascii 3,425.1 -> 358.5 ns (9.55x, 11.4 GB/s); cursor_skip_in_m16 2,751.3 -> 296.2 ns (9.29x, 13.8 GB/s); bytes_find_any_m16 2,558.0 -> 290.1 ns (8.82x, 14.1 GB/s); cursor_until_any_m16 2,559.6 -> 411.3 ns (6.22x); cursor_until_any_m6 2,665.4 -> 443.6 ns (6.01x); cursor_skip_in_m6 2,361.0 -> 400.9 ns (5.89x); str_find_last_byte 203.8 -> 106.7 ns (1.91x, 38.4 GB/s).",
  },
  bet143_safe_wasm_v128_3tier_scan_set_cursor_and_find_any: {
    status: "accretive",
    default: true,
    hypothesis:
      "Implementing a shared Safe-WASM v128 SIMD 3-tier scanner (1..4 4-way i8x16.eq, 5..8 2-table i8x16.swizzle nibble-LUT, >8 exact 256-bit i8x16.swizzle bitmap with zero-leak scratch) for cursor.take.until.any, cursor.skip.while.in, and bytes.find.any m>8 eliminates JS host crossings and scalar scans.",
    metric: "wasmSimdLatencyNs, testPassRate",
    evidence:
      "Safe WASM 3.8-4KB buffers (all edges bit-exact): takeUntilAny_m3 195,560.8 -> 1,595.0 ns (122.61x, 2.4 GB/s); skipWhileIn_m3 193,959.8 -> 1,671.3 ns (116.05x); findAny_m16 109,217.2 -> 2,129.2 ns (51.29x); skipWhileIn_m6 100,341.0 -> 2,302.2 ns (43.58x); takeUntilAny_m6 86,717.3 -> 2,699.0 ns (32.13x); takeUntilAny_m16 40,432.2 -> 2,117.6 ns (19.09x); skipWhileIn_m16 29,083.0 -> 1,685.5 ns (17.25x). 21/21 tests pass.",
  },
  bet144_llvm_branchless_tbuf_if_else_select_u32_minmax_and_cond_u8_sum: {
    status: "accretive",
    default: true,
    hypothesis:
      "Lowering hoisted typed-array conditional stores (if cond { a[i] = t } and if cond { a[i] = t } else { a[i] = e }) and 2-branch scalar assigns to branchless LLVM select inside fast-vec loops, plus extending overflow-proof i32 reductions to u32[] min/max (vpmaxud/vpminud) and conditional u8[]/str sums unlocks AVX2 auto-vectorization on clamp, ReLU, and unsigned reductions.",
    metric: "nativeLatencyNs, throughputGBs, crossEngineParity",
    evidence:
      "LLVM Native anti-LICM 4K/2K loops (Safe WASM == LLVM Native bit-exact): clampU8 2,594.0 -> 140.5 ns (18.46x, 58.3 GB/s R+W AVX2 vpminub); maxU32 996.5 -> 206.8 ns (4.82x, 79.2 GB/s AVX2 vpmaxud); sumCondU8 455.2 -> 254.2 ns (1.79x); reluF64 380.9 -> 338.4 ns (1.13x, 96.8 GB/s L1 R+W AVX2 vmaxpd). 20/20 tests pass.",
  },
  bet145_wasm_rt_v128_simd_loop_autovectorizer: {
    status: "accretive",
    default: true,
    hypothesis:
      "Adding a WebAssembly v128 SIMD auto-vectorizer for hoisted unit-stride loops in Fast i64 WASM (2x unrolled f64x2 dot/sum/SAXPY/elem/minmax, 32B/iter u8 extadd_pairwise sum, i8x16.eq+popcnt count, i8x16.min_u/max_u clamp, v128 bitwise xor/and/or, and 8-wide i32x4 signed/unsigned min/max) plus direct i32 bitwise ops overcomes V8 TurboFan's lack of WASM auto-vectorization.",
    metric: "wasmSimdLatencyNs, crossEngineParity",
    evidence:
      "Fast i64 WASM 4K loops (204/204 edge cases + 20/20 tests bit-exact): countEqU8 13,173.6 -> 884.5 ns (14.89x); clampU8 11,993.9 -> 856.4 ns (14.01x); sumU8 12,616.3 -> 1,185.2 ns (10.64x); xorU8 14,002.8 -> 1,345.5 ns (10.41x); maxU32 15,467.9 -> 2,866.2 ns (5.40x); maxI32 14,986.4 -> 2,807.0 ns (5.34x); dotF64 15,911.3 -> 5,793.5 ns (2.75x); saxpyF64 15,805.2 -> 7,587.3 ns (2.08x); maxF64 20,278.5 -> 10,348.8 ns (1.96x).",
  },
  bet146_safe_wasm_v128_simd_loop_autovectorizer_and_soa_fusion: {
    status: "accretive",
    default: true,
    hypothesis:
      "Adding a Safe-WASM v128 SIMD auto-vectorizer with upfront deterministic fuel-budget guarding and multi-statement (1..4) f64[]/soa Struct[] SAXPY+elementwise fusion accelerates user-written numeric and columnar particle loops in Safe WASM while preserving exact mid-loop fuel trapping.",
    metric: "wasmSimdLatencyNs, deterministicFuel, testPassRate",
    evidence:
      "Safe WASM 4K loops (10/10 bit-exact + exact fuel-limit trap verified + 26/26 tests pass): sumU8 19,395.0 -> 596.7 ns (32.50x, 6.86 GB/s); countEqU8 20,335.2 -> 848.6 ns (23.96x); clampU8 19,617.9 -> 879.3 ns (22.31x); xorU8 22,839.3 -> 1,284.3 ns (17.78x); maxU32 19,832.2 -> 2,433.4 ns (8.15x); maxI32 21,639.1 -> 3,253.7 ns (6.65x); dotF64 17,721.0 -> 5,521.0 ns (3.21x, 11.87 GB/s); soaStep 31,430.4 -> 10,997.2 ns (2.86x, 17.88 GB/s R+W = 362x cumulative vs pre-Bet 133); saxpyF64 19,620.2 -> 7,043.7 ns (2.79x); maxF64 19,625.0 -> 9,524.5 ns (2.06x).",
  },
  bet148_safe_wasm_v128_lmstr_string_suite: {
    status: "accretive",
    default: true,
    hypothesis:
      "Upgrading Safe-WASM v128 SIMD linear-memory string ops for LmStr (starts/ends, is.ascii, zero-copy trim/trim.start/trim.end, lower/upper, is.blank, eq.nocase) with exact single-instruction bitmask non-ASCII fallback to JS eliminates host bridge crossings on ASCII text workloads.",
    metric: "safeWasmStrLatencyNs, unicodeParity",
    evidence:
      "Safe WASM 4KB LmStr ops (20/20 Unicode LM=false/true checks + 24/24 tests pass): starts/ends 316.57x; is.ascii 241.56x; trim/trim.start/trim.end 26.34x (zero-copy LmStr view); lower/upper 22.87x; is.blank 13.46x; eq.nocase 11.32x. Also guarded 2-dot LM dispatch when this.lm is null.",
  },
  bet149_rt_simd_swisstable_uniq_and_lines: {
    status: "accretive",
    default: true,
    hypothesis:
      "Replacing O(N^2) list.uniq/unique/uniq_by_keys with a 16-way SSE2/WASM-SIMD128 SwissTable ctrl[] group prober and routing verin_method_call('lines') to single-slab AVX2 verin_str_lines eliminates quadratic scans and per-line heap allocations.",
    metric: "rtLatencyNs, portableBuildClean",
    evidence:
      "C11 runtime (portable -Werror clean, verin_rt.wasm 335K, 25/25 tests pass): list_uniq_str_1K 91.11x; list_uniq_int_2K 7.78x; list_uniq_by_keys_1K 4.79x; method_lines 4.72x.",
  },
  bet150_safe_wasm_lmstr_find_count_and_std_glob: {
    status: "accretive",
    default: true,
    hypothesis:
      "Enabling Safe-WASM v128 LmStr support in find/find.last/count (with UTF-16-safe ASCII checks) and optimizing pure-Verin packages/std/glob.verin to use single-pass firstMeta, fast pattern == text, and SIMD s.find('/', start) speeds up glob matching across all 3 engines.",
    metric: "globLatencyNs, crossEngineParity",
    evidence:
      "3-engine bit-exact parity (21/21 tests pass): safe_wasm_glob 3.90x; llvm_native_glob 1.88x; fast_wasm_glob 1.35x.",
  },
  bet151_rt_3way_crc32c_pclmul_and_xxhash64_lut: {
    status: "accretive",
    default: true,
    hypothesis:
      "Interleaving 3 independent hardware crc32q instruction streams with PCLMULQDQ GF(2) recombination in verin_bytes_crc32c saturates 3-cycle crc32 latency, and replacing snprintf with a 16-char LUT in verin_bytes_xxhash64 removes formatting overhead.",
    metric: "checksumThroughputGBs, portableBuildClean",
    evidence:
      "24/24 CRC32C boundary sizes bit-exact, portable -Werror clean, verin_rt.wasm 335K, 8/8 tests pass: crc32c_32KB 4,609.4 -> 1,674.6 ns (2.75x, 19.57 GB/s); crc32c_4KB 576.6 -> 233.3 ns (2.47x, 17.55 GB/s); xxh64_64B 2.84x; xxh64_4KB 1.20x (9.48 GB/s).",
  },
  bet152_safe_and_fast_wasm_v128_str_bitwise_threshold_condsum_relu: {
    status: "accretive",
    default: true,
    hypothesis:
      "Extending both Safe-WASM and Fast i64 WASM v128 SIMD auto-vectorizers with hoisted s.byte(i), bitwise scalar constants, u8[] if/else bitselect thresholds, conditional u8[]/str sums, and f64[] ReLU/clamp covers the next wave of user-written loops across both WASM backends.",
    metric: "wasmSimdLatencyNs, deterministicFuel, crossEngineParity",
    evidence:
      "Safe WASM / Fast i64 WASM (11/11 edge sizes + exact fuel trap + 26/26 tests pass): countCharStr_4K 57,930.5 -> 589.8 ns (98.22x, 6.94 GB/s) / 19,310.5 -> 502.1 ns (38.46x, 8.16 GB/s); condSumU8_4K 28,944.7 -> 681.8 ns (42.45x) / 26,423.1 -> 1,452.4 ns (18.19x); thresholdU8_4K 31,738.1 -> 929.0 ns (34.16x) / 29,508.6 -> 1,018.9 ns (28.96x); xorConstU8_4K 33,520.7 -> 995.5 ns (33.67x) / 18,027.4 -> 1,008.5 ns (17.88x); reluF64_2K 12,524.6 -> 3,345.3 ns (3.74x) / 6,445.3 -> 3,039.7 ns (2.12x).",
  },
  bet153_llvm_and_wasm_rt_direct_zero_alloc_simd_calls: {
    status: "accretive",
    default: true,
    hypothesis:
      "Emitting direct zero-allocation calls to verin_bytes_find_any/find_bytes/xor/hex_encode/base64_encode/utf8_valid/xxhash32/xxhash64 and verin_cursor_take_digits/take_ident/take_until_any/skip_while_in in LLVM Native and Fast i64 WASM eliminates per-call VerinList args allocation and string-dispatch overhead.",
    metric: "llvmAndFastWasmLatencyNs, crossEngineParity",
    evidence:
      "Bit-exact across LLVM Native & Fast i64 WASM (25/25 tests pass): bytesFindAny LLVM 2,650.7 -> 466.8 ns (5.68x), Fast WASM 3,631.2 -> 863.2 ns (4.21x); cursorTokens LLVM 785.0 -> 260.8 ns (3.01x), Fast WASM 451.5 -> 237.1 ns (1.90x); bytesCodec LLVM 1,139.9 -> 670.7 ns (1.70x), Fast WASM 1,709.3 -> 584.7 ns (2.92x).",
  },
  bet154_wasm_rt_columnar_soa_and_multi_stmt_v128_fusion: {
    status: "accretive",
    default: true,
    hypothesis:
      "Implementing columnar soa Struct[] layout (VerinStruct of contiguous VerinTypedBufs), column hoisting, and multi-statement (1..4) f64x2 SAXPY/elementwise v128 fusion in Fast i64 WASM brings 3-engine parity and full SIMD fusion to particle/ECS workloads.",
    metric: "fastWasmSoaLatencyNs, crossEngineParity",
    evidence:
      "Fast i64 WASM (20/20 tests pass, bit-exact with Safe WASM): multiF64Step_4K 7,460.9 -> 4,709.1 ns/iter (1.58x, 27.8 GB/s R+W); soaStep_4K fixed from OOM/wrong-result to 4,785.3 ns/iter (27.4 GB/s R+W); soaPushLen fixed 200 -> 209.",
  },
  bet155_rt_simd_multichar_split_and_uri_decode: {
    status: "accretive",
    default: true,
    hypothesis:
      "Upgrading multi-char verin_str_split with single-pass AVX2/SSE2/WASM-SIMD128 dual-mask hit collection + single-slab allocation (and empty-sep delegation to AVX2 verin_str_chars), plus upgrading verin_str_uri_decode with a 256B hex LUT, SIMD 32B/16B % scan, and single-pass ASCII tracking speeds up HTTP/URL parsing.",
    metric: "rtSplitAndUriLatencyNs, crossEngineParity, portableBuildClean",
    evidence:
      "3-engine bit-exact edge cases + portable -Werror clean + verin_rt.wasm 336K (also fixed Fast WASM uri.* METHOD_SUB_NS): split_empty_1KB 6,532.3 -> 289.4 ns (22.57x); split_crlf_4KB 2,016.0 -> 740.3 ns (2.72x); split_csv2_4KB 4,681.1 -> 1,900.9 ns (2.46x); uri_decode_dense 2,604.0 -> 1,419.7 ns (1.83x); uri_decode_sprs 173.3 -> 151.6 ns (1.14x, 13.5 GB/s).",
  },
  bet157_safe_wasm_v128_bytes_find_bytes_and_str_replace_1b: {
    status: "accretive",
    default: true,
    hypothesis:
      "Adding Safe-WASM v128 dual-mask first+last-byte search (bytes_find_bytes for u8[] bytes.find.bytes and ASCII LmStr find/indexOf) and v128.bitselect 1B->1B str_replace_1b (with zero-copy on miss and UTF-8 ASCII guard) eliminates host bridge calls on substring search and character replacement.",
    metric: "safeWasmStrLatencyNs, unicodeParity",
    evidence:
      "Safe WASM 4KB buffers (LM == NoLM Unicode parity + 21/21 tests pass): bytesFindBytes_4KB 246,723 -> 545.3 ns (452.45x, 7.5 GB/s); strReplace1b_4KB 80,484 -> 623.2 ns (129.15x, 6.6 GB/s); strReplaceMiss_4KB 6,005 -> 240.2 ns (25.00x, 17.1 GB/s); strFindMulti_4KB 2,379 -> 668.7 ns (3.56x, 6.1 GB/s).",
  },
  bet158_safe_and_fast_wasm_v128_int_sum_scale_copy_fill_thresh: {
    status: "accretive",
    default: true,
    hypothesis:
      "Extending both Safe-WASM and Fast i64 WASM v128 auto-vectorizers with overflow-proof i64x2 i32[]/u32[] sums (8 ints/iter), f64[]/soa scalar affine scaling, 32B/iter unit-stride copy and constant fill, and f64[]/soa if/else bitselect thresholds covers the next tier of user-written loops.",
    metric: "wasmSimdLatencyNs, deterministicFuel, crossEngineParity",
    evidence:
      "Safe WASM / Fast i64 WASM (12 edge sizes bit-exact + deterministic fuel trap + 21/21 tests pass): copyFillU8_4K 89.14x (33.2 GB/s) / 19.72x (43.1 GB/s); sumU32_4K 16.24x / 3.40x; sumI32_4K 13.79x / 2.75x; threshF64_2K 10.06x / 2.15x (30.0 GB/s); scaleF64_4K 9.55x (34.1 GB/s) / 2.30x (33.1 GB/s).",
  },
  bet159_rt_simd_swisstable_verin_map_and_o1_lru_evict: {
    status: "accretive",
    default: true,
    hypothesis:
      "Upgrading VerinMap/LruMap with a 16-way SSE2/WASM-SIMD128 SwissTable ctrl[] metadata array co-allocated with buckets[] (with 16B mirrored tail), O(1) LRU eviction via stored node.bucket_idx, and single-slab verin_map_keys_raw cuts cache misses on map lookups and LRU churn.",
    metric: "rtMapLatencyNs, crossEngineParity, portableBuildClean",
    evidence:
      "C11 runtime (portable -Werror + ASAN/UBSAN/LSan + 8/8 v06-stdlib-perf incl. CoW transact rollback pass): map68_miss_5.6K 29.40 -> 8.30 ns (3.54x); map_get_miss_4K 22.95 -> 6.80 ns (3.38x); map_keys_4K 69.9 -> 37.5 us (1.87x); lru_churn_512 106.9 -> 60.7 ns (1.76x).",
  },
  bet160_safe_wasm_v128_str_is_int_and_uri_encode_decode: {
    status: "accretive",
    default: true,
    hypothesis:
      "Implementing Safe-WASM v128 str_is_int, 6-op i8x16.swizzle 256-bit bitmap str_uri_encode with fused 16B store+skip, and fused v128 str_uri_decode (falling back to JS on %80..%FF for exact UTF-8 validation) eliminates host calls on URL/query parsing.",
    metric: "safeWasmUriLatencyNs, unicodeParity",
    evidence:
      "Safe WASM (LM == NoLM ASCII/Unicode/invalid escapes + 21/21 tests pass): uriDecodePlain_4K 88.21x (16.4 GB/s); uriEncodePlain_4K 27.27x (6.3 GB/s); strIsInt 17.33x (8.2 GB/s); uriDecodeDense_2K 4.44x; uriEncodeDense_1.6K 2.70x.",
  },
  bet161_rt_6op_vpshufb_bitmap_uri_encode: {
    status: "accretive",
    default: true,
    hypothesis:
      "Replacing 20-op range comparisons and per-segment memcpy in scan_uri_unreserved and verin_str_uri_encode with a 6-op AVX2/SSSE3/WASM-SIMD128 vpshufb/swizzle 256-bit ASCII bitmap and fused 32B/16B store+drain eliminates register pressure and inner copy overhead.",
    metric: "rtUriEncodeLatencyNs, throughputGBs, portableBuildClean",
    evidence:
      "C11 runtime (4-engine bit-exact on all 127 ASCII bytes + UTF-8, portable -Werror clean, verin_rt.wasm 336K): uri_enc_dense_2K 5,547.8 -> 1,556.7 ns (3.56x); uri_enc_plain_4K 329.7 -> 196.0 ns (1.68x, 20.90 GB/s); uri_enc_sparse_4K 485.0 -> 370.5 ns (1.31x, 11.06 GB/s).",
  },
  bet162_llvm_and_wasm_rt_direct_zero_alloc_bitset_and_map: {
    status: "accretive",
    default: true,
    hypothesis:
      "Exposing direct C runtime entrypoints for BitSet (set, clear, test, count, first.one, first.zero, and/or), generic 0-arg count (verin_val_count0), and Map/LruMap (peek, evict) and lowering them directly in LLVM Native and Fast i64 WASM (also removing the obsolete VERIN_REC_MAP list-alloc branch on Map set/del in Fast WASM) eliminates per-call VerinList allocations.",
    metric: "llvmAndFastWasmLatencyNs, crossEngineParity",
    evidence:
      "3-engine bit-exact parity + portable -Werror + 17/17 tests pass (incl. CoW transact rollback): bitsetHotLoop (non-foldable) LLVM 74,317 -> 771.0 ns/rep (96.39x, 1.00 ns/op), Fast WASM 103,745.7 -> 7,729.1 ns/rep (13.42x); bitsetOps Fast WASM 3.76x, LLVM 1.72x; mapOps LLVM 2.18x, Fast WASM 1.92x; lruOps Fast WASM 2.20x, LLVM 1.33x.",
  },
  bet163_safe_wasm_v128_lm_bitset: {
    status: "accretive",
    default: true,
    hypothesis:
      "Representing local BitSet in Safe-WASM linear memory (kind=6, 16B-padded zero-filled buffer) with v128 i8x16.popcnt + extadd_pairwise count, v128.any_true/not first.one/first.zero, and v128.and/or binops (with automatic JS fallback for durable VerinBitSetObj handles) eliminates host calls on bitset workloads.",
    metric: "safeWasmBitsetLatencyNs, crossEngineParity",
    evidence:
      "Safe WASM (edge sizes 0..256 + mixed local/durable + decodeLm view return + transact rollback + 14/14 tests pass): bitsetHotLoop 727,329.9 -> 10,576.1 ns/rep (68.77x); bitsetFirst4K 2,732.2 -> 111.9 ns/rep (24.42x); bitsetCount4K 1,825.3 -> 164.2 ns/rep (11.12x); bitsetBinop4K 8,228.0 -> 807.5 ns/rep (10.19x).",
  },
  bet164_safe_wasm_v128_xxhash32_and_zero_copy_lmstr_strip_before_after: {
    status: "accretive",
    default: true,
    hypothesis:
      "Implementing 4-lane i32x4 SIMD lm_bytes_xxhash32 (16B/iter, zero JS copy) and zero-copy 16B LmStr slices for strip.prefix/strip.suffix/before/after with O(1) cached ASCII flag (bit 1 on LmStr) keeps chained string parsing and hashing entirely inside Safe-WASM linear memory.",
    metric: "safeWasmHashAndStrLatencyNs, unicodeParity",
    evidence:
      "Safe WASM (14 xxhash32 edge lengths + ASCII/Unicode/miss parity + 24/24 tests pass): xxhash32_64B 11,306.8 -> 39.8 ns/rep (284.09x, 1.61 GB/s); xxhash32_4KB 280,381.5 -> 1,310.2 ns/rep (214.00x, 3.13 GB/s); beforeAfter4K 11,186.7 -> 944.3 ns/rep (11.85x, 8.7 GB/s); headerChain 10,228.9 -> 1,003.8 ns/rep (10.19x); stripPfxSfx 11,422.7 -> 1,713.6 ns/rep (6.67x).",
  },
  bet165b_rec_swisstable_reverted: {
    status: "dilutive",
    default: false,
    hypothesis:
      "Adding a 16-way SSE2/WASM-SIMD128 SwissTable ctrl[] array after VerinRec entries[] (cap >= 16) might speed up plain record lookups as it did for indirect-node VerinMap.",
    metric: "rtRecHitAndMissLatencyNs",
    evidence:
      "REJECTED & REVERTED: Measured rec_miss_4K 23.62 -> 11.85 ns (1.99x faster) and rec_miss_68pct 29.73 -> 15.09 ns (1.97x faster), but REGRESSED rec_hit_4K 21.45 -> 40.64 ns (1.89x slower) and rec_del_reins_512 15.22 -> 28.79 ns (1.89x slower) because VerinRec stores entries inline (probe-0 direct hit in 1 cache line) whereas SwissTable adds a serial ctrl[] -> ctz -> entries[] dependency. Reverted cleanly.",
  },
  bet165_safe_wasm_xxhash64_v128_hex_and_slicing4_crc32: {
    status: "accretive",
    default: true,
    hypothesis:
      "Implementing 4-lane native i64 lm_bytes_xxhash64 with a 6-op v128 i8x16.swizzle 16-char lowercase hex LmStr encoder and slicing-by-4 lm_bytes_crc32_s4 (with lazy .rodata tables emitted only when crc32/crc32c is used) eliminates JS BigInt allocations and Uint8Array host copies in Safe WASM.",
    metric: "safeWasmChecksumThroughputGBs, crossEngineParity",
    evidence:
      "Safe WASM (18 edge lengths 0..131 bit-exact with Fast i64 WASM + 9/9 tests pass): xxh64_4KB 571,151.3 -> 732.9 ns/rep (779.30x, 5.59 GB/s); xxh64_64B 22,678.9 -> 43.9 ns/rep (516.60x, 1.46 GB/s); crc32c_4KB 343,107.4 -> 5,895.4 ns/rep (58.20x, 695 MB/s); crc32_4KB 281,564.4 -> 5,962.1 ns/rep (47.23x, 687 MB/s).",
  },
  bet167_3engine_bsearch_heap_and_simd_reverse: {
    status: "accretive",
    default: true,
    hypothesis:
      "Adding Safe-WASM linear-memory lm_tbuf_bsearch, lm_tbuf_heap_push/pop, and v128 i8x16.swizzle lm_reverse (eliminating O(N^2) JS copies), C runtime AVX2/SSE2/WASM-SIMD128 TypedBuf reversal (also fixing a pre-existing Fast/LLVM tbuf.reverse() parity bug) with zero redundant memset and specialized i32/f64/u32 bsearch/heap kernels, and direct zero-alloc LLVM/Fast WASM heap.push/pop and unboxed i64 bsearch eliminates host boundary and allocation overhead across all 3 engines.",
    metric: "bsearchNs, heapSortNs, reverseThroughputGBs, crossEngineParity",
    evidence:
      "3-engine bit-exact parity (22/22 tests pass, portable -Werror clean): bsearch4K Safe 8,152,223 -> 5,934.2 ns (1,373.77x), LLVM 5,726.6 -> 2,973.2 ns (1.93x); strReverse4K Safe 121,246.6 -> 897.2 ns (135.14x, 4.56 GB/s); heapSort512 Safe 28,003,835 -> 283,183 ns (98.89x), Fast 351,778 -> 42,837 ns (8.21x), LLVM 280,846 -> 37,667 ns (7.46x); tbufReverse4K fixed broken Fast/LLVM parity (0 -> 8190), Safe 4,371 ns (3.75 GB/s).",
  },
  bet168_safe_wasm_swar_parse_int_hex_and_zero_call_null: {
    status: "accretive",
    default: true,
    hypothesis:
      "Implementing Lemire/Mula 8-digit SWAR i64 lm_str_parse_dec and 1..13-digit lm_str_parse_hex in Safe WASM plus lowering boxed `x == null` / `x != null` to 1-instruction `i32.eqz` / `i32.ne 0` (handle 0 is exclusively null/undefined) eliminates JS host calls and regex parsing overhead.",
    metric: "safeWasmParseNs, crossEngineParity",
    evidence:
      "Safe WASM (20/20 edge cases 3-engine bit-exact parity, 34/34 tests pass including <10KB TCP HTTP binary check): parseHexBatch 7,503.0 -> 895.1 ns (8.38x); parseU64Batch 3,902.3 -> 648.8 ns (6.01x); parseI64Batch 6,056.8 -> 1,323.0 ns (4.58x).",
  },
  bet169_safe_fast_wasm_f32x4_autovec_pminmax_u8diff_and_f64cmp_fix: {
    status: "accretive",
    default: true,
    hypothesis:
      "Adding f32[] loop hoisting (ek=8) and 8-wide f32x4 SIMD auto-vectorization (SAXPY, elementwise, scale, full-f64-precision f64x2.promote_low_f32x4 sum/dot, copy/fill, ReLU/clamp, min/max, bitselect threshold), upgrading f32x4/f64x2 ReLU/min/max to 1-instruction pmin/pmax, adding 32B/iter 2-array u8[] equal/diff count, and fixing the latent f64CmpOp opcode bug (0x41..0x46 -> 0x47..0x4c) delivers massive single-precision float and diff-count speedups in both Safe and Fast WASM.",
    metric: "f32SimdSpeedup, u8DiffNs, f64ThreshExactParity",
    evidence:
      "Safe & Fast WASM 3-engine parity (34/34 tests pass; fixed live f64ThreshExact bug safe=0/fast=0 -> 7/7 matching llvm=7): f32Thresh4K Fast 56,854.7 -> 1,370.3 ns (41.49x), Safe 106,214.4 -> 3,398.7 ns (31.25x); f32ScaleCopy4K Safe 259,175.8 -> 7,009.4 ns (36.98x), Fast 129,495.0 -> 3,672.4 ns (35.26x); f32ReluMax4K Fast 50,849.3 -> 1,760.2 ns (28.89x), Safe 114,000.3 -> 4,924.0 ns (23.15x); f32Saxpy4K Fast 73,020.3 -> 2,835.5 ns (25.75x), Safe 137,382.1 -> 5,645.4 ns (24.34x); f32Sum4K Safe 57,517.2 -> 2,067.8 ns (27.82x), Fast 24,741.2 -> 1,968.3 ns (12.57x); f32Dot4K Safe 90,982.9 -> 4,667.9 ns (19.49x), Fast 45,948.1 -> 3,844.0 ns (11.95x); u8Diff4K Safe 21,552.6 -> 834.9 ns (25.81x, 12.8 GB/s steady), Fast 4,351.4 -> 1,156.9 ns (3.76x).",
  },
  bet170_wasm_i32x4_bitwise_cidr_autovec_and_branchless_std_ip: {
    status: "accretive",
    default: true,
    hypothesis:
      "Adding a general 8-wide i32x4 bitwise-mask/CIDR/2-array count auto-vectorizer in Safe and Fast WASM (evaluating arbitrary &, |, ^ trees over hoisted u32[]/i32[] arrays and scalars via v128.and/or/xor + i32x4.eq/ne + i32x4.bitmask + popcnt) and rewriting std/ip cidrV6MatchCount as a single branchless .bor(...) expression closes the 5x-24x WASM-vs-LLVM CIDR table gap while preserving full LLVM AVX2 vectorization.",
    metric: "cidrV4Ns, cidrV6Ns, crossEngineParity",
    evidence:
      "3-engine parity across 4096-rule CIDR tables (28/28 tests pass including high-bit IPv4 & 8-array IPv6 stdlib tests): cidrV6Bench Safe 59,507.0 -> 4,853.2 ns (12.26x), Fast 23,765.3 -> 4,520.3 ns (5.26x), LLVM 3,137.6 -> 3,127.0 ns (0% regression); cidrV4Bench Safe 20,566.5 -> 2,334.5 ns (8.81x), Fast 4,438.8 -> 1,739.7 ns (2.55x), LLVM 868.7 -> 827.1 ns (1.05x).",
  },
  bet170b_std_path_norm_simd_find_slash_reverted: {
    status: "reverted",
    default: false,
    hypothesis:
      "Calling SIMD p.find(\"/\", i) inside packages/std/path.verin norm() on remaining spans >= 16..64 bytes would accelerate 245B POSIX path normalization across all 3 engines.",
    metric: "pathNormShortNs, pathNormLong245Ns",
    evidence:
      "REJECTED & REVERTED: Speeded up Safe WASM pathNormLong245 (100,022 -> 81,724 ns, 1.22x) and Fast WASM pathNormLong245 (6,694 -> 4,683 ns, 1.43x), but REGRESSED LLVM Native pathNormLong245 (1,345 -> 1,544 ns, -13%) and Fast WASM pathNormShort (1,125 -> 1,464 ns, -23%) because POSIX path segments average ~10 bytes where verin_str_index_of call setup costs more than inline byte scanning. Reverted cleanly.",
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
