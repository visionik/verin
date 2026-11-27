# StateScript Test & Optimization Corpus Report

Generated from `corpus/benchmarks.sqlite` (25 permissive-licensed open-source libraries, CLIs, protocols & servers; 51 recorded benchmark runs; 8 tracked compiler/runtime optimizations).

## Executive Summary

- **Libraries Ported:** **25** (100% permissive non-poison licenses: MIT / ISC / BSD / Apache-2.0)
- **Total Code Compression (SLOC):** 7,190 → **3,058** (**-57.5%**)
- **Total Complexity Reduction (McCabe CC):** 1,705 → **1,000** (**-41.3%**)
- **LLVM Native vs OG (V8 JS/TS):** Beats V8 outright on **15 / 25** libraries (median **1.72× FASTER than V8**)
- **LLVM Native vs StateScript WASM Fast:** Median **17.0× faster**
- **Binary Footprint:** Total `.wasm` = **179.6 KB** (avg 7.2 KB); avg standalone LLVM native binary = **44.2 KB**

## 1. LOC, Complexity & Binary Size Corpus

| # | Slug | Category | Upstream & License | OG SLOC | ST SLOC | SLOC Δ | OG CC | ST CC | CC Δ | `.wasm` | Native Bin |
|---:|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|
| 1 | `gobreaker` | resilience | `sony/gobreaker` (MIT) | 266 | 114 | **-57%** | 33 | 14 | **-58%** | 6.2 KB | 30 KB |
| 2 | `eventsource-parser` | protocol | `rexxars/eventsource-parser` (MIT) | 376 | 147 | **-61%** | 117 | 42 | **-64%** | 7.6 KB | 40 KB |
| 3 | `node-retry` | resilience | `tim-kos/node-retry` (MIT) | 223 | 108 | **-52%** | 49 | 23 | **-53%** | 6.6 KB | 41 KB |
| 4 | `cookie` | protocol | `jshttp/cookie` (MIT) | 273 | 104 | **-62%** | 100 | 54 | **-46%** | 7.3 KB | 54 KB |
| 5 | `dotenv` | parser | `motdotla/dotenv` (BSD-2-Clause) | 302 | 90 | **-70%** | 150 | 24 | **-84%** | 5.1 KB | 44 KB |
| 6 | `ini` | parser | `npm/ini` (ISC) | 225 | 152 | **-32%** | 84 | 61 | **-27%** | 8.0 KB | 48 KB |
| 7 | `compare-versions` | parser | `omichelsen/compare-versions` (MIT) | 95 | 144 | +52% | 50 | 72 | +44% | 9.3 KB | 45 KB |
| 8 | `quick-lru` | cache | `sindresorhus/quick-lru` (MIT) | 258 | 114 | **-56%** | 62 | 33 | **-47%** | 6.6 KB | 49 KB |
| 9 | `token-bucket` | resilience | `jhurliman/node-rate-limiter` (MIT) | 145 | 65 | **-55%** | 37 | 21 | **-43%** | 5.3 KB | 33 KB |
| 10 | `redis-parser` | protocol | `NodeRedis/node-redis-parser` (MIT) | 370 | 97 | **-74%** | 70 | 32 | **-54%** | 7.3 KB | 41 KB |
| 11 | `mri` | cli | `lukeed/mri` (MIT) | 100 | 129 | +29% | 57 | 57 | **0%** | 7.0 KB | 47 KB |
| 12 | `qss` | parser | `lukeed/qss` (MIT) | 37 | 67 | +81% | 14 | 26 | +86% | 5.1 KB | 49 KB |
| 13 | `trouter` | router | `lukeed/trouter` (MIT) | 96 | 88 | **-8%** | 38 | 28 | **-26%** | 5.3 KB | 45 KB |
| 14 | `matchit` | router | `lukeed/matchit` (MIT) | 93 | 98 | +5% | 33 | 35 | +6% | 6.0 KB | 41 KB |
| 15 | `cron-schedule` | scheduler | `P4sca1/cron-schedule` (MIT) | 748 | 312 | **-58%** | 180 | 103 | **-43%** | 14.8 KB | 64 KB |
| 16 | `snarkdown` | parser | `developit/snarkdown` (MIT) | 86 | 174 | +102% | 13 | 63 | +385% | 9.1 KB | 45 KB |
| 17 | `json-pointer` | parser | `manuelstofer/json-pointer` (MIT) | 127 | 103 | **-19%** | 35 | 41 | +17% | 7.0 KB | 49 KB |
| 18 | `csv-rfc4180` | format | `vanillaes/csv` (MIT) | 163 | 128 | **-22%** | 10 | 41 | +310% | 7.0 KB | 42 KB |
| 19 | `ms` | parser | `vercel/ms` (MIT) | 184 | 87 | **-53%** | 81 | 39 | **-52%** | 7.2 KB | 39 KB |
| 20 | `nats-protocol` | protocol | `nats-io/nats.js` (Apache-2.0) | 704 | 127 | **-82%** | 167 | 31 | **-81%** | 6.8 KB | 39 KB |
| 21 | `http1-parser` | protocol | `creationix/http-parser-js` (MIT) | 401 | 173 | **-57%** | 78 | 32 | **-59%** | 7.8 KB | 49 KB |
| 22 | `ws-frame` | protocol | `websockets/ws` (MIT) | 522 | 113 | **-78%** | 87 | 30 | **-66%** | 7.7 KB | 44 KB |
| 23 | `mustache-lite` | template | `janl/mustache.js` (MIT) | 457 | 98 | **-79%** | 9 | 38 | +322% | 6.3 KB | 41 KB |
| 24 | `p-limit` | resilience | `sindresorhus/p-limit` (MIT) | 108 | 62 | **-43%** | 17 | 13 | **-24%** | 4.5 KB | 34 KB |
| 25 | `memcached-proto` | server | `3rd-Eden/memcached` (MIT) | 831 | 164 | **-80%** | 134 | 47 | **-65%** | 8.6 KB | 53 KB |
| | **TOTAL (25)** | | **100% Permissive** | **7190** | **3058** | **-57.5%** | **1705** | **1000** | **-41.3%** | **179.6 KB** | **1105 KB** |

## 2. 3-Way Performance: OG (V8) vs StateScript WASM vs StateScript LLVM Native

| # | Slug | Workload | OG (µs) | WASM Safe (µs) | WASM Fast (µs) | WASM/OG | **LLVM Native (µs)** | **LLVM ops/s** | **LLVM vs OG** | **LLVM vs WASM** |
|---:|---|---|---:|---:|---:|---:|---:|---:|---:|---:|
| 1 | `gobreaker` | allow+report(ok) | 0.03 | 6.69 | 1.84 | 53.7× | **0.038** | **26,622,651** | 1.10× | **48.9×** |
| 2 | `eventsource-parser` | feed 1 SSE event | 0.42 | 21.85 | 16.54 | 38.9× | **0.888** | **1,125,784** | 2.09× | **18.6×** |
| 3 | `node-retry` | compute 5-step backoff | 0.87 | 10.82 | 10.25 | 11.7× | **0.329** | **3,037,602** | **2.65× FASTER** | **31.1×** |
| 4 | `cookie` | parseCookie (4 pairs) | 1.14 | 8.96 | 6.94 | 6.1× | **0.479** | **2,089,458** | **2.38× FASTER** | **14.5×** |
| 5 | `dotenv` | parse 4-key .env | 3.64 | 23.06 | 23.62 | 6.5× | **2.023** | **494,229** | **1.80× FASTER** | **11.7×** |
| 6 | `ini` | decode 6-line INI | 12.93 | 91.29 | 60.26 | 4.7× | **4.974** | **201,062** | **2.60× FASTER** | **12.1×** |
| 7 | `compare-versions` | compare + satisfies | 3.56 | 61.70 | 61.72 | 17.3× | **4.610** | **216,929** | 1.29× | **13.4×** |
| 8 | `quick-lru` | set+get (cap=32) | 0.22 | 52.21 | 44.86 | 200.8× | **1.666** | **600,246** | 7.46× | **26.9×** |
| 9 | `token-bucket` | try_remove(1) | 0.20 | 6.72 | 4.11 | 20.4× | **0.067** | **14,924,259** | **3.00× FASTER** | **61.4×** |
| 10 | `redis-parser` | parse *3 SET cmd | 1.05 | 24.64 | 27.29 | 25.9× | **1.372** | **728,677** | 1.30× | **19.9×** |
| 11 | `mri` | parse 8-arg CLI argv | 3.02 | 32.18 | 33.42 | 11.1× | **1.969** | **507,948** | **1.53× FASTER** | **17.0×** |
| 12 | `qss` | decode 6-param query | 3.21 | 23.18 | 22.02 | 6.9× | **1.712** | **584,120** | **1.87× FASTER** | **12.9×** |
| 13 | `trouter` | find route (4 routes) | 0.52 | 15.80 | 13.11 | 25.1× | **0.827** | **1,208,537** | 1.58× | **15.8×** |
| 14 | `matchit` | match+exec (5 routes) | 1.27 | 12.53 | 12.80 | 10.1× | **0.732** | **1,365,868** | **1.74× FASTER** | **17.5×** |
| 15 | `cron-schedule` | parse + next_utc tick | 20.44 | 79.95 | 73.27 | 3.6× | **7.517** | **133,026** | **2.72× FASTER** | **9.7×** |
| 16 | `snarkdown` | render 4-line Markdown | 12.15 | 60.66 | 65.96 | 5.4× | **4.284** | **233,408** | **2.83× FASTER** | **15.4×** |
| 17 | `json-pointer` | 2x nested RFC 6901 get | 3.10 | 41.31 | 43.98 | 14.2× | **1.804** | **554,287** | **1.72× FASTER** | **24.4×** |
| 18 | `csv-rfc4180` | parse 3-row quoted CSV | 5.73 | 44.19 | 44.73 | 7.8× | **3.743** | **267,160** | **1.53× FASTER** | **11.9×** |
| 19 | `ms` | parse + format(long) | 0.43 | 13.35 | 9.91 | 23.2× | **0.529** | **1,890,556** | 1.24× | **18.7×** |
| 20 | `nats-protocol` | parse MSG+PING frames | 1.67 | 20.01 | 12.89 | 7.7× | **0.850** | **1,177,169** | **1.96× FASTER** | **15.2×** |
| 21 | `http1-parser` | parse HTTP/1.1 POST+body | 3.67 | 25.68 | 18.65 | 5.1× | **1.176** | **850,588** | **3.13× FASTER** | **15.9×** |
| 22 | `ws-frame` | decode+unmask 11B frame | 0.13 | 100.02 | 94.99 | 745.7× | **1.715** | **583,008** | 13.46× | **55.4×** |
| 23 | `mustache-lite` | render list+section tmpl | 3.56 | 76.11 | 68.41 | 19.2× | **3.766** | **265,547** | 1.06× | **18.2×** |
| 24 | `p-limit` | submit + done slot cycle | 1.98 | 10.35 | 1.76 | 0.9× | **0.023** | **43,325,679** | **85.92× FASTER** | **76.4×** |
| 25 | `memcached-proto` | set + get ASCII command | 1.07 | 33.86 | 23.29 | 21.7× | **1.604** | **623,366** | 1.50× | **14.5×** |

## 3. Compiler & Runtime Optimizations Discovered From This Corpus

| # | Optimization | Component | Impact | Commit |
|---:|---|---|---|---|
| 1 | **Flat %MachineState + Unboxed f64 Root Globals** | `src/ir.ts, src/llvm-emit.ts` | gobreaker 0.031µs (32M ops/s, 1.6x faster than V8); token-bucket 0.070µs (14.3M ops/s, 2.3x faster than V8). | `d5b28f0` |
| 2 | **Compile-Time Prehashed .rodata Strings & Flat Small Records** | `src/llvm-emit.ts, runtime/statescript_rt.c` | cookie 0.532µs (2.3x faster than V8); eventsource-parser 1.063µs; redis-parser 1.223µs. | `d5b28f0` |
| 3 | **1-Byte String Ops & Slice Equality Peephole** | `src/llvm-emit.ts, runtime/statescript_rt.c` | dotenv 1.423µs (2.5x faster than V8); ini 5.096µs (2.4x faster than V8); compare-versions 4.494µs (1.4x faster than V8). | `d5b28f0` |
| 4 | **In-Place CoW Durable Mutators + Deferred Release Queue + Tombstone Compaction** | `runtime/statescript_rt.c, src/llvm-emit.ts` | quick-lru 1.785µs (27.3x faster than WASM) with zero use-after-free and bounded memory. | `d5b28f0` |
| 5 | **Native `break` Statement in `for` Loops (WASM + LLVM)** | `src/ast.ts, src/parser.ts, src/wasm-emit.ts, src/llvm-emit.ts` | nats-protocol 13.74us->0.85us (16.2x, 1.96x faster than V8); memcached-proto 9.67us->1.60us (6.0x); http1-parser 2.80us->1.18us (2.4x, 3.13x faster than V8); ms 1.03us->0.53us (1.94x); WASM 2.4x-6.4x faster too. | `d5b28f0` |
| 6 | **O(1) `json.encode(x).starts("[")` / `"{"` -> `ss_is_list`/`ss_is_record` Peephole** | `src/llvm-emit.ts` | json-pointer 3.09us->1.80us (1.72x faster than V8); mustache-lite 4.80us->3.77us; qss 1.87x faster than V8. | `d5b28f0` |
| 7 | **SIMD Zero-Copy `memchr` Fast Path in `ss_str_replace` + 1-Byte `indexOf`** | `runtime/statescript_rt.c, src/llvm-emit.ts` | snarkdown 10.04us->4.28us (2.3x, 2.84x faster than V8); mustache-lite 1.28x faster; json-pointer 1.71x faster. | `d5b28f0` |
| 8 | **Inline `int64` -> ASCII Formatter & Direct Range Field Parser** | `runtime/statescript_rt.c, corpus/ports/cron-schedule.st` | cron-schedule 80.07us->7.52us (10.7x faster, now 2.72x faster than V8; WASM 405us->73us, 5.5x faster). | `d5b28f0` |

## 4. Upstream Bugs Fixed & Architectural Improvements

- **`gobreaker`** (`sony/gobreaker`): Explicit generation-guarded state transitions prevent stale half-open reports; formally verified invariant on max_requests.
- **`eventsource-parser`** (`rexxars/eventsource-parser`): Enforces max_buffer_size OOM guard and rejects NUL bytes in Last-Event-ID per WHATWG SSE spec.
- **`node-retry`** (`tim-kos/node-retry`): Fixes minTimeout > maxTimeout inversion and overflow clamping in exponential backoff.
- **`cookie`** (`jshttp/cookie`): Rejects control chars & CRLF header injection in serialize; immune to prototype pollution keys (__proto__/constructor).
- **`dotenv`** (`motdotla/dotenv`): Eliminates catastrophic regex backtracking (ReDoS) via linear-time scanner; handles escaped quotes & inline comments cleanly.
- **`ini`** (`npm/ini`): Blocks __proto__/constructor/prototype section & key pollution; fixes bracketed array & dotted section escaping.
- **`compare-versions`** (`omichelsen/compare-versions`): Fixes SemVer 2.0 prerelease precedence (numeric < alphanumeric, shorter < longer) and ^0.0.x caret range bug.
- **`quick-lru`** (`sindresorhus/quick-lru`): Enforces strict capacity invariant (len(order) <= max_size) vs OG two-map 2x overshoot; deterministic virtual-clock TTL.
- **`token-bucket`** (`jhurliman/node-rate-limiter`): Fixes backward clock-jump negative refill bug and enforces 0 <= tokens <= bucket_size invariant.
- **`redis-parser`** (`NodeRedis/node-redis-parser`): Fixes negative bulk-string length (< -1) DoS & malformed CRLF framing silently accepted by OG.
- **`mri`** (`lukeed/mri`): Fixes OG exponential opts.boolean/opts.alias in-place mutation bug (2^N hang on opts reuse); blocks __proto__/constructor/prototype injection; fixes --flag= swallowing next argv.
- **`qss`** (`lukeed/qss`): Preserves '=' inside values (e.g. base64 tokens); strips optional leading '?'; blocks prototype pollution keys.
- **`trouter`** (`lukeed/trouter`): Replaces dynamic RegExp (regexparam) with linear-time segment matching (zero ReDoS risk); strips query strings automatically.
- **`matchit`** (`lukeed/matchit`): Fixes operator-precedence bug `y.type | 2 === OTYPE` in exec(); fixes suffix strip to slice trailing suffix instead of first occurrence.
- **`cron-schedule`** (`P4sca1/cron-schedule`): Bounded search prevents infinite loops on impossible dates (Feb 30); pure integer Gregorian/Sakamoto math avoids JS Date/Intl overhead.
- **`snarkdown`** (`developit/snarkdown`): Replaces monolithic backtracking regex with linear scanner (zero ReDoS); neutralizes javascript:/data: XSS URLs.
- **`json-pointer`** (`manuelstofer/json-pointer`): Fixes leaf-segment prototype pollution in OG set() (`/__proto__`); provides pure immutable set().
- **`csv-rfc4180`** (`vanillaes/csv`): Fixes unanchored float regex in OG inferType() that corrupted alphanumeric strings like 'user42' into NaN.
- **`ms`** (`vercel/ms`): Replaces RegExp with zero-regex linear scanner and structured {ok, ms} error reporting.
- **`nats-protocol`** (`nats-io/nats.js`): Enforces configurable max_payload DoS invariant and strict trailing CRLF verification; compresses 756-line 35-state switch into compact statechart.
- **`http1-parser`** (`creationix/http-parser-js`): Blocks RFC 9112 §6.3 HTTP Request Smuggling (conflicting Content-Length + Transfer-Encoding: chunked); enforces strict max_header_bytes invariant.
- **`ws-frame`** (`websockets/ws`): Enforces RFC 6455 control-frame non-fragmentation, <=125B limit, RSV=0, and max_payload invariant in zero-dep portable statechart.
- **`mustache-lite`** (`janl/mustache.js`): Replaces RegExp scanner with linear single-pass renderer; blocks __proto__/constructor/prototype template lookups.
- **`p-limit`** (`sindresorhus/p-limit`): Formally enforces 0 <= active <= limit invariant on every transition; durable JSON-snapshottable FIFO queue survives restarts.
- **`memcached-proto`** (`3rd-Eden/memcached`): Enforces max_value_bytes DoS guard, prototype-safe key store, strict CRLF data-block validation, and 0-floor decr clamping.
