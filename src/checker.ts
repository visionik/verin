import type { Expr, FlowDecl, Program, Span, StateDecl, Stmt, TransitionTarget } from "./ast.ts";
import { compileGrammar, type CompiledGrammar, type FrameSpec } from "./codec.ts";

export interface Diagnostic {
  severity: "error" | "warning";
  message: string;
  span?: Span;
}

export interface SymbolDef {
  name: string;
  kind: "state" | "input" | "var" | "secret" | "frame" | "grammar" | "machine" | "protocol" | "flow" | "node";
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
  timers: TimerManifestEntry[];
}

export interface CapabilityManifest {
  version: string;
  capabilities: string[];
  writes: boolean;
  inputs: Array<{ name: string; hasDefault: boolean }>;
  vars: Array<{ name: string; sealed: boolean }>;
  secrets: Array<{ name: string; key: string }>;
  accepts: string[];
  emits: string[];
  frames: FrameSpec[];
  grammars: CompiledGrammar[];
  machines: Array<{ name: string; contract?: string; params: string[] }>;
  invariantCount: number;
  eventuallyCount: number;
  ensureCount: number;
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
  manifest: CapabilityManifest;
  symbols: SymbolIndex;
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
]);
const WRITE_OPS = new Set([
  "fs.write",
  "fs.write.stream",
  "fs.edit",
  "fs.edit.batch",
  "fs.remove",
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

function extractDottedPath(expr: Expr): string[] | null {
  if (expr.kind === "ident") return [expr.name];
  if (expr.kind === "prop") {
    const base = extractDottedPath(expr.object);
    return base ? [...base, expr.prop] : null;
  }
  return null;
}

export function check(rawProgram: Program): CheckedProgram {
  const diagnostics: Diagnostic[] = [];
  const symbols: SymbolIndex = { defs: [], refs: [] };

  // If file contains a single `protocol Name { ... }` and no top-level states, check it directly as the outer machine!
  let effectiveProgram = rawProgram;
  if (rawProgram.states.length === 0 && rawProgram.topStmts.length === 0 && rawProgram.protocols.length === 1 && rawProgram.flows.length === 0) {
    const proto = rawProgram.protocols[0];
    symbols.defs.push({ name: proto.name, kind: "protocol", detail: `protocol ${proto.name}`, span: proto.span });
    effectiveProgram = {
      ...proto.program,
      doc: proto.doc ?? rawProgram.doc ?? proto.program.doc,
      uses: [...rawProgram.uses, ...proto.program.uses],
      frames: [...rawProgram.frames, ...proto.program.frames],
      grammars: [...rawProgram.grammars, ...proto.program.grammars],
      tests: [...rawProgram.tests, ...proto.program.tests],
    };
  }

  effectiveProgram = desugarRepeats(effectiveProgram, diagnostics);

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
    }
  }
  for (const f of rawProgram.flows) {
    symbols.defs.push({ name: f.name, kind: "flow", detail: `flow ${f.name}`, span: f.span });
    checkFlow(f, rawProgram, diagnostics, symbols);
  }

  // Compile frames & grammars at check/comptime
  const frames: FrameSpec[] = [];
  for (const fr of effectiveProgram.frames) {
    symbols.defs.push({
      name: fr.name,
      kind: "frame",
      detail: `frame ${fr.name} { ${fr.fields.map((x) => `${x.name}: ${x.type}`).join(", ")} }`,
      span: fr.span,
    });
    frames.push({ name: fr.name, fields: fr.fields, maxBytes: fr.maxBytes });
  }

  const grammars: CompiledGrammar[] = [];
  for (const gr of effectiveProgram.grammars) {
    symbols.defs.push({
      name: gr.name,
      kind: "grammar",
      detail: `grammar ${gr.name} : ${gr.dialect}`,
      span: gr.span,
    });
    try {
      grammars.push(compileGrammar(gr.name, gr.dialect, gr.source, gr.maxBytes));
    } catch (err: any) {
      diagnostics.push({ severity: "error", message: err.message, span: gr.span });
    }
  }

  let states: StateDecl[];
  let initialState: string;

  if (effectiveProgram.states.length === 0) {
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
  } else {
    states = effectiveProgram.states;
    initialState = effectiveProgram.initialState ?? states[0].name;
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
  const usedCaps = new Set<string>();
  const usedFlags: Array<{ key: string; span: Span }> = [];
  let hasWrites = false;
  const edges = new Map<string, Set<string>>();

  const checkTransition = (fromState: string, target: TransitionTarget) => {
    symbols.refs.push({ name: target.state, targetKind: "state", span: target.span });
    const dest = stateByName.get(target.state);
    if (!dest) {
      diagnostics.push({
        severity: "error",
        message: `Unknown transition target state '${target.state}' from state '${fromState}'`,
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

  const checkExpr = (expr: Expr, fromState = ""): void => {
    switch (expr.kind) {
      case "string":
        for (const p of expr.parts) if (p.kind === "expr") checkExpr(p.expr, fromState);
        return;
      case "list":
        for (const it of expr.items) checkExpr(it, fromState);
        return;
      case "record":
        for (const e of expr.entries) checkExpr(e.value, fromState);
        return;
      case "prop":
        checkExpr(expr.object, fromState);
        return;
      case "index":
        checkExpr(expr.object, fromState);
        checkExpr(expr.index, fromState);
        return;
      case "call": {
        const dotted = extractDottedPath(expr.callee);
        if (dotted && dotted.length >= 2) {
          const ns = dotted[0];
          const op = dotted.join(".");
          if (KNOWN_CAPABILITIES.has(ns)) requireCap(ns, expr.span, op);
          if (ns === "flags" && expr.args[0]?.kind === "string" && expr.args[0].parts[0]?.kind === "text") {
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
      case "try":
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
      case "match":
        checkExpr(expr.subject, fromState);
        for (const arm of expr.arms) {
          if (arm.guard) checkExpr(arm.guard, fromState);
          for (const s of arm.body) checkStmt(fromState, s);
        }
        return;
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
        if (expr.stage.kind === "shell") {
          requireCap("sh", expr.span, "sh.exec");
          for (const p of expr.stage.parts) if (p.kind === "expr") checkExpr(p.expr, fromState);
        } else if (expr.stage.kind === "verb") {
          const dotIdx = expr.stage.name.indexOf(".");
          if (dotIdx > 0) {
            const ns = expr.stage.name.slice(0, dotIdx);
            if (KNOWN_CAPABILITIES.has(ns)) requireCap(ns, expr.span, expr.stage.name);
          }
          for (const a of expr.stage.args) checkExpr(a, fromState);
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
        return;
      case "var":
        checkExpr(stmt.decl.init, fromState);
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
        for (const s of stmt.body) checkStmt(fromState, s);
        return;
      case "expr":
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
      detail: `${v.sealed ? "sealed " : ""}var ${v.name}`,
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

  for (const st of states) {
    stateHasTransitionOrReturn = false;
    for (const v of st.vars) checkExpr(v.init);
    for (const s of st.entry) checkStmt(st.name, s);
    for (const s of st.body) checkStmt(st.name, s);
    for (const s of st.exit) checkStmt(st.name, s);

    const handledEvents = new Set<string>();
    for (const h of st.onHandlers) {
      ensureEvent(h.event);
      handledEvents.add(h.event);
      if (h.guard) checkExpr(h.guard);
      for (const s of h.action) checkStmt(st.name, s);
      if (h.target) {
        stateHasTransitionOrReturn = true;
        checkTransition(st.name, h.target);
      }
    }

    st.timers.forEach((tm, idx) => {
      ensureEvent(`__timer_${st.name}_${idx}__`);
      if (tm.guard) checkExpr(tm.guard);
      for (const s of tm.action) checkStmt(st.name, s);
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

  const manifest: CapabilityManifest = {
    version: "0.1.0",
    capabilities: Array.from(new Set([...declaredCaps, ...usedCaps])).sort(),
    writes: hasWrites,
    inputs: effectiveProgram.inputs.map((i) => ({ name: i.name, hasDefault: i.defaultExpr !== undefined })),
    vars: effectiveProgram.vars.map((v) => ({ name: v.name, sealed: v.sealed })),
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
    initialState,
    finalStates: states.filter((s) => s.isFinal).map((s) => s.name),
    states: states.map((s) => ({
      id: stateIds.get(s.name)!,
      name: s.name,
      isFinal: s.isFinal,
      params: s.params.map((p) => p.name),
      vars: s.vars.map((v) => v.name),
      events: s.onHandlers.map((h) => h.event),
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

  return {
    program: effectiveProgram,
    states,
    stateIds,
    eventIds,
    usedFlags,
    manifest,
    symbols,
    diagnostics,
  };
}

function stmtContainsRepeat(stmts: Stmt[]): { hasRepeat: boolean; needsCounter: boolean } {
  let hasRepeat = false;
  let needsCounter = false;
  const walkExpr = (e: Expr) => {
    if (e.kind === "match") {
      for (const arm of e.arms) walkStmts(arm.body);
    } else if (e.kind === "cd") {
      walkStmts(e.body);
    }
  };
  const walkStmts = (list: Stmt[]) => {
    for (const s of list) {
      if (s.kind === "repeat") {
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

function desugarRepeats(prog: Program, diagnostics: Diagnostic[]): Program {
  const newVars = [...prog.vars];
  const synthesizedStates: StateDecl[] = [];

  const newStates = prog.states.map((st) => {
    const allStmts: Stmt[] = [
      ...st.entry,
      ...st.body,
      ...st.onHandlers.flatMap((h) => h.action),
      ...st.timers.flatMap((t) => t.action),
    ];
    const scan = stmtContainsRepeat(allStmts);
    if (!scan.hasRepeat) return st;

    const counterVar = scan.needsCounter ? `__${st.name}_repeats` : undefined;
    if (counterVar && !newVars.some((v) => v.name === counterVar)) {
      newVars.push({
        name: counterVar,
        sealed: false,
        init: { kind: "int", value: 0, span: st.span },
        span: st.span,
      });
    }

    let waitIdx = 0;

    const rewriteExpr = (e: Expr): Expr => {
      if (e.kind === "match") {
        return {
          ...e,
          arms: e.arms.map((arm) => ({ ...arm, body: rewriteStmts(arm.body) })),
        };
      }
      if (e.kind === "cd") {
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
        if (s.kind === "repeat") {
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

          if (s.max && s.fallback && counterVar) {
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
                { kind: "transition", target: s.fallback, span: s.fallback.span },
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

  return {
    ...prog,
    vars: newVars,
    states: [...newStates, ...synthesizedStates],
  };
}

function checkFlow(
  flow: FlowDecl,
  prog: Program,
  diagnostics: Diagnostic[],
  symbols: SymbolIndex,
): void {
  const nodeNames = new Set<string>();
  const edgeDefs = new Map(prog.edges.map((e) => [e.name, e.config]));

  for (const n of flow.nodes) {
    if (nodeNames.has(n.name)) {
      diagnostics.push({ severity: "error", message: `Duplicate flow node '${n.name}' in flow '${flow.name}'`, span: n.span });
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

    // Merge named edge config + inline config
    const mergedCfg = [...(w.edgeTypeName ? edgeDefs.get(w.edgeTypeName) ?? [] : []), ...w.config];
    if (w.edgeTypeName && !edgeDefs.has(w.edgeTypeName)) {
      diagnostics.push({ severity: "error", message: `Unknown edge type '${w.edgeTypeName}' in flow '${flow.name}'`, span: w.span });
    }

    // Semantic safety rule: `informs` forbids blocking backpressure!
    if (w.verb === "informs") {
      const ov = mergedCfg.find((c) => c.key === "overflow");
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
}
