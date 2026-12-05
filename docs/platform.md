# Verin Platform: Flows, LSP, Telemetry, Flags, Testing & Docs

Beyond individual statecharts and protocols, Verin defines a cohesive platform model for composing multi-machine networks (**Flow-Based Programming**), IDE tooling (**AST & LSP**), and production operations (**OpenTelemetry**, **OpenFeature / Accretive**, **Testing**, and **Executable Docs**).

---

## 1. Flow-Based Programming (`flow`) & Semantic Edge Verbs

Every Verin `machine` or `protocol` is already an isolated black-box FBP component:
- `input` parameters → Initial Information Packets (IIPs)
- `accept` / `emits` → typed named input / output ports
- Scoped `var`s + `state`s → isolated private state (zero shared memory)
- Compiled `.wasm` → capability-isolated black box with per-node WASM fuel fairness

To avoid overloading `->` (reserved for state transitions), `|>` (reserved for inline data pipes), or `>>` (reserved for bitwise right shift), **`flow`** connects machines using **8 first-class semantic edge verbs** and a multi-port wiring DSL (`==>`):

| Verb | Optional Shorthand | Runtime & Static-Checker Semantics |
| :--- | :--- | :--- |
| **`feeds`** | `==>` | **Dataflow channel:** typed payload stream with bounded queue, backpressure, batching, rate-limiting, fan-out (`a.out ==> [b.in, c.in]`), fan-in (`[a.out, b.out] ==> c.in`), or per-node port blocks (`fetch { ok ==> build.in; err ==> dlq.in }`). |
| **`informs`** | `~>` | **Non-blocking observation:** fire-and-forget tap; compiler **forbids** blocking backpressure so telemetry/logging can never stall a producer. |
| **`triggers`** |; | **Activation:** spawns or wakes a dormant machine when the source event fires. |
| **`gates`** |; | **Precondition barrier:** holds target machine/state until source emits matching approval/proof (integrates with Duran `require`). |
| **`cancels`** |; | **Preemptive teardown:** immediately aborts target(s), running `exit` / `defer` cleanup inner-to-outer and journaling the cause. |
| **`supervises`** |; | **Erlang/OTP lifecycle link:** monitors target(s) for crashes/timeouts and applies `restart` policies (`one_for_one`, `one_for_all`, `rest_for_one`). |
| **`compensates`** |; | **Saga rollback link:** automatically invokes compensating machine on failure/rollback using correlation refs. |
| **`exchanges`** | `<->` | **Request / reply:** correlated bidirectional RPC with automatic `ref` routing and timeouts. |

### Example Flow Graph
```js
edge FastPipe  = { cap: 256, overflow: "block" }
edge Reliable  = { durable: true, retry: 5, backoff: 10s, dlq: dlq.put }
edge ApiLimit  = { rate: 10 / 1s, durable: true }
edge Telemetry = { cap: 32, overflow: "drop_oldest" }

flow ReleaseSystem {
  supervise { strategy: oneForOne, maxRestarts: 3, window: 5m, onEscalate: halt }

  ci       = TestRunner()     under caps(sh: sh.allow(["npm"]), fs: fs.readonly("src/**"))
  reviewer = HumanReview()
  deployer = ProdDeploy()     under caps(web: web.allow(["https://deploy.acme.dev/**"]))
  rollback = RollbackHandler()
  monitor  = HealthMonitor()
  slack    = SlackNotifier()  under caps(web: web.allow(["https://hooks.slack.com/**"]))
  watchdog = BudgetGuard()

  ci.artifact      feeds       deployer.build   : FastPipe
  reviewer.ok      gates       deployer
  watchdog.tripped cancels     ci, deployer
  monitor.healthy  informs     slack.notify     : Telemetry
  deployer.failed  triggers    rollback.start   : Reliable
  rollback         compensates deployer
  watchdog         supervises  ci, deployer
}
```

> **Syntax notes:**
> - **Edge precedence:** A wire may specify both `: EdgeType` and `under Policy` (in either order). Named `: EdgeType` supplies base defaults (`cap`/`buffer`, `overflow`), and `under Policy` overrides individual fields on top.
> - **Per-node `under caps(...)` / `under <Policy>` attenuation:** Monotonically narrows node capabilities (`sh.allow([...])`, `fs.readonly(...)`, `fs.allow(...)`, `web.allow([...])`, `net.listen(...)`) and never widens ambient `use` grants.
> - **Replicas:** Nodes accept integer counts (`Worker() * 8`) or dynamic core count (`Worker() * auto`, overridable via `VERIN_WORKERS`).
> - **Supervision:** Use graph-level `supervise { strategy: oneForOne | oneForAll | restForOne, maxRestarts: N, window: 5m, onEscalate: halt | alert | drain }` (inline `{ restart: ... }` on a `supervises` wire is not parsed).

### Edge Policy Dimensions & Custom Verbs
- **Overflow / backpressure:** `overflow: "block" | "drop_oldest" | "drop_newest" | "spill"`
- **Pool routing** (for `Worker() * N`): `mode: "compete" | "broadcast" | "partition", by: .key`
- **Shaping & filtering:** `batch`, `flush`, `rate`, `where`, `taint`
- **User-defined verbs:** `edge audits = informs { durable: true, hash_chain: true }`
- **Whole-graph durability & checking:** Compiler verifies port types, gate deadlocks (`a gates b` + `b gates a`), and backpressure inversions; snapshots persist node states + bounded channel queues together.

---

## 2. AST & Language Server (`verin lsp`)

### Error-Tolerant AST & Semantic Index
- Full source ranges (`{ start, end, startLine, startCol, endLine, endCol }`) on all AST nodes.
- Error-recovering parser emitting `ErrorNode`s so IDE features keep working mid-keystroke.
- Unified symbol index (`defs` + `refs`) generated by `checker` for states, events, vars, capabilities, grammars, frames, and `flow` ports.

### LSP Capabilities (`JSON-RPC 2.0` over stdio)
1. **Live diagnostics**: unknown `->` targets, state arg arity mismatches, trap/unreachable states, missing `use <cap>`, unwired `flow` ports, gate deadlocks.
2. **Context-aware completions**: state names + signatures after `-> `, pipe verbs after `|> `, semantic edge verbs inside `flow`, capabilities after `use `.
3. **Go-to-definition, find references & safe rename** across states, events, vars, and ports.
4. **Hover**: state signatures, durable `var`s, timers, and capability effect classes (`read`/`write`/`exec`).
5. **Semantic tokens & embedded highlighting**: color-coded edge verbs (`cancels`, `gates`, `feeds`) + TextMate injection for `<<<ts ... ts>>>`, `<<<sh ... sh>>>`, `<<<abnf ... abnf>>>`.
6. **CodeLens & live diagrams**: inline `▶ Run | 🗺 Diagram | 🧪 Sim` triggers with live Mermaid side-panel rendering.
7. *(Future)* Tree-sitter grammar for Neovim/Helix/Zed/GitHub, plus self-hosting the LSP wire framing state machine in Verin itself.

---

## 3. Telemetry (OpenTelemetry)

- **Zero-instrumentation structural tracing:**
  - Machine run → Root OTel Trace (`trace_id` stored in durable `Snapshot`, preserving trace continuity across multi-day pauses and worker restarts).
  - State occupancy → Child Span (`state.testing`, `state.review`).
  - Host capability calls → Leaf Spans with latency, WASM fuel, exit code, and effect class.
  - `flow` wires propagate W3C `traceparent` automatically.
- **Automatic redaction:** `secret` handles and `sealed var`s are scrubbed from all OTel attributes, events, and logs.
- **Explicit hooks:** `use telemetry` (`telemetry.span`, `telemetry.count`, `telemetry.gauge`) and non-blocking `informs` FBP taps.

---

## 4. Feature Switches (OpenFeature & Accretive)

`use flags` connects to any **OpenFeature** provider or **`@deft/accretive`** registry:
- **Sticky, journaled evaluation:** `flags.bool("planner_v2", default: false)` evaluates with runtime `factors` (`model`, `harness`, `region`), logs an `ExposureEvent` into the hash-chained journal, and pins the result for the run to prevent mid-workflow split-brain (explicit `flags.live(...)` opts into live re-evaluation).
- **Native transition guards:** `on start when flags.bool("planner_v2", default: false) -> plan_v2`.
- **Static flag hygiene:** `verin check --flags registry.json` catches stale references to `banked` or `dilutive` flags in CI and LSP.

---

## 5. Testing (`verin test` & `verin sim`)

Built-in `test "..." { ... }` blocks (stripped from production `.wasm` output):

```js
test "retries once, refuses illegal event, approves and cleans up" {
  run = start DeployPipeline(repo: "acme/api", sha: "abc") with {
    sh:  mock { "npm test" => [ { ok: false, code: 1 }, { ok: true, code: 0 } ] }
    web: mock { post("/notify") => { ok: true } }
  }

  assert run.state == "backoff"
  run.advance(30s)                          // instant virtual clock!
  assert run.state == "review"

  bad = run.send(force_deploy)
  assert !bad.ok && "approve" in bad.allowed

  run.send(approve("alice"))
  assert run.state == "done" && run.output.attempts == 2
}
```

Four built-in test layers:
1. **Inline scenario tests**: virtual clocks (`run.advance(24h)`), declarative capability mocks, snapshot round-trip checks.
2. **Automatic reachability & graph coverage**: verifies all `final` states are reachable with zero trap states.
3. **Snapshot migration tests**: replays archived `v1` snapshots against `v2.wasm` to verify `migrate from v1`.
4. **Deterministic simulation (`verin sim`)**: seeded chaotic network, `frame`/`grammar` fuzzing, and `invariant` verification at scale.

---

## 6. Executable Documentation (`verin doc`)

Doc comments (`///`) attach directly to `input`, `state`, `on`, `machine`, `protocol`, `flow`, `frame`, and `grammar` AST nodes. `verin doc` generates always-in-sync Markdown/HTML containing:
1. Auto-generated **Mermaid statecharts and FBP flowcharts** (styled by semantic edge verb).
2. **Contract & Security tables** (`input`s, `accept`/`emits` events, `require` sign-off policies, and the compiled **Capability Manifest**).
3. **RFC-style wire specs**: ASCII bit-layout diagrams from `frame` declarations + formatted `abnf`/`ebnf` grammar blocks.
4. **Doctests (`verin test --doc`)**: compiles and executes code examples in `///` comments and `README.md` so documentation cannot rot.

---

## 7. CLI Toolkit, Worker Studio, MCP & Agent Plugins (v0.9.0)

Verin ships as a zero-dependency Node 22+ CLI (`npm i -g verin-lang`) covering scaffolding, verification, debugging, benchmarking, durable execution, and AI agent integration:

### Core CLI Commands
- `verin init [mcp-sandbox|durable-workflow|binary-protocol|scxml-statechart] [--dir dir] [--force] [--list]` : scaffold a verified starter project (including inline tests, W3C SCXML + bitset starters, and CI workflow templates).
- `verin eval -e '<expr>'` (or `verin -e '<expr>'`) : run sandboxed one-liners with automatic `stdin` piping (defaults to read-only `fs:ro`).
- `verin trace <file.verin> [event...] [--event name[:args]] [--events a,b,c] [--tick] [--view v] [--strict] [--json]` : step through multi-event statecharts showing exact per-step variable diffs (with live bitset flag decoding), emitted events, fuel usage, and automatic `@timer` advancement.
- `verin sim <file.verin> [--seed n] [--steps n] [--runs n] [--json]` : run type/bitset/wildcard-aware deterministic simulation fuzzing across one or multiple seeds, stopping immediately with the exact failing seed on any invariant or journal violation.
- `verin diff <old.verin> <new.verin> [--json]` : semantic upgrade compatibility auditor flagging breaking state removals, required input changes, capability escalations, and invariant regressions (exit 1 on breaking changes).
- `verin verify <file.verin> [--explain] [--watch]` : exhaustive/bounded BFS model checking with SCXML bisimulation quotient, typed/bitset symbolic event domains, and plain-English counterexample explanations; `--watch` live re-verifies on every save (also supported on `verin test` and `verin check`).
- `verin bench <file.verin> [--view name] [--json]` : side-by-side 3-engine benchmark (`safe-wasm`, `fast-wasm`, `llvm-native`) with canonical JSON parity checks.
- `verin doctor [--dir .] [--verify]` : verify Node 22+, `node:sqlite`, Fast WASM runtime, LLVM toolchain, and workspace `.verin` health.
- `verin playground [--port 4173]` : local interactive Playground with Run, Trace (`POST /api/trace`) + live bitset flag decoding, Bench, GPU WGSL/NVPTX/AMDGPU inspector, Proof/Formal export, LSP completions, and 1-click quick-fixes (and hosted interactive notebook tutorial at `/tutorial`).
- `verin doc <file.verin|dir> [--interface] [--json]` : generates Markdown docs, Mermaid statecharts, ASCII wire diagrams, and concise unit interfaces (`--interface`) from `///` comments.
- `verin compile <file.verin> --target native [--arch portable] [--lto full] [--pgo]` : compiles standalone Full-LTO native executables with portable multi-versioned CPU SIMD and 2-pass Auto-PGO.

### Durable Worker & Studio (`verin worker`)
- SQLite WAL-backed durable workflow runtime (`node:sqlite`, zero dependencies) with SHA-256 hash-chained replay journals.
- Built-in offline **Worker Studio** HTML dashboard (`GET /`) with live SVG statechart graph, time-travel replay scrubber, live instance search & status filter (`All` / `Active` / `Done`), 1-click JSON audit export, and `POST /workflows/:name/diff` pre-deploy compatibility checking.

### MCP Server & Native Agent Plugins
- **MCP Server (`verin mcp --stdio|--http --caps fs:ro`):** exposes 6 tools (`verin_run`, `verin_verify`, `verin_trace`, `verin_diff`, `verin_check`, `verin_skill`) with capability-aware MCP tool annotations (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`) and built-in HTTP rate/concurrency/fuel DDoS guards.
- **Pi (`pi.dev`) Native Extension (`pi install npm:verin-lang`):** runs in-process in Node.js (zero MCP subprocess), registering `verin_run`, `verin_verify`, `verin_trace`, `verin_diff`, a lazy `verin` skill, `/verin-sandbox` (toggles strict Verin-only active tools), and `/verin-doctor`.
- **Claude Code & xAI Grok Build Plugin (`.claude-plugin/marketplace.json`):** bundles read-only `verin mcp`, `verin lsp` diagnostics, the lazy `verin` skill, and an automatic post-edit `verin check` hook on `.verin` files.

