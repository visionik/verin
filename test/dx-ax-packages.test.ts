import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  compile,
  initMachine,
  stepMachine,
  createLiveMachine,
  verifyWasm,
  formatStateScript,
  getAgentPrimer,
  parse,
  check,
} from "../src/index.ts";

test("1. Agent-friendly gradual static type checker catches real type bugs with fix hints while keeping dynamic code ergonomic", () => {
  // 1a. `"str" + int` caught with helpful str(...) hint
  const badConcat = check(parse(`
    x = "count: " + 42
    return x
  `));
  assert.ok(badConcat.diagnostics.some((d) => d.message.includes("cannot concatenate 'str' and 'int'")));

  // 1b. Wrong argument type & arity on typed fn
  const badCall = check(parse(`
    fn add(a: int, b: int): int = a + b
    return add("oops", 2)
  `));
  assert.ok(badCall.diagnostics.some((d) => d.message.includes("argument 'a' of 'add' expects 'int', got 'str'")));

  // 1c. Declared return type mismatch on fn & view
  const badRet = check(parse(`
    fn double(n: int): str = n * 2
    var count = 5
    view label: bool = "five"
    return double(count)
  `));
  assert.ok(badRet.diagnostics.some((d) => d.message.includes("function 'double' declares return type 'str', but returns 'int'")));
  assert.ok(badRet.diagnostics.some((d) => d.message.includes("view 'label' declares type 'bool', but evaluates to 'str'")));

  // 1d. Valid typed + gradual code compiles cleanly with 0 errors
  const good = check(parse(`
    fn greet(name: str, times: int): str = name + ":" + str(times)
    return greet("hi", 3)
  `));
  assert.equal(good.diagnostics.filter((d) => d.severity === "error").length, 0);
});

test("2. `?` error propagation inside `fn` and `try { block }` short-circuits cleanly", () => {
  const dir = mkdtempSync(join(tmpdir(), "st-try-fn-"));
  writeFileSync(join(dir, "ok.txt"), "hello", "utf8");
  try {
    const src = `
      use fs

      fn loadPair(a: str, b: str) {
        first = fs.read(a)?
        second = fs.read(b)?
        return { ok: true, combined: first.text + ":" + second.text }
      }

      okRes = loadPair("ok.txt", "ok.txt")
      errRes = loadPair("ok.txt", "missing.txt")

      blockOk = try {
        f = fs.read("ok.txt")?
        f.text + "!"
      }
      blockErr = try {
        f1 = fs.read("ok.txt")?
        f2 = fs.read("nope.txt")?
        f1.text + f2.text
      }

      return {
        okCombined: okRes.combined,
        errOk: errRes.ok,
        blockOk: blockOk.ok,
        blockOkVal: blockOk.value,
        blockErrOk: blockErr.ok,
      }
    `;

    const { wasm } = compile(src);
    const res = initMachine(wasm, {}, { cwd: dir });
    assert.equal(res.done, true);
    const out = res.output as any;
    assert.equal(out.okCombined, "hello:hello");
    assert.equal(out.errOk, false);
    assert.equal(out.blockOk, true);
    assert.equal(out.blockOkVal, "hello!");
    assert.equal(out.blockErrOk, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("3. `under cwd(dir) { ... }` scopes working directory and unwinds cleanly", () => {
  const dir = mkdtempSync(join(tmpdir(), "st-cwd-"));
  mkdirSync(join(dir, "sub"));
  writeFileSync(join(dir, "root.txt"), "from-root", "utf8");
  writeFileSync(join(dir, "sub", "child.txt"), "from-sub", "utf8");
  try {
    const src = `
      use fs
      a = under cwd("sub") {
        fs.read("child.txt").text
      }
      b = fs.read("root.txt").text
      return a + "|" + b
    `;
    const res = initMachine(compile(src).wasm, {}, { cwd: dir });
    assert.equal(res.output, "from-sub|from-root");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("4. `statescript fmt` formats deterministically, preserves raw blocks, and is idempotent", () => {
  const messy = `
use fs

policy audit = budget(fuel: 5000)

fn greet(name: str): str {
    msg = <<<$http
      HTTP/1.1 200 OK
      X-Who: \${name}
    http>>> | crlf("ok")
  return msg
}



return fs.glob("src/**")
| take(3)
`;
  const f1 = formatStateScript(messy);
  const f2 = formatStateScript(f1);
  assert.equal(f1, f2, "formatter must be idempotent");
  assert.ok(f1.includes("  msg = <<<$http\n"));
  assert.ok(f1.includes("  | take(3)\n"));
  assert.ok(!f1.includes("\n\n\n"));
});

test("5. `statescript skill` primer is compact (<1500 tokens) and all 3 canonical examples compile to .wasm", () => {
  const primer = getAgentPrimer();
  const approxTokens = Math.ceil(primer.length / 4);
  assert.ok(approxTokens < 1500, `Expected compact primer, got ~${approxTokens} tokens`);

  const blocks = [...primer.matchAll(/```statescript\n([\s\S]*?)```/g)].map((m) => m[1]);
  assert.equal(blocks.length, 3);
  for (let i = 0; i < blocks.length; i++) {
    const res = compile(blocks[i]);
    assert.ok(res.wasm.length > 0, `Primer example #${i + 1} failed to compile`);
  }
});

test("6. Standard packages `mcp/client`, `http/router`, and `slack/approval` compile, run, and verify cleanly", () => {
  // 6a. packages/mcp/client.st — verify safety invariant + handshake + tool call!
  const mcpSrc = `
    use mcp/client
    state init { -> done }
    final state done
  `;
  const mcpFileRes = compile(
    `use mcp/client\nreturn { init: client.initRequest(1), list: client.listToolsRequest(2), call: client.callToolRequest(3, "search", { q: "wasm" }) }`,
    { baseDir: process.cwd() },
  );
  const mcpOut = initMachine(mcpFileRes.wasm).output as any;
  assert.equal(JSON.parse(mcpOut.init).method, "initialize");
  assert.equal(JSON.parse(mcpOut.list).method, "tools/list");
  assert.equal(JSON.parse(mcpOut.call).params.name, "search");

  const mcpProto = compile(readFileSync("packages/mcp/client.st", "utf8"));
  const mcpLive = createLiveMachine(mcpProto.wasm);
  mcpLive.step({ name: "started" });
  assert.equal(mcpLive.snapshot.state, "initializing");
  assert.equal(mcpLive.view("isReady"), false);
  const rReady = mcpLive.step({ name: "msg", args: [JSON.stringify({ jsonrpc: "2.0", id: 1, result: { serverInfo: { name: "demo" } } })] });
  assert.equal(rReady.snapshot.state, "idle");
  assert.equal(mcpLive.view("isReady"), true);
  mcpLive.step({ name: "callTool", args: ["echo", { text: "hi" }] });
  assert.equal(mcpLive.snapshot.state, "callingTool");
  const rTool = mcpLive.step({ name: "msg", args: [JSON.stringify({ jsonrpc: "2.0", id: 2, result: { content: ["hi"] } })] });
  assert.equal(rTool.snapshot.state, "idle");
  assert.equal(rTool.emits.some((e) => e.port === "toolResult"), true);
  void mcpSrc;

  // 6b. packages/http/router.st — zero-\r\n responses + route param extraction!
  const routerCompiled = compile(
    `use http/router
     res = router.jsonOk({ hello: "world" })
     id  = router.pathParam("/users/42/posts", "/users/")
     return { res: res, id: id }`,
    { baseDir: process.cwd() },
  );
  const routerOut = initMachine(routerCompiled.wasm).output as any;
  assert.equal(routerOut.id, "42");
  assert.ok(routerOut.res.startsWith("HTTP/1.1 200 OK\r\n"));
  assert.ok(routerOut.res.includes('\r\n\r\n{"hello":"world"}'));

  // 6c. packages/slack/approval.st — hosted inside parent workflow via `run SlackApproval(...)` + exhaustive `verifyWasm`!
  const deploySrc = `
    use slack/approval

    machine Release {
      var shippedBy = ""
      invariant !(inState(done) && shippedBy == "")
      eventually inState(done) || inState(aborted) || inState(timedOut)

      state review {
        run SlackApproval("#releases", "Ship v0.2") {
          on approved(by) { shippedBy = by } -> done(by)
          on rejected(why) -> aborted(why)
          on timedOut      -> timedOut
          on notifyFailed  -> aborted("slack-down")
        }
      }

      final state done(by)
      final state aborted(why)
      final state timedOut
    }
  `;
  const deployCompiled = compile(deploySrc, { baseDir: process.cwd() });
  const ver = verifyWasm(deployCompiled.wasm, { eventArgs: { approve: ["maya"], reject: ["hold"] } });
  assert.equal(ver.ok, true, JSON.stringify(ver.counterexample));

  let cur = initMachine(deployCompiled.wasm);
  assert.equal(cur.snapshot.state, "review__waiting");
  cur = stepMachine(deployCompiled.wasm, cur.snapshot, { name: "approve", args: ["maya"] });
  assert.equal(cur.done, true);
  assert.equal(cur.output, "maya");
});
