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
  parse,
  verifyWasm,
} from "../src/index.ts";

function runAll(
  src: string,
  events: string[],
  viewName: string,
): { safe: any; fast: any; llvm: any; safeState: string; fastState: string; safeDone: boolean; fastDone: boolean } {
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
  const safeSnap = mSafe.getSnapshot();
  const fastSnap = mFast.getSnapshot();

  if (!detectLlvmToolchain().available) {
    return {
      safe: safeOut,
      fast: fastOut,
      llvm: fastOut,
      safeState: safeSnap.state,
      fastState: fastSnap.state,
      safeDone: safeSnap.done,
      fastDone: fastSnap.done,
    };
  }
  const dir = mkdtempSync(join(tmpdir(), "verin-irp-"));
  try {
    const exe = join(dir, "irp_bin");
    buildNativeBinary(fastComp.checked, { mode: "fast", kind: "exe", outPath: exe });
    const args: string[] = [];
    for (const ev of events) args.push("--event", ev);
    args.push("--view", viewName);
    const out = execFileSync(exe, args, { encoding: "utf8" }).trim();
    return {
      safe: safeOut,
      fast: fastOut,
      llvm: JSON.parse(out),
      safeState: safeSnap.state,
      fastState: fastSnap.state,
      safeDone: safeSnap.done,
      fastDone: fastSnap.done,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("IRP 372 / 415: Root final state runs entry, sets done=true, and ignores subsequent events", () => {
  const src = `
var hits = 0
view getHits: int = hits

state s0 {
  on go -> end
}
final state end {
  entry { hits += 1 }
  on go { hits += 100 }
}
`;
  const r1 = runAll(src, ["go"], "getHits");
  assert.equal(r1.safe, 1);
  assert.equal(r1.fast, 1);
  assert.equal(r1.llvm, 1);
  assert.equal(r1.safeDone, true);
  assert.equal(r1.fastDone, true);

  // Subsequent events are ignored/refused once in root final state (hits stays 1, never 201!)
  for (const mode of ["safe", "fast"] as const) {
    const m = createLiveMachine(compile(src, { mode }).wasm);
    m.step({ name: "go" });
    m.step({ name: "go" });
    m.step({ name: "go" });
    assert.equal(m.view("getHits"), 1);
    assert.equal(m.getSnapshot().done, true);
  }
  if (detectLlvmToolchain().available) {
    const dir = mkdtempSync(join(tmpdir(), "verin-irp372-"));
    try {
      const exe = join(dir, "irp372_bin");
      buildNativeBinary(compile(src, { mode: "fast" }).checked, { mode: "fast", kind: "exe", outPath: exe });
      assert.throws(
        () => execFileSync(exe, ["--event", "go", "--event", "go"], { stdio: "pipe" }),
        /refused in state 'end'/,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("IRP 375 / 376 / 377 / 378: Multiple entry/exit blocks in doc order + cross-branch LCA (a.b.c -> a.d.e)", () => {
  const src = `
var log = ""
view getLog: str = log

state a {
  entry { log = log + "Ea1;" }
  entry { log = log + "Ea2;" }
  exit  { log = log + "Xa1;" }
  exit  { log = log + "Xa2;" }

  state b {
    entry { log = log + "Eb;" }
    exit  { log = log + "Xb1;" }
    exit  { log = log + "Xb2;" }
    state c {
      entry { log = log + "Ec;" }
      exit  { log = log + "Xc;" }
      on jump { log = log + "Act;" } -> a.d.e
    }
  }

  state d {
    entry { log = log + "Ed;" }
    exit  { log = log + "Xd;" }
    state e {
      entry { log = log + "Ee;" }
      exit  { log = log + "Xe;" }
      on finish -> done
    }
  }
}

final state done {
  entry { log = log + "Edone;" }
}
`;
  const r = runAll(src, ["jump", "finish"], "getLog");
  const expected =
    "Ea1;Ea2;Eb;Ec;" + // boot
    "Xc;Xb1;Xb2;Act;Ed;Ee;" + // cross-branch LCA = a (a NOT exited or re-entered!)
    "Xe;Xd;Xa1;Xa2;Edone;"; // exit a -> done
  assert.equal(r.safe, expected);
  assert.equal(r.fast, expected);
  assert.equal(r.llvm, expected);
});

test("IRP 387 / 388 / 579 / 580: Nested shallow/deep history, repeated updates, and compound-initial history", () => {
  const src = `
var log = ""
view getLog: str = log

state s0 {
  on start -> outer
}

state outer {
  entry { log = log + "Eo;" }
  exit  { log = log + "Xo;" }
  on leave -> parked

  state g1 {
    entry { log = log + "Eg1;" }
    exit  { log = log + "Xg1;" }
    state a1 {
      entry { log = log + "Ea1;" }
      on toA2 -> a2
    }
    state a2 {
      entry { log = log + "Ea2;" }
      on toG2 -> g2
    }
  }

  state g2 {
    entry { log = log + "Eg2;" }
    exit  { log = log + "Xg2;" }
    initial state b2 {
      entry { log = log + "Eb2;" }
      on toB1 -> b1
    }
    state b1 {
      entry { log = log + "Eb1;" }
    }
  }
}

state parked {
  on backShallow -> outer.history
  on backDeep    -> outer.deepHistory
}
`;
  // 1. enter outer -> g1.a1 -> toA2 (g1.a2) -> leave -> backDeep (g1.a2) -> toG2 (g2.b2) -> toB1 (g2.b1) -> leave -> backShallow (g2's initial = g2.b2!) -> leave -> backDeep (g2.b2!)
  const r = runAll(
    src,
    ["start", "toA2", "leave", "backDeep", "toG2", "toB1", "leave", "backShallow", "leave", "backDeep"],
    "getLog",
  );
  const expected =
    "Eo;Eg1;Ea1;" +
    "Ea2;" +
    "Xg1;Xo;" +
    "Eo;Eg1;Ea2;" + // deep restored g1.a2
    "Xg1;Eg2;Eb2;" + // toG2 enters g2's `initial state b2`!
    "Eb1;" +
    "Xg2;Xo;" + // second leave overwrites history to g2 / g2.b1!
    "Eo;Eg2;Eb2;" + // shallow restored g2 -> initial child b2!
    "Xg2;Xo;" + // third leave updates deep history to g2.b2!
    "Eo;Eg2;Eb2;";
  assert.equal(r.safe, expected);
  assert.equal(r.fast, expected);
  assert.equal(r.llvm, expected);
  assert.equal(r.safeState, "outer.g2.b2");
});

test("IRP 403a / 403b / 403c / 404 / 405 / 406: Guard ordering, child preemption, doc-order tie-break, pre-exit guard eval", () => {
  const src = `
var x = 1
var picked = ""
view getPicked: str = picked

state p {
  exit { x = 999 }
  on ev when x == 1 { picked = picked + "parent;" } -> end

  state c {
    exit { x = 500 }
    // Two guarded handlers in same state: first matching in doc order wins (IRP 403c)
    // Guard MUST see x == 1 BEFORE c.exit mutates x = 500 (IRP 404/405/406)
    on ev when x == 2 { picked = picked + "c_first;" } -> end
    on ev when x == 2 { picked = picked + "c_second;" } -> end
    on bump { x = 2 }
  }
}

final state end
`;
  // Case A: x == 1 -> child guards fail -> bubbles to parent (IRP 403b)
  const rA = runAll(src, ["ev"], "getPicked");
  assert.equal(rA.safe, "parent;");
  assert.equal(rA.fast, "parent;");
  assert.equal(rA.llvm, "parent;");

  // Case B: bump (x = 2) -> child first handler wins over child second AND parent (IRP 403a + 403c)
  const rB = runAll(src, ["bump", "ev"], "getPicked");
  assert.equal(rB.safe, "c_first;");
  assert.equal(rB.fast, "c_first;");
  assert.equal(rB.llvm, "c_first;");
});

test("IRP 409 / 411 / 412 / 413: in(S) inside entry blocks, nested initial states, and subtree matching", () => {
  const src = `
var entrySawSelf = false
var entrySawParent = false
var exitSawSelf = false
view report(): record = {
  entrySawSelf: entrySawSelf,
  entrySawParent: entrySawParent,
  exitSawSelf: exitSawSelf,
  nowInP: in(p),
  nowInLeaf: in(p.sub.s2)
}

state boot {
  on go -> p
}

state p {
  state dummy { on leave -> done }
  initial state sub {
    state s1 { on leave -> done }
    initial state s2 {
      entry {
        entrySawSelf = in(p.sub.s2)
        entrySawParent = in(p)
      }
      exit {
        exitSawSelf = in(p.sub.s2)
      }
      on leave -> done
    }
  }
}

final state done
`;
  const r = runAll(src, ["go"], "report");
  assert.deepEqual(r.safe, {
    entrySawSelf: true,
    entrySawParent: true,
    exitSawSelf: false,
    nowInP: true,
    nowInLeaf: true,
  });
  assert.deepEqual(r.fast, r.safe);
  assert.deepEqual(r.llvm, r.safe);

  const r2 = runAll(src, ["go", "leave"], "report");
  assert.equal(r2.safe.exitSawSelf, true);
  assert.equal(r2.safe.nowInP, false);
  assert.deepEqual(r2.fast, r2.safe);
  assert.deepEqual(r2.llvm, r2.safe);
});

test("IRP 416 / 417 / 419 / 422 / 423: Nested compound final cascade (inner.done -> outer.done -> end), startup always chain, guarded done", () => {
  const src = `
var log = ""
var allowOuterDone = true
view getLog: str = log

state boot {
  entry { log = log + "B;" }
  always -> hop1
}

state hop1 {
  entry { log = log + "H1;" }
  always -> outer
}

state outer {
  entry { log = log + "Eo;" }
  on done when allowOuterDone { log = log + "OD;" } -> end

  state inner {
    entry { log = log + "Ei;" }
    on done { log = log + "ID;" } -> outerFinal

    state work {
      on finish -> innerFinal
    }
    final state innerFinal {
      entry { log = log + "IF;" }
    }
  }

  final state outerFinal {
    entry { log = log + "OF;" }
  }
}

final state end {
  entry { log = log + "END;" }
}
`;
  // Startup should drain boot -> hop1 -> outer.inner.work automatically!
  // Then `finish` should drain innerFinal -> inner.on done -> outerFinal -> outer.on done -> end in ONE macrostep!
  const r = runAll(src, ["finish"], "getLog");
  assert.equal(r.safe, "B;H1;Eo;Ei;IF;ID;OF;OD;END;");
  assert.equal(r.fast, r.safe);
  assert.equal(r.llvm, r.safe);
  assert.equal(r.safeState, "end");
  assert.equal(r.safeDone, true);

  // Guarded `on done`: if allowOuterDone is false, machine rests quiescently in `outer.outerFinal` with done == false!
  const srcQuiescent = src.replace("var allowOuterDone = true", "var allowOuterDone = false");
  const rQ = runAll(srcQuiescent, ["finish"], "getLog");
  assert.equal(rQ.safeState, "outer.outerFinal");
  assert.equal(rQ.safeDone, false);
  assert.equal(rQ.fastState, "outer.outerFinal");
  assert.equal(rQ.fastDone, false);
});

test("IRP 503 / 504 / 505 / 506 / 533: Targetless, external parent->child, internal parent->child, internal self, and internal outside", () => {
  const src = `
var log = ""
view getLog: str = log

state p {
  entry { log = log + "Ep;" }
  exit  { log = log + "Xp;" }

  on tless    { log = log + "TL;" }                    // IRP 503: no exit/entry
  on extChild { log = log + "EC;" } -> c2              // IRP 504: external -> exits & re-enters p!
  on intChild { log = log + "IC;" } internal -> c1     // IRP 505: internal -> p stays active!
  on intSelf  { log = log + "IS;" } internal -> p      // IRP 506: internal to self STILL exits & re-enters p!
  on intOut   { log = log + "IO;" } internal -> out    // IRP 533: internal to outside exits p!

  state c1 {
    entry { log = log + "Ec1;" }
    exit  { log = log + "Xc1;" }
  }
  state c2 {
    entry { log = log + "Ec2;" }
    exit  { log = log + "Xc2;" }
  }
}

final state out {
  entry { log = log + "Eout;" }
}
`;
  const r = runAll(src, ["tless", "extChild", "intChild", "intSelf", "intOut"], "getLog");
  const expected =
    "Ep;Ec1;" + // boot
    "TL;" + // IRP 503
    "Xc1;Xp;EC;Ep;Ec2;" + // IRP 504: external parent->child exits & re-enters p!
    "Xc2;IC;Ec1;" + // IRP 505: internal parent->child does NOT exit/re-enter p!
    "Xc1;Xp;IS;Ep;Ec1;" + // IRP 506: internal self STILL exits & re-enters p!
    "Xc1;Xp;IO;Eout;"; // IRP 533: internal outside exits p!
  assert.equal(r.safe, expected);
  assert.equal(r.fast, expected);
  assert.equal(r.llvm, expected);
});

test("IRP 401 / 402 / 570 / 576: Parallel broadcast on same event, cross-region preemption exit, and compound nested inside parallel", () => {
  // 1. Parallel broadcast: BOTH regions handle `sync` in one atomic step!
  const broadcastSrc = `
var r1 = 0
var r2 = 0
view vals(): record = { r1: r1, r2: r2 }

state par {
  parallel {
    left {
      state l0 { on sync { r1 = 1 } -> l1 }
      final state l1
    }
    right {
      state r0 { on sync { r2 = 2 } -> r1_done }
      final state r1_done
    }
  } {
    on all_done -> finished
  }
}

final state finished
`;
  const rb = runAll(broadcastSrc, ["sync"], "vals");
  assert.deepEqual(rb.safe, { r1: 1, r2: 2 });
  assert.deepEqual(rb.fast, rb.safe);
  assert.deepEqual(rb.llvm, rb.safe);
  assert.equal(rb.safeState, "finished");

  // 2. Compound state containing a parallel region child!
  const nestedParSrc = `
var log = ""
view getLog: str = log

state outer {
  entry { log = log + "Eo;" }
  exit  { log = log + "Xo;" }
  on abort -> dead

  state parChild {
    parallel {
      a {
        on a_ok -> ok
        exit { log = log + "Xa;" }
      }
      b {
        on b_ok -> ok
        exit { log = log + "Xb;" }
      }
    } {
      on all_done -> outerDone
    }
  }

  state outerDone {
    entry { log = log + "Eod;" }
  }
}

final state dead {
  entry { log = log + "Ed;" }
}
`;
  const rn = runAll(nestedParSrc, ["a_ok", "b_ok"], "getLog");
  assert.equal(rn.safe, "Eo;Xa;Xb;Eod;");
  assert.equal(rn.fast, rn.safe);
  assert.equal(rn.llvm, rn.safe);
  assert.equal(rn.safeState, "outer.outerDone");
});

test("IRP 355: Wildcard `on _` in child vs specific `on foo` in parent", () => {
  const src = `
var who = ""
view getWho: str = who

state p {
  on foo { who = "parent" } -> done
  state c {
    on _ { who = "child_wildcard" } -> done
  }
}
final state done
`;
  const r = runAll(src, ["foo"], "getWho");
  assert.equal(r.safe, "child_wildcard");
  assert.equal(r.fast, "child_wildcard");
  assert.equal(r.llvm, "child_wildcard");
});

test("IRP 570b / 401b: Ancestor abort out of nested parallel runs all active region exits + guarded parallel broadcast", () => {
  // 1. Ancestor `outer` aborts out of nested `parallel` -> MUST exit BOTH active branches `a` and `b`, THEN `outer`!
  const abortParSrc = `
var log = ""
view getLog: str = log

state outer {
  entry { log = log + "Eo;" }
  exit  { log = log + "Xo;" }
  on abort -> dead

  state parChild {
    parallel {
      a {
        on a_ok -> ok
        exit { log = log + "Xa;" }
      }
      b {
        on b_ok -> ok
        exit { log = log + "Xb;" }
      }
    } {
      on all_done -> outerDone
    }
  }

  state outerDone {}
}

final state dead {
  entry { log = log + "Ed;" }
}
`;
  const rAbort = runAll(abortParSrc, ["abort"], "getLog");
  assert.equal(rAbort.safe, "Eo;Xa;Xb;Xo;Ed;");
  assert.equal(rAbort.fast, rAbort.safe);
  assert.equal(rAbort.llvm, rAbort.safe);

  // 2. Guarded parallel broadcast: left guard=true, right guard=true -> BOTH advance on `sync`!
  const guardedBroadcastSrc = `
var allowL = true
var allowR = true
var lVal = 0
var rVal = 0
view vals(): record = { lVal: lVal, rVal: rVal }

state par {
  parallel {
    left {
      state l0 { on sync when allowL { lVal = 1 } -> l1 }
      final state l1
    }
    right {
      state r0 { on sync when allowR { rVal = 2 } -> r1 }
      final state r1
    }
  } {
    on all_done -> done
  }
}
final state done
`;
  const rGB = runAll(guardedBroadcastSrc, ["sync"], "vals");
  assert.deepEqual(rGB.safe, { lVal: 1, rVal: 2 });
  assert.deepEqual(rGB.fast, rGB.safe);
  assert.deepEqual(rGB.llvm, rGB.safe);
  assert.equal(rGB.safeState, "done");

  // Partial guard: allowL=true, allowR=false -> ONLY left advances!
  const rOnlyL = runAll(guardedBroadcastSrc.replace("var allowR = true", "var allowR = false"), ["sync"], "vals");
  assert.deepEqual(rOnlyL.safe, { lVal: 1, rVal: 0 });
  assert.deepEqual(rOnlyL.fast, rOnlyL.safe);
  assert.deepEqual(rOnlyL.llvm, rOnlyL.safe);

  // Partial guard: allowL=false, allowR=true -> ONLY right advances!
  const rOnlyR = runAll(guardedBroadcastSrc.replace("var allowL = true", "var allowL = false"), ["sync"], "vals");
  assert.deepEqual(rOnlyR.safe, { lVal: 0, rVal: 2 });
  assert.deepEqual(rOnlyR.fast, rOnlyR.safe);
  assert.deepEqual(rOnlyR.llvm, rOnlyR.safe);
});

test("IRP 144 / 159 / 190 / 403d / 421: SCXML `raise` FIFO internal event queue, always-beats-raise priority, entry/exit raise, and unhandled discard", () => {
  // 1. IRP 144 + 159 + 403d + 421:
  //    - `entry` raises `e1` & `e2` (FIFO)
  //    - `exit` raises `e3` (executes before action!)
  //    - `action` raises `unhandled` (silently discarded, IRP 421!) and `e4`
  //    - ALL drain in ONE macrostep in strict FIFO order!
  const fifoSrc = `
var log = ""
view getLog: str = log

state s0 {
  entry { log = log + "E0;" }
  exit  { log = log + "X0;"; raise e3 }
  on go { log = log + "AGO;"; raise unknownEv; raise e4 } -> s1
}

state s1 {
  entry { log = log + "E1;"; raise e1; raise e2 }
  // Queue when s1.entry finishes: [e3 (from X0), unknownEv (from AGO), e4 (from AGO), e1 (from E1), e2 (from E1)]
  on e3 { log = log + "R:e3;" } -> s2
}

state s2 {
  entry { log = log + "E2;" }
  // unknownEv is silently discarded (IRP 421), then e4 fires!
  on e4 { log = log + "R:e4;" } -> s3
}

state s3 {
  entry { log = log + "E3;" }
  on e1 { log = log + "R:e1;" } -> s4
}

state s4 {
  entry { log = log + "E4;" }
  on e2 { log = log + "R:e2;" } -> done
}

final state done {
  entry { log = log + "EDONE;" }
}
`;
  const rFifo = runAll(fifoSrc, ["go"], "getLog");
  assert.equal(rFifo.safe, "E0;X0;AGO;E1;R:e3;E2;R:e4;E3;R:e1;E4;R:e2;EDONE;");
  assert.equal(rFifo.fast, rFifo.safe);
  assert.equal(rFifo.llvm, rFifo.safe);
  assert.equal(rFifo.safeState, "done");
  assert.equal(rFifo.safeDone, true);

  // 2. IRP 190 / 419b: Eventless `always` takes priority BEFORE raised internal events!
  const prioSrc = `
var log = ""
view getLog: str = log

state s0 {
  on start { raise e1 } -> s1
}

state s1 {
  // Both always -> s2 and on e1 -> wrong are enabled! SCXML IRP 190: always MUST win!
  always { log = log + "ALW;" } -> s2
  on e1  { log = log + "WRONG;" } -> wrong
}

state s2 {
  // Now e1 is still at the head of the internal queue and fires cleanly in s2!
  on e1 { log = log + "E1_IN_S2;" } -> ok
}

final state ok
final state wrong
`;
  const rPrio = runAll(prioSrc, ["start"], "getLog");
  assert.equal(rPrio.safe, "ALW;E1_IN_S2;");
  assert.equal(rPrio.fast, rPrio.safe);
  assert.equal(rPrio.llvm, rPrio.safe);
  assert.equal(rPrio.safeState, "ok");

  // 3. Startup `entry { raise bootDone }` drains on machine start across all 3 engines!
  const bootRaiseSrc = `
var ready = false
view isReady: bool = ready

state init {
  entry { raise bootDone }
  on bootDone { ready = true } -> running
}
state running { on noop {} }
`;
  const rBoot = runAll(bootRaiseSrc, [], "isReady");
  assert.equal(rBoot.safe, true);
  assert.equal(rBoot.fast, true);
  assert.equal(rBoot.llvm, true);
  assert.equal(rBoot.safeState, "running");
});

test("IRP 579 / 579b: History default transition `{ action }` runs ONLY on first visit, never after history is recorded", () => {
  const src = `
var log = ""
view getLog: str = log

state boot {
  on enterH -> box.history
}

state box {
  entry { log = log + "Eb;" }
  exit  { log = log + "Xb;" }
  history { log = log + "DEF_ACT;" } -> s2
  on leave -> parked

  state s1 {
    entry { log = log + "Es1;" }
  }
  state s2 {
    entry { log = log + "Es2;" }
    on toS1 -> s1
  }
}

state parked {
  on back -> box.history
}
`;
  // First visit (`enterH`): history never recorded -> runs DEF_ACT, enters box & s2!
  // Then `toS1` -> `leave` (records s1) -> `back`: restores s1 WITHOUT running DEF_ACT!
  const r = runAll(src, ["enterH", "toS1", "leave", "back"], "getLog");
  assert.equal(r.safe, "DEF_ACT;Eb;Es2;Es1;Xb;Eb;Es1;");
  assert.equal(r.fast, r.safe);
  assert.equal(r.llvm, r.safe);
  assert.equal(r.safeState, "box.s1");
});

test("IRP 504b / 570c: Multi-target transition into parallel siblings `-> par(a2, b2)` + compile error on illegal same-region targets", () => {
  const src = `
var log = ""
view getLog: str = log

state boot {
  on jumpDirect -> par(a2, b2)
}

state par {
  entry { log = log + "Epar;" }
  parallel {
    left {
      state a1 {
        entry { log = log + "Ea1;" }
        on goA -> a2
      }
      state a2 {
        entry { log = log + "Ea2;" }
        on doneA -> aDone
      }
      final state aDone
    }
    right {
      state b1 {
        entry { log = log + "Eb1;" }
        on goB -> b2
      }
      state b2 {
        entry { log = log + "Eb2;" }
        on doneB -> bDone
      }
      final state bDone
    }
  } {
    on all_done { log = log + "ALL;" } -> finished
  }
}

final state finished
`;
  // Jumping directly via `-> par(a2, b2)` MUST run Epar, Ea2, Eb2 (skipping Ea1 & Eb1!) and accept doneA + doneB -> finished!
  const r = runAll(src, ["jumpDirect", "doneA", "doneB"], "getLog");
  assert.equal(r.safe, "Epar;Ea2;Eb2;ALL;");
  assert.equal(r.fast, r.safe);
  assert.equal(r.llvm, r.safe);
  assert.equal(r.safeState, "finished");

  // IRP 570c: illegal multi-target naming two states in the SAME orthogonal region (`a1` and `a2` both in `left`)!
  const badSrc = src.replace("-> par(a2, b2)", "-> par(a1, a2)");
  const chk = check(parse(badSrc));
  assert.ok(
    chk.diagnostics.some((d) => d.severity === "error" && /Illegal SCXML multi-target transition/.test(d.message)),
    `Expected illegal SCXML multi-target error, got: ${JSON.stringify(chk.diagnostics)}`,
  );
});

test("IRP 417b / 527: Compound final payload (`final state ok(val)` -> parent `on done(x)`) including guarded `on done(x) when ...`", () => {
  const src = `
var finalVal = 0
var route = ""
view out(): record = { finalVal: finalVal, route: route }

state task {
  on done(v) when v >= 10 {
    finalVal = v
    route = "big"
  } -> bigDone
  on done(v) {
    finalVal = v
    route = "small"
  } -> smallDone

  state running {
    on finishBig   -> ok(42)
    on finishSmall -> ok(3)
  }

  final state ok(result: int)
}

final state bigDone
final state smallDone
`;
  const rBig = runAll(src, ["finishBig"], "out");
  assert.deepEqual(rBig.safe, { finalVal: 42, route: "big" });
  assert.deepEqual(rBig.fast, rBig.safe);
  assert.deepEqual(rBig.llvm, rBig.safe);
  assert.equal(rBig.safeState, "bigDone");

  const rSmall = runAll(src, ["finishSmall"], "out");
  assert.deepEqual(rSmall.safe, { finalVal: 3, route: "small" });
  assert.deepEqual(rSmall.fast, rSmall.safe);
  assert.deepEqual(rSmall.llvm, rSmall.safe);
  assert.equal(rSmall.safeState, "smallDone");
});

test("IRP 147 / 148 / 355b: `on *` wildcard, multi-event `on retry, timeout`, and dot-prefix wildcards `on err.*`", () => {
  const src = `
var log = ""
view getLog: str = log

state active {
  on retry, timeout { log = log + "RETRY;" } -> recovering
  on err.io         { log = log + "EXACT_IO;" } -> failed
  on err.*          { log = log + "PREFIX_ERR;" } -> failed
  on *              { log = log + "ANY;" } -> fallback
}

state recovering {
  on err.* { log = log + "REC_ERR;" } -> failed
}

final state failed
final state fallback
`;
  // 1. Multi-event `retry` and `timeout` both hit the same handler!
  const r1 = runAll(src, ["retry", "err.io"], "getLog");
  // In recovering, `err.io` is a known concrete event from `active`, and `recovering` only has `on err.*`!
  assert.equal(r1.safe, "RETRY;REC_ERR;");
  assert.equal(r1.fast, r1.safe);
  assert.equal(r1.llvm, r1.safe);

  // 2. Exact `err.io` beats `err.*` in `active`!
  const r2 = runAll(src, ["err.io"], "getLog");
  assert.equal(r2.safe, "EXACT_IO;");
  assert.equal(r2.fast, r2.safe);
  assert.equal(r2.llvm, r2.safe);

  // 3. Unknown runtime dotted event `err.net.timeout` matches `on err.*` across all 3 engines!
  const r3 = runAll(src, ["err.net.timeout"], "getLog");
  assert.equal(r3.safe, "PREFIX_ERR;");
  assert.equal(r3.fast, r3.safe);
  assert.equal(r3.llvm, r3.safe);

  // 4. `on *` catches unrelated event `mystery`!
  const r4 = runAll(src, ["mystery"], "getLog");
  assert.equal(r4.safe, "ANY;");
  assert.equal(r4.fast, r4.safe);
  assert.equal(r4.llvm, r4.safe);
});

test("IRP 144b / 159b: `raise ev(arg)` with int & string payloads + guarded handlers + prefix match on raised dotted events", () => {
  const src = `
var total = 0
var tag = ""
view out(): record = { total: total, tag: tag }

state s0 {
  on go {
    raise add(10)
    raise add(25)
    raise err.disk("nvme0")
  } -> s1
}

state s1 {
  on add(n) when n > 0 { total += n }
  on err.*(dev) { tag = str(dev) } -> done
}

final state done
`;
  const r = runAll(src, ["go"], "out");
  assert.deepEqual(r.safe, { total: 35, tag: "nvme0" });
  assert.deepEqual(r.fast, r.safe);
  assert.deepEqual(r.llvm, r.safe);
  assert.equal(r.safeState, "done");
});

test("IRP 570 / 405b: Direct branch escape out of `parallel` preempts sibling & runs exits + compile error on dual-escape race", () => {
  // 1. Direct escape: `left` jumps directly to `aborted` (outside `par`) while `right` also listens to `fatal` internally!
  //    Exact SCXML preemption: `left`'s external escape preempts `right`'s internal move and exits BOTH branches!
  const escSrc = `
var log = ""
view getLog: str = log

state par {
  parallel {
    left {
      state l0 {
        exit { log = log + "Xl;" }
        on fatal { log = log + "L_ESC;" } -> aborted
      }
      final state lDone
    }
    right {
      state r0 {
        exit { log = log + "Xr;" }
        on fatal { log = log + "R_INT;" } -> r1
      }
      state r1 { on ok -> rDone }
      final state rDone
    }
  } {
    on all_done -> ok
  }
}

final state ok
final state aborted {
  entry { log = log + "E_ABORT;" }
}
`;
  const rEsc = runAll(escSrc, ["fatal"], "getLog");
  assert.equal(rEsc.safe, "L_ESC;Xl;Xr;E_ABORT;");
  assert.equal(rEsc.fast, rEsc.safe);
  assert.equal(rEsc.llvm, rEsc.safe);
  assert.equal(rEsc.safeState, "aborted");

  // 2. Dual-escape race: both `left` (-> abortA) and `right` (-> abortB) escape to DIFFERENT outside states -> compile-time error!
  const raceSrc = `
state par {
  parallel {
    left {
      state l0 { on boom -> abortA }
      final state lDone
    }
    right {
      state r0 { on boom -> abortB }
      final state rDone
    }
  } {
    on all_done -> ok
  }
}
final state ok
final state abortA
final state abortB
`;
  const chk = check(parse(raceSrc));
  assert.ok(
    chk.diagnostics.some((d) => d.severity === "error" && /Ambiguous SCXML parallel escape race/.test(d.message)),
    `Expected parallel escape race error, got: ${JSON.stringify(chk.diagnostics)}`,
  );
});

test("IRP 396: in(par), in(par.left.a2), and in(a2) inside active parallel regions + invariants", () => {
  const src = `
var inParDuringEntry = false
view status(): record = {
  inPar: in(par),
  inA1: in(a1),
  inA2: in(a2),
  inLeftA2: in(par.left.a2),
  inB1: in(b1),
  inB2: in(b2),
  inDone: in(finished)
}

invariant !(in(par) && in(finished))

state boot {
  on start -> par
}

state par {
  parallel {
    left {
      state a1 { on advA -> a2 }
      state a2 { on endA -> aDone }
      final state aDone
    }
    right {
      state b1 { on advB -> b2 }
      state b2 { on endB -> bDone }
      final state bDone
    }
  } {
    on all_done -> finished
  }
}

final state finished
`;
  const rStart = runAll(src, ["start"], "status");
  assert.deepEqual(rStart.safe, {
    inPar: true,
    inA1: true,
    inA2: false,
    inLeftA2: false,
    inB1: true,
    inB2: false,
    inDone: false,
  });
  assert.deepEqual(rStart.fast, rStart.safe);
  assert.deepEqual(rStart.llvm, rStart.safe);

  const rAdv = runAll(src, ["start", "advA", "advB"], "status");
  assert.deepEqual(rAdv.safe, {
    inPar: true,
    inA1: false,
    inA2: true,
    inLeftA2: true,
    inB1: false,
    inB2: true,
    inDone: false,
  });
  assert.deepEqual(rAdv.fast, rAdv.safe);
  assert.deepEqual(rAdv.llvm, rAdv.safe);

  const rFin = runAll(src, ["start", "advA", "advB", "endA", "endB"], "status");
  assert.deepEqual(rFin.safe, {
    inPar: false,
    inA1: false,
    inA2: false,
    inLeftA2: false,
    inB1: false,
    inB2: false,
    inDone: true,
  });
  assert.deepEqual(rFin.fast, rFin.safe);
  assert.deepEqual(rFin.llvm, rFin.safe);
});

test("IRP 354 / 378c: External self-transition on a leaf state runs exit -> action -> entry and resets leaf state-scoped vars", () => {
  const src = `
var log = ""
var lastX = -1
view out(): record = { log: log, lastX: lastX }

state s0 {
  var x = 10
  entry { log = log + "E:" + str(x) + ";" }
  exit  { log = log + "X:" + str(x) + ";"; lastX = x }
  on inc   { x += 1 }
  on reset { log = log + "ACT;" } -> s0
  on done  -> end
}
final state end
`;
  // Note: s0 is a flat leaf with self-transition `-> s0` AND test inside a compound parent too!
  const compoundSelfSrc = `
var log = ""
var lastX = -1
view out(): record = { log: log, lastX: lastX }

state box {
  entry { log = log + "Eb;" }
  exit  { log = log + "Xb;" }

  state s0 {
    var x = 10
    entry { log = log + "E0;" }
    exit  { log = log + "X0:" + str(x) + ";"; lastX = x }
    on inc   { x += 1 }
    on reset { log = log + "ACT;" } -> s0
    on stop  -> end
  }
}
final state end
`;
  const r = runAll(compoundSelfSrc, ["inc", "inc", "reset", "inc", "stop"], "out");
  // Boot: Eb;E0; -> inc twice (x=12) -> reset (exits s0 ONLY, NOT box!): X0:12;ACT;E0; (x reset to 10!) -> inc (x=11) -> stop: X0:11;Xb;
  assert.deepEqual(r.safe, { log: "Eb;E0;X0:12;ACT;E0;X0:11;Xb;", lastX: 11 });
  assert.deepEqual(r.fast, r.safe);
  assert.deepEqual(r.llvm, r.safe);
});

test("IRP 407b: Ancestor exit cancels active child `after` timer (no spurious timeout after leaving compound state)", () => {
  const src = `
var timedOut = false
view getTimedOut: bool = timedOut

state mapped {
  on cancel -> idle

  state waiting {
    after 5s { timedOut = true } -> expired
  }
}

state idle {
  on restart -> mapped
}
final state expired
`;
  // Compile & check waiting timers before vs after `cancel`
  const { wasm } = compile(src, { mode: "safe" });
  const m = createLiveMachine(wasm);
  assert.equal(m.getSnapshot().state, "mapped.waiting");
  assert.equal(m.getSnapshot().waiting?.timers.length, 1);

  m.step({ name: "cancel" });
  assert.equal(m.getSnapshot().state, "idle");
  assert.equal(m.getSnapshot().waiting?.timers.length ?? 0, 0);
  assert.equal(m.view("getTimedOut"), false);

  // Also verify verifyWasm proves no timer fires from `idle`!
  const vr = verifyWasm(wasm, { maxDepth: 10, maxStates: 500 });
  assert.equal(vr.ok, true);
});

test("IRP 558 / 560: `raise ev(arg)` from inside a `parallel` branch feeds internal FIFO queue cleanly", () => {
  const src = `
var log = ""
var total = 0
view out(): record = { log: log, total: total }

state par {
  parallel {
    left {
      state l0 {
        on kick {
          log = log + "L_KICK;"
          raise followUp(7)
        } -> l1
      }
      state l1 {
        on followUp(n) {
          log = log + "L_FU:" + str(n) + ";"
          total += n
        } -> lDone
      }
      final state lDone
    }
    right {
      state r0 {
        on followUp(n) {
          log = log + "R_FU:" + str(n) + ";"
          total += n
        } -> rDone
      }
      final state rDone
    }
  } {
    on all_done { log = log + "ALL;" } -> finished
  }
}

final state finished
`;
  // `kick` moves left l0->l1 and raises `followUp(7)` -> internal queue broadcasts `followUp(7)` to BOTH left(l1) AND right(r0) -> ALL!
  const r = runAll(src, ["kick"], "out");
  assert.deepEqual(r.safe, { log: "L_KICK;L_FU:7;R_FU:7;ALL;", total: 14 });
  assert.deepEqual(r.fast, r.safe);
  assert.deepEqual(r.llvm, r.safe);
  assert.equal(r.safeState, "finished");
});

test("IRP 388b / 579c: Deep history on a compound parent containing a `parallel` child restores exact parallel sub-configuration", () => {
  const src = `
var log = ""
view getLog: str = log

state work {
  on pause -> paused

  state par {
    parallel {
      left {
        state a1 { on advA { log = log + "A2;" } -> a2 }
        state a2 { on endA -> aDone }
        final state aDone
      }
      right {
        state b1 { on advB { log = log + "B2;" } -> b2 }
        state b2 { on endB -> bDone }
        final state bDone
      }
    } {
      on all_done { log = log + "DONE;" } -> workDone
    }
  }

  state workDone {}
}

state paused {
  on resumeDeep -> work.deepHistory
}
`;
  // Advance left to a2 (right stays b1), pause, resumeDeep -> restores exact `work.par__a2__b1` so advB + endA + endB finishes!
  const r = runAll(src, ["advA", "pause", "resumeDeep", "advB", "endA", "endB"], "getLog");
  assert.equal(r.safe, "A2;B2;DONE;");
  assert.equal(r.fast, r.safe);
  assert.equal(r.llvm, r.safe);
  assert.equal(r.safeState, "work.workDone");
});
