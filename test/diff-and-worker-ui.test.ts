import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import {
  compile,
  diffManifests,
  DurableRuntime,
  formatSemanticDiff,
  startWorkerHttpServer,
} from "../src/index.ts";

const V1 = `
version "1.0.0"
var approved: bool = false
view status() { return approved }
invariant !inState(done) || approved
state review {
  on approve() { approved = true } -> done
  on reject() -> cancelled
}
final state done
final state cancelled
`;

const V2_BREAKING = `
version "2.0.0"
use fs
input reason: str
var approved: bool = false
state triage {
  on approve() { approved = true; fs.write("ok.txt", "1") } -> done
}
final state done
`;

const V2_SAFE_MIGRATED = `
version "2.0.0"
var approved: bool = false
view status() { return approved }
invariant !inState(done) || approved
migrate from "1.0.0" {
  -> triage
}
state triage {
  on approve() { approved = true } -> done
  on reject() -> cancelled
}
final state done
final state cancelled
`;

test("diffManifests catches breaking state removals, required inputs, capability escalations, and invariant regressions", () => {
  const m1 = compile(V1).checked.manifest;
  const m2Bad = compile(V2_BREAKING).checked.manifest;
  const diffBad = diffManifests(m1, m2Bad);

  assert.equal(diffBad.compatible, false);
  assert.equal(diffBad.hasMigrationHandler, false);
  const codes = new Set(diffBad.issues.map((i) => i.code));
  assert.ok(codes.has("STATE_REMOVED_WITHOUT_MIGRATION"));
  assert.ok(codes.has("REQUIRED_INPUT_ADDED"));
  assert.ok(codes.has("CAPABILITY_ESCALATION"));
  assert.ok(codes.has("WRITE_ESCALATION"));
  assert.ok(codes.has("VIEW_REMOVED"));
  assert.ok(codes.has("INVARIANT_REMOVED"));

  const text = formatSemanticDiff(diffBad);
  assert.match(text, /BREAKING/);
  assert.match(text, /STATE_REMOVED_WITHOUT_MIGRATION/);

  const m2Good = compile(V2_SAFE_MIGRATED).checked.manifest;
  const diffGood = diffManifests(m1, m2Good);
  assert.equal(diffGood.compatible, true);
  assert.equal(diffGood.hasMigrationHandler, true);
  assert.equal(diffGood.issues.length, 0);
});

test("verin diff CLI returns exit 0 on compatible upgrade and exit 1 on breaking upgrade", () => {
  const dir = mkdtempSync(join(tmpdir(), "verin-diff-cli-"));
  const cliPath = resolve("src/cli.ts");
  try {
    const f1 = join(dir, "v1.verin");
    const f2Bad = join(dir, "v2-bad.verin");
    const f2Good = join(dir, "v2-good.verin");
    writeFileSync(f1, V1);
    writeFileSync(f2Bad, V2_BREAKING);
    writeFileSync(f2Good, V2_SAFE_MIGRATED);

    const goodOut = JSON.parse(
      execFileSync(process.execPath, [cliPath, "diff", f1, f2Good, "--json"], { encoding: "utf8" }),
    ) as { compatible: boolean };
    assert.equal(goodOut.compatible, true);

    assert.throws(
      () => execFileSync(process.execPath, [cliPath, "diff", f1, f2Bad, "--json"], { encoding: "utf8" }),
      (err: any) => err.status === 1 && JSON.parse(err.stdout).compatible === false,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Durable Worker HTTP server serves live Worker Studio HTML at GET / and GET /instances/:id/views", async () => {
  const rt = new DurableRuntime({ dbPath: ":memory:" });
  rt.register("deploy", V1);
  rt.spawn("deploy", "d-1");
  const srv = await startWorkerHttpServer(rt, { host: "127.0.0.1", port: 0, pollMs: 0 });
  try {
    const htmlRes = await fetch(`${srv.url}/`);
    assert.equal(htmlRes.status, 200);
    assert.match(htmlRes.headers.get("content-type") ?? "", /text\/html/);
    const html = await htmlRes.text();
    assert.match(html, /Verin Durable Worker Studio/);
    assert.match(html, /SHA-256 Hash-Chained Journal/);
    assert.match(html, /id="stateGraph"/);
    assert.match(html, /id="scrubSlider"/);
    assert.match(html, /id="instSearch"/);
    assert.match(html, /id="instStatus"/);
    assert.match(html, /exportAudit\(\)/);
    assert.match(html, /renderStateGraph/);
    assert.match(html, /id="showInternalVars"/);
    assert.match(html, /isInternalStudioVar/);
    assert.doesNotMatch(html, /https?:\/\//i, "Worker Studio must stay 100% zero-dep with no external CDN links");

    const diffBadRes = await fetch(`${srv.url}/workflows/deploy/diff`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ source: V2_BREAKING }),
    });
    assert.equal(diffBadRes.status, 200);
    const diffBad = (await diffBadRes.json()) as { ok: boolean; compatible: boolean; summary: string; diff: { issues: Array<{ code: string }> } };
    assert.equal(diffBad.ok, true);
    assert.equal(diffBad.compatible, false);
    assert.ok(diffBad.diff.issues.some((i) => i.code === "CAPABILITY_ESCALATION"));
    assert.match(diffBad.summary, /BREAKING/);

    const diffOkRes = await fetch(`${srv.url}/workflows/deploy/diff`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ source: V2_SAFE_MIGRATED }),
    });
    assert.equal(diffOkRes.status, 200);
    const diffOk = (await diffOkRes.json()) as { ok: boolean; compatible: boolean; summary: string };
    assert.equal(diffOk.ok, true);
    assert.equal(diffOk.compatible, true);

    const graphRes = await fetch(`${srv.url}/workflows/deploy/graph`);
    assert.equal(graphRes.status, 200);
    const graph = (await graphRes.json()) as {
      initialState: string;
      finalStates: string[];
      states: Array<{ name: string; isFinal: boolean }>;
      edges: Array<{ from: string; to: string; label: string; kind: string }>;
    };
    assert.equal(graph.initialState, "review");
    assert.deepEqual(graph.finalStates.sort(), ["cancelled", "done"]);
    assert.equal(graph.states.length, 3);
    assert.ok(graph.edges.some((e) => e.from === "review" && e.to === "done" && e.label === "approve" && e.kind === "event"));
    assert.ok(graph.edges.some((e) => e.from === "review" && e.to === "cancelled" && e.label === "reject" && e.kind === "event"));

    const viewsRes = await fetch(`${srv.url}/instances/d-1/views`);
    assert.equal(viewsRes.status, 200);
    const viewsBody = (await viewsRes.json()) as { views: Record<string, unknown> };
    assert.deepEqual(viewsBody.views, { status: false });
  } finally {
    await srv.close();
    rt.close();
  }
});
