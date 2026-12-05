#!/usr/bin/env node
import { existsSync, readdirSync, readFileSync, statSync, watch, writeFileSync } from "node:fs";
import { defaultLlvmTarget } from "./target.ts";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  compile,
  CompileError,
  emitLlvm,
  emitWasmRt,
  emitCHeader,
  normalizeSymbolPrefix,
  buildNativeBinary,
  buildNativeBundle,
  buildNativeFlowBinary,
  initMachine,
  stepMachine,
  readManifest,
  simulateWasm,
  parse,
  resolveProgramImports,
  check,
  FlowRunner,
  startStdioLsp,
  generateMarkdownDocs,
  generateInterfaceSummary,
  extractInterfaceData,
  autoFixVerin,
  enrichDiagnostic,
  runInlineTests,
  verifyWasm,
  formatVerifyExplanation,
  emitSmtLib,
  emitLean4,
  emitTlaPlus,
  serveTcpWasm,
  serveTcpFlow,
  generateTypeScriptBindings,
  generateNativeBindings,
  getAgentPrimer,
  formatVerin,
  startPlaygroundServer,
  startMcpHttpServer,
  startMcpStdioServer,
  DurableRuntime,
  startWorkerHttpServer,
  initProject,
  INIT_TEMPLATES,
  diffManifests,
  formatSemanticDiff,
  benchmarkVerin,
  formatBenchReport,
  runBenchBlocks,
  formatBenchSuiteReport,
  runDoctor,
  formatDoctorReport,
  traceExecution,
  formatTraceTimeline,
  runServiceCommand,
  type EmitWasmOptions,
  type InitTemplateName,
  type ExecutionMode,
  type FuelMeteringMode,
  type HostOptions,
  type LtoMode,
  type NativeBindgenLang,
  type NativeBuildProfile,
  type NativeOptLevel,
  type Snapshot,
} from "./index.ts";

function usage(exitCode = 1): never {
  const out = exitCode === 0 ? console.log : console.error;
  out(
    [
      "Usage:",
      "  verin run <file.verin> [--input k=v] [--snapshot file.json] [--event name[:arg1,arg2]] [mode flags]",
      "  verin trace <file.verin> [--input k=v] [--event name[:arg1,arg2]]... [--tick] [--view name[:args]] [--strict] [--json] [mode flags]",
      "  verin eval|(-e) '<code>|-' [--caps fs:ro,pty] [--root dir] [--fuel 500000] [--input k=v] [--raw|-r] [--json]",
      "  verin serve <file.verin> [--port 8080] [--host 127.0.0.1] [--root dir] [--binary] [--verify] [--tls-cert cert.pem --tls-key key.pem] [--site name] [--snapshot store.json] [mode flags]",
      "  verin bindgen <file.verin|file.wasm> [-o out.ts] [--name Machine] [--inline] [--target wasm|native --lang python|go|rust|node|swift|cs --lib ./libm.so --prefix pfx_ --dlopen]",
      "  verin check <file.verin> [--fix] [--json] [--watch]",
      "  verin fmt <file.verin> [--write|-w] [--check]",
      "  verin skill",
      "  verin compile <file.verin...> [-o out.wasm|out.ll|out.so|libout.a] [--target wasm|wasm-rt|llvm|native] [--gpu cpu|webgpu] [--prefix pfx_] [--profile dev|fast|release] [--lto off|thin|full] [--opt O0|O1|O2|O3] [--hide-runtime|--export-runtime] [--no-cache] [--emit-header out.h] [--mode safe|fast|raw] [--fuel full|loops|off] [--emit-lean out.lean] [--emit-tla out.tla] [--emit-smt out.smt2]",
      "  verin verify <file.verin> [--depth 12] [--max-states 1500] [--explain] [--watch]",
      "  verin export <file.verin> --format lean|tla|smt",
      "  verin diagram <file.verin>",
      "  verin doc <file.verin|dir> [--interface] [--json]",
      "  verin test <file.verin> [--doc] [--watch]",
      "  verin inspect <file.wasm>",
      "  verin sim <file.verin> [--seed 42] [--steps 500]",
      "  verin flow <file.verin> [--send node:event[:arg1,arg2]]",
      "  verin playground [--port 4173] [--host 127.0.0.1]",
      "  verin mcp [--http|--stdio] [--port 3100] [--host 127.0.0.1] [--root dir] [--caps fs:ro,pty] [--fuel 100000] [--rate-limit 30] [--burst 60] [--max-concurrent 16] [--max-body-bytes 262144] [--max-output-bytes 262144] [--max-batch 16] [--timeout-ms 5000]",
      "  verin worker <file.verin...> [--db ./verin.db] [--port 8090] [--host 127.0.0.1] [--poll-ms 250] [--verify] [--name wf]",
      "  verin spawn <workflow> [--db ./verin.db] [--id <id>] [--file <file.verin>] [--version v1] [--input k=v] [--idempotent]",
      "  verin send <instance-id> <event[:arg1,arg2]> [--db ./verin.db] [--key <idempotency-key>]",
      "  verin ps [--db ./verin.db] [--workflow <name>] [--state <state>] [--active|--done] [--json]",
      "  verin replay <instance-id> [--db ./verin.db] [--json]",
      "  verin init [mcp-sandbox|durable-workflow|binary-protocol|scxml-statechart] [--dir dir] [--force] [--list]",
      "  verin diff <old.verin> <new.verin> [--json]",
      "  verin service <install|upgrade|start|stop|restart|rollback|uninstall|list|status|inspect|logs|snapshot> ...",
      "  verin bench <file.verin> [--view name] [--args '[...]'] [--iters n] [--skip-native] [--lto off|thin|full] [--json]",
      "  verin doctor [--dir path] [--verify] [--no-scan] [--json]",
      "  verin lsp",
      "  verin --version | --help",
      "",
      "Mode & Performance Flags (individual switches override --mode preset):",
      "  --mode safe|fast|raw       Preset: safe (default), fast (fuel=loops, lazy snapshots), or raw (zero fuel/invariants/journal + raw exports)",
      "  --fuel full|loops|off      Compile-time fuel metering (default: full in safe, loops in fast)",
      "  --fuel-limit <n>           Per-step fuel budget limit (default: 1000000)",
      "  --invariants / --no-invariants         Toggle runtime invariant/ensure checks",
      "  --journal / --no-journal               Toggle SHA-256 hash-chained journal",
      "  --lazy-snapshots / --eager-snapshots   Toggle deferred snapshot/global flushing",
      "",
      "Native LLVM Build Flags (--target native):",
      "  --profile dev|fast|release Preset: fast (default: O3 + ThinLTO), dev (O1 + no LTO), release (O3 + Full LTO)",
      "  --lto off|thin|full        Link-Time Optimization mode (default: thin for O2/O3, off for O0/O1)",
      "  --opt O0|O1|O2|O3          Clang optimization level (default: O3)",
      "  --hide-runtime / --export-runtime      Hide internal C11 runtime symbols in .so builds (default: hidden; keeps FFI ABI)",
      "  --prefix <name>            Symbol prefix for native FFI exports (default: verin_; e.g. --prefix cow_mm_)",
      "  --no-cache                 Disable content-hashed runtime & ThinLTO build cache",
    ].join("\n"),
  );
  process.exit(exitCode);
}

const args = process.argv.slice(2);
const cmd = args[0];

const SUBCMD_HELP: Record<string, string> = {
  run: "Usage: verin run <file.verin> [--input k=v] [--snapshot file.json] [--event name[:arg1,arg2]] [--mode safe|fast|raw] [-- <args...>]",
  trace: "Usage: verin trace <file.verin> [event[:args]...] [--input k=v] [--event name[:arg1,arg2]]... [--events a,b] [--tick] [--view name[:args]] [--strict] [--json]",
  eval: "Usage: verin eval|(-e) '<code>|-' [--caps fs:ro,pty] [--root dir] [--fuel 500000] [--input k=v] [--raw|-r] [--json]",
  "-e": "Usage: verin eval|(-e) '<code>|-' [--caps fs:ro,pty] [--root dir] [--fuel 500000] [--input k=v] [--raw|-r] [--json]",
  compile: "Usage: verin compile <file.verin...> [-o out.wasm|out.ll|out.so|libout.a] [--target wasm|wasm-rt|llvm|native] [--prefix pfx_] [--profile dev|fast|release] [--lto off|thin|full] [--opt O0|O1|O2|O3] [--emit-header out.h] [--emit-lean out.lean] [--emit-tla out.tla] [--emit-smt out.smt2]",
  bindgen: "Usage: verin bindgen <file.verin|file.wasm> [-o out.ts] [--name Machine] [--inline] [--target wasm|native --lang python|go|rust|node|swift|cs --lib ./libm.so --prefix pfx_ --dlopen]",
  check: "Usage: verin check <file.verin> [--json] [--watch]",
  fmt: "Usage: verin fmt <file.verin> [--write|-w] [--check]",
  verify: "Usage: verin verify <file.verin> [--depth 12] [--max-states 1500] [--explain] [--watch]",
  export: "Usage: verin export <file.verin> --format lean|tla|smt",
  diagram: "Usage: verin diagram <file.verin>",
  doc: "Usage: verin doc <file.verin>",
  test: "Usage: verin test <file.verin> [--doc] [--watch]",
  inspect: "Usage: verin inspect <file.wasm>",
  sim: "Usage: verin sim <file.verin> [--seed 42] [--steps 500] [--runs 1]",
  flow: "Usage: verin flow <file.verin> [--send node:event[:arg1,arg2]]",
  serve: "Usage: verin serve <file.verin> [--port 8080] [--host 127.0.0.1] [--root dir] [--binary] [--verify]",
  playground: "Usage: verin playground [--port 4173] [--host 127.0.0.1]",
  mcp: "Usage: verin mcp [--http|--stdio] [--port 3100] [--host 127.0.0.1] [--root dir] [--caps fs:ro,pty] [--fuel 100000]",
  worker: "Usage: verin worker <file.verin...> [--db ./verin.db] [--port 8090] [--host 127.0.0.1] [--poll-ms 250] [--verify] [--name wf]",
  spawn: "Usage: verin spawn <workflow> [--db ./verin.db] [--id <id>] [--file <file.verin>] [--version v1] [--input k=v] [--idempotent]",
  send: "Usage: verin send <instance-id> <event[:arg1,arg2]> [--db ./verin.db] [--key <idempotency-key>]",
  ps: "Usage: verin ps [--db ./verin.db] [--workflow <name>] [--state <state>] [--active|--done] [--json]",
  replay: "Usage: verin replay <instance-id> [--db ./verin.db] [--json]",
  init: "Usage: verin init [mcp-sandbox|durable-workflow|binary-protocol|scxml-statechart] [--dir dir] [--force] [--list]",
  diff: "Usage: verin diff <old.verin> <new.verin> [--json]",
  bench: "Usage: verin bench <file.verin> [--view name] [--args '[...]'] [--iters n] [--skip-native] [--lto off|thin|full] [--json]",
  doctor: "Usage: verin doctor [--dir path] [--verify] [--no-scan] [--json]",
  lsp: "Usage: verin lsp (starts JSON-RPC 2.0 Language Server over stdio)",
  skill: "Usage: verin skill (prints the compact Verin AI agent primer)",
};

if (cmd && cmd in SUBCMD_HELP && (args[1] === "--help" || args[1] === "-h" || (cmd !== "eval" && cmd !== "-e" && args.slice(1).some((a) => a === "--help" || a === "-h")))) {
  console.log(SUBCMD_HELP[cmd]);
  process.exit(0);
}

if (cmd === "--version" || cmd === "-v" || cmd === "-V" || cmd === "version") {
  const pkgPath = resolve(dirname(fileURLToPath(import.meta.url)), "..", "package.json");
  const pkg = existsSync(pkgPath) ? JSON.parse(readFileSync(pkgPath, "utf8")) : { name: "verin-lang", version: "0.0.0" };
  console.log(`${pkg.name} ${pkg.version}`);
  process.exit(0);
} else if (cmd === "--help" || cmd === "-h" || cmd === "help") {
  usage(0);
} else if (cmd === "eval" || cmd === "-e") {
  let codeArg: string | undefined;
  let root = process.cwd();
  let capsSpec: string[] = [];
  let fuelLimit = 500_000;
  let rawOut = false;
  let asJson = false;
  const inputs: Record<string, unknown> = {};
  for (let i = 1; i < args.length; i++) {
    if (args[i] === "--root" && args[i + 1]) root = resolve(args[++i]);
    else if (args[i] === "--caps" && args[i + 1]) capsSpec = args[++i].split(",").map((s) => s.trim()).filter(Boolean);
    else if (args[i] === "--fuel" && args[i + 1]) fuelLimit = Number(args[++i]) || 500_000;
    else if (args[i] === "--raw" || args[i] === "-r") rawOut = true;
    else if (args[i] === "--json") asJson = true;
    else if (args[i] === "--input" && args[i + 1]) {
      const kv = args[++i];
      const eq = kv.indexOf("=");
      if (eq > 0) {
        const k = kv.slice(0, eq);
        const raw = kv.slice(eq + 1);
        try { inputs[k] = JSON.parse(raw); } catch { inputs[k] = raw; }
      }
    } else if (!args[i].startsWith("-") || args[i] === "-") {
      if (codeArg === undefined) codeArg = args[i];
    }
  }
  if (!codeArg) {
    console.error("Missing code argument. Usage: verin eval '<code>' [--caps fs:ro] [--raw] [--json]");
    process.exit(1);
  }
  let source = codeArg === "-" ? readFileSync(0, "utf8") : codeArg;
  if (codeArg !== "-" && !process.stdin.isTTY && /\bstdin\b/.test(source) && !("stdin" in inputs)) {
    const piped = readFileSync(0, "utf8");
    inputs.stdin = piped;
    if (!/\binput\s+stdin\b/.test(source)) {
      // Inject `input stdin: str` right after leading `use ...` directive (newline or semicolon separated)
      if (/^\s*use\s+[^;\n]+;/.test(source)) {
        source = source.replace(/^(\s*use\s+[^;\n]+;)/, "$1 input stdin: str;");
      } else if (/^\s*use\s+[^\n]+\n/.test(source)) {
        source = source.replace(/^(\s*use\s+[^\n]+\n)/, "$1input stdin: str\n");
      } else {
        source = `input stdin: str; ${source}`;
      }
    }
  }
  // Parse `--caps` policy (strict read-only fs:ro support; pure built-ins always permitted)
  const allowCaps = new Set<string>();
  let fsReadOnly = false;
  for (const tok of capsSpec) {
    if (tok === "none") continue;
    if (tok === "fs:ro" || tok === "fs=ro") {
      allowCaps.add("fs");
      fsReadOnly = true;
    } else if (tok === "fs:rw" || tok === "fs=rw" || tok === "fs") {
      allowCaps.add("fs");
      fsReadOnly = false;
    } else {
      allowCaps.add(tok.split(":")[0]);
    }
  }
  const pureBuiltins = new Set(["data", "json", "math", "bytes", "path", "ip", "glob", "map", "crypto"]);
  const { wasm } = compile(source, { baseDir: root, mode: "safe" });
  const manifest = readManifest(wasm);
  const denied = manifest.capabilities.filter((c) => !pureBuiltins.has(c) && !allowCaps.has(c));
  if (denied.length > 0) {
    console.error(
      `Capability denied by verin eval sandbox: [${denied.join(", ")}] (pass --caps ${denied.map((c) => (c === "fs" ? "fs:ro" : c)).join(",")})`,
    );
    process.exit(1);
  }
  const res = initMachine(wasm, inputs, {
    cwd: root,
    allow: [...allowCaps],
    fsReadOnly,
    fuelLimit,
  });
  if (!res.ok) {
    console.error(res.refused?.reason ?? "Execution failed");
    process.exit(1);
  }
  if (asJson) {
    console.log(
      JSON.stringify(
        {
          ok: res.ok,
          output: res.output,
          fuelUsed: res.fuelUsed,
          wasmBytes: wasm.byteLength,
          capabilities: manifest.capabilities,
        },
        null,
        2,
      ),
    );
  } else if (rawOut && typeof res.output === "string") {
    process.stdout.write(res.output + (res.output.endsWith("\n") ? "" : "\n"));
  } else {
    console.log(JSON.stringify(res.output, null, 2));
  }
  const evalFailed =
    res.done &&
    res.output !== null &&
    typeof res.output === "object" &&
    (res.output as { ok?: unknown }).ok === false;
  process.exit(evalFailed ? 1 : 0);
} else if (cmd === "lsp") {
  startStdioLsp();
} else if (cmd === "mcp") {
  let useStdio = false;
  let port = 3100;
  let host = "127.0.0.1";
  let root = process.cwd();
  let caps = ["fs:ro", "pty"];
  let fuelLimit = 100_000;
  let rateLimitRps: number | undefined;
  let rateLimitBurst: number | undefined;
  let maxConcurrent: number | undefined;
  let maxBodyBytes: number | undefined;
  let maxOutputBytes: number | undefined;
  let maxBatchSize: number | undefined;
  let maxWallTimeMs: number | undefined;
  let pretty = false;
  let compactTools = false;
  for (let i = 1; i < args.length; i++) {
    if (args[i] === "--stdio") useStdio = true;
    else if (args[i] === "--http") useStdio = false;
    else if (args[i] === "--pretty") pretty = true;
    else if (args[i] === "--compact-tools") compactTools = true;
    else if (args[i] === "--port" && args[i + 1]) port = Number(args[++i]);
    else if (args[i] === "--host" && args[i + 1]) host = args[++i];
    else if (args[i] === "--root" && args[i + 1]) root = resolve(args[++i]);
    else if (args[i] === "--caps" && args[i + 1]) caps = args[++i].split(",").map((s) => s.trim()).filter(Boolean);
    else if (args[i] === "--fuel" && args[i + 1]) fuelLimit = Number(args[++i]);
    else if (args[i] === "--rate-limit" && args[i + 1]) rateLimitRps = Number(args[++i]);
    else if (args[i] === "--burst" && args[i + 1]) rateLimitBurst = Number(args[++i]);
    else if (args[i] === "--max-concurrent" && args[i + 1]) maxConcurrent = Number(args[++i]);
    else if (args[i] === "--max-body-bytes" && args[i + 1]) maxBodyBytes = Number(args[++i]);
    else if (args[i] === "--max-output-bytes" && args[i + 1]) maxOutputBytes = Number(args[++i]);
    else if (args[i] === "--max-batch" && args[i + 1]) maxBatchSize = Number(args[++i]);
    else if (args[i] === "--timeout-ms" && args[i + 1]) maxWallTimeMs = Number(args[++i]);
  }
  const mcpOpts = {
    root,
    caps,
    fuelLimit,
    ...(pretty ? { pretty } : {}),
    ...(compactTools ? { compactTools } : {}),
    ...(rateLimitRps !== undefined ? { rateLimitRps } : {}),
    ...(rateLimitBurst !== undefined ? { rateLimitBurst } : {}),
    ...(maxConcurrent !== undefined ? { maxConcurrent } : {}),
    ...(maxBodyBytes !== undefined ? { maxBodyBytes } : {}),
    ...(maxOutputBytes !== undefined ? { maxOutputBytes } : {}),
    ...(maxBatchSize !== undefined ? { maxBatchSize } : {}),
    ...(maxWallTimeMs !== undefined ? { maxWallTimeMs, bodyTimeoutMs: maxWallTimeMs } : {}),
  };
  if (useStdio) {
    startMcpStdioServer(mcpOpts);
  } else {
    startMcpHttpServer({ host, port, ...mcpOpts }).then((handle) => {
      console.log(`Verin MCP Code-Mode Sandbox listening at ${handle.url} (root=${root}, caps=${caps.join(",")}, fuel=${fuelLimit})`);
      const shutdown = () => {
        handle.close().then(() => process.exit(0));
      };
      process.on("SIGINT", shutdown);
      process.on("SIGTERM", shutdown);
    });
  }
} else if (cmd === "skill") {
  process.stdout.write(getAgentPrimer());
} else if (cmd === "service") {
  const wantJson = args.includes("--json");
  runServiceCommand(args.slice(1))
    .then((res) => {
      if (wantJson) console.log(JSON.stringify({ ok: res.ok, ...res.data, message: res.message }, null, 2));
      else if (res.message) (res.ok ? console.log : console.error)(res.message);
      if (!res.ok) process.exit(res.exitCode);
    })
    .catch((err) => {
      const msg = err instanceof Error ? err.message : String(err);
      if (wantJson) console.log(JSON.stringify({ ok: false, error: msg }, null, 2));
      else console.error(msg);
      process.exit(1);
    });
} else if (cmd === "doctor") {
  let dir: string | undefined;
  let verifyFiles = false;
  let asJson = false;
  let scanFiles = true;
  let maxFiles = 200;
  for (let i = 1; i < args.length; i++) {
    if (args[i] === "--dir" && args[i + 1]) dir = args[++i];
    else if (args[i] === "--verify") verifyFiles = true;
    else if (args[i] === "--json") asJson = true;
    else if (args[i] === "--no-scan") scanFiles = false;
    else if (args[i] === "--max-files" && args[i + 1]) maxFiles = Math.max(1, Number(args[++i]) || 200);
    else if (!args[i].startsWith("-") && !dir) dir = args[i];
  }
  const report = runDoctor({ dir: dir ?? (scanFiles ? "." : undefined), scanFiles, verifyFiles, maxFiles });
  if (asJson) console.log(JSON.stringify(report, null, 2));
  else process.stdout.write(formatDoctorReport(report));
  if (!report.ok) process.exit(1);
} else if (cmd === "init") {
  let template: InitTemplateName = "mcp-sandbox";
  let dir = ".";
  let force = false;
  for (let i = 1; i < args.length; i++) {
    if ((args[i] === "--dir" || args[i] === "-d") && args[i + 1]) dir = args[++i];
    else if ((args[i] === "--template" || args[i] === "-t") && args[i + 1]) template = args[++i] as InitTemplateName;
    else if (args[i] === "--force" || args[i] === "-f") force = true;
    else if (args[i] === "--list") {
      for (const t of Object.values(INIT_TEMPLATES)) {
        console.log(`${t.name.padEnd(18)} ${t.description}`);
      }
      process.exit(0);
    } else if (args[i].startsWith("-")) {
      console.error(`Unknown option '${args[i]}' for 'verin init'. Run 'verin init --help' for usage.`);
      process.exit(1);
    } else {
      template = args[i] as InitTemplateName;
    }
  }
  const res = initProject({ template, dir, force });
  console.log(`Initialized Verin '${res.template}' project in ${res.dir}`);
  if (res.created.length > 0) console.log(`  Created: ${res.created.join(", ")}`);
  if (res.skipped.length > 0) console.log(`  Skipped (existing): ${res.skipped.join(", ")}`);
  console.log("Next steps:");
  for (const step of res.nextSteps) console.log(`  ${step}`);
} else if (cmd === "diff") {
  let asJson = false;
  const files: string[] = [];
  for (let i = 1; i < args.length; i++) {
    if (args[i] === "--json") asJson = true;
    else if (!args[i].startsWith("--")) files.push(args[i]);
  }
  if (files.length < 2) usage();
  const [oldPath, newPath] = files;
  const oldSrc = readFileSync(oldPath, "utf8");
  const newSrc = readFileSync(newPath, "utf8");
  const oldChecked = compile(oldSrc, { baseDir: dirname(resolve(oldPath)) }).checked;
  const newChecked = compile(newSrc, { baseDir: dirname(resolve(newPath)) }).checked;
  const diff = diffManifests(oldChecked.manifest, newChecked.manifest);
  if (asJson) {
    console.log(JSON.stringify(diff, null, 2));
  } else {
    process.stdout.write(formatSemanticDiff(diff));
  }
  if (!diff.compatible) process.exit(1);
} else if (cmd === "playground") {
  let port = 4173;
  let host = "127.0.0.1";
  for (let i = 1; i < args.length; i++) {
    if (args[i] === "--port" && args[i + 1]) port = Number(args[++i]);
    if (args[i] === "--host" && args[i + 1]) host = args[++i];
  }
  startPlaygroundServer({ port, host, baseDir: process.cwd() }).then((handle) => {
    console.log(`Verin Playground listening at ${handle.url}`);
    console.log("Press Ctrl+C to stop.");
    const shutdown = () => {
      handle.close().then(() => process.exit(0));
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
  });
} else if (cmd === "worker") {
  let dbPath = "./verin.db";
  let port = 8090;
  let host = "127.0.0.1";
  let pollMs = 250;
  let verify = false;
  let explicitName: string | undefined;
  const files: string[] = [];
  for (let i = 1; i < args.length; i++) {
    if (args[i] === "--db" && args[i + 1]) dbPath = args[++i];
    else if (args[i] === "--port" && args[i + 1]) port = Number(args[++i]);
    else if (args[i] === "--host" && args[i + 1]) host = args[++i];
    else if (args[i] === "--poll-ms" && args[i + 1]) pollMs = Number(args[++i]);
    else if (args[i] === "--verify") verify = true;
    else if (args[i] === "--name" && args[i + 1]) explicitName = args[++i];
    else if (!args[i].startsWith("--")) files.push(args[i]);
  }
  const runtime = new DurableRuntime({ dbPath: dbPath === ":memory:" ? ":memory:" : resolve(dbPath) });
  for (const f of files) {
    const abs = resolve(f);
    const src = readFileSync(abs, "utf8");
    const wfName =
      explicitName && files.length === 1
        ? explicitName
        : basename(abs).replace(/\.(verin|st)$/i, "");
    const rec = runtime.register(wfName, src, { baseDir: dirname(abs), verify });
    console.log(`Registered workflow '${rec.name}@${rec.version}' (${rec.wasmHash.slice(0, 12)})`);
  }
  startWorkerHttpServer(runtime, { host, port, pollMs }).then((handle) => {
    console.log(
      `Verin Durable Worker listening at ${handle.url} (db=${runtime.dbPath}, poll=${pollMs}ms)`,
    );
    const shutdown = () => {
      handle.close().then(() => {
        runtime.close();
        process.exit(0);
      });
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
  });
} else if (cmd === "spawn") {
  let dbPath = "./verin.db";
  let id: string | undefined;
  let filePath: string | undefined;
  let version: string | undefined;
  let idempotent = false;
  const inputs: Record<string, unknown> = {};
  const positionals: string[] = [];
  for (let i = 1; i < args.length; i++) {
    if (args[i] === "--db" && args[i + 1]) dbPath = args[++i];
    else if (args[i] === "--id" && args[i + 1]) id = args[++i];
    else if (args[i] === "--file" && args[i + 1]) filePath = args[++i];
    else if (args[i] === "--version" && args[i + 1]) version = args[++i];
    else if (args[i] === "--idempotent") idempotent = true;
    else if (args[i] === "--input" && args[i + 1]) {
      const kv = args[++i];
      const eq = kv.indexOf("=");
      if (eq > 0) inputs[kv.slice(0, eq)] = parseScalar(kv.slice(eq + 1));
    } else if (!args[i].startsWith("--")) {
      positionals.push(args[i]);
    }
  }
  let workflow = positionals[0];
  if (!workflow && !filePath) usage();
  const runtime = new DurableRuntime({ dbPath: dbPath === ":memory:" ? ":memory:" : resolve(dbPath) });
  try {
    if (filePath) {
      const abs = resolve(filePath);
      const src = readFileSync(abs, "utf8");
      workflow = workflow || basename(abs).replace(/\.(verin|st)$/i, "");
      runtime.register(workflow, src, { baseDir: dirname(abs), version });
    }
    const outcome = runtime.spawn(workflow!, id, inputs, { version, idempotent });
    console.log(
      JSON.stringify(
        {
          id: outcome.record.id,
          workflow: outcome.record.workflow,
          version: outcome.record.version,
          state: outcome.record.state,
          done: outcome.record.done,
          created: outcome.created,
          nextTimerMs: outcome.record.nextTimerMs,
          nextTimerId: outcome.record.nextTimerId,
        },
        null,
        2,
      ),
    );
  } finally {
    runtime.close();
  }
} else if (cmd === "send") {
  let dbPath = "./verin.db";
  let idempotencyKey: string | undefined;
  const positionals: string[] = [];
  for (let i = 1; i < args.length; i++) {
    if (args[i] === "--db" && args[i + 1]) dbPath = args[++i];
    else if ((args[i] === "--key" || args[i] === "--idempotency-key") && args[i + 1]) {
      idempotencyKey = args[++i];
    } else if (!args[i].startsWith("--")) {
      positionals.push(args[i]);
    }
  }
  const instanceId = positionals[0];
  const eventSpec = positionals[1];
  if (!instanceId || !eventSpec) usage();
  const colon = eventSpec.indexOf(":");
  const evName = colon >= 0 ? eventSpec.slice(0, colon) : eventSpec;
  const evArgs = colon >= 0 ? eventSpec.slice(colon + 1).split(",").map(parseScalar) : [];
  const runtime = new DurableRuntime({ dbPath: dbPath === ":memory:" ? ":memory:" : resolve(dbPath) });
  try {
    const outcome = runtime.send(instanceId, evName, evArgs, { idempotencyKey });
    console.log(
      JSON.stringify(
        {
          ok: outcome.ok,
          deduplicated: outcome.deduplicated,
          id: outcome.record.id,
          state: outcome.record.state,
          done: outcome.record.done,
          output: outcome.stepResult.output,
          refused: outcome.stepResult.refused,
          nextTimerMs: outcome.record.nextTimerMs,
        },
        null,
        2,
      ),
    );
    if (!outcome.ok) process.exitCode = 2;
  } finally {
    runtime.close();
  }
} else if (cmd === "ps") {
  let dbPath = "./verin.db";
  let workflow: string | undefined;
  let state: string | undefined;
  let done: boolean | undefined;
  let asJson = false;
  for (let i = 1; i < args.length; i++) {
    if (args[i] === "--db" && args[i + 1]) dbPath = args[++i];
    else if (args[i] === "--workflow" && args[i + 1]) workflow = args[++i];
    else if (args[i] === "--state" && args[i + 1]) state = args[++i];
    else if (args[i] === "--active") done = false;
    else if (args[i] === "--done") done = true;
    else if (args[i] === "--json") asJson = true;
  }
  const runtime = new DurableRuntime({ dbPath: dbPath === ":memory:" ? ":memory:" : resolve(dbPath) });
  try {
    const list = runtime.list({ workflow, state, done });
    if (asJson) {
      console.log(JSON.stringify(list, null, 2));
    } else if (list.length === 0) {
      console.log("(no instances)");
    } else {
      console.log("ID\tWORKFLOW\tVERSION\tSTATE\tDONE\tNEXT_TIMER");
      for (const inst of list) {
        const timerStr = inst.nextTimerMs ? new Date(inst.nextTimerMs).toISOString() : "-";
        console.log(`${inst.id}\t${inst.workflow}\t${inst.version}\t${inst.state}\t${inst.done}\t${timerStr}`);
      }
    }
  } finally {
    runtime.close();
  }
} else if (cmd === "replay") {
  let dbPath = "./verin.db";
  let asJson = false;
  const positionals: string[] = [];
  for (let i = 1; i < args.length; i++) {
    if (args[i] === "--db" && args[i + 1]) dbPath = args[++i];
    else if (args[i] === "--json") asJson = true;
    else if (!args[i].startsWith("--")) positionals.push(args[i]);
  }
  const instanceId = positionals[0];
  if (!instanceId) usage();
  const runtime = new DurableRuntime({ dbPath: dbPath === ":memory:" ? ":memory:" : resolve(dbPath) });
  try {
    const audit = runtime.replay(instanceId);
    if (asJson) {
      console.log(JSON.stringify(audit, null, 2));
    } else {
      console.log(
        `Instance: ${audit.instanceId} (${audit.workflow}@${audit.version}) state=${audit.state} done=${audit.done}`,
      );
      console.log(
        `SHA-256 Journal: ${audit.ok ? "VERIFIED" : "FAILED"} (${audit.journalLength} entries, ${audit.eventLogLength} logged events)`,
      );
      if (!audit.ok && audit.journalVerification.error) {
        console.error(`Error: ${audit.journalVerification.error}`);
      }
      for (const j of audit.journal) {
        const detail = [j.fromState, j.toState ? `-> ${j.toState}` : "", j.event ? `[${j.event}]` : "", j.reason ?? ""]
          .filter(Boolean)
          .join(" ");
        console.log(`  #${j.seq} ${j.kind} ${detail} (${j.hash.slice(0, 12)})`);
      }
    }
    if (!audit.ok) process.exitCode = 1;
  } finally {
    runtime.close();
  }
} else {
  if (!cmd) usage();
  const tail = args.slice(1);
  if (cmd === "doc" || cmd === "check") {
    const fileIdx = tail.findIndex((a) => !a.startsWith("-"));
    if (fileIdx < 0) usage();
    const file = tail[fileIdx]!;
    const rest = [...tail.slice(0, fileIdx), ...tail.slice(fileIdx + 1)];
    runCli(cmd, file, rest);
  } else {
    const file = args[1];
    if (!file) usage();
    runCli(cmd, file, args.slice(2));
  }
}

function parseScalar(raw: string): unknown {
  if (raw === "true") return true;
  if (raw === "false") return false;
  if (raw === "null") return null;
  if (/^-?\d+(\.\d+)?$/.test(raw)) return Number(raw);
  return raw;
}

function parseModeAndPerfFlags(rest: string[]): { emitOptions: EmitWasmOptions; hostOptions: HostOptions } {
  const emitOptions: EmitWasmOptions = {};
  const hostOptions: HostOptions = {};
  for (let i = 0; i < rest.length; i++) {
    const flag = rest[i];
    if (flag === "--") break;
    if (flag === "--mode" && rest[i + 1]) {
      const m = rest[++i];
      if (m !== "safe" && m !== "fast" && m !== "raw") {
        throw new Error(`Invalid --mode '${m}' (expected 'safe', 'fast', or 'raw')`);
      }
      emitOptions.mode = m as ExecutionMode;
      hostOptions.mode = m as ExecutionMode;
    } else if (flag === "--fuel" && rest[i + 1]) {
      const f = rest[++i];
      if (f !== "full" && f !== "loops" && f !== "off") {
        throw new Error(`Invalid --fuel '${f}' (expected 'full', 'loops', or 'off')`);
      }
      emitOptions.fuelMetering = f as FuelMeteringMode;
    } else if (flag === "--fuel-limit" && rest[i + 1]) {
      hostOptions.fuelLimit = Number(rest[++i]);
    } else if (flag === "--no-invariants") {
      hostOptions.checkInvariants = false;
    } else if (flag === "--invariants") {
      hostOptions.checkInvariants = true;
    } else if (flag === "--no-journal") {
      hostOptions.recordJournal = false;
    } else if (flag === "--journal") {
      hostOptions.recordJournal = true;
    } else if (flag === "--lazy-snapshots") {
      hostOptions.lazySnapshots = true;
    } else if (flag === "--eager-snapshots") {
      hostOptions.lazySnapshots = false;
    }
  }
  return { emitOptions, hostOptions };
}

function runCli(cmd: string, file: string, rest: string[]): void {
  const baseDir = dirname(file);
  const ddIdx = rest.indexOf("--");
  const cliRest = ddIdx >= 0 ? rest.slice(0, ddIdx) : rest;
  const passthroughArgs = ddIdx >= 0 ? rest.slice(ddIdx + 1) : [];
  const { emitOptions, hostOptions } = parseModeAndPerfFlags(cliRest);
  if (passthroughArgs.length > 0) hostOptions.args = passthroughArgs;
  hostOptions.exe = file;

  if (cmd === "serve") {
    const src = readFileSync(file, "utf8");
    const rawProg = parse(src);
    const prog = resolveProgramImports(rawProg, { baseDir });
    let port = Number(process.env.PORT ?? "8080");
    let host = process.env.HOST ?? "127.0.0.1";
    let rootDir: string | undefined;
    let snapshotPath: string | undefined;
    let binaryFlag: boolean | undefined;
    let verifyFlag = false;
    let tlsCert = process.env.TLS_CERT ?? "";
    let tlsKey = process.env.TLS_KEY ?? "";
    let siteName = "";
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === "--port" && rest[i + 1]) port = Number(rest[++i]);
      else if (rest[i] === "--host" && rest[i + 1]) host = rest[++i];
      else if ((rest[i] === "--root" || rest[i] === "--cwd") && rest[i + 1]) rootDir = resolve(rest[++i]);
      else if (rest[i] === "--snapshot" && rest[i + 1]) snapshotPath = rest[++i];
      else if (rest[i] === "--binary") binaryFlag = true;
      else if (rest[i] === "--verify") verifyFlag = true;
      else if (rest[i] === "--tls-cert" && rest[i + 1]) tlsCert = rest[++i];
      else if (rest[i] === "--tls-key" && rest[i + 1]) tlsKey = rest[++i];
      else if (rest[i] === "--site" && rest[i + 1]) siteName = rest[++i];
    }
    const serveHostOptions: HostOptions = {
      fuelLimit: 50_000_000,
      ...hostOptions,
      ...(rootDir ? { cwd: rootDir } : {}),
    };
    const tls =
      tlsCert && tlsKey
        ? { cert: readFileSync(tlsCert), key: readFileSync(tlsKey), alpnProtocols: ["h2", "http/1.1"] }
        : undefined;

    const countSloc = (s: string) =>
      s.split(/\r?\n/).filter((l) => {
        const t = l.trim();
        return t.length > 0 && !t.startsWith("//");
      }).length;
    const serverSloc = countSloc(src);
    let importedSloc = 0;
    let http2Sloc = 0;
    for (const imp of rawProg.imports ?? []) {
      const spec = imp.specifier;
      const hasExt = spec.endsWith(".verin") || spec.endsWith(".st");
      const candidates = hasExt ? [resolve(baseDir, spec)] : [resolve(baseDir, `${spec}.verin`), resolve(baseDir, `${spec}.st`)];
      const modPath = candidates.find((p) => existsSync(p));
      if (modPath) {
        const mSloc = countSloc(readFileSync(modPath, "utf8"));
        importedSloc += mSloc;
        if (spec.includes("http2")) http2Sloc = mSloc;
      }
    }
    const protoLabel = tls ? "HTTP/2 (ALPN h2) + HTTP/1.1" : "HTTP/2 (h2c) + HTTP/1.1";

    if (prog.flows.length > 0) {
      const autoBinary =
        binaryFlag ??
        (prog.protocols.some((p) =>
          (p.program.accepts ?? []).some((a) => a.name === "data" && (a.params ?? []).some((pr) => pr.typeName === "u8[]" || pr.typeName === "bytes")) ||
          p.program.states.some((s) => s.onHandlers.some((h) => h.event === "data" && (h.paramTypes ?? []).some((t) => t === "u8[]" || t === "bytes"))) ||
          (p.program.frames?.length ?? 0) > 0,
        ) || (prog.frames?.length ?? 0) > 0);
      const fsRoPolicy = (prog.policies ?? []).find((p) => p.caps?.fs);
      const policySummary = fsRoPolicy
        ? `budget(fuel: ${fsRoPolicy.budget?.fuel ?? 20000000}, calls: ${fsRoPolicy.budget?.calls ?? 200}), caps(fs: "${fsRoPolicy.caps?.fs}")`
        : undefined;

      serveTcpFlow(prog, {
        port,
        host,
        binary: autoBinary,
        snapshotPath,
        verify: verifyFlag,
        emitOptions,
        hostOptions: serveHostOptions,
        tls,
        statsMeta: {
          site: siteName || basename(file),
          protocolSupport: protoLabel,
          ...(policySummary
            ? {
                sandbox: {
                  policy: policySummary,
                  fsMode: fsRoPolicy?.caps?.fs ?? "ro",
                  shell: prog.uses.includes("sh") ? "allowed" : "denied",
                  network: prog.uses.includes("web") ? "allowed" : "denied",
                },
              }
            : {}),
          binary: {
            serverSloc,
            http2Sloc,
            totalSloc: serverSloc + (http2Sloc || importedSloc),
          },
        },
        onLog: (m) => console.error(m),
      }).then((handle) => {
        const scheme = tls ? "https" : "http";
        const verifyTag = handle.verification ? ", verifyWasm=PASS" : "";
        const snapTag = snapshotPath ? `, snapshot=${snapshotPath}` : "";
        console.log(
          `${siteName || handle.flowName} running on ${scheme}://${handle.host}:${handle.port} [${protoLabel}] (${(handle.connWasmBytes / 1024).toFixed(1)} KB .wasm${verifyTag}${snapTag}, durable flow live)`,
        );
        const shutdown = () => {
          handle.close().then(() => process.exit(0));
        };
        process.on("SIGINT", shutdown);
        process.on("SIGTERM", shutdown);
      });
    } else {
      const compiled = compile(src, { baseDir, ...emitOptions });
      const { wasm, checked } = compiled;
      const proof = verifyFlag ? verifyWasm(wasm, { maxDepth: 4, maxStates: 60 }) : undefined;
      if (proof && !proof.ok) {
        console.error("Server safety verification failed:", proof);
        process.exit(1);
      }

      // Auto-detect binary TCP mode if `on data(chunk: u8[])` (or protocol accepts `u8[]`) is declared!
      const autoBinary =
        binaryFlag ??
        (checked.program.protocols?.some((p: any) =>
          (p.accepts ?? []).some((a: any) => a.name === "data" && (a.params ?? []).some((pr: any) => pr.typeName === "u8[]" || pr.typeName === "bytes")),
        ) ||
          checked.program.states.some((s) =>
            s.onHandlers.some((h) => h.event === "data" && (h.paramTypes ?? []).some((t: any) => t === "u8[]" || t === "bytes")),
          ));

      const fsRoPolicy = checked.program.policies.find((p) => p.caps?.fs);
      const policySummary = fsRoPolicy
        ? `budget(fuel: ${fsRoPolicy.budget?.fuel ?? 20000000}, calls: ${fsRoPolicy.budget?.calls ?? 200}), caps(fs: "${fsRoPolicy.caps?.fs}")`
        : undefined;

      serveTcpWasm(wasm, {
        port,
        host,
        binary: autoBinary,
        tls,
        hostOptions: serveHostOptions,
        statsMeta: {
          site: siteName || basename(file),
          protocolSupport: protoLabel,
          ...(policySummary
            ? {
                sandbox: {
                  policy: policySummary,
                  fsMode: fsRoPolicy?.caps?.fs ?? "ro",
                  shell: checked.manifest.capabilities.includes("sh") ? "allowed" : "denied",
                  network: checked.manifest.capabilities.includes("web") ? "allowed" : "denied",
                },
              }
            : {}),
          binary: {
            serverSloc,
            http2Sloc,
            totalSloc: serverSloc + (http2Sloc || importedSloc),
            states: checked.program.states.length,
            frames: checked.program.frames.map((f) => f.name),
          },
          ...(proof
            ? {
                verification: {
                  ok: proof.ok,
                  statesExplored: proof.statesExplored,
                  transitionsExplored: proof.transitionsExplored,
                  invariants: checked.program.invariants.length,
                },
              }
            : {}),
        },
        onLog: (m) => console.error(m),
      }).then((handle) => {
        const scheme = tls ? "https" : "http";
        const verifyTag = proof ? ", verifyWasm=PASS" : "";
        console.log(
          `${siteName || basename(file)} running on ${scheme}://${handle.host}:${handle.port} [${protoLabel}] (${(wasm.byteLength / 1024).toFixed(1)} KB .wasm${verifyTag}, host.stats() live)`,
        );
        const shutdown = () => {
          handle.close().then(() => process.exit(0));
        };
        process.on("SIGINT", shutdown);
        process.on("SIGTERM", shutdown);
      });
    }
  } else if (cmd === "bindgen") {
    const targetIdx = rest.indexOf("--target");
    const target = targetIdx >= 0 ? rest[targetIdx + 1] : "wasm";
    const outIdx = rest.indexOf("-o");
    const outPath = outIdx >= 0 ? rest[outIdx + 1] : undefined;
    const nameIdx = rest.indexOf("--name");
    const name = nameIdx >= 0 ? rest[nameIdx + 1] : basename(file);
    if (target === "native") {
      const langIdx = rest.indexOf("--lang");
      const lang = (langIdx >= 0 ? rest[langIdx + 1] : "python") as NativeBindgenLang;
      const libIdx = rest.indexOf("--lib");
      const libPath = libIdx >= 0 ? rest[libIdx + 1] : undefined;
      const hdrIdx = rest.indexOf("--header");
      const headerFile = hdrIdx >= 0 ? rest[hdrIdx + 1] : undefined;
      const pfxIdx = rest.indexOf("--prefix");
      const symbolPrefix = pfxIdx >= 0 ? rest[pfxIdx + 1] : undefined;
      const dlopen = rest.includes("--dlopen");
      const { checked } = compile(readFileSync(file, "utf8"), { baseDir, ...emitOptions });
      const code = generateNativeBindings(checked, { name, lang, libPath, headerFile, symbolPrefix, dlopen });
      if (outPath) {
        writeFileSync(outPath, code, "utf8");
        console.log(`Generated native ${lang} bindings -> ${outPath} (${code.length} bytes)`);
      } else {
        process.stdout.write(code);
      }
      return;
    }
    const isWasm = file.endsWith(".wasm");
    const wasm = isWasm
      ? new Uint8Array(readFileSync(file))
      : compile(readFileSync(file, "utf8"), { baseDir }).wasm;
    const inlineWasm = rest.includes("--inline") || !isWasm;
    const runtimeIdx = rest.indexOf("--runtime");
    const runtimeImport = runtimeIdx >= 0 ? rest[runtimeIdx + 1] : "verin-lang";
    const ts = generateTypeScriptBindings(wasm, {
      name,
      wasmFile: isWasm ? `./${basename(file)}` : `./${basename(file).replace(/\.(?:verin|st)$/, ".wasm")}`,
      inlineWasm,
      runtimeImport,
    });
    if (outPath) {
      writeFileSync(outPath, ts, "utf8");
      console.log(`Generated TypeScript bindings -> ${outPath} (${ts.length} bytes)`);
    } else {
      process.stdout.write(ts);
    }
  } else if (cmd === "check") {
    const jsonMode = rest.includes("--json");
    const manifestMode = rest.includes("--manifest");
    const prettyMode = rest.includes("--pretty");
    const watchMode = rest.includes("--watch");
    const fixMode = rest.includes("--fix");
    const fmtJson = (v: unknown) => (prettyMode ? JSON.stringify(v, null, 2) : JSON.stringify(v));
    const runOnce = () => {
      let appliedFixes: ReturnType<typeof autoFixVerin> | null = null;
      try {
        let src = readFileSync(file, "utf8");
        if (fixMode) {
          appliedFixes = autoFixVerin(src);
          if (appliedFixes.changed) {
            writeFileSync(file, appliedFixes.fixed, "utf8");
            src = appliedFixes.fixed;
            if (!jsonMode && !manifestMode) {
              console.log(`Fixed ${file} (${appliedFixes.changes.length} change${appliedFixes.changes.length === 1 ? "" : "s"})`);
            }
          }
        }
        const prog = resolveProgramImports(parse(src), { baseDir });
        const checked = check(prog);
        const rawErrors = checked.diagnostics.filter((d) => d.severity === "error");
        const warnings = checked.diagnostics.filter((d) => d.severity === "warning");
        if (rawErrors.length > 0) {
          const errors = rawErrors.map((e) => enrichDiagnostic(e));
          if (jsonMode || manifestMode) {
            const payload: Record<string, unknown> = { ok: false, errors, warnings };
            if (fixMode) {
              payload.fixed = Boolean(appliedFixes?.changed);
              payload.changes = appliedFixes?.changes ?? [];
            }
            console.log(fmtJson(payload));
          } else {
            for (const e of errors) {
              console.error(`Error${e.span ? ` (${e.span.line}:${e.span.col})` : ""}: ${e.message}`);
              console.error(`  ${e.hint}`);
            }
          }
          return false;
        }
        if (manifestMode) {
          console.log(fmtJson({ ok: true, manifest: checked.manifest, warnings }));
        } else if (jsonMode) {
          const out: Record<string, unknown> = {
            ok: true,
            states: checked.manifest.states.length,
            capabilities: checked.manifest.capabilities,
          };
          if (fixMode) {
            out.fixed = Boolean(appliedFixes?.changed);
            out.changes = appliedFixes?.changes ?? [];
          }
          if (warnings.length > 0) out.warnings = warnings;
          console.log(fmtJson(out));
        } else {
          const capsStr = checked.manifest.capabilities.length > 0 ? checked.manifest.capabilities.join(",") : "none";
          console.log(
            `OK ${file} (${checked.manifest.states.length} states, caps: ${capsStr}, ${warnings.length} warnings)`,
          );
        }
        return true;
      } catch (err: any) {
        const enriched = enrichDiagnostic({
          severity: "error",
          message: err?.message ?? String(err),
          span: err?.span,
        });
        if (jsonMode || manifestMode) {
          const payload: Record<string, unknown> = { ok: false, errors: [enriched], warnings: [] };
          if (fixMode) {
            payload.fixed = Boolean(appliedFixes?.changed);
            payload.changes = appliedFixes?.changes ?? [];
          }
          console.log(fmtJson(payload));
        } else {
          console.error(enriched.message);
          console.error(`  ${enriched.hint}`);
        }
        return false;
      }
    };
    const ok = runOnce();
    if (watchMode) {
      let timer: ReturnType<typeof setTimeout> | null = null;
      const watcher = watch(file, () => {
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => {
          console.log(`\n--- re-checking ${basename(file)} ---`);
          runOnce();
        }, 60);
      });
      const stop = () => { watcher.close(); process.exit(0); };
      process.on("SIGINT", stop);
      process.on("SIGTERM", stop);
    } else if (!ok) {
      process.exit(1);
    }
  } else if (cmd === "fmt") {
    const src = readFileSync(file, "utf8");
    const formatted = formatVerin(src);
    if (rest.includes("--check")) {
      if (formatted !== src) {
        console.error(`${file} is not formatted (run: verin fmt ${file} --write)`);
        process.exit(1);
      }
    } else if (rest.includes("--write") || rest.includes("-w")) {
      writeFileSync(file, formatted, "utf8");
      console.log(`Formatted ${file}`);
    } else {
      process.stdout.write(formatted);
    }
  } else if (cmd === "diagram") {
    const src = readFileSync(file, "utf8");
    const { mermaid } = compile(src, { baseDir });
    process.stdout.write(mermaid);
  } else if (cmd === "doc") {
    const ifaceMode = rest.includes("--interface");
    const jsonMode = rest.includes("--json");
    if (ifaceMode) {
      const targetPath = resolve(file);
      const st = statSync(targetPath);
      const collectFiles = (dir: string): string[] => {
        const found: string[] = [];
        const skip = new Set(["node_modules", ".git", "dist", "target", ".cache"]);
        for (const ent of readdirSync(dir, { withFileTypes: true })) {
          if (skip.has(ent.name)) continue;
          const full = join(dir, ent.name);
          if (ent.isDirectory()) found.push(...collectFiles(full));
          else if (ent.isFile() && /\.(?:verin|st)$/i.test(ent.name)) found.push(full);
        }
        return found.sort();
      };
      if (st.isDirectory()) {
        const files = collectFiles(targetPath);
        if (jsonMode) {
          const items = files.map((f) => extractInterfaceData(readFileSync(f, "utf8"), relative(targetPath, f)));
          console.log(JSON.stringify(items));
        } else {
          const blocks = files.map((f) =>
            generateInterfaceSummary(readFileSync(f, "utf8"), relative(targetPath, f)).trimEnd(),
          );
          process.stdout.write(blocks.join("\n\n") + (blocks.length > 0 ? "\n" : ""));
        }
      } else {
        const src = readFileSync(targetPath, "utf8");
        if (jsonMode) {
          console.log(JSON.stringify(extractInterfaceData(src, file)));
        } else {
          process.stdout.write(generateInterfaceSummary(src, file));
        }
      }
    } else {
      const src = readFileSync(file, "utf8");
      const { checked } = compile(src, { baseDir });
      process.stdout.write(generateMarkdownDocs(checked, file));
    }
  } else if (cmd === "test") {
    const includeDoctests = rest.includes("--doc");
    const watchMode = rest.includes("--watch");
    const jsonMode = rest.includes("--json");
    const filterIdx = rest.indexOf("--filter");
    const filter = filterIdx >= 0 ? rest[filterIdx + 1] : undefined;
    const seedIdx = rest.indexOf("--seed");
    const seedOverride = seedIdx >= 0 && rest[seedIdx + 1] !== undefined ? Number(rest[seedIdx + 1]) : undefined;
    const runOnce = () => {
      try {
        const src = readFileSync(file, "utf8");
        const res = runInlineTests(src, { includeDoctests, baseDir, filter, seedOverride });
        if (jsonMode) {
          console.log(JSON.stringify({ ok: res.failed === 0, file, filter: filter ?? null, seed: seedOverride ?? null, ...res }, null, 2));
        } else {
          for (const r of res.results) {
            console.log(`${r.passed ? "PASS" : "FAIL"} ${r.name} (${r.durationMs}ms)${r.error ? `: ${r.error}` : ""}`);
          }
          console.log(`\n${res.passed} passed, ${res.failed} failed`);
        }
        return res.failed === 0;
      } catch (err: any) {
        if (jsonMode) {
          console.log(JSON.stringify({ ok: false, error: err?.message ?? String(err) }));
        } else {
          console.error(err?.message ?? String(err));
        }
        return false;
      }
    };
    const ok = runOnce();
    if (watchMode) {
      let timer: ReturnType<typeof setTimeout> | null = null;
      const watcher = watch(file, () => {
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => {
          console.log(`\n--- re-running tests on ${basename(file)} ---`);
          runOnce();
        }, 60);
      });
      const stop = () => { watcher.close(); process.exit(0); };
      process.on("SIGINT", stop);
      process.on("SIGTERM", stop);
    } else if (!ok) {
      process.exit(1);
    }
  } else if (cmd === "compile") {
    const targetIdx = rest.indexOf("--target");
    const target = targetIdx >= 0 ? rest[targetIdx + 1] : "wasm";
    const outIdx = rest.indexOf("-o");
    const defaultExt = target === "llvm" ? ".ll" : target === "native" ? ".so" : ".wasm";
    const outPath = outIdx >= 0 ? rest[outIdx + 1] : file.replace(/\.(?:verin|st)$/, defaultExt);
    const hdrIdx = rest.indexOf("--emit-header");
    const headerOutPath = hdrIdx >= 0 ? rest[hdrIdx + 1] : undefined;
    const pfxIdx = rest.indexOf("--prefix");
    const symbolPrefix = pfxIdx >= 0 ? rest[pfxIdx + 1] : undefined;
    const leanIdx = rest.indexOf("--emit-lean");
    const tlaIdx = rest.indexOf("--emit-tla");
    const smtIdx = rest.indexOf("--emit-smt");

    // Collect additional positional .verin/.st source files for multi-module native bundles
    const compileValueFlags = new Set([
      "-o", "--target", "--gpu", "--prefix", "--emit-header", "--emit-lean", "--emit-tla", "--emit-smt",
      "--allow-cap", "--profile", "--lto", "--opt", "--mode", "--fuel", "--fuel-limit", "--arch", "--simd-dispatch", "--flow",
    ]);
    const extraFiles: string[] = [];
    for (let i = 0; i < rest.length; i++) {
      if (compileValueFlags.has(rest[i])) {
        i++;
        continue;
      }
      if (!rest[i].startsWith("-")) {
        extraFiles.push(rest[i]);
      }
    }
    const allFiles = [file, ...extraFiles];

    if (allFiles.length > 1) {
      if (target !== "native") {
        throw new Error(`Multi-file compilation is only supported with --target native (got --target ${target})`);
      }
      const bundleKind: "static" | "shared" = outPath.endsWith(".a") ? "static" : "shared";
      const allowCapabilities: string[] = [];
      for (let i = 0; i < rest.length; i++) {
        if (rest[i] === "--allow-cap" && rest[i + 1]) {
          for (const c of rest[i + 1].split(",")) {
            const t = c.trim();
            if (t) allowCapabilities.push(t);
          }
          i++;
        }
      }
      const profileIdx = rest.indexOf("--profile");
      let profile: NativeBuildProfile | undefined;
      if (profileIdx >= 0 && rest[profileIdx + 1]) {
        const raw = rest[profileIdx + 1];
        if (raw !== "dev" && raw !== "fast" && raw !== "release") {
          throw new Error(`Invalid --profile '${raw}' (expected 'dev', 'fast', or 'release')`);
        }
        profile = raw;
      }
      const ltoIdx = rest.indexOf("--lto");
      let lto: LtoMode | undefined;
      if (ltoIdx >= 0 && rest[ltoIdx + 1]) {
        const raw = rest[ltoIdx + 1];
        if (raw !== "off" && raw !== "thin" && raw !== "full") {
          throw new Error(`Invalid --lto '${raw}' (expected 'off', 'thin', or 'full')`);
        }
        lto = raw;
      }
      const optIdx = rest.indexOf("--opt");
      let optLevel: NativeOptLevel | undefined;
      if (optIdx >= 0 && rest[optIdx + 1]) {
        const raw = rest[optIdx + 1];
        if (raw !== "O0" && raw !== "O1" && raw !== "O2" && raw !== "O3") {
          throw new Error(`Invalid --opt '${raw}' (expected 'O0', 'O1', 'O2', or 'O3')`);
        }
        optLevel = raw;
      }
      let hideRuntimeSymbols: boolean | undefined;
      if (rest.includes("--hide-runtime")) hideRuntimeSymbols = true;
      if (rest.includes("--export-runtime")) hideRuntimeSymbols = false;
      const noCache = rest.includes("--no-cache");
      const nsPrefix = symbolPrefix ? normalizeSymbolPrefix(symbolPrefix) : "";
      const modules = allFiles.map((f) => {
        const stem = basename(f).replace(/\.(?:verin|st)$/, "");
        const modPrefix = normalizeSymbolPrefix(`${nsPrefix}${stem}`);
        const { checked: modChecked } = compile(readFileSync(f, "utf8"), { baseDir: dirname(f), ...emitOptions });
        return { checked: modChecked, prefix: modPrefix };
      });
      const res = buildNativeBundle(modules, {
        ...emitOptions,
        outPath,
        headerOutPath,
        kind: bundleKind,
        profile,
        lto,
        optLevel,
        hideRuntimeSymbols,
        noCache,
        ...(allowCapabilities.length > 0 ? { allowCapabilities } : {}),
      });
      console.log(
        `Compiled ${allFiles.length} modules -> ${res.outPath} (${bundleKind}, ${res.optLevel}, LTO=${res.lto}${res.runtimeCacheHit ? ", cached runtime" : ""}, ${res.clangVersion})`,
      );
      if (res.headerPath) console.log(`Emitted C header -> ${res.headerPath}`);
      return;
    }

    const src = readFileSync(file, "utf8");
    let checked: ReturnType<typeof check>;
    let wasm: Uint8Array = new Uint8Array(0);
    if (target === "llvm" || target === "native") {
      const ast = resolveProgramImports(parse(src), { baseDir });
      checked = check(ast, { target: defaultLlvmTarget() });
      const errs = checked.diagnostics.filter((d) => d.severity === "error");
      if (errs.length > 0) throw new CompileError(checked.diagnostics, src);
    } else {
      const res = compile(src, { baseDir, ...emitOptions });
      wasm = res.wasm;
      checked = res.checked;
    }
    if (target === "llvm") {
      const llvmOpts = { ...emitOptions, ...(symbolPrefix ? { symbolPrefix } : {}) };
      const ll = emitLlvm(checked, llvmOpts);
      writeFileSync(outPath, ll, "utf8");
      console.log(`Compiled ${file} -> ${outPath} (${Buffer.byteLength(ll, "utf8")} bytes LLVM IR)`);
      if (headerOutPath) {
        writeFileSync(headerOutPath, emitCHeader(checked, llvmOpts), "utf8");
        console.log(`Emitted C header -> ${headerOutPath}`);
      }
    } else if (target === "native") {
      const kind = rest.includes("--app")
        ? "app"
        : outPath.endsWith(".a")
          ? "static"
          : outPath.endsWith(".o")
            ? "object"
            : outPath.endsWith(".so") || outPath.endsWith(".dylib") || outPath.endsWith(".dll")
              ? "shared"
              : "exe";
      const allowCapabilities: string[] = [];
      for (let i = 0; i < rest.length; i++) {
        if (rest[i] === "--allow-cap" && rest[i + 1]) {
          for (const c of rest[i + 1].split(",")) {
            const t = c.trim();
            if (t) allowCapabilities.push(t);
          }
          i++;
        }
      }
      const profileIdx = rest.indexOf("--profile");
      let profile: NativeBuildProfile | undefined;
      if (profileIdx >= 0 && rest[profileIdx + 1]) {
        const raw = rest[profileIdx + 1];
        if (raw !== "dev" && raw !== "fast" && raw !== "release") {
          throw new Error(`Invalid --profile '${raw}' (expected 'dev', 'fast', or 'release')`);
        }
        profile = raw;
      }
      const ltoIdx = rest.indexOf("--lto");
      let lto: LtoMode | undefined;
      if (ltoIdx >= 0 && rest[ltoIdx + 1]) {
        const raw = rest[ltoIdx + 1];
        if (raw !== "off" && raw !== "thin" && raw !== "full") {
          throw new Error(`Invalid --lto '${raw}' (expected 'off', 'thin', or 'full')`);
        }
        lto = raw;
      }
      const optIdx = rest.indexOf("--opt");
      let optLevel: NativeOptLevel | undefined;
      if (optIdx >= 0 && rest[optIdx + 1]) {
        const raw = rest[optIdx + 1];
        if (raw !== "O0" && raw !== "O1" && raw !== "O2" && raw !== "O3") {
          throw new Error(`Invalid --opt '${raw}' (expected 'O0', 'O1', 'O2', or 'O3')`);
        }
        optLevel = raw;
      }
      let hideRuntimeSymbols: boolean | undefined;
      if (rest.includes("--hide-runtime")) hideRuntimeSymbols = true;
      if (rest.includes("--export-runtime")) hideRuntimeSymbols = false;
      const noCache = rest.includes("--no-cache");
      const pgo = rest.includes("--pgo");
      const archIdx = rest.indexOf("--arch");
      const arch = archIdx >= 0 && (rest[archIdx + 1] === "portable" || rest[archIdx + 1] === "native")
        ? (rest[archIdx + 1] as "portable" | "native")
        : undefined;
      const sdEq = rest.find((a) => a.startsWith("--simd-dispatch="));
      const sdIdx = rest.indexOf("--simd-dispatch");
      const sdRaw = sdEq ? sdEq.slice("--simd-dispatch=".length) : sdIdx >= 0 ? rest[sdIdx + 1] : undefined;
      const simdDispatch = sdRaw === "auto" || sdRaw === "off" ? sdRaw : undefined;
      const gpuEq = rest.find((a) => a.startsWith("--gpu="));
      const gpuIdx = rest.indexOf("--gpu");
      const gpuRaw = gpuEq ? gpuEq.slice("--gpu=".length) : gpuIdx >= 0 ? rest[gpuIdx + 1] : undefined;
      if (gpuRaw !== undefined && gpuRaw !== "cpu" && gpuRaw !== "webgpu") {
        throw new Error(`Invalid --gpu '${gpuRaw}' (expected 'cpu' or 'webgpu')`);
      }
      const gpuBackend = gpuRaw as "cpu" | "webgpu" | undefined;
      const flowNameIdx = rest.indexOf("--flow");
      const flowName = flowNameIdx >= 0 && rest[flowNameIdx + 1] ? rest[flowNameIdx + 1] : undefined;
      if ((kind === "app" || kind === "exe") && checked.program.flows.length > 0 && checked.program.states.length === 0) {
        const fres = buildNativeFlowBinary(checked, {
          ...emitOptions,
          flowName,
          outPath,
          profile,
          lto,
          optLevel,
          noCache,
          ...(allowCapabilities.length > 0 ? { allowCapabilities } : {}),
        });
        console.log(
          `Compiled flow '${fres.flowName}' (${fres.nodes.length} nodes, ${fres.machines.length} machines) -> ${fres.outPath} (${fres.optLevel}, LTO=${fres.lto}, ${fres.clangVersion})`,
        );
      } else {
        const res = buildNativeBinary(checked, {
          ...emitOptions,
          ...(symbolPrefix ? { symbolPrefix } : {}),
          outPath,
          headerOutPath,
          kind,
          profile,
          lto,
          optLevel,
          hideRuntimeSymbols,
          noCache,
          pgo,
          ...(arch ? { arch } : {}),
          ...(simdDispatch ? { simdDispatch } : {}),
          ...(gpuBackend ? { gpu: gpuBackend } : {}),
          ...(allowCapabilities.length > 0 ? { allowCapabilities } : {}),
        });
        console.log(
          `Compiled ${file} -> ${res.outPath} (${kind}, ${res.optLevel}, LTO=${res.lto}${arch ? `, arch=${arch}` : ""}${gpuBackend ? `, gpu=${gpuBackend}` : ""}${res.pgoApplied ? ", PGO" : ""}${res.runtimeCacheHit ? ", cached runtime" : ""}, ${res.clangVersion})`,
        );
        if (res.headerPath) console.log(`Emitted C header -> ${res.headerPath}`);
      }
    } else if (target === "wasm") {
      writeFileSync(outPath, wasm);
      console.log(`Compiled ${file} -> ${outPath} (${wasm.byteLength} bytes)`);
    } else if (target === "wasm-rt") {
      const built = emitWasmRt(checked, emitOptions);
      writeFileSync(outPath, built.wasm);
      console.log(`Compiled ${file} -> ${outPath} (${built.wasm.byteLength} bytes i64 wasm-rt, zero clang)`);
    } else {
      throw new Error(`Unknown --target '${target}' (expected wasm, wasm-rt, llvm, or native)`);
    }
    if (leanIdx >= 0 && rest[leanIdx + 1]) {
      writeFileSync(rest[leanIdx + 1], emitLean4(checked));
      console.log(`Emitted Lean 4 -> ${rest[leanIdx + 1]}`);
    }
    if (tlaIdx >= 0 && rest[tlaIdx + 1]) {
      writeFileSync(rest[tlaIdx + 1], emitTlaPlus(checked));
      console.log(`Emitted TLA+ -> ${rest[tlaIdx + 1]}`);
    }
    if (smtIdx >= 0 && rest[smtIdx + 1]) {
      writeFileSync(rest[smtIdx + 1], emitSmtLib(checked));
      console.log(`Emitted SMT-LIB2 -> ${rest[smtIdx + 1]}`);
    }
  } else if (cmd === "verify") {
    let maxDepth = 12;
    let maxStates = 1500;
    let explain = false;
    let watchMode = false;
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === "--depth" && rest[i + 1]) maxDepth = Number(rest[++i]);
      if (rest[i] === "--max-states" && rest[i + 1]) maxStates = Number(rest[++i]);
      if (rest[i] === "--explain") explain = true;
      if (rest[i] === "--watch") watchMode = true;
    }
    const runOnce = () => {
      try {
        const src = readFileSync(file, "utf8");
        const { wasm } = compile(src, { baseDir });
        const res = verifyWasm(wasm, { maxDepth, maxStates });
        if (explain || watchMode) process.stdout.write(formatVerifyExplanation(res));
        else console.log(JSON.stringify(res, null, 2));
        return res.ok;
      } catch (err: any) {
        console.error(err?.message ?? String(err));
        return false;
      }
    };
    const ok = runOnce();
    if (watchMode) {
      let timer: ReturnType<typeof setTimeout> | null = null;
      const watcher = watch(file, () => {
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => {
          console.log(`\n--- re-verifying ${basename(file)} ---`);
          runOnce();
        }, 60);
      });
      const stop = () => { watcher.close(); process.exit(0); };
      process.on("SIGINT", stop);
      process.on("SIGTERM", stop);
    } else if (!ok) {
      process.exit(1);
    }
  } else if (cmd === "bench") {
    const src = readFileSync(file, "utf8");
    let view: string | undefined;
    let filter: string | undefined;
    let args: unknown[] = [];
    let iters: number | undefined;
    let skipNative = false;
    let lto: LtoMode = "full";
    let asJson = false;
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === "--view" && rest[i + 1]) view = rest[++i];
      else if (rest[i] === "--filter" && rest[i + 1]) filter = rest[++i];
      else if (rest[i] === "--args" && rest[i + 1]) {
        const parsed = JSON.parse(rest[++i]);
        args = Array.isArray(parsed) ? parsed : [parsed];
      } else if (rest[i] === "--iters" && rest[i + 1]) iters = Number(rest[++i]);
      else if (rest[i] === "--skip-native") skipNative = true;
      else if (rest[i] === "--lto" && rest[i + 1]) lto = rest[++i] as LtoMode;
      else if (rest[i] === "--json") asJson = true;
    }
    const parsedAst = parse(src);
    if (!view && (parsedAst.benches?.length ?? 0) > 0) {
      const suite = runBenchBlocks(src, { baseDir, filter, iters, skipNative, lto });
      if (asJson) console.log(JSON.stringify(suite, null, 2));
      else process.stdout.write(formatBenchSuiteReport(suite));
      if (!suite.allParityOk) process.exit(1);
    } else {
      const report = benchmarkVerin(src, { baseDir, view, args, iters, skipNative, lto });
      if (asJson) console.log(JSON.stringify(report, null, 2));
      else process.stdout.write(formatBenchReport(report));
      if (!report.allParityOk) process.exit(1);
    }
  } else if (cmd === "export") {
    const src = readFileSync(file, "utf8");
    const { checked } = compile(src, { baseDir });
    const fmtIdx = rest.indexOf("--format");
    const fmt = fmtIdx >= 0 ? rest[fmtIdx + 1] : "lean";
    if (fmt === "lean") process.stdout.write(emitLean4(checked));
    else if (fmt === "tla") process.stdout.write(emitTlaPlus(checked));
    else if (fmt === "smt") process.stdout.write(emitSmtLib(checked));
    else throw new Error(`Unknown export format '${fmt}' (expected lean, tla, or smt)`);
  } else if (cmd === "inspect") {
    const bytes = new Uint8Array(readFileSync(file));
    console.log(JSON.stringify(readManifest(bytes), null, 2));
  } else if (cmd === "sim") {
    const src = readFileSync(file, "utf8");
    const { wasm } = compile(src, { baseDir });
    let seed = 42;
    let steps = 500;
    let runs = 1;
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === "--seed" && rest[i + 1]) seed = Number(rest[++i]);
      else if (rest[i] === "--steps" && rest[i + 1]) steps = Number(rest[++i]);
      else if (rest[i] === "--runs" && rest[i + 1]) runs = Math.max(1, Math.trunc(Number(rest[++i])));
    }
    if (runs === 1) {
      const res = simulateWasm(wasm, { seed, steps });
      console.log(JSON.stringify(res, null, 2));
      if (!res.ok) process.exit(1);
    } else {
      const visited = new Set<string>();
      let totalSteps = 0;
      let totalTransitions = 0;
      let totalRefusals = 0;
      let totalEmits = 0;
      for (let r = 0; r < runs; r++) {
        const res = simulateWasm(wasm, { seed: seed + r, steps });
        totalSteps += res.stepsRun;
        totalTransitions += res.transitions;
        totalRefusals += res.refusals;
        totalEmits += res.emitsCount;
        for (const s of res.statesVisited) visited.add(s);
        if (!res.ok) {
          console.log(JSON.stringify({ ok: false, runsCompleted: r + 1, runsPlanned: runs, failingSeed: seed + r, ...res }, null, 2));
          process.exit(1);
        }
      }
      console.log(
        JSON.stringify(
          {
            ok: true,
            seedStart: seed,
            runs,
            stepsPerRun: steps,
            totalSteps,
            statesVisited: Array.from(visited),
            transitions: totalTransitions,
            refusals: totalRefusals,
            emitsCount: totalEmits,
          },
          null,
          2,
        ),
      );
    }
  } else if (cmd === "flow") {
    const src = readFileSync(file, "utf8");
    const prog = resolveProgramImports(parse(src), { baseDir });
    const checked = check(prog);
    const errs = checked.diagnostics.filter((d) => d.severity === "error");
    if (errs.length > 0) {
      console.error(errs.map((e) => e.message).join("\n"));
      process.exit(1);
    }
    const runner = new FlowRunner(prog);
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === "--send" && rest[i + 1]) {
        const spec = rest[++i];
        const [node, evName, argStr] = spec.split(":");
        const evArgs = argStr ? argStr.split(",").map(parseScalar) : [];
        runner.send(node, { name: evName, args: evArgs });
      }
    }
    console.log(JSON.stringify(runner.summary(), null, 2));
  } else if (cmd === "trace") {
    const src = readFileSync(file, "utf8");
    const inputs: Record<string, unknown> = {};
    const events: Array<{ name: string; args: unknown[] }> = [];
    const views: Array<{ name: string; args: unknown[] }> = [];
    let asJson = false;
    let strict = false;
    const pushEventSpec = (spec: string) => {
      if (spec === "@timer") {
        events.push({ name: "@timer", args: [] });
        return;
      }
      const colon = spec.indexOf(":");
      const name = colon >= 0 ? spec.slice(0, colon) : spec;
      const evArgs = colon >= 0 ? spec.slice(colon + 1).split(",").map(parseScalar) : [];
      events.push({ name, args: evArgs });
    };
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === "--input" && rest[i + 1]) {
        const kv = rest[++i];
        const eq = kv.indexOf("=");
        if (eq > 0) inputs[kv.slice(0, eq)] = parseScalar(kv.slice(eq + 1));
      } else if (rest[i] === "--event" && rest[i + 1]) {
        pushEventSpec(rest[++i]);
      } else if (rest[i] === "--events" && rest[i + 1]) {
        for (const item of rest[++i].split(",").map((s) => s.trim()).filter(Boolean)) {
          pushEventSpec(item);
        }
      } else if (rest[i] === "--tick") {
        events.push({ name: "@timer", args: [] });
      } else if (rest[i] === "--view" && rest[i + 1]) {
        const spec = rest[++i];
        const colon = spec.indexOf(":");
        const name = colon >= 0 ? spec.slice(0, colon) : spec;
        const vArgs = colon >= 0 ? spec.slice(colon + 1).split(",").map(parseScalar) : [];
        views.push({ name, args: vArgs });
      } else if (rest[i] === "--json") {
        asJson = true;
      } else if (rest[i] === "--strict") {
        strict = true;
      } else if (!rest[i].startsWith("-")) {
        pushEventSpec(rest[i]);
      }
    }
    const report = traceExecution(src, {
      label: file,
      baseDir,
      inputs,
      events,
      views: views.length > 0 ? views : undefined,
      hostOptions,
      emitOptions,
    });
    if (asJson) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(formatTraceTimeline(report));
    }
    if (strict && !report.allAccepted) process.exit(2);
  } else if (cmd === "run") {
    const src = readFileSync(file, "utf8");
    const { wasm } = compile(src, { baseDir, ...emitOptions });

    const inputs: Record<string, unknown> = {};
    let snapshotPath: string | undefined;
    let eventSpec: string | undefined;

    for (let i = 0; i < cliRest.length; i++) {
      if (cliRest[i] === "--input" && cliRest[i + 1]) {
        const kv = cliRest[++i];
        const eq = kv.indexOf("=");
        if (eq > 0) inputs[kv.slice(0, eq)] = parseScalar(kv.slice(eq + 1));
      } else if (cliRest[i] === "--snapshot" && cliRest[i + 1]) {
        snapshotPath = cliRest[++i];
      } else if (cliRest[i] === "--event" && cliRest[i + 1]) {
        eventSpec = cliRest[++i];
      }
    }

    let res;
    if (eventSpec && snapshotPath) {
      const saved = JSON.parse(readFileSync(snapshotPath, "utf8")) as Snapshot;
      const colon = eventSpec.indexOf(":");
      const name = colon >= 0 ? eventSpec.slice(0, colon) : eventSpec;
      const evArgs = colon >= 0 ? eventSpec.slice(colon + 1).split(",").map(parseScalar) : [];
      res = stepMachine(wasm, saved, { name, args: evArgs }, {
        ...hostOptions,
        onPtyWrite: (chunk) => process.stdout.write(chunk),
      });
    } else {
      res = initMachine(wasm, inputs, {
        ...hostOptions,
        onPtyWrite: (chunk) => process.stdout.write(chunk),
      });
    }

    if (snapshotPath) {
      writeFileSync(snapshotPath, JSON.stringify(res.snapshot, null, 2));
    }

    if (res.refused) {
      console.error(JSON.stringify({ refused: res.refused }, null, 2));
      process.exit(2);
    }
    if (res.done && res.output !== undefined && res.ptyOutput === "") {
      console.log(typeof res.output === "string" ? res.output : JSON.stringify(res.output, null, 2));
    } else if (!res.done) {
      console.log(JSON.stringify({ pausedIn: res.snapshot.state, waiting: res.snapshot.waiting }, null, 2));
    }
    if (
      res.done &&
      res.output !== null &&
      typeof res.output === "object" &&
      (res.output as { ok?: unknown }).ok === false
    ) {
      process.exitCode = 1;
    }
  } else {
    usage();
  }
}
