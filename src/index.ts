import { parse, parseResilient } from "./parser.ts";
import { resolveProgramImports, type ModuleResolveOptions } from "./modules.ts";
import { check, checkFlagHygiene, type CheckedProgram, type Diagnostic, type FlagRegistryEntry, type SymbolIndex } from "./checker.ts";
import { emitWasm, type EmitWasmOptions, type ExecutionMode, type FuelMeteringMode } from "./wasm-emit.ts";
import { defaultLlvmTarget, defaultWasmTarget, formalTarget, type CompileTarget } from "./target.ts";
import { buildIr, formatIrSummary, type BuildIrOptions, type IrFieldSlot, type IrModule, type IrType } from "./ir.ts";
import { emitCHeader, emitLlvm, normalizeSymbolPrefix, type EmitLlvmOptions } from "./llvm-emit.ts";
import {
  buildNativeBinary,
  buildNativeBundle,
  detectLlvmToolchain,
  emitNativeCliDriverC,
  getDefaultRuntimeCacheDir,
  resolveBuildProfile,
  resolveLtoMode,
  type LlvmToolchainInfo,
  type LtoMode,
  type NativeBuildOptions,
  type NativeBuildProfile,
  type NativeBuildResult,
  type NativeBundleModule,
  type NativeBundleOptions,
  type NativeBundleResult,
  type NativeOptLevel,
} from "./native-build.ts";
import {
  buildNativeFlowBinary,
  type NativeFlowBuildOptions,
  type NativeFlowBuildResult,
} from "./native-flow.ts";
import { emitWasmRt, type EmitWasmRtOptions } from "./wasm-rt-emit.ts";
import { toMermaid } from "./diagram.ts";
import {
  buildWasmRtModule,
  createWasmRtMachine,
  getPrecompiledRuntimeWasmModule,
  getPrecompiledRuntimeWasmPath,
  type BuildWasmRtOptions,
  type WasmRtBuildResult,
  type WasmRtMachine,
  type WasmRtModuleMeta,
} from "./wasm-rt.ts";
import {
  generateMarkdownDocs,
  generateInterfaceSummary,
  extractInterfaceData,
  renderFrameAscii,
  extractDoctests,
  type DoctestCase,
  type InterfaceSummaryData,
} from "./docgen.ts";
import {
  autoFixVerin,
  enrichDiagnostic,
  type AutoFixChange,
  type AutoFixResult,
  type EnrichedDiagnostic,
} from "./autofix.ts";
import { MemoryTelemetryCollector, formatTraceparent, type OtelSpan, type OtelMetric, type TelemetrySink } from "./otel.ts";
import { runInlineTests, type InlineTestOutcome, type InlineTestSuiteResult } from "./test-runner.ts";
import { StreamHandle, StreamTap, type StreamStats } from "./stream.ts";
import { verifyWasm, emitSmtLib, formatVerifyExplanation, type VerifyOptions, type VerifyResult, type CounterexampleStep } from "./verify.ts";
import { emitLean4, emitTlaPlus } from "./formal-emit.ts";
import { emitAmdgpuIr, emitGpuDescriptors, emitGpuFormalProofs, emitNvptxIr, emitWgsl, validateWgslStatic, type GpuKernelDescriptor } from "./gpu.ts";
import { WebGpuRuntime, getSharedWebGpuRuntime, packKernelUniforms, GPU_BUF_USAGE, GPU_MAP_MODE, type WebGpuDispatchResult, type WebGpuLike } from "./webgpu-rt.ts";
export type { GpuKernelDescriptor, WebGpuDispatchResult, WebGpuLike };
import { handleMcpJsonRpc, startMcpHttpServer, startMcpStdioServer, type McpGuardStats, type McpServerOptions } from "./mcp-server.ts";
export type { McpGuardStats, McpServerOptions };
import {
  encodeFrame,
  decodeFrame,
  compileGrammar,
  parseWithGrammar,
  generateSample,
  type CompiledGrammar,
  type FrameSpec,
} from "./codec.ts";
import {
  initMachine,
  stepMachine,
  createLiveMachine,
  migrateMachine,
  cancelMachine,
  evalView,
  evalViews,
  readManifest,
  verifyJournal,
  InvariantViolationError,
  type EmittedEvent,
  type FastStepResult,
  type HostOptions,
  type LiveMachine,
  type Snapshot,
  type StepEvent,
  type StepResult,
} from "./host.ts";
import {
  FlowRunner,
  flowToMermaid,
  mergeCapAttenuation,
  resolveReplicaCount,
  type FlowRunResult,
  type FlowSupervisionEvent,
} from "./flow.ts";
import { simulateWasm, type SimOptions, type SimResult } from "./sim.ts";
import { LspServer, encodeLspFrame, startStdioLsp, type LspMessage } from "./lsp.ts";
import {
  serveTcpWasm,
  serveTcpFlow,
  type TcpFlowServerOptions,
  type TcpFlowServerHandle,
  type TcpServerHandle,
  type TcpServerOptions,
  type TcpServerStats,
} from "./tcp-server.ts";
import {
  runStdioProtocol,
  type StdioProtocolHandle,
  type StdioProtocolOptions,
} from "./stdio-bridge.ts";
import {
  generateTypeScriptBindings,
  generateNativeBindings,
  type BindgenOptions,
  type NativeBindgenLang,
  type NativeBindgenOptions,
} from "./bindgen.ts";
import { getAgentPrimer, AGENT_PRIMER } from "./skill.ts";
import { formatVerin, formatStateScript, migrateLegacyBitwise } from "./fmt.ts";
import {
  startPlaygroundServer,
  PLAYGROUND_EXAMPLES,
  type PlaygroundExample,
  type PlaygroundServerHandle,
  type PlaygroundServerOptions,
} from "./playground.ts";
import {
  diffManifests,
  formatSemanticDiff,
  type SemanticDiffIssue,
  type SemanticDiffResult,
  type StateEventDiff,
} from "./diff.ts";
import {
  benchmarkVerin,
  formatBenchReport,
  runBenchBlocks,
  formatBenchSuiteReport,
  type BenchOptions,
  type BenchReport,
  type BenchBlockReport,
  type BenchSuiteReport,
  type EngineBenchMetric,
} from "./bench.ts";
import {
  runDoctor,
  formatDoctorReport,
  type DoctorCheckItem,
  type DoctorFileResult,
  type DoctorOptions,
  type DoctorReport,
  type DoctorStatus,
} from "./doctor.ts";
import {
  initProject,
  INIT_TEMPLATES,
  type InitProjectOptions,
  type InitProjectResult,
  type InitTemplate,
  type InitTemplateFile,
  type InitTemplateName,
} from "./init.ts";
import {
  DurableRuntime,
  startWorkerHttpServer,
  type DurableRuntimeOptions,
  type DurableStepOutcome,
  type EventLogRecord,
  type InstanceRecord,
  type ListInstancesFilter,
  type RegisterWorkflowOptions,
  type ReplayAuditResult,
  type SendOptions,
  type SpawnOptions,
  type TickOutcomeItem,
  type TickResult,
  type TimerDeadline,
  type WorkerHttpServerHandle,
  type WorkerHttpServerOptions,
  type WorkflowGraph,
  type WorkflowGraphEdge,
  type WorkflowGraphState,
  type WorkflowRecord,
} from "./durable-runtime.ts";
import {
  formatTraceTimeline,
  traceExecution,
  type TraceOptions,
  type TraceReport,
  type TraceStep,
  type TraceVarDiff,
} from "./trace.ts";

export {
  parse,
  parseResilient,
  resolveProgramImports,
  check,
  checkFlagHygiene,
  emitWasm,
  buildIr,
  formatIrSummary,
  emitLlvm,
  emitCHeader,
  normalizeSymbolPrefix,
  detectLlvmToolchain,
  buildNativeBinary,
  buildNativeBundle,
  buildNativeFlowBinary,
  emitNativeCliDriverC,
  getDefaultRuntimeCacheDir,
  resolveBuildProfile,
  resolveLtoMode,
  buildWasmRtModule,
  emitWasmRt,
  createWasmRtMachine,
  getPrecompiledRuntimeWasmModule,
  getPrecompiledRuntimeWasmPath,
  toMermaid,
  generateMarkdownDocs,
  renderFrameAscii,
  extractDoctests,
  MemoryTelemetryCollector,
  formatTraceparent,
  runInlineTests,
  StreamHandle,
  StreamTap,
  verifyWasm,
  emitSmtLib,
  emitLean4,
  emitTlaPlus,
  emitWgsl,
  emitGpuDescriptors,
  validateWgslStatic,
  emitNvptxIr,
  emitAmdgpuIr,
  emitGpuFormalProofs,
  WebGpuRuntime,
  getSharedWebGpuRuntime,
  packKernelUniforms,
  GPU_BUF_USAGE,
  GPU_MAP_MODE,
  encodeFrame,
  decodeFrame,
  compileGrammar,
  parseWithGrammar,
  generateSample,
  initMachine,
  stepMachine,
  createLiveMachine,
  migrateMachine,
  cancelMachine,
  evalView,
  evalViews,
  readManifest,
  verifyJournal,
  InvariantViolationError,
  FlowRunner,
  flowToMermaid,
  mergeCapAttenuation,
  resolveReplicaCount,
  simulateWasm,
  LspServer,
  encodeLspFrame,
  startStdioLsp,
  serveTcpWasm,
  serveTcpFlow,
  runStdioProtocol,
  generateTypeScriptBindings,
  generateNativeBindings,
  getAgentPrimer,
  AGENT_PRIMER,
  formatVerin,
  migrateLegacyBitwise,
  formatStateScript,
  startPlaygroundServer,
  PLAYGROUND_EXAMPLES,
  handleMcpJsonRpc,
  startMcpHttpServer,
  startMcpStdioServer,
  benchmarkVerin,
  formatBenchReport,
};

export type {
  CheckedProgram,
  CompiledGrammar,
  Diagnostic,
  DoctestCase,
  EmittedEvent,
  EmitLlvmOptions,
  EmitWasmOptions,
  ExecutionMode,
  FastStepResult,
  FlagRegistryEntry,
  FlowRunResult,
  FlowSupervisionEvent,
  FrameSpec,
  FuelMeteringMode,
  HostOptions,
  BuildIrOptions,
  IrFieldSlot,
  IrModule,
  IrType,
  LlvmToolchainInfo,
  LtoMode,
  NativeBuildOptions,
  NativeBuildProfile,
  NativeBuildResult,
  NativeBundleModule,
  NativeBundleOptions,
  NativeBundleResult,
  NativeFlowBuildOptions,
  NativeFlowBuildResult,
  NativeOptLevel,
  BuildWasmRtOptions,
  EmitWasmRtOptions,
  WasmRtBuildResult,
  WasmRtMachine,
  WasmRtModuleMeta,
  InlineTestOutcome,
  InlineTestSuiteResult,
  LiveMachine,
  LspMessage,
  ModuleResolveOptions,
  OtelMetric,
  OtelSpan,
  SimOptions,
  SimResult,
  Snapshot,
  StepEvent,
  StepResult,
  SymbolIndex,
  TelemetrySink,
  VerifyOptions,
  VerifyResult,
  CounterexampleStep,
  StreamStats,
  TcpFlowServerHandle,
  TcpFlowServerOptions,
  TcpServerHandle,
  TcpServerOptions,
  TcpServerStats,
  StdioProtocolHandle,
  StdioProtocolOptions,
  BindgenOptions,
  NativeBindgenLang,
  NativeBindgenOptions,
  PlaygroundExample,
  PlaygroundServerHandle,
  PlaygroundServerOptions,
  DurableRuntimeOptions,
  DurableStepOutcome,
  EventLogRecord,
  InstanceRecord,
  ListInstancesFilter,
  RegisterWorkflowOptions,
  ReplayAuditResult,
  SendOptions,
  SpawnOptions,
  TickOutcomeItem,
  TickResult,
  TimerDeadline,
  WorkerHttpServerHandle,
  WorkerHttpServerOptions,
  WorkflowGraph,
  WorkflowGraphEdge,
  WorkflowGraphState,
  WorkflowRecord,
  InitProjectOptions,
  InitProjectResult,
  InitTemplate,
  InitTemplateFile,
  InitTemplateName,
  SemanticDiffIssue,
  SemanticDiffResult,
  StateEventDiff,
  BenchOptions,
  BenchReport,
  EngineBenchMetric,
  DoctorCheckItem,
  DoctorFileResult,
  DoctorOptions,
  DoctorReport,
  DoctorStatus,
  TraceOptions,
  TraceReport,
  TraceStep,
  TraceVarDiff,
};

export {
  DurableRuntime,
  startWorkerHttpServer,
  initProject,
  INIT_TEMPLATES,
  diffManifests,
  formatSemanticDiff,
  formatVerifyExplanation,
  runDoctor,
  formatDoctorReport,
  traceExecution,
  formatTraceTimeline,
  generateInterfaceSummary,
  extractInterfaceData,
  autoFixVerin,
  enrichDiagnostic,
  runBenchBlocks,
  formatBenchSuiteReport,
};
export type { InterfaceSummaryData, AutoFixChange, AutoFixResult, EnrichedDiagnostic, BenchBlockReport, BenchSuiteReport };

export interface CompileOptions extends ModuleResolveOptions, EmitWasmOptions {
  /** WASM runtime target: `"auto"` (default — uses `i64` `verin_rt.wasm` in `fast`/`raw` for eligible programs), `"wasm-rt"`, or `"legacy"`. */
  runtime?: "auto" | "wasm-rt" | "legacy";
}

const LEGACY_ONLY_CAPS = new Set([
  "fs", "web", "sh", "pty", "git", "sql", "kv", "stream", "frame", "grammar",
  "telemetry", "flags", "proc", "host", "data",
]);

/** Returns true when a checked program can run natively on the zero-clang `i64` `verin_rt.wasm` runtime. */
export function isWasmRtEligible(checked: CheckedProgram): boolean {
  const prog = checked.program;
  if (prog.flows.length > 0) return false;
  if (prog.migrations.length > 0) return false;
  if (prog.secrets.length > 0) return false;
  if (prog.machines.length > 0) return false;
  if ((prog.hostFns?.length ?? 0) > 0) return false;
  for (const cap of checked.manifest.capabilities) {
    if (LEGACY_ONLY_CAPS.has(cap)) return false;
  }
  for (const st of checked.states) {
    if (st.timers && st.timers.length > 0) return false;
    if (st.childRun || st.concurrentRegion) return false;
  }
  return true;
}

export interface CompileResult {
  wasm: Uint8Array;
  checked: CheckedProgram;
  mermaid: string;
}

export function formatDiagnostic(source: string, d: Diagnostic): string {
  const header = `${d.severity.toUpperCase()}${d.span ? ` (${d.span.line}:${d.span.col})` : ""}: ${d.message}`;
  if (!d.span || !source) return header;
  const lines = source.split("\n");
  const lineText = lines[d.span.line - 1];
  if (lineText === undefined) return header;
  const gutter = String(d.span.line);
  const pad = " ".repeat(gutter.length);
  const caretPad = " ".repeat(Math.max(0, d.span.col - 1));
  return `${header}\n${pad} |\n${gutter} | ${lineText}\n${pad} | ${caretPad}^`;
}

export class CompileError extends Error {
  diagnostics: Diagnostic[];
  constructor(diagnostics: Diagnostic[], source = "") {
    super(diagnostics.map((d) => formatDiagnostic(source, d)).join("\n\n"));
    this.diagnostics = diagnostics;
  }
}

function normalizeTargetOption(t: CompileTarget | string | undefined): CompileTarget | undefined {
  if (!t) return undefined;
  if (typeof t !== "string") return t;
  const s = t.toLowerCase();
  if (s === "llvm" || s === "native") return defaultLlvmTarget();
  if (s === "wasm" || s === "wasm.simd") return defaultWasmTarget();
  if (s === "formal") return formalTarget();
  return defaultWasmTarget();
}

export function compile(source: string, options: CompileOptions = {}): CompileResult {
  const ast = resolveProgramImports(parse(source), options);
  const explicitTarget = normalizeTargetOption(options.target as CompileTarget | string | undefined);
  const checked = check(ast, {
    target: explicitTarget ?? defaultWasmTarget(),
    preserveTargetMatch: explicitTarget === undefined,
  });
  const errors = checked.diagnostics.filter((d) => d.severity === "error");
  if (errors.length > 0) {
    throw new CompileError(checked.diagnostics, source);
  }
  const useWasmRt =
    options.runtime === "wasm-rt" ||
    (options.runtime !== "legacy" &&
      (options.mode === "fast" || options.mode === "raw") &&
      isWasmRtEligible(checked));
  const wasm = useWasmRt
    ? emitWasmRt(checked, { mode: options.mode, fuelMetering: options.fuelMetering, target: explicitTarget }).wasm
    : emitWasm(checked, { mode: options.mode, fuelMetering: options.fuelMetering, target: explicitTarget });
  const mermaid = ast.flows.length > 0 ? flowToMermaid(ast.flows[0]) : toMermaid(checked);
  return { wasm, checked, mermaid };
}

export {
  createServiceManagerMachine,
  normalizeListenSpec,
  validateServiceNameSpec,
  parseDurationSeconds,
  renderServiceUnits,
  resolveServicePaths,
  formatServiceHelp,
  inspectLiveServiceSocket,
  runServiceCommand,
  type NormalizedListen,
  type ServiceDeployConfig,
  type ServicePaths,
  type ServiceCommandResult,
} from "./service.ts";

export function runSource(
  source: string,
  inputs: Record<string, unknown> = {},
  options: HostOptions & CompileOptions = {},
): StepResult {
  const { wasm } = compile(source, options);
  return initMachine(wasm, inputs, options);
}
