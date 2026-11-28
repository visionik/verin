import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  compile,
  emitLean4,
  emitSmtLib,
  emitTlaPlus,
  verifyWasm,
} from "../src/index.ts";

test("1. exhaustive BFS model checker verifies safety (invariant + ensure) and liveness (eventually) on examples/11-verified-deploy.verin", () => {
  const src = readFileSync(new URL("../examples/11-verified-deploy.verin", import.meta.url), "utf8");
  const { wasm } = compile(src);

  const res = verifyWasm(wasm, { maxDepth: 15, maxStates: 500 });
  assert.equal(res.ok, true, JSON.stringify(res, null, 2));
  assert.equal(res.exhaustive, true);
  assert.ok(res.statesExplored >= 8);
  assert.ok(res.terminalStates.includes("done"));
  assert.ok(res.terminalStates.includes("aborted"));
  assert.ok(res.terminalStates.includes("timedOut"));
});

test("2. model checker finds the shortest counterexample when an invariant or ensure is violated", () => {
  const buggy = `
    var approved = false
    invariant !(inState(deploying) && !approved)

    state review {
      on approve    { approved = true } -> deploying
      on backdoor                       -> deploying
    }
    state deploying {
      on shipped -> done
    }
    final state done
  `;

  const { wasm } = compile(buggy);
  const res = verifyWasm(wasm);
  assert.equal(res.ok, false);
  assert.equal(res.violation?.kind, "safety");
  assert.equal(res.violation?.counterexample.length, 1);
  assert.equal(res.violation?.counterexample[0].event, "backdoor");

  // Also catches `ensure` bound violation!
  const badEnsure = `
    var retries = 0
    ensure retries <= 2

    state loop {
      on retry { retries += 1 } -> loop
      on stop                   -> done
    }
    final state done
  `;
  const r2 = verifyWasm(compile(badEnsure).wasm);
  assert.equal(r2.ok, false);
  assert.equal(r2.violation?.kind, "safety");
  assert.equal(r2.violation?.counterexample.length, 3); // 3 retries hits retries=3 > 2!
});

test("3. model checker catches livelock cycles and violating terminal states via `eventually`", () => {
  // Unbounded retry cycle violates `eventually inState(done)`!
  const livelock = `
    eventually inState(done)

    state testing {
      on ok   -> done
      on fail -> retrying
    }
    state retrying {
      after 5s -> testing
    }
    final state done
  `;
  const r1 = verifyWasm(compile(livelock).wasm);
  assert.equal(r1.ok, false);
  assert.equal(r1.violation?.kind, "liveness_cycle");
  assert.ok((r1.violation?.counterexample.length ?? 0) >= 2);

  // Terminal state not included in `eventually` goal!
  const badTerminal = `
    eventually inState(done)

    state start {
      on ok   -> done
      on fail -> crashed
    }
    final state done
    final state crashed
  `;
  const r2 = verifyWasm(compile(badTerminal).wasm);
  assert.equal(r2.ok, false);
  assert.equal(r2.violation?.kind, "liveness_terminal");
  assert.equal(r2.violation?.counterexample[0].to, "crashed");
});

test("4. Lean 4, TLA+, and Z3 SMT-LIB2 emitters generate complete 1:1 formal models from the same .st source", () => {
  const src = readFileSync(new URL("../examples/11-verified-deploy.verin", import.meta.url), "utf8");
  const { checked } = compile(src);

  const lean = emitLean4(checked, "VerifiedDeploy");
  assert.ok(lean.includes("namespace VerifiedDeploy"));
  assert.ok(lean.includes("inductive State where"));
  assert.ok(lean.includes("| deploying"));
  assert.ok(lean.includes("inductive Event where"));
  assert.ok(lean.includes("| approve"));
  assert.ok(lean.includes("structure Context where"));
  assert.ok(lean.includes("def step (ms : MachineState) (ev : Event) : MachineState :="));
  assert.ok(lean.includes("def safetyInvariant (ms : MachineState) : Prop :="));
  assert.ok(lean.includes("def livenessGoal (ms : MachineState) : Prop :="));
  assert.ok(lean.includes("theorem step_preserves_invariant"));

  const tla = emitTlaPlus(checked, "VerifiedDeploy");
  assert.ok(tla.includes("---- MODULE VerifiedDeploy ----"));
  assert.ok(tla.includes("VARIABLES state, attempts, approved"));
  assert.ok(tla.includes("SafetyInv =="));
  assert.ok(tla.includes("Liveness =="));
  assert.ok(tla.includes("<>("));
  assert.ok(tla.includes("Spec == Init /\\ [][Next]_vars"));

  const smt = emitSmtLib(checked);
  assert.ok(smt.includes("(declare-datatypes ((State 0))"));
  assert.ok(smt.includes("(define-fun init () Bool"));
  assert.ok(smt.includes("(define-fun safety () Bool"));
  assert.ok(smt.includes("(check-sat)"));
});
