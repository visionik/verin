import type { Span } from "./ast.ts";

export type TokenKind =
  | "ident"
  | "int"
  | "float"
  | "duration"
  | "size"
  | "string"
  | "bytes"
  | "raw"
  | "raw_interp"
  | "shell"
  | "wat_block"
  | "doc_comment"
  | "newline"
  | "eof"
  // punctuation / operators
  | "(" | ")" | "{" | "}" | "[" | "]" | "," | ":" | ";" | "." | ".." | "..=" | "..."
  | "|" | "?" | "?." | "??" | "=>" | "->" | ">>" | "~>" | "<->"
  | "=" | "+=" | "-=" | "==" | "!=" | "<" | "<=" | ">" | ">="
  | "+" | "-" | "*" | "/" | "%" | "!" | "&&" | "||";

export interface Token {
  kind: TokenKind;
  value: string;
  tag?: string;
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
  const makeSpan = (sLine: number, sCol: number, sOff: number): Span => ({
    line: sLine,
    col: sCol,
    endLine: line,
    endCol: col,
    offset: sOff,
    endOffset: i,
  });

  while (i < source.length) {
    const ch = peek();

    if (ch === " " || ch === "\t" || ch === "\r") {
      advance();
      continue;
    }

    if (ch === "\n") {
      const sLine = line, sCol = col, sOff = i;
      advance();
      tokens.push({ kind: "newline", value: "\n", span: makeSpan(sLine, sCol, sOff) });
      continue;
    }

    if (ch === "/" && peek(1) === "/") {
      // Doc comment: /// ...
      if (peek(2) === "/") {
        const sLine = line, sCol = col, sOff = i;
        advance(); advance(); advance();
        if (peek() === " ") advance();
        let text = "";
        while (i < source.length && peek() !== "\n") text += advance();
        tokens.push({ kind: "doc_comment", value: text, span: makeSpan(sLine, sCol, sOff) });
        continue;
      }
      while (i < source.length && peek() !== "\n") advance();
      continue;
    }

    const sLine = line, sCol = col, sOff = i;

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
        throw new LexError(`Unterminated raw block; expected closing '${closeMarker}'`, { line: sLine, col: sCol });
      }
      const rawBody = source.slice(bodyStart, closeIdx);
      while (i < closeIdx + closeMarker.length) advance();

      const processed = processRawBlock(rawBody, source, closeIdx);
      tokens.push({
        kind: interp ? "raw_interp" : "raw",
        value: processed,
        tag,
        span: makeSpan(sLine, sCol, sOff),
      });
      continue;
    }

    // Three-character operators: <-> and ..=
    if (ch === "<" && peek(1) === "-" && peek(2) === ">") {
      advance(); advance(); advance();
      tokens.push({ kind: "<->", value: "<->", span: makeSpan(sLine, sCol, sOff) });
      continue;
    }
    if (ch === "." && peek(1) === "." && peek(2) === "=") {
      advance(); advance(); advance();
      tokens.push({ kind: "..=", value: "..=", span: makeSpan(sLine, sCol, sOff) });
      continue;
    }
    if (ch === "." && peek(1) === "." && peek(2) === ".") {
      advance(); advance(); advance();
      tokens.push({ kind: "...", value: "...", span: makeSpan(sLine, sCol, sOff) });
      continue;
    }

    // Single ASCII byte literal: b'a', b'\n', b'\r', b'\t', b'\0', b'\'', b'\\', b'\xNN'
    if (ch === "b" && peek(1) === "'") {
      advance(); advance();
      let code: number;
      if (peek() === "\\") {
        advance();
        const esc = advance();
        if (esc === "n") code = 10;
        else if (esc === "r") code = 13;
        else if (esc === "t") code = 9;
        else if (esc === "0") code = 0;
        else if (esc === "'" || esc === "\\" || esc === '"') code = esc.charCodeAt(0);
        else if (esc === "x") {
          const hex = advance() + advance();
          if (!/^[0-9A-Fa-f]{2}$/.test(hex)) {
            throw new LexError(`Invalid hex byte escape '\\x${hex}'`, { line: sLine, col: sCol });
          }
          code = parseInt(hex, 16);
        } else {
          throw new LexError(`Unknown byte literal escape '\\${esc}'`, { line: sLine, col: sCol });
        }
      } else {
        const c = advance();
        code = c.charCodeAt(0);
        if (code > 127) {
          throw new LexError(`ASCII byte literal must be 0..127, got '${c}'`, { line: sLine, col: sCol });
        }
      }
      if (peek() !== "'") {
        throw new LexError("Unterminated ASCII byte literal; expected closing `'`", { line: sLine, col: sCol });
      }
      advance();
      tokens.push({ kind: "int", value: String(code), span: makeSpan(sLine, sCol, sOff) });
      continue;
    }

    // Byte literal: b"..."
    if (ch === "b" && peek(1) === '"') {
      advance(); advance();
      let buf = "";
      let closed = false;
      while (i < source.length) {
        const c = peek();
        if (c === '"') {
          advance();
          closed = true;
          break;
        }
        if (c === "\\" && i + 1 < source.length) {
          advance();
          const esc = advance();
          buf += esc === "n" ? "\n" : esc === "r" ? "\r" : esc === "t" ? "\t" : esc;
          continue;
        }
        buf += advance();
      }
      if (!closed) throw new LexError("Unterminated byte literal", { line: sLine, col: sCol });
      tokens.push({ kind: "bytes", value: buf, span: makeSpan(sLine, sCol, sOff) });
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
      tokens.push({ kind: "shell", value: buf, span: makeSpan(sLine, sCol, sOff) });
      continue;
    }

    // Double-quoted string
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
      if (!closed) throw new LexError("Unterminated string literal", { line: sLine, col: sCol });
      tokens.push({ kind: "string", value: buf, span: makeSpan(sLine, sCol, sOff) });
      continue;
    }

    // Numbers (decimal, 0x hex, 0b binary, _ separators), durations (30s, 500ms), and byte sizes (16kb, 1mb)
    if (/[0-9]/.test(ch)) {
      if (ch === "0" && (peek(1) === "x" || peek(1) === "X")) {
        advance(); advance();
        let hex = "";
        while (i < source.length && /[0-9A-Fa-f_]/.test(peek())) {
          const c = advance();
          if (c !== "_") hex += c;
        }
        if (hex.length === 0) throw new LexError("Invalid hex literal '0x'", { line: sLine, col: sCol });
        tokens.push({ kind: "int", value: String(parseInt(hex, 16)), span: makeSpan(sLine, sCol, sOff) });
        continue;
      }
      if (ch === "0" && (peek(1) === "b" || peek(1) === "B")) {
        advance(); advance();
        let bin = "";
        while (i < source.length && /[01_]/.test(peek())) {
          const c = advance();
          if (c !== "_") bin += c;
        }
        if (bin.length === 0) throw new LexError("Invalid binary literal '0b'", { line: sLine, col: sCol });
        tokens.push({ kind: "int", value: String(parseInt(bin, 2)), span: makeSpan(sLine, sCol, sOff) });
        continue;
      }
      let num = "";
      while (i < source.length && /[0-9_]/.test(peek())) {
        const c = advance();
        if (c !== "_") num += c;
      }
      if (peek() === "." && /[0-9]/.test(peek(1))) {
        num += advance();
        while (i < source.length && /[0-9_]/.test(peek())) {
          const c = advance();
          if (c !== "_") num += c;
        }
        tokens.push({ kind: "float", value: num, span: makeSpan(sLine, sCol, sOff) });
        continue;
      }
      const nextTwo = (peek() + peek(1)).toLowerCase();
      if ((nextTwo === "kb" || nextTwo === "mb") && !/[A-Za-z0-9_]/.test(peek(2))) {
        num += advance() + advance();
        tokens.push({ kind: "size", value: num, span: makeSpan(sLine, sCol, sOff) });
        continue;
      }
      if (peek() === "m" && peek(1) === "s" && !/[A-Za-z0-9_]/.test(peek(2))) {
        num += advance() + advance();
        tokens.push({ kind: "duration", value: num, span: makeSpan(sLine, sCol, sOff) });
        continue;
      }
      if (peek().length === 1 && "smhd".includes(peek()) && !/[A-Za-z0-9_]/.test(peek(1))) {
        num += advance();
        tokens.push({ kind: "duration", value: num, span: makeSpan(sLine, sCol, sOff) });
        continue;
      }
      tokens.push({ kind: "int", value: num, span: makeSpan(sLine, sCol, sOff) });
      continue;
    }

    // Identifiers / keywords (and inline `wasm { ... }` WAT blocks!)
    if (/[A-Za-z_]/.test(ch)) {
      let id = "";
      while (i < source.length && /[A-Za-z0-9_]/.test(peek())) id += advance();
      if (id === "wasm") {
        let la = 0;
        while (peek(la) === " " || peek(la) === "\t") la++;
        const prevNonNl = (() => {
          for (let k = tokens.length - 1; k >= 0; k--) {
            if (tokens[k].kind !== "newline") return tokens[k];
          }
          return undefined;
        })();
        const blockedPrev = prevNonNl?.kind === "ident" && ["if", "when", "else", "while", "for", "match", "state", "on", "struct", "enum", "fn", "view", "var", "input"].includes(prevNonNl.value);
        if (peek(la) === "{" && !blockedPrev) {
          for (let s = 0; s < la; s++) advance();
          advance(); // '{'
          const bodyStart = i;
          let depth = 1;
          while (i < source.length && depth > 0) {
            const c = peek();
            if ((c === ";" && peek(1) === ";") || (c === "/" && peek(1) === "/")) {
              while (i < source.length && peek() !== "\n") advance();
              continue;
            }
            if (c === "(" && peek(1) === ";") {
              advance(); advance();
              let cDepth = 1;
              while (i < source.length && cDepth > 0) {
                if (peek() === "(" && peek(1) === ";") { cDepth++; advance(); advance(); }
                else if (peek() === ";" && peek(1) === ")") { cDepth--; advance(); advance(); }
                else advance();
              }
              continue;
            }
            if (c === "{") { depth++; advance(); continue; }
            if (c === "}") {
              depth--;
              if (depth === 0) break;
              advance();
              continue;
            }
            advance();
          }
          if (depth !== 0) throw new LexError("Unterminated inline 'wasm { ... }' block", { line: sLine, col: sCol });
          const rawWat = source.slice(bodyStart, i);
          advance(); // closing '}'
          tokens.push({ kind: "wat_block", value: rawWat, span: makeSpan(sLine, sCol, sOff) });
          continue;
        }
      }
      tokens.push({ kind: "ident", value: id, span: makeSpan(sLine, sCol, sOff) });
      continue;
    }

    // Two-character operators
    const two = ch + peek(1);
    if (
      two === "->" || two === "=>" || two === "==" || two === "!=" ||
      two === "<=" || two === ">=" || two === "&&" || two === "||" ||
      two === "??" || two === "?." || two === "+=" || two === "-=" || two === ">>" || two === "~>" ||
      two === ".."
    ) {
      advance(); advance();
      tokens.push({ kind: two as TokenKind, value: two, span: makeSpan(sLine, sCol, sOff) });
      continue;
    }

    if ("(){}[].,:;|?=+-*/%!<>".includes(ch)) {
      advance();
      tokens.push({ kind: ch as TokenKind, value: ch, span: makeSpan(sLine, sCol, sOff) });
      continue;
    }

    if (ch === "&") {
      throw new LexError(
        `Unexpected character '&' (hint: use math.band(a, b) for bitwise AND, or && for logical AND)`,
        { line: sLine, col: sCol },
      );
    }
    if (ch === "^") {
      throw new LexError(
        `Unexpected character '^' (hint: use math.bxor(a, b) for bitwise XOR)`,
        { line: sLine, col: sCol },
      );
    }
    if (ch === "#") {
      throw new LexError(
        `Unexpected character '#' (hint: Verin uses '//' for line comments, not '#')`,
        { line: sLine, col: sCol },
      );
    }
    throw new LexError(`Unexpected character '${ch}'`, { line: sLine, col: sCol });
  }

  tokens.push({ kind: "eof", value: "", span: makeSpan(line, col, i) });
  return tokens;
}

function processRawBlock(rawBody: string, fullSource: string, closeIdx: number): string {
  if (rawBody.startsWith("\n") || rawBody.startsWith("\r\n")) {
    let body = rawBody.startsWith("\r\n") ? rawBody.slice(2) : rawBody.slice(1);
    let lineStart = closeIdx;
    while (lineStart > 0 && fullSource[lineStart - 1] !== "\n") lineStart--;
    const closingIndent = fullSource.slice(lineStart, closeIdx);
    const indentLen = /^[ \t]*$/.test(closingIndent) ? closingIndent.length : 0;

    if (indentLen > 0 && body.endsWith(closingIndent)) {
      body = body.slice(0, body.length - indentLen);
    }
    if (body.endsWith("\r\n")) body = body.slice(0, -2);
    else if (body.endsWith("\n")) body = body.slice(0, -1);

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

export function parseSizeBytes(raw: string): number {
  const lower = raw.toLowerCase();
  if (lower.endsWith("kb")) return Number(lower.slice(0, -2)) * 1024;
  if (lower.endsWith("mb")) return Number(lower.slice(0, -2)) * 1024 * 1024;
  return Number(raw);
}
