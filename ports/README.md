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

## Head-to-Head Performance (Node 22 V8 vs. StateScript WASM vs. StateScript LLVM Native)

Measured on the exact same Linux x86_64 machine: **OG upstream JS/TS (V8)** vs. **StateScript WASM (`safe` & `fast`)** vs. **StateScript LLVM 22 Native (`--target native --mode fast`, Full LTO `-O3 -flto=full -march=native`)**:

| Library | Workload | OG (µs) | WASM Safe (µs) | WASM Fast (µs) | **LLVM Native (µs)** | **LLVM ops/s** | **LLVM vs OG** | **Native Bin** |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| **`gobreaker`** *(JS ref)* | `allow + report(ok)` | 0.05 | 6.41 | 1.66 | **0.031** | **32,309,134** | **1.6× FASTER** | **16 KB** |
| **`token-bucket`** | `try_remove(1)` | 0.16 | 6.47 | 3.93 | **0.066** | **15,218,615** | **2.4× FASTER** | **17 KB** |
| **`node-retry`** | compute 5-step backoff | 0.83 | 10.18 | 9.76 | **0.327** | **3,060,837** | **2.5× FASTER** | **13 KB** |
| **`cookie`** | `parseCookie` (4 pairs) | 1.20 | 6.33 | 6.36 | **0.514** | **1,944,118** | **2.3× FASTER** | **21 KB** |
| **`eventsource-parser`** | feed 1 SSE event | 0.50 | 19.49 | 16.33 | **1.399** | **714,652** | 2.80× | **26 KB** |
| **`redis-parser`** | parse `*3 SET key value` | 0.83 | 22.43 | 19.13 | **1.450** | **689,463** | 1.75× | **27 KB** |
| **`dotenv`** | parse 4-key `.env` | 3.51 | 22.88 | 21.37 | **1.527** | **654,747** | **2.3× FASTER** | **30 KB** |
| **`quick-lru`** | `set + get` (cap=32) | 0.62 | 54.98 | 48.76 | **2.274** | **439,764** | 3.67× | **31 KB** |
| **`compare-versions`** | `compare + satisfies` | 6.28 | 99.88 | 78.03 | **4.630** | **215,985** | **1.4× FASTER** | **32 KB** |
| **`ini`** | decode 6-line INI | 12.11 | 61.17 | 78.22 | **5.380** | **185,867** | **2.3× FASTER** | **34 KB** |

*(In full audited WASM `safe` mode with invariants + SHA-256 hash-chained journal enabled, `token-bucket` sustains **156,597 ops/s** and `gobreaker` sustains **125,484 ops/s**. LLVM Native binaries are **11×–60× faster** than WASM Fast and **beat V8 JS/TS outright on 7 of 10 libraries — by up to 2.5× faster** — in standalone 13–34 KB native binaries!)*


