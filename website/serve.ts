#!/usr/bin/env node
/**
 * Serve `website/dist/` using StateScript's own dual-protocol HTTP/2 (RFC 9113 h2/h2c) + HTTP/1.1
 * static server (`website/server.st` + `website/lib/http2.st`)!
 * Put Cloudflare in front for TLS termination + global edge caching (or pass `--tls-cert`/`--tls-key`
 * for direct HTTPS ALPN `h2` origin encryption).
 *
 * Usage:
 *   node website/serve.ts [--port 8080] [--host 127.0.0.1] [--tls-cert cert.pem --tls-key key.pem]
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { compile, serveTcpWasm, verifyWasm } from "../src/index.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const DIST_DIR = resolve(HERE, "dist");
const SERVER_ST = resolve(HERE, "server.st");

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
const { wasm } = compile(src, { baseDir: HERE, mode: "safe" });
const proof = verifyWasm(wasm, { maxDepth: 4, maxStates: 60 });
if (!proof.ok) {
  console.error("Server safety verification failed:", proof);
  process.exit(1);
}

const tls =
  tlsCert && tlsKey
    ? { cert: readFileSync(tlsCert), key: readFileSync(tlsKey), alpnProtocols: ["h2", "http/1.1"] }
    : undefined;

const srv = await serveTcpWasm(wasm, {
  host,
  port,
  binary: true,
  tls,
  hostOptions: { cwd: DIST_DIR, fuelLimit: 50_000_000 },
});

const scheme = tls ? "https" : "http";
const protoLabel = tls ? "HTTP/2 (ALPN h2) + HTTP/1.1" : "HTTP/2 (h2c) + HTTP/1.1";
console.log(
  `statescript.org running on ${scheme}://${srv.host}:${srv.port} [${protoLabel}] (server.st = ${(wasm.byteLength / 1024).toFixed(1)} KB .wasm, verifyWasm=PASS, fs=ro)`,
);
