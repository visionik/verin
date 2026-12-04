/**
 * Compile-time POSIX / Docopt CLI grammar compiler, static checker, and AST lowerer.
 *
 * Enables Verin's idiomatic CLI specification form with zero new keywords:
 *
 * ```verin
 * grammar AuditCli : docopt <<<docopt
 * Scan source files by line count.
 *
 * Usage:
 *   audit scan [-v] [-p <glob>] [--min=<n>] [<dir>]
 *   audit stats [-v] [<dir>]
 *   audit (-h | --help)
 *
 * Options:
 *   -p <glob>, --pattern=<glob>  Glob pattern [default: src/**\/*.ts]
 *   -m <n: int>, --min=<n: int>  Minimum lines [default: 100]
 *   -v, --verbose                Verbose output
 *   -h, --help                   Show this help message
 * docopt>>>
 *
 * cmd = os.args() | parse(AuditCli)
 * ```
 *
 * At compile time:
 * 1. Parses and validates the Docopt block (`Usage:`, `Options:`, optional `Arguments:`).
 * 2. Statically verifies every `cmd.<field>`, `cmd.flags.<flag>`, `cmd.named.<arg>`,
 *    and subcommand literal in `match cmd.sub` with typo suggestions.
 * 3. Lowers `args | parse(AuditCli)` and `cli.parse(args, AuditCli)` directly to
 *    `cli.parse(args, <static spec record>)` (tree-shaken via `packages/std/cli.verin`)
 *    and `cli.help(AuditCli)` to a constant string literal, working identically across
 *    Safe WASM, Fast i64 WASM, LLVM Native, and Browser Playground/Tutorial.
 */
import type { Expr, GrammarDecl, MatchPattern, Program, Span, StateDecl, Stmt } from "./ast.ts";

export type DocoptFlagType = "str" | "int" | "f64" | "bool" | "list";

export interface DocoptFlagSpec {
  name: string;
  short: string;
  type: DocoptFlagType;
  defaultVal: string | number | boolean | null;
  required: boolean;
  help: string;
}

export interface DocoptPosSpec {
  name: string;
  type: "str" | "int" | "f64";
  defaultVal: string | null;
  required: boolean;
  help: string;
}

export interface CompiledDocopt {
  grammarName: string;
  progName: string;
  about: string;
  helpText: string;
  subcommands: string[];
  flags: DocoptFlagSpec[];
  positionals: DocoptPosSpec[];
}

export interface DocoptDiagnostic {
  severity: "error" | "warning";
  message: string;
  span?: Span;
}

const VALID_TYPES = new Set(["str", "int", "f64", "float", "bool", "list"]);
const RESULT_FIELDS = new Set(["ok", "help", "error", "helpText", "sub", "flags", "pos", "named", "rest"]);

function editDistance(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  const dp: number[] = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    let prev = dp[0]!;
    dp[0] = i;
    for (let j = 1; j <= n; j++) {
      const tmp = dp[j]!;
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[j] = Math.min(dp[j]! + 1, dp[j - 1]! + 1, prev + cost);
      prev = tmp;
    }
  }
  return dp[n]!;
}

function closestMatch(target: string, candidates: Iterable<string>): string | null {
  let best: string | null = null;
  let bestDist = 3;
  for (const c of candidates) {
    const d = editDistance(target, c);
    if (d < bestDist) {
      bestDist = d;
      best = c;
    }
  }
  return best;
}

function normalizeType(raw: string): DocoptFlagType | null {
  const t = raw.trim().toLowerCase();
  if (!VALID_TYPES.has(t)) return null;
  return (t === "float" ? "f64" : t) as DocoptFlagType;
}

function parseTypedDefault(raw: string, type: DocoptFlagType): { ok: true; value: string | number | boolean } | { ok: false; error: string } {
  const s = raw.trim();
  if (type === "int") {
    if (!/^[+-]?\d+$/.test(s)) return { ok: false, error: `Invalid int default '${s}'` };
    return { ok: true, value: Number(s) };
  }
  if (type === "f64") {
    if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(s)) return { ok: false, error: `Invalid float default '${s}'` };
    return { ok: true, value: Number(s) };
  }
  if (type === "bool") {
    const lo = s.toLowerCase();
    if (lo === "true" || lo === "1" || lo === "yes") return { ok: true, value: true };
    if (lo === "false" || lo === "0" || lo === "no") return { ok: true, value: false };
    return { ok: false, error: `Invalid bool default '${s}'` };
  }
  return { ok: true, value: s };
}

/**
 * Parses and statically validates a `grammar Name : docopt <<<docopt ... docopt>>>` block.
 */
export function compileDocoptGrammar(
  grammarName: string,
  rawSource: string,
  span?: Span,
): { compiled: CompiledDocopt | null; diagnostics: DocoptDiagnostic[] } {
  const diagnostics: DocoptDiagnostic[] = [];
  const trimmed = rawSource.trim();
  const lines = trimmed.split(/\r?\n/);

  let section: "about" | "usage" | "options" | "arguments" | "other" = "about";
  const aboutLines: string[] = [];
  const usageLines: string[] = [];
  const optionLines: string[] = [];
  const argLines: string[] = [];

  for (const rawLine of lines) {
    const t = rawLine.trim();
    if (/^Usage:\s*/i.test(t)) {
      section = "usage";
      const rest = t.replace(/^Usage:\s*/i, "").trim();
      if (rest) usageLines.push(rest);
      continue;
    }
    if (/^Options:\s*$/i.test(t)) {
      section = "options";
      continue;
    }
    if (/^Arguments:\s*$/i.test(t)) {
      section = "arguments";
      continue;
    }
    if (/^[A-Za-z][A-Za-z0-9 _-]*:\s*$/.test(t) && !rawLine.startsWith(" ") && !rawLine.startsWith("\t")) {
      section = "other";
      continue;
    }
    if (section === "about") {
      if (t) aboutLines.push(t);
    } else if (section === "usage") {
      if (t) usageLines.push(t);
    } else if (section === "options") {
      if (t) optionLines.push(rawLine);
    } else if (section === "arguments") {
      if (t) argLines.push(rawLine);
    }
  }

  if (usageLines.length === 0) {
    diagnostics.push({
      severity: "error",
      message: `Docopt grammar '${grammarName}' must contain a 'Usage:' section with at least one usage pattern`,
      span,
    });
    return { compiled: null, diagnostics };
  }

  const progName = usageLines[0]!.split(/\s+/)[0] || grammarName.toLowerCase();
  const flags: DocoptFlagSpec[] = [];
  const flagsByName = new Map<string, DocoptFlagSpec>();
  const flagsByShort = new Map<string, DocoptFlagSpec>();

  // 1. Parse Options: lines
  // Supports:
  //   -p <glob>, --pattern=<glob>  Glob pattern [default: src/**/*.ts]
  //   -m <n: int>, --min=<n: int>  Minimum lines [default: 100]
  //   -v, --verbose                Verbose output
  //   --tag=<t: list>...           Repeatable tag
  //   --token=<tok>                Auth token [required]
  for (const rawOpt of optionLines) {
    const trimmedOpt = rawOpt.trim();
    if (!trimmedOpt.startsWith("-")) continue;

    // Split option spec from help description on >=2 spaces (standard Docopt convention)
    const splitMatch = trimmedOpt.match(/^(.+?)(?:\s{2,}(.+))?$/);
    const specPart = (splitMatch?.[1] ?? trimmedOpt).trim();
    let helpPart = (splitMatch?.[2] ?? "").trim();

    let defaultStr: string | null = null;
    const defMatch = helpPart.match(/\[default:\s*([^\]]+)\]/i);
    if (defMatch) {
      defaultStr = defMatch[1]!.trim();
    }
    const isRequiredOpt = /\[required\]/i.test(helpPart);

    let shortName = "";
    let longName = "";
    let argPlaceholder = "";
    let explicitType: DocoptFlagType | null = null;
    let isRepeatable = /\.\.\.$/.test(specPart);
    const cleanSpec = specPart.replace(/\.\.\.$/, "").trim();

    // Tokenize option spec on commas or spaces while keeping `--opt=<name: type>` and `<name: type>` intact
    const tokens = cleanSpec.match(/--?[A-Za-z0-9_-]+=<[^>]+>|<[^>]+>|[^\s,]+/g) ?? [];
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i]!;
      if (tok.startsWith("--")) {
        const eqIdx = tok.indexOf("=");
        if (eqIdx > 0) {
          longName = tok.slice(2, eqIdx);
          argPlaceholder = tok.slice(eqIdx + 1);
        } else {
          longName = tok.slice(2);
          if (i + 1 < tokens.length && !tokens[i + 1]!.startsWith("-")) {
            argPlaceholder = tokens[++i]!;
          }
        }
      } else if (tok.startsWith("-") && tok.length >= 2) {
        const eqIdx = tok.indexOf("=");
        if (eqIdx > 0) {
          shortName = tok.slice(1, eqIdx);
          argPlaceholder = tok.slice(eqIdx + 1);
        } else {
          shortName = tok.slice(1, 2);
          if (i + 1 < tokens.length && !tokens[i + 1]!.startsWith("-")) {
            argPlaceholder = tokens[++i]!;
          }
        }
      }
    }

    // Skip built-in -h / --help (handled natively by cli.parse)
    if (longName === "help" || (longName === "" && shortName === "h")) {
      continue;
    }
    if (!longName && shortName) {
      longName = shortName;
    }
    if (!longName) continue;

    // Extract optional `<var: type>` annotation from argPlaceholder
    if (argPlaceholder) {
      const inner = argPlaceholder.replace(/^</, "").replace(/>$/, "").trim();
      const colonIdx = inner.indexOf(":");
      if (colonIdx >= 0) {
        const rawT = inner.slice(colonIdx + 1).trim();
        const nt = normalizeType(rawT);
        if (!nt) {
          diagnostics.push({
            severity: "error",
            message: `Unknown CLI type '${rawT}' on option '--${longName}' in grammar '${grammarName}' (expected str, int, f64, bool, or list)`,
            span,
          });
          continue;
        }
        explicitType = nt;
      }
    }

    let flagType: DocoptFlagType;
    if (explicitType) {
      flagType = explicitType;
    } else if (isRepeatable) {
      flagType = "list";
    } else if (!argPlaceholder) {
      flagType = "bool";
    } else if (defaultStr !== null && /^[+-]?\d+$/.test(defaultStr)) {
      flagType = "int";
    } else if (defaultStr !== null && /^[+-]?(?:\d+\.\d+|\.\d+)$/.test(defaultStr)) {
      flagType = "f64";
    } else {
      flagType = "str";
    }

    let parsedDefault: string | number | boolean | null = null;
    if (defaultStr !== null && flagType !== "list") {
      const parsed = parseTypedDefault(defaultStr, flagType);
      if (!parsed.ok) {
        diagnostics.push({
          severity: "error",
          message: `Option '--${longName}' in grammar '${grammarName}': ${parsed.error}`,
          span,
        });
        continue;
      }
      parsedDefault = parsed.value;
    }

    if (flagsByName.has(longName)) {
      diagnostics.push({
        severity: "error",
        message: `Duplicate CLI option '--${longName}' in grammar '${grammarName}'`,
        span,
      });
      continue;
    }
    if (shortName && flagsByShort.has(shortName)) {
      diagnostics.push({
        severity: "error",
        message: `Duplicate short CLI option '-${shortName}' in grammar '${grammarName}'`,
        span,
      });
      continue;
    }

    const spec: DocoptFlagSpec = {
      name: longName,
      short: shortName,
      type: flagType,
      defaultVal: parsedDefault,
      required: isRequiredOpt,
      help: helpPart,
    };
    flags.push(spec);
    flagsByName.set(longName, spec);
    if (shortName) flagsByShort.set(shortName, spec);
  }

  // 2. Parse Arguments: lines (optional defaults & help for positionals)
  const argMeta = new Map<string, { defaultVal: string | null; required: boolean; help: string }>();
  for (const rawArg of argLines) {
    const t = rawArg.trim();
    const m = t.match(/^<?([A-Za-z_][A-Za-z0-9_-]*)(?:\s*:\s*([A-Za-z0-9_]+))?>?(?:\s{2,}(.+))?$/);
    if (!m) continue;
    const pname = m[1]!;
    const help = (m[3] ?? "").trim();
    const dm = help.match(/\[default:\s*([^\]]+)\]/i);
    argMeta.set(pname, {
      defaultVal: dm ? dm[1]!.trim() : null,
      required: /\[required\]/i.test(help),
      help,
    });
  }

  // 3. Parse Usage: lines for subcommands, undeclared inline flags, repeatable flags, & positionals
  const subcommands: string[] = [];
  const subSet = new Set<string>();
  const posMap = new Map<string, { requiredCount: number; totalNonHelpLines: number; optionalSeen: boolean }>();
  let nonHelpUsageCount = 0;

  for (const uline of usageLines) {
    const restLine = uline.replace(/^\S+\s*/, "").trim();
    if (!restLine) continue;
    // Skip pure help/version usage lines like `audit (-h | --help)` or `audit --version`
    if (/^\(?\s*(?:-h|--help|-v|--version)(?:\s*\|\s*(?:-h|--help|--version))*\s*\)?$/.test(restLine)) {
      continue;
    }
    nonHelpUsageCount++;

    // Detect leading subcommand token (bare identifier right after progName)
    const firstTok = restLine.split(/\s+/)[0] ?? "";
    if (/^[a-zA-Z][a-zA-Z0-9_-]*$/.test(firstTok) && firstTok !== "options" && firstTok !== "OPTIONS") {
      if (!subSet.has(firstTok)) {
        subSet.add(firstTok);
        subcommands.push(firstTok);
      }
    }

    // Mark repeatable flags in Usage (`[-t <x>]...` or `--tag=<x>...`)
    for (const repMatch of restLine.matchAll(/(?:\[[^\]]*(--[A-Za-z0-9_-]+|-[A-Za-z])[^\]]*\]|(--[A-Za-z0-9_-]+)(?:=<[^>]+>)?)\.\.\./g)) {
      const ftok = repMatch[1] ?? repMatch[2] ?? "";
      if (ftok.startsWith("--")) {
        const f = flagsByName.get(ftok.slice(2));
        if (f) f.type = "list";
      } else if (ftok.startsWith("-") && ftok.length === 2) {
        const f = flagsByShort.get(ftok.slice(1));
        if (f) f.type = "list";
      }
    }

    // Auto-register any inline `--foo` or `-v` flag mentioned in Usage but omitted from Options:
    for (const optM of restLine.matchAll(/(--([A-Za-z][A-Za-z0-9_-]*)(?:=(<[^>]+>))?)/g)) {
      const lname = optM[2]!;
      if (lname === "help" || flagsByName.has(lname)) continue;
      const hasVal = Boolean(optM[3]);
      const spec: DocoptFlagSpec = {
        name: lname,
        short: "",
        type: hasVal ? "str" : "bool",
        defaultVal: null,
        required: false,
        help: "",
      };
      flags.push(spec);
      flagsByName.set(lname, spec);
    }

    // Extract positional `<arg>` placeholders (ignoring `<val>` attached to an option like `-p <glob>` or `--min=<n>`)
    // Strip option+value pairs first so only standalone positionals remain
    const withoutOptVals = restLine
      .replace(/--[A-Za-z0-9_-]+=<[^>]+>/g, "")
      .replace(/--[A-Za-z0-9_-]+\s+<[^>]+>/g, "")
      .replace(/-[A-Za-z]\s+<[^>]+>/g, "")
      .replace(/-[A-Za-z]=<[^>]+>/g, "");

    // Optional positionals `[<dir>]` or `[<dir>...]`
    for (const om of withoutOptVals.matchAll(/\[<([A-Za-z_][A-Za-z0-9_-]*)(?:\s*:\s*[A-Za-z0-9_]+)?>(?:\.\.\.)?\]/g)) {
      const pname = om[1]!;
      const cur = posMap.get(pname) ?? { requiredCount: 0, totalNonHelpLines: 0, optionalSeen: false };
      cur.optionalSeen = true;
      posMap.set(pname, cur);
    }
    // Required positionals `<file>` outside brackets
    const noBrackets = withoutOptVals.replace(/\[[^\]]*\]/g, "");
    for (const rm of noBrackets.matchAll(/<([A-Za-z_][A-Za-z0-9_-]*)(?:\s*:\s*[A-Za-z0-9_]+)?>/g)) {
      const pname = rm[1]!;
      const cur = posMap.get(pname) ?? { requiredCount: 0, totalNonHelpLines: 0, optionalSeen: false };
      cur.requiredCount += 1;
      posMap.set(pname, cur);
    }
  }

  const positionals: DocoptPosSpec[] = [];
  for (const [pname, info] of posMap) {
    const meta = argMeta.get(pname);
    const req = meta?.required || (!info.optionalSeen && nonHelpUsageCount > 0 && info.requiredCount === nonHelpUsageCount);
    positionals.push({
      name: pname,
      type: "str",
      defaultVal: meta?.defaultVal ?? null,
      required: req && meta?.defaultVal == null,
      help: meta?.help ?? "",
    });
  }
  // Include any Arguments: entries not already listed in Usage
  for (const [pname, meta] of argMeta) {
    if (!posMap.has(pname)) {
      positionals.push({
        name: pname,
        type: "str",
        defaultVal: meta.defaultVal,
        required: meta.required && meta.defaultVal == null,
        help: meta.help,
      });
    }
  }

  if (diagnostics.some((d) => d.severity === "error")) {
    return { compiled: null, diagnostics };
  }

  return {
    compiled: {
      grammarName,
      progName,
      about: aboutLines.join(" "),
      helpText: trimmed + "\n",
      subcommands,
      flags,
      positionals,
    },
    diagnostics,
  };
}

function strLit(value: string, span: Span): Expr {
  return { kind: "string", parts: [{ kind: "text", value }], span };
}

function primLit(v: string | number | boolean | null, span: Span): Expr {
  if (v === null) return { kind: "null", span };
  if (typeof v === "boolean") return { kind: "bool", value: v, span };
  if (typeof v === "number") {
    return Number.isInteger(v) ? { kind: "int", value: v, span } : { kind: "float", value: v, span };
  }
  return strLit(v, span);
}

/**
 * Emits a compile-time static Verin record expression representing `CompiledDocopt`
 * for `packages/std/cli.verin`'s `cli.parse(args, spec)`.
 */
export function docoptToSpecExpr(compiled: CompiledDocopt, span: Span): Expr {
  const flagItems: Expr[] = compiled.flags.map((f) => ({
    kind: "record",
    entries: [
      { key: "name", value: strLit(f.name, span) },
      { key: "short", value: strLit(f.short, span) },
      { key: "type", value: strLit(f.type, span) },
      { key: "default", value: primLit(f.defaultVal, span) },
      { key: "required", value: { kind: "bool", value: f.required, span } },
      { key: "help", value: strLit(f.help, span) },
    ],
    span,
  }));

  const posItems: Expr[] = compiled.positionals.map((p) => ({
    kind: "record",
    entries: [
      { key: "name", value: strLit(p.name, span) },
      { key: "default", value: primLit(p.defaultVal, span) },
      { key: "required", value: { kind: "bool", value: p.required, span } },
      { key: "help", value: strLit(p.help, span) },
    ],
    span,
  }));

  return {
    kind: "record",
    entries: [
      { key: "name", value: strLit(compiled.progName, span) },
      { key: "about", value: strLit(compiled.about, span) },
      { key: "helpText", value: strLit(compiled.helpText, span) },
      { key: "subcommands", value: { kind: "list", items: compiled.subcommands.map((s) => strLit(s, span)), span } },
      { key: "flags", value: { kind: "list", items: flagItems, span } },
      { key: "positionals", value: { kind: "list", items: posItems, span } },
    ],
    span,
  };
}

/**
 * Compiles all `grammar Name : docopt` declarations, statically validates
 * `cmd.<field>`, `cmd.flags.<flag>`, `cmd.named.<arg>`, and `match cmd.sub` literals,
 * and lowers `args | parse(Name)`, `cli.parse(args, Name)`, and `cli.help(Name)`
 * into direct `cli.parse(args, <static spec>)` calls for `linkStdlib()`.
 */
export function lowerDocoptGrammars(program: Program, diagnostics: DocoptDiagnostic[]): Program {
  const docoptDecls = (program.grammars ?? []).filter((g) => g.dialect === "docopt");
  if (docoptDecls.length === 0) return program;

  const compiledMap = new Map<string, CompiledDocopt>();
  for (const gr of docoptDecls) {
    const res = compileDocoptGrammar(gr.name, gr.source, gr.span);
    diagnostics.push(...res.diagnostics);
    if (res.compiled) compiledMap.set(gr.name, res.compiled);
  }
  if (compiledMap.size === 0) return program;

  const checkDocoptAccess = (expr: Expr, varBindings: Map<string, CompiledDocopt>): void => {
    if (expr.kind !== "prop") return;
    // Pattern 1: cmd.flags.<flag> or cmd.named.<pos>
    if (expr.object.kind === "prop" && expr.object.object.kind === "ident") {
      const spec = varBindings.get(expr.object.object.name);
      if (!spec) return;
      if (expr.object.prop === "flags") {
        const known = spec.flags.map((f) => f.name);
        if (!known.includes(expr.prop)) {
          const hint = closestMatch(expr.prop, known);
          diagnostics.push({
            severity: "error",
            message: `Unknown CLI flag '${expr.prop}' on '${spec.grammarName}'${known.length > 0 ? ` (known flags: ${known.join(", ")})` : ""}${hint ? `. Did you mean '${hint}'?` : ""}`,
            span: expr.span,
          });
        }
        return;
      }
      if (expr.object.prop === "named") {
        const known = spec.positionals.map((p) => p.name);
        if (!known.includes(expr.prop)) {
          const hint = closestMatch(expr.prop, known);
          diagnostics.push({
            severity: "error",
            message: `Unknown CLI argument '${expr.prop}' on '${spec.grammarName}'${known.length > 0 ? ` (known arguments: ${known.join(", ")})` : ""}${hint ? `. Did you mean '${hint}'?` : ""}`,
            span: expr.span,
          });
        }
        return;
      }
    }
    // Pattern 2: cmd.<topField>
    if (expr.object.kind === "ident") {
      const spec = varBindings.get(expr.object.name);
      if (!spec) return;
      if (!RESULT_FIELDS.has(expr.prop)) {
        const hint = closestMatch(expr.prop, RESULT_FIELDS);
        diagnostics.push({
          severity: "error",
          message: `Unknown property '${expr.prop}' on parsed CLI result '${spec.grammarName}' (valid fields: ${[...RESULT_FIELDS].join(", ")})${hint ? `. Did you mean '${hint}'?` : ""}`,
          span: expr.span,
        });
      }
    }
  };

  const checkSubcommandMatch = (subject: Expr, arms: Array<{ pattern: MatchPattern; span: Span }>, varBindings: Map<string, CompiledDocopt>): void => {
    if (subject.kind !== "prop" || subject.prop !== "sub" || subject.object.kind !== "ident") return;
    const spec = varBindings.get(subject.object.name);
    if (!spec || spec.subcommands.length === 0) return;
    const knownSet = new Set(spec.subcommands);
    const checkPat = (p: MatchPattern): void => {
      if (p.kind === "literal" && typeof p.value === "string" && p.value !== "") {
        if (!knownSet.has(p.value)) {
          const hint = closestMatch(p.value, spec.subcommands);
          diagnostics.push({
            severity: "error",
            message: `Unknown subcommand '${p.value}' for '${spec.grammarName}' (known subcommands: ${spec.subcommands.join(", ")})${hint ? `. Did you mean '${hint}'?` : ""}`,
            span: p.span,
          });
        }
      } else if (p.kind === "or") {
        for (const sub of p.patterns) checkPat(sub);
      }
    };
    for (const arm of arms) checkPat(arm.pattern);
  };

  const isCliCall = (expr: Expr, method: "parse" | "help"): boolean => {
    if (expr.kind !== "call") return false;
    if (
      expr.callee.kind === "prop" &&
      expr.callee.object.kind === "ident" &&
      expr.callee.object.name === "cli" &&
      expr.callee.prop === method
    ) {
      return true;
    }
    if (expr.callee.kind === "ident" && expr.callee.name === `__std_cli__${method}`) {
      return true;
    }
    return false;
  };

  const detectDocoptSpec = (expr: Expr): CompiledDocopt | null => {
    if (
      expr.kind === "pipe" &&
      expr.stage.kind === "verb" &&
      expr.stage.name === "parse" &&
      expr.stage.args.length === 1 &&
      expr.stage.args[0]!.kind === "ident"
    ) {
      return compiledMap.get(expr.stage.args[0]!.name) ?? null;
    }
    if (isCliCall(expr, "parse") && expr.kind === "call" && expr.args.length === 2 && expr.args[1]!.kind === "ident") {
      return compiledMap.get(expr.args[1]!.name) ?? null;
    }
    return null;
  };

  const rewriteExpr = (expr: Expr, varBindings: Map<string, CompiledDocopt>): Expr => {
    // 1. Lower `args | parse(DocoptName)` -> `cli.parse(args, <static spec>)`
    if (
      expr.kind === "pipe" &&
      expr.stage.kind === "verb" &&
      expr.stage.name === "parse" &&
      expr.stage.args.length === 1 &&
      expr.stage.args[0]!.kind === "ident"
    ) {
      const spec = compiledMap.get(expr.stage.args[0]!.name);
      if (spec) {
        const left = rewriteExpr(expr.left, varBindings);
        return {
          kind: "call",
          callee: { kind: "prop", object: { kind: "ident", name: "cli", span: expr.span }, prop: "parse", span: expr.span },
          args: [left, docoptToSpecExpr(spec, expr.span)],
          namedArgs: [],
          span: expr.span,
        };
      }
    }

    // 2. Lower `cli.parse(args, DocoptName)` / `__std_cli__parse` and `cli.help(DocoptName)` / `__std_cli__help`
    if (expr.kind === "call" && isCliCall(expr, "parse") && expr.args.length === 2 && expr.args[1]!.kind === "ident") {
      const spec = compiledMap.get(expr.args[1]!.name);
      if (spec) {
        return {
          ...expr,
          args: [rewriteExpr(expr.args[0]!, varBindings), docoptToSpecExpr(spec, expr.args[1]!.span)],
          namedArgs: expr.namedArgs.map((na) => ({ ...na, value: rewriteExpr(na.value, varBindings) })),
        };
      }
    }
    if (expr.kind === "call" && isCliCall(expr, "help") && expr.args.length === 1 && expr.args[0]!.kind === "ident") {
      const spec = compiledMap.get(expr.args[0]!.name);
      if (spec) {
        return strLit(spec.helpText, expr.span);
      }
    }

    // 3. Static checks for `cmd.<field>`, `cmd.flags.<flag>`, `cmd.named.<arg>`
    if (expr.kind === "prop") {
      checkDocoptAccess(expr, varBindings);
      return { ...expr, object: rewriteExpr(expr.object, varBindings) };
    }

    switch (expr.kind) {
      case "call":
        return {
          ...expr,
          callee: rewriteExpr(expr.callee, varBindings),
          args: expr.args.map((a) => rewriteExpr(a, varBindings)),
          namedArgs: expr.namedArgs.map((na) => ({ ...na, value: rewriteExpr(na.value, varBindings) })),
        };
      case "binary":
        return { ...expr, left: rewriteExpr(expr.left, varBindings), right: rewriteExpr(expr.right, varBindings) };
      case "unary":
      case "spread":
      case "try":
      case "try_propagate":
        return { ...expr, expr: rewriteExpr(expr.expr, varBindings) };
      case "ternary":
      case "if_expr":
        return {
          ...expr,
          cond: rewriteExpr(expr.cond, varBindings),
          thenExpr: rewriteExpr(expr.thenExpr, varBindings),
          elseExpr: rewriteExpr(expr.elseExpr, varBindings),
        };
      case "index":
        return { ...expr, object: rewriteExpr(expr.object, varBindings), index: rewriteExpr(expr.index, varBindings) };
      case "range":
        return { ...expr, start: rewriteExpr(expr.start, varBindings), end: rewriteExpr(expr.end, varBindings) };
      case "list":
        return { ...expr, items: expr.items.map((it) => rewriteExpr(it, varBindings)) };
      case "record":
      case "struct_lit":
        return { ...expr, entries: expr.entries.map((en) => ({ ...en, value: rewriteExpr(en.value, varBindings) })) };
      case "struct_with":
        return {
          ...expr,
          base: rewriteExpr(expr.base, varBindings),
          entries: expr.entries.map((en) => ({ ...en, value: rewriteExpr(en.value, varBindings) })),
        };
      case "string":
      case "shell":
        return {
          ...expr,
          parts: expr.parts.map((p) => (p.kind === "expr" ? { ...p, expr: rewriteExpr(p.expr, varBindings) } : p)),
        };
      case "pipe": {
        const left = rewriteExpr(expr.left, varBindings);
        if (expr.stage.kind === "verb") {
          return {
            ...expr,
            left,
            stage: {
              ...expr.stage,
              args: expr.stage.args.map((a) => rewriteExpr(a, varBindings)),
              namedArgs: expr.stage.namedArgs.map((na) => ({ ...na, value: rewriteExpr(na.value, varBindings) })),
            },
          };
        }
        if (expr.stage.kind === "lambda") {
          const sub = new Map(varBindings);
          for (const p of expr.stage.params) sub.delete(p);
          return { ...expr, left, stage: { ...expr.stage, body: rewriteExpr(expr.stage.body, sub) } };
        }
        return {
          ...expr,
          left,
          stage: {
            ...expr.stage,
            parts: expr.stage.parts.map((p) => (p.kind === "expr" ? { ...p, expr: rewriteExpr(p.expr, varBindings) } : p)),
          },
        };
      }
      case "lambda": {
        const sub = new Map(varBindings);
        for (const p of expr.params) sub.delete(p);
        return { ...expr, body: rewriteExpr(expr.body, sub) };
      }
      case "match": {
        checkSubcommandMatch(expr.subject, expr.arms, varBindings);
        return {
          ...expr,
          subject: rewriteExpr(expr.subject, varBindings),
          arms: expr.arms.map((a) => ({
            ...a,
            guard: a.guard ? rewriteExpr(a.guard, varBindings) : undefined,
            body: rewriteStmts(a.body, new Map(varBindings)),
          })),
        };
      }
      case "transact":
      case "try_block":
      case "within":
      case "with_ctx":
      case "cd":
        return { ...expr, body: rewriteStmts(expr.body, new Map(varBindings)) };
      case "concurrent_expr":
        return { ...expr, branches: expr.branches.map((b) => ({ ...b, expr: rewriteExpr(b.expr, varBindings) })) };
      default:
        return expr;
    }
  };

  const rewriteStmts = (stmts: Stmt[], varBindings: Map<string, CompiledDocopt>): Stmt[] => {
    const out: Stmt[] = [];
    for (const s of stmts) {
      switch (s.kind) {
        case "assign": {
          const spec = s.op === "=" ? detectDocoptSpec(s.value) : null;
          const v = rewriteExpr(s.value, varBindings);
          if (spec) varBindings.set(s.name, spec);
          else if (s.op === "=") varBindings.delete(s.name);
          out.push({ ...s, value: v });
          break;
        }
        case "var": {
          const spec = detectDocoptSpec(s.decl.init);
          const init = rewriteExpr(s.decl.init, varBindings);
          if (spec) varBindings.set(s.decl.name, spec);
          else varBindings.delete(s.decl.name);
          out.push({ ...s, decl: { ...s.decl, init } });
          break;
        }
        case "expr":
          out.push({ ...s, expr: rewriteExpr(s.expr, varBindings) });
          break;
        case "return":
          out.push({ ...s, value: s.value ? rewriteExpr(s.value, varBindings) : undefined });
          break;
        case "if":
          out.push({
            ...s,
            cond: rewriteExpr(s.cond, varBindings),
            thenBranch: rewriteStmts(s.thenBranch, new Map(varBindings)),
            elseBranch: rewriteStmts(s.elseBranch, new Map(varBindings)),
          });
          break;
        case "for": {
          const sub = new Map(varBindings);
          sub.delete(s.iterVar);
          out.push({ ...s, iterable: rewriteExpr(s.iterable, varBindings), body: rewriteStmts(s.body, sub) });
          break;
        }
        case "while":
          out.push({ ...s, cond: rewriteExpr(s.cond, varBindings), body: rewriteStmts(s.body, new Map(varBindings)) });
          break;
        case "emit":
          out.push({ ...s, args: s.args.map((a) => rewriteExpr(a, varBindings)) });
          break;
        case "index_assign":
          out.push({
            ...s,
            target: rewriteExpr(s.target, varBindings),
            index: rewriteExpr(s.index, varBindings),
            value: rewriteExpr(s.value, varBindings),
          });
          break;
        case "prop_assign":
          out.push({
            ...s,
            object: rewriteExpr(s.object, varBindings),
            value: rewriteExpr(s.value, varBindings),
          });
          break;
        case "unwind":
        case "transact_stmt":
        case "with_ctx_stmt":
        case "cd_stmt":
          out.push({ ...s, body: rewriteStmts(s.body, new Map(varBindings)) });
          break;
        case "repeat":
          out.push({
            ...s,
            body: rewriteStmts(s.body, new Map(varBindings)),
            until: s.until ? rewriteExpr(s.until, varBindings) : undefined,
            elseBody: s.elseBody ? rewriteStmts(s.elseBody, new Map(varBindings)) : undefined,
          });
          break;
        case "transition":
          out.push({
            ...s,
            target: {
              ...s.target,
              args: s.target.args.map((a) => rewriteExpr(a, varBindings)),
            },
          });
          break;
        default:
          out.push(s);
      }
    }
    return out;
  };

  const rewriteState = (st: StateDecl): StateDecl => ({
    ...st,
    entry: rewriteStmts(st.entry, new Map()),
    exit: rewriteStmts(st.exit, new Map()),
    body: rewriteStmts(st.body, new Map()),
    onHandlers: st.onHandlers.map((h) => ({
      ...h,
      guard: h.guard ? rewriteExpr(h.guard, new Map()) : undefined,
      body: rewriteStmts(h.body, new Map()),
    })),
    alwaysHandlers: (st.alwaysHandlers ?? []).map((h) => ({
      ...h,
      guard: h.guard ? rewriteExpr(h.guard, new Map()) : undefined,
      body: rewriteStmts(h.body, new Map()),
    })),
    timers: st.timers.map((tm) => ({
      ...tm,
      guard: tm.guard ? rewriteExpr(tm.guard, new Map()) : undefined,
      body: rewriteStmts(tm.body, new Map()),
    })),
    childStates: (st.childStates ?? []).map(rewriteState),
  });

  const topBindings = new Map<string, CompiledDocopt>();
  const newVars = program.vars.map((v) => {
    const spec = detectDocoptSpec(v.init);
    const init = rewriteExpr(v.init, topBindings);
    if (spec) topBindings.set(v.name, spec);
    return { ...v, init };
  });

  return {
    ...program,
    vars: newVars,
    topStmts: rewriteStmts(program.topStmts, topBindings),
    fns: program.fns.map((fn) => {
      const fnBindings = new Map(topBindings);
      for (const p of fn.params) fnBindings.delete(p.name);
      return { ...fn, body: rewriteStmts(fn.body, fnBindings) };
    }),
    views: program.views.map((vw) => {
      const vwBindings = new Map(topBindings);
      for (const p of vw.params) vwBindings.delete(p.name);
      return { ...vw, body: rewriteStmts(vw.body, vwBindings) };
    }),
    states: program.states.map(rewriteState),
    tests: (program.tests ?? []).map((t) => ({
      ...t,
      body: t.body.map((ts) => {
        if (ts.kind === "assert") return { ...ts, expr: rewriteExpr(ts.expr, new Map()) };
        if (ts.kind === "stmt") return { ...ts, stmt: rewriteStmts([ts.stmt], new Map())[0]! };
        return ts;
      }),
    })),
  };
}

/**
 * Formats a `grammar Name : docopt` declaration as a clean Markdown CLI Reference section for `verin doc`.
 */
export function formatDocoptMarkdown(gr: GrammarDecl): string {
  const { compiled } = compileDocoptGrammar(gr.name, gr.source, gr.span);
  const out: string[] = [];
  out.push(`### \`grammar ${gr.name} : docopt\` (CLI Specification)`);
  if (gr.doc) out.push(`\n${gr.doc}`);
  if (compiled) {
    if (compiled.about) out.push(`\n${compiled.about}`);
    if (compiled.subcommands.length > 0) {
      out.push(`\n**Subcommands:** ${compiled.subcommands.map((s) => `\`${s}\``).join(", ")}`);
    }
    if (compiled.flags.length > 0) {
      out.push("");
      out.push("| Option | Type | Default | Description |");
      out.push("| :--- | :--- | :--- | :--- |");
      for (const f of compiled.flags) {
        const flagStr = f.short ? `\`-${f.short}\`, \`--${f.name}\`` : `\`--${f.name}\``;
        const defStr = f.required ? "**required**" : f.defaultVal !== null ? `\`${String(f.defaultVal)}\`` : "`-`";
        out.push(`| ${flagStr} | \`${f.type}\` | ${defStr} | ${f.help} |`);
      }
    }
  }
  out.push("");
  out.push("```text");
  out.push(gr.source.trim());
  out.push("```");
  out.push("");
  return out.join("\n");
}
