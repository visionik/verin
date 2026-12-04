// Interactive Verin Notebook Tutorial Curriculum (Chapters 0-10, 32 Live Runnable Cells)
// Every cell compiles & runs 100% client-side in WebAssembly via /engine/browser-entry.js.

export const TUTORIAL_CHAPTERS = [
  {
    id: "welcome",
    num: 0,
    title: "Welcome: What is Verin?",
    badge: "Intro & Data",
    isIntro: true,
    summary: "Why another language, Verin's 6 superpowers, and live benchmark charts across 226 real open-source ports and AI agent evals.",
    cells: [],
  },
  {
    id: "code-mode",
    num: 1,
    title: "Hello, World & Code Mode",
    badge: "Basics",
    summary: "Start from zero: write to the PTY terminal, learn Verin's 5 Laws, functions, data pipelines, loops, and pattern matching.",
    concepts: [
      {
        term: "Capabilities (`use pty`, `use fs`, `use web`)",
        tag: "Before Cell 1.1",
        what: "A **capability** is an explicit permission to interact with the outside world: printing to a terminal (`pty`), reading files (`fs`), calling HTTP APIs (`web`), running shell commands (`sh`), or reading the clock (`clock`). By default, a Verin file has **zero capabilities** and can only compute values from its inputs.",
        why: "In Python, JavaScript, or C, any function or dependency inherits all permissions of the process and can silently read files or open network connections. That is risky when running third-party scripts or AI-generated code.",
        how: "Declare every capability a file needs at the top (`use pty`, `use fs, pty`). The compiler records that exact list inside the compiled `.wasm` or LLVM native binary manifest so the host checks permissions before executing the first instruction.",
        wow: "Even `Hello, world!` declares `use pty`. Reviewers and hosts never have to guess what a module can touch: if `use web` is absent, the compiled module cannot make a network request.",
      },
      {
        term: "Side Effects & `pure fn`",
        tag: "Before Cell 1.3",
        what: "A **side effect** is anything a function does besides computing and returning a result from its arguments, such as printing to `pty`, reading or writing files (`fs`), calling the network (`web`), reading the clock, or modifying outside variables. A **pure function** has **zero side effects** and uses **zero capabilities**: same inputs always produce the exact same output.",
        why: "Even when a file declares `use pty` or `use fs` at the top, you want to know which functions inside that file are strictly deterministic math/data helpers versus which ones actually perform I/O or touch external state.",
        how: "Verin's compiler already infers purity automatically for every `fn`. Writing `pure fn` turns that into an explicit **compiler-enforced guarantee** on that function: if anyone later adds `pty.writeln(...)`, a capability call, or an outer-state mutation inside it, the compiler rejects the build at that line.",
        wow: "File-level `use` restricts what the whole module can touch, while `pure fn` locks down individual functions so neither a human nor an AI agent can accidentally sneak I/O or nondeterminism into core logic. Pure functions can also evaluate at compile time (`const`) and run inside `view`s and `invariant`s.",
      },
      {
        term: "Fuel Metering (`fuel`)",
        tag: "Before Cell 1.4",
        what: "**Fuel** is a deterministic step counter compiled straight into every Verin program. Each loop iteration and function call spends a small amount of fuel from a finite budget (you can see the exact `fuel` chip in the top-right corner of every cell after you run it).",
        why: "A single accidental infinite loop or runaway AI-generated script can freeze a browser tab, lock up a worker, or burn 100% CPU. Wall-clock timeouts alone are noisy because they depend on machine speed and system load.",
        how: "The compiler automatically inserts lightweight fuel checks into loops (`for`, `while`) and calls, and you can set strict caps with `policy budget(fuel: 50000)` (coming in Chapter 3). When fuel hits `0`, execution halts cleanly instead of hanging the host.",
        wow: "Fuel metering is deterministic across machines and enforced inside the compiled WebAssembly and LLVM native binaries themselves, stopping runaway computation with zero OS containers while still beating 94.7% of upstream libraries in LLVM Native speed.",
      },
    ],
    cells: [
      {
        id: "hello-world",
        title: "1.1 Hello, World (PTY Output)",
        prose: "Welcome to Verin. Even writing to a terminal is an explicit capability (`use pty`). Call `pty.writeln(...)` (or `pty.write(...)` without a trailing newline) to print to the PTY console, and `return` a structured JSON value. Press **Run Cell** (or `Ctrl+Enter`) to compile to WebAssembly and run right in your browser (locally, the exact same file also compiles to a standalone Full-LTO LLVM native binary).",
        tryNext: "Try changing `\"Hello, world!\"` or adding a second `pty.writeln(...)` line, then press `Ctrl+Enter`.",
        source: `/// Your first Verin program: explicit PTY output + structured return.
use pty

pty.writeln("Hello, world!")
return { greeting: "Hello, world!", ready: true }`,
      },
      {
        id: "vars-five-laws",
        title: "1.2 Variables, Types & The 5 Laws",
        prose: "Verin is designed to be compact for humans and AI agents alike. Notice the **5 Laws** in the code below: (1) `:` for types and return types (`score: f64`), (2) `->` ONLY for state transitions (never return types), (3) NO `let` keyword (assign locals directly), (4) `camelCase` identifiers (`passedCheck`), and (5) zero angle brackets (`[T]` for generics later in Chapter 5).",
        tryNext: "Try adding `bonus = 1.5` and computing `finalScore = score + bonus` (remember: no `let`), then return `finalScore`.",
        source: `use pty

name: str = "Verin"
year: int = 2026
score: f64 = 98.5
passedCheck: bool = score >= 90.0

pty.writeln("Language: " + name + " (" + str(year) + ")")
pty.writeln("Score: " + str(score) + ", passed: " + str(passedCheck))

return { name: name, year: year, score: score, passedCheck: passedCheck }`,
      },
      {
        id: "fns-and-pipes",
        title: "1.3 Pure Functions, Helper `fn`s & Data Pipelines (`|`)",
        prose: "Mark calculation helpers with `pure fn` (`double` below) when you want the compiler to enforce zero side effects and zero capability calls, and use regular `fn` (`logJob` below) when a helper uses a capability like `pty`. Pipe data left-to-right with `|`, using `.` for the current item in `where(.ms > 20)`, `sort(-.ms)`, and `take(2)`.",
        tryNext: "Try adding `pty.writeln(\"hi\")` inside `pure fn double` to see the compiler reject the side effect, or change `where(.ms > 20)` to `where(.ms > 5)`.",
        source: `use pty

pure fn double(x: int): int {
  return x * 2
}

fn logJob(j: record) {
  pty.writeln("  - " + j.name + ": " + str(j.ms) + "ms")
}

jobs = [
  { name: "lint",   ms: 12 },
  { name: "build",  ms: 85 },
  { name: "test",   ms: 42 },
  { name: "verify", ms: 19 },
  { name: "bundle", ms: 64 }
]

slow = jobs
  |> where(.ms > 20)
  |> sort(-.ms)
  |> take(2)

pty.writeln("double(21) = " + str(double(21)))
pty.writeln("Slowest 2 jobs:")
for j in slow {
  logJob(j)
}

return { doubled: double(21), slowest: slow }`,
      },
      {
        id: "loops-and-match",
        title: "1.4 Bounded Loops (`for 0..n`) & Pattern `match`",
        prose: "Verin loops (`for i in 0..n` and `while`) are fuel-metered so runaway scripts can never hang a host. Pattern `match` works as an expression with literal arms (`404`), comma-separated multi-pattern arms (`200, 201, 204`), and a wildcard fallback (`_`). Below, `[...summary, item]` uses the **spread operator (`...`)** to build a new list containing every existing element of `summary` followed by the new item.",
        tryNext: "Add a `418 => \"teapot\"` arm in `classify` so `418` stops falling through to `_`.",
        source: `use pty

pure fn classify(code: int): str {
  return match code {
    200, 201, 204 => "ok"
    301, 302      => "redirect"
    404           => "notFound"
    500           => "serverError"
    _             => "other"
  }
}

codes = [200, 302, 404, 500, 418]
summary = []
for i in 0..codes.len {
  c = codes[i]
  label = classify(c)
  pty.writeln("[" + str(i) + "] " + str(c) + " => " + label)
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
    summary: "Zero-dependency, single-source `.verin` modules in `packages/std/` automatically tree-shaken into your binary: strings, paths, globs, encoding, checksums, JSON, CSV, IP/CIDR, and built-in cryptography.",
    concepts: [
      {
        term: "Tree-Shaking & ReDoS-Free Matching",
        tag: "Before Cells 2.1 - 2.3",
        what: "**Tree-shaking** means the compiler inspects your code and includes ONLY the exact standard library functions you actually call, dropping everything else from the compiled binary. **ReDoS** (Regular Expression Denial of Service) is a classic bug where a crafted input string makes a backtracking regex engine freeze for minutes or hours.",
        why: "Importing a huge standard library or dozens of tiny npm packages bloats binaries and exposes you to supply-chain attacks. Meanwhile, naive wildcard or regex matchers can be frozen by a single malicious filename or header.",
        how: "Just call `path.norm(...)`, `glob.match(...)`, `encoding.base64Encode(...)`, `data.csv(...)`, `crypto.sha256(...)`, or `ip.cidr.has(...)` with zero `npm install`. Verin auto-links only the needed functions from pure `.verin` sources in `packages/std/`, and `glob.match` uses a linear-time automaton that never backtracks exponentially.",
        wow: "You get batteries-included CSV, JSON, Hex/Base64, CRC32/xxHash, CIDR IP networking, and full SIMD cryptography (SHA-256, BLAKE3, AES-256-GCM, Ed25519) with zero third-party packages while keeping typical `.wasm` outputs around 8 KB and standalone Full-LTO LLVM native binaries around 65 KB.",
      },
    ],
    cells: [
      {
        id: "std-str-path-glob",
        title: "2.1 Strings, Paths & ReDoS-Free Globs",
        prose: "Standard library calls (`str.trim`, `path.join`, `path.norm`, `path.dir`, `path.base`, `path.ext`, and `glob.match`) link directly from `packages/std/*.verin` with zero external dependencies. `glob.match` runs a bit-parallel NFA that is immune to regex backtracking (ReDoS).",
        tryNext: "Try changing the glob pattern to `\"/srv/**/*.ts\"` (returns `false`) or `\"/srv/**/*.verin\"` (returns `true`).",
        source: `use pty

raw = "  /srv//app/../app/config  "
joined = path.join(str.trim(raw), "prod.verin")
clean = path.norm(joined)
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
        title: "2.2 Hex, Base64, CRC32, xxHash, JSON & CSV",
        prose: "Encode and decode Base64/Hex (`encoding.base64Encode`, `encoding.base64Decode`, `encoding.hexEncode`), compute `bytes.crc32` and `bytes.xxhash32` checksums, and parse CSV (`data.csv`) or JSON (`json.decode`) with zero third-party packages.",
        tryNext: "Add a third CSV row like `\\nrust,310,true` to `csvText` and inspect the decoded list of records.",
        source: `use pty

msg = "Verin 0.9"
b64 = encoding.base64Encode(msg)
roundtrip = encoding.base64Decode(b64).str()
hex = encoding.hexEncode(msg)
crc = bytes.crc32(msg)
xxh = bytes.xxhash32(msg)

csvText = "lang,sloc,safe\\nverin,114,true\\ngo,266,false"
rows = data.csv(csvText)
parsed = json.decode("{\\"ok\\":true,\\"version\\":9}")

pty.writeln("Base64: " + b64 + " -> decoded: " + roundtrip)
pty.writeln("Hex:    " + hex)
pty.writeln("CRC32:  " + str(crc) + " | xxHash32: " + str(xxh))
pty.writeln("CSV rows: " + str(rows.len))

return { b64: b64, roundtrip: roundtrip, hex: hex, crc: crc, xxh: xxh, rows: rows, parsed: parsed }`,
      },
      {
        id: "std-crypto-ip",
        title: "2.3 Built-In Pure-Verin Crypto & IP/CIDR",
        prose: "Verin ships pure-Verin SIMD implementations of SHA-256, SHA-512, BLAKE3, HMAC, AES-256-GCM, ChaCha20-Poly1305, X25519, Ed25519, and CIDR network matching. Below we hash a message with `crypto.sha256` and `crypto.blake3`, and check subnet membership with `ip.cidr.has` and `ip.is.loopback`.",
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
    summary: "Build safe CLI utilities and AI agent scripts with typed `input` parameters, capability manifests (`use fs`), monotonic `policy` budgets, `try` error handling, and inline `test` blocks.",
    concepts: [
      {
        term: "Docopt CLI Grammars (`grammar Name : docopt`)",
        tag: "Before Cell 3.2",
        what: "**Docopt** turns standard Unix `--help` text (`Usage:` + `Options:` + `Arguments:`) directly into a typed CLI parser. Just like `grammar Name : ebnf` parses text logs, `grammar Name : docopt` parses command-line arguments.",
        why: "In most languages, you define flags in code AND maintain a separate `--help` string, so documentation drifts out of sync and flag name typos only fail at runtime.",
        how: "Write `grammar AuditCli : docopt <<<docopt ... docopt>>>` using standard POSIX syntax (`-p <glob>, --pattern=<glob>`, `<n: int>`, `[default: 100]`, `[<dir>]`) and pipe arguments straight through `os.args() |> parse(AuditCli)`.",
        wow: "Zero new keywords and zero drift: the help screen literally IS the parser spec. At compile time, Verin validates your Docopt block AND catches typos like `cmd.flags.pattrn`, `cmd.named.dirr`, or `match cmd.sub { \"scna\" => ... }` before a single instruction runs, while `verin doc` generates a full CLI reference automatically.",
      },
      {
        term: "Monotonic `policy` & Capability Attenuation",
        tag: "Before Cell 3.3",
        what: "**Monotonic** means moving strictly in one direction without ever reversing (like a one-way ratchet). **Attenuation** means shrinking permissions before handing them to a sub-task (for example, turning full `use fs` into read-only `caps(fs: \"ro\")` with a 50,000-fuel budget). Put together: an inner block inside `under` can lower fuel from `50000` to `10000` or drop `fs` completely, but can NEVER raise fuel to `100000` or switch `fs` back to read-write.",
        why: "In most languages, once a process has write access to disk or unlimited CPU, any helper or plugin it calls inherits that same full power, and a nested block could override a software check.",
        how: "Define a named rule with `policy safeScan = budget(fuel: 50000, calls: 100, time: 2s), caps(fs: \"ro\")` and wrap the untrusted or scoped work inside `under safeScan { ... }`.",
        wow: "The compiler and WASM runtime enforce `policy` boundaries structurally, not via LLM prompts or comments. Even if code inside `under safeScan` tries to add a wider `under` block or call `fs.write(...)`, it is blocked automatically.",
      },
      {
        term: "Inline `test` Blocks (Built-In Testing)",
        tag: "Before Cell 3.4",
        what: "A `test \"description\" { ... }` block lives right inside your `.verin` source file next to the functions it verifies. Each test compiles your real module (running in WebAssembly here in the browser, with identical semantics on LLVM native binaries locally), runs it (`run = start`), and checks expectations with `assert`.",
        why: "Setting up external test runners, config files, mocks, and separate test directories slows down small scripts and lets code and tests drift apart. Built-in tests travel with every file and run identically everywhere.",
        how: "Write `test \"name\" { run = start; assert run.output.valid == 9000; assert run.checkPort(...) == 443 }`. Inside a test, `run.output` reads the script's returned value, and any `view` declared in the file can be called directly on `run` to test helper functions on custom inputs.",
        wow: "Run `verin test file.verin` with zero npm packages or Jest/pytest configuration. Tests execute against the real compiled binary (and in later chapters can advance virtual timers like `after 24h` in 0 ms and mock shell/HTTP capabilities deterministically).",
      },
    ],
    cells: [
      {
        id: "cli-inputs-fs",
        title: "3.1 Typed `input` Args & Sandboxed `fs`",
        prose: "Declare typed CLI / host parameters with `input` (with optional defaults). On the command line, each `input` maps directly to `--input name=value`, for example: `verin run audit.verin --input pattern=\"lib/**/*.ts\" --input minLines=50` (omitted flags use the declared default, and type mismatches fail before execution). Capabilities like `use fs` are baked into the compiled `.wasm` or LLVM native binary manifest so the host inspects every requested permission before the first instruction runs.",
        tryNext: "Change `minLines` from `100` to `20` and re-run to inspect more files from the virtual repo.",
        source: `use fs, pty

input pattern: str = "src/**/*.ts"
input minLines: int = 100

files = fs.glob(pattern)
  |> map(fs.read(.))
  |> where(.lines >= minLines)
  |> select("path", "lines", "bytes")
  |> sort(-.lines)
  |> take(5)

pty.writeln("Matched " + str(files.len) + " files (>= " + str(minLines) + " lines):")
for f in files {
  pty.writeln("  " + f.path + " (" + str(f.lines) + " lines)")
}

return files`,
      },
      {
        id: "cli-argv-parse",
        title: "3.2 Full CLI Specs (`grammar : docopt` + `os.args() |> parse`)",
        prose: "For full POSIX CLIs (subcommands, short/long flags, typed values `<n: int>`, defaults, positionals, `--` passthrough, and verbatim `--help`), declare `grammar AuditCli : docopt <<<docopt ... docopt>>>` and pipe `os.args() |> parse(AuditCli)`. From the terminal, pass arguments with `verin run audit.verin -- scan -v --min=50 packages` or directly to a compiled native binary (`./audit scan -v ...`).",
        tryNext: "Try changing `cmd.flags.pattern` to `cmd.flags.pattrn` (a typo) to watch the compiler catch it statically, or change `argv` to `[\"--help\"]` to print the verbatim Docopt help screen.",
        source: `use os, pty

grammar AuditCli : docopt <<<docopt
Scan source files by line count.

Usage:
  audit scan [-v] [-p <glob>] [--min=<n>] [<dir>]
  audit stats [-v] [<dir>]
  audit (-h | --help)

Options:
  -p <glob>, --pattern=<glob>  Glob pattern [default: src/**/*.ts]
  -m <n: int>, --min=<n: int>  Minimum lines [default: 100]
  -v, --verbose                Verbose output
  -h, --help                   Show this help message

Arguments:
  <dir>  Root directory [default: .]
docopt>>>

// In CLI / native binaries, os.args() holds real argv; fallback lets this cell run in-browser:
rawArgs = os.args()
argv = rawArgs.len > 0 ? rawArgs : ["scan", "-v", "-p", "lib/**/*.verin", "--min=50", "packages"]

cmd = argv |> parse(AuditCli)
if cmd.help {
  pty.writeln(cmd.helpText)
  return { help: true }
}
if !cmd.ok {
  pty.writeln("error: " + cmd.error)
  return { ok: false, error: cmd.error }
}

action = match cmd.sub {
  "scan"  => "Scanning " + cmd.named.dir + " for " + cmd.flags.pattern + " (>= " + str(cmd.flags.min) + " lines)"
  "stats" => "Showing summary stats for " + cmd.named.dir
  _       => "No subcommand (pass scan or stats)"
}
pty.writeln(action + " [verbose=" + str(cmd.flags.verbose) + "]")
return { sub: cmd.sub, flags: cmd.flags, dir: cmd.named.dir }`,
      },
      {
        id: "cli-policy-budget",
        title: "3.3 Monotonic `policy` Budgets & `under`",
        prose: "Attach hard resource limits (`fuel`, `calls`, `time`) and capability attenuation (`caps(fs: \"ro\")`) with `policy` + `under`. Policies are strictly **monotonic** (one-way only): if an outer scope grants `fuel: 50000` and read-only `fs`, an inner `under` block can tighten fuel down to `10000`, but can never raise it back up or re-enable writes.",
        tryNext: "Try adding `fs.write(\"hack.txt\", \"nope\")` inside `under safeScan { ... }` to watch the WASM sandbox block the write.",
        source: `use fs, pty

policy safeScan = budget(fuel: 50000, calls: 100, time: 2s), caps(fs: "ro")

report = under safeScan {
  fs.glob("src/**/*.ts")
    |> map(fs.read(.))
    |> select("path", "lines")
    |> sort(-.lines)
    |> take(3)
}

pty.writeln("Read-only audit succeeded under strict fuel + fs:ro policy.")
for r in report {
  pty.writeln("  " + r.path + ": " + str(r.lines) + " lines")
}

return { policy: "safeScan (fs:ro)", top3: report }`,
      },
      {
        id: "cli-try-test",
        title: "3.4 `try` Error Handling & Inline `test` Blocks",
        prose: "Wrap fallible expressions with `try` (returns the value on success or `null` on error, pairing cleanly with `??` fallback defaults). Declare a pure read-only `view` (`view checkPort(...)`) so inline `test \"...\" { ... }` blocks can assert both the script's `run.output` and edge-case inputs directly against the compiled module (`.wasm` here, matching LLVM native builds locally). Click **Run Tests** below to execute the test block.",
        tryNext: "Add `assert run.checkPort(\"not-json\") == 8080` inside the `test` block and click **Run Tests**.",
        runTests: true,
        source: `use pty

pure fn extractPort(rawJson: str): int {
  cfg = try json.decode(rawJson)
  if cfg == null { return 8080 }
  return cfg.port ?? 8080
}

view checkPort(rawJson: str): int = extractPort(rawJson)

p1 = extractPort("{\\"port\\":9000}")
p2 = extractPort("{broken json")
pty.writeln("Valid JSON port:   " + str(p1))
pty.writeln("Broken JSON port:  " + str(p2) + " (recovered via try + fallback)")

test "extractPort decodes JSON or falls back safely via try" {
  run = start
  assert run.output.valid == 9000
  assert run.output.fallback == 8080
  assert run.checkPort("{\\"port\\":443}") == 443
  assert run.checkPort("{\\"host\\":\\"localhost\\"}") == 8080
  assert run.checkPort("{invalid") == 8080
}

return { valid: p1, fallback: p2 }`,
      },
    ],
  },
  {
    id: "protocols-parsers",
    num: 4,
    title: "Protocols, Binary Frames & Parsers",
    badge: "Protocols",
    summary: "Replace brittle bit-twiddling and regex spaghetti with declarative `frame` binary wire codecs, `grammar` parsers, and exhaustive `accept` protocol contracts.",
    concepts: [
      {
        term: "EBNF & ABNF (Formal Grammars)",
        tag: "Before Cell 4.2",
        what: "A formal grammar is a readable blueprint for structured text. EBNF (Extended Backus-Naur Form) and ABNF (Augmented Backus-Naur Form, the standard notation used in Internet RFCs like HTTP, DNS, and JSON) describe a format as small, named building blocks instead of one cryptic line of punctuation.",
        why: "Regular expressions become unreadable and fragile the moment a text format has multiple named fields, optional pieces, or alternatives. Writing a parser by hand with string slicing is tedious and full of off-by-one bugs.",
        how: "You write short named rules (`line = ts \" [\" level \"] \" msg`), list alternatives with `|` (or `/` in ABNF), repeat patterns with `+` or `*`, and match character ranges like `[0-9]+`. Each named sub-rule becomes a typed field in the parsed result.",
        wow: "Most languages require external parser-generator tools (like ANTLR or Yacc), extra build steps, or tangled regex capture groups. In Verin, `grammar Name : ebnf` and `: abnf` are native syntax compiled straight into fast WASM and native code, piping directly into `|> lines |> parse(LogLine) |> tally(.level)`.",
      },
      {
        term: "Quick Intro: `state`, `on` Events & `->`",
        tag: "Before Cell 4.3 (Full Deep-Dive in Ch 6)",
        what: "A network handshake moves through distinct steps in order (first wait for `hello`, then wait for `auth`, then become `active`, then `closed`). In Verin, each step is a named `state` block, and `-> nextState` moves the program to the next step when a matching `on event(...)` message arrives.",
        why: "Without explicit states, protocol code turns into fragile `if (gotHello && !authed && !closed)` flag checks where out-of-order packets easily slip through.",
        how: "Top-level `var` holds state that survives between events. Each `state name { ... }` lists `on event(args) { ... } -> nextState` handlers (and `on _` catches any unexpected event). Execution starts in the first `state`, pauses waiting for events, and ends when it reaches a `final state`.",
        wow: "When you combine `state` blocks with `accept` declarations in Cell 4.3, the compiler statically checks that every non-final state handles every accepted message. Chapter 6 builds on this same syntax to add JSON crash durability, timers, formal proofs, and atomic rollback.",
      },
    ],
    cells: [
      {
        id: "binary-frame",
        title: "4.1 Zero-Copy Binary `frame` Codecs",
        prose: "Declare network packet headers with `frame` using explicit wire byte order (`u16be`, `u8`, `u32be`). Why `u16be` instead of plain `u16`? Plain `u16` is an in-memory unsigned 16-bit integer whose byte order depends on the CPU (most CPUs store the least-significant byte first). On the wire, protocols must agree on byte order: `u16be` / `u32be` means **big-endian** (most-significant byte first, standard network byte order, so `0x564E` always encodes as `56 4E`; use `u16le` / `u32le` for little-endian). Verin synthesizes both `frame.encode` and `frame.decode` from one schema (and `verin doc` generates RFC-style ASCII wire diagrams).",
        tryNext: "Change `flags` or `streamId` in `pkt` and watch the encoded hex bytes and decoded fields update immediately.",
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
        prose: "Define structured EBNF or ABNF parsers directly with `grammar Name : ebnf <<<ebnf ... ebnf>>>` and pipe multi-line text straight through `|> lines |> parse(LogLine) |> tally(.level)` with zero regex spaghetti.",
        tryNext: "Add another `[ERROR]` or `[WARN]` line inside `<<<log ... log>>>` and watch the live tally update.",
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

parsed = raw |> lines |> parse(LogLine)
counts = parsed |> tally(.level)

pty.writeln("Parsed " + str(parsed.len) + " structured log lines:")
for c in counts {
  pty.writeln("  " + c.key + ": " + str(c.n))
}

return { first: parsed[0], counts: counts }`,
      },
      {
        id: "protocol-contract",
        title: "4.3 Exhaustive Protocol Contracts (`accept` + `when`)",
        prose: "Declare accepted messages with `accept` to enforce an exhaustive protocol: every non-final state must handle every accepted event (or explicitly catch `on _`), preventing silently dropped messages. Guards like `when token.len >= 4` validate payloads before transitioning.",
        tryNext: "Run the cell, then use the interactive event inputs below to send **hello**, then **auth** (try a short 2-char token vs a 4+ char token), then **close**.",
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
    pty.writeln("[handshake] Authenticated " + peer + ".")
  } -> active
  on close -> closed
  on _ {
    pty.writeln("[handshake] Rejected: expected auth(token) with len >= 4")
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
    summary: "Encapsulate data and methods with Light-OOP (`object`, `readonly`/`private`, `var self`), model variants with payload-bearing `enum`s and exhaustive `match`, and write zero-cost bracket-free generics `[T]`.",
    concepts: [
      {
        term: "Mutations & Explicit `var self`",
        tag: "Before Cell 5.1",
        what: "A **mutation** means changing a value or field in place after it was created (for example, adding `$50` to an account's `balance` rather than creating a brand-new account). A method that only inspects data without changing anything is read-only (non-mutating).",
        why: "Silent, unexpected mutations are one of the most common sources of bugs: you pass data into a helper expecting it to only read fields, and it quietly modifies state underneath you.",
        how: "In Verin, function parameters and `self` are read-only by default. To allow a method to modify fields on an `object`, opt in explicitly with `var self` (`fn deposit(var self, amount: int)`). Read-only methods take plain `self`, and `pure fn` guarantees zero side effects.",
        wow: "You can tell from the method signature alone whether a call can mutate your data, without reading its body and without fighting borrow-checker lifetime annotations. Pair `var self` with `readonly` and `private` fields, and the compiler blocks unauthorized mutations before the program runs.",
      },
      {
        term: "Algebraic Data Types (Payload `enum`s / Sum Types)",
        tag: "Before Cell 5.2",
        what: "The name comes from simple **algebra** (`*` and `+`): an `object`/`struct` is a **product type** (fields exist together as A **AND** B, multiplying possibilities), while a payload `enum` is a **sum type** (a value is **EITHER** case A **OR** case B **OR** case C, adding the possibilities together, never two at once). For example, a `Payment` is strictly one of `Pending`, `Approved(txId, cents)`, or `Declined(reason, retryable)`.",
        why: "Without payload enums, code often stuffs every case into one flat object full of optional fields (`{ status, txId?, cents?, reason?, retryable? }`), making illegal combinations easy to build and new cases easy to forget in `if`/`else` chains.",
        how: "Declare `enum Payment { Pending, Approved(txId: str, cents: int), Declined(reason: str, retryable: bool) }`, construct values with `Payment.Approved(...)`, and branch cleanly with `match` using `.Variant(...)` shorthand.",
        wow: "The compiler enforces **exhaustive `match`**: if you add a new variant like `Refunded(txId: str)` later, every `match` that forgets `.Refunded` fails at compile time. Payload enums compile to compact tagged memory with zero class hierarchies.",
      },
      {
        term: "Generics `[T]` & Compile-Time Const Sizes",
        tag: "Before Cell 5.3",
        what: "**Generics** let you write one reusable type or function parameterized by a placeholder type `T` (such as `Option[int]`, `Option[str]`, or `Matrix[f32, 4, 4]`), instead of duplicating `IntOption`, `StrOption`, and `Matrix2x2` by hand.",
        why: "Copy-pasting type-specific code multiplies bugs, while falling back to untyped dynamic objects loses compile-time type checking and adds runtime boxing overhead.",
        how: "Place type parameters in square brackets `[T]` (and optional compile-time `const` sizes like `[T, rows: int, cols: int]`). Calling `unwrapOr(Option[int].Some(42), 0)` automatically infers `T = int` and verifies the fallback type matches.",
        wow: "Verin uses clean `[T]` syntax (never `<T>` angle brackets) and **monomorphizes** generics at compile time into specialized, flat machine code for every concrete type and fixed `T[rows * cols]` array size, with zero runtime boxing or virtual dispatch.",
      },
    ],
    cells: [
      {
        id: "light-oop-interface",
        title: "5.1 Encapsulated `object`s (`readonly`, `private`, `var self`)",
        prose: "Verin's Light-OOP gives you clean value-type encapsulation with zero class hierarchies or vtable overhead. Declare `object` (synonym for `struct`) with `readonly` / `private` fields, `var self` for mutating methods, and `///` doc comments. After running, click the **Interface (--interface)** tab to inspect what `verin doc --interface` extracts.",
        tryNext: "Try adding a `withdraw(var self, amount: int): bool` method on `Account` (or try mutating `acc.balance = 999` inside `demo()` to see the `private` check block it).",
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
        prose: "Algebraic data types (sum types) attach typed fields to `enum` variants (`Approved(txId: str, cents: int)`) and enforce compile-time exhaustiveness in `match` using `.Variant(...)` shorthand.",
        tryNext: "Try deleting the `.Pending` arm from `describe`: the compiler immediately catches the missing variant.",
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
        prose: "Verin uses `[T]` (never `<T>`) for monomorphized zero-cost generics: generic `enum Option[T]`, generic `fn unwrapOr[T]` with automatic type inference, and compile-time `const` size parameters on `object Matrix[T, rows: int, cols: int]` with fixed `T[rows * cols]` storage.",
        tryNext: "Try adding `msg = unwrapOr(Option[str].Some(\"hello\"), \"default\")` or changing `Matrix` to `3x3`.",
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
    summary: "Model long-running workflows with explicit states, durable `var`s, live `view`s, timers, built-in BFS model checking with Lean 4 / TLA+ / Z3 export, atomic `transact` + `unwind` rollback, and full Harel / W3C SCXML compound statecharts.",
    concepts: [
      {
        term: "State Machines (Statecharts)",
        tag: "Before Cells 6.1 - 6.5",
        what: "A state machine models a process as a fixed set of named modes (states such as `draft`, `inReview`, `published`, or `review`, `deploying`, `live`, `aborted`) plus explicit rules for which events move it from one state to another (`->`). Think of a traffic light or an order lifecycle: it can only be in one valid mode at a time.",
        why: "Typical software tracks lifecycle state with scattered booleans (`isPaid && !isCancelled && isApproved && !isExpired`). Five booleans create 32 combinations, most of which are impossible edge cases that turn into production bugs. Explicit states make illegal combinations unrepresentable.",
        how: "You declare durable `var` fields, write `state name { ... }` blocks, attach `on event(...) { ... } -> nextState` transitions, and add timers like `after 24h -> expired`. Between events, the machine simply waits.",
        wow: "Because states and transitions are built into Verin itself, you get three capabilities at once: (1) pause-and-resume JSON durability across crashes and restarts, (2) a built-in model checker that exhaustively checks every reachable state against your `invariant` and `eventually` rules (and exports TLA+, Lean 4, and Z3 proofs), and (3) instant virtual-clock testing so `after 24h` runs in under a millisecond.",
      },
      {
        term: "Invariants & Liveness (`invariant` / `eventually`)",
        tag: "Before Cells 6.2 & 6.3",
        what: "An **invariant** is a safety rule that must stay `true` at EVERY point in a program's lifetime, no matter what sequence of events arrives (for example, `invariant totalCents >= 0`, or `invariant !(inState(deploying) && !approved)` meaning never deploy without approval). A **liveness** rule (`eventually ...`) states that the workflow can always reach a valid end state instead of getting stuck forever.",
        why: "Unit tests only check the specific happy paths and edge cases you remembered to script. Rare production failures happen in unexpected event sequences (reject, retry, timeout, double-approve) that no individual test covered.",
        how: "Write `invariant <condition>` and `eventually <condition>` directly in your `.verin` file. Verin checks invariants on every state transition at runtime and feeds them to its built-in breadth-first model checker (`verin verify`), which explores reachable combinations of states, events, and timers automatically.",
        wow: "If ANY sequence of events can break your invariant, `verin verify` stops and hands you the **exact shortest failing event trace** before you ship. For unbounded proofs, Verin exports the exact same file directly to **TLA+**, **Lean 4**, and **Z3 SMT-LIB2** with one click.",
      },
      {
        term: "Atomic `transact` & LIFO `unwind` Rollback",
        tag: "Before Cell 6.4",
        what: "An **atomic transaction** (`transact { ... }`) is an all-or-nothing block: either every step succeeds and commits together, or if anything fails, all durable `var` changes snap back as if the block never ran. **LIFO** (Last-In, First-Out) means cleanup hooks (`unwind { ... }`) run in reverse order, just like unwinding a stack of plates.",
        why: "Multi-step workflows routinely fail halfway through (step 1 reserves inventory, step 2 places a card hold, step 3 fails). Forgetting one cleanup branch in nested `try`/`catch` blocks leaves corrupted state and leaked holds in production.",
        how: "Wrap multi-step updates in `transact { ... }`. Right next to each external action, register its undo step with `unwind { ... }`. If `rollback` runs (or an error propagates), Verin restores every durable `var` automatically and executes each registered `unwind` block in reverse order.",
        wow: "Cleanup stays right next to the action it undoes instead of scattered across distant `catch` blocks, and durable statechart variables roll back in O(1) via copy-on-write with zero manual bookkeeping.",
      },
      {
        term: "Compound Statecharts (Harel Statecharts & W3C SCXML)",
        tag: "Before Cell 6.5",
        what: "A flat state machine can only be in one plain state at a time. A **compound (hierarchical) statechart** (invented by David Harel and standardized by the W3C as **SCXML**) lets you nest child states inside parent states (`state pipeline { initial state build ... state verify ... }`), inherit shared parent transitions, and remember where a sub-workflow left off using `history` or `deepHistory`.",
        why: "Flat state machines hit state explosion fast: if six active sub-states can all be paused or cancelled on error, you have to duplicate `on pause` and `on err.*` in every single state. Nesting puts shared handlers in ONE parent block and runs outer-to-inner `entry` and inner-to-outer `exit` cleanup automatically.",
        how: "Nest child `state` blocks inside a parent `state`, mark the starting child with `initial state`, add `history -> defaultChild` and transition back with `-> parent.history`, fire internal FIFO events with `raise`, match error families with `on err.*`, and bubble compound completion with `final state` -> parent `on done`.",
        wow: "Verin implements **full Harel Statechart and W3C SCXML semantics** (LCA exit/entry order, shallow and deep history, `always` microsteps, internal `raise` queues, `parallel` regions, and compound `final` cascades) statically across WebAssembly AND LLVM Native, passing **100% of ported W3C SCXML conformance tests** (plus 1,000+ differential fuzzed transitions against an SCXML Appendix D reference oracle).",
      },
    ],
    cells: [
      {
        id: "statechart-basics",
        title: "6.1 States, Events & `->` Transitions",
        prose: "When a workflow pauses for humans, webhooks, or timers, declare explicit `state` blocks, `entry` hooks, `on` event handlers, and `->` transitions. Run the cell and use the interactive event controls below to step the state machine live.",
        tryNext: "Click **submit**, then type a reviewer name and click **approve** (or **reject** to bounce back to `draft`).",
        source: `use pty

var reviewer = "none"

state draft {
  entry { pty.writeln("[state] Draft ready for submission.") }
  on submit {
    pty.writeln("[event] Submitted for review.")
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
  entry { pty.writeln("[done] Published. Approved by " + reviewer) }
}`,
      },
      {
        id: "durable-views-timers",
        title: "6.2 Durable `var`s, Live `view`s & Virtual Timers",
        prose: "Top-level `var` declarations are durable workflow state persisted in JSON snapshots. Expose pure read-only `view` queries (`count`, `dollars`) and declarative `after 24h` timers. Click **Open in Playground** to also inspect the JSON Durability Snapshot and simulate a crash & restore.",
        tryNext: "Send **addItem** a couple of times (edit the label & cents), watch the live `count` and `dollars` views update, then click **checkout** or **+24h**.",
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
        prose: "Declare safety (`invariant`) and liveness (`eventually`) rules directly in source. Click **Verify Proof** to run Verin's built-in BFS model checker on the compiled `.wasm` binary (proving properties that hold identically for standalone LLVM native binaries) AND inspect the generated **TLA+**, **Lean 4**, and **Z3 SMT-LIB2** specs in the **Formal Proofs** tab.",
        tryNext: "Delete `approved = true` inside `on approve` and click **Verify Proof**: watch the model checker immediately find a counterexample violating the safety invariant.",
        verify: true,
        showFormal: true,
        source: `use pty

var approved = false

invariant !(inState(deploying) && !approved)
eventually inState(live) || inState(aborted)

state review {
  on approve {
    approved = true
    pty.writeln("Approved. Transitioning to deploy.")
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
        prose: "Inside `transact { ... }`, mutations to durable `var`s commit atomically: when `rollback` executes, all durable variables (`stock`, `charged`) snap back to their pre-transaction values and `unwind { ... }` hooks run in reverse (LIFO) order.",
        tryNext: "Change `cardFails = true` to `cardFails = false` and re-run to watch the transaction commit (`stock=9, charged=49`) with zero unwinds.",
        source: `use pty

var stock = 10
var charged = 0

state checkout {
  entry {
    cardFails = true
    res = transact {
      stock -= 1
      pty.writeln("1. Reserved 1 unit (stock=" + str(stock) + ")")
      unwind { pty.writeln("   [unwind] Released warehouse reservation.") }

      charged += 49
      pty.writeln("2. Attempting card charge ($49)...")
      unwind { pty.writeln("   [unwind] Voided pending card hold.") }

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
      {
        id: "scxml-compound-history",
        title: "6.5 Compound Statecharts (Harel / W3C SCXML + `history`)",
        prose: "Verin supports **full Harel Statechart / W3C SCXML semantics** and passes **100% of ported W3C SCXML conformance tests** across both WebAssembly and LLVM Native. Below, `state pipeline` nests `build`, `verify`, and `releaseOk`, shares `on pause` and `on err.*` on the parent, uses internal `raise complete`, cascades compound `final state releaseOk` into parent `on done -> shipped`, and restores the exact active child via `pipeline.history`.",
        tryNext: "Click **next** to enter `pipeline.verify`, then click **pause**, then click **resume**: watch `pipeline.history` jump straight back into `pipeline.verify` instead of restarting `build`. Then click **pass** (or try **err.timeout**).",
        source: `use pty

var stepCount = 0

state pipeline {
  entry { pty.writeln("[enter] pipeline") }
  exit  { pty.writeln("[exit]  pipeline (saving history)") }

  history -> build

  initial state build {
    entry { pty.writeln("  [enter] pipeline.build") }
    on next {
      stepCount += 1
      pty.writeln("  Build ok -> moving to verify")
    } -> verify
  }

  state verify {
    entry { pty.writeln("  [enter] pipeline.verify") }
    on pass {
      stepCount += 1
      pty.writeln("  Tests passed -> raising internal complete")
      raise complete
    }
    on complete -> releaseOk
  }

  final state releaseOk {
    entry { pty.writeln("  [done] pipeline.releaseOk") }
  }

  // Shared parent handlers inherited by ALL nested child states:
  on pause { pty.writeln("[parent] Pausing pipeline") } -> paused
  on err.* { pty.writeln("[parent] Caught error wildcard") } -> failed
  on done -> shipped
}

state paused {
  entry { pty.writeln("[state] Paused (click resume to restore via history)") }
  on resume -> pipeline.history
}

final state shipped {
  entry { pty.writeln("[final] Shipped after " + str(stepCount) + " steps.") }
}

final state failed {
  entry { pty.writeln("[final] Pipeline failed.") }
}`,
      },
    ],
  },
  {
    id: "actors-flows-concurrency",
    num: 7,
    title: "Actors, Flows & Race-Free Concurrency",
    badge: "Concurrency",
    summary: "Compose isolated machines into `flow` pipelines with `==>` channels and `place { ... }` hardware placement, deterministic `priority { ... }` handlers, and data-race-free `parallel for` loops.",
    concepts: [
      {
        term: "Actors (Isolated Machines)",
        tag: "Before Cell 7.1",
        what: "An actor is an independent, self-contained component that owns its own private state and talks to other components ONLY by sending and receiving messages (`emit` / `on`). No external code can reach in and overwrite its variables.",
        why: "When different parts of a program share and mutate the same memory, a bug in one piece silently corrupts another. Actors give you clean isolation like separate microservices, but running inside a single fast binary.",
        how: "You define reusable blueprints with `machine Name { ... }`. Each instance handles one incoming message at a time in deterministic order and emits outgoing events (`emit out(payload)`) when its step finishes.",
        wow: "Every Verin actor is also a formally verifiable state machine. Better yet, when an actor passes a local buffer to `emit out(buf)` and never uses `buf` again, the compiler proves ownership transfer statically and hands off the pointer with zero copies.",
      },
      {
        term: "Flows (Flow-Based Programming)",
        tag: "Before Cell 7.1",
        what: "A flow is a declarative wiring diagram (`A ==> B ==> C`) that links independent actors into a data pipeline. Each stage focuses solely on transforming its inputs and emitting outputs, without hard-coding who sits upstream or downstream.",
        why: "Nested callbacks and tangled function calls hide how data actually moves through an application. Flows separate what each stage computes (`machine`) from how stages connect (`flow`) and which hardware runs them (`place`).",
        how: "Inside `flow Pipeline { ... }`, you instantiate machines (`A = StageA()`), connect channels with `A ==> B ==> C`, and assign execution targets with `place { A -> cpu(0); B -> pool(4); C -> gpu(0) }`.",
        wow: "One `flow` declaration runs live, automatically generates a Mermaid architecture diagram, and lets you move a stage from a single CPU core to a worker pool or GPU just by editing the `place` block without rewriting the stage logic.",
      },
      {
        term: "Concurrency Without Threads or Mutexes",
        tag: "Before Cells 7.2 & 7.3",
        what: "Concurrency means doing multiple tasks across multiple CPU cores at the same time. Traditional languages make you manually spawn OS threads and guard shared data with locks (mutexes). Verin eliminates raw threads and locks completely.",
        why: "Shared-memory locks are one of the hardest sources of bugs in software: miss one lock and you get random data corruption (a data race); take two locks in the wrong order and the program freezes forever (a deadlock).",
        how: "Verin gives you two safe, structured tools instead: (1) message-passing actors with `priority { ... }` for deterministic top-to-bottom event selection, and (2) `parallel for i in 0..n` for splitting array loops across all CPU cores.",
        wow: "For every `parallel for`, Verin mathematically checks at compile time that each loop iteration writes only to its own disjoint slot (`out[i]`) and never mutates outer variables. Try writing `total += out[i]` inside the loop and the compiler blocks the data race before a single instruction runs, giving you full multicore speed with zero locks and zero deadlocks.",
      },
    ],
    cells: [
      {
        id: "flow-place",
        title: "7.1 Multi-Machine `flow` Pipelines & `place { ... }`",
        prose: "Wire independent `machine` actors together with `A ==> B ==> C` (with automatic zero-copy ownership transfer on dead local buffers) and declare hardware placement with `place { A -> cpu(0); B -> pool(4); C -> gpu(0) }`. Run the cell to send `start(5)` into `A` and inspect the **Flow Diagram (Mermaid)** tab.",
        tryNext: "Change `B -> pool(4)` to `B -> pool(8)` or change `doubled = v * 2` in `StageB` to `v * 3` and re-run.",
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
  A ==> B ==> C
  place {
    A -> cpu(0)
    B -> pool(4)
    C -> gpu(0)
  }
}`,
      },
      {
        id: "priority-select",
        title: "7.2 Deterministic `priority { ... }` Selection",
        prose: "Inside a `priority { ... }` block, Verin guarantees strict top-to-bottom deterministic selection across all 3 runtimes AND emits `~(higher_guard)` exclusion clauses in TLA+ formal specs (check the **Formal Proofs** tab).",
        tryNext: "Run the cell, then type `12` (URGENT), re-run and type `6` (HIGH), or type `1` (NORMAL) into the `level` box and click **alert**.",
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
        id: "parallel-for-disjoint",
        title: "7.3 Data-Race-Free `parallel for` (Disjointness Proof)",
        prose: "`parallel for i in 0..n` proves at compile time that every iteration writes to disjoint buffer slots (`out[i]`, `out[i + C]`, or `out[i * K + off]`) and mutates zero outer scalars. On LLVM Native it lowers directly to multithreaded `@verin_pool_par_for` static chunking.",
        tryNext: "Try adding `total += out[i]` INSIDE the `parallel for` loop: watch the compiler immediately reject the outer-variable data race before a single instruction runs.",
        source: `use pty

fn saxpy(n: int): f64 {
  xs = f64[n]
  ys = f64[n]
  out = f64[n]
  for i in 0..n {
    xs[i] = i * 1.5
    ys[i] = 1.0
  }
  total = 0.0
  parallel for i in 0..n {
    out[i] = 2.0 * xs[i] + ys[i]
  }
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
    summary: "Write one portable Verin source and get portable SIMD (`f32x4`), `comptime` `.rodata` tables, formally verified `kernel fn` GPU shaders (WebGPU WGSL + LLVM NVPTX/AMDGPU), kernel fusion, and `linalg.*` tensors.",
    concepts: [
      {
        term: "SIMD (Single Instruction, Multiple Data)",
        tag: "Before Cell 8.1",
        what: "Modern CPUs contain wide vector registers that can add, multiply, or compare 4, 8, or 16 numbers in ONE single hardware instruction instead of looping through them one at a time. Picture a 4-lane highway carrying 4 cars side by side instead of a single-lane road.",
        why: "Audio, video, physics, cryptography, search, and numerical workloads repeat the same math over thousands of values. SIMD unlocks 4x to 16x speedups on the exact same CPU without adding cores.",
        how: "You pack 4 floats into a vector value such as `f32x4(1.0, 2.0, 3.0, 4.0)` and multiply `a * b` in one vector operation, then combine lanes with `.sum()`.",
        wow: "In C or Rust, portable SIMD often means maintaining separate intrinsics for Intel AVX2, AVX-512, Apple Silicon NEON, and WebAssembly `v128`. In Verin you write plain `f32x4` once: in the browser it compiles to WASM `v128`, and in portable native binaries (`--arch portable`) Verin automatically compiles multiple fast paths and picks the best CPU instruction set at startup.",
      },
      {
        term: "GPU Kernels (Massively Parallel Compute)",
        tag: "Before Cells 8.2 - 8.4",
        what: "A CPU has a small number of very fast cores (often 8 to 16) built for complex branching logic. A GPU has thousands of smaller cores designed to run one small function (called a kernel) simultaneously on thousands or millions of array elements at once.",
        why: "Particle simulations, matrix multiplication, image filters, and AI layers perform millions of independent calculations. Running them sequentially on a CPU takes seconds; launching them across thousands of GPU threads takes milliseconds.",
        how: "You mark a function `kernel fn`, ask for each thread's unique index (`i = gpu.gid.x()`), and compute element `i`. For cooperative algorithms like tiled matrix multiply (`kernel(tile: 4x4)`), small teams of threads load chunks into ultra-fast on-chip `shared` memory and coordinate with `gpu.barrier()`.",
        wow: "Normally GPU code locks you into vendor-specific toolchains (NVIDIA CUDA, AMD ROCm, or manual WebGPU WGSL) and exposes you to silent out-of-bounds GPU faults, race conditions, and warp deadlocks (threads stuck forever at a barrier). Verin lets you write ONE portable kernel (or plain `parallel for` loops inside `gpu.batch` that automatically fuse into one shader), proves bounds safety, race freedom, and barrier uniformity at compile time, emits WGSL + NVPTX + AMDGPU, and runs deterministically on CPU/WASM fallback when no GPU is present.",
      },
      {
        term: "`comptime` Tables & `soa` (Structure of Arrays)",
        tag: "Before Cells 8.1 & 8.2",
        what: "**`comptime`** means running a pure function *while compiling* so its result is baked straight into read-only binary data (`.rodata`) before your program ever starts. **`soa` (Structure of Arrays)** flips how an array of structs sits in memory: instead of interleaving `[px0, py0, vx0, vy0, px1, py1, ...]`, it stores all `px` values side by side, all `py` side by side, and so on.",
        why: "Recomputing static lookup tables on every startup wastes time and memory. Meanwhile, GPUs and SIMD units read memory in wide contiguous chunks: interleaved structs force threads to skip over unused fields, wasting memory bandwidth.",
        how: "Call any pure function inside a `const` declaration (`const SQUARES = makeSquares()`) to evaluate it at compile time, and declare `soa Particle[n]` (using clean `ps.px[i]` indexing) for coalesced columnar storage.",
        wow: "You write ordinary readable Verin functions and struct definitions without hand-maintained lookup arrays or manual parallel-array plumbing, and Verin automatically packs `.rodata` tables and coalesced Auto-SoA GPU buffers for you.",
      },
    ],
    cells: [
      {
        id: "simd-comptime",
        title: "8.1 Portable SIMD (`f32x4`) & `comptime` Pure Tables",
        prose: "Verin compiles `f32x4` to WASM `v128` in the browser and runtime multi-versioned AVX2/AVX-512/NEON on Native (`--arch portable`). Pure functions called in `const` declarations (`const SQUARES = makeSquares()`) evaluate at compile time into zero-allocation `.rodata` tables.",
        tryNext: "Change the numbers in `f32x4(...)` or read `SQUARES[7]` and re-run.",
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
        prose: "Write portable GPU kernels with zero CUDA ceremony. Verin checks **3 compile-time proofs** (bounds elimination, disjoint-write race freedom, barrier uniformity) and emits **WebGPU WGSL**, **LLVM NVPTX**, and **LLVM AMDGPU** (open the **GPU / WGSL** tab below), while executing deterministically on CPU/WASM fallback.",
        tryNext: "Try changing `ps.px[i] += ...` to `ps.px[0] += 1.0` inside `stepParticles`: watch the compile-time GPU data-race proof reject it.",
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
        prose: "Use `kernel(tile: 4x4)` + `shared` on-chip workgroup scratchpad + `gpu.barrier()` for tiled algorithms like matrix multiply. Verin's **Barrier-Uniformity Proof** taint-tracks `gid`/`lid` so `gpu.barrier()` can never run inside thread-divergent control flow.",
        tryNext: "Try adding `gpu.barrier()` inside `if row < n && col < n { ... }`: watch the warp-deadlock proof reject it at compile time.",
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
        prose: "Under `use gpu`, consecutive element-wise `parallel for` loops inside `gpu.batch` automatically **fuse into a single GPU kernel**, eliminating dead intermediate buffers (`t1` below). Plus `packages/std/linalg.verin` provides single-source `linalg.softmax`, `linalg.radixSort`, `linalg.matmul`, `linalg.conv2d`, and `linalg.fft`.",
        tryNext: "Run the cell and open the **GPU / WGSL** tab: notice `t1` is completely eliminated and fused into `__fused_t1` inside one single WGSL shader.",
        showGpu: true,
        source: `use gpu, pty

fn tensorDemo(): record {
  // 1. Automatic 2-stage kernel fusion inside gpu.batch (eliminates t1)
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
    id: "wasm-anywhere",
    num: 9,
    title: "WebAssembly Anywhere (Inline `wasm` -> WASM & LLVM)",
    badge: "WASM Anywhere",
    summary: "Embed raw WebAssembly text (`wasm { ... }` and `unsafe wasm { ... }`) including `v128` SIMD right inside `.verin` functions, compiled directly to WASM bytecode OR native LLVM IR/machine code with `match target`.",
    concepts: [
      {
        term: "Inline WebAssembly Anywhere (`wasm { ... }` -> WASM & LLVM Native)",
        tag: "Before Cells 9.1 - 9.3",
        what: "Verin lets you write raw WebAssembly instructions (WAT syntax like `i32.popcnt`, `i32x4.add`, `i8x16.eq`, `v128.load`) directly inside `.verin` functions. When compiling to WebAssembly, Verin emits real WASM bytecode; when compiling to native (`--target native`), Verin translates those exact same WASM instructions directly into **LLVM IR and native x86-64 / ARM64 machine code** (including AVX2 / NEON SIMD).",
        why: "Dropping down to hand-written CPU assembly normally locks your hot loop to ONE processor family (`x86` asm breaks on ARM64 and browsers). WebAssembly gives you a clean, portable low-level instruction set with 128-bit SIMD that maps 1-to-1 onto modern CPUs everywhere.",
        how: "Verin enforces **two safety tiers**: (1) **Tier 1 Safe `wasm { ... }`** allows pure scalar & `v128` register math with automatic loop fuel metering, zero raw memory loads/stores, and zero special capabilities; (2) **Tier 2 `unsafe wasm { ... }`** unlocks base-relative linear-memory access (`$buf.ptr`, `$buf.len`, `v128.load`) to scan 16 bytes per cycle, requires explicit `use unsafe.wasm` stamped into the binary manifest, and is denied by default unless granted by the host. Pair with compile-time `match target { wasm.simd, llvm => ...; _ => ... }` (which requires a portable `_` fallback).",
        wow: "Write portable low-level SIMD assembly ONCE in standard WebAssembly text format and run it everywhere: as real `.wasm` in browsers and edge/WASM hosts, AND as native Full-LTO LLVM machine code on Linux/macOS/Windows servers with zero `#ifdef` soup.",
      },
    ],
    cells: [
      {
        id: "inline-wasm-safe",
        title: "9.1 Tier 1 Safe Inline `wasm { ... }` (Scalar + `v128` SIMD)",
        prose: "Tier 1 `wasm { ... }` embeds pure register math (`i32.xor`, `i32.popcnt`) and `v128` SIMD (`i32x4.splat`, `i32x4.add`) with **zero special capabilities** (no `use unsafe.wasm`). Verin automatically enforces fuel metering, forbids raw memory ops (`i32.load`, `v128.load`), and compiles the exact same block to WASM bytecode here in your browser OR to native LLVM IR locally.",
        tryNext: "Try inserting `i32.load` inside `wasm { ... }`: watch the compiler statically reject raw memory access in Tier 1 safe blocks and direct you to Tier 2 `unsafe wasm`.",
        source: `use pty

fn hammingDist(a: u32, b: u32): i32 {
  return wasm {
    local.get $a
    local.get $b
    i32.xor
    i32.popcnt
  }
}

fn simdAdd4(x: i32, y: i32): i32 {
  return wasm {
    local.get $x
    i32x4.splat
    local.get $y
    i32x4.splat
    i32x4.add
    i32x4.extract_lane 0
  }
}

h = hammingDist(0b10101010, 0b11110000)
s = simdAdd4(19, 23)
pty.writeln("Tier 1 safe wasm hammingDist(0b10101010, 0b11110000) = " + str(h))
pty.writeln("Tier 1 safe wasm v128 i32x4.add(19, 23) lane 0       = " + str(s))
return { hamming: h, simdSum: s }`,
      },
      {
        id: "inline-wasm-unsafe",
        title: "9.2 Tier 2 `unsafe wasm { ... }` + `match target` (16-Byte `v128` Scanner)",
        prose: "For raw linear-memory SIMD kernels (scanning 16 bytes per cycle with `v128.load`, `i8x16.eq`, `i8x16.bitmask`, and `i32.ctz`), declare `use unsafe.wasm` and wrap the block inside compile-time `match target { wasm.simd, llvm => unsafe wasm { ... }; _ => ... }`. The compiler stamps `unsafe.wasm` into the capability manifest (default-denied by hosts unless explicitly allowed, granted here for this cell) and translates the exact same block to native LLVM `<16 x i8>` SIMD on `--target native`.",
        tryNext: "Try removing `unsafe.wasm` from line 1 (`use pty`) or deleting the portable `_ =>` fallback arm to see both compile-time safety gates trigger.",
        allowUnsafeWasm: true,
        source: `use pty, unsafe.wasm

fn findByte(buf: u8[], needle: u8): i32 {
  return match target {
    wasm.simd, llvm => unsafe wasm {
      (local $i i32)
      (local $v_needle v128)
      (local $mask i32)

      local.get $needle
      i8x16.splat
      local.set $v_needle

      (block $done
        (loop $simd
          local.get $i
          i32.const 16
          i32.add
          local.get $buf.len
          i32.gt_u
          br_if $done

          local.get $buf.ptr
          local.get $i
          i32.add
          v128.load
          local.get $v_needle
          i8x16.eq
          i8x16.bitmask
          local.tee $mask
          (if (then
            local.get $i
            local.get $mask
            i32.ctz
            i32.add
            return
          ))

          local.get $i
          i32.const 16
          i32.add
          local.set $i
          br $simd
        )
      )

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
      i32.const -1
    }
    _ => {
      for i in 0..buf.len {
        if buf[i] == needle { return i }
      }
      return -1
    }
  }
}

fn demo(): record {
  data = u8[36]
  for i in 0..36 { data[i] = 65 + (i % 26) }
  data[29] = 44
  idx = findByte(data, 44)
  pty.writeln("Tier 2 unsafe wasm v128 SIMD findByte(comma) = index " + str(idx))
  return { index: idx }
}

return demo()`,
      },
      {
        id: "wasm-anywhere-targets",
        title: "9.3 Compile-Time `match target` & Deployment Surfaces",
        prose: "Use compile-time `match target` (plus `target.backend` and `target.os`) to specialize code with 0 bytes of runtime overhead while requiring a portable `_` fallback. The exact same `.verin` file runs in browsers, WASM hosts (Node/Deno/Edge/MCP via `verin bindgen --target wasm`), standalone Full-LTO LLVM native executables, native C/Python/Go/Rust libraries, and scale-to-zero Linux services.",
        tryNext: "Try deleting the `_ => ...` fallback arm in `match target`: watch the compiler enforce portability across every target.",
        source: `use pty

pure fn runtimeProfile(): record {
  engine = match target {
    wasm.simd => "WebAssembly (v128 SIMD)"
    wasm      => "WebAssembly (sandboxed .wasm)"
    llvm      => "LLVM Native (Full-LTO machine code)"
    _         => "Portable fallback"
  }
  backend = match target.backend {
    "wasm" => "wasm"
    "llvm" => "llvm"
    _      => "other"
  }
  return { engine: engine, backend: backend }
}

prof = runtimeProfile()
pty.writeln("Active build target: " + prof.engine + " (backend=" + prof.backend + ")")
pty.writeln("")
pty.writeln("Same .verin source -> 5 deployment surfaces:")
targets = [
  { where: "Browsers",     how: "verin compile app.verin -o app.wasm (zero-install client .wasm)" },
  { where: "WASM Hosts",   how: "verin bindgen app.verin --target wasm -o app.ts (Node/Deno/Edge/MCP)" },
  { where: "LLVM Native",  how: "verin compile app.verin --target native --lto full --arch portable -o app" },
  { where: "Native FFI",   how: "verin bindgen app.verin --target native --lang python|go|rust|node" },
  { where: "Linux Daemon", how: "verin service install app.verin --lto full --idle-timeout 1m" }
]
for t in targets {
  pty.writeln("  [" + t.where + "] " + t.how)
}

return { active: prof, targets: targets }`,
      },
    ],
  },
  {
    id: "production-extras",
    num: 10,
    title: "Bitsets, Benchmarks & Production",
    badge: "Production",
    summary: "Wrap up with packed zero-allocation `bitset` flags, built-in `bench` blocks & 2-pass Auto-PGO, CLI self-healing (`verin check --fix`), and production native builds.",
    concepts: [
      {
        term: "Packed `bitset` Flags & Auto-PGO (`--pgo`)",
        tag: "Before Cells 10.1 & 10.2",
        what: "A **`bitset`** packs up to 8, 16, or 32 named boolean flags (`keepAlive`, `gzip`, `chunked`, `tls`) into a single integer byte or word instead of allocating a heap object. **Auto-PGO (Profile-Guided Optimization)** compiles your binary once to measure which loops and branches run most often in your `bench` workloads, then recompiles with LLVM guided by those real execution counts.",
        why: "Hand-written bitmasks (`flags | (1 << 3)`) are notoriously typo-prone, while plain boolean objects waste memory in hot protocol loops. Similarly, compilers guessing which branches are hot leave 10% to 30% native performance on the table.",
        how: "Declare `bitset HttpFlags : u8 { keepAlive, gzip, chunked, tls }`, build masks with `HttpFlags { keepAlive, tls }`, test flags with `f.has(HttpFlags.tls)`, and place representative hot workloads inside `bench \"name\" { ... }`.",
        wow: "`bitset` gives you type-checked named flags with typos caught at compile time AND single-instruction CPU speed. And `verin compile app.verin --target native --pgo` uses your inline `bench` blocks automatically to run a 2-pass Full-LTO Auto-PGO build in one command.",
      },
    ],
    cells: [
      {
        id: "bitset-bench",
        title: "10.1 Packed `bitset` Flags & Built-in `bench` Blocks",
        prose: "Use `bitset` for type-safe packed integer bitflags (zero allocation, compiles to single CPU instructions) and `bench \"name\" { ... }` for first-class microbenchmarks across Safe WASM, Fast WASM, and LLVM Native (with 2-pass `--pgo` Auto-PGO via `verin compile --target native --pgo`).",
        tryNext: "Try adding a `compress` flag to `HttpFlags`, including it in `f = HttpFlags { keepAlive, tls, compress }`, and checking `f.has(HttpFlags.compress)`.",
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
        title: "10.2 Production Toolkit & Next Steps",
        prose: "You just explored all 32 live Verin cells across Chapters 0 through 10 in your browser. Ready to build locally? Install the CLI (`npm i -g verin-lang`) to run sandboxed WASM, compile Full-LTO LLVM native binaries (`verin compile --target native --arch portable --pgo`), auto-fix errors (`verin check --fix`), emit unit interfaces (`verin doc --interface`), and connect AI agents (`verin mcp`).",
        tryNext: "Click **Open in Playground** on any cell to experiment freely, share a URL, or download the compiled `.wasm` binary (or compile locally to a standalone native binary with `verin compile --target native`).",
        source: `use pty

commands = [
  { cmd: "npx verin-lang run app.verin",                                 what: "Run sandboxed WASM" },
  { cmd: "npx verin-lang verify app.verin",                              what: "BFS formal model check" },
  { cmd: "npx verin-lang check --fix app.verin",                         what: "Auto-fix reflex errors" },
  { cmd: "npx verin-lang doc --interface lib.verin",                     what: "Emit compact unit API" },
  { cmd: "npx verin-lang bench app.verin --target native",               what: "Run native benchmarks" },
  { cmd: "npx verin-lang compile app.verin --target native --pgo -o app", what: "2-pass Auto-PGO binary" }
]

pty.writeln("Congratulations on completing all 11 chapters (0 to 10) of the Verin Interactive Notebook.")
for c in commands {
  pty.writeln("  $ " + c.cmd + "   // " + c.what)
}

return { completed: true, chapters: 11, cli: "npx verin-lang" }`,
      },
    ],
  },
];
