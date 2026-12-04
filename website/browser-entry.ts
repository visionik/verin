// Browser entrypoint for Verin Playground: 100% client-side compile, run, verify, diagram, format, formal export!
import "./shims/browser-init.js";
import { parse } from "./parser.js";
import { resolveProgramImports } from "./modules.js";
import { check } from "./checker.js";
import { emitWasm } from "./wasm-emit.js";
import { createLiveMachine, readManifest } from "./host.js";
import { verifyWasm, emitSmtLib, formatVerifyExplanation } from "./verify.js";
import { toMermaid } from "./diagram.js";
import { formatVerin } from "./fmt.js";
import { emitLean4, emitTlaPlus } from "./formal-emit.js";
import { emitWgsl, emitGpuDescriptors, validateWgslStatic, emitNvptxIr, emitAmdgpuIr, emitGpuFormalProofs } from "./gpu.js";
import { WebGpuRuntime, getSharedWebGpuRuntime } from "./webgpu-rt.js";
import { FlowRunner, flowToMermaid } from "./flow.js";
import { generateInterfaceSummary } from "./docgen.js";
import { runInlineTests } from "./test-runner.js";
import { traceExecution, formatTraceTimeline } from "./trace.js";
import { resetVirtualFs, listVirtualFiles } from "./shims/node-fs.js";

export function compileInBrowser(source: string) {
  const t0 = performance.now();
  const ast = resolveProgramImports(parse(source), { baseDir: "/workspace" });
  const checked = check(ast);
  const errs = checked.diagnostics.filter((d: any) => d.severity === "error");
  if (errs.length > 0) {
    const formatted = errs
      .map((e: any) => {
        const loc = e.span?.line ? `Line ${e.span.line}:${e.span.col ?? 1}: ` : "";
        return `${loc}${e.message}`;
      })
      .join("\n");
    throw new Error(formatted);
  }
  const hasFlows = (ast.flows?.length ?? 0) > 0;
  const wasm = emitWasm(checked, { mode: "safe" });
  const compileMs = performance.now() - t0;
  const manifest = readManifest(wasm);
  const mermaid = hasFlows && (ast.states?.length ?? 0) === 0 ? flowToMermaid(ast.flows[0]!) : toMermaid(checked);
  const sloc = source.split(/\r?\n/).filter((l) => {
    const t = l.trim();
    return t.length > 0 && !t.startsWith("//");
  }).length;

  // Build structured graph data directly from checked AST for our interactive SVG statechart renderer!
  const prog = checked.program as any;
  const statesList = prog.states ?? [];
  const graph = {
    states: statesList.map((s: any) => ({
      name: s.name,
      isFinal: Boolean(s.isFinal),
      isInitial: s.name === statesList[0]?.name,
      events: (s.onHandlers ?? []).map((h: any) => ({
        name: h.event,
        params: (h.params ?? []).map((p: any) => (typeof p === "string" ? p : p.name)),
        target: typeof h.target === "string" ? h.target : (h.target?.state ?? null),
      })),
      timers: (s.timers ?? []).map((tm: any) => ({
        duration: tm.durationRaw ?? (tm.durationMs ? `${tm.durationMs}ms` : "1s"),
        target: typeof tm.target === "string" ? tm.target : (tm.target?.state ?? null),
      })),
    })),
    views: (prog.views ?? []).map((v: any) => ({
      name: v.name,
      params: (v.params ?? []).map((p: any) => p.name),
    })),
    inputs: (prog.inputs ?? []).map((inp: any) => ({
      name: inp.name,
      typeName: inp.typeName ?? "any",
    })),
    invariants: (prog.invariants ?? []).length,
    eventually: (prog.eventuallyProps ?? []).length,
    tests: (prog.tests ?? []).length,
    capabilities: manifest.capabilities ?? [],
  };

  const gpuMeta = checked.gpuMeta;
  const hasGpu = Boolean(gpuMeta && gpuMeta.kernels.length > 0);
  const gpuDescriptors = hasGpu ? emitGpuDescriptors(checked) : [];
  const wgsl = hasGpu ? emitWgsl(checked) : "";
  const wgslValidation = gpuDescriptors.map((d) => ({ name: d.name, ...validateWgslStatic(d.wgsl) }));
  const nvptx = hasGpu ? emitNvptxIr(checked) : "";
  const amdgpu = hasGpu ? emitAmdgpuIr(checked) : "";
  const gpuProofs = hasGpu ? emitGpuFormalProofs(checked) : null;
  const interfaceSummary =
    (ast.structs?.length ?? 0) > 0 || (ast.enums?.length ?? 0) > 0 || Boolean(ast.unitName)
      ? generateInterfaceSummary(source)
      : "";

  return {
    ast,
    checked,
    wasm,
    manifest,
    mermaid,
    graph,
    compileMs,
    wasmBytes: wasm.byteLength,
    sloc,
    hasFlows,
    gpuMeta,
    gpuDescriptors,
    wgsl,
    wgslValidation,
    nvptx,
    amdgpu,
    gpuProofs,
    interfaceSummary,
  };
}

export function createBrowserSession(
  compiled: ReturnType<typeof compileInBrowser>,
  inputs: Record<string, unknown> = {},
  restoredSnapshot?: any,
  args: string[] = [],
  allowUnsafeWasm = false,
) {
  resetVirtualFs();
  const logs: string[] = [];
  const live = createLiveMachine(
    compiled.wasm,
    inputs,
    {
      cwd: "/workspace",
      args,
      ...(allowUnsafeWasm ? { allow: ["pty", "fs", "os", "gpu", "unsafe.wasm"] } : {}),
      mode: "safe",
      recordJournal: true,
      fuelLimit: 500_000,
      onPtyWrite: (chunk: string) => {
        logs.push(chunk);
      },
      shExec: (cmd: string) => {
        if (cmd.includes("npm test")) {
          logs.push("[sh] npm test -> 131 passing (42ms)\n");
          return { ok: true, code: 0, stdout: "131 passing", stderr: "" };
        }
        if (cmd.includes("deploy") || cmd.includes("kubectl")) {
          logs.push(`[sh] ${cmd} -> rollout complete\n`);
          return { ok: true, code: 0, stdout: "rollout complete", stderr: "" };
        }
        logs.push(`[sh] ${cmd}\n`);
        return { ok: true, code: 0, stdout: "ok", stderr: "" };
      },
    },
    restoredSnapshot,
  );
  return { live, logs, listVirtualFiles };
}

export function runFlowInBrowser(
  source: string,
  events: Array<{ node: string; name: string; args?: unknown[] }> = [],
) {
  resetVirtualFs();
  const ast = resolveProgramImports(parse(source), { baseDir: "/workspace" });
  const checked = check(ast);
  const errs = checked.diagnostics.filter((d: any) => d.severity === "error");
  if (errs.length > 0) throw new Error(errs.map((e: any) => e.message).join("\n"));
  const logs: string[] = [];
  const runner = new FlowRunner(ast, undefined, {
    cwd: "/workspace",
    mode: "safe",
    fuelLimit: 500_000,
    onPtyWrite: (chunk: string) => logs.push(chunk),
  });
  for (const ev of events) {
    runner.send(ev.node, { name: ev.name, args: ev.args ?? [] });
  }
  return { summary: runner.summary(), logs };
}

export function verifyInBrowser(compiled: ReturnType<typeof compileInBrowser>) {
  const t0 = performance.now();
  const result = verifyWasm(compiled.wasm, { maxDepth: 10, maxStates: 400 });
  const verifyMs = performance.now() - t0;
  const explanation = formatVerifyExplanation(result);
  return { ...result, verifyMs, explanation };
}

export interface BrowserQuickFix {
  title: string;
  apply: (src: string) => string;
}

const BROWSER_REFLEX_FIXES: Array<{ find: RegExp; title: string; replace: string }> = [
  { find: /\bjson\.parse\(/g, title: "Replace 'json.parse(' with 'json.decode('", replace: "json.decode(" },
  { find: /\bjson\.stringify\(/g, title: "Replace 'json.stringify(' with 'json.encode('", replace: "json.encode(" },
  { find: /\.startsWith\(/g, title: "Replace '.startsWith(' with '.starts('", replace: ".starts(" },
  { find: /\.endsWith\(/g, title: "Replace '.endsWith(' with '.ends('", replace: ".ends(" },
  { find: /\.includes\(/g, title: "Replace '.includes(' with '.has('", replace: ".has(" },
  { find: /\.length\b/g, title: "Replace '.length' with '.len'", replace: ".len" },
  { find: /===/g, title: "Replace '===' with '=='", replace: "==" },
  { find: /!==/g, title: "Replace '!==' with '!='", replace: "!=" },
];

export function getBrowserQuickFixes(source: string, errMsg = ""): BrowserQuickFix[] {
  const fixes: BrowserQuickFix[] = [];
  const capMatch = errMsg.match(/Undeclared capability ['"]([a-zA-Z0-9_]+)['"]/i);
  if (capMatch) {
    const cap = capMatch[1];
    fixes.push({
      title: `Add 'use ${cap}'`,
      apply: (s) => (/^\s*use\s+/m.test(s) ? s.replace(/^(\s*use\s+[^\n]+)/m, `$1, ${cap}`) : `use ${cap}\n${s}`),
    });
  }
  const stateMatch = errMsg.match(/Unknown target state ['"]([a-zA-Z0-9_]+)['"]/i);
  if (stateMatch) {
    const st = stateMatch[1];
    fixes.push({
      title: `Add 'final state ${st}'`,
      apply: (s) => `${s.trimEnd()}\n\nfinal state ${st}\n`,
    });
  }
  for (const r of BROWSER_REFLEX_FIXES) {
    if (r.find.test(source)) {
      r.find.lastIndex = 0;
      fixes.push({
        title: r.title,
        apply: (s) => s.replace(r.find, r.replace),
      });
    }
  }
  return fixes;
}

export function runTestsInBrowser(source: string) {
  resetVirtualFs();
  return runInlineTests(source, { cwd: "/workspace" });
}

export function formalExportsInBrowser(compiled: ReturnType<typeof compileInBrowser>) {
  return {
    lean4: emitLean4(compiled.checked),
    tlaPlus: emitTlaPlus(compiled.checked),
    smtLib: emitSmtLib(compiled.checked),
  };
}

export function traceInBrowser(
  source: string,
  events: Array<{ name: string; args?: unknown[] }> = [],
  inputs: Record<string, unknown> = {},
) {
  resetVirtualFs();
  const trace = traceExecution(source, {
    inputs,
    events: events.map((e) => ({ name: e.name, args: e.args ?? [] })),
    hostOptions: { cwd: "/workspace", mode: "safe", fuelLimit: 500_000 },
  });
  return { trace, timeline: formatTraceTimeline(trace) };
}

export async function probeBrowserWebGpu(compiled?: ReturnType<typeof compileInBrowser>) {
  const rt = getSharedWebGpuRuntime();
  const ok = await rt.init();
  const status = rt.getStatus();
  if (!ok || !compiled?.gpuDescriptors?.length) {
    return { ...status, compiledPipelines: [] as string[], errors: [] as string[] };
  }
  const compiledPipelines: string[] = [];
  const errors: string[] = [];
  for (const desc of compiled.gpuDescriptors) {
    try {
      rt.getPipeline(desc);
      compiledPipelines.push(desc.name);
    } catch (err: any) {
      errors.push(`${desc.name}: ${err?.message ?? String(err)}`);
    }
  }
  return { ...status, compiledPipelines, errors };
}

export {
  formatVerin,
  formatVerin as formatStateScript,
  listVirtualFiles,
  resetVirtualFs,
  emitWgsl,
  emitGpuDescriptors,
  validateWgslStatic,
  WebGpuRuntime,
  getSharedWebGpuRuntime,
  emitNvptxIr,
  emitAmdgpuIr,
  emitGpuFormalProofs,
  generateInterfaceSummary,
  flowToMermaid,
};
