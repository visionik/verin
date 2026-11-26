# StateScript

> **Individually, many tools have pieces of this story: Go has great concurrency, Python has quick scripts, Temporal has durable workflows, Rust has safety, and Lean 4 has formal proofs. StateScript's unfair advantage is that all ten pillars live in one tiny, cohesive language that compiles to a single sandboxed `.wasm` binary.**

**StateScript** is a small, durable statechart, structured-pipeline, and protocol language designed from day one to compile to WebAssembly (zero npm dependencies, Node 22+).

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

## Documentation & Packages

- [**StateScript Whitepaper**](./docs/whitepaper.md) — TL;DR, problems solved, 10 pillars with analogies, Mermaid diagrams, user stories, glossary, and 5 compile-verified examples.
- [**Agent Primer (`statescript skill`)**](./docs/AGENT_PRIMER.md) — ~1,000-token EBNF + 5 Laws + stdlib + examples spec for AI agents.
- [**Standard Packages**](./packages/) — `use acp/client`, `use mcp/client`, `use http/router`, `use slack/approval`.
- [**Examples**](./examples/) — `01-hello.st` through `14-acp-client.st` + `lib/http.st`.
- [**Architecture, Spec, Security, Protocols & Platform Docs**](./docs/) — deep design specs and [`JOURNAL.md`](./JOURNAL.md).

---

## CLI Quickstart (Zero Dependencies, Node 22+)

```bash
# Run the full test suite (81 tests)
npm test

# Print the ~1,000-token Agent Primer
node src/cli.ts skill

# Launch the interactive browser Playground (Monaco IntelliSense + live Mermaid + Tests + Verify)
node src/cli.ts playground --port 4173

# Validate with machine-readable JSON diagnostics & canonical auto-formatting
node src/cli.ts check examples/13-actor-http-server.st --json
node src/cli.ts fmt examples/lib/http.st --check

# Run the multi-client Actor + Flow HTTP/1.1 server with durable snapshot persistence
node src/cli.ts serve examples/13-actor-http-server.st --port 8080 --snapshot store.json

# Generate strongly-typed TypeScript host bindings (including typed `view` getters)
node src/cli.ts bindgen examples/11-verified-deploy.st --name VerifiedDeploy --inline -o verified-deploy.ts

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

**v0.3.0** — Complete zero-dependency TypeScript compiler → standalone `.wasm` binary emitter + host runtime + structured concurrency (`parallel`/`race`/`par`) + durable `under` + parameterized `view`s + list match destructuring + formal verifier + LSP + interactive Playground (**81/81 tests passing**).
