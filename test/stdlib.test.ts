import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Worker } from "node:worker_threads";
import { compile, initMachine } from "../src/index.ts";

test("1. use sql (node:sqlite) & use kv persist structured data across runs with zero npm dependencies", () => {
  const dir = mkdtempSync(join(tmpdir(), "statescript-sql-"));
  try {
    const src = `
use sql, kv

sql.exec("CREATE TABLE IF NOT EXISTS tasks (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT, done INT)")
sql.exec("INSERT INTO tasks (title, done) VALUES (?, ?)", ["ship v0.2", 0])
sql.exec("INSERT INTO tasks (title, done) VALUES (?, ?)", ["write tests", 1])

rows = sql.query("SELECT title, done FROM tasks ORDER BY id")
openTask = sql.one("SELECT title FROM tasks WHERE done = ?", [0])

kv.set("release", "0.2.0")
hits = kv.incr("hits", 2)
hits = kv.incr("hits", 3)
allKeys = kv.keys()

return {
  rows: rows,
  openTitle: openTask.title,
  release: kv.get("release"),
  hits: hits,
  keys: allKeys,
}
`;

    const { wasm } = compile(src);
    const res1 = initMachine(wasm, {}, { cwd: dir, sqlPath: "app.db", kvPath: "kv.db", allow: ["sql", "kv"] });
    assert.deepEqual(res1.output, {
      rows: [
        { title: "ship v0.2", done: 0 },
        { title: "write tests", done: 1 },
      ],
      openTitle: "ship v0.2",
      release: "0.2.0",
      hits: 5,
      keys: ["hits", "release"],
    });

    // Second run against the same SQLite files proves real disk persistence!
    const readBack = compile(`
use sql, kv
return {
  count: sql.one("SELECT COUNT(*) as n FROM tasks").n,
  hits: kv.get("hits"),
  release: kv.get("release"),
}
`);
    const res2 = initMachine(readBack.wasm, {}, { cwd: dir, sqlPath: "app.db", kvPath: "kv.db", allow: ["sql", "kv"] });
    assert.deepEqual(res2.output, { count: 2, hits: 5, release: "0.2.0" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("2. use web executes live synchronous HTTP GET/POST/stream and enforces SSRF blocklist by default", async () => {
  // 2a. SSRF policy blocks cloud metadata & loopback by default!
  const ssrfSrc = `
use web
return try web.get("http://169.254.169.254/latest/meta-data/")
`;
  const ssrfRes = initMachine(compile(ssrfSrc).wasm, {}, { allow: ["web"] });
  assert.equal((ssrfRes.output as any).ok, false);
  assert.match(String((ssrfRes.output as any).error), /SSRF policy blocked/);

  // 2b. Live HTTP round-trip from StateScript `web.get`/`web.post`/`web.get.stream` to an independent HTTP server thread
  const serverWorker = new Worker(
    `
    const http = require("node:http");
    const { parentPort } = require("node:worker_threads");
    const srv = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c) => body += c);
      req.on("end", () => {
        if (req.url === "/health") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true, engine: "statescript-web-test" }));
        } else if (req.url === "/echo") {
          res.writeHead(200, { "content-type": "text/plain" });
          res.end("echo:" + body);
        } else {
          res.writeHead(404);
          res.end("not found");
        }
      });
    });
    srv.listen(0, "127.0.0.1", () => parentPort.postMessage(srv.address().port));
    parentPort.on("message", () => srv.close(() => process.exit(0)));
    `,
    { eval: true },
  );
  const port = await new Promise<number>((res) => serverWorker.once("message", res));
  try {
    const clientSrc = `
use web, stream
input port: int

h = web.get("http://127.0.0.1:\${port}/health")
e = web.post("http://127.0.0.1:\${port}/echo", "from-web-cap")
chunks = web.get.stream("http://127.0.0.1:\${port}/health", chunkSize: 16) |> stream.lines |> stream.collect

return {
  healthStatus: h.status,
  healthJson: h.json,
  echoText: e.text,
  streamLine: chunks[0],
}
`;
    const { wasm } = compile(clientSrc);
    const res = initMachine(
      wasm,
      { port },
      { allow: ["web", "stream"], webPolicy: { allowHosts: ["127.0.0.1"] } },
    );
    assert.deepEqual(res.output, {
      healthStatus: 200,
      healthJson: { ok: true, engine: "statescript-web-test" },
      echoText: "echo:from-web-cap",
      streamLine: '{"ok":true,"engine":"statescript-web-test"}',
    });
  } finally {
    serverWorker.postMessage("stop");
    await serverWorker.terminate();
  }
});

test("3. expanded fs (glob, mkdir, append, exists, stat, remove), git, clock, rand, json, data.csv, math, crypto.base64", () => {
  const dir = mkdtempSync(join(tmpdir(), "statescript-std-"));
  try {
    mkdirSync(join(dir, "src", "sub"), { recursive: true });
    writeFileSync(join(dir, "src", "a.ts"), "export const a = 1\n", "utf8");
    writeFileSync(join(dir, "src", "sub", "b.ts"), "export const b = 2\n", "utf8");
    writeFileSync(join(dir, "README.md"), "# hi\n", "utf8");

    const src = `
use fs, clock, rand, crypto

tsFiles = fs.glob("src/**/*.ts")
fs.mkdir("out/nested")
fs.write("out/nested/log.txt", "line1\n")
fs.append("out/nested/log.txt", "line2\n")
ex1 = fs.exists("out/nested/log.txt")
st = fs.stat("out/nested/log.txt")
fs.remove("out")
ex2 = fs.exists("out/nested/log.txt")

csvRows = data.csv(<<<csv
name,score
alice,95
bob,88
csv>>>)

enc = json.encode({ a: 1, b: [2, 3] })
dec = json.decode(enc)
b64 = crypto.base64Encode("StateScript")
raw = crypto.base64Decode(b64)

return {
  tsFiles: tsFiles,
  ex1: ex1,
  ex2: ex2,
  statKind: st.kind,
  csvRows: csvRows,
  dec: dec,
  b64: b64,
  raw: raw,
  iso: clock.iso(),
  r1: rand.int(1, 1000),
  u1: rand.uuid(),
  m: math.max(3, 9, 2),
}
`;

    const { wasm } = compile(src);
    const fixedTime = Date.UTC(2026, 10, 26, 10, 0, 0);
    const run1 = initMachine(
      wasm,
      {},
      { cwd: dir, allow: ["fs", "clock", "rand", "crypto"], seed: "det-99", clockNow: () => fixedTime },
    );
    const run2 = initMachine(
      wasm,
      {},
      { cwd: dir, allow: ["fs", "clock", "rand", "crypto"], seed: "det-99", clockNow: () => fixedTime },
    );

    // Deterministic under seed + virtual clock!
    assert.deepEqual(run1.output, run2.output);
    const out = run1.output as any;
    assert.deepEqual(out.tsFiles, ["src/a.ts", "src/sub/b.ts"]);
    assert.equal(out.ex1, true);
    assert.equal(out.ex2, false);
    assert.equal(out.statKind, "file");
    assert.deepEqual(out.csvRows, [
      { name: "alice", score: "95" },
      { name: "bob", score: "88" },
    ]);
    assert.deepEqual(out.dec, { a: 1, b: [2, 3] });
    assert.equal(out.b64, "U3RhdGVTY3JpcHQ=");
    assert.equal(out.raw, "StateScript");
    assert.equal(out.iso, "2026-11-26T10:00:00.000Z");
    assert.equal(out.m, 9);
    assert.match(out.u1, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);

    // Also test `use git` against the real statescript repo!
    const gitSrc = `
use git
st = git.status()
recent = git.log(2)
return { branch: st.branch, logCount: recent.len, hasSha: recent[0].sha.len == 40 }
`;
    const gitRes = initMachine(
      compile(gitSrc).wasm,
      {},
      { cwd: resolve(import.meta.dirname, ".."), allow: ["git"] },
    );
    assert.equal((gitRes.output as any).logCount, 2);
    assert.equal((gitRes.output as any).hasSha, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
