import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { buildNativeFlowBinary, check, detectLlvmToolchain, parse } from "../src/index.ts";

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    return err?.code === "EPERM";
  }
}

async function getFreePort(): Promise<number> {
  return new Promise((res, rej) => {
    const srv = createServer();
    srv.unref();
    srv.on("error", rej);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => res(port));
    });
  });
}

async function tcpExchange(port: number, payload: string): Promise<string> {
  return new Promise((res, rej) => {
    const sock = createConnection({ host: "127.0.0.1", port });
    let buf = "";
    const timer = setTimeout(() => {
      sock.destroy();
      rej(new Error("TCP exchange timeout"));
    }, 3000);
    sock.on("connect", () => sock.write(payload));
    sock.on("data", (d) => {
      buf += d.toString("utf8");
      if (buf.includes("\n")) {
        clearTimeout(timer);
        sock.end();
        res(buf);
      }
    });
    sock.on("error", (e) => {
      clearTimeout(timer);
      rej(e);
    });
  });
}

describe("Phase 3: Native Actor-Thread Flow Supervisor", () => {
  it("1. Compiles and runs examples/07-release-flow.verin with feeds, gates, informs, triggers, & cancels", () => {
    const tc = detectLlvmToolchain();
    if (!tc.available) return;

    const dir = mkdtempSync(join(tmpdir(), "verin-p3-rel-"));
    try {
      const src = readFileSync(resolve("examples/07-release-flow.verin"), "utf8");
      const checked = check(parse(src));
      const binPath = join(dir, "release-flow");
      const built = buildNativeFlowBinary(checked, {
        outPath: binPath,
        profile: "dev",
        lto: "off",
      });
      assert.equal(built.flowName, "ReleaseFlow");
      assert.equal(built.nodes.length, 6);

      const raw = execFileSync(
        binPath,
        [
          "--send", "ci:build:sha123",
          "--wait",
          "--send", "reviewer:approve:alice",
          "--wait",
          "--send", "deployer:fail:boom",
          "--wait",
          "--send", "watchdog:trip:overheat",
        ],
        { encoding: "utf8" },
      );

      assert.ok(raw.includes("[builder] built sha123"), `missing builder output:\n${raw}`);
      assert.ok(raw.includes("[reviewer] approved by alice"), `missing reviewer output:\n${raw}`);
      assert.ok(raw.includes("[deployer] shipped sha123"), `missing deployer ship output:\n${raw}`);
      assert.ok(raw.includes("[audit #1] sha123"), `missing audit output:\n${raw}`);
      assert.ok(raw.includes("[rollback] compensated for: boom"), `missing rollback trigger output:\n${raw}`);

      const lines = raw.trim().split("\n");
      const summary = JSON.parse(lines[lines.length - 1]!);
      assert.equal(summary.flowName, "ReleaseFlow");
      assert.equal(summary.halted, false);
      assert.equal(summary.nodes.reviewer.state, "approved");
      assert.equal(summary.nodes.deployer.cancelled, true);
      assert.equal(summary.nodes.ci.cancelled, true);
      assert.equal(summary.nodes.rollback.state, "done");
      assert.equal(summary.nodes.rollback.output, "boom");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("2. Live in-flight cancels wire trips VerinCancelToken and reaps child + grandchild across threads", () => {
    const tc = detectLlvmToolchain();
    if (!tc.available) return;

    const dir = mkdtempSync(join(tmpdir(), "verin-p3-cancel-"));
    try {
      const pidFile = join(dir, "gc.pid");
      const src = `
        use proc
        machine Worker {
          state idle {
            on run() {
              r = proc.exec("sh", ["-c", "sleep 30 & echo $! > ${pidFile}; wait"], null, { graceMs: 150 })
              -> done(r)
            }
          }
          final state done(res: any)
        }
        machine Watchdog {
          state armed {
            on trip() {
              emit tripped()
            } -> tripped
          }
          final state tripped
        }
        flow CancelLive {
          w = Worker()
          dog = Watchdog()
          dog.tripped cancels w
        }
      `;
      const checked = check(parse(src));
      const binPath = join(dir, "cancel-live");
      buildNativeFlowBinary(checked, {
        outPath: binPath,
        allowCapabilities: ["proc"],
        profile: "dev",
        lto: "off",
      });

      const t0 = Date.now();
      const raw = execFileSync(
        binPath,
        ["--send", "w:run", "--sleep-ms", "200", "--send", "dog:trip"],
        { encoding: "utf8" },
      );
      const elapsed = Date.now() - t0;

      const summary = JSON.parse(raw.trim().split("\n").pop()!);
      assert.equal(summary.nodes.w.cancelled, true);
      assert.equal(summary.nodes.dog.state, "tripped");
      assert.ok(elapsed < 4000, `expected prompt cross-thread cancel reaping, took ${elapsed}ms`);

      const gcPid = Number.parseInt(readFileSync(pidFile, "utf8").trim(), 10);
      assert.ok(gcPid > 1);
      assert.equal(isPidAlive(gcPid), false, `grandchild PID ${gcPid} must be reaped by cancels wire!`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("3. Per-node with { sh: sh.allow(...), fs: fs.readonly(...) } attenuation enforced natively", () => {
    const tc = detectLlvmToolchain();
    if (!tc.available) return;

    const dir = mkdtempSync(join(tmpdir(), "verin-p3-caps-"));
    try {
      const targetFile = join(dir, "out.txt");
      const src = `
        use sh
        use fs
        machine Restricted {
          state idle {
            on runAllowed() {
              r = try $\`echo ok-allowed\`
              -> done(r)
            }
            on runDenied() {
              r = try $\`printf blocked\`
              -> done(r)
            }
            on writeDenied() {
              r = fs.write("${targetFile}", "nope")
              -> done(r)
            }
          }
          final state done(res: any)
        }
        flow CapFlow {
          n = Restricted() under caps(
            sh: sh.allow(["echo"]),
            fs: fs.readonly(["*"])
          )
        }
      `;
      const checked = check(parse(src));
      const binPath = join(dir, "cap-flow");
      buildNativeFlowBinary(checked, {
        outPath: binPath,
        allowCapabilities: ["sh", "fs"],
        profile: "dev",
        lto: "off",
      });

      const run = (ev: string) => {
        const raw = execFileSync(binPath, ["--send", `n:${ev}`], { encoding: "utf8" });
        return JSON.parse(raw.trim().split("\n").pop()!).nodes.n.output;
      };

      const rOk = run("runAllowed");
      assert.equal(rOk.ok, true);
      assert.equal(rOk.stdout, "ok-allowed\n");

      const rDeny = run("runDenied");
      assert.equal(rDeny.ok, false);
      assert.equal(rDeny.reason, "denied");

      const rFs = run("writeDenied");
      assert.equal(rFs.ok, false);
      assert.ok(String(rFs.error ?? "").includes("fs.readonly"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("4. OTP supervise { strategy: oneForOne, maxRestarts: 2, window: 10s, onEscalate: halt }", () => {
    const tc = detectLlvmToolchain();
    if (!tc.available) return;

    const dir = mkdtempSync(join(tmpdir(), "verin-p3-sup-"));
    try {
      const src = `
        machine Flaky {
          var n: int = 0
          invariant n < 10
          state idle {
            on boom() {
              n = 99
            }
            on ping() {
              n += 1
            }
          }
        }
        flow SupFlow {
          supervise {
            strategy: oneForOne
            maxRestarts: 2
            window: 10s
            onEscalate: halt
          }
          f = Flaky()
        }
      `;
      const checked = check(parse(src));
      const binPath = join(dir, "sup-flow");
      buildNativeFlowBinary(checked, {
        outPath: binPath,
        profile: "dev",
        lto: "off",
      });

      // 2 crashes within 10s window -> both recovered cleanly (exit 0, restarts == 2)
      const okOut = execFileSync(
        binPath,
        ["--send", "f:boom", "--wait", "--send", "f:boom", "--wait", "--send", "f:ping"],
        { encoding: "utf8" },
      );
      const okSum = JSON.parse(okOut.trim().split("\n").pop()!);
      assert.equal(okSum.halted, false);
      assert.equal(okSum.nodes.f.restarts, 2);

      // 3rd crash exceeds maxRestarts: 2 -> escalates with halt (exit 1, halted == true)
      const haltRes = spawnSync(
        binPath,
        ["--send", "f:boom", "--wait", "--send", "f:boom", "--wait", "--send", "f:boom"],
        { encoding: "utf8" },
      );
      assert.equal(haltRes.status, 1);
      const haltSum = JSON.parse(haltRes.stdout.trim().split("\n").pop()!);
      assert.equal(haltSum.halted, true);
      assert.equal(haltSum.nodes.f.restarts, 2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("5. Multi-replica TCP server (* 4 + SO_REUSEPORT) serves concurrent clients and exits cleanly on SIGTERM", async () => {
    const tc = detectLlvmToolchain();
    if (!tc.available) return;

    const dir = mkdtempSync(join(tmpdir(), "verin-p3-tcp-"));
    try {
      const port = await getFreePort();
      const src = `
        use net
        machine EchoWorker {
          input port: int = 0
          var lfd: int = -1
          state listening {
            entry {
              lfd = net.listen("127.0.0.1", port)
            }
            on tick() {
              ev = net.poll([lfd], 50)
              if ev.len > 0 {
                cfd = net.accept(lfd)
                if cfd >= 0 {
                  net.setNonBlocking(cfd, false)
                  line = net.readLine(cfd)
                  net.write(cfd, "ECHO:" + line)
                  net.close(cfd)
                }
              }
            }
            exit {
              if lfd >= 0 {
                net.close(lfd)
                lfd = -1
              }
            }
          }
        }
        flow EchoCluster {
          workers = EchoWorker(port: ${port}) * 4
        }
      `;
      const checked = check(parse(src));
      const binPath = join(dir, "echo-cluster");
      buildNativeFlowBinary(checked, {
        outPath: binPath,
        allowCapabilities: ["net"],
        profile: "dev",
        lto: "off",
      });

      const child = spawn(binPath, ["--json"], { stdio: ["ignore", "pipe", "pipe"] });
      let stdout = "";
      child.stdout.on("data", (d) => { stdout += d.toString("utf8"); });

      // Wait briefly for SO_REUSEPORT listeners to bind
      await new Promise((r) => setTimeout(r, 150));

      // Fire 12 concurrent requests across the 4 kernel-load-balanced worker threads
      const replies = await Promise.all(
        Array.from({ length: 12 }, (_, i) => tcpExchange(port, `msg-${i}\n`)),
      );
      for (let i = 0; i < 12; i++) {
        assert.equal(replies[i], `ECHO:msg-${i}\n`);
      }

      const exitPromise = new Promise<number | null>((res) => child.on("exit", (code) => res(code)));
      child.kill("SIGTERM");
      const code = await exitPromise;
      assert.equal(code, 0);
      const summary = JSON.parse(stdout.trim().split("\n").pop()!);
      assert.equal(summary.nodes.workers.replicas, 4);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("6. ThreadSanitizer (-fsanitize=thread) & AddressSanitizer (-fsanitize=address) clean on concurrent flow", () => {
    const tc = detectLlvmToolchain();
    if (!tc.available) return;

    const dir = mkdtempSync(join(tmpdir(), "verin-p3-san-"));
    try {
      const src = `
        machine Producer {
          state ready {
            on go(n: int) {
              for i in 0..n {
                emit item(i)
              }
              emit readyGate()
            } -> done
          }
          final state done
        }
        machine Consumer {
          var total: int = 0
          state listening {
            on take(x: int) {
              total += x
              emit seen(total)
            }
          }
        }
        machine Sink {
          var last: int = 0
          state listening {
            on record(v: int) {
              last = v
            }
          }
        }
        edge Fast = { buffer: 8, overflow: "drop_oldest" }
        flow SanFlow {
          p = Producer()
          c = Consumer()
          s = Sink()
          p.item      feeds   c.take
          p.readyGate gates   c
          c.seen      informs s.record : Fast
        }
      `;
      const checked = check(parse(src));

      // ASAN + LSan
      const asanBin = join(dir, "san-asan");
      buildNativeFlowBinary(checked, {
        outPath: asanBin,
        profile: "dev",
        lto: "off",
        extraCFlags: ["-fsanitize=address", "-g"],
        extraLinkerFlags: ["-fsanitize=address"],
      });
      const asanOut = execFileSync(asanBin, ["--send", "p:go:25"], { encoding: "utf8" });
      const asanSum = JSON.parse(asanOut.trim().split("\n").pop()!);
      assert.equal(asanSum.halted, false);
      assert.equal(asanSum.nodes.p.state, "done");

      // TSan
      const tsanBin = join(dir, "san-tsan");
      buildNativeFlowBinary(checked, {
        outPath: tsanBin,
        profile: "dev",
        lto: "off",
        extraCFlags: ["-fsanitize=thread", "-g"],
        extraLinkerFlags: ["-fsanitize=thread"],
      });
      const tsanOut = execFileSync(tsanBin, ["--send", "p:go:25"], { encoding: "utf8" });
      const tsanSum = JSON.parse(tsanOut.trim().split("\n").pop()!);
      assert.equal(tsanSum.halted, false);
      assert.equal(tsanSum.nodes.p.state, "done");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
