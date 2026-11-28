// Fast, zero-dependency, single-pass lexical syntax highlighter for StateScript (.st)
// Mirrors src/lexer.ts token rules without ever throwing on partial/in-progress edits.
// Shared between website/build.ts (build-time static highlighting) and browser Playground (live highlighting).

const STATE_KEYWORDS = new Set([
  "state", "final", "on", "entry", "exit", "after",
  "invariant", "ensure", "eventually", "always",
  "machine", "protocol", "flow", "parallel", "race",
  "transact", "unwind", "migrate", "test", "assert",
  "view", "policy", "under", "emit", "inState", "start",
  "run", "ask", "inform", "step",
]);

const CORE_KEYWORDS = new Set([
  "use", "const", "var", "input", "fn", "return",
  "if", "else", "match", "for", "in", "repeat", "until", "retry",
  "break", "continue", "try", "enum", "struct", "frame", "grammar",
  "wasm", "unsafe", "export", "from", "as", "sealed", "flags",
  "true", "false", "null", "soa", "target", "budget", "caps",
  "where", "map", "select", "sort", "take", "group", "sum",
]);

const TYPE_KEYWORDS = new Set([
  "int", "i32", "i64", "u8", "u16", "u32", "u64", "f32", "f64",
  "bool", "str", "bytes", "list", "record", "void", "any",
  "u16be", "u16le", "u24be", "u24le", "u32be", "u32le", "u64be", "u64le",
  "i16be", "i16le", "i32be", "i32le", "i64be", "i64le", "v128",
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
 * Single-pass O(n) StateScript lexer-based syntax highlighter.
 * Preserves exact whitespace/characters (safe for overlaid <textarea> editors).
 */
export function highlightStateScript(src) {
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
    if (three === "<->" || three === "..=" || three === "...") {
      out += span("tok-op", three);
      i += 3;
      continue;
    }
    const two = ch + ch1;
    if (
      two === "->" || two === "=>" || two === "~>" || two === ">>" ||
      two === ".." || two === "?." || two === "??" ||
      two === "==" || two === "!=" || two === "<=" || two === ">=" ||
      two === "+=" || two === "-=" || two === "&&" || two === "||"
    ) {
      out += span("tok-op", two);
      i += 2;
      continue;
    }

    // Single-char operators vs plain punctuation
    if ("|?+-*/%!<>=:".includes(ch)) {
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
 * while routing all StateScript blocks through highlightStateScript().
 */
export function highlightCode(src, lang = "") {
  const l = String(lang || "").toLowerCase().trim();
  if (l === "st" || l === "statescript") {
    return highlightStateScript(src);
  }
  if (!l || l === "text" || l === "txt") {
    // Auto-detect StateScript snippets in untagged doc code fences
    if (/\b(state |protocol |policy |invariant |eventually |machine |transact |unwind |view |frame )/.test(src)) {
      return highlightStateScript(src);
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
  if (l === "ts" || l === "typescript" || l === "js" || l === "javascript") {
    // Reuse a lightweight JS/TS pass
    return escHtml(src)
      .replace(/(\/\/[^\n]*)/g, '<span class="tok-cmt">$1</span>')
      .replace(/\b(import|export|from|const|let|var|function|async|await|return|if|else|for|of|in|new|try|catch|throw|type|interface)\b/g, '<span class="tok-kw">$1</span>');
  }
  return escHtml(src);
}
