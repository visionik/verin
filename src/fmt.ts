import { lex, type Token } from "./lexer.ts";
import { parse } from "./parser.ts";

/**
 * Automatically migrates legacy C-style infix bitwise operators (`&`, `^`, `<<`, `>>`)
 * in Verin expressions to unified lowercase methods (`.and()`, `.xor()`, `.shl()`, `.shr()`),
 * preserving `|` pipes, `&&`/`||`, strings, shell literals, raw `<<<...>>>` blocks, comments,
 * and `flow` `>>` wires verbatim.
 */
export function migrateLegacyBitwise(source: string): string {
  const toks = lex(source).filter((t) => t.kind !== "eof");
  const hasLegacy = toks.some((t) => t.kind === "&" || t.kind === "^" || t.kind === "<<" || t.kind === ">>");
  if (!hasLegacy) return source;

  // Mark tokens inside `flow Name { ... }` top-level blocks so `a.out >> b.in` wires are untouched
  const inFlowWire = new Set<number>();
  let braceDepth = 0;
  let flowStartDepth = -1;
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i]!;
    if ((t.kind === "keyword" || t.kind === "ident") && t.value === "flow" && flowStartDepth < 0) {
      flowStartDepth = braceDepth;
    } else if (t.kind === "{") {
      braceDepth++;
    } else if (t.kind === "}") {
      braceDepth = Math.max(0, braceDepth - 1);
      if (flowStartDepth >= 0 && braceDepth <= flowStartDepth) flowStartDepth = -1;
    } else if (t.kind === ">>" && flowStartDepth >= 0 && braceDepth === flowStartDepth + 1) {
      inFlowWire.add(i);
    }
  }

  // Precedence-ordered iterative token-range rewrite: << / >> -> & -> ^
  const isStopLeft = (t: Token, prec: number): boolean => {
    if (["newline", ";", ",", "(", "[", "{", "=", "+=", "-=", "*=", "/=", ":", "?", "->", "=>", "|", "||", "&&", "==", "!=", "<", "<=", ">", ">="].includes(t.kind)) {
      return true;
    }
    if (t.kind === "keyword" && ["if", "else", "while", "for", "in", "return", "emit", "var", "const", "match", "when", "until", "under"].includes(t.value)) {
      return true;
    }
    if (prec >= 3 && (t.kind === "^" || t.kind === "&")) return true;
    if (prec >= 2 && t.kind === "^") return true;
    return false;
  };
  const isStopRight = (t: Token, prec: number): boolean => {
    if (["newline", ";", ",", ")", "]", "}", "=", "+=", "-=", "*=", "/=", ":", "?", "->", "=>", "|", "||", "&&", "==", "!=", "<", "<=", ">", ">="].includes(t.kind)) {
      return true;
    }
    if (t.kind === "keyword") return true;
    if (prec >= 3 && (t.kind === "^" || t.kind === "&" || t.kind === "<<" || t.kind === ">>")) return true;
    if (prec >= 2 && (t.kind === "^" || t.kind === "&")) return true;
    if (prec >= 1 && t.kind === "^") return true;
    return false;
  };

  let cur = source;
  for (const pass of [
    { ops: ["<<", ">>"], prec: 3 },
    { ops: ["&"], prec: 2 },
    { ops: ["^"], prec: 1 },
  ]) {
    let safety = 0;
    while (safety++ < 500) {
      const tlist = lex(cur).filter((t) => t.kind !== "eof");
      // Recompute flow wire positions on updated source
      const flowSkip = new Set<number>();
      let bd = 0;
      let fsd = -1;
      for (let i = 0; i < tlist.length; i++) {
        const t = tlist[i]!;
        if ((t.kind === "keyword" || t.kind === "ident") && t.value === "flow" && fsd < 0) fsd = bd;
        else if (t.kind === "{") bd++;
        else if (t.kind === "}") { bd = Math.max(0, bd - 1); if (fsd >= 0 && bd <= fsd) fsd = -1; }
        else if (t.kind === ">>" && fsd >= 0 && bd === fsd + 1) flowSkip.add(i);
      }

      const opIdx = tlist.findIndex((t, idx) => pass.ops.includes(t.kind) && !flowSkip.has(idx));
      if (opIdx < 0) break;

      const opTok = tlist[opIdx]!;
      // Scan left operand bounds
      let li = opIdx - 1;
      let depth = 0;
      while (li >= 0) {
        const tk = tlist[li]!;
        if (tk.kind === ")" || tk.kind === "]" || tk.kind === "}") depth++;
        else if (tk.kind === "(" || tk.kind === "[" || tk.kind === "{") {
          if (depth === 0) break;
          depth--;
        } else if (depth === 0 && isStopLeft(tk, pass.prec)) {
          break;
        }
        li--;
      }
      const lhsStartIdx = li + 1;
      if (lhsStartIdx >= opIdx) break;

      // Scan right operand bounds
      let ri = opIdx + 1;
      depth = 0;
      // Allow leading unary `-` / `!` on right operand
      while (ri < tlist.length && (tlist[ri]!.kind === "-" || tlist[ri]!.kind === "!")) ri++;
      while (ri < tlist.length) {
        const tk = tlist[ri]!;
        if (tk.kind === "(" || tk.kind === "[" || tk.kind === "{") depth++;
        else if (tk.kind === ")" || tk.kind === "]" || tk.kind === "}") {
          if (depth === 0) break;
          depth--;
        } else if (depth === 0 && isStopRight(tk, pass.prec)) {
          break;
        }
        ri++;
      }
      const rhsEndIdx = ri - 1;
      if (rhsEndIdx <= opIdx) break;

      const lhsStartOff = tlist[lhsStartIdx]!.span.offset;
      const lhsEndOff = tlist[opIdx - 1]!.span.endOffset;
      const rhsStartOff = tlist[opIdx + 1]!.span.offset;
      const rhsEndOff = tlist[rhsEndIdx]!.span.endOffset;

      const lhsText = cur.slice(lhsStartOff, lhsEndOff).trim();
      const rhsText = cur.slice(rhsStartOff, rhsEndOff).trim();
      const method =
        opTok.kind === "<<"
          ? "shl"
          : opTok.kind === ">>"
            ? "shr"
            : opTok.kind === "&"
              ? "and"
              : "xor";

      // Wrap LHS in parens if it contains top-level arithmetic or unary minus (e.g. `-1 << 24` -> `(-1).shl(24)`)
      let needsParens = false;
      let pd = 0;
      for (let k = lhsStartIdx; k < opIdx; k++) {
        const tk = tlist[k]!;
        if (tk.kind === "(" || tk.kind === "[" || tk.kind === "{") pd++;
        else if (tk.kind === ")" || tk.kind === "]" || tk.kind === "}") pd--;
        else if (pd === 0 && ["+", "-", "*", "/", "%"].includes(tk.kind)) {
          needsParens = true;
          break;
        }
      }
      const recv = needsParens ? `(${lhsText})` : lhsText;
      const replacement = `${recv}.${method}(${rhsText})`;
      cur = cur.slice(0, lhsStartOff) + replacement + cur.slice(rhsEndOff);
    }
  }
  return cur;
}

/**
 * Automatically migrates deprecated top-level `|` separators in `match` arm patterns
 * (`200 | 201 | 204 => "ok"`) to canonical comma syntax (`200, 201, 204 => "ok"`),
 * leaving `|` pipelines, strings, comments, and nested record/list patterns untouched.
 */
function migrateLegacyMatchOrPipe(source: string, ast: ReturnType<typeof parse>): string {
  const pairs: Array<[number, number]> = [];
  const visit = (node: unknown): void => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    const rec = node as Record<string, unknown>;
    if (rec.kind === "match" && Array.isArray(rec.arms)) {
      for (const arm of rec.arms as Array<{ pattern?: { kind?: string; deprecatedPipe?: boolean; patterns?: Array<{ span?: { offset?: number } }> } }>) {
        const pat = arm.pattern;
        if (pat && pat.kind === "or" && pat.deprecatedPipe && Array.isArray(pat.patterns)) {
          for (let i = 0; i < pat.patterns.length - 1; i++) {
            const a = pat.patterns[i]?.span?.offset;
            const b = pat.patterns[i + 1]?.span?.offset;
            if (typeof a === "number" && typeof b === "number" && a < b) {
              pairs.push([a, b]);
            }
          }
        }
      }
    }
    for (const v of Object.values(rec)) {
      if (v && typeof v === "object") visit(v);
    }
  };
  visit(ast);
  if (pairs.length === 0) return source;

  const toks = lex(source).filter((t) => t.kind === "|");
  const edits: Array<{ start: number; end: number; text: string }> = [];
  for (const [lo, hi] of pairs) {
    // Pick the last `|` token strictly between pattern[i] and pattern[i+1]
    let chosen: Token | undefined;
    for (const t of toks) {
      if (t.span.offset > lo && t.span.endOffset <= hi) chosen = t;
    }
    if (!chosen) continue;
    let start = chosen.span.offset;
    while (start > 0 && (source[start - 1] === " " || source[start - 1] === "\t")) start--;
    const end = chosen.span.endOffset;
    const needsSpace = end < source.length && source[end] !== " " && source[end] !== "\t" && source[end] !== "\n" && source[end] !== "\r";
    edits.push({ start, end, text: needsSpace ? ", " : "," });
  }
  if (edits.length === 0) return source;
  edits.sort((a, b) => b.start - a.start);
  let out = source;
  for (const e of edits) {
    out = out.slice(0, e.start) + e.text + out.slice(e.end);
  }
  return out;
}

/**
 * Canonical zero-dependency formatter for Verin (`verin fmt`).
 * - Auto-migrates legacy `&`, `^`, `<<`, `>>` bitwise operators to `.and()`, `.xor()`, `.shl()`, `.shr()`.
 * - Auto-migrates deprecated `|` in top-level `match` patterns to `,`.
 * - Normalizes indentation to 2 spaces based on `{}`/`()`/`[]` nesting + pipe continuations.
 * - Preserves `<<<tag ... tag>>>` / `<<<$tag ... tag>>>` raw blocks and comments verbatim.
 * - Idempotent (`format(format(s)) === format(s)`) and parse-verified before returning.
 */
export function formatVerin(source: string): string {
  // Auto-migrate legacy `let ` declarations and infix bitwise operators before parsing
  const preLet = source.replace(/^([ \t]*)let\s+([A-Za-z][A-Za-z0-9_]*\s*(?::[^=\n]+)?=)/gm, "$1$2");
  const migratedBitwise = migrateLegacyBitwise(preLet);
  // Verify input parses cleanly first so we never silently mangle broken syntax
  const parsed = parse(migratedBitwise);
  const migrated = migrateLegacyMatchOrPipe(migratedBitwise, parsed);
  if (migrated !== migratedBitwise) parse(migrated);

  const lines = migrated.replace(/\r\n/g, "\n").split("\n");
  const out: string[] = [];
  let indent = 0;
  let inRawTag: string | null = null;
  let rawBaseIndent = 0;
  let blankRun = 0;

  const countStructuralDelta = (line: string): { leadingCloses: number; netDelta: number } => {
    // Strip strings, shell literals, and line comments before counting braces
    let cleaned = "";
    let inStr = false;
    let inShell = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (!inStr && !inShell && ch === "/" && line[i + 1] === "/") break;
      if (!inShell && ch === '"' && line[i - 1] !== "\\") {
        inStr = !inStr;
        continue;
      }
      if (!inStr && ch === "$" && line[i + 1] === "`") {
        inShell = true;
        i++;
        continue;
      }
      if (inShell && ch === "`" && line[i - 1] !== "\\") {
        inShell = false;
        continue;
      }
      if (!inStr && !inShell) cleaned += ch;
    }

    const trimmed = cleaned.trim();
    let leadingCloses = 0;
    for (let i = 0; i < trimmed.length; i++) {
      if (trimmed[i] === "}" || trimmed[i] === ")" || trimmed[i] === "]") leadingCloses++;
      else break;
    }

    let netDelta = 0;
    for (const ch of trimmed) {
      if (ch === "{" || ch === "(" || ch === "[") netDelta++;
      else if (ch === "}" || ch === ")" || ch === "]") netDelta--;
    }
    return { leadingCloses, netDelta };
  };

  const normalizeReflexAliases = (line: string): string => {
    // Rewrite unambiguous reflex aliases ONLY in code segments (never inside strings, shell backticks, or // comments)
    let res = "";
    let codeBuf = "";
    let inStr = false;
    let inShell = false;
    const flushCode = () => {
      if (!codeBuf) return;
      res += codeBuf
        .replace(/\.startsWith\s*\(/g, ".starts(")
        .replace(/\.endsWith\s*\(/g, ".ends(")
        .replace(/\.(?:includes|contains)\s*\(/g, ".has(")
        .replace(/\.toLowerCase\s*\(/g, ".lower(")
        .replace(/\.toUpperCase\s*\(/g, ".upper(")
        .replace(/\.substring\s*\(/g, ".slice(")
        .replace(/\bjson\.parse\s*\(/g, "json.decode(")
        .replace(/\bjson\.stringify\s*\(/g, "json.encode(")
        .replace(/\|\s*filter\s*\(/g, "| where(")
        .replace(/\|\s*limit\s*\(/g, "| take(")
        .replace(/\|\s*offset\s*\(/g, "| drop(")
        .replace(/\|\s*distinct\b/g, "| unique")
        .replace(/\|\s*par\s*\(/g, "| parallel(")
        .replace(/\.band\s*\(/g, ".and(")
        .replace(/\.bor\s*\(/g, ".or(")
        .replace(/\.bxor\s*\(/g, ".xor(")
        .replace(/\.bnot\s*\(\s*\)/g, ".not()")
        .replace(/\|\s*band\s*\(/g, "| and(")
        .replace(/\|\s*bor\s*\(/g, "| or(")
        .replace(/\|\s*bxor\s*\(/g, "| xor(")
        .replace(/\|\s*bnot\b/g, "| not")
        .replace(/\bin_state\s*\(/g, "inState(")
        .replace(/\.(?:charCodeAt|char_code_at)\s*\(/g, ".charCode(")
        .replace(/\.index_of\s*\(/g, ".indexOf(")
        .replace(/\.byte_len\b/g, ".byteLen")
        .replace(/\.from_string\s*\(/g, ".fromString(")
        .replace(/\bgrace_ms\s*:/g, "graceMs:")
        .replace(/\bip\.cidrHas\s*\(/g, "ip.cidr.has(")
        .replace(/\bip\.isLoopback\s*\(/g, "ip.is.loopback(")
        .replace(/\bip\.isPrivate\s*\(/g, "ip.is.private(")
        .replace(/\bone_for_one\b/g, "oneForOne")
        .replace(/\bone_for_all\b/g, "oneForAll")
        .replace(/\brest_for_one\b/g, "restForOne")
        .replace(/\bmax_restarts\b/g, "maxRestarts")
        .replace(/\bon_escalate\b/g, "onEscalate")
        .replace(/^(\s*)let\s+([A-Za-z][A-Za-z0-9]*\s*=)/g, "$1$2");
      codeBuf = "";
    };
    for (let i = 0; i < line.length; i++) {
      const ch = line[i]!;
      const next = line[i + 1];
      if (!inStr && !inShell && ch === "/" && next === "/") {
        flushCode();
        res += line.slice(i);
        return res;
      }
      if (inStr) {
        res += ch;
        if (ch === "\\" && next !== undefined) {
          res += next;
          i++;
        } else if (ch === '"') {
          inStr = false;
        }
        continue;
      }
      if (inShell) {
        res += ch;
        if (ch === "\\" && next !== undefined) {
          res += next;
          i++;
        } else if (ch === "`") {
          inShell = false;
        }
        continue;
      }
      if (ch === '"') {
        flushCode();
        inStr = true;
        res += ch;
        continue;
      }
      if (ch === "`") {
        flushCode();
        inShell = true;
        res += ch;
        continue;
      }
      codeBuf += ch;
    }
    flushCode();
    return res;
  };

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i];

    // Inside a multi-line raw block: preserve internal relative indentation verbatim
    if (inRawTag !== null) {
      const closeMarker = `${inRawTag}>>>`;
      const trimmed = rawLine.trim();
      if (trimmed === closeMarker || trimmed.startsWith(closeMarker)) {
        out.push("  ".repeat(rawBaseIndent) + trimmed);
        inRawTag = null;
        const { netDelta } = countStructuralDelta(trimmed.slice(closeMarker.length));
        indent = Math.max(0, rawBaseIndent + netDelta);
      } else if (trimmed.length === 0) {
        out.push("");
      } else {
        out.push(rawLine.replace(/[ \t]+$/, ""));
      }
      blankRun = 0;
      continue;
    }

    const trimmed = normalizeReflexAliases(rawLine.trim());
    if (trimmed.length === 0) {
      blankRun++;
      if (blankRun <= 1 && out.length > 0) out.push("");
      continue;
    }
    blankRun = 0;

    // Detect multi-line raw block opener `<<<tag` or `<<<$tag` without closing marker on same line
    const rawOpen = trimmed.match(/<<<\$?([A-Za-z_][A-Za-z0-9_]*)\s*$/);
    const { leadingCloses, netDelta } = countStructuralDelta(trimmed);
    const lineIndent = Math.max(0, indent - leadingCloses);
    const pipeExtra = trimmed.startsWith("|") ? 1 : 0;

    out.push("  ".repeat(lineIndent + pipeExtra) + trimmed);

    if (rawOpen && !trimmed.includes(`${rawOpen[1]}>>>`)) {
      inRawTag = rawOpen[1];
      rawBaseIndent = lineIndent;
    } else {
      indent = Math.max(0, indent + netDelta);
    }
  }

  while (out.length > 0 && out[out.length - 1] === "") out.pop();
  const formatted = out.join("\n") + "\n";

  // Safety verification: formatted output MUST parse cleanly!
  parse(formatted);
  return formatted;
}

/** @deprecated Use `formatVerin` instead. */
export const formatStateScript = formatVerin;
