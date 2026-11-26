# Changelog

All notable changes to **StateScript** will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- Initial project repository (`visionik/statescript`) and v0.1 architectural foundation.
- `README.md` introducing StateScript's vision, core examples, and documentation index.
- `docs/language-spec.md` defining the v0.1 syntax, EBNF grammar, unified `|` pipes, `<<<tag ... tag>>>` raw blocks, scoped durable `input`/`var` state, `transact` & `sandbox`, `defer`/`errdefer`, `?` propagation, `within` budgets, Erlang/OTP `restart`/`migrate`, and unified `grammar` (`abnf` + `ebnf`).
- `docs/architecture.md` specifying the 3-layer WASM/WIT architecture, universal `init`/`step`/`migrate` durable ABI, opaque host handles, `pty` and `crypto` capabilities, BEAM-style WASM fuel preemption, TS/JS binding generation, future C11/LLVM/vLLM-CFG targets, and implementation milestones.
- `docs/protocols.md` detailing Sans-I/O protocol support (`accept`/`emits`), binary `frame` codecs, unified `grammar` (`abnf` + `ebnf`) streaming parsers, exhaustiveness, `postpone`, virtual `every`/`after` timers, `invariant` checks, and deterministic simulation testing.
- `docs/security.md` specifying the security, sandboxing, and governance model—combining WASM OCap attenuation, signed snapshots, SSRF-safe egress, capability manifests, and Duran-inspired tamper-evident hash-chained journals, authority/sign-off policies, actionable refusals, rule strength gradation, fencing-token reservations, and effect idempotency keys.
- `docs/platform.md` specifying Flow-Based Programming (`flow` + 8 semantic edge verbs), error-tolerant AST & `statescript lsp`, zero-instrumentation OpenTelemetry tracing, sticky OpenFeature/Accretive `flags`, inline `test` blocks with virtual clocks, and executable `statescript doc`.
- `docs/stdlib-and-interop.md` specifying the `camelCase` default convention, Tier 1 (Pure) & Tier 2 (Capability) System Library, uniform `.stream`/`.batch`/`.tap` dot-modifier hierarchy, zero-copy `stream` I/O architecture, zero-keyword `: Source`/`: Transform`/`: Sink`/`: Codec` machine contracts, and content-hash-pinned `extern capability` / `wasm` / `mcp` / `openapi` / `graphql` interop.
- `examples/` directory with 6 StateScript examples (`01-hello.st` through `06-durable-approval.st`).
- Working zero-dependency v0.1 TypeScript compiler spike on Node 22+:
  - `src/lexer.ts`, `src/ast.ts`, `src/parser.ts` supporting `use`, `input`, `var`, `state`/`final state`, `entry`/`exit`, `on`/`after`/`every`, `->`, `<<<tag ... tag>>>` (raw & `$` interpolated, inline & auto-dedented multi-line), `` $`...` `` argv-safe shell literals, and unified `|` pipelines with `.field` implicit subject.
  - `src/checker.ts` with static target/arity validation, trap-state & unreachable-state detection, capability checks, and embedded capability manifest generation.
  - `src/wasm-emit.ts` direct binary WebAssembly encoder (`\0asm` v1) emitting `br_table` state dispatch, WASM loop lowering for `where`/`map`/`sort`/`tally`/`for`, fuel ticks, UTF-8 string pool data section, and custom `"statescript.manifest"` section.
  - `src/host.ts` WASM host kernel with opaque handles, `pty`/`fs`/`sh` capabilities, pause/resume JSON snapshots across fresh WASM instances, Duran-style actionable refusals, and tamper-evident SHA-256 hash-chained journal (`verifyJournal`).
  - `src/diagram.ts` Mermaid `stateDiagram-v2` generator, `src/cli.ts` (`run`, `check`, `compile`, `inspect`, `diagram`, `sim`, `flow`, `lsp`), and `test/spike.test.ts` + `test/protocols-flow-lsp.test.ts` (13/13 passing).
  - `src/codec.ts` streaming binary `frame` codec (`u4`, `u8`, `u16be`/`le`, `u32be`/`le`, `bytes[len]`, `max_bytes`) and unified streaming Parser IR supporting both RFC 5234 `abnf` and PEG-style `ebnf` (usable in protocols and `| parse(...)` pipes).
  - Protocol runtime features: `protocol` & `machine` blocks, `accept`/`emits` exhaustiveness checking, `emit`, `postpone` FIFO replay on state transitions, WASM-compiled `check_invariants()`, opaque `secret` handles, and constant-time `crypto.eq` / `crypto.hmac_sha256`.
  - `src/sim.ts` seeded deterministic simulation tester (`statescript sim`) checking invariants and hash-chained journals across trajectories.
  - `src/flow.ts` multi-machine FBP scheduler with semantic edge verbs (`feeds`, `informs`, `gates`, `cancels`, `triggers`, `supervises`, `compensates`, `exchanges`), gate-deadlock & `informs`-backpressure static checks, and styled Mermaid `flowchart LR` generation.
  - `src/lsp.ts` zero-dependency JSON-RPC 2.0 Language Server (`statescript lsp`) with live diagnostics, context-aware completions, hover, go-to-definition, rename, and CodeLens.
  - `src/otel.ts` zero-instrumentation OpenTelemetry trace/span/metric collector persisting `traceId`/`parentSpanId` across durable pauses and automatically scrubbing `sealed var` / `secret` attributes.
  - Sticky OpenFeature / Accretive `flags` capability (`flags.bool`, `flags.str`, `flags.int`, `flags.live`) pinning per-run values into snapshots, journaling `flag_exposure` entries, plus `checkFlagHygiene()` for `banked`/`dilutive` checks.
  - `src/test-runner.ts` inline `test "..." { ... }` blocks with virtual clock (`run.advance`), capability mocks, and `statescript test --doc` doctests (stripped from production `.wasm`).
  - `src/docgen.ts` `///` doc comment support + `statescript doc` generating Markdown with Mermaid diagrams, capability manifests, and RFC-style ASCII bit-layout diagrams for `frame` structs.
  - `src/stream.ts` pull-based streaming I/O engine with uniform dot-modifiers (`fs.read.stream`, `fs.write.stream`, `fs.read.batch`, `pty.write.stream`, `crypto.sha256.tap`), early `take(n)` fd-closing backpressure, `stream.lines`, `stream.chunks`, `stream.gzip`/`gunzip`, Tokio-style `stream.decode`/`encode` binary framing, `stream.parse`, `stream.batch`, `stream.ndjson`, and zero-keyword user-defined `: Source`/`: Transform`/`: Sink`/`: Codec` machines compiled to embedded `.wasm`.
  - `src/verify.ts` exhaustive bounded BFS model checker (`statescript verify`) over compiled `.wasm` verifying safety (`invariant` + `ensure`) and liveness (`eventually`, catching both livelock cycles and violating terminal states) with shortest counterexample traces, plus Z3 SMT-LIB2 exporter (`--emit-smt`).
  - `src/formal-emit.ts` 1:1 Lean 4 (`--emit-lean`) and TLA+ (`--emit-tla`) formal model exporters directly from StateScript AST/IR.
  - Pattern matching (`match` expression & statement with literals, ranges, `|` or-patterns, bindings + `when` guards, structural record destructuring, `_` wildcard, and `->` state transitions), bounded ranges (`0..n`, `0..=n`), pull-based early-stopping `takeWhile(pred)` / `find(pred)` pipe verbs, and durable `repeat` loop sugar in both block form (`repeat { ... } until ... after ... backoff ... cap ... jitter ... max ... else { ... }`) and state-level form with order-independent clauses, auto-promoted cross-boundary durable vars, anti-storm hash-derived jitter (reproducible under `seed`), and state parameter defaults.
  - `src/tcp-server.ts` zero-dependency raw TCP host adapter (`statescript serve <file.st> --port 8080 [--snapshot store.json]`) supporting both single-protocol servers (`serveTcpWasm`) and multi-client Flow-backed actor servers (`serveTcpFlow`) with singleton shared actors, `connId`-addressed replies / broadcasts, `informs` observers, and durable snapshot persistence across restarts.
  - Native WASM `fn` helper functions (with local frame isolation, recursion, default params, and `return`), cycle-safe module imports (`src/modules.ts`: `use ./lib/http`, `use acp/client`, optional `as alias`), and high-throughput `WebAssembly.Module` caching + `createLiveMachine()` fast path in `src/host.ts`.
  - Runnable examples `examples/07-release-flow.st` through `examples/13-actor-http-server.st` + `examples/lib/http.st` (`44/44` tests passing).

### Changed
- Disambiguated `in` keyword overloading across the spec: `input` for machine startup parameters, `cd "dir" { }` for scoped working directory, `accept` / `emits` for protocol event contracts, reserving `in` strictly for `for x in list`.
- Unified protocol and log grammars under `grammar Name : abnf|ebnf <<<...>>>` sharing one internal streaming Parser IR.
