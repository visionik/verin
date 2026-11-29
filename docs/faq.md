# Frequently Asked Questions (FAQ)

Plain-English, evidence-backed answers to the questions engineers, skeptics, and technical leaders ask most often about Verin.

---

## Questions from Engineers & Skeptics

### Is Verin object-oriented?

If "object-oriented" means Java/C++ class inheritance hierarchies (`class Dog extends Animal`), then **no**. Verin intentionally omits class inheritance and mutable public fields.

If "object-oriented" means the original definition coined by **Alan Kay** (creator of Smalltalk), then **yes, closely**:

> "OOP to me means only messaging, local retention and protection and hiding of state-process, and extreme late-binding of all things."
> (Alan Kay, email to Stefan Ram, July 23, 2003)

In Verin, every `machine` is a self-contained stateful actor built around those core ideas:

- **Local retention, protection, and hiding of state-process:** A machine's durable `var` fields are strictly private and cannot be mutated from outside. Callers inspect derived state only through pure, read-only `view` queries (`view total: int = ...`), which the compiler statically prevents from mutating state.
- **Messaging:** All interaction crosses explicit message boundaries via `accepts`, `on event(args)`, `emits`, and `flow` wiring (`feeds`, `exchanges`, `informs`). Because every machine has an explicit statechart lifecycle, illegal messages for the current state are automatically refused without writing a manual "State Design Pattern".
- **Reuse and polymorphism without fragile inheritance:** Instead of `extends`, Verin composes behavior using hierarchical sub-machines (`run Child(...)`), compile-time `trait` composition (`has Cancellable, Auditable`), and behavioral `contract` interfaces (`machine Stripe : PaymentGateway`).

**Where Verin intentionally differs from Kay's third pillar:** Unlike Smalltalk or Lisp's "extreme late-binding of all things", Verin binds `contract`s, capability manifests, and state graphs statically at compile time. That tradeoff is deliberate: static boundaries allow `verifyWasm` to explore reachable states, allow Lean 4 / TLA+ / Z3 exports to model the system cleanly, and allow LLVM Full-LTO to compile machines into compact native code. You still get clean polymorphism by swapping any machine that satisfies a `contract` when wiring a `flow`.

```verin
// Behavioral interface (polymorphism without class inheritance)
contract PaymentGateway {
  accepts charge(amount: int)
  emits   charged(txId: str), failed(reason: str)
  view    healthy: bool
}

// Self-contained machine: private state, read-only views, message-only API
machine Cart {
  var items = []                     // Private durable state (cannot be mutated externally)
  view count: int = items.len        // Pure read-only view for callers & invariants

  state open {
    on add(price: int) { items = [...items, price] }
    on checkout -> paid
  }
  final state paid
}
```

---

### How can AI agents write a brand-new language that wasn't in their pretraining?

This is the single most important practical challenge for any new language aimed at AI workflows. Frontier LLMs have seen billions of tokens of TypeScript and Python and almost zero Verin during pretraining.

Verin approaches the cold-start problem with three concrete mechanisms:
1. **A compact, single-prompt primer (`verin skill` / `docs/AGENT_PRIMER.md`):** The core language is intentionally small and regular so the entire syntax, capability model, and canonical patterns fit in under 1,500 tokens of context.
2. **A tight compiler and verifier feedback loop:** `verin` compiles in milliseconds, prints source-caret `CompileError` diagnostics with fix hints, enforces static type and capability checks, and returns shortest counterexample traces from `verifyWasm` when an invariant fails. Agents can self-correct deterministically before a human ever reviews the diff.
3. **Empirical agent evals across 3 vendors and 4 frontier models:** We publish open, reproducible paired benchmarks with raw JSON transcripts on the [Agent Evals](/evals) page:
   - **Code-Mode vs. Raw MCP (`32 / 32 = 100%` accuracy):** Across Claude Sonnet 4.6, OpenAI Codex, xAI Grok 4.7, and Claude Haiku 4.5, sandboxed Verin Code-Mode passed every task vs. `27 / 32` for Raw MCP, cutting cost by `3.3x to 29.0x` and context tokens by up to `-96%`.
   - **Code-Mode vs. Native Agent Bash/Python (`24 / 24 = 100%` both arms):** On Claude Code (Sonnet 4.6), sandboxed Verin beat normal native Bash/Python on every metric (`-67.1%` context tokens, `-43.9%` USD, `-10.6%` faster). On OpenAI Codex it tied on turns (`2.25 vs 2.25`), and on xAI Grok 4.7 it used `-4.5%` fewer context tokens while trading extra reasoning time for strict `8 KB` read-only WASM sandboxing.
   - **Cold-start Verin vs. TypeScript (`48 / 48` passing):** `95.8% pass@1` (`100%` on Sonnet and Codex), `100% pass@2`, with `-46.1%` shorter code and `-17.3%` fewer output tokens than TypeScript.

---

### Are the 224-port SLOC and speed numbers really apples-to-apples?

Skeptics rightly ask whether porting 224 libraries dropped edge cases, error messages, or ecosystem shims. Here is the transparent breakdown of how the corpus (`corpus/benchmarks.sqlite`) was built:

- **Scope:** Each port targets the core algorithm, parser, state machine, or protocol logic of a permissively licensed library across 6 languages (196 JavaScript, 11 TypeScript, 5 Go, 4 Python, 4 Rust, 4 C). It does not port npm packaging boilerplate, CommonJS/ESM dual-build wrappers, CLI wrappers, or legacy Node/browser polyfills, which accounts for part of the `-53.5%` SLOC reduction alongside Verin's more compact syntax (`|`, `match`, `state`, `frame`).
- **Parity & provenance:** Every port is parity-tested against upstream behavior and edge cases. On the [224-Port Corpus](/corpus) page, 173 libraries include the vendored upstream source files side by side with the `.verin` port, and 51 show the extracted reference benchmark harness alongside a direct link to the upstream repository so anyone can inspect line by line what is and is not included.
- **Both targets reported fairly:** We show both **WASM (`i64`) vs OG** and **LLVM Native vs OG** on every row so neither target's tradeoffs are hidden.

---

### How can I reproduce the 224-library benchmarks and test suite myself?

Every port, benchmark runner, and database row lives directly in the repository:

```bash
git clone https://github.com/visionik/verin
cd verin

# Run the full 193-test suite (Safe WASM, Fast i64 WASM, LLVM Native, bindgen, verify, plugins, website)
npm test

# Inspect any individual port & verify its compiled .wasm binary
node src/cli.ts verify ports/gobreaker.verin
node src/cli.ts compile --target native corpus/ports/p-limit.verin -o /tmp/p-limit

# Query corpus/benchmarks.sqlite directly or re-run any batch runner (e.g. corpus/run-batch*.ts)
node corpus/run-batch1.ts
```

Note that standalone LLVM Native benchmarks require `clang` / LLVM on your machine; Safe WASM, Fast `i64` WASM, model checking, and inline tests require only Node 22+.

---

### Why is Verin WASM slower than V8 on many benchmarks while LLVM Native is faster?

Across all 224 libraries in `corpus/benchmarks.sqlite`:

- **Verin WASM (`i64` Fast):** Faster than upstream on **15 / 224** libraries (up to **5.42x** on `py-shlex-split`), with a median of **0.20x** vs upstream. Repeatedly invoking a sandboxed `.wasm` module from Node.js pays JS-to-WASM value marshaling overhead on every call plus deterministic fuel metering inside the sandbox.
- **Verin LLVM Native (Full-LTO):** Faster than upstream on **188 / 224 (83.9%)** libraries, with a median of **2.41x** (geometric mean **2.44x**, range **0.06x to 69.74x**), including wins across all 6 upstream languages (Python, TypeScript, JavaScript, Go, Rust, and C). Native binaries run straight on the CPU with no JS bridge and no garbage-collector pauses.

**Why these speed numbers matter (not bare-metal benchmarking):** Verin is not racing bare upstream libraries with all safety checks turned off. Every Verin build enforces deterministic fuel metering, memory and bounds safety without a GC or borrow checker, capability sandboxing, durable snapshot and `transact`/`unwind` rollback semantics, and model-checkable statecharts, all while averaging `-53.5%` fewer lines of code.

The two targets serve different jobs: use **`.wasm`** (avg **8.3 KB**, zero C toolchain) when you want portable sandboxing in browsers, edge hosts, or AI-agent runners; use **LLVM Native** (avg **65.3 KB**) when you want standalone executables, C/Python/Go/Rust FFI libraries, or high-throughput server workloads.

---

### What happens if the process crashes right between an external side effect and saving the snapshot?

This is the classic hard problem of all durable execution systems: suppose `chargeCard(orderId)` succeeds at Stripe, and the server loses power 1 millisecond later before the updated JSON snapshot flushes to disk.

No language can make an external HTTP API and a local disk write share a single hardware atomic commit. Here is what Verin does and does not guarantee:
- **In-flight errors and durable variables:** Inside a `transact { ... }` block, if a step returns an error (`?`), Verin atomically restores all durable `var` mutations (via copy-on-write) and executes registered `unwind` handlers in reverse (LIFO) order.
- **Crash-before-checkpoint window:** Like Temporal, Restate, and every other durable execution engine, a hard crash between an external API call returning and the host persisting the next snapshot yields **at-least-once execution** on recovery. Verin exposes a built-in **`host.idempotencyKey("charge")`** helper (combining the run's durable `traceId`, monotonic `transitionSeq`, and optional step label) so callers can pass a deterministic idempotency key to external payment, provisioning, or write APIs in one line.

---

### What happens to in-flight durable workflows when we upgrade the code?

Code upgrades are where replay-based workflow engines typically hurt most, because changing control flow can break replay of older event histories. Verin handles upgrades explicitly across two cases:

1. **Compatible logic upgrades (same state names & schema):** Because a Verin snapshot stores only the current state name, active timers, and explicit `var` values (never a call stack or replay log), deploying updated handler logic, new transitions, or tighter policies resumes paused snapshots directly on the new `.wasm` binary with no replay non-determinism errors.
2. **Breaking schema or state upgrades (`version` + `migrate from`):** When you add/transform durable `var`s or rename/remove states, bump `version` and declare an explicit `migrate from` block right in the `.verin` source:

```verin
version v2                                 // Bump module schema version
var retries = 0                            // Existing durable var carried over from v1
var maxRetries = 5                         // New durable var introduced in v2

invariant retries <= maxRetries            // Re-checked immediately after migration!

// Runs once when upgrading a paused v1 JSON snapshot into v2
migrate from v1 {
  maxRetries = 10                          // Initialize/backfill new v2 fields
  retries += 1                             // Transform existing state if needed
  -> ready                                 // Remap removed/renamed v1 state to v2 state
}

state ready {
  on finish -> done
}
final state done
```

When the host calls `migrateMachine(wasmV2, oldSnapshot)` (also generated as `migrate<Name>()` by `verin bindgen`):
- **Fail-closed version check:** If `v2.wasm` does not declare a `migrate from <oldVersion>` handler, migration fails cleanly with an explicit error instead of silently corrupting state.
- **Invariant enforcement:** After running `migrate from` and updating `snapshot.version` and `snapshot.wasmHash`, the runtime immediately executes all `v2` `invariant` checks before returning the upgraded snapshot.
- **Audit & trace continuity:** The original `traceId` is preserved and a hash-chained `"migrate"` entry (`v1 -> v2`) is appended to `snapshot.journal`.
- **Testable before deploy:** Because snapshots are plain JSON, CI tests can replay archived production `v1` snapshots directly into `migrateMachine(wasmV2, snap)` before shipping.

*(And for zero-migration rollouts, hosts can always keep `v1.wasm` running for old snapshots based on `snapshot.version` while routing new runs to `v2.wasm`.)*

---

### How does Verin's durability differ from replay engines like Temporal?

Replay-based workflow engines persist an append-only history of past activity results and re-execute your workflow function from line 1 every time it wakes up. That model is battle-tested, but editing control flow in a live workflow can trigger non-determinism errors unless every change is wrapped in explicit history-versioning branches.

Verin avoids call-stack replay by modeling durable workflows as explicit statecharts. All persistent state lives in declared `var` slots rather than an implicit stack frame. Pausing serializes the current state name, active timers, and `var` values into a small, inspectable JSON snapshot. Resuming restores that snapshot directly, and `migrate from vN` defines explicit schema migrations when upgrading in-flight workflows.

---

### What are the real boundaries of `verifyWasm`? (Static vs. runtime guarantees)

Experienced formal-methods engineers know state-space explosion happens quickly once unbounded data (strings, maps, arbitrary integers) enters the picture. Verin separates guarantees into four clear layers:

1. **Compile-time static checks:** Capability declarations (`use`), policy monotonicity (`under` cannot widen limits), static loop bounds, type checks, and pure `view` checks (views cannot mutate `var`s).
2. **Built-in model checker (`verifyWasm`):** Runs breadth-first exploration directly on the compiled `.wasm` binary over finite statechart states, events, and timers to check `invariant`, `ensure`, deadlocks, and `eventually` liveness. When exploration finishes completely it reports `exhaustive: true`; when a machine has large or unbounded data domains it stops at the configured state/depth cap and reports `exhaustive: false` (bounded check). On any failure it returns the shortest counterexample trace.
   - *Note on `/api/stats`:* People inspecting this site's live `/api/stats` sometimes notice `website/server.verin` (693 SLOC) reports 3 explored states. That is expected: `verifyWasm` checks the top-level protocol lifecycle states, while HTTP/2 frame decoding and routing live inside pure functions invoked within those states.
3. **External theorem provers & SMT solvers:** For unbounded mathematical proofs over arbitrary integer ranges or complex concurrency, Verin exports the same source to **Lean 4**, **TLA+**, and **Z3 SMT-LIB2**.
4. **Runtime-enforced sandbox limits:** `fuel` (compute steps), `calls`, wall-clock `time`, `caps(fs: "ro")`, SSRF IP blocks, and argv-safe shell execution are enforced by the host runtime at the `.wasm` boundary.

---

### Does Verin have a garbage collector or a borrow checker?

Neither. Verin splits values into two lifetime zones:
- **Step-local data** (locals, packed `struct`s, `Cursor`s, temporary typed arrays) lives on the stack or in a step-local bump arena that resets when a step completes, giving in-place mutation with no GC pauses and no borrow-checker annotations.
- **Durable statechart data** (`var` slots and durable typed arrays) persists across pauses and uses copy-on-write rollback inside `transact` blocks.

There are no raw pointers or manual `free()` calls in `.verin` code.

---

### Why does `/api/stats` show HTTP/1.1 traffic when the site says HTTP/2?

`website/server.verin` implements native RFC 9113 HTTP/2 (`h2c` multiplexed streams, `PING`, chunked `DATA` frames) alongside HTTP/1.1 on the same TCP port, verified directly against Node's native `nghttp2` client in `test/website.test.ts`.

In production on `verin-lang.org`, **Cloudflare Tunnel** terminates external HTTP/2 and HTTP/3 from visitors at the edge and forwards origin requests over HTTP/1.1 by default, which is why the origin counter in [/stats](/stats) records HTTP/1.1 traffic from the tunnel while visitors connect to Cloudflare over HTTP/2 and HTTP/3.

---

## Questions from Engineering Leaders & Business Stakeholders

### Why consider Verin instead of sticking with TypeScript or Python?

You do not need Verin for CRUD apps, UI frontends, or ML training. TypeScript and Python have massive ecosystems and remain the right default there.

Verin targets a specific, fast-growing pain point: **AI-agent execution, long-running operational workflows, and untrusted or semi-trusted automation.** When teams give LLMs bash or Python, they end up bolting on containers, custom policy wrappers, workflow orchestrators, audit loggers, and brittle prompt guardrails. Verin collapses those operational controls (capability manifests, monotonic budgets, JSON snapshots, rollback, and statechart verification) into one small, auditable artifact.

---

### Can we adopt Verin incrementally without rewriting our stack?

Yes. Verin is built to embed into existing systems rather than replace them. `verin bindgen` generates strongly typed wrappers for **TypeScript/Node**, **C**, **Python**, **Go**, and **Rust**. Teams can isolate a single high-risk workflow (such as a deployment approval gate, billing saga, protocol parser, or read-only AI agent audit tool) in a small `.verin` module and call it from their existing application.

---

### What is the hiring and onboarding cost of introducing a new language?

Traditional new languages carry heavy training overhead because every developer has to author large volumes of idiomatic code from scratch. Verin is designed around a different split: **AI agents author most `.verin` code using the `<1,500`-token `verin skill` primer, while human engineers review, govern, and verify it.**

To keep human review fast even for engineers who have never written Verin before, every module stays compact (over 53% fewer lines across our 224-library corpus), auto-generates Mermaid statechart diagrams and RFC-style wire diagrams (`verin doc`), and embeds a plain-English capability manifest right inside the compiled `.wasm` binary.

---

### How does Verin help with security governance, compliance, and auditing?

- **Pre-execution inspection:** Every compiled `.wasm` binary embeds a readable capability manifest (`verin.manifest`) listing every requested permission (`fs`, `web`, `sh`, `unsafe.wasm`). Hosts deny undeclared capabilities before executing the first instruction.
- **No silent privilege escalation:** `policy` and `under` scopes are strictly monotonic. A sub-task given `caps(fs: "ro")` and `fuel: 50000` cannot widen permissions back to read-write or extend its compute cap.
- **Secret hygiene & traceability:** `sealed var` values are automatically scrubbed from snapshots and OpenTelemetry traces, and durable transitions carry deterministic trace metadata for post-incident audits.

---

### What is the license and vendor lock-in risk?

- **License:** MIT (open source, permissive commercial use, no copyleft or per-seat licensing).
- **Zero third-party runtime dependencies:** The compiler, verifier, formatter, doc generator, and server run on standard Node 22+ with zero npm runtime packages (and optional Clang/LLVM only for standalone native builds).
- **Open artifacts:** Verin compiles to standard **WebAssembly (`.wasm`)**, standard **LLVM IR / C11**, standard **JSON snapshots**, and standard **Lean 4 / TLA+ / Z3** files. Your state and binaries are never trapped in a proprietary cloud service.

---

### What is Verin's maturity today? Is it ready for production?

Verin is **pre-1.0** and actively evolving, so you should evaluate it accordingly (ideal for internal tooling, sandboxed agent pipelines, protocol prototypes, and isolated workflows before committing mission-critical core systems). Today it ships with:
- **193/193 passing tests** (verified in GitHub Actions CI with Clang/LLVM and Z3 SMT-LIB2 solver checks) covering Safe WASM, Fast `i64` WASM, Full-LTO LLVM Native, FFI bindgen, MCP Code-Mode Sandbox, Pi / Claude Code / Grok Build plugins, verification, and inline WASM SIMD.
- **Instant install via npm:** `npm i -g verin-lang` (or `npx verin-lang`) on Node 22+ with zero third-party runtime dependencies, plus native extensions for Pi (`pi install npm:verin-lang`) and Claude Code / Grok Build.
- **224 parity-tested open-source library ports** across 6 languages with side-by-side source and 3-way benchmarks on the [224-Port Corpus](/corpus) page.
- **Live dogfooding:** This website (`verin-lang.org`) is served in production by a verified Verin HTTP/2 + HTTP/1.1 WebAssembly server ([website/server.verin](https://github.com/visionik/verin/blob/main/website/server.verin) + [website/lib/http2.verin](https://github.com/visionik/verin/blob/main/website/lib/http2.verin)) running under `caps(fs: "ro")`, with live telemetry at [/stats](/stats).
- **Zero-install evaluation:** Try compiling, stepping, crashing/restoring, and verifying directly in your browser in the [Interactive Playground](/playground).
