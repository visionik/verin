import test from "node:test";
import assert from "node:assert/strict";
import { compile, CompileError, initMachine } from "../src/index.ts";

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

slim = rows | select("name", "score")
grouped = rows | group(.team)
totalScore = rows | sum("score")
hasHigh = rows | any(.score >= 20)
allPositive = rows | all(.score > 0)
afterDrop = 0..6 | dropWhile(. < 3)
nested = [[1, 2], [3, 4]] | flat
chunks = 0..5 | chunk(2)
rev = [1, 2, 3] | reverse
recKeys = { a: 1, b: 2 } | keys
recVals = { a: 1, b: 2 } | values

return {
  slim: slim,
  coreCount: grouped.core.len,
  edgeCount: grouped.edge.len,
  totalScore: totalScore,
  minScore: [10, 20, 5] | min,
  maxScore: [10, 20, 5] | max,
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
