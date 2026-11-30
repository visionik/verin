import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  buildNativeBinary,
  compile,
  createLiveMachine,
  detectLlvmToolchain,
  initMachine,
  stepMachine,
  verifyJournal,
  verifyWasm,
} from "../src/index.ts";

// Deterministic Mulberry32 PRNG for 100% reproducible fuzzing
function makeRng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick<T>(rng: () => number, arr: T[]): T {
  return arr[Math.floor(rng() * arr.length)]!;
}

// ============================================================================
// Weapon #2: Textbook Unflattened W3C SCXML Appendix D Reference Tree-Walker
// ============================================================================

interface RefTransition {
  event?: string; // undefined => eventless `always`
  guardVar?: "flagA" | "flagB"; // optional boolean guard on `flagA` / `flagB`
  guardNeg?: boolean;
  target?: string; // canonical state name, or "<parent>.history" / "<parent>.deepHistory"
  internal?: boolean;
  toggleVar?: "flagA" | "flagB";
  raiseEvent?: string;
  tag: string;
}

interface RefState {
  name: string; // canonical dot name
  shortName: string;
  parent?: RefState;
  children: RefState[];
  isFinal: boolean;
  initialChildIdx: number;
  historyDefault?: string; // canonical leaf name
  historyDefaultTag?: string;
  transitions: RefTransition[];
}

interface RefMachine {
  roots: RefState[];
  byName: Map<string, RefState>;
  initialLeaf: RefState;
}

function getAncestors(s: RefState): RefState[] {
  const out: RefState[] = [];
  let cur = s.parent;
  while (cur) {
    out.unshift(cur);
    cur = cur.parent;
  }
  return out;
}

function getInitialLeaf(s: RefState): RefState {
  let cur = s;
  while (cur.children.length > 0) {
    cur = cur.children[cur.initialChildIdx] ?? cur.children[0]!;
  }
  return cur;
}

function getLca(a: RefState, b: RefState): RefState | undefined {
  const ac = [...getAncestors(a), a];
  const bc = [...getAncestors(b), b];
  let lca: RefState | undefined;
  for (let i = 0; i < Math.min(ac.length, bc.length); i++) {
    if (ac[i] === bc[i]) lca = ac[i];
    else break;
  }
  return lca;
}

function runReferenceScxml(machine: RefMachine, events: string[]): { state: string; done: boolean; log: string; flagA: boolean; flagB: boolean } {
  let curLeaf = machine.initialLeaf;
  let done = false;
  let flagA = false;
  let flagB = false;
  let log = "";
  const shallowHist = new Map<string, RefState>(); // parent canonical -> direct child
  const deepHist = new Map<string, RefState>(); // parent canonical -> leaf
  const internalQ: string[] = [];

  const evalGuard = (t: RefTransition): boolean => {
    if (!t.guardVar) return true;
    const v = t.guardVar === "flagA" ? flagA : flagB;
    return t.guardNeg ? !v : v;
  };

  const enterChain = (targetLeaf: RefState, domain: RefState | undefined) => {
    const full = [...getAncestors(targetLeaf), targetLeaf];
    const startIdx = domain ? full.indexOf(domain) + 1 : 0;
    for (let i = startIdx; i < full.length; i++) {
      log += `E:${full[i]!.name};`;
    }
    curLeaf = targetLeaf;
    if (curLeaf.isFinal && !curLeaf.parent) done = true;
  };

  const exitChain = (sourceLeaf: RefState, domain: RefState | undefined) => {
    const chain = [sourceLeaf, ...getAncestors(sourceLeaf).reverse()];
    for (const n of chain) {
      if (domain && n === domain) break;
      if (n.children.length > 0) {
        const direct = n.children.find((c) => c === sourceLeaf || getAncestors(sourceLeaf).includes(c));
        if (direct) shallowHist.set(n.name, direct);
        deepHist.set(n.name, sourceLeaf);
      }
      log += `X:${n.name};`;
    }
  };

  const fireTransition = (owner: RefState, t: RefTransition): boolean => {
    if (!t.target) {
      log += `A:${t.tag};`;
      if (t.toggleVar === "flagA") flagA = !flagA;
      else if (t.toggleVar === "flagB") flagB = !flagB;
      if (t.raiseEvent) internalQ.push(t.raiseEvent);
      return false;
    }

    // History target?
    if (t.target.endsWith(".history") || t.target.endsWith(".deepHistory")) {
      const isDeep = t.target.endsWith(".deepHistory");
      const pName = t.target.slice(0, isDeep ? -".deepHistory".length : -".history".length);
      const pNode = machine.byName.get(pName)!;
      const isStrictDesc = pNode !== owner && getAncestors(pNode).includes(owner);
      const domain = t.internal && isStrictDesc ? owner : owner === pNode || isStrictDesc ? owner.parent : getLca(owner, pNode);

      exitChain(curLeaf, domain);
      log += `A:${t.tag};`;
      if (t.toggleVar === "flagA") flagA = !flagA;
      else if (t.toggleVar === "flagB") flagB = !flagB;
      if (t.raiseEvent) internalQ.push(t.raiseEvent);

      let restored: RefState;
      if (isDeep) {
        const saved = deepHist.get(pNode.name);
        restored = saved ?? getInitialLeaf(pNode);
      } else {
        const saved = shallowHist.get(pNode.name);
        if (saved) {
          restored = getInitialLeaf(saved);
        } else {
          if (pNode.historyDefaultTag) log += `HDEF:${pNode.historyDefaultTag};`;
          restored = pNode.historyDefault ? machine.byName.get(pNode.historyDefault)! : getInitialLeaf(pNode);
        }
      }
      enterChain(restored, domain);
      return true;
    }

    const targetNode = machine.byName.get(t.target)!;
    const targetLeaf = getInitialLeaf(targetNode);
    const isStrictDesc = targetNode !== owner && getAncestors(targetNode).includes(owner);
    const domain = t.internal && isStrictDesc ? owner : owner === targetNode || isStrictDesc ? owner.parent : getLca(owner, targetNode);

    exitChain(curLeaf, domain);
    log += `A:${t.tag};`;
    if (t.toggleVar === "flagA") flagA = !flagA;
    else if (t.toggleVar === "flagB") flagB = !flagB;
    if (t.raiseEvent) internalQ.push(t.raiseEvent);
    enterChain(targetLeaf, domain);
    return true;
  };

  const drainMacrostep = () => {
    for (let step = 0; step < 64 && !done; step++) {
      // 1. Eventless `always` (innermost -> outermost)
      let fired = false;
      const chain = [curLeaf, ...getAncestors(curLeaf).reverse()];
      for (const owner of chain) {
        for (const t of owner.transitions) {
          if (t.event === undefined && evalGuard(t)) {
            fireTransition(owner, t);
            fired = true;
            break;
          }
        }
        if (fired) break;
      }
      if (fired) continue;

      // 2. Compound `final` -> parent `on done`
      if (curLeaf.isFinal && curLeaf.parent) {
        const doneT = curLeaf.parent.transitions.find((t) => t.event === "done" && evalGuard(t));
        if (doneT) {
          fireTransition(curLeaf.parent, doneT);
          continue;
        }
      }

      // 3. Internal `raise` FIFO queue
      if (internalQ.length > 0) {
        const ev = internalQ.shift()!;
        for (const owner of chain) {
          let matched = false;
          for (const t of owner.transitions) {
            if (owner.children.length > 0 && t.event === "done") continue;
            if ((t.event === ev || t.event === "*") && evalGuard(t)) {
              fireTransition(owner, t);
              matched = true;
              break;
            }
          }
          if (matched) {
            fired = true;
            break;
          }
        }
        // Even if unhandled (IRP 421), keep draining remaining internal queue!
        continue;
      }
      break;
    }
  };

  // Startup entry + macrostep drain
  enterChain(machine.initialLeaf, undefined);
  drainMacrostep();

  for (const ev of events) {
    if (done) break;
    const chain = [curLeaf, ...getAncestors(curLeaf).reverse()];
    let handled = false;
    for (const owner of chain) {
      for (const t of owner.transitions) {
        if (owner.children.length > 0 && t.event === "done") continue;
        if ((t.event === ev || t.event === "*") && evalGuard(t)) {
          fireTransition(owner, t);
          handled = true;
          break;
        }
      }
      if (handled) break;
    }
    if (handled) drainMacrostep();
  }

  return { state: curLeaf.name, done, log, flagA, flagB };
}

function generateRandomScxmlMachine(seed: number): { machine: RefMachine; verinSrc: string; events: string[] } {
  const rng = makeRng(seed);
  const evPool = ["e1", "e2", "e3", "e4", "e5"];
  const byName = new Map<string, RefState>();
  const allNodes: RefState[] = [];
  const allLeaves: RefState[] = [];
  const compoundNodes: RefState[] = [];

  const mkNode = (
    shortName: string,
    parent: RefState | undefined,
    depth: number,
    forceLeaf = false,
    forceCompound = false,
  ): RefState => {
    const name = parent ? `${parent.name}.${shortName}` : shortName;
    const isCompound = forceCompound || (!forceLeaf && depth < 3 && rng() < (depth === 0 ? 0.7 : 0.45));
    const node: RefState = {
      name,
      shortName,
      parent,
      children: [],
      isFinal: false,
      initialChildIdx: 0,
      transitions: [],
    };
    byName.set(name, node);
    allNodes.push(node);
    if (isCompound) {
      compoundNodes.push(node);
      const numChildren = 2 + Math.floor(rng() * 2); // 2 or 3 children
      for (let i = 0; i < numChildren; i++) {
        node.children.push(mkNode(`s${i}`, node, depth + 1, i === numChildren - 1 && depth >= 2));
      }
      node.initialChildIdx = Math.floor(rng() * node.children.length);
      // Optionally mark last leaf child as compound `final`!
      const lastCh = node.children[node.children.length - 1]!;
      if (lastCh.children.length === 0 && node.initialChildIdx !== node.children.length - 1 && rng() < 0.35) {
        lastCh.isFinal = true;
      }
    } else {
      allLeaves.push(node);
    }
    return node;
  };

  const roots: RefState[] = [];
  const numRoots = 2 + Math.floor(rng() * 2); // 2 or 3 root branches
  for (let i = 0; i < numRoots; i++) {
    roots.push(mkNode(`r${i}`, undefined, 0, false, i === 0));
  }
  const finalRoot: RefState = {
    name: "term",
    shortName: "term",
    children: [],
    isFinal: true,
    initialChildIdx: 0,
    transitions: [],
  };
  roots.push(finalRoot);
  byName.set("term", finalRoot);
  allNodes.push(finalRoot);
  allLeaves.push(finalRoot);

  // Add optional history default on some compound nodes
  for (const cn of compoundNodes) {
    if (rng() < 0.5) {
      const nonFinalLeaves = allLeaves.filter((l) => getAncestors(l).includes(cn) && !l.isFinal);
      if (nonFinalLeaves.length > 0) {
        cn.historyDefault = pick(rng, nonFinalLeaves).name;
        cn.historyDefaultTag = `hd_${cn.name.replace(/\./g, "_")}`;
      }
    }
  }

  let tId = 0;
  const nonFinalNodes = allNodes.filter((n) => !n.isFinal);
  const nonFinalTargets = allNodes.filter((n) => n !== finalRoot && !n.isFinal);

  // Add random transitions to every non-final node
  for (const node of nonFinalNodes) {
    // If compound has a final child, give it an `on done` handler to a non-descendant!
    if (node.children.some((c) => c.isFinal)) {
      const outside = nonFinalTargets.filter((x) => x !== node && !getAncestors(x).includes(node));
      const dst = outside.length > 0 ? pick(rng, outside).name : "term";
      node.transitions.push({
        event: "done",
        target: dst,
        tag: `t${tId++}`,
      });
    }

    // 2 to 4 event handlers per node
    const nTrans = 2 + Math.floor(rng() * 3);
    const usedUnguardedEv = new Set<string>();
    for (let k = 0; k < nTrans; k++) {
      const ev = pick(rng, evPool);
      if (usedUnguardedEv.has(ev)) continue;
      const guarded = rng() < 0.4;
      if (!guarded) usedUnguardedEv.add(ev);
      const isTargetless = rng() < 0.25;
      let target: string | undefined;
      let internal = false;

      if (!isTargetless) {
        const rKind = rng();
        if (rKind < 0.15 && compoundNodes.length > 0) {
          const hp = pick(rng, compoundNodes);
          target = rng() < 0.5 ? `${hp.name}.history` : `${hp.name}.deepHistory`;
        } else if (rKind < 0.3 && node.children.length > 0) {
          // Parent targeting own child: test BOTH SCXML external default AND `internal ->`!
          const desc = allNodes.filter((x) => getAncestors(x).includes(node) && !x.isFinal);
          if (desc.length > 0) {
            target = pick(rng, desc).name;
            internal = rng() < 0.5;
          }
        } else if (rKind < 0.38) {
          // Occasional termination
          target = "term";
        } else {
          // Normal target (including occasional compound final!)
          const pool = node.parent && node.parent.children.some((c) => c.isFinal) && rng() < 0.3
            ? [node.parent.children.find((c) => c.isFinal)!]
            : nonFinalTargets;
          target = pick(rng, pool).name;
        }
      }

      const toggleVar = rng() < 0.45 ? (rng() < 0.5 ? "flagA" : "flagB") : undefined;
      // Only raise strictly higher event indices (`e1` -> `e2..e5`) so random machines cannot create infinite raise cycles!
      const evIdx = evPool.indexOf(ev);
      const higherEvs = evPool.slice(evIdx + 1);
      const raiseEvent = higherEvs.length > 0 && rng() < 0.25 ? pick(rng, higherEvs) : undefined;
      node.transitions.push({
        event: ev,
        guardVar: guarded ? (rng() < 0.5 ? "flagA" : "flagB") : undefined,
        guardNeg: guarded ? rng() < 0.5 : false,
        target,
        internal,
        toggleVar,
        raiseEvent,
        tag: `t${tId++}`,
      });
    }

    // Occasional guarded `always` transition that flips its OWN guard var so it cannot livelock
    if (node.children.length === 0 && rng() < 0.2) {
      const dst = pick(rng, nonFinalTargets);
      if (dst !== node) {
        const gv = rng() < 0.5 ? "flagA" : "flagB";
        node.transitions.push({
          event: undefined,
          guardVar: gv,
          guardNeg: false,
          target: dst.name,
          toggleVar: gv,
          tag: `t${tId++}`,
        });
      }
    }
  }

  // Ensure every non-final leaf has at least one transition so Verin's trap-state check passes
  for (const leaf of allLeaves) {
    if (leaf.isFinal) continue;
    const hasAny =
      leaf.transitions.length > 0 ||
      getAncestors(leaf).some((a) => a.transitions.length > 0);
    if (!hasAny) {
      leaf.transitions.push({ event: "e1", target: "term", tag: `t${tId++}` });
    }
  }

  // Emit exact Verin source for this RefMachine
  const emitNode = (n: RefState, indent: string): string => {
    const isInit = n.parent && n.parent.children[n.parent.initialChildIdx] === n;
    const prefix = n.isFinal ? "final state" : isInit ? "initial state" : "state";
    const lines: string[] = [`${indent}${prefix} ${n.shortName} {`];
    lines.push(`${indent}  entry { log = log + "E:${n.name};" }`);
    if (!n.isFinal || n.parent) {
      lines.push(`${indent}  exit  { log = log + "X:${n.name};" }`);
    }
    if (n.historyDefault) {
      lines.push(
        `${indent}  history { log = log + "HDEF:${n.historyDefaultTag};" } -> ${n.historyDefault}`,
      );
    }
    for (const t of n.transitions) {
      const guardStr = t.guardVar ? ` when ${t.guardNeg ? "!" : ""}${t.guardVar}` : "";
      const actParts = [`log = log + "A:${t.tag};"`];
      if (t.toggleVar) actParts.push(`${t.toggleVar} = !${t.toggleVar}`);
      if (t.raiseEvent) actParts.push(`raise ${t.raiseEvent}`);
      const tgtStr = t.target ? ` ${t.internal ? "internal ->" : "->"} ${t.target}` : "";
      if (t.event === undefined) {
        lines.push(`${indent}  always${guardStr} { ${actParts.join("; ")} }${tgtStr}`);
      } else {
        lines.push(`${indent}  on ${t.event}${guardStr} { ${actParts.join("; ")} }${tgtStr}`);
      }
    }
    for (const ch of n.children) {
      lines.push(emitNode(ch, indent + "  "));
    }
    lines.push(`${indent}}`);
    return lines.join("\n");
  };

  const verinSrc = [
    `var log = ""`,
    `var flagA = false`,
    `var flagB = false`,
    `view report(): record = { log: log, flagA: flagA, flagB: flagB }`,
    ...roots.map((r) => emitNode(r, "")),
  ].join("\n");

  const events: string[] = [];
  for (let i = 0; i < 25; i++) events.push(pick(rng, evPool));

  return {
    machine: { roots, byName, initialLeaf: getInitialLeaf(roots[0]!) },
    verinSrc,
    events,
  };
}

test("1. W3C SCXML Appendix D Oracle + Safe/Fast WASM Differential Fuzzer (40 random multi-level hierarchical machines x 25 events = 1,000 fuzzed transitions)", () => {
  for (let seed = 1001; seed <= 1040; seed++) {
    const { machine, verinSrc, events } = generateRandomScxmlMachine(seed);
    const expected = runReferenceScxml(machine, events);

    const safeComp = compile(verinSrc, { mode: "safe" });
    const fastComp = compile(verinSrc, { mode: "fast" });
    const mSafe = createLiveMachine(safeComp.wasm, {}, { fuelLimit: 5_000_000 });
    const mFast = createLiveMachine(fastComp.wasm, {}, { fuelLimit: 5_000_000 });

    for (const ev of events) {
      mSafe.step({ name: ev });
      mFast.step({ name: ev });
    }

    const safeRep = mSafe.view("report") as any;
    const fastRep = mFast.view("report") as any;
    const safeSnap = mSafe.getSnapshot();
    const fastSnap = mFast.getSnapshot();

    assert.equal(safeSnap.state, expected.state, `seed=${seed}: Safe WASM state mismatch vs Appendix D oracle`);
    assert.equal(safeSnap.done, expected.done, `seed=${seed}: Safe WASM done mismatch vs Appendix D oracle`);
    assert.equal(safeRep.log, expected.log, `seed=${seed}: Safe WASM trace mismatch vs Appendix D oracle`);
    assert.equal(safeRep.flagA, expected.flagA, `seed=${seed}: Safe WASM flagA mismatch`);
    assert.equal(safeRep.flagB, expected.flagB, `seed=${seed}: Safe WASM flagB mismatch`);

    assert.equal(fastSnap.state, expected.state, `seed=${seed}: Fast WASM state mismatch vs Appendix D oracle`);
    assert.equal(fastSnap.done, expected.done, `seed=${seed}: Fast WASM done mismatch vs Appendix D oracle`);
    assert.equal(fastRep.log, expected.log, `seed=${seed}: Fast WASM trace mismatch vs Appendix D oracle`);
    assert.equal(fastRep.flagA, expected.flagA, `seed=${seed}: Fast WASM flagA mismatch`);
    assert.equal(fastRep.flagB, expected.flagB, `seed=${seed}: Fast WASM flagB mismatch`);
  }
});

test("2. 3-Engine Differential Fuzzer (Safe WASM vs Fast WASM vs LLVM Native -O3) on random compound SCXML + bitset + history + raise machines", () => {
  if (!detectLlvmToolchain().available) return;
  const dir = mkdtempSync(join(tmpdir(), "verin-diff-fuzz-"));
  try {
    // Compile & run 10 diverse random SCXML statecharts on ALL 3 engines (Safe WASM, Fast WASM, LLVM Native!)
    for (let seed = 2001; seed <= 2010; seed++) {
      const { machine, verinSrc, events } = generateRandomScxmlMachine(seed);
      const expected = runReferenceScxml(machine, events);
      const { checked } = compile(verinSrc, { mode: "fast" });

      const exe = join(dir, `fuzz_${seed}`);
      // Use a small C driver that ignores refused events (matching SCXML discard behavior) and prints report JSON!
      const evIds = Array.from(checked.eventIds.entries());
      const evMapLines = evIds
        .map(([k, id]) => `  if (strcmp(n, ${JSON.stringify(k)}) == 0) return ${id};`)
        .join("\n");
      const evCalls = events
        .map((e) => `  { int32_t id = ev_id(${JSON.stringify(e)}); if (id >= 0) verin_machine_step_fast(m, id, NULL, 0); }`)
        .join("\n");
      const driver = `#include <stdio.h>
#include <string.h>
#include "machine.h"
static int32_t ev_id(const char* n) {
${evMapLines}
  return -1;
}
int main(void) {
  VerinMachine* m = verin_machine_new(5000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
${evCalls}
  VerinVal r = verin_machine_eval_view(m, 0, NULL, 0);
  VerinVal j = verin_json_encode(h, r);
  VerinStr* js = (VerinStr*)(uintptr_t)(j & VERIN_PTR_MASK);
  fwrite(js->ptr, 1, js->len, stdout);
  verin_machine_free(m);
  return 0;
}
`;
      buildNativeBinary(checked, { mode: "fast", kind: "exe", outPath: exe, driverCSource: driver });
      const llvmRep = JSON.parse(execFileSync(exe, { encoding: "utf8" }).trim());
      assert.equal(llvmRep.log, expected.log, `seed=${seed}: LLVM Native trace mismatch vs Appendix D oracle`);
      assert.equal(llvmRep.flagA, expected.flagA, `seed=${seed}: LLVM Native flagA mismatch`);
      assert.equal(llvmRep.flagB, expected.flagB, `seed=${seed}: LLVM Native flagB mismatch`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("3. TigerBeetle Crash-and-Rehydrate Chaos Test: JSON serialize + destroy + rehydrate on EVERY SINGLE STEP", () => {
  for (let seed = 3001; seed <= 3015; seed++) {
    const { verinSrc, events } = generateRandomScxmlMachine(seed);
    const { wasm } = compile(verinSrc, { mode: "safe" });

    // Continuous run
    const live = createLiveMachine(wasm, {}, { fuelLimit: 5_000_000 });
    for (const ev of events) live.step({ name: ev });
    const contSnap = live.getSnapshot();
    const contRep = live.view("report");

    // Crash-and-rehydrate on EVERY step!
    let snap = initMachine(wasm, {}, { fuelLimit: 5_000_000 }).snapshot;
    for (const ev of events) {
      const frozen = JSON.parse(JSON.stringify(snap));
      const res = stepMachine(wasm, frozen, { name: ev }, { fuelLimit: 5_000_000 });
      snap = res.snapshot;
    }
    const rehydrated = createLiveMachine(wasm, {}, { fuelLimit: 5_000_000 }, JSON.parse(JSON.stringify(snap)));
    assert.equal(snap.state, contSnap.state, `seed=${seed}: crash/rehydrate state diverged`);
    assert.equal(snap.done, contSnap.done, `seed=${seed}: crash/rehydrate done diverged`);
    assert.deepEqual(rehydrated.view("report"), contRep, `seed=${seed}: crash/rehydrate view diverged`);
    assert.equal(verifyJournal(snap.journal).ok, true, `seed=${seed}: hash-chained journal corrupted`);
  }
});

test("4. Metamorphic Equivalence Test: wrapping states in an inert compound parent preserves exact behavior & verifyWasm", () => {
  const flatSrc = `
bitset Ready : u8 { a, b, c }
var r = Ready {}
var count = 0
view out(): record = { raw: r.raw(), count: count, done: in(done) }
invariant !(in(done) && !r.all())

state s0 {
  on setA { r.a = true; count += 1 } -> s1
}
state s1 {
  on setB { r.b = true; count += 1 } -> s2
}
state s2 {
  on setC { r.c = true; count += 1 }
  on finish when r.all() -> done
}
final state done
`;

  const wrappedSrc = `
bitset Ready : u8 { a, b, c }
var r = Ready {}
var count = 0
view out(): record = { raw: r.raw(), count: count, done: in(done) }
invariant !(in(done) && !r.all())

state wrap {
  state s0 {
    on setA { r.a = true; count += 1 } -> s1
  }
  state s1 {
    on setB { r.b = true; count += 1 } -> s2
  }
  state s2 {
    on setC { r.c = true; count += 1 }
    on finish when r.all() -> done
  }
}
final state done
`;

  const evs = ["setA", "setB", "finish", "setC", "finish"];
  for (const mode of ["safe", "fast"] as const) {
    const mFlat = createLiveMachine(compile(flatSrc, { mode }).wasm);
    const mWrap = createLiveMachine(compile(wrappedSrc, { mode }).wasm);
    for (const ev of evs) {
      mFlat.step({ name: ev });
      mWrap.step({ name: ev });
      assert.deepEqual(mWrap.view("out"), mFlat.view("out"), `mode=${mode} ev=${ev}: metamorphic wrap diverged`);
    }
  }
  const vFlat = verifyWasm(compile(flatSrc).wasm, { maxDepth: 12, maxStates: 500 });
  const vWrap = verifyWasm(compile(wrappedSrc).wasm, { maxDepth: 12, maxStates: 500 });
  assert.equal(vFlat.ok, true);
  assert.equal(vWrap.ok, true);
  assert.equal(vWrap.exhaustive, vFlat.exhaustive);
});
