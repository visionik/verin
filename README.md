# StateScript

> **"What if Temporal, Nushell, XState, and Wasmtime had a baby — and it compiled to a 30 KB `.wasm` file."**

**StateScript** is a small, durable statechart, shell-pipeline, and protocol language designed from day one to compile to WebAssembly.

It is built for three overlapping worlds that currently force painful glue code:
1. **AI Agent Code Mode** — compact, token-efficient data + shell pipelines that keep bulk files/logs outside the LLM's context window under strict capability sandboxing.
2. **Durable Workflows** — pause for hours or days (human approvals, timers, CI runs, retries) via tiny, human-readable state snapshots—without replay-from-line-1 `NonDeterminismError` fragility.
3. **Portable Protocol Implementations** — Sans-I/O statecharts with native binary `frame` codecs and streaming `grammar` (`abnf` & `ebnf`) parsers that compile once to `.wasm` and embed anywhere.

---

## Core Ideas

- **Every file *is* a machine:** A 1-line script needs zero boilerplate (implicit single state); multi-step workflows and protocols declare top-level `input`, `var`, and `state` blocks with `->` transitions.
- **Scoped durable state (no `ctx.`):** `input` and `var` at machine or state scope are automatically persisted in the snapshot while active and dropped on `exit`; block-local bindings stay ephemeral.
- **Unified `|` pipelines:** Seamlessly pipe between `` $`...` `` argv-safe shell commands, system library calls (`fs`, `git`, `web`, `pty`), and jq/Nushell-style data verbs (`where`, `map`, `select`, `sort`, `tally`, `take`, `grep`, `parse`, `par`) with `.` implicit subject.
- **Zero-escape raw blocks (`<<<tag ... tag>>>`):** Symmetric inline and multi-line raw literals with automatic dedent—no quote, backtick, or triple-quote collisions when writing embedded code.
- **Transactional & sandboxed execution:** `transact { ... }` (commit by default, rollback on failure), `sandbox { ... }` (discard by default unless `commit`), `errdefer` for Saga rollbacks, opaque `secret` handles, provenance/taint tracking, Duran-style `require` sign-offs, and hard WASM-metered `within` budgets.
- **Local + Edge portable:** One `.wasm` + auto-generated `.d.ts` wrapper runs identically in local harnesses (Node/Bun/Wasmtime + SQLite) and edge/serverless workers (Cloudflare Workers/Durable Objects).

---

## Quick Taste

### 1. Hello World
```js
use pty

input name: str = "world"
pty.write("Hello, ${name}!\n")
return "Hello, ${name}!"
```

### 2. Agent Shell + Data Pipeline
```js
use fs, sh

big = fs.glob("src/**/*.ts")
  | par(fs.read)
  | where(.lines > 200 && .text.has("TODO"))
  | map({ path: .path, lines: .lines, todos: .grep("TODO").len })
  | sort(-.todos)
  | take(5)

diff = cd "packages/core" {
  $`git diff --numstat $base_ref` | lines | grep("src/") | take(20)
}

return { top_todos: big, diff }
```

### 3. Durable Statechart Workflow
```js
use fs, git, web, sh

input repo: str
input sha: str
var attempts = 0

state testing {
  attempts += 1
  res = try $`npm test`
  if res.ok       { -> review(res.passed) }
  if attempts < 3 { -> backoff(res.tail(20)) }
  -> failed(res.tail(30))
}

state backoff(last_err: str) {
  after 30s -> testing
}

state review(passed: int) {
  entry { web.post("/notify", { repo, sha, passed }) }
  on approve(by) -> deploying(by)
  on reject(why) -> aborted(why)
  after 24h      -> timed_out
}

state deploying(by: str) {
  pr = web.post("/deploys", { sha, by })?
  errdefer web.delete("/deploys/" + pr.id)
  $`./scripts/deploy.sh $sha`?
  -> done({ sha, by })
}

final state done(out)
final state failed(log)
final state aborted(reason)
final state timed_out
```

---

## Documentation & Examples

- [**StateScript Whitepaper**](./docs/whitepaper.md) — executive TL;DR, the problems StateScript solves, 10 benefit-driven pillars with user stories, Mermaid diagrams, glossary, and 5 richly commented examples.
- [**Language Specification & Grammar**](./docs/language-spec.md) — syntax, EBNF grammar, pipes, `<<<tag ... tag>>>`, scoped durability, `transact`/`sandbox`, `defer`/`errdefer`, OTP `restart`/`migrate`, budgets, and secrets.
- [**Architecture & WASM Platform**](./docs/architecture.md) — 3-layer design, universal `init`/`step`/`migrate` WASM ABI, WIT capabilities (`fs`, `git`, `web`, `sh`, `pty`, `crypto`, `llm`), opaque handles, TS/JS bindings, and roadmap.
- [**Security, Sandboxing & Governance**](./docs/security.md) — OCap attenuation, opaque secrets, taint/declassification, SSRF defenses, signed snapshots, hash-chained journals, authority/sign-off policies, actionable refusals, and fencing-token reservations.
- [**Protocol Implementations**](./docs/protocols.md) — Sans-I/O `protocol` machines (`accept`/`emits`), binary `frame` codecs, unified `grammar` (`abnf` + `ebnf`) streaming parsers, `postpone`, virtual timers, and `statescript sim`.
- [**Platform: Flows, LSP, Telemetry, Flags, Testing & Docs**](./docs/platform.md) — Flow-Based Programming (`flow`) with 8 semantic edge verbs (`feeds`, `informs`, `gates`, `cancels`, `triggers`, `supervises`, `compensates`, `exchanges`), `statescript lsp`, OpenTelemetry, OpenFeature/Accretive flags, inline `test`, and `statescript doc`.
- [**System Library, Streams & Interop**](./docs/stdlib-and-interop.md) — `camelCase` convention, Tier 1 Pure + Tier 2 Capabilities, uniform `.stream`/`.batch` modifiers, zero-copy `stream` I/O, zero-keyword `: Source`/`: Transform`/`: Sink`/`: Codec` machine contracts, and `extern capability` / `wasm` / `mcp` / `openapi` / `graphql` with content-hash pinning.
- [**Examples**](./examples/) — `01-hello.st` through `08-mini-protocol.st` (including `06-durable-approval.st`, `07-release-flow.st`, `08-mini-protocol.st`).
- [**Changelog**](./CHANGELOG.md)

---

## Try the v0.2 Spike (Zero Dependencies, Node 22+)

```bash
# Run the full test suite (57 tests: WASM emitter, fn, modules, stdlib sql/kv/web/git/fs, ACP client, transact/sandbox/defer/within/migrate, bindgen, streams, TCP HTTP/1.1 & actor flow servers, formal verification)
npm test

# Run the live performance benchmark suite
npm run bench

# Run a multi-client Actor + Flow HTTP/1.1 server with durable snapshot persistence
node src/cli.ts serve examples/13-actor-http-server.st --port 8080 --snapshot store.json

# Generate strongly-typed TypeScript host bindings from any .st or .wasm file
node src/cli.ts bindgen examples/11-verified-deploy.st --name VerifiedDeploy --inline -o verified-deploy.ts

# Exhaustive bounded model checking (`invariant` + `ensure` + `eventually`) & formal export (Lean 4 / TLA+ / SMT-LIB2)
node src/cli.ts verify examples/11-verified-deploy.st
node src/cli.ts export examples/11-verified-deploy.st --format lean
node src/cli.ts export examples/11-verified-deploy.st --format tla
node src/cli.ts export examples/11-verified-deploy.st --format smt

# Run streaming I/O + user-defined `: Transform` machine example
node src/cli.ts run examples/10-streaming-io.st

# Run inline `test` blocks + executable doctests inside a .st file
node src/cli.ts test examples/09-documented-workflow.st --doc

# Generate living Markdown docs (Mermaid diagram, capability manifest, RFC ASCII frame bit-layout)
node src/cli.ts doc examples/09-documented-workflow.st

# Run Hello World (compiles examples/01-hello.st -> .wasm -> executes)
node src/cli.ts run examples/01-hello.st --input name=StateScript

# Compile a durable statechart to standalone .wasm (~3 KB!) & inspect its embedded capability manifest
node src/cli.ts compile examples/06-durable-approval.st -o approval.wasm
node src/cli.ts inspect approval.wasm

# Deterministic protocol simulation (binary frame, ABNF, postpone, crypto.eq, invariants)
node src/cli.ts sim examples/08-mini-protocol.st --seed 42 --steps 500

# Multi-machine FBP flow with semantic edges (feeds, gates, informs, triggers, cancels) + Mermaid diagram
node src/cli.ts diagram examples/07-release-flow.st
node src/cli.ts flow examples/07-release-flow.st --send ci:build:abc123 --send reviewer:approve:alice --send watchdog:trip:over_budget

# Launch the zero-dep Language Server (JSON-RPC 2.0 over stdio)
node src/cli.ts lsp
```

## Status

Working v0.1 TypeScript compiler spike (direct `.wasm` binary emitter + zero-dep host runtime + `node:test` suite).
