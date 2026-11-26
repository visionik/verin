# StateScript: One Small Language for Durable Workflows, AI Agents, and Verifiable Systems

> **Individually, many tools have pieces of this story: Go has great concurrency, Python has quick scripts, Temporal has durable workflows, Rust has safety, and Lean 4 has formal proofs. StateScript's unfair advantage is that all ten pillars live in one tiny, cohesive language that compiles to a single sandboxed `.wasm` binary.**

---

## TL;DR

Today's software teams glue together five completely different worlds just to ship everyday automation, AI agents, and backend services: fragile shell scripts, ad-hoc Python or TypeScript glue, heavyweight workflow servers, hand-rolled network parsers, and external container sandboxes. Every seam between those tools leaks bugs, security holes, operational overhead, and wasted AI budget.

**StateScript** replaces that patchwork with **one small, readable language** designed for both humans and AI agents. Every StateScript file compiles directly into a standalone **WebAssembly (`.wasm`)** binary — a tiny, portable program format originally built for web browsers that runs almost anywhere in microseconds inside a **sandbox** (a locked virtual cage that blocks access to files, networks, and commands unless you explicitly hand it permission).

Here is what you get in one 20–30 KB file:

- **For AI Agents:** Safe by construction — zero **ambient access** (no silent, automatic access to your disk or network just because the program is running), strict CPU/time budgets, and **structured pipelines** (chaining step-by-step data operations like `read → filter → pick columns → count` directly on real structured records such as tables and objects, rather than brittle text scraping). An agent can crunch megabytes of logs down to a 300-byte summary before an AI model ever spends **tokens** (the chunks of text AI models read, think about, and bill for).
- **For Durable Workflows:** **Durable execution** (code whose progress survives server crashes, restarts, and multi-day pauses) without needing a complex distributed workflow cluster. Pause for seconds, hours, or weeks as a tiny **JSON** (the standard human-readable text format for structured data) bookmark, automatically undo failed multi-step operations, and upgrade paused jobs in place when you ship new code.
- **For Network & Agent Protocols:** Write real network and agent protocols — like web servers speaking **HTTP/1.1** over raw **TCP** (the internet's low-level byte-stream transport) or coding-agent links over **stdio** (standard input/output text streams between programs) — as pure, lock-free **state machines** (programs built from explicit named steps and allowed transitions) that run concurrently without data corruption.
- **For Engineering Leaders:** Built-in **formal verification** (using math and automated checkers to test *every* possible execution path before code ships), 1:1 export to academic proof assistants (**Lean 4**, **TLA+**, and **Z3**), tamper-evident audit logs, automatic performance tracing, and strongly typed TypeScript wrappers — all built in with zero third-party runtime dependencies.

```mermaid
flowchart LR
  SRC["Single .st Source File"] --> COMP["StateScript Compiler"]
  COMP --> WASM["Tiny Sandboxed .wasm Binary"]
  COMP --> VER["Automated Checker + Lean 4 / TLA+ / Z3"]
  COMP --> DOC["Auto-Generated Docs + Diagrams + TS Bindings"]
  WASM --> A["AI Agent Code Mode"]
  WASM --> B["Durable Workflows & Automation"]
  WASM --> C["TCP / HTTP / Agent Protocol Servers"]
```

---

## The Problems StateScript Solves

Before diving into how StateScript works, it helps to recognize the four recurring pain points that push engineering teams into duct-taped architectures today.

### 1. The Glue-Code Tax
A "simple" automation job almost always starts as a 20-line Bash script. Next week it needs structured JSON parsing (add Python or `jq`). The week after, an API flakes out and it needs retries with **backoff** (waiting progressively longer between retries — add a wrapper library). Then it needs a human approval step that pauses overnight (add a database plus a **cron job**, a scheduled background timer, or stand up a whole workflow server). Finally come secrets handling and **observability** (logs and traces showing what a running system actually did). By month three, 15 lines of business logic live buried inside 1,500 lines of brittle infrastructure glue.

### 2. The AI Agent Safety & Context Crisis
AI coding and operations agents want to run code to inspect repositories, query APIs, edit files, and trigger deployments. Handing an AI agent raw Bash or Python creates two opposite failures:
- **Too dangerous:** One confused command can leak secrets, delete files, call **cloud metadata endpoints** (hidden internal URLs inside AWS or Google Cloud servers that hand out admin credentials to any local process that asks), or spin in an infinite loop burning CPU and API dollars.
- **Too noisy:** Dumping raw shell output or huge files directly into an AI model's **context window** (its working-memory limit) burns tens of thousands of tokens and noticeably degrades reasoning accuracy.

### 3. Fragile Long-Running Workflows & "Replay Hell"
Ordinary programs assume they run from line 1 to line 100 in one uninterrupted sitting. When a workflow needs to pause 24 hours for human review or survive a server reboot mid-retry, many workflow engines rely on **event-sourcing replay** — re-running your entire function from line 1 every single time it wakes up, feeding back recorded past results. If you edit one `if` statement or accidentally read the **wall clock** (the real-world system time), replay breaks with infamous `NonDeterminismError` crashes across every in-flight job.

### 4. Untestable Protocols & Silent Concurrency Bugs
Network servers, webhooks, and multi-agent tools fail at the seams: TCP network packets arrive sliced mid-word; messages show up out of order before login finishes; two simultaneous clients overwrite the same variable at the exact same instant (a **shared-memory race condition**); or a thousand disconnected clients retry at the exact same millisecond after an outage, knocking the server right back offline (a **reconnect storm**). Traditional spot-check tests rarely catch these failures before production.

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

Each capability below is designed to feel effortless on day one — and mathematically rigorous when the stakes are high.

---

### 1. Software That Remembers Where It Left Off — Without Replaying History
*(Every File Is a Durable `.wasm` Statechart)*

**The Analogy:** Imagine reading a 500-page novel. Replay-based workflow engines force you to re-read the book from Page 1 every time you pick it back up — and panic if anyone fixed a typo on Page 42. StateScript simply **puts a bookmark on Page 312** along with a sticky note of the two variables you care about.

**The Simple Idea:** Whether you write a 3-line quick script or a 14-day approval workflow, StateScript models your program as a **state machine** (a clear set of named steps and the allowed moves between them). When a workflow waits for a timer, a webhook, or a human click, it **serializes** (converts from live memory into storable text) a tiny JSON **snapshot** — just the current state name and its active variables — and goes completely to sleep using zero CPU or RAM. Days later, any fresh server loads that snapshot and resumes on the exact next line.

```js
state review {
  // Pauses as a ~400-byte JSON bookmark using zero CPU until an event or 24h timer arrives
  on approve -> deploying
  on reject  -> aborted
  after 24h  -> timedOut
}

// Upgrading paused v1 workflows in place when you ship v2 — zero replay crashes:
migrate from v1 {
  maxRetries = 5
  -> review
}
```

**Under the Hood:** Every `.st` file compiles to a standalone WebAssembly binary following the **Outer Machine Rule**:
- **Level 1 (Scripts):** Top-level statements compile into an implicit single state (`__main__`) that runs and finishes immediately. Zero boilerplate.
- **Level 2 (Statecharts):** Top-level `input`, `var`, and `state` declarations define an explicit **statechart** (an enhanced state machine with entry/exit hooks, state-local parameters, and durable timers). Scoped `var` bindings save automatically while their state is active and vanish cleanly on exit.
- **Hot Code Upgrades (`migrate from vN`):** When you deploy v2 while thousands of v1 snapshots are paused waiting for approvals, a `migrate from v1 { ... }` block upgrades those snapshots in place without breaking a single running job.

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
> Maya built a production release pipeline that runs tests, posts a Slack approval card, waits up to 24 hours for an on-call engineer, and then deploys. Previously, restarting the **CI worker** (automated build/test server) mid-wait killed pending approvals, and upgrading pipeline code broke in-flight jobs. With StateScript, her workflow pauses as a 400-byte JSON snapshot in **SQLite** (a lightweight single-file database), survives restarts effortlessly, and uses `migrate from v1` to upgrade 60 paused releases cleanly during a Friday deploy.

---

### 2. Loops That Never Hang and Retries That Never Cause Outages
*(Total Control Flow, Self-Contained `repeat` / `retry`, and Reusable `policy` — Intentionally No `while`)*

**The Analogy:** An unbounded `while` loop is a car with no fuel gauge and no brakes — handy until an AI agent accidentally bricks the gas pedal. StateScript replaces `while` with two safer vehicles: a **fixed-lap track** (`for x in 0..n`) for quick local work, and a **scheduled courier with staggered departure times** (`repeat { ...; until cond; retry(...) }`) for polling and retries.

**The Simple Idea:** StateScript deliberately leaves out unbounded `while` loops so runaway infinite loops cannot happen by accident. Instead:
- For data processing and local iteration, you use `match` (pattern matching), bounded ranges (`0..10`, `1..=5`), and early-stopping pipeline verbs (`takeWhile`, `find`).
- For polling, **cursor pagination** (fetching API results page by page), and flaky network calls, you write a self-contained `repeat { ... }` block where `until` clearly marks the stop condition and `retry(...)` — or a reusable `policy` — sets the schedule and fallback.

```js
// Define a reusable retry policy once (can be derived, bundled, or imported across files):
policy fastBackoff = retry(after: 2s, backoff: 2x, cap: 30s, jitter: 20%, max: 5)

// Attempt 1 runs immediately (t = 0), slows down 2s -> 4s -> 8s (cap 30s),
// spreads clients by ±20% to prevent reconnect storms, and survives restarts mid-wait:
var res = { ok: false }
repeat {
  res = web.get("https://api.example.com/health")
  until res.ok
  retry under fastBackoff
} else {
  res = { ok: false, error: "downstream unreachable" }
}
```

**Under the Hood:**
- **Totality:** Because handlers contain no unbounded `while` loops, every individual step is a **total function** — mathematically guaranteed to finish in finite steps. This keeps formal verification tractable and stops AI agents from accidentally writing infinite loops.
- **Automatic Statechart Lowering:** **Lowering** (also called *desugaring*) means the compiler automatically translates clean shorthand syntax into simpler underlying state-machine steps. A `repeat` block compiles directly into ordinary durable states: attempt 1 fires immediately at `t = 0`, waits only happen between retries, and variables carried across retries are saved automatically inside the durable snapshot.
- **Exponential Backoff & Anti-Storm Jitter:** **Exponential backoff** multiplies wait time on each failure (`2s → 4s → 8s → ...`, capped at `cap: 30s`). **Jitter** adds controlled randomness (`20%` or `500ms`) derived from a **SHA-256 hash** (a deterministic digital fingerprint) of each run's unique `traceId` — preventing **reconnect storms** (also called *thundering herds*, where thousands of disconnected clients slam a recovering server at the exact same millisecond) while staying 100% **deterministic** (producing identical, repeatable results every run) in tests when given a seed.

```mermaid
stateDiagram-v2
  [*] --> attempt: Run immediately (t = 0)
  attempt --> nextStep: until res.ok
  attempt --> fallback: max attempts reached
  attempt --> wait: Retry needed
  wait --> attempt: after 2s x 2^n (cap 30s, jitter 20%)
```

> **User Story — Devon, SRE:**
> During a brief database hiccup, 4,000 microservices simultaneously entered a hand-rolled `while` retry loop with a fixed 5-second sleep, hammering the recovering database every 5 seconds until it collapsed again. Moving health-check and reconnect logic to a shared StateScript `policy dbRetry = retry(after: 2s, backoff: 2x, cap: 30s, jitter: 25%, max: 8)` and `retry under dbRetry` spread those retries automatically across randomized windows — and survived container restarts mid-backoff without resetting attempt counts.

---

### 3. Catching Million-Dollar Bugs Before Code Ever Runs
*(Built-In Formal Verification: `invariant` / `ensure` / `eventually` → `verify` → Lean 4 / TLA+ / Z3)*

**The Analogy:** Normal unit tests are like walking into a 100-room building and checking five doorknobs to see if they are locked. StateScript's verifier is a **security robot that walks every hallway and tries every door handle** before you ever open the building to the public.

**The Simple Idea:** You write plain rules right inside your `.st` file — things that must *always* stay true ("never deploy without human approval") and things that must *eventually* happen ("every workflow must finish, abort, or time out — never get trapped forever"). With one command (`statescript verify`), StateScript explores *every reachable combination of states and events* and prints the exact shortest step-by-step trace if any rule can ever be broken.

```js
// Safety rules (must ALWAYS hold after every single step):
invariant !(inState(deploying) && !approved)
ensure attempts <= 3

// Liveness rule (every path must eventually finish — catches infinite stalls):
eventually inState(done) || inState(aborted) || inState(timedOut)
```

Running `statescript verify settlement.st` either confirms all reachable states are clean, or immediately hands you the shortest reproduction recipe:

```text
✗ Invariant violated: !(inState(settled) && !approved)
  Shortest trace (4 steps):
    1. init        -> pending   (approved=false)
    2. partialPay  -> reviewing (approved=false)
    3. after 10m   -> retrying  (approved=false)
    4. forceSettle -> settled   (approved=false)  <-- VIOLATION
```

**Under the Hood:** StateScript provides a four-rung verification ladder from the exact same source file:
1. **Static Safety Checks:** At compile time, catches unknown states, missing event handlers, undeclared permissions, and **trap states** (dead-end states a machine can enter but never leave).
2. **Runtime Invariants (`invariant` / `ensure`):** Compiled directly into the `.wasm` binary (`check_invariants()`) so rules are also checked live after every transition.
3. **Exhaustive Bounded Model Checking (`statescript verify`):** A **model checker** systematically walks the compiled `.wasm` state space using **Breadth-First Search (BFS)** — checking every 1-step path first, then every 2-step path, and so on — guaranteeing the **shortest counterexample trace** (the briefest concrete recipe proving a bug) and catching **livelocks** (infinite loops where the system stays busy moving between states without ever reaching an `eventually` goal).
4. **1:1 Formal Proof Exporters (`--emit-lean`, `--emit-tla`, `--emit-smt`):** Exports clean models to **Lean 4** (an interactive theorem prover for mathematical proofs over unbounded inputs), **TLA+** (Leslie Lamport's specification language for distributed systems), and **SMT-LIB2** (a universal math-logic format solved automatically by engines like **Z3** and **CVC5**).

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
> Priya's team built a payment-settlement workflow with retries, manual reviews, and cancellations. Every unit test passed. When they ran `statescript verify settlement.st`, the model checker explored 148 states in 40 milliseconds and caught a 4-step edge case: a late timer wakeup arriving right after a partial refund could push the machine into `settled` with `approved == false`. Fixing that single guard took 30 seconds — and prevented a double-payout incident.

---

### 4. Turning Firehoses of Data into Clean Answers — Without Burning AI Tokens
*(Unified `|` Structured Pipelines & Pull-Streaming with `.` Implicit Subject)*

**The Analogy:** Imagine asking an assistant to find the five heaviest packages in a 10,000-box warehouse. You don't haul all 10,000 boxes into your office so you can weigh them on your desk — you send the assistant to the warehouse with a scale and have them bring back only the five labels.

**The Simple Idea:** Traditional Unix pipes pass raw text between commands, forcing you to write fragile `awk`/`sed`/`grep` text-slicing incantations that break the moment a filename has a space. StateScript gives you **structured pipelines**: every step passes real typed data (lists, numbers, key-value records, or lazy byte streams) through one universal pipe symbol (`|`). Inside any pipeline step, a single dot (`.`) stands for "the current item," turning 30 lines of loops into one readable line.

```js
// 1. Pull-based streaming: stops on the FIRST "FATAL" line in a 10 GB log
//    and closes the file immediately — never loads the whole file into memory:
firstFatal = fs.read.stream("10gb.log") | lines | find(.has("FATAL"))

// 2. Structured pipeline: turns an entire repo into a tiny 5-item JSON summary for an AI agent:
heaviest = fs.glob("src/**/*.ts")
  | map(fs.read)
  | where(.lines > 200)
  | select("path", "lines")
  | sort(-.lines)
  | take(5)

// 3. Argv-safe shell command (never passes through /bin/sh, zero command-injection risk):
diffStats = $`git diff --numstat $branch` | lines | take(20)
```

**Under the Hood:**
- **Argv-Safe Shell Literals (`` $`...` ``):** Instead of gluing variables into a shell string (which causes command-injection vulnerabilities and whitespace bugs), StateScript compiles `` $`git diff --numstat $branch` `` into an **argv array** (a list of separate OS arguments passed directly to the program, bypassing `/bin/sh`). Variables are never word-split, and non-zero exit codes fail fast by default (**`pipefail`** — stopping immediately when an earlier stage fails).
- **Pull-Based Lazy Streaming (`fs.read.stream`, `web.get.stream`, `crypto.sha256.tap`):** Streams pull one small chunk at a time only when downstream code asks for it. As soon as `find(...)` or `take(3)` gets its answer, it immediately closes the **OS file descriptor** (the operating system's open-file handle) without reading the remaining gigabytes.
- **Context-Reducing Verbs:** Built-in WASM-compiled verbs (`where`, `map`, `select`, `sort`, `group`, `tally`, `take`, `takeWhile`, `dropWhile`, `find`, `any`, `all`, `sum`, `min`, `max`, `flat`, `chunk`) crunch massive datasets locally inside WASM and return only a compact JSON answer to the AI model's context window.

```mermaid
flowchart LR
  FILE["500 MB Log File (fs.read.stream)"] --> LINES["lines (lazy pull)"]
  LINES --> FILT["where (.has ERROR)"]
  FILT --> SEL["select (ts, service, msg)"]
  SEL --> GRP["tally (.service)"]
  GRP --> LLM["Tiny 300-Byte Summary -> AI Agent"]
```

> **User Story — Alex, AI Agent Platform Lead:**
> Alex's coding agent previously ran `grep` and `cat` via raw shell tools, burning ~35,000 prompt tokens per repository investigation and frequently overflowing its context window. Switching the agent's code sandbox to StateScript let it run the 6-stage structured pipeline above in 12 milliseconds — cutting token usage by 94% while improving answer accuracy.

---

### 5. Ironclad Security Borders Built Into the Binary Itself
*(Capability Sandboxing `use` + Embedded `.wasm` Manifest + Scoped `policy` & `under` Governance)*

**The Analogy:** Most programming languages hand every script a master key to the entire building and hope it behaves. StateScript uses **hotel keycards**: a script's card only opens the exact rooms declared at line 1 (`use web`), expires after a strict time and compute budget (`under budget(fuel: 5000, time: 3s) { ... }`), can narrow itself further for untrusted sub-steps (`under caps(fs: "ro") { ... }`), and never lets anyone photocopy the master PIN (`secret`).

**The Simple Idea:** By default, a StateScript program has **zero** access to your filesystem, network, shell, database, clock, or random numbers. If it needs to call an API, it must declare `use web` at the top of the file. Before running a single instruction, the host reads the binary's built-in permission list and blocks anything outside policy — and inside your code, **`under`** lets you stack reusable **`policy`** ceilings (budgets, read-only permissions, domain allowlists, retry rules) onto any block cleanly.

```js
use web  // Declared capability: network only — zero filesystem, shell, or DB access!

policy tightBudget = budget(fuel: 5000, calls: 5, time: 3s)
policy billingOnly = caps(web: ["api.example.com"])

secret apiKey = host.secret("BILLING_API_KEY")  // Opaque: crashes if logged or serialized

// Stack policies flat with `under` — inner blocks can only tighten limits, never widen them:
report = under tightBudget, billingOnly {
  // Automatically blocks 127.0.0.1, private LANs, cloud metadata IPs, and any other domain:
  web.get("https://api.example.com/usage", { headers: { Authorization: apiKey } })
}
```

**Under the Hood:**
- **Object-Capability (OCap) Security:** **Capabilities** are explicit, unforgeable permissions (`use fs, web, sh, sql, kv, git, pty, clock, rand`). The compiler checks every call against the file's `use` header and embeds a JSON **Capability Manifest** inside a WASM custom section (`statescript.manifest`) — letting a host audit any `.wasm` binary *before executing a single instruction*.
- **Default SSRF Defense:** **SSRF (Server-Side Request Forgery)** is an attack where untrusted code tricks a server into calling internal URLs like `127.0.0.1` (**loopback**, the machine itself), private LAN ranges, or cloud metadata endpoints (`169.254.169.254`). `use web` blocks all of them automatically unless explicitly allowlisted.
- **Opaque `secret` Handles:** A `secret` value can be passed to approved **sinks** (specific safe destinations such as an HTTP `Authorization` header or cryptographic signing via `crypto.hmacSha256`), but throws an error immediately if code tries to print, log, return, or save it into a snapshot.
- **Monotonic `under` Governance (`budget`, `caps`, `retry`, `flags`, `seed`):** `under budget(fuel: 5000, calls: 5, time: 3s) { ... }` caps CPU work (**fuel**, a deterministic counter of WASM steps), host calls, and wall-clock time; `under caps(fs: "ro", web: [...]) { ... }` narrows filesystem and network rights for a single block. Budgets and capabilities are **monotonic** — inner `under` blocks can only *tighten* limits, never widen them, and all policies can be defined once (`policy prod = tightBudget, fastBackoff, readOnly`) and imported across files.

> **User Story — Jordan, Security Engineer:**
> Jordan needed to run customer-supplied and AI-generated automation inside a **multi-tenant SaaS** app (one cloud service shared by many separate customers) without booting slow **micro-VMs** (miniature virtual machines) on every request. With StateScript, every script compiles into a ~15 KB `.wasm` module whose manifest is verified in microseconds: read-only analytics scripts receive only `["sql"]` `under budget(fuel: 50000, time: 2s)` and zero network or file access — eliminating an entire class of **prompt-injection** (tricking an AI agent via untrusted text into running malicious commands) and SSRF exploits.

---

### 6. Automatic Undo When Things Go Half-Right
*(Built-In Transactions, Dry-Run Sandboxes & Saga Rollbacks: `transact`, `sandbox`, `defer`/`errdefer`, `?`)*

**The Analogy:** Editing production systems without transactions is like remodeling a kitchen without shutting off the water main: if step 3 breaks, steps 1 and 2 have already flooded the floor. `transact` is an automatic **undo button** for your variables and files; `sandbox` is a **staging replica** that throws everything away unless you explicitly say `commit`.

**The Simple Idea:** Wrap risky multi-step work in `transact { ... }`. If any step fails — propagated cleanly with a single `?` (which stops the block and triggers rollback on error) — StateScript automatically restores modified durable variables, reverts edited files, deletes newly created files, and runs your external cleanup hooks (`errdefer`) in reverse order. Use `sandbox { ... }` when you want dry-run safety by default: experiment freely and discard everything unless `commit` runs.

```js
outcome = transact {
  slot = web.post("https://deploy.example.com/slots", { sha: sha })?
  // Runs ONLY if a later step fails — automatically releases the remote slot:
  errdefer web.delete("https://deploy.example.com/slots/" + slot.json.id)

  fs.write(".deploy-sha", sha)       // Automatically reverted on failure!
  $`./scripts/rollout.sh $sha`?      // If this fails, errdefer + file rollback fire automatically
  "shipped"
}
```

**Under the Hood:**
- **`transact` vs. `sandbox`:** Both open a transaction frame recording durable variables and a **copy-on-write backup log** (saving an untouched backup of any file the instant before it is modified or created). `transact` keeps changes on success and rolls back on failure; `sandbox` rolls back automatically unless `commit` executes.
- **LIFO `defer` & `errdefer` (Saga Compensation):** A **Saga** is a distributed reliability pattern where external side effects (like reserving a deployment slot or charging a credit card) are paired with compensating undo steps. `defer` always runs when leaving the block in **LIFO (Last-In, First-Out)** order (most recent resource cleaned up first); `errdefer` runs *only* on error/rollback — and only for steps that were actually reached before the failure.

```mermaid
sequenceDiagram
  participant S as StateScript transact
  participant FS as Filesystem + Durable State
  participant API as External API
  S->>FS: Update state & write .deploy-sha
  S->>API: Reserve deploy slot (arm errdefer release)
  S->>FS: rollout.sh? -> FAILS!
  Note over S: Skip remaining lines, unwind in LIFO order
  S->>API: errdefer runs -> DELETE /slots/id
  S->>FS: Rollback restores state & original files
```

> **User Story — Elena, Staff Backend Engineer:**
> Elena's migration script edited three local config files, created a cloud DNS record, and triggered a deploy. Whenever step 3 failed, engineers spent 20 minutes manually cleaning up half-edited files and **orphaned** (left-behind, unused) DNS records. Wrapping the routine in `transact { ... }` with one `errdefer web.delete(...)` shrank 90 lines of nested `try/catch` cleanup code down to 12 lines — and made failed runs leave zero mess.

---

### 7. Network & Agent Protocols Without Byte-Slicing Nightmares
*(First-Class Sans-I/O Protocols: `protocol`, Binary `frame`, ABNF/EBNF `grammar`, `postpone`, `| crlf`)*

**The Analogy:** Mixing protocol logic directly with network sockets is like trying to play chess while carving the board at the same time. **Sans-I/O** ("without input/output") separates the *rules of the game* (pure state machine + declarative message formats) from the *wire* (live TCP sockets, subprocess stdio pipes, or simulated test harnesses).

**The Simple Idea:** Instead of hand-slicing byte arrays and drowning in ugly `\r\n` escape sequences, StateScript lets you declare binary packets (`frame`) and text wire formats (`grammar` written in standard internet **ABNF** or **EBNF** — formal blueprints used in internet specifications like HTTP) right inside your protocol file. You even format HTTP responses visually using `| crlf(body)`, which handles required **`CRLF`** (`\r\n`, Carriage Return + Line Feed) line endings automatically.

```js
// Declare HTTP/1.1 headers directly in standard RFC 5234 ABNF — survives 1-byte TCP splits:
grammar HttpHead : abnf(max_bytes: 8kb) <<<abnf
  http-head   = method SP target SP "HTTP/" version CRLF headers CRLF
  method      = 1*ALPHA
  target      = 1*VCHAR
  version     = DIGIT "." DIGIT
  headers     = *(header-line CRLF)
  header-line = 1*VCHAR *(SP / HTAB / VCHAR)
abnf>>>

// Format a wire-ready HTTP/1.1 response visually — ZERO "\r\n" noise anywhere:
fn formatResponse(status: str, body: str) -> str {
  <<<$http
    HTTP/1.1 ${status}
    Content-Type: application/json
    Content-Length: ${body.byteLen}
  http>>> | crlf(body)
}
```

**Under the Hood:**
- **Streaming Framing & Grammars:** Binary `frame` layouts (`u4`, `u8`, `u16be`, `u32be`, `bytes[len]`, `max_bytes`) and `parse.prefix(Grammar)` handle arbitrary **TCP fragmentation** (a single message arriving chopped into unpredictable tiny network chunks, even 1 byte at a time), returning `{ needMore: true }` until a complete message arrives.
- **Exhaustiveness & `postpone`:** Declaring `accept` events makes the compiler statically verify that *every* state explicitly handles every possible incoming event. Using `postpone` stashes an early or **pipelined** (arriving before the prior request finishes) event in a **FIFO buffer** (First-In, First-Out waiting line) and replays it automatically upon entering the next state.
- **Deterministic Simulation (`statescript sim`):** **Fuzzes** (bombards with thousands of randomized edge-case inputs) your protocol with seeded event orderings, chunk splits, and virtual timers — reproducing any crash identically from one integer `--seed`.

> **User Story — Marcus, Systems & Agent Infra Engineer:**
> Marcus needed an **Agent Client Protocol (ACP)** client to drive coding agents over stdin/stdout **JSON-RPC** (a lightweight JSON request/response protocol), plus an internal HTTP/1.1 control server over raw TCP. In StateScript, `packages/acp/client.st` is 160 lines of pure Sans-I/O protocol with an invariant proving prompts can never fire before session handshake completes — verified exhaustively by `statescript verify` and importable anywhere with a single `use acp/client`.

---

### 8. Concurrent Servers & Multi-Agent Systems With Zero Locks or Race Conditions
*(Actor / Flow-Based Programming `flow` with Semantic Edges)*

**The Analogy:** Instead of 50 chefs reaching into the same soup pot at once (shared mutable memory plus fragile locks), picture a well-run restaurant kitchen: waiters (`HttpConn`) take orders at individual tables, pass tickets onto a single order rail (`feeds`) for the head chef (`AppStore`), and a quiet expo tracker (`Metrics`) observes finished tickets (`informs`) without ever slowing down the kitchen.

**The Simple Idea:** **Concurrency** means handling many simultaneous clients or tasks at once. Whenever multiple clients or agents need to share state (a live counter, chat room, job queue, or rate limiter), you wire small isolated machines together inside a `flow` block using plain-English relationship verbs (`feeds`, `informs`, `gates`, `cancels`, `supervises`, `exchanges`). Each machine handles one message at a time — wiping out race conditions and **deadlocks** (two components stuck waiting on each other forever) by design.

```js
// Wire per-socket HTTP connections <-> one shared AppStore -> non-blocking Metrics:
flow ActorWebServer {
  store   = AppStore()     // Singleton: processes one request at a time (zero locks, zero races)
  metrics = Metrics()      // Passive observer
  conns   = HttpConn()     // Isolated .wasm instance spawned per TCP connection

  conns.ask   feeds   store.ask       // Bounded FIFO delivery
  store.reply feeds   conns.reply     // Routed back to the exact TCP socket by connId
  store.reply informs metrics.record  // Guaranteed non-blocking: slow metrics NEVER stall traffic
}
```

**Under the Hood:**
- **Actor Model + Flow-Based Programming (FBP) + Composition Over Inheritance:** Each `machine` or `protocol` in a `flow` compiles into its own isolated `.wasm` module with private state (`var`), read-only derived **`view`** properties (`view total: int = ...`), and message-passing communication (the **Actor Model**), wired together as explicit black-box nodes (**Flow-Based Programming**). Rather than fragile class inheritance, machines compose cleanly via:
  - **Hierarchical Sub-Machines (`run ChildMachine(...)`):** Host a reusable verified statechart inside a state with nested durability and end-to-end `statescript verify` proofs.
  - **Behavioral `trait`s (`has Cancellable, Pausable`):** Flatten shared cross-cutting states, `view`s, and `-> __prev__` history returns at compile time.
  - **Behavioral `contract`s (`contract PaymentGateway`):** Enforce required `accept` events, `emits` ports, and `view`s at compile time and swap implementations cleanly in parameterized flows (`flow Checkout(gw: PaymentGateway = StripeGateway())`).
- **Semantic Edge Safety:** StateScript's 8 edge verbs enforce real compile-time rules:
  - `feeds` (`>>`): bounded FIFO delivery.
  - `informs` (`~>`): non-blocking observer tap — the compiler **forbids** blocking overflow so slow loggers or metrics can never create **backpressure** (forcing fast production traffic to stall behind a slow observer).
  - `gates`: release-gate dependency — statically checked at compile time to rule out **gate-deadlock cycles**.
  - `cancels` / `supervises` / `compensates` / `exchanges` (`<->`): cascading cancellation, **OTP-style restarts** (automatically rebooting a crashed worker cleanly, a reliability pattern pioneered by Erlang/OTP), Saga compensation, and bidirectional request/reply.
- **Durable Singleton Actors + Per-Socket Pools:** Running `statescript serve app.st --port 8080 --snapshot store.json` boots **singleton** actors (one shared instance serving everyone), spawns one isolated `LiveMachine` WASM instance per TCP socket (~379,000 raw steps/sec on Node 22), routes `connId`-tagged replies back to the exact client, and persists shared state across restarts.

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
> Sam wanted a lightweight stateful API server with persistent counters, live metrics, and zero external Redis or Docker setup. Using `examples/13-actor-http-server.st` (importing `use ./lib/http`), Sam runs a 3-actor HTTP/1.1 server directly over raw TCP handling >4,300 requests/second on a single Node 22 core, guaranteeing zero lost updates across concurrent `POST` requests, and surviving server restarts via `--snapshot store.json`.

---

### 9. Embedded Code, JSON, SQL, and Regexes With Zero Backslash Nightmares
*(Zero-Escape Raw Blocks: `<<<tag ... tag>>>` and `<<<$tag ... tag>>>`)*

**The Analogy:** Escaping quotes inside strings (`"{\"msg\":\"hello \\\"world\\\"\\n\"}"`) is like trying to whisper a secret through five layers of bubble wrap. StateScript's tagged raw blocks are a **clear glass box**: you pick any label (`json`, `sql`, `ts`, `re`, `http`), drop your content inside untouched, and close with the matching label.

**The Simple Idea:** Anytime you embed JSON, SQL queries, **regular expressions** (pattern-matching expressions notorious for double-backslash clutter), HTTP headers, or generated TypeScript/Python code, wrap it in `<<<tag ... tag>>>`. No escaping quotes, backticks, or backslashes — and multi-line blocks automatically **dedent** (strip shared left-hand indentation) so your code stays neatly aligned. Add `$` (`<<<$tag ... tag>>>`) only when you explicitly want `${expr}` **interpolation** (plugging live variable values into text).

```js
// Instead of ugly escaped JSON & regex soup:
//   "{\"pattern\":\"^\\d{4}-\\d{2}-\\d{2}$\",\"note\":\"say \\\"hi\\\"\"}"

// Write it raw, indented, and crystal-clear — zero backslashes to escape:
payload = <<<json
  {
    "pattern": "^\d{4}-\d{2}-\d{2}$",
    "note": "say \"hi\""
  }
json>>>

// Opt into `${...}` interpolation explicitly with `$`:
query = <<<$sql
  SELECT id, status FROM deploys WHERE repo = '${repo}' LIMIT 10
sql>>>
```

**Under the Hood:**
- **Collision-Proof Delimiters:** Because the closing marker must match your chosen tag (`ts>>>`, `json>>>`, `sql>>>`), nested triple quotes, Markdown code fences (` ``` `), and template backticks never collide.
- **Common-Minimum-Indent Dedent:** Multi-line blocks automatically strip shared leading whitespace while keeping internal relative indentation intact (essential for nested Python or **YAML** configuration files).
- **Huge AI Agent Reliability Win:** Broken quote/backslash escaping is one of the single most frequent syntax errors when AI models generate code or file patches. Raw-by-default tagged blocks eliminate that entire failure mode.

> **User Story — Tessa, Developer Tools Engineer:**
> Tessa builds an AI refactoring agent that writes TypeScript patches, SQL migrations, and regex patterns into target repositories. Previously, 1 in 8 generated tool calls failed with unterminated strings or mangled `\n` escapes. With StateScript's `<<<ts ... ts>>>` and `<<<re ... re>>>` blocks, generated patches pass syntax validation cleanly on the first try and remain easy for humans to review.

---

### 10. Production Observability, Testing, Docs, and TypeScript Interop — Built In From Line One
*(`test`, `doc`, `bindgen`, `lsp`, OpenTelemetry, Sticky `flags`, Hash-Chained Audit Journal)*

**The Analogy:** Most languages hand you a bare engine and tell you to buy the dashboard, airbags, black-box flight recorder, owner's manual, and diagnostic scanner from seven different vendors. StateScript ships the **entire cockpit factory-installed**.

**The Simple Idea:** You write unit tests right inside your `.st` file using a **virtual clock** (a simulated clock you can fast-forward instantly, so testing a 24-hour timeout takes 1 millisecond). One command auto-generates Markdown documentation with diagrams (`statescript doc`); another gives your code editor autocomplete and live error highlights (`statescript lsp`); and another generates a strongly typed TypeScript wrapper (`statescript bindgen`) so your existing web app can call the compiled `.wasm` cleanly.

```js
// Inline test right inside your workflow file (stripped from production .wasm automatically!):
test "waits 30s, refuses illegal force_ship, and completes on approve" {
  run = start { repo: "acme/api", sha: "deadbeef" } with {
    flags: { planner_v2: false }     // Sticky feature flag pinned for this entire run
  }
  run.advance(30s)                   // Virtual clock: instant 30-second fast-forward!
  assert run.state == "review"

  bad = run.send(force_ship)         // Refused cleanly with actionable list of allowed events
  assert !bad.ok && bad.allowed.has("approve")

  run.send(approve("alice"))
  assert run.state == "done"
}
```

**Under the Hood:**
- **Inline `test` Blocks & Virtual Clocks:** `statescript test` runs inline `test "..." { ... }` blocks with mockable I/O and instant `run.advance(24h)` time jumps — and strips all test blocks completely from production `.wasm` builds.
- **Tamper-Evident Hash-Chained Audit Journal:** Every start, state transition, refused event, feature-flag check, and schema migration appends to a SHA-256 **hash chain** (each entry embeds the cryptographic fingerprint of the previous entry, so altering or deleting even one historical line breaks verification via `verifyJournal`).
- **Zero-Instrumentation OpenTelemetry & Sticky Feature Flags:** **OpenTelemetry** (the industry standard for distributed performance tracing) **spans** (timed breadcrumb records) and `traceId`s persist automatically across multi-day sleeps — while `sealed var` and `secret` fields are automatically scrubbed. **Sticky feature flags** (`flags.bool`, `flags.str`) pin their evaluated value into the workflow snapshot on first read so an in-flight job never flips behavior halfway through when a flag toggles in production.
- **Typed Interop (`statescript bindgen`) & Editor Support (`statescript lsp`):** `bindgen` reads any `.wasm` manifest and emits a strongly typed TypeScript wrapper (`State`, `Event`, `Inputs`, `init`, `step`, `createLive`, `migrate`). `statescript lsp` implements the **Language Server Protocol (LSP)** — the universal standard powering autocomplete, hover docs, and symbol rename across editors (including a native Panic Nova extension).

> **User Story — Liam, Engineering Manager:**
> Liam's TypeScript web app needed to embed a compliance-critical onboarding workflow authored by a separate risk team. Instead of hand-maintaining **DTOs** (Data Transfer Objects — boilerplate data-shape definitions copied between services) and brittle **REST glue** (hand-coded HTTP endpoints just to talk between teams), the risk team runs `statescript verify` + `statescript doc` + `statescript bindgen onboarding.st --inline -o onboarding.ts`. Liam imports `initOnboarding` and `stepOnboarding` directly into TypeScript with full autocomplete, automatic OpenTelemetry spans, and cryptographic audit trails for every customer run.

---

## Conclusion: Why StateScript Is Ideal for X, Y, and Z

You no longer have to trade Python's approachability for Rust's safety, or give up Go's concurrency and Temporal's durability just to get Lean 4's mathematical certainty. StateScript unites all ten pillars in a single cohesive language that compiles into one tiny, portable, sandboxed `.wasm` binary.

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

- **Why StateScript is ideal for X — AI Agent Code Mode:** Agents should never run unrestricted Bash or burn 40,000 tokens reading raw logs. StateScript gives agents a *native*, token-compact structured pipeline language with zero-escape raw blocks (`<<<tag>>>`), strict capability manifests, monotonic `under budget(...)` / `under caps(...)` governance, and guaranteed termination (no accidental `while true` hangs).
- **Why StateScript is ideal for Y — Durable Workflows & Operations Automation:** Operations code shouldn't require a Kubernetes cluster just to wait 24 hours for an approval or retry a flaky API safely. StateScript gives you tiny JSON-bookmark durability, automatic state + file rollback (`transact`/`sandbox`), Saga compensation (`errdefer`), storm-proof `repeat` retries, and `migrate from vN` live upgrades in a single portable file.
- **Why StateScript is ideal for Z — Portable, Verified Network & Agent Protocols:** Protocol and concurrency bugs are expensive and notoriously hard to reproduce. StateScript lets you express protocols (HTTP/1.1, ACP, binary RPC) declaratively with `frame` and ABNF/EBNF `grammar`, compose concurrent actors safely via `flow`, fuzz them deterministically with `sim`, and mathematically prove their invariants with `verify`, Lean 4, and TLA+ — then embed the resulting `.wasm` anywhere via `bindgen`.

**Bottom line:** StateScript makes the *safe, durable, verifiable* way to write software also the *shortest and easiest* way to write it.

---

## Appendix A: Terminology & Concepts Glossary

| Term | Plain-English Explanation |
| :--- | :--- |
| **ABNF / EBNF** | **Augmented / Extended Backus–Naur Form** — formal blueprint notations used in internet standards (like HTTP, email, and URLs) to define exact text syntax rules without brittle regular expressions. |
| **ACP (Agent Client Protocol)** | An open JSON-RPC 2.0 protocol for editors and orchestrators to communicate with AI coding agents over stdio (`initialize`, `session/new`, `session/prompt`, `session/update`, permission requests). |
| **Actor Model** | A concurrency design where independent units ("actors") keep completely private state and communicate only by sending messages — eliminating shared-memory locks and race conditions. |
| **Ambient Access** | Silent, automatic permissions (such as full disk and network access) that ordinary programs inherit simply by running on a machine. StateScript grants zero ambient access. |
| **Argv-Safe** | Passing a command and its arguments directly as a separate array of strings to the operating system (`execFile`) instead of a shell string — eliminating command-injection and whitespace-splitting bugs. |
| **Backpressure** | Flow control where a slow consumer forces a fast producer to wait. In StateScript `flow`, `informs` edges are statically guaranteed never to apply backpressure to producers. |
| **Capability / OCap** | **Object-Capability security** — a model where code has zero default permissions and can only perform actions (`fs`, `web`, `sh`, `sql`) explicitly declared and granted as unforgeable capability tokens. |
| **Cloud Metadata Endpoint** | A hidden internal IP address (like `169.254.169.254`) inside cloud servers (AWS/GCP/Azure) that serves instance credentials — a classic target of SSRF attacks. |
| **Concurrency** | Handling many simultaneous clients, network connections, or background tasks at once without corrupting shared data. |
| **Context Window & Tokens** | **Tokens** are the chunks of text AI models read, process, and bill for; the **context window** is the model's working-memory limit. Sending less noise improves both cost and reasoning quality. |
| **CRLF** | **Carriage Return + Line Feed (`\r\n`)** — the mandatory line-ending sequence in classic internet text protocols such as HTTP/1.1, SMTP, IMAP, IRC, and Redis. |
| **Deadlock** | A freeze where two or more components wait on each other in a cycle so none of them can ever proceed. |
| **Dedent** | Automatically stripping shared leading whitespace from multi-line raw blocks while preserving internal relative indentation. |
| **Determinism** | Guaranteeing that given the exact same inputs (and seed), a program produces the exact same sequence of steps and outputs every single time. |
| **Durable Execution** | Code whose progress survives crashes, restarts, and multi-day pauses by saving its execution state to storage and resuming cleanly later. |
| **Exponential Backoff** | Multiplying the wait time between consecutive retries (e.g., `2s → 4s → 8s → 16s`, up to a `cap`) so a struggling downstream service has breathing room to recover. |
| **FBP (Flow-Based Programming)** | Building applications as networks of independent black-box components ("nodes") wired together by explicit, typed data and control edges (`feeds`, `informs`, `gates`, etc.). |
| **Formal Verification** | Using mathematics and automated logic tools (model checkers, theorem provers, SMT solvers) to prove software obeys rules across *all* reachable paths — not just manual spot checks. |
| **Fuel** | A deterministic counter of computation steps executed inside WebAssembly, letting hosts put a strict ceiling on CPU usage and stop runaway code cleanly. |
| **Hash-Chained Journal** | An append-only audit log where every entry embeds a SHA-256 cryptographic fingerprint of the previous entry — making any retroactive edit or deletion immediately detectable. |
| **Invariant / Liveness** | An **invariant** (safety property) is something that must *always* stay true ("bad things never happen"); **liveness** (`eventually`) is something that must *ultimately* happen ("good things eventually happen, no infinite stalls"). |
| **Jitter** | Adding controlled randomness to retry timers so thousands of failing clients spread out their reconnection attempts instead of hitting a recovering server simultaneously (preventing **reconnect storms / thundering herds**). |
| **JSON / JSON-RPC** | **JSON** is the universal lightweight text format for structured data (`{"key": "value"}`); **JSON-RPC** is a simple request/response messaging convention built on top of JSON. |
| **Lean 4** | A modern functional programming language and interactive theorem prover used to write machine-checked mathematical proofs about programs and state machines. |
| **LIFO** | **Last-In, First-Out** — the unwinding order of `defer` and `errdefer` hooks (the most recently acquired resource is cleaned up first). |
| **Livelock** | A bug where a system keeps moving between states forever without ever making progress toward finishing or reaching an `eventually` goal. |
| **Lowering (Desugaring)** | A compiler automatically translating clean, high-level shorthand syntax (like `repeat`) into simpler underlying primitives (ordinary durable statechart states). |
| **LSP (Language Server Protocol)** | The standard protocol editors (Nova, VS Code, Neovim, Zed) use to display live diagnostics, autocomplete, hover docs, go-to-definition, and symbol rename from a compiler. |
| **Model Checker** | An automated tool (`statescript verify`) that exhaustively explores reachable states of a state machine to verify invariants and liveness or print the shortest counterexample trace. |
| **OpenTelemetry (OTel)** | The industry-standard open framework for distributed tracing (**spans** and `traceId`s) and metrics across services. |
| **Race Condition** | A bug where two concurrent tasks read and overwrite the same shared data simultaneously, producing unpredictable or corrupted results depending on exact timing. |
| **Saga Pattern** | Keeping multi-step work across external APIs reliable by pairing each forward step with a compensating undo step (`errdefer`) that runs automatically if a later step fails. |
| **Sandbox** | A locked virtual execution cage that prevents code from touching files, networks, or OS commands unless explicit permissions are granted. |
| **Sans-I/O** | Writing protocol parsing and state rules as pure, deterministic logic with zero direct socket or file calls — making protocols portable, testable, and verifiable. |
| **SMT-LIB2 / Z3** | **Satisfiability Modulo Theories** — a standard mathematical logic format (`SMT-LIB2`) solved automatically by reasoning engines like Microsoft **Z3** and **CVC5**. |
| **Snapshot** | A tiny, human-readable JSON bookmark capturing a statechart's current state name, active parameters, durable variables, pinned flags, and audit journal. |
| **SSRF** | **Server-Side Request Forgery** — an attack where untrusted code tricks a server into sending HTTP requests to internal networks, `localhost`, or cloud metadata endpoints. |
| **Statechart** | An enhanced state machine supporting entry/exit hooks, guarded event transitions, state-scoped variables/parameters, and durable timers. |
| **Sticky Feature Flag** | A feature flag whose evaluated value is pinned per workflow run inside its snapshot so long-running jobs don't flip behavior mid-flight. |
| **Structured Pipeline** | Chaining step-by-step data transformations (`read \| filter \| select \| sort`) directly over real typed records (tables, lists, objects) instead of fragile raw-text scraping. |
| **TCP / TCP Fragmentation** | **TCP** is the internet's reliable byte-stream transport; **fragmentation** occurs because TCP delivers bytes in arbitrary chunks that may split a single message across multiple packets. |
| **TLA+** | **Temporal Logic of Actions** — a formal specification language created by Leslie Lamport for verifying concurrent and distributed systems. |
| **Totality** | The guarantee that a function or step finishes in finite steps for every valid input (preserved in StateScript by omitting unbounded `while` loops). |
| **Virtual Clock** | A simulated clock inside `statescript test` and `statescript sim` that can jump forward by hours or days in under a millisecond. |
| **WebAssembly (WASM)** | A compact, portable, memory-safe binary instruction format (`.wasm`) that runs inside isolated sandboxes at near-native speed across servers, browsers, and edge runtimes. |

---

## Appendix B: Five Ideal, Well-Commented StateScript Examples

### Example 1 — AI Agent Repository Audit (Structured Pipeline + Scoped `policy` & `under` Budget)
*Demonstrates: capability sandboxing (`use fs`), reusable `policy` + `under` monotonic budget & read-only capability narrowing, `fs.glob`, structured `|` pipelines with `.` implicit subject, `select`, and optional chaining `?.`.*

```js
/// Audits a TypeScript codebase inside a strict read-only CPU/call budget and returns
/// a compact JSON summary (hundreds of bytes instead of megabytes of raw files).
use fs

policy auditBudget = budget(fuel: 50000, calls: 200, time: 5s)
policy readOnly    = caps(fs: "ro")

summary = under auditBudget, readOnly {
  // Discover all TypeScript source files under `src/` (automatically skips `.git` & `node_modules`)
  files = fs.glob("src/**/*.ts")
    | map(fs.read)                          // Read each file into { path, text, lines, bytes }
    | where(.lines > 100)                   // Focus only on substantial modules

  // Project only the fields the agent actually needs (massive token savings!)
  largest = files
    | select("path", "lines", "bytes")
    | sort(-.lines)
    | take(5)

  // Count how many files mention TODO using implicit-subject `.`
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

### Example 2 — Verified Durable Deploy Workflow (`invariant`, `eventually`, `policy`, `retry`, `transact`, `errdefer`)
*Demonstrates: formal safety/liveness rules checked by `statescript verify` & Lean 4, reusable `policy` + durable `retry under` with exponential backoff & anti-storm jitter, `transact` + `errdefer` Saga rollback, and human approval pause/resume.*

```js
/// Production deployment workflow with exhaustive safety/liveness verification,
/// reusable backoff + jitter retry policy, and transactional Saga rollback.
use fs, sh, web

policy ciRetry = retry(after: 5s, backoff: 2x, cap: 30s, jitter: 20%, max: 3)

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
  retry under ciRetry -> aborted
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
grammar HttpHead : abnf(max_bytes: 8kb) <<<abnf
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
*Demonstrates: `version v2`, `migrate from v1` hot snapshot upgrade, `use sql` (native `node:sqlite`), `use acp/client` package import, and durable audit storage.*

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
