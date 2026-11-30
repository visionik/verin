# Verin Test & Optimization Corpus Report

Generated from `corpus/benchmarks.sqlite` (226 permissive-licensed open-source libraries, CLIs, protocols & servers; 2747 recorded benchmark runs; 35 tracked compiler/runtime optimizations).

## Executive Summary

- **Libraries Ported:** **226** (100% permissive non-poison licenses: MIT / ISC / BSD / Apache-2.0)
- **Total Code Compression (SLOC):** 38,836 → **18,207** (**-53.1%**)
- **Total Complexity Reduction (McCabe CC):** 8,791 → **6,697** (**-23.8%**)
- **LLVM Native vs OG (V8 JS/TS):** Beats V8 outright on **214 / 226** libraries (median **2.94× FASTER than V8**)
- **LLVM Native vs Verin WASM Fast:** Median **14.5× faster**
- **Binary Footprint:** Total `.wasm` = **1924.5 KB** (avg 8.5 KB); avg standalone LLVM native binary = **65.9 KB**

## 1. LOC, Complexity & Binary Size Corpus

| # | Slug | Category | Upstream & License | OG SLOC | ST SLOC | SLOC Δ | OG CC | ST CC | CC Δ | `.wasm` | Native Bin |
|---:|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|
| 1 | `gobreaker` | resilience | `sony/gobreaker` (MIT) | 266 | 114 | **-57%** | 33 | 14 | **-58%** | 7.0 KB | 38 KB |
| 2 | `eventsource-parser` | protocol | `rexxars/eventsource-parser` (MIT) | 376 | 137 | **-64%** | 117 | 63 | **-46%** | 14.4 KB | 61 KB |
| 3 | `node-retry` | resilience | `tim-kos/node-retry` (MIT) | 223 | 108 | **-52%** | 49 | 23 | **-53%** | 7.3 KB | 69 KB |
| 4 | `cookie` | protocol | `jshttp/cookie` (MIT) | 273 | 104 | **-62%** | 100 | 54 | **-46%** | 7.7 KB | 150 KB |
| 5 | `dotenv` | parser | `motdotla/dotenv` (BSD-2-Clause) | 302 | 90 | **-70%** | 150 | 24 | **-84%** | 5.5 KB | 78 KB |
| 6 | `ini` | parser | `npm/ini` (ISC) | 225 | 152 | **-32%** | 84 | 61 | **-27%** | 8.3 KB | 156 KB |
| 7 | `compare-versions` | parser | `omichelsen/compare-versions` (MIT) | 95 | 144 | +52% | 50 | 72 | +44% | 9.6 KB | 75 KB |
| 8 | `quick-lru` | cache | `sindresorhus/quick-lru` (MIT) | 258 | 102 | **-61%** | 62 | 36 | **-42%** | 13.1 KB | 225 KB |
| 9 | `token-bucket` | resilience | `jhurliman/node-rate-limiter` (MIT) | 145 | 65 | **-55%** | 37 | 21 | **-43%** | 5.9 KB | 38 KB |
| 10 | `redis-parser` | protocol | `NodeRedis/node-redis-parser` (MIT) | 370 | 97 | **-74%** | 70 | 32 | **-54%** | 7.7 KB | 64 KB |
| 11 | `mri` | cli | `lukeed/mri` (MIT) | 100 | 129 | +29% | 57 | 57 | **0%** | 7.3 KB | 149 KB |
| 12 | `qss` | parser | `lukeed/qss` (MIT) | 37 | 67 | +81% | 14 | 26 | +86% | 5.4 KB | 144 KB |
| 13 | `trouter` | router | `lukeed/trouter` (MIT) | 96 | 151 | +57% | 38 | 51 | +34% | 13.5 KB | 70 KB |
| 14 | `matchit` | router | `lukeed/matchit` (MIT) | 93 | 98 | +5% | 33 | 35 | +6% | 6.3 KB | 68 KB |
| 15 | `cron-schedule` | scheduler | `P4sca1/cron-schedule` (MIT) | 748 | 312 | **-58%** | 180 | 103 | **-43%** | 15.5 KB | 90 KB |
| 16 | `snarkdown` | parser | `developit/snarkdown` (MIT) | 86 | 174 | +102% | 13 | 63 | +385% | 9.3 KB | 78 KB |
| 17 | `json-pointer` | parser | `manuelstofer/json-pointer` (MIT) | 127 | 103 | **-19%** | 35 | 41 | +17% | 7.4 KB | 78 KB |
| 18 | `csv-rfc4180` | format | `vanillaes/csv` (MIT) | 163 | 128 | **-22%** | 10 | 41 | +310% | 7.3 KB | 67 KB |
| 19 | `ms` | parser | `vercel/ms` (MIT) | 184 | 87 | **-53%** | 81 | 39 | **-52%** | 7.8 KB | 58 KB |
| 20 | `nats-protocol` | protocol | `nats-io/nats.js` (Apache-2.0) | 704 | 127 | **-82%** | 167 | 31 | **-81%** | 7.2 KB | 61 KB |
| 21 | `http1-parser` | protocol | `creationix/http-parser-js` (MIT) | 401 | 173 | **-57%** | 78 | 32 | **-59%** | 8.2 KB | 77 KB |
| 22 | `ws-frame` | protocol | `websockets/ws` (MIT) | 522 | 107 | **-80%** | 87 | 27 | **-69%** | 13.5 KB | 63 KB |
| 23 | `mustache-lite` | template | `janl/mustache.js` (MIT) | 457 | 98 | **-79%** | 9 | 38 | +322% | 6.5 KB | 67 KB |
| 24 | `p-limit` | resilience | `sindresorhus/p-limit` (MIT) | 108 | 62 | **-43%** | 17 | 14 | **-18%** | 5.1 KB | 48 KB |
| 25 | `memcached-proto` | server | `3rd-Eden/memcached` (MIT) | 831 | 190 | **-77%** | 134 | 53 | **-60%** | 16.5 KB | 168 KB |
| 26 | `brace-expansion` | parser | `juliangruber/brace-expansion` (MIT) | 158 | 154 | **-3%** | 42 | 62 | +48% | 8.4 KB | 66 KB |
| 27 | `posix-path` | cli | `browserify/path-browserify` (MIT) | 396 | 41 | **-90%** | 141 | 15 | **-89%** | 10.9 KB | 58 KB |
| 28 | `jwt-lite` | protocol | `auth0/jwt-decode` (MIT) | 84 | 58 | **-31%** | 26 | 14 | **-46%** | 5.8 KB | 150 KB |
| 29 | `bytes` | parser | `visionmedia/bytes.js` (MIT) | 85 | 74 | **-13%** | 34 | 32 | **-6%** | 6.2 KB | 56 KB |
| 30 | `cidr-ip` | protocol | `indutny/node-ip` (MIT) | 364 | 83 | **-77%** | 117 | 37 | **-68%** | 6.9 KB | 67 KB |
| 31 | `stomp-parser` | protocol | `stomp-js/stompjs` (Apache-2.0) | 162 | 119 | **-27%** | 19 | 27 | +42% | 7.4 KB | 146 KB |
| 32 | `mqtt-packet` | protocol | `mqttjs/mqtt-packet` (MIT) | 627 | 130 | **-79%** | 170 | 36 | **-79%** | 14.8 KB | 72 KB |
| 33 | `smtp-server` | server | `nodemailer/smtp-server` (MIT) | 1041 | 158 | **-85%** | 288 | 29 | **-90%** | 8.9 KB | 65 KB |
| 34 | `json-patch` | format | `Starcounter-Jack/JSON-Patch` (MIT) | 506 | 149 | **-71%** | 148 | 74 | **-50%** | 10.2 KB | 89 KB |
| 35 | `toml-lite` | format | `iarna/iarna-toml` (ISC) | 1443 | 163 | **-89%** | 224 | 88 | **-61%** | 9.5 KB | 83 KB |
| 36 | `sliding-window` | resilience | `animir/node-rate-limiter-flexible` (ISC) | 180 | 52 | **-71%** | 42 | 9 | **-79%** | 4.5 KB | 31 KB |
| 37 | `leaky-bucket` | resilience | `jhurliman/node-rate-limiter` (MIT) | 130 | 40 | **-69%** | 28 | 6 | **-79%** | 4.1 KB | 30 KB |
| 38 | `raft-election` | protocol | `raft-spec/election-safety` (MIT) | 240 | 130 | **-46%** | 48 | 20 | **-58%** | 7.9 KB | 44 KB |
| 39 | `dns-wire` | protocol | `mafintosh/dns-packet` (MIT) | 1404 | 102 | **-93%** | 250 | 25 | **-90%** | 13.4 KB | 72 KB |
| 40 | `glob-match` | parser | `fitzgen/glob-to-regexp` (BSD-2-Clause) | 87 | 72 | **-17%** | 38 | 27 | **-29%** | 11.1 KB | 57 KB |
| 41 | `semver-lite` | parser | `npm/node-semver` (ISC) | 285 | 107 | **-63%** | 91 | 68 | **-25%** | 8.6 KB | 71 KB |
| 42 | `ansi-strip` | cli | `chalk/strip-ansi` (MIT) | 22 | 53 | +141% | 5 | 19 | +280% | 10.6 KB | 48 KB |
| 43 | `content-type` | protocol | `fastify/fast-content-type-parse` (MIT) | 206 | 83 | **-60%** | 62 | 33 | **-47%** | 6.1 KB | 148 KB |
| 44 | `accepts-negotiate` | protocol | `jshttp/negotiator` (MIT) | 93 | 90 | **-3%** | 25 | 33 | +32% | 6.3 KB | 74 KB |
| 45 | `yaml-lite` | format | `nodeca/js-yaml` (MIT) | 1286 | 145 | **-89%** | 13 | 69 | +431% | 8.3 KB | 82 KB |
| 46 | `irc-parser` | protocol | `sigkell/irc-message` (MIT) | 108 | 94 | **-13%** | 26 | 30 | +15% | 5.9 KB | 64 KB |
| 47 | `syslog-rfc5424` | protocol | `squeeks/glossy` (MIT) | 353 | 85 | **-76%** | 65 | 26 | **-60%** | 5.9 KB | 64 KB |
| 48 | `bloom-filter` | cache | `jasondavies/bloomfilter.js` (BSD-3-Clause) | 304 | 48 | **-84%** | 88 | 7 | **-92%** | 10.4 KB | 132 KB |
| 49 | `ring-buffer` | cache | `janogonzalez/ringbufferjs` (MIT) | 60 | 49 | **-18%** | 8 | 5 | **-38%** | 10.3 KB | 54 KB |
| 50 | `jsonrpc2` | protocol | `teambition/jsonrpc-lite` (MIT) | 291 | 55 | **-81%** | 53 | 23 | **-57%** | 5.9 KB | 52 KB |
| 51 | `forwarded-parse` | protocol | `jshttp/forwarded` (MIT) | 43 | 52 | +21% | 10 | 16 | +60% | 4.5 KB | 61 KB |
| 52 | `range-parser` | protocol | `jshttp/range-parser` (MIT) | 77 | 82 | +7% | 17 | 29 | +71% | 5.9 KB | 65 KB |
| 53 | `etag-gen` | protocol | `jshttp/etag` (MIT) | 52 | 44 | **-15%** | 22 | 12 | **-46%** | 4.7 KB | 131 KB |
| 54 | `cache-control` | protocol | `tusbar/cache-control` (MIT) | 187 | 112 | **-40%** | 9 | 82 | +811% | 8.3 KB | 75 KB |
| 55 | `url-template` | protocol | `bramstein/url-template` (BSD-3-Clause) | 118 | 147 | +25% | 6 | 87 | +1350% | 14.4 KB | 67 KB |
| 56 | `ulid-codec` | format | `ulid/javascript` (MIT) | 170 | 79 | **-54%** | 36 | 35 | **-3%** | 12.6 KB | 57 KB |
| 57 | `levenshtein` | parser | `gustf/js-levenshtein` (MIT) | 89 | 51 | **-43%** | 18 | 20 | +11% | 11.2 KB | 42 KB |
| 58 | `varint-leb128` | protocol | `chrisdickinson/varint` (MIT) | 49 | 53 | +8% | 12 | 11 | **-8%** | 5.3 KB | 53 KB |
| 59 | `base32-rfc4648` | format | `LinusU/base32-encode` (MIT) | 47 | 69 | +47% | 12 | 20 | +67% | 11.8 KB | 53 KB |
| 60 | `luhn-card` | parser | `h2non/fast-luhn` (MIT) | 15 | 76 | +407% | 5 | 31 | +520% | 11.8 KB | 43 KB |
| 61 | `priority-heap` | cache | `mourner/tinyqueue` (ISC) | 62 | 72 | +16% | 13 | 13 | **0%** | 11.3 KB | 57 KB |
| 62 | `consistent-hash` | router | `3rd-Eden/node-hashring` (MIT) | 254 | 94 | **-63%** | 58 | 22 | **-62%** | 12.3 KB | 151 KB |
| 63 | `trie-router` | cache | `Yomguithereal/mnemonist` (MIT) | 83 | 94 | +13% | 16 | 21 | +31% | 6.2 KB | 70 KB |
| 64 | `redis-server` | server | `redis/resp2-spec` (MIT) | 420 | 158 | **-62%** | 95 | 63 | **-34%** | 17.0 KB | 166 KB |
| 65 | `sse-broker` | server | `whatwg/sse-broker` (MIT) | 185 | 74 | **-60%** | 38 | 18 | **-53%** | 5.5 KB | 68 KB |
| 66 | `robots-txt` | parser | `samclarke/robots-parser` (MIT) | 228 | 126 | **-45%** | 59 | 45 | **-24%** | 7.4 KB | 69 KB |
| 67 | `gitignore-match` | cli | `kaelzhang/node-ignore` (MIT) | 127 | 114 | **-10%** | 36 | 62 | +72% | 13.5 KB | 74 KB |
| 68 | `json-schema-lite` | format | `tdegrunt/jsonschema` (MIT) | 217 | 144 | **-34%** | 65 | 60 | **-8%** | 8.9 KB | 70 KB |
| 69 | `expr-eval` | parser | `silentmatt/expr-eval` (MIT) | 1623 | 123 | **-92%** | 232 | 70 | **-70%** | 15.3 KB | 64 KB |
| 70 | `sql-where-eval` | parser | `sql-where/predicate-spec` (MIT) | 190 | 183 | **-4%** | 48 | 109 | +127% | 17.6 KB | 67 KB |
| 71 | `basic-auth` | protocol | `jshttp/basic-auth` (MIT) | 43 | 31 | **-28%** | 9 | 8 | **-11%** | 4.7 KB | 135 KB |
| 72 | `content-disposition` | protocol | `jshttp/content-disposition` (MIT) | 171 | 116 | **-32%** | 40 | 47 | +18% | 7.2 KB | 69 KB |
| 73 | `mime-lookup` | protocol | `jshttp/mime-types` (MIT) | 84 | 79 | **-6%** | 30 | 22 | **-27%** | 14.5 KB | 61 KB |
| 74 | `punycode-lite` | protocol | `mathiasbynens/punycode.js` (MIT) | 225 | 131 | **-42%** | 48 | 46 | **-4%** | 13.9 KB | 54 KB |
| 75 | `slugify-text` | cli | `simov/slugify` (MIT) | 50 | 53 | +6% | 16 | 29 | +81% | 10.7 KB | 48 KB |
| 76 | `crc32-check` | protocol | `SheetJS/js-crc32` (Apache-2.0) | 98 | 36 | **-63%** | 29 | 8 | **-72%** | 10.8 KB | 54 KB |
| 77 | `adler32-check` | protocol | `SheetJS/js-adler32` (Apache-2.0) | 80 | 44 | **-45%** | 18 | 9 | **-50%** | 10.5 KB | 45 KB |
| 78 | `utf8-codec` | format | `mathiasbynens/utf8.js` (MIT) | 162 | 78 | **-52%** | 29 | 32 | +10% | 7.3 KB | 53 KB |
| 79 | `diff-myers` | cli | `kpdecker/jsdiff` (BSD-3-Clause) | 1300 | 65 | **-95%** | 71 | 21 | **-70%** | 5.9 KB | 70 KB |
| 80 | `uuid-rfc4122` | format | `uuidjs/uuid` (MIT) | 69 | 71 | +3% | 11 | 33 | +200% | 12.4 KB | 143 KB |
| 81 | `color-parse` | parser | `Qix-/color-string` (MIT) | 192 | 81 | **-58%** | 105 | 37 | **-65%** | 12.7 KB | 62 KB |
| 82 | `human-filesize` | cli | `avoidwork/filesize.js` (BSD-3-Clause) | 192 | 73 | **-62%** | 47 | 19 | **-60%** | 5.4 KB | 50 KB |
| 83 | `escape-html` | template | `component/escape-html` (MIT) | 43 | 41 | **-5%** | 3 | 19 | +533% | 10.5 KB | 52 KB |
| 84 | `toposort-dag` | scheduler | `marcelklehr/toposort` (MIT) | 74 | 58 | **-22%** | 17 | 11 | **-35%** | 4.6 KB | 62 KB |
| 85 | `base58-btc` | format | `cryptocoinjs/base-x` (MIT) | 104 | 93 | **-11%** | 33 | 40 | +21% | 13.2 KB | 55 KB |
| 86 | `ipv6-addr` | protocol | `whitequark/ipaddr.js` (MIT) | 757 | 147 | **-81%** | 131 | 50 | **-62%** | 15.5 KB | 74 KB |
| 87 | `dotenv-expand` | cli | `motdotla/dotenv-expand` (BSD-2-Clause) | 60 | 109 | +82% | 24 | 50 | +108% | 12.3 KB | 62 KB |
| 88 | `semver-range` | parser | `npm/node-semver` (ISC) | 285 | 123 | **-57%** | 91 | 93 | +2% | 10.8 KB | 84 KB |
| 89 | `duration-iso8601` | parser | `MelleB/tinyduration` (MIT) | 104 | 103 | **-1%** | 26 | 47 | +81% | 13.1 KB | 63 KB |
| 90 | `qs-nested` | parser | `ljharb/qs` (BSD-3-Clause) | 228 | 68 | **-70%** | 107 | 27 | **-75%** | 5.2 KB | 66 KB |
| 91 | `uri-rfc3986` | protocol | `unshiftio/url-parse` (MIT) | 342 | 79 | **-77%** | 140 | 18 | **-87%** | 5.1 KB | 51 KB |
| 92 | `fresh-http` | protocol | `jshttp/fresh` (MIT) | 69 | 43 | **-38%** | 26 | 25 | **-4%** | 4.5 KB | 52 KB |
| 93 | `vary-header` | protocol | `jshttp/vary` (MIT) | 73 | 53 | **-27%** | 1 | 37 | +3600% | 11.4 KB | 63 KB |
| 94 | `statuses-http` | protocol | `jshttp/statuses` (MIT) | 65 | 82 | +26% | 6 | 11 | +83% | 6.1 KB | 45 KB |
| 95 | `type-is-mime` | protocol | `jshttp/type-is` (MIT) | 98 | 48 | **-51%** | 29 | 15 | **-48%** | 5.4 KB | 52 KB |
| 96 | `rle-codec` | format | `packbits/rle-spec` (MIT) | 65 | 44 | **-32%** | 18 | 13 | **-28%** | 10.5 KB | 52 KB |
| 97 | `morse-codec` | format | `itu-r/m1677-morse` (MIT) | 115 | 117 | +2% | 14 | 9 | **-36%** | 6.1 KB | 58 KB |
| 98 | `roman-numerals` | parser | `standard/roman-numerals` (MIT) | 82 | 58 | **-29%** | 22 | 14 | **-36%** | 11.0 KB | 50 KB |
| 99 | `hmac-webhook` | protocol | `stripe/webhook-signature-spec` (MIT) | 120 | 44 | **-63%** | 28 | 13 | **-54%** | 5.3 KB | 145 KB |
| 100 | `circuit-bulkhead` | resilience | `resilience4j/composite-governor` (MIT) | 310 | 86 | **-72%** | 64 | 15 | **-77%** | 6.3 KB | 38 KB |
| 101 | `he-entities` | template | `mathiasbynens/he` (MIT) | 248 | 133 | **-46%** | 58 | 51 | **-12%** | 13.8 KB | 57 KB |
| 102 | `timeago-human` | cli | `hustcc/timeago.js` (MIT) | 57 | 44 | **-23%** | 15 | 29 | +93% | 5.3 KB | 38 KB |
| 103 | `cidr-merge` | protocol | `silverwind/cidr-tools` (BSD-2-Clause) | 215 | 95 | **-56%** | 46 | 34 | **-26%** | 7.0 KB | 71 KB |
| 104 | `jwk-thumbprint` | protocol | `rfc7638/jwk-thumbprint` (MIT) | 95 | 38 | **-60%** | 24 | 14 | **-42%** | 4.7 KB | 134 KB |
| 105 | `semver-inc` | cli | `npm/node-semver` (ISC) | 140 | 66 | **-53%** | 42 | 31 | **-26%** | 6.7 KB | 65 KB |
| 106 | `dot-prop` | parser | `sindresorhus/dot-prop` (MIT) | 246 | 130 | **-47%** | 73 | 50 | **-32%** | 7.7 KB | 64 KB |
| 107 | `pluralize-en` | template | `blakeembrey/pluralize` (MIT) | 326 | 80 | **-76%** | 53 | 23 | **-57%** | 13.5 KB | 50 KB |
| 108 | `camelcase-conv` | cli | `sindresorhus/camelcase` (MIT) | 87 | 76 | **-13%** | 25 | 30 | +20% | 11.6 KB | 47 KB |
| 109 | `cron-validate` | scheduler | `Airfooox/cron-validator` (MIT) | 157 | 92 | **-41%** | 41 | 38 | **-7%** | 7.2 KB | 53 KB |
| 110 | `envfile-codec` | format | `bevry/envfile` (MIT) | 96 | 51 | **-47%** | 24 | 25 | +4% | 4.9 KB | 65 KB |
| 111 | `link-header` | http | `thlorenz/parse-link-header` (MIT) | 56 | 94 | +68% | 11 | 41 | +273% | 5.8 KB | 65 KB |
| 112 | `cookie-signature` | security | `tj/node-cookie-signature` (MIT) | 22 | 65 | +196% | 7 | 8 | +14% | 6.1 KB | 138 KB |
| 113 | `parse-duration` | parser | `jkroso/parse-duration` (MIT) | 46 | 80 | +74% | 14 | 79 | +464% | 6.8 KB | 50 KB |
| 114 | `bencode-codec` | codec | `themasch/node-bencode` (MIT) | 211 | 112 | **-47%** | 49 | 46 | **-6%** | 8.2 KB | 67 KB |
| 115 | `netstring-codec` | protocol | `djb/netstrings` (MIT) | 112 | 96 | **-14%** | 28 | 21 | **-25%** | 7.3 KB | 60 KB |
| 116 | `proxy-addr` | http | `jshttp/proxy-addr` (MIT) | 169 | 53 | **-69%** | 42 | 17 | **-60%** | 5.2 KB | 60 KB |
| 117 | `negotiate-encoding` | http | `jshttp/negotiator` (MIT) | 110 | 101 | **-8%** | 33 | 37 | +12% | 6.6 KB | 66 KB |
| 118 | `negotiate-lang` | http | `jshttp/negotiator` (MIT) | 92 | 107 | +16% | 29 | 37 | +28% | 7.0 KB | 68 KB |
| 119 | `shell-quote` | cli | `ljharb/shell-quote` (MIT) | 207 | 174 | **-16%** | 43 | 92 | +114% | 9.0 KB | 66 KB |
| 120 | `ndjson-framer` | protocol | `ndjson/ndjson-spec` (MIT) | 108 | 88 | **-19%** | 26 | 19 | **-27%** | 6.6 KB | 64 KB |
| 121 | `dijkstra-path` | algorithm | `tcort/dijkstrajs` (MIT) | 92 | 62 | **-33%** | 15 | 20 | +33% | 11.5 KB | 62 KB |
| 122 | `hex-codec` | codec | `ietf/rfc4648-base16` (MIT) | 78 | 52 | **-33%** | 18 | 6 | **-67%** | 5.5 KB | 138 KB |
| 123 | `totp-rfc6238` | security | `ietf/rfc6238-totp` (MIT) | 145 | 66 | **-55%** | 30 | 7 | **-77%** | 6.0 KB | 137 KB |
| 124 | `snowflake-id` | distributed | `twitter-archive/snowflake` (MIT) | 118 | 46 | **-61%** | 24 | 7 | **-71%** | 5.1 KB | 38 KB |
| 125 | `lww-crdt` | distributed | `shapiro/lww-element-set-crdt` (MIT) | 124 | 77 | **-38%** | 28 | 15 | **-46%** | 6.1 KB | 75 KB |
| 126 | `pretty-ms` | template | `sindresorhus/pretty-ms` (MIT) | 113 | 69 | **-39%** | 36 | 28 | **-22%** | 5.8 KB | 47 KB |
| 127 | `set-cookie-parser` | http | `nfriedly/set-cookie-parser` (MIT) | 172 | 91 | **-47%** | 38 | 35 | **-8%** | 6.3 KB | 54 KB |
| 128 | `ini-codec` | format | `npm/ini` (ISC) | 225 | 103 | **-54%** | 83 | 43 | **-48%** | 6.1 KB | 61 KB |
| 129 | `json-canonicalize` | codec | `erdtman/canonicalize` (Apache-2.0) | 32 | 46 | +44% | 15 | 14 | **-7%** | 4.3 KB | 52 KB |
| 130 | `regexparam` | router | `lukeed/regexparam` (MIT) | 31 | 68 | +119% | 22 | 29 | +32% | 5.4 KB | 57 KB |
| 131 | `decode-uri-safe` | codec | `sindresorhus/decode-uri-component` (MIT) | 62 | 87 | +40% | 14 | 33 | +136% | 5.9 KB | 44 KB |
| 132 | `parse-headers` | http | `kesla/parse-headers` (MIT) | 26 | 30 | +15% | 5 | 10 | +100% | 3.6 KB | 52 KB |
| 133 | `kleur-ansi` | cli | `lukeed/kleur` (MIT) | 94 | 54 | **-43%** | 18 | 6 | **-67%** | 5.4 KB | 52 KB |
| 134 | `merkle-tree` | security | `ietf/rfc6962-merkle-tree` (MIT) | 140 | 76 | **-46%** | 32 | 21 | **-34%** | 6.1 KB | 136 KB |
| 135 | `cookie-rfc6265` | http | `jshttp/cookie` (MIT) | 158 | 74 | **-53%** | 46 | 47 | +2% | 6.2 KB | 69 KB |
| 136 | `media-typer` | http | `jshttp/media-typer` (MIT) | 64 | 69 | +8% | 15 | 28 | +87% | 5.8 KB | 56 KB |
| 137 | `glob-to-regexp` | glob | `fitzgen/glob-to-regexp` (BSD-2-Clause) | 87 | 56 | **-36%** | 38 | 24 | **-37%** | 5.4 KB | 48 KB |
| 138 | `txml-parser` | parser | `TobiasNickel/tXml` (MIT) | 351 | 145 | **-59%** | 8 | 76 | +850% | 8.4 KB | 65 KB |
| 139 | `nanoid-gen` | id | `ai/nanoid` (MIT) | 20 | 28 | +40% | 3 | 5 | +67% | 3.7 KB | 119 KB |
| 140 | `csp-parser` | security | `helmetjs/content-security-policy-parser` (MIT) | 22 | 60 | +173% | 4 | 24 | +500% | 5.0 KB | 68 KB |
| 141 | `flat-json` | format | `hughsk/flat` (BSD-3-Clause) | 126 | 61 | **-52%** | 45 | 27 | **-40%** | 5.2 KB | 67 KB |
| 142 | `url-join` | url | `jfromaniello/url-join` (MIT) | 41 | 105 | +156% | 12 | 46 | +283% | 6.5 KB | 57 KB |
| 143 | `pg-escape` | security | `segmentio/pg-escape` (MIT) | 60 | 80 | +33% | 14 | 32 | +129% | 7.3 KB | 62 KB |
| 144 | `fast-deep-equal` | algorithm | `epoberezkin/fast-deep-equal` (MIT) | 29 | 31 | +7% | 21 | 13 | **-38%** | 3.8 KB | 51 KB |
| 145 | `geohash-codec` | codec | `sunng87/node-geohash` (MIT) | 321 | 89 | **-72%** | 37 | 14 | **-62%** | 6.8 KB | 47 KB |
| 146 | `resp3-codec` | protocol | `redis/resp3-spec` (MIT) | 165 | 89 | **-46%** | 38 | 29 | **-24%** | 7.6 KB | 62 KB |
| 147 | `vector-clock` | distributed | `mattern/vector-clocks` (MIT) | 105 | 56 | **-47%** | 24 | 16 | **-33%** | 5.1 KB | 61 KB |
| 148 | `cidr-trie` | networking | `ietf/rfc4632-lpm-router` (MIT) | 130 | 65 | **-50%** | 28 | 27 | **-4%** | 5.8 KB | 75 KB |
| 149 | `pretty-bytes` | template | `sindresorhus/pretty-bytes` (MIT) | 95 | 66 | **-31%** | 21 | 19 | **-10%** | 6.0 KB | 42 KB |
| 150 | `fuzzy-match` | search | `myork/fuzzy` (MIT) | 78 | 54 | **-31%** | 20 | 14 | **-30%** | 5.2 KB | 55 KB |
| 151 | `deepmerge` | algorithm | `TehShrike/deepmerge` (MIT) | 106 | 43 | **-59%** | 28 | 18 | **-36%** | 4.4 KB | 51 KB |
| 152 | `valid-domain` | networking | `validatorjs/validator.js` (MIT) | 62 | 49 | **-21%** | 21 | 35 | +67% | 5.0 KB | 45 KB |
| 153 | `parse-author` | parser | `jonschlinkert/parse-author` (MIT) | 28 | 48 | +71% | 11 | 15 | +36% | 4.2 KB | 45 KB |
| 154 | `escape-latex` | template | `dangmai/escape-latex` (MIT) | 57 | 45 | **-21%** | 15 | 14 | **-7%** | 4.1 KB | 46 KB |
| 155 | `natural-compare` | algorithm | `litejs/natural-compare-lite` (MIT) | 39 | 64 | +64% | 25 | 25 | **0%** | 5.2 KB | 52 KB |
| 156 | `decamelize` | cli | `sindresorhus/decamelize` (MIT) | 40 | 48 | +20% | 8 | 32 | +300% | 4.4 KB | 47 KB |
| 157 | `title-case` | template | `blakeembrey/change-case` (MIT) | 123 | 72 | **-42%** | 21 | 27 | +29% | 5.9 KB | 60 KB |
| 158 | `normalize-path` | path | `jonschlinkert/normalize-path` (MIT) | 21 | 42 | +100% | 12 | 20 | +67% | 9.9 KB | 49 KB |
| 159 | `cbor-lite` | codec | `ietf/rfc8949-cbor` (MIT) | 210 | 134 | **-36%** | 52 | 49 | **-6%** | 15.5 KB | 75 KB |
| 160 | `msgpack-lite` | codec | `msgpack/msgpack-spec` (MIT) | 225 | 117 | **-48%** | 56 | 63 | +13% | 16.0 KB | 70 KB |
| 161 | `crc16-modbus` | checksum | `modbus/crc16-spec` (MIT) | 85 | 36 | **-58%** | 16 | 7 | **-56%** | 9.9 KB | 36 KB |
| 162 | `xxhash32` | checksum | `Cyan4973/xxHash` (BSD-2-Clause) | 120 | 51 | **-58%** | 24 | 5 | **-79%** | 10.7 KB | 36 KB |
| 163 | `interval-merge` | algorithm | `standard/interval-algebra` (MIT) | 98 | 79 | **-19%** | 24 | 20 | **-17%** | 5.7 KB | 53 KB |
| 164 | `strip-json-comments` | parser | `sindresorhus/strip-json-comments` (MIT) | 80 | 89 | +11% | 28 | 35 | +25% | 5.5 KB | 53 KB |
| 165 | `clean-stack` | cli | `sindresorhus/clean-stack` (MIT) | 42 | 40 | **-5%** | 25 | 18 | **-28%** | 4.4 KB | 53 KB |
| 166 | `parse-github-url` | url | `jonschlinkert/parse-github-url` (MIT) | 118 | 73 | **-38%** | 47 | 25 | **-47%** | 5.5 KB | 57 KB |
| 167 | `email-validate` | parser | `manishsaraan/email-validator` (MIT) | 19 | 54 | +184% | 9 | 30 | +233% | 5.0 KB | 51 KB |
| 168 | `parse-data-url` | codec | `TooTallNate/node-data-uri-to-buffer` (MIT) | 82 | 46 | **-44%** | 20 | 14 | **-30%** | 4.3 KB | 138 KB |
| 169 | `shunting-yard` | compiler | `dijkstra/shunting-yard` (MIT) | 145 | 139 | **-4%** | 38 | 46 | +21% | 8.3 KB | 60 KB |
| 170 | `hkdf-sha256` | security | `ietf/rfc5869-hkdf` (MIT) | 90 | 26 | **-71%** | 18 | 5 | **-72%** | 4.3 KB | 128 KB |
| 171 | `lru-ttl-cache` | cache | `standard/lru-ttl-cache` (MIT) | 155 | 55 | **-65%** | 34 | 12 | **-65%** | 5.4 KB | 217 KB |
| 172 | `state-saga` | distributed | `garcia-molina/sagas-1987` (MIT) | 140 | 59 | **-58%** | 30 | 5 | **-83%** | 11.0 KB | 59 KB |
| 173 | `astar-grid` | algorithm | `hart-nilsson-raphael/astar-1968` (MIT) | 148 | 128 | **-14%** | 36 | 41 | +14% | 15.3 KB | 68 KB |
| 174 | `semver-diff` | parser | `sindresorhus/semver-diff` (MIT) | 51 | 105 | +106% | 40 | 52 | +30% | 7.0 KB | 62 KB |
| 175 | `word-wrap` | string-util | `jonschlinkert/word-wrap` (MIT) | 46 | 111 | +141% | 13 | 45 | +246% | 12.8 KB | 56 KB |
| 176 | `klona-clone` | data-structure | `lukeed/klona` (MIT) | 26 | 22 | **-15%** | 10 | 5 | **-50%** | 3.2 KB | 55 KB |
| 177 | `parse-srcset` | parser | `albell/parse-srcset` (MIT) | 145 | 182 | +26% | 56 | 89 | +59% | 14.5 KB | 58 KB |
| 178 | `css-specificity` | parser | `keeganstreet/specificity` (MIT) | 154 | 132 | **-14%** | 27 | 72 | +167% | 13.7 KB | 64 KB |
| 179 | `http-fresh` | protocol | `jshttp/fresh` (MIT) | 69 | 92 | +33% | 26 | 46 | +77% | 12.5 KB | 58 KB |
| 180 | `strip-ansi` | string-util | `chalk/strip-ansi` (MIT) | 16 | 79 | +394% | 3 | 31 | +933% | 10.9 KB | 36 KB |
| 181 | `etag-http` | protocol | `jshttp/etag` (MIT) | 52 | 112 | +115% | 22 | 17 | **-23%** | 14.5 KB | 59 KB |
| 182 | `json-merge-patch` | codec | `pierreinglebert/json-merge-patch` (MIT) | 68 | 77 | +13% | 18 | 25 | +39% | 5.3 KB | 63 KB |
| 183 | `base64url-codec` | codec | `brianloveswords/base64url` (MIT) | 55 | 29 | **-47%** | 12 | 13 | +8% | 9.9 KB | 40 KB |
| 184 | `http-forwarded` | protocol | `jshttp/forwarded` (MIT) | 43 | 38 | **-12%** | 10 | 8 | **-20%** | 9.6 KB | 40 KB |
| 185 | `http-vary` | protocol | `jshttp/vary` (MIT) | 73 | 66 | **-10%** | 1 | 41 | +4000% | 11.2 KB | 53 KB |
| 186 | `encode-url` | codec | `pillarjs/encodeurl` (MIT) | 10 | 55 | +450% | 3 | 32 | +967% | 10.6 KB | 42 KB |
| 187 | `parse-url-fast` | parser | `pillarjs/parseurl` (MIT) | 77 | 40 | **-48%** | 24 | 10 | **-58%** | 9.5 KB | 36 KB |
| 188 | `mime-type-is` | protocol | `jshttp/type-is` (MIT) | 98 | 71 | **-28%** | 29 | 23 | **-21%** | 5.8 KB | 46 KB |
| 189 | `escape-string-regexp` | string-util | `sindresorhus/escape-string-regexp` (MIT) | 8 | 39 | +388% | 2 | 6 | +200% | 3.7 KB | 38 KB |
| 190 | `indent-string` | string-util | `sindresorhus/indent-string` (MIT) | 31 | 33 | +7% | 10 | 12 | +20% | 10.0 KB | 40 KB |
| 191 | `strip-indent` | string-util | `sindresorhus/strip-indent` (MIT) | 26 | 72 | +177% | 12 | 31 | +158% | 11.3 KB | 47 KB |
| 192 | `humanize-url` | string-util | `sindresorhus/humanize-url` (MIT) | 14 | 62 | +343% | 4 | 28 | +600% | 10.9 KB | 48 KB |
| 193 | `parse-ms` | string-util | `sindresorhus/parse-ms` (MIT) | 47 | 32 | **-32%** | 5 | 6 | +20% | 9.7 KB | 35 KB |
| 194 | `hpack-int` | protocol | `indutny/hpack.js` (MIT) | 65 | 43 | **-34%** | 14 | 10 | **-29%** | 4.9 KB | 52 KB |
| 195 | `sql-tokenizer` | parser | `taozhi8833998/node-sql-parser` (Apache-2.0) | 185 | 115 | **-38%** | 38 | 43 | +13% | 14.2 KB | 59 KB |
| 196 | `fixed-window-limiter` | state-machine | `animir/node-rate-limiter-flexible` (ISC) | 135 | 75 | **-44%** | 24 | 11 | **-54%** | 5.1 KB | 36 KB |
| 197 | `trie-autocomplete` | data-structure | `joshjung/trie-search` (MIT) | 148 | 52 | **-65%** | 29 | 21 | **-28%** | 4.7 KB | 69 KB |
| 198 | `cron-human` | string-util | `bradymholt/cRonstrue` (MIT) | 240 | 107 | **-55%** | 44 | 32 | **-27%** | 6.7 KB | 64 KB |
| 199 | `counting-bloom` | data-structure | `Callidon/bloom-filters` (MIT) | 120 | 58 | **-52%** | 22 | 12 | **-46%** | 10.9 KB | 39 KB |
| 200 | `soundex-en` | string-util | `words/soundex-code` (MIT) | 55 | 49 | **-11%** | 14 | 14 | **0%** | 10.9 KB | 50 KB |
| 201 | `markdown-toc` | parser | `jonschlinkert/markdown-toc` (MIT) | 140 | 50 | **-64%** | 28 | 21 | **-25%** | 10.4 KB | 70 KB |
| 202 | `dns-name-codec` | protocol | `mafintosh/dns-packet` (MIT) | 112 | 67 | **-40%** | 24 | 24 | **0%** | 11.5 KB | 63 KB |
| 203 | `hamming-ecc` | codec | `isaacs/hamming-distance` (MIT) | 92 | 85 | **-8%** | 18 | 9 | **-50%** | 12.2 KB | 44 KB |
| 204 | `murmurhash3-32` | crypto | `jensyt/imurmurhash-js` (MIT) | 75 | 35 | **-53%** | 14 | 5 | **-64%** | 9.9 KB | 35 KB |
| 205 | `fnv1a-hash` | crypto | `sindresorhus/fnv1a` (MIT) | 34 | 23 | **-32%** | 6 | 3 | **-50%** | 9.4 KB | 36 KB |
| 206 | `jaro-winkler` | string-util | `jordanthomas/jaro-winkler` (MIT) | 78 | 53 | **-32%** | 18 | 25 | +39% | 10.9 KB | 39 KB |
| 207 | `kmp-search` | string-util | `trekhleb/javascript-algorithms` (MIT) | 58 | 43 | **-26%** | 14 | 10 | **-29%** | 10.0 KB | 40 KB |
| 208 | `crc8-smbus` | crypto | `alexgorbatchev/node-crc` (MIT) | 48 | 34 | **-29%** | 10 | 7 | **-30%** | 9.8 KB | 35 KB |
| 209 | `py-humanize-ordinal` | formatting | `python-humanize/humanize` (MIT) | 35 | 33 | **-6%** | 10 | 12 | +20% | 4.1 KB | 49 KB |
| 210 | `py-fnmatch-glob` | matching | `python/cpython (Lib/fnmatch.py)` (PSF-2.0) | 68 | 87 | +28% | 31 | 35 | +13% | 11.4 KB | 34 KB |
| 211 | `py-textwrap-dedent` | text | `python/cpython (Lib/textwrap.py)` (PSF-2.0) | 32 | 57 | +78% | 14 | 19 | +36% | 10.4 KB | 50 KB |
| 212 | `py-shlex-split` | parsing | `python/cpython (Lib/shlex.py)` (PSF-2.0) | 45 | 74 | +64% | 17 | 27 | +59% | 10.9 KB | 36 KB |
| 213 | `go-backoff-exp` | resilience | `cenkalti/backoff` (MIT) | 19 | 26 | +37% | 5 | 12 | +140% | 3.7 KB | 32 KB |
| 214 | `go-filepath-clean` | paths | `golang/go (src/path/path.go)` (BSD-3-Clause) | 32 | 32 | **0%** | 11 | 13 | +18% | 9.8 KB | 47 KB |
| 215 | `go-strconv-atoi` | parsing | `golang/go (src/strconv/atoi.go)` (BSD-3-Clause) | 70 | 66 | **-6%** | 32 | 33 | +3% | 10.8 KB | 34 KB |
| 216 | `go-net-ip4` | networking | `golang/go (src/net/netip)` (BSD-3-Clause) | 41 | 35 | **-15%** | 16 | 19 | +19% | 9.9 KB | 34 KB |
| 217 | `rs-percent-encode` | encoding | `servo/rust-url (percent-encoding)` (MIT / Apache-2.0) | 42 | 55 | +31% | 12 | 26 | +117% | 10.8 KB | 44 KB |
| 218 | `rs-zigzag-varint` | encoding | `tokio-rs/prost` (Apache-2.0) | 42 | 49 | +17% | 5 | 13 | +160% | 10.5 KB | 36 KB |
| 219 | `rs-aho-find` | matching | `BurntSushi/aho-corasick` (MIT / Unlicense) | 26 | 40 | +54% | 11 | 17 | +55% | 9.9 KB | 34 KB |
| 220 | `rs-crc32c-castagnoli` | crypto | `zowens/crc32c` (MIT / Apache-2.0) | 14 | 8 | **-43%** | 4 | 1 | **-75%** | 8.7 KB | 36 KB |
| 221 | `c-jsmn-tokens` | parsing | `zserge/jsmn` (MIT) | 55 | 64 | +16% | 31 | 37 | +19% | 10.7 KB | 34 KB |
| 222 | `c-utf8-dfa` | validation | `bjoern/utf8-dfa` (MIT) | 33 | 49 | +49% | 26 | 27 | +4% | 10.6 KB | 34 KB |
| 223 | `c-siphash24` | crypto | `veorq/SipHash` (CC0 / MIT) | 38 | 54 | +42% | 6 | 6 | **0%** | 12.0 KB | 35 KB |
| 224 | `c-pico-status` | http | `h2o/picohttpparser` (MIT) | 24 | 28 | +17% | 25 | 19 | **-24%** | 9.8 KB | 34 KB |
| 225 | `scxml-order-machine` | statecharts | `w3c/scxml-checkout-ref` (MIT) | 121 | 57 | **-53%** | 25 | 5 | **-80%** | 19.8 KB | 45 KB |
| 226 | `tcp-flags-bitset` | networking | `ietf/rfc9293-tcp-flags` (MIT) | 67 | 34 | **-49%** | 37 | 30 | **-19%** | 5.0 KB | 46 KB |
| | **TOTAL (226)** | | **100% Permissive** | **38836** | **18207** | **-53.1%** | **8791** | **6697** | **-23.8%** | **1924.5 KB** | **14892 KB** |

## 2. 3-Way Performance: OG (V8) vs Verin WASM vs Verin LLVM Native

| # | Slug | Workload | OG (µs) | WASM Safe (µs) | WASM Fast (µs) | WASM/OG | **LLVM Native (µs)** | **LLVM ops/s** | **LLVM vs OG** | **LLVM vs WASM** |
|---:|---|---|---:|---:|---:|---:|---:|---:|---:|---:|
| 1 | `gobreaker` | allow+report(ok) | 0.04 | 6.90 | 1.89 | 46.4× | **0.024** | **41,351,363** | **1.69× FASTER** | **78.3×** |
| 2 | `eventsource-parser` | feed 1 SSE event | 0.40 | 13.41 | 4.49 | 11.2× | **0.303** | **3,296,740** | **1.32× FASTER** | **14.8×** |
| 3 | `node-retry` | compute 5-step backoff | 0.81 | 9.09 | 1.62 | 2.0× | **0.126** | **7,970,350** | **6.44× FASTER** | **12.9×** |
| 4 | `cookie` | parseCookie (4 pairs) | 1.13 | 9.56 | 6.98 | 6.2× | **0.475** | **2,105,822** | **2.39× FASTER** | **14.7×** |
| 5 | `dotenv` | parse 4-key .env | 3.50 | 22.55 | 7.09 | 2.0× | **0.827** | **1,208,643** | **4.23× FASTER** | **8.6×** |
| 6 | `ini` | decode 6-line INI | 11.88 | 57.13 | 13.85 | 1.2× | **2.611** | **382,984** | **4.55× FASTER** | **5.3×** |
| 7 | `compare-versions` | compare + satisfies | 3.12 | 69.67 | 9.22 | 3.0× | **1.951** | **512,611** | **1.60× FASTER** | **4.7×** |
| 8 | `quick-lru` | set+get (cap=32) | 0.21 | 17.49 | 4.60 | 22.3× | **0.250** | **4,006,844** | 1.21× | **18.4×** |
| 9 | `token-bucket` | try_remove(1) | 0.16 | 7.39 | 1.01 | 6.3× | **0.020** | **49,803,277** | **8.05× FASTER** | **50.4×** |
| 10 | `redis-parser` | parse *3 SET cmd | 0.83 | 21.13 | 3.93 | 4.7× | **0.380** | **2,631,939** | **2.19× FASTER** | **10.3×** |
| 11 | `mri` | parse 8-arg CLI argv | 2.89 | 33.15 | 17.24 | 6.0× | **1.342** | **745,137** | **2.15× FASTER** | **12.8×** |
| 12 | `qss` | decode 6-param query | 2.84 | 25.52 | 8.70 | 3.1× | **0.911** | **1,097,894** | **3.12× FASTER** | **9.5×** |
| 13 | `trouter` | find route (4 routes) | 0.42 | 15.65 | 6.52 | 15.7× | **0.412** | **2,424,777** | **1.01× FASTER** | **15.8×** |
| 14 | `matchit` | match+exec (5 routes) | 1.29 | 12.21 | 34.35 | 26.7× | **0.324** | **3,083,964** | **3.97× FASTER** | **105.9×** |
| 15 | `cron-schedule` | parse + next_utc tick | 20.63 | 82.75 | 9.83 | 0.5× | **1.655** | **604,127** | **12.46× FASTER** | **5.9×** |
| 16 | `snarkdown` | render 4-line Markdown | 11.34 | 61.49 | 9.79 | 0.9× | **1.434** | **697,403** | **7.91× FASTER** | **6.8×** |
| 17 | `json-pointer` | 2x nested RFC 6901 get | 2.65 | 37.20 | 14.40 | 5.4× | **0.833** | **1,200,865** | **3.19× FASTER** | **17.3×** |
| 18 | `csv-rfc4180` | parse 3-row quoted CSV | 4.38 | 31.63 | 12.23 | 2.8× | **1.001** | **998,915** | **4.38× FASTER** | **12.2×** |
| 19 | `ms` | parse + format(long) | 0.34 | 12.93 | 4.41 | 13.0× | **0.154** | **6,505,969** | **2.21× FASTER** | **28.7×** |
| 20 | `nats-protocol` | parse MSG+PING frames | 1.59 | 22.22 | 4.09 | 2.6× | **0.524** | **1,906,818** | **3.04× FASTER** | **7.8×** |
| 21 | `http1-parser` | parse HTTP/1.1 POST+body | 3.55 | 25.33 | 9.37 | 2.6× | **1.040** | **961,699** | **3.41× FASTER** | **9.0×** |
| 22 | `ws-frame` | decode+unmask 11B frame | 0.14 | 17.91 | 6.77 | 50.2× | **0.102** | **9,773,738** | **1.32× FASTER** | **66.2×** |
| 23 | `mustache-lite` | render list+section tmpl | 3.53 | 78.57 | 16.76 | 4.8× | **3.192** | **313,255** | **1.10× FASTER** | **5.3×** |
| 24 | `p-limit` | submit + done slot cycle | 1.57 | 9.84 | 2.16 | 1.4× | **0.030** | **33,116,969** | **52.09× FASTER** | **71.6×** |
| 25 | `memcached-proto` | set + get ASCII command | 1.15 | 55.99 | 6.62 | 5.8× | **0.892** | **1,120,552** | **1.29× FASTER** | **7.4×** |
| 26 | `brace-expansion` | expand src/{a,b}/{1..3}.ts | 9.85 | 39.89 | 14.74 | 1.5× | **1.423** | **702,929** | **6.92× FASTER** | **10.4×** |
| 27 | `posix-path` | normalize+basename+extname | 0.79 | 16.15 | 7.91 | 10.0× | **0.205** | **4,878,382** | **3.85× FASTER** | **38.6×** |
| 28 | `jwt-lite` | decode JWT header+payload | 14.88 | 23.19 | 8.99 | 0.6× | **0.941** | **1,062,664** | **15.81× FASTER** | **9.6×** |
| 29 | `bytes` | parse(1.5GB)+format | 1.26 | 21.21 | 4.79 | 3.8× | **0.369** | **2,708,258** | **3.41× FASTER** | **13.0×** |
| 30 | `cidr-ip` | CIDR subnet contains | 6.53 | 37.13 | 4.02 | 0.6× | **1.349** | **741,357** | **4.84× FASTER** | **3.0×** |
| 31 | `stomp-parser` | parse STOMP MESSAGE frame | 8.16 | 27.41 | 8.75 | 1.1× | **0.672** | **1,488,430** | **12.14× FASTER** | **13.0×** |
| 32 | `mqtt-packet` | decode PUBLISH QoS1 pkt | 0.46 | 41.73 | 8.55 | 18.8× | **0.313** | **3,197,749** | **1.46× FASTER** | **27.4×** |
| 33 | `smtp-server` | full 6-line SMTP mail tx | 0.94 | 63.05 | 12.61 | 13.4× | **0.931** | **1,073,900** | **1.01× FASTER** | **13.5×** |
| 34 | `json-patch` | apply 4-op RFC 6902 patch | 4.01 | 106.74 | 38.32 | 9.6× | **2.694** | **371,257** | **1.49× FASTER** | **14.2×** |
| 35 | `toml-lite` | parse 10-line TOML config | 22.43 | 133.79 | 23.07 | 1.0× | **3.811** | **262,387** | **5.89× FASTER** | **6.1×** |
| 36 | `sliding-window` | consume(1, now_ms) | 0.05 | 8.54 | 0.99 | 21.0× | **0.016** | **64,242,580** | **3.02× FASTER** | **63.4×** |
| 37 | `leaky-bucket` | arrive(1.0, now_ms) | 0.05 | 7.56 | 1.24 | 26.4× | **0.014** | **72,390,329** | **3.40× FASTER** | **89.7×** |
| 38 | `raft-election` | elect+quorum+stepdown | 0.03 | 27.71 | 7.92 | 260.1× | **0.126** | **7,918,660** | 4.15× | **62.7×** |
| 39 | `dns-wire` | decode DNS A query pkt | 0.54 | 29.20 | 10.01 | 18.7× | **0.240** | **4,166,424** | **2.23× FASTER** | **41.7×** |
| 40 | `glob-match` | globstar hit+miss match | 1.81 | 29.41 | 7.07 | 3.9× | **0.565** | **1,768,522** | **3.21× FASTER** | **12.5×** |
| 41 | `semver-lite` | 2x SemVer 2.0 compare | 1.97 | 77.37 | 12.44 | 6.3× | **1.601** | **624,471** | **1.23× FASTER** | **7.8×** |
| 42 | `ansi-strip` | strip 6 ANSI CSI escapes | 0.61 | 15.76 | 4.04 | 6.7× | **0.188** | **5,327,963** | **3.23× FASTER** | **21.5×** |
| 43 | `content-type` | parse quoted Content-Type | 1.24 | 42.70 | 10.41 | 8.4× | **0.785** | **1,274,114** | **1.58× FASTER** | **13.3×** |
| 44 | `accepts-negotiate` | negotiate 5-type Accept | 16.29 | 111.55 | 20.05 | 1.2× | **2.913** | **343,321** | **5.59× FASTER** | **6.9×** |
| 45 | `yaml-lite` | parse 9-line YAML manifest | 3.35 | 139.84 | 18.56 | 5.5× | **2.741** | **364,785** | **1.22× FASTER** | **6.8×** |
| 46 | `irc-parser` | parse IRCv3 PRIVMSG+tags | 1.97 | 10.39 | 9.17 | 4.6× | **0.468** | **2,135,912** | **4.21× FASTER** | **19.6×** |
| 47 | `syslog-rfc5424` | parse RFC 5424 syslog+SD | 4.62 | 16.76 | 9.97 | 2.2× | **0.442** | **2,263,724** | **10.46× FASTER** | **22.6×** |
| 48 | `bloom-filter` | hit + miss membership test | 0.20 | 24.74 | 2.58 | 13.2× | **0.177** | **5,645,284** | **1.10× FASTER** | **14.6×** |
| 49 | `ring-buffer` | enq + deq cycle (cap=16) | 0.04 | 11.44 | 1.74 | 39.8× | **0.040** | **25,258,266** | **1.10× FASTER** | **43.9×** |
| 50 | `jsonrpc2` | parse+validate RPC request | 1.14 | 11.16 | 9.15 | 8.0× | **0.581** | **1,722,525** | **1.97× FASTER** | **15.8×** |
| 51 | `forwarded-parse` | parse 3-hop X-Forwarded-For | 0.54 | 3.23 | 4.60 | 8.5× | **0.122** | **8,196,117** | **4.42× FASTER** | **37.7×** |
| 52 | `range-parser` | parse+combine 4 byte ranges | 3.27 | 36.38 | 8.10 | 2.5× | **1.412** | **708,113** | **2.32× FASTER** | **5.7×** |
| 53 | `etag-gen` | generate SHA-256 ETag (76B) | 2.21 | 9.04 | 4.20 | 1.9× | **0.931** | **1,074,413** | **2.37× FASTER** | **4.5×** |
| 54 | `cache-control` | parse 6-directive Cache-Control | 2.74 | 81.32 | 11.48 | 4.2× | **1.542** | **648,529** | **1.78× FASTER** | **7.4×** |
| 55 | `url-template` | expand RFC 6570 path+query* | 10.95 | 77.57 | 14.72 | 1.3× | **1.403** | **712,870** | **7.80× FASTER** | **10.5×** |
| 56 | `ulid-codec` | decodeTime(26-char ULID) | 1.21 | 2.94 | 2.59 | 2.1× | **0.044** | **22,774,374** | **27.54× FASTER** | **58.9×** |
| 57 | `levenshtein` | distance(14B, 13B) | 0.51 | 7.76 | 3.29 | 6.4× | **0.415** | **2,407,979** | **1.23× FASTER** | **7.9×** |
| 58 | `varint-leb128` | encode+decode 5B LEB128 | 0.25 | 8.88 | 4.20 | 17.1× | **0.058** | **17,205,781** | **4.22× FASTER** | **72.3×** |
| 59 | `base32-rfc4648` | encode 27B RFC 4648 Base32 | 1.16 | 36.75 | 3.99 | 3.4× | **0.124** | **8,041,817** | **9.33× FASTER** | **32.1×** |
| 60 | `luhn-card` | validate 16-digit PAN | 0.25 | 14.58 | 1.17 | 4.7× | **0.058** | **17,341,542** | **4.31× FASTER** | **20.2×** |
| 61 | `priority-heap` | push + pop (size=16 heap) | 0.12 | 121.80 | 4.68 | 39.3× | **0.111** | **9,014,369** | **1.07× FASTER** | **42.2×** |
| 62 | `consistent-hash` | get(key) over 64-point ring | 0.07 | 7.40 | 2.43 | 34.8× | **0.045** | **22,185,739** | **1.54× FASTER** | **53.8×** |
| 63 | `trie-router` | find('app') autocomplete (3 hits) | 2.86 | 52.77 | 6.50 | 2.3× | **1.867** | **535,496** | **1.53× FASTER** | **3.5×** |
| 64 | `redis-server` | RESP2 SET + GET round-trip | 0.56 | 38.62 | 9.03 | 16.0× | **0.522** | **1,914,451** | **1.08× FASTER** | **17.3×** |
| 65 | `sse-broker` | publish SSE event to 2 subs | 0.42 | 16.00 | 8.99 | 21.4× | **0.339** | **2,946,645** | **1.24× FASTER** | **26.5×** |
| 66 | `robots-txt` | parse + isAllowed (RFC 9309) | 12.13 | 45.98 | 10.20 | 0.8× | **0.846** | **1,181,871** | **14.34× FASTER** | **12.1×** |
| 67 | `gitignore-match` | match 2 paths vs 4 rules | 0.19 | 34.02 | 45.60 | 236.2× | **0.363** | **2,756,811** | 1.88× | **125.7×** |
| 68 | `json-schema-lite` | validate nested 3-prop object | 1.11 | 46.68 | 16.95 | 15.3× | **1.119** | **893,835** | 1.01× | **15.2×** |
| 69 | `expr-eval` | parse+eval 6-op math expr | 8.55 | 129.43 | 16.85 | 2.0× | **1.620** | **617,142** | **5.28× FASTER** | **10.4×** |
| 70 | `sql-where-eval` | parse+eval AND/OR/IN/LIKE | 5.01 | 114.15 | 19.68 | 3.9× | **1.648** | **606,879** | **3.04× FASTER** | **11.9×** |
| 71 | `basic-auth` | parse Basic Auth header | 0.93 | 9.46 | 4.85 | 5.2× | **0.211** | **4,733,907** | **4.41× FASTER** | **23.0×** |
| 72 | `content-disposition` | parse RFC 6266 + RFC 5987 hdr | 2.91 | 21.65 | 8.88 | 3.1× | **0.466** | **2,148,140** | **6.25× FASTER** | **19.1×** |
| 73 | `mime-lookup` | content_type('/.../app.json') | 0.52 | 12.51 | 2.11 | 4.0× | **0.224** | **4,464,684** | **2.33× FASTER** | **9.4×** |
| 74 | `punycode-lite` | decode RFC 3492 'bcher-kva' | 0.49 | 7.07 | 3.04 | 6.3× | **0.217** | **4,611,972** | **2.25× FASTER** | **14.0×** |
| 75 | `slugify-text` | slugify(56B title, strict+lower) | 10.19 | 80.26 | 5.12 | 0.5× | **1.040** | **961,310** | **9.79× FASTER** | **4.9×** |
| 76 | `crc32-check` | CRC-32 over 43B ASCII string | 0.14 | 13.61 | 2.62 | 18.9× | **0.058** | **17,300,140** | **2.40× FASTER** | **45.4×** |
| 77 | `adler32-check` | Adler-32 over 43B ASCII string | 0.15 | 4.37 | 2.87 | 18.9× | **0.059** | **17,099,571** | **2.59× FASTER** | **49.1×** |
| 78 | `utf8-codec` | decode 1-4B mixed UTF-8 seq | 0.83 | 15.21 | 5.06 | 6.1× | **0.107** | **9,308,300** | **7.74× FASTER** | **47.1×** |
| 79 | `diff-myers` | diff 5-line text + trace ops | 11.70 | 155.36 | 18.99 | 1.6× | **3.698** | **270,423** | **3.17× FASTER** | **5.1×** |
| 80 | `uuid-rfc4122` | parse + stringify 16B UUID | 1.55 | 47.54 | 8.98 | 5.8× | **0.388** | **2,580,912** | **4.00× FASTER** | **23.2×** |
| 81 | `color-parse` | parse rgba(30, 144, 255, 0.75) | 0.87 | 22.49 | 5.00 | 5.8× | **0.527** | **1,895,911** | **1.64× FASTER** | **9.5×** |
| 82 | `human-filesize` | format(1.5 MiB, iec) | 0.55 | 10.50 | 3.16 | 5.7× | **0.167** | **5,998,368** | **3.31× FASTER** | **19.0×** |
| 83 | `escape-html` | escape 54B HTML snippet (9 entities) | 0.70 | 15.80 | 3.70 | 5.3× | **0.267** | **3,740,933** | **2.62× FASTER** | **13.8×** |
| 84 | `toposort-dag` | toposort 6-node 6-edge DAG | 3.98 | 69.36 | 19.10 | 4.8× | **2.444** | **409,113** | **1.63× FASTER** | **7.8×** |
| 85 | `base58-btc` | Base58 encode 13B payload | 1.37 | 20.22 | 6.46 | 4.7× | **0.394** | **2,537,730** | **3.48× FASTER** | **16.4×** |
| 86 | `ipv6-addr` | parse + IPv6 /32 CIDR match | 5.61 | 39.63 | 5.71 | 1.0× | **0.576** | **1,737,647** | **9.74× FASTER** | **9.9×** |
| 87 | `dotenv-expand` | expand 4-var env w/ default | 5.12 | 32.39 | 13.17 | 2.6× | **0.955** | **1,047,356** | **5.36× FASTER** | **13.8×** |
| 88 | `semver-range` | max_satisfying(7 vers, OR range) | 12.06 | 392.53 | 29.74 | 2.5× | **9.913** | **100,874** | **1.22× FASTER** | **3.0×** |
| 89 | `duration-iso8601` | parse P1Y2M3DT4H5M6.5S | 1.40 | 24.60 | 6.22 | 4.4× | **0.785** | **1,273,833** | **1.79× FASTER** | **7.9×** |
| 90 | `qs-nested` | parse 5 nested bracket params | 6.25 | 69.54 | 12.89 | 2.1× | **1.511** | **661,656** | **4.13× FASTER** | **8.5×** |
| 91 | `uri-rfc3986` | parse full auth+port+query URI | 0.97 | 9.68 | 7.08 | 7.3× | **0.319** | **3,138,279** | **3.03× FASTER** | **22.2×** |
| 92 | `fresh-http` | is_fresh(If-None-Match 3 ETags) | 0.37 | 15.42 | 6.40 | 17.3× | **0.359** | **2,782,996** | **1.03× FASTER** | **17.8×** |
| 93 | `vary-header` | append+dedup 3 Vary fields | 1.14 | 38.91 | 6.02 | 5.3× | **0.638** | **1,566,688** | **1.78× FASTER** | **9.4×** |
| 94 | `statuses-http` | message(200/503) switch LUT | 0.04 | 3.85 | 1.29 | 32.4× | **0.007** | **133,636,242** | **5.32× FASTER** | **172.4×** |
| 95 | `type-is-mime` | match_any(+json vs 3 pats) | 0.58 | 12.25 | 4.90 | 8.4× | **0.336** | **2,972,484** | **1.73× FASTER** | **14.6×** |
| 96 | `rle-codec` | RLE encode 15B run stream | 0.14 | 19.97 | 4.77 | 34.6× | **0.123** | **8,147,170** | **1.12× FASTER** | **38.9×** |
| 97 | `morse-codec` | encode 20-char Morse msg | 2.49 | 69.45 | 11.51 | 4.6× | **0.422** | **2,370,932** | **5.90× FASTER** | **27.3×** |
| 98 | `roman-numerals` | to_roman(1994) -> MCMXCIV | 0.18 | 30.89 | 2.48 | 13.5× | **0.076** | **13,081,643** | **2.41× FASTER** | **32.5×** |
| 99 | `hmac-webhook` | verify HMAC-SHA256 webhook | 7.95 | 48.54 | 13.78 | 1.7× | **2.497** | **400,492** | **3.18× FASTER** | **5.5×** |
| 100 | `circuit-bulkhead` | acquire + release(ok) cycle | 0.05 | 14.24 | 3.96 | 73.7× | **0.029** | **33,947,788** | **1.82× FASTER** | **134.5×** |
| 101 | `he-entities` | decode 7 named+numeric entities | 3.43 | 25.13 | 4.77 | 1.4× | **0.411** | **2,433,878** | **8.34× FASTER** | **11.6×** |
| 102 | `timeago-human` | format(18000s -> '5 hours ago') | 0.21 | 5.36 | 2.24 | 10.8× | **0.040** | **24,908,461** | **5.15× FASTER** | **55.8×** |
| 103 | `cidr-merge` | merge 5 IPv4 CIDRs -> 2 supernets | 4.26 | 132.68 | 14.93 | 3.5× | **3.637** | **274,938** | **1.17× FASTER** | **4.1×** |
| 104 | `jwk-thumbprint` | RFC 7638 EC P-256 thumbprint | 2.96 | 24.03 | 11.61 | 3.9× | **1.752** | **570,772** | **1.69× FASTER** | **6.6×** |
| 105 | `semver-inc` | inc('1.4.2-beta.3', prerelease) | 0.94 | 34.27 | 4.42 | 4.7× | **0.694** | **1,441,036** | **1.35× FASTER** | **6.4×** |
| 106 | `dot-prop` | get_path('app.v1\.0.ports.1') | 0.95 | 17.07 | 7.00 | 7.4× | **0.788** | **1,269,707** | **1.21× FASTER** | **8.9×** |
| 107 | `pluralize-en` | plural('City', 2) -> 'Cities' | 2.42 | 21.13 | 3.43 | 1.4× | **0.157** | **6,360,069** | **15.38× FASTER** | **21.8×** |
| 108 | `camelcase-conv` | to_camel('http_response-header.max_age') | 2.07 | 14.94 | 3.66 | 1.8× | **0.533** | **1,874,541** | **3.88× FASTER** | **6.9×** |
| 109 | `cron-validate` | validate 5-field alias cron | 6.59 | 38.57 | 5.95 | 0.9× | **0.895** | **1,117,161** | **7.37× FASTER** | **6.6×** |
| 110 | `envfile-codec` | parse + stringify 3-key .env | 4.43 | 50.99 | 11.94 | 2.7× | **1.139** | **878,106** | **3.89× FASTER** | **10.5×** |
| 111 | `link-header` | parse 2-rel GitHub Link header | 14.79 | 91.66 | 16.58 | 1.1× | **2.308** | **433,379** | **6.41× FASTER** | **7.2×** |
| 112 | `cookie-signature` | unsign HMAC-SHA256 cookie | 6.06 | 112.48 | 20.65 | 3.4× | **2.140** | **467,364** | **2.83× FASTER** | **9.7×** |
| 113 | `parse-duration` | parse('1h 20m 30s 500ms') | 2.54 | 39.33 | 5.74 | 2.3× | **0.953** | **1,049,255** | **2.67× FASTER** | **6.0×** |
| 114 | `bencode-codec` | decode nested torrent metainfo dict | 2.49 | 53.62 | 13.17 | 5.3× | **1.679** | **595,521** | **1.49× FASTER** | **7.8×** |
| 115 | `netstring-codec` | decode 4-frame netstring batch | 0.40 | 10.23 | 7.31 | 18.3× | **0.393** | **2,547,037** | **1.02× FASTER** | **18.6×** |
| 116 | `proxy-addr` | resolve 3-hop XFF against loopback+uniquelocal | 2.27 | 33.35 | 8.16 | 3.6× | **0.773** | **1,293,701** | **2.94× FASTER** | **10.6×** |
| 117 | `negotiate-encoding` | preferred 4-way Accept-Encoding | 5.37 | 53.62 | 12.47 | 2.3× | **1.679** | **595,544** | **3.20× FASTER** | **7.4×** |
| 118 | `negotiate-lang` | preferred 4-locale Accept-Language | 10.12 | 75.27 | 14.87 | 1.5× | **2.506** | **399,114** | **4.04× FASTER** | **5.9×** |
| 119 | `shell-quote` | parse pipeline cmd w/ quotes & $USER env | 13.01 | 84.78 | 14.60 | 1.1× | **0.795** | **1,257,267** | **16.36× FASTER** | **18.4×** |
| 120 | `ndjson-framer` | decode 3-record NDJSON stream | 2.31 | 20.61 | 11.25 | 4.9× | **0.794** | **1,259,509** | **2.91× FASTER** | **14.2×** |
| 121 | `dijkstra-path` | shortest_path 6-node weighted graph | 4.76 | 76.26 | 18.07 | 3.8× | **2.382** | **419,830** | **2.00× FASTER** | **7.6×** |
| 122 | `hex-codec` | decode 16-byte (32-char) hex | 1.20 | 44.66 | 8.94 | 7.5× | **0.267** | **3,749,602** | **4.50× FASTER** | **33.5×** |
| 123 | `totp-rfc6238` | verify +/-1 window TOTP-SHA256 | 20.45 | 93.63 | 18.01 | 0.9× | **6.215** | **160,908** | **3.29× FASTER** | **2.9×** |
| 124 | `snowflake-id` | mint 64-bit Snowflake ID statechart step | 0.11 | 7.88 | 2.67 | 24.4× | **0.079** | **12,609,704** | **1.38× FASTER** | **33.6×** |
| 125 | `lww-crdt` | commutative lattice merge of 2 replicas | 0.70 | 10.27 | 19.93 | 28.3× | **0.393** | **2,545,028** | **1.79× FASTER** | **50.7×** |
| 126 | `pretty-ms` | format(1152902500) -> '13d 8h 15m 2.5s' | 1.25 | 19.52 | 3.61 | 2.9× | **0.486** | **2,058,219** | **2.57× FASTER** | **7.4×** |
| 127 | `set-cookie-parser` | split + parse 2 combined Set-Cookie headers | 12.77 | 64.26 | 15.11 | 1.2× | **3.356** | **297,992** | **3.80× FASTER** | **4.5×** |
| 128 | `ini-codec` | parse nested [db.primary] INI w/ arrays | 17.32 | 49.36 | 13.37 | 0.8× | **2.542** | **393,376** | **6.81× FASTER** | **5.3×** |
| 129 | `json-canonicalize` | RFC 8785 canonicalize nested object | 3.80 | 46.83 | 12.15 | 3.2× | **1.687** | **592,737** | **2.25× FASTER** | **7.2×** |
| 130 | `regexparam` | parse '/api/v1/users/:id/posts/:postId?/*' | 1.69 | 9.45 | 6.43 | 3.8× | **0.336** | **2,975,633** | **5.03× FASTER** | **19.1×** |
| 131 | `decode-uri-safe` | decode malformed URI w/ %20 + %ZZ + %2 | 9.62 | 27.59 | 8.27 | 0.9× | **0.600** | **1,667,979** | **16.05× FASTER** | **13.8×** |
| 132 | `parse-headers` | parse 5-line HTTP header block w/ dup Set-Cookie | 3.62 | 18.86 | 8.26 | 2.3× | **0.835** | **1,197,764** | **4.34× FASTER** | **9.9×** |
| 133 | `kleur-ansi` | bold+red style w/ nested ANSI reset | 1.28 | 12.76 | 6.54 | 5.1× | **0.434** | **2,302,710** | **2.94× FASTER** | **15.1×** |
| 134 | `merkle-tree` | compute 8-leaf SHA-256 Merkle root | 29.61 | 84.38 | 28.84 | 1.0× | **12.172** | **82,153** | **2.43× FASTER** | **2.4×** |
| 135 | `cookie-rfc6265` | parse 4-pair Cookie header w/ %20 + dup | 1.17 | 11.95 | 9.17 | 7.8× | **0.511** | **1,957,549** | **2.29× FASTER** | **17.9×** |
| 136 | `media-typer` | parse('application/vnd.api+json') | 0.41 | 19.46 | 8.09 | 19.5× | **0.239** | **4,184,993** | **1.73× FASTER** | **33.8×** |
| 137 | `glob-to-regexp` | compile 'src/**/test_*.{ts,js,st}' | 1.55 | 40.41 | 5.21 | 3.4× | **0.438** | **2,283,804** | **3.53× FASTER** | **11.9×** |
| 138 | `txml-parser` | parse nested XML feed w/ CDATA + comments + attrs | 3.72 | 121.53 | 20.89 | 5.6× | **2.522** | **396,487** | **1.48× FASTER** | **8.3×** |
| 139 | `nanoid-gen` | generate 21-char URL-safe NanoID | 0.71 | 19.59 | 4.33 | 6.1× | **0.643** | **1,555,776** | **1.11× FASTER** | **6.7×** |
| 140 | `csp-parser` | parse 4-directive W3C CSP header | 2.09 | 64.51 | 12.74 | 6.1× | **1.051** | **951,478** | **1.99× FASTER** | **12.1×** |
| 141 | `flat-json` | flatten nested 4-leaf object+array | 2.44 | 27.80 | 14.36 | 5.9× | **0.618** | **1,617,628** | **3.94× FASTER** | **23.2×** |
| 142 | `url-join` | join 6-part HTTPS URL + query merge + hash | 3.50 | 52.39 | 9.80 | 2.8× | **1.111** | **899,662** | **3.15× FASTER** | **8.8×** |
| 143 | `pg-escape` | format SELECT %I/%L/%s w/ quotes & backslashes | 3.02 | 36.48 | 10.77 | 3.6× | **0.794** | **1,258,962** | **3.81× FASTER** | **13.6×** |
| 144 | `fast-deep-equal` | deep-equal 3-level reordered nested object | 0.92 | 18.86 | 10.86 | 11.8× | **0.706** | **1,416,264** | **1.30× FASTER** | **15.4×** |
| 145 | `geohash-codec` | decode 9-char SF Geohash ('9q8yyk8yu') | 0.50 | 20.05 | 6.49 | 13.1× | **0.128** | **7,812,805** | **3.87× FASTER** | **50.7×** |
| 146 | `resp3-codec` | decode *3 SET bulk-string RESP frame | 0.50 | 24.61 | 9.50 | 18.9× | **0.469** | **2,133,857** | **1.07× FASTER** | **20.3×** |
| 147 | `vector-clock` | compare 3-node vector clocks ('before') | 0.49 | 22.29 | 5.12 | 10.4× | **0.274** | **3,653,288** | **1.80× FASTER** | **18.7×** |
| 148 | `cidr-trie` | LPM lookup('10.20.30.42') -> /24 gw-db | 1.50 | 30.26 | 7.27 | 4.8× | **1.426** | **701,116** | **1.05× FASTER** | **5.1×** |
| 149 | `pretty-bytes` | format(1337000) -> '1.34 MB' | 0.47 | 7.42 | 2.55 | 5.5× | **0.141** | **7,077,742** | **3.29× FASTER** | **18.1×** |
| 150 | `fuzzy-match` | filter + highlight 5 candidates for 'sst' | 4.09 | 40.56 | 17.67 | 4.3× | **2.181** | **458,480** | **1.87× FASTER** | **8.1×** |
| 151 | `deepmerge` | deep merge 2 nested config records + arrays | 6.48 | 27.35 | 16.72 | 2.6× | **0.626** | **1,596,172** | **10.34× FASTER** | **26.7×** |
| 152 | `valid-domain` | is_fqdn('api.v2.statescript.dev') | 1.18 | 14.78 | 3.74 | 3.2× | **0.401** | **2,494,089** | **2.95× FASTER** | **9.3×** |
| 153 | `parse-author` | parse 'Name <email> (url)' author string | 1.10 | 15.96 | 4.89 | 4.4× | **0.624** | **1,603,289** | **1.77× FASTER** | **7.8×** |
| 154 | `escape-latex` | escape 40-char LaTeX string w/ 10 specials | 8.63 | 35.34 | 8.85 | 1.0× | **0.524** | **1,909,326** | **16.48× FASTER** | **16.9×** |
| 155 | `natural-compare` | compare('release-v1.2.10', 'release-v1.2.2') | 1.21 | 18.77 | 5.00 | 4.1× | **0.821** | **1,218,640** | **1.48× FASTER** | **6.1×** |
| 156 | `decamelize` | decamelize('dataForUSACountiesAndXMLHttpRequest') | 2.15 | 39.26 | 7.79 | 3.6× | **0.864** | **1,156,891** | **2.49× FASTER** | **9.0×** |
| 157 | `title-case` | title_case 12-word sentence w/ hyphens & brands | 23.64 | 79.04 | 14.04 | 0.6× | **2.135** | **468,378** | **11.07× FASTER** | **6.6×** |
| 158 | `normalize-path` | normalize Win32 namespace path w/ mixed slashes | 1.00 | 5.74 | 2.16 | 2.2× | **0.148** | **6,749,369** | **6.72× FASTER** | **14.6×** |
| 159 | `cbor-lite` | decode nested 4-field CBOR map+array | 1.18 | 67.19 | 13.45 | 11.4× | **1.004** | **996,256** | **1.18× FASTER** | **13.4×** |
| 160 | `msgpack-lite` | decode nested 4-field MessagePack map+array | 1.22 | 54.32 | 12.72 | 10.4× | **0.853** | **1,172,893** | **1.43× FASTER** | **14.9×** |
| 161 | `crc16-modbus` | CRC-16/MODBUS on 50-byte RTU frame | 0.58 | 99.39 | 2.41 | 4.1× | **0.142** | **7,044,933** | **4.12× FASTER** | **17.0×** |
| 162 | `xxhash32` | XXH32 on 43-byte pangram (stripe + tail) | 0.28 | 3.83 | 2.27 | 8.0× | **0.042** | **23,678,166** | **6.72× FASTER** | **53.7×** |
| 163 | `interval-merge` | merge 6 unsorted overlapping intervals | 1.33 | 49.21 | 5.30 | 4.0× | **0.602** | **1,661,963** | **2.21× FASTER** | **8.8×** |
| 164 | `strip-json-comments` | strip // & /* */ comments from JSONC | 4.66 | 25.16 | 8.38 | 1.8× | **0.775** | **1,290,529** | **6.01× FASTER** | **10.8×** |
| 165 | `clean-stack` | clean 5-frame stack trace w/ basePath | 4.78 | 33.98 | 7.12 | 1.5× | **1.072** | **933,150** | **4.46× FASTER** | **6.6×** |
| 166 | `parse-github-url` | parse GitHub blob URL (owner/repo/branch/filepath) | 9.74 | 25.08 | 7.08 | 0.7× | **0.467** | **2,143,462** | **20.87× FASTER** | **15.2×** |
| 167 | `email-validate` | validate('alice.smith+dev@sub.example.com') | 0.38 | 13.29 | 4.57 | 12.0× | **0.291** | **3,439,759** | **1.31× FASTER** | **15.7×** |
| 168 | `parse-data-url` | decode base64 JSON data: URI | 3.16 | 19.27 | 6.30 | 2.0× | **0.401** | **2,494,133** | **7.88× FASTER** | **15.7×** |
| 169 | `shunting-yard` | compile + eval 19-token infix expression | 3.87 | 96.05 | 11.78 | 3.0× | **1.216** | **822,245** | **3.18× FASTER** | **9.7×** |
| 170 | `hkdf-sha256` | HKDF-SHA256 extract + 3-block expand (96 bytes) | 14.96 | 40.86 | 16.97 | 1.1× | **7.026** | **142,321** | **2.13× FASTER** | **2.4×** |
| 171 | `lru-ttl-cache` | TTL-checked LRU get + MRU promotion (32 keys) | 0.23 | 16.09 | 2.69 | 11.9× | **0.072** | **13,878,865** | **3.14× FASTER** | **37.3×** |
| 172 | `state-saga` | 3-step forward Saga + full LIFO rollback | 0.20 | 4307.72 | 2.79 | 13.8× | **0.717** | **1,394,344** | 3.55× | **3.9×** |
| 173 | `astar-grid` | A* shortest path on 5x5 obstacle maze | 6.95 | 44.41 | 16.60 | 2.4× | **1.270** | **787,146** | **5.47× FASTER** | **13.1×** |
| 174 | `semver-diff` | classify SemVer bump 1.2.3-alpha.1 -> 2.0.0-beta.2 | 1.34 | 14.98 | 5.94 | 4.4× | **0.272** | **3,672,879** | **4.93× FASTER** | **21.8×** |
| 175 | `word-wrap` | wrap 124B paragraph to width 32 + indent + trim | 2.75 | 13.42 | 4.69 | 1.7× | **0.453** | **2,209,481** | **6.09× FASTER** | **10.4×** |
| 176 | `klona-clone` | deep-clone nested service config JSON tree | 0.59 | 30.90 | 12.74 | 21.7× | **0.674** | **1,483,948** | 1.15× | **18.9×** |
| 177 | `parse-srcset` | parse 5-candidate HTML srcset (w + x descriptors) | 4.07 | 31.58 | 10.03 | 2.5× | **0.989** | **1,011,645** | **4.11× FASTER** | **10.1×** |
| 178 | `css-specificity` | score 2 complex CSS selectors with :not/attr/::after | 21.38 | 38.23 | 6.76 | 0.3× | **0.866** | **1,154,970** | **24.70× FASTER** | **7.8×** |
| 179 | `http-fresh` | evaluate If-None-Match + If-Modified-Since + Cache-Control | 1.19 | 29.17 | 8.89 | 7.5× | **1.116** | **896,093** | **1.06× FASTER** | **8.0×** |
| 180 | `strip-ansi` | strip CSI + OSC hyperlink ANSI escapes from test output | 1.06 | 8.28 | 3.66 | 3.4× | **0.159** | **6,281,012** | **6.69× FASTER** | **23.0×** |
| 181 | `etag-http` | compute strong SHA-1/Base64 HTTP ETag for 81B JSON | 2.14 | 30.04 | 11.00 | 5.1× | **1.011** | **988,835** | **2.11× FASTER** | **10.9×** |
| 182 | `json-merge-patch` | RFC 7396 Appendix A recursive merge-patch apply | 0.82 | 25.80 | 13.03 | 15.9× | **0.769** | **1,300,777** | **1.07× FASTER** | **16.9×** |
| 183 | `base64url-codec` | Base64URL encode + validate + decode 71B JWT payload | 1.29 | 21.94 | 6.69 | 5.2× | **0.616** | **1,624,727** | **2.10× FASTER** | **10.9×** |
| 184 | `http-forwarded` | parse 3-hop X-Forwarded-For proxy chain | 0.57 | 8.64 | 5.26 | 9.3× | **0.231** | **4,328,911** | **2.46× FASTER** | **22.8×** |
| 185 | `http-vary` | merge + deduplicate 6 HTTP Vary header tokens | 1.38 | 26.96 | 6.41 | 4.7× | **1.106** | **903,856** | **1.24× FASTER** | **5.8×** |
| 186 | `encode-url` | encode URL with spaces, %20, malformed %zz, brackets | 1.26 | 7.87 | 2.81 | 2.2× | **0.263** | **3,806,450** | **4.80× FASTER** | **10.7×** |
| 187 | `parse-url-fast` | fast-parse /api/v2/.../runs?limit=50&offset=100&sort=desc | 0.40 | 5.81 | 6.28 | 15.8× | **0.217** | **4,615,399** | **1.84× FASTER** | **29.0×** |
| 188 | `mime-type-is` | match application/vnd.api+json against 4 candidates (+json) | 1.14 | 15.59 | 6.55 | 5.7× | **0.458** | **2,185,926** | **2.50× FASTER** | **14.3×** |
| 189 | `escape-string-regexp` | escape 43B string with 13 regex metacharacters + hyphen | 1.66 | 54.56 | 11.92 | 7.2× | **0.824** | **1,213,436** | **2.02× FASTER** | **14.5×** |
| 190 | `indent-string` | indent 5-line text (2 blank lines) by 4 spaces | 0.51 | 8.77 | 4.60 | 9.0× | **0.166** | **6,011,819** | **3.08× FASTER** | **27.7×** |
| 191 | `strip-indent` | strip common 4-space indent from indented code block | 1.15 | 10.07 | 1.92 | 1.7× | **0.212** | **4,726,010** | **5.42× FASTER** | **9.1×** |
| 192 | `humanize-url` | humanize https://www.Example.COM:443/docs//getting-started/?ref=nav#top | 2.02 | 14.70 | 3.52 | 1.7× | **0.367** | **2,722,266** | **5.51× FASTER** | **9.6×** |
| 193 | `parse-ms` | decompose 1337000001.234567ms down to nanoseconds | 0.06 | 1.24 | 3.63 | 58.8× | **0.020** | **50,653,429** | **3.12× FASTER** | **183.7×** |
| 194 | `hpack-int` | RFC 7541 C.1.2 encode+decode 1337 with 5-bit prefix | 0.23 | 10.33 | 4.97 | 21.9× | **0.056** | **17,874,379** | **4.05× FASTER** | **88.8×** |
| 195 | `sql-tokenizer` | lex 135B SELECT query with comments, '' escape, >=, != | 8.46 | 79.51 | 39.26 | 4.6× | **1.597** | **626,376** | **5.30× FASTER** | **24.6×** |
| 196 | `fixed-window-limiter` | acquire(now_ms, 1) with automatic 60s window rollover | 0.02 | 7.44 | 2.38 | 108.7× | **0.019** | **52,238,416** | **1.15× FASTER** | **124.5×** |
| 197 | `trie-autocomplete` | suggest('sta', topK=3) across 5 weighted indexed terms | 0.08 | 5.96 | 4.66 | 57.1× | **0.059** | **16,807,005** | **1.37× FASTER** | **78.3×** |
| 198 | `cron-human` | translate '*/15 9-17 * * 1-5' to human English | 1.18 | 8.40 | 2.92 | 2.5× | **0.290** | **3,442,163** | **4.06× FASTER** | **10.0×** |
| 199 | `counting-bloom` | has('alpha') 3-hash Counting Bloom membership lookup | 0.09 | 4.09 | 1.89 | 22.0× | **0.024** | **41,739,711** | **3.60× FASTER** | **79.0×** |
| 200 | `soundex-en` | encode American Soundex('Ashcraft') -> 'A261' | 0.48 | 21.92 | 4.76 | 9.9× | **0.145** | **6,873,608** | **3.31× FASTER** | **32.7×** |
| 201 | `markdown-toc` | extract 4 GFM headings + duplicate slug disambiguation | 2.60 | 34.49 | 11.59 | 4.5× | **0.902** | **1,108,113** | **2.88× FASTER** | **12.8×** |
| 202 | `dns-name-codec` | RFC 1035 encode + decode 'api.statescript.dev' | 1.04 | 24.12 | 7.11 | 6.8× | **0.884** | **1,130,823** | **1.18× FASTER** | **8.0×** |
| 203 | `hamming-ecc` | decode + auto-correct 1-bit flipped SECDED(8,4) codeword | 0.06 | 1.84 | 2.35 | 38.1× | **0.008** | **120,598,167** | **7.46× FASTER** | **283.8×** |
| 204 | `murmurhash3-32` | MurmurHash3_x86_32 43B pangram | 0.18 | 3.51 | 2.32 | 12.6× | **0.049** | **20,436,107** | **3.77× FASTER** | **47.5×** |
| 205 | `fnv1a-hash` | FNV-1a 32-bit hash of 43B pangram | 0.07 | 2.98 | 1.99 | 28.8× | **0.049** | **20,557,097** | **1.42× FASTER** | **41.0×** |
| 206 | `jaro-winkler` | Jaro-Winkler similarity('DIXON', 'DICKSONX') | 0.40 | 2.52 | 2.08 | 5.2× | **0.116** | **8,621,730** | **3.43× FASTER** | **17.9×** |
| 207 | `kmp-search` | KMP find_all('ABABCABAB') in 28B periodic string | 0.34 | 4.29 | 2.44 | 7.1× | **0.112** | **8,895,452** | **3.07× FASTER** | **21.7×** |
| 208 | `crc8-smbus` | CRC-8 SMBus (poly 0x07) over 40B telemetry frame | 0.53 | 81.92 | 1.77 | 3.4× | **0.473** | **2,115,435** | **1.11× FASTER** | **3.7×** |
| 209 | `py-humanize-ordinal` | intcomma(1234567) vs Python 3.14 | 0.87 | 11.53 | 2.52 | 2.9× | **0.125** | **8,009,676** | **6.96× FASTER** | **20.1×** |
| 210 | `py-fnmatch-glob` | fnmatchcase char-class glob vs Python 3.14 | 5.67 | 5.80 | 3.76 | 0.7× | **0.150** | **6,672,939** | **37.83× FASTER** | **25.1×** |
| 211 | `py-textwrap-dedent` | dedent(5-line Python block) vs Python 3.14 | 3.71 | 15.00 | 6.36 | 1.7× | **0.369** | **2,710,879** | **10.05× FASTER** | **17.2×** |
| 212 | `py-shlex-split` | shlex.split(git commit cmdline) vs Python 3.14 | 15.08 | 43.14 | 2.78 | 0.2× | **0.299** | **3,340,594** | **50.37× FASTER** | **9.3×** |
| 213 | `go-backoff-exp` | NextBackOff(attempt=8) vs Go 1.24 | 0.01 | 1.49 | 0.83 | 86.5× | **0.014** | **69,832,402** | 1.49× | **58.0×** |
| 214 | `go-filepath-clean` | path.Clean('/a/b/../c/./d//e/..') vs Go 1.24 | 0.50 | 12.73 | 4.14 | 8.3× | **0.193** | **5,175,207** | **2.58× FASTER** | **21.4×** |
| 215 | `go-strconv-atoi` | ParseInt('0xdead_beef', 0) vs Go 1.24 | 0.03 | 2.56 | 2.35 | 89.8× | **0.034** | **29,877,502** | 1.28× | **70.3×** |
| 216 | `go-net-ip4` | ParseIPv4Strict('192.168.1.42') vs Go 1.24 | 0.03 | 1.25 | 0.80 | 25.3× | **0.029** | **33,992,794** | **1.08× FASTER** | **27.3×** |
| 217 | `rs-percent-encode` | percent_encode(37B URL query) vs rustc -O | 0.13 | 46.67 | 3.90 | 28.9× | **0.128** | **7,786,464** | **1.05× FASTER** | **30.3×** |
| 218 | `rs-zigzag-varint` | encode_varint_hex(-100000) vs rustc -O | 0.03 | 7.22 | 2.04 | 70.1× | **0.022** | **45,802,226** | **1.33× FASTER** | **93.6×** |
| 219 | `rs-aho-find` | count_keywords(102B log line, 5 patterns) vs rustc -O | 0.16 | 6.11 | 2.55 | 16.2× | **0.099** | **10,084,305** | **1.59× FASTER** | **25.8×** |
| 220 | `rs-crc32c-castagnoli` | crc32c(43B pangram) vs rustc -O | 0.10 | 14.52 | 1.31 | 13.4× | **0.041** | **24,280,095** | **2.38× FASTER** | **31.8×** |
| 221 | `c-jsmn-tokens` | jsmn_count_tokens(82B nested JSON) vs clang -O3 | 0.13 | 3.69 | 2.89 | 23.1× | **0.174** | **5,732,433** | 1.39× | **16.6×** |
| 222 | `c-utf8-dfa` | utf8_validate(23B mixed 1-4B UTF-8) vs clang -O3 | 0.04 | 4.40 | 2.01 | 46.3× | **0.092** | **10,839,286** | 2.13× | **21.8×** |
| 223 | `c-siphash24` | halfsiphash24(43B pangram) vs clang -O3 | 0.06 | 6.00 | 1.59 | 26.0× | **0.075** | **13,357,198** | 1.22× | **21.3×** |
| 224 | `c-pico-status` | pico_parse_status('HTTP/1.1 200 OK\r\n...') vs clang -O3 | 0.01 | 3.61 | 0.64 | 52.7× | **0.014** | **71,833,920** | 1.14× | **46.3×** |
| 225 | `scxml-order-machine` | 8-step hierarchical checkout + raise err.* + deepHistory resume | 1.13 | 602.73 | 1010.94 | 893.6× | **0.354** | **2,821,256** | **3.19× FASTER** | **2852.1×** |
| 226 | `tcp-flags-bitset` | 12-packet RFC 9293 TCP flag classification & scan detection | 0.13 | 14.44 | 2.28 | 17.7× | **0.055** | **18,262,505** | **2.35× FASTER** | **41.6×** |

## 3. Compiler & Runtime Optimizations Discovered From This Corpus

| # | Optimization | Component | Impact | Commit |
|---:|---|---|---|---|
| 1 | **Flat %MachineState + Unboxed f64 Root Globals** | `src/ir.ts, src/llvm-emit.ts` | gobreaker 0.031µs (32M ops/s, 1.6x faster than V8); token-bucket 0.070µs (14.3M ops/s, 2.3x faster than V8). | `4365bbb` |
| 2 | **Compile-Time Prehashed .rodata Strings & Flat Small Records** | `src/llvm-emit.ts, runtime/verin_rt.c` | cookie 0.532µs (2.3x faster than V8); eventsource-parser 1.063µs; redis-parser 1.223µs. | `4365bbb` |
| 3 | **1-Byte String Ops & Slice Equality Peephole** | `src/llvm-emit.ts, runtime/verin_rt.c` | dotenv 1.423µs (2.5x faster than V8); ini 5.096µs (2.4x faster than V8); compare-versions 4.494µs (1.4x faster than V8). | `4365bbb` |
| 4 | **In-Place CoW Durable Mutators + Deferred Release Queue + Tombstone Compaction** | `runtime/verin_rt.c, src/llvm-emit.ts` | quick-lru 1.785µs (27.3x faster than WASM) with zero use-after-free and bounded memory. | `4365bbb` |
| 5 | **Native `break` Statement in `for` Loops (WASM + LLVM)** | `src/ast.ts, src/parser.ts, src/wasm-emit.ts, src/llvm-emit.ts` | nats-protocol 13.74us->0.85us (16.2x, 1.96x faster than V8); memcached-proto 9.67us->1.60us (6.0x); http1-parser 2.80us->1.18us (2.4x, 3.13x faster than V8); ms 1.03us->0.53us (1.94x); WASM 2.4x-6.4x faster too. | `d5b28f0` |
| 6 | **O(1) `json.encode(x).starts("[")` / `"{"` -> `ss_is_list`/`ss_is_record` Peephole** | `src/llvm-emit.ts` | json-pointer 3.09us->1.80us (1.72x faster than V8); mustache-lite 4.80us->3.77us; qss 1.87x faster than V8. | `d5b28f0` |
| 7 | **SIMD Zero-Copy `memchr` Fast Path in `ss_str_replace` + 1-Byte `indexOf`** | `runtime/statescript_rt.c, src/llvm-emit.ts` | snarkdown 10.04us->4.28us (2.3x, 2.84x faster than V8); mustache-lite 1.28x faster; json-pointer 1.71x faster. | `d5b28f0` |
| 8 | **Inline `int64` -> ASCII Formatter & Direct Range Field Parser** | `runtime/statescript_rt.c, corpus/ports/cron-schedule.st` | cron-schedule 80.07us->7.52us (10.7x faster, now 2.72x faster than V8; WASM 405us->73us, 5.5x faster). | `d5b28f0` |
| 9 | **Hardware bitwise intrinsics (math.bxor/band/bor/bshl/bshr)** | `src/llvm-emit.ts, src/host.ts` | ws-frame LLVM decode dropped from ~1.51us to 0.371us (4.07x faster); enables zero-overhead bloom-filter & binary protocol bit-twiddling. | `cda890e` |
| 10 | **O(1) CoW in-place local list append (ss_list_append_local)** | `src/llvm-emit.ts, runtime/statescript_rt.c` | Eliminates O(N^2) list copying across ws-frame, brace-expansion, yaml-lite, toml-lite, json-patch, irc-parser, syslog-rfc5424. | `cda890e` |
| 11 | **Native zero-dep SHA-256 / HMAC-SHA256 / Base64 decode & float()/bool() builtins** | `runtime/statescript_rt.c, src/llvm-emit.ts` | jwt-lite HS256 sign/verify runs at 1.032us in LLVM (18.26x faster than Node V8); bytes runs at 0.868us (1.49x vs V8). | `cda890e` |
| 12 | **Parser fixes: scope `start` keyword to test blocks + \0/\xXX/\uXXXX string escapes** | `src/parser.ts` | Unblocked real-world ports using `start` locals (brace-expansion) and NUL/ANSI escapes (stomp-parser 8.77x vs V8, ansi-strip 1.64x vs V8). | `cda890e` |
| 13 | **O(1) amortized arena string builder (ss_str_append_local)** | `src/llvm-emit.ts, runtime/statescript_rt.c` | csv-rfc4180 3.74us->3.25us; ansi-strip 0.403us->0.364us (1.79x vs V8); mustache-lite 3.70us->3.57us (beats V8). | `36967c1` |
| 14 | **Zero-copy branchless ASCII ss_str_lower/upper/trim + SIMD memchr ss_str_split** | `runtime/statescript_rt.c` | posix-path 2.86us->2.27us (-21%); http1-parser 1.32us->1.21us (3.39x vs V8); nats-protocol 0.85us->0.79us (2.64x vs V8). | `36967c1` |
| 15 | **Direct WASM i32 bitwise opcodes + local variable namespace-shadowing fix** | `src/wasm-emit.ts, src/llvm-emit.ts` | bloom-filter WASM 40.87us->24.97us (1.64x faster); ws-frame WASM 16.84us->14.04us; permanently fixes local vars named data/flags/bytes. | `36967c1` |
| 16 | **Prehashed zero-alloc small integer string cache (0..255)** | `runtime/statescript_rt.c` | bloom-filter 2.05us->0.99us (2.07x); ring-buffer 0.16us->0.108us (9.3M ops/s); priority-heap 0.89us->0.606us (1.47x); trie-router 2.72us->2.05us (1.32x vs V8). | `36967c1` |
| 17 | **O(1) zero-malloc durable sliding-window list update (ss_list_shift_push_durable)** | `src/llvm-emit.ts, runtime/statescript_rt.c` | sse-broker dropped from 3.596us to 0.435us (8.27x faster, now 1.34x faster than V8!). | `36967c1` |
| 18 | **Direct LLVM switch i32 for integer match + unboxed %/int()/float() inference + u32 bitwise fix** | `src/ir.ts, src/llvm-emit.ts, src/wasm-emit.ts` | crc32-check 6.07us->1.91us (3.17x); adler32-check LLVM 0.73us->0.249us (2.95x) & WASM 9.66us->5.17us (1.87x); escape-html WASM 22.5us->11.6us (1.95x); ring-buffer 0.091us (11M ops/s); bloom-filter 0.804us. | `8f279c1` |
| 19 | **Wave 5: Compile-Time NaN-Boxed Constants + Fast i32 Indexing + Unboxed int()/float() + 1-Byte Slice Eq** | `llvm-codegen` | diff-myers 4.90->4.22us (3.40x V8), human-filesize 0.251->0.203us (2.69x V8), utf8-codec 0.181us (5.22x V8), crc32-check 1.91->1.78us. | `e048455` |
| 20 | **Wave 6: Native continue + alwaysinline Leaf Fns + 1-Byte ASCII Relational Peephole + String Cmp Fix + Shadowed Cap Fix** | `compiler+runtime` | Eliminates leaf helper call/box overhead and 1-byte slice allocations in scanner loops; unlocks idiomatic `continue` in all future ports. | `e048455` |
| 21 | **Wave 7: O(1) LLVM switch i32 Jump Table for Single-Byte ASCII String match + Zero-Alloc Slice Subject** | `llvm-codegen+runtime` | hex-codec 3.82->0.648us (5.89x faster, 2.06x V8!), cookie-signature 10.90->4.93us (2.21x faster, 1.11x V8!), decode-uri-safe 2.85->1.97us (4.89x V8!), totp-rfc6238 9.98->7.96us (2.38x V8!), morse-codec 0.894us (2.75x V8!). | `e048455` |
| 22 | **Wave 8: O(1) Zero-Alloc type_of(v) NaN-Box Tag Intrinsic** | `compiler+runtime` | deepmerge 7.33->0.715us (10.26x faster, 10.03x V8!), fast-deep-equal 7.45->0.797us (9.35x faster, beats V8!), flat-json 4.14->0.762us (5.44x faster, 3.24x V8!), json-canonicalize 3.89->2.49us (1.56x faster, 1.61x V8!). | `6e3008b` |
| 23 | **Wave 9: Hardware 32-bit unsigned math.imul / math.rotl / math.uadd intrinsics (mul i32, @llvm.fshl.i32, i32.mul/rotl/add)** | `llvm-emit / wasm-emit / host / runtime` | xxhash32 LLVM Native 1.561µs -> 0.427µs (3.66x faster), WASM ~45µs -> 6.97µs (~6.5x faster), SLOC 67 -> 54 (-19%). | `6e3008b` |
| 24 | **Wave 10: v0.5 Phase 1 — Scalar Types, Hardware Bitwise/Wrapping/Clamping Pipes, Zero-Underscore str & str.builder()** | `lexer + parser + ir + wasm-emit + llvm-emit + statescript_rt.c` | murmurhash3-32 SLOC 48->35 (-27%), WASM 154k->194k ops/s (+26%), LLVM 7.14M ops/s (1.29x V8); etag-http SLOC 135->112 (-17%), WASM 4.5k->27.0k ops/s (6.0x faster); parse-ms LLVM 4.57M->6.71M ops/s (+47%). | `3ff0186` |
| 25 | **Wave 11: v0.5 Phase 2A — Nominal struct, enum (O(1) LLVM switch i32), & var Parameters** | `ast + parser + checker + typecheck + ir + wasm-emit + llvm-emit + statescript_rt.c` | hamming-ecc LLVM 5.08M->7.35M ops/s (+45%); dijkstra-path LLVM 424k->432k ops/s (2.02x V8); sql-tokenizer SLOC 128->115 (-10%) with typed Token struct & TokKind enum. | `89b9306` |
| 26 | **Wave 12: v0.5 Phase 2B — Contiguous Typed Arrays (SsTypedBuf), bytes.builder(), Cursor, & WASM Linear Memory Runtime** | `wasm-lm.ts + wasm-emit.ts + llvm-emit.ts + host.ts + statescript_rt.c` | jaro-winkler WASM 21.0k->126.4k ops/s (6.0x faster!) & LLVM 1.01M->2.14M ops/s (2.11x faster!); kmp-search WASM 36.0k->78.1k ops/s (2.17x faster) & LLVM 893k->1.07M ops/s (+20%); astar-grid WASM 6.1k->10.5k ops/s (+73%) & LLVM 142k->189k ops/s (+33%, 1.35x V8); dns-name-codec WASM 29.7k->43.7k ops/s (+47%). | `a3cffe5` |
| 27 | **Wave 13: v0.5 Phase 3 — Zero-Copy str Slices, Lazy Iterators, Single-Loop Pipe Fusion, soa Struct[], & Formal Backends** | `llvm-emit.ts + wasm-emit.ts + statescript_rt.c + formal-emit.ts + verify.ts` | Zero-alloc text/pipe loops across LLVM & WASM + full formal verification parity across Lean 4, TLA+, and Z3 SMT-LIB2 for all v0.5 scalar/struct/enum types. | `aac4391` |
| 28 | **Wave 14: Compiler Fast Paths (Ranks 1-8) — Typed fn ABI, Direct WASM View Exports, Inline %SsTypedBuf/%SsCursor/%SsStr GEP, String Switch+memcmp** | `llvm-emit.ts + wasm-emit.ts + wasm-lm.ts + host.ts` | Eliminated C helper calls and NaN-box round-trips inside hot loops; lifted LLVM Native up to 5.7x and WASM up to 3.1x on systems ports. | `e2f4e86` |
| 29 | **Wave 15: Deep Systems Optimizations (Ranks 9-15) — WASM LmStr, Pure LLVM i32/u32 SSA Bitwise, Stack alloca Fixed Arrays, WASM v128 SIMD, AutoStructPool** | `wasm-lm.ts + wasm-emit.ts + llvm-emit.ts + host.ts + statescript_rt.c` | 9 of 12 upgraded v0.5 ports now beat V8 in LLVM Native (astar-grid 4.51x, sql-tokenizer 4.37x, xxhash32 3.43x, jaro-winkler 2.39x, murmurhash3-32 2.19x, dijkstra-path 2.06x, etag-http 1.48x, kmp-search 1.27x, hamming-ecc 1.20x at 30.6M ops/s). WASM jaro-winkler reached 25.2x over pre-v0.5 (528k ops/s). Unmodified legacy ports gained up to 10.3x (deepmerge 10.0x V8, fast-deep-equal 9.4x gain, flat-json 5.4x gain). 133/208 total corpus libraries beat V8 (avg 2.61x). | `e2f4e86` |
| 30 | **Wave 16: Top-4 Follow-Up Wins — WASM Unboxed LmStruct & _f Views, Zero-Overhead View Binding, LLVM Hoisted Loop Fuel / Inline val_len / Unboxed Inputs, & SROA %SsValStruct C Views** | `wasm-emit.ts + wasm-lm.ts + host.ts + ir.ts + llvm-emit.ts` | Zero JS host calls on hamming-ecc, parse-ms, xxhash32, and jaro-winkler in WASM. parse-ms jumped 3.05x in WASM (0.92us = 1.09M ops/s) and 2.54x in LLVM (0.054us = 18.5M ops/s, flipping from 0.49x to 1.14x faster than V8). dns-name-codec flipped to 1.05x faster than V8. jaro-winkler hit 5.85x V8 (6.29M ops/s), sql-tokenizer 4.56x V8, astar-grid 4.54x V8, fnv1a-hash gained 2.13x in LLVM, and 136/208 total corpus libraries now beat V8. | `5137077` |
| 31 | **Wave 17: A-D Follow-Up Perf Wins (Durable In-Place Typed Arrays, urem i32, Monomorphic Struct Decoder, SROA C Driver) + v0.6 Compile-Time match target & Two-Tier Inline wasm / unsafe wasm** | `checker.ts + typecheck.ts + ir.ts + target.ts + wat.ts + wasm-emit.ts + llvm-emit.ts + host.ts + statescript_rt.c` | counting-bloom: SLOC 63->58, WASM 7.89us->4.26us (1.85x), LLVM 0.187us->0.034us (5.50x, 29.4M ops/s, 3.16x faster than V8!); hamming-ecc: LLVM 0.041us->0.023us (43.5M ops/s, 4.73x faster than V8!); 12/12 upgraded v0.5 ports now beat V8 in LLVM Native; 122/122 tests pass with 0 npm deps. | `7c5ed28` |
| 32 | **Wave 18: S2 Pure Core & Modern Crypto Stdlib — bytes.*, modern crypto.* (zero-dep C11 + node:crypto), Cursor ASCII/varint, u8.is.*, durable Map/LruMap & BitSet, bsearch/heap, linear-time glob, native path.*, & ip/cidr** | `s2-stdlib.ts + runtime/statescript_s2_rt.inc + host.ts + wasm-emit.ts + llvm-emit.ts + checker.ts + stream.ts` | crc32-check: 58->36 SLOC, LLVM 34.3x faster (0.052us, 2.69x vs V8); lru-ttl-cache: 65->55 SLOC, LLVM 13.6x faster (0.091us, 3.65x vs V8); posix-path: 96->41 SLOC (-57%), LLVM 8.47x faster (0.268us, 3.36x vs V8); proxy-addr: 81->53 SLOC, LLVM 9.15x faster (0.778us, 2.88x vs V8); consistent-hash: 104->94 SLOC, LLVM 17.3x faster (0.077us, 1.44x vs V8); bloom-filter: 59->48 SLOC, LLVM 3.92x faster (0.97x V8); levenshtein: 56->51 SLOC, WASM 27.4x & LLVM 9.18x faster; priority-heap: WASM 4.02x & LLVM 1.44x faster; gitignore-match: 135->67 SLOC (-50%), LLVM 1.48x faster. 127/127 tests pass (0 npm deps). | `5d1914a` |
| 33 | **Zero-Dep Pure-TS i64 NaN-Boxed WASM + SIMD128 statescript_rt.wasm (Default fast/raw)** | `src/wasm-rt-emit.ts + runtime/statescript_rt.wasm` | 208/208 corpus pass (0 clang required, ~3-5ms compile, 7.6 KB avg user .wasm): 2.51x-2.58x median / 3.18x-3.25x mean / 22.3x-24.4x peak speedup vs legacy JS-host WASM Fast; 9/208 beating OG V8 outright in WASM; 84-85/208 within 5x of V8; 100% bit-for-bit S2 crypto/stdlib parity. | `109dc1c` |
| 34 | **v0.6 Corpus Modernization Wave (10 Ports: map.lru/map.new, u8[]/i32[], str.builder, base64.url, glob.match, bit ops)** | `ports/quick-lru.st, corpus/ports/{base58-btc,rle-codec,mqtt-packet,ws-frame,redis-server,memcached-proto,base64url-codec,glob-match,normalize-path}.st, runtime/statescript_rt.c, runtime/statescript_s2_rt.inc, src/llvm-emit.ts, src/wasm-lm.ts` | quick-lru 5.2x faster (1.67->0.323us), base58-btc 3.5x faster (7.30->2.11us), base64url 3.4x faster (2.36->0.688us, 1.65x vs V8), glob-match 3.2x faster (4.43->1.37us, 1.28x vs V8), ws-frame 2.0x, memcached-proto 2.0x, mqtt-packet 1.8x, rle-codec 1.6x, normalize-path 1.6x, redis-server 1.1x. | `7f42bc2` |
| 35 | **Zero-JSON / Zero-BigInt Direct Linear-Memory Marshaling + .rodata String Cache in wasm-rt.ts** | `src/wasm-rt.ts` | 155/208 corpus ports faster in zero-clang i64 WASM (1.19x mean, 1.58x p90, up to 2.45x on cookie, 2.24x lru-ttl-cache, 2.21x ws-frame, 2.16x rle-codec); 3.01x median / 7.01x mean vs WASM Safe; 36/208 ports within 2x of V8. | `b92fbf9` |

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
- **`brace-expansion`** (`juliangruber/brace-expansion`): Enforces max_expansions DoS cap (prevents exponential memory bomb / CVE-2025-5889); removes Math.random() escape sentinel hacks.
- **`posix-path`** (`browserify/path-browserify`): Compresses 529-line Babel path-browserify into clean ~95-line deterministic segment-stack normalizer.
- **`jwt-lite`** (`auth0/jwt-decode`): Adds constant-time HS256 HMAC signing & verification (crypto.hmacSha256 + crypto.eq) and rejects alg:'none' attacks.
- **`bytes`** (`visionmedia/bytes.js`): Rejects invalid unit suffixes (OG silently parsed '100xyz' as 100B); replaces RegExp with zero-regex linear scanner.
- **`cidr-ip`** (`indutny/node-ip`): Fixes CVE-2023-42282 / CVE-2024-29415: strictly rejects >255 octets & octal leading-zero SSRF bypasses (0177.0.0.1); classifies CGNAT/0.0.0.0/8 as private.
- **`stomp-parser`** (`stomp-js/stompjs`): Enforces max_frame_bytes DoS guard and STOMP 1.2 header escaping/unescaping in zero-regex streaming statechart.
- **`mqtt-packet`** (`mqttjs/mqtt-packet`): Enforces MQTT-2.2.2-1 reserved header flags, rejects QoS=3, bounds Remaining Length against max_packet_bytes.
- **`smtp-server`** (`nodemailer/smtp-server`): Formal statechart enforces RFC 5321 command sequencing, max_recipients & max_message_bytes invariants, and §4.5.2 dot-unstuffing.
- **`json-patch`** (`Starcounter-Jack/JSON-Patch`): Pure atomic copy-on-write execution guarantees original document is untouched on mid-patch failure; blocks __proto__/constructor/prototype tokens.
- **`toml-lite`** (`iarna/iarna-toml`): Compresses 1,200+ SLOC stateful parser into ~155 SLOC with prototype-safe table & key insertion.
- **`sliding-window`** (`animir/node-rate-limiter-flexible`): O(1) memory weighted sliding-window counter with backward clock-jump clamp and formal non-negative invariants.
- **`leaky-bucket`** (`jhurliman/node-rate-limiter`): Enforces strict 0 <= level <= capacity invariant and backward clock-jump protection with exact retry_after_ms.
- **`raft-election`** (`raft-spec/election-safety`): Formally enforces Raft Election Safety invariant (!inState(leader) || votes_received * 2 > cluster_size) and at-most-one-vote-per-term.
- **`dns-wire`** (`mafintosh/dns-packet`): Guards RFC 1035 §4.1.4 compression pointers against infinite-loop DoS (max 16 hops) and validates label lengths <= 63.
- **`glob-match`** (`fitzgen/glob-to-regexp`): Zero-RegExp linear two-pointer segment matcher eliminates dynamic RegExp compilation & catastrophic backtracking (ReDoS).
- **`semver-lite`** (`npm/node-semver`): Zero-RegExp linear parser immune to CVE-2022-25883 ReDoS; enforces strict SemVer 2.0 leading-zero rejection and §11 precedence.
- **`ansi-strip`** (`chalk/strip-ansi`): Zero-RegExp single-pass CSI/OSC scanner with O(1) memchr bailout on plain text (no ReDoS).
- **`content-type`** (`fastify/fast-content-type-parse`): Blocks __proto__/constructor/prototype parameter keys and supports symmetric RFC 7231 quoting formatter.
- **`accepts-negotiate`** (`jshttp/negotiator`): Zero-RegExp linear RFC 7231 Accept quality-value & specificity ranker (immune to header ReDoS).
- **`yaml-lite`** (`nodeca/js-yaml`): Safe-by-default YAML subset parser (zero !!js/function code execution risk, blocks __proto__/constructor pollution).
- **`irc-parser`** (`sigkell/irc-message`): Adds IRCv3.2 tag unescaping (\:, \s, \\, \r, \n) and prototype-safe tag map insertion.
- **`syslog-rfc5424`** (`squeeks/glossy`): Strict PRI 0..191 bounds validation and zero-RegExp linear RFC 5424 header + structured-data parser.
- **`bloom-filter`** (`jasondavies/bloomfilter.js`): Durable JSON-snapshottable Bloom filter with Kirsch-Mitzenmacher double hashing and formal bit/hash invariants.
- **`ring-buffer`** (`janogonzalez/ringbufferjs`): Formally proves 0 <= size <= capacity and 0 <= head < capacity at every transition; emits evicted(old) cleanly instead of throwing on empty.
- **`jsonrpc2`** (`teambition/jsonrpc-lite`): Strict RFC JSON-RPC 2.0 classification rejecting empty batches, mixed request/response fields, and non-2.0 versions in 62 SLOC vs 280+.
- **`forwarded-parse`** (`jshttp/forwarded`): Adds full RFC 7239 Forwarded header parsing with prototype-safe key guards alongside X-Forwarded-For chain extraction.
- **`range-parser`** (`jshttp/range-parser`): Rejects non-digit trailing garbage in byte positions (OG parseInt('10abc',10) silently accepted 10).
- **`etag-gen`** (`jshttp/etag`): Upgrades legacy SHA-1 digest to collision-resistant SHA-256 and adds RFC 7232 §2.3.2 strong/weak ETag matching.
- **`cache-control`** (`tusbar/cache-control`): Zero-RegExp linear scanner (no header ReDoS) + rejects trailing non-digits in duration directives (OG parseInt('60abc') accepted 60).
- **`url-template`** (`bramstein/url-template`): Zero-RegExp RFC 6570 URI Template Level 1-4 expander with strict RFC 3986 percent-encoding (eliminates regex replace callbacks).
- **`ulid-codec`** (`ulid/javascript`): Durable monotonic ULID statechart with formal last_time >= 0 invariant, O(1) charCode Crockford lookup (no string split/reverse), and strict 48-bit overflow rejection.
- **`levenshtein`** (`gustf/js-levenshtein`): Clean O(min(m,n)) space two-row DP with prefix/suffix trimming and normalized similarity score in [0,1].
- **`varint-leb128`** (`chrisdickinson/varint`): Enforces strict max-8-byte continuation bound (blocks unbounded varint DoS) and adds ZigZag signed LEB128 support.
- **`base32-rfc4648`** (`LinusU/base32-encode`): Unifies RFC 4648, RFC 4648-HEX, and Crockford Base32 encode + decode with strict alphabet validation in a single zero-dep module.
- **`luhn-card`** (`h2non/fast-luhn`): Rejects non-digit letters cleanly (OG fast-luhn produced NaN on letters), accepts formatted spaces/hyphens, adds check_digit generator & BIN classifier.
- **`priority-heap`** (`mourner/tinyqueue`): Durable JSON-snapshottable binary min-heap with formal size >= 0 and pushed_total >= popped_total safety invariants.
- **`consistent-hash`** (`3rd-Eden/node-hashring`): Zero-dep durable consistent hash ring with O(log(N*V)) binary search, distinct-replica placement, and formal ring invariants.
- **`trie-router`** (`Yomguithereal/mnemonist`): Flat node-ID table prevents __proto__/constructor key collisions present in plain-object tries and bounds DFS autocomplete output.
- **`redis-server`** (`redis/resp2-spec`): Streaming Sans-I/O RESP2 server supporting 11 commands with prototype-isolated keys, max_keys OOM invariant, and arbitrary TCP chunk fragmentation.
- **`sse-broker`** (`whatwg/sse-broker`): Durable pub/sub SSE topic broker with automatic Last-Event-ID gapless replay and formal history.len <= max_history bounded-memory invariant.
- **`robots-txt`** (`samclarke/robots-parser`): Zero-RegExp linear wildcard matcher immune to catastrophic ReDoS on untrusted robots.txt rules; full RFC 9309 longest-match-wins precedence.
- **`gitignore-match`** (`kaelzhang/node-ignore`): Zero dynamic RegExp compilation (immune to gitignore ReDoS) while supporting negation !, directory-only /, anchored /, and ** globstar.
- **`json-schema-lite`** (`tdegrunt/jsonschema`): Bounded recursion depth (<= 16) prevents stack-exhaustion DoS on cyclic/deeply-nested JSON schemas; zero eval() or dynamic codegen.
- **`expr-eval`** (`silentmatt/expr-eval`): Zero-eval() recursive-descent math parser with explicit depth <= 24 cap, division-by-zero error reporting, and prototype-safe variable lookup.
- **`sql-where-eval`** (`sql-where/predicate-spec`): Zero-RegExp LIKE matcher (no ReDoS on % wildcards), zero eval/SQL-injection risk, prototype-safe column lookups.
- **`basic-auth`** (`jshttp/basic-auth`): Zero-RegExp RFC 7617 Basic Auth parser/formatter with built-in timing-attack-safe verify() via constant-time crypto.eq.
- **`content-disposition`** (`jshttp/content-disposition`): Zero-RegExp RFC 6266 & RFC 5987 parser/formatter with path-traversal basename stripping and prototype-safe parameter map.
- **`mime-lookup`** (`jshttp/mime-types`): Zero-dependency MIME & charset lookup compiled directly into match dispatch without shipping a 200KB mime-db JSON blob.
- **`punycode-lite`** (`mathiasbynens/punycode.js`): Pure RFC 3492 Bootstring codec with strict digit-range & delimiter validation (no deprecated Node punycode module dependency).
- **`slugify-text`** (`simov/slugify`): Zero-RegExp single-pass linear slug generator (eliminates split/reduce + 3 regex passes per call in OG simov/slugify).
- **`crc32-check`** (`SheetJS/js-crc32`): Zero-allocation 16-entry nibble-table IEEE 802.3 CRC-32 with unsigned 32-bit result (eliminates JS signed int32 negative CRC pitfalls).
- **`adler32-check`** (`SheetJS/js-adler32`): Returns canonical unsigned 32-bit RFC 1950 Adler-32 checksum with deferred NMAX modulo-65521 chunking.
- **`utf8-codec`** (`mathiasbynens/utf8.js`): Strict RFC 3629 UTF-8 encoder/decoder rejecting overlong sequences, lone UTF-16 surrogates, and out-of-range > U+10FFFF code points.
- **`diff-myers`** (`kpdecker/jsdiff`): Compresses 1,730-line diff bundle into clean 65-line exact LCS line diff + unified patch renderer.
- **`uuid-rfc4122`** (`uuidjs/uuid`): Zero-RegExp RFC 4122 / RFC 9562 UUID validator, parser, stringifier & deterministic SHA-256 v8 name UUID builder.
- **`color-parse`** (`Qix-/color-string`): Zero-RegExp CSS hex/rgb/rgba color parser & hex formatter with strict [0..255] channel clamping.
- **`human-filesize`** (`avoidwork/filesize.js`): Compresses 237-line UMD filesize formatter into pure zero-RegExp IEC/SI/JEDEC formatter.
- **`escape-html`** (`component/escape-html`): Zero-RegExp single-pass HTML escaper with zero-copy clean-string bailout plus symmetric entity unescaper.
- **`toposort-dag`** (`marcelklehr/toposort`): Returns structured {ok, order, error} on cycles instead of throwing; prefixes keys to prevent __proto__/constructor collisions.
- **`base58-btc`** (`cryptocoinjs/base-x`): Bitcoin/IPFS Base58 encoder/decoder preserving leading 0x00 bytes and returning structured errors on ambiguous chars (0,O,I,l).
- **`ipv6-addr`** (`whitequark/ipaddr.js`): Zero-RegExp RFC 4291/5952 IPv6 parser, longest-zero compressor, expander, and 128-bit CIDR matcher rejecting double '::' & malformed groups.
- **`dotenv-expand`** (`motdotla/dotenv-expand`): Replaces hardcoded 3-level nested substitution regex with balanced-brace linear scanner supporting arbitrary nesting & cycle-safe depth <= 12.
- **`semver-range`** (`npm/node-semver`): Zero-RegExp SemVer 2.0 range engine (^, ~, >=, <=, ||, X-ranges, max_satisfying) completely immune to CVE-2022-25883 range ReDoS.
- **`duration-iso8601`** (`MelleB/tinyduration`): Zero-RegExp single-pass ISO 8601 duration parser & serializer cleanly distinguishing date M (months) vs time M (minutes).
- **`qs-nested`** (`ljharb/qs`): Blocks __proto__/constructor/prototype at every nesting depth and enforces strict max_depth <= 5 & max_params <= 1000 (immune to CVE-2022-24999).
- **`uri-rfc3986`** (`unshiftio/url-parse`): Zero-RegExp RFC 3986 URI parser rejecting embedded CR/LF/TAB control chars and handling bracketed IPv6 hosts safely (immune to CVE-2022-0512).
- **`fresh-http`** (`jshttp/fresh`): Zero-RegExp RFC 7232 HTTP conditional freshness evaluator supporting weak/strong ETag lists and Cache-Control: no-cache.
- **`vary-header`** (`jshttp/vary`): Zero-RegExp RFC 7230 token validator blocks CRLF header injection and returns structured {ok, value, error} instead of throwing.
- **`statuses-http`** (`jshttp/statuses`): Compiles full IANA HTTP status reason phrases & retry/redirect/empty predicates into a zero-alloc LLVM switch i32 jump table.
- **`type-is-mime`** (`jshttp/type-is`): Zero-RegExp RFC 6838 Content-Type matcher supporting shorthands (json/html/urlencoded), wildcards, and +suffix structured syntax.
- **`rle-codec`** (`packbits/rle-spec`): Enforces strict max_bytes decompression-bomb guard on RLE decode and validates even stream lengths.
- **`morse-codec`** (`itu-r/m1677-morse`): Bidirectional ITU-R M.1677 Morse encoder & decoder collapsing consecutive spaces into single '/' word boundaries.
- **`roman-numerals`** (`standard/roman-numerals`): Enforces canonical round-trip validation on decode (rejects non-canonical IIII/IC/VV) with LLVM switch i32 symbol table.
- **`hmac-webhook`** (`stripe/webhook-signature-spec`): Enforces strict timestamp replay-attack window + constant-time crypto.eq HMAC-SHA256 verification compiled natively with zero OpenSSL dependency.
- **`circuit-bulkhead`** (`resilience4j/composite-governor`): Unifies Circuit Breaker + Bulkhead Concurrency Cap + Token Bucket Rate Limiter into one formally verified statechart with 6 simultaneous invariants.
- **`he-entities`** (`mathiasbynens/he`): Zero-RegExp single-pass HTML named + decimal + hex entity decoder/encoder with O(1) clean-text bailout.
- **`timeago-human`** (`hustcc/timeago.js`): Pure integer relative timestamp formatter with zero JS Date/Intl overhead and small-int prehashed string cache.
- **`cidr-merge`** (`silverwind/cidr-tools`): Rejects octal leading-zero octets & >255 inputs while coalescing adjacent IPv4 CIDRs into minimal aligned supernets.
- **`jwk-thumbprint`** (`rfc7638/jwk-thumbprint`): Strict RFC 7638 canonical key ordering for EC/RSA/OKP/oct JWKs with native zero-dep SHA-256.
- **`semver-inc`** (`npm/node-semver`): Zero-RegExp SemVer 2.0 release bumper (major/minor/patch/premajor/preminor/prepatch/prerelease) immune to SemVer ReDoS.
- **`dot-prop`** (`sindresorhus/dot-prop`): Pure immutable dot-path get/has/set supporting escaped '\.' literal dots while blocking __proto__/constructor/prototype at every segment.
- **`pluralize-en`** (`blakeembrey/pluralize`): Replaces 150+ regex pluralization cascade with compiled match tables & linear suffix inflection preserving original casing.
- **`camelcase-conv`** (`sindresorhus/camelcase`): Zero-RegExp single-pass camelCase / PascalCase / snake_case / kebab-case identifier converter.
- **`cron-validate`** (`Airfooox/cron-validator`): Strict 5-field POSIX & 6-field Quartz cron validator with named JAN-DEC/SUN-SAT aliases and field-level error diagnostics.
- **`envfile-codec`** (`bevry/envfile`): Prototype-safe round-trip .env parser & canonical shell-quoted serializer handling export prefixes and inline comments.
- **`link-header`** (`thlorenz/parse-link-header`): Zero-RegExp RFC 8288 Link parser eliminating deprecated url.parse/querystring/xtend deps and blocking prototype-polluting rel/param keys.
- **`cookie-signature`** (`tj/node-cookie-signature`): Wire-compatible HMAC-SHA256 base64 cookie signer & constant-time unsigner; fixes missing-dot slice bug.
- **`parse-duration`** (`jkroso/parse-duration`): Zero-RegExp single-pass compound duration parser supporting grouping separators and arbitrary target unit conversion.
- **`bencode-codec`** (`themasch/node-bencode`): Re-entrant pure BEP-3 Bencode codec fixing OG global-state mutation, rejecting i-0e/i03e, bounding recursion depth (32), and blocking prototype pollution.
- **`netstring-codec`** (`djb/netstrings`): Sans-I/O streaming DJB Netstring statechart with formal buffer-bound invariants, leading-zero rejection, and DoS max_frame_bytes enforcement.
- **`proxy-addr`** (`jshttp/proxy-addr`): Zero-dependency bitwise u32 CIDR & X-Forwarded-For chain resolver eliminating forwarded/ipaddr.js deps and preventing spoofed-hop trust bypass.
- **`negotiate-encoding`** (`jshttp/negotiator`): Zero-RegExp RFC 7231 Accept-Encoding parser & priority ranker with implicit identity fallback.
- **`negotiate-lang`** (`jshttp/negotiator`): Zero-RegExp BCP-47 Accept-Language parser & 3-tier specificity negotiator.
- **`shell-quote`** (`ljharb/shell-quote`): Deterministic single-pass POSIX shell lexer & safe single-quote escaper eliminating OG multi-regex chunker & Math.random sentinel hack (CVE-2021-42740).
- **`ndjson-framer`** (`ndjson/ndjson-spec`): Sans-I/O NDJSON streaming statechart with formal max_line_bytes buffer-bound invariant, CRLF normalization, and malformed JSON fail-closed transitions.
- **`dijkstra-path`** (`tcort/dijkstrajs`): Rejects negative edge weights (prevents infinite loops in OG), avoids O(V log V) sort-on-every-push queue overhead, returns structured { found, cost, path }.
- **`hex-codec`** (`ietf/rfc4648-base16`): Strict RFC 4648 Base16 codec rejecting odd lengths & non-hex digits with constant-time crypto.eq comparison.
- **`totp-rfc6238`** (`ietf/rfc6238-totp`): Constant-work +/-window TOTP-SHA256 verifier using timing-safe crypto.eq with zero OpenSSL/npm dependency.
- **`snowflake-id`** (`twitter-archive/snowflake`): Exact hi32/lo32 64-bit Snowflake bitfield codec with formal worker_id/seq/monotonicity invariants and fail-closed clock_skew rollback protection.
- **`lww-crdt`** (`shapiro/lww-element-set-crdt`): Commutative, associative, idempotent LWW-Element-Set CRDT statechart with deterministic (ts, replica_id) tie-breaking and monotonic invariants.
- **`pretty-ms`** (`sindresorhus/pretty-ms`): Zero-dependency millisecond formatter eliminating parse-ms dep and BigInt allocations while supporting short/verbose/compact/colon modes.
- **`set-cookie-parser`** (`nfriedly/set-cookie-parser`): Zero-RegExp Set-Cookie splitter & parser safely ignoring commas inside Expires dates and blocking prototype-polluting attribute keys.
- **`ini-codec`** (`npm/ini`): Zero-RegExp nested [section.sub] INI parser hardening against CVE-2020-7788 prototype pollution across every section & key segment.
- **`json-canonicalize`** (`erdtman/canonicalize`): Deterministic RFC 8785 JCS serializer with depth limit (32) preventing recursive stack-overflow DoS.
- **`regexparam`** (`lukeed/regexparam`): Zero-RegExp route pattern compiler & injector avoiding dynamic RegExp compilation on untrusted patterns.
- **`decode-uri-safe`** (`sindresorhus/decode-uri-component`): Fixes real upstream replacement-order bug in decode-uri-component@0.4.1 (where %20 corrupts adjacent %21%20/%25%20 when malformed %ZZ is present) with a single-pass O(n) decoder.
- **`parse-headers`** (`kesla/parse-headers`): Skips malformed lines without ':' (OG corrupted keys via slice(0, -1)) and blocks __proto__/constructor/prototype header pollution.
- **`kleur-ansi`** (`lukeed/kleur`): Zero-RegExp ANSI terminal style composer supporting nested reset re-opening without dynamic RegExp objects or closure-binding chains.
- **`merkle-tree`** (`ietf/rfc6962-merkle-tree`): RFC 6962 domain-separated SHA-256 Merkle tree (0:/1: prefixes) preventing second-preimage forgery with O(log N) inclusion proofs and constant-time crypto.eq verification.
- **`cookie-rfc6265`** (`jshttp/cookie`): Zero-RegExp RFC 6265 Cookie parser & Set-Cookie serializer with prototype-pollution blocking and header-injection CRLF/semicolon validation.
- **`media-typer`** (`jshttp/media-typer`): Zero-RegExp RFC 6838 strict media-type validator, parser & formatter using O(1) LLVM switch i32 character dispatch.
- **`glob-to-regexp`** (`fitzgen/glob-to-regexp`): Single-pass extended+globstar glob-to-RegExp translator powered by O(1) LLVM switch i32 character dispatch.
- **`txml-parser`** (`TobiasNickel/tXml`): Pure recursive XML/HTML DOM parser enforcing max_depth=32 DoS bound and blocking prototype-polluting attribute names.
- **`nanoid-gen`** (`ai/nanoid`): Deterministic replayable NanoID & custom-alphabet generator statechart using seeded xorshift64* PRNG with bounded length guard.
- **`csp-parser`** (`helmetjs/content-security-policy-parser`): Zero-RegExp W3C CSP3 directive parser & canonical serializer enforcing first-occurrence-wins and blocking prototype-polluting directive names.
- **`flat-json`** (`hughsk/flat`): Pure recursive JSON flatten/unflatten enforcing max_depth=32 DoS bound and blocking __proto__/constructor/prototype at every path segment.
- **`url-join`** (`jfromaniello/url-join`): Zero-RegExp URL segment joiner preserving protocols, normalizing slashes, and merging repeated '?' queries into '&' without mutating input arrays.
- **`pg-escape`** (`segmentio/pg-escape`): Zero-RegExp, zero-FS-I/O PostgreSQL %I/%L/%s formatter & SQL-injection escaper with compiled reserved-word match table.
- **`fast-deep-equal`** (`epoberezkin/fast-deep-equal`): Order-independent structural deep equality with max_depth=32 stack-overflow DoS bound.
- **`geohash-codec`** (`sunng87/node-geohash`): O(1) LLVM switch i32 Base32 Geohash decoder explicitly rejecting invalid alphabet chars (a/i/l/o) where OG silently returned NaN.
- **`resp3-codec`** (`redis/resp3-spec`): Sans-I/O RESP2/RESP3 streaming parser statechart with max_depth=16, max_bulk_bytes DoS protection, and formal buffer-bound invariants.
- **`vector-clock`** (`mattern/vector-clocks`): Causality-preserving Fidge-Mattern Vector Clock statechart with point-wise lattice merge, 4-way partial-order classifier, and monotonic invariants.
- **`cidr-trie`** (`ietf/rfc4632-lpm-router`): O(32) Longest-Prefix-Match IPv4 routing table statechart using bitwise prefix bucketing with formal route_count >= 0 invariant.
- **`pretty-bytes`** (`sindresorhus/pretty-bytes`): Zero-Intl SI/IEC byte & bit formatter with compiled LLVM switch i32 unit tables and exact 3-sig-fig formatting.
- **`fuzzy-match`** (`myork/fuzzy`): Deterministic single-pass fuzzy subsequence scorer, HTML highlighter & stable ranker with zero temporary char arrays.
- **`deepmerge`** (`TehShrike/deepmerge`): Immutable recursive JSON deep merge blocking __proto__/constructor/prototype at every depth with max_depth=32 DoS bound.
- **`valid-domain`** (`validatorjs/validator.js`): Zero-RegExp RFC 1035/1123 FQDN validator enforcing 253-byte max domain length (missing in OG!) and strict label/TLD/Punycode rules.
- **`parse-author`** (`jonschlinkert/parse-author`): Zero-RegExp single-pass package.json author string parser eliminating author-regex dependency and ReDoS backtracking.
- **`escape-latex`** (`dangmai/escape-latex`): Replaces OG's O(n^2) slice loop across 10 keys with single-pass O(n) LLVM switch i32 char dispatch.
- **`natural-compare`** (`litejs/natural-compare-lite`): Pure natural alphanumeric comparator & sorter avoiding OG's global String.alphabet mutation.
- **`decamelize`** (`sindresorhus/decamelize`): Zero-RegExp single-pass decamelizer eliminating 4 Unicode lookbehind/lookahead regex passes.
- **`title-case`** (`blakeembrey/change-case`): Zero-RegExp AP/Chicago English Title Case formatter eliminating matchAll/Unicode regexes and preserving brand casing and domains.
- **`normalize-path`** (`jonschlinkert/normalize-path`): Zero-RegExp single-pass path normalizer preserving Win32 device namespaces (\\?\) without split/join intermediate arrays.
- **`cbor-lite`** (`ietf/rfc8949-cbor`): Pure RFC 8949 CBOR binary encoder & decoder enforcing max_depth=32 DoS bound, bounds checking, and prototype-safe maps.
- **`msgpack-lite`** (`msgpack/msgpack-spec`): Pure MessagePack binary encoder & decoder with O(1) type_of() dispatch, max_depth=32 DoS bound, and prototype-safe maps.
- **`crc16-modbus`** (`modbus/crc16-spec`): Dual CRC-16/MODBUS (0x4B37) + CRC-16/CCITT-FALSE (0x29B1) compiled to tight unboxed hardware bitwise loops.
- **`xxhash32`** (`Cyan4973/xxHash`): Bit-exact 32-bit unsigned xxHash32 using split 16x16 imul32 avoiding IEEE-754 precision drift across WASM & LLVM Native.
- **`interval-merge`** (`standard/interval-algebra`): Normalizes inverted [hi, lo] intervals, coalesces overlapping/adjacent ranges, computes gaps, and provides O(log N) binary-search point queries.
- **`strip-json-comments`** (`sindresorhus/strip-json-comments`): Zero-RegExp single-pass JSONC single-line & block comment stripper preserving string literals and escaped quotes.
- **`clean-stack`** (`sindresorhus/clean-stack`): Zero-RegExp stack trace cleaner eliminating dynamic RegExp compilation per call & escape-string-regexp dep.
- **`parse-github-url`** (`jonschlinkert/parse-github-url`): Eliminates OG's unbounded global cache memory leak & deprecated url.parse dependency with a pure zero-RegExp GitHub URL parser.
- **`email-validate`** (`manishsaraan/email-validator`): Zero-RegExp linear O(n) RFC 5321/5322 email validator eliminating nested-quantifier regex backtracking via O(1) LLVM switch i32.
- **`parse-data-url`** (`TooTallNate/node-data-uri-to-buffer`): Zero-RegExp RFC 2397 data: URI parser & native C11 Base64/percent decoder.
- **`shunting-yard`** (`dijkstra/shunting-yard`): Zero-RegExp Shunting-Yard infix->RPN compiler & stack evaluator rejecting mismatched parens, unknown tokens, and division by zero.
- **`hkdf-sha256`** (`ietf/rfc5869-hkdf`): Zero-OpenSSL RFC 5869 HKDF-SHA256 Extract+Expand KDF compiled natively with bounded block expansion.
- **`lru-ttl-cache`** (`standard/lru-ttl-cache`): TTL-expiring LRU cache statechart leveraging O(1) CoW durable move-back & shift-push with 4 formal capacity/counter invariants.
- **`state-saga`** (`garcia-molina/sagas-1987`): Formally verified LIFO compensating Saga orchestrator statechart with 4 invariants guaranteeing compensations_run <= steps_completed.
- **`astar-grid`** (`hart-nilsson-raphael/astar-1968`): Optimal 4-way A* grid shortest-path solver with admissible Manhattan heuristic and bounds/obstacle validation.
- **`semver-diff`** (`sindresorhus/semver-diff`): Zero external dependencies (eliminates OG's entire 1,500-SLOC `semver` dep tree); O(N) zero-regex parser.
- **`word-wrap`** (`jonschlinkert/word-wrap`): O(N) linear scanner replacing backtracking RegExp (CVE-2023-26115 ReDoS class).
- **`klona-clone`** (`lukeed/klona`): Uses Wave 8 O(1) type_of(v) NaN-box tag inspection; structurally immune to __proto__ pollution.
- **`parse-srcset`** (`albell/parse-srcset`): Zero-regex WHATWG HTML §4.8.4.2.1 srcset parser eliminating 6 repeated regex allocations & substring copies.
- **`css-specificity`** (`keeganstreet/specificity`): Single-pass O(N) lexical scanner replacing OG's 14 sequential regex rewrite passes.
- **`http-fresh`** (`jshttp/fresh`): Zero-regex RFC 7232/7234 HTTP conditional GET freshness evaluator + integer IMF-fixdate comparison (no Date.parse overhead).
- **`strip-ansi`** (`chalk/strip-ansi`): O(N) zero-regex CSI/OSC/C1 escape stripper with zero-copy fast path for plain text; immune to ansi-regex ReDoS.
- **`etag-http`** (`jshttp/etag`): Pure-Verin RFC 7232 ETag using Wave 9 hardware math.rotl/uadd SHA-1 + Base64(20B) — zero Node crypto dependency.
- **`json-merge-patch`** (`pierreinglebert/json-merge-patch`): Uses Wave 8 O(1) type_of(v); prototype-pollution-proof (__proto__/constructor safe by design).
- **`base64url-codec`** (`brianloveswords/base64url`): Strict RFC 4648 §5 alphabet validator rejecting malformed +/=/len%4==1 tokens before decode.
- **`http-forwarded`** (`jshttp/forwarded`): Single reverse-pass X-Forwarded-For parser matching jshttp/forwarded@0.2.0.
- **`http-vary`** (`jshttp/vary`): Zero-regex RFC 7230 token validator + O(1) hash-set deduplication replacing O(N^2) indexOf scans.
- **`encode-url`** (`pillarjs/encodeurl`): Zero-regex single-pass URL percent-encoder with zero-copy fast path for clean URLs; parity with pillarjs/encodeurl@2.0.0.
- **`parse-url-fast`** (`pillarjs/parseurl`): Zero-dependency single-pass URL pathname/search/query splitter (eliminates deprecated node:url.parse fallback).
- **`mime-type-is`** (`jshttp/type-is`): Zero-dependency MIME wildcard & +suffix matcher (eliminates media-typer + mime-types + mime-db).
- **`escape-string-regexp`** (`sindresorhus/escape-string-regexp`): Wave 7 O(1) LLVM switch jump table with zero-copy fast path replacing 2 global regex passes.
- **`indent-string`** (`sindresorhus/indent-string`): Zero-regex O(N) indenter fixing OG's `$` replacement-pattern expansion quirk.
- **`strip-indent`** (`sindresorhus/strip-indent`): Zero-regex O(N) stripIndent + dedent (eliminates dynamic `new RegExp` allocation on every call).
- **`humanize-url`** (`sindresorhus/humanize-url`): Zero-dependency single-pass URL humanizer (eliminates OG's `normalize-url` + WHATWG `new URL()` overhead).
- **`parse-ms`** (`sindresorhus/parse-ms`): Exact nanosecond-precision sub-millisecond & negative duration decomposition with zero FP ULP drift.
- **`hpack-int`** (`indutny/hpack.js`): Bounded 8-byte continuation loop preventing DoS integer overflow on crafted HPACK streams.
- **`sql-tokenizer`** (`taozhi8833998/node-sql-parser`): Zero-regex single-pass O(N) SQL-92 lexer handling '' string escapes, -- & /* */ comments, multi-char ops.
- **`fixed-window-limiter`** (`animir/node-rate-limiter-flexible`): Explicit open/throttled statechart with formal invariants (0 <= count <= max_requests) and automatic window rollover.
- **`trie-autocomplete`** (`joshjung/trie-search`): O(1) pre-ranked prefix index with deterministic frequency + lexicographic tie-breaking and formal invariants.
- **`cron-human`** (`bradymholt/cRonstrue`): Zero-regex 5-field POSIX + @macro cron humanizer with Wave 7 O(1) switch dispatch for DOW/months.
- **`counting-bloom`** (`Callidon/bloom-filters`): Wave 9 hardware math.imul + math.rotl double-hashing with 4-bit saturated counters & safe deletion.
- **`soundex-en`** (`words/soundex-code`): Wave 7 O(1) LLVM switch jump table for American Soundex with NARA H/W coalescing rules.
- **`markdown-toc`** (`jonschlinkert/markdown-toc`): Zero-regex GFM heading extractor skipping fenced code blocks with duplicate anchor disambiguation (-1, -2).
- **`dns-name-codec`** (`mafintosh/dns-packet`): Strict 16-hop anti-loop guard defeating CVE-style circular DNS compression pointer DoS attacks.
- **`hamming-ecc`** (`isaacs/hamming-distance`): Full 16-nibble x 8-bit single-error correction + 2-bit SECDED error detection verified exhaustively.
- **`murmurhash3-32`** (`jensyt/imurmurhash-js`): Wave 9 hardware math.imul / math.rotl / math.uadd — compiles to native imul+rol+add with bit-exact x86_32 MurmurHash3 parity.
- **`fnv1a-hash`** (`sindresorhus/fnv1a`): Wave 9 hardware 32-bit math.imul FNV-1a prime multiplication (zero IEEE-754 precision loss).
- **`jaro-winkler`** (`jordanthomas/jaro-winkler`): Exact Winkler prefix-weighted similarity matching classic MARTHA/MARHTA and DIXON/DICKSONX benchmarks.
- **`kmp-search`** (`trekhleb/javascript-algorithms`): Strict O(N+M) KMP LPS failure-table substring matcher with overlapping-match support.
- **`crc8-smbus`** (`alexgorbatchev/node-crc`): Verified standard check vectors: SMBus 0x07 ('123456789'->0xF4) and Dallas/Maxim 1-Wire 0x8C (->0xA1).
- **`py-humanize-ordinal`** (`python-humanize/humanize`): Exact Python 3.14 parity on teen ordinals (11th-13th, 111th-113th), negative values, and thousands grouping.
- **`py-fnmatch-glob`** (`python/cpython (Lib/fnmatch.py)`): Zero-regex ReDoS-proof shell wildcard & char-class matcher with exact CPython fnmatchcase parity.
- **`py-textwrap-dedent`** (`python/cpython (Lib/textwrap.py)`): Exact common-margin computation for mixed tabs/spaces and whitespace-only line normalization.
- **`py-shlex-split`** (`python/cpython (Lib/shlex.py)`): Exact POSIX quote concatenation, double-quote escape rules, and single-quote literal preservation.
- **`go-backoff-exp`** (`cenkalti/backoff`): Exact IEEE-754 exponential cap arithmetic matching Go cenkalti/backoff without overflow.
- **`go-filepath-clean`** (`golang/go (src/path/path.go)`): Exact Go path.Clean rooted vs relative dot-dot traversal semantics.
- **`go-strconv-atoi`** (`golang/go (src/strconv/atoi.go)`): Exact Go 1.13+ underscore separator validation (rejecting leading/trailing/double underscores) and 0x/0b/0o auto-base parsing.
- **`go-net-ip4`** (`golang/go (src/net/netip)`): Rejects octal leading-zero IPv4 SSRF bypasses (CVE-2021-29923) identically to Go net/netip.ParseAddr.
- **`rs-percent-encode`** (`servo/rust-url (percent-encoding)`): Strict RFC 3986 unreserved set with uppercase hex encoding and safe invalid-% passthrough.
- **`rs-zigzag-varint`** (`tokio-rs/prost`): Exact Protobuf ZigZag + unsigned LEB128 roundtrip across signed 32-bit integers.
- **`rs-aho-find`** (`BurntSushi/aho-corasick`): Zero-allocation leftmost-first multi-keyword scanner with O(N) single-pass byte dispatch.
- **`rs-crc32c-castagnoli`** (`zowens/crc32c`): Bit-exact RFC 3720 / iSCSI Castagnoli CRC-32C check value (0xE3069283 on '123456789').
- **`c-jsmn-tokens`** (`zserge/jsmn`): Zero-allocation single-pass JSON tokenizer with memory-safe bounds checks and balanced depth verification.
- **`c-utf8-dfa`** (`bjoern/utf8-dfa`): Rejects overlong encodings (C0 AF), UTF-16 surrogates (ED A0 80), >U+10FFFF (F4 90 80 80), and truncated multibyte sequences.
- **`c-siphash24`** (`veorq/SipHash`): Bit-exact HalfSipHash-2-4 keyed PRF across 0..43B inputs matching reference C veorq/SipHash.
- **`c-pico-status`** (`h2o/picohttpparser`): Rejects bare CR/LF request-smuggling vectors and NUL bytes with memory-safe bounds checking.
- **`scxml-order-machine`** (`w3c/scxml-checkout-ref`): Enforces compile-time & BFS-verified safety invariant !(in(shipped) && !paid), deterministic FIFO internal raise queue, and automatic deep history restoration without manual state-string switching.
- **`tcp-flags-bitset`** (`ietf/rfc9293-tcp-flags`): Eliminates hand-rolled bit-shift masks with named packed bitset TcpFlags : u8 (auto-masked width, zero heap allocation, hardware bitfield ops, and Z3/Lean/TLA+ formal bitvector semantics).
