// Interactive Verin Notebook Tutorial Curriculum (9 Chapters, 27 Live Runnable Cells)
// Every cell compiles & runs 100% client-side in WebAssembly via /engine/browser-entry.js!

export const TUTORIAL_CHAPTERS = [
  {
    id: "code-mode",
    num: 1,
    title: "Hello, World! & Code Mode",
    badge: "Basics",
    summary: "Start from zero: write to the PTY terminal, learn Verin's 5 Laws, functions, data pipelines, loops, and pattern matching.",
    cells: [
      {
        id: "hello-world",
        title: "1.1 Hello, World! (PTY Output)",
        prose: "Welcome to Verin! Even printing to a terminal is an explicit capability (`use pty`). Call `pty.writeln(...)` or `pty.write(...)` to stream text to stdout/PTY, and `return` a structured JSON result. Press **Run Cell** (or `Ctrl+Enter`) to compile to WebAssembly and execute right in your browser.",
        tryNext: "Try changing the greeting or adding a second `pty.writeln(...)` line, then press `Ctrl+Enter`.",
        source: `/// Your first Verin program: explicit PTY output + return value.
use pty

pty.writeln("Hello, world!")
pty.writeln("Compiled to WebAssembly right in your browser.")
return { greeting: "Hello, world!", ready: true }`,
      },
      {
        id: "vars-five-laws",
        title: "1.2 Variables, Types & The 5 Laws",
        prose: "Verin is designed to be compact for humans and AI agents alike. Remember the **5 Laws**: (1) `:` for types and return types, (2) `->` ONLY for state transitions, (3) NO `let` keyword (assign locals directly), (4) `camelCase` identifiers, and (5) zero angle brackets (`[T]` for generics).",
        tryNext: "Try adding a new variable `bonus = 25` and including it in `total`.",
        source: `use pty

name: str = "Verin"
year: int = 2026
score: f64 = 98.5
passed: bool = score >= 90.0

pty.writeln("Language: " + name + " (" + str(year) + ")")
pty.writeln("Score: " + str(score) + ", passed: " + str(passed))

return { name: name, year: year, score: score, passed: passed }`,
      },
      {
        id: "fns-and-pipes",
        title: "1.3 Pure Functions & Data Pipelines (`|`)",
        prose: "Use `fn` for helpers and `pure fn` when you want the compiler to guarantee zero side effects and zero capabilities. Pipe data left-to-right with `|` using `.` for the current item, replacing nested loops and temporary arrays.",
        tryNext: "Change `where(.ms > 20)` to `where(.ms > 5)` or `take(3)` to see the filtered pipeline update live.",
        source: `use pty

pure fn double(x: int): int {
  return x * 2
}

jobs = [
  { name: "lint",   ms: 12 },
  { name: "build",  ms: 85 },
  { name: "test",   ms: 42 },
  { name: "verify", ms: 19 },
  { name: "bundle", ms: 64 }
]

slow = jobs
  | where(.ms > 20)
  | sort(-.ms)
  | take(2)

pty.writeln("double(21) = " + str(double(21)))
pty.writeln("Slowest 2 jobs:")
for j in slow {
  pty.writeln("  - " + j.name + ": " + str(j.ms) + "ms")
}

return { doubled: double(21), slowest: slow }`,
      },
      {
        id: "loops-and-match",
        title: "1.4 Bounded Loops & Pattern `match`",
        prose: "Verin loops (`for i in 0..n` and `while`) are fuel-metered so runaway agent scripts can never hang a host. Pattern `match` works as an expression with literal, range, OR (`|`), and wildcard (`_`) arms.",
        tryNext: "Add a new status code like `418` to `codes` and a matching arm in `classify`.",
        source: `use pty

pure fn classify(code: int): str {
  return match code {
    200 | 201 | 204 => "ok"
    301 | 302       => "redirect"
    404             => "notFound"
    500             => "serverError"
    _               => "other"
  }
}

codes = [200, 302, 404, 500, 418]
summary = []
for c in codes {
  label = classify(c)
  pty.writeln(str(c) + " => " + label)
  summary = [...summary, { code: c, label: label }]
}

return summary`,
      },
    ],
  },
  {
    id: "stdlib",
    num: 2,
    title: "The Standard Library",
    badge: "Stdlib",
    summary: "Zero-dependency, single-source `.verin` modules in `packages/std/` automatically tree-shaken into your binary: strings, paths, globs, encoding, checksums, JSON, CSV, IP/CIDR, and full cryptography.",
    cells: [
      {
        id: "std-str-path-glob",
        title: "2.1 Strings, Paths & ReDoS-Free Globs",
        prose: "Standard library calls (`str.*`, `path.*`, `glob.match`) link directly from `packages/std/*.verin` and compile into your `.wasm` or native binary with zero external dependencies. `glob.match` uses a bit-parallel NFA that is immune to regex backtracking (ReDoS).",
        tryNext: "Try changing the glob pattern to `\"src/**/*.verin\"` or testing `path.join` with `\"..\"` segments.",
        source: `use pty

raw = "  /srv//app/../app/config/prod.verin  "
clean = path.norm(str.trim(raw))
dir = path.dir(clean)
base = path.base(clean)
ext = path.ext(clean)
matched = glob.match("/srv/**/prod.*", clean)

pty.writeln("Normalized: " + clean)
pty.writeln("Dir: " + dir + " | Base: " + base + " | Ext: " + ext)
pty.writeln("Glob match: " + str(matched))

return { clean: clean, dir: dir, base: base, ext: ext, matched: matched }`,
      },
      {
        id: "std-encoding-data",
        title: "2.2 Hex, Base64, CRC32, JSON & CSV",
        prose: "Encode/decode hex & base64, compute hardware-accelerated CRC32/xxHash checksums, and parse JSON or CSV with zero third-party packages.",
        tryNext: "Add another CSV row and inspect the decoded list of records.",
        source: `use pty

msg = "Verin 0.9"
b64 = encoding.base64Encode(msg)
hex = encoding.hexEncode(msg)
crc = bytes.crc32(msg)

csvText = "lang,sloc,safe\\nverin,114,true\\ngo,266,false"
rows = data.csv(csvText)
parsed = json.decode("{\\"ok\\":true,\\"version\\":9}")

pty.writeln("Base64: " + b64)
pty.writeln("Hex:    " + hex)
pty.writeln("CRC32:  " + str(crc))
pty.writeln("CSV rows: " + str(rows.len))

return { b64: b64, hex: hex, crc: crc, rows: rows, parsed: parsed }`,
      },
      {
        id: "std-crypto-ip",
        title: "2.3 Built-In Pure-Verin Crypto & IP/CIDR",
        prose: "Verin ships pure-Verin SIMD implementations of SHA-256, SHA-512, BLAKE3, HMAC, AES-256-GCM, ChaCha20-Poly1305, X25519, Ed25519, and CIDR network matching. All of them run identically in browser WebAssembly and native LLVM binaries.",
        tryNext: "Try checking `ip.cidr.has(\"192.168.1.42\", \"192.168.0.0/16\")` or hashing your own string with `crypto.blake3(...)`.",
        source: `use pty

sha = crypto.sha256("verin-lang")
b3  = crypto.blake3("verin-lang")
inPriv = ip.cidr.has("10.42.0.7", "10.0.0.0/8")
isLoop = ip.is.loopback("127.0.0.1")

pty.writeln("SHA-256: " + sha)
pty.writeln("BLAKE3:  " + b3)
pty.writeln("10.42.0.7 in 10.0.0.0/8? " + str(inPriv))
pty.writeln("127.0.0.1 loopback?      " + str(isLoop))

return { sha256: sha, blake3: b3, inPrivateNet: inPriv, isLoopback: isLoop }`,
      },
    ],
  },
  {
    id: "cli-sandbox",
    num: 3,
    title: "CLI Tools & Capability Sandboxing",
    badge: "CLI",
    summary: "Build safe CLI utilities and AI agent scripts with typed `input` parameters, capability manifests (`use fs`), monotonic `policy` budgets, error handling, and inline `test` blocks.",
    cells: [
      {
        id: "cli-inputs-fs",
        title: "3.1 Typed `input` Args & Sandboxed `fs`",
        prose: "Declare CLI / host parameters with `input` (including default values). Capabilities like `use fs` are baked into the compiled `.wasm` manifest so the host knows every permission the script needs before running a single instruction.",
        tryNext: "Change `minLines` to `50` and re-run to inspect more files from the in-browser virtual repo.",
        source: `use fs, pty

input pattern: str = "src/**/*.ts"
input minLines: int = 100

files = fs.glob(pattern)
  | map(fs.read(.))
  | where(.lines >= minLines)
  | select("path", "lines", "bytes")
  | sort(-.lines)
  | take(5)

pty.writeln("Matched " + str(files.len) + " files (>= " + str(minLines) + " lines):")
for f in files {
  pty.writeln("  " + f.path + " (" + str(f.lines) + " lines)")
}

return files`,
      },
      {
        id: "cli-policy-budget",
        title: "3.2 Monotonic `policy` Budgets & `under`",
        prose: "Attach hard resource limits (`fuel`, `calls`, `time`) and capability attenuation (`caps(fs: \"ro\")`) with `policy` + `under`. Policies are strictly monotonic: inner blocks can only tighten limits, never widen them.",
        tryNext: "Try calling `fs.write(\"hack.txt\", \"nope\")` inside `under safeScan { ... }` to watch the WASM sandbox block it!",
        source: `use fs, pty

policy safeScan = budget(fuel: 50000, calls: 100, time: 2s), caps(fs: "ro")

report = under safeScan {
  fs.glob("src/**/*.ts")
    | map(fs.read(.))
    | select("path", "lines")
    | sort(-.lines)
    | take(3)
}

pty.writeln("Read-only audit succeeded under strict fuel + fs:ro policy!")
for r in report {
  pty.writeln("  " + r.path + ": " + str(r.lines) + " lines")
}

return { policy: "safeScan (fs:ro)", top3: report }`,
      },
      {
        id: "cli-try-test",
        title: "3.3 `try` Error Handling & Inline `test` Blocks",
        prose: "Wrap fallible operations with `try` (returns `{ ok, value, error }` or catches cleanly) and embed unit tests directly alongside your code using `test \"...\" { ... }`. Click **Run Tests** below to execute the embedded test suite against the compiled `.wasm`.",
        tryNext: "Try adding another `assert` inside the `test` block and click **Run Tests**.",
        runTests: true,
        source: `use pty

pure fn parsePort(raw: str): int {
  if !str.isInt(raw) { return -1 }
  p = int(raw)
  if p < 1 || p > 65535 { return -1 }
  return p
}

view checkPort(raw: str): int = parsePort(raw)

state ready {
  entry {
    p1 = parsePort("8080")
    p2 = parsePort("not-a-port")
    pty.writeln("parsePort('8080') = " + str(p1))
    pty.writeln("parsePort('not-a-port') = " + str(p2))
  }
  on finish -> done({ valid: parsePort("8080"), invalid: parsePort("bad") })
}

final state done(res)

test "parsePort validates TCP port bounds" {
  run = start
  assert run.checkPort("80") == 80
  assert run.checkPort("443") == 443
  assert run.checkPort("0") == -1
  assert run.checkPort("70000") == -1
  assert run.checkPort("abc") == -1
}`,
      },
    ],
  },
  {
    id: "protocols-parsers",
    num: 4,
    title: "Protocols, Binary Frames & Parsers",
    badge: "Protocols",
    summary: "Replace brittle bit-twiddling and regex spaghetti with declarative `frame` binary wire codecs, `grammar` parsers, and exhaustive `protocol` contracts.",
    cells: [
      {
        id: "binary-frame",
        title: "4.1 Zero-Copy Binary `frame` Codecs",
        prose: "Declare network packet headers with `frame` using explicit endianness (`u16be`, `u32be`, `u8`, `bytes[len]`). Verin automatically synthesizes both `frame.encode` and `frame.decode`: plus RFC-style ASCII wire diagrams.",
        tryNext: "Change `flags` or `streamId` and watch the encoded hex bytes update immediately.",
        source: `use pty

frame TelemetryPacket {
  magic:    u16be
  version:  u8
  flags:    u8
  streamId: u32be
}

pkt = { magic: 0x564E, version: 2, flags: 5, streamId: 1024 }
wire = frame.encode(TelemetryPacket, pkt)
decoded = frame.decode(TelemetryPacket, wire)

pty.writeln("Encoded bytes (" + str(wire.len) + "B): " + encoding.hexEncode(wire))
pty.writeln("Decoded streamId: " + str(decoded.streamId) + ", version: " + str(decoded.version))

return { wireHex: encoding.hexEncode(wire), decoded: decoded }`,
      },
      {
        id: "grammar-parser",
        title: "4.2 Declarative `grammar` Parsers (`ebnf` + `| parse`)",
        prose: "Define structured EBNF or ABNF parsers directly with `grammar Name : ebnf <<<ebnf ... ebnf>>>` and pipe text straight through `| lines | parse(LogLine) | tally(.level)`: zero regex spaghetti!",
        tryNext: "Add another `[ERROR]` or `[WARN]` log line to `raw` and watch the live tally update.",
        source: `use pty

grammar LogLine : ebnf <<<ebnf
  line  = ts " [" level "] " msg
  ts    = [0-9]+ "-" [0-9]+ "-" [0-9]+
  level = "INFO" | "WARN" | "ERROR"
  msg   = [^\\n]+
ebnf>>>

raw = <<<log
2026-12-03 [INFO] server booted on :8443
2026-12-03 [ERROR] upstream timeout
2026-12-03 [WARN] slow query 142ms
2026-12-03 [ERROR] connection reset
log>>>

parsed = raw | lines | parse(LogLine)
counts = parsed | tally(.level)

pty.writeln("Parsed " + str(parsed.len) + " structured log lines:")
for c in counts {
  pty.writeln("  " + c.key + ": " + str(c.n))
}

return { first: parsed[0], counts: counts }`,
      },
      {
        id: "protocol-contract",
        title: "4.3 Exhaustive `protocol` State Contracts",
        prose: "Use `accept` declarations to make a state machine an exhaustive protocol: every non-final state must handle every accepted event (or explicitly catch `_`), eliminating dropped messages by construction. Click the event buttons in the output tray to drive the handshake!",
        tryNext: "Click **hello**, then **auth**, then **close** in the interactive event tray below.",
        source: `use pty

accept hello(client: str)
accept auth(token: str)
accept close

var peer = ""

state waitingHello {
  on hello(client: str) {
    peer = client
    pty.writeln("[handshake] HELLO from " + client)
  } -> waitingAuth
  on close {
    pty.writeln("[handshake] Closed before auth")
  } -> closed
  on _ {
    pty.writeln("[handshake] Ignored out-of-order message")
  }
}

state waitingAuth {
  on auth(token: str) when token.len >= 4 {
    pty.writeln("[handshake] Authenticated " + peer + "!")
  } -> active
  on close -> closed
  on _ {
    pty.writeln("[handshake] Expected auth(token)")
  }
}

state active {
  on close {
    pty.writeln("[handshake] Session closed cleanly for " + peer)
  } -> closed
  on _ {}
}

final state closed`,
      },
    ],
  },
  {
    id: "light-oop-generics",
    num: 5,
    title: "Light-OOP, Payload Enums & Generics",
    badge: "Types",
    summary: "Structure clean modules with Turbo Pascal 7-inspired Light-OOP (`object`, `interface`, `impl`), algebraic payload `enum`s with exhaustive `match`, and zero-cost bracket-free generics `[T]`.",
    cells: [
      {
        id: "light-oop-interface",
        title: "5.1 Light-OOP (`object` + `interface` / `impl`)",
        prose: "Verin's Light-OOP gives you clean encapsulation with zero class hierarchies or vtable bloat. Use `object` (alias for `struct`) with `readonly` / `private` fields, `var self` for mutating methods, and `///` doc comments. Inspect the **Interface Summary** tab to see what `verin doc --interface` generates!",
        tryNext: "Try adding a `debit(var self, amount: int): bool` method to `Account`.",
        showInterface: true,
        source: `use pty

/// Simple bank account object with encapsulated balance.
object Account {
  readonly owner: str
  private balance: int

  /// Deposit positive funds into the account.
  fn deposit(var self, amount: int): int {
    if amount > 0 {
      self.balance += amount
    }
    return self.balance
  }

  /// Read current balance without mutating state.
  pure fn current(self): int {
    return self.balance
  }
}

fn demo(): record {
  acc = Account { owner: "Ada", balance: 100 }
  acc.deposit(50)
  acc.deposit(25)
  pty.writeln(acc.owner + "'s balance: $" + str(acc.current()))
  return { owner: acc.owner, balance: acc.current() }
}

return demo()`,
      },
      {
        id: "payload-enums",
        title: "5.2 Payload-Bearing `enum` & Exhaustive `match`",
        prose: "Algebraic data types (sum types) carry typed payloads on variants and enforce compile-time exhaustiveness in `match`. Use `.Variant(...)` shorthand when constructing or matching.",
        tryNext: "Try deleting the `.Pending` arm from `describe`: the compiler catches the missing case immediately!",
        source: `use pty

enum Payment {
  Pending
  Approved(txId: str, cents: int)
  Declined(reason: str, retryable: bool)
}

pure fn describe(p: Payment): str {
  return match p {
    .Pending                    => "Waiting for processor..."
    .Approved(id, cents)        => "Approved " + id + " ($" + str(cents / 100) + ")"
    .Declined(reason, retry)    => "Declined (" + reason + "), retry=" + str(retry)
  }
}

p1 = Payment.Approved("tx_901", 4900)
p2 = Payment.Declined("insufficientFunds", true)
p3 = Payment.Pending

pty.writeln(describe(p1))
pty.writeln(describe(p2))
pty.writeln(describe(p3))

return [describe(p1), describe(p2), describe(p3)]`,
      },
      {
        id: "bracket-free-generics",
        title: "5.3 Zero-Cost Bracket-Free Generics `[T]`",
        prose: "Verin uses `[T]` (never `<T>`) for monomorphized zero-cost generics: supporting generic `object`/`struct`, generic `enum` (`Option[T]`), generic `fn` with type inference, AND optional compile-time `const` size parameters like `Matrix[T, rows: int, cols: int]`!",
        tryNext: "Try instantiating `Option[str].Some(\"hello\")` or a `3x3` `Matrix[f64, 3, 3]`.",
        source: `use pty

enum Option[T] {
  None
  Some(value: T)
}

object Matrix[T, rows: int, cols: int] {
  data: T[rows * cols]

  fn get(self, r: int, c: int): T {
    return self.data[r * cols + c]
  }
}

pure fn unwrapOr[T](opt: Option[T], fallback: T): T {
  return match opt {
    .Some(v) => v
    .None    => fallback
  }
}

fn demo(): record {
  m = Matrix[int, 2, 2] { data: [10, 20, 30, 40] }
  a = unwrapOr(Option[int].Some(42), 0)
  b = unwrapOr(Option[int].None, 99)
  diag = m.get(0, 0) + m.get(1, 1)
  pty.writeln("Matrix trace: " + str(diag) + ", unwrapOr: " + str(a) + " & " + str(b))
  return { trace: diag, some: a, none: b }
}

return demo()`,
      },
    ],
  },
  {
    id: "statecharts-formal",
    num: 6,
    title: "State Machines, Invariants & Verification",
    badge: "Statecharts",
    summary: "Model long-running workflows with explicit states, durable JSON snapshots, timers, atomic `transact`+`unwind` rollback, built-in BFS model checking, and 1:1 Lean 4 / TLA+ / Z3 export.",
    cells: [
      {
        id: "statechart-basics",
        title: "6.1 States, Events & `->` Transitions",
        prose: "When a workflow waits for humans, webhooks, or timers, declare explicit `state` blocks and `->` transitions. Step the machine interactively using the event buttons in the output tray!",
        tryNext: "Click **submit**, then **approve** (or **reject**) in the interactive event bar below.",
        source: `use pty

var reviewer = "none"

state draft {
  entry { pty.writeln("[state] Draft ready for submission.") }
  on submit {
    pty.writeln("[event] Submitted for review!")
  } -> inReview
}

state inReview {
  on approve(who: str) {
    reviewer = who
    pty.writeln("[event] Approved by " + who)
  } -> published
  on reject(reason: str) {
    pty.writeln("[event] Rejected: " + reason)
  } -> draft
}

final state published {
  entry { pty.writeln("[done] Published! Approved by " + reviewer) }
}`,
      },
      {
        id: "durable-views-timers",
        title: "6.2 Durable `var`s, Live `view`s & Virtual Timers",
        prose: "Every top-level `var` is persisted automatically in a tiny JSON snapshot across pauses and crashes. Expose pure read-only `view` queries and declarative `after` timers (testable instantaneously with a virtual clock!).",
        tryNext: "Click **addItem** a few times, then click **checkout** or **+24h** to trigger the expiration timer.",
        source: `use pty

var items = []
var totalCents = 0

view count: int = items.len
view dollars: f64 = totalCents / 100.0

invariant totalCents >= 0

state open {
  on addItem(label: str, cents: int) when cents > 0 {
    items = [...items, label]
    totalCents += cents
    pty.writeln("Added " + label + " (total $" + str(dollars) + ")")
  }
  on checkout -> paid({ count: count, totalDollars: dollars })
  after 24h {
    pty.writeln("Cart expired after 24h inactivity.")
  } -> expired
}

final state paid(receipt)
final state expired`,
      },
      {
        id: "formal-verification",
        title: "6.3 Formal Proofs (`invariant`, `eventually`, Lean 4 / TLA+ / Z3)",
        prose: "Declare safety (`invariant`) and liveness (`eventually`) rules directly in source. Click **Verify Proof** to run Verin's built-in BFS model checker on the compiled `.wasm` binary AND inspect the generated **Lean 4**, **TLA+**, and **Z3 SMT-LIB2** specs!",
        tryNext: "Delete `approved = true` on line 13 and click **Verify Proof**: watch the model checker immediately produce a counterexample!",
        verify: true,
        showFormal: true,
        source: `use pty

var approved = false

invariant !(inState(deploying) && !approved)
eventually inState(live) || inState(aborted)

state review {
  on approve {
    approved = true
    pty.writeln("Approved! Transitioning to deploy.")
  } -> deploying
  on reject -> aborted
  after 24h -> aborted
}

state deploying {
  on ok   -> live
  on fail -> aborted
}

final state live
final state aborted`,
      },
      {
        id: "transact-unwind",
        title: "6.4 Atomic `transact` + `unwind` LIFO Rollback",
        prose: "Inside `transact { ... }`, mutations to durable `var`s commit atomically: if a step fails or calls `rollback`, all durable variables snap back and `unwind { ... }` compensation hooks execute automatically in reverse (LIFO) order.",
        tryNext: "Change `cardFails` from `true` to `false` to see the transaction commit cleanly instead of unwinding.",
        source: `use pty

var stock = 10
var charged = 0

state checkout {
  entry {
    cardFails = true
    res = transact {
      stock -= 1
      pty.writeln("1. Reserved 1 unit (stock=" + str(stock) + ")")
      unwind { pty.writeln("   [unwind] Released warehouse reservation!") }

      charged += 49
      pty.writeln("2. Attempting card charge ($49)...")
      unwind { pty.writeln("   [unwind] Voided pending card hold!") }

      if cardFails {
        rollback "card_declined"
      }
      "ok"
    }
    pty.writeln("After transact: stock=" + str(stock) + ", charged=" + str(charged))
    -> done({ stock: stock, charged: charged })
  }
}

final state done(summary)`,
      },
    ],
  },
  {
    id: "actors-flows-occam",
    num: 7,
    title: "Actors, Flows & Occam Concurrency",
    badge: "Concurrency",
    summary: "Compose isolated machines into supervised `flow` pipelines with `>>` channels and `place { ... }` hardware placement, deterministic `priority { ... }` PRI ALT handlers, and race-free `parallel for` loops.",
    cells: [
      {
        id: "flow-place",
        title: "7.1 Multi-Machine `flow` Pipelines & `place { ... }`",
        prose: "Wire independent state machines together with `A >> B >> C` (automatic zero-copy ownership transfer on dead local buffers!) and declare hardware placement with `place { Node -> cpu(0) | pool(4) | gpu(0) }`. Click **Run Cell** to execute the live multi-machine flow and inspect its placement-annotated Mermaid diagram!",
        tryNext: "Change `B -> pool(4)` to `B -> pool(8)` or modify the transform multiplier in `StageB`.",
        flowEvents: [{ node: "A", name: "start", args: [5] }],
        source: `use pty, gpu

machine StageA {
  state Ready {
    on start(v: int) {
      payload = v + 10
      pty.writeln("[StageA @cpu(0)] emitting " + str(payload))
      emit out(payload)
      -> Done(payload)
    }
  }
  final state Done(v: int) { return v }
}

machine StageB {
  state Ready {
    on out(v: int) {
      doubled = v * 2
      pty.writeln("[StageB @pool(4)] transformed -> " + str(doubled))
      emit out(doubled)
      -> Done(doubled)
    }
  }
  final state Done(v: int) { return v }
}

machine StageC {
  state Ready {
    on out(v: int) {
      finalVal = v + 1
      pty.writeln("[StageC @gpu(0)] finished -> " + str(finalVal))
      -> Done(finalVal)
    }
  }
  final state Done(v: int) { return v }
}

flow Pipeline {
  A = StageA()
  B = StageB()
  C = StageC()
  A >> B >> C
  place {
    A -> cpu(0)
    B -> pool(4)
    C -> gpu(0)
  }
}`,
      },
      {
        id: "priority-select",
        title: "7.2 Deterministic `priority { ... }` (Occam PRI ALT)",
        prose: "Inside a `priority { ... }` block, Verin guarantees strict top-to-bottom deterministic tie-breaking across all 3 runtimes AND emits `~(higher_guard)` exclusion clauses in TLA+ formal models.",
        tryNext: "Click **alert** with level `12` (urgent), `6` (high), or `1` (normal), and check the **Formal** tab to see TLA+ priority exclusion!",
        showFormal: true,
        source: `use pty

var handled = ""

state Monitoring {
  priority {
    on alert(level: int) when level >= 10 {
      handled = "URGENT (level " + str(level) + ")"
      pty.writeln("[PRI 0] " + handled)
      -> Resolved
    }
    on alert(level: int) when level >= 5 {
      handled = "HIGH (level " + str(level) + ")"
      pty.writeln("[PRI 1] " + handled)
      -> Resolved
    }
    on alert(level: int) {
      handled = "NORMAL (level " + str(level) + ")"
      pty.writeln("[PRI 2] " + handled)
      -> Resolved
    }
  }
}

final state Resolved {
  return handled
}`,
      },
      {
        id: "parallel-for-occam",
        title: "7.3 Data-Race-Free `parallel for` (Occam Disjointness Proof)",
        prose: "`parallel for i in 0..n` proves at compile time that every iteration writes to disjoint buffer slots (`out[i]`, `out[i + C]`, or `out[i * K + off]`) and mutates zero outer scalars. On LLVM Native it lowers directly to multithreaded `@verin_pool_par_for` static chunking.",
        tryNext: "Try adding `total += out[i]` INSIDE the `parallel for` loop: watch the compiler reject the data race before a single instruction runs!",
        source: `use pty

fn saxpy(n: int): f64 {
  xs = f64[n]
  ys = f64[n]
  out = f64[n]
  for i in 0..n {
    xs[i] = i * 1.5
    ys[i] = 1.0
  }
  parallel for i in 0..n {
    out[i] = 2.0 * xs[i] + ys[i]
  }
  total = 0.0
  for i in 0..n {
    total += out[i]
  }
  return total
}

res = saxpy(256)
pty.writeln("SAXPY(256) sum = " + str(res))
return { n: 256, sum: res }`,
      },
    ],
  },
  {
    id: "simd-gpu-linalg",
    num: 8,
    title: "SIMD, Comptime & Verified GPU Kernels",
    badge: "HPC & GPU",
    summary: "Write one portable Verin source and get portable SIMD (`f32x4`/`u8x16`), `comptime` `.rodata` tables, formally verified `kernel fn` GPU shaders (WebGPU WGSL + LLVM NVPTX/AMDGPU), kernel fusion, and `linalg.*` tensors.",
    cells: [
      {
        id: "simd-comptime",
        title: "8.1 Portable SIMD (`f32x4`) & `comptime` Pure Tables",
        prose: "Verin compiles `f32x4`/`u8x16`/`i32x4` to WASM `v128` in the browser and runtime multi-versioned AVX2/AVX-512/NEON on Native (`--arch portable`). Pure functions evaluated in `const` declarations fold at compile time into zero-allocation `.rodata` tables.",
        tryNext: "Modify the `f32x4` vectors or table size and see the SIMD dot product recompute live.",
        source: `use pty

pure fn makeSquares(): i32[] {
  t = i32[8]
  for i in 0..8 { t[i] = i * i }
  return t
}

const SQUARES = makeSquares()

fn simdDot(): f64 {
  a = f32x4(1.0, 2.0, 3.0, 4.0)
  b = f32x4(10.0, 20.0, 30.0, 40.0)
  prod = a * b
  return prod.sum()
}

dot = simdDot()
pty.writeln("f32x4 dot product: " + str(dot))
pty.writeln("comptime SQUARES[6]: " + str(SQUARES[6]))
return { simdDot: dot, square6: SQUARES[6] }`,
      },
      {
        id: "gpu-saxpy-soa",
        title: "8.2 Verified `kernel fn` & Auto-SoA inside `gpu.batch`",
        prose: "Write portable GPU kernels with zero CUDA ceremony! Verin checks **3 compile-time proofs** (bounds elimination, Occam disjoint writes, barrier uniformity) and emits **WebGPU WGSL**, **LLVM NVPTX**, and **LLVM AMDGPU**, while executing deterministically on CPU/WASM fallback. Open the **GPU / WGSL** tab below to inspect the real generated shaders!",
        tryNext: "Try writing `ps.px[0] += 1.0` inside `stepParticles` to see the compile-time GPU data-race proof catch it!",
        showGpu: true,
        source: `use gpu, pty

struct Particle {
  px: f32,
  py: f32,
  vx: f32,
  vy: f32
}

kernel fn stepParticles(var ps: soa Particle[], dt: f32) {
  i = gpu.gid.x()
  if i < ps.len {
    ps.px[i] += ps.vx[i] * dt
    ps.py[i] += ps.vy[i] * dt
  }
}

fn simulate(): record {
  ps = soa Particle[4]
  for i in 0..4 {
    ps.px[i] = i * 1.0
    ps.py[i] = 0.0
    ps.vx[i] = 2.0
    ps.vy[i] = 1.0
  }
  gpu.batch(var ps) {
    for step in 0..10 {
      gpu.run(stepParticles, grid: ps.len, args: (ps, 0.5))
    }
  }
  sumX = 0.0
  sumY = 0.0
  for i in 0..4 {
    sumX += ps.px[i]
    sumY += ps.py[i]
  }
  pty.writeln("10 GPU batch steps -> sumX=" + str(sumX) + ", sumY=" + str(sumY))
  return { sumX: sumX, sumY: sumY, total: sumX + sumY }
}

return simulate()`,
      },
      {
        id: "gpu-tiled-matmul",
        title: "8.3 Tiled `kernel(tile: 4x4)` with `shared` & `gpu.barrier()`",
        prose: "Use `kernel(tile: WxH)` + `shared` on-chip workgroup scratchpad + `gpu.barrier()` for high-bandwidth tiled algorithms like matrix multiply. Verin's **Barrier-Uniformity Proof** taint-tracks `gid`/`lid` to prevent warp deadlocks at compile time!",
        tryNext: "Try moving `gpu.barrier()` inside `if row < n { ... }`: watch the warp-deadlock proof reject it immediately!",
        showGpu: true,
        source: `use gpu, pty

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

fn runMatmul(): f64 {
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
  pty.writeln("Tiled 6x6 matmul sum = " + str(total) + " (exact: 2646)")
  return total
}

return runMatmul()`,
      },
      {
        id: "gpu-fusion-linalg",
        title: "8.4 Kernel Fusion & GPU-Accelerated `linalg.*` Stdlib",
        prose: "Under `use gpu`, consecutive element-wise `parallel for` loops inside `gpu.batch` automatically **fuse into a single GPU kernel**, eliminating dead intermediate allocations! Plus `packages/std/linalg.verin` gives you single-source `matmul`, `matvec`, `dot`, `softmax`, `layernorm`, `conv2d`, `fft`, and `radixSort`.",
        tryNext: "Inspect the **GPU / WGSL** tab: notice `t1` is completely eliminated and fused into `__fused_t1` inside one kernel!",
        showGpu: true,
        source: `use gpu, pty

fn tensorDemo(): record {
  // 1. Automatic 2-stage kernel fusion inside gpu.batch (eliminates tmp!)
  n = 16
  a = f32[n]; b = f32[n]; out = f32[n]
  for i in 0..n { a[i] = i * 1.0; b[i] = 2.0 }
  gpu.batch(a, b, var out) {
    t1 = f32[n]
    parallel for i in 0..n { t1[i] = a[i] * 2.0 + 1.0 }
    parallel for i in 0..n { out[i] = t1[i] * b[i] }
  }

  // 2. Single-source linalg.* stdlib (softmax + radixSort)
  logits = f32[4]
  logits[0] = 1.0; logits[1] = 2.0; logits[2] = 3.0; logits[3] = 4.0
  probs = linalg.softmax(logits)

  unsorted = u32[5]
  unsorted[0] = 900; unsorted[1] = 7; unsorted[2] = 42; unsorted[3] = 0; unsorted[4] = 128
  sorted = linalg.radixSort(unsorted)

  pty.writeln("Fused out[3] = " + str(out[3]) + ", softmax max = " + str(probs[3]))
  pty.writeln("radixSort: [" + str(sorted[0]) + ", " + str(sorted[1]) + ", " + str(sorted[2]) + ", " + str(sorted[3]) + ", " + str(sorted[4]) + "]")
  return { fusedOut3: out[3], softmaxMax: probs[3], sorted: [sorted[0], sorted[1], sorted[2], sorted[3], sorted[4]] }
}

return tensorDemo()`,
      },
    ],
  },
  {
    id: "production-extras",
    num: 9,
    title: "Bitsets, Benchmarks & Everything Else",
    badge: "Production",
    summary: "Wrap up with packed zero-allocation `bitset` flags, built-in `bench` blocks & Auto-PGO, CLI self-healing (`verin check --fix`), and native LLVM builds.",
    cells: [
      {
        id: "bitset-bench",
        title: "9.1 Packed `bitset` Flags & Built-in `bench` Blocks",
        prose: "Use `bitset` for type-safe packed integer bitflags (zero allocation, compiles to single CPU instructions) and `bench \"name\" { ... }` for first-class microbenchmarks across Safe WASM, Fast WASM, and LLVM Native (with 2-pass `--pgo` Auto-PGO!).",
        tryNext: "Try adding a `Compress` flag to `HttpFlags` and checking `f.has(.Compress)`.",
        source: `use pty

bitset HttpFlags : u8 { keepAlive, gzip, chunked, tls }

f = HttpFlags { keepAlive, tls }
hasTls = f.has(HttpFlags.tls)
hasGzip = f.has(HttpFlags.gzip)

pty.writeln("HttpFlags raw mask: " + str(f.raw()) + " (tls=" + str(hasTls) + ", gzip=" + str(hasGzip) + ")")

bench "dot16" {
  a = f32[16]; b = f32[16]
  for i in 0..16 { a[i] = i * 1.0; b[i] = 2.0 }
  return linalg.dot(a, b)
}

return { rawMask: f.raw(), hasTls: hasTls, hasGzip: hasGzip }`,
      },
      {
        id: "next-steps-cli",
        title: "9.2 Production Toolkit & Next Steps",
        prose: "You just ran 25+ live Verin programs compiled to WebAssembly right in your browser! Ready to build locally? Install the CLI (`npm i -g verin-lang`) to compile native Full-LTO LLVM binaries (`verin build --target native --arch portable --pgo`), auto-fix code (`verin check --fix`), generate unit interfaces (`verin doc --interface`), and connect your AI agent (`verin mcp`).",
        tryNext: "Click **Open in Playground** on any cell to experiment freely, share a URL, or download the compiled `.wasm` binary!",
        source: `use pty

commands = [
  { cmd: "npx verin-lang run app.verin",                      what: "Run sandboxed WASM" },
  { cmd: "npx verin-lang verify app.verin",                   what: "BFS formal model check" },
  { cmd: "npx verin-lang check --fix app.verin",              what: "Auto-fix reflex errors" },
  { cmd: "npx verin-lang doc --interface lib.verin",          what: "Emit compact unit API" },
  { cmd: "npx verin-lang bench app.verin --target native",    what: "Run native benchmarks" },
  { cmd: "npx verin-lang build app.verin --target native --pgo", what: "2-pass Auto-PGO binary" }
]

pty.writeln("Congratulations on completing the Verin Interactive Notebook!")
for c in commands {
  pty.writeln("  $ " + c.cmd + "   // " + c.what)
}

return { completed: true, chapters: 9, cli: "npx verin-lang" }`,
      },
    ],
  },
];
