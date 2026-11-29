import test from "node:test";
import assert from "node:assert/strict";
import { LspServer } from "../src/index.ts";

test("LspServer runs live verifyWasm diagnostics + CodeLens and updates on edit", () => {
  const lsp = new LspServer();
  const init = lsp.handleMessage({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
  assert.equal(init?.result?.capabilities?.codeActionProvider, true);

  const uri = "file:///vault.verin";
  const buggy = `var balance = 100
invariant balance >= 0
state open {
  on withdraw(amt: int) when amt > 0 {
    balance = balance - amt
  } -> open
}
`;
  lsp.handleMessage({
    jsonrpc: "2.0",
    method: "textDocument/didOpen",
    params: { textDocument: { uri, text: buggy } },
  });
  const notes1 = lsp.drainNotifications();
  assert.equal(notes1.length, 1);
  const diags1 = notes1[0].params.diagnostics as Array<{ source: string; message: string; range: any }>;
  assert.equal(diags1.length, 1);
  assert.equal(diags1[0].source, "verin-verify");
  assert.match(diags1[0].message, /SAFETY INVARIANT VIOLATION/);
  assert.match(diags1[0].message, /withdraw\(1000\)/);
  assert.equal(diags1[0].range.start.line, 1);

  const lenses1 = lsp.handleMessage({
    jsonrpc: "2.0",
    id: 2,
    method: "textDocument/codeLens",
    params: { textDocument: { uri } },
  })?.result as Array<{ command: { title: string } }>;
  assert.ok(lenses1.some((l) => l.command.title.includes("Verification failed")));

  // Now fix the guard via didChange -> violation disappears & CodeLens turns green!
  const fixed = `var balance = 100
invariant balance >= 0
state open {
  on withdraw(amt: int) when amt > 0 && amt <= balance {
    balance = balance - amt
  } -> done
}
final state done
`;
  lsp.handleMessage({
    jsonrpc: "2.0",
    method: "textDocument/didChange",
    params: { textDocument: { uri }, contentChanges: [{ text: fixed }] },
  });
  const notes2 = lsp.drainNotifications();
  const diags2 = notes2[0].params.diagnostics as unknown[];
  assert.equal(diags2.length, 0);

  const lenses2 = lsp.handleMessage({
    jsonrpc: "2.0",
    id: 3,
    method: "textDocument/codeLens",
    params: { textDocument: { uri } },
  })?.result as Array<{ command: { title: string } }>;
  assert.ok(lenses2.some((l) => /Verified \(\d+ states, 0 violations\)/.test(l.command.title)));
});

test("LspServer codeAction offers 1-click quick-fixes for missing caps, unknown states, and JS reflexes", () => {
  const lsp = new LspServer();
  const uri = "file:///agent.verin";
  const broken = `state start {
  on run() {
    raw = fs.read("a.json").text
    obj = json.parse(raw)
    ok = raw.startsWith("{") && raw.length > 0 && obj.x == 1
  } -> shipped
}
`;
  lsp.handleMessage({
    jsonrpc: "2.0",
    method: "textDocument/didOpen",
    params: { textDocument: { uri, text: broken } },
  });
  lsp.drainNotifications();

  const actions = lsp.handleMessage({
    jsonrpc: "2.0",
    id: 10,
    method: "textDocument/codeAction",
    params: {
      textDocument: { uri },
      range: { start: { line: 0, character: 0 }, end: { line: 7, character: 0 } },
    },
  })?.result as Array<{
    title: string;
    kind: string;
    edit: { changes: Record<string, Array<{ range: any; newText: string }>> };
  }>;

  const titles = actions.map((a) => a.title);
  assert.ok(titles.includes("Add 'use fs'"), `Missing cap quickfix, got: ${titles.join(", ")}`);
  assert.ok(titles.includes("Add 'final state shipped'"), `Missing state quickfix, got: ${titles.join(", ")}`);
  assert.ok(titles.includes("Replace 'json.parse(' with 'json.decode('"));
  assert.ok(titles.includes("Replace '.startsWith(' with '.starts('"));
  assert.ok(titles.includes("Replace '.length' with '.len'"));

  // Reflex quick-fixes still work even on files with parse errors like `===`
  const uri2 = "file:///reflex.verin";
  lsp.handleMessage({
    jsonrpc: "2.0",
    method: "textDocument/didOpen",
    params: { textDocument: { uri: uri2, text: "x = (a === b && c !== d)\n" } },
  });
  lsp.drainNotifications();
  const actions2 = lsp.handleMessage({
    jsonrpc: "2.0",
    id: 11,
    method: "textDocument/codeAction",
    params: { textDocument: { uri: uri2 } },
  })?.result as Array<{ title: string }>;
  assert.ok(actions2.some((a) => a.title === "Replace '===' with '=='"));
  assert.ok(actions2.some((a) => a.title === "Replace '!==' with '!='"));

  // "Did you mean?" typo diagnostics + preferred 1-click LSP quick-fixes for states, policies, and options
  const uri3 = "file:///typos.verin";
  const typoSrc = `policy audit = budget(feul: 1000)
state review {
  on approve -> don
}
final state done
`;
  lsp.handleMessage({
    jsonrpc: "2.0",
    method: "textDocument/didOpen",
    params: { textDocument: { uri: uri3, text: typoSrc } },
  });
  const notifs3 = lsp.drainNotifications();
  const diagMsgs = notifs3.flatMap((n: any) => (n.params?.diagnostics ?? []).map((x: any) => String(x.message)));
  assert.ok(diagMsgs.some((m: string) => m.includes("Unknown transition target state 'don'") && m.includes("Did you mean 'done'?")));
  assert.ok(diagMsgs.some((m: string) => m.includes("Unknown option 'feul'") && m.includes("Did you mean 'fuel'?")));

  const actions3 = lsp.handleMessage({
    jsonrpc: "2.0",
    id: 12,
    method: "textDocument/codeAction",
    params: { textDocument: { uri: uri3 } },
  })?.result as Array<{ title: string; isPreferred?: boolean }>;
  assert.ok(actions3.some((a) => a.title === "Replace 'don' with 'done'" && a.isPreferred === true));
  assert.ok(actions3.some((a) => a.title === "Replace 'feul' with 'fuel'" && a.isPreferred === true));
});
