import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  compile,
  createLiveMachine,
  evalView,
  generateTypeScriptBindings,
  initMachine,
  runInlineTests,
  stepMachine,
  verifyWasm,
} from "../src/index.ts";

test("1. State-level, machine-level, and handler-level durable `under` policies inherit & unwind cleanly", () => {
  const dir = mkdtempSync(join(tmpdir(), "ss-v03-under-"));
  writeFileSync(join(dir, "info.txt"), "hello-ro\n", "utf8");
  try {
    // A) State-level `under prod` inherits retry policy AND caps(fs: "ro"), and unwinds on transition out!
    const src = `
      use fs
      policy readOnly  = caps(fs: "ro")
      policy fastRetry = retry(after: 1s, backoff: 2x, cap: 8s, max: 3)
      policy prod      = readOnly, fastRetry

      var attempts = 0
      var content = ""

      state syncing under prod {
        repeat {
          attempts = attempts + 1
          content = fs.read("info.txt")?.text
          until attempts >= 2
          retry
        } else {
          -> failed
        }
        on try_write {
          fs.write("blocked.txt", "nope")
        }
        on proceed -> writable
      }

      state writable {
        entry {
          fs.write("allowed.txt", "ok")
        }
        -> done(content)
      }

      final state done(out)
      final state failed
    `;
    const { wasm } = compile(src);
    let cur = initMachine(wasm, {}, { cwd: dir });
    // First attempt ran; repeat scheduled 1s retry inherited from state-level `under prod`!
    assert.equal(cur.done, false);
    assert.equal(cur.snapshot.rootVars.attempts, 1);
    const timer = cur.snapshot.waiting?.timers[0];
    assert.ok(timer, "expected inherited retry timer");
    assert.equal(timer.durationMs, 1000);

    // Fire timer -> second attempt succeeds -> stays in syncing waiting for `try_write` or `proceed`
    cur = stepMachine(wasm, cur.snapshot, { name: timer.id, args: [] }, { cwd: dir });
    assert.equal(cur.snapshot.rootVars.attempts, 2);

    // Writing inside `state syncing under prod` is blocked by `caps(fs: "ro")`
    assert.throws(
      () => stepMachine(wasm, cur.snapshot, { name: "try_write", args: [] }, { cwd: dir }),
      /read-only|fs|caps/i,
    );

    // Transitioning OUT to `writable` unwinds `prod`, so `fs.write` succeeds!
    cur = stepMachine(wasm, cur.snapshot, { name: "proceed", args: [] }, { cwd: dir });
    assert.equal(cur.done, true);
    assert.equal(cur.snapshot.state, "done");
    assert.equal(cur.output, "hello-ro\n");

    // B) Machine-level `machine M under caps(fs: "ro")` + handler-level monotonic tightening
    const machineSrc = `
      use fs
      policy ro = caps(fs: "ro")
      machine Reader under ro {
        state ready {
          on peek under budget(calls: 1) {
            a = fs.read("info.txt")?.text
            b = fs.read("info.txt")?.text
            -> done(a + b)
          }
          on write_fail {
            fs.write("x.txt", "no")
          }
        }
        final state done(out)
      }
    `;
    const { wasm: mWasm } = compile(machineSrc);
    const m0 = initMachine(mWasm, {}, { cwd: dir });
    assert.throws(
      () => stepMachine(mWasm, m0.snapshot, { name: "write_fail", args: [] }, { cwd: dir }),
      /read-only|fs|caps/i,
    );
    assert.throws(
      () => stepMachine(mWasm, m0.snapshot, { name: "peek", args: [] }, { cwd: dir }),
      /budget|calls/i,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("2. List match destructuring supports [], [a, b], [head, ...tail], nested records, and transition arms", () => {
  const src = `
    fn route_cmd(argv: list): str {
      return match argv {
        []                        => "usage"
        ["help"]                  => "help-text"
        ["status", env]           => "status:" + env
        ["deploy", env, ...flags] => "deploy:" + env + ":" + str(flags.len)
        [unknown, ..._]           => "unknown:" + unknown
      }
    }

    fn sum_prices(items: list): int {
      return match items {
        []                   => 0
        [{ price }, ...rest] => price + sum_prices(rest)
        [_, ...rest]         => sum_prices(rest)
      }
    }

    var results = []
    var total_price = 0
    var current_job = null
    var queued_jobs = []

    state ready {
      entry {
        results = [
          route_cmd([]),
          route_cmd(["help"]),
          route_cmd(["status", "prod"]),
          route_cmd(["deploy", "staging", "--dry-run", "--force"]),
          route_cmd(["bogus", "x"]),
        ]
        total_price = sum_prices([{ price: 10 }, { name: "freebie" }, { price: 25 }, { price: 5 }])
      }
      on batch(jobs: list) {
        match jobs {
          []                -> idle
          [only]            -> running(only, [])
          [next, ...queued] -> running(next, queued)
        }
      }
    }

    state running(job, rest) {
      entry {
        current_job = job
        queued_jobs = rest
      }
      on finish {
        match queued_jobs {
          []                -> idle
          [next, ...more]   -> running(next, more)
        }
      }
    }

    final state idle
  `;
  const { wasm } = compile(src);
  let r = initMachine(wasm, {});
  assert.deepEqual(r.snapshot.rootVars.results, [
    "usage",
    "help-text",
    "status:prod",
    "deploy:staging:2",
    "unknown:bogus",
  ]);
  assert.equal(r.snapshot.rootVars.total_price, 40);

  // Batch with 3 jobs pops head, keeps tail
  r = stepMachine(wasm, r.snapshot, { name: "batch", args: [["j1", "j2", "j3"]] });
  assert.equal(r.snapshot.state, "running");
  assert.equal(r.snapshot.rootVars.current_job, "j1");
  assert.deepEqual(r.snapshot.rootVars.queued_jobs, ["j2", "j3"]);

  r = stepMachine(wasm, r.snapshot, { name: "finish", args: [] });
  assert.equal(r.snapshot.rootVars.current_job, "j2");
  assert.deepEqual(r.snapshot.rootVars.queued_jobs, ["j3"]);

  r = stepMachine(wasm, r.snapshot, { name: "finish", args: [] });
  assert.equal(r.snapshot.rootVars.current_job, "j3");
  assert.deepEqual(r.snapshot.rootVars.queued_jobs, []);

  r = stepMachine(wasm, r.snapshot, { name: "finish", args: [] });
  assert.equal(r.done, true);
  assert.equal(r.snapshot.state, "idle");
});

test("3. Parameterized views compile to WASM, work in guards/tests/LiveMachine/evalView/bindgen, and enforce purity", () => {
  const src = `
    machine Inventory {
      var stock = { tea: 10, coffee: 3 }
      var reserved = { tea: 2 }

      view sku_count: int = stock |> keys |> len
      view qty(sku: str): int = stock[sku] ?? 0
      view available(sku: str): int = qty(sku) - (reserved[sku] ?? 0)
      view can_fill(sku: str, n: int): bool = n > 0 && available(sku) >= n
      view low_stock(threshold: int = 5): list {
        stock
          |> entries
          |> where(e => available(e.key) <= threshold)
          |> map(e => e.key)
      }

      state ready {
        on reserve_tea(n: int) when can_fill("tea", n) {
          reserved = { ...reserved, tea: (reserved.tea ?? 0) + n }
        }
        on close -> closed
      }

      final state closed
    }

    test "parameterized views work inside inline tests" {
      run = start Inventory
      assert run.sku_count == 2
      assert run.qty("tea") == 10
      assert run.available("tea") == 8
      assert run.can_fill("tea", 8) == true
      assert run.can_fill("tea", 9) == false
      assert run.low_stock().has("coffee")
      assert !run.low_stock().has("tea")
      assert run.low_stock(8).has("tea")

      bad = run.send(reserve_tea(10))
      assert !bad.ok
      ok = run.send(reserve_tea(3))
      assert ok.ok
      assert run.available("tea") == 5
    }
  `;

  // Inline tests pass
  const suite = runInlineTests(src);
  assert.equal(suite.failed, 0, JSON.stringify(suite.results));
  assert.equal(suite.passed, 1);

  // LiveMachine + evalView + bindgen
  const { wasm } = compile(src);
  const live = createLiveMachine(wasm, {});
  assert.equal(live.view("qty", "tea"), 10);
  assert.equal(live.view("available", "tea"), 8);
  assert.equal(live.view("can_fill", "tea", 5), true);
  assert.deepEqual(live.view("low_stock"), ["coffee"]);
  assert.deepEqual(live.view("low_stock", 8), ["tea", "coffee"]);

  assert.equal(evalView(wasm, live.getSnapshot(), "qty", ["coffee"]), 3);
  assert.equal(evalView(wasm, live.getSnapshot(), "sku_count"), 2);

  // Bindgen emits strongly typed view functions!
  const ts = generateTypeScriptBindings(wasm, { name: "Inventory" });
  assert.ok(ts.includes("export function viewQty(snapshot: Snapshot, sku: string, options?: HostOptions): number"));
  assert.ok(ts.includes("export function viewCanFill(snapshot: Snapshot, sku: string, n: number, options?: HostOptions): boolean"));
  assert.ok(ts.includes("export function viewLowStock(snapshot: Snapshot, threshold?: number, options?: HostOptions): unknown"));

  // Impure parameterized view rejected at compile time!
  const impure = `
    var stock = 0
    view bad(x: int): int {
      stock = x
      return stock
    }
    state a { -> b }
    final state b
  `;
  assert.throws(() => compile(impure), /read-only|mutate var/i);
});

test("4. Durable statechart `parallel` supports `run Machine(...)` & inline regions, interleavings, cancellation, and verifyWasm", () => {
  const src = `
    machine SecurityScan(repo: str) {
      state scanning {
        on sec_pass(score: int) -> ok({ repo: repo, score: score })
        on sec_fail(why: str)   -> failed(why)
        exit { exits = [...exits, "sec_exit"] }
      }
      final state ok(out)
      final state failed(why: str)
    }

    machine DeployPipeline {
      var exits = []
      var done_flag = false
      invariant !(inState(review) && !done_flag)
      eventually inState(review) || inState(aborted) || inState(timed_out)

      state preflight {
        parallel {
          sec = run SecurityScan("acme/api")
          qa {
            state running {
              on qa_pass(n: int)  -> passed(n)
              on qa_fail(why: str) -> failed(why)
              exit { exits = [...exits, "qa_exit"] }
            }
            final state passed(n: int)
            final state failed(why: str)
          }
        } {
          on all_done(sec_out, qa_out) {
            done_flag = true
            -> review({ sec: sec_out, qa: qa_out })
          }
          on any_failed(who, err) -> aborted(who + ":" + err)
          after 10m               -> timed_out
        }
      }

      final state review(report)
      final state aborted(reason)
      final state timed_out
    }
  `;

  const { wasm, mermaid } = compile(src);
  assert.ok(mermaid.includes("preflight__scanning__running"));

  // Interleaving A: sec finishes first, pause/serialize snapshot, then qa finishes!
  let a = initMachine(wasm, {});
  assert.equal(a.snapshot.state, "preflight__scanning__running");
  a = stepMachine(wasm, a.snapshot, { name: "sec_pass", args: [98] });
  assert.equal(a.done, false);
  assert.equal(a.snapshot.state, "preflight__done__running");
  // Round-trip snapshot through JSON to prove full durability mid-parallel!
  const savedSnap = JSON.parse(JSON.stringify(a.snapshot));
  a = stepMachine(wasm, savedSnap, { name: "qa_pass", args: [42] });
  assert.equal(a.done, true);
  assert.equal(a.snapshot.state, "review");
  assert.deepEqual(a.output, { sec: { repo: "acme/api", score: 98 }, qa: 42 });

  // Interleaving B: qa finishes first, then sec finishes!
  let b = initMachine(wasm, {});
  b = stepMachine(wasm, b.snapshot, { name: "qa_pass", args: [7] });
  assert.equal(b.snapshot.state, "preflight__scanning__done");
  b = stepMachine(wasm, b.snapshot, { name: "sec_pass", args: [100] });
  assert.equal(b.done, true);
  assert.equal(b.snapshot.state, "review");
  assert.deepEqual(b.output, { sec: { repo: "acme/api", score: 100 }, qa: 7 });

  // Failure cancellation: sec fails -> runs qa's exit hook AND transitions to aborted!
  let c = initMachine(wasm, {});
  c = stepMachine(wasm, c.snapshot, { name: "sec_fail", args: ["vuln"] });
  assert.equal(c.done, true);
  assert.equal(c.snapshot.state, "aborted");
  assert.equal(c.output, "sec:vuln");
  assert.ok((c.snapshot.rootVars.exits as string[]).includes("qa_exit"));
  assert.ok((c.snapshot.rootVars.exits as string[]).includes("sec_exit"));

  // Exhaustive formal BFS verification across ALL interleavings!
  const v = verifyWasm(wasm, { maxDepth: 10, maxStates: 500 });
  assert.equal(v.ok, true, JSON.stringify(v));
  assert.ok(v.statesExplored >= 4);
});

test("5. Durable statechart `race` picks first winner, cancels loser exit hook, and handles all_failed", () => {
  const src = `
    var cancelled = []

    state quote {
      race {
        primary {
          state fetching {
            on p_ok(price: int) -> ok(price)
            on p_err(msg: str)  -> failed(msg)
            exit { cancelled = [...cancelled, "primary_exit"] }
          }
          final state ok(price: int)
          final state failed(msg: str)
        }
        backup {
          state fetching {
            on b_ok(price: int) -> ok(price)
            on b_err(msg: str)  -> failed(msg)
            exit { cancelled = [...cancelled, "backup_exit"] }
          }
          final state ok(price: int)
          final state failed(msg: str)
        }
      } {
        on won(winner, price) -> priced({ winner: winner, price: price })
        on all_failed(errs)   -> failed(errs)
      }
    }

    final state priced(out)
    final state failed(errs)
  `;
  const { wasm } = compile(src);

  // Primary wins immediately -> backup cancelled!
  let r1 = initMachine(wasm, {});
  r1 = stepMachine(wasm, r1.snapshot, { name: "p_ok", args: [19] });
  assert.equal(r1.done, true);
  assert.equal(r1.snapshot.state, "priced");
  assert.deepEqual(r1.output, { winner: "primary", price: 19 });
  assert.ok((r1.snapshot.rootVars.cancelled as string[]).includes("backup_exit"));

  // Primary fails -> backup still wins!
  let r2 = initMachine(wasm, {});
  r2 = stepMachine(wasm, r2.snapshot, { name: "p_err", args: ["503"] });
  assert.equal(r2.done, false);
  r2 = stepMachine(wasm, r2.snapshot, { name: "b_ok", args: [22] });
  assert.equal(r2.done, true);
  assert.equal(r2.snapshot.state, "priced");
  assert.deepEqual(r2.output, { winner: "backup", price: 22 });

  // Both fail -> all_failed receives both error reasons!
  let r3 = initMachine(wasm, {});
  r3 = stepMachine(wasm, r3.snapshot, { name: "p_err", args: ["timeout"] });
  r3 = stepMachine(wasm, r3.snapshot, { name: "b_err", args: ["down"] });
  assert.equal(r3.done, true);
  assert.equal(r3.snapshot.state, "failed");
  assert.deepEqual(r3.output, { primary: "timeout", backup: "down" });
});

test("6. Expression-level `parallel`/`race`, pipeline `|> par(...)`, and static zero-data-race checker", () => {
  const src = `
    policy bounded = concurrency(limit: 4), budget(fuel: 100000)

    fn compute_a(): int = 20 + 2
    fn compute_b(): int = 10 * 3
    fn always_fail(): int {
      fail("boom")?
      return 0
    }

    state run_all {
      // Heterogeneous expression parallel
      par_res = parallel {
        a = compute_a()
        b = compute_b()
      } under bounded

      // Heterogeneous expression race (first branch fails via fail(), second branch wins!)
      race_res = race {
        broken = always_fail()
        steady = compute_b()
      } under bounded

      // Homogeneous pipe par with concurrency policy (preserves deterministic order)
      doubled = [1, 2, 3, 4] |> par(x => x * 10) under bounded

      -> done({ par: par_res, race: race_res, doubled: doubled })
    }

    final state done(out)
  `;
  const { wasm } = compile(src);
  const res = initMachine(wasm, {});
  assert.equal(res.done, true);
  assert.deepEqual(res.output, {
    par: { a: 22, b: 30 },
    race: { winner: "steady", value: 30 },
    doubled: [10, 20, 30, 40],
  });

  // Static zero-data-race check rejects mutating outer durable var inside parallel/race/par!
  const racyParallel = `
    var counter = 0
    state bad {
      res = parallel {
        a = sandbox { counter = 1 }
        b = sandbox { counter = 2 }
      }
      -> done(res)
    }
    final state done(out)
  `;
  assert.throws(() => compile(racyParallel), /Cannot mutate outer var 'counter'/i);

  const racyPar = `
    var counter = 0
    state bad {
      xs = [1, 2] |> par(x => sandbox { counter = x })
      -> done(xs)
    }
    final state done(out)
  `;
  assert.throws(() => compile(racyPar), /Cannot mutate outer var 'counter'/i);
});
