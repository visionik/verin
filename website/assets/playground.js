// Interactive Verin Browser Playground + Live Telemetry HUD
// Compiles, executes, verifies, diagrams, formats, and exports Lean 4 / TLA+ / Z3 100% client-side.
import {
  compileInBrowser,
  createBrowserSession,
  verifyInBrowser,
  runTestsInBrowser,
  formalExportsInBrowser,
  traceInBrowser,
  formatVerin,
  getBrowserQuickFixes,
} from "/engine/browser-entry.js";
import { highlightVerin } from "/assets/highlight.js";

const EXAMPLES = [
  {
    id: "hello-world",
    title: "0. Hello, World (PTY Output & Code Mode)",
    ogSloc: 0,
    desc: "Your first Verin program: explicit `use pty` capability streams lines to the PTY console while returning structured JSON.",
    source: `/// Hello, world! Explicit PTY terminal output + structured return.
use pty

pty.writeln("Hello, world!")
pty.writeln("Welcome to Verin, compiled to WebAssembly right in your browser.")
return { greeting: "Hello, world!", capabilities: ["pty"] }`,
  },
  {
    id: "ai-audit",
    title: "1. AI Agent Read-Only Audit Pipeline (policy + under + |)",
    ogSloc: 0,
    desc: "Runs live over an in-browser virtual repo under strict `caps(fs: \"ro\")` and a 50,000-fuel budget. Try changing `fs.read` to `fs.write`: the sandbox blocks it.",
    source: `/// AI Agent Code-Mode: read-only repo audit with a monotonic policy budget.
/// Bulk file text stays inside the WASM host; only the compact JSON summary returns.
use fs                                     // Request filesystem capability (manifest)

// Define hard limits: fuel (compute steps), host calls, wall time, read-only fs
policy audit = budget(fuel: 50000, calls: 200, time: 5s), caps(fs: "ro")

// Top-level \`return\` runs a single-step script (no state machine needed).
// \`|\` pipes each stage left-to-right; \`.\` refers to the current item.
return under audit {                       // Enforce \`audit\` policy for this block
  fs.glob("src/**/*.ts")                   // 1. Match file paths in the sandbox
    |> map(fs.read(.))                      // 2. Read each file inside the host
    |> where(.lines > 100)                  // 3. Keep files longer than 100 lines
    |> select("path", "lines", "bytes")     // 4. Keep metadata only (drop raw text)
    |> sort(-.lines)                        // 5. Sort descending by line count
    |> take(4)                              // 6. Return top 4 entries as JSON
}`,
  },
  {
    id: "verified-deploy",
    title: "2. Verified Deploy Gate (invariant + eventually)",
    ogSloc: 0,
    desc: "BFS model checking (verifyWasm) explores all reachable states to check `invariant` and `eventually` rules. Click `approve` / `reject` / `+24h`, or delete `approved = true` and click Verify Proof.",
    source: `/// Safety-verified production deploy gate with durable human approval.
/// Pauses as a JSON snapshot while waiting for events or timers.
use pty                                    // Terminal output capability only

// Durable state variables (persisted automatically in every JSON snapshot)
var approved = false
var rolledBack = false

// Read-only views: pure queries host callers can inspect at any time
view canShip: bool = approved
view status: str = approved ? "approved" : "awaiting-human"

// Formal properties checked by verifyWasm (BFS) and exported to Lean 4 / TLA+ / Z3:
invariant !(inState(deploying) && !canShip) // Safety: never deploy without approval
eventually inState(live) || inState(aborted) || inState(timedOut) // Liveness: must end

// First declared state is the initial state; \`->\` transitions to a target state
state review {
  entry {                                  // Runs once upon entering this state
    pty.write("Waiting for human approval (24h SLA)...\\n")
  }
  on approve {                             // External event handler
    approved = true
    pty.write("Human approved release -> starting deploy.\\n")
  } -> deploying                           // Transition after handler body finishes
  on reject {
    pty.write("Release rejected by reviewer.\\n")
  } -> aborted
  after 24h {                              // Durable timer (testable via virtual clock)
    pty.write("Approval window expired.\\n")
  } -> timedOut
}

state deploying {
  entry {
    pty.write("Deploying build to production...\\n")
  }
  on health_ok {
    pty.write("Health checks passed -> LIVE.\\n")
  } -> live
  on health_fail {
    rolledBack = true
    pty.write("Health check failed -> automatic rollback.\\n")
  } -> aborted
}

// Terminal states: once entered, the workflow completes cleanly
final state live
final state aborted
final state timedOut

// Built-in inline tests run directly against the compiled .wasm binary
test "cannot ship without approval, ships cleanly when approved" {
  run = start                              // Start a fresh machine instance
  assert run.state == "review"
  assert run.canShip == false              // Read compiled view directly
  run.send(approve)                        // Dispatch an event
  assert run.state == "deploying"
  assert run.canShip == true
  run.send(health_ok)
  assert run.state == "live"
}`,
  },
  {
    id: "cart-views",
    title: "3. Shopping Cart (Live Views + Inline Tests + Virtual Clock)",
    ogSloc: 0,
    desc: "Interactive statechart with compiled read-only `view`s, `invariant total >= 0`, virtual 24h timeout, and runnable inline tests.",
    source: `/// Stateful cart with live WASM views, safety invariant, and inline tests.
use pty                                    // Console logging capability

// Durable workflow variables saved in JSON snapshots across pauses
var items = []
var discount = 0

// Pure read-only views (recomputed on demand; cannot mutate state)
view count: int = items.len
view subtotal: int = items |> sum("price")  // Pipe list into built-in \`sum\`
view total: int = subtotal - discount

// Checked on every reachable state transition by verifyWasm
invariant total >= 0                       // Total can never go negative

state open {
  // Parameterized event handlers receive typed arguments from callers
  on add_item(name: str, price: int) {
    if price > 0 {
      items = [...items, { name: name, price: price }] // List spread + record literal
      pty.write("Added " + name + " ($" + str(price) + ")\\n")
    }
  }
  on apply_discount(amount: int) {
    if amount >= 0 && amount <= subtotal { // Guard keeps \`total >= 0\` true
      discount = amount
      pty.write("Applied $" + str(amount) + " discount\\n")
    }
  }
  on checkout -> paid({ count: count, total: total }) // Pass output payload to final state
  on cancel   -> cancelled
  after 24h   -> expired                   // Auto-expire idle carts after 24h
}

final state paid(receipt)                  // Final state carrying a receipt value
final state cancelled
final state expired

test "adds items, applies discount, and checks out" {
  run = start
  assert run.state == "open"
  run.send(add_item("Coffee", 6))          // Send parameterized event
  run.send(add_item("Bagel", 4))
  assert run.count == 2
  assert run.subtotal == 10
  run.send(apply_discount(2))
  assert run.total == 8
  run.send(checkout)
  assert run.state == "paid"
}`,
  },
  {
    id: "gobreaker",
    title: "4. Circuit Breaker Demo (inspired by sony/gobreaker)",
    ogSloc: 0,
    desc: "Interactive circuit breaker demo (see /corpus#gobreaker for the full 114-SLOC benchmarked port of 266-SLOC sony/gobreaker). Click `fail` 3 times to trip open, then advance virtual clock +30s.",
    source: `/// Interactive circuit breaker demo (see /corpus#gobreaker for the full 114-SLOC port).
/// Trips closed -> open after \`max_failures\`, then probes half_open after 30s.
use pty                                    // Console logging capability

input max_failures: int = 3                // Immutable startup config with default
var failures = 0                           // Durable counters across pauses
var successes = 0

view failure_count: int = failures         // Live read-only views for host callers
view is_open: bool = inState(open)         // Built-in state predicate

invariant failures >= 0                    // Verified across explored transitions

// Normal operation: allow traffic until consecutive failures hit threshold
state closed {
  on ok {
    failures = 0
    successes += 1
    pty.write("[closed] request succeeded\\n")
  }
  on fail {
    failures += 1
    pty.write("[closed] failure #" + str(failures) + "\\n")
    if failures >= max_failures {
      pty.write("[closed -> open] circuit tripped.\\n")
      -> open                              // Explicit transition inside handler
    }
  }
}

// Tripped state: fast-fail requests until cooldown timer elapses
state open {
  on request {
    pty.write("[open] fast-fail: circuit is open\\n")
  }
  after 30s {                              // Durable cooldown timer
    pty.write("[open -> half_open] cooldown elapsed, probing...\\n")
  } -> half_open
}

// Probe state: single success closes breaker; failure re-opens it
state half_open {
  on ok {
    failures = 0
    successes += 1
    pty.write("[half_open -> closed] probe succeeded, recovered.\\n")
  } -> closed
  on fail {
    pty.write("[half_open -> open] probe failed, re-opening.\\n")
  } -> open
}

// Inline test using \`run.advance(30s)\` virtual clock (no real sleeping)
test "trips after 3 failures and recovers after 30s probe" {
  run = start
  run.send(fail)
  run.send(fail)
  run.send(fail)
  assert run.state == "open"
  run.advance(30s)                         // Fast-forward virtual timer instantly
  assert run.state == "half_open"
  run.send(ok)
  assert run.state == "closed"
}`,
  },
  {
    id: "transact-unwind",
    title: "5. Transactional Rollback (transact + unwind)",
    ogSloc: 0,
    desc: "Atomic state rollback with `transact` + `unwind` + `?`: when payment fails, durable variables roll back AND `unwind` hooks run in reverse LIFO order.",
    source: `/// Atomic rollback with \`transact\` + \`unwind\` (no half-applied state on failure).
/// Durable vars snapshot automatically; \`unwind\` runs ONLY if the block fails.
use pty                                    // Console logging capability

var reserved = 0                           // Durable state vars (rolled back on fail)
var charged = 0

view ledger: record = { reserved: reserved, charged: charged } // Live snapshot view
invariant reserved >= 0 && charged >= 0

// Pure helper function returning a standard \`{ ok, ... }\` result record
fn charge_gateway(should_fail: bool) {
  if should_fail { return { ok: false, error: "payment gateway timeout" } }
  return { ok: true, txId: "tx_9021" }
}

state ready {
  // Happy path: \`transact\` commits both durable vars; \`unwind\` is skipped
  on charge_ok(amount: int) {
    amt = int(amount)
    if amt > 0 {
      res = transact {
        reserved += amt                    // Tentatively mutate durable var
        unwind { pty.write("[unwind] releasing inventory hold of $" + str(amt) + "\\n") }
        tx = charge_gateway(false)?        // \`?\` unwraps ok or aborts transact
        charged += amt                     // Commits together with \`reserved\`
        tx
      }
      pty.write("Committed. ledger=" + str(ledger) + "\\n")
    }
  }

  // Failure path: \`?\` aborts \`transact\`, restores \`reserved\`, and runs \`unwind\`
  on charge_fail(amount: int) {
    amt = int(amount)
    if amt > 0 {
      res = transact {
        reserved += amt                    // Rolled back automatically on failure
        unwind { pty.write("[unwind] releasing inventory hold of $" + str(amt) + "\\n") }
        tx = charge_gateway(true)?         // Fails here -> triggers rollback + unwind
        charged += amt                     // Never reached
        tx
      }
      pty.write("Rolled back cleanly. ledger=" + str(ledger) + "\\n")
    }
  }
}

test "transact rolls back durable state on error" {
  run = start
  run.send(charge_fail(50))
  assert run.ledger.reserved == 0          // Durable var cleanly restored
  assert run.ledger.charged == 0
  run.send(charge_ok(25))
  assert run.ledger.charged == 25          // Committed on success
}`,
  },
  {
    id: "ws-frame",
    title: "6. WebSocket RFC 6455 Frame Decoder Demo",
    ogSloc: 0,
    desc: "Compact interactive RFC 6455 binary frame decoder demo (see /corpus#ws-frame for the full 107-SLOC benchmarked port of 522-SLOC websockets/ws).",
    source: `/// Interactive RFC 6455 WebSocket Frame Decoder demo (see /corpus#ws-frame for full port).
/// Demonstrates typed \`fn\`, contiguous typed arrays (\`i32[]\`), and bitwise methods.
use pty

// Pure function parsing a WebSocket frame header and unmasking its payload
fn decode_frame(bytes: list): record {
  n = bytes.len
  if n < 2 { return { status: "need_more" } } // Header needs at least 2 bytes

  b0 = int(bytes[0])                       // Byte 0: FIN + RSV(3) + opcode(4)
  b1 = int(bytes[1])                       // Byte 1: MASK + payload len(7)
  fin = b0 >= 128                          // Top bit: final fragment flag
  rsv = b0.shr(4).band(7)                  // Bits 4..6: reserved (must be 0)
  opcode = b0.band(15)                     // Low 4 bits: frame type (1=text, 9=ping)
  masked = b1 >= 128                       // Top bit: client-to-server mask flag
  plen = b1.band(127)                      // Low 7 bits: payload length (< 126)

  // RFC 6455 validation rules enforced up front
  if rsv != 0 { return { status: "error", error: "non-zero RSV bits" } }
  if opcode >= 8 && (!fin || plen > 125) { // Control frames cannot fragment or exceed 125B
    return { status: "error", error: "invalid control frame" }
  }

  pos = 2
  total = pos + (masked ? 4 : 0) + plen    // Header + optional 4B mask key + payload
  if n < total { return { status: "need_more" } }

  // Contiguous typed array pre-sized to \`plen\` (zero heap reallocs)
  payload = i32[](cap: plen)
  if masked {
    m0 = int(bytes[pos]); m1 = int(bytes[pos + 1])     // 4-byte XOR masking key
    m2 = int(bytes[pos + 2]); m3 = int(bytes[pos + 3])
    for i in 0..plen {                     // Bounded range loop (0 <= i < plen)
      r = i.band(3)                        // Fast \`i % 4\` via bitmask
      mk = r == 0 ? m0 : (r == 1 ? m1 : (r == 2 ? m2 : m3))
      payload.push(int(bytes[pos + 4 + i]).bxor(mk))   // Unmask byte with XOR
    }
  } else {
    for i in 0..plen { payload.push(int(bytes[pos + i])) }
  }
  return { status: "ok", fin: fin, opcode: opcode, masked: masked, length: plen, payload: payload }
}

// Top-level execution: decode a masked "Hello" text frame + test RFC rejection
res = decode_frame([0x81, 0x85, 0x37, 0xfa, 0x21, 0x3d, 0x7f, 0x9f, 0x4d, 0x51, 0x58])
bad = decode_frame([0x09, 0x00])           // Fragmented ping -> rejected per RFC 6455
return { decoded: res, rejected_fragmented_ping: bad }`,
  },
  {
    id: "migrate-upgrade",
    title: "7. Durable Schema Upgrade (version v2 + migrate from v1)",
    ogSloc: 0,
    desc: "Demonstrates hot-upgrading paused durable snapshots across code deploys (`version v2` + `migrate from v1`), with immediate invariant enforcement.",
    source: `/// Durable code upgrade: migrate paused v1 JSON snapshots cleanly into v2.
/// Unlike replay engines, paused state migrates explicitly without re-running line 1.
use pty                                    // Console logging capability

version v2                                 // Schema version stamped into every snapshot
var retries = 0                            // Existing durable var carried over from v1
var maxRetries = 5                         // New durable var introduced in v2

view attempts_left: int = maxRetries - retries // Pure read-only view
invariant retries >= 0 && retries <= maxRetries // Checked on every step & migration.

// Runs once when host calls migrateMachine(wasmV2, v1Snapshot)
migrate from v1 {
  maxRetries = 10                          // Backfill new v2 field for legacy runs
  retries += 1                             // Transform existing durable var
  -> ready                                 // Remap renamed/removed v1 state to v2
}

state ready {
  on retry_job {                           // Normal v2 execution after upgrade
    if retries < maxRetries {
      retries += 1
      pty.write("Attempt #" + str(retries) + " of " + str(maxRetries) + "\\n")
    }
  }
  on finish {
    pty.write("Job finished on v2 after " + str(retries) + " retries.\\n")
  } -> done
}

final state done

test "tracks retries under v2 invariant and completes cleanly" {
  run = start
  assert run.state == "ready"
  run.send(retry_job)
  run.send(retry_job)
  assert run.attempts_left == 3
  run.send(finish)
  assert run.state == "done"
}`,
  },
  {
    id: "contract-oop",
    title: "8. Alan Kay Actor-OOP (contract + machine + trait + has)",
    ogSloc: 0,
    desc: "Private state, read-only views, message-only API, behavioral `contract` polymorphism, and `trait` + `has` composition without fragile class inheritance.",
    source: `/// Actor-OOP without class inheritance: private state + messaging + contracts + traits.
/// Satisfies Alan Kay's core OOP model while staying statically checkable & durable.
use pty

// Behavioral contract: any machine implementing these messages & views is swappable
contract PaymentGateway {
  accepts charge(amount: int)
  emits   charged(amount: int), declined(reason: str)
  view    total_charged: int
}

// Reusable cross-cutting trait (composed via \`has\`, never fragile \`extends\`)
trait Cancellable {
  on cancel {
    pty.write("[trait Cancellable] gateway halted by operator.\\n")
  } -> cancelled
  final state cancelled
}

// Concrete machine implementing PaymentGateway + composing Cancellable
machine MockGateway : PaymentGateway {
  has Cancellable                          // Compose trait cleanly at compile time

  accepts charge(amount: int)
  emits   charged(amount: int), declined(reason: str)

  var charged_cents = 0                    // Strictly private durable state
  view total_charged: int = charged_cents  // Pure read-only view (cannot mutate)

  invariant charged_cents >= 0             // Checked across explored states

  state ready {
    on charge(amount: int) {
      if amount > 0 && amount <= 100000 {
        charged_cents += amount
        pty.write("Charged $" + str(amount) + " (total=" + str(charged_cents) + ")\\n")
        emit charged(amount)               // Emit typed message to downstream flow
      } else {
        pty.write("Declined invalid amount: " + str(amount) + "\\n")
        emit declined("amount out of bounds")
      }
    }
  }
}

test "enforces contract bounds and trait cancellation" {
  run = start
  assert run.state == "ready"
  run.send(charge(500))
  assert run.total_charged == 500
  run.send(charge(-10))                    // Declined; invariant stays true
  assert run.total_charged == 500
  run.send(cancel)                         // Handled by composed \`Cancellable\` trait
  assert run.state == "cancelled"
}`,
  },
  {
    id: "scxml-bitset",
    title: "9. W3C SCXML Hierarchy + Packed Bitset",
    ogSloc: 0,
    desc: "Nested compound states, shallow/deep history, eventless `always`, FIFO internal `raise`, dot-prefix `on err.*`, compound `final` payloads, and zero-allocation packed `bitset` flags.",
    source: `/// Verin: W3C SCXML Hierarchical Release Orchestrator + Packed \`bitset\`
bitset GateFlags : u8 { built, tested, signed, notified }

var flags = GateFlags {}
var errors = 0
var pauses = 0
var lastErr = ""

view status(): record = {
  flagsRaw: flags.raw(),
  allPassed: flags.all(),
  errors: errors,
  pauses: pauses,
  lastErr: lastErr,
}

invariant errors >= 0 && errors <= 3
invariant !(in(live) && !flags.all())
eventually in(live) || in(aborted)

initial state pipeline {
  invariant !flags.notified || flags.signed
  history -> build

  initial state build {
    on build_ok { flags.built = true } -> verify
    on build_fail(msg: str) { raise err.build(msg) }
  }

  state verify {
    on checks_ok {
      flags.tested = true
      flags.signed = true
      flags.notified = true
    }
    on net_flake(msg: str) { raise err.net(msg) }
    always when flags.all() -> ready("v0.6.0")
  }

  final state ready(pkg: str)

  on err.*(msg: str) {
    errors += 1
    lastErr = msg
    if errors >= 3 { -> aborted("too_many_errors") }
  }
  on pause when pauses < 2 { pauses += 1 } -> paused
  on cancel, abort -> aborted("cancelled")
  on done(pkg: str) -> live(pkg)
}

state paused {
  on resume, retry -> pipeline.history
  on cancel -> aborted("cancelled_while_paused")
  after 24h -> aborted("paused_timeout")
}

final state live(pkg: str)
final state aborted(reason: str)

test "hierarchical SCXML pipeline with bitset, raise err.*, history, and final payload" {
  run = start
  assert run.state == "pipeline.build"
  run.send(build_fail("lint"))
  assert run.status.errors == 1
  run.send(build_ok)
  assert run.state == "pipeline.verify"
  run.send(pause)
  assert run.state == "paused"
  run.send(resume)
  assert run.state == "pipeline.verify"
  run.send(checks_ok)
  assert run.done
  assert run.state == "live"
  assert run.output == "v0.6.0"
  assert run.status.flagsRaw == 15
}`,
  },
  {
    id: "v07-roc-forall-sim",
    title: "10. Pure Comptime Tables, Quantifiers, Host Contracts & Simulation",
    ogSloc: 0,
    desc: "Fixed-point `pure fn`, compile-time `const` `.rodata` evaluation, bounded `forall`/`exists` quantifiers, assume-guarantee `host fn ... ensures`, and deterministic `simulate`/`mock` tests.",
    source: `/// Verin: Pure Compile-Time Tables, Bounded Quantifiers, Host Contracts & Simulation
/// Click "Verify" to see assume-guarantee BFS proof + assumptions, or "Run Tests" for simulate/mock.

// 1. Platform callback contract: enforced at runtime FFI boundary & modeled symbolically in verifyWasm
host fn allocFrame(order: int): int ensures result >= -1 && result < 4

// 2. Fixed-point pure helper evaluated at compile time into .rodata (zero runtime startup cost)
pure fn buildWeightTable(n: int): i32[] {
  var tbl: i32[] = i32[4]
  for i in 0..n {
    tbl[i] = (i + 1) * 10
  }
  return tbl
}

const slotWeights: i32[] = buildWeightTable(4)
const maxWeight: int = slotWeights[3]

var owner: i32[] = i32[4]
var usedCount, failedCount: int

// 3. Bounded quantifiers verified across WASM, LLVM Native, BFS, Lean 4, TLA+, and Z3
invariant forall i in 0..4: owner[i] >= 0 && owner[i] <= 1
invariant usedCount >= 0 && usedCount <= 4
invariant !(exists i in 0..4: owner[i] > 1)

view used(): int = usedCount
view weightOf(idx: int): int = slotWeights[idx]
view hasFreeSlot(): bool = exists i in 0..4: owner[i] == 0

state ready {
  on acquire(order: int) {
    let slot = allocFrame(order)
    if slot >= 0 && owner[slot] == 0 {
      owner[slot] = 1
      usedCount += 1
    } else {
      failedCount += 1
    }
  }

  on release(slot: int) {
    if slot >= 0 && slot < 4 && owner[slot] == 1 {
      owner[slot] = 0
      usedCount -= 1
    }
  }

  on resetCounters {
    usedCount = failedCount = 0
    for i in 0..4 {
      owner[i] = 0
    }
  }
}

// 4. Deterministic effect simulation with seeded mock callbacks
test "deterministic allocation simulation respects invariants" {
  simulate(seed: 42) {
    mock allocFrame(order) => order >= 0 && order < 4 ? order : -1
    send(acquire(0))
    send(acquire(2))
    send(acquire(9))
    assert state == "ready"
    assert invariantsHold
    send(release(0))
    assert invariantsHold
  }
}`,
  },
  {
    id: "light-oop-generics",
    title: "Light-OOP (object/impl), Payload Enums & Generics [T]",
    ogSloc: 0,
    desc: "Light-OOP (`object`, `readonly`/`private`, `var self`), algebraic payload `enum`s with exhaustive `match`, and zero-cost bracket-free generics `Matrix[T, rows: int, cols: int]`. Open the GPU & Interface tab to inspect `verin doc --interface` output.",
    source: `/// Light-OOP + Payload Enums + Zero-Cost Bracket-Free Generics [T]
use pty

/// Generic algebraic option type.
enum Option[T] {
  None
  Some(value: T)
}

/// Fixed-size compile-time generic matrix.
object Matrix[T, rows: int, cols: int] {
  data: T[rows * cols]

  /// Read element at (r, c).
  fn get(self, r: int, c: int): T {
    return self.data[r * cols + c]
  }
}

/// Encapsulated bank account with readonly owner & private balance.
object Account {
  readonly owner: str
  private balance: int

  fn deposit(var self, amount: int): int {
    if amount > 0 { self.balance += amount }
    return self.balance
  }
  pure fn current(self): int { return self.balance }
}

pure fn unwrapOr[T](opt: Option[T], fallback: T): T {
  return match opt {
    .Some(v) => v
    .None    => fallback
  }
}

fn demo(): record {
  acc = Account { owner: "Ada", balance: 100 }
  acc.deposit(75)
  m = Matrix[int, 2, 2] { data: [10, 20, 30, 40] }
  v = unwrapOr(Option[int].Some(m.get(0, 0) + m.get(1, 1)), 0)
  pty.writeln(acc.owner + " balance = $" + str(acc.current()) + ", matrix trace = " + str(v))
  return { owner: acc.owner, balance: acc.current(), matrixTrace: v }
}

return demo()`,
  },
  {
    id: "race-free-concurrency",
    title: "Race-Free Concurrency (parallel for + priority + Flow place)",
    ogSloc: 0,
    desc: "Data-race-free `parallel for` with compile-time disjointness proofs AND deterministic `priority { ... }` selection. Try mutating `total += out[i]` inside `parallel for` to see the race checker block it.",
    source: `/// Race-free concurrency: static disjoint-write proofs + deterministic priority.
use pty

var chosen = ""

fn saxpy(n: int): f64 {
  xs = f64[n]; ys = f64[n]; out = f64[n]
  for i in 0..n { xs[i] = i * 1.5; ys[i] = 1.0 }
  parallel for i in 0..n {
    out[i] = 2.0 * xs[i] + ys[i]
  }
  total = 0.0
  for i in 0..n { total += out[i] }
  return total
}

state Ready {
  entry {
    pty.writeln("parallel for saxpy(128) = " + str(saxpy(128)))
    pty.writeln("Click 'alert' below to test strict top-to-bottom priority { ... }.")
  }
  priority {
    on alert(level: int) when level >= 10 {
      chosen = "URGENT"
      pty.writeln("[PRI 0] Urgent alert handled first.")
      -> Done
    }
    on alert(level: int) when level >= 5 {
      chosen = "HIGH"
      pty.writeln("[PRI 1] High-priority alert handled.")
      -> Done
    }
    on alert(level: int) {
      chosen = "NORMAL"
      pty.writeln("[PRI 2] Normal alert handled.")
      -> Done
    }
  }
}

final state Done { return chosen }`,
  },
  {
    id: "gpu-kernels",
    title: "Verified GPU Kernels (Tiled matmul + WGSL / NVPTX / AMDGPU)",
    ogSloc: 0,
    desc: "Formally verified 2D tiled `kernel(tile: 4x4) fn matmul` with `shared` workgroup memory and `gpu.barrier()`. Open the GPU / WGSL tab to inspect the live WebGPU WGSL, LLVM NVPTX, and AMDGPU output, or move `gpu.barrier()` inside `if row < n` to see the warp-deadlock proof catch it.",
    source: `/// Verified portable GPU kernel: 2D tiled matmul with shared memory + gpu.barrier().
use gpu, pty

kernel(tile: 4x4) fn matmul(a: f32[], b: f32[], out: f32[], n: int) {
  shared ta = f32[16]
  shared tb = f32[16]
  tx = gpu.lid.x()
  ty = gpu.lid.y()
  row = gpu.gid.y()
  col = gpu.gid.x()
  acc: f32 = 0.0
  t = 0
  while t < n {
    ta[ty * 4 + tx] = (row < n && t + tx < n) ? a[row * n + t + tx] : 0.0
    tb[ty * 4 + tx] = (col < n && t + ty < n) ? b[(t + ty) * n + col] : 0.0
    gpu.barrier()
    for k in 0..4 {
      acc += ta[ty * 4 + k] * tb[k * 4 + tx]
    }
    gpu.barrier()
    t += 4
  }
  if row < n && col < n {
    out[row * n + col] = acc
  }
}

fn runMatmul(): record {
  n = 6
  a = f32[36]; b = f32[36]; out = f32[36]
  for r in 0..n {
    for c in 0..n {
      a[r * n + c] = (r + 1) * 1.0
      b[r * n + c] = (c + 1) * 1.0
    }
  }
  gpu.run(matmul, grid: (n, n), args: (a, b, out, n))
  total = 0.0
  for i in 0..36 { total += out[i] }
  pty.writeln("Tiled 6x6 GPU matmul sum = " + str(total) + " (exact: 2646)")
  pty.writeln("Open the 'GPU / WGSL' tab to inspect WebGPU WGSL, NVPTX & AMDGPU shaders.")
  return { grid: "6x6 (4x4 tiles)", sum: total }
}

return runMatmul()`,
  },
  {
    id: "gpu-linalg-fusion",
    title: "Auto GPU Offload, Kernel Fusion & linalg.* Tensors",
    ogSloc: 0,
    desc: "Automatic 3-stage element-wise kernel fusion inside `gpu.batch` (eliminating dead intermediates `t1`/`t2`) + single-source `packages/std/linalg.verin` (`softmax`, `conv2d`, `fft`, `radixSort`). Check the GPU / WGSL tab.",
    source: `/// Automatic GPU kernel fusion + single-source linalg.* stdlib.
use gpu, pty

fn runPipeline(): record {
  n = 32
  a = f32[n]; b = f32[n]; out = f32[n]
  for i in 0..n { a[i] = i * 1.0; b[i] = 2.0 }

  // 3 consecutive parallel for loops fuse into ONE GPU kernel; t1 & t2 disappear.
  gpu.batch(a, b, var out) {
    t1 = f32[n]
    t2 = f32[n]
    parallel for i in 0..n { t1[i] = a[i] * 2.0 }
    parallel for i in 0..n { t2[i] = t1[i] + 1.0 }
    parallel for i in 0..n { out[i] = t2[i] * b[i] }
  }
  fusedSum = linalg.reduce.sum(out)

  logits = f32[4]
  logits[0] = 1.0; logits[1] = 2.0; logits[2] = 3.0; logits[3] = 4.0
  probs = linalg.softmax(logits)

  xs = u32[5]
  xs[0] = 50000; xs[1] = 3; xs[2] = 999; xs[3] = 0; xs[4] = 42
  sorted = linalg.radixSort(xs)

  pty.writeln("Fused 3-loop GPU batch sum: " + str(fusedSum) + " (t1 & t2 eliminated)")
  pty.writeln("linalg.softmax max prob:    " + str(probs[3]))
  pty.writeln("linalg.radixSort:           [" + str(sorted[0]) + ", " + str(sorted[1]) + ", " + str(sorted[2]) + ", " + str(sorted[3]) + ", " + str(sorted[4]) + "]")
  return { fusedSum: fusedSum, softmaxTop: probs[3], sorted: [sorted[0], sorted[1], sorted[2], sorted[3], sorted[4]] }
}

return runPipeline()`,
  },
  {
    id: "docopt-cli",
    title: "Compile-Time Docopt CLI (grammar : docopt + os.args)",
    ogSloc: 0,
    desc: "Declare a typed CLI grammar with `grammar Name : docopt <<<docopt ... docopt>>>`, parse `os.args() |> parse(Name)` with compile-time flag/subcommand typo checking, and dispatch cleanly with comma `match`.",
    source: `/// Compile-time Docopt CLI grammar + portable os.args()
use os, pty

grammar DeployCli : docopt <<<docopt
verin-deploy - Zero-dependency release runner.

Usage:
  verin-deploy ship <service> [--env=<name: str>] [--retries=<n: int>] [--dry-run]
  verin-deploy status <service>
  verin-deploy (-h | --help)

Options:
  --env=<name: str>   Target environment [default: prod]
  --retries=<n: int>  Retry budget [default: 3]
  --dry-run           Preview plan without deploying
docopt>>>

argv = ["ship", "api", "--env=staging", "--retries=5", "--dry-run"]
parsed = argv |> parse(DeployCli)

if !parsed.ok {
  pty.writeln(parsed.error)
  return { ok: false, error: parsed.error }
}

action = match parsed.sub {
  "ship" => "shipping " + parsed.named.service + " to " + parsed.flags.env
  "status" => "checking " + parsed.named.service
  _ => "help"
}

pty.writeln(action + " (retries=" + str(parsed.flags.retries) + ", dry-run=" + str(parsed.flags["dry-run"]) + ")")
return { sub: parsed.sub, service: parsed.named.service, env: parsed.flags.env, retries: parsed.flags.retries, dryRun: parsed.flags["dry-run"] }`,
  },
  {
    id: "wasm-anywhere",
    title: "WebAssembly Anywhere (Inline wasm { ... } -> WASM & LLVM)",
    ogSloc: 0,
    desc: "Write raw WebAssembly assembly directly inside Verin functions (`wasm { ... }`), including scalar bitops and `v128` SIMD. Compiles to native WASM bytecode OR LLVM IR/x86-64/ARM64 machine code.",
    source: `/// Inline WebAssembly Anywhere: Tier 1 safe wasm { ... } (scalar + v128 SIMD)
use pty

pure fn hammingDist(a: i32, b: i32): i32 {
  return wasm {
    local.get $a
    local.get $b
    i32.xor
    i32.popcnt
  }
}

pure fn simdAdd4(a: i32, b: i32): i32 {
  return wasm {
    local.get $a
    i32x4.splat
    local.get $b
    i32x4.splat
    i32x4.add
    i32x4.extract_lane 0
  }
}

dist = hammingDist(0b1011001, 0b0110011)
sum4 = simdAdd4(19, 23)
pty.writeln("hammingDist = " + str(dist) + ", simdAdd4 lane0 = " + str(sum4))
return { hamming: dist, simdSum: sum4 }`,
  },
];

// DOM refs
const selEl = document.getElementById("pg-example");
const editorEl = document.getElementById("pg-editor");
const editorHlEl = document.getElementById("pg-editor-hl");
const descEl = document.getElementById("pg-desc");
const runBtn = document.getElementById("pg-run");
const fmtBtn = document.getElementById("pg-fmt");
const verifyBtn = document.getElementById("pg-verify");
const shareBtn = document.getElementById("pg-share");
const dlBtn = document.getElementById("pg-dl");
const crashBtn = document.getElementById("pg-crash-restore");
const traceResetBtn = document.getElementById("pg-trace-reset");
const outTraceActions = document.getElementById("out-trace-actions");
const outTrace = document.getElementById("out-trace");
let traceEvents = [];

const hudCompile = document.getElementById("hud-compile");
const hudWasm = document.getElementById("hud-wasm");
const hudFuel = document.getElementById("hud-fuel");
const hudProof = document.getElementById("hud-proof");
const hudCaps = document.getElementById("hud-caps");
const hudSloc = document.getElementById("hud-sloc");
const hudState = document.getElementById("hud-state");

const outConsole = document.getElementById("out-console");
const outError = document.getElementById("out-error");
const outEvents = document.getElementById("out-events");
const outViews = document.getElementById("out-views");
const outDiagram = document.getElementById("out-diagram");
const outMermaidSvg = document.getElementById("out-mermaid-svg");
const outMermaid = document.getElementById("out-mermaid");
const outSnapshot = document.getElementById("out-snapshot");
const outProof = document.getElementById("out-proof");
const outLean = document.getElementById("out-lean");
const outTla = document.getElementById("out-tla");
const outSmt = document.getElementById("out-smt");
const outTests = document.getElementById("out-tests");
const outGpu = document.getElementById("out-gpu");
const outIface = document.getElementById("out-iface");

let curExample = EXAMPLES[0];
let curCompiled = null;
let curSession = null;
let totalFuel = 0;
let pgMermaidPromise = null;
let pgMermaidSeq = 0;
let lastMermaidSrc = "";

function syncEditorHighlight() {
  if (!editorHlEl || !editorEl) return;
  const val = editorEl.value || "";
  // Trailing space after final newline keeps <pre> scroll height aligned with <textarea>
  editorHlEl.innerHTML = highlightVerin(val) + (val.endsWith("\n") ? " " : "");
  editorHlEl.scrollTop = editorEl.scrollTop;
  editorHlEl.scrollLeft = editorEl.scrollLeft;
}

if (editorEl) {
  editorEl.addEventListener("input", syncEditorHighlight);
  editorEl.addEventListener("scroll", () => {
    if (!editorHlEl) return;
    editorHlEl.scrollTop = editorEl.scrollTop;
    editorHlEl.scrollLeft = editorEl.scrollLeft;
  });
}

async function renderPgMermaid(mermaidSrc) {
  if (!outMermaidSvg) return;
  const src = String(mermaidSrc || "").trim();
  if (src === lastMermaidSrc) return;
  lastMermaidSrc = src;
  if (!src) {
    outMermaidSvg.innerHTML = `<div style="color:#64748b;font-family:var(--font-mono);font-size:0.8rem">No Mermaid diagram for this snippet.</div>`;
    return;
  }
  if (!pgMermaidPromise) {
    pgMermaidPromise = import("https://cdn.jsdelivr.net/npm/mermaid@11/dist/mermaid.esm.min.mjs")
      .then((mod) => {
        const m = mod.default || mod;
        m.initialize({ startOnLoad: false, securityLevel: "loose", theme: "dark" });
        return m;
      })
      .catch(() => null);
  }
  const m = await pgMermaidPromise;
  if (!m) {
    outMermaidSvg.innerHTML = `<pre class="pg-console">${esc(src)}</pre>`;
    return;
  }
  try {
    const id = `pg-mmd-${++pgMermaidSeq}`;
    const { svg } = await m.render(id, src);
    outMermaidSvg.innerHTML = svg;
  } catch {
    outMermaidSvg.innerHTML = `<pre class="pg-console">${esc(src)}</pre>`;
  }
}

// Populate examples
for (const ex of EXAMPLES) {
  const opt = document.createElement("option");
  opt.value = ex.id;
  opt.textContent = ex.title;
  selEl.appendChild(opt);
}

// Tabs switching
document.querySelectorAll(".pg-tab").forEach((btn) => {
  btn.addEventListener("click", () => {
    const t = btn.getAttribute("data-tab");
    document.querySelectorAll(".pg-tab").forEach((b) => b.classList.toggle("active", b === btn));
    document.querySelectorAll(".pg-tab-panel").forEach((p) => p.classList.toggle("active", p.getAttribute("data-panel") === t));
  });
});

function loadExample(ex) {
  curExample = ex;
  selEl.value = ex.id;
  editorEl.value = ex.source;
  syncEditorHighlight();
  descEl.textContent = ex.desc;
  compileAndRun();
}

selEl.addEventListener("change", () => {
  const found = EXAMPLES.find((e) => e.id === selEl.value);
  if (found) loadExample(found);
});

function setError(msg) {
  if (!msg) {
    outError.style.display = "none";
    outError.innerHTML = "";
  } else {
    outError.style.display = "block";
    outError.innerHTML = "";
    const txt = document.createElement("div");
    txt.textContent = msg;
    outError.appendChild(txt);
    const fixes = getBrowserQuickFixes(editorEl.value, msg);
    if (fixes.length > 0) {
      const row = document.createElement("div");
      row.style.cssText = "display:flex;gap:6px;flex-wrap:wrap;margin-top:8px;";
      for (const fx of fixes.slice(0, 4)) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "btn btn-sm";
        btn.style.cssText = "font-size:0.75rem;padding:3px 9px;background:#1e293b;color:#38bdf8;border:1px solid #334155;border-radius:6px;cursor:pointer;";
        btn.textContent = "Fix: " + fx.title;
        btn.addEventListener("click", () => {
          editorEl.value = fx.apply(editorEl.value);
          syncEditorHighlight();
          compileAndRun();
        });
        row.appendChild(btn);
      }
      outError.appendChild(row);
    }
  }
}

function renderSvgDiagram(graph, activeState) {
  const states = graph.states;
  if (!states || states.length === 0) {
    return `<div style="color:#64748b;font-family:var(--font-mono);font-size:0.82rem">Pure script / pipeline (single-step execution, no explicit multi-state graph).</div>`;
  }
  const colW = 190;
  const rowH = 115;
  const cols = Math.min(3, states.length);
  const rows = Math.ceil(states.length / cols);
  const W = Math.max(460, cols * colW + 40);
  const H = Math.max(160, rows * rowH + 60);

  const pos = new Map();
  states.forEach((s, i) => {
    const c = i % cols;
    const r = Math.floor(i / cols);
    pos.set(s.name, { x: 40 + c * colW + 65, y: 48 + r * rowH + 22 });
  });

  let edgesSvg = "";
  for (const s of states) {
    const from = pos.get(s.name);
    const allEdges = [
      ...s.events.filter((e) => e.target).map((e) => ({ label: e.name, to: e.target })),
      ...s.timers.filter((t) => t.target).map((t) => ({ label: "after " + t.duration, to: t.target })),
    ];
    allEdges.forEach((edge, idx) => {
      const to = pos.get(edge.to);
      if (!to) return;
      const dx = to.x - from.x;
      const dy = to.y - from.y;
      const mx = (from.x + to.x) / 2;
      const my = (from.y + to.y) / 2 - (dx === 0 ? 0 : 18 + idx * 10);
      const isFromActive = s.name === activeState;
      const stroke = isFromActive ? "#34d399" : "#475569";
      edgesSvg += `<path d="M ${from.x} ${from.y} Q ${mx} ${my} ${to.x} ${to.y}" fill="none" stroke="${stroke}" stroke-width="${isFromActive ? 2 : 1.4}" marker-end="url(#arrow${isFromActive ? "-ok" : ""})" />`;
      edgesSvg += `<text x="${mx}" y="${my - 4}" text-anchor="middle" fill="${isFromActive ? "#a7f3d0" : "#94a3b8"}" font-family="monospace" font-size="10">${esc(edge.label)}</text>`;
    });
  }

  let nodesSvg = "";
  for (const s of states) {
    const p = pos.get(s.name);
    const isAct = s.name === activeState;
    const fill = isAct ? "#064e3b" : (s.isFinal ? "#1e1b2e" : "#151d2b");
    const stroke = isAct ? "#34d399" : (s.isFinal ? "#a78bfa" : "#334155");
    nodesSvg += `<g>
      <rect x="${p.x - 56}" y="${p.y - 19}" width="112" height="38" rx="${s.isFinal ? 19 : 8}" fill="${fill}" stroke="${stroke}" stroke-width="${isAct ? 2.4 : 1.5}" />
      ${s.isFinal ? `<rect x="${p.x - 52}" y="${p.y - 15}" width="104" height="30" rx="15" fill="none" stroke="${stroke}" stroke-width="1" stroke-dasharray="3 2" />` : ""}
      <text x="${p.x}" y="${p.y + 4}" text-anchor="middle" fill="${isAct ? "#ecfdf5" : "#e2e8f0"}" font-family="monospace" font-size="12" font-weight="${isAct ? "700" : "500"}">${esc(s.name)}</text>
    </g>`;
  }

  return `<svg viewBox="0 0 ${W} ${H}" width="100%" style="max-height:320px;display:block">
    <defs>
      <marker id="arrow" viewBox="0 0 10 10" refX="26" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
        <path d="M 0 1 L 10 5 L 0 9 z" fill="#475569" />
      </marker>
      <marker id="arrow-ok" viewBox="0 0 10 10" refX="26" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
        <path d="M 0 1 L 10 5 L 0 9 z" fill="#34d399" />
      </marker>
    </defs>
    ${edgesSvg}
    ${nodesSvg}
  </svg>`;
}

function updateLiveUI() {
  if (!curCompiled || !curSession) return;
  const { live, logs } = curSession;
  const snap = live.snapshot;

  hudState.textContent = snap.done ? `${snap.state} (done)` : snap.state;
  hudState.className = "hud-value " + (snap.done ? "hud-info" : "hud-ok");
  hudFuel.textContent = totalFuel.toLocaleString();

  // Console output
  const lines = [];
  if (logs.length > 0) lines.push(logs.join("").trimEnd());
  if (snap.done && snap.output !== undefined) {
    lines.push("→ return " + JSON.stringify(snap.output, null, 2));
  }
  if (lines.length === 0) {
    lines.push(`Machine started in state '${snap.state}'. Click an event button below to step it live.`);
  }
  outConsole.textContent = lines.join("\n\n");

  // Interactive events for active state
  const stNode = curCompiled.graph.states.find((s) => s.name === snap.state);
  outEvents.innerHTML = "";
  if (stNode && !snap.done) {
    for (const ev of stNode.events) {
      if (ev.params.length === 0) {
        const b = document.createElement("button");
        b.className = "pg-btn";
        b.textContent = `send(${ev.name})`;
        b.addEventListener("click", () => dispatchEvent(ev.name, []));
        outEvents.appendChild(b);
      } else {
        const form = document.createElement("form");
        form.className = "pg-ev-form";
        const inputs = [];
        for (const p of ev.params) {
          const inp = document.createElement("input");
          inp.className = "pg-ev-input";
          inp.placeholder = p;
          if (p === "name") inp.value = "Espresso";
          else if (p === "price") inp.value = "5";
          else if (p === "amount") inp.value = "25";
          form.appendChild(inp);
          inputs.push(inp);
        }
        const b = document.createElement("button");
        b.type = "submit";
        b.className = "pg-btn";
        b.textContent = ev.name;
        form.appendChild(b);
        form.addEventListener("submit", (e) => {
          e.preventDefault();
          const args = inputs.map((el) => {
            const v = el.value.trim();
            if (v === "true") return true;
            if (v === "false") return false;
            if (v !== "" && !Number.isNaN(Number(v))) return Number(v);
            return v;
          });
          dispatchEvent(ev.name, args);
        });
        outEvents.appendChild(form);
      }
    }
    for (const tm of stNode.timers) {
      const b = document.createElement("button");
      b.className = "pg-btn";
      b.style.borderColor = "#d97706";
      b.style.color = "#fbbf24";
      b.textContent = `⏱ advance ${tm.duration}`;
      b.addEventListener("click", () => advanceVirtualClock(tm.duration));
      outEvents.appendChild(b);
    }
  } else if (snap.done) {
    const b = document.createElement("button");
    b.className = "pg-btn";
    b.textContent = "↺ Restart Machine";
    b.addEventListener("click", () => compileAndRun());
    outEvents.appendChild(b);
  }

  // Live compiled views
  outViews.innerHTML = "";
  const zeroArgViews = curCompiled.graph.views.filter((v) => v.params.length === 0);
  if (zeroArgViews.length === 0) {
    outViews.innerHTML = `<div style="color:#64748b;font-family:var(--font-mono);font-size:0.78rem">No zero-arg views declared.</div>`;
  } else {
    for (const vw of zeroArgViews) {
      let val;
      try { val = live.view(vw.name); } catch (e) { val = "err: " + e.message; }
      const card = document.createElement("div");
      card.className = "pg-view-card";
      card.innerHTML = `<div class="pg-view-k">view ${esc(vw.name)}</div><div class="pg-view-v">${esc(typeof val === "object" ? JSON.stringify(val) : String(val))}</div>`;
      outViews.appendChild(card);
    }
  }

  // Diagram + Snapshot
  outDiagram.innerHTML = renderSvgDiagram(curCompiled.graph, snap.state);
  outMermaid.textContent = curCompiled.mermaid;
  renderPgMermaid(curCompiled.mermaid);
  outSnapshot.textContent = JSON.stringify(snap, null, 2);
}

function parseDurationMs(raw) {
  const m = String(raw || "").match(/^(\d+(?:\.\d+)?)(ms|s|m|h|d)$/);
  if (!m) return 1000;
  const n = Number(m[1]);
  const mult = { ms: 1, s: 1000, m: 60000, h: 3600000, d: 86400000 }[m[2]] || 1000;
  return Math.round(n * mult);
}

function updateTraceUI() {
  if (!outTrace || !outTraceActions || !curCompiled) return;
  try {
    const res = traceInBrowser(editorEl.value, traceEvents, {});
    outTrace.textContent = res.timeline;
    outTraceActions.innerHTML = "";
    const last = res.trace.steps[res.trace.steps.length - 1];
    const done = Boolean(res.trace.done);
    const stNode = curCompiled.graph.states.find((s) => s.name === res.trace.finalState);
    if (!done && stNode) {
      for (const ev of stNode.events) {
        const b = document.createElement("button");
        b.className = "pg-btn";
        const defaultArgs = ev.params.map((p) => (p === "name" ? "Espresso" : p === "price" ? 5 : p === "amount" ? 25 : "ok"));
        b.textContent = ev.params.length ? `+ ${ev.name}(${defaultArgs.join(", ")})` : `+ on ${ev.name}`;
        b.addEventListener("click", () => {
          traceEvents.push({ name: ev.name, args: defaultArgs });
          updateTraceUI();
        });
        outTraceActions.appendChild(b);
      }
      for (const tm of stNode.timers) {
        const b = document.createElement("button");
        b.className = "pg-btn";
        b.style.borderColor = "#d97706";
        b.style.color = "#fbbf24";
        b.textContent = `⏱ Tick ${tm.duration}`;
        b.addEventListener("click", () => {
          traceEvents.push({ name: "@timer", args: [] });
          updateTraceUI();
        });
        outTraceActions.appendChild(b);
      }
    } else if (done && last) {
      const span = document.createElement("span");
      span.style.cssText = "font-family:var(--font-mono);font-size:0.78rem;color:#34d399";
      span.textContent = `Completed in final state '${res.trace.finalState}'. Click Reset Trace to replay.`;
      outTraceActions.appendChild(span);
    }
  } catch (err) {
    outTrace.textContent = `Trace error: ${err && err.message ? err.message : String(err)}`;
    outTraceActions.innerHTML = "";
  }
}

function dispatchEvent(name, args) {
  if (!curSession) return;
  try {
    setError("");
    const res = curSession.live.step({ name, args });
    totalFuel += res.fuelUsed || 0;
    if (!res.ok && res.refused) {
      curSession.logs.push(`[refused] ${res.refused.reason}\n`);
    }
    traceEvents.push({ name, args: args || [] });
    updateLiveUI();
    updateTraceUI();
  } catch (err) {
    setError(err && err.message ? err.message : String(err));
  }
}

function advanceVirtualClock(durationRaw) {
  if (!curSession) return;
  try {
    setError("");
    const ms = parseDurationMs(durationRaw);
    const res = curSession.live.step({ name: "__tick__", args: [ms] });
    totalFuel += res.fuelUsed || 0;
    traceEvents.push({ name: "@timer", args: [] });
    updateLiveUI();
    updateTraceUI();
  } catch (err) {
    setError(err && err.message ? err.message : String(err));
  }
}

function compileAndRun(restoredSnapshot) {
  const src = editorEl.value;
  setError("");
  try {
    curCompiled = compileInBrowser(src);
    totalFuel = 0;
    traceEvents = [];
    curSession = createBrowserSession(curCompiled, {}, restoredSnapshot);
    totalFuel += curSession.live.initialResult?.fuelUsed || 0;

    // HUD metrics
    hudCompile.style.color = "";
    hudCompile.textContent = `${curCompiled.compileMs.toFixed(1)} ms`;
    hudCompile.className = "hud-value hud-ok";
    hudWasm.textContent = `${(curCompiled.wasmBytes / 1024).toFixed(1)} KB`;
    hudWasm.className = "hud-value hud-info";
    const caps = curCompiled.graph.capabilities;
    hudCaps.textContent = caps.length > 0 ? caps.join(", ") : "pure (0 caps)";
    hudCaps.className = "hud-value " + (caps.length > 0 ? "hud-warn" : "hud-ok");
    const ogSloc = curExample && editorEl.value === curExample.source ? curExample.ogSloc : 0;
    hudSloc.textContent = ogSloc > 0
      ? `${curCompiled.sloc} (${Math.round(((curCompiled.sloc - ogSloc) / ogSloc) * 100)}% vs ${ogSloc})`
      : `${curCompiled.sloc} lines`;

    // Run automatic verification & inline tests
    if (!curCompiled.hasFlowsOnly) {
      runVerify(true);
      runTestsQuiet(src);
      const formal = formalExportsInBrowser(curCompiled);
      outLean.textContent = formal.lean4;
      outTla.textContent = formal.tlaPlus;
      outSmt.textContent = formal.smtLib;
    } else {
      hudProof.textContent = "FLOW";
      hudProof.className = "hud-value hud-info";
      outProof.textContent = "Multi-machine flow compiled & executed via FlowRunner.";
      outLean.textContent = "// Open individual machines to export Lean 4.";
      outTla.textContent = "// Open individual machines to export TLA+.";
      outSmt.textContent = "// Open individual machines to export Z3 SMT-LIB2.";
      outTests.textContent = "No inline test blocks in this flow.";
    }

    if (outGpu) {
      if (curCompiled.wgsl) {
        const km = curCompiled.gpuMeta?.kernels ?? [];
        const proofSummary = km.map((k) =>
          `Kernel '${k.name}' [tile ${k.tileSize.join("x")}] | bounds proven: ${k.provenBoundsChecks}/${k.totalBoundsChecks} | disjoint writes: [${k.disjointWriteBuffers.join(", ")}] | barrier uniform: ${k.usesBarrier ? "PROVEN" : "trivial"}${k.fused ? ` | FUSED (${k.fusedLoopCount} loops)` : ""}`
        ).join("\n");
        const wgslCheck = (curCompiled.wgslValidation ?? [])
          .map((v) => `${v.name}: ${v.ok ? "VALID WGSL" : v.errors.join("; ")}`)
          .join(" | ");
        const renderGpuText = (webgpuLine) =>
          `=== GPU COMPILE-TIME PROOFS ===\n${proofSummary}\nWGSL Static Check: ${wgslCheck}\nWebGPU Runtime   : ${webgpuLine}\n\n` +
          `=== WEBGPU WGSL ===\n${curCompiled.wgsl}\n` +
          `=== LLVM NVPTX (CUDA PTX) ===\n${curCompiled.nvptx}\n` +
          `=== LLVM AMDGPU (ROCm) ===\n${curCompiled.amdgpu}`;
        outGpu.textContent = renderGpuText("probing navigator.gpu...");
        if (typeof engine?.probeBrowserWebGpu === "function") {
          engine.probeBrowserWebGpu(curCompiled).then((info) => {
            if (!outGpu || !curCompiled?.wgsl) return;
            const line = info.available
              ? `LIVE (${info.adapter}) | compiled pipelines: [${info.compiledPipelines.join(", ")}]` +
                (info.errors.length ? ` | errors: ${info.errors.join("; ")}` : "")
              : "navigator.gpu unavailable in this browser (deterministic CPU/WASM fallback active)";
            outGpu.textContent = renderGpuText(line);
          }).catch(() => {});
        }
      } else {
        outGpu.textContent = "No GPU kernels in this snippet. Try the Verified GPU Kernels or Auto-Offload & linalg examples.";
      }
    }
    if (outIface) {
      outIface.textContent = curCompiled.interfaceSummary || "No structs/objects/enums/unit interface declarations in this snippet.";
    }

    updateLiveUI();
    if (!curCompiled.hasFlowsOnly) updateTraceUI();
  } catch (err) {
    hudCompile.textContent = "ERROR";
    hudCompile.className = "hud-value";
    hudCompile.style.color = "#f87171";
    hudProof.style.color = "";
    hudProof.textContent = "—";
    setError(err && err.message ? err.message : String(err));
  }
}

function runVerify(quiet = false) {
  if (!quiet) {
    // Recompile current editor text first so edits (e.g., deleting `approved = true`) are verified.
    compileAndRun();
    document.querySelector('.pg-tab[data-tab="proof"]')?.click();
    return;
  }
  if (!curCompiled) return;
  try {
    const v = verifyInBrowser(curCompiled);
    if (v.ok) {
      const modeHdr = v.exhaustive
        ? "✓ EXHAUSTIVE SAFETY & LIVENESS CHECK PASSED"
        : "✓ BOUNDED CHECK PASSED (reached state/depth cap; see Lean 4 / TLA+ / Z3 below for unbounded proofs)";
      hudProof.style.color = "";
      hudProof.textContent = v.exhaustive ? `PASS (${v.statesExplored} st)` : `BOUNDED (${v.statesExplored} st)`;
      hudProof.className = "hud-value hud-ok";
      outProof.textContent =
        `${modeHdr}\n` +
        `  States explored : ${v.statesExplored}\n` +
        `  Edges checked   : ${v.transitionsExplored ?? "—"}\n` +
        `  Exhaustive      : ${Boolean(v.exhaustive)}\n` +
        `  Invariants      : ${curCompiled.graph.invariants}\n` +
        `  Eventually props: ${curCompiled.graph.eventually}\n` +
        `  Verification ms : ${v.verifyMs.toFixed(1)} ms (local in browser)`;
    } else {
      hudProof.textContent = "VIOLATION";
      hudProof.className = "hud-value";
      hudProof.style.color = "#f87171";
      outProof.textContent = v.explanation
        ? `${v.explanation}\n  Verification ms : ${v.verifyMs.toFixed(1)} ms (local in browser)`
        : (`✗ COUNTEREXAMPLE FOUND BY MODEL CHECKER.\n` +
          `  Kind    : ${v.violation?.kind ?? "safety"}\n` +
          `  Message : ${v.violation?.message ?? JSON.stringify(v)}\n` +
          `  Trace   : ${JSON.stringify(v.violation?.counterexample ?? v.violation?.trace ?? [], null, 2)}`);
    }
  } catch (err) {
    hudProof.style.color = "";
    hudProof.textContent = "N/A";
    outProof.textContent = `Verification note: ${err.message}`;
  }
}

function runTestsQuiet(src) {
  if (!curCompiled || curCompiled.graph.tests === 0) {
    outTests.textContent = "No inline `test \"...\" { ... }` blocks in this snippet.";
    return;
  }
  try {
    const rep = runTestsInBrowser(src);
    const total = rep.results.length;
    const lines = rep.results.map((r) => `${r.passed ? "✓ PASS" : "✗ FAIL"}  ${r.name} (${r.durationMs.toFixed(1)}ms)${r.error ? "\n   " + r.error : ""}`);
    outTests.textContent = `Inline Tests: ${rep.passed}/${total} passed\n\n` + lines.join("\n");
  } catch (err) {
    outTests.textContent = `Test error: ${err.message}`;
  }
}

// Toolbar actions
runBtn.addEventListener("click", () => compileAndRun());
verifyBtn.addEventListener("click", () => runVerify(false));
fmtBtn.addEventListener("click", () => {
  try {
    editorEl.value = formatVerin(editorEl.value);
    syncEditorHighlight();
    compileAndRun();
  } catch (err) {
    setError(err.message);
  }
});
shareBtn.addEventListener("click", async () => {
  const b64 = btoa(unescape(encodeURIComponent(editorEl.value)));
  const url = `${location.origin}${location.pathname}#code=${encodeURIComponent(b64)}`;
  history.replaceState(null, "", `#code=${encodeURIComponent(b64)}`);
  try {
    await navigator.clipboard.writeText(url);
    const orig = shareBtn.textContent;
    shareBtn.textContent = "Copied URL";
    setTimeout(() => { shareBtn.textContent = orig; }, 1400);
  } catch {}
});
dlBtn.addEventListener("click", () => {
  if (!curCompiled) return;
  const blob = new Blob([curCompiled.wasm], { type: "application/wasm" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `${curExample ? curExample.id : "verin"}.wasm`;
  a.click();
});
if (traceResetBtn) {
  traceResetBtn.addEventListener("click", () => {
    traceEvents = [];
    updateTraceUI();
  });
}

crashBtn.addEventListener("click", () => {
  if (!curSession || !curCompiled) return;
  const savedSnap = JSON.parse(JSON.stringify(curSession.live.snapshot));
  curSession = createBrowserSession(curCompiled, {}, savedSnap);
  curSession.logs.push(`[durability] Simulated process crash & resumed cleanly in state '${savedSnap.state}' from ${JSON.stringify(savedSnap).length}B JSON snapshot.\n`);
  updateLiveUI();
});

editorEl.addEventListener("keydown", (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
    e.preventDefault();
    compileAndRun();
  }
});

// Boot: check URL hash `#code=...` or `#example=...`
const hash = location.hash || "";
if (hash.startsWith("#code=")) {
  try {
    const decoded = decodeURIComponent(escape(atob(decodeURIComponent(hash.slice(6)))));
    curExample = null;
    editorEl.value = decoded;
    syncEditorHighlight();
    descEl.textContent = "Loaded shared snippet from URL (compiled 100% locally in your browser).";
    compileAndRun();
  } catch {
    loadExample(EXAMPLES[0]);
  }
} else if (hash.startsWith("#example=")) {
  const id = hash.slice(9);
  loadExample(EXAMPLES.find((e) => e.id === id) || EXAMPLES[0]);
} else {
  loadExample(EXAMPLES[1]); // Open on Verified Deploy Gate (shows HUD + Statechart + Proof + Events)
}

function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
