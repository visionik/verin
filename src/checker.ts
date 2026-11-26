import type { Expr, Program, Span, StateDecl, Stmt, TransitionTarget } from "./ast.ts";

export interface Diagnostic {
  severity: "error" | "warning";
  message: string;
  span?: Span;
}

export interface StateManifestEntry {
  id: number;
  name: string;
  isFinal: boolean;
  params: string[];
  vars: string[];
  events: string[];
  timers: Array<{ kind: "after" | "every"; durationMs: number; durationRaw: string }>;
}

export interface CapabilityManifest {
  version: string;
  capabilities: string[];
  writes: boolean;
  inputs: Array<{ name: string; hasDefault: boolean }>;
  vars: Array<{ name: string; sealed: boolean }>;
  initialState: string;
  finalStates: string[];
  states: StateManifestEntry[];
}

export interface CheckedProgram {
  program: Program;
  states: StateDecl[];
  stateIds: Map<string, number>;
  eventIds: Map<string, number>;
  manifest: CapabilityManifest;
  diagnostics: Diagnostic[];
}

const KNOWN_CAPABILITIES = new Set(["fs", "git", "web", "sh", "proc", "pty", "crypto", "llm"]);
const WRITE_OPS = new Set([
  "fs.write",
  "fs.edit",
  "fs.remove",
  "git.commit",
  "web.post",
  "web.delete",
  "sh.exec",
  "pty.write",
  "pty.writeln",
]);

export function check(rawProgram: Program): CheckedProgram {
  const diagnostics: Diagnostic[] = [];

  // Normalize 1-shot script (no explicit state blocks) into an implicit 2-state machine:
  //   __main__ -> final done(result)
  let states: StateDecl[];
  let initialState: string;

  if (rawProgram.states.length === 0) {
    const mainState: StateDecl = {
      name: "__main__",
      isFinal: false,
      params: [],
      vars: [],
      entry: [],
      exit: [],
      body: rawProgram.topStmts,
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
    states = rawProgram.states;
    initialState = rawProgram.initialState ?? states[0].name;
  }

  const stateIds = new Map<string, number>();
  const stateByName = new Map<string, StateDecl>();

  for (const st of states) {
    if (stateByName.has(st.name)) {
      diagnostics.push({
        severity: "error",
        message: `Duplicate state '${st.name}'`,
        span: st.span,
      });
    } else {
      stateIds.set(st.name, stateIds.size);
      stateByName.set(st.name, st);
    }
  }

  if (!stateByName.has(initialState)) {
    diagnostics.push({
      severity: "error",
      message: `Initial state '${initialState}' is not declared`,
    });
  }

  // Collect all event names (including synthetic __timer_<idx>__ events)
  const eventIds = new Map<string, number>();
  const ensureEvent = (name: string) => {
    if (!eventIds.has(name)) eventIds.set(name, eventIds.size);
  };

  const declaredCaps = new Set(rawProgram.uses);
  const usedCaps = new Set<string>();
  let hasWrites = false;
  const edges = new Map<string, Set<string>>();

  const checkTransition = (fromState: string, target: TransitionTarget) => {
    const dest = stateByName.get(target.state);
    if (!dest) {
      diagnostics.push({
        severity: "error",
        message: `Unknown transition target state '${target.state}' from state '${fromState}'`,
        span: target.span,
      });
      return;
    }
    if (target.args.length !== dest.params.length) {
      diagnostics.push({
        severity: "error",
        message: `State '${target.state}' expects ${dest.params.length} argument(s), got ${target.args.length}`,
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

  const checkExpr = (expr: Expr): void => {
    switch (expr.kind) {
      case "string":
        for (const p of expr.parts) {
          if (p.kind === "expr") checkExpr(p.expr);
        }
        return;
      case "list":
        for (const it of expr.items) checkExpr(it);
        return;
      case "record":
        for (const e of expr.entries) checkExpr(e.value);
        return;
      case "prop":
        checkExpr(expr.object);
        return;
      case "index":
        checkExpr(expr.object);
        checkExpr(expr.index);
        return;
      case "call":
        if (expr.callee.kind === "prop" && expr.callee.object.kind === "ident") {
          const ns = expr.callee.object.name;
          if (KNOWN_CAPABILITIES.has(ns)) {
            requireCap(ns, expr.span, `${ns}.${expr.callee.prop}`);
          }
        }
        checkExpr(expr.callee);
        for (const a of expr.args) checkExpr(a);
        for (const na of expr.namedArgs) checkExpr(na.value);
        return;
      case "shell":
        requireCap("sh", expr.span, "sh.exec");
        for (const p of expr.parts) {
          if (p.kind === "expr") checkExpr(p.expr);
        }
        return;
      case "cd":
        checkExpr(expr.dir);
        for (const s of expr.body) checkStmt("", s);
        return;
      case "try":
        checkExpr(expr.expr);
        return;
      case "unary":
        checkExpr(expr.expr);
        return;
      case "binary":
        checkExpr(expr.left);
        checkExpr(expr.right);
        return;
      case "ternary":
        checkExpr(expr.cond);
        checkExpr(expr.thenExpr);
        checkExpr(expr.elseExpr);
        return;
      case "lambda":
        checkExpr(expr.body);
        return;
      case "pipe":
        checkExpr(expr.left);
        if (expr.stage.kind === "shell") {
          requireCap("sh", expr.span, "sh.exec");
          for (const p of expr.stage.parts) {
            if (p.kind === "expr") checkExpr(p.expr);
          }
        } else if (expr.stage.kind === "verb") {
          const dotIdx = expr.stage.name.indexOf(".");
          if (dotIdx > 0) {
            const ns = expr.stage.name.slice(0, dotIdx);
            if (KNOWN_CAPABILITIES.has(ns)) {
              requireCap(ns, expr.span, expr.stage.name);
            }
          }
          for (const a of expr.stage.args) checkExpr(a);
          for (const na of expr.stage.namedArgs) checkExpr(na.value);
        } else {
          checkExpr(expr.stage.body);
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
        checkExpr(stmt.value);
        return;
      case "var":
        checkExpr(stmt.decl.init);
        return;
      case "transition":
        stateHasTransitionOrReturn = true;
        checkTransition(fromState, stmt.target);
        return;
      case "return":
        stateHasTransitionOrReturn = true;
        if (stmt.value) checkExpr(stmt.value);
        return;
      case "if":
        checkExpr(stmt.cond);
        for (const s of stmt.thenBranch) checkStmt(fromState, s);
        for (const s of stmt.elseBranch) checkStmt(fromState, s);
        return;
      case "for":
        checkExpr(stmt.iterable);
        for (const s of stmt.body) checkStmt(fromState, s);
        return;
      case "expr":
        checkExpr(stmt.expr);
        return;
    }
  };

  for (const inp of rawProgram.inputs) {
    if (inp.defaultExpr) checkExpr(inp.defaultExpr);
  }
  for (const v of rawProgram.vars) {
    checkExpr(v.init);
  }

  for (const st of states) {
    stateHasTransitionOrReturn = false;
    for (const v of st.vars) checkExpr(v.init);
    for (const s of st.entry) checkStmt(st.name, s);
    for (const s of st.body) checkStmt(st.name, s);
    for (const s of st.exit) checkStmt(st.name, s);

    for (const h of st.onHandlers) {
      ensureEvent(h.event);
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

    // Trap-state detection for explicit multi-state machines
    if (
      rawProgram.states.length > 0 &&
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

  // Unreachable / dead-state detection (only for explicit multi-state machines)
  if (rawProgram.states.length > 0 && stateByName.has(initialState)) {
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
        diagnostics.push({
          severity: "warning",
          message: `Unreachable state '${st.name}'`,
          span: st.span,
        });
      }
    }
  }

  const manifest: CapabilityManifest = {
    version: "0.1.0",
    capabilities: Array.from(new Set([...declaredCaps, ...usedCaps])).sort(),
    writes: hasWrites,
    inputs: rawProgram.inputs.map((i) => ({ name: i.name, hasDefault: i.defaultExpr !== undefined })),
    vars: rawProgram.vars.map((v) => ({ name: v.name, sealed: v.sealed })),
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
      })),
    })),
  };

  return {
    program: rawProgram,
    states,
    stateIds,
    eventIds,
    manifest,
    diagnostics,
  };
}
