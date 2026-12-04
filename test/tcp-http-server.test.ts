import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createConnection } from "node:net";
import { dirname, resolve } from "node:path";
import { compile, serveTcpWasm, verifyWasm } from "../src/index.ts";

const EXAMPLE_PATH = resolve(import.meta.dirname, "../examples/12-tcp-http-server.verin");
const BASE_DIR = dirname(EXAMPLE_PATH);

function sendRawTcp(port: number, chunks: string[], delayMs = 0): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    const sock = createConnection({ host: "127.0.0.1", port }, async () => {
      try {
        for (const ch of chunks) {
          sock.write(ch, "utf8");
          if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
        }
      } catch (err) {
        reject(err);
      }
    });
    let out = "";
    sock.setEncoding("utf8");
    sock.on("data", (d) => {
      out += d;
    });
    sock.on("end", () => resolvePromise(out));
    sock.on("error", reject);
  });
}

test("1. examples/12-tcp-http-server.verin compiles to tiny .wasm and passes real HTTP/1.1 fetch (GET /, /health, POST /echo, 404)", async () => {
  const src = readFileSync(EXAMPLE_PATH, "utf8");
  const { wasm } = compile(src, { baseDir: BASE_DIR });
  // Compact standalone WASM including pure-Verin u8x32 SIMD std/str + linear-memory runtime
  assert.ok(wasm.byteLength < 64_000, `expected compact WASM binary, got ${wasm.byteLength}B`);

  const srv = await serveTcpWasm(wasm, { port: 0 });
  try {
    const base = `http://127.0.0.1:${srv.port}`;

    const r1 = await fetch(`${base}/`, { headers: { Connection: "close" } });
    assert.equal(r1.status, 200);
    assert.match(await r1.text(), /Hello from StateScript HTTP\/1\.1 over raw TCP! \(conn req #1\)/);

    const r2 = await fetch(`${base}/health`, { headers: { Connection: "close" } });
    assert.equal(r2.status, 200);
    assert.equal(r2.headers.get("content-type"), "application/json");
    assert.deepEqual(await r2.json(), { ok: true, transport: "raw-tcp", engine: "statescript-wasm" });

    const r3 = await fetch(`${base}/echo`, {
      method: "POST",
      headers: { "Content-Type": "text/plain", Connection: "close" },
      body: "hello-statescript",
    });
    assert.equal(r3.status, 200);
    assert.equal(await r3.text(), "echo:hello-statescript");

    const r4 = await fetch(`${base}/nope`, { headers: { Connection: "close" } });
    assert.equal(r4.status, 404);
    assert.match(await r4.text(), /Not Found: GET \/nope/);
  } finally {
    await srv.close();
  }
});

test("2. StateScript TCP HTTP/1.1 server survives brutal 1-byte TCP fragmentation (headers + POST body)", async () => {
  const src = readFileSync(EXAMPLE_PATH, "utf8");
  const { wasm } = compile(src, { baseDir: BASE_DIR });
  const srv = await serveTcpWasm(wasm, { port: 0 });
  try {
    const rawReq =
      "POST /echo HTTP/1.1\r\nHost: localhost\r\nContent-Length: 11\r\nConnection: close\r\n\r\nchunked-ok!";
    const oneByteChunks = rawReq.split("");
    const resp = await sendRawTcp(srv.port, oneByteChunks, 1);
    assert.match(resp, /^HTTP\/1\.1 200 OK\r\n/);
    assert.match(resp, /Content-Length: 16\r\n/);
    assert.ok(resp.endsWith("\r\n\r\necho:chunked-ok!"), `unexpected response: ${JSON.stringify(resp)}`);
  } finally {
    await srv.close();
  }
});

test("3. StateScript TCP HTTP/1.1 server supports persistent keep-alive connections and rejects malformed requests with 400", async () => {
  const src = readFileSync(EXAMPLE_PATH, "utf8");
  const { wasm } = compile(src, { baseDir: BASE_DIR });
  const srv = await serveTcpWasm(wasm, { port: 0 });
  try {
    // Two requests on ONE keep-alive TCP socket: first keeps open (#1), second closes (#2)
    const keepAliveResp = await sendRawTcp(
      srv.port,
      [
        "GET / HTTP/1.1\r\nHost: localhost\r\n\r\n",
        "GET / HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
      ],
      15,
    );
    assert.match(keepAliveResp, /\(conn req #1\)/);
    assert.match(keepAliveResp, /\(conn req #2\)/);
    assert.match(keepAliveResp, /Connection: keep-alive/);
    assert.match(keepAliveResp, /Connection: close/);

    // Malformed request line -> ABNF grammar rejects -> 400 Bad Request + close
    const badResp = await sendRawTcp(srv.port, ["GARBAGE_NOT_HTTP\r\n\r\n"]);
    assert.match(badResp, /^HTTP\/1\.1 400 Bad Request\r\n/);
  } finally {
    await srv.close();
  }
});

test("4. TcpHttpServer passes exhaustive safety verification and enforces idle TCP timeout", async () => {
  const src = readFileSync(EXAMPLE_PATH, "utf8");
  const { wasm } = compile(src, { baseDir: BASE_DIR });

  const checkRes = verifyWasm(wasm, { maxDepth: 6 });
  assert.equal(checkRes.ok, true);

  // Verify real idle timer closes an inactive TCP socket cleanly
  const fastTimeoutSrc = src.replace("after 15s", "after 60ms");
  const { wasm: fastWasm } = compile(fastTimeoutSrc, { baseDir: BASE_DIR });
  const srv = await serveTcpWasm(fastWasm, { port: 0 });
  try {
    const start = Date.now();
    const closed = await new Promise<boolean>((resolvePromise, reject) => {
      const sock = createConnection({ host: "127.0.0.1", port: srv.port });
      sock.on("end", () => resolvePromise(true));
      sock.on("close", () => resolvePromise(true));
      sock.on("error", reject);
    });
    assert.equal(closed, true);
    assert.ok(Date.now() - start >= 40, "expected socket to stay open until idle timer fired");
  } finally {
    await srv.close();
  }
});
