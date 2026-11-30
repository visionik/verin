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
