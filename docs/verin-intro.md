# Introduction to Verin

**Verin** (`v0.9.0`) is a small, self-contained programming language designed to replace the patchwork of tools teams usually combine to build modern systems. Instead of stitching together a scripting language, a workflow engine, a sandbox, a systems language, a GPU shader toolchain, and a formal verifier, Verin gives you long-running reliability, strict security, mathematical verification, race-free concurrency, and native/GPU performance in one cohesive language, with zero third-party runtime dependencies.

Verin is built for both humans and AI agents, with a practical expectation of how modern software is increasingly produced: **AI agents will write most Verin code, while humans review, audit, govern, and verify it.** Every design choice reflects that split: compact, regular syntax that fits cleanly in an agent's context window, paired with explicit permissions, inspectable snapshots, clear state diagrams, and machine-checked safety guarantees so humans can trust what agents ship.

From a single `.verin` source file, Verin compiles to four targets:
- **WebAssembly (`.wasm`):** a tiny, portable, sandboxed binary format that runs safely anywhere a host embeds it (including directly in your browser in our [Interactive Notebook Tutorial](/tutorial)).
- **Native machine code (via LLVM):** standalone executables, C libraries, or Python/Go/Rust extensions compiled straight to your CPU's instructions with Full-LTO, Auto-PGO, and `--arch portable` SIMD multi-versioning, with no garbage-collector pauses.
- **Portable GPU shaders (`use gpu`):** formally verified `kernel fn` compute shaders emitting **WebGPU WGSL**, **LLVM NVPTX (CUDA)**, and **LLVM AMDGPU (ROCm)** with automatic kernel fusion, Auto-SoA coalescing, and deterministic CPU/WASM fallback.
- **Formal verification models:** mathematical translations of your program (for tools like Lean 4, TLA+, and Z3) plus built-in BFS model checking (`verifyWasm`) that let you prove safety and liveness properties instead of relying on unit tests alone.

```mermaid
flowchart LR
  src["program.verin (Single Source)"] --> fe["Shared Frontend: Parser, Type, Capability & Concurrency/GPU Proofs"]
  fe --> mt["Compile-Time 'match target', Comptime & Auto-SoA/Fusion"]
  mt --> wasm["Sandboxed .wasm Binary (Manifest, Fuel, JSON Snapshots, WASM SIMD)"]
  mt --> llvm["Native LLVM Machine Code (Full-LTO Exe / FFI, Portable SIMD, No GC)"]
  mt --> gpu["Verified GPU Shaders (WebGPU WGSL, CUDA NVPTX, ROCm AMDGPU)"]
  mt --> formal["Formal Verification (BFS Model Checker + Lean 4 / TLA+ / Z3)"]
```

---

## 1. Long-Running Processes That Survive Crashes and Code Changes ("Durability")

Many real-world workflows (software deployments, customer onboarding, billing retries, or human approvals) don't finish in milliseconds; they wait hours, days, or weeks for external events. **Durability** means a running program can pause, survive server crashes or restarts, and resume right where it left off without losing progress.

Most durable workflow engines (such as Temporal) achieve this by **replaying** your code from line one every time a process wakes up, re-feeding past results from a history log. The catch is fragility: if you edit your code while a workflow is paused, replaying the old history against the new code can trigger non-determinism errors.

Verin avoids replay altogether by modeling workflows as **statecharts**: explicit, named states (`testing`, `review`, `deploying`) connected by clear transitions, timers, parallel branches, and built-in retry schedules. Because all active state lives in explicit variables rather than a hidden call stack, pausing a workflow simply saves a tiny, human-readable **JSON snapshot**. You can inspect live workflows safely through read-only **`view`s**, upgrade in-flight workflows cleanly using explicit version migration rules (`migrate from vN`), and wrap multi-step work in **`transact`** blocks with **`unwind`** cleanup hooks so that if step three fails, both your local state and earlier external side effects (like a cloud resource you just created) are rolled back automatically.

```mermaid
stateDiagram-v2
  [*] --> testing
  testing --> testing : "retry under ciRetry (backoff + jitter)"
  testing --> review : "tests pass"
  testing --> aborted : "max retries exceeded"
  review --> deploying : "on approve (pauses as JSON snapshot while waiting)"
  review --> aborted : "on reject"
  review --> timedOut : "after 24h"
  deploying --> done : "transact commits"
  deploying --> aborted : "failure triggers unwind + rollback"
  done --> [*]
  aborted --> [*]
  timedOut --> [*]
```

---

## 2. Security You Can Inspect Before Running the Program ("Capability Security")

In most languages, any piece of code (or any library it imports) automatically inherits the full permissions of the process running it. Verin uses **capability security**: by default, a program can perform pure computation and nothing else. If it needs to read files, call an HTTP API, run a shell command, or access low-level memory, it must explicitly declare those permissions (`use fs`, `use web`, `use sh`) at the top of the file.

The compiler embeds that permission list directly into the compiled `.wasm` binary as an inspectable manifest. Before running a single instruction, the host application can see exactly what the module asks for and refuse to load it if anything is unauthorized. Inside the program itself, **`policy`** and **`under`** blocks let you restrict permissions and resource limits (such as execution "fuel" for a hard cap on compute steps, API call counts, or read-only filesystem access) for any sub-task. Restrictions are strictly **monotonic**: nested code can tighten its own limits further, never widen them.

Verin pairs this with practical built-in guardrails: shell commands pass interpolated variables safely as separate arguments (preventing command injection), HTTP requests block access to internal private networks by default (preventing SSRF attacks), secrets are marked and automatically scrubbed from logs and snapshots, and every loop is statically bounded so a program can never hang in an accidental infinite loop. Together, these properties make Verin unusually well-suited for safely executing **AI-agent-generated code** and automated operational scripts.

```mermaid
flowchart TD
  mod["Compiled .wasm Binary (Manifest: use fs, web)"] --> gate{"Host Policy Check (Deny by Default)"}
  gate -- "Missing grant" --> deny["Refused Before 1st Instruction"]
  gate -- "Allowed" --> outer["Outer Scope (fs: rw, fuel: 50,000, calls: 200)"]
  outer --> inner["under audit (fs: ro, fuel: 10,000, time: 5s)"]
  inner -. "Cannot widen back to rw or add fuel" .-> blocked["Statically / Monotonically Blocked"]
```

---

## 3. Native LLVM Speed Without Fighting a Borrow Checker

High-level scripting and workflow languages are easy to write, while systems languages like C and Rust are fast largely because they give you tight control over memory layout, at the cost of manual memory management or Rust's strict borrow checker.

Verin bridges that gap with one simple ownership rule: **temporary data created inside a single step is fast and mutable in place, while long-lived workflow state is automatically protected for rollback and snapshots**. There are no raw pointers and no borrow-checker annotations. You can start with concise, high-level scripting and **data pipelines** (using the pipe operator `|` to pass the output of one step directly into the next from left to right, much like Unix shell pipes), and wherever speed matters, switch hot data to packed **`struct`s**, compact **`enum`s**, contiguous **typed arrays** (`u8[]`, `i32[]`, `f64[]`), **zero-copy string slices** (referencing part of an existing string without copying its bytes), or forward byte **`Cursor`s**. Even long-lived workflow arrays (`var buckets: u8[] = u8[N]`) support direct in-place updates while still rolling back cleanly on failed transactions and serializing into JSON snapshots.

```mermaid
flowchart LR
  subgraph step["Step-Local Zone (Stack & Bump Arena)"]
    loc["Locals, Structs, Cursor, Typed Arrays"] --> mut["In-Place Mutation (Zero Borrow Checker, Zero Raw Pointers)"]
  end
  subgraph durable["Durable Statechart Zone (Persisted Across Pauses)"]
    dvar["State Vars & Durable Typed Arrays (var buckets: u8[])"] --> cow["O(1) Copy-on-Write Rollback (transact) + JSON Snapshots"]
  end
  mut -- "Freeze / Commit at Step Boundary" --> dvar
  dvar -- "Read-Only Access in Pure Views" --> vw["view queries (Compile-Time Purity Enforced)"]
```

To measure this on real code, we ported **226 open-source libraries** across 6 languages (198 JavaScript, 11 TypeScript, 5 Go, 4 Python, 4 Rust, 4 C) into Verin and recorded 3-way timings in `corpus/benchmarks.sqlite`. Each target has an explicit tradeoff:
- **LLVM Native (Full-LTO):** Faster than the upstream implementation on **214 of 226 libraries (94.7%)** (median **2.94x**, up to **52.08x**), including wins against Python, TypeScript, JavaScript, Go, Rust, and C while enforcing fuel metering, bounds safety, capability sandboxing, and durable rollback.
- **Sandboxed WASM (`i64` Fast):** Faster than upstream on **16 of 226 libraries** (up to **5.42x** on `py-shlex-split`), with a median of **0.20x** vs upstream due to JS-to-WASM marshaling and deterministic fuel metering; WASM optimizes for tiny portable sandboxes (avg **8.5 KB**), while LLVM Native targets hot server loops.

---

## 4. Light-OOP, Generics `[T]`, Race-Free Concurrency, Portable SIMD & Verified GPU Kernels

Beyond statecharts and scripting, Verin `v0.9.0` adds clean abstractions for larger systems and high-throughput compute without sacrificing simplicity or safety:

- **Light-OOP, Payload Enums & Generics `[T]`:** Encapsulate state and methods with `object` / `struct` (`readonly`/`private` fields, `var self`, `interface`/`impl`, `verin doc --interface`), model variants with payload-bearing `enum`s and exhaustive `match`, and write zero-cost monomorphized `[T]` generics with compile-time `const` size parameters.
- **Concurrency Without Threads or Mutexes:** Replace raw OS threads and locks with compile-time disjoint-write `parallel for` loops (lowering to multithreaded native chunking), deterministic top-to-bottom `priority { ... }` selection, automatic zero-copy `emit` ownership transfer, and `flow` pipelines (`A >> B >> C`) with declarative `place { A -> cpu(0); B -> pool(4); C -> gpu(0) }` hardware placement.
- **Portable SIMD Multi-Versioning & `comptime`:** Write portable `f32x4` / `u8x16` SIMD once: in browsers it compiles to WASM `v128`, and in native builds `--arch portable` emits CPU-specific AVX-512, AVX2, NEON, and portable paths selected automatically at startup. Pure functions in `const` declarations evaluate at compile time into `.rodata` tables, and non-escaping local typed arrays (`<= 4 KB`) lower to stack `alloca`.
- **Formally Verified Portable GPU Kernels (`use gpu`):** Declare `kernel fn` and tiled `kernel(tile: 4x4) fn` with `shared` scratchpad memory and `gpu.barrier()`. Verin proves bounds elimination, disjoint-write race freedom, and warp-uniform barrier safety at compile time, emits **WebGPU WGSL**, **LLVM NVPTX**, and **LLVM AMDGPU**, automatically fuses consecutive `parallel for` loops inside `gpu.batch` with Auto-SoA coalescing, and powers single-source `packages/std/linalg.verin` (`softmax`, `radixSort`, `matmul`, `conv2d`, `fft`).
- **Platform Specialization (`match target`) & Two-Tier Inline WASM:** For rare low-level inner loops, `match target` strips non-matching platform branches at compile time while requiring a portable `_` fallback, and safe `wasm { ... }` / explicit `use unsafe.wasm` blocks provide direct WebAssembly instruction control.

See [v0.9.0 Light-OOP, Generics, Concurrency & GPU](/docs/v09-features) or walk through live runnable examples in the [Interactive Notebook Tutorial](/tutorial).

Uniquely, Verin includes its own zero-dependency WAT translator that compiles those same inline blocks to **both WebAssembly SIMD and native LLVM vector instructions**, so you write a SIMD kernel once and get native speed on both targets.

```mermaid
flowchart TD
  mt["match target (Pruned at Compile Time, 0 Runtime Cost)"] --> arm1["wasm.simd | llvm => unsafe wasm (v128 SIMD Kernel)"]
  mt --> arm2["_ => Portable Verin Fallback (Mandatory)"]
  arm1 --> wsimd["WebAssembly Binary (WASM v128 SIMD + Manifest: unsafe.wasm)"]
  arm1 --> lsimd["LLVM Native IR (16x i8 / 4x i32 Hardware Vectors)"]
  arm2 --> formal["Lean 4 / TLA+ / Z3 Formal Models (Always Verify Portable Arm)"]
  arm2 --> other["Any Other Target (Zero Capability Needed)"]
```

---

## 5. Built-In Networking Protocols, Parsers, and Mathematical Verification

Because modern software spends much of its time talking over networks and parsing data, Verin treats protocols and streaming as first-class citizens rather than bolt-on libraries:
- **Sans-I/O protocols** let you define network protocol logic cleanly separated from sockets and timers, making protocols deterministic and trivial to test.
- **Declarative binary `frame` codecs** and **text `grammar` parsers** (supporting standard RFC ABNF/EBNF rules) automatically handle messy real-world networking issues like TCP packets arriving split into tiny, arbitrary chunks.
- **Pull-based streams** only read as much data as downstream steps actually ask for, so piping a huge file through a filter and taking the first three matches immediately stops reading and closes the underlying OS file handle.

When correctness is critical, you can write rules directly inside your program: **invariants** (conditions that must *always* be true, such as "never deploy without approval") and **liveness properties** (conditions that must *eventually* happen, such as "every run reaches done, aborted, or timed out"). Running `verin verify` performs **exhaustive model checking**, systematically exploring every reachable state and event interleaving of the exact `.wasm` binary you plan to ship, and gives you the shortest step-by-step trace if it finds a bug. For even stronger guarantees, the same file exports 1:1 to **Lean 4**, **TLA+**, and **Z3**.

```mermaid
flowchart LR
  wire["Fragmented TCP / File Bytes"] --> codec["Binary 'frame' or RFC 'grammar' Decoder"]
  codec --> proto["Sans-I/O Protocol Statechart"]
  proto --> pull["Pull-Based Stream (take(3) Closes OS FD Immediately)"]
  proto -. "Exact Same .wasm Binary" .-> verify["verin verify (BFS Safety & Liveness + Lean 4 / TLA+ / Z3)"]
```

---

## 6. Designed for Agents Writing Code and Humans Auditing It

Because Verin assumes AI agents will write the majority of the code while humans inspect and operate it, its syntax is intentionally compact, regular, and low-ceremony. Operations follow a predictable dot hierarchy (`s.trim.start()`, `s.parse.i64()`, `a.wrap.mul(b)`), data transformations flow left-to-right through `|` pipelines (with `.` referring to the current item in the pipe), and raw text blocks avoid nested escaping headaches. Across the 224-library benchmark corpus (196 JavaScript, 11 TypeScript, 5 Go, 4 Python, 4 Rust, and 4 C), Verin ports total **17,974 SLOC vs 38,648 upstream SLOC (-53.5%)** and **6,562 vs 8,729 cyclomatic complexity (-24.8%)**, while adding explicit bounds and invariants.

Everything ships in one lightweight, zero-dependency toolchain: compiler, deterministic code formatter (`verin fmt`), documentation generator with automatic statechart and packet diagrams (`verin doc`), inline virtual-clock testing, a randomized simulation fuzzer (`verin sim`), and a compact `<1,500`-token language primer (`verin skill`) built specifically so AI agents can learn the language accurately in a single prompt.

```mermaid
flowchart LR
  skill["verin skill (Sub-1,500-Token Primer)"] --> agent["AI Agent Writes Compact .verin Program"]
  agent --> check["Automated Checks: fmt, Type & Capability Check, verify"]
  check --> review["Human Audits Short Diff, Manifest, & Auto-Generated Diagrams"]
  review --> ship["Ship Sandboxed .wasm or Native LLVM Binary"]
```

---

## Short Code Examples

Every snippet below is valid, compilable Verin demonstrating one of the sections above.

### Example 1: Durable Statechart, Transactional Rollback, & Formal Verification
Pauses cleanly at `review` as a JSON snapshot, rolls back external reservations with `unwind` if deployment fails, and proves both safety (`invariant`) and termination (`eventually`) on the compiled `.wasm` binary:

```verin
// Explicit capability manifest: this workflow may touch fs, shell, and HTTP.
use fs, sh, web

// Reusable retry schedule: wait 5s, double up to 30s, +/-20% jitter, max 3 tries.
policy ciRetry = retry(after: 5s, backoff: 2x, cap: 30s, jitter: 20%, max: 3)

input sha: str                    // Immutable input supplied when the run starts
var approved: bool = false        // Durable state variable (saved in JSON snapshots)
view canShip: bool = approved     // Read-only query callers can inspect at any time

// Formal properties checked exhaustively by `verin verify`:
invariant !(inState(deploying) && !canShip)
eventually inState(done) || inState(aborted) || inState(timedOut)

// A `state` is a named phase of the workflow. The first `state` declared is the
// starting state: its body runs on entry, it waits for `on` events or `after` timers
// (pausing cleanly as a JSON snapshot), and `->` transitions it to another state.
state testing {
  // Durable retry loop; if retries exhaust, transition to `aborted`.
  repeat {
    res = try $`npm test`         // Argv-safe shell command; `try` captures errors
    until res.ok
    retry under ciRetry
  } else -> aborted
  -> review                       // Transition to `review` once tests pass
}

state review {
  // No entry body here: the workflow pauses immediately as a JSON snapshot until
  // a caller sends an `approve` / `reject` event or the 24h virtual timer fires.
  on approve { approved = true } -> deploying
  on reject                      -> aborted
  after 24h                      -> timedOut
}

state deploying {
  // Atomic transaction: if any `?` step fails, `unwind` undoes earlier side effects.
  out = transact {
    slot = web.post("https://deploy.example.com/slots", { sha: sha })?
    unwind web.delete("https://deploy.example.com/slots/" + slot.json.id)
    fs.write(".deploy-sha", sha)
    $`./scripts/deploy.sh $sha`?  // `$sha` is passed as a single safe argv token
    "shipped"
  }
  if out.ok { -> done } else { -> aborted }
}

// `final state` marks a terminal state: once entered, the workflow is complete.
final state done
final state aborted
final state timedOut
```

### Example 2: Capability Security & Monotonic Policies for AI Agents
Declares `use fs` in the binary manifest, then narrows permissions inside `under audit` to **read-only** with strict compute fuel, call, and time caps. It uses the pipe operator (`|`) to filter and summarize files without dumping raw file contents into an LLM's context window:

```verin
// Declare filesystem access up front (baked into the .wasm manifest).
use fs

// Define a strict policy: read-only fs + hard caps on compute fuel, calls, and time.
policy audit = budget(fuel: 50000, calls: 200, time: 5s), caps(fs: "ro")

// Everything inside `under audit` is monotonically restricted to this policy.
// `|` passes each step's output into the next; `.` refers to the current item.
return under audit {
  fs.glob("src/**/*.ts")          // 1. Find matching source file paths
    | map(fs.read)                // 2. Read each file inside the sandbox
    | where(.lines > 100)         // 3. Keep only files longer than 100 lines
    | select("path", "lines", "bytes") // 4. Return metadata only (not full text)
    | sort(-.lines)               // 5. Sort descending by line count
    | take(5)                     // 6. Return only the top 5 entries
}
```

### Example 3: Native-Speed Systems Primitives & Durable Typed Arrays
Uses a contiguous `u8[]` durable array for C-speed `O(1)` updates, bitwise pipes (`|`) for zero-parenthesis hashing, automatic Copy-on-Write rollback inside `transact`, and read-only `view` queries, all with zero raw pointers and zero borrow checker:

```verin
input size: i32 = 1024
var buckets: u8[] = u8[size]      // Contiguous durable byte array (in-place & snapshotable)

fn hash_idx(key: u32, salt: u32, n: u32): i32 {
  // Bitwise pipe chain compiles directly to raw CPU ALU ops (no allocations):
  // `.` refers to the running value `h` from the previous pipe stage.
  h = key.bxor(salt)
    | wrap.mul(0x85EB_CA6B)       // Explicit 32-bit wrapping multiply
    | bxor(.shr(13))              // XOR `h` with `h >>> 13`
    | wrap.mul(0xC2B2_AE35)
  return i32(h % n)               // Compiles to hardware unsigned `urem i32`
}

// Pure read-only view: the compiler statically rejects any mutation to `buckets` here.
view has_key(key: u32): bool {
  i1 = hash_idx(key, 0x9E37_79B1, u32(buckets.len))
  i2 = hash_idx(key, 0x7F4A_7C15, u32(buckets.len))
  return buckets[i1] > 0 && buckets[i2] > 0
}

// Single active state that stays ready to handle incoming `insert` / `try_insert` events.
state ready {
  on insert(key: u32) {
    i1 = hash_idx(key, 0x9E37_79B1, u32(buckets.len))
    i2 = hash_idx(key, 0x7F4A_7C15, u32(buckets.len))
    if buckets[i1] < 255 { buckets[i1] = buckets[i1] + 1 } // O(1) in-place write
    if buckets[i2] < 255 { buckets[i2] = buckets[i2] + 1 }
  }
  on try_insert(key: u32, should_fail: bool) {
    // Copy-on-Write rollback restores `buckets` automatically if `rollback` triggers.
    _ = transact {
      i1 = hash_idx(key, 0x9E37_79B1, u32(buckets.len))
      buckets[i1] = buckets[i1] + 1
      if should_fail { rollback "cancelled" }
    }
  }
}
```

### Example 4: Zero-Overhead `match target` & Two-Tier Inline `wasm` / `unsafe wasm`
Shows both tiers of inline WebAssembly: **Tier 1** safe register math (no capability needed) and **Tier 2** capability-gated 16-byte SIMD byte search inside a compile-time `match target` with a mandatory portable `_` fallback, compiling to **both** WebAssembly SIMD and native LLVM vector instructions:

```verin
// Required ONLY for Tier 2 `unsafe wasm`; hosts deny this capability by default.
use unsafe.wasm

// Tier 1: Safe inline `wasm` (pure register math, no capability needed, compiles to WASM + LLVM).
fn hamming_distance(a: u32, b: u32): i32 {
  return wasm {
    local.get $a                  // Push parameter `a`
    local.get $b                  // Push parameter `b`
    i32.xor                       // Bitwise XOR of `a` and `b`
    i32.popcnt                    // Hardware population count (number of differing bits)
  }
}

// Tier 2: Compile-time `match target` picks the SIMD kernel on WASM SIMD / LLVM,
// strips out unused branches (0 runtime cost), and keeps `_` for portability & proofs.
fn find_byte(buf: bytes, needle: u8): i32 {
  match target {
    wasm.simd | llvm => unsafe wasm {
      (local $i i32)
      (local $v_needle v128)      // 16-byte SIMD vector register
      (local $mask i32)

      local.get $needle
      i8x16.splat                 // Broadcast `needle` across all 16 byte lanes
      local.set $v_needle

      // Main SIMD loop: compare 16 bytes at a time via base-relative `$buf.ptr` / `$buf.len`
      (block $done
        (loop $simd
          local.get $i
          i32.const 16
          i32.add
          local.get $buf.len
          i32.gt_u                // Stop SIMD loop if fewer than 16 bytes remain
          br_if $done

          local.get $buf.ptr
          local.get $i
          i32.add
          v128.load               // Load 16 bytes (WASM v128.load / LLVM <16 x i8>)
          local.get $v_needle
          i8x16.eq                // Compare all 16 bytes in parallel
          i8x16.bitmask           // Pack 16 lane results into a 16-bit integer mask
          local.tee $mask
          (if (then
            local.get $i
            local.get $mask
            i32.ctz               // Trailing zeros = exact index of first matching byte
            i32.add
            return))

          local.get $i
          i32.const 16
          i32.add
          local.set $i
          br $simd
        )
      )

      // Scalar tail loop for the remaining 0..15 bytes
      (block $tail_done
        (loop $tail
          local.get $i
          local.get $buf.len
          i32.ge_u
          br_if $tail_done
          local.get $buf.ptr
          local.get $i
          i32.add
          i32.load8_u
          local.get $needle
          i32.eq
          (if (then local.get $i return))
          local.get $i
          i32.const 1
          i32.add
          local.set $i
          br $tail
        )
      )
      i32.const -1                // Not found
    }

    // Mandatory portable fallback (also the canonical body verified by Lean 4 / TLA+ / Z3)
    _ => {
      for i in 0..buf.len {
        if buf[i] == needle { return i }
      }
      return -1
    }
  }
}

// Read-only views expose these functions directly to host callers (JS, C, Python).
view dist(a: u32, b: u32): i32 = hamming_distance(a, b)
view index_of_byte(s: str, ch: u8): i32 = find_byte(bytes(s), ch)

// Minimal statechart shell keeping the module alive until `stop` transitions it to `done`.
state ready { on stop() -> done() }
final state done
```

### Example 5: Declarative Binary `frame` Codec & Early-Closing Pull Stream
Defines a length-prefixed binary packet layout declaratively and pipes raw bytes from a file stream directly through `stream.decode(Packet)`. It reassembles packets even across arbitrary chunk boundaries, filters to `kind == 4`, and immediately stops and closes the OS file descriptor once 3 matching payloads are read:

```verin
use fs, stream                    // Filesystem + pull-stream capabilities

// Declarative binary wire format: bitfields, endianness, and length-prefixed slices
// compile directly into streaming encoder/decoder state machines.
frame Packet {
  version: u4,                    // 4-bit protocol version
  kind: u4,                       // 4-bit message kind
  len: u16be,                     // Big-endian 16-bit payload length
  payload: bytes[len],            // Length-prefixed payload bytes
}

// Pull-based binary stream: reads raw chunks on demand, decodes complete `Packet`
// frames across chunk boundaries, and closes the OS file handle right after 3 matches.
return fs.read.stream("capture.bin")
  | stream.decode(Packet)         // Reassemble `Packet` records from fragmented byte chunks
  | where(.kind == 4)             // Keep only packets of kind 4
  | map(.payload)                 // Extract each packet's payload
  | take(3)                       // Stop reading & close the file descriptor after 3 matches
```

### Example 6: Clean, Compact Data & String Processing
Demonstrates Verin's predictable dot-modifier hierarchy (`s.trim()`, `s.parse.i64()`), lazy zero-allocation splitting (`raw.split(",")`), explicit optional handling (`v != null`), and zero-boilerplate one-shot scripting (no `state` block needed when a script doesn't need to pause):

```verin
input raw: str                    // Input string passed when invoking this script

fn sum_csv_ints(text: str): i64 {
  total: i64 = 0
  // `text.split(",")` iterates zero-copy slices without allocating a temporary list.
  for part in text.split(",") {
    v = part.trim().parse.i64()   // Trim whitespace & parse as i64 (returns null if invalid)
    if v != null { total += v }
  }
  return total
}

// Top-level `return` makes this a single-step script (no explicit `state` needed).
return sum_csv_ints(raw)
```
