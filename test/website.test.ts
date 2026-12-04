import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http2 from "node:http2";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { compile, decodeFrame, encodeFrame, generateMarkdownDocs, serveTcpWasm, verifyWasm } from "../src/index.ts";

const ROOT = resolve(import.meta.dirname, "..");
const WEBSITE_DIR = resolve(ROOT, "website");
const DIST_DIR = resolve(WEBSITE_DIR, "dist");

test("1. website/build.ts generates static site, docs JSON, 208-port corpus JSON, and browser ESM compiler", async () => {
  execFileSync(process.execPath, [resolve(WEBSITE_DIR, "build.ts")], { cwd: ROOT, stdio: "pipe" });

  for (const rel of [
    "index.html",
    "playground.html",
    "docs.html",
    "faq.html",
    "docs/faq.html",
    "docs/intro.html",
    "corpus.html",
    "evals.html",
    "stats.html",
    "llms.txt",
    "llms-full.txt",
    "index.md",
    "evals.md",
    "corpus.md",
    "faq.md",
    "docs.md",
    "docs/agent-primer.md",
    "docs/intro.md",
    "playground.md",
    "stats.md",
    "favicon.svg",
    "og-card.svg",
    "robots.txt",
    "sitemap.xml",
    "openapi.json",
    ".well-known/api-catalog",
    ".well-known/agent-skills/index.json",
    ".well-known/agent-skills/verin/SKILL.md",
    "corpus-data.json",
    "docs-data.json",
    "assets/styles.css",
    "assets/site.js",
    "assets/highlight.js",
    "assets/playground.js",
    "assets/docs.js",
    "assets/corpus.js",
    "assets/stats.js",
    "engine/browser-entry.js",
    "engine/shims/browser-init.js",
    "engine/shims/node-crypto.js",
  ]) {
    assert.ok(existsSync(resolve(DIST_DIR, rel)), `missing built asset: ${rel}`);
  }

  for (const rel of [
    "engine/browser-entry.js",
  ]) {
    assert.ok(existsSync(resolve(DIST_DIR, rel)));
  }

  // Regression guard: ensure ZERO unshimmed `node:*` ESM imports leak into browser engine modules
  // (browsers block `node:perf_hooks`, `node:fs`, etc. with CORS / ERR_FAILED on verin-lang.org/playground).
  const engineDir = resolve(DIST_DIR, "engine");
  for (const f of readdirSync(engineDir).filter((n) => n.endsWith(".js"))) {
    const code = readFileSync(resolve(engineDir, f), "utf8");
    const leaked = code.match(/(?:from|import\s*\()\s*["']node:[^"']+["']/g);
    assert.equal(leaked, null, `unshimmed Node builtin import leaked into browser module engine/${f}: ${leaked?.join(", ")}`);
  }

  // Verify BrowserBuffer shim implements readUInt32BE (regression test for Playground "Try Live" hash.readUInt32BE error)
  const shimCheck = execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
      delete globalThis.Buffer;
      const entry = await import(${JSON.stringify(pathToFileURL(resolve(DIST_DIR, "engine/browser-entry.js")).href)});
      const cryptoShim = await import(${JSON.stringify(pathToFileURL(resolve(DIST_DIR, "engine/shims/node-crypto.js")).href)});
      if (globalThis.Buffer?.name !== "BrowserBuffer") throw new Error("expected BrowserBuffer");
      const digest = cryptoShim.createHash("sha256").update("statescript").digest();
      const u32 = digest.readUInt32BE(0);
      if (typeof u32 !== "number" || !Number.isFinite(u32)) throw new Error("invalid readUInt32BE");
      const c = entry.compileInBrowser("var x = 1\\nstate s { on go { x += 1 } -> done }\\nfinal state done");
      const s = entry.createBrowserSession(c);
      s.live.step({ name: "go" });
      if (s.live.snapshot.state !== "done") throw new Error("expected done state");
      `,
    ],
    { cwd: ROOT, stdio: "pipe" },
  );
  assert.ok(shimCheck !== undefined);

  const corpus = JSON.parse(readFileSync(resolve(DIST_DIR, "corpus-data.json"), "utf8"));
  assert.ok(corpus.libraries.length >= 208, `expected >= 208 corpus libraries, got ${corpus.libraries.length}`);
  assert.ok(Number(corpus.summary.medWasmRatio) > 0, "expected WASM vs OG median ratio in corpus summary");
  assert.ok(typeof corpus.summary.beatOgWasm === "number", "expected beatOgWasm count in corpus summary");
  for (const slug of ["gobreaker", "ws-frame", "redis-server", "trie-autocomplete"]) {
    const bundlePath = resolve(DIST_DIR, "corpus-src", `${slug}.json`);
    assert.ok(existsSync(bundlePath), `missing corpus side-by-side bundle: ${slug}.json`);
    const b = JSON.parse(readFileSync(bundlePath, "utf8"));
    assert.ok(b.verin?.code?.length > 100, `expected .verin source for ${slug}`);
    assert.ok(b.og?.files?.length > 0 && b.og.files[0].code.length > 50, `expected OG/reference source for ${slug}`);
    assert.ok(typeof b.wasm_fast_us === "number" && b.wasm_fast_us > 0, `expected wasm_fast_us for ${slug}`);
    assert.ok(b.parity_runner?.githubUrl?.includes("corpus/"), `expected parity_runner link for ${slug}`);
  }
  const corpusHtml = readFileSync(resolve(DIST_DIR, "corpus.html"), "utf8");
  assert.match(corpusHtml, /WASM vs OG/, "expected fair WASM vs OG column on /corpus");
  assert.match(corpusHtml, /LLVM vs OG/, "expected LLVM vs OG column on /corpus");
  const faqHtml = readFileSync(resolve(DIST_DIR, "faq.html"), "utf8");
  assert.match(faqHtml, /Alan Kay/, "expected static /faq page with Alan Kay OOP answer");
  assert.match(faqHtml, /og:image/, "expected OpenGraph tags on /faq");
  const docs = JSON.parse(readFileSync(resolve(DIST_DIR, "docs-data.json"), "utf8"));
  assert.ok(docs.docs.length >= 10, `expected >= 10 compiled docs, got ${docs.docs.length}`);
  const introDoc = docs.docs.find((d: any) => d.id === "intro");
  assert.ok(introDoc, "expected intro doc");
  assert.match(introDoc.html, /class="mermaid" data-mermaid=/, "expected mermaid blocks wrapped for live rendering");
  assert.match(introDoc.html, /class="tok-st"/, "expected build-time StateScript syntax highlighting in docs");

  // Verify website/server.verin links to GitHub source on landing & stats pages
  const indexHtml = readFileSync(resolve(DIST_DIR, "index.html"), "utf8");
  const statsHtml = readFileSync(resolve(DIST_DIR, "stats.html"), "utf8");
  assert.match(indexHtml, /https:\/\/github\.com\/visionik\/verin\/blob\/main\/website\/server\.verin/);
  assert.match(statsHtml, /https:\/\/github\.com\/visionik\/verin\/blob\/main\/website\/server\.verin/);

  // Import the built browser-entry.js (using browser shims!) and run a real compile + verify + session + formal export!
  const browserEntry = await import(pathToFileURL(resolve(DIST_DIR, "engine/browser-entry.js")).href);

  // 1a. Verify AI read-only audit pipeline runs over the in-memory browser VFS!
  const auditSrc = `
use fs
policy audit = budget(fuel: 50000, calls: 200, time: 5s), caps(fs: "ro")
return under audit {
  fs.glob("src/**/*.ts") |> map(fs.read(.)) |> where(.lines > 100) |> select("path", "lines") |> sort(-.lines) |> take(3)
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
  assert.ok(cGate.graph.states[0].events.some((e: any) => e.name === "approve" && e.target === "deploying"), "expected approve event edge in Playground graph");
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

  // 1c. Verify pasting website/server.verin (with `use ./lib/http2` and `use ../examples/lib/http`) compiles & verifies in-browser!
  const serverSrc = readFileSync(resolve(WEBSITE_DIR, "server.verin"), "utf8");
  const cServer = browserEntry.compileInBrowser(serverSrc);
  const pServer = browserEntry.verifyInBrowser(cServer);
  assert.equal(pServer.ok, true, `expected website/server.verin to verify cleanly in browser: ${JSON.stringify(pServer)}`);
});

test("2. website/server.verin compiles, passes verifyWasm, and serves verin-lang.org over BOTH real HTTP/2 (multiplexed streams + >16KB chunked DATA + PING) AND HTTP/1.1 with traversal protection", async () => {
  const src = readFileSync(resolve(WEBSITE_DIR, "server.verin"), "utf8");
  const compiled = compile(src, { baseDir: WEBSITE_DIR, mode: "safe" });
  const { wasm } = compiled;
  assert.ok(wasm.byteLength < 96_000, `expected compact H2+H1 server .wasm, got ${wasm.byteLength}B`);

  const proof = verifyWasm(wasm, { maxDepth: 4, maxStates: 60 });
  assert.equal(proof.ok, true, `server verifyWasm failed: ${JSON.stringify(proof)}`);

  const srv = await serveTcpWasm(wasm, {
    host: "127.0.0.1",
    port: 0,
    binary: true,
    hostOptions: {
      cwd: DIST_DIR,
      fuelLimit: 50_000_000,
    },
  });
  try {
    const base = `http://127.0.0.1:${srv.port}`;

    // === A. Real RFC 9113 HTTP/2 (h2c) via Node's native nghttp2 client! ===
    const h2Req = (client: http2.ClientHttp2Session, path: string, method = "GET", extraHeaders: Record<string, string> = {}) =>
      new Promise<{ status: number; headers: http2.IncomingHttpHeaders; body: string }>((res, rej) => {
        const req = client.request({ ":method": method, ":path": path, ...extraHeaders });
        let status = 0;
        let headers: http2.IncomingHttpHeaders = {};
        const chunks: Buffer[] = [];
        req.on("response", (h) => {
          status = Number(h[":status"]);
          headers = h;
        });
        req.on("data", (d: Buffer) => chunks.push(d));
        req.on("end", () => res({ status, headers, body: Buffer.concat(chunks).toString("utf8") }));
        req.on("error", rej);
        req.end();
      });

    const client = http2.connect(base);
    try {
      await new Promise<void>((res, rej) => {
        client.once("connect", () => res());
        client.once("error", rej);
      });
      // 1. Real HTTP/2 PING RTT frame!
      const pingMs = await new Promise<number>((res, rej) => {
        client.ping((err, duration) => (err ? rej(err) : res(duration)));
      });
      assert.ok(pingMs >= 0, "HTTP/2 PING ACK succeeded");

      // 2. Multiplexed concurrent HTTP/2 streams on ONE TCP connection (including >16KB chunked DATA & Accept: text/markdown!)
      const [hHome, hHomeMd, hEvalsMd, hLlms, hPg, hDocs, hFaq, hDocFaq, hOg, hCorpus, hStats, hApiStats, hCss, hHealth, hCorpusJson, hDocsJson, hHead, hTrav, h404] =
        await Promise.all([
          h2Req(client, "/"),
          h2Req(client, "/", "GET", { accept: "text/markdown, text/html;q=0.8" }),
          h2Req(client, "/evals", "GET", { accept: "text/markdown" }),
          h2Req(client, "/llms.txt"),
          h2Req(client, "/playground"),
          h2Req(client, "/docs"),
          h2Req(client, "/faq"),
          h2Req(client, "/docs/faq"),
          h2Req(client, "/og-card.svg"),
          h2Req(client, "/corpus"),
          h2Req(client, "/stats"),
          h2Req(client, "/api/stats"),
          h2Req(client, "/assets/styles.css"),
          h2Req(client, "/health"),
          h2Req(client, "/corpus-data.json"),
          h2Req(client, "/docs-data.json"),
          h2Req(client, "/", "HEAD"),
          h2Req(client, "/../server.verin"),
          h2Req(client, "/does-not-exist"),
        ]);

      assert.equal(hHome.status, 200);
      assert.match(String(hHome.headers["content-type"]), /text\/html/);
      assert.equal(hHome.headers["x-powered-by"], "Verin-H2");
      assert.equal(hHome.headers["vary"], "Accept");
      assert.match(String(hHome.headers["link"]), /rel="api-catalog"/);
      assert.match(String(hHome.headers["link"]), /\/llms\.txt/);
      assert.match(String(hHome.headers["cache-control"]), /must-revalidate/);
      assert.match(hHome.body, /Software AI agents can write/);
      assert.match(hHome.body, /rel="alternate" type="text\/markdown" href="\/index\.md"/);
      assert.match(hHome.body, /application\/ld\+json/);

      // HTTP/2 Accept: text/markdown content negotiation + /llms.txt
      assert.equal(hHomeMd.status, 200);
      assert.match(String(hHomeMd.headers["content-type"]), /text\/markdown/);
      assert.equal(hHomeMd.headers["vary"], "Accept");
      assert.ok(Number(hHomeMd.headers["x-markdown-tokens"]) > 100);
      assert.match(hHomeMd.body, /^# Verin\n/);

      assert.equal(hEvalsMd.status, 200);
      assert.match(String(hEvalsMd.headers["content-type"]), /text\/markdown/);
      assert.equal(hEvalsMd.headers["vary"], "Accept");
      assert.match(hEvalsMd.body, /^# Can AI Agents Write Verin\?/);

      assert.equal(hLlms.status, 200);
      assert.match(String(hLlms.headers["content-type"]), /text\/plain/);
      assert.match(hLlms.body, /https:\/\/verin-lang\.org\/docs\/agent-primer\.md/);

      assert.equal(hPg.status, 200);
      assert.match(hPg.body, /Live Telemetry HUD/);
      assert.equal(hDocs.status, 200);
      assert.match(hDocs.body, /docs-search/);
      assert.equal(hFaq.status, 200);
      assert.match(hFaq.body, /Alan Kay/);
      assert.equal(hDocFaq.status, 200);
      assert.match(hDocFaq.body, /Alan Kay/);
      assert.equal(hOg.status, 200);
      assert.match(String(hOg.headers["content-type"]), /image\/svg\+xml/);
      assert.equal(hCorpus.status, 200);
      assert.match(hCorpus.body, /corpus-tbody/);
      assert.equal(hStats.status, 200);
      assert.match(hStats.body, /st-reqs-total/);
      assert.equal(hApiStats.status, 200);
      assert.match(String(hApiStats.headers["content-type"]), /application\/json/);
      assert.equal(hApiStats.headers["cache-control"], "no-store");
      const h2StatsJson = JSON.parse(hApiStats.body);
      assert.equal(h2StatsJson.live, true);
      assert.equal(h2StatsJson.binary.wasmBytes, wasm.byteLength);
      assert.equal(h2StatsJson.binary.wasmSha256.length, 64);
      assert.ok(h2StatsJson.traffic.bytesIn > 0);
      assert.equal(hCss.status, 200);
      assert.match(String(hCss.headers["content-type"]), /text\/css/);

      assert.equal(hHealth.status, 200);
      const healthH2 = JSON.parse(hHealth.body);
      assert.equal(healthH2.ok, true);
      assert.equal(healthH2.protocol, "h2");
      assert.equal(healthH2.sandbox, "fs:ro");

      // Verify >16 KB multi-frame DATA streaming (docs-data.json & corpus-data.json are ~100-200 KB!)
      assert.equal(hCorpusJson.status, 200);
      assert.ok(hCorpusJson.body.length > 32_768, `expected >32KB corpus JSON, got ${hCorpusJson.body.length}`);
      assert.ok(JSON.parse(hCorpusJson.body).libraries.length >= 208);

      assert.equal(hDocsJson.status, 200);
      assert.ok(hDocsJson.body.length > 32_768, `expected >32KB docs JSON, got ${hDocsJson.body.length}`);
      assert.ok(JSON.parse(hDocsJson.body).docs.length >= 10);

      // HEAD returns 200 with empty body & full Content-Length
      assert.equal(hHead.status, 200);
      assert.equal(hHead.body, "");
      assert.ok(Number(hHead.headers["content-length"]) > 1000);

      // Path traversal blocked over HTTP/2!
      assert.equal(hTrav.status, 403);
      assert.equal(h404.status, 404);
    } finally {
      client.close();
    }

    // === B. HTTP/1.1 fallback on the EXACT SAME port! ===
    const rHome = await fetch(`${base}/`, { headers: { Connection: "close" } });
    assert.equal(rHome.status, 200);
    assert.equal(rHome.headers.get("x-powered-by"), "Verin-H2");
    assert.equal(rHome.headers.get("vary"), "Accept");
    assert.match(await rHome.text(), /Software AI agents can write/);

    // HTTP/1.1 Accept: text/markdown negotiation & direct .md / llms-full.txt routes
    const rHomeMd = await fetch(`${base}/`, { headers: { Accept: "text/markdown", Connection: "close" } });
    assert.equal(rHomeMd.status, 200);
    assert.match(rHomeMd.headers.get("content-type") ?? "", /text\/markdown/);
    assert.equal(rHomeMd.headers.get("vary"), "Accept");
    assert.ok(Number(rHomeMd.headers.get("x-markdown-tokens")) > 100);
    assert.match(await rHomeMd.text(), /^# Verin\n/);

    const rDocMd = await fetch(`${base}/docs/agent-primer`, { headers: { Accept: "text/markdown", Connection: "close" } });
    assert.equal(rDocMd.status, 200);
    assert.match(rDocMd.headers.get("content-type") ?? "", /text\/markdown/);
    assert.match(await rDocMd.text(), /Verin/);

    const rLlmsFull = await fetch(`${base}/llms-full.txt`, { headers: { Connection: "close" } });
    assert.equal(rLlmsFull.status, 200);
    assert.match(rLlmsFull.headers.get("content-type") ?? "", /text\/plain/);
    assert.ok((await rLlmsFull.text()).length > 20_000);

    // Agent Readiness Level-4 discovery endpoints: robots.txt Content-Signal, RFC 9727 api-catalog, Agent Skills + SHA-256
    const rRobots = await fetch(`${base}/robots.txt`, { headers: { Connection: "close" } });
    assert.equal(rRobots.status, 200);
    assert.match(await rRobots.text(), /Content-Signal: search=yes, ai-input=yes, ai-train=yes/);

    const rApiCat = await fetch(`${base}/.well-known/api-catalog`, { headers: { Connection: "close" } });
    assert.equal(rApiCat.status, 200);
    assert.match(rApiCat.headers.get("content-type") ?? "", /application\/linkset\+json; profile="https:\/\/www\.rfc-editor\.org\/info\/rfc9727"/);
    const apiCatJson = await rApiCat.json();
    assert.equal(apiCatJson.linkset[0].anchor, "https://verin-lang.org");

    const rSkillIdx = await fetch(`${base}/.well-known/agent-skills/index.json`, { headers: { Connection: "close" } });
    assert.equal(rSkillIdx.status, 200);
    const skillIdx = await rSkillIdx.json();
    assert.equal(skillIdx.skills[0].name, "verin");
    const rSkillMd = await fetch(`${base}${skillIdx.skills[0].url}`, { headers: { Connection: "close" } });
    assert.equal(rSkillMd.status, 200);
    const skillMdBuf = Buffer.from(await rSkillMd.arrayBuffer());
    const actualDigest = `sha256:${createHash("sha256").update(skillMdBuf).digest("hex")}`;
    assert.equal(skillIdx.skills[0].digest, actualDigest);

    const rHealth1 = await fetch(`${base}/health`, { headers: { Connection: "close" } });
    assert.equal(rHealth1.status, 200);
    assert.equal((await rHealth1.json()).protocol, "http/1.1");

    const rStats1 = await fetch(`${base}/api/stats`, { headers: { Connection: "close" } });
    assert.equal(rStats1.status, 200);
    const liveStats = await rStats1.json();
    assert.equal(liveStats.live, true);
    assert.ok(liveStats.traffic.requestsServed >= 10, `expected >= 10 requestsServed, got ${liveStats.traffic.requestsServed}`);
    assert.ok(liveStats.traffic.h2Requests >= 10, `expected >= 10 h2Requests, got ${liveStats.traffic.h2Requests}`);
    assert.ok(liveStats.traffic.h1Requests >= 2, `expected >= 2 h1Requests, got ${liveStats.traffic.h1Requests}`);
    assert.ok(liveStats.traffic.bytesIn > 0, "expected bytesIn > 0");
    assert.ok(liveStats.traffic.bytesOut > 100_000, "expected bytesOut > 100KB");

    // Security check: raw wire path traversal over HTTP/1.1 rejected with 403 Forbidden!
    const rawTrav = await new Promise<string>((res, rej) => {
      const sock = createConnection({ host: "127.0.0.1", port: srv.port }, () => {
        sock.write("GET /../server.verin HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n");
      });
      let out = "";
      sock.setEncoding("utf8");
      sock.on("data", (d) => (out += d));
      sock.on("end", () => res(out));
      sock.on("error", rej);
    });
    assert.match(rawTrav, /^HTTP\/1\.1 403 Forbidden/);

    // Verify RFC 9113 `frame H2Frame` (with u24be) round-trips through binary codec & generates ASCII wire diagram!
    const h2FrameSpec = compiled.checked.program.frames.find((f) => f.name === "H2Frame");
    assert.ok(h2FrameSpec, "expected imported frame H2Frame");
    const wire = encodeFrame(h2FrameSpec, {
      length: 4,
      ftype: 8,
      flags: 0,
      stream_id: 1,
      payload: new Uint8Array([0, 1, 0, 0]),
    });
    assert.equal(wire.length, 13);
    const decoded = decodeFrame(h2FrameSpec, wire);
    assert.equal(decoded.value.length, 4);
    assert.equal(decoded.value.ftype, 8);
    assert.equal(decoded.value.stream_id, 1);
    const docMd = generateMarkdownDocs(compiled.checked, "website/server.verin");
    assert.match(docMd, /### `frame H2Frame`/);
    assert.match(docMd, /length:u24be/);
  } finally {
    await srv.close();
  }
});

test("3. `statescript serve website/server.verin --root website/dist --port 0 --verify` runs standalone with zero serve.ts wrapper and live host.stats()", async () => {
  const child = spawn(
    process.execPath,
    [
      resolve(ROOT, "src/cli.ts"),
      "serve",
      resolve(WEBSITE_DIR, "server.verin"),
      "--root",
      DIST_DIR,
      "--host",
      "127.0.0.1",
      "--port",
      "0",
      "--verify",
      "--site",
      "verin-lang.org",
    ],
    { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] },
  );
  try {
    const port = await new Promise<number>((res, rej) => {
      let out = "";
      let err = "";
      const timer = setTimeout(() => rej(new Error(`CLI serve timed out. stdout=${out} stderr=${err}`)), 10_000);
      child.stdout.on("data", (d) => {
        out += d.toString("utf8");
        const m = out.match(/http:\/\/127\.0\.0\.1:(\d+)/);
        if (m) {
          clearTimeout(timer);
          res(Number(m[1]));
        }
      });
      child.stderr.on("data", (d) => { err += d.toString("utf8"); });
      child.on("exit", (code) => {
        clearTimeout(timer);
        rej(new Error(`CLI serve exited early (${code}). stdout=${out} stderr=${err}`));
      });
    });

    const rStats = await fetch(`http://127.0.0.1:${port}/api/stats`, { headers: { Connection: "close" } });
    assert.equal(rStats.status, 200);
    const body = await rStats.json();
    assert.equal(body.live, true);
    assert.equal(body.site, "verin-lang.org");
    assert.equal(body.verification.ok, true);
    assert.ok(body.binary.serverSloc > 100, "expected serverSloc");
    assert.ok(body.binary.http2Sloc > 100, "expected http2Sloc");
    assert.ok(body.binary.wasmBytes > 10_000, "expected wasmBytes");
  } finally {
    child.kill("SIGTERM");
    await new Promise<void>((res) => child.once("exit", () => res()));
  }
});

test("4. Full Verin dogfood: website/server.verin SiteFlow saves durable SiteStats JSON snapshot, auto-migrates v1 -> v2 on upgrade, and resumes counters across SIGTERM restarts", async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), "verin-web-durable-"));
  const snapPath = join(tmpDir, "stats-snapshot.json");
  try {
    // 1. Seed a legacy v1 SiteStats snapshot on disk (predating `restarts` & `lastProto`)
    writeFileSync(
      snapPath,
      JSON.stringify(
        {
          stats: {
            version: "v1",
            state: "tracking",
            inputs: {},
            rootVars: {
              lifetimeRequests: 100,
              lifetimeH2: 60,
              lifetimeH1: 40,
            },
            stateVars: {},
            journal: [],
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    const startServer = async () => {
      const child = spawn(
        process.execPath,
        [
          resolve(ROOT, "src/cli.ts"),
          "serve",
          resolve(WEBSITE_DIR, "server.verin"),
          "--root",
          DIST_DIR,
          "--host",
          "127.0.0.1",
          "--port",
          "0",
          "--verify",
          "--site",
          "verin-lang.org",
          "--snapshot",
          snapPath,
        ],
        { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] },
      );
      const port = await new Promise<number>((res, rej) => {
        let out = "";
        let err = "";
        const timer = setTimeout(() => rej(new Error(`CLI serve timed out. stdout=${out} stderr=${err}`)), 10_000);
        child.stdout.on("data", (d) => {
          out += d.toString("utf8");
          const m = out.match(/http:\/\/127\.0\.0\.1:(\d+)/);
          if (m) {
            clearTimeout(timer);
            res(Number(m[1]));
          }
        });
        child.stderr.on("data", (d) => { err += d.toString("utf8"); });
        child.on("exit", (code) => {
          clearTimeout(timer);
          rej(new Error(`CLI serve exited early (${code}). stdout=${out} stderr=${err}`));
        });
      });
      return {
        port,
        stop: async () => {
          child.kill("SIGTERM");
          await new Promise<void>((res) => child.once("exit", () => res()));
        },
      };
    };

    // 2. Boot #1: auto-migrates v1 -> v2, increments restarts to 1, serves 2 HTTP/1.1 requests + 1 /api/stats
    const srv1 = await startServer();
    try {
      const h1 = await fetch(`http://127.0.0.1:${srv1.port}/health`, { headers: { Connection: "close" } });
      assert.equal(h1.status, 200);
      const h2 = await fetch(`http://127.0.0.1:${srv1.port}/health`, { headers: { Connection: "close" } });
      assert.equal(h2.status, 200);
      const s1 = await (await fetch(`http://127.0.0.1:${srv1.port}/api/stats`, { headers: { Connection: "close" } })).json();
      assert.equal(s1.durable.flow, "SiteFlow");
      assert.equal(s1.durable.version, "v2");
      assert.equal(s1.durable.migratedFrom, "v1");
      assert.equal(s1.durable.restarts, 1);
      // 100 migrated + 2 /health requests already committed before this /api/stats response
      assert.equal(s1.durable.lifetimeRequests, 102);
      assert.equal(s1.durable.lifetimeH2, 60);
      assert.equal(s1.durable.lifetimeH1, 42);
      assert.equal(s1.durable.lastProto, "h1");
    } finally {
      await srv1.stop(); // SIGTERM atomically saves snapshot (including the /api/stats request itself -> 103!)
    }

    // 3. Inspect persisted Verin snapshot JSON on disk
    const saved = JSON.parse(readFileSync(snapPath, "utf8"));
    assert.equal(saved.stats.version, "v2");
    assert.equal(saved.stats.rootVars.lifetimeRequests, 103);
    assert.equal(saved.stats.rootVars.lifetimeH2, 60);
    assert.equal(saved.stats.rootVars.lifetimeH1, 43);
    assert.equal(saved.stats.rootVars.restarts, 1);

    // 4. Boot #2 from saved v2 snapshot: resumes 103 lifetime requests, increments restarts to 2!
    const srv2 = await startServer();
    try {
      const s2 = await (await fetch(`http://127.0.0.1:${srv2.port}/api/stats`, { headers: { Connection: "close" } })).json();
      assert.equal(s2.durable.version, "v2");
      assert.equal(s2.durable.migratedFrom, null);
      assert.equal(s2.durable.restarts, 2);
      assert.equal(s2.durable.lifetimeRequests, 103);
      assert.equal(s2.durable.lifetimeH2, 60);
      assert.equal(s2.durable.lifetimeH1, 43);
    } finally {
      await srv2.stop();
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
