# StateScript Language Specification (v0.1 Draft)

## 1. Design Principles
1. **Great for agents** — minimal syntax, strong Python/JS/Shell priors, explicit `return` vs. silent host-held bindings.
2. **Context-reducing data ops** — unified `|` structured pipelines with `.` implicit subject.
3. **Human-readable** — brace-delimited (resilient in JSON payloads), newline-separated statements, no `ctx.` noise.
4. **Native shell ergonomics** — argv-safe `` $`...` `` command literals, `pipefail` by default, scoped `cd` and `with env`, and first-class `pty`.
5. **WASM-native determinism** — explicit `use` capabilities, static effect checking, zero ambient I/O/clock/RNG.
6. **Durable pause/resume** — scoped durable bindings + tiny serializable snapshots + `migrate` upgrades.
7. **First-class statecharts & protocols** — every StateScript file is an outer machine.

---

## 2. Lexical Elements

### Identifiers, Comments & Literals
- Line comments: `// ...`
- Statements are terminated by newlines or `;`.
- Durations: `<int>(ms|s|m|h|d)` (e.g. `500ms`, `30s`, `24h`, `14d`).
- Standard strings: `"Hello, ${name}!"` (supports `${expr}` interpolation and escapes); byte literals: `b"..."`.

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

## 3. Unified Pipelines (`|`)

Four desugaring rules cover shell-to-data, shell-to-shell, data-to-shell, and data-to-data:

| Syntax | Desugars To |
| :--- | :--- |
| `lhs \| verb` | `verb(lhs)` |
| `lhs \| verb(a, b)` | `verb(lhs, a, b)` |
| `lhs \| $`cmd args`` | `sh.exec(["cmd", "args"], { stdin: lhs })` |
| `lhs \| x => expr` | `(x => expr)(lhs)` |

Inside pipe-verb arguments, `.` refers to the current piped item (`.lines > 200`, `-.bytes`).

### Core Context-Reducing Pipe Verbs
- **Collections/Tables:** `where(pred)`, `map(fn)`, `select(...)`, `sort(key)`, `uniq(key?)`, `group(key)`, `tally(key, val?)`, `take(n)`, `drop(n)`, `flat`, `len`
- **Text/Logs:** `lines`, `grep(pat, ctx?)`, `parse(template_or_grammar)`, `head(n)`, `tail(n)`, `json`, `trim`, `stderr`
- **Concurrency/Batching:** `par(fn, limit?)` (bounded parallel execution returning `{ ok, failed }`), `ok`, `failed`

---

## 4. Statecharts, Scoped Durability & OTP Supervision

### The Outer Machine Rule
Every StateScript file compiles to a state machine:
- **Level 1 (One-shot script):** Top-level statements run in an implicit single state and terminate in `final done(return_value)`.
- **Level 2 (Top-level statechart):** Top-level `input`, `var`, and `state` declarations define the outer machine directly (first declared `state` is initial unless `initial:` is specified).
- **Level 3 (Composable machines & protocols):** Named `machine Name(...) { ... }` and `protocol Name { ... }` blocks can be invoked as supervised child machines via `invoke`.

### Scoped Durable State (No `ctx.`)
- **`input name: Type [= default]`** — durable, immutable machine startup parameter.
- **`var name = expr`** at machine or state level — durable state serialized in snapshots while that scope is active; automatically dropped when leaving that state's scope (`exit`).
- **`sealed var name = expr`** — encrypted at rest in snapshots and redacted from logs/receipts.
- **`state name(param: Type)`** — typed state-local durable payload (prevents nullable global fields).
- **Block-local bindings (`x = expr`)** inside handlers/blocks — ephemeral WASM locals.

### Transitions, Supervision & Upgrades
- `-> target(args)` — exits active inner states (`exit` inner-to-outer), commits the snapshot, and enters `target` (`entry` outer-to-inner).
- `on event(params) [when guard] [require policy] [action] -> target` — event-driven transition (states with `on`/`after` handlers pause automatically and yield a durable snapshot).
- `after <duration>` — durable one-shot timer (auto-cancelled on `exit`).
- `every <duration> { ... }` — periodic timer (auto-cancelled on `exit`).
- `postpone` — stashes an incoming event to replay automatically upon entering the next state.
- `parallel state name { region a { ... } region b { ... } }` — concurrent orthogonal regions with automatic cascading cancellation.
- `invoke alias = Child(args) [with { caps }] [restart { strategy, max, within }]` — OCap-attenuated supervised child machine with Erlang/OTP restart policies.
- `migrate from vN { ... }` — hot code upgrade transform for paused snapshots.

---

## 5. Safety, Transactions, Grammars & Error Propagation

- **`?` operator:** Propagates errors to the enclosing `transact` (triggering rollback) or state `on error(e)` handler.
- **`transact { ... }`:** Commits filesystem/state mutations on normal exit; rolls back on `rollback` or unhandled `?` error.
- **`sandbox { ... }`:** Isolated copy-on-write execution; **discards by default** unless `commit` is explicitly executed.
- **`defer { ... }` / `errdefer { ... }`:** Scope-exit cleanup (`errdefer` runs only on error/rollback—enables concise Saga compensation for external APIs).
- **`within { time, fuel, calls, cost } { ... }`:** Hard host-enforced resource and cost budgets.
- **`secret name = host.secret("KEY")`:** Opaque, non-inspectable credential handle.
- **`grammar Name : abnf|ebnf [{ max_bytes }] <<<...>>>`:** Unified comptime streaming parser supporting both RFC 5234 ABNF and PEG-style EBNF.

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
                | if_stmt
                | for_stmt
                | defer_stmt
                | return_stmt
                | emit_stmt
                | expr ;

use_stmt        = "use" ident { "," ident } ;
input_decl      = "input" ident ":" type_ref [ "=" expr ] ;
var_decl        = [ "sealed" ] "var" ident [ ":" type_ref ] "=" expr ;
secret_decl     = "secret" ident "=" expr ;
migrate_decl    = "migrate" "from" ident block ;
invariant_stmt  = "invariant" expr ;
fn_decl         = "fn" ident "(" [ params ] ")" [ "->" type_ref ] block ;
assign_stmt     = lvalue ( "=" | "+=" | "-=" ) expr ;
transition_stmt = "->" ident [ "(" [ args ] ")" ] ;
if_stmt         = "if" expr block { "else" "if" expr block } [ "else" block ] ;
for_stmt        = "for" ident "in" expr block ;
defer_stmt      = ( "defer" | "errdefer" ) ( block | stmt ) ;
return_stmt     = "return" [ expr ] ;
emit_stmt       = "emit" ident [ "(" [ args ] ")" ] ;
block           = "{" { stmt sep } [ expr ] "}" ;

(* --- Expressions (Pratt precedence, low to high) --- *)
expr            = pipe_expr ;
pipe_expr       = ternary_expr { "|" pipe_stage } ;
pipe_stage      = call_expr | ident | shell_cmd | lambda ;

ternary_expr    = or_expr [ "?" expr ":" expr ] ;
or_expr         = and_expr { ( "||" | "??" ) and_expr } ;
and_expr        = cmp_expr { "&&" cmp_expr } ;
cmp_expr        = add_expr { ( "==" | "!=" | "<" | "<=" | ">" | ">=" ) add_expr } ;
add_expr        = mul_expr { ( "+" | "-" ) mul_expr } ;
mul_expr        = unary_expr { ( "*" | "/" | "%" ) unary_expr } ;
unary_expr      = ( "!" | "-" | "try" ) unary_expr | postfix_expr ;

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
