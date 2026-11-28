#!/usr/bin/env node
/**
 * Serve `website/dist/` using StateScript's own dual-protocol HTTP/2 (RFC 9113 h2/h2c) + HTTP/1.1
 * static server (`website/server.st` + `website/lib/http2.st`) with live `/api/stats` telemetry!
 * Put Cloudflare in front for TLS termination + global edge caching (or pass `--tls-cert`/`--tls-key`
 * for direct HTTPS ALPN `h2` origin encryption).
 *
 * Usage:
 *   node website/serve.ts [--port 8080] [--host 127.0.0.1] [--tls-cert cert.pem --tls-key key.pem]
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { compile, serveTcpWasm, verifyWasm, type TcpServerHandle } from "../src/index.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const DIST_DIR = resolve(HERE, "dist");
const SERVER_ST = resolve(HERE, "server.st");
const HTTP2_ST = resolve(HERE, "lib", "http2.st");

const args = process.argv.slice(2);
const getArg = (flag: string, def = "") => {
  const i = args.indexOf(flag);
  return i >= 0 && args[i + 1] ? args[i + 1] : def;
};
const port = Number(getArg("--port", process.env.PORT ?? "8080"));
const host = getArg("--host", process.env.HOST ?? "127.0.0.1");
const tlsCert = getArg("--tls-cert", process.env.TLS_CERT ?? "");
const tlsKey = getArg("--tls-key", process.env.TLS_KEY ?? "");

if (!existsSync(join(DIST_DIR, "index.html"))) {
  console.error("Missing website/dist/index.html — run `node website/build.ts` first.");
  process.exit(1);
}

const src = readFileSync(SERVER_ST, "utf8");
const http2Src = existsSync(HTTP2_ST) ? readFileSync(HTTP2_ST, "utf8") : "";
const countSloc = (s: string) => s.split(/\r?\n/).filter((l) => { const t = l.trim(); return t.length > 0 && !t.startsWith("//"); }).length;
const serverSloc = countSloc(src);
const http2Sloc = countSloc(http2Src);

const compiled = compile(src, { baseDir: HERE, mode: "safe" });
const { wasm } = compiled;
const proof = verifyWasm(wasm, { maxDepth: 4, maxStates: 60 });
if (!proof.ok) {
  console.error("Server safety verification failed:", proof);
  process.exit(1);
}

const tls =
  tlsCert && tlsKey
    ? { cert: readFileSync(tlsCert), key: readFileSync(tlsKey), alpnProtocols: ["h2", "http/1.1"] }
    : undefined;

const scheme = tls ? "https" : "http";
const protoLabel = tls ? "HTTP/2 (ALPN h2) + HTTP/1.1" : "HTTP/2 (h2c) + HTTP/1.1";

let srvRef: TcpServerHandle | null = null;
const buildStatsJson = () => {
  const s = srvRef?.stats?.();
  const mem = process.memoryUsage();
  return JSON.stringify({
    ok: true,
    live: true,
    site: "statescript.org",
    engine: "statescript-wasm",
    protocolSupport: protoLabel,
    sandbox: {
      policy: "budget(fuel: 20000000, calls: 200), caps(fs: \"ro\")",
      fsMode: "ro",
      shell: "denied",
      network: "denied",
    },
    binary: {
      wasmBytes: wasm.byteLength,
      wasmKb: Number((wasm.byteLength / 1024).toFixed(1)),
      wasmSha256: s?.wasmSha256 ?? "",
      serverSloc,
      http2Sloc,
      totalSloc: serverSloc + http2Sloc,
      states: compiled.checked.program.states.length,
      frames: compiled.checked.program.frames.map((f) => f.name),
    },
    verification: {
      ok: proof.ok,
      statesExplored: proof.statesExplored,
      transitionsExplored: proof.transitionsExplored,
      invariants: compiled.checked.program.invariants.length,
    },
    traffic: {
      requestsServed: s?.requestsServed ?? 0,
      h2Requests: s?.h2Requests ?? 0,
      h1Requests: s?.h1Requests ?? 0,
      bytesIn: s?.bytesIn ?? 0,
      bytesOut: s?.bytesOut ?? 0,
      connectionsTotal: s?.connectionsTotal ?? 0,
      connectionsActive: s?.connectionsActive ?? 0,
      connectionsClosed: s?.connectionsClosed ?? 0,
      h2Connections: s?.h2Connections ?? 0,
      h1Connections: s?.h1Connections ?? 0,
      errorsTotal: s?.errorsTotal ?? 0,
    },
    runtime: {
      startedAt: s?.startedAt ?? new Date().toISOString(),
      uptimeMs: s?.uptimeMs ?? 0,
      stepsTotal: s?.stepsTotal ?? 0,
      emitsTotal: s?.emitsTotal ?? 0,
      fuelTotal: s?.fuelTotal ?? 0,
      fuelAvgStep: s?.fuelAvgStep ?? 0,
      fuelMaxStep: s?.fuelMaxStep ?? 0,
      stepLatencyUs: s?.stepLatencyUs ?? { avg: 0, p50: 0, p95: 0, max: 0 },
      nodeVersion: process.version,
      rssBytes: mem.rss,
      heapUsedBytes: mem.heapUsed,
    },
  });
};

const srv = await serveTcpWasm(wasm, {
  host,
  port,
  binary: true,
  tls,
  hostOptions: {
    cwd: DIST_DIR,
    fuelLimit: 50_000_000,
    virtualFiles: { "api/stats.json": buildStatsJson },
  },
});
srvRef = srv;

console.log(
  `statescript.org running on ${scheme}://${srv.host}:${srv.port} [${protoLabel}] (server.st = ${(wasm.byteLength / 1024).toFixed(1)} KB .wasm, verifyWasm=PASS, fs=ro, /stats live)`,
);
