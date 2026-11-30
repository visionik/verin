import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { check, diffManifests, formatTraceTimeline, generateMarkdownDocs, parse, toMermaid, traceExecution } from "../src/index.ts";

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

test("Cycle 46: SCXML & bitset cleanliness across traceExecution, diffManifests, toMermaid, and generateMarkdownDocs", () => {
  const src = readFileSync("examples/15-scxml-release-orchestrator.verin", "utf8");
  const report = traceExecution(src, {
    label: "15-scxml",
    events: [{ name: "build_ok" }, { name: "pause" }, { name: "resume" }, { name: "checks_ok" }],
  });

  // 1. No internal __scxml_* / __shist_* / __dhist_* compiler vars leak into trace varDiffs or finalVars
  assert.equal(report.done, true);
  assert.equal(report.finalState, "live");
  for (const k of Object.keys(report.finalVars)) {
    assert.ok(!k.startsWith("__scxml_") && !k.startsWith("__shist_") && !k.startsWith("__dhist_"), `Leaked internal var: ${k}`);
  }
  for (const st of report.steps) {
    for (const d of st.varDiffs) {
      assert.ok(!d.name.startsWith("__scxml_") && !d.name.startsWith("__shist_") && !d.name.startsWith("__dhist_"), `Leaked internal diff: ${d.name}`);
    }
  }
  // Opt-in includeInternalVars still exposes them for compiler debugging
  const debugReport = traceExecution(src, { label: "15-scxml-dbg", includeInternalVars: true });
  assert.ok(Object.keys(debugReport.finalVars).some((k) => k.startsWith("__scxml_")));

  // 2. diffManifests ignores internal compiler vars when adding/removing `raise`
  const v1 = check(parse(`var x = 0\ninitial state p { initial state a { on go -> b }; state b { on done -> fin } }\nfinal state fin`));
  const v2 = check(parse(`var x = 0\ninitial state p { initial state a { on go { raise ping } -> b }; state b { on ping { x += 1 }; on done -> fin } }\nfinal state fin`));
  const diff = diffManifests(v1.manifest, v2.manifest);
  assert.equal(diff.vars.added.length, 0, `Internal vars leaked into diffManifests: ${JSON.stringify(diff.vars)}`);
  assert.equal(diff.vars.removed.length, 0);

  // 3. toMermaid deduplicates edges and collapses concrete err.build/err.net duplicates covered by err.*
  const chk = check(parse(src));
  const mmd = toMermaid(chk);
  assert.ok(!mmd.includes(": on err.build"), "Redundant err.build edge should collapse into err.*");
  assert.ok(!mmd.includes(": on err.net"), "Redundant err.net edge should collapse into err.*");
  const edgeLines = mmd.split("\n").filter((l) => l.includes("-->"));
  assert.equal(edgeLines.length, new Set(edgeLines).size, "toMermaid must not emit duplicate edges");

  // 4. generateMarkdownDocs documents packed bitsets with bit/mask/flag table
  const md = generateMarkdownDocs(chk, "Release Orchestrator");
  assert.match(md, /## Packed Bitsets/);
  assert.match(md, /### `bitset GateFlags : u8`/);
  assert.match(md, /\| 0 \| `0x01` \| `built` \|/);
  assert.match(md, /\| 3 \| `0x08` \| `notified` \|/);
});

test("Cycle 66: Trace live bitset flag decoding, positional/--events CLI args, & type/bitset/wildcard-aware `verin sim --runs`", () => {
  const scxmlPath = "examples/15-scxml-release-orchestrator.verin";
  const CLI = "src/cli.ts";
  const src = readFileSync(scxmlPath, "utf8");

  // 1. formatTraceTimeline decodes bitset vars (`flags: 0x00 [none] -> 0x01 [built]`)
  const rep = traceExecution(src, {
    label: "15-scxml",
    events: [{ name: "build_ok", args: [] }, { name: "checks_ok", args: [] }],
  });
  const tl = formatTraceTimeline(rep);
  assert.match(tl, /flags=0x00 \[none\]/);
  assert.match(tl, /flags: 0x00 \[none\] -> 0x01 \[built\]/);
  assert.match(tl, /flags: 0x01 \[built\] -> 0x0f \[built, tested, signed, notified\]/);

  // 2. CLI `verin trace` accepts positional event args & `--events`
  const posOut = execFileSync(process.execPath, [CLI, "trace", scxmlPath, "build_ok", "--json"], {
    encoding: "utf8",
  });
  const posJson = JSON.parse(posOut);
  assert.equal(posJson.totalSteps, 2);
  assert.equal(posJson.finalState, "pipeline.verify");

  const listOut = execFileSync(process.execPath, [CLI, "trace", scxmlPath, "--events", "build_ok,checks_ok", "--json"], {
    encoding: "utf8",
  });
  const listJson = JSON.parse(listOut);
  assert.equal(listJson.done, true);
  assert.equal(listJson.finalState, "live");

  // 3. CLI `verin sim --runs 5 --steps 40` runs multi-seed trajectories with typed/bitset/wildcard arg generation
  const simOut = execFileSync(process.execPath, [CLI, "sim", scxmlPath, "--runs", "5", "--steps", "40", "--seed", "7"], {
    encoding: "utf8",
  });
  const simJson = JSON.parse(simOut);
  assert.equal(simJson.ok, true);
  assert.equal(simJson.runs, 5);
  assert.equal(simJson.totalSteps, 200);
  assert.ok(simJson.statesVisited.includes("pipeline.build"));
  assert.ok(simJson.transitions > 0);
});
