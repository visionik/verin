# Verin System Library, Streams & Interop

Verin's System Library combines **BODE + Go ergonomics** on the surface with **Deno + WASI 0.2 capability isolation** underneath.

---

## 1. Naming & Ergonomics Rules

1. **`camelCase` by default**: all multi-word identifiers use `camelCase` (`maxBytes`, `distinctFrom`, `dropOldest`, `hmacSha256`, `waitFor`, `inState`).
2. **Uniform dot-modifier hierarchy**: execution modes attach uniformly to operations across every module (never `readStream`, `writeStream`, or `readBatch`):
   - `<cap>.<op>(...)`: eager single call (`fs.read`, `web.get`, `sql.query`, `llm.ask`)
   - `<cap>.<op>.stream(...)`: pull-based zero-copy stream (`Source<T>` for reads, `Sink<T>` for writes)
   - `<cap>.<op>.batch(...)`: concurrent fan-out returning `{ ok, failed }`
   - `<cap>.<op>.tap(...)`: pass-through streaming side-tap (e.g., `crypto.sha256.tap()`)
3. **One canonical way to do each thing**: flat, boring, memorable namespaces (`fs`, `git`, `web`, `sql`, `pty`, `crypto`, `flags`, `telemetry`, `llm`).
4. **No `async`/`await` coloring**: capability calls read sequentially (`res = web.get(url)?`); concurrency is expressed via `.batch`, `par(...)`, `.stream`, and `flow`.
5. **Strict Pure vs. Capability split**: Tier 1 pure modules require zero `use`; Tier 2 capabilities require explicit `use <cap>`, appear in the `.wasm` manifest, and are attenuable (`with { ... }`) and mockable in `verin test`.

---

## 2. Tier 1: Pure Core *(No `use` required · 100% deterministic in WASM)*

| Module | Core Surface | Notes |
| :--- | :--- | :--- |
| **`str`** *(zero-underscore dot-hierarchy)* | `len`, `byte(i)`, `s[a..b]`, `slice`, `before`, `after`, `trim` / `trim.start` / `trim.end`, `strip.prefix` / `strip.suffix`, `find` / `find.last`, `starts`, `ends`, `has`, `eq.nocase`, `lines()`, `split(sep)`, `chars()`, `lower`, `upper`, `replace`, `repeat`, `uri.encode` / `uri.decode`, `parse.i64` / `parse.u64` / `parse.f64` / `parse.hex`, `is.empty` / `is.blank` / `is.int` / `is.ascii`, `str.from.utf8` / `str.from.ascii`, `str.builder(cap:)` (`.push`, `.push.byte`, `.push.int`, `.push.hex`, `.str()`) | Zero-copy `{ ptr, len }` slices in LLVM & WASM linear memory; lazy zero-alloc `lines`/`split`/`chars` |
| **Bitwise / Wrapping / Clamping** *(method & `\|` pipe)* | `band`, `bor`, `bxor`, `bnot`, `shl`, `shr`, `rotl`, `rotr`, `wrap.add`, `wrap.sub`, `wrap.mul`, `clamp.add`, `clamp.sub`, `popcnt`, `clz`, `ctz`, `bswap` | Identical as `a.op(b)` or `a \| op(b)`; lowers to single-instruction ALU ops (`imul`/`rol`/`ctpop`) |
| **`list` & Typed Arrays** *(+ fused pipe verbs)* | `T[n]`, `T[n; fill]`, `T[](cap:)`, `soa Struct[]`, `a[i] = v`, `a[lo..hi]`, `get`, `push`, `pop`, `swap`, `fill`, `extend`, `bsearch`, `heap.push`, `heap.pop`; pipes: `where`, `map` (supports bare fn refs like `map(summarize)` or `map(fs.read)`), `select(.a, .b)`, `omit(.secret)`, `pluck(.id)`, `sort(-.lines, .path)`, `unique`/`uniq`, `group`, `tally`, `take`, `skip`/`drop`, `first`, `last`, `sum`, `avg`/`mean`, `min`, `max`, `count` (`count` or `count(.ok)`), `flatten`/`flat`, `compact`, `zip`, `len`, `par` | Contiguous flat arrays in LLVM & WASM linear memory; full 3-engine parity across Safe WASM, Fast WASM, and LLVM Native; single-loop `where`/`map`/`take`/`sum`/`count` pipe fusion |
| **`bytes`, `u8.is.*` & `Cursor`** | `find`, `find.last`, `find.bytes`, `find.any`, `count`, `eq`, `cmp`, `starts`, `ends`, `copy`, `xor`, `hex.encode`/`decode`, `base64.encode`/`decode`, `base64.url.*`, `utf8.valid`, `crc32`, `crc32c`, `xxhash32`, `xxhash64`, `u16be`..`u64le`, `bytes.builder(cap:)` (`.push.u16be`..`.u64le`/`.byte`/`.uleb128`/`.varint`/`.zigzag`, `.bytes()`), `u8.is.*` (`digit`/`hex`/`alpha`/`alnum`/`ws`/`ascii`), `Cursor(input)` (`.pos`, `.eof()`, `.remaining()`, `.peek.byte()`, `.next.byte()`, `.skip.ws()`, `.skip.until(b)`, `.skip.while.in(set)`, `.eat(pat)`, `.take.until(b)`, `.take.until.any(set)`, `.take.digits()`, `.take.ident()`, `.read.u64.dec()`, `.read.u64.hex()`, `.read.uleb128()`, `.read.varint()`, `.read.zigzag()`, `.read.bits(n)`) | Zero-copy SIMD/memchr/slice-by-4 C11 & WASM linear memory (zero host round-trips on hot loops) |
| **`map` / `LruMap` & `bitset`** | `map.new(cap:)`, `map.lru(cap:)`: `.get`, `.peek`, `.set`, `.del`, `.has`, `.evict`, `.keys`, `.len`; `bitset(n)`: `.set`, `.clear`, `.test`, `.count`, `.first.one`, `.first.zero`, `.and`, `.or` | O(1) hash + DLL LRU & packed `u64[]` hardware `POPCNT`/`TZCNT` bitsets with durable CoW `transact` rollback & JSON snapshots |
| **`glob` / `path` / `ip`** | `glob.match(pat, text)`, `glob.compile(pat)`; `path.norm`, `path.join(a, b, c, ...)`, `path.dir`, `path.base`, `path.ext`; `ip.parse`, `ip.cidr.has`, `ip.is.private`, `ip.is.loopback` | Linear-time O(N·M) ReDoS-free glob automaton, variadic POSIX lexical paths, IPv4/IPv6 + CIDR bitmasking |
| **`map` / `record` & Reflection** | `keys`, `values`, `entries`, `has`, `get`, `set`, `merge`, `pick`, `omit`, `v.type()` | Deterministic key order; `v.type()` returns runtime type name |
| **`json` / `yaml` / `csv` / `toml`** | `parse`, `encode`, `decode`, `stringify` *(plus `\| json` shorthand)* | Zero-dep codecs; auto-marshals `struct` & `enum` |
| **`path`** | `join`, `dir`, `base`, `ext`, `norm`, `rel` | Pure lexical only (no FS) |
| **`url`** | `parse`, `format`, `query` | Web-standard shape |
| **`re`** | `match`, `findAll`, `replace`, `split` | Linear-time (RE2-style, no ReDoS) |
| **`math`** | `min`, `max`, `clamp`, `abs`, `floor`, `ceil`, `round`, `sum`, `avg` | Unboxed native f64/i32 |
| **`cli`** *(single-source `packages/std/cli.verin` + `grammar : docopt`)* | `os.args() \| parse(MyCli)`, `cli.parse(args, spec)`, `cli.help(spec)` | Compile-time POSIX/Docopt CLI specs (`grammar Name : docopt <<<docopt ... docopt>>>`) with static flag/arg/subcommand typo checking, verbatim `--help`, and `verin doc` CLI reference tables across all 3 engines |
| **`linalg`** *(single-source `packages/std/linalg.verin`)* | `linalg.softmax`, `linalg.radixSort`, `linalg.matmul`, `linalg.conv2d`, `linalg.fft` | Pure Verin with automatic GPU offload under `use gpu` and deterministic CPU/WASM fallback |
| **`time`** | `parse`, `format`, `add`, `diff` | Pure RFC 3339 & durations *(wall clock lives in `use clock`)* |

> **Single-Source Pure-Verin Stdlib (`v0.9.0`):** `packages/std/` (`str`, `encoding`, `checksum`, `glob`, `ip`, `data`, `crypto`, `linalg`) is written in pure `.verin` and auto-linked/tree-shaken identically across Safe WASM, Fast `i64` WASM, and Full-LTO LLVM Native. Zero C crypto remains in the runtime.

---

## 3. Tier 2: Capabilities *(Explicit `use <cap>` · Dual-Host: Local & Edge)*

Grouped into 4 clean kits so any host (CLI, Node/Bun, Wasmtime, Cloudflare Worker, browser) only implements what a `.wasm` module actually requests.

### A. Workspace & OS Kit
| Module | Operations (supporting `.stream` / `.batch` where applicable) | Local Host | Edge Host |
| :--- | :--- | :--- | :--- |
| **`fs`** | `read`, `write`, `edit`, `patch`, `glob(p1, p2, ...)` (`glob.batch`), `grep`, `list`, `stat`, `exists`, `mkdir`, `move`, `copy`, `remove`, `open` | Confined OS FS + CoW `transact`/`sandbox` | Virtual FS / R2 / S3 / in-memory fork |
| **`git`** | `status`, `diff`, `log`, `show`, `blame`, `branch`, `switch`, `commit`, `restore`, `stash` | Local `git` | GitHub API / git-wasm |
| **`sh` / `proc`** | `` $`...` `` (`sh.exec`), `proc.start`, `proc.waitFor`, `proc.logs`, `proc.stop` | OS subprocesses | Remote sandbox / disabled |
| **`os`** | `os.args()`, `os.exe()`, `os.cwd()`, `os.stdout(s)`, `os.stderr(s)`, `os.env(k)` *(allowlisted in WASM)* | Native POSIX argv (`verin run f.verin -- <args>`) | Sandboxed `HostOptions.args` |
| **`pty`** | `write`, `writeln`, `read`, `spawn`, `match`, `resize`, `close` | Local TTY / `openpty` | WebSocket xterm stream / disabled |

### B. Network & Storage Kit
| Module | Operations | Local Host | Edge Host |
| :--- | :--- | :--- | :--- |
| **`web`** | `get`, `post`, `put`, `delete`, `request`, `fetch` *(SSRF-safe, `secret` auth sink)* | `fetch` + DNS/redirect guard | Edge `fetch` + allowlist |
| **`kv`** | `get`, `set`, `del`, `list`, `cas` *(compare-and-swap)* | SQLite WAL | Cloudflare KV / Durable Objects |
| **`sql`** | `query`, `exec`, `transact` *(parameterized only; zero SQL injection)* | `node:sqlite` / Postgres | Cloudflare D1 / Turso / Postgres |

### C. Determinism & Crypto Kit *(virtualizable in `test` and `sim`)*
| Module | Operations | Production | `test` / `sim` |
| :--- | :--- | :--- | :--- |
| **`clock`** | `now`, `mono` *(separate from `after`/`every` state timers)* | System clock | Virtual clock (`run.advance`) |
| **`rand`** | `int`, `float`, `uuid`, `bytes` | CSPRNG | Seeded PRNG (`--seed`) |
| **`crypto`** | `eq` *(constant-time)*, `blake3` *(8-way SIMD + `.bytes`, `.tap`)*, `sha256` *(SIMD + `.bytes`, `.tap`)*, `sha512` *(SIMD + `.bytes`, `.tap`)*, `hmac.sha256`, `hmac.sha512`, `aead.aes256gcm.seal`/`.open`, `aead.chacha20.seal`/`.open`, `ed25519.keygen`/`.sign`/`.verify`, `x25519.keygen`/`.shared`, `hkdf.sha256`, `scrypt` | Single-source pure-Verin `packages/std/crypto.verin` across all 3 engines (portable AES/GHASH/SIMD ops + SW fallback), accepts `secret` handles directly | Deterministic & cross-verified bit-for-bit |
| **`gpu`** | `gpu.batch`, `gpu.run`, `gpu.barrier()`, `gpu.gid.{x,y,z}()`, `gpu.lid.{x,y,z}()` | Formally verified `kernel fn` / `kernel(tile: WxH)` -> WebGPU WGSL, LLVM NVPTX, LLVM AMDGPU + auto-fusion & Auto-SoA | Deterministic CPU/WASM workgroup barrier-fission fallback |
| **`host`** | `secret("KEY")`, `env("VAR")` *(allowlisted only)* | Keyring / env | Worker secrets |

### D. Platform & Agent Kit
| Module | Operations | Backed By |
| :--- | :--- | :--- |
| **`flags`** | `bool`, `str`, `int`, `json`, `bool.live` / `live` *(sticky per run by default)* | OpenFeature / `@deft/accretive` |
| **`telemetry`** | `span`, `count`, `gauge`, `event` *(auto OTel traces + secret scrubbing)* | OpenTelemetry (OTLP) |
| **`llm`** | `ask(prompt, as: Schema)`, `embed` | Model router / vLLM / Edge AI |

---

## 4. Superior Fast I/O & Unified `stream` Architecture

Inspired by **Tokio** (`Framed`, `Bytes` zero-copy slices, cancellation), **Go** (tiny `Reader`/`Writer` composability), **Web Streams / Deno** (pull-based backpressure), and **Linux `splice`**:

### Zero-Copy Host Splicing
`Source<T>` and `Sink<T>` are opaque host-backed handles. When chaining host streams with `|`, **zero bytes enter WASM linear memory**, the host splices descriptors directly at native host speed while WASM governs capabilities, budgets, and cancellation:

```js
use fs, web, stream, crypto

secret uploadKey = host.secret("STORAGE_KEY")
hasher = crypto.sha256.tap()

// 5 GB file -> SHA-256 tap -> native zstd -> HTTP PUT (0 bytes copied to WASM RAM!)
fs.read.stream("backup.tar")
  | hasher
  | stream.zstd({ level: 3 })
  | web.put.stream("https://storage.acme.dev/backup.tar.zst", { auth: uploadKey })?

return { sha256: hasher.digest() }
```

### Uniform `.stream` Across All Capabilities
```js
// Logs (constant O(1) memory on multi-GB files)
fs.read.stream("huge.log") | stream.lines() | grep("ERROR") | take(20)

// Protocols & Tokio-style `Framed` decoding
fs.read.stream("capture.bin") | stream.decode(Packet) | where(.kind == 4) | stream.batch(100) | sql.exec.stream("events")?
web.get.stream("https://api.acme.dev/events")? | stream.parse(SseEvent) | take(5)

// SQL -> NDJSON -> File
sql.query.stream("SELECT id, kind, ms FROM runs")? | stream.ndjson() | fs.write.stream("runs.ndjson")

// Live LLM token streaming to terminal PTY
llm.ask.stream("Summarize this diff") | pty.write.stream()
```

### Core `stream` Stage Library
- **Framing & Text:** `stream.chunks(64kb)`, `stream.lines()`, `stream.decode(Codec)`, `stream.encode(Codec)`, `stream.framed(Codec)`, `stream.parse(Grammar)`, `stream.ndjson()`
- **Compression:** `stream.gzip()`, `stream.gunzip()`, `stream.zstd()`, `stream.unzstd()`
- **Control & Fan-Out:** `stream.batch(n, { flush })`, `stream.throttle(rate)`, `stream.buffer(cap)`, `stream.tee(sink)`, `stream.merge(s1, s2)`
- **Materializers:** `stream.collect()`, `stream.count()`, `stream.discard()`, `stream.last(n)`

Pull-based backpressure is automatic everywhere, and every open stream is **automatically closed/cancelled** on `take(n)`, `within` timeout, `transact` rollback, or state `exit`.

---

## 5. User-Defined Streams, Framers & Codecs (Zero New Keywords)

Rather than adding new reserved keywords (`codec`, `transform`, `source`, `sink`), Verin uses **Go-style structural contracts on `machine`** via optional `: Contract` annotations:

- **`machine M : Source`** → `accept pull` + `emits out(T)`
- **`machine M : Transform`** → `accept item(A), eof` + `emits out(B)`
- **`machine M : Sink`** → `accept item(T), eof` + `final state done(R)`
- **`machine M : Codec`** → `accept decode(bytes), eof, encode(T)` + `emits decoded(T), encoded(bytes)`

```js
machine JoinStackTraces : Transform {
  var current = ""

  state running {
    on item(line: str) {
      if line.starts("  at ") || line.starts("\t") {
        current += "\n" + line
      } else {
        if current.len > 0 { emit out(current) }
        current = line
      }
    }
    on eof {
      if current.len > 0 { emit out(current) }
      -> done
    }
  }

  final state done
}

fs.read.stream("server.log") | stream.lines() | JoinStackTraces() | grep("TypeError") | take(10)
```

Because custom streams compile to the **exact same `machine` `init`/`step` WASM ABI**, they are automatically resumable across pauses, fuzzable with `verin sim` (random TCP chunk splits), and usable in both `|` pipes and `flow` graphs. High-throughput codecs (`zstd`, `parquet`, `protobuf`) can also be implemented in Rust/Zig/C and imported as `.wasm` components.

---

## 6. Interop: JS/TS, Other WASM, MCP, OpenAPI & GraphQL

All external integrations lower into **one shared Typed Capability IR**, meaning zero special cases in WASM codegen, automatic OTel spans, automatic idempotency keys, manifest tracking, taint enforcement, and 1-line test mocking:

### A. JS / TS & npm Libraries (`extern capability`)
```js
extern capability stripe {
  read  fn getCustomer(id: str) -> Customer
  write fn charge(customerId: str, cents: int) -> ChargeResult
}
```
The host binds any JS/TS function or npm SDK, and `verin compile --emit-ts` emits typed TypeScript interfaces for the host adapter.

### B. Other WASM Modules (Rust, Go, MoonBit, Python, or `.verin`)
```js
use wasm "./imgResize.wasm" as img
use wasm "pkg:accretive/stats@0.1.0" as stats
```
Imported `.wasm` modules receive zero ambient OS/network authority unless explicitly attenuated via `with { ... }`.

### C. Schema-Driven APIs (`mcp`, `openapi`, `graphql`): Content-Hash Pinned!
```js
use mcp     "github" as gh
use openapi "./specs/stripe.json" as stripe
use graphql "./specs/github.graphql" as ghGql
```
- **OpenAPI 3.x:** `GET`/`HEAD` → `read`; `POST`/`PUT`/`PATCH`/`DELETE` → `write`; `servers[0].url` pins SSRF allowlists; `securitySchemes` bind to opaque `secret` handles.
- **GraphQL:** `query` → `read`; `mutation` → `write`; `subscription` → native `flow` output port; inline `<<<gql ... gql>>>` queries are validated against the schema **at compile time**.
- **Content-hash pinning (`statescript.lock`):** Remote schemas are pinned by **SHA-256 of exact bytes** via `statescript lock` and verified on every compile, preventing silent breaking changes, supply-chain `servers` URL hijacking, and upstream prompt-injection drift.

### Boundary Safety Invariant
Across every interop boundary (JS/TS, WASM, MCP, OpenAPI, GraphQL), only **serializable values** and **opaque host handles** (`Text`, `Blob`, `Secret`, `Source`, `Sink`) cross, never live JS class instances, prototypes, or raw callbacks.
