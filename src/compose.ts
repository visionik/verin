import type {
  ContractDecl,
  Expr,
  MachineDecl,
  OnHandler,
  Program,
  Span,
  StateDecl,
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

/**
 * Validates that a `machine Foo : ContractName` satisfies all required `accept` events,
 * `emits` ports, and `view` declarations of a user-defined `contract`.
 */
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
