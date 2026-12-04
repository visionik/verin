import test from "node:test";
import assert from "node:assert/strict";
import {
  compile,
  initMachine,
  stepMachine,
  createLiveMachine,
  evalView,
  evalViews,
  generateTypeScriptBindings,
  runInlineTests,
  verifyWasm,
  FlowRunner,
  parse,
  check,
} from "../src/index.ts";

test("1. Read-only `view` properties evaluate live in WASM, invariants, inline tests, LiveMachine, and bindgen", () => {
  const src = `
    machine Cart {
      var items = []
      var discount = 0

      view count: int    = items.len
      view subtotal: int = items |> sum("price")
      view total: int    = subtotal - discount
      view isEmpty: bool = items.len == 0
      view label: str {
        prefix = isEmpty ? "empty" : "active"
        prefix + ":" + str(total)
      }

      invariant total >= 0

      state open {
        on add(price) {
          items = [...items, { price: price }]
        }
        on applyDiscount(amt) {
          discount = amt
        }
        on checkout -> checkedOut(total)
      }

      final state checkedOut(finalTotal)
    }

    test "views update live as events mutate private vars" {
      run = start
      assert run.isEmpty == true
      assert run.count == 0
      assert run.total == 0
      assert run.label == "empty:0"

      run.send(add(30))
      run.send(add(25))
      assert run.count == 2
      assert run.total == 55
      assert run.label == "active:55"

      run.send(applyDiscount(10))
      assert run.total == 45
      run.send(checkout)
      assert run.done == true
      assert run.output == 45
    }
  `;

  // Inline test verifies `run.total`, `run.isEmpty`, `run.label`
  const suite = runInlineTests(src);
  assert.equal(suite.failed, 0, JSON.stringify(suite.results));
  assert.equal(suite.passed, 1);

  // LiveMachine + evalView / evalViews
  const { wasm } = compile(src);
  const live = createLiveMachine(wasm);
  assert.equal(live.view("isEmpty"), true);
  assert.equal(live.view("total"), 0);
  live.step({ name: "add", args: [40] });
  assert.equal(live.view("total"), 40);
  assert.equal(live.view("label"), "active:40");
  assert.equal(evalView(wasm, live.getSnapshot(), "count"), 1);
  assert.deepEqual(evalViews(wasm, live.getSnapshot()), {
    count: 1,
    subtotal: 40,
    total: 40,
    isEmpty: false,
    label: "active:40",
  });

  // Bindgen generates strongly-typed CartViews + viewsCart
  const ts = generateTypeScriptBindings(wasm, { name: "Cart", inlineWasm: true });
  assert.ok(ts.includes("export interface CartViews"));
  assert.ok(ts.includes("readonly total: number;"));
  assert.ok(ts.includes("readonly isEmpty: boolean;"));
  assert.ok(ts.includes("readonly label: string;"));
  assert.ok(ts.includes("export function viewsCart("));

  // Static checker rejects impure views (mutating var or transitioning)
  const impure = check(parse(`
    var x = 0
    view bad: int {
      x = 1
      x
    }
    state s { on go -> done }
    final state done
  `));
  assert.ok(impure.diagnostics.some((d) => d.message.includes("must be read-only")));
});

test("2. `trait` + `has` composes Cancellable, Pausable (`-> __prev__` history), and Auditable across modules", () => {
  const virtualModules = {
    "./traits": `
      trait Cancellable {
        on cancel(reason) -> cancelled(reason)
        final state cancelled(reason)
      }

      trait Pausable {
        on pause -> paused
        state paused {
          on resume -> __prev__
        }
      }

      trait Auditable {
        var steps = 0
        view stepCount: int = steps
      }
    `,
  };

  const src = `
    use ./traits

    machine Workflow {
      has Cancellable, Pausable, Auditable

      state step1 {
        on next {
          steps += 1
        } -> step2
      }

      state step2 {
        on finish {
          steps += 1
        } -> done(steps)
      }

      final state done(total)
    }
  `;

  const { wasm } = compile(src, { virtualModules });
  const live = createLiveMachine(wasm);
  assert.equal(live.snapshot.state, "step1");

  // Pause from step1 -> resume returns to step1!
  live.step({ name: "pause" });
  assert.equal(live.snapshot.state, "paused");
  live.step({ name: "resume" });
  assert.equal(live.snapshot.state, "step1");

  // Advance to step2 -> pause -> resume returns to step2!
  live.step({ name: "next" });
  assert.equal(live.snapshot.state, "step2");
  assert.equal(live.view("stepCount"), 1);
  live.step({ name: "pause" });
  assert.equal(live.snapshot.state, "paused");
  live.step({ name: "resume" });
  assert.equal(live.snapshot.state, "step2");

  // Cancel from step2 hits Cancellable's final state!
  const res = live.step({ name: "cancel", args: ["user requested"] });
  assert.equal(res.done, true);
  assert.equal(res.snapshot.state, "cancelled");
  assert.equal(res.output, "user requested");
});

test("3. User-defined `contract` enforces behavioral compliance and powers polymorphic parameterized `flow`", () => {
  const src = `
    contract PaymentGateway {
      accepts charge(amount: int)
      emits  charged(provider: str, amount: int)
      view   healthy: bool
    }

    machine StripeGateway : PaymentGateway {
      view healthy: bool = true
      state ready {
        on charge(amount) {
          emit charged("stripe", amount)
        }
      }
    }

    machine MockGateway : PaymentGateway {
      view healthy: bool = true
      state ready {
        on charge(amount) {
          emit charged("mock", amount)
        }
      }
    }

    machine Order {
      var receipt = ""
      state open {
        on pay(amount) {
          emit req(amount)
        }
        on paid(provider, amount) {
          receipt = provider + ":" + str(amount)
        } -> complete
      }
      final state complete
    }

    flow Checkout(gw: PaymentGateway = StripeGateway()) {
      order = Order()
      order.req  feeds gw.charge
      gw.charged feeds order.paid
    }
  `;

  const prog = parse(src);
  const checked = check(prog);
  assert.equal(checked.diagnostics.filter((d) => d.severity === "error").length, 0);

  // Default binding uses StripeGateway
  const rStripe = new FlowRunner(prog, "Checkout");
  rStripe.send("order", { name: "pay", args: [99] });
  assert.equal(rStripe.summary().nodes.order.rootVars.receipt, "stripe:99");
  assert.equal(rStripe.summary().nodes.order.state, "complete");

  // Polymorphic swap binds MockGateway cleanly!
  const rMock = new FlowRunner(prog, "Checkout", { bindings: { gw: "MockGateway" } });
  rMock.send("order", { name: "pay", args: [42] });
  assert.equal(rMock.summary().nodes.order.rootVars.receipt, "mock:42");

  // Broken machine violating contract fails static check!
  const broken = check(parse(`
    contract PaymentGateway {
      accepts charge(amount: int)
      emits  charged(id: str)
      view   healthy: bool
    }
    machine BadGateway : PaymentGateway {
      state ready {
        on ping -> ready
      }
    }
  `));
  const msgs = broken.diagnostics.map((d) => d.message);
  assert.ok(msgs.some((m) => m.includes("missing handler for accepted event 'charge'")));
  assert.ok(msgs.some((m) => m.includes("never emits required event 'charged'")));
  assert.ok(msgs.some((m) => m.includes("missing required view 'healthy'")));
});

test("4. Hierarchical `run ChildMachine(...)` supports durable pause/resume, child timers, parent interrupts, and exhaustive `verifyWasm`", () => {
  const src = `
    machine HumanApproval(channel: str) {
      var notified = ""

      state waiting {
        entry { notified = channel }
        on approve(by) -> approved(by)
        on reject(why) -> rejected(why)
        after 24h      -> timedOut
      }

      final state approved(by)
      final state rejected(why)
      final state timedOut
    }

    machine ProdDeploy {
      var approvedBy = ""

      // End-to-end safety + liveness verified across BOTH parent and child states!
      invariant !(inState(deploying) && approvedBy == "")
      eventually inState(done) || inState(aborted) || inState(timedOut)

      state testing {
        on testsPassed -> review
        on testsFailed -> aborted("ci-failed")
      }

      state review {
        run HumanApproval("#releases") {
          on approved(by) {
            approvedBy = by
          } -> deploying(by)
          on rejected(why) -> aborted(why)
          on timedOut      -> timedOut
        }
        // Outer interrupt preempts the child cleanly!
        on emergencyCancel -> aborted("emergency")
      }

      state deploying(approver: str) {
        on shipped -> done(approver)
      }

      final state done(approver)
      final state aborted(why)
      final state timedOut
    }
  `;

  const { wasm } = compile(src);

  // Path A: happy path through child HumanApproval -> approved("alice") -> deploying -> done
  let cur = initMachine(wasm);
  assert.equal(cur.snapshot.state, "testing");
  cur = stepMachine(wasm, cur.snapshot, { name: "testsPassed" });
  assert.equal(cur.snapshot.state, "review__waiting");
  assert.equal(cur.snapshot.rootVars.__sub_review__notified, "#releases");

  // Durable JSON round-trip while paused inside child state!
  const restored = JSON.parse(JSON.stringify(cur.snapshot));
  cur = stepMachine(wasm, restored, { name: "approve", args: ["alice"] });
  assert.equal(cur.snapshot.state, "deploying");
  assert.equal(cur.snapshot.rootVars.approvedBy, "alice");
  cur = stepMachine(wasm, cur.snapshot, { name: "shipped" });
  assert.equal(cur.done, true);
  assert.equal(cur.output, "alice");

  // Path B: child 24h timer fires -> parent handles `on timedOut -> timedOut`!
  let cur2 = initMachine(wasm);
  cur2 = stepMachine(wasm, cur2.snapshot, { name: "testsPassed" });
  const timer = cur2.snapshot.waiting!.timers[0];
  assert.equal(timer.durationMs, 24 * 60 * 60 * 1000);
  cur2 = stepMachine(wasm, cur2.snapshot, { name: timer.id });
  assert.equal(cur2.done, true);
  assert.equal(cur2.snapshot.state, "timedOut");

  // Path C: outer parent interrupt (`emergencyCancel`) preempts child cleanly!
  let cur3 = initMachine(wasm);
  cur3 = stepMachine(wasm, cur3.snapshot, { name: "testsPassed" });
  cur3 = stepMachine(wasm, cur3.snapshot, { name: "emergencyCancel" });
  assert.equal(cur3.done, true);
  assert.equal(cur3.snapshot.state, "aborted");
  assert.equal(cur3.output, "emergency");

  // Path D: exhaustive BFS formal verification proves BOTH safety & liveness across parent + child!
  const ver = verifyWasm(wasm, {
    eventArgs: { approve: ["alice"], reject: ["no"] },
  });
  assert.equal(ver.ok, true, JSON.stringify(ver.counterexample));
  assert.ok(ver.statesExplored >= 5);
});
