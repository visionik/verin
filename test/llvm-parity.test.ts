import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildNativeBinary, compile, detectLlvmToolchain } from "../src/index.ts";

test("1. Phase 2 LLVM native parity: transact/sandbox rollback, postpone FIFO, SHA-256 journal, snapshot JSON, pipes, crypto/json/clock", (t) => {
  const tc = detectLlvmToolchain();
  if (!tc.available) {
    t.skip(`clang not installed — install with: ${tc.installHint}`);
    return;
  }

  const src = `
use crypto, clock, rand

version v1
var balance = 100
var log = ""

view pipes_check {
  nums = [1, 2, 3, 4, 5]
  doubled = nums |> map(. * 2)
  evens = nums |> where(. % 2 == 0)
  total = doubled |> sum
  has4 = nums |> any(. == 4)
  allPos = nums |> all(. > 0)
  firstBig = nums |> find(. > 3)
  decoded = json.decode("{\\"k\\":42}")
  digest = crypto.sha256("hello")
  eqOk = crypto.eq("abc", "abc")
  b64 = crypto.base64Encode("hi")
  nowMs = clock.now()
  return {
    total: total,
    evensLen: evens.len,
    has4: has4,
    allPos: allPos,
    firstBig: firstBig,
    decodedK: decoded.k,
    digestLen: digest.len,
    eqOk: eqOk,
    b64: b64,
    nowOk: nowMs > 0
  }
}

state locked {
  on deposit(n) { postpone }
  on unlock -> open
}

state open {
  on deposit(n) {
    balance += int(n)
  }
  on tx_rollback_test(n) {
    r = transact {
      balance += int(n)
      rollback "nope"
    }
    log = r.rolledBack ? r.error : "ok"
  }
  on tx_commit_test(n) {
    r = transact {
      balance += int(n)
      balance
    }
    log = r.committed ? "committed" : "failed"
  }
  on sandbox_discard(n) {
    r = sandbox {
      balance += int(n)
    }
    log = r.rolledBack ? "discarded" : "kept"
  }
  on finish -> done(balance)
}

final state done(out)
`;

  const dir = mkdtempSync(join(tmpdir(), "statescript-llvm-p2-"));
  try {
    const { checked } = compile(src);
    const exe = join(dir, "parity_p2");
    const driverC = `
#include <assert.h>
#include <stdio.h>
#include <string.h>
#include "machine.h"

int main(void) {
  /* Boot in safe mode (fast_mode = 0) so SHA-256 hash-chained journal is active! */
  VerinMachine* m = verin_machine_new(1000000, 0);
  VerinRtHeader* h = (VerinRtHeader*)m;
  verin_machine_start(m);

  /* 1. Pipes, JSON decode, SHA-256, timing-safe eq, base64, clock */
  VerinVal pv = verin_machine_eval_view(m, VERIN_VIEW_PIPES_CHECK, NULL, 0);
  assert(verin_unbox_i32(verin_get_prop_lit(h, pv, "total", 5)) == 30);
  assert(verin_unbox_i32(verin_get_prop_lit(h, pv, "evensLen", 8)) == 2);
  assert(verin_get_prop_lit(h, pv, "has4", 4) == VERIN_TRUE);
  assert(verin_get_prop_lit(h, pv, "allPos", 6) == VERIN_TRUE);
  assert(verin_unbox_i32(verin_get_prop_lit(h, pv, "firstBig", 8)) == 4);
  assert(verin_unbox_i32(verin_get_prop_lit(h, pv, "decodedK", 8)) == 42);
  assert(verin_unbox_i32(verin_get_prop_lit(h, pv, "digestLen", 9)) == 64);
  assert(verin_get_prop_lit(h, pv, "eqOk", 4) == VERIN_TRUE);
  assert(verin_get_prop_lit(h, pv, "nowOk", 5) == VERIN_TRUE);

  /* 2. Postpone deposit(25) while locked, then unlock -> FIFO replay deposits 25! */
  VerinVal d25[1] = { verin_box_f64(25.0) };
  assert(verin_machine_step_fast(m, VERIN_EVENT_DEPOSIT, d25, 1) == 1);
  assert(h->state_id == VERIN_STATE_LOCKED);
  assert(verin_machine_step_fast(m, VERIN_EVENT_UNLOCK, NULL, 0) == 1);
  assert(h->state_id == VERIN_STATE_OPEN);

  /* 3. transact rollback restores durable balance (125 -> 125) */
  VerinVal d50[1] = { verin_box_f64(50.0) };
  assert(verin_machine_step_fast(m, VERIN_EVENT_TX_ROLLBACK_TEST, d50, 1) == 1);
  /* 4. sandbox discards mutations by default (125 -> 125) */
  assert(verin_machine_step_fast(m, VERIN_EVENT_SANDBOX_DISCARD, d50, 1) == 1);
  /* 5. transact commit persists (+10 -> 135) */
  VerinVal d10[1] = { verin_box_f64(10.0) };
  assert(verin_machine_step_fast(m, VERIN_EVENT_TX_COMMIT_TEST, d10, 1) == 1);

  /* 6. Verify SHA-256 hash-chained journal + JSON snapshot */
  assert(verin_journal_len(h) >= 1);
  assert(verin_journal_verify(h) == 1);
  VerinVal snap_v = verin_machine_snapshot_json(m);
  VerinStr* snap = (VerinStr*)(uintptr_t)(snap_v & VERIN_PTR_MASK);
  printf("%.*s\\n", (int)snap->len, snap->ptr);
  verin_machine_free(m);
  return 0;
}
`;
    buildNativeBinary(checked, {
      mode: "safe",
      kind: "exe",
      outPath: exe,
      driverCSource: driverC,
    });
    const out = execFileSync(exe, { encoding: "utf8" }).trim();
    const snap = JSON.parse(out);
    assert.equal(snap.version, "v1");
    assert.equal(snap.rootVars.balance, 135);
    assert.equal(snap.rootVars.log, "committed");
    assert.ok(snap.journalLen >= 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
