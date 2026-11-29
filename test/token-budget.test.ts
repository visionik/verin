import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { handleMcpJsonRpc, TOOL_DEFINITIONS } from "../src/mcp-server.ts";
import { getAgentPrimer } from "../src/skill.ts";

const ROOT = resolve(import.meta.dirname, "..");

function estimateTokens(text: string): number {
  return Math.ceil(Buffer.byteLength(text, "utf8") / 3.8);
}

test("1. AGENT_PRIMER stays strictly static and within CI token budget", () => {
  const p1 = getAgentPrimer();
  const p2 = getAgentPrimer();
  assert.equal(p1, p2, "AGENT_PRIMER must be strictly static for prompt-prefix caching");

  const bytes = Buffer.byteLength(p1, "utf8");
  const estTok = estimateTokens(p1);
  assert.ok(bytes <= 4200, `AGENT_PRIMER byte budget exceeded: ${bytes} > 4200`);
  assert.ok(estTok <= 1150, `AGENT_PRIMER token budget exceeded: ~${estTok} > 1150`);
});

test("2. MCP TOOL_DEFINITIONS stay within per-turn schema budget and use 1-token lowercase argument keys", () => {
  const raw = JSON.stringify(TOOL_DEFINITIONS);
  const bytes = Buffer.byteLength(raw, "utf8");
  assert.ok(bytes <= 3200, `MCP TOOL_DEFINITIONS schema exceeded 3200B ceiling: ${bytes}B`);

  const compactResp = handleMcpJsonRpc({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { compactTools: true });
  const compactBytes = Buffer.byteLength(JSON.stringify((compactResp?.result as any).tools), "utf8");
  assert.ok(compactBytes <= 3200, `compactTools list exceeded budget: ${compactBytes}B`);

  // Every advertised MCP parameter key must be a short single-word lowercase token (no multi-token camelCase keys)
  for (const tool of TOOL_DEFINITIONS) {
    const props = (tool.inputSchema as any)?.properties ?? {};
    for (const key of Object.keys(props)) {
      assert.match(
        key,
        /^[a-z]{2,10}$/,
        `MCP tool '${tool.name}' parameter '${key}' should be a short 1-token lowercase key (keep camelCase as backward-compat alias only)`,
      );
    }
  }
});

test("3. MCP responses emit compact JSON by default and verin check CLI is concise", () => {
  const runResp = handleMcpJsonRpc({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: { name: "verin_run", arguments: { code: "return 1 + 2" } },
  });
  const runText = (runResp?.result as any).content[0].text as string;
  assert.ok(!runText.includes("\n  "), "MCP verin_run must emit compact JSON by default");
  const runData = JSON.parse(runText);
  assert.equal(runData.ok, true);
  assert.equal(runData.output, 3);
  assert.equal(runData.wasmBytes, undefined, "done verin_run omits verbose wasmBytes unless full: true");

  const chkResp = handleMcpJsonRpc({
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: { name: "verin_check", arguments: { code: "return 42" } },
  });
  const chkText = (chkResp?.result as any).content[0].text as string;
  assert.equal(chkText, '{"ok":true}', "valid verin_check emits minimal compact JSON");

  // CLI `verin check` default output is a concise single line (~20 tokens), full manifest behind --manifest
  const cliDefault = execFileSync(
    process.execPath,
    [resolve(ROOT, "src/cli.ts"), "check", resolve(ROOT, "examples/03-pr-fix-race.verin")],
    { cwd: ROOT, encoding: "utf8" },
  ).trim();
  assert.ok(Buffer.byteLength(cliDefault, "utf8") < 160, `verin check default output too verbose: ${cliDefault}`);
  assert.match(cliDefault, /^OK /);

  const cliJson = execFileSync(
    process.execPath,
    [resolve(ROOT, "src/cli.ts"), "check", resolve(ROOT, "examples/03-pr-fix-race.verin"), "--json"],
    { cwd: ROOT, encoding: "utf8" },
  ).trim();
  assert.ok(!cliJson.includes("\n  "), "verin check --json emits compact JSON by default");
  assert.ok(Buffer.byteLength(cliJson, "utf8") < 180, `verin check --json too verbose: ${cliJson}`);
  assert.equal(JSON.parse(cliJson).ok, true);

  const cliManifest = execFileSync(
    process.execPath,
    [resolve(ROOT, "src/cli.ts"), "check", resolve(ROOT, "examples/03-pr-fix-race.verin"), "--manifest"],
    { cwd: ROOT, encoding: "utf8" },
  ).trim();
  const parsedManifest = JSON.parse(cliManifest);
  assert.equal(parsedManifest.ok, true);
  assert.ok(Array.isArray(parsedManifest.manifest?.states), "--manifest includes full CapabilityManifest");
});
