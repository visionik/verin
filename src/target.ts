import type { Expr, MatchArm, MatchPattern, Program, Span, StateDecl, Stmt } from "./ast.ts";

/**
 * Returns true if `name` is an internal compiler-synthesized durable variable
 * (e.g., SCXML internal queue / history registers, parallel/child-machine bookkeeping,
 * retry counters, or `__prev__` history) that should be hidden from user-facing
 * traces, diffs, formal models, and inspector UIs by default.
 */
export function isInternalCompilerVar(name: string): boolean {
  return (
    name.startsWith("__scxml_") ||
    name.startsWith("__shist_") ||
    name.startsWith("__dhist_") ||
    name.startsWith("__sc_") ||
    name.startsWith("__par_") ||
    name.startsWith("__rep_") ||
    name.startsWith("__retry_") ||
    name === "__prev__" ||
    name === "__tless_tr"
  );
}

/** Returns a shallow copy of `vars` containing only user-declared durable variables. */
export function filterUserVars(vars: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(vars)) {
    if (!isInternalCompilerVar(k)) out[k] = v;
  }
  return out;
}

export interface CompileTarget {
  backend: "wasm" | "llvm" | "formal";
  simd: boolean;
  arch: "wasm32" | "x86_64" | "arm64";
  os: "linux" | "darwin" | "windows" | "wasi" | "browser";
}

export function defaultWasmTarget(simd = true): CompileTarget {
  return { backend: "wasm", simd, arch: "wasm32", os: "wasi" };
}

export function defaultLlvmTarget(): CompileTarget {
  const arch: "x86_64" | "arm64" = process.arch === "arm64" ? "arm64" : "x86_64";
  const os: CompileTarget["os"] =
    process.platform === "darwin" ? "darwin" : process.platform === "win32" ? "windows" : "linux";
  return { backend: "llvm", simd: true, arch, os };
}

export function formalTarget(): CompileTarget {
  return { backend: "formal", simd: false, arch: "wasm32", os: "wasi" };
}

export type TargetMatchKind = "target" | "os" | "arch" | "backend" | "kind" | "endian" | "ptr.bytes";

/**
 * Returns the compile-time target match dimension if `expr` is `match target`,
 * `match target.os`, `match target.arch`, `match target.backend`, `match target.kind`,
 * `match target.endian`, or `match target.ptr.bytes`; otherwise `null`.
 */
export function getTargetMatchKind(subject: Expr): TargetMatchKind | null {
  if (subject.kind === "ident" && subject.name === "target") return "target";
  if (subject.kind === "prop" && subject.object.kind === "ident" && subject.object.name === "target") {
    if (
      subject.prop === "os" ||
      subject.prop === "arch" ||
      subject.prop === "backend" ||
      subject.prop === "kind" ||
      subject.prop === "endian"
    ) {
      return subject.prop;
    }
  }
  if (
    subject.kind === "prop" &&
    subject.prop === "bytes" &&
    subject.object.kind === "prop" &&
    subject.object.prop === "ptr" &&
    subject.object.object.kind === "ident" &&
    subject.object.object.name === "target"
  ) {
    return "ptr.bytes";
  }
  return null;
}

function normalizeTargetVal(kind: TargetMatchKind, v: string): string {
  if (kind === "os" && (v === "macos" || v === "darwin")) return "macos";
  if (kind === "arch" && (v === "aarch64" || v === "arm64")) return "aarch64";
  return v;
}

export function evalTargetScalar(kind: TargetMatchKind, target: CompileTarget): string | number | null {
  if (kind === "os") return target.os === "darwin" ? "macos" : target.os;
  if (kind === "arch") return target.arch === "arm64" ? "aarch64" : target.arch;
  if (kind === "backend") return target.backend;
  if (kind === "kind") return target.backend === "llvm" ? "native" : target.backend;
  if (kind === "endian") return "little";
  if (kind === "ptr.bytes") return target.arch === "wasm32" ? 4 : 8;
  return null;
}

/** Returns true if `expr` references `target.*` anywhere. */
export function exprReferencesTarget(e: Expr | undefined): boolean {
  if (!e) return false;
  if (getTargetMatchKind(e) !== null) return true;
  switch (e.kind) {
    case "binary": return exprReferencesTarget(e.left) || exprReferencesTarget(e.right);
    case "unary": return exprReferencesTarget(e.expr);
    case "ternary": return exprReferencesTarget(e.cond) || exprReferencesTarget(e.thenExpr) || exprReferencesTarget(e.elseExpr);
    case "prop": return exprReferencesTarget(e.object);
    default: return false;
  }
}

function evalTargetConstVal(e: Expr, target: CompileTarget): string | number | boolean | null {
  const tk = getTargetMatchKind(e);
  if (tk && tk !== "target") return evalTargetScalar(tk, target);
  if (e.kind === "string" && e.parts.length === 1 && e.parts[0].kind === "text") return e.parts[0].value;
  if (e.kind === "int") return e.value;
  if (e.kind === "bool") return e.value;
  if (e.kind === "unary" && e.op === "!") {
    const v = evalTargetConstVal(e.expr, target);
    return typeof v === "boolean" ? !v : null;
  }
  if (e.kind === "binary") {
    if (e.op === "&&" || e.op === "||") {
      const l = evalTargetConstVal(e.left, target);
      if (typeof l !== "boolean") return null;
      if (e.op === "&&" && !l) return false;
      if (e.op === "||" && l) return true;
      const r = evalTargetConstVal(e.right, target);
      return typeof r === "boolean" ? r : null;
    }
    if (e.op === "==" || e.op === "!=") {
      const l = evalTargetConstVal(e.left, target);
      const r = evalTargetConstVal(e.right, target);
      if (l === null || r === null) return null;
      const lk = getTargetMatchKind(e.left);
      const rk = getTargetMatchKind(e.right);
      const dim = lk ?? rk;
      let eq: boolean;
      if (typeof l === "string" && typeof r === "string" && dim) {
        eq = normalizeTargetVal(dim, l) === normalizeTargetVal(dim, r);
      } else {
        eq = l === r;
      }
      return e.op === "==" ? eq : !eq;
    }
  }
  return null;
}

/**
 * Evaluates a compile-time `if <cond>` expression when it depends on `target.*`.
 * Returns `true`/`false` if evaluable, or `null` for ordinary runtime conditions.
 */
export function evalTargetBoolExpr(cond: Expr, target: CompileTarget): boolean | null {
  if (!exprReferencesTarget(cond)) return null;
  const v = evalTargetConstVal(cond, target);
  return typeof v === "boolean" ? v : null;
}

export function matchArmHasWildcard(pat: MatchPattern): boolean {
  if (pat.kind === "wildcard") return true;
  if (pat.kind === "or") return pat.patterns.some(matchArmHasWildcard);
  return false;
}

/**
 * Evaluates a single `match target` / `match target.*` pattern at compile time.
 * For `backend === "formal"`, only wildcard `_` matches (guaranteeing formal models
 * always verify the canonical portable fallback!).
 */
export function evalTargetPattern(pat: MatchPattern, kind: TargetMatchKind, target: CompileTarget): boolean {
  if (pat.kind === "wildcard") return true;
  if (pat.kind === "or") return pat.patterns.some((p) => evalTargetPattern(p, kind, target));
  if (target.backend === "formal") return false;

  if (kind === "target") {
    if (pat.kind === "binding") {
      if (pat.name === "wasm") return target.backend === "wasm";
      if (pat.name === "llvm") return target.backend === "llvm";
      return false;
    }
    if (pat.kind === "enum_variant") {
      if (pat.enumName === "wasm" && pat.variant === "simd") return target.backend === "wasm" && target.simd;
      if (pat.enumName === "llvm" && pat.variant === "x86_64") return target.backend === "llvm" && target.arch === "x86_64";
      if (pat.enumName === "llvm" && pat.variant === "arm64") return target.backend === "llvm" && target.arch === "arm64";
      if (pat.enumName === "llvm" && pat.variant === "simd") return target.backend === "llvm" && target.simd;
      return false;
    }
    if (pat.kind === "literal" && typeof pat.value === "string") {
      if (pat.value === "wasm") return target.backend === "wasm";
      if (pat.value === "wasm.simd") return target.backend === "wasm" && target.simd;
      if (pat.value === "llvm") return target.backend === "llvm";
      if (pat.value === "llvm.x86_64") return target.backend === "llvm" && target.arch === "x86_64";
      if (pat.value === "llvm.arm64") return target.backend === "llvm" && target.arch === "arm64";
      return false;
    }
    return false;
  }

  const actual = evalTargetScalar(kind, target);
  if (actual === null) return false;
  if (typeof actual === "number") {
    return pat.kind === "literal" && typeof pat.value === "number" && pat.value === actual;
  }
  if (pat.kind === "literal" && typeof pat.value === "string") {
    return normalizeTargetVal(kind, pat.value) === normalizeTargetVal(kind, actual);
  }
  if (pat.kind === "binding") {
    return normalizeTargetVal(kind, pat.name) === normalizeTargetVal(kind, actual);
  }
  return false;
}

export function selectTargetArm(arms: MatchArm[], kind: TargetMatchKind, target: CompileTarget): MatchArm | null {
  for (const arm of arms) {
    if (evalTargetPattern(arm.pattern, kind, target)) return arm;
  }
  return null;
}

/**
 * Compile-time zero-overhead pruning of `match target` / `match target.*`:
 * Replaces every target match with ONLY the winning arm's body/expression,
 * leaving 0 bytes and 0 instructions of dispatch overhead in the emitted output!
 */
export function lowerTargetMatchesInExpr(expr: Expr, target: CompileTarget): Expr {
  const tkDirect = getTargetMatchKind(expr);
  if (tkDirect && tkDirect !== "target") {
    const sc = evalTargetScalar(tkDirect, target);
    if (typeof sc === "string") {
      return { kind: "string", parts: [{ kind: "text", value: sc }], span: expr.span };
    }
    if (typeof sc === "number") {
      return { kind: "int", value: sc, span: expr.span };
    }
  }
  switch (expr.kind) {
    case "match": {
      const tKind = getTargetMatchKind(expr.subject);
      if (tKind) {
        const winner = selectTargetArm(expr.arms, tKind, target);
        if (!winner || winner.body.length === 0) return { kind: "null", span: expr.span };
        const loweredBody = lowerTargetMatchesInStmts(winner.body, target);
        if (loweredBody.length === 1 && loweredBody[0].kind === "expr") {
          return loweredBody[0].expr;
        }
        // Multi-statement expression position: keep a 1-arm trivial wildcard match only if needed
        return {
          kind: "match",
          subject: { kind: "int", value: 0, span: expr.span },
          arms: [{ pattern: { kind: "wildcard", span: winner.span }, body: loweredBody, span: winner.span }],
          span: expr.span,
        };
      }
      return {
        ...expr,
        subject: lowerTargetMatchesInExpr(expr.subject, target),
        arms: expr.arms.map((a) => ({
          ...a,
          guard: a.guard ? lowerTargetMatchesInExpr(a.guard, target) : undefined,
          body: lowerTargetMatchesInStmts(a.body, target),
        })),
      };
    }
    case "binary":
      return { ...expr, left: lowerTargetMatchesInExpr(expr.left, target), right: lowerTargetMatchesInExpr(expr.right, target) };
    case "unary":
    case "try":
    case "try_propagate":
    case "spread":
      return { ...expr, expr: lowerTargetMatchesInExpr(expr.expr, target) };
    case "ternary":
      return {
        ...expr,
        cond: lowerTargetMatchesInExpr(expr.cond, target),
        thenExpr: lowerTargetMatchesInExpr(expr.thenExpr, target),
        elseExpr: lowerTargetMatchesInExpr(expr.elseExpr, target),
      };
    case "prop":
      return { ...expr, object: lowerTargetMatchesInExpr(expr.object, target) };
    case "index":
      return { ...expr, object: lowerTargetMatchesInExpr(expr.object, target), index: lowerTargetMatchesInExpr(expr.index, target) };
    case "call":
      return {
        ...expr,
        callee: lowerTargetMatchesInExpr(expr.callee, target),
        args: expr.args.map((a) => lowerTargetMatchesInExpr(a, target)),
        namedArgs: expr.namedArgs.map((na) => ({ ...na, value: lowerTargetMatchesInExpr(na.value, target) })),
      };
    case "list":
      return { ...expr, items: expr.items.map((it) => lowerTargetMatchesInExpr(it, target)) };
    case "record":
      return { ...expr, entries: expr.entries.map((en) => ({ ...en, value: lowerTargetMatchesInExpr(en.value, target) })) };
    case "struct_lit":
      return { ...expr, entries: expr.entries.map((f) => ({ ...f, value: lowerTargetMatchesInExpr(f.value, target) })) };
    case "struct_with":
      return {
        ...expr,
        base: lowerTargetMatchesInExpr(expr.base, target),
        entries: expr.entries.map((f) => ({ ...f, value: lowerTargetMatchesInExpr(f.value, target) })),
      };
    case "typed_array":
      return {
        ...expr,
        sizeExpr: expr.sizeExpr ? lowerTargetMatchesInExpr(expr.sizeExpr, target) : undefined,
        fillExpr: expr.fillExpr ? lowerTargetMatchesInExpr(expr.fillExpr, target) : undefined,
        capExpr: expr.capExpr ? lowerTargetMatchesInExpr(expr.capExpr, target) : undefined,
      };
    case "range":
      return { ...expr, start: lowerTargetMatchesInExpr(expr.start, target), end: lowerTargetMatchesInExpr(expr.end, target) };
    case "quantifier":
      return {
        ...expr,
        domain: lowerTargetMatchesInExpr(expr.domain, target),
        body: lowerTargetMatchesInExpr(expr.body, target),
      };
    case "string":
      return { ...expr, parts: expr.parts.map((p) => (p.kind === "expr" ? { kind: "expr", expr: lowerTargetMatchesInExpr(p.expr, target) } : p)) };
    case "shell":
      return { ...expr, parts: expr.parts.map((p) => (p.kind === "expr" ? { kind: "expr", expr: lowerTargetMatchesInExpr(p.expr, target) } : p)) };
    case "lambda":
      return { ...expr, body: lowerTargetMatchesInExpr(expr.body, target) };
    case "pipe":
      return {
        ...expr,
        left: lowerTargetMatchesInExpr(expr.left, target),
        stage:
          expr.stage.kind === "lambda"
            ? { ...expr.stage, body: lowerTargetMatchesInExpr(expr.stage.body, target) }
            : expr.stage.kind === "verb"
              ? {
                  ...expr.stage,
                  args: expr.stage.args.map((a) => lowerTargetMatchesInExpr(a, target)),
                  namedArgs: expr.stage.namedArgs.map((na) => ({ ...na, value: lowerTargetMatchesInExpr(na.value, target) })),
                }
              : {
                  ...expr.stage,
                  parts: expr.stage.parts.map((p) => (p.kind === "expr" ? { kind: "expr", expr: lowerTargetMatchesInExpr(p.expr, target) } : p)),
                },
      };
    case "transact":
    case "try_block":
    case "with_ctx":
    case "within":
    case "cd":
      return { ...expr, body: lowerTargetMatchesInStmts(expr.body, target) };
    case "concurrent_expr":
      return { ...expr, branches: expr.branches.map((b) => ({ ...b, expr: lowerTargetMatchesInExpr(b.expr, target) })) };
    default:
      return expr;
  }
}

export function lowerTargetMatchesInStmts(stmts: Stmt[], target: CompileTarget): Stmt[] {
  const out: Stmt[] = [];
  for (const s of stmts) {
    // Statement-position `match target { ... }`: splice winning arm statements directly (0 overhead!)
    if (s.kind === "expr" && s.expr.kind === "match") {
      const tKind = getTargetMatchKind(s.expr.subject);
      if (tKind) {
        const winner = selectTargetArm(s.expr.arms, tKind, target);
        if (winner) out.push(...lowerTargetMatchesInStmts(winner.body, target));
        continue;
      }
    }
    switch (s.kind) {
      case "assign":
        out.push({ ...s, value: lowerTargetMatchesInExpr(s.value, target) });
        break;
      case "index_assign":
        out.push({
          ...s,
          target: lowerTargetMatchesInExpr(s.target, target),
          index: lowerTargetMatchesInExpr(s.index, target),
          value: lowerTargetMatchesInExpr(s.value, target),
        });
        break;
      case "var":
        out.push({ ...s, decl: { ...s.decl, init: lowerTargetMatchesInExpr(s.decl.init, target) } });
        break;
      case "if": {
        const tb = evalTargetBoolExpr(s.cond, target);
        if (tb !== null) {
          const chosen = tb ? s.thenBranch : s.elseBranch;
          out.push(...lowerTargetMatchesInStmts(chosen, target));
          break;
        }
        out.push({
          ...s,
          cond: lowerTargetMatchesInExpr(s.cond, target),
          thenBranch: lowerTargetMatchesInStmts(s.thenBranch, target),
          elseBranch: lowerTargetMatchesInStmts(s.elseBranch, target),
        });
        break;
      }
      case "for":
        out.push({
          ...s,
          iterable: lowerTargetMatchesInExpr(s.iterable, target),
          body: lowerTargetMatchesInStmts(s.body, target),
        });
        break;
      case "return":
        out.push({ ...s, value: s.value ? lowerTargetMatchesInExpr(s.value, target) : undefined });
        break;
      case "expr":
        out.push({ ...s, expr: lowerTargetMatchesInExpr(s.expr, target) });
        break;
      case "emit":
        out.push({ ...s, args: s.args.map((a) => lowerTargetMatchesInExpr(a, target)) });
        break;
      case "transition":
        out.push({ ...s, target: { ...s.target, args: s.target.args.map((a) => lowerTargetMatchesInExpr(a, target)) } });
        break;
      case "defer":
        out.push({ ...s, body: lowerTargetMatchesInStmts(s.body, target) });
        break;
      case "assert":
        out.push({
          ...s,
          cond: lowerTargetMatchesInExpr(s.cond, target),
          message: s.message ? lowerTargetMatchesInExpr(s.message, target) : undefined,
        });
        break;
      case "rollback":
        out.push({ ...s, reason: s.reason ? lowerTargetMatchesInExpr(s.reason, target) : undefined });
        break;
      default:
        out.push(s);
    }
  }
  return out;
}

function hasTargetMatchInExpr(e: Expr | undefined): boolean {
  if (!e) return false;
  if (getTargetMatchKind(e) !== null) return true;
  switch (e.kind) {
    case "match":
      if (getTargetMatchKind(e.subject) !== null) return true;
      if (hasTargetMatchInExpr(e.subject)) return true;
      for (const a of e.arms) {
        if (hasTargetMatchInExpr(a.guard) || hasTargetMatchInStmts(a.body)) return true;
      }
      return false;
    case "binary":
      return hasTargetMatchInExpr(e.left) || hasTargetMatchInExpr(e.right);
    case "unary":
    case "try":
    case "try_propagate":
    case "spread":
      return hasTargetMatchInExpr(e.expr);
    case "ternary":
      return hasTargetMatchInExpr(e.cond) || hasTargetMatchInExpr(e.thenExpr) || hasTargetMatchInExpr(e.elseExpr);
    case "prop":
      return hasTargetMatchInExpr(e.object);
    case "index":
      return hasTargetMatchInExpr(e.object) || hasTargetMatchInExpr(e.index);
    case "call":
      if (hasTargetMatchInExpr(e.callee)) return true;
      for (const a of e.args) if (hasTargetMatchInExpr(a)) return true;
      for (const n of e.namedArgs) if (hasTargetMatchInExpr(n.value)) return true;
      return false;
    case "list":
      for (const it of e.items) if (hasTargetMatchInExpr(it)) return true;
      return false;
    case "record":
      for (const en of e.entries) if (hasTargetMatchInExpr(en.value)) return true;
      return false;
    case "struct_lit":
      for (const f of e.entries) if (hasTargetMatchInExpr(f.value)) return true;
      return false;
    case "struct_with":
      if (hasTargetMatchInExpr(e.base)) return true;
      for (const f of e.entries) if (hasTargetMatchInExpr(f.value)) return true;
      return false;
    case "typed_array":
      return hasTargetMatchInExpr(e.sizeExpr) || hasTargetMatchInExpr(e.fillExpr) || hasTargetMatchInExpr(e.capExpr);
    case "range":
      return hasTargetMatchInExpr(e.start) || hasTargetMatchInExpr(e.end);
    case "quantifier":
      return hasTargetMatchInExpr(e.domain) || hasTargetMatchInExpr(e.predicate);
    case "string":
    case "shell":
      for (const p of e.parts) if (p.kind === "expr" && hasTargetMatchInExpr(p.expr)) return true;
      return false;
    case "lambda":
      return hasTargetMatchInExpr(e.body);
    case "pipe":
      if (hasTargetMatchInExpr(e.left)) return true;
      if (e.stage.kind === "lambda") return hasTargetMatchInExpr(e.stage.body);
      if (e.stage.kind === "verb") {
        for (const a of e.stage.args) if (hasTargetMatchInExpr(a)) return true;
        for (const n of e.stage.namedArgs) if (hasTargetMatchInExpr(n.value)) return true;
      }
      return false;
    case "transact":
    case "try_block":
    case "with_ctx":
    case "within":
    case "cd":
      return hasTargetMatchInStmts(e.body);
    case "concurrent_expr":
      for (const b of e.branches) if (hasTargetMatchInExpr(b.expr)) return true;
      return false;
    default:
      return false;
  }
}

function hasTargetMatchInStmts(stmts: Stmt[]): boolean {
  for (let i = 0; i < stmts.length; i++) {
    const s = stmts[i]!;
    switch (s.kind) {
      case "expr":
        if (hasTargetMatchInExpr(s.expr)) return true;
        break;
      case "assign":
      case "var":
        if (hasTargetMatchInExpr(s.value)) return true;
        break;
      case "index_assign":
        if (hasTargetMatchInExpr(s.target) || hasTargetMatchInExpr(s.index) || hasTargetMatchInExpr(s.value)) return true;
        break;
      case "destructure_assign":
        if (hasTargetMatchInExpr(s.value)) return true;
        break;
      case "if":
        if (hasTargetMatchInExpr(s.cond) || hasTargetMatchInStmts(s.thenBranch) || hasTargetMatchInStmts(s.elseBranch)) return true;
        break;
      case "for":
        if (hasTargetMatchInExpr(s.iterable) || hasTargetMatchInStmts(s.body)) return true;
        break;
      case "repeat_until":
        if (hasTargetMatchInStmts(s.body) || hasTargetMatchInExpr(s.cond) || hasTargetMatchInExpr(s.limit)) return true;
        break;
      case "return":
        if (hasTargetMatchInExpr(s.value)) return true;
        break;
      case "goto":
        for (const a of s.target.args) if (hasTargetMatchInExpr(a)) return true;
        break;
      case "emit":
        if (hasTargetMatchInExpr(s.payload)) return true;
        break;
      case "assert":
        if (hasTargetMatchInExpr(s.cond)) return true;
        break;
      case "defer":
        if (hasTargetMatchInStmts(s.body)) return true;
        break;
      case "rollback":
        if (hasTargetMatchInExpr(s.reason)) return true;
        break;
    }
  }
  return false;
}

function hasTargetMatchInStates(states: StateDecl[]): boolean {
  for (const st of states) {
    for (const p of st.params) if (hasTargetMatchInExpr(p.defaultExpr)) return true;
    for (const v of st.vars) if (hasTargetMatchInExpr(v.init)) return true;
    if (hasTargetMatchInStmts(st.entry) || hasTargetMatchInStmts(st.body) || hasTargetMatchInStmts(st.exit)) return true;
    for (const h of st.onHandlers) {
      if (hasTargetMatchInExpr(h.guard) || hasTargetMatchInStmts(h.action)) return true;
      if (h.target) for (const a of h.target.args) if (hasTargetMatchInExpr(a)) return true;
    }
    for (const t of st.timers) {
      if (hasTargetMatchInExpr(t.guard) || hasTargetMatchInStmts(t.action)) return true;
      if (t.target) for (const a of t.target.args) if (hasTargetMatchInExpr(a)) return true;
    }
  }
  return false;
}

export function lowerTargetMatchesInStates(states: StateDecl[], target: CompileTarget): StateDecl[] {
  if (!hasTargetMatchInStates(states)) return states;
  return states.map((st) => ({
    ...st,
    vars: st.vars.map((v) => ({ ...v, init: lowerTargetMatchesInExpr(v.init, target) })),
    entry: lowerTargetMatchesInStmts(st.entry, target),
    body: lowerTargetMatchesInStmts(st.body, target),
    exit: lowerTargetMatchesInStmts(st.exit, target),
    onHandlers: st.onHandlers.map((h) => ({
      ...h,
      guard: h.guard ? lowerTargetMatchesInExpr(h.guard, target) : undefined,
      action: lowerTargetMatchesInStmts(h.action, target),
      target: h.target ? { ...h.target, args: h.target.args.map((a) => lowerTargetMatchesInExpr(a, target)) } : undefined,
    })),
    timers: st.timers.map((t) => ({
      ...t,
      guard: t.guard ? lowerTargetMatchesInExpr(t.guard, target) : undefined,
      action: lowerTargetMatchesInStmts(t.action, target),
      target: t.target ? { ...t.target, args: t.target.args.map((a) => lowerTargetMatchesInExpr(a, target)) } : undefined,
    })),
  }));
}

function spliceProgram(dst: Program, src: Program): void {
  for (const u of src.uses) if (!dst.uses.includes(u)) dst.uses.push(u);
  dst.imports.push(...src.imports);
  if (src.consts?.length) (dst.consts ??= []).push(...src.consts);
  if (src.enums?.length) (dst.enums ??= []).push(...src.enums);
  if (src.bitsets?.length) (dst.bitsets ??= []).push(...src.bitsets);
  if (src.structs?.length) (dst.structs ??= []).push(...src.structs);
  if (src.impls?.length) (dst.impls ??= []).push(...src.impls);
  dst.policies.push(...src.policies);
  dst.traits.push(...src.traits);
  dst.contracts.push(...src.contracts);
  dst.views.push(...src.views);
  dst.fns.push(...src.fns);
  if (src.externFns?.length) (dst.externFns ??= []).push(...src.externFns);
  if (src.hostFns?.length) (dst.hostFns ??= []).push(...src.hostFns);
  dst.inputs.push(...src.inputs);
  dst.vars.push(...src.vars);
  dst.secrets.push(...src.secrets);
  dst.states.push(...src.states);
  dst.topStmts.push(...src.topStmts);
}

/**
 * Evaluates top-level compile-time `if`/`match` declaration blocks on `target.*`
 * and splices ONLY the winning declarations into `prog`, recursively.
 */
export function lowerTargetConditionalsInProgram(prog: Program, target: CompileTarget): Program {
  let out: Program = prog;
  if (prog.conditionalDecls && prog.conditionalDecls.length > 0) {
    out = {
      ...prog,
      uses: [...prog.uses],
      imports: [...prog.imports],
      consts: [...(prog.consts ?? [])],
      enums: [...(prog.enums ?? [])],
      bitsets: [...(prog.bitsets ?? [])],
      structs: [...(prog.structs ?? [])],
      impls: [...(prog.impls ?? [])],
      policies: [...prog.policies],
      traits: [...prog.traits],
      contracts: [...prog.contracts],
      views: [...prog.views],
      fns: [...prog.fns],
      externFns: [...(prog.externFns ?? [])],
      hostFns: [...(prog.hostFns ?? [])],
      inputs: [...prog.inputs],
      vars: [...prog.vars],
      secrets: [...prog.secrets],
      states: [...prog.states],
      topStmts: [...prog.topStmts],
      conditionalDecls: [],
    };
    for (const cd of prog.conditionalDecls) {
      if (cd.kind === "if") {
        const res = evalTargetBoolExpr(cd.cond, target);
        if (res === true) {
          spliceProgram(out, lowerTargetConditionalsInProgram(cd.thenProg, target));
        } else if (res === false && cd.elseProg) {
          spliceProgram(out, lowerTargetConditionalsInProgram(cd.elseProg, target));
        }
      } else {
        const tk = getTargetMatchKind(cd.subject);
        if (tk) {
          for (const arm of cd.arms) {
            if (evalTargetPattern(arm.pattern, tk, target)) {
              spliceProgram(out, lowerTargetConditionalsInProgram(arm.prog, target));
              break;
            }
          }
        }
      }
    }
  }
  return lowerTargetMatchesInProgram(out, target);
}

function stmtsShadowTarget(stmts: Stmt[]): boolean {
  for (const s of stmts) {
    if ((s.kind === "assign" || s.kind === "var") && s.name === "target") return true;
    if (s.kind === "destructure_assign" && s.names.includes("target")) return true;
    if (s.kind === "for" && s.varName === "target") return true;
    if (s.kind === "if" && (stmtsShadowTarget(s.thenBranch) || stmtsShadowTarget(s.elseBranch))) return true;
    if (s.kind === "for" && stmtsShadowTarget(s.body)) return true;
    if (s.kind === "repeat_until" && stmtsShadowTarget(s.body)) return true;
    if (s.kind === "defer" && stmtsShadowTarget(s.body)) return true;
  }
  return false;
}

export function lowerTargetMatchesInProgram(prog: Program, target: CompileTarget): Program {
  let found = Boolean(prog.conditionalDecls && prog.conditionalDecls.length > 0);
  if (!found) for (const c of prog.consts ?? []) if (hasTargetMatchInExpr(c.value)) { found = true; break; }
  if (!found) for (const inp of prog.inputs) if (hasTargetMatchInExpr(inp.defaultExpr)) { found = true; break; }
  if (!found) for (const v of prog.vars) if (hasTargetMatchInExpr(v.init)) { found = true; break; }
  if (!found) for (const fn of prog.fns) if (hasTargetMatchInStmts(fn.body)) { found = true; break; }
  if (!found) for (const vw of prog.views ?? []) if (hasTargetMatchInStmts(vw.body)) { found = true; break; }
  if (!found) for (const e of prog.invariants) if (hasTargetMatchInExpr(e)) { found = true; break; }
  if (!found) for (const e of prog.eventuallyProps) if (hasTargetMatchInExpr(e)) { found = true; break; }
  if (!found) for (const e of prog.ensures) if (hasTargetMatchInExpr(e)) { found = true; break; }
  if (!found && hasTargetMatchInStmts(prog.topStmts)) found = true;
  if (!found && hasTargetMatchInStates(prog.states)) found = true;
  if (!found) return prog;
  const topShadowed =
    prog.inputs.some((i) => i.name === "target") ||
    prog.vars.some((v) => v.name === "target") ||
    (prog.consts ?? []).some((c) => c.name === "target") ||
    stmtsShadowTarget(prog.topStmts);
  return {
    ...prog,
    consts: (prog.consts ?? []).map((c) => ({ ...c, value: lowerTargetMatchesInExpr(c.value, target) })),
    inputs: prog.inputs.map((inp) => ({
      ...inp,
      defaultExpr: inp.defaultExpr ? lowerTargetMatchesInExpr(inp.defaultExpr, target) : undefined,
    })),
    vars: prog.vars.map((v) => ({ ...v, init: lowerTargetMatchesInExpr(v.init, target) })),
    fns: prog.fns.map((fn) =>
      fn.params.some((p) => p.name === "target") || stmtsShadowTarget(fn.body)
        ? fn
        : { ...fn, body: lowerTargetMatchesInStmts(fn.body, target) },
    ),
    views: (prog.views ?? []).map((vw) =>
      vw.params.some((p) => p.name === "target") || stmtsShadowTarget(vw.body)
        ? vw
        : { ...vw, body: lowerTargetMatchesInStmts(vw.body, target) },
    ),
    invariants: topShadowed ? prog.invariants : prog.invariants.map((e) => lowerTargetMatchesInExpr(e, target)),
    eventuallyProps: topShadowed ? prog.eventuallyProps : prog.eventuallyProps.map((e) => lowerTargetMatchesInExpr(e, target)),
    ensures: topShadowed ? prog.ensures : prog.ensures.map((e) => lowerTargetMatchesInExpr(e, target)),
    topStmts: topShadowed ? prog.topStmts : lowerTargetMatchesInStmts(prog.topStmts, target),
    states: topShadowed ? prog.states : lowerTargetMatchesInStates(prog.states, target),
  };
}

/** Check whether any `unsafe wasm` block exists in the given statements (post-target-lowering). */
export function stmtsUseUnsafeWasm(stmts: Stmt[]): boolean {
  const checkE = (e: Expr): boolean => {
    if (e.kind === "inline_wasm") return e.unsafe;
    switch (e.kind) {
      case "binary": return checkE(e.left) || checkE(e.right);
      case "unary": case "try": case "try_propagate": case "spread": return checkE(e.expr);
      case "ternary": return checkE(e.cond) || checkE(e.thenExpr) || checkE(e.elseExpr);
      case "prop": return checkE(e.object);
      case "index": return checkE(e.object) || checkE(e.index);
      case "call": return checkE(e.callee) || e.args.some(checkE) || e.namedArgs.some((n) => checkE(n.value));
      case "list": return e.items.some(checkE);
      case "record": return e.entries.some((en) => checkE(en.value));
      case "struct_lit": return e.entries.some((f) => checkE(f.value));
      case "struct_with": return checkE(e.base) || e.entries.some((f) => checkE(f.value));
      case "match": return checkE(e.subject) || e.arms.some((a) => (a.guard ? checkE(a.guard) : false) || stmtsUseUnsafeWasm(a.body));
      case "transact": case "try_block": case "with_ctx": case "within": case "cd": return stmtsUseUnsafeWasm(e.body);
      default: return false;
    }
  };
  for (const s of stmts) {
    if (s.kind === "assign" && checkE(s.value)) return true;
    if (s.kind === "index_assign" && (checkE(s.target) || checkE(s.index) || checkE(s.value))) return true;
    if (s.kind === "if" && (checkE(s.cond) || stmtsUseUnsafeWasm(s.thenBranch) || stmtsUseUnsafeWasm(s.elseBranch))) return true;
    if (s.kind === "for" && (checkE(s.iterable) || stmtsUseUnsafeWasm(s.body))) return true;
    if (s.kind === "return" && s.value && checkE(s.value)) return true;
    if (s.kind === "expr" && checkE(s.expr)) return true;
  }
  return false;
}
