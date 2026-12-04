# `/goal` Prompt: Take `verinc` Spike to Full Stage-2 Self-Hosting

Copy and paste the block below into a fresh chat session to run an autonomous overnight `/goal` session on branch `spike/verinc-selfhost`.

```text
/goal
Take the Verin 0.9.1 self-hosted compiler spike on branch `spike/verinc-selfhost` in `/home/visionik/projects/statescript` from its current Stage-0 spike (`compiler/`, commit `4694574`) all the way to true deterministic Stage-2/Stage-3 self-hosting: a standalone native `verinc` binary written in Verin that compiles its own `compiler/*.verin` source files into a new native `verinc` binary with zero Node.js or TypeScript at runtime, reaching a byte-identical LLVM IR fixed point (`sha256(verinc2.ll) == sha256(verinc3.ll)`).

## Starting Context
- Repository: `/home/visionik/projects/statescript`
- Active branch: `spike/verinc-selfhost` (keep all work on this branch; do NOT modify `main`).
- Read `compiler/SPIKE_REPORT.md`, `compiler/*.verin`, and `test/self-hosted-spike.test.ts` first to understand the existing 8 Verin files (2,904 LOC) and documented Verin 0.9.1 compiler findings.
- Existing C11 runtime to link against for native binaries: `runtime/verin_rt.h`, `runtime/verin_rt.c`, `runtime/verin_posix.c` (NaN-boxed `VerinVal` ABI already used by `src/llvm-emit.ts` and `src/native-build.ts`).

## Design Requirements (Idiomatic Verin 0.9.1)
- Write the compiler cleanly in idiomatic Verin 0.9.1:
  - Light-OOP `unit <name>` modules with strict `interface { ... }` and deferred `impl { ... }`, `readonly` / `private` fields, and value `struct` methods (`self` / `var self`).
  - Exhaustive comma `match` patterns (`a, b => ...`).
  - Compound Harel / W3C SCXML statecharts where ideal (keep `compiler/pipeline.verin` formally verified via `verin verify` and use statecharts where stateful compiler passes benefit).
  - Portable SIMD (`u8x32` / `u8x16`) and/or inline `wasm { ... }` WebAssembly Anywhere in hot scanning/encoding paths; build on `lexer.tokenize.compact`'s flat SoA `i32[]` layout (already 6.25x faster than V8) so the full compiler stays fast.
  - Keep `grammar VerincCli : docopt` + `os.args() | parse(VerincCli)` for the CLI.

## Phased Plan & Hard Verification Gates

### Phase 0: Unblock Host Compiler Prerequisites
1. Audit what `verinc` needs from the host Verin 0.9.1 runtime/compiler to invoke `clang` (`use proc` / `proc.exec` or `sh`) and handle all features used inside `compiler/*.verin`.
2. Fix any remaining host-compiler blockers on this branch (e.g. Safe WASM nested `var self` if needed, or any `light-oop.ts` / `llvm-emit.ts` edge cases uncovered while scaling `compiler/`). Add regression tests for every host fix.

### Phase 1: Complete Frontend Units in Verin (`compiler/`)
1. Expand `compiler/lexer.verin` and `compiler/parser.verin` to parse 100% of the Verin syntax used by `compiler/*.verin` (full `unit`/`interface`/`impl`, `struct` fields/defaults/methods/embedding, `enum`, `const`, `var`, `use ./mod as alias`, `grammar Name : docopt <<<docopt ... docopt>>>`, `match` with comma patterns and block arms, `u8x16`/`u8x32`/`boolx16`/`boolx32` SIMD types & method calls, `wasm { ... }` inline blocks, `i32[n]`/`u8[n]` typed arrays, record/struct literals with field punning, string escapes, `for ..` / `for ..=`, `while`, `break`/`continue`, `if`/`else`, ternary `? :`, pipe `|`, named call args `k: v`, and compound `state` charts).
2. Add `compiler/modules.verin` (`unit modules`): recursive multi-file `use ./path as alias` loader and diamond-import deduplicator.
3. Add `compiler/light_oop.verin` (`unit light_oop`): `unit` symbol prefixing, omitted-signature `impl` body matching, `struct` method lowering (`self`/`var self`), `readonly`/`private` visibility enforcement, and `.Enum` shorthand resolution.
4. Add `compiler/docopt.verin` (`unit docopt`): compile-time Docopt grammar parser + static flag/arg/subcommand validation + runtime parser lowering so `verinc.verin`'s own `grammar VerincCli : docopt` compiles natively through `verinc`!
5. Upgrade `compiler/checker.verin` (`unit checker`): full scope, capability, purity, struct/enum/SIMD type inference, and statechart target checking.
- **Gate 1:** All `compiler/*.verin` files parse, resolve multi-file imports, lower Light-OOP + Docopt, and typecheck cleanly via `verinc0` with 0 errors.

### Phase 2: Native LLVM IR Backend (`compiler/llvm_emit.verin`) + Link Driver
1. Build `compiler/llvm_emit.verin` (`unit llvm_emit`) targeting the exact `runtime/verin_rt.h` + `runtime/verin_rt.c` + `runtime/verin_posix.c` NaN-boxed `VerinVal` ABI (use `src/llvm-emit.ts` and `src/native-build.ts` as reference for exact C runtime function signatures and app driver `main()`):
   - Functions, locals, `var` mutable params (`ptr`), recursion, tail/direct calls.
   - Numbers (`f64`/`i64`/`i32`), booleans, `null`, strings (`VerinStr`, `.len`, `.byte`, `.slice`, `.indexOf`, `+`, `str(...)`, `str.builder`), lists (`VerinList`, `.push`, `[i]`, `.len`), records (`VerinRec`, field punning, `json.encode`), structs (`VerinStruct`, field get/set), typed arrays (`i32[n]`, `u8[n]`, `.len`, `[i]`, `[i] = v`).
   - Control flow: `if`/`else`, `while`, `for ..`/`for ..=`, `break`/`continue`, comma `match`, short-circuit `&&`/`||`, ternary.
   - Bitwise methods (`.and`, `.or`, `.xor`, `.shl`, `.shr`, `.shr.u`, `.ctz`, `.clz`).
   - SIMD (`u8x16`, `u8x32`, `boolx16`, `boolx32`: `splat`, `load`, `==`, `>=`, `<=`, `||`, `&&`, `!`, `.all()`, `.any()`, `.bitmask()`) lowered to native LLVM vector IR.
   - Inline `wasm { i32.popcnt }` lowered to `@llvm.ctpop.i32`.
   - Native POSIX capabilities (`os.args`, `fs.read`, `fs.write`, `pty.writeln`, `proc`/exec for invoking `clang`).
2. Add `verinc build <file> [-o=<out>] [--emit-ll=<out.ll>] [--allow-cap=<caps>]` to `compiler/verinc.verin` that runs the full Verin pipeline -> writes `.ll` + driver C -> invokes `clang -O2` linking `runtime/verin_rt.c` + `runtime/verin_posix.c` -> outputs a standalone native binary!
3. Keep `verinc compile` (`.wasm` emitter in `compiler/wasm_emit.verin`) working and passing all existing tests.
- **Gate 2:** `verinc0` compiles a multi-unit Verin program (using `unit`, `struct`, `enum`, SIMD, Docopt, `fs`/`pty`) to a standalone native binary that runs and matches the `.ts` compiler output 100%.

### Phase 3: True 3-Stage Self-Hosting Bootstrap & Fixed-Point Proof
Run the complete bootstrap ladder in an automated test (`test/selfhost-bootstrap.test.ts`):
1. **Stage 0 (`verinc0`):** Compiled by `.ts` compiler (`node src/cli.ts compile compiler/verinc.verin --target native --app --mode fast --fuel off --allow-cap fs,os,pty,proc -o <tmp>/verinc0`).
2. **Stage 1 (`verinc1`):** Compiled by `verinc0` with ZERO Node.js on PATH (`./verinc0 build compiler/verinc.verin --emit-ll=<tmp>/verinc1.ll -o <tmp>/verinc1`).
3. **Stage 2 (`verinc2`):** Compiled by `verinc1` (`./verinc1 build compiler/verinc.verin --emit-ll=<tmp>/verinc2.ll -o <tmp>/verinc2`).
4. **Stage 3 (`verinc3`):** Compiled by `verinc2` (`./verinc2 build compiler/verinc.verin --emit-ll=<tmp>/verinc3.ll -o <tmp>/verinc3`).
5. **Fixed-Point Assertion:** Assert `sha256(verinc2.ll) === sha256(verinc3.ll)` (byte-identical LLVM IR output!) AND assert `verinc2` passes every functional test:
   - `verinc2 --help` (Docopt)
   - `verinc2 self-test`
   - `verinc2 check` on every `compiler/*.verin` file
   - `verinc2 compile` emitting valid V8-executable `.wasm` (`fib`, comma `match`, `sumRange`, `gcd`, `combo`)
   - `verinc2 build` compiling real Verin programs to native binaries with exact output parity against the `.ts` compiler
   - Benchmark `verinc2` compile time & lexer/parser speed vs `node src/cli.ts`!

### Phase 4: Report, Clean Verification & Commit
1. Write `compiler/BOOTSTRAP_REPORT.md` documenting:
   - Architecture & LOC of all `compiler/*.verin` units
   - Stage 0 -> 1 -> 2 -> 3 binary sizes, build times, and exact `sha256` fixed-point hashes of `verinc2.ll` and `verinc3.ll`
   - Benchmark comparison (`verinc2` native vs Node/TS `src/cli.ts`)
   - Feature parity matrix (what `verinc` supports today vs remaining `.ts`-only features like GPU, MCP, LSP, formal provers)
   - Any host compiler fixes made during the bootstrap
2. Run `test/selfhost-bootstrap.test.ts`, `test/self-hosted-spike.test.ts`, `test/light-oop-tp7.test.ts`, and `test/webgpu-runtime.test.ts` and ensure 100% pass rate with zero regressions.
3. Commit cleanly at each major phase and push `spike/verinc-selfhost` using `-c user.name="Viz" -c user.email="visionik@pobox.com"`.

## Strict Rules
- NEVER fake self-hosting by shelling out to `node` or `src/cli.ts` from `verinc`; verify Stage 1/2/3 run with `node` removed from `PATH` (or explicitly blocked).
- NEVER weaken or skip existing assertions/tests to make things pass.
- Zero exclamation marks and zero em/en dashes in docs and replies.
- Do not modify `main` or bump npm package versions.
/goal
```
