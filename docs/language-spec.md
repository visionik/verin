# Verin Language Specification (v0.9.0)

> **Release References:** See [v0.9-oop-generics-concurrency-gpu.md](./v0.9-oop-generics-concurrency-gpu.md) for Light-OOP, payload enums, `[T]` generics, race-free `parallel for`/`priority`/`place`, portable SIMD multi-versioning, and verified GPU kernels, plus [v0.5-high-perf-spec.md](./v0.5-high-perf-spec.md) and [v0.7-services-ffi-and-roc.md](./v0.7-services-ffi-and-roc.md).

## 1. Design Principles
1. **Great for agents**: minimal syntax, strong Python/JS/Shell priors, explicit `return` vs. silent host-held bindings.
2. **Context-reducing data ops**: unified `|>` structured pipelines with `.` implicit subject.
3. **Human-readable**: brace-delimited (resilient in JSON payloads), newline-separated statements, no `ctx.` noise.
4. **Native shell ergonomics**: argv-safe `` $`...` `` command literals, `pipefail` by default, scoped `cd` and `with env`, and first-class `pty`.
5. **WASM-native determinism**: explicit `use` capabilities, static effect checking, zero ambient I/O/clock/RNG.
6. **Durable pause/resume**: scoped durable bindings + tiny serializable snapshots + `migrate` upgrades.
7. **First-class statecharts & protocols**: every Verin file is an outer machine.

---

## 2. Lexical Elements

### Identifiers, Comments & Literals
- Line comments: `// ...`
- Statements are terminated by newlines or `;`. Multi-line `|>` pipelines and multi-line `.method()` chains continue across newlines.
- Durations: `<int>(ms|s|m|h|d)` (e.g. `500ms`, `30s`, `24h`, `14d`).
- Numeric & byte literals: decimal with optional `_` separators (`1_000_000`), hexadecimal (`0x9E37_79B1`), binary (`0b1100_0000`), and ASCII single-byte `u8` literals (`b'a'`, `b'\n'`, `b'\''`).
- Standard strings: `"Hello, ${name}!"` (supports `${expr}` interpolation and escapes); byte literals: `b"..."`.
- Scalar primitive types: `bool`, `i8`, `u8`, `i16`, `u16`, `i32`, `u32`, `i64` (`int`), `u64`, `f32`, `f64` (`float`). Lossless widening is automatic; narrowing/sign-changes are explicit (`u8(x)`, `i32(x)`, `u32(x)`).

### Nominal `enum`, `object` / `struct`, `[T]` Generics, `var` Parameters & Contiguous Typed Arrays
- **`enum Name` (Unit & Payload-Bearing Algebraic Data Types):** Unit enums (`enum E: u8 { A, B }`) lower to 1-byte discriminants and O(1) LLVM `switch i32`; payload-bearing enums (`enum Payment { Pending, Approved(txId: str, cents: int) }`) support `.Variant(...)` shorthand, compile-time exhaustive `match`, Lean 4 `inductive`, TLA+ finite sets, and Z3 `declare-datatypes`.
- **`struct` (Pure Data) vs `object` (Light-OOP Encapsulation):** `struct` defines pure flat data records (fields, defaults, and optional `invariant` rules; no methods, visibility modifiers, or embedding). `object` defines encapsulated Light-OOP value types with packed LLVM/WASM layout, `readonly` and `private` field visibility, `self` / `var self` methods, single embedding (`object Child(Parent)`), deferred `interface { ... }` / `impl { ... }` units, `verin doc --interface` extraction, shorthand construction, universal copy-with-update spread (`{ ...tok, end: i }`), `match` destructuring, and automatic JSON serialization. `impl Display | Encode | Decode for T` works on both `struct` and `object`.
- **Zero-Cost Bracket-Free Generics `[T]`:** Monomorphized generic `enum Option[T]`, `fn unwrapOr[T](...)`, and compile-time `const` size parameters (`object Matrix[T, rows: int, cols: int] { data: T[rows * cols] }`).
- **Step-local mutability, stack `alloca` & `var` parameters:** Fresh locals inside `fn`/`view`/`on` are mutable in-place with no `mut` keyword; non-escaping local typed arrays (`<= 4 KB`) lower to stack `alloca` in LLVM Native. Mark a parameter `var` (`fn heapPush(var h: i32[], v: i32)`) to mutate the caller's collection in-place.
- **Contiguous typed arrays, `soa` & `comptime`:** `i32[n]`, `i32[n; fill]`, `i32[](cap: 64)`, `u8[]`/`bytes`, `f64[]`, `Struct[]`, and columnar `soa Struct[]`. Pure functions called in `const` declarations evaluate at compile time into `.rodata` tables.
- **Race-Free Concurrency & Verified GPU Kernels (`v0.9.0`):** `parallel for i in 0..n` (compile-time disjoint-write proof + native multithreaded chunking), `priority { ... }` deterministic selection, zero-copy `emit` transfer, `flow` `A ==> B ==> C` with multi-port wiring (`nodes { ... }`, `wire { ... }`, fan-out/fan-in `[a.out, b.out] ==> c.in`, per-node port blocks) and `place { A -> cpu(0); B -> pool(4); C -> gpu(0) }`, and `use gpu` `kernel fn` / `kernel(tile: WxH) fn` / `shared` / `gpu.barrier()` / `gpu.batch` automatic kernel fusion emitting WGSL, NVPTX, and AMDGPU.

### Zero-Escape Raw Blocks: `<<<tag ... tag>>>`
Symmetric, collision-proof raw literals usable both inline and multi-line:
- **Raw by default:** `<<<tag ... tag>>>` performs **no** escaping and **no** interpolation.
- **Interpolated opt-in:** `<<<$tag ... tag>>>` enables `${expr}` interpolation.
- **Tagless shorthand:** `<<< ... >>>` when the body does not contain `>>>`.
- **Multi-line mode** (newline immediately after `<<<tag`): drops the leading newline, dedents every line by the column of the closing `tag>>>`, and drops the newline preceding `tag>>>`.
- **Inline mode** (no newline after `<<<tag`): trims at most one leading space after `<<<tag` and one trailing space before `tag>>>`.

```js
// Inline regex:
pat = <<<re ^foo\d+"bar"$ re>>>

// Multi-line embedded code:
fs.write("src/app.ts", <<<ts
  export function greet(name: string) {
    return `Hello, ${name}!\n`
  }
ts>>>)
```

### Argv-Safe Shell Command Literals: `` $`...` ``
Command literals parse into an `argv` array (never shell-evaluated strings):
- Scalar `$var` / `${expr}` becomes a single argument (never word-split).
- List `$files` splices cleanly into multiple arguments.
- Returns `CmdResult` (`{ ok, code, stdout, stderr }` with `.lines`, `.json`, `.grep()`, `.head()`, `.tail()`).
- Fails fast on non-zero exit (`pipefail` by default) unless handled with `try` or `?`.

---

## 3. Unified Pipelines (`|>`)

Four desugaring rules cover shell-to-data, shell-to-shell, data-to-shell, and data-to-data:

| Syntax | Desugars To |
| :--- | :--- |
| `lhs \|> verb` | `verb(lhs)` |
| `lhs \|> verb(a, b)` | `verb(lhs, a, b)` |
| `lhs \|> $`cmd args`` | `sh.exec(["cmd", "args"], { stdin: lhs })` |
| `lhs \|> x => expr` | `(x => expr)(lhs)` |

Inside pipe-verb arguments, `.` refers to the current piped item (`.lines > 200`, `-.bytes`).

### Core Context-Reducing Pipe Verbs
- **Collections/Tables:** `where(pred)`, `map(fn)`, `select(...)`, `sort(key)`, `uniq(key?)`, `group(key)`, `tally(key, val?)`, `take(n)`, `drop(n)`, `takeWhile(pred)`, `find(pred)`, `flat`, `len`
- **Text/Logs:** `lines`, `grep(pat, ctx?)`, `parse(template_or_grammar)`, `parse.prefix(grammar)` (streaming prefix match returning `{ ok, needMore, consumed, rest, ...fields }`), `crlf(body?)` (CRLF wire normalization + optional blank-line-separated body), `join(sep)`, `head(n)`, `tail(n)`, `json`, `trim`, `stderr`
- **Concurrency/Batching:** `par(fn, limit?)` (bounded parallel execution returning `{ ok, failed }`), `ok`, `failed`

---

## 3.5 Control Flow, Pattern Matching & Bounded Loops

### Pattern Matching (`match`)
`match` works as both an expression and a statement, supporting literals, numeric ranges (`200..300`, `400..=499`), comma-separated multi-patterns (`401, 403`), bindings with `when` guards, structural record destructuring (`{ kind: "error", code }`), `_` wildcard, block bodies, and direct state transitions (`-> target`):

```js
label = match status {
  200..300 => "ok"
  401, 403 => "auth_error"
  400..=499 => "client_error"
  code when code >= 500 => "server_${code}"
  _ => "unknown"
}

match msg {
  { kind: "update", text } => pty.write(text)
  { kind: "done" } => -> finished
  _ => postpone
}
```

### Bounded Ranges (`..` / `..=`) & Iteration
- `start..end` (half-open) and `start..=end` (inclusive) produce bounded integer ranges usable in both `for` loops (`for i in 0..5 { ... }`) and pipelines (`0..10 |> where(. % 2 == 0) |> map(. * 10)`).
- `takeWhile(pred)` and `find(pred)` work lazily over pull-based streams (stopping immediately and closing underlying file descriptors on match/stop) as well as lists and ranges.

### Durable Loop Sugar: `repeat` (Block & State-Level, with Backoff & Anti-Storm Jitter)
For `while`-style polling, retries, reconnects, cursor pagination, and agent loops, `repeat` works in **two forms**: both desugaring into ordinary durable states:

1. **Block form (`repeat { ... }`); works anywhere (Level-1 scripts and inside `state` blocks):**
   ```js
   use sh, pty

   url = "http://localhost:8080/health"

   // First run executes immediately; trailing clauses can appear in any order:
   repeat {
     res = try $`curl -sf $url`
   } until res.ok after 2s backoff 2x cap 30s jitter 20% max 5 else {
     return "timed out"
   }

   pty.write("Healthy!\n")
   return res.stdout

   // Immediate loop (no `after`, clauses in any order):
   cursor = 0
   repeat {
     cursor += 1
   } max 50 until cursor == 10 else { return "truncated" }
   ```
   Variables referenced across a `repeat { ... }` boundary (`url`, `res`, `cursor`) are automatically promoted to durable snapshot variables so crashes/restarts mid-retry resume cleanly.

2. **State-level form (`repeat[(args)] ...`); re-enters the enclosing `state`:**
   ```js
   state connecting {
     on connected -> ready
     on failed {
       repeat after 1s backoff 2x cap 30s jitter 20% max 8 -> aborted
     }
   }

   // Cursor pagination with durable per-page checkpoints & state parameter defaults:
   state fetchPage(cursor: int = 0) {
     total += 1
     if cursor >= 10 { -> done(total) }
     repeat(cursor + 1) max 50 -> truncated(total)
   }
   ```

- **Pure statechart desugaring:** Both forms desugar at check time into standard durable states, a durable counter `var` (automatically reset when exiting), and an optional synthesized `after` wait state, so every iteration checkpoints durably, appears in Mermaid diagrams, and is verifiable by `verin verify` / Lean 4 / TLA+.
- **Every trailing clause is optional & order-independent:** `until <expr>`, `after <dur>`, `backoff <n>[x]`, `cap <dur>`, `jitter <pct>% | <dur>`, `max <expr>`, and `else { ... }` / `else -> state` / `-> state` (`backoff`, `cap`, and `jitter` require `after`).
- **Anti-storm `jitter` (`jitter 20%` or `jitter 500ms`):** Applies hash-derived symmetric jitter in `[-span, +span]` around the (capped) backoff delay. In production, jitter derives from each machine run's unique `traceId` + `transitionSeq` so thousands of reconnecting clients spread out automatically; in tests and `verin sim`, passing a `seed` makes jitter 100% deterministic and reproducible.

### Bounded Loops: `for`, `repeat until cond limit N`, & `Cursor` (No Unbounded `while`)
Verin intentionally omits unbounded `while` / `loop` constructs so every handler terminates provably:
1. **Guaranteed handler termination (Lean 4 & `verify`):** Every state handler (`entry`, `exit`, `on`) is a total function guaranteed to finish in finite steps, keeping 1:1 Lean 4 (`--emit-lean`) exports clean without `partial` annotations or termination proofs.
2. **Statically bounded algorithmic loops (`repeat until cond limit N`):** Non-monotonic algorithms (KMP, DNS pointer jumps, A* heaps, binary search, lexers) use `repeat until cond limit N { ... }` with `break` and `continue`: provably terminating in $\le N$ steps with zero dummy counter variable.
3. **Zero-copy forward scanner (`Cursor(input)`):** Compiles to a `(ptr, end)` pair in LLVM & WASM linear memory with `.pos`, `.eof()`, `.remaining()`, `.peek.byte()`, `.next.byte()`, `.skip.ws()`, `.skip.until(b)`, `.eat(pat)`, and `.take.until(b)`.
4. **Durability & streaming:** Long-running polling/retries use durable `repeat { ... } until cond after ... max N` state transitions, and unbounded I/O uses pull-based streams (`fs.read.stream(...) |> lines |> takeWhile(...)` / `|> find(...)`).
5. **Fused lazy pipelines:** `s.lines()`, `s.split(sep)`, `s.chars()` and `xs |> where(...) |> map(...) |> take(n) |> sum()` / `count()` fuse into a single zero-allocation loop.

---

## 4. Statecharts, W3C SCXML Hierarchy & Scoped Durability

### The Outer Machine Rule
Every Verin file compiles to a state machine:
- **Level 1 (One-shot script):** Top-level statements run in an implicit single state and terminate in `final done(return_value)`.
- **Level 2 (Top-level statechart):** Top-level `input`, `var`, and `state` declarations define the outer machine directly (first declared `state` or `initial state` is initial).
- **Level 3 (Composable machines & protocols):** Named `machine Name(...) { ... }` and `protocol Name { ... }` blocks can be invoked as supervised child machines via `run ChildMachine(...)`.

### Scoped Durable State & Packed `bitset` (No `ctx.`)
- **`input name: Type [= default]`**: durable, immutable machine startup parameter.
- **`var name = expr`** at machine or state level; durable state serialized in snapshots while that scope is active; automatically dropped when leaving that state's scope (`exit`).
- **`bitset Name [: u8|u16|u32] { flagA, flagB, ... }`**: zero-allocation packed hardware bitflag type with direct boolean property reads (`f.flagA`), coalesced consecutive flag writes, `.all()` / `.any()` / `.none()` / `.count()` / `.raw()` / `.has(mask)` / `.clear()` / `.fill()`, static masks (`Name.ALL`, `Name.NONE`, `Name.flagA`), and formal bitvector (`(_ BitVec N)`) lowering for Z3, Lean 4, and TLA+.
- **`sealed var name = expr`**: encrypted at rest in snapshots and redacted from logs/receipts.
- **`state name(param: Type)`**: typed state-local durable payload (prevents nullable global fields).
- **Block-local bindings (`x = expr`)** inside handlers/blocks; ephemeral WASM locals.

### W3C SCXML / Harel Hierarchical Statecharts (`v0.6.0`)
Verin compiles hierarchical statecharts statically via LCA flattening across Safe WASM, Fast WASM, LLVM Native, Mermaid diagrams, and formal backends (passing 22 W3C SCXML IRP conformance suites):
- **Compound states & `initial state`**: nest child `state` blocks inside a parent `state`; mark the default entry child with `initial state`. Ancestor `invariant` and RAII `var` declarations stay live across the entire subtree.
- **External `->` vs `internal ->`**: external transitions exit the source up to the Least Common Ancestor (LCA), run the transition action (`exit -> action -> entry`), and enter the target; `internal ->` transitions from an ancestor to a strict descendant keep the ancestor live without firing its `exit`/`entry`.
- **History (`history` / `deepHistory`)**: targeting `Parent.history` (shallow) or `Parent.deepHistory` (deep) restores the last active substate upon re-entry; optional `history { action } -> fallback` runs its default action only on first visit before any history is recorded.
- **Compound `final` & `on done(v)`**: entering a `final state ok(val)` inside a compound state raises completion to the parent's `on done(v) [when guard]`, forwarding the payload.
- **Eventless `always` & Internal `raise`**: `always [when guard] -> target` fires automatically in a bounded macrostep drain; `raise ev(arg)` pushes to a zero-allocation FIFO internal event queue (`always` takes priority over `raise` per W3C SCXML Appendix D).
- **Event matching**: supports `on *` wildcard (`on _` also accepted), multi-event lists `on retry, timeout`, and dot-prefix wildcards `on err.*` across external and raised events.
- **Orthogonal `parallel` regions**: `parallel { regionA { ... } regionB { ... } }` supports guarded maximal-subset event broadcast, multi-target entry `-> par(a2, b2)` (compile error on illegal same-region targets), direct branch escape with automatic sibling exits (compile error on dual-escape race), `in(S)` subtree/parallel predicates, and deep history over parallel children.

### Transitions, Supervision & Upgrades
- `-> target(args)`: exits active states inner-to-outer to the LCA, runs transition actions, enters `target` outer-to-inner, and commits the durable snapshot.
- `on event(params) [when guard] [under policy] [action] -> target`: event-driven transition (states with `on`/`after` handlers pause automatically and yield a durable snapshot).
- `after <duration>`: durable one-shot timer (auto-cancelled on `exit` or ancestor exit).
- `every <duration> { ... }`: periodic timer (auto-cancelled on `exit`).
- `postpone`: stashes an incoming event to replay automatically upon entering the next state.
- `run ChildMachine(args) { ... }`: OCap-attenuated supervised child machine invocation.
- `migrate from vN { ... }`: hot code upgrade transform for paused snapshots.

---

## 5. Safety, Transactions, Grammars & Error Propagation

- **`?` operator:** Propagates errors to the enclosing `transact` (triggering rollback) or state `on error(e)` handler.
- **`transact { ... }`:** Commits filesystem/state mutations on normal exit; rolls back on `rollback` or unhandled `?` error.
- **`sandbox { ... }`:** Isolated copy-on-write execution; **discards by default** unless `commit` is explicitly executed.
- **`defer { ... }` / `unwind { ... }`:** Scope-exit cleanup (`defer` runs unconditionally like `finally`; `unwind` runs only on error, `rollback`, or uncommitted `sandbox` discard, enabling concise Saga compensation for external APIs).
- **`within { time, fuel, calls, cost } { ... }`:** Hard host-enforced resource and cost budgets.
- **`secret name = host.secret("KEY")`:** Opaque, non-inspectable credential handle.
- **`grammar Name : abnf|ebnf|docopt (maxBytes: 8kb) <<<...>>>`:** Unified comptime parser supporting RFC 5234 ABNF, PEG-style EBNF, and compile-time typed Docopt CLI specs (`os.args() |> parse(Name)` with static flag/argument/subcommand typo checking and verbatim `--help`).
- **Portable CLI (`use os`, `os.args()`, `cli.parse` / `cli.help`):** `os.args()` returns the raw argument vector across WASM, CLI (`verin run ... -- <args>`), browser, and LLVM Native; `packages/std/cli.verin` provides dynamic runtime parsing alongside compile-time `grammar Name : docopt`.

---

## 6. Compact EBNF Grammar

```ebnf
program         = { stmt sep } [ expr ] ;
sep             = "\n" | ";" ;

stmt            = use_stmt
                | input_decl
                | var_decl
                | secret_decl
                | migrate_decl
                | machine_decl
                | protocol_decl
                | frame_decl
                | grammar_decl
                | state_decl
                | invariant_stmt
                | fn_decl
                | assign_stmt
                | transition_stmt
                | repeat_stmt
                | if_stmt
                | for_stmt
                | defer_stmt
                | return_stmt
                | emit_stmt
                | expr ;

use_stmt        = "use" ( ident { "," ident } | module_path [ "as" ident ] ) ;
module_path     = string | ( "." | ".." | ident ) { "/" ( ident | ".." ) } [ ".st" ] ;
input_decl      = "input" ident ":" type_ref [ "=" expr ] ;
var_decl        = [ "sealed" ] "var" ident [ ":" type_ref ] "=" expr ;
secret_decl     = "secret" ident "=" expr ;
migrate_decl    = "migrate" "from" ident block ;
invariant_stmt  = "invariant" expr ;
fn_decl         = "fn" ident "(" [ params ] ")" [ "->" type_ref ] block ;
assign_stmt     = lvalue ( "=" | "+=" | "-=" ) expr ;
transition_stmt = "->" ident [ "(" [ args ] ")" ] ;
repeat_stmt     = "repeat" ( block | [ "(" [ args ] ")" ] )
                  { "until" expr | "after" duration | "backoff" number [ "x" ] | "cap" duration | "jitter" ( number "%" | duration ) | "max" expr [ transition_stmt | block ] | "else" ( transition_stmt | block ) } ;
if_stmt         = "if" expr block { "else" "if" expr block } [ "else" block ] ;
for_stmt        = "for" ident "in" expr block ;
defer_stmt      = ( "defer" | "unwind" ) ( block | stmt ) ;
return_stmt     = "return" [ expr ] ;
emit_stmt       = "emit" ident [ "(" [ args ] ")" ] ;
block           = "{" { stmt sep } [ expr ] "}" ;

(* --- Expressions (Pratt precedence, low to high) --- *)
expr            = pipe_expr ;
pipe_expr       = ternary_expr { "|>" pipe_stage } ;
pipe_stage      = call_expr | ident | shell_cmd | lambda ;

ternary_expr    = range_expr [ "?" expr ":" expr ] ;
range_expr      = or_expr [ ( ".." | "..=" ) or_expr ] ;
or_expr         = and_expr { ( "||" | "??" ) and_expr } ;
and_expr        = cmp_expr { "&&" cmp_expr } ;
cmp_expr        = bitor_expr { ( "==" | "!=" | "<" | "<=" | ">" | ">=" ) bitor_expr } ;
bitor_expr      = bitxor_expr { "|" bitxor_expr } ;
bitxor_expr     = bitand_expr { "^" bitand_expr } ;
bitand_expr     = shift_expr { "&" shift_expr } ;
shift_expr      = add_expr { ( "<<" | ">>" | ">>>" ) add_expr } ;
add_expr        = mul_expr { ( "+" | "-" | "+%" | "-%" ) mul_expr } ;
mul_expr        = unary_expr { ( "*" | "*%" | "/" | "%" ) unary_expr } ;
unary_expr      = ( "!" | "-" | "~" | "try" ) unary_expr | postfix_expr ;

postfix_expr    = primary { "." ident | "[" expr "]" | "(" [ args ] ")" | "?" } ;

primary         = literal
                | raw_block               (* <<<tag ... tag>>> | <<<$tag ... tag>>> *)
                | ident
                | "." ident               (* implicit pipe subject field *)
                | "."
                | list_lit
                | record_lit
                | lambda                  (* x => expr | (a, b) => block *)
                | shell_cmd               (* $`cmd arg $var ${expr}` *)
                | scoped_expr             (* cd expr block | with ident expr block *)
                | transact_expr           (* transact block | sandbox block *)
                | within_expr             (* within record_lit block *)
                | checkpoint_expr         (* checkpoint string block *)
                | wait_expr               (* wait { wait_arm* } *)
                | match_expr              (* match expr { match_arm* } *)
                | "(" expr ")" ;

(* --- Raw Blocks & Shell --- *)
raw_block       = "<<<" [ "$" ] [ tag ] raw_body [ tag ] ">>>" ;
shell_cmd       = "$`" { shell_word } "`" ;
shell_word      = raw_chars | "$" ident | "${" expr "}" ;

(* --- Statecharts, Protocols & Grammars --- *)
machine_decl    = "machine" ident "(" [ params ] ")" "{" { machine_item sep } "}" ;
protocol_decl   = "protocol" ident "{" { protocol_item sep } "}" ;
protocol_item   = "accept" event_sig { "," event_sig }
                | "emits"  event_sig { "," event_sig }
                | frame_decl | grammar_decl | secret_decl | var_decl
                | invariant_stmt | state_decl ;

state_decl      = [ "final" | "parallel" ] "state" ident [ "(" [ params ] ")" ]
                  [ "{" { state_item sep } "}" ] ;

state_item      = var_decl
                | "entry" block
                | "exit" block
                | "initial" ":" ident
                | invoke_decl
                | "region" ident "{" { state_decl sep } "}"
                | on_handler
                | timer_handler
                | state_decl
                | stmt ;

invoke_decl     = "invoke" ident "=" call_expr
                  [ "with" record_lit ]
                  [ "restart" record_lit ] ;

on_handler      = "on" event_pat [ "when" expr ] [ "require" record_lit ]
                  ( block [ transition_stmt ] | transition_stmt [ block ] ) ;
timer_handler   = ( "after" | "every" ) duration [ "when" expr ] ( block | transition_stmt [ block ] ) ;

frame_decl      = "frame" ident "{" { ident ":" frame_type [ "," ] } "}" ;
grammar_decl    = "grammar" ident ":" ( "abnf" | "ebnf" ) [ record_lit ] raw_block ;

duration        = int ( "ms" | "s" | "m" | "h" | "d" ) ;
params          = param { "," param } ;
param           = ident [ ":" type_ref ] [ "=" expr ] ;
args            = arg { "," arg } ;
arg             = [ ident ":" ] expr ;
```

## 13. Quarantined Native `sys` Capability Tier (v0.9.2)

For low-level OS, hypervisor, and hardware driver units compiled with `--target native`, Verin provides three native-only capabilities (`sys.ffi`, `sys.mem`, `sys.thread`) with zero `@` decorators:

- **Quarantine:** Every `sys.*` capability is rejected on `--target wasm` / `--target wasm-rt`, requires an explicit `use sys.<cap>` at line 1, and is denied by default on native builds unless granted with `--allow-cap sys.ffi,sys.mem,sys.thread` (or `--allow-cap sys`). Pure Verin binaries (`caps: none`) never link `runtime/verin_sys.c`.
- **Compile-Time Target Selection:** Top-level and function-body `if` / `match` blocks testing `target.os`, `target.arch`, `target.kind`, `target.endian`, or `target.ptr.bytes` splice matching declarations and prune dead platform branches before type-checking.
- **C-ABI Layout & Imports (`use sys.ffi`):** `struct(c)` / `struct(c, packed)` / `struct(c, align: N)`, `unit(raw)`, `extern "C" [from "lib" | from framework("Name") | from static("lib")] { fn name(var out: i32, ...): Ret [as "sym"] }`, machineless `export "C" fn` callbacks, `c"..."` static NUL-terminated strings (interior NUL rejected at lex time), `sys.ffi.cstr.{with,alloc,free,read(p, max:)}`, `sys.ffi.{str.read,bytes.read,errno}`. Automatic x86-64 System V and ARM64 AAPCS64 struct register-splitting (`src/c-abi.ts`).
- **Native Memory (`use sys.mem`):** `sys.mem.{alloc,free,map,unmap,view,copy,fill,zero,ptr,sizeof,alignof}`, `MemView` (`.len`, `.ptr`, `v[lo..hi]`, `v.as.*`, `v.write.*`, `v.volatile.read.*`, `v.volatile.write.*`), and `Ptr[T]` / `PtrMut[T]` (`.read()`, `.write(v)`, `.volatile.*`, `.offset(n)`, `.addr()`, `== null`, direct field projection into `struct(c)`).
- **OS Threads & Hardware Atomics (`use sys.thread`):** `sys.thread.{spawn,name,id,sleep,yield,fence}`, `Thread` (`join`, `detach`, `pin`, `name`), `Mutex` (`lock`, `unlock`, `try.lock`, `with`, `free`), `Cond` (`wait(m, timeout:)`, `notify.one`, `notify.all`, `free`), and lock-free LLVM `Atomic[T]` (`load`, `store`, `swap`, `cas`, `cas.weak`, `fetch.{add,sub,and,or,xor}` with `.relaxed`, `.acquire`, `.release`, `.acq_rel`, `.seq`).

