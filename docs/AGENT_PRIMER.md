# Verin Agent Primer (~1000 tokens)
`.verin` compiles to sandboxed `.wasm`. Validate in 5ms: `verin check <file.verin> --json`.

## 5 Laws & Semantics
1. `{...}` = code/decl blocks & JSON records (`{a: 1}`), NEVER directive config.
2. `(...)` = args, inline `key: val` options, & policy overrides (`fast(max: 10)`).
3. `:` = types, dialects, contracts (`x: int`, `fn f(n: int): int`, `view v: int`, `grammar G : abnf`, `machine M : Gw`).
4. `->` = state transitions ONLY (`-> review`, `after 24h -> timedOut`).
5. `under` = apply compile-time `policy` monotonically (inner `under` only tightens budgets/caps).
- Top-level stmts = Level-1 script; top-level `state`s = Level-2 durable statechart.
- `var x = 0` persists in JSON snapshots; bare `x = 0` is local. Use `for i in 0..n`, fuel-bounded `while cond [max N]`, `|>` pipes, or `repeat { ...; until cond; retry(...) }`.
- Raw blocks: `<<<tag ... tag>>>` (raw, auto-dedented) & `<<<$tag ... tag>>>` (with `${expr}`). In `|>` pipes, `.` = current item.

## Compact EBNF
```ebnf
program    = { use | policy | trait | contract | frame | grammar | fn | view | input | secret
               | var | invariant | eventually | accepts | emits | migrate | state | machine | protocol | flow | test | stmt } ;
use        = "use" ( cap { "," cap } | mod_path [ "as" ident ] ) ;
policy     = "policy" ident "=" pref { "," pref } ;
pref       = dotted [ "(" [ [ ident ":" ] ( dur | size | num"x" | num"%" | expr ) { "," ... } ] ")" ] ;
fn         = "fn" ident "(" [ params ] ")" [ ":" type ] ( "=" expr | block ) ;
view       = "view" ident [ "(" [ params ] ")" ] [ ":" type ] ( "=" expr | block ) ;
trait      = "trait" ident "{" program "}" ;  (* attach via: has TraitA, TraitB *)
contract   = "contract" ident "{" { "accepts" sigs | "emits" sigs | "view" ident [":" type] } "}" ;
frame      = "frame" ident [ "(" pargs ")" | "under" pref ] "{" { ident ":" ftype [","] } "}" ;
grammar    = "grammar" ident ":" ("abnf"|"ebnf"|"docopt") [ "(" pargs ")" | "under" pref ] raw ;
state      = [ "initial" | "final" ] "state" ident [ "(" params ")" ] [ "under" pref ] [ "{" { entry | exit | var | invariant | history | always | state | child_run | region | on | timer | stmt } "}" ] ;
child_run  = "run" ident [ "(" args ")" ] [ "{" { on } "}" ] ;
region     = ("parallel"|"race") "{" { ident ( "=" "run" ident ["(" args ")"] | "{" program "}" ) } "}" [ "{" { on | timer } "}" ] ;
on         = "on" ( ev_pat { "," ev_pat } | "*" | "_" ) [ "(" idents ")" ] [ "when" expr ] [ "under" pref ] ( block [ [ "internal" ] "->" target ] | [ "internal" ] "->" target ) ;
always     = "always" [ "when" expr ] ( block [ [ "internal" ] "->" target ] | [ "internal" ] "->" target ) ;
history    = ( "history" | "deepHistory" ) [ block ] "->" target ;
bitset     = "bitset" ident [ ":" ("u8"|"u16"|"u32") ] "{" ident { "," ident } "}" ;
timer      = ( "after" | "every" ) dur [ "when" expr ] ( block [ "->" target ] | "->" target ) ;
repeat     = "repeat" block [ "else" ( "->" target | block ) ] ;
retry      = "retry" [ "(" mixed_args ")" ] [ "under" pref ] [ "->" target | "else" ( "->" target | block ) ] ;
under_expr = "under" pref { "," pref } block ;
try_expr   = "try" ( block | unary ) ;  (* postfix "?" propagates { ok: false } in transact/try/fn *)
flow       = "flow" ident [ "(" flow_params ")" ] "{" { node | port verb port [ "under" pref ] } "}" ;
```

## Policies, Capabilities, Pipes & Systems Primitives
- **Policies:** `budget(fuel:, calls:, time:)`, `retry(after:, backoff:, cap:, jitter:, max:)`, `caps(fs: "ro"|"none", web: [...], sh: sh.allow([...]), net: net.listen(...))`, `channel(buffer:, overflow: "block"|"drop_oldest"|"drop_newest")`, `concurrency(limit:)`, `flags(k: v)`, `seed(n)`, `cwd(dir)`, `grammar(maxBytes:)`, `frame(maxBytes:)`.
- **Caps (`use` line 1):** `fs` (read/stream, write, edit, glob, list, exists, stat, mkdir, remove, append), `os` (args, exe, cwd, stdout, stderr, env), `web` (get/stream, post, put, patch, delete; SSRF-safe), `sh` (`$`cmd``), `sql` (exec, query, one), `kv` (get, set, del, has, keys, incr), `git` (status, diff, log, branch, sha), `clock` (now, iso), `rand` (int, float, uuid), `flags` (bool, str, int, live), `pty` (write, writeln), `gpu` (batch, run, barrier, gid, lid).
- **Built-in:** `json`, `data` (csv, ndjson), `cli` (parse, help), `math`, `linalg` (softmax, radixSort, matmul, conv2d, fft), `crypto` (sha256, sha512, blake3, hmacSha256, aes256gcm, chacha20, ed25519, x25519, eq, base64Encode/Decode), `str/int/float/bool/len/fail/ok`, `inState(s)`, `v.type()`.
- **Pipes (`|>`):** `where`, `map`, `par`, `select`, `sort`, `group`, `tally`, `take`, `takeWhile`, `dropWhile`, `find`, `any`, `all`, `sum`, `count`, `min`, `max`, `flat`, `chunk`, `reverse`, `lines`, `parse`, `parse.prefix`, `crlf`, `len` (single-loop fused for `where`/`map`/`take`/`sum`/`count`).
- **Systems Primitives (LLVM + WASM linear memory):**
  - Scalars & literals: `bool`, `i8`/`u8`, `i16`/`u16`, `i32`/`u32`, `i64`/`u64`, `f32`/`f64`, `0xFF`, `0b1010`, `1_000`, `b'a'`.
  - Nominal types, packed bitsets & `var` params: `enum E: u8 { A, B }`, `bitset Flags : u8 { ready, armed }` (direct `f.ready` reads, coalesced multi-flag writes, `.all()`/`.any()`/`.none()`/`.count()`/`.raw()`/`.has()`/`.clear()`/`.fill()`), `struct S { x: i32 = 0 }` (supports `with { ... }`, `S { ...base, x: 1 }`, destructuring, auto-JSON), `fn f(var a: i32[], v: i32)`.
  - W3C SCXML Hierarchical Statecharts: `initial state`, nested compound `state`s, state-scoped `invariant`, parent-scoped RAII `var`s, `internal ->` vs external `->`, shallow `.history` / deep `.deepHistory` (`history { ... } -> fallback`), compound `final state ok(v)` -> `on done(v)`, eventless `always`, FIFO internal `raise ev(arg)`, `on *` / `on a, b` / `on err.*`, multi-target `-> par(a2, b2)`, direct `parallel` branch escape, and `in(S)` subtree/parallel predicates.
  - Flat typed arrays & builders: `i32[n]`, `i32[n; fill]`, `i32[](cap: n)`, `u8[]`/`bytes`, `Struct[]`, `soa Struct[]`, `a[i] = v`, `a[lo..hi]`, `a.push`/`pop`/`swap`/`fill`/`extend`/`get`, `bytes.builder(cap:)` (`.push.u16be`/`u32le`/`u64be`, `.bytes()`), `str.builder(cap:)` (`.push`, `.push.byte`/`int`/`hex`, `.str()`).
  - Bitwise/wrapping/clamping (infix `& | ^ ~ << >> >>>` with comparison-safe precedence, method, & `|>` pipe): `.and`/`.or`/`.xor`/`.not`/`.and.not`/`.shl`/`.shr`/`.shr.u`/`rotl`/`rotr`/`wrap.add`/`sub`/`mul`/`clamp.add`/`sub`/`popcnt`/`clz`/`ctz`/`bswap`.
  - Zero-copy `str` & bounded loops: `s[a..b]`, `s.byte(i)`, `s.find`/`find.last`, `s.trim.start`/`end`, `s.strip.prefix`/`suffix`, `s.uri.encode`/`decode`, `s.parse.i64`/`u64`/`f64`/`hex`, `s.is.empty`/`blank`/`int`/`ascii`, `s.eq.nocase`, lazy `s.lines()`/`split()`/`chars()`, `repeat until cond limit N { ... }`, `Cursor(input)` (`.pos`, `.eof()`, `.remaining()`, `.peek.byte()`, `.next.byte()`, `.skip.ws()`/`until()`, `.eat()`, `.take.until()`).
- **Concurrency, Light-OOP, Generics & GPU (`v0.9.0`):**
  - Light-OOP & ADTs: `object S { readonly a: str; private b: int; fn inc(var self) { self.b += 1 } }`, `interface { ... }` / `impl { ... }`, payload `enum Result { Ok(v: int), Err(msg: str) }` with exhaustive `.Ok(v)` `match`, zero-cost generics `[T]` + const sizes (`object Matrix[T, r: int, c: int]`).
  - Race-free concurrency: `parallel for i in 0..n { out[i] = ... }` (disjoint-write proof), `priority { on ... }` (strict top-to-bottom + TLA+ exclusion), `flow { nodes { ... }; wire { A ==> B ==> C; fetch { ok ==> build.in; err ==> dlq.in }; [a.out, b.out] ==> merge.in; split.out ==> [w1.in, w2.in] }; place { A -> cpu(0); B -> pool(4); C -> gpu(0) } }`, `parallel { a = e1; b = e2 }`, `race { ... }`.
  - Portable SIMD & GPU (`use gpu`): `f32x4` / `u8x16` (`--arch portable` multi-versioning), `kernel fn` & `kernel(tile: 4x4) fn` with `shared` + `gpu.barrier()` (3 compile-time proofs -> WGSL/NVPTX/AMDGPU + CPU/WASM fallback), `gpu.batch(...)` auto-fusion + Auto-SoA, single-source `linalg.{softmax,radixSort,matmul,conv2d,fft}` & pure-Verin `packages/std/`.

## 3 Canonical Examples
```verin
// 1. Level-1 Agent Script
use fs
policy audit = budget(fuel: 50000, calls: 200, time: 5s), caps(fs: "ro")
return under audit { fs.glob("src/**/*.ts") |> map(fs.read) |> where(.lines > 100) |> select("path", "lines") |> take(5) }
```
```verin
// 2. Verified Durable Statechart
use fs, sh, web
policy ciRetry = retry(after: 5s, backoff: 2x, cap: 30s, jitter: 20%, max: 3)
var approved = false
view canShip: bool = approved
invariant !(inState(deploying) && !canShip)
eventually inState(done) || inState(aborted)
state testing {
  repeat { r = try $`npm test`; until r.ok; retry under ciRetry } else -> aborted
  -> review
}
state review { on approve { approved = true } -> deploying; on reject -> aborted }
state deploying {
  out = transact { slot = web.post("https://deploy.example.com/slots", {})?; unwind web.delete("https://deploy.example.com/slots/" + slot.json.id); $`./rollout.sh`? }
  if out.ok { -> done } else { -> aborted }
}
final state done
final state aborted
```
```verin
// 3. Composed Machine (trait/has, contract, view)
trait Cancellable { on cancel(why) -> cancelled(why); final state cancelled(why) }
contract Gateway { accepts charge(n: int); emits paid(n: int); view ok: bool }
machine Stripe : Gateway { has Cancellable; view ok: bool = true; state ready { on charge(n) { emit paid(n) } } }
```

## Top 5 Gotchas
1. Loops: `for i in 0..n`, `for x in xs`, fuel-bounded `while cond [max N]` (`repeat` is state-only).
2. Declare `use` on line 1 for every capability.
3. Types use `:`, NEVER `->` (`fn add(a: int, b: int): int = a + b`); use `x is str|record|list|null` for type checks.
4. No implicit `"str" + int`: use `str(n)` or `"${n}"`; `json.decode` returns value or `null` (no `try`).
5. `view`s are pure read-only; mutate state only in `on` handlers; use `in(a, b)` for multi-state invariants/liveness.
