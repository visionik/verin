// Reference JavaScript hierarchical statechart interpreter for checkout & recovery (MIT License)
// Models W3C SCXML / XState v5 compound states, deep history, eventless transitions, and internal raise queue.

export function createOrderMachine() {
  const ctx = {
    state: "active.cart",
    done: false,
    deepHistory: "active.cart",
    items: 0,
    cents: 0,
    paid: false,
    retries: 0,
    errCount: 0,
    receipt: 0,
  };
  const internalQ = [];

  function enter(target) {
    if (target === "active.checkout") {
      ctx.state = "active.checkout.payment";
      return;
    }
    if (target === "active.checkout.confirm") {
      ctx.state = "active.checkout.confirm";
      if (ctx.paid) {
        ctx.receipt = ctx.cents;
        ctx.state = "shipped";
        ctx.done = true;
      }
      return;
    }
    ctx.state = target;
    if (target === "shipped" || target === "cancelled") {
      ctx.done = true;
    }
  }

  function handleOne(event, arg) {
    if (ctx.done) return false;
    const s = ctx.state;
    if (s === "active.cart") {
      if (event === "add_item") {
        if (arg > 0) {
          ctx.items += 1;
          ctx.cents += arg;
        }
        return true;
      }
      if (event === "checkout" && ctx.items > 0) {
        enter("active.checkout");
        return true;
      }
    } else if (s === "active.checkout.payment") {
      if (event === "pay_ok") {
        ctx.paid = true;
        enter("active.checkout.confirm");
        return true;
      }
      if (event === "pay_fail") {
        ctx.retries += 1;
        internalQ.push("err.payment");
        return true;
      }
    } else if (s === "on_hold") {
      if (event === "resume") {
        enter(ctx.deepHistory);
        return true;
      }
      if (event === "cancel") {
        enter("cancelled");
        return true;
      }
      return false;
    }

    // Inherited handlers on compound `active`
    if (s.startsWith("active.")) {
      if (event.startsWith("err.")) {
        ctx.errCount += 1;
        return true;
      }
      if (event === "hold") {
        ctx.deepHistory = s;
        enter("on_hold");
        return true;
      }
      if (event === "cancel" || event === "expire") {
        ctx.deepHistory = s;
        enter("cancelled");
        return true;
      }
    }
    return false;
  }

  function send(event, arg = 0) {
    const ok = handleOne(event, arg);
    while (internalQ.length > 0) {
      const next = internalQ.shift();
      handleOne(next, 0);
    }
    return ok;
  }

  function summary() {
    return {
      state: ctx.state,
      done: ctx.done,
      items: ctx.items,
      cents: ctx.cents,
      paid: ctx.paid,
      retries: ctx.retries,
      errCount: ctx.errCount,
      receipt: ctx.receipt,
    };
  }

  return { send, summary };
}

export function runOrderSequence(prices) {
  const m = createOrderMachine();
  for (let i = 0; i < prices.length; i++) {
    m.send("add_item", prices[i]);
  }
  m.send("checkout");
  m.send("pay_fail");
  m.send("hold");
  m.send("resume");
  m.send("pay_ok");
  return m.summary();
}
