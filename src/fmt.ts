import { parse } from "./parser.ts";

/**
 * Canonical zero-dependency formatter for Verin (`verin fmt`).
 * - Normalizes indentation to 2 spaces based on `{}`/`()`/`[]` nesting + pipe continuations.
 * - Preserves `<<<tag ... tag>>>` / `<<<$tag ... tag>>>` raw blocks and comments verbatim.
 * - Idempotent (`format(format(s)) === format(s)`) and parse-verified before returning.
 */
export function formatVerin(source: string): string {
  // Verify input parses cleanly first so we never silently mangle broken syntax
  parse(source);

  const lines = source.replace(/\r\n/g, "\n").split("\n");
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
