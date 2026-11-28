# StateScript Architecture & WASM Platform

StateScript is designed to run identically across **local agent harnesses** (real OS filesystem, git, subprocesses, PTYs, SQLite WAL) and **remote edge/serverless workers** (virtual FS, R2/S3, Durable Objects, `fetch`) by making **WebAssembly + typed capabilities** the single boundary between program logic and the outside world.

---

## 1. Three-Layer Architecture

```text
┌──────────────────────────────────────────────────────────┐
│  1. Compiler  (.st -> .wasm + .d.ts + .mmd in <5ms)      │
│     • Lexer + Pratt/Recursive-Descent Parser             │
│     • Static Checker (types, capabilities, dead/trap     │
│       states, exhaustive protocol events, serializability│
│       of durable vars)                                   │
│     • StateScript IR + comptime frame/ABNF/EBNF lowering │
└───────────────────────────┬──────────────────────────────┘
                            │  Universal WASM / WIT ABI
┌───────────────────────────▼──────────────────────────────┐
│  2. Governance & Durability Host Kernel                  │
│     • Capability policy enforcement (read/write/exec)    │
│     • Dry-run write planner & human approval pauses      │
│     • Provenance / taint tracking & opaque secrets       │
│     • Hard WASM fuel (BEAM-style preemption) + budgets   │
│     • Hash-chained journal + signed snapshot store       │
└───────────────┬──────────────────────────┬───────────────┘
                │                          │
   ┌────────────▼────────────┐ ┌───────────▼─────────────┐
   │ 3a. Local Harness Host  │ │ 3b. Edge / Sandbox Host │
   │ • Real OS fs & git      │ │ • Virtual FS / S3 / R2  │
   │ • Local sh / proc / pty │ │ • GitHub API / git-wasm │
   │ • CoW / git worktree tx │ │ • In-memory VFS fork tx │
   │ • SQLite WAL snapshots  │ │ • Durable Objects / KV  │
   └─────────────────────────┘ └─────────────────────────┘
```

---

## 2. Universal WASM Execution ABI

Every StateScript file (whether a 1-line script, a multi-day durable workflow, or a Sans-I/O wire protocol) compiles to the **same** WASM export surface:

```wit
interface workflow {
  init:    func(input: bytes) -> step-result
  step:    func(snapshot: bytes, event: bytes) -> step-result
  migrate: func(from-version: u32, snapshot: bytes) -> bytes
}
```

### How Durability Works (Without Replay Hell)
Traditional replay engines (Temporal, Inngest, Cloudflare Workflows) replay an entire imperative function from line 1 on wakeup, leading to `NonDeterminismError` footguns and fragile versioning.

StateScript splits durability cleanly into two tiers:
1. **Across states (Coarse Snapshots):** Every `-> target(args)` transition commits a tiny (~200-byte), human-readable JSON/CBOR snapshot containing the active state path, typed state args, active scoped `var`s, and pending `after`/`every` timers. Pausing returns `{ waiting, snapshot }` and frees the WASM instance immediately.
2. **Inside an active state (Micro-Journal):** Host calls (`fs`, `git`, `web`, `sh`, `pty`, `llm`) executed within a state body are journaled under `(transition_seq, call_idx)` with automatic deterministic idempotency keys and truncated atomically when the next `->` transition commits.
3. **Hot upgrades (`migrate`):** Upgrading a deployed `.wasm` while thousands of workflows are paused runs the optional `migrate from vN` block over each snapshot cleanly, no replay drift.

### BEAM-Style Preemptive Fairness via WASM Fuel
Just as Erlang's BEAM VM preempts actors after ~4,000 reductions so no single process starves the scheduler, StateScript hosts meter WASM instruction fuel per step, multiplexing thousands of concurrent statecharts and protocols fairly on a single host thread.

---

## 3. Opaque Host Handles, Provenance & Secrets

Heavy values (`Text`, `Table`, `Blob`, `CmdResult`) stay on the host behind compact `i32` handles (WIT resources) rather than copying megabytes into WASM linear memory:

- **Context reduction:** 50 MB of logs can be globbed, grepped, sorted, and aggregated at native host speed while only the final 10-row `return` payload enters an agent's context window.
- **Zero-copy `texts` inputs:** Agent tool calls can pass large file contents out-of-band in `texts: Record<string, string>`, bound directly as host handles with zero JSON double-escaping or WASM copy overhead.
- **Provenance / Taint tracking:** Handles carry lightweight provenance tags (`trusted` vs. `untrusted(source)`) propagated automatically through pipe verbs. Policies block untrusted values from flowing into `$` command names, `fs.write` paths, or outbound `web.post` URLs unless narrowed via `validate(...)`.
- **Opaque `secret` handles:** Credentials (`secret tok = host.secret("GITHUB_TOKEN")`) cannot be printed, returned, logged, written to disk, or serialized, only passed to policy-authorized capability sinks.

---

## 4. Standard System Library (WIT Capabilities)

| Capability | Core Operations | Effect Class |
| :--- | :--- | :--- |
| **`fs`** | `read`, `glob`, `grep`, `list`, `stat`, `edit`, `write`, `patch` | `read` / `write` |
| **`git`** | `status`, `diff`, `log`, `show`, `commit`, `branch`, `switch` | `read` / `write` |
| **`web`** | `fetch`, `request`, `get`, `post`, `delete` | `read` / `write` |
| **`sh` / `proc`** | `exec` (backing `` $`...` ``), `start`, `waitFor`, `logs`, `stop` | `exec` |
| **`pty`** | `write`, `writeln`, `read`, `spawn`, `match`, `resize`, `close` | `exec` |
| **`crypto`** | `eq` (constant-time), `hmac_sha256`, `sha256`, `random_bytes` | `pure` / `read` |
| **`llm`** | `ask(prompt, as: Schema)` (typed structured generation) | `read` |
| **`data`** | Pipe verbs (`where`, `map`, `select`, `sort`, `tally`, `take`, `par`, `parse`, `grep`, `lines`, `json`) | `pure` |

Capabilities are **opt-in per host**: if an edge host omits `sh` or `pty`, any script requiring them fails cleanly at link/compile time (or maps `pty` to a virtual WebSocket xterm stream).

---

## 5. First-Class TypeScript / JavaScript Interop

StateScript compiles **directly to WASM** and emits typed `.d.ts` + `.mjs` bindings alongside each `.wasm`:

```ts
import { DeployPipeline } from "./deploy.mjs"
import { localHost } from "@statescript/host-node"

let step = await DeployPipeline.init(
  { repo: "acme/api", sha: "a1b2c3" },
  localHost({ cwd: "/repo", allow: ["fs", "git", "sh"] })
)

// Persist ~200B snapshot to SQLite / Postgres / Durable Object
await db.save(runId, step.snapshot)

// Resume hours or days later:
step = await DeployPipeline.step(savedSnapshot, { type: "approve", by: "alice" }, host)
```

---

## 6. Compiler Pipeline & Future Backends

Keeping a clean backend-agnostic **StateScript IR** lets one frontend target multiple runtimes:

```text
source.st
  → Lexer & Parser (recursive descent + Pratt expressions)
  → Checker (types, capabilities, dead/trap states, exhaustive events, serializable vars)
  → StateScript IR (state table + CFG + comptime frame/ABNF/EBNF parser IR)
      ├──▶ source.wasm   (primary: direct WASM emitter, <1 ms compile, zero LLVM dep)
      ├──▶ source.d.ts   (typed TS/JS host bindings)
      ├──▶ source.mmd    (auto-generated Mermaid statechart diagram)
      ├──▶ [future] source.c      (zero-runtime C11 backend for embedded/native protocols)
      ├──▶ [future] LLVM/Cranelift (high-throughput native binaries)
      └──▶ [future] CFG / GBNF     (grammar-constrained decoding for vLLM / XGrammar)
```

### Planned Milestones
- **v0.1 (Spike); Core Language & Reference IR Interpreter:** lexer (`<<<tag ... tag>>>`, `` $`...` ``), parser, checker, scoped durable `input`/`var`, `state`/`->`/`on`/`after`, pipe verbs, `pty.write`, and reference IR interpreter as test oracle.
- **v0.2; Direct WASM Backend & WIT Host:** direct WASM emitter (`br_table` state dispatch + opaque handle ABI), Node/Bun and Wasmtime hosts, generated `.d.ts` bindings.
- **v0.3; Durability, Sandboxing & Governance:** `transact`, `sandbox`, `errdefer`, `within` fuel/cost budgets, `secret` handles, provenance/taint policies, hash-chained journal + Duran-style `require` authority, SQLite WAL + Durable Object adapters.
- **v0.4; Protocols, Grammars & Simulation:** binary `frame` codecs, shared Parser IR with `abnf` + `ebnf` frontends, `postpone`, `every`, `invariant`, and `statescript sim` deterministic simulation tester.
