import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { formatDoctorReport, runDoctor } from "../src/index.ts";

const ROOT = resolve(import.meta.dirname, "..");

test("1. runDoctor verifies Node 22+, node:sqlite, runtime/verin_rt.wasm, LLVM detection, and live smoke test", () => {
  const rep = runDoctor({ scanFiles: false });
  assert.equal(rep.ok, true);
  assert.equal(rep.summary.failed, 0);
  const byId = new Map(rep.checks.map((c) => [c.id, c]));
  assert.equal(byId.get("node")?.status, "pass");
  assert.equal(byId.get("sqlite")?.status, "pass");
  assert.equal(byId.get("wasm-rt")?.status, "pass");
  assert.equal(byId.get("smoke")?.status, "pass");
  assert.ok(byId.has("llvm"));
  const text = formatDoctorReport(rep);
  assert.match(text, /Overall: HEALTHY/);
  assert.match(text, /Fast i64 WASM Runtime/);
});

test("2. verin doctor scans and formally verifies workspace .verin files and flags broken safety invariants", () => {
  const ws = mkdtempSync(join(tmpdir(), "verin-doctor-test-"));
  try {
    writeFileSync(
      join(ws, "safe.verin"),
      `
var ok = false
invariant !(inState(done) && !ok)
eventually inState(done)
state start { on approve { ok = true } -> done }
final state done
`,
      "utf8",
    );

    // 1. Clean workspace passes CLI --verify --json
    const outOk = execFileSync(
      process.execPath,
      [resolve(ROOT, "src/cli.ts"), "doctor", "--dir", ws, "--verify", "--json"],
      { encoding: "utf8" },
    );
    const repOk = JSON.parse(outOk);
    assert.equal(repOk.ok, true);
    assert.equal(repOk.summary.filesScanned, 1);
    assert.equal(repOk.summary.filesOk, 1);
    assert.equal(repOk.summary.filesVerified, 1);

    // 2. Add a file with a real safety violation -> doctor --verify catches it!
    writeFileSync(
      join(ws, "unsafe.verin"),
      `
var ok = false
invariant !(inState(done) && !ok)
state start { on bypass -> done }
final state done
`,
      "utf8",
    );
    const repBad = runDoctor({ dir: ws, verifyFiles: true });
    assert.equal(repBad.ok, false);
    assert.equal(repBad.summary.filesScanned, 2);
    assert.equal(repBad.summary.filesOk, 1);
    assert.equal(repBad.summary.filesFailed, 1);
    const text = formatDoctorReport(repBad);
    assert.match(text, /unsafe\.verin/);
    assert.match(text, /Overall: ISSUES FOUND/);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("3. All repository examples/ and website/ .verin files pass verin doctor --verify cleanly", () => {
  const exRep = runDoctor({ dir: resolve(ROOT, "examples"), verifyFiles: true });
  assert.equal(exRep.ok, true, formatDoctorReport(exRep));
  assert.ok(exRep.summary.filesScanned >= 15);
  assert.ok(exRep.summary.filesVerified >= 4);

  const webRep = runDoctor({ dir: resolve(ROOT, "website"), verifyFiles: true });
  assert.equal(webRep.ok, true, formatDoctorReport(webRep));
  assert.ok(webRep.summary.filesScanned >= 2);
});
