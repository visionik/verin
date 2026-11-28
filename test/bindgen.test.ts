import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { compile, generateTypeScriptBindings } from "../src/index.ts";

test("1. statescript bindgen generates an executable, strongly-typed Node 22 TypeScript wrapper from .wasm", async () => {
  const dir = mkdtempSync(join(tmpdir(), "statescript-bindgen-"));
  try {
    const examplePath = resolve(import.meta.dirname, "../examples/11-verified-deploy.verin");
    const { wasm } = compile(readFileSync(examplePath, "utf8"));
    const runtimeUrl = pathToFileURL(resolve(import.meta.dirname, "../src/index.ts")).href;

    const tsCode = generateTypeScriptBindings(wasm, {
      name: "VerifiedDeploy",
      runtimeImport: runtimeUrl,
      inlineWasm: true,
    });

    assert.match(tsCode, /export type VerifiedDeployState =/);
    assert.match(tsCode, /"testing"/);
    assert.match(tsCode, /"deploying"/);
    assert.match(tsCode, /export type VerifiedDeployEvent =/);
    assert.match(tsCode, /name: "approve"/);
    assert.match(tsCode, /export function initVerifiedDeploy/);
    assert.match(tsCode, /export function stepVerifiedDeploy/);

    // Actually import and execute the generated TypeScript module on Node 22!
    const outFile = join(dir, "verified-deploy.ts");
    writeFileSync(outFile, tsCode, "utf8");
    const mod = await import(pathToFileURL(outFile).href);

    const s0 = mod.initVerifiedDeploy();
    assert.equal(s0.snapshot.state, "testing");
    const s1 = mod.stepVerifiedDeploy(s0.snapshot, { name: "passed" });
    assert.equal(s1.snapshot.state, "review");
    const s2 = mod.stepVerifiedDeploy(s1.snapshot, { name: "approve" });
    assert.equal(s2.snapshot.state, "deploying");
    const s3 = mod.stepVerifiedDeploy(s2.snapshot, { name: "shipped" });
    assert.equal(s3.snapshot.state, "done");
    assert.equal(s3.done, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
