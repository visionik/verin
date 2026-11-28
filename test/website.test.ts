import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createConnection } from "node:net";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { compile, serveTcpWasm, verifyWasm } from "../src/index.ts";

const ROOT = resolve(import.meta.dirname, "..");
const WEBSITE_DIR = resolve(ROOT, "website");
const DIST_DIR = resolve(WEBSITE_DIR, "dist");

test("1. website/build.ts generates static site, docs JSON, 208-port corpus JSON, and browser ESM compiler", async () => {
  execFileSync(process.execPath, [resolve(WEBSITE_DIR, "build.ts")], { cwd: ROOT, stdio: "pipe" });

  for (const rel of [
    "index.html",
    "playground.html",
    "docs.html",
    "corpus.html",
    "favicon.svg",
    "robots.txt",
    "corpus-data.json",
    "docs-data.json",
    "assets/styles.css",
    "assets/site.js",
    "assets/playground.js",
    "assets/docs.js",
    "assets/corpus.js",
    "engine/browser-entry.js",
  ]) {
    assert.ok(existsSync(resolve(DIST_DIR, rel)), `missing built asset: ${rel}`);
  }

  const corpus = JSON.parse(readFileSync(resolve(DIST_DIR, "corpus-data.json"), "utf8"));
  assert.ok(corpus.libraries.length >= 208, `expected >= 208 corpus libraries, got ${corpus.libraries.length}`);
  const docs = JSON.parse(readFileSync(resolve(DIST_DIR, "docs-data.json"), "utf8"));
  assert.ok(docs.docs.length >= 10, `expected >= 10 compiled docs, got ${docs.docs.length}`);

  // Import the built browser-entry.js (using browser shims!) and run a real compile + verify + session + formal export!
  const browserEntry = await import(pathToFileURL(resolve(DIST_DIR, "engine/browser-entry.js")).href);

  // 1a. Verify AI read-only audit pipeline runs over the in-memory browser VFS!
  const auditSrc = `
use fs
policy audit = budget(fuel: 50000, calls: 200, time: 5s), caps(fs: "ro")
return under audit {
  fs.glob("src/**/*.ts") | map(fs.read(.)) | where(.lines > 100) | select("path", "lines") | sort(-.lines) | take(3)
}
`;
  const cAudit = browserEntry.compileInBrowser(auditSrc);
  assert.ok(cAudit.wasmBytes > 500, "compiled .wasm bytes");
  const sAudit = browserEntry.createBrowserSession(cAudit);
  assert.equal(sAudit.live.snapshot.done, true);
  assert.ok(Array.isArray(sAudit.live.snapshot.output), "audit pipeline returned array");
  assert.equal(sAudit.live.snapshot.output.length, 3);
  assert.equal(sAudit.live.snapshot.output[0].path, "src/billing.ts");

  // 1b. Verify statechart + invariant + crash/restore durability + Lean 4/TLA+/Z3 + inline tests!
  const gateSrc = `
var approved = false
view canShip: bool = approved
invariant !(inState(deploying) && !canShip)
eventually inState(live) || inState(aborted)
state review {
  on approve { approved = true } -> deploying
  on reject -> aborted
}
state deploying {
  on ok -> live
}
final state live
final state aborted
test "ships when approved" {
  run = start
  run.send(approve)
  assert run.state == "deploying"
  run.send(ok)
  assert run.state == "live"
}
`;
  const cGate = browserEntry.compileInBrowser(gateSrc);
  const proof = browserEntry.verifyInBrowser(cGate);
  assert.equal(proof.ok, true, `expected proof pass: ${JSON.stringify(proof)}`);
  const tRes = browserEntry.runTestsInBrowser(gateSrc);
  assert.equal(tRes.passed, 1);

  const s1 = browserEntry.createBrowserSession(cGate);
  s1.live.step({ name: "approve" });
  const savedSnap = JSON.parse(JSON.stringify(s1.live.snapshot));
  // Simulate crash & restore from JSON snapshot
  const s2 = browserEntry.createBrowserSession(cGate, {}, savedSnap);
  assert.equal(s2.live.snapshot.state, "deploying");
  assert.equal(s2.live.view("canShip"), true);
  s2.live.step({ name: "ok" });
  assert.equal(s2.live.snapshot.state, "live");

  const formal = browserEntry.formalExportsInBrowser(cGate);
  assert.ok(formal.lean4.includes("inductive State"), "Lean 4 export");
  assert.ok(formal.tlaPlus.includes("MODULE"), "TLA+ export");
  assert.ok(formal.smtLib.includes("check-sat"), "SMT-LIB2 export");
});

test("2. website/server.st compiles, passes verifyWasm, and serves statescript.org over real HTTP/1.1 with traversal protection", async () => {
  const src = readFileSync(resolve(WEBSITE_DIR, "server.st"), "utf8");
  const { wasm } = compile(src, { baseDir: WEBSITE_DIR, mode: "safe" });
  assert.ok(wasm.byteLength < 20_000, `expected compact server .wasm, got ${wasm.byteLength}B`);

  const proof = verifyWasm(wasm, { maxDepth: 4, maxStates: 60 });
  assert.equal(proof.ok, true, `server verifyWasm failed: ${JSON.stringify(proof)}`);

  const srv = await serveTcpWasm(wasm, {
    host: "127.0.0.1",
    port: 0,
    hostOptions: { cwd: DIST_DIR, fuelLimit: 20_000_000 },
  });
  try {
    const base = `http://127.0.0.1:${srv.port}`;

    const rHome = await fetch(`${base}/`, { headers: { Connection: "close" } });
    assert.equal(rHome.status, 200);
    assert.match(rHome.headers.get("content-type") ?? "", /text\/html/);
    assert.equal(rHome.headers.get("x-powered-by"), "StateScript-WASM");
    assert.match(rHome.headers.get("cache-control") ?? "", /s-maxage=3600/);
    const homeHtml = await rHome.text();
    assert.match(homeHtml, /Software AI agents can write/);

    const rPg = await fetch(`${base}/playground`, { headers: { Connection: "close" } });
    assert.equal(rPg.status, 200);
    assert.match(await rPg.text(), /Live Telemetry HUD/);

    const rDocs = await fetch(`${base}/docs`, { headers: { Connection: "close" } });
    assert.equal(rDocs.status, 200);
    assert.match(await rDocs.text(), /docs-search/);

    const rCorpus = await fetch(`${base}/corpus`, { headers: { Connection: "close" } });
    assert.equal(rCorpus.status, 200);
    assert.match(await rCorpus.text(), /corpus-tbody/);

    const rCss = await fetch(`${base}/assets/styles.css`, { headers: { Connection: "close" } });
    assert.equal(rCss.status, 200);
    assert.match(rCss.headers.get("content-type") ?? "", /text\/css/);

    const rEng = await fetch(`${base}/engine/browser-entry.js`, { headers: { Connection: "close" } });
    assert.equal(rEng.status, 200);
    assert.match(rEng.headers.get("content-type") ?? "", /application\/javascript/);

    const rHealth = await fetch(`${base}/health`, { headers: { Connection: "close" } });
    assert.equal(rHealth.status, 200);
    const health = await rHealth.json();
    assert.equal(health.ok, true);
    assert.equal(health.sandbox, "fs:ro");

    // Security check: raw wire path traversal must be rejected with 403 Forbidden!
    const rawTrav = await new Promise<string>((res, rej) => {
      const sock = createConnection({ host: "127.0.0.1", port: srv.port }, () => {
        sock.write("GET /../server.st HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n");
      });
      let out = "";
      sock.setEncoding("utf8");
      sock.on("data", (d) => (out += d));
      sock.on("end", () => res(out));
      sock.on("error", rej);
    });
    assert.match(rawTrav, /^HTTP\/1\.1 403 Forbidden/);

    const r404 = await fetch(`${base}/does-not-exist`, { headers: { Connection: "close" } });
    assert.equal(r404.status, 404);
  } finally {
    await srv.close();
  }
});
