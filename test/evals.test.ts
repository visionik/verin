import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { verifyAllGraders } from "../evals/run.ts";
import { recordPairedRunToStore } from "../evals/accretive.ts";
import { EVAL_TASKS } from "../evals/tasks.ts";
import { EVAL_TASKS_HARD } from "../evals/tasks-hard.ts";
import { compile, initMachine } from "../src/index.ts";

const ACCRETIVE_PRESENT =
  Boolean(process.env.ACCRETIVE_PATH) ||
  existsSync(resolve(import.meta.dirname, "..", "..", "deftco", "accretive", "src", "index.ts"));

test("1. All 16 paired eval tasks (32 golden TS/Verin solutions + 32 negative checks) pass deterministic graders", async () => {
  if (!ACCRETIVE_PRESENT) {
    // Still verify all 16 tasks' graders even in CI environments without deftco/accretive checked out
    for (const t of EVAL_TASKS) {
      const gTs = await t.gradeTs(t.goldenTs);
      assert.equal(gTs.passed, true, `Golden TS failed on ${t.id}: ${gTs.error}`);
      assert.equal(gTs.safetyPassed, true, `Golden TS safety failed on ${t.id}`);
      const gV = await t.gradeVerin(t.goldenVerin);
      assert.equal(gV.passed, true, `Golden Verin failed on ${t.id}: ${gV.error}`);
      assert.equal(gV.safetyPassed, true, `Golden Verin safety failed on ${t.id}`);
    }
    return;
  }

  const res = await verifyAllGraders();
  assert.equal(res.tasksVerified, 16);
  assert.ok(res.goldenVerinAvgSloc < res.goldenTsAvgSloc, "expected golden Verin SLOC < TS SLOC");
  assert.match(res.accretiveVerdict, /ACCRETIVE/);
});

test("2. @deft/accretive SQLite WAL store records factor-stamped paired eval runs cleanly", async () => {
  if (!ACCRETIVE_PRESENT) return;
  const dir = mkdtempSync(join(tmpdir(), "verin-eval-db-"));
  const dbPath = join(dir, "results.sqlite");
  try {
    await recordPairedRunToStore(
      dbPath,
      "verin_compiler_feedback_loop",
      [
        {
          taskId: "dur-deploy-gate",
          category: "durable",
          arm: "ts_baseline",
          language: "ts",
          passAt1: 100,
          passAt2: 100,
          safetyCatchRate: 100,
          outputTokens: 200,
          totalTokens: 400,
          sloc: 30,
          wallMs: 500,
          attempts: 1,
        },
      ],
      [
        {
          taskId: "dur-deploy-gate",
          category: "durable",
          arm: "verin_skill",
          language: "verin",
          passAt1: 100,
          passAt2: 100,
          safetyCatchRate: 100,
          outputTokens: 110,
          totalTokens: 1400,
          sloc: 15,
          wallMs: 450,
          attempts: 1,
        },
      ],
      { model: "test-model", provider: "deterministic", harness: "verin-eval-v1" },
    );
    assert.ok(existsSync(dbPath), "expected Accretive SQLite DB file created");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("3. Compiler & host support unified bitwise methods, aliases, and emit migration/reflex hints", () => {
  // Unified bitwise method `.and()` compiles & evaluates directly (#20), while legacy `&` emits a targeted migration error
  const { wasm: wBit } = compile(`return 3.and(1)`);
  assert.equal(initMachine(wBit, {}).output, 1);
  assert.throws(
    () => compile(`return 3 & 1`),
    /a\.and\(b\)/,
  );

  // Unambiguous reflex aliases (.startsWith -> .starts, json.parse -> json.decode) work directly (#7 Tier 1)
  const { wasm: w1 } = compile(`input s: str\nreturn s.startsWith("a")`);
  assert.equal(initMachine(w1, { s: "abc" }).output, true);

  const { wasm: w2 } = compile(`input s: str\nreturn json.parse(s)`);
  assert.deepEqual(initMachine(w2, { s: "{}" }).output, {});

  // Python '#' comment lexer hint still fires
  assert.throws(
    () => compile(`# python comment\nreturn 1`),
    /Verin uses '\/\/' for line comments/,
  );

  // Python list .append() reflex hint still fires
  const { wasm: w3 } = compile(`xs = [1, 2]\nreturn xs.append(3)`);
  assert.throws(
    () => initMachine(w3, {}),
    /hint: use \.extend\(bytes\) on bytes\.builder\(\) or \[\.\.\.list, item\] on lists/,
  );
});

test("4. All 16 Tier-2 Hard paired eval tasks (32 golden TS/Verin solutions + 32 negative checks) pass deterministic graders", async () => {
  if (!ACCRETIVE_PRESENT) {
    for (const t of EVAL_TASKS_HARD) {
      const gTs = await t.gradeTs(t.goldenTs);
      assert.equal(gTs.passed, true, `Golden TS failed on ${t.id}: ${gTs.error}`);
      assert.equal(gTs.safetyPassed, true, `Golden TS safety failed on ${t.id}`);
      const gV = await t.gradeVerin(t.goldenVerin);
      assert.equal(gV.passed, true, `Golden Verin failed on ${t.id}: ${gV.error}`);
      assert.equal(gV.safetyPassed, true, `Golden Verin safety failed on ${t.id}`);
    }
    return;
  }

  const res = await verifyAllGraders("hard");
  assert.equal(res.tasksVerified, 16);
  assert.ok(res.goldenVerinAvgSloc < res.goldenTsAvgSloc, "expected golden Verin SLOC < TS SLOC on Tier-2 Hard suite");
  assert.match(res.accretiveVerdict, /ACCRETIVE/);
});
