# Verin v0.8 Overnight Accretive Bet Ledger (Cycles 73-92)

> Generated from the code registry. Lifecycle: **`bet`** (`default: false`) → **`accretive`** (`default: true`) | **`dilutive`** (`default: false`) → **`banked`** (flag removed into core).
> Toggle at runtime with `VERIN_ACCRETIVE_BETS=+name,-other` · `VERIN_ACCRETIVE_BETS=all` (skips `dilutive`) · `VERIN_ACCRETIVE_BETS=baseline`.

| Stage | Count | Default |
|---|---:|---|
| **Accretive** (proven, live) | 20 | `true` |
| **Banked** (folded into core) | 0 | core |
| **Open Bets** (testing) | 0 | `false` |
| **Dilutive** (rejected tombstones) | 0 | `false` |

## Unit Economics Scorecard

- **Scorecard version:** `2.0`
- **Minimum sample floor:** `20`

| Kind | Metric | Direction | Rule |
|---|---|---|---|
| Guardrail | `testPassRate` | higher | Full test suite pass rate (Safe WASM, Fast wasm-rt, LLVM Native, ASAN/UBSAN/LSan, formal exports) |
| Guardrail | `clangWarnings` | lower | clang --analyze -Wall -Wextra -Werror warnings on runtime/verin_rt.c & runtime/verin_posix.c |
| Guardrail | `primerBytes` | lower | AGENT_PRIMER static size budget (<= 3,100 B) |
| Objective | `nativeLatencyNs` | lower | LLVM Native per-operation latency on stdlib, quantifiers, loops, and JSON/snapshot encoding |
| Objective | `wasmRtLatencyNs` | lower | Fast wasm-rt per-operation latency |
| Objective | `dxAxCoverage` | higher | LSP completions/hover/quick-fixes, CLI UX flags, static checks, and zero-vtable protocol hooks |
| Objective | `safetyBugsEliminated` | higher | Real memory-corruption, parity, and fail-closed runtime bugs caught and guarded with regression tests |

## Accretive (Live Defaults) (20)

| Bet | Metric | Evidence |
|---|---|---|
| `cycle73_site_inspect_pop_lmtag` | safetyBugsEliminated, dxAxCoverage, testPassRate | Fixed Safe WASM static-string memory corruption on list.pop() when LM active; fixed pathDir('/') POSIX parity; Playground Ex #10 (11.1 KB, 76 states verified, 1/1 simulate test); live verin-lang.org /docs/v07-features 200 OK; 8/8 service+website tests pass. |
| `cycle74_std_glob_fastpaths` | nativeLatencyNs, wasmRtLatencyNs | 100% parity across 12 glob patterns. LLVM Native: 244.9 ms -> 9.6 ms (-96.1%, 25.5x faster; 30.87x faster than V8 TS 296.8 ms and 1.04x faster than hand-written C 10.0 ms). Fast wasm-rt: 428.9 ms -> 34.9 ms (-91.9%, 12.3x faster). |
| `cycle75_std_path_ip_zeroalloc` | nativeLatencyNs, wasmRtLatencyNs | 100% parity across all path/IPv4/IPv6/CIDR vectors. path.* LLVM: 23.5 ms -> 18.6 ms (-20.9%, 2.82x vs V8 TS, 0.75x of C). ip.* LLVM: 22.0 ms -> 21.8 ms (5.61x vs V8 TS), wasm-rt: 73.5 ms -> 68.1 ms (-7.3%). |
| `cycle76_bb_fuel_coalesce_while_dedup` | nativeLatencyNs, wasmRtLatencyNs | LLVM Native: glob 9.2 -> 7.2 ms (-21.7%, 39.90x vs V8 TS, 1.39x vs C), ip 21.8 -> 16.8 ms (-22.9%, 7.27x vs V8 TS), path 18.6 -> 16.9 ms (-9.1%, 3.17x vs V8 TS). Fast wasm-rt: ip -17.2%, glob -11.3% (matching C 1:1 at 28.3 ms vs 28.2 ms). |
| `cycle77_impl_display_protocol` | dxAxCoverage, testPassRate | Verified 100% 3-engine parity (Safe WASM == Fast wasm-rt == LLVM Native) + verifyWasm BFS + Lean 4/TLA+/Z3 + purity rejection diagnostics in test/impl-protocols.test.ts. |
| `cycle78_impl_encode_protocol` | dxAxCoverage, safetyBugsEliminated | Verified secret-field redaction in json.encode(ApiKey) across Safe WASM, Fast wasm-rt, and LLVM Native with 0 secret leakage and 0 runtime vtables. |
| `cycle79_impl_decode_protocol` | dxAxCoverage, safetyBugsEliminated | Verified valid & adversarial invalid JSON boundary decoding across Safe WASM, Fast wasm-rt, LLVM Native, and verifyWasm BFS (0 state corruption on invalid payloads). |
| `cycle80_safe_wasm_local_var_and_let_warn` | safetyBugsEliminated, dxAxCoverage | Verified `var` inside pure fn/view stays strictly local (zero leakage into snapshot.rootVars) and stray `let` emits actionable DX warning. |
| `cycle81_lsp_v08_completions_hover` | dxAxCoverage, testPassRate | All v0.7/v0.8 completions, host fn postcondition hover (even mid-edit!), and stdlib ip.cidr.has/is.loopback/is.private completions verified in test/lsp-v08.test.ts. |
| `cycle82_lsp_v08_quickfixes` | dxAxCoverage, testPassRate | All 1-click quick-fixes (let removal, pure insertion, one_for_one->oneForOne, max_restarts->maxRestarts, on_escalate->onEscalate, ip.cidrHas->ip.cidr.has) verified in test/lsp-v08.test.ts. |
| `cycle83_editor_grammars_impl` | dxAxCoverage | Updated editors/nova/Verin.novaextension/Syntaxes/Verin.xml, extension.json (0.3.1), and editors/vscode/syntaxes/verin.tmLanguage.json; all JSON/XML validated. |
| `cycle84_wasm_lm_full_lmtag_audit` | safetyBugsEliminated, testPassRate | Guarded 5 unguarded linear-memory helpers in src/wasm-lm.ts + fallback in src/wasm-emit.ts & src/host.ts; verified in test/wasm-lm-safety.test.ts + 8/8 v06-stdlib-perf tests. |
| `cycle85_llvm_quantifier_fuel_hoist` | nativeLatencyNs, safetyBugsEliminated | 100,000 steps checking `invariant forall i in 0..256: slots[i] >= 0 && slots[i] <= 1000`: 33.94 ms (339.4 ns/step) -> 24.22 ms (242.2 ns/step), -28.6% (1.40x faster), 100% 3-engine parity. |
| `cycle86_static_flow_supervise_checker` | dxAxCoverage, safetyBugsEliminated | Verified compile-time errors on window: 0s and warnings on empty/single-node restForOne flows; 3/3 simulate-supervise-inspect tests pass. |
| `cycle87_cli_test_filter_seed_json` | dxAxCoverage, safetyBugsEliminated | Verified `verin test file.verin --filter alpha --seed 99 --json` outputs clean structured JSON, overrides simulate seed, and resolves local module imports. |
| `cycle88_verin_fmt_v08_reflexes` | dxAxCoverage, testPassRate | Verified `formatVerin(formatVerin(s)) === formatVerin(s)` across host fn, impl Display, forall, transient var, and simulate/mock with automatic reflex cleanup. |
| `cycle89_diff_and_docgen_v08` | dxAxCoverage, safetyBugsEliminated | Verified HOST_FN_ADDED, HOST_FN_SIGNATURE_CHANGED, HOST_FN_CONTRACT_WEAKENED detection and clean markdown tables (0 leaked __impl_ internals); 13/13 diff/dx-ax/scxml tests pass. |
| `cycle90_runtime_fast_json_encoder` | nativeLatencyNs, wasmRtLatencyNs, clangWarnings | 40,000 JSON encodes: 93.90 ms (2347.6 ns/op) -> 18.66 ms (466.5 ns/op), -80.1% latency (5.03x faster!). Rebuilt runtime/verin_rt.wasm (245 KB); clang --analyze -Wall -Wextra -Werror: 0 warnings. |
| `cycle91_docs_dist_browser_esm` | primerBytes, dxAxCoverage, testPassRate | Browser ESM smoke test verified impl Display/Encode in browser-entry.js; 3/3 token-budget tests + 4/4 website tests pass; 0 em/en-dashes in docs. |
| `cycle92_grand_certification` | testPassRate, clangWarnings, primerBytes | 20/20 bets promoted as ACCRETIVE (0 dilutive/reverted, 0 regressions); full npm test, clang --analyze -Werror, and npm pack --dry-run certified green. |

## Banked (Permanent Core) (0)

_None._

## Open Bets (Opt-in) (0)

_None._

## Dilutive (Rejected Tombstones) (0)

_None._
