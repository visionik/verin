import type { FnDecl, Span } from "./ast.ts";
import { parse } from "./parser.ts";

export interface AutoFixChange {
  kind: "let" | "strict_eq" | "bitwise" | "method_alias" | "impl_stub";
  description: string;
  line?: number;
}

export interface AutoFixResult {
  fixed: string;
  changed: boolean;
  changes: AutoFixChange[];
}

export interface EnrichedDiagnostic {
  severity: "error" | "warning";
  message: string;
  span?: Span;
  expected: string;
  try: string;
  hint: string;
}

function defaultReturnStmt(returnType?: string): string | null {
  if (!returnType) return null;
  const t = returnType.trim();
  if (!t || t === "void") return null;
  if (t.endsWith("?")) return "return null";
  if (t.endsWith("[]") || t === "list") return "return []";
  if (t === "int" || t === "i8" || t === "u8" || t === "i16" || t === "u16" || t === "i32" || t === "u32" || t === "i64" || t === "u64") {
    return "return 0";
  }
  if (t === "float" || t === "f32" || t === "f64") return "return 0.0";
  if (t === "str") return 'return ""';
  if (t === "bool") return "return false";
  if (t === "record") return "return {}";
  return null;
}

function buildStubLines(name: string, fn: FnDecl): string[] {
  const ret = defaultReturnStmt(fn.returnType);
  if (ret) {
    return [
      `  fn ${name} {`,
      `    // TODO: implement ${name}`,
      `    ${ret}`,
      `  }`,
    ];
  }
  return [
    `  fn ${name} {`,
    `    // TODO: implement ${name}`,
    `  }`,
  ];
}

/**
 * Safely applies mechanical fixes to Verin source without touching string literals,
 * shell backtick literals, `//` comments, or `<<<tag ... tag>>>` raw blocks:
 * - Strips `let ` variable declarations (`let x = 1` -> `x = 1`, `let x: int = 1` -> `x: int = 1`)
 * - Rewrites `===` -> `==` and `!==` -> `!=`
 * - Rewrites JS/Python method & API aliases (`.startsWith` -> `.starts`, `.endsWith` -> `.ends`,
 *   `.toLowerCase` -> `.lower`, `.toUpperCase` -> `.upper`, `.includes`/`.contains` -> `.has`,
 *   `.substring` -> `.slice`, `.strip` -> `.trim`, `.append` -> `.push`, `.charCodeAt` -> `.charCode`,
 *   `json.parse` -> `json.decode`, `json.stringify` -> `json.encode`, `.band`/`.bor`/`.bxor`/`.bnot`)
 * - Inserts missing deferred TP7 omitted-signature `fn Name { ... }` stubs in `impl { ... }` for `unit` files
 */
export function autoFixVerin(source: string): AutoFixResult {
  const changes: AutoFixChange[] = [];
  const rawLines = source.replace(/\r\n/g, "\n").split("\n");
  const outLines: string[] = [];
  let inRawTag: string | null = null;

  const rewriteCodeSegment = (seg: string, lineNo: number): string => {
    let cur = seg;

    // 1. Strip `let ` before identifier assignment/typed binding
    const afterLet = cur.replace(/(^|[;{\s])let\s+([A-Za-z_][A-Za-z0-9_]*\s*(?::[^=]+)?=)/g, "$1$2");
    if (afterLet !== cur) {
      changes.push({ kind: "let", description: "Removed 'let' keyword (Verin uses bare assignment)", line: lineNo });
      cur = afterLet;
    }

    // 2. Strict equality `===` / `!==` -> `==` / `!=`
    const afterEq = cur.replace(/===/g, "==").replace(/!==/g, "!=");
    if (afterEq !== cur) {
      changes.push({ kind: "strict_eq", description: "Replaced '==='/'!==' with '=='/'!='", line: lineNo });
      cur = afterEq;
    }

    // 3. Unambiguous JS/Python method & stdlib aliases
    const aliasRules: Array<[RegExp, string, string]> = [
      [/\.(?:startsWith|startswith)\s*\(/g, ".starts(", ".startsWith -> .starts"],
      [/\.(?:endsWith|endswith)\s*\(/g, ".ends(", ".endsWith -> .ends"],
      [/\.(?:includes|contains)\s*\(/g, ".has(", ".includes/.contains -> .has"],
      [/\.toLowerCase\s*\(/g, ".lower(", ".toLowerCase -> .lower"],
      [/\.toUpperCase\s*\(/g, ".upper(", ".toUpperCase -> .upper"],
      [/\.substring\s*\(/g, ".slice(", ".substring -> .slice"],
      [/\.strip\s*\(/g, ".trim(", ".strip -> .trim"],
      [/\.append\s*\(/g, ".push(", ".append -> .push"],
      [/\.(?:charCodeAt|char_code_at)\s*\(/g, ".charCode(", ".charCodeAt -> .charCode"],
      [/\bjson\.parse\s*\(/g, "json.decode(", "json.parse -> json.decode"],
      [/\bjson\.stringify\s*\(/g, "json.encode(", "json.stringify -> json.encode"],
      [/\.band\s*\(/g, ".and(", ".band -> .and"],
      [/\.bor\s*\(/g, ".or(", ".bor -> .or"],
      [/\.bxor\s*\(/g, ".xor(", ".bxor -> .xor"],
      [/\.bnot\s*\(\s*\)/g, ".not()", ".bnot -> .not"],
      [/\berrdefer\b/g, "unwind", "errdefer -> unwind"],
      [/\bin(?:State|_state)\s*\(/g, "in(", "inState/in_state -> in"],
      [/\bmax_bytes\s*:/g, "maxBytes:", "max_bytes -> maxBytes"],
      [/\bcrypto\.hmacSha256\s*\(/g, "crypto.hmac.sha256(", "crypto.hmacSha256 -> crypto.hmac.sha256"],
      [/\bbytes\.fromHex\s*\(/g, "bytes.hex.decode(", "bytes.fromHex -> bytes.hex.decode"],
      [/\bbytes\.fromBase64\s*\(/g, "bytes.base64.decode(", "bytes.fromBase64 -> bytes.base64.decode"],
    ];
    for (const [re, repl, label] of aliasRules) {
      const next = cur.replace(re, repl);
      if (next !== cur) {
        changes.push({ kind: "method_alias", description: `Rewrote alias (${label})`, line: lineNo });
        cur = next;
      }
    }

    return cur;
  };

  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i]!;
    const lineNo = i + 1;
    if (inRawTag !== null) {
      outLines.push(line);
      const trimmed = line.trim();
      if (trimmed === `${inRawTag}>>>` || trimmed.startsWith(`${inRawTag}>>>`)) {
        inRawTag = null;
      }
      continue;
    }
    const rawOpen = line.trim().match(/<<<\$?([A-Za-z_][A-Za-z0-9_]*)\s*$/);
    if (rawOpen && !line.includes(`${rawOpen[1]}>>>`)) {
      outLines.push(line);
      inRawTag = rawOpen[1]!;
      continue;
    }

    let res = "";
    let codeBuf = "";
    let inStr = false;
    let inShell = false;
    const flushCode = () => {
      if (!codeBuf) return;
      res += rewriteCodeSegment(codeBuf, lineNo);
      codeBuf = "";
    };
    for (let j = 0; j < line.length; j++) {
      const ch = line[j]!;
      const next = line[j + 1];
      if (!inStr && !inShell && ch === "/" && next === "/") {
        flushCode();
        res += line.slice(j);
        codeBuf = "";
        break;
      }
      if (inStr) {
        res += ch;
        if (ch === "\\" && next !== undefined) {
          res += next;
          j++;
        } else if (ch === '"') {
          inStr = false;
        }
        continue;
      }
      if (inShell) {
        res += ch;
        if (ch === "\\" && next !== undefined) {
          res += next;
          j++;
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
    outLines.push(res);
  }

  let fixed = outLines.join("\n");

  // 4. Upgrade `struct` with methods/readonly/private/embedding -> `object` & generate missing `impl { ... }` stubs
  try {
    const prog = parse(fixed);
    const structUpgrades: Array<{ start: number; end: number; name: string }> = [];
    for (const st of prog.structs ?? []) {
      if (st.isObject || st.isPayloadEnumStruct) continue;
      const hasMethods = Boolean(st.methods && st.methods.length > 0);
      const hasParent = Boolean(st.parent);
      const hasVis = st.fields.some((f) => f.visibility === "readonly" || f.visibility === "private");
      if ((hasMethods || hasParent || hasVis) && fixed.slice(st.span.offset, st.span.offset + 6) === "struct") {
        structUpgrades.push({ start: st.span.offset, end: st.span.offset + 6, name: st.name });
      }
    }
    if (structUpgrades.length > 0) {
      structUpgrades.sort((a, b) => b.start - a.start);
      for (const u of structUpgrades) {
        fixed = fixed.slice(0, u.start) + "object" + fixed.slice(u.end);
        changes.push({ kind: "method_alias", description: `Upgraded 'struct ${u.name}' with methods/visibility/embedding to 'object ${u.name}'` });
      }
    }
    if (prog.unitName && prog.hasUnitInterface) {
      const implemented = new Set<string>((prog.unitImpl?.fns ?? []).map((f) => f.name));
      const missing: Array<{ name: string; fn: FnDecl }> = [];

      for (const st of prog.structs ?? []) {
        for (const m of st.methods ?? []) {
          if (m.isBodyless) {
            const key = `${st.name}.${m.name}`;
            if (!implemented.has(key)) missing.push({ name: key, fn: m });
          }
        }
      }
      for (const fn of prog.fns) {
        if (fn.isBodyless && !implemented.has(fn.name)) {
          missing.push({ name: fn.name, fn });
        }
      }

      if (missing.length > 0) {
        const stubText = missing.flatMap((m) => buildStubLines(m.name, m.fn)).join("\n");
        for (const m of missing) {
          changes.push({
            kind: "impl_stub",
            description: `Added missing 'impl { ... }' stub for '${m.name}'`,
          });
        }
        if (prog.unitImpl) {
          // Find the matching closing brace of `impl { ... }`
          const implStartOff = prog.unitImpl.span.offset ?? fixed.indexOf("impl");
          const openBrace = fixed.indexOf("{", implStartOff);
          if (openBrace >= 0) {
            let depth = 0;
            let inStr = false;
            let inComment = false;
            let closeBrace = -1;
            for (let k = openBrace; k < fixed.length; k++) {
              const c = fixed[k]!;
              const n = fixed[k + 1];
              if (inComment) {
                if (c === "\n") inComment = false;
                continue;
              }
              if (inStr) {
                if (c === "\\" && n !== undefined) { k++; continue; }
                if (c === '"') inStr = false;
                continue;
              }
              if (c === "/" && n === "/") { inComment = true; k++; continue; }
              if (c === '"') { inStr = true; continue; }
              if (c === "{") depth++;
              else if (c === "}") {
                depth--;
                if (depth === 0) {
                  closeBrace = k;
                  break;
                }
              }
            }
            if (closeBrace >= 0) {
              const before = fixed.slice(0, closeBrace).replace(/[ \t]*$/, "");
              const sep = before.endsWith("\n") ? "" : "\n";
              fixed = `${before}${sep}${stubText}\n${fixed.slice(closeBrace)}`;
            }
          }
        } else {
          const trimmedEnd = fixed.replace(/\s+$/, "");
          fixed = `${trimmedEnd}\n\nimpl {\n${stubText}\n}\n`;
        }
      }
    }
  } catch {
    // Source still has parse errors; return mechanical fixes applied so far.
  }

  return { fixed, changed: fixed !== source, changes };
}

/**
 * Enriches any parser or checker diagnostic with exact machine-readable
 * `expected`, `try`, and `hint` (`Expected: ...; Try: ...`) fields for AI agents.
 */
export function enrichDiagnostic(diag: {
  severity: "error" | "warning";
  message: string;
  span?: Span;
}): EnrichedDiagnostic {
  const msg = diag.message;
  let expected = "valid Verin declaration or expression";
  let tryAction = "run 'verin skill' to inspect grammar or 'verin check --fix <file>'";

  let m: RegExpMatchArray | null;

  if (/['"]let['"]|Unexpected.*let\b|does not use 'let'/i.test(msg)) {
    expected = "bare variable assignment without 'let'";
    tryAction = "remove 'let' (e.g. 'x = 1') or run 'verin check --fix <file>'";
  } else if (/===|!==/.test(msg)) {
    expected = "'==' or '!=' equality operator";
    tryAction = "replace '===' with '==' (or run 'verin check --fix <file>')";
  } else if ((m = msg.match(/Unit '([^']+)' requires an 'interface \{ \.\.\. \}' block/))) {
    expected = `top-level 'interface { ... }' block inside unit '${m[1]}'`;
    tryAction = `wrap public structs, enums, consts, and fn signatures in 'interface { ... }'`;
  } else if ((m = msg.match(/Missing implementation body in 'impl \{ \.\.\. \}' for (?:public function|struct method) '([^']+)'/))) {
    expected = `implementation body for '${m[1]}' inside 'impl { ... }'`;
    tryAction = `add 'fn ${m[1]} { ... }' inside 'impl { ... }' or run 'verin check --fix <file>'`;
  } else if ((m = msg.match(/Signature mismatch for '([^']+)'/))) {
    expected = `signature matching 'interface { ... }' declaration of '${m[1]}'`;
    tryAction = `omit params in impl ('fn ${m[1]} { ... }') or align param/return types with interface`;
  } else if ((m = msg.match(/inside 'interface \{ \.\.\. \}' must be signature-only/))) {
    expected = "signature-only declaration inside 'interface { ... }'";
    tryAction = "remove the '{ ... }' body from 'interface' and place 'fn Name { ... }' inside 'impl { ... }'";
  } else if ((m = msg.match(/Declaration '([^']+)' in unit '([^']+)' must be inside 'interface \{ \.\.\. \}'/))) {
    expected = `'${m[1]}' declared inside 'interface { ... }' (public) or 'impl { ... }' (private)`;
    tryAction = `move '${m[1]}' into 'interface { ... }' or 'impl { ... }'`;
  } else if ((m = msg.match(/Capability '([^']+)' is used without 'use ([^']+)' declaration/))) {
    expected = `'use ${m[2]}' capability declaration`;
    tryAction = `add 'use ${m[2]}' near the top of the file`;
  } else if ((m = msg.match(/Cannot mutate outer var '([^']+)'/))) {
    expected = "read-only capture of outer variables inside parallel/race/par branches";
    tryAction = `compute and return a value from the branch, then update '${m[1]}' after the join`;
  } else if ((m = msg.match(/Cannot call mutating fn '([^']+)'/))) {
    expected = "side-effect-free or non-mutating function inside concurrent branch";
    tryAction = `replace '${m[1]}' with a pure helper that returns the delta and apply it after the join`;
  } else if ((m = msg.match(/Cannot modify (readonly|private) field '([^']+)'/))) {
    expected = `mutation via a 'var self' method inside the owning unit for '${m[2]}'`;
    tryAction = `call a mutating method on the struct instead of assigning '${m[2]}' directly`;
  } else if ((m = msg.match(/Cannot read private field '([^']+)'/))) {
    expected = `access to public/readonly field or getter method instead of private '${m[1]}'`;
    tryAction = `expose a getter method in 'interface { ... }' or mark the field 'readonly'`;
  } else if ((m = msg.match(/pure fn '([^']+)' is not pure: (.+)/))) {
    expected = `zero capabilities, zero host calls, and zero durable mutations inside 'pure fn ${m[1]}'`;
    tryAction = `remove 'pure' from '${m[1]}' or refactor out: ${m[2]}`;
  } else if ((m = msg.match(/Non-exhaustive match on enum '([^']+)': missing variant\(s\) ([^()]+)/))) {
    expected = `match arms covering all variants of '${m[1]}' (missing ${m[2]!.trim()})`;
    tryAction = `add arms for ${m[2]!.trim()} or a wildcard '_' arm`;
  } else if ((m = msg.match(/Expected ([^,]+), got (.+)/i))) {
    expected = m[1]!.trim();
    tryAction = `replace ${m[2]!.trim()} with ${m[1]!.trim()} (or run 'verin check --fix <file>')`;
  } else if ((m = msg.match(/Legacy bitwise operator|bitwise/i))) {
    expected = "lowercase method bitwise ops (.and, .or, .xor, .shl, .shr)";
    tryAction = "run 'verin check --fix <file>' to migrate bitwise operators automatically";
  } else if ((m = msg.match(/Unknown (?:function|method|identifier|symbol) '([^']+)'/i))) {
    expected = `a declared function, method, or variable in scope (not '${m[1]}')`;
    tryAction = `check spelling, run 'verin doc --interface' on imported units, or run 'verin check --fix <file>'`;
  }

  return {
    severity: diag.severity,
    message: msg,
    ...(diag.span ? { span: diag.span } : {}),
    expected,
    try: tryAction,
    hint: `Expected: ${expected}; Try: ${tryAction}`,
  };
}
