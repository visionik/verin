import { check, type CheckedProgram, type Diagnostic } from "./checker.ts";
import { parseResilient } from "./parser.ts";
import { formatVerifyExplanation, verifyWasm, type VerifyResult } from "./verify.ts";
import { emitWasm } from "./wasm-emit.ts";
import { ALL_SIMD_TYPES, getSimdTypeInfo } from "./simd.ts";

export interface LspPosition {
  line: number; // 0-based
  character: number; // 0-based
}

export interface LspRange {
  start: LspPosition;
  end: LspPosition;
}

export interface LspMessage {
  jsonrpc: "2.0";
  id?: number | string;
  method?: string;
  params?: any;
  result?: any;
  error?: { code: number; message: string };
}

const PIPE_VERBS = [
  { label: "where", detail: "Filter rows by predicate: where(.lines > 100)" },
  { label: "map", detail: "Transform each item: map({ path: .path })" },
  { label: "parallel", detail: "Bounded concurrent map (zero data races): parallel(x => expr) under concurrency(limit: 4)" },
  { label: "par", detail: "Alias for parallel(x => expr): bounded concurrent map" },
  { label: "and", detail: "Bitwise AND: a & b, a.and(b), or x |> and(mask)" },
  { label: "or", detail: "Bitwise OR: a | b, a.or(b), or x |> or(mask)" },
  { label: "xor", detail: "Bitwise XOR: a ^ b, a.xor(b), or x |> xor(mask)" },
  { label: "not", detail: "Bitwise NOT: ~a, a.not(), or x |> not" },
  { label: "and.not", detail: "Bitwise AND-NOT (a & ~b): a.and.not(b)" },
  { label: "shl", detail: "Bitwise shift left: a << n or a.shl(n)" },
  { label: "shr", detail: "Type-directed right shift (signed arithmetic / unsigned logical): a >> n or a.shr(n)" },
  { label: "shr.u", detail: "Unsigned logical (zero-fill) right shift on any integer/vector: a >>> n or a.shr.u(n)" },
  { label: "select", detail: "Project specific fields: select(\"path\", \"lines\") or select(.path, .lines)" },
  { label: "omit", detail: "Drop specific fields: omit(\"secret\", \"raw\") or omit(.secret, .raw)" },
  { label: "pluck", detail: "Extract one field from each item: pluck(.name) or pluck(\"name\")" },
  { label: "sort", detail: "Sort by one or more keys: sort(-.lines, .path) or sort(\"-lines\", \"path\")" },
  { label: "group", detail: "Group items by key: group(.service) or group(\"service\")" },
  { label: "tally", detail: "Frequency count: tally(.kind) or tally(\"kind\")" },
  { label: "take", detail: "Keep first N items: take(10)" },
  { label: "head", detail: "Keep first N items (alias for take): head(10)" },
  { label: "tail", detail: "Keep last N items: tail(10)" },
  { label: "first", detail: "First item (or null if empty), or first N items with first(n)" },
  { label: "last", detail: "Last item (or null if empty), or last N items with last(n)" },
  { label: "takeWhile", detail: "Stop early as soon as predicate is false: takeWhile(.ok)" },
  { label: "drop", detail: "Skip first N items: drop(5)" },
  { label: "skip", detail: "Skip first N items (alias for drop): skip(5)" },
  { label: "dropWhile", detail: "Skip leading items while predicate holds: dropWhile(.empty)" },
  { label: "find", detail: "Return first matching item (closes streams early): find(.has(\"FATAL\"))" },
  { label: "any", detail: "True if any item matches: any(.status >= 500)" },
  { label: "all", detail: "True if every item matches: all(.ok)" },
  { label: "count", detail: "Count items, or count matching items: count or count(.status >= 500)" },
  { label: "sum", detail: "Sum numbers or a field: sum(.ms) or sum(\"ms\")" },
  { label: "avg", detail: "Average of numbers or a field (null if empty): avg(.ms) or avg(\"ms\")" },
  { label: "mean", detail: "Average of numbers or a field (alias for avg): mean(.ms)" },
  { label: "min", detail: "Minimum value or field: min(.ms) or min(\"ms\")" },
  { label: "max", detail: "Maximum value or field: max(.ms) or max(\"ms\")" },
  { label: "unique", detail: "Deduplicate values or by key: unique or unique(.id)" },
  { label: "uniq", detail: "Deduplicate values or by key (alias for unique): uniq(.id)" },
  { label: "compact", detail: "Remove null items from a list or stream" },
  { label: "flat", detail: "Flatten nested lists one level" },
  { label: "flatten", detail: "Flatten nested lists one level (alias for flat)" },
  { label: "chunk", detail: "Split list into fixed-size batches: chunk(10)" },
  { label: "reverse", detail: "Reverse list or string order" },
  { label: "join", detail: "Join list items into a string: join(\", \")" },
  { label: "lines", detail: "Split text or stream into lines" },
  { label: "grep", detail: "Filter lines matching pattern: grep(\"TODO\")" },
  { label: "parse", detail: "Parse full input using a declared grammar: parse(HttpLine)" },
  { label: "parse.prefix", detail: "Incremental streaming prefix parse (TCP-safe): parse.prefix(HttpHead)" },
  { label: "crlf", detail: "Normalize headers to CRLF + optional body: crlf(body)" },
  { label: "trim", detail: "Trim leading & trailing whitespace" },
  { label: "json", detail: "Parse JSON text" },
  { label: "keys", detail: "Object keys list" },
  { label: "values", detail: "Object values list" },
  { label: "entries", detail: "Object [{ key, value }] pairs" },
  { label: "len", detail: "Length of list, string, or record" },
];

const POLICY_CONSTRUCTORS = [
  { label: "budget", detail: "budget(fuel: 5000, calls: 20, time: 3s) — monotonic resource ceiling" },
  { label: "retry", detail: "retry(after: 2s, backoff: 2x, cap: 30s, jitter: 20%, max: 5) — durable retry schedule" },
  { label: "caps", detail: "caps(fs: \"ro\"|\"none\", web: [\"api.example.com\"]) — monotonic capability narrowing" },
  { label: "channel", detail: "channel(buffer: 16, overflow: \"block\"|\"drop_oldest\"|\"drop_newest\") — flow wire queue" },
  { label: "flags", detail: "flags(canary: true) — scoped sticky feature flags" },
  { label: "seed", detail: "seed(42) — scoped deterministic RNG/jitter seed" },
  { label: "cwd", detail: "cwd(\"sub\") — scoped working directory" },
  { label: "grammar", detail: "grammar(maxBytes: 8kb) — grammar size limit" },
  { label: "frame", detail: "frame(maxBytes: 4kb) — binary frame size limit" },
  { label: "concurrency", detail: "concurrency(limit: 4) — bounded parallel fan-out limit for |> parallel(...)" },
];

const STDLIB_MEMBERS: Record<string, Array<{ label: string; detail: string }>> = {
  fs: [
    { label: "read", detail: "fs.read(path) -> { path, text, lines, bytes }" },
    { label: "read.stream", detail: "fs.read.stream(path, chunkSize: 65536) — lazy pull stream" },
    { label: "write", detail: "fs.write(path, content) — transactional (rolled back on transact fail)" },
    { label: "edit", detail: "fs.edit(path, oldText, newText) — transactional search-and-replace" },
    { label: "append", detail: "fs.append(path, content)" },
    { label: "read.batch", detail: "fs.read.batch(paths) -> { ok, failed } batch read" },
    { label: "glob", detail: "fs.glob(p1, p2, ...) — variadic glob skipping .git & node_modules" },
    { label: "glob.batch", detail: "fs.glob.batch(patterns) -> { ok, failed }" },
    { label: "list", detail: "fs.list(dir) -> [{ name, kind, size }]" },
    { label: "exists", detail: "fs.exists(path) -> bool" },
    { label: "stat", detail: "fs.stat(path) -> { exists, isFile, isDir, size }" },
    { label: "mkdir", detail: "fs.mkdir(dir)" },
    { label: "remove", detail: "fs.remove(path)" },
  ],
  web: [
    { label: "get", detail: "web.get(url, opts?) — SSRF-safe sync HTTP GET" },
    { label: "get.stream", detail: "web.get.stream(url, opts?) — streaming HTTP GET" },
    { label: "post", detail: "web.post(url, body, opts?) — SSRF-safe HTTP POST" },
    { label: "put", detail: "web.put(url, body, opts?)" },
    { label: "patch", detail: "web.patch(url, body, opts?)" },
    { label: "delete", detail: "web.delete(url, opts?)" },
  ],
  sql: [
    { label: "exec", detail: "sql.exec(sql, params?) — native node:sqlite statement" },
    { label: "query", detail: "sql.query(sql, params?) -> rows[]" },
    { label: "one", detail: "sql.one(sql, params?) -> row | null" },
  ],
  kv: [
    { label: "get", detail: "kv.get(key, default?)" },
    { label: "set", detail: "kv.set(key, value)" },
    { label: "del", detail: "kv.del(key)" },
    { label: "has", detail: "kv.has(key) -> bool" },
    { label: "keys", detail: "kv.keys(prefix?) -> str[]" },
    { label: "incr", detail: "kv.incr(key, by?) -> int" },
  ],
  git: [
    { label: "status", detail: "git.status() -> { branch, dirty, files }" },
    { label: "diff", detail: "git.diff(base?, head?) -> str" },
    { label: "log", detail: "git.log(limit?) -> commits[]" },
    { label: "branch", detail: "git.branch() -> str" },
    { label: "sha", detail: "git.sha(ref?) -> str" },
  ],
  json: [
    { label: "encode", detail: "json.encode(val, pretty?) -> str" },
    { label: "decode", detail: "json.decode(str) -> value" },
  ],
  crypto: [
    { label: "sha256", detail: "crypto.sha256(data) -> hex str" },
    { label: "sha256.bytes", detail: "crypto.sha256.bytes(data) -> 32-byte digest" },
    { label: "sha512", detail: "crypto.sha512(data) -> hex str" },
    { label: "blake3", detail: "crypto.blake3(data) -> hex str" },
    { label: "hmac.sha256", detail: "crypto.hmac.sha256(key, data) -> hex str" },
    { label: "hmac.sha512", detail: "crypto.hmac.sha512(key, data) -> hex str" },
    { label: "hkdf.sha256", detail: "crypto.hkdf.sha256(ikm, salt, info, outLen?) -> bytes" },
    { label: "aead.aes256gcm.seal", detail: "crypto.aead.aes256gcm.seal(key, nonce, pt, aad?) -> bytes" },
    { label: "aead.aes256gcm.open", detail: "crypto.aead.aes256gcm.open(key, nonce, ct, aad?) -> bytes | null" },
    { label: "aead.chacha20.seal", detail: "crypto.aead.chacha20.seal(key, nonce, pt, aad?) -> bytes" },
    { label: "aead.chacha20.open", detail: "crypto.aead.chacha20.open(key, nonce, ct, aad?) -> bytes | null" },
    { label: "ed25519.keygen", detail: "crypto.ed25519.keygen() -> { sk, pk }" },
    { label: "ed25519.sign", detail: "crypto.ed25519.sign(sk, msg) -> bytes" },
    { label: "ed25519.verify", detail: "crypto.ed25519.verify(pk, msg, sig) -> bool" },
    { label: "x25519.keygen", detail: "crypto.x25519.keygen() -> { sk, pk }" },
    { label: "x25519.shared", detail: "crypto.x25519.shared(sk, pk) -> bytes" },
    { label: "scrypt", detail: "crypto.scrypt(pw, salt, outLen?, nCost?) -> bytes" },
    { label: "eq", detail: "crypto.eq(a, b) -> constant-time equality bool" },
  ],
  flags: [
    { label: "bool", detail: "flags.bool(key, default) — sticky per workflow run" },
    { label: "str", detail: "flags.str(key, default) — sticky per workflow run" },
    { label: "int", detail: "flags.int(key, default) — sticky per workflow run" },
    { label: "live", detail: "flags.live(key, default) — unpinned live evaluation" },
  ],
  clock: [
    { label: "now", detail: "clock.now() -> epoch ms" },
    { label: "iso", detail: "clock.iso() -> ISO-8601 timestamp" },
  ],
  rand: [
    { label: "int", detail: "rand.int(min, max) -> int (seeded via under seed(...))" },
    { label: "float", detail: "rand.float() -> 0..1" },
    { label: "uuid", detail: "rand.uuid() -> UUID v4" },
  ],
  pty: [
    { label: "write", detail: "pty.write(text)" },
    { label: "writeln", detail: "pty.writeln(text)" },
  ],
  data: [
    { label: "csv", detail: "data.csv(text) -> records[]" },
    { label: "ndjson", detail: "data.ndjson(text) -> records[]" },
  ],
  math: [
    { label: "abs", detail: "math.abs(n)" },
    { label: "floor", detail: "math.floor(n)" },
    { label: "ceil", detail: "math.ceil(n)" },
    { label: "round", detail: "math.round(n, decimals?)" },
    { label: "sqrt", detail: "math.sqrt(n)" },
    { label: "min", detail: "math.min(a, b, ...)" },
    { label: "max", detail: "math.max(a, b, ...)" },
    { label: "rotl", detail: "math.rotl(a, n) -> 32-bit rotate left" },
    { label: "rotr", detail: "math.rotr(a, n) -> 32-bit rotate right" },
  ],
  map: [
    { label: "new", detail: "map.new(cap?) -> durable O(1) hash map (CoW transact safe)" },
    { label: "lru", detail: "map.lru(maxCap) -> durable O(1) LRU cache map (CoW transact safe)" },
  ],
  host: [
    { label: "idempotencyKey", detail: "host.idempotencyKey(label?) -> durable `${traceId}:${seq}[:label]` key" },
    { label: "traceId", detail: "host.traceId() -> 32-hex-char durable run trace ID" },
    { label: "seq", detail: "host.seq() -> monotonic transition sequence number" },
    { label: "stats", detail: "host.stats() -> live read-only host runtime telemetry" },
    { label: "secret", detail: "host.secret(name) -> opaque scrubbed SecretHandle" },
  ],
  bytes: [
    { label: "builder", detail: "bytes.builder(cap?) -> mutable byte buffer builder" },
    { label: "hex.encode", detail: "bytes.hex.encode(data) -> lowercase hex str" },
    { label: "hex.decode", detail: "bytes.hex.decode(hexStr) -> bytes | null" },
    { label: "base64.encode", detail: "bytes.base64.encode(data) -> base64 str" },
    { label: "base64.decode", detail: "bytes.base64.decode(b64Str) -> bytes | null" },
    { label: "base64.url.encode", detail: "bytes.base64.url.encode(data) -> base64url str" },
    { label: "base64.url.decode", detail: "bytes.base64.url.decode(b64Str) -> bytes | null" },
    { label: "utf8.valid", detail: "bytes.utf8.valid(data) -> bool" },
    { label: "crc32", detail: "bytes.crc32(data) -> u32 IEEE checksum" },
    { label: "crc32c", detail: "bytes.crc32c(data) -> u32 Castagnoli checksum" },
    { label: "xxhash32", detail: "bytes.xxhash32(data, seed?) -> u32 hash" },
    { label: "xxhash64", detail: "bytes.xxhash64(data, seed?) -> hex str" },
    { label: "find", detail: "bytes.find(buf, byte, from?) -> int" },
    { label: "find.bytes", detail: "bytes.find.bytes(buf, sub, from?) -> int" },
    { label: "eq", detail: "bytes.eq(a, b) -> bool" },
  ],
  str: [
    { label: "lower", detail: "str.lower(s) -> ASCII lowercase str" },
    { label: "upper", detail: "str.upper(s) -> ASCII uppercase str" },
    { label: "trim", detail: "str.trim(s) -> trimmed str" },
    { label: "trim.start", detail: "str.trim.start(s) -> left-trimmed str" },
    { label: "trim.end", detail: "str.trim.end(s) -> right-trimmed str" },
    { label: "strip.prefix", detail: "str.strip.prefix(s, pre) -> str | null" },
    { label: "strip.suffix", detail: "str.strip.suffix(s, suf) -> str | null" },
    { label: "eq.nocase", detail: "str.eq.nocase(a, b) -> bool" },
    { label: "is.ascii", detail: "str.is.ascii(s) -> bool" },
    { label: "is.blank", detail: "str.is.blank(s) -> bool" },
    { label: "is.int", detail: "str.is.int(s) -> bool" },
    { label: "before", detail: "str.before(s, delim) -> str" },
    { label: "after", detail: "str.after(s, delim) -> str" },
    { label: "replace", detail: "str.replace(s, from, to) -> str" },
    { label: "find.last", detail: "str.find.last(s, needle) -> int" },
  ],
  path: [
    { label: "norm", detail: "path.norm(p) -> normalized POSIX path" },
    { label: "join", detail: "path.join(a, b, ...) -> variadic normalized POSIX path" },
    { label: "ext", detail: "path.ext(p) -> file extension (e.g. '.html')" },
    { label: "base", detail: "path.base(p) -> basename" },
    { label: "dir", detail: "path.dir(p) -> dirname" },
  ],
  ip: [
    { label: "parse", detail: "ip.parse(addr) -> { version, bytes, v4 } | null" },
    { label: "cidr.has", detail: "ip.cidr.has(cidr, addr) -> bool (IPv4 & IPv6)" },
    { label: "is.loopback", detail: "ip.is.loopback(addr) -> bool" },
    { label: "is.private", detail: "ip.is.private(addr) -> bool" },
  ],
  glob: [
    { label: "match", detail: "glob.match(pattern, text) -> bool (linear-time O(N*M) NFA)" },
    { label: "compile", detail: "glob.compile(pattern) -> compiled glob matcher" },
  ],
  os: [
    { label: "args", detail: "os.args() -> str[] (portable CLI argument vector across WASM, CLI, browser, and Native)" },
    { label: "env", detail: "os.env(name) -> str | null" },
    { label: "cwd", detail: "os.cwd() -> str" },
    { label: "exit", detail: "os.exit(code: int)" },
  ],
  cli: [
    { label: "parse", detail: "cli.parse(spec, argv?) -> { ok, sub, flags, pos, named, rest, help, error }" },
    { label: "help", detail: "cli.help(spec) -> formatted CLI usage text" },
  ],
  gpu: [
    { label: "run", detail: "gpu.run(kernel, grid, ...args) -> verified GPU kernel dispatch" },
    { label: "batch", detail: "gpu.batch(in..., var out...) { ... } -> fused multi-kernel GPU batch" },
    { label: "barrier", detail: "gpu.barrier() -> workgroup barrier (statically verified warp-uniform)" },
  ],
  sys: [
    { label: "ffi.cstr.with", detail: "sys.ffi.cstr.with(s, p => ...) -> stack-first scoped C string (<=511B stack, heap fallback)" },
    { label: "ffi.cstr.alloc", detail: "sys.ffi.cstr.alloc(s) -> heap-allocated NUL-terminated Ptr[u8]" },
    { label: "ffi.cstr.free", detail: "sys.ffi.cstr.free(p) -> free C string allocated by sys.ffi.cstr.alloc" },
    { label: "ffi.cstr.read", detail: "sys.ffi.cstr.read(p, max?: int) -> str | null" },
    { label: "ffi.str.read", detail: "sys.ffi.str.read(p, len) -> str (binary-safe)" },
    { label: "ffi.bytes.read", detail: "sys.ffi.bytes.read(p, len) -> bytes" },
    { label: "ffi.errno", detail: "sys.ffi.errno() -> i32 POSIX errno" },
    { label: "mem.alloc", detail: "sys.mem.alloc(size, align?: int) -> MemView" },
    { label: "mem.free", detail: "sys.mem.free(v) -> free MemView" },
    { label: "mem.map", detail: "sys.mem.map(size, prot: .rw, flags: .private) -> MemView" },
    { label: "mem.unmap", detail: "sys.mem.unmap(v) -> i32" },
    { label: "mem.view", detail: "sys.mem.view(ptr, len) -> zero-copy MemView" },
    { label: "mem.copy", detail: "sys.mem.copy(dst, src, n) -> llvm.memcpy" },
    { label: "mem.fill", detail: "sys.mem.fill(dst, byte, n) -> llvm.memset" },
    { label: "mem.zero", detail: "sys.mem.zero(dst, n) -> zero memory" },
    { label: "mem.ptr", detail: "sys.mem.ptr(addr: usize) -> Ptr[u8]" },
    { label: "mem.sizeof", detail: "sys.mem.sizeof(T) -> compile-time C-ABI byte size" },
    { label: "mem.alignof", detail: "sys.mem.alignof(T) -> compile-time C-ABI alignment" },
    { label: "thread.spawn", detail: "sys.thread.spawn(exportCFn, arg?) -> Thread" },
    { label: "thread.id", detail: "sys.thread.id() -> u64 OS thread ID" },
    { label: "thread.name", detail: "sys.thread.name(label) -> set current OS thread name" },
    { label: "thread.sleep", detail: "sys.thread.sleep(ms) -> sleep for duration (e.g. 10ms)" },
    { label: "thread.yield", detail: "sys.thread.yield() -> yield OS scheduler slice" },
    { label: "thread.fence", detail: "sys.thread.fence(order: .seq) -> LLVM hardware memory fence" },
    { label: "thread.mutex", detail: "sys.thread.mutex() -> Mutex handle" },
    { label: "thread.cond", detail: "sys.thread.cond() -> Cond condition variable handle" },
  ],
};

const CORE_KEYWORDS = [
  "use", "as", "unit", "interface", "readonly", "private", "policy", "under", "state", "initial", "final", "on", "when", "always", "after", "every", "entry", "exit",
  "history", "deepHistory", "internal", "raise",
  "var", "transient", "const", "input", "sealed", "secret", "view", "extern", "export", "pure", "host", "kernel", "shared", "fn", "struct", "object", "enum", "bitset", "soa", "with", "impl", "Display", "Encode", "Decode",
  "trait", "has", "contract", "run", "parallel", "race", "priority", "place",
  "machine", "protocol", "flow", "supervise", "oneForOne", "oneForAll", "restForOne", "maxRestarts", "onEscalate",
  "frame", "grammar", "docopt", "accepts", "emits", "emit", "postpone",
  "repeat", "until", "retry", "while", "break", "continue", "transact", "sandbox", "defer", "unwind", "commit", "rollback",
  "invariant", "ensure", "ensures", "eventually", "forall", "exists", "migrate", "from", "version", "match", "target", "wasm", "unsafe",
  "if", "else", "for", "in", "try", "return", "test", "assert", "simulate", "mock", "start",
];

const V08_KEYWORD_HOVER: Record<string, string> = {
  pure: "**`pure fn`** - Verified by fixed-point analysis: zero capabilities, zero durable writes, zero `host fn` calls. Eligible for compile-time `const` evaluation into `.rodata`.",
  export: "**`export [pure] fn`** - Directly exported function in WASM (`verin_export_<name>`) and Native C FFI (`<pfx><name>`). Allowed to mutate `transient var` buffers; forbidden from mutating durable `var` statechart fields.",
  host: "**`host fn name(args): Ret [ensures expr]*`** — Typed platform callback supplied by the host runtime (`HostOptions.hostFns` / `<Pfx>HostFns`). Postconditions are checked at FFI return and modeled as assume-guarantee contracts by `verifyWasm`, Lean 4, TLA+, and Z3.",
  ensures: "**`ensures <boolExpr>`** — Postcondition clause on `host fn` declarations (referring to `result` and parameter names), enforced at runtime and assumed by formal verifiers.",
  forall: "**`forall <v> in <lo>..<hi>: <boolExpr>`** — Bounded universal quantifier supported across Safe WASM, Fast `wasm-rt`, LLVM Native, `verifyWasm` BFS, Lean 4 (`∀`), TLA+ (`\\A`), and Z3 (`forall`).",
  exists: "**`exists <v> in <lo>..<hi>: <boolExpr>`** — Bounded existential quantifier supported across Safe WASM, Fast `wasm-rt`, LLVM Native, `verifyWasm` BFS, Lean 4 (`∃`), TLA+ (`\\E`), and Z3 (`exists`).",
  transient: "**`transient var`** — Ephemeral runtime field excluded from durable JSON snapshots and automatically re-initialized on snapshot restore.",
  simulate: "**`simulate(seed: N) { mock ... }`** — Seeded deterministic effect-simulation block inside `test` for mocking `host fn`, `clock.now`, `fs.read`, and `web.get`.",
  mock: "**`mock target(args) => expr`** — Registers a deterministic mock handler inside a `simulate(seed: N)` test block.",
  supervise: "**`supervise { strategy: oneForOne | oneForAll | restForOne, maxRestarts: N, window: 10s, onEscalate: halt | alert | drain }`** — OTP-style actor supervision policy inside a `flow` graph.",
  oneForOne: "**`oneForOne`** — OTP supervision strategy: restart only the crashed node.",
  oneForAll: "**`oneForAll`** — OTP supervision strategy: restart all nodes in the flow when any node crashes.",
  restForOne: "**`restForOne`** — OTP supervision strategy: restart the crashed node and all downstream nodes declared after it.",
  onEscalate: "**`onEscalate: halt | alert | drain`** — Action taken when restart intensity exceeds `maxRestarts` within `window`.",
  docopt: "**`grammar Name : docopt <<<docopt ... docopt>>>`** — Compile-time typed CLI grammar parsed via `os.args() |> parse(Name)` with static flag/arg/subcommand typo checking and verbatim `--help`.",
  unit: "**`unit <name>`** — Encapsulated Light-OOP module separating public `interface { ... }` signatures from deferred `impl { ... }` bodies.",
  struct: "**`struct <Name> { ... }`** — Pure flat data value type (fields, defaults, invariants only; safe for `{ ...s, f: v }`, `soa Struct[]`, GPU kernels, and zero-copy FFI).",
  object: "**`object <Name>[(Parent)] { ... }`** — Encapsulated Light-OOP value type with methods (`self`/`var self`), `readonly`/`private` visibility, single embedding, and `with obj { .m() }`.",
  kernel: "**`kernel fn` / `kernel(tile: WxH) fn`** — Formally verified portable GPU compute kernel emitting WebGPU WGSL, LLVM NVPTX, and LLVM AMDGPU.",
  impl: "**`impl Display | Encode | Decode for MyStruct { pure fn ... }`** — Zero-vtable static structural protocol hook lowered at compile time to pure functions.",
  Display: "**`impl Display for T`** — Implement `pure fn toString(self): str` to customize `str(x)`, `\"${x}\"`, and `x.toString()`.",
  Encode: "**`impl Encode for T`** — Implement `pure fn toJson(self): record` to customize `json.encode(x)` (e.g. secret redaction or wire key mapping).",
  Decode: "**`impl Decode for T`** — Implement `pure fn fromJson(raw: record): record` to validate external payloads via `T.decode(raw)` or `T.decodeJson(str)`.",
  extern: "**`extern \"C\" [from \"lib\" | from framework(\"Name\") | from static(\"lib\")] { fn ... [as \"sym\"] }`** - Quarantined native C-ABI import block (requires `use sys.ffi` and `--allow-cap sys.ffi`).",
  MemView: "**`MemView`** - Bounded native memory slice (`v.len`, `v.ptr`, `v[lo..hi]`, `v.as.*`, `v.write.*`, `v.volatile.*`) from `sys.mem.{alloc,map,view}`.",
  Ptr: "**`Ptr[T]` / `PtrMut[T]`** - Quarantined native C pointer (requires `use sys.ffi` or `use sys.mem`). Supports `.read()`, `.write(v)`, `.volatile.*`, `.offset(n)`, `.addr()`, `== null`, and direct field projection on `struct(c)`.",
  Atomic: "**`Atomic[T]`** - Lock-free hardware atomic (`load`, `store`, `swap`, `cas`, `cas.weak`, `fetch.{add,sub,and,or,xor}` with `.relaxed`, `.acquire`, `.release`, `.acq_rel`, `.seq`; requires `use sys.thread`).",
};

const BITSET_METHODS = [
  { label: "all", detail: "all() -> bool (true if every declared bit is set)" },
  { label: "any", detail: "any() -> bool (true if at least one declared bit is set)" },
  { label: "none", detail: "none() -> bool (true if no declared bits are set)" },
  { label: "count", detail: "count() -> int (hardware popcnt of set flags)" },
  { label: "raw", detail: "raw() -> int (underlying packed integer mask)" },
  { label: "has", detail: "has(mask) -> bool (true if all bits in mask are set)" },
  { label: "clear", detail: "clear() -> empty bitset (0)" },
  { label: "fill", detail: "fill() -> full bitset (ALL)" },
];

const EDGE_VERBS = [
  { label: "feeds", detail: "Bounded backpressured dataflow channel (alias: ==>)" },
  { label: "informs", detail: "Non-blocking fire-and-forget observation tap (alias: ~>)" },
  { label: "gates", detail: "Precondition/approval barrier blocking target until emitted" },
  { label: "cancels", detail: "Preemptive teardown running target exit blocks" },
  { label: "triggers", detail: "Spawns or wakes a dormant target machine" },
  { label: "supervises", detail: "Erlang/OTP supervision & restart link" },
  { label: "compensates", detail: "Saga rollback compensation link" },
  { label: "exchanges", detail: "Correlated bidirectional request/reply (alias: <->)" },
];

const CAPABILITIES = ["fs", "os", "net", "web", "sh", "sql", "kv", "git", "clock", "rand", "flags", "pty", "telemetry", "crypto", "stream", "proc", "gpu", "unsafe.wasm", "sys.ffi", "sys.mem", "sys.thread"];
const STD_PACKAGES = ["acp/client", "mcp/client", "http/router", "slack/approval", "service/manager", "std/path", "std/ip", "std/glob", "std/encoding", "std/checksum", "std/data", "std/str", "std/json", "std/collections", "std/bytes", "std/cursor"];

const REFLEX_QUICKFIXES: Array<{ re: RegExp; find: string; replace: string; title: string }> = [
  { re: /\bjson\.parse\(/g, find: "json.parse(", replace: "json.decode(", title: "Replace 'json.parse(' with 'json.decode('" },
  { re: /\bjson\.stringify\(/g, find: "json.stringify(", replace: "json.encode(", title: "Replace 'json.stringify(' with 'json.encode('" },
  { re: /\.startsWith\(/g, find: ".startsWith(", replace: ".starts(", title: "Replace '.startsWith(' with '.starts('" },
  { re: /\.endsWith\(/g, find: ".endsWith(", replace: ".ends(", title: "Replace '.endsWith(' with '.ends('" },
  { re: /\.includes\(/g, find: ".includes(", replace: ".has(", title: "Replace '.includes(' with '.has('" },
  { re: /\.length\b/g, find: ".length", replace: ".len", title: "Replace '.length' with '.len'" },
  { re: /===/g, find: "===", replace: "==", title: "Replace '===' with '=='" },
  { re: /!==/g, find: "!==", replace: "!=", title: "Replace '!==' with '!='" },
  { re: /\.toLowerCase\(/g, find: ".toLowerCase(", replace: ".lower(", title: "Replace '.toLowerCase(' with '.lower('" },
  { re: /\.toUpperCase\(/g, find: ".toUpperCase(", replace: ".upper(", title: "Replace '.toUpperCase(' with '.upper('" },
  { re: /\bMath\.floor\(/g, find: "Math.floor(", replace: "math.floor(", title: "Replace 'Math.floor(' with 'math.floor('" },
  { re: /\bone_for_one\b/g, find: "one_for_one", replace: "oneForOne", title: "Replace 'one_for_one' with camelCase 'oneForOne'" },
  { re: /\bone_for_all\b/g, find: "one_for_all", replace: "oneForAll", title: "Replace 'one_for_all' with camelCase 'oneForAll'" },
  { re: /\brest_for_one\b/g, find: "rest_for_one", replace: "restForOne", title: "Replace 'rest_for_one' with camelCase 'restForOne'" },
  { re: /\bmax_restarts\b/g, find: "max_restarts", replace: "maxRestarts", title: "Replace 'max_restarts' with camelCase 'maxRestarts'" },
  { re: /\bon_escalate\b/g, find: "on_escalate", replace: "onEscalate", title: "Replace 'on_escalate' with camelCase 'onEscalate'" },
  { re: /\bip\.cidrHas\(/g, find: "ip.cidrHas(", replace: "ip.cidr.has(", title: "Replace 'ip.cidrHas(' with 'ip.cidr.has('" },
  { re: /\bip\.isLoopback\(/g, find: "ip.isLoopback(", replace: "ip.is.loopback(", title: "Replace 'ip.isLoopback(' with 'ip.is.loopback('" },
  { re: /\bip\.isPrivate\(/g, find: "ip.isPrivate(", replace: "ip.is.private(", title: "Replace 'ip.isPrivate(' with 'ip.is.private('" },
  { re: /\bMath\.max\(/g, find: "Math.max(", replace: "math.max(", title: "Replace 'Math.max(' with 'math.max('" },
  { re: /\bMath\.min\(/g, find: "Math.min(", replace: "math.min(", title: "Replace 'Math.min(' with 'math.min('" },
  { re: /\bMath\.abs\(/g, find: "Math.abs(", replace: "math.abs(", title: "Replace 'Math.abs(' with 'math.abs('" },
];

export class LspServer {
  private docs = new Map<
    string,
    { text: string; parsedProgram?: any; checked?: CheckedProgram; parseErrors: Diagnostic[]; allDiags: Diagnostic[]; verifyResult?: VerifyResult }
  >();
  private notifications: LspMessage[] = [];

  drainNotifications(): LspMessage[] {
    const out = [...this.notifications];
    this.notifications.length = 0;
    return out;
  }

  handleMessage(msg: LspMessage): LspMessage | null {
    const method = msg.method;
    const id = msg.id;

    if (method === "initialize") {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          capabilities: {
            textDocumentSync: 1, // Full
            completionProvider: { triggerCharacters: [">", "|", ".", " "] },
            hoverProvider: true,
            definitionProvider: true,
            renameProvider: true,
            codeActionProvider: true,
            codeLensProvider: { resolveProvider: false },
          },
          serverInfo: { name: "verin-lsp", version: "0.9.3" },
        },
      };
    }

    if (method === "initialized" || method === "exit") {
      return null;
    }

    if (method === "shutdown") {
      return { jsonrpc: "2.0", id, result: null };
    }

    if (method === "textDocument/didOpen") {
      const { uri, text } = msg.params.textDocument;
      this.analyze(uri, text);
      return null;
    }

    if (method === "textDocument/didChange") {
      const uri = msg.params.textDocument.uri;
      const text = msg.params.contentChanges[msg.params.contentChanges.length - 1]?.text ?? "";
      this.analyze(uri, text);
      return null;
    }

    if (method === "textDocument/completion") {
      const uri = msg.params.textDocument.uri;
      const pos: LspPosition = msg.params.position;
      return { jsonrpc: "2.0", id, result: this.complete(uri, pos) };
    }

    if (method === "textDocument/hover") {
      const uri = msg.params.textDocument.uri;
      const pos: LspPosition = msg.params.position;
      return { jsonrpc: "2.0", id, result: this.hover(uri, pos) };
    }

    if (method === "textDocument/definition") {
      const uri = msg.params.textDocument.uri;
      const pos: LspPosition = msg.params.position;
      return { jsonrpc: "2.0", id, result: this.definition(uri, pos) };
    }

    if (method === "textDocument/rename") {
      const uri = msg.params.textDocument.uri;
      const pos: LspPosition = msg.params.position;
      const newName: string = msg.params.newName;
      return { jsonrpc: "2.0", id, result: this.rename(uri, pos, newName) };
    }

    if (method === "textDocument/codeLens") {
      const uri = msg.params.textDocument.uri;
      return { jsonrpc: "2.0", id, result: this.codeLens(uri) };
    }

    if (method === "textDocument/codeAction") {
      const uri = msg.params.textDocument.uri;
      const range: LspRange | undefined = msg.params.range;
      return { jsonrpc: "2.0", id, result: this.codeAction(uri, range) };
    }

    if (id !== undefined) {
      return { jsonrpc: "2.0", id, result: null };
    }
    return null;
  }

  private analyze(uri: string, text: string): void {
    const parsed = parseResilient(text);
    const parseErrors: Diagnostic[] = parsed.errors.map((e) => ({
      severity: "error",
      message: e.message,
      span: e.span,
    }));

    let checked: CheckedProgram | undefined;
    let allDiags: Diagnostic[] = [...parseErrors];
    let verifyResult: VerifyResult | undefined;
    if (parseErrors.length === 0) {
      checked = check(parsed.program);
      allDiags = [...checked.diagnostics];
      const hasErrors = allDiags.some((d) => d.severity === "error");
      const hasFormalProps =
        (checked.manifest.invariantCount ?? 0) > 0 ||
        (checked.manifest.ensureCount ?? 0) > 0 ||
        (checked.manifest.eventuallyCount ?? 0) > 0;
      const hasExternalIo = (checked.manifest.capabilities ?? []).some((c) =>
        ["fs", "web", "sh", "sql", "kv", "git", "pty", "proc"].includes(c),
      );
      if (!hasErrors && hasFormalProps && !hasExternalIo) {
        try {
          const wasm = emitWasm(checked);
          verifyResult = verifyWasm(wasm, { maxDepth: 8, maxStates: 400 });
          if (!verifyResult.ok) {
            const propLineIdx = text
              .split("\n")
              .findIndex((ln) => /^\s*(invariant|ensure|eventually)\b/.test(ln));
            const lineNum = propLineIdx >= 0 ? propLineIdx + 1 : 1;
            allDiags.push({
              severity: "error",
              message: formatVerifyExplanation(verifyResult).trim(),
              span: { line: lineNum, col: 1, endLine: lineNum, endCol: 40 },
            });
          }
        } catch {
          // Ignore verification errors on incomplete/unsupported edits
        }
      }
    }

    const prev = this.docs.get(uri);
    this.docs.set(uri, { text, parsedProgram: parsed.program, checked: checked ?? prev?.checked, parseErrors, allDiags, verifyResult });

    this.notifications.push({
      jsonrpc: "2.0",
      method: "textDocument/publishDiagnostics",
      params: {
        uri,
        diagnostics: allDiags.map((d) => ({
          range: spanToRange(d.span),
          severity: d.severity === "error" ? 1 : 2,
          source: d.message.startsWith("FAILED:") ? "verin-verify" : "statescript",
          message: d.message,
        })),
      },
    });
  }

  private complete(uri: string, pos: LspPosition): Array<{ label: string; kind: number; detail?: string }> {
    const doc = this.docs.get(uri);
    if (!doc) return [];
    const lineText = (doc.text.split("\n")[pos.line] ?? "").slice(0, pos.character);

    // 1. After `-> ` or `internal -> ` -> suggest declared states, compound states, & .history/.deepHistory!
    if (/->\s*[A-Za-z0-9_.]*$/.test(lineText)) {
      const states = doc.checked?.manifest.states ?? [];
      const items: Array<{ label: string; kind: number; detail?: string }> = [];
      const seen = new Set<string>();
      for (const h of doc.checked?.program.stateHierarchy ?? []) {
        if (h.isCompound) {
          if (!seen.has(h.name)) {
            seen.add(h.name);
            items.push({
              label: h.name,
              kind: 7,
              detail: `compound state ${h.name} (initial: ${h.initialChild ?? "?"})`,
            });
          }
          items.push({ label: `${h.name}.history`, kind: 7, detail: `shallow history of compound state ${h.name}` });
          items.push({ label: `${h.name}.deepHistory`, kind: 7, detail: `deep history of compound state ${h.name}` });
        }
      }
      for (const s of states) {
        if (s.name === "__main__" || s.name.startsWith("__") || seen.has(s.name)) continue;
        seen.add(s.name);
        items.push({
          label: s.name,
          kind: 7, // Class/State
          detail: `${s.isFinal ? "final " : ""}state ${s.name}(${s.params.join(", ")})`,
        });
      }
      if (items.length === 0) {
        // Resilient mid-edit fallback when current line is incomplete
        for (const m of doc.text.matchAll(/\b(?:initial\s+|final\s+)?state\s+([A-Za-z_][A-Za-z0-9_]*)/g)) {
          const nm = m[1];
          if (!seen.has(nm)) {
            seen.add(nm);
            items.push({ label: nm, kind: 7, detail: `state ${nm}` });
          }
        }
      }
      return items;
    }

    // 1b. After `raise ` -> suggest declared `on` event names in the machine!
    if (/\braise\s+[A-Za-z0-9_.]*$/.test(lineText)) {
      const evNames = new Set<string>();
      for (const st of doc.checked?.states ?? []) {
        for (const h of st.onHandlers) {
          if (h.event !== "*" && h.event !== "_" && !h.event.endsWith(".*")) evNames.add(h.event);
        }
      }
      if (evNames.size === 0) {
        // Resilient mid-edit fallback when cursor line has a syntax error
        for (const m of doc.text.matchAll(/\bon\s+([A-Za-z_][A-Za-z0-9_.*,\s]*)/g)) {
          for (const rawEv of m[1].split(",")) {
            const ev = rawEv.trim().split(/[\s({]/)[0] ?? "";
            if (ev && ev !== "*" && ev !== "_" && !ev.endsWith(".*")) evNames.add(ev);
          }
        }
      }
      return Array.from(evNames)
        .sort()
        .map((ev) => ({ label: ev, kind: 23, detail: `raise internal FIFO event '${ev}'` }));
    }

    // 2. After `ident.` -> static bitset constants, user bitset variables (shadows stdlib like `flags`), or stdlib members!
    const nsMatch = lineText.match(/\b([A-Za-z_][A-Za-z0-9_]*)\.[A-Za-z0-9_]*$/);
    if (nsMatch) {
      const ident = nsMatch[1];
      let bitsets = doc.checked?.program.bitsets ?? [];
      if (bitsets.length === 0 && /\bbitset\s+[A-Z]/.test(doc.text)) {
        // Resilient mid-edit fallback when current line has a syntax error (e.g., trailing `flags.`)
        const parsedBs: Array<{ name: string; backingType: "u8" | "u16" | "u32"; flags: Array<{ name: string; bit: number; mask: number }>; allMask: number }> = [];
        for (const m of doc.text.matchAll(/\bbitset\s+([A-Z][A-Za-z0-9_]*)\s*(?::\s*(u8|u16|u32))?\s*\{([^}]*)\}/g)) {
          const bName = m[1];
          const backing = (m[2] as "u8" | "u16" | "u32") ?? "u32";
          const names = m[3]
            .split(/[,\n]/)
            .map((s) => s.replace(/\/\/.*$/, "").trim())
            .filter((s) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(s));
          let allMask = 0;
          const fl = names.map((nm, idx) => {
            const mask = 1 << idx;
            allMask |= mask;
            return { name: nm, bit: idx, mask };
          });
          parsedBs.push({ name: bName, backingType: backing, flags: fl, allMask });
        }
        bitsets = parsedBs as any;
      }
      const staticBs = bitsets.find((b) => b.name === ident);
      if (staticBs) {
        return [
          ...staticBs.flags.map((f) => ({
            label: f.name,
            kind: 21,
            detail: `${staticBs.name}.${f.name} = 0x${f.mask.toString(16).padStart(2, "0")} (bit ${f.bit})`,
          })),
          { label: "ALL", kind: 21, detail: `${staticBs.name}.ALL = 0x${staticBs.allMask.toString(16)}` },
          { label: "NONE", kind: 21, detail: `${staticBs.name}.NONE = 0x00` },
        ];
      }
      const bsByName = new Map(bitsets.map((b) => [b.name, b]));
      const declVar = doc.checked?.program.vars.find((v) => v.name === ident);
      const declInp = doc.checked?.program.inputs.find((i) => i.name === ident);
      let varBs = (declVar?.typeName && bsByName.get(declVar.typeName)) || (declInp?.typeName && bsByName.get(declInp.typeName));
      if (!varBs && bitsets.length > 0) {
        const initRe = new RegExp(`\\b(?:var\\s+)?${ident}\\s*(?::\\s*([A-Za-z_][A-Za-z0-9_]*)|=\\s*([A-Z][A-Za-z0-9_]*)\\s*\\{)`);
        const m = doc.text.match(initRe);
        const bsName = m?.[1] ?? m?.[2];
        if (bsName) varBs = bsByName.get(bsName);
      }
      if (varBs) {
        return [
          ...varBs.flags.map((f) => ({
            label: f.name,
            kind: 5,
            detail: `flag ${f.name}: bool (bit ${f.bit}, mask 0x${f.mask.toString(16).padStart(2, "0")})`,
          })),
          ...BITSET_METHODS.map((m) => ({ label: m.label, kind: 2, detail: m.detail })),
        ];
      }
      if (STDLIB_MEMBERS[ident]) {
        return STDLIB_MEMBERS[ident].map((m) => ({ label: m.label, kind: 2, detail: m.detail }));
      }
    }

    // 3. After `|> ` -> suggest pipe verbs!
    if (/\|>\s*[A-Za-z0-9_.]*$/.test(lineText)) {
      return PIPE_VERBS.map((v) => ({ label: v.label, kind: 3, detail: v.detail }));
    }

    // 4. After `use ` -> suggest capabilities + standard packages!
    if (/\buse\s+([A-Za-z0-9_,\s/]*)$/.test(lineText)) {
      return [
        ...CAPABILITIES.map((c) => ({ label: c, kind: 9, detail: `StateScript capability '${c}'` })),
        ...STD_PACKAGES.map((p) => ({ label: p, kind: 9, detail: `Standard package 'packages/${p}.st'` })),
      ];
    }

    // 5. After `under ` -> suggest declared policies + built-in policy constructors!
    if (/\bunder\s+(?:[A-Za-z0-9_.,()\s]*,\s*)?[A-Za-z0-9_]*$/.test(lineText)) {
      const userPolicies = (doc.checked?.symbols.defs ?? [])
        .filter((d) => d.kind === "policy")
        .map((d) => ({ label: d.name, kind: 12, detail: d.detail }));
      return [
        ...userPolicies,
        ...POLICY_CONSTRUCTORS.map((p) => ({ label: p.label, kind: 3, detail: p.detail })),
      ];
    }

    // 6. After `has ` -> suggest declared traits!
    if (/\bhas\s+(?:[A-Za-z0-9_,\s]*)$/.test(lineText)) {
      return (doc.checked?.symbols.defs ?? [])
        .filter((d) => d.kind === "trait")
        .map((d) => ({ label: d.name, kind: 8, detail: d.detail }));
    }

    // 7. After `run ` -> suggest declared machines!
    if (/\brun\s+[A-Za-z0-9_]*$/.test(lineText)) {
      return (doc.checked?.symbols.defs ?? [])
        .filter((d) => d.kind === "machine")
        .map((d) => ({ label: d.name, kind: 7, detail: d.detail }));
    }

    // 8. Inside a `flow` after `node.port ` -> suggest semantic edge verbs!
    if (/^\s*[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)?\s+[A-Za-z]*$/.test(lineText) && doc.text.includes("flow ")) {
      return EDGE_VERBS.map((v) => ({ label: v.label, kind: 14, detail: v.detail }));
    }

    // 9. General fallback: declared symbols + core keywords + policy constructors!
    const symItems = (doc.checked?.symbols.defs ?? [])
      .filter((d) => !d.name.startsWith("__"))
      .map((d) => ({
        label: d.name,
        kind: d.kind === "fn" ? 3 : d.kind === "var" || d.kind === "input" || d.kind === "view" ? 6 : 7,
        detail: d.detail,
      }));
    const kwItems = CORE_KEYWORDS.map((k) => ({ label: k, kind: 14, detail: "Verin keyword" }));
    const simdItems = Array.from(ALL_SIMD_TYPES).map((t) => {
      const info = getSimdTypeInfo(t);
      const detail = info?.kind === "mask"
        ? `SIMD mask (${info.lanes} bool lanes)`
        : `SIMD vector (${info?.lanes}x${info?.elem}, ${info?.totalBits}-bit)`;
      return { label: t, kind: 7, detail };
    });
    return [...symItems, ...kwItems, ...simdItems];
  }

  private wordAt(text: string, pos: LspPosition): string | null {
    const line = text.split("\n")[pos.line] ?? "";
    let start = pos.character;
    let end = pos.character;
    while (start > 0 && /[A-Za-z0-9_]/.test(line[start - 1])) start--;
    while (end < line.length && /[A-Za-z0-9_]/.test(line[end])) end++;
    return end > start ? line.slice(start, end) : null;
  }

  private hover(uri: string, pos: LspPosition): { contents: { kind: "markdown"; value: string } } | null {
    const doc = this.docs.get(uri);
    if (!doc) return null;
    const word = this.wordAt(doc.text, pos);
    if (!word) return null;

    const bs = (doc.checked?.program.bitsets ?? []).find((b) => b.name === word);
    if (bs) {
      const rows = bs.flags
        .map((f) => `| ${f.bit} | \`0x${f.mask.toString(16).padStart(2, "0")}\` | \`${f.name}\` |`)
        .join("\n");
      return {
        contents: {
          kind: "markdown",
          value: `**Packed Bitset \`bitset ${bs.name} : ${bs.backingType}\`** (\`${bs.flags.length}\` flags, \`ALL = 0x${bs.allMask.toString(16)}\`)\n\n| Bit | Mask | Flag |\n| ---: | :--- | :--- |\n${rows}`,
        },
      };
    }
    const hNode = (doc.checked?.program.stateHierarchy ?? []).find((h) => h.shortName === word || h.name === word);
    if (hNode && hNode.isCompound) {
      const children = (doc.checked?.program.stateHierarchy ?? [])
        .filter((c) => c.parent === hNode.name)
        .map((c) => `\`${c.shortName}\``)
        .join(", ");
      return {
        contents: {
          kind: "markdown",
          value: `**Compound State \`${hNode.name}\`**\n- Initial child: \`${hNode.initialChild ?? "none"}\`\n- Children: ${children || "none"}\n- History targets: \`${hNode.name}.history\`, \`${hNode.name}.deepHistory\``,
        },
      };
    }
    const hfDef = (doc.checked?.program.hostFns ?? doc.parsedProgram?.hostFns ?? []).find((h: any) => h.name === word);
    if (hfDef) {
      const pSig = hfDef.params.map((p) => (p.typeName ? `${p.name}: ${p.typeName}` : p.name)).join(", ");
      return {
        contents: {
          kind: "markdown",
          value: `\`\`\`verin\nhost fn ${hfDef.name}(${pSig})${hfDef.returnType ? `: ${hfDef.returnType}` : ""}\n\`\`\`\nAssume-guarantee platform callback (${hfDef.ensures.length} \`ensures\` postcondition${hfDef.ensures.length === 1 ? "" : "s"}).`,
        },
      };
    }
    const def = doc.checked?.symbols.defs.find((d) => d.name === word);
    if (def) {
      return { contents: { kind: "markdown", value: `\`\`\`verin\n${def.detail}\n\`\`\`` } };
    }
    if (V08_KEYWORD_HOVER[word]) {
      return { contents: { kind: "markdown", value: V08_KEYWORD_HOVER[word] } };
    }
    const edge = EDGE_VERBS.find((e) => e.label === word);
    if (edge) {
      return { contents: { kind: "markdown", value: `**Edge verb \`${edge.label}\`**: ${edge.detail}` } };
    }
    const pipe = PIPE_VERBS.find((p) => p.label === word);
    if (pipe) {
      return { contents: { kind: "markdown", value: `**Pipe verb \`${pipe.label}\`**: ${pipe.detail}` } };
    }
    const pol = POLICY_CONSTRUCTORS.find((p) => p.label === word);
    if (pol) {
      return { contents: { kind: "markdown", value: `**Policy \`${pol.label}\`**: ${pol.detail}` } };
    }
    if (STDLIB_MEMBERS[word]) {
      const list = STDLIB_MEMBERS[word].map((m) => `- \`${m.detail}\``).join("\n");
      return { contents: { kind: "markdown", value: `**Capability \`${word}\`**\n${list}` } };
    }
    return null;
  }

  private definition(uri: string, pos: LspPosition): { uri: string; range: LspRange } | null {
    const doc = this.docs.get(uri);
    if (!doc?.checked) return null;
    const word = this.wordAt(doc.text, pos);
    if (!word) return null;
    const bsDef = (doc.checked.program.bitsets ?? []).find((b) => b.name === word);
    if (bsDef) return { uri, range: spanToRange(bsDef.span) };
    const def = doc.checked.symbols.defs.find((d) => d.name === word);
    if (!def) return null;
    return { uri, range: spanToRange(def.span) };
  }

  private rename(
    uri: string,
    pos: LspPosition,
    newName: string,
  ): { changes: Record<string, Array<{ range: LspRange; newText: string }>> } | null {
    const doc = this.docs.get(uri);
    if (!doc?.checked) return null;
    const word = this.wordAt(doc.text, pos);
    if (!word) return null;

    const edits: Array<{ range: LspRange; newText: string }> = [];
    const lines = doc.text.split("\n");
    const re = new RegExp(`\\b${word}\\b`, "g");
    lines.forEach((ln, lineIdx) => {
      let m: RegExpExecArray | null;
      while ((m = re.exec(ln)) !== null) {
        edits.push({
          range: {
            start: { line: lineIdx, character: m.index },
            end: { line: lineIdx, character: m.index + word.length },
          },
          newText: newName,
        });
      }
    });
    return edits.length > 0 ? { changes: { [uri]: edits } } : null;
  }

  private codeLens(uri: string): Array<{ range: LspRange; command: { title: string; command: string; arguments: unknown[] } }> {
    const doc = this.docs.get(uri);
    if (!doc?.checked) return [];
    const lenses: Array<{ range: LspRange; command: { title: string; command: string; arguments: unknown[] } }> = [];
    if (doc.verifyResult) {
      const propLineIdx = doc.text
        .split("\n")
        .findIndex((ln) => /^\s*(invariant|ensure|eventually)\b/.test(ln));
      const line = propLineIdx >= 0 ? propLineIdx : 0;
      const range: LspRange = { start: { line, character: 0 }, end: { line, character: 1 } };
      const title = doc.verifyResult.ok
        ? `✔ Verified (${doc.verifyResult.statesExplored} states, 0 violations)`
        : `✖ Verification failed: ${doc.verifyResult.violation?.kind ?? "violation"}`;
      lenses.push({ range, command: { title, command: "verin.verify", arguments: [uri] } });
    }
    for (const def of doc.checked.symbols.defs) {
      if (def.kind === "flow" || def.kind === "protocol" || def.kind === "machine") {
        const range = spanToRange(def.span);
        lenses.push(
          { range, command: { title: "▶ Run", command: "verin.run", arguments: [uri, def.name] } },
          { range, command: { title: "🗺 Diagram", command: "verin.diagram", arguments: [uri, def.name] } },
          { range, command: { title: "🧪 Sim", command: "verin.sim", arguments: [uri, def.name] } },
        );
      }
    }
    return lenses;
  }

  private codeAction(
    uri: string,
    range?: LspRange,
  ): Array<{
    title: string;
    kind: string;
    isPreferred?: boolean;
    edit: { changes: Record<string, Array<{ range: LspRange; newText: string }>> };
  }> {
    const doc = this.docs.get(uri);
    if (!doc) return [];
    const actions: Array<{
      title: string;
      kind: string;
      isPreferred?: boolean;
      edit: { changes: Record<string, Array<{ range: LspRange; newText: string }>> };
    }> = [];
    const seen = new Set<string>();
    const lines = doc.text.split("\n");

    // 1. Diagnostic-driven quick-fixes (missing `use <cap>`, typo "Did you mean?", missing target state, stray `let`, missing `pure`)
    for (const d of doc.allDiags) {
      if (d.message.includes("Verin does not use 'let' for local bindings")) {
        const li = Math.max(0, (d.span?.line ?? 1) - 1);
        const ln = lines[li] ?? "";
        const m = ln.match(/\blet\s+/);
        const title = "Remove 'let' keyword (assign directly)";
        if (m && m.index !== undefined && !seen.has(title)) {
          seen.add(title);
          actions.push({
            title,
            kind: "quickfix",
            isPreferred: true,
            edit: {
              changes: {
                [uri]: [
                  {
                    range: { start: { line: li, character: m.index }, end: { line: li, character: m.index + m[0].length } },
                    newText: "",
                  },
                ],
              },
            },
          });
        }
      }
      if (d.message.includes("must be declared 'pure fn'")) {
        const li = Math.max(0, (d.span?.line ?? 1) - 1);
        const ln = lines[li] ?? "";
        const col = ln.indexOf("fn ");
        const title = "Add 'pure' modifier to protocol method";
        if (col >= 0 && !seen.has(title)) {
          seen.add(title);
          actions.push({
            title,
            kind: "quickfix",
            isPreferred: true,
            edit: {
              changes: {
                [uri]: [
                  {
                    range: { start: { line: li, character: col }, end: { line: li, character: col } },
                    newText: "pure ",
                  },
                ],
              },
            },
          });
        }
      }
      const dymMatch = d.message.match(/'([^']+)'[\s\S]*?Did you mean '([^']+)'\?/);
      if (dymMatch) {
        const wrong = dymMatch[1];
        const right = dymMatch[2];
        const li = Math.max(0, (d.span?.line ?? 1) - 1);
        const ln = lines[li] ?? "";
        const col = ln.indexOf(wrong);
        const title = `Replace '${wrong}' with '${right}'`;
        if (col >= 0 && !seen.has(title)) {
          seen.add(title);
          actions.push({
            title,
            kind: "quickfix",
            isPreferred: true,
            edit: {
              changes: {
                [uri]: [
                  {
                    range: { start: { line: li, character: col }, end: { line: li, character: col + wrong.length } },
                    newText: right,
                  },
                ],
              },
            },
          });
        }
      }
      const bsMethodMatch = d.message.match(/'(\w+)' is a method on bitset '[^']+', not a flag property\. Call '(\w+\([^)]*\))' with parentheses/);
      if (bsMethodMatch) {
        const prop = bsMethodMatch[1];
        const callSig = bsMethodMatch[2];
        const li = Math.max(0, (d.span?.line ?? 1) - 1);
        const ln = lines[li] ?? "";
        const needle = `.${prop}`;
        const col = ln.indexOf(needle);
        const replacement = callSig.startsWith("has(") ? `.has()` : `.${callSig}`;
        const title = `Call '.${callSig}' with parentheses`;
        if (col >= 0 && !seen.has(title)) {
          seen.add(title);
          actions.push({
            title,
            kind: "quickfix",
            isPreferred: true,
            edit: {
              changes: {
                [uri]: [
                  {
                    range: { start: { line: li, character: col }, end: { line: li, character: col + needle.length } },
                    newText: replacement,
                  },
                ],
              },
            },
          });
        }
      }
      const bsFlagCallMatch = d.message.match(/'(\w+)' is a flag property on bitset '[^']+', not a method\. Read it as '\.(\w+)' without parentheses/);
      if (bsFlagCallMatch) {
        const flag = bsFlagCallMatch[1];
        const li = Math.max(0, (d.span?.line ?? 1) - 1);
        const ln = lines[li] ?? "";
        const needle = `.${flag}()`;
        const col = ln.indexOf(needle);
        const title = `Read '.${flag}' without parentheses`;
        if (col >= 0 && !seen.has(title)) {
          seen.add(title);
          actions.push({
            title,
            kind: "quickfix",
            isPreferred: true,
            edit: {
              changes: {
                [uri]: [
                  {
                    range: { start: { line: li, character: col }, end: { line: li, character: col + needle.length } },
                    newText: `.${flag}`,
                  },
                ],
              },
            },
          });
        }
      }
      const capMatch = d.message.match(/Capability '([^']+)' is used without 'use ([^']+)'/);
      if (capMatch) {
        const cap = capMatch[2];
        const title = `Add 'use ${cap}'`;
        if (!seen.has(title)) {
          seen.add(title);
          actions.push({
            title,
            kind: "quickfix",
            isPreferred: true,
            edit: {
              changes: {
                [uri]: [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }, newText: `use ${cap}\n` }],
              },
            },
          });
        }
      }
      const stMatch = d.message.match(/Unknown transition target state '([^']+)'/);
      if (stMatch) {
        const stName = stMatch[1];
        const title = `Add 'final state ${stName}'`;
        if (!seen.has(title)) {
          seen.add(title);
          const endLine = lines.length;
          actions.push({
            title,
            kind: "quickfix",
            edit: {
              changes: {
                [uri]: [{ range: { start: { line: endLine, character: 0 }, end: { line: endLine, character: 0 } }, newText: `\nfinal state ${stName}\n` }],
              },
            },
          });
        }
      }
    }

    // 2. Reflex quick-fixes on requested range (or entire file if no range provided)
    const startLine = Math.max(0, range?.start.line ?? 0);
    const endLine = Math.min(lines.length - 1, range?.end.line ?? lines.length - 1);
    for (let li = startLine; li <= endLine; li++) {
      const ln = lines[li] ?? "";
      for (const fix of REFLEX_QUICKFIXES) {
        fix.re.lastIndex = 0;
        let m: RegExpExecArray | null;
        while ((m = fix.re.exec(ln)) !== null) {
          const key = `${li}:${m.index}:${fix.title}`;
          if (seen.has(key)) continue;
          seen.add(key);
          actions.push({
            title: fix.title,
            kind: "quickfix",
            isPreferred: true,
            edit: {
              changes: {
                [uri]: [
                  {
                    range: {
                      start: { line: li, character: m.index },
                      end: { line: li, character: m.index + m[0].length },
                    },
                    newText: fix.replace,
                  },
                ],
              },
            },
          });
        }
      }
    }

    return actions;
  }
}

function spanToRange(span?: { line: number; col: number; endLine?: number; endCol?: number }): LspRange {
  const sLine = Math.max(0, (span?.line ?? 1) - 1);
  const sCol = Math.max(0, (span?.col ?? 1) - 1);
  const eLine = Math.max(sLine, (span?.endLine ?? span?.line ?? 1) - 1);
  const eCol = Math.max(sCol + 1, (span?.endCol ?? (span?.col ?? 1) + 1) - 1);
  return {
    start: { line: sLine, character: sCol },
    end: { line: eLine, character: eCol },
  };
}

export function encodeLspFrame(msg: LspMessage): Buffer {
  const body = Buffer.from(JSON.stringify(msg), "utf8");
  return Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "utf8"), body]);
}

export function startStdioLsp(): void {
  const server = new LspServer();
  let buf = Buffer.alloc(0);

  const send = (m: LspMessage) => {
    process.stdout.write(encodeLspFrame(m));
  };

  process.stdin.on("data", (chunk: Buffer) => {
    buf = Buffer.concat([buf, chunk]);
    while (true) {
      const headerEnd = buf.indexOf("\r\n\r\n");
      if (headerEnd === -1) break;
      const header = buf.slice(0, headerEnd).toString("utf8");
      const m = /Content-Length:\s*(\d+)/i.exec(header);
      if (!m) break;
      const len = Number(m[1]);
      const total = headerEnd + 4 + len;
      if (buf.length < total) break;
      const body = buf.slice(headerEnd + 4, total).toString("utf8");
      buf = buf.slice(total);

      const req = JSON.parse(body) as LspMessage;
      const resp = server.handleMessage(req);
      for (const note of server.drainNotifications()) send(note);
      if (resp) send(resp);
      if (req.method === "exit") process.exit(0);
    }
  });
}
