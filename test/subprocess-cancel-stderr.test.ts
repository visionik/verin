import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { compile, initMachine, stepMachine, buildNativeBinary, detectLlvmToolchain } from "../src/index.ts";
import { runShellSync } from "../src/shell-worker.ts";

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    return err?.code === "EPERM";
  }
}

describe("Phase 2: Hardened Subprocess Reaping, Bounded Circular Stderr, & VerinCancelToken", () => {
  it("JS host captures bounded stderr on success, failure, empty, and 256 KiB overflow without deadlock", () => {
    const src = `
      machine ShTest {
        use sh
        use proc
        state idle {
          on runOk() {
            r = $\`sh -c "printf out-ok; printf err-on-success >&2"\`
            -> done(r)
          }
          on runFail() {
            r = try $\`sh -c "printf out-fail; printf err-on-fail >&2; exit 7"\`
            -> done(r)
          }
          on runEmpty() {
            r = $\`sh -c "printf only-out"\`
            -> done(r)
          }
          on runOverflow() {
            r = proc.exec("node", ["-e", "process.stderr.write('A'.repeat(262144) + 'TAIL_MARKER_END'); process.stdout.write('ok')"])
            -> done(r)
          }
          on runCustomCap() {
            r = proc.exec("node", ["-e", "process.stderr.write('X'.repeat(4096) + 'MINI_END')"], null, { stderrTail: 128 })
            -> done(r)
          }
        }
        final state done(res: any)
      }
    `;
    const compiled = compile(src);
    const opts = { allow: ["sh", "proc"] };

    const rOk = stepMachine(compiled.wasm, initMachine(compiled.wasm, {}, opts).snapshot, { name: "runOk" }, opts);
    assert.equal(rOk.ok, true);
    const okOut = rOk.output as any;
    assert.equal(okOut.ok, true);
    assert.equal(okOut.code, 0);
    assert.equal(okOut.exitCode, 0);
    assert.equal(okOut.stdout, "out-ok");
    assert.equal(okOut.stderr, "err-on-success");

    const rFail = stepMachine(compiled.wasm, initMachine(compiled.wasm, {}, opts).snapshot, { name: "runFail" }, opts);
    const failOut = rFail.output as any;
    assert.equal(failOut.ok, false);
    assert.equal(failOut.code, 7);
    assert.equal(failOut.exitCode, 7);
    assert.equal(failOut.stdout, "out-fail");
    assert.equal(failOut.stderr, "err-on-fail");

    const rEmpty = stepMachine(compiled.wasm, initMachine(compiled.wasm, {}, opts).snapshot, { name: "runEmpty" }, opts);
    const emptyOut = rEmpty.output as any;
    assert.equal(emptyOut.ok, true);
    assert.equal(emptyOut.stdout, "only-out");
    assert.equal(emptyOut.stderr, "");

    const rOver = stepMachine(compiled.wasm, initMachine(compiled.wasm, {}, opts).snapshot, { name: "runOverflow" }, opts);
    const overOut = rOver.output as any;
    assert.equal(overOut.ok, true);
    assert.equal(overOut.stdout, "ok");
    assert.ok(overOut.stderr.startsWith("[stderr truncated]\n"), "expected truncation prefix");
    assert.ok(overOut.stderr.endsWith("TAIL_MARKER_END"), "expected circular tail end preserved");
    assert.ok(overOut.stderr.length <= 16384 + "[stderr truncated]\n".length);

    const rMini = stepMachine(compiled.wasm, initMachine(compiled.wasm, {}, opts).snapshot, { name: "runCustomCap" }, opts);
    const miniOut = rMini.output as any;
    assert.equal(miniOut.ok, true);
    assert.ok(miniOut.stderr.startsWith("[stderr truncated]\n"));
    assert.ok(miniOut.stderr.endsWith("MINI_END"));
    assert.equal(miniOut.stderr.length, 128 + "[stderr truncated]\n".length);
  });

  it("JS host enforces within timeout and reaps child + background grandchild process group", () => {
    const dir = mkdtempSync(join(tmpdir(), "verin-p2-js-"));
    try {
      const pidFile = join(dir, "gc.pid");
      const src = `
        machine TimeoutTest {
          use sh
          state idle {
            on runWithin() {
              r = under budget(time: 250ms) {
                try $\`sh -c "sleep 30 & echo $! > ${pidFile}; wait"\`
              }
              -> done(r)
            }
          }
          final state done(res: any)
        }
      `;
      const compiled = compile(src);
      const t0 = Date.now();
      const opts = { allow: ["sh"], killGraceMs: 150 };
      const init = initMachine(compiled.wasm, {}, opts);
      const stepped = stepMachine(compiled.wasm, init.snapshot, { name: "runWithin" }, opts);
      const elapsed = Date.now() - t0;

      const out = stepped.output as any;
      assert.equal(out.ok, false);
      assert.equal(out.code, -1);
      assert.equal(out.exitCode, -1);
      assert.equal(out.reason, "timeout");
      assert.ok(elapsed < 4000, `expected prompt timeout reaping, took ${elapsed}ms`);

      const gcPid = Number.parseInt(readFileSync(pidFile, "utf8").trim(), 10);
      assert.ok(gcPid > 1, `expected valid grandchild PID, got ${gcPid}`);
      assert.equal(isPidAlive(gcPid), false, `grandchild PID ${gcPid} should have been reaped!`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("JS host supports in-flight SharedArrayBuffer cancelFlag reaping grandchild", async () => {
    const dir = mkdtempSync(join(tmpdir(), "verin-p2-jscancel-"));
    try {
      const pidFile = join(dir, "gc.pid");
      const cancelBuf = new SharedArrayBuffer(4);
      const cancelFlag = new Int32Array(cancelBuf);

      // Trigger cancellation from a background timer thread while runShellSync blocks this thread
      const triggerWorker = new Worker(
        `
        const { workerData } = require("node:worker_threads");
        const arr = new Int32Array(workerData.cancelBuf);
        setTimeout(() => {
          Atomics.store(arr, 0, 1);
          Atomics.notify(arr, 0, 1);
        }, 200);
        `,
        { eval: true, workerData: { cancelBuf } },
      );

      const t0 = Date.now();
      const res = runShellSync({
        cmd: "sh",
        args: ["-c", `sleep 30 & echo $! > "${pidFile}"; wait`],
        killGraceMs: 150,
        cancelFlag,
      });
      const elapsed = Date.now() - t0;
      await triggerWorker.terminate();

      assert.equal(res.ok, false);
      assert.equal(res.code, -1);
      assert.equal(res.exitCode, -1);
      assert.equal(res.reason, "cancelled");
      assert.ok(elapsed < 4000, `expected prompt cancel reaping, took ${elapsed}ms`);

      const gcPid = Number.parseInt(readFileSync(pidFile, "utf8").trim(), 10);
      assert.ok(gcPid > 1);
      assert.equal(isPidAlive(gcPid), false, `grandchild PID ${gcPid} should have been reaped on cancel!`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("Native POSIX proc.exec + sh + within: bounded circular stderr, timeout, & grandchild reaping", () => {
    const tc = detectLlvmToolchain();
    if (!tc.available) return;

    const dir = mkdtempSync(join(tmpdir(), "verin-p2-native-"));
    try {
      const pidFile = join(dir, "gc.pid");
      const src = `
        use sh
        use proc
        var last: any = null
        view result(): any = last
        state idle {
          on runOk() {
            last = $\`sh -c "printf out-ok; printf err-on-success >&2"\`
            -> done
          }
          on runFail() {
            last = try $\`sh -c "printf out-fail; printf err-on-fail >&2; exit 7"\`
            -> done
          }
          on runOverflow() {
            last = proc.exec("node", ["-e", "process.stderr.write('B'.repeat(262144) + 'NAT_TAIL_END'); process.stdout.write('ok')"])
            -> done
          }
          on runTimeout() {
            last = proc.exec("sh", ["-c", "sleep 30 & echo $! > ${pidFile}; wait"], null, { timeout: 250, graceMs: 150 })
            -> done
          }
          on runWithin() {
            last = under budget(time: 200ms) {
              proc.exec("sh", ["-c", "sleep 30"], null, { graceMs: 100 })
            }
            -> done
          }
        }
        final state done
      `;
      const compiled = compile(src);
      const binPath = join(dir, "native-proc-test");
      buildNativeBinary(compiled.checked, {
        kind: "exe",
        outPath: binPath,
        allowCapabilities: ["proc", "sh"],
        profile: "dev",
        lto: "off",
      });

      const runEv = (ev: string) => {
        const out = execFileSync(binPath, ["--event", ev, "--view", "result"], { encoding: "utf8" });
        return JSON.parse(out);
      };

      const okRes = runEv("runOk");
      assert.equal(okRes.ok, true);
      assert.equal(okRes.code, 0);
      assert.equal(okRes.exitCode, 0);
      assert.equal(okRes.stdout, "out-ok");
      assert.equal(okRes.stderr, "err-on-success");

      const failRes = runEv("runFail");
      assert.equal(failRes.ok, false);
      assert.equal(failRes.code, 7);
      assert.equal(failRes.exitCode, 7);
      assert.equal(failRes.stdout, "out-fail");
      assert.equal(failRes.stderr, "err-on-fail");

      const overRes = runEv("runOverflow");
      assert.equal(overRes.ok, true);
      assert.equal(overRes.stdout, "ok");
      assert.ok(overRes.stderr.startsWith("[stderr truncated]\n"));
      assert.ok(overRes.stderr.endsWith("NAT_TAIL_END"));
      assert.ok(overRes.stderr.length <= 16384 + "[stderr truncated]\n".length);

      const t0 = Date.now();
      const toRes = runEv("runTimeout");
      const elapsed = Date.now() - t0;
      assert.equal(toRes.ok, false);
      assert.equal(toRes.code, -1);
      assert.equal(toRes.exitCode, -1);
      assert.equal(toRes.reason, "timeout");
      assert.ok(elapsed < 4000, `expected prompt native timeout reaping, took ${elapsed}ms`);

      const gcPid = Number.parseInt(readFileSync(pidFile, "utf8").trim(), 10);
      assert.ok(gcPid > 1);
      assert.equal(isPidAlive(gcPid), false, `native grandchild PID ${gcPid} should have been reaped!`);

      const t1 = Date.now();
      const wRes = runEv("runWithin");
      const elapsedW = Date.now() - t1;
      assert.equal(wRes.ok, false);
      assert.equal(wRes.reason, "timeout");
      assert.ok(elapsedW < 4000, `expected native within timeout reaping, took ${elapsedW}ms`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("Native VerinCancelToken wakes poll() from another pthread and reaps child + grandchild", () => {
    const tc = detectLlvmToolchain();
    if (!tc.available) return;

    const dir = mkdtempSync(join(tmpdir(), "verin-p2-natcancel-"));
    try {
      const pidFile = join(dir, "gc.pid");
      const src = `
        use proc
        var last: any = null
        view result(): any = last
        state idle {
          on run() {
            last = proc.exec("sh", ["-c", "sleep 30 & echo $! > ${pidFile}; wait"], null, { graceMs: 150 })
            -> done
          }
        }
        final state done
      `;
      const compiled = compile(src);
      const driverC = `
        #define _POSIX_C_SOURCE 200809L
        #include <pthread.h>
        #include <stdio.h>
        #include <time.h>
        #include "machine.h"

        static void* cancel_thread(void* arg) {
          VerinCancelToken* tok = (VerinCancelToken*)arg;
          struct timespec ts = { 0, 200000000L }; /* 200ms */
          nanosleep(&ts, NULL);
          verin_cancel_trigger(tok, VERIN_CANCEL_CANCELLED);
          return NULL;
        }

        int main(void) {
          VerinMachine* m = verin_machine_new(1000000, 0);
          VerinRtHeader* h = (VerinRtHeader*)m;
          VerinCancelToken tok;
          verin_cancel_init(&tok, 0);
          verin_rt_set_cancel(h, &tok);
          verin_machine_start(m);

          pthread_t tid;
          pthread_create(&tid, NULL, cancel_thread, &tok);
          verin_machine_step_fast(m, 0, NULL, 0);
          pthread_join(tid, NULL);

          VerinVal rv = verin_machine_eval_view(m, 0, NULL, 0);
          VerinVal j = verin_json_encode(h, rv);
          VerinStr* s = (VerinStr*)(uintptr_t)(j & VERIN_PTR_MASK);
          fwrite(s->ptr, 1, s->len, stdout);
          printf("\\n");

          verin_rt_set_cancel(h, NULL);
          verin_cancel_destroy(&tok);
          verin_machine_free(m);
          return 0;
        }
      `;
      const binPath = join(dir, "cancel-target");
      buildNativeBinary(compiled.checked, {
        kind: "exe",
        outPath: binPath,
        driverCSource: driverC,
        allowCapabilities: ["proc"],
        extraLinkerFlags: ["-lpthread"],
        profile: "dev",
        lto: "off",
      });

      const t0 = Date.now();
      const raw = execFileSync(binPath, [], { encoding: "utf8" }).trim();
      const elapsed = Date.now() - t0;
      const out = JSON.parse(raw);

      assert.equal(out.ok, false);
      assert.equal(out.code, -1);
      assert.equal(out.exitCode, -1);
      assert.equal(out.reason, "cancelled");
      assert.ok(elapsed < 4000, `expected prompt native pthread cancel, took ${elapsed}ms`);

      const gcPid = Number.parseInt(readFileSync(pidFile, "utf8").trim(), 10);
      assert.ok(gcPid > 1);
      assert.equal(isPidAlive(gcPid), false, `grandchild PID ${gcPid} should have been reaped by VerinCancelToken!`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("Pure native binary keeps zero pthread/fork/exec/eventfd symbols", () => {
    const tc = detectLlvmToolchain();
    if (!tc.available) return;

    const dir = mkdtempSync(join(tmpdir(), "verin-p2-pure-"));
    try {
      const src = `
        machine PureAdd {
          state idle {
            on add(a: int, b: int) { -> done(a + b) }
          }
          final state done(res: int)
        }
      `;
      const compiled = compile(src);
      const binPath = join(dir, "pure-add");
      buildNativeBinary(compiled.checked, {
        kind: "exe",
        outPath: binPath,
        profile: "dev",
        lto: "off",
      });
      const syms = execFileSync("nm", ["-u", binPath], { encoding: "utf8" });
      for (const forbidden of ["pthread_create", "fork", "execvp", "eventfd", "socket"]) {
        assert.equal(syms.includes(forbidden), false, `pure binary should not reference ${forbidden}`);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
