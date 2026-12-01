# Verin SIMD Optimization Accretive Bet Ledger (Bets 94+)

> Generated from the code registry. Lifecycle: **`bet`** (`default: false`) → **`accretive`** (`default: true`) | **`dilutive`** (`default: false`) → **`banked`** (flag removed into core).
> Toggle at runtime with `VERIN_SIMD_BETS=+name,-other` · `VERIN_SIMD_BETS=all` (skips `dilutive`) · `VERIN_SIMD_BETS=baseline`.

| Stage | Count | Default |
|---|---:|---|
| **Accretive** (proven, live) | 22 | `true` |
| **Banked** (folded into core) | 0 | core |
| **Open Bets** (testing) | 0 | `false` |
| **Dilutive** (rejected tombstones) | 0 | `false` |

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

## Accretive (Live Defaults) (22)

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

## Banked (Permanent Core) (0)

_None._

## Open Bets (Opt-in) (0)

_None._

## Dilutive (Rejected Tombstones) (0)

_None._
