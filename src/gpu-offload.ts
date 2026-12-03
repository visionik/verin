import type { Expr, FnDecl, Param, Program, Span, StateDecl, Stmt, StructDecl } from "./ast.ts";

export interface GpuOffloadSummary {
  autoOffloadedKernels: Array<{
    name: string;
    inBatch: boolean;
    gpuThreshold: number;
    fused: boolean;
    fusedLoopCount: number;
    eliminatedIntermediates: string[];
  }>;
  autoSoaPromoted: string[];
}

export const DEFAULT_GPU_OFFLOAD_THRESHOLD = 100_000;

const GPU_OFFLOAD_MATH_FNS = new Set([
  "abs", "min", "max", "sqrt", "sin", "cos", "tan", "exp", "log", "pow",
  "floor", "ceil", "round", "fma", "clamp", "f32", "f64", "i32", "u32", "i64",
]);

const GPU_BITWISE_METHODS = new Set(["and", "or", "xor", "shl", "shr", "rotl", "rotr", "wrappingMul", "wrappingAdd"]);
const FLAT_SCALAR_TYPES = new Set(["f32", "f64", "float", "i32", "i64", "int", "u32", "u8", "bool"]);

function isFlatScalarStruct(sd: StructDecl): boolean {
  return sd.fields.length > 0 && sd.fields.every((f) => FLAT_SCALAR_TYPES.has(f.typeName.trim()));
}

function exprEqualSimple(a: Expr, b: Expr): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === "int" && b.kind === "int") return a.value === b.value;
  if (a.kind === "ident" && b.kind === "ident") return a.name === b.name;
  if (a.kind === "prop" && b.kind === "prop") return a.prop === b.prop && exprEqualSimple(a.object, b.object);
  if (a.kind === "binary" && b.kind === "binary") return a.op === b.op && exprEqualSimple(a.left, b.left) && exprEqualSimple(a.right, b.right);
  return false;
}

function collectExprIdents(e: Expr, out: Set<string>): void {
  switch (e.kind) {
    case "ident": out.add(e.name); return;
    case "binary": collectExprIdents(e.left, out); collectExprIdents(e.right, out); return;
    case "unary": collectExprIdents(e.expr, out); return;
    case "ternary": collectExprIdents(e.cond, out); collectExprIdents(e.thenExpr, out); collectExprIdents(e.elseExpr, out); return;
    case "prop": collectExprIdents(e.object, out); return;
    case "index":
      collectExprIdents(e.object, out);
      if (e.index.kind === "range") { collectExprIdents(e.index.start, out); collectExprIdents(e.index.end, out); }
      else collectExprIdents(e.index, out);
      return;
    case "call":
      if (e.callee.kind === "prop") collectExprIdents(e.callee.object, out);
      for (const a of e.args) collectExprIdents(a, out);
      for (const na of e.namedArgs) collectExprIdents(na.value, out);
      return;
    case "list":
    case "tuple":
      for (const it of e.items) collectExprIdents(it, out);
      return;
    case "record":
    case "struct_lit":
      for (const en of e.entries) collectExprIdents(en.value, out);
      return;
    case "struct_with":
      collectExprIdents(e.base, out);
      for (const en of e.entries) collectExprIdents(en.value, out);
      return;
    case "typed_array":
      if (e.sizeExpr) collectExprIdents(e.sizeExpr, out);
      if (e.fillExpr) collectExprIdents(e.fillExpr, out);
      return;
    default:
      return;
  }
}

function stmtsReferenceIdent(stmts: Stmt[], name: string): boolean {
  const s = new Set<string>();
  const walk = (list: Stmt[]) => {
    for (const st of list) {
      switch (st.kind) {
        case "assign":
          if (st.name === name) s.add(name);
          collectExprIdents(st.value, s);
          break;
        case "var":
          collectExprIdents(st.decl.init, s);
          break;
        case "index_assign":
          collectExprIdents(st.target, s);
          collectExprIdents(st.index, s);
          collectExprIdents(st.value, s);
          break;
        case "prop_assign":
          collectExprIdents((st as any).target, s);
          collectExprIdents((st as any).value, s);
          break;
        case "if":
          collectExprIdents(st.cond, s);
          walk(st.thenBranch);
          walk(st.elseBranch);
          break;
        case "for":
          collectExprIdents(st.iterable, s);
          walk(st.body);
          break;
        case "gpu_batch":
          if (st.vars.some((v) => v.name === name)) s.add(name);
          walk(st.body);
          break;
        case "return":
          if (st.value) collectExprIdents(st.value, s);
          break;
        case "expr":
          collectExprIdents(st.expr, s);
          break;
        case "emit":
          for (const a of st.args) collectExprIdents(a, s);
          break;
        case "transition":
          for (const a of st.target.args) collectExprIdents(a, s);
          break;
        default:
          break;
      }
    }
  };
  walk(stmts);
  return s.has(name);
}

function isGpuLegalParallelFor(
  stmt: Extract<Stmt, { kind: "for" }>,
  durableVars: Set<string>,
): boolean {
  if (!stmt.isParallel || stmt.iterable.kind !== "range" || stmt.iterable.inclusive) return false;
  if (stmt.iterable.start.kind !== "int" || stmt.iterable.start.value !== 0) return false;
  const checkE = (e: Expr): boolean => {
    switch (e.kind) {
      case "int":
      case "float":
      case "bool":
        return true;
      case "ident":
        return !durableVars.has(e.name);
      case "unary":
        return checkE(e.expr);
      case "binary":
        return checkE(e.left) && checkE(e.right);
      case "ternary":
        return checkE(e.cond) && checkE(e.thenExpr) && checkE(e.elseExpr);
      case "prop":
        return checkE(e.object);
      case "index":
        return checkE(e.object) && e.index.kind !== "range" && checkE(e.index);
      case "call": {
        if (e.callee.kind === "ident" && GPU_OFFLOAD_MATH_FNS.has(e.callee.name)) {
          return e.args.every(checkE);
        }
        if (e.callee.kind === "prop" && e.callee.object.kind === "ident" && e.callee.object.name === "math" && GPU_OFFLOAD_MATH_FNS.has(e.callee.prop)) {
          return e.args.every(checkE);
        }
        if (e.callee.kind === "prop" && GPU_BITWISE_METHODS.has(e.callee.prop)) {
          return checkE(e.callee.object) && e.args.every(checkE);
        }
        if (e.callee.kind === "prop" && e.callee.prop === "u" && e.callee.object.kind === "prop" && e.callee.object.prop === "shr") {
          return checkE(e.callee.object.object) && e.args.every(checkE);
        }
        return false;
      }
      default:
        return false;
    }
  };
  const checkS = (ss: Stmt[]): boolean => {
    for (const s of ss) {
      switch (s.kind) {
        case "assign":
          if (durableVars.has(s.name) || !checkE(s.value)) return false;
          break;
        case "index_assign":
          if (!checkE(s.target) || !checkE(s.index) || !checkE(s.value)) return false;
          break;
        case "prop_assign":
          if (!checkE((s as any).target) || !checkE((s as any).value)) return false;
          break;
        case "if":
          if (!checkE(s.cond) || !checkS(s.thenBranch) || !checkS(s.elseBranch)) return false;
          break;
        case "for":
          if (s.isParallel || s.iterable.kind !== "range") return false;
          if (!checkE(s.iterable.start) || !checkE(s.iterable.end) || !checkS(s.body)) return false;
          break;
        default:
          return false;
      }
    }
    return true;
  };
  return checkS(stmt.body);
}

/**
 * Check if `loop` is an element-wise producer whose preceding statements are local scalar assigns
 * and whose final statement writes `tmp[iterVar] = expr` (supports multi-stage chained fusion!).
 */
function matchSimpleProducerLoop(
  loop: Extract<Stmt, { kind: "for" }>,
): { bufName: string; rhs: Expr; prefixStmts: Stmt[]; iterVar: string } | null {
  if (!loop.isParallel || loop.iterable.kind !== "range" || loop.iterable.inclusive) return null;
  if (loop.iterable.start.kind !== "int" || loop.iterable.start.value !== 0) return null;
  if (loop.body.length === 0) return null;
  const last = loop.body[loop.body.length - 1]!;
  if (
    last.kind !== "index_assign" ||
    last.op !== "=" ||
    last.target.kind !== "ident" ||
    last.index.kind !== "ident" ||
    last.index.name !== loop.iterVar
  ) {
    return null;
  }
  const prefix = loop.body.slice(0, -1);
  if (!prefix.every((s) => s.kind === "assign" && s.op === "=" && s.name !== last.target.name)) {
    return null;
  }
  return { bufName: last.target.name, rhs: last.value, prefixStmts: prefix, iterVar: loop.iterVar };
}

/**
 * Verify every occurrence of `tmp` inside `stmts` is strictly an element-wise read `tmp[consumerIterVar]`
 * (never `tmp[i+1]`, never written, never passed to a call).
 */
function onlyPointwiseRead(stmts: Stmt[], tmpName: string, iterVar: string): boolean {
  let foundRead = false;
  let valid = true;
  const checkE = (e: Expr): void => {
    if (!valid) return;
    if (e.kind === "index" && e.object.kind === "ident" && e.object.name === tmpName) {
      if (e.index.kind === "ident" && e.index.name === iterVar) {
        foundRead = true;
        return;
      }
      valid = false;
      return;
    }
    if (e.kind === "ident" && e.name === tmpName) {
      valid = false;
      return;
    }
    switch (e.kind) {
      case "binary": checkE(e.left); checkE(e.right); return;
      case "unary": checkE(e.expr); return;
      case "ternary": checkE(e.cond); checkE(e.thenExpr); checkE(e.elseExpr); return;
      case "prop": checkE(e.object); return;
      case "index":
        checkE(e.object);
        if (e.index.kind !== "range") checkE(e.index);
        return;
      case "call":
        for (const a of e.args) checkE(a);
        return;
      default:
        return;
    }
  };
  const checkS = (ss: Stmt[]): void => {
    for (const s of ss) {
      if (!valid) return;
      if (s.kind === "assign") {
        if (s.name === tmpName) { valid = false; return; }
        checkE(s.value);
      } else if (s.kind === "index_assign") {
        if (s.target.kind === "ident" && s.target.name === tmpName) { valid = false; return; }
        checkE(s.target);
        checkE(s.index);
        checkE(s.value);
      } else if (s.kind === "if") {
        checkE(s.cond);
        checkS(s.thenBranch);
        checkS(s.elseBranch);
      } else if (s.kind === "for") {
        checkE(s.iterable);
        checkS(s.body);
      } else if (s.kind === "expr") {
        checkE(s.expr);
      }
    }
  };
  checkS(stmts);
  return valid && foundRead;
}

function replaceIdentInExpr(e: Expr, fromName: string, toName: string): Expr {
  switch (e.kind) {
    case "ident": return e.name === fromName ? { ...e, name: toName } : e;
    case "binary": return { ...e, left: replaceIdentInExpr(e.left, fromName, toName), right: replaceIdentInExpr(e.right, fromName, toName) };
    case "unary": return { ...e, expr: replaceIdentInExpr(e.expr, fromName, toName) };
    case "ternary": return { ...e, cond: replaceIdentInExpr(e.cond, fromName, toName), thenExpr: replaceIdentInExpr(e.thenExpr, fromName, toName), elseExpr: replaceIdentInExpr(e.elseExpr, fromName, toName) };
    case "prop": return { ...e, object: replaceIdentInExpr(e.object, fromName, toName) };
    case "index": return { ...e, object: replaceIdentInExpr(e.object, fromName, toName), index: e.index.kind === "range" ? e.index : replaceIdentInExpr(e.index, fromName, toName) };
    case "call": return { ...e, callee: replaceIdentInExpr(e.callee, fromName, toName), args: e.args.map((a) => replaceIdentInExpr(a, fromName, toName)) };
    default: return e;
  }
}

function replaceTmpIndexRead(e: Expr, tmpName: string, iterVar: string, localScalarName: string): Expr {
  if (e.kind === "index" && e.object.kind === "ident" && e.object.name === tmpName && e.index.kind === "ident" && e.index.name === iterVar) {
    return { kind: "ident", name: localScalarName, span: e.span };
  }
  switch (e.kind) {
    case "binary": return { ...e, left: replaceTmpIndexRead(e.left, tmpName, iterVar, localScalarName), right: replaceTmpIndexRead(e.right, tmpName, iterVar, localScalarName) };
    case "unary": return { ...e, expr: replaceTmpIndexRead(e.expr, tmpName, iterVar, localScalarName) };
    case "ternary": return { ...e, cond: replaceTmpIndexRead(e.cond, tmpName, iterVar, localScalarName), thenExpr: replaceTmpIndexRead(e.thenExpr, tmpName, iterVar, localScalarName), elseExpr: replaceTmpIndexRead(e.elseExpr, tmpName, iterVar, localScalarName) };
    case "prop": return { ...e, object: replaceTmpIndexRead(e.object, tmpName, iterVar, localScalarName) };
    case "index": return { ...e, object: replaceTmpIndexRead(e.object, tmpName, iterVar, localScalarName), index: e.index.kind === "range" ? e.index : replaceTmpIndexRead(e.index, tmpName, iterVar, localScalarName) };
    case "call": return { ...e, callee: replaceTmpIndexRead(e.callee, tmpName, iterVar, localScalarName), args: e.args.map((a) => replaceTmpIndexRead(a, tmpName, iterVar, localScalarName)) };
    default: return e;
  }
}

function replaceTmpIndexReadStmts(ss: Stmt[], tmpName: string, iterVar: string, localScalarName: string): Stmt[] {
  return ss.map((s) => {
    if (s.kind === "assign") return { ...s, value: replaceTmpIndexRead(s.value, tmpName, iterVar, localScalarName) };
    if (s.kind === "index_assign") {
      return {
        ...s,
        target: replaceTmpIndexRead(s.target, tmpName, iterVar, localScalarName),
        index: replaceTmpIndexRead(s.index, tmpName, iterVar, localScalarName),
        value: replaceTmpIndexRead(s.value, tmpName, iterVar, localScalarName),
      };
    }
    if (s.kind === "if") {
      return {
        ...s,
        cond: replaceTmpIndexRead(s.cond, tmpName, iterVar, localScalarName),
        thenBranch: replaceTmpIndexReadStmts(s.thenBranch, tmpName, iterVar, localScalarName),
        elseBranch: replaceTmpIndexReadStmts(s.elseBranch, tmpName, iterVar, localScalarName),
      };
    }
    if (s.kind === "for") {
      return {
        ...s,
        iterable: replaceTmpIndexRead(s.iterable, tmpName, iterVar, localScalarName),
        body: replaceTmpIndexReadStmts(s.body, tmpName, iterVar, localScalarName),
      };
    }
    return s;
  });
}

/**
 * Rewrite `ps[i].field` -> `ps.field[i]` for any variable promoted to Auto-SoA!
 */
function rewriteAosToSoaExpr(e: Expr, promotedVars: Set<string>): Expr {
  if (
    e.kind === "prop" &&
    e.object.kind === "index" &&
    e.object.object.kind === "ident" &&
    promotedVars.has(e.object.object.name) &&
    e.object.index.kind !== "range"
  ) {
    return {
      kind: "index",
      object: { kind: "prop", object: e.object.object, prop: e.prop, span: e.span },
      index: rewriteAosToSoaExpr(e.object.index, promotedVars),
      span: e.span,
    };
  }
  switch (e.kind) {
    case "binary": return { ...e, left: rewriteAosToSoaExpr(e.left, promotedVars), right: rewriteAosToSoaExpr(e.right, promotedVars) };
    case "unary": return { ...e, expr: rewriteAosToSoaExpr(e.expr, promotedVars) };
    case "ternary": return { ...e, cond: rewriteAosToSoaExpr(e.cond, promotedVars), thenExpr: rewriteAosToSoaExpr(e.thenExpr, promotedVars), elseExpr: rewriteAosToSoaExpr(e.elseExpr, promotedVars) };
    case "prop": return { ...e, object: rewriteAosToSoaExpr(e.object, promotedVars) };
    case "index": return { ...e, object: rewriteAosToSoaExpr(e.object, promotedVars), index: e.index.kind === "range" ? e.index : rewriteAosToSoaExpr(e.index, promotedVars) };
    case "call": return { ...e, callee: rewriteAosToSoaExpr(e.callee, promotedVars), args: e.args.map((a) => rewriteAosToSoaExpr(a, promotedVars)), namedArgs: e.namedArgs.map((na) => ({ ...na, value: rewriteAosToSoaExpr(na.value, promotedVars) })) };
    case "tuple": case "list": return { ...e, items: e.items.map((it) => rewriteAosToSoaExpr(it, promotedVars)) };
    default: return e;
  }
}

function rewriteAosToSoaStmts(ss: Stmt[], promotedVars: Set<string>): Stmt[] {
  return ss.map((s) => {
    if (s.kind === "assign") {
      if (promotedVars.has(s.name) && s.value.kind === "typed_array" && !s.value.soa && !s.value.aos) {
        return { ...s, value: { ...s.value, soa: true } };
      }
      return { ...s, value: rewriteAosToSoaExpr(s.value, promotedVars) };
    }
    if (s.kind === "prop_assign") {
      const anyS = s as any;
      if (anyS.target?.kind === "index" && anyS.target.object?.kind === "ident" && promotedVars.has(anyS.target.object.name)) {
        return {
          kind: "index_assign",
          target: { kind: "prop", object: anyS.target.object, prop: anyS.prop, span: s.span },
          index: rewriteAosToSoaExpr(anyS.target.index, promotedVars),
          op: anyS.op ?? "=",
          value: rewriteAosToSoaExpr(anyS.value, promotedVars),
          span: s.span,
        } as Stmt;
      }
      return { ...s, target: rewriteAosToSoaExpr(anyS.target, promotedVars), value: rewriteAosToSoaExpr(anyS.value, promotedVars) } as Stmt;
    }
    if (s.kind === "index_assign") {
      // Parser represents `bs[i].px = val` as `index_assign(target: index(bs, i), index: string("px"), value: val)`!
      if (
        s.target.kind === "index" &&
        s.target.object.kind === "ident" &&
        promotedVars.has(s.target.object.name) &&
        s.target.index.kind !== "range" &&
        s.index.kind === "string" &&
        s.index.parts.length === 1 &&
        s.index.parts[0]?.kind === "text"
      ) {
        const fieldName = s.index.parts[0].value;
        return {
          ...s,
          target: { kind: "prop", object: s.target.object, prop: fieldName, span: s.target.span },
          index: rewriteAosToSoaExpr(s.target.index, promotedVars),
          value: rewriteAosToSoaExpr(s.value, promotedVars),
        };
      }
      return {
        ...s,
        target: rewriteAosToSoaExpr(s.target, promotedVars),
        index: rewriteAosToSoaExpr(s.index, promotedVars),
        value: rewriteAosToSoaExpr(s.value, promotedVars),
      };
    }
    if (s.kind === "if") {
      return { ...s, cond: rewriteAosToSoaExpr(s.cond, promotedVars), thenBranch: rewriteAosToSoaStmts(s.thenBranch, promotedVars), elseBranch: rewriteAosToSoaStmts(s.elseBranch, promotedVars) };
    }
    if (s.kind === "for") {
      return { ...s, iterable: rewriteAosToSoaExpr(s.iterable, promotedVars), body: rewriteAosToSoaStmts(s.body, promotedVars) };
    }
    if (s.kind === "gpu_batch") {
      return { ...s, body: rewriteAosToSoaStmts(s.body, promotedVars) };
    }
    if (s.kind === "return") {
      return { ...s, value: s.value ? rewriteAosToSoaExpr(s.value, promotedVars) : undefined };
    }
    if (s.kind === "expr") {
      return { ...s, expr: rewriteAosToSoaExpr(s.expr, promotedVars) };
    }
    return s;
  });
}

/**
 * Automatic GPU Offload, Auto-SoA Coalescing, & Kernel Fusion pass (#27).
 * Strictly no-op when `use gpu` is absent from `prog.uses`!
 */
export function runAutoGpuOffload(prog: Program): { program: Program; summary: GpuOffloadSummary } {
  const summary: GpuOffloadSummary = {
    autoOffloadedKernels: [],
    autoSoaPromoted: [],
  };

  // Strict capability isolation guardrail: zero GPU analysis/offload when `use gpu` is absent!
  if (!prog.uses.includes("gpu")) {
    return { program: prog, summary };
  }

  const structMap = new Map<string, StructDecl>();
  for (const s of prog.structs ?? []) structMap.set(s.name, s);

  const durableVars = new Set<string>(prog.vars.map((v) => v.name));
  const collectStateVars = (sts: StateDecl[]) => {
    for (const st of sts) {
      for (const v of st.vars ?? []) durableVars.add(v.name);
      if (st.children) collectStateVars(st.children);
    }
  };
  collectStateVars(prog.states);

  const synthesizedKernels: FnDecl[] = [];
  let nextKernelId = 0;

  // 1. Auto-SoA promotion on explicit `kernel fn` parameters (`ps: Particle[]` -> `ps: soa Particle[]` when non-`aos`)
  const promotedFns = prog.fns.map((fn) => {
    if (!fn.isKernel) return fn;
    const promotedParams = new Set<string>();
    const newParams = fn.params.map((p) => {
      if (!p.typeName) return p;
      const t = p.typeName.trim();
      if (!t.startsWith("soa ") && !t.startsWith("aos ") && t.endsWith("[]")) {
        const base = t.slice(0, -2).trim();
        const sd = structMap.get(base);
        if (sd && isFlatScalarStruct(sd)) {
          promotedParams.add(p.name);
          summary.autoSoaPromoted.push(`${fn.name}.${p.name}: ${base}[] -> soa ${base}[]`);
          return { ...p, typeName: `soa ${base}[]` };
        }
      }
      return p;
    });
    if (promotedParams.size === 0) return fn;
    return { ...fn, params: newParams, body: rewriteAosToSoaStmts(fn.body, promotedParams) };
  });

  // 2. Transform statement blocks (kernel fusion inside `gpu.batch`, Auto-SoA for `Struct[]`, and `parallel for` -> GPU offload)
  const transformBlock = (
    stmts: Stmt[],
    ownerName: string,
    typeEnv: Map<string, string>,
    inBatch: boolean,
    outerTail: Stmt[],
  ): Stmt[] => {
    // Pass A: Auto-SoA promotion for non-`aos` flat `Struct[]` allocated in this block and used inside a `parallel for` or `gpu.run`
    const candidateStructBufs = new Map<string, string>();
    for (const s of stmts) {
      if (
        s.kind === "assign" &&
        s.value.kind === "typed_array" &&
        !s.value.soa &&
        !s.value.aos &&
        structMap.has(s.value.elemType) &&
        isFlatScalarStruct(structMap.get(s.value.elemType)!)
      ) {
        candidateStructBufs.set(s.name, s.value.elemType);
      }
    }
    const promotedLocalSoa = new Set<string>();
    if (candidateStructBufs.size > 0) {
      const scanUsedInGpu = (ss: Stmt[]) => {
        for (const s of ss) {
          if (s.kind === "for" && s.isParallel) {
            for (const [bName] of candidateStructBufs) {
              if (stmtsReferenceIdent(s.body, bName)) promotedLocalSoa.add(bName);
            }
          } else if (s.kind === "gpu_batch") {
            for (const [bName] of candidateStructBufs) {
              if (s.vars.some((v) => v.name === bName) || stmtsReferenceIdent(s.body, bName)) {
                promotedLocalSoa.add(bName);
              }
            }
          } else if (s.kind === "expr" && s.expr.kind === "call" && s.expr.callee.kind === "prop" && s.expr.callee.prop === "run") {
            for (const [bName] of candidateStructBufs) {
              if (stmtsReferenceIdent([s], bName)) promotedLocalSoa.add(bName);
            }
          }
        }
      };
      scanUsedInGpu(stmts);
    }
    let workStmts = stmts;
    if (promotedLocalSoa.size > 0) {
      for (const bName of promotedLocalSoa) {
        const sType = candidateStructBufs.get(bName)!;
        typeEnv.set(bName, `soa ${sType}[]`);
        summary.autoSoaPromoted.push(`${ownerName}.${bName}: ${sType}[] -> soa ${sType}[]`);
      }
      workStmts = rewriteAosToSoaStmts(workStmts, promotedLocalSoa);
    }

    // Track local variable types in this block
    const inferExprType = (e: Expr): string => {
      if (e.kind === "int") return "int";
      if (e.kind === "float") return "f32";
      if (e.kind === "bool") return "bool";
      if (e.kind === "typed_array") return `${e.soa ? "soa " : ""}${e.elemType}[]`;
      if (e.kind === "ident") return typeEnv.get(e.name) ?? "f32";
      return "f32";
    };

    // Pass B: Element-wise kernel fusion inside `gpu.batch`!
    // Detects chains like:
    //   tmp = f32[n]
    //   parallel for i in 0..n { tmp[i] = ... }
    //   parallel for i in 0..n { out[i] = f(tmp[i], ...) }
    // Eliminates dead intermediate `tmp` allocation and fuses loops into one single GPU kernel!
    const fusedMetaByStmt = new Map<Stmt, { fusedLoopCount: number; eliminated: string[] }>();
    if (inBatch) {
      const deadAllocIndices = new Set<number>();
      const localAllocs = new Map<string, number>(); // bufName -> stmt index of `tmp = T[n]`
      const fusedList: Stmt[] = [...workStmts];

      for (let idx = 0; idx < fusedList.length; idx++) {
        const cur = fusedList[idx]!;
        if (cur.kind === "assign" && cur.op === "=" && cur.value.kind === "typed_array") {
          localAllocs.set(cur.name, idx);
          typeEnv.set(cur.name, inferExprType(cur.value));
          continue;
        }
        if (cur.kind !== "for" || !cur.isParallel) continue;
        const prod = matchSimpleProducerLoop(cur);
        if (!prod) continue;
        const allocIdx = localAllocs.get(prod.bufName);
        if (allocIdx === undefined) continue;

        // Look ahead to the immediate next statement (skipping dead allocs of further intermediates)
        let nextIdx = idx + 1;
        while (nextIdx < fusedList.length && fusedList[nextIdx]!.kind === "assign" && fusedList[nextIdx]!.value.kind === "typed_array") {
          localAllocs.set((fusedList[nextIdx] as Extract<Stmt, { kind: "assign" }>).name, nextIdx);
          nextIdx++;
        }
        if (nextIdx >= fusedList.length) continue;
        const cons = fusedList[nextIdx]!;
        if (
          cons.kind !== "for" ||
          !cons.isParallel ||
          cons.iterable.kind !== "range" ||
          cur.iterable.kind !== "range" ||
          !exprEqualSimple(cur.iterable.start, cons.iterable.start) ||
          !exprEqualSimple(cur.iterable.end, cons.iterable.end)
        ) {
          continue;
        }
        // Verify `prod.bufName` is ONLY read pointwise at `prod.bufName[cons.iterVar]` in `cons`,
        // AND is completely dead in all subsequent statements (including outerTail)!
        const restAfterCons = [...fusedList.slice(nextIdx + 1), ...outerTail];
        if (
          !onlyPointwiseRead(cons.body, prod.bufName, cons.iterVar) ||
          stmtsReferenceIdent(restAfterCons, prod.bufName)
        ) {
          continue;
        }

        // FUSE! Inline `tmp[i]` as a register-local scalar `__fused_<tmp>` inside `cons`!
        const scalarTmp = `__fused_${prod.bufName}`;
        const alignedPrefix = prod.prefixStmts.map((ps) =>
          ps.kind === "assign" && prod.iterVar !== cons.iterVar
            ? { ...ps, value: replaceIdentInExpr(ps.value, prod.iterVar, cons.iterVar) }
            : ps,
        );
        const alignedRhs = prod.iterVar === cons.iterVar ? prod.rhs : replaceIdentInExpr(prod.rhs, prod.iterVar, cons.iterVar);
        const prevMeta = fusedMetaByStmt.get(cur);
        const newBody: Stmt[] = [
          ...alignedPrefix,
          { kind: "assign", name: scalarTmp, op: "=", value: alignedRhs, span: cur.span },
          ...replaceTmpIndexReadStmts(cons.body, prod.bufName, cons.iterVar, scalarTmp),
        ];
        const fusedLoop: Extract<Stmt, { kind: "for" }> = {
          ...cons,
          body: newBody,
        };
        fusedMetaByStmt.set(fusedLoop, {
          fusedLoopCount: (prevMeta?.fusedLoopCount ?? 1) + 1,
          eliminated: [...(prevMeta?.eliminated ?? []), prod.bufName],
        });
        deadAllocIndices.add(allocIdx);
        deadAllocIndices.add(idx); // remove producer loop
        fusedList[nextIdx] = fusedLoop;
      }

      workStmts = fusedList.filter((_, i) => !deadAllocIndices.has(i));
    }

    // Pass C: Offload GPU-legal `parallel for` loops to synthesized `kernel fn` + `gpu.run(...)`
    const out: Stmt[] = [];
    for (let i = 0; i < workStmts.length; i++) {
      const s = workStmts[i]!;
      const tail = [...workStmts.slice(i + 1), ...outerTail];

      if (s.kind === "assign") {
        if (s.op === "=") {
          typeEnv.set(s.name, s.typeName ?? inferExprType(s.value));
        }
        out.push(s);
        continue;
      }
      if (s.kind === "var") {
        typeEnv.set(s.decl.name, s.decl.typeName ?? inferExprType(s.decl.init));
        out.push(s);
        continue;
      }
      if (s.kind === "gpu_batch") {
        const innerEnv = new Map(typeEnv);
        const transformedBody = transformBlock(s.body, ownerName, innerEnv, true, tail);
        out.push({ ...s, body: transformedBody });
        continue;
      }
      if (s.kind === "if") {
        out.push({
          ...s,
          thenBranch: transformBlock(s.thenBranch, ownerName, new Map(typeEnv), inBatch, tail),
          elseBranch: transformBlock(s.elseBranch, ownerName, new Map(typeEnv), inBatch, tail),
        });
        continue;
      }
      if (s.kind === "for" && !s.isParallel) {
        const innerEnv = new Map(typeEnv);
        innerEnv.set(s.iterVar, "int");
        out.push({ ...s, body: transformBlock(s.body, ownerName, innerEnv, inBatch, tail) });
        continue;
      }
      if (s.kind === "for" && s.isParallel && isGpuLegalParallelFor(s, durableVars) && s.iterable.kind === "range") {
        const sp = s.span;
        const nExpr = s.iterable.end;
        // Collect outer captured variables referenced inside loop body
        const loopLocals = new Set<string>([s.iterVar]);
        const collectDeclared = (ss: Stmt[]) => {
          for (const st of ss) {
            if (st.kind === "assign" && st.op === "=" && !typeEnv.has(st.name)) loopLocals.add(st.name);
            else if (st.kind === "for") { loopLocals.add(st.iterVar); collectDeclared(st.body); }
            else if (st.kind === "if") { collectDeclared(st.thenBranch); collectDeclared(st.elseBranch); }
          }
        };
        collectDeclared(s.body);

        const allRefs = new Set<string>();
        const writtenBufs = new Set<string>();
        const walkBodyRefs = (ss: Stmt[]) => {
          for (const st of ss) {
            if (st.kind === "assign") collectExprIdents(st.value, allRefs);
            else if (st.kind === "index_assign") {
              collectExprIdents(st.target, allRefs);
              collectExprIdents(st.index, allRefs);
              collectExprIdents(st.value, allRefs);
              if (st.target.kind === "ident") writtenBufs.add(st.target.name);
              else if (st.target.kind === "prop" && st.target.object.kind === "ident") writtenBufs.add(st.target.object.name);
            } else if (st.kind === "if") {
              collectExprIdents(st.cond, allRefs);
              walkBodyRefs(st.thenBranch);
              walkBodyRefs(st.elseBranch);
            } else if (st.kind === "for") {
              collectExprIdents(st.iterable, allRefs);
              walkBodyRefs(st.body);
            }
          }
        };
        walkBodyRefs(s.body);

        const capturedNames = Array.from(allRefs).filter(
          (nm) => !loopLocals.has(nm) && !GPU_OFFLOAD_MATH_FNS.has(nm) && nm !== "math",
        );
        // Only auto-offload if every captured variable has a known type in typeEnv
        if (capturedNames.length === 0 || !capturedNames.every((nm) => typeEnv.has(nm))) {
          out.push(s);
          continue;
        }

        const kName = `__auto_gpu_${ownerName.replace(/[^A-Za-z0-9_]/g, "_")}_${nextKernelId++}`;
        const kParams: Param[] = capturedNames.map((nm) => ({
          name: nm,
          typeName: typeEnv.get(nm)!,
          ...(writtenBufs.has(nm) ? { mutable: true } : {}),
        }));
        kParams.push({ name: "__n", typeName: "int" });

        const kernelBody: Stmt[] = [
          {
            kind: "assign",
            name: s.iterVar,
            op: "=",
            value: {
              kind: "call",
              callee: {
                kind: "prop",
                object: { kind: "prop", object: { kind: "ident", name: "gpu", span: sp }, prop: "gid", span: sp },
                prop: "x",
                span: sp,
              },
              args: [],
              namedArgs: [],
              span: sp,
            },
            span: sp,
          },
          {
            kind: "if",
            cond: {
              kind: "binary",
              op: "<",
              left: { kind: "ident", name: s.iterVar, span: sp },
              right: { kind: "ident", name: "__n", span: sp },
              span: sp,
            },
            thenBranch: s.body,
            elseBranch: [],
            span: sp,
          },
        ];

        const kDecl: FnDecl = {
          name: kName,
          params: kParams,
          body: kernelBody,
          isKernel: true,
          isPure: true,
          tileSize: [64, 1, 1],
          span: sp,
        };
        synthesizedKernels.push(kDecl);

        const fMeta = fusedMetaByStmt.get(s);
        const gpuThreshold = inBatch ? 1 : DEFAULT_GPU_OFFLOAD_THRESHOLD;
        summary.autoOffloadedKernels.push({
          name: kName,
          inBatch,
          gpuThreshold,
          fused: Boolean(fMeta),
          fusedLoopCount: fMeta?.fusedLoopCount ?? 1,
          eliminatedIntermediates: fMeta?.eliminated ?? [],
        });

        const gpuRunStmt: Stmt = {
          kind: "expr",
          expr: {
            kind: "call",
            callee: {
              kind: "prop",
              object: { kind: "ident", name: "gpu", span: sp },
              prop: "run",
              span: sp,
            },
            args: [{ kind: "ident", name: kName, span: sp }],
            namedArgs: [
              { name: "grid", value: nExpr },
              {
                name: "args",
                value: {
                  kind: "tuple",
                  items: [
                    ...capturedNames.map((nm): Expr => ({ kind: "ident", name: nm, span: sp })),
                    nExpr,
                  ],
                  span: sp,
                },
              },
            ],
            span: sp,
          },
          span: sp,
        };

        if (inBatch) {
          // Inside `gpu.batch`: dispatch directly on-device with zero PCIe roundtrips!
          out.push(gpuRunStmt);
        } else {
          // Guardrail: cost threshold check so small workloads stay on CPU SIMD with zero PCIe overhead!
          out.push({
            kind: "if",
            cond: {
              kind: "binary",
              op: ">=",
              left: nExpr,
              right: { kind: "int", value: gpuThreshold, span: sp },
              span: sp,
            },
            thenBranch: [gpuRunStmt],
            elseBranch: [s],
            span: sp,
          });
        }
        continue;
      }

      out.push(s);
    }
    return out;
  };

  const transformedFns = promotedFns.map((fn) => {
    if (fn.isKernel) return fn;
    const env = new Map<string, string>();
    for (const p of fn.params) {
      if (p.typeName) env.set(p.name, p.typeName);
    }
    return { ...fn, body: transformBlock(fn.body, fn.name, env, false, []) };
  });

  const transformState = (st: StateDecl): StateDecl => {
    const baseEnv = new Map<string, string>();
    for (const p of st.params) if (p.typeName) baseEnv.set(p.name, p.typeName);
    return {
      ...st,
      entry: transformBlock(st.entry, `${st.name}_entry`, new Map(baseEnv), false, []),
      body: transformBlock(st.body, `${st.name}_body`, new Map(baseEnv), false, []),
      exit: transformBlock(st.exit, `${st.name}_exit`, new Map(baseEnv), false, []),
      onHandlers: st.onHandlers.map((h) => {
        const hEnv = new Map(baseEnv);
        h.params.forEach((pn, idx) => {
          if (h.paramTypes?.[idx]) hEnv.set(pn, h.paramTypes[idx]!);
        });
        return { ...h, action: transformBlock(h.action, `${st.name}_on_${h.event}`, hEnv, false, []) };
      }),
      timers: st.timers.map((tm, idx) => ({
        ...tm,
        action: transformBlock(tm.action, `${st.name}_timer_${idx}`, new Map(baseEnv), false, []),
      })),
      children: st.children?.map(transformState),
    };
  };

  const transformedProg: Program = {
    ...prog,
    fns: [...transformedFns, ...synthesizedKernels],
    states: prog.states.map(transformState),
  };

  return { program: transformedProg, summary };
}
