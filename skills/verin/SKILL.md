---
name: verin
description: Write, run, verify, trace, and diff capability-sandboxed Verin (.verin) scripts and durable workflows via verin_run, verin_verify, verin_trace, and verin_diff.
---

# Verin Code-Mode & Workflow Skill

Use `verin_run` for read-only multi-file codebase audits, log/NDJSON/CSV analysis, and structured data pipelines so all file scanning and aggregation runs inside a capability-sandboxed WebAssembly VM and returns only the compact JSON result.

## 5 Laws
1. `{...}` = blocks/records (`{a: 1}`), never directive config.
2. `(...)` = args, `key: val` opts, policy overrides (`fast(max: 10)`).
3. `:` = types/contracts (`x: int`, `fn f(n: int): int`, `view v: int`).
4. `->` = state transitions ONLY (`-> review`, `after 24h -> timedOut`).
5. `under` = monotonic `policy` (nested `under` only tightens budgets/caps).

Top-level statements = script (`return ...`); `state` blocks = durable statechart. `var x = 0` persists across snapshots; `x = 0` is local. Pipe item: `.`.

## Key Stdlib, Capabilities & Pipes
- **Caps (`use` on line 1):** `fs` (`fs.glob("src/**/*.ts", "services/*/manifest.json")`, `fs.read(path)` -> `{path, text, lines, bytes}`, `fs.list(".")`, `fs.exists`, `fs.stat`, `fs.write`, `fs.edit`), `web`, `sh`, `sql`, `kv`, `git`, `clock`, `rand`, `pty`.
- **Built-ins:** `json.decode` / `json.encode`, `data.csv` / `data.ndjson`, `int` / `num` / `str` / `keys` / `values` / `entries`, `math.abs/min/max/floor/ceil/round`, `path.join(a, b, c, ...)`, `bytes`, `crypto`, `ip`, `in(a, b)`.
- **Data & OOP:** `struct` for pure flat data (fields, defaults, invariants); `object` for data + methods (`self`/`var self`), `readonly`/`private` visibility, and single embedding `object Child(Parent)`. Target scope blocks: `with obj { .method(); .field = v }`. Copy-with-update: universal spread `{ ...val, field: newVal }`.
- **Methods:** `.len`, `.starts(p)`, `.ends(s)`, `.has(x)`, `.indexOf(s)`, `.slice(a, b)`, `.split(s)`, `.trim()`, `.lower()`, `.upper()`, `.push(item)`. Packed `bitset B : u8 { a, b }`: `f.a`, `.all()`, `.any()`, `.none()`, `.raw()`, `.count()`, `.has(mask)`, `.clear()`, `.fill()`. Records: `r[k] = v`, `r.a = v`. Bitwise (comparison-safe precedence): `&`, `|`, `^`, `~`, `<<`, `>>`, `>>>` (and `.and`/`.or`/`.xor`/`.not`/`.and.not`/`.shl`/`.shr`/`.shr.u`). State checks: `in(a, b)`.
- **Match & Cleanup:** Comma-only match patterns (`200, 201 => "ok"`). Use `defer` (always runs) and `unwind` (runs on error/rollback). Policies use `under <Policy>` or `under caps(...)`.
- **Hierarchical SCXML Statecharts:** `initial state`, nested compound `state`s, state-scoped `invariant`, parent-scoped RAII `var`s, `internal ->`, shallow `.history` & deep `.deepHistory` (`history { ... } -> fallback`), compound `final state ok(v)` -> `on done(v)`, eventless `always [when g]`, FIFO internal `raise ev(arg)`, `on *` / `on a, b` / `on err.*`, multi-target `-> par(a2, b2)`, and direct `parallel` branch escape.
- **Pipes:** `where`, `map` (supports bare fn refs like `| map(fs.read)` or `| map(summarize)`), `select(.a, .b)`, `omit(.secret)`, `pluck(.id)`, `sort(-.lines, .path)`, `group(.svc)`, `tally(.svc)`, `take(n)`, `skip(n)`, `first`, `last`, `count` / `count(.ok)`, `unique` / `unique(.id)`, `sum`, `avg`, `min`, `max`, `flatten`, `compact`, `lines`, `len`.

## Code-Mode Audit Example
```verin
use fs
policy audit = budget(fuel: 500000, calls: 2000, time: 15s), caps(fs: "ro")

return under audit {
  fs.glob("src/**/*.ts", "services/*/manifest.json")
    |> map(fs.read)
    |> where(.lines > 100)
    |> select(.path, .lines, .bytes)
    |> sort(-.lines, .path)
    |> take(5)
}
```

## Gotchas
1. Loops: `for i in 0..n`, `for x in xs`, fuel-bounded `while cond [max N]` (`repeat` is state-only).
2. No `let`/`const`/`function`/`===`/`#` comments: use `x = 1`, `fn f(x) { ... }`, `==`/`!=`, `//` comments.
3. No inline `fn(x) { ... }` lambdas: use `.` (`| map(.len)`), arrow (`x => x + 1`), or a top-level `fn` (`| map(myFn)`).
4. Use `str(n)` instead of `"count=" + n`; canonical idioms are `.starts`/`.ends`/`.has`/`json.decode`/`| where(...)`.
