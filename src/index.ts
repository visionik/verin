import { parse, parseResilient } from "./parser.ts";
import { resolveProgramImports, type ModuleResolveOptions } from "./modules.ts";
import { check, checkFlagHygiene, type CheckedProgram, type Diagnostic, type FlagRegistryEntry, type SymbolIndex } from "./checker.ts";
import { emitWasm } from "./wasm-emit.ts";
import { toMermaid } from "./diagram.ts";
import { generateMarkdownDocs, renderFrameAscii, extractDoctests, type DoctestCase } from "./docgen.ts";
import { MemoryTelemetryCollector, formatTraceparent, type OtelSpan, type OtelMetric, type TelemetrySink } from "./otel.ts";
import { runInlineTests, type InlineTestOutcome, type InlineTestSuiteResult } from "./test-runner.ts";
import { StreamHandle, StreamTap, type StreamStats } from "./stream.ts";
import { verifyWasm, emitSmtLib, type VerifyOptions, type VerifyResult, type CounterexampleStep } from "./verify.ts";
import { emitLean4, emitTlaPlus } from "./formal-emit.ts";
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
  readManifest,
  verifyJournal,
  InvariantViolationError,
  type EmittedEvent,
  type HostOptions,
  type LiveMachine,
  type Snapshot,
  type StepEvent,
  type StepResult,
} from "./host.ts";
import { FlowRunner, flowToMermaid, type FlowRunResult } from "./flow.ts";
import { simulateWasm, type SimOptions, type SimResult } from "./sim.ts";
import { LspServer, encodeLspFrame, startStdioLsp, type LspMessage } from "./lsp.ts";
import {
  serveTcpWasm,
  serveTcpFlow,
  type TcpFlowServerOptions,
  type TcpFlowServerHandle,
  type TcpServerHandle,
  type TcpServerOptions,
} from "./tcp-server.ts";
import {
  runStdioProtocol,
  type StdioProtocolHandle,
  type StdioProtocolOptions,
} from "./stdio-bridge.ts";
import { generateTypeScriptBindings, type BindgenOptions } from "./bindgen.ts";

export {
  parse,
  parseResilient,
  resolveProgramImports,
  check,
  checkFlagHygiene,
  emitWasm,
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
  readManifest,
  verifyJournal,
  InvariantViolationError,
  FlowRunner,
  flowToMermaid,
  simulateWasm,
  LspServer,
  encodeLspFrame,
  startStdioLsp,
  serveTcpWasm,
  serveTcpFlow,
  runStdioProtocol,
  generateTypeScriptBindings,
};

export type {
  CheckedProgram,
  CompiledGrammar,
  Diagnostic,
  DoctestCase,
  EmittedEvent,
  FlagRegistryEntry,
  FlowRunResult,
  FrameSpec,
  HostOptions,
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
  StdioProtocolHandle,
  StdioProtocolOptions,
  BindgenOptions,
};

export interface CompileOptions extends ModuleResolveOptions {}

export interface CompileResult {
  wasm: Uint8Array;
  checked: CheckedProgram;
  mermaid: string;
}

export class CompileError extends Error {
  diagnostics: Diagnostic[];
  constructor(diagnostics: Diagnostic[]) {
    super(
      diagnostics
        .map((d) => `${d.severity.toUpperCase()}${d.span ? ` (${d.span.line}:${d.span.col})` : ""}: ${d.message}`)
        .join("\n"),
    );
    this.diagnostics = diagnostics;
  }
}

export function compile(source: string, options: CompileOptions = {}): CompileResult {
  const ast = resolveProgramImports(parse(source), options);
  const checked = check(ast);
  const errors = checked.diagnostics.filter((d) => d.severity === "error");
  if (errors.length > 0) {
    throw new CompileError(checked.diagnostics);
  }
  const wasm = emitWasm(checked);
  const mermaid = ast.flows.length > 0 ? flowToMermaid(ast.flows[0]) : toMermaid(checked);
  return { wasm, checked, mermaid };
}

export function runSource(
  source: string,
  inputs: Record<string, unknown> = {},
  options: HostOptions & CompileOptions = {},
): StepResult {
  const { wasm } = compile(source, options);
  return initMachine(wasm, inputs, options);
}
