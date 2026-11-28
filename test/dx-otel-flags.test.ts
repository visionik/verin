import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  checkFlagHygiene,
  compile,
  generateMarkdownDocs,
  initMachine,
  MemoryTelemetryCollector,
  renderFrameAscii,
  runInlineTests,
  stepMachine,
  verifyJournal,
} from "../src/index.ts";

test("1. inline `test` blocks + virtual clock + doctests pass on examples/09-documented-workflow.verin", () => {
  const src = readFileSync(new URL("../examples/09-documented-workflow.verin", import.meta.url), "utf8");
  const res = runInlineTests(src, { includeDoctests: true });

  assert.equal(res.failed, 0, JSON.stringify(res.results, null, 2));
  assert.equal(res.passed, 3); // 2 inline tests + 1 doctest!

  // Production .wasm strips test blocks cleanly (stays tiny!)
  const { wasm } = compile(src);
  assert.ok(wasm.byteLength < 6000, `Expected compact .wasm without tests, got ${wasm.byteLength}B`);
});

test("2. zero-instrumentation OpenTelemetry persists traceId across pauses and scrubs sealed vars", () => {
  const src = readFileSync(new URL("../examples/09-documented-workflow.verin", import.meta.url), "utf8");
  const { wasm } = compile(src);
  const otel = new MemoryTelemetryCollector();

  // Init -> settles in `review` with planner_v2 = true
  const s1 = initMachine(wasm, { repo: "acme/otel" }, { flags: { planner_v2: true }, telemetry: otel });
  assert.equal(s1.snapshot.state, "review");
  assert.equal(s1.snapshot.traceId.length, 32);

  // Resume from JSON snapshot -> traceId and parentSpanId link back to the EXACT same distributed trace!
  const persisted = JSON.parse(JSON.stringify(s1.snapshot));
  const s2 = stepMachine(wasm, persisted, { name: "approve", args: ["alice"] }, { telemetry: otel });
  assert.equal(s2.done, true);
  assert.equal(s2.snapshot.traceId, s1.snapshot.traceId);

  // All spans share the same traceId, and step span links to init span as parent!
  assert.ok(otel.spans.length >= 3);
  for (const sp of otel.spans) assert.equal(sp.traceId, s1.snapshot.traceId);
  const initSpan = otel.spans.find((s) => s.name.startsWith("machine.init:"));
  const stepSpan = otel.spans.find((s) => s.name === "machine.step:approve");
  assert.ok(initSpan && stepSpan);
  assert.equal(stepSpan.parentSpanId, initSpan.spanId);

  // Sealed var was automatically scrubbed from custom OTel metric attributes!
  assert.equal(otel.metrics.length, 1);
  assert.equal(otel.metrics[0].name, "plan.attempts");
  assert.equal(otel.metrics[0].attributes.repo, "acme/otel");
  assert.equal(otel.metrics[0].attributes.internal_secret, "[REDACTED]");
});

test("3. sticky OpenFeature/Accretive flags pin per-run value across pauses, journal exposure, and support hygiene checks", () => {
  const src = `
    use flags
    var first_val = false
    var second_val = false
    var live_val = false

    state step1 {
      first_val = flags.bool("fast_path", false)
      -> waiting
    }
    state waiting {
      on resume {
        second_val = flags.bool("fast_path", false)
        live_val   = flags.live("fast_path", false)
      } -> done({ first_val, second_val, live_val })
    }
    final state done(out)
  `;

  const { wasm, checked } = compile(src);

  // Mutable OpenFeature-style provider whose value flips while the workflow is paused!
  let remoteFlag = false;
  const provider = {
    evaluate: (key: string, def: unknown) => (key === "fast_path" ? remoteFlag : def),
  };

  const s1 = initMachine(wasm, {}, { flags: provider });
  assert.equal(s1.snapshot.state, "waiting");
  assert.equal(s1.snapshot.pinnedFlags.fast_path, false);

  // Flip flag remotely while workflow is paused!
  remoteFlag = true;
  const s2 = stepMachine(wasm, s1.snapshot, { name: "resume" }, { flags: provider });
  assert.equal(s2.done, true);
  // Sticky `flags.bool` kept pinned `false`; explicit `flags.live` saw `true`!
  assert.deepEqual(s2.output, { first_val: false, second_val: false, live_val: true });

  // Exposure was recorded in the hash-chained journal!
  assert.ok(s2.snapshot.journal.some((j) => j.kind === "flag_exposure" && j.flagKey === "fast_path"));
  assert.deepEqual(verifyJournal(s2.snapshot.journal), { ok: true });

  // Accretive/OpenFeature hygiene check catches all 3 stale `banked` or tombstoned `dilutive` flag calls!
  const bankedDiags = checkFlagHygiene(checked, { fast_path: { status: "banked" } });
  assert.equal(bankedDiags.length, 3);
  assert.match(bankedDiags[0].message, /Stale 'banked' flag 'fast_path'/);

  const dilutiveDiags = checkFlagHygiene(checked, { fast_path: { status: "dilutive" } });
  assert.match(dilutiveDiags[0].message, /tombstoned as 'dilutive'/);
});

test("4. `statescript doc` generates Markdown with /// docs, Mermaid diagram, capability manifest, and RFC ASCII frame diagram", () => {
  const src = readFileSync(new URL("../examples/09-documented-workflow.verin", import.meta.url), "utf8");
  const { checked } = compile(src);
  const md = generateMarkdownDocs(checked, "09-documented-workflow.verin");

  assert.ok(md.includes("Feature-flagged durable release workflow"));
  assert.ok(md.includes("```mermaid\nstateDiagram-v2"));
  assert.ok(md.includes("`flags`"));
  assert.ok(md.includes("`telemetry`"));
  assert.ok(md.includes("Evaluates the sticky OpenFeature/Accretive flag"));
  assert.ok(md.includes("frame MetricFrame"));
  assert.ok(md.includes("+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+"));
  assert.ok(md.includes("payload: bytes[len]"));

  // Direct ASCII bit-layout sanity check
  const ascii = renderFrameAscii({
    name: "MetricFrame",
    fields: [
      { name: "v", type: "u4" },
      { name: "k", type: "u4" },
      { name: "f", type: "u8" },
      { name: "seq", type: "u16be" },
    ],
  });
  assert.ok(ascii.includes("v:u4") && ascii.includes("seq:u16be"));
});
