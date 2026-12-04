// Shared streaming Codec & Grammar IR for StateScript:
//   - Binary `frame` codecs (bitfields, u8, u16be/le, u32be/le, bytes[len])
//   - Unified Parser IR with RFC 5234 ABNF and PEG-style EBNF frontends

export interface FrameFieldSpec {
  name: string;
  type: string; // u4, u8, u16be, u16le, u32be, u32le, bytes[lenField]
}

export interface FrameSpec {
  name: string;
  fields: FrameFieldSpec[];
  maxBytes?: number;
}

export type DecodeResult<T> =
  | { status: "ok"; value: T; consumed: number; rest: Uint8Array }
  | { status: "need_more" }
  | { status: "err"; error: string };

export function encodeFrame(spec: FrameSpec, values: Record<string, unknown>): Uint8Array {
  const bytes: number[] = [];
  let bitBuf = 0;
  let bitCount = 0;

  const flushBits = () => {
    if (bitCount > 0) {
      bytes.push((bitBuf << (8 - bitCount)) & 0xff);
      bitBuf = 0;
      bitCount = 0;
    }
  };

  for (const field of spec.fields) {
    const val = values[field.name];
    if (field.type === "u4") {
      const n = Number(val ?? 0) & 0x0f;
      bitBuf = (bitBuf << 4) | n;
      bitCount += 4;
      if (bitCount === 8) flushBits();
    } else if (field.type === "u8") {
      flushBits();
      bytes.push(Number(val ?? 0) & 0xff);
    } else if (field.type === "u16be") {
      flushBits();
      const n = Number(val ?? 0) >>> 0;
      bytes.push((n >> 8) & 0xff, n & 0xff);
    } else if (field.type === "u16le") {
      flushBits();
      const n = Number(val ?? 0) >>> 0;
      bytes.push(n & 0xff, (n >> 8) & 0xff);
    } else if (field.type === "u24be") {
      flushBits();
      const n = Number(val ?? 0) >>> 0;
      bytes.push((n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff);
    } else if (field.type === "u24le") {
      flushBits();
      const n = Number(val ?? 0) >>> 0;
      bytes.push(n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff);
    } else if (field.type === "u32be") {
      flushBits();
      const n = Number(val ?? 0) >>> 0;
      bytes.push((n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff);
    } else if (field.type === "u32le") {
      flushBits();
      const n = Number(val ?? 0) >>> 0;
      bytes.push(n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff, (n >>> 24) & 0xff);
    } else if (field.type.startsWith("bytes[") && field.type.endsWith("]")) {
      flushBits();
      const raw = toBytes(val);
      for (const b of raw) bytes.push(b);
    } else {
      throw new Error(`Unsupported frame field type '${field.type}' in frame '${spec.name}'`);
    }
  }
  flushBits();
  return new Uint8Array(bytes);
}

export function decodeFrame(spec: FrameSpec, chunk: Uint8Array): DecodeResult<Record<string, unknown>> {
  const maxBytes = spec.maxBytes ?? 1_048_576;
  if (chunk.length > maxBytes) {
    return { status: "err", error: `Frame '${spec.name}' exceeded max_bytes (${maxBytes})` };
  }

  const out: Record<string, unknown> = {};
  let offset = 0;
  let nibblePending: number | null = null;

  for (const field of spec.fields) {
    if (field.type === "u4") {
      if (nibblePending !== null) {
        out[field.name] = nibblePending;
        nibblePending = null;
      } else {
        if (offset >= chunk.length) return { status: "need_more" };
        const b = chunk[offset++];
        out[field.name] = (b >> 4) & 0x0f;
        nibblePending = b & 0x0f;
      }
      continue;
    }

    nibblePending = null;
    if (field.type === "u8") {
      if (offset + 1 > chunk.length) return { status: "need_more" };
      out[field.name] = chunk[offset++];
    } else if (field.type === "u16be") {
      if (offset + 2 > chunk.length) return { status: "need_more" };
      out[field.name] = (chunk[offset] << 8) | chunk[offset + 1];
      offset += 2;
    } else if (field.type === "u16le") {
      if (offset + 2 > chunk.length) return { status: "need_more" };
      out[field.name] = chunk[offset] | (chunk[offset + 1] << 8);
      offset += 2;
    } else if (field.type === "u24be") {
      if (offset + 3 > chunk.length) return { status: "need_more" };
      out[field.name] = ((chunk[offset] << 16) | (chunk[offset + 1] << 8) | chunk[offset + 2]) >>> 0;
      offset += 3;
    } else if (field.type === "u24le") {
      if (offset + 3 > chunk.length) return { status: "need_more" };
      out[field.name] = (chunk[offset] | (chunk[offset + 1] << 8) | (chunk[offset + 2] << 16)) >>> 0;
      offset += 3;
    } else if (field.type === "u32be") {
      if (offset + 4 > chunk.length) return { status: "need_more" };
      out[field.name] =
        ((chunk[offset] << 24) |
          (chunk[offset + 1] << 16) |
          (chunk[offset + 2] << 8) |
          chunk[offset + 3]) >>>
        0;
      offset += 4;
    } else if (field.type === "u32le") {
      if (offset + 4 > chunk.length) return { status: "need_more" };
      out[field.name] =
        (chunk[offset] |
          (chunk[offset + 1] << 8) |
          (chunk[offset + 2] << 16) |
          (chunk[offset + 3] << 24)) >>>
        0;
      offset += 4;
    } else if (field.type.startsWith("bytes[") && field.type.endsWith("]")) {
      const lenRef = field.type.slice(6, -1).trim();
      const len = /^\d+$/.test(lenRef) ? Number(lenRef) : Number(out[lenRef]);
      if (!Number.isFinite(len) || len < 0) {
        return { status: "err", error: `Invalid length reference '${lenRef}' in frame '${spec.name}'` };
      }
      if (offset + len > maxBytes) {
        return { status: "err", error: `Frame '${spec.name}' payload (${offset + len}B) exceeds max_bytes (${maxBytes})` };
      }
      if (offset + len > chunk.length) return { status: "need_more" };
      out[field.name] = new TextDecoder().decode(chunk.slice(offset, offset + len));
      offset += len;
    } else {
      return { status: "err", error: `Unsupported frame field type '${field.type}'` };
    }
  }

  return { status: "ok", value: out, consumed: offset, rest: chunk.slice(offset) };
}

function toBytes(val: unknown): Uint8Array {
  if (val instanceof Uint8Array) return val;
  if (typeof val === "string") return new TextEncoder().encode(val);
  return new TextEncoder().encode(String(val ?? ""));
}

// ============================================================================
// Shared Streaming Parser IR for both RFC 5234 ABNF and PEG-style EBNF
// ============================================================================

export type GrammarDialect = "abnf" | "ebnf" | "docopt";

export type GrammarNode =
  | { kind: "lit"; value: string; caseInsensitive: boolean }
  | { kind: "range"; min: number; max: number }
  | { kind: "class"; ranges: Array<[number, number]>; negated: boolean }
  | { kind: "seq"; items: GrammarNode[] }
  | { kind: "choice"; alts: GrammarNode[] }
  | { kind: "rep"; item: GrammarNode; min: number; max: number | null }
  | { kind: "ref"; name: string };

export interface CompiledGrammar {
  name: string;
  dialect: GrammarDialect;
  startRule: string;
  rules: Record<string, GrammarNode>;
  maxBytes: number;
}

const ABNF_CORE_RULES: Record<string, GrammarNode> = {
  ALPHA: { kind: "class", ranges: [[0x41, 0x5a], [0x61, 0x7a]], negated: false },
  DIGIT: { kind: "range", min: 0x30, max: 0x39 },
  HEXDIG: { kind: "class", ranges: [[0x30, 0x39], [0x41, 0x46], [0x61, 0x66]], negated: false },
  SP: { kind: "lit", value: " ", caseInsensitive: false },
  HTAB: { kind: "lit", value: "\t", caseInsensitive: false },
  WSP: { kind: "class", ranges: [[0x20, 0x20], [0x09, 0x09]], negated: false },
  OWS: { kind: "rep", item: { kind: "class", ranges: [[0x20, 0x20], [0x09, 0x09]], negated: false }, min: 0, max: null },
  CR: { kind: "lit", value: "\r", caseInsensitive: false },
  LF: { kind: "lit", value: "\n", caseInsensitive: false },
  CRLF: { kind: "choice", alts: [{ kind: "lit", value: "\r\n", caseInsensitive: false }, { kind: "lit", value: "\n", caseInsensitive: false }] },
  VCHAR: { kind: "range", min: 0x21, max: 0x7e },
  OCTET: { kind: "range", min: 0x00, max: 0xff },
  DQUOTE: { kind: "lit", value: '"', caseInsensitive: false },
};

export function compileGrammar(
  name: string,
  dialect: GrammarDialect,
  source: string,
  maxBytes = 65536,
): CompiledGrammar {
  const rules: Record<string, GrammarNode> = dialect === "abnf" ? { ...ABNF_CORE_RULES } : {};
  let startRule = "";

  const lines = source
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((l) => l.replace(/;.*$/, "").trim())
    .filter((l) => l.length > 0);

  for (const line of lines) {
    const eq = line.indexOf("=");
    if (eq <= 0) throw new Error(`Invalid ${dialect.toUpperCase()} rule in '${name}': ${line}`);
    const ruleName = line.slice(0, eq).trim();
    const rhs = line.slice(eq + 1).trim();
    if (!startRule) startRule = ruleName;
    rules[ruleName] = dialect === "abnf" ? parseAbnfExpr(rhs) : parseEbnfExpr(rhs);
  }

  if (!startRule) throw new Error(`Empty ${dialect.toUpperCase()} grammar '${name}'`);
  return { name, dialect, startRule, rules, maxBytes };
}

function parseAbnfExpr(src: string): GrammarNode {
  let i = 0;
  const skipWs = () => {
    while (i < src.length && /\s/.test(src[i])) i++;
  };

  const parseAlt = (): GrammarNode => {
    const alts: GrammarNode[] = [parseSeq()];
    skipWs();
    while (src[i] === "/") {
      i++;
      skipWs();
      alts.push(parseSeq());
      skipWs();
    }
    return alts.length === 1 ? alts[0] : { kind: "choice", alts };
  };

  const parseSeq = (): GrammarNode => {
    const items: GrammarNode[] = [];
    skipWs();
    while (i < src.length && src[i] !== "/" && src[i] !== ")" && src[i] !== "]") {
      items.push(parseRep());
      skipWs();
    }
    return items.length === 1 ? items[0] : { kind: "seq", items };
  };

  const parseRep = (): GrammarNode => {
    skipWs();
    let min: number | null = null;
    let max: number | null = null;
    let hasStar = false;

    const start = i;
    if (/[0-9*]/.test(src[i] ?? "")) {
      let digits = "";
      while (i < src.length && /[0-9]/.test(src[i])) digits += src[i++];
      if (src[i] === "*") {
        hasStar = true;
        i++;
        min = digits.length > 0 ? Number(digits) : 0;
        let maxDigits = "";
        while (i < src.length && /[0-9]/.test(src[i])) maxDigits += src[i++];
        max = maxDigits.length > 0 ? Number(maxDigits) : null;
      } else if (digits.length > 0) {
        min = Number(digits);
        max = Number(digits);
        hasStar = true;
      } else {
        i = start;
      }
    }

    const elem = parseElem();
    if (hasStar) return { kind: "rep", item: elem, min: min ?? 0, max };
    return elem;
  };

  const parseElem = (): GrammarNode => {
    skipWs();
    const ch = src[i];
    if (ch === "(") {
      i++;
      const inner = parseAlt();
      skipWs();
      if (src[i] === ")") i++;
      return inner;
    }
    if (ch === "[") {
      i++;
      const inner = parseAlt();
      skipWs();
      if (src[i] === "]") i++;
      return { kind: "rep", item: inner, min: 0, max: 1 };
    }
    if (ch === '"') {
      i++;
      let val = "";
      while (i < src.length && src[i] !== '"') val += src[i++];
      if (src[i] === '"') i++;
      return { kind: "lit", value: val, caseInsensitive: true };
    }
    if (ch === "%" && (src[i + 1] === "x" || src[i + 1] === "X")) {
      i += 2;
      let hex1 = "";
      while (i < src.length && /[0-9A-Fa-f]/.test(src[i])) hex1 += src[i++];
      const v1 = parseInt(hex1, 16);
      if (src[i] === "-") {
        i++;
        let hex2 = "";
        while (i < src.length && /[0-9A-Fa-f]/.test(src[i])) hex2 += src[i++];
        return { kind: "range", min: v1, max: parseInt(hex2, 16) };
      }
      return { kind: "range", min: v1, max: v1 };
    }
    let name = "";
    while (i < src.length && /[A-Za-z0-9_-]/.test(src[i])) name += src[i++];
    if (!name) throw new Error(`Unexpected ABNF token at '${src.slice(i)}'`);
    return { kind: "ref", name };
  };

  return parseAlt();
}

function parseEbnfExpr(src: string): GrammarNode {
  let i = 0;
  const skipWs = () => {
    while (i < src.length && /\s/.test(src[i])) i++;
  };

  const parseAlt = (): GrammarNode => {
    const alts: GrammarNode[] = [parseSeq()];
    skipWs();
    while (src[i] === "|") {
      i++;
      skipWs();
      alts.push(parseSeq());
      skipWs();
    }
    return alts.length === 1 ? alts[0] : { kind: "choice", alts };
  };

  const parseSeq = (): GrammarNode => {
    const items: GrammarNode[] = [];
    skipWs();
    while (i < src.length && src[i] !== "|" && src[i] !== ")") {
      items.push(parsePostfix());
      skipWs();
    }
    return items.length === 1 ? items[0] : { kind: "seq", items };
  };

  const parsePostfix = (): GrammarNode => {
    let node = parseAtom();
    while (i < src.length && (src[i] === "+" || src[i] === "*" || src[i] === "?")) {
      const op = src[i++];
      if (op === "+") node = { kind: "rep", item: node, min: 1, max: null };
      else if (op === "*") node = { kind: "rep", item: node, min: 0, max: null };
      else node = { kind: "rep", item: node, min: 0, max: 1 };
    }
    return node;
  };

  const parseAtom = (): GrammarNode => {
    skipWs();
    const ch = src[i];
    if (ch === "(") {
      i++;
      const inner = parseAlt();
      skipWs();
      if (src[i] === ")") i++;
      return inner;
    }
    if (ch === '"') {
      i++;
      let val = "";
      while (i < src.length && src[i] !== '"') {
        if (src[i] === "\\" && i + 1 < src.length) {
          const n = src[i + 1];
          val += n === "n" ? "\n" : n === "r" ? "\r" : n === "t" ? "\t" : n;
          i += 2;
        } else {
          val += src[i++];
        }
      }
      if (src[i] === '"') i++;
      return { kind: "lit", value: val, caseInsensitive: false };
    }
    if (ch === "[") {
      i++;
      let negated = false;
      if (src[i] === "^") {
        negated = true;
        i++;
      }
      const ranges: Array<[number, number]> = [];
      const readChar = (): number => {
        if (src[i] === "\\" && i + 1 < src.length) {
          const n = src[i + 1];
          i += 2;
          if (n === "n") return 10;
          if (n === "r") return 13;
          if (n === "t") return 9;
          return n.charCodeAt(0);
        }
        return src.charCodeAt(i++);
      };
      while (i < src.length && src[i] !== "]") {
        const a = readChar();
        if (src[i] === "-" && src[i + 1] !== "]") {
          i++;
          const b = readChar();
          ranges.push([a, b]);
        } else {
          ranges.push([a, a]);
        }
      }
      if (src[i] === "]") i++;
      return { kind: "class", ranges, negated };
    }
    let name = "";
    while (i < src.length && /[A-Za-z0-9_-]/.test(src[i])) name += src[i++];
    if (!name) throw new Error(`Unexpected EBNF token at '${src.slice(i)}'`);
    return { kind: "ref", name };
  };

  return parseAlt();
}

export interface GrammarParseOk {
  ok: true;
  matched: string;
  consumed: number;
  fields: Record<string, string>;
}

export interface GrammarParseErr {
  ok: false;
  needMore: boolean;
  error: string;
}

export function parseWithGrammar(
  grammar: CompiledGrammar,
  input: string,
  fullMatch = true,
): GrammarParseOk | GrammarParseErr {
  if (input.length > grammar.maxBytes) {
    return { ok: false, needMore: false, error: `Input exceeds grammar '${grammar.name}' max_bytes (${grammar.maxBytes})` };
  }

  const fields: Record<string, string> = {};
  let reachedEnd = false;

  const evalNode = (node: GrammarNode, pos: number, depth: number): number | null => {
    if (depth > 128) throw new Error(`Grammar '${grammar.name}' exceeded max nesting depth`);
    switch (node.kind) {
      case "lit": {
        const vLen = node.value.length;
        if (pos + vLen > input.length) {
          const rem = input.slice(pos);
          const prefix = node.value.slice(0, rem.length);
          const matchPrefix = node.caseInsensitive
            ? rem.toLowerCase() === prefix.toLowerCase()
            : rem === prefix;
          if (matchPrefix) reachedEnd = true;
          return null;
        }
        if (!node.caseInsensitive) {
          return input.startsWith(node.value, pos) ? pos + vLen : null;
        }
        return input.slice(pos, pos + vLen).toLowerCase() === node.value.toLowerCase() ? pos + vLen : null;
      }
      case "range": {
        if (pos >= input.length) {
          reachedEnd = true;
          return null;
        }
        const code = input.charCodeAt(pos);
        return code >= node.min && code <= node.max ? pos + 1 : null;
      }
      case "class": {
        if (pos >= input.length) {
          reachedEnd = true;
          return null;
        }
        const code = input.charCodeAt(pos);
        const hit = node.ranges.some(([a, b]) => code >= a && code <= b);
        return (node.negated ? !hit : hit) ? pos + 1 : null;
      }
      case "seq": {
        let cur = pos;
        for (const item of node.items) {
          const next = evalNode(item, cur, depth + 1);
          if (next === null) return null;
          cur = next;
        }
        return cur;
      }
      case "choice": {
        for (const alt of node.alts) {
          const next = evalNode(alt, pos, depth + 1);
          if (next !== null) return next;
        }
        return null;
      }
      case "rep": {
        let cur = pos;
        let count = 0;
        while (node.max === null || count < node.max) {
          const next = evalNode(node.item, cur, depth + 1);
          if (next === null || next === cur) break;
          cur = next;
          count++;
        }
        return count >= node.min ? cur : null;
      }
      case "ref": {
        const target = grammar.rules[node.name];
        if (!target) throw new Error(`Unknown rule '${node.name}' in grammar '${grammar.name}'`);
        const next = evalNode(target, pos, depth + 1);
        if (next !== null && !(node.name in ABNF_CORE_RULES)) {
          fields[node.name] = input.slice(pos, next);
        }
        return next;
      }
    }
  };

  const startNode = grammar.rules[grammar.startRule];
  const end = evalNode(startNode, 0, 0);
  if (end === null || (fullMatch && end !== input.length)) {
    return {
      ok: false,
      needMore: reachedEnd && end === null,
      error: `Input did not match grammar '${grammar.name}'`,
    };
  }
  return { ok: true, matched: input.slice(0, end), consumed: end, fields };
}

// Deterministic sample generator from a compiled GrammarNode (for `statescript sim` fuzzing!)
export function generateSample(grammar: CompiledGrammar, rng: () => number): string {
  const gen = (node: GrammarNode, depth: number): string => {
    if (depth > 16) return "";
    switch (node.kind) {
      case "lit":
        return node.value;
      case "range": {
        const code = node.min + Math.floor(rng() * (node.max - node.min + 1));
        return String.fromCharCode(code);
      }
      case "class": {
        if (node.negated) return "x";
        const [a, b] = node.ranges[Math.floor(rng() * node.ranges.length)];
        return String.fromCharCode(a + Math.floor(rng() * (b - a + 1)));
      }
      case "seq":
        return node.items.map((it) => gen(it, depth + 1)).join("");
      case "choice":
        return gen(node.alts[Math.floor(rng() * node.alts.length)], depth + 1);
      case "rep": {
        const hi = node.max === null ? node.min + 3 : Math.min(node.max, node.min + 3);
        const count = node.min + Math.floor(rng() * (hi - node.min + 1));
        let out = "";
        for (let i = 0; i < count; i++) out += gen(node.item, depth + 1);
        return out;
      }
      case "ref": {
        const target = grammar.rules[node.name];
        return target ? gen(target, depth + 1) : "";
      }
    }
  };
  return gen(grammar.rules[grammar.startRule], 0);
}
