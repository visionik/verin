import type { Expr, PolicyArg, PolicyDecl, PolicyRef, Program, Span } from "./ast.ts";

export type AtomicPolicyKind =
  | "budget"
  | "retry"
  | "caps"
  | "channel"
  | "flags"
  | "seed"
  | "grammar"
  | "frame"
  | "cwd"
  | "concurrency";

export interface ResolvedPolicyEntry {
  kind: AtomicPolicyKind;
  args: Record<string, { value: Expr; raw?: string }>;
  span: Span;
}

export interface PolicyDiagnostic {
  severity: "error" | "warning";
  message: string;
  span: Span;
}

const BUILTIN_KINDS = new Set<AtomicPolicyKind>([
  "budget",
  "retry",
  "caps",
  "channel",
  "flags",
  "seed",
  "grammar",
  "frame",
  "cwd",
  "concurrency",
]);

const ALLOWED_KEYS: Record<AtomicPolicyKind, Set<string> | null> = {
  budget: new Set(["fuel", "calls", "time", "cost"]),
  retry: new Set(["after", "backoff", "cap", "jitter", "max"]),
  caps: new Set(["fs", "web", "sh", "net", "sql", "kv", "git"]),
  channel: new Set(["buffer", "cap", "overflow"]),
  flags: null, // arbitrary flag names
  seed: new Set(["_value", "seed"]),
  grammar: new Set(["maxBytes", "max_bytes"]),
  frame: new Set(["maxBytes", "max_bytes"]),
  cwd: new Set(["_value", "path"]),
  concurrency: new Set(["limit"]),
};

export interface RetryPolicyData {
  afterMs?: number;
  afterRaw?: string;
  backoffFactor?: number;
  backoffCapMs?: number;
  jitterPercent?: number;
  jitterMs?: number;
  max?: Expr;
}

function closestPolicyName(name: string, candidates: Iterable<string>): string | null {
  let best: string | null = null;
  let bestDist = Infinity;
  const maxDist = Math.max(1, Math.min(3, Math.floor(name.length / 2)));
  const a = name.toLowerCase();
  for (const cand of candidates) {
    if (cand === name || cand === "_value") continue;
    const b = cand.toLowerCase();
    if (Math.abs(a.length - b.length) > maxDist) continue;
    const dp = new Array<number>(b.length + 1);
    for (let j = 0; j <= b.length; j++) dp[j] = j;
    for (let i = 1; i <= a.length; i++) {
      let prev = dp[0];
      dp[0] = i;
      for (let j = 1; j <= b.length; j++) {
        const tmp = dp[j];
        dp[j] = a[i - 1] === b[j - 1] ? prev : 1 + Math.min(prev, dp[j], dp[j - 1]);
        prev = tmp;
      }
    }
    const d = dp[b.length];
    if (d <= maxDist && d < bestDist) {
      bestDist = d;
      best = cand;
    }
  }
  return best;
}

export class PolicyTable {
  private decls = new Map<string, PolicyDecl>();
  private cache = new Map<string, ResolvedPolicyEntry[]>();
  readonly diagnostics: PolicyDiagnostic[] = [];

  constructor(policies: PolicyDecl[] = []) {
    for (const p of policies) {
      if (this.decls.has(p.name)) {
        this.diagnostics.push({
          severity: "error",
          message: `Duplicate policy '${p.name}'`,
          span: p.span,
        });
      }
      this.decls.set(p.name, p);
    }
    // Eagerly resolve every declaration so cycles & unknown keys surface immediately
    for (const p of policies) {
      this.resolveDecl(p.name, new Set());
    }
  }

  has(name: string): boolean {
    return this.decls.has(name);
  }

  private validateArgs(kind: AtomicPolicyKind, args: PolicyArg[], span: Span): Record<string, { value: Expr; raw?: string }> {
    const out: Record<string, { value: Expr; raw?: string }> = {};
    const allowed = ALLOWED_KEYS[kind];
    for (const a of args) {
      if (allowed && !allowed.has(a.key)) {
        const hint = closestPolicyName(a.key, allowed);
        this.diagnostics.push({
          severity: "error",
          message: `Unknown option '${a.key}' for '${kind}' policy${hint ? `. Did you mean '${hint}'?` : ""} (allowed: ${Array.from(allowed).filter((k) => k !== "_value").join(", ")})`,
          span,
        });
        continue;
      }
      out[a.key] = { value: a.value, raw: a.raw };
    }
    return out;
  }

  private resolveDecl(name: string, stack: Set<string>): ResolvedPolicyEntry[] {
    const cached = this.cache.get(name);
    if (cached) return cached;

    const decl = this.decls.get(name);
    if (!decl) return [];

    if (stack.has(name)) {
      this.diagnostics.push({
        severity: "error",
        message: `Circular policy definition involving '${name}'`,
        span: decl.span,
      });
      return [];
    }

    stack.add(name);
    const out: ResolvedPolicyEntry[] = [];
    for (const item of decl.items) {
      out.push(...this.resolveRefInternal(item, stack));
    }
    stack.delete(name);
    this.cache.set(name, out);
    return out;
  }

  private resolveRefInternal(ref: PolicyRef, stack: Set<string>): ResolvedPolicyEntry[] {
    if (BUILTIN_KINDS.has(ref.name as AtomicPolicyKind)) {
      const kind = ref.name as AtomicPolicyKind;
      const args = this.validateArgs(kind, ref.args, ref.span);
      return [{ kind, args, span: ref.span }];
    }

    if (!this.decls.has(ref.name)) {
      const hint = closestPolicyName(ref.name, [...this.decls.keys(), ...BUILTIN_KINDS]);
      this.diagnostics.push({
        severity: "error",
        message: `Unknown policy '${ref.name}'${hint ? `. Did you mean '${hint}'?` : ""}`,
        span: ref.span,
      });
      return [];
    }

    const base = this.resolveDecl(ref.name, stack).map((e) => ({
      kind: e.kind,
      args: { ...e.args },
      span: ref.span,
    }));

    if (ref.args.length > 0) {
      if (base.length === 1) {
        const merged = this.validateArgs(base[0].kind, ref.args, ref.span);
        base[0].args = { ...base[0].args, ...merged };
      } else {
        // Apply overrides to whichever component policy accepts each key
        for (const a of ref.args) {
          let matched = false;
          for (const entry of base) {
            const allowed = ALLOWED_KEYS[entry.kind];
            if (allowed === null || allowed.has(a.key)) {
              entry.args[a.key] = { value: a.value, raw: a.raw };
              matched = true;
              break;
            }
          }
          if (!matched) {
            this.diagnostics.push({
              severity: "error",
              message: `Unknown override option '${a.key}' for policy bundle '${ref.name}'`,
              span: ref.span,
            });
          }
        }
      }
    }

    return base;
  }

  resolveRef(ref: PolicyRef): ResolvedPolicyEntry[] {
    return this.resolveRefInternal(ref, new Set());
  }

  resolveRefAs(ref: PolicyRef, expectedKind: AtomicPolicyKind): ResolvedPolicyEntry | null {
    const entries = this.resolveRef(ref);
    if (entries.length === 0) return null;
    const matching = entries.filter((e) => e.kind === expectedKind);
    if (matching.length === 0) {
      const actual = entries.map((e) => e.kind).join(", ");
      this.diagnostics.push({
        severity: "error",
        message: `Expected a '${expectedKind}' policy, got '${actual}' policy '${ref.name}'`,
        span: ref.span,
      });
      return null;
    }
    // Merge multiple matching entries left-to-right
    const mergedArgs: Record<string, { value: Expr; raw?: string }> = {};
    for (const m of matching) {
      Object.assign(mergedArgs, m.args);
    }
    return { kind: expectedKind, args: mergedArgs, span: ref.span };
  }
}

export function extractRetryPolicyData(
  entry: ResolvedPolicyEntry | null,
  base?: RetryPolicyData,
): RetryPolicyData {
  const out: RetryPolicyData = { ...(base ?? {}) };
  if (!entry) return out;
  const a = entry.args;
  if (a.after && a.after.value.kind === "int") {
    out.afterMs = a.after.value.value;
    out.afterRaw = a.after.raw ?? `${a.after.value.value}ms`;
  }
  if (a.backoff && (a.backoff.value.kind === "int" || a.backoff.value.kind === "float")) {
    out.backoffFactor = a.backoff.value.value;
  }
  if (a.cap && a.cap.value.kind === "int") {
    out.backoffCapMs = a.cap.value.value;
  }
  if (a.jitter) {
    if (a.jitter.raw?.endsWith("%") && (a.jitter.value.kind === "int" || a.jitter.value.kind === "float")) {
      out.jitterPercent = a.jitter.value.value;
      out.jitterMs = undefined;
    } else if (a.jitter.value.kind === "int") {
      out.jitterMs = a.jitter.value.value;
      out.jitterPercent = undefined;
    }
  }
  if (a.max) {
    out.max = a.max.value;
  }
  return out;
}

export function buildPolicyTable(prog: Program): PolicyTable {
  return new PolicyTable(prog.policies ?? []);
}
