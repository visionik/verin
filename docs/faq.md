# Frequently Asked Questions (FAQ)

Plain-English answers to the most common engineering questions about Verin, its architecture, and its honest tradeoffs.

---

## Is Verin object-oriented?

If "object-oriented" means Java/C++ class inheritance hierarchies (`class Dog extends Animal`), then **no**. Verin intentionally omits class inheritance and mutable public fields.

If "object-oriented" means the original idea coined by **Alan Kay** (creator of Smalltalk), then **yes, closely**:

> "OOP to me means only messaging, local retention and protection and hiding of state-process, and extreme late-binding of all things."
> (Alan Kay, email to Stefan Ram, July 23, 2003)

In Verin, every `machine` is a self-contained stateful actor modeled on those core ideas:

- **Local retention, protection, and hiding of state-process:** A machine's durable `var` fields are strictly private and cannot be mutated from outside. Callers can inspect derived state only through pure, read-only `view` queries (`view total: int = ...`), which the compiler statically prevents from mutating state.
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

## Why build another programming language?

Most teams building long-running automation or AI-agent tooling end up gluing together five separate systems: a scripting language, a workflow/replay engine, a container or VM sandbox, a systems language for hot paths, and ad-hoc tests or specs for safety.

Verin tests whether a single small language can cover those concerns coherently:
1. **Explicit capabilities and monotonic budgets** checked at the `.wasm` boundary before execution.
2. **Statechart durability** via small JSON snapshots instead of call-stack replay.
3. **Built-in model checking** (`verifyWasm`) plus 1:1 Lean 4, TLA+, and Z3 exports.
4. **Dual compilation** from one source file to tiny sandboxed `.wasm` modules or standalone LLVM Native binaries.

---

## How does Verin's durability differ from replay engines like Temporal?

Replay-based workflow engines persist a log of past activity results and re-execute your function from line 1 every time the workflow wakes up. That works well, but it means any change to control flow in a live workflow can trigger non-determinism errors unless guarded by explicit versioning branches.

Verin models durable processes as explicit statecharts. All persistent state lives in declared `var` slots rather than an implicit call stack. Pausing simply serializes the current state name, active timers, and `var` values into a small JSON snapshot. Resuming restores that snapshot directly without replaying prior steps, `migrate from vN` handles explicit schema upgrades between versions, and `transact` + `unwind` roll back local state and external side effects on failure.

---

## Why is Verin WASM slower than V8 on many benchmarks while LLVM Native is faster?

Every benchmark in our 208-library corpus (`corpus/benchmarks.sqlite`, covering 196 JavaScript, 11 TypeScript, and 1 Go library) measures **both** targets fairly against the original implementation:

- **Verin WASM (`i64` Fast):** Faster than upstream on **12 / 208** libraries (up to **2.96x** on `css-specificity`), with a median of **0.19x** vs upstream. Calling a sandboxed `.wasm` module repeatedly from Node.js pays JS-to-WASM value marshaling overhead on every call plus deterministic fuel metering inside the sandbox.
- **Verin LLVM Native (Full-LTO):** Faster than upstream on **147 / 208** libraries, with a median of **1.53x** (geometric mean **1.58x**, up to **49.71x** on `p-limit`). Native binaries run straight on the CPU with no JS bridge and no garbage-collector pauses.

The two targets exist for different jobs: use **`.wasm`** (avg **7.7 KB**, zero C toolchain) when you want portable sandboxing in browsers, edge hosts, or AI-agent runners; use **LLVM Native** (avg **47.4 KB**) when you want standalone executables, C/Python/Go/Rust FFI libraries, or high-throughput server workloads.

---

## Does `verifyWasm` prove my program has zero bugs?

No single tool proves arbitrary software completely bug-free, and it is important to be precise about what `verifyWasm` does and does not check:

- **What `verifyWasm` checks:** It runs breadth-first state-space exploration directly on the compiled `.wasm` binary, checking declared `invariant` and `ensure` conditions, deadlocks, and `eventually` liveness properties across reachable states and timers. When it finishes exploring the entire graph it reports `exhaustive: true`; when a statechart has an unbounded counter or large branching factor it stops at the configured state/depth limit and reports `exhaustive: false` (bounded check). On any violation, it returns the shortest counterexample trace.
- **What external provers check:** For unbounded mathematical proofs over arbitrary integer ranges or distributed interleavings, Verin exports the same source file to **Lean 4**, **TLA+**, and **Z3 SMT-LIB2** so you can discharge proofs with dedicated theorem provers and SMT solvers.
- **What remains outside formal models:** Bugs in the host runtime, external network services, or properties you did not write an `invariant` or `eventually` rule for.

---

## How does Verin sandbox AI-agent-generated code?

Rather than relying on prompts to ask an LLM not to run dangerous commands, Verin enforces permissions at the compiler and host boundary:

- **Deny by default:** Pure computation requires no capabilities. Accessing files (`use fs`), shell (`use sh`), HTTP (`use web`), or unsafe inline WASM (`use unsafe.wasm`) must be declared at the top of the file and is baked into the `.wasm` binary's capability manifest.
- **Monotonic `policy` and `under` scopes:** A host or outer scope can restrict `fuel` (compute step cap), `calls`, `time`, and capability modes such as `caps(fs: "ro")`. Nested code can only tighten limits, never widen them.
- **Built-in safety guardrails:** Loops are statically bounded, `sh` passes interpolated variables as separate argv tokens (avoiding shell injection), `web` blocks private/link-local IP ranges by default (SSRF protection), and `sealed var` secrets are scrubbed from snapshots and OpenTelemetry traces.

---

## Does Verin have a garbage collector or a borrow checker?

Neither. Verin separates data into two lifetime zones:
- **Step-local data** (locals, packed `struct`s, `Cursor`s, temporary typed arrays) lives on the stack or in a step-local bump arena that resets cleanly when the step finishes, allowing in-place mutation with no GC pauses and no borrow-checker annotations.
- **Durable statechart data** (`var` slots and durable typed arrays) persists across pauses and uses copy-on-write protection inside `transact` blocks so failed transactions roll back cleanly.

There are no raw pointers or manual `free()` calls in `.verin` code.

---

## Can Verin replace Python, TypeScript, Go, or Rust for everything?

No. If you are building a large web frontend, training ML models, or relying on a massive existing package ecosystem, TypeScript, Python, Go, and Rust remain better fits.

Verin is designed to **slot into** existing stacks where durability, strict sandboxing, protocol state machines, or verifiable agent workflows matter. `verin bindgen` generates typed wrappers for **TypeScript/Node**, **C**, **Python**, **Go**, and **Rust**, so you can keep your existing application and embed verified Verin modules where they help most.

---

## What do I need to install to use Verin?

- **Core toolchain (`.verin` to `.wasm`, `verify`, `fmt`, `test`, `doc`, `serve`, `bindgen`):** Only **Node 22+**, with **zero third-party npm runtime dependencies**.
- **Native binaries (`--target native` / `--target llvm`):** Optional **Clang/LLVM** on your machine.
- **Trying it out with zero install:** The [Interactive Playground](/playground) runs the real Verin compiler, WebAssembly runtime, BFS model checker, and Lean 4 / TLA+ / Z3 exporters locally in your browser.

---

## Is Verin production-ready? What is it running today?

Verin is **pre-1.0** (MIT licensed) and actively evolving. Today it ships with:
- **136/136 passing test suites** covering Safe WASM, Fast `i64` WASM, Full-LTO LLVM Native, FFI bindgen, verification, and inline WASM SIMD.
- **208 parity-tested open-source library ports** published with full side-by-side source and 3-way benchmarks on the [208-Port Corpus](/corpus) page.
- **Live dogfooding:** This website (`verin-lang.org`) is served in production by a verified Verin HTTP/2 + HTTP/1.1 WebAssembly server ([website/server.verin](https://github.com/visionik/verin/blob/main/website/server.verin) + [website/lib/http2.verin](https://github.com/visionik/verin/blob/main/website/lib/http2.verin)) running under `caps(fs: "ro")`, with live telemetry at [/stats](/stats).
