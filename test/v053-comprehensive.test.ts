import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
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
  initMachine,
  parse,
  stepMachine,
  verifyJournal,
  verifyWasm,
} from "../src/index.ts";

const ROOT = resolve(import.meta.dirname, "..");

function hasBin(bin: string): boolean {
  try {
    execFileSync("which", [bin], { stdio: "ignore" });
    return true;
  } catch {
    return false;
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

function runTriple(
  src: string,
  viewName: string,
  args: unknown[] = [],
  compileOpts: { baseDir?: string } = {},
): { safe: any; fast: any; llvm: any } {
  const safeRes = compile(src, { baseDir: compileOpts.baseDir ?? process.cwd(), mode: "safe" });
  const fastRes = compile(src, { baseDir: compileOpts.baseDir ?? process.cwd(), mode: "fast" });
  const safeOut = createLiveMachine(safeRes.wasm, {}, { fuelLimit: 5_000_000 }).view(viewName, ...args);
  const fastOut = createLiveMachine(fastRes.wasm, {}, { fuelLimit: 5_000_000 }).view(viewName, ...args);

  if (!detectLlvmToolchain().available) {
    return { safe: safeOut, fast: fastOut, llvm: fastOut };
  }
  const dir = mkdtempSync(join(tmpdir(), "verin-v053-"));
  try {
    const exe = join(dir, "test_bin");
    buildNativeBinary(fastRes.checked, { mode: "fast", kind: "exe", outPath: exe, lto: "thin" });
    const cliArgs = ["--view", args.length ? `${viewName}:${args.map((a) => String(a)).join(",")}` : viewName];
    const out = execFileSync(exe, cliArgs, { encoding: "utf8" }).trim();
    return { safe: safeOut, fast: fastOut, llvm: JSON.parse(out) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function runTripleEvents(
  src: string,
  events: string[],
  views: string[],
  compileOpts: { baseDir?: string } = {},
): { safe: any[]; fast: any[]; llvm: any[] } {
  const safeRes = compile(src, { baseDir: compileOpts.baseDir ?? process.cwd(), mode: "safe" });
  const fastRes = compile(src, { baseDir: compileOpts.baseDir ?? process.cwd(), mode: "fast" });

  const safeM = createLiveMachine(safeRes.wasm, {}, { fuelLimit: 5_000_000 });
  const fastM = createLiveMachine(fastRes.wasm, {}, { fuelLimit: 5_000_000 });
  for (const ev of events) {
    safeM.step({ name: ev });
    fastM.step({ name: ev });
  }
  const safeVals = views.map((vn) => safeM.view(vn));
  const fastVals = views.map((vn) => fastM.view(vn));

  if (!detectLlvmToolchain().available) {
    return { safe: safeVals, fast: fastVals, llvm: fastVals };
  }
  const dir = mkdtempSync(join(tmpdir(), "verin-v053-ev-"));
  try {
    const exe = join(dir, "test_ev_bin");
    buildNativeBinary(fastRes.checked, { mode: "fast", kind: "exe", outPath: exe, lto: "thin" });
    const cliArgs: string[] = [];
    for (const ev of events) cliArgs.push("--event", ev);
    for (const vn of views) cliArgs.push("--view", vn);
    const out = execFileSync(exe, cliArgs, { encoding: "utf8" }).trim();
    const llvmVals = out.length === 0 ? [] : out.split("\n").map((l) => JSON.parse(l));
    return { safe: safeVals, fast: fastVals, llvm: llvmVals };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// ============================================================================
// 1. Named bitset deep edge cases
// ============================================================================

test("1. Named bitset module import/export across .verin files (Safe WASM, Fast WASM, LLVM Native, verifyWasm, SMT/Lean/TLA+)", () => {
  const dir = mkdtempSync(join(tmpdir(), "verin-v053-modbs-"));
  try {
    writeFileSync(
      join(dir, "types.verin"),
      `
bitset Ready : u8 {
  ramClean,
  diskClean,
  clockSynced,
}

fn makeReady(ram: bool, clk: bool): Ready {
  return Ready { ramClean: ram, clockSynced: clk }
}

fn countReady(r: Ready): int {
  return r.count()
}

fn hasCore(r: Ready): bool {
  return r.has(Ready.ramClean + Ready.diskClean)
}
`,
      "utf8",
    );

    // Consumer 1: quoted path import (`use "./types.verin"`)
    const mainQuoted = `
use "./types.verin"

var flags = Ready {}

view inspect(): record {
  r: Ready = makeReady(true, true)
  r.diskClean = true
  return {
    raw: r.raw(),
    cnt: countReady(r),
    core: hasCore(r),
    all: r.all(),
    allConst: Ready.ALL,
    clkMask: Ready.clockSynced,
  }
}

view getFlagsRaw(): int = flags.raw()

invariant !(in(done) && !flags.all())

state idle {
  on arm {
    flags = makeReady(true, true)
    flags.diskClean = true
  } -> done
}
final state done
`;

    const expected = { raw: 7, cnt: 3, core: true, all: true, allConst: 7, clkMask: 4 };
    const rQuoted = runTriple(mainQuoted, "inspect", [], { baseDir: dir });
    assert.deepEqual(rQuoted.safe, expected);
    assert.deepEqual(rQuoted.fast, expected);
    assert.deepEqual(rQuoted.llvm, expected);

    const evRes = runTripleEvents(mainQuoted, ["arm"], ["getFlagsRaw"], { baseDir: dir });
    assert.deepEqual(evRes.safe, [7]);
    assert.deepEqual(evRes.fast, [7]);
    assert.deepEqual(evRes.llvm, [7]);

    const compiled = compile(mainQuoted, { baseDir: dir, mode: "safe" });
    const vr = verifyWasm(compiled.wasm, { maxDepth: 10, maxStates: 200 });
    assert.equal(vr.ok, true, `expected verifyWasm ok, got: ${JSON.stringify(vr.violation)}`);
    assert.equal(vr.exhaustive, true);

    const smt = emitSmtLib(compiled.checked);
    const lean = emitLean4(compiled.checked, "ImportedBitset");
    const tla = emitTlaPlus(compiled.checked, "ImportedBitset");
    assertBalancedParens(smt, "ImportedBitset SMT");
    assert.match(smt, /\(define-sort Ready \(\) Int\)/);
    assert.match(lean, /abbrev Ready := Int/);
    assert.match(tla, /Ready == 0\.\.7/);

    // Consumer 2: aliased path import (`use ./types as t`)
    const mainAliased = `
use ./types as t

view checkAliased(): record {
  r: Ready = t.makeReady(true, false)
  return { raw: r.raw(), cnt: t.countReady(r), core: t.hasCore(r) }
}

state s { on go -> d }
final state d
`;
    const rAliased = runTriple(mainAliased, "checkAliased", [], { baseDir: dir });
    assert.deepEqual(rAliased.safe, { raw: 1, cnt: 1, core: false });
    assert.deepEqual(rAliased.fast, rAliased.safe);
    assert.deepEqual(rAliased.llvm, rAliased.safe);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("2. Named bitset stored inside a struct field: construct, read, update with struct-with, and pass to fns", () => {
  const src = `
bitset Ready : u8 {
  ramClean,
  diskClean,
  clockSynced,
}

struct Header {
  flags: Ready,
  seq: u32,
}

fn scoreHeader(r: Ready, seq: u32): int {
  return r.count() * 100 + seq
}

fn headerAllClean(r: Ready): bool {
  return r.all()
}

fn exercise(): record {
  h1 = Header { flags: Ready { ramClean: true, clockSynced: true }, seq: 42 }
  f1: Ready = h1.flags

  // Update struct field via struct-with syntax
  h2 = Header { ...h1, flags: Ready.ALL, seq: 43 }
  f2: Ready = h2.flags

  // Empty bitset in struct field
  h3 = Header { flags: Ready {}, seq: 0 }
  f3: Ready = h3.flags

  return {
    seq1: h1.seq,
    f1Ram: f1.ramClean,
    f1Disk: f1.diskClean,
    f1Clk: f1.clockSynced,
    f1Raw: f1.raw(),
    score1: scoreHeader(h1.flags, h1.seq),
    all1: headerAllClean(h1.flags),
    seq2: h2.seq,
    f2Raw: f2.raw(),
    f2All: f2.all(),
    score2: scoreHeader(h2.flags, h2.seq),
    all2: headerAllClean(h2.flags),
    f3None: f3.none(),
    f3Raw: f3.raw(),
  }
}

view run(): record = exercise()
state idle { on go -> done }
final state done
`;

  const expected = {
    seq1: 42,
    f1Ram: true,
    f1Disk: false,
    f1Clk: true,
    f1Raw: 5,
    score1: 242,
    all1: false,
    seq2: 43,
    f2Raw: 7,
    f2All: true,
    score2: 343,
    all2: true,
    f3None: true,
    f3Raw: 0,
  };

  const res = runTriple(src, "run");
  assert.deepEqual(res.safe, expected);
  assert.deepEqual(res.fast, expected);
  assert.deepEqual(res.llvm, expected);

  // NOTE (v0.5.3 known bug/gap):
  // Direct chained property/method access on a struct field of bitset type
  // (`h1.flags.ramClean` / `h1.flags.raw()`) is NOT lowered by `lowerBitsets` in `src/checker.ts`
  // because `inferBitset` does not track struct variable types or resolve `structVar.bitsetField`.
  // Extracting via `f1: Ready = h1.flags` or passing `h1.flags` to `fn(r: Ready)` works across all 3 engines.
});

test("3. Named bitset passed as mutable var parameter (`fn enable(var r: Ready)`) across Safe WASM, Fast WASM, and LLVM Native", () => {
  const src = `
bitset Ready : u8 {
  ramClean,
  diskClean,
  clockSynced,
}

fn enableRam(var r: Ready): int {
  r.ramClean = true
  return r.raw()
}

fn resetAndConfigure(var r: Ready, wantClk: bool): int {
  r.clear()
  r.diskClean = true
  r.clockSynced = wantClk
  return r.count()
}

fn fillBoth(var a: Ready, var b: Ready): int {
  a.fill()
  b.ramClean = true
  b.clockSynced = true
  return a.raw() + b.raw()
}

fn makeDefault(): Ready {
  return Ready { diskClean: true }
}

fn exercise(wantClk: bool): record {
  r: Ready = Ready {}
  afterRam = enableRam(r)
  rRam1 = r.ramClean

  cnt = resetAndConfigure(r, wantClk)
  afterResetRaw = r.raw()
  afterResetRam = r.ramClean
  afterResetDisk = r.diskClean
  afterResetClk = r.clockSynced

  a: Ready = Ready {}
  b: Ready = makeDefault()
  bothSum = fillBoth(a, b)

  return {
    afterRam: afterRam,
    rRam1: rRam1,
    cnt: cnt,
    afterResetRaw: afterResetRaw,
    afterResetRam: afterResetRam,
    afterResetDisk: afterResetDisk,
    afterResetClk: afterResetClk,
    bothSum: bothSum,
    aRaw: a.raw(),
    aAll: a.all(),
    bRaw: b.raw(),
    bAll: b.all(),
  }
}

view run_true(): record = exercise(true)
view run_false(): record = exercise(false)

state idle { on go -> done }
final state done
`;

  const expTrue = {
    afterRam: 1,
    rRam1: true,
    cnt: 2,
    afterResetRaw: 6,
    afterResetRam: false,
    afterResetDisk: true,
    afterResetClk: true,
    bothSum: 14,
    aRaw: 7,
    aAll: true,
    bRaw: 7,
    bAll: true,
  };
  const rTrue = runTriple(src, "run_true");
  assert.deepEqual(rTrue.safe, expTrue);
  assert.deepEqual(rTrue.fast, expTrue);
  assert.deepEqual(rTrue.llvm, expTrue);

  const rFalse = runTriple(src, "run_false");
  assert.equal(rFalse.safe.cnt, 1);
  assert.equal(rFalse.safe.afterResetRaw, 2);
  assert.equal(rFalse.safe.afterResetClk, false);
  assert.deepEqual(rFalse.fast, rFalse.safe);
  assert.deepEqual(rFalse.llvm, rFalse.safe);

  // Compile-time check: passing a durable statechart `var` bitset to a `var` param must be rejected!
  const badDurableVar = check(parse(`
bitset Ready : u8 { ramClean, diskClean }
var durableR = Ready {}
fn enable(var r: Ready): int { r.ramClean = true; return r.raw() }
state s { on go { enable(durableR) } -> d }
final state d
`));
  assert.ok(
    badDurableVar.diagnostics.some(
      (d) => d.severity === "error" && /cannot pass durable statechart variable 'durableR'/.test(d.message),
    ),
    `expected durable var param error, got: ${JSON.stringify(badDurableVar.diagnostics)}`,
  );

  // NOTE (v0.5.3 known bug/gap):
  // An unannotated local initialized from a fn returning a bitset (`b = makeDefault()`)
  // is not inferred as `Ready` by `lowerBitsets` (`b.ramClean` evaluates to `null`).
  // Annotating `b: Ready = makeDefault()` (as done above) works across all 3 engines.
});

test("4. Named bitset CoW durability: transact rollback/commit, sandbox discard/commit, and JSON snapshot pause/resume", () => {
  const src = `
bitset Ready : u8 {
  ramClean,
  diskClean,
  queuesClean,
  clockSynced,
}

var ready = Ready { ramClean: true }
var txRollOk = false
var txCommitOk = false
var sbDiscardOk = false
var sbCommitOk = false

view getRaw(): int = ready.raw()
view getCount(): int = ready.count()
view isAll(): bool = ready.all()

state step1 {
  on runTx {
    t1 = transact {
      ready.diskClean = true
      ready.queuesClean = true
      ready.clockSynced = true
      rollback "abort-dirty"
    }
    txRollOk = t1.rolledBack && ready.raw() == 1

    t2 = transact {
      ready.diskClean = true
      "committed"
    }
    txCommitOk = t2.committed && ready.raw() == 3
  } -> paused
}

state paused {
  on runSandbox {
    s1 = sandbox {
      ready.fill()
      "discarded"
    }
    sbDiscardOk = s1.rolledBack && ready.raw() == 3

    s2 = sandbox {
      ready.queuesClean = true
      ready.clockSynced = true
      commit
      "kept"
    }
    sbCommitOk = s2.committed && ready.all()
  } -> done({
    raw: ready.raw(),
    count: ready.count(),
    all: ready.all(),
    ram: ready.ramClean,
    disk: ready.diskClean,
    queues: ready.queuesClean,
    clk: ready.clockSynced,
    txRollOk: txRollOk,
    txCommitOk: txCommitOk,
    sbDiscardOk: sbDiscardOk,
    sbCommitOk: sbCommitOk,
  })
}

final state done(out)
`;

  // 4a. Safe WASM: full pause -> JSON round-trip -> resume + hash-chained journal verification
  const { wasm: safeWasm } = compile(src, { mode: "safe" });
  const s0 = initMachine(safeWasm);
  assert.equal(s0.snapshot.state, "step1");
  assert.equal(s0.snapshot.rootVars.ready, 1);

  const s1 = stepMachine(safeWasm, s0.snapshot, { name: "runTx" });
  assert.equal(s1.snapshot.state, "paused");
  assert.equal(s1.snapshot.rootVars.ready, 3);
  assert.equal(s1.snapshot.rootVars.txRollOk, true);
  assert.equal(s1.snapshot.rootVars.txCommitOk, true);

  // Serialize to JSON and back (simulating durable storage pause/resume)
  const persisted = JSON.parse(JSON.stringify(s1.snapshot));
  const s2 = stepMachine(safeWasm, persisted, { name: "runSandbox" });
  assert.equal(s2.done, true);
  assert.equal(s2.snapshot.state, "done");
  assert.deepEqual(s2.output, {
    raw: 15,
    count: 4,
    all: true,
    ram: true,
    disk: true,
    queues: true,
    clk: true,
    txRollOk: true,
    txCommitOk: true,
    sbDiscardOk: true,
    sbCommitOk: true,
  });
  assert.deepEqual(verifyJournal(s2.snapshot.journal), { ok: true });

  // 4b. Fast i64 WASM: verify transact rollback + commit & sandbox discard + commit parity
  const { wasm: fastWasm } = compile(src, { mode: "fast" });
  const fm = createLiveMachine(fastWasm, {}, { fuelLimit: 5_000_000 });
  assert.equal(fm.view("getRaw"), 1);
  fm.step({ name: "runTx" });
  assert.equal(fm.getSnapshot().state, "paused");
  assert.equal(fm.view("getRaw"), 3);
  assert.equal(fm.view("getCount"), 2);
  fm.step({ name: "runSandbox" });
  assert.equal(fm.getSnapshot().state, "done");
  assert.equal(fm.view("getRaw"), 15);
  assert.equal(fm.view("getCount"), 4);
  assert.equal(fm.view("isAll"), true);
});

test("5. Named bitset backing widths (u8 bit 7, u16 bit 15, u32 bit 30, non-contiguous bits) & boundary compile errors", () => {
  const src = `
bitset B8 : u8 {
  lo = 0,
  hi = 7,
}

bitset B16 : u16 {
  b0 = 0,
  b7 = 7,
  b15 = 15,
}

bitset B32 : u32 {
  b0 = 0,
  b10 = 10,
  b30 = 30,
}

bitset Sparse {
  a = 2,
  b,
  c = 10,
  d,
}

var wide = B32 { b0: true, b30: true }

view hasWideHigh: bool = wide.b30
view wideAll: bool = wide.all()

invariant !(in(done) && !wide.b30)

fn exercise(): record {
  x8: B8 = B8 { lo: true, hi: true }
  x8Raw = x8.raw()
  x8All = x8.all()
  x8.hi = false
  x8AfterClr = x8.raw()

  x16: B16 = B16 { b0: true, b15: true }
  x16Raw = x16.raw()
  x16Cnt = x16.count()
  x16.b7 = true
  x16All = x16.all()

  x32: B32 = B32 { b0: true, b30: true }
  x32Raw = x32.raw()
  x32Has30 = x32.b30
  x32Cnt = x32.count()
  x32.b30 = false
  x32AfterClr = x32.raw()
  x32.fill()
  x32Filled = x32.raw()
  x32All = x32.all()
  x32.clear()
  x32None = x32.none()

  sp: Sparse = Sparse { a: true, b: true, c: true, d: true }
  spRaw = sp.raw()
  spCnt = sp.count()
  spHasCD = sp.has(Sparse.c + Sparse.d)

  return {
    x8Raw: x8Raw,
    x8All: x8All,
    x8AfterClr: x8AfterClr,
    b8All: B8.ALL,
    x16Raw: x16Raw,
    x16Cnt: x16Cnt,
    x16All: x16All,
    b16All: B16.ALL,
    x32Raw: x32Raw,
    x32Has30: x32Has30,
    x32Cnt: x32Cnt,
    x32AfterClr: x32AfterClr,
    x32Filled: x32Filled,
    x32All: x32All,
    x32None: x32None,
    b32All: B32.ALL,
    spRaw: spRaw,
    spCnt: spCnt,
    spHasCD: spHasCD,
    spMasks: [Sparse.a, Sparse.b, Sparse.c, Sparse.d],
  }
}

view run(): record = exercise()

state idle {
  on finish { wide.b10 = true } -> done
}
final state done
`;

  const expected = {
    x8Raw: 129,
    x8All: true,
    x8AfterClr: 1,
    b8All: 129,
    x16Raw: 32769,
    x16Cnt: 2,
    x16All: true,
    b16All: 32897,
    x32Raw: 1073741825,
    x32Has30: true,
    x32Cnt: 2,
    x32AfterClr: 1,
    x32Filled: 1073742849,
    x32All: true,
    x32None: true,
    b32All: 1073742849,
    spRaw: 4 + 8 + 1024 + 2048,
    spCnt: 4,
    spHasCD: true,
    spMasks: [4, 8, 1024, 2048],
  };

  const res = runTriple(src, "run");
  assert.deepEqual(res.safe, expected);
  assert.deepEqual(res.fast, expected);
  assert.deepEqual(res.llvm, expected);

  // Formal verification & prover exports on u32 bit 30
  const { wasm, checked } = compile(src, { mode: "safe" });
  const vr = verifyWasm(wasm, { maxDepth: 10, maxStates: 200 });
  assert.equal(vr.ok, true);
  assert.equal(vr.exhaustive, true);

  const smt = emitSmtLib(checked);
  const lean = emitLean4(checked, "WideBitsets");
  const tla = emitTlaPlus(checked, "WideBitsets");
  assertBalancedParens(smt, "WideBitsets SMT");
  assert.match(smt, /; bitset B32 : u32: b0=1 \(bit 0\), b10=1024 \(bit 10\), b30=1073741824 \(bit 30\); ALL=1073742849/);
  assert.match(smt, /\(= \(mod \(div wide 1073741824\) 2\) 1\)/);
  assert.match(lean, /abbrev B32 := Int/);
  assert.match(tla, /B32 == 0\.\.1073742849/);

  // Compile-time boundary errors
  const errorCases: Array<{ name: string; src: string; pattern: RegExp }> = [
    {
      name: "u8 bit 8 overflow",
      src: `bitset E8 : u8 { x = 8 }\nstate s { on g -> d }\nfinal state d`,
      pattern: /exceeds backing width \(0\.\.7\)/,
    },
    {
      name: "u8 auto-increment overflow past bit 7",
      src: `bitset E8Auto : u8 { a = 7, b }\nstate s { on g -> d }\nfinal state d`,
      pattern: /Bit index 8 for flag 'b'.*exceeds backing width \(0\.\.7\)/,
    },
    {
      name: "u16 bit 16 overflow",
      src: `bitset E16 : u16 { x = 16 }\nstate s { on g -> d }\nfinal state d`,
      pattern: /exceeds backing width \(0\.\.15\)/,
    },
    {
      name: "u32 bit 31 overflow",
      src: `bitset E32 : u32 { x = 31 }\nstate s { on g -> d }\nfinal state d`,
      pattern: /exceeds backing width \(0\.\.30\)/,
    },
    {
      name: "default backing width bit 31 overflow",
      src: `bitset EDef { x = 31 }\nstate s { on g -> d }\nfinal state d`,
      pattern: /exceeds backing width \(0\.\.30\)/,
    },
    {
      name: "reserved flag NONE",
      src: `bitset BadNone { a, NONE }\nstate s { on g -> d }\nfinal state d`,
      pattern: /Flag name 'NONE' is reserved/,
    },
    {
      name: "duplicate type name colliding with struct",
      src: `struct Dup { x: i32 }\nbitset Dup { a }\nstate s { on g -> d }\nfinal state d`,
      pattern: /Duplicate type declaration 'Dup'/,
    },
    {
      name: "duplicate type name colliding with enum",
      src: `enum DupE { A, B }\nbitset DupE { a }\nstate s { on g -> d }\nfinal state d`,
      pattern: /Duplicate type declaration 'DupE'/,
    },
    {
      name: "duplicate bitset declaration",
      src: `bitset DupB { a }\nbitset DupB { b }\nstate s { on g -> d }\nfinal state d`,
      pattern: /Duplicate type declaration 'DupB'/,
    },
  ];

  for (const tc of errorCases) {
    const chk = check(parse(tc.src));
    const errs = chk.diagnostics.filter((d) => d.severity === "error");
    assert.ok(
      errs.some((e) => tc.pattern.test(e.message)),
      `case '${tc.name}': expected error matching ${tc.pattern}, got: ${errs.map((e) => e.message).join("; ")}`,
    );
  }
});

test("6. Named bitset in state-scoped var, if/match branches, for/while loops, and mixed dynamic+static & all-dynamic literals", () => {
  const src = `
bitset Ready : u8 {
  ramClean,
  diskClean,
  clockSynced,
  entropyFresh,
}

var lastRunRaw = -1
var lastRunTag = ""

fn litMatrix(): record {
  mTT: Ready = Ready { ramClean: true == true, diskClean: true, clockSynced: 1 < 2 }
  mTF: Ready = Ready { ramClean: true == true, diskClean: true, clockSynced: 1 > 2 }
  mFT: Ready = Ready { ramClean: 1 > 2, diskClean: true, clockSynced: 1 < 2 }
  mFF: Ready = Ready { ramClean: 1 > 2, diskClean: true, clockSynced: 1 > 2 }

  // All-dynamic literals (constMask == 0)
  dTT: Ready = Ready { ramClean: 1 < 2, clockSynced: 2 < 3 }
  dTF: Ready = Ready { ramClean: 1 < 2, clockSynced: 2 > 3 }
  dFT: Ready = Ready { ramClean: 1 > 2, clockSynced: 2 < 3 }
  dFF: Ready = Ready { ramClean: 1 > 2, clockSynced: 2 > 3 }

  // While loop mutating bitset
  w: Ready = Ready {}
  i = 0
  while i < 4 {
    if i == 0 { w.ramClean = true }
    if i == 2 { w.clockSynced = true }
    if i == 3 { w.entropyFresh = true }
    i += 1
  }

  return {
    mixed: [mTT.raw(), mTF.raw(), mFT.raw(), mFF.raw()],
    allDyn: [dTT.raw(), dTF.raw(), dFT.raw(), dFF.raw()],
    whileRaw: w.raw(),
    whileCnt: w.count(),
  }
}

view getMatrix(): record = litMatrix()
view getLastRun(): record = { raw: lastRunRaw, tag: lastRunTag }

state worker {
  var localR = Ready { ramClean: true }

  on runCycle {
    for k in 0..3 {
      if k == 1 {
        localR.diskClean = true
      } else if k == 2 {
        localR.clockSynced = true
      }
    }
    lastRunTag = match localR.count() {
      1 => "one",
      2 => "two",
      3 => {
        localR.entropyFresh = true
        "three-to-four"
      },
      _ => "other",
    }
    lastRunRaw = localR.raw()
  } -> rest
}

state rest {
  on reenter -> worker
  on inspectState -> done
}

final state done
`;

  const mat = runTriple(src, "getMatrix");
  const expectedMat = {
    mixed: [7, 3, 6, 2],
    allDyn: [5, 1, 4, 0],
    whileRaw: 13,
    whileCnt: 3,
  };
  assert.deepEqual(mat.safe, expectedMat);
  assert.deepEqual(mat.fast, expectedMat);
  assert.deepEqual(mat.llvm, expectedMat);

  // State-scoped var runs cycle -> leaves to `rest` -> re-enters `worker` (resets localR!) -> runs again identically
  const ev1 = runTripleEvents(src, ["runCycle"], ["getLastRun"]);
  assert.deepEqual(ev1.safe, [{ raw: 15, tag: "three-to-four" }]);
  assert.deepEqual(ev1.fast, ev1.safe);
  assert.deepEqual(ev1.llvm, ev1.safe);

  // Re-entering `worker` resets state-scoped `localR` to `{ ramClean: true }` (count=1 -> +2 in for -> 3 -> "three-to-four")
  const ev2 = runTripleEvents(src, ["runCycle", "reenter", "runCycle"], ["getLastRun"]);
  assert.deepEqual(ev2.safe, [{ raw: 15, tag: "three-to-four" }]);
  assert.deepEqual(ev2.fast, ev2.safe);
  assert.deepEqual(ev2.llvm, ev2.safe);
});

test("7. Consecutive bitset write coalescing edge cases & lowered AST verification", () => {
  const src = `
bitset Flags : u8 {
  a,
  b,
  c,
  d,
}

fn coalesceEdgeCases(): record {
  // 1. Set then clear same bit starting from 0
  r1: Flags = Flags {}
  r1.a = true
  r1.a = false
  c1 = r1.raw()

  // 2. Set then clear same bit starting from ALL (dynamic init prevents const-folding across read)
  r2: Flags = Flags.ALL
  mid2 = r2.raw()
  r2.a = true
  r2.a = false
  c2 = r2.raw()

  // 3. Clear then set same bit starting from 0 (after read barrier)
  r3: Flags = Flags {}
  mid3 = r3.raw()
  r3.b = false
  r3.b = true
  c3 = r3.raw()

  // 4. Clear then set same bit starting from ALL (after read barrier)
  r4: Flags = Flags.ALL
  mid4 = r4.raw()
  r4.b = false
  r4.b = true
  c4 = r4.raw()

  // 5. Fill then clear one bit -> single constant store (15 & ~2 = 13)
  r5: Flags = Flags {}
  r5.fill()
  r5.b = false
  c5 = r5.raw()

  // 6. Clear then set two then clear one -> single constant store (4)
  r6: Flags = Flags.ALL
  r6.clear()
  r6.a = true
  r6.c = true
  r6.a = false
  c6 = r6.raw()

  // 7. Mixed delta: set one, clear another (starting from { a: true, b: true } = 3 -> +c -a = 6)
  r7: Flags = Flags { a: true, b: true }
  mid7 = r7.raw()
  r7.c = true
  r7.a = false
  c7 = r7.raw()

  // 8. Interleaved writes to two different bitset vars
  x: Flags = Flags {}
  y: Flags = Flags {}
  x.a = true
  y.b = true
  x.c = true
  y.d = true
  cx = x.raw()
  cy = y.raw()

  // 9. Pending write must flush BEFORE reading the same bitset
  r9: Flags = Flags {}
  r9.a = true
  snap9 = r9.a
  r9.a = false
  after9 = r9.a

  return {
    c1: c1,
    c2: c2,
    c3: c3,
    c4: c4,
    c5: c5,
    c6: c6,
    c7: c7,
    cx: cx,
    cy: cy,
    snap9: snap9,
    after9: after9,
    mids: [mid2, mid3, mid4, mid7],
  }
}

// Isolated helper to assert AST-level coalescing directly
fn singleConstFillClear(): int {
  r: Flags = Flags {}
  r.fill()
  r.b = false
  return r.raw()
}

view run(): record = coalesceEdgeCases()
state s { on go -> d }
final state d
`;

  const expected = {
    c1: 0,
    c2: 14,
    c3: 2,
    c4: 15,
    c5: 13,
    c6: 4,
    c7: 6,
    cx: 5,
    cy: 10,
    snap9: true,
    after9: false,
    mids: [15, 0, 15, 3],
  };

  const res = runTriple(src, "run");
  assert.deepEqual(res.safe, expected);
  assert.deepEqual(res.fast, expected);
  assert.deepEqual(res.llvm, expected);

  // Inspect lowered AST: `r = Flags {}; r.fill(); r.b = false` must collapse to a SINGLE constant `r = 13`!
  const checked = check(parse(src));
  const fnAst = checked.program.fns.find((f) => f.name === "singleConstFillClear");
  assert.ok(fnAst, "expected singleConstFillClear in lowered AST");
  const assignsToR = fnAst.body.filter((s) => s.kind === "assign" && s.name === "r");
  assert.equal(assignsToR.length, 1, `expected 1 coalesced assignment to 'r', got ${assignsToR.length}`);
  assert.equal(assignsToR[0].kind === "assign" && assignsToR[0].value.kind === "int" ? assignsToR[0].value.value : -1, 13);
});

test("8. Coexistence of named bitset, indexed bitset(n), and runtime `use flags` (flags.bool / flags.live)", () => {
  const src = `
use flags

bitset Mode : u8 {
  fast,
  verbose,
  dryRun,
}

var mode = Mode {}
var idxCount = 0
var idxHas127 = false
var idxHas200 = false
var pinnedFast = false
var liveFast = false

state boot {
  entry {
    mode.fast = flags.bool("enable_fast", false)
    mode.verbose = flags.bool("enable_verbose", true)

    seen = bitset(256)
    seen.set(0)
    seen.set(127)
    seen.set(255)
    seen.set(200)
    seen.clear(200)
    idxCount = seen.count()
    idxHas127 = seen.test(127)
    idxHas200 = seen.test(200)
    -> waiting
  }
}

state waiting {
  on resume {
    pinnedFast = flags.bool("enable_fast", false)
    liveFast = flags.live("enable_fast", false)
    mode.dryRun = true
    mode.fast = liveFast
  } -> done({
    modeRaw: mode.raw(),
    modeCount: mode.count(),
    modeAll: mode.all(),
    pinnedFast: pinnedFast,
    liveFast: liveFast,
    idxCount: idxCount,
    idxHas127: idxHas127,
    idxHas200: idxHas200,
  })
}

final state done(out)
`;

  const { wasm } = compile(src, { mode: "safe" });
  let remoteFast = false;
  const provider = {
    evaluate: (key: string, def: unknown) => (key === "enable_fast" ? remoteFast : def),
  };

  const s1 = initMachine(wasm, {}, { flags: provider });
  assert.equal(s1.snapshot.state, "waiting");
  assert.equal(s1.snapshot.pinnedFlags.enable_fast, false);
  assert.equal(s1.snapshot.rootVars.mode, 2); // verbose=true, fast=false

  // Flip remote flag while paused and round-trip snapshot through JSON
  remoteFast = true;
  const persisted = JSON.parse(JSON.stringify(s1.snapshot));
  const s2 = stepMachine(wasm, persisted, { name: "resume" }, { flags: provider });
  assert.equal(s2.done, true);
  assert.deepEqual(s2.output, {
    modeRaw: 7,
    modeCount: 3,
    modeAll: true,
    pinnedFast: false,
    liveFast: true,
    idxCount: 3,
    idxHas127: true,
    idxHas200: false,
  });
  assert.ok(s2.snapshot.journal.some((j) => j.kind === "flag_exposure" && j.flagKey === "enable_fast"));
  assert.deepEqual(verifyJournal(s2.snapshot.journal), { ok: true });
});

// ============================================================================
// 2. in(...) / inState(...) parity across all backends & provers
// ============================================================================

test("9. Multi-state in(a, b, c) & inState(...) parity across views, when guards, invariants, eventually, ensure & all provers", () => {
  const src = `
var initialized = false
var workCount = 0
var pings = 0

view isActive: bool = in(boot, running, draining)
view isTerminal: bool = in(done, failed, cancelled)
view statusRec(): record = {
  active: in(boot, running, draining),
  terminal: in(done, failed, cancelled),
  isRun: inState(running),
  pings: pings,
  workCount: workCount,
}

invariant !(in(running, draining) && !initialized)
ensure !(in(done) && workCount == 0)
eventually in(done, failed, cancelled)

on ping when in(boot, running, draining) && pings < 3 {
  pings += 1
}

on abort when in(boot, running, draining) -> cancelled

state boot {
  on init { initialized = true } -> running
}

state running {
  on work {
    if workCount < 2 {
      workCount += 1
    }
  } -> draining
  on fail -> failed
}

state draining {
  on finish when workCount > 0 -> done
}

final state done
final state failed
final state cancelled
`;

  // 9a. Happy path across Safe WASM, Fast WASM, and LLVM Native
  const happy = runTripleEvents(
    src,
    ["ping", "init", "ping", "work", "ping", "finish"],
    ["isActive", "isTerminal", "statusRec"],
  );
  const expectedHappy = [
    false,
    true,
    { active: false, terminal: true, isRun: false, pings: 3, workCount: 1 },
  ];
  assert.deepEqual(happy.safe, expectedHappy);
  assert.deepEqual(happy.fast, expectedHappy);
  assert.deepEqual(happy.llvm, expectedHappy);

  // 9b. Mid-flight `abort` from `running` triggers `when in(boot, running, draining)`
  const aborted = runTripleEvents(src, ["init", "ping", "abort"], ["isActive", "isTerminal", "statusRec"]);
  const expectedAborted = [
    false,
    true,
    { active: false, terminal: true, isRun: false, pings: 1, workCount: 0 },
  ];
  assert.deepEqual(aborted.safe, expectedAborted);
  assert.deepEqual(aborted.fast, expectedAborted);
  assert.deepEqual(aborted.llvm, expectedAborted);

  // 9b2. Verify `when in(boot, running, draining)` refuses `ping` and `abort` once in terminal state `done`
  for (const mode of ["safe", "fast"] as const) {
    const m = createLiveMachine(compile(src, { mode }).wasm);
    for (const ev of ["ping", "init", "ping", "work", "ping", "finish", "ping", "abort"]) {
      m.step({ name: ev });
    }
    assert.equal(m.getSnapshot().state, "done");
    assert.equal(m.view("statusRec").pings, 3);
  }
  if (detectLlvmToolchain().available) {
    const dir = mkdtempSync(join(tmpdir(), "verin-v053-refuse-"));
    try {
      const exe = join(dir, "refuse_bin");
      buildNativeBinary(compile(src, { mode: "fast" }).checked, { mode: "fast", kind: "exe", outPath: exe, lto: "thin" });
      assert.throws(
        () =>
          execFileSync(
            exe,
            ["--event", "ping", "--event", "init", "--event", "work", "--event", "finish", "--event", "ping"],
            { encoding: "utf8", stdio: "pipe" },
          ),
        /Event 'ping' refused in state 'done'/,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // 9c. verifyWasm: exhaustive pass on valid model
  const { wasm, checked } = compile(src, { mode: "safe" });
  const vrOk = verifyWasm(wasm, { maxDepth: 15, maxStates: 2000 });
  assert.equal(vrOk.ok, true, `expected verifyWasm ok, got: ${JSON.stringify(vrOk.violation)}`);
  assert.equal(vrOk.exhaustive, true);
  assert.ok(vrOk.terminalStates.includes("done"));
  assert.ok(vrOk.terminalStates.includes("failed"));
  assert.ok(vrOk.terminalStates.includes("cancelled"));

  // 9d. Negative verifyWasm checks: invariant violation, ensure violation, and liveness violation
  const badInvSrc = src.replace("initialized = true", "");
  const vrBadInv = verifyWasm(compile(badInvSrc, { mode: "safe" }).wasm, { maxDepth: 10, maxStates: 1000 });
  assert.equal(vrBadInv.ok, false, "expected invariant violation");
  assert.equal(vrBadInv.violation?.kind, "safety");

  const badEnsSrc = src.replace("when workCount > 0 -> done", "-> done").replace("workCount += 1", "");
  const vrBadEns = verifyWasm(compile(badEnsSrc, { mode: "safe" }).wasm, { maxDepth: 10, maxStates: 1000 });
  assert.equal(vrBadEns.ok, false, "expected ensure violation");
  assert.equal(vrBadEns.violation?.kind, "safety");

  const badLiveSrc = `
var stuck = true
eventually in(done, failed)
state loop {
  on spin -> loop
}
final state done
final state failed
`;
  const vrBadLive = verifyWasm(compile(badLiveSrc, { mode: "safe" }).wasm, { maxDepth: 10, maxStates: 500 });
  assert.equal(vrBadLive.ok, false, "expected liveness cycle violation");
  assert.equal(vrBadLive.violation?.kind, "liveness_cycle");

  const badTermLiveSrc = `
eventually in(done, failed)
state start { on cancel -> cancelled }
final state done
final state failed
final state cancelled
`;
  const vrBadTermLive = verifyWasm(compile(badTermLiveSrc, { mode: "safe" }).wasm, { maxDepth: 10, maxStates: 500 });
  assert.equal(vrBadTermLive.ok, false, "expected terminal liveness violation");
  assert.equal(vrBadTermLive.violation?.kind, "liveness_terminal");

  // 9e. Formal exports: SMT-LIB2, Lean 4, TLA+
  const smt = emitSmtLib(checked);
  const lean = emitLean4(checked, "MultiInState");
  const tla = emitTlaPlus(checked, "MultiInState");

  assertBalancedParens(smt, "MultiInState SMT");
  assert.match(smt, /\(define-fun isActive \(\) Bool \(or \(or \(= state boot\) \(= state running\)\) \(= state draining\)\)\)/);
  assert.match(smt, /\(define-fun safety \(\) Bool \(and \(not \(and \(or \(= state running\) \(= state draining\)\) \(not initialized\)\)\) \(not \(and \(= state done\) \(= workCount 0\)\)\)\)\)/);

  assert.match(lean, /def isActive \(ms : MachineState\) : Bool :=[\s\S]*State\.boot[\s\S]*State\.running[\s\S]*State\.draining/);
  assert.match(lean, /def safetyInvariant \(ms : MachineState\) : Prop :=[\s\S]*State\.running[\s\S]*State\.draining[\s\S]*State\.done/);
  assert.match(lean, /def livenessGoal \(ms : MachineState\) : Prop :=[\s\S]*State\.done[\s\S]*State\.failed[\s\S]*State\.cancelled/);

  assert.match(tla, /isActive == \(\(\(state = "boot"\) \\\/ \(state = "running"\)\) \\\/ \(state = "draining"\)\)/);
  assert.match(tla, /SafetyInv ==[\s\S]*state = "running"[\s\S]*state = "draining"[\s\S]*state = "done"/);
  assert.match(tla, /Liveness ==[\s\S]*<>\(\(\(\(state = "done"\) \\\/ \(state = "failed"\)\) \\\/ \(state = "cancelled"\)\)\)/);

  // Run Z3 on SMT-LIB2 if installed locally
  if (hasBin("z3")) {
    const dir = mkdtempSync(join(tmpdir(), "verin-v053-z3-"));
    try {
      const smtPath = join(dir, "multi_in.smt2");
      writeFileSync(smtPath, smt, "utf8");
      const out = execFileSync("z3", [smtPath], { encoding: "utf8" }).trim();
      assert.equal(out, "unsat", `Z3 expected 'unsat' on valid model, got: ${out}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

// ============================================================================
// 3. v0.5.2 / v0.5.3 language & runtime features
// ============================================================================

test("10. Contextual is/is not type guards, type_of(...), multiline view =, and zero-arg view refs in SMT-LIB2 / Lean 4 / TLA+", () => {
  const src = `
bitset Mask : u8 { a, b }

var level = 2
var threshold = 1
var armed = true

// Multiline zero-arg view referencing durable vars
view isHealthy: bool =
  level >= threshold &&
  armed

// Chained zero-arg view referencing another zero-arg view + multi-state in(...)
view canRelease: bool =
  isHealthy &&
  in(staging, released)

invariant !(in(released) && !isHealthy)
ensure !(in(released) && !canRelease)

fn checkAllGuards(): record {
  // Contextual 'is' as variable name and record key
  is = 10
  recWithIs = { is: "kept", v: is + 5 }
  m: Mask = Mask { a: true }

  return {
    isNullT: null is null,
    isNullF: 0 is null,
    isNotNullT: "x" is not null,
    isNotNullF: null is not null,
    isStr: "abc" is str,
    isString: "abc" is string,
    isNotStr: 42 is not str,
    isInt: 42 is int,
    isFloat: 3.5 is float,
    isNum: 42 is num,
    isNumber: 3.5 is number,
    isBool: true is bool,
    isNotBool: 1 is not bool,
    isList: [1, 2] is list,
    isRec: { k: 1 } is record,
    isNotRec: [1] is not record,
    bitsetIsNum: m is int,
    types: [
      type_of(null),
      type_of(true),
      type_of(7),
      type_of(2.5),
      type_of("hi"),
      type_of([1]),
      type_of({ a: 1 }),
      type_of(m),
      type("alias"),
    ],
    contextualIs: is,
    recIsKey: recWithIs.is,
    recIsVal: recWithIs.v,
  }
}

view guards(): record =
  checkAllGuards()

state draft {
  on promote when isHealthy -> staging
}

state staging {
  on release when canRelease -> released
}

final state released
`;

  const expectedGuards = {
    isNullT: true,
    isNullF: false,
    isNotNullT: true,
    isNotNullF: false,
    isStr: true,
    isString: true,
    isNotStr: true,
    isInt: true,
    isFloat: true,
    isNum: true,
    isNumber: true,
    isBool: true,
    isNotBool: true,
    isList: true,
    isRec: true,
    isNotRec: true,
    bitsetIsNum: true,
    types: ["null", "bool", "number", "number", "string", "list", "record", "number", "string"],
    contextualIs: 10,
    recIsKey: "kept",
    recIsVal: 15,
  };

  const gRes = runTriple(src, "guards");
  assert.deepEqual(gRes.safe, expectedGuards);
  assert.deepEqual(gRes.fast, expectedGuards);
  assert.deepEqual(gRes.llvm, expectedGuards);

  const evRes = runTripleEvents(src, ["promote", "release"], ["isHealthy", "canRelease"]);
  assert.deepEqual(evRes.safe, [true, true]);
  assert.deepEqual(evRes.fast, [true, true]);
  assert.deepEqual(evRes.llvm, [true, true]);

  // Formal verification & prover exports with chained zero-arg views in invariants/ensures
  const { wasm, checked } = compile(src, { mode: "safe" });
  const vr = verifyWasm(wasm, { maxDepth: 10, maxStates: 500 });
  assert.equal(vr.ok, true);
  assert.equal(vr.exhaustive, true);

  const smt = emitSmtLib(checked);
  const lean = emitLean4(checked, "ViewRefModel");
  const tla = emitTlaPlus(checked, "ViewRefModel");

  assertBalancedParens(smt, "ViewRefModel SMT");
  assert.match(smt, /\(define-fun isHealthy \(\) Bool \(and \(>= level threshold\) armed\)\)/);
  assert.match(smt, /\(define-fun canRelease \(\) Bool \(and isHealthy \(or \(= state staging\) \(= state released\)\)\)\)/);
  assert.match(smt, /\(define-fun safety \(\) Bool \(and \(not \(and \(= state released\) \(not isHealthy\)\)\) \(not \(and \(= state released\) \(not canRelease\)\)\)\)\)/);

  assert.match(lean, /def isHealthy \(ms : MachineState\) : Bool :=[\s\S]*ms\.ctx\.level >= ms\.ctx\.threshold/);
  assert.match(lean, /def canRelease \(ms : MachineState\) : Bool :=[\s\S]*\(isHealthy ms\)/);
  assert.match(lean, /def safetyInvariant \(ms : MachineState\) : Prop :=[\s\S]*isHealthy ms = true[\s\S]*canRelease ms = true/);

  assert.match(tla, /isHealthy == \(\(level >= threshold\) \/\\ armed\)/);
  assert.match(tla, /canRelease == \(isHealthy \/\\ \(\(state = "staging"\) \\\/ \(state = "released"\)\)\)/);
  assert.match(tla, /SafetyInv ==[\s\S]*~\(isHealthy\)[\s\S]*~\(canRelease\)/);

  if (hasBin("z3")) {
    const dir = mkdtempSync(join(tmpdir(), "verin-v053-z3view-"));
    try {
      const smtPath = join(dir, "view_ref.smt2");
      writeFileSync(smtPath, smt, "utf8");
      const out = execFileSync("z3", [smtPath], { encoding: "utf8" }).trim();
      assert.equal(out, "unsat", `Z3 expected 'unsat', got: ${out}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("11. verin_machine_start initial-state transition draining in LLVM Native (multi-hop + conditional) & Safe WASM parity", () => {
  if (!detectLlvmToolchain().available) return;

  const chainSrc = `
var trace = ""
var readyVal = 0

state boot {
  entry {
    trace = trace + "boot-in;"
    -> init
  }
  exit {
    trace = trace + "boot-out;"
  }
}

state init {
  entry {
    trace = trace + "init-in;"
    readyVal = 42
    -> ready
  }
  exit {
    trace = trace + "init-out;"
  }
}

state ready {
  entry {
    trace = trace + "ready-in;"
  }
  on bump { readyVal += 1 }
}

view info(): record = {
  trace: trace,
  readyVal: readyVal,
  isReady: in(ready),
  isBoot: in(boot),
}
`;

  const expectedInit = {
    trace: "boot-in;boot-out;init-in;init-out;ready-in;",
    readyVal: 42,
    isReady: true,
    isBoot: false,
  };

  // Safe WASM drains the full initial-state chain
  const safeRes = compile(chainSrc, { mode: "safe" });
  const safeM = createLiveMachine(safeRes.wasm, {}, { fuelLimit: 5_000_000 });
  assert.deepEqual(safeM.view("info"), expectedInit);
  safeM.step({ name: "bump" });
  assert.equal(safeM.view("info").readyVal, 43);

  // NOTE (v0.5.3 known bug):
  // Fast i64 WASM (`src/wasm-rt-emit.ts` DEF_START / `verin_machine_start`) currently only calls
  // `DEF_INIT` + `DEF_ENTER(initialStateId)` without a pending-transition drain loop, so it stops
  // in `boot` instead of draining `boot -> init -> ready`. LLVM Native & Safe WASM drain properly.

  const dir = mkdtempSync(join(tmpdir(), "verin-v053-drain-"));
  try {
    const fastRes = compile(chainSrc, { mode: "fast" });

    // 11a. Standard CLI native binary: drains before evaluating `--view info` and before handling `--event bump`
    const cliExe = join(dir, "drain_cli");
    buildNativeBinary(fastRes.checked, { mode: "fast", kind: "exe", outPath: cliExe, lto: "thin" });
    const cliOut = execFileSync(cliExe, ["--view", "info", "--event", "bump", "--view", "info"], {
      encoding: "utf8",
    }).trim().split("\n");
    assert.deepEqual(JSON.parse(cliOut[0]), expectedInit);
    assert.deepEqual(JSON.parse(cliOut[1]), { ...expectedInit, readyVal: 43 });

    // 11b. Direct C driver calling `verin_machine_start(m)` verifies `state_id` settled in `ready`
    const readyStateId = fastRes.checked.stateIds.get("ready");
    assert.ok(typeof readyStateId === "number");
    const driverExe = join(dir, "drain_driver");
    const driver = `
#include <stdio.h>
#include "machine.h"
int main(void) {
  VerinMachine* m = verin_machine_new(100000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  printf("%d,%d\\n", h->state_id, h->pending_target_id);
  verin_machine_free(m);
  return 0;
}
`;
    buildNativeBinary(fastRes.checked, {
      mode: "fast",
      kind: "exe",
      outPath: driverExe,
      lto: "thin",
      driverCSource: driver,
    });
    const drvOut = execFileSync(driverExe, [], { encoding: "utf8" }).trim();
    assert.equal(drvOut, `${readyStateId},-1`);

    // 11c. Conditional initial-state transition drain (`boot` -> `fast_path`)
    const condSrc = `
var fastMode = true
var picked = "none"
state boot {
  entry {
    if fastMode { -> fast_path } else { -> slow_path }
  }
}
state fast_path {
  entry { picked = "fast" }
  on done -> finished
}
state slow_path {
  entry { picked = "slow" }
  on done -> finished
}
final state finished
view result(): record = { picked: picked, inFast: in(fast_path) }
`;
    const condSafe = compile(condSrc, { mode: "safe" });
    assert.deepEqual(createLiveMachine(condSafe.wasm).view("result"), { picked: "fast", inFast: true });

    const condFast = compile(condSrc, { mode: "fast" });
    const condExe = join(dir, "cond_drain");
    buildNativeBinary(condFast.checked, { mode: "fast", kind: "exe", outPath: condExe, lto: "thin" });
    const condOut = execFileSync(condExe, ["--view", "result"], { encoding: "utf8" }).trim();
    assert.deepEqual(JSON.parse(condOut), { picked: "fast", inFast: true });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("12. Capability-gated native builds (--allow-cap default-deny vs selective os / os,fs / os,net, nm -u audit, and --app CLI mode)", () => {
  if (!detectLlvmToolchain().available) return;

  const dir = mkdtempSync(join(tmpdir(), "verin-v053-caps-"));
  const cliPath = resolve(ROOT, "src/cli.ts");
  const hasNm = hasBin("nm");

  const assertNoSym = (syms: string, forbidden: string[], label: string) => {
    for (const sym of forbidden) {
      assert.equal(
        new RegExp(`\\b${sym}(@|$)`, "m").test(syms),
        false,
        `${label}: ELF unexpectedly links forbidden symbol '${sym}'`,
      );
    }
  };

  try {
    // 12a. `use os` only app (tests CLI --allow-cap default-deny, selective --allow-cap os, --app exit code & args)
    const osOnlyFile = join(dir, "os_only.verin");
    writeFileSync(
      osOnlyFile,
      `
use os
state main {
  entry {
    args = os.args()
    os.stdout("arg0=" + args[0] + ";env=" + os.env("VERIN_V053_CAP"))
    return 9
  }
}
`,
      "utf8",
    );

    // Default-deny via CLI without --allow-cap must fail!
    assert.throws(
      () =>
        execFileSync(process.execPath, [cliPath, "compile", osOnlyFile, "--target", "native", "--app", "-o", join(dir, "deny_os")], {
          encoding: "utf8",
          stdio: "pipe",
        }),
      /Capability policy denied/,
    );

    // Granting ONLY `--allow-cap os` via CLI succeeds!
    const osBin = join(dir, "os_app");
    execFileSync(
      process.execPath,
      [cliPath, "compile", osOnlyFile, "--target", "native", "--app", "--allow-cap", "os", "--lto", "thin", "-o", osBin],
      { encoding: "utf8", stdio: "pipe" },
    );

    if (hasNm) {
      const osSyms = execFileSync("nm", ["-u", osBin], { encoding: "utf8" });
      assertNoSym(osSyms, ["socket", "connect", "listen", "accept", "bind", "mkdir", "chmod", "fork", "execvp"], "os-only");
    }

    let osExit = 0;
    let osOut = "";
    try {
      osOut = execFileSync(osBin, ["hello-arg"], {
        encoding: "utf8",
        env: { ...process.env, VERIN_V053_CAP: "granted" },
      });
    } catch (e: any) {
      osExit = e.status;
      osOut = String(e.stdout ?? "");
    }
    assert.equal(osExit, 9);
    assert.equal(osOut, "arg0=hello-arg;env=granted");

    // 12b. `use os, fs` app: denied with `--allow-cap os`, allowed with `--allow-cap os,fs`, excludes net/proc symbols
    const osFsFile = join(dir, "os_fs.verin");
    writeFileSync(
      osFsFile,
      `
use os, fs
state main {
  entry {
    args = os.args()
    fs.write(args[0], "cap-fs-ok", 384)
    rd = fs.read(args[0])
    os.stdout(rd.text)
    return 0
  }
}
`,
      "utf8",
    );

    assert.throws(
      () =>
        execFileSync(
          process.execPath,
          [cliPath, "compile", osFsFile, "--target", "native", "--app", "--allow-cap", "os", "-o", join(dir, "deny_fs")],
          { encoding: "utf8", stdio: "pipe" },
        ),
      /Capability policy denied.*fs/,
    );

    const osFsBin = join(dir, "osfs_app");
    execFileSync(
      process.execPath,
      [cliPath, "compile", osFsFile, "--target", "native", "--app", "--allow-cap", "os,fs", "--lto", "thin", "-o", osFsBin],
      { encoding: "utf8", stdio: "pipe" },
    );
    if (hasNm) {
      const fsSyms = execFileSync("nm", ["-u", osFsBin], { encoding: "utf8" });
      assertNoSym(fsSyms, ["socket", "connect", "listen", "accept", "bind", "fork", "execvp"], "os+fs");
    }
    const targetFile = join(dir, "written.txt");
    const fsOut = execFileSync(osFsBin, [targetFile], { encoding: "utf8" });
    assert.equal(fsOut, "cap-fs-ok");
    assert.equal(readFileSync(targetFile, "utf8"), "cap-fs-ok");

    // 12c. `use os, net` app: denied with `--allow-cap os,fs`, allowed with `--allow-cap os,net`, excludes fs/proc symbols
    const osNetFile = join(dir, "os_net.verin");
    writeFileSync(
      osNetFile,
      `
use os, net
state main {
  entry {
    lfd = net.listen("127.0.0.1", 0)
    p = net.port(lfd)
    net.close(lfd)
    os.stdout(str(p))
    return 0
  }
}
`,
      "utf8",
    );

    assert.throws(
      () =>
        execFileSync(
          process.execPath,
          [cliPath, "compile", osNetFile, "--target", "native", "--app", "--allow-cap", "os,fs", "-o", join(dir, "deny_net")],
          { encoding: "utf8", stdio: "pipe" },
        ),
      /Capability policy denied.*net/,
    );

    const osNetBin = join(dir, "osnet_app");
    execFileSync(
      process.execPath,
      [cliPath, "compile", osNetFile, "--target", "native", "--app", "--allow-cap", "os,net", "--lto", "thin", "-o", osNetBin],
      { encoding: "utf8", stdio: "pipe" },
    );

    if (hasNm) {
      const netSyms = execFileSync("nm", ["-u", osNetBin], { encoding: "utf8" });
      assertNoSym(netSyms, ["mkdir", "chmod", "fork", "execvp"], "os+net");
      assert.match(netSyms, /\bsocket(@|$)/m, "os+net ELF should link socket");
      assert.match(netSyms, /\blisten(@|$)/m, "os+net ELF should link listen");
    }

    const boundPortStr = execFileSync(osNetBin, [], { encoding: "utf8" }).trim();
    const boundPort = Number(boundPortStr);
    assert.ok(Number.isInteger(boundPort) && boundPort > 0, `expected valid ephemeral port > 0, got '${boundPortStr}'`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
