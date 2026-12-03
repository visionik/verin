/**
 * Compile-time monomorphizer for Verin bracket-free generics `[T]` with optional const size params
 * (Issue #32, Law #5: zero angle brackets `<T>`).
 *
 * Runs right before Light-OOP lowering so concrete monomorphized structs (`RingBuf__f32`),
 * embedded children (`TimedBuf__f32(RingBuf__f32)`), fixed-size arrays (`Matrix__f32__4__4`),
 * generic payload enums (`Option__int`), and generic functions (`firstOr__int`) flow into
 * Safe WASM, Fast i64 WASM, LLVM Native, Auto-SoA, CoW durability, and Lean 4 / TLA+ / Z3
 * with zero runtime overhead, zero boxing, and zero vtables.
 */
import type {
  EnumDecl,
  Expr,
  FnDecl,
  GenericParam,
  MatchPattern,
  Param,
  Program,
  Span,
  StateDecl,
  Stmt,
  StructDecl,
} from "./ast.ts";

export interface GenericDiagnostic {
  severity: "error" | "warning";
  message: string;
  span?: Span;
}

function cloneNode<T>(v: T): T {
  if (v === null || typeof v !== "object") return v;
  if (Array.isArray(v)) return v.map((x) => cloneNode(x)) as unknown as T;
  const out: Record<string, unknown> = {};
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    out[k] = cloneNode(val);
  }
  return out as T;
}

/** Splits top-level comma-separated arguments inside `[...]`, respecting nested `[...]`. */
export function splitGenericArgs(inner: string): string[] {
  const args: string[] = [];
  let cur = "";
  let depth = 0;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!;
    if (ch === "[" || ch === "(") depth++;
    else if (ch === "]" || ch === ")") depth--;
    else if (ch === "," && depth === 0) {
      if (cur.trim().length > 0) args.push(cur.trim());
      cur = "";
      continue;
    }
    cur += ch;
  }
  if (cur.trim().length > 0) args.push(cur.trim());
  return args;
}

/** Parses a type string like `soa Matrix[f32, 4, 4][]?` into prefix, base, bracketInner, trailingSuffix. */
function parseTypeApp(raw: string): {
  prefix: string;
  base: string;
  bracketInner?: string;
  suffix: string;
} {
  let s = raw.trim();
  let prefix = "";
  if (s.startsWith("soa ")) {
    prefix = "soa ";
    s = s.slice(4).trim();
  } else if (s.startsWith("aos ")) {
    prefix = "aos ";
    s = s.slice(4).trim();
  }
  let suffix = "";
  if (s.endsWith("?")) {
    suffix = "?" + suffix;
    s = s.slice(0, -1).trim();
  }
  while (s.endsWith("[]")) {
    suffix = "[]" + suffix;
    s = s.slice(0, -2).trim();
  }
  const openIdx = s.indexOf("[");
  if (openIdx > 0 && s.endsWith("]")) {
    // Make sure openIdx matches the final `]`
    let depth = 0;
    let matchesEnd = false;
    for (let i = openIdx; i < s.length; i++) {
      if (s[i] === "[") depth++;
      else if (s[i] === "]") {
        depth--;
        if (depth === 0) {
          matchesEnd = i === s.length - 1;
          break;
        }
      }
    }
    if (matchesEnd) {
      return {
        prefix,
        base: s.slice(0, openIdx).trim(),
        bracketInner: s.slice(openIdx + 1, -1).trim(),
        suffix,
      };
    }
  }
  return { prefix, base: s, suffix };
}

function mangleArgSegment(arg: string): string {
  return arg
    .trim()
    .replace(/\s+/g, "")
    .replace(/\[\]/g, "_arr")
    .replace(/\[/g, "__")
    .replace(/\]/g, "")
    .replace(/,/g, "__")
    .replace(/\?/g, "_opt")
    .replace(/\./g, "_")
    .replace(/[^A-Za-z0-9_]/g, "_");
}

function mangleInstName(base: string, args: string[]): string {
  return `${base}__${args.map(mangleArgSegment).join("__")}`;
}

/** Evaluates a simple compile-time integer expression like `rows * cols`, `4 * 4`, `N + 1`. */
function evalConstIntExpr(exprStr: string, constEnv: Map<string, number>): number | null {
  let s = exprStr.trim();
  // Substitute const param names
  for (const [k, v] of constEnv) {
    s = s.replace(new RegExp(`\\b${k}\\b`, "g"), String(v));
  }
  if (!/^[0-9+\-*/%()\s]+$/.test(s)) return null;
  // Recursive-descent safe integer expression evaluator (zero eval/Function)
  let pos = 0;
  const skipWs = () => {
    while (pos < s.length && /\s/.test(s[pos]!)) pos++;
  };
  const parseAdd = (): number | null => {
    let left = parseMul();
    if (left === null) return null;
    while (true) {
      skipWs();
      const ch = s[pos];
      if (ch === "+" || ch === "-") {
        pos++;
        const right = parseMul();
        if (right === null) return null;
        left = ch === "+" ? left + right : left - right;
      } else {
        break;
      }
    }
    return left;
  };
  const parseMul = (): number | null => {
    let left = parseAtom();
    if (left === null) return null;
    while (true) {
      skipWs();
      const ch = s[pos];
      if (ch === "*" || ch === "/" || ch === "%") {
        pos++;
        const right = parseAtom();
        if (right === null) return null;
        if ((ch === "/" || ch === "%") && right === 0) return null;
        left = ch === "*" ? left * right : ch === "/" ? Math.trunc(left / right) : left % right;
      } else {
        break;
      }
    }
    return left;
  };
  const parseAtom = (): number | null => {
    skipWs();
    if (s[pos] === "-") {
      pos++;
      const v = parseAtom();
      return v === null ? null : -v;
    }
    if (s[pos] === "(") {
      pos++;
      const v = parseAdd();
      skipWs();
      if (v === null || s[pos] !== ")") return null;
      pos++;
      return v;
    }
    const start = pos;
    while (pos < s.length && /[0-9]/.test(s[pos]!)) pos++;
    if (pos === start) return null;
    return Number(s.slice(start, pos));
  };
  const res = parseAdd();
  skipWs();
  return pos === s.length ? res : null;
}

const SCALAR_TYPED_ARRAY_ELEMS = new Set([
  "i8", "u8", "i16", "u16", "i32", "u32", "i64", "u64", "f32", "f64", "bool", "int", "float",
]);

export function monomorphizeGenerics(prog: Program, diagnostics: GenericDiagnostic[]): Program {
  const genericStructs = new Map<string, StructDecl>();
  const genericEnums = new Map<string, EnumDecl>();
  const genericFns = new Map<string, FnDecl>();

  for (const st of prog.structs ?? []) {
    if (st.typeParams && st.typeParams.length > 0) genericStructs.set(st.name, st);
  }
  for (const en of prog.enums ?? []) {
    if (en.typeParams && en.typeParams.length > 0) genericEnums.set(en.name, en);
  }
  for (const fn of prog.fns) {
    if (fn.typeParams && fn.typeParams.length > 0) genericFns.set(fn.name, fn);
  }

  if (genericStructs.size === 0 && genericEnums.size === 0 && genericFns.size === 0) {
    return prog;
  }

  // Track concrete structs/enums/fns created via monomorphization
  const concreteStructs = new Map<string, StructDecl>();
  const concreteEnums = new Map<string, EnumDecl>();
  const concreteFns = new Map<string, FnDecl>();
  // Reverse lookup: concrete mangled name -> { base, args } for inferring generic fn params like `RingBuf[T]`
  const instOrigins = new Map<string, { base: string; args: string[] }>();

  const existingConcreteStructNames = new Set(
    (prog.structs ?? []).filter((s) => !s.typeParams?.length).map((s) => s.name),
  );
  const existingConcreteEnumNames = new Set(
    (prog.enums ?? []).filter((e) => !e.typeParams?.length).map((e) => e.name),
  );
  const existingConcreteFns = new Map<string, FnDecl>(
    prog.fns.filter((f) => !f.typeParams?.length).map((f) => [f.name, f]),
  );

  // Build substitution map for a declaration's GenericParams and concrete arg strings
  const bindGenericParams = (
    declName: string,
    params: GenericParam[],
    rawArgs: string[],
    span: Span | undefined,
  ): { typeSubst: Map<string, string>; constSubst: Map<string, number>; normArgs: string[] } | null => {
    if (rawArgs.length !== params.length) {
      diagnostics.push({
        severity: "error",
        message: `Generic '${declName}' expects ${params.length} argument(s) [${params.map((p) => (p.constType ? `${p.name}: ${p.constType}` : p.name)).join(", ")}], got ${rawArgs.length}`,
        span,
      });
      return null;
    }
    const typeSubst = new Map<string, string>();
    const constSubst = new Map<string, number>();
    const normArgs: string[] = [];
    for (let i = 0; i < params.length; i++) {
      const gp = params[i]!;
      const arg = rawArgs[i]!.trim();
      if (gp.constType) {
        const val = evalConstIntExpr(arg, constSubst);
        if (val === null || !Number.isInteger(val)) {
          diagnostics.push({
            severity: "error",
            message: `Const generic parameter '${gp.name}: ${gp.constType}' of '${declName}' requires a compile-time integer, got '${arg}'`,
            span,
          });
          return null;
        }
        constSubst.set(gp.name, val);
        normArgs.push(String(val));
      } else {
        typeSubst.set(gp.name, arg);
        normArgs.push(arg);
      }
    }
    return { typeSubst, constSubst, normArgs };
  };

  let instDepth = 0;
  const MAX_INST_DEPTH = 64;

  // Substitutes type/const params in a type string and triggers recursive monomorphization
  const substituteAndResolveType = (
    rawType: string | undefined,
    typeSubst: Map<string, string>,
    constSubst: Map<string, number>,
    span?: Span,
  ): { resolvedType: string | undefined; fixedArraySize?: number; fixedArrayElem?: string } => {
    if (!rawType) return { resolvedType: rawType };
    const { prefix, base, bracketInner, suffix } = parseTypeApp(rawType);

    // 1. Direct type param match: `T`, `T[]`, `T[rows * cols]`
    const mappedBase = typeSubst.get(base) ?? base;

    if (bracketInner !== undefined) {
      // Check if `base` is a generic struct or enum template (e.g. `RingBuf[T]`, `Matrix[T, rows, cols]`, `Option[T]`)
      if (genericStructs.has(mappedBase) || genericEnums.has(mappedBase)) {
        const rawParts = splitGenericArgs(bracketInner);
        const resolvedParts = rawParts.map((part) => {
          const cv = evalConstIntExpr(part, constSubst);
          if (cv !== null) return String(cv);
          return substituteAndResolveType(part, typeSubst, constSubst, span).resolvedType ?? part;
        });
        const concreteName = genericStructs.has(mappedBase)
          ? instantiateStruct(mappedBase, resolvedParts, span)
          : instantiateEnum(mappedBase, resolvedParts, span);
        return { resolvedType: `${prefix}${concreteName}${suffix}` };
      }

      // Otherwise check fixed-size array syntax: `T[rows * cols]` or `f32[16]`
      const arrSize = evalConstIntExpr(bracketInner, constSubst);
      if (arrSize !== null) {
        if (arrSize < 0) {
          diagnostics.push({
            severity: "error",
            message: `Fixed-size array type '${rawType}' evaluated to negative size ${arrSize}`,
            span,
          });
        }
        return {
          resolvedType: `${prefix}${mappedBase}[]${suffix}`,
          fixedArraySize: Math.max(0, arrSize),
          fixedArrayElem: mappedBase,
        };
      }
    }

    // If `mappedBase` itself has generic args (e.g. T was substituted with `Option[int]`)
    if (mappedBase.includes("[") && mappedBase !== rawType) {
      const rec = substituteAndResolveType(mappedBase, new Map(), constSubst, span);
      return { resolvedType: `${prefix}${rec.resolvedType}${suffix}` };
    }

    return { resolvedType: `${prefix}${mappedBase}${suffix}` };
  };

  // Resolves a concrete type reference string like `RingBuf[f32]` at top level (empty subst)
  const resolveTypeRef = (rawType: string | undefined, span?: Span): string | undefined =>
    substituteAndResolveType(rawType, new Map(), new Map(), span).resolvedType;

  // Instantiate a generic struct template
  const instantiateStruct = (baseName: string, args: string[], span?: Span): string => {
    const tmpl = genericStructs.get(baseName);
    if (!tmpl || !tmpl.typeParams) return baseName;
    const bound = bindGenericParams(baseName, tmpl.typeParams, args, span);
    if (!bound) return baseName;
    const { typeSubst, constSubst, normArgs } = bound;
    const mangled = mangleInstName(baseName, normArgs);
    if (concreteStructs.has(mangled)) return mangled;

    if (instDepth >= MAX_INST_DEPTH) {
      diagnostics.push({
        severity: "error",
        message: `Generic instantiation depth exceeded (${MAX_INST_DEPTH}) while instantiating '${baseName}[${normArgs.join(", ")}]'`,
        span,
      });
      return mangled;
    }

    instDepth++;
    instOrigins.set(mangled, { base: baseName, args: normArgs });
    // Reserve placeholder first to handle self-referential generic types
    const cloned = cloneNode(tmpl);
    cloned.name = mangled;
    cloned.typeParams = undefined;
    concreteStructs.set(mangled, cloned);

    try {
      if (cloned.parent) {
        cloned.parent = substituteAndResolveType(cloned.parent, typeSubst, constSubst, cloned.span).resolvedType;
      }
      cloned.fields = cloned.fields.map((f) => {
        const res = substituteAndResolveType(f.typeName, typeSubst, constSubst, f.span);
        let defaultExpr = f.defaultExpr
          ? substExpr(f.defaultExpr, typeSubst, constSubst, new Map())
          : undefined;
        // Fixed-size array field `cells: T[rows * cols]` gets automatic zero-init typed array default!
        if (!defaultExpr && res.fixedArraySize !== undefined && res.fixedArrayElem) {
          defaultExpr = makeSizedArrayExpr(res.fixedArrayElem, { kind: "int", value: res.fixedArraySize, span: f.span }, f.span);
        }
        return {
          ...f,
          typeName: res.resolvedType ?? f.typeName,
          defaultExpr,
        };
      });
      if (cloned.invariants) {
        cloned.invariants = cloned.invariants.map((inv) => substExpr(inv, typeSubst, constSubst, new Map()));
      }
      if (cloned.methods) {
        cloned.methods = cloned.methods.map((m) => {
          const methodEnv = new Map<string, string>();
          const params = m.params.map((p) => {
            const pt = p.name === "self" && !p.typeName
              ? mangled
              : substituteAndResolveType(p.typeName, typeSubst, constSubst, p.span).resolvedType;
            if (pt) methodEnv.set(p.name, pt);
            return {
              ...p,
              typeName: pt,
              defaultExpr: p.defaultExpr ? substExpr(p.defaultExpr, typeSubst, constSubst, methodEnv) : undefined,
            };
          });
          const returnType = substituteAndResolveType(m.returnType, typeSubst, constSubst, m.span).resolvedType;
          const body = substStmts(m.body, typeSubst, constSubst, methodEnv);
          return { ...m, typeParams: undefined, params, returnType, body };
        });
      }
    } finally {
      instDepth--;
    }
    return mangled;
  };

  // Instantiate a generic enum template (plain or payload-bearing!)
  const instantiateEnum = (baseName: string, args: string[], span?: Span): string => {
    const tmpl = genericEnums.get(baseName);
    if (!tmpl || !tmpl.typeParams) return baseName;
    const bound = bindGenericParams(baseName, tmpl.typeParams, args, span);
    if (!bound) return baseName;
    const { typeSubst, constSubst, normArgs } = bound;
    const mangled = mangleInstName(baseName, normArgs);
    if (concreteEnums.has(mangled)) return mangled;

    if (instDepth >= MAX_INST_DEPTH) {
      diagnostics.push({
        severity: "error",
        message: `Generic instantiation depth exceeded (${MAX_INST_DEPTH}) while instantiating '${baseName}[${normArgs.join(", ")}]'`,
        span,
      });
      return mangled;
    }

    instDepth++;
    instOrigins.set(mangled, { base: baseName, args: normArgs });
    const cloned = cloneNode(tmpl);
    cloned.name = mangled;
    cloned.typeParams = undefined;
    concreteEnums.set(mangled, cloned);
    try {
      cloned.variants = cloned.variants.map((v) =>
        v.fields
          ? {
              ...v,
              fields: v.fields.map((f) => ({
                ...f,
                typeName: substituteAndResolveType(f.typeName, typeSubst, constSubst, f.span ?? cloned.span).resolvedType ?? f.typeName,
              })),
            }
          : v,
      );
    } finally {
      instDepth--;
    }
    return mangled;
  };

  // Instantiate a generic function template
  const instantiateFn = (baseName: string, args: string[], span?: Span): string => {
    const tmpl = genericFns.get(baseName);
    if (!tmpl || !tmpl.typeParams) return baseName;
    const bound = bindGenericParams(baseName, tmpl.typeParams, args, span);
    if (!bound) return baseName;
    const { typeSubst, constSubst, normArgs } = bound;
    const mangled = mangleInstName(baseName, normArgs);
    if (concreteFns.has(mangled)) return mangled;

    if (instDepth >= MAX_INST_DEPTH) {
      diagnostics.push({
        severity: "error",
        message: `Generic instantiation depth exceeded (${MAX_INST_DEPTH}) while instantiating '${baseName}[${normArgs.join(", ")}]'`,
        span,
      });
      return mangled;
    }

    instDepth++;
    const cloned = cloneNode(tmpl);
    cloned.name = mangled;
    cloned.typeParams = undefined;
    concreteFns.set(mangled, cloned);
    try {
      const fnEnv = new Map<string, string>();
      cloned.params = cloned.params.map((p) => {
        const pt = substituteAndResolveType(p.typeName, typeSubst, constSubst, p.span).resolvedType;
        if (pt) fnEnv.set(p.name, pt);
        return {
          ...p,
          typeName: pt,
          defaultExpr: p.defaultExpr ? substExpr(p.defaultExpr, typeSubst, constSubst, fnEnv) : undefined,
        };
      });
      cloned.returnType = substituteAndResolveType(cloned.returnType, typeSubst, constSubst, cloned.span).resolvedType;
      cloned.body = substStmts(cloned.body, typeSubst, constSubst, fnEnv);
    } finally {
      instDepth--;
    }
    return mangled;
  };

  const makeSizedArrayExpr = (elemType: string, sizeExpr: Expr | undefined, span: Span, fillExpr?: Expr, capExpr?: Expr): Expr => {
    if (SCALAR_TYPED_ARRAY_ELEMS.has(elemType) || existingConcreteStructNames.has(elemType) || concreteStructs.has(elemType)) {
      return { kind: "typed_array", elemType, sizeExpr, fillExpr, capExpr, span };
    }
    // For non-scalar/non-struct generic element types (e.g. `str`), create an empty list or sized list
    return { kind: "list", items: [], span };
  };

  // Root type environment for inferring generic function call type arguments
  const rootTypeEnv = new Map<string, string>();
  for (const inp of prog.inputs) {
    if (inp.typeName) rootTypeEnv.set(inp.name, resolveTypeRef(inp.typeName, inp.span) ?? inp.typeName);
  }
  for (const v of prog.vars) {
    if (v.typeName) rootTypeEnv.set(v.name, resolveTypeRef(v.typeName, v.span) ?? v.typeName);
  }
  for (const c of prog.consts ?? []) {
    if (c.typeName) rootTypeEnv.set(c.name, resolveTypeRef(c.typeName, c.span) ?? c.typeName);
  }

  const inferExprType = (e: Expr, env: Map<string, string>): string | undefined => {
    switch (e.kind) {
      case "int":
        return "int";
      case "float":
        return "float";
      case "bool":
        return "bool";
      case "string":
      case "raw":
        return "str";
      case "bytes":
      case "bytes_lit":
        return "bytes";
      case "typed_array":
        return `${e.elemType}[]`;
      case "struct_lit":
        return e.structName;
      case "struct_with":
        return inferExprType(e.base, env);
      case "list": {
        if (e.items.length > 0) {
          const it = inferExprType(e.items[0]!, env);
          if (it) return `${it}[]`;
        }
        return "list";
      }
      case "ident":
        return env.get(e.name) ?? rootTypeEnv.get(e.name);
      case "prop": {
        if (e.object.kind === "ident" && (existingConcreteEnumNames.has(e.object.name) || concreteEnums.has(e.object.name))) {
          return e.object.name;
        }
        const objT = inferExprType(e.object, env);
        if (objT) {
          const st = concreteStructs.get(objT) ?? (prog.structs ?? []).find((s) => s.name === objT);
          const fld = st?.fields.find((f) => f.name === e.prop);
          if (fld) return fld.typeName;
        }
        return undefined;
      }
      case "call": {
        if (e.callee.kind === "ident") {
          const fn = concreteFns.get(e.callee.name) ?? existingConcreteFns.get(e.callee.name);
          if (fn?.returnType) return fn.returnType;
        } else if (e.callee.kind === "prop" && e.callee.object.kind === "ident") {
          const target = e.callee.object.name;
          if (concreteEnums.has(target) || existingConcreteEnumNames.has(target)) return target;
          const st = concreteStructs.get(target) ?? (prog.structs ?? []).find((s) => s.name === target);
          const m = st?.methods?.find((md) => md.name === e.callee.prop);
          if (m?.returnType) return m.returnType;
        }
        return undefined;
      }
      case "binary": {
        if (["==", "!=", "<", "<=", ">", ">=", "&&", "||"].includes(e.op)) return "bool";
        const lt = inferExprType(e.left, env);
        const rt = inferExprType(e.right, env);
        if (lt === "str" || rt === "str") return "str";
        if (lt === "float" || rt === "float" || lt === "f64" || rt === "f64") return "float";
        return lt ?? rt;
      }
      case "ternary":
        return inferExprType(e.thenExpr, env) ?? inferExprType(e.elseExpr, env);
      default:
        return undefined;
    }
  };

  // Unify parameter type pattern (e.g. `T[]`, `RingBuf[T]`, `T`) against an inferred concrete type (`int[]`, `RingBuf__f32`, `int`)
  const unifyTypePattern = (
    paramType: string,
    actualType: string,
    gpSet: Set<string>,
    inferred: Map<string, string>,
  ): void => {
    const p = parseTypeApp(paramType);
    const a = parseTypeApp(actualType);
    if (p.suffix === "[]" && a.suffix === "[]") {
      unifyTypePattern(paramType.slice(0, -2), actualType.slice(0, -2), gpSet, inferred);
      return;
    }
    if (p.suffix === "?" && a.suffix === "?") {
      unifyTypePattern(paramType.slice(0, -1), actualType.slice(0, -1), gpSet, inferred);
      return;
    }
    if (gpSet.has(p.base) && !p.bracketInner && !p.suffix) {
      if (!inferred.has(p.base)) inferred.set(p.base, actualType.trim());
      return;
    }
    if (p.bracketInner !== undefined) {
      const origin = instOrigins.get(a.base);
      if (origin && origin.base === p.base) {
        const pArgs = splitGenericArgs(p.bracketInner);
        for (let i = 0; i < Math.min(pArgs.length, origin.args.length); i++) {
          unifyTypePattern(pArgs[i]!, origin.args[i]!, gpSet, inferred);
        }
      }
    }
  };

  const substPattern = (
    p: MatchPattern,
    typeSubst: Map<string, string>,
    constSubst: Map<string, number>,
  ): MatchPattern => {
    switch (p.kind) {
      case "enum_variant": {
        const enName = p.enumName
          ? (substituteAndResolveType(p.enumName, typeSubst, constSubst, p.span).resolvedType ?? p.enumName)
          : p.enumName;
        return {
          ...p,
          enumName: enName,
          ...(p.args ? { args: p.args.map((a) => substPattern(a, typeSubst, constSubst)) } : {}),
        };
      }
      case "record":
        return {
          ...p,
          structName: p.structName
            ? substituteAndResolveType(p.structName, typeSubst, constSubst, p.span).resolvedType
            : p.structName,
          fields: p.fields.map((f) => ({ ...f, pattern: substPattern(f.pattern, typeSubst, constSubst) })),
        };
      case "list":
        return { ...p, items: p.items.map((it) => substPattern(it, typeSubst, constSubst)) };
      case "or":
        return { ...p, patterns: p.patterns.map((it) => substPattern(it, typeSubst, constSubst)) };
      default:
        return p;
    }
  };

  const substExpr = (
    e: Expr,
    typeSubst: Map<string, string>,
    constSubst: Map<string, number>,
    env: Map<string, string>,
  ): Expr => {
    switch (e.kind) {
      case "ident": {
        if (constSubst.has(e.name)) {
          return { kind: "int", value: constSubst.get(e.name)!, span: e.span };
        }
        if (e.name.includes("[")) {
          const res = substituteAndResolveType(e.name, typeSubst, constSubst, e.span).resolvedType;
          if (res && res !== e.name) return { ...e, name: res };
        }
        return e;
      }
      case "struct_lit": {
        const resName = substituteAndResolveType(e.structName, typeSubst, constSubst, e.span).resolvedType ?? e.structName;
        return {
          ...e,
          structName: resName,
          entries: e.entries.map((en) => ({ ...en, value: substExpr(en.value, typeSubst, constSubst, env) })),
        };
      }
      case "struct_with":
        return {
          ...e,
          base: substExpr(e.base, typeSubst, constSubst, env),
          entries: e.entries.map((en) => ({ ...en, value: substExpr(en.value, typeSubst, constSubst, env) })),
        };
      case "typed_array": {
        const elemRes = substituteAndResolveType(e.elemType, typeSubst, constSubst, e.span).resolvedType ?? e.elemType;
        const sizeExpr = e.sizeExpr ? substExpr(e.sizeExpr, typeSubst, constSubst, env) : undefined;
        const fillExpr = e.fillExpr ? substExpr(e.fillExpr, typeSubst, constSubst, env) : undefined;
        const capExpr = e.capExpr ? substExpr(e.capExpr, typeSubst, constSubst, env) : undefined;
        if (typeSubst.has(e.elemType)) {
          return makeSizedArrayExpr(elemRes, sizeExpr, e.span, fillExpr, capExpr);
        }
        return { ...e, elemType: elemRes, sizeExpr, fillExpr, capExpr };
      }
      case "prop": {
        const newObj = substExpr(e.object, typeSubst, constSubst, env);
        // Unit-qualified generic type like `ds.RingBuf[f32]`
        if (e.prop.includes("[") && newObj.kind === "ident") {
          const combined = `${newObj.name}.${e.prop}`;
          const res = substituteAndResolveType(combined, typeSubst, constSubst, e.span).resolvedType;
          if (res && res !== combined) {
            return { kind: "ident", name: res, span: e.span };
          }
        }
        return { ...e, object: newObj };
      }
      case "index":
        return {
          ...e,
          object: substExpr(e.object, typeSubst, constSubst, env),
          index: substExpr(e.index, typeSubst, constSubst, env),
        };
      case "call": {
        const newCallee = substExpr(e.callee, typeSubst, constSubst, env);
        const newArgs = e.args.map((a) => substExpr(a, typeSubst, constSubst, env));
        const newNamed = e.namedArgs.map((na) => ({
          ...na,
          value: substExpr(na.value, typeSubst, constSubst, env),
        }));

        // Check if calling a generic fn (`firstOr[f32](...)` or type-inferred `firstOr([1, 2], 0)`)
        if (newCallee.kind === "ident" && genericFns.has(newCallee.name)) {
          const gfn = genericFns.get(newCallee.name)!;
          let resolvedTypeArgs: string[] | null = null;
          if (e.typeArgs && e.typeArgs.length > 0) {
            resolvedTypeArgs = e.typeArgs.map((ta) => {
              const cv = evalConstIntExpr(ta, constSubst);
              if (cv !== null) return String(cv);
              return substituteAndResolveType(ta, typeSubst, constSubst, e.span).resolvedType ?? ta;
            });
          } else {
            // Infer type arguments from call arguments!
            const gpSet = new Set(gfn.typeParams!.map((gp) => gp.name));
            const inferred = new Map<string, string>();
            for (let i = 0; i < Math.min(gfn.params.length, newArgs.length); i++) {
              const pt = gfn.params[i]!.typeName;
              const at = inferExprType(newArgs[i]!, env);
              if (pt && at) unifyTypePattern(pt, at, gpSet, inferred);
            }
            for (const na of newNamed) {
              const p = gfn.params.find((pm) => pm.name === na.name);
              const at = inferExprType(na.value, env);
              if (p?.typeName && at) unifyTypePattern(p.typeName, at, gpSet, inferred);
            }
            const missing = gfn.typeParams!.filter((gp) => !inferred.has(gp.name)).map((gp) => gp.name);
            if (missing.length > 0) {
              diagnostics.push({
                severity: "error",
                message: `Cannot infer generic type argument(s) [${missing.join(", ")}] for '${gfn.name}(...)' - pass explicit type args '${gfn.name}[...](...)'`,
                span: e.span,
              });
            } else {
              resolvedTypeArgs = gfn.typeParams!.map((gp) => inferred.get(gp.name)!);
            }
          }
          if (resolvedTypeArgs) {
            const mangled = instantiateFn(gfn.name, resolvedTypeArgs, e.span);
            return {
              kind: "call",
              callee: { kind: "ident", name: mangled, span: newCallee.span },
              args: newArgs,
              namedArgs: newNamed,
              span: e.span,
            };
          }
        }
        return { ...e, typeArgs: undefined, callee: newCallee, args: newArgs, namedArgs: newNamed };
      }
      case "string":
      case "shell":
        return {
          ...e,
          parts: e.parts.map((p) => (p.kind === "expr" ? { kind: "expr", expr: substExpr(p.expr, typeSubst, constSubst, env) } : p)),
        };
      case "list":
        return { ...e, items: e.items.map((it) => substExpr(it, typeSubst, constSubst, env)) };
      case "record":
        return { ...e, entries: e.entries.map((en) => ({ ...en, value: substExpr(en.value, typeSubst, constSubst, env) })) };
      case "spread":
      case "try":
      case "try_propagate":
      case "unary":
        return { ...e, expr: substExpr(e.expr, typeSubst, constSubst, env) };
      case "binary":
        return {
          ...e,
          left: substExpr(e.left, typeSubst, constSubst, env),
          right: substExpr(e.right, typeSubst, constSubst, env),
        };
      case "range":
        return {
          ...e,
          start: substExpr(e.start, typeSubst, constSubst, env),
          end: substExpr(e.end, typeSubst, constSubst, env),
        };
      case "quantifier":
        return {
          ...e,
          domain: substExpr(e.domain, typeSubst, constSubst, env),
          body: substExpr(e.body, typeSubst, constSubst, env),
        };
      case "ternary":
        return {
          ...e,
          cond: substExpr(e.cond, typeSubst, constSubst, env),
          thenExpr: substExpr(e.thenExpr, typeSubst, constSubst, env),
          elseExpr: substExpr(e.elseExpr, typeSubst, constSubst, env),
        };
      case "lambda":
        return { ...e, body: substExpr(e.body, typeSubst, constSubst, new Map(env)) };
      case "pipe":
        return {
          ...e,
          left: substExpr(e.left, typeSubst, constSubst, env),
          stage:
            e.stage.kind === "verb"
              ? {
                  ...e.stage,
                  args: e.stage.args.map((a) => substExpr(a, typeSubst, constSubst, env)),
                  namedArgs: e.stage.namedArgs.map((na) => ({ ...na, value: substExpr(na.value, typeSubst, constSubst, env) })),
                }
              : e.stage.kind === "lambda"
                ? { ...e.stage, body: substExpr(e.stage.body, typeSubst, constSubst, new Map(env)) }
                : {
                    ...e.stage,
                    parts: e.stage.parts.map((p) => (p.kind === "expr" ? { kind: "expr", expr: substExpr(p.expr, typeSubst, constSubst, env) } : p)),
                  },
        };
      case "match":
        return {
          ...e,
          subject: substExpr(e.subject, typeSubst, constSubst, env),
          arms: e.arms.map((arm) => ({
            ...arm,
            pattern: substPattern(arm.pattern, typeSubst, constSubst),
            guard: arm.guard ? substExpr(arm.guard, typeSubst, constSubst, env) : undefined,
            body: substStmts(arm.body, typeSubst, constSubst, new Map(env)),
          })),
        };
      case "cd":
        return { ...e, dir: substExpr(e.dir, typeSubst, constSubst, env), body: substStmts(e.body, typeSubst, constSubst, new Map(env)) };
      case "transact":
      case "try_block":
      case "with_ctx":
        return { ...e, body: substStmts(e.body, typeSubst, constSubst, new Map(env)) };
      case "within":
        return {
          ...e,
          budget: e.budget.map((b) => ({ ...b, value: substExpr(b.value, typeSubst, constSubst, env) })),
          body: substStmts(e.body, typeSubst, constSubst, new Map(env)),
        };
      case "concurrent_expr":
        return {
          ...e,
          branches: e.branches.map((br) => ({ ...br, expr: substExpr(br.expr, typeSubst, constSubst, new Map(env)) })),
        };
      default:
        return e;
    }
  };

  const substStmts = (
    stmts: Stmt[],
    typeSubst: Map<string, string>,
    constSubst: Map<string, number>,
    env: Map<string, string>,
  ): Stmt[] => {
    const out: Stmt[] = [];
    for (const s of stmts) {
      switch (s.kind) {
        case "assign": {
          const tn = substituteAndResolveType(s.typeName, typeSubst, constSubst, s.span).resolvedType;
          const val = substExpr(s.value, typeSubst, constSubst, env);
          const inferred = tn ?? inferExprType(val, env);
          if (inferred) env.set(s.name, inferred);
          out.push({ ...s, typeName: tn, value: val });
          break;
        }
        case "index_assign":
          out.push({
            ...s,
            target: substExpr(s.target, typeSubst, constSubst, env),
            index: substExpr(s.index, typeSubst, constSubst, env),
            value: substExpr(s.value, typeSubst, constSubst, env),
          });
          break;
        case "var": {
          const tn = substituteAndResolveType(s.decl.typeName, typeSubst, constSubst, s.span).resolvedType;
          const init = substExpr(s.decl.init, typeSubst, constSubst, env);
          const inferred = tn ?? inferExprType(init, env);
          if (inferred) env.set(s.decl.name, inferred);
          out.push({ ...s, decl: { ...s.decl, typeName: tn, init } });
          break;
        }
        case "if":
          out.push({
            ...s,
            cond: substExpr(s.cond, typeSubst, constSubst, env),
            thenBranch: substStmts(s.thenBranch, typeSubst, constSubst, new Map(env)),
            elseBranch: substStmts(s.elseBranch, typeSubst, constSubst, new Map(env)),
          });
          break;
        case "for": {
          const it = substExpr(s.iterable, typeSubst, constSubst, env);
          const childEnv = new Map(env);
          childEnv.set(s.iterVar, "int");
          out.push({ ...s, iterable: it, body: substStmts(s.body, typeSubst, constSubst, childEnv) });
          break;
        }
        case "with_scope":
          out.push({
            ...s,
            target: substExpr(s.target, typeSubst, constSubst, env),
            body: substStmts(s.body, typeSubst, constSubst, new Map(env)),
          });
          break;
        case "return":
          out.push({ ...s, value: s.value ? substExpr(s.value, typeSubst, constSubst, env) : undefined });
          break;
        case "transition":
          out.push({ ...s, target: { ...s.target, args: s.target.args.map((a) => substExpr(a, typeSubst, constSubst, env)) } });
          break;
        case "emit":
        case "raise":
          out.push({ ...s, args: s.args.map((a) => substExpr(a, typeSubst, constSubst, env)) });
          break;
        case "assert":
          out.push({
            ...s,
            cond: substExpr(s.cond, typeSubst, constSubst, env),
            message: s.message ? substExpr(s.message, typeSubst, constSubst, env) : undefined,
          });
          break;
        case "defer":
          out.push({ ...s, body: substStmts(s.body, typeSubst, constSubst, new Map(env)) });
          break;
        case "rollback":
          out.push({ ...s, reason: s.reason ? substExpr(s.reason, typeSubst, constSubst, env) : undefined });
          break;
        case "expr":
          out.push({ ...s, expr: substExpr(s.expr, typeSubst, constSubst, env) });
          break;
        default:
          out.push(s);
          break;
      }
    }
    return out;
  };

  const substState = (st: StateDecl): StateDecl => {
    const emptyT = new Map<string, string>();
    const emptyC = new Map<string, number>();
    const env = new Map<string, string>(rootTypeEnv);
    const params = st.params.map((p) => {
      const tn = resolveTypeRef(p.typeName, p.span);
      if (tn) env.set(p.name, tn);
      return { ...p, typeName: tn, defaultExpr: p.defaultExpr ? substExpr(p.defaultExpr, emptyT, emptyC, env) : undefined };
    });
    const vars = st.vars.map((v) => {
      const tn = resolveTypeRef(v.typeName, v.span);
      const init = substExpr(v.init, emptyT, emptyC, env);
      const inf = tn ?? inferExprType(init, env);
      if (inf) env.set(v.name, inf);
      return { ...v, typeName: tn, init };
    });
    return {
      ...st,
      params,
      vars,
      invariants: st.invariants?.map((inv) => substExpr(inv, emptyT, emptyC, env)),
      entry: substStmts(st.entry, emptyT, emptyC, new Map(env)),
      exit: substStmts(st.exit, emptyT, emptyC, new Map(env)),
      body: substStmts(st.body, emptyT, emptyC, new Map(env)),
      children: st.children?.map((c) => substState(c)),
      onHandlers: st.onHandlers.map((h) => ({
        ...h,
        paramTypes: h.paramTypes?.map((pt) => resolveTypeRef(pt, h.span)),
        guard: h.guard ? substExpr(h.guard, emptyT, emptyC, env) : undefined,
        action: substStmts(h.action, emptyT, emptyC, new Map(env)),
        target: h.target ? { ...h.target, args: h.target.args.map((a) => substExpr(a, emptyT, emptyC, env)) } : undefined,
      })),
      timers: st.timers.map((tm) => ({
        ...tm,
        guard: tm.guard ? substExpr(tm.guard, emptyT, emptyC, env) : undefined,
        action: substStmts(tm.action, emptyT, emptyC, new Map(env)),
        target: tm.target ? { ...tm.target, args: tm.target.args.map((a) => substExpr(a, emptyT, emptyC, env)) } : undefined,
      })),
      alwaysHandlers: st.alwaysHandlers?.map((al) => ({
        ...al,
        guard: al.guard ? substExpr(al.guard, emptyT, emptyC, env) : undefined,
        action: substStmts(al.action, emptyT, emptyC, new Map(env)),
        target: { ...al.target, args: al.target.args.map((a) => substExpr(a, emptyT, emptyC, env)) },
      })),
    };
  };

  const emptyT = new Map<string, string>();
  const emptyC = new Map<string, number>();

  // Rewrite all concrete (non-generic) declarations & top-level statements, triggering monomorphization!
  const concreteNonGenericStructs: StructDecl[] = (prog.structs ?? [])
    .filter((s) => !s.typeParams?.length)
    .map((s) => ({
      ...s,
      parent: s.parent ? resolveTypeRef(s.parent, s.span) : undefined,
      fields: s.fields.map((f) => {
        const res = substituteAndResolveType(f.typeName, emptyT, emptyC, f.span);
        let defaultExpr = f.defaultExpr ? substExpr(f.defaultExpr, emptyT, emptyC, new Map(rootTypeEnv)) : undefined;
        if (!defaultExpr && res.fixedArraySize !== undefined && res.fixedArrayElem) {
          defaultExpr = makeSizedArrayExpr(res.fixedArrayElem, { kind: "int", value: res.fixedArraySize, span: f.span }, f.span);
        }
        return { ...f, typeName: res.resolvedType ?? f.typeName, defaultExpr };
      }),
      invariants: s.invariants?.map((inv) => substExpr(inv, emptyT, emptyC, new Map(rootTypeEnv))),
      methods: s.methods?.map((m) => {
        const env = new Map(rootTypeEnv);
        const params = m.params.map((p) => {
          const pt = resolveTypeRef(p.typeName, p.span);
          if (pt) env.set(p.name, pt);
          return { ...p, typeName: pt, defaultExpr: p.defaultExpr ? substExpr(p.defaultExpr, emptyT, emptyC, env) : undefined };
        });
        return {
          ...m,
          params,
          returnType: resolveTypeRef(m.returnType, m.span),
          body: substStmts(m.body, emptyT, emptyC, env),
        };
      }),
    }));

  const concreteNonGenericEnums: EnumDecl[] = (prog.enums ?? [])
    .filter((e) => !e.typeParams?.length)
    .map((e) => ({
      ...e,
      variants: e.variants.map((v) =>
        v.fields
          ? { ...v, fields: v.fields.map((f) => ({ ...f, typeName: resolveTypeRef(f.typeName, f.span ?? e.span) ?? f.typeName })) }
          : v,
      ),
    }));

  const concreteNonGenericFns: FnDecl[] = prog.fns
    .filter((f) => !f.typeParams?.length)
    .map((fn) => {
      const env = new Map(rootTypeEnv);
      const params: Param[] = fn.params.map((p) => {
        const pt = resolveTypeRef(p.typeName, p.span);
        if (pt) env.set(p.name, pt);
        return { ...p, typeName: pt, defaultExpr: p.defaultExpr ? substExpr(p.defaultExpr, emptyT, emptyC, env) : undefined };
      });
      return {
        ...fn,
        params,
        returnType: resolveTypeRef(fn.returnType, fn.span),
        body: substStmts(fn.body, emptyT, emptyC, env),
      };
    });

  const topEnv = new Map(rootTypeEnv);
  const newInputs = prog.inputs.map((inp) => ({
    ...inp,
    typeName: resolveTypeRef(inp.typeName, inp.span),
    defaultExpr: inp.defaultExpr ? substExpr(inp.defaultExpr, emptyT, emptyC, topEnv) : undefined,
  }));
  const newVars = prog.vars.map((v) => {
    const tn = resolveTypeRef(v.typeName, v.span);
    const init = substExpr(v.init, emptyT, emptyC, topEnv);
    const inf = tn ?? inferExprType(init, topEnv);
    if (inf) {
      topEnv.set(v.name, inf);
      rootTypeEnv.set(v.name, inf);
    }
    return { ...v, typeName: tn, init };
  });
  const newConsts = (prog.consts ?? []).map((c) => ({
    ...c,
    typeName: resolveTypeRef(c.typeName, c.span),
    value: substExpr(c.value, emptyT, emptyC, topEnv),
  }));
  const newViews = prog.views.map((vw) => {
    const env = new Map(topEnv);
    const params = vw.params.map((p) => {
      const pt = resolveTypeRef(p.typeName, p.span);
      if (pt) env.set(p.name, pt);
      return { ...p, typeName: pt };
    });
    return {
      ...vw,
      params,
      typeName: resolveTypeRef(vw.typeName, vw.span),
      body: substStmts(vw.body, emptyT, emptyC, env),
    };
  });
  const newStates = prog.states.map((st) => substState(st));
  const newTopStmts = substStmts(prog.topStmts, emptyT, emptyC, topEnv);
  const newTests = prog.tests.map((t) => ({ ...t, body: substStmts(t.body, emptyT, emptyC, new Map(topEnv)) }));

  return {
    ...prog,
    consts: newConsts,
    enums: [...concreteNonGenericEnums, ...concreteEnums.values()],
    structs: [...concreteNonGenericStructs, ...concreteStructs.values()],
    fns: [...concreteNonGenericFns, ...concreteFns.values()],
    inputs: newInputs,
    vars: newVars,
    views: newViews,
    states: newStates,
    topStmts: newTopStmts,
    tests: newTests,
  };
}
