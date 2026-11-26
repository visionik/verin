# StateScript Real-World Library Ports (10 Permissive-License Benchmarks)

10 widely used, small, permissive-licensed (MIT / ISC / BSD-2-Clause) open-source libraries ported to **StateScript v0.3.0**, compiled to standalone sandboxed `.wasm` binaries, parity-tested against upstream behavior, formally verified where stateful, and audited for real upstream bugs.

## Summary Metrics (OG Upstream vs. StateScript)

| # | Library | Upstream & License | OG SLOC | ST SLOC | SLOC Δ | OG CC | ST CC | CC Δ | `.wasm` Size |
|---:|---|---|---:|---:|---:|---:|---:|---:|---:|
| 1 | [`gobreaker.st`](./gobreaker.st) | `sony/gobreaker` (MIT) | 266 | 114 | **-57%** | 33 | 23 | **-30%** | 5,118 B |
| 2 | [`eventsource-parser.st`](./eventsource-parser.st) | `rexxars/eventsource-parser` (MIT) | 376 | 147 | **-61%** | 117 | 50 | **-57%** | 7,286 B |
| 3 | [`node-retry.st`](./node-retry.st) | `tim-kos/node-retry` (MIT) | 223 | 108 | **-52%** | 49 | 29 | **-41%** | 6,172 B |
| 4 | [`cookie.st`](./cookie.st) | `jshttp/cookie` (MIT) | 273 | 104 | **-62%** | 100 | 55 | **-45%** | 7,376 B |
| 5 | [`dotenv.st`](./dotenv.st) | `motdotla/dotenv` (BSD-2-Clause) | 302 | 90 | **-70%** | 150 | 31 | **-79%** | 5,620 B |
| 6 | [`ini.st`](./ini.st) | `npm/ini` (ISC) | 225 | 152 | **-32%** | 84 | 69 | **-18%** | 9,211 B |
| 7 | [`compare-versions.st`](./compare-versions.st) | `omichelsen/compare-versions` (MIT) | 95 | 144 | +52% | 50 | 85 | +70% | 10,158 B |
| 8 | [`quick-lru.st`](./quick-lru.st) | `sindresorhus/quick-lru` (MIT) | 258 | 114 | **-56%** | 62 | 35 | **-44%** | 6,569 B |
| 9 | [`token-bucket.st`](./token-bucket.st) | `jhurliman/node-rate-limiter` (MIT) | 145 | 65 | **-55%** | 37 | 23 | **-38%** | 4,847 B |
| 10 | [`redis-parser.st`](./redis-parser.st) | `NodeRedis/node-redis-parser` (MIT) | 370 | 97 | **-74%** | 70 | 35 | **-50%** | 7,103 B |
| | **TOTAL (10 libraries)** | **All MIT / ISC / BSD-2-Clause** | **2,533** | **1,135** | **-55%** | **752** | **435** | **-42%** | **69,460 B** |

*(SLOC = non-blank, non-comment source lines; CC = McCabe cyclomatic complexity.)*

## Run Parity, Bug-Fix & Formal Verification Tests

```bash
node --test test/ports.test.ts
```

## Head-to-Head Performance (Node 22, Hot `.wasm` `createLiveMachine` vs. OG JS/TS)

After WASM optimizations (native `i32` range counter loops, mutable WASM global `$fuel`, native WASM `i32`/`f64` local slots, unboxed `f64`/`i32` arithmetic & short-circuit booleans, and `createLiveMachine` lazy views + handle reset):

| Library | Workload | OG (µs/op) | StateScript (µs/op) | StateScript (ops/s) | Ratio (ST/OG) | Speedup vs Pre-Opt |
|---|---|---:|---:|---:|---:|---:|
| **`token-bucket`** | `try_remove(1)` | 0.18 | **10.1** | **98,957** | 56.1× | 1.4× |
| **`node-retry`** | compute 5-step backoff | 1.23 | **11.8** | **84,533** | **9.6×** | **4.0×** |
| **`gobreaker`** *(JS ref)* | `allow + report(ok)` | 0.06 | **19.9** | **50,370** | 330.8× | ~1.0× |
| **`cookie`** | `parseCookie` (4 pairs) | 1.37 | **27.3** | **36,623** | **19.9×** | **2.7×** |
| **`redis-parser`** | parse `*3 SET key value` | 0.99 | **36.8** | **27,161** | 37.3× | **1.8×** |
| **`eventsource-parser`** | feed 1 SSE event | 0.49 | **57.2** | **17,472** | 117.2× | 1.3× |
| **`dotenv`** | parse 4-key `.env` | 3.59 | **66.1** | **15,133** | **18.4×** | **9.7×** |
| **`quick-lru`** | `set + get` (cap=32) | 0.22 | **69.5** | **14,387** | 315.9× | 1.2× |
| **`compare-versions`** | `compare + satisfies` | 3.46 | **100.2** | **9,977** | **28.9×** | **4.1×** |
| **`ini`** | decode 6-line INI | 13.83 | **151.7** | **6,591** | **11.0×** | **23.0×** |

