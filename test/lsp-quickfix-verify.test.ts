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

test("Cycle 47: LspServer v0.6.0 SCXML compound/history/raise + packed bitset completions, hover, definition & JS reflex quick-fixes", () => {
  const lsp = new LspServer();
  const uri = "file:///scxml_bitset.verin";
  const src = `bitset GateFlags : u8 { built, tested, signed }
var flags = GateFlags {}
initial state pipeline {
  initial state build {
    on ok {
      flags.
      x = GateFlags.
      raise 
    } -> 
  }
  state verify { on done_v -> done }
  on pause -> paused
}
state paused {
  on resume -> pipeline.history
}
final state done
`;
  lsp.handleMessage({
    jsonrpc: "2.0",
    method: "textDocument/didOpen",
    params: { textDocument: { uri, text: src } },
  });
  lsp.drainNotifications();

  // 1. Instance bitset dot-completions (`flags.`)
  const instComp = lsp.handleMessage({
    jsonrpc: "2.0",
    id: 20,
    method: "textDocument/completion",
    params: { textDocument: { uri }, position: { line: 5, character: 12 } },
  })?.result as Array<{ label: string }>;
  const instLabels = new Set(instComp.map((c) => c.label));
  for (const exp of ["built", "tested", "signed", "all", "any", "none", "raw", "count", "has", "clear", "fill"]) {
    assert.ok(instLabels.has(exp), `Expected bitset instance completion '${exp}', got: ${[...instLabels].join(", ")}`);
  }

  // 2. Static bitset dot-completions (`GateFlags.`)
  const staticComp = lsp.handleMessage({
    jsonrpc: "2.0",
    id: 21,
    method: "textDocument/completion",
    params: { textDocument: { uri }, position: { line: 6, character: 20 } },
  })?.result as Array<{ label: string }>;
  const staticLabels = new Set(staticComp.map((c) => c.label));
  for (const exp of ["built", "tested", "signed", "ALL", "NONE"]) {
    assert.ok(staticLabels.has(exp), `Expected static bitset completion '${exp}'`);
  }

  // 3. `raise ` completions
  const raiseComp = lsp.handleMessage({
    jsonrpc: "2.0",
    id: 22,
    method: "textDocument/completion",
    params: { textDocument: { uri }, position: { line: 7, character: 12 } },
  })?.result as Array<{ label: string }>;
  assert.ok(raiseComp.some((c) => c.label === "pause"), "Expected 'raise ' to suggest declared events");

  // 4. `-> ` completions, hover, and definition on a valid SCXML+bitset file
  const uriValid = "file:///scxml_valid.verin";
  const validSrc = `bitset GateFlags : u8 { built, tested, signed }
var flags = GateFlags {}
initial state pipeline {
  initial state build {
    on ok {
      flags.built = true
      raise pause
    } -> verify
  }
  state verify { on done_v -> done }
  on pause -> paused
}
state paused {
  on resume -> pipeline.history
}
final state done
`;
  lsp.handleMessage({
    jsonrpc: "2.0",
    method: "textDocument/didOpen",
    params: { textDocument: { uri: uriValid, text: validSrc } },
  });
  lsp.drainNotifications();

  const transComp = lsp.handleMessage({
    jsonrpc: "2.0",
    id: 23,
    method: "textDocument/completion",
    params: { textDocument: { uri: uriValid }, position: { line: 7, character: 9 } },
  })?.result as Array<{ label: string }>;
  const transLabels = new Set(transComp.map((c) => c.label));
  for (const exp of ["pipeline", "pipeline.history", "pipeline.deepHistory", "pipeline.build", "pipeline.verify", "paused", "done"]) {
    assert.ok(transLabels.has(exp), `Expected transition completion '${exp}', got: ${[...transLabels].join(", ")}`);
  }

  // 5. Hover on GateFlags shows bit-layout table, hover on pipeline shows compound children & history
  const hoverBs = lsp.handleMessage({
    jsonrpc: "2.0",
    id: 24,
    method: "textDocument/hover",
    params: { textDocument: { uri: uriValid }, position: { line: 1, character: 14 } },
  })?.result as { contents: { value: string } };
  assert.match(hoverBs.contents.value, /Packed Bitset `bitset GateFlags : u8`/);
  assert.match(hoverBs.contents.value, /\| 0 \| `0x01` \| `built` \|/);

  const hoverComp = lsp.handleMessage({
    jsonrpc: "2.0",
    id: 25,
    method: "textDocument/hover",
    params: { textDocument: { uri: uriValid }, position: { line: 2, character: 16 } },
  })?.result as { contents: { value: string } };
  assert.match(hoverComp.contents.value, /Compound State `pipeline`/);
  assert.match(hoverComp.contents.value, /pipeline\.history/);

  // 6. Go-to-definition on GateFlags jumps to line 0
  const defBs = lsp.handleMessage({
    jsonrpc: "2.0",
    id: 26,
    method: "textDocument/definition",
    params: { textDocument: { uri: uriValid }, position: { line: 1, character: 14 } },
  })?.result as { range: { start: { line: number } } };
  assert.equal(defBs.range.start.line, 0);

  // 7. New JS-reflex quick-fixes (.toLowerCase, .toUpperCase, Math.floor, Math.max)
  const uriJs = "file:///js_reflex2.verin";
  lsp.handleMessage({
    jsonrpc: "2.0",
    method: "textDocument/didOpen",
    params: { textDocument: { uri: uriJs, text: `x = s.toLowerCase()\ny = s.toUpperCase()\nz = Math.floor(Math.max(1, 2))\n` } },
  });
  lsp.drainNotifications();
  const actionsJs = lsp.handleMessage({
    jsonrpc: "2.0",
    id: 27,
    method: "textDocument/codeAction",
    params: { textDocument: { uri: uriJs } },
  })?.result as Array<{ title: string }>;
  assert.ok(actionsJs.some((a) => a.title === "Replace '.toLowerCase(' with '.lower('"));
  assert.ok(actionsJs.some((a) => a.title === "Replace '.toUpperCase(' with '.upper('"));
  assert.ok(actionsJs.some((a) => a.title === "Replace 'Math.floor(' with 'math.floor('"));
  assert.ok(actionsJs.some((a) => a.title === "Replace 'Math.max(' with 'math.max('"));
});

test("Cycle 60: Actionable bitset diagnostics (missing parens, flag called as method, arity, Did you mean) + 1-click LSP quick-fixes", () => {
  const lsp = new LspServer();
  const uri = "file:///bitset_dx.verin";
  const src = `bitset GateFlags : u8 { built, tested, signed }
var flags = GateFlags { buit: true }
view v_raw: int = flags.raw
view v_flag_call: bool = flags.built()
view v_arity: bool = flags.has()
view v_typo_read: bool = flags.signd
view v_typo_method: int = flags.cont()
state s {
  on go {
    flags.testd = true
  } -> done
}
final state done
`;
  lsp.handleMessage({
    jsonrpc: "2.0",
    method: "textDocument/didOpen",
    params: { textDocument: { uri, text: src } },
  });
  const notes = lsp.drainNotifications();
  const diags = (notes.find((n) => n.method === "textDocument/publishDiagnostics")?.params?.diagnostics ?? []) as Array<{ message: string }>;
  const msgs = diags.map((d) => d.message);

  assert.ok(msgs.some((m) => m.includes("'raw' is a method on bitset 'GateFlags'") && m.includes("Call 'raw()' with parentheses")), `Expected raw() hint, got: ${msgs.join(" | ")}`);
  assert.ok(msgs.some((m) => m.includes("'built' is a flag property on bitset 'GateFlags'") && m.includes("without parentheses")), `Expected built flag hint, got: ${msgs.join(" | ")}`);
  assert.ok(msgs.some((m) => m.includes("Bitset method 'GateFlags.has()' expects 1 argument (mask), got 0")), `Expected has() arity error, got: ${msgs.join(" | ")}`);
  assert.ok(msgs.some((m) => m.includes("Unknown flag 'buit'") && m.includes("Did you mean 'built'?")), `Expected buit->built hint, got: ${msgs.join(" | ")}`);
  assert.ok(msgs.some((m) => m.includes("Unknown flag 'signd'") && m.includes("Did you mean 'signed'?")), `Expected signd->signed hint, got: ${msgs.join(" | ")}`);
  assert.ok(msgs.some((m) => m.includes("Unknown method 'cont()'") && m.includes("Did you mean 'count()'?")), `Expected cont->count hint, got: ${msgs.join(" | ")}`);
  assert.ok(msgs.some((m) => m.includes("Unknown flag 'testd'") && m.includes("Did you mean 'tested'?")), `Expected testd->tested hint, got: ${msgs.join(" | ")}`);

  const actions = lsp.handleMessage({
    jsonrpc: "2.0",
    id: 30,
    method: "textDocument/codeAction",
    params: { textDocument: { uri } },
  })?.result as Array<{ title: string; isPreferred?: boolean }>;
  const titles = new Set(actions.map((a) => a.title));
  assert.ok(titles.has("Call '.raw()' with parentheses"), `Expected raw() quick-fix, got: ${[...titles].join(" | ")}`);
  assert.ok(titles.has("Read '.built' without parentheses"), `Expected built quick-fix, got: ${[...titles].join(" | ")}`);
  assert.ok(titles.has("Replace 'buit' with 'built'"), `Expected buit->built quick-fix, got: ${[...titles].join(" | ")}`);
  assert.ok(titles.has("Replace 'signd' with 'signed'"), `Expected signd->signed quick-fix, got: ${[...titles].join(" | ")}`);
  assert.ok(titles.has("Replace 'testd' with 'tested'"), `Expected testd->tested quick-fix, got: ${[...titles].join(" | ")}`);
});
