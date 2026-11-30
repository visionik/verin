import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { compile, verifyWasm, formatVerifyExplanation } from "../src/index.ts";

interface BugCase {
  name: string;
  event: string;
  legacyArgs: unknown[];
  source: string;
}

const BUG_CASES: BugCase[] = [
  {
    name: "overdraft_exploit",
    event: "withdraw",
    legacyArgs: ["v1"],
    source: `
machine Vault {
  var balance = 100
  invariant balance >= 0
  state open {
    on withdraw(amt: int) when amt > 0 {
      balance = balance - amt
    } -> open
  }
}`,
  },
  {
    name: "negative_deposit_exploit",
    event: "deposit",
    legacyArgs: ["v1"],
    source: `
machine Ledger {
  var balance = 0
  invariant balance >= 0
  state open {
    on deposit(amt: int) when amt <= 1000 {
      balance = balance + amt
    } -> open
  }
}`,
  },
  {
    name: "boolean_admin_bypass",
    event: "access",
    legacyArgs: ["v1"],
    source: `
machine Gate {
  var leaked = false
  invariant !leaked
  state locked {
    on access(isAdmin: bool) when isAdmin == true {
      leaked = true
    } -> locked
  }
}`,
  },
  {
    name: "multi_arg_transfer_overdraft",
    event: "transfer",
    legacyArgs: ["v1", "v2"],
    source: `
machine Bank {
  var balance = 50
  invariant balance >= 0
  state ready {
    on transfer(amt: int, fee: int) when amt > 0 && fee >= 0 {
      balance = balance - amt - fee
    } -> ready
  }
}`,
  },
  {
    name: "zero_quantity_invariant_break",
    event: "setQty",
    legacyArgs: ["v1"],
    source: `
machine Cart {
  var items = 1
  invariant items > 0
  state active {
    on setQty(q: int) when q >= 0 {
      items = q
    } -> active
  }
}`,
  },
  {
    name: "mixed_str_int_bool_escalation",
    event: "escalate",
    legacyArgs: ["v1", "v2", "v3"],
    source: `
machine Auth {
  var breached = false
  invariant !breached
  state idle {
    on escalate(who: str, level: int, override: bool) when level > 10 && override == true {
      breached = true
    } -> idle
  }
}`,
  },
];

test("typed symbolic event domains catch 6/6 real safety bugs missed by legacy untyped domains", () => {
  let legacyCaught = 0;
  let typedCaught = 0;

  for (const bc of BUG_CASES) {
    const { wasm } = compile(bc.source);
    const legacy = verifyWasm(wasm, {
      eventDomains: { [bc.event]: [bc.legacyArgs] },
    });
    const typed = verifyWasm(wasm);

    if (!legacy.ok) legacyCaught++;
    if (!typed.ok) typedCaught++;

    assert.equal(
      typed.ok,
      false,
      `Expected typed domain to catch bug '${bc.name}', got ok=true (states=${typed.statesExplored})`,
    );
    assert.equal(typed.violation?.kind, "safety");
    assert.ok(
      (typed.violation?.counterexample.length ?? 0) >= 1,
      `Expected non-empty counterexample for '${bc.name}'`,
    );
  }

  assert.equal(legacyCaught, 0, `Expected legacy string-only domain to miss typed bugs (caught ${legacyCaught})`);
  assert.equal(typedCaught, BUG_CASES.length, `Expected typed domains to catch all ${BUG_CASES.length} bugs`);
});

test("typed symbolic event domains produce zero false positives on properly guarded machines", () => {
  const safeEscrow = `
machine SafeEscrow {
  var balance = 100
  invariant balance >= 0
  eventually inState(settled)
  state open {
    on withdraw(amt: int) when amt > 0 && amt <= balance {
      balance = balance - amt
    } -> settled
    on cancel -> settled
  }
  final state settled {}
}`;
  const r1 = verifyWasm(compile(safeEscrow).wasm);
  assert.equal(r1.ok, true, `SafeEscrow should verify cleanly: ${JSON.stringify(r1)}`);
  assert.equal(r1.exhaustive, true);

  const safeApproval = `
machine SafeApproval {
  eventually inState(approved) || inState(rejected)
  state pending {
    on decide(ok: bool) when ok == true -> approved
    on decide(ok: bool) when ok == false -> rejected
  }
  final state approved {}
  final state rejected {}
}`;
  const r2 = verifyWasm(compile(safeApproval).wasm);
  assert.equal(r2.ok, true, `SafeApproval should verify cleanly: ${JSON.stringify(r2)}`);
  assert.equal(r2.exhaustive, true);
  assert.deepEqual(r2.terminalStates.sort(), ["approved", "rejected"]);
});

test("formatVerifyExplanation and `verin verify --explain` produce actionable counterexamples", () => {
  const dir = mkdtempSync(join(tmpdir(), "verin-verify-explain-"));
  try {
    const buggyPath = join(dir, "buggy.verin");
    writeFileSync(buggyPath, BUG_CASES[0].source, "utf8");

    const { wasm } = compile(BUG_CASES[0].source);
    const failRes = verifyWasm(wasm);
    const explained = formatVerifyExplanation(failRes);
    assert.match(explained, /FAILED: SAFETY INVARIANT VIOLATION/);
    assert.match(explained, /Counterexample trace:/);
    assert.match(explained, /withdraw\(1000\)/);
    assert.match(explained, /Repair hint:/);

    // CLI --explain exits non-zero on violation and prints readable explanation
    let cliOut = "";
    let exitCode = 0;
    try {
      execFileSync(process.execPath, ["src/cli.ts", "verify", buggyPath, "--explain"], {
        cwd: process.cwd(),
        encoding: "utf8",
      });
    } catch (err: any) {
      exitCode = err.status ?? 1;
      cliOut = String(err.stdout ?? "");
    }
    assert.equal(exitCode, 1);
    assert.match(cliOut, /FAILED: SAFETY INVARIANT VIOLATION/);
    assert.match(cliOut, /withdraw\(1000\)/);

    // CLI --explain on passing machine exits 0 and prints VERIFIED summary
    const safePath = join(dir, "safe.verin");
    writeFileSync(
      safePath,
      `
machine SafeGate {
  eventually inState(approved) || inState(rejected)
  state pending {
    on decide(ok: bool) when ok == true -> approved
    on decide(ok: bool) when ok == false -> rejected
  }
  final state approved {}
  final state rejected {}
}`,
      "utf8",
    );
    const passOut = execFileSync(process.execPath, ["src/cli.ts", "verify", safePath, "--explain"], {
      cwd: process.cwd(),
      encoding: "utf8",
    });
    assert.match(passOut, /VERIFIED \(exhaustive\): 0 violations/);
    assert.match(passOut, /approved/);
    assert.match(passOut, /rejected/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("SCXML empty-queue bisimulation quotient halves state space while bitset-typed event domains catch real bugs", () => {
  // 1. Bisimulation quotient on examples/15-scxml-release-orchestrator.verin (previously 873 states -> 411!)
  const scxmlSrc = readFileSync(resolve(import.meta.dirname, "../examples/15-scxml-release-orchestrator.verin"), "utf8");
  const r1 = verifyWasm(compile(scxmlSrc).wasm, { maxStates: 2000, maxDepth: 20 });
  assert.equal(r1.ok, true);
  assert.equal(r1.exhaustive, true);
  assert.ok(r1.statesExplored < 500, `expected <500 states after SCXML quotient, got ${r1.statesExplored}`);

  // 2. Soundness check: bitset-typed event parameter probes [0, firstFlag, ALL] and catches an unguarded flag bug
  const buggyBitset = `
bitset Perms : u8 { read, write, admin }
var cur: Perms = Perms.NONE
invariant !cur.admin
state ready {
  on grant(p: Perms) { cur = p }
  on finish -> done
}
final state done
`;
  const r2 = verifyWasm(compile(buggyBitset).wasm);
  assert.equal(r2.ok, false, "expected bitset-typed event domain to catch admin flag violation");
  assert.equal(r2.violation?.kind, "safety");
});
