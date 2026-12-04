import assert from "node:assert/strict";
import test from "node:test";
import { PLAYGROUND_EXAMPLES, startPlaygroundServer } from "../src/index.ts";

async function postJson(url: string, body: unknown) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await res.json();
  return { status: res.status, data };
}

test("1. Playground serves SPA HTML and all curated examples compile, run, and pass inline tests", async () => {
  const srv = await startPlaygroundServer({ port: 0, host: "127.0.0.1" });
  try {
    const htmlRes = await fetch(`${srv.url}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.ok(html.includes("Verin Playground"));
    assert.ok(html.includes("v0.6.0 Playground"));
    assert.ok(html.includes("panel-bench"));
    assert.ok(html.includes("quickfix-bar"));
    assert.ok(html.includes("registerCodeActionProvider"));
    assert.ok(html.includes("registerCompletionItemProvider"));
    assert.ok(html.includes("registerHoverProvider"));

    const exRes = await fetch(`${srv.url}/api/examples`);
    assert.equal(exRes.status, 200);
    const exJson = await exRes.json();
    assert.equal(exJson.examples.length, PLAYGROUND_EXAMPLES.length);
    assert.ok(exJson.examples.length >= 6);

    for (const ex of PLAYGROUND_EXAMPLES) {
      // Analyze via LSP
      const an = await postJson(`${srv.url}/api/lsp/analyze`, { source: ex.source });
      assert.equal(an.status, 200, `analyze failed for ${ex.id}`);
      const errors = (an.data.diagnostics ?? []).filter((d: any) => d.severity === 1);
      assert.equal(errors.length, 0, `unexpected errors in ${ex.id}: ${JSON.stringify(errors)}`);
      assert.ok(an.data.mermaid.length > 10, `expected Mermaid diagram for ${ex.id}`);

      // Init machine or flow
      const init = await postJson(`${srv.url}/api/init`, { source: ex.source });
      assert.equal(init.status, 200, `init failed for ${ex.id}: ${JSON.stringify(init.data)}`);
      assert.equal(init.data.ok, true);

      // Run inline tests if present
      if (an.data.hasTests) {
        const tst = await postJson(`${srv.url}/api/test`, { source: ex.source });
        assert.equal(tst.status, 200, `test failed for ${ex.id}: ${JSON.stringify(tst.data)}`);
        assert.equal(tst.data.failed, 0, `inline test failures in ${ex.id}: ${JSON.stringify(tst.data.results)}`);
        assert.ok(tst.data.passed > 0, `expected passing tests in ${ex.id}`);
      }
    }
  } finally {
    await srv.close();
  }
});

test("2. Playground supports interactive stepping, virtual timers, edited tests, LSP IntelliSense, verify, fmt, and export", async () => {
  const srv = await startPlaygroundServer({ port: 0, host: "127.0.0.1" });
  try {
    const cart = PLAYGROUND_EXAMPLES.find((e) => e.id === "cart-views")!;

    // 1. Interactive init + step + live views + virtual timer
    const init = await postJson(`${srv.url}/api/init`, { source: cart.source });
    assert.equal(init.data.snapshot.state, "open");
    assert.equal(init.data.views.total, 0);

    const step1 = await postJson(`${srv.url}/api/step`, {
      source: cart.source,
      snapshot: init.data.snapshot,
      event: { name: "add_item", args: ["Matcha", 7] },
    });
    assert.equal(step1.status, 200);
    assert.equal(step1.data.views.count, 1);
    assert.equal(step1.data.views.total, 7);

    const timer = step1.data.snapshot.waiting.timers[0];
    assert.ok(timer, "expected 24h timer");
    const stepTimer = await postJson(`${srv.url}/api/step`, {
      source: cart.source,
      snapshot: step1.data.snapshot,
      event: { name: timer.id, args: [] },
    });
    assert.equal(stepTimer.data.done, true);
    assert.equal(stepTimer.data.snapshot.state, "expired");

    // 2. User edits an inline test in the editor and sees the assertion failure cleanly
    const editedSource = cart.source.replace("assert run.total == 8", "assert run.total == 999");
    const editedTest = await postJson(`${srv.url}/api/test`, { source: editedSource });
    assert.equal(editedTest.status, 200);
    assert.equal(editedTest.data.ok, false);
    assert.equal(editedTest.data.failed, 1);
    assert.ok(editedTest.data.results.some((r: any) => !r.passed && r.error));

    // 3. LSP IntelliSense completions (`fs.` and `| `) and hover
    const compFs = await postJson(`${srv.url}/api/lsp/complete`, {
      source: "use fs\nstate a {\n  x = fs.\n}\n",
      line: 2,
      character: 9,
    });
    assert.equal(compFs.status, 200);
    assert.ok(compFs.data.items.some((it: any) => it.label === "read"));
    assert.ok(compFs.data.items.some((it: any) => it.label === "glob"));

    const compPipe = await postJson(`${srv.url}/api/lsp/complete`, {
      source: "state a {\n  x = [1, 2] |> \n}\n",
      line: 1,
      character: 16,
    });
    assert.ok(compPipe.data.items.some((it: any) => it.label === "where"));
    assert.ok(compPipe.data.items.some((it: any) => it.label === "tally"));

    const hover = await postJson(`${srv.url}/api/lsp/hover`, {
      source: "policy fast = retry(after: 1s)\nstate a { -> b }\nfinal state b\n",
      line: 0,
      character: 16,
    });
    assert.equal(hover.status, 200);
    assert.ok(typeof hover.data.contents === "string" && hover.data.contents.includes("retry"));

    // 4. Exhaustive verification: passing + broken counterexample
    const deploy = PLAYGROUND_EXAMPLES.find((e) => e.id === "verified-deploy")!;
    const vOk = await postJson(`${srv.url}/api/verify`, { source: deploy.source });
    assert.equal(vOk.status, 200);
    assert.equal(vOk.data.ok, true);
    assert.ok(vOk.data.statesExplored >= 4);

    const brokenDeploy = deploy.source.replace("    approved = true", "    // approved = true");
    const vFail = await postJson(`${srv.url}/api/verify`, { source: brokenDeploy });
    assert.equal(vFail.status, 200);
    assert.equal(vFail.data.ok, false);
    assert.equal(vFail.data.violation.kind, "safety");
    assert.ok(vFail.data.violation.counterexample.length > 0);
    assert.match(vFail.data.explanation, /FAILED: SAFETY INVARIANT VIOLATION/);

    // 4b. LSP Code Actions (quick-fixes) and 3-Engine Bench endpoint
    const qa = await postJson(`${srv.url}/api/lsp/codeAction`, {
      source: 'state a {\n  on go() { x = fs.read("a.json").text; y = json.parse(x) } -> missing\n}\n',
      startLine: 0,
      endLine: 3,
    });
    assert.equal(qa.status, 200);
    const qaTitles = (qa.data.actions || []).map((a: any) => a.title);
    assert.ok(qaTitles.includes("Add 'use fs'"));
    assert.ok(qaTitles.includes("Add 'final state missing'"));
    assert.ok(qaTitles.includes("Replace 'json.parse(' with 'json.decode('"));

    const benchRes = await postJson(`${srv.url}/api/bench`, {
      source: 'fn dbl(n: int): int { return n * 2 }\nview calc(n: int): int = dbl(n)\nstate r { on go(n: int) -> d(dbl(n)) }\nfinal state d(v)\n',
      view: "calc",
      args: [21],
      iters: 100,
      skipNative: true,
    });
    assert.equal(benchRes.status, 200);
    assert.equal(benchRes.data.ok, true);
    assert.equal(benchRes.data.report.expectedResult, 42);
    assert.match(benchRes.data.table, /safe-wasm/);
    assert.match(benchRes.data.table, /fast-wasm/);

    // 4c. Interactive Trace endpoint (/api/trace) with @timer stepping
    const traceRes = await postJson(`${srv.url}/api/trace`, {
      source: `
var count = 0
state idle {
  on inc() { count += 1 } -> cool
}
state cool {
  after 1s -> done(count)
}
final state done(v)
`,
      events: [{ name: "inc", args: [] }, { name: "@timer", args: [] }],
    });
    assert.equal(traceRes.status, 200);
    assert.equal(traceRes.data.ok, true);
    assert.equal(traceRes.data.report.finalState, "done");
    assert.equal(traceRes.data.report.finalVars.count, 1);
    assert.match(traceRes.data.timeline, /count: 0 -> 1/);
    assert.match(traceRes.data.timeline, /@timer\(after 1s\)/);

    // 5. Formatter & Formal Exports (Lean 4, TLA+, SMT, bindgen, manifest)
    const fmt = await postJson(`${srv.url}/api/fmt`, {
      source: "state a {\n  -> b\n}\nfinal state b\n",
    });
    assert.equal(fmt.status, 200);
    assert.ok(fmt.data.formatted.includes("state a"));

    for (const format of ["lean", "tla", "smt", "bindgen", "manifest"]) {
      const exp = await postJson(`${srv.url}/api/export`, { source: deploy.source, format });
      assert.equal(exp.status, 200, `export ${format} failed`);
      assert.ok(exp.data.content.length > 20, `empty export for ${format}`);
    }

    // 6. Cycle 60: v0.6.0 Playground badge, Monaco v0.6.0 keywords, & live bitset flag decoding
    const pageHtml = await (await fetch(srv.url)).text();
    assert.match(pageHtml, /v0\.6\.0 Playground/);
    for (const kw of ['"bitset"', '"initial"', '"always"', '"history"', '"deepHistory"', '"raise"', '"internal"', '"wasm"', '"const"']) {
      assert.ok(pageHtml.includes(kw), `Expected Monaco keyword ${kw} in playground HTML`);
    }
    const scxmlEx = PLAYGROUND_EXAMPLES.find((e) => e.id === "scxml-bitset");
    assert.ok(scxmlEx, "scxml-bitset example missing");
    const scInit = await postJson(`${srv.url}/api/init`, { source: scxmlEx.source, inputs: {} });
    assert.equal(scInit.status, 200);
    assert.equal(scInit.data.ok, true);
    assert.ok(scInit.data.bitsets?.GateFlags?.length === 4, "Expected GateFlags bitset metadata from /api/init");
    assert.equal(scInit.data.varBitsets?.flags, "GateFlags", "Expected flags -> GateFlags varBitsets mapping");
  } finally {
    await srv.close();
  }
});
