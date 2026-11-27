# StateScript v0.2 Autonomous Sprint Journal

**Branch:** `feat/v0.2-autonomous-sprint` (branched from `main` at `c69d2ff`)  
**Started:** 2026-11-26 09:30 UTC  
**Baseline:** 44/44 tests passing, zero npm dependencies, Node v22.23.5

---

## Goals for This Sprint
1. **Track 2 — Best-in-Class Zero-Dep System Library:**
   - `use web`: SSRF-safe HTTP client (`web.get`, `web.post`, `web.put`, `web.delete`, `web.request`, `web.get.stream`) via persistent `worker_threads` + `SharedArrayBuffer` / `Atomics.wait` bridge (keeps WASM synchronous, sub-millisecond dispatch, private IP blocklist + optional allowlist).
   - `use sql`: Durable SQLite via Node 22's native `node:sqlite` `DatabaseSync` (`sql.query`, `sql.exec`, `sql.one`, parameterized queries).
   - `use kv`: Key-value store (`kv.get`, `kv.set`, `kv.del`, `kv.has`, `kv.keys`, `kv.incr`), backed by in-memory map or SQLite persistence.
   - `use fs` additions: `fs.glob`, `fs.exists`, `fs.mkdir`, `fs.remove`, `fs.stat`, `fs.append`.
   - `use git`: Structured read/write helpers (`git.status`, `git.diff`, `git.log`, `git.branch`, `git.sha`).
   - `use clock` & `use rand`: Seeded-deterministic `clock.now`, `clock.iso`, `rand.int`, `rand.float`, `rand.uuid` (reproducible under `{ seed }` / virtual clock!).
   - Pure Tier-1 stdlib: `json.encode`, `json.decode`, `data.csv`, `data.ndjson`, `crypto.sha256`, `crypto.base64Encode`, `crypto.base64Decode`.
2. **Track 1 — `use acp/client` + Stdio JSON-RPC Subprocess Bridge:**
   - `use proc`: Managed subprocess / stdio JSON-RPC capability (`proc.spawn`, `proc.send`, `proc.recv`, `proc.close`).
   - `src/stdio-bridge.ts`: Drives any Sans-I/O NDJSON/JSON-RPC StateScript `protocol` against a real child process over stdin/stdout (just like `tcp-server.ts` drives raw TCP!).
   - `packages/acp/client.st`: Real Agent Client Protocol (`initialize`, `session/new`, `session/prompt`, streaming `session/update`, permission sign-offs, cancellation) usable via `use acp/client` + verified with `statescript verify` and end-to-end live mock ACP agent subprocess test!
3. **Track 3 — Safety & Durability Primitives:**
   - `transact { ... }` (commit on normal exit, automatic rollback of durable state + filesystem snapshot on error/`rollback`)
   - `sandbox { ... }` (copy-on-write / isolated dry-run, discards by default unless `commit` executes)
   - `defer { ... }` and `errdefer { ... }` (LIFO scope-exit cleanup; `errdefer` fires only on error/rollback for Saga compensation)
   - `within { fuel, time, calls } { ... }` (scoped host-enforced resource budgets)
   - `?` postfix error propagation operator
   - `migrate from vN { ... }` (live snapshot schema upgrade executed via `migrateMachine()`)
4. **Track 4 — Packaging, CLI & Interop:**
   - `package.json` `bin` entry + `statescript bindgen <file.st|file.wasm> [-o out.ts]` generating strongly typed TypeScript host wrappers (`init`, `step`, typed events/inputs/states/outputs).
5. **Ergonomics, Agent Efficiency & Performance:**
   - Optional chaining `?.`, record spread `{ ...base, key: val }`, negative list indexing `xs[-1]`, rich pipe verbs (`select`, `group`, `flat`, `sum`, `min`, `max`, `any`, `all`, `reduce`, `dropWhile`, `chunk`, `zip`, `reverse`).
   - Pretty compiler diagnostics with source line + caret pointer.
   - Performance tuning (compiled grammar cache, fast path optimizations) + reproducible benchmark suite (`statescript bench` / `scripts/bench.ts`).
   - Updated Nova syntax highlighting (`StateScript.xml`), `README.md`, `CHANGELOG.md`, `docs/`.

---

## Decision & Progress Log
*(Appended incrementally as each milestone lands and passes tests.)*

### Milestone 1 — Track 2: Zero-Dep System Library (`src/stdlib.ts` + `src/host.ts`)
- **What:** Added SSRF-safe `use web` (`get`, `post`, `put`, `patch`, `delete`, `request`, `get.stream`), native `node:sqlite` `use sql` (`exec`, `query`, `one`) & persistent/in-memory `use kv` (`get`, `set`, `del`, `has`, `keys`, `incr`), expanded `use fs` (`glob`, `exists`, `stat`, `mkdir`, `remove`, `append`), structured `use git` (`status`, `diff`, `log`, `branch`, `sha`), seeded-deterministic `use clock` & `use rand` (`int`, `float`, `uuid`), and Tier-1 pure `json`, `data.csv`, `data.ndjson`, `math`, and `crypto.base64Encode`/`base64Decode`.
- **Why:** Makes StateScript immediately useful for real everyday scripts, webhooks, and persistent services with zero npm dependencies. Using a persistent `worker_threads` + `SharedArrayBuffer` + `Atomics.wait` bridge keeps WASM calls synchronous while using Node's real `fetch` and enforcing private-IP/metadata SSRF blocking by default.
- **Note:** When testing `use web` against a local test HTTP server, the test server runs in an independent `Worker` thread so `Atomics.wait` on the main thread doesn't block its own test server.

### Milestone 2 — Track 1: `use acp/client` + Stdio JSON-RPC Bridge (`packages/acp/client.st`, `src/stdio-bridge.ts`)
- **What:** Built `packages/acp/client.st` (full JSON-RPC 2.0 ACP helpers + Sans-I/O `protocol AcpClient` statechart covering `initialize` → `session/new` → `session/prompt` → streaming `session/update` → `session/request_permission` → `promptDone`), `src/stdio-bridge.ts` (`runStdioProtocol` driving compiled `.wasm` protocols over real child process stdin/stdout pipes), `examples/14-acp-client.st`, and live end-to-end tests in `test/acp-client.test.ts`.
- **Also:** Switched `node:sqlite` loading in `src/stdlib.ts` to lazy `createRequire` so non-SQLite scripts/tests run without Node 22's SQLite experimental warning.
- **Why:** Dogfoods `use pkg/sub` package imports, native `fn`, `match`, `postpone`, `invariant`, and `verifyWasm` on a real AI agent protocol.

### Milestone 3 — Track 3: Safety & Durability Primitives (`transact`, `sandbox`, `defer`/`errdefer`, `within`, `?`, `migrate from vN`)
- **What:** Implemented full parser, checker, WASM codegen, and host runtime support for:
  - `transact { ... }` (commit by default; rolls back durable vars AND filesystem writes/edits/appends/deletes on `rollback` or failing `?`)
  - `sandbox { ... }` (discards durable state + filesystem changes by default unless `commit` executes)
  - `defer` and `errdefer` (LIFO scope-exit cleanup with per-statement armed flags so unreached defers after an early error never run — full Saga compensation!)
  - Postfix `?` error propagation operator (coexists unambiguously with ternary `cond ? a : b`)
  - `within { fuel, calls, time } { ... }` monotonic host-enforced resource budgets
  - `version vN` + `migrate from vN { ... }` compiled into WASM export `migrate_state(idx)` + host `migrateMachine()` with hash-chained journal audit entries.
- **Why:** Completes StateScript's signature durable-workflow safety guarantees directly inside compiled `.wasm`.

### Milestone 4 — Track 4: Typed TypeScript Bindgen (`src/bindgen.ts` + `statescript bindgen`)
- **What:** Added `generateTypeScriptBindings()` (`src/bindgen.ts`) and `statescript bindgen <file.st|file.wasm> [-o out.ts] [--name Name] [--inline]` generating Node 22 native TypeScript (`erasableSyntaxOnly`) wrappers with typed `State`, `Event`, `EmitPort`, `Inputs`, `Vars`, `Capabilities`, and `init`/`step`/`createLive`/`migrate` helpers directly from the embedded `.wasm` manifest.
- **Verified:** End-to-end test dynamically imports and executes the generated `.ts` wrapper against `examples/11-verified-deploy.st`.

### Milestone 5 — Comfortable Syntax, Agent Efficiency & Pretty Diagnostics
- **What:**
  - Optional chaining `?.` (`user?.profile?.name ?? "anon"`)
  - Record spread `{ ...base, key: val }`, list spread `[...xs, 4]`, and string-keyed record literals (`{ "Content-Type": "application/json" }`)
  - Negative list and string indexing (`xs[-1]`, `"hello"[-1]`)
  - Rich agent-efficiency pipe verbs: `select(...)`, `group(key)`, `any(pred)`, `all(pred)`, `dropWhile(pred)` (all compiled directly into WASM loops with `.field` implicit subject), plus `sum`, `min`, `max`, `flat`, `chunk`, `reverse`, `keys`, `values`, `entries`, and `.replace(old, new)`.
  - Pretty source-line + caret (`^`) diagnostic snippets in `CompileError`.
- **Why:** Dramatically reduces token count and friction for both humans and coding agents transforming API/log/JSON data.

### Milestone 6 — Hot-Path Performance Optimizations, Benchmarks & Polish
- **What:**
  - Cached static WASM linear-memory string-pool decodes in `src/host.ts` (`memStrCache` + reused `Uint8Array` view) so var names, property keys, string literals, and host call names decode once instead of allocating a `Uint8Array` + `TextDecoder.decode()` per call.
  - Replaced `input.slice(...)` allocations with zero-alloc `input.startsWith(val, pos)` for case-sensitive literals in `src/codec.ts` (`parseWithGrammar`).
  - Added reproducible benchmark suite `scripts/bench.ts` (`npm run bench`).
  - Updated `package.json` (`0.2.0-alpha.1`), Nova syntax highlighting (`editors/nova/StateScript.novaextension/Syntaxes/StateScript.xml` with `version`, `?.`, `...`), `README.md`, and `CHANGELOG.md`.
- **Live Benchmark Results (Node v22.23.5, single core, zero dependencies):**
  - **LiveMachine raw WASM steps:** **379,256 steps/sec** (`20,000` steps in `52.7ms` — **~6× faster** than before string-pool caching!)
  - **200-row WASM pipeline (`map` + `where` + `select` + `sort` + `take`):** **852 runs/sec** (`1.17ms/run`)
  - **HTTP/1.1 TCP stateless `/ping` (`HttpConn` WASM + RFC 5234 ABNF):** **4,156 req/s**
  - **HTTP/1.1 3-Actor Flow `/hits` (`HttpConn` → `AppStore` → `Metrics` + `invariant`):** **4,357 req/s**
- **Test Status:** **57/57 passing** across 11 test suites (`4.4s`).

---

## Morning Review & Batched Requests / Decisions for Approval
1. **Merge branch `feat/v0.2-autonomous-sprint` into `main`?** All commits are clean, self-contained, and verified (`57/57` passing, zero npm deps). Review with `git log main..feat/v0.2-autonomous-sprint --stat` or open a GitHub PR.
2. **Install global `statescript` CLI locally?** Run `npm link` inside `/home/visionik/projects/statescript` (requires your approval if you want it on global `PATH`) so you can run `statescript run`, `statescript serve`, `statescript verify`, and `statescript bindgen` from any directory.
3. **Reload Panic Nova extension on MacBook?** Pull this branch if you want the updated `StateScript.xml` highlighting for `version`, `?.`, `...`, `as`, `until`, `repeat`, `backoff`, `cap`, `jitter`, `max`.
4. **Next big milestone ideas (pick when ready):**
   - **A. Native Rust / Wasmtime production host** (to jump TCP HTTP/actor throughput from ~4k req/s on Node to ~100k+ req/s with true multi-core threading).
   - **B. Real-world ACP CLI harness** (`statescript acp --agent <cmd>`) wired directly to Claude Code / Codex / Gemini CLI / Goose over stdio using `packages/acp/client.st`.
   - **C. VS Code extension + Tree-sitter grammar** (alongside the Panic Nova extension and existing `statescript lsp`).

---

## TODO / Backlog

- [ ] **Standardize `match target` on `=>` (Option 1 — reserve `->` strictly for state transitions):**
  - Remove the `->` arm alias in `match target` (`src/parser.ts`), keeping `=>` as the sole arm separator across all `match` value/block arms so **`->` always means a state transition** and **`=>` always means a match arm**.
  - Emit a clear parser error with a fix hint if someone writes `->` for a value/block arm in `match target` (`"Use '=>' for match arms; '->' is reserved for state transitions"`).
  - Update `test/v06-target-and-wasm.test.ts`, `docs/v0.6-targets-and-inline-wasm.md`, and `docs/statescript-intro.md` to use `=>` in `match target`.

- [ ] **v0.7 Architecture Decision — Single C11 Runtime (`statescript_rt.c` + `statescript_s2_rt.inc`) + 64-bit NaN-boxed `SsVal` (`i64`) in `src/wasm-emit.ts`:**
  - **Decision:** Use the single zero-dependency C11 runtime compiled to **both** native targets (via Clang ThinLTO) **and** precompiled `runtime/statescript_rt.wasm` (`206 KB`, built via `scripts/build-wasm-rt.sh`) instead of hand-writing a separate pure-WASM stdlib/crypto runtime or duplicating runtime logic in TypeScript (`host.ts` / `s2-stdlib.ts`).
  - **Proven baseline (208/208 corpus ports, commit `9877620`):** Precompiled `statescript_rt.wasm` delivers **2.51× median / 3.48× mean / 56.9× peak** speedup over JS-host WASM (`13/208` beating V8 outright, `91/208` within 5× of V8, `7.6 KB` avg user `.wasm`), while LLVM Native beats V8 on **145/208** libraries (`1.66×` median in `raw`, `343 ms` warm ThinLTO build).
  - **Completed (`src/wasm-rt-emit.ts` + CLI `--target wasm-rt`, verified 208/208 corpus ports):** Zero-dependency pure-TypeScript `i64` NaN-boxed `SsVal` WASM binary emitter (`emitWasmRt`) compiles `.st → ~7.6 KB .wasm` in ~3–5 ms with **ZERO `clang`/`wasm-ld`**, importing `memory` + `ss_*` directly from `runtime/statescript_rt.wasm` — delivering **2.49× median / 3.11× mean / 19.52× peak** speedup over JS-host WASM Fast (**99% of clang `-O3`'s 2.51× median**, `182/208` faster than Old WASM Fast, `7/208` beating V8 outright, `79/208` within 5× of V8).
  - **Next step (v0.7 cleanup):** Retire legacy 32-bit JS handle-table runtime (`wasm-emit.ts` + duplicated JS pure-runtime code in `host.ts` / `s2-stdlib.ts`) once `emitWasmRt` + `createWasmRtMachine` becomes the default `--target wasm` path.
  - **Resulting end-state:**
    - End users get **~5 ms, zero-toolchain** `.st → ~5 KB .wasm` compilation (browser, edge, Node, Wasmtime) importing `memory` and `ss_*` directly from shipped `runtime/statescript_rt.wasm` (zero inner-loop JS crossings; JS imports only for real I/O capabilities `fs`/`web`/`sh`/`sql`/`clock`/`rand`/`regex`).
    - Release builds with `clang` get **343 ms cached ThinLTO** native binaries (full CPU ISA / AVX / AES-NI) or optional single-file dead-stripped `.wasm`.
    - Deletes ~3,000+ lines of duplicated JS pure-runtime code in `host.ts` / `s2-stdlib.ts` with 100% bit-for-bit parity between WASM and Native forever.
