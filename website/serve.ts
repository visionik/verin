#!/usr/bin/env node
/**
 * Serve `website/dist/` using StateScript's own compiled HTTP/1.1 static server (`website/server.st`)!
 * Put Cloudflare in front for TLS termination + global edge caching.
 *
 * Usage:
 *   node website/serve.ts [--port 8080] [--host 127.0.0.1]
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { compile, serveTcpWasm, verifyWasm } from "../src/index.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const DIST_DIR = resolve(HERE, "dist");
const SERVER_ST = resolve(HERE, "server.st");

const args = process.argv.slice(2);
const getArg = (flag: string, def: string) => {
  const i = args.indexOf(flag);
  return i >= 0 && args[i + 1] ? args[i + 1] : def;
};
const port = Number(getArg("--port", process.env.PORT ?? "8080"));
const host = getArg("--host", process.env.HOST ?? "127.0.0.1");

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

const srv = await serveTcpWasm(wasm, {
  host,
  port,
  hostOptions: { cwd: DIST_DIR, fuelLimit: 20_000_000 },
});

console.log(
  `statescript.org running on http://${srv.host}:${srv.port} (StateScript server.st = ${(wasm.byteLength / 1024).toFixed(1)} KB .wasm, verifyWasm=PASS, fs=ro)`,
);
