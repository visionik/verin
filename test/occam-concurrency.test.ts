import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "../src/parser.ts";
import { check } from "../src/checker.ts";
import { compile, createWasmRtMachine, buildNativeBinary, emitLlvm, emitTlaPlus, initMachine, stepMachine, FlowRunner, flowToMermaid } from "../src/index.ts";
import type { StepEvent } from "../src/host.ts";

function runSafeWasm(src: string, events: StepEvent[] = []): unknown {
  const safeRes = compile(src, { mode: "safe", runtime: "legacy" });
  let snap = initMachine(safeRes.wasm).snapshot;
  for (const ev of events) snap = stepMachine(safeRes.wasm, snap, ev).snapshot;
  return snap.output;
}

function runFastWasm(src: string, events: StepEvent[] = []): unknown {
  const fastRes = compile(src, { mode: "fast", runtime: "wasm-rt" });
  const fm = createWasmRtMachine(fastRes.wasm, { mode: "fast" });
  try {
    for (const ev of events) fm.step(ev);
    return fm.snapshot.output;
  } finally {
    (fm as any).destroy?.();
  }
}

function runNative(src: string): { output: unknown; ll: string } {
  const checked = check(parse(src));
  const errs = checked.diagnostics.filter((d) => d.severity === "error");
  assert.equal(errs.length, 0, errs.map((e) => e.message).join("; "));
  const ll = emitLlvm(checked, { mode: "fast", fuelMetering: "off" });
  const dir = mkdtempSync(join(tmpdir(), "verin-occam-"));
  try {
    const outBin = join(dir, "prog");
    const driver = `#include "machine.h"
#include <stdio.h>
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  VerinVal j = verin_json_encode(h, h->output);
  VerinStr* s = (VerinStr*)(uintptr_t)(j & VERIN_PTR_MASK);
  fwrite(s->ptr, 1, s->len, stdout);
  verin_machine_free(m);
  return 0;
}
`;
    buildNativeBinary(checked, {
      mode: "fast",
      kind: "exe",
      outPath: outBin,
      driverCSource: driver,
    });
    const stdout = execFileSync(outBin, [], { encoding: "utf8" }).trim();
    return { output: JSON.parse(stdout), ll };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("Issue #25: Occam-Inspired Concurrency", () => {
  it("runs `parallel for` with 3-engine parity and emits @verin_pool_par_for on Native", () => {
    const src = `
      fn saxpy(n: int): float {
        xs = f64[n]
        ys = f64[n]
        out = f64[n]
        for i in 0..n {
          xs[i] = i * 1.5
          ys[i] = i * 0.5 + 1.0
        }
        parallel for i in 0..n {
          out[i] = 2.0 * xs[i] + ys[i]
        }
        total = 0.0
        for i in 0..n {
          total += out[i]
        }
        return total
      }
      state Start {
        return saxpy(1024)
      }
    `;
    const safeOut = runSafeWasm(src);
    const fastOut = runFastWasm(src);
    const { output: nativeOut, ll } = runNative(src);
    assert.ok(ll.includes("@verin_pool_par_for"), "Native LLVM IR should invoke @verin_pool_par_for");
    assert.ok(ll.includes("@verin_par_for_thunk_"), "Native LLVM IR should emit chunk thunk");
    // Expected: sum_{i=0..1023} (3.5*i + 1) = 3.5 * 1023 * 1024 / 2 + 1024 = 1834240
    assert.equal(safeOut, 1834240);
    assert.equal(fastOut, 1834240);
    assert.equal(nativeOut, 1834240);
  });

  it("allows tiled and shifted disjoint writes in `parallel for`", () => {
    const src = `
      fn tiled(n: int): int {
        out = i32[n * 4]
        parallel for i in 0..n {
          out[i * 4 + 0] = i
          out[i * 4 + 1] = i + 1
          out[i * 4 + 2] = i + 2
          out[i * 4 + 3] = i + 3
        }
        s = 0
        for k in 0..(n * 4) {
          s += out[k]
        }
        return s
      }
      state Start {
        return tiled(128)
      }
    `;
    const safeOut = runSafeWasm(src);
    const fastOut = runFastWasm(src);
    const { output: nativeOut } = runNative(src);
    assert.equal(safeOut, fastOut);
    assert.equal(fastOut, nativeOut);
    assert.equal(safeOut, 33280);
  });

  it("rejects data races and illegal control flow in `parallel for` at compile time", () => {
    const cases: Array<{ name: string; src: string; expectSub: string }> = [
      {
        name: "outer scalar mutation",
        src: `
          fn bad(n: int): int {
            total = 0
            parallel for i in 0..n {
              total += i
            }
            return total
          }
          state S { return bad(10) }
        `,
        expectSub: "cannot mutate outer variable 'total'",
      },
      {
        name: "constant buffer index write",
        src: `
          fn bad(n: int): int {
            buf = i32[n]
            parallel for i in 0..n {
              buf[0] = i
            }
            return buf[0]
          }
          state S { return bad(10) }
        `,
        expectSub: "not provably disjoint by loop index 'i'",
      },
      {
        name: "conflicting write shifts on same buffer",
        src: `
          fn bad(n: int): int {
            buf = i32[n + 2]
            parallel for i in 0..n {
              buf[i] = i
              buf[i + 1] = i
            }
            return buf[0]
          }
          state S { return bad(10) }
        `,
        expectSub: "conflicting write index patterns",
      },
      {
        name: "break inside parallel for",
        src: `
          fn bad(n: int): int {
            buf = i32[n]
            parallel for i in 0..n {
              if i == 5 { break }
              buf[i] = i
            }
            return buf[0]
          }
          state S { return bad(10) }
        `,
        expectSub: "'break' is not allowed inside 'parallel for'",
      },
    ];
    for (const c of cases) {
      const checked = check(parse(c.src));
      const errs = checked.diagnostics.filter((d) => d.severity === "error");
      assert.ok(
        errs.some((e) => e.message.includes(c.expectSub)),
        `${c.name}: expected error containing "${c.expectSub}", got: ${errs.map((e) => e.message).join("; ")}`,
      );
    }
  });

  it("enforces deterministic top-to-bottom `priority { ... }` in runtime and TLA+", () => {
    const src = `
      var log = ""
      state Active {
        priority {
          on msg(level: int) when level >= 10 {
            log = "urgent"
            -> Done
          }
          on msg(level: int) when level >= 5 {
            log = "high"
            -> Done
          }
          on msg(level: int) {
            log = "normal"
            -> Done
          }
        }
      }
      final state Done {
        return log
      }
    `;
    const checked = check(parse(src));
    const errs = checked.diagnostics.filter((d) => d.severity === "error");
    assert.equal(errs.length, 0, errs.map((e) => e.message).join("; "));

    // Verify priorityOrder tags on parsed AST
    const active = checked.states.find((s) => s.name === "Active")!;
    assert.deepEqual(
      active.onHandlers.map((h) => h.priorityOrder),
      [0, 1, 2],
    );

    // Verify Safe WASM & Fast WASM select highest-priority matching arm
    assert.equal(runSafeWasm(src, [{ name: "msg", args: [12] }]), "urgent");
    assert.equal(runSafeWasm(src, [{ name: "msg", args: [7] }]), "high");
    assert.equal(runSafeWasm(src, [{ name: "msg", args: [1] }]), "normal");
    assert.equal(runFastWasm(src, [{ name: "msg", args: [12] }]), "urgent");
    assert.equal(runFastWasm(src, [{ name: "msg", args: [7] }]), "high");
    assert.equal(runFastWasm(src, [{ name: "msg", args: [1] }]), "normal");

    // Verify TLA+ emits strict PRI ALT negation of higher-priority guards
    const tla = emitTlaPlus(checked, "PrioritySpec");
    assert.ok(tla.includes("~("), "TLA+ should emit negated higher-priority guards for priority blocks");
  });

  it("marks dead local buffers for automatic zero-copy `emit` and preserves live/durable values", () => {
    const src = `
      var kept = 42
      state Run {
        on go() {
          deadBuf = [1, 2, 3]
          emit out(deadBuf)
          liveBuf = [4, 5, 6]
          emit out(liveBuf)
          x = liveBuf.len
          emit out(kept)
          -> Done(x)
        }
      }
      final state Done(n: int) {
        return n
      }
    `;
    const checked = check(parse(src));
    const errs = checked.diagnostics.filter((d) => d.severity === "error");
    assert.equal(errs.length, 0, errs.map((e) => e.message).join("; "));
    const runState = checked.states.find((s) => s.name === "Run")!;
    const emits = runState.onHandlers[0]!.action.filter((s) => s.kind === "emit");
    assert.equal(emits.length, 3);
    // deadBuf is dead after emit -> moved (index 0)
    assert.deepEqual(emits[0]!.moveArgIndices, [0]);
    // liveBuf is read afterward (`x = liveBuf.len`) -> NOT moved
    assert.equal(emits[1]!.moveArgIndices, undefined);
    // kept is a durable machine var -> NOT moved
    assert.equal(emits[2]!.moveArgIndices, undefined);
  });

  it("parses, validates, renders, and runs chained `A >> B >> C` flows with `place { ... }`", () => {
    const src = `
      use gpu

      machine StageA {
        state Ready {
          on start(v: int) {
            payload = v + 10
            emit out(payload)
            -> Done(payload)
          }
        }
        final state Done(v: int) { return v }
      }

      machine StageB {
        state Ready {
          on out(v: int) {
            doubled = v * 2
            emit out(doubled)
            -> Done(doubled)
          }
        }
        final state Done(v: int) { return v }
      }

      machine StageC {
        state Ready {
          on out(v: int) {
            -> Done(v + 1)
          }
        }
        final state Done(v: int) { return v }
      }

      flow Pipeline {
        A = StageA()
        B = StageB()
        C = StageC()
        A ==> B ==> C
        place {
          A -> cpu(0)
          B -> pool(4)
          C -> gpu(0)
        }
      }
    `;
    const prog = parse(src);
    const checked = check(prog);
    const errs = checked.diagnostics.filter((d) => d.severity === "error");
    assert.equal(errs.length, 0, errs.map((e) => e.message).join("; "));

    const mermaid = flowToMermaid(prog.flows[0]!);
    assert.ok(mermaid.includes("@cpu(0)"), `Mermaid missing @cpu(0): ${mermaid}`);
    assert.ok(mermaid.includes("@pool(4)"), `Mermaid missing @pool(4): ${mermaid}`);
    assert.ok(mermaid.includes("@gpu(0)"), `Mermaid missing @gpu(0): ${mermaid}`);

    const runner = new FlowRunner(prog, "Pipeline");
    runner.send("A", { name: "start", args: [5] });
    const summary = runner.summary();
    // (5 + 10) * 2 + 1 = 31
    assert.equal(summary.nodes.C.output, 31);
    assert.ok((summary.zeroCopyTransfers ?? 0) >= 2, "Expected zero-copy transfers along A >> B >> C");
    assert.deepEqual(summary.placements, {
      A: { target: "cpu", index: 0 },
      B: { target: "pool", index: 4 },
      C: { target: "gpu", index: 0 },
    });
  });

  it("rejects invalid `place` targets and `gpu(...)` without `use gpu`", () => {
    const src = `
      machine Worker {
        state Ready { on go() { -> Done } }
        final state Done { return 1 }
      }
      flow BadPlace {
        W = Worker()
        place {
          W -> gpu(0)
          Ghost -> pool(0)
        }
      }
    `;
    const checked = check(parse(src));
    const errs = checked.diagnostics.filter((d) => d.severity === "error");
    assert.ok(errs.some((e) => e.message.includes("requires capability 'use gpu'")));
    assert.ok(errs.some((e) => e.message.includes("Unknown flow node 'Ghost'")));
    assert.ok(errs.some((e) => e.message.includes("pool size must be >= 1")));
  });
});
