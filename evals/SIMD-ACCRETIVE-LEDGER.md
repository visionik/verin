# Verin SIMD Optimization Accretive Bet Ledger (Bets 94+)

> Generated from the code registry. Lifecycle: **`bet`** (`default: false`) → **`accretive`** (`default: true`) | **`dilutive`** (`default: false`) → **`banked`** (flag removed into core).
> Toggle at runtime with `VERIN_SIMD_BETS=+name,-other` · `VERIN_SIMD_BETS=all` (skips `dilutive`) · `VERIN_SIMD_BETS=baseline`.

| Stage | Count | Default |
|---|---:|---|
| **Accretive** (proven, live) | 13 | `true` |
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

## Accretive (Live Defaults) (13)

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

## Banked (Permanent Core) (0)

_None._

## Open Bets (Opt-in) (0)

_None._

## Dilutive (Rejected Tombstones) (0)

_None._
