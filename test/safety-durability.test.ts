import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compile, initMachine, migrateMachine, stepMachine, verifyJournal } from "../src/index.ts";

test("1. transact commits state & FS on success, and rolls back BOTH durable state & filesystem on failure / `?`", () => {
  const dir = mkdtempSync(join(tmpdir(), "statescript-tx-"));
  try {
    writeFileSync(join(dir, "config.txt"), "v1-original", "utf8");

    const src = `
use fs, pty

var balance = 100

// 1a. Failing transaction via '?' rolls back balance AND restores config.txt AND deletes created temp file!
txFail = transact {
  balance -= 40
  fs.write("config.txt", "v2-dirty")
  fs.write("temp.txt", "should-be-deleted")
  unwind pty.write("saga:undo-payment;")
  defer pty.write("cleanup:always;")
  fs.edit("config.txt", "NON_EXISTENT_PATTERN", "x")?
  // Unreached unwind/errdefer after failure MUST NOT run:
  errdefer pty.write("UNREACHED;")
  "never"
}

// 1b. Succeeding transaction commits state & FS and runs defer (but NOT unwind/errdefer)
txOk = transact {
  balance -= 25
  fs.write("config.txt", "v2-committed")
  unwind pty.write("SHOULD_NOT_RUN;")
  errdefer pty.write("SHOULD_NOT_RUN_ALIAS;")
  defer pty.write("ok:cleanup;")
  "done-ok"
}

return { txFail: txFail, txOk: txOk, balance: balance }
`;

    const { wasm } = compile(src);
    const res = initMachine(wasm, {}, { cwd: dir, allow: ["fs", "pty"] });
    const out = res.output as any;

    assert.equal(out.txFail.ok, false);
    assert.equal(out.txFail.rolledBack, true);
    assert.equal(out.txOk.ok, true);
    assert.equal(out.txOk.committed, true);
    assert.equal(out.txOk.value, "done-ok");
    // Balance was 100 -> -40 rolled back to 100 -> -25 committed = 75!
    assert.equal(out.balance, 75);
    // Temp file created inside rolled-back tx was deleted!
    assert.equal(existsSync(join(dir, "temp.txt")), false);
    // Final committed config.txt has v2-committed!
    assert.equal(readFileSync(join(dir, "config.txt"), "utf8"), "v2-committed");
    // LIFO defer order: cleanup:always ran BEFORE saga:undo-payment, and UNREACHED / SHOULD_NOT_RUN never ran!
    assert.equal(res.ptyOutput, "cleanup:always;saga:undo-payment;ok:cleanup;");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("2. sandbox discards mutations by default unless `commit` is explicitly executed", () => {
  const dir = mkdtempSync(join(tmpdir(), "statescript-sb-"));
  try {
    writeFileSync(join(dir, "data.txt"), "baseline", "utf8");

    const src = `
use fs

var count = 1

r1 = sandbox {
  count = 999
  fs.write("data.txt", "discarded")
  "dry-run"
}

afterDiscard = { count: count, text: fs.read("data.txt").text }

r2 = sandbox {
  count = 42
  fs.write("data.txt", "kept")
  commit
  "committed"
}

return {
  r1: r1,
  afterDiscard: afterDiscard,
  r2: r2,
  finalCount: count,
  finalText: fs.read("data.txt").text,
}
`;

    const { wasm } = compile(src);
    const res = initMachine(wasm, {}, { cwd: dir, allow: ["fs"] });
    const out = res.output as any;
    assert.equal(out.r1.rolledBack, true);
    assert.deepEqual(out.afterDiscard, { count: 1, text: "baseline" });
    assert.equal(out.r2.committed, true);
    assert.equal(out.finalCount, 42);
    assert.equal(out.finalText, "kept");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("3. `under budget(fuel:, calls:)` enforces monotonic host resource budgets", () => {
  const src = `
use pty

ok = under budget(fuel: 500, calls: 5) {
  pty.write("a")
  pty.write("b")
  "within-ok"
}

// Tight call budget exceeded
over = under budget(calls: 1) {
  pty.write("1")
  pty.write("2")
}

return { ok: ok, over: over }
`;

  const { wasm } = compile(src);
  assert.throws(
    () => initMachine(wasm, {}, { allow: ["pty"] }),
    /Call budget exceeded/,
  );

  // Also test fuel budget exhaustion inside `under budget(...)`
  const fuelSrc = `
under budget(fuel: 15) {
  sum = 0
  for i in 0..100 {
    sum += i
  }
}
return "done"
`;
  assert.throws(
    () => initMachine(compile(fuelSrc).wasm),
    /Fuel budget exceeded/,
  );
});

test("4. `migrate from v1 { ... }` live-upgrades a paused durable snapshot into v2 with hash-chained journal", () => {
  const v1Src = `
version v1
var retries = 2

state waiting {
  on resume -> done
}
final state done
`;

  const v2Src = `
version v2
var retries = 0
var maxRetries = 5

invariant retries <= maxRetries

migrate from v1 {
  maxRetries = 10
  retries += 1
  -> ready
}

state ready {
  on finish -> done
}
final state done
`;

  const { wasm: wasmV1 } = compile(v1Src);
  const { wasm: wasmV2 } = compile(v2Src);

  // Start on v1, pause in `waiting`
  const s1 = initMachine(wasmV1);
  assert.equal(s1.snapshot.version, "v1");
  assert.equal(s1.snapshot.state, "waiting");
  assert.equal(s1.snapshot.rootVars.retries, 2);

  // Hot-upgrade paused snapshot from v1 -> v2!
  const migrated = migrateMachine(wasmV2, s1.snapshot);
  assert.equal(migrated.snapshot.version, "v2");
  assert.equal(migrated.snapshot.state, "ready");
  assert.equal(migrated.snapshot.rootVars.retries, 3);
  assert.equal(migrated.snapshot.rootVars.maxRetries, 10);
  assert.equal(verifyJournal(migrated.snapshot.journal).ok, true);

  // Resume execution on v2 seamlessly!
  const finished = stepMachine(wasmV2, migrated.snapshot, { name: "finish" });
  assert.equal(finished.done, true);
  assert.equal(finished.snapshot.state, "done");
  assert.equal(verifyJournal(finished.snapshot.journal).ok, true);
});
