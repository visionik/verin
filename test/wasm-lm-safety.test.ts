import test from "node:test";
import assert from "node:assert/strict";
import { compile, evalView, initMachine } from "../src/index.ts";

test("Bet 12 (Cycle 84): JS list .pop(), .swap(), and .fill() never corrupt Safe WASM linear memory when LM is active", () => {
  const src = `
    view testSafety(s: str): record {
      // Force linear memory active via .byte() and u8[]
      b0 = s.byte(0)
      buf = u8[4]
      buf[0] = b0
      buf.fill(9)
      buf.swap(0, 3)

      // Regular JS list operations MUST NOT corrupt static string literals like "/" or "sentinel"
      xs = ["alpha", "beta", "gamma"]
      popped = xs.pop()
      xs.swap(0, 1)
      joined = xs.join("/")

      ys = [1, 2, 3]
      ys.fill(7)

      return {
        b0: b0,
        buf0: buf[0],
        popped: popped,
        joined: joined,
        sentinel: "sentinel/ok",
        ysSum: ys[0] + ys[1] + ys[2]
      }
    }
    state s { on noop {} }
  `;
  const { wasm } = compile(src, { mode: "safe" });
  const snap = initMachine(wasm).snapshot;
  const res = evalView(wasm, snap, "testSafety", ["/hello"]) as Record<string, unknown>;
  assert.equal(res.b0, 47);
  assert.equal(res.buf0, 9);
  assert.equal(res.popped, "gamma");
  assert.equal(res.joined, "beta/alpha");
  assert.equal(res.sentinel, "sentinel/ok");
  assert.equal(res.ysSum, 21);
});
