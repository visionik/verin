import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  check,
  compile,
  emitLean4,
  emitTlaPlus,
  initMachine,
  parse,
  stepMachine,
  toMermaid,
  verifyWasm,
} from "../src/index.ts";

test("1. match expression handles literals, ranges, or-patterns, guards, record destructuring, and wildcards", () => {
  const src = `
input status: int = 200
input msg = { kind: "tool_call", name: "read", meta: { retries: 2 } }

label = match status {
  -1 => "negative"
  200..300 => "ok"
  401 | 403 => "auth"
  400..=499 => "client"
  code when code >= 500 => "server:" + str(code)
  _ => "other"
}

route = match msg {
  { kind: "tool_call", name, meta: { retries: 2 } } => { action: "run", tool: name }
  { kind: "error", code } => { action: "fail", code: code }
  _ => { action: "ignore" }
}

return { label: label, route: route }
`;

  const { wasm } = compile(src);

  assert.deepEqual(initMachine(wasm, { status: 204 }).output, {
    label: "ok",
    route: { action: "run", tool: "read" },
  });
  assert.equal((initMachine(wasm, { status: 403 }).output as any).label, "auth");
  assert.equal((initMachine(wasm, { status: 499 }).output as any).label, "client");
  assert.equal((initMachine(wasm, { status: 503 }).output as any).label, "server:503");
  assert.equal((initMachine(wasm, { status: -1 }).output as any).label, "negative");
  // Non-number must NOT match numeric range patterns (avoiding JS null >= 0 coercion)
  assert.equal((initMachine(wasm, { status: null }).output as any).label, "other");
  assert.deepEqual(
    (initMachine(wasm, { status: 200, msg: { kind: "error", code: 500 } }).output as any).route,
    { action: "fail", code: 500 },
  );
});

test("2. match statement drives statechart transitions, Mermaid diagrams, verifyWasm, Lean 4, and TLA+", () => {
  const src = `
var score = 0

invariant score >= 0
eventually inState(done) || inState(failed)

state triage {
  on classify(code) {
    score = match code {
      200..300 => 10
      400..=499 => 1
      _ => 0
    }
    match code {
      200..300 => -> done
      _ => -> failed
    }
  }
}

final state done
final state failed
`;

  const checked = check(parse(src));
  assert.equal(checked.diagnostics.filter((d) => d.severity === "error").length, 0);

  const mermaid = toMermaid(checked);
  assert.match(mermaid, /triage --> done: on classify/);
  assert.match(mermaid, /triage --> failed: on classify/);

  const lean = emitLean4(checked, "TriageModel");
  assert.match(lean, /score := \(if/);

  const tla = emitTlaPlus(checked, "TriageSpec");
  assert.match(tla, /CASE/);

  const { wasm } = compile(src);
  const s0 = initMachine(wasm);
  const s1 = stepMachine(wasm, s0.snapshot, { name: "classify", args: [201] });
  assert.equal(s1.snapshot.state, "done");
  assert.equal(s1.snapshot.rootVars.score, 10);

  const s2 = stepMachine(wasm, s0.snapshot, { name: "classify", args: [500] });
  assert.equal(s2.snapshot.state, "failed");
  assert.equal(s2.snapshot.rootVars.score, 0);

  const v = verifyWasm(wasm, { maxDepth: 10 });
  assert.equal(v.ok, true);
});

test("3. bounded ranges (0..n and 0..=n) work in for loops and pipelines", () => {
  const src = `
sum = 0
for i in 0..5 {
  sum += i
}
incSum = 0
for j in 1..=5 {
  incSum += j
}
empty = 5..3
evens = 0..10 | where(. % 2 == 0) | map(. * 10)
return { sum: sum, incSum: incSum, empty: empty, evens: evens }
`;

  const { wasm } = compile(src);
  const res = initMachine(wasm);
  assert.deepEqual(res.output, {
    sum: 10,
    incSum: 15,
    empty: [],
    evens: [0, 20, 40, 60, 80],
  });
});

test("4. takeWhile(pred) and find(pred) stop early on pull-based streams and work on ranges/lists", () => {
  const dir = mkdtempSync(join(tmpdir(), "statescript-cf-"));
  try {
    const bigLines = Array.from({ length: 500 }, (_, i) => `line-${i}`).join("\n") + "\n";
    writeFileSync(join(dir, "events.log"), bigLines, "utf8");

    const src = `
use fs

prefix = 0..100 | takeWhile(. < 5)
hit = 0..100 | find(. > 7 && . % 3 == 0)
miss = 0..5 | find(. > 99)

streamPrefix = fs.read.stream("events.log", chunkSize: 32)
  | lines
  | takeWhile(. != "line-4")

streamHit = fs.read.stream("events.log", chunkSize: 32)
  | lines
  | find(. == "line-6")

return {
  prefix: prefix,
  hit: hit,
  miss: miss,
  streamPrefix: streamPrefix,
  streamHit: streamHit,
}
`;

    const { wasm } = compile(src);
    const res = initMachine(wasm, {}, { cwd: dir, allow: ["fs"] });
    assert.deepEqual(res.output, {
      prefix: [0, 1, 2, 3, 4],
      hit: 9,
      miss: null,
      streamPrefix: ["line-0", "line-1", "line-2", "line-3"],
      streamHit: "line-6",
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
