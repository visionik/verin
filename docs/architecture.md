# StateScript Architecture & WASM Platform

StateScript is designed to run identically across **local agent harnesses** (real OS filesystem, git, subprocesses, SQLite WAL) and **remote edge/serverless workers** (virtual FS, R2/S3, Durable Objects, `fetch`) by making **WebAssembly + typed capabilities** the single boundary between program logic and the outside world.

---

## 1. Three-Layer Architecture

```text
┌──────────────────────────────────────────────────────────┐
│  1. Compiler  (.st -> .wasm + .d.ts + .mmd in <5ms)      │
│     • Lexer + Pratt/Recursive-Descent Parser             │
│     • Static Checker (types, capabilities, dead/trap     │
│       states, exhaustive protocol events, serializability│
│       of durable vars)                                   │
│     • StateScript IR + comptime codec/grammar lowering   │
└───────────────────────────┬──────────────────────────────┘
                            │  Universal WASM / WIT ABI
┌───────────────────────────▼──────────────────────────────┐
│  2. Governance & Durability Host Kernel                  │
│     • Capability policy enforcement (read/write/exec)    │
│     • Dry-run write planner & human approval pauses      │
│     • Provenance / taint tracking & opaque secrets       │
│     • Hard WASM fuel + wall-clock + cost budgets         │
│     • Snapshot store + per-state host-call journal       │
└───────────────┬──────────────────────────┬───────────────┘
                │                          │
   ┌────────────▼────────────┐ ┌───────────▼─────────────┐
   │ 3a. Local Harness Host  │ │ 3b. Edge / Sandbox Host │
   │ • Real OS fs & git      │ │ • Virtual FS / S3 / R2  │
   │ • Local sh / proc       │ │ • GitHub API / git-wasm │
   │ • CoW / git worktree tx │ │ • In-memory VFS fork tx │
   │ • SQLite WAL snapshots  │ │ • Durable Objects / KV  │
   └─────────────────────────┘ └─────────────────────────┘
```

---

## 2. Universal WASM Execution ABI

Every StateScript file—whether a 3-line one-shot agent script, a multi-day durable workflow, or a Sans-I/O wire protocol—compiles to the **same** WASM export surface:

```wit
interface workflow {
  init: func(input: bytes) -> step-result
  step: func(snapshot: bytes, event: bytes) -> step-result
}
```

### How Durability Works (Without Replay Hell)
Traditional replay engines (Temporal, Inngest, Cloudflare Workflows) replay an entire imperative function from line 1 on wakeup, leading to `NonDeterminismError` footguns and fragile versioning.

StateScript splits durability cleanly into two tiers:
1. **Across states (Coarse Snapshots):** Every `-> target(args)` transition commits a tiny (~200-byte), human-readable JSON/CBOR snapshot containing the active state path, typed state args, active scoped `var`s, and pending `after`/`every` timers. Pausing returns `{ waiting, snapshot }` and frees the WASM instance immediately.
2. **Inside an active state (Micro-Journal):** Host calls (`fs`, `git`, `web`, `sh`, `llm`) executed within a state body are journaled under `(transition_seq, call_idx)` and truncated atomically when the next `->` transition commits.

Because WASM has **zero ambient clock, RNG, or I/O**, determinism is enforced by construction rather than developer discipline.

---

## 3. Opaque Host Handles, Provenance & Secrets

Heavy values (`Text`, `Table`, `Blob`, `CmdResult`) stay on the host behind compact `i32` handles (WIT resources) rather than copying megabytes into WASM linear memory:

- **Context reduction:** 50 MB of logs can be globbed, grepped, sorted, and aggregated at native host speed while only the final 10-row `return` payload enters an agent's context window.
- **Zero-copy `texts` inputs:** Agent tool calls can pass large file contents out-of-band in `texts: Record<string, string>`, bound directly as host handles with zero JSON double-escaping or WASM copy overhead.
- **Provenance / Taint tracking:** Handles carry lightweight provenance tags (`trusted` vs. `untrusted(source)`) propagated automatically through pipe verbs. Policies can block untrusted values from flowing into `$` command names, `fs.write` paths, or outbound `web.post` URLs.
- **Opaque `secret` handles:** Credentials (`secret tok = host.secret("GITHUB_TOKEN")`) cannot be printed, returned, logged, written to disk, or serialized—only passed to policy-authorized capability sinks (e.g., `web.request` matching an allowlisted domain).

---

## 4. Standard System Library (WIT Capabilities)

| Capability | Core Operations | Effect Class |
| :--- | :--- | :--- |
| **`fs`** | `read`, `glob`, `grep`, `list`, `stat`, `edit`, `write`, `patch` | `read` / `write` |
| **`git`** | `status`, `diff`, `log`, `show`, `commit`, `branch`, `switch` | `read` / `write` |
| **`web`** | `fetch`, `request`, `get`, `post` | `read` / `write` |
| **`sh` / `proc`** | `exec` (backing `` $`...` ``), `start`, `waitFor`, `logs`, `stop` | `exec` |
| **`llm`** | `ask(prompt, as: Schema)` (typed structured generation) | `read` |
| **`data`** | Pipe verbs (`where`, `map`, `select`, `sort`, `tally`, `take`, `par`, `parse`, `grep`, `lines`, `json`) | `pure` |

Capabilities are **opt-in per host**: if an edge host omits `sh`, any script using `` $`...` `` fails cleanly at link/compile time.

---

## 5. First-Class TypeScript / JavaScript Interop

Rather than compiling to TypeScript (which leaks JS semantics and weakens sandboxing), StateScript compiles **directly to WASM** and emits typed `.d.ts` + `.mjs` bindings alongside each `.wasm`:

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

## 6. Compiler Pipeline & Roadmap

```text
source.st
  → Lexer & Parser (recursive descent + Pratt expressions)
  → Checker (types, capabilities, dead/trap states, exhaustive events, serializable vars)
  → StateScript IR (state table + CFG + comptime codecs/grammars)
      ├──▶ source.wasm   (direct WASM emitter — no LLVM required)
      ├──▶ source.d.ts   (typed TS/JS host bindings)
      └──▶ source.mmd    (auto-generated Mermaid statechart diagram)
```

### Planned Milestones
- **v0.1 — Core Language & Reference IR Interpreter:** lexer (`<<<tag ... tag>>>`, `` $`...` ``), parser, checker, scoped durable `in`/`var`, `state`/`->`/`on`/`after`, pipe verbs, and reference IR interpreter as test oracle.
- **v0.2 — Direct WASM Backend & WIT Host:** `wasm-encoder` emitter (`br_table` state dispatch + opaque handle ABI), Node/Bun and Wasmtime hosts, generated `.d.ts` bindings.
- **v0.3 — Durability, Sandboxing & Agent Controls:** `transact`, `sandbox`, `errdefer`, `within` fuel/cost budgets, `secret` handles, provenance/taint policies, SQLite WAL + Durable Object adapters.
- **v0.4 — Protocols & Simulation:** binary `frame` codecs, `abnf` streaming parser generator, `postpone`, `every`, `invariant`, and `statescript sim` deterministic simulation tester.
