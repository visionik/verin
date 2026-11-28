import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { compile, emitLean4, emitSmtLib, emitTlaPlus } from "../src/index.ts";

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

test("1. Formal exports (SMT-LIB2, Lean 4, TLA+) are well-formed for deploy gate and gobreaker", () => {
  for (const rel of ["examples/11-verified-deploy.verin", "ports/gobreaker.verin"]) {
    const src = readFileSync(resolve(ROOT, rel), "utf8");
    const { checked } = compile(src);
    const smt = emitSmtLib(checked);
    const lean = emitLean4(checked);
    const tla = emitTlaPlus(checked);

    assertBalancedParens(smt, `${rel} SMT-LIB2`);
    assert.match(smt, /\(declare-datatypes/);
    assert.match(smt, /\(check-sat\)/);
    assert.match(lean, /inductive State/);
    assert.match(tla, /MODULE /);
    assert.match(tla, /====/);
  }
});

test("2. Z3 SMT-LIB2 solver verification (runs automatically when `z3` is installed or VERIN_REQUIRE_PROVERS=1)", () => {
  const z3Available = hasBin("z3");
  if (!z3Available) {
    if (process.env.VERIN_REQUIRE_PROVERS === "1") {
      assert.fail("VERIN_REQUIRE_PROVERS=1 is set, but `z3` was not found on PATH");
    }
    // Gracefully pass structural check locally when Z3 is not installed
    return;
  }

  const workDir = mkdtempSync(join(tmpdir(), "verin-z3-"));
  try {
    const safeSrc = `
var ok = false
invariant !(inState(ship) && !ok)
state review { on approve { ok = true } -> ship }
final state ship
`;
    const badInitSrc = `
var ok = false
invariant ok
state review { on approve { ok = true } -> ship }
final state ship
`;
    const safePath = join(workDir, "safe.smt2");
    const badPath = join(workDir, "bad.smt2");
    writeFileSync(safePath, emitSmtLib(compile(safeSrc).checked), "utf8");
    writeFileSync(badPath, emitSmtLib(compile(badInitSrc).checked), "utf8");

    const safeOut = execFileSync("z3", [safePath], { encoding: "utf8" }).trim();
    assert.equal(safeOut, "unsat", `expected Z3 'unsat' for safe model, got: ${safeOut}`);

    const badOut = execFileSync("z3", [badPath], { encoding: "utf8" }).trim();
    assert.equal(badOut, "sat", `expected Z3 'sat' for violating initial invariant, got: ${badOut}`);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});
