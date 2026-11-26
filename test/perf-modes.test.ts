import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  compile,
  initMachine,
  stepMachine,
  createLiveMachine,
  evalView,
  evalViews,
  migrateMachine,
  readManifest,
  verifyJournal,
  InvariantViolationError,
} from "../src/index.ts";

const COUNTER_SRC = `
version v1
var count = 0
var total = 0
var label = "init"

invariant count >= 0

view summary {
  { count: count, total: total, label: label }
}

state active {
  on add(n) {
    count += int(n)
    total = total + int(n)
  }
  on set_raw(n) {
    count = int(n)
  }
  on tx_fail(n) {
    res = transact {
      count += int(n)
      total += int(n)
      rollback "abort"
    }
    label = res.rolledBack ? "rolled_back" : "committed"
  }
  on loop_work(n) {
    s = 0
    for i in 0..int(n) {
      s = s + i
    }
    total = total + s
  }
  on ping(msg) {
    emit pong(msg, count)
  }
  on finish -> done(total)
}

final state done(result)
`;

test("1. Zero-compromise numeric WASM globals survive snapshot round-trip, transact rollback, evalView, and migrate", () => {
  const { wasm } = compile(COUNTER_SRC);
  const manifest = readManifest(wasm);
  assert.equal(manifest.fuelMetering, "full");
  assert.ok(manifest.numericRootGlobals?.includes("count"));
  assert.ok(manifest.numericRootGlobals?.includes("total"));
  assert.ok(!manifest.numericRootGlobals?.includes("label"));

  // init -> stepMachine round-trip
  let cur = initMachine(wasm);
  assert.equal(cur.snapshot.rootVars.count, 0);
  assert.equal(cur.snapshot.rootVars.total, 0);

  cur = stepMachine(wasm, cur.snapshot, { name: "add", args: [5] });
  assert.equal(cur.snapshot.rootVars.count, 5);
  assert.equal(cur.snapshot.rootVars.total, 5);

  // evalView & evalViews load numeric globals accurately from snapshot
  const sumView = evalView(wasm, cur.snapshot, "summary") as any;
  assert.deepEqual(sumView, { count: 5, total: 5, label: "init" });
  assert.deepEqual((evalViews(wasm, cur.snapshot) as any).summary, { count: 5, total: 5, label: "init" });

  // transact rollback restores numeric WASM globals cleanly!
  cur = stepMachine(wasm, cur.snapshot, { name: "tx_fail", args: [99] });
  assert.equal(cur.snapshot.rootVars.count, 5);
  assert.equal(cur.snapshot.rootVars.total, 5);
  assert.equal(cur.snapshot.rootVars.label, "rolled_back");

  // Restore into LiveMachine and verify live updates + getSnapshot
  const live = createLiveMachine(wasm, {}, {}, cur.snapshot);
  live.step({ name: "add", args: [7] });
  assert.equal(live.getSnapshot().rootVars.count, 12);
  assert.equal(live.getSnapshot().rootVars.total, 12);

  // Migrate v1 -> v2 preserves and mutates numeric globals
  const v2Src = `
version v2
var count = 0
var total = 0
var bonus = 0
var label = "init"

migrate from v1 {
  bonus = count * 10
  count = count + 1
}

state active {
  on add(n) { count += int(n) }
}
`;
  const { wasm: v2Wasm } = compile(v2Src);
  const migrated = migrateMachine(v2Wasm, live.getSnapshot());
  assert.equal(migrated.snapshot.version, "v2");
  assert.equal(migrated.snapshot.rootVars.count, 13);
  assert.equal(migrated.snapshot.rootVars.bonus, 120);
  assert.equal(migrated.snapshot.rootVars.total, 12);
});

test("2. Safe vs Fast mode presets and individual flag overrides work independently", () => {
  // Compile-time presets & overrides
  const safeWasm = compile(COUNTER_SRC).wasm;
  const fastWasm = compile(COUNTER_SRC, { mode: "fast" }).wasm;
  const fastFullFuelWasm = compile(COUNTER_SRC, { mode: "fast", fuelMetering: "full" }).wasm;
  const safeOffFuelWasm = compile(COUNTER_SRC, { mode: "safe", fuelMetering: "off" }).wasm;

  assert.equal(readManifest(safeWasm).fuelMetering, "full");
  assert.equal(readManifest(fastWasm).fuelMetering, "loops");
  assert.equal(readManifest(fastFullFuelWasm).fuelMetering, "full");
  assert.equal(readManifest(safeOffFuelWasm).fuelMetering, "off");

  // Fuel behavior: full meters straight-line stmts; loops meters only loops; off meters nothing
  const liveSafe = createLiveMachine(safeWasm);
  const rSafeAdd = liveSafe.step({ name: "add", args: [2] });
  assert.ok(rSafeAdd.fuelUsed > 0);

  const liveLoops = createLiveMachine(fastWasm, {}, { mode: "fast", fuelLimit: 50 });
  const rLoopsAdd = liveLoops.step({ name: "add", args: [2] });
  assert.equal(rLoopsAdd.fuelUsed, 0);
  assert.throws(() => liveLoops.step({ name: "loop_work", args: [200] }), /Fuel budget exceeded/);

  const liveOff = createLiveMachine(safeOffFuelWasm, {}, { fuelLimit: 50 });
  const rOffLoop = liveOff.step({ name: "loop_work", args: [200] });
  assert.equal(rOffLoop.fuelUsed, 0);
  assert.equal(rOffLoop.snapshot.rootVars.total, (200 * 199) / 2);

  // Safe mode enforces invariants + records hash-chained journal
  const sSafe = createLiveMachine(safeWasm, {}, { mode: "safe" });
  sSafe.step({ name: "add", args: [3] });
  assert.ok(sSafe.getSnapshot().journal.length >= 1);
  assert.equal(verifyJournal(sSafe.getSnapshot().journal).ok, true);
  assert.throws(() => sSafe.step({ name: "set_raw", args: [-1] }), InvariantViolationError);

  // Fast mode skips invariants + skips journal + defers snapshot sync until getSnapshot()
  const sFast = createLiveMachine(fastWasm, {}, { mode: "fast" });
  sFast.step({ name: "add", args: [3] });
  assert.equal(sFast.getSnapshot().journal.length, 0);
  // Lazy snapshots: before getSnapshot(), rootVars wasn't eagerly flushed on same-state step; getSnapshot() flushes it!
  sFast.step({ name: "add", args: [4] });
  assert.equal(sFast.getSnapshot().rootVars.count, 7);
  // Invariant check skipped in fast mode
  sFast.step({ name: "set_raw", args: [-5] });
  assert.equal(sFast.getSnapshot().rootVars.count, -5);

  // Individual overrides on top of `mode: "fast"`
  const sFastWithInv = createLiveMachine(fastWasm, {}, { mode: "fast", checkInvariants: true });
  assert.throws(() => sFastWithInv.step({ name: "set_raw", args: [-1] }), InvariantViolationError);

  const sFastWithJournal = createLiveMachine(fastWasm, {}, { mode: "fast", recordJournal: true });
  sFastWithJournal.step({ name: "add", args: [1] });
  sFastWithJournal.step({ name: "finish" });
  const jSnap = sFastWithJournal.getSnapshot();
  assert.ok(jSnap.journal.length >= 2);
  assert.equal(verifyJournal(jSnap.journal).ok, true);

  // Individual overrides on top of `mode: "safe"`
  const sSafeNoInv = createLiveMachine(safeWasm, {}, { mode: "safe", checkInvariants: false, recordJournal: false });
  sSafeNoInv.step({ name: "set_raw", args: [-9] });
  assert.equal(sSafeNoInv.getSnapshot().rootVars.count, -9);
  assert.equal(sSafeNoInv.getSnapshot().journal.length, 0);
});

test("3. LiveMachine.stepFast handles emits, refusals, transitions, and lazy snapshot flushing", () => {
  const { wasm } = compile(COUNTER_SRC, { mode: "fast" });
  const live = createLiveMachine(wasm, {}, { mode: "fast" });

  const r1 = live.stepFast("add", [10]);
  assert.equal(r1.ok, true);
  assert.equal(r1.state, "active");
  assert.equal(r1.done, false);
  assert.deepEqual(r1.emits, []);

  const r2 = live.stepFast("ping", ["hello"]);
  assert.equal(r2.ok, true);
  assert.deepEqual(r2.emits, [{ port: "pong", args: ["hello", 10] }]);

  const rRef = live.stepFast("unknown_ev");
  assert.equal(rRef.ok, false);
  assert.ok(rRef.refused?.reason.includes("unknown_ev"));

  // getSnapshot() flushes lazy numeric WASM globals cleanly
  assert.equal(live.getSnapshot().rootVars.count, 10);
  assert.equal(live.view("summary") && (live.view("summary") as any).count, 10);

  const rDone = live.stepFast("finish");
  assert.equal(rDone.ok, true);
  assert.equal(rDone.done, true);
  assert.equal(rDone.state, "done");
  assert.equal(live.getSnapshot().output, 10);
});

test("4. Specialized string/record imports preserve exact semantics and respect capability namespaces", () => {
  const src = `
use kv

state active {
  on check_ops(s) {
    idx = s.indexOf("world")
    idx2 = s.indexOf("o", 5)
    sl1 = s.slice(6)
    sl2 = s.slice(0, 5)
    st = s.starts("hello")
    en = s.ends("!")
    cc = s.charCode(0)
    tr = "  hi  ".trim()
    sp = "a,b,c".split(",")
    ln = s.len
    hs = s.has("wor")
    r = { a: 1 }
    r = r.set("b", 2)
    r = r.set("__proto__", 99)
    hasB = r.has("b")
    r = r.del("a")
    hasA = r.has("a")
    kv.set("k1", 42)
    kvHas = kv.has("k1")
    kv.del("k1")
    kvHasAfter = kv.has("k1")
    emit out({
      idx: idx, idx2: idx2, sl1: sl1, sl2: sl2,
      st: st, en: en, cc: cc, tr: tr, sp: sp, ln: ln,
      hs: hs, hasB: hasB, hasA: hasA,
      kvHas: kvHas, kvHasAfter: kvHasAfter
    })
  }
}
`;
  const { wasm } = compile(src);
  const live = createLiveMachine(wasm);
  const r = live.stepFast("check_ops", ["hello world!"]);
  assert.equal(r.ok, true);
  assert.deepEqual(r.emits[0].args[0], {
    idx: 6,
    idx2: 7,
    sl1: "world!",
    sl2: "hello",
    st: true,
    en: true,
    cc: 104,
    tr: "hi",
    sp: ["a", "b", "c"],
    ln: 12,
    hs: true,
    hasB: true,
    hasA: false,
    kvHas: true,
    kvHasAfter: false,
  });
});

test("5. CLI flags --mode, --fuel, --no-invariants, --journal override presets cleanly", () => {
  const dir = mkdtempSync(join(tmpdir(), "statescript-perf-cli-"));
  try {
    const stPath = join(dir, "counter.st");
    const wasmFastPath = join(dir, "counter-fast.wasm");
    const wasmOffPath = join(dir, "counter-off.wasm");
    const snapFastPath = join(dir, "snap-fast.json");
    const snapJournalPath = join(dir, "snap-journal.json");
    writeFileSync(stPath, COUNTER_SRC, "utf8");

    const cli = join(process.cwd(), "src/cli.ts");
    execFileSync(process.execPath, [cli, "compile", stPath, "-o", wasmFastPath, "--mode", "fast"]);
    assert.equal(readManifest(new Uint8Array(readFileSync(wasmFastPath))).fuelMetering, "loops");

    execFileSync(process.execPath, [cli, "compile", stPath, "-o", wasmOffPath, "--mode", "fast", "--fuel", "off"]);
    assert.equal(readManifest(new Uint8Array(readFileSync(wasmOffPath))).fuelMetering, "off");

    execFileSync(process.execPath, [cli, "run", stPath, "--mode", "fast", "--snapshot", snapFastPath]);
    const snapFast = JSON.parse(readFileSync(snapFastPath, "utf8"));
    assert.equal(snapFast.journal.length, 0);

    // Individual --journal overrides --mode fast
    execFileSync(process.execPath, [cli, "run", stPath, "--mode", "fast", "--journal", "--snapshot", snapJournalPath]);
    const snapJournal = JSON.parse(readFileSync(snapJournalPath, "utf8"));
    assert.equal(snapJournal.journal.length, 1);

    // Individual --no-invariants overrides --mode safe
    execFileSync(process.execPath, [
      cli,
      "run",
      stPath,
      "--mode",
      "safe",
      "--no-invariants",
      "--snapshot",
      snapFastPath,
      "--event",
      "set_raw:-42",
    ]);
    const snapAfter = JSON.parse(readFileSync(snapFastPath, "utf8"));
    assert.equal(snapAfter.rootVars.count, -42);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
