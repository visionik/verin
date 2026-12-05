/**
 * Single-Source `.verin` Standard Library Auto-Linker & Tree-Shaker (`src/std-linker.ts`).
 *
 * Rewrites built-in pure stdlib calls (`path.*`, `ip.*`, `glob.match`, `bytes.hex.*`,
 * `bytes.base64.*`, `bytes.utf8.valid`, `bytes.crc32`, `bytes.crc32c`, `bytes.xxhash32`,
 * `data.csv`, `data.ndjson`, etc.) directly to mangled pure-Verin functions from
 * `packages/std/*.verin`, then injects ONLY the transitively reachable `const`, `struct`,
 * and `fn` declarations via DFS tree-shaking.
 *
 * Works identically in Node.js, bundled npm `dist/`, and the browser Playground VFS.
 */
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { ConstDecl, Expr, FnDecl, Program, StateDecl, Stmt, StructDecl } from "./ast.ts";
import { parse } from "./parser.ts";

export interface StdLinkOptions {
  baseDir?: string;
  modulePaths?: string[];
  virtualModules?: Record<string, string>;
  /** Disable auto-linking (used internally while parsing stdlib modules themselves). */
  disableStdLink?: boolean;
}

interface CompiledStdModule {
  modName: string;
  consts: Map<string, ConstDecl>;
  structs: Map<string, StructDecl>;
  fns: Map<string, FnDecl>;
  /** For each mangled fn/const/struct name, the set of mangled symbols inside this module it references. */
  deps: Map<string, Set<string>>;
}

const stdModuleCache = new Map<string, CompiledStdModule>();

function resolveStdDirCandidates(options: StdLinkOptions): string[] {
  const dirs: string[] = [];
  if (options.modulePaths) {
    for (const p of options.modulePaths) dirs.push(join(p, "std"));
  }
  if (options.baseDir) {
    dirs.push(join(options.baseDir, "packages", "std"));
  }
  // Package-relative path (works in src/ and dist/ regardless of process.cwd())
  try {
    if (typeof import.meta?.url === "string" && import.meta.url.startsWith("file://")) {
      const urlPath = decodeURIComponent(new URL("..", import.meta.url).pathname);
      dirs.push(join(urlPath, "packages", "std"));
    }
  } catch {
    // ignore in restricted environments
  }
  if (typeof process !== "undefined" && typeof process.cwd === "function") {
    dirs.push(join(process.cwd(), "packages", "std"));
  }
  // Browser Playground VFS default location
  dirs.push("/workspace/packages/std");
  return dirs;
}

function readStdSource(modName: string, options: StdLinkOptions): string | null {
  const vmods = options.virtualModules;
  if (vmods) {
    for (const k of [`std/${modName}`, `std/${modName}.verin`, `/workspace/packages/std/${modName}.verin`]) {
      if (k in vmods) return vmods[k]!;
    }
  }
  for (const dir of resolveStdDirCandidates(options)) {
    const full = resolve(dir, `${modName}.verin`);
    if (existsSync(full)) {
      return readFileSync(full, "utf8");
    }
  }
  return null;
}

function mangle(modName: string, sym: string): string {
  return `__std_${modName}__${sym}`;
}

function renameTypeName(tn: string | undefined, structRenames: Map<string, string>): string | undefined {
  if (!tn) return tn;
  let s = tn.trim();
  let prefix = "";
  let suffix = "";
  if (s.startsWith("soa ")) { prefix = "soa "; s = s.slice(4).trim(); }
  else if (s.startsWith("aos ")) { prefix = "aos "; s = s.slice(4).trim(); }
  if (s.endsWith("?")) { suffix = "?" + suffix; s = s.slice(0, -1).trim(); }
  if (s.endsWith("[]")) { suffix = "[]" + suffix; s = s.slice(0, -2).trim(); }
  const mapped = structRenames.get(s);
  return mapped ? `${prefix}${mapped}${suffix}` : tn;
}

function rewriteInternalExpr(
  expr: Expr,
  fnRenames: Map<string, string>,
  constRenames: Map<string, string>,
  structRenames: Map<string, string>,
  shadowed: Set<string>,
  depsOut: Set<string>,
): Expr {
  switch (expr.kind) {
    case "ident": {
      if (!shadowed.has(expr.name)) {
        const cm = constRenames.get(expr.name);
        if (cm) { depsOut.add(cm); return { ...expr, name: cm }; }
        const fm = fnRenames.get(expr.name);
        if (fm) { depsOut.add(fm); return { ...expr, name: fm }; }
      }
      return expr;
    }
    case "struct_lit": {
      const sm = structRenames.get(expr.structName);
      if (sm) depsOut.add(sm);
      return {
        ...expr,
        structName: sm ?? expr.structName,
        entries: expr.entries.map((en) => ({
          ...en,
          value: rewriteInternalExpr(en.value, fnRenames, constRenames, structRenames, shadowed, depsOut),
        })),
      };
    }
    case "struct_with":
      return {
        ...expr,
        base: rewriteInternalExpr(expr.base, fnRenames, constRenames, structRenames, shadowed, depsOut),
        entries: expr.entries.map((en) => ({
          ...en,
          value: rewriteInternalExpr(en.value, fnRenames, constRenames, structRenames, shadowed, depsOut),
        })),
      };
    case "typed_array": {
      const sm = structRenames.get(expr.elemType);
      if (sm) depsOut.add(sm);
      return {
        ...expr,
        elemType: sm ?? expr.elemType,
        sizeExpr: expr.sizeExpr ? rewriteInternalExpr(expr.sizeExpr, fnRenames, constRenames, structRenames, shadowed, depsOut) : undefined,
        capExpr: expr.capExpr ? rewriteInternalExpr(expr.capExpr, fnRenames, constRenames, structRenames, shadowed, depsOut) : undefined,
        fillExpr: expr.fillExpr ? rewriteInternalExpr(expr.fillExpr, fnRenames, constRenames, structRenames, shadowed, depsOut) : undefined,
      };
    }
    case "binary":
      return {
        ...expr,
        left: rewriteInternalExpr(expr.left, fnRenames, constRenames, structRenames, shadowed, depsOut),
        right: rewriteInternalExpr(expr.right, fnRenames, constRenames, structRenames, shadowed, depsOut),
      };
    case "unary":
    case "spread":
    case "try":
    case "try_propagate":
      return { ...expr, expr: rewriteInternalExpr(expr.expr, fnRenames, constRenames, structRenames, shadowed, depsOut) };
    case "ternary":
      return {
        ...expr,
        cond: rewriteInternalExpr(expr.cond, fnRenames, constRenames, structRenames, shadowed, depsOut),
        thenExpr: rewriteInternalExpr(expr.thenExpr, fnRenames, constRenames, structRenames, shadowed, depsOut),
        elseExpr: rewriteInternalExpr(expr.elseExpr, fnRenames, constRenames, structRenames, shadowed, depsOut),
      };
    case "if_expr":
      return {
        ...expr,
        cond: rewriteInternalExpr(expr.cond, fnRenames, constRenames, structRenames, shadowed, depsOut),
        thenExpr: rewriteInternalExpr(expr.thenExpr, fnRenames, constRenames, structRenames, shadowed, depsOut),
        elseExpr: rewriteInternalExpr(expr.elseExpr, fnRenames, constRenames, structRenames, shadowed, depsOut),
      };
    case "prop":
      return { ...expr, object: rewriteInternalExpr(expr.object, fnRenames, constRenames, structRenames, shadowed, depsOut) };
    case "index":
      return {
        ...expr,
        object: rewriteInternalExpr(expr.object, fnRenames, constRenames, structRenames, shadowed, depsOut),
        index: rewriteInternalExpr(expr.index, fnRenames, constRenames, structRenames, shadowed, depsOut),
      };
    case "range":
      return {
        ...expr,
        start: rewriteInternalExpr(expr.start, fnRenames, constRenames, structRenames, shadowed, depsOut),
        end: rewriteInternalExpr(expr.end, fnRenames, constRenames, structRenames, shadowed, depsOut),
      };
    case "call":
      return {
        ...expr,
        callee: rewriteInternalExpr(expr.callee, fnRenames, constRenames, structRenames, shadowed, depsOut),
        args: expr.args.map((a) => rewriteInternalExpr(a, fnRenames, constRenames, structRenames, shadowed, depsOut)),
        namedArgs: expr.namedArgs.map((na) => ({
          ...na,
          value: rewriteInternalExpr(na.value, fnRenames, constRenames, structRenames, shadowed, depsOut),
        })),
      };
    case "list":
      return {
        ...expr,
        items: expr.items.map((it) => rewriteInternalExpr(it, fnRenames, constRenames, structRenames, shadowed, depsOut)),
      };
    case "record":
      return {
        ...expr,
        entries: expr.entries.map((en) => ({
          ...en,
          value: rewriteInternalExpr(en.value, fnRenames, constRenames, structRenames, shadowed, depsOut),
        })),
      };
    case "string":
      return {
        ...expr,
        parts: expr.parts.map((p) =>
          p.kind === "expr"
            ? { ...p, expr: rewriteInternalExpr(p.expr, fnRenames, constRenames, structRenames, shadowed, depsOut) }
            : p,
        ),
      };
    default:
      return expr;
  }
}

function rewriteInternalStmts(
  stmts: Stmt[],
  fnRenames: Map<string, string>,
  constRenames: Map<string, string>,
  structRenames: Map<string, string>,
  shadowed: Set<string>,
  depsOut: Set<string>,
): Stmt[] {
  const localShadow = new Set(shadowed);
  const out: Stmt[] = [];
  for (const s of stmts) {
    if (s.kind === "assign") {
      const v = rewriteInternalExpr(s.value, fnRenames, constRenames, structRenames, localShadow, depsOut);
      const tn = renameTypeName(s.typeName, structRenames);
      if (tn && s.typeName && tn !== s.typeName) {
        const bare = tn.replace(/^(?:soa|aos)\s+/, "").replace(/\?$/, "").replace(/\[\]$/, "").trim();
        depsOut.add(bare);
      }
      localShadow.add(s.name);
      out.push({ ...s, value: v, ...(tn !== undefined ? { typeName: tn } : {}) });
    } else if (s.kind === "index_assign") {
      out.push({
        ...s,
        target: rewriteInternalExpr(s.target, fnRenames, constRenames, structRenames, localShadow, depsOut),
        index: rewriteInternalExpr(s.index, fnRenames, constRenames, structRenames, localShadow, depsOut),
        value: rewriteInternalExpr(s.value, fnRenames, constRenames, structRenames, localShadow, depsOut),
      });
    } else if (s.kind === "return") {
      out.push({
        ...s,
        value: s.value ? rewriteInternalExpr(s.value, fnRenames, constRenames, structRenames, localShadow, depsOut) : undefined,
      });
    } else if (s.kind === "expr") {
      out.push({
        ...s,
        expr: rewriteInternalExpr(s.expr, fnRenames, constRenames, structRenames, localShadow, depsOut),
      });
    } else if (s.kind === "if") {
      out.push({
        ...s,
        cond: rewriteInternalExpr(s.cond, fnRenames, constRenames, structRenames, localShadow, depsOut),
        thenBranch: rewriteInternalStmts(s.thenBranch, fnRenames, constRenames, structRenames, localShadow, depsOut),
        elseBranch: rewriteInternalStmts(s.elseBranch, fnRenames, constRenames, structRenames, localShadow, depsOut),
      });
    } else if (s.kind === "for") {
      const iter = rewriteInternalExpr(s.iterable, fnRenames, constRenames, structRenames, localShadow, depsOut);
      const sub = new Set(localShadow);
      sub.add(s.iterVar);
      out.push({
        ...s,
        iterable: iter,
        body: rewriteInternalStmts(s.body, fnRenames, constRenames, structRenames, sub, depsOut),
      });
    } else if (s.kind === "repeat") {
      out.push({
        ...s,
        until: s.until ? rewriteInternalExpr(s.until, fnRenames, constRenames, structRenames, localShadow, depsOut) : undefined,
        body: s.body ? rewriteInternalStmts(s.body, fnRenames, constRenames, structRenames, localShadow, depsOut) : undefined,
        fallbackBlock: s.fallbackBlock
          ? rewriteInternalStmts(s.fallbackBlock, fnRenames, constRenames, structRenames, localShadow, depsOut)
          : undefined,
      });
    } else {
      out.push(s);
    }
  }
  return out;
}

function loadStdModule(modName: string, options: StdLinkOptions): CompiledStdModule | null {
  const cached = stdModuleCache.get(modName);
  if (cached) return cached;
  const src = readStdSource(modName, options);
  if (!src) return null;
  const parsed = parse(src);

  const fnRenames = new Map<string, string>();
  const constRenames = new Map<string, string>();
  const structRenames = new Map<string, string>();
  for (const fn of parsed.fns) fnRenames.set(fn.name, mangle(modName, fn.name));
  for (const co of parsed.consts ?? []) constRenames.set(co.name, mangle(modName, co.name));
  for (const st of parsed.structs ?? []) structRenames.set(st.name, mangle(modName, st.name));

  const consts = new Map<string, ConstDecl>();
  const structs = new Map<string, StructDecl>();
  const fns = new Map<string, FnDecl>();
  const deps = new Map<string, Set<string>>();

  for (const st of parsed.structs ?? []) {
    const mName = structRenames.get(st.name)!;
    const d = new Set<string>();
    const newFields = st.fields.map((f) => {
      const tn = renameTypeName(f.typeName, structRenames) ?? f.typeName;
      if (tn !== f.typeName) {
        const bare = tn.replace(/^(?:soa|aos)\s+/, "").replace(/\?$/, "").replace(/\[\]$/, "").trim();
        d.add(bare);
      }
      return {
        ...f,
        typeName: tn,
        defaultExpr: f.defaultExpr ? rewriteInternalExpr(f.defaultExpr, fnRenames, constRenames, structRenames, new Set(), d) : undefined,
      };
    });
    structs.set(mName, { ...st, name: mName, fields: newFields });
    deps.set(mName, d);
  }

  for (const co of parsed.consts ?? []) {
    const mName = constRenames.get(co.name)!;
    const d = new Set<string>();
    const tn = renameTypeName(co.typeName, structRenames);
    const val = rewriteInternalExpr(co.value, fnRenames, constRenames, structRenames, new Set(), d);
    consts.set(mName, { ...co, name: mName, value: val, ...(tn !== undefined ? { typeName: tn } : {}) });
    deps.set(mName, d);
  }

  for (const fn of parsed.fns) {
    const mName = fnRenames.get(fn.name)!;
    const d = new Set<string>();
    const paramShadow = new Set<string>(fn.params.map((p) => p.name));
    const newParams = fn.params.map((p) => {
      const tn = renameTypeName(p.typeName, structRenames);
      if (tn && p.typeName && tn !== p.typeName) {
        const bare = tn.replace(/^(?:soa|aos)\s+/, "").replace(/\?$/, "").replace(/\[\]$/, "").trim();
        d.add(bare);
      }
      return {
        ...p,
        ...(tn !== undefined ? { typeName: tn } : {}),
        defaultExpr: p.defaultExpr ? rewriteInternalExpr(p.defaultExpr, fnRenames, constRenames, structRenames, paramShadow, d) : undefined,
      };
    });
    const rType = renameTypeName(fn.returnType, structRenames);
    if (rType && fn.returnType && rType !== fn.returnType) {
      const bare = rType.replace(/^(?:soa|aos)\s+/, "").replace(/\?$/, "").replace(/\[\]$/, "").trim();
      d.add(bare);
    }
    const newBody = rewriteInternalStmts(fn.body, fnRenames, constRenames, structRenames, paramShadow, d);
    fns.set(mName, {
      ...fn,
      name: mName,
      exported: false,
      params: newParams,
      ...(rType !== undefined ? { returnType: rType } : {}),
      body: newBody,
    });
    deps.set(mName, d);
  }

  const compiled: CompiledStdModule = { modName, consts, structs, fns, deps };
  stdModuleCache.set(modName, compiled);
  return compiled;
}

interface StdCallTarget {
  mod: string;
  fn: string;
  /** Optional min/max arity check (if omitted, matches any arity). */
  minArgs?: number;
  maxArgs?: number;
  /** If true, left-fold >= 2 args into binary calls (`path.join(a, b, c)`). */
  leftFold?: boolean;
}

/**
 * Namespace-qualified calls (`ns.method(...)` or `ns.sub.method(...)`) rewritten
 * directly to single-source `.verin` implementations in `packages/std/`.
 */
const STD_NS_CALLS: Record<string, StdCallTarget> = {
  // Step 0: existing packages/std/{path,ip,glob}.verin
  "path.norm": { mod: "path", fn: "norm", minArgs: 1, maxArgs: 1 },
  "path.join": { mod: "path", fn: "join", minArgs: 2, leftFold: true },
  "path.dir": { mod: "path", fn: "dir", minArgs: 1, maxArgs: 1 },
  "path.base": { mod: "path", fn: "base", minArgs: 1, maxArgs: 1 },
  "path.ext": { mod: "path", fn: "ext", minArgs: 1, maxArgs: 1 },
  "glob.match": { mod: "glob", fn: "match", minArgs: 2, maxArgs: 2 },
  "glob.compile": { mod: "glob", fn: "compile", minArgs: 1, maxArgs: 1 },
  "ip.parse": { mod: "ip", fn: "parse", minArgs: 1, maxArgs: 1 },
  "ip.cidr.has": { mod: "ip", fn: "cidrHas", minArgs: 2, maxArgs: 2 },
  "ip.is.private": { mod: "ip", fn: "isPrivate", minArgs: 1, maxArgs: 1 },
  "ip.is.loopback": { mod: "ip", fn: "isLoopback", minArgs: 1, maxArgs: 1 },

  // Tier 1a: packages/std/encoding.verin
  "bytes.hex.encode": { mod: "encoding", fn: "hexEncode", minArgs: 1, maxArgs: 1 },
  "bytes.hex.decode": { mod: "encoding", fn: "hexDecode", minArgs: 1, maxArgs: 1 },
  "bytes.base64.encode": { mod: "encoding", fn: "base64Encode", minArgs: 1, maxArgs: 1 },
  "bytes.base64.decode": { mod: "encoding", fn: "base64Decode", minArgs: 1, maxArgs: 1 },
  "bytes.base64.url.encode": { mod: "encoding", fn: "base64UrlEncode", minArgs: 1, maxArgs: 1 },
  "bytes.base64.url.decode": { mod: "encoding", fn: "base64UrlDecode", minArgs: 1, maxArgs: 1 },
  "bytes.utf8.valid": { mod: "encoding", fn: "utf8Valid", minArgs: 1, maxArgs: 1 },
  "encoding.hexEncode": { mod: "encoding", fn: "hexEncode", minArgs: 1, maxArgs: 1 },
  "encoding.hexDecode": { mod: "encoding", fn: "hexDecode", minArgs: 1, maxArgs: 1 },
  "encoding.base64Encode": { mod: "encoding", fn: "base64Encode", minArgs: 1, maxArgs: 1 },
  "encoding.base64Decode": { mod: "encoding", fn: "base64Decode", minArgs: 1, maxArgs: 1 },
  "encoding.base64UrlEncode": { mod: "encoding", fn: "base64UrlEncode", minArgs: 1, maxArgs: 1 },
  "encoding.base64UrlDecode": { mod: "encoding", fn: "base64UrlDecode", minArgs: 1, maxArgs: 1 },
  "encoding.utf8Valid": { mod: "encoding", fn: "utf8Valid", minArgs: 1, maxArgs: 1 },
  "encoding.uriEncode": { mod: "encoding", fn: "uriEncode", minArgs: 1, maxArgs: 1 },
  "encoding.uriDecode": { mod: "encoding", fn: "uriDecode", minArgs: 1, maxArgs: 1 },
  "crypto.base64Encode": { mod: "encoding", fn: "base64Encode", minArgs: 1, maxArgs: 1 },
  "crypto.base64Decode": { mod: "encoding", fn: "base64DecodeStr", minArgs: 1, maxArgs: 1 },
  "crypto.blake3": { mod: "crypto", fn: "blake3", minArgs: 1, maxArgs: 1 },
  "crypto.blake3.bytes": { mod: "crypto", fn: "blake3Bytes", minArgs: 1, maxArgs: 1 },
  "crypto.sha512": { mod: "crypto", fn: "sha512", minArgs: 1, maxArgs: 1 },
  "crypto.sha512.bytes": { mod: "crypto", fn: "sha512Bytes", minArgs: 1, maxArgs: 1 },
  "crypto.aead.chacha20.seal": { mod: "crypto", fn: "chacha20Seal", minArgs: 3, maxArgs: 4 },
  "crypto.aead.chacha20.open": { mod: "crypto", fn: "chacha20Open", minArgs: 3, maxArgs: 4 },
  "crypto.aead.aes256gcm.seal": { mod: "crypto", fn: "aes256GcmSeal", minArgs: 3, maxArgs: 4 },
  "crypto.aead.aes256gcm.open": { mod: "crypto", fn: "aes256GcmOpen", minArgs: 3, maxArgs: 4 },
  "crypto.x25519.keygen": { mod: "crypto", fn: "x25519Keygen", minArgs: 0, maxArgs: 0 },
  "crypto.x25519.shared": { mod: "crypto", fn: "x25519Shared", minArgs: 2, maxArgs: 2 },
  "crypto.ed25519.keygen": { mod: "crypto", fn: "ed25519Keygen", minArgs: 0, maxArgs: 0 },
  "crypto.ed25519.sign": { mod: "crypto", fn: "ed25519Sign", minArgs: 2, maxArgs: 2 },
  "crypto.ed25519.verify": { mod: "crypto", fn: "ed25519Verify", minArgs: 3, maxArgs: 3 },
  "crypto.hmac.sha256": { mod: "crypto", fn: "hmacSha256", minArgs: 2, maxArgs: 2 },
  "crypto.hmacSha256": { mod: "crypto", fn: "hmacSha256", minArgs: 2, maxArgs: 2 },
  "crypto.hmac.sha512": { mod: "crypto", fn: "hmacSha512", minArgs: 2, maxArgs: 2 },
  "crypto.hkdf.sha256": { mod: "crypto", fn: "hkdfSha256", minArgs: 3, maxArgs: 4 },
  "crypto.scrypt": { mod: "crypto", fn: "scrypt", minArgs: 2, maxArgs: 4 },

  // Tier 1b: packages/std/data.verin & packages/std/checksum.verin
  "data.csv": { mod: "data", fn: "csv", minArgs: 1, maxArgs: 1 },
  "data.ndjson": { mod: "data", fn: "ndjson", minArgs: 1, maxArgs: 1 },
  "bytes.crc32": { mod: "checksum", fn: "crc32", minArgs: 1, maxArgs: 1 },
  "bytes.crc32c": { mod: "checksum", fn: "crc32c", minArgs: 1, maxArgs: 1 },
  "bytes.xxhash32": { mod: "checksum", fn: "xxhash32", minArgs: 1, maxArgs: 2 },
  "bytes.xxhash64": { mod: "checksum", fn: "xxhash64", minArgs: 1, maxArgs: 2 },

  // Tier 1c: packages/std/str.verin (canonical dot-hierarchical lowercase + legacy camelCase)
  "str.is.ascii": { mod: "str", fn: "isAscii", minArgs: 1, maxArgs: 1 },
  "str.is.blank": { mod: "str", fn: "isBlank", minArgs: 1, maxArgs: 1 },
  "str.is.int": { mod: "str", fn: "isInt", minArgs: 1, maxArgs: 1 },
  "str.eq.nocase": { mod: "str", fn: "eqNocase", minArgs: 2, maxArgs: 2 },
  "str.trim.start": { mod: "str", fn: "trimStart", minArgs: 1, maxArgs: 1 },
  "str.trim.end": { mod: "str", fn: "trimEnd", minArgs: 1, maxArgs: 1 },
  "str.strip.prefix": { mod: "str", fn: "stripPrefix", minArgs: 2, maxArgs: 2 },
  "str.strip.suffix": { mod: "str", fn: "stripSuffix", minArgs: 2, maxArgs: 2 },
  "str.isAscii": { mod: "str", fn: "isAscii", minArgs: 1, maxArgs: 1 },
  "str.isBlank": { mod: "str", fn: "isBlank", minArgs: 1, maxArgs: 1 },
  "str.isInt": { mod: "str", fn: "isInt", minArgs: 1, maxArgs: 1 },
  "str.lower": { mod: "str", fn: "lower", minArgs: 1, maxArgs: 1 },
  "str.upper": { mod: "str", fn: "upper", minArgs: 1, maxArgs: 1 },
  "str.eqNocase": { mod: "str", fn: "eqNocase", minArgs: 2, maxArgs: 2 },
  "str.trim": { mod: "str", fn: "trim", minArgs: 1, maxArgs: 1 },
  "str.trimStart": { mod: "str", fn: "trimStart", minArgs: 1, maxArgs: 1 },
  "str.trimEnd": { mod: "str", fn: "trimEnd", minArgs: 1, maxArgs: 1 },
  "str.stripPrefix": { mod: "str", fn: "stripPrefix", minArgs: 2, maxArgs: 2 },
  "str.stripSuffix": { mod: "str", fn: "stripSuffix", minArgs: 2, maxArgs: 2 },
  "str.before": { mod: "str", fn: "before", minArgs: 2, maxArgs: 2 },
  "str.after": { mod: "str", fn: "after", minArgs: 2, maxArgs: 2 },
  "str.replace": { mod: "str", fn: "replace", minArgs: 3, maxArgs: 3 },
  "str.find.last": { mod: "str", fn: "findLast", minArgs: 2, maxArgs: 2 },
  "str.reverse": { mod: "collections", fn: "reverse", minArgs: 1, maxArgs: 1 },
  "collections.reverse": { mod: "collections", fn: "reverse", minArgs: 1, maxArgs: 1 },

  // Tier 2: packages/std/{json,bytes}.verin
  "json.decode": { mod: "json", fn: "decode", minArgs: 1, maxArgs: 1 },
  "bytes.find": { mod: "bytes", fn: "find", minArgs: 2, maxArgs: 3 },
  "bytes.find.last": { mod: "bytes", fn: "findLast", minArgs: 2, maxArgs: 2 },
  "bytes.find.bytes": { mod: "bytes", fn: "findBytes", minArgs: 2, maxArgs: 3 },
  "bytes.find.any": { mod: "bytes", fn: "findAny", minArgs: 2, maxArgs: 3 },
  "bytes.count": { mod: "bytes", fn: "count", minArgs: 2, maxArgs: 2 },
  "bytes.eq": { mod: "bytes", fn: "eq", minArgs: 2, maxArgs: 2 },
  "bytes.cmp": { mod: "bytes", fn: "cmp", minArgs: 2, maxArgs: 2 },
  "bytes.starts": { mod: "bytes", fn: "starts", minArgs: 2, maxArgs: 2 },
  "bytes.ends": { mod: "bytes", fn: "ends", minArgs: 2, maxArgs: 2 },
  "bytes.copy": { mod: "bytes", fn: "copy", minArgs: 3, maxArgs: 5 },
  "bytes.xor": { mod: "bytes", fn: "xorMask", minArgs: 2, maxArgs: 2 },
  "u8.is.digit": { mod: "bytes", fn: "isDigit", minArgs: 1, maxArgs: 1 },
  "u8.is.hex": { mod: "bytes", fn: "isHex", minArgs: 1, maxArgs: 1 },
  "u8.is.alpha": { mod: "bytes", fn: "isAlpha", minArgs: 1, maxArgs: 1 },
  "u8.is.alnum": { mod: "bytes", fn: "isAlnum", minArgs: 1, maxArgs: 1 },
  "u8.is.ws": { mod: "bytes", fn: "isWs", minArgs: 1, maxArgs: 1 },
  "u8.is.ascii": { mod: "bytes", fn: "isAsciiByte", minArgs: 1, maxArgs: 1 },
  "crypto.eq": { mod: "crypto", fn: "eq", minArgs: 2, maxArgs: 2 },
  "crypto.sha256": { mod: "crypto", fn: "sha256", minArgs: 1, maxArgs: 1 },
  "crypto.sha256.bytes": { mod: "crypto", fn: "sha256Bytes", minArgs: 1, maxArgs: 1 },
  "crypto.batch.xorCtr": { mod: "crypto", fn: "batchXorCtr", minArgs: 2, maxArgs: 2 },
  "crypto.batch.pbkdf2Mix": { mod: "crypto", fn: "batchPbkdf2Mix", minArgs: 2, maxArgs: 2 },

  // GPU-accelerated stdlib (#28): packages/std/linalg.verin + selective high-intensity batch offload
  "linalg.matmul": { mod: "linalg", fn: "matmul", minArgs: 5, maxArgs: 5 },
  "linalg.matvec": { mod: "linalg", fn: "matvec", minArgs: 4, maxArgs: 4 },
  "linalg.dot": { mod: "linalg", fn: "dot", minArgs: 2, maxArgs: 2 },
  "linalg.softmax": { mod: "linalg", fn: "softmax", minArgs: 1, maxArgs: 1 },
  "linalg.layernorm": { mod: "linalg", fn: "layernorm", minArgs: 2, maxArgs: 2 },
  "linalg.conv2d": { mod: "linalg", fn: "conv2d", minArgs: 6, maxArgs: 6 },
  "linalg.fft": { mod: "linalg", fn: "fft", minArgs: 2, maxArgs: 2 },
  "linalg.reduce.sum": { mod: "linalg", fn: "reduceSum", minArgs: 1, maxArgs: 1 },
  "linalg.reduce.min": { mod: "linalg", fn: "reduceMin", minArgs: 1, maxArgs: 1 },
  "linalg.reduce.max": { mod: "linalg", fn: "reduceMax", minArgs: 1, maxArgs: 1 },
  "linalg.radixSort": { mod: "linalg", fn: "radixSort", minArgs: 1, maxArgs: 1 },
  "ip.cidr.filterBatch": { mod: "ip", fn: "cidrFilterBatch", minArgs: 3, maxArgs: 3 },
  "data.col.whereGt": { mod: "data", fn: "colWhereGt", minArgs: 2, maxArgs: 2 },
  "data.col.sumWhereGt": { mod: "data", fn: "colSumWhereGt", minArgs: 2, maxArgs: 2 },
  "data.col.countWhereGt": { mod: "data", fn: "colCountWhereGt", minArgs: 2, maxArgs: 2 },
  "cli.parse": { mod: "cli", fn: "parse", minArgs: 2, maxArgs: 2 },
  "cli.help": { mod: "cli", fn: "help", minArgs: 1, maxArgs: 1 },
};

/**
 * Unambiguous instance method chains (`recv.hex.encode()`, `recv.base64.encode()`,
 * `recv.base64.url.encode()`, `recv.utf8.valid()`, `recv.crc32()`, `recv.crc32c()`,
 * `recv.xxhash32(...)`, `s.uri.encode()`, `s.eq.nocase(...)`, `arr.bsearch(...)`,
 * `h.heap.push(...)`, `b.find.bytes(...)`, etc.) rewritten to `fn(recv, ...args)`.
 */
const STD_METHOD_CHAINS: Record<string, StdCallTarget> = {
  "hex.encode": { mod: "encoding", fn: "hexEncode", minArgs: 0, maxArgs: 0 },
  "base64.encode": { mod: "encoding", fn: "base64Encode", minArgs: 0, maxArgs: 0 },
  "base64.url.encode": { mod: "encoding", fn: "base64UrlEncode", minArgs: 0, maxArgs: 0 },
  "utf8.valid": { mod: "encoding", fn: "utf8Valid", minArgs: 0, maxArgs: 0 },
  "uri.encode": { mod: "encoding", fn: "uriEncode", minArgs: 0, maxArgs: 0 },
  "uri.decode": { mod: "encoding", fn: "uriDecode", minArgs: 0, maxArgs: 0 },
  "uriEncode": { mod: "encoding", fn: "uriEncode", minArgs: 0, maxArgs: 0 },
  "uriDecode": { mod: "encoding", fn: "uriDecode", minArgs: 0, maxArgs: 0 },
  "crc32": { mod: "checksum", fn: "crc32", minArgs: 0, maxArgs: 0 },
  "crc32c": { mod: "checksum", fn: "crc32c", minArgs: 0, maxArgs: 0 },
  "xxhash32": { mod: "checksum", fn: "xxhash32", minArgs: 0, maxArgs: 1 },
  "xxhash64": { mod: "checksum", fn: "xxhash64", minArgs: 0, maxArgs: 1 },
  "eq.nocase": { mod: "str", fn: "eqNocase", minArgs: 1, maxArgs: 1 },
  "strip.prefix": { mod: "str", fn: "stripPrefix", minArgs: 1, maxArgs: 1 },
  "strip.suffix": { mod: "str", fn: "stripSuffix", minArgs: 1, maxArgs: 1 },
  "trim.start": { mod: "str", fn: "trimStart", minArgs: 0, maxArgs: 0 },
  "trim.end": { mod: "str", fn: "trimEnd", minArgs: 0, maxArgs: 0 },
  "is.blank": { mod: "str", fn: "isBlank", minArgs: 0, maxArgs: 0 },
  "is.int": { mod: "str", fn: "isInt", minArgs: 0, maxArgs: 0 },
  "isInt": { mod: "str", fn: "isInt", minArgs: 0, maxArgs: 0 },
  "lower": { mod: "str", fn: "lower", minArgs: 0, maxArgs: 0 },
  "upper": { mod: "str", fn: "upper", minArgs: 0, maxArgs: 0 },
  "trim": { mod: "str", fn: "trim", minArgs: 0, maxArgs: 0 },
  "before": { mod: "str", fn: "before", minArgs: 1, maxArgs: 1 },
  "after": { mod: "str", fn: "after", minArgs: 1, maxArgs: 1 },
  "replace": { mod: "str", fn: "replace", minArgs: 2, maxArgs: 2 },
  "find.last": { mod: "str", fn: "findLast", minArgs: 1, maxArgs: 1 },
  // Tier 2: packages/std/{collections,bytes}.verin
  "bsearch": { mod: "collections", fn: "bsearch", minArgs: 1, maxArgs: 1 },
  "heap.push": { mod: "collections", fn: "heapPush", minArgs: 1, maxArgs: 1 },
  "heap.pop": { mod: "collections", fn: "heapPop", minArgs: 0, maxArgs: 0 },
  "reverse": { mod: "collections", fn: "reverse", minArgs: 0, maxArgs: 0 },
  "flat": { mod: "collections", fn: "flat", minArgs: 0, maxArgs: 0 },
  "flatten": { mod: "collections", fn: "flat", minArgs: 0, maxArgs: 0 },
  "find.bytes": { mod: "bytes", fn: "findBytes", minArgs: 1, maxArgs: 2 },
  "find.any": { mod: "bytes", fn: "findAny", minArgs: 1, maxArgs: 2 },
  "count": { mod: "bytes", fn: "count", minArgs: 1, maxArgs: 1 },
  "eq": { mod: "bytes", fn: "eq", minArgs: 1, maxArgs: 1 },
  "cmp": { mod: "bytes", fn: "cmp", minArgs: 1, maxArgs: 1 },
  "match": { mod: "glob", fn: "matchCompiled", minArgs: 1, maxArgs: 1 },
  // Cycle 4: ASCII byte predicates, varint push, multi-needle string predicates
  "is.digit": { mod: "bytes", fn: "isDigit", minArgs: 0, maxArgs: 0 },
  "is.hex": { mod: "bytes", fn: "isHex", minArgs: 0, maxArgs: 0 },
  "is.alpha": { mod: "bytes", fn: "isAlpha", minArgs: 0, maxArgs: 0 },
  "is.alnum": { mod: "bytes", fn: "isAlnum", minArgs: 0, maxArgs: 0 },
  "is.ws": { mod: "bytes", fn: "isWs", minArgs: 0, maxArgs: 0 },
  "is.ascii": { mod: "str", fn: "isAscii", minArgs: 0, maxArgs: 0 },
  "push.uleb128": { mod: "bytes", fn: "pushUleb128", minArgs: 1, maxArgs: 1 },
  "push.varint": { mod: "bytes", fn: "pushUleb128", minArgs: 1, maxArgs: 1 },
  "push.zigzag": { mod: "bytes", fn: "pushZigzag", minArgs: 1, maxArgs: 1 },
  "push.hex": { mod: "str", fn: "pushHex", minArgs: 1, maxArgs: 1 },
  "has.any": { mod: "str", fn: "hasAny", minArgs: 1, maxArgs: 1 },
  "starts.any": { mod: "str", fn: "startsAny", minArgs: 1, maxArgs: 1 },
  "ends.any": { mod: "str", fn: "endsAny", minArgs: 1, maxArgs: 1 },
  // Cycle 8: str.parse.* (i64/u64/hex) and extended Cursor scanners
  "parse.i64": { mod: "str", fn: "parseI64", minArgs: 0, maxArgs: 0 },
  "parse.u64": { mod: "str", fn: "parseU64", minArgs: 0, maxArgs: 0 },
  "parse.hex": { mod: "str", fn: "parseHex", minArgs: 0, maxArgs: 0 },
  "take.digits": { mod: "cursor", fn: "takeDigits", minArgs: 0, maxArgs: 0 },
  "take.ident": { mod: "cursor", fn: "takeIdent", minArgs: 0, maxArgs: 0 },
  "take.until.any": { mod: "cursor", fn: "takeUntilAny", minArgs: 1, maxArgs: 1 },
  "skip.while.in": { mod: "cursor", fn: "skipWhileIn", minArgs: 1, maxArgs: 1 },
  "read.u64.dec": { mod: "cursor", fn: "readU64Dec", minArgs: 0, maxArgs: 0 },
  "read.u64.hex": { mod: "cursor", fn: "readU64Hex", minArgs: 0, maxArgs: 0 },
  "read.uleb128": { mod: "cursor", fn: "readUleb128", minArgs: 0, maxArgs: 0 },
  "read.varint": { mod: "cursor", fn: "readUleb128", minArgs: 0, maxArgs: 0 },
  "read.zigzag": { mod: "cursor", fn: "readZigzag", minArgs: 0, maxArgs: 0 },
  "copy": { mod: "bytes", fn: "copy", minArgs: 2, maxArgs: 4 },
};

function extractPropChain(e: Expr): { root: Expr; chain: string[] } {
  const parts: string[] = [];
  let cur: Expr = e;
  while (cur.kind === "prop") {
    parts.push(cur.prop);
    cur = cur.object;
  }
  parts.reverse();
  return { root: cur, chain: parts };
}

/**
 * Auto-links and tree-shakes pure `.verin` stdlib functions referenced by `program`.
 */
export function linkStdlib(program: Program, options: StdLinkOptions = {}): Program {
  if (options.disableStdLink) return program;

  const topShadow = new Set<string>();
  for (const v of program.vars) topShadow.add(v.name);
  for (const inp of program.inputs) topShadow.add(inp.name);
  for (const fn of program.fns) topShadow.add(fn.name);
  for (const vw of program.views) topShadow.add(vw.name);
  for (const co of program.consts ?? []) topShadow.add(co.name);
  for (const imp of program.imports ?? []) {
    if (imp.alias) topShadow.add(imp.alias);
  }

  // Track requested `(modName -> Set<mangledRootFn>)`
  const usedRoots = new Map<string, Set<string>>();
  const loadedMods = new Map<string, CompiledStdModule | null>();

  const getMod = (modName: string): CompiledStdModule | null => {
    if (loadedMods.has(modName)) return loadedMods.get(modName)!;
    const m = loadStdModule(modName, options);
    loadedMods.set(modName, m);
    return m;
  };

  const requestFn = (modName: string, fnName: string): string | null => {
    const mod = getMod(modName);
    if (!mod) return null;
    const mName = mangle(modName, fnName);
    if (!mod.fns.has(mName)) return null;
    let s = usedRoots.get(modName);
    if (!s) { s = new Set(); usedRoots.set(modName, s); }
    s.add(mName);
    return mName;
  };

  const isBytesTypeName = (t?: string): boolean => t === "bytes" || t === "u8[]";
  const BYTES_RETURNING_STD = new Set([
    "__std_bytes_xorMask",
    "__std_encoding_hexDecode",
    "__std_encoding_base64Decode",
    "__std_encoding_base64UrlDecode",
    "__std_crypto_sha256Bytes",
    "__std_crypto_sha512Bytes",
    "__std_crypto_blake3Bytes",
    "__std_crypto_hmacSha256Bytes",
    "__std_crypto_hmacSha512Bytes",
    "__std_crypto_hkdfSha256",
    "__std_crypto_scrypt",
    "__std_crypto_aeadChacha20Seal",
    "__std_crypto_aeadChacha20Open",
    "__std_crypto_aes256GcmSeal",
    "__std_crypto_aes256GcmOpen",
  ]);
  const isBytesExpr = (e: Expr, bVars: ReadonlySet<string>): boolean => {
    if (e.kind === "ident") return bVars.has(e.name);
    if (e.kind === "typed_array") return e.elemType === "u8" && !e.soa;
    if (e.kind === "call") {
      if (e.callee.kind === "ident") {
        if (e.callee.name === "bytes" || BYTES_RETURNING_STD.has(e.callee.name)) return true;
      } else if (e.callee.kind === "prop") {
        if (e.callee.prop === "bytes" && e.args.length === 0) return true;
        if (e.callee.prop === "randomBytes" && e.callee.object.kind === "ident" && e.callee.object.name === "crypto") return true;
      }
    }
    return false;
  };

  const topBytesVars = new Set<string>();
  for (const inp of program.inputs) {
    if (isBytesTypeName(inp.typeName)) topBytesVars.add(inp.name);
  }
  for (const co of program.consts ?? []) {
    if (isBytesTypeName(co.typeName) || isBytesExpr(co.value, topBytesVars)) topBytesVars.add(co.name);
  }
  for (const v of program.vars) {
    if (isBytesTypeName(v.typeName) || isBytesExpr(v.init, topBytesVars)) topBytesVars.add(v.name);
  }

  const rewriteExpr = (expr: Expr, scopeShadow: Set<string>, bytesVars: ReadonlySet<string> = topBytesVars): Expr => {
    switch (expr.kind) {
      case "call": {
        const newArgs = expr.args.map((a) => rewriteExpr(a, scopeShadow, bytesVars));
        const newNamed = expr.namedArgs.map((na) => ({ ...na, value: rewriteExpr(na.value, scopeShadow, bytesVars) }));

        if (newNamed.length === 0 && expr.callee.kind === "prop") {
          const { root, chain } = extractPropChain(expr.callee);
          // 1. Namespace-qualified call: `path.join(...)`, `ip.cidr.has(...)`, `bytes.hex.decode(...)`, `data.csv(...)`
          if (root.kind === "ident" && !scopeShadow.has(root.name) && chain.length >= 1) {
            const fullKey = `${root.name}.${chain.join(".")}`;
            const target = STD_NS_CALLS[fullKey];
            if (target) {
              const okMin = target.minArgs === undefined || newArgs.length >= target.minArgs;
              const okMax = target.maxArgs === undefined || newArgs.length <= target.maxArgs;
              if (okMin && okMax) {
                const mName = requestFn(target.mod, target.fn);
                if (mName) {
                  if (target.leftFold && newArgs.length > 2) {
                    let acc: Expr = {
                      kind: "call",
                      callee: { kind: "ident", name: mName, span: expr.callee.span },
                      args: [newArgs[0]!, newArgs[1]!],
                      namedArgs: [],
                      span: expr.span,
                    };
                    for (let i = 2; i < newArgs.length; i++) {
                      acc = {
                        kind: "call",
                        callee: { kind: "ident", name: mName, span: expr.callee.span },
                        args: [acc, newArgs[i]!],
                        namedArgs: [],
                        span: expr.span,
                      };
                    }
                    return acc;
                  }
                  return {
                    kind: "call",
                    callee: { kind: "ident", name: mName, span: expr.callee.span },
                    args: newArgs,
                    namedArgs: [],
                    span: expr.span,
                  };
                }
              }
            }
          }

          // 1b. Zero-cost inline lowering: `x.has.bit(mask)` -> `(x.and(mask)) != 0`
          if (chain.length >= 2 && chain[chain.length - 2] === "has" && chain[chain.length - 1] === "bit" && newArgs.length === 1) {
            let recvExpr: Expr = root;
            for (let j = 0; j < chain.length - 2; j++) {
              recvExpr = { kind: "prop", object: recvExpr, prop: chain[j]!, span: expr.callee.span };
            }
            const newRecv = rewriteExpr(recvExpr, scopeShadow, bytesVars);
            return {
              kind: "binary",
              op: "!=",
              left: {
                kind: "call",
                callee: { kind: "prop", object: newRecv, prop: "and", span: expr.callee.span },
                args: [newArgs[0]!],
                namedArgs: [],
                span: expr.span,
              },
              right: { kind: "int", value: 0, span: expr.span },
              span: expr.span,
            };
          }

          // 2. Unambiguous instance method chains: `b.hex.encode()`, `b.base64.url.encode()`, `b.crc32()`, etc.
          // Never rewrite `sys.*` capability calls (e.g. `sys.mem.copy`, `sys.ffi.*`, `sys.thread.*`) as std methods.
          const isSysRoot = root.kind === "ident" && root.name === "sys" && !scopeShadow.has("sys");
          if (chain.length >= 1 && !isSysRoot) {
            // Try longest suffix of chain first (up to 3 parts, e.g. `base64.url.encode`)
            for (let k = Math.min(3, chain.length); k >= 1; k--) {
              const suffix = chain.slice(chain.length - k).join(".");
              const target = STD_METHOD_CHAINS[suffix];
              if (!target) continue;
              // Skip if root is a bare namespace ident like `bytes` with `bytes.crc32(...)` (already matched above)
              const recvExpr = k === chain.length ? root : (() => {
                let r = root;
                for (let j = 0; j < chain.length - k; j++) r = { kind: "prop", object: r, prop: chain[j]! };
                return r;
              })();
              if (recvExpr.kind === "ident" && (recvExpr.name === "bytes" || recvExpr.name === "u8" || recvExpr.name === "str" || recvExpr.name === "crypto" || recvExpr.name === "json" || recvExpr.name === "glob" || recvExpr.name === "fs") && !scopeShadow.has(recvExpr.name)) continue;
              const okMin = target.minArgs === undefined || newArgs.length >= target.minArgs;
              const okMax = target.maxArgs === undefined || newArgs.length <= target.maxArgs;
              if (okMin && okMax) {
                const mName = requestFn(target.mod, target.fn);
                if (mName) {
                  const newRecv = rewriteExpr(recvExpr, scopeShadow, bytesVars);
                  return {
                    kind: "call",
                    callee: { kind: "ident", name: mName, span: expr.callee.span },
                    args: [newRecv, ...newArgs],
                    namedArgs: [],
                    span: expr.span,
                  };
                }
              }
            }

            // 2b. Cycle 65: Type-disambiguated `bytes` instance methods (`b.xor`, `b.find`, `b.starts`, `b.ends`) -> packages/std/bytes.verin!
            const lastMethod = chain[chain.length - 1]!;
            if (lastMethod === "xor" || lastMethod === "find" || lastMethod === "starts" || lastMethod === "ends") {
              const recvExpr = chain.length === 1 ? root : (() => {
                let r = root;
                for (let j = 0; j < chain.length - 1; j++) r = { kind: "prop", object: r, prop: chain[j]! };
                return r;
              })();
              const isBareNs =
                recvExpr.kind === "ident" &&
                (recvExpr.name === "bytes" || recvExpr.name === "u8" || recvExpr.name === "str" || recvExpr.name === "crypto" || recvExpr.name === "json" || recvExpr.name === "glob" || recvExpr.name === "fs") &&
                !scopeShadow.has(recvExpr.name);
              if (!isBareNs) {
                const newRecv = rewriteExpr(recvExpr, scopeShadow, bytesVars);
                const recvIsBytes = isBytesExpr(newRecv, bytesVars);
                let stdFnName: string | null = null;
                if (lastMethod === "xor" && newArgs.length === 1 && (recvIsBytes || isBytesExpr(newArgs[0]!, bytesVars))) {
                  stdFnName = "xorMask";
                } else if (lastMethod === "find" && (newArgs.length === 1 || newArgs.length === 2) && (recvIsBytes || newArgs[0]!.kind === "int")) {
                  stdFnName = "find";
                } else if (lastMethod === "starts" && newArgs.length === 1 && (recvIsBytes || isBytesExpr(newArgs[0]!, bytesVars))) {
                  stdFnName = "starts";
                } else if (lastMethod === "ends" && newArgs.length === 1 && (recvIsBytes || isBytesExpr(newArgs[0]!, bytesVars))) {
                  stdFnName = "ends";
                }
                if (stdFnName) {
                  const mName = requestFn("bytes", stdFnName);
                  if (mName) {
                    return {
                      kind: "call",
                      callee: { kind: "ident", name: mName, span: expr.callee.span },
                      args: [newRecv, ...newArgs],
                      namedArgs: [],
                      span: expr.span,
                    };
                  }
                }
              }
            }
          }
        }

        return {
          ...expr,
          callee: rewriteExpr(expr.callee, scopeShadow, bytesVars),
          args: newArgs,
          namedArgs: newNamed,
        };
      }
      case "binary":
        return { ...expr, left: rewriteExpr(expr.left, scopeShadow, bytesVars), right: rewriteExpr(expr.right, scopeShadow, bytesVars) };
      case "unary":
      case "spread":
      case "try":
      case "try_propagate":
        return { ...expr, expr: rewriteExpr(expr.expr, scopeShadow, bytesVars) };
      case "ternary":
        return {
          ...expr,
          cond: rewriteExpr(expr.cond, scopeShadow, bytesVars),
          thenExpr: rewriteExpr(expr.thenExpr, scopeShadow, bytesVars),
          elseExpr: rewriteExpr(expr.elseExpr, scopeShadow, bytesVars),
        };
      case "if_expr":
        return {
          ...expr,
          cond: rewriteExpr(expr.cond, scopeShadow, bytesVars),
          thenExpr: rewriteExpr(expr.thenExpr, scopeShadow, bytesVars),
          elseExpr: rewriteExpr(expr.elseExpr, scopeShadow, bytesVars),
        };
      case "prop":
        return { ...expr, object: rewriteExpr(expr.object, scopeShadow, bytesVars) };
      case "index":
        return { ...expr, object: rewriteExpr(expr.object, scopeShadow, bytesVars), index: rewriteExpr(expr.index, scopeShadow, bytesVars) };
      case "range":
        return { ...expr, start: rewriteExpr(expr.start, scopeShadow, bytesVars), end: rewriteExpr(expr.end, scopeShadow, bytesVars) };
      case "list":
        return { ...expr, items: expr.items.map((it) => rewriteExpr(it, scopeShadow, bytesVars)) };
      case "record":
        return { ...expr, entries: expr.entries.map((en) => ({ ...en, value: rewriteExpr(en.value, scopeShadow, bytesVars) })) };
      case "struct_lit":
        return { ...expr, entries: expr.entries.map((en) => ({ ...en, value: rewriteExpr(en.value, scopeShadow, bytesVars) })) };
      case "struct_with":
        return {
          ...expr,
          base: rewriteExpr(expr.base, scopeShadow, bytesVars),
          entries: expr.entries.map((en) => ({ ...en, value: rewriteExpr(en.value, scopeShadow, bytesVars) })),
        };
      case "typed_array":
        return {
          ...expr,
          sizeExpr: expr.sizeExpr ? rewriteExpr(expr.sizeExpr, scopeShadow, bytesVars) : undefined,
          capExpr: expr.capExpr ? rewriteExpr(expr.capExpr, scopeShadow, bytesVars) : undefined,
          fillExpr: expr.fillExpr ? rewriteExpr(expr.fillExpr, scopeShadow, bytesVars) : undefined,
        };
      case "string":
      case "shell":
        return {
          ...expr,
          parts: expr.parts.map((p) => (p.kind === "expr" ? { ...p, expr: rewriteExpr(p.expr, scopeShadow, bytesVars) } : p)),
        };
      case "pipe": {
        const left = rewriteExpr(expr.left, scopeShadow, bytesVars);
        if (expr.stage.kind === "verb") {
          const newArgs = expr.stage.args.map((a) => rewriteExpr(a, scopeShadow, bytesVars));
          const newNamed = expr.stage.namedArgs.map((na) => ({ ...na, value: rewriteExpr(na.value, scopeShadow, bytesVars) }));
          if (newNamed.length === 0 && !scopeShadow.has(expr.stage.name)) {
            const target = STD_METHOD_CHAINS[expr.stage.name];
            if (
              target &&
              (target.mod === "str" ||
                target.mod === "encoding" ||
                target.mod === "checksum" ||
                expr.stage.name === "reverse" ||
                expr.stage.name === "flat" ||
                expr.stage.name === "flatten")
            ) {
              const okMin = target.minArgs === undefined || newArgs.length >= target.minArgs;
              const okMax = target.maxArgs === undefined || newArgs.length <= target.maxArgs;
              if (okMin && okMax) {
                const sym = requestFn(target.mod, target.fn);
                if (sym) {
                  return {
                    kind: "call",
                    callee: { kind: "ident", name: sym, span: expr.span },
                    args: [left, ...newArgs],
                    namedArgs: [],
                    span: expr.span,
                  };
                }
              }
            }
          }
          return {
            ...expr,
            left,
            stage: {
              ...expr.stage,
              args: newArgs,
              namedArgs: newNamed,
            },
          };
        }
        if (expr.stage.kind === "lambda") {
          const sub = new Set(scopeShadow);
          const subB = new Set(bytesVars);
          for (const p of expr.stage.params) { sub.add(p); subB.delete(p); }
          return { ...expr, left, stage: { ...expr.stage, body: rewriteExpr(expr.stage.body, sub, subB) } };
        }
        return {
          ...expr,
          left,
          stage: {
            ...expr.stage,
            parts: expr.stage.parts.map((p) => (p.kind === "expr" ? { ...p, expr: rewriteExpr(p.expr, scopeShadow, bytesVars) } : p)),
          },
        };
      }
      case "lambda": {
        const sub = new Set(scopeShadow);
        const subB = new Set(bytesVars);
        for (const p of expr.params) { sub.add(p); subB.delete(p); }
        return { ...expr, body: rewriteExpr(expr.body, sub, subB) };
      }
      case "quantifier": {
        const dom = rewriteExpr(expr.domain, scopeShadow, bytesVars);
        const sub = new Set(scopeShadow);
        const subB = new Set(bytesVars);
        sub.add(expr.iterVar);
        subB.delete(expr.iterVar);
        return { ...expr, domain: dom, body: rewriteExpr(expr.body, sub, subB) };
      }
      case "match":
        return {
          ...expr,
          subject: rewriteExpr(expr.subject, scopeShadow, bytesVars),
          arms: expr.arms.map((a) => ({
            ...a,
            guard: a.guard ? rewriteExpr(a.guard, scopeShadow, bytesVars) : undefined,
            body: rewriteStmts(a.body, scopeShadow, bytesVars),
          })),
        };
      case "transact":
      case "try_block":
      case "within":
      case "with_ctx":
      case "cd":
        return { ...expr, body: rewriteStmts(expr.body, scopeShadow, bytesVars) };
      case "concurrent_expr":
        return {
          ...expr,
          branches: expr.branches.map((b) => ({ ...b, expr: rewriteExpr(b.expr, scopeShadow, bytesVars) })),
        };
      default:
        return expr;
    }
  };

  const rewriteStmts = (stmts: Stmt[], scopeShadow: Set<string>, bytesVars: ReadonlySet<string> = topBytesVars): Stmt[] => {
    const localShadow = new Set(scopeShadow);
    const localBytes = new Set(bytesVars);
    const out: Stmt[] = [];
    for (const s of stmts) {
      switch (s.kind) {
        case "assign": {
          const v = rewriteExpr(s.value, localShadow, localBytes);
          localShadow.add(s.name);
          if (s.op === "=" && isBytesExpr(v, localBytes)) localBytes.add(s.name);
          else if (s.op === "=") localBytes.delete(s.name);
          out.push({ ...s, value: v });
          break;
        }
        case "multi_assign": {
          const v = rewriteExpr(s.value, localShadow, localBytes);
          for (const n of s.names) { localShadow.add(n); localBytes.delete(n); }
          out.push({ ...s, value: v });
          break;
        }
        case "var": {
          const init = rewriteExpr(s.decl.init, localShadow, localBytes);
          localShadow.add(s.decl.name);
          if (isBytesTypeName(s.decl.typeName) || isBytesExpr(init, localBytes)) localBytes.add(s.decl.name);
          else localBytes.delete(s.decl.name);
          out.push({ ...s, decl: { ...s.decl, init } });
          break;
        }
        case "index_assign":
          out.push({
            ...s,
            target: rewriteExpr(s.target, localShadow, localBytes),
            index: rewriteExpr(s.index, localShadow, localBytes),
            value: rewriteExpr(s.value, localShadow, localBytes),
          });
          break;
        case "expr":
          out.push({ ...s, expr: rewriteExpr(s.expr, localShadow, localBytes) });
          break;
        case "return":
          out.push({ ...s, value: s.value ? rewriteExpr(s.value, localShadow, localBytes) : undefined });
          break;
        case "if":
          out.push({
            ...s,
            cond: rewriteExpr(s.cond, localShadow, localBytes),
            thenBranch: rewriteStmts(s.thenBranch, localShadow, localBytes),
            elseBranch: rewriteStmts(s.elseBranch, localShadow, localBytes),
          });
          break;
        case "for": {
          const it = rewriteExpr(s.iterable, localShadow, localBytes);
          const sub = new Set(localShadow);
          const subB = new Set(localBytes);
          sub.add(s.iterVar);
          subB.delete(s.iterVar);
          out.push({ ...s, iterable: it, body: rewriteStmts(s.body, sub, subB) });
          break;
        }
        case "repeat":
          out.push({
            ...s,
            until: s.until ? rewriteExpr(s.until, localShadow, localBytes) : undefined,
            body: s.body ? rewriteStmts(s.body, localShadow, localBytes) : undefined,
            fallbackBlock: s.fallbackBlock ? rewriteStmts(s.fallbackBlock, localShadow, localBytes) : undefined,
          });
          break;
        case "until":
          out.push({ ...s, cond: rewriteExpr(s.cond, localShadow, localBytes) });
          break;
        case "defer":
          out.push({ ...s, body: rewriteStmts(s.body, localShadow, localBytes) });
          break;
        case "emit":
          out.push({ ...s, args: s.args.map((a) => rewriteExpr(a, localShadow, localBytes)) });
          break;
        case "transition":
          out.push({
            ...s,
            target: { ...s.target, args: s.target.args.map((a) => rewriteExpr(a, localShadow, localBytes)) },
          });
          break;
        case "assert":
          out.push({ ...s, cond: rewriteExpr(s.cond, localShadow, localBytes) });
          break;
        case "match_stmt":
          out.push({
            ...s,
            subject: rewriteExpr(s.subject, localShadow, localBytes),
            arms: s.arms.map((a) => ({
              ...a,
              guard: a.guard ? rewriteExpr(a.guard, localShadow, localBytes) : undefined,
              body: rewriteStmts(a.body, localShadow, localBytes),
            })),
          });
          break;
        default:
          out.push(s);
          break;
      }
    }
    return out;
  };

  const rewriteState = (st: StateDecl): StateDecl => {
    const stShadow = new Set(topShadow);
    const stBytes = new Set(topBytesVars);
    for (const p of st.params) {
      stShadow.add(p.name);
      if (isBytesTypeName(p.typeName)) stBytes.add(p.name);
      else stBytes.delete(p.name);
    }
    for (const v of st.vars) {
      stShadow.add(v.name);
      if (isBytesTypeName(v.typeName) || isBytesExpr(v.init, stBytes)) stBytes.add(v.name);
      else stBytes.delete(v.name);
    }
    return {
      ...st,
      vars: st.vars.map((v) => ({ ...v, init: rewriteExpr(v.init, stShadow, stBytes) })),
      entry: rewriteStmts(st.entry, stShadow, stBytes),
      body: rewriteStmts(st.body, stShadow, stBytes),
      exit: rewriteStmts(st.exit, stShadow, stBytes),
      onHandlers: st.onHandlers.map((h) => {
        const hs = new Set(stShadow);
        const hb = new Set(stBytes);
        for (const p of h.params) { hs.add(p); hb.delete(p); }
        return {
          ...h,
          guard: h.guard ? rewriteExpr(h.guard, hs, hb) : undefined,
          action: rewriteStmts(h.action, hs, hb),
          target: h.target ? { ...h.target, args: h.target.args.map((a) => rewriteExpr(a, hs, hb)) } : undefined,
        };
      }),
      timers: st.timers.map((tm) => ({
        ...tm,
        action: rewriteStmts(tm.action, stShadow, stBytes),
        target: tm.target ? { ...tm.target, args: tm.target.args.map((a) => rewriteExpr(a, stShadow, stBytes)) } : undefined,
      })),
      childStates: st.childStates ? st.childStates.map(rewriteState) : undefined,
    };
  };

  const newVars = program.vars.map((v) => ({ ...v, init: rewriteExpr(v.init, topShadow, topBytesVars) }));
  const newConsts = (program.consts ?? []).map((c) => ({ ...c, value: rewriteExpr(c.value, topShadow, topBytesVars) }));
  const newTopStmts = rewriteStmts(program.topStmts, topShadow, topBytesVars);
  const newFns = program.fns.map((fn) => {
    const fs = new Set(topShadow);
    const fb = new Set(topBytesVars);
    for (const p of fn.params) {
      fs.add(p.name);
      if (isBytesTypeName(p.typeName)) fb.add(p.name);
      else fb.delete(p.name);
    }
    return { ...fn, body: rewriteStmts(fn.body, fs, fb) };
  });
  const newViews = program.views.map((vw) => {
    const vs = new Set(topShadow);
    const vb = new Set(topBytesVars);
    for (const p of vw.params) {
      vs.add(p.name);
      if (isBytesTypeName(p.typeName)) vb.add(p.name);
      else vb.delete(p.name);
    }
    return { ...vw, body: rewriteStmts(vw.body, vs, vb) };
  });
  const newStates = program.states.map(rewriteState);
  const newGlobalOn = program.globalOnHandlers.map((h) => {
    const hs = new Set(topShadow);
    for (const p of h.params) hs.add(p);
    return {
      ...h,
      guard: h.guard ? rewriteExpr(h.guard, hs) : undefined,
      action: rewriteStmts(h.action, hs),
      target: h.target ? { ...h.target, args: h.target.args.map((a) => rewriteExpr(a, hs)) } : undefined,
    };
  });
  const newInvariants = program.invariants.map((e) => rewriteExpr(e, topShadow));
  const newEnsures = program.ensures.map((e) => rewriteExpr(e, topShadow));
  const newEventually = program.eventuallyProps.map((e) => rewriteExpr(e, topShadow));
  const newTests = (program.tests ?? []).map((t) => ({ ...t, body: rewriteStmts(t.body, topShadow) }));

  if (usedRoots.size === 0) return program;

  // Transitive DFS tree-shaking per used stdlib module
  const injectedConsts: ConstDecl[] = [];
  const injectedStructs: StructDecl[] = [];
  const injectedFns: FnDecl[] = [];
  const seenConst = new Set(newConsts.map((c) => c.name));
  const seenStruct = new Set((program.structs ?? []).map((s) => s.name));
  const seenFn = new Set(newFns.map((f) => f.name));

  for (const [modName, roots] of usedRoots) {
    const mod = loadedMods.get(modName);
    if (!mod) continue;
    const reachable = new Set<string>();
    const stack = Array.from(roots);
    while (stack.length > 0) {
      const sym = stack.pop()!;
      if (reachable.has(sym)) continue;
      reachable.add(sym);
      const d = mod.deps.get(sym);
      if (d) {
        for (const dep of d) {
          if (!reachable.has(dep)) stack.push(dep);
        }
      }
    }
    for (const sym of reachable) {
      const st = mod.structs.get(sym);
      if (st && !seenStruct.has(sym)) { seenStruct.add(sym); injectedStructs.push(st); }
      const co = mod.consts.get(sym);
      if (co && !seenConst.has(sym)) { seenConst.add(sym); injectedConsts.push(co); }
      const fn = mod.fns.get(sym);
      if (fn && !seenFn.has(sym)) {
        seenFn.add(sym);
        injectedFns.push(fn.isExported || fn.isUnitInterface ? { ...fn, isExported: false, isUnitInterface: false } : fn);
      }
    }
  }

  return {
    ...program,
    consts: [...injectedConsts, ...newConsts],
    structs: [...injectedStructs, ...(program.structs ?? [])],
    vars: newVars,
    topStmts: newTopStmts,
    fns: [...injectedFns, ...newFns],
    views: newViews,
    states: newStates,
    globalOnHandlers: newGlobalOn,
    invariants: newInvariants,
    ensures: newEnsures,
    eventuallyProps: newEventually,
    tests: newTests,
  };
}

/**
 * Post-const-folding dead-code elimination: drops any `__std_*` helper functions
 * that are no longer reachable at runtime (e.g. `bytes.hex.decode` used only inside
 * a compile-time `const` table).
 */
export function pruneUnusedStdFns(program: Program): Program {
  const stdFnMap = new Map<string, FnDecl>();
  for (const fn of program.fns) {
    if (fn.name.startsWith("__std_")) stdFnMap.set(fn.name, fn);
  }
  if (stdFnMap.size === 0) return program;

  const collectRefs = (node: unknown, out: Set<string>): void => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const item of node) collectRefs(item, out);
      return;
    }
    const obj = node as Record<string, unknown>;
    if (obj.kind === "ident" && typeof obj.name === "string" && stdFnMap.has(obj.name)) {
      out.add(obj.name);
      return;
    }
    for (const val of Object.values(obj)) collectRefs(val, out);
  };

  const roots = new Set<string>();
  collectRefs(program.vars, roots);
  collectRefs(program.topStmts, roots);
  collectRefs(program.views, roots);
  collectRefs(program.states, roots);
  collectRefs(program.globalOnHandlers, roots);
  collectRefs(program.invariants, roots);
  collectRefs(program.ensures, roots);
  collectRefs(program.eventuallyProps, roots);
  collectRefs(program.tests, roots);
  collectRefs(program.machines, roots);
  for (const fn of program.fns) {
    if (!fn.name.startsWith("__std_")) collectRefs(fn.body, roots);
  }

  // Transitive closure over reachable `__std_*` helpers
  const live = new Set<string>();
  const stack = Array.from(roots);
  while (stack.length > 0) {
    const name = stack.pop()!;
    if (live.has(name)) continue;
    live.add(name);
    const fn = stdFnMap.get(name);
    if (fn) {
      const sub = new Set<string>();
      collectRefs(fn.body, sub);
      for (const d of sub) if (!live.has(d)) stack.push(d);
    }
  }

  if (live.size === stdFnMap.size) return program;
  return {
    ...program,
    fns: program.fns.filter((f) => !f.name.startsWith("__std_") || live.has(f.name)),
  };
}
