import type { Span } from "./ast.ts";

export type TokenKind =
  | "ident"
  | "int"
  | "float"
  | "duration"
  | "size"
  | "string"
  | "bytes"
  | "cstr"
  | "raw"
  | "raw_interp"
  | "shell"
  | "wat_block"
  | "doc_comment"
  | "newline"
  | "eof"
  // punctuation / operators
  | "(" | ")" | "{" | "}" | "[" | "]" | "," | ":" | ";" | "." | ".." | "..=" | "..."
  | "|" | "|>" | "?" | "?." | "??" | "=>" | "==>" | "->" | "<<" | ">>" | ">>>" | "~>" | "<->"
  | "=" | "+=" | "-=" | "==" | "!=" | "<" | "<=" | ">" | ">="
  | "+" | "-" | "*" | "/" | "%" | "+%" | "-%" | "*%" | "!" | "~" | "&" | "^" | "&&" | "||";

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

// ASCII character-class lookup table (eliminates per-char regex & 1-char string allocations)
const CLS_DIGIT = 1;
const CLS_IDENT_START = 2;
const CLS_IDENT_CONT = 4;
const CLS_HEX = 8;
const CLS_TAG = 16;
const CLS_SINGLE_PUNCT = 32;

const CHAR_CLS = new Uint8Array(128);
for (let c = 48; c <= 57; c++) CHAR_CLS[c] |= CLS_DIGIT | CLS_IDENT_CONT | CLS_HEX | CLS_TAG;
for (let c = 65; c <= 90; c++) CHAR_CLS[c] |= CLS_IDENT_START | CLS_IDENT_CONT | CLS_TAG;
for (let c = 97; c <= 122; c++) CHAR_CLS[c] |= CLS_IDENT_START | CLS_IDENT_CONT | CLS_TAG;
for (let c = 65; c <= 70; c++) CHAR_CLS[c] |= CLS_HEX;
for (let c = 97; c <= 102; c++) CHAR_CLS[c] |= CLS_HEX;
CHAR_CLS[95] |= CLS_IDENT_START | CLS_IDENT_CONT | CLS_TAG; // '_'
CHAR_CLS[45] |= CLS_TAG; // '-'
for (const p of "(){}[].,:;|?=+-*/%!<>^&") CHAR_CLS[p.charCodeAt(0)] |= CLS_SINGLE_PUNCT;

const SINGLE_PUNCT_STR = new Array<TokenKind | undefined>(128);
for (const p of "(){}[].,:;|?=+-*/%!<>^&") SINGLE_PUNCT_STR[p.charCodeAt(0)] = p as TokenKind;

const WASM_BLOCKED_PREV = new Set([
  "if", "when", "else", "while", "for", "match", "state", "on",
  "struct", "enum", "bitset", "fn", "view", "var", "input",
]);

export function lex(source: string): Token[] {
  const tokens: Token[] = [];
  const len = source.length;
  let i = 0;
  let line = 1;
  let col = 1;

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

  while (i < len) {
    let cc = source.charCodeAt(i);

    // Fast whitespace run skip (space=32, tab=9, cr=13)
    if (cc === 32 || cc === 9 || cc === 13) {
      const start = i;
      i++;
      while (i < len) {
        const c2 = source.charCodeAt(i);
        if (c2 !== 32 && c2 !== 9 && c2 !== 13) break;
        i++;
      }
      col += i - start;
      continue;
    }

    if (cc === 10) { // '\n'
      const sLine = line, sCol = col, sOff = i;
      i++;
      line++;
      col = 1;
      tokens.push({ kind: "newline", value: "\n", span: makeSpan(sLine, sCol, sOff) });
      continue;
    }

    // Comments: uses V8 SIMD indexOf('\n', i) to skip entire comment line at native memchr speed
    if (cc === 47 && i + 1 < len && source.charCodeAt(i + 1) === 47) { // '//'
      if (i + 2 < len && source.charCodeAt(i + 2) === 47) { // '///' doc comment
        const sLine = line, sCol = col, sOff = i;
        i += 3;
        col += 3;
        if (i < len && source.charCodeAt(i) === 32) { i++; col++; }
        const textStart = i;
        const nl = source.indexOf("\n", i);
        const end = nl === -1 ? len : nl;
        col += end - i;
        i = end;
        tokens.push({ kind: "doc_comment", value: source.slice(textStart, end), span: makeSpan(sLine, sCol, sOff) });
        continue;
      }
      const nl = source.indexOf("\n", i + 2);
      if (nl === -1) {
        col += len - i;
        i = len;
      } else {
        col += nl - i;
        i = nl;
      }
      continue;
    }

    const sLine = line, sCol = col, sOff = i;

    // Fast path: Identifiers / keywords (excluding `b'` and `b"` byte literals)
    if (cc < 128 && (CHAR_CLS[cc] & CLS_IDENT_START) !== 0) {
      // Single ASCII byte literal: b'a', b'\n', ...
      if (cc === 98 && i + 1 < len && source.charCodeAt(i + 1) === 39) { // b'
        i += 2; col += 2;
        let code: number;
        if (i < len && source.charCodeAt(i) === 92) { // '\\'
          i++; col++;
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
        if (i >= len || source.charCodeAt(i) !== 39) {
          throw new LexError("Unterminated ASCII byte literal; expected closing `'`", { line: sLine, col: sCol });
        }
        i++; col++;
        tokens.push({ kind: "int", value: String(code), span: makeSpan(sLine, sCol, sOff) });
        continue;
      }

      // Byte literal: b"..."
      if (cc === 98 && i + 1 < len && source.charCodeAt(i + 1) === 34) { // b"
        i += 2; col += 2;
        let buf = "";
        let closed = false;
        while (i < len) {
          const c2 = source.charCodeAt(i);
          if (c2 === 34) { i++; col++; closed = true; break; }
          if (c2 === 92 && i + 1 < len) {
            i++; col++;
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

      // NUL-terminated static C string literal: c"..." (#49)
      if (cc === 99 && i + 1 < len && source.charCodeAt(i + 1) === 34) { // c"
        i += 2; col += 2;
        let buf = "";
        let closed = false;
        while (i < len) {
          const c2 = source.charCodeAt(i);
          if (c2 === 0) {
            throw new LexError("C string literal c\"...\" cannot contain interior NUL byte", { line: sLine, col: sCol });
          }
          if (c2 === 34) { i++; col++; closed = true; break; }
          if (c2 === 92 && i + 1 < len) {
            i++; col++;
            const esc = advance();
            if (esc === "0") {
              throw new LexError("C string literal c\"...\" cannot contain interior NUL escape '\\0'", { line: sLine, col: sCol });
            } else if (esc === "n") {
              buf += "\n";
            } else if (esc === "r") {
              buf += "\r";
            } else if (esc === "t") {
              buf += "\t";
            } else if (esc === "x") {
              const hex = advance() + advance();
              if (!/^[0-9A-Fa-f]{2}$/.test(hex)) {
                throw new LexError(`Invalid hex escape '\\x${hex}' in C string literal`, { line: sLine, col: sCol });
              }
              const code = parseInt(hex, 16);
              if (code === 0) {
                throw new LexError("C string literal c\"...\" cannot contain interior NUL escape '\\x00'", { line: sLine, col: sCol });
              }
              buf += String.fromCharCode(code);
            } else {
              buf += esc;
            }
            continue;
          }
          buf += advance();
        }
        if (!closed) throw new LexError("Unterminated C string literal", { line: sLine, col: sCol });
        tokens.push({ kind: "cstr", value: buf, span: makeSpan(sLine, sCol, sOff) });
        continue;
      }

      const idStart = i;
      i++;
      while (i < len) {
        const c2 = source.charCodeAt(i);
        if (c2 >= 128 || (CHAR_CLS[c2] & CLS_IDENT_CONT) === 0) break;
        i++;
      }
      col += i - idStart;
      const id = source.slice(idStart, i);

      if (id === "wasm") {
        let la = i;
        while (la < len && (source.charCodeAt(la) === 32 || source.charCodeAt(la) === 9)) la++;
        let prevNonNl: Token | undefined;
        for (let k = tokens.length - 1; k >= 0; k--) {
          if (tokens[k].kind !== "newline") { prevNonNl = tokens[k]; break; }
        }
        const blockedPrev = prevNonNl?.kind === "ident" && WASM_BLOCKED_PREV.has(prevNonNl.value);
        if (la < len && source.charCodeAt(la) === 123 && !blockedPrev) { // '{'
          col += (la - i) + 1;
          i = la + 1;
          const bodyStart = i;
          let depth = 1;
          while (i < len && depth > 0) {
            const c2 = source.charCodeAt(i);
            const cNext = i + 1 < len ? source.charCodeAt(i + 1) : 0;
            if ((c2 === 59 && cNext === 59) || (c2 === 47 && cNext === 47)) { // ;; or //
              const nl = source.indexOf("\n", i + 2);
              const end = nl === -1 ? len : nl;
              col += end - i;
              i = end;
              continue;
            }
            if (c2 === 40 && cNext === 59) { // '(;'
              i += 2; col += 2;
              let cDepth = 1;
              while (i < len && cDepth > 0) {
                const wc = source.charCodeAt(i);
                const wn = i + 1 < len ? source.charCodeAt(i + 1) : 0;
                if (wc === 40 && wn === 59) { cDepth++; i += 2; col += 2; }
                else if (wc === 59 && wn === 41) { cDepth--; i += 2; col += 2; }
                else advance();
              }
              continue;
            }
            if (c2 === 123) { depth++; i++; col++; continue; }
            if (c2 === 125) {
              depth--;
              if (depth === 0) break;
              i++; col++;
              continue;
            }
            advance();
          }
          if (depth !== 0) throw new LexError("Unterminated inline 'wasm { ... }' block", { line: sLine, col: sCol });
          const rawWat = source.slice(bodyStart, i);
          i++; col++; // closing '}'
          tokens.push({ kind: "wat_block", value: rawWat, span: makeSpan(sLine, sCol, sOff) });
          continue;
        }
      }
      tokens.push({ kind: "ident", value: id, span: makeSpan(sLine, sCol, sOff) });
      continue;
    }

    // Fast path: Numbers (decimal, 0x hex, 0b binary, _ separators), durations, and byte sizes
    if (cc >= 48 && cc <= 57) {
      const c1 = i + 1 < len ? source.charCodeAt(i + 1) : 0;
      if (cc === 48 && (c1 === 120 || c1 === 88)) { // 0x / 0X
        i += 2; col += 2;
        const start = i;
        let hasUs = false;
        while (i < len) {
          const c2 = source.charCodeAt(i);
          if (c2 === 95) { hasUs = true; i++; continue; }
          if (c2 >= 128 || (CHAR_CLS[c2] & CLS_HEX) === 0) break;
          i++;
        }
        col += i - start;
        const raw = source.slice(start, i);
        const hex = hasUs ? raw.replaceAll("_", "") : raw;
        if (hex.length === 0) throw new LexError("Invalid hex literal '0x'", { line: sLine, col: sCol });
        const hexVal = hex.length > 13 ? BigInt(`0x${hex}`).toString() : String(parseInt(hex, 16));
        tokens.push({ kind: "int", value: hexVal, span: makeSpan(sLine, sCol, sOff) });
        continue;
      }
      if (cc === 48 && (c1 === 98 || c1 === 66)) { // 0b / 0B
        i += 2; col += 2;
        const start = i;
        let hasUs = false;
        while (i < len) {
          const c2 = source.charCodeAt(i);
          if (c2 === 95) { hasUs = true; i++; continue; }
          if (c2 !== 48 && c2 !== 49) break;
          i++;
        }
        col += i - start;
        const raw = source.slice(start, i);
        const bin = hasUs ? raw.replaceAll("_", "") : raw;
        if (bin.length === 0) throw new LexError("Invalid binary literal '0b'", { line: sLine, col: sCol });
        const binVal = bin.length > 52 ? BigInt(`0b${bin}`).toString() : String(parseInt(bin, 2));
        tokens.push({ kind: "int", value: binVal, span: makeSpan(sLine, sCol, sOff) });
        continue;
      }
      const numStart = i;
      let hasUs = false;
      i++;
      while (i < len) {
        const c2 = source.charCodeAt(i);
        if (c2 >= 48 && c2 <= 57) { i++; continue; }
        if (c2 === 95) { hasUs = true; i++; continue; }
        break;
      }
      if (i + 1 < len && source.charCodeAt(i) === 46) {
        const dNext = source.charCodeAt(i + 1);
        if (dNext >= 48 && dNext <= 57) {
          i += 2;
          while (i < len) {
            const c2 = source.charCodeAt(i);
            if (c2 >= 48 && c2 <= 57) { i++; continue; }
            if (c2 === 95) { hasUs = true; i++; continue; }
            break;
          }
          col += i - numStart;
          const raw = source.slice(numStart, i);
          tokens.push({ kind: "float", value: hasUs ? raw.replaceAll("_", "") : raw, span: makeSpan(sLine, sCol, sOff) });
          continue;
        }
      }
      col += i - numStart;
      const rawNum = source.slice(numStart, i);
      const num = hasUs ? rawNum.replaceAll("_", "") : rawNum;
      if (i < len) {
        const s0 = source.charCodeAt(i);
        const s1 = i + 1 < len ? source.charCodeAt(i + 1) : 0;
        const s2 = i + 2 < len ? source.charCodeAt(i + 2) : 0;
        const s2IsIdent = s2 < 128 && (CHAR_CLS[s2] & CLS_IDENT_CONT) !== 0;
        if ((s0 === 107 || s0 === 75 || s0 === 109 || s0 === 77) && (s1 === 98 || s1 === 66) && !s2IsIdent) {
          const suf = source.slice(i, i + 2);
          i += 2; col += 2;
          tokens.push({ kind: "size", value: num + suf, span: makeSpan(sLine, sCol, sOff) });
          continue;
        }
        if (s0 === 109 && s1 === 115 && !s2IsIdent) { // 'ms'
          i += 2; col += 2;
          tokens.push({ kind: "duration", value: num + "ms", span: makeSpan(sLine, sCol, sOff) });
          continue;
        }
        if ((s0 === 115 || s0 === 109 || s0 === 104 || s0 === 100) && (s1 >= 128 || (CHAR_CLS[s1] & CLS_IDENT_CONT) === 0)) { // s, m, h, d
          const chS = source[i];
          i++; col++;
          tokens.push({ kind: "duration", value: num + chS, span: makeSpan(sLine, sCol, sOff) });
          continue;
        }
      }
      tokens.push({ kind: "int", value: num, span: makeSpan(sLine, sCol, sOff) });
      continue;
    }

    // Fast path: Double-quoted string (V8 SIMD indexOf fast scan for plain single-line strings!)
    if (cc === 34) { // '"'
      i++; col++;
      const strStart = i;
      const closePos = source.indexOf('"', strStart);
      if (closePos !== -1) {
        // Check if [strStart..closePos) is a plain single-line string (no '\\', '$', '\n')
        let plain = true;
        for (let k = strStart; k < closePos; k++) {
          const ck = source.charCodeAt(k);
          if (ck === 92 || ck === 36 || ck === 10) { plain = false; break; }
        }
        if (plain) {
          col += (closePos - strStart) + 1;
          i = closePos + 1;
          tokens.push({ kind: "string", value: source.slice(strStart, closePos), span: makeSpan(sLine, sCol, sOff) });
          continue;
        }
      }
      // General path with escapes / ${...} / multiline
      let buf = "";
      let braceDepth = 0;
      let closed = false;
      while (i < len) {
        const c2 = source.charCodeAt(i);
        if (c2 === 34 && braceDepth === 0) {
          i++; col++;
          closed = true;
          break;
        }
        if (c2 === 92 && braceDepth === 0) {
          buf += advance();
          if (i < len) buf += advance();
          continue;
        }
        if (c2 === 36 && i + 1 < len && source.charCodeAt(i + 1) === 123) { // '${'
          buf += "${";
          i += 2; col += 2;
          braceDepth++;
          continue;
        }
        if (c2 === 125 && braceDepth > 0) { // '}'
          braceDepth--;
          buf += "}";
          i++; col++;
          continue;
        }
        buf += advance();
      }
      if (!closed) throw new LexError("Unterminated string literal", { line: sLine, col: sCol });
      tokens.push({ kind: "string", value: buf, span: makeSpan(sLine, sCol, sOff) });
      continue;
    }

    // Raw block: <<<[$][tag] ... [tag]>>>
    if (cc === 60 && i + 2 < len && source.charCodeAt(i + 1) === 60 && source.charCodeAt(i + 2) === 60) {
      i += 3; col += 3;
      let interp = false;
      if (i < len && source.charCodeAt(i) === 36) { interp = true; i++; col++; }
      const tagStart = i;
      while (i < len) {
        const c2 = source.charCodeAt(i);
        if (c2 >= 128 || (CHAR_CLS[c2] & CLS_TAG) === 0) break;
        i++;
      }
      col += i - tagStart;
      const tag = source.slice(tagStart, i);
      const closeMarker = `${tag}>>>`;
      const bodyStart = i;
      const closeIdx = source.indexOf(closeMarker, bodyStart);
      if (closeIdx === -1) {
        throw new LexError(`Unterminated raw block; expected closing '${closeMarker}'`, { line: sLine, col: sCol });
      }
      const rawBody = source.slice(bodyStart, closeIdx);
      const endPos = closeIdx + closeMarker.length;
      while (i < endPos) advance();
      const processed = processRawBlock(rawBody, source, closeIdx);
      tokens.push({
        kind: interp ? "raw_interp" : "raw",
        value: processed,
        tag,
        span: makeSpan(sLine, sCol, sOff),
      });
      continue;
    }

    // Shell command literal: $`...`
    if (cc === 36 && i + 1 < len && source.charCodeAt(i + 1) === 96) {
      i += 2; col += 2;
      let buf = "";
      let braceDepth = 0;
      while (i < len) {
        const c2 = source.charCodeAt(i);
        if (c2 === 96 && braceDepth === 0) { i++; col++; break; }
        if (c2 === 36 && i + 1 < len && source.charCodeAt(i + 1) === 123) {
          buf += "${"; i += 2; col += 2; braceDepth++; continue;
        }
        if (c2 === 125 && braceDepth > 0) {
          braceDepth--; buf += "}"; i++; col++; continue;
        }
        if (c2 === 92 && i + 1 < len && source.charCodeAt(i + 1) === 96) {
          i++; col++; buf += advance(); continue;
        }
        buf += advance();
      }
      tokens.push({ kind: "shell", value: buf, span: makeSpan(sLine, sCol, sOff) });
      continue;
    }

    // Multi-char & single-char operators / punctuation via charCode switch (zero alloc!)
    const c1 = i + 1 < len ? source.charCodeAt(i + 1) : 0;
    if (cc === 60) { // '<'
      if (c1 === 45 && i + 2 < len && source.charCodeAt(i + 2) === 62) { // '<->'
        i += 3; col += 3;
        tokens.push({ kind: "<->", value: "<->", span: makeSpan(sLine, sCol, sOff) });
        continue;
      }
      if (c1 === 61) { i += 2; col += 2; tokens.push({ kind: "<=", value: "<=", span: makeSpan(sLine, sCol, sOff) }); continue; }
      if (c1 === 60) { i += 2; col += 2; tokens.push({ kind: "<<", value: "<<", span: makeSpan(sLine, sCol, sOff) }); continue; }
      i++; col++; tokens.push({ kind: "<", value: "<", span: makeSpan(sLine, sCol, sOff) }); continue;
    }
    if (cc === 46) { // '.'
      if (c1 === 46) {
        const c2 = i + 2 < len ? source.charCodeAt(i + 2) : 0;
        if (c2 === 61) { i += 3; col += 3; tokens.push({ kind: "..=", value: "..=", span: makeSpan(sLine, sCol, sOff) }); continue; }
        if (c2 === 46) { i += 3; col += 3; tokens.push({ kind: "...", value: "...", span: makeSpan(sLine, sCol, sOff) }); continue; }
        i += 2; col += 2; tokens.push({ kind: "..", value: "..", span: makeSpan(sLine, sCol, sOff) }); continue;
      }
      i++; col++; tokens.push({ kind: ".", value: ".", span: makeSpan(sLine, sCol, sOff) }); continue;
    }
    if (cc === 61) { // '='
      if (c1 === 61) {
        if (i + 2 < len && source.charCodeAt(i + 2) === 62) { // '==>'
          i += 3; col += 3;
          tokens.push({ kind: "==>", value: "==>", span: makeSpan(sLine, sCol, sOff) });
          continue;
        }
        i += 2; col += 2; tokens.push({ kind: "==", value: "==", span: makeSpan(sLine, sCol, sOff) }); continue;
      }
      if (c1 === 62) { i += 2; col += 2; tokens.push({ kind: "=>", value: "=>", span: makeSpan(sLine, sCol, sOff) }); continue; }
      i++; col++; tokens.push({ kind: "=", value: "=", span: makeSpan(sLine, sCol, sOff) }); continue;
    }
    if (cc === 45) { // '-'
      if (c1 === 62) { i += 2; col += 2; tokens.push({ kind: "->", value: "->", span: makeSpan(sLine, sCol, sOff) }); continue; }
      if (c1 === 61) { i += 2; col += 2; tokens.push({ kind: "-=", value: "-=", span: makeSpan(sLine, sCol, sOff) }); continue; }
      if (c1 === 37) { i += 2; col += 2; tokens.push({ kind: "-%", value: "-%", span: makeSpan(sLine, sCol, sOff) }); continue; }
      i++; col++; tokens.push({ kind: "-", value: "-", span: makeSpan(sLine, sCol, sOff) }); continue;
    }
    if (cc === 43) { // '+'
      if (c1 === 61) { i += 2; col += 2; tokens.push({ kind: "+=", value: "+=", span: makeSpan(sLine, sCol, sOff) }); continue; }
      if (c1 === 37) { i += 2; col += 2; tokens.push({ kind: "+%", value: "+%", span: makeSpan(sLine, sCol, sOff) }); continue; }
      i++; col++; tokens.push({ kind: "+", value: "+", span: makeSpan(sLine, sCol, sOff) }); continue;
    }
    if (cc === 42) { // '*'
      if (c1 === 37) { i += 2; col += 2; tokens.push({ kind: "*%", value: "*%", span: makeSpan(sLine, sCol, sOff) }); continue; }
      i++; col++; tokens.push({ kind: "*", value: "*", span: makeSpan(sLine, sCol, sOff) }); continue;
    }
    if (cc === 33) { // '!'
      if (c1 === 61) { i += 2; col += 2; tokens.push({ kind: "!=", value: "!=", span: makeSpan(sLine, sCol, sOff) }); continue; }
      i++; col++; tokens.push({ kind: "!", value: "!", span: makeSpan(sLine, sCol, sOff) }); continue;
    }
    if (cc === 62) { // '>'
      if (c1 === 61) { i += 2; col += 2; tokens.push({ kind: ">=", value: ">=", span: makeSpan(sLine, sCol, sOff) }); continue; }
      if (c1 === 62) {
        if (i + 2 < len && source.charCodeAt(i + 2) === 62) { // '>>>'
          i += 3; col += 3;
          tokens.push({ kind: ">>>", value: ">>>", span: makeSpan(sLine, sCol, sOff) });
          continue;
        }
        i += 2; col += 2; tokens.push({ kind: ">>", value: ">>", span: makeSpan(sLine, sCol, sOff) }); continue;
      }
      i++; col++; tokens.push({ kind: ">", value: ">", span: makeSpan(sLine, sCol, sOff) }); continue;
    }
    if (cc === 38) { // '&'
      if (c1 === 38) { i += 2; col += 2; tokens.push({ kind: "&&", value: "&&", span: makeSpan(sLine, sCol, sOff) }); continue; }
      i++; col++; tokens.push({ kind: "&", value: "&", span: makeSpan(sLine, sCol, sOff) }); continue;
    }
    if (cc === 124) { // '|'
      if (c1 === 124) { i += 2; col += 2; tokens.push({ kind: "||", value: "||", span: makeSpan(sLine, sCol, sOff) }); continue; }
      if (c1 === 62) { i += 2; col += 2; tokens.push({ kind: "|>", value: "|>", span: makeSpan(sLine, sCol, sOff) }); continue; }
      i++; col++; tokens.push({ kind: "|", value: "|", span: makeSpan(sLine, sCol, sOff) }); continue;
    }
    if (cc === 63) { // '?'
      if (c1 === 63) { i += 2; col += 2; tokens.push({ kind: "??", value: "??", span: makeSpan(sLine, sCol, sOff) }); continue; }
      if (c1 === 46) { i += 2; col += 2; tokens.push({ kind: "?.", value: "?.", span: makeSpan(sLine, sCol, sOff) }); continue; }
      i++; col++; tokens.push({ kind: "?", value: "?", span: makeSpan(sLine, sCol, sOff) }); continue;
    }
    if (cc === 126) { // '~' or '~>'
      if (c1 === 62) { i += 2; col += 2; tokens.push({ kind: "~>", value: "~>", span: makeSpan(sLine, sCol, sOff) }); continue; }
      i++; col++; tokens.push({ kind: "~", value: "~", span: makeSpan(sLine, sCol, sOff) }); continue;
    }

    if (cc < 128 && (CHAR_CLS[cc] & CLS_SINGLE_PUNCT) !== 0) {
      const s = SINGLE_PUNCT_STR[cc]!;
      i++; col++;
      tokens.push({ kind: s, value: s, span: makeSpan(sLine, sCol, sOff) });
      continue;
    }

    if (cc === 35) { // '#'
      throw new LexError(
        `Unexpected character '#' (hint: Verin uses '//' for line comments, not '#')`,
        { line: sLine, col: sCol },
      );
    }
    throw new LexError(`Unexpected character '${source[i]}'`, { line: sLine, col: sCol });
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
