import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, rmSync, statSync, appendFileSync } from "node:fs";
import { isIP } from "node:net";
import { createRequire } from "node:module";
import { join, relative } from "node:path";
import { Worker } from "node:worker_threads";
import { StreamHandle } from "./stream.ts";

const lazyRequire = createRequire(import.meta.url);
function openSqlite(dbPath: string): any {
  const { DatabaseSync } = lazyRequire("node:sqlite");
  return new DatabaseSync(dbPath);
}

// ============================================================================
// 1. SSRF-Safe Synchronous HTTP Client via Persistent Worker Thread
// ============================================================================

export interface WebPolicy {
  allowHosts?: string[];
  allowPrivate?: boolean;
  timeoutMs?: number;
}

export interface WebMockResponse {
  ok?: boolean;
  status: number;
  headers?: Record<string, string>;
  body?: string;
  json?: unknown;
}

const BLOCKED_HOSTS = new Set([
  "localhost",
  "localhost.localdomain",
  "metadata.google.internal",
  "metadata",
  "169.254.169.254",
]);

export function isPrivateOrBlockedHost(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (BLOCKED_HOSTS.has(lower) || lower.endsWith(".local") || lower.endsWith(".internal")) {
    return true;
  }
  const ipVer = isIP(lower);
  if (ipVer === 4) {
    const parts = lower.split(".").map(Number);
    const [a, b] = parts;
    if (a === 10) return true; // 10.0.0.0/8
    if (a === 127) return true; // 127.0.0.0/8
    if (a === 0) return true; // 0.0.0.0/8
    if (a === 169 && b === 254) return true; // link-local / cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
    if (a === 192 && b === 168) return true; // 192.168.0.0/16
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  } else if (ipVer === 6) {
    if (lower === "::1" || lower === "::" || lower.startsWith("fe80:") || lower.startsWith("fc") || lower.startsWith("fd")) {
      return true;
    }
  }
  return false;
}

export function assertUrlAllowed(rawUrl: string, policy?: WebPolicy): URL {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid URL: '${rawUrl}'`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`SSRF policy blocked non-HTTP(S) scheme '${url.protocol}' in '${rawUrl}'`);
  }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  const allowedList = (policy?.allowHosts ?? []).map((h) => h.toLowerCase());
  if (allowedList.length > 0 && !allowedList.includes(host) && !allowedList.includes(url.host.toLowerCase())) {
    throw new Error(`SSRF policy denied host '${url.hostname}' (allowed: [${allowedList.join(", ")}])`);
  }
  if (!policy?.allowPrivate && !allowedList.includes(host) && !allowedList.includes(url.host.toLowerCase())) {
    if (isPrivateOrBlockedHost(host)) {
      throw new Error(`SSRF policy blocked private/loopback/metadata host '${url.hostname}'`);
    }
  }
  return url;
}

const HTTP_WORKER_CODE = `
const { parentPort } = require("node:worker_threads");

parentPort.on("message", async ({ signalBuf, dataBuf, req }) => {
  const signal = new Int32Array(signalBuf);
  const outBytes = new Uint8Array(dataBuf);
  const writeResult = (obj) => {
    const encoded = Buffer.from(JSON.stringify(obj), "utf8");
    const len = Math.min(encoded.length, outBytes.length);
    outBytes.set(encoded.subarray(0, len), 0);
    Atomics.store(signal, 1, len);
    Atomics.store(signal, 0, 1);
    Atomics.notify(signal, 0, 1);
  };
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), req.timeoutMs || 15000);
    const res = await fetch(req.url, {
      method: req.method || "GET",
      headers: req.headers || {},
      body: req.body !== undefined && req.method !== "GET" && req.method !== "HEAD" ? req.body : undefined,
      signal: controller.signal,
      redirect: "follow",
    });
    clearTimeout(timer);
    const buf = Buffer.from(await res.arrayBuffer());
    const headers = {};
    res.headers.forEach((v, k) => { headers[k.toLowerCase()] = v; });
    writeResult({
      ok: true,
      status: res.status,
      statusOk: res.ok,
      headers,
      bodyBase64: buf.toString("base64"),
    });
  } catch (err) {
    writeResult({
      ok: false,
      error: err && err.message ? err.message : String(err),
    });
  }
});
`;

let sharedHttpWorker: Worker | null = null;
const HTTP_DATA_BUF_SIZE = 4 * 1024 * 1024; // 4 MB max response payload per sync fetch
let sharedSignalBuf: SharedArrayBuffer | null = null;
let sharedDataBuf: SharedArrayBuffer | null = null;

function getHttpWorker(): { worker: Worker; signalBuf: SharedArrayBuffer; dataBuf: SharedArrayBuffer } {
  if (!sharedHttpWorker) {
    sharedSignalBuf = new SharedArrayBuffer(16);
    sharedDataBuf = new SharedArrayBuffer(HTTP_DATA_BUF_SIZE);
    sharedHttpWorker = new Worker(HTTP_WORKER_CODE, { eval: true });
    sharedHttpWorker.unref();
  }
  return { worker: sharedHttpWorker, signalBuf: sharedSignalBuf!, dataBuf: sharedDataBuf! };
}

export interface WebResponse {
  ok: boolean;
  status: number;
  headers: Record<string, string>;
  text: string;
  json: unknown;
  bytes: Uint8Array;
}

export function syncWebRequest(
  method: string,
  rawUrl: string,
  body: unknown,
  opts: Record<string, unknown> | undefined,
  policy: WebPolicy | undefined,
  mocks?: Record<string, WebMockResponse>,
): WebResponse {
  assertUrlAllowed(rawUrl, policy);

  const mockKey = `${method.toUpperCase()} ${rawUrl}`;
  if (mocks && (mockKey in mocks || rawUrl in mocks)) {
    const m = mocks[mockKey] ?? mocks[rawUrl];
    const text = m.body !== undefined ? m.body : m.json !== undefined ? JSON.stringify(m.json) : "";
    const bytes = new TextEncoder().encode(text);
    let parsedJson: unknown = m.json ?? null;
    if (parsedJson === null && text.trim().startsWith("{") || text.trim().startsWith("[")) {
      try { parsedJson = JSON.parse(text); } catch { parsedJson = null; }
    }
    return {
      ok: m.ok ?? (m.status >= 200 && m.status < 300),
      status: m.status,
      headers: m.headers ?? {},
      text,
      json: parsedJson,
      bytes,
    };
  }

  const headers: Record<string, string> = {};
  if (opts && typeof opts.headers === "object" && opts.headers !== null) {
    for (const [k, v] of Object.entries(opts.headers as Record<string, unknown>)) {
      headers[k] = String(v);
    }
  }
  let bodyStr: string | undefined;
  if (body !== undefined && body !== null) {
    if (typeof body === "string") {
      bodyStr = body;
    } else {
      bodyStr = JSON.stringify(body);
      if (!Object.keys(headers).some((k) => k.toLowerCase() === "content-type")) {
        headers["content-type"] = "application/json";
      }
    }
  }

  const { worker, signalBuf, dataBuf } = getHttpWorker();
  const signal = new Int32Array(signalBuf);
  Atomics.store(signal, 0, 0);
  Atomics.store(signal, 1, 0);

  const timeoutMs = Number(opts?.timeoutMs ?? policy?.timeoutMs ?? 15_000);
  worker.postMessage({
    signalBuf,
    dataBuf,
    req: { url: rawUrl, method: method.toUpperCase(), headers, body: bodyStr, timeoutMs },
  });

  const waitRes = Atomics.wait(signal, 0, 0, timeoutMs + 2000);
  if (waitRes === "timed-out") {
    throw new Error(`HTTP ${method} ${rawUrl} timed out after ${timeoutMs}ms`);
  }

  const len = Atomics.load(signal, 1);
  const payload = JSON.parse(Buffer.from(new Uint8Array(dataBuf, 0, len)).toString("utf8")) as
    | { ok: true; status: number; statusOk: boolean; headers: Record<string, string>; bodyBase64: string }
    | { ok: false; error: string };

  if (!payload.ok) {
    throw new Error(`HTTP ${method} ${rawUrl} failed: ${payload.error}`);
  }

  const bytes = new Uint8Array(Buffer.from(payload.bodyBase64, "base64"));
  const text = new TextDecoder().decode(bytes);
  let jsonVal: unknown = null;
  const ct = payload.headers["content-type"] ?? "";
  if (ct.includes("json") || text.trimStart().startsWith("{") || text.trimStart().startsWith("[")) {
    try { jsonVal = JSON.parse(text); } catch { jsonVal = null; }
  }
  return {
    ok: payload.statusOk,
    status: payload.status,
    headers: payload.headers,
    text,
    json: jsonVal,
    bytes,
  };
}

export function webGetStream(
  rawUrl: string,
  opts: Record<string, unknown> | undefined,
  policy: WebPolicy | undefined,
  mocks?: Record<string, WebMockResponse>,
): StreamHandle<Uint8Array> {
  const chunkSize = Number(opts?.chunkSize ?? 16384);
  const res = syncWebRequest("GET", rawUrl, undefined, opts, policy, mocks);
  const data = res.bytes;
  return new StreamHandle<Uint8Array>(function* () {
    for (let off = 0; off < data.length; off += chunkSize) {
      yield data.subarray(off, Math.min(off + chunkSize, data.length));
    }
  });
}

// ============================================================================
// 2. Durable SQLite (`use sql`) & KV (`use kv`) via Node 22 `node:sqlite`
// ============================================================================

export class SqlHandle {
  private db: any;
  constructor(dbPath = ":memory:") {
    this.db = openSqlite(dbPath);
  }
  exec(query: string, params: unknown[] = []): { ok: true; changes: number; lastInsertRowid: number } {
    const stmt = this.db.prepare(query);
    const res = stmt.run(...(params as any[]));
    return { ok: true, changes: Number(res.changes), lastInsertRowid: Number(res.lastInsertRowid) };
  }
  query(query: string, params: unknown[] = []): Array<Record<string, unknown>> {
    const stmt = this.db.prepare(query);
    return stmt.all(...(params as any[])).map((row) => ({ ...(row as Record<string, unknown>) }));
  }
  one(query: string, params: unknown[] = []): Record<string, unknown> | null {
    const stmt = this.db.prepare(query);
    const row = stmt.get(...(params as any[]));
    return row ? { ...(row as Record<string, unknown>) } : null;
  }
  close(): void {
    this.db.close();
  }
}

export class KvStore {
  private mem?: Map<string, unknown>;
  private db?: any;

  constructor(sqlitePath?: string, backingMap?: Map<string, unknown>) {
    if (sqlitePath) {
      this.db = openSqlite(sqlitePath);
      this.db.exec("CREATE TABLE IF NOT EXISTS statescript_kv (k TEXT PRIMARY KEY, v TEXT NOT NULL)");
    } else {
      this.mem = backingMap ?? new Map<string, unknown>();
    }
  }

  get(key: string, defaultVal: unknown = null): unknown {
    if (this.db) {
      const row = this.db.prepare("SELECT v FROM statescript_kv WHERE k = ?").get(key) as { v: string } | undefined;
      return row ? JSON.parse(row.v) : defaultVal;
    }
    return this.mem!.has(key) ? this.mem!.get(key) : defaultVal;
  }

  set(key: string, value: unknown): boolean {
    if (this.db) {
      this.db
        .prepare("INSERT INTO statescript_kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v")
        .run(key, JSON.stringify(value));
    } else {
      this.mem!.set(key, value);
    }
    return true;
  }

  del(key: string): boolean {
    if (this.db) {
      const r = this.db.prepare("DELETE FROM statescript_kv WHERE k = ?").run(key);
      return Number(r.changes) > 0;
    }
    return this.mem!.delete(key);
  }

  has(key: string): boolean {
    if (this.db) {
      const row = this.db.prepare("SELECT 1 FROM statescript_kv WHERE k = ?").get(key);
      return Boolean(row);
    }
    return this.mem!.has(key);
  }

  keys(prefix = ""): string[] {
    if (this.db) {
      const rows = this.db
        .prepare("SELECT k FROM statescript_kv WHERE k LIKE ? ORDER BY k")
        .all(`${prefix}%`) as Array<{ k: string }>;
      return rows.map((r) => r.k);
    }
    return Array.from(this.mem!.keys())
      .filter((k) => k.startsWith(prefix))
      .sort();
  }

  incr(key: string, by = 1): number {
    const next = Number(this.get(key, 0)) + by;
    this.set(key, next);
    return next;
  }
}

// ============================================================================
// 3. Zero-Dep Glob, FS Helpers, Structured Git, CSV/NDJSON, Seeded PRNG
// ============================================================================

function globToRegex(pattern: string): RegExp {
  let re = "^";
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i];
    if (ch === "*" && pattern[i + 1] === "*") {
      if (pattern[i + 2] === "/") {
        re += "(?:.*/)?";
        i += 3;
      } else {
        re += ".*";
        i += 2;
      }
    } else if (ch === "*") {
      re += "[^/]*";
      i++;
    } else if (ch === "?") {
      re += "[^/]";
      i++;
    } else if ("\\^$.|+()[]{}".includes(ch)) {
      re += "\\" + ch;
      i++;
    } else {
      re += ch;
      i++;
    }
  }
  re += "$";
  return new RegExp(re);
}

export function fsGlob(baseDir: string, pattern: string): string[] {
  const rx = globToRegex(pattern.replace(/\\/g, "/"));
  const results: string[] = [];
  const skipDirs = new Set([".git", "node_modules"]);
  const walk = (dir: string) => {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      if (ent.isDirectory() && skipDirs.has(ent.name) && !pattern.includes(ent.name)) continue;
      const full = join(dir, ent.name);
      const rel = relative(baseDir, full).replace(/\\/g, "/");
      if (ent.isDirectory()) {
        walk(full);
      } else if (rx.test(rel)) {
        results.push(rel);
      }
    }
  };
  if (existsSync(baseDir)) walk(baseDir);
  return results.sort();
}

export function fsStatInfo(fullPath: string): { exists: boolean; kind: string; size: number; mtimeMs: number } {
  if (!existsSync(fullPath)) return { exists: false, kind: "missing", size: 0, mtimeMs: 0 };
  const st = statSync(fullPath);
  return {
    exists: true,
    kind: st.isDirectory() ? "dir" : st.isFile() ? "file" : "other",
    size: st.size,
    mtimeMs: Math.trunc(st.mtimeMs),
  };
}

export function fsMkdir(fullPath: string): { ok: true; path: string } {
  mkdirSync(fullPath, { recursive: true });
  return { ok: true, path: fullPath };
}

export function fsRemove(fullPath: string): { ok: true; path: string } {
  rmSync(fullPath, { recursive: true, force: true });
  return { ok: true, path: fullPath };
}

export function fsAppend(fullPath: string, text: string): { ok: true; path: string } {
  appendFileSync(fullPath, text, "utf8");
  return { ok: true, path: fullPath };
}

export function gitExec(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] });
}

export function gitStatus(cwd: string) {
  const branch = gitExec(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]).trim();
  const porcelain = gitExec(cwd, ["status", "--porcelain"]);
  const staged: string[] = [];
  const modified: string[] = [];
  const untracked: string[] = [];
  for (const line of porcelain.split("\n")) {
    if (!line) continue;
    const x = line[0];
    const y = line[1];
    const file = line.slice(3);
    if (x === "?" && y === "?") untracked.push(file);
    else {
      if (x !== " " && x !== "?") staged.push(file);
      if (y !== " " && y !== "?") modified.push(file);
    }
  }
  return {
    branch,
    clean: staged.length === 0 && modified.length === 0 && untracked.length === 0,
    staged,
    modified,
    untracked,
  };
}

export function gitLog(cwd: string, limit = 10) {
  const raw = gitExec(cwd, ["log", `-n`, String(limit), "--format=%H%x1f%an%x1f%aI%x1f%s"]);
  return raw
    .split("\n")
    .filter(Boolean)
    .map((ln) => {
      const [sha, author, date, subject] = ln.split("\x1f");
      return { sha, author, date, subject };
    });
}

export function parseCsv(text: string): Array<Record<string, string>> {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let inQuotes = false;
  const s = text.replace(/\r\n/g, "\n");
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (inQuotes) {
      if (ch === '"' && s[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cell += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(cell);
      cell = "";
    } else if (ch === "\n") {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else {
      cell += ch;
    }
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  if (rows.length === 0) return [];
  const header = rows[0].map((h) => h.trim());
  const out: Array<Record<string, string>> = [];
  for (let r = 1; r < rows.length; r++) {
    if (rows[r].length === 1 && rows[r][0] === "") continue;
    const obj: Record<string, string> = {};
    for (let c = 0; c < header.length; c++) {
      obj[header[c]] = rows[r][c] ?? "";
    }
    out.push(obj);
  }
  return out;
}

export class SeededRng {
  private state: number;
  constructor(seed: number | string) {
    const hash = createHash("sha256").update(String(seed)).digest();
    this.state = hash.readUInt32BE(0) || 0x12345678;
  }
  nextFloat(): number {
    // Mulberry32 deterministic PRNG
    this.state = (this.state + 0x6d2b79f5) | 0;
    let t = Math.imul(this.state ^ (this.state >>> 15), 1 | this.state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  nextInt(min: number, max: number): number {
    const lo = Math.ceil(Math.min(min, max));
    const hi = Math.floor(Math.max(min, max));
    return lo + Math.floor(this.nextFloat() * (hi - lo + 1));
  }
  nextUuid(): string {
    const hex = (n: number) => Math.floor(this.nextFloat() * 0xffffffff).toString(16).padStart(8, "0").slice(0, n);
    const a = hex(8);
    const b = hex(4);
    const c = "4" + hex(3);
    const d = ((8 + Math.floor(this.nextFloat() * 4)).toString(16)) + hex(3);
    const e = hex(8) + hex(4);
    return `${a}-${b}-${c}-${d}-${e}`;
  }
}
