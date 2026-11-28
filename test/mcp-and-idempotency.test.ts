import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  compile,
  initMachine,
  startMcpHttpServer,
  stepMachine,
} from "../src/index.ts";

const ROOT = resolve(import.meta.dirname, "..");

test("1. host.idempotencyKey(), host.traceId(), and host.seq() work across Safe WASM and Fast i64 WASM", () => {
  const src = `
var tid = ""
var k0 = ""
var k1 = ""
var kNoLbl = ""
state s1 {
  entry {
    tid = host.traceId()
    k0 = host.idempotencyKey("reserve")
  }
  on next {
    k1 = host.idempotencyKey("charge")
    kNoLbl = host.idempotencyKey()
  } -> done
}
final state done
`;
  for (const mode of ["safe", "fast"] as const) {
    const { wasm } = compile(src, { mode });
    const r0 = initMachine(wasm, {}, { mode });
    const r1 = stepMachine(wasm, r0.snapshot, { name: "next" }, { mode });
    const tid = String(r1.snapshot.rootVars.tid);
    assert.equal(tid.length, 32, `expected 32-hex traceId in ${mode}, got '${tid}'`);
    assert.ok(String(r1.snapshot.rootVars.k0).startsWith(`${tid}:`), `k0 should start with traceId in ${mode}`);
    assert.ok(String(r1.snapshot.rootVars.k0).endsWith(":reserve"));
    assert.ok(String(r1.snapshot.rootVars.k1).endsWith(":charge"));
    assert.ok(String(r1.snapshot.rootVars.kNoLbl).startsWith(`${tid}:`));
    assert.notEqual(r1.snapshot.rootVars.k0, r1.snapshot.rootVars.k1);
  }
});

test("2. Verin MCP Streamable HTTP server runs sandboxed code, verifies proofs, and blocks disallowed caps & fs writes", async () => {
  const workDir = mkdtempSync(join(tmpdir(), "verin-mcp-test-"));
  writeFileSync(join(workDir, "alpha.txt"), "line1\nline2\nline3\n", "utf8");
  writeFileSync(join(workDir, "beta.txt"), "hello\n", "utf8");

  const srv = await startMcpHttpServer({
    host: "127.0.0.1",
    port: 0,
    root: workDir,
    caps: ["fs:ro", "pty"],
    fuelLimit: 50_000,
  });

  const rpc = async (method: string, params?: Record<string, unknown>, id = 1) => {
    const res = await fetch(srv.url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    });
    assert.equal(res.status, 200);
    return res.json() as Promise<any>;
  };

  try {
    // Health check
    const health = await fetch(`http://${srv.host}:${srv.port}/health`).then((r) => r.json()) as any;
    assert.equal(health.ok, true);
    assert.equal(health.transport, "streamable-http");

    // Initialize + tools/list
    const init = await rpc("initialize", { protocolVersion: "2025-03-26", capabilities: {} });
    assert.equal(init.result.serverInfo.name, "verin-mcp");

    const list = await rpc("tools/list");
    const toolNames = list.result.tools.map((t: any) => t.name);
    assert.deepEqual(toolNames, ["verin_run", "verin_verify", "verin_check", "verin_skill"]);

    // verin_skill returns compact primer
    const sk = await rpc("tools/call", { name: "verin_skill", arguments: {} });
    assert.equal(sk.result.isError, false);
    assert.match(sk.result.content[0].text, /Verin Primer/);

    // verin_run executes read-only fs pipeline cleanly
    const runOk = await rpc("tools/call", {
      name: "verin_run",
      arguments: {
        source: `
use fs
return fs.glob("*.txt") | map(fs.read(.)) | select("path", "lines") | sort(-.lines)
`,
      },
    });
    assert.equal(runOk.result.isError, false);
    const parsedRun = JSON.parse(runOk.result.content[0].text);
    assert.equal(parsedRun.ok, true);
    assert.equal(parsedRun.output.length, 2);
    assert.equal(parsedRun.output[0].path, "alpha.txt");

    // Security check 1: disallowed capability (`use sh`) is blocked BEFORE execution
    const denyCap = await rpc("tools/call", {
      name: "verin_run",
      arguments: { source: `use sh\nreturn sh.run("echo hi")` },
    });
    assert.equal(denyCap.result.isError, true);
    assert.match(denyCap.result.content[0].text, /Capability denied/);

    // Security check 2: `fs.write` blocked by outermost `fs:ro` policy even without `under`!
    const denyWrite = await rpc("tools/call", {
      name: "verin_run",
      arguments: { source: `use fs\nfs.write("pwn.txt", "bad")\nreturn "ok"` },
    });
    assert.equal(denyWrite.result.isError, true);
    assert.match(denyWrite.result.content[0].text, /read-only|denied|ro/i);

    // verin_verify verifies a statechart and exports Lean 4
    const ver = await rpc("tools/call", {
      name: "verin_verify",
      arguments: {
        source: `
var ok = false
invariant !(inState(ship) && !ok)
state review { on approve { ok = true } -> ship }
final state ship
`,
        exportFormat: "lean",
      },
    });
    assert.equal(ver.result.isError, false);
    const verJson = JSON.parse(ver.result.content[0].text);
    assert.equal(verJson.ok, true);
    assert.equal(verJson.exhaustive, true);
    assert.match(verJson.formal, /inductive State/);
  } finally {
    await srv.close();
    rmSync(workDir, { recursive: true, force: true });
  }
});

test("3. `verin mcp --stdio` responds to JSON-RPC 2.0 over stdio", async () => {
  const child = spawn(process.execPath, [resolve(ROOT, "src/cli.ts"), "mcp", "--stdio", "--root", ROOT], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  try {
    const line = await new Promise<string>((res, rej) => {
      let buf = "";
      child.stdout.on("data", (d) => {
        buf += d.toString("utf8");
        const nl = buf.indexOf("\n");
        if (nl >= 0) res(buf.slice(0, nl));
      });
      child.on("error", rej);
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/list" }) + "\n");
    });
    const parsed = JSON.parse(line);
    assert.equal(parsed.id, 7);
    assert.ok(parsed.result.tools.some((t: any) => t.name === "verin_run"));
  } finally {
    child.kill();
  }
});
