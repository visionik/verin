# StateScript

> **Individually, many tools have pieces of this story: Go has great concurrency, Python has quick scripts, Temporal has durable workflows, Rust has safety, and Lean 4 has formal proofs. StateScript's unfair advantage is that all ten pillars live in one tiny, cohesive language that compiles to a single sandboxed `.wasm` binary.**

**StateScript** is a small, durable statechart, structured-pipeline, and protocol language compiling to **both** standalone sandboxed WebAssembly (`.wasm`) and **Full-LTO LLVM native binaries** (`--target native`, zero npm dependencies, Node 22+).

It is built for three overlapping worlds that currently force painful glue code:
1. **AI Agent Code Mode** — compact, token-efficient structured pipelines (`|`) that keep bulk files/logs outside the LLM's context window under strict capability sandboxing (`use`) and monotonic `policy` / `under` budgets.
2. **Durable Workflows** — pause for hours or days via tiny JSON snapshots without replay-from-line-1 `NonDeterminismError` fragility, with `transact`/`sandbox`/`errdefer`, durable `repeat`/`retry`, and hot `migrate from vN` upgrades.
3. **Portable, Verified Protocols & Actors** — Sans-I/O `protocol` statecharts (`accepts`/`emits`), binary `frame` codecs, RFC ABNF/EBNF `grammar` parsers, lock-free `flow` actors (`under channel(...)`), read-only `view`s, `trait`/`has`, `contract`s, hierarchical `run Child(...)`, exhaustive model checking (`statescript verify`), and 1:1 Lean 4 / TLA+ / Z3 export.

---

## Quick Taste

### 1. Agent Read-Only Pipeline (`policy` + `under` + `|`)
```js
use fs

policy audit = budget(fuel: 50000, calls: 200, time: 5s), caps(fs: "ro")

return under audit {
  fs.glob("src/**/*.ts")
    | map(fs.read)
    | where(.lines > 100)
    | select("path", "lines", "bytes")
    | sort(-.lines)
    | take(5)
}
```

### 2. Verified Durable Statechart (`policy`, `view`, `repeat`/`retry`, `transact`/`errdefer`)
```js
use fs, sh, web

policy ciRetry = retry(after: 5s, backoff: 2x, cap: 30s, jitter: 20%, max: 3)

input sha: str
var approved = false
view canShip: bool = approved

invariant !(inState(deploying) && !canShip)
eventually inState(done) || inState(aborted) || inState(timedOut)

state testing {
  repeat {
    res = try $`npm test`
    until res.ok
    retry under ciRetry
  } else -> aborted
  -> review
}

state review {
  on approve { approved = true } -> deploying
  on reject                      -> aborted
  after 24h                      -> timedOut
}

state deploying {
  out = transact {
    slot = web.post("https://deploy.example.com/slots", { sha: sha })?
    errdefer web.delete("https://deploy.example.com/slots/" + slot.json.id)
    fs.write(".deploy-sha", sha)
    $`./scripts/deploy.sh $sha`?
    "shipped"
  }
  if out.ok { -> done } else { -> aborted }
}

final state done
final state aborted
final state timedOut
```

---

## When to Use StateScript (and When Not To)

Think of StateScript as your **verifiable, durable, sandboxed control plane** — keep heavy compute in Rust/C/GPU, keep interactive UIs in TypeScript/React/Swift, and put state, protocols, retries, permissions, approvals, and agent plans in StateScript (`.wasm` + `statescript bindgen`).

| Best For | Why StateScript Shines |
|---|---|
| **AI agent workflows & tool orchestration** | Monotonic `under caps(...)` & `budget(...)`, `sandbox`/`transact` FS rollback, SSRF-safe `web`, zero-escape `<<<tag ... tag>>>`, and a `<1,500`-token primer (`statescript skill`). |
| **Long-lived durable workflows** (deploys, KYC, billing, approvals, Sagas) | Tiny JSON snapshots across hours/months, virtual timers, `repeat`/`retry` backoff+jitter, `parallel`/`race` Harel regions, `migrate from vN`, hash-chained journals, and live `view` queries. |
| **Sans-I/O protocol clients, servers & codecs** | First-class RFC 5234 `abnf`/`ebnf` (`parse.prefix`), binary `frame` codecs, `postpone`, constant-time `crypto.eq` + `secret` handles, and `statescript sim` fuzzing. |
| **Safety-critical control logic & policy engines** | Exhaustive BFS `statescript verify` (`invariant`, `ensure`, `eventually`) over the exact `.wasm` you ship, plus 1:1 Lean 4 / TLA+ / Z3 export. |
| **Structured CLI, DevOps & data-triage pipelines** | Argv-safe `` $`...` ``, pull-based early-closing streams, and `\|` verbs (`where`, `sort`, `group`, `tally`, `par`) replacing brittle Bash/Python glue. |

**Least Best For (use a different tool, or call it from StateScript as a capability/subprocess):**
- **CPU-heavy compute, ML, graphics, audio/video, compression, or game engines** — opaque host handles and fuel metering trade raw SIMD/linear-memory speed for sandboxing and determinism (write kernels in Rust/C/Zig).
- **Interactive frontend UIs / DOM / mobile apps** — StateScript is headless (though great as the embedded statechart brain under a React/SwiftUI app via `bindgen`).
- **Systems programming, kernels, drivers, databases, or sub-microsecond hot loops** — no manual memory layout, raw pointers, or bare-metal atomics by design.
- **Heavy third-party ecosystem glue** (PDFs, ImageMagick, Pandas, large vendor SDKs) — wrap those as a thin host capability or subprocess and let StateScript orchestrate them safely.

---

## Documentation & Packages

- [**StateScript Whitepaper**](./docs/whitepaper.md) — TL;DR, problems solved, 10 pillars with analogies, Mermaid diagrams, user stories, glossary, and 5 compile-verified examples.
- [**Agent Primer (`statescript skill`)**](./docs/AGENT_PRIMER.md) — ~1,000-token EBNF + 5 Laws + stdlib + examples spec for AI agents.
- [**Standard Packages**](./packages/) — `use acp/client`, `use mcp/client`, `use http/router`, `use slack/approval`.
- [**10 Real-World Library Ports**](./ports/README.md) — MIT/ISC/BSD ports (`gobreaker`, `eventsource-parser`, `node-retry`, `cookie`, `dotenv`, `ini`, `compare-versions`, `quick-lru`, `token-bucket`, `redis-parser`) with SLOC/complexity benchmarks & upstream bug fixes.
- [**Examples**](./examples/) — `01-hello.st` through `14-acp-client.st` + `lib/http.st`.
- [**Architecture, Spec, Security, Protocols & Platform Docs**](./docs/) — deep design specs and [`JOURNAL.md`](./JOURNAL.md).

---

## Dual Targets (`wasm` & `llvm`/`native`) + Execution Modes (`safe` vs. `fast`)

| Flag | Values | `safe` (default) | `fast` |
|---|---|---|---|
| `--target` | `wasm \| llvm \| native` | `wasm` | `wasm` / `native` (Full LTO `-O3 -flto=full`) |
| `--mode` | `safe \| fast` | `safe` | `fast` |
| `--fuel` | `full \| loops \| off` | `full` | `loops` |
| `--invariants` / `--no-invariants` | boolean | `true` | `false` |
| `--journal` / `--no-journal` | boolean | `true` | `false` |
| `--eager-snapshots` / `--lazy-snapshots` | boolean | `eager` | `lazy` |

Individual flags always override `--mode`. On our 10-library permissive-license benchmark suite ([`ports/README.md`](./ports/README.md)), LLVM native binaries are **13–35 KB**, **11×–60× faster than WASM**, and **beat hand-written V8 JS/TS on 7 of 10 libraries** (e.g., `gobreaker` **31 ns / 32M ops/s**, `token-bucket` **70 ns / 14.3M ops/s**, `node-retry` **2.5× faster**, `dotenv` **2.5× faster**, `ini` **2.4× faster**, `cookie` **2.3× faster**).

---

## CLI Quickstart (Zero Dependencies, Node 22+)

```bash
# Run the full test suite (WASM + LLVM native)
npm test

# Print the ~1,000-token Agent Primer
node src/cli.ts skill

# Compile to .wasm, LLVM IR (.ll), standalone native CLI binary, or native .so library
node src/cli.ts compile ports/gobreaker.st --mode fast -o gobreaker.wasm
node src/cli.ts compile ports/gobreaker.st --target llvm --mode fast -o gobreaker.ll --emit-header gobreaker.h
node src/cli.ts compile ports/gobreaker.st --target native --mode fast -o gobreaker-cli
node src/cli.ts compile ports/cookie.st --target native --mode fast -o libcookie.so

# Generate TypeScript (.wasm) OR native FFI bindings (Python ctypes, Go cgo, Rust FFI, Node N-API)
node src/cli.ts bindgen examples/11-verified-deploy.st --name VerifiedDeploy --inline -o verified-deploy.ts
node src/cli.ts bindgen ports/cookie.st --target native --lang python --lib ./libcookie.so -o cookie_bindings.py

# Launch the interactive browser Playground (Monaco IntelliSense + live Mermaid + Tests + Verify)
node src/cli.ts playground --port 4173

# Validate with machine-readable JSON diagnostics & canonical auto-formatting
node src/cli.ts check examples/13-actor-http-server.st --json
node src/cli.ts fmt examples/lib/http.st --check

# Run the multi-client Actor + Flow HTTP/1.1 server with durable snapshot persistence
node src/cli.ts serve examples/13-actor-http-server.st --port 8080 --snapshot store.json

# Exhaustive model checking (`invariant` + `ensure` + `eventually`) & Lean 4 / TLA+ / Z3 export
node src/cli.ts verify examples/11-verified-deploy.st
node src/cli.ts export examples/11-verified-deploy.st --format lean

# Run inline `test` blocks (virtual clocks) & generate Markdown docs
node src/cli.ts test examples/09-documented-workflow.st --doc
node src/cli.ts doc examples/09-documented-workflow.st

# Launch the zero-dep Language Server (JSON-RPC 2.0 over stdio)
node src/cli.ts lsp
```

## Status

**v0.4.0** — Dual-target zero-dependency compiler (**WASM sandbox** + **Full-LTO LLVM native** binaries & multi-language FFI bindings for Python/Go/Rust/Node) + `safe`/`fast` execution modes & granular switches + structured concurrency (`parallel`/`race`/`par`) + durable `under` + parameterized `view`s + formal verifier + LSP + interactive Playground + SQLite open-source benchmark corpus.
