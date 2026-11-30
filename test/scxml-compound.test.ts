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
  toMermaid,
  verifyWasm,
} from "../src/index.ts";

function runLifecycleAllEngines(
  src: string,
  events: string[],
  viewName: string,
): { safe: any; fast: any; llvm: any; safeState: string; fastState: string } {
  const safeComp = compile(src, { mode: "safe" });
  const fastComp = compile(src, { mode: "fast" });
  const mSafe = createLiveMachine(safeComp.wasm, {}, { fuelLimit: 5_000_000 });
  const mFast = createLiveMachine(fastComp.wasm, {}, { fuelLimit: 5_000_000 });
  for (const ev of events) {
    mSafe.step({ name: ev });
    mFast.step({ name: ev });
  }
  const safeOut = mSafe.view(viewName);
  const fastOut = mFast.view(viewName);

  if (!detectLlvmToolchain().available) {
    return {
      safe: safeOut,
      fast: fastOut,
      llvm: fastOut,
      safeState: mSafe.getSnapshot().state,
      fastState: mFast.getSnapshot().state,
    };
  }
  const dir = mkdtempSync(join(tmpdir(), "verin-scxml-"));
  try {
    const exe = join(dir, "scxml_bin");
    buildNativeBinary(fastComp.checked, { mode: "fast", kind: "exe", outPath: exe });
    const args: string[] = [];
    for (const ev of events) args.push("--event", ev);
    args.push("--view", viewName);
    const out = execFileSync(exe, args, { encoding: "utf8" }).trim();
    return {
      safe: safeOut,
      fast: fastOut,
      llvm: JSON.parse(out),
      safeState: mSafe.getSnapshot().state,
      fastState: mFast.getSnapshot().state,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("1. W3C SCXML LCA exit (inner->outer) -> action -> entry (outer->inner), external default vs internal ->, and targetless", () => {
  const src = `
var trace = ""
view getTrace: str = trace

state outer {
  entry { trace = trace + "E:outer;" }
  exit  { trace = trace + "X:outer;" }

  on ping    { trace = trace + "A:ping;" }
  on extJump { trace = trace + "A:ext;" } -> middle.a
  on intJump { trace = trace + "A:int;" } internal -> c
  on leave   { trace = trace + "A:leave;" } -> outside

  state middle {
    entry { trace = trace + "E:middle;" }
    exit  { trace = trace + "X:middle;" }

    state a {
      entry { trace = trace + "E:a;" }
      exit  { trace = trace + "X:a;" }
      on toB { trace = trace + "A:a->b;" } -> b
    }

    state b {
      entry { trace = trace + "E:b;" }
      exit  { trace = trace + "X:b;" }
    }
  }

  state c {
    entry { trace = trace + "E:c;" }
    exit  { trace = trace + "X:c;" }
  }
}

final state outside {
  entry { trace = trace + "E:outside;" }
}
`;

  const r = runLifecycleAllEngines(src, ["toB", "ping", "extJump", "intJump", "leave"], "getTrace");
  const expected =
    "E:outer;E:middle;E:a;" + // boot
    "X:a;A:a->b;E:b;" + // sibling a -> b (LCA = middle)
    "A:ping;" + // targetless (zero exit/entry)
    "X:b;X:middle;X:outer;A:ext;E:outer;E:middle;E:a;" + // SCXML external default on outer -> middle.a
    "X:a;X:middle;A:int;E:c;" + // SCXML internal -> c (outer stays active!)
    "X:c;X:outer;A:leave;E:outside;"; // exit outer -> outside

  assert.equal(r.safe, expected);
  assert.equal(r.fast, expected);
  assert.equal(r.llvm, expected);
  assert.equal(r.safeState, "outside");
  assert.equal(r.fastState, "outside");
});

test("2. W3C SCXML child-first bubbling, parent-scoped RAII vars, global kill LCA exits, and static safety checks", () => {
  const src = `
var allowChild = false
var exitedParent = 0
var lastCounter = -1

view summary(): record = {
  exitedParent: exitedParent,
  lastCounter: lastCounter,
  inActive: in(active)
}

on kill -> dead

state idle {
  on start -> active
}

state active {
  var localCount = 10
  exit {
    exitedParent += 1
    lastCounter = localCount
  }

  on step -> done_via_parent

  state working {
    on inc { localCount += 1 }
    on enableChild { allowChild = true }
    on step when allowChild -> done_via_child
  }

  state done_via_child {
    on restart -> active
  }
  state done_via_parent {
    on restart -> active
  }
}

final state dead
`;

  // Guard false -> bubbles to parent `on step -> done_via_parent`; restart re-enters `active` and resets RAII `localCount` to 10!
  const r1 = runLifecycleAllEngines(
    src,
    ["start", "inc", "inc", "step", "restart", "inc", "enableChild", "step", "kill"],
    "summary",
  );
  // First exit (restart): exitedParent=1, lastCounter=12; after restart localCount reset to 10, +1=11; global `on kill` exits `active`: exitedParent=2, lastCounter=11!
  assert.deepEqual(r1.safe, { exitedParent: 2, lastCounter: 11, inActive: false });
  assert.deepEqual(r1.fast, r1.safe);
  assert.deepEqual(r1.llvm, r1.safe);

  // Static check: unguarded child shadowing parent emits warning
  const shadowSrc = `
state p {
  on ev -> end
  state c {
    on ev -> end
  }
}
final state end
`;
  const shadowChk = check(parse(shadowSrc));
  assert.ok(
    shadowChk.diagnostics.some((d) => d.severity === "warning" && /shadows ancestor handler/.test(d.message)),
    `Expected shadow warning, got: ${JSON.stringify(shadowChk.diagnostics)}`,
  );

  // Static check: jumping past parameterized ancestor emits compile-time error
  const paramJumpSrc = `
state start {
  on bad -> box.inner
}
state box(fd: int) {
  state inner {
    on stop -> done
  }
}
final state done
`;
  const paramChk = check(parse(paramJumpSrc));
  assert.ok(
    paramChk.diagnostics.some((d) => d.severity === "error" && /bypassing required parameter/.test(d.message)),
    `Expected parameterized-parent jump error, got: ${JSON.stringify(paramChk.diagnostics)}`,
  );
});

test("3. W3C SCXML shallow (history) vs deep (deepHistory) history with default fallback across all 3 engines", () => {
  const src = `
var log = ""
view getLog: str = log

state boot {
  on firstShallow -> work.history
  on goWork -> work
}

state work {
  entry { log = log + "E:work;" }
  exit  { log = log + "X:work;" }
  history -> sub.s2
  on pause -> paused

  state sub {
    entry { log = log + "E:sub;" }
    exit  { log = log + "X:sub;" }

    state s1 {
      entry { log = log + "E:s1;" }
      on next -> s2
    }
    state s2 {
      entry { log = log + "E:s2;" }
    }
  }
}

state paused {
  on resumeShallow -> work.history
  on resumeDeep    -> work.deepHistory
}
`;

  // 1. First-visit history uses explicit default `sub.s2`, then pause, then shallow restores `sub` -> initial `s1`, then next -> `s2`, pause, deep restores exact `s2`!
  const r = runLifecycleAllEngines(
    src,
    ["firstShallow", "pause", "resumeShallow", "next", "pause", "resumeDeep"],
    "getLog",
  );
  const expected =
    "E:work;E:sub;E:s2;" + // firstShallow -> default sub.s2
    "X:sub;X:work;" + // pause (saves shallow=sub, deep=sub.s2)
    "E:work;E:sub;E:s1;" + // resumeShallow -> sub's initial child s1!
    "E:s2;" + // next -> s2
    "X:sub;X:work;" + // pause (saves deep=sub.s2)
    "E:work;E:sub;E:s2;"; // resumeDeep -> exact leaf s2 with full outer->inner entries!

  assert.equal(r.safe, expected);
  assert.equal(r.fast, expected);
  assert.equal(r.llvm, expected);
  assert.equal(r.safeState, "work.sub.s2");
  assert.equal(r.fastState, "work.sub.s2");
});

test("4. W3C SCXML compound final -> on done, eventless always microsteps (including after targetless), and cycle detection", () => {
  const src = `
var count = 0
var log = ""
view out(): record = { count: count, log: log }

state flow {
  on done { log = log + "DONE;" } -> finished

  state step1 {
    on tick { count += 1 }
    always when count >= 3 { log = log + "AUTO;" } -> subDone
  }

  final state subDone {
    entry { log = log + "SUB_FINAL;" }
  }
}

final state finished {
  entry { log = log + "FIN;" }
}
`;

  const r = runLifecycleAllEngines(src, ["tick", "tick", "tick"], "out");
  // On 3rd tick: count becomes 3 -> always fires -> subDone.entry runs -> parent `on done` fires -> finished.entry runs! All in ONE macrostep!
  assert.deepEqual(r.safe, { count: 3, log: "AUTO;SUB_FINAL;DONE;FIN;" });
  assert.deepEqual(r.fast, r.safe);
  assert.deepEqual(r.llvm, r.safe);
  assert.equal(r.safeState, "finished");
  assert.equal(r.fastState, "finished");

  // Compile-time check: unguarded `always` cycle is rejected!
  const cycleSrc = `
state a { always -> b }
state b { always -> a }
`;
  const cycChk = check(parse(cycleSrc));
  assert.ok(
    cycChk.diagnostics.some((d) => d.severity === "error" && /always.*cycle/i.test(d.message)),
    `Expected unguarded always cycle error, got: ${JSON.stringify(cycChk.diagnostics)}`,
  );
});

test("5. HVF Clone Lifecycle with SCXML compound state `mapped`, state-scoped invariants, RAII entry/exit, bitset, Mermaid & formal provers", () => {
  const src = `
bitset Subsystems : u8 {
  ramClean,
  diskClean,
  queuesClean,
  clockSynced,
  entropyFresh,
}

var goldenSealed = false
var cowMapped = false
var subsystems = Subsystems {}
var dirtyPageCount = 0
var resetCount = 0

view subsystemsClean: bool = subsystems.all()
view cloneReady: bool      = goldenSealed && cowMapped && subsystemsClean
view isAlive: bool         = !in(dead)
view isMapped: bool        = in(mapped)
view canRun: bool          = in(mapped.ready) && cloneReady
view getDirtyPages: int    = dirtyPageCount
view getResetCount: int    = resetCount

on kill -> dead

state uninitialized {
  on sealGolden { goldenSealed = true } -> goldenReady
}

state goldenReady {
  on forkCow -> mapped
}

state mapped {
  entry {
    cowMapped = true
    dirtyPageCount = 0
  }
  exit {
    cowMapped = false
    subsystems.clear()
  }

  invariant goldenSealed && cowMapped

  on unmap -> goldenReady

  initial state preparing {
    entry {
      subsystems = Subsystems { ramClean: true, diskClean: true, queuesClean: true }
    }
    on syncClock     { subsystems.clockSynced = true }
    on reseedEntropy { subsystems.entropyFresh = true }
    on finalizePrepare when cloneReady -> ready
  }

  state ready {
    invariant subsystemsClean && dirtyPageCount == 0
    on start when cloneReady -> running
  }

  state running {
    invariant subsystems.clockSynced && subsystems.entropyFresh
    on pageDirtied {
      subsystems.ramClean = false
      if dirtyPageCount < 4 { dirtyPageCount += 1 }
    }
    on stop {
      subsystems.clockSynced = false
      subsystems.entropyFresh = false
    } -> dirty
  }

  state dirty {
    invariant !subsystems.clockSynced && !subsystems.entropyFresh
    on beginReset -> resetting
  }

  state resetting {
    entry { subsystems.clear() }
    on ramReverted    { subsystems.ramClean = true; dirtyPageCount = 0 }
    on diskReverted   { subsystems.diskClean = true }
    on queuesReverted { subsystems.queuesClean = true }
    on syncClock      { subsystems.clockSynced = true }
    on reseedEntropy  { subsystems.entropyFresh = true }
    on commitReset when subsystemsClean {
      if resetCount < 2 { resetCount += 1 }
    } -> ready
  }
}

final state dead {
  invariant !cowMapped
}
`;

  const events = [
    "sealGolden",
    "forkCow",
    "syncClock",
    "reseedEntropy",
    "finalizePrepare",
    "start",
    "pageDirtied",
    "stop",
    "beginReset",
    "ramReverted",
    "diskReverted",
    "queuesReverted",
    "syncClock",
    "reseedEntropy",
    "commitReset",
  ];
  const r = runLifecycleAllEngines(src, events, "canRun");
  assert.equal(r.safe, true);
  assert.equal(r.fast, true);
  assert.equal(r.llvm, true);
  assert.equal(r.safeState, "mapped.ready");
  assert.equal(r.fastState, "mapped.ready");

  // Unmap cleanly runs `mapped.exit` (clears cowMapped & subsystems!) and returns to goldenReady
  const rUnmap = runLifecycleAllEngines(src, [...events, "unmap"], "isMapped");
  assert.equal(rUnmap.safe, false);
  assert.equal(rUnmap.fast, false);
  assert.equal(rUnmap.llvm, false);
  assert.equal(rUnmap.safeState, "goldenReady");

  // verifyWasm proves all lifted state-scoped invariants hold across all reachable states!
  const { wasm, checked } = compile(src, { mode: "safe" });
  const vr = verifyWasm(wasm, { maxDepth: 25, maxStates: 4000 });
  assert.equal(vr.ok, true, `Expected 0 safety violations, got: ${JSON.stringify(vr.violation)}`);
  assert.ok(vr.statesExplored >= 60);

  // Negative check: remove `subsystems.clockSynced = false` -> lifted `dirty` invariant catches it!
  const buggySrc = src.replace("subsystems.clockSynced = false", "// BUG");
  const badVr = verifyWasm(compile(buggySrc, { mode: "safe" }).wasm, { maxDepth: 15, maxStates: 2000 });
  assert.equal(badVr.ok, false);
  assert.equal(badVr.violation?.kind, "safety");

  // Mermaid renders true nested compound box!
  const mermaid = toMermaid(checked);
  assert.match(mermaid, /state "mapped" as mapped \{/);
  assert.match(mermaid, /state "ready" as mapped_ready/);

  // SMT-LIB2, Lean 4, and TLA+ export cleanly!
  const smt = emitSmtLib(checked);
  const lean = emitLean4(checked, "CompoundClone");
  const tla = emitTlaPlus(checked, "CompoundClone");
  assert.match(smt, /mapped_ready/);
  assert.match(lean, /\| mapped_ready/);
  assert.match(tla, /state = "mapped\.ready"/);
});
