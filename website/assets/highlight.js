// Fast, zero-dependency, single-pass lexical syntax highlighter for Verin (.verin)
// Mirrors src/lexer.ts token rules without ever throwing on partial/in-progress edits.
// Shared between website/build.ts (build-time static highlighting) and browser Playground (live highlighting).

const STATE_KEYWORDS = new Set([
  "state", "initial", "final", "on", "entry", "exit", "after", "every",
  "invariant", "ensure", "ensures", "eventually", "always", "history", "deepHistory",
  "internal", "raise", "when", "postpone", "priority", "place",
  "machine", "protocol", "contract", "trait", "flow", "supervise", "parallel", "race",
  "feeds", "informs", "gates", "cancels", "triggers", "compensates", "exchanges", "supervises",
  "transact", "unwind", "commit", "rollback", "defer", "migrate", "test", "assert", "simulate", "mock",
  "view", "policy", "under", "emit", "accept", "inState", "start",
  "run", "ask", "inform", "step", "bench",
]);

const CORE_KEYWORDS = new Set([
  "use", "const", "var", "transient", "input", "pure", "host", "kernel", "shared", "comptime",
  "fn", "return", "while", "if", "else", "match", "for", "in", "forall", "exists", "repeat", "until", "retry",
  "break", "continue", "try", "enum", "struct", "object", "unit", "interface", "impl", "bitset", "frame", "grammar",
  "readonly", "private", "self", "super", "with", "tile", "gpu", "linalg",
  "wasm", "unsafe", "export", "from", "as", "sealed", "flags",
  "true", "false", "null", "soa", "aos", "target", "budget", "caps",
  "where", "map", "select", "sort", "take", "group", "sum",
]);

const TYPE_KEYWORDS = new Set([
  "int", "i32", "i64", "u8", "u16", "u32", "u64", "f32", "f64", "float",
  "bool", "str", "bytes", "list", "record", "void", "any",
  "u16be", "u16le", "u24be", "u24le", "u32be", "u32le", "u64be", "u64le",
  "i16be", "i16le", "i32be", "i32le", "i64be", "i64le", "v128",
  "f32x4", "f32x8", "f64x2", "f64x4", "i32x4", "i32x8", "u32x4", "u32x8",
  "u8x16", "u8x32", "u64x2", "u64x4", "boolx4", "boolx8", "boolx16",
  "Cursor", "Map", "LruMap", "BitSet",
]);

export function escHtml(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  }[c]));
}

function span(cls, text) {
  return `<span class="${cls}">${escHtml(text)}</span>`;
}

/**
 * Single-pass O(n) Verin lexer-based syntax highlighter.
 * Preserves exact whitespace/characters (safe for overlaid <textarea> editors).
 */
export function highlightVerin(src) {
  const s = String(src ?? "");
  const n = s.length;
  let i = 0;
  let out = "";

  while (i < n) {
    const ch = s[i];
    const ch1 = s[i + 1] || "";
    const ch2 = s[i + 2] || "";

    // Whitespace — emit raw
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      let j = i + 1;
      while (j < n && (s[j] === " " || s[j] === "\t" || s[j] === "\r" || s[j] === "\n")) j++;
      out += s.slice(i, j);
      i = j;
      continue;
    }

    // Comments: /// doc comment and // line comment
    if (ch === "/" && ch1 === "/") {
      const isDoc = ch2 === "/";
      let j = i + 2;
      while (j < n && s[j] !== "\n") j++;
      out += span(isDoc ? "tok-doc" : "tok-cmt", s.slice(i, j));
      i = j;
      continue;
    }

    // Raw block: <<<[$][tag] ... [tag]>>>
    if (ch === "<" && ch1 === "<" && ch2 === "<") {
      let j = i + 3;
      if (s[j] === "$") j++;
      const tagStart = j;
      while (j < n && /[A-Za-z0-9_-]/.test(s[j])) j++;
      const tag = s.slice(tagStart, j);
      const closeMarker = tag + ">>>";
      const closeIdx = s.indexOf(closeMarker, j);
      if (closeIdx !== -1) {
        const end = closeIdx + closeMarker.length;
        out += span("tok-op", s.slice(i, j));
        out += span("tok-str", s.slice(j, closeIdx));
        out += span("tok-op", closeMarker);
        i = end;
        continue;
      } else {
        out += span("tok-str", s.slice(i));
        break;
      }
    }

    // ASCII byte literal: b'a', b'\x0a'
    if (ch === "b" && ch1 === "'") {
      let j = i + 2;
      if (j < n && s[j] === "\\") {
        j += s[j + 1] === "x" ? 4 : 2;
      } else if (j < n) {
        j++;
      }
      if (j < n && s[j] === "'") j++;
      out += span("tok-num", s.slice(i, j));
      i = j;
      continue;
    }

    // Byte string literal: b"..."
    if (ch === "b" && ch1 === '"') {
      let j = i + 2;
      while (j < n && s[j] !== '"') {
        if (s[j] === "\\" && j + 1 < n) j += 2;
        else j++;
      }
      if (j < n && s[j] === '"') j++;
      out += span("tok-str", s.slice(i, j));
      i = j;
      continue;
    }

    // Shell literal: $`...`
    if (ch === "$" && ch1 === "`") {
      let j = i + 2;
      let depth = 0;
      while (j < n) {
        if (s[j] === "\\" && j + 1 < n) { j += 2; continue; }
        if (s[j] === "$" && s[j + 1] === "{") { depth++; j += 2; continue; }
        if (s[j] === "}" && depth > 0) { depth--; j++; continue; }
        if (s[j] === "`" && depth === 0) { j++; break; }
        j++;
      }
      out += span("tok-str", s.slice(i, j));
      i = j;
      continue;
    }

    // Double-quoted string (with ${...} interpolation awareness)
    if (ch === '"') {
      let j = i + 1;
      let depth = 0;
      while (j < n) {
        if (s[j] === "\\" && depth === 0 && j + 1 < n) { j += 2; continue; }
        if (s[j] === "$" && s[j + 1] === "{") { depth++; j += 2; continue; }
        if (s[j] === "}" && depth > 0) { depth--; j++; continue; }
        if (s[j] === '"' && depth === 0) { j++; break; }
        j++;
      }
      out += span("tok-str", s.slice(i, j));
      i = j;
      continue;
    }

    // Numbers: hex 0x.., binary 0b.., floats, ints with _, durations (24h, 500ms), sizes (16KB)
    if (ch >= "0" && ch <= "9") {
      let j = i;
      if (ch === "0" && (ch1 === "x" || ch1 === "X")) {
        j += 2;
        while (j < n && /[0-9a-fA-F_]/.test(s[j])) j++;
      } else if (ch === "0" && (ch1 === "b" || ch1 === "B")) {
        j += 2;
        while (j < n && /[01_]/.test(s[j])) j++;
      } else {
        while (j < n && /[0-9_]/.test(s[j])) j++;
        if (s[j] === "." && s[j + 1] >= "0" && s[j + 1] <= "9") {
          j++;
          while (j < n && /[0-9_]/.test(s[j])) j++;
        }
        // Optional duration / size / backoff suffix: ms, s, m, h, d, x, KB, MB, GB, B
        const rest = s.slice(j);
        const suf = rest.match(/^(ms|KB|MB|GB|KiB|MiB|GiB|[smhdxB])(?![A-Za-z0-9_])/);
        if (suf) j += suf[1].length;
      }
      out += span("tok-num", s.slice(i, j));
      i = j;
      continue;
    }

    // Identifiers, keywords, types, functions
    if (/[A-Za-z_]/.test(ch)) {
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_]/.test(s[j])) j++;
      const word = s.slice(i, j);
      // Peek past spaces to see if this is a call `word(`
      const nextCh = s[j] || "";
      if (STATE_KEYWORDS.has(word)) {
        out += span("tok-st", word);
      } else if (CORE_KEYWORDS.has(word)) {
        out += span(word === "true" || word === "false" || word === "null" ? "tok-num" : "tok-kw", word);
      } else if (TYPE_KEYWORDS.has(word) || (/^[A-Z][A-Za-z0-9_]*$/.test(word) && nextCh !== "(")) {
        out += span("tok-type", word);
      } else if (nextCh === "(") {
        out += span("tok-fn", word);
      } else if (/^[A-Z][A-Z0-9_]{2,}$/.test(word)) {
        out += span("tok-num", word);
      } else {
        out += escHtml(word);
      }
      i = j;
      continue;
    }

    // Multi-char operators & arrows
    const three = s.slice(i, i + 3);
    if (three === "==>" || three === ">>>" || three === "<->" || three === "..=" || three === "...") {
      out += span("tok-op", three);
      i += 3;
      continue;
    }
    const two = ch + ch1;
    if (
      two === "|>" || two === "->" || two === "=>" || two === "~>" || two === "<<" || two === ">>" ||
      two === ".." || two === "?." || two === "??" ||
      two === "==" || two === "!=" || two === "<=" || two === ">=" ||
      two === "+=" || two === "-=" || two === "&&" || two === "||"
    ) {
      out += span("tok-op", two);
      i += 2;
      continue;
    }

    // Single-char operators vs plain punctuation
    if ("|&^~?+-*/%!<>=:".includes(ch)) {
      out += span("tok-op", ch);
      i++;
      continue;
    }

    out += escHtml(ch);
    i++;
  }

  return out;
}

/**
 * Light fallback highlighter for non-.st doc blocks (bash/sh/json/ts/js/wat),
 * while routing all Verin blocks through highlightVerin().
 */
export function highlightCode(src, lang = "") {
  const l = String(lang || "").toLowerCase().trim();
  if (l === "verin" || l === "st" || l === "statescript") {
    return highlightVerin(src);
  }
  if (!l || l === "text" || l === "txt") {
    // Auto-detect Verin snippets in untagged doc code fences
    if (/\b(state |protocol |policy |invariant |eventually |machine |transact |unwind |view |frame )/.test(src)) {
      return highlightVerin(src);
    }
    return escHtml(src);
  }
  if (l === "json") {
    return escHtml(src).replace(
      /(&quot;(?:\\.|[^&]|&(?!quot;))*?&quot;)\s*(:)?|\b(true|false|null)\b|(-?\d+(?:\.\d+)?)/g,
      (m, str, colon, kw, num) => {
        if (str) return colon ? `<span class="tok-kw">${str}</span>:` : `<span class="tok-str">${str}</span>`;
        if (kw || num) return `<span class="tok-num">${m}</span>`;
        return m;
      },
    );
  }
  if (l === "sh" || l === "bash" || l === "shell") {
    return String(src).split("\n").map((line) => {
      if (/^\s*#/.test(line)) return span("tok-cmt", line);
      return escHtml(line)
        .replace(/^(\s*)(statescript|node|git|npm|curl|clang)\b/, '$1<span class="tok-fn">$2</span>')
        .replace(/(--?[a-zA-Z0-9_-]+)/g, '<span class="tok-kw">$1</span>')
        .replace(/(&quot;[^&]*?&quot;|&#39;[^&]*?&#39;)/g, '<span class="tok-str">$1</span>');
    }).join("\n");
  }
  if (l === "ts" || l === "typescript" || l === "js" || l === "javascript" || l === "mjs" || l === "cjs" || l === "go") {
    return highlightCLike(src, l === "go");
  }
  return escHtml(src);
}

const JS_KEYWORDS = new Set([
  "import", "export", "from", "default", "const", "let", "var", "function", "class",
  "extends", "implements", "interface", "type", "enum", "async", "await", "return",
  "if", "else", "for", "of", "in", "while", "do", "switch", "case", "break", "continue",
  "new", "this", "super", "try", "catch", "finally", "throw", "typeof", "instanceof",
  "void", "delete", "yield", "readonly", "public", "private", "protected", "static",
  "module", "require", "as",
]);

const GO_KEYWORDS = new Set([
  "package", "import", "func", "type", "struct", "interface", "const", "var", "return",
  "if", "else", "for", "range", "switch", "case", "default", "break", "continue",
  "go", "defer", "select", "chan", "map", "make", "new", "len", "cap", "append",
  "fallthrough", "goto",
]);

const CLIKE_TYPES = new Set([
  "string", "number", "boolean", "object", "any", "unknown", "never", "Uint8Array",
  "Buffer", "Map", "Set", "Array", "Promise", "Error", "RegExp", "DataView",
  "int", "int32", "int64", "uint", "uint8", "uint16", "uint32", "uint64", "float64",
  "bool", "byte", "rune", "error", "time", "sync",
]);

function highlightCLike(src, isGo) {
  const kwSet = isGo ? GO_KEYWORDS : JS_KEYWORDS;
  const s = String(src ?? "");
  const n = s.length;
  let i = 0;
  let out = "";
  while (i < n) {
    const ch = s[i];
    const ch1 = s[i + 1] || "";
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      let j = i + 1;
      while (j < n && (s[j] === " " || s[j] === "\t" || s[j] === "\r" || s[j] === "\n")) j++;
      out += s.slice(i, j);
      i = j;
      continue;
    }
    if (ch === "/" && ch1 === "/") {
      let j = i + 2;
      while (j < n && s[j] !== "\n") j++;
      out += span("tok-cmt", s.slice(i, j));
      i = j;
      continue;
    }
    if (ch === "/" && ch1 === "*") {
      const end = s.indexOf("*/", i + 2);
      const j = end === -1 ? n : end + 2;
      out += span("tok-cmt", s.slice(i, j));
      i = j;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      let j = i + 1;
      while (j < n && s[j] !== ch) {
        if (s[j] === "\\" && ch !== "`" && j + 1 < n) j += 2;
        else if (s[j] === "\\" && ch === "`" && !isGo && j + 1 < n) j += 2;
        else j++;
      }
      if (j < n && s[j] === ch) j++;
      out += span("tok-str", s.slice(i, j));
      i = j;
      continue;
    }
    if (ch >= "0" && ch <= "9") {
      let j = i + 1;
      while (j < n && /[0-9a-fA-FxXbBoO._eEn]/.test(s[j])) j++;
      out += span("tok-num", s.slice(i, j));
      i = j;
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_$]/.test(s[j])) j++;
      const w = s.slice(i, j);
      if (w === "true" || w === "false" || w === "null" || w === "undefined" || w === "nil") {
        out += span("tok-num", w);
      } else if (kwSet.has(w)) {
        out += span("tok-kw", w);
      } else if (CLIKE_TYPES.has(w) || (/^[A-Z][A-Za-z0-9_]*$/.test(w) && s[j] !== "(")) {
        out += span("tok-type", w);
      } else if (s[j] === "(") {
        out += span("tok-fn", w);
      } else {
        out += escHtml(w);
      }
      i = j;
      continue;
    }
    out += escHtml(ch);
    i++;
  }
  return out;
}

export const highlightStateScript = highlightVerin;
