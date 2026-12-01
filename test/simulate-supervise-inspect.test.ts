import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildNativeBinary,
  compile,
  detectLlvmToolchain,
  FlowRunner,
  flowToMermaid,
  inspectLiveServiceSocket,
  parse,
  runInlineTests,
  runServiceCommand,
} from "../src/index.ts";

function hasClang(): boolean {
  try {
    return Boolean(detectLlvmToolchain().clangPath);
  } catch {
    return false;
  }
}

test("1. Deterministic simulate + mock blocks in Verin inline tests mock host fns, clock, and fs", () => {
  const src = `
    use clock, fs

    host fn pmmAllocPage(order: i32): i32
      ensures result >= -1 && result < 32

    host fn pmmZeroPage(pfn: i32): bool

    var pages: i32[] = i32[4]
    var lastTs: int = 0
    var loadedText: str = ""
    var oomCount: int = 0

    invariant forall i in 0..4: pages[i] >= 0 && pages[i] < 32

    view pageAt(slot: int): int { return pages[slot] }
    view getLastTs(): int { return lastTs }
    view getLoadedText(): str { return loadedText }
    view getOoms(): int { return oomCount }

    state ready {
      on cowFault(slot: int, order: int) {
        let pfn = pmmAllocPage(order)
        if pfn >= 0 {
          if pmmZeroPage(pfn) {
            pages[slot] = pfn
            lastTs = clock.now()
          }
        } else {
          oomCount += 1
        }
      }
      on loadCfg(path: str) {
        loadedText = fs.read(path).text
      }
    }

    test "explicit start inside simulate mocks host fn, clock, and fs" {
      simulate(seed: 42) {
        mock pmmAllocPage(order) => order > 0 ? -1 : 12
        mock pmmZeroPage(pfn) => true
        mock clock.now() => 1700000000000
        mock fs.read(path) => "cfg:" + path

        m = start()
        m.send(cowFault(0, 0))
        assert m.pageAt(0) == 12
        assert m.getLastTs() == 1700000000000
        assert m.getOoms() == 0

        m.send(cowFault(1, 2))
        assert m.getOoms() == 1
        assert m.pageAt(1) == 0

        m.send(loadCfg("demo.conf"))
        assert m.getLoadedText() == "cfg:demo.conf"
        assert m.invariantsHold
      }
    }

    test "implicit handle inside simulate supports bare send and view calls" {
      simulate(seed: 7) {
        mock pmmAllocPage(order) => 5
        mock pmmZeroPage(pfn) => true
        mock clock.now() => 12345

        send(cowFault(2, 0))
        assert state == "ready"
        assert pageAt(2) == 5
        assert getLastTs() == 12345
        assert invariantsHold
      }
    }
  `;

  const suite = runInlineTests(src);
  assert.equal(suite.failed, 0, `Inline simulate tests failed: ${JSON.stringify(suite.results, null, 2)}`);
  assert.equal(suite.passed, 2);
});

test("2. OTP-style supervise on flow graphs enforces restForOne, oneForOne, oneForAll, sliding window, and escalation", () => {
  const makeFlowSrc = (strategy: string, onEscalate: string, maxRestarts = 2) => `
    machine Worker {
      var seq: int = 0
      invariant seq >= 0
      state ready {
        on bump { seq += 1 }
        on crash { seq = -1 }
      }
    }

    flow Pipeline {
      supervise {
        strategy: ${strategy}
        maxRestarts: ${maxRestarts}
        window: 10s
        onEscalate: ${onEscalate}
      }

      ingress = Worker
      ledger = Worker
      notifier = Worker
    }
  `;

  // 1. restForOne + halt escalation
  let now = 1000;
  const prog1 = parse(makeFlowSrc("restForOne", "halt", 2));
  const mermaid = flowToMermaid(prog1.flows[0]!);
  assert.match(mermaid, /supervise: strategy=restForOne maxRestarts=2 window=10000ms onEscalate=halt/);

  const runner1 = new FlowRunner(prog1, undefined, { clockNow: () => now });
  runner1.send("ingress", { name: "bump" });
  runner1.send("ledger", { name: "bump" });
  runner1.send("notifier", { name: "bump" });

  // Crash ledger -> ingress untouched, ledger & downstream notifier both restarted!
  runner1.send("ledger", { name: "crash" });
  let s = runner1.summary();
  assert.equal(s.nodes.ingress.rootVars.seq, 1);
  assert.equal(s.nodes.ingress.restarts, 0);
  assert.equal(s.nodes.ledger.rootVars.seq, 0);
  assert.equal(s.nodes.ledger.restarts, 1);
  assert.equal(s.nodes.notifier.rootVars.seq, 0);
  assert.equal(s.nodes.notifier.restarts, 1);
  assert.equal(s.supervisionLog?.length, 1);
  assert.deepEqual(s.supervisionLog![0]!.restartedNodes, ["ledger", "notifier"]);

  // 2nd crash within 10s window -> allowed (restarts == 2)
  now += 1000;
  runner1.send("ledger", { name: "crash" });
  assert.equal(runner1.summary().nodes.ledger.restarts, 2);

  // 3rd crash within 10s window -> exceeds maxRestarts=2 -> escalates (halt)!
  now += 1000;
  assert.throws(() => runner1.send("ledger", { name: "crash" }), /supervision escalated \(halt\)/);
  assert.equal(runner1.halted, true);
  assert.equal(runner1.summary().halted, true);

  // 2. oneForAll restarts ALL nodes including ingress
  const runnerAll = new FlowRunner(parse(makeFlowSrc("oneForAll", "alert", 1)));
  runnerAll.send("ingress", { name: "bump" });
  runnerAll.send("ledger", { name: "bump" });
  runnerAll.send("notifier", { name: "bump" });
  runnerAll.send("notifier", { name: "crash" });
  const sAll = runnerAll.summary();
  assert.equal(sAll.nodes.ingress.rootVars.seq, 0);
  assert.equal(sAll.nodes.ingress.restarts, 1);
  assert.equal(sAll.nodes.ledger.restarts, 1);
  assert.equal(sAll.nodes.notifier.restarts, 1);
  // 2nd crash escalates with `alert` (does not throw)
  runnerAll.send("notifier", { name: "crash" });
  assert.equal(runnerAll.summary().supervisionLog?.[1]?.escalated, "alert");

  // 3. oneForOne restarts ONLY the crashed node
  const runnerOne = new FlowRunner(parse(makeFlowSrc("oneForOne", "drain", 1)));
  runnerOne.send("ingress", { name: "bump" });
  runnerOne.send("ledger", { name: "bump" });
  runnerOne.send("notifier", { name: "bump" });
  runnerOne.send("ledger", { name: "crash" });
  const sOne = runnerOne.summary();
  assert.equal(sOne.nodes.ingress.rootVars.seq, 1);
  assert.equal(sOne.nodes.ledger.rootVars.seq, 0);
  assert.equal(sOne.nodes.notifier.rootVars.seq, 1);
  // 2nd crash escalates to `drain`
  runnerOne.send("ledger", { name: "crash" });
  assert.equal(runnerOne.draining, true);
});

test("3. Live verin service inspect connects to a running native --app binary over Unix domain socket", { skip: !hasClang() }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "verin-inspect-live-"));
  const binPath = join(dir, "live-svc");
  const sockPath = join(dir, "inspect.sock");
  let child: ReturnType<typeof spawn> | null = null;
  try {
    const src = `
      use os, net

      var ticks: int = 0
      var activeConns: int = 0

      view health(): str { return "ok" }
      view tickCount(): int { return ticks }
      view active_conns(): int { return activeConns }

      state serving {
        on tick {
          ticks += 1
          os.sleepMs(10)
        }
      }
    `;
    const { checked } = compile(src);
    buildNativeBinary(checked, {
      outPath: binPath,
      kind: "app",
      optLevel: "O1",
      lto: "off",
      allowCapabilities: ["os", "net"],
    });

    child = spawn(binPath, ["--inspect-socket", sockPath], { stdio: "pipe" });

    // Wait up to 3s for inspect socket to appear
    const deadline = Date.now() + 3000;
    while (!existsSync(sockPath) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(existsSync(sockPath), `Inspect socket did not appear at ${sockPath}`);

    // Direct socket inspection
    const payload = await inspectLiveServiceSocket(sockPath);
    assert.equal(payload.ok, true);
    assert.equal(payload.done, false);
    assert.ok(Number(payload.pid) > 0);
    const snap = payload.snapshot as Record<string, any>;
    assert.equal(snap.state, "serving");
    const views = payload.views as Record<string, any>;
    assert.equal(views.health, "ok");
    assert.ok(Number(views.tickCount) >= 1, `Expected tickCount >= 1, got ${views.tickCount}`);

    // CLI `verin service inspect` command
    const cliRes = await runServiceCommand(["inspect", "demo", "--socket", sockPath, "--json"]);
    assert.equal(cliRes.ok, true, `verin service inspect failed: ${cliRes.message}`);
    assert.equal((cliRes.data as any).views.health, "ok");

    // Clean SIGTERM shutdown removes the Unix socket
    const exitPromise = new Promise<number | null>((resolveExit) => {
      child!.once("exit", (code) => resolveExit(code));
    });
    child.kill("SIGTERM");
    const exitCode = await exitPromise;
    assert.equal(exitCode, 0);
    assert.equal(existsSync(sockPath), false, "Inspect socket must be unlinked on clean shutdown");
  } finally {
    if (child && child.exitCode === null) {
      child.kill("SIGKILL");
    }
    rmSync(dir, { recursive: true, force: true });
  }
});
