import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import verinPiExtension, { type PiCommandDef, type PiExtensionApi, type PiToolDef } from "../src/pi-extension.ts";

test("Pi native extension registers in-process WASM tools (verin_run/verify/trace/diff) and /verin-sandbox toggle", async () => {
  const tools = new Map<string, PiToolDef>();
  const commands = new Map<string, PiCommandDef>();
  let activeTools = ["read", "write", "edit", "bash", "verin_run", "verin_verify", "verin_trace", "verin_diff"];
  const notifications: string[] = [];

  const mockPi: PiExtensionApi = {
    registerTool: (def) => tools.set(def.name, def),
    registerCommand: (name, def) => commands.set(name, def),
    getActiveTools: () => activeTools,
    setActiveTools: (next) => {
      activeTools = [...next];
    },
  };
  verinPiExtension(mockPi);

  assert.deepEqual([...tools.keys()].sort(), ["verin_diff", "verin_run", "verin_trace", "verin_verify"]);
  assert.ok(commands.has("verin-sandbox"));
  assert.ok(commands.has("verin-doctor"));

  const ws = mkdtempSync(join(tmpdir(), "verin-pi-ws-"));
  try {
    mkdirSync(join(ws, "src"));
    writeFileSync(join(ws, "src", "a.ts"), "// TODO: x\nexport const a = 1;\n");
    writeFileSync(join(ws, "src", "b.ts"), "export const b = 2;\n");

    const ctx = { cwd: ws, ui: { notify: (m: string) => notifications.push(m) } };

    // 1. In-process read-only verin_run works with zero MCP subprocess
    const runRes = await tools.get("verin_run")!.execute(
      "t1",
      {
        source: `use fs\nreturn fs.glob("src/*.ts") |> map(fs.read) |> where(.text.has("TODO")) |> pluck(.path)`,
      },
      undefined,
      undefined,
      ctx,
    );
    const runData = JSON.parse(runRes.content[0].text);
    assert.equal(runData.ok, true);
    assert.deepEqual(runData.output, ["src/a.ts"]);
    assert.ok(runData.wasmBytes > 0);
    assert.ok(typeof runData.journalHash === "string" && runData.journalHash.length === 64);

    // 2. Write attempt is blocked under default fs:ro sandbox
    const writeRes = await tools.get("verin_run")!.execute(
      "t2",
      { source: `use fs\nfs.write("pwn.txt", "nope")\nreturn true` },
      undefined,
      undefined,
      ctx,
    );
    const writeData = JSON.parse(writeRes.content[0].text);
    assert.equal(writeData.ok, false);
    assert.equal(existsSync(join(ws, "pwn.txt")), false);

    // 2b. Disallowed capability (`use sh`) is blocked by Pi sandbox policy
    const shRes = await tools.get("verin_run")!.execute(
      "t2b",
      { source: `use sh\nreturn $\`echo hi\`` },
      undefined,
      undefined,
      ctx,
    );
    const shData = JSON.parse(shRes.content[0].text);
    assert.equal(shData.ok, false);
    assert.match(shData.error, /Capability denied/);

    // 3. verin_verify catches safety violation and explains it
    const badVerify = await tools.get("verin_verify")!.execute("t3", {
      source: `var ok = false\ninvariant !(inState(live) && !ok)\nstate start { on ship -> live }\nfinal state live\n`,
    });
    const badData = JSON.parse(badVerify.content[0].text);
    assert.equal(badData.ok, false);
    assert.match(badData.explanation, /live/);

    // 4. verin_trace steps statechart and records var diffs
    const traceRes = await tools.get("verin_trace")!.execute(
      "t4",
      {
        source: `var n = 0\nstate idle { on inc { n += 1 } -> done }\nfinal state done\n`,
        events: ["inc"],
      },
      undefined,
      undefined,
      ctx,
    );
    const traceData = JSON.parse(traceRes.content[0].text);
    assert.equal(traceData.ok, true);
    assert.equal(traceData.trace.finalState, "done");
    assert.match(traceData.timeline, /n: 0 -> 1/);

    // 5. verin_diff flags breaking state removal & capability escalation
    const diffRes = await tools.get("verin_diff")!.execute("t5", {
      oldSource: `state a { on go -> b }\nfinal state b\n`,
      newSource: `use sh\nstate c { on go { r = $\`true\` } -> b }\nfinal state b\n`,
    });
    const diffData = JSON.parse(diffRes.content[0].text);
    assert.equal(diffData.ok, true);
    assert.equal(diffData.compatible, false);
    assert.match(diffData.summary, /STATE_REMOVED/);
    assert.match(diffData.summary, /CAPABILITY_ESCALATION/);

    // 6. /verin-sandbox toggles strict Verin-only active tools and restores them cleanly
    await commands.get("verin-sandbox")!.handler("on", ctx);
    assert.deepEqual(activeTools, ["verin_run", "verin_verify", "verin_trace", "verin_diff"]);
    await commands.get("verin-sandbox")!.handler("off", ctx);
    assert.ok(activeTools.includes("bash"));
    assert.ok(activeTools.includes("read"));
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("Claude Code & Grok Build plugin manifests, MCP launcher, and PostToolUse hook validate cleanly", () => {
  const pkg = JSON.parse(readFileSync(resolve("package.json"), "utf8"));
  assert.ok(pkg.keywords.includes("pi-package"));
  assert.deepEqual(pkg.pi.extensions, ["./dist/pi-extension.js"]);
  assert.deepEqual(pkg.pi.skills, ["./skills"]);

  const market = JSON.parse(readFileSync(resolve(".claude-plugin/marketplace.json"), "utf8"));
  assert.equal(market.plugins[0].name, "verin");
  assert.equal(market.plugins[0].source, "./plugins/verin");

  const plugin = JSON.parse(readFileSync(resolve("plugins/verin/.claude-plugin/plugin.json"), "utf8"));
  assert.equal(plugin.name, "verin");

  const mcpCfg = JSON.parse(readFileSync(resolve("plugins/verin/.mcp.json"), "utf8"));
  assert.ok(mcpCfg.mcpServers.verin);

  const lspCfg = JSON.parse(readFileSync(resolve("plugins/verin/.lsp.json"), "utf8"));
  assert.ok(lspCfg.verin.extensionToLanguage[".verin"]);

  const hooksCfg = JSON.parse(readFileSync(resolve("plugins/verin/hooks/hooks.json"), "utf8"));
  assert.equal(hooksCfg.hooks.PostToolUse[0].matcher, "Write|Edit");

  assert.ok(existsSync(resolve("skills/verin/SKILL.md")));
  assert.ok(existsSync(resolve("plugins/verin/skills/verin/SKILL.md")));

  // Test PostToolUse hook on valid .verin, broken .verin, and non-.verin file
  const tmp = mkdtempSync(join(tmpdir(), "verin-hook-"));
  try {
    const goodFile = join(tmp, "ok.verin");
    const badFile = join(tmp, "bad.verin");
    const txtFile = join(tmp, "notes.txt");
    writeFileSync(goodFile, "return 1 + 2\n");
    writeFileSync(badFile, "# python comment syntax error\nreturn 1\n");
    writeFileSync(txtFile, "not verin\n");

    const hookScript = resolve("plugins/verin/bin/check-verin-hook.mjs");

    const okRes = spawnSync(process.execPath, [hookScript], {
      input: JSON.stringify({ tool_input: { file_path: goodFile } }),
      encoding: "utf8",
    });
    assert.equal(okRes.status, 0);

    const badRes = spawnSync(process.execPath, [hookScript], {
      input: JSON.stringify({ tool_input: { file_path: badFile } }),
      encoding: "utf8",
    });
    assert.equal(badRes.status, 2);
    assert.match(badRes.stderr, /Verin check failed/);

    const skipRes = spawnSync(process.execPath, [hookScript], {
      input: JSON.stringify({ tool_input: { file_path: txtFile } }),
      encoding: "utf8",
    });
    assert.equal(skipRes.status, 0);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
