import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  compile,
  emitCHeader,
  emitLlvm,
  generateNativeBindings,
  generateTypeScriptBindings,
} from "../src/index.ts";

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

test("2. bindgen C/TS/Python/Go/Rust handle SCXML dotted/wildcard events + packed bitset constants without duplicates", async () => {
  const dir = mkdtempSync(join(tmpdir(), "verin-bindgen-scxml-"));
  const root = resolve(import.meta.dirname, "..");
  try {
    const src = readFileSync(resolve(root, "examples/15-scxml-release-orchestrator.verin"), "utf8");
    const { checked, wasm } = compile(src);
    const runtimeUrl = pathToFileURL(resolve(root, "src/index.ts")).href;

    // 1. C header: zero duplicate macros, wildcard naming, bitset mask constants, clang clean
    const hdr = emitCHeader(checked, { symbolPrefix: "release" });
    assert.match(hdr, /#define RELEASE_EVENT_ERR_WILDCARD /);
    assert.match(hdr, /#define RELEASE_EVENT_ERR_BUILD /);
    assert.match(hdr, /#define RELEASE_EVENT_ERR_NET /);
    assert.match(hdr, /#define RELEASE_BITSET_GATEFLAGS_BUILT 1u/);
    assert.match(hdr, /#define RELEASE_BITSET_GATEFLAGS_ALL 15u/);
    assert.match(hdr, /release_machine_step_fast/);
    // Default (unprefixed) C header preserves VERIN_* compatibility
    const defaultHdr = emitCHeader(checked);
    assert.match(defaultHdr, /#define VERIN_EVENT_ERR_WILDCARD /);
    assert.match(defaultHdr, /#define VERIN_BITSET_GATEFLAGS_ALL 15u/);
    const cMacros = [...hdr.matchAll(/#define ([A-Za-z0-9_]+)/g)].map((m) => m[1]);
    assert.equal(new Set(cMacros).size, cMacros.length, "duplicate C #define macros");
    const hdrFile = join(dir, "release.h");
    writeFileSync(hdrFile, hdr, "utf8");
    execFileSync("clang", ["-std=c11", "-Wall", "-Wextra", "-fsyntax-only", `-I${resolve(root, "runtime")}`, hdrFile]);

    // 2. TypeScript wrapper: bitset constants, typed vars, executable on Node 22
    const tsCode = generateTypeScriptBindings(wasm, {
      name: "ReleaseOrchestrator",
      runtimeImport: runtimeUrl,
      inlineWasm: true,
    });
    assert.match(tsCode, /export const GateFlags = \{/);
    assert.match(tsCode, /built: 1,/);
    assert.match(tsCode, /ALL: 15,/);
    assert.match(tsCode, /flags: number;/);
    const tsFile = join(dir, "release.ts");
    writeFileSync(tsFile, tsCode, "utf8");
    const mod = await import(pathToFileURL(tsFile).href);
    assert.equal(mod.GateFlags.ALL, 15);
    assert.equal(mod.GateFlags.built | mod.GateFlags.tested, 3);
    const r0 = mod.initReleaseOrchestrator();
    assert.equal(r0.snapshot.state, "pipeline.build");
    const r1 = mod.stepReleaseOrchestrator(r0.snapshot, { name: "build_ok" });
    assert.equal(r1.snapshot.state, "pipeline.verify");
    const r2 = mod.stepReleaseOrchestrator(r1.snapshot, { name: "checks_ok" });
    assert.equal(r2.snapshot.state, "live");
    assert.equal(mod.viewsReleaseOrchestrator(r2.snapshot).status.flagsRaw, mod.GateFlags.ALL);

    // 3. Go cgo: zero duplicate EventErr consts, dotted names preserved, bitsets + states emitted
    const goCode = generateNativeBindings(checked, { name: "Release", lang: "go" });
    assert.match(goCode, /EventErrWildcard int32 =/);
    assert.match(goCode, /EventErrBuild int32 =/);
    assert.match(goCode, /EventErrNet int32 =/);
    assert.match(goCode, /StatePipelineBuild int32 =/);
    assert.match(goCode, /BitsetGateFlagsBuilt uint32 = 1/);
    assert.match(goCode, /BitsetGateFlagsAll uint32 = 15/);
    const goConsts = [...goCode.matchAll(/\t([A-Za-z0-9_]+) (?:int32|uint32) =/g)].map((m) => m[1]);
    assert.equal(new Set(goConsts).size, goConsts.length, `duplicate Go consts: ${goConsts}`);

    // 4. Rust FFI: bitset mod, state consts, wildcard event, zero duplicates
    const rustCode = generateNativeBindings(checked, { name: "Release", lang: "rust" });
    assert.match(rustCode, /pub const STATE_PIPELINE_BUILD: i32 =/);
    assert.match(rustCode, /pub const EVENT_ERR_WILDCARD: i32 =/);
    assert.match(rustCode, /pub const EVENT_ERR_BUILD: i32 =/);
    assert.match(rustCode, /pub mod gate_flags \{/);
    assert.match(rustCode, /pub const ALL: u32 = 15;/);

    // 5. Python ctypes: syntax clean, bitset class, and live execution against compiled .so
    const pyCode = generateNativeBindings(checked, { name: "Release", lang: "python" });
    assert.match(pyCode, /class GateFlags:/);
    assert.match(pyCode, /EVENT_ERR_WILDCARD =/);
    assert.match(pyCode, /EVENT_ERR_BUILD =/);
    const pyFile = join(dir, "release_wrap.py");
    writeFileSync(pyFile, pyCode, "utf8");
    const llFile = join(dir, "release.ll");
    const soFile = join(dir, "librelease.so");
    writeFileSync(llFile, emitLlvm(checked), "utf8");
    execFileSync("clang", [
      "-O2", "-shared", "-fPIC",
      `-I${resolve(root, "runtime")}`,
      llFile, resolve(root, "runtime/verin_rt.c"), "-lm", "-o", soFile,
    ]);
    const pyOut = execFileSync(
      "python3",
      [
        "-c",
        `import sys, json; sys.path.insert(0, ${JSON.stringify(dir)}); from release_wrap import ReleaseMachine, GateFlags
with ReleaseMachine(lib_path=${JSON.stringify(soFile)}) as m:
    m.step(m.EVENT_BUILD_OK)
    m.step(m.EVENT_PAUSE)
    m.step(m.EVENT_RESUME)
    m.step(m.EVENT_CHECKS_OK)
    st = m.view(m.VIEW_STATUS)
    assert m.state == "live", m.state
    assert st["flagsRaw"] == GateFlags.ALL, st
    print(json.dumps({"state": m.state, "flags": st["flagsRaw"]}))`,
      ],
      { encoding: "utf8" },
    ).trim();
    assert.deepEqual(JSON.parse(pyOut), { state: "live", flags: 15 });

    // 6. Regression: Python ctypes & Node N-API string event args must survive step_fast arena reset without clobbering
    const clobberSrc = `
var saved = ""
view get(): str = saved
state ready {
  on save(msg: str) {
    tmp = "CLOBBERED-" + "ARENA-DATA-1234567890"
    if tmp.len > 0 { saved = msg }
  }
}
`;
    const clobberChecked = compile(clobberSrc).checked;
    const clobberPy = generateNativeBindings(clobberChecked, { name: "Echo", lang: "python" });
    const clobberNapi = generateNativeBindings(clobberChecked, { name: "Echo", lang: "node", headerFile: "echo.h" });
    assert.match(clobberNapi, /verin_promote/);
    assert.match(clobberNapi, /verin_release_val/);
    assert.match(clobberNapi, /js_state_id/);
    writeFileSync(join(dir, "echo_wrap.py"), clobberPy, "utf8");
    writeFileSync(join(dir, "echo.ll"), emitLlvm(clobberChecked, { mode: "fast" }), "utf8");
    const echoSo = join(dir, "libecho.so");
    execFileSync("clang", [
      "-O2", "-shared", "-fPIC",
      `-I${resolve(root, "runtime")}`,
      join(dir, "echo.ll"), resolve(root, "runtime/verin_rt.c"), "-lm", "-o", echoSo,
    ]);
    const echoOut = execFileSync(
      "python3",
      [
        "-c",
        `import sys; sys.path.insert(0, ${JSON.stringify(dir)}); from echo_wrap import EchoMachine
with EchoMachine(lib_path=${JSON.stringify(echoSo)}) as m:
    m.step(m.EVENT_SAVE, "hello-world-secret")
    assert m.view(m.VIEW_GET) == "hello-world-secret", repr(m.view(m.VIEW_GET))
    print(m.view(m.VIEW_GET))`,
      ],
      { encoding: "utf8" },
    ).trim();
    assert.equal(echoOut, "hello-world-secret");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
