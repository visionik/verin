import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import {
  buildNativeBinary,
  compile,
  createWasmRtMachine,
  detectLlvmToolchain,
  emitLean4,
  emitSmtLib,
  emitTlaPlus,
  generateInterfaceSummary,
  initMachine,
} from "../src/index.ts";

const tc = detectLlvmToolchain();

function runNative(checked: ReturnType<typeof compile>["checked"], mode: "safe" | "fast" = "fast"): unknown {
  const dir = mkdtempSync(join(tmpdir(), "verin-adt-native-"));
  try {
    const exe = join(dir, "adt_test");
    const driver = `
#include <stdio.h>
#include "machine.h"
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
    buildNativeBinary(checked, { mode, kind: "exe", outPath: exe, driverCSource: driver });
    const res = spawnSync(exe, { encoding: "utf8" });
    assert.equal(res.status, 0, `Native binary failed:\nstdout: ${res.stdout}\nstderr: ${res.stderr}`);
    return JSON.parse(res.stdout.trim());
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function assertAllThreeEqual(src: string, expected: unknown, opts: { virtualModules?: Record<string, string> } = {}) {
  const safeRes = compile(src, { mode: "safe", runtime: "legacy", ...opts });
  const safeSnap = initMachine(safeRes.wasm);
  assert.deepEqual(safeSnap.output, expected, "Safe WASM output mismatch");

  const fastRes = compile(src, { mode: "fast", runtime: "wasm-rt", ...opts });
  const fm = createWasmRtMachine(fastRes.wasm, { mode: "fast" });
  try {
    assert.deepEqual(fm.snapshot.output, expected, "Fast wasm-rt output mismatch");
  } finally {
    (fm as any).destroy?.();
  }

  if (tc.available) {
    const nativeOut = runNative(fastRes.checked, "fast");
    assert.deepEqual(nativeOut, expected, "LLVM Native output mismatch");
  }
}

function assertCompileFails(src: string, pattern: RegExp, opts: { virtualModules?: Record<string, string> } = {}) {
  assert.throws(
    () => compile(src, opts),
    (err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      assert.match(msg, pattern);
      return true;
    },
  );
}

test("1. Payload-bearing Payment enum: .Variant shorthand, named args, unit equality, and exhaustive match (3-engine parity)", () => {
  const src = `
enum Payment {
  Pending
  Authorized(authCode: str, expiresAt: int)
  Captured(receiptId: str, amountCents: int)
  Declined(reason: str, retryable: bool)
}

pure fn describe(p: Payment): str {
  return match p {
    .Pending => "waiting"
    .Authorized(code, exp) => "held:" + code + ":" + str(exp)
    .Captured(id, cents) => "paid:" + id + ":" + str(cents)
    .Declined(reason, retry) => retry ? "retry:" + reason : "fail:" + reason
  }
}

pure fn makeAuth(code: str): Payment {
  return .Authorized(code, 900)
}

p0: Payment = .Pending
p1 = makeAuth("A1")
p2 = Payment.Captured(receiptId: "R9", amountCents: 4500)
p3: Payment = .Declined("nsf", true)
p4 = Payment.Declined("fraud", false)

return {
  d0: describe(p0),
  d1: describe(p1),
  d2: describe(p2),
  d3: describe(p3),
  d4: describe(p4),
  isPend0: p0 == .Pending,
  isPend1: p1 == .Pending,
  notPend2: p2 != .Pending,
}
`;
  assertAllThreeEqual(src, {
    d0: "waiting",
    d1: "held:A1:900",
    d2: "paid:R9:4500",
    d3: "retry:nsf",
    d4: "fail:fraud",
    isPend0: true,
    isPend1: false,
    notPend2: true,
  });
});

test("2. Durable statechart var payload enum with transact CoW rollback and sub-pattern matching (3-engine parity)", () => {
  const src = `
enum JobState {
  Idle
  Running(workerId: int, attempt: int)
  Done(code: int)
}

var job: JobState = .Idle

state run {
  entry {
    job = .Running(7, 1)
    r = transact {
      job = .Done(500)
      rollback "abort"
    }
    label = match job {
      .Idle => 0
      .Running(w, 1) => w * 10 + 1
      .Running(w, a) => w * 10 + a
      .Done(c) => c
    }
    -> finished(label)
  }
}
final state finished(out)
`;
  assertAllThreeEqual(src, 71);
});

test("3. Payload enum exported from TP7 unit + nested struct payload + verin doc --interface (3-engine parity)", () => {
  const billingUnit = `
unit billing

interface {
  struct Receipt {
    id: str
    cents: int
  }

  enum Outcome {
    Ok(receipt: Receipt)
    Err(code: int, msg: str)
  }

  pure fn charge(cents: int): Outcome
  pure fn summary(o: Outcome): str
}

impl {
  fn charge {
    if cents <= 0 {
      return .Err(400, "invalid")
    }
    return .Ok(Receipt { id: "rcpt-1", cents })
  }
  fn summary {
    return match o {
      .Ok(r) => r.id + ":" + str(r.cents)
      .Err(c, m) => str(c) + ":" + m
    }
  }
}
`;
  const iface = generateInterfaceSummary(billingUnit, "billing.verin");
  assert.ok(iface.includes("enum Outcome { Ok(receipt: Receipt), Err(code: int, msg: str) }"));

  const mainSrc = `
use ./billing
a = billing.charge(2500)
b = billing.charge(-5)
c = billing.Outcome.Err(402, "declined")
return {
  sa: billing.summary(a),
  sb: billing.summary(b),
  sc: billing.summary(c),
}
`;
  assertAllThreeEqual(
    mainSrc,
    { sa: "rcpt-1:2500", sb: "400:invalid", sc: "402:declined" },
    { virtualModules: { "./billing": billingUnit } },
  );
});

test("4. Exhaustiveness, arity, unknown variant, and missing payload compile errors", () => {
  const def = `
enum Payment {
  Pending
  Authorized(code: str, exp: int)
  Declined(reason: str, retry: bool)
}
`;
  // Missing variant in match
  assertCompileFails(
    `${def}
pure fn f(p: Payment): int {
  return match p {
    .Pending => 0
    .Authorized(c, e) => e
  }
}
return f(.Pending)`,
    /Non-exhaustive match on enum 'Payment': missing variant\(s\) \.Declined/,
  );

  // Guarded arm does not exhaust variant
  assertCompileFails(
    `${def}
pure fn f(p: Payment): int {
  return match p {
    .Pending => 0
    .Authorized(c, e) => e
    .Declined(r, retry) when retry => 1
  }
}
return f(.Pending)`,
    /Non-exhaustive match on enum 'Payment': missing variant\(s\) \.Declined/,
  );

  // Refutable sub-pattern does not exhaust variant
  assertCompileFails(
    `${def}
pure fn f(p: Payment): int {
  return match p {
    .Pending => 0
    .Authorized(c, e) => e
    .Declined(r, true) => 1
  }
}
return f(.Pending)`,
    /Non-exhaustive match on enum 'Payment': missing variant\(s\) \.Declined/,
  );

  // Wrong arity in pattern
  assertCompileFails(
    `${def}
pure fn f(p: Payment): int {
  return match p {
    .Pending => 0
    .Authorized(c) => 1
    _ => 2
  }
}
return f(.Pending)`,
    /Pattern 'Payment\.Authorized' expects 2 payload argument\(s\), got 1/,
  );

  // Wrong arity in constructor
  assertCompileFails(
    `${def}
p = Payment.Authorized("only-one")
return 0`,
    /Variant 'Payment\.Authorized' expects 2 payload argument\(s\), got 1/,
  );

  // Missing payload args when referencing payload variant as bare property
  assertCompileFails(
    `${def}
p = Payment.Authorized
return 0`,
    /Variant 'Payment\.Authorized' requires 2 payload argument\(s\)/,
  );
});

test("5. Formal prover exports: Lean 4 inductive, Z3 declare-datatypes, TLA+ tagged union (no duplicate struct)", () => {
  const src = `
enum Payment {
  Pending
  Authorized(authCode: str, expiresAt: int)
  Declined(reason: str, retryable: bool)
}
var status: Payment = .Pending
state open {
  on close -> closed
}
final state closed
`;
  const { checked } = compile(src);

  const lean = emitLean4(checked, "PayModel");
  assert.match(lean, /inductive Payment where[\s\S]*\| Pending[\s\S]*\| Authorized \(authCode : String\) \(expiresAt : Int\)[\s\S]*\| Declined \(reason : String\) \(retryable : Bool\)/);
  assert.ok(!lean.includes("structure Payment where"), "Lean 4 must not emit duplicate internal Payment struct");

  const tla = emitTlaPlus(checked, "PaySpec");
  assert.match(tla, /Payment == \[ tag : \{"Pending"\} \] \\cup \[ tag : \{"Authorized"\}, authCode : STRING, expiresAt : Int \] \\cup \[ tag : \{"Declined"\}, reason : STRING, retryable : BOOLEAN \]/);
  assert.ok(!tla.includes("__tag"), "TLA+ must not expose internal __tag field");

  const smt = emitSmtLib(checked);
  assert.match(smt, /\(declare-datatypes \(\(Payment 0\)\) \(\(\(Payment_Pending\) \(Payment_Authorized \(Payment_Authorized_authCode String\) \(Payment_Authorized_expiresAt Int\)\) \(Payment_Declined \(Payment_Declined_reason String\) \(Payment_Declined_retryable Bool\)\)\)\)\)/);
  assert.ok(!smt.includes("mk_Payment"), "SMT-LIB2 must not emit duplicate internal Payment struct");
});
