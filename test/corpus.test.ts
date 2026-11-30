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
  const files = readdirSync(CORPUS_PORTS).filter((f) => f.endsWith(".verin")).sort();
  assert.ok(files.length >= 190, `Expected >=190 corpus ports, got ${files.length}`);
  for (const file of files) {
    const slug = file.slice(0, -3);
    const src = readFileSync(join(CORPUS_PORTS, file), "utf8");
    const { wasm, checked } = compile(src, { baseDir: CORPUS_PORTS });
    assert.ok(wasm.length > 500, `${slug}: expected non-trivial wasm binary`);
    const ll = emitLlvm(checked, { mode: "fast" });
    const hdr = emitCHeader(checked);
    assert.ok(ll.includes("define void @verin_machine_start"), `${slug}: expected LLVM start fn`);
    assert.ok(hdr.includes("verin_machine_new"), `${slug}: expected C header`);
  }
});

test("2. Corpus WASM parity, security bug-fixes, and native `break` verification across all 15 ports", () => {
  const load = (slug: string, inputs: Record<string, any> = {}) => {
    const src = readFileSync(join(CORPUS_PORTS, `${slug}.verin`), "utf8");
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

  // Batches 19-28 spot-checks (reaching 150 libraries!)
  assert.equal(load("he-entities").view("decode", "&lt;a&gt; &amp; &#65; &#x42;"), "<a> & A B");
  assert.equal(load("dot-prop").view("get_path", { a: { "v1.0": { p: [80, 443] } } }, "a.v1\\.0.p[1]", null), 443);
  assert.equal(load("pluralize-en").view("plural", "City", 2), "Cities");
  assert.equal(load("cron-validate").view("validate", "*/15 9-17 * JAN-JUN MON-FRI", false).valid, true);
  assert.equal(load("parse-duration").view("parse", "1h 20m 30s", "s"), 4830);
  assert.equal(load("bencode-codec").view("decode", "i-0e").ok, false);
  assert.equal(load("proxy-addr").view("resolve", "127.0.0.1", "203.0.113.1, 10.0.0.5", ["loopback", "uniquelocal"]), "203.0.113.1");
  assert.equal(load("negotiate-encoding").view("best", "gzip;q=0.8, br;q=1.0", ["gzip", "br"]), "br");
  assert.equal(load("dijkstra-path").view("shortest_path", { a: { b: 4, c: 2 }, c: { b: 1 } }, "a", "b").cost, 3);
  assert.deepEqual(load("hex-codec").view("decode", "deadbeef").bytes, [0xde, 0xad, 0xbe, 0xef]);
  assert.equal(load("pretty-ms").view("format", 1152902500, false, false, false), "13d 8h 15m 2.5s");
  assert.equal(load("ini-codec").view("parse", "[db.main]\nhost=127.0.0.1\n").db.main.host, "127.0.0.1");
  assert.equal(load("decode-uri-safe").view("decode", "hello%20world%21%20100%25%20broken%ZZ%2"), "hello world! 100% broken%ZZ%2");
  assert.equal(load("txml-parser").view("parse", '<a id="1">hi</a>').children[0].tagName, "a");
  assert.equal(load("pg-escape").view("format", "SELECT %I WHERE x = %L", ["user", "a'b"]), 'SELECT "user" WHERE x = \'a\'\'b\'');
  assert.equal(load("geohash-codec").view("encode", 37.7749, -122.4194, 9), "9q8yyk8yt");
  assert.equal(load("vector-clock").view("compare", { a: 1, b: 2 }, { a: 2, b: 1 }), "concurrent");

  // Batches 29-39 spot-checks (reaching 200+ libraries!)
  assert.deepEqual(load("deepmerge").view("merge", { a: { x: 1 }, arr: [1] }, { a: { y: 2 }, arr: [2], __proto__: { bad: 1 } }), { a: { x: 1, y: 2 }, arr: [1, 2] });
  assert.equal(load("xxhash32").view("hash32", "", 0), 0x02cc5d05);
  assert.equal(load("parse-github-url").view("parse", "https://github.com/sindresorhus/got/blob/main/index.js").repo, "sindresorhus/got");
  assert.equal(load("css-specificity").view("calculate", "ul#nav li.active a:hover::after")[0].specificity, "0,1,2,4");
  assert.deepEqual(load("klona-clone").view("clone", { a: [1, { b: true }] }), { a: [1, { b: true }] });
  assert.equal(load("etag-http").view("etag", "", false), '"0-2jmj7l5rSw0yVb/vlWAYkK/YBwk"');
  assert.equal(load("strip-ansi").view("strip", "\u001b[32mOK\u001b[0m"), "OK");
  assert.equal(load("mime-type-is").view("is_type", "application/vnd.api+json; charset=utf-8", ["html", "+json"]), "application/vnd.api+json");
  assert.equal(load("escape-string-regexp").view("escape", "a+b-c"), "a\\+b\\x2dc");
  assert.equal(load("parse-ms").view("parse", 1337000001.234567).nanoseconds, 567);
  assert.deepEqual(load("hpack-int").view("encode", 1337, 5, 0), [31, 154, 10]);
  assert.equal(load("soundex-en").view("encode", "Ashcraft"), "A261");
  const ham = load("hamming-ecc");
  assert.equal(ham.view("decode", ham.view("encode", 11) ^ 16).data, 11);
  assert.equal(load("murmurhash3-32").view("hash32", "hello", 0), 0x248bfa47);
  assert.equal(load("fnv1a-hash").view("hex", "foobar"), "bf9cf968");
  assert.deepEqual(load("kmp-search").view("find_all", "ABABDABACDABABCABABABABCABAB", "ABABCABAB"), [10, 19]);
  assert.equal(load("crc8-smbus").view("smbus", "123456789"), 0xf4);

  // Batch 45 (v0.6.0 SCXML compound statecharts + packed bitset)
  const ord = load("scxml-order-machine");
  ord.step({ name: "add_item", args: [1200] });
  ord.step({ name: "add_item", args: [3500] });
  ord.step({ name: "checkout" });
  ord.step({ name: "pay_fail" });
  ord.step({ name: "hold" });
  ord.step({ name: "resume" });
  ord.step({ name: "pay_ok" });
  assert.equal(ord.getSnapshot().state, "shipped");
  assert.equal(ord.getSnapshot().done, true);
  assert.equal(ord.view("summary").receipt, 4700);
  assert.equal(ord.view("summary").errCount, 1);

  const tcp = load("tcp-flags-bitset");
  assert.equal(tcp.view("classify", 0x12).kind, "syn_ack");
  assert.equal(tcp.view("classify", 0x29).invalid, true);
  assert.equal(tcp.view("make_syn_ack", true), 0xd2);
  assert.equal(tcp.view("score", [0x02, 0x12, 0x10, 0x00, 0x29]), -11);
});

test("3. Corpus SQLite database (benchmarks.sqlite) contains >=200 permissive libraries with 3-way metrics", () => {
  assert.ok(existsSync(DB_PATH), "corpus/benchmarks.sqlite must exist");
  const db = new DatabaseSync(DB_PATH, { readOnly: true });
  try {
    const integrity = db.prepare("PRAGMA integrity_check").get() as { integrity_check: string };
    assert.equal(integrity.integrity_check, "ok");
    const libCount = (db.prepare("SELECT COUNT(*) AS n FROM libraries").get() as { n: number }).n;
    assert.ok(libCount >= 200, `Expected >=200 libraries in corpus DB, got ${libCount}`);
    const licenses = db.prepare("SELECT DISTINCT license FROM libraries").all() as Array<{ license: string }>;
    const permRe = /^(MIT|ISC|BSD-2-Clause|BSD-3-Clause|Apache-2\.0|PSF-2\.0|CC0|Unlicense)(?: (?:\/|OR) (MIT|ISC|BSD-2-Clause|BSD-3-Clause|Apache-2\.0|PSF-2\.0|CC0|Unlicense))*$/;
    for (const { license } of licenses) {
      assert.match(license, permRe, `Non-permissive license: ${license}`);
    }
    const langs = new Set(
      (db.prepare("SELECT DISTINCT og_lang FROM libraries").all() as Array<{ og_lang: string }>).map((r) => r.og_lang),
    );
    for (const expectedLang of ["JavaScript", "TypeScript", "Python", "Go", "Rust", "C"]) {
      assert.ok(langs.has(expectedLang), `Expected corpus language ${expectedLang}`);
    }
    const benchSlugs = (db.prepare("SELECT COUNT(DISTINCT slug) AS n FROM benchmarks").get() as { n: number }).n;
    assert.equal(benchSlugs, libCount, "Every library must have recorded 3-way benchmarks");
    const optCount = (db.prepare("SELECT COUNT(*) AS n FROM optimizations").get() as { n: number }).n;
    assert.ok(optCount >= 20, `Expected >=20 recorded compiler optimizations, got ${optCount}`);
  } finally {
    db.close();
  }
});

test("4. Native `break`, `continue`, and O(1) string-char `match` switch work identically in compiled LLVM Full-LTO binary", (t) => {
  if (!detectLlvmToolchain().available) {
    t.skip("clang not installed");
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), "ss-break-test-"));
  try {
    const src = readFileSync(join(CORPUS_PORTS, "nats-protocol.verin"), "utf8");
    const { checked } = compile(src, { baseDir: CORPUS_PORTS });
    const exe = join(dir, "nats_native");
    buildNativeBinary(checked, { mode: "fast", kind: "exe", outPath: exe });
    const out = execFileSync(exe, ["--event", "feed:MSG hi 7 5\r\nworld\r\nPING\r\n", "--view", "stats"], {
      encoding: "utf8",
    });
    const parsed = JSON.parse(out.trim());
    assert.equal(parsed.frames_parsed, 2);
    assert.equal(parsed.buffered_bytes, 0);

    // Verify native `continue` + shadowed local capability + O(1) string-char switch in both WASM & LLVM Native
    const contSrc = `
fn sum_odd_hex(fs: str): int {
  total = 0
  for i in 0..fs.len {
    v = match fs.slice(i, i + 1) {
      "0" => 0, "1" => 1, "2" => 2, "3" => 3, "4" => 4,
      "5" => 5, "6" => 6, "7" => 7, "8" => 8, "9" => 9,
      "a" => 10, "b" => 11, "c" => 12, "d" => 13, "e" => 14, "f" => 15,
      _ => -1,
    }
    if v < 0 || v % 2 == 0 { continue }
    total += v
  }
  return total
}
view run(): int = sum_odd_hex("0123456789abcdefz")
state ready { on go() -> done(sum_odd_hex("0123456789abcdefz")) }
final state done(v)
`;
    const c2 = compile(contSrc, { baseDir: CORPUS_PORTS });
    const wLive = createLiveMachine(c2.wasm, {}, { fuelLimit: 1_000_000 });
    assert.equal(wLive.view("run"), 64); // 1+3+5+7+9+11+13+15 = 64
    const exe2 = join(dir, "cont_native");
    buildNativeBinary(c2.checked, { mode: "fast", kind: "exe", outPath: exe2 });
    const out2 = execFileSync(exe2, ["--view", "run"], { encoding: "utf8" });
    assert.equal(JSON.parse(out2.trim()), 64);

    // Verify Wave 8 `type_of(v)` + Wave 9 `math.imul`/`math.rotl`/`math.uadd` in both WASM & LLVM Native
    const wave89Src = `
fn check_waves(): record {
  a = math.imul(2654435761, 2246822519)
  b = math.rotl(2147483649, 1)
  c = math.uadd(4294967295, 5)
  tags = [type_of(null), type_of(true), type_of(42), type_of("hi"), type_of([1]), type_of({ a: 1 })]
  return { imul: a, rotl: b, uadd: c, tags: tags }
}
view run(): record = check_waves()
state ready { on go() -> done(check_waves()) }
final state done(r)
`;
    const c3 = compile(wave89Src, { baseDir: CORPUS_PORTS });
    const w3 = createLiveMachine(c3.wasm, {}, { fuelLimit: 1_000_000 }).view("run");
    const expected89 = {
      imul: Math.imul(2654435761 | 0, 2246822519 | 0) >>> 0,
      rotl: 3,
      uadd: 4,
      tags: ["null", "bool", "number", "string", "list", "record"],
    };
    assert.deepEqual(w3, expected89);
    const exe3 = join(dir, "wave89_native");
    buildNativeBinary(c3.checked, { mode: "fast", kind: "exe", outPath: exe3 });
    const out3 = execFileSync(exe3, ["--view", "run"], { encoding: "utf8" });
    assert.deepEqual(JSON.parse(out3.trim()), expected89);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("5. LLVM Round 4 optimizations (rodata const lists, inline starts/ends/eq, CoW list pop, split.len, slice append) match WASM bit-for-bit", () => {
  const dir = mkdtempSync(join(tmpdir(), "ss-r4-test-"));
  try {
    const src = `
fn r4_check(path: str, hdr: str): record {
  vals = [100, 50, 10, 5, 1]
  syms = ["C", "L", "X", "V", "I"]
  n = 166
  rom = ""
  for i in 0..vals.len {
    v = int(vals[i])
    sym = str(syms[i])
    for _k in 0..4 {
      if n < v { break }
      rom = rom + sym + ""
      n -= v
    }
  }
  parts = path.split("/")
  st: list = []
  for i in 0..parts.len {
    seg = parts[i]
    if seg == "" || seg == "." { continue }
    if seg == ".." {
      if st.len > 0 { st = st.slice(0, st.len - 1) }
    } else {
      st = [...st, seg]
    }
  }
  joined = ""
  for i in 0..st.len {
    if i > 0 { joined = joined + "/" }
    joined = joined + st[i].slice(0, st[i].len)
  }
  return {
    rom: rom,
    cleaned: "/" + joined,
    splitCount: path.split("/").len,
    isHttp: hdr.starts("HTTP/1."),
    isCrlf: hdr.ends("\r\n"),
    notRoot: joined != "",
  }
}
view run(): record = r4_check("/a/b/../c/./d", "HTTP/1.1 200 OK\r\n")
state ready { on go(p: str, h: str) -> done(r4_check(p, h)) }
final state done(r)
`;
    const c = compile(src, { baseDir: CORPUS_PORTS });
    const wLive = createLiveMachine(c.wasm, {}, { fuelLimit: 1_000_000 });
    const wOut = wLive.view("run");
    const expected = {
      rom: "CLXVI",
      cleaned: "/a/c/d",
      splitCount: 7,
      isHttp: true,
      isCrlf: true,
      notRoot: true,
    };
    assert.deepEqual(wOut, expected);

    const exe = join(dir, "r4_native");
    buildNativeBinary(c.checked, { mode: "fast", kind: "exe", outPath: exe });
    const nOut = JSON.parse(
      execFileSync(exe, ["--view", "run"], { encoding: "utf8" }).trim(),
    );
    assert.deepEqual(nOut, expected);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
