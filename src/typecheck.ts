import type { EnumDecl, Expr, FnDecl, MatchPattern, Program, Span, Stmt, StructDecl, ViewDecl } from "./ast.ts";
import { getTargetMatchKind } from "./target.ts";

export type TypeTag = "int" | "float" | "num" | "bool" | "str" | "bytes" | "list" | "record" | "null" | "any";

export interface TypeDiagnostic {
  severity: "error" | "warning";
  message: string;
  span?: Span;
}

interface TypeCtx {
  fnMap: Map<string, FnDecl>;
  enumMap: Map<string, EnumDecl>;
  structMap: Map<string, StructDecl>;
  durableTypedArrays: Set<string>;
  diagnostics: TypeDiagnostic[];
}

function closestName(target: string, candidates: Iterable<string>): string | null {
  let best: string | null = null;
  let bestDist = Infinity;
  for (const c of candidates) {
    const d = editDist(target, c);
    if (d < bestDist && d <= Math.max(2, Math.floor(c.length / 2))) {
      bestDist = d;
      best = c;
    }
  }
  return best;
}

function editDist(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  const dp: number[] = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    let prev = dp[0];
    dp[0] = i;
    for (let j = 1; j <= n; j++) {
      const tmp = dp[j];
      dp[j] = a[i - 1] === b[j - 1] ? prev : 1 + Math.min(prev, dp[j], dp[j - 1]);
      prev = tmp;
    }
  }
  return dp[n];
}

function normalizeType(name?: string, ctx?: TypeCtx): TypeTag {
  if (!name) return "any";
  let base = name.trim();
  if (base.endsWith("?")) base = base.slice(0, -1).trim();
  if (base.startsWith("soa ") || base.startsWith("aos ")) return "list";
  if (base.endsWith("[]")) {
    return base === "u8[]" ? "bytes" : "list";
  }
  if (ctx?.enumMap.has(base)) return "int";
  if (ctx?.structMap.has(base)) return "record";
  switch (base) {
    case "int":
    case "i8":
    case "u8":
    case "i16":
    case "u16":
    case "i32":
    case "u32":
    case "i64":
    case "u64":
    case "isize":
    case "usize":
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
      return base;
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

function extractNominalName(typeName: string | undefined, ctx: TypeCtx): string | undefined {
  if (!typeName) return undefined;
  let base = typeName.trim();
  if (base.endsWith("?")) base = base.slice(0, -1).trim();
  if (ctx.structMap.has(base) || ctx.enumMap.has(base)) return base;
  return undefined;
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
  const globalNominal = new Map<string, string>();
  const fnMap = new Map<string, FnDecl>();
  const enumMap = new Map<string, EnumDecl>();
  const structMap = new Map<string, StructDecl>();
  const durableNames = new Set<string>();
  const durableTypedArrays = new Set<string>();
  const ctx: TypeCtx = { fnMap, enumMap, structMap, durableTypedArrays, diagnostics };

  for (const en of prog.enums ?? []) {
    if (enumMap.has(en.name)) {
      diagnostics.push({ severity: "error", message: `Duplicate enum declaration '${en.name}'`, span: en.span });
    }
    const seen = new Set<string>();
    for (const v of en.variants) {
      if (seen.has(v.name)) {
        diagnostics.push({
          severity: "error",
          message: `Duplicate variant '${v.name}' in enum '${en.name}'`,
          span: en.span,
        });
      }
      seen.add(v.name);
    }
    // Payload-bearing enums lower to flat [tag | payload] structs (checked in light-oop.ts & structMap)
    if (en.isPayloadEnum) continue;
    enumMap.set(en.name, en);
  }
  // Treat named `bitset` types as integer-backed nominal types for type checking
  for (const bs of prog.bitsets ?? []) {
    if (!enumMap.has(bs.name)) {
      enumMap.set(bs.name, {
        name: bs.name,
        backingType: bs.backingType ?? "u32",
        variants: bs.flags.map((f) => ({ name: f.name, value: f.mask })),
        span: bs.span,
      });
    }
  }

  for (const st of prog.structs ?? []) {
    if (structMap.has(st.name)) {
      diagnostics.push({ severity: "error", message: `Duplicate struct declaration '${st.name}'`, span: st.span });
    }
    structMap.set(st.name, st);
    const seen = new Set<string>();
    for (const f of st.fields) {
      if (seen.has(f.name)) {
        diagnostics.push({
          severity: "error",
          message: `Duplicate field '${f.name}' in struct '${st.name}'`,
          span: f.span,
        });
      }
      seen.add(f.name);
    }
  }

  for (const fn of prog.fns) {
    fnMap.set(fn.name, fn);
  }
  for (const hf of prog.hostFns ?? []) {
    fnMap.set(hf.name, {
      name: hf.name,
      params: hf.params,
      returnType: hf.returnType,
      body: [],
      span: hf.span,
    });
  }
  for (const ef of prog.externFns ?? []) {
    fnMap.set(ef.name, {
      name: ef.name,
      params: ef.params,
      returnType: ef.returnType,
      body: [],
      span: ef.span,
    });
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

  // Validate struct field defaults and struct invariants now that enums/structs/fns are registered
  for (const st of prog.structs ?? []) {
    for (const f of st.fields) {
      if (f.defaultExpr) {
        const expected = normalizeType(f.typeName, ctx);
        const actual = inferExpr(f.defaultExpr, globalTypes, globalNominal, durableNames, ctx);
        if (expected !== "any" && !isAssignable(expected, actual)) {
          diagnostics.push({
            severity: "error",
            message: `Type error: default value for '${st.name}.${f.name}' expects '${expected}', got '${actual}'`,
            span: f.span,
          });
        }
      }
    }
    if (st.invariants && st.invariants.length > 0) {
      const invEnv = new Map<string, TypeTag>(globalTypes);
      const invNom = new Map<string, string>(globalNominal);
      invEnv.set("self", "record");
      invNom.set("self", st.name);
      for (const inv of st.invariants) {
        const it = inferExpr(inv, invEnv, invNom, durableNames, ctx);
        if (it !== "any" && it !== "bool") {
          diagnostics.push({
            severity: "error",
            message: `Type error: invariant on struct '${st.name}' must evaluate to 'bool', got '${it}'`,
            span: inv.span,
          });
        }
      }
    }
  }

  for (const inp of prog.inputs) {
    durableNames.add(inp.name);
    const t = normalizeType(inp.typeName, ctx);
    globalTypes.set(inp.name, t);
    const nom = extractNominalName(inp.typeName, ctx);
    if (nom) globalNominal.set(inp.name, nom);
    if (inp.defaultExpr && t !== "any") {
      const defT = inferExpr(inp.defaultExpr, globalTypes, globalNominal, durableNames, ctx);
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
    durableNames.add(v.name);
    if (!v.sealed && v.init.kind === "typed_array" && !v.init.soa) {
      durableTypedArrays.add(v.name);
    }
    const declared = normalizeType(v.typeName, ctx);
    const inferred = inferExpr(v.init, globalTypes, globalNominal, durableNames, ctx);
    if (declared !== "any" && !isAssignable(declared, inferred)) {
      diagnostics.push({
        severity: "error",
        message: `Type error: var '${v.name}' is declared as '${declared}', but initialized with '${inferred}'`,
        span: v.span,
      });
    }
    globalTypes.set(v.name, declared !== "any" ? declared : inferred === "null" ? "any" : inferred);
    const nom = extractNominalName(v.typeName, ctx) ?? inferNominalExpr(v.init, globalNominal, ctx);
    if (nom) globalNominal.set(v.name, nom);
  }
  for (const vw of prog.views ?? []) {
    globalTypes.set(vw.name, normalizeType(vw.typeName, ctx));
  }

  // Check user `fn` declarations (linked `__std_*` stdlib fns are lexically isolated from user durable vars/inputs/views)
  for (const fn of prog.fns) {
    const isStdFn = fn.name.startsWith("__std_");
    const env = isStdFn ? new Map<string, TypeTag>() : new Map<string, TypeTag>(globalTypes);
    const nomEnv = isStdFn ? new Map<string, string>() : new Map<string, string>(globalNominal);
    const fnDurables = isStdFn ? new Set<string>() : durableNames;
    for (const p of fn.params) {
      env.set(p.name, normalizeType(p.typeName, ctx));
      const nom = extractNominalName(p.typeName, ctx);
      if (nom) nomEnv.set(p.name, nom);
      else nomEnv.delete(p.name);
    }
    const expectedRet = normalizeType(fn.returnType, ctx);
    const actualRet = checkStmts(fn.body, env, nomEnv, fnDurables, ctx, expectedRet, `function '${fn.name}'`);
    if (expectedRet !== "any" && actualRet !== "any" && !isAssignable(expectedRet, actualRet)) {
      diagnostics.push({
        severity: "error",
        message: `Type error: function '${fn.name}' declares return type '${expectedRet}', but returns '${actualRet}'`,
        span: fn.span,
      });
    }
  }

  // Check `host fn` postconditions (`ensures`)
  for (const hf of prog.hostFns ?? []) {
    const env = new Map<string, TypeTag>(globalTypes);
    const nomEnv = new Map<string, string>(globalNominal);
    for (const p of hf.params) {
      env.set(p.name, normalizeType(p.typeName, ctx));
      const nom = extractNominalName(p.typeName, ctx);
      if (nom) nomEnv.set(p.name, nom);
      else nomEnv.delete(p.name);
    }
    env.set("result", normalizeType(hf.returnType, ctx));
    const retNom = extractNominalName(hf.returnType, ctx);
    if (retNom) nomEnv.set("result", retNom);
    else nomEnv.delete("result");
    for (const ens of hf.ensures) {
      const et = inferExpr(ens, env, nomEnv, durableNames, ctx);
      if (et !== "any" && et !== "bool") {
        diagnostics.push({
          severity: "error",
          message: `Type error: 'ensures' on host fn '${hf.name}' must evaluate to 'bool', got '${et}'`,
          span: ens.span,
        });
      }
    }
  }

  // Check `view` declarations
  for (const vw of prog.views ?? []) {
    const env = new Map<string, TypeTag>(globalTypes);
    const nomEnv = new Map<string, string>(globalNominal);
    for (const p of vw.params) {
      env.set(p.name, normalizeType(p.typeName, ctx));
      const nom = extractNominalName(p.typeName, ctx);
      if (nom) nomEnv.set(p.name, nom);
      else nomEnv.delete(p.name);
    }
    const expected = normalizeType(vw.typeName, ctx);
    const actual = checkStmts(vw.body, env, nomEnv, durableNames, ctx, expected, `view '${vw.name}'`);
    if (expected !== "any" && actual !== "any" && !isAssignable(expected, actual)) {
      diagnostics.push({
        severity: "error",
        message: `Type error: view '${vw.name}' declares type '${expected}', but evaluates to '${actual}'`,
        span: vw.span,
      });
    }
  }

  // Check top-level scripts and state bodies/handlers
  checkStmts(prog.topStmts, new Map(globalTypes), new Map(globalNominal), durableNames, ctx);
  for (const st of prog.states) {
    const stEnv = new Map<string, TypeTag>(globalTypes);
    const stNom = new Map<string, string>(globalNominal);
    const stDurable = new Set<string>(durableNames);
    for (const p of st.params) {
      stEnv.set(p.name, normalizeType(p.typeName, ctx));
      const nom = extractNominalName(p.typeName, ctx);
      if (nom) stNom.set(p.name, nom);
    }
    for (const v of st.vars) {
      stDurable.add(v.name);
      const decl = normalizeType(v.typeName, ctx);
      const inf = inferExpr(v.init, stEnv, stNom, stDurable, ctx);
      if (decl !== "any" && !isAssignable(decl, inf)) {
        diagnostics.push({
          severity: "error",
          message: `Type error: state var '${v.name}' is declared as '${decl}', but initialized with '${inf}'`,
          span: v.span,
        });
      }
      stEnv.set(v.name, decl !== "any" ? decl : inf === "null" ? "any" : inf);
      const nom = extractNominalName(v.typeName, ctx) ?? inferNominalExpr(v.init, stNom, ctx);
      if (nom) stNom.set(v.name, nom);
    }
    checkStmts(st.entry, new Map(stEnv), new Map(stNom), stDurable, ctx);
    checkStmts(st.body, new Map(stEnv), new Map(stNom), stDurable, ctx);
    checkStmts(st.exit, new Map(stEnv), new Map(stNom), stDurable, ctx);
    for (const h of st.onHandlers) {
      const hEnv = new Map(stEnv);
      const hNom = new Map(stNom);
      for (const p of h.params) { hEnv.set(p, "any"); hNom.delete(p); }
      if (h.guard) inferExpr(h.guard, hEnv, hNom, stDurable, ctx);
      checkStmts(h.action, hEnv, hNom, stDurable, ctx);
    }
    for (const t of st.timers) {
      if (t.guard) inferExpr(t.guard, stEnv, stNom, stDurable, ctx);
      checkStmts(t.action, new Map(stEnv), new Map(stNom), stDurable, ctx);
    }
  }
}

function inferNominalExpr(expr: Expr, nomEnv: Map<string, string>, ctx: TypeCtx): string | undefined {
  switch (expr.kind) {
    case "struct_lit":
      return ctx.structMap.has(expr.structName) ? expr.structName : undefined;
    case "struct_with":
      return inferNominalExpr(expr.base, nomEnv, ctx);
    case "ident":
      return nomEnv.get(expr.name);
    case "prop":
      if (expr.object.kind === "ident" && ctx.enumMap.has(expr.object.name)) {
        return expr.object.name;
      }
      {
        const baseNom = inferNominalExpr(expr.object, nomEnv, ctx);
        if (baseNom) {
          const st = ctx.structMap.get(baseNom);
          const f = st?.fields.find((fd) => fd.name === expr.prop);
          if (f) return extractNominalName(f.typeName, ctx);
        }
      }
      return undefined;
    case "call": {
      if (expr.callee.kind === "ident") {
        const fn = ctx.fnMap.get(expr.callee.name);
        if (fn?.returnType) return extractNominalName(fn.returnType, ctx);
      }
      return undefined;
    }
    default:
      return undefined;
  }
}

function checkStmts(
  stmts: Stmt[],
  env: Map<string, TypeTag>,
  nomEnv: Map<string, string>,
  durableNames: Set<string>,
  ctx: TypeCtx,
  expectedReturn: TypeTag = "any",
  ownerLabel?: string,
): TypeTag {
  const { diagnostics } = ctx;
  let lastType: TypeTag = "any";
  for (let i = 0; i < stmts.length; i++) {
    const s = stmts[i];
    switch (s.kind) {
      case "assign": {
        const valT = inferExpr(s.value, env, nomEnv, durableNames, ctx);
        const declT = s.typeName ? normalizeType(s.typeName, ctx) : undefined;
        const prevT = env.get(s.name);
        if (declT && declT !== "any" && !isAssignable(declT, valT)) {
          diagnostics.push({
            severity: "error",
            message: `Type error: '${s.name}' is declared as '${declT}', but assigned '${valT}'`,
            span: s.span,
          });
        }
        if (s.name !== "_") {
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
            env.set(s.name, declT && declT !== "any" ? declT : valT);
          }
          const nom = extractNominalName(s.typeName, ctx) ?? inferNominalExpr(s.value, nomEnv, ctx);
          if (nom) nomEnv.set(s.name, nom);
        }
        break;
      }
      case "index_assign": {
        inferExpr(s.target, env, nomEnv, durableNames, ctx);
        inferExpr(s.index, env, nomEnv, durableNames, ctx);
        inferExpr(s.value, env, nomEnv, durableNames, ctx);
        if (
          s.target.kind === "ident" &&
          durableNames.has(s.target.name) &&
          !ctx.durableTypedArrays.has(s.target.name) &&
          env.get(s.target.name) !== "list"
        ) {
          diagnostics.push({
            severity: "error",
            message: `Type error: cannot mutate durable statechart variable '${s.target.name}' in-place with indexed assignment`,
            span: s.span,
          });
        }
        break;
      }
      case "var": {
        const decl = normalizeType(s.decl.typeName, ctx);
        const inf = inferExpr(s.decl.init, env, nomEnv, durableNames, ctx);
        if (decl !== "any" && !isAssignable(decl, inf)) {
          diagnostics.push({
            severity: "error",
            message: `Type error: var '${s.decl.name}' is declared as '${decl}', but initialized with '${inf}'`,
            span: s.span,
          });
        }
        env.set(s.decl.name, decl !== "any" ? decl : inf);
        const nom = extractNominalName(s.decl.typeName, ctx) ?? inferNominalExpr(s.decl.init, nomEnv, ctx);
        if (nom) nomEnv.set(s.decl.name, nom);
        break;
      }
      case "return": {
        const retT = s.value ? inferExpr(s.value, env, nomEnv, durableNames, ctx) : "null";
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
      case "if": {
        inferExpr(s.cond, env, nomEnv, durableNames, ctx);
        const thenT = checkStmts(s.thenBranch, new Map(env), new Map(nomEnv), durableNames, ctx, expectedReturn, ownerLabel);
        const elseT = s.elseBranch.length > 0
          ? checkStmts(s.elseBranch, new Map(env), new Map(nomEnv), durableNames, ctx, expectedReturn, ownerLabel)
          : "any";
        if (i === stmts.length - 1 && s.elseBranch.length > 0) {
          lastType = thenT === elseT ? thenT : "any";
        }
        break;
      }
      case "for": {
        inferExpr(s.iterable, env, nomEnv, durableNames, ctx);
        const fEnv = new Map(env);
        const fNom = new Map(nomEnv);
        fEnv.set(s.iterVar, "any");
        fNom.delete(s.iterVar);
        checkStmts(s.body, fEnv, fNom, durableNames, ctx, expectedReturn, ownerLabel);
        break;
      }
      case "until":
        inferExpr(s.cond, env, nomEnv, durableNames, ctx);
        break;
      case "expr":
        lastType = inferExpr(s.expr, env, nomEnv, durableNames, ctx);
        break;
      case "emit":
        for (const a of s.args) inferExpr(a, env, nomEnv, durableNames, ctx);
        break;
      case "transition":
        for (const a of s.target.args) inferExpr(a, env, nomEnv, durableNames, ctx);
        break;
      case "defer":
        checkStmts(s.body, new Map(env), new Map(nomEnv), durableNames, ctx);
        break;
      case "struct_inv_check":
        inferExpr(s.cond, env, nomEnv, durableNames, ctx);
        break;
      default:
        break;
    }
  }
  return lastType;
}

const BUILTIN_RECORD_PROPS = new Set(["len", "type", "keys", "values", "entries", "has", "get", "set", "delete", "merge", "pick", "omit"]);

function inferExpr(
  expr: Expr,
  env: Map<string, TypeTag>,
  nomEnv: Map<string, string>,
  durableNames: Set<string>,
  ctx: TypeCtx,
): TypeTag {
  const { fnMap, enumMap, structMap, diagnostics } = ctx;
  switch (expr.kind) {
    case "int": return "int";
    case "float": return "float";
    case "bool": return "bool";
    case "null": return "null";
    case "string":
    case "raw":
      if (expr.kind === "string") {
        for (const p of expr.parts) if (p.kind === "expr") inferExpr(p.expr, env, nomEnv, durableNames, ctx);
      }
      return "str";
    case "bytes":
    case "bytes_lit": return "bytes";
    case "list":
      for (const it of expr.items) inferExpr(it, env, nomEnv, durableNames, ctx);
      return "list";
    case "record":
      for (const e of expr.entries) inferExpr(e.value, env, nomEnv, durableNames, ctx);
      return "record";
    case "struct_lit": {
      const st = structMap.get(expr.structName);
      if (!st) {
        const hint = closestName(expr.structName, structMap.keys());
        diagnostics.push({
          severity: "error",
          message: `Unknown struct '${expr.structName}'${hint ? `. Did you mean '${hint}'?` : ""}`,
          span: expr.span,
        });
        for (const f of expr.entries) inferExpr(f.value, env, nomEnv, durableNames, ctx);
        return "record";
      }
      const fieldMap = new Map(st.fields.map((f) => [f.name, f]));
      const provided = new Set<string>();
      for (const f of expr.entries) {
        const ft = inferExpr(f.value, env, nomEnv, durableNames, ctx);
        const decl = fieldMap.get(f.key);
        if (!decl) {
          const hint = closestName(f.key, fieldMap.keys());
          diagnostics.push({
            severity: "error",
            message: `Struct '${st.name}' has no field '${f.key}'${hint ? `. Did you mean '${hint}'?` : ""}`,
            span: expr.span,
          });
        } else {
          if (provided.has(f.key)) {
            diagnostics.push({
              severity: "error",
              message: `Duplicate field '${f.key}' in '${st.name}' literal`,
              span: expr.span,
            });
          }
          provided.add(f.key);
          const expected = normalizeType(decl.typeName, ctx);
          if (expected !== "any" && !isAssignable(expected, ft)) {
            diagnostics.push({
              severity: "error",
              message: `Type error: field '${st.name}.${f.key}' expects '${expected}', got '${ft}'`,
              span: expr.span,
            });
          }
        }
      }
      for (const decl of st.fields) {
        if (!provided.has(decl.name) && !decl.defaultExpr) {
          diagnostics.push({
            severity: "error",
            message: `Missing required field '${decl.name}' in '${st.name}' literal`,
            span: expr.span,
          });
        }
      }
      return "record";
    }
    case "struct_with": {
      inferExpr(expr.base, env, nomEnv, durableNames, ctx);
      const baseNom = inferNominalExpr(expr.base, nomEnv, ctx);
      const st = baseNom ? structMap.get(baseNom) : undefined;
      const fieldMap = st ? new Map(st.fields.map((f) => [f.name, f])) : undefined;
      for (const f of expr.entries) {
        const ft = inferExpr(f.value, env, nomEnv, durableNames, ctx);
        if (st && fieldMap) {
          const decl = fieldMap.get(f.key);
          if (!decl) {
            const hint = closestName(f.key, fieldMap.keys());
            diagnostics.push({
              severity: "error",
              message: `Struct '${st.name}' has no field '${f.key}'${hint ? `. Did you mean '${hint}'?` : ""}`,
              span: expr.span,
            });
          } else {
            const expected = normalizeType(decl.typeName, ctx);
            if (expected !== "any" && !isAssignable(expected, ft)) {
              diagnostics.push({
                severity: "error",
                message: `Type error: field '${st.name}.${f.key}' expects '${expected}', got '${ft}'`,
                span: expr.span,
              });
            }
          }
        }
      }
      return "record";
    }
    case "typed_array":
      if (expr.sizeExpr) inferExpr(expr.sizeExpr, env, nomEnv, durableNames, ctx);
      if (expr.fillExpr) inferExpr(expr.fillExpr, env, nomEnv, durableNames, ctx);
      if (expr.capExpr) inferExpr(expr.capExpr, env, nomEnv, durableNames, ctx);
      return expr.elemType === "u8" ? "bytes" : "list";
    case "range":
      inferExpr(expr.start, env, nomEnv, durableNames, ctx);
      inferExpr(expr.end, env, nomEnv, durableNames, ctx);
      return "list";
    case "quantifier": {
      inferExpr(expr.domain, env, nomEnv, durableNames, ctx);
      const subEnv = new Map(env);
      subEnv.set(expr.iterVar, expr.domain.kind === "range" ? "int" : "any");
      inferExpr(expr.body, subEnv, nomEnv, durableNames, ctx);
      return "bool";
    }
    case "ident":
      return env.get(expr.name) ?? "any";
    case "unary": {
      const inner = inferExpr(expr.expr, env, nomEnv, durableNames, ctx);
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
      const lt = inferExpr(expr.left, env, nomEnv, durableNames, ctx);
      const rt = inferExpr(expr.right, env, nomEnv, durableNames, ctx);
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
      const argTypes = expr.args.map((a) => inferExpr(a, env, nomEnv, durableNames, ctx));
      for (const na of expr.namedArgs) inferExpr(na.value, env, nomEnv, durableNames, ctx);

      // Built-in conversions
      if (expr.callee.kind === "ident") {
        if (expr.callee.name === "str") return "str";
        if (["int", "i8", "u8", "i16", "u16", "i32", "u32", "i64", "u64", "isize", "usize", "len"].includes(expr.callee.name)) return "int";
        if (["float", "f32", "f64"].includes(expr.callee.name)) return "float";
        if (expr.callee.name === "bool") return "bool";
        if (expr.callee.name === "type_of") return "str";
      }
      if (expr.callee.kind === "prop") {
        const p = expr.callee.prop;
        if (expr.callee.object.kind === "ident" && expr.callee.object.name === "f64") {
          if (p === "toBits" || p === "bitsLo" || p === "bitsHi" || p === "truncSat" || p === "truncSat32") return "int";
          if (p === "fromBits" || p === "fromHalves") return "float";
        }
        if ([
          "and", "or", "xor", "not", "band", "bor", "bxor", "bnot", "shl", "shr", "rotl", "rotr", "popcnt", "clz", "ctz", "bswap",
          "byte", "find", "remaining",
          "u16be", "u16le", "u24be", "u24le", "u32be", "u32le", "u64be", "u64le",
          "i16be", "i16le", "i32be", "i32le",
        ].includes(p) && !(expr.callee.object.kind === "prop" && (expr.callee.object.prop === "push" || expr.callee.object.prop === "write"))) return "int";
        if (p === "eat" || p === "eof") return "bool";
        if (p === "type") return "str";
        if (expr.callee.object.kind === "prop") {
          const ns = expr.callee.object.prop;
          if (ns === "utf8" && (p === "at" || p === "len")) return "int";
          if ((ns === "wrap" || ns === "clamp") && ["add", "sub", "mul"].includes(p)) return "int";
          if (ns === "and" && p === "not") return "int";
          if (ns === "shr" && p === "u") return "int";
          if (ns === "is" && ["empty", "blank", "int", "ascii"].includes(p)) return "bool";
          if (ns === "eq" && p === "nocase") return "bool";
          if ((ns === "has" || ns === "starts" || ns === "ends") && p === "any") return "bool";
          if (ns === "has" && p === "bit") return "bool";
          if (ns === "find" && p === "last") return "int";
          if (ns === "next" && p === "byte") return "int";
          if (ns === "peek" && p === "byte") return "int";
          if (ns === "skip" && (p === "ws" || p === "until")) return "int";
          if (ns === "take" && p === "until") return "str";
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
          const param = fnDecl.params[i];
          const pType = normalizeType(param.typeName, ctx);
          if (pType !== "any" && !isAssignable(pType, argTypes[i])) {
            diagnostics.push({
              severity: "error",
              message: `Type error: argument '${param.name}' of '${fnDecl.name}' expects '${pType}', got '${argTypes[i]}'`,
              span: expr.span,
            });
          }
          if (param.mutable) {
            const arg = expr.args[i];
            if (arg.kind !== "ident") {
              diagnostics.push({
                severity: "error",
                message: `Type error: 'var' parameter '${param.name}' of '${fnDecl.name}' requires a local variable`,
                span: expr.span,
              });
            } else if (durableNames.has(arg.name)) {
              diagnostics.push({
                severity: "error",
                message: `Type error: cannot pass durable statechart variable '${arg.name}' to 'var' parameter '${param.name}' of '${fnDecl.name}'`,
                span: expr.span,
              });
            }
          }
        }
        return normalizeType(fnDecl.returnType, ctx);
      }
      return "any";
    }
    case "prop": {
      if (expr.object.kind === "ident" && enumMap.has(expr.object.name)) {
        const en = enumMap.get(expr.object.name)!;
        const found = en.variants.some((v) => v.name === expr.prop);
        if (!found) {
          const hint = closestName(expr.prop, en.variants.map((v) => v.name));
          diagnostics.push({
            severity: "error",
            message: `Enum '${en.name}' has no variant '${expr.prop}'${hint ? `. Did you mean '${hint}'?` : ""}`,
            span: expr.span,
          });
        }
        return "int";
      }
      const objT = inferExpr(expr.object, env, nomEnv, durableNames, ctx);
      if (expr.prop === "len" || expr.prop === "byteLen") return "int";
      const objNom = inferNominalExpr(expr.object, nomEnv, ctx);
      if (objNom && structMap.has(objNom)) {
        const st = structMap.get(objNom)!;
        const fld = st.fields.find((f) => f.name === expr.prop);
        if (fld) return normalizeType(fld.typeName, ctx);
        if (!BUILTIN_RECORD_PROPS.has(expr.prop)) {
          const hint = closestName(expr.prop, st.fields.map((f) => f.name));
          diagnostics.push({
            severity: "error",
            message: `Struct '${st.name}' has no field '${expr.prop}'${hint ? `. Did you mean '${hint}'?` : ""}`,
            span: expr.span,
          });
        }
      }
      void objT;
      return "any";
    }
    case "ternary": {
      inferExpr(expr.cond, env, nomEnv, durableNames, ctx);
      const t1 = inferExpr(expr.thenExpr, env, nomEnv, durableNames, ctx);
      const t2 = inferExpr(expr.elseExpr, env, nomEnv, durableNames, ctx);
      return t1 === t2 ? t1 : "any";
    }
    case "transact":
    case "try_block":
      checkStmts(expr.body, new Map(env), new Map(nomEnv), durableNames, ctx);
      return "record";
    case "with_ctx":
    case "within":
      return checkStmts(expr.body, new Map(env), new Map(nomEnv), durableNames, ctx);
    case "try":
      inferExpr(expr.expr, env, nomEnv, durableNames, ctx);
      return "record";
    case "try_propagate":
      return inferExpr(expr.expr, env, nomEnv, durableNames, ctx);
    case "pipe": {
      inferExpr(expr.left, env, nomEnv, durableNames, ctx);
      if (expr.stage.kind === "verb") {
        if (
          expr.stage.name === "len" ||
          expr.stage.name === "count" ||
          ["and", "or", "xor", "not", "and.not", "band", "bor", "bxor", "bnot", "shl", "shr", "shr.u", "rotl", "rotr", "popcnt", "clz", "ctz", "bswap",
            "wrap.add", "wrap.sub", "wrap.mul", "clamp.add", "clamp.sub"].includes(expr.stage.name)
        ) return "int";
        if (expr.stage.name === "sum") return "num";
        if (expr.stage.name === "any" || expr.stage.name === "all") return "bool";
        if (expr.stage.name === "crlf") return "str";
        if (expr.stage.name === "par" || expr.stage.name === "parallel") return "list";
      }
      return "any";
    }
    case "concurrent_expr": {
      for (const br of expr.branches) inferExpr(br.expr, env, nomEnv, durableNames, ctx);
      return "record";
    }
    case "inline_wasm":
      return "any";
    case "match": {
      if (getTargetMatchKind(expr.subject)) {
        let armType: TypeTag | null = null;
        for (const arm of expr.arms) {
          const t = checkStmts(arm.body, new Map(env), new Map(nomEnv), durableNames, ctx);
          if (t !== "any") armType = armType === null ? t : armType === t ? armType : "any";
        }
        return armType ?? "any";
      }
      inferExpr(expr.subject, env, nomEnv, durableNames, ctx);
      const subjNom = inferNominalExpr(expr.subject, nomEnv, ctx);
      let matchedEnumName: string | undefined = subjNom && enumMap.has(subjNom) ? subjNom : undefined;
      const coveredVariants = new Set<string>();
      let hasCatchAll = false;

      const checkPat = (pat: MatchPattern, armEnv: Map<string, TypeTag>, armNom: Map<string, string>, topLevel: boolean) => {
        if (pat.kind === "wildcard") {
          if (topLevel) hasCatchAll = true;
        } else if (pat.kind === "binding") {
          armEnv.set(pat.name, "any");
          armNom.delete(pat.name);
          if (topLevel) hasCatchAll = true;
        } else if (pat.kind === "enum_variant") {
          const en = enumMap.get(pat.enumName);
          if (!en) {
            diagnostics.push({ severity: "error", message: `Unknown enum '${pat.enumName}' in match pattern`, span: expr.span });
          } else {
            if (!matchedEnumName) matchedEnumName = pat.enumName;
            const found = en.variants.some((v) => v.name === pat.variant);
            if (!found) {
              const hint = closestName(pat.variant, en.variants.map((v) => v.name));
              diagnostics.push({
                severity: "error",
                message: `Enum '${en.name}' has no variant '${pat.variant}'${hint ? `. Did you mean '${hint}'?` : ""}`,
                span: expr.span,
              });
            } else if (topLevel && pat.enumName === matchedEnumName) {
              coveredVariants.add(pat.variant);
            }
          }
        } else if (pat.kind === "record") {
          let stDecl: StructDecl | undefined;
          if (pat.structName) {
            stDecl = structMap.get(pat.structName);
            if (!stDecl) {
              const hint = closestName(pat.structName, structMap.keys());
              diagnostics.push({
                severity: "error",
                message: `Unknown struct '${pat.structName}' in match pattern${hint ? `. Did you mean '${hint}'?` : ""}`,
                span: expr.span,
              });
            }
          }
          for (const f of pat.fields) {
            if (stDecl) {
              const fld = stDecl.fields.find((fd) => fd.name === f.key);
              if (!fld) {
                const hint = closestName(f.key, stDecl.fields.map((fd) => fd.name));
                diagnostics.push({
                  severity: "error",
                  message: `Struct '${stDecl.name}' has no field '${f.key}'${hint ? `. Did you mean '${hint}'?` : ""}`,
                  span: expr.span,
                });
              } else if (f.pattern.kind === "binding") {
                armEnv.set(f.pattern.name, normalizeType(fld.typeName, ctx));
                const fNom = extractNominalName(fld.typeName, ctx);
                if (fNom) armNom.set(f.pattern.name, fNom);
                else armNom.delete(f.pattern.name);
                continue;
              }
            }
            checkPat(f.pattern, armEnv, armNom, false);
          }
        } else if (pat.kind === "list") {
          for (const it of pat.items) checkPat(it, armEnv, armNom, false);
          if (pat.rest && pat.rest !== "_") { armEnv.set(pat.rest, "list"); armNom.delete(pat.rest); }
        } else if (pat.kind === "or") {
          for (const p of pat.patterns) checkPat(p, armEnv, armNom, topLevel);
        }
      };

      let armType: TypeTag | null = null;
      for (const arm of expr.arms) {
        const armEnv = new Map(env);
        const armNom = new Map(nomEnv);
        checkPat(arm.pattern, armEnv, armNom, !arm.guard);
        if (arm.guard) inferExpr(arm.guard, armEnv, armNom, durableNames, ctx);
        const t = checkStmts(arm.body, armEnv, armNom, durableNames, ctx);
        armType = armType === null ? t : armType === t ? armType : "any";
      }

      if (matchedEnumName && !hasCatchAll) {
        const en = enumMap.get(matchedEnumName)!;
        const missing = en.variants.filter((v) => !coveredVariants.has(v.name)).map((v) => `${en.name}.${v.name}`);
        if (missing.length > 0) {
          diagnostics.push({
            severity: "error",
            message: `Non-exhaustive match on enum '${en.name}': missing ${missing.join(", ")}`,
            span: expr.span,
          });
        }
      }
      return armType ?? "any";
    }
    default:
      return "any";
  }
}
