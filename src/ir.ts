import type { Expr, MatchPattern, Stmt } from "./ast.ts";
import type { CheckedProgram, StateManifestEntry } from "./checker.ts";
import { isSimdScalarResultExpr, SIMD_VECTOR_TYPES } from "./simd.ts";
import type { ExecutionMode, FuelMeteringMode } from "./wasm-emit.ts";

/**
 * Shared typed mid-end IR representation bridging `CheckedProgram` to
 * native backends (LLVM IR `.ll`) and static unboxing passes.
 */
export type IrType = "f64" | "i64" | "i1" | "val";

export interface IrFieldSlot {
  name: string;
  scope: "input" | "root" | "state_var" | "state_arg";
  /** Byte-stable struct field index in `%MachineState` (after `VerinRtHeader` at field 0). */
  structFieldIdx: number;
  irType: "f64" | "val";
  sealed: boolean;
  transient?: boolean;
}

export interface IrStateMeta {
  id: number;
  name: string;
  isFinal: boolean;
  manifest: StateManifestEntry;
}

export interface IrViewMeta {
  id: number;
  name: string;
  params: Array<{ name: string; hasDefault: boolean }>;
  returnIrType: IrType;
}

export interface IrFnMeta {
  name: string;
  params: Array<{ name: string; hasDefault: boolean }>;
  returnIrType: IrType;
}

export interface IrModule {
  version: string;
  mode: ExecutionMode;
  fuelMetering: FuelMeteringMode;
  initialStateId: number;
  finalStateIds: Set<number>;
  fields: IrFieldSlot[];
  inputFieldByName: Map<string, IrFieldSlot>;
  rootFieldByName: Map<string, IrFieldSlot>;
  stateVarFieldByName: Map<string, IrFieldSlot>;
  stateArgFieldByName: Map<string, IrFieldSlot>;
  numericRootVars: Set<string>;
  durableNumArrays: Map<string, string>;
  numericFnNames: Set<string>;
  enumNames: Set<string>;
  states: IrStateMeta[];
  events: Array<{ id: number; name: string }>;
  views: IrViewMeta[];
  fns: IrFnMeta[];
  hasPostpone: boolean;
  hasTransact: boolean;
  isWasm32?: boolean;
  checked: CheckedProgram;
}

export interface BuildIrOptions {
  mode?: ExecutionMode;
  fuelMetering?: FuelMeteringMode;
  isWasm32?: boolean;
  unboxTypedEventParams?: boolean;
}

const BIT_METHOD_NAMES = new Set([
  "and", "or", "xor", "not", "and.not", "shr.u",
  "band", "bor", "bxor", "bnot", "shl", "shr", "rotl", "rotr",
  "popcnt", "clz", "ctz", "bswap",
  "wrap.add", "wrap.sub", "wrap.mul", "clamp.add", "clamp.sub",
]);
const SCALAR_CAST_NAMES = new Set([
  "int", "float", "i8", "u8", "i16", "u16", "i32", "u32", "i64", "u64", "f32", "f64",
]);

export function isExprNumericWith(
  expr: Expr,
  numericNames: Set<string>,
  numericFnNames: Set<string>,
  enumNames?: Set<string>,
  numericArrayNames?: Set<string>,
  subjectIsNumeric = false,
  simdEnv?: ReadonlyMap<string, string>,
  fnRetSimd?: ReadonlyMap<string, string>,
  resolvePropNumeric?: (e: Expr) => "num" | "num_array" | null,
): boolean {
  if (simdEnv && fnRetSimd && isSimdScalarResultExpr(expr, simdEnv, fnRetSimd) === "num") {
    return true;
  }
  switch (expr.kind) {
    case "int":
    case "float":
      return true;
    case "subject":
      return subjectIsNumeric;
    case "ident":
      return numericNames.has(expr.name);
    case "unary":
      return expr.op === "-";
    case "binary":
      if (expr.op === "-" || expr.op === "*" || expr.op === "/" || expr.op === "%") return true;
      if (expr.op === "+") {
        return (
          isExprNumericWith(expr.left, numericNames, numericFnNames, enumNames, numericArrayNames, subjectIsNumeric, simdEnv, fnRetSimd, resolvePropNumeric) &&
          isExprNumericWith(expr.right, numericNames, numericFnNames, enumNames, numericArrayNames, subjectIsNumeric, simdEnv, fnRetSimd, resolvePropNumeric)
        );
      }
      return false;
    case "ternary":
      return (
        isExprNumericWith(expr.thenExpr, numericNames, numericFnNames, enumNames, numericArrayNames, subjectIsNumeric, simdEnv, fnRetSimd, resolvePropNumeric) &&
        isExprNumericWith(expr.elseExpr, numericNames, numericFnNames, enumNames, numericArrayNames, subjectIsNumeric, simdEnv, fnRetSimd, resolvePropNumeric)
      );
    case "prop":
      if (expr.prop === "len" || expr.prop === "byteLen" || expr.prop === "pos") return true;
      if (enumNames && expr.object.kind === "ident" && enumNames.has(expr.object.name)) return true;
      if (resolvePropNumeric && resolvePropNumeric(expr) === "num") return true;
      return false;
    case "index":
      if (expr.index.kind !== "range") {
        if (expr.object.kind === "bytes_lit") return true;
        if (numericArrayNames) {
          if (expr.object.kind === "ident" && numericArrayNames.has(expr.object.name)) return true;
          if (
            expr.object.kind === "prop" &&
            expr.object.object.kind === "ident" &&
            numericArrayNames.has(`${expr.object.object.name}.${expr.object.prop}`)
          ) return true;
        }
        if (resolvePropNumeric && expr.object.kind === "prop" && resolvePropNumeric(expr.object) === "num_array") return true;
      }
      return false;
    case "call":
      if (
        expr.callee.kind === "ident" &&
        (SCALAR_CAST_NAMES.has(expr.callee.name) || numericFnNames.has(expr.callee.name))
      ) return true;
      if (expr.callee.kind === "prop") {
        const p = expr.callee.prop;
        if (
          p === "indexOf" || p === "charCode" || p === "find" || p === "remaining" ||
          (p === "byte" && !(expr.callee.object.kind === "prop" && expr.callee.object.prop === "push")) ||
          (["u16be", "u16le", "u24be", "u24le", "u32be", "u32le", "u64be", "u64le"].includes(p) &&
            !(expr.callee.object.kind === "prop" && expr.callee.object.prop === "push")) ||
          (BIT_METHOD_NAMES.has(p) &&
            (p !== "xor" ||
              isExprNumericWith(expr.callee.object, numericNames, numericFnNames, enumNames, numericArrayNames, subjectIsNumeric) ||
              (expr.args.length === 1 && isExprNumericWith(expr.args[0]!, numericNames, numericFnNames, enumNames, numericArrayNames, subjectIsNumeric))))
        ) return true;
        if (expr.callee.object.kind === "prop" || expr.callee.object.kind === "subject_prop") {
          const ns = expr.callee.object.prop;
          if (
            BIT_METHOD_NAMES.has(`${ns}.${p}`) ||
            (ns === "find" && p === "last") ||
            ((ns === "peek" || ns === "next") && p === "byte") ||
            (ns === "skip" && (p === "ws" || p === "until"))
          ) return true;
        }
        if (expr.callee.object.kind === "ident" && expr.callee.object.name === "math") return true;
        if (
          expr.callee.object.kind === "ident" &&
          expr.callee.object.name === "f64" &&
          ["toBits", "fromBits", "bitsLo", "bitsHi", "fromHalves", "truncSat", "truncSat32"].includes(expr.callee.prop)
        ) return true;
      }
      if (expr.callee.kind === "subject_prop" && BIT_METHOD_NAMES.has(expr.callee.prop)) return true;
      return false;
    case "pipe":
      if (expr.stage.kind === "verb" && BIT_METHOD_NAMES.has(expr.stage.name)) return true;
      return false;
    case "match":
      return (
        expr.arms.length > 0 &&
        expr.arms.every(
          (a) =>
            a.body.length > 0 &&
            a.body[a.body.length - 1].kind === "expr" &&
            isExprNumericWith((a.body[a.body.length - 1] as { kind: "expr"; expr: Expr }).expr, numericNames, numericFnNames, enumNames),
        )
      );
    default:
      return false;
  }
}

/**
 * Greatest-fixpoint analysis identifying root `var`s that are provably numeric across every
 * initialization and assignment — allowing raw unboxed `double` fields in `%MachineState`.
 */
export function inferNumericRootVars(
  checked: CheckedProgram,
  numericFnNames: Set<string>,
  enumNames: Set<string> = new Set(),
  unboxTypedEventParams = true,
): Set<string> {
  const isNumScalar = (t?: string): boolean => !!t && (SCALAR_CAST_NAMES.has(t) || enumNames.has(t));
  const excluded = new Set<string>();
  for (const inp of checked.program.inputs) excluded.add(inp.name);
  for (const sec of checked.program.secrets) excluded.add(sec.name);
  for (const vw of checked.program.views ?? []) {
    excluded.add(vw.name);
    for (const p of vw.params) excluded.add(p.name);
  }
  for (const fn of checked.program.fns) {
    for (const p of fn.params) excluded.add(p.name);
  }
  for (const st of checked.states) {
    for (const v of st.vars) excluded.add(v.name);
    for (const p of st.params) excluded.add(p.name);
    for (const h of st.onHandlers) {
      for (const p of h.params) excluded.add(p);
    }
  }

  const rootAssigns = new Map<string, Array<{ value: Expr; blockId: number }>>();
  const blockLocalAssigns = new Map<number, Map<string, Expr[]>>();
  const blockRangeVars = new Map<number, Set<string>>();
  const blockNumParams = new Map<number, Set<string>>();
  const blockNonNum = new Map<number, Set<string>>();
  let nextBlockId = 1;

  const candidateNames = new Set<string>();
  for (const v of checked.program.vars) {
    if (!v.sealed && !excluded.has(v.name)) {
      candidateNames.add(v.name);
      rootAssigns.set(v.name, [{ value: v.init, blockId: 0 }]);
    }
  }
  if (candidateNames.size === 0) return new Set();

  const scanPat = (pat: MatchPattern, blockId: number) => {
    if (pat.kind === "binding") {
      excluded.add(pat.name);
      blockNonNum.get(blockId)?.add(pat.name);
    } else if (pat.kind === "record") {
      for (const f of pat.fields) scanPat(f.pattern, blockId);
    } else if (pat.kind === "list") {
      for (const it of pat.items) scanPat(it, blockId);
      if (pat.rest && pat.rest !== "_") {
        excluded.add(pat.rest);
        blockNonNum.get(blockId)?.add(pat.rest);
      }
    } else if (pat.kind === "or") {
      for (const p of pat.patterns) scanPat(p, blockId);
    }
  };

  const scanExpr = (e: Expr, inPureFn: boolean, blockId: number) => {
    switch (e.kind) {
      case "match":
        scanExpr(e.subject, inPureFn, blockId);
        for (const arm of e.arms) {
          scanPat(arm.pattern, blockId);
          if (arm.guard) scanExpr(arm.guard, inPureFn, blockId);
          scanStmts(arm.body, inPureFn, blockId);
        }
        break;
      case "lambda":
        for (const p of e.params) {
          excluded.add(p);
          blockNonNum.get(blockId)?.add(p);
        }
        scanExpr(e.body, inPureFn, blockId);
        break;
      case "pipe":
        scanExpr(e.left, inPureFn, blockId);
        if (e.stage.kind === "lambda") {
          for (const p of e.stage.params) {
            excluded.add(p);
            blockNonNum.get(blockId)?.add(p);
          }
          scanExpr(e.stage.body, inPureFn, blockId);
        } else if (e.stage.kind === "verb") {
          for (const a of e.stage.args) scanExpr(a, inPureFn, blockId);
          for (const na of e.stage.namedArgs) scanExpr(na.value, inPureFn, blockId);
        }
        break;
      case "transact":
      case "try_block":
      case "with_ctx":
      case "within":
      case "cd":
        scanStmts(e.body, inPureFn, blockId);
        break;
      case "concurrent_expr":
        for (const b of e.branches) scanExpr(b.expr, inPureFn, blockId);
        break;
      case "binary":
        scanExpr(e.left, inPureFn, blockId);
        scanExpr(e.right, inPureFn, blockId);
        break;
      case "unary":
      case "try":
      case "try_propagate":
      case "spread":
        scanExpr(e.expr, inPureFn, blockId);
        break;
      case "ternary":
        scanExpr(e.cond, inPureFn, blockId);
        scanExpr(e.thenExpr, inPureFn, blockId);
        scanExpr(e.elseExpr, inPureFn, blockId);
        break;
      case "call":
        scanExpr(e.callee, inPureFn, blockId);
        for (const a of e.args) scanExpr(a, inPureFn, blockId);
        for (const na of e.namedArgs) scanExpr(na.value, inPureFn, blockId);
        break;
      case "list":
        for (const it of e.items) scanExpr(it, inPureFn, blockId);
        break;
      case "record":
        for (const en of e.entries) scanExpr(en.value, inPureFn, blockId);
        break;
      case "struct_lit":
        for (const f of e.entries) scanExpr(f.value, inPureFn, blockId);
        break;
      case "struct_with":
        scanExpr(e.base, inPureFn, blockId);
        for (const f of e.entries) scanExpr(f.value, inPureFn, blockId);
        break;
      case "typed_array":
        if (e.sizeExpr) scanExpr(e.sizeExpr, inPureFn, blockId);
        if (e.fillExpr) scanExpr(e.fillExpr, inPureFn, blockId);
        if (e.capExpr) scanExpr(e.capExpr, inPureFn, blockId);
        break;
      case "prop":
        scanExpr(e.object, inPureFn, blockId);
        break;
      case "index":
        scanExpr(e.object, inPureFn, blockId);
        scanExpr(e.index, inPureFn, blockId);
        break;
      case "string":
      case "shell":
        for (const p of e.parts) if (p.kind === "expr") scanExpr(p.expr, inPureFn, blockId);
        break;
    }
  };

  const scanStmts = (stmts: Stmt[], inPureFn: boolean, blockId: number) => {
    for (const s of stmts) {
      if (s.kind === "assign") {
        if (inPureFn) {
          excluded.add(s.name);
        } else if (candidateNames.has(s.name)) {
          rootAssigns.get(s.name)!.push({ value: s.value, blockId });
        } else if (blockId > 0) {
          const locals = blockLocalAssigns.get(blockId)!;
          let arr = locals.get(s.name);
          if (!arr) {
            arr = [];
            locals.set(s.name, arr);
          }
          arr.push(s.value);
        }
        scanExpr(s.value, inPureFn, blockId);
      } else if (s.kind === "index_assign") {
        scanExpr(s.target, inPureFn, blockId);
        scanExpr(s.index, inPureFn, blockId);
        scanExpr(s.value, inPureFn, blockId);
      } else if (s.kind === "for") {
        excluded.add(s.iterVar);
        if (blockId > 0) {
          if (s.iterable.kind === "range") blockRangeVars.get(blockId)!.add(s.iterVar);
          else blockNonNum.get(blockId)!.add(s.iterVar);
        }
        scanExpr(s.iterable, inPureFn, blockId);
        scanStmts(s.body, inPureFn, blockId);
      } else if (s.kind === "if") {
        scanExpr(s.cond, inPureFn, blockId);
        scanStmts(s.thenBranch, inPureFn, blockId);
        scanStmts(s.elseBranch, inPureFn, blockId);
      } else if (s.kind === "return") {
        if (s.value) scanExpr(s.value, inPureFn, blockId);
      } else if (s.kind === "expr") {
        scanExpr(s.expr, inPureFn, blockId);
      } else if (s.kind === "emit") {
        for (const a of s.args) scanExpr(a, inPureFn, blockId);
      } else if (s.kind === "defer") {
        scanStmts(s.body, inPureFn, blockId);
      } else if (s.kind === "transition") {
        for (const a of s.target.args) scanExpr(a, inPureFn, blockId);
      }
    }
  };

  const newBlock = (params: string[] = [], paramTypes?: Array<string | undefined>): number => {
    const id = nextBlockId++;
    blockLocalAssigns.set(id, new Map());
    blockRangeVars.set(id, new Set());
    const numP = new Set<string>();
    const nonNumP = new Set<string>();
    for (let i = 0; i < params.length; i++) {
      if (unboxTypedEventParams && isNumScalar(paramTypes?.[i])) numP.add(params[i]);
      else nonNumP.add(params[i]);
    }
    blockNumParams.set(id, numP);
    blockNonNum.set(id, nonNumP);
    return id;
  };

  for (const fn of checked.program.fns) scanStmts(fn.body, true, 0);
  for (const vw of checked.program.views ?? []) scanStmts(vw.body, true, 0);
  for (const st of checked.states) {
    scanStmts(st.entry, false, newBlock());
    scanStmts(st.exit, false, newBlock());
    scanStmts(st.body, false, newBlock());
    for (const h of st.onHandlers) {
      const bH = newBlock(h.params, h.paramTypes);
      if (h.guard) scanExpr(h.guard, false, bH);
      scanStmts(h.action, false, bH);
      if (h.target) for (const a of h.target.args) scanExpr(a, false, bH);
    }
    for (const tm of st.timers) {
      const bTm = newBlock();
      scanStmts(tm.action, false, bTm);
      if (tm.target) for (const a of tm.target.args) scanExpr(a, false, bTm);
    }
  }
  for (const m of checked.program.migrations) scanStmts(m.body, false, newBlock());

  const numericInputNames = new Set<string>();
  for (const inp of checked.program.inputs) {
    if (isNumScalar(inp.typeName)) numericInputNames.add(inp.name);
  }

  const computeBlockLocalNums = (blockId: number, validSet: Set<string>): Set<string> => {
    const numSet = new Set<string>([...validSet, ...numericInputNames]);
    if (blockId === 0) return numSet;
    const locals = blockLocalAssigns.get(blockId)!;
    const nonNum = blockNonNum.get(blockId)!;
    for (const np of blockNumParams.get(blockId)!) {
      if (!nonNum.has(np) && !locals.has(np)) numSet.add(np);
    }
    for (const rv of blockRangeVars.get(blockId)!) {
      if (!nonNum.has(rv) && !locals.has(rv)) numSet.add(rv);
    }
    for (const lname of locals.keys()) {
      if (!nonNum.has(lname)) numSet.add(lname);
    }
    let lChanged = true;
    while (lChanged) {
      lChanged = false;
      for (const [lname, exprs] of locals) {
        if (!numSet.has(lname)) continue;
        if (exprs.length === 0 || !exprs.every((ex) => isExprNumericWith(ex, numSet, numericFnNames, enumNames))) {
          numSet.delete(lname);
          lChanged = true;
        }
      }
    }
    return numSet;
  };

  const valid = new Set<string>();
  for (const name of candidateNames) {
    if (!excluded.has(name)) valid.add(name);
  }
  let changed = true;
  while (changed) {
    changed = false;
    const blockCache = new Map<number, Set<string>>();
    const getNums = (bid: number) => {
      let s = blockCache.get(bid);
      if (!s) {
        s = computeBlockLocalNums(bid, valid);
        blockCache.set(bid, s);
      }
      return s;
    };
    for (const name of Array.from(valid)) {
      const assigns = rootAssigns.get(name) ?? [];
      if (!assigns.every((a) => isExprNumericWith(a.value, getNums(a.blockId), numericFnNames, enumNames))) {
        valid.delete(name);
        changed = true;
      }
    }
  }
  return valid;
}

/**
 * Greatest-fixpoint local variable type analysis for a `fn`, `view`, or `on` handler body.
 * Returns `"f64"` for provably numeric locals (unboxed SSA registers) and `"val"` for dynamic locals.
 */
export function inferBlockLocalTypes(
  ir: IrModule,
  paramNames: string[],
  body: Stmt[],
  allowDurableOverride = false,
  extraNumParams?: Set<string>,
  numericArrayNames?: Set<string>,
  simdEnv?: ReadonlyMap<string, string>,
  fnRetSimd?: ReadonlyMap<string, string>,
  ignoreDurables = false,
  resolvePropNumeric?: (e: Expr) => "num" | "num_array" | null,
): Map<string, "f64" | "val"> {
  const paramSet = new Set(paramNames);
  const durable = new Set<string>();
  if (!allowDurableOverride && !ignoreDurables) {
    for (const f of ir.fields) durable.add(f.name);
  }
  const assigned = new Map<string, Expr[]>();
  const nonNum = new Set<string>(paramNames);
  const rangeVars = new Set<string>();
  const allLocals = new Set<string>();

  const markDyn = (name: string) => {
    if (durable.has(name) || name === "_") return;
    allLocals.add(name);
    nonNum.add(name);
  };

  const scanPat = (pat: MatchPattern) => {
    if (pat.kind === "binding") markDyn(pat.name);
    else if (pat.kind === "record") for (const f of pat.fields) scanPat(f.pattern);
    else if (pat.kind === "list") {
      for (const it of pat.items) scanPat(it);
      if (pat.rest && pat.rest !== "_") markDyn(pat.rest);
    } else if (pat.kind === "or") for (const p of pat.patterns) scanPat(p);
  };

  const scanExpr = (e: Expr) => {
    switch (e.kind) {
      case "match":
        scanExpr(e.subject);
        for (const arm of e.arms) {
          scanPat(arm.pattern);
          if (arm.guard) scanExpr(arm.guard);
          scanStmts(arm.body);
        }
        break;
      case "lambda":
        for (const p of e.params) markDyn(p);
        scanExpr(e.body);
        break;
      case "pipe":
        scanExpr(e.left);
        if (e.stage.kind === "lambda") {
          for (const p of e.stage.params) markDyn(p);
          scanExpr(e.stage.body);
        } else if (e.stage.kind === "verb") {
          for (const a of e.stage.args) scanExpr(a);
          for (const na of e.stage.namedArgs) scanExpr(na.value);
        }
        break;
      case "transact":
      case "try_block":
      case "with_ctx":
      case "within":
      case "cd":
        scanStmts(e.body);
        break;
      case "concurrent_expr":
        for (const b of e.branches) scanExpr(b.expr);
        break;
      case "binary":
        scanExpr(e.left);
        scanExpr(e.right);
        break;
      case "unary":
      case "try":
      case "try_propagate":
      case "spread":
        scanExpr(e.expr);
        break;
      case "ternary":
        scanExpr(e.cond);
        scanExpr(e.thenExpr);
        scanExpr(e.elseExpr);
        break;
      case "call":
        scanExpr(e.callee);
        for (const a of e.args) scanExpr(a);
        for (const na of e.namedArgs) scanExpr(na.value);
        break;
      case "list":
        for (const it of e.items) scanExpr(it);
        break;
      case "record":
        for (const en of e.entries) scanExpr(en.value);
        break;
      case "struct_lit":
        for (const f of e.entries) scanExpr(f.value);
        break;
      case "struct_with":
        scanExpr(e.base);
        for (const f of e.entries) scanExpr(f.value);
        break;
      case "typed_array":
        if (e.sizeExpr) scanExpr(e.sizeExpr);
        if (e.fillExpr) scanExpr(e.fillExpr);
        if (e.capExpr) scanExpr(e.capExpr);
        break;
      case "prop":
        scanExpr(e.object);
        break;
      case "index":
        scanExpr(e.object);
        scanExpr(e.index);
        break;
      case "string":
      case "shell":
        for (const p of e.parts) if (p.kind === "expr") scanExpr(p.expr);
        break;
    }
  };

  const scanStmts = (stmts: Stmt[]) => {
    for (const s of stmts) {
      if (s.kind === "assign") {
        if (!durable.has(s.name) && !paramSet.has(s.name)) {
          allLocals.add(s.name);
          let list = assigned.get(s.name);
          if (!list) {
            list = [];
            assigned.set(s.name, list);
          }
          list.push(s.value);
        }
        scanExpr(s.value);
      } else if (s.kind === "index_assign") {
        scanExpr(s.target);
        scanExpr(s.index);
        scanExpr(s.value);
      } else if (s.kind === "for") {
        scanExpr(s.iterable);
        if (s.iterable.kind === "range") {
          if (!durable.has(s.iterVar) && s.iterVar !== "_") {
            allLocals.add(s.iterVar);
            rangeVars.add(s.iterVar);
          }
        } else {
          markDyn(s.iterVar);
        }
        scanStmts(s.body);
      } else if (s.kind === "if") {
        scanExpr(s.cond);
        scanStmts(s.thenBranch);
        scanStmts(s.elseBranch);
      } else if (s.kind === "return") {
        if (s.value) scanExpr(s.value);
      } else if (s.kind === "expr") {
        scanExpr(s.expr);
      } else if (s.kind === "emit") {
        for (const a of s.args) scanExpr(a);
      } else if (s.kind === "defer") {
        scanStmts(s.body);
      } else if (s.kind === "repeat") {
        if (s.until) scanExpr(s.until);
        if (s.max) scanExpr(s.max);
        if (s.args) for (const a of s.args) scanExpr(a);
        if (s.body) scanStmts(s.body);
        if (s.fallbackBlock) scanStmts(s.fallbackBlock);
      } else if (s.kind === "with_scope") {
        scanExpr(s.target);
        scanStmts(s.body);
      } else if (s.kind === "simulate") {
        if (s.seed) scanExpr(s.seed);
        scanStmts(s.body);
      } else if (s.kind === "gpu_batch") {
        scanStmts(s.body);
      } else if (s.kind === "until" || s.kind === "assert" || s.kind === "struct_inv_check") {
        scanExpr(s.cond);
        if (s.kind === "assert" && s.message) scanExpr(s.message);
      } else if (s.kind === "raise") {
        for (const a of s.args) scanExpr(a);
      } else if (s.kind === "rollback") {
        if (s.reason) scanExpr(s.reason);
      } else if (s.kind === "transition") {
        for (const a of s.target.args) scanExpr(a);
      }
    }
  };

  scanStmts(body);

  const numSet = new Set<string>(ignoreDurables ? [] : ir.numericRootVars);
  if (extraNumParams) {
    for (const p of extraNumParams) numSet.add(p);
  }
  for (const rv of rangeVars) {
    if (!nonNum.has(rv) && !assigned.has(rv)) numSet.add(rv);
  }
  for (const name of assigned.keys()) {
    if (!nonNum.has(name)) numSet.add(name);
  }
  let changed = true;
  while (changed) {
    changed = false;
    for (const [name, exprs] of assigned) {
      if (!numSet.has(name)) continue;
      if (exprs.length === 0 || !exprs.every((ex) => isExprNumericWith(ex, numSet, ir.numericFnNames, ir.enumNames, numericArrayNames, false, simdEnv, fnRetSimd, resolvePropNumeric))) {
        numSet.delete(name);
        changed = true;
      }
    }
  }

  const out = new Map<string, "f64" | "val">();
  for (const p of paramNames) out.set(p, "val");
  for (const name of allLocals) {
    if (paramSet.has(name)) continue;
    out.set(name, numSet.has(name) ? "f64" : "val");
  }
  return out;
}

/**
 * Cycle 60: Automatic non-escaping owned `u8[]` analysis for zero-copy `return buf.str()` move optimization.
 * Returns local variable names that are exclusively initialized via `u8[...]` and never escape or alias
 * anywhere in `stmts`, making `return buf.str()` mathematically safe to zero-copy wrap via `verin_tbuf_into_str`.
 */
export function collectNonEscapingOwnedU8Locals(
  paramNames: Iterable<string>,
  stmts: ReadonlyArray<Stmt>,
  durableNames?: ReadonlySet<string>,
): Set<string> {
  const paramSet = new Set(paramNames);
  const cands = new Set<string>();
  const disqualified = new Set<string>();
  let hasDefer = false;

  const isFreshU8 = (e: Expr): boolean => e.kind === "typed_array" && e.elemType === "u8" && !e.soa;

  const collectCands = (ss: ReadonlyArray<Stmt>) => {
    for (const s of ss) {
      if (s.kind === "defer") { hasDefer = true; return; }
      if (s.kind === "assign") {
        if (s.op === "=" && isFreshU8(s.value) && !paramSet.has(s.name) && !durableNames?.has(s.name)) {
          cands.add(s.name);
        } else {
          disqualified.add(s.name);
        }
      } else if (s.kind === "if") {
        collectCands(s.thenBranch);
        collectCands(s.elseBranch);
      } else if (s.kind === "for" || s.kind === "while") {
        if (s.kind === "for") disqualified.add(s.iterVar);
        collectCands(s.body);
      } else if (s.kind === "repeat") {
        if (s.body) collectCands(s.body);
        if (s.fallbackBlock) collectCands(s.fallbackBlock);
      } else if (s.kind === "match_stmt") {
        for (const a of s.arms) collectCands(a.body);
      }
    }
  };
  collectCands(stmts);
  if (hasDefer) return new Set();
  for (const d of disqualified) cands.delete(d);
  if (cands.size === 0) return cands;

  const isSafeStrCall = (e: Expr): string | null => {
    if (
      e.kind === "call" &&
      e.args.length === 0 &&
      e.namedArgs.length === 0 &&
      e.callee.kind === "prop" &&
      e.callee.prop === "str" &&
      e.callee.object.kind === "ident" &&
      cands.has(e.callee.object.name)
    ) {
      return e.callee.object.name;
    }
    return null;
  };

  const scanExpr = (e: Expr): void => {
    switch (e.kind) {
      case "ident":
        cands.delete(e.name);
        return;
      case "prop":
        if (e.prop === "len" && e.object.kind === "ident" && cands.has(e.object.name)) return;
        scanExpr(e.object);
        return;
      case "index":
        if (e.object.kind === "ident" && cands.has(e.object.name)) {
          if (e.index.kind === "range") {
            if (e.index.start) scanExpr(e.index.start);
            if (e.index.end) scanExpr(e.index.end);
          } else {
            scanExpr(e.index);
          }
          return;
        }
        scanExpr(e.object);
        if (e.index.kind === "range") {
          if (e.index.start) scanExpr(e.index.start);
          if (e.index.end) scanExpr(e.index.end);
        } else {
          scanExpr(e.index);
        }
        return;
      case "call": {
        // Allow SIMD buffer load/store methods (`v.store(buf, i)`, `v.store.part(buf, i, cnt)`, `T.load(buf, i)`, `T.load.pad(buf, i, ...)`)
        let safeBufArg0 = false;
        if (e.namedArgs.length === 0 && e.args.length >= 2 && e.args[0]!.kind === "ident" && cands.has(e.args[0]!.name)) {
          if (e.callee.kind === "prop") {
            const p = e.callee.prop;
            if (p === "store" && e.args.length === 2) safeBufArg0 = true;
            else if (p === "part" && e.callee.object.kind === "prop" && e.callee.object.prop === "store" && e.args.length === 3) safeBufArg0 = true;
            else if (p === "load" && e.args.length === 2 && e.callee.object.kind === "ident" && SIMD_VECTOR_TYPES.has(e.callee.object.name)) safeBufArg0 = true;
            else if (
              p === "pad" &&
              (e.args.length === 2 || e.args.length === 3) &&
              e.callee.object.kind === "prop" &&
              e.callee.object.prop === "load" &&
              e.callee.object.object.kind === "ident" &&
              SIMD_VECTOR_TYPES.has(e.callee.object.object.name)
            ) {
              safeBufArg0 = true;
            }
          }
        }
        scanExpr(e.callee);
        for (let i = 0; i < e.args.length; i++) {
          if (i === 0 && safeBufArg0) continue;
          scanExpr(e.args[i]!);
        }
        for (const na of e.namedArgs) scanExpr(na.value);
        return;
      }
      case "binary": scanExpr(e.left); scanExpr(e.right); return;
      case "unary": case "spread": case "try": case "try_propagate": scanExpr(e.expr); return;
      case "ternary": scanExpr(e.cond); scanExpr(e.thenExpr); scanExpr(e.elseExpr); return;
      case "if_expr": scanExpr(e.cond); scanExpr(e.thenExpr); scanExpr(e.elseExpr); return;
      case "list": for (const it of e.items) scanExpr(it); return;
      case "record": for (const en of e.entries) scanExpr(en.value); return;
      case "struct_lit": for (const en of e.entries) scanExpr(en.value); return;
      case "struct_with": scanExpr(e.base); for (const en of e.entries) scanExpr(en.value); return;
      case "typed_array":
        if (e.sizeExpr) scanExpr(e.sizeExpr);
        if (e.capExpr) scanExpr(e.capExpr);
        if (e.fillExpr) scanExpr(e.fillExpr);
        return;
      case "string":
      case "shell":
        for (const pt of e.parts) if (pt.kind === "expr") scanExpr(pt.expr);
        return;
      case "pipe":
        scanExpr(e.left);
        if (e.stage.kind === "verb") {
          for (const a of e.stage.args) scanExpr(a);
          for (const na of e.stage.namedArgs) scanExpr(na.value);
        } else if (e.stage.kind === "lambda") {
          scanExpr(e.stage.body);
        }
        return;
      case "lambda": scanExpr(e.body); return;
      case "quantifier": scanExpr(e.domain); scanExpr(e.body); return;
      case "match":
        scanExpr(e.subject);
        for (const arm of e.arms) {
          if (arm.guard) scanExpr(arm.guard);
          scanStmts(arm.body, false, false);
        }
        return;
      case "transact":
      case "try_block":
      case "with_ctx":
      case "within":
      case "cd":
        scanStmts(e.body, false, false);
        return;
      case "concurrent_expr":
        for (const b of e.branches) scanExpr(b.expr);
        return;
      default:
        return;
    }
  };

  const scanStmts = (ss: ReadonlyArray<Stmt>, allowReturnMove: boolean, isTopLevel: boolean): void => {
    for (let idx = 0; idx < ss.length; idx++) {
      const s = ss[idx]!;
      switch (s.kind) {
        case "assign": scanExpr(s.value); break;
        case "var": scanExpr(s.decl.init); break;
        case "index_assign":
          if (!(s.target.kind === "ident" && cands.has(s.target.name))) scanExpr(s.target);
          scanExpr(s.index);
          scanExpr(s.value);
          break;
        case "expr":
          if (isTopLevel && allowReturnMove && idx === ss.length - 1 && isSafeStrCall(s.expr) !== null) break;
          scanExpr(s.expr);
          break;
        case "return":
          if (s.value) {
            if (allowReturnMove && isSafeStrCall(s.value) !== null) break;
            scanExpr(s.value);
          }
          break;
        case "if":
          scanExpr(s.cond);
          scanStmts(s.thenBranch, allowReturnMove, false);
          scanStmts(s.elseBranch, allowReturnMove, false);
          break;
        case "for":
          scanExpr(s.iterable);
          scanStmts(s.body, allowReturnMove, false);
          break;
        case "while":
          scanExpr(s.cond);
          scanStmts(s.body, allowReturnMove, false);
          break;
        case "repeat":
          if (s.until) scanExpr(s.until);
          if (s.body) scanStmts(s.body, allowReturnMove, false);
          if (s.fallbackBlock) scanStmts(s.fallbackBlock, allowReturnMove, false);
          break;
        case "until": scanExpr(s.cond); break;
        case "emit": for (const a of s.args) scanExpr(a); break;
        case "transition": for (const a of s.target.args) scanExpr(a); break;
        case "assert": scanExpr(s.cond); break;
        case "struct_inv_check": scanExpr(s.cond); break;
        case "match_stmt":
          scanExpr(s.subject);
          for (const arm of s.arms) {
            if (arm.guard) scanExpr(arm.guard);
            scanStmts(arm.body, allowReturnMove, false);
          }
          break;
        default:
          break;
      }
    }
  };
  scanStmts(stmts, true, true);
  return cands;
}

const READONLY_BYTES_METHODS = new Set([
  "u16be", "u16le", "u24be", "u24le", "u32be", "u32le", "u64be", "u64le",
  "i16be", "i16le", "i32be", "i32le", "f32be", "f32le", "f64be", "f64le",
]);

/**
 * Cycle 61: Automatic non-escaping read-only `b = bytes(expr)` view analysis.
 * Returns local variable names exclusively assigned `bytes(arg)` and ONLY read via `.len`, `b[i]`,
 * endian readers (`b.u32le(...)`), or SIMD loads (`T.load(b, i)` / `T.load.pad(b, i, ...)`).
 * Backends automatically lower `b = bytes(arg)` to O(1) zero-copy `verin_tbuf_view_str` when `arg` is a `str`!
 */
export function collectReadOnlyBytesViewLocals(
  paramNames: Iterable<string>,
  stmts: ReadonlyArray<Stmt>,
  durableNames?: ReadonlySet<string>,
): Set<string> {
  const paramSet = new Set(paramNames);
  const cands = new Set<string>();
  const disqualified = new Set<string>();

  const isBytesCtor = (e: Expr): boolean =>
    e.kind === "call" &&
    e.callee.kind === "ident" &&
    e.callee.name === "bytes" &&
    e.args.length === 1 &&
    e.namedArgs.length === 0;

  const collectCands = (ss: ReadonlyArray<Stmt>) => {
    for (const s of ss) {
      if (s.kind === "assign") {
        if (s.op === "=" && isBytesCtor(s.value) && !paramSet.has(s.name) && !durableNames?.has(s.name)) {
          cands.add(s.name);
        } else {
          disqualified.add(s.name);
        }
      } else if (s.kind === "if") {
        collectCands(s.thenBranch);
        collectCands(s.elseBranch);
      } else if (s.kind === "for" || s.kind === "while") {
        if (s.kind === "for") disqualified.add(s.iterVar);
        collectCands(s.body);
      } else if (s.kind === "repeat") {
        if (s.body) collectCands(s.body);
        if (s.fallbackBlock) collectCands(s.fallbackBlock);
      } else if (s.kind === "match_stmt") {
        for (const a of s.arms) collectCands(a.body);
      } else if (s.kind === "defer") {
        collectCands(s.body);
      }
    }
  };
  collectCands(stmts);
  for (const d of disqualified) cands.delete(d);
  if (cands.size === 0) return cands;

  const scanExpr = (e: Expr): void => {
    switch (e.kind) {
      case "ident":
        cands.delete(e.name);
        return;
      case "prop":
        if (e.prop === "len" && e.object.kind === "ident" && cands.has(e.object.name)) return;
        scanExpr(e.object);
        return;
      case "index":
        if (e.object.kind === "ident" && cands.has(e.object.name)) {
          if (e.index.kind === "range") {
            if (e.index.start) scanExpr(e.index.start);
            if (e.index.end) scanExpr(e.index.end);
          } else {
            scanExpr(e.index);
          }
          return;
        }
        scanExpr(e.object);
        if (e.index.kind === "range") {
          if (e.index.start) scanExpr(e.index.start);
          if (e.index.end) scanExpr(e.index.end);
        } else {
          scanExpr(e.index);
        }
        return;
      case "call": {
        // Read-only endian readers (`b.u32le(i)`, etc.)
        if (
          e.namedArgs.length === 0 &&
          e.args.length === 1 &&
          e.callee.kind === "prop" &&
          READONLY_BYTES_METHODS.has(e.callee.prop) &&
          e.callee.object.kind === "ident" &&
          cands.has(e.callee.object.name)
        ) {
          scanExpr(e.args[0]!);
          return;
        }
        // Read-only SIMD loads (`T.load(b, i)` / `T.load.pad(b, i, ...)`)
        let safeLoadArg0 = false;
        if (e.namedArgs.length === 0 && e.args.length >= 2 && e.args[0]!.kind === "ident" && cands.has(e.args[0]!.name)) {
          if (e.callee.kind === "prop") {
            const p = e.callee.prop;
            if (p === "load" && e.args.length === 2 && e.callee.object.kind === "ident" && SIMD_VECTOR_TYPES.has(e.callee.object.name)) {
              safeLoadArg0 = true;
            } else if (
              p === "pad" &&
              (e.args.length === 2 || e.args.length === 3) &&
              e.callee.object.kind === "prop" &&
              e.callee.object.prop === "load" &&
              e.callee.object.object.kind === "ident" &&
              SIMD_VECTOR_TYPES.has(e.callee.object.object.name)
            ) {
              safeLoadArg0 = true;
            }
          }
        }
        scanExpr(e.callee);
        for (let i = 0; i < e.args.length; i++) {
          if (i === 0 && safeLoadArg0) continue;
          scanExpr(e.args[i]!);
        }
        for (const na of e.namedArgs) scanExpr(na.value);
        return;
      }
      case "binary": scanExpr(e.left); scanExpr(e.right); return;
      case "unary": case "spread": case "try": case "try_propagate": scanExpr(e.expr); return;
      case "ternary": scanExpr(e.cond); scanExpr(e.thenExpr); scanExpr(e.elseExpr); return;
      case "if_expr": scanExpr(e.cond); scanExpr(e.thenExpr); scanExpr(e.elseExpr); return;
      case "list": for (const it of e.items) scanExpr(it); return;
      case "record": for (const en of e.entries) scanExpr(en.value); return;
      case "struct_lit": for (const en of e.entries) scanExpr(en.value); return;
      case "struct_with": scanExpr(e.base); for (const en of e.entries) scanExpr(en.value); return;
      case "typed_array":
        if (e.sizeExpr) scanExpr(e.sizeExpr);
        if (e.capExpr) scanExpr(e.capExpr);
        if (e.fillExpr) scanExpr(e.fillExpr);
        return;
      case "string":
      case "shell":
        for (const pt of e.parts) if (pt.kind === "expr") scanExpr(pt.expr);
        return;
      case "pipe":
        scanExpr(e.left);
        if (e.stage.kind === "verb") {
          for (const a of e.stage.args) scanExpr(a);
          for (const na of e.stage.namedArgs) scanExpr(na.value);
        } else if (e.stage.kind === "lambda") {
          scanExpr(e.stage.body);
        }
        return;
      case "lambda": scanExpr(e.body); return;
      case "quantifier": scanExpr(e.domain); scanExpr(e.body); return;
      case "match":
        scanExpr(e.subject);
        for (const arm of e.arms) {
          if (arm.guard) scanExpr(arm.guard);
          scanStmts(arm.body);
        }
        return;
      case "transact":
      case "try_block":
      case "with_ctx":
      case "within":
      case "cd":
        scanStmts(e.body);
        return;
      case "concurrent_expr":
        for (const b of e.branches) scanExpr(b.expr);
        return;
      default:
        return;
    }
  };

  const scanStmts = (ss: ReadonlyArray<Stmt>): void => {
    for (const s of ss) {
      switch (s.kind) {
        case "assign": scanExpr(s.value); break;
        case "var": scanExpr(s.decl.init); break;
        case "index_assign":
          scanExpr(s.target); // Any index_assign to `b[i] = ...` disqualifies `b`!
          scanExpr(s.index);
          scanExpr(s.value);
          break;
        case "expr": scanExpr(s.expr); break;
        case "return": if (s.value) scanExpr(s.value); break;
        case "if": scanExpr(s.cond); scanStmts(s.thenBranch); scanStmts(s.elseBranch); break;
        case "for": scanExpr(s.iterable); scanStmts(s.body); break;
        case "while": scanExpr(s.cond); scanStmts(s.body); break;
        case "repeat":
          if (s.until) scanExpr(s.until);
          if (s.body) scanStmts(s.body);
          if (s.fallbackBlock) scanStmts(s.fallbackBlock);
          break;
        case "until": scanExpr(s.cond); break;
        case "defer": scanStmts(s.body); break;
        case "emit": for (const a of s.args) scanExpr(a); break;
        case "transition": for (const a of s.target.args) scanExpr(a); break;
        case "assert": scanExpr(s.cond); break;
        case "struct_inv_check": scanExpr(s.cond); break;
        case "match_stmt":
          scanExpr(s.subject);
          for (const arm of s.arms) {
            if (arm.guard) scanExpr(arm.guard);
            scanStmts(arm.body);
          }
          break;
        default:
          break;
      }
    }
  };
  scanStmts(stmts);
  return cands;
}

/**
 * Cycle 64: Automatic static full-overwrite proof for `out = u8[lenExpr]` local buffers.
 * Proves that along every path from `out = u8[lenExpr]` to any read/escape/return of `out`,
 * every byte `[0, lenExpr)` is unconditionally overwritten before being observed.
 * Backends automatically lower proven allocations to `verin_tbuf_new_uninit_u8` (skipping the
 * redundant zero-fill `memset` while still zeroing the 64B SIMD guard slack + NUL byte).
 */
export function collectFullOverwriteU8Locals(
  paramNames: Iterable<string>,
  stmts: ReadonlyArray<Stmt>,
  durableNames?: ReadonlySet<string>,
  simdEnv?: ReadonlyMap<string, string>,
): Set<string> {
  const paramSet = new Set(paramNames);
  const assignCounts = new Map<string, number>();
  const countAll = (ss: ReadonlyArray<Stmt>) => {
    for (const s of ss) {
      if (s.kind === "assign") {
        assignCounts.set(s.name, (assignCounts.get(s.name) ?? 0) + 1);
      } else if (s.kind === "var") {
        assignCounts.set(s.decl.name, (assignCounts.get(s.decl.name) ?? 0) + 2);
      } else if (s.kind === "if") {
        countAll(s.thenBranch);
        countAll(s.elseBranch);
      } else if (s.kind === "for" || s.kind === "while") {
        if (s.kind === "for" && s.iterVar !== "_") {
          assignCounts.set(s.iterVar, (assignCounts.get(s.iterVar) ?? 0) + 2);
        }
        countAll(s.body);
      } else if (s.kind === "repeat") {
        if (s.body) countAll(s.body);
        if (s.fallbackBlock) countAll(s.fallbackBlock);
      } else if (s.kind === "match_stmt") {
        for (const a of s.arms) countAll(a.body);
      } else if (s.kind === "defer") {
        countAll(s.body);
      }
    }
  };
  countAll(stmts);

  const exprMentions = (e: Expr, target: string, allowLenProp = false): boolean => {
    switch (e.kind) {
      case "ident":
        return e.name === target;
      case "prop":
        if (allowLenProp && e.prop === "len" && e.object.kind === "ident" && e.object.name === target) return false;
        return exprMentions(e.object, target, allowLenProp);
      case "index":
        return (
          exprMentions(e.object, target, allowLenProp) ||
          (e.index.kind === "range"
            ? (e.index.start ? exprMentions(e.index.start, target, allowLenProp) : false) ||
              (e.index.end ? exprMentions(e.index.end, target, allowLenProp) : false)
            : exprMentions(e.index, target, allowLenProp))
        );
      case "binary":
        return exprMentions(e.left, target, allowLenProp) || exprMentions(e.right, target, allowLenProp);
      case "unary":
      case "spread":
      case "try":
      case "try_propagate":
        return exprMentions(e.expr, target, allowLenProp);
      case "ternary":
      case "if_expr":
        return (
          exprMentions(e.cond, target, allowLenProp) ||
          exprMentions(e.thenExpr, target, allowLenProp) ||
          exprMentions(e.elseExpr, target, allowLenProp)
        );
      case "call":
        return (
          exprMentions(e.callee, target, allowLenProp) ||
          e.args.some((a) => exprMentions(a, target, allowLenProp)) ||
          e.namedArgs.some((na) => exprMentions(na.value, target, allowLenProp))
        );
      case "list":
        return e.items.some((it) => exprMentions(it, target, allowLenProp));
      case "record":
      case "struct_lit":
        return e.entries.some((en) => exprMentions(en.value, target, allowLenProp));
      case "struct_with":
        return exprMentions(e.base, target, allowLenProp) || e.entries.some((en) => exprMentions(en.value, target, allowLenProp));
      case "typed_array":
        return (
          (e.sizeExpr ? exprMentions(e.sizeExpr, target, allowLenProp) : false) ||
          (e.capExpr ? exprMentions(e.capExpr, target, allowLenProp) : false) ||
          (e.fillExpr ? exprMentions(e.fillExpr, target, allowLenProp) : false)
        );
      case "string":
      case "shell":
        return e.parts.some((pt) => pt.kind === "expr" && exprMentions(pt.expr, target, allowLenProp));
      case "pipe":
        return (
          exprMentions(e.left, target, allowLenProp) ||
          (e.stage.kind === "verb"
            ? e.stage.args.some((a) => exprMentions(a, target, allowLenProp)) ||
              e.stage.namedArgs.some((na) => exprMentions(na.value, target, allowLenProp))
            : e.stage.kind === "lambda"
              ? exprMentions(e.stage.body, target, allowLenProp)
              : false)
        );
      case "lambda":
        return exprMentions(e.body, target, allowLenProp);
      case "quantifier":
        return exprMentions(e.domain, target, allowLenProp) || exprMentions(e.body, target, allowLenProp);
      case "match":
        return (
          exprMentions(e.subject, target, allowLenProp) ||
          e.arms.some((a) => (a.guard ? exprMentions(a.guard, target, allowLenProp) : false) || stmtsMention(a.body, target, allowLenProp))
        );
      case "transact":
      case "try_block":
      case "with_ctx":
      case "within":
      case "cd":
        return stmtsMention(e.body, target, allowLenProp);
      case "concurrent_expr":
        return e.branches.some((b) => exprMentions(b.expr, target, allowLenProp));
      default:
        return false;
    }
  };

  const stmtsMention = (ss: ReadonlyArray<Stmt>, target: string, allowLenProp = false): boolean => {
    for (const s of ss) {
      switch (s.kind) {
        case "assign":
          if (s.name === target || exprMentions(s.value, target, allowLenProp)) return true;
          break;
        case "var":
          if (s.decl.name === target || exprMentions(s.decl.init, target, allowLenProp)) return true;
          break;
        case "index_assign":
          if (
            exprMentions(s.target, target, allowLenProp) ||
            exprMentions(s.index, target, allowLenProp) ||
            exprMentions(s.value, target, allowLenProp)
          ) {
            return true;
          }
          break;
        case "expr":
          if (exprMentions(s.expr, target, allowLenProp)) return true;
          break;
        case "return":
          if (s.value && exprMentions(s.value, target, allowLenProp)) return true;
          break;
        case "if":
          if (
            exprMentions(s.cond, target, allowLenProp) ||
            stmtsMention(s.thenBranch, target, allowLenProp) ||
            stmtsMention(s.elseBranch, target, allowLenProp)
          ) {
            return true;
          }
          break;
        case "for":
          if (exprMentions(s.iterable, target, allowLenProp) || stmtsMention(s.body, target, allowLenProp)) return true;
          break;
        case "while":
          if (exprMentions(s.cond, target, allowLenProp) || stmtsMention(s.body, target, allowLenProp)) return true;
          break;
        case "repeat":
          if (
            (s.until && exprMentions(s.until, target, allowLenProp)) ||
            (s.body && stmtsMention(s.body, target, allowLenProp)) ||
            (s.fallbackBlock && stmtsMention(s.fallbackBlock, target, allowLenProp))
          ) {
            return true;
          }
          break;
        case "until":
        case "assert":
        case "struct_inv_check":
          if (exprMentions(s.cond, target, allowLenProp)) return true;
          break;
        case "defer":
          if (stmtsMention(s.body, target, allowLenProp)) return true;
          break;
        case "emit":
          if (s.args.some((a) => exprMentions(a, target, allowLenProp))) return true;
          break;
        case "transition":
          if (s.target.args.some((a) => exprMentions(a, target, allowLenProp))) return true;
          break;
        case "match_stmt":
          if (
            exprMentions(s.subject, target, allowLenProp) ||
            s.arms.some((a) => (a.guard ? exprMentions(a.guard, target, allowLenProp) : false) || stmtsMention(a.body, target, allowLenProp))
          ) {
            return true;
          }
          break;
      }
    }
    return false;
  };

  const stmtsAssign = (ss: ReadonlyArray<Stmt>, target: string): boolean => {
    for (const s of ss) {
      if (s.kind === "assign" && s.name === target) return true;
      if (s.kind === "var" && s.decl.name === target) return true;
      if (s.kind === "if" && (stmtsAssign(s.thenBranch, target) || stmtsAssign(s.elseBranch, target))) return true;
      if ((s.kind === "for" || s.kind === "while") && (stmtsAssign(s.body, target) || (s.kind === "for" && s.iterVar === target))) return true;
      if (s.kind === "repeat" && ((s.body && stmtsAssign(s.body, target)) || (s.fallbackBlock && stmtsAssign(s.fallbackBlock, target)))) return true;
      if (s.kind === "match_stmt" && s.arms.some((a) => stmtsAssign(a.body, target))) return true;
    }
    return false;
  };

  const inferSimdU8Bytes = (e: Expr): number => {
    if (e.kind === "ident") {
      const t = simdEnv?.get(e.name);
      if (t === "u8x16" || t === "i8x16") return 16;
      if (t === "u8x32" || t === "i8x32") return 32;
      if (t === "u8x64" || t === "i8x64") return 64;
      return 0;
    }
    if (e.kind === "prop") {
      if (e.prop === "lo" || e.prop === "hi") {
        const w = inferSimdU8Bytes(e.object);
        return w >= 32 ? w >> 1 : 0;
      }
      return 0;
    }
    if (e.kind === "binary") {
      if (e.op === "+" || e.op === "-" || e.op === "*") {
        const wl = inferSimdU8Bytes(e.left);
        const wr = inferSimdU8Bytes(e.right);
        return wl > 0 && wl === wr ? wl : 0;
      }
      return 0;
    }
    if (e.kind === "call" && e.callee.kind === "prop") {
      const p = e.callee.prop;
      const obj = e.callee.object;
      if (p === "select" && e.args.length === 2) {
        const wa = inferSimdU8Bytes(e.args[0]!);
        const wb = inferSimdU8Bytes(e.args[1]!);
        return wa > 0 && wa === wb ? wa : 0;
      }
      if (obj.kind === "ident") {
        if (obj.name === "u8x16" || obj.name === "i8x16") return 16;
        if (obj.name === "u8x32" || obj.name === "i8x32") return 32;
        if (obj.name === "u8x64" || obj.name === "i8x64") return 64;
      }
      if (obj.kind === "prop" && obj.prop === "as") {
        if (p === "u8x16" || p === "i8x16") return 16;
        if (p === "u8x32" || p === "i8x32") return 32;
        if (p === "u8x64" || p === "i8x64") return 64;
      }
      if (obj.kind === "prop" && obj.prop === "load" && obj.object.kind === "ident") {
        if (obj.object.name === "u8x16" || obj.object.name === "i8x16") return 16;
        if (obj.object.name === "u8x32" || obj.object.name === "i8x32") return 32;
        if (obj.object.name === "u8x64" || obj.object.name === "i8x64") return 64;
      }
      if (obj.kind === "prop" && (obj.prop === "zip" || obj.prop === "unzip" || obj.prop === "shr" || obj.prop === "add" || obj.prop === "sub" || obj.prop === "aes")) {
        return inferSimdU8Bytes(obj.object);
      }
      if (p === "and" || p === "or" || p === "xor" || p === "not" || p === "shl" || p === "shr" || p === "swizzle") {
        return inferSimdU8Bytes(obj);
      }
    }
    return 0;
  };

  const matchScaledVar = (e: Expr, vName: string, scale: number): boolean => {
    if (scale === 1) return e.kind === "ident" && e.name === vName;
    if (e.kind === "binary" && e.op === "*") {
      if (e.left.kind === "ident" && e.left.name === vName && e.right.kind === "int" && e.right.value === scale) return true;
      if (e.right.kind === "ident" && e.right.name === vName && e.left.kind === "int" && e.left.value === scale) return true;
    }
    return false;
  };

  const matchRelOff = (e: Expr, curVar: string, scale: number, outVar: string | null): number | null => {
    if (matchScaledVar(e, curVar, scale)) return 0;
    if (outVar !== null && e.kind === "ident" && e.name === outVar) return 0;
    if (e.kind === "binary" && e.op === "+") {
      if (e.right.kind === "int" && Number.isInteger(e.right.value) && e.right.value >= 0) {
        if (matchScaledVar(e.left, curVar, scale)) return Math.trunc(e.right.value);
        if (outVar !== null && e.left.kind === "ident" && e.left.name === outVar) return Math.trunc(e.right.value);
      }
      if (e.left.kind === "int" && Number.isInteger(e.left.value) && e.left.value >= 0) {
        if (matchScaledVar(e.right, curVar, scale)) return Math.trunc(e.left.value);
        if (outVar !== null && e.right.kind === "ident" && e.right.name === outVar) return Math.trunc(e.left.value);
      }
    }
    return null;
  };

  const matchDesugaredWhile = (s: Stmt): { cond: Expr; bodyRest: Stmt[] } | null => {
    if (
      s.kind === "for" &&
      s.iterable.kind === "range" &&
      s.noFuelHoist &&
      s.iterVar === "_" &&
      s.body.length >= 2 &&
      s.body[0]?.kind === "if" &&
      s.body[0].thenBranch.length === 1 &&
      s.body[0].thenBranch[0]?.kind === "break" &&
      s.body[0].elseBranch.length === 0 &&
      s.body[0].cond.kind === "unary" &&
      s.body[0].cond.op === "!"
    ) {
      return { cond: s.body[0].cond.expr, bodyRest: s.body.slice(1) };
    }
    return null;
  };

  const matchVarPlusKLe = (cond: Expr, curVar: string): { k: number; bound: Expr } | null => {
    if (cond.kind !== "binary" || cond.op !== "<=") return null;
    const lhs = cond.left;
    if (lhs.kind === "binary" && lhs.op === "+") {
      if (lhs.left.kind === "ident" && lhs.left.name === curVar && lhs.right.kind === "int" && Number.isInteger(lhs.right.value) && lhs.right.value >= 1) {
        return { k: Math.trunc(lhs.right.value), bound: cond.right };
      }
      if (lhs.right.kind === "ident" && lhs.right.name === curVar && lhs.left.kind === "int" && Number.isInteger(lhs.left.value) && lhs.left.value >= 1) {
        return { k: Math.trunc(lhs.left.value), bound: cond.right };
      }
    }
    return null;
  };

  const matchVarLt = (cond: Expr, curVar: string): Expr | null => {
    if (cond.kind === "binary" && cond.op === "<" && cond.left.kind === "ident" && cond.left.name === curVar) {
      return cond.right;
    }
    return null;
  };

  const intervalsCover = (intervals: Array<[number, number]>, targetLen: number): boolean => {
    if (targetLen <= 0) return true;
    intervals.sort((a, b) => a[0] - b[0]);
    let reach = 0;
    for (const [lo, hi] of intervals) {
      if (lo > reach) return false;
      if (hi > reach) reach = hi;
      if (reach >= targetLen) return true;
    }
    return reach >= targetLen;
  };

  const verifyStepBlock = (
    body: ReadonlyArray<Stmt>,
    bufName: string,
    lenVar: string,
    curVar: string,
    scale: number,
    outVar: string | null,
    expectedStep: number,
  ): boolean => {
    if (expectedStep <= 0) return false;
    // Collect trailing step updates (curVar += expectedStep, optionally outVar += expectedStep * scale)
    let curStepSeen = false;
    let outStepSeen = outVar === null;
    let stopIdx = body.length;
    for (let i = body.length - 1; i >= 0; i--) {
      const st = body[i]!;
      if (
        st.kind === "assign" &&
        st.op === "+=" &&
        st.value.kind === "int" &&
        Number.isInteger(st.value.value)
      ) {
        if (!curStepSeen && st.name === curVar && st.value.value === expectedStep) {
          curStepSeen = true;
          stopIdx = i;
          continue;
        }
        if (!outStepSeen && outVar !== null && st.name === outVar && st.value.value === expectedStep * scale) {
          outStepSeen = true;
          stopIdx = i;
          continue;
        }
      }
      break;
    }
    if (!curStepSeen || !outStepSeen) return false;

    const intervals: Array<[number, number]> = [];
    for (let i = 0; i < stopIdx; i++) {
      const st = body[i]!;
      if (st.kind === "break" || st.kind === "continue" || st.kind === "for" || st.kind === "while" || st.kind === "repeat" || st.kind === "match_stmt") {
        return false;
      }
      if (st.kind === "assign") {
        if (st.name === bufName || st.name === lenVar || st.name === curVar || (outVar !== null && st.name === outVar)) return false;
        if (exprMentions(st.value, bufName, true)) return false;
      } else if (st.kind === "var") {
        if (st.decl.name === bufName || st.decl.name === lenVar || st.decl.name === curVar || (outVar !== null && st.decl.name === outVar)) return false;
        if (exprMentions(st.decl.init, bufName, true)) return false;
      } else if (st.kind === "index_assign") {
        if (exprMentions(st.value, bufName, true) || exprMentions(st.index, bufName, true)) return false;
        if (st.target.kind === "ident" && st.target.name === bufName) {
          const off = matchRelOff(st.index, curVar, scale, outVar);
          if (off !== null) intervals.push([off, off + 1]);
        } else if (exprMentions(st.target, bufName, true)) {
          return false;
        }
      } else if (st.kind === "expr") {
        // Check `vec.store(bufName, off)`
        const e = st.expr;
        if (
          e.kind === "call" &&
          e.namedArgs.length === 0 &&
          e.args.length === 2 &&
          e.callee.kind === "prop" &&
          e.callee.prop === "store" &&
          e.args[0]!.kind === "ident" &&
          e.args[0]!.name === bufName
        ) {
          if (exprMentions(e.callee.object, bufName, true) || exprMentions(e.args[1]!, bufName, true)) return false;
          const w = inferSimdU8Bytes(e.callee.object);
          const off = matchRelOff(e.args[1]!, curVar, scale, outVar);
          if (w > 0 && off !== null) intervals.push([off, off + w]);
        } else if (exprMentions(e, bufName, true)) {
          return false;
        }
      } else if (st.kind === "return") {
        // Early return is safe iff it does not observe `bufName`
        if (st.value && exprMentions(st.value, bufName, false)) return false;
      } else if (st.kind === "if") {
        // Allow pure guard `if cond { return ... }` without touching buf/cursors
        if (exprMentions(st.cond, bufName, true)) return false;
        if (stmtsMention(st.thenBranch, bufName, false) || stmtsMention(st.elseBranch, bufName, false)) return false;
        if (
          stmtsAssign(st.thenBranch, curVar) ||
          stmtsAssign(st.elseBranch, curVar) ||
          stmtsAssign(st.thenBranch, lenVar) ||
          stmtsAssign(st.elseBranch, lenVar) ||
          (outVar !== null && (stmtsAssign(st.thenBranch, outVar) || stmtsAssign(st.elseBranch, outVar)))
        ) {
          return false;
        }
        // Must not break/continue inside
        const hasCtrl = (xs: ReadonlyArray<Stmt>): boolean =>
          xs.some(
            (x) =>
              x.kind === "break" ||
              x.kind === "continue" ||
              (x.kind === "if" && (hasCtrl(x.thenBranch) || hasCtrl(x.elseBranch))),
          );
        if (hasCtrl(st.thenBranch) || hasCtrl(st.elseBranch)) return false;
      } else {
        if (stmtsMention([st], bufName, false)) return false;
      }
    }
    return intervalsCover(intervals, expectedStep * scale);
  };

  type TrackState = {
    curVar: string | null;
    outVar: string | null;
    curAtZero: boolean;
    maxRem: number;
    covered: boolean;
    tailDone: boolean;
    terminated: boolean;
    ok: boolean;
  };

  const walkBlock = (
    ss: ReadonlyArray<Stmt>,
    startIdx: number,
    bufName: string,
    lenVar: string,
    scale: number,
    tailConst: number,
    init: TrackState,
  ): TrackState => {
    const st: TrackState = { ...init };
    for (let idx = startIdx; idx < ss.length; idx++) {
      if (!st.ok || st.terminated) return st;
      if (st.covered && st.tailDone) return st;
      const s = ss[idx]!;
      if (st.covered && !st.tailDone) {
        if (
          s.kind === "expr" &&
          s.expr.kind === "call" &&
          s.expr.namedArgs.length === 0 &&
          s.expr.args.length === 2 &&
          s.expr.callee.kind === "prop" &&
          s.expr.callee.prop === "store" &&
          s.expr.args[0]!.kind === "ident" &&
          s.expr.args[0]!.name === bufName &&
          s.expr.args[1]!.kind === "ident" &&
          s.expr.args[1]!.name === lenVar &&
          !exprMentions(s.expr.callee.object, bufName, true) &&
          inferSimdU8Bytes(s.expr.callee.object) === tailConst
        ) {
          st.tailDone = true;
          return st;
        }
        if (s.kind === "return") {
          if (s.value && exprMentions(s.value, bufName, false)) { st.ok = false; return st; }
          st.terminated = true;
          return st;
        }
        if (stmtsMention([s], bufName, false) || stmtsAssign([s], lenVar)) {
          st.ok = false;
          return st;
        }
        continue;
      }
      if (s.kind === "assign") {
        if (s.name === bufName || s.name === lenVar) { st.ok = false; return st; }
        if (exprMentions(s.value, bufName, true)) { st.ok = false; return st; }
        if (s.op === "=" && s.value.kind === "int" && s.value.value === 0) {
          if (st.curVar === null) {
            st.curVar = s.name;
            st.outVar = null;
            st.curAtZero = true;
            st.maxRem = Infinity;
            continue;
          }
          if (st.curVar === s.name) {
            // Re-zeroing curVar is safe (still covered [0, 0))
            st.outVar = null;
            st.curAtZero = true;
            st.maxRem = Infinity;
            continue;
          }
          if (st.curAtZero && st.outVar === null) {
            st.outVar = s.name;
            continue;
          }
        }
        if (st.curVar !== null && s.op === "=" && matchScaledVar(s.value, st.curVar, scale) && s.name !== st.curVar) {
          st.outVar = s.name;
          continue;
        }
        if (s.name === st.curVar || (st.outVar !== null && s.name === st.outVar)) {
          st.ok = false;
          return st;
        }
        continue;
      }
      if (s.kind === "var") {
        if (s.decl.name === bufName || s.decl.name === lenVar || s.decl.name === st.curVar || (st.outVar !== null && s.decl.name === st.outVar)) {
          st.ok = false;
          return st;
        }
        if (exprMentions(s.decl.init, bufName, true)) { st.ok = false; return st; }
        continue;
      }
      if (s.kind === "return") {
        // Reaching return while !covered is only safe if return value does not mention bufName
        if (s.value && exprMentions(s.value, bufName, false)) { st.ok = false; return st; }
        st.terminated = true;
        return st;
      }
      const wh = matchDesugaredWhile(s);
      if (wh && st.curVar !== null) {
        if (exprMentions(wh.cond, bufName, true)) { st.ok = false; return st; }
        const plusK = matchVarPlusKLe(wh.cond, st.curVar);
        if (plusK) {
          if (verifyStepBlock(wh.bodyRest, bufName, lenVar, st.curVar, scale, st.outVar, plusK.k)) {
            st.curAtZero = false;
            if (plusK.bound.kind === "ident" && plusK.bound.name === lenVar) {
              st.maxRem = Math.min(st.maxRem, plusK.k - 1);
            }
            continue;
          }
          st.ok = false;
          return st;
        }
        const ltBound = matchVarLt(wh.cond, st.curVar);
        if (ltBound) {
          if (verifyStepBlock(wh.bodyRest, bufName, lenVar, st.curVar, scale, st.outVar, 1)) {
            st.curAtZero = false;
            if (ltBound.kind === "ident" && ltBound.name === lenVar) {
              st.covered = true;
              st.maxRem = 0;
            }
            continue;
          }
          st.ok = false;
          return st;
        }
        st.ok = false;
        return st;
      }
      // `for k in 0..lenVar { ...; bufName[k] = ... }` (scale === 1)
      if (
        s.kind === "for" &&
        !s.noFuelHoist &&
        scale === 1 &&
        s.iterable.kind === "range" &&
        !s.iterable.inclusive &&
        s.iterable.start.kind === "int" &&
        s.iterable.start.value === 0 &&
        s.iterable.end.kind === "ident" &&
        s.iterable.end.name === lenVar &&
        s.iterVar !== "_"
      ) {
        let wroteIter = false;
        let badFor = false;
        for (const bs of s.body) {
          if (bs.kind === "break" || bs.kind === "continue" || bs.kind === "for" || bs.kind === "while" || bs.kind === "repeat" || bs.kind === "match_stmt") {
            badFor = true;
            break;
          }
          if (bs.kind === "index_assign") {
            if (exprMentions(bs.value, bufName, true) || exprMentions(bs.index, bufName, true)) { badFor = true; break; }
            if (bs.target.kind === "ident" && bs.target.name === bufName && bs.index.kind === "ident" && bs.index.name === s.iterVar) {
              wroteIter = true;
            } else if (exprMentions(bs.target, bufName, true)) {
              badFor = true;
              break;
            }
          } else if (bs.kind === "assign") {
            if (bs.name === bufName || bs.name === lenVar || bs.name === s.iterVar || exprMentions(bs.value, bufName, true)) {
              badFor = true;
              break;
            }
          } else if (bs.kind === "return") {
            if (bs.value && exprMentions(bs.value, bufName, false)) { badFor = true; break; }
          } else if (stmtsMention([bs], bufName, false)) {
            badFor = true;
            break;
          }
        }
        if (badFor) { st.ok = false; return st; }
        if (wroteIter) { st.covered = true; st.maxRem = 0; continue; }
        continue;
      }
      if (s.kind === "if") {
        if (exprMentions(s.cond, bufName, true)) { st.ok = false; return st; }
        if (s.elseBranch.length === 0) {
          // Case A: `if curVar < lenVar { ... }`
          const ltB = st.curVar !== null ? matchVarLt(s.cond, st.curVar) : null;
          if (ltB && ltB.kind === "ident" && ltB.name === lenVar && st.curVar !== null) {
            // Subcase A1: `store.part(bufName, curVar, lenVar - curVar)` when `maxRem < W`
            if (scale === 1 && Number.isFinite(st.maxRem)) {
              let partCovered = false;
              let badPart = false;
              for (const ts of s.thenBranch) {
                if (ts.kind === "expr") {
                  const e = ts.expr;
                  if (
                    e.kind === "call" &&
                    e.namedArgs.length === 0 &&
                    e.args.length === 3 &&
                    e.callee.kind === "prop" &&
                    e.callee.prop === "part" &&
                    e.callee.object.kind === "prop" &&
                    e.callee.object.prop === "store" &&
                    e.args[0]!.kind === "ident" &&
                    e.args[0]!.name === bufName &&
                    e.args[1]!.kind === "ident" &&
                    e.args[1]!.name === st.curVar &&
                    e.args[2]!.kind === "binary" &&
                    e.args[2]!.op === "-" &&
                    e.args[2]!.left.kind === "ident" &&
                    e.args[2]!.left.name === lenVar &&
                    e.args[2]!.right.kind === "ident" &&
                    e.args[2]!.right.name === st.curVar
                  ) {
                    const w = inferSimdU8Bytes(e.callee.object.object);
                    if (w > 0 && st.maxRem <= w && !exprMentions(e.callee.object.object, bufName, true)) {
                      partCovered = true;
                      continue;
                    }
                  }
                }
                if (ts.kind === "assign" && ts.name !== bufName && ts.name !== lenVar && ts.name !== st.curVar && !exprMentions(ts.value, bufName, true)) {
                  continue;
                }
                if (ts.kind === "var" && ts.decl.name !== bufName && ts.decl.name !== lenVar && ts.decl.name !== st.curVar && !exprMentions(ts.decl.init, bufName, true)) {
                  continue;
                }
                badPart = true;
                break;
              }
              if (!badPart && partCovered) {
                st.covered = true;
                st.maxRem = 0;
                continue;
              }
            }
            // Subcase A2: `thenBranch` itself proves `covered = true` (e.g. `o = i * 2; while i < n { ... }`)
            const thenSt = walkBlock(s.thenBranch, 0, bufName, lenVar, scale, tailConst, st);
            if (!thenSt.ok) { st.ok = false; return st; }
            if (thenSt.covered) {
              st.covered = true;
              st.maxRem = 0;
              if (thenSt.tailDone && tailConst === 0) st.tailDone = true;
              continue;
            }
          }
          // Case B: `if curVar + K <= lenVar { ...; curVar += K }` (single chunk!)
          const pk = st.curVar !== null ? matchVarPlusKLe(s.cond, st.curVar) : null;
          if (pk && st.curVar !== null && verifyStepBlock(s.thenBranch, bufName, lenVar, st.curVar, scale, st.outVar, pk.k)) {
            st.curAtZero = false;
            continue;
          }
          // Case C: guarded sub-block (e.g. `if n >= 32 { while j + 32 <= n { ... } }` or `if mlen == ... { ...; return out }`)
          const thenSt = walkBlock(s.thenBranch, 0, bufName, lenVar, scale, tailConst, st);
          if (!thenSt.ok) { st.ok = false; return st; }
          if (thenSt.terminated || (thenSt.covered && thenSt.tailDone && s.thenBranch.length > 0 && s.thenBranch[s.thenBranch.length - 1]!.kind === "return")) {
            // `thenBranch` exited via return (either covered or didn't observe bufName); fallthrough state unchanged!
            continue;
          }
          if (thenSt.curVar === st.curVar) {
            st.curAtZero = st.curAtZero && thenSt.curAtZero;
            if (thenSt.outVar !== st.outVar) st.outVar = null;
            // If `cond` is `lenVar >= K` and thenBranch left `maxRem <= K - 1`, then on BOTH paths `lenVar - curVar < K`!
            if (
              s.cond.kind === "binary" &&
              s.cond.op === ">=" &&
              s.cond.left.kind === "ident" &&
              s.cond.left.name === lenVar &&
              s.cond.right.kind === "int" &&
              Number.isInteger(s.cond.right.value) &&
              thenSt.maxRem <= s.cond.right.value - 1
            ) {
              st.maxRem = Math.min(st.maxRem, Math.trunc(s.cond.right.value) - 1);
            }
            continue;
          }
          // If thenBranch didn't touch bufName or curVar/outVar/lenVar at all, safe to skip
          if (
            !stmtsMention(s.thenBranch, bufName, false) &&
            !stmtsAssign(s.thenBranch, lenVar) &&
            (st.curVar === null || !stmtsAssign(s.thenBranch, st.curVar)) &&
            (st.outVar === null || !stmtsAssign(s.thenBranch, st.outVar))
          ) {
            continue;
          }
          st.ok = false;
          return st;
        } else {
          // `if ... { then } else { else }`: safe if neither touches buf/cursors/lenVar, OR both terminate safely/cover
          if (
            !stmtsMention(s.thenBranch, bufName, false) &&
            !stmtsMention(s.elseBranch, bufName, false) &&
            !stmtsAssign(s.thenBranch, lenVar) &&
            !stmtsAssign(s.elseBranch, lenVar) &&
            (st.curVar === null || (!stmtsAssign(s.thenBranch, st.curVar) && !stmtsAssign(s.elseBranch, st.curVar))) &&
            (st.outVar === null || (!stmtsAssign(s.thenBranch, st.outVar) && !stmtsAssign(s.elseBranch, st.outVar)))
          ) {
            continue;
          }
          const tSt = walkBlock(s.thenBranch, 0, bufName, lenVar, scale, tailConst, st);
          const eSt = walkBlock(s.elseBranch, 0, bufName, lenVar, scale, tailConst, st);
          if (!tSt.ok || !eSt.ok) { st.ok = false; return st; }
          if (tSt.covered && eSt.covered) { st.covered = true; st.maxRem = 0; st.tailDone = tSt.tailDone && eSt.tailDone; continue; }
          if (tSt.terminated && eSt.terminated) { st.terminated = true; return st; }
          if (tSt.terminated && eSt.covered) { st.covered = true; st.maxRem = 0; st.tailDone = eSt.tailDone; continue; }
          if (eSt.terminated && tSt.covered) { st.covered = true; st.maxRem = 0; st.tailDone = tSt.tailDone; continue; }
          st.ok = false;
          return st;
        }
      }
      // Any other statement: safe iff it does not mention bufName or mutate curVar/outVar/lenVar
      if (
        stmtsMention([s], bufName, false) ||
        stmtsAssign([s], lenVar) ||
        (st.curVar !== null && stmtsAssign([s], st.curVar)) ||
        (st.outVar !== null && stmtsAssign([s], st.outVar))
      ) {
        st.ok = false;
        return st;
      }
    }
    return st;
  };

  const result = new Set<string>();
  const scanBlocks = (ss: ReadonlyArray<Stmt>) => {
    for (let i = 0; i < ss.length; i++) {
      const s = ss[i]!;
      if (
        s.kind === "assign" &&
        s.op === "=" &&
        !paramSet.has(s.name) &&
        !durableNames?.has(s.name) &&
        assignCounts.get(s.name) === 1 &&
        s.value.kind === "typed_array" &&
        s.value.elemType === "u8" &&
        !s.value.soa &&
        !s.value.fillExpr &&
        !s.value.capExpr &&
        s.value.sizeExpr
      ) {
        let lenVar: string | null = null;
        let scale = 1;
        let tailConst = 0;
        const sz = s.value.sizeExpr;
        if (sz.kind === "ident") {
          lenVar = sz.name;
          scale = 1;
        } else if (sz.kind === "binary" && sz.op === "*") {
          if (sz.left.kind === "ident" && sz.right.kind === "int" && (sz.right.value === 2 || sz.right.value === 3 || sz.right.value === 4)) {
            lenVar = sz.left.name;
            scale = sz.right.value;
          } else if (sz.right.kind === "ident" && sz.left.kind === "int" && (sz.left.value === 2 || sz.left.value === 3 || sz.left.value === 4)) {
            lenVar = sz.right.name;
            scale = sz.left.value;
          }
        } else if (sz.kind === "binary" && sz.op === "+") {
          if (sz.left.kind === "ident" && sz.right.kind === "int" && (sz.right.value === 16 || sz.right.value === 32 || sz.right.value === 64)) {
            lenVar = sz.left.name;
            scale = 1;
            tailConst = sz.right.value;
          } else if (sz.right.kind === "ident" && sz.left.kind === "int" && (sz.left.value === 16 || sz.left.value === 32 || sz.left.value === 64)) {
            lenVar = sz.right.name;
            scale = 1;
            tailConst = sz.left.value;
          }
        }
        if (lenVar && !stmtsMention(ss.slice(0, i), s.name, false)) {
          const endSt = walkBlock(ss, i + 1, s.name, lenVar, scale, tailConst, {
            curVar: null,
            outVar: null,
            curAtZero: false,
            maxRem: Infinity,
            covered: false,
            tailDone: tailConst === 0,
            terminated: false,
            ok: true,
          });
          if (endSt.ok && ((endSt.covered && endSt.tailDone) || endSt.terminated)) {
            result.add(s.name);
          }
        }
      }
      if (s.kind === "if") {
        scanBlocks(s.thenBranch);
        scanBlocks(s.elseBranch);
      } else if (s.kind === "for" || s.kind === "while") {
        scanBlocks(s.body);
      } else if (s.kind === "repeat") {
        if (s.body) scanBlocks(s.body);
        if (s.fallbackBlock) scanBlocks(s.fallbackBlock);
      } else if (s.kind === "match_stmt") {
        for (const a of s.arms) scanBlocks(a.body);
      }
    }
  };
  scanBlocks(stmts);
  return result;
}

export function buildIr(checked: CheckedProgram, options: BuildIrOptions = {}): IrModule {
  const mode: ExecutionMode = options.mode ?? "safe";
  const fuelMetering: FuelMeteringMode =
    options.fuelMetering ?? (mode === "raw" ? "off" : mode === "fast" ? "loops" : "full");

  const enumNames = new Set<string>([
    ...(checked.program.enums ?? []).filter((e) => !e.isPayloadEnum).map((e) => e.name),
    ...(checked.program.bitsets ?? []).map((b) => b.name),
  ]);
  const isNumRet = (t?: string) => !!t && (SCALAR_CAST_NAMES.has(t) || enumNames.has(t));
  const numericFnNames = new Set<string>(["int", "float", "len"]);
  for (const fn of checked.program.fns) {
    if (isNumRet(fn.returnType)) numericFnNames.add(fn.name);
  }
  for (const vw of checked.program.views ?? []) {
    if (isNumRet(vw.typeName)) numericFnNames.add(vw.name);
  }

  const numericRootVars = inferNumericRootVars(
    checked,
    numericFnNames,
    enumNames,
    options.unboxTypedEventParams ?? true,
  );
  // Opt #3: Also track scalar-numeric `input` declarations as unboxed f64 fields in `%MachineState`!
  const numericInputs = new Set<string>();
  for (const inp of checked.program.inputs) {
    if (isNumRet(inp.typeName)) {
      numericInputs.add(inp.name);
      numericRootVars.add(inp.name);
    }
  }

  // Build flat `%MachineState` layout:
  // Field 0 is always `%VerinRtHeader`, followed by all durable slots at fixed indices 1..N!
  const fields: IrFieldSlot[] = [];
  const inputFieldByName = new Map<string, IrFieldSlot>();
  const rootFieldByName = new Map<string, IrFieldSlot>();
  const stateVarFieldByName = new Map<string, IrFieldSlot>();
  const stateArgFieldByName = new Map<string, IrFieldSlot>();

  let nextIdx = 1;
  for (const inp of checked.program.inputs) {
    const slot: IrFieldSlot = {
      name: inp.name,
      scope: "input",
      structFieldIdx: nextIdx++,
      irType: numericInputs.has(inp.name) ? "f64" : "val",
      sealed: false,
    };
    fields.push(slot);
    inputFieldByName.set(inp.name, slot);
  }
  for (const v of checked.program.vars) {
    const slot: IrFieldSlot = {
      name: v.name,
      scope: "root",
      structFieldIdx: nextIdx++,
      irType: numericRootVars.has(v.name) ? "f64" : "val",
      sealed: v.sealed,
      ...(v.transient ? { transient: true } : {}),
    };
    fields.push(slot);
    rootFieldByName.set(v.name, slot);
  }
  for (const st of checked.states) {
    for (const v of st.vars) {
      if (!stateVarFieldByName.has(v.name)) {
        const slot: IrFieldSlot = {
          name: v.name,
          scope: "state_var",
          structFieldIdx: nextIdx++,
          irType: "val",
          sealed: v.sealed,
        };
        fields.push(slot);
        stateVarFieldByName.set(v.name, slot);
      }
    }
    for (const p of st.params) {
      if (!stateArgFieldByName.has(p.name)) {
        const slot: IrFieldSlot = {
          name: p.name,
          scope: "state_arg",
          structFieldIdx: nextIdx++,
          irType: "val",
          sealed: false,
        };
        fields.push(slot);
        stateArgFieldByName.set(p.name, slot);
      }
    }
  }

  const states: IrStateMeta[] = checked.manifest.states.map((ms) => ({
    id: ms.id,
    name: ms.name,
    isFinal: ms.isFinal,
    manifest: ms,
  }));
  const initialStateId = checked.stateIds.get(checked.manifest.initialState) ?? 0;
  const finalStateIds = new Set(states.filter((s) => s.isFinal).map((s) => s.id));

  const events = Array.from(checked.eventIds.entries())
    .map(([name, id]) => ({ id, name }))
    .sort((a, b) => a.id - b.id);

  const views: IrViewMeta[] = (checked.program.views ?? []).map((vw, id) => ({
    id,
    name: vw.name,
    params: vw.params.map((p) => ({ name: p.name, hasDefault: p.defaultExpr !== undefined })),
    returnIrType: isNumRet(vw.typeName) ? "f64" : "val",
  }));

  const fns: IrFnMeta[] = checked.program.fns.map((fn) => ({
    name: fn.name,
    params: fn.params.map((p) => ({ name: p.name, hasDefault: p.defaultExpr !== undefined })),
    returnIrType: isNumRet(fn.returnType) ? "f64" : "val",
  }));

  const durableNumArrays = new Map<string, string>();
  for (const v of checked.program.vars) {
    if (v.init.kind === "typed_array" && !v.init.soa && SCALAR_CAST_NAMES.has(v.init.elemType)) {
      durableNumArrays.set(v.name, v.init.elemType);
    } else if (v.typeName) {
      const t = v.typeName.trim();
      if (t === "bytes") durableNumArrays.set(v.name, "u8");
      else if (t.endsWith("[]") && !t.startsWith("soa ")) {
        const el = t.slice(0, -2).trim();
        if (SCALAR_CAST_NAMES.has(el)) durableNumArrays.set(v.name, el);
      }
    }
  }

  const exprHasPostpone = (e: Expr | undefined): boolean => {
    if (!e) return false;
    switch (e.kind) {
      case "match": return e.arms.some((a) => stmtsHavePostpone(a.body));
      case "try_block": case "with_ctx": case "within": case "cd": case "transact": return stmtsHavePostpone(e.body);
      default: return false;
    }
  };
  const stmtsHavePostpone = (ss: Stmt[]): boolean => {
    for (const s of ss) {
      if (s.kind === "postpone") return true;
      if (s.kind === "if" && (stmtsHavePostpone(s.thenBranch) || stmtsHavePostpone(s.elseBranch))) return true;
      if (s.kind === "for" && stmtsHavePostpone(s.body)) return true;
      if (s.kind === "while" && stmtsHavePostpone(s.body)) return true;
      if (s.kind === "defer" && stmtsHavePostpone(s.body)) return true;
      if (s.kind === "expr" && exprHasPostpone(s.expr)) return true;
      if (s.kind === "assign" && exprHasPostpone(s.value)) return true;
    }
    return false;
  };
  const hasPostpone =
    stmtsHavePostpone(checked.program.topStmts) ||
    (checked.program.fns ?? []).some((f) => stmtsHavePostpone(f.body)) ||
    checked.states.some(
      (st) =>
        stmtsHavePostpone(st.entry) ||
        stmtsHavePostpone(st.body) ||
        stmtsHavePostpone(st.exit) ||
        st.onHandlers.some((h) => stmtsHavePostpone(h.action)) ||
        st.timers.some((t) => stmtsHavePostpone(t.action)),
    );

  const exprHasTransact = (e: Expr | undefined): boolean => {
    if (!e) return false;
    if (e.kind === "transact") return true;
    switch (e.kind) {
      case "binary": return exprHasTransact(e.left) || exprHasTransact(e.right);
      case "unary": case "spread": case "try": case "try_propagate": return exprHasTransact(e.expr);
      case "ternary": return exprHasTransact(e.cond) || exprHasTransact(e.thenExpr) || exprHasTransact(e.elseExpr);
      case "call": return exprHasTransact(e.callee) || e.args.some(exprHasTransact);
      case "prop": return exprHasTransact(e.object);
      case "index": return exprHasTransact(e.object) || exprHasTransact(e.index);
      case "list": return e.items.some(exprHasTransact);
      case "record": return e.entries.some((en) => exprHasTransact(en.value));
      case "struct_lit": return e.entries.some((f) => exprHasTransact(f.value));
      case "struct_with": return exprHasTransact(e.base) || e.entries.some((f) => exprHasTransact(f.value));
      case "match": return exprHasTransact(e.subject) || e.arms.some((a) => exprHasTransact(a.guard) || stmtsHaveTransact(a.body));
      case "try_block": case "with_ctx": case "within": case "cd": return stmtsHaveTransact(e.body);
      default: return false;
    }
  };
  const stmtsHaveTransact = (ss: Stmt[]): boolean => {
    for (const s of ss) {
      if (s.kind === "assign" && exprHasTransact(s.value)) return true;
      if (s.kind === "index_assign" && (exprHasTransact(s.target) || exprHasTransact(s.index) || exprHasTransact(s.value))) return true;
      if (s.kind === "if" && (exprHasTransact(s.cond) || stmtsHaveTransact(s.thenBranch) || stmtsHaveTransact(s.elseBranch))) return true;
      if (s.kind === "for" && (exprHasTransact(s.iterable) || stmtsHaveTransact(s.body))) return true;
      if (s.kind === "while" && (exprHasTransact(s.cond) || stmtsHaveTransact(s.body))) return true;
      if (s.kind === "defer" && stmtsHaveTransact(s.body)) return true;
      if (s.kind === "expr" && exprHasTransact(s.expr)) return true;
      if (s.kind === "return" && exprHasTransact(s.value)) return true;
    }
    return false;
  };
  const hasTransact =
    stmtsHaveTransact(checked.program.topStmts) ||
    checked.program.fns.some((f) => stmtsHaveTransact(f.body)) ||
    checked.states.some(
      (st) =>
        stmtsHaveTransact(st.entry) ||
        stmtsHaveTransact(st.body) ||
        stmtsHaveTransact(st.exit) ||
        st.onHandlers.some((h) => stmtsHaveTransact(h.action)) ||
        st.timers.some((t) => stmtsHaveTransact(t.action)),
    );

  return {
    version: checked.manifest.version,
    mode,
    fuelMetering,
    initialStateId,
    finalStateIds,
    fields,
    inputFieldByName,
    rootFieldByName,
    stateVarFieldByName,
    stateArgFieldByName,
    numericRootVars,
    durableNumArrays,
    numericFnNames,
    enumNames,
    states,
    events,
    views,
    fns,
    hasPostpone,
    hasTransact,
    isWasm32: options.isWasm32 === true,
    checked,
  };
}

export function formatIrSummary(ir: IrModule): string {
  const lines: string[] = [
    `StateScript Mid-End IR (version=${ir.version}, mode=${ir.mode}, fuel=${ir.fuelMetering})`,
    `%MachineState fields (${ir.fields.length} durable slots + VerinRtHeader):`,
  ];
  for (const f of ir.fields) {
    lines.push(`  [${f.structFieldIdx}] ${f.scope} ${f.name}: ${f.irType}${f.sealed ? " (sealed)" : ""}`);
  }
  lines.push(`States (${ir.states.length}): ${ir.states.map((s) => `${s.id}:${s.name}${s.isFinal ? "[final]" : ""}`).join(", ")}`);
  lines.push(`Events (${ir.events.length}): ${ir.events.map((e) => `${e.id}:${e.name}`).join(", ")}`);
  lines.push(`Views (${ir.views.length}): ${ir.views.map((v) => `${v.id}:${v.name}(${v.params.length})`).join(", ")}`);
  lines.push(`Functions (${ir.fns.length}): ${ir.fns.map((f) => `${f.name}(${f.params.length})`).join(", ")}`);
  return lines.join("\n");
}

export function walkPatternBindings(p: MatchPattern, onBinding: (name: string) => void): void {
  switch (p.kind) {
    case "binding":
      onBinding(p.name);
      break;
    case "enum_variant":
      if (p.args) for (const a of p.args) walkPatternBindings(a, onBinding);
      break;
    case "record":
      for (const f of p.fields) walkPatternBindings(f.pattern, onBinding);
      break;
    case "list":
      for (const it of p.items) walkPatternBindings(it, onBinding);
      if (p.rest) onBinding(p.rest);
      break;
    case "or":
      for (const sub of p.patterns) walkPatternBindings(sub, onBinding);
      break;
    default:
      break;
  }
}

export function walkExprTree(
  e: Expr | undefined,
  onStmt: (s: Stmt) => void,
  onExpr?: (e: Expr) => void,
  onBinding?: (name: string) => void,
): void {
  if (!e) return;
  if (onExpr) onExpr(e);
  switch (e.kind) {
    case "match":
      walkExprTree(e.subject, onStmt, onExpr, onBinding);
      for (const arm of e.arms) {
        if (onBinding) walkPatternBindings(arm.pattern, onBinding);
        if (arm.guard) walkExprTree(arm.guard, onStmt, onExpr, onBinding);
        walkStmtTree(arm.body, onStmt, onExpr, onBinding);
      }
      break;
    case "cd":
      walkExprTree(e.dir, onStmt, onExpr, onBinding);
      walkStmtTree(e.body, onStmt, onExpr, onBinding);
      break;
    case "transact":
    case "with_ctx":
    case "try_block":
      walkStmtTree(e.body, onStmt, onExpr, onBinding);
      break;
    case "within":
      for (const b of e.budget) walkExprTree(b.value, onStmt, onExpr, onBinding);
      walkStmtTree(e.body, onStmt, onExpr, onBinding);
      break;
    case "concurrent_expr":
      for (const br of e.branches) walkExprTree(br.expr, onStmt, onExpr, onBinding);
      break;
    case "call":
      walkExprTree(e.callee, onStmt, onExpr, onBinding);
      for (const a of e.args) walkExprTree(a, onStmt, onExpr, onBinding);
      for (const na of e.namedArgs) walkExprTree(na.value, onStmt, onExpr, onBinding);
      break;
    case "binary":
      walkExprTree(e.left, onStmt, onExpr, onBinding);
      walkExprTree(e.right, onStmt, onExpr, onBinding);
      break;
    case "unary":
    case "spread":
    case "try":
    case "try_propagate":
      walkExprTree(e.expr, onStmt, onExpr, onBinding);
      break;
    case "ternary":
      walkExprTree(e.cond, onStmt, onExpr, onBinding);
      walkExprTree(e.thenExpr, onStmt, onExpr, onBinding);
      walkExprTree(e.elseExpr, onStmt, onExpr, onBinding);
      break;
    case "prop":
      walkExprTree(e.object, onStmt, onExpr, onBinding);
      break;
    case "index":
      walkExprTree(e.object, onStmt, onExpr, onBinding);
      walkExprTree(e.index, onStmt, onExpr, onBinding);
      break;
    case "range":
      walkExprTree(e.start, onStmt, onExpr, onBinding);
      walkExprTree(e.end, onStmt, onExpr, onBinding);
      break;
    case "list":
      for (const it of e.items) walkExprTree(it, onStmt, onExpr, onBinding);
      break;
    case "record":
    case "struct_lit":
      for (const en of e.entries) walkExprTree(en.value, onStmt, onExpr, onBinding);
      break;
    case "struct_with":
      walkExprTree(e.base, onStmt, onExpr, onBinding);
      for (const en of e.entries) walkExprTree(en.value, onStmt, onExpr, onBinding);
      break;
    case "typed_array":
      if (e.sizeExpr) walkExprTree(e.sizeExpr, onStmt, onExpr, onBinding);
      if (e.fillExpr) walkExprTree(e.fillExpr, onStmt, onExpr, onBinding);
      if (e.capExpr) walkExprTree(e.capExpr, onStmt, onExpr, onBinding);
      break;
    case "string":
    case "shell":
      for (const p of e.parts) if (p.kind === "expr") walkExprTree(p.expr, onStmt, onExpr, onBinding);
      break;
    case "pipe":
      walkExprTree(e.left, onStmt, onExpr, onBinding);
      if (e.stage.kind === "lambda") walkExprTree(e.stage.body, onStmt, onExpr, onBinding);
      else if (e.stage.kind === "verb") {
        for (const a of e.stage.args) walkExprTree(a, onStmt, onExpr, onBinding);
        for (const na of e.stage.namedArgs) walkExprTree(na.value, onStmt, onExpr, onBinding);
      }
      break;
    case "lambda":
      walkExprTree(e.body, onStmt, onExpr, onBinding);
      break;
    case "quantifier":
      walkExprTree(e.domain, onStmt, onExpr, onBinding);
      walkExprTree(e.body, onStmt, onExpr, onBinding);
      break;
    case "start":
      if (e.inputs) walkExprTree(e.inputs, onStmt, onExpr, onBinding);
      if (e.withOpts) for (const o of e.withOpts) walkExprTree(o.value, onStmt, onExpr, onBinding);
      break;
    default:
      break;
  }
}

export function walkStmtTree(
  stmts: Stmt[],
  onStmt: (s: Stmt) => void,
  onExpr?: (e: Expr) => void,
  onBinding?: (name: string) => void,
): void {
  for (const s of stmts) {
    onStmt(s);
    switch (s.kind) {
      case "assign":
        walkExprTree(s.value, onStmt, onExpr, onBinding);
        break;
      case "index_assign":
        walkExprTree(s.target, onStmt, onExpr, onBinding);
        walkExprTree(s.index, onStmt, onExpr, onBinding);
        walkExprTree(s.value, onStmt, onExpr, onBinding);
        break;
      case "var":
        if (s.decl.init) walkExprTree(s.decl.init, onStmt, onExpr, onBinding);
        break;
      case "expr":
        walkExprTree(s.expr, onStmt, onExpr, onBinding);
        break;
      case "return":
        if (s.value) walkExprTree(s.value, onStmt, onExpr, onBinding);
        break;
      case "if":
        walkExprTree(s.cond, onStmt, onExpr, onBinding);
        walkStmtTree(s.thenBranch, onStmt, onExpr, onBinding);
        walkStmtTree(s.elseBranch, onStmt, onExpr, onBinding);
        break;
      case "for":
        walkExprTree(s.iterable, onStmt, onExpr, onBinding);
        walkStmtTree(s.body, onStmt, onExpr, onBinding);
        break;
      case "repeat":
        if (s.until) walkExprTree(s.until, onStmt, onExpr, onBinding);
        if (s.max) walkExprTree(s.max, onStmt, onExpr, onBinding);
        if (s.args) for (const a of s.args) walkExprTree(a, onStmt, onExpr, onBinding);
        if (s.body) walkStmtTree(s.body, onStmt, onExpr, onBinding);
        if (s.fallbackBlock) walkStmtTree(s.fallbackBlock, onStmt, onExpr, onBinding);
        break;
      case "defer":
      case "gpu_batch":
        walkStmtTree(s.body, onStmt, onExpr, onBinding);
        break;
      case "simulate":
        if (s.seed) walkExprTree(s.seed, onStmt, onExpr, onBinding);
        walkStmtTree(s.body, onStmt, onExpr, onBinding);
        break;
      case "with_scope":
        walkExprTree(s.target, onStmt, onExpr, onBinding);
        walkStmtTree(s.body, onStmt, onExpr, onBinding);
        break;
      case "until":
      case "struct_inv_check":
        walkExprTree(s.cond, onStmt, onExpr, onBinding);
        break;
      case "assert":
        walkExprTree(s.cond, onStmt, onExpr, onBinding);
        if (s.message) walkExprTree(s.message, onStmt, onExpr, onBinding);
        break;
      case "transition":
        for (const a of s.target.args) walkExprTree(a, onStmt, onExpr, onBinding);
        break;
      case "emit":
      case "raise":
        for (const a of s.args) walkExprTree(a, onStmt, onExpr, onBinding);
        break;
      case "rollback":
        if (s.reason) walkExprTree(s.reason, onStmt, onExpr, onBinding);
        break;
      default:
        break;
    }
  }
}
