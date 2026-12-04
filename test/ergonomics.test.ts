import test from "node:test";
import assert from "node:assert/strict";
import { compile, CompileError, initMachine, stepMachine } from "../src/index.ts";

test("1. optional chaining (?.), record/list spread (...), string keys, and negative indexing", () => {
  const src = `
base = { host: "api.local", "X-Env": "prod" }
cfg = { ...base, port: 443, host: "override.local" }
nums = [1, 2]
more = [...nums, 3, 4]

user = { profile: { name: "Ada" } }
missing = null

return {
  cfg: cfg,
  more: more,
  lastNum: more[-1],
  lastChar: "hello"[-1],
  foundName: user?.profile?.name ?? "anon",
  fallbackName: missing?.profile?.name ?? "anon",
}
`;

  const { wasm } = compile(src);
  const res = initMachine(wasm);
  assert.deepEqual(res.output, {
    cfg: { host: "override.local", "X-Env": "prod", port: 443 },
    more: [1, 2, 3, 4],
    lastNum: 4,
    lastChar: "o",
    foundName: "Ada",
    fallbackName: "anon",
  });
});

test("2. agent-efficiency pipe verbs: select, group, sum, min, max, any, all, dropWhile, flat, chunk, reverse, keys/values/entries", () => {
  const src = `
rows = [
  { team: "core", name: "a", score: 10, secretNote: "x" },
  { team: "core", name: "b", score: 20, secretNote: "y" },
  { team: "edge", name: "c", score: 5,  secretNote: "z" },
]

slim = rows |> select("name", "score")
grouped = rows |> group(.team)
totalScore = rows |> sum("score")
hasHigh = rows |> any(.score >= 20)
allPositive = rows |> all(.score > 0)
afterDrop = 0..6 |> dropWhile(. < 3)
nested = [[1, 2], [3, 4]] |> flat
chunks = 0..5 |> chunk(2)
rev = [1, 2, 3] |> reverse
recKeys = { a: 1, b: 2 } |> keys
recVals = { a: 1, b: 2 } |> values

return {
  slim: slim,
  coreCount: grouped.core.len,
  edgeCount: grouped.edge.len,
  totalScore: totalScore,
  minScore: [10, 20, 5] |> min,
  maxScore: [10, 20, 5] |> max,
  hasHigh: hasHigh,
  allPositive: allPositive,
  afterDrop: afterDrop,
  nested: nested,
  chunks: chunks,
  rev: rev,
  recKeys: recKeys,
  recVals: recVals,
  replaced: "foo-bar-foo".replace("foo", "baz"),
}
`;

  const { wasm } = compile(src);
  const res = initMachine(wasm);
  assert.deepEqual(res.output, {
    slim: [
      { name: "a", score: 10 },
      { name: "b", score: 20 },
      { name: "c", score: 5 },
    ],
    coreCount: 2,
    edgeCount: 1,
    totalScore: 35,
    minScore: 5,
    maxScore: 20,
    hasHigh: true,
    allPositive: true,
    afterDrop: [3, 4, 5],
    nested: [1, 2, 3, 4],
    chunks: [[0, 1], [2, 3], [4]],
    rev: [3, 2, 1],
    recKeys: ["a", "b"],
    recVals: [1, 2],
    replaced: "baz-bar-baz",
  });
});

test("3. CompileError formats pretty source line + caret pointer for fast human & agent debugging", () => {
  const badSrc = `var x = 1
fs.write("a.txt", "boom")
return x
`;
  let errMsg = "";
  try {
    compile(badSrc);
  } catch (err) {
    assert.ok(err instanceof CompileError);
    errMsg = err.message;
  }
  assert.match(errMsg, /2 \| fs\.write\("a\.txt", "boom"\)/);
  assert.match(errMsg, /\^/);
  assert.match(errMsg, /without 'use fs'/);
});

test("4. Parser allows newline before else in both if statements and if expressions", () => {
  const src = `
fn classify(n: int): str {
  label = ""
  if n < 0 {
    label = "neg"
  }
  else if n == 0 {
    label = "zero"
  }
  else {
    label = "pos"
  }
  return label
}

val = if 2 > 5 {
  "big"
}
else {
  "small"
}

return {
  a: classify(-3),
  b: classify(0),
  c: classify(7),
  val: val,
}
`;
  const { wasm } = compile(src);
  const res = initMachine(wasm);
  assert.deepEqual(res.output, { a: "neg", b: "zero", c: "pos", val: "small" });
});

test("5. parallel/race accept optional '=' before inline region blocks and treat 'err' as a failure final state", () => {
  const src = `
state hunting {
  race {
    primary = {
      state waiting {
        on p_ok(price: int) -> done(price)
        on p_err(msg: str) -> err(msg)
      }
      final state done(price: int)
      final state err(msg: str)
    }
    backup = {
      state waiting {
        on b_ok(price: int) -> done(price)
        on b_err(msg: str) -> err(msg)
      }
      final state done(price: int)
      final state err(msg: str)
    }
  } {
    on won(winner, value) -> won({ winner: winner, price: value })
    on all_failed(errors) -> failed(errors)
  }
}
final state won(out)
final state failed(errors)
`;
  const { wasm } = compile(src);
  // Case A: primary fails with 'err', backup succeeds -> backup wins
  let s = initMachine(wasm, {});
  s = stepMachine(wasm, s.snapshot, { name: "p_err", args: ["timeout"] });
  assert.equal(s.done, false);
  s = stepMachine(wasm, s.snapshot, { name: "b_ok", args: [42] });
  assert.equal(s.done, true);
  assert.equal(s.snapshot.state, "won");
  assert.deepEqual(s.output, { winner: "backup", price: 42 });

  // Case B: both reach 'err' -> transitions to failed
  let s2 = initMachine(wasm, {});
  s2 = stepMachine(wasm, s2.snapshot, { name: "p_err", args: ["p_down"] });
  s2 = stepMachine(wasm, s2.snapshot, { name: "b_err", args: ["b_down"] });
  assert.equal(s2.done, true);
  assert.equal(s2.snapshot.state, "failed");
  assert.deepEqual(s2.output, { primary: "p_down", backup: "b_down" });
});

test("6. Region-level exit hooks in parallel/race inline regions and bytes.from/.append/.build aliases", () => {
  const raceSrc = `
var cancelled = []
state quote {
  race {
    primary {
      state waiting {
        on p_ok(price: int) -> ok(price)
        on p_err(msg: str) -> failed(msg)
      }
      exit { cancelled = [...cancelled, "primary_exit"] }
      final state ok(price: int)
      final state failed(msg: str)
    }
    backup {
      state waiting {
        on b_ok(price: int) -> ok(price)
        on b_err(msg: str) -> failed(msg)
      }
      exit { cancelled = [...cancelled, "backup_exit"] }
      final state ok(price: int)
      final state failed(msg: str)
    }
  } {
    on won(winner, price) -> priced({ winner: winner, price: price })
    on all_failed(errs) -> failed(errs)
  }
}
final state priced(out)
final state failed(errs)
`;
  const { wasm: wRace } = compile(raceSrc);
  let r = initMachine(wRace, {});
  r = stepMachine(wRace, r.snapshot, { name: "p_ok", args: [19] });
  assert.equal(r.done, true);
  assert.equal(r.snapshot.state, "priced");
  assert.deepEqual(r.output, { winner: "primary", price: 19 });
  assert.ok((r.snapshot.rootVars.cancelled as string[]).includes("backup_exit"));

  const bytesSrc = `
fn build_hello(): str {
  bb = bytes.builder(cap: 16)
  bb.append(bytes.from("HE"))
  bb.append(bytes("LLO"))
  return bb.finish().toString()
}
return build_hello()
`;
  const { wasm: wBytes } = compile(bytesSrc);
  const bRes = initMachine(wBytes, {});
  assert.equal(bRes.output, "HELLO");

  // Shorthand inline parallel regions (no explicit inner state or final state declarations)
  const shorthandSrc = `
var exits = []
state preflight {
  parallel {
    sec {
      on sec_pass(score: int) -> ok(score)
      on sec_fail(why: str) -> failed(why)
      exit { exits = [...exits, "sec_exit"] }
    }
    qa {
      on qa_pass(n: int) -> ok(n)
      on qa_fail(why: str) -> failed(why)
      exit { exits = [...exits, "qa_exit"] }
    }
  } {
    on all_done(s, q) -> review({ sec: s, qa: q })
    on any_failed(who, err) -> aborted(who + ":" + err)
  }
}
final state review(out)
final state aborted(reason)
`;
  const { wasm: wShort } = compile(shorthandSrc);
  let p = initMachine(wShort, {});
  p = stepMachine(wShort, p.snapshot, { name: "sec_pass", args: [99] });
  assert.equal(p.done, false);
  p = stepMachine(wShort, p.snapshot, { name: "qa_pass", args: [7] });
  assert.equal(p.done, true);
  assert.equal(p.snapshot.state, "review");
  assert.deepEqual(p.output, { sec: 99, qa: 7 });
  assert.ok((p.snapshot.rootVars.exits as string[]).includes("sec_exit"));
  assert.ok((p.snapshot.rootVars.exits as string[]).includes("qa_exit"));
});

test("6. 0-arg pipe sort, sort(desc: true), builtin sort(), tuple-key sort, and 0-arg tally", () => {
  const src = `
return {
  alpha: ["webhooks", "invoices", "payments"] |> sort,
  descNums: [3, 1, 2] |> sort(desc: true),
  builtinSorted: sort(["b", "a", "c"]),
  tupleSorted: [{ p: "b", n: 2 }, { p: "a", n: 10 }, { p: "a", n: 2 }] |> sort([.p, .n]),
  tallied: ["a", "b", "a"] |> tally,
}
`;
  const { wasm } = compile(src);
  const res = initMachine(wasm);
  assert.deepEqual(res.output, {
    alpha: ["invoices", "payments", "webhooks"],
    descNums: [3, 2, 1],
    builtinSorted: ["a", "b", "c"],
    tupleSorted: [
      { p: "a", n: 2 },
      { p: "a", n: 10 },
      { p: "b", n: 2 },
    ],
    tallied: [
      { key: "a", n: 2 },
      { key: "b", n: 1 },
    ],
  });
});
