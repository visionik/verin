# Verin SIMD Optimization Accretive Bet Ledger (Bets 94+)

> Generated from the code registry. Lifecycle: **`bet`** (`default: false`) → **`accretive`** (`default: true`) | **`dilutive`** (`default: false`) → **`banked`** (flag removed into core).
> Toggle at runtime with `VERIN_SIMD_BETS=+name,-other` · `VERIN_SIMD_BETS=all` (skips `dilutive`) · `VERIN_SIMD_BETS=baseline`.

| Stage | Count | Default |
|---|---:|---|
| **Accretive** (proven, live) | 41 | `true` |
| **Banked** (folded into core) | 0 | core |
| **Open Bets** (testing) | 0 | `false` |
| **Dilutive** (rejected tombstones) | 3 | `false` |

## Unit Economics Scorecard

- **Scorecard version:** `1.0`
- **Minimum sample floor:** `20`

| Kind | Metric | Direction | Rule |
|---|---|---|---|
| Guardrail | `testPassRate` | higher | Full test suite pass rate (Safe WASM, Fast wasm-rt, LLVM Native, ASAN/UBSAN/LSan, parity) |
| Guardrail | `clangWarnings` | lower | clang --analyze -Wall -Wextra -Werror warnings on runtime/verin_rt.c & runtime/verin_posix.c |
| Guardrail | `crossEngineParity` | higher | Bit-exact parity across Safe WASM, Fast wasm-rt (SIMD128), and LLVM Native (SSE2/SSSE3/AVX2) |
| Objective | `nativeLatencyNs` | lower | LLVM Native (x86_64 SSE2/SSSE3/AVX2) per-operation latency |
| Objective | `wasmSimdLatencyNs` | lower | WASM SIMD128 (Safe WASM wasm-lm and Fast wasm-rt) per-operation latency |
| Objective | `throughputGBs` | higher | Effective data-processing throughput on bulk buffers/strings/typed arrays |

## Accretive (Live Defaults) (41)

| Bet | Metric | Evidence |
|---|---|---|
| `bet94_tbuf_avx2_hoist_path_ip_wat_v128` | nativeLatencyNs, wasmSimdLatencyNs, crossEngineParity | std/ip.cidrMatchCount (1024 rules): 2,145 -> 203-213 ns (0.208 ns/rule, 10.56x faster via 16-wide AVX2 vpand/vpcmpeqd/vpaddq). std/path.norm 245B clean path: 100.7 ns vs 711.5 ns C (7.07x faster). 3/3 simd-stdlib parity tests pass. |
| `bet95_simd_json_escape_and_decode` | nativeLatencyNs, clangWarnings | 9.1 KB JSON payload: json_encode 27,327 -> 18,627 ns (1.47x, -31.8%); json_decode 34,259 -> 10,650 ns (3.22x, -68.9%). 0 clang --analyze -Werror warnings; llvm-parity tests pass. |
| `bet96_simd_ascii_nocase_utf8_casefold` | nativeLatencyNs, throughputGBs | 1 KB inputs: str_is_ascii 580.0 -> 27.6 ns (21.0x), str_eq_nocase 1,656.4 -> 89.4 ns (18.5x), bytes_utf8_valid 515.6 -> 24.2 ns (21.3x), str_lower 83.8 -> 67.8 ns (1.24x). 8/8 v06-stdlib-perf tests pass. |
| `bet97_simd_bytes_count_xor_findlast_findany` | nativeLatencyNs, wasmSimdLatencyNs | 4 KB buffers: bytes_count 505.1 -> 157.9 ns (3.20x), bytes_xor4 637.9 -> 277.2 ns (2.30x), bytes_find_last 8.1 -> 5.5 ns (1.47x). Rebuilt verin_rt.wasm; v06-stdlib-perf passes. |
| `bet98_simd_hex_base64_encode_lazy_hash` | nativeLatencyNs, wasmSimdLatencyNs, crossEngineParity | 4 KB buffers: hex_encode 17,148.1 -> 2,097.6 ns (8.18x), hex_decode 14,563.0 -> 1,400.4 ns (10.40x), base64_encode 15,671.1 -> 1,057.0 ns (14.83x). Bit-exact across all 256 byte values and invalid lanes on WASM & LLVM. |
| `bet99_simd_base64_decode_and_tbuf_fill` | nativeLatencyNs, throughputGBs | base64_decode 4 KB: 13,610.0 -> 2,175.7 ns (6.26x). tbuf_fill 4K u32 (16 KB): 17,166.5 -> 433.2 ns (39.63x, 37.8 GB/s). Rebuilt verin_rt.wasm; verified WASM + LLVM parity. |
| `bet100_llvm_rw_tbuf_hoist_autovec` | nativeLatencyNs, throughputGBs | 4K element pure .verin loops: f64[] SAXPY 5,415.4 -> 1,435.6 ns (3.77x, ~67 GB/s AVX2 FMA); u32[] XOR 3,946.1 -> 785.7 ns (5.02x, ~61 GB/s AVX2 vpxor). Verified aliased in-place and OOB fallback. |
| `bet101_simd_split_blank_replace_skipws` | nativeLatencyNs, throughputGBs | split_byte_len 4 KB: 4,119.5 -> 165.1 ns (24.95x). is_blank 1 KB: 1,186.3 -> 54.2 ns (21.89x). replace 1B->1B 4 KB: 11,247.8 -> 203.2 ns (55.35x, 20 GB/s). Cursor tests pass. |
| `bet102_hw_vpshufb_swizzle_and_tbuf_reductions` | nativeLatencyNs, throughputGBs | x64 i8x16.swizzle asm reduced 92 -> 27 lines (4 vector instructions). tbuf u8[4K] sum 141.7 ns (28.9 GB/s); i32[4K] min 456.8 ns (35.9 GB/s). 3/3 simd-stdlib tests pass. |
| `bet103_simd_uri_encode_decode_wasm_b64` | nativeLatencyNs, wasmSimdLatencyNs | uri_encode 1 KB clean: 1,484.2 -> 96.4 ns (15.40x); mixed: 1,598.7 -> 341.4 ns (4.68x). uri_decode 1 KB: 1,092.6 -> 249.8 ns (4.37x). wasm-rt base64 roundtrip 4 KB: 46,229 -> 19,028 ns (2.43x). |
| `bet104_simd_first_last_substring_search` | nativeLatencyNs, wasmSimdLatencyNs | indexOf('\r\n\r\n') in 1.7 KB HTTP: 441.8 -> 157.5 ns (2.81x). indexOf('</html>') in 4.2 KB HTML: 1,964.7 -> 380.3 ns (5.17x). |
| `bet105_llvm_durable_tbuf_and_str_byte_hoist` | nativeLatencyNs, crossEngineParity | Durable CIDR table 1K rules: 2,154.7 -> 200.6 ns (10.74x faster, 0.196 ns/rule). Durable transact rollback verified intact; 7/7 simd-stdlib tests pass. |
| `bet106_safe_wasm_v128_cursor_streq_and_is_int` | wasmSimdLatencyNs, nativeLatencyNs, testPassRate | Safe-WASM 2 KB buffers: lm_cursor_skip_until 260 ns, lm_cursor_skip_ws 336 ns, lm_str_eq 305 ns. 13/13 v05-perf-primitives + wasm-lm-safety tests pass. |
| `bet108_aesni_pclmul_gcm_and_avx2_chacha20` | nativeLatencyNs, wasmSimdLatencyNs, crossEngineParity | 4 KB payloads: aes256_gcm 506,883 -> 5,260 ns (96.37x faster, -98.96%); chacha20_xor 13,567 -> 2,428 ns (5.59x, 1.69 GB/s); chacha20_poly1305 16,863 -> 6,228 ns (2.71x). Bit-exact RFC vectors across Safe WASM, Fast wasm-rt, and LLVM Native. |
| `bet109_avx2_8way_blake3_and_simd_salsa20` | nativeLatencyNs, wasmSimdLatencyNs, throughputGBs | blake3_8KB 19,689 -> 3,889 ns (5.06x, 2.11 GB/s); blake3_32KB 77,502 -> 15,984 ns (4.85x, 2.05 GB/s); blake3_1KB 2,163 -> 1,358 ns (1.59x); scrypt(1024,8,1) 2,602 -> 2,069 us (1.26x). Bit-exact parity across all 3 engines. |
| `bet110_simd_reverse_list_has_find_last_bitset` | nativeLatencyNs, throughputGBs, crossEngineParity | str_find_last 4KB 16,001 -> 346 ns (46.26x); str_reverse 4KB 3,798 -> 177 ns (21.44x, 23.1 GB/s); list_has 1K 4,386 -> 246 ns (17.82x, 33.3 GB/s); list_reverse 1K 5,305 -> 586 ns (9.05x); bitset_first_one 64K 2.65x; bitset_count 64K 1.31x. |
| `bet111_simd_cursor_scanners_and_str_trim` | nativeLatencyNs, wasmSimdLatencyNs | cursor_skip_while_500B 582 -> 39.0 ns (14.93x); str_trim_padded_267B 249 -> 21.4 ns (11.62x); cursor_until_any_1KB 1,276 -> 121 ns (10.58x); cursor_take_ident_60B 133 -> 49.7 ns (2.68x); cursor_until_any_24B 47.1 -> 39.3 ns (1.20x). |
| `bet112_llvm_8array_and_stencil_autovec_ipv6` | nativeLatencyNs, crossEngineParity | Pure .verin 1,024-rule 128-bit IPv6 CIDR table (std/ip.cidrV6MatchCount): 3,162 -> 604 ns (5.23x, 0.590 ns/rule). 4K f64 3-point stencil (a[i-1]/a[i]/a[i+1]): 9,482 -> 1,587 ns (5.98x, ~41 GB/s AVX2 FMA). 4/4 simd-stdlib 3-engine parity tests pass. |
| `bet113_safe_wasm_lm_memfill_and_v128_sums` | wasmSimdLatencyNs, testPassRate | Safe WASM 4K buffers: fill_u8 96,120 -> 1,350 ns (71.21x); sum_u8 24,422 -> 1,585 ns (15.41x); sum_u32 31,259 -> 3,014 ns (10.37x). 13/13 v05-perf-primitives + wasm-lm-safety tests pass. |
| `bet114_ts_lexer_simd_indexof_and_lut` | throughputGBs, testPassRate | 72.2 KB across 6 real .verin files (18,047 tokens, 100% golden span parity): 7,016 -> 1,880 us (3.73x faster, 10.3 -> 38.4 MB/s). Weapon #5 2,052-input parser fuzzer worst-case dropped 186.2 -> 25.0 ms (7.45x); 17/17 ASAN/UBSAN/LSan/fuzz tests pass. |
| `bet115_pclmul_crc32_simd_path_clean_and_ipv4_lut` | nativeLatencyNs, throughputGBs, crossEngineParity | crc32_32KB 34,793 -> 1,912 ns (18.2x, 17.2 GB/s); crc32_4KB 4,378 -> 262 ns (16.7x, 16.0 GB/s); path_norm_clean_245B 907 -> 23.9 ns (38.0x); ip_parse_v4 30.7 -> 25.8 ns (1.19x). All 13 CRC32 lengths & 3-engine parity tests bit-exact. |
| `bet116_simd_tbuf_u8_u32_f32_minmax_sum_and_list_sum` | nativeLatencyNs, throughputGBs, crossEngineParity | 4K typed arrays: tbuf_u8_min 17,039 -> 140.5 ns (121.27x, 29.2 GB/s); tbuf_u32_max 15,999 -> 508 ns (31.50x, 32.3 GB/s); tbuf_f32_min 19,480 -> 765 ns (25.45x); tbuf_f32_sum 15,417 -> 814 ns (18.94x); list_num_sum 2K 7,967 -> 769 ns (10.37x). 12/12 perf-primitives pass. |
| `bet118_simd_str_chars_lines_and_list_minmax_compact` | nativeLatencyNs, crossEngineParity | str.chars 6,577 -> 544 ns (12.10x); list.min/max 9,216 -> 800 ns (11.52x); list.compact 9,073 -> 1,504 ns (6.03x); str.lines 3,151 -> 1,026 ns (3.07x). Zero warnings across native + portable builds. |
| `bet119_llvm_soa_columnar_avx2_hoist_and_unboxed_accum` | nativeLatencyNs, throughputGBs, crossEngineParity | 4,096-particle 'soa Particle[]' step + sum in pure .verin: 327,604.1 -> 9,398.7 ns/call (34.86x faster, -97.1%, 27.9 GB/s). 4/4 simd-stdlib + SoA parity tests pass. |
| `bet120_simd_str_split_slab_and_streaming_ssse3_sha256` | nativeLatencyNs, crossEngineParity | verin_str_split_byte (>63 tokens) 5,361 -> 2,132 ns (2.51x); verin_sha256_raw 23,530 -> 17,556 ns (1.34x). Crypto 3-engine parity verified. |
| `bet121_simd_json_decoder_and_zero_scan_list_join` | nativeLatencyNs, crossEngineParity | json_decode_15KB 73,520 -> 42,651 ns (1.72x); verin_list_join 4,166 -> 2,030 ns (2.05x). llvm-parity verified. |
| `bet122_safe_wasm_v128_tbuf_avg_and_minmax` | wasmSimdLatencyNs, testPassRate | Safe WASM 4K arrays: min_u8 430,654 -> 2,114 ns (203.69x); max_i32 380,210 -> 1,148 ns (331.29x); min_u32 470,516 -> 1,252 ns (375.72x); max_f64 368,217 -> 3,573 ns (103.06x); avg_f64 430,943 -> 3,291 ns (130.95x). 17/17 tests + 19 edge cases pass. |
| `bet123_llvm_branchless_avx2_fused_pipe_over_tbuf_and_soa` | nativeLatencyNs, throughputGBs, crossEngineParity | LLVM Native 4K arrays: directSumF64 26,192 -> 375.4 ns (69.77x, 87.3 GB/s); whereAvgI32 54,647 -> 932.8 ns (58.58x); mapSumF64 22,433 -> 640.5 ns (35.02x, 51.2 GB/s); whereMapSumF64 15,958 -> 638.7 ns (24.99x, 51.3 GB/s); whereCountF64 17,862 -> 829.2 ns (21.54x); soaWhereMapSum 24,249 -> 1,130.5 ns (21.45x); lambdaWhereMap 26,275 -> 1,319.3 ns (19.92x). 13/13 tests pass. |
| `bet124_avx2_4way_poly1305_curve25519_fe_mul_and_sha512` | nativeLatencyNs, throughputGBs, crossEngineParity | poly1305_4KB 5,048 -> 1,659 ns (3.04x, 2.47 GB/s); chacha20_poly1305_4KB 8,389 -> 3,919 ns (2.14x, 1.05 GB/s); x25519 691.5 -> 254.4 us (2.72x); ed25519_sign 3,650 -> 888.5 us (4.11x); ed25519_verify 2,282 -> 886.7 us (2.57x); sha512_32KB 110,860 -> 98,785 ns (1.12x). All 8/8 3-engine crypto parity tests bit-exact. |
| `bet125_4blk_karatsuba_ghash_8blk_aesni_and_midstate_pbkdf2` | nativeLatencyNs, throughputGBs, crossEngineParity | ghash_4KB 3,550 -> 874.4 ns (4.06x, 4.68 GB/s); ghash_32KB 27,155 -> 6,858 ns (3.96x, 4.78 GB/s); aes256_gcm_4KB 5,531 -> 2,351 ns (2.35x on top of Bet 108 = 215.6x total, 1.74 GB/s AEAD); pbkdf2_sha256_2000 2,947 -> 1,179 us (2.50x); hmac_sha256_4KB 22,940 -> 19,283 ns (1.19x). 8/8 3-engine crypto parity tests bit-exact. |
| `bet126_safe_wasm_v128_bytes_eq_xor_find_count` | wasmSimdLatencyNs, testPassRate | Safe WASM 4KB u8[]: bytes.eq 464,831 -> 1,347 ns (345.03x); bytes.xor(same) 508,613 -> 2,114 ns (240.59x); bytes.find 198,927 -> 2,014 ns (98.78x); bytes.count 295,252 -> 3,675 ns (80.35x); bytes.xor(4B mask) 282,872 -> 4,415 ns (64.07x). 21/21 parity tests pass. |
| `bet127_safe_wasm_zero_host_lm_fused_pipes_and_v128_f32` | wasmSimdLatencyNs, testPassRate | Safe WASM 4K arrays: whereCountF64 1,003 ms -> 11.2 us (89,849x); mapSumF64 745 ms -> 16.8 us (44,271x); whereMapSumF64 716 ms -> 18.9 us (37,890x); soaWhereMapSum 732 ms -> 21.2 us (34,608x); whereAvgI32 676 ms -> 21.5 us (31,411x); f32[] sum 354 -> 4.30 us (82.3x); f32[] max 404 -> 4.91 us (82.4x). 14/14 parity tests pass. |
| `bet129_wasm_rt_zero_alloc_unboxed_fused_pipes` | wasmSimdLatencyNs, crossEngineParity | Fast i64 WASM 4K arrays: whereMapSumF64 15.37x; whereAvgI32 10.16x; whereCountF64 9.74x; mapSumF64 9.69x. 17/17 3-engine parity tests pass. |
| `bet130_llvm_affine_strided_hoist_fma_and_branchless_select` | nativeLatencyNs, throughputGBs, crossEngineParity | LLVM Native anti-LICM 4K loops: handwrittenMaxF64 5,830 -> 372.3 ns (15.66x, 88.0 GB/s AVX2 vmaxpd); handwrittenSumPos 8,951 -> 888.7 ns (10.07x, 36.9 GB/s); rgbaLuma 4,035 -> 677.4 ns (5.96x); dotProductF64 6,207 -> 1,084.2 ns (5.72x, 60.4 GB/s AVX2 FMA); complexDot 4,682 -> 1,584.2 ns (2.96x, 41.4 GB/s). 26/26 tests pass. |
| `bet131_single_pass_simd_str_replace_and_swar_int_parse` | nativeLatencyNs, crossEngineParity | replace_url_4KB 10,353 -> 1,847 ns (5.61x); replace_crlf_4KB 3,753 -> 1,298 ns (2.89x); replace_1to3_4KB 2,875 -> 1,341 ns (2.14x); parse_i64_x8 197.6 -> 100.1 ns (1.97x); parse_u64_x8 140.7 -> 76.1 ns (1.85x); parse_hex_x8 156.6 -> 127.9 ns (1.22x). Portable -Werror + 13/13 tests pass. |
| `bet132_wasm_rt_loop_invariant_affine_tbuf_hoisting` | wasmSimdLatencyNs, crossEngineParity | Fast i64 WASM 4K loops: xorU32 67,260 -> 7,183 ns (9.36x); saxpyF64 24,952 -> 4,789 ns (5.21x); dotProductF64 33,968 -> 7,585 ns (4.48x); stencilF64 58,579 -> 14,643 ns (4.00x); rgbaLuma 13,392 -> 3,555 ns (3.77x). 16/16 3-engine parity tests pass. |
| `bet133_safe_wasm_affine_tbuf_and_soa_hoisting` | wasmSimdLatencyNs, crossEngineParity | Safe WASM 4K loops: soaStep 4,272,011 -> 33,743 ns (126.60x); stencilF64 191,229 -> 25,409 ns (7.53x); saxpyF64 146,535 -> 28,877 ns (5.07x); dotProductF64 96,186 -> 24,539 ns (3.92x); rgbaLuma 52,673 -> 23,135 ns (2.28x); xorU32 132,766 -> 67,967 ns (1.95x). 17/17 tests pass. |
| `bet134_2digit_u8_lut_direct_json_fmt_and_avx2_base64` | nativeLatencyNs, throughputGBs, crossEngineParity | 12/12 bit-exact benchmarks: json_encode_u8_4KB 78,910 -> 4,614 ns (17.10x); crypto_b64_dec_4KB 17,025 -> 1,011 ns (16.84x, 5.4 GB/s); crypto_b64_enc_4KB 6,876 -> 581 ns (11.83x, 7.0 GB/s); json_encode_u32_4KB 280,108 -> 54,998 ns (5.09x); intlist_1K 3.34x; f64_1K 3.18x; i32_4KB 2.82x; to_str_ints 2.04x; str_builder_int 1.99x; bytes_b64_dec 1.97x; bytes_b64_enc 1.79x; json_encode_str_4KB 1.76x (8.9 GB/s). Portable -Werror + 27/27 tests pass; verin_rt.wasm shrank 332K -> 330K. |
| `bet135_avx2_hex_nibble_lut_find_any_simd_path_and_streaming_hmac` | nativeLatencyNs, throughputGBs, crossEngineParity | 6/6 bit-exact benchmarks: find_any_8delims_4KB 3,421 -> 275.6 ns (12.41x, 14.9 GB/s); path_dir_base_ext250 697.3 -> 73.9 ns (9.44x); hex_decode_4KB 1,506 -> 803.9 ns (1.87x, 10.2 GB/s); hex_encode_4KB 566.2 -> 327.9 ns (1.73x, 25.0 GB/s); sha256_hex_64B 1.07x; hmac_sha256_hex_4KB 1.06x (zero malloc). Portable -Werror + 8/8 3-engine tests pass. |
| `bet136_safe_wasm_direct_i32_bitwise_and_v128_bytes_suite` | wasmSimdLatencyNs, testPassRate | Safe WASM 4KB buffers + 4K u32[] loops (16/16 edge cases bit-exact): bytes.cmp 559,665 -> 1,433 ns (390.45x, 2.86 GB/s); bytes.starts+ends 614,530 -> 1,788 ns (343.75x); bytes.utf8.valid 309,158 -> 1,162 ns (266.01x, 3.52 GB/s); bytes.find.last 308,003 -> 2,869 ns (107.35x); bitMixU32 177,503 -> 59,161 ns (3.00x); xorU32 96,304 -> 49,993 ns (1.93x). 25/25 tests pass. |
| `bet137_ts_compiler_uint8array_bytewriter_and_zero_clone_target` | compileTimeMs, binaryExactness | 6/6 SHA-256 bit-exact WASM binaries across 3 steady-state runs: ip.verin emitWasm 11.40 -> 4.70 ms (2.43x); path.verin emitWasm 7.22 -> 3.17 ms (2.28x); server.verin emitWasm 15.72 -> 9.20 ms (1.71x); server.verin emitWasmRt 10.99 -> 8.39 ms (1.31x); ip.verin emitWasmRt 7.97 -> 6.24 ms (1.28x); path.verin emitWasmRt 4.13 -> 3.67 ms (1.12x). |

## Banked (Permanent Core) (0)

_None._

## Open Bets (Opt-in) (0)

_None._

## Dilutive (Rejected Tombstones) (3)

| Bet | Metric | Evidence |
|---|---|---|
| `bet120b_xxhash32_sse41_reverted` | nativeLatencyNs | REJECTED & REVERTED: Measured 793.8 -> 1,235.3 ns (-35% slower) on x86_64 because pmulld latency (10 cycles / 2 uops) exceeds 4-way scalar 32-bit imul throughput. Reverted cleanly to scalar. |
| `bet121b_json_escape_avx2_reverted` | nativeLatencyNs | REJECTED & REVERTED: Measured 34,194 -> 35,174-38,128 ns (icache bloat + YMM setup overhead on short 2..5B JSON object keys). Reverted cleanly to SSE2+SIMD128. |
| `bet131b_scrypt_avx2_xor_reverted` | nativeLatencyNs | REJECTED & REVERTED: Measured 2,292 -> 2,470 us (flat/noisy, clang -O3 already auto-vectorizes the 16-word XOR loop). Reverted cleanly. |
