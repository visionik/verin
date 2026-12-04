import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  compile,
  CompileError,
  compileGrammar,
  decodeFrame,
  encodeFrame,
  encodeLspFrame,
  FlowRunner,
  flowToMermaid,
  initMachine,
  InvariantViolationError,
  LspServer,
  parse,
  parseWithGrammar,
  runSource,
  simulateWasm,
  stepMachine,
  verifyJournal,
} from "../src/index.ts";

test("1. binary `frame` streaming codec handles u4/u8/u16be/u32be/bytes[len], partial chunks, and max_bytes", () => {
  const spec = {
    name: "Packet",
    maxBytes: 64,
    fields: [
      { name: "version", type: "u4" },
      { name: "kind", type: "u4" },
      { name: "seq", type: "u16be" },
      { name: "len", type: "u16be" },
      { name: "body", type: "bytes[len]" },
    ],
  };

  const wire = encodeFrame(spec, { version: 2, kind: 5, seq: 1025, len: 5, body: "HELLO" });
  assert.equal(wire.length, 10);
  assert.equal(wire[0], (2 << 4) | 5);

  // Partial TCP chunk -> need_more
  assert.deepEqual(decodeFrame(spec, wire.slice(0, 7)), { status: "need_more" });

  // Complete chunk with trailing bytes -> ok + rest
  const combined = new Uint8Array([...wire, 0xaa, 0xbb]);
  const decoded = decodeFrame(spec, combined);
  assert.equal(decoded.status, "ok");
  if (decoded.status === "ok") {
    assert.deepEqual(decoded.value, { version: 2, kind: 5, seq: 1025, len: 5, body: "HELLO" });
    assert.equal(decoded.consumed, 10);
    assert.deepEqual(Array.from(decoded.rest), [0xaa, 0xbb]);
  }

  // Oversize payload -> err
  const oversized = new Uint8Array(100);
  assert.equal(decodeFrame(spec, oversized).status, "err");
});

test("2. unified `grammar` supports both RFC 5234 ABNF and EBNF — including inside compiled WASM pipes", () => {
  const abnf = compileGrammar(
    "HttpLine",
    "abnf",
    `
      request-line   = method SP request-target SP "HTTP/" version
      method         = 1*ALPHA
      request-target = "/" *VCHAR
      version        = DIGIT "." DIGIT
    `,
  );
  const httpRes = parseWithGrammar(abnf, "GET /api/v1 HTTP/1.1");
  assert.equal(httpRes.ok, true);
  if (httpRes.ok) {
    assert.equal(httpRes.fields.method, "GET");
    assert.equal(httpRes.fields["request-target"], "/api/v1");
    assert.equal(httpRes.fields.version, "1.1");
  }

  // Compiled WASM using `grammar : ebnf` inside `|> parse(LogLine) |> tally(.level)`!
  const src = `
    grammar LogLine : ebnf <<<ebnf
      line  = ts " [" level "] " msg
      ts    = [0-9]+ "-" [0-9]+ "-" [0-9]+
      level = "INFO" | "WARN" | "ERROR"
      msg   = [^\\n]+
    ebnf>>>

    raw = <<<log
      2026-11-26 [INFO] booted
      2026-11-26 [ERROR] disk full
      2026-11-26 [ERROR] timeout
      2026-11-26 [WARN] slow query
    log>>>

    parsed = raw |> lines |> parse(LogLine)
    return {
      first: parsed[0],
      counts: parsed |> tally(.level)
    }
  `;

  const res = runSource(src);
  assert.equal(res.done, true);
  const out = res.output as { first: Record<string, string>; counts: Array<{ key: string; n: number }> };
  assert.equal(out.first.ts, "2026-11-26");
  assert.equal(out.first.level, "INFO");
  assert.equal(out.first.msg, "booted");
  assert.deepEqual(out.counts, [
    { key: "ERROR", n: 2 },
    { key: "INFO", n: 1 },
    { key: "WARN", n: 1 },
  ]);
});

test("3. Sans-I/O protocol executes secret + crypto.eq + postpone FIFO replay + invariant + exhaustiveness check", () => {
  const src = readFileSync(new URL("../examples/08-mini-protocol.verin", import.meta.url), "utf8");
  const { wasm } = compile(src);
  const secrets = { SESSION_KEY: "super-secret-key" };

  // Start in `handshake`
  const s0 = initMachine(wasm, {}, { secrets });
  assert.equal(s0.snapshot.state, "handshake");

  // Early `send_data` arrives BEFORE handshake completes -> postponed!
  const s1 = stepMachine(wasm, s0.snapshot, { name: "send_data", args: ["early-packet-1"] }, { secrets });
  assert.equal(s1.ok, true);
  assert.equal(s1.snapshot.state, "handshake");
  assert.equal(s1.snapshot.postponed.length, 1);

  // Valid signed `hello` completes handshake -> enters `open` -> automatically replays `early-packet-1`!
  const line = "HELLO/1 alice";
  const goodSig = createHmac("sha256", "super-secret-key").update(line).digest("hex");
  const s2 = stepMachine(wasm, s1.snapshot, { name: "hello", args: [line, goodSig] }, { secrets });
  assert.equal(s2.ok, true);
  assert.equal(s2.snapshot.state, "open");
  assert.equal(s2.snapshot.rootVars.authed, true);
  assert.equal(s2.snapshot.rootVars.delivered_count, 1);
  assert.equal(s2.snapshot.postponed.length, 0);
  assert.deepEqual(s2.emits, [
    { port: "tx", args: ["OK/1"] },
    { port: "delivered", args: ["early-packet-1"] },
  ]);
  assert.deepEqual(verifyJournal(s2.snapshot.journal), { ok: true });

  // Non-exhaustive protocol state rejected at compile time!
  assert.throws(
    () =>
      compile(`
        protocol BadProto {
          accepts ping, pong
          state s1 {
            on ping -> done
          }
          final state done
        }
      `),
    /Non-exhaustive protocol state 's1': missing handler for accepted event 'pong'/,
  );

  // Invariant violation caught immediately by WASM `check_invariants()`!
  const badInvWasm = compile(`
    var count = 0
    invariant count <= 1
    state s {
      on bump { count += 1 }
    }
  `).wasm;
  const i0 = initMachine(badInvWasm);
  const i1 = stepMachine(badInvWasm, i0.snapshot, { name: "bump" });
  assert.throws(() => stepMachine(badInvWasm, i1.snapshot, { name: "bump" }), InvariantViolationError);
});

test("4. `statescript sim` runs reproducible deterministic simulation over MiniSession protocol", () => {
  const src = readFileSync(new URL("../examples/08-mini-protocol.verin", import.meta.url), "utf8");
  const { wasm } = compile(src);
  const hostOptions = { secrets: { SESSION_KEY: "sim-key" } };

  const r1 = simulateWasm(wasm, { seed: 1337, steps: 250, hostOptions });
  const r2 = simulateWasm(wasm, { seed: 1337, steps: 250, hostOptions });

  assert.equal(r1.ok, true);
  assert.equal(r1.stepsRun, 250);
  assert.deepEqual(r1, r2); // 100% deterministic for the same seed!
  assert.ok(r1.statesVisited.includes("handshake"));
  assert.ok(r1.statesVisited.includes("closed"));
});

test("5. multi-machine FBP `flow` executes feeds, gates, informs, triggers, cancels + checker safety rules", () => {
  const src = readFileSync(new URL("../examples/07-release-flow.verin", import.meta.url), "utf8");
  const prog = parse(src);
  const { mermaid } = compile(src);

  assert.ok(mermaid.includes("flowchart LR"));
  assert.ok(mermaid.includes('==>|"feeds'));
  assert.ok(mermaid.includes('--o|"gates'));
  assert.ok(mermaid.includes('--x|"cancels'));
  assert.ok(mermaid.includes('-.->|"informs'));

  const runner = new FlowRunner(prog);

  // Deployer starts gated by reviewer.ok; rollback starts dormant until triggered!
  assert.equal(runner.summary().nodes.deployer.gated, true);
  assert.equal(runner.summary().nodes.rollback.dormant, true);

  // CI builds an artifact -> queued in bounded `feeds` channel while deployer is still gated!
  runner.send("ci", { name: "build", args: ["sha-999"] });
  assert.equal(runner.summary().nodes.deployer.state, null);

  // Reviewer approves -> `gates` unlocks deployer -> queued sha-999 drains -> `informs` audit log!
  runner.send("reviewer", { name: "approve", args: ["alice"] });
  const mid = runner.summary();
  assert.equal(mid.nodes.deployer.gated, false);
  assert.equal(mid.nodes.deployer.rootVars.last_sha, "sha-999");
  assert.equal(mid.nodes.audit.rootVars.count, 1);

  // Watchdog trips -> `cancels` ci & deployer, running deployer's `exit` cleanup block!
  runner.send("watchdog", { name: "trip", args: ["budget exceeded"] });
  const afterCancel = runner.summary();
  assert.equal(afterCancel.nodes.deployer.cancelled, true);
  assert.equal(afterCancel.nodes.ci.cancelled, true);
  assert.ok(afterCancel.nodes.deployer.ptyOutput.includes("[deployer] exit cleanup ran!"));

  // Trigger test in a fresh runner: deployer.failed `triggers` dormant rollback!
  const r2 = new FlowRunner(prog);
  r2.send("reviewer", { name: "approve", args: ["bob"] });
  r2.send("deployer", { name: "fail", args: ["smoke-test failed"] });
  const afterTrigger = r2.summary();
  assert.equal(afterTrigger.nodes.rollback.dormant, false);
  assert.equal(afterTrigger.nodes.rollback.state, "done");
  assert.equal(afterTrigger.nodes.rollback.rootVars.rolled_back, "smoke-test failed");

  // Checker rejects `informs` with `overflow: "block"`
  assert.throws(
    () =>
      compile(`
        machine A { state s { on go { emit out(1) } } }
        machine B { state s { on x(v) { y = v } } }
        flow BadInforms {
          a = A()
          b = B()
          a.out informs b.x under channel(overflow: "block")
        }
      `),
    /cannot use overflow: "block"/,
  );

  // Checker rejects `gates` deadlock cycle (`a gates b` + `b gates a`)
  assert.throws(
    () =>
      compile(`
        machine A { state s { on go -> done } final state done }
        flow Deadlock {
          a = A()
          b = A()
          a.ok gates b
          b.ok gates a
        }
      `),
    /Gate deadlock cycle detected/,
  );
});

test("6. zero-dep LspServer provides live diagnostics, completions, hover, definition, rename, codeLens, and framing", () => {
  const lsp = new LspServer();
  const uri = "file:///demo.verin";

  const initResp = lsp.handleMessage({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
  assert.equal(initResp?.result.serverInfo.name, "verin-lsp");

  // 1. Open valid file -> 0 error diagnostics
  const validSrc = [
    "use pty",
    "state start {",
    "  on go -> review",
    "}",
    "state review {",
    "  on ok -> done",
    "}",
    "final state done",
  ].join("\n");
  lsp.handleMessage({
    jsonrpc: "2.0",
    method: "textDocument/didOpen",
    params: { textDocument: { uri, text: validSrc } },
  });
  const notes1 = lsp.drainNotifications();
  assert.equal(notes1[0].method, "textDocument/publishDiagnostics");
  assert.equal(notes1[0].params.diagnostics.length, 0);

  // 2. Context-aware completion after `-> ` suggests declared states!
  const compStates = lsp.handleMessage({
    jsonrpc: "2.0",
    id: 2,
    method: "textDocument/completion",
    params: { textDocument: { uri }, position: { line: 2, character: 12 } },
  });
  const labels = (compStates?.result as Array<{ label: string }>).map((c) => c.label);
  assert.ok(labels.includes("review"));
  assert.ok(labels.includes("done"));

  // 3. Hover & go-to-definition on `review` in `on go -> review`
  const hoverResp = lsp.handleMessage({
    jsonrpc: "2.0",
    id: 3,
    method: "textDocument/hover",
    params: { textDocument: { uri }, position: { line: 2, character: 13 } },
  });
  assert.match(hoverResp?.result.contents.value, /state review/);

  const defResp = lsp.handleMessage({
    jsonrpc: "2.0",
    id: 4,
    method: "textDocument/definition",
    params: { textDocument: { uri }, position: { line: 2, character: 13 } },
  });
  assert.equal(defResp?.result.range.start.line, 4);

  // 4. Rename `review` -> `human_review` updates both ref and decl!
  const renResp = lsp.handleMessage({
    jsonrpc: "2.0",
    id: 5,
    method: "textDocument/rename",
    params: { textDocument: { uri }, position: { line: 2, character: 13 }, newName: "human_review" },
  });
  assert.equal(renResp?.result.changes[uri].length, 2);

  // 5. Open broken file -> publishes red diagnostic!
  lsp.handleMessage({
    jsonrpc: "2.0",
    method: "textDocument/didChange",
    params: {
      textDocument: { uri },
      contentChanges: [{ text: "state s { on go -> nonexistent }" }],
    },
  });
  const notes2 = lsp.drainNotifications();
  assert.equal(notes2[0].params.diagnostics.length, 1);
  assert.match(notes2[0].params.diagnostics[0].message, /Unknown transition target state 'nonexistent'/);

  // 6. Content-Length LSP wire framing helper
  const framed = encodeLspFrame({ jsonrpc: "2.0", id: 1, result: null }).toString("utf8");
  assert.ok(framed.startsWith("Content-Length: "));
  assert.ok(framed.includes("\r\n\r\n"));
});
