# Proposal: Parallel Verin (Structured, Race-Free Native Concurrency)

**Status:** Draft RFC
**Targets:** LLVM Native (`--target native`), WebAssembly (`wasm` / `wasm-rt`), Formal Verifier (`verin verify`)
**Motivation:** Give Verin first-class, zero-ceremony concurrency that matches or surpasses Go in ergonomics and throughput, while eliminating Go's classic failure modes (data races, goroutine leaks, manual `context.Context` plumbing, and `select` priority starvation) by construction.

---

## 1. Goals & Non-Goals

### Goals
1. **Zero data races by construction:** Static checking (`checkNoConcurrentMutation`) plus runtime freeze-on-share makes shared-memory data races impossible without Rust lifetime annotations or runtime mutexes.
2. **Structured concurrency with automatic cancellation:** Every concurrent operation has a lexical lifetime. When a `race` finds a winner or a `within` deadline expires, all losing sockets, timers, and subprocesses abort automatically within microseconds. Zero leaked threads, zero leaked file descriptors, zero zombie processes.
3. **Zero sequential overhead:** Single-threaded Verin code pays **0% regression** (no atomic refcounts on hot paths, `n <= 1` inline elision, and link-time stripping of `pthread` code from pure single-threaded binaries).
4. **High parallel throughput for both CPU and I/O:** Bounded persistent OS thread pool with per-worker bump arenas for CPU/mixed blocking work, fused with `poll()`-based cancellable sockets and optional `net.poll` for high-connection-count servers.
5. **Deterministic WASM & formal verification compatibility:** `parallel` and `| par(...)` produce bit-for-bit identical results on WASM and LLVM Native; `verin verify` suffers zero thread-interleaving state explosion.

### Non-Goals
- Unstructured fire-and-forget `go fn()` spawning that can outlive its scope.
- Shared mutable memory between concurrent branches.
- Requiring WASM threads or `SharedArrayBuffer` for core `.wasm` portability.

---

## 2. How Verin Compares to Go and Rust

| Dimension | Go (`go` + `chan` + `select`) | Rust (`tokio` / `rayon`) | Parallel Verin |
| --- | --- | --- | --- |
| **Data race safety** | Runtime detector only (`-race`); concurrent map writes panic | Compile-time (`Send`/`Sync` + borrow checker) | Compile-time (`checkNoConcurrentMutation`) + freeze-on-share (zero lifetime annotations) |
| **Lifecycle / leak safety** | Unstructured; goroutines easily leak | Structured if using scoped tasks | Strictly structured (`parallel`, `race`, `\| par`, `\| race`) |
| **Loser cancellation** | Manual `context.Context` threaded through every call | Drop-based `Future` cancellation | Automatic scoped `cancel_fd` (`poll` + `SIGTERM`) |
| **Priority / tie-breaking** | Pseudo-random `select` (can starve control channels) | Manual `biased;` in `select!` | Deterministic source order; `cancels` > `gates` > `feeds` in `flow` |
| **Blocking I/O + CPU mix** | M:N goroutines + netpoller | Separate async runtime + `spawn_blocking` | Persistent worker pool + `poll()` cancellation + optional `net.poll` |
| **Formal verification** | None | External tools only | Built-in `verin verify` (no thread interleaving explosion) |

---

## 3. Idiomatic Verin Surface Syntax

Verin already parses and checks `parallel { ... }`, `race { ... }`, `within <dur>`, and `| par(...)`. This proposal completes their LLVM Native execution semantics and adds one natural pipe verb (`| race(...)`).

### 3.1 Structured List Fan-Out (`| par`)
Evaluates every item concurrently and returns results in **exact input order**:

```verin
// Default worker count: min(items.len, poolSize); inline if items.len <= 1
hashes = files | par(f => crypto.sha256(fs.read(f).text))

// Explicit concurrency bound
responses = urls | par(u => postEvent(u, payload), workers: 8)
```

### 3.2 Structured Heterogeneous Fan-Out (`parallel { ... }`)
Evaluates named branches concurrently and returns a record with every branch's value:

```verin
res = parallel {
  audit   = emitAuditFile(logPath, ev)
  primary = postDecision(primaryUrl, ev)
}
// res.audit, res.primary
```

### 3.3 Structured Race with Automatic Cancellation (`race { ... }`)
Runs all branches concurrently; the first branch to succeed wins, and **every losing branch is immediately cancelled and joined** before returning `{ winner, value }`:

```verin
win = race {
  primary = askHttp(primaryUrl, ev)
  backup  = askNats(natsUrl, ev)
} within 3s
```

If two branches complete simultaneously, tie-breaking is deterministic by **source declaration order** (higher priority listed first).

### 3.4 Dynamic List Race (`| race`)
Solves the real-world multi-sink fan-out problem (like `anyhook` with multiple configured decision sinks, one of which may be unreachable with a 120s timeout):

```verin
// Runs all deciding sinks concurrently; the first result satisfying `until:`
// wins and immediately cancels all remaining sockets and subprocesses!
decision = decidingPlans | race(
  p => emitOneSink(p, payload, token, true, timeoutMs),
  until: r => r.resolved,
  workers: 8,
) within timeoutMs
```

Compare against Go (`deftai/anyhook/internal/sink/sink.go`), where the same pattern takes ~70 lines of `context.WithCancel`, `sync.WaitGroup`, buffered channels, and `select`. In Verin it is a single declarative expression with guaranteed cleanup.

### 3.5 Stateful Actor Concurrency (`machine` + `flow`)
For long-lived stateful concurrency (Verin's counterpart to goroutines + channels), Verin uses multi-machine `flow` graphs with explicit priority edges:

```verin
flow {
  Watchdog.tripped cancels Deployer
  Reviewer.ok      gates   Deployer
  Builder.artifact feeds   Deployer.ship
}
```

Edge priority is strict and deterministic: **`cancels` > `gates` > `feeds`**.

---

## 4. Runtime Safety: Solving the 5 Concurrency Hazards

Spawning raw OS threads against Verin's current `runtime/verin_rt.c` would trigger five subtle bugs. Each has a clean, zero-hot-path-overhead fix.

### Hazard 1: Non-Atomic `rc`, CoW Races, and Lazy String Hashing
- **Problem:** `VerinStr`, `VerinList`, `VerinRec`, `VerinStruct`, and `VerinTypedBuf` use a non-atomic `uint32_t rc`. Two workers inspecting a captured parent container could both observe `rc == 1` and mutate in place. Additionally, `verin_str_hash()` lazily writes `s->hash` on first lookup (`runtime/verin_rt.c:302`), which is a C11 data race under concurrent reads.
- **Solution: Freeze-on-Share (`VERIN_FLAG_SHARED`):**
  1. Reserve bit `1024u` (`VERIN_FLAG_SHARED`) in the `flags` word of all heap objects.
  2. Immediately before dispatching workers, run a fast `verin_freeze_shared(VerinVal v)` walk over captured inputs:
     - For `VerinStr`: eagerly compute `s->hash = fnv1a_32(s->ptr, s->len)` if `0`, then set `VERIN_FLAG_SHARED`.
     - For `VerinList` / `VerinRec` / `VerinStruct` / `VerinTypedBuf`: if already `VERIN_FLAG_SHARED`, return immediately (O(1) cycle/DAG cutoff); otherwise set `VERIN_FLAG_SHARED` and recurse into children.
  3. In all CoW mutation paths (`verin_rec_set_dyn`, `verin_list_append_local`, `verin_tbuf_cow_*`, etc.): treat `VERIN_FLAG_SHARED` as "not uniquely owned", forcing a clone into the worker's own local arena and **never writing `rc` on a shared object**.
- **Result:** Zero atomic instructions in single-threaded code (0% regression), zero copying of read-only inputs (workers share large strings, `u8[]` buffers, and config records directly), and 100% ThreadSanitizer (TSan) clean.

### Hazard 2: Bump-Arena Contention & Return Value Lifetime
- **Problem:** `VerinRtHeader.arena` is a non-atomic bump pointer.
- **Solution: Per-Worker Isolated Arenas + Result Promotion:**
  1. Each worker thread in the pool owns a dedicated `VerinRtHeader` with its own private bump arena (reused across tasks via O(1) slab reset).
  2. During execution, the worker allocates strictly out of its own arena with **zero locks**.
  3. On completion, the parent (or join step) deep-copies the worker's single return `VerinVal` into the parent's arena via `verin_clone_into_arena(parent_h, worker_val)`. Scalar returns (`int`, `float`, `bool`, `null`) copy **0 bytes**.
  4. The worker's arena resets to its first slab in O(1) for the next task.

### Hazard 3: Un-Cancellable Blocking I/O and Leaked Losers
- **Problem:** If a `race` winner resolves in 2 ms while a losing branch is blocked in `connect()` or `read()` against a blackholed IP, `pthread_join` stalls for 120 s and `pthread_detach` leaks threads and file descriptors.
- **Solution: Scoped `VerinCancelToken` (`eventfd` / self-pipe + `poll`):**
  1. Add a lightweight cancel token pointer (`VerinCancelToken* cancel;`) to `VerinRtHeader` (default `NULL` in non-cancellable contexts):
     ```c
     typedef struct VerinCancelToken {
       _Atomic uint32_t cancelled;
       int wake_rd; /* eventfd on Linux, pipe[0] on macOS/BSD */
       int wake_wr; /* eventfd on Linux, pipe[1] on macOS/BSD */
     } VerinCancelToken;
     ```
  2. In `runtime/verin_posix.c`:
     - `net.tcpConnect` / `net.unixConnect`: set `O_NONBLOCK`, call `connect()`, then `poll()` on `{sock_fd, cancel->wake_rd}` with remaining timeout.
     - `net.readLine` / `net.readExact` / `net.readAll` / `net.write`: `poll()` on `{sock_fd, cancel->wake_rd}` before I/O; return early if `cancelled` is set.
     - `proc.exec`: `poll()` on `{out_p[0], err_p[0], cancel->wake_rd}`; if cancelled, send `SIGTERM` (followed by `SIGKILL` grace fallback) and `waitpid()` cleanly so no zombie process ever survives.
  3. For CPU-bound loops inside a `race` / `within`: check `h->cancel && atomic_load_relaxed(&h->cancel->cancelled)` on fuel checkpoints (amortized every N loop iterations, near-zero overhead).
  4. When a winner resolves or `within` expires: set `cancelled = 1` and write 1 byte to `wake_wr`. Every losing worker wakes from `poll()` in **<10 us**, closes its fds, reaps any child PID, and returns cleanly so the parent `join`s deterministically.

### Hazard 4: Runtime & Libc Non-Reentrant Traps
- **Small-int string table:** Initialize `verin_small_int_strs` (`runtime/verin_rt.c:365`) via `pthread_once` (or eagerly in `verin_par_pool_init` before spawning any worker thread).
- **`SIGPIPE` protection:** Pass `MSG_NOSIGNAL` on Linux socket writes (and `SO_NOSIGPIPE` on macOS) plus `signal(SIGPIPE, SIG_IGN)` once on pool/net init so a remote peer closing a socket mid-write never terminates the process.
- **DNS resolution:** `getaddrinfo` is thread-safe in POSIX; for ultra-short cancellation deadlines on dead DNS servers, DNS stays bounded by OS resolver timeouts or non-blocking connect after resolution.

### Hazard 5: Thread Explosion & Priority Starvation
- **Problem:** `[0..10000] | par(f)` spawning 10,000 OS threads exhausts memory and thrashes the scheduler.
- **Solution: Bounded Persistent Pool + Adaptive Chunking + Inline Elision:**
  - **Inline fast path (`n <= 1`):** Execute directly on the caller thread. Zero mutexes, zero wakeups, zero freeze overhead.
  - **Lazy persistent worker pool:** On first concurrent call with `n >= 2`, start a pool of `W` reusable OS threads (default `min(nproc, 16)` for CPU work; up to `min(n, 32)` for I/O or explicit `workers: N`). Wakeups use a futex/condvar (~5 us vs ~40 us `pthread_create`).
  - **Work chunking for large lists:** When `items.len > W * 4` in `| par(fn)`, workers pull contiguous index chunks (e.g. atomic `next_idx` fetch-add) rather than allocating `N` task structs. Each worker slot is **64-byte cache-line aligned** to eliminate false sharing on result writes.
  - **Deterministic priority:** Tasks are queued in source/index order; `race` tie-breaks by lowest branch index; cancellation preempts queued tasks before they even start (`if (cancelled) skip`).

---

## 5. High-Connection Native Servers (`net.poll`)

While `| par` and `| race` cover CLI fan-out (`anyhook`), parallel builds, and CPU parallelism, standalone native servers (e.g. compiling `website/server.verin` to a standalone 250 KB native binary without Node.js) need single-threaded event-loop multiplexing for 1,000+ idle sockets.

Under `use net` (`-DVERIN_CAP_NET`), `runtime/verin_posix.c` can expose 4 minimal primitives (~60 lines total, link-time stripped when `net` is not granted):
- `net.listen(host, port)` -> listening `fd` (`SO_REUSEADDR`, `O_NONBLOCK`)
- `net.accept(listenFd)` -> client `fd` (or `-1`)
- `net.poll(fds, timeoutMs)` -> list of ready `{ fd, readable, writable, hup }` records (also wakes on `cancel_fd` if inside a `within`/`race` scope)
- `net.setNonBlocking(fd, enabled)` -> `bool`

This mirrors Go's architecture (a netpoller for massive socket concurrency + bounded worker threads for blocking/CPU work), while keeping the C surface tiny and capability-gated.

---

## 6. Cross-Target Semantics & Capability Security

| Target | `\| par` & `parallel` | `race` & `\| race` | `net.poll` / POSIX | Binary / Security Guarantee |
| --- | --- | --- | --- | --- |
| **LLVM Native (pure, no caps)** | Sequential fallback (or optional pure CPU pool via `--allow-cap par`) | Sequential fallback | Not linked | `nm -u`: 0 `pthread`/`socket`/`fork` symbols |
| **LLVM Native (`--allow-cap ...`)** | Persistent thread pool, per-worker arena, freeze-on-share, exact order | Concurrent + instant `cancel_fd` abort on losers | Linked only if `net` granted | `nm -u`: only granted caps present; TSan clean |
| **WASM (Safe / Fast `i64`)** | Deterministic sequential evaluation (bit-for-bit identical output) | Deterministic source-order first ok | Host-mediated (`call_host`, default-deny) | 232 KB pure `.wasm`, zero WASI, zero `SharedArrayBuffer` |
| **JS/Node Host (`src/host.ts`)** | Optional async `Promise.all` batching for async host caps (`web.*`, `llm.*`) | Optional `Promise.race` with `AbortController` | Native Node libuv | Sandboxed by host capability policy |
| **Formal Verifier (`verin verify`)** | Models branch outputs without thread-interleaving blowup | Models nondeterministic winner choice over branch outcomes | Abstracted | Exhaustive BFS stays fast and sound |

---

## 7. Implementation Roadmap

### Phase 1: Safe Runtime Foundations (`runtime/verin_rt.c`, `runtime/verin_posix.c`, `src/native-build.ts`)
1. Add `VERIN_FLAG_SHARED` (`1024u`) to `runtime/verin_rt.h`, implement `verin_freeze_shared` and `verin_clone_into_arena`, and guard CoW mutations against `VERIN_FLAG_SHARED`.
2. Make `verin_small_int_strs` init thread-safe (`pthread_once`) and suppress `SIGPIPE` in `verin_posix.c`.
3. Implement `VerinCancelToken` (`eventfd` on Linux, pipe fallback on macOS/BSD) and wire `poll({fd, cancel_fd})` into `net.*` and `SIGTERM` cleanup into `proc.exec`.
4. Implement the bounded persistent worker pool (`verin_par_run` + `verin_race_run`) with 64-byte aligned worker slots, per-worker reusable bump arenas, and `n <= 1` inline elision.

### Phase 2: Compiler & Language Wiring (`src/parser.ts`, `src/checker.ts`, `src/llvm-emit.ts`, `src/wasm-emit.ts`)
1. Add `| race(fn[, until: pred, workers: N])` pipe verb and optional `workers: N` named arg on `| par(...)`.
2. In `src/llvm-emit.ts`, outline `| par`, `| race`, `parallel { ... }`, and `race { ... }` bodies into static LLVM worker thunks `(ptr worker_m, ptr env, i64 item) -> i64`, freezing captured env values and dispatching through `verin_par_run` / `verin_race_run`.
3. Wire `within <dur>` to attach a deadline timer to the scope's `VerinCancelToken`.
4. Support deterministic sequential `| race(...)` in `src/wasm-emit.ts` for full 3-engine parity.

### Phase 3: Native Server Primitives (`runtime/verin_posix.c`)
1. Add `net.listen`, `net.accept`, `net.poll`, and `net.setNonBlocking` under `#ifdef VERIN_CAP_NET`.
2. Prove with a standalone native `website/server.verin` build.

---

## 8. Verification & Benchmark Plan

Before marking Phase 1+2 complete, all four gates must pass:
1. **ThreadSanitizer (`-fsanitize=thread`) stress suite:** 1,000 iterations of nested `| par`, `parallel`, and `race` sharing deeply nested captured `record`/`list`/`str` trees with heavy CoW writes inside workers -> **0 TSan warnings**.
2. **Leak & cancellation audit (`lsof` / `/proc/self/fd`):** `race` against a local server + a blackholed TCP socket (120s timeout) + a `sleep 60` `exec://` subprocess -> resolves in **<15 ms**, open FD count returns to baseline, and zero child processes remain.
3. **Real `anyhook` multi-sink benchmark:** 100% pure Verin `anyhook` with 2 slow HTTP sinks (100 ms each) completes in **~103 ms** (vs ~205 ms sequential); with 1 fast sink (2 ms) + 1 blackholed sink (10 s), completes in **<5 ms** via `| race(..., until: r => r.resolved)`.
4. **Sequential non-regression & `nm -u` audit:** Pure single-threaded benchmarks show **<1% delta**, and pure binaries link **zero** `pthread` / `socket` / `fork` symbols.
