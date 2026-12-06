# Verin 0.9.1 Self-Hosted Compiler Bootstrap Report (`verinc`)

- Branch: `spike/verinc-selfhost`
- Target: Standalone native `verinc` binary written in Verin `0.9.1` that compiles its own `compiler/*.verin` source files into a new standalone native `verinc` binary with zero Node.js or TypeScript at runtime, reaching a deterministic LLVM IR fixed point (`sha256(verinc2.ll) == sha256(verinc3.ll)`).
- Toolchain: Ubuntu `clang 22.1.8`, Verin C11 runtime (`runtime/verin_rt.h`, `runtime/verin_rt.c`, `runtime/verin_posix.c`).

## 1. Architecture & Line Count (`compiler/`)

The self-hosted compiler consists of 12 Verin `0.9.1` files totaling **6,480 LOC** (10 Light-OOP `unit` modules with strict `interface { ... }` and deferred `impl { ... }`, 1 formally verified compound Harel/SCXML statechart pipeline, and 1 Docopt CLI entrypoint):

| File | LOC | Role | Verin 0.9.1 Idioms |
|---|---:|---|---|
| `compiler/tokens.verin` | 306 | Token enum (`TokKind`), `Token` value struct, keyword & precedence tables | `unit`, `interface`/`impl`, `enum`, `readonly` fields, comma `match` |
| `compiler/lexer.verin` | 589 | SIMD lexer (`Lexer` + zero-alloc SoA `tokenize.compact`), string escapes, line counter | `u8x32`/`u8x16` SIMD, inline `wasm { i32.popcnt }`, `i32[]` SoA buffers |
| `compiler/ast.verin` | 297 | Lossless AST node kinds (`ExprKind`, `StmtKind`) and typed constructors | `unit`, `enum`, `readonly` structs, builders |
| `compiler/parser.verin` | 1,054 | Recursive-descent + Pratt parser for full Verin 0.9.1 compiler syntax | `unit`, `struct Parser` (`var self`), `noStructLit` condition headers, range/comma/pipe `match`, collection `for`, multi-line ternary |
| `compiler/modules.verin` | 149 | Recursive multi-file `use ./path as alias` loader and diamond-import deduplicator | `unit`, topological DFS loader, `fs.read` |
| `compiler/docopt.verin` | 311 | Compile-time Docopt grammar parser, AST literal serializer, and pure-Verin runtime CLI parser | `unit`, static option/arg/subcommand parsing, `runtime.parse` |
| `compiler/light_oop.verin` | 918 | Multi-unit Light-OOP + Docopt lowering pass | `unit` symbol prefixing, omitted-sig `impl` matching, `self`/`var self` lowering, enum ordinals, Docopt lowering |
| `compiler/checker.verin` | 281 | Semantic, capability, purity, local/param shadowing, and statechart target checker | `unit`, `struct Checker`, recursive compound state validation |
| `compiler/wasm_emit.verin` | 469 | Direct binary WebAssembly (`.wasm`) encoder (LEB128, Type/Func/Export/Code sections) | `unit`, `struct ByteBuf`, bitwise methods, `u8[]` binary emission |
| `compiler/llvm_emit.verin` | 1,675 | Deterministic native LLVM IR (`.ll`) backend targeting the C11 NaN-boxed `VerinVal` ABI | `unit`, entry-hoisted `alloca`, `var` `ptr` params + prop writeback, `<16 x i8>`/`<32 x i8>` SIMD (`swizzle`/`zip`/`store`), inline `wasm { i32.* }`, `f64.*`, `math.*`, `@verin_emit_str_byte`, C driver generator |
| `compiler/pipeline.verin` | 138 | Formally verified 3-level compound Harel/SCXML compiler pipeline | Compound states, shallow `history` pause/resume, `on err.*`, `invariant`/`eventually`, inline `test` blocks |
| `compiler/verinc.verin` | 293 | Standalone CLI (`lex`, `parse`, `check`, `compile`, `build`, `bench`, `self-test`) | `grammar VerincCli : docopt`, `os.args() \| parse(VerincCli)`, `use os, fs, pty, proc` |
| **Total** | **6,480** | Complete multi-unit self-hosted compiler (native LLVM + binary WASM backends) | |

## 2. 3-Stage Bootstrap & Fixed-Point Proof

All Stage 1, Stage 2, and Stage 3 builds run with `node`, `nodejs`, `npm`, `npx`, `tsx`, and `ts-node` explicitly poisoned on `PATH` (returning exit code 99 if ever invoked), proving zero Node.js or TypeScript execution during self-hosting.

| Stage | Compiler Used | Command | Build Time | Binary Size | Emitted `.ll` Size | Emitted `.ll` SHA-256 |
|---|---|---|---:|---:|---:|---|
| Stage 0 (`verinc0`) | Node/TS (`src/cli.ts`, `-O3 -flto=thin`) | `compile compiler/verinc.verin --target native --app` | 28,078 ms | 973,256 B (950 KB) | n/a | n/a |
| Stage 1 (`verinc1`) | `verinc0` (zero Node.js) | `verinc0 build compiler/verinc.verin` | 8,817 ms | 519,016 B (507 KB) | 2,045,311 B | `e8b77ff3d3bb7c5feb6d760be7790a777a26d9a56438a7c33f9e2b9d44d2ff04` |
| Stage 2 (`verinc2`) | `verinc1` (zero Node.js) | `verinc1 build compiler/verinc.verin` | 8,968 ms | 519,016 B (507 KB) | 2,045,311 B | `e8b77ff3d3bb7c5feb6d760be7790a777a26d9a56438a7c33f9e2b9d44d2ff04` |
| Stage 3 (`verinc3`) | `verinc2` (zero Node.js) | `verinc2 build compiler/verinc.verin` | 9,014 ms | 519,016 B (507 KB) | 2,045,311 B | `e8b77ff3d3bb7c5feb6d760be7790a777a26d9a56438a7c33f9e2b9d44d2ff04` |

### Fixed-Point Result
- `sha256(verinc1.ll) == sha256(verinc2.ll) == sha256(verinc3.ll) == e8b77ff3d3bb7c5feb6d760be7790a777a26d9a56438a7c33f9e2b9d44d2ff04`
- Exact byte comparison `Buffer.compare(verinc2.ll, verinc3.ll) === 0` across 2,045,311 bytes of LLVM IR covering all 11 linked modules (183 functions).
- Stage 1/2/3 standalone native binaries are 507 KB each (47% smaller than Stage 0's 950 KB binary).

## 3. Benchmarks (`verinc2` Self-Hosted vs Node/TS `src/cli.ts`)

Measured on the same Linux host (Ubuntu `clang 22.1.8`, Node 22 / V8):

| Workload | Node/TS (`src/cli.ts`) | Self-Hosted `verinc2` | Ratio |
|---|---:|---:|---:|
| 11-module frontend + Light-OOP + Docopt + emit `.ll` (6,139 LOC) | 3,889.5 ms | **328.9 ms** | **11.83x faster** |
| 11-module full native binary build (`.verin` -> `.ll` -> `clang` -> ELF) | 28,078.0 ms | **9,014.0 ms** | **3.11x faster** |
| 136 KB UTF-8 file (`packages/std/crypto.verin`) x 50 SoA SIMD lex (2.79M tokens) | 500.0 ms (warm V8) | **446.2 ms** (was 1,382.5 ms) | **1.12x faster than V8 (3.10x speedup)** |
| 2.74 MB self-hosted `.ll` -> ELF64 `.o` (`verinc --backend=strafe` vs `clang -O2`) | 6,360.2 ms (`clang -O2`) | **305.2 ms** (pure-Verin Strafe) | **20.84x faster** (bit-exact `.ll` and `.o` fixed point) |

**Unboxed `i64` Scalars & Direct `VerinTypedBuf` Indexing (v0.9.2):** `compiler/llvm_emit.verin` now runs a fixed-point unboxed integer analysis (`analyzeFnFastLocals`) that promotes proven-integer locals and parameters to native `i64` stack slots (`%iloc_*`), emits direct `icmp`/`br` integer conditions (`emitCondI1`), and lowers `i32[]`/`u8[]` indexing to inline `@verin_emit_tbuf_{get,set}_{i32,u8}` helpers. This cut `verinc2 bench --compact` from 1,382.5 ms to **446.2 ms** (3.10x faster, beating warm Node 22 / V8 at 500.0 ms) while preserving a byte-identical 3-stage LLVM IR fixed point.

### Real-World Stress Test: Exocomp (28 files, 33,318 LOC, 886 functions)

Compiled the external `exocomp` JS/TS runtime, Braun SSA middle-end, linear-scan register allocator, and pure-Verin x86-64 SSE2 machine-code JIT with both Stage-2 `verinc2` (zero Node.js) and `src/cli.ts`:

| Metric | Node/TS (`src/cli.ts`) | Self-Hosted `verinc2` | Ratio |
|---|---:|---:|---|
| Per-file `check` across all 28 `exocomp` files | 28/28 in 68,075 ms | **28/28 in 1,414 ms** | **48.1x faster** |
| Full 27-module LLVM IR emit (`exocomp.verin`) | 11,695 ms (38.85 MB) | **2,491 ms (13.41 MB)** | **4.70x faster, 2.90x smaller IR** |
| Full 25-module live native binary build (886 fns) | 133,674 ms (3.07 MB) | **28,531 ms (1.73 MB)** | **4.69x faster, 43.6% smaller binary** |
| Runtime execution (5-test VM + `Map` + x86-64 JIT) | 7.4 ms | 20.7 ms | 2.8x (uniform NaN-boxed scalars) |
| Output parity across VM, `Map`, and 168-byte `EXOJ` x86-64 JIT hex | Reference | **5/5 bit-for-bit identical** | 100% parity |

## 4. Feature Parity Matrix

| Feature Area | Self-Hosted `verinc` (`compiler/`) | Host `.ts` Compiler (`src/`) |
|---|---|---|
| Lexer (`u8x32`/`u8x16` SIMD, inline `wasm { i32.popcnt }`, SoA `i32[]`) | Supported | Supported |
| Light-OOP `unit` / `interface` / omitted-sig `impl` | Supported | Supported |
| Value `struct` fields, defaults, field punning, `self` / `var self` methods | Supported | Supported |
| `enum` declarations, qualified access, comma `match` (expr & block arms) | Supported | Supported |
| Multi-file `use ./path as alias` + diamond deduplication | Supported | Supported |
| Compile-time `grammar Name : docopt` + `os.args() \| parse(Name)` | Supported | Supported |
| Native LLVM IR backend (`--emit-ll`, `clang` link against `verin_rt.c` + `verin_posix.c`) | Supported | Supported |
| Optional Strafe pure-Verin native `.o` backend (`--backend=strafe --strafe-bin=...`) | Supported (ELF64 / Mach-O 64) | Via `visionik/strafe` |
| Quarantined native `sys.ffi` / `sys.mem` / `sys.thread`, `c"..."`, `extern "C"`, `export "C" fn`, `defer` (#49) | Supported (default-deny, zero `verin_sys_*` in pure binaries) | Supported |
| Portable SIMD (`u8x16`, `u8x32`, `boolx16`, `boolx32` -> LLVM `<N x i8>`/`<N x i1>`) | Supported | Supported |
| Inline WebAssembly Anywhere (`wasm { i32.popcnt }` -> `@llvm.ctpop.i32`) | Supported | Supported |
| Direct binary `.wasm` code generation (`verinc compile`) | Supported (scalar/numeric subset) | Full runtime + WASI/browser |
| Semantic checker (capabilities, `pure fn`, compound statechart target check) | Supported | Supported |
| Compound Harel/SCXML runtime execution & `verin verify` formal provers (Lean 4 / TLA+ / Z3) | Parser + checker + verified `pipeline.verin` | Supported |
| GPU kernels (`@gpu`, WGSL / WebGPU / Metal / CUDA) | Not yet | Supported |
| LSP server, formatter, MCP server, REPL, SQLite durability | Not yet | Supported |

## 5. Host Compiler & Runtime Fixes Made on This Branch

1. **Transitive depth-3+ `unit` enum/bitset/const re-prefixing (`src/light-oop.ts`):** Prevented already-prefixed transitive symbols (containing `__`) from being prefixed a second time when resolving multi-hop unit imports (`verinc` -> `llvm_emit` -> `ast` -> `tokens`).
2. **Imported unit symbols inside `impl { ... }` bodies (`src/light-oop.ts`):** Deferred unit export resolution until after `unitImpl` bodies are merged so `alias.Struct.new(...)` resolves cleanly inside deferred implementations.
3. **Binary `u8[]` writes in native `fs.write` (`runtime/verin_posix.c`):** Added direct `VerinTypedBuf` byte writes (and `(const char*)` cast to eliminate `-Wpointer-sign` warnings under `clang`) so `verinc compile -o out.wasm` writes raw `.wasm` binaries directly to disk.
4. **Target-parameter shadowing guard (`src/target.ts`):** Prevented `lowerTargetMatchesInProgram` from constant-folding `target.kind` inside functions that declare a parameter or local named `target` (caught by 3-stage bootstrap parity on `emitWriteBack(target: record, ...)`).

## 6. Verification Summary

All 5 verification test suites pass with zero regressions:
- `test/selfhost-bootstrap.test.ts`: 3-stage bootstrap (`verinc0` -> `verinc1` -> `verinc2` -> `verinc3`) with `node` blocked on `PATH`, SHA-256 + byte-level LLVM IR fixed-point proof, `verinc2 --help`, `verinc2 self-test`, 12/12 `verinc2 check compiler/*.verin`, `verinc2 compile` V8 `.wasm` execution, external multi-unit + SIMD + Docopt native binary output parity against `src/cli.ts`, and 136 KB UTF-8 `bench --compact`.
- `test/verinc-sys-strafe.test.ts`: Self-hosted `verinc1` default-deny `sys.*` quarantine rejection, live native execution of `c"..."`, `extern "C"`, `defer`, `sys.ffi.cstr.*`, `sys.mem.*`, `Mutex`, and `sys.thread.spawn` + `export "C" fn` + `t.join()`, `nm` proof of zero `verin_sys_*` symbols in pure Verin binaries, and `--backend=strafe` native ELF64/Mach-O object compilation + linking + execution parity.
- `test/self-hosted-spike.test.ts`: Stage-0 spike checks, `compiler/pipeline.verin` tests + `verin verify`, Fast `wasm-rt` `.wasm` emission, and native CLI parity.
- `test/light-oop-tp7.test.ts`: Full Light-OOP 3-engine regression suite.
- `test/webgpu-runtime.test.ts`: Strict WGSL + browser/native WebGPU runtime suite.
