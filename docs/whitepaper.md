# StateScript: One Small Language for Durable Workflows, AI Agents, and Verifiable Systems

> **"What if Temporal, Nushell, XState, and Wasmtime had a baby — and it compiled to a 30 KB `.wasm` file."**

---

## TL;DR

Modern software teams glue together five separate worlds just to ship routine automation, AI agents, and backend services: fragile shell scripts, ad-hoc Python/TypeScript glue, heavyweight workflow orchestrators, brittle protocol parsers, and external container sandboxes. Every boundary between those tools leaks bugs, security holes, operational complexity, and LLM tokens.

**StateScript** replaces that patchwork with **one small, human- and AI-friendly language** that compiles directly to standalone **WebAssembly (`.wasm`)** — a portable, sandboxed binary format that runs almost anywhere in microseconds.

- **For AI Agents:** Safe by construction (explicit permissions, hard resource budgets, zero ambient network/disk access) and radically token-efficient (structured pipelines filter megabytes of logs down to kilobytes before the LLM ever sees them).
- **For Durable Workflows:** Pause for seconds, hours, or weeks via tiny human-readable snapshots, recover cleanly from crashes, roll back failed multi-step operations automatically, and upgrade in-flight workflows without breaking running jobs.
- **For Network & Agent Protocols:** Implement real protocols (HTTP/1.1 over raw TCP, Agent Client Protocol over stdio, custom binary framing) as pure, testable, mathematically verifiable state machines.
- **For Engineering Leaders:** Built-in exhaustive model checking (`statescript verify`), 1:1 export to formal proof assistants (Lean 4, TLA+, Z3), tamper-evident audit logs, OpenTelemetry tracing, and strongly typed TypeScript bindings — out of the box, with zero runtime dependency bloat.

```mermaid
flowchart LR
  SRC["Single .st Source File"] --> COMP["StateScript Compiler"]
  COMP --> WASM["Tiny Sandboxed .wasm Binary"]
  COMP --> VER["Automated Model Checker + Lean 4 / TLA+ / Z3"]
  COMP --> DOC["Auto-Generated Docs + Mermaid Diagrams + TS Bindings"]
  WASM --> A["AI Agent Code Mode"]
  WASM --> B["Durable Workflows & Cron Jobs"]
  WASM --> C["TCP / HTTP / Agent Protocol Servers"]
```

---

## The Problems StateScript Solves

Before looking at *how* StateScript works, it helps to look at the four recurring failures that push teams toward duct-taped architectures today.

### 1. The Glue-Code Tax
A typical "simple" deployment or automation task starts as a 20-line Bash script. Then it needs JSON parsing (add `jq` or Python), retries with backoff (add a wrapper library), a human approval step that pauses overnight (add a database + cron job or a distributed workflow cluster), secrets handling (add vault plumbing), and observability (add logging + tracing SDKs). By month three, 15 lines of business logic live inside 1,500 lines of fragile infrastructure glue.

### 2. The AI Agent Safety & Context Crisis
AI coding and operations agents want to run code to inspect repositories, query APIs, edit files, and trigger deployments. Giving an agent raw Bash or Python creates two opposite problems:
- **Too dangerous:** A single hallucinated command can exfiltrate credentials, call cloud metadata endpoints, wipe files, or spin in an infinite `while true` loop burning compute and API dollars.
- **Too noisy:** Dumping raw shell output or huge files into the model's prompt burns tens of thousands of tokens and degrades reasoning quality.

### 3. Fragile Long-Running Workflows & "Replay Hell"
Traditional code assumes a process runs from line 1 to line 100 without stopping. When a workflow must wait 24 hours for a human review or retry a flaky downstream API across server restarts, existing workflow engines often rely on **event-sourcing replay** (re-executing your entire function from line 1 every time it wakes up). If you change a single `if` statement or accidentally read the wall clock, replay breaks with dreaded `NonDeterminismError` crashes.

### 4. Untestable Protocols & Silent Production Bugs
Network servers, webhooks, and agent protocols fail at the seams: TCP packets split mid-header, out-of-order messages arrive before authentication completes, simultaneous clients race on shared memory, and subtle edge cases create infinite retry loops or "reconnect storms" that take down your own backend. Testing these edge cases after the fact rarely catches them before production.

```mermaid
flowchart TD
  P1["Fragile Bash + Python Glue"] --> PAIN["High Bug Rate, Security Gaps, Token Bloat"]
  P2["Unsafe Agent Execution"] --> PAIN
  P3["Replay-Fragile Workflows"] --> PAIN
  P4["Ad-Hoc Protocol & Concurrency Code"] --> PAIN
  PAIN --> SS["StateScript: One Sandboxed, Durable, Verifiable .wasm Runtime"]
```

---

## The Ten Pillars of StateScript

Each capability below is designed to be simple on day one — and deeply rigorous when stakes are high.

---

### 1. Software That Remembers Where It Left Off — Without Replaying History
*(Every File Is a Durable `.wasm` Statechart)*

**The Analogy:** Imagine reading a 500-page novel. Traditional durable workflow engines (replay engines) make you re-read the book from Page 1 every time you pick it back up — and panic if a typo was fixed on Page 42. StateScript simply **puts a bookmark on Page 312** along with a sticky note of the two numbers you care about.

**The Simple Idea:** Whether you write a 3-line one-off script or a 14-day approval workflow, StateScript treats your program as a **state machine** (a clear set of named steps and the allowed transitions between them). When a workflow needs to wait for a timer, a webhook, or a human click, it saves a tiny JSON **snapshot** (the current step plus its active variables) and goes completely to sleep using zero CPU or memory. Days later, a fresh server loads the snapshot and picks up on the exact next line.

**Under the Hood:** StateScript compiles directly into **WebAssembly (WASM)** — a compact, cross-platform binary format originally built for browsers and now widely used for fast server-side sandboxing. Every `.st` file follows the **Outer Machine Rule**:
- **Level 1 (Scripts):** Top-level statements compile into an implicit single state (`__main__`) that finishes automatically. Zero ceremony.
- **Level 2 (Statecharts):** Top-level `input`, `var`, and `state` declarations define an explicit **statechart** (a structured state machine with entry/exit hooks, state-local parameters, and timers). Scoped durable `var` bindings serialize automatically while active and are dropped cleanly on `exit`.
- **Hot Code Upgrades (`migrate from vN`):** When you deploy v2 of a workflow while thousands of v1 snapshots are paused waiting for approvals, a `migrate from v1 { ... }` block upgrades those snapshots in place without breaking a single running job.

```mermaid
stateDiagram-v2
  [*] --> testing
  testing --> review: tests pass
  testing --> backoff: failed (retries < 3)
  backoff --> testing: after 30s (durable sleep)
  review --> deploying: on approve
  review --> timedOut: after 24h (durable sleep)
  deploying --> done: shipped
  done --> [*]
  timedOut --> [*]
```

> **User Story — Maya, Platform Engineer:**
> Maya built a production release pipeline that runs tests, posts a Slack approval card, waits up to 24 hours for an on-call engineer, and then deploys. Previously, restarting the CI worker mid-wait killed pending approvals, and upgrading the pipeline code broke in-flight jobs. With StateScript, her workflow pauses as a 400-byte JSON snapshot in SQLite, survives worker restarts effortlessly, and uses `migrate from v1` to upgrade 60 paused releases cleanly during a Friday deploy.

---

### 2. Loops That Never Hang and Retries That Never Cause Outages
*(Total Control Flow & Durable `repeat` — Intentionally No `while`)*

**The Analogy:** An unbounded `while` loop is a car with no fuel gauge and no brakes — great until an AI agent accidentally bricks the accelerator. StateScript replaces `while` with two safer vehicles: a **fixed-lap track** (`for x in 0..n`) for quick local work, and a **scheduled courier with staggered departure times** (`repeat ... after 2s backoff 2x jitter 20% max 5`) for polling and retries.

**The Simple Idea:** StateScript intentionally omits unbounded `while` loops. Instead:
- For data & local iteration, you use `match` (pattern matching), bounded ranges (`0..10`, `1..=5`), and early-stopping pipeline verbs (`takeWhile`, `find`).
- For polling, cursor pagination, and flaky network retries, you write a declarative `repeat { ... }` block with optional wait times, automatic slowdowns, randomized timing, and an escape hatch.

**Under the Hood:**
- **Totality:** Because handlers contain no unbounded `while` loops, every individual step is a **total function** — mathematically guaranteed to finish in finite steps. This keeps formal verification clean and prevents agents from generating infinite loops.
- **Pure Statechart Desugaring:** `repeat { body } until cond after 2s backoff 2x cap 30s jitter 20% max 5 else { ... }` compiles down into ordinary durable states (just like `async/await` lowering). The first attempt runs immediately at `t = 0`; waits only occur between retries; variables crossing the boundary are automatically promoted into durable snapshot state.
- **Exponential Backoff & Anti-Storm Jitter:** **Exponential backoff** multiplies wait time on each retry (`2s → 4s → 8s → ...`, capped at `cap 30s`). **Jitter** adds controlled randomness (`±20%` or `±500ms`) derived from a SHA-256 hash of each run's unique `traceId` — preventing **reconnect storms** (also called *thundering herds*, where 10,000 disconnected clients all slam your server at the exact same millisecond after an outage) while remaining 100% deterministic in tests when given a `seed`.

```mermaid
stateDiagram-v2
  [*] --> attempt: Run immediately (t = 0)
  attempt --> nextStep: until res.ok
  attempt --> fallback: max attempts reached
  attempt --> wait: Retry needed
  wait --> attempt: after 2s x 2^n (cap 30s, jitter 20%)
```

> **User Story — Devon, SRE:**
> During a brief database blip, 4,000 microservices simultaneously entered a hand-rolled `while` retry loop with a fixed 5-second sleep, hammering the recovering database every 5 seconds until it collapsed again. After migrating health-check and reconnect logic to StateScript's `repeat { ... } until res.ok after 2s backoff 2x cap 30s jitter 25% max 8`, each service automatically spreads its retries across randomized windows — and survives container restarts mid-backoff without losing its attempt count.

---

### 3. Catching Million-Dollar Bugs Before Code Ever Runs
*(Built-In Formal Verification: `invariant` / `ensure` / `eventually` → `verify` → Lean 4 / TLA+ / Z3)*

**The Analogy:** Normal unit tests are like checking five doors in a 100-room building to see if any are unlocked. StateScript's verifier is a **security robot that walks every possible hallway and tries every door handle** before you ever open the building to the public.

**The Simple Idea:** You can write plain rules directly inside your program — things that must *always* be true ("never deploy without approval") and things that must *eventually* happen ("every workflow must finish, abort, or time out — never get stuck forever"). With one command (`statescript verify`), StateScript tests *every reachable combination of states and events* and hands you the exact shortest step-by-step trace if any rule can ever be broken.

**Under the Hood:** StateScript implements a four-rung verification ladder from the exact same `.st` source:
1. **Static Safety Checks:** Catches unknown states, missing protocol handlers, undeclared capabilities, and trap states at compile time.
2. **Runtime Invariants (`invariant` / `ensure`):** Compiled straight into the `.wasm` binary (`check_invariants()`) and checked after every transition.
3. **Exhaustive Bounded Model Checking (`statescript verify`):** A **model checker** systematically explores the state space using Breadth-First Search (BFS) directly over the compiled `.wasm` binary. It guarantees the **shortest counterexample trace** for safety violations and uses cycle detection to catch **livelocks** (infinite loops where the system keeps busy without ever reaching an `eventually` goal).
4. **1:1 Formal Proof Exporters (`--emit-lean`, `--emit-tla`, `--emit-smt`):** Exports clean, 1:1 models to **Lean 4** (an interactive theorem prover for mathematical proofs over unbounded inputs), **TLA+** (Leslie Lamport's specification language for distributed systems), and **SMT-LIB2** (input for automated solvers like **Z3** and **CVC5**).

```mermaid
flowchart LR
  ST["workflow.st (invariant + ensure + eventually)"] --> WASM[".wasm Binary"]
  ST --> LEAN["Lean 4 Proofs (--emit-lean)"]
  ST --> TLA["TLA+ Spec (--emit-tla)"]
  ST --> SMT["Z3 SMT-LIB2 (--emit-smt)"]
  WASM --> BFS["statescript verify (Exhaustive BFS)"]
  BFS --> OK["Verified: 23 states, 0 violations"]
  BFS --> CE["Shortest Counterexample Trace"]
```

> **User Story — Priya, Fintech Architect:**
> Priya's team wrote a payment-settlement statechart with retry, manual review, and cancellation paths. Unit tests all passed. When they ran `statescript verify settlement.st`, the model checker explored 148 states in 40 milliseconds and surfaced a 4-step edge case: a late timer wakeup arriving right after a partial refund could transition the machine into `settled` without `approved == true`. Fixing that single guard took 30 seconds — and prevented a catastrophic double-payout bug.

---

### 4. Turning Firehoses of Data into Clean Answers — Without Burning AI Tokens
*(Unified `|` Shell + Data + Pull-Streaming Pipelines with `.` Implicit Subject)*

**The Analogy:** Imagine asking an assistant to find the five heaviest packages in a warehouse. You don't haul all 10,000 boxes into their office so they can weigh them — you send them to the warehouse with a scale and have them bring back only the top five labels.

**The Simple Idea:** StateScript lets you chain shell commands, file/web streams, and structured data filters with one universal pipe symbol (`|`). Inside pipeline steps, a single dot (`.`) means "the current item," so filtering, reshaping, grouping, and summarizing data takes one readable line instead of nested loops.

**Under the Hood:**
- **Argv-Safe Shell Literals (`` $`...` ``):** Unlike Bash strings (which suffer from command injection and whitespace-splitting bugs), StateScript parses `` $`git diff --numstat $ref` `` directly into an **argv array** (a list of separate OS arguments — never passed through `/bin/sh`). Variables are never word-split, and non-zero exit codes fail fast by default (`pipefail`).
- **Pull-Based Zero-Copy Streaming (`fs.read.stream`, `web.get.stream`, `crypto.sha256.tap`):** Streams pull chunks lazily on demand. Writing `fs.read.stream("10gb.log") | lines | find(.has("FATAL"))` stops on the exact matching line and **immediately closes the OS file descriptor** without reading the rest of the file into memory.
- **Context-Reducing Verbs:** Built-in WASM-compiled verbs (`where`, `map`, `select`, `sort`, `group`, `tally`, `take`, `takeWhile`, `dropWhile`, `find`, `any`, `all`, `sum`, `min`, `max`, `flat`, `chunk`) let AI agents crunch gigabytes locally inside WASM and return only a compact summary JSON to the LLM context window.

```mermaid
flowchart LR
  FILE["500 MB Log File (fs.read.stream)"] --> LINES["lines (lazy pull)"]
  LINES --> FILT["where (.has ERROR)"]
  FILT --> SEL["select (ts, service, msg)"]
  SEL --> GRP["tally (.service)"]
  GRP --> LLM["Tiny 300-Byte Summary -> AI Agent"]
```

> **User Story — Alex, AI Agent Platform Lead:**
> Alex's coding agent previously ran `grep` and `cat` via raw shell tools, burning ~35,000 prompt tokens per repository investigation and frequently hitting context limits. Switching the agent's code-execution sandbox to StateScript let it run `fs.glob("src/**/*.ts") | map(fs.read) | where(.lines > 200) | select("path", "lines") | sort(-.lines) | take(5)` in 12 milliseconds — cutting token usage by 94% while improving answer accuracy.

---

### 5. Ironclad Security Borders Built Into the Binary Itself
*(Capability Sandboxing `use` + Embedded `.wasm` Manifest + `within` Budgets)*

**The Analogy:** Most languages hand every program a master key to the entire building and hope it behaves. StateScript uses **hotel keycards**: a script's keycard only opens the exact rooms declared at the top of the file (`use fs, web`), expires after a strict budget (`within { fuel: 5000, time: 10s }`), and never lets anyone photocopy the master PIN (`secret`).

**The Simple Idea:** A StateScript program starts with **zero** access to your filesystem, network, shell, database, clock, or random numbers. If it wants to read a file or call an API, it must declare `use fs` or `use web` at line 1. Before running a single instruction, the host reads the binary's built-in permission manifest and refuses anything outside policy.

**Under the Hood:**
- **Object-Capability (OCap) Security:** **Capabilities** are explicit, unforgeable permissions (`use fs, web, sh, sql, kv, git, pty, clock, rand`). The static checker verifies every call against declared `use` imports and embeds a JSON **Capability Manifest** inside a WASM custom section (`statescript.manifest`) — so a host can audit a `.wasm` binary *without even executing it*.
- **Default SSRF Defense:** **SSRF (Server-Side Request Forgery)** is an attack where code tricks a server into calling internal URLs (like AWS/GCP metadata `169.254.169.254` or `127.0.0.1`). StateScript's `use web` blocks all private, loopback, link-local, and cloud-metadata IP ranges by default unless explicitly allowlisted.
- **Opaque `secret` Handles:** A `secret token = host.secret("API_KEY")` can be passed to authorized sinks (like HTTP `Authorization` headers or `crypto.hmacSha256`), but throws immediately if code tries to print, log, return, or serialize it into a snapshot.
- **Monotonic `within` Budgets:** `within { fuel: 1000, calls: 20, time: 5s } { ... }` enforces hard ceilings on CPU instructions (**fuel**), host calls, and wall-clock time. Inner blocks can only *tighten* budgets, never widen them.

> **User Story — Jordan, Security Engineer:**
> Jordan needed to let customer-supplied and AI-generated automation scripts run inside a multi-tenant SaaS backend without spinning up slow micro-VMs for every invocation. With StateScript, every script compiles into a ~15 KB `.wasm` module whose manifest is inspected in microseconds: read-only analytics scripts are granted `["sql"]` with `within { fuel: 50000, time: 2s }` and zero network or filesystem access — eliminating an entire class of prompt-injection and SSRF exploits.

---

### 6. Automatic Undo When Things Go Half-Right
*(Built-In Transactions, Dry-Run Sandboxes & Saga Rollbacks: `transact`, `sandbox`, `defer`/`errdefer`, `?`)*

**The Analogy:** Editing production systems without transactions is like remodeling a kitchen without turning off the water main: if step 3 fails, steps 1 and 2 have already flooded the floor. `transact` is an automatic **undo button** for your state and files; `sandbox` is a **staging replica** that throws everything away unless you explicitly say `commit`.

**The Simple Idea:** Wrap risky multi-step work in `transact { ... }`. If any operation fails (propagated cleanly with a single `?`) or you trigger `rollback`, StateScript automatically reverts durable variables, restores modified files, deletes newly created temp files, and runs your cleanup hooks (`errdefer`) in reverse order. Use `sandbox { ... }` when you want the opposite default: try edits safely and discard everything unless `commit` succeeds.

**Under the Hood:**
- **`transact` vs. `sandbox`:** Both push a host-level transaction frame capturing durable variables and a first-touch **copy-on-write backup log** of touched filesystem paths. `transact` commits on normal exit and rolls back on error; `sandbox` rolls back by default unless `commit` executes.
- **LIFO `defer` & `errdefer` (Saga Compensation):** A **Saga** is a distributed transaction pattern where external side effects (like charging a card or reserving a deployment slot) are undone by running compensating actions if a later step fails. `defer` always runs at scope exit in **LIFO (Last-In, First-Out)** order; `errdefer` runs *only* on error/rollback — and only for steps that were actually reached before the failure.

```mermaid
sequenceDiagram
  participant S as StateScript transact
  participant FS as Filesystem + Durable State
  participant API as External API
  S->>FS: balance -= 40 & write config.txt
  S->>API: Reserve deploy slot (arm errdefer release)
  S->>FS: fs.edit("config.txt", "missing")? -> FAILS!
  Note over S: Skip remaining lines, unwind in LIFO order
  S->>API: errdefer runs -> DELETE /deploys/slot
  S->>FS: Rollback restores balance & original config.txt
```

> **User Story — Elena, Staff Backend Engineer:**
> Elena's migration tool updated three local config files, created a cloud DNS record, and triggered a deploy script. Whenever step 3 failed, engineers spent 20 minutes manually cleaning up half-edited files and orphaned DNS entries. Wrapping the routine in `transact { ... }` with one `errdefer web.delete("/dns/" + rec.id)` reduced 90 lines of nested `try/catch` cleanup code to 12 lines — and made failed runs leave zero trace.

---

### 7. Network & Agent Protocols Without Byte-Slicing Nightmares
*(First-Class Sans-I/O Protocols: `protocol`, Binary `frame`, ABNF/EBNF `grammar`, `postpone`, `| crlf`)*

**The Analogy:** Writing protocol code mixed directly with sockets is like trying to play chess while simultaneously manufacturing the board. **Sans-I/O** ("without input/output") separates the *rules of the game* (pure state machine + declarative packet definitions) from the *wire* (TCP sockets, stdio pipes, or simulated test harnesses).

**The Simple Idea:** StateScript lets you describe binary packets (`frame`) and text wire formats (`grammar` in standard RFC **ABNF** or **EBNF**) right inside your protocol file — with zero ugly `\r\n` escape soup (`<<<$http ... http>>> | crlf(body)`). Your protocol never touches raw sockets directly: it simply declares what events it `accept`s and what messages it `emits`. The exact same compiled `.wasm` binary can run over live TCP, child-process stdio, or a deterministic simulator.

**Under the Hood:**
- **Declarative Framing & Grammars:** Binary `frame` specs (`u4`, `u8`, `u16be`, `u32be`, `bytes[len]`, `max_bytes`) and streaming `parse.prefix(Grammar)` handle arbitrary **TCP fragmentation** (even 1 byte per packet!) and return `{ needMore: true }` until a complete message arrives.
- **Exhaustiveness & `postpone`:** Declaring `accept` events makes the compiler statically verify that *every* state explicitly handles every possible incoming event. Using `postpone` stashes an early/pipelined event in a FIFO buffer and replays it automatically upon entering the next state.
- **Deterministic Simulation (`statescript sim`):** Fuzzes your protocol with seeded random event orderings, chunk splits, and virtual timers — reproducing any crash identically from a single integer `--seed`.

> **User Story — Marcus, Systems & Agent Infra Engineer:**
> Marcus needed an **Agent Client Protocol (ACP)** client to drive coding agents over stdin/stdout JSON-RPC, plus an internal HTTP/1.1 health/control server over raw TCP. In StateScript, `packages/acp/client.st` is 160 lines of pure Sans-I/O protocol with an invariant proving prompts can never fire before session negotiation completes — tested live against real subprocesses, verified exhaustively by `statescript verify`, and importable by any team with a single `use acp/client`.

---

### 8. Concurrent Servers & Multi-Agent Systems With Zero Locks or Race Conditions
*(Actor / Flow-Based Programming `flow` with Semantic Edges)*

**The Analogy:** Instead of 50 chefs reaching into the same soup pot at once (shared mutable memory + locks), picture a well-run restaurant kitchen: waiters (`HttpConn`) take orders at individual tables, pass tickets onto a single order rail (`feeds`) for the head chef (`AppStore`), and a quiet expo tracker (`Metrics`) watches the finished tickets (`informs`) without ever slowing down the kitchen.

**The Simple Idea:** When multiple clients or agents need to share state (a counter, a chat room, a job queue, or a rate limiter), you wire small isolated machines together inside a `flow` block using plain-English relationship verbs (`feeds`, `informs`, `gates`, `cancels`, `supervises`, `exchanges`). Each machine processes one message at a time — eliminating race conditions and deadlocks by design.

**Under the Hood:**
- **Actor Model + Flow-Based Programming (FBP):** Each `machine` or `protocol` in a `flow` compiles into its own isolated `.wasm` module with private state.
- **Semantic Edge Safety:** Unlike generic message queues, StateScript's 8 edge verbs carry static compiler guarantees:
  - `feeds` (`>>`): bounded FIFO delivery.
  - `informs` (`~>`): non-blocking observer tap — the compiler **forbids** `overflow: "block"` so slow metrics/loggers can *never* backpressure production traffic.
  - `gates`: release-gate dependency — statically checked for **gate-deadlock cycles** at compile time.
  - `cancels` / `supervises` / `compensates` / `exchanges` (`<->`): cascading cancellation, OTP-style restarts, Saga compensation, and bidirectional request/reply.
- **Durable Singleton Actors + Per-Socket Pools:** `statescript serve app.st --port 8080 --snapshot store.json` automatically boots singleton actors (`AppStore`, `Metrics`), spawns one isolated `LiveMachine` WASM instance per TCP socket (~379,000 raw steps/sec on Node 22), routes `connId`-tagged replies back to the exact socket (or broadcasts if untagged), and persists actor state across restarts.

```mermaid
flowchart LR
  C1["TCP Socket 1 (HttpConn .wasm)"] ==>|"feeds (ask)"| STORE["Singleton AppStore (.wasm)"]
  C2["TCP Socket 2 (HttpConn .wasm)"] ==>|"feeds (ask)"| STORE
  STORE ==>|"feeds (reply by connId)"| C1
  STORE ==>|"feeds (reply by connId)"| C2
  STORE -.->|"informs (non-blocking)"| METRICS["Metrics Observer (.wasm)"]
  STORE --- SNAP[("store.json Snapshot")]
```

> **User Story — Sam, Indie SaaS Founder:**
> Sam wanted a lightweight stateful API server with persistent counters, live metrics, and zero external Redis/Docker setup. Using `examples/13-actor-http-server.st` (importing `use ./lib/http`), Sam runs a 3-actor HTTP/1.1 server directly over raw TCP that handles >4,300 req/s on a single Node 22 core, guarantees zero lost updates across concurrent `POST` requests, and survives server restarts via `--snapshot store.json`.

---

### 9. Embedded Code, JSON, SQL, and Regexes With Zero Backslash Nightmares
*(Zero-Escape Raw Blocks: `<<<tag ... tag>>>` and `<<<$tag ... tag>>>`)*

**The Analogy:** Escaping quotes inside strings (`"{\"msg\":\"hello \\\"world\\\"\\n\"}"`) is like trying to whisper a secret through five layers of bubble wrap. StateScript's tagged raw blocks are a **clear glass box**: you pick any label (`json`, `sql`, `ts`, `re`, `http`), drop your content inside untouched, and close with the matching label.

**The Simple Idea:** Anytime you need to embed JSON, SQL queries, regular expressions, HTTP headers, or generated TypeScript/Python code, wrap it in `<<<tag ... tag>>>`. No escaping quotes, no escaping backticks, no escaping backslashes — and multi-line blocks automatically strip leading indentation so your code stays neatly aligned. Add `$` (`<<<$tag ... tag>>>`) only when you explicitly want `${expr}` interpolation.

**Under the Hood:**
- **Collision-Proof Delimiters:** Because the closing marker must match your chosen tag (`ts>>>`, `json>>>`, `sql>>>`), nested triple quotes, Markdown fences (` ``` `), and template backticks never collide.
- **Common-Minimum-Indent Dedent:** Multi-line blocks automatically compute and strip the shared leading indentation while preserving internal relative indentation (e.g., nested code blocks or YAML).
- **Huge LLM Reliability Win:** Escaping errors inside nested strings are one of the most common syntax failures when AI agents generate code or patches. Raw-by-default tagged blocks eliminate them completely.

> **User Story — Tessa, Developer Tools Engineer:**
> Tessa builds an AI refactoring agent that writes TypeScript patches, SQL migrations, and regex patterns into target repositories. Previously, 1 in 8 generated tool calls failed with unterminated strings or mangled `\n` escapes. With StateScript's `<<<ts ... ts>>>` and `<<<re ... re>>>` blocks, generated patches pass syntax validation cleanly on the first attempt and remain readable in code review.

---

### 10. Production Observability, Testing, Docs, and TypeScript Interop — Built In From Line One
*(`test`, `doc`, `bindgen`, `lsp`, OpenTelemetry, Sticky `flags`, Hash-Chained Audit Journal)*

**The Analogy:** Most languages hand you a bare engine and tell you to buy the dashboard, airbags, black-box recorder, owner's manual, and diagnostic scanner from seven different vendors. StateScript ships the **entire cockpit factory-installed**.

**The Simple Idea:** You write unit tests right inside your `.st` file (with instant virtual clocks so a 24-hour timeout test runs in 1 millisecond), auto-generate live Markdown docs with Mermaid diagrams, get full IDE autocomplete/hover/rename via a built-in language server, automatically get OpenTelemetry traces and tamper-evident audit logs, and generate strongly-typed TypeScript wrappers with one command.

**Under the Hood:**
- **Inline `test` Blocks & Virtual Clocks:** `test "..." { ... }` blocks run with `statescript test` (mocking shell/web calls and fast-forwarding timers via `run.advance(24h)`), and are **completely stripped from production `.wasm` binaries**.
- **Tamper-Evident Hash-Chained Journal:** Every init, state transition, event refusal, flag exposure, and schema migration is appended to a SHA-256 **hash chain** (`verifyJournal` detects any single tampered entry). Refused events produce **actionable refusals** listing the current state and allowed events.
- **Zero-Instrumentation OpenTelemetry & Sticky Feature Flags:** `traceId`/`parentSpanId` persist automatically across multi-day pauses (with `sealed var` and `secret` values scrubbed automatically). **Sticky flags** (`flags.bool`, `flags.str`) pin their evaluated value per workflow run into the snapshot so an in-flight workflow never flips behavior mid-flight when a flag changes.
- **Typed Interop (`statescript bindgen`) & LSP (`statescript lsp`):** `bindgen` inspects any `.wasm` manifest and emits an executable, strongly-typed TypeScript wrapper (`State`, `Event`, `Inputs`, `init`, `step`, `createLive`, `migrate`). `statescript lsp` provides zero-dependency Language Server Protocol support (plus a native Panic Nova editor extension).

> **User Story — Liam, Engineering Manager:**
> Liam's TypeScript web app needed to embed a compliance-critical onboarding workflow compiled by a separate risk team. Instead of maintaining hand-written DTOs and brittle REST glue, the risk team runs `statescript verify` + `statescript doc` + `statescript bindgen onboarding.st --inline -o onboarding.ts`. Liam imports `initOnboarding` and `stepOnboarding` directly into his TypeScript backend with full autocomplete on every state and event, automatic OpenTelemetry spans, and cryptographic audit trails for every customer run.

---

## Conclusion: Why StateScript Is Ideal for X, Y, and Z

Individually, many languages have pieces of this story: Go has great concurrency, Python has quick scripts, Temporal has durable workflows, Rust has safety, and Lean 4 has formal proofs. **StateScript's unfair advantage is that all ten pillars live in one tiny, cohesive language that compiles to a single sandboxed `.wasm` binary.**

```mermaid
flowchart TD
  SS["StateScript (.st -> ~20 KB .wasm)"]
  SS --> X["X: AI Agent Code Mode"]
  SS --> Y["Y: Durable Workflows & Automation"]
  SS --> Z["Z: Verified Network & Agent Protocols"]
  X --> X1["Zero ambient I/O + SSRF blocklist + fuel budgets + 90% fewer tokens"]
  Y --> Y1["Tiny JSON snapshots + transact/errdefer + repeat backoff/jitter + migrate"]
  Z --> Z1["Sans-I/O ABNF/frame codecs + lock-free Actors + verify + Lean 4 / TLA+"]
```

- **Why StateScript is ideal for X — AI Agent Code Mode:** Agents shouldn't execute arbitrary ambient Bash or burn 40,000 tokens reading raw logs. StateScript gives agents a *native*, token-compact pipeline language with zero-escape raw blocks (`<<<tag>>>`), strict capability manifests, hard `within` budgets, and guaranteed termination (no `while true` accidents).
- **Why StateScript is ideal for Y — Durable Workflows & Operations Automation:** Operations code shouldn't require a Kubernetes cluster just to wait 24 hours for an approval or retry an API safely. StateScript gives you snapshot durability, automatic state + filesystem rollback (`transact`/`sandbox`), Saga compensation (`errdefer`), storm-proof `repeat` retries, and `migrate from vN` upgrades in a single portable file.
- **Why StateScript is ideal for Z — Portable, Verified Network & Agent Protocols:** Protocol bugs are expensive and notoriously hard to reproduce. StateScript lets you express protocols (HTTP/1.1, ACP, binary RPC) declaratively with `frame` and ABNF/EBNF `grammar`, compose concurrent actors safely via `flow`, fuzz them deterministically with `sim`, and mathematically prove their invariants with `verify`, Lean 4, and TLA+ — then embed the resulting `.wasm` anywhere via `bindgen`.

**Bottom line:** StateScript makes the *safe, durable, verifiable* way to write software also the *shortest and easiest* way to write it.

---

## Appendix A: Terminology & Concepts Glossary

| Term | Plain-English Explanation |
| :--- | :--- |
| **ABNF / EBNF** | **Augmented / Extended Backus–Naur Form** — standard formal notations used in internet RFCs (like HTTP, SMTP, URI) to precisely specify text syntax rules without brittle regular expressions. |
| **ACP (Agent Client Protocol)** | An open JSON-RPC 2.0 protocol for editors, harnesses, and orchestrators to communicate with AI coding agents over stdio/NDJSON (`initialize`, `session/new`, `session/prompt`, `session/update`, permission requests). |
| **Actor Model** | A concurrency pattern where independent units ("actors") keep completely private state and communicate only by sending messages to each other's mailboxes — eliminating shared-memory locks and data races. |
| **Argv-Safe** | Passing a command and its arguments directly as an array of strings to the OS (`execFile`) rather than concatenating them into a shell string — completely preventing shell injection and whitespace-splitting bugs. |
| **Backpressure** | Flow control that prevents a fast producer from overwhelming a slow consumer with unbounded queued data. In StateScript `flow`, `informs` edges are statically guaranteed never to apply backpressure to producers. |
| **Capability / OCap** | **Object-Capability security** — a security model where code has zero default ("ambient") permissions and can only perform actions (`fs`, `web`, `sh`, `sql`) explicitly declared and granted as unforgeable capability tokens. |
| **CRLF** | **Carriage Return + Line Feed (`\r\n`)** — the required line-ending sequence in classic internet text protocols such as HTTP/1.1, SMTP, IMAP, IRC, and Redis RESP. |
| **Durable Execution** | Code whose progress survives process crashes, restarts, and multi-day pauses by persisting its execution state to storage and resuming cleanly later. |
| **Exponential Backoff** | Increasing the wait time exponentially between retries (e.g., `2s → 4s → 8s → 16s`, up to a `cap`) so a struggling downstream service has time to recover. |
| **FBP (Flow-Based Programming)** | Designing applications as networks of independent black-box processes ("nodes") connected by explicit data/control wires (`feeds`, `informs`, `gates`, etc.). |
| **Formal Verification** | Using mathematics and automated logic tools (model checkers, theorem provers, SMT solvers) to prove that software obeys rules across *all* possible paths — not just a handful of manual test cases. |
| **Fuel** | A deterministic counter of computation steps executed inside WebAssembly, allowing hosts to cap CPU usage cleanly and preempt runaway code. |
| **Hash-Chained Journal** | An append-only log where each entry includes a cryptographic SHA-256 hash of the previous entry — making any retroactive alteration or deletion immediately detectable. |
| **Invariant / Liveness** | An **invariant** (safety property) is something that must *always* hold ("bad things never happen"); **liveness** (`eventually`) is something that must *ultimately* happen ("good things eventually happen, no infinite stalls"). |
| **Jitter** | Adding controlled randomness to retry timers so thousands of failing clients spread out their reconnection attempts instead of striking a recovering server simultaneously (preventing **reconnect storms / thundering herds**). |
| **Lean 4** | A modern functional programming language and interactive theorem prover used to write machine-checked mathematical proofs about programs and state machines. |
| **LIFO** | **Last-In, First-Out** — the unwinding order of `defer` and `errdefer` hooks (the most recently acquired resource is cleaned up first). |
| **Livelock** | A bug where a system keeps transitioning between states forever without making progress toward a terminal or `eventually` goal. |
| **LSP (Language Server Protocol)** | The standard JSON-RPC protocol editors (Nova, VS Code, Neovim, Zed) use to get live diagnostics, autocomplete, hover docs, go-to-definition, and symbol rename from a language compiler. |
| **Model Checker** | An automated verification tool (`statescript verify`) that exhaustively explores reachable states of a state machine to confirm invariants/liveness or produce a concrete counterexample trace. |
| **OpenTelemetry (OTel)** | The industry-standard open framework for distributed tracing (spans, `traceId`) and metrics across services. |
| **Saga Pattern** | Managing multi-step operations across external services by pairing each forward action with a compensating undo action (`errdefer`) that runs if a later step fails. |
| **Sans-I/O** | An architecture where protocol parsing and state transitions are written as pure, deterministic logic with zero direct socket or file calls — making protocols trivially portable, testable, and verifiable. |
| **SMT-LIB2 / Z3** | **Satisfiability Modulo Theories** — a standard logic format (`SMT-LIB2`) solved automatically by theorem-proving engines like Microsoft **Z3** and **CVC5**. |
| **Snapshot** | A tiny, human-readable JSON record capturing a statechart's current state name, active parameters, durable `var` bindings, pinned flags, and audit journal. |
| **SSRF** | **Server-Side Request Forgery** — an attack where untrusted code tricks a server into sending HTTP requests to internal networks, `localhost`, or cloud instance metadata services (`169.254.169.254`). |
| **Statechart** | An enhanced state machine supporting entry/exit hooks, guarded event transitions, state-scoped variables/parameters, and timers. |
| **Sticky Feature Flag** | A feature flag whose evaluated value is pinned per workflow run inside its snapshot so long-running jobs don't change behavior halfway through execution. |
| **TLA+** | **Temporal Logic of Actions** — a formal specification language created by Leslie Lamport for verifying concurrent and distributed systems. |
| **Totality** | The property that a function or handler is guaranteed to terminate in finite steps for every valid input (preserved in StateScript by omitting unbounded `while` loops). |
| **WebAssembly (WASM)** | A compact, portable, memory-safe binary instruction format that runs in isolated sandboxes at near-native speed across servers, browsers, and edge platforms. |

---

## Appendix B: Five Ideal, Well-Commented StateScript Examples

### Example 1 — AI Agent Repository Audit (Token-Saving Pipeline + Raw Blocks + Budgets)
*Demonstrates: capability sandboxing (`use fs`), `fs.glob`, unified `|` pipes with `.` implicit subject, `select`, `group`, `within` resource budgets, and optional chaining `?.`.*

```js
/// Audits a TypeScript codebase inside a strict CPU/call budget and returns
/// a compact JSON summary (hundreds of bytes instead of megabytes of raw files).
use fs

summary = within { fuel: 50000, calls: 200, time: 5s } {
  // Discover all TypeScript source files under `src/` (automatically skips `.git` & `node_modules`)
  files = fs.glob("src/**/*.ts")
    | map(fs.read)                          // Read each file into { path, text, lines, bytes }
    | where(.lines > 100)                   // Focus only on substantial modules

  // Project only the fields the agent actually needs (massive token savings!)
  largest = files
    | select("path", "lines", "bytes")
    | sort(-.lines)
    | take(5)

  // Count how many files mention TODO vs FIXME using implicit-subject `.`
  todoCount = files | where(.text.has("TODO")) | len
  totalLines = files | sum("lines")

  {
    scannedFiles: files.len,
    totalLines: totalLines,
    filesWithTodos: todoCount,
    topFiveLargest: largest,
    heaviestFile: largest[0]?.path ?? "none",
  }
}

return summary
```

---

### Example 2 — Verified Durable Deploy Workflow (`invariant`, `eventually`, `repeat`, `transact`, `errdefer`)
*Demonstrates: formal safety/liveness rules checked by `statescript verify` & Lean 4, durable `repeat` with exponential backoff + anti-storm jitter, `transact` + `errdefer` Saga rollback, and human approval pause/resume.*

```js
/// Production deployment workflow with exhaustive safety/liveness verification,
/// automatic backoff + jitter retries, and transactional Saga rollback.
use fs, sh, web

input sha: str
var approved = false
var attempts = 0

// Safety invariant: NEVER enter `deploying` without explicit human approval!
invariant !(inState(deploying) && !approved)
ensure attempts <= 3
// Liveness goal: every path must eventually terminate (no livelock loops!).
eventually inState(done) || inState(aborted) || inState(timedOut)

state testing {
  attempts += 1
  res = try $`npm test`
  if res.ok { -> review }

  // Retry up to 3 attempts with exponential backoff (5s -> 10s) and ±20% jitter
  repeat after 5s backoff 2x cap 30s jitter 20% max 3 -> aborted
}

state review {
  // Pauses durably as a ~400-byte JSON snapshot until an event or 24h timer arrives
  on approve {
    approved = true
    -> deploying
  }
  on reject -> aborted
  after 24h -> timedOut
}

state deploying {
  // Atomic transaction: rolls back durable state + file edits AND runs `errdefer` on any `?` failure
  outcome = transact {
    slot = web.post("https://deploy.example.com/slots", { sha: sha })?
    // Saga compensation: automatically release the remote slot if the deploy script fails
    errdefer web.delete("https://deploy.example.com/slots/" + slot.json.id)

    fs.write(".deploy-sha", sha)
    $`./scripts/rollout.sh $sha`?
    "shipped"
  }

  if outcome.ok { -> done }
  -> aborted
}

final state done
final state aborted
final state timedOut
```

---

### Example 3 — Zero-`\r\n` HTTP/1.1 Wire Codec (`grammar : abnf`, `fn`, `<<<$http>>> | crlf`)
*Demonstrates: RFC 5234 ABNF streaming prefix parsing (`parse.prefix`), pure native WASM `fn` helpers, implicit-subject pipe methods (`.lower().starts(...)`), and visual CRLF-normalized raw blocks.*

```js
/// Reusable HTTP/1.1 codec module (`examples/lib/http.st`) — zero `\r\n` escapes anywhere!

// Declarative RFC 5234 ABNF grammar matching request line + headers + blank line.
grammar HttpHead : abnf { max_bytes: 8kb } <<<abnf
  http-head   = method SP target SP "HTTP/" version CRLF headers CRLF
  method      = 1*ALPHA
  target      = 1*VCHAR
  version     = DIGIT "." DIGIT
  headers     = *(header-line CRLF)
  header-line = 1*VCHAR *(SP / HTAB / VCHAR)
abnf>>>

// Native WASM helper: finds Content-Length case-insensitively without regexes.
fn parseContentLength(headers: str) -> int {
  hit = headers | lines | find(.lower().starts("content-length:"))
  if hit { return int(hit.after(":").trim()) }
  return 0
}

// Incrementally parses one complete HTTP/1.1 request from a raw TCP buffer.
// Survives 1-byte TCP fragmentation and preserves trailing bytes for keep-alive/pipelining.
fn tryReadRequest(buf: str) {
  parsed = buf | parse.prefix(HttpHead)
  if !parsed.ok {
    if parsed.needMore { return { status: "needMore" } }
    return { status: "bad" }
  }
  cl = parseContentLength(parsed.headers)
  if parsed.rest.byteLen < cl { return { status: "needMore" } }

  return {
    status: "ok",
    req: {
      method: parsed.method,
      target: parsed.target,
      body: parsed.rest.slice(0, cl),
      keepAlive: !parsed.headers.lower().has("connection: close"),
    },
    rest: parsed.rest.slice(cl),
  }
}

// Formats a wire-ready HTTP/1.1 response visually: `crlf(body)` converts the header block
// to CRLF, adds the blank CRLF separator, and appends `body` verbatim (exact byteLen!).
fn formatResponse(status: str, contentType: str, body: str, keepAlive: bool = true) -> str {
  conn = keepAlive ? "keep-alive" : "close"
  <<<$http
    HTTP/1.1 ${status}
    Content-Type: ${contentType}
    Content-Length: ${body.byteLen}
    Connection: ${conn}
  http>>> | crlf(body)
}
```

---

### Example 4 — Lock-Free Multi-Client Actor Web Server (`flow` + `protocol` + `machine` + `use ./lib/http`)
*Demonstrates: module imports, per-socket isolated `.wasm` protocol, singleton shared actor with serialized FIFO mailbox, non-blocking `informs` observer, `match` routing, `postpone`, and durable `--snapshot` persistence.*

```js
/// Run live with: `node src/cli.ts serve examples/13-actor-http-server.st --port 8080 --snapshot store.json`
use ./lib/http

// Singleton shared actor: processes requests strictly one-at-a-time (zero locks, zero races).
machine AppStore {
  var totalHits = 0
  var items = []
  invariant totalHits >= 0

  state ready {
    on ask(req) {
      totalHits += 1
      match req {
        { method: "GET", target: "/hits", connId } =>
          emit reply({
            connId: connId,
            status: "200 OK",
            type: "application/json",
            body: json.encode({ totalHits: totalHits, items: items.len }),
          })

        { method: "POST", target: "/items", connId, body } => {
          items = [...items, body]
          emit reply({
            connId: connId,
            status: "201 Created",
            type: "application/json",
            body: json.encode({ added: body, count: items.len }),
          })
        }

        { connId } =>
          emit reply({ connId: connId, status: "404 Not Found", type: "text/plain", body: "Not Found\n" })
      }
    }
  }
}

// Non-blocking observer tapped via `informs` (statically guaranteed never to slow down `store`).
machine Metrics {
  var repliesObserved = 0
  state observing {
    on record(res) { repliesObserved += 1 }
  }
}

// Spawned automatically per TCP socket with an injected `connId`.
protocol HttpConn {
  input connId: str
  accept connected(peer), data(chunk), reply(res), closed
  emits ask(req), send(bytes), close

  var buf = ""
  var keepAlive = true

  state reading {
    on connected(peer) { buf = "" }
    on data(chunk) {
      buf = buf + chunk
      match http.tryReadRequest(buf) {
        { status: "needMore" } => { }
        { status: "bad" } => {
          emit send(http.formatResponse("400 Bad Request", "text/plain", "Bad Request\n", false))
          emit close
          -> closed
        }
        { status: "ok", req, rest } => {
          buf = rest
          keepAlive = req.keepAlive
          emit ask({ connId: connId, method: req.method, target: req.target, body: req.body })
          -> awaitingReply
        }
      }
    }
    on reply(res) { postpone }
    on closed -> closed
    after 15s { emit close } -> closed
  }

  state awaitingReply {
    on reply(res) {
      emit send(http.formatResponse(res.status, res.type, res.body, keepAlive))
      if !keepAlive { emit close; -> closed } else { -> reading }
    }
    on data(chunk) { postpone }      // Stash pipelined bytes until back in `reading`
    on connected(peer) { }
    on closed -> closed
    after 5s { emit close } -> closed
  }

  final state closed
}

// Actor topology wiring sockets <-> shared store -> observer:
flow ActorWebServer {
  store   = AppStore()
  metrics = Metrics()
  conns   = HttpConn()

  conns.ask   feeds   store.ask
  store.reply feeds   conns.reply
  store.reply informs metrics.record
}
```

---

### Example 5 — SQLite-Backed Durable Workflow with Hot `migrate from v1` Upgrade & Package Import
*Demonstrates: `version v2`, `migrate from v1` hot snapshot upgrade, `use sql` (native `node:sqlite`), `use acp/client` package import, and record spread `{ ...base, ... }`.*

```js
/// v2 of an AI code-review workflow that smoothly upgrades paused v1 snapshots
/// and persists review findings in a zero-dependency SQLite database.
version v2
use sql
use acp/client

input repo: str = "."
var reviewCount = 0
var maxReviews = 5

invariant reviewCount <= maxReviews

// Live schema upgrade: transforms paused v1 snapshots in place without restarting!
migrate from v1 {
  maxReviews = 10
  -> ready
}

state ready {
  on review(question) {
    // Build a valid ACP JSON-RPC 2.0 prompt payload via the imported `acp/client` package
    payload = client.promptRequest(reviewCount + 1, "sess-main", question)

    // Persist the audit record directly in local SQLite (`node:sqlite`, zero npm deps)
    sql.exec("CREATE TABLE IF NOT EXISTS reviews (id INTEGER PRIMARY KEY AUTOINCREMENT, repo TEXT, payload TEXT)")
    sql.exec("INSERT INTO reviews (repo, payload) VALUES (?, ?)", [repo, payload])

    reviewCount += 1
    if reviewCount >= maxReviews { -> archived }
  }

  on close -> archived
}

final state archived
```
