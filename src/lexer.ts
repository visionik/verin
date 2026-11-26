import type { Span } from "./ast.ts";

export type TokenKind =
  | "ident"
  | "int"
  | "float"
  | "duration"
  | "string"
  | "raw"
  | "raw_interp"
  | "shell"
  | "newline"
  | "eof"
  // punctuation / operators
  | "(" | ")" | "{" | "}" | "[" | "]" | "," | ":" | ";" | "."
  | "|" | "?" | "??" | "=>" | "->"
  | "=" | "+=" | "-=" | "==" | "!=" | "<" | "<=" | ">" | ">="
  | "+" | "-" | "*" | "/" | "%" | "!" | "&&" | "||";

export interface Token {
  kind: TokenKind;
  value: string;
  tag?: string; // for raw/raw_interp
  span: Span;
}

export class LexError extends Error {
  span: Span;
  constructor(message: string, span: Span) {
    super(`LexError at ${span.line}:${span.col}: ${message}`);
    this.span = span;
  }
}

export function lex(source: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  let line = 1;
  let col = 1;

  const peek = (offset = 0): string => source[i + offset] ?? "";
  const advance = (): string => {
    const ch = source[i++] ?? "";
    if (ch === "\n") {
      line++;
      col = 1;
    } else {
      col++;
    }
    return ch;
  };

  while (i < source.length) {
    const ch = peek();

    // Spaces and tabs
    if (ch === " " || ch === "\t" || ch === "\r") {
      advance();
      continue;
    }

    // Newline
    if (ch === "\n") {
      const span = { line, col };
      advance();
      tokens.push({ kind: "newline", value: "\n", span });
      continue;
    }

    // Line comment //
    if (ch === "/" && peek(1) === "/") {
      while (i < source.length && peek() !== "\n") advance();
      continue;
    }

    const span = { line, col };

    // Raw block: <<<[$][tag] ... [tag]>>>
    if (ch === "<" && peek(1) === "<" && peek(2) === "<") {
      advance(); advance(); advance();
      let interp = false;
      if (peek() === "$") {
        interp = true;
        advance();
      }
      let tag = "";
      while (i < source.length && /[A-Za-z0-9_-]/.test(peek())) {
        tag += advance();
      }
      const closeMarker = `${tag}>>>`;
      const bodyStart = i;
      const closeIdx = source.indexOf(closeMarker, bodyStart);
      if (closeIdx === -1) {
        throw new LexError(`Unterminated raw block; expected closing '${closeMarker}'`, span);
      }
      const rawBody = source.slice(bodyStart, closeIdx);
      // Advance i, line, col past closeMarker
      while (i < closeIdx + closeMarker.length) advance();

      const processed = processRawBlock(rawBody, source, closeIdx);
      tokens.push({
        kind: interp ? "raw_interp" : "raw",
        value: processed,
        tag,
        span,
      });
      continue;
    }

    // Shell command literal: $`...`
    if (ch === "$" && peek(1) === "`") {
      advance(); advance();
      let buf = "";
      let braceDepth = 0;
      while (i < source.length) {
        const c = peek();
        if (c === "`" && braceDepth === 0) {
          advance();
          break;
        }
        if (c === "$" && peek(1) === "{") {
          buf += advance();
          buf += advance();
          braceDepth++;
          continue;
        }
        if (c === "}" && braceDepth > 0) {
          braceDepth--;
          buf += advance();
          continue;
        }
        if (c === "\\" && peek(1) === "`") {
          advance();
          buf += advance();
          continue;
        }
        buf += advance();
      }
      tokens.push({ kind: "shell", value: buf, span });
      continue;
    }

    // Double-quoted string (supports ${...} interpolation, parsed later)
    if (ch === '"') {
      advance();
      let buf = "";
      let braceDepth = 0;
      let closed = false;
      while (i < source.length) {
        const c = peek();
        if (c === '"' && braceDepth === 0) {
          advance();
          closed = true;
          break;
        }
        if (c === "\\" && braceDepth === 0) {
          buf += advance();
          if (i < source.length) buf += advance();
          continue;
        }
        if (c === "$" && peek(1) === "{") {
          buf += advance();
          buf += advance();
          braceDepth++;
          continue;
        }
        if (c === "}" && braceDepth > 0) {
          braceDepth--;
          buf += advance();
          continue;
        }
        buf += advance();
      }
      if (!closed) throw new LexError("Unterminated string literal", span);
      tokens.push({ kind: "string", value: buf, span });
      continue;
    }

    // Numbers & durations (e.g., 30s, 500ms, 24h, 3.14)
    if (/[0-9]/.test(ch)) {
      let num = "";
      while (i < source.length && /[0-9]/.test(peek())) num += advance();
      if (peek() === "." && /[0-9]/.test(peek(1))) {
        num += advance();
        while (i < source.length && /[0-9]/.test(peek())) num += advance();
        tokens.push({ kind: "float", value: num, span });
        continue;
      }
      // Check duration suffix: ms | s | m | h | d
      if (peek() === "m" && peek(1) === "s" && !/[A-Za-z0-9_]/.test(peek(2))) {
        num += advance() + advance();
        tokens.push({ kind: "duration", value: num, span });
        continue;
      }
      if ("smhd".includes(peek()) && !/[A-Za-z0-9_]/.test(peek(1))) {
        num += advance();
        tokens.push({ kind: "duration", value: num, span });
        continue;
      }
      tokens.push({ kind: "int", value: num, span });
      continue;
    }

    // Identifiers / keywords
    if (/[A-Za-z_]/.test(ch)) {
      let id = "";
      while (i < source.length && /[A-Za-z0-9_]/.test(peek())) id += advance();
      tokens.push({ kind: "ident", value: id, span });
      continue;
    }

    // Two-character operators
    const two = ch + peek(1);
    if (
      two === "->" || two === "=>" || two === "==" || two === "!=" ||
      two === "<=" || two === ">=" || two === "&&" || two === "||" ||
      two === "??" || two === "+=" || two === "-="
    ) {
      advance(); advance();
      tokens.push({ kind: two as TokenKind, value: two, span });
      continue;
    }

    // Single-character punctuation/operators
    if ("(){}[].,:;|?=+-*/%!<>".includes(ch)) {
      advance();
      tokens.push({ kind: ch as TokenKind, value: ch, span });
      continue;
    }

    throw new LexError(`Unexpected character '${ch}'`, span);
  }

  tokens.push({ kind: "eof", value: "", span: { line, col } });
  return tokens;
}

function processRawBlock(rawBody: string, fullSource: string, closeIdx: number): string {
  // Multi-line mode: newline immediately follows opening <<<tag
  if (rawBody.startsWith("\n") || rawBody.startsWith("\r\n")) {
    let body = rawBody.startsWith("\r\n") ? rawBody.slice(2) : rawBody.slice(1);
    // Find indentation of closing tag>>> line
    let lineStart = closeIdx;
    while (lineStart > 0 && fullSource[lineStart - 1] !== "\n") lineStart--;
    const closingIndent = fullSource.slice(lineStart, closeIdx);
    const indentLen = /^[ \t]*$/.test(closingIndent) ? closingIndent.length : 0;

    // Strip the trailing indentation + single newline directly before closing tag
    if (indentLen > 0 && body.endsWith(closingIndent)) {
      body = body.slice(0, body.length - indentLen);
    }
    if (body.endsWith("\r\n")) body = body.slice(0, -2);
    else if (body.endsWith("\n")) body = body.slice(0, -1);

    // Common minimum indentation across all non-empty lines (Ruby <<~EOF / textwrap.dedent)
    const lines = body.split("\n");
    let minIndent = Infinity;
    for (const ln of lines) {
      if (ln.trim().length === 0) continue;
      let count = 0;
      while (count < ln.length && (ln[count] === " " || ln[count] === "\t")) count++;
      if (count < minIndent) minIndent = count;
    }
    const stripLen = Number.isFinite(minIndent) ? minIndent : indentLen;
    if (stripLen === 0) return body;
    return lines
      .map((ln) => (ln.trim().length === 0 ? "" : ln.slice(stripLen)))
      .join("\n");
  }

  // Inline mode: strip at most one leading and one trailing space
  let body = rawBody;
  if (body.startsWith(" ")) body = body.slice(1);
  if (body.endsWith(" ")) body = body.slice(0, -1);
  return body;
}

export function parseDurationMs(raw: string): number {
  if (raw.endsWith("ms")) return Number(raw.slice(0, -2));
  const unit = raw[raw.length - 1];
  const n = Number(raw.slice(0, -1));
  switch (unit) {
    case "s": return n * 1000;
    case "m": return n * 60_000;
    case "h": return n * 3_600_000;
    case "d": return n * 86_400_000;
    default: throw new Error(`Invalid duration: ${raw}`);
  }
}
