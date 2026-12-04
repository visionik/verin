import type { ConstDecl, Expr, FnDecl, Program, Span, Stmt } from "./ast.ts";

/**
 * Pure built-in namespaces allowed inside `pure fn`, `view`, `invariant`, and compile-time `const` evaluation.
 */
const PURE_STDLIB_NAMESPACES = new Set([
  "math",
  "bytes",
  "json",
  "data",
  "path",
  "ip",
  "glob",
  "map",
  "crypto",
  "str",
  "parse",
]);

const IMPURE_CAP_NAMESPACES = new Set([
  "fs",
  "net",
  "os",
  "proc",
  "sh",
  "web",
  "sql",
  "kv",
  "stream",
  "host",
  "pty",
  "git",
  "clock",
  "rand",
  "telemetry",
  "flags",
  "env",
  "http",
  "tcp",
  "tls",
  "dns",
]);

export interface PurityAnalysis {
  /** User `fn` names proven pure (zero capabilities, zero host fns, zero durable mutations). */
  pureFns: Set<string>;
  /** For each impure user `fn`, the primary reason it is not pure. */
  impurityReasons: Map<string, string>;
}

/**
 * Fixed-point purity analysis across all top-level user `fn` declarations.
 * A `fn` is pure iff its body:
 *   - executes no shell literals, emit/transition/postpone/actor statements
 *   - calls no impure capability namespace (fs, net, os, proc, sh, web, sql, kv, host, etc.)
 *   - calls no `host fn`
 *   - mutates no durable root/state variable (local `let`/`var`/param mutation is allowed)
 *   - transitively calls only pure user `fn`s
 */
export function analyzeFnPurity(prog: Program): PurityAnalysis {
  const hostFnNames = new Set((prog.hostFns ?? []).map((h) => h.name));
  const durableVars = new Set<string>();
  for (const v of prog.vars ?? []) durableVars.add(v.name);
  for (const st of prog.states ?? []) {
    for (const v of st.vars ?? []) durableVars.add(v.name);
  }
  const fnNames = new Set(prog.fns.map((f) => f.name));
  const directReasons = new Map<string, string>();
  const directCalls = new Map<string, Set<string>>();

  const rootIdentOf = (e: Expr): string | null => {
    if (e.kind === "ident") return e.name;
    if (e.kind === "prop") return rootIdentOf(e.object);
    if (e.kind === "index") return rootIdentOf(e.object);
    return null;
  };

  const rootUnitOwner = prog.unitOwner ?? (prog.unitName ? `unit:${prog.unitName}` : "__root__");
  for (const fn of prog.fns) {
    const checkDurable = !fn.name.startsWith("__std_") && !(Boolean(fn.unitOwner) && fn.unitOwner !== rootUnitOwner);
    const locals = new Set<string>(fn.params.map((p) => p.name));
    const called = new Set<string>();
    let reason: string | null = null;
    const setReason = (r: string) => {
      if (!reason) reason = r;
    };

    const scanExpr = (e: Expr | undefined): void => {
      if (!e || reason) return;
      switch (e.kind) {
        case "shell":
          setReason("executes a shell command");
          return;
        case "string":
          for (const p of e.parts) if (p.kind === "expr") scanExpr(p.expr);
          return;
        case "unary":
        case "try":
        case "try_propagate":
        case "spread":
          scanExpr(e.expr);
          return;
        case "binary":
          scanExpr(e.left);
          scanExpr(e.right);
          return;
        case "range":
          scanExpr(e.start);
          scanExpr(e.end);
          return;
        case "quantifier":
          scanExpr(e.domain);
          scanExpr(e.body);
          return;
        case "ternary":
          scanExpr(e.cond);
          scanExpr(e.thenExpr);
          scanExpr(e.elseExpr);
          return;
        case "list":
          for (const it of e.items) scanExpr(it);
          return;
        case "record":
        case "struct_lit":
          for (const en of e.entries) scanExpr(en.value);
          return;
        case "struct_with":
          scanExpr(e.base);
          for (const en of e.entries) scanExpr(en.value);
          return;
        case "typed_array":
          scanExpr(e.sizeExpr);
          scanExpr(e.fillExpr);
          scanExpr(e.capExpr);
          return;
        case "prop":
          scanExpr(e.object);
          return;
        case "index":
          scanExpr(e.object);
          scanExpr(e.index);
          return;
        case "call": {
          if (e.callee.kind === "ident") {
            const cname = e.callee.name;
            if (hostFnNames.has(cname)) {
              setReason(`calls host fn '${cname}'`);
              return;
            }
            if (fnNames.has(cname)) called.add(cname);
          } else if (e.callee.kind === "prop") {
            const root = rootIdentOf(e.callee.object);
            if (root && !locals.has(root) && IMPURE_CAP_NAMESPACES.has(root)) {
              setReason(`uses capability '${root}'`);
              return;
            }
            scanExpr(e.callee.object);
          } else {
            scanExpr(e.callee);
          }
          for (const a of e.args) scanExpr(a);
          for (const na of e.namedArgs) scanExpr(na.value);
          return;
        }
        case "lambda":
          scanExpr(e.body);
          return;
        case "pipe":
          scanExpr(e.left);
          if (e.stage.kind === "lambda") scanExpr(e.stage.body);
          else if (e.stage.kind === "verb") {
            for (const a of e.stage.args) scanExpr(a);
            for (const na of e.stage.namedArgs) scanExpr(na.value);
          } else if (e.stage.kind === "shell") {
            setReason("executes a shell pipe stage");
          }
          return;
        case "match":
          scanExpr(e.subject);
          for (const arm of e.arms) {
            scanExpr(arm.guard);
            scanStmts(arm.body);
          }
          return;
        case "transact":
        case "try_block":
        case "with_ctx":
        case "within":
        case "cd":
          if (e.kind === "cd") {
            setReason("mutates process working directory via 'cd'");
            return;
          }
          scanStmts(e.body);
          return;
        case "concurrent_expr":
          for (const br of e.branches) scanExpr(br.expr);
          return;
        default:
          return;
      }
    };

    const scanStmts = (ss: Stmt[] | undefined): void => {
      if (!ss || reason) return;
      for (const s of ss) {
        if (reason) return;
        switch (s.kind) {
          case "var":
            scanExpr(s.decl.init);
            locals.add(s.decl.name);
            break;
          case "assign":
            scanExpr(s.value);
            if (!locals.has(s.name)) {
              if (checkDurable && durableVars.has(s.name)) {
                setReason(`mutates durable variable '${s.name}'`);
              } else {
                locals.add(s.name);
              }
            }
            break;
          case "index_assign": {
            scanExpr(s.target);
            scanExpr(s.index);
            scanExpr(s.value);
            const root = rootIdentOf(s.target);
            if (checkDurable && root && !locals.has(root) && durableVars.has(root)) {
              setReason(`mutates durable variable '${root}'`);
            }
            break;
          }
          case "prop_assign": {
            scanExpr(s.target);
            scanExpr(s.value);
            const root = rootIdentOf(s.target);
            if (checkDurable && root && !locals.has(root) && durableVars.has(root)) {
              setReason(`mutates durable variable '${root}'`);
            }
            break;
          }
          case "emit":
            setReason(`emits event '${s.event}'`);
            break;
          case "transition":
            setReason(`transitions to state '${s.target}'`);
            break;
          case "postpone":
            setReason("postpones an event");
            break;
          case "if":
            scanExpr(s.cond);
            scanStmts(s.thenBranch);
            scanStmts(s.elseBranch);
            break;
          case "for":
            scanExpr(s.iterable);
            locals.add(s.iterVar);
            scanStmts(s.body);
            break;
          case "while":
            scanExpr(s.cond);
            scanStmts(s.body);
            break;
          case "match_stmt":
            scanExpr(s.subject);
            for (const arm of s.arms) {
              scanExpr(arm.guard);
              scanStmts(arm.body);
            }
            break;
          case "return":
            scanExpr(s.value);
            break;
          case "expr":
            scanExpr(s.expr);
            break;
          case "defer":
            scanStmts(s.body);
            break;
          case "struct_inv_check":
            scanExpr(s.cond);
            break;
          default:
            break;
        }
      }
    };

    scanStmts(fn.body);
    if (reason) directReasons.set(fn.name, reason);
    directCalls.set(fn.name, called);
  }

  // Fixed-point propagation of impurity through call graph
  const impurityReasons = new Map<string, string>(directReasons);
  let changed = true;
  while (changed) {
    changed = false;
    for (const fn of prog.fns) {
      if (impurityReasons.has(fn.name)) continue;
      const calls = directCalls.get(fn.name);
      if (!calls) continue;
      for (const callee of calls) {
        if (impurityReasons.has(callee)) {
          impurityReasons.set(fn.name, `calls impure fn '${callee}' (${impurityReasons.get(callee)})`);
          changed = true;
          break;
        }
      }
    }
  }

  const pureFns = new Set<string>();
  for (const fn of prog.fns) {
    if (!impurityReasons.has(fn.name)) pureFns.add(fn.name);
  }
  return { pureFns, impurityReasons };
}

/**
 * Finds the first impurity violation in an expression (used for `invariant`, `ensure`, `view`, and `const`).
 */
export function findImpureInExpr(
  expr: Expr | undefined,
  purity: PurityAnalysis,
  hostFnNames: Set<string>,
  disallowedVars?: Set<string>,
  options?: { allowReadOnlyEnvCaps?: boolean },
): string | null {
  if (!expr) return null;
  const allowEnv = options?.allowReadOnlyEnvCaps === true;
  const isAllowedViewReason = (reason: string): boolean => {
    if (!allowEnv) return false;
    // Allow read-only clock/rand in existing `view`s (while strictly blocking them in `pure fn` & `const`)
    return /uses capability '(?:clock|rand)'/.test(reason) && !/host fn|mutates durable|emits event|transitions/.test(reason);
  };
  const rootIdentOf = (e: Expr): string | null => {
    if (e.kind === "ident") return e.name;
    if (e.kind === "prop") return rootIdentOf(e.object);
    if (e.kind === "index") return rootIdentOf(e.object);
    return null;
  };
  const walk = (e: Expr | undefined, bound: Set<string>): string | null => {
    if (!e) return null;
    switch (e.kind) {
      case "shell":
        return "executes a shell command";
      case "ident":
        if (disallowedVars && !bound.has(e.name) && disallowedVars.has(e.name)) {
          return `references runtime variable '${e.name}'`;
        }
        return null;
      case "string":
        for (const p of e.parts) {
          if (p.kind === "expr") {
            const r = walk(p.expr, bound);
            if (r) return r;
          }
        }
        return null;
      case "unary":
      case "try":
      case "try_propagate":
      case "spread":
        return walk(e.expr, bound);
      case "binary":
        return walk(e.left, bound) ?? walk(e.right, bound);
      case "range":
        return walk(e.start, bound) ?? walk(e.end, bound);
      case "quantifier": {
        const d = walk(e.domain, bound);
        if (d) return d;
        const next = new Set(bound);
        next.add(e.iterVar);
        return walk(e.body, next);
      }
      case "ternary":
        return walk(e.cond, bound) ?? walk(e.thenExpr, bound) ?? walk(e.elseExpr, bound);
      case "list":
        for (const it of e.items) {
          const r = walk(it, bound);
          if (r) return r;
        }
        return null;
      case "record":
      case "struct_lit":
        for (const en of e.entries) {
          const r = walk(en.value, bound);
          if (r) return r;
        }
        return null;
      case "struct_with": {
        const b = walk(e.base, bound);
        if (b) return b;
        for (const en of e.entries) {
          const r = walk(en.value, bound);
          if (r) return r;
        }
        return null;
      }
      case "typed_array":
        return walk(e.sizeExpr, bound) ?? walk(e.fillExpr, bound) ?? walk(e.capExpr, bound);
      case "prop":
        return walk(e.object, bound);
      case "index":
        return walk(e.object, bound) ?? walk(e.index, bound);
      case "call": {
        if (e.callee.kind === "ident") {
          const name = e.callee.name;
          if (hostFnNames.has(name)) return `calls host fn '${name}'`;
          const fnReason = purity.impurityReasons.get(name);
          if (fnReason && !isAllowedViewReason(fnReason)) {
            return `calls impure fn '${name}' (${fnReason})`;
          }
        } else if (e.callee.kind === "prop") {
          const root = rootIdentOf(e.callee.object);
          if (root && !bound.has(root) && IMPURE_CAP_NAMESPACES.has(root)) {
            if (!(allowEnv && (root === "clock" || root === "rand"))) {
              return `uses capability '${root}'`;
            }
          }
          const r = walk(e.callee.object, bound);
          if (r) return r;
        } else {
          const r = walk(e.callee, bound);
          if (r) return r;
        }
        for (const a of e.args) {
          const r = walk(a, bound);
          if (r) return r;
        }
        for (const na of e.namedArgs) {
          const r = walk(na.value, bound);
          if (r) return r;
        }
        return null;
      }
      case "lambda": {
        const next = new Set(bound);
        for (const p of e.params) next.add(p);
        return walk(e.body, next);
      }
      case "pipe": {
        const l = walk(e.left, bound);
        if (l) return l;
        if (e.stage.kind === "lambda") {
          const next = new Set(bound);
          for (const p of e.stage.params) next.add(p);
          return walk(e.stage.body, next);
        }
        if (e.stage.kind === "verb") {
          for (const a of e.stage.args) {
            const r = walk(a, bound);
            if (r) return r;
          }
          for (const na of e.stage.namedArgs) {
            const r = walk(na.value, bound);
            if (r) return r;
          }
        }
        if (e.stage.kind === "shell") return "executes a shell pipe stage";
        return null;
      }
      default:
        return null;
    }
  };
  return walk(expr, new Set());
}

// ---------------------------------------------------------------------------
// Compile-Time Pure Function Evaluator (Roc-style automatic constant folding)
// ---------------------------------------------------------------------------

type CtVal =
  | number
  | boolean
  | string
  | null
  | Uint8Array
  | CtVal[]
  | { [k: string]: CtVal };

class CtReturn {
  value: CtVal;
  constructor(value: CtVal) {
    this.value = value;
  }
}
class CtBreak {}
class CtContinue {}

class CtEvalError extends Error {
  constructor(message: string) {
    super(message);
  }
}

interface CtContext {
  fns: Map<string, FnDecl>;
  pureFns: Set<string>;
  consts: Map<string, CtVal>;
  fuel: number;
  depth: number;
}

function tickFuel(ctx: CtContext, cost = 1): void {
  ctx.fuel -= cost;
  if (ctx.fuel <= 0) {
    throw new CtEvalError("Compile-time evaluation exceeded fuel limit (possible infinite loop in const initializer)");
  }
}

function toNum(v: CtVal): number {
  if (typeof v === "number") return v;
  if (typeof v === "boolean") return v ? 1 : 0;
  throw new CtEvalError(`Expected numeric value in compile-time evaluation, got ${typeof v}`);
}

function toBool(v: CtVal): boolean {
  if (typeof v === "boolean") return v;
  if (typeof v === "number") return v !== 0 && !Number.isNaN(v);
  if (typeof v === "string") return v.length > 0;
  if (v === null) return false;
  return true;
}

function coerceTypedElem(elemType: string, v: CtVal): number {
  const n = toNum(v);
  switch (elemType) {
    case "u8": return n & 0xff;
    case "i8": return (n << 24) >> 24;
    case "u16": return n & 0xffff;
    case "i16": return (n << 16) >> 16;
    case "u32": return n >>> 0;
    case "i32": return n | 0;
    case "bool": return toBool(v) ? 1 : 0;
    default: return n;
  }
}

interface TypedArrayTag {
  __ctTyped: string;
  data: number[];
}

function isTypedTag(v: unknown): v is TypedArrayTag {
  return typeof v === "object" && v !== null && "__ctTyped" in v;
}

function evalExprCt(expr: Expr, env: Map<string, CtVal>, ctx: CtContext): CtVal {
  tickFuel(ctx);
  switch (expr.kind) {
    case "int":
    case "float":
      return expr.value;
    case "bool":
      return expr.value;
    case "null":
      return null;
    case "raw":
      return expr.value;
    case "bytes_lit": {
      const hex = expr.hex.replace(/\s+/g, "");
      const out = new Uint8Array(hex.length / 2);
      for (let i = 0; i < out.length; i++) {
        out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
      }
      return out;
    }
    case "string": {
      let s = "";
      for (const p of expr.parts) {
        if (p.kind === "text") s += p.value;
        else {
          const v = evalExprCt(p.expr, env, ctx);
          s += v === null ? "null" : String(v);
        }
      }
      return s;
    }
    case "ident": {
      if (env.has(expr.name)) return env.get(expr.name)!;
      if (ctx.consts.has(expr.name)) return ctx.consts.get(expr.name)!;
      throw new CtEvalError(`Unknown identifier '${expr.name}' in compile-time const evaluation`);
    }
    case "list":
      return expr.items.map((it) => evalExprCt(it, env, ctx));
    case "record":
    case "struct_lit": {
      const obj: Record<string, CtVal> = {};
      for (const en of expr.entries) {
        obj[en.key] = evalExprCt(en.value, env, ctx);
      }
      return obj;
    }
    case "struct_with": {
      const base = evalExprCt(expr.base, env, ctx);
      const out: Record<string, CtVal> =
        base && typeof base === "object" && !Array.isArray(base) && !(base instanceof Uint8Array) && !isTypedTag(base)
          ? { ...(base as Record<string, CtVal>) }
          : {};
      for (const en of expr.entries) {
        out[en.key] = evalExprCt(en.value, env, ctx);
      }
      return out;
    }
    case "match": {
      const subj = evalExprCt(expr.subject, env, ctx);
      const matchPat = (pat: import("./ast.ts").MatchPattern, val: CtVal, bindings: Map<string, CtVal>): boolean => {
        switch (pat.kind) {
          case "wildcard": return true;
          case "binding": bindings.set(pat.name, val); return true;
          case "literal": return val === pat.value;
          case "range": {
            if (typeof val !== "number") return false;
            return pat.inclusive ? val >= pat.start && val <= pat.end : val >= pat.start && val < pat.end;
          }
          case "or": return pat.patterns.some((sp) => matchPat(sp, val, bindings));
          case "record": {
            if (!val || typeof val !== "object" || Array.isArray(val) || val instanceof Uint8Array || isTypedTag(val)) return false;
            const rec = val as Record<string, CtVal>;
            for (const f of pat.fields) {
              if (!(f.key in rec)) return false;
              if (!matchPat(f.pattern, rec[f.key]!, bindings)) return false;
            }
            return true;
          }
          default: return false;
        }
      };
      for (const arm of expr.arms) {
        const armEnv = new Map(env);
        if (!matchPat(arm.pattern, subj, armEnv)) continue;
        if (arm.guard && !toBool(evalExprCt(arm.guard, armEnv, ctx))) continue;
        return evalBlockCt(arm.body, armEnv, ctx);
      }
      return null;
    }
    case "typed_array": {
      const len = expr.sizeExpr ? Math.max(0, Math.trunc(toNum(evalExprCt(expr.sizeExpr, env, ctx)))) : 0;
      if (len > 65536) {
        throw new CtEvalError(`Compile-time typed array size ${len} exceeds 65536 element limit`);
      }
      const fill = expr.fillExpr ? coerceTypedElem(expr.elemType, evalExprCt(expr.fillExpr, env, ctx)) : 0;
      if (expr.elemType === "u8") {
        const b = new Uint8Array(len);
        if (fill !== 0) b.fill(fill);
        return b;
      }
      const data = new Array<number>(len).fill(fill);
      return { __ctTyped: expr.elemType, data } as unknown as CtVal;
    }
    case "unary": {
      const v = evalExprCt(expr.expr, env, ctx);
      if (expr.op === "-") return -toNum(v);
      if (expr.op === "!") return !toBool(v);
      if (expr.op === "~") return ~toNum(v);
      throw new CtEvalError(`Unsupported unary op '${expr.op}' in compile-time const evaluation`);
    }
    case "binary": {
      if (expr.op === "&&") {
        const l = evalExprCt(expr.left, env, ctx);
        return toBool(l) ? toBool(evalExprCt(expr.right, env, ctx)) : false;
      }
      if (expr.op === "||") {
        const l = evalExprCt(expr.left, env, ctx);
        return toBool(l) ? true : toBool(evalExprCt(expr.right, env, ctx));
      }
      if (expr.op === "??") {
        const l = evalExprCt(expr.left, env, ctx);
        return l !== null ? l : evalExprCt(expr.right, env, ctx);
      }
      const l = evalExprCt(expr.left, env, ctx);
      const r = evalExprCt(expr.right, env, ctx);
      if (expr.op === "+") {
        if (typeof l === "string" || typeof r === "string") return String(l) + String(r);
        return toNum(l) + toNum(r);
      }
      if (expr.op === "-") return toNum(l) - toNum(r);
      if (expr.op === "*") return toNum(l) * toNum(r);
      if (expr.op === "/") {
        const rv = toNum(r);
        if (rv === 0) throw new CtEvalError("Division by zero in compile-time const evaluation");
        return toNum(l) / rv;
      }
      if (expr.op === "%") {
        const rv = toNum(r);
        if (rv === 0) throw new CtEvalError("Modulo by zero in compile-time const evaluation");
        return toNum(l) % rv;
      }
      if (expr.op === "&") return (toNum(l) & toNum(r)) >>> 0;
      if (expr.op === "|") return (toNum(l) | toNum(r)) >>> 0;
      if (expr.op === "^") return (toNum(l) ^ toNum(r)) >>> 0;
      if (expr.op === "<<") return (toNum(l) << toNum(r)) >>> 0;
      if (expr.op === ">>") return toNum(l) >>> toNum(r);
      if (expr.op === "==") return l === r;
      if (expr.op === "!=") return l !== r;
      if (expr.op === "<") return toNum(l) < toNum(r);
      if (expr.op === "<=") return toNum(l) <= toNum(r);
      if (expr.op === ">") return toNum(l) > toNum(r);
      if (expr.op === ">=") return toNum(l) >= toNum(r);
      throw new CtEvalError(`Unsupported binary op '${expr.op}' in compile-time const evaluation`);
    }
    case "ternary":
      return toBool(evalExprCt(expr.cond, env, ctx))
        ? evalExprCt(expr.thenExpr, env, ctx)
        : evalExprCt(expr.elseExpr, env, ctx);
    case "quantifier": {
      const isForall = expr.op === "forall";
      if (expr.domain.kind === "range") {
        const lo = Math.trunc(toNum(evalExprCt(expr.domain.start, env, ctx)));
        const hi = Math.trunc(toNum(evalExprCt(expr.domain.end, env, ctx)));
        const last = expr.domain.inclusive ? hi : hi - 1;
        const prev = env.has(expr.iterVar) ? env.get(expr.iterVar) : undefined;
        const had = env.has(expr.iterVar);
        try {
          for (let i = lo; i <= last; i++) {
            tickFuel(ctx);
            env.set(expr.iterVar, i);
            const ok = toBool(evalExprCt(expr.body, env, ctx));
            if (isForall && !ok) return false;
            if (!isForall && ok) return true;
          }
          return isForall;
        } finally {
          if (had) env.set(expr.iterVar, prev!);
          else env.delete(expr.iterVar);
        }
      }
      const dom = evalExprCt(expr.domain, env, ctx);
      const items: CtVal[] = dom instanceof Uint8Array
        ? Array.from(dom)
        : isTypedTag(dom)
          ? dom.data
          : Array.isArray(dom)
            ? dom
            : [];
      const prev = env.has(expr.iterVar) ? env.get(expr.iterVar) : undefined;
      const had = env.has(expr.iterVar);
      try {
        for (const it of items) {
          tickFuel(ctx);
          env.set(expr.iterVar, it);
          const ok = toBool(evalExprCt(expr.body, env, ctx));
          if (isForall && !ok) return false;
          if (!isForall && ok) return true;
        }
        return isForall;
      } finally {
        if (had) env.set(expr.iterVar, prev!);
        else env.delete(expr.iterVar);
      }
    }
    case "index": {
      const obj = evalExprCt(expr.object, env, ctx);
      const idx = Math.trunc(toNum(evalExprCt(expr.index, env, ctx)));
      if (obj instanceof Uint8Array) return idx >= 0 && idx < obj.length ? obj[idx] : 0;
      if (isTypedTag(obj)) return idx >= 0 && idx < obj.data.length ? obj.data[idx] : 0;
      if (Array.isArray(obj)) return idx >= 0 && idx < obj.length ? obj[idx] : null;
      if (typeof obj === "string") return idx >= 0 && idx < obj.length ? obj[idx] : "";
      throw new CtEvalError("Invalid index target in compile-time const evaluation");
    }
    case "prop": {
      if (expr.object.kind === "ident") {
        const q = `${expr.object.name}.${expr.prop}`;
        if (ctx.consts.has(q)) return ctx.consts.get(q)!;
      }
      const obj = evalExprCt(expr.object, env, ctx);
      if (expr.prop === "len" || expr.prop === "length") {
        if (typeof obj === "string") return obj.length;
        if (obj instanceof Uint8Array) return obj.length;
        if (isTypedTag(obj)) return obj.data.length;
        if (Array.isArray(obj)) return obj.length;
      }
      if (obj && typeof obj === "object" && !Array.isArray(obj) && !(obj instanceof Uint8Array) && !isTypedTag(obj)) {
        return (obj as Record<string, CtVal>)[expr.prop] ?? null;
      }
      throw new CtEvalError(`Unsupported property '.${expr.prop}' in compile-time const evaluation`);
    }
    case "call": {
      // Pure stdlib namespace calls: math.*, bytes.*
      if (expr.callee.kind === "prop" && expr.callee.object.kind === "ident" && PURE_STDLIB_NAMESPACES.has(expr.callee.object.name) && !env.has(expr.callee.object.name)) {
        const ns = expr.callee.object.name;
        const fn = expr.callee.prop;
        const args = expr.args.map((a) => evalExprCt(a, env, ctx));
        if (ns === "math") {
          const a0 = args.length > 0 ? toNum(args[0]) : 0;
          const a1 = args.length > 1 ? toNum(args[1]) : 0;
          if (fn === "abs") return Math.abs(a0);
          if (fn === "floor") return Math.floor(a0);
          if (fn === "ceil") return Math.ceil(a0);
          if (fn === "round") return Math.round(a0);
          if (fn === "trunc") return Math.trunc(a0);
          if (fn === "min") return Math.min(a0, a1);
          if (fn === "max") return Math.max(a0, a1);
          if (fn === "pow") return Math.pow(a0, a1);
          if (fn === "sqrt") return Math.sqrt(a0);
          if (fn === "clamp") return Math.min(toNum(args[2]), Math.max(a1, a0));
          if (fn === "band") return (a0 & a1) >>> 0;
          if (fn === "bor") return (a0 | a1) >>> 0;
          if (fn === "bxor") return (a0 ^ a1) >>> 0;
          if (fn === "bshl" || fn === "shl") return (a0 << a1) >>> 0;
          if (fn === "bshr" || fn === "shr") return a0 >>> a1;
          if (fn === "bnot") return (~a0) >>> 0;
        }
        if (ns === "bytes") {
          if (fn === "fromString" || fn === "from_string") {
            return new TextEncoder().encode(String(args[0] ?? ""));
          }
          if (fn === "len") {
            return args[0] instanceof Uint8Array ? args[0].length : 0;
          }
        }
        throw new CtEvalError(`Unsupported stdlib call '${ns}.${fn}' in compile-time const evaluation`);
      }
      // Dotted bitwise sub-methods (`x.and.not(m)`, `x.shr.u(n)`)
      if (expr.callee.kind === "prop" && expr.callee.object.kind === "prop" && expr.args.length === 1) {
        const ns = expr.callee.object.prop;
        const sub = expr.callee.prop;
        if ((ns === "and" && sub === "not") || (ns === "shr" && sub === "u")) {
          const recv = evalExprCt(expr.callee.object.object, env, ctx);
          const a0 = toNum(evalExprCt(expr.args[0], env, ctx));
          if (typeof recv === "number") {
            if (ns === "and" && sub === "not") return ((recv | 0) & ~(a0 | 0)) >>> 0;
            if (ns === "shr" && sub === "u") return ((recv | 0) >>> (a0 & 31)) >>> 0;
          }
        }
      }
      // Method calls on values (e.g., x.shl(n), x.shr(n), x.and(m), x.or(m), x.xor(m), x.not(), list.push(v))
      if (expr.callee.kind === "prop") {
        const recv = evalExprCt(expr.callee.object, env, ctx);
        const m = expr.callee.prop;
        const args = expr.args.map((a) => evalExprCt(a, env, ctx));
        if (typeof recv === "number") {
          const a0 = args.length > 0 ? toNum(args[0]) : 0;
          if (m === "shl") return ((recv | 0) << (a0 & 31)) >>> 0;
          if (m === "shr") return (recv | 0) >> (a0 & 31);
          if (m === "and" || m === "band") return ((recv | 0) & (a0 | 0)) >>> 0;
          if (m === "or" || m === "bor") return ((recv | 0) | (a0 | 0)) >>> 0;
          if (m === "xor" || m === "bxor") return ((recv | 0) ^ (a0 | 0)) >>> 0;
          if (m === "not" || m === "bnot") return (~(recv | 0)) >>> 0;
        }
        if (typeof recv === "string") {
          if (m === "charCodeAt" || m === "char_code_at" || m === "charCode" || m === "byte") {
            const idx = Math.trunc(toNum(args[0] ?? 0));
            const buf = Buffer.from(recv, "utf8");
            return idx >= 0 && idx < buf.length ? buf[idx]! : -1;
          }
          if (m === "trim") return recv.trim();
          if (m === "upper" || m === "toUpperCase") return recv.toUpperCase();
          if (m === "lower" || m === "toLowerCase") return recv.toLowerCase();
          if (m === "slice") return args.length > 1 ? recv.slice(Math.trunc(toNum(args[0])), Math.trunc(toNum(args[1]))) : recv.slice(Math.trunc(toNum(args[0])));
        }
        if (Array.isArray(recv) && m === "push") {
          recv.push(args[0] ?? null);
          return recv;
        }
        if (isTypedTag(recv) && m === "push") {
          recv.data.push(coerceTypedElem(recv.__ctTyped, args[0] ?? 0));
          return recv as unknown as CtVal;
        }
        throw new CtEvalError(`Unsupported method '.${m}' in compile-time const evaluation`);
      }
      // Built-in pure scalar/collection helpers: int, float, str, bool, len, u8..f64, min, max, abs, floor, ceil, round, bytes
      if (expr.callee.kind === "ident" && !ctx.fns.has(expr.callee.name)) {
        const bn = expr.callee.name;
        const evalArgs = () => expr.args.map((a) => evalExprCt(a, env, ctx));
        if (bn === "bytes" && expr.args.length === 1) {
          const arg = evalExprCt(expr.args[0]!, env, ctx);
          return new TextEncoder().encode(String(arg ?? ""));
        }
        if (bn === "len" && expr.args.length === 1) {
          const a0 = evalExprCt(expr.args[0]!, env, ctx);
          if (typeof a0 === "string" || a0 instanceof Uint8Array || Array.isArray(a0)) return a0.length;
          if (isTypedTag(a0)) return a0.data.length;
          if (a0 && typeof a0 === "object") return Object.keys(a0).length;
          return 0;
        }
        if (bn === "str" && expr.args.length === 1) {
          const a0 = evalExprCt(expr.args[0]!, env, ctx);
          return a0 === null ? "null" : String(a0);
        }
        if (bn === "bool" && expr.args.length === 1) return toBool(evalExprCt(expr.args[0]!, env, ctx));
        if (bn === "int" || bn === "i64") return Math.trunc(toNum(evalArgs()[0] ?? 0));
        if (bn === "float" || bn === "num" || bn === "f64") return toNum(evalArgs()[0] ?? 0);
        if (bn === "f32") return Math.fround(toNum(evalArgs()[0] ?? 0));
        if (bn === "u8") return Math.trunc(toNum(evalArgs()[0] ?? 0)) & 0xff;
        if (bn === "i8") return (Math.trunc(toNum(evalArgs()[0] ?? 0)) << 24) >> 24;
        if (bn === "u16") return Math.trunc(toNum(evalArgs()[0] ?? 0)) & 0xffff;
        if (bn === "i16") return (Math.trunc(toNum(evalArgs()[0] ?? 0)) << 16) >> 16;
        if (bn === "u32") return Math.trunc(toNum(evalArgs()[0] ?? 0)) >>> 0;
        if (bn === "i32") return Math.trunc(toNum(evalArgs()[0] ?? 0)) | 0;
        if (bn === "u64") return Math.max(0, Math.trunc(toNum(evalArgs()[0] ?? 0)));
        if (bn === "abs") return Math.abs(toNum(evalArgs()[0] ?? 0));
        if (bn === "floor") return Math.floor(toNum(evalArgs()[0] ?? 0));
        if (bn === "ceil") return Math.ceil(toNum(evalArgs()[0] ?? 0));
        if (bn === "round") return Math.round(toNum(evalArgs()[0] ?? 0));
        if (bn === "min" && expr.args.length >= 2) {
          const av = evalArgs();
          return Math.min(...av.map(toNum));
        }
        if (bn === "max" && expr.args.length >= 2) {
          const av = evalArgs();
          return Math.max(...av.map(toNum));
        }
      }
      // Fast-path stdlib encoding calls in const initializers (supports SIMD runtime bodies!)
      if (expr.callee.kind === "ident" && expr.callee.name.startsWith("__std_encoding__") && expr.args.length === 1) {
        const fn = expr.callee.name.slice("__std_encoding__".length);
        const a0 = evalExprCt(expr.args[0], env, ctx);
        if (fn === "hexDecode") {
          const clean = String(a0 ?? "").replace(/[\s]+/g, "");
          if (clean.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(clean)) return null;
          return new Uint8Array(Buffer.from(clean, "hex"));
        }
        if (fn === "base64Decode" || fn === "base64UrlDecode") {
          let s = String(a0 ?? "").trim();
          if (fn === "base64UrlDecode") s = s.replace(/-/g, "+").replace(/_/g, "/");
          return new Uint8Array(Buffer.from(s, "base64"));
        }
        if (fn === "hexEncode") {
          const buf = a0 instanceof Uint8Array ? a0 : new TextEncoder().encode(String(a0 ?? ""));
          return Buffer.from(buf).toString("hex");
        }
      }
      // Pure user `fn` call!
      if (expr.callee.kind === "ident" && ctx.fns.has(expr.callee.name)) {
        const fnDecl = ctx.fns.get(expr.callee.name)!;
        if (!ctx.pureFns.has(fnDecl.name)) {
          throw new CtEvalError(`Cannot call impure fn '${fnDecl.name}' in compile-time const initializer`);
        }
        if (ctx.depth >= 64) {
          throw new CtEvalError(`Compile-time call stack depth exceeded (64) calling '${fnDecl.name}'`);
        }
        const argVals = expr.args.map((a) => evalExprCt(a, env, ctx));
        const callEnv = new Map<string, CtVal>();
        for (let i = 0; i < fnDecl.params.length; i++) {
          const p = fnDecl.params[i];
          if (i < argVals.length) callEnv.set(p.name, argVals[i]);
          else if (p.defaultExpr) callEnv.set(p.name, evalExprCt(p.defaultExpr, callEnv, ctx));
          else callEnv.set(p.name, null);
        }
        ctx.depth++;
        try {
          return evalBlockCt(fnDecl.body, callEnv, ctx);
        } catch (sig) {
          if (sig instanceof CtReturn) return sig.value;
          throw sig;
        } finally {
          ctx.depth--;
        }
      }
      throw new CtEvalError("Unsupported call expression in compile-time const evaluation");
    }
    default:
      throw new CtEvalError(`Unsupported expression '${expr.kind}' in compile-time const evaluation`);
  }
}

function evalBlockCt(stmts: Stmt[], env: Map<string, CtVal>, ctx: CtContext): CtVal {
  let last: CtVal = null;
  for (const s of stmts) {
    tickFuel(ctx);
    switch (s.kind) {
      case "var":
        env.set(s.decl.name, evalExprCt(s.decl.init, env, ctx));
        break;
      case "assign": {
        const rhs = evalExprCt(s.value, env, ctx);
        if (s.op === "=") {
          env.set(s.name, rhs);
        } else {
          const cur = env.get(s.name) ?? 0;
          if (s.op === "+=") env.set(s.name, typeof cur === "string" || typeof rhs === "string" ? String(cur) + String(rhs) : toNum(cur) + toNum(rhs));
          else if (s.op === "-=") env.set(s.name, toNum(cur) - toNum(rhs));
          else if (s.op === "*=") env.set(s.name, toNum(cur) * toNum(rhs));
          else if (s.op === "/=") {
            const rv = toNum(rhs);
            if (rv === 0) throw new CtEvalError("Division by zero in compile-time const evaluation");
            env.set(s.name, toNum(cur) / rv);
          } else if (s.op === "%=") {
            const rv = toNum(rhs);
            if (rv === 0) throw new CtEvalError("Modulo by zero in compile-time const evaluation");
            env.set(s.name, toNum(cur) % rv);
          } else {
            throw new CtEvalError(`Unsupported compound assignment '${s.op}' in compile-time const evaluation`);
          }
        }
        break;
      }
      case "index_assign": {
        const target = evalExprCt(s.target, env, ctx);
        const idx = Math.trunc(toNum(evalExprCt(s.index, env, ctx)));
        const val = evalExprCt(s.value, env, ctx);
        const applyOp = (cur: CtVal): number => {
          if (s.op === "+=") return toNum(cur) + toNum(val);
          if (s.op === "-=") return toNum(cur) - toNum(val);
          return toNum(val);
        };
        if (target instanceof Uint8Array) {
          if (idx >= 0 && idx < target.length) target[idx] = applyOp(target[idx]!) & 0xff;
        } else if (isTypedTag(target)) {
          if (idx >= 0 && idx < target.data.length) target.data[idx] = coerceTypedElem(target.__ctTyped, applyOp(target.data[idx]!));
        } else if (Array.isArray(target)) {
          if (idx >= 0 && idx < target.length) target[idx] = s.op === "=" ? val : applyOp(target[idx]!);
        } else {
          throw new CtEvalError("Invalid index assignment target in compile-time const evaluation");
        }
        break;
      }
      case "if":
        if (toBool(evalExprCt(s.cond, env, ctx))) {
          last = evalBlockCt(s.thenBranch, env, ctx);
        } else if (s.elseBranch) {
          last = evalBlockCt(s.elseBranch, env, ctx);
        }
        break;
      case "for": {
        if (s.iterable.kind === "range") {
          const lo = Math.trunc(toNum(evalExprCt(s.iterable.start, env, ctx)));
          const hi = Math.trunc(toNum(evalExprCt(s.iterable.end, env, ctx)));
          const lastIdx = s.iterable.inclusive ? hi : hi - 1;
          for (let i = lo; i <= lastIdx; i++) {
            tickFuel(ctx);
            env.set(s.iterVar, i);
            try {
              evalBlockCt(s.body, env, ctx);
            } catch (sig) {
              if (sig instanceof CtBreak) break;
              if (sig instanceof CtContinue) continue;
              throw sig;
            }
          }
        } else {
          const iter = evalExprCt(s.iterable, env, ctx);
          const items: CtVal[] = iter instanceof Uint8Array
            ? Array.from(iter)
            : isTypedTag(iter)
              ? iter.data
              : Array.isArray(iter)
                ? iter
                : [];
          for (const it of items) {
            tickFuel(ctx);
            env.set(s.iterVar, it);
            try {
              evalBlockCt(s.body, env, ctx);
            } catch (sig) {
              if (sig instanceof CtBreak) break;
              if (sig instanceof CtContinue) continue;
              throw sig;
            }
          }
        }
        break;
      }
      case "while": {
        while (toBool(evalExprCt(s.cond, env, ctx))) {
          tickFuel(ctx);
          try {
            evalBlockCt(s.body, env, ctx);
          } catch (sig) {
            if (sig instanceof CtBreak) break;
            if (sig instanceof CtContinue) continue;
            throw sig;
          }
        }
        break;
      }
      case "break":
        throw new CtBreak();
      case "continue":
        throw new CtContinue();
      case "return":
        throw new CtReturn(s.value ? evalExprCt(s.value, env, ctx) : null);
      case "expr":
        last = evalExprCt(s.expr, env, ctx);
        break;
      case "struct_inv_check":
        if (!toBool(evalExprCt(s.cond, env, ctx))) {
          throw new CtEvalError(`Struct '${s.structName}' violated invariant #${s.index + 1}`);
        }
        break;
      default:
        throw new CtEvalError(`Unsupported statement '${s.kind}' in compile-time const evaluation`);
    }
  }
  return last;
}

export function ctValToAstExpr(val: CtVal, span: Span): Expr {
  if (val === null) return { kind: "null", span };
  if (typeof val === "boolean") return { kind: "bool", value: val, span };
  if (typeof val === "number") {
    return Number.isInteger(val)
      ? { kind: "int", value: val, span }
      : { kind: "float", value: val, span };
  }
  if (typeof val === "string") {
    return { kind: "string", parts: [{ kind: "text", value: val }], span };
  }
  if (val instanceof Uint8Array) {
    let hex = "";
    for (let i = 0; i < val.length; i++) hex += val[i].toString(16).padStart(2, "0");
    return { kind: "bytes_lit", hex, span };
  }
  if (isTypedTag(val)) {
    return {
      kind: "list",
      items: val.data.map((n) =>
        Number.isInteger(n)
          ? { kind: "int" as const, value: n, span }
          : { kind: "float" as const, value: n, span },
      ),
      span,
    };
  }
  if (Array.isArray(val)) {
    return { kind: "list", items: val.map((it) => ctValToAstExpr(it, span)), span };
  }
  const entries = Object.entries(val).map(([key, v]) => ({ key, value: ctValToAstExpr(v, span) }));
  return { kind: "record", entries, span };
}

export function astLiteralToCtVal(expr: Expr): CtVal | undefined {
  switch (expr.kind) {
    case "int":
    case "float":
      return expr.value;
    case "bool": return expr.value;
    case "null": return null;
    case "raw": return expr.value;
    case "string":
      if (expr.parts.every((p) => p.kind === "text")) {
        return expr.parts.map((p) => (p.kind === "text" ? p.value : "")).join("");
      }
      return undefined;
    case "bytes_lit": {
      const hex = expr.hex.replace(/\s+/g, "");
      const out = new Uint8Array(hex.length / 2);
      for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
      return out;
    }
    case "list": {
      const out: CtVal[] = [];
      for (const it of expr.items) {
        const v = astLiteralToCtVal(it);
        if (v === undefined) return undefined;
        out.push(v);
      }
      return out;
    }
    case "record": {
      const obj: Record<string, CtVal> = {};
      for (const en of expr.entries) {
        const v = astLiteralToCtVal(en.value);
        if (v === undefined) return undefined;
        obj[en.key] = v;
      }
      return obj;
    }
    default:
      return undefined;
  }
}

/**
 * Attempts to compile-time evaluate a `const` declaration's initializer using pure user functions.
 * Returns `{ ok: true, expr, val }` on success, or `{ ok: false, error }` if evaluation failed.
 */
export function tryEvalComptimeConst(
  cd: ConstDecl,
  priorConsts: Map<string, CtVal>,
  fnsByName: Map<string, FnDecl>,
  pureFns: Set<string>,
  fuelLimit = 1_000_000,
): { ok: true; expr: Expr; val: CtVal } | { ok: false; error: string } {
  const ctx: CtContext = {
    fns: fnsByName,
    pureFns,
    consts: priorConsts,
    fuel: fuelLimit,
    depth: 0,
  };
  try {
    const val = evalExprCt(cd.value, new Map(), ctx);
    return { ok: true, expr: ctValToAstExpr(val, cd.value.span), val };
  } catch (err: any) {
    return { ok: false, error: err?.message ?? String(err) };
  }
}
