import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import {
  compile,
  initMachine,
  initProject,
  INIT_TEMPLATES,
  runInlineTests,
  verifyWasm,
  type InitTemplateName,
} from "../src/index.ts";

test("verin init: all 4 starter templates compile, pass inline tests, and verify cleanly", () => {
  const templates = Object.keys(INIT_TEMPLATES) as InitTemplateName[];
  assert.deepEqual(templates.sort(), ["binary-protocol", "durable-workflow", "mcp-sandbox", "scxml-statechart"]);

  for (const tpl of templates) {
    const dir = mkdtempSync(join(tmpdir(), `verin-init-${tpl}-`));
    try {
      const res = initProject({ template: tpl, dir });
      assert.equal(res.template, tpl);
      assert.ok(res.created.length >= 2);
      assert.equal(res.skipped.length, 0);

      // Re-running without --force skips existing files cleanly
      const res2 = initProject({ template: tpl, dir });
      assert.equal(res2.created.length, 0);
      assert.equal(res2.skipped.length, res.created.length);

      const verinFile = res.created.find((f) => f.endsWith(".verin"));
      assert.ok(verinFile, `Template ${tpl} should create a .verin file`);
      const src = readFileSync(join(dir, verinFile!), "utf8");
      const { wasm } = compile(src, { baseDir: dir });

      const testSuite = runInlineTests(src, {
        baseDir: dir,
        hostOptions: tpl === "mcp-sandbox" ? { cwd: dir, allow: ["fs"], fsReadOnly: true } : undefined,
      });
      assert.ok(testSuite.passed >= 1, `Template ${tpl} should have >=1 passing inline test`);
      assert.equal(testSuite.failed, 0, `Template ${tpl} inline tests failed: ${JSON.stringify(testSuite)}`);

      if (tpl === "mcp-sandbox") {
        assert.ok(existsSync(join(dir, ".mcp.json")));
        const mcpCfg = JSON.parse(readFileSync(join(dir, ".mcp.json"), "utf8"));
        assert.ok(mcpCfg.mcpServers?.verin);
        const runRes = initMachine(wasm, {}, { cwd: dir, allow: ["fs"], fsReadOnly: true });
        assert.equal(runRes.ok, true);
        assert.equal(runRes.done, true);
        assert.ok(Array.isArray(runRes.output));
      } else {
        const proof = verifyWasm(wasm, { maxDepth: 12, maxStates: 500 });
        assert.equal(proof.ok, true, `Template ${tpl} verifyWasm failed: ${proof.violation?.message}`);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("verin init CLI scaffolds project and .github/actions/verin-verify/action.yml exists", () => {
  const dir = mkdtempSync(join(tmpdir(), "verin-init-cli-"));
  const cliPath = resolve("src/cli.ts");
  try {
    const out = execFileSync(process.execPath, [cliPath, "init", "durable-workflow", "--dir", dir], {
      encoding: "utf8",
    });
    assert.match(out, /Initialized Verin 'durable-workflow'/);
    assert.ok(existsSync(join(dir, "workflow.verin")));
    assert.ok(existsSync(join(dir, "README.md")));

    // Subcommand --help must print usage and NEVER create files or execute side effects
    const helpDir = mkdtempSync(join(tmpdir(), "verin-init-help-"));
    try {
      const helpOut = execFileSync(process.execPath, [cliPath, "init", "--help"], {
        cwd: helpDir,
        encoding: "utf8",
      });
      assert.match(helpOut, /scxml-statechart/);
      assert.equal(existsSync(join(helpDir, "audit.verin")), false);
      assert.equal(existsSync(join(helpDir, ".mcp.json")), false);

      const docHelp = execFileSync(process.execPath, [cliPath, "doctor", "--help"], { encoding: "utf8" });
      assert.match(docHelp, /Usage: verin doctor/);
    } finally {
      rmSync(helpDir, { recursive: true, force: true });
    }

    const actionPath = resolve(".github/actions/verin-verify/action.yml");
    assert.ok(existsSync(actionPath));
    const actionYaml = readFileSync(actionPath, "utf8");
    assert.match(actionYaml, /verin verify/);
    assert.match(actionYaml, /GITHUB_STEP_SUMMARY/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
