/**
 * Light-OOP TP7-slim static lowering pass:
 * 1. `unit <name>` + optional `impl { ... }` private/deferred body blocks
 * 2. Dotted `fn` names (`pure fn get.cost(...)` -> `get__cost`)
 * 3. Value `struct` methods (`self` / `var self` / static) + single static embedding `struct Child(Parent)` + `super.*`
 * 4. `readonly` & `private` struct fields + struct `invariant` runtime lowering
 * 5. Unified leading-`.` idiom: `with <target> { .foo }` + `.Enum` shorthand
 * 6. Struct & record field punning (parsed in parser.ts, preserved here)
 *
 * Everything lowers statically at compile time to flat structs and flat functions so Safe WASM,
 * Fast i64 WASM, LLVM Native, Auto-SoA, CoW transactions, and formal provers get 100% parity
 * with zero runtime C changes and zero vtables.
 */
import type {
  BitsetDecl,
  ConstDecl,
  EnumDecl,
  Expr,
  FnDecl,
  ImplDecl,
  MatchPattern,
  Param,
  PolicyDecl,
  Program,
  Span,
  StateDecl,
  Stmt,
  StructDecl,
  StructFieldDecl,
  UnitExportTable,
  ViewDecl,
} from "./ast.ts";
import { monomorphizeGenerics, splitGenericArgs } from "./generics.ts";

export interface LightOopDiagnostic {
  severity: "error" | "warning";
  message: string;
  span?: Span;
}

export function mangleDotName(name: string): string {
  return name.replace(/\./g, "__");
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

function extractDotted(expr: Expr): string[] | null {
  if (expr.kind === "ident") return [expr.name];
  if (expr.kind === "prop") {
    const base = extractDotted(expr.object);
    return base ? [...base, expr.prop] : null;
  }
  return null;
}

function splitTypeModifiers(typeName: string): { prefix: string; base: string; suffix: string } {
  let s = typeName.trim();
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
  return { prefix, base: s, suffix };
}

function rewriteTypeName(typeName: string | undefined, mapBase: (base: string) => string): string | undefined {
  if (!typeName) return typeName;
  const { prefix, base, suffix } = splitTypeModifiers(typeName);
  const openIdx = base.indexOf("[");
  if (openIdx > 0 && base.endsWith("]")) {
    const outer = base.slice(0, openIdx).trim();
    const inner = base.slice(openIdx + 1, -1).trim();
    const mappedOuter = mapBase(outer);
    const mappedArgs = splitGenericArgs(inner).map((a) => rewriteTypeName(a, mapBase) ?? a);
    const rebuilt = `${mappedOuter}[${mappedArgs.join(", ")}]`;
    return rebuilt === base ? typeName : `${prefix}${rebuilt}${suffix}`;
  }
  const mapped = mapBase(base);
  return mapped === base ? typeName : `${prefix}${mapped}${suffix}`;
}

function extractBaseType(typeName?: string): string | undefined {
  if (!typeName) return undefined;
  const { base, suffix } = splitTypeModifiers(typeName);
  if (suffix.includes("[]")) return undefined;
  return base;
}

function closestName(target: string, candidates: Iterable<string>): string | null {
  let best: string | null = null;
  let bestDist = Infinity;
  for (const c of candidates) {
    if (c === target) continue;
    const m = target.length;
    const n = c.length;
    const dp: number[] = Array.from({ length: n + 1 }, (_, j) => j);
    for (let i = 1; i <= m; i++) {
      let prev = dp[0]!;
      dp[0] = i;
      for (let j = 1; j <= n; j++) {
        const tmp = dp[j]!;
        dp[j] = target[i - 1] === c[j - 1] ? prev : 1 + Math.min(prev, dp[j]!, dp[j - 1]!);
        prev = tmp;
      }
    }
    const d = dp[n]!;
    if (d < bestDist && d <= Math.max(2, Math.floor(c.length / 2))) {
      bestDist = d;
      best = c;
    }
  }
  return best;
}

function validateSignatureMatch(
  sig: FnDecl,
  implFn: FnDecl,
  label: string,
  structName: string | undefined,
  diagnostics: LightOopDiagnostic[],
): void {
  if (Boolean(sig.isPure) !== Boolean(implFn.isPure)) {
    diagnostics.push({
      severity: "error",
      message: `Signature mismatch for '${label}': declaration is '${sig.isPure ? "pure fn" : "fn"}' but implementation in 'impl { ... }' is '${implFn.isPure ? "pure fn" : "fn"}'`,
      span: implFn.span,
    });
  }
  if (sig.params.length !== implFn.params.length) {
    diagnostics.push({
      severity: "error",
      message: `Signature mismatch for '${label}': declaration has ${sig.params.length} parameter(s), but implementation in 'impl { ... }' has ${implFn.params.length}`,
      span: implFn.span,
    });
  } else {
    for (let i = 0; i < sig.params.length; i++) {
      const sp = sig.params[i]!;
      const ip = implFn.params[i]!;
      if (Boolean(sp.mutable) !== Boolean(ip.mutable)) {
        diagnostics.push({
          severity: "error",
          message: `Signature mismatch for '${label}': parameter #${i + 1} ('${sp.name}') mutability ('var') does not match implementation`,
          span: implFn.span,
        });
      }
      if (structName && i === 0 && (sp.name === "self" || ip.name === "self")) {
        if (sp.name !== "self" || ip.name !== "self") {
          diagnostics.push({
            severity: "error",
            message: `Signature mismatch for '${label}': first parameter 'self' mismatch between declaration and implementation`,
            span: implFn.span,
          });
        }
        continue;
      }
      const st = sp.typeName?.trim();
      const it = ip.typeName?.trim();
      if (st !== it) {
        diagnostics.push({
          severity: "error",
          message: `Signature mismatch for '${label}': parameter #${i + 1} type '${st ?? "any"}' does not match implementation type '${it ?? "any"}'`,
          span: implFn.span,
        });
      }
    }
  }
  const sr = sig.returnType?.trim();
  const ir = implFn.returnType?.trim();
  if (sr !== ir) {
    diagnostics.push({
      severity: "error",
      message: `Signature mismatch for '${label}': return type '${sr ?? "void"}' does not match implementation return type '${ir ?? "void"}'`,
      span: implFn.span,
    });
  }
}

// ============================================================================
// Generic AST Mapper Helpers
// ============================================================================

interface AstMapHooks {
  mapType?: (t: string | undefined) => string | undefined;
  mapExpr?: (e: Expr, recurse: (x: Expr) => Expr) => Expr;
  mapStmt?: (s: Stmt, recurseStmt: (x: Stmt) => Stmt[], recurseExpr: (x: Expr) => Expr) => Stmt[];
  mapPattern?: (p: MatchPattern, recurse: (x: MatchPattern) => MatchPattern) => MatchPattern;
}

function mapPattern(p: MatchPattern, hooks: AstMapHooks): MatchPattern {
  const recurse = (x: MatchPattern): MatchPattern => {
    switch (x.kind) {
      case "enum_variant":
        return x.args ? { ...x, args: x.args.map((a) => mapPattern(a, hooks)) } : x;
      case "record":
        return {
          ...x,
          structName: x.structName && hooks.mapType ? hooks.mapType(x.structName) : x.structName,
          fields: x.fields.map((f) => ({ ...f, pattern: mapPattern(f.pattern, hooks) })),
        };
      case "list":
        return { ...x, items: x.items.map((it) => mapPattern(it, hooks)) };
      case "or":
        return { ...x, patterns: x.patterns.map((it) => mapPattern(it, hooks)) };
      default:
        return x;
    }
  };
  return hooks.mapPattern ? hooks.mapPattern(p, recurse) : recurse(p);
}

function mapExpr(e: Expr, hooks: AstMapHooks): Expr {
  const recurse = (x: Expr): Expr => {
    switch (x.kind) {
      case "string":
        return { ...x, parts: x.parts.map((p) => (p.kind === "expr" ? { kind: "expr", expr: mapExpr(p.expr, hooks) } : p)) };
      case "shell":
        return { ...x, parts: x.parts.map((p) => (p.kind === "expr" ? { kind: "expr", expr: mapExpr(p.expr, hooks) } : p)) };
      case "list":
        return { ...x, items: x.items.map((it) => mapExpr(it, hooks)) };
      case "spread":
      case "try":
      case "try_propagate":
      case "unary":
        return { ...x, expr: mapExpr(x.expr, hooks) };
      case "record":
        return { ...x, entries: x.entries.map((en) => ({ ...en, value: mapExpr(en.value, hooks) })) };
      case "struct_lit":
        return {
          ...x,
          structName: hooks.mapType ? (hooks.mapType(x.structName) ?? x.structName) : x.structName,
          entries: x.entries.map((en) => ({ ...en, value: mapExpr(en.value, hooks) })),
        };
      case "struct_with":
        return {
          ...x,
          base: mapExpr(x.base, hooks),
          entries: x.entries.map((en) => ({ ...en, value: mapExpr(en.value, hooks) })),
        };
      case "typed_array":
        return {
          ...x,
          elemType: hooks.mapType ? (hooks.mapType(x.elemType) ?? x.elemType) : x.elemType,
          sizeExpr: x.sizeExpr ? mapExpr(x.sizeExpr, hooks) : undefined,
          fillExpr: x.fillExpr ? mapExpr(x.fillExpr, hooks) : undefined,
          capExpr: x.capExpr ? mapExpr(x.capExpr, hooks) : undefined,
        };
      case "prop":
        return { ...x, object: mapExpr(x.object, hooks) };
      case "index":
        return { ...x, object: mapExpr(x.object, hooks), index: mapExpr(x.index, hooks) };
      case "call":
        return {
          ...x,
          callee: mapExpr(x.callee, hooks),
          args: x.args.map((a) => mapExpr(a, hooks)),
          namedArgs: x.namedArgs.map((na) => ({ ...na, value: mapExpr(na.value, hooks) })),
        };
      case "binary":
        return { ...x, left: mapExpr(x.left, hooks), right: mapExpr(x.right, hooks) };
      case "range":
        return { ...x, start: mapExpr(x.start, hooks), end: mapExpr(x.end, hooks) };
      case "quantifier":
        return { ...x, domain: mapExpr(x.domain, hooks), body: mapExpr(x.body, hooks) };
      case "ternary":
        return {
          ...x,
          cond: mapExpr(x.cond, hooks),
          thenExpr: mapExpr(x.thenExpr, hooks),
          elseExpr: mapExpr(x.elseExpr, hooks),
        };
      case "lambda":
        return { ...x, body: mapExpr(x.body, hooks) };
      case "pipe":
        return {
          ...x,
          left: mapExpr(x.left, hooks),
          stage:
            x.stage.kind === "verb"
              ? {
                  ...x.stage,
                  args: x.stage.args.map((a) => mapExpr(a, hooks)),
                  namedArgs: x.stage.namedArgs.map((na) => ({ ...na, value: mapExpr(na.value, hooks) })),
                }
              : x.stage.kind === "lambda"
                ? { ...x.stage, body: mapExpr(x.stage.body, hooks) }
                : {
                    ...x.stage,
                    parts: x.stage.parts.map((p) => (p.kind === "expr" ? { kind: "expr", expr: mapExpr(p.expr, hooks) } : p)),
                  },
        };
      case "match":
        return {
          ...x,
          subject: mapExpr(x.subject, hooks),
          arms: x.arms.map((arm) => ({
            ...arm,
            pattern: mapPattern(arm.pattern, hooks),
            guard: arm.guard ? mapExpr(arm.guard, hooks) : undefined,
            body: mapStmts(arm.body, hooks),
          })),
        };
      case "cd":
        return { ...x, dir: mapExpr(x.dir, hooks), body: mapStmts(x.body, hooks) };
      case "transact":
      case "try_block":
      case "with_ctx":
        return { ...x, body: mapStmts(x.body, hooks) };
      case "within":
        return {
          ...x,
          budget: x.budget.map((b) => ({ ...b, value: mapExpr(b.value, hooks) })),
          body: mapStmts(x.body, hooks),
        };
      case "concurrent_expr":
        return {
          ...x,
          branches: x.branches.map((br) => ({ ...br, expr: mapExpr(br.expr, hooks) })),
        };
      case "start":
        return {
          ...x,
          inputs: x.inputs ? mapExpr(x.inputs, hooks) : undefined,
          withOpts: x.withOpts?.map((o) => ({ ...o, value: mapExpr(o.value, hooks) })),
        };
      default:
        return x;
    }
  };
  return hooks.mapExpr ? hooks.mapExpr(e, recurse) : recurse(e);
}

function mapStmts(stmts: Stmt[], hooks: AstMapHooks): Stmt[] {
  const out: Stmt[] = [];
  const recurseExpr = (x: Expr) => mapExpr(x, hooks);
  const recurseStmt = (s: Stmt): Stmt[] => {
    switch (s.kind) {
      case "assign":
        return [{
          ...s,
          typeName: hooks.mapType ? hooks.mapType(s.typeName) : s.typeName,
          value: mapExpr(s.value, hooks),
        }];
      case "index_assign":
        return [{
          ...s,
          target: mapExpr(s.target, hooks),
          index: mapExpr(s.index, hooks),
          value: mapExpr(s.value, hooks),
        }];
      case "var":
        return [{
          ...s,
          decl: {
            ...s.decl,
            typeName: hooks.mapType ? hooks.mapType(s.decl.typeName) : s.decl.typeName,
            init: mapExpr(s.decl.init, hooks),
          },
        }];
      case "transition":
        return [{ ...s, target: { ...s.target, args: s.target.args.map((a) => mapExpr(a, hooks)) } }];
      case "repeat":
        return [{
          ...s,
          body: s.body ? mapStmts(s.body, hooks) : undefined,
          args: s.args?.map((a) => mapExpr(a, hooks)),
          until: s.until ? mapExpr(s.until, hooks) : undefined,
          max: s.max ? mapExpr(s.max, hooks) : undefined,
          fallback: s.fallback ? { ...s.fallback, args: s.fallback.args.map((a) => mapExpr(a, hooks)) } : undefined,
          fallbackBlock: s.fallbackBlock ? mapStmts(s.fallbackBlock, hooks) : undefined,
        }];
      case "until":
        return [{ ...s, cond: mapExpr(s.cond, hooks) }];
      case "emit":
      case "raise":
        return [{ ...s, args: s.args.map((a) => mapExpr(a, hooks)) }];
      case "assert":
        return [{ ...s, cond: mapExpr(s.cond, hooks), message: s.message ? mapExpr(s.message, hooks) : undefined }];
      case "mock":
        return [{ ...s, body: mapExpr(s.body, hooks) }];
      case "simulate":
        return [{ ...s, seed: s.seed ? mapExpr(s.seed, hooks) : undefined, body: mapStmts(s.body, hooks) }];
      case "defer":
        return [{ ...s, body: mapStmts(s.body, hooks) }];
      case "rollback":
        return [{ ...s, reason: s.reason ? mapExpr(s.reason, hooks) : undefined }];
      case "return":
        return [{ ...s, value: s.value ? mapExpr(s.value, hooks) : undefined }];
      case "if":
        return [{
          ...s,
          cond: mapExpr(s.cond, hooks),
          thenBranch: mapStmts(s.thenBranch, hooks),
          elseBranch: mapStmts(s.elseBranch, hooks),
        }];
      case "for":
        return [{
          ...s,
          iterable: mapExpr(s.iterable, hooks),
          body: mapStmts(s.body, hooks),
        }];
      case "with_scope":
        return [{
          ...s,
          target: mapExpr(s.target, hooks),
          body: mapStmts(s.body, hooks),
        }];
      case "struct_inv_check":
        return [{
          ...s,
          cond: mapExpr(s.cond, hooks),
        }];
      case "expr":
        return [{ ...s, expr: mapExpr(s.expr, hooks) }];
      default:
        return [s];
    }
  };
  for (const s of stmts) {
    if (hooks.mapStmt) out.push(...hooks.mapStmt(s, recurseStmt, recurseExpr));
    else out.push(...recurseStmt(s));
  }
  return out;
}

function mapParams(params: Param[], hooks: AstMapHooks): Param[] {
  return params.map((p) => ({
    ...p,
    typeName: hooks.mapType ? hooks.mapType(p.typeName) : p.typeName,
    defaultExpr: p.defaultExpr ? mapExpr(p.defaultExpr, hooks) : undefined,
  }));
}

function mapState(st: StateDecl, hooks: AstMapHooks): StateDecl {
  return {
    ...st,
    params: mapParams(st.params, hooks),
    vars: st.vars.map((v) => ({
      ...v,
      typeName: hooks.mapType ? hooks.mapType(v.typeName) : v.typeName,
      init: mapExpr(v.init, hooks),
    })),
    invariants: st.invariants?.map((inv) => mapExpr(inv, hooks)),
    entry: mapStmts(st.entry, hooks),
    exit: mapStmts(st.exit, hooks),
    body: mapStmts(st.body, hooks),
    children: st.children?.map((c) => mapState(c, hooks)),
    onHandlers: st.onHandlers.map((h) => ({
      ...h,
      paramTypes: h.paramTypes?.map((pt) => (hooks.mapType ? hooks.mapType(pt) : pt)),
      guard: h.guard ? mapExpr(h.guard, hooks) : undefined,
      action: mapStmts(h.action, hooks),
      target: h.target ? { ...h.target, args: h.target.args.map((a) => mapExpr(a, hooks)) } : undefined,
    })),
    timers: st.timers.map((tm) => ({
      ...tm,
      guard: tm.guard ? mapExpr(tm.guard, hooks) : undefined,
      action: mapStmts(tm.action, hooks),
      target: tm.target ? { ...tm.target, args: tm.target.args.map((a) => mapExpr(a, hooks)) } : undefined,
    })),
    alwaysHandlers: st.alwaysHandlers?.map((al) => ({
      ...al,
      guard: al.guard ? mapExpr(al.guard, hooks) : undefined,
      action: mapStmts(al.action, hooks),
      target: { ...al.target, args: al.target.args.map((a) => mapExpr(a, hooks)) },
    })),
  };
}

function mapProgramBodies(prog: Program, hooks: AstMapHooks, filterOwner?: string): Program {
  const matchOwner = (owner?: string) => filterOwner === undefined || owner === filterOwner;
  return {
    ...prog,
    consts: (prog.consts ?? []).map((c) => ({
      ...c,
      typeName: hooks.mapType ? hooks.mapType(c.typeName) : c.typeName,
      value: mapExpr(c.value, hooks),
    })),
    enums: (prog.enums ?? []).map((en) =>
      en.isPayloadEnum && hooks.mapType
        ? {
            ...en,
            variants: en.variants.map((v) =>
              v.fields
                ? { ...v, fields: v.fields.map((f) => ({ ...f, typeName: hooks.mapType!(f.typeName) ?? f.typeName })) }
                : v,
            ),
          }
        : en,
    ),
    structs: (prog.structs ?? []).map((st) => {
      if (!matchOwner(st.unitOwner)) return st;
      return {
        ...st,
        parent: st.parent && hooks.mapType ? (hooks.mapType(st.parent) ?? st.parent) : st.parent,
        fields: st.fields.map((f) => ({
          ...f,
          typeName: hooks.mapType ? (hooks.mapType(f.typeName) ?? f.typeName) : f.typeName,
          defaultExpr: f.defaultExpr ? mapExpr(f.defaultExpr, hooks) : undefined,
        })),
        invariants: st.invariants?.map((inv) => mapExpr(inv, hooks)),
        methods: st.methods?.map((m) => ({
          ...m,
          params: mapParams(m.params, hooks),
          returnType: hooks.mapType ? hooks.mapType(m.returnType) : m.returnType,
          body: mapStmts(m.body, hooks),
        })),
      };
    }),
    impls: (prog.impls ?? []).map((im) => ({
      ...im,
      targetType: hooks.mapType ? (hooks.mapType(im.targetType) ?? im.targetType) : im.targetType,
      methods: im.methods.map((m) => ({
        ...m,
        params: mapParams(m.params, hooks),
        returnType: hooks.mapType ? hooks.mapType(m.returnType) : m.returnType,
        body: mapStmts(m.body, hooks),
      })),
    })),
    fns: prog.fns.map((fn) => {
      if (!matchOwner(fn.unitOwner)) return fn;
      return {
        ...fn,
        params: mapParams(fn.params, hooks),
        returnType: hooks.mapType ? hooks.mapType(fn.returnType) : fn.returnType,
        body: mapStmts(fn.body, hooks),
      };
    }),
    hostFns: (prog.hostFns ?? []).map((hf) => ({
      ...hf,
      params: mapParams(hf.params, hooks),
      returnType: hooks.mapType ? hooks.mapType(hf.returnType) : hf.returnType,
      ensures: hf.ensures.map((en) => mapExpr(en, hooks)),
    })),
    inputs: prog.inputs.map((inp) => ({
      ...inp,
      typeName: hooks.mapType ? hooks.mapType(inp.typeName) : inp.typeName,
      defaultExpr: inp.defaultExpr ? mapExpr(inp.defaultExpr, hooks) : undefined,
    })),
    vars: prog.vars.map((v) => ({
      ...v,
      typeName: hooks.mapType ? hooks.mapType(v.typeName) : v.typeName,
      init: mapExpr(v.init, hooks),
    })),
    views: prog.views.map((vw) => ({
      ...vw,
      params: mapParams(vw.params, hooks),
      typeName: hooks.mapType ? hooks.mapType(vw.typeName) : vw.typeName,
      body: mapStmts(vw.body, hooks),
    })),
    states: prog.states.map((st) => mapState(st, hooks)),
    globalOnHandlers: prog.globalOnHandlers.map((h) => ({
      ...h,
      paramTypes: h.paramTypes?.map((pt) => (hooks.mapType ? hooks.mapType(pt) : pt)),
      guard: h.guard ? mapExpr(h.guard, hooks) : undefined,
      action: mapStmts(h.action, hooks),
      target: h.target ? { ...h.target, args: h.target.args.map((a) => mapExpr(a, hooks)) } : undefined,
    })),
    globalTimers: prog.globalTimers.map((tm) => ({
      ...tm,
      guard: tm.guard ? mapExpr(tm.guard, hooks) : undefined,
      action: mapStmts(tm.action, hooks),
      target: tm.target ? { ...tm.target, args: tm.target.args.map((a) => mapExpr(a, hooks)) } : undefined,
    })),
    invariants: prog.invariants.map((inv) => mapExpr(inv, hooks)),
    eventuallyProps: prog.eventuallyProps.map((ev) => mapExpr(ev, hooks)),
    ensures: prog.ensures.map((en) => mapExpr(en, hooks)),
    migrations: prog.migrations.map((m) => ({ ...m, body: mapStmts(m.body, hooks) })),
    tests: prog.tests.map((t) => ({ ...t, body: mapStmts(t.body, hooks) })),
    topStmts: mapStmts(prog.topStmts, hooks),
  };
}

// ============================================================================
// Unit Namespace Resolution (`with unitAlias { ... }` + `unitAlias.*`)
// ============================================================================

function expandUnitWithScopes(
  prog: Program,
  unitExports: Record<string, UnitExportTable>,
  diagnostics: LightOopDiagnostic[],
  filterOwner?: string,
): Program {
  const unitAliases = new Set(Object.keys(unitExports));
  if (unitAliases.size === 0) return prog;

  const rewriteExprUnderUnit = (expr: Expr, alias: string): Expr => {
    switch (expr.kind) {
      case "subject_prop":
        return {
          kind: "prop",
          object: { kind: "ident", name: alias, span: expr.span },
          prop: expr.prop,
          span: expr.span,
        };
      case "struct_lit":
        return {
          ...expr,
          structName: expr.structName.startsWith(".") ? `${alias}${expr.structName}` : expr.structName,
          entries: expr.entries.map((en) => ({ ...en, value: rewriteExprUnderUnit(en.value, alias) })),
        };
      case "pipe":
        // Preserve pipe `.` subject inside pipe stages!
        return { ...expr, left: rewriteExprUnderUnit(expr.left, alias) };
      default:
        return mapExpr(expr, {
          mapExpr: (e, rec) => {
            if (e.kind === "subject_prop") {
              return {
                kind: "prop",
                object: { kind: "ident", name: alias, span: e.span },
                prop: e.prop,
                span: e.span,
              };
            }
            if (e.kind === "struct_lit" && e.structName.startsWith(".")) {
              return {
                ...e,
                structName: `${alias}${e.structName}`,
                entries: e.entries.map((en) => ({ ...en, value: rewriteExprUnderUnit(en.value, alias) })),
              };
            }
            if (e.kind === "pipe") {
              return { ...e, left: rewriteExprUnderUnit(e.left, alias) };
            }
            return rec(e);
          },
        });
    }
  };

  const rewriteStmtsUnderUnit = (stmts: Stmt[], alias: string): Stmt[] =>
    mapStmts(stmts, {
      mapStmt: (s, recS, _recE) => {
        if (s.kind === "with_scope") {
          diagnostics.push({
            severity: "error",
            message: "Nested 'with' blocks are not allowed; close the outer 'with' block first",
            span: s.span,
          });
          return [];
        }
        if (s.kind === "index_assign" && s.target.kind === "subject") {
          return [{
            ...s,
            target: { kind: "ident", name: alias, span: s.target.span },
            index: rewriteExprUnderUnit(s.index, alias),
            value: rewriteExprUnderUnit(s.value, alias),
          }];
        }
        return recS(s);
      },
      mapExpr: (e, _rec) => rewriteExprUnderUnit(e, alias),
    });

  return mapProgramBodies(
    prog,
    {
      mapStmt: (s, recS, _recE) => {
        if (s.kind === "with_scope" && s.target.kind === "ident" && unitAliases.has(s.target.name)) {
          return rewriteStmtsUnderUnit(s.body, s.target.name);
        }
        return recS(s);
      },
    },
    filterOwner,
  );
}

function resolveUnitExportsInProgram(
  prog: Program,
  unitExports: Record<string, UnitExportTable>,
  diagnostics: LightOopDiagnostic[],
  filterOwner?: string,
): Program {
  const aliases = Object.keys(unitExports);
  if (aliases.length === 0) return prog;

  const allPrivateToUnit = new Map<string, string>();
  for (const ex of Object.values(unitExports)) {
    for (const pn of ex.privateNames) {
      if (!allPrivateToUnit.has(pn)) allPrivateToUnit.set(pn, ex.unitName);
    }
  }
  const declaredLocalFns = new Set<string>([
    ...prog.fns.map((f) => f.name),
    ...prog.fns.map((f) => mangleDotName(f.name)),
    ...(prog.hostFns ?? []).map((h) => h.name),
    ...prog.views.map((v) => v.name),
  ]);
  const declaredLocalConsts = new Set<string>((prog.consts ?? []).map((c) => c.name));
  const declaredLocalVars = new Set<string>([
    ...prog.inputs.map((i) => i.name),
    ...prog.vars.map((v) => v.name),
  ]);

  const mapTypeRef = (t: string | undefined): string | undefined =>
    rewriteTypeName(t, (base) => {
      const dot = base.indexOf(".");
      if (dot > 0) {
        const ns = base.slice(0, dot);
        const rest = base.slice(dot + 1);
        const ex = unitExports[ns];
        if (ex) {
          if (ex.publicStructs[rest]) return ex.publicStructs[rest]!;
          if (ex.publicEnums[rest]) return ex.publicEnums[rest]!;
          if (ex.publicBitsets[rest]) return ex.publicBitsets[rest]!;
          if (ex.privateNames.includes(rest)) {
            diagnostics.push({
              severity: "error",
              message: `Cannot access private type '${rest}' of unit '${ex.unitName}'`,
            });
          }
        }
      }
      return base;
    });

  const resolveHooks: AstMapHooks = {
    mapType: mapTypeRef,
    mapPattern: (p, rec) => {
      if (p.kind === "enum_variant" && p.enumName.includes(".")) {
        const dot = p.enumName.indexOf(".");
        const ns = p.enumName.slice(0, dot);
        const rest = p.enumName.slice(dot + 1);
        const ex = unitExports[ns];
        if (ex) {
          const target = ex.publicEnums[rest] ?? ex.publicBitsets[rest];
          if (target) return { ...p, enumName: target };
          if (ex.privateNames.includes(rest)) {
            diagnostics.push({
              severity: "error",
              message: `Cannot access private enum '${rest}' of unit '${ex.unitName}'`,
              span: p.span,
            });
          }
        }
      }
      return rec(p);
    },
    mapExpr: (e, rec) => {
      if (e.kind === "struct_lit" && e.structName.includes(".")) {
        const dot = e.structName.indexOf(".");
        const ns = e.structName.slice(0, dot);
        const rest = e.structName.slice(dot + 1);
        const ex = unitExports[ns];
        if (ex) {
          const bIdx = rest.indexOf("[");
          const baseRest = bIdx > 0 ? rest.slice(0, bIdx) : rest;
          const restSuffix = bIdx > 0 ? rest.slice(bIdx) : "";
          if (ex.publicStructs[baseRest]) {
            return {
              ...e,
              structName: `${ex.publicStructs[baseRest]!}${restSuffix}`,
              entries: e.entries.map((en) => ({ ...en, value: mapExpr(en.value, resolveHooks) })),
            };
          }
          if (ex.privateNames.includes(baseRest)) {
            diagnostics.push({
              severity: "error",
              message: `Cannot construct private struct '${baseRest}' of unit '${ex.unitName}'`,
              span: e.span,
            });
          }
        }
      }
      return resolveOneExpr(e, rec);
    },
  };

  return mapProgramBodies(prog, resolveHooks, filterOwner);

  function resolveOneExpr(e: Expr, rec: (x: Expr) => Expr): Expr {
    if (e.kind === "call") {
      const parts = extractDotted(e.callee);
      if (parts && parts.length >= 2 && unitExports[parts[0]!]) {
        const ns = parts[0]!;
        const ex = unitExports[ns]!;
        const rest = parts.slice(1).join(".");
        const newArgs = e.args.map((a) => mapExpr(a, resolveHooks));
        const newNamed = e.namedArgs.map((na) => ({
          ...na,
          value: mapExpr(na.value, resolveHooks),
        }));

        // 1. Public unit function: `store.get.cost(...)`
        if (ex.publicFns[rest]) {
          return {
            ...e,
            callee: { kind: "ident", name: ex.publicFns[rest]!, span: e.callee.span },
            args: newArgs,
            namedArgs: newNamed,
          };
        }
        // 2. Public struct static method or payload enum constructor: `store.Store.new(...)`, `ds.RingBuf[f32].new(...)`, `billing.Payment.Authorized(...)`
        if (parts.length >= 3) {
          const p1 = parts[1]!;
          const bIdx = p1.indexOf("[");
          const baseP1 = bIdx > 0 ? p1.slice(0, bIdx) : p1;
          const suffixP1 = bIdx > 0 ? p1.slice(bIdx) : "";
          if (ex.publicStructs[baseP1] || ex.publicEnums[baseP1]) {
            const canonTarget = `${ex.publicStructs[baseP1] ?? ex.publicEnums[baseP1]!}${suffixP1}`;
            let callee: Expr = { kind: "ident", name: canonTarget, span: e.callee.span };
            for (let k = 2; k < parts.length; k++) {
              callee = { kind: "prop", object: callee, prop: parts[k]!, span: e.callee.span };
            }
            return { ...e, callee, args: newArgs, namedArgs: newNamed };
          }
        }
        // 3. Private symbol access error
        if (ex.privateNames.includes(rest) || ex.privateNames.includes(parts[1]!)) {
          diagnostics.push({
            severity: "error",
            message: `Cannot access private symbol '${rest}' of unit '${ex.unitName}' (declared inside 'impl { ... }')`,
            span: e.span,
          });
          return { ...e, args: newArgs, namedArgs: newNamed };
        }
      }
      // Catch bare call to a private symbol of an imported unit (not declared locally)
      if (e.callee.kind === "ident") {
        const cn = e.callee.name;
        if (
          !declaredLocalFns.has(cn) &&
          !declaredLocalVars.has(cn) &&
          allPrivateToUnit.has(cn)
        ) {
          diagnostics.push({
            severity: "error",
            message: `Cannot access private symbol '${cn}' of unit '${allPrivateToUnit.get(cn)!}' (declared inside 'impl { ... }')`,
            span: e.span,
          });
        }
      }
      return rec(e);
    }

    if (e.kind === "prop") {
      const parts = extractDotted(e);
      if (parts && parts.length >= 2 && unitExports[parts[0]!]) {
        const ns = parts[0]!;
        const ex = unitExports[ns]!;
        const rest = parts.slice(1).join(".");
        // 1. Public const: `store.DEFAULT_TAX` -> `ident("store__DEFAULT_TAX")`
        if (parts.length === 2 && ex.publicConsts[parts[1]!]) {
          return { kind: "ident", name: ex.publicConsts[parts[1]!]!, span: e.span };
        }
        // 2. Public enum/bitset variant: `store.Tier.Pro` -> `prop(ident("store__Tier"), "Pro")`
        if (parts.length === 3 && (ex.publicEnums[parts[1]!] || ex.publicBitsets[parts[1]!])) {
          const canonEnum = ex.publicEnums[parts[1]!] ?? ex.publicBitsets[parts[1]!]!;
          return {
            kind: "prop",
            object: { kind: "ident", name: canonEnum, span: e.span },
            prop: parts[2]!,
            span: e.span,
          };
        }
        // 3. Public fn reference (e.g. passed to `map(store.format)`)
        if (ex.publicFns[rest]) {
          return { kind: "ident", name: ex.publicFns[rest]!, span: e.span };
        }
        // 4. Public struct/enum/bitset reference
        if (parts.length === 2 && (ex.publicStructs[parts[1]!] || ex.publicEnums[parts[1]!] || ex.publicBitsets[parts[1]!])) {
          const canon = ex.publicStructs[parts[1]!] ?? ex.publicEnums[parts[1]!] ?? ex.publicBitsets[parts[1]!]!;
          return { kind: "ident", name: canon, span: e.span };
        }
        // 5. Private symbol access error
        if (ex.privateNames.includes(rest) || ex.privateNames.includes(parts[1]!)) {
          diagnostics.push({
            severity: "error",
            message: `Cannot access private symbol '${rest}' of unit '${ex.unitName}' (declared inside 'impl { ... }')`,
            span: e.span,
          });
        }
      }
      return rec(e);
    }

    if (e.kind === "ident") {
      if (
        !declaredLocalConsts.has(e.name) &&
        !declaredLocalVars.has(e.name) &&
        !declaredLocalFns.has(e.name) &&
        allPrivateToUnit.has(e.name)
      ) {
        // Note: only report if it is a private const (ALL_CAPS); bare local vars may share names with private helper fns
        for (const ex of Object.values(unitExports)) {
          if (ex.privateNames.includes(e.name) && /^[A-Z][A-Z0-9_]*$/.test(e.name)) {
            diagnostics.push({
              severity: "error",
              message: `Cannot access private constant '${e.name}' of unit '${ex.unitName}' (declared inside 'impl { ... }')`,
              span: e.span,
            });
            break;
          }
        }
      }
    }

    return rec(e);
  }
}

// ============================================================================
// Phase A: Unit Preparation (`unit <name>` + `impl { ... }`)
// ============================================================================

export interface PrepareUnitOptions {
  unitId: string;
  canonicalPrefix?: string;
  isImportedUnit: boolean;
  diagnostics: LightOopDiagnostic[];
}

export function prepareUnitModule(
  rawProg: Program,
  options: PrepareUnitOptions,
): { program: Program; exports: UnitExportTable } {
  const { unitId, isImportedUnit, diagnostics } = options;
  let prog = rawProg;
  const pfx = options.canonicalPrefix ?? prog.unitName ?? "mod";

  // 1. If this unit itself imported other units, resolve its references to those units first
  if (prog.unitExports && Object.keys(prog.unitExports).length > 0) {
    prog = expandUnitWithScopes(prog, prog.unitExports, diagnostics);
    prog = resolveUnitExportsInProgram(prog, prog.unitExports, diagnostics);
  }

  // 1b. Enforce strict TP7 `unit <name>` + `interface { ... }` structure
  if (prog.unitName) {
    if (!prog.hasUnitInterface) {
      diagnostics.push({
        severity: "error",
        message: `Unit '${prog.unitName}' requires an 'interface { ... }' block declaring its public API`,
        span: prog.unitImpl?.span,
      });
    }
    for (const stray of prog.unitDeclsOutsideInterface ?? []) {
      diagnostics.push({
        severity: "error",
        message: `Declaration '${stray.kind} ${stray.name}' in unit '${prog.unitName}' must be inside 'interface { ... }' (public) or 'impl { ... }' (private)`,
        span: stray.span,
      });
    }
  } else if (prog.hasUnitInterface) {
    diagnostics.push({
      severity: "error",
      message: `'interface { ... }' block requires a 'unit <name>' declaration at the top of the file`,
    });
  }

  // 2. Validate & attach deferred bodies from `impl { ... }`
  // Only consider declarations belonging to THIS unit (not already-merged imported unit symbols)
  const ownStructMap = new Map<string, StructDecl>();
  for (const st of prog.structs ?? []) {
    if (!st.unitOwner) {
      st.unitOwner = unitId;
      for (const f of st.fields) {
        if (!f.unitOwner) f.unitOwner = unitId;
      }
      for (const m of st.methods ?? []) {
        if (!m.unitOwner) m.unitOwner = unitId;
      }
      ownStructMap.set(st.name, st);
    }
  }

  const ownPublicFns = new Map<string, FnDecl>();
  const fulfilledFns = new Set<string>();
  for (const fn of prog.fns) {
    if (!fn.unitOwner) {
      fn.unitOwner = unitId;
      ownPublicFns.set(fn.name, fn);
    }
  }

  const structMethodSigs = new Map<string, { st: StructDecl; method: FnDecl }>();
  const fulfilledMethods = new Set<string>();
  for (const st of ownStructMap.values()) {
    for (const m of st.methods ?? []) {
      structMethodSigs.set(`${st.name}.${m.name}`, { st, method: m });
    }
  }

  const privateFns: FnDecl[] = [];
  const privateConsts: ConstDecl[] = [];
  const privateEnums: EnumDecl[] = [];
  const privateBitsets: BitsetDecl[] = [];
  const privateStructs: StructDecl[] = [];
  const privatePolicies: PolicyDecl[] = [];
  const privateImpls: ImplDecl[] = [];

  if (prog.unitImpl) {
    const impl = prog.unitImpl;
    for (const fn of impl.fns) {
      fn.unitOwner = unitId;
      if (fn.isBodyless) {
        diagnostics.push({
          severity: "error",
          message: `Function '${fn.name}' inside 'impl { ... }' must have a body`,
          span: fn.span,
        });
        continue;
      }

      // Case 1: fulfills a body-less public fn
      const pubFn = ownPublicFns.get(fn.name);
      if (pubFn) {
        if (!pubFn.isBodyless && !fulfilledFns.has(fn.name)) {
          diagnostics.push({
            severity: "error",
            message: `Duplicate implementation for '${fn.name}' in 'impl { ... }' (public declaration already has a body)`,
            span: fn.span,
          });
          continue;
        }
        if (fulfilledFns.has(fn.name)) {
          diagnostics.push({
            severity: "error",
            message: `Duplicate implementation body for '${fn.name}' in 'impl { ... }'`,
            span: fn.span,
          });
          continue;
        }
        if (fn.omittedSig) {
          if (fn.explicitPure && !pubFn.isPure) {
            diagnostics.push({
              severity: "error",
              message: `Function '${fn.name}' is marked 'pure' in 'impl { ... }' but not in 'interface { ... }'`,
              span: fn.span,
            });
          }
          pubFn.body = fn.body;
          pubFn.isBodyless = false;
        } else {
          validateSignatureMatch(pubFn, fn, fn.name, undefined, diagnostics);
          // Merge parameter defaults from declaration if omitted in impl
          pubFn.params = fn.params.map((ip, idx) => ({
            ...ip,
            defaultExpr: ip.defaultExpr ?? pubFn.params[idx]?.defaultExpr,
          }));
          pubFn.body = fn.body;
          pubFn.isBodyless = false;
        }
        fulfilledFns.add(fn.name);
        continue;
      }

      // Case 2: fulfills a struct method `StructName.method.path`
      const firstDot = fn.name.indexOf(".");
      const maybeStruct = firstDot > 0 ? fn.name.slice(0, firstDot) : "";
      if (maybeStruct && ownStructMap.has(maybeStruct)) {
        const methodKey = fn.name;
        const entry = structMethodSigs.get(methodKey);
        if (!entry) {
          diagnostics.push({
            severity: "error",
            message: `Method '${fn.name}' in 'impl { ... }' has no matching signature in struct '${maybeStruct}'`,
            span: fn.span,
          });
          continue;
        }
        if (!entry.method.isBodyless && !fulfilledMethods.has(methodKey)) {
          diagnostics.push({
            severity: "error",
            message: `Duplicate implementation for struct method '${fn.name}' in 'impl { ... }' (struct declaration already has a body)`,
            span: fn.span,
          });
          continue;
        }
        if (fulfilledMethods.has(methodKey)) {
          diagnostics.push({
            severity: "error",
            message: `Duplicate implementation body for struct method '${fn.name}' in 'impl { ... }'`,
            span: fn.span,
          });
          continue;
        }
        if (fn.omittedSig) {
          if (fn.explicitPure && !entry.method.isPure) {
            diagnostics.push({
              severity: "error",
              message: `Struct method '${fn.name}' is marked 'pure' in 'impl { ... }' but not in 'interface { ... }'`,
              span: fn.span,
            });
          }
          entry.method.body = fn.body;
          entry.method.isBodyless = false;
        } else {
          validateSignatureMatch(entry.method, fn, fn.name, maybeStruct, diagnostics);
          entry.method.params = fn.params.map((ip, idx) => ({
            ...ip,
            defaultExpr: ip.defaultExpr ?? entry.method.params[idx]?.defaultExpr,
          }));
          entry.method.body = fn.body;
          entry.method.isBodyless = false;
        }
        fulfilledMethods.add(methodKey);
        continue;
      }

      // Case 3: private helper function inside `impl { ... }`
      if (fn.omittedSig) {
        diagnostics.push({
          severity: "error",
          message: `Private function '${fn.name}' in 'impl { ... }' omits its parameter list, but has no matching declaration in 'interface { ... }'`,
          span: fn.span,
        });
        continue;
      }
      privateFns.push(fn);
    }

    for (const c of impl.consts) privateConsts.push(c);
    for (const e of impl.enums) privateEnums.push(e);
    for (const b of impl.bitsets) privateBitsets.push(b);
    for (const st of impl.structs) {
      st.unitOwner = unitId;
      for (const f of st.fields) f.unitOwner = unitId;
      for (const m of st.methods ?? []) m.unitOwner = unitId;
      privateStructs.push(st);
    }
    for (const pol of impl.policies) privatePolicies.push(pol);
    for (const im of impl.impls) privateImpls.push(im);
  }

  // Verify ALL body-less public signatures were fulfilled!
  for (const fn of ownPublicFns.values()) {
    if (fn.isBodyless) {
      diagnostics.push({
        severity: "error",
        message: `Missing implementation body in 'impl { ... }' for public function '${fn.name}'`,
        span: fn.span,
      });
    }
  }
  for (const [key, { method }] of structMethodSigs) {
    if (method.isBodyless) {
      diagnostics.push({
        severity: "error",
        message: `Missing implementation body in 'impl { ... }' for struct method '${key}'`,
        span: method.span,
      });
    }
  }

  // 3. Build rename maps for private symbols and (when imported) public unit symbols
  const typeRename = new Map<string, string>();
  const constRename = new Map<string, string>();
  const fnRename = new Map<string, string>();
  const policyRename = new Map<string, string>();

  const publicFns: Record<string, string> = {};
  const publicConsts: Record<string, string> = {};
  const publicStructs: Record<string, string> = {};
  const publicEnums: Record<string, string> = {};
  const publicBitsets: Record<string, string> = {};
  const publicPolicies: Record<string, string> = {};
  const privateNames: string[] = [];

  // Private symbols always get isolated `__u_${pfx}__` names when inside an imported unit
  // (or when `impl { ... }` exists, so they cannot collide with caller symbols)
  const manglePriv = isImportedUnit;
  for (const fn of privateFns) {
    privateNames.push(fn.name);
    const canon = manglePriv ? `__u_${pfx}__${mangleDotName(fn.name)}` : mangleDotName(fn.name);
    if (canon !== fn.name) fnRename.set(fn.name, canon);
  }
  for (const c of privateConsts) {
    privateNames.push(c.name);
    if (manglePriv) constRename.set(c.name, `__u_${pfx}__${c.name}`);
  }
  for (const st of privateStructs) {
    privateNames.push(st.name);
    if (manglePriv) typeRename.set(st.name, `__u_${pfx}__${st.name}`);
  }
  for (const en of privateEnums) {
    privateNames.push(en.name);
    if (manglePriv) typeRename.set(en.name, `__u_${pfx}__${en.name}`);
  }
  for (const bs of privateBitsets) {
    privateNames.push(bs.name);
    if (manglePriv) typeRename.set(bs.name, `__u_${pfx}__${bs.name}`);
  }
  for (const pol of privatePolicies) {
    privateNames.push(pol.name);
    if (manglePriv) policyRename.set(pol.name, `__u_${pfx}__${pol.name}`);
  }

  // Public symbols
  for (const fn of ownPublicFns.values()) {
    const canon = isImportedUnit ? `${pfx}__${mangleDotName(fn.name)}` : mangleDotName(fn.name);
    publicFns[fn.name] = canon;
    if (canon !== fn.name) fnRename.set(fn.name, canon);
  }
  // Identify own consts/enums/bitsets/policies (excluding any already prefixed from transitive imports)
  const importedTypeCanonSet = new Set<string>();
  const importedConstCanonSet = new Set<string>();
  for (const ex of Object.values(prog.unitExports ?? {})) {
    for (const v of Object.values(ex.publicStructs)) importedTypeCanonSet.add(v);
    for (const v of Object.values(ex.publicEnums)) importedTypeCanonSet.add(v);
    for (const v of Object.values(ex.publicBitsets)) importedTypeCanonSet.add(v);
    for (const v of Object.values(ex.publicConsts)) importedConstCanonSet.add(v);
  }
  const ownStructsList = Array.from(ownStructMap.values());
  const ownEnumsList = (prog.enums ?? []).filter((e) => !importedTypeCanonSet.has(e.name) && !e.name.startsWith("__u_") && !e.name.includes("__"));
  const ownBitsetsList = (prog.bitsets ?? []).filter((b) => !importedTypeCanonSet.has(b.name) && !b.name.startsWith("__u_") && !b.name.includes("__"));
  const ownConstsList = (prog.consts ?? []).filter((c) => !importedConstCanonSet.has(c.name) && !c.name.startsWith("__u_") && !c.name.includes("__"));
  const ownPoliciesList = (prog.policies ?? []).filter((p) => !p.name.includes(".") && !p.name.startsWith("__u_") && !p.name.includes("__"));

  for (const st of ownStructsList) {
    const canon = isImportedUnit ? `${pfx}__${st.name}` : st.name;
    publicStructs[st.name] = canon;
    if (canon !== st.name) typeRename.set(st.name, canon);
  }
  for (const en of ownEnumsList) {
    const canon = isImportedUnit ? `${pfx}__${en.name}` : en.name;
    publicEnums[en.name] = canon;
    if (canon !== en.name) typeRename.set(en.name, canon);
  }
  for (const bs of ownBitsetsList) {
    const canon = isImportedUnit ? `${pfx}__${bs.name}` : bs.name;
    publicBitsets[bs.name] = canon;
    if (canon !== bs.name) typeRename.set(bs.name, canon);
  }
  for (const c of ownConstsList) {
    const canon = isImportedUnit ? `${pfx}__${c.name}` : c.name;
    publicConsts[c.name] = canon;
    if (canon !== c.name) constRename.set(c.name, canon);
  }
  for (const pol of ownPoliciesList) {
    const canon = isImportedUnit ? `${pfx}.${pol.name}` : pol.name;
    publicPolicies[pol.name] = canon;
    if (canon !== pol.name) policyRename.set(pol.name, canon);
  }

  // Merge private declarations into prog
  prog = {
    ...prog,
    unitOwner: unitId,
    unitImpl: undefined,
    unitPrepared: true,
    consts: [...(prog.consts ?? []), ...privateConsts],
    enums: [...(prog.enums ?? []), ...privateEnums],
    bitsets: [...(prog.bitsets ?? []), ...privateBitsets],
    structs: [...(prog.structs ?? []), ...privateStructs],
    impls: [...(prog.impls ?? []), ...privateImpls],
    policies: [...(prog.policies ?? []), ...privatePolicies],
    fns: [...prog.fns, ...privateFns],
  };

  // Resolve references to imported units inside newly merged `impl { ... }` bodies (scoped to this unit)
  if (prog.unitExports && Object.keys(prog.unitExports).length > 0) {
    prog = expandUnitWithScopes(prog, prog.unitExports, diagnostics, unitId);
    prog = resolveUnitExportsInProgram(prog, prog.unitExports, diagnostics, unitId);
  }

  // Apply renames inside this unit's declarations & bodies
  if (typeRename.size > 0 || constRename.size > 0 || fnRename.size > 0 || policyRename.size > 0) {
    const mapT = (t: string | undefined): string | undefined =>
      rewriteTypeName(t, (base) => typeRename.get(base) ?? base);

    // Rename declaration headers
    prog = {
      ...prog,
      consts: (prog.consts ?? []).map((c) => (constRename.has(c.name) ? { ...c, name: constRename.get(c.name)! } : c)),
      enums: (prog.enums ?? []).map((e) => (typeRename.has(e.name) ? { ...e, name: typeRename.get(e.name)! } : e)),
      bitsets: (prog.bitsets ?? []).map((b) => (typeRename.has(b.name) ? { ...b, name: typeRename.get(b.name)! } : b)),
      structs: (prog.structs ?? []).map((st) =>
        st.unitOwner === unitId && typeRename.has(st.name) ? { ...st, name: typeRename.get(st.name)! } : st,
      ),
      policies: prog.policies.map((pol) => ({
        ...pol,
        name: policyRename.get(pol.name) ?? pol.name,
        items: pol.items.map((it) => (policyRename.has(it.name) ? { ...it, name: policyRename.get(it.name)! } : it)),
      })),
      fns: prog.fns.map((fn) =>
        fn.unitOwner === unitId && fnRename.has(fn.name) ? { ...fn, name: fnRename.get(fn.name)! } : fn,
      ),
    };

    // Rewrite references inside this unit's bodies (scoped to unitOwner === unitId)
    const unitRenameHooks: AstMapHooks = {
      mapType: mapT,
      mapPattern: (p, rec) => {
        if (p.kind === "enum_variant" && typeRename.has(p.enumName)) {
          return { ...p, enumName: typeRename.get(p.enumName)! };
        }
        return rec(p);
      },
      mapExpr: (e, rec) => {
        if (e.kind === "call") {
          const parts = extractDotted(e.callee);
          if (parts) {
            const joined = parts.join(".");
            if (fnRename.has(joined)) {
              return {
                ...e,
                callee: { kind: "ident", name: fnRename.get(joined)!, span: e.callee.span },
                args: e.args.map((a) => mapExpr(a, unitRenameHooks)),
                namedArgs: e.namedArgs.map((na) => ({ ...na, value: mapExpr(na.value, unitRenameHooks) })),
              };
            }
            if (parts.length >= 2 && typeRename.has(parts[0]!)) {
              let callee: Expr = { kind: "ident", name: typeRename.get(parts[0]!)!, span: e.callee.span };
              for (let k = 1; k < parts.length; k++) {
                callee = { kind: "prop", object: callee, prop: parts[k]!, span: e.callee.span };
              }
              return {
                ...e,
                callee,
                args: e.args.map((a) => mapExpr(a, unitRenameHooks)),
                namedArgs: e.namedArgs.map((na) => ({ ...na, value: mapExpr(na.value, unitRenameHooks) })),
              };
            }
          }
        }
        if (e.kind === "prop" && e.object.kind === "ident" && typeRename.has(e.object.name)) {
          return {
            ...e,
            object: { kind: "ident", name: typeRename.get(e.object.name)!, span: e.object.span },
          };
        }
        if (e.kind === "ident") {
          if (constRename.has(e.name)) return { ...e, name: constRename.get(e.name)! };
          if (fnRename.has(e.name)) return { ...e, name: fnRename.get(e.name)! };
          if (typeRename.has(e.name)) return { ...e, name: typeRename.get(e.name)! };
        }
        return rec(e);
      },
    };
    prog = mapProgramBodies(prog, unitRenameHooks, unitId);
  }

  const exports: UnitExportTable = {
    alias: prog.unitName ?? pfx,
    unitName: prog.unitName ?? pfx,
    unitId,
    prefix: pfx,
    publicFns,
    publicConsts,
    publicStructs,
    publicEnums,
    publicBitsets,
    publicPolicies,
    privateNames,
  };

  return { program: prog, exports };
}

// ============================================================================
// Phase B: Full TP7-slim Lowering (`lowerLightOop`)
// ============================================================================

interface MethodEntry {
  structName: string;
  methodName: string;
  mangledName: string;
  kind: "static" | "self" | "mut_self";
  decl: FnDecl;
  inheritedFrom?: string;
}

export function lowerLightOop(rawProg: Program, diagnostics: LightOopDiagnostic[]): Program {
  let prog = rawProg;

  // 0. Flush any diagnostics collected during unit import resolution
  if (prog.pendingDiagnostics && prog.pendingDiagnostics.length > 0) {
    for (const d of prog.pendingDiagnostics) diagnostics.push(d);
    prog = { ...prog, pendingDiagnostics: undefined };
  }

  const rootUnitId = prog.unitOwner ?? (prog.unitName ? `unit:${prog.unitName}` : "__root__");

  // 1. Prepare root program if it has `unit`, `impl { ... }`, body-less signatures, or imported unitExports
  if (!prog.unitPrepared) {
    const prep = prepareUnitModule(prog, {
      unitId: rootUnitId,
      canonicalPrefix: prog.unitName ?? "__root",
      isImportedUnit: false,
      diagnostics,
    });
    prog = prep.program;
  } else if (prog.unitExports && Object.keys(prog.unitExports).length > 0) {
    prog = expandUnitWithScopes(prog, prog.unitExports, diagnostics, rootUnitId);
    prog = resolveUnitExportsInProgram(prog, prog.unitExports, diagnostics, rootUnitId);
  }

  // 1b. Compile-time monomorphization of bracket-free generics `[T]` (#32)
  prog = monomorphizeGenerics(prog, diagnostics);

  // Fast exit if the program uses none of the TP7-slim features
  const hasStructs = (prog.structs?.length ?? 0) > 0;
  const hasEnums = (prog.enums?.length ?? 0) > 0 || (prog.bitsets?.length ?? 0) > 0;
  const hasDottedFns = prog.fns.some((f) => f.name.includes("."));
  const hasWithOrDot = programHasWithOrDotSyntax(prog);
  if (!hasStructs && !hasEnums && !hasDottedFns && !hasWithOrDot) {
    return prog;
  }

  // 2. Resolve single static embedding `struct Child(Parent)`
  const structMap = new Map<string, StructDecl>();
  for (const st of prog.structs ?? []) {
    structMap.set(st.name, st);
  }
  const enumMap = new Map<string, EnumDecl>();
  const payloadEnumMap = new Map<string, EnumDecl>();
  const defaultZeroForPayloadField = (typeName: string, span: Span): { storageType: string; defaultExpr: Expr } => {
    const t = typeName.trim();
    if (t === "int" || t === "i8" || t === "u8" || t === "i16" || t === "u16" || t === "i32" || t === "u32" || t === "i64" || t === "u64") {
      return { storageType: t, defaultExpr: { kind: "int", value: 0, span } };
    }
    if (t === "float" || t === "f32" || t === "f64") {
      return { storageType: t, defaultExpr: { kind: "float", value: 0, span } };
    }
    if (t === "bool") {
      return { storageType: "bool", defaultExpr: { kind: "bool", value: false, span } };
    }
    if (t === "str") {
      return { storageType: "str", defaultExpr: { kind: "string", parts: [{ kind: "text", value: "" }], span } };
    }
    return { storageType: "any", defaultExpr: { kind: "null", span } };
  };

  const synthesizedPayloadStructs: StructDecl[] = [];
  for (const en of prog.enums ?? []) {
    enumMap.set(en.name, en);
    if (en.isPayloadEnum || en.variants.some((v) => v.fields && v.fields.length > 0)) {
      en.isPayloadEnum = true;
      payloadEnumMap.set(en.name, en);
      if (!structMap.has(en.name)) {
        const fields: StructFieldDecl[] = [
          {
            name: "__tag",
            typeName: "int",
            defaultExpr: { kind: "int", value: 0, span: en.span },
            span: en.span,
          },
        ];
        for (const v of en.variants) {
          for (const f of v.fields ?? []) {
            const { storageType, defaultExpr } = defaultZeroForPayloadField(f.typeName, f.span ?? en.span);
            fields.push({
              name: `__${v.name}_${f.name}`,
              typeName: storageType,
              defaultExpr,
              span: f.span ?? en.span,
            });
          }
        }
        const syn: StructDecl = {
          name: en.name,
          fields,
          isPayloadEnumStruct: true,
          span: en.span,
        };
        structMap.set(en.name, syn);
        synthesizedPayloadStructs.push(syn);
      }
    }
  }
  if (synthesizedPayloadStructs.length > 0) {
    prog = { ...prog, structs: [...(prog.structs ?? []), ...synthesizedPayloadStructs] };
  }
  for (const bs of prog.bitsets ?? []) {
    if (!enumMap.has(bs.name)) {
      enumMap.set(bs.name, {
        name: bs.name,
        backingType: bs.backingType,
        variants: bs.flags.map((f) => ({ name: f.name, value: f.mask })),
        span: bs.span,
      });
    }
  }

  // 1b. Enforce `struct` (pure data) vs `object` (data + methods/visibility/embedding)
  for (const st of prog.structs ?? []) {
    if (st.isObject || st.isPayloadEnumStruct) continue;
    const hasMethods = Boolean(st.methods && st.methods.length > 0);
    const hasParent = Boolean(st.parent);
    const hasVis = st.fields.some((f) => f.visibility === "readonly" || f.visibility === "private");
    if (hasMethods || hasParent || hasVis) {
      const reasons: string[] = [];
      if (hasMethods) reasons.push("methods");
      if (hasVis) reasons.push("readonly/private fields");
      if (hasParent) reasons.push("embedding");
      diagnostics.push({
        severity: "error",
        message: `'struct ${st.name}' is for pure data only (found ${reasons.join(", ")}); declare 'object ${st.name}' instead`,
        span: st.span,
      });
    }
  }

  const resolvedEmbedding = new Set<string>();
  const visitingEmbedding = new Set<string>();
  const resolveStructEmbedding = (st: StructDecl): void => {
    if (resolvedEmbedding.has(st.name)) return;
    if (visitingEmbedding.has(st.name)) {
      diagnostics.push({
        severity: "error",
        message: `Cyclic struct embedding involving '${st.name}'`,
        span: st.span,
      });
      return;
    }
    visitingEmbedding.add(st.name);
    if (st.parent) {
      const parent = structMap.get(st.parent);
      if (!parent) {
        diagnostics.push({
          severity: "error",
          message: `Struct '${st.name}' embeds unknown parent struct '${st.parent}'`,
          span: st.span,
        });
      } else {
        resolveStructEmbedding(parent);
        parent.hasSubtypes = true;
        const parentFieldNames = new Set(parent.fields.map((f) => f.name));
        for (const f of st.fields) {
          if (parentFieldNames.has(f.name)) {
            diagnostics.push({
              severity: "error",
              message: `Struct '${st.name}' cannot redeclare field '${f.name}' inherited from '${parent.name}'`,
              span: f.span,
            });
          }
        }
        // Prepend Parent fields at offset 0 (preserving visibility & declaring unitOwner!)
        const inheritedFields: StructFieldDecl[] = parent.fields.map((f) => ({
          ...cloneNode(f),
          unitOwner: f.unitOwner ?? parent.unitOwner,
        }));
        st.fields = [...inheritedFields, ...st.fields];
        // Prepend Parent invariants
        if (parent.invariants && parent.invariants.length > 0) {
          st.invariants = [...parent.invariants.map((inv) => cloneNode(inv)), ...(st.invariants ?? [])];
        }
      }
    }
    visitingEmbedding.delete(st.name);
    resolvedEmbedding.add(st.name);
  };
  for (const st of prog.structs ?? []) {
    resolveStructEmbedding(st);
  }

  // 3. Build struct method catalog (including inherited un-overridden instance methods)
  const methodsByStruct = new Map<string, Map<string, MethodEntry>>();
  for (const st of prog.structs ?? []) {
    const mmap = new Map<string, MethodEntry>();
    for (const m of st.methods ?? []) {
      const firstParam = m.params[0];
      let kind: MethodEntry["kind"] = "static";
      for (let pi = 0; pi < m.params.length; pi++) {
        if (m.params[pi]!.name === "self" && pi !== 0) {
          diagnostics.push({
            severity: "error",
            message: `'self' must be the first parameter of method '${st.name}.${m.name}'`,
            span: m.span,
          });
        }
      }
      if (firstParam && firstParam.name === "self") {
        kind = firstParam.mutable ? "mut_self" : "self";
        if (!firstParam.typeName) firstParam.typeName = st.name;
      }
      const mangledName = `${st.name}__${mangleDotName(m.name)}`;
      mmap.set(m.name, {
        structName: st.name,
        methodName: m.name,
        mangledName,
        kind,
        decl: {
          ...m,
          name: mangledName,
          methodOf: st.name,
          unitOwner: m.unitOwner ?? st.unitOwner,
        },
      });
    }
    methodsByStruct.set(st.name, mmap);
  }

  // Inherit un-overridden instance methods (`self` / `var self`) down embedding chains
  const resolvedInherited = new Set<string>();
  const inheritMethods = (st: StructDecl): void => {
    if (resolvedInherited.has(st.name)) return;
    resolvedInherited.add(st.name);
    if (!st.parent) return;
    const parent = structMap.get(st.parent);
    if (!parent) return;
    inheritMethods(parent);
    const parentMethods = methodsByStruct.get(parent.name);
    const childMethods = methodsByStruct.get(st.name)!;
    if (!parentMethods) return;
    for (const [mName, pEntry] of parentMethods) {
      if (pEntry.kind === "static") continue; // static constructors are NOT inherited
      if (childMethods.has(mName)) continue; // overridden by Child
      const cloned = cloneNode(pEntry.decl);
      const mangledName = `${st.name}__${mangleDotName(mName)}`;
      cloned.name = mangledName;
      cloned.methodOf = st.name;
      // Preserve Parent's unitOwner so inherited method can still mutate Parent's private/readonly fields!
      cloned.unitOwner = pEntry.decl.unitOwner ?? parent.unitOwner;
      if (cloned.params[0] && cloned.params[0].name === "self") {
        cloned.params[0].typeName = st.name;
      }
      childMethods.set(mName, {
        structName: st.name,
        methodName: mName,
        mangledName,
        kind: pEntry.kind,
        decl: cloned,
        inheritedFrom: parent.name,
      });
    }
  };
  for (const st of prog.structs ?? []) {
    inheritMethods(st);
  }

  // Build free dotted fn lookup (dottedName -> mangledName) and fn metadata map
  const dottedFnMap = new Map<string, string>();
  const allFnSigs = new Map<string, FnDecl>();
  for (const fn of prog.fns) {
    const mangled = mangleDotName(fn.name);
    if (fn.name.includes(".")) dottedFnMap.set(fn.name, mangled);
    allFnSigs.set(fn.name, fn);
    allFnSigs.set(mangled, { ...fn, name: mangled });
  }
  for (const hf of prog.hostFns ?? []) {
    allFnSigs.set(hf.name, { name: hf.name, params: hf.params, returnType: hf.returnType, body: [], span: hf.span });
  }
  for (const vw of prog.views ?? []) {
    if (vw.params.length > 0) {
      allFnSigs.set(vw.name, { name: vw.name, params: vw.params, returnType: vw.typeName, body: vw.body, span: vw.span });
    }
  }
  for (const mmap of methodsByStruct.values()) {
    for (const entry of mmap.values()) {
      allFnSigs.set(entry.mangledName, entry.decl);
    }
  }

  // Helper: look up struct field or method
  const structHasMemberOrPrefix = (stName: string, name: string): boolean => {
    const st = structMap.get(stName);
    if (!st) return false;
    if (st.fields.some((f) => f.name === name)) return true;
    const mmap = methodsByStruct.get(stName);
    if (!mmap) return false;
    if (mmap.has(name)) return true;
    const dotPref = `${name}.`;
    for (const k of mmap.keys()) {
      if (k.startsWith(dotPref)) return true;
    }
    return false;
  };

  // Root nominal type environment (inputs, vars, consts, views)
  const rootNominal = new Map<string, string>();
  const durableVars = new Set<string>(prog.vars.map((v) => v.name));
  const inferNominal = (e: Expr, env: Map<string, string>): string | undefined => {
    switch (e.kind) {
      case "struct_lit":
        return structMap.has(e.structName) ? e.structName : undefined;
      case "struct_with":
        return inferNominal(e.base, env);
      case "record": {
        if (e.entries.length >= 1 && e.entries[0]!.spread && !e.entries.slice(1).some((en) => en.spread)) {
          const baseNom = inferNominal(e.entries[0]!.value, env);
          if (baseNom && structMap.has(baseNom)) return baseNom;
        }
        return undefined;
      }
      case "ident":
        return env.get(e.name) ?? rootNominal.get(e.name);
      case "prop": {
        if (e.object.kind === "ident" && enumMap.has(e.object.name)) return e.object.name;
        const objNom = inferNominal(e.object, env);
        if (objNom) {
          const st = structMap.get(objNom);
          const fld = st?.fields.find((f) => f.name === e.prop);
          if (fld) {
            const bt = extractBaseType(fld.typeName);
            if (bt && (structMap.has(bt) || enumMap.has(bt))) return bt;
          }
        }
        return undefined;
      }
      case "call": {
        // Direct fn or dotted fn or static method or instance method
        const parts = extractDotted(e.callee);
        if (parts) {
          const joined = parts.join(".");
          const fn = allFnSigs.get(joined) ?? allFnSigs.get(dottedFnMap.get(joined) ?? "");
          if (fn?.returnType) {
            const bt = extractBaseType(fn.returnType);
            if (bt && (structMap.has(bt) || enumMap.has(bt))) return bt;
          }
          if (parts.length === 2 && payloadEnumMap.has(parts[0]!)) {
            return parts[0]!;
          }
          if (parts.length >= 2 && structMap.has(parts[0]!)) {
            const mName = parts.slice(1).join(".");
            const entry = methodsByStruct.get(parts[0]!)?.get(mName);
            if (entry?.decl.returnType) {
              const bt = extractBaseType(entry.decl.returnType);
              if (bt && (structMap.has(bt) || enumMap.has(bt))) return bt;
            }
          }
        }
        const mCall = matchInstanceMethodCall(e.callee, env);
        if (mCall?.entry.decl.returnType) {
          const bt = extractBaseType(mCall.entry.decl.returnType);
          if (bt && (structMap.has(bt) || enumMap.has(bt))) return bt;
        }
        return undefined;
      }
      case "ternary": {
        const t1 = inferNominal(e.thenExpr, env);
        const t2 = inferNominal(e.elseExpr, env);
        return t1 && t1 === t2 ? t1 : t1 ?? t2;
      }
      default:
        return undefined;
    }
  };

  // Helper: split `recv.a.b` into `{ receiver, methodName, structName, entry }`
  const matchInstanceMethodCall = (
    callee: Expr,
    env: Map<string, string>,
  ): { receiver: Expr; structName: string; methodName: string; entry: MethodEntry } | null => {
    const segs: string[] = [];
    let cur: Expr = callee;
    while (cur.kind === "prop") {
      segs.unshift(cur.prop);
      cur = cur.object;
      const objNom = inferNominal(cur, env);
      if (objNom && structMap.has(objNom)) {
        const methodName = segs.join(".");
        const entry = methodsByStruct.get(objNom)?.get(methodName);
        if (entry && entry.kind !== "static") {
          return { receiver: cur, structName: objNom, methodName, entry };
        }
      }
    }
    return null;
  };

  for (const inp of prog.inputs) {
    const bt = extractBaseType(inp.typeName);
    if (bt && (structMap.has(bt) || enumMap.has(bt))) rootNominal.set(inp.name, bt);
  }
  for (const c of prog.consts ?? []) {
    const bt = extractBaseType(c.typeName) ?? inferNominal(c.value, rootNominal);
    if (bt && (structMap.has(bt) || enumMap.has(bt))) rootNominal.set(c.name, bt);
  }
  for (const v of prog.vars) {
    const bt = extractBaseType(v.typeName) ?? inferNominal(v.init, rootNominal);
    if (bt && (structMap.has(bt) || enumMap.has(bt))) rootNominal.set(v.name, bt);
  }
  for (const vw of prog.views) {
    const bt = extractBaseType(vw.typeName);
    if (bt && (structMap.has(bt) || enumMap.has(bt))) rootNominal.set(vw.name, bt);
  }

  // 4. Unified typed transformation pass per block:
  //    - Expand `with <target> { ... }` (and reject nested `with`)
  //    - Resolve `.Enum` shorthand in all expected-type contexts
  //    - Enforce `readonly` / `private` field visibility & immutable `self`
  //    - Resolve `super.method(...)`, struct method calls, dotted free fn calls
  //    - Lower value-struct field assignments (`s.field = val` -> `s = s with { field: val }`)
  //    - Wrap `struct_lit` & `struct_with` in `__inv_check_<Struct>(...)` and inject exit checks on `var self` methods!

  const structsWithInvariants = new Set<string>(
    (prog.structs ?? []).filter((s) => (s.invariants?.length ?? 0) > 0).map((s) => s.name),
  );
  let mutSelfSeq = 0;

  interface BlockCtx {
    owner: string;
    expectedReturnNom?: string;
    currentMethod?: {
      structName: string;
      methodName: string;
      kind: MethodEntry["kind"];
      parentName?: string;
      inheritedFrom?: string;
    };
    withTarget?: { expr: Expr; nomType?: string };
    inPipeStage?: boolean;
    skipStructInvWrap?: boolean;
    durableSet: Set<string>;
    immutableStructParams?: Set<string>;
  }

  const implMethodsByStruct = new Map<string, Set<string>>();
  for (const im of rawProg.impls ?? []) {
    let set = implMethodsByStruct.get(im.targetType);
    if (!set) {
      set = new Set<string>();
      implMethodsByStruct.set(im.targetType, set);
    }
    for (const m of im.methods ?? []) set.add(m.name);
    if (im.protocol === "Display") set.add("toString");
    if (im.protocol === "Encode") set.add("toJson");
    if (im.protocol === "Decode") {
      set.add("fromJson");
      set.add("decode");
      set.add("decodeJson");
    }
  }

  const STRUCT_META_PROPS = new Set(["len", "length", "keys", "values", "entries"]);

  const checkFieldRead = (stName: string, fieldName: string, span: Span, bctx: BlockCtx): void => {
    const st = structMap.get(stName);
    if (!st) return;
    const fld = st.fields.find((f) => f.name === fieldName);
    if (!fld) {
      if (
        !STRUCT_META_PROPS.has(fieldName) &&
        !methodsByStruct.get(stName)?.has(fieldName) &&
        !implMethodsByStruct.get(stName)?.has(fieldName)
      ) {
        const hint = closestName(fieldName, st.fields.map((f) => f.name));
        diagnostics.push({
          severity: "error",
          message: `Struct '${stName}' has no field '${fieldName}'${hint ? `. Did you mean '${hint}'?` : ""}`,
          span,
        });
      }
      return;
    }
    const fldOwner = fld.unitOwner ?? st.unitOwner;
    if (fld.visibility === "private" && fldOwner && bctx.owner !== fldOwner) {
      diagnostics.push({
        severity: "error",
        message: `Cannot read private field '${stName}.${fieldName}' outside its declaring unit`,
        span,
      });
    }
  };

  const checkFieldWrite = (stName: string, fieldName: string, span: Span, bctx: BlockCtx, isConstruct = false): void => {
    const st = structMap.get(stName);
    if (!st) return;
    const fld = st.fields.find((f) => f.name === fieldName);
    if (!fld) {
      const hint = closestName(fieldName, st.fields.map((f) => f.name));
      diagnostics.push({
        severity: "error",
        message: `Struct '${stName}' has no field '${fieldName}'${hint ? `. Did you mean '${hint}'?` : ""}`,
        span,
      });
      return;
    }
    const fldOwner = fld.unitOwner ?? st.unitOwner;
    if (fld.visibility === "private" && fldOwner && bctx.owner !== fldOwner) {
      diagnostics.push({
        severity: "error",
        message: isConstruct
          ? `Cannot initialize private field '${stName}.${fieldName}' outside its declaring unit`
          : `Cannot modify private field '${stName}.${fieldName}' outside its declaring unit`,
        span,
      });
    } else if (!isConstruct && fld.visibility === "readonly" && fldOwner && bctx.owner !== fldOwner) {
      diagnostics.push({
        severity: "error",
        message: `Cannot modify readonly field '${stName}.${fieldName}' outside its declaring unit`,
        span,
      });
    }
  };

  const buildPayloadEnumUnitLit = (en: EnumDecl, variant: string, span: Span): Expr => {
    const v = en.variants.find((vr) => vr.name === variant);
    if (!v) {
      const hint = closestName(variant, en.variants.map((vr) => vr.name));
      diagnostics.push({
        severity: "error",
        message: `Enum '${en.name}' has no variant '${variant}'${hint ? `. Did you mean '${hint}'?` : ""}`,
        span,
      });
      return { kind: "struct_lit", structName: en.name, entries: [{ key: "__tag", value: { kind: "int", value: 0, span } }], span };
    }
    if (v.fields && v.fields.length > 0) {
      diagnostics.push({
        severity: "error",
        message: `Variant '${en.name}.${variant}' requires ${v.fields.length} payload argument(s): (${v.fields.map((f) => `${f.name}: ${f.typeName}`).join(", ")})`,
        span,
      });
    }
    return {
      kind: "struct_lit",
      structName: en.name,
      entries: [{ key: "__tag", value: { kind: "int", value: v.value, span } }],
      payloadVariant: v.name,
      span,
    };
  };

  const buildPayloadEnumCallLit = (
    en: EnumDecl,
    variant: string,
    args: Expr[],
    namedArgs: Array<{ name: string; value: Expr }>,
    span: Span,
    env: Map<string, string>,
    bctx: BlockCtx,
  ): Expr => {
    const v = en.variants.find((vr) => vr.name === variant);
    if (!v) {
      const hint = closestName(variant, en.variants.map((vr) => vr.name));
      diagnostics.push({
        severity: "error",
        message: `Enum '${en.name}' has no variant '${variant}'${hint ? `. Did you mean '${hint}'?` : ""}`,
        span,
      });
      return { kind: "struct_lit", structName: en.name, entries: [{ key: "__tag", value: { kind: "int", value: 0, span } }], span };
    }
    const pFields = v.fields ?? [];
    const entries: Array<{ key: string; value: Expr }> = [
      { key: "__tag", value: { kind: "int", value: v.value, span } },
    ];
    if (namedArgs.length > 0 && args.length === 0) {
      const byName = new Map(namedArgs.map((na) => [na.name, na.value]));
      for (const na of namedArgs) {
        if (!pFields.some((f) => f.name === na.name)) {
          diagnostics.push({
            severity: "error",
            message: `Variant '${en.name}.${variant}' has no payload field '${na.name}'`,
            span,
          });
        }
      }
      for (const f of pFields) {
        const val = byName.get(f.name);
        if (!val) {
          diagnostics.push({
            severity: "error",
            message: `Missing payload field '${f.name}' for '${en.name}.${variant}'`,
            span,
          });
        } else {
          const fldNom = extractBaseType(f.typeName);
          entries.push({ key: `__${v.name}_${f.name}`, value: rewriteExprTyped(val, env, bctx, fldNom) });
        }
      }
    } else {
      if (args.length !== pFields.length) {
        diagnostics.push({
          severity: "error",
          message: `Variant '${en.name}.${variant}' expects ${pFields.length} payload argument(s), got ${args.length}`,
          span,
        });
      }
      for (let i = 0; i < Math.min(args.length, pFields.length); i++) {
        const f = pFields[i]!;
        const fldNom = extractBaseType(f.typeName);
        entries.push({ key: `__${v.name}_${f.name}`, value: rewriteExprTyped(args[i]!, env, bctx, fldNom) });
      }
    }
    return { kind: "struct_lit", structName: en.name, entries, payloadVariant: v.name, span };
  };

  const resolveEnumVariant = (variant: string, expectedNom: string | undefined, span: Span): Expr | null => {
    if (!expectedNom || !enumMap.has(expectedNom)) return null;
    const en = enumMap.get(expectedNom)!;
    if (payloadEnumMap.has(en.name)) {
      return buildPayloadEnumUnitLit(en, variant, span);
    }
    if (!en.variants.some((v) => v.name === variant)) {
      const hint = closestName(variant, en.variants.map((v) => v.name));
      diagnostics.push({
        severity: "error",
        message: `Enum '${en.name}' has no variant '${variant}'${hint ? `. Did you mean '${hint}'?` : ""}`,
        span,
      });
    }
    return {
      kind: "prop",
      object: { kind: "ident", name: en.name, span },
      prop: variant,
      span,
    };
  };

  const wrapInvIfNeeded = (stName: string | undefined, expr: Expr, bctx: BlockCtx): Expr => {
    if (bctx.skipStructInvWrap || !stName || !structsWithInvariants.has(stName)) return expr;
    return {
      kind: "call",
      callee: { kind: "ident", name: `__inv_check_${stName}`, span: expr.span },
      args: [expr],
      namedArgs: [],
      span: expr.span,
    };
  };

  const makeInvCheckStmts = (stName: string, span: Span): Stmt[] => {
    const st = structMap.get(stName);
    if (!st || !st.invariants || st.invariants.length === 0) return [];
    return st.invariants.map((inv, idx) => ({
      kind: "struct_inv_check" as const,
      structName: stName,
      index: idx,
      cond: cloneNode(inv),
      span,
    }));
  };

  const rewritePatternTyped = (
    pat: MatchPattern,
    expectedNom: string | undefined,
    armNom: Map<string, string>,
    bctx: BlockCtx,
  ): MatchPattern => {
    switch (pat.kind) {
      case "enum_variant": {
        const resolvedEnumName = pat.enumName === "" ? expectedNom : pat.enumName;
        if (!resolvedEnumName || !enumMap.has(resolvedEnumName)) {
          if (pat.enumName === "") {
            diagnostics.push({
              severity: "error",
              message: `Cannot infer enum type for pattern '.${pat.variant}'; match subject must have a known enum type`,
              span: pat.span,
            });
          }
          return pat;
        }
        const en = enumMap.get(resolvedEnumName)!;
        if (payloadEnumMap.has(en.name)) {
          const v = en.variants.find((vr) => vr.name === pat.variant);
          if (!v) {
            const hint = closestName(pat.variant, en.variants.map((vr) => vr.name));
            diagnostics.push({
              severity: "error",
              message: `Enum '${en.name}' has no variant '${pat.variant}'${hint ? `. Did you mean '${hint}'?` : ""}`,
              span: pat.span,
            });
            return pat;
          }
          const pFields = v.fields ?? [];
          const pArgs = pat.args ?? [];
          if (pArgs.length !== pFields.length) {
            diagnostics.push({
              severity: "error",
              message: `Pattern '${en.name}.${v.name}' expects ${pFields.length} payload argument(s), got ${pArgs.length}`,
              span: pat.span,
            });
          }
          const recFields: Array<{ key: string; pattern: MatchPattern }> = [
            { key: "__tag", pattern: { kind: "literal", value: v.value, span: pat.span } },
          ];
          for (let i = 0; i < Math.min(pArgs.length, pFields.length); i++) {
            const fld = pFields[i]!;
            const subPat = pArgs[i]!;
            const fldNom = extractBaseType(fld.typeName);
            if (subPat.kind === "binding" && fldNom && (structMap.has(fldNom) || enumMap.has(fldNom))) {
              armNom.set(subPat.name, fldNom);
            }
            recFields.push({
              key: `__${v.name}_${fld.name}`,
              pattern: rewritePatternTyped(subPat, fldNom, armNom, bctx),
            });
          }
          return {
            kind: "record",
            structName: en.name,
            fields: recFields,
            span: pat.span,
          };
        }
        if (pat.args && pat.args.length > 0) {
          diagnostics.push({
            severity: "error",
            message: `Plain enum variant '${en.name}.${pat.variant}' carries no payload fields`,
            span: pat.span,
          });
        }
        return { ...pat, enumName: resolvedEnumName };
      }
      case "record": {
        const stName = pat.structName ?? (expectedNom && structMap.has(expectedNom) ? expectedNom : undefined);
        const st = stName ? structMap.get(stName) : undefined;
        const fields = pat.fields.map((f) => {
          if (st) {
            checkFieldRead(st.name, f.key, pat.span, bctx);
            const fld = st.fields.find((fd) => fd.name === f.key);
            const fldNom = fld ? extractBaseType(fld.typeName) : undefined;
            if (f.pattern.kind === "binding" && fldNom && (structMap.has(fldNom) || enumMap.has(fldNom))) {
              armNom.set(f.pattern.name, fldNom);
            }
            return { ...f, pattern: rewritePatternTyped(f.pattern, fldNom, armNom, bctx) };
          }
          return { ...f, pattern: rewritePatternTyped(f.pattern, undefined, armNom, bctx) };
        });
        return { ...pat, fields };
      }
      case "or":
        return { ...pat, patterns: pat.patterns.map((p) => rewritePatternTyped(p, expectedNom, armNom, bctx)) };
      case "list":
        return { ...pat, items: pat.items.map((p) => rewritePatternTyped(p, undefined, armNom, bctx)) };
      default:
        return pat;
    }
  };

  const rewriteExprTyped = (
    expr: Expr,
    env: Map<string, string>,
    bctx: BlockCtx,
    expectedNom?: string,
  ): Expr => {
    // 1. Leading-dot expression `.Prop`
    if (expr.kind === "subject_prop") {
      if (bctx.inPipeStage) return expr;
      // Inside `with <target> { ... }`: prefer target member if target has it, else `.Enum` if expected enum matches
      if (bctx.withTarget) {
        const tNom = bctx.withTarget.nomType;
        if (tNom && structHasMemberOrPrefix(tNom, expr.prop)) {
          const rewritten: Expr = {
            kind: "prop",
            object: cloneNode(bctx.withTarget.expr),
            prop: expr.prop,
            span: expr.span,
          };
          return rewriteExprTyped(rewritten, env, { ...bctx, withTarget: undefined }, expectedNom);
        }
        const asEnum = resolveEnumVariant(expr.prop, expectedNom, expr.span);
        if (asEnum) return asEnum;
        const rewritten: Expr = {
          kind: "prop",
          object: cloneNode(bctx.withTarget.expr),
          prop: expr.prop,
          span: expr.span,
        };
        return rewriteExprTyped(rewritten, env, { ...bctx, withTarget: undefined }, expectedNom);
      }
      // Outside `with` and outside pipe stage: `.Variant` enum shorthand (or symbolic sys flag like `prot: .rw`)
      if (expectedNom === "__sys_flag") {
        return { kind: "string", parts: [{ kind: "text", value: expr.prop }], span: expr.span };
      }
      const asEnum = resolveEnumVariant(expr.prop, expectedNom, expr.span);
      if (asEnum) return asEnum;
      diagnostics.push({
        severity: "error",
        message: `Cannot infer enum type for '.${expr.prop}'; provide an explicit enum type or use 'EnumName.${expr.prop}'`,
        span: expr.span,
      });
      return expr;
    }

    switch (expr.kind) {
      case "string":
        return {
          ...expr,
          parts: expr.parts.map((p) =>
            p.kind === "expr" ? { kind: "expr", expr: rewriteExprTyped(p.expr, env, bctx) } : p,
          ),
        };
      case "shell":
        return {
          ...expr,
          parts: expr.parts.map((p) =>
            p.kind === "expr" ? { kind: "expr", expr: rewriteExprTyped(p.expr, env, bctx) } : p,
          ),
        };
      case "list":
        return { ...expr, items: expr.items.map((it) => rewriteExprTyped(it, env, bctx)) };
      case "spread":
      case "try":
      case "try_propagate":
      case "unary":
        return { ...expr, expr: rewriteExprTyped(expr.expr, env, bctx) };
      case "record": {
        // Universal spread syntax `{ ...s, field: val }` on a known struct/object lowers to zero-overhead `struct_with`
        if (expr.entries.length >= 1 && expr.entries[0]!.spread && !expr.entries.slice(1).some((en) => en.spread)) {
          const baseExpr = expr.entries[0]!.value;
          const baseNom = inferNominal(baseExpr, env);
          if (baseNom && structMap.has(baseNom)) {
            const st = structMap.get(baseNom)!;
            const newBase = rewriteExprTyped(baseExpr, env, bctx);
            const newEntries = expr.entries.slice(1).map((en) => {
              const fld = st.fields.find((f) => f.name === en.key);
              checkFieldWrite(st.name, en.key, expr.span, bctx, false);
              const fldNom = fld ? extractBaseType(fld.typeName) : undefined;
              return { key: en.key, value: rewriteExprTyped(en.value, env, bctx, fldNom) };
            });
            const built: Expr = { kind: "struct_with", base: newBase, entries: newEntries, span: expr.span };
            const isMutOwnSelf =
              bctx.currentMethod?.kind === "mut_self" &&
              baseExpr.kind === "ident" &&
              baseExpr.name === "self";
            return isMutOwnSelf ? built : wrapInvIfNeeded(st.name, built, bctx);
          }
        }
        return {
          ...expr,
          entries: expr.entries.map((en) => ({ ...en, value: rewriteExprTyped(en.value, env, bctx) })),
        };
      }
      case "struct_lit": {
        const st = structMap.get(expr.structName);
        const newEntries = expr.entries.map((en) => {
          const fld = st?.fields.find((f) => f.name === en.key);
          if (st) checkFieldWrite(st.name, en.key, expr.span, bctx, true);
          const fldNom = fld ? extractBaseType(fld.typeName) : undefined;
          return { ...en, value: rewriteExprTyped(en.value, env, bctx, fldNom) };
        });
        const built: Expr = { ...expr, entries: newEntries };
        return wrapInvIfNeeded(st?.name, built, bctx);
      }
      case "struct_with": {
        const baseNom = inferNominal(expr.base, env);
        const newBase = rewriteExprTyped(expr.base, env, bctx);
        const st = baseNom ? structMap.get(baseNom) : undefined;
        const newEntries = expr.entries.map((en) => {
          const fld = st?.fields.find((f) => f.name === en.key);
          if (st) checkFieldWrite(st.name, en.key, expr.span, bctx, false);
          const fldNom = fld ? extractBaseType(fld.typeName) : undefined;
          return { ...en, value: rewriteExprTyped(en.value, env, bctx, fldNom) };
        });
        const built: Expr = { ...expr, base: newBase, entries: newEntries };
        const isMutOwnSelf =
          bctx.currentMethod?.kind === "mut_self" &&
          expr.base.kind === "ident" &&
          expr.base.name === "self";
        return isMutOwnSelf ? built : wrapInvIfNeeded(st?.name, built, bctx);
      }
      case "typed_array":
        return {
          ...expr,
          sizeExpr: expr.sizeExpr ? rewriteExprTyped(expr.sizeExpr, env, bctx) : undefined,
          fillExpr: expr.fillExpr ? rewriteExprTyped(expr.fillExpr, env, bctx) : undefined,
          capExpr: expr.capExpr ? rewriteExprTyped(expr.capExpr, env, bctx) : undefined,
        };
      case "prop": {
        // Payload enum unit variant construction: `Payment.Pending` -> `Payment { __tag: 0 }`
        if (expr.object.kind === "ident" && payloadEnumMap.has(expr.object.name) && !env.has(expr.object.name) && !rootNominal.has(expr.object.name)) {
          return buildPayloadEnumUnitLit(payloadEnumMap.get(expr.object.name)!, expr.prop, expr.span);
        }
        // Inside `with <target>`: `.a.b` has `object = subject_prop("a")`; rewrite object first!
        const objNomBefore = inferNominal(expr.object, env);
        const newObj = rewriteExprTyped(expr.object, env, bctx);
        const objNom = objNomBefore ?? inferNominal(newObj, env);
        if (objNom && structMap.has(objNom)) {
          checkFieldRead(objNom, expr.prop, expr.span, bctx);
        }
        return { ...expr, object: newObj };
      }
      case "index":
        return {
          ...expr,
          object: rewriteExprTyped(expr.object, env, bctx),
          index: rewriteExprTyped(expr.index, env, bctx),
        };
      case "binary": {
        // Bidirectional `.Enum` shorthand for `==` / `!=` (including `.field == .Variant` inside `with`, and payload-enum unit variant tag checks!)
        if (expr.op === "==" || expr.op === "!=") {
          const extractUnitVariantName = (e: Expr, enName: string): string | null => {
            if (e.kind === "subject_prop") return e.prop;
            if (e.kind === "prop" && e.object.kind === "ident" && e.object.name === enName) return e.prop;
            return null;
          };
          let lNom = inferNominal(expr.left, env);
          let rNom = inferNominal(expr.right, env);
          if (expr.left.kind !== "subject_prop") {
            const newLeft = rewriteExprTyped(expr.left, env, bctx);
            lNom = lNom ?? inferNominal(newLeft, env);
            if (lNom && payloadEnumMap.has(lNom)) {
              const uv = extractUnitVariantName(expr.right, lNom);
              if (uv) {
                const en = payloadEnumMap.get(lNom)!;
                const vr = en.variants.find((v) => v.name === uv);
                if (vr && (!vr.fields || vr.fields.length === 0)) {
                  return {
                    ...expr,
                    left: { kind: "prop", object: newLeft, prop: "__tag", span: expr.left.span },
                    right: { kind: "int", value: vr.value, span: expr.right.span },
                  };
                }
              }
            }
            const newRight = rewriteExprTyped(expr.right, env, bctx, lNom && enumMap.has(lNom) ? lNom : undefined);
            return { ...expr, left: newLeft, right: newRight };
          }
          if (expr.right.kind !== "subject_prop") {
            const newRight = rewriteExprTyped(expr.right, env, bctx);
            rNom = rNom ?? inferNominal(newRight, env);
            if (rNom && payloadEnumMap.has(rNom)) {
              const uv = extractUnitVariantName(expr.left, rNom);
              if (uv) {
                const en = payloadEnumMap.get(rNom)!;
                const vr = en.variants.find((v) => v.name === uv);
                if (vr && (!vr.fields || vr.fields.length === 0)) {
                  return {
                    ...expr,
                    left: { kind: "prop", object: newRight, prop: "__tag", span: expr.right.span },
                    right: { kind: "int", value: vr.value, span: expr.left.span },
                  };
                }
              }
            }
            const newLeft = rewriteExprTyped(expr.left, env, bctx, rNom && enumMap.has(rNom) ? rNom : undefined);
            return { ...expr, left: newLeft, right: newRight };
          }
          // Both sides are `subject_prop` (e.g. `.status == .Paid` or `.Paid == .status` inside `with o { ... }`)
          if (bctx.withTarget?.nomType) {
            const tNom = bctx.withTarget.nomType;
            const leftIsMember = structHasMemberOrPrefix(tNom, expr.left.prop);
            const rightIsMember = structHasMemberOrPrefix(tNom, expr.right.prop);
            if (leftIsMember && !rightIsMember) {
              const newLeft = rewriteExprTyped(expr.left, env, bctx);
              lNom = inferNominal(newLeft, env);
              const newRight = rewriteExprTyped(expr.right, env, bctx, lNom && enumMap.has(lNom) ? lNom : undefined);
              return { ...expr, left: newLeft, right: newRight };
            }
            if (rightIsMember && !leftIsMember) {
              const newRight = rewriteExprTyped(expr.right, env, bctx);
              rNom = inferNominal(newRight, env);
              const newLeft = rewriteExprTyped(expr.left, env, bctx, rNom && enumMap.has(rNom) ? rNom : undefined);
              return { ...expr, left: newLeft, right: newRight };
            }
          }
        }
        return {
          ...expr,
          left: rewriteExprTyped(expr.left, env, bctx),
          right: rewriteExprTyped(expr.right, env, bctx),
        };
      }
      case "ternary":
        return {
          ...expr,
          cond: rewriteExprTyped(expr.cond, env, bctx),
          thenExpr: rewriteExprTyped(expr.thenExpr, env, bctx, expectedNom),
          elseExpr: rewriteExprTyped(expr.elseExpr, env, bctx, expectedNom),
        };
      case "range":
        return {
          ...expr,
          start: rewriteExprTyped(expr.start, env, bctx),
          end: rewriteExprTyped(expr.end, env, bctx),
        };
      case "quantifier":
        return {
          ...expr,
          domain: rewriteExprTyped(expr.domain, env, bctx),
          body: rewriteExprTyped(expr.body, env, bctx),
        };
      case "lambda":
        return { ...expr, body: rewriteExprTyped(expr.body, env, bctx) };
      case "pipe": {
        // Rewrite `left` under active `with`, but preserve `.` inside `stage`!
        const newLeft = rewriteExprTyped(expr.left, env, bctx);
        const stageCtx: BlockCtx = { ...bctx, inPipeStage: true, withTarget: undefined };
        const newStage =
          expr.stage.kind === "verb"
            ? {
                ...expr.stage,
                args: expr.stage.args.map((a) => rewriteExprTyped(a, env, stageCtx)),
                namedArgs: expr.stage.namedArgs.map((na) => ({ ...na, value: rewriteExprTyped(na.value, env, stageCtx) })),
              }
            : expr.stage.kind === "lambda"
              ? { ...expr.stage, body: rewriteExprTyped(expr.stage.body, env, stageCtx) }
              : {
                  ...expr.stage,
                  parts: expr.stage.parts.map((p) =>
                    p.kind === "expr" ? { kind: "expr", expr: rewriteExprTyped(p.expr, env, stageCtx) } : p,
                  ),
                };
        return { ...expr, left: newLeft, stage: newStage };
      }
      case "match": {
        const subjNomBefore = inferNominal(expr.subject, env);
        const newSubj = rewriteExprTyped(expr.subject, env, bctx);
        let subjNom = subjNomBefore ?? inferNominal(newSubj, env);
        // If subject nominal type wasn't inferred directly, check if any arm explicitly names a payload enum
        if (!subjNom || !payloadEnumMap.has(subjNom)) {
          const findArmPayloadEnum = (p: MatchPattern): string | undefined => {
            if (p.kind === "enum_variant" && p.enumName && payloadEnumMap.has(p.enumName)) return p.enumName;
            if (p.kind === "or") {
              for (const sp of p.patterns) {
                const found = findArmPayloadEnum(sp);
                if (found) return found;
              }
            }
            return undefined;
          };
          for (const arm of expr.arms) {
            const found = findArmPayloadEnum(arm.pattern);
            if (found) {
              subjNom = found;
              break;
            }
          }
        }
        // Exhaustiveness check for payload-bearing enums
        if (subjNom && payloadEnumMap.has(subjNom)) {
          const en = payloadEnumMap.get(subjNom)!;
          const covered = new Set<string>();
          let hasCatchAll = false;
          const isIrrefutable = (p: MatchPattern): boolean => p.kind === "wildcard" || p.kind === "binding";
          const collectCovered = (p: MatchPattern): void => {
            if (p.kind === "wildcard" || p.kind === "binding") {
              hasCatchAll = true;
            } else if (p.kind === "or") {
              for (const sp of p.patterns) collectCovered(sp);
            } else if (p.kind === "enum_variant") {
              if (!p.args || p.args.every(isIrrefutable)) {
                covered.add(p.variant);
              }
            }
          };
          for (const arm of expr.arms) {
            if (!arm.guard) collectCovered(arm.pattern);
          }
          if (!hasCatchAll) {
            const missing = en.variants.filter((v) => !covered.has(v.name)).map((v) => `.${v.name}`);
            if (missing.length > 0) {
              diagnostics.push({
                severity: "error",
                message: `Non-exhaustive match on enum '${en.name}': missing variant(s) ${missing.join(", ")} (handle all variants or add a '_' arm)`,
                span: expr.span,
              });
            }
          }
        }
        const newArms = expr.arms.map((arm) => {
          const armNom = new Map(env);
          const newPat = rewritePatternTyped(arm.pattern, subjNom, armNom, bctx);
          const newGuard = arm.guard ? rewriteExprTyped(arm.guard, armNom, bctx) : undefined;
          const newBody = rewriteStmtsTyped(arm.body, armNom, bctx, expectedNom);
          return { ...arm, pattern: newPat, guard: newGuard, body: newBody };
        });
        return { ...expr, subject: newSubj, arms: newArms };
      }
      case "cd":
        return {
          ...expr,
          dir: rewriteExprTyped(expr.dir, env, bctx),
          body: rewriteStmtsTyped(expr.body, new Map(env), bctx),
        };
      case "transact":
      case "try_block":
      case "with_ctx":
        return { ...expr, body: rewriteStmtsTyped(expr.body, new Map(env), bctx, expectedNom) };
      case "within":
        return {
          ...expr,
          budget: expr.budget.map((b) => ({ ...b, value: rewriteExprTyped(b.value, env, bctx) })),
          body: rewriteStmtsTyped(expr.body, new Map(env), bctx, expectedNom),
        };
      case "concurrent_expr":
        return {
          ...expr,
          branches: expr.branches.map((br) => ({ ...br, expr: rewriteExprTyped(br.expr, env, bctx) })),
        };
      case "call": {
        return rewriteCallExpr(expr, env, bctx, expectedNom);
      }
      default:
        return expr;
    }
  };

  const rewriteCallArgsWithSig = (
    args: Expr[],
    namedArgs: Array<{ name: string; value: Expr }>,
    params: Param[] | undefined,
    argOffset: number,
    env: Map<string, string>,
    bctx: BlockCtx,
  ): { args: Expr[]; namedArgs: Array<{ name: string; value: Expr }> } => {
    const newArgs = args.map((a, idx) => {
      const p = params?.[idx + argOffset];
      const pNom = p ? extractBaseType(p.typeName) : undefined;
      return rewriteExprTyped(a, env, bctx, pNom);
    });
    const newNamed = namedArgs.map((na) => {
      const p = params?.find((pm) => pm.name === na.name);
      let pNom = p ? extractBaseType(p.typeName) : undefined;
      if (!pNom && na.value.kind === "subject_prop" && (na.name === "prot" || na.name === "flags" || na.name === "order")) {
        pNom = "__sys_flag";
      }
      return { ...na, value: rewriteExprTyped(na.value, env, bctx, pNom) };
    });
    return { args: newArgs, namedArgs: newNamed };
  };

  const rewriteCallExpr = (
    expr: Extract<Expr, { kind: "call" }>,
    env: Map<string, string>,
    bctx: BlockCtx,
    expectedNom?: string,
  ): Expr => {
    // 0. Leading-dot payload enum constructor `.Authorized("abc", 100)` when expectedNom is a payload enum
    if (expr.callee.kind === "subject_prop" && !bctx.inPipeStage && expectedNom && payloadEnumMap.has(expectedNom)) {
      const tNom = bctx.withTarget?.nomType;
      if (!tNom || !structHasMemberOrPrefix(tNom, expr.callee.prop)) {
        return buildPayloadEnumCallLit(
          payloadEnumMap.get(expectedNom)!,
          expr.callee.prop,
          expr.args,
          expr.namedArgs,
          expr.span,
          env,
          bctx,
        );
      }
    }

    // Expand leading-dot callee inside `with <target>`: `.get.cost(4)` -> `target.get.cost(4)`
    let callee = expr.callee;
    if (bctx.withTarget && !bctx.inPipeStage) {
      const expandLeadingDotCallee = (c: Expr): Expr => {
        if (c.kind === "subject_prop") {
          return { kind: "prop", object: cloneNode(bctx.withTarget!.expr), prop: c.prop, span: c.span };
        }
        if (c.kind === "prop") {
          return { ...c, object: expandLeadingDotCallee(c.object) };
        }
        return c;
      };
      callee = expandLeadingDotCallee(callee);
    }

    const parts = extractDotted(callee);

    // 0b. Explicit payload enum constructor: `Payment.Authorized("abc", 100)`
    if (parts && parts.length === 2 && payloadEnumMap.has(parts[0]!) && !env.has(parts[0]!) && !rootNominal.has(parts[0]!)) {
      return buildPayloadEnumCallLit(
        payloadEnumMap.get(parts[0]!)!,
        parts[1]!,
        expr.args,
        expr.namedArgs,
        expr.span,
        env,
        bctx,
      );
    }

    // 1. `super.method(...)` inside a Child struct method!
    if (parts && parts.length >= 2 && parts[0] === "super") {
      const mName = parts.slice(1).join(".");
      const cm = bctx.currentMethod;
      if (!cm) {
        diagnostics.push({
          severity: "error",
          message: `'super.${mName}(...)' can only be called inside a struct method`,
          span: expr.span,
        });
        return { ...expr, callee, args: expr.args.map((a) => rewriteExprTyped(a, env, bctx)) };
      }
      const parentName = cm.parentName;
      if (!parentName) {
        diagnostics.push({
          severity: "error",
          message: `Cannot use 'super.${mName}(...)' in struct '${cm.structName}' because it has no embedded parent struct`,
          span: expr.span,
        });
        return { ...expr, callee, args: expr.args.map((a) => rewriteExprTyped(a, env, bctx)) };
      }
      const parentEntry = methodsByStruct.get(parentName)?.get(mName);
      if (!parentEntry) {
        diagnostics.push({
          severity: "error",
          message: `Parent struct '${parentName}' has no method '${mName}'`,
          span: expr.span,
        });
        return { ...expr, callee, args: expr.args.map((a) => rewriteExprTyped(a, env, bctx)) };
      }
      if (parentEntry.kind === "static") {
        const { args, namedArgs } = rewriteCallArgsWithSig(expr.args, expr.namedArgs, parentEntry.decl.params, 0, env, bctx);
        return {
          ...expr,
          callee: { kind: "ident", name: parentEntry.mangledName, span: callee.span },
          args,
          namedArgs,
        };
      }
      if (cm.kind === "static") {
        diagnostics.push({
          severity: "error",
          message: `Cannot call instance 'super.${mName}(...)' from static method '${cm.structName}.${cm.methodName}'`,
          span: expr.span,
        });
      } else if (parentEntry.kind === "mut_self" && cm.kind !== "mut_self") {
        diagnostics.push({
          severity: "error",
          message: `Cannot call mutating 'super.${mName}(...)' from immutable 'self' method '${cm.structName}.${cm.methodName}' (declare 'var self')`,
          span: expr.span,
        });
      }
      const { args, namedArgs } = rewriteCallArgsWithSig(expr.args, expr.namedArgs, parentEntry.decl.params, 1, env, bctx);
      return {
        ...expr,
        callee: { kind: "ident", name: parentEntry.mangledName, span: callee.span },
        args: [{ kind: "ident", name: "self", span: callee.span }, ...args],
        namedArgs,
      };
    }

    // 2. Static struct method call: `Store.new(...)` or `Store.from.raw(...)`
    if (parts && parts.length >= 2 && structMap.has(parts[0]!) && !env.has(parts[0]!) && !rootNominal.has(parts[0]!)) {
      const stName = parts[0]!;
      const mName = parts.slice(1).join(".");
      const entry = methodsByStruct.get(stName)?.get(mName);
      if (entry) {
        if (entry.kind !== "static") {
          diagnostics.push({
            severity: "error",
            message: `Method '${stName}.${mName}' requires a '${entry.kind === "mut_self" ? "var self" : "self"}' instance (call as 'value.${mName}(...)')`,
            span: expr.span,
          });
        }
        const { args, namedArgs } = rewriteCallArgsWithSig(expr.args, expr.namedArgs, entry.decl.params, 0, env, bctx);
        return {
          ...expr,
          callee: { kind: "ident", name: entry.mangledName, span: callee.span },
          args,
          namedArgs,
        };
      }
    }

    // 3. Free dotted fn call: `get.cost(25, 4)` -> `get__cost(25, 4)`
    if (parts && parts.length >= 2 && !env.has(parts[0]!) && !rootNominal.has(parts[0]!)) {
      const joined = parts.join(".");
      const mangled = dottedFnMap.get(joined);
      if (mangled) {
        const sig = allFnSigs.get(joined);
        const { args, namedArgs } = rewriteCallArgsWithSig(expr.args, expr.namedArgs, sig?.params, 0, env, bctx);
        return {
          ...expr,
          callee: { kind: "ident", name: mangled, span: callee.span },
          args,
          namedArgs,
        };
      }
    }

    // 4. Instance struct method call: `s.get.cost(4)`, `s.set.price(30)`, `a.b.get.cost(4)`, `Store.new(...).get.cost(4)`
    const instMatch = matchInstanceMethodCall(callee, env);
    if (instMatch) {
      const { receiver, entry } = instMatch;
      // Check calling a `var self` method on immutable `self` inside a `self` method!
      if (
        entry.kind === "mut_self" &&
        receiver.kind === "ident" &&
        receiver.name === "self" &&
        bctx.currentMethod &&
        bctx.currentMethod.kind === "self"
      ) {
        diagnostics.push({
          severity: "error",
          message: `Cannot call mutating method '${instMatch.structName}.${instMatch.methodName}' on immutable 'self' in '${bctx.currentMethod.structName}.${bctx.currentMethod.methodName}' (use 'var self')`,
          span: expr.span,
        });
      }
      const newRecv = rewriteExprTyped(receiver, env, bctx);
      const { args, namedArgs } = rewriteCallArgsWithSig(expr.args, expr.namedArgs, entry.decl.params, 1, env, bctx);
      return {
        ...expr,
        callee: { kind: "ident", name: entry.mangledName, span: callee.span },
        args: [newRecv, ...args],
        namedArgs,
      };
    }

    // 5. Ordinary function call (`ident` or module/builtin `prop`)
    let sig: FnDecl | undefined;
    if (callee.kind === "ident") {
      sig = allFnSigs.get(callee.name);
    } else if (callee.kind === "prop" && callee.object.kind === "ident") {
      sig = allFnSigs.get(`${callee.object.name}__${callee.prop}`);
    }
    const newCallee = rewriteExprTyped(callee, env, bctx);
    const { args, namedArgs } = rewriteCallArgsWithSig(expr.args, expr.namedArgs, sig?.params, 0, env, bctx);
    return { ...expr, callee: newCallee, args, namedArgs };
  };

  // Helper: lower struct field assignment `s.field = val` / `+=` / `-=` (and nested `a.b.field = val`)
  // into value-struct `s = s with { field: ... }` so Safe WASM LM_TAG, Fast WASM mutptr, LLVM sval, and CoW all have 100% parity!
  const lowerStructFieldAssign = (
    target: Expr,
    fieldName: string,
    op: "=" | "+=" | "-=",
    rawValue: Expr,
    span: Span,
    env: Map<string, string>,
    bctx: BlockCtx,
  ): Stmt | null => {
    // Extract chain: rootIdent.f1.f2...fk where target is rootIdent(.f1...f_{k-1}) and fieldName is fk
    const chain: string[] = [];
    let cur: Expr = target;
    while (cur.kind === "prop") {
      chain.unshift(cur.prop);
      cur = cur.object;
    }
    if (cur.kind !== "ident") return null;
    const rootName = cur.name;
    let curNom = env.get(rootName) ?? rootNominal.get(rootName);
    if (!curNom || !structMap.has(curNom)) return null;
    if (structMap.get(curNom)?.cLayout) return null;

    // Walk down intermediate fields to find the target struct & field
    const structsAlongPath: Array<{ structName: string; field: string }> = [];
    for (const seg of chain) {
      const st = structMap.get(curNom);
      if (!st) return null;
      checkFieldRead(st.name, seg, span, bctx);
      const fld = st.fields.find((f) => f.name === seg);
      if (!fld) return null;
      structsAlongPath.push({ structName: st.name, field: seg });
      const nextNom = extractBaseType(fld.typeName);
      if (!nextNom || !structMap.has(nextNom)) return null;
      curNom = nextNom;
    }

    const leafStruct = structMap.get(curNom)!;
    const leafField = leafStruct.fields.find((f) => f.name === fieldName);
    const leafFieldNom = leafField ? extractBaseType(leafField.typeName) : undefined;

    // Enforce immutable `self` check inside non-`var self` methods, and immutable non-`var` struct params (Issue #38)!
    if (rootName === "self" && bctx.currentMethod && bctx.currentMethod.kind === "self") {
      diagnostics.push({
        severity: "error",
        message: `Cannot mutate field '${leafStruct.name}.${fieldName}' on immutable 'self' in method '${bctx.currentMethod.structName}.${bctx.currentMethod.methodName}' (use 'var self')`,
        span,
      });
    } else if (bctx.immutableStructParams?.has(rootName)) {
      diagnostics.push({
        severity: "error",
        message: `Cannot mutate field '${leafStruct.name}.${fieldName}' on non-var struct parameter '${rootName}' (use 'var ${rootName}: ${leafStruct.name}' or return an updated struct)`,
        span,
      });
    }

    // Enforce `readonly` / `private` field write check!
    checkFieldWrite(leafStruct.name, fieldName, span, bctx, false);

    // Rewrite RHS with leaf field's expected nominal type (so `o.status = .Shipped` works!)
    const rhsExpr = rewriteExprTyped(rawValue, env, bctx, leafFieldNom);

    // Build leaf target expr (`root.f1...`)
    const buildPathExpr = (depth: number): Expr => {
      let ex: Expr = { kind: "ident", name: rootName, span };
      for (let i = 0; i < depth; i++) {
        ex = { kind: "prop", object: ex, prop: chain[i]!, span };
      }
      return ex;
    };

    const leafBaseExpr = buildPathExpr(chain.length);
    const newFieldVal: Expr =
      op === "="
        ? rhsExpr
        : {
            kind: "binary",
            op: op === "+=" ? "+" : "-",
            left: { kind: "prop", object: cloneNode(leafBaseExpr), prop: fieldName, span },
            right: rhsExpr,
            span,
          };

    // Inside a `var self` method mutating `self`, defer invariant checking until method exit!
    const isMutatingOwnSelf =
      rootName === "self" && bctx.currentMethod?.kind === "mut_self";
    const invCtx: BlockCtx = isMutatingOwnSelf ? { ...bctx, skipStructInvWrap: true } : bctx;

    let updated: Expr = wrapInvIfNeeded(
      leafStruct.name,
      {
        kind: "struct_with",
        base: leafBaseExpr,
        entries: [{ key: fieldName, value: newFieldVal }],
        span,
      },
      invCtx,
    );

    // Bubble nested updates back up to root struct (`a = a with { b: a.b with { x: val } }`)
    for (let i = chain.length - 1; i >= 0; i--) {
      const step = structsAlongPath[i]!;
      checkFieldWrite(step.structName, step.field, span, bctx, false);
      updated = wrapInvIfNeeded(
        step.structName,
        {
          kind: "struct_with",
          base: buildPathExpr(i),
          entries: [{ key: step.field, value: updated }],
          span,
        },
        invCtx,
      );
    }

    return {
      kind: "assign",
      name: rootName,
      op: "=",
      value: updated,
      span,
    };
  };

  // Helper: intercept `var self` method calls on durable statechart `var` receivers
  // (`cart.add(100)` -> `__mut_self_0 = cart; Cart__add(__mut_self_0, 100); cart = __mut_self_0`)
  const maybeWrapDurableMutSelfCall = (
    callExpr: Expr,
    env: Map<string, string>,
    bctx: BlockCtx,
    assignTarget?: { name: string; typeName?: string; op: "=" | "+=" | "-="; span: Span },
  ): Stmt[] | null => {
    if (callExpr.kind !== "call" || callExpr.callee.kind !== "ident") return null;
    const fn = allFnSigs.get(callExpr.callee.name);
    if (!fn || !fn.methodOf || fn.params[0]?.name !== "self" || !fn.params[0]?.mutable) return null;
    const firstArg = callExpr.args[0];
    if (!firstArg || firstArg.kind !== "ident") return null;
    if (!bctx.durableSet.has(firstArg.name)) return null;
    const durableName = firstArg.name;
    const tmp = `__mut_self_${mutSelfSeq++}`;
    const patchedCall: Expr = {
      ...callExpr,
      args: [{ kind: "ident", name: tmp, span: firstArg.span }, ...callExpr.args.slice(1)],
    };
    const stmts: Stmt[] = [
      { kind: "assign", name: tmp, op: "=", value: { kind: "ident", name: durableName, span: firstArg.span }, span: callExpr.span },
    ];
    if (assignTarget) {
      stmts.push({ ...assignTarget, value: patchedCall });
    } else {
      stmts.push({ kind: "expr", expr: patchedCall, span: callExpr.span });
    }
    stmts.push({ kind: "assign", name: durableName, op: "=", value: { kind: "ident", name: tmp, span: firstArg.span }, span: callExpr.span });
    return stmts;
  };

  const rewriteStmtsTyped = (
    stmts: Stmt[],
    env: Map<string, string>,
    bctx: BlockCtx,
    lastExprExpectedNom?: string,
  ): Stmt[] => {
    const out: Stmt[] = [];
    for (let idx = 0; idx < stmts.length; idx++) {
      const s = stmts[idx]!;
      const isLast = idx === stmts.length - 1;

      switch (s.kind) {
        case "with_scope": {
          if (bctx.withTarget) {
            diagnostics.push({
              severity: "error",
              message: "Nested 'with' blocks are not allowed; close the outer 'with' block first",
              span: s.span,
            });
            break;
          }
          const targetNom = inferNominal(s.target, env);
          const newTarget = rewriteExprTyped(s.target, env, bctx);
          const resolvedNom = targetNom ?? inferNominal(newTarget, env);
          const innerCtx: BlockCtx = {
            ...bctx,
            withTarget: { expr: newTarget, nomType: resolvedNom },
          };
          out.push(...rewriteStmtsTyped(s.body, env, innerCtx, isLast ? lastExprExpectedNom : undefined));
          break;
        }
        case "assign": {
          const declNom = extractBaseType(s.typeName) ?? (s.op === "=" ? env.get(s.name) ?? rootNominal.get(s.name) : undefined);
          const valNomBefore = inferNominal(s.value, env);
          const newVal = rewriteExprTyped(s.value, env, bctx, declNom);
          const resolvedNom = extractBaseType(s.typeName) ?? valNomBefore ?? inferNominal(newVal, env);
          if (s.name !== "_" && resolvedNom && (structMap.has(resolvedNom) || enumMap.has(resolvedNom))) {
            env.set(s.name, resolvedNom);
          }
          const durableWrap = maybeWrapDurableMutSelfCall(newVal, env, bctx, {
            name: s.name,
            typeName: s.typeName,
            op: s.op,
            span: s.span,
          });
          if (durableWrap) out.push(...durableWrap);
          else out.push({ ...s, value: newVal });
          break;
        }
        case "var": {
          const declNom = extractBaseType(s.decl.typeName);
          const valNomBefore = inferNominal(s.decl.init, env);
          const newInit = rewriteExprTyped(s.decl.init, env, bctx, declNom);
          const resolvedNom = declNom ?? valNomBefore ?? inferNominal(newInit, env);
          if (resolvedNom && (structMap.has(resolvedNom) || enumMap.has(resolvedNom))) {
            env.set(s.decl.name, resolvedNom);
          }
          out.push({ ...s, decl: { ...s.decl, init: newInit } });
          break;
        }
        case "index_assign": {
          let target = s.target;
          // Leading-dot assignment `.field = val` inside `with <target> { ... }`
          if (target.kind === "subject") {
            if (!bctx.withTarget) {
              diagnostics.push({
                severity: "error",
                message: "Leading-dot field assignment ('.field = ...') is only valid inside a 'with <target> { ... }' block",
                span: s.span,
              });
              break;
            }
            target = cloneNode(bctx.withTarget.expr);
          } else if (bctx.withTarget) {
            // Handle nested `.nested.field = val` inside `with <target> { ... }`
            const expandTarget = (t: Expr): Expr => {
              if (t.kind === "subject_prop") {
                return { kind: "prop", object: cloneNode(bctx.withTarget!.expr), prop: t.prop, span: t.span };
              }
              if (t.kind === "prop") return { ...t, object: expandTarget(t.object) };
              return t;
            };
            target = expandTarget(target);
          }

          // Check if assigning to a field of a known value struct (`s.field = val` / `+=` / `-=`)
          if (
            s.index.kind === "string" &&
            s.index.parts.length === 1 &&
            s.index.parts[0]!.kind === "text"
          ) {
            const fieldName = s.index.parts[0]!.value;
            const loweredAssign = lowerStructFieldAssign(target, fieldName, s.op, s.value, s.span, env, bctx);
            if (loweredAssign) {
              out.push(loweredAssign);
              break;
            }
          }

          out.push({
            ...s,
            target: rewriteExprTyped(target, env, bctx),
            index: rewriteExprTyped(s.index, env, bctx),
            value: rewriteExprTyped(s.value, env, bctx),
          });
          break;
        }
        case "return": {
          const newVal = s.value ? rewriteExprTyped(s.value, env, bctx, bctx.expectedReturnNom) : undefined;
          // Inject struct invariant check before `return` inside a `var self` method!
          if (bctx.currentMethod?.kind === "mut_self" && structsWithInvariants.has(bctx.currentMethod.structName)) {
            if (newVal) {
              const retTmp = `__ret_inv_${mutSelfSeq++}`;
              out.push({ kind: "assign", name: retTmp, op: "=", value: newVal, span: s.span });
              out.push(...makeInvCheckStmts(bctx.currentMethod.structName, s.span));
              out.push({ kind: "return", value: { kind: "ident", name: retTmp, span: s.span }, span: s.span });
            } else {
              out.push(...makeInvCheckStmts(bctx.currentMethod.structName, s.span));
              out.push({ ...s, value: undefined });
            }
          } else {
            out.push({ ...s, value: newVal });
          }
          break;
        }
        case "if": {
          const newCond = rewriteExprTyped(s.cond, env, bctx);
          const newThen = rewriteStmtsTyped(s.thenBranch, new Map(env), bctx, isLast ? lastExprExpectedNom : undefined);
          const newElse = rewriteStmtsTyped(s.elseBranch, new Map(env), bctx, isLast ? lastExprExpectedNom : undefined);
          out.push({ ...s, cond: newCond, thenBranch: newThen, elseBranch: newElse });
          break;
        }
        case "for": {
          const newIter = rewriteExprTyped(s.iterable, env, bctx);
          const fEnv = new Map(env);
          fEnv.delete(s.iterVar);
          const newBody = rewriteStmtsTyped(s.body, fEnv, bctx);
          out.push({ ...s, iterable: newIter, body: newBody });
          break;
        }
        case "expr": {
          const newExpr = rewriteExprTyped(s.expr, env, bctx, isLast ? lastExprExpectedNom : undefined);
          const durableWrap = maybeWrapDurableMutSelfCall(newExpr, env, bctx);
          if (durableWrap) out.push(...durableWrap);
          else out.push({ ...s, expr: newExpr });
          break;
        }
        case "emit":
        case "raise":
          out.push({ ...s, args: s.args.map((a) => rewriteExprTyped(a, env, bctx)) });
          break;
        case "transition":
          out.push({
            ...s,
            target: { ...s.target, args: s.target.args.map((a) => rewriteExprTyped(a, env, bctx)) },
          });
          break;
        case "until":
          out.push({ ...s, cond: rewriteExprTyped(s.cond, env, bctx) });
          break;
        case "assert":
          out.push({
            ...s,
            cond: rewriteExprTyped(s.cond, env, bctx),
            message: s.message ? rewriteExprTyped(s.message, env, bctx) : undefined,
          });
          break;
        case "defer":
          out.push({ ...s, body: rewriteStmtsTyped(s.body, new Map(env), bctx) });
          break;
        case "simulate":
          out.push({
            ...s,
            seed: s.seed ? rewriteExprTyped(s.seed, env, bctx) : undefined,
            body: rewriteStmtsTyped(s.body, new Map(env), bctx),
          });
          break;
        case "repeat":
          out.push({
            ...s,
            body: s.body ? rewriteStmtsTyped(s.body, new Map(env), bctx) : undefined,
            args: s.args?.map((a) => rewriteExprTyped(a, env, bctx)),
            until: s.until ? rewriteExprTyped(s.until, env, bctx) : undefined,
            max: s.max ? rewriteExprTyped(s.max, env, bctx) : undefined,
            fallbackBlock: s.fallbackBlock ? rewriteStmtsTyped(s.fallbackBlock, new Map(env), bctx) : undefined,
          });
          break;
        case "rollback":
          out.push({ ...s, reason: s.reason ? rewriteExprTyped(s.reason, env, bctx) : undefined });
          break;
        default:
          out.push(s);
          break;
      }
    }
    return out;
  };

  // Lower struct field defaults (e.g. `status: OrderStatus = .Pending`)
  for (const st of prog.structs ?? []) {
    const stCtx: BlockCtx = { owner: st.unitOwner ?? rootUnitId, durableSet: durableVars };
    for (const f of st.fields) {
      if (f.defaultExpr) {
        const fNom = extractBaseType(f.typeName);
        f.defaultExpr = rewriteExprTyped(f.defaultExpr, new Map(rootNominal), stCtx, fNom);
      }
    }
  }

  // Lower struct invariants (for runtime checks; keep clean expressions for provers)
  const runtimeStructInvariants = new Map<string, Expr[]>();
  for (const st of prog.structs ?? []) {
    if (st.invariants && st.invariants.length > 0) {
      const invEnv = new Map(rootNominal);
      invEnv.set("self", st.name);
      const invCtx: BlockCtx = { owner: st.unitOwner ?? rootUnitId, durableSet: new Set() };
      const loweredInvs = st.invariants.map((inv) => rewriteExprTyped(cloneNode(inv), invEnv, invCtx));
      runtimeStructInvariants.set(st.name, loweredInvs);
      // Also resolve `.Enum` inside the stored `st.invariants` so provers see `Enum.Variant`!
      st.invariants = loweredInvs;
    }
  }

  // Lower struct methods into flat `FnDecl`s
  const loweredMethodFns: FnDecl[] = [];
  for (const st of prog.structs ?? []) {
    const mmap = methodsByStruct.get(st.name);
    if (!mmap) continue;
    for (const entry of mmap.values()) {
      const m = entry.decl;
      const owner = m.unitOwner ?? st.unitOwner ?? rootUnitId;
      const isIsolated = owner !== rootUnitId;
      const mEnv = isIsolated ? new Map<string, string>() : new Map(rootNominal);
      const mDurable = isIsolated ? new Set<string>() : durableVars;
      const immStructParams = new Set<string>();
      const params = m.params.map((p) => {
        const pNom = extractBaseType(p.typeName);
        if (pNom && (structMap.has(pNom) || enumMap.has(pNom))) {
          mEnv.set(p.name, pNom);
          if (p.name !== "self" && !p.mutable && structMap.has(pNom)) immStructParams.add(p.name);
        } else {
          mEnv.delete(p.name);
        }
        return {
          ...p,
          defaultExpr: p.defaultExpr
            ? rewriteExprTyped(p.defaultExpr, new Map(mEnv), { owner, durableSet: mDurable }, pNom)
            : undefined,
        };
      });
      const retNom = extractBaseType(m.returnType);
      const bctx: BlockCtx = {
        owner,
        expectedReturnNom: retNom,
        currentMethod: {
          structName: st.name,
          methodName: entry.methodName,
          kind: entry.kind,
          parentName: st.parent,
          inheritedFrom: entry.inheritedFrom,
        },
        durableSet: mDurable,
        immutableStructParams: immStructParams,
      };
      let body = rewriteStmtsTyped(m.body, mEnv, bctx, retNom);
      // Append struct invariant checks at exit of `var self` methods!
      if (entry.kind === "mut_self" && structsWithInvariants.has(st.name)) {
        const lastStmt = body[body.length - 1];
        if (!lastStmt || lastStmt.kind !== "return") {
          body = [...body, ...makeInvCheckStmts(st.name, m.span)];
        }
      }
      loweredMethodFns.push({
        ...m,
        params,
        body,
      });
    }
  }

  // Synthesize `__inv_check_<Struct>(self: <Struct>): <Struct>` pure fns for structs with invariants!
  const invCheckFns: FnDecl[] = [];
  for (const st of prog.structs ?? []) {
    const invs = runtimeStructInvariants.get(st.name);
    if (!invs || invs.length === 0) continue;
    const checks: Stmt[] = invs.map((inv, idx) => ({
      kind: "struct_inv_check",
      structName: st.name,
      index: idx,
      cond: cloneNode(inv),
      span: inv.span,
    }));
    checks.push({
      kind: "return",
      value: { kind: "ident", name: "self", span: st.span },
      span: st.span,
    });
    invCheckFns.push({
      name: `__inv_check_${st.name}`,
      params: [{ name: "self", typeName: st.name }],
      returnType: st.name,
      isPure: true,
      unitOwner: st.unitOwner,
      body: checks,
      span: st.span,
    });
  }

  // Lower free `fn` declarations (including dotted fn name mangling!)
  const loweredFreeFns: FnDecl[] = prog.fns.map((fn) => {
    const owner = fn.unitOwner ?? rootUnitId;
    const isStd = fn.name.startsWith("__std_") || owner !== rootUnitId;
    const fEnv = isStd ? new Map<string, string>() : new Map(rootNominal);
    const fDurable = isStd ? new Set<string>() : durableVars;
    const immStructParams = new Set<string>();
    const params = fn.params.map((p) => {
      const pNom = extractBaseType(p.typeName);
      if (pNom && (structMap.has(pNom) || enumMap.has(pNom))) {
        fEnv.set(p.name, pNom);
        if (!p.mutable && structMap.has(pNom)) immStructParams.add(p.name);
      } else {
        fEnv.delete(p.name);
      }
      return {
        ...p,
        defaultExpr: p.defaultExpr
          ? rewriteExprTyped(p.defaultExpr, new Map(fEnv), { owner, durableSet: fDurable }, pNom)
          : undefined,
      };
    });
    const retNom = extractBaseType(fn.returnType);
    const bctx: BlockCtx = { owner, expectedReturnNom: retNom, durableSet: fDurable, immutableStructParams: immStructParams };
    const body = rewriteStmtsTyped(fn.body, fEnv, bctx, retNom);
    return {
      ...fn,
      name: mangleDotName(fn.name),
      params,
      body,
    };
  });

  // Lower protocol `impl` methods
  const loweredImpls = (prog.impls ?? []).map((im) => ({
    ...im,
    methods: im.methods.map((m) => {
      const owner = m.unitOwner ?? rootUnitId;
      const mEnv = new Map(rootNominal);
      for (const p of m.params) {
        const pNom = extractBaseType(p.typeName);
        if (pNom && (structMap.has(pNom) || enumMap.has(pNom))) mEnv.set(p.name, pNom);
      }
      const retNom = extractBaseType(m.returnType);
      return {
        ...m,
        body: rewriteStmtsTyped(m.body, mEnv, { owner, expectedReturnNom: retNom, durableSet: durableVars }, retNom),
      };
    }),
  }));

  const rootCtx: BlockCtx = { owner: rootUnitId, durableSet: durableVars };

  // Lower consts, inputs, vars, views, states, topStmts, tests, invariants, migrations
  const loweredConsts = (prog.consts ?? []).map((c) => {
    const cNom = extractBaseType(c.typeName);
    return { ...c, value: rewriteExprTyped(c.value, new Map(rootNominal), rootCtx, cNom) };
  });
  const loweredInputs = prog.inputs.map((inp) => {
    const iNom = extractBaseType(inp.typeName);
    return {
      ...inp,
      defaultExpr: inp.defaultExpr ? rewriteExprTyped(inp.defaultExpr, new Map(rootNominal), rootCtx, iNom) : undefined,
    };
  });
  const loweredVars = prog.vars.map((v) => {
    const vNom = extractBaseType(v.typeName);
    return { ...v, init: rewriteExprTyped(v.init, new Map(rootNominal), rootCtx, vNom) };
  });
  const loweredViews: ViewDecl[] = prog.views.map((vw) => {
    const vEnv = new Map(rootNominal);
    for (const p of vw.params) {
      const pNom = extractBaseType(p.typeName);
      if (pNom && (structMap.has(pNom) || enumMap.has(pNom))) vEnv.set(p.name, pNom);
      else vEnv.delete(p.name);
    }
    const retNom = extractBaseType(vw.typeName);
    return {
      ...vw,
      body: rewriteStmtsTyped(vw.body, vEnv, { ...rootCtx, expectedReturnNom: retNom }, retNom),
    };
  });

  const lowerStateBodies = (st: StateDecl): StateDecl => {
    const sEnv = new Map(rootNominal);
    const sDur = new Set(durableVars);
    for (const p of st.params) {
      const pNom = extractBaseType(p.typeName);
      if (pNom && (structMap.has(pNom) || enumMap.has(pNom))) sEnv.set(p.name, pNom);
      else sEnv.delete(p.name);
    }
    const newVars = st.vars.map((v) => {
      sDur.add(v.name);
      const vNom = extractBaseType(v.typeName);
      const init = rewriteExprTyped(v.init, sEnv, { owner: rootUnitId, durableSet: sDur }, vNom);
      const resNom = vNom ?? inferNominal(init, sEnv);
      if (resNom && (structMap.has(resNom) || enumMap.has(resNom))) sEnv.set(v.name, resNom);
      return { ...v, init };
    });
    const sCtx: BlockCtx = { owner: rootUnitId, durableSet: sDur };
    return {
      ...st,
      vars: newVars,
      invariants: st.invariants?.map((inv) => rewriteExprTyped(inv, new Map(sEnv), sCtx)),
      entry: rewriteStmtsTyped(st.entry, new Map(sEnv), sCtx),
      exit: rewriteStmtsTyped(st.exit, new Map(sEnv), sCtx),
      body: rewriteStmtsTyped(st.body, new Map(sEnv), sCtx),
      children: st.children?.map(lowerStateBodies),
      onHandlers: st.onHandlers.map((h) => {
        const hEnv = new Map(sEnv);
        for (let i = 0; i < h.params.length; i++) {
          const pt = extractBaseType(h.paramTypes?.[i]);
          if (pt && (structMap.has(pt) || enumMap.has(pt))) hEnv.set(h.params[i]!, pt);
          else hEnv.delete(h.params[i]!);
        }
        return {
          ...h,
          guard: h.guard ? rewriteExprTyped(h.guard, hEnv, sCtx) : undefined,
          action: rewriteStmtsTyped(h.action, hEnv, sCtx),
          target: h.target ? { ...h.target, args: h.target.args.map((a) => rewriteExprTyped(a, hEnv, sCtx)) } : undefined,
        };
      }),
      timers: st.timers.map((tm) => ({
        ...tm,
        guard: tm.guard ? rewriteExprTyped(tm.guard, new Map(sEnv), sCtx) : undefined,
        action: rewriteStmtsTyped(tm.action, new Map(sEnv), sCtx),
        target: tm.target ? { ...tm.target, args: tm.target.args.map((a) => rewriteExprTyped(a, new Map(sEnv), sCtx)) } : undefined,
      })),
      alwaysHandlers: st.alwaysHandlers?.map((al) => ({
        ...al,
        guard: al.guard ? rewriteExprTyped(al.guard, new Map(sEnv), sCtx) : undefined,
        action: rewriteStmtsTyped(al.action, new Map(sEnv), sCtx),
        target: { ...al.target, args: al.target.args.map((a) => rewriteExprTyped(a, new Map(sEnv), sCtx)) },
      })),
    };
  };

  // Clear `methods` on StructDecl after lowering (preserve `fields` & `invariants` for backends & provers!)
  const cleanedStructs = (prog.structs ?? []).map((st) => ({
    ...st,
    methods: undefined,
  }));

  return {
    ...prog,
    consts: loweredConsts,
    inputs: loweredInputs,
    vars: loweredVars,
    structs: cleanedStructs,
    impls: loweredImpls,
    fns: [...loweredFreeFns, ...loweredMethodFns, ...invCheckFns],
    views: loweredViews,
    states: prog.states.map(lowerStateBodies),
    invariants: prog.invariants.map((inv) => rewriteExprTyped(inv, new Map(rootNominal), rootCtx)),
    eventuallyProps: prog.eventuallyProps.map((ev) => rewriteExprTyped(ev, new Map(rootNominal), rootCtx)),
    ensures: prog.ensures.map((en) => rewriteExprTyped(en, new Map(rootNominal), rootCtx)),
    migrations: prog.migrations.map((m) => ({
      ...m,
      body: rewriteStmtsTyped(m.body, new Map(rootNominal), rootCtx),
    })),
    tests: prog.tests.map((t) => ({
      ...t,
      body: rewriteStmtsTyped(t.body, new Map(rootNominal), rootCtx),
    })),
    topStmts: rewriteStmtsTyped(prog.topStmts, new Map(rootNominal), rootCtx),
  };
}

function programHasWithOrDotSyntax(prog: Program): boolean {
  let found = false;
  const checkExpr = (e: Expr): void => {
    if (found) return;
    if (e.kind === "subject_prop") {
      found = true;
      return;
    }
    mapExpr(e, {
      mapExpr: (x, rec) => {
        if (x.kind === "subject_prop") found = true;
        return found ? x : rec(x);
      },
      mapStmt: (s, recS) => {
        if (s.kind === "with_scope") found = true;
        return found ? [s] : recS(s);
      },
    });
  };
  const checkStmts = (ss: Stmt[]): void => {
    for (const s of ss) {
      if (found) return;
      if (s.kind === "with_scope") {
        found = true;
        return;
      }
      mapStmts([s], {
        mapExpr: (x, rec) => {
          if (x.kind === "subject_prop") found = true;
          return found ? x : rec(x);
        },
        mapStmt: (st, recS) => {
          if (st.kind === "with_scope") found = true;
          return found ? [st] : recS(st);
        },
      });
    }
  };
  checkStmts(prog.topStmts);
  for (const fn of prog.fns) checkStmts(fn.body);
  for (const vw of prog.views) checkStmts(vw.body);
  for (const st of prog.states) {
    checkStmts(st.entry);
    checkStmts(st.body);
    checkStmts(st.exit);
    for (const h of st.onHandlers) checkStmts(h.action);
  }
  for (const t of prog.tests) checkStmts(t.body);
  for (const c of prog.consts ?? []) checkExpr(c.value);
  return found;
}
