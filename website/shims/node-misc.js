// Browser stubs for `node:child_process`, `node:net`, `node:zlib`, `node:module`, `node:worker_threads`, `node:perf_hooks`.
export const performance = globalThis.performance ?? { now: () => Date.now() };
export function execFileSync(cmd, args = []) {
  const full = [cmd, ...args].join(" ");
  if (full.includes("npm test")) return "131 passing (42ms) — simulated browser sandbox\n";
  if (full.includes("git")) return "main (simulated browser sandbox)\n";
  return `[sandboxed sh] ${full}\n`;
}

export function isIP(str) {
  const s = String(str || "");
  if (/^(\d{1,3}\.){3}\d{1,3}$/.test(s)) {
    return s.split(".").every((n) => Number(n) >= 0 && Number(n) <= 255) ? 4 : 0;
  }
  if (/^[0-9a-fA-F:]+$/.test(s) && s.includes(":")) return 6;
  return 0;
}

export function gzipSync(buf) { return buf; }
export function gunzipSync(buf) { return buf; }
export function createRequire() { return () => { throw new Error("require() unavailable in browser sandbox"); }; }
export function availableParallelism() { return Number(globalThis.navigator?.hardwareConcurrency) || 4; }
export class Worker { constructor() { throw new Error("Worker unavailable in browser shim"); } }
export function runShellSync(req) {
  const stdout = execFileSync(req.cmd, req.args ?? []);
  return { ok: true, code: 0, exitCode: 0, stdout, stderr: "" };
}
export function isWasmWorkerPoolAvailable() { return false; }
export function runWasmPoolSync() { throw new Error("WASM worker pool unavailable in browser shim"); }
