import { parse, parseResilient } from "./parser.ts";
import { check, type CheckedProgram, type Diagnostic, type SymbolIndex } from "./checker.ts";
import { emitWasm } from "./wasm-emit.ts";
import { toMermaid } from "./diagram.ts";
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
  cancelMachine,
  readManifest,
  verifyJournal,
  InvariantViolationError,
  type EmittedEvent,
  type HostOptions,
  type Snapshot,
  type StepEvent,
  type StepResult,
} from "./host.ts";
import { FlowRunner, flowToMermaid, type FlowRunResult } from "./flow.ts";
import { simulateWasm, type SimOptions, type SimResult } from "./sim.ts";
import { LspServer, encodeLspFrame, startStdioLsp, type LspMessage } from "./lsp.ts";

export {
  parse,
  parseResilient,
  check,
  emitWasm,
  toMermaid,
  encodeFrame,
  decodeFrame,
  compileGrammar,
  parseWithGrammar,
  generateSample,
  initMachine,
  stepMachine,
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
};

export type {
  CheckedProgram,
  CompiledGrammar,
  Diagnostic,
  EmittedEvent,
  FlowRunResult,
  FrameSpec,
  HostOptions,
  LspMessage,
  SimOptions,
  SimResult,
  Snapshot,
  StepEvent,
  StepResult,
  SymbolIndex,
};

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

export function compile(source: string): CompileResult {
  const ast = parse(source);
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
  options: HostOptions = {},
): StepResult {
  const { wasm } = compile(source);
  return initMachine(wasm, inputs, options);
}
