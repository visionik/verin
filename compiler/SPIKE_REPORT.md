# Self-Hosted Verin 0.9.1 Compiler Spike (`verinc`)

Branch: `spike/verinc-selfhost`
Compiler version used to compile the spike: Verin `0.9.1`

## 1. Goal & Scope
Spike a clean-room rewrite of the `.ts` Verin compiler pipeline in idiomatic Verin `0.9.1`, exercising:
- **Light-OOP `unit` architecture** (`unit <name>`, strict `interface { ... }`, deferred omitted-signature `impl { ... }`, `readonly` / `private` fields, value `struct` methods with `self` / `var self`, dotted `fn` names, `///` docs)
- **Exhaustive comma `match` patterns** (`200, 201, 204 => 1`, keyword & token classification)
- **Portable Verin native SIMD (`u8x32` + `u8x16`) and inline WebAssembly Anywhere (`wasm { i32.popcnt }`)** inside the lexer
- **Harel / W3C SCXML compound statecharts** (`state Compiling { history -> Lexing; state Checking { ... }; on err.* -> Failed }`) formally verified via `verin verify`
- **Compile-time `grammar VerincCli : docopt`** + `os.args() | parse(VerincCli)` for the standalone CLI binary
- **Real binary `.wasm` code generation** producing valid WebAssembly bytecode executed directly in V8 (`WebAssembly.instantiate`)

## 2. Architecture (`compiler/`)

| File | Role | Verin 0.9.1 Features Used |
|---|---|---|
| `compiler/tokens.verin` | Token enum, `Token` value struct, keyword & precedence tables | `unit`, `interface`/`impl`, `enum TokKind`, `readonly` struct fields, comma `match` |
| `compiler/lexer.verin` | SIMD lexer (`Lexer` + zero-alloc SoA `tokenize.compact`) | `u8x32`/`u8x16` SIMD (`scan.ws`, `scan.eol`, `scan.str.stop`, `scan.ident.end`, `count.lines`), inline `wasm { i32.popcnt }`, `i32[]` SoA token arrays |
| `compiler/ast.verin` | AST node kinds, `FnDecl`/`StateDecl`/`Diagnostic`/`ProgramSummary` | `unit`, `enum ExprKind`/`StmtKind`, `readonly` structs, builders |
| `compiler/parser.verin` | Recursive-descent + Pratt parser (`unit`, `struct`, `enum`, `fn`, compound `state`, comma `match`, `grammar`) | `unit`, `struct Parser` with `var self`, precedence climbing |
| `compiler/checker.verin` | Semantic, capability, purity, and compound statechart/history target checker | `unit`, `struct Checker`, recursive compound state validation |
| `compiler/wasm_emit.verin` | Binary WebAssembly (`.wasm`) encoder (LEB128, Type/Func/Export/Code sections) | `unit`, `struct ByteBuf`, `.and`/`.or`/`.shr.u`, `str.builder`, `u8[]` binary emission |
| `compiler/pipeline.verin` | Formally verified 3-level compound Harel/SCXML compiler pipeline | Compound states, shallow `history` pause/resume, `on err.*` wildcards, `invariant` + `eventually`, inline `test` blocks |
| `compiler/verinc.verin` | Standalone native/WASM compiler CLI (`lex`, `parse`, `check`, `compile`, `bench`, `self-test`) | `grammar VerincCli : docopt`, `os.args() \| parse(VerincCli)`, `use os, fs, pty` |

## 3. Verified Results

- **Standalone Full-LTO LLVM native binary size (`verinc`):** `438 KB` (compiled with `--target native --app --mode fast --fuel off --lto full --allow-cap fs,os,pty`).
- **Self-check parity:** Native `verinc check` parses and checks **all 8 out of 8** `.verin` files of its own compiler source (`20,665` tokens, `95` functions, `23` statechart nodes, `198` SIMD chunks) with zero errors.
- **Executable `.wasm` emission:** `verinc compile` emits a `296`-byte binary `.wasm` directly to disk (`\0asm\1\0\0\0`) for recursive `fib`, comma `match` `classify`, `for 1..=n` `sumRange`, `while` `gcd`, and cross-function `combo`. Instantiated directly in Node V8 `WebAssembly.instantiate`:
  - `fib(10) = 55`
  - `classify(200/201/204) = 1`, `classify(401/403) = 2`, `classify(500) = 0`
  - `sumRange(100) = 5050`
  - `gcd(48, 18) = 6`
  - `combo(10) = 110`
- **Formal verification (`compiler/pipeline.verin`):** `2/2` inline compound SCXML tests pass (including `Compiling.history` pause/resume and `on err.*` wildcard), and `verin verify` proves all invariants hold (`ok: true`, terminal states `["Failed", "Succeeded"]`).

### SIMD Lexer Benchmark vs `.ts` (Node 22 / V8)
Measured over 50 iterations (including full native OS process startup + `fs.read` for `verinc`):

| Input File | TS / V8 (`src/lexer.ts`) | `verinc` Boxed `Token` | `verinc` SoA SIMD `i32[]` | Speedup vs V8 |
|---|---:|---:|---:|---:|
| `compiler/parser.verin` (24 KB, 326K tokens) | 96.8 ms | 146.8 ms (0.66x) | **23.8 ms** | **4.06x** |
| `packages/std/crypto.verin` (136 KB, 2.79M tokens) | 840.0 ms | 1,233.4 ms (0.68x) | **134.4 ms** | **6.25x** |

**Key Architectural Finding:** Moving from heap-boxed `Token` structs + per-token string slices to flat SoA `i32[]` parallel arrays (`kinds[]`, `starts[]`, `lens[]`) + `u8x32`/`u8x16` SIMD scanning gave a **9.1x speedup** over the boxed representation and **6.25x faster than warmed-up V8** (~50.7 MB/s, ~20.8M tokens/s including process spawn). The full self-hosted compiler should store both tokens and AST nodes in flat SoA `i32[]` arenas (same pattern as Zig/Oxc).

## 4. Real Verin 0.9.1 Bugs & Ergonomic Friction Found by Self-Hosting

### Fixed on This Branch
1. **Transitive depth-3+ `unit` enum/bitset/const re-prefixing (`src/light-oop.ts:1225`):** When `wasm_emit` imported `checker` -> `parser` -> `lexer` -> `tokens`, `checker` re-prefixed already-prefixed `tokens__TokKind` to `checker__tokens__TokKind`. Fixed by excluding names already containing `__` from `ownEnumsList`/`ownBitsetsList`/`ownConstsList`/`ownPoliciesList`.
2. **Imported unit symbols inside `impl { ... }` bodies (`src/light-oop.ts:1272`):** `resolveUnitExportsInProgram` ran before `unitImpl` bodies were merged into `prog.fns`, leaving imported `alias.Struct.new(...)` calls inside `impl { ... }` unresolved (`Unknown host call: method.new`). Fixed by running unit export resolution scoped to `unitId` after merging `unitImpl`.
3. **Binary `u8[]` writes in native `fs.write` (`runtime/verin_posix.c:985`):** `fs.write` coerced non-string arguments via `verin_to_str` (`"[object]"`). Updated to write raw `tb->data` bytes directly when given a `VerinTypedBuf` (`u8[]`/`bytes`), allowing `verinc compile -o out.wasm` to write executable binary `.wasm` files directly to disk.

### Documented for Follow-Up Before Full Bootstrap
1. **Safe WASM `var self` propagation inside nested user functions (`src/wasm-emit.ts`):** Calling a `var self` method (`lx.tokenize()`) inside a user function (`parser.parse.source`) mis-propagates in legacy Safe WASM (`mode: "safe"`), whereas both Fast `wasm-rt` and LLVM Native execute identically.
2. **Function-scoped SIMD local variable env:** Reusing local name `v: u8x32` and `v: u8x16` in two separate `if` blocks in the same function triggers a SIMD type mismatch (`v32`/`v16` works around it).
3. **`.len` property shadowing struct fields named `len`:** In Safe WASM, `self.len` on a 6-field struct resolved to the built-in record field count (`6`) instead of the declared `len` field (`srcLen` avoids it).
4. **Keyword segments in dotted function names:** `fn emit.wasm.module` and `fn compile.to.wasm` fail to parse because `emit` and `wasm` are keywords; allowing contextual keywords after `.` in dotted names would remove this friction.
5. **`///` doc comments inside compound `state` bodies:** Parser rejects `///` directly before nested child `state` declarations (`//` works).
6. **Dynamic method dispatch on untyped `list` elements:** `chk.diagnostics[i].format()` cannot resolve `Diagnostic.format` because `list` is untyped; supporting typed `Struct[]` lists for non-primitive structs (or generic `List[Diagnostic]`) will make Light-OOP collections seamless.

## 5. Next Steps Toward Full Bootstrap
1. **Cherry-pick the 3 compiler/runtime fixes** (`src/light-oop.ts` x2 + `runtime/verin_posix.c` binary `fs.write`) back onto `main` as `v0.9.2`.
2. **Fix the Safe WASM `var self` nested-call bug** (`src/wasm-emit.ts`) so `verinc` passes all 3 engines (Safe WASM + Fast `wasm-rt` + LLVM Native).
3. **Migrate `parser.verin` and `ast.verin` onto flat SoA `i32[]` arenas** (building directly on `lexer.tokenize.compact`) to achieve end-to-end 5x+ native compile speed over Node/V8.
4. **Stage 1 Emitter Expansion:** Extend `wasm_emit.verin` with linear-memory string/list/record/struct support, then add `llvm_emit.verin` so `verinc` compiles itself (`verinc compile compiler/verinc.verin` -> Stage 2 identical bootstrap).
