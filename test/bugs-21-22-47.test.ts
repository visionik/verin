import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  buildWasmRtModule,
  check,
  compile,
  createWasmRtMachine,
  detectLlvmToolchain,
  parse,
} from "../src/index.ts";
// @ts-ignore - pure ESM helper under plugins/
import { resolveVerinLauncher } from "../plugins/verin/bin/resolve-verin.mjs";

const ROOT = resolve(import.meta.dirname, "..");
const CLI = join(ROOT, "src", "cli.ts");

describe("Bugfixes #21, #22, and #47", () => {
  it("#47: buildWasmRtModule lowers unsafe wasm { local.get $buf.ptr } via ptrtoint ptr to i32", () => {
    const src = `
use unsafe.wasm

input bufCap: i32 = 1024
var bytes: u8[] = u8[bufCap]

fn get_u8_ptr(buf: u8[]): i32 {
  return unsafe wasm { local.get $buf.ptr }
}

view bytes_ptr(): i32 { return get_u8_ptr(bytes) }
state ready { on reset() -> ready() }
`;
    const checked = check(parse(src));
    const tc = detectLlvmToolchain();
    if (!tc.available) return;

    // Must compile cleanly via clang --target=wasm32-unknown-unknown without ptr/i32 mismatch
    const built = buildWasmRtModule(checked, { mode: "fast" });
    assert.ok(built.wasm.byteLength > 0);
    const m = createWasmRtMachine(built, { bufCap: 1024 });
    const ptr = m.view("bytes_ptr");
    assert.equal(typeof ptr, "number");
    assert.ok((ptr as number) > 0, `expected non-zero linear-memory data pointer, got ${ptr}`);

    // Also verify regular compile({ mode: "fast" }) still works
    const { wasm } = compile(src, { mode: "fast" });
    assert.ok(wasm.byteLength > 0);
  });

  it("#22: verin run and verin eval exit with code 1 when script returns fail()", () => {
    const dir = mkdtempSync(join(tmpdir(), "verin-bug22-"));
    try {
      const failFile = join(dir, "fail.verin");
      writeFileSync(failFile, `return fail("boom")\n`, "utf8");

      const runFail = spawnSync(process.execPath, [CLI, "run", failFile], { encoding: "utf8" });
      assert.equal(runFail.status, 1, `expected exit 1 on fail(), got ${runFail.status}: ${runFail.stdout} ${runFail.stderr}`);
      const parsedRun = JSON.parse(runFail.stdout);
      assert.equal(parsedRun.ok, false);
      assert.equal(parsedRun.error, "boom");

      const evalFail = spawnSync(process.execPath, [CLI, "-e", `return fail("bad")`], { encoding: "utf8" });
      assert.equal(evalFail.status, 1, `expected exit 1 on eval fail(), got ${evalFail.status}`);
      assert.equal(JSON.parse(evalFail.stdout).ok, false);

      // Success script still exits 0
      const okFile = join(dir, "ok.verin");
      writeFileSync(okFile, `return { ok: true, value: 42 }\n`, "utf8");
      const runOk = spawnSync(process.execPath, [CLI, "run", okFile], { encoding: "utf8" });
      assert.equal(runOk.status, 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("#21: plugin launcher resolves repo dist/cli.js -> global verin (.cmd on win32) -> npx (.cmd + shell on win32)", () => {
    // 1. Local repo dist/cli.js wins when present
    const repoRes = resolveVerinLauncher("/repo/plugins/verin/bin", {
      platform: "win32",
      envPath: "C:\\npm",
      execPath: "C:\\node\\node.exe",
      exists: (p: string) => p.endsWith("cli.js"),
    });
    assert.equal(repoRes.source, "repo");
    assert.equal(repoRes.cmd, "C:\\node\\node.exe");
    assert.equal(repoRes.shell, false);

    // 2. Global verin.cmd on Windows PATH (when plugin runs from cache without dist/cli.js)
    const winGlobal = resolveVerinLauncher("C:\\Users\\dev\\.claude\\plugins\\verin\\bin", {
      platform: "win32",
      envPath: "C:\\Windows\\System32;C:\\Users\\dev\\AppData\\Roaming\\npm",
      pathDelimiter: ";",
      exists: (p: string) => p.endsWith("verin.cmd"),
    });
    assert.equal(winGlobal.source, "global");
    assert.ok(winGlobal.cmd.endsWith("verin.cmd"));
    assert.equal(winGlobal.shell, true);

    // 3. Windows npx fallback uses npx.cmd + shell: true (never ENOENT on bare npx)
    const winNpx = resolveVerinLauncher("C:\\Users\\dev\\.claude\\plugins\\verin\\bin", {
      platform: "win32",
      envPath: "C:\\Windows\\System32",
      pathDelimiter: ";",
      exists: () => false,
    });
    assert.equal(winNpx.source, "npx");
    assert.equal(winNpx.cmd, "npx.cmd");
    assert.equal(winNpx.shell, true);
    assert.deepEqual(winNpx.prefixArgs, ["-y", "verin-lang"]);

    // 4. POSIX global verin and npx fallback
    const posixGlobal = resolveVerinLauncher("/home/dev/.claude/plugins/verin/bin", {
      platform: "linux",
      envPath: "/usr/local/bin:/usr/bin",
      pathDelimiter: ":",
      exists: (p: string) => p === "/usr/local/bin/verin",
    });
    assert.equal(posixGlobal.source, "global");
    assert.equal(posixGlobal.cmd, "/usr/local/bin/verin");
    assert.equal(posixGlobal.shell, false);

    const posixNpx = resolveVerinLauncher("/home/dev/.claude/plugins/verin/bin", {
      platform: "linux",
      envPath: "/usr/bin",
      pathDelimiter: ":",
      exists: () => false,
    });
    assert.equal(posixNpx.source, "npx");
    assert.equal(posixNpx.cmd, "npx");
    assert.equal(posixNpx.shell, false);
  });
});
