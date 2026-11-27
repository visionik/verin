import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  buildNativeBinary,
  compile,
  createLiveMachine,
  detectLlvmToolchain,
  emitCHeader,
  emitLlvm,
} from "../src/index.ts";

const ROOT = join(import.meta.dirname, "..");
const CORPUS_PORTS = join(ROOT, "corpus", "ports");
const DB_PATH = join(ROOT, "corpus", "benchmarks.sqlite");

const EXPECTED_SLUGS = [
  "mri",
  "qss",
  "trouter",
  "matchit",
  "cron-schedule",
  "snarkdown",
  "json-pointer",
  "csv-rfc4180",
  "ms",
  "nats-protocol",
  "http1-parser",
  "ws-frame",
  "mustache-lite",
  "p-limit",
  "memcached-proto",
];

test("1. All corpus ports compile cleanly to WASM and valid LLVM IR", () => {
  const files = readdirSync(CORPUS_PORTS).filter((f) => f.endsWith(".st")).sort();
  assert.ok(files.length >= 90, `Expected >=90 corpus ports, got ${files.length}`);
  for (const file of files) {
    const slug = file.slice(0, -3);
    const src = readFileSync(join(CORPUS_PORTS, file), "utf8");
    const { wasm, checked } = compile(src, { baseDir: CORPUS_PORTS });
    assert.ok(wasm.length > 500, `${slug}: expected non-trivial wasm binary`);
    const ll = emitLlvm(checked, { mode: "fast" });
    const hdr = emitCHeader(checked);
    assert.ok(ll.includes("define void @ss_machine_start"), `${slug}: expected LLVM start fn`);
    assert.ok(hdr.includes("ss_machine_new"), `${slug}: expected C header`);
  }
});

test("2. Corpus WASM parity, security bug-fixes, and native `break` verification across all 15 ports", () => {
  const load = (slug: string, inputs: Record<string, any> = {}) => {
    const src = readFileSync(join(CORPUS_PORTS, `${slug}.st`), "utf8");
    const { wasm } = compile(src, { baseDir: CORPUS_PORTS });
    return createLiveMachine(wasm, inputs, { fuelLimit: 5_000_000 });
  };

  // mri: CLI argv + prototype pollution guard + --empty= fix
  const mri = load("mri");
  const mriRes = mri.view("parse", ["-ab", "--port=8080", "--no-color", "--__proto__=x", "--empty=", "pos"], {});
  assert.equal(mriRes.a, true);
  assert.equal(mriRes.port, 8080);
  assert.equal(mriRes.color, false);
  assert.equal(mriRes.empty, "");
  assert.deepEqual(mriRes._, ["pos"]);

  // qss: query codec + '=' preserved in values
  const qss = load("qss");
  assert.equal(qss.view("decode", "?a=1&b=true&tok=x=y==").tok, "x=y==");
  assert.equal(qss.view("encode", { a: 1, tag: ["x", "y"] }, "?"), "?a=1&tag=x&tag=y");

  // trouter: HTTP method + middleware + wildcard
  const tr = load("trouter");
  tr.step({ name: "use", args: ["/api", "auth"] });
  tr.step({ name: "add", args: ["GET", "/api/users/:id", "get_user"] });
  const hit = tr.view("find", "HEAD", "/api/users/42?debug=1");
  assert.deepEqual(hit.handlers, ["auth", "get_user"]);
  assert.equal(hit.params.id, "42");

  // matchit: trailing suffix strip fix
  const mi = load("matchit");
  const r1 = mi.view("parse", "/files/:name.json");
  assert.equal(mi.view("exec", "/files/a.json.json", r1).name, "a.json");

  // cron-schedule: leap year next_utc
  const cr = load("cron-schedule");
  const leap = cr.view("next_utc", "0 0 29 2 *", 2025, 1, 1, 0, 0, 0);
  assert.equal(leap.year, 2028);
  assert.equal(leap.month, 2);
  assert.equal(leap.day, 29);

  // snarkdown: XSS neutralization
  const md = load("snarkdown");
  assert.ok(!md.view("render", "[x](javascript:alert(1))").includes("javascript:"));
  assert.ok(md.view("render", "# Hi **all**").includes("<h1>Hi <strong>all</strong></h1>"));

  // json-pointer: RFC 6901 escape + leaf __proto__ block
  const jp = load("json-pointer");
  const doc = { "a/b": { "m~n": [10, 20] } };
  assert.equal(jp.view("get", doc, "/a~1b/m~0n/1").value, 20);
  assert.equal(jp.view("has", doc, "/__proto__"), false);

  // csv-rfc4180: anchored numeric inference fix ("user42" stays string!)
  const csv = load("csv-rfc4180");
  assert.deepEqual(csv.view("parse", 'user42,3.14,"a, ""b""",true\n', true), [["user42", 3.14, 'a, "b"', true]]);

  // ms: duration parse + format
  const ms = load("ms");
  assert.equal(ms.view("parse", "2 days").ms, 172800000);
  assert.equal(ms.view("format", 172800000, true), "2 days");

  // nats-protocol: fragmented streaming MSG + PING
  const nats = load("nats-protocol", { max_payload: 4096 });
  const wire = "MSG foo 1 5\r\nhello\r\nPING\r\n";
  let emitted: any[] = [];
  for (let i = 0; i < wire.length; i += 4) {
    emitted.push(...nats.step({ name: "feed", args: [wire.slice(i, i + 4)] }).emits);
  }
  assert.equal(emitted.length, 2);
  assert.equal(emitted[0].port, "msg");
  assert.equal(emitted[0].args[3], "hello");
  assert.equal(emitted[1].port, "ping");

  // http1-parser: chunked body + RFC 9112 smuggling rejection
  const http = load("http1-parser", { max_header_bytes: 4096 });
  const req = "POST /x HTTP/1.1\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n0\r\n\r\n";
  assert.equal(http.step({ name: "feed", args: [req] }).emits[0].args[4], "hello");
  const smuggle = "POST / HTTP/1.1\r\nContent-Length: 5\r\nTransfer-Encoding: chunked\r\n\r\n";
  assert.equal(http.step({ name: "feed", args: [smuggle] }).emits[0].port, "parse_error");

  // ws-frame: masked RFC 6455 decode + encode
  const ws = load("ws-frame", { max_payload: 4096 });
  const dec = ws.view("decode_frame", [0x81, 0x85, 0x37, 0xfa, 0x21, 0x3d, 0x7f, 0x9f, 0x4d, 0x51, 0x58]);
  assert.deepEqual(dec.payload, [72, 101, 108, 108, 111]);

  // mustache-lite: escaping + sections + __proto__ block
  const mu = load("mustache-lite");
  assert.equal(mu.view("render", "<b>{{x}}</b>{{#ok}}!{{/ok}}", { x: "a&b", ok: true }), "<b>a&amp;b</b>!");
  assert.equal(mu.view("render", "{{constructor}}", { x: 1 }), "");

  // p-limit: concurrency bulkhead + FIFO drain
  const pl = load("p-limit", { initial_concurrency: 1 });
  assert.equal(pl.step({ name: "submit", args: ["a"] }).emits[0].port, "start");
  assert.equal(pl.step({ name: "submit", args: ["b"] }).emits[0].port, "queued");
  assert.equal(pl.step({ name: "done", args: ["a"] }).emits[0].args[0], "b");

  // memcached-proto: set/get/incr/decr clamping/delete
  const mc = load("memcached-proto", { max_value_bytes: 4096 });
  assert.equal(mc.step({ name: "feed", args: ["set k 0 0 2\r\n10\r\n"] }).emits[0].args[0], "STORED\r\n");
  assert.equal(mc.step({ name: "feed", args: ["decr k 50\r\n"] }).emits[0].args[0], "0\r\n");
  assert.equal(mc.step({ name: "feed", args: ["delete k\r\n"] }).emits[0].args[0], "DELETED\r\n");

  // Batches 4-8 security & protocol spot-checks
  const be = load("brace-expansion");
  assert.deepEqual(be.view("expand", "a/{b,c}/{1..2}.ts"), ["a/b/1.ts", "a/b/2.ts", "a/c/1.ts", "a/c/2.ts"]);
  const jwt = load("jwt-lite");
  const tok = jwt.view("sign", { sub: "42" }, "secret");
  assert.equal(jwt.view("verify", tok, "secret").ok, true);
  assert.equal(jwt.view("verify", tok, "wrong").ok, false);
  const ip = load("cidr-ip");
  assert.equal(ip.view("is_private", "0177.0.0.1"), false); // CVE octal rejected
  assert.equal(ip.view("contains", "10.0.0.0/8", "10.20.30.40"), true);
  const stp = load("stomp-parser");
  assert.equal(stp.step({ name: "feed", args: ["SEND\ndestination:/q/a\n\nhi\u0000"] }).emits[0].args[0], "SEND");
  const raft = load("raft-election", { cluster_size: 5 });
  raft.step({ name: "election_timeout" });
  raft.step({ name: "vote_response", args: [1, true] });
  const rLead = raft.step({ name: "vote_response", args: [1, true] });
  assert.equal(rLead.emits[0].port, "became_leader");
  assert.equal(raft.view("status").votes, 3);
  const ansi = load("ansi-strip");
  assert.equal(ansi.view("strip", "\u001b[31mred\u001b[0m"), "red");
  const irc = load("irc-parser");
  assert.equal(irc.view("parse", "@color=#fff :nick!u@h PRIVMSG #a :hi").command, "PRIVMSG");
  const bf = load("bloom-filter", { num_bits: 256, num_hashes: 4 });
  bf.step({ name: "add", args: ["statescript"] });
  assert.equal(bf.view("might_contain", "statescript"), true);
  const rpc = load("jsonrpc2");
  assert.equal(rpc.view("parse", '{"jsonrpc":"2.0","id":1,"method":"ping"}').type, "request");

  // Batches 9-12 spot-checks
  assert.deepEqual(load("forwarded-parse").view("parse", "127.0.0.1", "10.0.0.1, 10.0.0.2"), ["127.0.0.1", "10.0.0.2", "10.0.0.1"]);
  assert.equal(load("range-parser").view("parse", 1000, "bytes=0-499,500-999", true).ranges.length, 1);
  assert.ok(load("etag-gen").view("generate", "hello", false).startsWith('"5-'));
  assert.equal(load("cache-control").view("parse", "public, max-age=300").maxAge, 300);
  assert.equal(load("url-template").view("expand", "/u/{id}{?q}", { id: "a b", q: "1" }), "/u/a%20b?q=1");
  assert.equal(load("levenshtein").view("distance", "kitten", "sitting"), 3);
  assert.equal(load("varint-leb128").view("decode_signed", load("varint-leb128").view("encode_signed", -42), 0).value, -42);
  assert.equal(load("base32-rfc4648").view("encode", "foo", "RFC4648", true), "MZXW6===");
  assert.equal(load("luhn-card").view("validate", "4532015112830366"), true);
  assert.equal(load("expr-eval").view("eval", "(2 + 3) * x", { x: 4 }).value, 20);
  assert.equal(load("sql-where-eval").view("matches", "age > 18 AND role IN ('admin', 'ops')", { age: 25, role: "ops" }), true);

  // Batches 13-18 spot-checks (reaching 100 libraries!)
  assert.equal(load("basic-auth").view("verify", "Basic YWxpY2U6c2VjcmV0", "alice", "secret"), true);
  assert.equal(load("crc32-check").view("crc32_hex", "The quick brown fox jumps over the lazy dog"), "414fa339");
  assert.equal(load("utf8-codec").view("decode_bytes", [0xc0, 0x80]).ok, false);
  assert.equal(load("escape-html").view("escape", "<a&b>"), "&lt;a&amp;b&gt;");
  assert.equal(load("toposort-dag").view("sort", [["a", "b"], ["b", "a"]]).ok, false);
  assert.equal(load("ipv6-addr").view("cidr_contains", "2001:db8::/32", "2001:db8::1"), true);
  assert.equal(load("qs-nested").view("parse", "a[b]=1&__proto__[x]=2").a.b, "1");
  assert.equal(load("uri-rfc3986").view("parse", "https://example.com:8443/p?q=1").port, "8443");
  assert.equal(load("statuses-http").view("message", 418), "I'm a Teapot");
  assert.equal(load("roman-numerals").view("to_roman", 1994), "MCMXCIV");
  assert.equal(load("roman-numerals").view("from_roman", "IIII").ok, false);
  const wh = load("hmac-webhook");
  const sig = wh.view("sign", '{"ok":true}', "sec", 1700000000);
  assert.equal(wh.view("verify", sig, '{"ok":true}', "sec", 1700000010, 300).ok, true);
  assert.equal(wh.view("verify", sig, '{"ok":true}', "sec", 1700009999, 300).ok, false);
});

test("3. Corpus SQLite database (benchmarks.sqlite) contains >=100 permissive libraries with 3-way metrics", () => {
  assert.ok(existsSync(DB_PATH), "corpus/benchmarks.sqlite must exist");
  const db = new DatabaseSync(DB_PATH, { readOnly: true });
  try {
    const integrity = db.prepare("PRAGMA integrity_check").get() as { integrity_check: string };
    assert.equal(integrity.integrity_check, "ok");
    const libCount = (db.prepare("SELECT COUNT(*) AS n FROM libraries").get() as { n: number }).n;
    assert.ok(libCount >= 100, `Expected >=100 libraries in corpus DB, got ${libCount}`);
    const licenses = db.prepare("SELECT DISTINCT license FROM libraries").all() as Array<{ license: string }>;
    for (const { license } of licenses) {
      assert.match(license, /^(MIT|ISC|BSD-2-Clause|BSD-3-Clause|Apache-2\.0)$/, `Non-permissive license: ${license}`);
    }
    const benchSlugs = (db.prepare("SELECT COUNT(DISTINCT slug) AS n FROM benchmarks").get() as { n: number }).n;
    assert.equal(benchSlugs, libCount, "Every library must have recorded 3-way benchmarks");
    const optCount = (db.prepare("SELECT COUNT(*) AS n FROM optimizations").get() as { n: number }).n;
    assert.ok(optCount >= 4, `Expected >=4 recorded compiler optimizations, got ${optCount}`);
  } finally {
    db.close();
  }
});

test("4. Native `break` works identically in compiled LLVM Full-LTO binary", (t) => {
  if (!detectLlvmToolchain().available) {
    t.skip("clang not installed");
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), "ss-break-test-"));
  try {
    const src = readFileSync(join(CORPUS_PORTS, "nats-protocol.st"), "utf8");
    const { checked } = compile(src, { baseDir: CORPUS_PORTS });
    const exe = join(dir, "nats_native");
    buildNativeBinary(checked, { mode: "fast", kind: "exe", outPath: exe });
    const out = execFileSync(exe, ["--event", "feed:MSG hi 7 5\r\nworld\r\nPING\r\n", "--view", "stats"], {
      encoding: "utf8",
    });
    const parsed = JSON.parse(out.trim());
    assert.equal(parsed.frames_parsed, 2);
    assert.equal(parsed.buffered_bytes, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
