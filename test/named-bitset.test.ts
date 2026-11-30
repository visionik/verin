import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  buildNativeBinary,
  check,
  compile,
  createLiveMachine,
  detectLlvmToolchain,
  emitLean4,
  emitSmtLib,
  emitTlaPlus,
  parse,
  verifyWasm,
} from "../src/index.ts";

function runTriple(src: string, viewName: string, args: unknown[] = []): { safe: any; fast: any; llvm: any } {
  const safeRes = compile(src, { baseDir: process.cwd(), mode: "safe" });
  const fastRes = compile(src, { baseDir: process.cwd(), mode: "fast" });
  const safeOut = createLiveMachine(safeRes.wasm, {}, { fuelLimit: 5_000_000 }).view(viewName, ...args);
  const fastOut = createLiveMachine(fastRes.wasm, {}, { fuelLimit: 5_000_000 }).view(viewName, ...args);

  if (!detectLlvmToolchain().available) {
    return { safe: safeOut, fast: fastOut, llvm: fastOut };
  }
  const dir = mkdtempSync(join(tmpdir(), "verin-bitset-"));
  try {
    const exe = join(dir, "test_bin");
    buildNativeBinary(fastRes.checked, { mode: "fast", kind: "exe", outPath: exe });
    const cliArgs = ["--view", args.length ? `${viewName}:${args.map((a) => String(a)).join(",")}` : viewName];
    const out = execFileSync(exe, cliArgs, { encoding: "utf8" }).trim();
    return { safe: safeOut, fast: fastOut, llvm: JSON.parse(out) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function assertBalancedParens(text: string, label: string): void {
  let depth = 0;
  for (const ch of text) {
    if (ch === "(") depth++;
    else if (ch === ")") depth--;
    assert.ok(depth >= 0, `${label}: unmatched ')'`);
  }
  assert.equal(depth, 0, `${label}: unclosed '(' (depth=${depth})`);
}

test("1. Named bitset literals, reads/writes, methods, coalescing, explicit bits & fns match across Safe WASM, Fast WASM, and LLVM", () => {
  const src = `
bitset Ready : u8 {
  ramClean,
  diskClean,
  queuesClean,
  clockSynced,
  entropyFresh,
}

bitset Perms : u16 {
  read = 0,
  write = 1,
  exec = 4,
  admin = 15,
}

fn score(r: Ready): int {
  base = r.count() * 10
  if r.all() { return base + 100 }
  if r.has(Ready.ramClean + Ready.diskClean) { return base + 5 }
  return base
}

fn exercise(dynBit: bool): record {
  r: Ready = Ready {}
  initRaw = r.raw()
  initNone = r.none()
  initAny = r.any()

  // Coalesced clear + sets -> single constant store (7)
  r.clear()
  r.ramClean = true
  r.diskClean = true
  r.queuesClean = true
  afterThreeRaw = r.raw()
  afterThreeCount = r.count()
  afterThreeAll = r.all()
  afterThreeAny = r.any()
  afterThreeRam = r.ramClean
  afterThreeClock = r.clockSynced

  // Dynamic write
  r.clockSynced = dynBit
  r.entropyFresh = true
  afterDynRaw = r.raw()
  afterDynAll = r.all()
  afterDynScore = score(r)

  // Coalesced clear of two flags
  r.clockSynced = false
  r.entropyFresh = false
  afterClearTwoRaw = r.raw()

  // Fill + literal constructor with dynamic field
  r.fill()
  filledRaw = r.raw()
  filledAll = r.all()
  filledScore = score(r)

  lit: Ready = Ready { ramClean: true, entropyFresh: dynBit }
  litRaw = lit.raw()

  // Explicit bit positions
  p: Perms = Perms { read: true, exec: true, admin: true }
  permsRaw = p.raw()
  permsExec = p.exec
  permsWrite = p.write
  permsAllConst = Perms.ALL

  // Coexistence with indexed bitset(128)
  idxBits = bitset(128)
  idxBits.set(65)
  idxHas65 = idxBits.test(65)

  return {
    initRaw: initRaw,
    initNone: initNone,
    initAny: initAny,
    afterThreeRaw: afterThreeRaw,
    afterThreeCount: afterThreeCount,
    afterThreeAll: afterThreeAll,
    afterThreeAny: afterThreeAny,
    afterThreeRam: afterThreeRam,
    afterThreeClock: afterThreeClock,
    afterDynRaw: afterDynRaw,
    afterDynAll: afterDynAll,
    afterDynScore: afterDynScore,
    afterClearTwoRaw: afterClearTwoRaw,
    filledRaw: filledRaw,
    filledAll: filledAll,
    filledScore: filledScore,
    litRaw: litRaw,
    permsRaw: permsRaw,
    permsExec: permsExec,
    permsWrite: permsWrite,
    permsAllConst: permsAllConst,
    idxHas65: idxHas65,
    readyAllConst: Ready.ALL,
    readyNoneConst: Ready.NONE,
    readyClockConst: Ready.clockSynced
  }
}

view run_true(): record = exercise(true)
view run_false(): record = exercise(false)

state idle { on go -> done }
final state done
`;

  const expectedTrue = {
    initRaw: 0,
    initNone: true,
    initAny: false,
    afterThreeRaw: 7,
    afterThreeCount: 3,
    afterThreeAll: false,
    afterThreeAny: true,
    afterThreeRam: true,
    afterThreeClock: false,
    afterDynRaw: 31,
    afterDynAll: true,
    afterDynScore: 150,
    afterClearTwoRaw: 7,
    filledRaw: 31,
    filledAll: true,
    filledScore: 150,
    litRaw: 17,
    permsRaw: 1 + 16 + 32768,
    permsExec: true,
    permsWrite: false,
    permsAllConst: 1 + 2 + 16 + 32768,
    idxHas65: true,
    readyAllConst: 31,
    readyNoneConst: 0,
    readyClockConst: 8,
  };

  const rTrue = runTriple(src, "run_true");
  assert.deepEqual(rTrue.safe, expectedTrue);
  assert.deepEqual(rTrue.fast, expectedTrue);
  assert.deepEqual(rTrue.llvm, expectedTrue);

  const rFalse = runTriple(src, "run_false");
  assert.equal(rFalse.safe.afterDynRaw, 23);
  assert.equal(rFalse.safe.afterDynAll, false);
  assert.equal(rFalse.safe.afterDynScore, 45);
  assert.equal(rFalse.safe.litRaw, 1);
  assert.deepEqual(rFalse.fast, rFalse.safe);
  assert.deepEqual(rFalse.llvm, rFalse.safe);
});

test("2. Compile-time errors catch bitset typos, duplicates, empty declarations, reserved names, and width overflow", () => {
  const cases: Array<{ name: string; src: string; pattern: RegExp }> = [
    {
      name: "typo in literal",
      src: `
bitset Ready { ramClean, diskClean }
var r = Ready { ramClen: true }
state s { on go -> d }
final state d
`,
      pattern: /Unknown flag 'ramClen' in bitset 'Ready'/,
    },
    {
      name: "typo in flag read",
      src: `
bitset Ready { ramClean, diskClean }
var r = Ready {}
view ok: bool = r.ramClen
state s { on go -> d }
final state d
`,
      pattern: /Unknown flag 'ramClen' on bitset 'Ready'/,
    },
    {
      name: "typo in flag write",
      src: `
bitset Ready { ramClean, diskClean }
var r = Ready {}
state s { on go { r.ramClen = true } -> d }
final state d
`,
      pattern: /Unknown flag 'ramClen' on bitset 'Ready'/,
    },
    {
      name: "typo in static flag",
      src: `
bitset Ready { ramClean, diskClean }
view m: int = Ready.bogus
state s { on go -> d }
final state d
`,
      pattern: /Unknown flag 'bogus' on bitset 'Ready'/,
    },
    {
      name: "unknown method",
      src: `
bitset Ready { ramClean, diskClean }
var r = Ready {}
view x: bool = r.bogus()
state s { on go -> d }
final state d
`,
      pattern: /Unknown method 'bogus\(\)' on bitset 'Ready'/,
    },
    {
      name: "duplicate flag",
      src: `
bitset Bad { a, b, a }
state s { on go -> d }
final state d
`,
      pattern: /Duplicate flag 'a' in bitset 'Bad'/,
    },
    {
      name: "empty bitset",
      src: `
bitset Empty {}
state s { on go -> d }
final state d
`,
      pattern: /must declare at least one flag/,
    },
    {
      name: "reserved flag name ALL",
      src: `
bitset Bad { a, ALL }
state s { on go -> d }
final state d
`,
      pattern: /Flag name 'ALL' is reserved/,
    },
    {
      name: "bit overflow for u8",
      src: `
bitset Small : u8 { a = 8 }
state s { on go -> d }
final state d
`,
      pattern: /exceeds backing width \(0\.\.7\)/,
    },
  ];

  for (const tc of cases) {
    const res = check(parse(tc.src));
    const errs = res.diagnostics.filter((d) => d.severity === "error");
    assert.ok(
      errs.some((e) => tc.pattern.test(e.message)),
      `case '${tc.name}': expected error matching ${tc.pattern}, got: ${errs.map((e) => e.message).join("; ")}`,
    );
  }
});

test("3. HVF Clone Lifecycle Statechart with named bitset: 3-engine runtime parity, verifyWasm, and SMT-LIB2/Lean4/TLA+ formal proofs", () => {
  const cloneLifecycleSrc = `
bitset ReadyFlags : u8 {
  ramClean,
  diskClean,
  queuesClean,
  clockSynced,
  entropyFresh,
}

var goldenSealed = false
var cowMapped = false
var ready = ReadyFlags {}
var dirtyPageCount = 0
var resetCount = 0

view isAlive: bool = !inState(dead)
view subsystemsClean: bool = ready.all()
view cloneReady: bool = goldenSealed && cowMapped && subsystemsClean
view canRun: bool = inState(ready) && cloneReady
view isRunning: bool = inState(running)
view needsReset: bool = inState(dirty)
view getDirtyPages: int = dirtyPageCount
view getResetCount: int = resetCount
view getReadyRaw: int = ready.raw()
view getReadyCount: int = ready.count()

invariant !(inState(running) && !goldenSealed)
invariant !(inState(running) && !cowMapped)
invariant !(inState(running) && !ready.entropyFresh)
invariant !(inState(running) && !ready.clockSynced)
invariant !(inState(ready) && (!subsystemsClean || dirtyPageCount > 0))
invariant !(inState(dirty) && (ready.clockSynced || ready.entropyFresh))
invariant !(inState(dead) && cowMapped)

on kill {
  cowMapped = false
  ready.ramClean = false
} -> dead

state uninitialized {
  on sealGolden {
    goldenSealed = true
  } -> goldenReady
}

state goldenReady {
  on forkCow {
    cowMapped = true
    ready = ReadyFlags { ramClean: true, diskClean: true, queuesClean: true }
    dirtyPageCount = 0
  } -> preparing
}

state preparing {
  on syncClock { ready.clockSynced = true }
  on reseedEntropy { ready.entropyFresh = true }
  on finalizePrepare when cloneReady -> ready
}

state ready {
  on start when cloneReady -> running
}

state running {
  on pageDirtied {
    ready.ramClean = false
    if dirtyPageCount < 4 {
      dirtyPageCount += 1
    }
  }
  on stop {
    ready.clockSynced = false
    ready.entropyFresh = false
  } -> dirty
}

state dirty {
  on beginReset {
    ready.clear()
  } -> resetting
}

state resetting {
  on ramReverted {
    ready.ramClean = true
    dirtyPageCount = 0
  }
  on diskReverted { ready.diskClean = true }
  on queuesReverted { ready.queuesClean = true }
  on syncClock { ready.clockSynced = true }
  on reseedEntropy { ready.entropyFresh = true }
  on commitReset when subsystemsClean {
    if resetCount < 2 {
      resetCount += 1
    }
  } -> ready
}

final state dead
`;

  // 1. Safe WASM & Fast WASM lifecycle walkthrough
  for (const mode of ["safe", "fast"] as const) {
    const { wasm } = compile(cloneLifecycleSrc, { mode });
    const m = createLiveMachine(wasm, {}, { fuelLimit: 5_000_000 });
    const send = (ev: string) => m.step({ name: ev }).snapshot.state;
    assert.equal(m.getSnapshot().state, "uninitialized");
    assert.equal(m.view("getReadyRaw"), 0);

    assert.equal(send("sealGolden"), "goldenReady");

    assert.equal(send("forkCow"), "preparing");
    assert.equal(m.view("getReadyRaw"), 7);
    assert.equal(m.view("getReadyCount"), 3);
    assert.equal(m.view("subsystemsClean"), false);

    // Guard blocks finalizePrepare until both clockSynced & entropyFresh are set
    assert.equal(send("finalizePrepare"), "preparing");

    send("syncClock");
    assert.equal(m.view("getReadyRaw"), 15);
    send("reseedEntropy");
    assert.equal(m.view("getReadyRaw"), 31);
    assert.equal(m.view("subsystemsClean"), true);

    assert.equal(send("finalizePrepare"), "ready");
    assert.equal(m.view("canRun"), true);

    assert.equal(send("start"), "running");

    send("pageDirtied");
    assert.equal(m.view("getDirtyPages"), 1);
    assert.equal(m.view("getReadyRaw"), 30);

    assert.equal(send("stop"), "dirty");
    assert.equal(m.view("getReadyRaw"), 6); // ramClean=0, diskClean=1, queuesClean=1, clock=0, entropy=0

    assert.equal(send("beginReset"), "resetting");
    assert.equal(m.view("getReadyRaw"), 0);

    send("ramReverted");
    send("diskReverted");
    send("queuesReverted");
    send("syncClock");
    assert.equal(send("commitReset"), "resetting"); // Still missing entropyFresh!

    send("reseedEntropy");
    assert.equal(send("commitReset"), "ready");
    assert.equal(m.view("getResetCount"), 1);

    assert.equal(send("kill"), "dead");
    assert.equal(m.view("isAlive"), false);
  }

  // 1b. LLVM Native lifecycle parity check (when clang/LLVM is installed)
  if (detectLlvmToolchain().available) {
    const dir = mkdtempSync(join(tmpdir(), "verin-hvf-"));
    try {
      const { checked: fastChecked } = compile(cloneLifecycleSrc, { mode: "fast" });
      const exe = join(dir, "clone_lifecycle");
      buildNativeBinary(fastChecked, { mode: "fast", kind: "exe", outPath: exe });
      const out = execFileSync(
        exe,
        [
          "--event", "sealGolden",
          "--event", "forkCow",
          "--event", "syncClock",
          "--event", "reseedEntropy",
          "--event", "finalizePrepare",
          "--event", "start",
          "--event", "pageDirtied",
          "--event", "stop",
          "--event", "beginReset",
          "--event", "ramReverted",
          "--event", "diskReverted",
          "--event", "queuesReverted",
          "--event", "syncClock",
          "--event", "reseedEntropy",
          "--event", "commitReset",
          "--view", "getReadyRaw",
          "--view", "getResetCount",
          "--view", "canRun",
        ],
        { encoding: "utf8" },
      ).trim().split("\n");
      assert.deepEqual(out.map((l) => JSON.parse(l)), [31, 1, true]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // 2. Formal model-checking with verifyWasm (0 violations across all reachable states!)
  const { wasm, checked } = compile(cloneLifecycleSrc, { mode: "safe" });
  const vr = verifyWasm(wasm, { maxDepth: 25, maxStates: 4000 });
  assert.equal(vr.ok, true, `Expected 0 safety violations, got: ${JSON.stringify(vr.violation)}`);
  assert.ok(vr.statesExplored >= 50, `Expected deep exploration, explored ${vr.statesExplored} states`);
  assert.ok(vr.terminalStates.includes("dead"));

  // 3. Negative verification test: forget to clear clockSynced on stop -> verifyWasm catches safety violation!
  const buggySrc = cloneLifecycleSrc.replace("ready.clockSynced = false", "// BUG: forgot to clear clockSynced");
  const buggyWasm = compile(buggySrc, { mode: "safe" }).wasm;
  const badVr = verifyWasm(buggyWasm, { maxDepth: 15, maxStates: 2000 });
  assert.equal(badVr.ok, false, "Expected verifyWasm to catch missing clockSynced clear");
  assert.equal(badVr.violation?.kind, "safety");

  // 4. SMT-LIB2, Lean 4, and TLA+ exports preserve bitset legends, types, views, and pure bitwise semantics
  const smt = emitSmtLib(checked);
  const lean = emitLean4(checked, "CloneLifecycle");
  const tla = emitTlaPlus(checked, "CloneLifecycle");

  assertBalancedParens(smt, "CloneLifecycle SMT-LIB2");
  assert.match(smt, /; bitset ReadyFlags : u8: ramClean=1 \(bit 0\),.*ALL=31/);
  assert.match(smt, /\(define-sort ReadyFlags \(\) Int\)/);
  assert.match(smt, /\(define-fun subsystemsClean \(\) Bool/);
  assert.match(smt, /\(= \(mod \(div ready 8\) 2\) 1\)/); // ready.clockSynced in invariant!

  assert.match(lean, /abbrev ReadyFlags := Int/);
  assert.match(lean, /def subsystemsClean \(ms : MachineState\) : Bool/);
  assert.match(lean, /Int\.ofNat \(Int\.toNat ms\.ctx\.ready &&& Int\.toNat 7\)/); // coalesced clear of clock+entropy!

  assert.match(tla, /ReadyFlags == 0\.\.31/);
  assert.match(tla, /subsystemsClean == /);
  assert.match(tla, /On_dirty_beginReset ==/);
  assert.match(tla, /ready' = 0/);
});

test("4. in(state) and multi-state in(s1, s2) work identically across Safe WASM, Fast WASM, LLVM Native, and verifyWasm", () => {
  const src = `
bitset Flags : u8 { armed, fired }
var f = Flags {}

view isBusy: bool = in(preparing, running)
view isDone: bool = in(done)

invariant !(in(running) && !f.armed)
invariant !(in(done) && !f.fired)

state idle {
  on arm { f.armed = true } -> preparing
}
state preparing {
  on go when f.armed -> running
}
state running {
  on finish { f.fired = true } -> done
}
final state done
`;

  for (const mode of ["safe", "fast"] as const) {
    const { wasm } = compile(src, { mode });
    const m = createLiveMachine(wasm);
    assert.equal(m.view("isBusy"), false);
    assert.equal(m.view("isDone"), false);
    m.step({ name: "arm" });
    assert.equal(m.view("isBusy"), true);
    m.step({ name: "go" });
    assert.equal(m.view("isBusy"), true);
    m.step({ name: "finish" });
    assert.equal(m.view("isBusy"), false);
    assert.equal(m.view("isDone"), true);
  }

  const { wasm, checked } = compile(src, { mode: "safe" });
  const vr = verifyWasm(wasm, { maxDepth: 10, maxStates: 500 });
  assert.equal(vr.ok, true);
  assert.equal(vr.exhaustive, true);

  if (detectLlvmToolchain().available) {
    const dir = mkdtempSync(join(tmpdir(), "verin-instate-"));
    try {
      const exe = join(dir, "instate_bin");
      buildNativeBinary(checked, { mode: "fast", kind: "exe", outPath: exe });
      const out = execFileSync(exe, ["--event", "arm", "--view", "isBusy", "--event", "go", "--event", "finish", "--view", "isDone"], {
        encoding: "utf8",
      }).trim().split("\n");
      assert.deepEqual(out.map((l) => JSON.parse(l)), [true, true]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("5. Regression checks: chained struct.bitsetField access, unannotated fn-return bitset inference, Fast WASM start drain, and SMT BitVec struct fields", () => {
  const src = `
bitset Ready : u8 { ramClean, diskClean }
struct Header { flags: Ready, seq: u32 }

fn mk(): Ready {
  return Ready { ramClean: true, diskClean: false }
}

fn checkChained(): record {
  h = Header { flags: Ready { ramClean: true }, seq: 7 }
  r = mk()
  return {
    hRam: h.flags.ramClean,
    hDisk: h.flags.diskClean,
    hRaw: h.flags.raw(),
    rRam: r.ramClean,
    rRaw: r.raw(),
  }
}

var hdr = Header { flags: Ready { ramClean: true }, seq: 1 }
view out(): record = checkChained()
view isReady(): bool = in(ready)

state boot {
  entry { -> ready }
}
state ready {
  on ping {}
}
`;

  const res = runTriple(src, "out");
  const expected = { hRam: true, hDisk: false, hRaw: 1, rRam: true, rRaw: 1 };
  assert.deepEqual(res.safe, expected);
  assert.deepEqual(res.fast, expected);
  assert.deepEqual(res.llvm, expected);

  // Fast WASM drains initial-state entry transitions identically to Safe WASM!
  for (const mode of ["safe", "fast"] as const) {
    const { wasm } = compile(src, { mode });
    const m = createLiveMachine(wasm);
    assert.equal(m.view("isReady"), true);
    assert.equal(m.getSnapshot().state, "ready");
  }

  // SMT-LIB2 emits BitVec literal `(_ bv1 32)` for u32 struct field!
  const { checked } = compile(src, { mode: "safe" });
  const smt = emitSmtLib(checked);
  assert.match(smt, /\(mk_Header 1 \(_ bv1 32\)\)/);
});
