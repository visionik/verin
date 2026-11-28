// In-memory Virtual Filesystem (VFS) browser shim for `node:fs` so `use fs` pipelines and module imports run live!
import "./browser-init.js";
import { BUNDLED_MODULES } from "./vfs-modules.js";

const DEFAULT_VFS = {
  ...BUNDLED_MODULES,
  "/workspace/README.md": `# Acme Payments Service\n\nCore payment authorization, retry queue, and webhook processor.\n`,
  "/workspace/package.json": `{"name":"acme-payments","version":"2.4.1","scripts":{"test":"node --test"}}\n`,
  "/workspace/src/auth.ts": Array.from({ length: 142 }, (_, i) => `// auth.ts line ${i + 1}: validate session token & RBAC scope`).join("\n") + "\n",
  "/workspace/src/billing.ts": Array.from({ length: 286 }, (_, i) => `// billing.ts line ${i + 1}: ledger entry & idempotency key check`).join("\n") + "\n",
  "/workspace/src/webhooks.ts": Array.from({ length: 194 }, (_, i) => `// webhooks.ts line ${i + 1}: verify HMAC signature & enqueue retry`).join("\n") + "\n",
  "/workspace/src/health.ts": Array.from({ length: 38 }, (_, i) => `// health.ts line ${i + 1}: readiness probe`).join("\n") + "\n",
  "/workspace/src/deploy.ts": Array.from({ length: 118 }, (_, i) => `// deploy.ts line ${i + 1}: blue-green rollout & health check`).join("\n") + "\n",
  "/workspace/logs/access.log": [
    "2026-11-28T01:02:11Z GET /api/v1/charges 200 14ms",
    "2026-11-28T01:02:14Z POST /api/v1/refunds 500 312ms err=timeout",
    "2026-11-28T01:02:19Z GET /api/v1/balance 200 9ms",
    "2026-11-28T01:02:25Z POST /api/v1/webhooks 502 480ms err=upstream_reset",
    "2026-11-28T01:02:31Z GET /health 200 2ms",
  ].join("\n") + "\n",
};

const files = new Map(Object.entries(DEFAULT_VFS));

function norm(p) {
  let s = String(p || "").replace(/\\/g, "/");
  if (!s.startsWith("/")) s = "/workspace/" + s;
  const parts = [];
  for (const part of s.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  return "/" + parts.join("/");
}

export function resetVirtualFs() {
  files.clear();
  for (const [k, v] of Object.entries(DEFAULT_VFS)) files.set(k, v);
}

export function listVirtualFiles() {
  return Array.from(files.keys()).sort();
}

export function existsSync(p) {
  const k = norm(p);
  if (files.has(k)) return true;
  const pref = k.endsWith("/") ? k : k + "/";
  for (const f of files.keys()) if (f.startsWith(pref)) return true;
  return false;
}

export function readFileSync(p, enc) {
  const k = norm(p);
  if (!files.has(k)) throw new Error(`ENOENT: no such file '${p}'`);
  const val = files.get(k);
  return enc ? val : Buffer.from(val, "utf8");
}

export function writeFileSync(p, data) {
  const k = norm(p);
  files.set(k, typeof data === "string" ? data : Buffer.from(data).toString("utf8"));
}

export function appendFileSync(p, data) {
  const k = norm(p);
  const cur = files.get(k) || "";
  files.set(k, cur + (typeof data === "string" ? data : Buffer.from(data).toString("utf8")));
}

export function mkdirSync() {}

export function rmSync(p) {
  const k = norm(p);
  files.delete(k);
  const pref = k + "/";
  for (const f of Array.from(files.keys())) if (f.startsWith(pref)) files.delete(f);
}

export function statSync(p) {
  const k = norm(p);
  if (files.has(k)) {
    const len = Buffer.byteLength(files.get(k), "utf8");
    return { size: len, isFile: () => true, isDirectory: () => false, mtimeMs: Date.now() };
  }
  const pref = k.endsWith("/") ? k : k + "/";
  for (const f of files.keys()) {
    if (f.startsWith(pref)) return { size: 0, isFile: () => false, isDirectory: () => true, mtimeMs: Date.now() };
  }
  throw new Error(`ENOENT: no such file or directory '${p}'`);
}

export function readdirSync(p, opts) {
  const k = norm(p);
  const pref = k === "/" ? "/" : k + "/";
  const seen = new Map();
  for (const f of files.keys()) {
    if (!f.startsWith(pref)) continue;
    const rest = f.slice(pref.length);
    const slash = rest.indexOf("/");
    if (slash < 0) {
      seen.set(rest, false);
    } else {
      seen.set(rest.slice(0, slash), true);
    }
  }
  const names = Array.from(seen.keys()).sort();
  if (opts && opts.withFileTypes) {
    return names.map((name) => {
      const isDir = seen.get(name);
      return { name, isDirectory: () => isDir, isFile: () => !isDir };
    });
  }
  return names;
}

export function openSync() { return 1; }
export function readSync() { return 0; }
export function writeSync() { return 0; }
export function closeSync() {}
