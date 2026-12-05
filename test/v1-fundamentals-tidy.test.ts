import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import {
  autoFixVerin,
  buildNativeBinary,
  check,
  compile,
  CompileError,
  createWasmRtMachine,
  detectLlvmToolchain,
  FlowRunner,
  formatVerin,
  initMachine,
  parse,
} from "../src/index.ts";
import { ParseError } from "../src/parser.ts";
import { LspServer } from "../src/lsp.ts";

const tc = detectLlvmToolchain();

function assertAllThreeEqual(src: string, expected: unknown): void {
  const safeRes = compile(src, { mode: "safe" });
  assert.deepEqual(initMachine(safeRes.wasm).output, expected, "Safe WASM mismatch");

  const fastRes = compile(src, { mode: "fast", runtime: "wasm-rt" });
  const fm = createWasmRtMachine(fastRes.wasm, { mode: "fast" });
  try {
    assert.deepEqual(fm.snapshot.output, expected, "Fast WASM mismatch");
  } finally {
    (fm as any).destroy?.();
  }

  if (tc.available) {
    const dir = mkdtempSync(join(tmpdir(), "verin-v1-tidy-"));
    try {
      const exe = join(dir, "tidy_bin");
      const driver = `#include "machine.h"
#include <stdio.h>
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  VerinVal j = verin_json_encode(h, h->output);
  VerinStr* s = (VerinStr*)(uintptr_t)(j & VERIN_PTR_MASK);
  fwrite(s->ptr, 1, s->len, stdout);
  verin_machine_free(m);
  return 0;
}`;
      buildNativeBinary(fastRes.checked, { mode: "fast", kind: "exe", outPath: exe, driverCSource: driver });
      const stdout = execFileSync(exe, { encoding: "utf8" });
      assert.deepEqual(JSON.parse(stdout), expected, "LLVM Native mismatch");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}

test("1. Strict struct (pure data) vs object (methods, readonly/private, embedding) + impl Display on both", () => {
  const validSrc = `
struct Point {
  x: int = 0
  y: int = 0
  invariant self.x >= 0
}

impl Display for Point {
  pure fn toString(self): str {
    return "(" + str(self.x) + "," + str(self.y) + ")"
  }
}

object Counter {
  readonly count: int = 0
  private step: int = 1

  pure fn new(start: int, step: int): Counter {
    return Counter { count: start, step }
  }
  fn inc(var self) {
    self.count += self.step
  }
  pure fn get(self): int {
    return self.count
  }
}

object NamedCounter(Counter) {
  label: str = "ctr"
}

p = Point { x: 3, y: 4 }
nc = NamedCounter { count: 10, step: 5, label: "hits" }
nc.inc()
return { px: p.x, py: p.y, c: nc.get(), label: nc.label }
`;
  assertAllThreeEqual(validSrc, { px: 3, py: 4, c: 15, label: "hits" });

  // Negative 1: struct with methods is rejected with clear migration hint
  assert.throws(
    () =>
      compile(`
struct Bad1 {
  x: int
  pure fn get(self): int { return self.x }
}
return 1
`),
    (err: unknown) =>
      err instanceof CompileError && /'struct Bad1' is for pure data only \(found methods\); declare 'object Bad1' instead/.test(err.message),
  );

  // Negative 2: struct with readonly/private fields is rejected
  assert.throws(
    () =>
      compile(`
struct Bad2 {
  readonly x: int = 1
}
return 1
`),
    (err: unknown) =>
      err instanceof CompileError && /readonly\/private fields/.test(err.message) && /declare 'object Bad2' instead/.test(err.message),
  );

  // Negative 3: struct with parent embedding is rejected
  assert.throws(
    () =>
      compile(`
struct Base { x: int = 0 }
struct Bad3(Base) { y: int = 1 }
return 1
`),
    (err: unknown) =>
      err instanceof CompileError && /embedding/.test(err.message) && /declare 'object Bad3' instead/.test(err.message),
  );
});

test("2. Universal spread { ...val, field: newVal } on structs & objects (3-engine parity) + postfix 'val with' rejected", () => {
  const spreadSrc = `
struct Point {
  x: int = 0
  y: int = 0
  z: int = 5
}

object Box {
  w: int = 1
  h: int = 1
  pure fn area(self): int { return self.w * self.h }
}

p1 = Point { x: 1, y: 2 }
p2 = { ...p1, x: 10 }
y = 99
p3 = { ...p2, y }
b1 = Box { w: 3, h: 4 }
b2 = { ...b1, w: 6 }
rec = { a: 1, b: 2 }
rec2 = { ...rec, b: 20 }
xs = [1, 2]
xs2 = [...xs, 3]
return {
  p1x: p1.x,
  p2x: p2.x,
  p2y: p2.y,
  p2z: p2.z,
  p3y: p3.y,
  area1: b1.area(),
  area2: b2.area(),
  recB: rec2.b,
  xsLen: xs2.len,
}
`;
  assertAllThreeEqual(spreadSrc, {
    p1x: 1,
    p2x: 10,
    p2y: 2,
    p2z: 5,
    p3y: 99,
    area1: 12,
    area2: 24,
    recB: 20,
    xsLen: 3,
  });

  // Unknown field typo inside struct spread is still caught at compile time
  assert.throws(
    () =>
      compile(`
struct Point { x: int, y: int }
p = Point { x: 1, y: 2 }
p2 = { ...p, typo: 9 }
return p2.x
`),
    /Struct 'Point' has no field 'typo'/,
  );

  // Postfix `val with { ... }` is rejected with migration hint
  assert.throws(
    () => parse(`p2 = p with { x: 10 }`),
    (err: unknown) => err instanceof ParseError && /Use spread syntax '\{ \.\.\.val, field: newVal \}'/.test(err.message),
  );

  // `with obj { .method(); .field = v }` target scope block works cleanly
  const withBlockSrc = `
object Acc {
  v: int = 0
  fn add(var self, n: int) { self.v += n }
}
a = Acc { v: 1 }
with a {
  .add(4)
  .v += 5
}
return a.v
`;
  assertAllThreeEqual(withBlockSrc, 10);
});

test("3. Flow nodes use 'under caps(...)' and reusable 'policy' refs (retiring flow 'with { ... }')", () => {
  const dir = mkdtempSync(join(tmpdir(), "verin-flow-under-"));
  try {
    writeFileSync(join(dir, "ok.txt"), "allowed");
    writeFileSync(join(dir, "nope.txt"), "secret");

    const src = `
use sh, fs

policy ciPolicy = caps(sh: sh.allow(["echo"]), fs: fs.readonly("ok.txt"))

machine Worker {
  state idle {
    on runOk() {
      r = $\`echo hi\`
      -> done(r.stdout)
    }
    on runBad() {
      r = $\`rm -rf /\`
      -> done(r.stdout)
    }
    on readBad() {
      f = fs.read("nope.txt")
      -> done(f.text)
    }
  }
  final state done(out: str)
}

flow Pipeline {
  ci = Worker() under ciPolicy
}
`;
    const checked = check(parse(src));
    assert.deepEqual(
      checked.diagnostics.filter((d) => d.severity === "error"),
      [],
    );
    const runnerOk = new FlowRunner(checked.program, undefined, {
      cwd: dir,
      shMocks: { "echo hi": { ok: true, code: 0, stdout: "hi\n", stderr: "" } },
    });
    runnerOk.send("ci", { name: "runOk", args: [] });
    assert.equal(runnerOk.summary().nodes.ci.output, "hi\n");

    const runnerDenySh = new FlowRunner(checked.program, undefined, {
      cwd: dir,
      shMocks: { "rm -rf /": { ok: true, code: 0, stdout: "", stderr: "" } },
    });
    assert.throws(() => runnerDenySh.send("ci", { name: "runBad", args: [] }), /Capability denied/);

    const runnerDenyFs = new FlowRunner(checked.program, undefined, { cwd: dir });
    assert.throws(() => runnerDenyFs.send("ci", { name: "readBad", args: [] }), /Capability denied/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  // Legacy flow `with { ... }` is rejected cleanly
  assert.throws(
    () =>
      parse(`
machine M { state s { on go() -> done } final state done }
flow F {
  n = M() with { sh: sh.allow(["npm"]) }
}
`),
    (err: unknown) => err instanceof ParseError && /Use 'under caps\(\.\.\.\)' or 'under <Policy>'/.test(err.message),
  );

  // Legacy `retry with <policy>` is rejected (use `retry under <policy>`)
  assert.throws(
    () =>
      parse(`
policy p = retry(after: 1s, max: 2)
state s {
  repeat {
    x = 1
    until x == 1
    retry with p
  }
}
`),
    ParseError,
  );
});

test("4. Cleanup (unwind only), match (comma only), maxBytes, fmt/autofix migration, and LSP completions", () => {
  // errdefer rejected at parse time
  assert.throws(
    () =>
      parse(`
transact {
  errdefer 1
  "ok"
}
`),
    (err: unknown) => err instanceof ParseError && /Use 'unwind' instead of 'errdefer'/.test(err.message),
  );

  // pipe `|` in match arms rejected at parse time
  assert.throws(
    () =>
      parse(`
x = match 1 {
  1 | 2 => "a"
  _ => "b"
}
`),
    (err: unknown) => err instanceof ParseError && /Use comma-separated match patterns/.test(err.message),
  );

  // maxBytes accepted on grammar and frame
  const maxBytesProg = parse(`
frame Header(maxBytes: 1kb) {
  kind: u8
  len: u16be
}
grammar Line : abnf(maxBytes: 512) <<<abnf
  line = 1*ALPHA
abnf>>>
return 1
`);
  assert.equal(maxBytesProg.frames[0]!.maxBytes, 1024);
  assert.equal(maxBytesProg.grammars[0]!.maxBytes, 512);

  // formatVerin & autoFixVerin migrate errdefer -> unwind, struct with methods -> object, max_bytes -> maxBytes, inState -> in
  const legacy = `
struct Box {
  readonly v: int = 1
  pure fn get(self): int { return self.v }
}
fn run(): int {
  tx = transact {
    errdefer 0
    1
  }
  return tx.value
}
`;
  const formatted = formatVerin(legacy);
  assert.ok(formatted.includes("object Box {"));
  assert.ok(formatted.includes("unwind 0"));
  assert.ok(!formatted.includes("errdefer"));
  assert.equal(formatVerin(formatted), formatted);

  const autofixed = autoFixVerin(legacy);
  assert.ok(autofixed.fixed.includes("object Box {"));
  assert.ok(autofixed.fixed.includes("unwind 0"));
  assert.ok(autofixed.changes.some((c) => c.description.includes("errdefer -> unwind")));
  assert.ok(autofixed.changes.some((c) => c.description.includes("struct") && c.description.includes("object")));

  // LSP completions surface dot-hierarchical canonical stdlib and exclude retired aliases
  const lsp = new LspServer();
  const uri = "file:///test-v1-tidy.verin";
  const doc = "use crypto\nx = bytes.\n";
  lsp.handleMessage({
    jsonrpc: "2.0",
    method: "textDocument/didOpen",
    params: { textDocument: { uri, languageId: "verin", version: 1, text: doc } },
  });
  const resp = lsp.handleMessage({
    jsonrpc: "2.0",
    id: 1,
    method: "textDocument/completion",
    params: { textDocument: { uri }, position: { line: 1, character: 10 } },
  }) as any;
  const labels = (resp?.result?.items ?? resp?.result ?? []).map((it: any) => it.label);
  assert.ok(labels.includes("hex.encode"));
  assert.ok(labels.includes("base64.encode"));
  assert.ok(!labels.includes("fromHex"));
});
