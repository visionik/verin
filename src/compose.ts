import type {
  AlwaysHandler,
  ContractDecl,
  Expr,
  MachineDecl,
  OnHandler,
  PolicyRef,
  Program,
  Span,
  StateDecl,
  StateHierarchyNode,
  Stmt,
  TimerHandler,
  TraitDecl,
  TransitionTarget,
  VarDecl,
} from "./ast.ts";

export interface ComposeDiagnostic {
  severity: "error" | "warning";
  message: string;
  span?: Span;
}

const BUILTIN_CONTRACTS = new Set(["Source", "Transform", "Sink", "Codec"]);

/**
 * Expands `has TraitA, TraitB` declarations by flattening trait vars, views, fns,
 * policies, states, invariants, and global `on` / `after` handlers into `prog`.
 * Also lowers `-> __prev__` history returns used by traits like `Pausable`.
 */
export function expandTraits(
  prog: Program,
  extraTraits: TraitDecl[],
  diagnostics: ComposeDiagnostic[],
): Program {
  const traitMap = new Map<string, TraitDecl>();
  for (const t of extraTraits) traitMap.set(t.name, t);
  for (const t of prog.traits ?? []) traitMap.set(t.name, t);

  const hasTraits = prog.hasTraits ?? [];
  const hasGlobal = (prog.globalOnHandlers?.length ?? 0) > 0 || (prog.globalTimers?.length ?? 0) > 0;
  if (hasTraits.length === 0 && !hasGlobal) return prog;

  const mergedUses = new Set<string>(prog.uses);
  const mergedPolicies = [...(prog.policies ?? [])];
  const mergedFns = [...prog.fns];
  const mergedVars = [...prog.vars];
  const mergedViews = [...(prog.views ?? [])];
  const mergedInvariants = [...prog.invariants];
  const mergedEventually = [...prog.eventuallyProps];
  const mergedEnsures = [...prog.ensures];
  const mergedAccepts = [...prog.accepts];
  const mergedEmits = [...prog.emits];
  const mergedStates = prog.states.map((s) => ({
    ...s,
    entry: [...s.entry],
    exit: [...s.exit],
    body: [...s.body],
    onHandlers: [...s.onHandlers],
    timers: [...s.timers],
  }));
  const globalOns: OnHandler[] = [...(prog.globalOnHandlers ?? [])];
  const globalTimers: TimerHandler[] = [...(prog.globalTimers ?? [])];

  const seenPolicies = new Set(mergedPolicies.map((p) => p.name));
  const seenFns = new Set(mergedFns.map((f) => f.name));
  const seenVars = new Set(mergedVars.map((v) => v.name));
  const seenViews = new Set(mergedViews.map((v) => v.name));
  const seenStates = new Set(mergedStates.map((s) => s.name));
  const traitOwnStateNames = new Set<string>();

  const applied = new Set<string>();
  const stack = new Set<string>();

  const applyTrait = (name: string, span: Span) => {
    if (applied.has(name)) return;
    if (stack.has(name)) {
      diagnostics.push({ severity: "error", message: `Circular trait dependency involving '${name}'`, span });
      return;
    }
    const tr = traitMap.get(name);
    if (!tr) {
      diagnostics.push({ severity: "error", message: `Unknown trait '${name}'`, span });
      return;
    }
    stack.add(name);
    for (const sub of tr.program.hasTraits ?? []) {
      applyTrait(sub.name, sub.span);
    }
    stack.delete(name);
    applied.add(name);

    const tp = tr.program;
    for (const u of tp.uses) mergedUses.add(u);
    for (const p of tp.policies ?? []) {
      if (!seenPolicies.has(p.name)) { seenPolicies.add(p.name); mergedPolicies.push(p); }
    }
    for (const fn of tp.fns) {
      if (!seenFns.has(fn.name)) { seenFns.add(fn.name); mergedFns.push(fn); }
    }
    for (const v of tp.vars) {
      if (!seenVars.has(v.name)) { seenVars.add(v.name); mergedVars.push(v); }
    }
    for (const vw of tp.views ?? []) {
      if (!seenViews.has(vw.name)) { seenViews.add(vw.name); mergedViews.push(vw); }
    }
    mergedInvariants.push(...tp.invariants);
    mergedEventually.push(...tp.eventuallyProps);
    mergedEnsures.push(...tp.ensures);
    mergedAccepts.push(...tp.accepts);
    mergedEmits.push(...tp.emits);
    for (const st of tp.states) {
      traitOwnStateNames.add(st.name);
      if (!seenStates.has(st.name)) {
        seenStates.add(st.name);
        mergedStates.push({
          ...st,
          entry: [...st.entry],
          exit: [...st.exit],
          body: [...st.body],
          onHandlers: [...st.onHandlers],
          timers: [...st.timers],
        });
      }
    }
    globalOns.push(...(tp.globalOnHandlers ?? []));
    globalTimers.push(...(tp.globalTimers ?? []));
  };

  for (const ref of hasTraits) {
    applyTrait(ref.name, ref.span);
  }

  // Detect any states using `-> __prev__` (history return, e.g., `trait Pausable`)
  const usesPrev = (st: StateDecl): boolean => {
    const checkStmts = (stmts: Stmt[]): boolean =>
      stmts.some(
        (s) =>
          (s.kind === "transition" && s.target.state === "__prev__") ||
          (s.kind === "if" && (checkStmts(s.thenBranch) || checkStmts(s.elseBranch))),
      );
    return (
      checkStmts(st.body) ||
      st.onHandlers.some((h) => h.target?.state === "__prev__" || checkStmts(h.action)) ||
      st.timers.some((t) => t.target?.state === "__prev__" || checkStmts(t.action))
    );
  };

  const prevUsingStates = new Set(mergedStates.filter(usesPrev).map((s) => s.name));
  const normalNonFinalStates = mergedStates.filter((s) => !s.isFinal && !prevUsingStates.has(s.name));

  if (prevUsingStates.size > 0 && !seenVars.has("__prev_state")) {
    seenVars.add("__prev_state");
    mergedVars.push({
      name: "__prev_state",
      sealed: false,
      init: { kind: "string", parts: [{ kind: "text", value: "" }], span: { line: 1, col: 1 } },
      span: { line: 1, col: 1 },
    });
  }

  const collectHandlerTargets = (gh: OnHandler): string[] => {
    const targets: string[] = [];
    if (gh.target?.state) targets.push(gh.target.state);
    const walk = (stmts: Stmt[]) => {
      for (const s of stmts) {
        if (s.kind === "transition") targets.push(s.target.state);
        else if (s.kind === "if") {
          walk(s.thenBranch);
          walk(s.elseBranch);
        }
      }
    };
    walk(gh.action);
    return targets;
  };

  // Attach global `on` and `after` handlers to every non-final host state that doesn't already handle them
  for (const st of mergedStates) {
    if (st.isFinal) continue;
    const existingEvents = new Set(st.onHandlers.map((h) => h.event));
    for (const gh of globalOns) {
      if (existingEvents.has(gh.event)) continue;
      const targets = collectHandlerTargets(gh);
      // Don't attach a self-entering global handler (e.g., `on pause { ... -> paused }`) onto `paused` itself
      if (targets.includes(st.name)) continue;
      const action = [...gh.action];
      if (targets.some((t) => prevUsingStates.has(t))) {
        action.unshift({
          kind: "assign",
          name: "__prev_state",
          op: "=",
          value: { kind: "string", parts: [{ kind: "text", value: st.name }], span: gh.span },
          span: gh.span,
        });
      }
      st.onHandlers.push({ ...gh, action });
    }
    for (const gt of globalTimers) {
      if (gt.target?.state === st.name) continue;
      st.timers.push({ ...gt, action: [...gt.action] });
    }
  }

  // Rewrite `-> __prev__` transitions into dispatch over `normalNonFinalStates`
  if (prevUsingStates.size > 0) {
    const buildPrevDispatch = (span: Span): Stmt[] => {
      let chain: Stmt[] = [];
      for (let i = normalNonFinalStates.length - 1; i >= 0; i--) {
        const targetState = normalNonFinalStates[i];
        chain = [
          {
            kind: "if",
            cond: {
              kind: "binary",
              op: "==",
              left: { kind: "ident", name: "__prev_state", span },
              right: { kind: "string", parts: [{ kind: "text", value: targetState.name }], span },
              span,
            },
            thenBranch: [
              { kind: "transition", target: { state: targetState.name, args: [], span }, span },
            ],
            elseBranch: chain,
            span,
          },
        ];
      }
      return chain;
    };

    const rewritePrevStmts = (stmts: Stmt[]): Stmt[] => {
      const out: Stmt[] = [];
      for (const s of stmts) {
        if (s.kind === "transition" && s.target.state === "__prev__") {
          out.push(...buildPrevDispatch(s.span));
        } else if (s.kind === "if") {
          out.push({ ...s, thenBranch: rewritePrevStmts(s.thenBranch), elseBranch: rewritePrevStmts(s.elseBranch) });
        } else {
          out.push(s);
        }
      }
      return out;
    };

    for (const st of mergedStates) {
      if (!prevUsingStates.has(st.name)) continue;
      st.body = rewritePrevStmts(st.body);
      st.onHandlers = st.onHandlers.map((h) => {
        const action = rewritePrevStmts(h.action);
        if (h.target?.state === "__prev__") {
          return { ...h, action: [...action, ...buildPrevDispatch(h.span)], target: undefined };
        }
        return { ...h, action };
      });
      st.timers = st.timers.map((t) => {
        const action = rewritePrevStmts(t.action);
        if (t.target?.state === "__prev__") {
          return { ...t, action: [...action, ...buildPrevDispatch(t.span)], target: undefined };
        }
        return { ...t, action };
      });
    }
  }

  return {
    ...prog,
    uses: Array.from(mergedUses),
    policies: mergedPolicies,
    fns: mergedFns,
    vars: mergedVars,
    views: mergedViews,
    invariants: mergedInvariants,
    eventuallyProps: mergedEventually,
    ensures: mergedEnsures,
    accepts: mergedAccepts,
    emits: mergedEmits,
    states: mergedStates,
    hasTraits: [],
    globalOnHandlers: [],
    globalTimers: [],
  };
}

/**
 * Harel hierarchical statechart lowering for `state S { run ChildMachine(args...) { on done(...) -> ... } }`.
 * Inlines & namespaces the child machine's vars and states directly into the parent so the entire
 * hierarchy compiles to one single `.wasm` binary with full snapshot durability, `verify`, and Lean/TLA+ support.
 */
export function lowerChildRuns(
  prog: Program,
  extraMachines: MachineDecl[],
  extraTraits: TraitDecl[],
  diagnostics: ComposeDiagnostic[],
): Program {
  if (!prog.states.some((s) => s.childRun)) return prog;

  const machineMap = new Map<string, MachineDecl>();
  for (const m of extraMachines) machineMap.set(m.name, m);
  for (const m of prog.machines) machineMap.set(m.name, m);

  const mergedUses = new Set<string>(prog.uses);
  const mergedPolicies = [...(prog.policies ?? [])];
  const mergedFns = [...prog.fns];
  const mergedFrames = [...prog.frames];
  const mergedGrammars = [...prog.grammars];
  const mergedVars: VarDecl[] = [...prog.vars];
  const mergedInvariants = [...prog.invariants];

  const seenPolicies = new Set(mergedPolicies.map((p) => p.name));
  const seenFns = new Set(mergedFns.map((f) => f.name));
  const seenFrames = new Set(mergedFrames.map((f) => f.name));
  const seenGrammars = new Set(mergedGrammars.map((g) => g.name));
  const seenVars = new Set(mergedVars.map((v) => v.name));

  const outStates: StateDecl[] = [];

  for (const parentState of prog.states) {
    if (!parentState.childRun) {
      outStates.push(parentState);
      continue;
    }

    const cr = parentState.childRun;
    const childDecl = machineMap.get(cr.machine);
    if (!childDecl) {
      diagnostics.push({
        severity: "error",
        message: `Unknown child machine '${cr.machine}' in 'run ${cr.machine}(...)' inside state '${parentState.name}'`,
        span: cr.span,
      });
      outStates.push({ ...parentState, childRun: undefined });
      continue;
    }

    // Recursively expand traits and nested child runs inside the child machine first!
    let childProg = expandTraits(childDecl.program, [...extraTraits, ...(prog.traits ?? [])], diagnostics);
    childProg = lowerChildRuns(childProg, [...extraMachines, ...prog.machines], [...extraTraits, ...(prog.traits ?? [])], diagnostics);

    if (childProg.states.length === 0) {
      diagnostics.push({
        severity: "error",
        message: `Child machine '${cr.machine}' has no states`,
        span: cr.span,
      });
      outStates.push({ ...parentState, childRun: undefined });
      continue;
    }

    for (const u of childProg.uses) mergedUses.add(u);
    for (const p of childProg.policies ?? []) {
      if (!seenPolicies.has(p.name)) { seenPolicies.add(p.name); mergedPolicies.push(p); }
    }
    for (const fn of childProg.fns) {
      if (!seenFns.has(fn.name)) { seenFns.add(fn.name); mergedFns.push(fn); }
    }
    for (const fr of childProg.frames) {
      if (!seenFrames.has(fr.name)) { seenFrames.add(fr.name); mergedFrames.push(fr); }
    }
    for (const gr of childProg.grammars) {
      if (!seenGrammars.has(gr.name)) { seenGrammars.add(gr.name); mergedGrammars.push(gr); }
    }

    const statePrefix = `${parentState.name}__`;
    const varPrefix = `__sub_${parentState.name}__`;

    const childVarRenames = new Map<string, string>();
    const childStateRenames = new Map<string, string>();
    const childFinalStates = new Set<string>();

    for (const inp of childProg.inputs) {
      const renamed = `${varPrefix}${inp.name}`;
      childVarRenames.set(inp.name, renamed);
      if (!seenVars.has(renamed)) {
        seenVars.add(renamed);
        mergedVars.push({
          name: renamed,
          sealed: false,
          init: inp.defaultExpr ?? { kind: "null", span: inp.span },
          span: inp.span,
        });
      }
    }
    for (const v of childProg.vars) {
      const renamed = `${varPrefix}${v.name}`;
      childVarRenames.set(v.name, renamed);
      if (!seenVars.has(renamed)) {
        seenVars.add(renamed);
        mergedVars.push({
          ...v,
          name: renamed,
        });
      }
    }
    for (const cst of childProg.states) {
      if (cst.isFinal) {
        childFinalStates.add(cst.name);
      } else {
        childStateRenames.set(cst.name, `${statePrefix}${cst.name}`);
      }
    }

    const renameExpr = (e: Expr): Expr => {
      switch (e.kind) {
        case "ident":
          return childVarRenames.has(e.name) ? { ...e, name: childVarRenames.get(e.name)! } : e;
        case "string":
          return { ...e, parts: e.parts.map((p) => (p.kind === "expr" ? { ...p, expr: renameExpr(p.expr) } : p)) };
        case "shell":
          return { ...e, parts: e.parts.map((p) => (p.kind === "expr" ? { ...p, expr: renameExpr(p.expr) } : p)) };
        case "list":
          return { ...e, items: e.items.map(renameExpr) };
        case "spread":
          return { ...e, expr: renameExpr(e.expr) };
        case "record":
          return { ...e, entries: e.entries.map((en) => ({ ...en, value: renameExpr(en.value) })) };
        case "struct_lit":
          return { ...e, entries: e.entries.map((en) => ({ ...en, value: renameExpr(en.value) })) };
        case "struct_with":
          return { ...e, base: renameExpr(e.base), entries: e.entries.map((en) => ({ ...en, value: renameExpr(en.value) })) };
        case "typed_array":
          return {
            ...e,
            sizeExpr: e.sizeExpr ? renameExpr(e.sizeExpr) : undefined,
            fillExpr: e.fillExpr ? renameExpr(e.fillExpr) : undefined,
            capExpr: e.capExpr ? renameExpr(e.capExpr) : undefined,
          };
        case "prop":
          return { ...e, object: renameExpr(e.object) };
        case "index":
          return { ...e, object: renameExpr(e.object), index: renameExpr(e.index) };
        case "call":
          // Handle `inState(childState)` inside child invariants
          if (e.callee.kind === "ident" && e.callee.name === "inState" && e.args[0]?.kind === "ident") {
            const mapped = childStateRenames.get(e.args[0].name);
            if (mapped) return { ...e, args: [{ ...e.args[0], name: mapped }] };
          }
          return {
            ...e,
            callee: renameExpr(e.callee),
            args: e.args.map(renameExpr),
            namedArgs: e.namedArgs.map((na) => ({ ...na, value: renameExpr(na.value) })),
          };
        case "unary":
        case "try":
        case "try_propagate":
          return { ...e, expr: renameExpr(e.expr) };
        case "binary":
          return { ...e, left: renameExpr(e.left), right: renameExpr(e.right) };
        case "range":
          return { ...e, start: renameExpr(e.start), end: renameExpr(e.end) };
        case "quantifier":
          return { ...e, domain: renameExpr(e.domain), body: renameExpr(e.body) };
        case "ternary":
          return { ...e, cond: renameExpr(e.cond), thenExpr: renameExpr(e.thenExpr), elseExpr: renameExpr(e.elseExpr) };
        case "lambda":
          return { ...e, body: renameExpr(e.body) };
        case "pipe":
          return {
            ...e,
            left: renameExpr(e.left),
            stage:
              e.stage.kind === "verb"
                ? { ...e.stage, args: e.stage.args.map(renameExpr), namedArgs: e.stage.namedArgs.map((na) => ({ ...na, value: renameExpr(na.value) })) }
                : e.stage.kind === "lambda"
                  ? { ...e.stage, body: renameExpr(e.stage.body) }
                  : { ...e.stage, parts: e.stage.parts.map((p) => (p.kind === "expr" ? { ...p, expr: renameExpr(p.expr) } : p)) },
          };
        case "match":
          return {
            ...e,
            subject: renameExpr(e.subject),
            arms: e.arms.map((arm) => ({ ...arm, guard: arm.guard ? renameExpr(arm.guard) : undefined, body: rewriteChildStmts(arm.body) })),
          };
        case "cd":
          return { ...e, dir: renameExpr(e.dir), body: rewriteChildStmts(e.body) };
        case "transact":
          return { ...e, body: rewriteChildStmts(e.body) };
        case "within":
          return { ...e, budget: e.budget.map((b) => ({ ...b, value: renameExpr(b.value) })), body: rewriteChildStmts(e.body) };
        case "with_ctx":
          return { ...e, body: rewriteChildStmts(e.body) };
        default:
          return e;
      }
    };

    const expandFinalTransition = (target: TransitionTarget): Stmt[] => {
      const handler = cr.handlers.find((h) => h.event === target.state) ?? cr.handlers.find((h) => h.event === "*");
      if (!handler) {
        diagnostics.push({
          severity: "error",
          message: `State '${parentState.name}' running '${cr.machine}' does not handle child final state '${target.state}'`,
          span: cr.span,
        });
        return [];
      }
      const out: Stmt[] = [];
      for (let i = 0; i < handler.params.length; i++) {
        const val = target.args[i] ? renameExpr(target.args[i]) : { kind: "null" as const, span: handler.span };
        out.push({ kind: "assign", name: handler.params[i], op: "=", value: val, span: handler.span });
      }
      out.push(...handler.action);
      if (handler.target) {
        out.push({ kind: "transition", target: handler.target, span: handler.target.span });
      }
      return out;
    };

    const rewriteTarget = (target: TransitionTarget): { stmts: Stmt[]; target?: TransitionTarget } => {
      if (childFinalStates.has(target.state)) {
        return { stmts: expandFinalTransition(target) };
      }
      const mapped = childStateRenames.get(target.state);
      return {
        stmts: [],
        target: {
          ...target,
          state: mapped ?? target.state,
          args: target.args.map(renameExpr),
        },
      };
    };

    const rewriteChildStmts = (stmts: Stmt[]): Stmt[] => {
      const out: Stmt[] = [];
      for (const s of stmts) {
        if (s.kind === "transition") {
          const rw = rewriteTarget(s.target);
          out.push(...rw.stmts);
          if (rw.target) out.push({ ...s, target: rw.target });
        } else if (s.kind === "assign") {
          const name = childVarRenames.get(s.name) ?? s.name;
          out.push({ ...s, name, value: renameExpr(s.value) });
        } else if (s.kind === "index_assign") {
          out.push({ ...s, target: renameExpr(s.target), index: renameExpr(s.index), value: renameExpr(s.value) });
        } else if (s.kind === "var") {
          out.push({ ...s, decl: { ...s.decl, init: renameExpr(s.decl.init) } });
        } else if (s.kind === "if") {
          out.push({
            ...s,
            cond: renameExpr(s.cond),
            thenBranch: rewriteChildStmts(s.thenBranch),
            elseBranch: rewriteChildStmts(s.elseBranch),
          });
        } else if (s.kind === "for") {
          out.push({ ...s, iterable: renameExpr(s.iterable), body: rewriteChildStmts(s.body) });
        } else if (s.kind === "emit") {
          out.push({ ...s, args: s.args.map(renameExpr) });
        } else if (s.kind === "return") {
          out.push({ ...s, value: s.value ? renameExpr(s.value) : undefined });
        } else if (s.kind === "until") {
          out.push({ ...s, cond: renameExpr(s.cond) });
        } else if (s.kind === "repeat") {
          const fb = s.fallback ? rewriteTarget(s.fallback) : undefined;
          out.push({
            ...s,
            body: s.body ? rewriteChildStmts(s.body) : undefined,
            args: s.args ? s.args.map(renameExpr) : undefined,
            until: s.until ? renameExpr(s.until) : undefined,
            max: s.max ? renameExpr(s.max) : undefined,
            fallback: fb?.target,
            fallbackBlock: fb && fb.stmts.length > 0 ? fb.stmts : s.fallbackBlock ? rewriteChildStmts(s.fallbackBlock) : undefined,
          });
        } else if (s.kind === "expr") {
          out.push({ ...s, expr: renameExpr(s.expr) });
        } else {
          out.push(s);
        }
      }
      return out;
    };

    // Preserve child invariants (renamed)
    for (const inv of childProg.invariants) {
      mergedInvariants.push(renameExpr(inv));
    }

    // Build initialization statements in the parent state, then transition to child's initial state
    const initStmts: Stmt[] = [...parentState.body];
    for (let i = 0; i < childProg.inputs.length; i++) {
      const inp = childProg.inputs[i];
      const namedMatch = cr.namedArgs.find((na) => na.name === inp.name);
      const valExpr = namedMatch?.value ?? cr.args[i] ?? inp.defaultExpr ?? { kind: "null" as const, span: cr.span };
      initStmts.push({
        kind: "assign",
        name: childVarRenames.get(inp.name)!,
        op: "=",
        value: valExpr,
        span: cr.span,
      });
    }
    for (const v of childProg.vars) {
      initStmts.push({
        kind: "assign",
        name: childVarRenames.get(v.name)!,
        op: "=",
        value: renameExpr(v.init),
        span: v.span,
      });
    }

    const childInitName = childProg.initialState ?? childProg.states[0].name;
    const childInitTarget = rewriteTarget({ state: childInitName, args: [], span: cr.span });
    initStmts.push(...childInitTarget.stmts);
    if (childInitTarget.target) {
      initStmts.push({ kind: "transition", target: childInitTarget.target, span: cr.span });
    }

    outStates.push({
      ...parentState,
      body: initStmts,
      childRun: undefined,
      onHandlers: [],
      timers: [],
    });

    // Emit all non-final child states (with parent state's fallback onHandlers/timers attached!)
    for (const cst of childProg.states) {
      if (cst.isFinal) continue;
      const mappedName = childStateRenames.get(cst.name)!;
      const childOns: OnHandler[] = cst.onHandlers.map((h) => {
        const action = rewriteChildStmts(h.action);
        if (h.target) {
          const rw = rewriteTarget(h.target);
          return {
            ...h,
            guard: h.guard ? renameExpr(h.guard) : undefined,
            action: [...action, ...rw.stmts],
            target: rw.target,
          };
        }
        return { ...h, guard: h.guard ? renameExpr(h.guard) : undefined, action };
      });
      const handledEvents = new Set(childOns.map((h) => h.event));
      for (const parentH of parentState.onHandlers) {
        if (!handledEvents.has(parentH.event)) {
          childOns.push(parentH);
        }
      }

      const childTimers: TimerHandler[] = cst.timers.map((t) => {
        const action = rewriteChildStmts(t.action);
        if (t.target) {
          const rw = rewriteTarget(t.target);
          return {
            ...t,
            guard: t.guard ? renameExpr(t.guard) : undefined,
            action: [...action, ...rw.stmts],
            target: rw.target,
          };
        }
        return { ...t, guard: t.guard ? renameExpr(t.guard) : undefined, action };
      });
      childTimers.push(...parentState.timers);

      outStates.push({
        ...cst,
        name: mappedName,
        entry: rewriteChildStmts(cst.entry),
        exit: rewriteChildStmts(cst.exit),
        body: rewriteChildStmts(cst.body),
        onHandlers: childOns,
        timers: childTimers,
      });
    }
  }

  return {
    ...prog,
    uses: Array.from(mergedUses),
    policies: mergedPolicies,
    fns: mergedFns,
    frames: mergedFrames,
    grammars: mergedGrammars,
    vars: mergedVars,
    invariants: mergedInvariants,
    states: outStates,
  };
}

export function checkMachineContract(
  machine: MachineDecl,
  expandedMachineProg: Program,
  contracts: ContractDecl[],
  diagnostics: ComposeDiagnostic[],
): void {
  if (!machine.contract || BUILTIN_CONTRACTS.has(machine.contract)) return;
  const contract = contracts.find((c) => c.name === machine.contract);
  if (!contract) {
    diagnostics.push({
      severity: "error",
      message: `Unknown contract '${machine.contract}' on machine '${machine.name}'`,
      span: machine.span,
    });
    return;
  }

  // Collect accepted events (explicit `accept` OR handled via `on <ev>` in any state)
  const accepted = new Set<string>(expandedMachineProg.accepts.map((a) => a.name));
  for (const st of expandedMachineProg.states) {
    for (const h of st.onHandlers) accepted.add(h.event);
  }
  for (const req of contract.accepts) {
    if (!accepted.has(req.name)) {
      diagnostics.push({
        severity: "error",
        message: `Machine '${machine.name}' violates contract '${contract.name}': missing handler for accepted event '${req.name}'`,
        span: machine.span,
      });
    }
  }

  // Collect emitted ports (explicit `emits` OR `emit <port>` inside any statement)
  const emitted = new Set<string>(expandedMachineProg.emits.map((e) => e.name));
  const scanEmits = (stmts: Stmt[]) => {
    for (const s of stmts) {
      if (s.kind === "emit") emitted.add(s.port);
      else if (s.kind === "if") { scanEmits(s.thenBranch); scanEmits(s.elseBranch); }
      else if (s.kind === "for") scanEmits(s.body);
      else if (s.kind === "repeat") { if (s.body) scanEmits(s.body); if (s.fallbackBlock) scanEmits(s.fallbackBlock); }
      else if (s.kind === "expr") {
        if (s.expr.kind === "match") for (const a of s.expr.arms) scanEmits(a.body);
        else if (s.expr.kind === "cd" || s.expr.kind === "transact" || s.expr.kind === "within" || s.expr.kind === "with_ctx") scanEmits(s.expr.body);
      }
    }
  };
  scanEmits(expandedMachineProg.topStmts);
  for (const st of expandedMachineProg.states) {
    scanEmits(st.entry);
    scanEmits(st.body);
    scanEmits(st.exit);
    for (const h of st.onHandlers) scanEmits(h.action);
    for (const t of st.timers) scanEmits(t.action);
  }
  for (const req of contract.emits) {
    if (!emitted.has(req.name)) {
      diagnostics.push({
        severity: "error",
        message: `Machine '${machine.name}' violates contract '${contract.name}': never emits required event '${req.name}'`,
        span: machine.span,
      });
    }
  }

  // Collect declared views
  const views = new Set<string>((expandedMachineProg.views ?? []).map((v) => v.name));
  for (const req of contract.views) {
    if (!views.has(req.name)) {
      diagnostics.push({
        severity: "error",
        message: `Machine '${machine.name}' violates contract '${contract.name}': missing required view '${req.name}'`,
        span: machine.span,
      });
    }
  }
}

/**
 * Applies durable machine-level (`machine M under p { ... }`), state-level (`state S under p { ... }`),
 * and handler-level (`on ev under p { ... }`) monotonic `under` policies by wrapping each block
 * in `with_ctx` BEFORE repeat desugaring so lexical `retry`, `budget`, `caps`, `flags`, `seed`, and `cwd`
 * propagate automatically across the entire state lifecycle and unwind on transition.
 */
export function applyDurableUnderPolicies(prog: Program): Program {
  const machinePolicies = prog.underContexts ?? [];
  const hasAny =
    machinePolicies.length > 0 ||
    prog.states.some(
      (s) =>
        (s.underContexts && s.underContexts.length > 0) ||
        s.onHandlers.some((h) => h.underContexts && h.underContexts.length > 0),
    );
  if (!hasAny) return prog;

  const wrapStmts = (stmts: Stmt[], contexts: PolicyRef[], span: Span): Stmt[] => {
    if (stmts.length === 0 || contexts.length === 0) return stmts;
    return [
      {
        kind: "expr",
        expr: { kind: "with_ctx", contexts, body: stmts, span },
        span,
      },
    ];
  };

  return {
    ...prog,
    underContexts: undefined,
    topStmts: machinePolicies.length > 0 ? wrapStmts(prog.topStmts, machinePolicies, prog.topStmts[0]?.span ?? { line: 1, col: 1 }) : prog.topStmts,
    states: prog.states.map((st) => {
      if (st.isFinal) return st;
      const statePolicies = [...machinePolicies, ...(st.underContexts ?? [])];
      return {
        ...st,
        underContexts: undefined,
        entry: wrapStmts(st.entry, statePolicies, st.span),
        body: wrapStmts(st.body, statePolicies, st.span),
        onHandlers: st.onHandlers.map((h) => {
          const combined = [...statePolicies, ...(h.underContexts ?? [])];
          return {
            ...h,
            underContexts: undefined,
            action: wrapStmts(h.action, combined, h.span),
          };
        }),
        timers: st.timers.map((t) => ({
          ...t,
          action: wrapStmts(t.action, statePolicies, t.span),
        })),
      };
    }),
  };
}

const FAILURE_FINAL_RE = /^(err|fail|failed|error|errored|reject|rejected|abort|aborted|expired|timed_out|timedOut|cancelled|canceled)$/i;

/**
 * Harel orthogonal region static lowering for statechart `parallel { ... } { ... }` and `race { ... } { ... }`.
 * Compiles 2+ concurrent branches (either `name = run Child(...)` or inline `name { state ... }`)
 * into a single `.wasm` statechart with full snapshot durability, sibling exit-hook cancellation,
 * Mermaid visualization, and exhaustive `verifyWasm` interleaving verification!
 */
export function lowerConcurrentRegions(
  prog: Program,
  extraMachines: MachineDecl[],
  extraTraits: TraitDecl[],
  diagnostics: ComposeDiagnostic[],
): Program {
  const hasConcurrentRegion = (states: StateDecl[]): boolean =>
    states.some((s) => Boolean(s.concurrentRegion) || (s.children ? hasConcurrentRegion(s.children) : false));
  if (!hasConcurrentRegion(prog.states)) return prog;

  const machineMap = new Map<string, MachineDecl>();
  for (const m of extraMachines) machineMap.set(m.name, m);
  for (const m of prog.machines) machineMap.set(m.name, m);

  const mergedUses = new Set<string>(prog.uses);
  const mergedPolicies = [...(prog.policies ?? [])];
  const mergedFns = [...prog.fns];
  const mergedFrames = [...prog.frames];
  const mergedGrammars = [...prog.grammars];
  const mergedVars: VarDecl[] = [...prog.vars];
  const mergedInvariants = [...prog.invariants];

  const seenPolicies = new Set(mergedPolicies.map((p) => p.name));
  const seenFns = new Set(mergedFns.map((f) => f.name));
  const seenFrames = new Set(mergedFrames.map((f) => f.name));
  const seenGrammars = new Set(mergedGrammars.map((g) => g.name));
  const seenVars = new Set(mergedVars.map((v) => v.name));

  interface ParallelRegionMeta {
    parentState: StateDecl;
    resolvedBranches: Array<{
      name: string;
      nonFinal: StateDecl[];
      initStateName: string;
      varInitStmts: Stmt[];
      renameStmts: (stmts: Stmt[]) => Stmt[];
    }>;
    compositeName: (tuple: string[]) => string;
    initTuple: string[];
    tuples: string[][];
    sentinel: string;
  }
  const parallelMetaByName = new Map<string, ParallelRegionMeta>();

  const lowerStateList = (states: StateDecl[]): StateDecl[] => {
    const outStates: StateDecl[] = [];

    for (const parentState of states) {
      if (!parentState.concurrentRegion) {
        if (parentState.children && parentState.children.length > 0) {
          outStates.push({ ...parentState, children: lowerStateList(parentState.children) });
        } else {
          outStates.push(parentState);
        }
        continue;
      }

    const region = parentState.concurrentRegion;
    if (region.branches.length < 2) {
      diagnostics.push({
        severity: "error",
        message: `'${region.mode}' block in state '${parentState.name}' requires at least 2 branches`,
        span: region.span,
      });
      outStates.push({ ...parentState, concurrentRegion: undefined });
      continue;
    }

    interface ResolvedBranch {
      name: string;
      prog: Program;
      nonFinal: StateDecl[];
      finalSet: Set<string>;
      initStateName: string;
      varRenames: Map<string, string>;
      outVar: string;
      finalVar: string;
      varInitStmts: Stmt[];
      initStmts: Stmt[];
      renameExpr: (e: Expr) => Expr;
      renameStmts: (stmts: Stmt[]) => Stmt[];
    }

    const resolvedBranches: ResolvedBranch[] = [];
    let branchError = false;

    for (const br of region.branches) {
      let brProg: Program | undefined;
      if (br.inlineProgram) {
        brProg = br.inlineProgram;
      } else if (br.machine) {
        const decl = machineMap.get(br.machine);
        if (!decl) {
          diagnostics.push({
            severity: "error",
            message: `Unknown machine '${br.machine}' in '${region.mode}' branch '${br.name}' of state '${parentState.name}'`,
            span: br.span,
          });
          branchError = true;
          continue;
        }
        brProg = decl.program;
      }
      if (!brProg) continue;

      // Ergonomics: if an inline region defines handlers directly at region level
      // (without wrapping them in `state active { ... }`), synthesize an initial non-final state
      // BEFORE `expandTraits` (which otherwise clears `globalOnHandlers` when there are no non-final states).
      if (
        brProg.states.filter((s) => !s.isFinal).length === 0 &&
        (brProg.globalOnHandlers.length > 0 || brProg.globalTimers.length > 0)
      ) {
        const synthState: StateDecl = {
          name: "active",
          isFinal: false,
          params: [],
          vars: [],
          entry: [],
          exit: [],
          body: [],
          onHandlers: [...brProg.globalOnHandlers],
          timers: [...brProg.globalTimers],
          span: br.span,
        };
        // Also synthesize any missing final states targeted by shorthand transitions (e.g. `-> ok(score)` / `-> failed(why)`).
        const existingNames = new Set<string>(["active", ...brProg.states.map((s) => s.name)]);
        const extraFinals: StateDecl[] = [];
        const collectTargets = (stmts: Stmt[], directTarget?: TransitionTarget) => {
          const visitTarget = (t?: TransitionTarget) => {
            if (!t || existingNames.has(t.state)) return;
            existingNames.add(t.state);
            extraFinals.push({
              name: t.state,
              isFinal: true,
              params: t.args.map((_, idx) => ({ name: `v${idx}` })),
              vars: [],
              entry: [],
              exit: [],
              body: [],
              onHandlers: [],
              timers: [],
              span: br.span,
            });
          };
          visitTarget(directTarget);
          for (const st of stmts) {
            if (st.kind === "transition") visitTarget(st.target);
            else if (st.kind === "if") {
              collectTargets(st.thenBranch);
              collectTargets(st.elseBranch);
            }
          }
        };
        for (const h of synthState.onHandlers) collectTargets(h.action, h.target);
        for (const tm of synthState.timers) collectTargets(tm.action, tm.target);
        brProg = {
          ...brProg,
          globalOnHandlers: [],
          globalTimers: [],
          states: [synthState, ...brProg.states, ...extraFinals],
        };
      }

      brProg = lowerChildRuns(brProg, [...extraMachines, ...prog.machines], [...extraTraits, ...(prog.traits ?? [])], diagnostics);
      brProg = expandTraits(brProg, [...extraTraits, ...(prog.traits ?? [])], diagnostics);
      brProg = lowerCompoundStates(brProg, diagnostics, { skipRaise: true });
      brProg = applyDurableUnderPolicies(brProg);

      // Ergonomics: attach region-level `entry { ... }` / `exit { ... }` hooks onto the region's non-final states.
      if ((brProg.regionEntry && brProg.regionEntry.length > 0) || (brProg.regionExit && brProg.regionExit.length > 0)) {
        const rEntry = brProg.regionEntry ?? [];
        const rExit = brProg.regionExit ?? [];
        let firstNonFinal = true;
        brProg = {
          ...brProg,
          states: brProg.states.map((s) => {
            if (s.isFinal) return s;
            const entry = firstNonFinal && rEntry.length > 0 ? [...rEntry, ...s.entry] : s.entry;
            firstNonFinal = false;
            const exit = rExit.length > 0 ? [...s.exit, ...rExit] : s.exit;
            return { ...s, entry, exit };
          }),
        };
      }

      const nonFinal = brProg.states.filter((s) => !s.isFinal);
      const finalSet = new Set(brProg.states.filter((s) => s.isFinal).map((s) => s.name));
      if (nonFinal.length === 0) {
        diagnostics.push({
          severity: "error",
          message: `Branch '${br.name}' in '${region.mode}' of state '${parentState.name}' has no non-final states`,
          span: br.span,
        });
        branchError = true;
        continue;
      }

      for (const u of brProg.uses) mergedUses.add(u);
      for (const p of brProg.policies ?? []) {
        if (!seenPolicies.has(p.name)) { seenPolicies.add(p.name); mergedPolicies.push(p); }
      }
      for (const fn of brProg.fns) {
        if (!seenFns.has(fn.name)) { seenFns.add(fn.name); mergedFns.push(fn); }
      }
      for (const fr of brProg.frames) {
        if (!seenFrames.has(fr.name)) { seenFrames.add(fr.name); mergedFrames.push(fr); }
      }
      for (const gr of brProg.grammars) {
        if (!seenGrammars.has(gr.name)) { seenGrammars.add(gr.name); mergedGrammars.push(gr); }
      }

      const varPrefix = `__par_${parentState.name}__${br.name}__`;
      const varRenames = new Map<string, string>();
      const outVar = `${varPrefix}out`;
      const finalVar = `${varPrefix}final`;

      const addVar = (v: VarDecl) => {
        if (!seenVars.has(v.name)) {
          seenVars.add(v.name);
          mergedVars.push(v);
        }
      };

      addVar({ name: outVar, sealed: false, init: { kind: "null", span: br.span }, span: br.span });
      addVar({ name: finalVar, sealed: false, init: { kind: "string", parts: [{ kind: "text", value: "" }], span: br.span }, span: br.span });

      for (const inp of brProg.inputs) {
        const renamed = `${varPrefix}${inp.name}`;
        varRenames.set(inp.name, renamed);
        addVar({ name: renamed, sealed: false, init: inp.defaultExpr ?? { kind: "null", span: inp.span }, span: inp.span });
      }
      for (const v of brProg.vars) {
        const renamed = `${varPrefix}${v.name}`;
        varRenames.set(v.name, renamed);
        addVar({ ...v, name: renamed });
      }

      const renameExpr = (e: Expr): Expr => {
        switch (e.kind) {
          case "ident":
            return varRenames.has(e.name) ? { ...e, name: varRenames.get(e.name)! } : e;
          case "string":
            return { ...e, parts: e.parts.map((p) => (p.kind === "expr" ? { ...p, expr: renameExpr(p.expr) } : p)) };
          case "shell":
            return { ...e, parts: e.parts.map((p) => (p.kind === "expr" ? { ...p, expr: renameExpr(p.expr) } : p)) };
          case "list":
            return { ...e, items: e.items.map(renameExpr) };
          case "spread":
            return { ...e, expr: renameExpr(e.expr) };
          case "record":
            return { ...e, entries: e.entries.map((en) => ({ ...en, value: renameExpr(en.value) })) };
          case "prop":
            return { ...e, object: renameExpr(e.object) };
          case "index":
            return { ...e, object: renameExpr(e.object), index: renameExpr(e.index) };
          case "call":
            return {
              ...e,
              callee: renameExpr(e.callee),
              args: e.args.map(renameExpr),
              namedArgs: e.namedArgs.map((na) => ({ ...na, value: renameExpr(na.value) })),
            };
          case "unary":
          case "try":
          case "try_propagate":
            return { ...e, expr: renameExpr(e.expr) };
          case "binary":
            return { ...e, left: renameExpr(e.left), right: renameExpr(e.right) };
          case "range":
            return { ...e, start: renameExpr(e.start), end: renameExpr(e.end) };
          case "quantifier":
            return { ...e, domain: renameExpr(e.domain), body: renameExpr(e.body) };
          case "ternary":
            return { ...e, cond: renameExpr(e.cond), thenExpr: renameExpr(e.thenExpr), elseExpr: renameExpr(e.elseExpr) };
          case "lambda":
            return { ...e, body: renameExpr(e.body) };
          case "pipe":
            return {
              ...e,
              left: renameExpr(e.left),
              stage:
                e.stage.kind === "verb"
                  ? { ...e.stage, args: e.stage.args.map(renameExpr), namedArgs: e.stage.namedArgs.map((na) => ({ ...na, value: renameExpr(na.value) })) }
                  : e.stage.kind === "lambda"
                    ? { ...e.stage, body: renameExpr(e.stage.body) }
                    : { ...e.stage, parts: e.stage.parts.map((p) => (p.kind === "expr" ? { ...p, expr: renameExpr(p.expr) } : p)) },
            };
          case "match":
            return {
              ...e,
              subject: renameExpr(e.subject),
              arms: e.arms.map((a) => ({ ...a, guard: a.guard ? renameExpr(a.guard) : undefined, body: renameStmts(a.body) })),
            };
          case "transact":
          case "try_block":
          case "with_ctx":
            return { ...e, body: renameStmts(e.body) };
          case "concurrent_expr":
            return { ...e, branches: e.branches.map((b) => ({ ...b, expr: renameExpr(b.expr) })) };
          default:
            return e;
        }
      };

      const renameStmts = (stmts: Stmt[]): Stmt[] =>
        stmts.map((s) => {
          switch (s.kind) {
            case "assign":
              return { ...s, name: varRenames.get(s.name) ?? s.name, value: renameExpr(s.value) };
            case "var":
              return { ...s, decl: { ...s.decl, init: renameExpr(s.decl.init) } };
            case "emit":
              return { ...s, args: s.args.map(renameExpr) };
            case "raise":
              return { ...s, args: s.args.map(renameExpr) };
            case "if":
              return { ...s, cond: renameExpr(s.cond), thenBranch: renameStmts(s.thenBranch), elseBranch: renameStmts(s.elseBranch) };
            case "for":
              return { ...s, iterable: renameExpr(s.iterable), body: renameStmts(s.body) };
            case "return":
              return { ...s, value: s.value ? renameExpr(s.value) : undefined };
            case "expr":
              return { ...s, expr: renameExpr(s.expr) };
            case "transition":
              return { ...s, target: { ...s.target, args: s.target.args.map(renameExpr) } };
            default:
              return s;
          }
        });

      const initStmts: Stmt[] = [
        { kind: "assign", name: outVar, op: "=", value: { kind: "null", span: br.span }, span: br.span },
        { kind: "assign", name: finalVar, op: "=", value: { kind: "string", parts: [{ kind: "text", value: "" }], span: br.span }, span: br.span },
      ];
      for (let i = 0; i < brProg.inputs.length; i++) {
        const inp = brProg.inputs[i];
        const renamed = varRenames.get(inp.name)!;
        const named = br.namedArgs.find((na) => na.name === inp.name);
        const val = named ? named.value : br.args[i] ?? inp.defaultExpr ?? { kind: "null", span: br.span };
        initStmts.push({ kind: "assign", name: renamed, op: "=", value: val, span: br.span });
      }
      for (const v of brProg.vars) {
        initStmts.push({ kind: "assign", name: varRenames.get(v.name)!, op: "=", value: renameExpr(v.init), span: v.span });
      }

      const varInitStmts = [...initStmts];
      const initStateName = brProg.initialState ?? nonFinal[0].name;
      const initStateObj = nonFinal.find((s) => s.name === initStateName) ?? nonFinal[0];
      initStmts.push(...renameStmts(initStateObj.entry), ...renameStmts(initStateObj.body));

      resolvedBranches.push({
        name: br.name,
        prog: brProg,
        nonFinal,
        finalSet,
        initStateName: initStateObj.name,
        varRenames,
        outVar,
        finalVar,
        varInitStmts,
        initStmts,
        renameExpr,
        renameStmts,
      });
    }

    if (branchError || resolvedBranches.length < 2) {
      outStates.push({ ...parentState, concurrentRegion: undefined });
      continue;
    }

    const allDoneHandler = region.handlers.find((h) => h.event === "all_done" || h.event === "done");
    const anyFailedHandler = region.handlers.find((h) => h.event === "any_failed" || h.event === "failed");
    const wonHandler = region.handlers.find((h) => h.event === "won" || h.event === "done");
    const allFailedHandler = region.handlers.find((h) => h.event === "all_failed" || h.event === "failed");

    const sentinel = region.mode === "parallel" ? "__done__" : "__failed__";
    const includeSentinel = region.mode === "parallel" || Boolean(allFailedHandler);

    // Build Cartesian product of branch states
    const perBranchOptions: string[][] = resolvedBranches.map((rb) => [
      ...rb.nonFinal.map((s) => s.name),
      ...(includeSentinel ? [sentinel] : []),
    ]);

    const tuples: string[][] = [];
    const buildTuples = (idx: number, acc: string[]) => {
      if (tuples.length > 65) return;
      if (idx === perBranchOptions.length) {
        if (acc.every((x) => x === sentinel)) return; // terminal combination triggers join handler directly
        tuples.push([...acc]);
        return;
      }
      for (const opt of perBranchOptions[idx]) {
        acc.push(opt);
        buildTuples(idx + 1, acc);
        acc.pop();
      }
    };
    buildTuples(0, []);

    if (tuples.length > 64) {
      diagnostics.push({
        severity: "error",
        message: `'${region.mode}' region in state '${parentState.name}' expands to >64 composite states; split into smaller sub-machines or a 'flow'`,
        span: region.span,
      });
      outStates.push({ ...parentState, concurrentRegion: undefined });
      continue;
    }

    const compositeName = (tuple: string[]) =>
      `${parentState.name}__${tuple.map((s) => (s === "__done__" ? "done" : s === "__failed__" ? "failed" : s)).join("__")}`;

    const initTuple = resolvedBranches.map((rb) => rb.initStateName);
    parallelMetaByName.set(parentState.name, { parentState, resolvedBranches, compositeName, initTuple, tuples, sentinel });

    // Parent entry state initializes all branches and transitions into initial composite state
    const entryStmts: Stmt[] = [...parentState.body];
    for (const rb of resolvedBranches) {
      entryStmts.push(...rb.initStmts);
    }
    entryStmts.push({
      kind: "transition",
      target: { state: compositeName(initTuple), args: [], span: region.span },
      span: region.span,
    });

    outStates.push({
      ...parentState,
      body: entryStmts,
      concurrentRegion: undefined,
      onHandlers: [],
      timers: [],
    });

    const invokeJoinHandler = (handler: OnHandler | undefined, boundArgs: Expr[], span: Span): { stmts: Stmt[]; target?: TransitionTarget } => {
      if (!handler) return { stmts: [] };
      const stmts: Stmt[] = [];
      for (let i = 0; i < handler.params.length; i++) {
        stmts.push({
          kind: "assign",
          name: handler.params[i],
          op: "=",
          value: boundArgs[i] ?? { kind: "null", span },
          span,
        });
      }
      stmts.push(...handler.action);
      return { stmts, target: handler.target };
    };

    const collectSiblingExits = (tuple: string[], excludeIdx: number): Stmt[] => {
      const exits: Stmt[] = [];
      for (let j = 0; j < resolvedBranches.length; j++) {
        if (j === excludeIdx) continue;
        const stName = tuple[j];
        if (stName === sentinel) continue;
        const stObj = resolvedBranches[j].nonFinal.find((s) => s.name === stName);
        if (stObj && stObj.exit.length > 0) {
          exits.push(...resolvedBranches[j].renameStmts(stObj.exit));
        }
      }
      return exits;
    };

    const rewriteBranchTransition = (
      tuple: string[],
      branchIdx: number,
      fromState: StateDecl,
      target: TransitionTarget,
    ): { stmts: Stmt[]; target?: TransitionTarget } => {
      const rb = resolvedBranches[branchIdx];
      const sp = target.span;
      const stmts: Stmt[] = [];
      if (fromState.exit.length > 0) {
        stmts.push(...rb.renameStmts(fromState.exit));
      }

      if (rb.finalSet.has(target.state)) {
        const outExpr: Expr = target.args.length > 0 ? rb.renameExpr(target.args[0]) : { kind: "null", span: sp };
        stmts.push({ kind: "assign", name: rb.outVar, op: "=", value: outExpr, span: sp });
        stmts.push({
          kind: "assign",
          name: rb.finalVar,
          op: "=",
          value: { kind: "string", parts: [{ kind: "text", value: target.state }], span: sp },
          span: sp,
        });
        const isFail = FAILURE_FINAL_RE.test(target.state);

        if (region.mode === "parallel") {
          if (isFail && anyFailedHandler) {
            stmts.push(...collectSiblingExits(tuple, branchIdx));
            const joined = invokeJoinHandler(
              anyFailedHandler,
              [
                { kind: "string", parts: [{ kind: "text", value: rb.name }], span: sp },
                { kind: "ident", name: rb.outVar, span: sp },
              ],
              sp,
            );
            return { stmts: [...stmts, ...joined.stmts], target: joined.target };
          }
          const nextTuple = [...tuple];
          nextTuple[branchIdx] = "__done__";
          if (nextTuple.every((x) => x === "__done__")) {
            const outExprs: Expr[] = resolvedBranches.map((b) => ({ kind: "ident", name: b.outVar, span: sp }));
            const joined = invokeJoinHandler(allDoneHandler, outExprs, sp);
            return { stmts: [...stmts, ...joined.stmts], target: joined.target };
          }
          return { stmts, target: { state: compositeName(nextTuple), args: [], span: sp } };
        } else {
          // race mode
          if (isFail && allFailedHandler) {
            const nextTuple = [...tuple];
            nextTuple[branchIdx] = "__failed__";
            if (nextTuple.every((x) => x === "__failed__")) {
              const errRec: Expr = {
                kind: "record",
                entries: resolvedBranches.map((b) => ({
                  key: b.name,
                  value: { kind: "ident", name: b.outVar, span: sp },
                })),
                span: sp,
              };
              const joined = invokeJoinHandler(allFailedHandler, [errRec], sp);
              return { stmts: [...stmts, ...joined.stmts], target: joined.target };
            }
            return { stmts, target: { state: compositeName(nextTuple), args: [], span: sp } };
          }
          // First winner! Cancel all active sibling branches!
          stmts.push(...collectSiblingExits(tuple, branchIdx));
          const joined = invokeJoinHandler(
            wonHandler,
            [
              { kind: "string", parts: [{ kind: "text", value: rb.name }], span: sp },
              { kind: "ident", name: rb.outVar, span: sp },
            ],
            sp,
          );
          return { stmts: [...stmts, ...joined.stmts], target: joined.target };
        }
      }

      // Transition to another non-final state within branch `branchIdx`
      const nextStObj = rb.nonFinal.find((s) => s.name === target.state);
      if (nextStObj) {
        for (let pi = 0; pi < nextStObj.params.length; pi++) {
          const val = target.args[pi]
            ? rb.renameExpr(target.args[pi])
            : nextStObj.params[pi].defaultExpr
              ? rb.renameExpr(nextStObj.params[pi].defaultExpr!)
              : { kind: "null" as const, span: sp };
          stmts.push({ kind: "assign", name: nextStObj.params[pi].name, op: "=", value: val, span: sp });
        }
        stmts.push(...rb.renameStmts(nextStObj.entry), ...rb.renameStmts(nextStObj.body));
        const nextTuple = [...tuple];
        nextTuple[branchIdx] = target.state;
        return { stmts, target: { state: compositeName(nextTuple), args: [], span: sp } };
      }

      // Direct SCXML branch escape to a state OUTSIDE the parallel parent (IRP 570):
      // Preempt & run `exit` on all active orthogonal sibling branches before jumping out!
      stmts.push(...collectSiblingExits(tuple, branchIdx));
      return {
        stmts,
        target: { ...target, args: target.args.map((a) => rb.renameExpr(a)) },
      };
    };

    const rewriteBranchStmtsWithTransitions = (
      stmts: Stmt[],
      tuple: string[],
      branchIdx: number,
      fromState: StateDecl,
    ): Stmt[] => {
      const rb = resolvedBranches[branchIdx];
      const out: Stmt[] = [];
      for (const s of stmts) {
        if (s.kind === "transition") {
          const rw = rewriteBranchTransition(tuple, branchIdx, fromState, s.target);
          out.push(...rw.stmts);
          if (rw.target) out.push({ kind: "transition", target: rw.target, span: s.span });
        } else if (s.kind === "if") {
          out.push({
            ...s,
            cond: rb.renameExpr(s.cond),
            thenBranch: rewriteBranchStmtsWithTransitions(s.thenBranch, tuple, branchIdx, fromState),
            elseBranch: rewriteBranchStmtsWithTransitions(s.elseBranch, tuple, branchIdx, fromState),
          });
        } else if (s.kind === "for") {
          out.push({
            ...s,
            iterable: rb.renameExpr(s.iterable),
            body: rewriteBranchStmtsWithTransitions(s.body, tuple, branchIdx, fromState),
          });
        } else if (s.kind === "expr" && s.expr.kind === "match") {
          out.push({
            ...s,
            expr: {
              ...s.expr,
              subject: rb.renameExpr(s.expr.subject),
              arms: s.expr.arms.map((a) => ({
                ...a,
                guard: a.guard ? rb.renameExpr(a.guard) : undefined,
                body: rewriteBranchStmtsWithTransitions(a.body, tuple, branchIdx, fromState),
              })),
            },
          });
        } else {
          out.push(...rb.renameStmts([s]));
        }
      }
      return out;
    };

    for (const tuple of tuples) {
      const compOns: OnHandler[] = [];
      const compTimers: TimerHandler[] = [];
      const handledEvents = new Set<string>();

      // Group active branch handlers by event so W3C SCXML broadcast works when 2+ orthogonal regions
      // listen to the same event (IRP 401/402): all matching regions advance atomically in one microstep!
      const byEvent = new Map<string, Array<{ bIdx: number; bState: StateDecl; rb: ResolvedBranch; h: OnHandler }>>();
      for (let bIdx = 0; bIdx < resolvedBranches.length; bIdx++) {
        const stName = tuple[bIdx];
        if (stName === sentinel) continue;
        const rb = resolvedBranches[bIdx];
        const bState = rb.nonFinal.find((s) => s.name === stName)!;

        for (const h of bState.onHandlers) {
          const list = byEvent.get(h.event) ?? [];
          list.push({ bIdx, bState, rb, h });
          byEvent.set(h.event, list);
        }

        for (const t of bState.timers) {
          const action = rewriteBranchStmtsWithTransitions(t.action, tuple, bIdx, bState);
          let target: TransitionTarget | undefined;
          let extra: Stmt[] = [];
          if (t.target) {
            const rw = rewriteBranchTransition(tuple, bIdx, bState, t.target);
            extra = rw.stmts;
            target = rw.target;
          }
          compTimers.push({
            ...t,
            guard: t.guard ? rb.renameExpr(t.guard) : undefined,
            action: [...action, ...extra],
            target,
          });
        }
      }

      const buildBroadcastHandler = (
        subset: Array<{ bIdx: number; bState: StateDecl; rb: ResolvedBranch; h: OnHandler }>,
        guardExpr: Expr | undefined,
      ): OnHandler => {
        const curTuple = [...tuple];
        const combinedAction: Stmt[] = [];
        let finalTarget: TransitionTarget | undefined;
        let joinedOut = false;
        const sp = subset[0]!.h.span;

        for (const { bIdx, bState, rb, h } of subset) {
          combinedAction.push(...rb.renameStmts(h.action));
          if (!h.target) continue;
          combinedAction.push(...rb.renameStmts(bState.exit));
          if (rb.finalSet.has(h.target.state)) {
            const outVal: Expr =
              h.target.args.length === 1
                ? rb.renameExpr(h.target.args[0]!)
                : h.target.args.length > 1
                  ? { kind: "list", items: h.target.args.map((a) => rb.renameExpr(a)), span: sp }
                  : { kind: "null", span: sp };
            combinedAction.push({ kind: "assign", name: rb.outVar, op: "=", value: outVal, span: sp });
            combinedAction.push({
              kind: "assign",
              name: rb.finalVar,
              op: "=",
              value: { kind: "string", parts: [{ kind: "text", value: h.target.state }], span: sp },
              span: sp,
            });
            const failLike = FAILURE_FINAL_RE.test(h.target.state);
            if (region.mode === "parallel" && failLike && anyFailedHandler) {
              combinedAction.push(...collectSiblingExits(curTuple, bIdx));
              const joined = invokeJoinHandler(
                anyFailedHandler,
                [{ kind: "string", parts: [{ kind: "text", value: rb.name }], span: sp }, { kind: "ident", name: rb.outVar, span: sp }],
                sp,
              );
              combinedAction.push(...joined.stmts);
              finalTarget = joined.target;
              joinedOut = true;
              break;
            }
            curTuple[bIdx] = sentinel;
          } else {
            const nextStObj = rb.nonFinal.find((s) => s.name === h.target!.state);
            if (nextStObj) {
              for (let pi = 0; pi < nextStObj.params.length; pi++) {
                const val = h.target.args[pi]
                  ? rb.renameExpr(h.target.args[pi]!)
                  : nextStObj.params[pi]!.defaultExpr
                    ? rb.renameExpr(nextStObj.params[pi]!.defaultExpr!)
                    : { kind: "null" as const, span: sp };
                combinedAction.push({ kind: "assign", name: nextStObj.params[pi]!.name, op: "=", value: val, span: sp });
              }
              combinedAction.push(...rb.renameStmts(nextStObj.entry), ...rb.renameStmts(nextStObj.body));
            }
            curTuple[bIdx] = h.target.state;
          }
        }

        if (!joinedOut) {
          if (region.mode === "parallel" && curTuple.every((x) => x === sentinel) && allDoneHandler) {
            const joined = invokeJoinHandler(
              allDoneHandler,
              resolvedBranches.map((b) => ({ kind: "ident" as const, name: b.outVar, span: sp })),
              sp,
            );
            combinedAction.push(...joined.stmts);
            finalTarget = joined.target;
          } else if (curTuple.some((v, idx) => v !== tuple[idx])) {
            finalTarget = { state: compositeName(curTuple), args: [], span: sp };
          }
        }

        return {
          ...subset[0]!.h,
          guard: guardExpr,
          action: combinedAction,
          target: finalTarget,
        };
      };

      const isExternalEscape = (e: { rb: ResolvedBranch; h: OnHandler }): boolean =>
        Boolean(e.h.target && !e.rb.finalSet.has(e.h.target.state) && !e.rb.nonFinal.some((s) => s.name === e.h.target!.state));
      const reportedParallelRaces = new Set<string>();

      for (const [evName, entries] of byEvent) {
        const distinctBranches = new Set(entries.map((e) => e.bIdx));
        if (evName !== "*" && distinctBranches.size >= 2 && distinctBranches.size <= 4) {
          // One primary handler per branch (preserving declaration order)
          const perBranch: Array<{ bIdx: number; bState: StateDecl; rb: ResolvedBranch; h: OnHandler }> = [];
          const seenB = new Set<number>();
          for (const e of entries) {
            if (!seenB.has(e.bIdx)) {
              seenB.add(e.bIdx);
              perBranch.push(e);
            }
          }

          // SCXML parallel escape conflict check (IRP 570 / 405b):
          const escaping = perBranch.filter(isExternalEscape);
          if (escaping.length >= 2) {
            const distinctEscapeTargets = new Set(escaping.map((e) => e.h.target!.state));
            if (distinctEscapeTargets.size > 1 && escaping.every((e) => !e.h.guard)) {
              const rKey = `${parentState.name}|${evName}`;
              if (!reportedParallelRaces.has(rKey)) {
                reportedParallelRaces.add(rKey);
                diagnostics.push({
                  severity: "error",
                  message: `Ambiguous SCXML parallel escape race on event '${evName}': branches '${escaping[0]!.rb.name}' (-> ${escaping[0]!.h.target!.state}) and '${escaping[1]!.rb.name}' (-> ${escaping[1]!.h.target!.state}) escape '${parentState.name}' to different target states`,
                  span: escaping[0]!.h.span,
                });
              }
              handledEvents.add(evName);
              continue;
            }
            // Same external target: run all branch actions + all active sibling exits -> shared external target
            if (distinctEscapeTargets.size === 1) {
              const combined: Stmt[] = [];
              for (const e of escaping) combined.push(...e.rb.renameStmts(e.h.action));
              combined.push(...collectSiblingExits(tuple, -1));
              compOns.push({
                ...escaping[0]!.h,
                guard: undefined,
                action: combined,
                target: escaping[0]!.h.target,
              });
              handledEvents.add(evName);
              continue;
            }
          }
          if (escaping.length === 1 && !escaping[0]!.h.guard) {
            // Single unguarded escaping branch cleanly preempts sibling internal moves (exact SCXML preemption!)
            const esc = escaping[0]!;
            const rw = rewriteBranchTransition(tuple, esc.bIdx, esc.bState, esc.h.target!);
            compOns.push({
              ...esc.h,
              guard: undefined,
              action: [...esc.rb.renameStmts(esc.h.action), ...rw.stmts],
              target: rw.target,
            });
            handledEvents.add(evName);
            continue;
          }

          if (perBranch.every((e) => !e.h.guard)) {
            compOns.push(buildBroadcastHandler(perBranch, undefined));
          } else {
            // Emit subsets from largest (all matching branches) down to single branches so
            // exact W3C SCXML maximal simultaneous broadcast fires for guarded orthogonal regions!
            const k = perBranch.length;
            const subsets: Array<typeof perBranch> = [];
            for (let mask = (1 << k) - 1; mask >= 1; mask--) {
              const sub: typeof perBranch = [];
              for (let i = 0; i < k; i++) if ((mask & (1 << i)) !== 0) sub.push(perBranch[i]!);
              subsets.push(sub);
            }
            subsets.sort((a, b) => b.length - a.length);
            for (const sub of subsets) {
              const guards = sub
                .filter((e) => e.h.guard)
                .map((e) => e.rb.renameExpr(e.h.guard!));
              let conj: Expr | undefined;
              for (const g of guards) {
                conj = conj ? { kind: "binary", op: "&&", left: conj, right: g, span: g.span } : g;
              }
              compOns.push(buildBroadcastHandler(sub, conj));
              if (!conj) break; // Unconditional subset reached — smaller subsets are unreachable
            }
          }
          handledEvents.add(evName);
        } else {
          for (const { bIdx, bState, rb, h } of entries) {
            const action = rewriteBranchStmtsWithTransitions(h.action, tuple, bIdx, bState);
            let target: TransitionTarget | undefined;
            let extra: Stmt[] = [];
            if (h.target) {
              const rw = rewriteBranchTransition(tuple, bIdx, bState, h.target);
              extra = rw.stmts;
              target = rw.target;
            }
            compOns.push({
              ...h,
              guard: h.guard ? rb.renameExpr(h.guard) : undefined,
              action: [...action, ...extra],
              target,
            });
            handledEvents.add(h.event);
          }
        }
      }

      // Attach region-level timers (`after 15m -> timed_out`, cancelling active branches)
      for (const rt of region.timers) {
        const exits = collectSiblingExits(tuple, -1);
        compTimers.push({ ...rt, action: [...exits, ...rt.action] });
      }
      // Attach outer parent state's fallback onHandlers & timers (e.g., `on cancel`)
      for (const ph of parentState.onHandlers) {
        if (!handledEvents.has(ph.event)) {
          const exits = collectSiblingExits(tuple, -1);
          compOns.push({ ...ph, action: [...exits, ...ph.action] });
        }
      }
      for (const pt of parentState.timers) {
        const exits = collectSiblingExits(tuple, -1);
        compTimers.push({ ...pt, action: [...exits, ...pt.action] });
      }

      const activeExits = collectSiblingExits(tuple, -1);
      outStates.push({
        name: compositeName(tuple),
        isFinal: false,
        params: [],
        underContexts: parentState.underContexts,
        vars: [],
        entry: [],
        exit: [],
        ...(activeExits.length > 0 ? { parallelActiveExits: activeExits } : {}),
        body: [],
        onHandlers: compOns,
        timers: compTimers,
        span: region.span,
      });
    }
    }
    return outStates;
  };

  let outStates = lowerStateList(prog.states);

  // Lower SCXML multi-target transitions into parallel regions: `-> par(a2, b2)` (IRP 504b / 570c)
  const lowerParallelMultiTarget = (target: TransitionTarget): { stmts: Stmt[]; target: TransitionTarget } | null => {
    const meta = parallelMetaByName.get(target.state);
    if (!meta || target.args.length === 0) return null;
    if (!target.args.every((a) => a.kind === "ident")) return null;
    const chosen = new Map<number, { state: StateDecl; rb: ParallelRegionMeta["resolvedBranches"][number] }>();
    let hasErr = false;
    for (const arg of target.args) {
      if (arg.kind !== "ident") continue;
      const wanted = arg.name;
      const matches: Array<{ bIdx: number; state: StateDecl; rb: ParallelRegionMeta["resolvedBranches"][number] }> = [];
      meta.resolvedBranches.forEach((rb, bIdx) => {
        const st = rb.nonFinal.find((s) => s.name === wanted);
        if (st) matches.push({ bIdx, state: st, rb });
      });
      if (matches.length === 0) {
        diagnostics.push({
          severity: "error",
          message: `Unknown target state '${wanted}' in parallel state '${target.state}'`,
          span: arg.span,
        });
        hasErr = true;
        continue;
      }
      const m = matches[0]!;
      if (chosen.has(m.bIdx)) {
        const prev = chosen.get(m.bIdx)!;
        diagnostics.push({
          severity: "error",
          message: `Illegal SCXML multi-target transition: states '${prev.state.name}' and '${wanted}' belong to the same orthogonal region '${m.rb.name}' of '${target.state}'`,
          span: target.span,
        });
        hasErr = true;
        continue;
      }
      chosen.set(m.bIdx, { state: m.state, rb: m.rb });
    }
    if (hasErr) {
      return { stmts: [], target: { state: meta.compositeName(meta.initTuple), args: [], span: target.span } };
    }
    const tuple: string[] = [];
    const stmts: Stmt[] = [...meta.parentState.entry, ...meta.parentState.body];
    meta.resolvedBranches.forEach((rb, bIdx) => {
      stmts.push(...rb.varInitStmts);
      const pick = chosen.get(bIdx)?.state ?? rb.nonFinal.find((s) => s.name === rb.initStateName) ?? rb.nonFinal[0]!;
      tuple.push(pick.name);
      stmts.push(...rb.renameStmts(pick.entry), ...rb.renameStmts(pick.body));
    });
    return { stmts, target: { state: meta.compositeName(tuple), args: [], span: target.span } };
  };

  const rewriteMultiTargetStmts = (stmts: Stmt[]): Stmt[] => {
    const out: Stmt[] = [];
    for (const s of stmts) {
      if (s.kind === "transition") {
        const mt = lowerParallelMultiTarget(s.target);
        if (mt) {
          out.push(...mt.stmts, { kind: "transition", target: mt.target, span: s.span });
          continue;
        }
      } else if (s.kind === "if") {
        out.push({ ...s, thenBranch: rewriteMultiTargetStmts(s.thenBranch), elseBranch: rewriteMultiTargetStmts(s.elseBranch) });
        continue;
      } else if (s.kind === "for") {
        out.push({ ...s, body: rewriteMultiTargetStmts(s.body) });
        continue;
      }
      out.push(s);
    }
    return out;
  };

  const rewriteMultiTargetState = (st: StateDecl): StateDecl => ({
    ...st,
    entry: rewriteMultiTargetStmts(st.entry),
    body: rewriteMultiTargetStmts(st.body),
    children: st.children ? st.children.map(rewriteMultiTargetState) : undefined,
    onHandlers: st.onHandlers.map((h) => {
      const act = rewriteMultiTargetStmts(h.action);
      if (h.target) {
        const mt = lowerParallelMultiTarget(h.target);
        if (mt) return { ...h, action: [...act, ...mt.stmts], target: mt.target };
      }
      return { ...h, action: act };
    }),
    timers: st.timers.map((t) => {
      const act = rewriteMultiTargetStmts(t.action);
      if (t.target) {
        const mt = lowerParallelMultiTarget(t.target);
        if (mt) return { ...t, action: [...act, ...mt.stmts], target: mt.target };
      }
      return { ...t, action: act };
    }),
  });

  if (parallelMetaByName.size > 0) {
    outStates = outStates.map(rewriteMultiTargetState);
  }

  // Expand `in(par)`, `in(par.left.a2)`, `in(left.a2)`, and `in(a2)` across parallel composite states (IRP 396)!
  const parallelInStateMap = new Map<string, string[]>();
  const bareBranchStateOwners = new Map<string, number>();
  for (const [, meta] of parallelMetaByName) {
    for (const rb of meta.resolvedBranches) {
      for (const st of rb.nonFinal) {
        bareBranchStateOwners.set(st.name, (bareBranchStateOwners.get(st.name) ?? 0) + 1);
      }
    }
  }
  for (const [parName, meta] of parallelMetaByName) {
    const allComp = [parName, ...meta.tuples.map((t) => meta.compositeName(t))];
    parallelInStateMap.set(parName, allComp);
    meta.resolvedBranches.forEach((rb, bIdx) => {
      const branchActive = meta.tuples.filter((t) => t[bIdx] !== meta.sentinel).map((t) => meta.compositeName(t));
      if (branchActive.length > 0) parallelInStateMap.set(`${parName}.${rb.name}`, branchActive);
      for (const st of rb.nonFinal) {
        const matching = meta.tuples.filter((t) => t[bIdx] === st.name).map((t) => meta.compositeName(t));
        if (matching.length === 0) continue;
        parallelInStateMap.set(`${parName}.${rb.name}.${st.name}`, matching);
        parallelInStateMap.set(`${rb.name}.${st.name}`, matching);
        if (bareBranchStateOwners.get(st.name) === 1 && !parallelInStateMap.has(st.name)) {
          parallelInStateMap.set(st.name, matching);
        }
      }
    });
  }

  const expandParInStateExpr = (e: Expr): Expr => {
    switch (e.kind) {
      case "call":
        if (
          e.callee.kind === "ident" &&
          (e.callee.name === "inState" || e.callee.name === "in_state") &&
          e.args.length === 1 &&
          e.args[0].kind === "ident"
        ) {
          const targets = parallelInStateMap.get(e.args[0].name);
          if (targets && targets.length > 0) {
            const mk = (stName: string): Expr => ({
              kind: "call",
              callee: { kind: "ident", name: "inState", span: e.span },
              args: [{ kind: "ident", name: stName, span: e.span }],
              namedArgs: [],
              span: e.span,
            });
            let acc = mk(targets[0]!);
            for (let i = 1; i < targets.length; i++) {
              acc = { kind: "binary", op: "||", left: acc, right: mk(targets[i]!), span: e.span };
            }
            return acc;
          }
          return e;
        }
        return {
          ...e,
          callee: expandParInStateExpr(e.callee),
          args: e.args.map(expandParInStateExpr),
          namedArgs: e.namedArgs.map((na) => ({ ...na, value: expandParInStateExpr(na.value) })),
        };
      case "unary":
        return { ...e, expr: expandParInStateExpr(e.expr) };
      case "binary":
        return { ...e, left: expandParInStateExpr(e.left), right: expandParInStateExpr(e.right) };
      case "ternary":
        return { ...e, cond: expandParInStateExpr(e.cond), thenExpr: expandParInStateExpr(e.thenExpr), elseExpr: expandParInStateExpr(e.elseExpr) };
      case "record":
      case "struct_lit":
        return { ...e, entries: e.entries.map((en) => ({ ...en, value: expandParInStateExpr(en.value) })) };
      case "list":
        return { ...e, items: e.items.map(expandParInStateExpr) };
      case "prop":
        return { ...e, object: expandParInStateExpr(e.object) };
      case "index":
        return { ...e, object: expandParInStateExpr(e.object), index: expandParInStateExpr(e.index) };
      default:
        return e;
    }
  };
  const expandParInStateStmts = (stmts: Stmt[]): Stmt[] =>
    stmts.map((s) => {
      switch (s.kind) {
        case "assign":
          return { ...s, value: expandParInStateExpr(s.value) };
        case "var":
          return { ...s, decl: { ...s.decl, init: expandParInStateExpr(s.decl.init) } };
        case "if":
          return { ...s, cond: expandParInStateExpr(s.cond), thenBranch: expandParInStateStmts(s.thenBranch), elseBranch: expandParInStateStmts(s.elseBranch) };
        case "for":
          return { ...s, iterable: expandParInStateExpr(s.iterable), body: expandParInStateStmts(s.body) };
        case "return":
          return { ...s, value: s.value ? expandParInStateExpr(s.value) : undefined };
        case "expr":
          return { ...s, expr: expandParInStateExpr(s.expr) };
        case "emit":
          return { ...s, args: s.args.map(expandParInStateExpr) };
        case "raise":
          return { ...s, args: s.args.map(expandParInStateExpr) };
        default:
          return s;
      }
    });
  const expandParInStateOnState = (st: StateDecl): StateDecl => ({
    ...st,
    entry: expandParInStateStmts(st.entry),
    exit: expandParInStateStmts(st.exit),
    body: expandParInStateStmts(st.body),
    invariants: st.invariants ? st.invariants.map(expandParInStateExpr) : undefined,
    children: st.children ? st.children.map(expandParInStateOnState) : undefined,
    onHandlers: st.onHandlers.map((h) => ({
      ...h,
      guard: h.guard ? expandParInStateExpr(h.guard) : undefined,
      action: expandParInStateStmts(h.action),
    })),
    timers: st.timers.map((t) => ({
      ...t,
      guard: t.guard ? expandParInStateExpr(t.guard) : undefined,
      action: expandParInStateStmts(t.action),
    })),
  });

  if (parallelInStateMap.size > 0) {
    outStates = outStates.map(expandParInStateOnState);
  }

  return {
    ...prog,
    uses: Array.from(mergedUses),
    policies: mergedPolicies,
    fns: mergedFns.map((fn) => (parallelInStateMap.size > 0 ? { ...fn, body: expandParInStateStmts(fn.body) } : fn)),
    views: prog.views.map((vw) => (parallelInStateMap.size > 0 ? { ...vw, body: expandParInStateStmts(vw.body) } : vw)),
    frames: mergedFrames,
    grammars: mergedGrammars,
    vars: mergedVars,
    invariants: parallelInStateMap.size > 0 ? mergedInvariants.map(expandParInStateExpr) : mergedInvariants,
    eventuallyProps: parallelInStateMap.size > 0 ? prog.eventuallyProps.map(expandParInStateExpr) : prog.eventuallyProps,
    ensures: parallelInStateMap.size > 0 ? prog.ensures.map(expandParInStateExpr) : prog.ensures,
    states: outStates,
  };
}

// ============================================================================
// W3C SCXML / Harel Hierarchical Compound States Flattener
// ============================================================================

interface CompoundStateNode {
  decl: StateDecl;
  canonicalName: string;
  shortName: string;
  parent?: CompoundStateNode;
  ancestors: CompoundStateNode[]; // outermost -> innermost
  children: CompoundStateNode[];
  isCompound: boolean;
  isFinal: boolean;
  isRootFinal: boolean;
  isCompoundFinal: boolean;
  initialChild?: CompoundStateNode;
  initialLeaf: CompoundStateNode;
  descendantLeaves: CompoundStateNode[];
  varRenames: Map<string, string>; // compound-scoped var -> synthetic root var
  usesShallowHistory: boolean;
  usesDeepHistory: boolean;
  shallowHistVar?: string;
  deepHistVar?: string;
}

/**
 * Lowers W3C SCXML / Harel hierarchical compound states, state-scoped invariants,
 * parent-scoped RAII vars, shallow/deep history, compound `final` -> `on done`,
 * `internal ->` vs external `->`, and eventless `always` transitions into flat
 * leaf states with exact static LCA exit -> action -> entry microstep chains.
 */
export function lowerCompoundStates(
  prog: Program,
  diagnostics: ComposeDiagnostic[],
  opts?: { skipRaise?: boolean },
): Program {
  // Pre-scan all statements for SCXML `raise <event>[(args...)]` internal queue statements
  const raisedEventIds = new Map<string, number>();
  let maxRaiseArgs = 0;
  const scanStmtsForRaise = (stmts?: Stmt[]) => {
    if (!stmts || opts?.skipRaise) return;
    for (const s of stmts) {
      if (s.kind === "raise") {
        if (!raisedEventIds.has(s.event)) raisedEventIds.set(s.event, raisedEventIds.size + 1);
        if (s.args.length > maxRaiseArgs) maxRaiseArgs = s.args.length;
      } else if (s.kind === "if") {
        scanStmtsForRaise(s.thenBranch);
        scanStmtsForRaise(s.elseBranch);
      } else if (s.kind === "for" || s.kind === "defer") {
        scanStmtsForRaise(s.body);
      } else if (s.kind === "repeat") {
        scanStmtsForRaise(s.body);
        scanStmtsForRaise(s.fallbackBlock);
      } else if (s.kind === "expr" && s.expr.kind === "match") {
        for (const arm of s.expr.arms) scanStmtsForRaise(arm.body);
      }
    }
  };
  const scanStatesForRaise = (states: StateDecl[]) => {
    for (const s of states) {
      scanStmtsForRaise(s.entry);
      scanStmtsForRaise(s.exit);
      scanStmtsForRaise(s.body);
      scanStmtsForRaise(s.historyDefaultAction);
      scanStmtsForRaise(s.deepHistoryDefaultAction);
      for (const h of s.onHandlers) scanStmtsForRaise(h.action);
      for (const t of s.timers) scanStmtsForRaise(t.action);
      for (const a of s.alwaysHandlers ?? []) scanStmtsForRaise(a.action);
      if (s.children) scanStatesForRaise(s.children);
    }
  };
  scanStatesForRaise(prog.states);

  const hasPrefixWildcard = (states: StateDecl[]): boolean =>
    states.some(
      (s) =>
        s.onHandlers.some((h) => h.event.endsWith(".*")) ||
        (s.children ? hasPrefixWildcard(s.children) : false),
    );

  const hasHierarchyFeature = (states: StateDecl[]): boolean => {
    if (raisedEventIds.size > 0 || hasPrefixWildcard(states)) return true;
    for (const s of states) {
      if ((s.children?.length ?? 0) > 0) return true;
      if ((s.invariants?.length ?? 0) > 0) return true;
      if ((s.alwaysHandlers?.length ?? 0) > 0) return true;
      if (s.historyDefault || s.deepHistoryDefault) return true;
      if (s.onHandlers.some((h) => h.target?.internal || h.target?.state.includes("."))) return true;
      if (s.timers.some((t) => t.target?.internal || t.target?.state.includes("."))) return true;
    }
    return false;
  };
  if (!hasHierarchyFeature(prog.states)) return prog;

  const sanitize = (s: string) => s.replace(/[^A-Za-z0-9_]/g, "_");
  const nodeByCanonical = new Map<string, CompoundStateNode>();
  const allNodes: CompoundStateNode[] = [];
  const allLeaves: CompoundStateNode[] = [];
  const hierarchyMeta: StateHierarchyNode[] = [];

  const buildNode = (decl: StateDecl, parent?: CompoundStateNode): CompoundStateNode => {
    const canonicalName = parent ? `${parent.canonicalName}.${decl.name}` : decl.name;
    const ancestors = parent ? [...parent.ancestors, parent] : [];
    const rawChildren = decl.children ?? [];
    const isCompound = rawChildren.length > 0;
    if (decl.isFinal && isCompound) {
      diagnostics.push({
        severity: "error",
        message: `Final state '${canonicalName}' cannot declare child states`,
        span: decl.span,
      });
    }
    if (nodeByCanonical.has(canonicalName)) {
      diagnostics.push({
        severity: "error",
        message: `Duplicate state '${canonicalName}'`,
        span: decl.span,
      });
    }
    const varRenames = new Map<string, string>(parent ? parent.varRenames : []);
    if (isCompound) {
      for (const v of decl.vars) {
        varRenames.set(v.name, `__sc_${sanitize(canonicalName)}_${v.name}`);
      }
    }
    const node: CompoundStateNode = {
      decl,
      canonicalName,
      shortName: decl.name,
      parent,
      ancestors,
      children: [],
      isCompound,
      isFinal: decl.isFinal,
      isRootFinal: decl.isFinal && !parent,
      isCompoundFinal: decl.isFinal && !!parent,
      initialLeaf: undefined as unknown as CompoundStateNode,
      descendantLeaves: [],
      varRenames,
      usesShallowHistory: false,
      usesDeepHistory: false,
    };
    nodeByCanonical.set(canonicalName, node);
    allNodes.push(node);

    const childSeen = new Set<string>();
    let explicitInitialCount = 0;
    for (const chDecl of rawChildren) {
      if (childSeen.has(chDecl.name)) {
        diagnostics.push({
          severity: "error",
          message: `Duplicate child state '${chDecl.name}' inside '${canonicalName}'`,
          span: chDecl.span,
        });
        continue;
      }
      childSeen.add(chDecl.name);
      if (chDecl.isInitial) explicitInitialCount++;
      const chNode = buildNode(chDecl, node);
      node.children.push(chNode);
    }
    if (explicitInitialCount > 1) {
      diagnostics.push({
        severity: "error",
        message: `Compound state '${canonicalName}' has multiple 'initial' child states`,
        span: decl.span,
      });
    }

    if (isCompound) {
      node.initialChild = node.children.find((c) => c.decl.isInitial) ?? node.children[0];
      node.initialLeaf = node.initialChild.initialLeaf;
      node.descendantLeaves = node.children.flatMap((c) => c.descendantLeaves);
    } else {
      node.initialLeaf = node;
      node.descendantLeaves = [node];
      allLeaves.push(node);
    }

    hierarchyMeta.push({
      name: canonicalName,
      shortName: decl.name,
      parent: parent?.canonicalName,
      isCompound,
      isFinal: decl.isFinal,
      isInitial: Boolean(decl.isInitial || (parent && parent.initialChild === node)),
      initialChild: node.initialChild?.canonicalName,
    });
    return node;
  };

  const rootNodes = prog.states.map((s) => buildNode(s, undefined));

  // Resolve lexical state/history reference from a given node scope
  type ResolvedTarget =
    | { kind: "state"; node: CompoundStateNode; leaf: CompoundStateNode }
    | { kind: "history"; historyKind: "shallow" | "deep"; parent: CompoundStateNode }
    | { kind: "unknown"; raw: string };

  const resolveStateNode = (fromNode: CompoundStateNode | undefined, raw: string): CompoundStateNode | undefined => {
    // 1. Walk lexical ancestors (sibling / child inside current parent chain first)
    let cur = fromNode?.parent;
    while (cur) {
      const scoped = nodeByCanonical.get(`${cur.canonicalName}.${raw}`);
      if (scoped) return scoped;
      cur = cur.parent;
    }
    // 2. If `fromNode` is compound itself, also allow direct child shorthand `-> ready` on `mapped`
    if (fromNode?.isCompound) {
      const directChild = nodeByCanonical.get(`${fromNode.canonicalName}.${raw}`);
      if (directChild) return directChild;
    }
    // 3. Exact canonical name from root (e.g. `dead`, `mapped`, `mapped.ready`)
    return nodeByCanonical.get(raw);
  };

  const resolveTarget = (fromNode: CompoundStateNode | undefined, raw: string): ResolvedTarget => {
    if (raw === "history" && fromNode?.parent) {
      return { kind: "history", historyKind: "shallow", parent: fromNode.parent };
    }
    if (raw === "deepHistory" && fromNode?.parent) {
      return { kind: "history", historyKind: "deep", parent: fromNode.parent };
    }
    if (raw.endsWith(".history")) {
      const pName = raw.slice(0, -".history".length);
      const pNode = resolveStateNode(fromNode, pName);
      if (pNode?.isCompound) return { kind: "history", historyKind: "shallow", parent: pNode };
    }
    if (raw.endsWith(".deepHistory")) {
      const pName = raw.slice(0, -".deepHistory".length);
      const pNode = resolveStateNode(fromNode, pName);
      if (pNode?.isCompound) return { kind: "history", historyKind: "deep", parent: pNode };
    }
    const found = resolveStateNode(fromNode, raw);
    if (found) return { kind: "state", node: found, leaf: found.initialLeaf };
    return { kind: "unknown", raw };
  };

  // Pre-scan all targets to detect which compound states actually use shallow/deep history
  const scanTargetForHistory = (fromNode: CompoundStateNode, target?: TransitionTarget) => {
    if (!target) return;
    const r = resolveTarget(fromNode, target.state);
    if (r.kind === "history") {
      if (r.historyKind === "shallow") r.parent.usesShallowHistory = true;
      else r.parent.usesDeepHistory = true;
    }
  };
  const scanStmtsForHistory = (fromNode: CompoundStateNode, stmts: Stmt[]) => {
    for (const s of stmts) {
      if (s.kind === "transition") scanTargetForHistory(fromNode, s.target);
      else if (s.kind === "if") {
        scanStmtsForHistory(fromNode, s.thenBranch);
        scanStmtsForHistory(fromNode, s.elseBranch);
      } else if (s.kind === "for" || s.kind === "defer") {
        scanStmtsForHistory(fromNode, s.body);
      } else if (s.kind === "repeat") {
        if (s.body) scanStmtsForHistory(fromNode, s.body);
        if (s.fallback) scanTargetForHistory(fromNode, s.fallback);
        if (s.fallbackBlock) scanStmtsForHistory(fromNode, s.fallbackBlock);
      } else if (s.kind === "expr" && s.expr.kind === "match") {
        for (const arm of s.expr.arms) scanStmtsForHistory(fromNode, arm.body);
      }
    }
  };
  for (const n of allNodes) {
    scanStmtsForHistory(n, n.decl.entry);
    scanStmtsForHistory(n, n.decl.exit);
    scanStmtsForHistory(n, n.decl.body);
    for (const h of n.decl.onHandlers) {
      scanTargetForHistory(n, h.target);
      scanStmtsForHistory(n, h.action);
    }
    for (const t of n.decl.timers) {
      scanTargetForHistory(n, t.target);
      scanStmtsForHistory(n, t.action);
    }
    for (const a of n.decl.alwaysHandlers ?? []) {
      scanTargetForHistory(n, a.target);
      scanStmtsForHistory(n, a.action);
    }
  }

  // Allocate synthetic root vars for compound-scoped vars, active history slots, and SCXML internal raise queue
  const extraVars: VarDecl[] = [];
  const synthSpan: Span = { line: 1, col: 1 };
  const hasRaiseQueue = raisedEventIds.size > 0;
  if (hasRaiseQueue) {
    extraVars.push(
      {
        name: "__scxml_iq",
        typeName: "i32[]",
        sealed: false,
        init: { kind: "typed_array", elemType: "i32", sizeExpr: { kind: "int", value: 64, span: synthSpan }, span: synthSpan },
        span: synthSpan,
      },
      { name: "__scxml_iq_head", typeName: "int", sealed: false, init: { kind: "int", value: 0, span: synthSpan }, span: synthSpan },
      { name: "__scxml_iq_tail", typeName: "int", sealed: false, init: { kind: "int", value: 0, span: synthSpan }, span: synthSpan },
    );
    for (let ai = 0; ai < maxRaiseArgs; ai++) {
      extraVars.push({
        name: `__scxml_iq_a${ai}`,
        sealed: false,
        init: { kind: "list", items: [], span: synthSpan },
        span: synthSpan,
      });
    }
  }
  // Allocate durable payload slots for compound states whose `final` child or `on done(...)` carries data (IRP 417b/527)
  const doneArgVars = new Map<string, string[]>();
  for (const n of allNodes) {
    if (!n.isCompound) continue;
    let maxDone = 0;
    for (const ch of n.children) {
      if (ch.isCompoundFinal && ch.decl.params.length > maxDone) maxDone = ch.decl.params.length;
    }
    for (const h of n.decl.onHandlers) {
      if (h.event === "done" && h.params.length > maxDone) maxDone = h.params.length;
    }
    if (maxDone > 0) {
      const slotNames: string[] = [];
      for (let i = 0; i < maxDone; i++) {
        const vn = `__scxml_done_${sanitize(n.canonicalName)}_${i}`;
        slotNames.push(vn);
        extraVars.push({ name: vn, sealed: false, init: { kind: "null", span: synthSpan }, span: n.decl.span });
      }
      doneArgVars.set(n.canonicalName, slotNames);
    }
  }
  for (const n of allNodes) {
    if (n.isCompound) {
      for (const v of n.decl.vars) {
        const renamed = n.varRenames.get(v.name)!;
        extraVars.push({ ...v, name: renamed });
      }
    }
    if (n.usesShallowHistory) {
      n.shallowHistVar = `__shist_${sanitize(n.canonicalName)}`;
      extraVars.push({
        name: n.shallowHistVar,
        typeName: "int",
        sealed: false,
        init: { kind: "int", value: 0, span: synthSpan },
        span: n.decl.span,
      });
    }
    if (n.usesDeepHistory) {
      n.deepHistVar = `__dhist_${sanitize(n.canonicalName)}`;
      extraVars.push({
        name: n.deepHistVar,
        typeName: "int",
        sealed: false,
        init: { kind: "int", value: 0, span: synthSpan },
        span: n.decl.span,
      });
    }
  }

  // Helper: build `inState(L1) || inState(L2) || ...` for a node
  const makeInNodeExpr = (node: CompoundStateNode, span: Span): Expr => {
    const mk = (leaf: CompoundStateNode): Expr => ({
      kind: "call",
      callee: { kind: "ident", name: "inState", span },
      args: [{ kind: "ident", name: leaf.canonicalName, span }],
      namedArgs: [],
      span,
    });
    let acc = mk(node.descendantLeaves[0]!);
    for (let i = 1; i < node.descendantLeaves.length; i++) {
      acc = { kind: "binary", op: "||", left: acc, right: mk(node.descendantLeaves[i]!), span };
    }
    return acc;
  };

  // Rewrite expressions: expand `inState(compound)` -> disjunction of leaves, and rename compound-scoped vars
  const rewriteExpr = (
    expr: Expr,
    scopeNode: CompoundStateNode | undefined,
    renames: Map<string, string>,
    shadowed: Set<string>,
  ): Expr => {
    switch (expr.kind) {
      case "ident":
        if (!shadowed.has(expr.name) && renames.has(expr.name)) {
          return { ...expr, name: renames.get(expr.name)! };
        }
        return expr;
      case "call": {
        if (
          expr.callee.kind === "ident" &&
          (expr.callee.name === "inState" || expr.callee.name === "in_state") &&
          expr.args.length === 1 &&
          expr.args[0].kind === "ident"
        ) {
          const target = resolveStateNode(scopeNode, expr.args[0].name);
          if (target) {
            return makeInNodeExpr(target, expr.span);
          }
          return expr;
        }
        return {
          ...expr,
          callee: rewriteExpr(expr.callee, scopeNode, renames, shadowed),
          args: expr.args.map((a) => rewriteExpr(a, scopeNode, renames, shadowed)),
          namedArgs: expr.namedArgs.map((na) => ({ ...na, value: rewriteExpr(na.value, scopeNode, renames, shadowed) })),
        };
      }
      case "unary":
        return { ...expr, expr: rewriteExpr(expr.expr, scopeNode, renames, shadowed) };
      case "binary":
        return {
          ...expr,
          left: rewriteExpr(expr.left, scopeNode, renames, shadowed),
          right: rewriteExpr(expr.right, scopeNode, renames, shadowed),
        };
      case "ternary":
        return {
          ...expr,
          cond: rewriteExpr(expr.cond, scopeNode, renames, shadowed),
          thenExpr: rewriteExpr(expr.thenExpr, scopeNode, renames, shadowed),
          elseExpr: rewriteExpr(expr.elseExpr, scopeNode, renames, shadowed),
        };
      case "prop":
        return { ...expr, object: rewriteExpr(expr.object, scopeNode, renames, shadowed) };
      case "index":
        return {
          ...expr,
          object: rewriteExpr(expr.object, scopeNode, renames, shadowed),
          index: rewriteExpr(expr.index, scopeNode, renames, shadowed),
        };
      case "list":
        return { ...expr, items: expr.items.map((it) => rewriteExpr(it, scopeNode, renames, shadowed)) };
      case "record":
        return { ...expr, entries: expr.entries.map((en) => ({ ...en, value: rewriteExpr(en.value, scopeNode, renames, shadowed) })) };
      case "struct_lit":
        return { ...expr, entries: expr.entries.map((en) => ({ ...en, value: rewriteExpr(en.value, scopeNode, renames, shadowed) })) };
      case "struct_with":
        return {
          ...expr,
          base: rewriteExpr(expr.base, scopeNode, renames, shadowed),
          entries: expr.entries.map((en) => ({ ...en, value: rewriteExpr(en.value, scopeNode, renames, shadowed) })),
        };
      case "string":
      case "shell":
        return {
          ...expr,
          parts: expr.parts.map((p) => (p.kind === "expr" ? { kind: "expr", expr: rewriteExpr(p.expr, scopeNode, renames, shadowed) } : p)),
        };
      case "range":
        return {
          ...expr,
          start: rewriteExpr(expr.start, scopeNode, renames, shadowed),
          end: rewriteExpr(expr.end, scopeNode, renames, shadowed),
        };
      case "quantifier": {
        const nextSh = new Set(shadowed);
        nextSh.add(expr.iterVar);
        return {
          ...expr,
          domain: rewriteExpr(expr.domain, scopeNode, renames, shadowed),
          body: rewriteExpr(expr.body, scopeNode, renames, nextSh),
        };
      }
      case "spread":
      case "try":
      case "try_propagate":
        return { ...expr, expr: rewriteExpr(expr.expr, scopeNode, renames, shadowed) };
      case "lambda": {
        const nextSh = new Set(shadowed);
        for (const p of expr.params) nextSh.add(p);
        return { ...expr, body: rewriteExpr(expr.body, scopeNode, renames, nextSh) };
      }
      case "pipe": {
        const left = rewriteExpr(expr.left, scopeNode, renames, shadowed);
        const st = expr.stage;
        if (st.kind === "verb") {
          return {
            ...expr,
            left,
            stage: {
              ...st,
              args: st.args.map((a) => rewriteExpr(a, scopeNode, renames, shadowed)),
              namedArgs: st.namedArgs.map((na) => ({ ...na, value: rewriteExpr(na.value, scopeNode, renames, shadowed) })),
            },
          };
        }
        if (st.kind === "lambda") {
          const nextSh = new Set(shadowed);
          for (const p of st.params) nextSh.add(p);
          return { ...expr, left, stage: { ...st, body: rewriteExpr(st.body, scopeNode, renames, nextSh) } };
        }
        return {
          ...expr,
          left,
          stage: { ...st, parts: st.parts.map((p) => (p.kind === "expr" ? { kind: "expr", expr: rewriteExpr(p.expr, scopeNode, renames, shadowed) } : p)) },
        };
      }
      case "match":
        return {
          ...expr,
          subject: rewriteExpr(expr.subject, scopeNode, renames, shadowed),
          arms: expr.arms.map((arm) => ({
            ...arm,
            guard: arm.guard ? rewriteExpr(arm.guard, scopeNode, renames, shadowed) : undefined,
            body: rewritePlainStmts(arm.body, scopeNode, renames, new Set(shadowed)),
          })),
        };
      default:
        return expr;
    }
  };

  const rewritePlainStmts = (
    stmts: Stmt[],
    scopeNode: CompoundStateNode | undefined,
    renames: Map<string, string>,
    shadowed: Set<string>,
  ): Stmt[] => {
    const out: Stmt[] = [];
    for (const s of stmts) {
      switch (s.kind) {
        case "assign": {
          const name = !shadowed.has(s.name) && renames.has(s.name) ? renames.get(s.name)! : s.name;
          out.push({ ...s, name, value: rewriteExpr(s.value, scopeNode, renames, shadowed) });
          break;
        }
        case "index_assign":
          out.push({
            ...s,
            target: rewriteExpr(s.target, scopeNode, renames, shadowed),
            index: rewriteExpr(s.index, scopeNode, renames, shadowed),
            value: rewriteExpr(s.value, scopeNode, renames, shadowed),
          });
          break;
        case "var": {
          const nextInit = rewriteExpr(s.decl.init, scopeNode, renames, shadowed);
          shadowed.add(s.decl.name);
          out.push({ ...s, decl: { ...s.decl, init: nextInit } });
          break;
        }
        case "if":
          out.push({
            ...s,
            cond: rewriteExpr(s.cond, scopeNode, renames, shadowed),
            thenBranch: rewritePlainStmts(s.thenBranch, scopeNode, renames, new Set(shadowed)),
            elseBranch: rewritePlainStmts(s.elseBranch, scopeNode, renames, new Set(shadowed)),
          });
          break;
        case "for": {
          const nextSh = new Set(shadowed);
          nextSh.add(s.iterVar);
          out.push({
            ...s,
            iterable: rewriteExpr(s.iterable, scopeNode, renames, shadowed),
            body: rewritePlainStmts(s.body, scopeNode, renames, nextSh),
          });
          break;
        }
        case "return":
          out.push({ ...s, value: s.value ? rewriteExpr(s.value, scopeNode, renames, shadowed) : undefined });
          break;
        case "emit":
          out.push({ ...s, args: s.args.map((a) => rewriteExpr(a, scopeNode, renames, shadowed)) });
          break;
        case "raise": {
          if (opts?.skipRaise) {
            out.push({ ...s, args: s.args.map((a) => rewriteExpr(a, scopeNode, renames, shadowed)) });
            break;
          }
          const evId = raisedEventIds.get(s.event) ?? 0;
          const argPushStmts: Stmt[] = [];
          for (let ai = 0; ai < maxRaiseArgs; ai++) {
            const argVal = s.args[ai]
              ? rewriteExpr(s.args[ai]!, scopeNode, renames, shadowed)
              : { kind: "null" as const, span: s.span };
            argPushStmts.push({
              kind: "assign",
              name: `__scxml_iq_a${ai}`,
              op: "=",
              value: {
                kind: "list",
                items: [
                  { kind: "spread", expr: { kind: "ident", name: `__scxml_iq_a${ai}`, span: s.span }, span: s.span },
                  argVal,
                ],
                span: s.span,
              },
              span: s.span,
            });
          }
          out.push({
            kind: "if",
            cond: {
              kind: "binary",
              op: "<",
              left: { kind: "ident", name: "__scxml_iq_tail", span: s.span },
              right: { kind: "int", value: 64, span: s.span },
              span: s.span,
            },
            thenBranch: [
              {
                kind: "index_assign",
                target: { kind: "ident", name: "__scxml_iq", span: s.span },
                index: { kind: "ident", name: "__scxml_iq_tail", span: s.span },
                op: "=",
                value: { kind: "int", value: evId, span: s.span },
                span: s.span,
              },
              ...argPushStmts,
              {
                kind: "assign",
                name: "__scxml_iq_tail",
                op: "+=",
                value: { kind: "int", value: 1, span: s.span },
                span: s.span,
              },
            ],
            elseBranch: [],
            span: s.span,
          });
          break;
        }
        case "assert":
          out.push({
            ...s,
            cond: rewriteExpr(s.cond, scopeNode, renames, shadowed),
            message: s.message ? rewriteExpr(s.message, scopeNode, renames, shadowed) : undefined,
          });
          break;
        case "defer":
          out.push({ ...s, body: rewritePlainStmts(s.body, scopeNode, renames, new Set(shadowed)) });
          break;
        case "expr":
          out.push({ ...s, expr: rewriteExpr(s.expr, scopeNode, renames, shadowed) });
          break;
        case "transition":
          out.push({ ...s, target: { ...s.target, args: s.target.args.map((a) => rewriteExpr(a, scopeNode, renames, shadowed)) } });
          break;
        default:
          out.push(s);
          break;
      }
    }
    return out;
  };

  // LCA & SCXML transition domain helpers
  const isAncestorOrEq = (candidate: CompoundStateNode, ancestor: CompoundStateNode | undefined): boolean => {
    if (!ancestor) return false;
    return candidate === ancestor || candidate.ancestors.includes(ancestor);
  };

  const findLca = (a: CompoundStateNode, b: CompoundStateNode): CompoundStateNode | undefined => {
    const aChain = [...a.ancestors, a];
    const bChain = [...b.ancestors, b];
    let lca: CompoundStateNode | undefined;
    const len = Math.min(aChain.length, bChain.length);
    for (let i = 0; i < len; i++) {
      if (aChain[i] === bChain[i]) lca = aChain[i];
      else break;
    }
    return lca;
  };

  const computeDomain = (
    owner: CompoundStateNode,
    targetNode: CompoundStateNode,
    internal: boolean,
  ): CompoundStateNode | undefined => {
    const isStrictDescendant = targetNode !== owner && targetNode.ancestors.includes(owner);
    if (internal && isStrictDescendant) return owner;
    if (owner === targetNode || isStrictDescendant) return owner.parent; // SCXML external self / descendant re-enters `owner`
    return findLca(owner, targetNode);
  };

  const buildExitStmts = (sourceLeaf: CompoundStateNode, domain: CompoundStateNode | undefined, owner?: CompoundStateNode): Stmt[] => {
    // Innermost -> outermost up to (not including) `domain`
    const chain = [sourceLeaf, ...[...sourceLeaf.ancestors].reverse()];
    const out: Stmt[] = [];
    // If an ancestor preempts a nested parallel composite leaf, exit all active orthogonal branches first (IRP 570b)!
    if (owner && owner !== sourceLeaf && sourceLeaf.decl.parallelActiveExits && sourceLeaf.decl.parallelActiveExits.length > 0) {
      out.push(...rewritePlainStmts(sourceLeaf.decl.parallelActiveExits, sourceLeaf, sourceLeaf.varRenames, new Set()));
    }
    for (const node of chain) {
      if (domain && (node === domain || !node.ancestors.includes(domain))) {
        if (node === domain) break;
      }
      if (node.usesShallowHistory && node.shallowHistVar) {
        const directIdx = node.children.findIndex((c) => c === sourceLeaf || sourceLeaf.ancestors.includes(c));
        if (directIdx >= 0) {
          out.push({
            kind: "assign",
            name: node.shallowHistVar,
            op: "=",
            value: { kind: "int", value: directIdx + 1, span: node.decl.span },
            span: node.decl.span,
          });
        }
      }
      if (node.usesDeepHistory && node.deepHistVar) {
        const leafIdx = node.descendantLeaves.indexOf(sourceLeaf);
        if (leafIdx >= 0) {
          out.push({
            kind: "assign",
            name: node.deepHistVar,
            op: "=",
            value: { kind: "int", value: leafIdx + 1, span: node.decl.span },
            span: node.decl.span,
          });
        }
      }
      if (node.decl.exit.length > 0) {
        out.push(...rewritePlainStmts(node.decl.exit, node, node.varRenames, new Set()));
      }
    }
    return out;
  };

  // Fold `inState(X)` statically against `activeLeafName` for inlined `entry` blocks (W3C SCXML IRP 411)
  const foldInStateExpr = (e: Expr, activeLeafName: string): Expr => {
    switch (e.kind) {
      case "call":
        if (
          e.callee.kind === "ident" &&
          (e.callee.name === "inState" || e.callee.name === "in_state") &&
          e.args.length === 1 &&
          e.args[0].kind === "ident"
        ) {
          return { kind: "bool", value: e.args[0].name === activeLeafName, span: e.span };
        }
        return {
          ...e,
          callee: foldInStateExpr(e.callee, activeLeafName),
          args: e.args.map((a) => foldInStateExpr(a, activeLeafName)),
          namedArgs: e.namedArgs.map((na) => ({ ...na, value: foldInStateExpr(na.value, activeLeafName) })),
        };
      case "unary":
        return { ...e, expr: foldInStateExpr(e.expr, activeLeafName) };
      case "binary":
        return { ...e, left: foldInStateExpr(e.left, activeLeafName), right: foldInStateExpr(e.right, activeLeafName) };
      case "ternary":
        return {
          ...e,
          cond: foldInStateExpr(e.cond, activeLeafName),
          thenExpr: foldInStateExpr(e.thenExpr, activeLeafName),
          elseExpr: foldInStateExpr(e.elseExpr, activeLeafName),
        };
      case "prop":
        return { ...e, object: foldInStateExpr(e.object, activeLeafName) };
      case "index":
        return { ...e, object: foldInStateExpr(e.object, activeLeafName), index: foldInStateExpr(e.index, activeLeafName) };
      case "list":
        return { ...e, items: e.items.map((it) => foldInStateExpr(it, activeLeafName)) };
      case "record":
      case "struct_lit":
        return { ...e, entries: e.entries.map((en) => ({ ...en, value: foldInStateExpr(en.value, activeLeafName) })) };
      default:
        return e;
    }
  };
  const foldInStateStmts = (stmts: Stmt[], activeLeafName: string): Stmt[] =>
    stmts.map((s) => {
      switch (s.kind) {
        case "assign":
          return { ...s, value: foldInStateExpr(s.value, activeLeafName) };
        case "index_assign":
          return { ...s, target: foldInStateExpr(s.target, activeLeafName), index: foldInStateExpr(s.index, activeLeafName), value: foldInStateExpr(s.value, activeLeafName) };
        case "var":
          return { ...s, decl: { ...s.decl, init: foldInStateExpr(s.decl.init, activeLeafName) } };
        case "if":
          return { ...s, cond: foldInStateExpr(s.cond, activeLeafName), thenBranch: foldInStateStmts(s.thenBranch, activeLeafName), elseBranch: foldInStateStmts(s.elseBranch, activeLeafName) };
        case "for":
          return { ...s, iterable: foldInStateExpr(s.iterable, activeLeafName), body: foldInStateStmts(s.body, activeLeafName) };
        case "expr":
          return { ...s, expr: foldInStateExpr(s.expr, activeLeafName) };
        case "emit":
          return { ...s, args: s.args.map((a) => foldInStateExpr(a, activeLeafName)) };
        case "return":
          return { ...s, value: s.value ? foldInStateExpr(s.value, activeLeafName) : undefined };
        default:
          return s;
      }
    });

  const buildEntryStmts = (targetLeaf: CompoundStateNode, domain: CompoundStateNode | undefined): Stmt[] => {
    // Outermost -> innermost starting right after `domain` down to `targetLeaf`
    const full = [...targetLeaf.ancestors, targetLeaf];
    const startIdx = domain ? full.indexOf(domain) + 1 : 0;
    const out: Stmt[] = [];
    for (let i = startIdx; i < full.length; i++) {
      const node = full[i]!;
      if (node.isCompound) {
        for (const v of node.decl.vars) {
          const renamed = node.varRenames.get(v.name)!;
          out.push({
            kind: "assign",
            name: renamed,
            op: "=",
            value: foldInStateExpr(rewriteExpr(v.init, node, node.varRenames, new Set()), targetLeaf.canonicalName),
            span: v.span,
          });
        }
      }
      if (node.decl.entry.length > 0) {
        out.push(...foldInStateStmts(rewritePlainStmts(node.decl.entry, node, node.varRenames, new Set()), targetLeaf.canonicalName));
      }
    }
    return out;
  };

  // Static check: jumping directly into a child of a parameterized ancestor without entering the ancestor directly
  const checkedParamViolations = new Set<string>();
  const checkParameterizedAncestors = (
    owner: CompoundStateNode,
    targetNode: CompoundStateNode,
    domain: CompoundStateNode | undefined,
    span: Span,
  ) => {
    const full = [...targetNode.ancestors, targetNode];
    const startIdx = domain ? full.indexOf(domain) + 1 : 0;
    for (let i = startIdx; i < full.length - 1; i++) {
      const anc = full[i]!;
      const reqParams = anc.decl.params.filter((p) => !p.defaultExpr);
      if (reqParams.length > 0) {
        const key = `${owner.canonicalName}->${targetNode.canonicalName}:${anc.canonicalName}`;
        if (!checkedParamViolations.has(key)) {
          checkedParamViolations.add(key);
          diagnostics.push({
            severity: "error",
            message: `Cannot jump directly into '${targetNode.canonicalName}' bypassing required parameter(s) (${reqParams.map((p) => p.name).join(", ")}) of ancestor state '${anc.canonicalName}'`,
            span,
          });
        }
      }
    }
  };

  // Lower a transition `(sourceLeaf, owner, action, target)` into SCXML microstep statements + optional target
  const lowerSingleTransition = (
    sourceLeaf: CompoundStateNode,
    owner: CompoundStateNode,
    action: Stmt[],
    target: TransitionTarget,
    shadowed: Set<string>,
  ): { stmts: Stmt[]; target?: TransitionTarget } => {
    const resolved = resolveTarget(owner, target.state);
    const rewrittenAction = rewriteStmtsWithInlineTransitions(action, sourceLeaf, owner, shadowed);

    if (resolved.kind === "unknown") {
      return {
        stmts: rewrittenAction,
        target: { ...target, args: target.args.map((a) => rewriteExpr(a, owner, owner.varRenames, shadowed)) },
      };
    }

    if (resolved.kind === "state") {
      const domain = computeDomain(owner, resolved.node, Boolean(target.internal));
      checkParameterizedAncestors(owner, resolved.node, domain, target.span);
      const exits = buildExitStmts(sourceLeaf, domain, owner);
      const entries = buildEntryStmts(resolved.leaf, domain);
      const rewrittenArgs = target.args.map((a) => rewriteExpr(a, owner, owner.varRenames, shadowed));
      // If entering a compound `final state ok(val)` (IRP 417b / 527), bind payload into parent's `__scxml_done_*` slots!
      const doneBindStmts: Stmt[] = [];
      let passTargetArgs = rewrittenArgs;
      if (resolved.leaf.isCompoundFinal && resolved.leaf.parent) {
        const slots = doneArgVars.get(resolved.leaf.parent.canonicalName);
        if (slots && slots.length > 0) {
          for (let i = 0; i < slots.length; i++) {
            const val = rewrittenArgs[i]
              ?? (resolved.leaf.decl.params[i]?.defaultExpr
                ? rewriteExpr(resolved.leaf.decl.params[i]!.defaultExpr!, resolved.leaf, resolved.leaf.varRenames, new Set())
                : { kind: "null" as const, span: target.span });
            doneBindStmts.push({ kind: "assign", name: slots[i]!, op: "=", value: val, span: target.span });
          }
          passTargetArgs = [];
        }
      }
      return {
        stmts: [...exits, ...rewrittenAction, ...doneBindStmts, ...entries],
        target: {
          state: resolved.leaf.canonicalName,
          args: passTargetArgs,
          span: target.span,
        },
      };
    }

    // History target (shallow or deep)
    const parentNode = resolved.parent;
    const domain = computeDomain(owner, parentNode, Boolean(target.internal));
    const exits = buildExitStmts(sourceLeaf, domain);
    const histVar = resolved.historyKind === "shallow" ? parentNode.shallowHistVar! : parentNode.deepHistVar!;

    // Default history target leaf + optional IRP 579 default transition action (runs ONLY on first visit!)
    let defaultLeaf = parentNode.initialLeaf;
    const explicitDef =
      resolved.historyKind === "shallow" ? parentNode.decl.historyDefault : parentNode.decl.deepHistoryDefault;
    const explicitDefAction =
      resolved.historyKind === "shallow" ? parentNode.decl.historyDefaultAction : parentNode.decl.deepHistoryDefaultAction;
    if (explicitDef) {
      const dr = resolveTarget(parentNode, explicitDef.state);
      if (dr.kind === "state") defaultLeaf = dr.leaf;
    }

    const candidates: Array<{ id: number; leaf: CompoundStateNode }> =
      resolved.historyKind === "shallow"
        ? parentNode.children.map((c, i) => ({ id: i + 1, leaf: c.initialLeaf }))
        : parentNode.descendantLeaves.map((d, i) => ({ id: i + 1, leaf: d }));

    const mkBranch = (leaf: CompoundStateNode, extraBeforeEntry: Stmt[] = []): Stmt[] => [
      ...extraBeforeEntry,
      ...buildEntryStmts(leaf, domain),
      { kind: "transition", target: { state: leaf.canonicalName, args: [], span: target.span }, span: target.span },
    ];

    const defaultActionStmts = explicitDefAction
      ? rewritePlainStmts(explicitDefAction, parentNode, parentNode.varRenames, new Set())
      : [];
    let dispatchChain: Stmt[] = mkBranch(defaultLeaf, defaultActionStmts);
    for (let i = candidates.length - 1; i >= 0; i--) {
      const c = candidates[i]!;
      dispatchChain = [
        {
          kind: "if",
          cond: {
            kind: "binary",
            op: "==",
            left: { kind: "ident", name: histVar, span: target.span },
            right: { kind: "int", value: c.id, span: target.span },
            span: target.span,
          },
          thenBranch: mkBranch(c.leaf),
          elseBranch: dispatchChain,
          span: target.span,
        },
      ];
    }

    return {
      stmts: [...exits, ...rewrittenAction, ...dispatchChain],
      target: undefined,
    };
  };

  // Lower statements inside an action block, also applying SCXML LCA to any inline `-> target` statements
  const rewriteStmtsWithInlineTransitions = (
    stmts: Stmt[],
    sourceLeaf: CompoundStateNode,
    owner: CompoundStateNode,
    shadowed: Set<string>,
  ): Stmt[] => {
    const out: Stmt[] = [];
    for (const s of stmts) {
      if (s.kind === "transition") {
        const lowered = lowerSingleTransition(sourceLeaf, owner, [], s.target, shadowed);
        out.push(...lowered.stmts);
        if (lowered.target) {
          out.push({ kind: "transition", target: lowered.target, span: s.span });
        }
      } else if (s.kind === "if") {
        out.push({
          ...s,
          cond: rewriteExpr(s.cond, owner, owner.varRenames, shadowed),
          thenBranch: rewriteStmtsWithInlineTransitions(s.thenBranch, sourceLeaf, owner, new Set(shadowed)),
          elseBranch: rewriteStmtsWithInlineTransitions(s.elseBranch, sourceLeaf, owner, new Set(shadowed)),
        });
      } else if (s.kind === "for") {
        const nextSh = new Set(shadowed);
        nextSh.add(s.iterVar);
        out.push({
          ...s,
          iterable: rewriteExpr(s.iterable, owner, owner.varRenames, shadowed),
          body: rewriteStmtsWithInlineTransitions(s.body, sourceLeaf, owner, nextSh),
        });
      } else if (s.kind === "expr" && s.expr.kind === "match") {
        out.push({
          ...s,
          expr: {
            ...s.expr,
            subject: rewriteExpr(s.expr.subject, owner, owner.varRenames, shadowed),
            arms: s.expr.arms.map((arm) => ({
              ...arm,
              guard: arm.guard ? rewriteExpr(arm.guard, owner, owner.varRenames, shadowed) : undefined,
              body: rewriteStmtsWithInlineTransitions(arm.body, sourceLeaf, owner, new Set(shadowed)),
            })),
          },
        });
      } else {
        out.push(...rewritePlainStmts([s], owner, owner.varRenames, shadowed));
      }
    }
    return out;
  };

  // Static check 1: compound final child with no `on done` (and no outgoing handler on parent)
  for (const n of allNodes) {
    if (!n.isCompound) continue;
    const finalChildren = n.children.filter((c) => c.isCompoundFinal);
    if (finalChildren.length === 0) continue;
    const hasDone = n.decl.onHandlers.some((h) => h.event === "done");
    const hasAnyExit =
      hasDone ||
      n.decl.onHandlers.some((h) => Boolean(h.target)) ||
      n.decl.timers.some((t) => Boolean(t.target)) ||
      n.ancestors.some((a) => a.decl.onHandlers.some((h) => Boolean(h.target)));
    if (!hasDone && !hasAnyExit) {
      diagnostics.push({
        severity: "warning",
        message: `Compound state '${n.canonicalName}' has final child '${finalChildren[0]!.shortName}' but no 'on done' handler`,
        span: n.decl.span,
      });
    }
  }

  // Static check 2: unguarded `always` cycle detection across leaf states
  const unguardedAlwaysNext = new Map<string, string>();
  for (const leaf of allLeaves) {
    const chain = [leaf, ...[...leaf.ancestors].reverse()];
    for (const owner of chain) {
      const unguarded = (owner.decl.alwaysHandlers ?? []).find((a) => !a.guard);
      if (unguarded) {
        const res = resolveTarget(owner, unguarded.target.state);
        if (res.kind === "state") {
          unguardedAlwaysNext.set(leaf.canonicalName, res.leaf.canonicalName);
        }
        break;
      }
    }
  }
  const reportedCycles = new Set<string>();
  for (const start of unguardedAlwaysNext.keys()) {
    const visited = new Set<string>();
    let cur: string | undefined = start;
    while (cur && unguardedAlwaysNext.has(cur)) {
      if (visited.has(cur)) {
        if (!reportedCycles.has(cur)) {
          reportedCycles.add(cur);
          diagnostics.push({
            severity: "error",
            message: `Unguarded 'always' transition cycle detected involving state '${cur}'`,
            span: nodeByCanonical.get(cur)?.decl.span,
          });
        }
        break;
      }
      visited.add(cur);
      cur = unguardedAlwaysNext.get(cur);
    }
  }

  // Helper: build guarded `if/else if` chain for `always` + compound `final -> on done` transitions on leaf `L`
  const buildAlwaysAndDoneStmts = (leaf: CompoundStateNode): Stmt[] => {
    const items: Array<{ owner: CompoundStateNode; guard?: Expr; action: Stmt[]; target: TransitionTarget; doneParamRenames?: Map<string, string>; span: Span }> = [];
    const chain = [leaf, ...[...leaf.ancestors].reverse()];
    for (const owner of chain) {
      for (const a of owner.decl.alwaysHandlers ?? []) {
        items.push({ owner, guard: a.guard, action: a.action, target: a.target, span: a.span });
      }
    }
    if (leaf.isCompoundFinal && leaf.parent) {
      const slots = doneArgVars.get(leaf.parent.canonicalName);
      for (const h of leaf.parent.decl.onHandlers) {
        if (h.event === "done" && h.target) {
          let doneParamRenames: Map<string, string> | undefined;
          if (slots && h.params.length > 0) {
            doneParamRenames = new Map<string, string>();
            h.params.forEach((p, idx) => {
              if (slots[idx]) doneParamRenames!.set(p, slots[idx]!);
            });
          }
          items.push({ owner: leaf.parent, guard: h.guard, action: h.action, target: h.target, doneParamRenames, span: h.span });
        }
      }
    }
    if (items.length === 0) return [];
    let acc: Stmt[] = [];
    for (let i = items.length - 1; i >= 0; i--) {
      const it = items[i]!;
      const effOwner = it.doneParamRenames
        ? { ...it.owner, varRenames: new Map([...it.owner.varRenames, ...it.doneParamRenames]) }
        : it.owner;
      const lowered = lowerSingleTransition(leaf, effOwner, it.action, it.target, new Set());
      const body: Stmt[] = [
        ...lowered.stmts,
        ...(lowered.target ? [{ kind: "transition" as const, target: lowered.target, span: it.span }] : []),
      ];
      if (!it.guard) {
        acc = body;
      } else {
        acc = [
          {
            kind: "if",
            cond: rewriteExpr(it.guard, effOwner, effOwner.varRenames, new Set()),
            thenBranch: body,
            elseBranch: acc,
            span: it.span,
          },
        ];
      }
    }
    return acc;
  };

  // Determine initial leaf of the machine
  let initialLeaf = rootNodes[0]?.initialLeaf;
  if (prog.initialState) {
    const initNode = nodeByCanonical.get(prog.initialState);
    if (initNode) initialLeaf = initNode.initialLeaf;
  }

  // Startup entry chain for the machine's initial leaf (runs once on boot!)
  const bootEntryChain = initialLeaf ? buildEntryStmts(initialLeaf, undefined) : [];
  let bootedVarName: string | undefined;
  if (bootEntryChain.length > 0) {
    bootedVarName = "__scxml_booted";
    extraVars.push({
      name: bootedVarName,
      typeName: "bool",
      sealed: false,
      init: { kind: "bool", value: false, span: synthSpan },
      span: synthSpan,
    });
  }

  // Helpers for SCXML `raise` FIFO internal event queue draining (exact IRP 144/159/190/403d/421 priority!)
  const markTransitions = (stmts: Stmt[], flagName?: string, addBreak = false): Stmt[] => {
    const out: Stmt[] = [];
    for (const s of stmts) {
      if (s.kind === "transition") {
        if (flagName) {
          out.push({ kind: "assign", name: flagName, op: "=", value: { kind: "bool", value: true, span: s.span }, span: s.span });
        }
        out.push(s);
        if (addBreak) out.push({ kind: "break", span: s.span });
      } else if (s.kind === "if") {
        out.push({
          ...s,
          thenBranch: markTransitions(s.thenBranch, flagName, addBreak),
          elseBranch: markTransitions(s.elseBranch, flagName, addBreak),
        });
      } else if (s.kind === "for") {
        out.push({ ...s, body: markTransitions(s.body, flagName, addBreak) });
      } else if (s.kind === "expr" && s.expr.kind === "match") {
        out.push({
          ...s,
          expr: {
            ...s.expr,
            arms: s.expr.arms.map((arm) => ({ ...arm, body: markTransitions(arm.body, flagName, addBreak) })),
          },
        });
      } else {
        out.push(s);
      }
    }
    return out;
  };

  const eventMatchesPattern = (concrete: string, pattern: string): boolean => {
    if (pattern === "*") return true;
    if (pattern.endsWith(".*")) return concrete.startsWith(pattern.slice(0, -1));
    return concrete === pattern;
  };

  // Collect all concrete event names in the machine so prefix wildcards (`on err.*`) also match known concrete dotted events
  const allConcreteEvents = new Set<string>([...raisedEventIds.keys(), ...prog.accepts.map((a) => a.name)]);
  for (const n of allNodes) {
    for (const h of n.decl.onHandlers) {
      if (h.event !== "*" && !h.event.endsWith(".*") && !(n.isCompound && h.event === "done")) {
        allConcreteEvents.add(h.event);
      }
    }
  }

  const buildRaiseDrainStmts = (
    leaf: CompoundStateNode,
    rawHandlers: OnHandler[],
    alwaysStmts: Stmt[],
  ): Stmt[] => {
    if (!hasRaiseQueue || leaf.isRootFinal) return [];
    const sp = leaf.decl.span;
    const matchingIdsFor = (pattern: string): number[] => {
      if (pattern === "*") return [];
      const ids: number[] = [];
      for (const [evName, evId] of raisedEventIds) {
        if (eventMatchesPattern(evName, pattern)) ids.push(evId);
      }
      return ids;
    };
    const eligible = rawHandlers.filter((h) => h.event === "*" || matchingIdsFor(h.event).length > 0);
    let dispatch: Stmt[] = [];
    for (let i = eligible.length - 1; i >= 0; i--) {
      const h = eligible[i]!;
      let evCond: Expr | undefined;
      if (h.event !== "*") {
        const ids = matchingIdsFor(h.event);
        for (const id of ids) {
          const eq: Expr = {
            kind: "binary",
            op: "==",
            left: { kind: "ident", name: "__qev", span: sp },
            right: { kind: "int", value: id, span: sp },
            span: sp,
          };
          evCond = evCond ? { kind: "binary", op: "||", left: evCond, right: eq, span: sp } : eq;
        }
      }
      // Bind handler params `on step(n)` to popped raise payload locals `__qa0, __qa1, ...`!
      const paramRenames = new Map<string, string>();
      h.params.forEach((p, idx) => {
        if (idx < maxRaiseArgs) paramRenames.set(p, `__qa${idx}`);
      });
      const substGuard = h.guard && paramRenames.size > 0
        ? rewriteExpr(h.guard, undefined, paramRenames, new Set())
        : h.guard;
      const substAction = paramRenames.size > 0
        ? rewritePlainStmts(h.action, undefined, paramRenames, new Set())
        : h.action;
      const substTarget = h.target && paramRenames.size > 0
        ? { ...h.target, args: h.target.args.map((a) => rewriteExpr(a, undefined, paramRenames, new Set())) }
        : h.target;

      const cond: Expr | undefined =
        evCond && substGuard
          ? { kind: "binary", op: "&&", left: evCond, right: substGuard, span: sp }
          : evCond ?? substGuard;
      const body: Stmt[] = substTarget
        ? [
            ...substAction,
            { kind: "transition", target: substTarget, span: h.span },
            { kind: "break", span: h.span },
          ]
        : [
            ...markTransitions(substAction, undefined, true),
            ...markTransitions(alwaysStmts, undefined, true),
          ];
      dispatch = cond
        ? [{ kind: "if", cond, thenBranch: body, elseBranch: dispatch, span: h.span }]
        : body;
    }

    const argPopStmts: Stmt[] = [];
    const argResetStmts: Stmt[] = [];
    for (let ai = 0; ai < maxRaiseArgs; ai++) {
      argPopStmts.push({
        kind: "assign",
        name: `__qa${ai}`,
        op: "=",
        value: {
          kind: "index",
          object: { kind: "ident", name: `__scxml_iq_a${ai}`, span: sp },
          index: { kind: "ident", name: "__scxml_iq_head", span: sp },
          span: sp,
        },
        span: sp,
      });
      argResetStmts.push({
        kind: "assign",
        name: `__scxml_iq_a${ai}`,
        op: "=",
        value: { kind: "list", items: [], span: sp },
        span: sp,
      });
    }

    return [
      {
        kind: "for",
        iterVar: "__qstep",
        iterable: {
          kind: "range",
          start: { kind: "int", value: 0, span: sp },
          end: { kind: "int", value: 32, span: sp },
          inclusive: false,
          span: sp,
        },
        body: [
          {
            kind: "if",
            cond: {
              kind: "binary",
              op: ">=",
              left: { kind: "ident", name: "__scxml_iq_head", span: sp },
              right: { kind: "ident", name: "__scxml_iq_tail", span: sp },
              span: sp,
            },
            thenBranch: [{ kind: "break", span: sp }],
            elseBranch: [],
            span: sp,
          },
          {
            kind: "assign",
            name: "__qev",
            op: "=",
            value: {
              kind: "index",
              object: { kind: "ident", name: "__scxml_iq", span: sp },
              index: { kind: "ident", name: "__scxml_iq_head", span: sp },
              span: sp,
            },
            span: sp,
          },
          ...argPopStmts,
          {
            kind: "assign",
            name: "__scxml_iq_head",
            op: "+=",
            value: { kind: "int", value: 1, span: sp },
            span: sp,
          },
          {
            kind: "if",
            cond: {
              kind: "binary",
              op: ">=",
              left: { kind: "ident", name: "__scxml_iq_head", span: sp },
              right: { kind: "ident", name: "__scxml_iq_tail", span: sp },
              span: sp,
            },
            thenBranch: [
              { kind: "assign", name: "__scxml_iq_head", op: "=", value: { kind: "int", value: 0, span: sp }, span: sp },
              { kind: "assign", name: "__scxml_iq_tail", op: "=", value: { kind: "int", value: 0, span: sp }, span: sp },
              ...argResetStmts,
            ],
            elseBranch: [],
            span: sp,
          },
          ...dispatch,
        ],
        span: sp,
      },
    ];
  };

  // Combine `always` (higher priority) + `raise` drain (lower priority, skipped if `always` already transitioned!)
  const combineAlwaysAndRaise = (alwaysStmts: Stmt[], raiseDrain: Stmt[], sp: Span): Stmt[] => {
    if (raiseDrain.length === 0) return alwaysStmts;
    if (alwaysStmts.length === 0) return raiseDrain;
    return [
      { kind: "assign", name: "__alw_fired", op: "=", value: { kind: "bool", value: false, span: sp }, span: sp },
      ...markTransitions(alwaysStmts, "__alw_fired", false),
      {
        kind: "if",
        cond: { kind: "unary", op: "!", expr: { kind: "ident", name: "__alw_fired", span: sp }, span: sp },
        thenBranch: raiseDrain,
        elseBranch: [],
        span: sp,
      },
    ];
  };

  // Flatten every leaf state with innermost -> outermost handlers, static shadowing warnings, and SCXML LCA chains
  const shadowWarned = new Set<string>();
  const flatStates: StateDecl[] = [];

  for (const leaf of allLeaves) {
    const chain = [leaf, ...[...leaf.ancestors].reverse()]; // innermost -> outermost
    const alwaysStmts = buildAlwaysAndDoneStmts(leaf);
    const rawHandlers: OnHandler[] = [];
    const outTimers: TimerHandler[] = [];
    const unguardedHandled = new Map<string, CompoundStateNode>();

    for (const owner of chain) {
      for (const h of owner.decl.onHandlers) {
        // `on done` on a compound parent is a completion handler for its `final` child, not a normal sibling event
        if (owner.isCompound && h.event === "done") continue;

        if (h.event !== "*" && unguardedHandled.has(h.event)) {
          const shadower = unguardedHandled.get(h.event)!;
          if (shadower !== owner) {
            const wKey = `${shadower.canonicalName}|${owner.canonicalName}|${h.event}`;
            if (!shadowWarned.has(wKey)) {
              shadowWarned.add(wKey);
              diagnostics.push({
                severity: "warning",
                message: `Unguarded handler 'on ${h.event}' in '${shadower.canonicalName}' shadows ancestor handler in '${owner.canonicalName}'`,
                span: h.span,
              });
            }
            continue; // Unreachable from this leaf — skip emitting dead handler!
          }
        }
        if (h.event !== "*" && !h.guard && !unguardedHandled.has(h.event)) {
          unguardedHandled.set(h.event, owner);
        }

        const paramShadow = new Set<string>(h.params);
        const guard = h.guard ? rewriteExpr(h.guard, owner, owner.varRenames, paramShadow) : undefined;
        if (h.target) {
          const lowered = lowerSingleTransition(leaf, owner, h.action, h.target, paramShadow);
          rawHandlers.push({
            ...h,
            guard,
            action: lowered.stmts,
            target: lowered.target,
          });
        } else {
          // Targetless handler = SCXML internal (zero exit/entry)
          const act = rewriteStmtsWithInlineTransitions(h.action, leaf, owner, paramShadow);
          rawHandlers.push({
            ...h,
            guard,
            action: act,
            target: undefined,
          });
        }
      }

      for (const tm of owner.decl.timers) {
        const guard = tm.guard ? rewriteExpr(tm.guard, owner, owner.varRenames, new Set()) : undefined;
        if (tm.target) {
          const lowered = lowerSingleTransition(leaf, owner, tm.action, tm.target, new Set());
          outTimers.push({
            ...tm,
            guard,
            action: lowered.stmts,
            target: lowered.target,
          });
        } else {
          const act = rewriteStmtsWithInlineTransitions(tm.action, leaf, owner, new Set());
          outTimers.push({
            ...tm,
            guard,
            action: act,
            target: undefined,
          });
        }
      }
    }

    const raiseDrainStmts = buildRaiseDrainStmts(leaf, rawHandlers, alwaysStmts);
    const postInternal = combineAlwaysAndRaise(alwaysStmts, raiseDrainStmts, leaf.decl.span);

    // Append post-internal (`always` then `raise` drain) to every targetless handler/timer!
    // Also expand prefix wildcard handlers (`on err.*`) to match any known concrete dotted events (`err.io`, etc.)!
    const expandedHandlers: OnHandler[] = [];
    const seenConcreteForLeaf = new Set<string>();
    for (const h of rawHandlers) {
      if (h.event.endsWith(".*")) {
        expandedHandlers.push(h);
        for (const concrete of allConcreteEvents) {
          if (eventMatchesPattern(concrete, h.event) && !seenConcreteForLeaf.has(concrete)) {
            expandedHandlers.push({ ...h, event: concrete });
            if (!h.guard) seenConcreteForLeaf.add(concrete);
          }
        }
      } else {
        expandedHandlers.push(h);
        if (!h.guard && h.event !== "*") seenConcreteForLeaf.add(h.event);
      }
    }

    const outHandlers: OnHandler[] = expandedHandlers.map((h) => {
      if (h.target || postInternal.length === 0) return h;
      const actHasTrans = h.action.some((s) => s.kind === "transition" || s.kind === "if");
      if (!actHasTrans) return { ...h, action: [...h.action, ...postInternal] };
      // If targetless action had an inline transition (e.g. history dispatch), only run postInternal if it didn't transition
      return {
        ...h,
        action: [
          { kind: "assign", name: "__tless_tr", op: "=", value: { kind: "bool", value: false, span: h.span }, span: h.span },
          ...markTransitions(h.action, "__tless_tr", false),
          {
            kind: "if",
            cond: { kind: "unary", op: "!", expr: { kind: "ident", name: "__tless_tr", span: h.span }, span: h.span },
            thenBranch: postInternal,
            elseBranch: [],
            span: h.span,
          },
        ],
      };
    });
    const finalTimers: TimerHandler[] = outTimers.map((t) =>
      t.target || postInternal.length === 0 ? t : { ...t, action: [...t.action, ...postInternal] },
    );

    const leafEntry: Stmt[] = [];
    if (leaf === initialLeaf && bootedVarName && bootEntryChain.length > 0) {
      leafEntry.push({
        kind: "if",
        cond: { kind: "unary", op: "!", expr: { kind: "ident", name: bootedVarName, span: synthSpan }, span: synthSpan },
        thenBranch: [
          { kind: "assign", name: bootedVarName, op: "=", value: { kind: "bool", value: true, span: synthSpan }, span: synthSpan },
          ...bootEntryChain,
        ],
        elseBranch: [],
        span: leaf.decl.span,
      });
    }
    leafEntry.push(...postInternal);

    const leafBody = rewriteStmtsWithInlineTransitions(leaf.decl.body, leaf, leaf, new Set());

    flatStates.push({
      ...leaf.decl,
      name: leaf.canonicalName,
      isFinal: leaf.isRootFinal,
      params: leaf.isCompoundFinal && doneArgVars.has(leaf.parent?.canonicalName ?? "") ? [] : leaf.decl.params,
      children: undefined,
      invariants: undefined,
      alwaysHandlers: undefined,
      historyDefault: undefined,
      historyDefaultAction: undefined,
      deepHistoryDefault: undefined,
      deepHistoryDefaultAction: undefined,
      parallelActiveExits: undefined,
      vars: leaf.decl.vars.map((v) => ({
        ...v,
        init: rewriteExpr(v.init, leaf, leaf.varRenames, new Set()),
      })),
      entry: leafEntry,
      exit: [], // All exits were inlined in exact SCXML LCA order BEFORE transition actions!
      body: leafBody,
      onHandlers: outHandlers,
      timers: finalTimers,
    });
  }

  // Lift state-scoped invariants from all nodes (both compound & leaf!)
  const liftedInvariants: Expr[] = prog.invariants.map((e) => rewriteExpr(e, undefined, new Map(), new Set()));
  for (const n of allNodes) {
    for (const inv of n.decl.invariants ?? []) {
      const rewrittenInv = rewriteExpr(inv, n, n.varRenames, new Set());
      const inExpr = makeInNodeExpr(n, inv.span);
      liftedInvariants.push({
        kind: "unary",
        op: "!",
        expr: {
          kind: "binary",
          op: "&&",
          left: inExpr,
          right: { kind: "unary", op: "!", expr: rewrittenInv, span: inv.span },
          span: inv.span,
        },
        span: inv.span,
      });
    }
  }

  const rootNoRenames = new Map<string, string>();
  const rootNoShadow = new Set<string>();
  return {
    ...prog,
    initialState: initialLeaf?.canonicalName ?? prog.initialState,
    vars: [...prog.vars.map((v) => ({ ...v, init: rewriteExpr(v.init, undefined, rootNoRenames, rootNoShadow) })), ...extraVars],
    views: prog.views.map((vw) => ({ ...vw, body: rewritePlainStmts(vw.body, undefined, rootNoRenames, new Set(vw.params.map((p) => p.name))) })),
    fns: prog.fns.map((fn) => ({ ...fn, body: rewritePlainStmts(fn.body, undefined, rootNoRenames, new Set(fn.params.map((p) => p.name))) })),
    invariants: liftedInvariants,
    eventuallyProps: prog.eventuallyProps.map((e) => rewriteExpr(e, undefined, rootNoRenames, rootNoShadow)),
    ensures: prog.ensures.map((e) => rewriteExpr(e, undefined, rootNoRenames, rootNoShadow)),
    states: flatStates,
    tests: prog.tests.map((t) => ({ ...t, body: rewritePlainStmts(t.body, undefined, rootNoRenames, new Set()) })),
    topStmts: rewritePlainStmts(prog.topStmts, undefined, rootNoRenames, new Set()),
    stateHierarchy: hierarchyMeta,
  };
}
