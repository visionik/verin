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

After zero-compromise WASM optimizations (specialized direct imports for hot string/record ops, mutable WASM `f64` globals for numeric root vars, greatest-fixpoint unboxed `f64` loop accumulators & `on`-handler fast locals, zero-secret `assertNotSecret` fast path) plus **Fast Level-1 Mode** (`--mode fast` / `stepFast` / granular `--fuel`, `--no-invariants`, `--no-journal`, `--lazy-snapshots` overrides):

| Library | Workload | OG (µs/op) | ST Safe (µs/op) | ST Fast (µs/op) | ST Fast (ops/s) | Fast / OG |
|---|---|---:|---:|---:|---:|---:|
| **`gobreaker`** *(JS ref)* | `allow + report(ok)` | 0.05 | 6.41 | **1.66** | **603,976** | 35.5× |
| **`token-bucket`** | `try_remove(1)` | 0.16 | 6.47 | **3.93** | **254,689** | 25.3× |
| **`cookie`** | `parseCookie` (4 pairs) | 1.20 | **6.33** | **6.36** | **157,292** | **5.3×** |
| **`node-retry`** | compute 5-step backoff | 0.83 | 10.18 | **9.76** | **102,458** | **11.7×** |
| **`eventsource-parser`** | feed 1 SSE event | 0.50 | 19.49 | **16.33** | **61,226** | 32.6× |
| **`redis-parser`** | parse `*3 SET key value` | 0.83 | 22.43 | **19.13** | **52,283** | 23.1× |
| **`dotenv`** | parse 4-key `.env` | 3.51 | 22.88 | **21.37** | **46,791** | **6.1×** |
| **`quick-lru`** | `set + get` (cap=32) | 0.62 | 54.98 | **48.76** | **20,508** | 79.1× |
| **`ini`** | decode 6-line INI | 12.11 | **61.17** | 78.22 | **16,348** *(safe)* | **5.0×** *(safe)* |
| **`compare-versions`** | `compare + satisfies` | 6.28 | 99.88 | **78.03** | **12,816** | **12.4×** |

*(In full audited `safe` mode with invariants + SHA-256 hash-chained journal enabled, `token-bucket` sustains **156,597 ops/s** and `gobreaker` sustains **125,484 ops/s**.)*


