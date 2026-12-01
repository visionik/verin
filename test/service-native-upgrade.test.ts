import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  buildNativeBinary,
  check,
  compile,
  createLiveMachine,
  detectLlvmToolchain,
  migrateMachine,
  normalizeListenSpec,
  parse,
  parseDurationSeconds,
  renderServiceUnits,
  resolveProgramImports,
  runInlineTests,
  runServiceCommand,
  validateServiceNameSpec,
  verifyWasm,
} from "../src/index.ts";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const ROOT_DIR = resolve(__dirname, "..");
const MANAGER_VERIN = join(ROOT_DIR, "packages", "service", "manager.verin");
const NATIVE_SERVER_VERIN = join(ROOT_DIR, "website", "native-server.verin");

const tc = detectLlvmToolchain();

async function waitForLine(
  proc: ReturnType<typeof spawn>,
  pattern: RegExp,
  timeoutMs = 5000,
): Promise<{ match: RegExpMatchArray; output: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    let buf = "";
    const timer = setTimeout(() => {
      rejectPromise(new Error(`Timed out waiting for ${pattern} (got: ${buf})`));
    }, timeoutMs);
    const onData = (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      const m = buf.match(pattern);
      if (m) {
        clearTimeout(timer);
        proc.stdout?.off("data", onData);
        proc.stderr?.off("data", onData);
        resolvePromise({ match: m, output: buf });
      }
    };
    proc.stdout?.on("data", onData);
    proc.stderr?.on("data", onData);
    proc.once("exit", (code) => {
      clearTimeout(timer);
      rejectPromise(new Error(`Process exited early with code ${code} (output: ${buf})`));
    });
  });
}

async function waitForExit(proc: ReturnType<typeof spawn>, timeoutMs = 5000): Promise<number | null> {
  if (proc.exitCode !== null) return proc.exitCode;
  return new Promise((resolvePromise, rejectPromise) => {
    const timer = setTimeout(() => rejectPromise(new Error("Timed out waiting for process exit")), timeoutMs);
    proc.once("exit", (code) => {
      clearTimeout(timer);
      resolvePromise(code);
    });
  });
}

test("1. Self-hosted packages/service/manager.verin passes inline tests & exhaustive formal verification", async () => {
  const src = readFileSync(MANAGER_VERIN, "utf8");
  const testRun = runInlineTests(src, { baseDir: dirname(MANAGER_VERIN) });
  assert.ok(testRun.results.length >= 5, "expected at least 5 inline tests in manager.verin");
  assert.equal(testRun.failed, 0);
  for (const r of testRun.results) {
    assert.equal(r.passed, true, `inline test failed: ${r.name}: ${r.error ?? ""}`);
  }

  const { wasm } = compile(src, { baseDir: dirname(MANAGER_VERIN) });
  const vr = verifyWasm(wasm, { maxDepth: 16, maxStates: 2000 });
  assert.equal(vr.ok, true, `formal verification failed: ${JSON.stringify(vr.violation)}`);
  assert.equal(vr.exhaustive, true);
  assert.ok(vr.statesExplored >= 50);

  // Verify exported pure WASM helpers
  const loopback = await normalizeListenSpec("8080");
  assert.equal(loopback.valid, true);
  assert.equal(loopback.addr, "127.0.0.1:8080");
  assert.equal(loopback.isPublic, false);

  const pub = await normalizeListenSpec("0.0.0.0:8080");
  assert.equal(pub.valid, true);
  assert.equal(pub.isPublic, true);

  assert.equal(await parseDurationSeconds("15m"), 900);
  assert.equal(await parseDurationSeconds("30s"), 30);
  assert.equal(await parseDurationSeconds("bad"), -1);
  assert.equal(await validateServiceNameSpec("verin-web"), true);
  assert.equal(await validateServiceNameSpec("../etc"), false);

  const linuxUnits = await renderServiceUnits({
    name: "verin-web",
    binPath: "/var/lib/verin-web/current/verin-web",
    snapshotPath: "/var/lib/verin-web/snapshot.json",
    stateDir: "/var/lib/verin-web",
    rootDir: "/var/www/verin",
    listenHost: "127.0.0.1",
    listenPort: 8080,
    listenAddr: "127.0.0.1:8080",
    hasListen: true,
    idleTimeoutSec: 900,
    system: true,
    hasNet: true,
    hasFs: true,
    hasProc: false,
    targetPlatform: "linux",
  });
  assert.ok(linuxUnits.serviceUnit?.includes("StateDirectory=verin-web"));
  assert.ok(!linuxUnits.serviceUnit?.includes("verin-verin-web"));
  assert.ok(linuxUnits.socketUnit?.includes("ListenStream=127.0.0.1:8080"));

  const macUnits = await renderServiceUnits({
    name: "verin-web",
    binPath: "/Users/me/.verin/verin-web/current/verin-web",
    snapshotPath: "/Users/me/.verin/verin-web/snapshot.json",
    stateDir: "/Users/me/.verin/verin-web",
    listenHost: "127.0.0.1",
    listenPort: 8080,
    listenAddr: "127.0.0.1:8080",
    hasListen: true,
    idleTimeoutSec: 900,
    system: false,
    hasNet: true,
    hasFs: true,
    hasProc: false,
    targetPlatform: "darwin",
  });
  assert.ok(macUnits.launchdPlist?.includes("org.verin.service.verin-web"));
  assert.ok(macUnits.launchdPlist?.includes("<key>SuccessfulExit</key>"));
});

test("2. transient var + WASM/LLVM native restore_json & migrate parity under ASAN + UBSAN + LeakSanitizer", { skip: !tc.available }, () => {
  const srcV2 = `
version v2

transient var fd = -1
transient var scratch = "init"
var count = 0
var restarts = 0
var tag = "fresh"

migrate from v1 {
  restarts = 0
  tag = "migrated-v1"
}

invariant count >= 0
invariant restarts >= 0

state running {
  on bump(n: int) {
    count += n
    fd = 99
  }
  on restarted {
    restarts += 1
  }
}
`;
  // WASM side
  const { wasm, checked } = compile(srcV2);
  const v1Snap = {
    version: "v1",
    state: "running",
    stateId: 0,
    done: false,
    rootVars: { count: 10 },
    stateVars: {},
    journal: [],
  };
  const migratedRes = migrateMachine(wasm, v1Snap as never);
  assert.equal(migratedRes.ok, true);
  const lm = createLiveMachine(wasm, {}, {}, migratedRes.snapshot);
  lm.step({ name: "restarted" });
  lm.step({ name: "bump", args: [5] });
  const wasmSnap = lm.getSnapshot();
  assert.equal(wasmSnap.version, "v2");
  assert.equal(wasmSnap.rootVars.count, 15);
  assert.equal(wasmSnap.rootVars.restarts, 1);
  assert.equal(wasmSnap.rootVars.tag, "migrated-v1");
  assert.equal("fd" in wasmSnap.rootVars, false, "transient var 'fd' must be excluded from WASM snapshot");
  assert.equal("scratch" in wasmSnap.rootVars, false, "transient var 'scratch' must be excluded from WASM snapshot");

  // LLVM Native side under ASAN + UBSAN + LeakSanitizer (detect_leaks=1)
  const dir = mkdtempSync(join(tmpdir(), "verin-native-mig-asan-"));
  try {
    const binPath = join(dir, "mig_test");
    const driverC = `
#include <assert.h>
#include <stdio.h>
#include <string.h>
#include "machine.h"

int main(void) {
  VerinMachine* m = verin_machine_new(1000000, 0);
  VerinRtHeader* h = (VerinRtHeader*)m;

  /* 1. Valid v1 -> v2 migration */
  const char* v1 = "{\\"version\\":\\"v1\\",\\"state\\":\\"running\\",\\"rootVars\\":{\\"count\\":10}}";
  int32_t rc = verin_machine_restore_json(m, verin_str_lit(h, v1, (uint32_t)strlen(v1)));
  assert(rc == 1);
  verin_rt_reset_step(h);

  verin_machine_step_fast(m, VERIN_EVENT_RESTARTED, NULL, 0);
  VerinVal arg = verin_box_f64(5.0);
  verin_machine_step_fast(m, VERIN_EVENT_BUMP, &arg, 1);

  VerinVal sj = verin_machine_snapshot_json(m);
  VerinStr* s = verin_as_str(sj);
  assert(strstr(s->ptr, "\\"version\\":\\"v2\\"") != NULL);
  assert(strstr(s->ptr, "\\"count\\":15") != NULL);
  assert(strstr(s->ptr, "\\"restarts\\":1") != NULL);
  assert(strstr(s->ptr, "\\"tag\\":\\"migrated-v1\\"") != NULL);
  assert(strstr(s->ptr, "\\"fd\\"") == NULL);
  assert(strstr(s->ptr, "\\"scratch\\"") == NULL);
  verin_rt_reset_step(h);

  /* 2. Unsupported version fails closed with -3 */
  const char* v9 = "{\\"version\\":\\"v9\\",\\"state\\":\\"running\\",\\"rootVars\\":{\\"count\\":1}}";
  assert(verin_machine_restore_json(m, verin_str_lit(h, v9, (uint32_t)strlen(v9))) == -3);
  verin_rt_reset_step(h);

  /* 3. Post-restore invariant violation fails closed with -4 */
  const char* badInv = "{\\"version\\":\\"v2\\",\\"state\\":\\"running\\",\\"rootVars\\":{\\"count\\":-5,\\"restarts\\":0,\\"tag\\":\\"x\\"}}";
  assert(verin_machine_restore_json(m, verin_str_lit(h, badInv, (uint32_t)strlen(badInv))) == -4);
  verin_rt_reset_step(h);

  /* 4. Unknown state fails closed with -2 */
  const char* badSt = "{\\"version\\":\\"v2\\",\\"state\\":\\"nonexistent\\",\\"rootVars\\":{\\"count\\":1}}";
  assert(verin_machine_restore_json(m, verin_str_lit(h, badSt, (uint32_t)strlen(badSt))) == -2);

  verin_machine_free(m);
  printf("ASAN_MIGRATE_PARITY_OK\\n");
  return 0;
}
`;
    buildNativeBinary(checked, {
      outPath: binPath,
      kind: "cli",
      driverCSource: driverC,
      optLevel: "O1",
      lto: "off",
      noCache: true,
      extraCFlags: ["-fsanitize=address,undefined", "-fno-omit-frame-pointer"],
      extraLinkerFlags: ["-fsanitize=address,undefined"],
    });
    const out = execFileSync(binPath, [], {
      encoding: "utf8",
      env: { ...process.env, ASAN_OPTIONS: "detect_leaks=1:halt_on_error=1", UBSAN_OPTIONS: "print_stacktrace=1:halt_on_error=1" },
    });
    assert.ok(out.includes("ASAN_MIGRATE_PARITY_OK"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("3. Live native-server.verin: SIGTERM atomic snapshot, --check-migrate, restore+restarted, --idle-timeout, and LISTEN_FDS=1 handoff", { skip: !tc.available }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "verin-native-live-"));
  try {
    const webRoot = join(dir, "www");
    const snapPath = join(dir, "snapshot.json");
    const binPath = join(dir, "verin-web");
    writeFileSync(join(dir, "dummy"), "");
    execFileSync("mkdir", ["-p", webRoot]);
    writeFileSync(join(webRoot, "index.html"), "<!doctype html><h1>Verin Native Durable</h1>");

    const src = readFileSync(NATIVE_SERVER_VERIN, "utf8");
    const ast = resolveProgramImports(parse(src), { baseDir: dirname(NATIVE_SERVER_VERIN) });
    const checked = check(ast);
    assert.equal(checked.diagnostics.filter((d) => d.severity === "error").length, 0);

    buildNativeBinary(checked, {
      outPath: binPath,
      kind: "app",
      allowCapabilities: ["os", "fs", "net"],
      lto: "thin",
    });

    // 3a. Start fresh server, serve requests, send SIGTERM -> verify atomic snapshot
    const p1 = spawn(binPath, ["--snapshot", snapPath, "--host", "127.0.0.1", "--port", "0", "--root", webRoot]);
    const ready1 = await waitForLine(p1, /READY http:\/\/127\.0\.0\.1:(\d+)/);
    const port1 = Number(ready1.match[1]);
    assert.ok(port1 > 0);

    const hRes = await fetch(`http://127.0.0.1:${port1}/health`);
    assert.equal(hRes.status, 200);
    const indexRes = await fetch(`http://127.0.0.1:${port1}/`);
    assert.equal(indexRes.status, 200);
    assert.ok((await indexRes.text()).includes("Verin Native Durable"));
    const stats1 = (await (await fetch(`http://127.0.0.1:${port1}/api/stats`)).json()) as Record<string, unknown>;
    assert.equal(stats1.engine, "verin-llvm-native");
    assert.equal(stats1.version, "v2");
    assert.ok(Number(stats1.pid) > 0);
    if (process.platform === "linux") assert.ok(Number(stats1.rssBytes) > 0);

    p1.kill("SIGTERM");
    const code1 = await waitForExit(p1, 4000);
    assert.equal(code1, 0, "SIGTERM should exit cleanly with code 0");
    assert.equal(existsSync(snapPath), true, "SIGTERM must atomically save snapshot.json");

    const savedSnap = JSON.parse(readFileSync(snapPath, "utf8")) as {
      state: string;
      version: string;
      rootVars: Record<string, unknown>;
    };
    assert.equal(savedSnap.state, "serving");
    assert.equal(savedSnap.version, "v2");
    assert.ok(Number(savedSnap.rootVars.totalReqs) >= 3);
    assert.equal("listenFd" in savedSnap.rootVars, false, "transient listenFd must be excluded");
    assert.equal("conns" in savedSnap.rootVars, false, "transient conns must be excluded");

    // 3b. --check-migrate dry-run tests (v1 migration, v99 fail-closed, invariant fail-closed)
    const v1Path = join(dir, "v1.json");
    writeFileSync(v1Path, JSON.stringify({ version: "v1", state: "serving", rootVars: { totalReqs: 42, totalH1: 40, totalH2: 2 } }));
    const chkV1 = spawnSync(binPath, ["--check-migrate", v1Path], { encoding: "utf8" });
    assert.equal(chkV1.status, 0);
    const chkV1Json = JSON.parse(chkV1.stdout);
    assert.equal(chkV1Json.ok, true);
    assert.equal(chkV1Json.migrated, true);
    assert.equal(chkV1Json.snapshot.rootVars.lastProto, "migrated-v1");
    assert.equal(chkV1Json.snapshot.rootVars.totalReqs, 42);

    const v99Path = join(dir, "v99.json");
    writeFileSync(v99Path, JSON.stringify({ version: "v99", state: "serving", rootVars: { totalReqs: 1, totalH1: 1, totalH2: 0 } }));
    const chkV99 = spawnSync(binPath, ["--check-migrate", v99Path], { encoding: "utf8" });
    assert.equal(chkV99.status, 1);
    assert.equal(JSON.parse(chkV99.stdout).rc, -3);

    const badInvPath = join(dir, "badinv.json");
    writeFileSync(badInvPath, JSON.stringify({ version: "v2", state: "serving", rootVars: { totalReqs: 10, totalH1: 1, totalH2: 0, restarts: 0 } }));
    const chkInv = spawnSync(binPath, ["--check-migrate", badInvPath], { encoding: "utf8" });
    assert.equal(chkInv.status, 1);
    assert.equal(JSON.parse(chkInv.stdout).rc, -4);

    // 3c. Restart from saved snapshot -> verifies `restarted` event & counter continuity + `--idle-timeout 1s` scale-to-zero!
    const p2 = spawn(binPath, [
      "--snapshot",
      snapPath,
      "--idle-timeout",
      "1s",
      "--host",
      "127.0.0.1",
      "--port",
      "0",
      "--root",
      webRoot,
    ]);
    const ready2 = await waitForLine(p2, /READY http:\/\/127\.0\.0\.1:(\d+).*restored=true restarts=1/);
    const port2 = Number(ready2.match[1]);
    const stats2 = (await (
      await fetch(`http://127.0.0.1:${port2}/api/stats`, { headers: { Connection: "close" } })
    ).json()) as Record<string, unknown>;
    assert.equal(stats2.restarts, 1);
    assert.ok(Number(stats2.requests) >= 3, "durable totalReqs must carry over across restart");

    // Wait for --idle-timeout 1s to trigger automatic scale-to-zero exit(0)!
    const code2 = await waitForExit(p2, 5000);
    assert.equal(code2, 0, "--idle-timeout should gracefully save snapshot and exit 0");

    // 3d. Live LISTEN_FDS=1 socket activation handoff across two sequential native server processes!
    const pyCheck = spawnSync("python3", ["--version"], { encoding: "utf8" });
    if (pyCheck.status === 0) {
      const sockSnap = join(dir, "sock-snap.json");
      const pyScript = `
import os, socket, subprocess, sys, time, json, urllib.request

bin_path, web_root, snap_path = sys.argv[1], sys.argv[2], sys.argv[3]
srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
srv.bind(("127.0.0.1", 0))
srv.listen(128)
port = srv.getsockname()[1]

def spawn_with_fd3():
    def preexec():
        os.dup2(srv.fileno(), 3)
        os.set_inheritable(3, True)
        os.environ["LISTEN_FDS"] = "1"
        os.environ["LISTEN_PID"] = str(os.getpid())
    return subprocess.Popen(
        [bin_path, "--snapshot", snap_path, "--host", "127.0.0.1", "--port", str(port), "--root", web_root],
        stdout=subprocess.PIPE, stderr=subprocess.PIPE, close_fds=False, preexec_fn=preexec
    )

p1 = spawn_with_fd3()
line1 = p1.stdout.readline().decode()
assert f":{port}" in line1, f"expected inherited port {port}, got {line1}"
with urllib.request.urlopen(f"http://127.0.0.1:{port}/health", timeout=3) as r:
    assert r.status == 200
with urllib.request.urlopen(f"http://127.0.0.1:{port}/api/stats", timeout=3) as r:
    s1 = json.loads(r.read().decode())
p1.terminate()
assert p1.wait(timeout=4) == 0

# Spawn second release inheriting the EXACT same pre-bound FD 3 + snapshot!
p2 = spawn_with_fd3()
line2 = p2.stdout.readline().decode()
assert "restored=true restarts=1" in line2, f"expected restored line, got {line2}"
with urllib.request.urlopen(f"http://127.0.0.1:{port}/api/stats", timeout=3) as r:
    s2 = json.loads(r.read().decode())
assert s2["restarts"] == 1
assert s2["requests"] >= 2
p2.terminate()
assert p2.wait(timeout=4) == 0
srv.close()
print("LISTEN_FDS_HANDOFF_OK")
`;
      const pyRes = spawnSync("python3", ["-c", pyScript, binPath, webRoot, sockSnap], { encoding: "utf8" });
      assert.equal(pyRes.status, 0, `LISTEN_FDS test failed: ${pyRes.stderr}\n${pyRes.stdout}`);
      assert.ok(pyRes.stdout.includes("LISTEN_FDS_HANDOFF_OK"));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("4. verin service CLI: explicit install vs upgrade, loopback default, --when-idle (no --whenidle), dry-run migrate, rollback, uninstall", { skip: !tc.available }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "verin-service-cli-"));
  try {
    const baseDir = join(dir, "services");
    const appV1 = join(dir, "worker-v1.verin");
    const appV2 = join(dir, "worker-v2.verin");

    writeFileSync(
      appV1,
      `version v1
var count = 0
state running {
  on tick { count += 1 }
}
`,
    );
    writeFileSync(
      appV2,
      `version v2
var count = 0
var tag = "fresh"
migrate from v1 {
  tag = "upgraded-from-v1"
}
invariant count >= 0
state running {
  on tick { count += 1 }
}
`,
    );

    // Reject --whenidle explicitly
    await assert.rejects(
      () => runServiceCommand(["upgrade", "demo", "--whenidle", "--base-dir", baseDir]),
      /--when-idle/,
    );

    // Upgrade on non-existent service fails cleanly
    const missingUp = await runServiceCommand(["upgrade", "demo", "--base-dir", baseDir]);
    assert.equal(missingUp.ok, false);
    assert.equal(missingUp.data.error, "not_found");

    // Install dry-run verifies loopback default and public bind notice
    const dryLoop = await runServiceCommand([
      "install",
      appV1,
      "--name",
      "demo",
      "--listen",
      "8080",
      "--idle-timeout",
      "15m",
      "--base-dir",
      baseDir,
      "--dry-run",
    ]);
    assert.equal(dryLoop.ok, true);
    assert.equal((dryLoop.data.listen as { addr: string }).addr, "127.0.0.1:8080");
    assert.equal((dryLoop.data.listen as { isPublic: boolean }).isPublic, false);

    const dryPub = await runServiceCommand([
      "install",
      appV1,
      "--name",
      "demo",
      "--listen",
      "0.0.0.0:8080",
      "--base-dir",
      baseDir,
      "--dry-run",
    ]);
    assert.equal(dryPub.ok, true);
    assert.equal((dryPub.data.listen as { isPublic: boolean }).isPublic, true);
    assert.ok(dryPub.message.includes("all interfaces"));

    // Real install (isolated --base-dir skips real systemctl)
    const inst = await runServiceCommand([
      "install",
      appV1,
      "--name",
      "demo",
      "--listen",
      "8080",
      "--idle-timeout",
      "10m",
      "--lto",
      "off",
      "--base-dir",
      baseDir,
    ]);
    assert.equal(inst.ok, true, inst.message);
    const rel1 = String(inst.data.releaseId);

    // Duplicate install rejected without --force
    const dup = await runServiceCommand(["install", appV1, "--name", "demo", "--base-dir", baseDir]);
    assert.equal(dup.ok, false);
    assert.equal(dup.data.error, "already_exists");

    // Seed a v1 snapshot and test upgrade --dry-run -> v2 migration
    const snapPath = join(baseDir, "demo", "snapshot.json");
    writeFileSync(snapPath, JSON.stringify({ version: "v1", state: "running", rootVars: { count: 77 } }));

    const dryUp = await runServiceCommand([
      "upgrade",
      "demo",
      appV2,
      "--lto",
      "off",
      "--base-dir",
      baseDir,
      "--dry-run",
    ]);
    assert.equal(dryUp.ok, true, dryUp.message);
    assert.equal(dryUp.data.migrated, true);

    // Seed an incompatible v99 snapshot -> upgrade MUST abort fail-closed without touching active release!
    writeFileSync(snapPath, JSON.stringify({ version: "v99", state: "running", rootVars: { count: 77 } }));
    const badUp = await runServiceCommand(["upgrade", "demo", appV2, "--lto", "off", "--base-dir", baseDir]);
    assert.equal(badUp.ok, false);
    assert.equal(badUp.data.rc, -3);

    // Restore valid v1 snapshot -> full upgrade with zero repeated flags + --when-idle!
    writeFileSync(snapPath, JSON.stringify({ version: "v1", state: "running", rootVars: { count: 77 } }));
    const up = await runServiceCommand([
      "upgrade",
      "demo",
      appV2,
      "--when-idle",
      "--lto",
      "off",
      "--base-dir",
      baseDir,
    ]);
    assert.equal(up.ok, true, up.message);
    assert.equal(up.data.previousRelease, rel1);
    assert.equal(up.data.migrated, true);
    assert.ok(existsSync(String(up.data.backupSnapshot)));

    // list, status, snapshot --export, start/stop/restart, rollback, uninstall (preserving snapshot), uninstall --purge
    const ls = await runServiceCommand(["list", "--base-dir", baseDir]);
    assert.equal(ls.ok, true);
    assert.ok(ls.message.includes("demo"));
    assert.ok(ls.message.includes("127.0.0.1:8080"));

    const st = await runServiceCommand(["status", "demo", "--base-dir", baseDir]);
    assert.equal(st.ok, true);
    assert.equal(st.data.previousRelease, rel1);

    const exportPath = join(dir, "exported.json");
    const sn = await runServiceCommand(["snapshot", "demo", "--export", exportPath, "--base-dir", baseDir]);
    assert.equal(sn.ok, true);
    assert.equal(JSON.parse(readFileSync(exportPath, "utf8")).rootVars.count, 77);

    const stopRes = await runServiceCommand(["stop", "demo", "--when-idle", "--base-dir", baseDir]);
    assert.equal(stopRes.ok, true);
    const startRes = await runServiceCommand(["start", "demo", "--base-dir", baseDir]);
    assert.equal(startRes.ok, true);
    const restartRes = await runServiceCommand(["restart", "demo", "--when-idle", "--base-dir", baseDir]);
    assert.equal(restartRes.ok, true);

    const rb = await runServiceCommand(["rollback", "demo", "--base-dir", baseDir]);
    assert.equal(rb.ok, true);
    assert.equal(rb.data.activeRelease, rel1);

    // Uninstall preserves snapshot.json by default
    const un = await runServiceCommand(["uninstall", "demo", "--base-dir", baseDir]);
    assert.equal(un.ok, true);
    assert.equal(un.data.snapshotPreserved, true);
    assert.equal(existsSync(snapPath), true);

    // Uninstall --purge removes everything
    const purge = await runServiceCommand(["uninstall", "demo", "--purge", "--base-dir", baseDir]);
    assert.equal(purge.ok, true);
    assert.equal(existsSync(join(baseDir, "demo")), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
