import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import http from "node:http";
import http2 from "node:http2";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { buildNativeBinary, check, parse, resolveProgramImports } from "../src/index.ts";

const ROOT = resolve(import.meta.dirname, "..");

function http1Get(port: number, reqPath: string, headers: Record<string, string> = {}): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolvePromise, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: reqPath, method: "GET", headers }, (res) => {
      let body = "";
      res.on("data", (d) => { body += d.toString("utf8"); });
      res.on("end", () => resolvePromise({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

function h2Get(client: http2.ClientHttp2Session, reqPath: string, extra: Record<string, string> = {}): Promise<{ status: number; headers: http2.IncomingHttpHeaders; body: string }> {
  return new Promise((resolvePromise, reject) => {
    const req = client.request({ ":path": reqPath, ":method": "GET", ...extra });
    let headers: http2.IncomingHttpHeaders = {};
    let body = "";
    req.on("response", (h) => { headers = h; });
    req.on("data", (d) => { body += d.toString("utf8"); });
    req.on("end", () => resolvePromise({ status: Number(headers[":status"] ?? 0), headers, body }));
    req.on("error", reject);
    req.end();
  });
}

test("standalone native Verin website/native-server.verin serves HTTP/1.1 + HTTP/2 (h2c) + Accept: text/markdown with zero Node.js", async () => {
  const dir = mkdtempSync(join(tmpdir(), "verin-web-native-"));
  const binPath = join(dir, "verin-web");
  let proc: ReturnType<typeof spawn> | null = null;

  try {
    const srcPath = resolve(ROOT, "website/native-server.verin");
    const parsed = resolveProgramImports(parse(readFileSync(srcPath, "utf8")), { baseDir: dirname(srcPath) });
    const checked = check(parsed);
    const errs = checked.diagnostics.filter((d) => d.severity === "error");
    assert.equal(errs.length, 0, `check errors: ${JSON.stringify(errs)}`);

    buildNativeBinary(checked, {
      outPath: binPath,
      kind: "app",
      mode: "fast",
      lto: "thin",
      allowCapabilities: ["os", "fs", "net"],
    });

    // Security audit: not granted `proc`, so ELF must link ZERO fork/execvp symbols!
    const syms = execFileSync("nm", ["-u", binPath], { encoding: "utf8" });
    for (const forbidden of ["fork", "execvp"]) {
      assert.equal(new RegExp(`\\b${forbidden}(@|$)`, "m").test(syms), false, `native server unexpectedly links ${forbidden}`);
    }

    // Launch standalone native binary on ephemeral port 0
    proc = spawn(binPath, ["--root", resolve(ROOT, "website/dist"), "--host", "127.0.0.1", "--port", "0"], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    const boundPort = await new Promise<number>((resolvePort, rejectPort) => {
      let out = "";
      let err = "";
      const timer = setTimeout(() => rejectPort(new Error(`server startup timeout; stdout=${out} stderr=${err}`)), 5000);
      proc!.stdout!.on("data", (d) => {
        out += d.toString("utf8");
        const m = out.match(/READY http:\/\/127\.0\.0\.1:(\d+)/);
        if (m) {
          clearTimeout(timer);
          resolvePort(Number(m[1]));
        }
      });
      proc!.stderr!.on("data", (d) => { err += d.toString("utf8"); });
      proc!.on("exit", (code) => { clearTimeout(timer); rejectPort(new Error(`server exited ${code}: ${err}`)); });
    });

    // 1. HTTP/1.1 /health
    const h1Health = await http1Get(boundPort, "/health");
    assert.equal(h1Health.status, 200);
    assert.equal(JSON.parse(h1Health.body).engine, "verin-llvm-native");
    assert.equal(JSON.parse(h1Health.body).protocol, "http/1.1");

    // 2. HTTP/1.1 HTML + Vary: Accept + Link header
    const h1Html = await http1Get(boundPort, "/");
    assert.equal(h1Html.status, 200);
    assert.ok(String(h1Html.headers["content-type"]).includes("text/html"));
    assert.equal(h1Html.headers["vary"], "Accept");
    assert.ok(String(h1Html.headers["link"]).includes("api-catalog"));

    // 3. HTTP/1.1 Accept: text/markdown negotiation
    const h1Md = await http1Get(boundPort, "/", { Accept: "text/markdown" });
    assert.equal(h1Md.status, 200);
    assert.ok(String(h1Md.headers["content-type"]).includes("text/markdown"));
    assert.ok(Number(h1Md.headers["x-markdown-tokens"]) > 100);
    assert.ok(h1Md.body.includes("# Verin"));

    // 4. Path traversal defense -> 403
    const h1Trav = await http1Get(boundPort, "/..%2fetc/passwd");
    assert.equal(h1Trav.status, 403);

    // 5. Real RFC 9113 HTTP/2 (h2c) multiplexed requests!
    const h2Client = http2.connect(`http://127.0.0.1:${boundPort}`);
    try {
      const [rHealth, rMd, rLlms] = await Promise.all([
        h2Get(h2Client, "/health"),
        h2Get(h2Client, "/", { accept: "text/markdown" }),
        h2Get(h2Client, "/llms.txt"),
      ]);
      assert.equal(rHealth.status, 200);
      assert.equal(JSON.parse(rHealth.body).protocol, "h2");
      assert.equal(rMd.status, 200);
      assert.ok(String(rMd.headers["content-type"]).includes("text/markdown"));
      assert.ok(Number(rMd.headers["x-markdown-tokens"]) > 100);
      assert.equal(rLlms.status, 200);
      assert.ok(rLlms.body.includes("Verin"));
    } finally {
      h2Client.close();
    }

    // 6. Live /api/stats reflects both H1 & H2 traffic
    const statsRes = await http1Get(boundPort, "/api/stats");
    assert.equal(statsRes.status, 200);
    const stats = JSON.parse(statsRes.body);
    assert.equal(stats.engine, "verin-llvm-native");
    assert.ok(stats.h1 >= 4, `expected h1 >= 4, got ${stats.h1}`);
    assert.ok(stats.h2 >= 3, `expected h2 >= 3, got ${stats.h2}`);
  } finally {
    if (proc) proc.kill("SIGTERM");
    rmSync(dir, { recursive: true, force: true });
  }
});
