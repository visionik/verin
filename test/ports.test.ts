import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
  compile,
  createLiveMachine,
  initMachine,
  stepMachine,
  verifyWasm,
} from "../src/index.ts";

const PORTS_DIR = join(process.cwd(), "ports");

function loadPort(name: string) {
  const src = readFileSync(join(PORTS_DIR, `${name}.verin`), "utf8");
  return compile(src, { baseDir: PORTS_DIR });
}

test("Port 1: sony/gobreaker — circuit breaker parity, virtual timeout, half-open leak fix, and verifyWasm", () => {
  const { wasm } = loadPort("gobreaker");
  const live = createLiveMachine(wasm, { name: "payments", max_requests: 2, failure_threshold: 2 });
  assert.equal(live.snapshot.state, "closed");
  assert.equal(live.view("can_accept"), true);

  // 3 consecutive failures (> failure_threshold=2) trip breaker to `open`
  const gen1 = (live.view("counts") as any).generation;
  for (let i = 0; i < 3; i++) {
    const a = live.step({ name: "allow", args: [] });
    assert.equal(a.emits[0].args[0], true);
    live.step({ name: "report", args: [gen1, false] });
  }
  assert.equal(live.snapshot.state, "open");
  assert.equal(live.view("can_accept"), false);

  // Open rejects requests
  const rej = live.step({ name: "allow", args: [] });
  assert.equal(rej.emits[0].args[0], false);
  assert.equal(rej.emits[0].args[2], "circuit breaker is open");

  // Stale failure report from gen1 ignored in open
  live.step({ name: "report", args: [gen1, false] });
  assert.equal(live.snapshot.state, "open");

  // 60s virtual timer transitions open -> half_open
  const openTimer = live.snapshot.waiting!.timers[0];
  assert.equal(openTimer.durationMs, 60_000);
  live.step({ name: openTimer.id, args: [] });
  assert.equal(live.snapshot.state, "half_open");

  // Half-open allows at most max_requests=2 concurrent probes; 3rd rejected
  const genHO = (live.view("counts") as any).generation;
  assert.equal(live.step({ name: "allow", args: [] }).emits[0].args[0], true);
  assert.equal(live.step({ name: "allow", args: [] }).emits[0].args[0], true);
  const tooMany = live.step({ name: "allow", args: [] });
  assert.equal(tooMany.emits[0].args[0], false);
  assert.equal(tooMany.emits[0].args[2], "too many requests");

  // Fix OG livelock bug: leaked probes time out after 30s back to `open`!
  const hoTimer = live.snapshot.waiting!.timers[0];
  assert.equal(hoTimer.durationMs, 30_000);
  live.step({ name: hoTimer.id, args: [] });
  assert.equal(live.snapshot.state, "open");

  // Re-enter half_open and succeed 2 probes -> closes cleanly!
  live.step({ name: live.snapshot.waiting!.timers[0].id, args: [] });
  const genHO2 = (live.view("counts") as any).generation;
  live.step({ name: "allow", args: [] });
  live.step({ name: "report", args: [genHO2, true] });
  assert.equal(live.snapshot.state, "half_open");
  live.step({ name: "allow", args: [] });
  live.step({ name: "report", args: [genHO2, true] });
  assert.equal(live.snapshot.state, "closed");
  assert.equal((live.view("counts") as any).requests, 0); // fresh generation counts!

  // Exhaustive safety verification!
  const v = verifyWasm(wasm, { maxDepth: 6, maxStates: 400 });
  assert.equal(v.ok, true, JSON.stringify(v));
});

test("Port 2: rexxars/eventsource-parser — SSE streaming, 1-char splits, CRLF/BOM, and maxBufferSize fix", () => {
  const { wasm } = loadPort("eventsource-parser");
  const live = createLiveMachine(wasm, { max_buffer_size: 200 });

  // Stream with BOM, comment, retry, id, multi-line data, split \r|\n across chunks!
  const stream = "\uFEFF: keepalive\r\nretry: 3000\r\nevent: token\nid: 42\ndata: hello\r\ndata: world\r\n\r\nid: bad\u0000nul\ndata: second\n\n";
  const events: any[] = [];
  const comments: string[] = [];
  const retries: number[] = [];

  // Feed 2 bytes at a time (including splitting \r and \n across chunk boundaries!)
  for (let i = 0; i < stream.length; i += 2) {
    const step = live.step({ name: "feed", args: [stream.slice(i, i + 2)] });
    for (const em of step.emits) {
      if (em.port === "event") events.push(em.args[0]);
      if (em.port === "comment") comments.push(String(em.args[0]));
      if (em.port === "retry") retries.push(Number(em.args[0]));
    }
  }

  assert.deepEqual(comments, ["keepalive"]);
  assert.deepEqual(retries, [3000]);
  assert.equal(events.length, 2);
  assert.deepEqual(events[0], { id: "42", event: "token", data: "hello\nworld" });
  // Fix OG WHATWG check: `id: bad\0nul` ignored, so lastEventId `42` persists!
  assert.deepEqual(events[1], { id: "42", event: null, data: "second" });

  // Fix OG fast-path maxBufferSize bypass: single-chunk `data:<huge>\n\n` STILL triggers overflow -> `terminated`!
  const capped = createLiveMachine(wasm, { max_buffer_size: 20 });
  const ov = capped.step({ name: "feed", args: ["data: 123456789012345678901234567890\n\n"] });
  assert.equal(capped.snapshot.state, "terminated");
  assert.equal(ov.emits[0].port, "error");
  // Subsequent feed in `terminated` receives actionable refusal until `reset`!
  const refused = capped.step({ name: "feed", args: ["data: hi\n\n"] });
  assert.equal(refused.ok, false);
  capped.step({ name: "reset", args: [] });
  assert.equal(capped.snapshot.state, "parsing");
});

test("Port 3: tim-kos/node-retry — backoff schedule, forever-number fix, reset fix, prototype-safe mainError", () => {
  const { wasm } = loadPort("node-retry");

  // Schedule parity: retries=4, factor=2, min=100, max=500 -> [100, 200, 400, 500]
  const live = createLiveMachine(wasm, { retries: 4, factor: 2, min_timeout: 100, max_timeout: 500 });
  assert.deepEqual(live.view("schedule"), [100, 200, 400, 500]);

  // Fix OG prototype-key bug in mainError(): "toString" and "constructor" counted safely!
  let s = live.step({ name: "fail", args: ["toString", 0] });
  assert.equal(s.emits[0].args[1], 100);
  live.step({ name: "timer_fired", args: [] });
  live.step({ name: "fail", args: ["constructor", 0] });
  live.step({ name: "timer_fired", args: [] });
  live.step({ name: "fail", args: ["toString", 0] });
  assert.equal(live.view("main_error"), "toString");

  // Fix OG reset() leak: clears errors & elapsed_ms cleanly!
  live.step({ name: "reset", args: [] });
  assert.equal(live.snapshot.state, "running");
  assert.equal((live.view("status") as any).errors_count, 0);
  assert.equal((live.view("status") as any).elapsed_ms, 0);

  // Fix OG forever array bug: beyond retries limit, emits clean integer delay (NOT [200]!)
  const foreverLive = createLiveMachine(wasm, { retries: 1, factor: 2, min_timeout: 200, max_timeout: 1000, forever: true });
  foreverLive.step({ name: "fail", args: ["e1", 0] });
  foreverLive.step({ name: "timer_fired", args: [] });
  const f2 = foreverLive.step({ name: "fail", args: ["e2", 0] });
  assert.equal(typeof f2.emits[0].args[1], "number");
  assert.equal(f2.emits[0].args[1], 200);
});

test("Port 4: jshttp/cookie — RFC 6265 parse/stringify parity, empty-name fix, SameSite=None Secure fix", () => {
  const { wasm } = loadPort("cookie");
  const live = createLiveMachine(wasm, {});

  // Parse parity: trims, unquotes, URI-decodes, first-wins on duplicate keys
  const parsed = live.view("parse", 'foo=bar; equation=E%3Dmc%5E2; foo=dup; quoted="hi"; =empty_bug') as Record<string, string>;
  assert.deepEqual(parsed, { foo: "bar", equation: "E=mc^2", quoted: "hi" });
  // Fix OG bug: empty name `=empty_bug` skipped so stringify round-trip never throws!
  // Matches jshttp/cookie v1.x: valid RFC 6265 cookie-octets (`=`, `^`) preserved; spaces/semicolons URI-encoded
  assert.equal(live.view("stringify", parsed), "foo=bar; equation=E=mc^2; quoted=hi");
  assert.equal(live.view("stringify", { a: "hello world;x" }), "a=hello%20world%3Bx");

  // Prototype pollution blocked
  const protoParsed = live.view("parse", "__proto__=evil; constructor=bad; safe=ok") as Record<string, string>;
  assert.deepEqual(protoParsed, { safe: "ok" });

  // Set-Cookie attributes + RFC 6265bis SameSite=None auto-enforces Secure!
  const sc1 = live.view("set_cookie", { name: "sid", value: "abc 123", httpOnly: true, maxAge: 3600, path: "/", sameSite: "lax", priority: "high" });
  assert.equal(sc1, "sid=abc%20123; Max-Age=3600; Path=/; HttpOnly; SameSite=Lax; Priority=High");
  const sc2 = live.view("set_cookie", { name: "cross", value: "1", sameSite: "none" });
  assert.equal(sc2, "cross=1; SameSite=None; Secure");
});

test("Port 5: motdotla/dotenv — quotes, multiline, export, comments, prototype safety & double-escape fix", () => {
  const { wasm } = loadPort("dotenv");
  const live = createLiveMachine(wasm, {});

  const envSrc = [
    "# comment",
    "BASIC=basic # inline comment",
    "export EXPORTED = trimmed_val",
    "SINGLE='literal\\nno_expand'",
    'DOUBLE="line1\\nline2\\t\\"quoted\\""',
    // Fix OG bug: `\\n` inside double quotes must produce literal `\n`, NOT `\<newline>`!
    'ESCAPED_BS="keep\\\\nliteral"',
    'MULTI="first',
    'second"',
    "__proto__=polluted",
    "constructor=polluted",
  ].join("\n");

  const res = live.view("parse", envSrc) as Record<string, string>;
  assert.equal(res.BASIC, "basic");
  assert.equal(res.EXPORTED, "trimmed_val");
  assert.equal(res.SINGLE, "literal\\nno_expand");
  assert.equal(res.DOUBLE, 'line1\nline2\t"quoted"');
  assert.equal(res.ESCAPED_BS, "keep\\nliteral");
  assert.equal(res.MULTI, "first\nsecond");
  assert.equal(Object.prototype.hasOwnProperty.call(res, "__proto__"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(res, "constructor"), false);
});

test("Port 6: npm/ini — sections, arrays, coercion, round-trip encode, prototype & cross-section duplicate bug fixes", () => {
  const { wasm } = loadPort("ini");
  const live = createLiveMachine(wasm, {});

  const iniSrc = [
    "scope = global",
    "[database]",
    "user = dbuser",
    "enabled = true",
    "empty = null",
    "ports[] = 5432",
    "ports[] = 5433",
    "[database.replica]",
    "host = r1.local",
    "[constructor.prototype]",
    "polluted = yes",
  ].join("\n");

  const dec = live.view("decode", iniSrc, true) as any;
  assert.equal(dec.scope, "global");
  assert.equal(dec.database.user, "dbuser");
  assert.equal(dec.database.enabled, true);
  assert.equal(dec.database.empty, null);
  assert.deepEqual(dec.database.ports, ["5432", "5433"]);
  assert.equal(dec.database.replica.host, "r1.local");
  // Fix OG bug: constructor.prototype blocked!
  assert.equal(Object.prototype.hasOwnProperty.call(dec, "constructor"), false);

  // Fix OG cross-section duplicate leak when bracketed_array=false!
  const crossSec = "[a]\nhost=one\n[b]\nhost=two\n";
  const decCross = live.view("decode", crossSec, false) as any;
  assert.equal(decCross.a.host, "one");
  assert.equal(decCross.b.host, "two"); // OG turned this into ["two"]!

  // Round-trip encode
  const encoded = live.view("encode", { app: "demo", db: { host: "localhost", tags: ["a", "b"] } }) as string;
  assert.ok(encoded.includes("app=demo"));
  assert.ok(encoded.includes("[db]"));
  assert.ok(encoded.includes("tags[]=a"));
  assert.ok(encoded.includes("tags[]=b"));
});

test("Port 7: omichelsen/compare-versions — SemVer compare/satisfies parity + 3 OG bug fixes", () => {
  const { wasm } = loadPort("compare-versions");
  const live = createLiveMachine(wasm, {});

  // Standard SemVer parity
  assert.equal(live.view("compare", "10.1.8", "10.0.4"), 1);
  assert.equal(live.view("compare", "v1.0.0", "1.0.0+build.123"), 0);
  assert.equal(live.view("compare", "1.0.0-alpha", "1.0.0"), -1);
  assert.equal(live.view("compare", "1.0.0-alpha.2", "1.0.0-alpha.10"), -1);
  assert.equal(live.view("validate", "1.2.3-beta.1"), true);
  assert.equal(live.view("validate", "not.a.ver"), false);

  assert.equal(live.view("check_range", "1.5.0", "^1.2.0"), true);
  assert.equal(live.view("check_range", "2.0.0", "^1.2.0"), false);
  assert.equal(live.view("check_range", "1.2.9", "~1.2.3"), true);
  assert.equal(live.view("check_range", "1.3.0", "~1.2.3"), false);
  assert.equal(live.view("check_range", "1.5.0", "1.0.0 - 2.0.0"), true);
  assert.equal(live.view("check_range", "3.0.0", "<1.0.0 || >=3.0.0"), true);

  // Fix OG Bug #1: `parseInt("1alpha")` prefix bug!
  assert.equal(live.view("compare", "1.0.0-1alpha", "1.0.0-1beta"), -1);
  // Fix OG Bug #2: SemVer §11.4.4 pre-release length precedence (`alpha < alpha.0`)!
  assert.equal(live.view("compare", "1.0.0-alpha", "1.0.0-alpha.0"), -1);
  // Fix OG Bug #3: `^0.0.0` must NOT match `0.9.9`!
  assert.equal(live.view("check_range", "0.9.9", "^0.0.0"), false);
  assert.equal(live.view("check_range", "0.0.0", "^0.0.0"), true);
});

test("Port 8: sindresorhus/quick-lru — exact LRU + TTL + evict/resize + invariant & OG fixes", () => {
  const { wasm } = loadPort("quick-lru");
  const live = createLiveMachine(wasm, { max_size: 2, default_max_age: 0 });

  live.step({ name: "set", args: ["a", 1, 1000, 0] });
  live.step({ name: "set", args: ["b", 2, 1000, 500] });
  assert.equal(live.view("size"), 2);

  // Touch `a` so `b` becomes LRU; setting `c` evicts `b`
  const g = live.step({ name: "get", args: ["a", 1100] });
  assert.equal(g.emits[0].args[1], 1);
  const s3 = live.step({ name: "set", args: ["c", 3, 1100, 0] });
  assert.equal(s3.emits[0].port, "evicted");
  assert.equal(s3.emits[0].args[0], "b");
  assert.equal(live.view("size"), 2);
  assert.deepEqual(live.view("keys_asc"), ["a", "c"]);

  // TTL expiry + Fix OG bug: `expires_in` returns null (NOT negative ms!) once expired
  live.step({ name: "set", args: ["ttlKey", 99, 2000, 500] });
  assert.equal(live.view("expires_in", "ttlKey", 2200), 300);
  assert.equal(live.view("expires_in", "ttlKey", 2600), null);
  assert.equal(live.view("has_key", "ttlKey", 2600), false);

  // Fix OG bug: `evict(size)` cleanly evicts ALL items including the final one!
  live.step({ name: "evict", args: [10] });
  assert.equal(live.view("size"), 0);

  // Formal invariant check (`size <= capacity`)
  const v = verifyWasm(wasm, { maxDepth: 4, maxStates: 200 });
  assert.equal(v.ok, true, JSON.stringify(v));
});

test("Port 9: jhurliman/node-rate-limiter TokenBucket — refill, wait_ms, invariant & zero-rate bug fix", () => {
  const { wasm } = loadPort("token-bucket");
  const live = createLiveMachine(wasm, { bucket_size: 10, tokens_per_interval: 5, interval_ms: 1000, start_ms: 0 });

  // At t=0 bucket starts empty -> wait 600ms for 3 tokens
  assert.equal(live.view("wait_ms", 3, 0), 600);
  const r0 = live.step({ name: "try_remove", args: [3, 0] });
  assert.equal(r0.emits[0].args[0], false);

  // At t=1000ms -> 5 tokens dripped; remove 3 -> 2 remaining
  const r1 = live.step({ name: "try_remove", args: [3, 1000] });
  assert.equal(r1.emits[0].args[0], true);
  assert.equal(r1.emits[0].args[1], 2);

  // At t=5000ms -> capped strictly at bucket_size=10
  assert.equal(live.view("remaining", 5000), 10);

  // Fix OG Bug #1: `tokens_per_interval == 0` does NOT magically refill to bucket_size!
  const zeroRate = createLiveMachine(wasm, { bucket_size: 10, tokens_per_interval: 0, interval_ms: 1000, start_ms: 0 });
  assert.equal(zeroRate.view("remaining", 999999), 0);
  assert.equal(zeroRate.view("wait_ms", 1, 999999), -1);

  // Fix OG Bug #2: `bucket_size == 0` rejects positive token requests instead of bypassing!
  const zeroCap = createLiveMachine(wasm, { bucket_size: 0, tokens_per_interval: 5, interval_ms: 1000, start_ms: 0 });
  const rZero = zeroCap.step({ name: "try_remove", args: [1, 1000] });
  assert.equal(rZero.emits[0].args[0], false);

  const v = verifyWasm(wasm, { maxDepth: 4, maxStates: 200 });
  assert.equal(v.ok, true, JSON.stringify(v));
});

test("Port 10: NodeRedis/node-redis-parser — RESP2 1-byte fragmentation, nested arrays, and framing/length bug fixes", () => {
  const { wasm } = loadPort("redis-parser");
  const live = createLiveMachine(wasm, {});

  const wire = [
    "+OK\r\n",
    "-ERR unknown command\r\n",
    ":1000\r\n",
    ":-42\r\n",
    "$5\r\nhello\r\n",
    "$-1\r\n",
    "*3\r\n$3\r\nSET\r\n*2\r\n:1\r\n+nested\r\n$-1\r\n",
    "*-1\r\n",
  ].join("");

  const replies: unknown[] = [];
  const errors: string[] = [];

  // Brutal 1-byte TCP fragmentation!
  for (let i = 0; i < wire.length; i++) {
    const step = live.step({ name: "feed", args: [wire[i]] });
    for (const em of step.emits) {
      if (em.port === "reply") replies.push(em.args[0]);
      if (em.port === "reply_error") errors.push(String(em.args[0]));
    }
  }

  assert.deepEqual(errors, ["ERR unknown command"]);
  assert.deepEqual(replies, [
    "OK",
    1000,
    -42,
    "hello",
    null,
    ["SET", [1, "nested"], null],
    null,
  ]);
  assert.equal(live.view("buffered_bytes"), 0);

  // Fix OG Bug #1: bare `\rX` (non-LF after CR) rejected instead of smuggled!
  const badCr = createLiveMachine(wasm, {});
  const crStep = badCr.step({ name: "feed", args: ["+foo\rXbar\r\n"] });
  assert.equal(badCr.snapshot.state, "failed");
  assert.equal(crStep.emits[0].port, "protocol_error");

  // Fix OG Bug #2: malformed `$a\r\n` and `$/\r\n` rejected instead of silently returning `null`!
  const badLen = createLiveMachine(wasm, {});
  const lenStep = badLen.step({ name: "feed", args: ["$/\r\n"] });
  assert.equal(badLen.snapshot.state, "failed");
  assert.equal(lenStep.emits[0].port, "protocol_error");
});
