import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compile, initMachine, stepMachine, FlowRunner } from "../src/index.ts";
import { parse } from "../src/parser.ts";
import { check } from "../src/checker.ts";

test("1. Option 3 repeat { ... until cond; retry(...) } and policy derivation + bundling", () => {
  const src = `
    use sh

    policy baseRetry   = retry(after: 1s, backoff: 2x, cap: 3s, max: 4)
    policy tightRetry  = baseRetry(max: 2)

    var tries = 0
    var outcome = ""

    repeat {
      tries += 1
      res = try $` + "`check`" + `
      until res.ok
      retry with tightRetry
    } else {
      outcome = "gave-up"
    }

    if outcome == "" {
      outcome = "passed:" + str(tries)
    }
    return outcome
  `;

  const compiled = compile(src);
  const shMocks = { check: { ok: false, code: 1, stderr: "down" } };
  let cur = initMachine(compiled.wasm, {}, { allow: ["sh"], shMocks });
  // Attempt 1 fails -> waits 1s
  assert.equal(cur.snapshot.done, false);
  assert.equal(cur.snapshot.waiting?.timers.length, 1);
  assert.equal(cur.snapshot.waiting?.timers[0].durationMs, 1000);

  // Attempt 2 fails -> hits max: 2 from derived `tightRetry` -> runs `else`!
  cur = stepMachine(compiled.wasm, cur.snapshot, { name: cur.snapshot.waiting!.timers[0].id }, { allow: ["sh"], shMocks });
  assert.equal(cur.snapshot.done, true);
  assert.equal(cur.snapshot.output, "gave-up");
  assert.equal(cur.snapshot.rootVars.tries, 2);
});

test("2. Lexical `with prod { repeat { ...; until ...; retry } }` inherits retry policy & enforces budget", () => {
  const src = `
    use sh

    policy fastBackoff = retry(after: 2s, backoff: 2x, cap: 6s, max: 3)
    policy tightBudget = budget(fuel: 2000, calls: 10)
    policy prod        = tightBudget, fastBackoff

    var attempts = 0
    var status = "pending"

    with prod {
      repeat {
        attempts += 1
        r = try $` + "`ping`" + `
        until r.ok
        retry
      } else {
        status = "exhausted"
      }
    }

    if status == "pending" { status = "ok:" + str(attempts) }
    return status
  `;

  const compiled = compile(src);
  const failMock = { ping: { ok: false, code: 1, stderr: "fail" } };
  const okMock = { ping: { ok: true, code: 0, stdout: "pong" } };

  let cur = initMachine(compiled.wasm, {}, { allow: ["sh"], shMocks: failMock });
  // Attempt 1 failed -> 2s wait
  assert.equal(cur.snapshot.done, false);
  assert.equal(cur.snapshot.waiting?.timers[0].durationMs, 2000);

  // Attempt 2 failed -> backoff 2x => 4s wait
  cur = stepMachine(compiled.wasm, cur.snapshot, { name: cur.snapshot.waiting!.timers[0].id }, { allow: ["sh"], shMocks: failMock });
  assert.equal(cur.snapshot.done, false);
  assert.equal(cur.snapshot.waiting?.timers[0].durationMs, 4000);

  // Attempt 3 succeeds -> exits repeat -> returns "ok:3"
  cur = stepMachine(compiled.wasm, cur.snapshot, { name: cur.snapshot.waiting!.timers[0].id }, { allow: ["sh"], shMocks: okMock });
  assert.equal(cur.snapshot.done, true);
  assert.equal(cur.snapshot.output, "ok:3");
});

test("3. State-level `retry(args) with policy(override) -> fallback` works cleanly", () => {
  const src = `
    policy pollPolicy = retry(after: 500ms, max: 5)

    state poll(cursor: int) {
      if cursor >= 3 { -> done(cursor) }
      retry(cursor + 1) with pollPolicy(max: 2) -> stopped(cursor)
    }

    final state done(n)
    final state stopped(n)
  `;

  const compiled = compile(src);
  let cur = initMachine(compiled.wasm, { cursor: 0 });
  // cursor 0 -> retry(1) waits 500ms (count=1)
  assert.equal(cur.snapshot.done, false);
  assert.equal(cur.snapshot.waiting?.timers[0].durationMs, 500);
  // cursor 1 -> count hits max: 2 -> transitions to stopped(1)!
  cur = stepMachine(compiled.wasm, cur.snapshot, { name: cur.snapshot.waiting!.timers[0].id });
  assert.equal(cur.snapshot.done, true);
  assert.equal(cur.snapshot.state, "stopped");
  assert.equal(cur.snapshot.output, 1);
});

test("4. `with caps(...)`, `with budget(...)`, `with flags(...)`, and `with seed(...)` enforce monotonic scopes and unwind", () => {
  const dir = mkdtempSync(join(tmpdir(), "st-policy-"));
  writeFileSync(join(dir, "hello.txt"), "hello world", "utf8");
  try {
    const src = `
      use fs, flags, rand

      policy readOnly = caps(fs: "ro")
      policy noFs     = caps(fs: "none")
      policy testEnv  = flags(canary: true), seed(42)

      // 1. Read works inside readOnly, write is blocked (caught via try)
      readOk = with readOnly {
        fs.read("hello.txt").text
      }
      writeBlocked = with readOnly {
        try fs.write("evil.txt", "nope")
      }
      // Monotonic: inner cannot widen outer readOnly; outer none blocks even read
      readBlocked = with readOnly {
        with noFs {
          try fs.read("hello.txt")
        }
      }
      // After exiting with readOnly, write works again!
      fs.write("after.txt", "allowed")

      // 2. Scoped flags & deterministic seed
      r1 = with testEnv {
        { flag: flags.bool("canary", false), n: rand.int(0, 100000) }
      }
      r2 = with testEnv {
        { flag: flags.bool("canary", false), n: rand.int(0, 100000) }
      }
      // Outside with testEnv, flag reverts to default false
      flagAfter = flags.bool("canary", false)

      // 3. Monotonic budget: inner cannot widen outer calls: 1
      budgetHit = with budget(calls: 1) {
        with budget(calls: 100) {
          fs.read("hello.txt")
          try fs.read("hello.txt")
        }
      }

      return {
        readOk: readOk,
        writeOk: writeBlocked.ok,
        readBlockedOk: readBlocked.ok,
        flagIn: r1.flag,
        flagAfter: flagAfter,
        sameSeededRand: r1.n == r2.n,
        budgetOk: budgetHit.ok,
      }
    `;

    const compiled = compile(src);
    const snap = initMachine(compiled.wasm, {}, { cwd: dir });
    assert.equal(snap.done, true);
    const out = snap.output as any;
    assert.equal(out.readOk, "hello world");
    assert.equal(out.writeOk, false);
    assert.equal(out.readBlockedOk, false);
    assert.equal(out.flagIn, true);
    assert.equal(out.flagAfter, false);
    assert.equal(out.sameSeededRand, true);
    assert.equal(out.budgetOk, false);
    assert.equal(readFileSync(join(dir, "after.txt"), "utf8"), "allowed");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("5. Cross-module `policy` imports (`use ./policies`), `grammar : abnf(max_bytes: ...)`, and `flow` `with` pipe policy", () => {
  const virtualModules = {
    "./policies": `
      policy fastPipe   = pipe(buffer: 2, overflow: "drop_oldest")
      policy strictHead = grammar(max_bytes: 1kb)
    `,
  };

  const src = `
    use ./policies

    grammar Line : abnf with policies.strictHead <<<abnf
      line = 1*ALPHA
    abnf>>>

    machine Producer {
      state start {
        emit out(1)
        emit out(2)
        emit out(3)
        -> done
      }
      final state done
    }

    machine Consumer {
      var seen = []
      state ready {
        on item(x) { seen = [...seen, x] }
      }
    }

    flow Pipeline {
      p = Producer()
      c = Consumer()
      p.out feeds c.item with policies.fastPipe
    }
  `;

  const compiled = compile(src, { virtualModules });
  const runner = new FlowRunner(compiled.checked.program, "Pipeline");
  const flowRes = runner.summary();
  assert.ok(flowRes.nodes.c);
  // `buffer: 2, overflow: "drop_oldest"` drops item 1 when 3 items are emitted in one burst!
  assert.deepEqual(flowRes.nodes.c.rootVars.seen, [2, 3]);
  assert.equal(flowRes.droppedPackets, 1);
});

test("6. Static checker catches wrong policy kind, unknown policy, unknown option, cycles, and informs+block pipe policy", () => {
  const wrongKind = check(parse(`
    policy tight = budget(fuel: 100)
    state s {
      retry with tight -> done
    }
    final state done
  `));
  assert.ok(wrongKind.diagnostics.some((d) => d.message.includes("Expected a 'retry' policy, got 'budget'")));

  const unknownOpt = check(parse(`
    policy bad = retry(fuel: 100)
    return 1
  `));
  assert.ok(unknownOpt.diagnostics.some((d) => d.message.includes("Unknown option 'fuel' for 'retry' policy")));

  const cyclic = check(parse(`
    policy a = b
    policy b = a
    return 1
  `));
  assert.ok(cyclic.diagnostics.some((d) => d.message.includes("Circular policy definition")));

  const badInforms = check(parse(`
    policy blocking = pipe(buffer: 8, overflow: "block")
    machine A { state s { emit out(1) -> done } final state done }
    machine B { state s { on x(v) { } } }
    flow F {
      a = A()
      b = B()
      a.out informs b.x with blocking
    }
  `));
  assert.ok(badInforms.diagnostics.some((d) => d.message.includes("cannot use overflow: \"block\"")));
});
