import type { Expr, FnDecl, MatchPattern, Program, Span, Stmt, ViewDecl } from "./ast.ts";

export type TypeTag = "int" | "float" | "num" | "bool" | "str" | "bytes" | "list" | "record" | "null" | "any";

export interface TypeDiagnostic {
  severity: "error" | "warning";
  message: string;
  span?: Span;
}

function normalizeType(name?: string): TypeTag {
  if (!name) return "any";
  switch (name) {
    case "int":
    case "i8":
    case "u8":
    case "i16":
    case "u16":
    case "i32":
    case "u32":
    case "i64":
    case "u64":
      return "int";
    case "float":
    case "f32":
    case "f64":
      return "float";
    case "num":
    case "bool":
    case "str":
    case "bytes":
    case "list":
    case "record":
    case "null":
      return name;
    case "string":
      return "str";
    case "number":
      return "num";
    case "boolean":
      return "bool";
    default:
      return "any";
  }
}

function isAssignable(expected: TypeTag, actual: TypeTag): boolean {
  if (expected === "any" || actual === "any") return true;
  if (expected === actual) return true;
  if (expected === "num" && (actual === "int" || actual === "float")) return true;
  if ((expected === "int" || expected === "float") && actual === "num") return true;
  if (expected === "float" && actual === "int") return true;
  if (actual === "null") return true;
  return false;
}

function isNumeric(t: TypeTag): boolean {
  return t === "int" || t === "float" || t === "num";
}

/**
 * Agent-friendly gradual static type checker:
 * - Unannotated / dynamic host expressions stay `any` (zero friction).
 * - Whenever types are known (literals, annotations on `input`/`var`/`fn`/`view`),
 *   mismatches are caught at compile time with concrete, actionable fix hints.
 */
export function typecheckProgram(prog: Program, diagnostics: TypeDiagnostic[]): void {
  const globalTypes = new Map<string, TypeTag>();
  const fnMap = new Map<string, FnDecl>();

  for (const fn of prog.fns) {
    fnMap.set(fn.name, fn);
  }
  // Register parameterized views as callable read-only functions in typecheck!
  for (const vw of prog.views ?? []) {
    if (vw.params.length > 0) {
      fnMap.set(vw.name, {
        name: vw.name,
        params: vw.params,
        returnType: vw.typeName,
        body: vw.body,
        span: vw.span,
      });
    }
  }
  for (const inp of prog.inputs) {
    const t = normalizeType(inp.typeName);
    globalTypes.set(inp.name, t);
    if (inp.defaultExpr && t !== "any") {
      const defT = inferExpr(inp.defaultExpr, globalTypes, fnMap, diagnostics);
      if (!isAssignable(t, defT)) {
        diagnostics.push({
          severity: "error",
          message: `Type error: input '${inp.name}' is declared as '${t}', but its default value has type '${defT}'`,
          span: inp.span,
        });
      }
    }
  }
  for (const v of prog.vars) {
    const declared = normalizeType(v.typeName);
    const inferred = inferExpr(v.init, globalTypes, fnMap, diagnostics);
    if (declared !== "any" && !isAssignable(declared, inferred)) {
      diagnostics.push({
        severity: "error",
        message: `Type error: var '${v.name}' is declared as '${declared}', but initialized with '${inferred}'`,
        span: v.span,
      });
    }
    globalTypes.set(v.name, declared !== "any" ? declared : inferred === "null" ? "any" : inferred);
  }
  for (const vw of prog.views ?? []) {
    globalTypes.set(vw.name, normalizeType(vw.typeName));
  }

  // Check user `fn` declarations
  for (const fn of prog.fns) {
    const env = new Map<string, TypeTag>(globalTypes);
    for (const p of fn.params) {
      env.set(p.name, normalizeType(p.typeName));
    }
    const expectedRet = normalizeType(fn.returnType);
    const actualRet = checkStmts(fn.body, env, fnMap, diagnostics, expectedRet, `function '${fn.name}'`);
    if (expectedRet !== "any" && actualRet !== "any" && !isAssignable(expectedRet, actualRet)) {
      diagnostics.push({
        severity: "error",
        message: `Type error: function '${fn.name}' declares return type '${expectedRet}', but returns '${actualRet}'`,
        span: fn.span,
      });
    }
  }

  // Check `view` declarations
  for (const vw of prog.views ?? []) {
    const env = new Map<string, TypeTag>(globalTypes);
    for (const p of vw.params) env.set(p.name, normalizeType(p.typeName));
    const expected = normalizeType(vw.typeName);
    const actual = checkStmts(vw.body, env, fnMap, diagnostics, expected, `view '${vw.name}'`);
    if (expected !== "any" && actual !== "any" && !isAssignable(expected, actual)) {
      diagnostics.push({
        severity: "error",
        message: `Type error: view '${vw.name}' declares type '${expected}', but evaluates to '${actual}'`,
        span: vw.span,
      });
    }
  }

  // Check top-level scripts and state bodies/handlers
  checkStmts(prog.topStmts, new Map(globalTypes), fnMap, diagnostics);
  for (const st of prog.states) {
    const stEnv = new Map<string, TypeTag>(globalTypes);
    for (const p of st.params) stEnv.set(p.name, normalizeType(p.typeName));
    for (const v of st.vars) {
      const decl = normalizeType(v.typeName);
      const inf = inferExpr(v.init, stEnv, fnMap, diagnostics);
      if (decl !== "any" && !isAssignable(decl, inf)) {
        diagnostics.push({
          severity: "error",
          message: `Type error: state var '${v.name}' is declared as '${decl}', but initialized with '${inf}'`,
          span: v.span,
        });
      }
      stEnv.set(v.name, decl !== "any" ? decl : inf === "null" ? "any" : inf);
    }
    checkStmts(st.entry, new Map(stEnv), fnMap, diagnostics);
    checkStmts(st.body, new Map(stEnv), fnMap, diagnostics);
    checkStmts(st.exit, new Map(stEnv), fnMap, diagnostics);
    for (const h of st.onHandlers) {
      const hEnv = new Map(stEnv);
      for (const p of h.params) hEnv.set(p, "any");
      if (h.guard) inferExpr(h.guard, hEnv, fnMap, diagnostics);
      checkStmts(h.action, hEnv, fnMap, diagnostics);
    }
    for (const t of st.timers) {
      if (t.guard) inferExpr(t.guard, stEnv, fnMap, diagnostics);
      checkStmts(t.action, new Map(stEnv), fnMap, diagnostics);
    }
  }
}

function checkStmts(
  stmts: Stmt[],
  env: Map<string, TypeTag>,
  fnMap: Map<string, FnDecl>,
  diagnostics: TypeDiagnostic[],
  expectedReturn: TypeTag = "any",
  ownerLabel?: string,
): TypeTag {
  let lastType: TypeTag = "any";
  for (let i = 0; i < stmts.length; i++) {
    const s = stmts[i];
    switch (s.kind) {
      case "assign": {
        const valT = inferExpr(s.value, env, fnMap, diagnostics);
        const prevT = env.get(s.name);
        if (s.op === "+=" || s.op === "-=") {
          if (prevT && prevT !== "any" && !isNumeric(prevT) && !(s.op === "+=" && prevT === "str")) {
            diagnostics.push({
              severity: "error",
              message: `Type error: cannot apply '${s.op}' to '${s.name}' of type '${prevT}'`,
              span: s.span,
            });
          }
        } else if (prevT && prevT !== "any" && !isAssignable(prevT, valT)) {
          diagnostics.push({
            severity: "error",
            message: `Type error: cannot assign '${valT}' to '${s.name}' (expected '${prevT}')`,
            span: s.span,
          });
        } else if (!prevT) {
          env.set(s.name, valT);
        }
        break;
      }
      case "var": {
        const decl = normalizeType(s.decl.typeName);
        const inf = inferExpr(s.decl.init, env, fnMap, diagnostics);
        if (decl !== "any" && !isAssignable(decl, inf)) {
          diagnostics.push({
            severity: "error",
            message: `Type error: var '${s.decl.name}' is declared as '${decl}', but initialized with '${inf}'`,
            span: s.span,
          });
        }
        env.set(s.decl.name, decl !== "any" ? decl : inf);
        break;
      }
      case "return": {
        const retT = s.value ? inferExpr(s.value, env, fnMap, diagnostics) : "null";
        if (expectedReturn !== "any" && ownerLabel && !isAssignable(expectedReturn, retT)) {
          diagnostics.push({
            severity: "error",
            message: `Type error: ${ownerLabel} declares return type '${expectedReturn}', but returns '${retT}'`,
            span: s.span,
          });
        }
        lastType = retT;
        break;
      }
      case "if":
        inferExpr(s.cond, env, fnMap, diagnostics);
        checkStmts(s.thenBranch, new Map(env), fnMap, diagnostics, expectedReturn, ownerLabel);
        checkStmts(s.elseBranch, new Map(env), fnMap, diagnostics, expectedReturn, ownerLabel);
        break;
      case "for": {
        inferExpr(s.iterable, env, fnMap, diagnostics);
        const fEnv = new Map(env);
        fEnv.set(s.iterVar, "any");
        checkStmts(s.body, fEnv, fnMap, diagnostics, expectedReturn, ownerLabel);
        break;
      }
      case "until":
        inferExpr(s.cond, env, fnMap, diagnostics);
        break;
      case "expr":
        lastType = inferExpr(s.expr, env, fnMap, diagnostics);
        break;
      case "emit":
        for (const a of s.args) inferExpr(a, env, fnMap, diagnostics);
        break;
      case "transition":
        for (const a of s.target.args) inferExpr(a, env, fnMap, diagnostics);
        break;
      case "defer":
        checkStmts(s.body, new Map(env), fnMap, diagnostics);
        break;
      default:
        break;
    }
  }
  return lastType;
}

function inferExpr(
  expr: Expr,
  env: Map<string, TypeTag>,
  fnMap: Map<string, FnDecl>,
  diagnostics: TypeDiagnostic[],
): TypeTag {
  switch (expr.kind) {
    case "int": return "int";
    case "float": return "float";
    case "bool": return "bool";
    case "null": return "null";
    case "string":
    case "raw":
      if (expr.kind === "string") {
        for (const p of expr.parts) if (p.kind === "expr") inferExpr(p.expr, env, fnMap, diagnostics);
      }
      return "str";
    case "bytes": return "bytes";
    case "list":
      for (const it of expr.items) inferExpr(it, env, fnMap, diagnostics);
      return "list";
    case "record":
      for (const e of expr.entries) inferExpr(e.value, env, fnMap, diagnostics);
      return "record";
    case "range":
      inferExpr(expr.start, env, fnMap, diagnostics);
      inferExpr(expr.end, env, fnMap, diagnostics);
      return "list";
    case "ident":
      return env.get(expr.name) ?? "any";
    case "unary": {
      const inner = inferExpr(expr.expr, env, fnMap, diagnostics);
      if (expr.op === "!") return "bool";
      if (inner !== "any" && !isNumeric(inner)) {
        diagnostics.push({
          severity: "error",
          message: `Type error: cannot negate value of type '${inner}'`,
          span: expr.span,
        });
      }
      return isNumeric(inner) ? inner : "num";
    }
    case "binary": {
      const lt = inferExpr(expr.left, env, fnMap, diagnostics);
      const rt = inferExpr(expr.right, env, fnMap, diagnostics);
      if (["==", "!=", "<", "<=", ">", ">=", "&&", "||"].includes(expr.op)) {
        return "bool";
      }
      if (expr.op === "??") {
        return lt !== "null" && lt !== "any" ? lt : rt;
      }
      if (expr.op === "+") {
        if (lt === "str" && rt !== "any" && rt !== "str") {
          diagnostics.push({
            severity: "error",
            message: `Type error: cannot concatenate 'str' and '${rt}' with '+' (wrap with str(...) or use "\${...}" interpolation)`,
            span: expr.span,
          });
          return "str";
        }
        if (rt === "str" && lt !== "any" && lt !== "str") {
          diagnostics.push({
            severity: "error",
            message: `Type error: cannot concatenate '${lt}' and 'str' with '+' (wrap with str(...) or use "\${...}" interpolation)`,
            span: expr.span,
          });
          return "str";
        }
        if (lt === "str" || rt === "str") return "str";
        if (lt === "bool" || rt === "bool") {
          diagnostics.push({
            severity: "error",
            message: `Type error: cannot add '${lt}' and '${rt}'`,
            span: expr.span,
          });
          return "any";
        }
        if (lt === "float" || rt === "float") return "float";
        if (lt === "int" && rt === "int") return "int";
        return isNumeric(lt) || isNumeric(rt) ? "num" : "any";
      }
      if (["-", "*", "/", "%"].includes(expr.op)) {
        if ((lt !== "any" && !isNumeric(lt)) || (rt !== "any" && !isNumeric(rt))) {
          diagnostics.push({
            severity: "error",
            message: `Type error: operator '${expr.op}' requires numbers, got '${lt}' and '${rt}'`,
            span: expr.span,
          });
          return "any";
        }
        if (lt === "float" || rt === "float") return "float";
        if (lt === "int" && rt === "int") return "int";
        return "num";
      }
      return "any";
    }
    case "call": {
      const argTypes = expr.args.map((a) => inferExpr(a, env, fnMap, diagnostics));
      for (const na of expr.namedArgs) inferExpr(na.value, env, fnMap, diagnostics);

      // Built-in conversions
      if (expr.callee.kind === "ident") {
        if (expr.callee.name === "str") return "str";
        if (["int", "i8", "u8", "i16", "u16", "i32", "u32", "i64", "u64", "len"].includes(expr.callee.name)) return "int";
        if (["float", "f32", "f64"].includes(expr.callee.name)) return "float";
        if (expr.callee.name === "bool") return "bool";
        if (expr.callee.name === "type_of") return "str";
      }
      if (expr.callee.kind === "prop") {
        const p = expr.callee.prop;
        if (["band", "bor", "bxor", "bnot", "shl", "shr", "rotl", "rotr", "popcnt", "clz", "ctz", "bswap", "byte", "find"].includes(p)) return "int";
        if (p === "type") return "str";
        if (expr.callee.object.kind === "prop") {
          const ns = expr.callee.object.prop;
          if ((ns === "wrap" || ns === "clamp") && ["add", "sub", "mul"].includes(p)) return "int";
          if (ns === "is" && ["empty", "blank", "int", "ascii"].includes(p)) return "bool";
          if (ns === "eq" && p === "nocase") return "bool";
          if (ns === "find" && p === "last") return "int";
          if (ns === "uri" || ns === "trim" || ns === "strip") return "str";
          if (ns === "parse") return p === "f64" ? "float" : "int";
        }
      }

      // Check user-defined `fn` signature (direct or module-qualified `mod.fn`)
      let fnDecl: FnDecl | undefined;
      if (expr.callee.kind === "ident") {
        fnDecl = fnMap.get(expr.callee.name);
      } else if (expr.callee.kind === "prop" && expr.callee.object.kind === "ident") {
        fnDecl = fnMap.get(`${expr.callee.object.name}__${expr.callee.prop}`);
      }
      if (fnDecl) {
        const minArgs = fnDecl.params.filter((p) => p.defaultExpr === undefined).length;
        if (argTypes.length < minArgs || argTypes.length > fnDecl.params.length) {
          diagnostics.push({
            severity: "error",
            message: `Type error: function '${fnDecl.name}' expects ${minArgs === fnDecl.params.length ? minArgs : `${minArgs}..${fnDecl.params.length}`} argument(s), got ${argTypes.length}`,
            span: expr.span,
          });
        }
        for (let i = 0; i < Math.min(argTypes.length, fnDecl.params.length); i++) {
          const pType = normalizeType(fnDecl.params[i].typeName);
          if (pType !== "any" && !isAssignable(pType, argTypes[i])) {
            diagnostics.push({
              severity: "error",
              message: `Type error: argument '${fnDecl.params[i].name}' of '${fnDecl.name}' expects '${pType}', got '${argTypes[i]}'`,
              span: expr.span,
            });
          }
        }
        return normalizeType(fnDecl.returnType);
      }
      return "any";
    }
    case "prop": {
      const objT = inferExpr(expr.object, env, fnMap, diagnostics);
      if (expr.prop === "len" || expr.prop === "byteLen") return "int";
      void objT;
      return "any";
    }
    case "ternary": {
      inferExpr(expr.cond, env, fnMap, diagnostics);
      const t1 = inferExpr(expr.thenExpr, env, fnMap, diagnostics);
      const t2 = inferExpr(expr.elseExpr, env, fnMap, diagnostics);
      return t1 === t2 ? t1 : "any";
    }
    case "transact":
    case "try_block":
      checkStmts(expr.body, new Map(env), fnMap, diagnostics);
      return "record";
    case "with_ctx":
    case "within":
      return checkStmts(expr.body, new Map(env), fnMap, diagnostics);
    case "try":
      inferExpr(expr.expr, env, fnMap, diagnostics);
      return "record";
    case "try_propagate":
      return inferExpr(expr.expr, env, fnMap, diagnostics);
    case "pipe": {
      inferExpr(expr.left, env, fnMap, diagnostics);
      if (expr.stage.kind === "verb") {
        if (
          expr.stage.name === "len" ||
          expr.stage.name === "count" ||
          ["band", "bor", "bxor", "bnot", "shl", "shr", "rotl", "rotr", "popcnt", "clz", "ctz", "bswap",
            "wrap.add", "wrap.sub", "wrap.mul", "clamp.add", "clamp.sub"].includes(expr.stage.name)
        ) return "int";
        if (expr.stage.name === "sum") return "num";
        if (expr.stage.name === "any" || expr.stage.name === "all") return "bool";
        if (expr.stage.name === "crlf") return "str";
        if (expr.stage.name === "par") return "list";
      }
      return "any";
    }
    case "concurrent_expr": {
      for (const br of expr.branches) inferExpr(br.expr, env, fnMap, diagnostics);
      return "record";
    }
    case "match": {
      inferExpr(expr.subject, env, fnMap, diagnostics);
      const bindPat = (pat: MatchPattern, armEnv: Map<string, TypeTag>) => {
        if (pat.kind === "binding") armEnv.set(pat.name, "any");
        else if (pat.kind === "record") {
          for (const f of pat.fields) bindPat(f.pattern, armEnv);
        } else if (pat.kind === "list") {
          for (const it of pat.items) bindPat(it, armEnv);
          if (pat.rest && pat.rest !== "_") armEnv.set(pat.rest, "list");
        } else if (pat.kind === "or") {
          for (const p of pat.patterns) bindPat(p, armEnv);
        }
      };
      let armType: TypeTag | null = null;
      for (const arm of expr.arms) {
        const armEnv = new Map(env);
        bindPat(arm.pattern, armEnv);
        if (arm.guard) inferExpr(arm.guard, armEnv, fnMap, diagnostics);
        const t = checkStmts(arm.body, armEnv, fnMap, diagnostics);
        armType = armType === null ? t : armType === t ? armType : "any";
      }
      return armType ?? "any";
    }
    default:
      return "any";
  }
}
