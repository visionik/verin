import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { formatTraceTimeline, traceExecution } from "../src/index.ts";

test("traceExecution tracks transitions, var diffs, timers (@timer), emits, views, and refused events", () => {
  const src = `
var total = 0
var approved = false
view summary: int = total

state draft {
  on add(n) {
    total += n
    emit added(n)
  }
  on submit when total > 0 -> waiting
}

state waiting {
  after 10s -> review
}

state review {
  on approve {
    approved = true
    emit approved_ok(total)
  } -> done(total)
}

final state done(finalTotal)
`;

  const report = traceExecution(src, {
    label: "order.verin",
    events: [
      { name: "submit", args: [] }, // refused because guard total > 0 fails!
      { name: "add", args: [40] },
      { name: "add", args: [2] },
      { name: "submit", args: [] },
      { name: "@timer", args: [] },
      { name: "approve", args: [] },
    ],
  });

  assert.equal(report.totalSteps, 7);
  assert.equal(report.finalState, "done");
  assert.equal(report.done, true);
  assert.equal(report.allAccepted, false);
  assert.equal(report.views.summary, 42);
  assert.deepEqual(report.finalVars, { total: 42, approved: true });

  // Step 1: submit refused because total == 0
  assert.equal(report.steps[1].accepted, false);
  assert.ok(report.steps[1].refused?.reason.includes("refused"));

  // Step 2: add(40) diffs total 0 -> 40 and emits added(40)
  assert.equal(report.steps[2].accepted, true);
  assert.deepEqual(report.steps[2].varDiffs, [{ scope: "var", name: "total", before: 0, after: 40 }]);
  assert.equal(report.steps[2].emits.length, 1);
  assert.equal(report.steps[2].emits[0].port, "added");

  // Step 5: @timer advances waiting -> review
  assert.equal(report.steps[5].fromState, "waiting");
  assert.equal(report.steps[5].toState, "review");
  assert.match(report.steps[5].event ?? "", /^@timer\(after 10s\)$/);

  // Step 6: approve transitions review -> done(42)
  assert.equal(report.steps[6].toState, "done");
  assert.equal(report.steps[6].done, true);
  assert.equal(report.steps[6].stateArgs.finalTotal, 42);

  const timeline = formatTraceTimeline(report);
  assert.match(timeline, /Verin Trace: order\.verin/);
  assert.match(timeline, /total: 0 -> 40/);
  assert.match(timeline, /@timer\(after 10s\)/);
  assert.match(timeline, /\[FINAL\]/);
  assert.match(timeline, /Views: summary=42/);
});

test("verin trace CLI works with --event, --tick, --strict, and --json on examples/11-verified-deploy.verin", () => {
  const out = execFileSync(
    process.execPath,
    [
      "src/cli.ts",
      "trace",
      "examples/11-verified-deploy.verin",
      "--event",
      "failed",
      "--tick",
      "--event",
      "passed",
      "--event",
      "approve",
      "--event",
      "shipped",
      "--strict",
      "--json",
    ],
    { encoding: "utf8" },
  );
  const json = JSON.parse(out);
  assert.equal(json.finalState, "done");
  assert.equal(json.done, true);
  assert.equal(json.allAccepted, true);
  assert.equal(json.totalSteps, 6);
  assert.equal(json.finalVars.approved, true);
  assert.equal(json.finalVars.attempts, 1);
});
