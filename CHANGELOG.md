# Changelog

All notable changes to **Verin** (formerly StateScript) will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.9.3] - 2026-12-06

### Added
- **Self-Hosted `verinc` Fastpath, `#49` `sys.*` Parity, and `--backend=strafe`:**
  - Unboxed `i64` scalar analysis and direct `VerinTypedBuf` `i32[]`/`u8[]` indexing in `compiler/llvm_emit.verin`, cutting `verinc2 bench --compact` from 1,382.5 ms to 446.2 ms (3.10x faster, beating warm Node 22 / V8 at 500 ms) while preserving a byte-identical 3-stage LLVM IR fixed point.
  - Full `#49` `sys.ffi`, `sys.mem`, `sys.thread`, `c"..."`, `unit(raw)`, `struct(c)`, `extern "C"`, machineless `export "C" fn`, and LIFO `defer` support in `compiler/`, with default-deny quarantine and zero `verin_sys_*` symbols in pure Verin binaries.
  - Optional pure-Verin Strafe native object backend (`verinc build --backend=strafe --strafe-bin=...`): self-hosts all 11 modules of `verinc` (212 functions, 2.74 MB IR) into a bit-exact Stage 2 == Stage 3 ELF64 `.o` fixed point in 305.2 ms (20.84x faster than `clang -O2` at 6,360.2 ms).
- **CI, Release Automation, and Developer Tooling:**
  - Added GitHub OIDC Trusted Publishing release workflow (`.github/workflows/release.yml`) with automated native `verinc-linux-x64` and `verinc-darwin-arm64` GitHub Release assets.
  - Added a `macos-latest` ARM64 native job in `.github/workflows/ci.yml` covering `#49` `sys.*`, Mach-O linking, and self-hosted `verinc`.
  - Updated `AGENT_PRIMER`, `docs/language-spec.md`, LSP completions/keywords, Nova (`0.3.3`) and VS Code (`0.1.2`) grammars, and `verin-lang.org`.

### Fixed
- **LLVM IR `with_ctx` Policy Lookup (`src/llvm-emit.ts`):** Fixed `this.ir.program.policies` -> `this.ir.checked.program.policies`, achieving 247/247 (100%) compilation across all `corpus/ports/`, `ports/`, `examples/`, and `website/` `.verin` files on Safe WASM, Fast WASM, and LLVM IR.
- **`match target` Preservation & Target Shadowing (`src/index.ts`, `src/checker.ts`, `src/target.ts`):** Normalized string target shorthands (`"llvm"`, `"native"`, `"wasm"`, `"formal"`), preserved `match target` for downstream LLVM and formal emitters when no explicit target is passed to `compile()`, and prevented `target` parameter/local shadowing from being constant-folded.
- **SMT-LIB2 Fallback View Sort (`src/verify.ts`):** Fixed `exprToSmtTyped` so unmodeled fallback expressions in non-Bool `define-fun` views emit `smtDefaultForSort(sort)` instead of Bool `true`, fixing Z3 verification on mixed-view models.

## [0.9.2] - 2026-12-05

### Added
- **Quarantined Native `sys` Capability Tier (`use sys.ffi`, `use sys.mem`, `use sys.thread`, #49):**
  - Idiomatic Verin native FFI surface with zero `@` decorators: compile-time `if` / `match` on `target.*` (top-level declaration splicing and dead-branch pruning before type-checking), `unit(raw)`, `struct(c)` / `struct(c, packed)` / `struct(c, align: N)`, `extern "C"` (`from "lib"`, `from framework("Name")`, `from static("lib")`, `as "sym"`, `var` out-parameters), machineless `export "C" fn`, `c"..."` static NUL-terminated strings (interior NUL rejected at lex time), exact 64-bit hex/binary literals (`>52`-bit `BigInt` preservation), and LIFO `defer` execution in LLVM native builds.
  - Pure-TS C-ABI layout and register-lowering engine (`src/c-abi.ts`): x86-64 System V eightbyte classification (`byval` / `sret`) and ARM64 AAPCS64 HFA (`[N x float/double]`) + `<=16B` `[2 x i64]` + `indirect` / `sret`, verified live against Clang on Linux x86-64 and Apple Clang 21.0.0 on macOS ARM64.
  - Native `sys.ffi` and `sys.mem` (`src/sys-llvm.ts`, `runtime/verin_sys.c`): `sys.ffi.cstr.{with,alloc,free,read}`, `sys.ffi.{str.read,bytes.read,errno}`, `sys.mem.{alloc,free,map,unmap,view,copy,fill,zero,ptr,sizeof,alignof}`, `MemView` (`.len`, `.ptr`, `[lo..hi]`, `.as.*`, `.write.*`, `.volatile.*`), and `Ptr[T]` / `PtrMut[T]` (including direct field projection into `struct(c)`).
  - Native `sys.thread` and lock-free `Atomic[T]` (`src/sys-llvm.ts`, `runtime/verin_sys.c`): `sys.thread.{spawn,name,id,sleep,yield,fence}`, `Thread` (`join`, `detach`, `pin`, `name`), `Mutex` (`lock`, `unlock`, `try.lock`, `with`, `free`), `Cond` (`wait` with optional `timeout:`, `notify.one`, `notify.all`, `free`), and LLVM hardware `Atomic[T]` (`load`, `store`, `swap`, `cas`, `cas.weak`, `fetch.{add,sub,and,or,xor}` with `.relaxed` / `.acquire` / `.release` / `.acq_rel` / `.seq`).
  - Strict quarantine enforced: `sys.*` is forbidden in WASM builds, rejected without `use sys.*`, denied in native builds without explicit `--allow-cap`, and pure Verin binaries (`caps: none`) link zero `verin_sys_*` symbols.
- **Self-Hosted `verinc` Compiler Tree (`compiler/`):**
  - Merged `spike/verinc-selfhost` into `main`, adding the Verin-written self-hosted compiler modules (`compiler/`) and bootstrap test suites (`test/self-hosted-spike.test.ts`, `test/selfhost-bootstrap.test.ts`).

### Fixed
- **macOS C11 & Mach-O Native Runtime (`#50`, `runtime/verin_{rt,pool,posix,sys}.c`):** Defined `_DARWIN_C_SOURCE 1` on Apple targets and replaced undefined weak extern declarations with weak default stubs in `runtime/verin_rt.c` and `runtime/verin_pool.c` so native builds without `verin_posix.c` link cleanly on macOS ARM64.
- **Match-Arm Local Reassignment & Float Coercion (`#51`):** Fixed `walkStmtTree` across `src/ir.ts`, `src/llvm-emit.ts`, and `src/wasm-rt-emit.ts` so locals and params reassigned inside `match`, `repeat`, and block expressions are never falsely hoisted or mis-typed; added `f64.truncSat32` / `f64.truncSat`, outlined fast WASM helpers (`-31%` size), and parallel LLVM sharding (`2.24x` faster).
- **`soa Struct[]` in Struct/Object Fields (`#48`):** Fixed `soa Struct[]` field access and `Cursor.pos` bounds across Safe WASM, Fast i64 WASM, and LLVM Native.

## [0.9.1] - 2026-12-04

### Added
- **Portable CLI & Compile-Time Docopt (`os.args()`, `packages/std/cli.verin`, `grammar Name : docopt`):**
  - `os.args()` returns the raw argument vector across Safe WASM, CLI (`verin run ... -- <args>`), browser, and LLVM Native (`runtime/verin_posix.c`).
  - `packages/std/cli.verin` provides dynamic runtime CLI parsing (`cli.parse`, `cli.help`).
  - `grammar Name : docopt <<<docopt ... docopt>>>` provides compile-time typed CLI specs with `os.args() | parse(Name)`, static flag/arg/subcommand typo checking, verbatim `--help`, and `verin doc` CLI tables.
- **Comma-Separated `match` Patterns (`200, 201, 204 => "ok"`):**
  - Comma-separated multi-patterns in `match` expressions and statements, deprecating `|` in `match` patterns with compiler warnings and `verin fmt` auto-migration.
- **11-Chapter Interactive Tutorial (Chapters 0 to 10, 32 Live Cells) & Playground Presets:**
  - Expanded `verin-lang.org/tutorial` with What/Why/How/WOW Concept Primer cards, full Harel/W3C SCXML compound statecharts (`history`, 100% pass rate on ported W3C SCXML tests), and a dedicated Chapter 9 on inline WebAssembly Anywhere (`wasm { ... }` Tier 1 safe scalar/`v128` SIMD and Tier 2 `unsafe wasm { ... }` 16-byte/cycle scanner compiled to WASM bytecode or LLVM IR).
  - Updated `src/skill.ts` (`AGENT_PRIMER`), `src/lsp.ts` (`0.9.1`), Nova & VS Code grammars, `docs/language-spec.md`, and `/playground` presets (`docopt-cli`, `wasm-anywhere`).

### Fixed
- Fixed `src/std-linker.ts` stdlib pipe verb rewriting inside `PipeExpr`, trailing-slash route normalization in `website/native-server.verin` / `website/server.verin`, and Safe WASM string `match` lowering.

## [0.9.0] - 2026-12-03

### Added
- **Light-OOP TP7-slim (`unit`, strict `interface { ... }`, omitted-signature `impl { ... }`, value `struct` methods & embedding, #23):**
  - **Strict TP7 Units:** `unit <name>` files require an explicit top-level `interface { ... }` block with signature-only `fn` and `struct` method declarations, plus `impl { ... }` for private helpers/types and deferred bodies. Public functions and methods in `impl { ... }` may omit `pure`, `(params)`, and `: returnType` (`fn Store.get.cost { ... }`), inheriting their exact signature from `interface { ... }` as the single source of truth. Existing flat `.verin` modules remain 100% backward compatible.
  - **Dotted Function Names & Value Struct Methods:** Dotted `fn` names (`pure fn get.cost(...)`), value `struct` methods (`self`, `var self`, static constructors), single static embedding (`struct PromoStore(Store)` with `super.*`), `readonly` and `private` field visibility enforcement, and struct `invariant` runtime lowering across Safe WASM, Fast i64 WASM, LLVM Native, `--mode raw` stripping, and Lean 4 / TLA+ / Z3 prover export.
  - **Unified Leading-`.` Idiom & Field Punning:** Non-nested `with <unit|struct> { .member }` blocks (preserving pipe `.` subjects), `.Enum` shorthand across all 6 typed contexts, struct/record field punning (`Item { taxRate, basePrice }`), `verin fmt` roundtrip/idempotency, and `///` unit/interface/struct/method docgen + doctests.
- **Agent-First CLI Tooling (`verin doc --interface` & `verin check --fix`, #30):**
  - **`verin doc --interface <file|dir> [--json]`:** Emits a compact, signature-only API view of any `.verin` file, `unit`, or directory (structs, visibility, invariants, method/fn signatures, enums, states, views, `///` summaries) with zero `impl { ... }` leakage.
  - **`verin check --fix <file> [--json]`:** Auto-applies safe mechanical fixes (removes `let`, rewrites `===`/`!==`, migrates legacy bitwise operators, normalizes JS/Python method aliases without touching strings/comments/raw blocks, and generates missing deferred `impl { ... }` method/fn stubs).
  - **Machine-Readable `Expected` / `Try` JSON Hints:** Every error emitted by `verin check --json` now includes structured `expected`, `try`, and `hint` (`Expected: ...; Try: ...`) fields.
- **Compiler Codegen Optimizations:**
  - Automatic `br_table` / LLVM `switch` jump-table lowering for dense integer/enum `match` expressions and `f64` bitcast intrinsics across Safe WASM, Fast i64 WASM, and LLVM Native.

### Fixed
- **Static Zero-Data-Race Hardening (`checkNoConcurrentMutation`, #24):** Closed 3 race-check gaps for `parallel`, `race`, and `| par(...)` branches: closed-world transitive `fn` durable mutation analysis, enclosing handler-local capture protection (while allowing fresh branch-local temps and shadowed loop vars), and in-place mutation detection on captured collections/structs (`index_assign`, mutating methods like `.push`/`.set`, mutable `var` params including `var self` struct methods, and `while`/`repeat`/`match` nesting).

## [0.8.0] - 2026-12-03

### Added
- **First-Class Portable Native SIMD & Unified Bitwise Methods (#20, Phases 0-3 + Portable Crypto-SIMD):**
  - **Unified Bitwise Methods (Phase 0):** `.and`, `.or`, `.xor`, `.not`, `.and.not`, `.shl`, type-directed `.shr`, and `.shr.u` across Safe WASM, Fast i64 WASM, LLVM Native, `verin fmt` auto-migration, and Lean 4 / TLA+ / Z3 prover export.
  - **64B-Aligned SIMD Memory & Auto-SoA (Phase 1):** 64B-aligned `VerinTypedBuf` with 64B zeroed tail slack and arena slab guard zones (ASAN+UBSAN+LSan verified), Auto-SoA for non-escaping primitive `Struct[]`, and static unboxed typed lists & packed `bool[]`.
  - **24 Vector Types & 6 Mask Types (Phase 2):** Full 128/256/512-bit SIMD (`u8x16`..`f64x8`, `boolx2`..`boolx64`), FMA, saturating ops, reductions, and SIMD function parameters/returns with 3-engine + prover parity.
  - **Safe Tails, Shuffles, Casts, & Portable Crypto-SIMD (Phase 3):** `load.pad`, `store.part`, `swizzle`, `slide`, `zip`/`unzip`, `.to.<T>()`, `.as.<T>()`, `.lo()`/`.hi()`/`T.join`, plus portable `u8x16.aes.enc`/`enclast` and `u64x2.clmul` lowering to x86-64 AES-NI/PCLMULQDQ, ARM64 Crypto/PMULL, constant-time WASM SIMD128 (`i8x16.swizzle` balanced reduction tree + branchless Karatsuba `i64.mul`), and zero-C-dep portable LLVM SW fallbacks.
- **100% Pure-Verin System Library (`8,044 LOC` across 12 modules in `packages/std/*.verin`) & Zero C Crypto:**
  - Migrated the entire system library (`bytes`, `checksum`, `collections`, `crypto`, `cursor`, `data`, `encoding`, `glob`, `ip`, `json`, `path`, `str`) to single-source `.verin` via tree-shaking `src/std-linker.ts` with strict lexical isolation from user durable variables.
  - **Retired `runtime/verin_s2_rt.inc` completely (`4,687 -> 0 LOC`, -100%)** and deleted all remaining C cryptography (`runtime/verin_rt.c` down to `7,778 LOC` with 0 crypto algorithms in C; **`runtime/verin_rt.wasm` shrunk -51.5% from `347,987 B` to `168,735 B` / `164.8 KB`**).
  - **100% of cryptography is now pure `.verin` and beats the retired C runtime:** AES-256-GCM (**`1.92 GB/s`** Native = **1.07x** faster than C AES-NI+PCLMULQDQ; **3.66x** faster & constant-time on FastWASM), ChaCha20-Poly1305 (**`0.95 GB/s`** Native / **`61 MB/s`** FastWASM), 8-way SIMD BLAKE3 (**`1.61 GB/s`**), SHA-256, SHA-512, HMAC, HKDF, PBKDF2, scrypt, Curve25519 (X25519 + Ed25519), and `crypto.eq`.
- **Race-Free Concurrency, Native Multi-Machine `flow` Supervisor & Parallel Worker Pools (#19):**
  - Native POSIX parallel worker pool (`runtime/verin_pool.c`, `src/native-flow.ts`), WASM worker pool (`src/wasm-pool.ts`, `src/wasm-pool-worker.ts`), hardened subprocess cancellation & stderr draining (`runtime/verin_posix.c`, `src/shell-worker.ts`), and flow capability attenuation & supervision.
- **Automatic Compiler Zero-Copy & SIMD Optimizations (applies automatically to all user code):**
  - Automatic zero-copy `return buf.str()` move (`verin_tbuf_to_str_move`), read-only `bytes(str)` view (`verin_tbuf_view_str`), and static full-overwrite `u8[n]` / `u8[n*k]` / `u8[n+const]` zero-`memset` allocation (`verin_tbuf_new_uninit_u8`, reaching **`11.79 GB/s`** across warm SIMD stdlib kernels).
  - Generalized monotonic bounded `while` hoisted-fuel fast-path, scalar & SIMD typed-buffer `(dp, len)` hoisting (unlocking automatic LLVM AVX2 vectorization of pure scalar Verin loops), overflow-free `i64` SIMD/scalar bounds checks & GEPs, dead-lane `u64x2` scalarization (`rorx` / `i64.rotl`), and WASM `extmul` + scratch-local pooling (-88% `v128` locals).

### Fixed
- Fixed Safe WASM numeric inference for `const` `bytes_lit[i]` indexing (`.xor(...)` lowering cleanly as scalar `i32.xor`).
- Fixed `i32` overflow wraparound edge cases in LLVM SIMD and scalar typed-buffer bounds checks by moving bounds checks and GEPs to native `i64`.
- Hardened POSIX subprocess 128 KB stderr/stdout draining, `SIGPIPE` handling, and SCXML snapshot leak checks under ASAN+UBSAN+LSan.

## [0.7.1] - 2026-12-02

### Added
- **Zero-Vtable Static Structural Protocols (`impl Display`, `Encode`, `Decode`):** Compile-time checked protocol implementations across Safe WASM, Fast i64 WASM, LLVM Native, formal verification backends, and Nova (v0.3.1) / VS Code editor grammars.
- **Single-Source Pure-Verin Stdlib (`packages/std/{glob,path,ip}.verin`):** Zero-capability stdlib modules compiled from one `.verin` source that beat hand-written C (`glob` `1.83x`, `path` `1.52x`, `ip` `1.08x`), plus AVX2/NEON/WASM-SIMD128 batch IPv4 & 128-bit IPv6 CIDR table matchers (`cidrMatchCount`, `cidrV6MatchCount`).
- **3-Engine SIMD & Auto-Vectorization Overhaul (70 `@deft/accretive` Bets Certified Across Waves 1-8, `evals/SIMD-ACCRETIVE-LEDGER.md`):**
  - **C11 Runtime (`runtime/verin_rt.c`, `runtime/verin_s2_rt.inc`, `runtime/verin_rt.wasm`):** AVX2, SSSE3, SSE2, AES-NI, PCLMULQDQ, and WASM-SIMD128 acceleration for crypto (8-way AVX2 BLAKE3, 4-block ChaCha20, 4-way Poly1305, AES-256-GCM + PCLMUL GHASH, SHA-256/SHA-512, 3-way parallel hardware CRC32C at `19.6 GB/s`), 16-way SwissTable `VerinMap`/`LruMap`/`list.uniq` (`91.1x`), 6-op `vpshufb` 256-bit bitmap URI encode (`20.9 GB/s`) & regex/cursor charclasses (`13.0 GB/s`), single-pass SIMD `str.replace`/`split`/`lines`/JSON encode & decode (`5.03x`), Lemire/Mula 8-digit SWAR integer parsing, and portable non-SIMD `-Wall -Wextra -Werror` fallbacks.
  - **Safe WASM & Fast i64 WASM `v128` Auto-Vectorizers (`src/wasm-emit.ts`, `src/wasm-rt-emit.ts`, `src/wasm-lm.ts`):** Loop-invariant affine `(dp, len)` hoisting and 2x-unrolled `v128` SIMD auto-vectorization for `f64[]`, `f32[]` (8-wide `f32x4` with full `f64x2` sum/dot accumulation and 1-instruction `pmin`/`pmax`), `i32[]`/`u32[]` (including 8-wide `i32x4` bitwise-mask/CIDR count), `u8[]`/`str.byte(i)` (including 32B/iter 2-array equal/diff count), and columnar `soa Struct[]`. Added linear-memory `v128` kernels in Safe WASM for `LmStr`, `LmBitSet`, `bytes.*` hex/base64/utf8/xxHash32/xxHash64/CRC32/find/replace/URI, `bsearch`, `heap.push`/`pop`, `reverse`, SWAR `parse.i64`/`u64`/`hex`, and 1-instruction zero-call `== null`/`!= null` checks.
  - **LLVM Native (`src/llvm-emit.ts`):** Affine strided loop hoisting, `reassoc contract` FMA, branchless `select` (`88-96 GB/s` AVX2 `vmaxpd`/`vpminub`), basic-block fuel coalescing, quantifier fuel hoisting, and direct zero-alloc SIMD/BitSet/Map/Heap calls.
- **LSP & CLI Tooling Upgrades:** Full LSP v0.7/v0.8 catch-up (mid-edit resilient hover, `host fn`, `impl`, 1-click quick-fixes), `verin fmt` reflex normalizations, `verin test --filter`/`--seed`/`--json`, `verin diff` `host fn` ABI checks, `verin doc` protocol/purity docs, and static verification of OTP `flow supervise` policies.

### Fixed
- Fixed latent `f64CmpOp` WebAssembly SIMD128 opcode bug (`0x41..0x46` -> `0x47..0x4c`) for `f64[]` `if/else` thresholds in both Safe WASM and Fast i64 WASM.
- Fixed missing `VerinTypedBuf` branch in `verin_list_reverse` (Fast WASM / LLVM Native `tbuf.reverse()` parity).
- Fixed Safe WASM `LM_TAG` guards across linear-memory `tbuf` helpers and JS list `pop`/`swap`/`fill` fallbacks.
- Fixed Safe WASM local variable emission in `fn`/`view` and added DX warning for stray `let` bindings.

## [0.7.0] - 2026-12-01

### Added
- **Self-Hosted Durable Native Service Manager (`verin service`, `packages/service/manager.verin`, `src/service.ts`, `src/native-build.ts`):**
  - Full lifecycle CLI (`install`, `upgrade`, `start`, `stop`, `restart`, `rollback`, `uninstall`, `list`, `status`, `inspect`, `logs`, `snapshot`) governed by a formally verified Verin statechart (`packages/service/manager.verin`).
  - Added `transient var` declarations (auto-reinitialized on snapshot restore), native `verin_machine_restore_json` and `verin_machine_migrate`, `LISTEN_FDS` systemd socket activation, `--when-idle` drain, `--idle-timeout` scale-to-zero, and atomic pre-upgrade dry-run migration verification with automatic rollback on failed health checks.
  - Added live Observer-lite introspection (`verin service inspect <name> [--socket <path>] [--json]`) backed by a non-blocking `0600` Unix domain socket (`--inspect-socket`) on native `--app` binaries reporting PID, uptime, live state, snapshot, and zero-arg views.
  - Cut `verin-lang.org` over to its standalone LLVM native binary (`2.4 MB RSS`, down from `127 MB` Node).
- **Multi-Module Native FFI & Opaque C-Buffer ABI (#10, #11, `src/llvm-emit.ts`, `src/native-build.ts`, `src/bindgen.ts`, `runtime/verin_rt.c`, `runtime/verin_rt.wasm`):**
  - Added `--prefix <name>` symbol and C header macro namespacing (default `verin_` for full backwards compatibility), static `.a` archive builds (`kind: "static"`), and multi-file native bundles (`verin compile a.verin b.verin ... --target native -o libbundle.a|.so`, `buildNativeBundle()`) sharing a single copy of `verin_rt.c`.
  - Added plain C-buffer FFI entrypoints: `<pfx>machine_save` (2-call sizing with `-5`), `<pfx>machine_restore` (restoring typed `VerinTypedBuf`/`bitset` slots via `verin_restore_slot`, auto-checking invariants, fail-closed `-1..-4`), `<pfx>machine_clone` (thread-isolated deep copy with `rc = 1` via `verin_clone_durable`), `<pfx>machine_emit_count`, `<pfx>machine_emit_json`, `<pfx>machine_clear_emits`, `<pfx>machine_set_inputs_json`, `<pfx>machine_state_id`, and `<pfx>machine_is_done`.
  - Upgraded Rust native bindgen (`verin bindgen --target native --lang rust`) with `--prefix`, direct unboxed `view_*`, `check_invariants()`, opaque `save`/`restore`/`clone_machine`/`emit_*`/`new_with_inputs_json`, optional `#[link(name = ...)]`, and zero-crate `--dlopen` (`dlopen(RTLD_NOW | RTLD_LOCAL)` + `dlsym`) wrapper generation.
- **Bounded `forall` / `exists` Quantifiers (#11.2):**
  - Added `forall <v> in <lo>..<hi>: <expr>`, inclusive `..=`, list domains, and nested quantifiers across Safe WASM, Fast `wasm-rt`, LLVM Native, `verifyWasm` BFS, Lean 4 (`∀`/`∃`), TLA+ (`\A`/`\E`), and Z3 SMT-LIB2 (`forall`/`exists`).
- **Roc-Inspired Purity, Compile-Time `const` Evaluation, & Hosted Platform Functions (`src/comptime.ts`, `src/checker.ts`, `src/llvm-emit.ts`, `src/verify.ts`, `src/formal-emit.ts`):**
  - Added explicit `pure fn` verification via fixed-point transitive analysis (zero capabilities, zero durable mutations, zero `host fn` calls).
  - Added fuel-bounded compile-time evaluation of pure `const` initializers (folding CRC32/lookup tables, recursive helpers, `u8[]`/`i32[]`/`u32[]` arrays, and quantifiers directly into `.rodata` on WASM and LLVM).
  - Added typed `host fn name(args): Ret [ensures expr]*` platform callbacks with runtime FFI boundary postcondition enforcement across Safe WASM (`HostOptions.hostFns`) and LLVM Native (`<Pfx>HostFns` + `<pfx>machine_set_host_fns` + Rust `#[repr(C)] HostFns`), plus assume-guarantee modeling in `verifyWasm` BFS (symbolic branching + `assumptions` reporting), Lean 4 (`axiom`), TLA+ (`_Domain`), and Z3 SMT-LIB2 (`declare-fun` + `assert forall`).
- **Deterministic Effect Simulation & OTP Flow Supervision (`src/test-runner.ts`, `src/flow.ts`):**
  - Added `simulate(seed: N) { ... }` and `mock fnName(args) => expr` (for `host fn`, `clock.now`, `fs.read`, `web.get`) inside inline `test` blocks.
  - Added OTP-style `supervise { strategy: oneForOne | oneForAll | restForOne, maxRestarts: N, window: 10s, onEscalate: halt | alert | drain }` blocks inside `flow` actor graphs with sliding-window intensity checks and supervision event logs.
- **Multi-Assignment & Broadcast (`src/parser.ts`):**
  - Added conflict-free chained broadcast (`a = b = c = 0`, `var a = b = c = 0`), parallel assignment/swaps (`a, b = b, a`, `a, b, c = 1, 2, 3`), and typed zero-default multi-declarations (`var totalReqs, totalH2, totalH1: int`).

### Fixed
- Hardened `jp_str` and `jp_val` in `runtime/verin_rt.c` so malformed JSON objects, arrays, and unterminated strings fail closed (`VERIN_NULL`) instead of returning partial values.
- Fixed `expr.items` property access in Lean 4 and TLA+ list emitters (`src/formal-emit.ts`), `u32`/`i64` local unboxing in `storeLocalOrDurableVal` (`src/wasm-rt-emit.ts`), and browser ESM engine bundling for `comptime.ts` (`website/build.ts`).

## [0.6.1] - 2026-11-30

### Added
- **Full v0.6.0 LSP Intelligence & Actionable Bitset Diagnostics (`src/lsp.ts`, `src/checker.ts`):** Added completions, hover, go-to-definition, and resilient mid-edit support for SCXML compound states, `.history`/`.deepHistory`, `raise`, and packed `bitset` types; added `Did you mean` diagnostics and 1-click LSP quick-fixes for bitset flag/method mistakes (plus JS-reflex quick-fixes).
- **Live Bitset Decoding & CLI Ergonomics (`src/cli.ts`, `src/trace.ts`, `src/sim.ts`, `src/playground.ts`, `src/init.ts`, `src/docgen.ts`, `src/diff.ts`, `src/diagram.ts`):**
  - Added `verin init scxml-statechart` starter template showcasing W3C SCXML compound states, shallow/deep history, `raise`, `on err.*`, packed bitsets, and formal invariants.
  - Added live human-readable bitset flag decoding (`0x0f [built, tested, signed, notified]`) in both the v0.6.0 Browser Playground and `verin trace`, plus positional and `--events a,b,c` shorthand in `verin trace`.
  - Upgraded `verin sim` with type/bitset/wildcard-aware event generation and `--runs N` multi-seed trajectory fuzzing.
  - Added non-destructive `--help` across all 29 CLI subcommands, filtered internal SCXML compiler vars from `trace`/`diff`/Worker Studio/MCP output, deduplicated Mermaid diagram edges, and added bitset summary tables to `verin doc`.
- **Polyglot `bindgen` Bitset & SCXML Support (`src/bindgen.ts`):** Emitted typed bitset constants across C, TypeScript, Python, Go, and Rust bindings and handled SCXML dotted/wildcard event names cleanly.
- **Crypto, POSIX & Arena Sanitizer Torture Suites (`test/fuzz-asan-parser.test.ts`):** Added Weapons #4f and #4g exercising `runtime/verin_posix.c`, `runtime/verin_s2_rt.inc` (BLAKE3, SHA-512, HMAC, HKDF, AES-256-GCM, ChaCha20-Poly1305, Ed25519, X25519, scrypt, `glob`, `path.*`, `ip.cidr`, `map.lru`), and durable arena promotion under `ASAN + UBSAN + LeakSanitizer (detect_leaks=1)` with 0 errors and 0 leaked bytes.

### Changed
- **LLVM Native, C11 Runtime, & Fast i64 WASM Performance (`src/llvm-emit.ts`, `src/wasm-rt-emit.ts`, `src/ir.ts`, `runtime/verin_rt.c`, `runtime/verin_s2_rt.inc`, `runtime/verin_rt.wasm`):**
  - Specialized `verin_machine_step_fast` (internal `_impl` dispatch with zero `@plt`, dead transition/invariant/postpone elision, compact handler inlining) and outlined cold `verin_journal_append_slow` and `verin_emit_grow` paths, cutting shared-lib `step_fast` code by 76% to 81% and stack frames from 568 B to 8 B (`circuit-bulkhead` flipped to **1.82x vs V8** at `29ns`).
  - Re-backed `str.builder()` on flat arena `VerinTypedBuf`, added inline `.push()` / `.push.byte()` / 1-byte literal fast paths on both LLVM Native and Fast i64 WASM (`normalize-path` **5.39x faster**, `base58-btc` **5.50x faster than v0.6.0**, `rle-codec` `-47.8%` native / `-16.5%` WASM, `dns-name-codec` `-21.7%` native / `-25.6%` WASM), and shrank `runtime/verin_rt.wasm` to **237 KB**.
  - Added polymorphic branchless struct/auto-record field inline caches (`poly_struct_prop_ic`), pure `i64` promotion for `s.byte(i)` / integer typed arrays / method bitwise ops / const div & mod on both LLVM and Fast WASM, hoisted byte loads & zero-alloc 2..4B slice equality, lazy L1 4 KB arena (`VERIN_EMPTY_SLAB`), zero-alloc 0-arg transitions, unboxed typed event params, durable typed-array local unboxing + static `hasTransact` CoW guard elision, and 64-bit bit-parallel glob NFA + direct LLVM `path.*` lowering.
  - Added inline anchored ASCII char-class & zero-`regexec` numeric `.matches("...")` compilation (`inline_const_regex` / `wasm_inline_const_regex`), inline 1..8B ASCII literal & `sb.push(str(int))` fast paths on `str.builder()` (with inline zero-`snprintf` integer/hex formatting in `verin_str_builder_push_int`/`push_hex`), zero-`strtod` exact ASCII integer parsing + `inline_to_int`, guarded dynamic-index `VerinList` loads (`inline_dyn_list_get_index`), and primitive `< VERIN_TAG_STR` fast paths in `verin_store_durable` / `verin_promote` / `verin_defer_push` / `verin_release` (`redis-parser` **2.90x faster** -> `2.55x vs V8`, `semver-lite` `-37.4%` -> `1.23x`, `mqtt-packet` `-37.0%` -> `1.46x`, `yaml-lite` `-27.1%` -> `1.22x`, `memcached-proto` `-16.4%` -> `1.29x`, `rs-aho-find` -> **1.62x vs Rust**).
  - Added O(1) CoW-safe durable `list[i] = val` mutation (`verin_list_set_durable` with in-place update when `rc == 1` and `transact` rollback safety across Safe WASM, Fast WASM, and LLVM Native), heap-list CoW & defer-release safety in `verin_tbuf_pop`/`verin_tbuf_cow_durable`, 1-instruction NaN-box `type_of(x) == "..."` lowering (`inline_type_of_cmp`), zero-alloc 4-arg `verin_emit4`, streamlined `verin_list_push` / `verin_list_append_local` with cold `verin_list_grow` and primitive fast paths, table-free SSE4.2 + ARM64 hardware `bytes.crc32c` with 4-byte tail intrinsics, and modernized legacy corpus ports (`eventsource-parser` **-53.5%** -> `1.32x` for 11/11 TypeScript, `rs-crc32c-castagnoli` **-65.9%** -> `2.38x` for 4/4 Rust, `dns-wire` **-57.3%** -> `2.23x`, `ring-buffer` **-57.0%** -> `1.10x`, `priority-heap` **-56.0%** -> `1.07x`, `redis-server` **-37.0%** -> `1.08x`, `trouter` -> `1.01x`, `go-net-ip4` -> `1.08x`, `json-schema-lite` **-55.2%** -> `0.99x`, `c-siphash24` -> `0.82x`).
  - **226-Library Corpus Scoreboard:** Improved from `189 / 226 (83.6%)` in `v0.6.0` to **`214 / 226 (94.7%)` outright wins vs OG** (+25 wins; **100% vs Python 4/4, TypeScript 11/11, and Rust 4/4 at 1.52x geomean**; **97.1% vs JS/TS**; median **2.94x faster than OG**, geomean **2.89x**, median **14.5x faster than WASM Fast**).
- **Model Checker & Formal Provers (`src/verify.ts`, `src/formal-emit.ts`):** Added SCXML bisimulation quotient in `verifyWasm` (**2.06x faster**, **-52.9% explored states**), automatic bitset event domain exploration, and leak-free Lean 4 / TLA+ / SMT-LIB2 formal exports for SCXML and bitsets.

### Fixed
- **C11 Runtime Memory Safety, UB & POSIX Hardening (`runtime/verin_rt.c`, `runtime/verin_s2_rt.inc`, `runtime/verin_posix.c`):**
  - Fixed critical `VERIN_STR_ARENA` bad-free bug in `verin_lbuf_finish` when arena lists were promoted into durable state.
  - Fixed two live UBSAN-caught strict C11 signed negative left-shift UBs in Ed25519/X25519 (`verin_fe_car`, `verin_ed_modL`), guarded zero-capacity `realloc`/`rehash` in `verin_map_set_raw`, and achieved **0 warnings** under `clang --analyze` across all 3 C11 runtime files.
  - Fixed 6 bugs in `runtime/verin_posix.c`: 64 KB `proc.exec` stderr pipe deadlock (replaced with `poll()` multiplexing), `SIGPIPE` process termination on sockets/stdin, partial `pipe()` FD leaks, missing `EINTR` retry loops, silent UNIX socket path truncation & unchecked `malloc`, and 64 KB stack bloat in `net.readLine`.
- **FFI & Compiler Fixes (`src/bindgen.ts`, `src/llvm-emit.ts`, `src/ir.ts`, `src/checker.ts`, `src/test-runner.ts`):**
  - Fixed silent Python `ctypes` and Node N-API string-argument arena clobbering on `step_fast` by promoting and releasing string arguments cleanly, and fixed Go `bindgen` identifier collisions on dotted SCXML events.
  - Fixed inverted `ir.hasPostpone` check in `emitStepFn`, hardened `stmtsHavePostpone` across nested blocks/functions, fixed missing `struct_lit` / `spread` / `typed_array` escape tracking in `unboxed_list_builder` and `unboxed_str_builder` (caught by ASAN on `trouter` and guarded with a permanent ASAN regression test), preserved inferred `typeName` on lowered root bitset vars, fixed `**/` globstar boundary matching, and fixed dotted `run.send` in the inline test runner and postpone wildcard handling.
- **Browser Playground `node:perf_hooks` CORS Fix (`src/trace.ts`, `website/build.ts`, `website/shims/node-misc.js`, `test/website.test.ts`):** Removed the Node-only `import { performance } from "node:perf_hooks"` in `src/trace.ts` in favor of standard global `performance`, added `perf_hooks` to the browser engine shim rewrite list, and added a permanent regression check in `test/website.test.ts` asserting zero unshimmed `node:*` imports across every built `website/dist/engine/*.js` module.

## [0.6.0] - 2026-11-30

### Added
- **Full Core W3C SCXML / Harel Hierarchical Statecharts (`src/compose.ts`, `src/parser.ts`, `src/checker.ts`, `src/wasm-emit.ts`, `src/wasm-rt-emit.ts`, `src/llvm-emit.ts`, `src/diagram.ts`):**
  - Nested compound states with `initial state`, state-scoped `invariant`, parent-scoped RAII `var`s, static LCA `exit -> action -> entry` ordering, and nested Mermaid `stateDiagram-v2` boxes.
  - `internal ->` vs SCXML external `->` transitions, shallow `.history` & deep `.deepHistory` (including `history { action } -> fallback` default transitions that run only on first visit), and compound `final state ok(val)` -> parent `on done(v)` payload handoff.
  - Eventless `always [when guard]` transitions and zero-allocation FIFO internal `raise ev(arg)` event queue (`i32[64]` in Fast WASM & LLVM Native; `always` beats `raise` per W3C SCXML Appendix D).
  - Event matching & concurrency ergonomics: `on *` wildcard (keeping `on _` silently accepted), multi-event `on a, b`, dot-prefix wildcards `on err.*` across all 3 engines and `raise`, multi-target parallel entry `-> par(a2, b2)` with compile-time same-region error, direct branch escape out of `parallel` with sibling exits and compile-time dual-escape race error, and `in(S)` subtree & parallel predicates.
  - **22 W3C SCXML IRP Conformance Suites** (`test/scxml-irp-conformance.test.ts`, 55+ official IRP cases) verified across Safe WASM, Fast WASM, and LLVM Native.
- **Heavy Differential, Chaos, ASAN/UBSAN/LSan & Parser Fuzzing (`test/fuzz-scxml-differential.test.ts`, `test/fuzz-asan-parser.test.ts`):**
  - 1,000-transition W3C SCXML Appendix D unflattened reference oracle differential fuzzer, 3-engine (Safe WASM / Fast WASM / LLVM `-O3`) parity fuzzer, TigerBeetle step-by-step crash/rehydrate chaos harness, ASAN + UBSAN + LeakSanitizer (`detect_leaks=1` zero leaks), and 2,047-input deterministic parser/checker crash & hang fuzzer.
- **Examples, Corpus & Playground (`examples/15-scxml-release-orchestrator.verin`, `corpus/run-batch45.ts`):**
  - Added runnable SCXML + `bitset` release orchestrator example (`examples/15-scxml-release-orchestrator.verin`), expanded polyglot corpus to **226 libraries** with `scxml-order-machine` (-52.9% SLOC) and `tcp-flags-bitset` (-49.3% SLOC, **2.11x faster** than V8 in LLVM Native), and added interactive SCXML + `bitset` showcase to the Browser Playground and website.

### Fixed
- **Runtime Memory Safety & Zero-Leak Fixes (`runtime/verin_rt.c`, `runtime/verin_s2_rt.inc`, `runtime/verin_rt.h`, `runtime/verin_rt.wasm`, `src/llvm-emit.ts`):**
  - Fixed critical `transact` heap-use-after-free and broken durable list/record rollback by retaining all heap-refcounted `VerinVal` tags in `verin_tx_begin` and unifying CoW defer-release in `verin_tx_end`, `verin_map_cow_durable`, and `verin_tbuf_cow_durable` (also promoting `VERIN_ELEM_VAL` elements during tbuf CoW).
  - Fixed 2.15 MB `transact` CoW leak on `map` / `map.lru`, static-literal map key leak in `verin_str_dup_heap`, initial `rc == 2` leak in `verin_map_new`, and durable slot leaks in `@verin_machine_free` / `verin_rt_destroy` (verified 0 bytes leaked under LeakSanitizer `detect_leaks=1`).
- **Compiler & Build Fixes (`src/wasm-emit.ts`, `src/wasm-rt-emit.ts`, `src/parser.ts`, `src/checker.ts`, `src/native-build.ts`):**
  - Fixed `RangeError: Maximum call stack size exceeded` in WASM section emission on >100 KB modules.
  - Lowered `StructName { ...base, field: val }` single-spread literals to `struct_with` instead of dropping spreads, deduplicated identical diagnostics across flattened compound leaves, and included `extraCFlags` in the native runtime artifact cache key.

## [0.5.3] - 2026-11-30

### Added
- **First-Class Named Packed `bitset Name [: u8|u16|u32] { ... }`:** Zero-allocation hardware flag sets with direct `f.flag` boolean reads, coalesced multi-flag writes, `.all()`/`.any()`/`.none()`/`.count()`/`.raw()`/`.has()`/`.clear()`/`.fill()`, static `Name.ALL`/`Name.NONE`/`Name.flag` masks, and full support across Safe WASM, Fast WASM, LLVM Native, `verifyWasm`, Z3 SMT-LIB2 (`(_ BitVec N)`), Lean 4, and TLA+.

## [0.4.1] - 2026-11-29

### Added
- **LLVM Native Optimizer Rounds 1 to 5 (`src/llvm-emit.ts`, `runtime/verin_rt.c`):** Bitwise `u32` fusion, `auto_infer_u32_locals`, `auto_infer_i64_locals`, `auto_infer_i1_locals`, `chained_str_append`, `coalesce_str_append_bytes` (`verin_str_append_bytes2`/`3`), `hoist_str_param_ptr_len`, `coerce_hoisted_str_entry`, `i64_fn_abi`, `str_fn_abi`, `hoist_const_inner_fuel`, `inline_str_starts_ends_const`, `inline_const_str_eq`, `list_pop_and_split_len` (`verin_list_pop_local`, `verin_str_split_byte`, `verin_str_split_byte_len`), `str_append_slice_and_noop` (`verin_str_append_slice`), and `const_list_rodata` (hoisting immutable literal int/str lists to `.rodata`). Cumulative `-58.0%` LLVM mean latency across the 16 polyglot libraries (`0.4310 -> 0.1811 us`); full 224-library corpus now **`1.82x` geomean vs upstream (`157/224` faster)**, **`13.85x` vs Python 3.14**, **`2.49x` vs TypeScript**, **`1.83x` vs JavaScript**, **`0.85x` vs Go 1.24**, **`0.75x` vs Rust**, and **`0.62x` vs C (`-O3 -march=native`)**.
- **Sandboxed WASM Fast (`i64`) + JS Bridge Speedups (`src/wasm-rt-emit.ts`, `src/wasm-rt.ts`, `runtime/verin_rt.wasm`):** Ported bitwise `i32` fusion, auto `u32`/`i64` locals, chained string append, hoisted string params, `i64` fn ABI, `verin_list_pop_local`, `verin_str_split_byte_len`, `verin_str_append_slice`, plus zero-rest-array monomorphic `view()` dispatch (0 to 6 args), zero-BigInt `unboxVal()`, and lean `resetViewFast()`. Cumulative **`-54.8%` (`2.21x` faster)** WASM Fast mean (`2.203 -> 0.995 us`, `holm p=0.0000`), beating Python 3.14 overall inside sandboxed WASM (`1.11x` geomean).
- **Hardened `verin mcp --http` DDoS & Amplification Guard (`src/mcp-server.ts`, `src/cli.ts`):** Bounded-memory LRU per-IP token bucket (`429` + `Retry-After`, ignores `X-Forwarded-For` unless `--trust-proxy`), concurrency cap (`503`), batch size limit (`400`) + batch token charging, `Content-Length` + streaming body limit (`413`), source size limit, Slowloris body timeout (`408`), output size truncation guard, `maxEvents` + monotonic fuel cap across event batches, wall-time cap (`504`), and live `/health` `limits` + `stats`.
- **Parser, Concurrency & Bytes Ergonomics (`src/parser.ts`, `src/compose.ts`, `src/wasm-emit.ts`, `src/wasm-rt-emit.ts`, `src/llvm-emit.ts`, `src/host.ts`):** Newline-before-`else` in `if` statements & expressions; optional `=` before inline `parallel`/`race` regions, region-level `entry { ... }` / `exit { ... }` hooks, shorthand inline regions without explicit inner `state`/`final state`, and recognizing `err` as a failure final state; `bytes.from(x)`, `bb.append(x)`, `bb.build()`, `bb.finish()`, and `.toString()` aliases across all 3 backends; zero-token JS/Python reflex hints.
- **224-Library Polyglot Corpus & Multi-Model LLM Evals (`corpus/`, `evals/`, `/evals`):** Expanded corpus from 208 to **224 libraries** across 6 languages; compacted `verin skill` v3 to **994 approx tokens**; added Tier-2 Hard 16-task eval suite (`evals/tasks-hard.ts`) with default-on `verify_counterexample_in_loop` (`claude/sonnet` `100% pass@2` certified `ACCRETIVE`, `-38.3%` output tokens, `-67.3%` SLOC) and 4x4 multi-turn cached session eval (`evals/multiturn.ts`: `93.8% pass@1` vs TS `87.5%`, `100% pass@2`, `-51.1%` output tokens, `-38.8%` real billed USD).

## [0.4.0] - 2026-11-28

### Added
- **Verin Rebrand & npm Release (`verin-lang`):** Renamed CLI (`verin`), extension (`.verin`), website (`verin-lang.org`), MCP Code-Mode sandbox (`verin mcp`), `host.idempotencyKey`/`traceId`/`seq`, `v0.5`/`v0.6` typed arrays, `Cursor`, `Map`/`LruMap`, `BitSet`, `match target`, inline `wasm { ... }` SIMD, `verin bindgen` (TS/C/Python/Go/Rust), and 208-library corpus.

## [0.3.0] - 2026-11-26

### Added
- **Structured Concurrency (`parallel`, `race`, `| par(...)`):**
  - Durable statechart `parallel { ... } { on all_done(...) -> ...; on any_failed(...) -> ... }` and `race { ... } { on won(...) -> ...; on all_failed(...) -> ... }` supporting both `name = run Machine(...)` and inline `name { state ... }` regions — statically lowered via Harel product into a single `.wasm` binary with full pause/resume durability, sibling exit-hook cancellation, Mermaid diagrams, and exhaustive `verifyWasm` interleaving proofs.
  - Heterogeneous expression-level `parallel { a = expr; b = expr } [under policy]` and `race { a = expr; b = expr } [under policy]`.
  - Homogeneous pipeline `list | par(x => expr) [under concurrency(limit: N)]` with deterministic input-order results and `concurrency(limit:)` policy kind.
  - Static zero-data-race checker forbidding direct mutation of outer durable `var`s or raw transitions inside `parallel`/`race`/`par` branches.
- **State-level, Machine-level, and Handler-level Durable `under`:** `state S under prod { ... }`, `machine M under caps(fs: "ro") { ... }`, and `on ev under budget(calls: 3) { ... }` apply monotonic policies across the entire state/machine lifecycle (including `repeat`/`retry` inheritance) and unwind on transition.
- **List Match Destructuring:** `[]`, `[only]`, `["deploy", env, ...flags]`, nested records `[{ price }, ...rest]`, wildcards `[_, ..._]`, and direct transition arms `pat -> targetState` in `match`.
- **Parameterized `view`s:** Pure read-only computed queries with typed/default parameters (`view qty(sku: str): int`, `view low_stock(threshold: int = 5): list { ... }`), callable in guards, other views, `evalView`, `LiveMachine.view`, inline `test`s, and strongly typed `statescript bindgen` (`viewQty(...)`).
- **Interactive Browser Playground (`statescript playground`):** Zero-dependency local web server with Monaco Editor, live LSP IntelliSense (completions, hover, diagnostics), `statescript fmt`, editable inline `test` runner, active-state Mermaid visualization, virtual clock timers, exhaustive `verify`, and Lean 4/TLA+/SMT/bindgen export (7 curated examples).

## [0.2.0] - 2026-11-26

### Added
- **5-Laws Unified Syntax & Typed `policy` / `under` System**, self-contained `repeat { ...; until ...; retry }`, Actor-Statechart OOP (`view`, `trait`/`has` with `-> __prev__` history, `contract`, polymorphic `flow`, hierarchical `run ChildMachine`), gradual typechecker (`src/typecheck.ts`), `fn` `?` propagation & `try { block }`, `statescript skill`, `statescript fmt`, `statescript check --json`, and standard packages (`acp/client`, `mcp/client`, `http/router`, `slack/approval`).

## [0.1.0] - 2026-11-26

### Added
- Initial project repository (`visionik/statescript`) and v0.1 architectural foundation.
- `README.md` introducing StateScript's vision, core examples, and documentation index.
- `docs/language-spec.md` defining the v0.1 syntax, EBNF grammar, unified `|` pipes, `<<<tag ... tag>>>` raw blocks, scoped durable `input`/`var` state, `transact` & `sandbox`, `defer`/`errdefer`, `?` propagation, `within` budgets, Erlang/OTP `restart`/`migrate`, and unified `grammar` (`abnf` + `ebnf`).
- `docs/architecture.md` specifying the 3-layer WASM/WIT architecture, universal `init`/`step`/`migrate` durable ABI, opaque host handles, `pty` and `crypto` capabilities, BEAM-style WASM fuel preemption, TS/JS binding generation, future C11/LLVM/vLLM-CFG targets, and implementation milestones.
- `docs/protocols.md` detailing Sans-I/O protocol support (`accept`/`emits`), binary `frame` codecs, unified `grammar` (`abnf` + `ebnf`) streaming parsers, exhaustiveness, `postpone`, virtual `every`/`after` timers, `invariant` checks, and deterministic simulation testing.
- `docs/security.md` specifying the security, sandboxing, and governance model—combining WASM OCap attenuation, signed snapshots, SSRF-safe egress, capability manifests, and Duran-inspired tamper-evident hash-chained journals, authority/sign-off policies, actionable refusals, rule strength gradation, fencing-token reservations, and effect idempotency keys.
- `docs/platform.md` specifying Flow-Based Programming (`flow` + 8 semantic edge verbs), error-tolerant AST & `statescript lsp`, zero-instrumentation OpenTelemetry tracing, sticky OpenFeature/Accretive `flags`, inline `test` blocks with virtual clocks, and executable `statescript doc`.
- `docs/stdlib-and-interop.md` specifying the `camelCase` default convention, Tier 1 (Pure) & Tier 2 (Capability) System Library, uniform `.stream`/`.batch`/`.tap` dot-modifier hierarchy, zero-copy `stream` I/O architecture, zero-keyword `: Source`/`: Transform`/`: Sink`/`: Codec` machine contracts, and content-hash-pinned `extern capability` / `wasm` / `mcp` / `openapi` / `graphql` interop.
- `examples/` directory with 6 StateScript examples (`01-hello.st` through `06-durable-approval.st`).
- Working zero-dependency v0.1 TypeScript compiler spike on Node 22+:
  - `src/lexer.ts`, `src/ast.ts`, `src/parser.ts` supporting `use`, `input`, `var`, `state`/`final state`, `entry`/`exit`, `on`/`after`/`every`, `->`, `<<<tag ... tag>>>` (raw & `$` interpolated, inline & auto-dedented multi-line), `` $`...` `` argv-safe shell literals, and unified `|` pipelines with `.field` implicit subject.
  - `src/checker.ts` with static target/arity validation, trap-state & unreachable-state detection, capability checks, and embedded capability manifest generation.
  - `src/wasm-emit.ts` direct binary WebAssembly encoder (`\0asm` v1) emitting `br_table` state dispatch, WASM loop lowering for `where`/`map`/`sort`/`tally`/`for`, fuel ticks, UTF-8 string pool data section, and custom `"statescript.manifest"` section.
  - `src/host.ts` WASM host kernel with opaque handles, `pty`/`fs`/`sh` capabilities, pause/resume JSON snapshots across fresh WASM instances, Duran-style actionable refusals, and tamper-evident SHA-256 hash-chained journal (`verifyJournal`).
  - `src/diagram.ts` Mermaid `stateDiagram-v2` generator, `src/cli.ts` (`run`, `check`, `compile`, `inspect`, `diagram`, `sim`, `flow`, `lsp`), and `test/spike.test.ts` + `test/protocols-flow-lsp.test.ts` (13/13 passing).
  - `src/codec.ts` streaming binary `frame` codec (`u4`, `u8`, `u16be`/`le`, `u32be`/`le`, `bytes[len]`, `max_bytes`) and unified streaming Parser IR supporting both RFC 5234 `abnf` and PEG-style `ebnf` (usable in protocols and `| parse(...)` pipes).
  - Protocol runtime features: `protocol` & `machine` blocks, `accept`/`emits` exhaustiveness checking, `emit`, `postpone` FIFO replay on state transitions, WASM-compiled `check_invariants()`, opaque `secret` handles, and constant-time `crypto.eq` / `crypto.hmac_sha256`.
  - `src/sim.ts` seeded deterministic simulation tester (`statescript sim`) checking invariants and hash-chained journals across trajectories.
  - `src/flow.ts` multi-machine FBP scheduler with semantic edge verbs (`feeds`, `informs`, `gates`, `cancels`, `triggers`, `supervises`, `compensates`, `exchanges`), gate-deadlock & `informs`-backpressure static checks, and styled Mermaid `flowchart LR` generation.
  - `src/lsp.ts` zero-dependency JSON-RPC 2.0 Language Server (`statescript lsp`) with live diagnostics, context-aware completions, hover, go-to-definition, rename, and CodeLens.
  - `src/otel.ts` zero-instrumentation OpenTelemetry trace/span/metric collector persisting `traceId`/`parentSpanId` across durable pauses and automatically scrubbing `sealed var` / `secret` attributes.
  - Sticky OpenFeature / Accretive `flags` capability (`flags.bool`, `flags.str`, `flags.int`, `flags.live`) pinning per-run values into snapshots, journaling `flag_exposure` entries, plus `checkFlagHygiene()` for `banked`/`dilutive` checks.
  - `src/test-runner.ts` inline `test "..." { ... }` blocks with virtual clock (`run.advance`), capability mocks, and `statescript test --doc` doctests (stripped from production `.wasm`).
  - `src/docgen.ts` `///` doc comment support + `statescript doc` generating Markdown with Mermaid diagrams, capability manifests, and RFC-style ASCII bit-layout diagrams for `frame` structs.
  - `src/stream.ts` pull-based streaming I/O engine with uniform dot-modifiers (`fs.read.stream`, `fs.write.stream`, `fs.read.batch`, `pty.write.stream`, `crypto.sha256.tap`), early `take(n)` fd-closing backpressure, `stream.lines`, `stream.chunks`, `stream.gzip`/`gunzip`, Tokio-style `stream.decode`/`encode` binary framing, `stream.parse`, `stream.batch`, `stream.ndjson`, and zero-keyword user-defined `: Source`/`: Transform`/`: Sink`/`: Codec` machines compiled to embedded `.wasm`.
  - `src/verify.ts` exhaustive bounded BFS model checker (`statescript verify`) over compiled `.wasm` verifying safety (`invariant` + `ensure`) and liveness (`eventually`, catching both livelock cycles and violating terminal states) with shortest counterexample traces, plus Z3 SMT-LIB2 exporter (`--emit-smt`).
  - `src/formal-emit.ts` 1:1 Lean 4 (`--emit-lean`) and TLA+ (`--emit-tla`) formal model exporters directly from StateScript AST/IR.
  - Pattern matching (`match` expression & statement with literals, ranges, `|` or-patterns, bindings + `when` guards, structural record destructuring, `_` wildcard, and `->` state transitions), bounded ranges (`0..n`, `0..=n`), pull-based early-stopping `takeWhile(pred)` / `find(pred)` pipe verbs, and durable `repeat` loop sugar in both block form (`repeat { ... } until ... after ... backoff ... cap ... jitter ... max ... else { ... }`) and state-level form with order-independent clauses, auto-promoted cross-boundary durable vars, anti-storm hash-derived jitter (reproducible under `seed`), and state parameter defaults.
  - `src/tcp-server.ts` zero-dependency raw TCP host adapter (`statescript serve <file.st> --port 8080 [--snapshot store.json]`) supporting both single-protocol servers (`serveTcpWasm`) and multi-client Flow-backed actor servers (`serveTcpFlow`) with singleton shared actors, `connId`-addressed replies / broadcasts, `informs` observers, and durable snapshot persistence across restarts.
  - Native WASM `fn` helper functions (with local frame isolation, recursion, default params, and `return`), cycle-safe module imports (`src/modules.ts`: `use ./lib/http`, `use acp/client`, optional `as alias`), and high-throughput `WebAssembly.Module` caching + `createLiveMachine()` fast path in `src/host.ts`.
  - `src/stdlib.ts` zero-dependency System Library: SSRF-safe synchronous `use web` (`get`, `post`, `put`, `patch`, `delete`, `request`, `get.stream` via persistent `worker_threads` + `Atomics.wait`), native `node:sqlite` `use sql` & persistent/in-memory `use kv`, expanded `use fs` (`glob`, `exists`, `stat`, `mkdir`, `remove`, `append`), structured `use git` (`status`, `diff`, `log`, `branch`, `sha`), seeded-deterministic `use clock` & `use rand` (`int`, `float`, `uuid`), and Tier-1 pure `json`, `data.csv`, `data.ndjson`, `math`, `crypto.base64Encode`/`base64Decode`.
  - `packages/acp/client.st` (`use acp/client`) + `src/stdio-bridge.ts` (`runStdioProtocol`) implementing a real verified Agent Client Protocol (JSON-RPC 2.0 over stdio) client with handshake, streaming `session/update`, and `session/request_permission` sign-offs.
  - Safety & durability primitives compiled to `.wasm`: `transact { ... }`, `sandbox { ... }`, `commit`, `rollback`, LIFO `defer` / `errdefer` Saga compensation, postfix `?` propagation, monotonic `within { fuel, calls, time }`, and `version vN` + `migrate from vN { ... }` live snapshot upgrades (`migrateMachine`).
  - `src/bindgen.ts` (`statescript bindgen`) generating executable, strongly-typed Node 22 TypeScript wrappers from compiled `.wasm` manifests.
  - Agent-efficiency syntax & ergonomics: optional chaining `?.`, record/list spread (`{ ...base }`, `[...xs]`), string-keyed records, negative indexing (`xs[-1]`), `crlf(body?)`, `join`, `parse.prefix(Grammar)`, `select`, `group`, `any`, `all`, `dropWhile`, `sum`, `min`, `max`, `flat`, `chunk`, `reverse`, `keys`/`values`/`entries`, `.replace`, pretty source-snippet `CompileError` diagnostics, WASM memory string-pool decoding cache, and `npm run bench` (`scripts/bench.ts`).
  - Runnable examples `examples/07-release-flow.st` through `examples/14-acp-client.st` + `examples/lib/http.st` + `packages/acp/client.st` (`57/57` tests passing).

### Changed
- Disambiguated `in` keyword overloading across the spec: `input` for machine startup parameters, `cd "dir" { }` for scoped working directory, `accept` / `emits` for protocol event contracts, reserving `in` strictly for `for x in list`.
- Unified protocol and log grammars under `grammar Name : abnf|ebnf <<<...>>>` sharing one internal streaming Parser IR.
