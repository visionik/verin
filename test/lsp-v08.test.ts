import test from "node:test";
import assert from "node:assert/strict";
import { LspServer } from "../src/lsp.ts";

function makeLsp(text: string, uri = "file:///test.verin") {
  const notifications: any[] = [];
  const srv = new LspServer((msg) => notifications.push(msg));
  srv.handleMessage({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
  srv.handleMessage({
    jsonrpc: "2.0",
    method: "textDocument/didOpen",
    params: { textDocument: { uri, languageId: "verin", version: 1, text } },
  });
  return { srv, uri, notifications };
}

test("Bet 9 (Cycle 81): LSP completions & hover docs cover v0.7/v0.8 keywords, host fn, impl protocols, and stdlib", () => {
  const src = `
host fn allocFrame(order: int): int ensures result >= -1 && result < 8
struct Item { id: str }
impl Display for Item {
  pure fn toString(self): str { return self.id }
}
var slots: i32[] = i32[4]
invariant forall i in 0..4: slots[i] >= 0
state ready {
  on step {
    ok = ip.is.loopback("127.0.0.1")
  }
}
`;
  const { srv, uri } = makeLsp(src);

  // 1. Mid-edit ip. completion (after editing line 10 to `ok = ip.`) retains last-known symbols & suggests ip.* members
  const midEditSrc = src.replace('ok = ip.is.loopback("127.0.0.1")', "ok = ip.");
  srv.handleMessage({
    jsonrpc: "2.0",
    method: "textDocument/didChange",
    params: { textDocument: { uri, version: 2 }, contentChanges: [{ text: midEditSrc }] },
  });
  const ipComp = srv.handleMessage({
    jsonrpc: "2.0",
    id: 2,
    method: "textDocument/completion",
    params: { textDocument: { uri }, position: { line: 10, character: 12 } },
  });
  const ipLabels = (ipComp?.result ?? []).map((x: any) => x.label);
  assert.ok(ipLabels.includes("cidr.has"));
  assert.ok(ipLabels.includes("is.loopback"));
  assert.ok(ipLabels.includes("is.private"));

  // 2. Top-level keyword completions include pure, host, forall, simulate, supervise, impl, Display, Encode, Decode
  const kwComp = srv.handleMessage({
    jsonrpc: "2.0",
    id: 3,
    method: "textDocument/completion",
    params: { textDocument: { uri }, position: { line: 0, character: 0 } },
  });
  const kwLabels = new Set((kwComp?.result ?? []).map((x: any) => x.label));
  for (const kw of ["pure", "host", "ensures", "forall", "exists", "simulate", "mock", "supervise", "oneForOne", "impl", "Display", "Encode", "Decode", "transient"]) {
    assert.ok(kwLabels.has(kw), `missing completion for ${kw}`);
  }

  // 3. Hover over `host fn` symbol `allocFrame` shows assume-guarantee postcondition count
  const hfHover = srv.handleMessage({
    jsonrpc: "2.0",
    id: 4,
    method: "textDocument/hover",
    params: { textDocument: { uri }, position: { line: 1, character: 10 } },
  });
  assert.match(hfHover?.result?.contents?.value ?? "", /host fn allocFrame/);
  assert.match(hfHover?.result?.contents?.value ?? "", /1 `ensures` postcondition/);

  // 4. Hover over `forall` and `Display` shows rich markdown docs
  const faHover = srv.handleMessage({
    jsonrpc: "2.0",
    id: 5,
    method: "textDocument/hover",
    params: { textDocument: { uri }, position: { line: 7, character: 12 } },
  });
  assert.match(faHover?.result?.contents?.value ?? "", /Bounded universal quantifier/);

  const dispHover = srv.handleMessage({
    jsonrpc: "2.0",
    id: 6,
    method: "textDocument/hover",
    params: { textDocument: { uri }, position: { line: 3, character: 7 } },
  });
  assert.match(dispHover?.result?.contents?.value ?? "", /impl Display for T/);
});

test("Bet 10 (Cycle 82): LSP 1-click quick-fixes repair stray 'let', missing 'pure' on impl, snake_case supervise keys, and ip.cidrHas", () => {
  const src = `
struct Key { id: str }
impl Display for Key {
  fn toString(self): str { return self.id }
}
view bad(a: str): bool {
  let x = ip.cidrHas("10.0.0.0/8", a)
  return x
}
state s { on noop {} }
`;
  const { srv, uri } = makeLsp(src);
  const acts = srv.handleMessage({
    jsonrpc: "2.0",
    id: 10,
    method: "textDocument/codeAction",
    params: { textDocument: { uri }, range: { start: { line: 0, character: 0 }, end: { line: 10, character: 0 } } },
  })?.result ?? [];
  const titles = acts.map((a: any) => a.title);
  assert.ok(titles.some((t: string) => /Add 'pure' modifier/.test(t)), `missing pure quickfix: ${titles}`);
  assert.ok(titles.some((t: string) => /Remove 'let' keyword/.test(t)), `missing let quickfix: ${titles}`);
  assert.ok(titles.some((t: string) => /ip\.cidr\.has/.test(t)), `missing ip.cidr.has quickfix: ${titles}`);

  // Snake-case supervise reflex quick-fix
  const flowSrc = `
flow f {
  node a: "./a.verin"
  supervise {
    strategy: one_for_one
    max_restarts: 3
    on_escalate: halt
  }
}
`;
  const { srv: srv2, uri: uri2 } = makeLsp(flowSrc, "file:///flow.verin");
  const acts2 = srv2.handleMessage({
    jsonrpc: "2.0",
    id: 11,
    method: "textDocument/codeAction",
    params: { textDocument: { uri: uri2 }, range: { start: { line: 0, character: 0 }, end: { line: 9, character: 0 } } },
  })?.result ?? [];
  const titles2 = acts2.map((a: any) => a.title);
  assert.ok(titles2.some((t: string) => /oneForOne/.test(t)), `missing oneForOne quickfix: ${titles2}`);
  assert.ok(titles2.some((t: string) => /maxRestarts/.test(t)), `missing maxRestarts quickfix: ${titles2}`);
  assert.ok(titles2.some((t: string) => /onEscalate/.test(t)), `missing onEscalate quickfix: ${titles2}`);
});
