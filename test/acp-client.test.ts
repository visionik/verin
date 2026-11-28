import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { compile, initMachine, runStdioProtocol, verifyWasm } from "../src/index.ts";

const ACP_PKG = resolve(import.meta.dirname, "../packages/acp/client.verin");
const ACP_EXAMPLE = resolve(import.meta.dirname, "../examples/14-acp-client.verin");

test("1. `use acp/client` imports package cleanly and builds valid ACP JSON-RPC 2.0 payloads", () => {
  const src = readFileSync(ACP_EXAMPLE, "utf8");
  const { wasm } = compile(src, { baseDir: dirname(ACP_EXAMPLE) });
  const res = initMachine(wasm, { workDir: "/repo", question: "Hello ACP!" });
  const out = res.output as any;
  assert.equal(out.init.method, "initialize");
  assert.equal(out.init.params.protocolVersion, 1);
  assert.equal(out.session.method, "session/new");
  assert.equal(out.session.params.cwd, "/repo");
  assert.equal(out.prompt.method, "session/prompt");
  assert.equal(out.prompt.params.prompt[0].text, "Hello ACP!");
});

test("2. packages/acp/client.verin compiles to .wasm, passes exhaustive safety verifyWasm, and runs live against a real ACP subprocess over stdio", async () => {
  const src = readFileSync(ACP_PKG, "utf8");
  const { wasm } = compile(src);

  // Exhaustively verify safety invariant `!(inState(prompting) && sessionId == "")`!
  const v = verifyWasm(wasm, { maxDepth: 6 });
  assert.equal(v.ok, true);

  // Spawn a real mock ACP agent subprocess communicating via NDJSON JSON-RPC 2.0 on stdin/stdout!
  const mockAgentScript = `
    const rl = require("node:readline").createInterface({ input: process.stdin });
    let pendingPromptId = null;
    const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
    rl.on("line", (line) => {
      if (!line.trim()) return;
      const msg = JSON.parse(line);
      if (msg.method === "initialize") {
        send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
      } else if (msg.method === "session/new") {
        send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-sess-42" } });
      } else if (msg.method === "session/prompt") {
        pendingPromptId = msg.id;
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: { sessionId: "acp-sess-42", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Checking " } } }
        });
        send({
          jsonrpc: "2.0",
          id: 99,
          method: "session/request_permission",
          params: { sessionId: "acp-sess-42", toolCall: { title: "Run tests" }, options: [{ optionId: "allow_once", name: "Allow" }] }
        });
      } else if (msg.id === 99 && msg.result) {
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: { sessionId: "acp-sess-42", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "all green!" } } }
        });
        send({ jsonrpc: "2.0", id: pendingPromptId, result: { stopReason: "end_turn" } });
      }
    });
  `;

  const chunks: string[] = [];
  const bridge = runStdioProtocol(wasm, process.execPath, ["-e", mockAgentScript], {
    inputs: { cwd: "/tmp", clientName: "statescript-test" },
    onEmit: (em) => {
      if (em.port === "chunk") chunks.push(String(em.args[0]));
    },
  });

  try {
    // 1. Handshake completes automatically (`initialize` -> `session/new` -> `emit ready`)
    const readyEm = await bridge.waitForEmit("ready", 4000);
    assert.equal(readyEm.args[0], "acp-sess-42");

    // 2. Send a prompt -> agent streams chunk 1 then asks for permission!
    bridge.sendEvent({ name: "prompt", args: ["Run the test suite"] });
    const permEm = await bridge.waitForEmit("permissionNeeded", 4000);
    assert.equal((permEm.args[0] as any).id, 99);
    assert.equal(bridge.live.snapshot.state, "awaitingPermission");

    // 3. Approve permission -> agent streams chunk 2 and completes the prompt!
    bridge.sendEvent({ name: "approve", args: ["allow_once"] });
    const doneEm = await bridge.waitForEmit("promptDone", 4000);
    assert.deepEqual(doneEm.args[0], {
      stopReason: "end_turn",
      text: "Checking all green!",
    });
    assert.deepEqual(chunks, ["Checking ", "all green!"]);
    assert.equal(bridge.live.snapshot.state, "idle");
  } finally {
    await bridge.close();
  }
});
