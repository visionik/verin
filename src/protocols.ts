/**
 * Zero-vtable static structural protocol lowering (`impl Display / Encode / Decode for MyStruct`).
 *
 * All protocol methods are enforced as `pure fn` and lowered statically at compile time into
 * regular top-level `pure fn`s (`__impl_<Proto>_<Type>_<method>`). Safe WASM, Fast `wasm-rt`,
 * LLVM Native, `verifyWasm` BFS, Lean 4, TLA+, and Z3 all see ordinary pure functions with
 * zero runtime vtables or dispatch overhead.
 */
import type {
  Expr,
  FnDecl,
  ImplDecl,
  Program,
  Span,
  StateDecl,
  Stmt,
} from "./ast.ts";

export interface ProtocolDiagnostic {
  severity: "error" | "warning";
  message: string;
  span?: Span;
}

export function implMangledName(protocol: string, targetType: string, methodName: string): string {
  return `__impl_${protocol}_${targetType}_${methodName}`;
}

export function lowerImplProtocols(prog: Program, diagnostics: ProtocolDiagnostic[]): Program {
  const impls = prog.impls ?? [];
  if (impls.length === 0) return prog;

  const knownTypes = new Set<string>([
    ...(prog.structs ?? []).map((s) => s.name),
    ...(prog.enums ?? []).map((e) => e.name),
  ]);

  const displayMap = new Map<string, string>(); // targetType -> mangled fn name
  const encodeMap = new Map<string, string>(); // targetType -> mangled fn name
  const decodeMap = new Map<string, string>(); // targetType -> mangled fn name
  const loweredFns: FnDecl[] = [];

  for (const imp of impls) {
    if (!knownTypes.has(imp.targetType)) {
      diagnostics.push({
        severity: "error",
        message: `impl ${imp.protocol} for '${imp.targetType}': unknown struct or enum '${imp.targetType}'`,
        span: imp.span,
      });
      continue;
    }

    const expectedMethod =
      imp.protocol === "Display" ? "toString" : imp.protocol === "Encode" ? "toJson" : "fromJson";
    const method = imp.methods.find((m) => m.name === expectedMethod);
    if (!method) {
      diagnostics.push({
        severity: "error",
        message: `impl ${imp.protocol} for '${imp.targetType}' must define pure fn ${expectedMethod}(...)`,
        span: imp.span,
      });
      continue;
    }

    if (!method.isPure) {
      diagnostics.push({
        severity: "error",
        message: `impl ${imp.protocol} for '${imp.targetType}': '${expectedMethod}' must be declared 'pure fn'`,
        span: method.span,
      });
      continue;
    }

    const mangled = implMangledName(imp.protocol, imp.targetType, expectedMethod);
    const targetMap =
      imp.protocol === "Display" ? displayMap : imp.protocol === "Encode" ? encodeMap : decodeMap;
    if (targetMap.has(imp.targetType)) {
      diagnostics.push({
        severity: "error",
        message: `Duplicate impl ${imp.protocol} for '${imp.targetType}'`,
        span: imp.span,
      });
      continue;
    }
    targetMap.set(imp.targetType, mangled);

    // Lower method body with `isPure: true` so analyzeFnPurity verifies transitive purity!
    loweredFns.push({
      ...method,
      name: mangled,
      isPure: true,
    });
  }

  if (loweredFns.length === 0) return prog;

  // Build static type environment for root vars, inputs, consts, and fn return types
  const rootTypes = new Map<string, string>();
  const fnRetTypes = new Map<string, string>();
  for (const fn of [...prog.fns, ...loweredFns]) {
    if (fn.returnType && knownTypes.has(fn.returnType)) {
      fnRetTypes.set(fn.name, fn.returnType);
    }
  }
  const structFieldTypes = new Map<string, Map<string, string>>();
  for (const st of prog.structs ?? []) {
    const fm = new Map<string, string>();
    for (const f of st.fields) {
      if (f.typeName && knownTypes.has(f.typeName)) fm.set(f.name, f.typeName);
    }
    structFieldTypes.set(st.name, fm);
  }

  const inferType = (e: Expr, env: Map<string, string>): string | undefined => {
    switch (e.kind) {
      case "struct_lit":
        return knownTypes.has(e.structName) ? e.structName : undefined;
      case "struct_with":
        return knownTypes.has(e.structName) ? e.structName : undefined;
      case "ident":
        return env.get(e.name) ?? rootTypes.get(e.name);
      case "prop": {
        const ot = inferType(e.object, env);
        if (ot) return structFieldTypes.get(ot)?.get(e.prop);
        return undefined;
      }
      case "call": {
        if (e.callee.kind === "ident") return fnRetTypes.get(e.callee.name);
        return undefined;
      }
      case "ternary": {
        const tt = inferType(e.thenExpr, env);
        const et = inferType(e.elseExpr, env);
        return tt && tt === et ? tt : undefined;
      }
      default:
        return undefined;
    }
  };

  for (const inp of prog.inputs) {
    if (inp.typeName && knownTypes.has(inp.typeName)) rootTypes.set(inp.name, inp.typeName);
  }
  for (const c of prog.consts ?? []) {
    const t = c.typeName && knownTypes.has(c.typeName) ? c.typeName : inferType(c.value, rootTypes);
    if (t) rootTypes.set(c.name, t);
  }
  for (const v of prog.vars) {
    const t = v.typeName && knownTypes.has(v.typeName) ? v.typeName : inferType(v.init, rootTypes);
    if (t) rootTypes.set(v.name, t);
  }

  const makeCall = (fnName: string, args: Expr[], span: Span): Expr => ({
    kind: "call",
    callee: { kind: "ident", name: fnName, span },
    args,
    namedArgs: [],
    span,
  });

  const rewriteExpr = (e: Expr, env: Map<string, string>): Expr => {
    switch (e.kind) {
      case "call": {
        const newArgs = e.args.map((a) => rewriteExpr(a, env));
        const newNamed = e.namedArgs.map((na) => ({ ...na, value: rewriteExpr(na.value, env) }));

        // 1. Display: str(x) where x: T has impl Display
        if (e.callee.kind === "ident" && e.callee.name === "str" && newArgs.length === 1) {
          const argT = inferType(e.args[0]!, env);
          const dispFn = argT ? displayMap.get(argT) : undefined;
          if (dispFn) return makeCall(dispFn, [newArgs[0]!], e.span);
        }

        // 2. Display: x.toString() where x: T has impl Display
        if (e.callee.kind === "prop" && e.callee.prop === "toString" && newArgs.length === 0) {
          const objT = inferType(e.callee.object, env);
          const dispFn = objT ? displayMap.get(objT) : undefined;
          if (dispFn) return makeCall(dispFn, [rewriteExpr(e.callee.object, env)], e.span);
        }

        // 3. Encode: json.encode(x) where x: T has impl Encode
        if (
          e.callee.kind === "prop" &&
          e.callee.object.kind === "ident" &&
          e.callee.object.name === "json" &&
          e.callee.prop === "encode" &&
          newArgs.length === 1
        ) {
          const argT = inferType(e.args[0]!, env);
          const encFn = argT ? encodeMap.get(argT) : undefined;
          if (encFn) {
            return {
              ...e,
              args: [makeCall(encFn, [newArgs[0]!], e.span)],
              namedArgs: newNamed,
            };
          }
        }

        // 4. Encode: x.toJson() where x: T has impl Encode
        if (e.callee.kind === "prop" && e.callee.prop === "toJson" && newArgs.length === 0) {
          const objT = inferType(e.callee.object, env);
          const encFn = objT ? encodeMap.get(objT) : undefined;
          if (encFn) return makeCall(encFn, [rewriteExpr(e.callee.object, env)], e.span);
        }

        // 5. Decode: T.decode(raw) / T.fromJson(raw) / T.decodeJson(jsonStr)
        if (e.callee.kind === "prop" && e.callee.object.kind === "ident" && newArgs.length === 1) {
          const decFn = decodeMap.get(e.callee.object.name);
          if (decFn) {
            if (e.callee.prop === "decode" || e.callee.prop === "fromJson") {
              return makeCall(decFn, [newArgs[0]!], e.span);
            }
            if (e.callee.prop === "decodeJson") {
              const decodedRaw: Expr = {
                kind: "call",
                callee: {
                  kind: "prop",
                  object: { kind: "ident", name: "json", span: e.span },
                  prop: "decode",
                  span: e.span,
                },
                args: [newArgs[0]!],
                namedArgs: [],
                span: e.span,
              };
              return makeCall(decFn, [decodedRaw], e.span);
            }
          }
        }

        return {
          ...e,
          callee: rewriteExpr(e.callee, env),
          args: newArgs,
          namedArgs: newNamed,
        };
      }
      case "string": {
        let changed = false;
        const parts = e.parts.map((p) => {
          if (p.kind !== "expr") return p;
          const innerT = inferType(p.expr, env);
          const rew = rewriteExpr(p.expr, env);
          const dispFn = innerT ? displayMap.get(innerT) : undefined;
          if (dispFn) {
            changed = true;
            return { kind: "expr" as const, expr: makeCall(dispFn, [rew], e.span) };
          }
          if (rew !== p.expr) changed = true;
          return { kind: "expr" as const, expr: rew };
        });
        return changed ? { ...e, parts } : e;
      }
      case "binary":
        return { ...e, left: rewriteExpr(e.left, env), right: rewriteExpr(e.right, env) };
      case "unary":
        return { ...e, expr: rewriteExpr(e.expr, env) };
      case "ternary":
        return {
          ...e,
          cond: rewriteExpr(e.cond, env),
          thenExpr: rewriteExpr(e.thenExpr, env),
          elseExpr: rewriteExpr(e.elseExpr, env),
        };
      case "prop":
        return { ...e, object: rewriteExpr(e.object, env) };
      case "index":
        return { ...e, object: rewriteExpr(e.object, env), index: rewriteExpr(e.index, env) };
      case "list":
        return { ...e, items: e.items.map((it) => rewriteExpr(it, env)) };
      case "record":
        return { ...e, entries: e.entries.map((en) => ({ ...en, value: rewriteExpr(en.value, env) })) };
      case "struct_lit":
        return { ...e, entries: e.entries.map((en) => ({ ...en, value: rewriteExpr(en.value, env) })) };
      case "struct_with":
        return {
          ...e,
          base: rewriteExpr(e.base, env),
          entries: e.entries.map((en) => ({ ...en, value: rewriteExpr(en.value, env) })),
        };
      case "quantifier":
        return {
          ...e,
          domain: rewriteExpr(e.domain, env),
          body: rewriteExpr(e.body, env),
        };
      case "range":
        return { ...e, start: rewriteExpr(e.start, env), end: rewriteExpr(e.end, env) };
      case "pipe":
        return {
          ...e,
          left: rewriteExpr(e.left, env),
          stage:
            e.stage.kind === "verb"
              ? { ...e.stage, args: e.stage.args.map((a) => rewriteExpr(a, env)) }
              : e.stage.kind === "lambda"
                ? { ...e.stage, body: rewriteExpr(e.stage.body, env) }
                : e.stage,
        };
      case "lambda":
        return { ...e, body: rewriteExpr(e.body, env) };
      case "match":
        return {
          ...e,
          subject: rewriteExpr(e.subject, env),
          arms: e.arms.map((a) => ({
            ...a,
            guard: a.guard ? rewriteExpr(a.guard, env) : undefined,
            body: rewriteStmts(a.body, new Map(env)),
          })),
        };
      case "try":
      case "try_propagate":
      case "spread":
        return { ...e, expr: rewriteExpr(e.expr, env) };
      case "transact":
      case "try_block":
      case "with_ctx":
      case "within":
      case "cd":
        return { ...e, body: rewriteStmts(e.body, new Map(env)) };
      default:
        return e;
    }
  };

  const rewriteStmts = (stmts: Stmt[], env: Map<string, string>): Stmt[] => {
    const out: Stmt[] = [];
    for (const s of stmts) {
      switch (s.kind) {
        case "var": {
          const val = rewriteExpr(s.decl.init, env);
          const t = s.decl.typeName && knownTypes.has(s.decl.typeName) ? s.decl.typeName : inferType(s.decl.init, env);
          if (t) env.set(s.decl.name, t);
          out.push({ ...s, decl: { ...s.decl, init: val } });
          break;
        }
        case "assign": {
          const val = rewriteExpr(s.value, env);
          if (s.op === "=") {
            const t = inferType(s.value, env);
            if (t) env.set(s.name, t);
          }
          out.push({ ...s, value: val });
          break;
        }
        case "index_assign":
          out.push({
            ...s,
            target: rewriteExpr(s.target, env),
            value: rewriteExpr(s.value, env),
          });
          break;
        case "expr":
          out.push({ ...s, expr: rewriteExpr(s.expr, env) });
          break;
        case "return":
          out.push({ ...s, value: s.value ? rewriteExpr(s.value, env) : undefined });
          break;
        case "if":
          out.push({
            ...s,
            cond: rewriteExpr(s.cond, env),
            thenBranch: rewriteStmts(s.thenBranch, new Map(env)),
            elseBranch: rewriteStmts(s.elseBranch, new Map(env)),
          });
          break;
        case "for":
          out.push({
            ...s,
            iterable: rewriteExpr(s.iterable, env),
            body: rewriteStmts(s.body, new Map(env)),
          });
          break;
        case "emit":
          out.push({ ...s, args: s.args.map((a) => rewriteExpr(a, env)) });
          break;
        case "transition":
          out.push({
            ...s,
            target: { ...s.target, args: s.target.args.map((a) => rewriteExpr(a, env)) },
          });
          break;
        case "match_stmt":
          out.push({
            ...s,
            subject: rewriteExpr(s.subject, env),
            arms: s.arms.map((a) => ({
              ...a,
              guard: a.guard ? rewriteExpr(a.guard, env) : undefined,
              body: rewriteStmts(a.body, new Map(env)),
            })),
          });
          break;
        default:
          out.push(s);
          break;
      }
    }
    return out;
  };

  const rewriteState = (st: StateDecl): StateDecl => {
    const sEnv = new Map<string, string>(rootTypes);
    for (const p of st.params) {
      if (p.typeName && knownTypes.has(p.typeName)) sEnv.set(p.name, p.typeName);
    }
    for (const v of st.vars) {
      const t = v.typeName && knownTypes.has(v.typeName) ? v.typeName : inferType(v.init, sEnv);
      if (t) sEnv.set(v.name, t);
    }
    return {
      ...st,
      vars: st.vars.map((v) => ({ ...v, init: rewriteExpr(v.init, sEnv) })),
      entry: rewriteStmts(st.entry, new Map(sEnv)),
      exit: rewriteStmts(st.exit, new Map(sEnv)),
      body: rewriteStmts(st.body, new Map(sEnv)),
      onHandlers: st.onHandlers.map((h) => {
        const hEnv = new Map(sEnv);
        for (let i = 0; i < h.params.length; i++) {
          const pt = h.paramTypes?.[i];
          if (pt && knownTypes.has(pt)) hEnv.set(h.params[i]!, pt);
        }
        return {
          ...h,
          guard: h.guard ? rewriteExpr(h.guard, hEnv) : undefined,
          action: rewriteStmts(h.action, hEnv),
          target: h.target ? { ...h.target, args: h.target.args.map((a) => rewriteExpr(a, hEnv)) } : undefined,
        };
      }),
      timers: st.timers.map((t) => ({
        ...t,
        action: rewriteStmts(t.action, new Map(sEnv)),
        target: t.target ? { ...t.target, args: t.target.args.map((a) => rewriteExpr(a, sEnv)) } : undefined,
      })),
      children: st.children?.map(rewriteState),
    };
  };

  const rewriteFn = (fn: FnDecl): FnDecl => {
    const fEnv = new Map<string, string>(rootTypes);
    for (const p of fn.params) {
      if (p.typeName && knownTypes.has(p.typeName)) fEnv.set(p.name, p.typeName);
    }
    return { ...fn, body: rewriteStmts(fn.body, fEnv) };
  };

  return {
    ...prog,
    consts: (prog.consts ?? []).map((c) => ({ ...c, value: rewriteExpr(c.value, rootTypes) })),
    vars: prog.vars.map((v) => ({ ...v, init: rewriteExpr(v.init, rootTypes) })),
    fns: [...prog.fns.map(rewriteFn), ...loweredFns.map(rewriteFn)],
    views: prog.views.map((vw) => {
      const vEnv = new Map<string, string>(rootTypes);
      for (const p of vw.params) {
        if (p.typeName && knownTypes.has(p.typeName)) vEnv.set(p.name, p.typeName);
      }
      return { ...vw, body: rewriteStmts(vw.body, vEnv) };
    }),
    states: prog.states.map(rewriteState),
    invariants: prog.invariants.map((inv) => rewriteExpr(inv, rootTypes)),
    eventuallyProps: prog.eventuallyProps.map((ev) => rewriteExpr(ev, rootTypes)),
    ensures: prog.ensures.map((en) => rewriteExpr(en, rootTypes)),
    migrations: (prog.migrations ?? []).map((m) => ({ ...m, body: rewriteStmts(m.body, new Map(rootTypes)) })),
  };
}
