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
  formatVerin,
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
evens = 0..10 |> where(. % 2 == 0) |> map(. * 10)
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

prefix = 0..100 |> takeWhile(. < 5)
hit = 0..100 |> find(. > 7 && . % 3 == 0)
miss = 0..5 |> find(. > 99)

streamPrefix = fs.read.stream("events.log", chunkSize: 32)
  |> lines
  |> takeWhile(. != "line-4")

streamHit = fs.read.stream("events.log", chunkSize: 32)
  |> lines
  |> find(. == "line-6")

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

test("5. retry sugar desugars exponential backoff, cap, max fallback, and counter reset on state re-entry", () => {
  const src = `
state connecting {
  on connected -> ready
  on failed {
    retry(after: 1s, backoff: 2x, cap: 3s, max: 4) -> aborted
  }
}

state ready {
  on disconnect -> connecting
  on close -> done
}

final state done
final state aborted
`;

  const { wasm } = compile(src);

  // Attempt 1 fails -> wait 1000ms (1s * 2^0)
  let cur = initMachine(wasm);
  assert.equal(cur.snapshot.state, "connecting");
  cur = stepMachine(wasm, cur.snapshot, { name: "failed" });
  assert.equal(cur.snapshot.waiting?.timers[0]?.durationMs, 1000);
  assert.equal(cur.snapshot.waiting?.timers[0]?.attempt, 1);

  // Wake up -> Attempt 2 fails -> wait 2000ms (1s * 2^1)
  cur = stepMachine(wasm, cur.snapshot, { name: cur.snapshot.waiting!.timers[0].id });
  assert.equal(cur.snapshot.state, "connecting");
  cur = stepMachine(wasm, cur.snapshot, { name: "failed" });
  assert.equal(cur.snapshot.waiting?.timers[0]?.durationMs, 2000);
  assert.equal(cur.snapshot.waiting?.timers[0]?.attempt, 2);

  // Wake up -> Attempt 3 fails -> wait 3000ms (capped from 4000ms -> 3000ms)
  cur = stepMachine(wasm, cur.snapshot, { name: cur.snapshot.waiting!.timers[0].id });
  cur = stepMachine(wasm, cur.snapshot, { name: "failed" });
  assert.equal(cur.snapshot.waiting?.timers[0]?.durationMs, 3000);
  assert.equal(cur.snapshot.waiting?.timers[0]?.attempt, 3);

  // Wake up -> succeeds to ready -> later disconnects back to connecting -> counter MUST be reset!
  cur = stepMachine(wasm, cur.snapshot, { name: cur.snapshot.waiting!.timers[0].id });
  cur = stepMachine(wasm, cur.snapshot, { name: "connected" });
  assert.equal(cur.snapshot.state, "ready");
  cur = stepMachine(wasm, cur.snapshot, { name: "disconnect" });
  assert.equal(cur.snapshot.state, "connecting");
  cur = stepMachine(wasm, cur.snapshot, { name: "failed" });
  assert.equal(cur.snapshot.waiting?.timers[0]?.durationMs, 1000);
  assert.equal(cur.snapshot.waiting?.timers[0]?.attempt, 1);

  // Now fail all the way to max 4 -> aborted
  for (let i = 0; i < 3; i++) {
    cur = stepMachine(wasm, cur.snapshot, { name: cur.snapshot.waiting!.timers[0].id });
    cur = stepMachine(wasm, cur.snapshot, { name: "failed" });
  }
  assert.equal(cur.snapshot.state, "aborted");
  assert.equal(cur.done, true);
});

test("6. retry jitter spreads reconnect storms across runs while remaining deterministic under seed", () => {
  const src = `
state connecting {
  on connected -> done
  on failed {
    retry(after: 10s, backoff: 2x, cap: 30s, jitter: 20%, max: 5) -> aborted
  }
}
final state done
final state aborted
`;

  const { wasm } = compile(src);

  // 20 independent runs without seed -> all jittered within [8000, 12000] and well spread (anti-storm)
  const delays = new Set<number>();
  for (let i = 0; i < 20; i++) {
    const s0 = initMachine(wasm);
    const s1 = stepMachine(wasm, s0.snapshot, { name: "failed" });
    const timer = s1.snapshot.waiting!.timers[0];
    assert.equal(timer.baseDurationMs, 10000);
    assert.ok(timer.durationMs >= 8000 && timer.durationMs <= 12000, `jittered delay ${timer.durationMs} out of [8000,12000]`);
    delays.add(timer.durationMs);
  }
  assert.ok(delays.size >= 15, `expected high spread across 20 runs to prevent reconnect storms, got ${delays.size} distinct values`);

  // Same explicit seed -> 100% deterministic across runs
  const runSeeded = () => {
    const out: number[] = [];
    let cur = initMachine(wasm, {}, { seed: "storm-test-42" });
    for (let i = 0; i < 3; i++) {
      cur = stepMachine(wasm, cur.snapshot, { name: "failed" }, { seed: "storm-test-42" });
      out.push(cur.snapshot.waiting!.timers[0].durationMs);
      cur = stepMachine(wasm, cur.snapshot, { name: cur.snapshot.waiting!.timers[0].id }, { seed: "storm-test-42" });
    }
    return out;
  };
  assert.deepEqual(runSeeded(), runSeeded());
});

test("7. retry(args, max:) supports cursor pagination, optional max, and verifyWasm liveness checking", () => {
  // 7a. Cursor pagination with state param default + max fallback
  const pageSrc = `
var seen = 0

state fetchPage(cursor: int = 0) {
  seen += 1
  if cursor >= 10 { -> done(seen) }
  retry(cursor + 1, max: 5) -> truncated(seen)
}

final state done(count)
final state truncated(count)
`;
  const { wasm: pageWasm } = compile(pageSrc);
  const pageRes = initMachine(pageWasm);
  assert.equal(pageRes.snapshot.state, "truncated");
  assert.equal(pageRes.output, 5);

  // 7b. Bounded retry satisfies `eventually` under exhaustive model checker
  const boundedSrc = `
eventually inState(done) || inState(aborted)

state polling {
  on ready -> done
  on pending {
    retry(after: 2s, jitter: 500ms, max: 3) -> aborted
  }
}

final state done
final state aborted
`;
  const { wasm: boundedWasm } = compile(boundedSrc);
  const boundedCheck = verifyWasm(boundedWasm, { maxDepth: 20 });
  assert.equal(boundedCheck.ok, true);

  // 7c. Optional max omitted -> compiles cleanly, and verifyWasm catches the livelock cycle!
  const unboundedSrc = `
eventually inState(done)

state polling {
  on ready -> done
  on pending {
    retry(after: 2s, jitter: 500ms)
  }
}

final state done
`;
  const { wasm: unboundedWasm } = compile(unboundedSrc);
  const unboundedCheck = verifyWasm(unboundedWasm, { maxDepth: 20 });
  assert.equal(unboundedCheck.ok, false);
  assert.equal(unboundedCheck.violation?.kind, "liveness_cycle");
});

test("8. block repeat { ... } works in Level-1 scripts with immediate first run, backoff+jitter, auto-promoted vars, and continuation", () => {
  const src = `
use sh, pty

url = "http://localhost:8080/health"

repeat {
  res = try $` + "`curl -sf $url`" + `
  until res.ok
  retry(after: 2s, backoff: 2x, cap: 5s, jitter: 20%, max: 4)
} else {
  return "timed out"
}

pty.write("healthy:" + res.stdout)
return res.stdout
`;

  const { wasm } = compile(src);
  const shMocks = {
    "curl -sf http://localhost:8080/health": [
      { ok: false, code: 7, stderr: "refused" },
      { ok: false, code: 7, stderr: "refused" },
      { ok: true, code: 0, stdout: "OK" },
    ],
  };

  // Attempt 1 runs immediately at t=0, fails, schedules jittered wait around 2000ms
  let cur = initMachine(wasm, {}, { allow: ["sh", "pty"], shMocks, seed: "blk-1" });
  assert.equal(cur.done, false);
  const t1 = cur.snapshot.waiting!.timers[0];
  assert.equal(t1.baseDurationMs, 2000);
  assert.ok(t1.durationMs >= 1600 && t1.durationMs <= 2400);

  // Attempt 2 runs after wait 1, fails, schedules jittered wait around 4000ms
  cur = stepMachine(wasm, cur.snapshot, { name: t1.id }, { allow: ["sh", "pty"], shMocks: { "curl -sf http://localhost:8080/health": { ok: false, code: 7 } }, seed: "blk-1" });
  assert.equal(cur.done, false);
  const t2 = cur.snapshot.waiting!.timers[0];
  assert.equal(t2.baseDurationMs, 4000);
  assert.ok(t2.durationMs >= 3200 && t2.durationMs <= 4800);

  // Attempt 3 succeeds -> exits repeat -> runs continuation code with `res.stdout`!
  cur = stepMachine(wasm, cur.snapshot, { name: t2.id }, { allow: ["sh", "pty"], shMocks: { "curl -sf http://localhost:8080/health": { ok: true, code: 0, stdout: "OK" } }, seed: "blk-1" });
  assert.equal(cur.done, true);
  assert.equal(cur.ptyOutput, "healthy:OK");
  assert.equal(cur.output, "OK");
});

test("9. block repeat { ... } supports bounded synchronous polling without `after`", () => {
  const src = `
input target: int = 3
cursor = 0
repeat {
  cursor += 1
  until cursor == target
  retry(max: 5)
} else {
  return "truncated:" + str(cursor)
}
return "reached:" + str(cursor)
`;

  const { wasm } = compile(src);
  assert.equal(initMachine(wasm, { target: 3 }).output, "reached:3");
  assert.equal(initMachine(wasm, { target: 99 }).output, "truncated:5");
});

test("10. block repeat { ... } works inside explicit statechart states with `else -> target` and sequential repeats", () => {
  const src = `
use sh

state deploying {
  step = 0
  repeat {
    step += 1
    until step == 2
  }

  repeat {
    res = try $` + "`healthcheck`" + `
    until res.ok
    retry(after: 1s, max: 3)
  } else -> rollback

  -> done(step)
}

final state done(steps)
final state rollback
`;

  const { wasm } = compile(src);

  // First repeat completes synchronously (step == 2), second repeat fails attempt 1 -> waits 1s
  let cur = initMachine(wasm, {}, { allow: ["sh"], shMocks: { healthcheck: { ok: false, code: 1 } } });
  assert.equal(cur.done, false);
  assert.equal(cur.snapshot.waiting?.timers[0]?.durationMs, 1000);

  // Succeed on attempt 2 -> transitions to done(2)
  const okRes = stepMachine(wasm, cur.snapshot, { name: cur.snapshot.waiting!.timers[0].id }, { allow: ["sh"], shMocks: { healthcheck: { ok: true, code: 0 } } });
  assert.equal(okRes.snapshot.state, "done");
  assert.equal(okRes.output, 2);

  // Or fail attempts 2 and 3 -> hits max 3 -> transitions to rollback!
  let failCur = cur;
  for (let i = 0; i < 2; i++) {
    failCur = stepMachine(wasm, failCur.snapshot, { name: failCur.snapshot.waiting!.timers[0].id }, { allow: ["sh"], shMocks: { healthcheck: { ok: false, code: 1 } } });
  }
  assert.equal(failCur.snapshot.state, "rollback");
  assert.equal(failCur.done, true);
});

test("9. comma-separated match patterns (200, 201, 204) + deprecated '|' warning & verin fmt auto-migration", () => {
  const commaSrc = `
input code: int = 200
input route: str = "/"

cls = match code {
  200, 201, 204 => "ok"
  301, 302 => "redirect"
  401, 403 => "auth"
  _ => "other"
}

page = match route {
  "/", "/index.html" => "home"
  _ => "other"
}

return { cls: cls, page: page }
`;
  const checkedComma = check(parse(commaSrc));
  assert.equal(checkedComma.diagnostics.length, 0, `expected zero diagnostics, got: ${JSON.stringify(checkedComma.diagnostics)}`);
  const { wasm } = compile(commaSrc);
  assert.deepEqual(initMachine(wasm, { code: 204, route: "/index.html" }).output, { cls: "ok", page: "home" });
  assert.deepEqual(initMachine(wasm, { code: 302, route: "/about" }).output, { cls: "redirect", page: "other" });
  assert.deepEqual(initMachine(wasm, { code: 403, route: "/" }).output, { cls: "auth", page: "home" });

  // Deprecated `|` still works with a warning, and `formatVerin` migrates it to `,` while preserving `|` pipelines
  const legacySrc = `
fn demo(code: int, xs: list): record {
  cls = match code {
    200 | 201 | 204 => "ok"
    _ => "other"
  }
  total = xs |> where(. > 0) |> sum
  return { cls: cls, total: total }
}
return demo(201, [1, -2, 3])
`;
  const checkedLegacy = check(parse(legacySrc));
  assert.equal(checkedLegacy.diagnostics.filter((d) => d.severity === "error").length, 0);
  assert.ok(
    checkedLegacy.diagnostics.some((d) => d.severity === "warning" && d.message.includes("Deprecated '|' in match pattern")),
    `expected deprecation warning, got: ${JSON.stringify(checkedLegacy.diagnostics)}`,
  );
  const formatted = formatVerin(legacySrc);
  assert.match(formatted, /200, 201, 204 => "ok"/);
  assert.match(formatted, /xs \|> where\(\. > 0\) \|> sum/);
  const checkedFormatted = check(parse(formatted));
  assert.equal(checkedFormatted.diagnostics.length, 0);
  assert.deepEqual(initMachine(compile(formatted).wasm).output, { cls: "ok", total: 4 });
});
