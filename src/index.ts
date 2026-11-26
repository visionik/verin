import { parse } from "./parser.ts";
import { check, type CheckedProgram, type Diagnostic } from "./checker.ts";
import { emitWasm } from "./wasm-emit.ts";
import { toMermaid } from "./diagram.ts";
import {
  initMachine,
  stepMachine,
  readManifest,
  verifyJournal,
  type HostOptions,
  type Snapshot,
  type StepEvent,
  type StepResult,
} from "./host.ts";

export {
  parse,
  check,
  emitWasm,
  toMermaid,
  initMachine,
  stepMachine,
  readManifest,
  verifyJournal,
};

export type { CheckedProgram, Diagnostic, HostOptions, Snapshot, StepEvent, StepResult };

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
  const mermaid = toMermaid(checked);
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
