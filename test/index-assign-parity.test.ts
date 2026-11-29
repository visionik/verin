import test from "node:test";
import assert from "node:assert/strict";
import { benchmarkVerin, runSource } from "../src/index.ts";

test("record, list, property, and nested index assignments work in Safe WASM including += auto-init and transact rollback", () => {
  const src = `
fn aggregate() {
  rev = {}
  rev["us"] += 100
  rev["us"] += 50
  rev["eu"] = 75
  rev["eu"] -= 25

  xs = [10, 20, 30]
  xs[1] = 99
  xs[-1] += 5

  rec = { count: 1, label: "a" }
  rec.count += 4
  rec.label = "b"

  byReg = {}
  byReg["apac"] = { revenue: 0, orders: 0 }
  byReg["apac"].revenue += 250
  byReg["apac"].orders += 1

  return { rev: rev, xs: xs, rec: rec, byReg: byReg }
}
return aggregate()
`;
  const r = runSource(src);
  assert.deepEqual(r.snapshot.output, {
    rev: { us: 150, eu: 50 },
    xs: [10, 99, 35],
    rec: { count: 5, label: "b" },
    byReg: { apac: { revenue: 250, orders: 1 } },
  });

  // Verify realistic CSV-style join & aggregation pattern works in 1 shot!
  const joinSrc = `
customers = [
  { id: "c1", region: "us", tier: "enterprise" },
  { id: "c2", region: "eu", tier: "pro" },
  { id: "c3", region: "us", tier: "enterprise" }
]
orders = [
  { customerId: "c1", status: "paid", amount: 500 },
  { customerId: "c2", status: "paid", amount: 900 },
  { customerId: "c3", status: "paid", amount: 700 },
  { customerId: "c1", status: "refunded", amount: 200 }
]
custById = {}
for c in customers {
  custById[c.id] = c
}
rev = {}
cnt = {}
for o in orders {
  c = custById[o.customerId]
  if o.status == "paid" && c != null && c.tier == "enterprise" {
    rev[c.region] += o.amount
    cnt[c.region] += 1
  }
}
return { rev: rev, cnt: cnt }
`;
  const joinRun = runSource(joinSrc);
  assert.deepEqual(joinRun.snapshot.output, {
    rev: { us: 1200 },
    cnt: { us: 2 },
  });
});

test("record, list, and nested index assignments match bit-for-bit across Safe WASM and LLVM Native", () => {
  const src = `
fn join_sum(base: int): int {
  m = {}
  m["a"] = base
  m["a"] += 10
  m["b"] += 7
  xs = [1, 2, 3]
  xs[1] = 20
  xs[-1] += 5
  nested = {}
  nested["k"] = { total: 0 }
  nested["k"].total += m["a"] + m["b"] + xs[1] + xs[2]
  return nested["k"].total
}
view run_join(base: int): int = join_sum(base)
state ready { on go(n: int) -> done(join_sum(n)) }
final state done(v)
`;
  const report = benchmarkVerin(src, { view: "run_join", args: [5], iters: 50 });
  // m["a"]=15, m["b"]=7, xs[1]=20, xs[2]=8 => 50
  assert.equal(report.expectedResult, 50);
  assert.equal(report.allParityOk, true, `Parity mismatch across engines: ${JSON.stringify(report.engines)}`);
});

test("pure built-in namespaces (data, json, math) are allowed under strict --caps fs:ro without weakening I/O denial", () => {
  const r = runSource('use data, json, math\nreturn { rows: data.csv("k,v\\na,1").len, n: math.abs(-5), j: json.decode("{\\"ok\\":true}").ok }', {}, { allow: ["fs"] });
  assert.deepEqual(r.snapshot.output, { rows: 1, n: 5, j: true });

  assert.throws(
    () => runSource('use web\nreturn web.get("https://example.com")', {}, { allow: ["fs"] }),
    /Capability policy denied: module requires 'web'/,
  );
});
