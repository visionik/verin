import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const ROOT = resolve(import.meta.dirname, "..");

describe("Website Update & Interactive Notebook Tutorial (/tutorial)", () => {
  it("builds website/dist with tutorial.html, tutorial.md, tutorial.js, tutorial-lessons.js, and verifies ALL 26+ notebook cells in the browser WASM engine", async () => {
    execFileSync(process.execPath, [join(ROOT, "website", "build.ts")], {
      cwd: ROOT,
      stdio: "pipe",
    });

    assert.ok(existsSync(join(ROOT, "website", "dist", "tutorial.html")), "tutorial.html missing");
    assert.ok(existsSync(join(ROOT, "website", "dist", "tutorial.md")), "tutorial.md missing");
    assert.ok(existsSync(join(ROOT, "website", "dist", "assets", "tutorial.js")), "assets/tutorial.js missing");
    assert.ok(existsSync(join(ROOT, "website", "dist", "assets", "tutorial-lessons.js")), "assets/tutorial-lessons.js missing");
    assert.ok(readFileSync(join(ROOT, "website", "dist", "index.html"), "utf8").includes("/tutorial"), "index.html missing /tutorial link");
    assert.ok(readFileSync(join(ROOT, "website", "dist", "playground.html"), "utf8").includes("out-gpu"), "playground.html missing GPU/WGSL tab");
    assert.ok(readFileSync(join(ROOT, "website", "dist", "llms.txt"), "utf8").includes("/tutorial.md"), "llms.txt missing /tutorial.md");

    const entryUrl = pathToFileURL(join(ROOT, "website", "dist", "engine", "browser-entry.js")).href;
    const lessonsUrl = pathToFileURL(join(ROOT, "website", "assets", "tutorial-lessons.js")).href;

    const entry = await import(entryUrl);
    const { TUTORIAL_CHAPTERS } = await import(lessonsUrl);
    assert.equal(TUTORIAL_CHAPTERS.length, 11, "Expected Welcome intro (Ch 0) + 10 progressive tutorial chapters");
    assert.equal(TUTORIAL_CHAPTERS[0].id, "welcome");
    assert.equal(TUTORIAL_CHAPTERS[0].isIntro, true);

    let totalChecked = 0;
    for (const ch of TUTORIAL_CHAPTERS) {
      for (const cell of ch.cells) {
        totalChecked++;
        const compiled = entry.compileInBrowser(cell.source);
        assert.ok(compiled, `Cell ${cell.id} failed to compile`);

        if (compiled.hasFlows && Array.isArray(cell.flowEvents)) {
          const flowRes = entry.runFlowInBrowser(cell.source, cell.flowEvents);
          assert.ok(flowRes.logs.join("").length > 0, `Flow cell ${cell.id} expected PTY log output`);
          assert.ok(flowRes.summary.mermaid.includes("@cpu(0)"), `Flow cell ${cell.id} expected @cpu(0) placement in Mermaid`);
          assert.ok(flowRes.summary.mermaid.includes("@gpu(0)"), `Flow cell ${cell.id} expected @gpu(0) placement in Mermaid`);
        } else {
          const session = entry.createBrowserSession(compiled, {}, undefined, [], Boolean(cell.allowUnsafeWasm));
          assert.ok(session.live.snapshot, `Cell ${cell.id} missing snapshot`);

          if (cell.id === "hello-world") {
            const ptyText = session.logs.join("");
            assert.ok(ptyText.includes("Hello, world!"), `hello-world cell must emit 'Hello, world!' to PTY logs, got: ${JSON.stringify(ptyText)}`);
            assert.deepEqual(session.live.snapshot.output, { greeting: "Hello, world!", ready: true });
          }

          if (cell.id === "inline-wasm-safe") {
            assert.deepEqual(session.live.snapshot.output, { hamming: 4, simdSum: 42 });
          }

          if (cell.id === "inline-wasm-unsafe") {
            assert.deepEqual(session.live.snapshot.output, { index: 29 });
          }

          if (cell.showGpu) {
            assert.ok(compiled.wgsl.includes("@compute"), `GPU cell ${cell.id} missing WGSL @compute shader`);
            assert.ok(compiled.nvptx.includes("ptx_kernel"), `GPU cell ${cell.id} missing NVPTX kernel`);
            assert.ok(compiled.amdgpu.includes("amdgpu_kernel"), `GPU cell ${cell.id} missing AMDGPU kernel`);
          }

          if (cell.showInterface) {
            assert.ok(compiled.interfaceSummary.includes("Account"), `Interface cell ${cell.id} missing Account interface summary`);
          }

          if (cell.verify) {
            const vr = entry.verifyInBrowser(compiled);
            assert.equal(vr.ok, true, `Verify cell ${cell.id} failed verification: ${vr.explanation}`);
          }

          if (cell.runTests) {
            const tr = entry.runTestsInBrowser(cell.source);
            assert.ok(tr.results.length > 0 && tr.passed === tr.results.length && tr.failed === 0, `Test cell ${cell.id} failed inline tests: ${JSON.stringify(tr)}`);
          }
        }
      }
    }
    assert.ok(totalChecked >= 30, `Expected >= 30 verified tutorial cells, checked ${totalChecked}`);
  });
});
