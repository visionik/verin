import type { BitsetDecl, ConstDecl, Expr, FlowDecl, FnDecl, FrameDecl, MatchPattern, PolicyRef, Program, Span, StateDecl, Stmt, TransitionTarget } from "./ast.ts";
import { compileGrammar, type CompiledGrammar, type FrameSpec } from "./codec.ts";
import { parse } from "./parser.ts";
import {
  applyDurableUnderPolicies,
  checkMachineContract,
  expandTraits,
  lowerChildRuns,
  lowerCompoundStates,
  lowerConcurrentRegions,
} from "./compose.ts";
import { buildPolicyTable, extractRetryPolicyData, type PolicyTable, type RetryPolicyData } from "./policy.ts";
import { typecheckProgram } from "./typecheck.ts";
import { defaultLlvmTarget, getTargetMatchKind, lowerTargetConditionalsInProgram, matchArmHasWildcard, type CompileTarget } from "./target.ts";
import { computeCStructLayout, isCAbiType, isSysThreadHandleType, parseAtomicType } from "./c-abi.ts";
import { parseAndValidateWat } from "./wat.ts";
import { analyzeFnPurity, astLiteralToCtVal, findImpureInExpr, tryEvalComptimeConst } from "./comptime.ts";
import { lowerImplProtocols } from "./protocols.ts";
import { lowerLightOop } from "./light-oop.ts";
import { ALL_SIMD_TYPES, lowerSimdLayouts, validateSimdProgram } from "./simd.ts";
import { linkStdlib, pruneUnusedStdFns } from "./std-linker.ts";
import { lowerDocoptGrammars } from "./docopt.ts";
import { analyzeAndLowerGpu, type GpuProgramMeta } from "./gpu.ts";

export interface Diagnostic {
  severity: "error" | "warning";
  message: string;
  span?: Span;
}

export interface SymbolDef {
  name: string;
  kind: "state" | "input" | "var" | "secret" | "frame" | "grammar" | "machine" | "protocol" | "flow" | "node" | "fn" | "policy" | "view" | "trait" | "contract";
  detail: string;
  span: Span;
}

export interface SymbolRef {
  name: string;
  targetKind: SymbolDef["kind"];
  span: Span;
}

export interface SymbolIndex {
  defs: SymbolDef[];
  refs: SymbolRef[];
}

export interface TimerManifestEntry {
  kind: "after" | "every";
  durationMs: number;
  durationRaw: string;
  backoffFactor?: number;
  backoffCapMs?: number;
  jitterPercent?: number;
  jitterMs?: number;
  attemptVar?: string;
}

export interface StateManifestEntry {
  id: number;
  name: string;
  isFinal: boolean;
  params: string[];
  vars: string[];
  events: string[];
  eventParams?: Record<string, Array<{ name: string; typeName?: string }>>;
  timers: TimerManifestEntry[];
}

export interface CapabilityManifest {
  version: string;
  capabilities: string[];
  writes: boolean;
  inputs: Array<{ name: string; hasDefault: boolean; typeName?: string }>;
  vars: Array<{ name: string; sealed: boolean; transient?: boolean; typeName?: string }>;
  bitsets?: Array<{
    name: string;
    backingType?: string;
    allMask: number;
    flags: Array<{ name: string; bit: number; mask: number }>;
  }>;
  views: Array<{
    name: string;
    typeName?: string;
    params: string[];
    paramTypes?: Array<{ name: string; typeName?: string; hasDefault: boolean }>;
  }>;
  hostFns?: Array<{
    name: string;
    returnType?: string;
    params: Array<{ name: string; typeName?: string }>;
    ensuresCount: number;
    bounds?: { min?: number; max?: number };
    enumVariants?: number[];
  }>;
  secrets: Array<{ name: string; key: string }>;
  accepts: string[];
  emits: string[];
  frames: FrameSpec[];
  grammars: CompiledGrammar[];
  machines: Array<{ name: string; contract?: string; params: string[] }>;
  invariantCount: number;
  eventuallyCount: number;
  ensureCount: number;
  migrations: string[];
  initialState: string;
  finalStates: string[];
  states: StateManifestEntry[];
}

export interface CheckedProgram {
  program: Program;
  states: StateDecl[];
  stateIds: Map<string, number>;
  eventIds: Map<string, number>;
  usedFlags: Array<{ key: string; span: Span }>;
  implicitTerminalState?: string;
  manifest: CapabilityManifest;
  symbols: SymbolIndex;
  gpuMeta?: GpuProgramMeta;
  diagnostics: Diagnostic[];
}

export interface FlagRegistryEntry {
  status: "bet" | "accretive" | "dilutive" | "banked";
}

export function checkFlagHygiene(
  checked: CheckedProgram,
  registry: Record<string, FlagRegistryEntry>,
): Diagnostic[] {
  const out: Diagnostic[] = [];
  for (const ref of checked.usedFlags) {
    const entry = registry[ref.key];
    if (!entry) continue;
    if (entry.status === "banked") {
      out.push({
        severity: "error",
        message: `Stale 'banked' flag '${ref.key}': remove flag branch into core code`,
        span: ref.span,
      });
    } else if (entry.status === "dilutive") {
      out.push({
        severity: "error",
        message: `Flag '${ref.key}' is tombstoned as 'dilutive' and must not be re-enabled`,
        span: ref.span,
      });
    }
  }
  return out;
}

const KNOWN_CAPABILITIES = new Set([
  "fs",
  "os",
  "net",
  "git",
  "web",
  "sh",
  "proc",
  "pty",
  "crypto",
  "llm",
  "flags",
  "telemetry",
  "stream",
  "kv",
  "sql",
  "clock",
  "rand",
  "gpu",
  "sys.ffi",
  "sys.mem",
  "sys.thread",
]);
const WRITE_OPS = new Set([
  "fs.write",
  "fs.write.stream",
  "fs.append",
  "fs.mkdirp",
  "fs.chmod",
  "fs.edit",
  "fs.edit.batch",
  "fs.remove",
  "net.write",
  "net.writeBytes",
  "net.listen",
  "proc.exec",
  "git.commit",
  "web.post",
  "web.put",
  "web.put.stream",
  "web.delete",
  "sh.exec",
  "pty.write",
  "pty.write.stream",
  "pty.writeln",
]);

function closestName(name: string, candidates: Iterable<string>): string | null {
  let best: string | null = null;
  let bestDist = Infinity;
  const maxDist = Math.max(1, Math.min(3, Math.floor(name.length / 2)));
  const a = name.toLowerCase();
  for (const cand of candidates) {
    if (cand === name) continue;
    const b = cand.toLowerCase();
    if (Math.abs(a.length - b.length) > maxDist) continue;
    const dp = new Array<number>(b.length + 1);
    for (let j = 0; j <= b.length; j++) dp[j] = j;
    for (let i = 1; i <= a.length; i++) {
      let prev = dp[0];
      dp[0] = i;
      for (let j = 1; j <= b.length; j++) {
        const tmp = dp[j];
        dp[j] = a[i - 1] === b[j - 1] ? prev : 1 + Math.min(prev, dp[j], dp[j - 1]);
        prev = tmp;
      }
    }
    const d = dp[b.length];
    if (d <= maxDist && d < bestDist) {
      bestDist = d;
      best = cand;
    }
  }
  return best;
}

function extractDottedPath(expr: Expr): string[] | null {
  if (expr.kind === "ident") return [expr.name];
  if (expr.kind === "prop") {
    const base = extractDottedPath(expr.object);
    return base ? [...base, expr.prop] : null;
  }
  return null;
}

export interface CheckOptions {
  target?: CompileTarget;
  /** Keep function-body `match target` intact when no explicit target was chosen so LLVM/formal backends can resolve their own arm. */
  preserveTargetMatch?: boolean;
}

export function check(rawProgram: Program, options: CheckOptions = {}): CheckedProgram {
  const diagnostics: Diagnostic[] = [];
  const symbols: SymbolIndex = { defs: [], refs: [] };

  // If file contains a single `protocol Name { ... }` (or standalone `machine` definitions with no flow/topStmts),
  // check the primary protocol / last machine directly as the outer machine!
  let effectiveProgram = rawProgram;
  if (rawProgram.states.length === 0 && rawProgram.topStmts.length === 0 && rawProgram.protocols.length === 1) {
    const proto = rawProgram.protocols[0];
    symbols.defs.push({ name: proto.name, kind: "protocol", detail: `protocol ${proto.name}`, span: proto.span });
    effectiveProgram = {
      ...proto.program,
      doc: proto.doc ?? rawProgram.doc ?? proto.program.doc,
      uses: [...rawProgram.uses, ...proto.program.uses],
      imports: [...rawProgram.imports, ...proto.program.imports],
      consts: [...(rawProgram.consts ?? []), ...(proto.program.consts ?? [])],
      enums: [...(rawProgram.enums ?? []), ...(proto.program.enums ?? [])],
      bitsets: [...(rawProgram.bitsets ?? []), ...(proto.program.bitsets ?? [])],
      structs: [...(rawProgram.structs ?? []), ...(proto.program.structs ?? [])],
      policies: [...(rawProgram.policies ?? []), ...(proto.program.policies ?? [])],
      traits: [...(rawProgram.traits ?? []), ...(proto.program.traits ?? [])],
      contracts: [...(rawProgram.contracts ?? []), ...(proto.program.contracts ?? [])],
      machines: [...rawProgram.machines, ...proto.program.machines],
      flows: [...rawProgram.flows, ...proto.program.flows],
      fns: [...rawProgram.fns, ...proto.program.fns],
      hostFns: [...(rawProgram.hostFns ?? []), ...(proto.program.hostFns ?? [])],
      frames: [...rawProgram.frames, ...proto.program.frames],
      grammars: [...rawProgram.grammars, ...proto.program.grammars],
      tests: [...rawProgram.tests, ...proto.program.tests],
    };
  } else if (
    rawProgram.states.length === 0 &&
    rawProgram.topStmts.length === 0 &&
    rawProgram.protocols.length === 0 &&
    rawProgram.flows.length === 0 &&
    rawProgram.machines.length >= 1
  ) {
    const primary = rawProgram.machines[rawProgram.machines.length - 1];
    effectiveProgram = {
      ...primary.program,
      doc: primary.doc ?? rawProgram.doc ?? primary.program.doc,
      uses: Array.from(new Set([...rawProgram.uses, ...primary.program.uses])),
      imports: [...rawProgram.imports, ...primary.program.imports],
      consts: [...(rawProgram.consts ?? []), ...(primary.program.consts ?? [])],
      enums: [...(rawProgram.enums ?? []), ...(primary.program.enums ?? [])],
      bitsets: [...(rawProgram.bitsets ?? []), ...(primary.program.bitsets ?? [])],
      structs: [...(rawProgram.structs ?? []), ...(primary.program.structs ?? [])],
      policies: [...(rawProgram.policies ?? []), ...(primary.program.policies ?? [])],
      traits: [...(rawProgram.traits ?? []), ...(primary.program.traits ?? [])],
      contracts: [...(rawProgram.contracts ?? []), ...(primary.program.contracts ?? [])],
      machines: [...rawProgram.machines, ...primary.program.machines],
      fns: [...rawProgram.fns, ...primary.program.fns],
      hostFns: [...(rawProgram.hostFns ?? []), ...(primary.program.hostFns ?? [])],
      frames: [...rawProgram.frames, ...primary.program.frames],
      grammars: [...rawProgram.grammars, ...primary.program.grammars],
      tests: [...rawProgram.tests, ...primary.program.tests],
    };
  }

  for (const tr of rawProgram.traits ?? []) {
    symbols.defs.push({ name: tr.name, kind: "trait", detail: `trait ${tr.name}`, span: tr.span });
  }
  for (const co of rawProgram.contracts ?? []) {
    symbols.defs.push({ name: co.name, kind: "contract", detail: `contract ${co.name}`, span: co.span });
  }

  // Prune compile-time `if`/`match` on `target.*` (both top-level declaration blocks and function-body branches)
  // BEFORE light-oop, stdlib linking, and type-checking so dead OS-specific symbols never fail validation (#49).
  const hasCondDecls = !!(effectiveProgram.conditionalDecls && effectiveProgram.conditionalDecls.length > 0);
  if ((options.target && !options.preserveTargetMatch) || hasCondDecls) {
    effectiveProgram = lowerTargetConditionalsInProgram(effectiveProgram, options.target ?? defaultLlvmTarget());
  }

  // Lower hierarchical `run ChildMachine(...)` and `parallel`/`race` orthogonal regions FIRST
  // so `expandTraits` and `applyDurableUnderPolicies` see every lowered child/composite state!
  effectiveProgram = lowerConcurrentRegions(effectiveProgram, rawProgram.machines, rawProgram.traits ?? [], diagnostics);
  effectiveProgram = lowerChildRuns(effectiveProgram, rawProgram.machines, rawProgram.traits ?? [], diagnostics);
  effectiveProgram = expandTraits(effectiveProgram, rawProgram.traits ?? [], diagnostics);
  effectiveProgram = lowerCompoundStates(effectiveProgram, diagnostics);
  effectiveProgram = applyDurableUnderPolicies(effectiveProgram);
  effectiveProgram = lowerLightOop(effectiveProgram, diagnostics);
  effectiveProgram = lowerImplProtocols(effectiveProgram, diagnostics);
  effectiveProgram = lowerDocoptGrammars(effectiveProgram, diagnostics);
  effectiveProgram = linkStdlib(effectiveProgram);
  effectiveProgram = lowerConsts(effectiveProgram, diagnostics);
  effectiveProgram = pruneUnusedStdFns(effectiveProgram);
  effectiveProgram = synthesizeFrameCodecs(effectiveProgram);
  effectiveProgram = lowerBitsets(effectiveProgram, diagnostics);
  const gpuResult = analyzeAndLowerGpu(effectiveProgram, diagnostics);
  effectiveProgram = gpuResult.program;
  const gpuMeta = gpuResult.meta;
  effectiveProgram = lowerSimdLayouts(effectiveProgram);

  for (const m of rawProgram.machines) {
    symbols.defs.push({
      name: m.name,
      kind: "machine",
      detail: `machine ${m.name}(${m.params.map((p) => p.name).join(", ")})${m.contract ? ` : ${m.contract}` : ""}`,
      span: m.span,
    });
    if (m.contract === "Transform") {
      if (!m.program.accepts.some((a) => a.name === "item")) {
        m.program.accepts.push({ name: "item", params: [{ name: "v" }], span: m.span });
      }
      if (!m.program.accepts.some((a) => a.name === "eof")) {
        m.program.accepts.push({ name: "eof", params: [], span: m.span });
      }
      if (!m.program.emits.some((e) => e.name === "out")) {
        m.program.emits.push({ name: "out", params: [{ name: "v" }], span: m.span });
      }
    } else if (m.contract === "Source") {
      if (!m.program.accepts.some((a) => a.name === "pull")) {
        m.program.accepts.push({ name: "pull", params: [], span: m.span });
      }
      if (!m.program.emits.some((e) => e.name === "out")) {
        m.program.emits.push({ name: "out", params: [{ name: "v" }], span: m.span });
      }
    } else if (m.contract === "Sink") {
      if (!m.program.accepts.some((a) => a.name === "item")) {
        m.program.accepts.push({ name: "item", params: [{ name: "v" }], span: m.span });
      }
      if (!m.program.accepts.some((a) => a.name === "eof")) {
        m.program.accepts.push({ name: "eof", params: [], span: m.span });
      }
    } else if (m.contract) {
      const expandedM = expandTraits(m.program, rawProgram.traits ?? [], diagnostics);
      checkMachineContract(m, expandedM, rawProgram.contracts ?? [], diagnostics);
    }
  }
  const policyTable = buildPolicyTable(effectiveProgram);
  for (const pd of policyTable.diagnostics) {
    diagnostics.push(pd);
  }
  for (const pol of effectiveProgram.policies ?? []) {
    symbols.defs.push({
      name: pol.name,
      kind: "policy",
      detail: `policy ${pol.name} = ${pol.items.map((it) => it.name).join(", ")}`,
      span: pol.span,
    });
  }

  for (const f of rawProgram.flows) {
    symbols.defs.push({ name: f.name, kind: "flow", detail: `flow ${f.name}`, span: f.span });
    checkFlow(f, rawProgram, policyTable, diagnostics, symbols);
  }

  // Compile frames & grammars at check/comptime
  const frames: FrameSpec[] = [];
  for (const fr of effectiveProgram.frames) {
    let maxBytes = fr.maxBytes;
    if (fr.policyRef) {
      const resolved = policyTable.resolveRefAs(fr.policyRef, "frame");
      const mb = resolved?.args.maxBytes ?? resolved?.args.max_bytes;
      if (mb && mb.value.kind === "int") {
        maxBytes = mb.value.value;
      }
    }
    symbols.defs.push({
      name: fr.name,
      kind: "frame",
      detail: `frame ${fr.name} { ${fr.fields.map((x) => `${x.name}: ${x.type}`).join(", ")} }`,
      span: fr.span,
    });
    frames.push({ name: fr.name, fields: fr.fields, maxBytes });
  }

  const grammars: CompiledGrammar[] = [];
  for (const gr of effectiveProgram.grammars) {
    let maxBytes = gr.maxBytes;
    if (gr.policyRef) {
      const resolved = policyTable.resolveRefAs(gr.policyRef, "grammar");
      const mb = resolved?.args.maxBytes ?? resolved?.args.max_bytes;
      if (mb && mb.value.kind === "int") {
        maxBytes = mb.value.value;
      }
    }
    symbols.defs.push({
      name: gr.name,
      kind: "grammar",
      detail: `grammar ${gr.name} : ${gr.dialect}`,
      span: gr.span,
    });
    if (gr.dialect === "docopt") continue;
    try {
      grammars.push(compileGrammar(gr.name, gr.dialect, gr.source, maxBytes));
    } catch (err: any) {
      diagnostics.push({ severity: "error", message: err.message, span: gr.span });
    }
  }

  let states: StateDecl[];
  let initialState: string;
  let implicitTerminalState: string | undefined;

  const isImplicitLevel1 = effectiveProgram.states.length === 0;
  if (isImplicitLevel1) {
    const mainState: StateDecl = {
      name: "__main__",
      isFinal: false,
      params: [],
      vars: [],
      entry: [],
      exit: [],
      body: effectiveProgram.topStmts,
      onHandlers: [],
      timers: [],
      span: { line: 1, col: 1 },
    };
    const doneState: StateDecl = {
      name: "done",
      isFinal: true,
      params: [{ name: "value" }],
      vars: [],
      entry: [],
      exit: [],
      body: [],
      onHandlers: [],
      timers: [],
      span: { line: 1, col: 1 },
    };
    states = [mainState, doneState];
    initialState = "__main__";
    implicitTerminalState = "__main__";
  } else {
    states = effectiveProgram.states;
    initialState = effectiveProgram.initialState ?? states[0].name;
  }

  const desugared = desugarRepeats(effectiveProgram, states, implicitTerminalState, policyTable, diagnostics);
  effectiveProgram = desugared.program;
  states = desugared.states;
  implicitTerminalState = desugared.implicitTerminalState;
  for (const pd of policyTable.diagnostics) {
    if (!diagnostics.includes(pd)) diagnostics.push(pd);
  }

  const stateIds = new Map<string, number>();
  const stateByName = new Map<string, StateDecl>();

  for (const st of states) {
    if (stateByName.has(st.name)) {
      diagnostics.push({ severity: "error", message: `Duplicate state '${st.name}'`, span: st.span });
    } else {
      stateIds.set(st.name, stateIds.size);
      stateByName.set(st.name, st);
      if (effectiveProgram.states.length > 0) {
        symbols.defs.push({
          name: st.name,
          kind: "state",
          detail: `${st.isFinal ? "final " : ""}state ${st.name}(${st.params.map((p) => (p.typeName ? `${p.name}: ${p.typeName}` : p.name)).join(", ")})`,
          span: st.span,
        });
      }
    }
  }

  if (!stateByName.has(initialState)) {
    diagnostics.push({ severity: "error", message: `Initial state '${initialState}' is not declared` });
  }

  const eventIds = new Map<string, number>();
  const ensureEvent = (name: string) => {
    if (!eventIds.has(name)) eventIds.set(name, eventIds.size);
  };
  for (const acc of effectiveProgram.accepts) ensureEvent(acc.name);

  const declaredCaps = new Set(effectiveProgram.uses);
  const hasSysCap = (cap: string) => declaredCaps.has(cap);
  const hasAnySysCap = declaredCaps.has("sys.ffi") || declaredCaps.has("sys.mem") || declaredCaps.has("sys.thread");

  // Quarantine gate #1: `sys.*` capabilities are strictly forbidden on WASM targets (#49).
  if (options.target?.backend === "wasm") {
    for (const sc of ["sys.ffi", "sys.mem", "sys.thread"]) {
      if (declaredCaps.has(sc)) {
        diagnostics.push({
          severity: "error",
          message: `Capability '${sc}' is quarantined to native targets (--target native) and forbidden in WASM builds`,
        });
      }
    }
  }

  // Quarantine gate #2: `unit(raw)`, `struct(c)`, `extern "C"`, and `export "C" fn` require explicit `use sys.*`.
  if (effectiveProgram.unitMode === "raw" && !hasAnySysCap) {
    diagnostics.push({
      severity: "error",
      message: `unit(raw) '${effectiveProgram.unitName ?? ""}' requires 'use sys.ffi' or 'use sys.mem'`,
    });
  }
  const cStructs = new Map<string, (typeof effectiveProgram.structs extends Array<infer T> | undefined ? T : never)>();
  for (const st of effectiveProgram.structs ?? []) {
    if (st.cLayout) {
      cStructs.set(st.name, st);
      if (!hasAnySysCap) {
        diagnostics.push({
          severity: "error",
          message: `struct(c) '${st.name}' requires 'use sys.ffi', 'use sys.mem', or 'use sys.thread'`,
          span: st.span,
        });
      }
      if (st.cLayout.align !== undefined && (st.cLayout.align <= 0 || (st.cLayout.align & (st.cLayout.align - 1)) !== 0)) {
        diagnostics.push({
          severity: "error",
          message: `struct(c, align: ${st.cLayout.align}) '${st.name}' alignment must be a positive power of 2`,
          span: st.span,
        });
      }
    }
  }
  for (const st of cStructs.values()) {
    for (const f of st.fields) {
      if ((parseAtomicType(f.typeName) !== null || isSysThreadHandleType(f.typeName)) && !hasSysCap("sys.thread")) {
        diagnostics.push({
          severity: "error",
          message: `struct(c) '${st.name}' field '${f.name}: ${f.typeName}' requires 'use sys.thread'`,
          span: f.span,
        });
      }
      if (!isCAbiType(f.typeName, cStructs)) {
        diagnostics.push({
          severity: "error",
          message: `struct(c) '${st.name}' field '${f.name}: ${f.typeName}' is not a valid C-ABI type (only fixed scalars, Ptr[T], PtrMut[T], FnPtr[...], Atomic[T], Thread/Mutex/Cond, fixed T[N], and struct(c) are allowed)`,
          span: f.span,
        });
      }
    }
    try {
      computeCStructLayout(st.name, cStructs);
    } catch (err: any) {
      diagnostics.push({ severity: "error", message: String(err?.message ?? err), span: st.span });
    }
  }
  for (const ef of effectiveProgram.externFns ?? []) {
    if (!hasSysCap("sys.ffi")) {
      diagnostics.push({
        severity: "error",
        message: `extern "C" fn '${ef.name}' requires 'use sys.ffi'`,
        span: ef.span,
      });
    }
    for (const p of ef.params) {
      if (p.typeName && !isCAbiType(p.typeName, cStructs)) {
        diagnostics.push({
          severity: "error",
          message: `extern "C" fn '${ef.name}' parameter '${p.name}: ${p.typeName}' is not a valid C-ABI type`,
          span: ef.span,
        });
      }
    }
    if (ef.returnType && ef.returnType.trim() !== "void" && !isCAbiType(ef.returnType, cStructs)) {
      diagnostics.push({
        severity: "error",
        message: `extern "C" fn '${ef.name}' return type '${ef.returnType}' is not a valid C-ABI type`,
        span: ef.span,
      });
    }
  }
  for (const fn of effectiveProgram.fns) {
    if (fn.exportAbi === "C" && !hasSysCap("sys.ffi") && !hasSysCap("sys.thread")) {
      diagnostics.push({
        severity: "error",
        message: `export "C" fn '${fn.name}' requires 'use sys.ffi' or 'use sys.thread'`,
        span: fn.span,
      });
    }
  }

  const usedCaps = new Set<string>();
  const usedFlags: Array<{ key: string; span: Span }> = [];
  let hasWrites = false;
  const edges = new Map<string, Set<string>>();

  const checkTransition = (fromState: string, target: TransitionTarget) => {
    symbols.refs.push({ name: target.state, targetKind: "state", span: target.span });
    const dest = stateByName.get(target.state);
    if (!dest) {
      const hint = closestName(target.state, stateByName.keys());
      diagnostics.push({
        severity: "error",
        message: `Unknown transition target state '${target.state}' from state '${fromState}'${hint ? `. Did you mean '${hint}'?` : ""}`,
        span: target.span,
      });
      return;
    }
    const requiredParams = dest.params.filter((p) => !p.defaultExpr).length;
    if (target.args.length < requiredParams || target.args.length > dest.params.length) {
      diagnostics.push({
        severity: "error",
        message: `State '${target.state}' expects ${
          requiredParams === dest.params.length
            ? `${dest.params.length}`
            : `${requiredParams}..${dest.params.length}`
        } argument(s), got ${target.args.length}`,
        span: target.span,
      });
    }
    let set = edges.get(fromState);
    if (!set) {
      set = new Set();
      edges.set(fromState, set);
    }
    set.add(target.state);
    for (const arg of target.args) checkExpr(arg);
  };

  const requireCap = (cap: string, span: Span, op?: string) => {
    usedCaps.add(cap);
    if (op && WRITE_OPS.has(op)) hasWrites = true;
    if (!declaredCaps.has(cap)) {
      diagnostics.push({
        severity: "error",
        message: `Capability '${cap}' is used without 'use ${cap}' declaration`,
        span,
      });
    }
  };

  // Static zero-data-race check for `parallel { ... }`, `race { ... }`, and `| par(...)`
  const outerDurableVars = new Set<string>();
  for (const v of effectiveProgram.vars) outerDurableVars.add(v.name);
  const collectStateDurableVars = (sts: StateDecl[]) => {
    for (const st of sts) {
      for (const v of st.vars ?? []) outerDurableVars.add(v.name);
      if (st.children) collectStateDurableVars(st.children);
    }
  };
  collectStateDurableVars(effectiveProgram.states);

  const fnByName = new Map<string, FnDecl>();
  for (const fn of effectiveProgram.fns) fnByName.set(fn.name, fn);

  const MUTATING_METHODS = new Set([
    "push",
    "pop",
    "set",
    "delete",
    "clear",
    "extend",
    "consume",
    "resize",
    "swap",
    "fill",
    "reverse",
    "sort",
    "shift",
    "unshift",
    "splice",
    "append",
  ]);

  const rootIdentOf = (e: Expr): string | null => {
    if (e.kind === "ident") return e.name;
    if (e.kind === "prop") return rootIdentOf(e.object);
    if (e.kind === "index") return rootIdentOf(e.object);
    return null;
  };

  // Fixed-point closed-world analysis: which user `fn`s transitively mutate durable state?
  const rootUnitOwner = effectiveProgram.unitOwner ?? (effectiveProgram.unitName ? `unit:${effectiveProgram.unitName}` : "__root__");
  const fnMutatesDurable = new Map<string, string>();
  const fnDirectCalls = new Map<string, Set<string>>();
  for (const fn of effectiveProgram.fns) {
    if (fn.name.startsWith("__std_")) continue;
    const isIsolatedUnitFn = Boolean(fn.unitOwner) && fn.unitOwner !== rootUnitOwner;
    const fnLocals = new Set<string>(fn.params.map((p) => p.name));
    const called = new Set<string>();
    let mutReason: string | null = null;
    const setMut = (r: string) => {
      if (!mutReason) mutReason = r;
    };
    const isOuterDurable = (name: string | null): boolean =>
      !isIsolatedUnitFn && Boolean(name && outerDurableVars.has(name) && !fnLocals.has(name));

    const scanFnExpr = (e: Expr | undefined): void => {
      if (!e) return;
      switch (e.kind) {
        case "call": {
          if (e.callee.kind === "ident") {
            const cname = e.callee.name;
            if (fnByName.has(cname)) {
              called.add(cname);
              const calleeDecl = fnByName.get(cname)!;
              for (let i = 0; i < calleeDecl.params.length; i++) {
                const p = calleeDecl.params[i]!;
                if (p.mutable && e.args[i]) {
                  const r = rootIdentOf(e.args[i]!);
                  if (isOuterDurable(r)) setMut(`mutates durable var '${r}' via 'var ${p.name}' of '${cname}'`);
                }
              }
            }
          } else if (e.callee.kind === "prop") {
            if (MUTATING_METHODS.has(e.callee.prop)) {
              const r = rootIdentOf(e.callee.object);
              if (isOuterDurable(r)) setMut(`mutates durable var '${r}' via '.${e.callee.prop}(...)'`);
            }
            scanFnExpr(e.callee.object);
          } else {
            scanFnExpr(e.callee);
          }
          for (const a of e.args) scanFnExpr(a);
          for (const na of e.namedArgs) scanFnExpr(na.value);
          return;
        }
        case "string":
        case "shell":
          for (const p of e.parts) if (p.kind === "expr") scanFnExpr(p.expr);
          return;
        case "unary":
        case "try":
        case "try_propagate":
        case "spread":
          scanFnExpr(e.expr);
          return;
        case "binary":
          scanFnExpr(e.left);
          scanFnExpr(e.right);
          return;
        case "range":
          scanFnExpr(e.start);
          scanFnExpr(e.end);
          return;
        case "quantifier":
          scanFnExpr(e.domain);
          scanFnExpr(e.body);
          return;
        case "ternary":
          scanFnExpr(e.cond);
          scanFnExpr(e.thenExpr);
          scanFnExpr(e.elseExpr);
          return;
        case "list":
          for (const it of e.items) scanFnExpr(it);
          return;
        case "record":
        case "struct_lit":
          for (const en of e.entries) scanFnExpr(en.value);
          return;
        case "struct_with":
          scanFnExpr(e.base);
          for (const en of e.entries) scanFnExpr(en.value);
          return;
        case "typed_array":
          scanFnExpr(e.sizeExpr);
          scanFnExpr(e.fillExpr);
          scanFnExpr(e.capExpr);
          return;
        case "prop":
          scanFnExpr(e.object);
          return;
        case "index":
          scanFnExpr(e.object);
          scanFnExpr(e.index);
          return;
        case "lambda":
          scanFnExpr(e.body);
          return;
        case "pipe":
          scanFnExpr(e.left);
          if (e.stage.kind === "lambda") scanFnExpr(e.stage.body);
          else if (e.stage.kind === "verb") {
            if (e.stage.args.length === 1 && e.stage.args[0]?.kind === "ident" && fnByName.has(e.stage.args[0].name)) {
              called.add(e.stage.args[0].name);
            }
            for (const a of e.stage.args) scanFnExpr(a);
            for (const na of e.stage.namedArgs) scanFnExpr(na.value);
          } else if (e.stage.kind === "shell") {
            for (const p of e.stage.parts) if (p.kind === "expr") scanFnExpr(p.expr);
          }
          return;
        case "match":
          scanFnExpr(e.subject);
          for (const arm of e.arms) {
            scanFnExpr(arm.guard);
            scanFnStmts(arm.body);
          }
          return;
        case "transact":
        case "try_block":
        case "with_ctx":
        case "within":
        case "cd":
          if (e.kind === "within") {
            for (const b of e.budget) scanFnExpr(b.value);
          }
          if (e.kind === "cd") scanFnExpr(e.dir);
          scanFnStmts(e.body);
          return;
        case "concurrent_expr":
          for (const br of e.branches) scanFnExpr(br.expr);
          return;
        default:
          return;
      }
    };

    const scanFnStmts = (stmts: Stmt[] | undefined): void => {
      if (!stmts) return;
      for (const s of stmts) {
        const anyS = s as any;
        switch (s.kind) {
          case "assign":
            scanFnExpr(s.value);
            if (isOuterDurable(s.name)) {
              setMut(`mutates durable var '${s.name}'`);
            } else {
              fnLocals.add(s.name);
            }
            break;
          case "index_assign": {
            scanFnExpr(s.target);
            scanFnExpr(s.index);
            scanFnExpr(s.value);
            const r = rootIdentOf(s.target);
            if (isOuterDurable(r)) setMut(`mutates durable var '${r}'`);
            break;
          }
          case "var":
            scanFnExpr(s.decl.init);
            fnLocals.add(s.decl.name);
            break;
          case "if":
            scanFnExpr(s.cond);
            scanFnStmts(s.thenBranch);
            scanFnStmts(s.elseBranch);
            break;
          case "for":
            scanFnExpr(s.iterable);
            fnLocals.add(s.iterVar);
            scanFnStmts(s.body);
            break;
          case "repeat":
            scanFnExpr(s.until);
            scanFnExpr(s.max);
            if (s.args) for (const a of s.args) scanFnExpr(a);
            scanFnStmts(s.body);
            scanFnStmts(s.fallbackBlock);
            break;
          case "defer":
          case "simulate":
            if (s.kind === "simulate") scanFnExpr(s.seed);
            scanFnStmts(s.body);
            break;
          case "with_scope":
            scanFnExpr(s.target);
            scanFnStmts(s.body);
            break;
          case "return":
            scanFnExpr(s.value);
            break;
          case "rollback":
            scanFnExpr(s.reason);
            break;
          case "assert":
            scanFnExpr(s.cond);
            scanFnExpr(s.message);
            break;
          case "emit":
          case "raise":
            for (const a of s.args) scanFnExpr(a);
            break;
          case "expr":
            scanFnExpr(s.expr);
            break;
          default:
            if (anyS.kind === "prop_assign") {
              scanFnExpr(anyS.target);
              scanFnExpr(anyS.value);
              const r = rootIdentOf(anyS.target);
              if (isOuterDurable(r)) setMut(`mutates durable var '${r}'`);
            } else if (anyS.kind === "while") {
              scanFnExpr(anyS.cond);
              scanFnStmts(anyS.body);
            } else if (anyS.kind === "match_stmt") {
              scanFnExpr(anyS.subject);
              for (const arm of anyS.arms ?? []) {
                scanFnExpr(arm.guard);
                scanFnStmts(arm.body);
              }
            }
            break;
        }
      }
    };

    scanFnStmts(fn.body);
    if (mutReason) fnMutatesDurable.set(fn.name, mutReason);
    fnDirectCalls.set(fn.name, called);
  }

  // Fixed-point propagation through the call graph
  let mutChanged = true;
  while (mutChanged) {
    mutChanged = false;
    for (const [fname, calls] of fnDirectCalls) {
      if (fnMutatesDurable.has(fname)) continue;
      for (const callee of calls) {
        const cr = fnMutatesDurable.get(callee);
        if (cr) {
          fnMutatesDurable.set(fname, `calls '${callee}' which ${cr}`);
          mutChanged = true;
          break;
        }
      }
    }
  }

  const checkNoConcurrentMutationStmts = (
    stmts: Stmt[],
    kindLabel: string,
    branchName: string,
    outerVars: Set<string>,
    branchLocals: Set<string>,
  ) => {
    const isOuterCaptured = (name: string | null): boolean =>
      Boolean(name && outerVars.has(name) && !branchLocals.has(name));

    for (const s of stmts) {
      const anyS = s as any;
      if (s.kind === "assign") {
        checkNoConcurrentMutation(s.value, kindLabel, branchName, outerVars, branchLocals);
        if (isOuterCaptured(s.name)) {
          diagnostics.push({
            severity: "error",
            message: `Cannot mutate outer var '${s.name}' inside '${kindLabel}' branch '${branchName}' - return a value and combine after the join`,
            span: s.span,
          });
        } else {
          branchLocals.add(s.name);
        }
      } else if (s.kind === "index_assign") {
        checkNoConcurrentMutation(s.target, kindLabel, branchName, outerVars, branchLocals);
        checkNoConcurrentMutation(s.index, kindLabel, branchName, outerVars, branchLocals);
        checkNoConcurrentMutation(s.value, kindLabel, branchName, outerVars, branchLocals);
        const root = rootIdentOf(s.target);
        if (isOuterCaptured(root)) {
          diagnostics.push({
            severity: "error",
            message: `Cannot mutate outer var '${root}' via index/property assignment inside '${kindLabel}' branch '${branchName}' - return a value and combine after the join`,
            span: s.span,
          });
        }
      } else if (anyS.kind === "prop_assign") {
        checkNoConcurrentMutation(anyS.target, kindLabel, branchName, outerVars, branchLocals);
        checkNoConcurrentMutation(anyS.value, kindLabel, branchName, outerVars, branchLocals);
        const root = rootIdentOf(anyS.target);
        if (isOuterCaptured(root)) {
          diagnostics.push({
            severity: "error",
            message: `Cannot mutate outer var '${root}' via property assignment inside '${kindLabel}' branch '${branchName}' - return a value and combine after the join`,
            span: s.span,
          });
        }
      } else if (s.kind === "var") {
        checkNoConcurrentMutation(s.decl.init, kindLabel, branchName, outerVars, branchLocals);
        branchLocals.add(s.decl.name);
      } else if (s.kind === "transition") {
        diagnostics.push({
          severity: "error",
          message: `Cannot transition directly ('-> ${s.target.state}') inside expression '${kindLabel}' branch '${branchName}' - transition after the join`,
          span: s.span,
        });
      } else if (s.kind === "if") {
        checkNoConcurrentMutation(s.cond, kindLabel, branchName, outerVars, branchLocals);
        checkNoConcurrentMutationStmts(s.thenBranch, kindLabel, branchName, outerVars, new Set(branchLocals));
        checkNoConcurrentMutationStmts(s.elseBranch, kindLabel, branchName, outerVars, new Set(branchLocals));
      } else if (s.kind === "for") {
        checkNoConcurrentMutation(s.iterable, kindLabel, branchName, outerVars, branchLocals);
        const loopLocals = new Set(branchLocals);
        loopLocals.add(s.iterVar);
        checkNoConcurrentMutationStmts(s.body, kindLabel, branchName, outerVars, loopLocals);
      } else if (anyS.kind === "while") {
        checkNoConcurrentMutation(anyS.cond, kindLabel, branchName, outerVars, branchLocals);
        checkNoConcurrentMutationStmts(anyS.body, kindLabel, branchName, outerVars, new Set(branchLocals));
      } else if (s.kind === "repeat") {
        if (s.until) checkNoConcurrentMutation(s.until, kindLabel, branchName, outerVars, branchLocals);
        if (s.max) checkNoConcurrentMutation(s.max, kindLabel, branchName, outerVars, branchLocals);
        if (s.args) for (const a of s.args) checkNoConcurrentMutation(a, kindLabel, branchName, outerVars, branchLocals);
        if (s.body) checkNoConcurrentMutationStmts(s.body, kindLabel, branchName, outerVars, new Set(branchLocals));
        if (s.fallbackBlock) checkNoConcurrentMutationStmts(s.fallbackBlock, kindLabel, branchName, outerVars, new Set(branchLocals));
      } else if (anyS.kind === "match_stmt") {
        checkNoConcurrentMutation(anyS.subject, kindLabel, branchName, outerVars, branchLocals);
        for (const arm of anyS.arms ?? []) {
          if (arm.guard) checkNoConcurrentMutation(arm.guard, kindLabel, branchName, outerVars, branchLocals);
          checkNoConcurrentMutationStmts(arm.body, kindLabel, branchName, outerVars, new Set(branchLocals));
        }
      } else if (s.kind === "defer") {
        checkNoConcurrentMutationStmts(s.body, kindLabel, branchName, outerVars, new Set(branchLocals));
      } else if (s.kind === "simulate") {
        if (s.seed) checkNoConcurrentMutation(s.seed, kindLabel, branchName, outerVars, branchLocals);
        checkNoConcurrentMutationStmts(s.body, kindLabel, branchName, outerVars, new Set(branchLocals));
      } else if (s.kind === "with_scope") {
        checkNoConcurrentMutation(s.target, kindLabel, branchName, outerVars, branchLocals);
        checkNoConcurrentMutationStmts(s.body, kindLabel, branchName, outerVars, new Set(branchLocals));
      } else if (s.kind === "return") {
        if (s.value) checkNoConcurrentMutation(s.value, kindLabel, branchName, outerVars, branchLocals);
      } else if (s.kind === "rollback") {
        if (s.reason) checkNoConcurrentMutation(s.reason, kindLabel, branchName, outerVars, branchLocals);
      } else if (s.kind === "assert") {
        checkNoConcurrentMutation(s.cond, kindLabel, branchName, outerVars, branchLocals);
        if (s.message) checkNoConcurrentMutation(s.message, kindLabel, branchName, outerVars, branchLocals);
      } else if (s.kind === "emit" || s.kind === "raise") {
        for (const a of s.args) checkNoConcurrentMutation(a, kindLabel, branchName, outerVars, branchLocals);
      } else if (s.kind === "expr") {
        checkNoConcurrentMutation(s.expr, kindLabel, branchName, outerVars, branchLocals);
      }
    }
  };

  const checkNoConcurrentMutation = (
    e: Expr,
    kindLabel: string,
    branchName: string,
    outerVars: Set<string>,
    branchLocals: Set<string> = new Set<string>(),
  ) => {
    const isOuterCaptured = (name: string | null): boolean =>
      Boolean(name && outerVars.has(name) && !branchLocals.has(name));

    switch (e.kind) {
      case "call": {
        if (e.callee.kind === "ident") {
          const cname = e.callee.name;
          const mutReason = fnMutatesDurable.get(cname);
          if (mutReason) {
            diagnostics.push({
              severity: "error",
              message: `Cannot call mutating fn '${cname}' (${mutReason}) inside '${kindLabel}' branch '${branchName}' - return a value and combine after the join`,
              span: e.span,
            });
          }
          const calleeDecl = fnByName.get(cname);
          if (calleeDecl) {
            for (let i = 0; i < calleeDecl.params.length; i++) {
              const p = calleeDecl.params[i]!;
              if (p.mutable && e.args[i]) {
                const root = rootIdentOf(e.args[i]!);
                if (isOuterCaptured(root)) {
                  diagnostics.push({
                    severity: "error",
                    message: `Cannot mutate outer var '${root}' via mutable 'var' parameter '${p.name}' of '${cname}' inside '${kindLabel}' branch '${branchName}' - return a value and combine after the join`,
                    span: e.span,
                  });
                }
              }
            }
          }
        } else if (e.callee.kind === "prop") {
          if (MUTATING_METHODS.has(e.callee.prop)) {
            const root = rootIdentOf(e.callee.object);
            if (isOuterCaptured(root)) {
              diagnostics.push({
                severity: "error",
                message: `Cannot mutate outer var '${root}' via '.${e.callee.prop}(...)' inside '${kindLabel}' branch '${branchName}' - return a value and combine after the join`,
                span: e.span,
              });
            }
          }
          checkNoConcurrentMutation(e.callee.object, kindLabel, branchName, outerVars, branchLocals);
        } else {
          checkNoConcurrentMutation(e.callee, kindLabel, branchName, outerVars, branchLocals);
        }
        for (const a of e.args) checkNoConcurrentMutation(a, kindLabel, branchName, outerVars, branchLocals);
        for (const na of e.namedArgs) checkNoConcurrentMutation(na.value, kindLabel, branchName, outerVars, branchLocals);
        return;
      }
      case "transact":
      case "try_block":
      case "with_ctx":
      case "within":
      case "cd":
        if (e.kind === "within") {
          for (const b of e.budget) checkNoConcurrentMutation(b.value, kindLabel, branchName, outerVars, branchLocals);
        }
        if (e.kind === "cd") checkNoConcurrentMutation(e.dir, kindLabel, branchName, outerVars, branchLocals);
        checkNoConcurrentMutationStmts(e.body, kindLabel, branchName, outerVars, new Set(branchLocals));
        return;
      case "match":
        checkNoConcurrentMutation(e.subject, kindLabel, branchName, outerVars, branchLocals);
        for (const arm of e.arms) {
          if (arm.guard) checkNoConcurrentMutation(arm.guard, kindLabel, branchName, outerVars, branchLocals);
          checkNoConcurrentMutationStmts(arm.body, kindLabel, branchName, outerVars, new Set(branchLocals));
        }
        return;
      case "lambda": {
        const lamLocals = new Set(branchLocals);
        for (const p of e.params) lamLocals.add(p);
        checkNoConcurrentMutation(e.body, kindLabel, branchName, outerVars, lamLocals);
        return;
      }
      case "try":
      case "try_propagate":
      case "unary":
      case "spread":
        checkNoConcurrentMutation(e.expr, kindLabel, branchName, outerVars, branchLocals);
        return;
      case "binary":
        checkNoConcurrentMutation(e.left, kindLabel, branchName, outerVars, branchLocals);
        checkNoConcurrentMutation(e.right, kindLabel, branchName, outerVars, branchLocals);
        return;
      case "range":
        checkNoConcurrentMutation(e.start, kindLabel, branchName, outerVars, branchLocals);
        checkNoConcurrentMutation(e.end, kindLabel, branchName, outerVars, branchLocals);
        return;
      case "quantifier":
        checkNoConcurrentMutation(e.domain, kindLabel, branchName, outerVars, branchLocals);
        checkNoConcurrentMutation(e.body, kindLabel, branchName, outerVars, branchLocals);
        return;
      case "ternary":
        checkNoConcurrentMutation(e.cond, kindLabel, branchName, outerVars, branchLocals);
        checkNoConcurrentMutation(e.thenExpr, kindLabel, branchName, outerVars, branchLocals);
        checkNoConcurrentMutation(e.elseExpr, kindLabel, branchName, outerVars, branchLocals);
        return;
      case "list":
        for (const it of e.items) checkNoConcurrentMutation(it, kindLabel, branchName, outerVars, branchLocals);
        return;
      case "record":
      case "struct_lit":
        for (const en of e.entries) checkNoConcurrentMutation(en.value, kindLabel, branchName, outerVars, branchLocals);
        return;
      case "struct_with":
        checkNoConcurrentMutation(e.base, kindLabel, branchName, outerVars, branchLocals);
        for (const en of e.entries) checkNoConcurrentMutation(en.value, kindLabel, branchName, outerVars, branchLocals);
        return;
      case "typed_array":
        if (e.sizeExpr) checkNoConcurrentMutation(e.sizeExpr, kindLabel, branchName, outerVars, branchLocals);
        if (e.fillExpr) checkNoConcurrentMutation(e.fillExpr, kindLabel, branchName, outerVars, branchLocals);
        if (e.capExpr) checkNoConcurrentMutation(e.capExpr, kindLabel, branchName, outerVars, branchLocals);
        return;
      case "prop":
        checkNoConcurrentMutation(e.object, kindLabel, branchName, outerVars, branchLocals);
        return;
      case "index":
        checkNoConcurrentMutation(e.object, kindLabel, branchName, outerVars, branchLocals);
        checkNoConcurrentMutation(e.index, kindLabel, branchName, outerVars, branchLocals);
        return;
      case "string":
      case "shell":
        for (const p of e.parts) if (p.kind === "expr") checkNoConcurrentMutation(p.expr, kindLabel, branchName, outerVars, branchLocals);
        return;
      case "pipe":
        checkNoConcurrentMutation(e.left, kindLabel, branchName, outerVars, branchLocals);
        if (e.stage.kind === "lambda") {
          const lamLocals = new Set(branchLocals);
          for (const p of e.stage.params) lamLocals.add(p);
          checkNoConcurrentMutation(e.stage.body, kindLabel, branchName, outerVars, lamLocals);
        } else if (e.stage.kind === "verb") {
          for (const a of e.stage.args) checkNoConcurrentMutation(a, kindLabel, branchName, outerVars, branchLocals);
          for (const na of e.stage.namedArgs) checkNoConcurrentMutation(na.value, kindLabel, branchName, outerVars, branchLocals);
        } else if (e.stage.kind === "shell") {
          for (const p of e.stage.parts) if (p.kind === "expr") checkNoConcurrentMutation(p.expr, kindLabel, branchName, outerVars, branchLocals);
        }
        return;
      case "concurrent_expr":
        for (const br of e.branches) checkNoConcurrentMutation(br.expr, kindLabel, branchName, outerVars, new Set(branchLocals));
        return;
      default:
        return;
    }
  };

  // Occam-inspired compile-time disjointness proof for `parallel for i in lo..hi { ... }`.
  // Proves every iteration writes to a disjoint index of any outer buffer and mutates no outer scalars or durable state.
  const checkParallelForDisjoint = (
    stmt: Extract<Stmt, { kind: "for" }>,
    outerVars: Set<string>,
  ) => {
    if (stmt.iterable.kind !== "range") {
      diagnostics.push({
        severity: "error",
        message: `'parallel for' requires a numeric range iterable (e.g. 'parallel for ${stmt.iterVar} in 0..n')`,
        span: stmt.span,
      });
      return;
    }
    const iterVar = stmt.iterVar;
    const iterAliases = new Set<string>([iterVar]);
    const loopLocals = new Set<string>([iterVar]);
    // Track bounded inner loop vars: varName -> upperBound (when `for j in 0..K` with constant integer K > 0)
    const innerBound = new Map<string, number>();
    // Track per-buffer write affine pattern to detect conflicting shifts like `a[i] = ...; a[i + 1] = ...`
    // Pattern key:
    //   stride=1 => `s1:<shiftKey>` (all writes to same buf must share identical shiftKey)
    //   stride=K => `sK:<K>` (each write must have offset in [0, K-1])
    const bufWritePattern = new Map<string, string>();

    const exprKey = (e: Expr): string | null => {
      if (e.kind === "int") return String(e.value);
      if (e.kind === "ident") return loopLocals.has(e.name) ? null : e.name;
      if (e.kind === "unary" && e.op === "-") {
        const inner = exprKey(e.expr);
        return inner ? `(-${inner})` : null;
      }
      if (e.kind === "binary" && (e.op === "+" || e.op === "-" || e.op === "*")) {
        const lk = exprKey(e.left);
        const rk = exprKey(e.right);
        return lk && rk ? `(${lk}${e.op}${rk})` : null;
      }
      return null;
    };

    const isIterVar = (e: Expr): boolean => e.kind === "ident" && iterAliases.has(e.name);

    // Classify an index expression relative to `iterVar`.
    // Returns a disjointness pattern key if provably injective across distinct `iterVar` values, or null.
    const classifyDisjointIndex = (idx: Expr): string | null => {
      if (isIterVar(idx)) return "s1:0";
      if (idx.kind === "binary" && (idx.op === "+" || idx.op === "-")) {
        // i + C, C + i, i - C (where C is loop-invariant)
        if (isIterVar(idx.left)) {
          const rk = exprKey(idx.right);
          if (rk !== null) return `s1:${idx.op}${rk}`;
        }
        if (idx.op === "+" && isIterVar(idx.right)) {
          const lk = exprKey(idx.left);
          if (lk !== null) return `s1:+${lk}`;
        }
        // (i * K) + off or (K * i) + off where K > 0 integer constant and 0 <= off < K
        const checkTiled = (mulSide: Expr, offSide: Expr): string | null => {
          if (mulSide.kind !== "binary" || mulSide.op !== "*") return null;
          let stride: number | null = null;
          if (isIterVar(mulSide.left) && mulSide.right.kind === "int" && Number.isInteger(mulSide.right.value) && mulSide.right.value > 0) {
            stride = mulSide.right.value;
          } else if (isIterVar(mulSide.right) && mulSide.left.kind === "int" && Number.isInteger(mulSide.left.value) && mulSide.left.value > 0) {
            stride = mulSide.left.value;
          }
          if (stride === null) return null;
          if (offSide.kind === "int" && Number.isInteger(offSide.value) && offSide.value >= 0 && offSide.value < stride) {
            return `sK:${stride}`;
          }
          if (offSide.kind === "ident") {
            const bnd = innerBound.get(offSide.name);
            if (bnd !== undefined && bnd <= stride) return `sK:${stride}`;
          }
          return null;
        };
        if (idx.op === "+") {
          const t1 = checkTiled(idx.left, idx.right);
          if (t1) return t1;
          const t2 = checkTiled(idx.right, idx.left);
          if (t2) return t2;
        }
      }
      if (idx.kind === "binary" && idx.op === "*") {
        // i * K or K * i where K > 0 integer constant (offset 0)
        if (isIterVar(idx.left) && idx.right.kind === "int" && Number.isInteger(idx.right.value) && idx.right.value > 0) {
          return `sK:${idx.right.value}`;
        }
        if (isIterVar(idx.right) && idx.left.kind === "int" && Number.isInteger(idx.left.value) && idx.left.value > 0) {
          return `sK:${idx.left.value}`;
        }
      }
      return null;
    };

    const checkParExpr = (e: Expr, locals: Set<string>): void => {
      switch (e.kind) {
        case "call": {
          if (e.callee.kind === "ident") {
            const cname = e.callee.name;
            const mutReason = fnMutatesDurable.get(cname);
            if (mutReason) {
              diagnostics.push({
                severity: "error",
                message: `Data race in 'parallel for': call to '${cname}' ${mutReason}`,
                span: e.span,
              });
            }
            const decl = fnByName.get(cname);
            if (decl) {
              for (let pi = 0; pi < decl.params.length && pi < e.args.length; pi++) {
                if (decl.params[pi]?.mutable) {
                  const r = rootIdentOf(e.args[pi]!);
                  if (r && !locals.has(r) && outerVars.has(r)) {
                    diagnostics.push({
                      severity: "error",
                      message: `Data race in 'parallel for': cannot pass outer variable '${r}' to 'var' parameter '${decl.params[pi]!.name}' of '${cname}'`,
                      span: e.args[pi]!.span,
                    });
                  }
                }
              }
            }
          } else if (e.callee.kind === "prop") {
            if (MUTATING_METHODS.has(e.callee.prop)) {
              const r = rootIdentOf(e.callee.object);
              if (r && !locals.has(r) && outerVars.has(r)) {
                diagnostics.push({
                  severity: "error",
                  message: `Data race in 'parallel for': cannot call mutating method '.${e.callee.prop}(...)' on outer variable '${r}'`,
                  span: e.span,
                });
              }
            }
            checkParExpr(e.callee.object, locals);
          } else {
            checkParExpr(e.callee, locals);
          }
          for (const a of e.args) checkParExpr(a, locals);
          for (const na of e.namedArgs) checkParExpr(na.value, locals);
          return;
        }
        case "binary":
          checkParExpr(e.left, locals);
          checkParExpr(e.right, locals);
          return;
        case "unary":
          checkParExpr(e.expr, locals);
          return;
        case "ternary":
          checkParExpr(e.cond, locals);
          checkParExpr(e.thenExpr, locals);
          checkParExpr(e.elseExpr, locals);
          return;
        case "prop":
          checkParExpr(e.object, locals);
          return;
        case "index":
          checkParExpr(e.object, locals);
          if (e.index.kind === "range") {
            checkParExpr(e.index.start, locals);
            checkParExpr(e.index.end, locals);
          } else {
            checkParExpr(e.index, locals);
          }
          return;
        case "list":
        case "tuple":
          for (const it of e.items) checkParExpr(it, locals);
          return;
        case "record":
        case "struct_lit":
          for (const en of e.entries) checkParExpr(en.value, locals);
          return;
        case "struct_with":
          checkParExpr(e.base, locals);
          for (const en of e.entries) checkParExpr(en.value, locals);
          return;
        case "string":
          for (const p of e.parts) if (p.kind === "expr") checkParExpr(p.expr, locals);
          return;
        case "pipe":
          checkParExpr(e.left, locals);
          if (e.stage.kind === "verb") {
            for (const a of e.stage.args) checkParExpr(a, locals);
            for (const na of e.stage.namedArgs) checkParExpr(na.value, locals);
          }
          return;
        default:
          return;
      }
    };

    const recordDisjointWrite = (bufKey: string, idx: Expr, span: Span) => {
      const pat = classifyDisjointIndex(idx);
      if (!pat) {
        diagnostics.push({
          severity: "error",
          message: `Data race in 'parallel for': write to outer buffer '${bufKey}' is not provably disjoint by loop index '${iterVar}' (use '${iterVar}', '${iterVar} + C', or '${iterVar} * K + offset')`,
          span,
        });
        return;
      }
      const prev = bufWritePattern.get(bufKey);
      if (prev && prev !== pat) {
        diagnostics.push({
          severity: "error",
          message: `Data race in 'parallel for': conflicting write index patterns on outer buffer '${bufKey}' ('${prev}' vs '${pat}') may alias across iterations`,
          span,
        });
      } else {
        bufWritePattern.set(bufKey, pat);
      }
    };

    const walkParStmts = (ss: Stmt[], locals: Set<string>): void => {
      for (const s of ss) {
        switch (s.kind) {
          case "break":
          case "return":
          case "transition":
          case "rollback":
            diagnostics.push({
              severity: "error",
              message: `'${s.kind}' is not allowed inside 'parallel for'`,
              span: s.span,
            });
            break;
          case "var":
            checkParExpr(s.decl.init, locals);
            locals.add(s.decl.name);
            break;
          case "assign":
            checkParExpr(s.value, locals);
            if (!locals.has(s.name)) {
              if (outerVars.has(s.name)) {
                diagnostics.push({
                  severity: "error",
                  message: `Data race in 'parallel for': cannot mutate outer variable '${s.name}' (disjoint buffer writes only)`,
                  span: s.span,
                });
              } else {
                // First assignment introduces a loop-body local
                locals.add(s.name);
                if (s.op === "=" && isIterVar(s.value)) iterAliases.add(s.name);
              }
            } else if (iterAliases.has(s.name)) {
              // Mutated alias is no longer equal to iterVar
              iterAliases.delete(s.name);
            }
            break;
          case "index_assign": {
            checkParExpr(s.index, locals);
            checkParExpr(s.value, locals);
            // Handle `arr[i].field = val` parsed as `index_assign(target: index(arr, i), index: string("field"))`
            if (
              s.target.kind === "index" &&
              s.target.index.kind !== "range" &&
              s.index.kind === "string" &&
              s.index.parts.length === 1 &&
              s.index.parts[0]?.kind === "text"
            ) {
              checkParExpr(s.target.index, locals);
              const root = rootIdentOf(s.target.object);
              if (root && !locals.has(root) && outerVars.has(root)) {
                recordDisjointWrite(`${root}.${s.index.parts[0].value}`, s.target.index, s.span);
              }
              break;
            }
            const root = rootIdentOf(s.target);
            if (root && !locals.has(root) && outerVars.has(root)) {
              const bufKey =
                s.target.kind === "prop" && s.target.object.kind === "ident"
                  ? `${s.target.object.name}.${s.target.prop}`
                  : root;
              recordDisjointWrite(bufKey, s.index, s.span);
            }
            break;
          }
          case "prop_assign": {
            const anyS = s as any;
            checkParExpr(anyS.value, locals);
            // Allow SoA/AoS element field write `arr[i].field = ...` if `arr` is indexed disjointly by `iterVar`
            if (anyS.target.kind === "index") {
              checkParExpr(anyS.target.index, locals);
              const root = rootIdentOf(anyS.target.object);
              if (root && !locals.has(root) && outerVars.has(root)) {
                recordDisjointWrite(`${root}.${anyS.prop}`, anyS.target.index, s.span);
              }
            } else {
              const root = rootIdentOf(anyS.target);
              if (root && !locals.has(root) && outerVars.has(root)) {
                diagnostics.push({
                  severity: "error",
                  message: `Data race in 'parallel for': cannot mutate property '${anyS.prop}' of outer variable '${root}'`,
                  span: s.span,
                });
              }
            }
            break;
          }
          case "if":
            checkParExpr(s.cond, locals);
            walkParStmts(s.thenBranch, new Set(locals));
            walkParStmts(s.elseBranch, new Set(locals));
            break;
          case "for": {
            checkParExpr(s.iterable, locals);
            const innerLocals = new Set(locals);
            innerLocals.add(s.iterVar);
            let addedBound = false;
            if (
              s.iterable.kind === "range" &&
              !s.iterable.inclusive &&
              s.iterable.start.kind === "int" &&
              s.iterable.start.value === 0 &&
              s.iterable.end.kind === "int" &&
              Number.isInteger(s.iterable.end.value) &&
              s.iterable.end.value > 0
            ) {
              innerBound.set(s.iterVar, s.iterable.end.value);
              addedBound = true;
            }
            walkParStmts(s.body, innerLocals);
            if (addedBound) innerBound.delete(s.iterVar);
            break;
          }
          case "while": {
            const anyS = s as any;
            checkParExpr(anyS.cond, locals);
            walkParStmts(anyS.body, new Set(locals));
            break;
          }
          case "match_stmt": {
            const anyS = s as any;
            checkParExpr(anyS.subject, locals);
            for (const arm of anyS.arms) {
              if (arm.guard) checkParExpr(arm.guard, locals);
              walkParStmts(arm.body, new Set(locals));
            }
            break;
          }
          case "expr":
            checkParExpr(s.expr, locals);
            break;
          case "emit":
            diagnostics.push({
              severity: "error",
              message: `'emit' is not allowed inside 'parallel for'`,
              span: s.span,
            });
            break;
          default:
            break;
        }
      }
    };

    walkParStmts(stmt.body, loopLocals);
  };

  // Static backward liveness pass for zero-copy `emit` ownership transfer:
  // If a local non-durable variable is passed to `emit port(buf)` and never read afterward,
  // record its argument index in `stmt.moveArgIndices` so runtimes/FlowRunner transfer ownership without cloning.
  const markZeroCopyEmits = (stmts: Stmt[]): void => {
    const collectExprReads = (e: Expr, out: Set<string>): void => {
      switch (e.kind) {
        case "ident": out.add(e.name); return;
        case "binary": collectExprReads(e.left, out); collectExprReads(e.right, out); return;
        case "unary": collectExprReads(e.expr, out); return;
        case "ternary": collectExprReads(e.cond, out); collectExprReads(e.thenExpr, out); collectExprReads(e.elseExpr, out); return;
        case "prop": collectExprReads(e.object, out); return;
        case "index":
          collectExprReads(e.object, out);
          if (e.index.kind === "range") { collectExprReads(e.index.start, out); collectExprReads(e.index.end, out); }
          else collectExprReads(e.index, out);
          return;
        case "call":
          collectExprReads(e.callee, out);
          for (const a of e.args) collectExprReads(a, out);
          for (const na of e.namedArgs) collectExprReads(na.value, out);
          return;
        case "list":
        case "tuple":
          for (const it of e.items) collectExprReads(it, out);
          return;
        case "record":
        case "struct_lit":
          for (const en of e.entries) collectExprReads(en.value, out);
          return;
        case "struct_with":
          collectExprReads(e.base, out);
          for (const en of e.entries) collectExprReads(en.value, out);
          return;
        case "string":
          for (const p of e.parts) if (p.kind === "expr") collectExprReads(p.expr, out);
          return;
        case "pipe":
          collectExprReads(e.left, out);
          if (e.stage.kind === "verb") {
            for (const a of e.stage.args) collectExprReads(a, out);
            for (const na of e.stage.namedArgs) collectExprReads(na.value, out);
          } else if (e.stage.kind === "lambda") {
            collectExprReads(e.stage.body, out);
          }
          return;
        case "lambda":
          collectExprReads(e.body, out);
          return;
        case "range":
          collectExprReads(e.start, out);
          collectExprReads(e.end, out);
          return;
        case "typed_array":
          if (e.sizeExpr) collectExprReads(e.sizeExpr, out);
          if (e.fillExpr) collectExprReads(e.fillExpr, out);
          if (e.capExpr) collectExprReads(e.capExpr, out);
          return;
        default:
          return;
      }
    };

    const analyzeBlock = (ss: Stmt[], liveAfter: Set<string>): Set<string> => {
      const live = new Set(liveAfter);
      for (let i = ss.length - 1; i >= 0; i--) {
        const s = ss[i]!;
        switch (s.kind) {
          case "emit": {
            const moveIdxs: number[] = [];
            const seenInThisEmit = new Set<string>();
            for (let ai = 0; ai < s.args.length; ai++) {
              const a = s.args[ai]!;
              if (
                a.kind === "ident" &&
                !outerDurableVars.has(a.name) &&
                !live.has(a.name) &&
                !seenInThisEmit.has(a.name)
              ) {
                // Check if any OTHER argument in the same emit also reads `a.name`
                let usedInOtherArg = false;
                for (let aj = 0; aj < s.args.length; aj++) {
                  if (aj === ai) continue;
                  const r = new Set<string>();
                  collectExprReads(s.args[aj]!, r);
                  if (r.has(a.name)) { usedInOtherArg = true; break; }
                }
                if (!usedInOtherArg) {
                  moveIdxs.push(ai);
                  seenInThisEmit.add(a.name);
                }
              }
            }
            if (moveIdxs.length > 0) s.moveArgIndices = moveIdxs;
            for (const a of s.args) collectExprReads(a, live);
            break;
          }
          case "assign":
            if (s.op === "=") live.delete(s.name);
            else live.add(s.name);
            collectExprReads(s.value, live);
            break;
          case "var":
            live.delete(s.decl.name);
            collectExprReads(s.decl.init, live);
            break;
          case "index_assign":
            collectExprReads(s.target, live);
            collectExprReads(s.index, live);
            collectExprReads(s.value, live);
            break;
          case "prop_assign":
            collectExprReads((s as any).target, live);
            collectExprReads((s as any).value, live);
            break;
          case "if": {
            const lThen = analyzeBlock(s.thenBranch, live);
            const lElse = analyzeBlock(s.elseBranch, live);
            live.clear();
            for (const v of lThen) live.add(v);
            for (const v of lElse) live.add(v);
            collectExprReads(s.cond, live);
            break;
          }
          case "for": {
            // Variables read in loop body are live across iterations!
            const bodyReads = new Set<string>();
            analyzeBlock(s.body, new Set(live));
            const collectAll = (list: Stmt[]) => {
              for (const x of list) {
                if (x.kind === "expr") collectExprReads(x.expr, bodyReads);
                else if (x.kind === "assign") { collectExprReads(x.value, bodyReads); if (x.op !== "=") bodyReads.add(x.name); }
                else if (x.kind === "emit") for (const a of x.args) collectExprReads(a, bodyReads);
                else if (x.kind === "if") { collectExprReads(x.cond, bodyReads); collectAll(x.thenBranch); collectAll(x.elseBranch); }
              }
            };
            collectAll(s.body);
            const loopLive = new Set([...live, ...bodyReads]);
            const afterBody = analyzeBlock(s.body, loopLive);
            for (const v of afterBody) live.add(v);
            live.delete(s.iterVar);
            collectExprReads(s.iterable, live);
            break;
          }
          case "return":
            if (s.value) collectExprReads(s.value, live);
            break;
          case "transition":
            for (const a of s.target.args) collectExprReads(a, live);
            break;
          case "expr":
            collectExprReads(s.expr, live);
            break;
          case "assert":
            collectExprReads(s.cond, live);
            if (s.message) collectExprReads(s.message, live);
            break;
          default:
            break;
        }
      }
      return live;
    };

    analyzeBlock(stmts, new Set());
  };

  const declaredFnNames = new Set<string>([
    ...effectiveProgram.fns.map((f) => f.name),
    ...(effectiveProgram.hostFns ?? []).map((h) => h.name),
    ...(effectiveProgram.externFns ?? []).map((e) => e.name),
  ]);
  const declaredViewNames = new Set<string>(effectiveProgram.views.map((v) => v.name));
  const declaredTypeNames = new Set<string>([
    ...(effectiveProgram.structs ?? []).map((s) => s.name),
    ...(effectiveProgram.enums ?? []).map((e) => e.name),
    ...(effectiveProgram.bitsets ?? []).map((b) => b.name),
  ]);
  const KNOWN_BARE_BUILTINS = new Set([
    "int", "float", "num", "str", "bool", "len", "keys", "values", "entries", "type_of",
    "in", "inState", "in_state", "bytes", "Cursor", "bitset", "map", "lru", "range",
    "ok", "fail", "min", "max", "abs", "floor", "ceil", "round", "log",
    "assert", "sum", "any", "all",
    "i8", "u8", "i16", "u16", "i32", "u32", "i64", "u64", "isize", "usize", "f32", "f64",
  ]);
  const PIPE_CALLABLE_VERBS = new Set(["map", "where", "find", "count", "takeWhile", "unique", "uniq", "par", "parallel"]);
  const PIPE_BUILTIN_FNS = new Set(["int", "float", "num", "str", "bool", "len", "keys", "values", "type_of"]);
  const PIPE_NS_CALLABLES = new Set([
    ...KNOWN_CAPABILITIES,
    "json",
    "data",
    "math",
    "path",
    "ip",
    "crypto",
    "bytes",
    "re",
  ]);

  const baseShadowedVars = new Set<string>([
    ...effectiveProgram.inputs.map((i) => i.name),
    ...effectiveProgram.vars.map((v) => v.name),
  ]);
  let activeLocals = new Set<string>(baseShadowedVars);
  const withLocalScope = (names: string[], run: () => void) => {
    const prev = activeLocals;
    activeLocals = new Set<string>(prev);
    for (const n of names) activeLocals.add(n);
    try {
      run();
    } finally {
      activeLocals = prev;
    }
  };

  const checkExpr = (expr: Expr, fromState = ""): void => {
    switch (expr.kind) {
      case "cstr":
        requireCap("sys.ffi", expr.span, "cstr");
        break;
      case "string":
        for (const p of expr.parts) if (p.kind === "expr") checkExpr(p.expr, fromState);
        return;
      case "list":
        for (const it of expr.items) checkExpr(it, fromState);
        return;
      case "spread":
        checkExpr(expr.expr, fromState);
        return;
      case "record":
        for (const e of expr.entries) checkExpr(e.value, fromState);
        return;
      case "struct_lit":
        for (const e of expr.entries) checkExpr(e.value, fromState);
        return;
      case "struct_with":
        checkExpr(expr.base, fromState);
        for (const e of expr.entries) checkExpr(e.value, fromState);
        return;
      case "typed_array":
        if (expr.sizeExpr) checkExpr(expr.sizeExpr, fromState);
        if (expr.fillExpr) checkExpr(expr.fillExpr, fromState);
        if (expr.capExpr) checkExpr(expr.capExpr, fromState);
        return;
      case "prop":
        checkExpr(expr.object, fromState);
        return;
      case "index":
        checkExpr(expr.object, fromState);
        checkExpr(expr.index, fromState);
        return;
      case "call": {
        // Normalize unambiguous JS/TS/Python reflex aliases so all 3 engines work identically without retry turns!
        if (expr.callee.kind === "ident" && expr.callee.name === "type" && !activeLocals.has("type") && !declaredFnNames.has("type") && !declaredViewNames.has("type")) {
          expr.callee.name = "type_of";
        }
        if (expr.callee.kind === "ident") {
          const cn = expr.callee.name;
          if (
            !declaredFnNames.has(cn) &&
            !declaredViewNames.has(cn) &&
            !declaredTypeNames.has(cn) &&
            !KNOWN_BARE_BUILTINS.has(cn) &&
            !ALL_SIMD_TYPES.has(cn) &&
            !activeLocals.has(cn)
          ) {
            diagnostics.push({
              severity: "warning",
              message: `Unknown function call '${cn}(...)' (not a declared fn, view, struct, or builtin; compiles to null in native mode)`,
              span: expr.callee.span,
            });
          }
        }
        if (expr.callee.kind === "prop") {
          const METHOD_ALIASES: Record<string, string> = {
            startsWith: "starts",
            endsWith: "ends",
            includes: "has",
            contains: "has",
            toLowerCase: "lower",
            toUpperCase: "upper",
            substring: "slice",
          };
          if (expr.callee.object.kind === "ident" && expr.callee.object.name === "json" && !activeLocals.has("json")) {
            if (expr.callee.prop === "parse") expr.callee.prop = "decode";
            else if (expr.callee.prop === "stringify") expr.callee.prop = "encode";
          } else if (Object.hasOwn(METHOD_ALIASES, expr.callee.prop)) {
            expr.callee.prop = METHOD_ALIASES[expr.callee.prop]!;
          }
        }
        const dotted = extractDottedPath(expr.callee);
        if (dotted && dotted.length >= 2) {
          const ns = dotted[0];
          const op = dotted.join(".");
          if (ns === "sys" && !activeLocals.has("sys")) {
            const sysCap = `sys.${dotted[1]}`;
            if (KNOWN_CAPABILITIES.has(sysCap)) requireCap(sysCap, expr.span, op);
          } else if ((ns === "Mutex" || ns === "Cond" || ns === "Thread") && !activeLocals.has(ns) && !declaredTypeNames.has(ns)) {
            requireCap("sys.thread", expr.span, op);
          } else if (KNOWN_CAPABILITIES.has(ns) && !activeLocals.has(ns)) {
            requireCap(ns, expr.span, op);
          }
          if (op === "path.join" && !activeLocals.has("path") && expr.args.length >= 3 && expr.namedArgs.length === 0) {
            // Fold variadic `path.join(a, b, c, ...)` left into nested 2-arg joins for full 3-engine parity!
            let acc: Expr = {
              kind: "call",
              callee: expr.callee,
              args: [expr.args[0], expr.args[1]],
              namedArgs: [],
              span: expr.span,
            };
            for (let idx = 2; idx < expr.args.length - 1; idx++) {
              acc = {
                kind: "call",
                callee: expr.callee,
                args: [acc, expr.args[idx]],
                namedArgs: [],
                span: expr.span,
              };
            }
            expr.args = [acc, expr.args[expr.args.length - 1]];
          }
          if (ns === "flags" && !activeLocals.has(ns) && expr.args[0]?.kind === "string" && expr.args[0].parts[0]?.kind === "text") {
            usedFlags.push({ key: expr.args[0].parts[0].value, span: expr.span });
          }
        }
        checkExpr(expr.callee, fromState);
        for (const a of expr.args) checkExpr(a, fromState);
        for (const na of expr.namedArgs) checkExpr(na.value, fromState);
        return;
      }
      case "shell":
        requireCap("sh", expr.span, "sh.exec");
        for (const p of expr.parts) if (p.kind === "expr") checkExpr(p.expr, fromState);
        return;
      case "cd":
        checkExpr(expr.dir, fromState);
        for (const s of expr.body) checkStmt(fromState, s);
        return;
      case "transact":
      case "try_block":
        for (const s of expr.body) checkStmt(fromState, s);
        return;
      case "within":
        for (const b of expr.budget) checkExpr(b.value, fromState);
        for (const s of expr.body) checkStmt(fromState, s);
        return;
      case "with_ctx":
        for (const ctxRef of expr.contexts) {
          const resolved = policyTable.resolveRef(ctxRef);
          for (const entry of resolved) {
            for (const arg of Object.values(entry.args)) checkExpr(arg.value, fromState);
          }
        }
        for (const s of expr.body) checkStmt(fromState, s);
        return;
      case "concurrent_expr": {
        if (expr.underContexts) {
          for (const ctxRef of expr.underContexts) {
            const resolved = policyTable.resolveRef(ctxRef);
            for (const entry of resolved) {
              for (const arg of Object.values(entry.args)) checkExpr(arg.value, fromState);
            }
          }
        }
        const outerVars = new Set<string>([...outerDurableVars, ...activeLocals]);
        for (const br of expr.branches) {
          withLocalScope([], () => {
            checkExpr(br.expr, fromState);
          });
          checkNoConcurrentMutation(br.expr, expr.mode, br.name, outerVars);
        }
        return;
      }
      case "try_propagate":
      case "try":
        if (
          expr.expr.kind === "call" &&
          ((expr.expr.callee.kind === "prop" &&
            expr.expr.callee.object.kind === "ident" &&
            expr.expr.callee.object.name === "json" &&
            (expr.expr.callee.prop === "decode" || expr.expr.callee.prop === "parse")) ||
            (expr.expr.callee.kind === "ident" && expr.expr.callee.name === "__std_json__decode"))
        ) {
          diagnostics.push({
            severity: "warning",
            message: "'json.decode(...)' returns the decoded value directly (or null on error), not a Result; remove 'try' and check 'val is record' / 'val != null'",
            span: expr.span,
          });
        }
        checkExpr(expr.expr, fromState);
        return;
      case "unary":
        checkExpr(expr.expr, fromState);
        return;
      case "binary":
        checkExpr(expr.left, fromState);
        checkExpr(expr.right, fromState);
        return;
      case "range":
        checkExpr(expr.start, fromState);
        checkExpr(expr.end, fromState);
        return;
      case "quantifier":
        checkExpr(expr.domain, fromState);
        checkExpr(expr.body, fromState);
        return;
      case "match": {
        const warnDeprecatedPipe = (p: MatchPattern): void => {
          if (p.kind === "or") {
            if (p.deprecatedPipe) {
              diagnostics.push({
                severity: "warning",
                message: "Deprecated '|' in match pattern: use ',' to separate match patterns (e.g. '200, 201 => ...') so '|' stays reserved for Verin pipelines (run 'verin fmt' to migrate).",
                span: p.span,
              });
            }
            for (const sub of p.patterns) warnDeprecatedPipe(sub);
          } else if (p.kind === "record") {
            for (const f of p.fields) warnDeprecatedPipe(f.pattern);
          } else if (p.kind === "list") {
            for (const it of p.items) warnDeprecatedPipe(it);
          } else if (p.kind === "enum_variant" && p.args) {
            for (const a of p.args) warnDeprecatedPipe(a);
          }
        };
        const tKind = getTargetMatchKind(expr.subject);
        if (tKind) {
          if (!expr.arms.some((a) => matchArmHasWildcard(a.pattern))) {
            diagnostics.push({
              severity: "error",
              message: `Compile-time 'match ${tKind === "target" ? "target" : `target.${tKind}`}' requires a portable fallback '_' arm`,
              span: expr.span,
            });
          }
          for (const arm of expr.arms) {
            warnDeprecatedPipe(arm.pattern);
            if (arm.guard) checkExpr(arm.guard, fromState);
            for (const s of arm.body) checkStmt(fromState, s);
          }
          return;
        }
        checkExpr(expr.subject, fromState);
        for (const arm of expr.arms) {
          warnDeprecatedPipe(arm.pattern);
          if (arm.guard) checkExpr(arm.guard, fromState);
          for (const s of arm.body) checkStmt(fromState, s);
        }
        return;
      }
      case "inline_wasm": {
        const { errors } = parseAndValidateWat(expr.rawWat, expr.unsafe);
        for (const err of errors) {
          diagnostics.push({ severity: "error", message: err.message, span: expr.span });
        }
        if (expr.unsafe) {
          requireCap("unsafe.wasm", expr.span);
        }
        return;
      }
      case "ternary":
        checkExpr(expr.cond, fromState);
        checkExpr(expr.thenExpr, fromState);
        checkExpr(expr.elseExpr, fromState);
        return;
      case "lambda":
        checkExpr(expr.body, fromState);
        return;
      case "pipe":
        checkExpr(expr.left, fromState);
        if (expr.stage.underContexts) {
          for (const ctxRef of expr.stage.underContexts) {
            const resolved = policyTable.resolveRef(ctxRef);
            for (const entry of resolved) {
              for (const arg of Object.values(entry.args)) checkExpr(arg.value, fromState);
            }
          }
        }
        if (expr.stage.kind === "shell") {
          requireCap("sh", expr.span, "sh.exec");
          for (const p of expr.stage.parts) if (p.kind === "expr") checkExpr(p.expr, fromState);
        } else if (expr.stage.kind === "verb") {
          // Normalize unambiguous pipe verb aliases (filter->where, limit->take, offset->drop, distinct->unique)
          const PIPE_ALIASES: Record<string, string> = {
            filter: "where",
            limit: "take",
            offset: "drop",
            distinct: "unique",
          };
          if (Object.hasOwn(PIPE_ALIASES, expr.stage.name)) {
            expr.stage.name = PIPE_ALIASES[expr.stage.name]!;
          }
          // Desugar variadic `| sort(k1, k2, ...)` into tuple-key `| sort([k1, k2, ...])`
          if (expr.stage.name === "sort" && expr.stage.args.length >= 2) {
            expr.stage.args = [{ kind: "list", items: expr.stage.args, span: expr.stage.args[0].span }];
          }
          // Allow `.field` symmetry on variadic `select` and `omit` (`| omit(.secret, "raw")`)
          if (expr.stage.name === "select" || expr.stage.name === "omit") {
            expr.stage.args = expr.stage.args.map((a) =>
              a.kind === "subject_prop"
                ? { kind: "string", parts: [{ kind: "text", value: a.prop }], span: a.span }
                : a,
            );
          }
          // Desugar bare function references in higher-order pipe verbs (`| map(summarize)`, `| map(fs.read)`, `| map(int)`)
          // into explicit calls on the current pipe item (`| map(summarize(.))`) so all 3 backends work identically!
          if (PIPE_CALLABLE_VERBS.has(expr.stage.name) && expr.stage.args.length === 1 && expr.stage.namedArgs.length === 0) {
            const a0 = expr.stage.args[0];
            if (
              a0.kind === "ident" &&
              !activeLocals.has(a0.name) &&
              (declaredFnNames.has(a0.name) || PIPE_BUILTIN_FNS.has(a0.name))
            ) {
              expr.stage.args[0] = {
                kind: "call",
                callee: a0,
                args: [{ kind: "subject", span: a0.span }],
                namedArgs: [],
                span: a0.span,
              };
            } else if (
              a0.kind === "prop" &&
              a0.object.kind === "ident" &&
              !activeLocals.has(a0.object.name) &&
              PIPE_NS_CALLABLES.has(a0.object.name)
            ) {
              expr.stage.args[0] = {
                kind: "call",
                callee: a0,
                args: [{ kind: "subject", span: a0.span }],
                namedArgs: [],
                span: a0.span,
              };
            }
          }
          const dotIdx = expr.stage.name.indexOf(".");
          if (dotIdx > 0) {
            const ns = expr.stage.name.slice(0, dotIdx);
            if (KNOWN_CAPABILITIES.has(ns)) requireCap(ns, expr.span, expr.stage.name);
          }
          const parOuterVars =
            expr.stage.name === "par" || expr.stage.name === "parallel"
              ? new Set<string>([...outerDurableVars, ...activeLocals])
              : null;
          for (const a of expr.stage.args) {
            if (parOuterVars) {
              withLocalScope([], () => {
                checkExpr(a, fromState);
              });
              checkNoConcurrentMutation(a, expr.stage.name, "item", parOuterVars);
            } else {
              checkExpr(a, fromState);
            }
          }
          for (const na of expr.stage.namedArgs) checkExpr(na.value, fromState);
        } else {
          checkExpr(expr.stage.body, fromState);
        }
        return;
      default:
        return;
    }
  };

  let stateHasTransitionOrReturn = false;
  const checkStmt = (fromState: string, stmt: Stmt): void => {
    switch (stmt.kind) {
      case "assign":
        checkExpr(stmt.value, fromState);
        activeLocals.add(stmt.name);
        return;
      case "index_assign":
        checkExpr(stmt.target, fromState);
        checkExpr(stmt.index, fromState);
        checkExpr(stmt.value, fromState);
        return;
      case "var":
        checkExpr(stmt.decl.init, fromState);
        activeLocals.add(stmt.decl.name);
        return;
      case "transition":
        stateHasTransitionOrReturn = true;
        checkTransition(fromState, stmt.target);
        return;
      case "repeat":
        diagnostics.push({
          severity: "error",
          message: "'repeat' can only be used inside a declared 'state'",
          span: stmt.span,
        });
        return;
      case "emit":
        for (const a of stmt.args) checkExpr(a, fromState);
        return;
      case "postpone":
      case "commit":
        return;
      case "rollback":
        if (stmt.reason) checkExpr(stmt.reason, fromState);
        return;
      case "defer":
        for (const s of stmt.body) checkStmt(fromState, s);
        return;
      case "struct_inv_check":
        checkExpr(stmt.cond, fromState);
        return;
      case "return":
        stateHasTransitionOrReturn = true;
        if (stmt.value) checkExpr(stmt.value, fromState);
        return;
      case "if":
        checkExpr(stmt.cond, fromState);
        for (const s of stmt.thenBranch) checkStmt(fromState, s);
        for (const s of stmt.elseBranch) checkStmt(fromState, s);
        return;
      case "for":
        checkExpr(stmt.iterable, fromState);
        if (stmt.isParallel) {
          checkParallelForDisjoint(stmt, new Set([...activeLocals, ...outerDurableVars]));
        }
        withLocalScope([stmt.iterVar], () => {
          for (const s of stmt.body) checkStmt(fromState, s);
        });
        return;
      case "expr":
        if (stmt.expr.kind === "ident" && stmt.expr.name === "let" && !activeLocals.has("let")) {
          diagnostics.push({
            severity: "warning",
            message: "Verin does not use 'let' for local bindings; assign directly (e.g. 'x = ...')",
            span: stmt.span,
          });
        }
        checkExpr(stmt.expr, fromState);
        return;
    }
  };

  for (const inp of effectiveProgram.inputs) {
    symbols.defs.push({
      name: inp.name,
      kind: "input",
      detail: `input ${inp.name}${inp.typeName ? `: ${inp.typeName}` : ""}`,
      span: inp.span,
    });
    if (inp.defaultExpr) checkExpr(inp.defaultExpr);
  }
  for (const v of effectiveProgram.vars) {
    symbols.defs.push({
      name: v.name,
      kind: "var",
      detail: `${v.sealed ? "sealed " : v.transient ? "transient " : ""}var ${v.name}`,
      span: v.span,
    });
    checkExpr(v.init);
  }
  for (const sec of effectiveProgram.secrets) {
    symbols.defs.push({ name: sec.name, kind: "secret", detail: `secret ${sec.name}`, span: sec.span });
    checkExpr(sec.init);
  }
  for (const inv of effectiveProgram.invariants) checkExpr(inv);
  for (const ev of effectiveProgram.eventuallyProps) checkExpr(ev);
  for (const ens of effectiveProgram.ensures) checkExpr(ens);

  const acceptNames = effectiveProgram.accepts.map((a) => a.name);

  const purity = analyzeFnPurity(effectiveProgram);
  const hostFnNames = new Set((effectiveProgram.hostFns ?? []).map((h) => h.name));

  const isStatelessLib = effectiveProgram.states.length === 0;
  const durableNonTransientVars = new Set(
    effectiveProgram.vars.filter((v) => !v.transient).map((v) => v.name),
  );
  const fnDeclMap = new Map(effectiveProgram.fns.map((f) => [f.name, f]));
  const findDurableMutationInStmts = (stmts: Stmt[], locals: Set<string>, visitedFns: Set<string>): string | null => {
    const checkExprCall = (e: Expr | undefined): string | null => {
      if (!e) return null;
      if (e.kind === "call") {
        if (e.callee.kind === "ident") {
          const targetFn = fnDeclMap.get(e.callee.name);
          if (targetFn && !visitedFns.has(targetFn.name)) {
            visitedFns.add(targetFn.name);
            const sub = findDurableMutationInStmts(targetFn.body, new Set(targetFn.params.map((p) => p.name)), visitedFns);
            if (sub) return sub;
          }
        } else if (e.callee.kind === "prop") {
          const m = e.callee.prop;
          const mutMethods = new Set(["push", "pop", "set", "del", "delete", "clear", "resize", "align", "fill", "swap", "extend", "append", "consume"]);
          let root: Expr = e.callee.object;
          let isMut = mutMethods.has(m);
          if (root.kind === "prop" && (root.prop === "push" || root.prop === "write" || root.prop === "heap" || root.prop === "bit")) {
            isMut = true;
            root = root.object;
          }
          if (isMut && root.kind === "ident" && !locals.has(root.name) && durableNonTransientVars.has(root.name)) {
            return root.name;
          }
        }
        for (const a of e.args) { const r = checkExprCall(a); if (r) return r; }
        for (const na of e.namedArgs) { const r = checkExprCall(na.value); if (r) return r; }
      }
      if (e.kind === "binary") return checkExprCall(e.left) ?? checkExprCall(e.right);
      if (e.kind === "unary" || e.kind === "try" || e.kind === "try_propagate") return checkExprCall(e.expr);
      if (e.kind === "ternary") return checkExprCall(e.cond) ?? checkExprCall(e.thenExpr) ?? checkExprCall(e.elseExpr);
      if (e.kind === "match") {
        for (const a of e.arms) { const r = findDurableMutationInStmts(a.body, new Set(locals), visitedFns); if (r) return r; }
      }
      return null;
    };
    for (const s of stmts) {
      if (s.kind === "assign") {
        if (!locals.has(s.name) && durableNonTransientVars.has(s.name)) return s.name;
        locals.add(s.name);
        const r = checkExprCall(s.value); if (r) return r;
      } else if (s.kind === "index_assign" || s.kind === "prop_assign") {
        let cur: Expr = s.target;
        while (cur.kind === "prop" || cur.kind === "index") cur = cur.object;
        if (cur.kind === "ident" && !locals.has(cur.name) && durableNonTransientVars.has(cur.name)) return cur.name;
        const r = checkExprCall(s.value); if (r) return r;
      } else if (s.kind === "if") {
        const r = checkExprCall(s.cond) ?? findDurableMutationInStmts(s.thenBranch, new Set(locals), visitedFns) ?? findDurableMutationInStmts(s.elseBranch, new Set(locals), visitedFns);
        if (r) return r;
      } else if (s.kind === "for" || s.kind === "while") {
        const nextLocals = new Set(locals);
        if (s.kind === "for") nextLocals.add(s.iterVar);
        const r = findDurableMutationInStmts(s.body, nextLocals, visitedFns);
        if (r) return r;
      } else if (s.kind === "return") {
        const r = checkExprCall(s.value); if (r) return r;
      } else if (s.kind === "expr") {
        const r = checkExprCall(s.expr); if (r) return r;
      }
    }
    return null;
  };

  for (const fn of effectiveProgram.fns) {
    const isIsolatedFn = fn.name.startsWith("__std_") || (Boolean(fn.unitOwner) && fn.unitOwner !== rootUnitOwner);
    // Stateless `unit` libraries auto-export public interface fns directly (#46)
    if (
      isStatelessLib &&
      effectiveProgram.hasUnitInterface &&
      fn.isUnitInterface &&
      !isIsolatedFn &&
      !fn.methodOf &&
      !fn.typeParams?.length &&
      !fn.name.includes(".")
    ) {
      fn.isExported = true;
    }
    symbols.defs.push({
      name: fn.name,
      kind: "fn",
      detail: `${fn.isExported ? "export " : ""}${fn.isPure ? "pure " : ""}fn ${fn.name}(${fn.params.map((p) => (p.typeName ? `${p.name}: ${p.typeName}` : p.name)).join(", ")})${fn.returnType ? ` -> ${fn.returnType}` : ""}`,
      span: fn.span,
    });
    if (fn.isExported && !isStatelessLib && !isIsolatedFn) {
      const mutVar = findDurableMutationInStmts(fn.body, new Set(fn.params.map((p) => p.name)), new Set([fn.name]));
      if (mutVar) {
        diagnostics.push({
          severity: "error",
          message: `export fn '${fn.name}' cannot mutate durable 'var ${mutVar}' in a statechart (mark '${mutVar}' as 'transient var' or use a state transition)`,
          span: fn.span,
        });
      }
    }
    if (fn.isPure && purity.impurityReasons.has(fn.name)) {
      diagnostics.push({
        severity: "error",
        message: `pure fn '${fn.name}' is not pure: ${purity.impurityReasons.get(fn.name)}`,
        span: fn.span,
      });
    }
    withLocalScope(fn.params.map((p) => p.name), () => {
      for (const s of fn.body) checkStmt("", s);
      markZeroCopyEmits(fn.body);
    });
  }

  for (const hf of effectiveProgram.hostFns ?? []) {
    symbols.defs.push({
      name: hf.name,
      kind: "fn",
      detail: `host fn ${hf.name}(${hf.params.map((p) => (p.typeName ? `${p.name}: ${p.typeName}` : p.name)).join(", ")})${hf.returnType ? `: ${hf.returnType}` : ""}`,
      span: hf.span,
    });
    withLocalScope(["result", ...hf.params.map((p) => p.name)], () => {
      for (const ens of hf.ensures) {
        checkExpr(ens);
        const imp = findImpureInExpr(ens, purity, hostFnNames);
        if (imp) {
          diagnostics.push({
            severity: "error",
            message: `Postcondition 'ensures' on host fn '${hf.name}' must be pure: ${imp}`,
            span: ens.span,
          });
        }
      }
    });
  }

  for (const inv of effectiveProgram.invariants) {
    const imp = findImpureInExpr(inv, purity, hostFnNames);
    if (imp) {
      diagnostics.push({
        severity: "error",
        message: `Invariant must be pure: ${imp}`,
        span: inv.span,
      });
    }
  }
  for (const ens of effectiveProgram.ensures) {
    const imp = findImpureInExpr(ens, purity, hostFnNames);
    if (imp) {
      diagnostics.push({
        severity: "error",
        message: `Ensure must be pure: ${imp}`,
        span: ens.span,
      });
    }
  }

  for (const mig of effectiveProgram.migrations) {
    for (const s of mig.body) checkStmt("", s);
  }

  for (const st of states) {
    stateHasTransitionOrReturn = false;
    for (const v of st.vars) checkExpr(v.init);
    for (const s of st.entry) checkStmt(st.name, s);
    markZeroCopyEmits(st.entry);
    for (const s of st.body) checkStmt(st.name, s);
    markZeroCopyEmits(st.body);
    for (const s of st.exit) checkStmt(st.name, s);
    markZeroCopyEmits(st.exit);

    const handledEvents = new Set<string>();
    for (const h of st.onHandlers) {
      ensureEvent(h.event);
      handledEvents.add(h.event);
      withLocalScope(h.params, () => {
        if (h.guard) checkExpr(h.guard);
        for (const s of h.action) checkStmt(st.name, s);
        markZeroCopyEmits(h.action);
        if (h.target) {
          stateHasTransitionOrReturn = true;
          checkTransition(st.name, h.target);
        }
      });
    }

    st.timers.forEach((tm, idx) => {
      ensureEvent(`__timer_${st.name}_${idx}__`);
      if (tm.guard) checkExpr(tm.guard);
      for (const s of tm.action) checkStmt(st.name, s);
      markZeroCopyEmits(tm.action);
      if (tm.target) {
        stateHasTransitionOrReturn = true;
        checkTransition(st.name, tm.target);
      }
    });

    // Protocol exhaustiveness check when `accept` events are declared
    if (acceptNames.length > 0 && !st.isFinal && !handledEvents.has("*") && st.onHandlers.length > 0) {
      for (const reqEv of acceptNames) {
        if (!handledEvents.has(reqEv)) {
          diagnostics.push({
            severity: "error",
            message: `Non-exhaustive protocol state '${st.name}': missing handler for accepted event '${reqEv}' (add 'on ${reqEv}' or 'on _')`,
            span: st.span,
          });
        }
      }
    }

    if (
      effectiveProgram.states.length > 0 &&
      !st.isFinal &&
      !stateHasTransitionOrReturn &&
      st.onHandlers.length === 0 &&
      st.timers.length === 0
    ) {
      diagnostics.push({
        severity: "error",
        message: `Trap state '${st.name}': non-final state has no transitions, 'on' handlers, timers, or 'return'`,
        span: st.span,
      });
    }
  }

  if (effectiveProgram.states.length > 0 && stateByName.has(initialState)) {
    const reachable = new Set<string>();
    const queue = [initialState];
    while (queue.length > 0) {
      const cur = queue.shift()!;
      if (reachable.has(cur)) continue;
      reachable.add(cur);
      for (const next of edges.get(cur) ?? []) {
        if (!reachable.has(next)) queue.push(next);
      }
    }
    for (const st of states) {
      if (!reachable.has(st.name)) {
        diagnostics.push({ severity: "warning", message: `Unreachable state '${st.name}'`, span: st.span });
      }
    }
  }

  // Validate `view` declarations (read-only derived properties: no transitions or root var mutations)
  const rootVarNames = new Set(effectiveProgram.vars.map((v) => v.name));
  const MUTATING_VIEW_METHODS = new Set(["set", "del", "evict", "clear", "push", "pop", "swap", "fill", "extend", "append", "copy"]);
  const checkExprViewPurity = (viewName: string, e: Expr) => {
    const imp = findImpureInExpr(e, purity, hostFnNames, undefined, { allowReadOnlyEnvCaps: true });
    if (imp) {
      diagnostics.push({
        severity: "error",
        message: `View '${viewName}' must be pure: ${imp}`,
        span: e.span,
      });
      return;
    }
    if (e.kind === "call" && e.callee.kind === "prop") {
      const m = e.callee.prop;
      if (e.callee.object.kind === "ident" && rootVarNames.has(e.callee.object.name) && MUTATING_VIEW_METHODS.has(m)) {
        diagnostics.push({
          severity: "error",
          message: `View '${viewName}' must be read-only and cannot mutate var '${e.callee.object.name}' via '.${m}()'`,
          span: e.span,
        });
      } else if (
        e.callee.object.kind === "prop" &&
        e.callee.object.object.kind === "ident" &&
        rootVarNames.has(e.callee.object.object.name) &&
        e.callee.object.prop === "heap" &&
        (m === "push" || m === "pop")
      ) {
        diagnostics.push({
          severity: "error",
          message: `View '${viewName}' must be read-only and cannot mutate var '${e.callee.object.object.name}' via '.heap.${m}()'`,
          span: e.span,
        });
      }
      for (const a of e.args) checkExprViewPurity(viewName, a);
    } else if (e.kind === "call" && e.callee.kind === "ident") {
      const fnName = e.callee.name;
      if (e.args.length >= 1 && e.args[0]!.kind === "ident" && rootVarNames.has(e.args[0]!.name)) {
        if (fnName === "__std_collections__heapPush" || fnName === "__std_collections__heapPop") {
          const m = fnName === "__std_collections__heapPush" ? "push" : "pop";
          diagnostics.push({
            severity: "error",
            message: `View '${viewName}' must be read-only and cannot mutate var '${e.args[0]!.name}' via '.heap.${m}()'`,
            span: e.span,
          });
        } else if (fnName === "__std_bytes__copy" || fnName === "__std_bytes__pushUleb128" || fnName === "__std_bytes__pushZigzag" || fnName === "__std_str__pushHex") {
          const m = fnName === "__std_bytes__copy" ? "copy" : fnName === "__std_bytes__pushUleb128" ? "push.uleb128" : fnName === "__std_bytes__pushZigzag" ? "push.zigzag" : "push.hex";
          diagnostics.push({
            severity: "error",
            message: `View '${viewName}' must be read-only and cannot mutate var '${e.args[0]!.name}' via '.${m}()'`,
            span: e.span,
          });
        }
      }
      for (const a of e.args) checkExprViewPurity(viewName, a);
    } else if (e.kind === "binary") {
      checkExprViewPurity(viewName, e.left); checkExprViewPurity(viewName, e.right);
    } else if (e.kind === "unary" || e.kind === "try" || e.kind === "try_propagate") {
      checkExprViewPurity(viewName, e.expr);
    } else if (e.kind === "ternary") {
      checkExprViewPurity(viewName, e.cond); checkExprViewPurity(viewName, e.thenExpr); checkExprViewPurity(viewName, e.elseExpr);
    }
  };
  const checkViewPurity = (viewName: string, stmts: Stmt[]) => {
    for (const s of stmts) {
      if (s.kind === "transition") {
        diagnostics.push({
          severity: "error",
          message: `View '${viewName}' must be read-only and cannot contain state transitions`,
          span: s.span,
        });
      } else if (s.kind === "assign" && rootVarNames.has(s.name)) {
        diagnostics.push({
          severity: "error",
          message: `View '${viewName}' must be read-only and cannot mutate var '${s.name}'`,
          span: s.span,
        });
      } else if (s.kind === "index_assign" && s.target.kind === "ident" && rootVarNames.has(s.target.name)) {
        diagnostics.push({
          severity: "error",
          message: `View '${viewName}' must be read-only and cannot mutate var '${s.target.name}'`,
          span: s.span,
        });
      } else if (s.kind === "expr") {
        checkExprViewPurity(viewName, s.expr);
      } else if (s.kind === "assign") {
        checkExprViewPurity(viewName, s.value);
      } else if (s.kind === "return" && s.value) {
        checkExprViewPurity(viewName, s.value);
      } else if (s.kind === "if") {
        checkExprViewPurity(viewName, s.cond);
        checkViewPurity(viewName, s.thenBranch);
        checkViewPurity(viewName, s.elseBranch);
      } else if (s.kind === "for") {
        checkViewPurity(viewName, s.body);
      }
    }
  };
  for (const vw of effectiveProgram.views ?? []) {
    const paramSig =
      vw.params.length > 0
        ? `(${vw.params.map((p) => `${p.name}${p.typeName ? `: ${p.typeName}` : ""}`).join(", ")})`
        : "";
    symbols.defs.push({
      name: vw.name,
      kind: "view",
      detail: `view ${vw.name}${paramSig}${vw.typeName ? `: ${vw.typeName}` : ""}`,
      span: vw.span,
    });
    if (!vw.name.startsWith("__verin_bench_")) {
      checkViewPurity(vw.name, vw.body);
    }
    withLocalScope(vw.params.map((p) => p.name), () => {
      for (const p of vw.params) {
        if (p.defaultExpr) checkExpr(p.defaultExpr, initialState);
      }
      for (const st of vw.body) checkStmt(initialState, st);
    });
  }

  // Gradual static type checking (catches type mismatches on annotated inputs/vars/fns/views and operators)
  typecheckProgram(effectiveProgram, diagnostics);
  validateSimdProgram(effectiveProgram, diagnostics);

  const manifest: CapabilityManifest = {
    version: effectiveProgram.version ?? "0.1.0",
    capabilities: Array.from(new Set([...declaredCaps, ...usedCaps])).sort(),
    writes: hasWrites,
    inputs: effectiveProgram.inputs.map((i) => ({
      name: i.name,
      hasDefault: i.defaultExpr !== undefined,
      ...(i.typeName ? { typeName: i.typeName } : {}),
    })),
    vars: effectiveProgram.vars.map((v) => {
      let typeName = v.typeName;
      if (!typeName) {
        if (v.init.kind === "int") typeName = "int";
        else if (v.init.kind === "float") typeName = "float";
        else if (v.init.kind === "bool") typeName = "bool";
        else if (v.init.kind === "string" || v.init.kind === "raw") typeName = "str";
        else if (v.init.kind === "struct_lit") typeName = v.init.structName;
      }
      return {
        name: v.name,
        sealed: v.sealed,
        ...(v.transient ? { transient: true } : {}),
        ...(typeName ? { typeName } : {}),
      };
    }),
    ...((effectiveProgram.bitsets?.length ?? 0) > 0
      ? {
          bitsets: effectiveProgram.bitsets!.map((b) => ({
            name: b.name,
            ...(b.backingType ? { backingType: b.backingType } : {}),
            allMask: b.allMask,
            flags: b.flags.map((f) => ({ name: f.name, bit: f.bit, mask: f.mask })),
          })),
        }
      : {}),
    views: (effectiveProgram.views ?? []).map((v) => ({
      name: v.name,
      typeName: v.typeName,
      params: v.params.map((p) => p.name),
      paramTypes: v.params.map((p) => ({
        name: p.name,
        typeName: p.typeName,
        hasDefault: p.defaultExpr !== undefined,
      })),
    })),
    ...((effectiveProgram.hostFns?.length ?? 0) > 0
      ? {
          hostFns: effectiveProgram.hostFns!.map((hf) => {
            const bounds: { min?: number; max?: number } = {};
            const extractBounds = (e: Expr): void => {
              if (e.kind === "binary" && e.op === "&&") {
                extractBounds(e.left);
                extractBounds(e.right);
                return;
              }
              if (e.kind === "binary") {
                const asSignedInt = (x: Expr): number | null => {
                  if (x.kind === "int" || x.kind === "float") return x.value;
                  if (x.kind === "unary" && x.op === "-" && (x.expr.kind === "int" || x.expr.kind === "float")) return -x.expr.value;
                  return null;
                };
                if (e.left.kind === "ident" && e.left.name === "result") {
                  const rv = asSignedInt(e.right);
                  if (rv !== null) {
                    if (e.op === ">=") bounds.min = bounds.min === undefined ? rv : Math.max(bounds.min, rv);
                    else if (e.op === ">") bounds.min = bounds.min === undefined ? rv + 1 : Math.max(bounds.min, rv + 1);
                    else if (e.op === "<=") bounds.max = bounds.max === undefined ? rv : Math.min(bounds.max, rv);
                    else if (e.op === "<") bounds.max = bounds.max === undefined ? rv - 1 : Math.min(bounds.max, rv - 1);
                  }
                } else if (e.right.kind === "ident" && e.right.name === "result") {
                  const lv = asSignedInt(e.left);
                  if (lv !== null) {
                    if (e.op === "<=") bounds.min = bounds.min === undefined ? lv : Math.max(bounds.min, lv);
                    else if (e.op === "<") bounds.min = bounds.min === undefined ? lv + 1 : Math.max(bounds.min, lv + 1);
                    else if (e.op === ">=") bounds.max = bounds.max === undefined ? lv : Math.min(bounds.max, lv);
                    else if (e.op === ">") bounds.max = bounds.max === undefined ? lv - 1 : Math.min(bounds.max, lv - 1);
                  }
                }
              }
            };
            for (const ens of hf.ensures) extractBounds(ens);
            const retEnum = (effectiveProgram.enums ?? []).find((en) => en.name === hf.returnType);
            return {
              name: hf.name,
              ...(hf.returnType ? { returnType: hf.returnType } : {}),
              params: hf.params.map((p) => ({ name: p.name, ...(p.typeName ? { typeName: p.typeName } : {}) })),
              ensuresCount: hf.ensures.length,
              ...(bounds.min !== undefined || bounds.max !== undefined ? { bounds } : {}),
              ...(retEnum ? { enumVariants: retEnum.variants.map((v) => v.value) } : {}),
            };
          }),
        }
      : {}),
    secrets: effectiveProgram.secrets.map((s) => {
      let key = s.name;
      if (
        s.init.kind === "call" &&
        s.init.args[0]?.kind === "string" &&
        s.init.args[0].parts[0]?.kind === "text"
      ) {
        key = s.init.args[0].parts[0].value;
      }
      return { name: s.name, key };
    }),
    accepts: acceptNames,
    emits: effectiveProgram.emits.map((e) => e.name),
    frames,
    grammars,
    machines: effectiveProgram.machines.map((m) => ({
      name: m.name,
      contract: m.contract,
      params: m.params.map((p) => p.name),
    })),
    invariantCount: effectiveProgram.invariants.length,
    eventuallyCount: effectiveProgram.eventuallyProps.length,
    ensureCount: effectiveProgram.ensures.length,
    migrations: effectiveProgram.migrations.map((m) => m.fromVersion),
    initialState,
    finalStates: states.filter((s) => s.isFinal).map((s) => s.name),
    states: states.map((s) => ({
      id: stateIds.get(s.name)!,
      name: s.name,
      isFinal: s.isFinal,
      params: s.params.map((p) => p.name),
      vars: s.vars.map((v) => v.name),
      events: s.onHandlers.map((h) => h.event),
      eventParams: (() => {
        const map: Record<string, Array<{ name: string; typeName?: string }>> = {};
        for (const h of s.onHandlers) {
          const prev = map[h.event];
          map[h.event] = h.params.map((name, idx) => {
            const typeName = h.paramTypes?.[idx] ?? prev?.[idx]?.typeName;
            return typeName ? { name, typeName } : { name };
          });
        }
        return map;
      })(),
      timers: s.timers.map((t) => ({
        kind: t.kind,
        durationMs: t.durationMs,
        durationRaw: t.durationRaw,
        ...(t.backoffFactor !== undefined ? { backoffFactor: t.backoffFactor } : {}),
        ...(t.backoffCapMs !== undefined ? { backoffCapMs: t.backoffCapMs } : {}),
        ...(t.jitterPercent !== undefined ? { jitterPercent: t.jitterPercent } : {}),
        ...(t.jitterMs !== undefined ? { jitterMs: t.jitterMs } : {}),
        ...(t.attemptVar !== undefined ? { attemptVar: t.attemptVar } : {}),
      })),
    })),
  };

  // Deduplicate identical diagnostics that can be emitted across flattened compound leaves.
  const seenDiag = new Set<string>();
  const dedupedDiagnostics: Diagnostic[] = [];
  for (const d of diagnostics) {
    const key = `${d.severity}|${d.line}|${d.col}|${d.message}`;
    if (!seenDiag.has(key)) {
      seenDiag.add(key);
      dedupedDiagnostics.push(d);
    }
  }

  return {
    program: effectiveProgram,
    states,
    stateIds,
    eventIds,
    usedFlags,
    implicitTerminalState,
    manifest,
    symbols,
    ...(gpuMeta.kernels.length > 0 || gpuMeta.dispatches.length > 0 || gpuMeta.batchCount > 0 ? { gpuMeta } : {}),
    diagnostics: dedupedDiagnostics,
  };
}

function stmtsAlwaysExit(stmts: Stmt[]): boolean {
  for (const s of stmts) {
    if (s.kind === "return" || s.kind === "transition") return true;
  }
  return false;
}

function collectAssignedVars(stmts: Stmt[], out = new Set<string>()): Set<string> {
  const walkExpr = (e: Expr) => {
    if (e.kind === "match") {
      for (const arm of e.arms) collectAssignedVars(arm.body, out);
    } else if (e.kind === "cd" || e.kind === "transact" || e.kind === "within" || e.kind === "with_ctx") {
      collectAssignedVars(e.body, out);
    }
  };
  for (const s of stmts) {
    if (s.kind === "assign") out.add(s.name);
    else if (s.kind === "if") {
      collectAssignedVars(s.thenBranch, out);
      collectAssignedVars(s.elseBranch, out);
    } else if (s.kind === "for") {
      collectAssignedVars(s.body, out);
    } else if (s.kind === "repeat") {
      if (s.body) collectAssignedVars(s.body, out);
      if (s.fallbackBlock) collectAssignedVars(s.fallbackBlock, out);
    } else if (s.kind === "expr") {
      walkExpr(s.expr);
    }
  }
  return out;
}

function collectReferencedVars(stmts: Stmt[], extraExprs: Expr[] = [], out = new Set<string>()): Set<string> {
  const walkExpr = (e: Expr) => {
    switch (e.kind) {
      case "ident":
        out.add(e.name);
        return;
      case "string":
        for (const p of e.parts) if (p.kind === "expr") walkExpr(p.expr);
        return;
      case "shell":
        for (const p of e.parts) if (p.kind === "expr") walkExpr(p.expr);
        return;
      case "list":
        for (const it of e.items) walkExpr(it);
        return;
      case "record":
        for (const ent of e.entries) walkExpr(ent.value);
        return;
      case "prop":
        walkExpr(e.object);
        return;
      case "index":
        walkExpr(e.object);
        walkExpr(e.index);
        return;
      case "call":
        walkExpr(e.callee);
        for (const a of e.args) walkExpr(a);
        for (const na of e.namedArgs) walkExpr(na.value);
        return;
      case "cd":
        walkExpr(e.dir);
        collectReferencedVars(e.body, [], out);
        return;
      case "transact":
        collectReferencedVars(e.body, [], out);
        return;
      case "within":
        for (const b of e.budget) walkExpr(b.value);
        collectReferencedVars(e.body, [], out);
        return;
      case "with_ctx":
        for (const c of e.contexts) for (const a of c.args) walkExpr(a.value);
        collectReferencedVars(e.body, [], out);
        return;
      case "try":
      case "unary":
        walkExpr(e.expr);
        return;
      case "binary":
        walkExpr(e.left);
        walkExpr(e.right);
        return;
      case "range":
        walkExpr(e.start);
        walkExpr(e.end);
        return;
      case "quantifier":
        walkExpr(e.domain);
        walkExpr(e.body);
        return;
      case "ternary":
        walkExpr(e.cond);
        walkExpr(e.thenExpr);
        walkExpr(e.elseExpr);
        return;
      case "lambda":
        walkExpr(e.body);
        return;
      case "match":
        walkExpr(e.subject);
        for (const arm of e.arms) {
          if (arm.guard) walkExpr(arm.guard);
          collectReferencedVars(arm.body, [], out);
        }
        return;
      case "pipe":
        walkExpr(e.left);
        if (e.stage.kind === "shell") {
          for (const p of e.stage.parts) if (p.kind === "expr") walkExpr(p.expr);
        } else if (e.stage.kind === "verb") {
          for (const a of e.stage.args) walkExpr(a);
          for (const na of e.stage.namedArgs) walkExpr(na.value);
        } else {
          walkExpr(e.stage.body);
        }
        return;
    }
  };
  for (const e of extraExprs) walkExpr(e);
  for (const s of stmts) {
    switch (s.kind) {
      case "assign":
        if (s.op === "+=" || s.op === "-=") out.add(s.name);
        walkExpr(s.value);
        break;
      case "index_assign":
        walkExpr(s.target);
        walkExpr(s.index);
        walkExpr(s.value);
        break;
      case "var":
        walkExpr(s.decl.init);
        break;
      case "transition":
        for (const a of s.target.args) walkExpr(a);
        break;
      case "emit":
        for (const a of s.args) walkExpr(a);
        break;
      case "assert":
        walkExpr(s.cond);
        if (s.message) walkExpr(s.message);
        break;
      case "struct_inv_check":
        walkExpr(s.cond);
        break;
      case "return":
        if (s.value) walkExpr(s.value);
        break;
      case "if":
        walkExpr(s.cond);
        collectReferencedVars(s.thenBranch, [], out);
        collectReferencedVars(s.elseBranch, [], out);
        break;
      case "for":
        walkExpr(s.iterable);
        collectReferencedVars(s.body, [], out);
        break;
      case "until":
        walkExpr(s.cond);
        break;
      case "repeat":
        if (s.body) collectReferencedVars(s.body, [], out);
        if (s.args) for (const a of s.args) walkExpr(a);
        if (s.until) walkExpr(s.until);
        if (s.max) walkExpr(s.max);
        if (s.fallback) for (const a of s.fallback.args) walkExpr(a);
        if (s.fallbackBlock) collectReferencedVars(s.fallbackBlock, [], out);
        break;
      case "expr":
        walkExpr(s.expr);
        break;
    }
  }
  return out;
}

function resetCounterOnExit(stmts: Stmt[], counterVar: string, stayStates: Set<string>): Stmt[] {
  const out: Stmt[] = [];
  for (const s of stmts) {
    if (s.kind === "transition") {
      if (!stayStates.has(s.target.state)) {
        out.push({
          kind: "assign",
          name: counterVar,
          op: "=",
          value: { kind: "int", value: 0, span: s.span },
          span: s.span,
        });
      }
      out.push(s);
    } else if (s.kind === "if") {
      out.push({
        ...s,
        thenBranch: resetCounterOnExit(s.thenBranch, counterVar, stayStates),
        elseBranch: resetCounterOnExit(s.elseBranch, counterVar, stayStates),
      });
    } else if (s.kind === "for") {
      out.push({ ...s, body: resetCounterOnExit(s.body, counterVar, stayStates) });
    } else if (s.kind === "expr" && s.expr.kind === "match") {
      out.push({
        ...s,
        expr: {
          ...s.expr,
          arms: s.expr.arms.map((arm) => ({
            ...arm,
            body: resetCounterOnExit(arm.body, counterVar, stayStates),
          })),
        },
      });
    } else {
      out.push(s);
    }
  }
  return out;
}

function stmtContainsStateRepeat(stmts: Stmt[]): { hasRepeat: boolean; needsCounter: boolean } {
  let hasRepeat = false;
  let needsCounter = false;
  const walkExpr = (e: Expr) => {
    if (e.kind === "match") {
      for (const arm of e.arms) walkStmts(arm.body);
    } else if (e.kind === "cd" || e.kind === "transact" || e.kind === "within" || e.kind === "with_ctx") {
      walkStmts(e.body);
    }
  };
  const walkStmts = (list: Stmt[]) => {
    for (const s of list) {
      if (s.kind === "repeat" && s.body === undefined) {
        hasRepeat = true;
        if (s.max !== undefined || s.backoffFactor !== undefined) needsCounter = true;
      } else if (s.kind === "if") {
        walkStmts(s.thenBranch);
        walkStmts(s.elseBranch);
      } else if (s.kind === "for") {
        walkStmts(s.body);
      } else if (s.kind === "expr") {
        walkExpr(s.expr);
      }
    }
  };
  walkStmts(stmts);
  return { hasRepeat, needsCounter };
}

function stmtsContainBlockRepeat(stmts: Stmt[]): boolean {
  for (const s of stmts) {
    if (s.kind === "repeat" && s.body !== undefined) return true;
    if (s.kind === "expr" && s.expr.kind === "with_ctx" && stmtsContainBlockRepeat(s.expr.body)) return true;
  }
  return false;
}

function wrapInWithCtx(stmts: Stmt[], runtimeContexts: PolicyRef[], span: Span): Stmt[] {
  if (runtimeContexts.length === 0 || stmts.length === 0) return stmts;
  return [{ kind: "expr", expr: { kind: "with_ctx", contexts: runtimeContexts, body: stmts, span }, span }];
}

function desugarRepeats(
  prog: Program,
  inputStates: StateDecl[],
  initialImplicitTerminal: string | undefined,
  policyTable: PolicyTable,
  diagnostics: Diagnostic[],
): { program: Program; states: StateDecl[]; implicitTerminalState?: string } {
  const newVars = [...prog.vars];
  let implicitTerminalState = initialImplicitTerminal;
  const knownNonLocal = new Set<string>([
    ...newVars.map((v) => v.name),
    ...prog.inputs.map((i) => i.name),
    ...prog.secrets.map((s) => s.name),
  ]);

  const ensureDurableVar = (name: string, span: Span, init: Expr = { kind: "null", span }) => {
    if (knownNonLocal.has(name)) return;
    knownNonLocal.add(name);
    newVars.push({ name, sealed: false, init, span });
  };

  // Pass 0: Resolve `policy` refs on `retry` / `repeat`, apply lexical `with <retryPolicy>`
  // inheritance, and unwrap `with ... { repeat { ... } }` so durable repeats inside `with` work seamlessly.
  const applyRetryData = (
    rep: Extract<Stmt, { kind: "repeat" }>,
    data: RetryPolicyData,
  ): Extract<Stmt, { kind: "repeat" }> => ({
    ...rep,
    afterMs: rep.afterMs ?? data.afterMs,
    afterRaw: rep.afterRaw ?? data.afterRaw,
    backoffFactor: rep.backoffFactor ?? data.backoffFactor,
    backoffCapMs: rep.backoffCapMs ?? data.backoffCapMs,
    jitterPercent: rep.jitterPercent ?? data.jitterPercent,
    jitterMs: rep.jitterMs ?? data.jitterMs,
    max: rep.max ?? data.max,
  });

  const resolveRetryStmt = (
    s: Extract<Stmt, { kind: "repeat" }>,
    ambientRetry?: RetryPolicyData,
  ): Extract<Stmt, { kind: "repeat" }> => {
    const base = s.inheritRetry ? ambientRetry : undefined;
    const entry = s.policyRef ? policyTable.resolveRefAs(s.policyRef, "retry") : null;
    const data = extractRetryPolicyData(entry, base);
    return applyRetryData(s, data);
  };

  const resolveExprPolicies = (e: Expr, ambientRetry?: RetryPolicyData): Expr => {
    if (e.kind === "with_ctx") {
      let nextRetry = ambientRetry;
      for (const ctx of e.contexts) {
        const entries = policyTable.resolveRef(ctx);
        for (const ent of entries) {
          if (ent.kind === "retry") {
            nextRetry = extractRetryPolicyData(ent, nextRetry);
          }
        }
      }
      return { ...e, body: resolveStmtsPolicies(e.body, nextRetry) };
    }
    if (e.kind === "match") {
      return { ...e, arms: e.arms.map((arm) => ({ ...arm, body: resolveStmtsPolicies(arm.body, ambientRetry) })) };
    }
    if (e.kind === "cd" || e.kind === "transact" || e.kind === "within") {
      return { ...e, body: resolveStmtsPolicies(e.body, ambientRetry) };
    }
    return e;
  };

  const resolveStmtsPolicies = (stmts: Stmt[], ambientRetry?: RetryPolicyData): Stmt[] => {
    const out: Stmt[] = [];
    for (const s of stmts) {
      if (s.kind === "expr" && s.expr.kind === "with_ctx" && stmtsContainBlockRepeat(s.expr.body)) {
        // Extract ambient retry + runtime contexts and unwrap around inner repeats!
        let nextRetry = ambientRetry;
        const runtimeContexts: PolicyRef[] = [];
        for (const ctx of s.expr.contexts) {
          const entries = policyTable.resolveRef(ctx);
          const hasRuntime = entries.some((ent) => ent.kind !== "retry");
          if (hasRuntime) runtimeContexts.push(ctx);
          for (const ent of entries) {
            if (ent.kind === "retry") {
              nextRetry = extractRetryPolicyData(ent, nextRetry);
            }
          }
        }
        const inner = resolveStmtsPolicies(s.expr.body, nextRetry);
        for (const item of inner) {
          if (item.kind === "repeat" && item.body !== undefined) {
            out.push({
              ...item,
              body: wrapInWithCtx(item.body, runtimeContexts, s.span),
              fallbackBlock: item.fallbackBlock ? wrapInWithCtx(item.fallbackBlock, runtimeContexts, s.span) : undefined,
            });
          } else {
            out.push(...wrapInWithCtx([item], runtimeContexts, s.span));
          }
        }
        continue;
      }
      if (s.kind === "repeat" && s.body !== undefined) {
        // Option 3: scan body for inner `retry` directive and merge with ambient retry policy!
        let merged = resolveRetryStmt(s, ambientRetry);
        const cleanedBody: Stmt[] = [];
        for (const bs of s.body) {
          if (bs.kind === "repeat" && bs.body === undefined) {
            const innerRetry = resolveRetryStmt(bs, ambientRetry);
            merged = applyRetryData(
              {
                ...merged,
                fallback: merged.fallback ?? innerRetry.fallback,
                fallbackBlock: merged.fallbackBlock ?? innerRetry.fallbackBlock,
              },
              {
                afterMs: innerRetry.afterMs,
                afterRaw: innerRetry.afterRaw,
                backoffFactor: innerRetry.backoffFactor,
                backoffCapMs: innerRetry.backoffCapMs,
                jitterPercent: innerRetry.jitterPercent,
                jitterMs: innerRetry.jitterMs,
                max: innerRetry.max,
              },
            );
          } else {
            cleanedBody.push(...resolveStmtsPolicies([bs], ambientRetry));
          }
        }
        out.push({
          ...merged,
          body: cleanedBody,
          fallbackBlock: merged.fallbackBlock ? resolveStmtsPolicies(merged.fallbackBlock, ambientRetry) : undefined,
        });
        continue;
      }
      if (s.kind === "repeat" && s.body === undefined) {
        const resolved = resolveRetryStmt(s, ambientRetry);
        out.push({
          ...resolved,
          fallbackBlock: resolved.fallbackBlock ? resolveStmtsPolicies(resolved.fallbackBlock, ambientRetry) : undefined,
        });
        continue;
      }
      if (s.kind === "if") {
        out.push({
          ...s,
          thenBranch: resolveStmtsPolicies(s.thenBranch, ambientRetry),
          elseBranch: resolveStmtsPolicies(s.elseBranch, ambientRetry),
        });
        continue;
      }
      if (s.kind === "for") {
        out.push({ ...s, body: resolveStmtsPolicies(s.body, ambientRetry) });
        continue;
      }
      if (s.kind === "assign") {
        out.push({ ...s, value: resolveExprPolicies(s.value, ambientRetry) });
        continue;
      }
      if (s.kind === "expr") {
        out.push({ ...s, expr: resolveExprPolicies(s.expr, ambientRetry) });
        continue;
      }
      out.push(s);
    }
    return out;
  };

  // Pass 1: Lower block-form `repeat { ... }` into durable continuation states (works in Level-1 scripts & states!)
  let blockRepeatCounter = 0;
  const workStates: StateDecl[] = inputStates.map((st) => ({
    ...st,
    entry: resolveStmtsPolicies(st.entry),
    body: resolveStmtsPolicies(st.body),
    exit: resolveStmtsPolicies(st.exit),
    onHandlers: st.onHandlers.map((h) => ({ ...h, action: resolveStmtsPolicies(h.action) })),
    timers: st.timers.map((t) => ({ ...t, action: resolveStmtsPolicies(t.action) })),
  }));

  const lowerBlockRepeatInStmts = (
    ownerState: StateDecl,
    stmts: Stmt[],
    isStateBody: boolean,
  ): { stmts: Stmt[]; added: StateDecl[] } => {
    const idx = stmts.findIndex((s) => s.kind === "repeat" && s.body !== undefined);
    if (idx === -1) return { stmts, added: [] };

    const rep = stmts[idx] as Extract<Stmt, { kind: "repeat" }>;
    const before = stmts.slice(0, idx);
    const after = stmts.slice(idx + 1);
    const added: StateDecl[] = [];

    if (
      rep.afterMs === undefined &&
      (rep.backoffFactor !== undefined ||
        rep.backoffCapMs !== undefined ||
        rep.jitterPercent !== undefined ||
        rep.jitterMs !== undefined)
    ) {
      diagnostics.push({
        severity: "error",
        message: "'repeat' backoff/cap/jitter requires an 'after <duration>' clause",
        span: rep.span,
      });
    }

    const repId = blockRepeatCounter++;
    const loopName = `__${ownerState.name}_repeat_${repId}`;
    const afterName = `__${ownerState.name}_repeat_${repId}_after`;
    const waitName = `__${ownerState.name}_repeat_${repId}_wait`;

    // Auto-promote local variables crossing the durable repeat boundary into root vars!
    const stateParamNames = new Set(ownerState.params.map((p) => p.name));
    const beforeAssigned = collectAssignedVars(before);
    const repAndAfterRefs = collectReferencedVars([rep, ...after]);
    for (const v of beforeAssigned) {
      if (!stateParamNames.has(v) && repAndAfterRefs.has(v)) {
        ensureDurableVar(v, rep.span);
      }
    }
    const bodyAssigned = collectAssignedVars(rep.body ?? []);
    const afterAndFallbackRefs = collectReferencedVars([...after, ...(rep.fallbackBlock ?? [])]);
    for (const v of bodyAssigned) {
      if (!stateParamNames.has(v) && afterAndFallbackRefs.has(v)) {
        ensureDurableVar(v, rep.span);
      }
    }

    const needsCounter = rep.max !== undefined || rep.backoffFactor !== undefined;
    const counterVar = needsCounter ? `__${ownerState.name}_repeat_${repId}_count` : undefined;
    if (counterVar) {
      ensureDurableVar(counterVar, rep.span, { kind: "int", value: 0, span: rep.span });
    }

    const forwardParams: Expr[] = ownerState.params.map((p) => ({
      kind: "ident",
      name: p.name,
      span: rep.span,
    }));

    const hasInlineUntilIn = (stmtsList: Stmt[]): boolean => {
      for (const st of stmtsList) {
        if (st.kind === "until") return true;
        if (st.kind === "if" && (hasInlineUntilIn(st.thenBranch) || hasInlineUntilIn(st.elseBranch))) return true;
        if (st.kind === "expr" && st.expr.kind === "with_ctx" && hasInlineUntilIn(st.expr.body)) return true;
      }
      return false;
    };
    const hasInlineUntil = hasInlineUntilIn(rep.body ?? []);

    const fallbackExits = Boolean(rep.fallback) || (rep.fallbackBlock !== undefined && stmtsAlwaysExit(rep.fallbackBlock));
    const hasTrailingHandlers = isStateBody && (ownerState.onHandlers.length > 0 || ownerState.timers.length > 0);
    const needsAfterState =
      after.length > 0 ||
      rep.until !== undefined ||
      hasInlineUntil ||
      (rep.max !== undefined && !fallbackExits) ||
      hasTrailingHandlers;

    const lowerInlineUntils = (stmtsList: Stmt[]): Stmt[] =>
      stmtsList.map((st): Stmt => {
        if (st.kind === "until") {
          return {
            kind: "if",
            cond: st.cond,
            thenBranch: [
              ...(counterVar
                ? [{ kind: "assign" as const, name: counterVar, op: "=" as const, value: { kind: "int" as const, value: 0, span: st.span }, span: st.span }]
                : []),
              { kind: "transition", target: { state: afterName, args: forwardParams, span: st.span }, span: st.span },
            ],
            elseBranch: [],
            span: st.span,
          };
        }
        if (st.kind === "if") {
          return { ...st, thenBranch: lowerInlineUntils(st.thenBranch), elseBranch: lowerInlineUntils(st.elseBranch) };
        }
        if (st.kind === "expr" && st.expr.kind === "with_ctx") {
          return { ...st, expr: { ...st.expr, body: lowerInlineUntils(st.expr.body) } };
        }
        return st;
      });

    const stayStates = new Set<string>([loopName, waitName]);
    const loweredBody = lowerInlineUntils(rep.body ?? []);
    const loopBody: Stmt[] = counterVar
      ? resetCounterOnExit(loweredBody, counterVar, stayStates)
      : [...loweredBody];

    if (rep.until) {
      loopBody.push({
        kind: "if",
        cond: rep.until,
        thenBranch: [
          ...(counterVar
            ? [{ kind: "assign" as const, name: counterVar, op: "=" as const, value: { kind: "int" as const, value: 0, span: rep.span }, span: rep.span }]
            : []),
          { kind: "transition", target: { state: afterName, args: forwardParams, span: rep.span }, span: rep.span },
        ],
        elseBranch: [],
        span: rep.span,
      });
    }

    if (counterVar) {
      loopBody.push({
        kind: "assign",
        name: counterVar,
        op: "+=",
        value: { kind: "int", value: 1, span: rep.span },
        span: rep.span,
      });
    }

    if (rep.max && counterVar) {
      const maxBranch: Stmt[] = [
        { kind: "assign", name: counterVar, op: "=", value: { kind: "int", value: 0, span: rep.span }, span: rep.span },
      ];
      if (rep.fallback) {
        maxBranch.push({ kind: "transition", target: rep.fallback, span: rep.fallback.span });
      } else if (rep.fallbackBlock) {
        maxBranch.push(...rep.fallbackBlock);
        if (!stmtsAlwaysExit(rep.fallbackBlock) && needsAfterState) {
          maxBranch.push({ kind: "transition", target: { state: afterName, args: forwardParams, span: rep.span }, span: rep.span });
        }
      } else if (needsAfterState) {
        maxBranch.push({ kind: "transition", target: { state: afterName, args: forwardParams, span: rep.span }, span: rep.span });
      }
      loopBody.push({
        kind: "if",
        cond: {
          kind: "binary",
          op: ">=",
          left: { kind: "ident", name: counterVar, span: rep.span },
          right: rep.max,
          span: rep.span,
        },
        thenBranch: maxBranch,
        elseBranch: [],
        span: rep.span,
      });
    }

    if (rep.afterMs !== undefined) {
      added.push({
        name: waitName,
        isFinal: false,
        params: ownerState.params.map((p) => ({ ...p })),
        vars: [],
        entry: [],
        exit: [],
        body: [],
        onHandlers: [],
        timers: [
          {
            kind: "after",
            durationMs: rep.afterMs,
            durationRaw: rep.afterRaw ?? `${rep.afterMs}ms`,
            backoffFactor: rep.backoffFactor,
            backoffCapMs: rep.backoffCapMs,
            jitterPercent: rep.jitterPercent,
            jitterMs: rep.jitterMs,
            attemptVar: counterVar,
            action: [],
            target: { state: loopName, args: forwardParams, span: rep.span },
            span: rep.span,
          },
        ],
        span: rep.span,
      });
      loopBody.push({
        kind: "transition",
        target: { state: waitName, args: forwardParams, span: rep.span },
        span: rep.span,
      });
    } else {
      loopBody.push({
        kind: "transition",
        target: { state: loopName, args: forwardParams, span: rep.span },
        span: rep.span,
      });
    }

    added.push({
      name: loopName,
      isFinal: false,
      params: ownerState.params.map((p) => ({ ...p })),
      vars: [],
      entry: [],
      exit: [],
      body: loopBody,
      onHandlers: [],
      timers: [],
      span: rep.span,
    });

    if (needsAfterState) {
      const afterBody = [...after];
      if (!isStateBody && !stmtsAlwaysExit(afterBody)) {
        afterBody.push({
          kind: "transition",
          target: { state: ownerState.name, args: forwardParams, span: rep.span },
          span: rep.span,
        });
      }
      added.push({
        name: afterName,
        isFinal: false,
        params: ownerState.params.map((p) => ({ ...p })),
        vars: [],
        entry: [],
        exit: [],
        body: afterBody,
        onHandlers: isStateBody ? ownerState.onHandlers : [],
        timers: isStateBody ? ownerState.timers : [],
        span: rep.span,
      });
      if (isStateBody) {
        ownerState.onHandlers = [];
        ownerState.timers = [];
        if (implicitTerminalState === ownerState.name) {
          implicitTerminalState = afterName;
        }
      }
    }

    const rewrittenStmts: Stmt[] = [
      ...before,
      ...(counterVar
        ? [{ kind: "assign" as const, name: counterVar, op: "=" as const, value: { kind: "int" as const, value: 0, span: rep.span }, span: rep.span }]
        : []),
      { kind: "transition", target: { state: loopName, args: forwardParams, span: rep.span }, span: rep.span },
    ];
    return { stmts: rewrittenStmts, added };
  };

  for (let i = 0; i < workStates.length; i++) {
    const st = workStates[i];
    const bodyRes = lowerBlockRepeatInStmts(st, st.body, true);
    st.body = bodyRes.stmts;
    for (const ns of bodyRes.added) workStates.push(ns);

    for (const h of st.onHandlers) {
      const hRes = lowerBlockRepeatInStmts(st, h.action, false);
      h.action = hRes.stmts;
      for (const ns of hRes.added) workStates.push(ns);
    }
    for (const t of st.timers) {
      const tRes = lowerBlockRepeatInStmts(st, t.action, false);
      t.action = tRes.stmts;
      for (const ns of tRes.added) workStates.push(ns);
    }
  }

  // Pass 2: Lower state-level `repeat` (no block body) inside each state
  const synthesizedStates: StateDecl[] = [];
  const newStates = workStates.map((st) => {
    const allStmts: Stmt[] = [
      ...st.entry,
      ...st.body,
      ...st.onHandlers.flatMap((h) => h.action),
      ...st.timers.flatMap((t) => t.action),
    ];
    const scan = stmtContainsStateRepeat(allStmts);
    if (!scan.hasRepeat) return st;

    const counterVar = scan.needsCounter ? `__${st.name}_repeats` : undefined;
    if (counterVar) {
      ensureDurableVar(counterVar, st.span, { kind: "int", value: 0, span: st.span });
    }

    let waitIdx = 0;

    const rewriteExpr = (e: Expr): Expr => {
      if (e.kind === "match") {
        return {
          ...e,
          arms: e.arms.map((arm) => ({ ...arm, body: rewriteStmts(arm.body) })),
        };
      }
      if (e.kind === "cd" || e.kind === "transact" || e.kind === "within" || e.kind === "with_ctx") {
        return { ...e, body: rewriteStmts(e.body) };
      }
      return e;
    };

    const rewriteStmts = (stmts: Stmt[]): Stmt[] => {
      const out: Stmt[] = [];
      for (const s of stmts) {
        if (s.kind === "transition") {
          if (counterVar && s.target.state !== st.name) {
            out.push({
              kind: "assign",
              name: counterVar,
              op: "=",
              value: { kind: "int", value: 0, span: s.span },
              span: s.span,
            });
          }
          out.push(s);
          continue;
        }
        if (s.kind === "repeat" && s.body === undefined) {
          if (
            s.afterMs === undefined &&
            (s.backoffFactor !== undefined ||
              s.backoffCapMs !== undefined ||
              s.jitterPercent !== undefined ||
              s.jitterMs !== undefined)
          ) {
            diagnostics.push({
              severity: "error",
              message: "'repeat' backoff/cap/jitter requires an 'after <duration>' clause",
              span: s.span,
            });
          }
          const nextArgs: Expr[] =
            s.args !== undefined
              ? s.args
              : st.params.map((p) => ({ kind: "ident", name: p.name, span: s.span }));

          if (counterVar) {
            out.push({
              kind: "assign",
              name: counterVar,
              op: "+=",
              value: { kind: "int", value: 1, span: s.span },
              span: s.span,
            });
          }

          if (s.max && (s.fallback || s.fallbackBlock) && counterVar) {
            out.push({
              kind: "if",
              cond: {
                kind: "binary",
                op: ">=",
                left: { kind: "ident", name: counterVar, span: s.span },
                right: s.max,
                span: s.span,
              },
              thenBranch: [
                {
                  kind: "assign",
                  name: counterVar,
                  op: "=",
                  value: { kind: "int", value: 0, span: s.span },
                  span: s.span,
                },
                ...(s.fallback
                  ? [{ kind: "transition" as const, target: s.fallback, span: s.fallback.span }]
                  : s.fallbackBlock ?? []),
              ],
              elseBranch: [],
              span: s.span,
            });
          }

          if (s.afterMs !== undefined) {
            const waitName = `__${st.name}_repeat_wait_${waitIdx++}`;
            synthesizedStates.push({
              name: waitName,
              isFinal: false,
              params: st.params.map((p) => ({ ...p })),
              vars: [],
              entry: [],
              exit: [],
              body: [],
              onHandlers: [],
              timers: [
                {
                  kind: "after",
                  durationMs: s.afterMs,
                  durationRaw: s.afterRaw ?? `${s.afterMs}ms`,
                  backoffFactor: s.backoffFactor,
                  backoffCapMs: s.backoffCapMs,
                  jitterPercent: s.jitterPercent,
                  jitterMs: s.jitterMs,
                  attemptVar: counterVar,
                  action: [],
                  target: {
                    state: st.name,
                    args: st.params.map((p) => ({ kind: "ident", name: p.name, span: s.span })),
                    span: s.span,
                  },
                  span: s.span,
                },
              ],
              span: s.span,
            });
            out.push({
              kind: "transition",
              target: { state: waitName, args: nextArgs, span: s.span },
              span: s.span,
            });
          } else {
            out.push({
              kind: "transition",
              target: { state: st.name, args: nextArgs, span: s.span },
              span: s.span,
            });
          }
          continue;
        }
        if (s.kind === "if") {
          out.push({
            ...s,
            thenBranch: rewriteStmts(s.thenBranch),
            elseBranch: rewriteStmts(s.elseBranch),
          });
          continue;
        }
        if (s.kind === "for") {
          out.push({ ...s, body: rewriteStmts(s.body) });
          continue;
        }
        if (s.kind === "expr") {
          out.push({ ...s, expr: rewriteExpr(s.expr) });
          continue;
        }
        out.push(s);
      }
      return out;
    };

    return {
      ...st,
      entry: rewriteStmts(st.entry),
      body: rewriteStmts(st.body),
      onHandlers: st.onHandlers.map((h) => {
        const action = rewriteStmts(h.action);
        if (counterVar && h.target && h.target.state !== st.name) {
          action.unshift({
            kind: "assign",
            name: counterVar,
            op: "=",
            value: { kind: "int", value: 0, span: h.span },
            span: h.span,
          });
        }
        return { ...h, action };
      }),
      timers: st.timers.map((t) => {
        const action = rewriteStmts(t.action);
        if (counterVar && t.target && t.target.state !== st.name) {
          action.unshift({
            kind: "assign",
            name: counterVar,
            op: "=",
            value: { kind: "int", value: 0, span: t.span },
            span: t.span,
          });
        }
        return { ...t, action };
      }),
    };
  });

  const finalStates = [...newStates, ...synthesizedStates];
  return {
    program: {
      ...prog,
      vars: newVars,
      ...(prog.states.length > 0 ? { states: finalStates } : {}),
    },
    states: finalStates,
    implicitTerminalState,
  };
}

export function lowerNodeCapAttenuation(
  withCaps: Array<{ key: string; value: Expr }>,
  diagnostics: Diagnostic[],
  flowName: string,
  nodeName: string,
): import("./ast.ts").NodeCapAttenuation {
  const att: import("./ast.ts").NodeCapAttenuation = {};
  const extractStrList = (arg: Expr | undefined, desc: string, span: Span): string[] | null => {
    if (!arg) {
      diagnostics.push({ severity: "error", message: `${desc} in flow '${flowName}' node '${nodeName}' requires an argument`, span });
      return null;
    }
    const readStr = (e: Expr): string | null => {
      if (e.kind === "string" && e.parts.every((p) => p.kind === "text")) {
        return e.parts.map((p) => (p.kind === "text" ? p.value : "")).join("");
      }
      return null;
    };
    const single = readStr(arg);
    if (single !== null) return [single];
    if (arg.kind === "list") {
      const out: string[] = [];
      for (const item of arg.items) {
        const s = readStr(item);
        if (s === null) {
          diagnostics.push({ severity: "error", message: `${desc} in flow '${flowName}' node '${nodeName}' expects literal string patterns`, span: item.span });
          return null;
        }
        out.push(s);
      }
      return out;
    }
    diagnostics.push({ severity: "error", message: `${desc} in flow '${flowName}' node '${nodeName}' expects a string or list of strings`, span: arg.span });
    return null;
  };

  for (const ent of withCaps) {
    const k = ent.key;
    const v = ent.value;
    if (v.kind !== "call" || v.callee.kind !== "prop" || v.callee.object.kind !== "ident") {
      diagnostics.push({
        severity: "error",
        message: `Invalid 'with' capability entry '${k}' on node '${nodeName}' in flow '${flowName}' (expected e.g. sh.allow([...]), fs.readonly("..."), web.allow([...]), net.listen("..."))`,
        span: v.span,
      });
      continue;
    }
    const ns = v.callee.object.name;
    const fn = v.callee.prop;
    if (ns !== k) {
      diagnostics.push({
        severity: "error",
        message: `Mismatched 'with' capability key '${k}' vs '${ns}.${fn}(...)' on node '${nodeName}' in flow '${flowName}'`,
        span: v.span,
      });
      continue;
    }
    if (k === "sh" && fn === "allow") {
      const list = extractStrList(v.args[0], "sh.allow", v.span);
      if (list) att.shAllow = list;
    } else if (k === "fs" && fn === "readonly") {
      const list = extractStrList(v.args[0], "fs.readonly", v.span);
      if (list) att.fsReadOnly = list;
    } else if (k === "fs" && fn === "allow") {
      const list = extractStrList(v.args[0], "fs.allow", v.span);
      if (list) att.fsAllow = list;
    } else if (k === "web" && fn === "allow") {
      const list = extractStrList(v.args[0], "web.allow", v.span);
      if (list) att.webAllow = list;
    } else if (k === "net" && fn === "listen") {
      const list = extractStrList(v.args[0], "net.listen", v.span);
      if (list) att.netListen = list;
    } else {
      diagnostics.push({
        severity: "error",
        message: `Unsupported 'under caps(...)' capability attenuation '${ns}.${fn}' on node '${nodeName}' in flow '${flowName}'`,
        span: v.span,
      });
    }
  }
  return att;
}

function checkFlow(
  flow: FlowDecl,
  prog: Program,
  policyTable: PolicyTable,
  diagnostics: Diagnostic[],
  symbols: SymbolIndex,
): void {
  const nodeNames = new Set<string>();
  const edgeDefs = new Map(prog.edges.map((e) => [e.name, e.config]));

  for (const fp of flow.params ?? []) {
    nodeNames.add(fp.name);
    symbols.defs.push({ name: fp.name, kind: "node", detail: `${fp.name}: ${fp.contractName ?? "Machine"}`, span: fp.span });
  }

  for (const n of flow.nodes) {
    if (nodeNames.has(n.name)) {
      diagnostics.push({ severity: "error", message: `Duplicate flow node '${n.name}' in flow '${flow.name}'`, span: n.span });
    }
    let combinedCaps = n.withCaps ? [...n.withCaps] : [];
    if (n.withPolicy) {
      const resolvedEntries = policyTable.resolveRef(n.withPolicy);
      for (const ent of resolvedEntries) {
        if (ent.kind === "caps") {
          for (const [k, v] of Object.entries(ent.args)) {
            if (v.value.kind === "call") {
              combinedCaps.push({ key: k, value: v.value });
            }
          }
        }
      }
    }
    if (combinedCaps.length > 0) {
      n.capAttenuation = lowerNodeCapAttenuation(combinedCaps, diagnostics, flow.name, n.name);
    }
    nodeNames.add(n.name);
    symbols.defs.push({ name: n.name, kind: "node", detail: `${n.name} = ${n.machine}()`, span: n.span });
  }

  const gateGraph = new Map<string, Set<string>>();

  for (const w of flow.wires) {
    symbols.refs.push({ name: w.from.node, targetKind: "node", span: w.from.span });
    if (!nodeNames.has(w.from.node)) {
      diagnostics.push({ severity: "error", message: `Unknown flow node '${w.from.node}' in flow '${flow.name}'`, span: w.from.span });
    }
    for (const t of w.targets) {
      symbols.refs.push({ name: t.node, targetKind: "node", span: t.span });
      if (!nodeNames.has(t.node)) {
        diagnostics.push({ severity: "error", message: `Unknown flow target node '${t.node}' in flow '${flow.name}'`, span: t.span });
      }
      if (w.verb === "gates") {
        let g = gateGraph.get(w.from.node);
        if (!g) { g = new Set(); gateGraph.set(w.from.node, g); }
        g.add(t.node);
      }
    }

    // Merge named edge/policy config + inline config
    const mergedCfg: Array<{ key: string; value: Expr }> = [
      ...(w.edgeTypeName ? edgeDefs.get(w.edgeTypeName) ?? [] : []),
    ];
    if (w.edgeTypeName && !edgeDefs.has(w.edgeTypeName)) {
      diagnostics.push({ severity: "error", message: `Unknown edge type '${w.edgeTypeName}' in flow '${flow.name}'`, span: w.span });
    }
    if (w.policyRef) {
      const resolved = policyTable.resolveRefAs(w.policyRef, "channel");
      if (resolved) {
        for (const [key, val] of Object.entries(resolved.args)) {
          mergedCfg.push({ key, value: val.value });
        }
      }
    }
    mergedCfg.push(...w.config);

    // Semantic safety rule: `informs` forbids blocking backpressure!
    // Effective config uses precedence: named edge type < under Policy < inline config (last wins).
    if (w.verb === "informs") {
      let ov: { key: string; value: Expr } | undefined;
      for (const c of mergedCfg) {
        if (c.key === "overflow") ov = c;
      }
      if (ov && ov.value.kind === "string" && ov.value.parts[0]?.kind === "text" && ov.value.parts[0].value === "block") {
        diagnostics.push({
          severity: "error",
          message: `Semantic edge 'informs' from '${w.from.node}' cannot use overflow: "block" (observers must never backpressure producers)`,
          span: w.span,
        });
      }
    }
  }

  // Gate deadlock cycle detection (DFS)
  const visited = new Set<string>();
  const stack = new Set<string>();
  const hasCycle = (node: string): boolean => {
    if (stack.has(node)) return true;
    if (visited.has(node)) return false;
    visited.add(node);
    stack.add(node);
    for (const next of gateGraph.get(node) ?? []) {
      if (hasCycle(next)) return true;
    }
    stack.delete(node);
    return false;
  };
  for (const node of gateGraph.keys()) {
    if (hasCycle(node)) {
      diagnostics.push({
        severity: "error",
        message: `Gate deadlock cycle detected involving node '${node}' in flow '${flow.name}'`,
        span: flow.span,
      });
      break;
    }
  }

  // Static validation of OTP `supervise` policy
  if (flow.supervise) {
    const sup = flow.supervise;
    const validStrategies = new Set(["oneForOne", "oneForAll", "restForOne"]);
    const validEscalations = new Set(["halt", "alert", "drain"]);
    if (!validStrategies.has(sup.strategy)) {
      diagnostics.push({
        severity: "error",
        message: `Invalid supervise strategy '${sup.strategy}' in flow '${flow.name}' (expected oneForOne, oneForAll, or restForOne)`,
        span: sup.span,
      });
    }
    if (!validEscalations.has(sup.onEscalate)) {
      diagnostics.push({
        severity: "error",
        message: `Invalid supervise onEscalate '${sup.onEscalate}' in flow '${flow.name}' (expected halt, alert, or drain)`,
        span: sup.span,
      });
    }
    if (!Number.isInteger(sup.maxRestarts) || sup.maxRestarts < 0) {
      diagnostics.push({
        severity: "error",
        message: `supervise maxRestarts must be a non-negative integer in flow '${flow.name}' (got ${sup.maxRestarts})`,
        span: sup.span,
      });
    }
    if (sup.windowMs <= 0) {
      diagnostics.push({
        severity: "error",
        message: `supervise window must be a positive duration in flow '${flow.name}'`,
        span: sup.span,
      });
    }
    if (flow.nodes.length === 0 && (flow.params?.length ?? 0) === 0) {
      diagnostics.push({
        severity: "warning",
        message: `supervise policy declared on flow '${flow.name}' with no child nodes`,
        span: sup.span,
      });
    } else if (sup.strategy === "restForOne" && flow.nodes.length + (flow.params?.length ?? 0) === 1) {
      diagnostics.push({
        severity: "warning",
        message: `supervise strategy 'restForOne' on single-node flow '${flow.name}' is equivalent to 'oneForOne'`,
        span: sup.span,
      });
    }
  }

  // Static validation of occam `place { Node -> cpu(0) | pool(4) | gpu(0) }` hardware placement
  if (flow.placements && flow.placements.length > 0) {
    const placedNodes = new Set<string>();
    const progHasGpuCap = prog.uses.includes("gpu");
    for (const pl of flow.placements) {
      if (!nodeNames.has(pl.node)) {
        diagnostics.push({
          severity: "error",
          message: `Unknown flow node '${pl.node}' in 'place' block of flow '${flow.name}'`,
          span: pl.span,
        });
      }
      if (placedNodes.has(pl.node)) {
        diagnostics.push({
          severity: "error",
          message: `Duplicate 'place' target for node '${pl.node}' in flow '${flow.name}'`,
          span: pl.span,
        });
      }
      placedNodes.add(pl.node);
      if (pl.target === "pool" && (!Number.isInteger(pl.deviceOrWorkers) || pl.deviceOrWorkers < 1)) {
        diagnostics.push({
          severity: "error",
          message: `Invalid placement 'pool(${pl.deviceOrWorkers})' for node '${pl.node}': pool size must be >= 1`,
          span: pl.span,
        });
      } else if ((pl.target === "cpu" || pl.target === "gpu") && (!Number.isInteger(pl.deviceOrWorkers) || pl.deviceOrWorkers < 0)) {
        diagnostics.push({
          severity: "error",
          message: `Invalid placement '${pl.target}(${pl.deviceOrWorkers})' for node '${pl.node}': device index must be >= 0`,
          span: pl.span,
        });
      }
      if (pl.target === "gpu" && !progHasGpuCap) {
        diagnostics.push({
          severity: "error",
          message: `Placement '${pl.node} -> gpu(${pl.deviceOrWorkers})' in flow '${flow.name}' requires capability 'use gpu'`,
          span: pl.span,
        });
      }
    }
  }
}

/**
 * Compile-time constant folding & substitution for top-level `const NAME = expr` declarations.
 * - Folds scalar/string/bool/null expressions to immediate literals (zero runtime cost across WASM, LLVM, and SMT).
 * - Folds `bytes("...")` and `bytes.hex.decode("...")` into `.rodata` `bytes_lit` nodes (zero runtime allocation/hex-decode).
 * - Enforces compile-time immutability when assigning to a non-shadowed `const`.
 */
function foldConstExpr(expr: Expr, env: Map<string, Expr>, diagnostics: Diagnostic[]): Expr {
  const sp = expr.span;
  const asStaticStr = (e: Expr): string | null => {
    if (e.kind === "string" && e.parts.every((p) => p.kind === "text")) {
      return e.parts.map((p) => (p.kind === "text" ? p.value : "")).join("");
    }
    if (e.kind === "raw") return e.value;
    return null;
  };
  const asNum = (e: Expr): number | null => (e.kind === "int" || e.kind === "float" ? e.value : null);
  const mkNum = (v: number): Expr => (Number.isInteger(v) && Math.abs(v) <= 0x1fffffffffffff ? { kind: "int", value: v, span: sp } : { kind: "float", value: v, span: sp });
  const mkStr = (s: string): Expr => ({ kind: "string", parts: s.length > 0 ? [{ kind: "text", value: s }] : [], span: sp });

  switch (expr.kind) {
    case "ident":
      return env.get(expr.name) ?? expr;
    case "prop": {
      if (expr.object.kind === "ident") {
        const q = `${expr.object.name}.${expr.prop}`;
        if (env.has(q)) return env.get(q)!;
      }
      return { ...expr, object: foldConstExpr(expr.object, env, diagnostics) };
    }
    case "unary": {
      const inner = foldConstExpr(expr.expr, env, diagnostics);
      if (expr.op === "-") {
        const n = asNum(inner);
        if (n !== null) return mkNum(-n);
      }
      if (expr.op === "!" && inner.kind === "bool") {
        return { kind: "bool", value: !inner.value, span: sp };
      }
      return { ...expr, expr: inner };
    }
    case "binary": {
      const l = foldConstExpr(expr.left, env, diagnostics);
      const r = foldConstExpr(expr.right, env, diagnostics);
      if (expr.op === "+") {
        const ls = asStaticStr(l);
        const rs = asStaticStr(r);
        if (ls !== null && rs !== null) return mkStr(ls + rs);
      }
      const ln = asNum(l);
      const rn = asNum(r);
      if (ln !== null && rn !== null) {
        if (expr.op === "+") return mkNum(ln + rn);
        if (expr.op === "-") return mkNum(ln - rn);
        if (expr.op === "*") return mkNum(ln * rn);
        if (expr.op === "/" && rn !== 0) return mkNum(ln / rn);
        if (expr.op === "%" && rn !== 0) return mkNum(ln % rn);
        if (expr.op === "==") return { kind: "bool", value: ln === rn, span: sp };
        if (expr.op === "!=") return { kind: "bool", value: ln !== rn, span: sp };
        if (expr.op === "<") return { kind: "bool", value: ln < rn, span: sp };
        if (expr.op === "<=") return { kind: "bool", value: ln <= rn, span: sp };
        if (expr.op === ">") return { kind: "bool", value: ln > rn, span: sp };
        if (expr.op === ">=") return { kind: "bool", value: ln >= rn, span: sp };
      }
      if (l.kind === "bool" && r.kind === "bool") {
        if (expr.op === "&&") return { kind: "bool", value: l.value && r.value, span: sp };
        if (expr.op === "||") return { kind: "bool", value: l.value || r.value, span: sp };
        if (expr.op === "==") return { kind: "bool", value: l.value === r.value, span: sp };
        if (expr.op === "!=") return { kind: "bool", value: l.value !== r.value, span: sp };
      }
      return { ...expr, left: l, right: r };
    }
    case "ternary": {
      const c = foldConstExpr(expr.cond, env, diagnostics);
      const t = foldConstExpr(expr.thenExpr, env, diagnostics);
      const e = foldConstExpr(expr.elseExpr, env, diagnostics);
      if (c.kind === "bool") return c.value ? t : e;
      return { ...expr, cond: c, thenExpr: t, elseExpr: e };
    }
    case "list":
      return { ...expr, items: expr.items.map((it) => foldConstExpr(it, env, diagnostics)) };
    case "record":
      return { ...expr, entries: expr.entries.map((en) => ({ ...en, value: foldConstExpr(en.value, env, diagnostics) })) };
    case "struct_lit":
      return { ...expr, entries: expr.entries.map((en) => ({ ...en, value: foldConstExpr(en.value, env, diagnostics) })) };
    case "call": {
      const args = expr.args.map((a) => foldConstExpr(a, env, diagnostics));
      const namedArgs = expr.namedArgs.map((na) => ({ ...na, value: foldConstExpr(na.value, env, diagnostics) }));
      // `bytes("...")` -> `.rodata` bytes_lit
      if (expr.callee.kind === "ident" && expr.callee.name === "bytes" && args.length === 1 && namedArgs.length === 0) {
        const s = asStaticStr(args[0]);
        if (s !== null) {
          const utf8 = new TextEncoder().encode(s);
          let hex = "";
          for (let i = 0; i < utf8.length; i++) hex += utf8[i].toString(16).padStart(2, "0");
          return { kind: "bytes_lit", hex, span: sp };
        }
      }
      // `bytes.hex.decode("...")` -> `.rodata` bytes_lit (compile-time hex decode + validation!)
      if (
        expr.callee.kind === "prop" &&
        expr.callee.prop === "decode" &&
        expr.callee.object.kind === "prop" &&
        expr.callee.object.prop === "hex" &&
        expr.callee.object.object.kind === "ident" &&
        expr.callee.object.object.name === "bytes" &&
        args.length === 1 &&
        namedArgs.length === 0
      ) {
        const s = asStaticStr(args[0]);
        if (s !== null) {
          const clean = s.replace(/\s+/g, "");
          if ((clean.length & 1) !== 0 || !/^[0-9a-fA-F]*$/.test(clean)) {
            diagnostics.push({
              severity: "error",
              message: `Invalid hex literal in const bytes.hex.decode(...)`,
              span: sp,
            });
            return { kind: "bytes_lit", hex: "", span: sp };
          }
          return { kind: "bytes_lit", hex: clean.toLowerCase(), span: sp };
        }
      }
      // Bitwise shifts/masks on constant ints: `(1).shl(14)` -> `16384`, `(-16).shr(2)` -> `-4`, `(-16).shr.u(2)` -> `1073741820`
      if (expr.callee.kind === "prop" && namedArgs.length === 0) {
        if (expr.callee.object.kind === "prop" && args.length === 1) {
          const ns = expr.callee.object.prop;
          const fn = expr.callee.prop;
          if ((ns === "and" && fn === "not") || (ns === "shr" && fn === "u")) {
            const obj = foldConstExpr(expr.callee.object.object, env, diagnostics);
            const on = asNum(obj);
            const an = asNum(args[0]);
            if (on !== null && an !== null && Number.isInteger(on) && Number.isInteger(an)) {
              if (ns === "and" && fn === "not") return mkNum(((on | 0) & ~(an | 0)) >>> 0);
              if (ns === "shr" && fn === "u") return mkNum(((on | 0) >>> (an & 31)) >>> 0);
            }
            return { ...expr, callee: { ...expr.callee, object: { ...expr.callee.object, object: obj } }, args, namedArgs };
          }
        }
        if (args.length === 0 && (expr.callee.prop === "not" || expr.callee.prop === "bnot")) {
          const obj = foldConstExpr(expr.callee.object, env, diagnostics);
          const on = asNum(obj);
          if (on !== null && Number.isInteger(on)) return mkNum((~(on | 0)) >>> 0);
          return { ...expr, callee: { ...expr.callee, object: obj }, args, namedArgs };
        }
        if (args.length === 1) {
          const isUns = expr.callee.object.kind === "call" && expr.callee.object.callee.kind === "ident" &&
            ["u8", "u16", "u32", "u64"].includes(expr.callee.object.callee.name);
          const obj = foldConstExpr(expr.callee.object, env, diagnostics);
          const on = asNum(obj);
          const an = asNum(args[0]);
          if (on !== null && an !== null && Number.isInteger(on) && Number.isInteger(an)) {
            if (expr.callee.prop === "shl") return mkNum(((on | 0) << (an & 31)) >>> 0);
            if (expr.callee.prop === "shr") return mkNum(isUns ? (((on | 0) >>> (an & 31)) >>> 0) : ((on | 0) >> (an & 31)));
            if (expr.callee.prop === "and" || expr.callee.prop === "band") return mkNum(((on | 0) & (an | 0)) >>> 0);
            if (expr.callee.prop === "or" || expr.callee.prop === "bor") return mkNum(((on | 0) | (an | 0)) >>> 0);
            if (expr.callee.prop === "xor" || expr.callee.prop === "bxor") return mkNum(((on | 0) ^ (an | 0)) >>> 0);
          }
          return { ...expr, callee: { ...expr.callee, object: obj }, args, namedArgs };
        }
      }
      return { ...expr, callee: foldConstExpr(expr.callee, env, diagnostics), args, namedArgs };
    }
    default:
      return expr;
  }
}

function collectPatternBindings(pat: MatchPattern, out: Set<string>): void {
  if (pat.kind === "binding") out.add(pat.name);
  else if (pat.kind === "record") {
    for (const f of pat.fields) collectPatternBindings(f.pattern, out);
  } else if (pat.kind === "list") {
    for (const it of pat.items) collectPatternBindings(it, out);
    if (pat.rest) out.add(pat.rest);
  } else if (pat.kind === "or") {
    for (const p of pat.patterns) collectPatternBindings(p, out);
  }
}

function lowerConsts(prog: Program, diagnostics: Diagnostic[]): Program {
  const constDecls = prog.consts ?? [];
  if (constDecls.length === 0) return prog;

  const purity = analyzeFnPurity(prog);
  const hostFnNames = new Set((prog.hostFns ?? []).map((h) => h.name));
  const fnsByName = new Map(prog.fns.map((f) => [f.name, f]));
  const runtimeVars = new Set<string>([
    ...prog.vars.map((v) => v.name),
    ...prog.inputs.map((i) => i.name),
  ]);

  const constMap = new Map<string, Expr>();
  const priorCtVals = new Map<string, any>();
  const resolvedDecls: ConstDecl[] = [];
  for (const cd of constDecls) {
    const imp = findImpureInExpr(cd.value, purity, hostFnNames, runtimeVars);
    if (imp) {
      diagnostics.push({
        severity: "error",
        message: `Const '${cd.name}' initializer must be pure and compile-time constant: ${imp}`,
        span: cd.span,
      });
    }
    let folded = foldConstExpr(cd.value, constMap, diagnostics);
    const litVal = astLiteralToCtVal(folded);
    if (litVal !== undefined) {
      priorCtVals.set(cd.name, litVal);
    } else if (!imp) {
      const ct = tryEvalComptimeConst({ ...cd, value: folded }, priorCtVals, fnsByName, purity.pureFns);
      if (ct.ok) {
        folded = ct.expr;
        priorCtVals.set(cd.name, ct.val);
      } else {
        // Report compile-time failure when calling user functions or evaluating typed arrays/quantifiers
        const usesComptimeConstruct = (e: Expr): boolean => {
          if (e.kind === "call" && e.callee.kind === "ident" && fnsByName.has(e.callee.name)) return true;
          if (e.kind === "typed_array" || e.kind === "quantifier") return true;
          if (e.kind === "binary") return usesComptimeConstruct(e.left) || usesComptimeConstruct(e.right);
          if (e.kind === "unary") return usesComptimeConstruct(e.expr);
          if (e.kind === "ternary") return usesComptimeConstruct(e.cond) || usesComptimeConstruct(e.thenExpr) || usesComptimeConstruct(e.elseExpr);
          if (e.kind === "call") return e.args.some(usesComptimeConstruct);
          return false;
        };
        if (usesComptimeConstruct(folded)) {
          diagnostics.push({
            severity: "error",
            message: `Compile-time evaluation of const '${cd.name}' failed: ${ct.error}`,
            span: cd.span,
          });
        }
      }
    }
    constMap.set(cd.name, folded);
    resolvedDecls.push({ ...cd, value: folded });
  }

  const substExpr = (e: Expr, shadowed: Set<string>): Expr => {
    switch (e.kind) {
      case "ident":
        if (!shadowed.has(e.name) && constMap.has(e.name)) return constMap.get(e.name)!;
        return e;
      case "prop": {
        if (e.object.kind === "ident" && !shadowed.has(e.object.name)) {
          const q = `${e.object.name}.${e.prop}`;
          if (constMap.has(q)) return constMap.get(q)!;
        }
        return { ...e, object: substExpr(e.object, shadowed) };
      }
      case "string":
        return { ...e, parts: e.parts.map((p) => (p.kind === "expr" ? { kind: "expr", expr: substExpr(p.expr, shadowed) } : p)) };
      case "shell":
        return { ...e, parts: e.parts.map((p) => (p.kind === "expr" ? { kind: "expr", expr: substExpr(p.expr, shadowed) } : p)) };
      case "list":
        return { ...e, items: e.items.map((it) => substExpr(it, shadowed)) };
      case "spread":
      case "try":
      case "try_propagate":
        return { ...e, expr: substExpr(e.expr, shadowed) };
      case "unary":
        return { ...e, expr: substExpr(e.expr, shadowed) };
      case "binary":
        return { ...e, left: substExpr(e.left, shadowed), right: substExpr(e.right, shadowed) };
      case "range":
        return { ...e, start: substExpr(e.start, shadowed), end: substExpr(e.end, shadowed) };
      case "quantifier": {
        const sub = new Set(shadowed);
        sub.add(e.iterVar);
        return { ...e, domain: substExpr(e.domain, shadowed), body: substExpr(e.body, sub) };
      }
      case "ternary":
        return { ...e, cond: substExpr(e.cond, shadowed), thenExpr: substExpr(e.thenExpr, shadowed), elseExpr: substExpr(e.elseExpr, shadowed) };
      case "record":
        return { ...e, entries: e.entries.map((en) => ({ ...en, value: substExpr(en.value, shadowed) })) };
      case "struct_lit":
        return { ...e, entries: e.entries.map((en) => ({ ...en, value: substExpr(en.value, shadowed) })) };
      case "struct_with":
        return { ...e, base: substExpr(e.base, shadowed), entries: e.entries.map((en) => ({ ...en, value: substExpr(en.value, shadowed) })) };
      case "typed_array":
        return {
          ...e,
          sizeExpr: e.sizeExpr ? substExpr(e.sizeExpr, shadowed) : undefined,
          fillExpr: e.fillExpr ? substExpr(e.fillExpr, shadowed) : undefined,
          capExpr: e.capExpr ? substExpr(e.capExpr, shadowed) : undefined,
        };
      case "index":
        return { ...e, object: substExpr(e.object, shadowed), index: substExpr(e.index, shadowed) };
      case "call":
        return {
          ...e,
          callee: substExpr(e.callee, shadowed),
          args: e.args.map((a) => substExpr(a, shadowed)),
          namedArgs: e.namedArgs.map((na) => ({ ...na, value: substExpr(na.value, shadowed) })),
        };
      case "lambda": {
        const next = new Set(shadowed);
        for (const p of e.params) next.add(p);
        return { ...e, body: substExpr(e.body, next) };
      }
      case "pipe": {
        const left = substExpr(e.left, shadowed);
        const st = e.stage;
        if (st.kind === "verb") {
          return {
            ...e,
            left,
            stage: {
              ...st,
              args: st.args.map((a) => substExpr(a, shadowed)),
              namedArgs: st.namedArgs.map((na) => ({ ...na, value: substExpr(na.value, shadowed) })),
            },
          };
        }
        if (st.kind === "lambda") {
          const next = new Set(shadowed);
          for (const p of st.params) next.add(p);
          return { ...e, left, stage: { ...st, body: substExpr(st.body, next) } };
        }
        return {
          ...e,
          left,
          stage: { ...st, parts: st.parts.map((p) => (p.kind === "expr" ? { kind: "expr", expr: substExpr(p.expr, shadowed) } : p)) },
        };
      }
      case "match":
        return {
          ...e,
          subject: substExpr(e.subject, shadowed),
          arms: e.arms.map((arm) => {
            const next = new Set(shadowed);
            collectPatternBindings(arm.pattern, next);
            return {
              ...arm,
              guard: arm.guard ? substExpr(arm.guard, next) : undefined,
              body: substStmts(arm.body, next),
            };
          }),
        };
      case "cd":
        return { ...e, dir: substExpr(e.dir, shadowed), body: substStmts(e.body, new Set(shadowed)) };
      case "transact":
      case "try_block":
      case "with_ctx":
        return { ...e, body: substStmts(e.body, new Set(shadowed)) };
      case "within":
        return {
          ...e,
          budget: e.budget.map((b) => ({ ...b, value: substExpr(b.value, shadowed) })),
          body: substStmts(e.body, new Set(shadowed)),
        };
      case "concurrent_expr":
        return {
          ...e,
          branches: e.branches.map((b) => ({ ...b, expr: substExpr(b.expr, shadowed) })),
        };
      case "start":
        return {
          ...e,
          inputs: e.inputs ? substExpr(e.inputs, shadowed) : undefined,
          withOpts: e.withOpts?.map((o) => ({ ...o, value: substExpr(o.value, shadowed) })),
        };
      default:
        return e;
    }
  };

  const substStmts = (stmts: Stmt[], shadowed: Set<string>): Stmt[] => {
    if (!stmts || stmts.length === 0) return stmts;
    const out: Stmt[] = [];
    for (const s of stmts) {
      switch (s.kind) {
        case "assign": {
          if (!shadowed.has(s.name) && constMap.has(s.name)) {
            diagnostics.push({
              severity: "error",
              message: `Cannot reassign constant '${s.name}'`,
              span: s.span,
            });
          }
          const value = substExpr(s.value, shadowed);
          shadowed.add(s.name);
          out.push({ ...s, value });
          break;
        }
        case "index_assign":
          out.push({ ...s, target: substExpr(s.target, shadowed), index: substExpr(s.index, shadowed), value: substExpr(s.value, shadowed) });
          break;
        case "var":
          shadowed.add(s.decl.name);
          out.push({ ...s, decl: { ...s.decl, init: substExpr(s.decl.init, shadowed) } });
          break;
        case "transition":
          out.push({ ...s, target: { ...s.target, args: s.target.args.map((a) => substExpr(a, shadowed)) } });
          break;
        case "emit":
          out.push({ ...s, args: s.args.map((a) => substExpr(a, shadowed)) });
          break;
        case "return":
          out.push({ ...s, value: s.value ? substExpr(s.value, shadowed) : undefined });
          break;
        case "if":
          out.push({
            ...s,
            cond: substExpr(s.cond, shadowed),
            thenBranch: substStmts(s.thenBranch, new Set(shadowed)),
            elseBranch: substStmts(s.elseBranch, new Set(shadowed)),
          });
          break;
        case "for": {
          const iterable = substExpr(s.iterable, shadowed);
          const next = new Set(shadowed);
          next.add(s.iterVar);
          out.push({ ...s, iterable, body: substStmts(s.body, next) });
          break;
        }
        case "repeat":
          out.push({
            ...s,
            body: s.body ? substStmts(s.body, new Set(shadowed)) : undefined,
            args: s.args?.map((a) => substExpr(a, shadowed)),
            until: s.until ? substExpr(s.until, shadowed) : undefined,
            max: s.max ? substExpr(s.max, shadowed) : undefined,
            fallback: s.fallback ? { ...s.fallback, args: s.fallback.args.map((a) => substExpr(a, shadowed)) } : undefined,
            fallbackBlock: s.fallbackBlock ? substStmts(s.fallbackBlock, new Set(shadowed)) : undefined,
          });
          break;
        case "until":
          out.push({ ...s, cond: substExpr(s.cond, shadowed) });
          break;
        case "assert":
          out.push({ ...s, cond: substExpr(s.cond, shadowed), message: s.message ? substExpr(s.message, shadowed) : undefined });
          break;
        case "struct_inv_check":
          out.push({ ...s, cond: substExpr(s.cond, shadowed) });
          break;
        case "defer":
          out.push({ ...s, body: substStmts(s.body, new Set(shadowed)) });
          break;
        case "rollback":
          out.push({ ...s, reason: s.reason ? substExpr(s.reason, shadowed) : undefined });
          break;
        case "expr":
          out.push({ ...s, expr: substExpr(s.expr, shadowed) });
          break;
        default:
          out.push(s);
      }
    }
    return out;
  };

  const rootShadow = new Set<string>();
  for (const inp of prog.inputs) rootShadow.add(inp.name);
  for (const v of prog.vars) rootShadow.add(v.name);

  return {
    ...prog,
    consts: resolvedDecls,
    vars: prog.vars.map((v) => ({ ...v, init: substExpr(v.init, new Set()) })),
    fns: prog.fns.map((fn) => {
      const sh = new Set(fn.params.map((p) => p.name));
      return {
        ...fn,
        params: fn.params.map((p) => ({ ...p, defaultExpr: p.defaultExpr ? substExpr(p.defaultExpr, new Set()) : undefined })),
        body: substStmts(fn.body, sh),
      };
    }),
    views: prog.views.map((vw) => {
      const sh = new Set(rootShadow);
      for (const p of vw.params) sh.add(p.name);
      return { ...vw, body: substStmts(vw.body, sh) };
    }),
    invariants: prog.invariants.map((e) => substExpr(e, rootShadow)),
    eventuallyProps: prog.eventuallyProps.map((e) => substExpr(e, rootShadow)),
    ensures: prog.ensures.map((e) => substExpr(e, rootShadow)),
    globalOnHandlers: prog.globalOnHandlers.map((h) => {
      const sh = new Set(rootShadow);
      for (const p of h.params) sh.add(p);
      return {
        ...h,
        guard: h.guard ? substExpr(h.guard, sh) : undefined,
        action: substStmts(h.action, sh),
        target: h.target ? { ...h.target, args: h.target.args.map((a) => substExpr(a, sh)) } : undefined,
      };
    }),
    globalTimers: prog.globalTimers.map((tm) => ({
      ...tm,
      guard: tm.guard ? substExpr(tm.guard, new Set(rootShadow)) : undefined,
      action: substStmts(tm.action, new Set(rootShadow)),
      target: tm.target ? { ...tm.target, args: tm.target.args.map((a) => substExpr(a, rootShadow)) } : undefined,
    })),
    states: prog.states.map((st) => {
      const stSh = new Set(rootShadow);
      for (const p of st.params) stSh.add(p.name);
      for (const v of st.vars) stSh.add(v.name);
      return {
        ...st,
        vars: st.vars.map((v) => ({ ...v, init: substExpr(v.init, new Set(rootShadow)) })),
        entry: substStmts(st.entry, new Set(stSh)),
        exit: substStmts(st.exit, new Set(stSh)),
        body: substStmts(st.body, new Set(stSh)),
        onHandlers: st.onHandlers.map((h) => {
          const sh = new Set(stSh);
          for (const p of h.params) sh.add(p);
          return {
            ...h,
            guard: h.guard ? substExpr(h.guard, sh) : undefined,
            action: substStmts(h.action, sh),
            target: h.target ? { ...h.target, args: h.target.args.map((a) => substExpr(a, sh)) } : undefined,
          };
        }),
        timers: st.timers.map((tm) => ({
          ...tm,
          guard: tm.guard ? substExpr(tm.guard, new Set(stSh)) : undefined,
          action: substStmts(tm.action, new Set(stSh)),
          target: tm.target ? { ...tm.target, args: tm.target.args.map((a) => substExpr(a, stSh)) } : undefined,
        })),
      };
    }),
    topStmts: substStmts(prog.topStmts, new Set(rootShadow)),
    tests: prog.tests.map((t) => ({ ...t, body: substStmts(t.body, new Set()) })),
  };
}

/**
 * Synthesizes native inline binary codec helpers (`FrameName.encode(rec)`, `FrameName.tryDecode(buf)`,
 * `FrameName.decode(buf)`) for every declared `frame FrameName { ... }` in the program.
 * Runs at 100% native speed across Safe WASM, Fast i64 WASM, and LLVM Native!
 */
function synthesizeFrameCodecs(prog: Program): Program {
  if (!prog.frames || prog.frames.length === 0) return prog;
  const frameNames = new Set(prog.frames.map((f) => f.name));
  // Tree-shake synthesized frame codecs: only synthesize `.encode` / `.tryDecode` / `.decode` methods
  // that are actually referenced in the program (keeps doc-only frames zero-overhead in .wasm!).
  const needed = new Set<string>();
  const scanE = (e: Expr | undefined): void => {
    if (!e) return;
    switch (e.kind) {
      case "call":
        if (e.callee.kind === "prop" && e.callee.object.kind === "ident" && frameNames.has(e.callee.object.name)) {
          const m = e.callee.prop;
          if (m === "encode" || m === "tryDecode" || m === "decode") {
            needed.add(`${e.callee.object.name}__${m}`);
            if (m === "decode") needed.add(`${e.callee.object.name}__tryDecode`);
          }
        }
        scanE(e.callee);
        for (const a of e.args) scanE(a);
        for (const na of e.namedArgs) scanE(na.value);
        break;
      case "pipe":
        scanE(e.left);
        if (e.stage.kind === "verb") {
          const dot = e.stage.name.indexOf(".");
          if (dot > 0) {
            const fn0 = e.stage.name.slice(0, dot);
            const m = e.stage.name.slice(dot + 1);
            if (frameNames.has(fn0) && (m === "encode" || m === "tryDecode" || m === "decode")) {
              needed.add(`${fn0}__${m}`);
              if (m === "decode") needed.add(`${fn0}__tryDecode`);
            }
          }
          for (const a of e.stage.args) scanE(a);
          for (const na of e.stage.namedArgs) scanE(na.value);
        } else if (e.stage.kind === "lambda") {
          scanE(e.stage.body);
        } else {
          for (const p of e.stage.parts) if (p.kind === "expr") scanE(p.expr);
        }
        break;
      case "prop": scanE(e.object); break;
      case "index": scanE(e.object); scanE(e.index); break;
      case "binary": scanE(e.left); scanE(e.right); break;
      case "unary": case "try": case "try_propagate": case "spread": scanE(e.expr); break;
      case "ternary": scanE(e.cond); scanE(e.thenExpr); scanE(e.elseExpr); break;
      case "range": scanE(e.start); scanE(e.end); break;
      case "quantifier": scanE(e.domain); scanE(e.body); break;
      case "list": for (const it of e.items) scanE(it); break;
      case "record": for (const en of e.entries) scanE(en.value); break;
      case "struct_lit": for (const en of e.entries) scanE(en.value); break;
      case "struct_with": scanE(e.base); for (const en of e.entries) scanE(en.value); break;
      case "string": case "shell": for (const p of e.parts) if (p.kind === "expr") scanE(p.expr); break;
      case "lambda": scanE(e.body); break;
      case "match":
        scanE(e.subject);
        for (const arm of e.arms) { scanE(arm.guard); scanS(arm.body); }
        break;
      case "cd": scanE(e.dir); scanS(e.body); break;
      case "transact": case "try_block": case "with_ctx": scanS(e.body); break;
      case "within": for (const b of e.budget) scanE(b.value); scanS(e.body); break;
      case "concurrent_expr": for (const b of e.branches) scanE(b.expr); break;
      case "typed_array": scanE(e.sizeExpr); scanE(e.fillExpr); scanE(e.capExpr); break;
      case "start": scanE(e.inputs); for (const o of e.withOpts ?? []) scanE(o.value); break;
    }
  };
  const scanS = (stmts: Stmt[] | undefined): void => {
    if (!stmts) return;
    for (const s of stmts) {
      switch (s.kind) {
        case "assign": scanE(s.value); break;
        case "index_assign": scanE(s.target); scanE(s.index); scanE(s.value); break;
        case "var": scanE(s.decl.init); break;
        case "transition": for (const a of s.target.args) scanE(a); break;
        case "emit": for (const a of s.args) scanE(a); break;
        case "return": scanE(s.value); break;
        case "if": scanE(s.cond); scanS(s.thenBranch); scanS(s.elseBranch); break;
        case "for": scanE(s.iterable); scanS(s.body); break;
        case "repeat":
          scanS(s.body); scanE(s.until); scanE(s.max); scanS(s.fallbackBlock);
          for (const a of s.args ?? []) scanE(a);
          for (const a of s.fallback?.args ?? []) scanE(a);
          break;
        case "until": scanE(s.cond); break;
        case "assert": scanE(s.cond); scanE(s.message); break;
        case "struct_inv_check": scanE(s.cond); break;
        case "defer": scanS(s.body); break;
        case "rollback": scanE(s.reason); break;
        case "expr": scanE(s.expr); break;
      }
    }
  };
  for (const v of prog.vars) scanE(v.init);
  for (const fn of prog.fns) { for (const p of fn.params) scanE(p.defaultExpr); scanS(fn.body); }
  for (const vw of prog.views) scanS(vw.body);
  for (const e of prog.invariants) scanE(e);
  for (const e of prog.eventuallyProps) scanE(e);
  for (const e of prog.ensures) scanE(e);
  for (const h of prog.globalOnHandlers) { scanE(h.guard); scanS(h.action); }
  for (const tm of prog.globalTimers) { scanE(tm.guard); scanS(tm.action); }
  for (const st of prog.states) {
    for (const v of st.vars) scanE(v.init);
    scanS(st.entry); scanS(st.exit); scanS(st.body);
    for (const h of st.onHandlers) { scanE(h.guard); scanS(h.action); }
    for (const tm of st.timers) { scanE(tm.guard); scanS(tm.action); }
  }
  scanS(prog.topStmts);
  for (const t of prog.tests) scanS(t.body);

  if (needed.size === 0) return prog;
  const existing = new Set(prog.fns.map((f) => f.name));
  const synthFns: FnDecl[] = [];

  for (const fr of prog.frames) {
    const encName = `${fr.name}__encode`;
    const tryDecName = `${fr.name}__tryDecode`;
    const decName = `${fr.name}__decode`;
    const wantEnc = needed.has(encName) && !existing.has(encName);
    const wantTryDec = needed.has(tryDecName) && !existing.has(tryDecName);
    const wantDec = needed.has(decName) && !existing.has(decName);
    if (!wantEnc && !wantTryDec && !wantDec) continue;

    // Identify any `bytes[lenField]` length dependencies so `encode` auto-derives `lenField` from `payload.len` if omitted!
    const lenFieldToPayload = new Map<string, string>();
    for (const f of fr.fields) {
      const m = /^bytes\[([A-Za-z_][A-Za-z0-9_]*)\]$/.exec(f.type);
      if (m) lenFieldToPayload.set(m[1], f.name);
    }

    // Build `encode(rec)` body
    const encLines: string[] = [];
    let fixedHeaderBytes = 0;
    let bitAcc = 0;
    for (const f of fr.fields) {
      const bm = /^u(\d+)$/.exec(f.type);
      if (bm && Number(bm[1]) < 8) {
        bitAcc += Number(bm[1]);
        if (bitAcc >= 8) { fixedHeaderBytes += Math.floor(bitAcc / 8); bitAcc %= 8; }
      } else {
        if (bitAcc > 0) { fixedHeaderBytes += 1; bitAcc = 0; }
        if (f.type === "u8") fixedHeaderBytes += 1;
        else if (f.type === "u16be" || f.type === "u16le") fixedHeaderBytes += 2;
        else if (f.type === "u24be" || f.type === "u24le") fixedHeaderBytes += 3;
        else if (f.type === "u32be" || f.type === "u32le") fixedHeaderBytes += 4;
      }
    }
    if (bitAcc > 0) fixedHeaderBytes += 1;

    const payloadVars: string[] = [];
    for (const f of fr.fields) {
      if (/^bytes\[/.test(f.type)) {
        const pv = `__p_${f.name}`;
        payloadVars.push(pv);
        encLines.push(`  ${pv} = rec.has("${f.name}") && rec["${f.name}"] != null ? rec["${f.name}"] : u8[](cap: 0)`);
      }
    }
    const capExpr = payloadVars.length > 0 ? `${fixedHeaderBytes} + ${payloadVars.map((p) => `${p}.len`).join(" + ")}` : `${fixedHeaderBytes}`;
    encLines.push(`  bb = bytes.builder(cap: ${capExpr})`);

    let curBitBufExpr = "";
    let curBits = 0;
    const flushEncBits = () => {
      if (curBits > 0) {
        const shifted = curBits < 8 ? `(${curBitBufExpr}).shl(${8 - curBits})` : curBitBufExpr;
        encLines.push(`  bb.push.byte((${shifted}).band(255))`);
        curBitBufExpr = "";
        curBits = 0;
      }
    };

    for (const f of fr.fields) {
      const bm = /^u(\d+)$/.exec(f.type);
      const valExpr = lenFieldToPayload.has(f.name)
        ? `(rec.has("${f.name}") && rec["${f.name}"] != null ? int(rec["${f.name}"]) : __p_${lenFieldToPayload.get(f.name)!}.len)`
        : `(rec.has("${f.name}") && rec["${f.name}"] != null ? int(rec["${f.name}"]) : 0)`;
      if (bm && Number(bm[1]) < 8) {
        const bits = Number(bm[1]);
        const mask = (1 << bits) - 1;
        const part = `(${valExpr}).band(${mask})`;
        curBitBufExpr = curBits === 0 ? part : `(${curBitBufExpr}).shl(${bits}).bor(${part})`;
        curBits += bits;
        if (curBits === 8) flushEncBits();
        continue;
      }
      flushEncBits();
      if (f.type === "u8") {
        encLines.push(`  bb.push.byte(${valExpr})`);
      } else if (["u16be", "u16le", "u24be", "u24le", "u32be", "u32le"].includes(f.type)) {
        encLines.push(`  bb.push.${f.type}(${valExpr})`);
      } else if (/^bytes\[/.test(f.type)) {
        encLines.push(`  bb.extend(__p_${f.name})`);
      }
    }
    flushEncBits();
    encLines.push(`  return bb.bytes()`);

    // Build `tryDecode(buf)` body
    const decLines: string[] = [];
    decLines.push(`  off = 0`);
    let decBitPos = 0;
    let decBitByteVar = "";
    const flushDecBits = () => {
      if (decBitPos > 0) {
        decBitPos = 0;
        decBitByteVar = "";
      }
    };
    const fieldBindings: string[] = [];
    for (const f of fr.fields) {
      const fv = `__f_${f.name}`;
      fieldBindings.push(`${f.name}: ${fv}`);
      const bm = /^u(\d+)$/.exec(f.type);
      if (bm && Number(bm[1]) < 8) {
        const bits = Number(bm[1]);
        const mask = (1 << bits) - 1;
        if (decBitPos === 0) {
          decBitByteVar = `__bb_${f.name}`;
          decLines.push(`  if buf.len < off + 1 { return { status: "needMore" } }`);
          decLines.push(`  ${decBitByteVar} = int(buf[off])`);
          decLines.push(`  off += 1`);
        }
        const shift = 8 - decBitPos - bits;
        decLines.push(`  ${fv} = ${shift > 0 ? `${decBitByteVar}.shr(${shift}).band(${mask})` : `${decBitByteVar}.band(${mask})`}`);
        decBitPos += bits;
        if (decBitPos >= 8) flushDecBits();
        continue;
      }
      flushDecBits();
      if (f.type === "u8") {
        decLines.push(`  if buf.len < off + 1 { return { status: "needMore" } }`);
        decLines.push(`  ${fv} = int(buf[off])`);
        decLines.push(`  off += 1`);
      } else if (f.type === "u16be" || f.type === "u16le") {
        decLines.push(`  if buf.len < off + 2 { return { status: "needMore" } }`);
        decLines.push(`  ${fv} = buf.${f.type}(off)`);
        decLines.push(`  off += 2`);
      } else if (f.type === "u24be" || f.type === "u24le") {
        decLines.push(`  if buf.len < off + 3 { return { status: "needMore" } }`);
        decLines.push(`  ${fv} = buf.${f.type}(off)`);
        decLines.push(`  off += 3`);
      } else if (f.type === "u32be" || f.type === "u32le") {
        decLines.push(`  if buf.len < off + 4 { return { status: "needMore" } }`);
        decLines.push(`  ${fv} = buf.${f.type}(off)`);
        decLines.push(`  off += 4`);
      } else {
        const bmBytes = /^bytes\[([A-Za-z_][A-Za-z0-9_]*)\]$/.exec(f.type);
        if (bmBytes) {
          const lf = `__f_${bmBytes[1]}`;
          decLines.push(`  if buf.len < off + ${lf} { return { status: "needMore" } }`);
          decLines.push(`  ${fv} = buf.slice(off, off + ${lf})`);
          decLines.push(`  off += ${lf}`);
        } else {
          decLines.push(`  ${fv} = u8[](cap: 0)`);
        }
      }
    }
    decLines.push(`  return { status: "ok", frame: { ${fieldBindings.join(", ")} }, consumed: off }`);

    const srcParts: string[] = [];
    if (wantEnc) {
      srcParts.push(`fn ${encName}(rec: record): u8[] {\n${encLines.join("\n")}\n}`);
    }
    if (wantTryDec) {
      srcParts.push(`fn ${tryDecName}(buf: u8[]): record {\n${decLines.join("\n")}\n}`);
    }
    if (wantDec) {
      srcParts.push(`fn ${decName}(buf: u8[]): record {\n  r = ${tryDecName}(buf)\n  return r.status == "ok" ? r.frame : null\n}`);
    }
    if (srcParts.length > 0) {
      const parsed = parse(srcParts.join("\n\n"));
      for (const fn of parsed.fns) {
        existing.add(fn.name);
        synthFns.push(fn);
      }
    }
  }

  if (synthFns.length === 0) return prog;
  return { ...prog, fns: [...synthFns, ...prog.fns] };
}

/**
 * Validates and lowers nominal `bitset Name [: u8|u16|u32] { flag1, flag2, ... }` types into
 * zero-overhead packed integer bitmask operations (`math.band`, `math.bor`, `popcnt`) so
 * Safe WASM, Fast i64 WASM, LLVM Native, `verifyWasm`, Z3, TLA+, and Lean 4 share 100% parity.
 */
function lowerBitsets(prog: Program, diagnostics: Diagnostic[]): Program {
  const bitsets = prog.bitsets ?? [];
  if (bitsets.length === 0) return prog;

  const bsMap = new Map<string, BitsetDecl>();
  const existingTypeNames = new Set<string>([
    ...(prog.enums ?? []).map((e) => e.name),
    ...(prog.structs ?? []).map((s) => s.name),
  ]);

  for (const bs of bitsets) {
    if (bsMap.has(bs.name) || existingTypeNames.has(bs.name)) {
      diagnostics.push({ severity: "error", message: `Duplicate type declaration '${bs.name}'`, span: bs.span });
      continue;
    }
    const maxBit =
      bs.backingType === "u8" ? 7 : bs.backingType === "u16" ? 15 : 30;
    if (bs.flags.length === 0) {
      diagnostics.push({ severity: "error", message: `Bitset '${bs.name}' must declare at least one flag`, span: bs.span });
    }
    const seen = new Set<string>();
    for (const f of bs.flags) {
      if (seen.has(f.name)) {
        diagnostics.push({ severity: "error", message: `Duplicate flag '${f.name}' in bitset '${bs.name}'`, span: f.span });
      }
      if (f.name === "ALL" || f.name === "NONE") {
        diagnostics.push({ severity: "error", message: `Flag name '${f.name}' is reserved in bitset '${bs.name}'`, span: f.span });
      }
      if (f.bit < 0 || f.bit > maxBit) {
        diagnostics.push({
          severity: "error",
          message: `Bit index ${f.bit} for flag '${f.name}' in bitset '${bs.name}' exceeds backing width (0..${maxBit})`,
          span: f.span,
        });
      }
      seen.add(f.name);
    }
    bsMap.set(bs.name, bs);
  }

  const mathCall = (fn: "band" | "bor", a: Expr, b: Expr, span: Span): Expr => ({
    kind: "call",
    callee: { kind: "prop", object: { kind: "ident", name: "math", span }, prop: fn, span },
    args: [a, b],
    namedArgs: [],
    span,
  });

  const intLit = (value: number, span: Span): Expr => ({ kind: "int", value, span });

  // Track fn/view return types and struct field types so `r = mk(); r.flag` and `h.flags.flag` resolve seamlessly
  const fnReturnBitset = new Map<string, BitsetDecl>();
  const fnReturnStruct = new Map<string, string>();
  const structFieldBitset = new Map<string, Map<string, BitsetDecl>>();
  const structFieldStruct = new Map<string, Map<string, string>>();
  const structNames = new Set((prog.structs ?? []).map((s) => s.name));
  for (const st of prog.structs ?? []) {
    const bm = new Map<string, BitsetDecl>();
    const sm = new Map<string, string>();
    for (const f of st.fields) {
      const tn = (f.typeName ?? "").replace(/\?$/, "").trim();
      if (bsMap.has(tn)) bm.set(f.name, bsMap.get(tn)!);
      else if (structNames.has(tn)) sm.set(f.name, tn);
    }
    if (bm.size > 0) structFieldBitset.set(st.name, bm);
    if (sm.size > 0) structFieldStruct.set(st.name, sm);
  }
  for (const fn of prog.fns) {
    const rt = (fn.returnType ?? "").replace(/\?$/, "").trim();
    if (bsMap.has(rt)) fnReturnBitset.set(fn.name, bsMap.get(rt)!);
    else if (structNames.has(rt)) fnReturnStruct.set(fn.name, rt);
  }
  for (const vw of prog.views) {
    const rt = (vw.typeName ?? "").replace(/\?$/, "").trim();
    if (bsMap.has(rt)) fnReturnBitset.set(vw.name, bsMap.get(rt)!);
    else if (structNames.has(rt)) fnReturnStruct.set(vw.name, rt);
  }

  type ScopeEntry = BitsetDecl | string; // BitsetDecl for bitset vars, string for struct type names
  const getBs = (name: string, scope: Map<string, ScopeEntry>): BitsetDecl | undefined => {
    const v = scope.get(name);
    return v && typeof v !== "string" ? v : undefined;
  };
  const getSt = (name: string, scope: Map<string, ScopeEntry>): string | undefined => {
    const v = scope.get(name);
    return typeof v === "string" ? v : undefined;
  };

  const inferStruct = (expr: Expr, scope: Map<string, ScopeEntry>): string | undefined => {
    if (expr.kind === "struct_lit" && structNames.has(expr.structName)) return expr.structName;
    if (expr.kind === "struct_with") return inferStruct(expr.base, scope);
    if (expr.kind === "ident") return getSt(expr.name, scope);
    if (expr.kind === "prop") {
      const parent = inferStruct(expr.object, scope);
      if (parent) return structFieldStruct.get(parent)?.get(expr.prop);
    }
    if (expr.kind === "call" && expr.callee.kind === "ident") {
      return fnReturnStruct.get(expr.callee.name);
    }
    return undefined;
  };

  const inferBitset = (expr: Expr, scope: Map<string, ScopeEntry>): BitsetDecl | undefined => {
    if (expr.kind === "struct_lit" && bsMap.has(expr.structName)) return bsMap.get(expr.structName);
    if (expr.kind === "ident") return getBs(expr.name, scope);
    if (expr.kind === "prop") {
      if (expr.object.kind === "ident" && bsMap.has(expr.object.name)) {
        return bsMap.get(expr.object.name);
      }
      const stName = inferStruct(expr.object, scope);
      if (stName) return structFieldBitset.get(stName)?.get(expr.prop);
    }
    if (expr.kind === "call") {
      if (expr.callee.kind === "ident") {
        const retBs = fnReturnBitset.get(expr.callee.name);
        if (retBs) return retBs;
      }
      if (expr.callee.kind === "prop" && (expr.callee.prop === "clear" || expr.callee.prop === "fill")) {
        return inferBitset(expr.callee.object, scope);
      }
    }
    return undefined;
  };

  // Seed root scope with inputs and durable root vars
  const rootScope = new Map<string, ScopeEntry>();
  for (const inp of prog.inputs) {
    if (inp.typeName && bsMap.has(inp.typeName)) rootScope.set(inp.name, bsMap.get(inp.typeName)!);
    else if (inp.typeName && structNames.has(inp.typeName)) rootScope.set(inp.name, inp.typeName);
  }
  for (const v of prog.vars) {
    if (v.typeName && bsMap.has(v.typeName)) {
      rootScope.set(v.name, bsMap.get(v.typeName)!);
    } else if (v.typeName && structNames.has(v.typeName)) {
      rootScope.set(v.name, v.typeName);
    } else {
      const inf = inferBitset(v.init, rootScope);
      if (inf) rootScope.set(v.name, inf);
      else {
        const sinf = inferStruct(v.init, rootScope);
        if (sinf) rootScope.set(v.name, sinf);
      }
    }
  }

  const lowerExpr = (e: Expr, scope: Map<string, ScopeEntry>): Expr => {
    switch (e.kind) {
      case "struct_lit": {
        const bs = bsMap.get(e.structName);
        if (!bs) {
          return { ...e, entries: e.entries.map((en) => ({ ...en, value: lowerExpr(en.value, scope) })) };
        }
        let constMask = 0;
        const dynMasks: Expr[] = [];
        for (const en of e.entries) {
          const flag = bs.flags.find((f) => f.name === en.key);
          if (!flag) {
            const hint = closestName(en.key, bs.flags.map((f) => f.name));
            diagnostics.push({
              severity: "error",
              message: `Unknown flag '${en.key}' in bitset '${bs.name}'${hint ? `. Did you mean '${hint}'?` : ""} (valid flags: ${bs.flags.map((f) => f.name).join(", ")})`,
              span: e.span,
            });
            continue;
          }
          const lv = lowerExpr(en.value, scope);
          if (lv.kind === "bool") {
            if (lv.value) constMask |= flag.mask;
          } else {
            dynMasks.push({
              kind: "ternary",
              cond: lv,
              thenExpr: intLit(flag.mask, e.span),
              elseExpr: intLit(0, e.span),
              span: e.span,
            });
          }
        }
        let acc: Expr = intLit(constMask, e.span);
        for (const dm of dynMasks) {
          acc = constMask === 0 && acc.kind === "int" && acc.value === 0 ? dm : mathCall("bor", acc, dm, e.span);
        }
        return acc;
      }

      case "prop": {
        // Static constant: `Ready.ALL`, `Ready.NONE`, `Ready.ramClean`
        if (e.object.kind === "ident" && bsMap.has(e.object.name) && !scope.has(e.object.name)) {
          const bs = bsMap.get(e.object.name)!;
          if (e.prop === "ALL") return intLit(bs.allMask, e.span);
          if (e.prop === "NONE") return intLit(0, e.span);
          const flag = bs.flags.find((f) => f.name === e.prop);
          if (flag) return intLit(flag.mask, e.span);
          const hint = closestName(e.prop, [...bs.flags.map((f) => f.name), "ALL", "NONE"]);
          diagnostics.push({
            severity: "error",
            message: `Unknown flag '${e.prop}' on bitset '${bs.name}'${hint ? `. Did you mean '${hint}'?` : ""} (valid: ${bs.flags.map((f) => f.name).join(", ")}, ALL, NONE)`,
            span: e.span,
          });
          return intLit(0, e.span);
        }
        // Instance flag read: `ready.ramClean` -> `math.band(ready, mask) != 0`
        const bs = inferBitset(e.object, scope);
        if (bs) {
          const flag = bs.flags.find((f) => f.name === e.prop);
          if (flag) {
            const obj = lowerExpr(e.object, scope);
            return {
              kind: "binary",
              op: "!=",
              left: mathCall("band", obj, intLit(flag.mask, e.span), e.span),
              right: intLit(0, e.span),
              span: e.span,
            };
          }
          const bitsetMethods = ["all", "any", "none", "clear", "fill", "count", "raw", "has"];
          if (bitsetMethods.includes(e.prop)) {
            const sig = e.prop === "has" ? "has(mask)" : `${e.prop}()`;
            diagnostics.push({
              severity: "error",
              message: `'${e.prop}' is a method on bitset '${bs.name}', not a flag property. Call '${sig}' with parentheses.`,
              span: e.span,
            });
          } else {
            const hint = closestName(e.prop, bs.flags.map((f) => f.name));
            diagnostics.push({
              severity: "error",
              message: `Unknown flag '${e.prop}' on bitset '${bs.name}'${hint ? `. Did you mean '${hint}'?` : ""} (valid flags: ${bs.flags.map((f) => f.name).join(", ")})`,
              span: e.span,
            });
          }
          return { kind: "bool", value: false, span: e.span };
        }
        return { ...e, object: lowerExpr(e.object, scope) };
      }

      case "call": {
        if (e.callee.kind === "prop") {
          const bs = inferBitset(e.callee.object, scope);
          if (bs) {
            const m = e.callee.prop;
            const obj = lowerExpr(e.callee.object, scope);
            if (m === "all" && e.args.length === 0) {
              return {
                kind: "binary",
                op: "==",
                left: mathCall("band", obj, intLit(bs.allMask, e.span), e.span),
                right: intLit(bs.allMask, e.span),
                span: e.span,
              };
            }
            if (m === "any" && e.args.length === 0) {
              return {
                kind: "binary",
                op: "!=",
                left: mathCall("band", obj, intLit(bs.allMask, e.span), e.span),
                right: intLit(0, e.span),
                span: e.span,
              };
            }
            if (m === "none" && e.args.length === 0) {
              return {
                kind: "binary",
                op: "==",
                left: mathCall("band", obj, intLit(bs.allMask, e.span), e.span),
                right: intLit(0, e.span),
                span: e.span,
              };
            }
            if (m === "clear" && e.args.length === 0) {
              return intLit(0, e.span);
            }
            if (m === "fill" && e.args.length === 0) {
              return intLit(bs.allMask, e.span);
            }
            if (m === "raw" && e.args.length === 0) {
              return obj;
            }
            if (m === "count" && e.args.length === 0) {
              return {
                kind: "call",
                callee: { kind: "prop", object: obj, prop: "popcnt", span: e.span },
                args: [],
                namedArgs: [],
                span: e.span,
              };
            }
            if (m === "has" && e.args.length === 1) {
              const maskExpr = lowerExpr(e.args[0], scope);
              return {
                kind: "binary",
                op: "==",
                left: mathCall("band", obj, maskExpr, e.span),
                right: maskExpr,
                span: e.span,
              };
            }
            const bitsetMethods = ["all", "any", "none", "clear", "fill", "count", "raw", "has"];
            if (bs.flags.some((f) => f.name === m)) {
              diagnostics.push({
                severity: "error",
                message: `'${m}' is a flag property on bitset '${bs.name}', not a method. Read it as '.${m}' without parentheses.`,
                span: e.span,
              });
            } else if (bitsetMethods.includes(m)) {
              diagnostics.push({
                severity: "error",
                message: `Bitset method '${bs.name}.${m}()' expects ${m === "has" ? "1 argument (mask)" : "0 arguments"}, got ${e.args.length}`,
                span: e.span,
              });
            } else {
              const hint = closestName(m, bitsetMethods);
              diagnostics.push({
                severity: "error",
                message: `Unknown method '${m}()' on bitset '${bs.name}'${hint ? `. Did you mean '${hint}()'?` : ""} (valid methods: all, any, none, clear, fill, count, raw, has)`,
                span: e.span,
              });
            }
            return intLit(0, e.span);
          }
        }
        return {
          ...e,
          callee: lowerExpr(e.callee, scope),
          args: e.args.map((a) => lowerExpr(a, scope)),
          namedArgs: e.namedArgs.map((na) => ({ ...na, value: lowerExpr(na.value, scope) })),
        };
      }

      case "unary":
        return { ...e, expr: lowerExpr(e.expr, scope) };
      case "binary":
        return { ...e, left: lowerExpr(e.left, scope), right: lowerExpr(e.right, scope) };
      case "ternary":
        return { ...e, cond: lowerExpr(e.cond, scope), thenExpr: lowerExpr(e.thenExpr, scope), elseExpr: lowerExpr(e.elseExpr, scope) };
      case "list":
        return { ...e, items: e.items.map((it) => lowerExpr(it, scope)) };
      case "record":
        return { ...e, entries: e.entries.map((en) => ({ ...en, value: lowerExpr(en.value, scope) })) };
      case "struct_with":
        return { ...e, base: lowerExpr(e.base, scope), entries: e.entries.map((en) => ({ ...en, value: lowerExpr(en.value, scope) })) };
      case "index":
        return { ...e, object: lowerExpr(e.object, scope), index: lowerExpr(e.index, scope) };
      case "spread":
      case "try":
      case "try_propagate":
        return { ...e, expr: lowerExpr(e.expr, scope) };
      case "string":
      case "shell":
        return { ...e, parts: e.parts.map((p) => (p.kind === "expr" ? { kind: "expr", expr: lowerExpr(p.expr, scope) } : p)) };
      case "range":
        return { ...e, start: lowerExpr(e.start, scope), end: lowerExpr(e.end, scope) };
      case "quantifier": {
        const sub = new Map(scope);
        sub.delete(e.iterVar);
        return { ...e, domain: lowerExpr(e.domain, scope), body: lowerExpr(e.body, sub) };
      }
      case "lambda": {
        const sub = new Map(scope);
        for (const p of e.params) sub.delete(p);
        return { ...e, body: lowerExpr(e.body, sub) };
      }
      case "pipe": {
        const left = lowerExpr(e.left, scope);
        const st = e.stage;
        if (st.kind === "verb") {
          return {
            ...e,
            left,
            stage: {
              ...st,
              args: st.args.map((a) => lowerExpr(a, scope)),
              namedArgs: st.namedArgs.map((na) => ({ ...na, value: lowerExpr(na.value, scope) })),
            },
          };
        }
        if (st.kind === "lambda") {
          const sub = new Map(scope);
          for (const p of st.params) sub.delete(p);
          return { ...e, left, stage: { ...st, body: lowerExpr(st.body, sub) } };
        }
        return {
          ...e,
          left,
          stage: { ...st, parts: st.parts.map((p) => (p.kind === "expr" ? { kind: "expr", expr: lowerExpr(p.expr, scope) } : p)) },
        };
      }
      case "match":
        return {
          ...e,
          subject: lowerExpr(e.subject, scope),
          arms: e.arms.map((arm) => ({
            ...arm,
            guard: arm.guard ? lowerExpr(arm.guard, scope) : undefined,
            body: lowerStmts(arm.body, new Map(scope)),
          })),
        };
      case "cd":
        return { ...e, dir: lowerExpr(e.dir, scope), body: lowerStmts(e.body, new Map(scope)) };
      case "transact":
      case "try_block":
      case "with_ctx":
      case "within":
        return { ...e, body: lowerStmts(e.body, new Map(scope)) };
      case "concurrent_expr":
        return { ...e, branches: e.branches.map((b) => ({ ...b, expr: lowerExpr(b.expr, scope) })) };
      default:
        return e;
    }
  };

  // Helper to combine consecutive constant bitset mutations on the same var into a single op:
  //   ready.clear(); ready.a = true; ready.b = true         -> ready = 3
  //   ready.c = false; ready.d = false                      -> ready = math.band(ready, mask)
  //   ready.a = true; ready.b = true                        -> ready = math.bor(ready, 3)
  //   ready.a = true; ready.c = false                       -> ready = math.bor(math.band(ready, clrMask), setMask)
  type PendingBitOp =
    | { kind: "const"; varName: string; bs: BitsetDecl; value: number; span: Span }
    | { kind: "delta"; varName: string; bs: BitsetDecl; setMask: number; clearMask: number; span: Span };

  const flushPending = (pending: PendingBitOp | null, out: Stmt[]): null => {
    if (!pending) return null;
    const { varName, bs, span } = pending;
    if (pending.kind === "const") {
      out.push({ kind: "assign", name: varName, op: "=", value: intLit(pending.value, span), span });
      return null;
    }
    const targetIdent: Expr = { kind: "ident", name: varName, span };
    const keepMask = bs.allMask & ~pending.clearMask;
    let expr: Expr = targetIdent;
    if (pending.clearMask !== 0) {
      expr = mathCall("band", expr, intLit(keepMask, span), span);
    }
    if (pending.setMask !== 0) {
      expr = mathCall("bor", expr, intLit(pending.setMask, span), span);
    }
    if (pending.clearMask === 0 && pending.setMask === 0) {
      return null;
    }
    out.push({ kind: "assign", name: varName, op: "=", value: expr, span });
    return null;
  };

  const lowerStmts = (stmts: Stmt[], scope: Map<string, ScopeEntry>): Stmt[] => {
    const out: Stmt[] = [];
    let pending: PendingBitOp | null = null;
    for (const s of stmts) {
      switch (s.kind) {
        case "var": {
          pending = flushPending(pending, out);
          const d = s.decl;
          if (d.typeName && bsMap.has(d.typeName)) {
            scope.set(d.name, bsMap.get(d.typeName)!);
          } else if (d.typeName && structNames.has(d.typeName)) {
            scope.set(d.name, d.typeName);
          } else {
            const inf = inferBitset(d.init, scope);
            if (inf) scope.set(d.name, inf);
            else {
              const sinf = inferStruct(d.init, scope);
              if (sinf) scope.set(d.name, sinf);
            }
          }
          out.push({ ...s, decl: { ...d, init: lowerExpr(d.init, scope) } });
          break;
        }
        case "assign": {
          const inf = s.typeName && bsMap.has(s.typeName) ? bsMap.get(s.typeName) : inferBitset(s.value, scope);
          if (inf) scope.set(s.name, inf);
          else {
            const sinf = s.typeName && structNames.has(s.typeName) ? s.typeName : inferStruct(s.value, scope);
            if (sinf) scope.set(s.name, sinf);
          }
          const lowered = lowerExpr(s.value, scope);
          const bs = getBs(s.name, scope);
          if (s.op === "=" && bs && lowered.kind === "int") {
            if (pending && pending.varName !== s.name) pending = flushPending(pending, out);
            pending = { kind: "const", varName: s.name, bs, value: lowered.value & bs.allMask, span: s.span };
            break;
          }
          pending = flushPending(pending, out);
          out.push({ ...s, value: lowered });
          break;
        }
        case "index_assign": {
          // `ready.ramClean = true|false|expr`
          if (
            s.target.kind === "ident" &&
            s.op === "=" &&
            s.index.kind === "string" &&
            s.index.parts.length === 1 &&
            s.index.parts[0].kind === "text"
          ) {
            const bs = getBs(s.target.name, scope);
            if (bs) {
              const flagName = s.index.parts[0].value;
              const flag = bs.flags.find((f) => f.name === flagName);
              if (!flag) {
                pending = flushPending(pending, out);
                const hint = closestName(flagName, bs.flags.map((f) => f.name));
                diagnostics.push({
                  severity: "error",
                  message: `Unknown flag '${flagName}' on bitset '${bs.name}'${hint ? `. Did you mean '${hint}'?` : ""} (valid flags: ${bs.flags.map((f) => f.name).join(", ")})`,
                  span: s.span,
                });
                break;
              }
              const lv = lowerExpr(s.value, scope);
              if (lv.kind === "bool") {
                if (pending && pending.varName !== s.target.name) {
                  pending = flushPending(pending, out);
                }
                if (pending && pending.kind === "const") {
                  pending.value = lv.value ? (pending.value | flag.mask) : (pending.value & ~flag.mask);
                } else if (pending && pending.kind === "delta") {
                  if (lv.value) {
                    pending.setMask |= flag.mask;
                    pending.clearMask &= ~flag.mask;
                  } else {
                    pending.clearMask |= flag.mask;
                    pending.setMask &= ~flag.mask;
                  }
                } else {
                  pending = {
                    kind: "delta",
                    varName: s.target.name,
                    bs,
                    setMask: lv.value ? flag.mask : 0,
                    clearMask: lv.value ? 0 : flag.mask,
                    span: s.span,
                  };
                }
                break;
              }
              pending = flushPending(pending, out);
              const targetIdent: Expr = { kind: "ident", name: s.target.name, span: s.target.span };
              const setExpr = mathCall("bor", targetIdent, intLit(flag.mask, s.span), s.span);
              const clrExpr = mathCall("band", targetIdent, intLit(bs.allMask ^ flag.mask, s.span), s.span);
              const nextVal: Expr = { kind: "ternary", cond: lv, thenExpr: setExpr, elseExpr: clrExpr, span: s.span };
              out.push({ kind: "assign", name: s.target.name, op: "=", value: nextVal, span: s.span });
              break;
            }
          }
          pending = flushPending(pending, out);
          out.push({
            ...s,
            target: lowerExpr(s.target, scope),
            index: lowerExpr(s.index, scope),
            value: lowerExpr(s.value, scope),
          });
          break;
        }
        case "expr": {
          // Statement-position `ready.clear()` -> `ready = 0` and `ready.fill()` -> `ready = ALL_MASK`
          if (
            s.expr.kind === "call" &&
            s.expr.args.length === 0 &&
            s.expr.callee.kind === "prop" &&
            s.expr.callee.object.kind === "ident" &&
            (s.expr.callee.prop === "clear" || s.expr.callee.prop === "fill")
          ) {
            const varName = s.expr.callee.object.name;
            const bs = getBs(varName, scope);
            if (bs) {
              if (pending && pending.varName !== varName) pending = flushPending(pending, out);
              pending = {
                kind: "const",
                varName,
                bs,
                value: s.expr.callee.prop === "clear" ? 0 : bs.allMask,
                span: s.span,
              };
              break;
            }
          }
          pending = flushPending(pending, out);
          out.push({ ...s, expr: lowerExpr(s.expr, scope) });
          break;
        }
        case "if":
          pending = flushPending(pending, out);
          out.push({
            ...s,
            cond: lowerExpr(s.cond, scope),
            thenBranch: lowerStmts(s.thenBranch, new Map(scope)),
            elseBranch: lowerStmts(s.elseBranch, new Map(scope)),
          });
          break;
        case "for": {
          pending = flushPending(pending, out);
          const sub = new Map(scope);
          sub.delete(s.iterVar);
          out.push({ ...s, iterable: lowerExpr(s.iterable, scope), body: lowerStmts(s.body, sub) });
          break;
        }
        case "repeat":
          pending = flushPending(pending, out);
          out.push({
            ...s,
            body: s.body ? lowerStmts(s.body, new Map(scope)) : undefined,
            args: s.args ? s.args.map((a) => lowerExpr(a, scope)) : undefined,
            until: s.until ? lowerExpr(s.until, scope) : undefined,
            max: s.max ? lowerExpr(s.max, scope) : undefined,
            fallback: s.fallback ? { ...s.fallback, args: s.fallback.args.map((a) => lowerExpr(a, scope)) } : undefined,
            fallbackBlock: s.fallbackBlock ? lowerStmts(s.fallbackBlock, new Map(scope)) : undefined,
          });
          break;
        case "return":
          pending = flushPending(pending, out);
          out.push({ ...s, value: s.value ? lowerExpr(s.value, scope) : undefined });
          break;
        case "emit":
          pending = flushPending(pending, out);
          out.push({ ...s, args: s.args.map((a) => lowerExpr(a, scope)) });
          break;
        case "transition":
          pending = flushPending(pending, out);
          out.push({ ...s, target: { ...s.target, args: s.target.args.map((a) => lowerExpr(a, scope)) } });
          break;
        case "until":
          pending = flushPending(pending, out);
          out.push({ ...s, cond: lowerExpr(s.cond, scope) });
          break;
        case "assert":
          pending = flushPending(pending, out);
          out.push({
            ...s,
            cond: lowerExpr(s.cond, scope),
            message: s.message ? lowerExpr(s.message, scope) : undefined,
          });
          break;
        case "struct_inv_check":
          pending = flushPending(pending, out);
          out.push({ ...s, cond: lowerExpr(s.cond, scope) });
          break;
        case "defer":
          pending = flushPending(pending, out);
          out.push({ ...s, body: lowerStmts(s.body, new Map(scope)) });
          break;
        case "rollback":
          pending = flushPending(pending, out);
          out.push({ ...s, reason: s.reason ? lowerExpr(s.reason, scope) : undefined });
          break;
        default:
          pending = flushPending(pending, out);
          out.push(s);
          break;
      }
    }
    flushPending(pending, out);
    return out;
  };

  return {
    ...prog,
    vars: prog.vars.map((v) => {
      const infBs = getBs(v.name, rootScope);
      return { ...v, ...(infBs && !v.typeName ? { typeName: infBs.name } : {}), init: lowerExpr(v.init, rootScope) };
    }),
    views: prog.views.map((vw) => {
      const sub = new Map(rootScope);
      for (const p of vw.params) {
        if (p.typeName && bsMap.has(p.typeName)) sub.set(p.name, bsMap.get(p.typeName)!);
        else if (p.typeName && structNames.has(p.typeName)) sub.set(p.name, p.typeName);
        else sub.delete(p.name);
      }
      return { ...vw, body: lowerStmts(vw.body, sub) };
    }),
    fns: prog.fns.map((fn) => {
      const sub = new Map(rootScope);
      for (const p of fn.params) {
        if (p.typeName && bsMap.has(p.typeName)) sub.set(p.name, bsMap.get(p.typeName)!);
        else if (p.typeName && structNames.has(p.typeName)) sub.set(p.name, p.typeName);
        else sub.delete(p.name);
      }
      return { ...fn, body: lowerStmts(fn.body, sub) };
    }),
    invariants: prog.invariants.map((inv) => lowerExpr(inv, rootScope)),
    eventuallyProps: prog.eventuallyProps.map((ev) => lowerExpr(ev, rootScope)),
    ensures: prog.ensures.map((en) => lowerExpr(en, rootScope)),
    globalOnHandlers: prog.globalOnHandlers.map((oh) => {
      const sub = new Map(rootScope);
      oh.params.forEach((p, idx) => {
        const tn = oh.paramTypes?.[idx];
        if (tn && bsMap.has(tn)) sub.set(p, bsMap.get(tn)!);
        else sub.delete(p);
      });
      return {
        ...oh,
        guard: oh.guard ? lowerExpr(oh.guard, sub) : undefined,
        action: lowerStmts(oh.action, sub),
        target: oh.target ? { ...oh.target, args: oh.target.args.map((a) => lowerExpr(a, sub)) } : undefined,
      };
    }),
    globalTimers: prog.globalTimers.map((tm) => ({
      ...tm,
      guard: tm.guard ? lowerExpr(tm.guard, rootScope) : undefined,
      action: lowerStmts(tm.action, new Map(rootScope)),
      target: tm.target ? { ...tm.target, args: tm.target.args.map((a) => lowerExpr(a, rootScope)) } : undefined,
    })),
    states: prog.states.map((st) => {
      const stScope = new Map(rootScope);
      for (const p of st.params) {
        if (p.typeName && bsMap.has(p.typeName)) stScope.set(p.name, bsMap.get(p.typeName)!);
        else stScope.delete(p.name);
      }
      const loweredVars = st.vars.map((sv) => {
        if (sv.typeName && bsMap.has(sv.typeName)) stScope.set(sv.name, bsMap.get(sv.typeName)!);
        else {
          const inf = inferBitset(sv.init, stScope);
          if (inf) stScope.set(sv.name, inf);
        }
        return { ...sv, init: lowerExpr(sv.init, stScope) };
      });
      return {
        ...st,
        vars: loweredVars,
        entry: lowerStmts(st.entry, new Map(stScope)),
        exit: lowerStmts(st.exit, new Map(stScope)),
        body: lowerStmts(st.body, new Map(stScope)),
        onHandlers: st.onHandlers.map((oh) => {
          const hScope = new Map(stScope);
          oh.params.forEach((p, idx) => {
            const tn = oh.paramTypes?.[idx];
            if (tn && bsMap.has(tn)) hScope.set(p, bsMap.get(tn)!);
            else hScope.delete(p);
          });
          return {
            ...oh,
            guard: oh.guard ? lowerExpr(oh.guard, hScope) : undefined,
            action: lowerStmts(oh.action, hScope),
            target: oh.target ? { ...oh.target, args: oh.target.args.map((a) => lowerExpr(a, hScope)) } : undefined,
          };
        }),
        timers: st.timers.map((tm) => ({
          ...tm,
          guard: tm.guard ? lowerExpr(tm.guard, stScope) : undefined,
          action: lowerStmts(tm.action, new Map(stScope)),
          target: tm.target ? { ...tm.target, args: tm.target.args.map((a) => lowerExpr(a, stScope)) } : undefined,
        })),
      };
    }),
    tests: prog.tests.map((t) => ({ ...t, body: lowerStmts(t.body, new Map(rootScope)) })),
    topStmts: lowerStmts(prog.topStmts, new Map(rootScope)),
  };
}
