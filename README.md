# Verin

**Software AI agents can write, and humans can actually trust.**

[Website (`verin-lang.org`)](https://verin-lang.org) · [Browser Playground](https://verin-lang.org/playground) · [Documentation](https://verin-lang.org/docs) · [FAQ](https://verin-lang.org/faq) · [208-Port Corpus](https://verin-lang.org/corpus) · [Live Server Stats](https://verin-lang.org/stats)

**Verin** (`.verin`) is a small, zero-dependency programming language combining **capability sandboxing**, **JSON-snapshot durability**, **statechart model checking**, and **dual compilation** from one source file to:
1. **Sandboxed WebAssembly (`.wasm`):** ~7.7 KB average binary, zero C toolchain, embedded capability manifest, deterministic fuel metering.
2. **Full-LTO LLVM Native binaries (`--target native`):** ~47.4 KB average standalone executables and C/Python/Go/Rust FFI libraries with no garbage collector and no borrow checker.
3. **Formal verification models:** built-in BFS model checking (`verin verify`) on the compiled `.wasm` binary plus 1:1 exports to **Lean 4**, **TLA+**, and **Z3 SMT-LIB2**.

---

## Quick Taste

### 1. AI Agent Read-Only Audit Pipeline (`use`, `policy`, `under`, `|`)

```verin
// Request filesystem capability up front (baked into the .wasm binary manifest)
use fs

// Monotonic policy: nested code can tighten limits, never widen them
policy audit = budget(fuel: 50000, calls: 200, time: 5s), caps(fs: "ro")

// Filter inside the WASM sandbox; `|` pipes output, `.` is the current item
return under audit {                      // Enforce read-only + fuel cap
  fs.glob("src/**/*.ts")                  // 1. Match paths inside sandbox
    | map(fs.read(.))                     // 2. Read files inside host (not LLM context)
    | where(.lines > 100)                 // 3. Keep files > 100 lines
    | select("path", "lines", "bytes")    // 4. Return metadata only
    | sort(-.lines)                       // 5. Sort descending by line count
    | take(5)                             // 6. Return top 5 as compact JSON
}
```

### 2. Verified Durable Deploy Gate (`state`, `view`, `invariant`, `transact` + `unwind`)

```verin
use fs, sh, web                           // Explicit capability manifest

// Reusable exponential backoff schedule with +/-20% anti-storm jitter
policy ciRetry = retry(after: 5s, backoff: 2x, cap: 30s, jitter: 20%, max: 3)

input sha: str                            // Immutable run input
var approved = false                      // Durable state (persisted in JSON snapshots)
view canShip: bool = approved             // Pure read-only view for callers & proofs

// Checked by `verin verify` on the compiled .wasm binary before deploy:
invariant !(inState(deploying) && !canShip)
eventually inState(done) || inState(aborted) || inState(timedOut)

state testing {
  repeat {
    res = try $`npm test`                 // Argv-safe shell execution
    until res.ok
    retry under ciRetry
  } else -> aborted
  -> review
}

// Pauses cleanly as a JSON snapshot while waiting for human approval or 24h timer
state review {
  on approve { approved = true } -> deploying
  on reject                      -> aborted
  after 24h                      -> timedOut
}

state deploying {
  // Atomic state rollback + LIFO `unwind` cleanup on any `?` failure
  out = transact {
    slot = web.post("https://deploy.example.com/slots", { sha: sha })?
    unwind web.delete("https://deploy.example.com/slots/" + slot.json.id)
    fs.write(".deploy-sha", sha)
    $`./scripts/deploy.sh $sha`?          // `$sha` passed as single safe argv token
    "shipped"
  }
  if out.ok { -> done } else { -> aborted }
}

final state done
final state aborted
final state timedOut
```

---

## Empirical Evidence: 208-Library Corpus

To measure Verin beyond micro-benchmarks, we ported **208 permissively licensed open-source libraries** (196 JavaScript, 11 TypeScript, 1 Go; MIT / ISC / BSD / Apache-2.0) and recorded 3-way benchmarks in [`corpus/benchmarks.sqlite`](./corpus/benchmarks.sqlite), inspectable side-by-side at **[verin-lang.org/corpus](https://verin-lang.org/corpus)**:

| Metric | Measured Result (`corpus/benchmarks.sqlite`) |
| :--- | :--- |
| **Source lines (SLOC)** | `38,032 -> 17,206` (**-54.8%**) |
| **Cyclomatic complexity** | `8,473 -> 6,240` (**-26.4%**) |
| **Sandboxed `.wasm` size** | **7.7 KB** avg (3.2 KB to 17.2 KB) |
| **LLVM Native binary size** | **47.4 KB** avg (29.5 KB to 203.8 KB) |
| **Verin WASM (`i64`) vs OG** | Faster on **12 / 208** (median **0.19x**, max **2.96x**; pays JS-to-WASM marshaling + fuel metering in Node) |
| **Verin LLVM Native vs OG** | Faster on **147 / 208** (median **1.53x**, geomean **1.58x**, range **0.05x to 49.71x**) |

The two targets serve different roles: use **`.wasm`** when you want tiny, portable, zero-C-toolchain sandboxing (browsers, edge hosts, AI agent runners), and **LLVM Native** when you want standalone executables, FFI libraries, or high-throughput server workloads.

### Dogfooded Live in Production
**[verin-lang.org](https://verin-lang.org)** is served directly by a verified Verin HTTP/2 + HTTP/1.1 WebAssembly server ([`website/server.verin`](./website/server.verin) + [`website/lib/http2.verin`](./website/lib/http2.verin)) running under `caps(fs: "ro")`, with live telemetry at **[verin-lang.org/stats](https://verin-lang.org/stats)**.

---

## Where Verin Fits (and Where It Doesn't)

Think of Verin as a **verifiable, durable, sandboxed layer** that embeds cleanly into existing stacks via `verin bindgen` (TypeScript/Node, C, Python, Go, Rust):

- **Strong fit:** AI-agent tool sandboxes, long-running workflows (approvals, retries, sagas, `migrate from vN`), Sans-I/O binary/text protocols (`frame`, `grammar`), safety-critical statecharts (`invariant`, `eventually`), and structured automation pipelines.
- **Not trying to replace:** Web UI frameworks (React/SwiftUI), ML training ecosystems (PyTorch/NumPy), or OS kernels. Keep your existing stack and embed `.verin` modules where sandboxing, durability, or formal verification matter.

---

## CLI Quickstart (Zero Runtime Dependencies, Node 22+)

```bash
# Install globally from npm (provides the `verin` CLI) — or run via `npx verin-lang ...`
npm i -g verin-lang

# Print the <1,500-token AI Agent Primer
verin skill

# Start the Verin MCP Code-Mode Sandbox (Streamable HTTP or stdio for Claude Code / Cursor / Codex)
verin mcp --http --port 3100 --root . --caps fs:ro,pty --fuel 100000
verin mcp --stdio --root . --caps fs:ro,pty
```

Or clone the repository to run the full 141-test suite and 208-library corpus:

```bash
git clone https://github.com/visionik/verin
cd verin

# Run the full 141-test suite (Safe WASM, Fast i64 WASM, LLVM Native, bindgen, MCP, verify, website)
npm test

# Exhaustive BFS model checking & Lean 4 / TLA+ / Z3 export
node src/cli.ts verify examples/11-verified-deploy.verin
node src/cli.ts export examples/11-verified-deploy.verin --format lean

# Compile to .wasm, LLVM IR (.ll), standalone native executable, or shared library (.so)
node src/cli.ts compile ports/gobreaker.verin --mode fast -o /tmp/gobreaker.wasm
node src/cli.ts compile corpus/ports/p-limit.verin --target native --mode fast -o /tmp/p-limit
node src/cli.ts compile ports/cookie.verin --target native --mode fast -o /tmp/libcookie.so

# Generate typed bindings (TypeScript, Python ctypes, Go cgo, Rust FFI, Node)
node src/cli.ts bindgen examples/11-verified-deploy.verin --name VerifiedDeploy --inline -o /tmp/deploy.ts
node src/cli.ts bindgen ports/cookie.verin --target native --lang python --lib /tmp/libcookie.so -o /tmp/cookie.py

# Format, check, test inline blocks, generate Markdown + Mermaid docs, or run LSP
node src/cli.ts fmt examples/lib/http.verin --check
node src/cli.ts test examples/09-documented-workflow.verin --doc
node src/cli.ts doc examples/09-documented-workflow.verin
node src/cli.ts lsp

# Serve a Verin HTTP/2 + HTTP/1.1 WASM server locally
node src/cli.ts serve website/server.verin --root website/dist --port 8080 --verify
```

### MCP Client Config (Claude Code / Cursor / Codex / Antigravity)

```json
{
  "mcpServers": {
    "verin": {
      "command": "npx",
      "args": ["-y", "verin-lang", "mcp", "--stdio", "--root", ".", "--caps", "fs:ro,pty"]
    }
  }
}
```

Exposes `verin_run` (sandboxed `.verin -> .wasm` execution under strict capabilities & fuel limits), `verin_verify` (BFS model checking + Lean 4/TLA+/Z3 export), `verin_check`, and `verin_skill`.

*(Clang/LLVM is optional and only required for `--target native` builds. Everything else runs on Node 22+ with zero npm runtime packages.)*

---

## Documentation & Key Files

- [**Introduction & Quickstart**](./docs/verin-intro.md) — plain-English tour with Mermaid diagrams and 6 compiled examples.
- [**FAQ**](./docs/faq.md) — honest answers for engineers & technical leaders (OOP / Alan Kay, LLM cold-start, apples-to-apples corpus scope, crash-before-checkpoint idempotency, code upgrades with `migrate from vN`, formal verification boundaries).
- [**AI Agent Primer (`SKILL.md`)**](./docs/AGENT_PRIMER.md) — compact `<1,500`-token spec designed for LLM context windows.
- [**Language Specification**](./docs/language-spec.md) · [**Stdlib & Interop**](./docs/stdlib-and-interop.md) · [**Protocols & Codecs**](./docs/protocols.md) · [**Security Model**](./docs/security.md) · [**Architecture**](./docs/architecture.md) · [**Platform & Flows**](./docs/platform.md) · [**v0.5 High-Perf Primitives**](./docs/v0.5-high-perf-spec.md) · [**v0.6 Targets & Inline WASM SIMD**](./docs/v0.6-targets-and-inline-wasm.md) · [**Whitepaper**](./docs/whitepaper.md)

## License

MIT — see [`package.json`](./package.json). Pre-1.0 (`v0.4.0`), actively developed.
