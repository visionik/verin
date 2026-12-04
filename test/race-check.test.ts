import test from "node:test";
import assert from "node:assert/strict";
import { compile } from "../src/index.ts";
import { initMachine } from "../src/host.ts";

function assertCompileError(src: string, pattern: RegExp) {
  assert.throws(
    () => compile(src),
    (err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      assert.match(msg, pattern);
      return true;
    },
  );
}

test("1. Direct durable var mutation rejected in parallel, race, and |> par(...)", () => {
  assertCompileError(
    `
var hits = 0
state s {
  entry {
    r = parallel {
      a = try { hits += 1; return 1 }
      b = try { return 2 }
    }
    -> done(r)
  }
}
final state done(out)
`,
    /Cannot mutate outer var 'hits' inside 'parallel' branch 'a'/,
  );

  assertCompileError(
    `
var hits = 0
state s {
  entry {
    r = race {
      a = try { hits = 5; return 1 }
      b = try { return 2 }
    }
    -> done(r)
  }
}
final state done(out)
`,
    /Cannot mutate outer var 'hits' inside 'race' branch 'a'/,
  );

  assertCompileError(
    `
var hits = 0
state s {
  entry {
    xs = [1, 2, 3] |> par(x => try { hits += x; return x })
    -> done(xs)
  }
}
final state done(out)
`,
    /Cannot mutate outer var 'hits' inside 'par' branch 'item'/,
  );
});

test("2. Transitive helper fn mutating durable var rejected (1-hop, 2-hop, and bare |> par(fn))", () => {
  assertCompileError(
    `
var hits = 0
fn bumpHits(): int {
  hits += 1
  return hits
}
state s {
  entry {
    r = parallel {
      a = bumpHits()
      b = 2
    }
    -> done(r)
  }
}
final state done(out)
`,
    /Cannot call mutating fn 'bumpHits' \(mutates durable var 'hits'\) inside 'parallel' branch 'a'/,
  );

  assertCompileError(
    `
var hits = 0
fn bumpHits(): int {
  hits += 1
  return hits
}
fn wrapBump(): int {
  return bumpHits() + 10
}
state s {
  entry {
    r = race {
      a = wrapBump()
      b = 2
    }
    -> done(r)
  }
}
final state done(out)
`,
    /Cannot call mutating fn 'wrapBump' \(calls 'bumpHits' which mutates durable var 'hits'\) inside 'race' branch 'a'/,
  );

  assertCompileError(
    `
var hits = 0
fn bumpItem(x: int): int {
  hits += x
  return x
}
state s {
  entry {
    xs = [1, 2, 3] |> par(bumpItem)
    -> done(xs)
  }
}
final state done(out)
`,
    /Cannot call mutating fn 'bumpItem' \(mutates durable var 'hits'\) inside 'par' branch 'item'/,
  );
});

test("3. Enclosing handler-local variable mutation rejected in parallel/race/|> par", () => {
  assertCompileError(
    `
state s {
  entry {
    x = 0
    r = parallel {
      a = try { x += 1; return x }
      b = try { x += 2; return x }
    }
    -> done(r)
  }
}
final state done(out)
`,
    /Cannot mutate outer var 'x' inside 'parallel' branch 'a'/,
  );

  assertCompileError(
    `
fn run(limit: int): int {
  r = parallel {
    a = try { limit += 1; return limit }
    b = try { return limit }
  }
  return r.a
}
return run(5)
`,
    /Cannot mutate outer var 'limit' inside 'parallel' branch 'a'/,
  );
});

test("4. Captured collection/buffer/struct in-place mutations and while/match nesting rejected", () => {
  // outerBuf[0] = 1
  assertCompileError(
    `
outerBuf = [0, 0]
r = parallel {
  a = try { outerBuf[0] = 1; return 1 }
  b = try { return outerBuf[1] }
}
return r
`,
    /Cannot mutate outer var 'outerBuf' via index\/property assignment inside 'parallel' branch 'a'/,
  );

  // outerList.push(1)
  assertCompileError(
    `
outerList = [1, 2]
r = parallel {
  a = try { outerList.push(3); return 1 }
  b = try { return len(outerList) }
}
return r
`,
    /Cannot mutate outer var 'outerList' via '\.push\(\.\.\.\)' inside 'parallel' branch 'a'/,
  );

  // outerMap.set("k", 1)
  assertCompileError(
    `
outerMap = map()
r = parallel {
  a = try { outerMap.set("k", 1); return 1 }
  b = try { return 2 }
}
return r
`,
    /Cannot mutate outer var 'outerMap' via '\.set\(\.\.\.\)' inside 'parallel' branch 'a'/,
  );

  // outerObj.v = 1 inside while loop & match arm
  assertCompileError(
    `
struct Box { v: int }
outerObj = Box { v: 1 }
r = parallel {
  a = try {
    i = 0
    while i < 1 {
      outerObj.v = 9
      i += 1
    }
    return 1
  }
  b = try { return outerObj.v }
}
return r
`,
    /Cannot mutate outer var 'outerObj'/,
  );

  assertCompileError(
    `
x = 1
r = parallel {
  a = match x {
    1 => { x = 2; return 1 }
    _ => { return 0 }
  }
  b = 2
}
return r
`,
    /Cannot mutate outer var 'x' inside 'parallel' branch 'a'/,
  );
});

test("5. Mutable var param and var self struct method on outer var rejected", () => {
  assertCompileError(
    `
fn inc(var n: int) { n += 1 }
x = 10
r = parallel {
  a = try { inc(x); return 1 }
  b = try { return x }
}
return r
`,
    /Cannot mutate outer var 'x' via mutable 'var' parameter 'n' of 'inc' inside 'parallel' branch 'a'/,
  );

  assertCompileError(
    `
struct Counter {
  v: int
  fn add(var self, n: int) { self.v += n }
  pure fn get(self): int { return self.v }
}
c = Counter { v: 10 }
r = parallel {
  a = try { c.add(5); return 1 }
  b = try { return c.get() }
}
return r
`,
    /Cannot mutate outer var 'c' via mutable 'var' parameter 'self' of 'Counter__add' inside 'parallel' branch 'a'/,
  );
});

test("6. Positive: fresh branch-local temps, shadowed loop vars, immutable methods, and read-only helpers compile and run cleanly", () => {
  const validSrc = `
var base = 10

struct Box {
  v: int
  pure fn get(self): int { return self.v }
}

fn readHelper(k: int): int {
  return base + k
}

fn computeLeft(v: int): int {
  acc = 0
  buf = [1, 2]
  buf.push(3)
  for i in 0..3 {
    acc += buf[i]
  }
  return acc + readHelper(v)
}

b = Box { v: 7 }
i = 100
r = parallel {
  left = computeLeft(b.get())
  right = try {
    acc = 5
    acc += b.get()
    acc
  }
}
ys = [1, 2, 3] |> par(x => try {
  tmp = x * 2
  tmp += base
  tmp
})
return { left: r.left, right: r.right.value, y0: ys[0].value, y2: ys[2].value, i }
`;
  const { wasm } = compile(validSrc, { mode: "safe" });
  const snap = initMachine(wasm);
  assert.deepEqual(snap.output, { left: 23, right: 12, y0: 12, y2: 16, i: 100 });
});
