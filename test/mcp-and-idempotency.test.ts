import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  compile,
  handleMcpJsonRpc,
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
    assert.deepEqual(toolNames, ["verin_run", "verin_verify", "verin_check", "verin_diff", "verin_trace", "verin_skill"]);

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
return fs.glob("*.txt") |> map(fs.read(.)) |> select("path", "lines") |> sort(-.lines)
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

test("4. MCP HTTP DDoS guard blocks rate floods, batch amplification, concurrency floods, oversized payloads, Slowloris, output bombs, and fuel amplification", async () => {
  const srv = await startMcpHttpServer({
    host: "127.0.0.1",
    port: 0,
    rateLimitRps: 0.1, // practically no refill during test
    rateLimitBurst: 5,
    maxConcurrent: 1,
    maxBodyBytes: 1024,
    maxSourceBytes: 512,
    maxOutputBytes: 1024,
    maxBatchSize: 3,
    maxEvents: 3,
    bodyTimeoutMs: 120,
    fuelLimit: 500,
  });

  const postRaw = (body: string, headers: Record<string, string> = {}) =>
    fetch(srv.url, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body,
    });

  try {
    // 1. Oversized Content-Length -> 413 immediately (consumes 1 token: 4 left)
    const r413 = await postRaw(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping", pad: "x".repeat(1200) }));
    assert.equal(r413.status, 413);

    // 2. Oversized batch (> maxBatchSize=3) -> 400 (consumes 1 token: 3 left)
    const bigBatch = Array.from({ length: 4 }, (_, i) => ({ jsonrpc: "2.0", id: i + 1, method: "ping" }));
    const rBatch400 = await postRaw(JSON.stringify(bigBatch));
    assert.equal(rBatch400.status, 400);

    // 3. Output bomb (`s = s + s` doubling to 64 KB with tiny fuel!) -> bounded <= maxOutputBytes (consumes 1 token: 2 left)
    const rBomb = await postRaw(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "verin_run",
          arguments: {
            source: `s = "aaaaaaaaaaaaaaaa"\nfor i in 0..12 { s = s + s }\nreturn s`,
          },
        },
      }),
    );
    assert.equal(rBomb.status, 200);
    const bombJson = (await rBomb.json()) as any;
    assert.equal(bombJson.result.isError, true);
    const bombText: string = bombJson.result.content[0].text;
    assert.ok(Buffer.byteLength(bombText, "utf8") <= 1024, `expected bounded output <=1024B, got ${bombText.length}`);
    assert.match(bombText, /outputTruncated/);

    // 4. Multi-event maxEvents cap -> rejected cleanly (consumes 1 token: 1 left)
    const rEvCap = await postRaw(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "verin_run",
          arguments: {
            source: `state s { on tick -> s }`,
            events: [{ name: "tick" }, { name: "tick" }, { name: "tick" }, { name: "tick" }],
          },
        },
      }),
    );
    assert.equal(rEvCap.status, 200);
    const evCapJson = (await rEvCap.json()) as any;
    assert.equal(evCapJson.result.isError, true);
    assert.match(evCapJson.result.content[0].text, /maxEvents/);

    // 5. Batch amplification (size 3 needs 3 tokens, only 1 left!) -> 429 Too Many Requests + Retry-After
    const rBatch429 = await postRaw(
      JSON.stringify([
        { jsonrpc: "2.0", id: 10, method: "ping" },
        { jsonrpc: "2.0", id: 11, method: "ping" },
        { jsonrpc: "2.0", id: 12, method: "ping" },
      ]),
    );
    assert.equal(rBatch429.status, 429);
    assert.ok(Number(rBatch429.headers.get("retry-after")) >= 1);

    // 6. Spoofed X-Forwarded-For does NOT bypass IP rate limit when trustProxy=false -> still 429
    const rSpoof = await postRaw(JSON.stringify({ jsonrpc: "2.0", id: 13, method: "ping" }), {
      "X-Forwarded-For": "203.0.113.99",
    });
    assert.equal(rSpoof.status, 429);

    // 7. Health endpoint reflects live stats & limits
    const health = (await fetch(`http://${srv.host}:${srv.port}/health`).then((r) => r.json())) as any;
    assert.equal(health.ok, true);
    assert.equal(health.limits.maxBodyBytes, 1024);
    assert.equal(health.stats.rejectedPayload, 1);
    assert.equal(health.stats.rejectedBatch, 1);
    assert.ok(health.stats.rejectedRateLimit >= 2);
  } finally {
    await srv.close();
  }

  // Separate server with higher burst to test Concurrency 503 + Slowloris 408 + Monotonic Multi-Event Fuel
  const srv2 = await startMcpHttpServer({
    host: "127.0.0.1",
    port: 0,
    rateLimitRps: 1000,
    rateLimitBurst: 1000,
    maxConcurrent: 1,
    bodyTimeoutMs: 120,
    fuelLimit: 80,
  });
  try {
    // 8. Slowloris trickle socket holds concurrency slot 1 -> concurrent request gets 503, then Slowloris gets 408!
    const slowlorisPromise = new Promise<string>((resolveSock) => {
      const sock = createConnection({ host: srv2.host, port: srv2.port }, () => {
        sock.write(
          `POST /mcp HTTP/1.1\r\nHost: ${srv2.host}\r\nContent-Type: application/json\r\nContent-Length: 50\r\n\r\n{`,
        );
      });
      let data = "";
      sock.on("data", (d) => { data += d.toString("utf8"); });
      sock.on("close", () => resolveSock(data));
      sock.on("error", () => resolveSock(data));
    });

    // Give slowloris 25ms to enter active slot, then fire second request -> must hit 503!
    await new Promise((r) => setTimeout(r, 25));
    const r503 = await fetch(srv2.url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 20, method: "ping" }),
    });
    assert.equal(r503.status, 503);

    const slowResp = await slowlorisPromise;
    assert.match(slowResp, /408 Request Timeout/);

    // 9. Monotonic fuel cap across multiple events (each event burns ~40 fuel; 3 events must hit 80 cap!)
    const rFuel = await fetch(srv2.url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 21,
        method: "tools/call",
        params: {
          name: "verin_run",
          arguments: {
            source: `
var s = 0
state loop {
  on work {
    for i in 0..30 { s = s + 1 }
  } -> loop
}
`,
            events: [{ name: "work" }, { name: "work" }, { name: "work" }],
          },
        },
      }),
    });
    assert.equal(rFuel.status, 200);
    const fuelJson = (await rFuel.json()) as any;
    assert.equal(fuelJson.result.isError, true);
    assert.match(fuelJson.result.content[0].text, /fuel/i);

    const st2 = srv2.stats();
    assert.equal(st2.rejectedConcurrency, 1);
    assert.equal(st2.rejectedTimeout, 1);
    assert.equal(st2.activeRequests, 0);
  } finally {
    await srv2.close();
  }
});

test("5. MCP source/script/code aliases, empty-source rejection, verify explanation, and math.round(x, decimals)", () => {
  // 1. `script` and `code` aliases execute cleanly instead of silently running empty source
  const rScript = handleMcpJsonRpc({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "verin_run", arguments: { script: "return math.round(201.64, 1)" } },
  });
  assert.equal((rScript?.result as any).isError, false);
  const pScript = JSON.parse((rScript?.result as any).content[0].text);
  assert.equal(pScript.ok, true);
  assert.equal(pScript.output, 201.6);

  const rCode = handleMcpJsonRpc({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: { name: "verin_check", arguments: { code: "return 1 + 2" } },
  });
  assert.equal((rCode?.result as any).isError, false);

  // 2. Missing/empty source returns isError: true instead of silent { ok: true, output: null }
  const rEmpty = handleMcpJsonRpc({
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: { name: "verin_run", arguments: { wrongKey: "return 42" } },
  });
  assert.equal((rEmpty?.result as any).isError, true);
  assert.match((rEmpty?.result as any).content[0].text, /Missing non-empty 'code'/);
  assert.match((rEmpty?.result as any).content[0].text, /wrongKey/);

  // 3. verin_verify includes plain-English explanation on failure
  const rVer = handleMcpJsonRpc({
    jsonrpc: "2.0",
    id: 4,
    method: "tools/call",
    params: {
      name: "verin_verify",
      arguments: {
        source: `
var ok = false
invariant !(inState(done) && !ok)
state start { on go -> done }
final state done
`,
      },
    },
  });
  assert.equal((rVer?.result as any).isError, true);
  const pVer = JSON.parse((rVer?.result as any).content[0].text);
  assert.equal(pVer.ok, false);
  assert.match(String(pVer.explanation ?? ""), /go/);

  // 4. Fast i64 WASM parity on math.round(x, decimals)
  const fastSrc = `
view r1: float = math.round(201.64, 1)
view r0: float = math.round(201.64)
final state idle
`;
  const { wasm: fastWasm } = compile(fastSrc, { mode: "fast" });
  const rFast = initMachine(fastWasm);
  assert.equal(rFast.views.r1, 201.6);
  assert.equal(rFast.views.r0, 202);
});

test("6. MCP verin_diff flags breaking state removal & capability escalation and confirms safe upgrades", () => {
  const v1 = `
use fs
var approved = false
invariant !(inState(done) && !approved)
state review {
  on approve { approved = true } -> done
}
final state done
`;
  const v2Breaking = `
use fs, sh
var approved = false
state ship {
  on go { approved = true } -> done
}
final state done
`;
  const rBad = handleMcpJsonRpc({
    jsonrpc: "2.0",
    id: 50,
    method: "tools/call",
    params: { name: "verin_diff", arguments: { oldSource: v1, newSource: v2Breaking } },
  });
  assert.equal((rBad?.result as any).isError, false);
  const pBadRaw = (rBad?.result as any).content[0].text as string;
  assert.ok(!pBadRaw.includes("\n  "), "compact JSON by default");
  const pBad = JSON.parse(pBadRaw);
  assert.equal(pBad.ok, true);
  assert.equal(pBad.compatible, false);
  assert.equal(pBad.diff, undefined, "compact mode omits duplicate structured diff");
  assert.match(String(pBad.summary), /CAPABILITY_ESCALATION|STATE_REMOVED/);

  const rBadJson = handleMcpJsonRpc({
    jsonrpc: "2.0",
    id: 500,
    method: "tools/call",
    params: { name: "verin_diff", arguments: { old: v1, new: v2Breaking, format: "json" } },
  });
  const pBadJson = JSON.parse((rBadJson?.result as any).content[0].text);
  assert.ok(pBadJson.diff.capabilities.added.includes("sh"));
  assert.ok(pBadJson.diff.states.removed.includes("review"));

  const v2Safe = `
use fs
var approved = false
invariant !(inState(done) && !approved)
state review {
  on approve { approved = true } -> done
  on cancel -> cancelled
}
final state done
final state cancelled
`;
  const rOk = handleMcpJsonRpc({
    jsonrpc: "2.0",
    id: 51,
    method: "tools/call",
    params: { name: "verin_diff", arguments: { before: v1, after: v2Safe } },
  });
  assert.equal((rOk?.result as any).isError, false);
  const pOk = JSON.parse((rOk?.result as any).content[0].text);
  assert.equal(pOk.ok, true);
  assert.equal(pOk.compatible, true);
});

test("7. MCP tools/list advertises capability-aware annotations (readOnlyHint, destructiveHint, openWorldHint)", () => {
  const roResp = handleMcpJsonRpc({ jsonrpc: "2.0", id: 60, method: "tools/list" }, { caps: ["fs:ro"] });
  const roTools = (roResp?.result as any).tools as Array<{ name: string; annotations: Record<string, boolean> }>;
  const runRo = roTools.find((t) => t.name === "verin_run")!;
  assert.deepEqual(runRo.annotations, {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  });
  for (const name of ["verin_verify", "verin_check", "verin_diff", "verin_skill"]) {
    const t = roTools.find((x) => x.name === name)!;
    assert.equal(t.annotations.readOnlyHint, true);
    assert.equal(t.annotations.destructiveHint, false);
  }

  const rwResp = handleMcpJsonRpc({ jsonrpc: "2.0", id: 61, method: "tools/list" }, { caps: ["fs:rw", "web"] });
  const rwTools = (rwResp?.result as any).tools as Array<{ name: string; annotations: Record<string, boolean> }>;
  const runRw = rwTools.find((t) => t.name === "verin_run")!;
  assert.deepEqual(runRw.annotations, {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: true,
  });

  // Also test verin_trace MCP tool (compact default + format: "json") and verin_run with trace: true
  const traceCode = `
var n = 0
state a {
  on bump(k) { n += k } -> wait
}
state wait {
  after 5s -> done(n)
}
final state done(v)
`;
  const traceResp = handleMcpJsonRpc({
    jsonrpc: "2.0",
    id: 62,
    method: "tools/call",
    params: {
      name: "verin_trace",
      arguments: {
        source: traceCode,
        events: [{ name: "bump", args: [7] }, { name: "@timer" }],
      },
    },
  });
  assert.equal((traceResp?.result as any).isError, false);
  const trPayload = JSON.parse((traceResp?.result as any).content[0].text);
  assert.equal(trPayload.ok, true);
  assert.equal(trPayload.finalState, "done");
  assert.equal(trPayload.report, undefined, "compact mode omits duplicate report JSON");
  assert.match(String(trPayload.timeline), /@timer\(after 5s\)/);

  const traceJsonResp = handleMcpJsonRpc({
    jsonrpc: "2.0",
    id: 63,
    method: "tools/call",
    params: {
      name: "verin_run",
      arguments: {
        code: traceCode,
        events: [{ name: "bump", args: [7] }, { name: "@timer" }],
        trace: true,
        format: "json",
      },
    },
  });
  assert.equal((traceJsonResp?.result as any).isError, false);
  const trJson = JSON.parse((traceJsonResp?.result as any).content[0].text);
  assert.equal(trJson.ok, true);
  assert.equal(trJson.report.finalState, "done");
  assert.equal(trJson.report.finalVars.n, 7);

  // Verify compactTools hides duplicate verin_trace from tools/list while still dispatching it
  const compactList = handleMcpJsonRpc({ jsonrpc: "2.0", id: 64, method: "tools/list" }, { compactTools: true });
  const compactNames = ((compactList?.result as any).tools as Array<{ name: string }>).map((t) => t.name);
  assert.equal(compactNames.includes("verin_trace"), false);
  assert.equal(compactNames.includes("verin_run"), true);

  // Verify paused SCXML verin_run exposes clean user `vars` without leaking internal __scxml_* registers
  const scxmlResp = handleMcpJsonRpc({
    jsonrpc: "2.0",
    id: 65,
    method: "tools/call",
    params: {
      name: "verin_run",
      arguments: {
        source: `
var count = 0
state flow {
  initial state a { on go { count += 1; raise bumped() } -> b }
  state b { on bumped { count += 10 } }
}
`,
        events: [{ name: "go" }],
      },
    },
  });
  const scxmlPayload = JSON.parse((scxmlResp?.result as any).content[0].text);
  assert.equal(scxmlPayload.ok, true);
  assert.equal(scxmlPayload.state, "flow.b");
  assert.deepEqual(scxmlPayload.vars, { count: 11 });
  assert.equal("__scxml_iq" in scxmlPayload.vars, false);
});
