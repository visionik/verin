import type { EnumDecl, Expr, MatchArm, MatchPattern, Stmt, StructDecl } from "./ast.ts";
import type { CheckedProgram } from "./checker.ts";
import { buildIr, collectFullOverwriteU8Locals, collectNonEscapingOwnedU8Locals, collectReadOnlyBytesViewLocals, inferBlockLocalTypes, isExprNumericWith, walkStmtTree, type IrFieldSlot, type IrModule } from "./ir.ts";
import { defaultLlvmTarget, lowerTargetMatchesInProgram, lowerTargetMatchesInStates } from "./target.ts";
import { emitWatToLlvm, parseAndValidateWat } from "./wat.ts";
import { BIN_OP_CODES, UN_OP_CODES, type EmitWasmOptions } from "./wasm-emit.ts";
import {
  ALL_SIMD_TYPES,
  collectLane0ScalarU64Locals,
  collectSimdFnReturnTypes,
  collectSimdLocals,
  collectUnsignedVarNames,
  getSimdMaskInfo,
  getSimdTypeInfo,
  getSimdVectorInfo,
  inferSimdExprType,
  isSimdScalarI64Expr,
  isSimdScalarResultExpr,
  isUnsignedBitwiseExpr,
} from "./simd.ts";
import { LlvmSimdEmitter, type LlvmSimdTarget } from "./simd-llvm.ts";
import { buildSysLlvmContext, emitSysModuleHeader, LlvmSysEmitter, type SysLlvmContext } from "./sys-llvm.ts";
import { collectExposedBuffers } from "./wasm-rt.ts";

export interface EmitLlvmOptions extends EmitWasmOptions {
  /** Optional LLVM target triple (defaults to host / unspecified so `clang` picks native target). */
  targetTriple?: string;
  /** Prefix for exported C symbols (defaults to `"verin_"` -> `verin_machine_*`, `verin_view_*`). */
  symbolPrefix?: string;
  /** Target SIMD instruction set for hardware swizzle intrinsics (defaults to `"portable"`). */
  simdTarget?: LlvmSimdTarget;
  cryptoTarget?: import("./simd.ts").LlvmCryptoTarget;
  /** Enable selective SIMD multi-versioning & one-time startup CPU dispatch (`"auto"` vs `"off"`, #29). */
  simdDispatch?: "auto" | "off";
  /** Target CPU architecture family for multi-versioned clones (`"x86_64"` or `"arm64"`). */
  mvArch?: "x86_64" | "arm64";
  /** Optional native GPU runtime backend (`"cpu"` default fallback, or `"webgpu"` via runtime/verin_gpu_webgpu.c). */
  gpuBackend?: "cpu" | "webgpu";
}

/** Normalizes a native C symbol prefix (defaults to `"verin_"`). */
export function normalizeSymbolPrefix(raw?: string): string {
  if (!raw || !raw.trim()) return "verin_";
  let clean = raw.trim().replace(/[^A-Za-z0-9_]+/g, "_");
  if (/^[0-9]/.test(clean)) clean = "_" + clean;
  if (!clean.endsWith("_")) clean += "_";
  return clean;
}

/**
 * `@deft/accretive` runtime toggle for compiler optimization bets via `VERIN_OPT_BETS`.
 * Syntax: `VERIN_OPT_BETS=+bet1,-bet2` | `VERIN_OPT_BETS=all` | `VERIN_OPT_BETS=baseline`.
 */
export function isOptBetEnabled(name: string, defaultOn = false): boolean {
  const raw = typeof process !== "undefined" ? process.env?.VERIN_OPT_BETS : undefined;
  if (!raw) return defaultOn;
  if (raw === "baseline") return false;
  if (raw === "all") return true;
  let on = defaultOn;
  for (const part of raw.split(",")) {
    const p = part.trim();
    if (p === `+${name}` || p === name) on = true;
    else if (p === `-${name}`) on = false;
  }
  return on;
}

const CAP_NAMESPACES = new Set([
  "pty", "fs", "os", "net", "git", "web", "sh", "proc", "data", "json", "math", "crypto", "host",
  "frame", "grammar", "flags", "telemetry", "stream", "kv", "sql", "clock", "rand", "bytes",
  "map", "glob", "path", "ip",
]);

const VERIN_NULL = "18444492273895866368";   // 0xfff8000000000000ULL
const VERIN_FALSE = "18444773748872577024";  // 0xfff9000000000000ULL
const VERIN_TRUE = "18444773748872577025";   // 0xfff9000000000001ULL
const VERIN_TAG_STR = "18445055223849287680"; // 0xfffa000000000000ULL
const VERIN_TAG_MASK_S = "-281474976710656";      // 0xffff000000000000LL
const VERIN_QNAN_MASK_S = "-2251799813685248";    // 0xfff8000000000000LL
const VERIN_TAG_BOOL_S = "-1970324836974592";     // 0xfff9000000000000LL
const VERIN_TAG_STR_S = "-1688849860263936";      // 0xfffa000000000000LL
const VERIN_TAG_LIST_S = "-1407374883553280";     // 0xfffb000000000000LL
const VERIN_TAG_REC_S = "-1125899906842624";      // 0xfffc000000000000LL
const VERIN_TAG_STRUCT_S = "-844424930131968";    // 0xfffd000000000000LL
const VERIN_TAG_TBUF_S = "-562949953421312";      // 0xfffe000000000000LL
const VERIN_TAG_CURSOR_S = "-281474976710656";    // 0xffff000000000000LL

type LlvmParamAbi = "val" | "f64" | "i64" | "i1" | "str" | "mutptr" | `simd:${string}`;
type LlvmRetAbi = "val" | "f64" | "i64" | "i1" | `struct:${string}` | `simd:${string}`;

interface ScalarStructField {
  name: string;
  idx: number;
  kind: "f64" | "i8";
  llTy: "double" | "i8";
  cTy: "double" | "bool";
  defaultExpr?: Expr;
}

interface ScalarStructLayout {
  name: string;
  llTypeName: string;
  cTypeName: string;
  boxFn: string;
  unboxFn: string;
  fields: ScalarStructField[];
}

function buildScalarStructLayouts(checked: CheckedProgram, enumNames: Set<string>): Map<string, ScalarStructLayout> {
  const out = new Map<string, ScalarStructLayout>();
  for (const st of checked.program.structs ?? []) {
    if (st.cLayout) continue;
    if (st.fields.length < 1 || st.fields.length > 12) continue;
    const fields: ScalarStructField[] = [];
    let ok = true;
    for (let i = 0; i < st.fields.length; i++) {
      const f = st.fields[i];
      const tn = (f.typeName ?? "").trim();
      if (!tn || tn.endsWith("?")) { ok = false; break; }
      if (LLVM_SCALAR_NUM_TYPES.has(tn) || enumNames.has(tn)) {
        fields.push({ name: f.name, idx: i, kind: "f64", llTy: "double", cTy: "double", defaultExpr: f.defaultExpr });
      } else if (tn === "bool") {
        fields.push({ name: f.name, idx: i, kind: "i8", llTy: "i8", cTy: "bool", defaultExpr: f.defaultExpr });
      } else {
        ok = false;
        break;
      }
    }
    if (!ok) continue;
    const sym = sanitizeSym(st.name);
    out.set(st.name, {
      name: st.name,
      llTypeName: `%VerinValStruct_${sym}`,
      cTypeName: `VerinStruct_${sym}`,
      boxFn: `@verin_box_struct_${sym}`,
      unboxFn: `@verin_unbox_struct_${sym}`,
      fields,
    });
  }
  return out;
}

const LLVM_SCALAR_NUM_TYPES = new Set([
  "int", "float", "i8", "u8", "i16", "u16", "i32", "u32", "i64", "u64", "f32", "f64",
]);

function llvmNumericArrayElemType(typeName?: string): string | null {
  if (!typeName) return null;
  const t = typeName.trim();
  if (t === "bytes") return "u8";
  if (t.endsWith("[]") && !t.startsWith("soa ")) {
    const elem = t.slice(0, -2).trim();
    if (["u8", "i8", "u16", "i16", "u32", "i32", "u64", "i64", "f32", "f64"].includes(elem)) return elem;
  }
  return null;
}

function llvmBodyHasTryPropagateOrNullReturn(stmts: Stmt[]): boolean {
  const checkE = (e: Expr): boolean => {
    switch (e.kind) {
      case "try_propagate": return true;
      case "binary": return checkE(e.left) || checkE(e.right);
      case "unary": case "try": case "spread": return checkE(e.expr);
      case "ternary": return checkE(e.cond) || checkE(e.thenExpr) || checkE(e.elseExpr);
      case "call": return checkE(e.callee) || e.args.some(checkE) || e.namedArgs.some((n) => checkE(n.value));
      case "prop": return checkE(e.object);
      case "index": return checkE(e.object) || checkE(e.index);
      case "list": case "tuple": return e.items.some(checkE);
      case "record": return e.entries.some((en) => checkE(en.value));
      case "struct_lit": return e.entries.some((f) => checkE(f.value));
      case "struct_with": return checkE(e.base) || e.entries.some((f) => checkE(f.value));
      case "pipe": return checkE(e.left) || (e.stage.kind === "lambda" ? checkE(e.stage.body) : e.stage.kind === "verb" ? e.stage.args.some(checkE) : false);
      case "match": return checkE(e.subject) || e.arms.some((a) => (a.guard ? checkE(a.guard) : false) || checkS(a.body));
      case "transact": case "try_block": case "with_ctx": case "within": case "cd": return checkS(e.body);
      default: return false;
    }
  };
  const checkS = (ss: Stmt[]): boolean => {
    for (const s of ss) {
      if (s.kind === "return") {
        if (!s.value || s.value.kind === "null" || checkE(s.value)) return true;
      } else if (s.kind === "assign" && checkE(s.value)) return true;
      else if (s.kind === "index_assign" && (checkE(s.target) || checkE(s.index) || checkE(s.value))) return true;
      else if (s.kind === "if" && (checkE(s.cond) || checkS(s.thenBranch) || checkS(s.elseBranch))) return true;
      else if (s.kind === "for" && (checkE(s.iterable) || checkS(s.body))) return true;
      else if (s.kind === "expr" && checkE(s.expr)) return true;
      else if (s.kind === "defer" && checkS(s.body)) return true;
    }
    return false;
  };
  return checkS(stmts);
}

interface LlvmUserFnAbi {
  paramAbis: LlvmParamAbi[];
  retAbi: LlvmRetAbi;
  retStruct?: string; // Rank 13: register-returned small struct name (<= 8 fields)
  nonNegParams?: Set<string>; // Cycle 34: internal fastcc i64 params proven >= 0 at all call sites
}

class AutoStructPool {
  private byShape = new Map<string, { sym: string; fields: string[] }>();
  private list: Array<{ sym: string; fields: string[] }> = [];
  readonly monoPropMap = new Map<string, { descSym: string; slotIdx: number }>();
  readonly polyPropMap = new Map<string, Array<{ descSym: string; slotIdx: number }>>();
  readonly parThunks: { fns: string[]; nextId: number; used: boolean } = { fns: [], nextId: 0, used: false };
  sysCtx?: SysLlvmContext;
  readonly inlineHelpers = new Map<string, string>();
  readonly extraIntrinsics = new Set<string>();
  simdTarget: LlvmSimdTarget = "portable";
  cryptoTarget?: import("./simd.ts").LlvmCryptoTarget;

  intern(fields: string[]): string {
    const key = fields.join("\0");
    const hit = this.byShape.get(key);
    if (hit) return hit.sym;
    const sym = `@verin_arec_desc_${this.list.length}`;
    const entry = { sym, fields };
    this.byShape.set(key, entry);
    this.list.push(entry);
    return sym;
  }

  entries(): ReadonlyArray<{ sym: string; fields: string[] }> {
    return this.list;
  }

  preScanProgram(checked: CheckedProgram): void {
    const scanExpr = (e: Expr | undefined): void => {
      if (!e) return;
      switch (e.kind) {
        case "record": {
          if (!e.entries.some((en) => en.spread) && e.entries.length >= 1) {
            const seen = new Set<string>();
            const keys: string[] = [];
            let ok = true;
            for (const en of e.entries) {
              if (seen.has(en.key)) { ok = false; break; }
              seen.add(en.key);
              keys.push(en.key);
            }
            if (ok) this.intern(keys);
          }
          for (const en of e.entries) scanExpr(en.value);
          break;
        }
        case "list": for (const it of e.items) scanExpr(it); break;
        case "struct_lit": for (const f of e.entries) scanExpr(f.value); break;
        case "struct_with": scanExpr(e.base); for (const f of e.entries) scanExpr(f.value); break;
        case "binary": scanExpr(e.left); scanExpr(e.right); break;
        case "unary": case "spread": case "try": case "try_propagate": scanExpr(e.expr); break;
        case "ternary": scanExpr(e.cond); scanExpr(e.thenExpr); scanExpr(e.elseExpr); break;
        case "prop": scanExpr(e.object); break;
        case "index": scanExpr(e.object); scanExpr(e.index); break;
        case "call": scanExpr(e.callee); for (const a of e.args) scanExpr(a); break;
        case "pipe":
          scanExpr(e.left);
          if (e.stage.kind === "lambda") scanExpr(e.stage.body);
          else if (e.stage.kind === "verb") for (const a of e.stage.args) scanExpr(a);
          break;
        case "match":
          scanExpr(e.subject);
          for (const arm of e.arms) { scanExpr(arm.guard); scanStmts(arm.body); }
          break;
        case "transact": case "try_block": case "with_ctx": case "within": case "cd":
          scanStmts(e.body); break;
        case "concurrent_expr":
          for (const br of e.branches) scanExpr(br.expr); break;
        case "lambda":
          scanExpr(e.body); break;
        case "typed_array":
          scanExpr(e.sizeExpr); scanExpr(e.capExpr); scanExpr(e.initExpr); break;
        default: break;
      }
    };
    const scanStmts = (ss: Stmt[] | undefined): void => {
      if (!ss) return;
      for (const s of ss) {
        if (s.kind === "assign") scanExpr(s.value);
        else if (s.kind === "index_assign") { scanExpr(s.target); scanExpr(s.index); scanExpr(s.value); }
        else if (s.kind === "prop_assign") { scanExpr(s.target); scanExpr(s.value); }
        else if (s.kind === "if") { scanExpr(s.cond); scanStmts(s.thenBranch); scanStmts(s.elseBranch); }
        else if (s.kind === "for") { scanExpr(s.iterable); scanStmts(s.body); }
        else if (s.kind === "while") { scanExpr(s.cond); scanStmts(s.body); }
        else if (s.kind === "return") scanExpr(s.value);
        else if (s.kind === "expr") scanExpr(s.expr);
        else if (s.kind === "defer") scanStmts(s.body);
        else if (s.kind === "match_stmt") { scanExpr(s.subject); for (const arm of s.arms) { scanExpr(arm.guard); scanStmts(arm.body); } }
        else if (s.kind === "var") scanExpr(s.decl.init);
        else if (s.kind === "emit") for (const a of s.args ?? []) scanExpr(a);
        else if (s.kind === "transition") for (const a of s.target?.args ?? []) scanExpr(a);
      }
    };
    for (const v of checked.program.vars) scanExpr(v.init);
    for (const f of checked.program.fns) scanStmts(f.body);
    for (const vw of checked.program.views) scanStmts(vw.body);
    for (const st of checked.states) {
      for (const v of st.vars) scanExpr(v.init);
      scanStmts(st.enter);
      scanStmts(st.exit);
      for (const h of st.onHandlers) { scanExpr(h.guard); scanStmts(h.action); }
      for (const tm of st.timers) scanStmts(tm.action);
    }

    // Build monomorphic & polymorphic (<= 4 shapes) property maps across all declared structs + auto-record shapes.
    const RESERVED_PROPS = new Set(["len", "length", "byteLen", "pos"]);
    const candidates = new Map<string, Array<{ descSym: string; slotIdx: number }>>();
    const recordShape = (descSym: string, fields: string[]) => {
      for (let idx = 0; idx < fields.length; idx++) {
        const f = fields[idx];
        if (RESERVED_PROPS.has(f)) continue;
        let arr = candidates.get(f);
        if (!arr) {
          arr = [];
          candidates.set(f, arr);
        }
        if (!arr.some((e) => e.descSym === descSym)) {
          arr.push({ descSym, slotIdx: idx });
        }
      }
    };
    for (const st of checked.program.structs ?? []) {
      recordShape(`@verin_sdesc_${sanitizeSym(st.name)}`, st.fields.map((f) => f.name));
    }
    for (const e of this.list) {
      recordShape(e.sym, e.fields);
    }
    for (const [prop, arr] of candidates) {
      if (arr.length === 1) {
        this.monoPropMap.set(prop, arr[0]);
      }
      const sameSlot = arr.length > 0 && arr.every((e) => e.slotIdx === arr[0].slotIdx);
      if (arr.length >= 1 && (arr.length <= 4 || (sameSlot && arr.length <= 8))) {
        this.polyPropMap.set(prop, arr);
      }
    }
  }

  emitGlobals(strings: LlvmStringPool): string[] {
    const out: string[] = [];
    const recName = strings.intern("Record");
    for (let i = 0; i < this.list.length; i++) {
      const e = this.list[i];
      const arrSym = `@verin_arec_fields_${i}`;
      const fPtrs = e.fields.map((f) => `ptr ${strings.intern(f).sstrSym}`);
      out.push(`${arrSym} = private unnamed_addr constant [${e.fields.length} x ptr] [ ${fPtrs.join(", ")} ], align 8`);
      out.push(`${e.sym} = private unnamed_addr constant %VerinStructDesc { ptr ${recName.sym}, i32 ${recName.byteLen}, i32 ${e.fields.length}, ptr ${arrSym} }, align 8`);
    }
    return out;
  }
}

function fnv1a32(bytes: Uint8Array): number {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < bytes.length; i++) {
    h ^= bytes[i];
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h === 0 ? 1 : h;
}

function llvmEscapeStr(s: string): { encoded: string; byteLen: number; isAscii: boolean; hash: number } {
  const bytes = Buffer.from(s, "utf8");
  let out = "";
  let asciiMask = 0;
  for (const b of bytes) {
    asciiMask |= b;
    if (b >= 0x20 && b <= 0x7e && b !== 0x22 && b !== 0x5c) {
      out += String.fromCharCode(b);
    } else {
      out += "\\" + b.toString(16).padStart(2, "0").toUpperCase();
    }
  }
  return { encoded: out + "\\00", byteLen: bytes.length, isAscii: (asciiMask & 0x80) === 0, hash: fnv1a32(bytes) };
}

const _f64Tmp = new Float64Array(1);
const _u64Tmp = new BigUint64Array(_f64Tmp.buffer);
function llvmBoxedDoubleConst(v: number): string | null {
  if (!Number.isFinite(v)) return null;
  _f64Tmp[0] = v;
  return _u64Tmp[0].toString();
}

function llvmDouble(v: number): string {
  if (!Number.isFinite(v)) {
    const buf = new ArrayBuffer(8);
    new DataView(buf).setFloat64(0, v, false);
    const hex = Buffer.from(buf).toString("hex").toUpperCase();
    return `0x${hex}`;
  }
  if (Object.is(v, -0)) return "-0.000000e+00";
  // Emit exact IEEE-754 hex or clean decimal representation accepted by LLVM
  if (Number.isInteger(v) && Math.abs(v) < 1e15) return `${v}.0`;
  const buf = new ArrayBuffer(8);
  new DataView(buf).setFloat64(0, v, false);
  return `0x${Buffer.from(buf).toString("hex").toUpperCase()}`;
}

function sanitizeSym(name: string): string {
  return name.replace(/[^a-zA-Z0-9_]/g, "_");
}

class LlvmStringPool {
  private map = new Map<
    string,
    { sym: string; sstrSym: string; byteLen: number; encoded: string; flags: number; hash: number }
  >();
  private list: Array<{
    sym: string;
    sstrSym: string;
    byteLen: number;
    encoded: string;
    flags: number;
    hash: number;
  }> = [];

  intern(s: string): { sym: string; sstrSym: string; byteLen: number; hash: number } {
    const hit = this.map.get(s);
    if (hit) return { sym: hit.sym, sstrSym: hit.sstrSym, byteLen: hit.byteLen, hash: hit.hash };
    const { encoded, byteLen, isAscii, hash } = llvmEscapeStr(s);
    const id = this.list.length;
    const sym = `@.str.${id}`;
    const sstrSym = `@.sstr.${id}`;
    const flags = 4 | (isAscii ? 1 : 0); // VERIN_STR_STATIC | VERIN_STR_ASCII
    const entry = { sym, sstrSym, byteLen, encoded, flags, hash };
    this.map.set(s, entry);
    this.list.push(entry);
    return { sym, sstrSym, byteLen, hash };
  }

  private bytesMap = new Map<string, { sym: string; tbufSym: string; byteLen: number; encoded: string }>();
  private bytesList: Array<{ sym: string; tbufSym: string; byteLen: number; encoded: string }> = [];
  private constLists: Array<{ sym: string; decl: string }> = [];

  internConstI64List(vals: number[]): string {
    const id = this.constLists.length;
    const sym = `@.clisti.${id}`;
    const body = vals.map((v) => `i64 ${Math.trunc(v)}`).join(", ");
    this.constLists.push({
      sym,
      decl: `${sym} = private unnamed_addr constant [${vals.length} x i64] [${body}], align 8`,
    });
    return sym;
  }

  internConstStrList(strs: string[]): string {
    const id = this.constLists.length;
    const sym = `@.clists.${id}`;
    const elems = strs.map((s) => {
      const { sstrSym } = this.intern(s);
      return `ptr ${sstrSym}`;
    });
    this.constLists.push({
      sym,
      decl: `${sym} = private unnamed_addr constant [${strs.length} x ptr] [${elems.join(", ")}], align 8`,
    });
    return sym;
  }

  internBytes(hex: string): { sym: string; tbufSym: string; byteLen: number } {
    const hit = this.bytesMap.get(hex);
    if (hit) return { sym: hit.sym, tbufSym: hit.tbufSym, byteLen: hit.byteLen };
    const byteLen = hex.length >>> 1;
    let encoded = "";
    for (let i = 0; i < hex.length; i += 2) {
      encoded += "\\" + hex.slice(i, i + 2).toUpperCase();
    }
    if (byteLen === 0) encoded = "\\00";
    const id = this.bytesList.length;
    const sym = `@.bdata.${id}`;
    const tbufSym = `@.btbuf.${id}`;
    const entry = { sym, tbufSym, byteLen, encoded };
    this.bytesMap.set(hex, entry);
    this.bytesList.push(entry);
    return { sym, tbufSym, byteLen };
  }

  emitGlobals(): string[] {
    const out: string[] = [];
    for (const e of this.list) {
      out.push(`${e.sym} = private unnamed_addr constant [${e.byteLen + 1} x i8] c"${e.encoded}", align 1`);
      out.push(
        `${e.sstrSym} = private unnamed_addr constant %VerinStr { i32 1, i32 ${e.byteLen}, i32 ${e.flags}, i32 ${e.hash}, ptr ${e.sym} }, align 8`,
      );
    }
    for (const b of this.bytesList) {
      const arrLen = b.byteLen > 0 ? b.byteLen : 1;
      out.push(`${b.sym} = private unnamed_addr constant [${arrLen} x i8] c"${b.encoded}", align 8`);
      out.push(
        `${b.tbufSym} = private unnamed_addr constant %VerinTypedBuf { i32 1, i32 ${b.byteLen}, i32 ${b.byteLen}, i32 68, i8 0, i8 1, i16 0, ptr ${b.sym} }, align 8`,
      );
    }
    for (const cl of this.constLists) {
      out.push(cl.decl);
    }
    return out;
  }
}

class LlvmFnBuilder {
  private ir: IrModule;
  private strings: LlvmStringPool;
  private autoStructs: AutoStructPool;
  private allocas: string[] = [];
  private body: string[] = [];
  private tmpId = 0;
  private lblId = 0;
  private terminated = false;
  private inUserFn: boolean;
  private inStdFn: boolean;
  private returnType: "void" | "i32" | "i64" | "i64int" | "double" | "i1" | `simd:${string}`;
  private returnStructName?: string;
  private simdEnv = new Map<string, string>();
  private simdSlots = new Map<string, { ptr: string; simdType: string }>();
  private simdScalarSlots = new Map<string, { ptr: string; simdType: string }>();
  private fnRetSimd = new Map<string, string>();
  private simdEmitter!: LlvmSimdEmitter;
  readonly sysEmitter!: LlvmSysEmitter;
  private localSlots = new Map<string, { ptr: string; ty: "f64" | "u32" | "i64" | "i1" | "val" | "sval"; structName?: string }>();
  private hoistedStrParams = new Map<string, { valReg: string; dpReg: string; lenReg: string; isStrReg: string }>();
  private hoistedTbufParams = new Map<string, { dpReg: string; lenReg: string }>();
  private hoistedLocalTbufs = new Map<string, { dpSlot: string; lenSlot: string }>();
  private currentParamNames = new Set<string>();
  private hoistedFuelLoops = new Set<Stmt>();
  private suppressFuelDepth = 0;
  private numericLocalNames = new Set<string>();
  private localNumArrayElem = new Map<string, string>();
  private localBytesLits = new Map<string, { sym: string; byteLen: number }>();
  private hoistedLoopTbufs = new Map<string, { dpReg: string; elemType: string; iterVar: string; stride: number; minOff: number; maxOff: number }>();
  private inFastVecLoop = false;

  /** Bet 112 + Bet 130: Match `i`, `i +- c`, `i * s`, `(i * s) +- c` (1 <= s <= 16, |c| <= 1024) for affine bounds hoisting! */
  private matchHoistedIterAffine(index: Expr, iterVar: string): { stride: number; off: number } | undefined {
    const matchScaled = (ex: Expr): number | undefined => {
      if (ex.kind === "ident" && ex.name === iterVar) return 1;
      if (ex.kind === "binary" && ex.op === "*") {
        if (ex.left.kind === "ident" && ex.left.name === iterVar && ex.right.kind === "int" && Number.isInteger(ex.right.value)) {
          const s = ex.right.value;
          if (s >= 1 && s <= 16) return s;
        }
        if (ex.right.kind === "ident" && ex.right.name === iterVar && ex.left.kind === "int" && Number.isInteger(ex.left.value)) {
          const s = ex.left.value;
          if (s >= 1 && s <= 16) return s;
        }
      }
      return undefined;
    };
    const directStride = matchScaled(index);
    if (directStride !== undefined) return { stride: directStride, off: 0 };
    if (index.kind === "binary" && (index.op === "+" || index.op === "-")) {
      const ls = matchScaled(index.left);
      if (ls !== undefined && index.right.kind === "int" && Number.isInteger(index.right.value)) {
        const off = index.op === "+" ? index.right.value : -index.right.value;
        if (Math.abs(off) <= 1024) return { stride: ls, off };
      }
      if (index.op === "+" && index.left.kind === "int" && Number.isInteger(index.left.value)) {
        const rs = matchScaled(index.right);
        if (rs !== undefined && Math.abs(index.left.value) <= 1024) return { stride: rs, off: index.left.value };
      }
    }
    return undefined;
  }
  private hoistedLoopStrs = new Map<string, { dpReg: string; iterVar: string }>();
  private localStackArrays = new Map<string, { ptr: string; len: number; elemType: string; irTy: string; align: number }>();
  private constRodataLists = new Map<string, { sym: string; len: number; kind: "i64" | "str" }>();
  private localCursors = new Set<string>();
  private mvClonedNames?: Set<string>;
  private mvTierSuffix = "";
  private userFnNames: Set<string>;
  private userFnAbis: Map<string, LlvmUserFnAbi>;
  private viewIdByName: Map<string, number>;
  private defaultDoneId: number;
  private loopExitLabels: string[] = [];
  private loopContinueLabels: string[] = [];
  private aliasedLocals = new Set<string>();
  private enumValues = new Map<string, Map<string, number>>();
  private structDecls = new Map<string, StructDecl>();
  private structFieldIdx = new Map<string, Map<string, number>>();
  private scalarStructs = new Map<string, ScalarStructLayout>();
  private localStructType = new Map<string, string>();
  private nonNullStructLocals = new Set<string>();
  private localSoaType = new Map<string, string>();
  private currentFnName = "";
  private localStrBuilders = new Map<string, { ptrSlot: string; lenSlot: string; capSlot: string; ascSlot: string }>();
  private localListBuilders = new Map<string, { ptrSlot: string; lenSlot: string; capSlot: string; escapes: boolean }>();
  private ownedU8MoveLocals = new Set<string>();
  private readOnlyBytesViewLocals = new Set<string>();
  private fullOverwriteU8Locals = new Set<string>();
  private localNonNegI64 = new Set<string>();
  private fnReturnStruct = new Map<string, string>();
  private static readonly INT_TBUF_ELEMS = new Set(["u8", "i8", "u16", "i16", "u32", "i32"]);
  private static readonly UINT_TBUF_ELEMS = new Set(["u8", "u16", "u32"]);
  private static readonly METHOD_BITWISE_BIN = new Set(["and", "or", "xor", "band", "bor", "bxor", "shl", "shr", "rotl", "rotr"]);
  private static readonly METHOD_BITWISE_UN = new Set(["not", "bnot", "popcnt", "clz", "ctz", "bswap"]);
  private unsignedVars: Set<string> = new Set();
  private u32PipeSubjectUnsigned: boolean[] = [];

  private isMethodBitwiseI32Call(e: Expr): boolean {
    if (e.kind !== "call" || e.callee.kind !== "prop" || e.namedArgs.length > 0 || !this.isNonCapMethodCall(e)) return false;
    const p = e.callee.prop;
    if (p === "xor" && !this.isNumeric(e.callee.object) && !(e.args.length === 1 && this.isNumeric(e.args[0]!))) return false;
    if (e.args.length === 1 && e.callee.object.kind === "prop" && ((e.callee.object.prop === "and" && p === "not") || (e.callee.object.prop === "shr" && p === "u"))) return true;
    if (e.args.length === 1 && LlvmFnBuilder.METHOD_BITWISE_BIN.has(p)) return true;
    if (e.args.length === 0 && LlvmFnBuilder.METHOD_BITWISE_UN.has(p)) return true;
    return false;
  }

  private isSignedBitwiseI32Call(e: Expr): boolean {
    if (e.kind !== "call" || e.callee.kind !== "prop" || e.namedArgs.length > 0) return false;
    if (e.callee.prop !== "shr" || e.args.length !== 1) return false;
    const curSubjUnsigned = this.u32PipeSubjectUnsigned.length > 0
      ? this.u32PipeSubjectUnsigned[this.u32PipeSubjectUnsigned.length - 1]
      : false;
    return !isUnsignedBitwiseExpr(e.callee.object, this.unsignedVars, curSubjUnsigned);
  }

  private matchIntTruncDivConstWith(e: Expr, isIntLhs: (lhs: Expr) => boolean): { lhs: Expr; k: number } | null {
    if (
      e.kind === "call" &&
      e.callee.kind === "ident" &&
      e.callee.name === "int" &&
      e.args.length === 1 &&
      e.args[0].kind === "binary" &&
      e.args[0].op === "/" &&
      e.args[0].right.kind === "int"
    ) {
      const k = e.args[0].right.value;
      if (Number.isInteger(k) && k >= 2 && k <= 1073741824 && isIntLhs(e.args[0].left)) {
        return { lhs: e.args[0].left, k };
      }
    }
    return null;
  }

  private matchIntModConstWith(e: Expr, isIntLhs: (lhs: Expr) => boolean): { lhs: Expr; k: number } | null {
    if (e.kind === "binary" && e.op === "%" && e.right.kind === "int") {
      const k = e.right.value;
      if (Number.isInteger(k) && k >= 2 && k <= 1073741824 && isIntLhs(e.left)) {
        return { lhs: e.left, k };
      }
    }
    return null;
  }

  private isStrByteCall(e: Expr): boolean {
    return (
      e.kind === "call" &&
      e.callee.kind === "prop" &&
      e.callee.prop === "byte" &&
      e.args.length <= 1 &&
      !(e.callee.object.kind === "prop" && ["push", "peek", "next"].includes(e.callee.object.prop)) &&
      this.isNonCapMethodCall(e)
    );
  }

  private isCursorByteCall(e: Expr): "peek" | "next" | null {
    if (
      e.kind === "call" &&
      e.callee.kind === "prop" &&
      e.callee.prop === "byte" &&
      e.args.length === 0 &&
      e.callee.object.kind === "prop" &&
      (e.callee.object.prop === "peek" || e.callee.object.prop === "next") &&
      this.isNonCapMethodCall(e)
    ) {
      return e.callee.object.prop;
    }
    return null;
  }

  private isKnownStrExpr(e: Expr): boolean {
    switch (e.kind) {
      case "string":
        return true;
      case "ident":
        return this.hoistedStrParams.has(e.name);
      case "binary":
        return e.op === "+" && (this.isKnownStrExpr(e.left) || this.isKnownStrExpr(e.right));
      case "call":
        if (e.callee.kind === "ident") {
          if (e.callee.name === "str") return true;
          const fnDecl = this.ir.checked.program.fns.find((f) => f.name === e.callee.name);
          if (fnDecl?.returnType?.trim() === "str") return true;
        }
        return false;
      default:
        return false;
    }
  }

  private resolveSoaExprType(expr: Expr): string | undefined {
    if (expr.kind === "ident") return this.localSoaType.get(expr.name);
    if (expr.kind === "prop") {
      const base = this.inferStructType(expr.object);
      if (base) {
        const fld = this.structDecls.get(base)?.fields.find((f) => f.name === expr.prop);
        if (fld) {
          const tn = fld.typeName.trim();
          if (tn.startsWith("soa ")) {
            const inner = tn.slice(4).replace(/\[\]\??$/, "").trim();
            if (this.structDecls.has(inner)) return inner;
          }
        }
      }
    }
    return undefined;
  }

  private resolveSoaCol(expr: Expr): { key: string; soaVar: string; fieldIdx: number; elemType: string } | undefined {
    if (expr.kind !== "prop") return undefined;
    const sName = this.resolveSoaExprType(expr.object);
    if (!sName) return undefined;
    const decl = this.structDecls.get(sName);
    if (!decl) return undefined;
    const fieldIdx = decl.fields.findIndex((f) => f.name === expr.prop);
    if (fieldIdx < 0) return undefined;
    const fBase = decl.fields[fieldIdx]!.typeName.replace(/\?$/, "").trim();
    if (!["u8", "i8", "u16", "i16", "u32", "i32", "u64", "i64", "f32", "f64"].includes(fBase)) return undefined;
    const soaVar = expr.object.kind === "ident" ? expr.object.name : "";
    const key = soaVar ? `${soaVar}.${expr.prop}` : "";
    return { key, soaVar, fieldIdx, elemType: fBase };
  }

  private resolveStructNumArrayField(expr: Expr): string | undefined {
    if (expr.kind !== "prop") return undefined;
    const stName = this.inferStructType(expr.object);
    if (!stName) return undefined;
    const fld = this.structDecls.get(stName)?.fields.find((f) => f.name === expr.prop);
    if (!fld) return undefined;
    const tn = fld.typeName.trim();
    if (tn.endsWith("?")) return undefined;
    return llvmNumericArrayElemType(tn) ?? undefined;
  }

  private resolveStructScalarField(expr: Expr): "int" | "float" | "bool" | undefined {
    if (expr.kind !== "prop") return undefined;
    const stName = this.inferStructType(expr.object);
    if (!stName) return undefined;
    const fld = this.structDecls.get(stName)?.fields.find((f) => f.name === expr.prop);
    if (!fld) return undefined;
    const tn = fld.typeName.trim();
    if (tn.endsWith("?")) return undefined;
    if (tn === "int" || tn === "i8" || tn === "u8" || tn === "i16" || tn === "u16" || tn === "i32" || tn === "u32" || tn === "i64" || tn === "u64") {
      return "int";
    }
    if (tn === "float" || tn === "f32" || tn === "f64") return "float";
    if (tn === "bool") return "bool";
    return undefined;
  }

  private isNonNullStructExpr(expr: Expr): boolean {
    if (expr.kind === "struct_lit" || expr.kind === "struct_with") return true;
    if (expr.kind === "ident") return this.nonNullStructLocals.has(expr.name);
    if (expr.kind === "prop") {
      if (!this.isNonNullStructExpr(expr.object)) return false;
      const base = this.inferStructType(expr.object);
      if (!base) return false;
      const fld = this.structDecls.get(base)?.fields.find((f) => f.name === expr.prop);
      if (!fld) return false;
      const tn = fld.typeName.trim();
      return !tn.endsWith("?") && this.structDecls.has(tn);
    }
    return false;
  }

  private isFreshNonAliasingExpr(expr: Expr): boolean {
    switch (expr.kind) {
      case "int":
      case "float":
      case "bool":
      case "null":
      case "string":
      case "str":
      case "bytes_lit":
      case "typed_array":
      case "struct_lit":
      case "struct_with":
      case "binary":
      case "unary":
      case "list":
      case "record":
      case "call":
        return true;
      default:
        return this.isNumeric(expr) || this.isKnownStrExpr(expr);
    }
  }

  private emitInlineFreezeStruct(valReg: string): void {
    const tag = this.fresh("fst_t");
    const isSt = this.fresh("fst_is");
    const doLbl = this.freshLabel("fst_do");
    const doneLbl = this.freshLabel("fst_done");
    this.emit(`${tag} = and i64 ${valReg}, -281474976710656`);
    this.emit(`${isSt} = icmp eq i64 ${tag}, -844424930131968`);
    this.emitTerm(`br i1 ${isSt}, label %${doLbl}, label %${doneLbl}`);
    this.label(doLbl);
    const raw = this.fresh("fst_r");
    const sp = this.fresh("fst_p");
    const flp = this.fresh("fst_fp");
    const fl = this.fresh("fst_fl");
    const isAr = this.fresh("fst_ia");
    const rcLbl = this.freshLabel("fst_rc");
    this.emit(`${raw} = and i64 ${valReg}, 281474976710655`);
    this.emit(`${sp} = inttoptr i64 ${raw} to ptr`);
    this.emit(`${flp} = getelementptr inbounds %VerinStructHdr, ptr ${sp}, i32 0, i32 1`);
    this.emit(`${fl} = load i32, ptr ${flp}, align 4`);
    this.emit(`${isAr} = and i32 ${fl}, 2`);
    const okAr = this.fresh("fst_oa");
    this.emit(`${okAr} = icmp ne i32 ${isAr}, 0`);
    this.emitTerm(`br i1 ${okAr}, label %${rcLbl}, label %${doneLbl}`);
    this.label(rcLbl);
    this.emit(`store i32 2, ptr ${sp}, align 4`);
    this.emitTerm(`br label %${doneLbl}`);
    this.label(doneLbl);
  }

  private emitInlineUnboxF64(valReg: string): string {
    if (this.autoStructs) {
      const sym = "@verin_unbox_f64_fast";
      if (!this.autoStructs.inlineHelpers.has(sym)) {
        this.autoStructs.inlineHelpers.set(
          sym,
          [
            `define internal fastcc double ${sym}(i64 %v) inlinehint {`,
            `entry:`,
            `  %ok = icmp ult i64 %v, -2251799813685248`,
            `  %e = call i1 @llvm.expect.i1(i1 %ok, i1 true)`,
            `  br i1 %e, label %fast, label %slow`,
            `fast:`,
            `  %fd = bitcast i64 %v to double`,
            `  ret double %fd`,
            `slow:`,
            `  %sd = call double @verin_unbox_f64(i64 %v) cold`,
            `  ret double %sd`,
            `}`,
          ].join("\n"),
        );
      }
      const out = this.fresh("ubn_o");
      this.emit(`${out} = call fastcc double ${sym}(i64 ${valReg})`);
      return out;
    }
    const isNum = this.fresh("ubn_ok");
    const expNum = this.fresh("ubn_e");
    const fastLbl = this.freshLabel("ubn_f");
    const slowLbl = this.freshLabel("ubn_s");
    const doneLbl = this.freshLabel("ubn_d");
    const slot = this.allocaSlot("double", "ubn_r_");
    // 0xfff8000000000000 = -2251799813685248i64 (unsigned: any value < 0xfff8... is an unboxed IEEE-754 double)
    this.emit(`${isNum} = icmp ult i64 ${valReg}, -2251799813685248`);
    this.emit(`${expNum} = call i1 @llvm.expect.i1(i1 ${isNum}, i1 true)`);
    this.emitTerm(`br i1 ${expNum}, label %${fastLbl}, label %${slowLbl}`);
    this.label(fastLbl);
    const fd = this.fresh("ubn_fd");
    this.emit(`${fd} = bitcast i64 ${valReg} to double`);
    this.emit(`store double ${fd}, ptr ${slot}, align 8`);
    this.emitTerm(`br label %${doneLbl}`);
    this.label(slowLbl);
    const sd = this.fresh("ubn_sd");
    this.emit(`${sd} = call double @verin_unbox_f64(i64 ${valReg}) cold`);
    this.emit(`store double ${sd}, ptr ${slot}, align 8`);
    this.emitTerm(`br label %${doneLbl}`);
    this.label(doneLbl);
    const out = this.fresh("ubn_o");
    this.emit(`${out} = load double, ptr ${slot}, align 8`);
    return out;
  }

  private emitStructFieldVal(objExpr: Expr, stName: string, slotIdx: number, propName: string): string {
    const obj = this.emitExpr(objExpr);
    if (this.isNonNullStructExpr(objExpr)) {
      const raw = this.fresh("st_raw");
      const sp = this.fresh("st_p");
      const fp0 = this.fresh("st_f0");
      const fp = this.fresh("st_fp");
      const fv = this.fresh("st_fv");
      this.emit(`${raw} = and i64 ${obj}, 281474976710655`);
      this.emit(`${sp} = inttoptr i64 ${raw} to ptr`);
      this.emit(`${fp0} = getelementptr inbounds %VerinStructHdr, ptr ${sp}, i32 1`);
      this.emit(`${fp} = getelementptr inbounds i64, ptr ${fp0}, i32 ${slotIdx}`);
      this.emit(`${fv} = load i64, ptr ${fp}, align 8`);
      return fv;
    }
    const tag = this.fresh("st_tag");
    const isSt = this.fresh("st_is");
    const expSt = this.fresh("st_es");
    const fastLbl = this.freshLabel("st_fast");
    const slowLbl = this.freshLabel("st_slow");
    const joinLbl = this.freshLabel("st_join");
    const resSlot = this.allocaSlot("i64", "st_r_");
    this.emit(`${tag} = and i64 ${obj}, -281474976710656`);
    this.emit(`${isSt} = icmp eq i64 ${tag}, -844424930131968`);
    this.emit(`${expSt} = call i1 @llvm.expect.i1(i1 ${isSt}, i1 true)`);
    this.emitTerm(`br i1 ${expSt}, label %${fastLbl}, label %${slowLbl}`);
    this.label(fastLbl);
    const raw = this.fresh("st_raw");
    const sp = this.fresh("st_p");
    const fp0 = this.fresh("st_f0");
    const fp = this.fresh("st_fp");
    const fv = this.fresh("st_fv");
    this.emit(`${raw} = and i64 ${obj}, 281474976710655`);
    this.emit(`${sp} = inttoptr i64 ${raw} to ptr`);
    this.emit(`${fp0} = getelementptr inbounds %VerinStructHdr, ptr ${sp}, i32 1`);
    this.emit(`${fp} = getelementptr inbounds i64, ptr ${fp0}, i32 ${slotIdx}`);
    this.emit(`${fv} = load i64, ptr ${fp}, align 8`);
    this.emit(`store i64 ${fv}, ptr ${resSlot}, align 8`);
    this.emitTerm(`br label %${joinLbl}`);
    this.label(slowLbl);
    const { sstrSym } = this.strings.intern(propName);
    const sv = this.fresh("pr");
    this.emit(`${sv} = call i64 @verin_get_prop_sstr(ptr %m, i64 ${obj}, ptr ${sstrSym}) cold`);
    this.emit(`store i64 ${sv}, ptr ${resSlot}, align 8`);
    this.emitTerm(`br label %${joinLbl}`);
    this.label(joinLbl);
    const out = this.fresh("st_out");
    this.emit(`${out} = load i64, ptr ${resSlot}, align 8`);
    return out;
  }

  private getIntIndexElemType(e: Expr, shadowLocals?: Set<string>): string | "rodata_i64" | null {
    if (e.kind !== "index" || e.index.kind === "range") return null;
    if (e.object.kind === "bytes_lit") return "u8";
    if (e.object.kind === "prop") {
      const col = this.resolveSoaCol(e.object);
      if (col) return LlvmFnBuilder.INT_TBUF_ELEMS.has(col.elemType) ? col.elemType : null;
      const sfElem = this.resolveStructNumArrayField(e.object);
      return sfElem && LlvmFnBuilder.INT_TBUF_ELEMS.has(sfElem) ? sfElem : null;
    }
    if (e.object.kind !== "ident") return null;
    const name = e.object.name;
    const cl = this.constRodataLists.get(name);
    if (cl && cl.kind === "i64") return "rodata_i64";
    const sa = this.localStackArrays.get(name);
    if (sa) return LlvmFnBuilder.INT_TBUF_ELEMS.has(sa.elemType) ? sa.elemType : null;
    const locElem = this.localNumArrayElem.get(name);
    if (locElem) return LlvmFnBuilder.INT_TBUF_ELEMS.has(locElem) ? locElem : null;
    const isShadowed = shadowLocals ? shadowLocals.has(name) : this.localSlots.has(name);
    if (!isShadowed && !this.inStdFn) {
      const durElem = this.ir.durableNumArrays.get(name);
      if (durElem && LlvmFnBuilder.INT_TBUF_ELEMS.has(durElem)) return durElem;
    }
    return null;
  }

  constructor(
    ir: IrModule,
    strings: LlvmStringPool,
    returnType: "void" | "i32" | "i64" | "i64int" | "double" | "i1" | `simd:${string}`,
    inUserFn = false,
    userFnAbis: Map<string, LlvmUserFnAbi> = new Map(),
    autoStructs: AutoStructPool = new AutoStructPool(),
    returnStructName?: string,
    scalarStructs: Map<string, ScalarStructLayout> = new Map(),
    inStdFn = false,
    mvClonedNames?: Set<string>,
    mvTierSuffix = "",
    currentFnName = "",
  ) {
    this.ir = ir;
    this.strings = strings;
    this.autoStructs = autoStructs;
    this.returnType = returnType;
    this.returnStructName = returnStructName;
    this.scalarStructs = scalarStructs;
    this.inUserFn = inUserFn;
    this.inStdFn = inStdFn;
    this.mvClonedNames = mvClonedNames;
    this.mvTierSuffix = mvTierSuffix;
    this.currentFnName = currentFnName;
    this.userFnNames = new Set(ir.fns.map((f) => f.name));
    this.userFnAbis = userFnAbis;
    this.viewIdByName = new Map(ir.views.map((v) => [v.name, v.id]));
    this.defaultDoneId =
      ir.checked.stateIds.get("done") ?? ir.states.find((s) => s.isFinal)?.id ?? 0;
    for (const en of ir.checked.program.enums ?? []) {
      if (en.isPayloadEnum) continue;
      const m = new Map<string, number>();
      for (const v of en.variants) m.set(v.name, v.value);
      this.enumValues.set(en.name, m);
    }
    for (const bs of ir.checked.program.bitsets ?? []) {
      const m = new Map<string, number>();
      for (const f of bs.flags) m.set(f.name, f.mask);
      m.set("ALL", bs.allMask);
      m.set("NONE", 0);
      this.enumValues.set(bs.name, m);
    }
    for (const st of ir.checked.program.structs ?? []) {
      this.structDecls.set(st.name, st);
      const fm = new Map<string, number>();
      st.fields.forEach((f, idx) => fm.set(f.name, idx));
      this.structFieldIdx.set(st.name, fm);
    }
    for (const fn of ir.checked.program.fns) {
      if (fn.returnType) {
        const base = fn.returnType.replace(/\?$/, "").trim();
        if (this.structDecls.has(base)) this.fnReturnStruct.set(fn.name, base);
      }
    }
    this.fnRetSimd = collectSimdFnReturnTypes(ir.checked.program);
    const self = this;
    this.simdEmitter = new LlvmSimdEmitter({
      emit: (line) => self.emit(line),
      emitTerm: (line) => self.emitTerm(line),
      label: (name) => self.label(name),
      fresh: (p) => self.fresh(p),
      freshLabel: (p) => self.freshLabel(p),
      allocaSlot: (ty, p, align) => self.allocaSlot(ty, p, align),
      emitExpr: (e) => self.emitExpr(e),
      emitNumExpr: (e) => self.emitNumExpr(e),
      emitI32Expr: (e) => self.emitI32Expr(e),
      emitI64Expr: (e) => self.emitI64Expr(e),
      emitBoolExpr: (e) => self.emitBoolExpr(e),
      emitUserFnCallSimd: (fnName, args) => self.emitUserFnCallSimd(fnName, args),
      getSimdLocalSlot: (name) => self.simdSlots.get(name),
      getSimdScalarSlot: (name) => self.simdScalarSlots.get(name),
      declareIntrinsic: (decl) => self.autoStructs.extraIntrinsics.add(decl),
      emitBufPtrLen: (e) => self.emitSimdBufPtrLen(e),
      emitOobTrap: () => {
        self.emit(`call void @verin_trap_fuel(ptr %m) cold`);
        self.emitTerm(`unreachable`);
      },
      get simdTarget() { return self.autoStructs.simdTarget; },
      get cryptoTarget() { return self.autoStructs.cryptoTarget; },
      get simdEnv() { return self.simdEnv; },
      get fnRetSimd() { return self.fnRetSimd; },
    });
    const sysCtx: SysLlvmContext = autoStructs.sysCtx ?? {
      enabled: false,
      hasSysFfi: false,
      hasSysMem: false,
      hasSysThread: false,
      arch: "x86_64",
      cStructs: new Map(),
      cLayouts: new Map(),
      externFns: new Map(),
      exportCFns: new Map(),
      needsMemcpy: false,
      threadTrampolines: new Map(),
    };
    this.sysEmitter = new LlvmSysEmitter(sysCtx, {
      emit: (line) => self.emit(line),
      emitTerm: (line) => self.emitTerm(line),
      label: (name) => self.label(name),
      fresh: (p) => self.fresh(p),
      freshLabel: (p) => self.freshLabel(p),
      allocaSlot: (ty, p, align) => self.allocaSlot(ty, p, align),
      internString: (s) => self.strings.intern(s),
      emitExpr: (e) => self.emitExpr(e),
      emitNumExpr: (e) => self.emitNumExpr(e),
      emitI32Expr: (e) => self.emitI32Expr(e),
      emitI64Expr: (e) => self.emitI64Expr(e),
      emitBoolExpr: (e) => self.emitBoolExpr(e),
      emitBoxBool: (b) => self.emitBoxBool(b),
      emitStmt: (st) => self.emitStmt(st),
      getLocalSlot: (n) => self.localSlots.get(n),
      setLocalSlot: (n, slot) => self.localSlots.set(n, slot),
      isTerminated: () => self.terminated,
      emitDefers: () => self.emitPendingDefers(),
      isMachineless: false,
    });
  }

  private fnDefers: Stmt[][] = [];

  private emitPendingDefers(): void {
    if (this.fnDefers.length === 0) return;
    const pending = this.fnDefers.slice();
    this.fnDefers = [];
    for (let i = pending.length - 1; i >= 0; i--) {
      for (const st of pending[i]!) {
        if (this.terminated) break;
        this.emitStmt(st);
      }
    }
    this.fnDefers = pending;
  }

  private resolveEnumConst(enumName: string, variant: string): number | undefined {
    return this.enumValues.get(enumName)?.get(variant);
  }

  private inferStructType(expr: Expr): string | undefined {
    if (expr.kind === "struct_lit") return this.structDecls.has(expr.structName) ? expr.structName : undefined;
    if (expr.kind === "struct_with") return this.inferStructType(expr.base);
    if (expr.kind === "ident") return this.localStructType.get(expr.name);
    if (expr.kind === "call" && expr.callee.kind === "ident") return this.fnReturnStruct.get(expr.callee.name);
    if (expr.kind === "prop") {
      const base = this.inferStructType(expr.object);
      if (base) {
        const fld = this.structDecls.get(base)?.fields.find((f) => f.name === expr.prop);
        if (fld) {
          const t = fld.typeName.replace(/\?$/, "").trim();
          if (this.structDecls.has(t)) return t;
        }
      }
    }
    if (expr.kind === "index" && expr.index.kind !== "range") {
      const soaInner = this.resolveSoaExprType(expr.object);
      if (soaInner) return soaInner;
    }
    return undefined;
  }

  fresh(prefix = "t"): string {
    const last = prefix.length > 0 ? prefix.charCodeAt(prefix.length - 1) : 0;
    const sep = last >= 48 && last <= 57 ? "_" : "";
    return `%${prefix}${sep}${this.tmpId++}`;
  }

  freshLabel(prefix = "bb"): string {
    return `${prefix}.${this.lblId++}`;
  }

  emit(line: string): void {
    if (this.terminated) return;
    this.body.push(`  ${line}`);
  }

  emitTerm(line: string): void {
    if (this.terminated) return;
    this.body.push(`  ${line}`);
    this.terminated = true;
  }

  label(name: string): void {
    this.body.push(`${name}:`);
    this.terminated = false;
  }

  isTerminated(): boolean {
    return this.terminated;
  }

  allocaSlot(ty: string, hint = "loc", align?: number): string {
    const p = this.fresh(hint);
    const a = align ?? (ty === "i1" || ty === "i8" ? 1 : ty === "i32" ? 4 : 8);
    this.allocas.push(`  ${p} = alloca ${ty}, align ${a}`);
    return p;
  }

  private emitSimdBufPtrLen(e: Expr): { dpReg: string; lenReg: string } {
    if (e.kind === "bytes_lit") {
      const info = this.strings.internBytes(e.hex);
      return { dpReg: info.sym, lenReg: String(info.byteLen) };
    }
    if (e.kind === "ident") {
      const bl = this.localBytesLits.get(e.name);
      if (bl) return { dpReg: bl.sym, lenReg: String(bl.byteLen) };
      const hs = this.hoistedStrParams.get(e.name);
      if (hs) return { dpReg: hs.dpReg, lenReg: hs.lenReg };
      const ht = this.hoistedTbufParams.get(e.name);
      if (ht) return { dpReg: ht.dpReg, lenReg: ht.lenReg };
      const hlt = this.hoistedLocalTbufs.get(e.name);
      if (hlt) {
        const dpReg = this.fresh("hlt_dp");
        const lenReg = this.fresh("hlt_len");
        this.emit(`${dpReg} = load ptr, ptr ${hlt.dpSlot}, align 8`);
        this.emit(`${lenReg} = load i32, ptr ${hlt.lenSlot}, align 4`);
        return { dpReg, lenReg };
      }
      const sa = this.localStackArrays.get(e.name);
      if (sa) return { dpReg: sa.ptr, lenReg: String(sa.len) };
      const arrElem = this.localNumArrayElem.get(e.name);
      if (arrElem && (!this.currentParamNames.has(e.name) || arrElem !== "u8")) {
        // Known VerinTypedBuf (never VerinStr): 4 straight-line instructions, zero tag-branch diamond!
        const val = this.emitExpr(e);
        const raw = this.fresh("sbl_raw");
        const basePtr = this.fresh("sbl_bp");
        const tlp = this.fresh("sbl_tlp");
        const lenReg = this.fresh("sbl_len");
        const tdp = this.fresh("sbl_tdp");
        const dpReg = this.fresh("sbl_dp");
        this.emit(`${raw} = and i64 ${val}, 281474976710655`);
        this.emit(`${basePtr} = inttoptr i64 ${raw} to ptr`);
        this.emit(`${tlp} = getelementptr inbounds %VerinTypedBuf, ptr ${basePtr}, i32 0, i32 1`);
        this.emit(`${lenReg} = load i32, ptr ${tlp}, align 4`);
        this.emit(`${tdp} = getelementptr inbounds %VerinTypedBuf, ptr ${basePtr}, i32 0, i32 7`);
        this.emit(`${dpReg} = load ptr, ptr ${tdp}, align 8`);
        return { dpReg, lenReg };
      }
    }
    const val = this.emitExpr(e);
    const tag = this.fresh("sbl_tag");
    const isStr = this.fresh("sbl_is");
    const raw = this.fresh("sbl_raw");
    const basePtr = this.fresh("sbl_bp");
    const strLbl = this.freshLabel("sbl_str");
    const tbLbl = this.freshLabel("sbl_tb");
    const doneLbl = this.freshLabel("sbl_done");
    this.emit(`${tag} = and i64 ${val}, ${VERIN_TAG_MASK_S}`);
    this.emit(`${isStr} = icmp eq i64 ${tag}, ${VERIN_TAG_STR_S}`);
    this.emit(`${raw} = and i64 ${val}, 281474976710655`);
    this.emit(`${basePtr} = inttoptr i64 ${raw} to ptr`);
    this.emitTerm(`br i1 ${isStr}, label %${strLbl}, label %${tbLbl}`);

    this.label(strLbl);
    const slp = this.fresh("sbl_slp");
    const sl = this.fresh("sbl_sl");
    const sdp = this.fresh("sbl_sdp");
    const sd = this.fresh("sbl_sd");
    this.emit(`${slp} = getelementptr inbounds %VerinStr, ptr ${basePtr}, i32 0, i32 1`);
    this.emit(`${sl} = load i32, ptr ${slp}, align 4`);
    this.emit(`${sdp} = getelementptr inbounds %VerinStr, ptr ${basePtr}, i32 0, i32 4`);
    this.emit(`${sd} = load ptr, ptr ${sdp}, align 8`);
    this.emitTerm(`br label %${doneLbl}`);

    this.label(tbLbl);
    const tlp = this.fresh("sbl_tlp");
    const tl = this.fresh("sbl_tl");
    const tdp = this.fresh("sbl_tdp");
    const td = this.fresh("sbl_td");
    this.emit(`${tlp} = getelementptr inbounds %VerinTypedBuf, ptr ${basePtr}, i32 0, i32 1`);
    this.emit(`${tl} = load i32, ptr ${tlp}, align 4`);
    this.emit(`${tdp} = getelementptr inbounds %VerinTypedBuf, ptr ${basePtr}, i32 0, i32 7`);
    this.emit(`${td} = load ptr, ptr ${tdp}, align 8`);
    this.emitTerm(`br label %${doneLbl}`);

    this.label(doneLbl);
    const lenReg = this.fresh("sbl_len");
    const dpReg = this.fresh("sbl_dp");
    this.emit(`${lenReg} = phi i32 [ ${sl}, %${strLbl} ], [ ${tl}, %${tbLbl} ]`);
    this.emit(`${dpReg} = phi ptr [ ${sd}, %${strLbl} ], [ ${td}, %${tbLbl} ]`);
    return { dpReg, lenReg };
  }

  emitSimdTopExpr(e: Expr, simdType: string): string {
    return this.simdEmitter.emitSimdExpr(e, simdType);
  }

  private emitUserFnCallSimd(fnName: string, callArgs: Expr[]): string | null {
    const abi = this.userFnAbis.get(fnName);
    if (!abi || !abi.retAbi.startsWith("simd:")) return null;
    const retSimd = abi.retAbi.slice(5);
    const retInfo = getSimdTypeInfo(retSimd)!;
    const fnDecl = this.ir.checked.program.fns.find((f) => f.name === fnName);
    if (!fnDecl) return null;
    const args: string[] = ["ptr %m"];
    for (let i = 0; i < fnDecl.params.length; i++) {
      const pAbi = abi.paramAbis[i]!;
      const argE = i < callArgs.length ? callArgs[i] : fnDecl.params[i]!.defaultExpr;
      if (pAbi.startsWith("simd:")) {
        const ps = pAbi.slice(5);
        const pi = getSimdTypeInfo(ps)!;
        const vr = argE ? this.simdEmitter.emitSimdExpr(argE, ps) : "zeroinitializer";
        args.push(`${pi.llvmVec} ${vr}`);
      } else if (pAbi === "f64") {
        args.push(`double ${argE ? this.emitNumExpr(argE) : "0.0"}`);
      } else if (pAbi === "i64") {
        args.push(`i64 ${argE ? this.emitI64Expr(argE) : "0"}`);
      } else if (pAbi === "i1") {
        args.push(`i1 ${argE ? this.emitBoolExpr(argE) : "false"}`);
      } else if (pAbi === "str") {
        const sv = argE ? this.emitExpr(argE) : VERIN_NULL;
        const h = this.emitHoistStrValue(sv, "ssa");
        args.push(`i64 ${sv}`, `ptr ${h.dpReg}`, `i32 ${h.lenReg}`, `i1 ${h.isStrReg}`);
      } else {
        args.push(`i64 ${argE ? this.emitExpr(argE) : VERIN_NULL}`);
      }
    }
    const r = this.fresh("sfnr");
    const mvSfx = this.mvTierSuffix && this.mvClonedNames?.has(fnName) ? this.mvTierSuffix : "";
    this.emit(`${r} = call fastcc ${retInfo.llvmVec} @verin_fn_${sanitizeSym(fnName)}${mvSfx}(${args.join(", ")})`);
    return r;
  }

  /** Round 3 Bet (`hoist_str_param_ptr_len` / `str_fn_abi`): Extract `(dp, len, isStr)` once from a NaN-boxed value. */
  private emitHoistStrValue(valReg: string, pfx = "hs"): { dpReg: string; lenReg: string; isStrReg: string } {
    const tag = this.fresh(`${pfx}_tag`);
    const isStr = this.fresh(`${pfx}_ok`);
    const exp = this.fresh(`${pfx}_exp`);
    const fastLbl = this.freshLabel(`${pfx}_fast`);
    const slowLbl = this.freshLabel(`${pfx}_slow`);
    const doneLbl = this.freshLabel(`${pfx}_done`);
    this.emit(`${tag} = and i64 ${valReg}, ${VERIN_TAG_MASK_S}`);
    this.emit(`${isStr} = icmp eq i64 ${tag}, ${VERIN_TAG_STR_S}`);
    this.emit(`${exp} = call i1 @llvm.expect.i1(i1 ${isStr}, i1 true)`);
    this.emitTerm(`br i1 ${exp}, label %${fastLbl}, label %${slowLbl}`);

    this.label(fastLbl);
    const raw = this.fresh(`${pfx}_raw`);
    const sp = this.fresh(`${pfx}_sp`);
    const lp = this.fresh(`${pfx}_lp`);
    const lv = this.fresh(`${pfx}_lv`);
    const pp = this.fresh(`${pfx}_pp`);
    const dpv = this.fresh(`${pfx}_dpv`);
    this.emit(`${raw} = and i64 ${valReg}, 281474976710655`);
    this.emit(`${sp} = inttoptr i64 ${raw} to ptr`);
    const lenMd = isOptBetEnabled("str_len_nonneg_range", true) ? ", !range !0" : "";
    this.emit(`${lp} = getelementptr inbounds %VerinStr, ptr ${sp}, i32 0, i32 1`);
    this.emit(`${lv} = load i32, ptr ${lp}, align 4${lenMd}`);
    this.emit(`${pp} = getelementptr inbounds %VerinStr, ptr ${sp}, i32 0, i32 4`);
    this.emit(`${dpv} = load ptr, ptr ${pp}, align 8`);
    this.emitTerm(`br label %${doneLbl}`);

    this.label(slowLbl);
    if (isOptBetEnabled("coerce_hoisted_str_entry", true)) {
      const sv = this.fresh(`${pfx}_sv`);
      const sraw = this.fresh(`${pfx}_sraw`);
      const ssp = this.fresh(`${pfx}_ssp`);
      const slp = this.fresh(`${pfx}_slp`);
      const slv = this.fresh(`${pfx}_slv`);
      const spp = this.fresh(`${pfx}_spp`);
      const sdpv = this.fresh(`${pfx}_sdpv`);
      this.emit(`${sv} = call i64 @verin_to_str(ptr %m, i64 ${valReg}) cold`);
      this.emit(`${sraw} = and i64 ${sv}, 281474976710655`);
      this.emit(`${ssp} = inttoptr i64 ${sraw} to ptr`);
      this.emit(`${slp} = getelementptr inbounds %VerinStr, ptr ${ssp}, i32 0, i32 1`);
      this.emit(`${slv} = load i32, ptr ${slp}, align 4${lenMd}`);
      this.emit(`${spp} = getelementptr inbounds %VerinStr, ptr ${ssp}, i32 0, i32 4`);
      this.emit(`${sdpv} = load ptr, ptr ${spp}, align 8`);
      this.emitTerm(`br label %${doneLbl}`);

      this.label(doneLbl);
      const lenReg = this.fresh(`${pfx}_len`);
      const dpReg = this.fresh(`${pfx}_dp`);
      this.emit(`${lenReg} = phi i32 [ ${lv}, %${fastLbl} ], [ ${slv}, %${slowLbl} ]`);
      this.emit(`${dpReg} = phi ptr [ ${dpv}, %${fastLbl} ], [ ${sdpv}, %${slowLbl} ]`);
      return { dpReg, lenReg, isStrReg: "true" };
    }
    this.emitTerm(`br label %${doneLbl}`);

    this.label(doneLbl);
    const lenReg = this.fresh(`${pfx}_len`);
    const dpReg = this.fresh(`${pfx}_dp`);
    this.emit(`${lenReg} = phi i32 [ ${lv}, %${fastLbl} ], [ 0, %${slowLbl} ]`);
    this.emit(`${dpReg} = phi ptr [ ${dpv}, %${fastLbl} ], [ null, %${slowLbl} ]`);
    return { dpReg, lenReg, isStrReg: isStr };
  }

  /** Cycle 40: Hoist `(dp, len)` once at function entry for non-resized TypedBuf/bytes parameters used in SIMD ops. */
  private emitHoistTbufValue(valReg: string, pfx = "ht", allowStr = false): { dpReg: string; lenReg: string } {
    const tag = this.fresh(`${pfx}_tag`);
    const isTb = this.fresh(`${pfx}_istb`);
    const expTb = this.fresh(`${pfx}_exptb`);
    const tbLbl = this.freshLabel(`${pfx}_tb`);
    const elseLbl = this.freshLabel(`${pfx}_else`);
    const doneLbl = this.freshLabel(`${pfx}_done`);
    this.emit(`${tag} = and i64 ${valReg}, ${VERIN_TAG_MASK_S}`);
    this.emit(`${isTb} = icmp eq i64 ${tag}, ${VERIN_TAG_TBUF_S}`);
    this.emit(`${expTb} = call i1 @llvm.expect.i1(i1 ${isTb}, i1 true)`);
    this.emitTerm(`br i1 ${expTb}, label %${tbLbl}, label %${elseLbl}`);

    this.label(tbLbl);
    const raw = this.fresh(`${pfx}_raw`);
    const tp = this.fresh(`${pfx}_tp`);
    const tlp = this.fresh(`${pfx}_tlp`);
    const tlv = this.fresh(`${pfx}_tlv`);
    const tdp = this.fresh(`${pfx}_tdp`);
    const tdv = this.fresh(`${pfx}_tdv`);
    const lenMd = isOptBetEnabled("str_len_nonneg_range", true) ? ", !range !0" : "";
    this.emit(`${raw} = and i64 ${valReg}, 281474976710655`);
    this.emit(`${tp} = inttoptr i64 ${raw} to ptr`);
    this.emit(`${tlp} = getelementptr inbounds %VerinTypedBuf, ptr ${tp}, i32 0, i32 1`);
    this.emit(`${tlv} = load i32, ptr ${tlp}, align 4${lenMd}`);
    this.emit(`${tdp} = getelementptr inbounds %VerinTypedBuf, ptr ${tp}, i32 0, i32 7`);
    this.emit(`${tdv} = load ptr, ptr ${tdp}, align 8`);
    this.emitTerm(`br label %${doneLbl}`);

    if (allowStr) {
      this.label(elseLbl);
      const isStr = this.fresh(`${pfx}_isstr`);
      const strLbl = this.freshLabel(`${pfx}_str`);
      const nilLbl = this.freshLabel(`${pfx}_nil`);
      this.emit(`${isStr} = icmp eq i64 ${tag}, ${VERIN_TAG_STR_S}`);
      this.emitTerm(`br i1 ${isStr}, label %${strLbl}, label %${nilLbl}`);

      this.label(strLbl);
      const sraw = this.fresh(`${pfx}_sraw`);
      const sp = this.fresh(`${pfx}_sp`);
      const slp = this.fresh(`${pfx}_slp`);
      const slv = this.fresh(`${pfx}_slv`);
      const sdp = this.fresh(`${pfx}_sdp`);
      const sdv = this.fresh(`${pfx}_sdv`);
      this.emit(`${sraw} = and i64 ${valReg}, 281474976710655`);
      this.emit(`${sp} = inttoptr i64 ${sraw} to ptr`);
      this.emit(`${slp} = getelementptr inbounds %VerinStr, ptr ${sp}, i32 0, i32 1`);
      this.emit(`${slv} = load i32, ptr ${slp}, align 4${lenMd}`);
      this.emit(`${sdp} = getelementptr inbounds %VerinStr, ptr ${sp}, i32 0, i32 4`);
      this.emit(`${sdv} = load ptr, ptr ${sdp}, align 8`);
      this.emitTerm(`br label %${doneLbl}`);

      this.label(nilLbl);
      this.emitTerm(`br label %${doneLbl}`);

      this.label(doneLbl);
      const lenReg = this.fresh(`${pfx}_len`);
      const dpReg = this.fresh(`${pfx}_dp`);
      this.emit(`${lenReg} = phi i32 [ ${tlv}, %${tbLbl} ], [ ${slv}, %${strLbl} ], [ 0, %${nilLbl} ]`);
      this.emit(`${dpReg} = phi ptr [ ${tdv}, %${tbLbl} ], [ ${sdv}, %${strLbl} ], [ null, %${nilLbl} ]`);
      return { dpReg, lenReg };
    }

    this.label(elseLbl);
    this.emitTerm(`br label %${doneLbl}`);

    this.label(doneLbl);
    const lenReg = this.fresh(`${pfx}_len`);
    const dpReg = this.fresh(`${pfx}_dp`);
    this.emit(`${lenReg} = phi i32 [ ${tlv}, %${tbLbl} ], [ 0, %${elseLbl} ]`);
    this.emit(`${dpReg} = phi ptr [ ${tdv}, %${tbLbl} ], [ null, %${elseLbl} ]`);
    return { dpReg, lenReg };
  }

  bindLocals(
    paramRegs: Array<{
      name: string;
      reg: string;
      isMutPtr?: boolean;
      typeName?: string;
      abi?: LlvmParamAbi;
      strDpReg?: string;
      strLenReg?: string;
      strOkReg?: string;
      nonNeg?: boolean;
    }>,
    stmts: Stmt[],
  ): void {
    this.localSlots.clear();
    this.constRodataLists.clear();
    this.hoistedStrParams.clear();
    this.hoistedTbufParams.clear();
    this.hoistedLocalTbufs.clear();
    this.currentParamNames.clear();
    for (const p of paramRegs) this.currentParamNames.add(p.name);
    this.hoistedFuelLoops.clear();
    this.numericLocalNames.clear();
    this.localBytesLits.clear();
    this.localNumArrayElem.clear();
    this.localBytesLits.clear();
    this.hoistedLoopTbufs.clear();
    this.hoistedLoopStrs.clear();
    this.localStackArrays.clear();
    this.localCursors.clear();
    this.aliasedLocals.clear();
    this.localStructType.clear();
    this.nonNullStructLocals.clear();
    this.localSoaType.clear();
    for (const v of this.ir.checked.program.vars) {
      if (v.init.kind === "typed_array" && v.init.soa && this.structDecls.has(v.init.elemType)) {
        this.localSoaType.set(v.name, v.init.elemType);
      } else if (v.typeName?.startsWith("soa ")) {
        const sb = v.typeName.slice(4).replace(/\[\]\??$/, "").trim();
        if (this.structDecls.has(sb)) this.localSoaType.set(v.name, sb);
      } else if (v.init.kind === "struct_lit" && this.structDecls.has(v.init.structName)) {
        this.localStructType.set(v.name, v.init.structName);
      } else if (v.typeName) {
        const base = v.typeName.replace(/\?$/, "").trim();
        if (this.structDecls.has(base)) this.localStructType.set(v.name, base);
      }
    }
    this.localStrBuilders.clear();
    this.localListBuilders.clear();
    this.ownedU8MoveLocals.clear();
    this.readOnlyBytesViewLocals.clear();
    this.fullOverwriteU8Locals.clear();
    this.simdSlots.clear();
    this.simdScalarSlots.clear();
    const durableSet = this.inStdFn ? undefined : new Set(this.ir.fields.map((f) => f.name));
    this.ownedU8MoveLocals = this.inUserFn
      ? collectNonEscapingOwnedU8Locals(
          paramRegs.map((p) => p.name),
          stmts,
          durableSet,
        )
      : new Set();
    this.readOnlyBytesViewLocals = collectReadOnlyBytesViewLocals(
      paramRegs.map((p) => p.name),
      stmts,
      durableSet,
    );
    this.simdEnv = collectSimdLocals(paramRegs, stmts, this.fnRetSimd);
    this.fullOverwriteU8Locals = collectFullOverwriteU8Locals(
      paramRegs.map((p) => p.name),
      stmts,
      durableSet,
      this.simdEnv,
    );
    const lane0ScalarU64 = collectLane0ScalarU64Locals(paramRegs, stmts, this.simdEnv, this.fnRetSimd);
    const markExprAliased = (e: Expr, targetName: string) => {
      switch (e.kind) {
        case "ident": if (e.name !== targetName) this.aliasedLocals.add(e.name); break;
        case "ternary": markExprAliased(e.thenExpr, targetName); markExprAliased(e.elseExpr, targetName); break;
        case "binary":
          if (e.op === "??" || e.op === "||" || e.op === "&&") {
            markExprAliased(e.left, targetName); markExprAliased(e.right, targetName);
          }
          break;
        default: break;
      }
    };
    const scanExprAliases = (e: Expr | undefined) => {
      if (!e) return;
      switch (e.kind) {
        case "call": {
          if (e.callee.kind === "ident") {
            const abi = this.userFnAbis.get(e.callee.name);
            if (abi) {
              for (let ai = 0; ai < e.args.length; ai++) {
                if (abi.paramAbis[ai] === "mutptr" && e.args[ai]?.kind === "ident") {
                  this.aliasedLocals.add((e.args[ai] as Extract<Expr, { kind: "ident" }>).name);
                }
              }
            }
          }
          scanExprAliases(e.callee);
          for (const a of e.args) scanExprAliases(a);
          for (const na of e.namedArgs) scanExprAliases(na.value);
          break;
        }
        case "prop": scanExprAliases(e.object); break;
        case "index": scanExprAliases(e.object); scanExprAliases(e.index); break;
        case "binary": scanExprAliases(e.left); scanExprAliases(e.right); break;
        case "unary": case "try": case "try_propagate": case "spread": scanExprAliases(e.expr); break;
        case "ternary": scanExprAliases(e.cond); scanExprAliases(e.thenExpr); scanExprAliases(e.elseExpr); break;
        case "list": for (const it of e.items) scanExprAliases(it); break;
        case "record": case "struct_lit": for (const en of e.entries) scanExprAliases(en.value); break;
        case "struct_with": scanExprAliases(e.base); for (const en of e.entries) scanExprAliases(en.value); break;
        case "string": for (const p of e.parts) if (p.kind === "expr") scanExprAliases(p.expr); break;
        case "match":
          scanExprAliases(e.subject);
          for (const arm of e.arms) { if (arm.guard) scanExprAliases(arm.guard); scanAliases(arm.body); }
          break;
        case "transact": case "try_block": case "with_ctx": case "within": case "cd":
          scanAliases(e.body);
          break;
        default: break;
      }
    };
    const scanAliases = (ss: Stmt[]) => {
      for (const s of ss) {
        if (s.kind === "assign") {
          if (s.op === "=") markExprAliased(s.value, s.name);
          scanExprAliases(s.value);
        } else if (s.kind === "index_assign") {
          let root: Expr = s.target;
          while (root.kind === "prop" || root.kind === "index") root = root.object;
          if (root.kind === "ident") this.aliasedLocals.add(root.name);
          scanExprAliases(s.target);
          scanExprAliases(s.index);
          scanExprAliases(s.value);
        } else if (s.kind === "expr") {
          scanExprAliases(s.expr);
        } else if (s.kind === "return") {
          scanExprAliases(s.value);
        } else if (s.kind === "if") {
          scanExprAliases(s.cond);
          scanAliases(s.thenBranch);
          scanAliases(s.elseBranch);
        } else if (s.kind === "for") {
          scanExprAliases(s.iterable);
          scanAliases(s.body);
        } else if (s.kind === "match_stmt") {
          scanExprAliases(s.subject);
          for (const arm of s.arms) scanAliases(arm.body);
        }
      }
    };
    scanAliases(stmts);
    const paramNames = paramRegs.map((p) => p.name);
    const extraNumParams = new Set<string>();
    const numArrAssigns = new Map<string, Set<string | null>>();
    const cursorAssigns = new Map<string, Set<boolean>>();
    for (const p of paramRegs) {
      if (p.abi === "f64" || p.abi === "i64") extraNumParams.add(p.name);
      const arrElem = llvmNumericArrayElemType(p.typeName);
      if (arrElem) this.localNumArrayElem.set(p.name, arrElem);
      if (p.typeName?.trim() === "Cursor") this.localCursors.add(p.name);
    }
    const scanTypedContainers = (ss: Stmt[]) => {
      for (const s of ss) {
        if (s.kind === "assign") {
          let aset = numArrAssigns.get(s.name);
          if (!aset) { aset = new Set(); numArrAssigns.set(s.name, aset); }
          if (s.value.kind === "typed_array" && !s.value.soa && ["u8", "i8", "u16", "i16", "u32", "i32", "u64", "i64", "f32", "f64"].includes(s.value.elemType)) {
            aset.add(s.value.elemType);
          } else if (s.value.kind === "bytes_lit") {
            aset.add("u8");
          } else if (
            s.value.kind === "call" &&
            ((s.value.callee.kind === "ident" && s.value.callee.name === "bytes") ||
              (s.value.callee.kind === "prop" && s.value.callee.prop === "bytes" && s.value.args.length === 0))
          ) {
            aset.add("u8");
          } else if (s.value.kind === "call" && s.value.callee.kind === "ident") {
            const calleeFn = this.ir.checked.program.fns.find((f) => f.name === s.value.callee.name);
            const retArrElem = llvmNumericArrayElemType(calleeFn?.returnType);
            aset.add(retArrElem ?? llvmNumericArrayElemType(s.typeName));
          } else {
            const ann = llvmNumericArrayElemType(s.typeName);
            aset.add(ann);
          }
          let cset = cursorAssigns.get(s.name);
          if (!cset) { cset = new Set(); cursorAssigns.set(s.name, cset); }
          cset.add(s.value.kind === "call" && s.value.callee.kind === "ident" && s.value.callee.name === "Cursor");
        } else if (s.kind === "if") { scanTypedContainers(s.thenBranch); scanTypedContainers(s.elseBranch); }
        else if (s.kind === "for") { scanTypedContainers(s.body); }
      }
    };
    scanTypedContainers(stmts);
    for (const [name, set] of numArrAssigns) {
      if (!this.localNumArrayElem.has(name) && set.size === 1) {
        const only = Array.from(set)[0];
        if (only) this.localNumArrayElem.set(name, only);
      }
    }
    for (const [name, set] of cursorAssigns) {
      if (set.size === 1 && set.has(true)) this.localCursors.add(name);
    }
    const blParamNames = new Set(paramRegs.map((p) => p.name));
    const bytesLitAssignCount = new Map<string, number>();
    const bytesLitMutated = new Set<string>();
    const assignedNames = new Set<string>();
    const assignCounts = new Map<string, number>();
    const mutRefPassedAll = new Set<string>();
    const preSoaTypes = new Map<string, string>();
    for (const p of paramRegs) {
      if (p.typeName?.startsWith("soa ")) {
        const sb = p.typeName.slice(4).replace(/\[\]\??$/, "").trim();
        if (this.structDecls.has(sb)) preSoaTypes.set(p.name, sb);
      }
    }
    // Single merged recursive pass over all statements and block expressions (including match arms, repeat/while, defer, try/transact, etc., #51).
    walkStmtTree(
      stmts,
      (s) => {
        if (s.kind === "assign") {
          bytesLitAssignCount.set(s.name, (bytesLitAssignCount.get(s.name) ?? 0) + 1);
          assignedNames.add(s.name);
          assignCounts.set(s.name, (assignCounts.get(s.name) ?? 0) + 1);
          if (s.value.kind === "typed_array" && s.value.soa && this.structDecls.has(s.value.elemType)) {
            preSoaTypes.set(s.name, s.value.elemType);
          }
        } else if (s.kind === "index_assign" && s.target.kind === "ident") {
          bytesLitMutated.add(s.target.name);
        } else if (s.kind === "for") {
          assignedNames.add(s.iterVar);
          assignCounts.set(s.iterVar, (assignCounts.get(s.iterVar) ?? 0) + 1);
        }
      },
      (e) => {
        if (e.kind === "call" && e.callee.kind === "ident") {
          const abi = this.userFnAbis.get(e.callee.name);
          if (abi) {
            for (let ai = 0; ai < e.args.length; ai++) {
              if (abi.paramAbis[ai] === "mutptr" && e.args[ai].kind === "ident") {
                mutRefPassedAll.add((e.args[ai] as Extract<Expr, { kind: "ident" }>).name);
              }
            }
          }
        }
      },
      (name) => {
        assignedNames.add(name);
        assignCounts.set(name, (assignCounts.get(name) ?? 0) + 1);
      },
    );
    for (const s of stmts) {
      if (
        s.kind === "assign" &&
        s.value.kind === "bytes_lit" &&
        !blParamNames.has(s.name) &&
        !bytesLitMutated.has(s.name) &&
        bytesLitAssignCount.get(s.name) === 1
      ) {
        const info = this.strings.internBytes(s.value.hex);
        this.localBytesLits.set(s.name, { sym: info.sym, byteLen: info.byteLen });
      }
    }

    const allNumArrays = new Set<string>([
      ...this.localNumArrayElem.keys(),
      ...(this.inUserFn ? [] : Array.from(this.ir.durableNumArrays.keys()).filter((k) => !paramNames.includes(k))),
    ]);
    for (const [soaVar, sName] of preSoaTypes) {
      const decl = this.structDecls.get(sName);
      if (!decl) continue;
      for (const fld of decl.fields) {
        const fBase = fld.typeName.replace(/\?$/, "").trim();
        if (["u8", "i8", "u16", "i16", "u32", "i32", "u64", "i64", "f32", "f64"].includes(fBase)) {
          allNumArrays.add(`${soaVar}.${fld.name}`);
        }
      }
    }
    // Pre-populate nominal struct types so `inferBlockLocalTypes` unboxes `n = a.strCount` and `x = a.arrElemHi[i]`!
    const preStructTypes = new Map<string, string>();
    for (const [k, v] of this.localStructType) preStructTypes.set(k, v);
    for (const p of paramRegs) {
      if (p.typeName && !p.typeName.startsWith("soa ")) {
        const base = p.typeName.replace(/\?$/, "").trim();
        if (this.structDecls.has(base)) preStructTypes.set(p.name, base);
      }
    }
    const inferPreStruct = (e: Expr): string | undefined => {
      if (e.kind === "struct_lit") return this.structDecls.has(e.structName) ? e.structName : undefined;
      if (e.kind === "struct_with") return inferPreStruct(e.base);
      if (e.kind === "ident") return preStructTypes.get(e.name);
      if (e.kind === "call" && e.callee.kind === "ident") return this.fnReturnStruct.get(e.callee.name);
      if (e.kind === "prop") {
        const b = inferPreStruct(e.object);
        if (b) {
          const fld = this.structDecls.get(b)?.fields.find((f) => f.name === e.prop);
          if (fld) {
            const t = fld.typeName.replace(/\?$/, "").trim();
            if (this.structDecls.has(t)) return t;
          }
        }
      }
      return undefined;
    };
    const preStructScan = (ss: Stmt[]) => {
      for (const s of ss) {
        if (s.kind === "assign") {
          const ann = s.typeName ? s.typeName.replace(/\?$/, "").trim() : undefined;
          const st = (ann && this.structDecls.has(ann)) ? ann : inferPreStruct(s.value);
          if (st && !preStructTypes.has(s.name)) preStructTypes.set(s.name, st);
        } else if (s.kind === "if") { preStructScan(s.thenBranch); preStructScan(s.elseBranch); }
        else if (s.kind === "for" || s.kind === "while") { preStructScan(s.body); }
      }
    };
    preStructScan(stmts);
    const resolvePrePropNumeric = (e: Expr): "num" | "num_array" | null => {
      if (e.kind !== "prop") return null;
      const stName = inferPreStruct(e.object);
      if (!stName) return null;
      const fld = this.structDecls.get(stName)?.fields.find((f) => f.name === e.prop);
      if (!fld) return null;
      const tn = fld.typeName.trim();
      if (tn.endsWith("?")) return null;
      if (llvmNumericArrayElemType(tn)) return "num_array";
      if (LLVM_SCALAR_NUM_TYPES.has(tn)) return "num";
      return null;
    };
    const localTypes = inferBlockLocalTypes(this.ir, paramNames, stmts, this.inUserFn, extraNumParams, allNumArrays, this.simdEnv, this.fnRetSimd, this.inStdFn, resolvePrePropNumeric);
    // Cycle 40 / Cycle 70: Scan SIMD & scalar indexed buffer usage & prove non-resizing so TypedBuf/bytes params & locals can be hoisted once.
    const simdBufParamUsed = new Set<string>();
    const tbufWritten = new Set<string>();
    const tbufParamMaybeResized = new Set<string>();
    const TBUF_RESIZE_METHODS = new Set(["push", "pop", "extend", "consume", "clear", "resize", "append", "shift", "splice"]);
    const userFnResizeCache = new Map<string, boolean>();
    const fnMayResizeAnyBuf = (fnName: string, seen = new Set<string>()): boolean => {
      const hit = userFnResizeCache.get(fnName);
      if (hit !== undefined) return hit;
      if (seen.has(fnName)) return false;
      const decl = this.ir.checked.program.fns.find((f) => f.name === fnName);
      if (!decl) return true;
      seen.add(fnName);
      let res = false;
      const checkE = (e: Expr | undefined) => {
        if (!e || res) return;
        switch (e.kind) {
          case "call":
            if (e.callee.kind === "prop") {
              let cur: Expr = e.callee;
              while (cur.kind === "prop") {
                if (TBUF_RESIZE_METHODS.has(cur.prop)) { res = true; return; }
                cur = cur.object;
              }
              checkE(e.callee);
            } else if (e.callee.kind === "ident") {
              if (this.ir.checked.program.fns.some((f) => f.name === e.callee.name)) {
                if (fnMayResizeAnyBuf(e.callee.name, seen)) { res = true; return; }
              }
            } else {
              checkE(e.callee);
            }
            for (const a of e.args) checkE(a);
            for (const na of e.namedArgs) checkE(na.value);
            break;
          case "prop": checkE(e.object); break;
          case "index": checkE(e.object); if (e.index.kind !== "range") checkE(e.index); else { if (e.index.start) checkE(e.index.start); if (e.index.end) checkE(e.index.end); } break;
          case "binary": checkE(e.left); checkE(e.right); break;
          case "unary": checkE(e.expr); break;
          case "ternary": checkE(e.cond); checkE(e.thenExpr); checkE(e.elseExpr); break;
          case "list": for (const el of e.items) checkE(el); break;
          case "record": for (const f of e.entries) checkE(f.value); break;
          case "struct_lit": for (const f of e.entries) checkE(f.value); break;
          case "struct_with": checkE(e.base); for (const f of e.entries) checkE(f.value); break;
          default: break;
        }
      };
      const checkS = (ss: Stmt[]) => {
        for (const s of ss) {
          if (res) return;
          if (s.kind === "assign") checkE(s.value);
          else if (s.kind === "index_assign") { checkE(s.target); checkE(s.index); checkE(s.value); }
          else if (s.kind === "prop_assign") { checkE(s.object); checkE(s.value); }
          else if (s.kind === "expr") checkE(s.expr);
          else if (s.kind === "return" && s.value) checkE(s.value);
          else if (s.kind === "if") { checkE(s.cond); checkS(s.thenBranch); checkS(s.elseBranch); }
          else if (s.kind === "for") { checkE(s.iter); checkS(s.body); }
          else if (s.kind === "while") { checkE(s.cond); checkS(s.body); }
          else if (s.kind === "repeat") { if (s.count) checkE(s.count); if (s.body) checkS(s.body); }
          else if (s.kind === "match_stmt") { checkE(s.subject); for (const arm of s.arms) checkS(arm.body); }
        }
      };
      checkS(decl.body);
      userFnResizeCache.set(fnName, res);
      return res;
    };
    const scanSimdBufE = (e: Expr | undefined) => {
      if (!e) return;
      switch (e.kind) {
        case "call": {
          if (e.callee.kind === "prop") {
            const p = e.callee.prop;
            // Detect SIMD load/store buffer argument (`T.load(buf, i)`, `T.load.pad(buf, i, ...)`, `v.store(buf, i)`, `v.store.part(buf, i, n)`)
            if (
              (p === "load" || p === "store") &&
              e.args.length >= 2 &&
              e.args[0]!.kind === "ident"
            ) {
              simdBufParamUsed.add(e.args[0]!.name);
            } else if (
              (p === "pad" || p === "part") &&
              e.callee.object.kind === "prop" &&
              (e.callee.object.prop === "load" || e.callee.object.prop === "store") &&
              e.args.length >= 2 &&
              e.args[0]!.kind === "ident"
            ) {
              simdBufParamUsed.add(e.args[0]!.name);
            }
            // Detect resizing methods directly on a param (`buf.push(...)`, `buf.push.byte(...)`, etc.)
            let root: Expr = e.callee;
            let sawResize = false;
            while (root.kind === "prop") {
              if (TBUF_RESIZE_METHODS.has(root.prop)) sawResize = true;
              root = root.object;
            }
            if (sawResize && root.kind === "ident") tbufParamMaybeResized.add(root.name);
            scanSimdBufE(e.callee);
          } else if (e.callee.kind === "ident") {
            const mayResize = fnMayResizeAnyBuf(e.callee.name);
            if (mayResize) {
              for (const a of e.args) {
                if (a.kind === "ident") tbufParamMaybeResized.add(a.name);
              }
            }
          } else {
            scanSimdBufE(e.callee);
          }
          for (const a of e.args) scanSimdBufE(a);
          for (const na of e.namedArgs) scanSimdBufE(na.value);
          break;
        }
        case "prop": scanSimdBufE(e.object); break;
        case "index":
          if (e.object.kind === "ident" && e.index.kind !== "range") simdBufParamUsed.add(e.object.name);
          scanSimdBufE(e.object);
          if (e.index.kind !== "range") scanSimdBufE(e.index);
          else { if (e.index.start) scanSimdBufE(e.index.start); if (e.index.end) scanSimdBufE(e.index.end); }
          break;
        case "binary": scanSimdBufE(e.left); scanSimdBufE(e.right); break;
        case "unary": scanSimdBufE(e.expr); break;
        case "ternary": scanSimdBufE(e.cond); scanSimdBufE(e.thenExpr); scanSimdBufE(e.elseExpr); break;
        case "list": for (const el of e.items) scanSimdBufE(el); break;
        case "record": for (const f of e.entries) scanSimdBufE(f.value); break;
        case "struct_lit": for (const f of e.entries) scanSimdBufE(f.value); break;
        case "struct_with": scanSimdBufE(e.base); for (const f of e.entries) scanSimdBufE(f.value); break;
        default: break;
      }
    };
    const scanSimdBufS = (ss: Stmt[]) => {
      for (const s of ss) {
        if (s.kind === "assign") scanSimdBufE(s.value);
        else if (s.kind === "index_assign") {
          if (s.target.kind === "ident") {
            simdBufParamUsed.add(s.target.name);
            tbufWritten.add(s.target.name);
          }
          scanSimdBufE(s.target); scanSimdBufE(s.index); scanSimdBufE(s.value);
        }
        else if (s.kind === "prop_assign") { scanSimdBufE(s.object); scanSimdBufE(s.value); }
        else if (s.kind === "expr") scanSimdBufE(s.expr);
        else if (s.kind === "return" && s.value) scanSimdBufE(s.value);
        else if (s.kind === "if") { scanSimdBufE(s.cond); scanSimdBufS(s.thenBranch); scanSimdBufS(s.elseBranch); }
        else if (s.kind === "for") { scanSimdBufE(s.iterable); scanSimdBufS(s.body); }
        else if (s.kind === "while") { scanSimdBufE(s.cond); scanSimdBufS(s.body); }
        else if (s.kind === "repeat") { if (s.count) scanSimdBufE(s.count); if (s.body) scanSimdBufS(s.body); }
        else if (s.kind === "match_stmt") { scanSimdBufE(s.subject); for (const arm of s.arms) scanSimdBufS(arm.body); }
      }
    };
    scanSimdBufS(stmts);
    for (const p of paramRegs) {
      if (p.isMutPtr || p.abi === "mutptr") {
        this.localSlots.set(p.name, { ptr: p.reg, ty: "val" });
      } else if (p.abi && p.abi.startsWith("simd:")) {
        const st = p.abi.slice(5);
        const sinfo = getSimdTypeInfo(st)!;
        const align = sinfo.kind === "vector" ? sinfo.totalBytes : 8;
        const slot = this.allocaSlot(sinfo.llvmVec, `ps_${sanitizeSym(p.name)}_`, align);
        this.emit(`store ${sinfo.llvmVec} ${p.reg}, ptr ${slot}, align ${align}`);
        this.simdSlots.set(p.name, { ptr: slot, simdType: st });
      } else if (p.abi === "f64") {
        const slot = this.allocaSlot("double", `pf_${sanitizeSym(p.name)}_`);
        this.emit(`store double ${p.reg}, ptr ${slot}, align 8`);
        this.localSlots.set(p.name, { ptr: slot, ty: "f64" });
        this.numericLocalNames.add(p.name);
      } else if (p.abi === "i64") {
        const slot = this.allocaSlot("i64", `pi_${sanitizeSym(p.name)}_`);
        this.emit(`store i64 ${p.reg}, ptr ${slot}, align 8`);
        this.localSlots.set(p.name, { ptr: slot, ty: "i64" });
        this.numericLocalNames.add(p.name);
      } else if (p.abi === "i1") {
        const slot = this.allocaSlot("i1", `pb_${sanitizeSym(p.name)}_`);
        this.emit(`store i1 ${p.reg}, ptr ${slot}, align 1`);
        this.localSlots.set(p.name, { ptr: slot, ty: "i1" });
      } else if (p.abi === "str" && p.strDpReg && p.strLenReg && p.strOkReg) {
        const slot = this.allocaSlot("i64", `p_${sanitizeSym(p.name)}_`);
        this.emit(`store i64 ${p.reg}, ptr ${slot}, align 8`);
        this.localSlots.set(p.name, { ptr: slot, ty: "val" });
        this.hoistedStrParams.set(p.name, {
          valReg: p.reg,
          dpReg: p.strDpReg,
          lenReg: p.strLenReg,
          isStrReg: isOptBetEnabled("coerce_hoisted_str_entry", true) ? "true" : p.strOkReg,
        });
      } else {
        const slot = this.allocaSlot("i64", `p_${sanitizeSym(p.name)}_`);
        this.emit(`store i64 ${p.reg}, ptr ${slot}, align 8`);
        this.localSlots.set(p.name, { ptr: slot, ty: "val" });
        if (
          isOptBetEnabled("hoist_str_param_ptr_len", true) &&
          p.typeName?.trim() === "str" &&
          !assignedNames.has(p.name) &&
          !mutRefPassedAll.has(p.name)
        ) {
          const h = this.emitHoistStrValue(p.reg, `hs_${sanitizeSym(p.name)}`);
          this.hoistedStrParams.set(p.name, {
            valReg: p.reg,
            dpReg: h.dpReg,
            lenReg: h.lenReg,
            isStrReg: h.isStrReg,
          });
        } else {
          const arrElem = llvmNumericArrayElemType(p.typeName);
          if (
            arrElem &&
            !assignedNames.has(p.name) &&
            !mutRefPassedAll.has(p.name) &&
            simdBufParamUsed.has(p.name) &&
            !tbufParamMaybeResized.has(p.name)
          ) {
            const ht = this.emitHoistTbufValue(p.reg, `ht_${sanitizeSym(p.name)}`, arrElem === "u8" && !tbufWritten.has(p.name));
            this.hoistedTbufParams.set(p.name, ht);
          }
        }
      }
      if (p.typeName) {
        if (p.typeName.startsWith("soa ")) {
          const sb = p.typeName.slice(4).replace(/\[\]\??$/, "").trim();
          if (this.structDecls.has(sb)) {
            this.localSoaType.set(p.name, sb);
            this.localStructType.set(p.name, sb);
          }
        } else {
          const trimmed = p.typeName.trim();
          const base = trimmed.replace(/\?$/, "").trim();
          if (this.structDecls.has(base)) {
            this.localStructType.set(p.name, base);
            if (!trimmed.endsWith("?")) this.nonNullStructLocals.add(p.name);
          }
        }
      }
    }
    // Track locals provably assigned a single nominal struct or `soa Struct[]` type
    const structAssigns = new Map<string, Set<string | null>>();
    const soaAssigns = new Map<string, Set<string | null>>();
    walkStmtTree(stmts, (s) => {
      if (s.kind === "assign") {
        let set = structAssigns.get(s.name);
        if (!set) { set = new Set(); structAssigns.set(s.name, set); }
        const ann = s.typeName ? s.typeName.replace(/\?$/, "").trim() : undefined;
        if (s.value.kind === "typed_array" && s.value.soa && this.structDecls.has(s.value.elemType)) {
          let sset = soaAssigns.get(s.name);
          if (!sset) { sset = new Set(); soaAssigns.set(s.name, sset); }
          sset.add(s.value.elemType);
          set.add(s.value.elemType);
        } else {
          const soaIn = this.resolveSoaExprType(s.value);
          if (soaIn) {
            let sset = soaAssigns.get(s.name);
            if (!sset) { sset = new Set(); soaAssigns.set(s.name, sset); }
            sset.add(soaIn);
            set.add(soaIn);
          } else {
            const st = (ann && this.structDecls.has(ann)) ? ann : this.inferStructType(s.value) ?? null;
            set.add(st);
          }
        }
      }
    });
    for (const [name, set] of soaAssigns) {
      if (set.size === 1) {
        const only = Array.from(set)[0];
        if (only) this.localSoaType.set(name, only);
      }
    }
    for (const [name, set] of structAssigns) {
      if (!this.localStructType.has(name) && set.size === 1) {
        const only = Array.from(set)[0];
        if (only) this.localStructType.set(name, only);
      }
    }
    // Rank 10: Track locals explicitly typed `u32` (pure i32 SSA register, zero double round-trips!)
    this.unsignedVars = collectUnsignedVarNames(this.ir.checked, paramRegs, stmts);
    const u32TypedNames = new Set<string>();
    const paramNameSet = new Set<string>(paramNames);
    const forLoopVarNames = new Set<string>();
    const floatAnnotatedNames = new Set<string>();
    const u32Assigns = new Map<string, { hasBitwise: boolean; allSafe: boolean }>();
    const isBitwiseExpr = (e: Expr): boolean => {
      if (e.kind === "call" && e.callee.kind === "prop") {
        const p = e.callee.prop;
        if (e.callee.object.kind === "ident" && e.callee.object.name === "math" &&
          ["bxor", "band", "bor", "bshl", "bshr", "imul", "uadd", "rotl"].includes(p)) return true;
        if (e.callee.object.kind === "prop" && ((e.callee.object.prop === "and" && p === "not") || (e.callee.object.prop === "shr" && p === "u") || (e.callee.object.prop === "wrap" && (p === "add" || p === "sub" || p === "mul")))) return true;
        if (p === "rotl" || p === "rotr") return true;
        if (p === "shr") return isUnsignedBitwiseExpr(e.callee.object, this.unsignedVars);
        if (p === "xor") return this.isNumeric(e.callee.object) || (e.args.length === 1 && this.isNumeric(e.args[0]!));
        if (["and", "or", "not", "band", "bor", "bxor", "bnot", "shl", "rotl", "rotr", "popcnt", "clz", "ctz", "bswap"].includes(p)) return true;
      }
      return false;
    };
    const isSafeU32Init = (e: Expr): boolean => {
      if (e.kind === "int") return Number.isInteger(e.value) && e.value >= 0 && e.value <= 0xffffffff;
      if (isBitwiseExpr(e)) return true;
      if (e.kind === "ident" && paramNameSet.has(e.name)) return true;
      if (e.kind === "index" && e.index.kind !== "range") {
        if (e.object.kind === "ident") {
          const el = this.localNumArrayElem.get(e.object.name);
          if (el === "u32" || el === "u16" || el === "u8") return true;
        } else if (e.object.kind === "prop") {
          const el = this.resolveStructNumArrayField(e.object);
          if (el === "u32" || el === "u16" || el === "u8") return true;
        }
      }
      if (e.kind === "call" && e.callee.kind === "prop" && e.callee.prop === "charCode") return true;
      return false;
    };
    walkStmtTree(stmts, (s) => {
      if (s.kind === "assign") {
        const tn = s.typeName?.replace(/\?$/, "").trim();
        if (tn === "float" || tn === "f64" || tn === "f32") floatAnnotatedNames.add(s.name);
        if (tn === "u32") u32TypedNames.add(s.name);
        if (isOptBetEnabled("auto_infer_u32_locals", true) && !paramNameSet.has(s.name) && !floatAnnotatedNames.has(s.name)) {
          const cur = u32Assigns.get(s.name) ?? { hasBitwise: false, allSafe: true };
          if (s.op !== "=") cur.allSafe = false;
          else {
            if (isBitwiseExpr(s.value)) cur.hasBitwise = true;
            if (!isSafeU32Init(s.value)) cur.allSafe = false;
          }
          u32Assigns.set(s.name, cur);
        }
      } else if (s.kind === "for") {
        forLoopVarNames.add(s.iterVar);
      }
    });
    if (isOptBetEnabled("auto_infer_u32_locals", true)) {
      for (const [name, info] of u32Assigns) {
        if (info.hasBitwise && info.allSafe && !forLoopVarNames.has(name) && !floatAnnotatedNames.has(name)) {
          u32TypedNames.add(name);
        }
      }
    }

    // Round 3 Bet (`hoist_str_param_ptr_len`): Also hoist single-assignment top-level string-literal locals (e.g. `hex = "0123456789ABCDEF"`).
    if (isOptBetEnabled("hoist_str_param_ptr_len", true)) {
      for (const s of stmts) {
        if (
          s.kind === "assign" &&
          s.op === "=" &&
          !paramNameSet.has(s.name) &&
          !mutRefPassedAll.has(s.name) &&
          assignCounts.get(s.name) === 1 &&
          s.value.kind === "string" &&
          s.value.parts.length === 1 &&
          s.value.parts[0].kind === "text"
        ) {
          const litStr = s.value.parts[0].value;
          const { sym, byteLen } = this.strings.intern(litStr);
          const sv = this.emitStrLit(litStr);
          this.hoistedStrParams.set(s.name, {
            valReg: sv,
            dpReg: sym,
            lenReg: String(byteLen),
            isStrReg: "true",
          });
        }
      }
    }

    // Round 4 Bet (`const_list_rodata`): Hoist immutable constant literal lists (`[1000, 900, ...]`, `["M", "CM", ...]`) to `.rodata`.
    if (isOptBetEnabled("const_list_rodata", true)) {
      const candidates = new Map<string, { kind: "i64" | "str"; nums?: number[]; strs?: string[] }>();
      for (const s of stmts) {
        if (
          s.kind === "assign" &&
          s.op === "=" &&
          !paramNameSet.has(s.name) &&
          !mutRefPassedAll.has(s.name) &&
          assignCounts.get(s.name) === 1 &&
          s.value.kind === "list" &&
          s.value.items.length >= 1
        ) {
          const items = s.value.items;
          const nums: number[] = [];
          let allInt = true;
          for (const it of items) {
            if (it.kind === "int" && Number.isInteger(it.value) && Math.abs(it.value) <= 9007199254740991) {
              nums.push(it.value);
            } else if (it.kind === "unary" && it.op === "-" && it.expr.kind === "int" && Number.isInteger(it.expr.value)) {
              nums.push(-it.expr.value);
            } else {
              allInt = false;
              break;
            }
          }
          if (allInt) {
            candidates.set(s.name, { kind: "i64", nums });
            continue;
          }
          const strs: string[] = [];
          let allStr = true;
          for (const it of items) {
            if (it.kind === "string" && it.parts.length === 0) {
              strs.push("");
            } else if (it.kind === "string" && it.parts.length === 1 && it.parts[0].kind === "text") {
              strs.push(it.parts[0].value);
            } else {
              allStr = false;
              break;
            }
          }
          if (allStr) {
            candidates.set(s.name, { kind: "str", strs });
          }
        }
      }
      if (candidates.size > 0) {
        const disqualified = new Set<string>();
        const checkExprUse = (e: Expr) => {
          switch (e.kind) {
            case "ident":
              if (candidates.has(e.name)) disqualified.add(e.name);
              break;
            case "index":
              if (e.object.kind === "ident" && candidates.has(e.object.name) && e.index.kind !== "range") {
                checkExprUse(e.index);
              } else {
                checkExprUse(e.object);
                if (e.index.kind === "range") {
                  checkExprUse(e.index.start);
                  checkExprUse(e.index.end);
                } else {
                  checkExprUse(e.index);
                }
              }
              break;
            case "prop":
              if (e.object.kind === "ident" && candidates.has(e.object.name) && e.prop === "len") {
                return;
              }
              checkExprUse(e.object);
              break;
            case "binary":
              checkExprUse(e.left); checkExprUse(e.right); break;
            case "unary":
            case "spread":
            case "try":
            case "try_propagate":
              checkExprUse(e.expr); break;
            case "ternary":
              checkExprUse(e.cond); checkExprUse(e.thenExpr); checkExprUse(e.elseExpr); break;
            case "call":
              checkExprUse(e.callee);
              for (const a of e.args) checkExprUse(a);
              for (const na of e.namedArgs) checkExprUse(na.value);
              break;
            case "list":
              for (const it of e.items) checkExprUse(it); break;
            case "record":
              for (const en of e.entries) checkExprUse(en.value); break;
            case "struct_lit":
              for (const en of e.entries) checkExprUse(en.value); break;
            case "struct_with":
              checkExprUse(e.base);
              for (const en of e.entries) checkExprUse(en.value); break;
            case "string":
              for (const p of e.parts) if (p.kind === "expr") checkExprUse(p.expr); break;
            case "range":
              checkExprUse(e.start); checkExprUse(e.end); break;
            case "quantifier":
              checkExprUse(e.domain); checkExprUse(e.body); break;
            case "pipe":
              checkExprUse(e.left);
              if (e.stage.kind === "verb") {
                for (const a of e.stage.args) checkExprUse(a);
                for (const na of e.stage.namedArgs) checkExprUse(na.value);
              } else if (e.stage.kind === "lambda") {
                checkExprUse(e.stage.body);
              }
              break;
            case "match":
              checkExprUse(e.subject);
              for (const arm of e.arms) {
                if (arm.guard) checkExprUse(arm.guard);
                checkStmtsUse(arm.body);
              }
              break;
            case "lambda":
              checkExprUse(e.body); break;
            default:
              break;
          }
        };
        const checkStmtsUse = (list: Stmt[]) => {
          for (const st of list) {
            if (st.kind === "assign") {
              if (st.op === "=" && candidates.has(st.name) && st.value.kind === "list") continue;
              if (candidates.has(st.name)) disqualified.add(st.name);
              checkExprUse(st.value);
            } else if (st.kind === "index_assign") {
              if (st.target.kind === "ident" && candidates.has(st.target.name)) disqualified.add(st.target.name);
              checkExprUse(st.target); checkExprUse(st.index); checkExprUse(st.value);
            } else if (st.kind === "expr") {
              checkExprUse(st.expr);
            } else if (st.kind === "return") {
              if (st.value) checkExprUse(st.value);
            } else if (st.kind === "if") {
              checkExprUse(st.cond); checkStmtsUse(st.thenBranch); checkStmtsUse(st.elseBranch);
            } else if (st.kind === "for") {
              if (st.iterable.kind === "ident" && candidates.has(st.iterable.name)) disqualified.add(st.iterable.name);
              checkExprUse(st.iterable); checkStmtsUse(st.body);
            } else if (st.kind === "var") {
              checkExprUse(st.decl.init);
            } else if (st.kind === "repeat") {
              if (st.until) checkExprUse(st.until);
              if (st.max) checkExprUse(st.max);
              if (st.args) for (const a of st.args) checkExprUse(a);
              if (st.body) checkStmtsUse(st.body);
              if (st.fallbackBlock) checkStmtsUse(st.fallbackBlock);
            } else if (st.kind === "defer" || st.kind === "gpu_batch") {
              checkStmtsUse(st.body);
            } else if (st.kind === "simulate") {
              if (st.seed) checkExprUse(st.seed);
              checkStmtsUse(st.body);
            } else if (st.kind === "with_scope") {
              checkExprUse(st.target);
              checkStmtsUse(st.body);
            } else if (st.kind === "transition") {
              for (const a of st.target.args) checkExprUse(a);
            }
          }
        };
        checkStmtsUse(stmts);
        for (const [name, info] of candidates) {
          if (disqualified.has(name)) continue;
          if (info.kind === "i64" && info.nums) {
            const sym = this.strings.internConstI64List(info.nums);
            this.constRodataLists.set(name, { sym, len: info.nums.length, kind: "i64" });
          } else if (info.kind === "str" && info.strs) {
            const sym = this.strings.internConstStrList(info.strs);
            this.constRodataLists.set(name, { sym, len: info.strs.length, kind: "str" });
          }
        }
      }
    }

    // Round 2 Bet: Automatically infer pure signed integer (`i64`) locals for counters/indices/scanners!
    const i64TypedNames = new Set<string>();
    if (isOptBetEnabled("auto_infer_i64_locals", true)) {
      const i64CandidateNames = new Set<string>();
      for (const [name, ty] of localTypes) {
        if (ty === "f64" && !u32TypedNames.has(name) && !paramNameSet.has(name) && !this.localSlots.has(name) && !floatAnnotatedNames.has(name)) {
          i64CandidateNames.add(name);
        }
      }
      for (const n of mutRefPassedAll) i64CandidateNames.delete(n);

      const i64ParamNames = new Set<string>();
      for (const p of paramRegs) {
        if (p.abi === "i64") i64ParamNames.add(p.name);
      }

      const shadowForDur = new Set<string>([...paramNameSet, ...localTypes.keys()]);
      const isIntExprWith = (e: Expr, knownInts: Set<string>): boolean => {
        if (e.kind === "int") return Number.isInteger(e.value) && Math.abs(e.value) <= 9007199254740991;
        if (e.kind === "ident") return knownInts.has(e.name) || i64ParamNames.has(e.name) || u32TypedNames.has(e.name);
        if (e.kind === "unary" && e.op === "-") return isIntExprWith(e.expr, knownInts);
        if (e.kind === "prop" && e.prop === "len" && !(e.object.kind === "ident" && this.localSoaType.has(e.object.name))) return true;
        if (e.kind === "prop" && this.resolveStructScalarField(e) === "int") return true;
        if (isOptBetEnabled("i64_byte_and_int_tbuf", true)) {
          if (this.getIntIndexElemType(e, shadowForDur) !== null) return true;
          if (this.isMethodBitwiseI32Call(e)) return true;
          if (this.matchIntTruncDivConstWith(e, (l) => isIntExprWith(l, knownInts)) !== null) return true;
          if (this.matchIntModConstWith(e, (l) => isIntExprWith(l, knownInts)) !== null) return true;
        }
        if (isSimdScalarI64Expr(e, this.simdEnv, this.fnRetSimd)) return true;
        if (e.kind === "call" && e.callee.kind === "ident" && this.userFnAbis.get(e.callee.name)?.retAbi === "i64") return true;
        if (e.kind === "call" && e.callee.kind === "prop") {
          const p = e.callee.prop;
          if (p === "charCode" && e.args.length <= 1) return true;
          if ((p === "indexOf" || p === "find") && (e.args.length === 1 || e.args.length === 2) && this.isNonCapMethodCall(e)) return true;
          if (p === "count" && e.args.length === 0 && this.isNonCapMethodCall(e)) return true;
          if (e.callee.object.kind === "prop" && e.callee.object.prop === "first" && (p === "one" || p === "zero") && e.args.length === 0) return true;
          if (isOptBetEnabled("i64_byte_and_int_tbuf", true) && (this.isStrByteCall(e) || this.isCursorByteCall(e) !== null)) return true;
          if (e.callee.object.kind === "ident" && e.callee.object.name === "math" &&
            ["bxor", "band", "bor", "bshl", "bshr", "imul", "uadd", "rotl"].includes(p)) return true;
          if (e.callee.object.kind === "ident" && e.callee.object.name === "f64" &&
            (p === "toBits" || p === "bitsLo" || p === "bitsHi" || p === "truncSat" || p === "truncSat32") && e.args.length === 1) return true;
        }
        if (e.kind === "binary" && (e.op === "+" || e.op === "-" || e.op === "*")) {
          return isIntExprWith(e.left, knownInts) && isIntExprWith(e.right, knownInts);
        }
        if (e.kind === "ternary") {
          return isIntExprWith(e.thenExpr, knownInts) && isIntExprWith(e.elseExpr, knownInts);
        }
        return false;
      };
      // Fixpoint elimination: start assuming all candidate locals are i64, remove any with non-int assignment (exhaustive via walkStmtTree)
      const curInts = new Set<string>(i64CandidateNames);
      let changed = true;
      for (let iter = 0; iter < 6 && changed; iter++) {
        changed = false;
        walkStmtTree(stmts, (s) => {
          if (s.kind === "assign" && curInts.has(s.name)) {
            if ((s.op !== "=" && s.op !== "+=" && s.op !== "-=") || !isIntExprWith(s.value, curInts)) {
              curInts.delete(s.name);
              changed = true;
            }
          } else if (s.kind === "for") {
            if (s.iterable.kind !== "range" && curInts.has(s.iterVar)) {
              curInts.delete(s.iterVar);
              changed = true;
            }
          }
        });
      }
      for (const n of curInts) i64TypedNames.add(n);
    }

    // Cycle 34 Bet (`nonneg_i64_unsigned_cmp`): Fixed-point proof of monotonically non-negative `i64` locals & params!
    if (isOptBetEnabled("nonneg_i64_unsigned_cmp", true)) {
      const nonNegParams = new Set<string>();
      for (const p of paramRegs) {
        if (p.abi === "i64" && p.nonNeg) nonNegParams.add(p.name);
      }
      const shadowForDurNN = new Set<string>([...paramNameSet, ...localTypes.keys()]);
      const isNonNegWith = (e: Expr, known: Set<string>): boolean => {
        if (e.kind === "int") return Number.isInteger(e.value) && e.value >= 0 && e.value <= 9007199254740991;
        if (e.kind === "ident") return known.has(e.name) || nonNegParams.has(e.name) || u32TypedNames.has(e.name);
        if (e.kind === "prop" && e.prop === "len" && !(e.object.kind === "ident" && this.localSoaType.has(e.object.name))) return true;
        if (isOptBetEnabled("i64_byte_and_int_tbuf", true)) {
          const idxElem = this.getIntIndexElemType(e, shadowForDurNN);
          if (idxElem && LlvmFnBuilder.UINT_TBUF_ELEMS.has(idxElem)) return true;
          if (this.isMethodBitwiseI32Call(e) && !this.isSignedBitwiseI32Call(e)) return true;
          if (this.matchIntTruncDivConstWith(e, (l) => isNonNegWith(l, known)) !== null) return true;
          if (this.matchIntModConstWith(e, (l) => isNonNegWith(l, known)) !== null) return true;
        }
        if (e.kind === "call" && e.callee.kind === "prop") {
          const p = e.callee.prop;
          if (e.callee.object.kind === "ident" && e.callee.object.name === "math" &&
            ["bxor", "band", "bor", "bshl", "bshr", "imul", "uadd", "rotl"].includes(p) && e.args.length === 2) return true;
          if (
            isOptBetEnabled("str_len_nonneg_range", true) &&
            e.callee.object.kind === "ident" &&
            e.callee.object.name === "math" &&
            p === "floor" &&
            e.args.length === 1 &&
            e.args[0].kind === "binary" &&
            e.args[0].op === "/" &&
            e.args[0].right.kind === "int" &&
            e.args[0].right.value >= 2
          ) {
            return isNonNegWith(e.args[0].left, known);
          }
        }
        if (e.kind === "call" && e.callee.kind === "ident" && e.callee.name === "int" && e.args.length === 1) {
          return isNonNegWith(e.args[0], known);
        }
        if (e.kind === "binary" && (e.op === "+" || e.op === "*")) {
          return isNonNegWith(e.left, known) && isNonNegWith(e.right, known);
        }
        if (e.kind === "ternary") {
          return isNonNegWith(e.thenExpr, known) && isNonNegWith(e.elseExpr, known);
        }
        return false;
      };
      const curNN = new Set<string>(i64TypedNames);
      for (const n of mutRefPassedAll) curNN.delete(n);
      let changedNN = true;
      for (let iter = 0; iter < 6 && changedNN; iter++) {
        changedNN = false;
        walkStmtTree(stmts, (s) => {
          if (s.kind === "assign" && curNN.has(s.name)) {
            if ((s.op !== "=" && s.op !== "+=") || !isNonNegWith(s.value, curNN)) {
              curNN.delete(s.name);
              changedNN = true;
            }
          } else if (s.kind === "for" && curNN.has(s.iterVar)) {
            if (s.iterable.kind !== "range" || !isNonNegWith(s.iterable.start, curNN)) {
              curNN.delete(s.iterVar);
              changedNN = true;
            }
          }
        });
      }
      for (const n of curNN) this.localNonNegI64.add(n);
      for (const n of nonNegParams) this.localNonNegI64.add(n);
    }

    // Round 5 Bet (`auto_infer_i1_locals`): Automatically infer pure boolean (`i1`) locals (`closed`, `inTok`, `hasMargin`, `rooted`)!
    const i1TypedNames = new Set<string>();
    if (isOptBetEnabled("auto_infer_i1_locals", true)) {
      const i1ParamNames = new Set<string>();
      for (const p of paramRegs) if (p.abi === "i1") i1ParamNames.add(p.name);
      const i1Candidates = new Set<string>();
      for (const [name, ty] of localTypes) {
        if (
          ty === "val" &&
          !paramNameSet.has(name) &&
          !this.localSlots.has(name) &&
          !mutRefPassedAll.has(name) &&
          !this.hoistedStrParams.has(name) &&
          !this.constRodataLists.has(name)
        ) {
          i1Candidates.add(name);
        }
      }
      const isBoolExprWith = (e: Expr, knownBools: Set<string>): boolean => {
        if (e.kind === "bool") return true;
        if (e.kind === "ident") return knownBools.has(e.name) || i1ParamNames.has(e.name);
        if (e.kind === "unary" && e.op === "!") return true;
        if (e.kind === "binary" && ["==", "!=", "<", "<=", ">", ">="].includes(e.op)) return true;
        if (e.kind === "binary" && (e.op === "&&" || e.op === "||")) {
          return isBoolExprWith(e.left, knownBools) && isBoolExprWith(e.right, knownBools);
        }
        if (e.kind === "call") {
          if (e.callee.kind === "ident" && this.userFnAbis.get(e.callee.name)?.retAbi === "i1") return true;
          if (e.callee.kind === "prop" && ["starts", "ends", "has", "eof", "eat", "isInt"].includes(e.callee.prop)) return true;
        }
        if (e.kind === "ternary") return isBoolExprWith(e.thenExpr, knownBools) && isBoolExprWith(e.elseExpr, knownBools);
        return false;
      };
      const curBools = new Set<string>(i1Candidates);
      const hasAnyAssign = new Set<string>();
      let changedB = true;
      for (let iter = 0; iter < 5 && changedB; iter++) {
        changedB = false;
        walkStmtTree(stmts, (s) => {
          if (s.kind === "assign" && curBools.has(s.name)) {
            hasAnyAssign.add(s.name);
            if (s.op !== "=" || !isBoolExprWith(s.value, curBools)) {
              curBools.delete(s.name);
              changedB = true;
            }
          } else if (s.kind === "var" && curBools.has(s.decl.name)) {
            curBools.delete(s.decl.name);
            changedB = true;
          } else if (s.kind === "for" && curBools.has(s.iterVar)) {
            curBools.delete(s.iterVar);
            changedB = true;
          }
        });
      }
      for (const n of curBools) {
        if (hasAnyAssign.has(n)) i1TypedNames.add(n);
      }
    }

    // Rank 12: Detect non-escaping small fixed-size local typed arrays (stack `alloca [N x T]`!)
    const stackArrCandidates = new Map<string, { len: number; elemType: string }>();
    const stackArrCount = new Map<string, number>();
    const stackArrEscaped = new Set<string>(paramNames);
    const markEscapeExpr = (e: Expr, allowSafeIdent?: string) => {
      switch (e.kind) {
        case "ident":
          if (e.name !== allowSafeIdent) stackArrEscaped.add(e.name);
          break;
        case "index":
          if (e.index.kind === "range") {
            markEscapeExpr(e.object);
            markEscapeExpr(e.index.start);
            markEscapeExpr(e.index.end);
          } else {
            // Safe read: `arr[idx]`
            if (e.object.kind !== "ident") markEscapeExpr(e.object);
            markEscapeExpr(e.index);
          }
          break;
        case "prop":
          if (e.prop === "len" && e.object.kind === "ident") {
            // Safe read: `arr.len`
          } else {
            markEscapeExpr(e.object);
          }
          break;
        case "binary": markEscapeExpr(e.left); markEscapeExpr(e.right); break;
        case "unary": case "try": case "try_propagate": case "spread": markEscapeExpr(e.expr); break;
        case "ternary": markEscapeExpr(e.cond); markEscapeExpr(e.thenExpr); markEscapeExpr(e.elseExpr); break;
        case "call": {
          // Cycle 42 + #34: SIMD `.load`/`.load.pad`/`.store`/`.store.part` and `len(arr)` never escape their buffer arg (enables zero-alloc stack arrays!).
          let skipBufArg0 = false;
          if (e.namedArgs.length === 0 && e.callee.kind === "ident" && e.callee.name === "len" && e.args.length === 1 && e.args[0]!.kind === "ident") {
            skipBufArg0 = true;
          } else if (e.namedArgs.length === 0 && e.callee.kind === "prop" && e.args.length >= 2 && e.args[0]!.kind === "ident") {
            const p = e.callee.prop;
            const obj = e.callee.object;
            if (p === "load" && obj.kind === "ident" && ALL_SIMD_TYPES.has(obj.name)) {
              skipBufArg0 = true;
            } else if (p === "pad" && obj.kind === "prop" && obj.prop === "load" && obj.object.kind === "ident" && ALL_SIMD_TYPES.has(obj.object.name)) {
              skipBufArg0 = true;
            } else if (p === "store" && inferSimdExprType(obj, this.simdEnv, this.fnRetSimd)) {
              skipBufArg0 = true;
            } else if (p === "part" && obj.kind === "prop" && obj.prop === "store" && inferSimdExprType(obj.object, this.simdEnv, this.fnRetSimd)) {
              skipBufArg0 = true;
            }
          }
          markEscapeExpr(e.callee);
          for (let ai = 0; ai < e.args.length; ai++) {
            if (skipBufArg0 && ai === 0) continue;
            markEscapeExpr(e.args[ai]!);
          }
          for (const na of e.namedArgs) markEscapeExpr(na.value);
          break;
        }
        case "list": for (const it of e.items) markEscapeExpr(it); break;
        case "record": for (const en of e.entries) markEscapeExpr(en.value); break;
        case "struct_lit": for (const f of e.entries) markEscapeExpr(f.value); break;
        case "struct_with": markEscapeExpr(e.base); for (const f of e.entries) markEscapeExpr(f.value); break;
        case "typed_array":
          if (e.sizeExpr) markEscapeExpr(e.sizeExpr);
          if (e.fillExpr) markEscapeExpr(e.fillExpr);
          if (e.capExpr) markEscapeExpr(e.capExpr);
          break;
        case "range": markEscapeExpr(e.start); markEscapeExpr(e.end); break;
        case "quantifier": markEscapeExpr(e.domain); markEscapeExpr(e.body); break;
        case "string": case "shell": for (const p of e.parts) if (p.kind === "expr") markEscapeExpr(p.expr); break;
        case "pipe": markEscapeExpr(e.left); if (e.stage.kind === "lambda") markEscapeExpr(e.stage.body); else if (e.stage.kind === "verb") for (const a of e.stage.args) markEscapeExpr(a); break;
        case "match": markEscapeExpr(e.subject); for (const a of e.arms) { if (a.guard) markEscapeExpr(a.guard); scanStackEscape(a.body); } break;
        case "lambda": markEscapeExpr(e.body); break;
        case "transact": case "try_block": case "with_ctx": case "within": case "cd": scanStackEscape(e.body); break;
        default: break;
      }
    };
    const scanStackEscape = (ss: Stmt[]) => {
      for (const s of ss) {
        if (s.kind === "assign") {
          stackArrCount.set(s.name, (stackArrCount.get(s.name) ?? 0) + 1);
          const stackElemBytes: Record<string, number> = {
            u8: 1, i8: 1, u16: 2, i16: 2, u32: 4, i32: 4, u64: 8, i64: 8, f32: 4, f64: 8,
          };
          const elemBytes = s.value.kind === "typed_array" ? (stackElemBytes[s.value.elemType] ?? 0) : 0;
          if (
            s.op === "=" &&
            !this.lookupDurable(s.name) &&
            s.value.kind === "typed_array" &&
            !s.value.soa &&
            !s.value.capExpr &&
            s.value.sizeExpr?.kind === "int" &&
            Number.isInteger(s.value.sizeExpr.value) &&
            s.value.sizeExpr.value >= 1 &&
            elemBytes > 0 &&
            s.value.sizeExpr.value * elemBytes <= 4096
          ) {
            stackArrCandidates.set(s.name, { len: s.value.sizeExpr.value, elemType: s.value.elemType });
            if (s.value.fillExpr) markEscapeExpr(s.value.fillExpr);
          } else {
            stackArrEscaped.add(s.name);
            markEscapeExpr(s.value);
          }
        } else if (s.kind === "index_assign") {
          if ((s.op !== "=" && s.op !== "+=" && s.op !== "-=") || s.target.kind !== "ident") markEscapeExpr(s.target);
          markEscapeExpr(s.index);
          markEscapeExpr(s.value);
        } else if (s.kind === "if") { markEscapeExpr(s.cond); scanStackEscape(s.thenBranch); scanStackEscape(s.elseBranch); }
        else if (s.kind === "for") { markEscapeExpr(s.iterable); scanStackEscape(s.body); }
        else if (s.kind === "while") { markEscapeExpr(s.cond); scanStackEscape(s.body); }
        else if (s.kind === "repeat") { if (s.count) markEscapeExpr(s.count); if (s.body) scanStackEscape(s.body); if (s.fallbackBlock) scanStackEscape(s.fallbackBlock); }
        else if (s.kind === "match_stmt") { markEscapeExpr(s.subject); for (const arm of s.arms) scanStackEscape(arm.body); }
        else if (s.kind === "return") { if (s.value) markEscapeExpr(s.value); }
        else if (s.kind === "expr") { markEscapeExpr(s.expr); }
        else if (s.kind === "emit") { for (const a of s.args) markEscapeExpr(a); }
        else if (s.kind === "transition") { for (const a of s.target.args) markEscapeExpr(a); }
        else if (s.kind === "defer") { scanStackEscape(s.body); }
      }
    };
    scanStackEscape(stmts);
    const stackIrMap: Record<string, { irTy: string; align: number }> = {
      u8: { irTy: "i8", align: 1 }, i8: { irTy: "i8", align: 1 },
      u16: { irTy: "i16", align: 2 }, i16: { irTy: "i16", align: 2 },
      u32: { irTy: "i32", align: 4 }, i32: { irTy: "i32", align: 4 },
      u64: { irTy: "i64", align: 8 }, i64: { irTy: "i64", align: 8 },
      f32: { irTy: "float", align: 4 }, f64: { irTy: "double", align: 8 },
    };
    for (const [name, info] of stackArrCandidates) {
      if (stackArrEscaped.has(name) || (stackArrCount.get(name) ?? 0) !== 1) continue;
      const spec = stackIrMap[info.elemType]!;
      const totalBytes = info.len * spec.align;
      const stackAlign = totalBytes >= 64 ? 64 : totalBytes >= 32 ? 32 : 16;
      const ptr = this.fresh(`sarr_${sanitizeSym(name)}_`);
      this.allocas.push(`  ${ptr} = alloca [${info.len} x ${spec.irTy}], align ${stackAlign}`);
      this.localStackArrays.set(name, { ptr, len: info.len, elemType: info.elemType, irTy: spec.irTy, align: spec.align });
    }

    // Cycle 63: Hoist (dp, len) into non-escaping SSA allocas for single-assign non-resizing local typed buffers used in SIMD ops!
    const hltAssignCounts = new Map<string, number>();
    const hltCands = new Set<string>();
    const scanHlt = (ss: Stmt[]) => {
      for (const s of ss) {
        if (s.kind === "assign") {
          hltAssignCounts.set(s.name, (hltAssignCounts.get(s.name) ?? 0) + 1);
          if (
            s.op === "=" &&
            !this.currentParamNames.has(s.name) &&
            !this.lookupDurable(s.name) &&
            !mutRefPassedAll.has(s.name) &&
            !this.localStackArrays.has(s.name) &&
            !tbufParamMaybeResized.has(s.name) &&
            simdBufParamUsed.has(s.name)
          ) {
            const isGuaranteedTbuf =
              (s.value.kind === "typed_array" && !s.value.soa && !!llvmNumericArrayElemType(`${s.value.elemType}[]`)) ||
              (s.value.kind === "call" &&
                s.value.callee.kind === "ident" &&
                s.value.callee.name === "bytes" &&
                s.value.args.length === 1 &&
                s.value.namedArgs.length === 0);
            if (isGuaranteedTbuf) hltCands.add(s.name);
          }
        } else if (s.kind === "if") {
          scanHlt(s.thenBranch);
          scanHlt(s.elseBranch);
        } else if (s.kind === "for" || s.kind === "while") {
          if (s.kind === "for") hltAssignCounts.set(s.iterVar, (hltAssignCounts.get(s.iterVar) ?? 0) + 1);
          scanHlt(s.body);
        } else if (s.kind === "repeat") {
          if (s.body) scanHlt(s.body);
          if (s.fallbackBlock) scanHlt(s.fallbackBlock);
        } else if (s.kind === "match_stmt") {
          for (const arm of s.arms) scanHlt(arm.body);
        }
      }
    };
    scanHlt(stmts);
    for (const name of hltCands) {
      if (hltAssignCounts.get(name) !== 1) continue;
      const dpSlot = this.allocaSlot("ptr", `hlt_dp_${sanitizeSym(name)}_`);
      const lenSlot = this.allocaSlot("i32", `hlt_len_${sanitizeSym(name)}_`);
      this.emit(`store ptr null, ptr ${dpSlot}, align 8`);
      this.emit(`store i32 0, ptr ${lenSlot}, align 4`);
      this.hoistedLocalTbufs.set(name, { dpSlot, lenSlot });
    }

    for (const [name, simdType] of this.simdEnv) {
      if (this.simdSlots.has(name) || this.simdScalarSlots.has(name)) continue;
      if (lane0ScalarU64.has(name)) {
        const slot = this.allocaSlot("i64", `sv0_${sanitizeSym(name)}_`, 8);
        this.emit(`store i64 0, ptr ${slot}, align 8`);
        this.simdScalarSlots.set(name, { ptr: slot, simdType });
        continue;
      }
      const sinfo = getSimdTypeInfo(simdType)!;
      const align = sinfo.kind === "vector" ? sinfo.totalBytes : 8;
      const slot = this.allocaSlot(sinfo.llvmVec, `sv_${sanitizeSym(name)}_`, align);
      this.emit(`store ${sinfo.llvmVec} zeroinitializer, ptr ${slot}, align ${align}`);
      this.simdSlots.set(name, { ptr: slot, simdType });
    }

    for (const [name, ty] of localTypes) {
      if (this.localSlots.has(name) || this.localStackArrays.has(name) || this.simdSlots.has(name) || this.simdScalarSlots.has(name)) continue;
      if (ty === "f64" && u32TypedNames.has(name)) {
        const slot = this.allocaSlot("i32", `u_${sanitizeSym(name)}_`);
        this.emit(`store i32 0, ptr ${slot}, align 4`);
        this.localSlots.set(name, { ptr: slot, ty: "u32" });
        this.numericLocalNames.add(name);
      } else if (ty === "f64" && i64TypedNames.has(name)) {
        const slot = this.allocaSlot("i64", `i_${sanitizeSym(name)}_`);
        this.emit(`store i64 0, ptr ${slot}, align 8`);
        this.localSlots.set(name, { ptr: slot, ty: "i64" });
        this.numericLocalNames.add(name);
      } else if (ty === "f64") {
        const slot = this.allocaSlot("double", `f_${sanitizeSym(name)}_`);
        this.emit(`store double 0.0, ptr ${slot}, align 8`);
        this.localSlots.set(name, { ptr: slot, ty: "f64" });
        this.numericLocalNames.add(name);
      } else if (i1TypedNames.has(name)) {
        const slot = this.allocaSlot("i1", `b_${sanitizeSym(name)}_`);
        this.emit(`store i1 false, ptr ${slot}, align 1`);
        this.localSlots.set(name, { ptr: slot, ty: "i1" });
      } else {
        const stName = this.localStructType.get(name);
        const sLayout = stName ? this.scalarStructs.get(stName) : undefined;
        if (sLayout && !this.aliasedLocals.has(name) && !this.localSoaType.has(name)) {
          const slot = this.allocaSlot(sLayout.llTypeName, `sv_${sanitizeSym(name)}_`);
          this.emit(`store ${sLayout.llTypeName} zeroinitializer, ptr ${slot}, align 8`);
          this.localSlots.set(name, { ptr: slot, ty: "sval", structName: stName });
        } else {
          const slot = this.allocaSlot("i64", `v_${sanitizeSym(name)}_`);
          this.emit(`store i64 ${VERIN_NULL}, ptr ${slot}, align 8`);
          this.localSlots.set(name, { ptr: slot, ty: "val" });
        }
      }
    }

    // Cycle 16 Bet (`unboxed_str_builder`): keep non-escaping loop string accumulators in 3 registers (ptr, len, cap)!
    if (isOptBetEnabled("unboxed_str_builder", true)) {
      const paramSet = new Set(paramNames);
      const cand = new Set<string>();
      for (const [name, loc] of this.localSlots) {
        if (
          loc.ty === "val" &&
          !paramSet.has(name) &&
          !this.aliasedLocals.has(name) &&
          !this.localStructType.has(name) &&
          !this.localSoaType.has(name) &&
          !this.localNumArrayElem.has(name) &&
          !this.localStackArrays.has(name) &&
          !this.constRodataLists.has(name) &&
          !this.localCursors.has(name)
        ) {
          cand.add(name);
        }
      }
      if (cand.size > 0) {
        const hasEmptyInit = new Set<string>();
        const hasLoopAppend = new Set<string>();
        const disq = new Set<string>();
        const isEmptyStr = (e: Expr): boolean =>
          e.kind === "string" &&
          (e.parts.length === 0 || (e.parts.length === 1 && e.parts[0].kind === "text" && e.parts[0].value === ""));
        const scanExprDisq = (e: Expr | undefined, allowReadName?: string) => {
          if (!e) return;
          switch (e.kind) {
            case "ident":
              if (cand.has(e.name) && e.name !== allowReadName) disq.add(e.name);
              break;
            case "prop":
              if (e.prop === "len" && e.object.kind === "ident" && cand.has(e.object.name)) return;
              scanExprDisq(e.object);
              break;
            case "binary":
              if (e.op === "+") {
                if (!(e.left.kind === "ident" && cand.has(e.left.name))) scanExprDisq(e.left);
                if (!(e.right.kind === "ident" && cand.has(e.right.name))) scanExprDisq(e.right);
                return;
              }
              scanExprDisq(e.left);
              scanExprDisq(e.right);
              break;
            case "unary":
              scanExprDisq(e.expr);
              break;
            case "ternary":
              scanExprDisq(e.cond);
              scanExprDisq(e.thenExpr);
              scanExprDisq(e.elseExpr);
              break;
            case "call":
              scanExprDisq(e.callee);
              for (const a of e.args) scanExprDisq(a);
              for (const na of e.namedArgs) scanExprDisq(na.value);
              break;
            case "index":
              scanExprDisq(e.object);
              if (e.index.kind === "range") {
                scanExprDisq(e.index.start);
                scanExprDisq(e.index.end);
              } else {
                scanExprDisq(e.index);
              }
              break;
            case "list":
              for (const el of e.items) scanExprDisq(el.kind === "spread" ? el.expr : el);
              break;
            case "record":
              for (const en of e.entries) scanExprDisq(en.spread ? en.value : en.value);
              break;
            case "pipe":
              scanExprDisq(e.left);
              if (e.stage.kind === "verb") {
                for (const a of e.stage.args) scanExprDisq(a);
                for (const na of e.stage.namedArgs) scanExprDisq(na.value);
              } else if (e.stage.kind === "lambda") {
                scanExprDisq(e.stage.body);
              }
              break;
            case "lambda":
              scanExprDisq(e.body);
              break;
            case "match":
              scanExprDisq(e.subject);
              for (const arm of e.arms) {
                if (arm.guard) scanExprDisq(arm.guard);
                scanExprDisq(arm.body);
              }
              break;
            case "if_expr":
              scanExprDisq(e.cond);
              scanExprDisq(e.thenExpr);
              scanExprDisq(e.elseExpr);
              break;
            case "try":
              scanExprDisq(e.expr);
              break;
            case "try_propagate":
              scanExprDisq(e.expr);
              break;
            case "struct_lit":
              for (const en of e.entries) scanExprDisq(en.value);
              break;
            case "struct_with":
              scanExprDisq(e.base);
              for (const en of e.entries) scanExprDisq(en.value);
              break;
            case "spread":
              scanExprDisq(e.expr);
              break;
            case "typed_array":
              if (e.sizeExpr) scanExprDisq(e.sizeExpr);
              if (e.fillExpr) scanExprDisq(e.fillExpr);
              if (e.capExpr) scanExprDisq(e.capExpr);
              break;
            case "string":
              for (const p of e.parts) if (p.kind === "expr") scanExprDisq(p.expr);
              break;
            default:
              break;
          }
        };
        const scanStmts = (ss: Stmt[], inLoop: boolean) => {
          for (const st of ss) {
            if (st.kind === "assign") {
              if (cand.has(st.name)) {
                if (st.op !== "=") {
                  disq.add(st.name);
                  scanExprDisq(st.value);
                } else if (isEmptyStr(st.value)) {
                  hasEmptyInit.add(st.name);
                } else if (st.value.kind === "binary" && st.value.op === "+") {
                  let node: Expr = st.value;
                  const rhsParts: Expr[] = [];
                  while (node.kind === "binary" && node.op === "+") {
                    rhsParts.push(node.right);
                    node = node.left;
                  }
                  if (node.kind === "ident" && node.name === st.name && rhsParts.length > 0) {
                    if (inLoop) hasLoopAppend.add(st.name);
                    for (const p of rhsParts) {
                      if (p.kind === "ident" && cand.has(p.name) && p.name !== st.name) continue;
                      scanExprDisq(p);
                    }
                  } else {
                    disq.add(st.name);
                    scanExprDisq(st.value);
                  }
                } else {
                  disq.add(st.name);
                  scanExprDisq(st.value);
                }
              } else {
                scanExprDisq(st.value);
              }
            } else if (st.kind === "return") {
              if (st.value) {
                if (st.value.kind === "ident" && cand.has(st.value.name)) {
                  // return builder -> allowed!
                } else {
                  scanExprDisq(st.value);
                }
              }
            } else if (st.kind === "if") {
              scanExprDisq(st.cond);
              scanStmts(st.thenBranch, inLoop);
              scanStmts(st.elseBranch, inLoop);
            } else if (st.kind === "for") {
              scanExprDisq(st.iterable);
              scanStmts(st.body, true);
            } else if (st.kind === "match_stmt") {
              scanExprDisq(st.subject);
              for (const arm of st.arms) scanStmts(arm.body, inLoop);
            } else if (st.kind === "index_assign") {
              scanExprDisq(st.target);
              scanExprDisq(st.index);
              scanExprDisq(st.value);
            } else if (st.kind === "expr") {
              scanExprDisq(st.expr);
            } else if (st.kind === "var") {
              scanExprDisq(st.decl.init);
            } else if (st.kind === "transition") {
              for (const a of st.target.args) scanExprDisq(a);
            }
          }
        };
        scanStmts(stmts, false);
        for (const name of hasLoopAppend) {
          if (disq.has(name) || !hasEmptyInit.has(name)) continue;
          const sym = sanitizeSym(name);
          const ptrSlot = this.allocaSlot("ptr", `sbp_${sym}_`);
          const lenSlot = this.allocaSlot("i32", `sbl_${sym}_`);
          const capSlot = this.allocaSlot("i32", `sbc_${sym}_`);
          const ascSlot = this.allocaSlot("i8", `sba_${sym}_`);
          this.emit(`store ptr null, ptr ${ptrSlot}, align 8`);
          this.emit(`store i32 0, ptr ${lenSlot}, align 4`);
          this.emit(`store i32 0, ptr ${capSlot}, align 4`);
          this.emit(`store i8 1, ptr ${ascSlot}, align 1`);
          this.localStrBuilders.set(name, { ptrSlot, lenSlot, capSlot, ascSlot });
        }
      }
    }

    // Cycle 21 Bet (`unboxed_list_builder`): keep loop list accumulators/stacks in 3 registers (ptr, len, cap)
    // with an inline 16-slot stack buffer when non-escaping (zero arena allocs for small stacks!).
    if (isOptBetEnabled("unboxed_list_builder", true)) {
      const paramSet = new Set(paramNames);
      const cand = new Set<string>();
      for (const [name, loc] of this.localSlots) {
        if (
          loc.ty === "val" &&
          !paramSet.has(name) &&
          !this.aliasedLocals.has(name) &&
          !this.localStructType.has(name) &&
          !this.localSoaType.has(name) &&
          !this.localNumArrayElem.has(name) &&
          !this.localStackArrays.has(name) &&
          !this.constRodataLists.has(name) &&
          !this.localCursors.has(name) &&
          !this.localStrBuilders.has(name)
        ) {
          cand.add(name);
        }
      }
      if (cand.size > 0) {
        const hasEmptyInit = new Set<string>();
        const hasLoopAppend = new Set<string>();
        const escapes = new Set<string>();
        const disq = new Set<string>();
        const isPopSelf = (name: string, e: Expr): boolean =>
          e.kind === "call" &&
          this.isNonCapMethodCall(e) &&
          e.callee.prop === "slice" &&
          e.callee.object.kind === "ident" &&
          e.callee.object.name === name &&
          e.args.length === 2 &&
          e.args[0].kind === "int" &&
          e.args[0].value === 0 &&
          e.args[1].kind === "binary" &&
          e.args[1].op === "-" &&
          e.args[1].left.kind === "prop" &&
          e.args[1].left.prop === "len" &&
          e.args[1].left.object.kind === "ident" &&
          e.args[1].left.object.name === name &&
          e.args[1].right.kind === "int" &&
          e.args[1].right.value === 1;
        const isAppendSelf = (name: string, e: Expr): boolean =>
          e.kind === "list" &&
          e.items.length >= 2 &&
          e.items[0].kind === "spread" &&
          e.items[0].expr.kind === "ident" &&
          e.items[0].expr.name === name &&
          e.items.slice(1).every((it) => it.kind !== "spread");
        const scanListExpr = (e: Expr | undefined) => {
          if (!e) return;
          switch (e.kind) {
            case "ident":
              if (cand.has(e.name)) disq.add(e.name);
              break;
            case "prop":
              if (e.prop === "len" && e.object.kind === "ident" && cand.has(e.object.name)) return;
              scanListExpr(e.object);
              break;
            case "index":
              if (e.index.kind !== "range" && e.object.kind === "ident" && cand.has(e.object.name)) {
                scanListExpr(e.index);
                return;
              }
              scanListExpr(e.object);
              if (e.index.kind === "range") {
                scanListExpr(e.index.start);
                scanListExpr(e.index.end);
              } else {
                scanListExpr(e.index);
              }
              break;
            case "binary":
              scanListExpr(e.left);
              scanListExpr(e.right);
              break;
            case "unary":
              scanListExpr(e.expr);
              break;
            case "ternary":
              scanListExpr(e.cond);
              scanListExpr(e.thenExpr);
              scanListExpr(e.elseExpr);
              break;
            case "call":
              scanListExpr(e.callee);
              for (const a of e.args) scanListExpr(a);
              for (const na of e.namedArgs) scanListExpr(na.value);
              break;
            case "list":
              for (const el of e.items) scanListExpr(el.kind === "spread" ? el.expr : el);
              break;
            case "record":
              for (const en of e.entries) scanListExpr(en.value);
              break;
            case "pipe":
              scanListExpr(e.left);
              if (e.stage.kind === "verb") {
                for (const a of e.stage.args) scanListExpr(a);
                for (const na of e.stage.namedArgs) scanListExpr(na.value);
              } else if (e.stage.kind === "lambda") {
                scanListExpr(e.stage.body);
              }
              break;
            case "lambda":
              scanListExpr(e.body);
              break;
            case "match":
              scanListExpr(e.subject);
              for (const arm of e.arms) {
                if (arm.guard) scanListExpr(arm.guard);
                scanListExpr(arm.body);
              }
              break;
            case "if_expr":
              scanListExpr(e.cond);
              scanListExpr(e.thenExpr);
              scanListExpr(e.elseExpr);
              break;
            case "try":
            case "try_propagate":
              scanListExpr(e.expr);
              break;
            case "struct_lit":
              for (const en of e.entries) scanListExpr(en.value);
              break;
            case "struct_with":
              scanListExpr(e.base);
              for (const en of e.entries) scanListExpr(en.value);
              break;
            case "spread":
              scanListExpr(e.expr);
              break;
            case "typed_array":
              if (e.sizeExpr) scanListExpr(e.sizeExpr);
              if (e.fillExpr) scanListExpr(e.fillExpr);
              if (e.capExpr) scanListExpr(e.capExpr);
              break;
            case "string":
              for (const p of e.parts) if (p.kind === "expr") scanListExpr(p.expr);
              break;
            default:
              break;
          }
        };
        const scanListStmts = (ss: Stmt[], inLoop: boolean) => {
          for (const st of ss) {
            if (st.kind === "assign") {
              if (cand.has(st.name)) {
                if (st.op !== "=") {
                  disq.add(st.name);
                  scanListExpr(st.value);
                } else if (st.value.kind === "list" && st.value.items.length === 0) {
                  hasEmptyInit.add(st.name);
                } else if (isAppendSelf(st.name, st.value)) {
                  if (inLoop) hasLoopAppend.add(st.name);
                  for (const it of (st.value as Extract<Expr, { kind: "list" }>).items.slice(1)) {
                    scanListExpr(it.kind === "spread" ? it.expr : it);
                  }
                } else if (isPopSelf(st.name, st.value)) {
                  if (inLoop) hasLoopAppend.add(st.name);
                } else {
                  disq.add(st.name);
                  scanListExpr(st.value);
                }
              } else {
                scanListExpr(st.value);
              }
            } else if (st.kind === "index_assign") {
              if (st.op === "=" && st.target.kind === "ident" && cand.has(st.target.name)) {
                scanListExpr(st.index);
                scanListExpr(st.value);
              } else {
                scanListExpr(st.target);
                scanListExpr(st.index);
                scanListExpr(st.value);
              }
            } else if (st.kind === "return") {
              if (st.value && st.value.kind === "ident" && cand.has(st.value.name)) {
                escapes.add(st.value.name);
              } else {
                scanListExpr(st.value);
              }
            } else if (st.kind === "if") {
              scanListExpr(st.cond);
              scanListStmts(st.thenBranch, inLoop);
              scanListStmts(st.elseBranch, inLoop);
            } else if (st.kind === "for") {
              scanListExpr(st.iterable);
              scanListStmts(st.body, true);
            } else if (st.kind === "match_stmt") {
              scanListExpr(st.subject);
              for (const arm of st.arms) scanListStmts(arm.body, inLoop);
            } else if (st.kind === "expr") {
              scanListExpr(st.expr);
            } else if (st.kind === "var") {
              scanListExpr(st.decl.init);
            } else if (st.kind === "transition") {
              for (const a of st.target.args) scanListExpr(a);
            }
          }
        };
        scanListStmts(stmts, false);
        for (const name of hasLoopAppend) {
          if (disq.has(name) || !hasEmptyInit.has(name)) continue;
          const sym = sanitizeSym(name);
          const esc = escapes.has(name);
          const ptrSlot = this.allocaSlot("ptr", `lbp_${sym}_`);
          const lenSlot = this.allocaSlot("i32", `lbl_${sym}_`);
          const capSlot = this.allocaSlot("i32", `lbc_${sym}_`);
          if (!esc) {
            const inlineBuf = this.fresh(`lbi_${sym}_`);
            this.allocas.push(`  ${inlineBuf} = alloca [16 x i64], align 8`);
            this.emit(`store ptr ${inlineBuf}, ptr ${ptrSlot}, align 8`);
            this.emit(`store i32 0, ptr ${lenSlot}, align 4`);
            this.emit(`store i32 16, ptr ${capSlot}, align 4`);
          } else {
            this.emit(`store ptr null, ptr ${ptrSlot}, align 8`);
            this.emit(`store i32 0, ptr ${lenSlot}, align 4`);
            this.emit(`store i32 0, ptr ${capSlot}, align 4`);
          }
          this.localListBuilders.set(name, { ptrSlot, lenSlot, capSlot, escapes: esc });
        }
      }
    }
  }

  clearLocals(): void {
    this.localSlots.clear();
    this.constRodataLists.clear();
    this.hoistedStrParams.clear();
    this.hoistedTbufParams.clear();
    this.hoistedLocalTbufs.clear();
    this.currentParamNames.clear();
    this.hoistedFuelLoops.clear();
    this.numericLocalNames.clear();
    this.localBytesLits.clear();
    this.aliasedLocals.clear();
    this.localStructType.clear();
    this.nonNullStructLocals.clear();
    this.localSoaType.clear();
    for (const v of this.ir.checked.program.vars) {
      if (v.init.kind === "typed_array" && v.init.soa && this.structDecls.has(v.init.elemType)) {
        this.localSoaType.set(v.name, v.init.elemType);
      } else if (v.typeName?.startsWith("soa ")) {
        const sb = v.typeName.slice(4).replace(/\[\]\??$/, "").trim();
        if (this.structDecls.has(sb)) this.localSoaType.set(v.name, sb);
      } else if (v.init.kind === "struct_lit" && this.structDecls.has(v.init.structName)) {
        this.localStructType.set(v.name, v.init.structName);
      } else if (v.typeName) {
        const base = v.typeName.replace(/\?$/, "").trim();
        if (this.structDecls.has(base)) this.localStructType.set(v.name, base);
      }
    }
    this.localStrBuilders.clear();
    this.localListBuilders.clear();
    this.ownedU8MoveLocals.clear();
    this.readOnlyBytesViewLocals.clear();
    this.fullOverwriteU8Locals.clear();
    this.simdSlots.clear();
    this.simdScalarSlots.clear();
    this.simdEnv.clear();
  }

  private u32PipeSubjects: string[] = [];
  private f64PipeSubjects: string[] = [];
  private branchlessPureExpr = false;

  private isKnownU32Expr(e: Expr): boolean {
    if (e.kind === "int") return Number.isInteger(e.value) && e.value >= 0 && e.value <= 0xffffffff;
    if (e.kind === "ident") {
      const loc = this.localSlots.get(e.name);
      return loc?.ty === "u32";
    }
    if (e.kind === "call") {
      if (e.callee.kind === "ident" && (e.callee.name === "u32" || e.callee.name === "u8" || e.callee.name === "u16")) return true;
      if (e.callee.kind === "prop") {
        const p = e.callee.prop;
        if (e.callee.object.kind === "prop" && ((e.callee.object.prop === "and" && p === "not") || (e.callee.object.prop === "shr" && p === "u") || (e.callee.object.prop === "wrap" && (p === "add" || p === "sub" || p === "mul")))) return true;
        if (p === "rotl" || p === "rotr") return true;
        if (p === "shr") return isUnsignedBitwiseExpr(e.callee.object, this.unsignedVars);
        if (p === "xor") return this.isNumeric(e.callee.object) || (e.args.length === 1 && this.isNumeric(e.args[0]!));
        if (["and", "or", "not", "band", "bor", "bxor", "bnot", "shl", "rotl", "rotr", "popcnt", "clz", "ctz", "bswap"].includes(p)) return true;
        if (e.callee.object.kind === "prop" && (e.callee.object.prop === "wrap" || e.callee.object.prop === "clamp") && ["add", "sub", "mul"].includes(p)) return true;
        if (e.callee.object.kind === "ident" && e.callee.object.name === "math" && ["bxor", "band", "bor", "bshl", "bshr", "imul", "uadd", "rotl"].includes(p)) return true;
      }
    }
    if (e.kind === "pipe" && e.stage.kind === "verb") {
      if (e.stage.name === "shr") return isUnsignedBitwiseExpr(e.left, this.unsignedVars);
      return ["and", "or", "xor", "not", "and.not", "shr.u", "band", "bor", "bxor", "bnot", "shl", "rotl", "rotr", "popcnt", "clz", "ctz", "bswap", "wrap.add", "wrap.sub", "wrap.mul", "clamp.add", "clamp.sub"].includes(e.stage.name);
    }
    return false;
  }

  /** Rank 10: Keep bitwise/wrapping/u32 expressions in pure LLVM `i32` SSA registers (zero double round-trips!). */
  private emitExprAsU32(e: Expr): string {
    const simdI32 = this.simdEmitter.tryEmitScalarI32(e);
    if (simdI32 !== null) return simdI32;
    if (e.kind === "int") {
      return String((Math.trunc(e.value) >>> 0) | 0);
    }
    if (e.kind === "subject" && this.u32PipeSubjects.length > 0) {
      return this.u32PipeSubjects[this.u32PipeSubjects.length - 1];
    }
    if (e.kind === "ident") {
      const loc = this.localSlots.get(e.name);
      if (loc && loc.ty === "u32") {
        const r = this.fresh("u32");
        this.emit(`${r} = load i32, ptr ${loc.ptr}, align 4`);
        return r;
      }
      if (loc && loc.ty === "i64") {
        const v64 = this.fresh("i64u");
        const r = this.fresh("i32u");
        this.emit(`${v64} = load i64, ptr ${loc.ptr}, align 8`);
        this.emit(`${r} = trunc i64 ${v64} to i32`);
        return r;
      }
    }
    if (e.kind === "call") {
      if (e.callee.kind === "ident" && (e.callee.name === "u32" || e.callee.name === "i32") && e.args.length === 1) {
        return this.emitExprAsU32(e.args[0]);
      }
      if (
        this.isNonCapMethodCall(e) &&
        (e.callee.prop === "charCode" || (e.callee.prop === "byte" && !(e.callee.object.kind === "prop" && ["push", "peek", "next"].includes(e.callee.object.prop)))) &&
        e.args.length <= 1
      ) {
        if (isOptBetEnabled("zext_len_and_i64_str_bounds", true) && e.args.length === 1 && this.isKnownI64Expr(e.args[0])) {
          return this.emitStrByteFromI64(e.callee.object, this.emitI64Expr(e.args[0]));
        }
        const pos = e.args.length === 1 ? this.emitI32Expr(e.args[0]) : "0";
        return this.emitStrByteI32(e.callee.object, pos);
      }
      const curB = this.isCursorByteCall(e);
      if (curB !== null && e.callee.object.kind === "prop") {
        const recv = this.emitExpr(e.callee.object.object);
        return this.emitInlineCursorByteI32(recv, curB === "next");
      }
      if (
        this.isNonCapMethodCall(e) &&
        e.args.length === 1 &&
        ["u16be", "u16le", "u24be", "u24le", "u32be", "u32le"].includes(e.callee.prop) &&
        !(e.callee.object.kind === "prop" && (e.callee.object.prop === "push" || e.callee.object.prop === "write"))
      ) {
        const targetObj = e.callee.object.kind === "prop" && e.callee.object.prop === "as" ? e.callee.object.object : e.callee.object;
        const off = this.emitI32Expr(e.args[0]);
        const blit =
          targetObj.kind === "bytes_lit"
            ? this.strings.internBytes(targetObj.hex)
            : targetObj.kind === "ident"
              ? this.localBytesLits.get(targetObj.name)
              : undefined;
        if (blit && (e.callee.prop === "u32le" || e.callee.prop === "u32be" || e.callee.prop === "u16le" || e.callee.prop === "u16be")) {
          return this.emitInlineRodataBytesReadI32(blit.sym, blit.byteLen, e.callee.prop, off);
        }
        const obj = this.emitExpr(targetObj);
        return this.emitInlineBytesReadU32I32(obj, e.callee.prop, off);
      }
      const bw = this.tryEmitBitwiseCallI32(e);
      if (bw !== null) return bw;
    }
    if (e.kind === "pipe") {
      const bw = this.tryEmitPipeBitwiseI32(e.left, e.stage);
      if (bw !== null) return bw;
    }
    if (isOptBetEnabled("i64_byte_and_int_tbuf", true) && this.isKnownI64Expr(e)) {
      const v64 = this.emitI64Expr(e);
      const r = this.fresh("i32u");
      this.emit(`${r} = trunc i64 ${v64} to i32`);
      return r;
    }
    const da = this.emitNumExpr(e);
    const a64 = this.fresh("a64");
    const a32 = this.fresh("a32");
    this.emit(`${a64} = fptosi double ${da} to i64`);
    this.emit(`${a32} = trunc i64 ${a64} to i32`);
    return a32;
  }

  private emitBitwiseOpI32(op: string, emitA: () => string, emitB?: () => string): string | null {
    const isBin = ["and", "or", "xor", "and.not", "shr.u", "shr.s", "band", "bor", "bxor", "shl", "bshl", "shr", "bshr", "rotl", "rotr", "imul", "uadd",
      "wrap.add", "wrap.sub", "wrap.mul", "clamp.add", "clamp.sub"].includes(op);
    if (isBin && emitB) {
      const a = emitA();
      const b = emitB();
      const r = this.fresh("bw");
      if (op === "and" || op === "band") this.emit(`${r} = and i32 ${a}, ${b}`);
      else if (op === "or" || op === "bor") this.emit(`${r} = or i32 ${a}, ${b}`);
      else if (op === "xor" || op === "bxor") this.emit(`${r} = xor i32 ${a}, ${b}`);
      else if (op === "and.not") {
        const nb = this.fresh("nb");
        this.emit(`${nb} = xor i32 ${b}, -1`);
        this.emit(`${r} = and i32 ${a}, ${nb}`);
      } else if (op === "shl" || op === "bshl") {
        const sh = this.fresh("sh");
        this.emit(`${sh} = and i32 ${b}, 31`);
        this.emit(`${r} = shl i32 ${a}, ${sh}`);
      } else if (op === "shr" || op === "bshr" || op === "shr.u") {
        const sh = this.fresh("sh");
        this.emit(`${sh} = and i32 ${b}, 31`);
        this.emit(`${r} = lshr i32 ${a}, ${sh}`);
      } else if (op === "shr.s") {
        const sh = this.fresh("sh");
        this.emit(`${sh} = and i32 ${b}, 31`);
        this.emit(`${r} = ashr i32 ${a}, ${sh}`);
      } else if (op === "rotl") {
        this.emit(`${r} = call i32 @llvm.fshl.i32(i32 ${a}, i32 ${a}, i32 ${b})`);
      } else if (op === "rotr") {
        this.emit(`${r} = call i32 @llvm.fshr.i32(i32 ${a}, i32 ${a}, i32 ${b})`);
      } else if (op === "imul" || op === "wrap.mul") {
        this.emit(`${r} = mul i32 ${a}, ${b}`);
      } else if (op === "uadd" || op === "wrap.add") {
        this.emit(`${r} = add i32 ${a}, ${b}`);
      } else if (op === "wrap.sub") {
        this.emit(`${r} = sub i32 ${a}, ${b}`);
      } else if (op === "clamp.add") {
        this.emit(`${r} = call i32 @llvm.uadd.sat.i32(i32 ${a}, i32 ${b})`);
      } else if (op === "clamp.sub") {
        this.emit(`${r} = call i32 @llvm.usub.sat.i32(i32 ${a}, i32 ${b})`);
      }
      return r;
    }
    if (["not", "bnot", "popcnt", "clz", "ctz", "bswap"].includes(op)) {
      const a = emitA();
      const r = this.fresh("bw");
      if (op === "not" || op === "bnot") this.emit(`${r} = xor i32 ${a}, -1`);
      else if (op === "popcnt") this.emit(`${r} = call i32 @llvm.ctpop.i32(i32 ${a})`);
      else if (op === "clz") this.emit(`${r} = call i32 @llvm.ctlz.i32(i32 ${a}, i1 false)`);
      else if (op === "ctz") this.emit(`${r} = call i32 @llvm.cttz.i32(i32 ${a}, i1 false)`);
      else this.emit(`${r} = call i32 @llvm.bswap.i32(i32 ${a})`);
      return r;
    }
    return null;
  }

  private tryEmitBitwiseCallTypedI32(expr: Extract<Expr, { kind: "call" }>): { reg: string; signed: boolean } | null {
    if (expr.namedArgs.length > 0) return null;
    const curSubjUnsigned = this.u32PipeSubjectUnsigned.length > 0
      ? this.u32PipeSubjectUnsigned[this.u32PipeSubjectUnsigned.length - 1]
      : false;
    const resolveShrOp = (recv: Expr, op: string): { op: string; signed: boolean } => {
      if (op !== "shr") return { op, signed: false };
      return isUnsignedBitwiseExpr(recv, this.unsignedVars, curSubjUnsigned)
        ? { op: "shr.u", signed: false }
        : { op: "shr.s", signed: true };
    };
    if (expr.callee.kind === "subject_prop") {
      const subj: Expr = { kind: "subject", span: expr.span };
      if (expr.args.length === 0) {
        const reg = this.emitBitwiseOpI32(expr.callee.prop, () => this.emitExprAsU32(subj));
        return reg !== null ? { reg, signed: false } : null;
      }
      if (expr.args.length === 1) {
        const { op, signed } = resolveShrOp(subj, expr.callee.prop);
        const reg = this.emitBitwiseOpI32(op, () => this.emitExprAsU32(subj), () => this.emitExprAsU32(expr.args[0]));
        return reg !== null ? { reg, signed } : null;
      }
    }
    if (
      expr.callee.kind === "prop" &&
      expr.callee.object.kind === "subject_prop" &&
      (
        expr.callee.object.prop === "wrap" ||
        expr.callee.object.prop === "clamp" ||
        (expr.callee.object.prop === "and" && expr.callee.prop === "not") ||
        (expr.callee.object.prop === "shr" && expr.callee.prop === "u")
      ) &&
      expr.args.length === 1
    ) {
      const subj: Expr = { kind: "subject", span: expr.span };
      const reg = this.emitBitwiseOpI32(`${expr.callee.object.prop}.${expr.callee.prop}`, () => this.emitExprAsU32(subj), () => this.emitExprAsU32(expr.args[0]));
      return reg !== null ? { reg, signed: false } : null;
    }
    if (
      expr.callee.kind === "prop" &&
      expr.callee.object.kind === "prop" &&
      (
        expr.callee.object.prop === "wrap" ||
        expr.callee.object.prop === "clamp" ||
        (expr.callee.object.prop === "and" && expr.callee.prop === "not") ||
        (expr.callee.object.prop === "shr" && expr.callee.prop === "u")
      ) &&
      expr.args.length === 1
    ) {
      const recv = expr.callee.object.object;
      const reg = this.emitBitwiseOpI32(`${expr.callee.object.prop}.${expr.callee.prop}`, () => this.emitExprAsU32(recv), () => this.emitExprAsU32(expr.args[0]));
      return reg !== null ? { reg, signed: false } : null;
    }
    if (
      isOptBetEnabled("math_bitwise_i32_fusion", true) &&
      expr.callee.kind === "prop" &&
      expr.callee.object.kind === "ident" &&
      expr.callee.object.name === "math" &&
      expr.args.length === 2
    ) {
      const fn = expr.callee.prop;
      if (["bxor", "band", "bor", "bshl", "bshr", "imul", "uadd", "rotl"].includes(fn)) {
        const reg = this.emitBitwiseOpI32(fn, () => this.emitExprAsU32(expr.args[0]), () => this.emitExprAsU32(expr.args[1]));
        return reg !== null ? { reg, signed: false } : null;
      }
    }
    if (expr.callee.kind === "prop" && this.isNonCapMethodCall(expr)) {
      const recv = expr.callee.object;
      if (expr.callee.prop === "xor" && !this.isNumeric(recv) && !(expr.args.length === 1 && this.isNumeric(expr.args[0]!))) {
        return null;
      }
      if (expr.args.length === 0) {
        const reg = this.emitBitwiseOpI32(expr.callee.prop, () => this.emitExprAsU32(recv));
        return reg !== null ? { reg, signed: false } : null;
      }
      if (expr.args.length === 1) {
        const { op, signed } = resolveShrOp(recv, expr.callee.prop);
        const reg = this.emitBitwiseOpI32(op, () => this.emitExprAsU32(recv), () => this.emitExprAsU32(expr.args[0]));
        return reg !== null ? { reg, signed } : null;
      }
    }
    return null;
  }

  private tryEmitBitwiseCallI32(expr: Extract<Expr, { kind: "call" }>): string | null {
    return this.tryEmitBitwiseCallTypedI32(expr)?.reg ?? null;
  }

  private tryEmitPipeBitwiseTypedI32(left: Expr, stage: PipeStage): { reg: string; signed: boolean } | null {
    if (stage.kind !== "verb" || stage.namedArgs.length > 0) return null;
    const rawOp = stage.name;
    const isUn = ["not", "bnot", "popcnt", "clz", "ctz", "bswap"].includes(rawOp) && stage.args.length === 0;
    const isBin = ["and", "or", "xor", "and.not", "shr.u", "band", "bor", "bxor", "shl", "shr", "rotl", "rotr", "wrap.add", "wrap.sub", "wrap.mul", "clamp.add", "clamp.sub"].includes(rawOp) && stage.args.length === 1;
    if (!isUn && !isBin) return null;
    const curSubjUnsigned = this.u32PipeSubjectUnsigned.length > 0
      ? this.u32PipeSubjectUnsigned[this.u32PipeSubjectUnsigned.length - 1]
      : false;
    const leftUnsigned = isUnsignedBitwiseExpr(left, this.unsignedVars, curSubjUnsigned);
    const signed = rawOp === "shr" && !leftUnsigned;
    const op = rawOp === "shr" ? (leftUnsigned ? "shr.u" : "shr.s") : rawOp;
    const subjU32 = this.emitExprAsU32(left);
    this.u32PipeSubjects.push(subjU32);
    this.u32PipeSubjectUnsigned.push(leftUnsigned);
    const reg = isUn
      ? this.emitBitwiseOpI32(op, () => subjU32)
      : this.emitBitwiseOpI32(op, () => subjU32, () => this.emitExprAsU32(stage.args[0]));
    this.u32PipeSubjects.pop();
    this.u32PipeSubjectUnsigned.pop();
    return reg !== null ? { reg, signed } : null;
  }

  private tryEmitPipeBitwiseI32(left: Expr, stage: PipeStage): string | null {
    return this.tryEmitPipeBitwiseTypedI32(left, stage)?.reg ?? null;
  }

  private tryEmitBitwiseCallNum(expr: Extract<Expr, { kind: "call" }>): string | null {
    const r = this.tryEmitBitwiseCallTypedI32(expr);
    if (r === null) return null;
    const d = this.fresh("bwd");
    this.emit(`${d} = ${r.signed ? "sitofp" : "uitofp"} i32 ${r.reg} to double`);
    return d;
  }

  private tryEmitPipeBitwiseNum(left: Expr, stage: PipeStage): string | null {
    const r = this.tryEmitPipeBitwiseTypedI32(left, stage);
    if (r === null) return null;
    const d = this.fresh("bwd");
    this.emit(`${d} = ${r.signed ? "sitofp" : "uitofp"} i32 ${r.reg} to double`);
    return d;
  }

  private lookupDurable(name: string): IrFieldSlot | undefined {
    if (this.inStdFn) return undefined;
    return (
      this.ir.stateArgFieldByName.get(name) ??
      this.ir.stateVarFieldByName.get(name) ??
      this.ir.rootFieldByName.get(name) ??
      this.ir.inputFieldByName.get(name)
    );
  }

  emitFieldPtr(fieldIdx: number): string {
    const p = this.fresh("fld");
    this.emit(`${p} = getelementptr inbounds %MachineState, ptr %m, i32 0, i32 ${fieldIdx}`);
    return p;
  }

  emitFuel(cost: number, isLoop = false): void {
    if (this.ir.fuelMetering === "off" || this.suppressFuelDepth > 0 || this.sysEmitter.exportCReturn) return;
    if (this.ir.fuelMetering === "loops" && !isLoop) return;
    const fptr = this.fresh("fuel_p");
    const cur = this.fresh("fuel_cur");
    const nxt = this.fresh("fuel_nxt");
    const oob = this.fresh("fuel_oob");
    const exp = this.fresh("fuel_exp");
    const trapLbl = this.freshLabel("fuel_trap");
    const okLbl = this.freshLabel("fuel_ok");

    this.emit(`${fptr} = getelementptr inbounds %VerinRtHeader, ptr %m, i32 0, i32 1`);
    this.emit(`${cur} = load i32, ptr ${fptr}, align 4`);
    this.emit(`${nxt} = sub nsw i32 ${cur}, ${cost}`);
    this.emit(`store i32 ${nxt}, ptr ${fptr}, align 4`);
    this.emit(`${oob} = icmp sle i32 ${nxt}, 0`);
    this.emit(`${exp} = call i1 @llvm.expect.i1(i1 ${oob}, i1 false)`);
    this.emitTerm(`br i1 ${exp}, label %${trapLbl}, label %${okLbl}`);

    this.label(trapLbl);
    this.emit(`call void @verin_trap_fuel(ptr %m) cold`);
    this.emitTerm(`unreachable`);

    this.label(okLbl);
  }

  /** Opt #3: Hoisted loop fuel charge for statically bounded loops in fast mode (enables LLVM vectorization & unrolling!). */
  emitFuelDyn(countI32: string, alreadyNonNeg = false): void {
    if (this.ir.fuelMetering === "off" || this.sysEmitter.exportCReturn) return;
    let cost = countI32;
    if (!alreadyNonNeg || !isOptBetEnabled("str_len_nonneg_range", true)) {
      const pos = this.fresh("fc_pos");
      cost = this.fresh("fc_cost");
      this.emit(`${pos} = icmp sgt i32 ${countI32}, 0`);
      this.emit(`${cost} = select i1 ${pos}, i32 ${countI32}, i32 0`);
    }
    const fptr = this.fresh("fuel_p");
    const cur = this.fresh("fuel_cur");
    const nxt = this.fresh("fuel_nxt");
    const oob = this.fresh("fuel_oob");
    const exp = this.fresh("fuel_exp");
    const trapLbl = this.freshLabel("fuel_trap");
    const okLbl = this.freshLabel("fuel_ok");

    this.emit(`${fptr} = getelementptr inbounds %VerinRtHeader, ptr %m, i32 0, i32 1`);
    this.emit(`${cur} = load i32, ptr ${fptr}, align 4`);
    this.emit(`${nxt} = sub i32 ${cur}, ${cost}`);
    this.emit(`store i32 ${nxt}, ptr ${fptr}, align 4`);
    this.emit(`${oob} = icmp sle i32 ${nxt}, 0`);
    this.emit(`${exp} = call i1 @llvm.expect.i1(i1 ${oob}, i1 false)`);
    this.emitTerm(`br i1 ${exp}, label %${trapLbl}, label %${okLbl}`);

    this.label(trapLbl);
    this.emit(`call void @verin_trap_fuel(ptr %m) cold`);
    this.emitTerm(`unreachable`);

    this.label(okLbl);
  }

  /** Round 3 Bet (`hoist_str_param_ptr_len` / `str_fn_abi`): Fast-path `.len` using entry-hoisted string length. */
  private emitStrValLenI32(objExpr: Expr): string {
    if (objExpr.kind === "string" && objExpr.parts.length === 1 && objExpr.parts[0].kind === "text") {
      return String(Buffer.byteLength(objExpr.parts[0].value, "utf8"));
    }
    if (objExpr.kind === "ident" && this.localStackArrays.has(objExpr.name)) {
      return String(this.localStackArrays.get(objExpr.name)!.len);
    }
    if (objExpr.kind === "ident" && this.constRodataLists.has(objExpr.name)) {
      return String(this.constRodataLists.get(objExpr.name)!.len);
    }
    if (objExpr.kind === "prop" && this.resolveStructNumArrayField(objExpr)) {
      const obj = this.emitExpr(objExpr);
      const raw = this.fresh("stl_raw");
      const tp = this.fresh("stl_p");
      const lp = this.fresh("stl_lp");
      const n = this.fresh("stl_n");
      const lenMd = isOptBetEnabled("str_len_nonneg_range", true) ? ", !range !0" : "";
      this.emit(`${raw} = and i64 ${obj}, 281474976710655`);
      this.emit(`${tp} = inttoptr i64 ${raw} to ptr`);
      this.emit(`${lp} = getelementptr inbounds %VerinTypedBuf, ptr ${tp}, i32 0, i32 1`);
      this.emit(`${n} = load i32, ptr ${lp}, align 4${lenMd}`);
      return n;
    }
    if (this.resolveSoaExprType(objExpr)) {
      const obj = this.emitExpr(objExpr);
      const raw = this.fresh("sl_raw");
      const sp = this.fresh("sl_p");
      const fp0 = this.fresh("sl_f0");
      const col0 = this.fresh("sl_c0");
      this.emit(`${raw} = and i64 ${obj}, 281474976710655`);
      this.emit(`${sp} = inttoptr i64 ${raw} to ptr`);
      this.emit(`${fp0} = getelementptr inbounds %VerinStructHdr, ptr ${sp}, i32 1`);
      this.emit(`${col0} = load i64, ptr ${fp0}, align 8`);
      return this.emitInlineValLenI32(col0);
    }
    // Round 4 Bet (`list_pop_and_split_len`): `s.split(singleAsciiByte).len` -> O(N) memchr count with ZERO allocations!
    if (
      isOptBetEnabled("list_pop_and_split_len", true) &&
      objExpr.kind === "call" &&
      this.isNonCapMethodCall(objExpr) &&
      objExpr.callee.prop === "split" &&
      objExpr.args.length === 1
    ) {
      const byteCh = LlvmFnBuilder.getAsciiSingleByte(objExpr.args[0]);
      if (byteCh !== null) {
        const sVal = this.emitExpr(objExpr.callee.object);
        const r = this.fresh("splen");
        this.emit(`${r} = call i32 @verin_str_split_byte_len(ptr %m, i64 ${sVal}, i32 ${byteCh})`);
        return r;
      }
    }
    if (objExpr.kind === "ident") {
      const sb = this.localStrBuilders.get(objExpr.name);
      if (sb) {
        const l = this.fresh("sblen");
        this.emit(`${l} = load i32, ptr ${sb.lenSlot}, align 4`);
        return l;
      }
      const lb = this.localListBuilders.get(objExpr.name);
      if (lb) {
        const l = this.fresh("lblen");
        this.emit(`${l} = load i32, ptr ${lb.lenSlot}, align 4`);
        return l;
      }
      const ht = this.hoistedTbufParams.get(objExpr.name);
      if (ht) return ht.lenReg;
      const hlt = this.hoistedLocalTbufs.get(objExpr.name);
      if (hlt) {
        const l = this.fresh("hltlen");
        this.emit(`${l} = load i32, ptr ${hlt.lenSlot}, align 4`);
        return l;
      }
      const h = this.hoistedStrParams.get(objExpr.name);
      if (h) {
        if (h.isStrReg === "true") return h.lenReg;
        const fastLbl = this.freshLabel("hl_fast");
        const slowLbl = this.freshLabel("hl_slow");
        const doneLbl = this.freshLabel("hl_done");
        const exp = this.fresh("hl_exp");
        this.emit(`${exp} = call i1 @llvm.expect.i1(i1 ${h.isStrReg}, i1 true)`);
        this.emitTerm(`br i1 ${exp}, label %${fastLbl}, label %${slowLbl}`);
        this.label(fastLbl);
        this.emitTerm(`br label %${doneLbl}`);
        this.label(slowLbl);
        const sv = this.fresh("hl_sv");
        this.emit(`${sv} = call i32 @verin_val_len(i64 ${h.valReg}) cold`);
        this.emitTerm(`br label %${doneLbl}`);
        this.label(doneLbl);
        const out = this.fresh("hl_o");
        this.emit(`${out} = phi i32 [ ${h.lenReg}, %${fastLbl} ], [ ${sv}, %${slowLbl} ]`);
        return out;
      }
    }
    const obj = this.emitExpr(objExpr);
    return this.emitInlineValLenI32(obj);
  }

  /** Round 6 Bet (`zext_len_and_i64_str_bounds`): 64-bit unsigned bounds check on hoisted strings so LLVM SCEV eliminates redundant bounds checks inside `for` loops! */
  private emitStrByteFromI64(objExpr: Expr, pos64: string): string {
    let h: { valReg: string; dpReg: string; lenReg: string; isStrReg: string } | undefined;
    if (objExpr.kind === "ident") {
      h = this.hoistedStrParams.get(objExpr.name);
    } else if (
      isOptBetEnabled("hoist_str_param_ptr_len", true) &&
      objExpr.kind === "string" &&
      objExpr.parts.length === 1 &&
      objExpr.parts[0].kind === "text"
    ) {
      const { sym, byteLen } = this.strings.intern(objExpr.parts[0].value);
      h = { valReg: VERIN_NULL, dpReg: sym, lenReg: String(byteLen), isStrReg: "true" };
    }
    if (h) {
      const len64 = this.fresh("hb_l64");
      const inb = this.fresh("hb_ok");
      const expInb = this.fresh("hb_eok");
      const inbLbl = this.freshLabel("hb_inb");
      const oobLbl = this.freshLabel("hb_oob");
      const doneLbl = this.freshLabel("hb_done");
      const slot = this.allocaSlot("i32", "hb_r_");
      this.emit(`${len64} = zext i32 ${h.lenReg} to i64`);
      this.emit(`${inb} = icmp ult i64 ${pos64}, ${len64}`);
      this.emit(`${expInb} = call i1 @llvm.expect.i1(i1 ${inb}, i1 true)`);
      this.emitTerm(`br i1 ${expInb}, label %${inbLbl}, label %${oobLbl}`);

      this.label(inbLbl);
      const bp = this.fresh("hb_bp");
      const b8 = this.fresh("hb_b8");
      const b32 = this.fresh("hb_b32");
      this.emit(`${bp} = getelementptr inbounds nuw i8, ptr ${h.dpReg}, i64 ${pos64}`);
      this.emit(`${b8} = load i8, ptr ${bp}, align 1`);
      this.emit(`${b32} = zext i8 ${b8} to i32`);
      this.emit(`store i32 ${b32}, ptr ${slot}, align 4`);
      this.emitTerm(`br label %${doneLbl}`);

      this.label(oobLbl);
      if (h.isStrReg === "true") {
        this.emit(`store i32 -1, ptr ${slot}, align 4`);
        this.emitTerm(`br label %${doneLbl}`);
      } else {
        const negLbl = this.freshLabel("hb_neg");
        const slowLbl = this.freshLabel("hb_slow");
        const expStr = this.fresh("hb_es");
        this.emit(`${expStr} = call i1 @llvm.expect.i1(i1 ${h.isStrReg}, i1 true)`);
        this.emitTerm(`br i1 ${expStr}, label %${negLbl}, label %${slowLbl}`);
        this.label(negLbl);
        this.emit(`store i32 -1, ptr ${slot}, align 4`);
        this.emitTerm(`br label %${doneLbl}`);
        this.label(slowLbl);
        const pos32 = this.fresh("hb_p32");
        this.emit(`${pos32} = trunc i64 ${pos64} to i32`);
        const sv = this.fresh("hb_sv");
        this.emit(`${sv} = call i32 @verin_str_char_code(ptr %m, i64 ${h.valReg}, i32 ${pos32}) cold`);
        this.emit(`store i32 ${sv}, ptr ${slot}, align 4`);
        this.emitTerm(`br label %${doneLbl}`);
      }

      this.label(doneLbl);
      const out = this.fresh("hb_out");
      this.emit(`${out} = load i32, ptr ${slot}, align 4`);
      return out;
    }
    const pos32 = this.fresh("hb_p32");
    this.emit(`${pos32} = trunc i64 ${pos64} to i32`);
    const obj = this.emitExpr(objExpr);
    return this.emitInlineStrByteI32(obj, pos32);
  }

  /** Round 3 Bet (`hoist_str_param_ptr_len` / `str_fn_abi`): Fast-path `.charCode(pos)` using entry-hoisted `(dp, len)`. */
  private emitStrByteI32(objExpr: Expr, pos: string): string {
    let h: { valReg: string; dpReg: string; lenReg: string; isStrReg: string } | undefined;
    if (objExpr.kind === "ident") {
      h = this.hoistedStrParams.get(objExpr.name);
    } else if (
      isOptBetEnabled("hoist_str_param_ptr_len", true) &&
      objExpr.kind === "string" &&
      objExpr.parts.length === 1 &&
      objExpr.parts[0].kind === "text"
    ) {
      const { sym, byteLen } = this.strings.intern(objExpr.parts[0].value);
      h = { valReg: VERIN_NULL, dpReg: sym, lenReg: String(byteLen), isStrReg: "true" };
    }
    if (h) {
      const inb = this.fresh("hb_ok");
      const expInb = this.fresh("hb_eok");
      const inbLbl = this.freshLabel("hb_inb");
      const oobLbl = this.freshLabel("hb_oob");
      const doneLbl = this.freshLabel("hb_done");
      const slot = this.allocaSlot("i32", "hb_r_");
      // When `!isStrReg`, `h.lenReg` is 0, so `icmp ult i32 pos, 0` is guaranteed false!
      this.emit(`${inb} = icmp ult i32 ${pos}, ${h.lenReg}`);
      this.emit(`${expInb} = call i1 @llvm.expect.i1(i1 ${inb}, i1 true)`);
      this.emitTerm(`br i1 ${expInb}, label %${inbLbl}, label %${oobLbl}`);

      this.label(inbLbl);
      const bp = this.fresh("hb_bp");
      const b8 = this.fresh("hb_b8");
      const b32 = this.fresh("hb_b32");
      this.emit(`${bp} = getelementptr inbounds i8, ptr ${h.dpReg}, i32 ${pos}`);
      this.emit(`${b8} = load i8, ptr ${bp}, align 1`);
      this.emit(`${b32} = zext i8 ${b8} to i32`);
      this.emit(`store i32 ${b32}, ptr ${slot}, align 4`);
      this.emitTerm(`br label %${doneLbl}`);

      this.label(oobLbl);
      if (h.isStrReg === "true") {
        this.emit(`store i32 -1, ptr ${slot}, align 4`);
        this.emitTerm(`br label %${doneLbl}`);
      } else {
        const negLbl = this.freshLabel("hb_neg");
        const slowLbl = this.freshLabel("hb_slow");
        const expStr = this.fresh("hb_es");
        this.emit(`${expStr} = call i1 @llvm.expect.i1(i1 ${h.isStrReg}, i1 true)`);
        this.emitTerm(`br i1 ${expStr}, label %${negLbl}, label %${slowLbl}`);
        this.label(negLbl);
        this.emit(`store i32 -1, ptr ${slot}, align 4`);
        this.emitTerm(`br label %${doneLbl}`);
        this.label(slowLbl);
        const sv = this.fresh("hb_sv");
        this.emit(`${sv} = call i32 @verin_str_char_code(ptr %m, i64 ${h.valReg}, i32 ${pos}) cold`);
        this.emit(`store i32 ${sv}, ptr ${slot}, align 4`);
        this.emitTerm(`br label %${doneLbl}`);
      }

      this.label(doneLbl);
      const out = this.fresh("hb_out");
      this.emit(`${out} = load i32, ptr ${slot}, align 4`);
      return out;
    }
    const obj = this.emitExpr(objExpr);
    return this.emitInlineStrByteI32(obj, pos);
  }

  /** Opt #3: Inline `verin_val_len` GEP load for `%VerinStr` and `%VerinTypedBuf` (both store uint32_t len at field 1 / offset 4!). */
  private emitInlineValLenI32(obj: string): string {
    const tag = this.fresh("vl_tag");
    const isStr = this.fresh("vl_is");
    const isTb = this.fresh("vl_it");
    const isFast = this.fresh("vl_ok");
    const fastLbl = this.freshLabel("vl_fast");
    const slowLbl = this.freshLabel("vl_slow");
    const doneLbl = this.freshLabel("vl_done");
    const slot = this.allocaSlot("i32", "vl_r_");
    this.emit(`${tag} = and i64 ${obj}, ${VERIN_TAG_MASK_S}`);
    if (isOptBetEnabled("inline_list_len_and_get", true)) {
      // VerinStr (0xfffa), VerinList (0xfffb), VerinRec (0xfffc), VerinTypedBuf (0xfffe) all store uint32_t len at field 1 (+4)!
      const isGe = this.fresh("vl_ge");
      const isLe = this.fresh("vl_le");
      const isNotSt = this.fresh("vl_ns");
      const isRange = this.fresh("vl_rg");
      this.emit(`${isGe} = icmp uge i64 ${tag}, ${VERIN_TAG_STR_S}`);
      this.emit(`${isLe} = icmp ule i64 ${tag}, ${VERIN_TAG_TBUF_S}`);
      this.emit(`${isNotSt} = icmp ne i64 ${tag}, ${VERIN_TAG_STRUCT_S}`);
      this.emit(`${isRange} = and i1 ${isGe}, ${isLe}`);
      this.emit(`${isFast} = and i1 ${isRange}, ${isNotSt}`);
    } else {
      this.emit(`${isStr} = icmp eq i64 ${tag}, ${VERIN_TAG_STR_S}`);
      this.emit(`${isTb} = icmp eq i64 ${tag}, ${VERIN_TAG_TBUF_S}`);
      this.emit(`${isFast} = or i1 ${isStr}, ${isTb}`);
    }
    if (isOptBetEnabled("cold_str_slowpaths", true)) {
      const exp = this.fresh("vl_exp");
      this.emit(`${exp} = call i1 @llvm.expect.i1(i1 ${isFast}, i1 true)`);
      this.emitTerm(`br i1 ${exp}, label %${fastLbl}, label %${slowLbl}`);
    } else {
      this.emitTerm(`br i1 ${isFast}, label %${fastLbl}, label %${slowLbl}`);
    }

    this.label(fastLbl);
    const raw = this.fresh("vl_raw");
    const ptr = this.fresh("vl_p");
    const lp = this.fresh("vl_lp");
    const lv = this.fresh("vl_v");
    this.emit(`${raw} = and i64 ${obj}, 281474976710655`);
    this.emit(`${ptr} = inttoptr i64 ${raw} to ptr`);
    this.emit(`${lp} = getelementptr inbounds %VerinStr, ptr ${ptr}, i32 0, i32 1`);
    this.emit(`${lv} = load i32, ptr ${lp}, align 4`);
    this.emit(`store i32 ${lv}, ptr ${slot}, align 4`);
    this.emitTerm(`br label %${doneLbl}`);

    this.label(slowLbl);
    const sv = this.fresh("vl_sv");
    const coldAttr = isOptBetEnabled("cold_str_slowpaths", true) ? " cold" : "";
    this.emit(`${sv} = call i32 @verin_val_len(i64 ${obj})${coldAttr}`);
    this.emit(`store i32 ${sv}, ptr ${slot}, align 4`);
    this.emitTerm(`br label %${doneLbl}`);

    this.label(doneLbl);
    const out = this.fresh("vl_o");
    this.emit(`${out} = load i32, ptr ${slot}, align 4`);
    return out;
  }

  private isNumeric(expr: Expr): boolean {
    if (this.sysEmitter.isNumSysExpr(expr)) return true;
    if (isSimdScalarResultExpr(expr, this.simdEnv, this.fnRetSimd) === "num") return true;
    if (expr.kind === "prop" && expr.object.kind === "ident") {
      const loc = this.localSlots.get(expr.object.name);
      if (loc?.ty === "sval" && loc.structName) {
        const lay = this.scalarStructs.get(loc.structName);
        const f = lay?.fields.find((x) => x.name === expr.prop);
        if (f && f.kind === "f64") return true;
      }
    }
    const combined = new Set<string>([...(this.inStdFn ? [] : this.ir.numericRootVars), ...this.numericLocalNames, ...this.unsignedVars]);
    const numArrs = new Set<string>([...this.localNumArrayElem.keys(), ...(this.inStdFn ? [] : this.ir.durableNumArrays.keys())]);
    for (const [soaVar, sName] of this.localSoaType) {
      const decl = this.structDecls.get(sName);
      if (!decl) continue;
      for (const fld of decl.fields) {
        const fBase = fld.typeName.replace(/\?$/, "").trim();
        if (["u8", "i8", "u16", "i16", "u32", "i32", "u64", "i64", "f32", "f64"].includes(fBase)) {
          numArrs.add(`${soaVar}.${fld.name}`);
        }
      }
    }
    return isExprNumericWith(
      expr,
      combined,
      this.ir.numericFnNames,
      this.ir.enumNames,
      numArrs,
      this.f64PipeSubjects.length > 0 || this.u32PipeSubjects.length > 0,
      undefined,
      undefined,
      (e) => {
        if (this.resolveStructNumArrayField(e)) return "num_array";
        const sf = this.resolveStructScalarField(e);
        if (sf === "int" || sf === "float") return "num";
        return null;
      },
    );
  }

  /** Round 2 Bet: Pure signed `i64` SSA expression detection & lowering (zero FP conversions!). */
  private matchI64FloorDivConst(e: Expr): { lhs: Expr; k: number; shift: number } | null {
    let inner = e;
    if (inner.kind === "call" && inner.callee.kind === "ident" && inner.callee.name === "int" && inner.args.length === 1) {
      inner = inner.args[0];
    }
    if (
      inner.kind === "call" &&
      inner.callee.kind === "prop" &&
      inner.callee.object.kind === "ident" &&
      inner.callee.object.name === "math" &&
      inner.callee.prop === "floor" &&
      inner.args.length === 1 &&
      inner.args[0].kind === "binary" &&
      inner.args[0].op === "/" &&
      inner.args[0].right.kind === "int"
    ) {
      const k = inner.args[0].right.value;
      if (Number.isInteger(k) && k >= 2 && k <= 1073741824 && this.isKnownI64Expr(inner.args[0].left)) {
        const shift = (k & (k - 1)) === 0 ? Math.round(Math.log2(k)) : -1;
        return { lhs: inner.args[0].left, k, shift };
      }
    }
    return null;
  }

  private isNonNegI64Expr(e: Expr): boolean {
    if (e.kind === "int") return Number.isInteger(e.value) && e.value >= 0 && e.value <= 9007199254740991;
    if (e.kind === "ident") {
      if (this.localNonNegI64.has(e.name)) return true;
      return this.localSlots.get(e.name)?.ty === "u32";
    }
    if (e.kind === "prop" && e.prop === "len" && !(e.object.kind === "ident" && this.localSoaType.has(e.object.name))) return true;
    if (isOptBetEnabled("i64_byte_and_int_tbuf", true)) {
      const idxElem = this.getIntIndexElemType(e);
      if (idxElem && LlvmFnBuilder.UINT_TBUF_ELEMS.has(idxElem)) return true;
      if (this.isMethodBitwiseI32Call(e) && !this.isSignedBitwiseI32Call(e)) return true;
      if (this.matchIntTruncDivConstWith(e, (l) => this.isNonNegI64Expr(l)) !== null) return true;
      if (this.matchIntModConstWith(e, (l) => this.isNonNegI64Expr(l)) !== null) return true;
    }
    if (isOptBetEnabled("i64_floor_div_const", true)) {
      const fd = this.matchI64FloorDivConst(e);
      if (fd && this.isNonNegI64Expr(fd.lhs)) return true;
      if (e.kind === "call" && e.callee.kind === "ident" && e.callee.name === "int" && e.args.length === 1 && this.isNonNegI64Expr(e.args[0])) return true;
    }
    if (e.kind === "call" && e.callee.kind === "prop") {
      const p = e.callee.prop;
      if (e.callee.object.kind === "ident" && e.callee.object.name === "math" &&
        ["bxor", "band", "bor", "bshl", "bshr", "imul", "uadd", "rotl"].includes(p) && e.args.length === 2) return true;
      if (e.callee.object.kind === "ident" && e.callee.object.name === "f64" &&
        (p === "bitsLo" || p === "bitsHi") && e.args.length === 1) return true;
    }
    if (e.kind === "binary" && (e.op === "+" || e.op === "*")) {
      return this.isNonNegI64Expr(e.left) && this.isNonNegI64Expr(e.right);
    }
    if (e.kind === "ternary") {
      return this.isNonNegI64Expr(e.thenExpr) && this.isNonNegI64Expr(e.elseExpr);
    }
    return false;
  }

  private isKnownI64Expr(e: Expr): boolean {
    if (e.kind === "int") return Number.isInteger(e.value) && Math.abs(e.value) <= 9007199254740991;
    if (e.kind === "ident") {
      const loc = this.localSlots.get(e.name);
      return loc?.ty === "i64" || loc?.ty === "u32";
    }
    if (e.kind === "unary" && e.op === "-") return this.isKnownI64Expr(e.expr);
    if (e.kind === "prop" && e.prop === "len" && !(e.object.kind === "ident" && this.localSoaType.has(e.object.name))) return true;
    if (e.kind === "prop" && this.resolveStructScalarField(e) === "int") return true;
    if (isOptBetEnabled("i64_byte_and_int_tbuf", true)) {
      if (this.getIntIndexElemType(e) !== null) return true;
      if (this.isMethodBitwiseI32Call(e)) return true;
      if (this.matchIntTruncDivConstWith(e, (l) => this.isKnownI64Expr(l)) !== null) return true;
      if (this.matchIntModConstWith(e, (l) => this.isKnownI64Expr(l)) !== null) return true;
    }
    if (isOptBetEnabled("i64_floor_div_const", true)) {
      if (this.matchI64FloorDivConst(e)) return true;
      if (e.kind === "call" && e.callee.kind === "ident" && e.callee.name === "int" && e.args.length === 1 && this.isKnownI64Expr(e.args[0])) return true;
    }
    if (isSimdScalarI64Expr(e, this.simdEnv, this.fnRetSimd)) return true;
    if (e.kind === "call" && e.callee.kind === "ident" && this.userFnNames.has(e.callee.name)) {
      if (this.userFnAbis.get(e.callee.name)?.retAbi === "i64") return true;
    }
    if (e.kind === "call" && e.callee.kind === "prop") {
      const p = e.callee.prop;
      if (p === "charCode" && e.args.length <= 1 && this.isNonCapMethodCall(e)) return true;
      if ((p === "indexOf" || p === "find") && (e.args.length === 1 || e.args.length === 2) && this.isNonCapMethodCall(e)) return true;
      if (p === "count" && e.args.length === 0 && this.isNonCapMethodCall(e)) return true;
      if (e.callee.object.kind === "prop" && e.callee.object.prop === "first" && (p === "one" || p === "zero") && e.args.length === 0) return true;
      if (isOptBetEnabled("i64_byte_and_int_tbuf", true) && (this.isStrByteCall(e) || this.isCursorByteCall(e) !== null)) return true;
      if (e.callee.object.kind === "ident" && e.callee.object.name === "math" &&
        ["bxor", "band", "bor", "bshl", "bshr", "imul", "uadd", "rotl"].includes(p) && e.args.length === 2) return true;
      if (e.callee.object.kind === "ident" && e.callee.object.name === "f64" &&
        (p === "toBits" || p === "bitsLo" || p === "bitsHi" || p === "truncSat" || p === "truncSat32") && e.args.length === 1) return true;
    }
    if (e.kind === "binary" && (e.op === "+" || e.op === "-" || e.op === "*")) {
      return this.isKnownI64Expr(e.left) && this.isKnownI64Expr(e.right);
    }
    if (e.kind === "ternary") {
      return this.isKnownI64Expr(e.thenExpr) && this.isKnownI64Expr(e.elseExpr);
    }
    return false;
  }

  private emitI64Expr(e: Expr): string {
    const sysI64 = this.sysEmitter.tryEmitI64(e);
    if (sysI64 !== null) return sysI64;
    const simdI64 = this.simdEmitter.tryEmitScalarI64(e);
    if (simdI64 !== null) return simdI64;
    if (e.kind === "int") return String(Math.trunc(e.value));
    if (e.kind === "ident") {
      const loc = this.localSlots.get(e.name);
      if (loc?.ty === "i64") {
        const r = this.fresh("il");
        this.emit(`${r} = load i64, ptr ${loc.ptr}, align 8`);
        return r;
      }
      if (loc?.ty === "u32") {
        const u = this.fresh("iu");
        const r = this.fresh("iz");
        this.emit(`${u} = load i32, ptr ${loc.ptr}, align 4`);
        this.emit(`${r} = zext i32 ${u} to i64`);
        return r;
      }
    }
    if (e.kind === "unary" && e.op === "-") {
      const v = this.emitI64Expr(e.expr);
      const r = this.fresh("ineg");
      this.emit(`${r} = sub nsw i64 0, ${v}`);
      return r;
    }
    if (e.kind === "prop" && this.resolveStructScalarField(e) === "int") {
      const stName = this.inferStructType(e.object)!;
      const slotIdx = this.structFieldIdx.get(stName)?.get(e.prop);
      if (slotIdx !== undefined) {
        const fv = this.emitStructFieldVal(e.object, stName, slotIdx, e.prop);
        const dv = this.emitInlineUnboxF64(fv);
        const iv = this.fresh("sfi64");
        this.emit(`${iv} = fptosi double ${dv} to i64`);
        return iv;
      }
    }
    if (e.kind === "prop" && e.prop === "len") {
      if (e.object.kind === "string" && e.object.parts.length === 1 && e.object.parts[0].kind === "text") {
        return String(Buffer.byteLength(e.object.parts[0].value, "utf8"));
      }
      if (e.object.kind === "ident" && this.localStackArrays.has(e.object.name)) {
        return String(this.localStackArrays.get(e.object.name)!.len);
      }
      if (e.object.kind === "ident" && this.constRodataLists.has(e.object.name)) {
        return String(this.constRodataLists.get(e.object.name)!.len);
      }
      const l32 = this.emitStrValLenI32(e.object);
      const r = this.fresh("ilen");
      this.emit(`${r} = ${isOptBetEnabled("zext_len_and_i64_str_bounds", true) ? "zext" : "sext"} i32 ${l32} to i64`);
      return r;
    }
    if (isOptBetEnabled("i64_byte_and_int_tbuf", true) && e.kind === "index" && e.index.kind !== "range") {
      const blit =
        e.object.kind === "bytes_lit"
          ? this.strings.internBytes(e.object.hex)
          : e.object.kind === "ident"
            ? this.localBytesLits.get(e.object.name)
            : undefined;
      if (blit) {
        if (blit.byteLen === 0) return "0";
        const idx = this.emitI32Expr(e.index);
        const inb = this.fresh("bli_ok");
        const inbLbl = this.freshLabel("bli_inb");
        const doneLbl = this.freshLabel("bli_done");
        const slot = this.allocaSlot("i64", "bli_r_");
        this.emit(`store i64 0, ptr ${slot}, align 8`);
        this.emit(`${inb} = icmp ult i32 ${idx}, ${blit.byteLen}`);
        this.emitTerm(`br i1 ${inb}, label %${inbLbl}, label %${doneLbl}`);
        this.label(inbLbl);
        const ep = this.fresh("bli_ep");
        const lv = this.fresh("bli_lv");
        const iv = this.fresh("bli_iv");
        this.emit(`${ep} = getelementptr inbounds i8, ptr ${blit.sym}, i32 ${idx}`);
        this.emit(`${lv} = load i8, ptr ${ep}, align 1`);
        this.emit(`${iv} = zext i8 ${lv} to i64`);
        this.emit(`store i64 ${iv}, ptr ${slot}, align 8`);
        this.emitTerm(`br label %${doneLbl}`);
        this.label(doneLbl);
        const out = this.fresh("bli_out");
        this.emit(`${out} = load i64, ptr ${slot}, align 8`);
        return out;
      }
    }
    if (isOptBetEnabled("i64_byte_and_int_tbuf", true) && e.kind === "index" && e.index.kind !== "range" && e.object.kind === "ident") {
      const cl = this.constRodataLists.get(e.object.name);
      if (cl && cl.kind === "i64") {
        const idx = this.emitI32Expr(e.index);
        const inb = this.fresh("cli_ok");
        const inbLbl = this.freshLabel("cli_inb");
        const doneLbl = this.freshLabel("cli_done");
        const slot = this.allocaSlot("i64", "cli_r_");
        this.emit(`store i64 0, ptr ${slot}, align 8`);
        this.emit(`${inb} = icmp ult i32 ${idx}, ${cl.len}`);
        this.emitTerm(`br i1 ${inb}, label %${inbLbl}, label %${doneLbl}`);
        this.label(inbLbl);
        const ep = this.fresh("cli_ep");
        const lv = this.fresh("cli_lv");
        this.emit(`${ep} = getelementptr inbounds [${cl.len} x i64], ptr ${cl.sym}, i32 0, i32 ${idx}`);
        this.emit(`${lv} = load i64, ptr ${ep}, align 8`);
        this.emit(`store i64 ${lv}, ptr ${slot}, align 8`);
        this.emitTerm(`br label %${doneLbl}`);
        this.label(doneLbl);
        const out = this.fresh("cli_out");
        this.emit(`${out} = load i64, ptr ${slot}, align 8`);
        return out;
      }
      const sa = this.localStackArrays.get(e.object.name);
      if (sa && LlvmFnBuilder.INT_TBUF_ELEMS.has(sa.elemType)) {
        const idx = this.emitI32Expr(e.index);
        const inb = this.fresh("sai_ok");
        const inbLbl = this.freshLabel("sai_inb");
        const doneLbl = this.freshLabel("sai_done");
        const slot = this.allocaSlot("i64", "sai_r_");
        this.emit(`store i64 0, ptr ${slot}, align 8`);
        this.emit(`${inb} = icmp ult i32 ${idx}, ${sa.len}`);
        this.emitTerm(`br i1 ${inb}, label %${inbLbl}, label %${doneLbl}`);
        this.label(inbLbl);
        const ep = this.fresh("sai_ep");
        const lv = this.fresh("sai_lv");
        const iv = this.fresh("sai_iv");
        const ext = sa.elemType.startsWith("u") ? "zext" : "sext";
        this.emit(`${ep} = getelementptr inbounds [${sa.len} x ${sa.irTy}], ptr ${sa.ptr}, i32 0, i32 ${idx}`);
        this.emit(`${lv} = load ${sa.irTy}, ptr ${ep}, align ${sa.align}`);
        this.emit(`${iv} = ${ext} ${sa.irTy} ${lv} to i64`);
        this.emit(`store i64 ${iv}, ptr ${slot}, align 8`);
        this.emitTerm(`br label %${doneLbl}`);
        this.label(doneLbl);
        const out = this.fresh("sai_out");
        this.emit(`${out} = load i64, ptr ${slot}, align 8`);
        return out;
      }
      const ht = this.hoistedLoopTbufs.get(e.object.name);
      const hAff = ht ? this.matchHoistedIterAffine(e.index, ht.iterVar) : undefined;
      if (ht && hAff !== undefined && hAff.stride === ht.stride && hAff.off >= ht.minOff && hAff.off <= ht.maxOff && LlvmFnBuilder.INT_TBUF_ELEMS.has(ht.elemType)) {
        const idx = this.emitI32Expr(e.index);
        const irMap: Record<string, { ty: string; align: number; ext: "zext" | "sext" }> = {
          u8: { ty: "i8", align: 1, ext: "zext" }, i8: { ty: "i8", align: 1, ext: "sext" },
          u16: { ty: "i16", align: 2, ext: "zext" }, i16: { ty: "i16", align: 2, ext: "sext" },
          u32: { ty: "i32", align: 4, ext: "zext" }, i32: { ty: "i32", align: 4, ext: "sext" },
        };
        const spec = irMap[ht.elemType] ?? irMap.i32;
        const ep = this.fresh("ht_ep");
        const lv = this.fresh("ht_lv");
        const iv = this.fresh("ht_iv");
        this.emit(`${ep} = getelementptr inbounds ${spec.ty}, ptr ${ht.dpReg}, i32 ${idx}`);
        this.emit(`${lv} = load ${spec.ty}, ptr ${ep}, align ${spec.align}`);
        this.emit(`${iv} = ${spec.ext} ${spec.ty} ${lv} to i64`);
        return iv;
      }
      const elemType = this.localNumArrayElem.get(e.object.name) ?? (!this.localSlots.has(e.object.name) ? this.ir.durableNumArrays.get(e.object.name) : undefined);
      if (elemType && LlvmFnBuilder.INT_TBUF_ELEMS.has(elemType)) {
        const hoisted = this.resolveHoistedTbufPtrLen(e.object);
        const obj = hoisted ? "" : this.emitExpr(e.object);
        const idx64 = this.emitI64Expr(e.index);
        return this.emitInlineTbufGetI64(obj, idx64, elemType, hoisted);
      }
    }
    if (e.kind === "index" && e.object.kind === "prop" && e.index.kind !== "range") {
      const col = this.resolveSoaCol(e.object);
      if (col && LlvmFnBuilder.INT_TBUF_ELEMS.has(col.elemType)) {
        const ht = this.hoistedLoopTbufs.get(col.key);
        const hAff = ht ? this.matchHoistedIterAffine(e.index, ht.iterVar) : undefined;
        if (ht && hAff !== undefined && hAff.stride === ht.stride && hAff.off >= ht.minOff && hAff.off <= ht.maxOff) {
          const idx64 = this.emitI64Expr(e.index);
          const irMap: Record<string, { ty: string; align: number; ext: "zext" | "sext" }> = {
            u8: { ty: "i8", align: 1, ext: "zext" }, i8: { ty: "i8", align: 1, ext: "sext" },
            u16: { ty: "i16", align: 2, ext: "zext" }, i16: { ty: "i16", align: 2, ext: "sext" },
            u32: { ty: "i32", align: 4, ext: "zext" }, i32: { ty: "i32", align: 4, ext: "sext" },
          };
          const spec = irMap[ht.elemType] ?? irMap.i32;
          const ep = this.fresh("ht_ep");
          const lv = this.fresh("ht_lv");
          const iv = this.fresh("ht_iv");
          this.emit(`${ep} = getelementptr inbounds ${spec.ty}, ptr ${ht.dpReg}, i64 ${idx64}`);
          this.emit(`${lv} = load ${spec.ty}, ptr ${ep}, align ${spec.align}`);
          this.emit(`${iv} = ${spec.ext} ${spec.ty} ${lv} to i64`);
          return iv;
        }
        const obj = this.emitExpr(e.object);
        const idx64 = this.emitI64Expr(e.index);
        return this.emitInlineTbufGetI64(obj, idx64, col.elemType);
      }
      const sfElem = this.resolveStructNumArrayField(e.object);
      if (sfElem && LlvmFnBuilder.INT_TBUF_ELEMS.has(sfElem)) {
        const obj = this.emitExpr(e.object);
        const idx64 = this.emitI64Expr(e.index);
        return this.emitInlineTbufGetI64(obj, idx64, sfElem);
      }
    }
    if (isOptBetEnabled("i64_floor_div_const", true)) {
      const fd = this.matchI64FloorDivConst(e);
      if (fd) {
        const a = this.emitI64Expr(fd.lhs);
        const nonNegLhs = isOptBetEnabled("str_len_nonneg_range", true) && this.isNonNegI64Expr(fd.lhs);
        if (fd.shift > 0) {
          const r = this.fresh("ifd");
          this.emit(`${r} = ${nonNegLhs ? "lshr" : "ashr"} i64 ${a}, ${fd.shift}`);
          return r;
        }
        if (nonNegLhs) {
          const r = this.fresh("ifd");
          this.emit(`${r} = udiv i64 ${a}, ${fd.k}`);
          return r;
        }
        const q = this.fresh("ifdq");
        const rem = this.fresh("ifdr");
        const neg = this.fresh("ifdn");
        const qm1 = this.fresh("ifdm");
        const r = this.fresh("ifd");
        this.emit(`${q} = sdiv i64 ${a}, ${fd.k}`);
        this.emit(`${rem} = srem i64 ${a}, ${fd.k}`);
        this.emit(`${neg} = icmp slt i64 ${rem}, 0`);
        this.emit(`${qm1} = sub i64 ${q}, 1`);
        this.emit(`${r} = select i1 ${neg}, i64 ${qm1}, i64 ${q}`);
        return r;
      }
      if (e.kind === "call" && e.callee.kind === "ident" && e.callee.name === "int" && e.args.length === 1 && this.isKnownI64Expr(e.args[0])) {
        return this.emitI64Expr(e.args[0]);
      }
    }
    if (isOptBetEnabled("i64_byte_and_int_tbuf", true)) {
      const td = this.matchIntTruncDivConstWith(e, (l) => this.isKnownI64Expr(l));
      if (td) {
        const a = this.emitI64Expr(td.lhs);
        const r = this.fresh("itd");
        const op = this.isNonNegI64Expr(td.lhs) ? "udiv" : "sdiv";
        this.emit(`${r} = ${op} i64 ${a}, ${td.k}`);
        return r;
      }
      const md = this.matchIntModConstWith(e, (l) => this.isKnownI64Expr(l));
      if (md) {
        const a = this.emitI64Expr(md.lhs);
        const r = this.fresh("imd");
        const op = this.isNonNegI64Expr(md.lhs) ? "urem" : "srem";
        this.emit(`${r} = ${op} i64 ${a}, ${md.k}`);
        return r;
      }
      if (this.isMethodBitwiseI32Call(e)) {
        const u = this.emitExprAsU32(e);
        const r = this.fresh("imbw");
        const ext = this.isSignedBitwiseI32Call(e) ? "sext" : "zext";
        this.emit(`${r} = ${ext} i32 ${u} to i64`);
        return r;
      }
    }
    if (e.kind === "call" && e.callee.kind === "ident" && this.userFnNames.has(e.callee.name)) {
      const abi = this.userFnAbis.get(e.callee.name);
      if (abi && abi.retAbi === "i64") {
        return this.emitUserFnCallRaw(e.callee.name, e).reg;
      }
    }
    if (e.kind === "call" && e.callee.kind === "prop") {
      const p = e.callee.prop;
      if (
        (p === "charCode" && e.args.length <= 1 && this.isNonCapMethodCall(e)) ||
        (isOptBetEnabled("i64_byte_and_int_tbuf", true) && this.isStrByteCall(e))
      ) {
        if (e.callee.object.kind === "ident" && e.args.length === 1 && e.args[0].kind === "ident") {
          const hs = this.hoistedLoopStrs.get(e.callee.object.name);
          if (hs && hs.iterVar === e.args[0].name) {
            const idx = this.emitI32Expr(e.args[0]);
            const bp = this.fresh("hsl_bp");
            const b8 = this.fresh("hsl_b8");
            const r = this.fresh("hsl_i64");
            this.emit(`${bp} = getelementptr inbounds i8, ptr ${hs.dpReg}, i32 ${idx}`);
            this.emit(`${b8} = load i8, ptr ${bp}, align 1`);
            this.emit(`${r} = zext i8 ${b8} to i64`);
            return r;
          }
        }
        const b32 =
          isOptBetEnabled("zext_len_and_i64_str_bounds", true) && e.args.length === 1 && this.isKnownI64Expr(e.args[0])
            ? this.emitStrByteFromI64(e.callee.object, this.emitI64Expr(e.args[0]))
            : this.emitStrByteI32(e.callee.object, e.args.length === 1 ? this.emitI32Expr(e.args[0]) : "0");
        const r = this.fresh("icc");
        this.emit(`${r} = sext i32 ${b32} to i64`);
        return r;
      }
      const curB = this.isCursorByteCall(e);
      if (curB !== null && e.callee.object.kind === "prop") {
        const recv = this.emitExpr(e.callee.object.object);
        const v32 = this.emitInlineCursorByteI32(recv, curB === "next");
        const r = this.fresh("icb");
        this.emit(`${r} = sext i32 ${v32} to i64`);
        return r;
      }
      if ((p === "indexOf" || p === "find") && (e.args.length === 1 || e.args.length === 2) && this.isNonCapMethodCall(e)) {
        const obj = this.emitExpr(e.callee.object);
        const from = e.args.length === 2 ? this.emitI32Expr(e.args[1]) : "0";
        const byteCh = LlvmFnBuilder.getAsciiSingleByte(e.args[0]);
        const idx = this.fresh("iidx");
        const r = this.fresh("iidx64");
        if (byteCh !== null) {
          this.emit(`${idx} = call i32 @verin_str_index_of_byte(ptr %m, i64 ${obj}, i32 ${byteCh}, i32 ${from})`);
        } else {
          const sub = this.emitExpr(e.args[0]);
          this.emit(`${idx} = call i32 @verin_str_index_of(ptr %m, i64 ${obj}, i64 ${sub}, i32 ${from})`);
        }
        this.emit(`${r} = sext i32 ${idx} to i64`);
        return r;
      }
      if (p === "count" && e.args.length === 0 && this.isNonCapMethodCall(e)) {
        const obj = this.emitExpr(e.callee.object);
        const cnt = this.fresh("vcnt");
        const r = this.fresh("vcnt64");
        this.emit(`${cnt} = call i32 @verin_val_count0(i64 ${obj})`);
        this.emit(`${r} = sext i32 ${cnt} to i64`);
        return r;
      }
      if (e.callee.object.kind === "prop" && e.callee.object.prop === "first" && (p === "one" || p === "zero") && e.args.length === 0) {
        const obj = this.emitExpr(e.callee.object.object);
        const idx = this.fresh("bsf");
        const r = this.fresh("bsf64");
        this.emit(`${idx} = call i32 @${p === "one" ? "verin_bitset_first_one" : "verin_bitset_first_zero"}(i64 ${obj})`);
        this.emit(`${r} = sext i32 ${idx} to i64`);
        return r;
      }
      if (e.callee.object.kind === "ident" && e.callee.object.name === "math" &&
        ["bxor", "band", "bor", "bshl", "bshr", "imul", "uadd", "rotl"].includes(p) && e.args.length === 2) {
        const u = this.emitExprAsU32(e);
        const r = this.fresh("ibw");
        this.emit(`${r} = zext i32 ${u} to i64`);
        return r;
      }
      if (e.callee.object.kind === "ident" && e.callee.object.name === "f64" && e.args.length === 1) {
        if (p === "toBits") {
          const d = this.emitNumExpr(e.args[0]);
          const r = this.fresh("fbits");
          this.emit(`${r} = bitcast double ${d} to i64`);
          return r;
        }
        if (p === "bitsLo") {
          const d = this.emitNumExpr(e.args[0]);
          const b = this.fresh("fbl");
          const r = this.fresh("fblm");
          this.emit(`${b} = bitcast double ${d} to i64`);
          this.emit(`${r} = and i64 ${b}, 4294967295`);
          return r;
        }
        if (p === "bitsHi") {
          const d = this.emitNumExpr(e.args[0]);
          const b = this.fresh("fbh");
          const r = this.fresh("fbhs");
          this.emit(`${b} = bitcast double ${d} to i64`);
          this.emit(`${r} = lshr i64 ${b}, 32`);
          return r;
        }
        if (p === "truncSat") {
          const d = this.emitNumExpr(e.args[0]);
          const r = this.fresh("fts");
          this.emit(`${r} = call i64 @llvm.fptosi.sat.i64.f64(double ${d})`);
          return r;
        }
        if (p === "truncSat32") {
          const d = this.emitNumExpr(e.args[0]);
          const s32 = this.fresh("fts32");
          const r = this.fresh("fts64");
          this.emit(`${s32} = call i32 @llvm.fptosi.sat.i32.f64(double ${d})`);
          this.emit(`${r} = sext i32 ${s32} to i64`);
          return r;
        }
      }
    }
    if (e.kind === "binary" && (e.op === "+" || e.op === "-" || e.op === "*")) {
      const l = this.emitI64Expr(e.left);
      const r = this.emitI64Expr(e.right);
      const out = this.fresh("iar");
      const nuw =
        isOptBetEnabled("nonneg_i64_unsigned_cmp", true) &&
        (e.op === "+" || e.op === "*") &&
        this.isNonNegI64Expr(e.left) &&
        this.isNonNegI64Expr(e.right);
      const op = e.op === "+" ? (nuw ? "add nuw nsw" : "add nsw") : e.op === "-" ? "sub nsw" : (nuw ? "mul nuw nsw" : "mul nsw");
      this.emit(`${out} = ${op} i64 ${l}, ${r}`);
      return out;
    }
    if (e.kind === "ternary") {
      const isPureLeaf = (x: Expr) => x.kind === "int" || x.kind === "ident";
      if (isPureLeaf(e.thenExpr) && isPureLeaf(e.elseExpr)) {
        const c = this.emitBoolExpr(e.cond);
        const tv = this.emitI64Expr(e.thenExpr);
        const ev = this.emitI64Expr(e.elseExpr);
        const out = this.fresh("isel");
        this.emit(`${out} = select i1 ${c}, i64 ${tv}, i64 ${ev}`);
        return out;
      }
      const c = this.emitBoolExpr(e.cond);
      const slot = this.allocaSlot("i64", "itern_");
      const tLbl = this.freshLabel("it_then");
      const eLbl = this.freshLabel("it_else");
      const dLbl = this.freshLabel("it_done");
      this.emitTerm(`br i1 ${c}, label %${tLbl}, label %${eLbl}`);
      this.label(tLbl);
      const tv = this.emitI64Expr(e.thenExpr);
      this.emit(`store i64 ${tv}, ptr ${slot}, align 8`);
      this.emitTerm(`br label %${dLbl}`);
      this.label(eLbl);
      const ev = this.emitI64Expr(e.elseExpr);
      this.emit(`store i64 ${ev}, ptr ${slot}, align 8`);
      this.emitTerm(`br label %${dLbl}`);
      this.label(dLbl);
      const out = this.fresh("it_v");
      this.emit(`${out} = load i64, ptr ${slot}, align 8`);
      return out;
    }
    const d = this.emitNumExpr(e);
    const r = this.fresh("ifp");
    this.emit(`${r} = fptosi double ${d} to i64`);
    return r;
  }

  /** Rank 7: Inline `%VerinStr` GEP byte load (lets LLVM LICM hoist ptr/len & fuse 4x byte -> load i32!). */
  private emitInlineStrByteI32(obj: string, pos: string): string {
    const tag = this.fresh("sb_tag");
    const isStr = this.fresh("sb_is");
    const fastLbl = this.freshLabel("sb_fast");
    const inbLbl = this.freshLabel("sb_inb");
    const slowLbl = this.freshLabel("sb_slow");
    const doneLbl = this.freshLabel("sb_done");
    const slot = this.allocaSlot("i32", "sb_r_");
    this.emit(`store i32 -1, ptr ${slot}, align 4`);
    this.emit(`${tag} = and i64 ${obj}, ${VERIN_TAG_MASK_S}`);
    this.emit(`${isStr} = icmp eq i64 ${tag}, ${VERIN_TAG_STR_S}`);
    if (isOptBetEnabled("cold_str_slowpaths", true)) {
      const exp = this.fresh("sb_exp");
      this.emit(`${exp} = call i1 @llvm.expect.i1(i1 ${isStr}, i1 true)`);
      this.emitTerm(`br i1 ${exp}, label %${fastLbl}, label %${slowLbl}`);
    } else {
      this.emitTerm(`br i1 ${isStr}, label %${fastLbl}, label %${slowLbl}`);
    }

    this.label(fastLbl);
    const raw = this.fresh("sb_raw");
    const sp = this.fresh("sb_sp");
    const lp = this.fresh("sb_lp");
    const slen = this.fresh("sb_len");
    const inb = this.fresh("sb_ok");
    this.emit(`${raw} = and i64 ${obj}, 281474976710655`);
    this.emit(`${sp} = inttoptr i64 ${raw} to ptr`);
    this.emit(`${lp} = getelementptr inbounds %VerinStr, ptr ${sp}, i32 0, i32 1`);
    this.emit(`${slen} = load i32, ptr ${lp}, align 4`);
    this.emit(`${inb} = icmp ult i32 ${pos}, ${slen}`);
    if (isOptBetEnabled("cold_str_slowpaths", true)) {
      const expInb = this.fresh("sb_eok");
      this.emit(`${expInb} = call i1 @llvm.expect.i1(i1 ${inb}, i1 true)`);
      this.emitTerm(`br i1 ${expInb}, label %${inbLbl}, label %${doneLbl}`);
    } else {
      this.emitTerm(`br i1 ${inb}, label %${inbLbl}, label %${doneLbl}`);
    }

    this.label(inbLbl);
    const pp = this.fresh("sb_pp");
    const dp = this.fresh("sb_dp");
    const bp = this.fresh("sb_bp");
    const b8 = this.fresh("sb_b8");
    const b32 = this.fresh("sb_b32");
    this.emit(`${pp} = getelementptr inbounds %VerinStr, ptr ${sp}, i32 0, i32 4`);
    this.emit(`${dp} = load ptr, ptr ${pp}, align 8`);
    this.emit(`${bp} = getelementptr inbounds i8, ptr ${dp}, i32 ${pos}`);
    this.emit(`${b8} = load i8, ptr ${bp}, align 1`);
    this.emit(`${b32} = zext i8 ${b8} to i32`);
    this.emit(`store i32 ${b32}, ptr ${slot}, align 4`);
    this.emitTerm(`br label %${doneLbl}`);

    this.label(slowLbl);
    const sv = this.fresh("sb_sv");
    const coldAttr = isOptBetEnabled("cold_str_slowpaths", true) ? " cold" : "";
    this.emit(`${sv} = call i32 @verin_str_char_code(ptr %m, i64 ${obj}, i32 ${pos})${coldAttr}`);
    this.emit(`store i32 ${sv}, ptr ${slot}, align 4`);
    this.emitTerm(`br label %${doneLbl}`);

    this.label(doneLbl);
    const out = this.fresh("sb_out");
    this.emit(`${out} = load i32, ptr ${slot}, align 4`);
    return out;
  }

  /** Rank 7: Inline unaligned endian read on `%VerinTypedBuf` (`u16be..u64le`). */
  private emitInlineBytesReadEndian(obj: string, op: string, off: string): string {
    const endianMap: Record<string, { id: number; bytes: number; be: boolean }> = {
      u16be: { id: 0, bytes: 2, be: true }, u16le: { id: 1, bytes: 2, be: false },
      u32be: { id: 2, bytes: 4, be: true }, u32le: { id: 3, bytes: 4, be: false },
      u64be: { id: 4, bytes: 8, be: true }, u64le: { id: 5, bytes: 8, be: false },
      u24be: { id: 6, bytes: 3, be: true }, u24le: { id: 7, bytes: 3, be: false },
    };
    const info = endianMap[op]!;
    const tag = this.fresh("be_tag");
    const isTb = this.fresh("be_is");
    const fastLbl = this.freshLabel("be_fast");
    const inbLbl = this.freshLabel("be_inb");
    const slowLbl = this.freshLabel("be_slow");
    const doneLbl = this.freshLabel("be_done");
    const slot = this.allocaSlot("double", "be_r_");
    this.emit(`store double 0.0, ptr ${slot}, align 8`);
    this.emit(`${tag} = and i64 ${obj}, ${VERIN_TAG_MASK_S}`);
    this.emit(`${isTb} = icmp eq i64 ${tag}, ${VERIN_TAG_TBUF_S}`);
    this.emitTerm(`br i1 ${isTb}, label %${fastLbl}, label %${slowLbl}`);

    this.label(fastLbl);
    const raw = this.fresh("be_raw");
    const tp = this.fresh("be_tp");
    const lp = this.fresh("be_lp");
    const len = this.fresh("be_len");
    const endOff = this.fresh("be_eo");
    const ok1 = this.fresh("be_ok1");
    const ok2 = this.fresh("be_ok2");
    const ok = this.fresh("be_ok");
    this.emit(`${raw} = and i64 ${obj}, 281474976710655`);
    this.emit(`${tp} = inttoptr i64 ${raw} to ptr`);
    this.emit(`${lp} = getelementptr inbounds %VerinTypedBuf, ptr ${tp}, i32 0, i32 1`);
    this.emit(`${len} = load i32, ptr ${lp}, align 4`);
    this.emit(`${endOff} = add i32 ${off}, ${info.bytes}`);
    this.emit(`${ok1} = icmp sge i32 ${off}, 0`);
    this.emit(`${ok2} = icmp ule i32 ${endOff}, ${len}`);
    this.emit(`${ok} = and i1 ${ok1}, ${ok2}`);
    this.emitTerm(`br i1 ${ok}, label %${inbLbl}, label %${doneLbl}`);

    this.label(inbLbl);
    const dpP = this.fresh("be_dpp");
    const dp = this.fresh("be_dp");
    const ep = this.fresh("be_ep");
    this.emit(`${dpP} = getelementptr inbounds %VerinTypedBuf, ptr ${tp}, i32 0, i32 7`);
    this.emit(`${dp} = load ptr, ptr ${dpP}, align 8`);
    this.emit(`${ep} = getelementptr inbounds i8, ptr ${dp}, i32 ${off}`);
    if (info.bytes === 3) {
      const ep1 = this.fresh("be_ep1");
      const ep2 = this.fresh("be_ep2");
      const b0 = this.fresh("be_b0");
      const b1 = this.fresh("be_b1");
      const b2 = this.fresh("be_b2");
      const z0 = this.fresh("be_z0");
      const z1 = this.fresh("be_z1");
      const z2 = this.fresh("be_z2");
      const s0 = this.fresh("be_s0");
      const s1 = this.fresh("be_s1");
      const o1 = this.fresh("be_o1");
      const o2 = this.fresh("be_o2");
      const dv = this.fresh("be_dv");
      this.emit(`${ep1} = getelementptr inbounds i8, ptr ${ep}, i32 1`);
      this.emit(`${ep2} = getelementptr inbounds i8, ptr ${ep}, i32 2`);
      this.emit(`${b0} = load i8, ptr ${ep}, align 1`);
      this.emit(`${b1} = load i8, ptr ${ep1}, align 1`);
      this.emit(`${b2} = load i8, ptr ${ep2}, align 1`);
      this.emit(`${z0} = zext i8 ${b0} to i32`);
      this.emit(`${z1} = zext i8 ${b1} to i32`);
      this.emit(`${z2} = zext i8 ${b2} to i32`);
      if (info.be) {
        this.emit(`${s0} = shl i32 ${z0}, 16`);
        this.emit(`${s1} = shl i32 ${z1}, 8`);
        this.emit(`${o1} = or i32 ${s0}, ${s1}`);
        this.emit(`${o2} = or i32 ${o1}, ${z2}`);
      } else {
        this.emit(`${s0} = shl i32 ${z2}, 16`);
        this.emit(`${s1} = shl i32 ${z1}, 8`);
        this.emit(`${o1} = or i32 ${s0}, ${s1}`);
        this.emit(`${o2} = or i32 ${o1}, ${z0}`);
      }
      this.emit(`${dv} = uitofp i32 ${o2} to double`);
      this.emit(`store double ${dv}, ptr ${slot}, align 8`);
      this.emitTerm(`br label %${doneLbl}`);
    } else {
      const irTy = info.bytes === 2 ? "i16" : info.bytes === 4 ? "i32" : "i64";
      const lv = this.fresh("be_lv");
      this.emit(`${lv} = load ${irTy}, ptr ${ep}, align 1`);
      let val = lv;
      if (info.be) {
        const sw = this.fresh("be_sw");
        this.emit(`${sw} = call ${irTy} @llvm.bswap.${irTy}(${irTy} ${lv})`);
        val = sw;
      }
      const dv = this.fresh("be_dv");
      this.emit(`${dv} = uitofp ${irTy} ${val} to double`);
      this.emit(`store double ${dv}, ptr ${slot}, align 8`);
      this.emitTerm(`br label %${doneLbl}`);
    }

    this.label(slowLbl);
    const sv = this.fresh("be_sv");
    this.emit(`${sv} = call double @verin_bytes_read_endian(i64 ${obj}, i32 ${info.id}, i32 ${off})`);
    this.emit(`store double ${sv}, ptr ${slot}, align 8`);
    this.emitTerm(`br label %${doneLbl}`);

    this.label(doneLbl);
    const out = this.fresh("be_out");
    this.emit(`${out} = load double, ptr ${slot}, align 8`);
    return out;
  }

  /** Direct .rodata constant bytes_lit endian read (zero tag/hdr/dp loads; LLVM proves bounds statically!). */
  private emitInlineRodataBytesReadI32(sym: string, byteLen: number, op: string, off: string): string {
    const bytes = op === "u32le" || op === "u32be" ? 4 : 2;
    const be = op === "u32be" || op === "u16be";
    if (byteLen < bytes) return "0";
    const lim = byteLen - bytes;
    const inbLbl = this.freshLabel("bro_inb");
    const doneLbl = this.freshLabel("bro_done");
    const slot = this.allocaSlot("i32", "bro_r_");
    this.emit(`store i32 0, ptr ${slot}, align 4`);
    const ok = this.fresh("bro_ok");
    this.emit(`${ok} = icmp ule i32 ${off}, ${lim}`);
    this.emitTerm(`br i1 ${ok}, label %${inbLbl}, label %${doneLbl}`);
    this.label(inbLbl);
    const ep = this.fresh("bro_ep");
    this.emit(`${ep} = getelementptr inbounds i8, ptr ${sym}, i32 ${off}`);
    if (bytes === 2) {
      const lv = this.fresh("bro_lv");
      this.emit(`${lv} = load i16, ptr ${ep}, align 1`);
      let val = lv;
      if (be) {
        const sw = this.fresh("bro_sw");
        this.emit(`${sw} = call i16 @llvm.bswap.i16(i16 ${lv})`);
        val = sw;
      }
      const z = this.fresh("bro_z");
      this.emit(`${z} = zext i16 ${val} to i32`);
      this.emit(`store i32 ${z}, ptr ${slot}, align 4`);
    } else {
      const lv = this.fresh("bro_lv");
      this.emit(`${lv} = load i32, ptr ${ep}, align 1`);
      let val = lv;
      if (be) {
        const sw = this.fresh("bro_sw");
        this.emit(`${sw} = call i32 @llvm.bswap.i32(i32 ${lv})`);
        val = sw;
      }
      this.emit(`store i32 ${val}, ptr ${slot}, align 4`);
    }
    this.emitTerm(`br label %${doneLbl}`);
    this.label(doneLbl);
    const out = this.fresh("bro_out");
    this.emit(`${out} = load i32, ptr ${slot}, align 4`);
    return out;
  }

  /** Direct i32/u32 inline endian read on `%VerinTypedBuf` (`u16be..u32le`) without f64 roundtrip. */
  private emitInlineBytesReadU32I32(obj: string, op: string, off: string): string {
    const endianMap: Record<string, { id: number; bytes: number; be: boolean }> = {
      u16be: { id: 0, bytes: 2, be: true }, u16le: { id: 1, bytes: 2, be: false },
      u32be: { id: 2, bytes: 4, be: true }, u32le: { id: 3, bytes: 4, be: false },
      u24be: { id: 6, bytes: 3, be: true }, u24le: { id: 7, bytes: 3, be: false },
    };
    const info = endianMap[op]!;
    const tag = this.fresh("bei_tag");
    const isTb = this.fresh("bei_is");
    const fastLbl = this.freshLabel("bei_fast");
    const inbLbl = this.freshLabel("bei_inb");
    const slowLbl = this.freshLabel("bei_slow");
    const doneLbl = this.freshLabel("bei_done");
    const slot = this.allocaSlot("i32", "bei_r_");
    this.emit(`store i32 0, ptr ${slot}, align 4`);
    this.emit(`${tag} = and i64 ${obj}, ${VERIN_TAG_MASK_S}`);
    this.emit(`${isTb} = icmp eq i64 ${tag}, ${VERIN_TAG_TBUF_S}`);
    this.emitTerm(`br i1 ${isTb}, label %${fastLbl}, label %${slowLbl}`);

    this.label(fastLbl);
    const raw = this.fresh("bei_raw");
    const tp = this.fresh("bei_tp");
    const lp = this.fresh("bei_lp");
    const len = this.fresh("bei_len");
    const ok1 = this.fresh("bei_ok1");
    const lim = this.fresh("bei_lim");
    const ok2 = this.fresh("bei_ok2");
    const ok = this.fresh("bei_ok");
    this.emit(`${raw} = and i64 ${obj}, 281474976710655`);
    this.emit(`${tp} = inttoptr i64 ${raw} to ptr`);
    this.emit(`${lp} = getelementptr inbounds %VerinTypedBuf, ptr ${tp}, i32 0, i32 1`);
    this.emit(`${len} = load i32, ptr ${lp}, align 4`);
    this.emit(`${ok1} = icmp uge i32 ${len}, ${info.bytes}`);
    this.emit(`${lim} = sub i32 ${len}, ${info.bytes}`);
    this.emit(`${ok2} = icmp ule i32 ${off}, ${lim}`);
    this.emit(`${ok} = and i1 ${ok1}, ${ok2}`);
    this.emitTerm(`br i1 ${ok}, label %${inbLbl}, label %${doneLbl}`);

    this.label(inbLbl);
    const dpP = this.fresh("bei_dpp");
    const dp = this.fresh("bei_dp");
    const ep = this.fresh("bei_ep");
    this.emit(`${dpP} = getelementptr inbounds %VerinTypedBuf, ptr ${tp}, i32 0, i32 7`);
    this.emit(`${dp} = load ptr, ptr ${dpP}, align 8`);
    this.emit(`${ep} = getelementptr inbounds i8, ptr ${dp}, i32 ${off}`);
    if (info.bytes === 3) {
      const ep1 = this.fresh("bei_ep1");
      const ep2 = this.fresh("bei_ep2");
      const b0 = this.fresh("bei_b0");
      const b1 = this.fresh("bei_b1");
      const b2 = this.fresh("bei_b2");
      const z0 = this.fresh("bei_z0");
      const z1 = this.fresh("bei_z1");
      const z2 = this.fresh("bei_z2");
      const s0 = this.fresh("bei_s0");
      const s1 = this.fresh("bei_s1");
      const o1 = this.fresh("bei_o1");
      const o2 = this.fresh("bei_o2");
      this.emit(`${ep1} = getelementptr inbounds i8, ptr ${ep}, i32 1`);
      this.emit(`${ep2} = getelementptr inbounds i8, ptr ${ep}, i32 2`);
      this.emit(`${b0} = load i8, ptr ${ep}, align 1`);
      this.emit(`${b1} = load i8, ptr ${ep1}, align 1`);
      this.emit(`${b2} = load i8, ptr ${ep2}, align 1`);
      this.emit(`${z0} = zext i8 ${b0} to i32`);
      this.emit(`${z1} = zext i8 ${b1} to i32`);
      this.emit(`${z2} = zext i8 ${b2} to i32`);
      if (info.be) {
        this.emit(`${s0} = shl i32 ${z0}, 16`);
        this.emit(`${s1} = shl i32 ${z1}, 8`);
        this.emit(`${o1} = or i32 ${s0}, ${s1}`);
        this.emit(`${o2} = or i32 ${o1}, ${z2}`);
      } else {
        this.emit(`${s0} = shl i32 ${z2}, 16`);
        this.emit(`${s1} = shl i32 ${z1}, 8`);
        this.emit(`${o1} = or i32 ${s0}, ${s1}`);
        this.emit(`${o2} = or i32 ${o1}, ${z0}`);
      }
      this.emit(`store i32 ${o2}, ptr ${slot}, align 4`);
      this.emitTerm(`br label %${doneLbl}`);
    } else if (info.bytes === 2) {
      const lv = this.fresh("bei_lv");
      this.emit(`${lv} = load i16, ptr ${ep}, align 1`);
      let val = lv;
      if (info.be) {
        const sw = this.fresh("bei_sw");
        this.emit(`${sw} = call i16 @llvm.bswap.i16(i16 ${lv})`);
        val = sw;
      }
      const z = this.fresh("bei_z");
      this.emit(`${z} = zext i16 ${val} to i32`);
      this.emit(`store i32 ${z}, ptr ${slot}, align 4`);
      this.emitTerm(`br label %${doneLbl}`);
    } else {
      const lv = this.fresh("bei_lv");
      this.emit(`${lv} = load i32, ptr ${ep}, align 1`);
      let val = lv;
      if (info.be) {
        const sw = this.fresh("bei_sw");
        this.emit(`${sw} = call i32 @llvm.bswap.i32(i32 ${lv})`);
        val = sw;
      }
      this.emit(`store i32 ${val}, ptr ${slot}, align 4`);
      this.emitTerm(`br label %${doneLbl}`);
    }

    this.label(slowLbl);
    const sv = this.fresh("bei_sv");
    const sv64 = this.fresh("bei_sv64");
    const sv32 = this.fresh("bei_sv32");
    this.emit(`${sv} = call double @verin_bytes_read_endian(i64 ${obj}, i32 ${info.id}, i32 ${off})`);
    this.emit(`${sv64} = fptosi double ${sv} to i64`);
    this.emit(`${sv32} = trunc i64 ${sv64} to i32`);
    this.emit(`store i32 ${sv32}, ptr ${slot}, align 4`);
    this.emitTerm(`br label %${doneLbl}`);

    this.label(doneLbl);
    const out = this.fresh("bei_out");
    this.emit(`${out} = load i32, ptr ${slot}, align 4`);
    return out;
  }

  /** Inline `bs.set(i)` / `bs.clear(i)` directly on `%VerinTypedBuf` (zero C call, enables LICM & `bts`/`btr`). */
  private emitInlineBitsetMutate(obj: string, idx: string, isSet: boolean): string {
    const tag = this.fresh("bs_tag");
    const isTb = this.fresh("bs_istb");
    const chkLbl = this.freshLabel("bs_chk");
    const doLbl = this.freshLabel("bs_do");
    const doneLbl = this.freshLabel("bs_done");
    this.emit(`${tag} = and i64 ${obj}, -281474976710656`);
    this.emit(`${isTb} = icmp eq i64 ${tag}, -562949953421312`);
    this.emitTerm(`br i1 ${isTb}, label %${chkLbl}, label %${doneLbl}`);

    this.label(chkLbl);
    const raw = this.fresh("bs_raw");
    const tp = this.fresh("bs_tp");
    const lp = this.fresh("bs_lp");
    const len = this.fresh("bs_len");
    const inb = this.fresh("bs_inb");
    this.emit(`${raw} = and i64 ${obj}, 281474976710655`);
    this.emit(`${tp} = inttoptr i64 ${raw} to ptr`);
    this.emit(`${lp} = getelementptr inbounds %VerinTypedBuf, ptr ${tp}, i32 0, i32 1`);
    this.emit(`${len} = load i32, ptr ${lp}, align 4`);
    this.emit(`${inb} = icmp ult i32 ${idx}, ${len}`);
    this.emitTerm(`br i1 ${inb}, label %${doLbl}, label %${doneLbl}`);

    this.label(doLbl);
    const dpP = this.fresh("bs_dpp");
    const dp = this.fresh("bs_dp");
    const wi = this.fresh("bs_wi");
    const wi64 = this.fresh("bs_wi64");
    const wp = this.fresh("bs_wp");
    const cur = this.fresh("bs_cur");
    const sh32 = this.fresh("bs_sh32");
    const sh = this.fresh("bs_sh");
    const bit = this.fresh("bs_bit");
    const nxt = this.fresh("bs_nxt");
    this.emit(`${dpP} = getelementptr inbounds %VerinTypedBuf, ptr ${tp}, i32 0, i32 7`);
    this.emit(`${dp} = load ptr, ptr ${dpP}, align 8`);
    this.emit(`${wi} = lshr i32 ${idx}, 6`);
    this.emit(`${wi64} = zext i32 ${wi} to i64`);
    this.emit(`${wp} = getelementptr inbounds i64, ptr ${dp}, i64 ${wi64}`);
    this.emit(`${cur} = load i64, ptr ${wp}, align 8`);
    this.emit(`${sh32} = and i32 ${idx}, 63`);
    this.emit(`${sh} = zext i32 ${sh32} to i64`);
    this.emit(`${bit} = shl i64 1, ${sh}`);
    if (isSet) {
      this.emit(`${nxt} = or i64 ${cur}, ${bit}`);
    } else {
      const inv = this.fresh("bs_inv");
      this.emit(`${inv} = xor i64 ${bit}, -1`);
      this.emit(`${nxt} = and i64 ${cur}, ${inv}`);
    }
    this.emit(`store i64 ${nxt}, ptr ${wp}, align 8`);
    this.emitTerm(`br label %${doneLbl}`);

    this.label(doneLbl);
    return obj;
  }

  /** Inline `bs.test(i)` directly on `%VerinTypedBuf` returning `i1` (zero C call, enables LICM & `bt`). */
  private emitInlineBitsetTest(obj: string, idx: string): string {
    const slot = this.allocaSlot("i1", "bst_r_");
    this.emit(`store i1 false, ptr ${slot}, align 1`);
    const tag = this.fresh("bst_tag");
    const isTb = this.fresh("bst_istb");
    const chkLbl = this.freshLabel("bst_chk");
    const doLbl = this.freshLabel("bst_do");
    const doneLbl = this.freshLabel("bst_done");
    this.emit(`${tag} = and i64 ${obj}, -281474976710656`);
    this.emit(`${isTb} = icmp eq i64 ${tag}, -562949953421312`);
    this.emitTerm(`br i1 ${isTb}, label %${chkLbl}, label %${doneLbl}`);

    this.label(chkLbl);
    const raw = this.fresh("bst_raw");
    const tp = this.fresh("bst_tp");
    const lp = this.fresh("bst_lp");
    const len = this.fresh("bst_len");
    const inb = this.fresh("bst_inb");
    this.emit(`${raw} = and i64 ${obj}, 281474976710655`);
    this.emit(`${tp} = inttoptr i64 ${raw} to ptr`);
    this.emit(`${lp} = getelementptr inbounds %VerinTypedBuf, ptr ${tp}, i32 0, i32 1`);
    this.emit(`${len} = load i32, ptr ${lp}, align 4`);
    this.emit(`${inb} = icmp ult i32 ${idx}, ${len}`);
    this.emitTerm(`br i1 ${inb}, label %${doLbl}, label %${doneLbl}`);

    this.label(doLbl);
    const dpP = this.fresh("bst_dpp");
    const dp = this.fresh("bst_dp");
    const wi = this.fresh("bst_wi");
    const wi64 = this.fresh("bst_wi64");
    const wp = this.fresh("bst_wp");
    const cur = this.fresh("bst_cur");
    const sh32 = this.fresh("bst_sh32");
    const sh = this.fresh("bst_sh");
    const shr = this.fresh("bst_shr");
    const bit = this.fresh("bst_bit");
    this.emit(`${dpP} = getelementptr inbounds %VerinTypedBuf, ptr ${tp}, i32 0, i32 7`);
    this.emit(`${dp} = load ptr, ptr ${dpP}, align 8`);
    this.emit(`${wi} = lshr i32 ${idx}, 6`);
    this.emit(`${wi64} = zext i32 ${wi} to i64`);
    this.emit(`${wp} = getelementptr inbounds i64, ptr ${dp}, i64 ${wi64}`);
    this.emit(`${cur} = load i64, ptr ${wp}, align 8`);
    this.emit(`${sh32} = and i32 ${idx}, 63`);
    this.emit(`${sh} = zext i32 ${sh32} to i64`);
    this.emit(`${shr} = lshr i64 ${cur}, ${sh}`);
    this.emit(`${bit} = trunc i64 ${shr} to i1`);
    this.emit(`store i1 ${bit}, ptr ${slot}, align 1`);
    this.emitTerm(`br label %${doneLbl}`);

    this.label(doneLbl);
    const res = this.fresh("bst_res");
    this.emit(`${res} = load i1, ptr ${slot}, align 1`);
    return res;
  }

  private resolveHoistedTbufPtrLen(targetExpr: Expr): { dpReg: string; lenReg: string } | undefined {
    if (targetExpr.kind !== "ident") return undefined;
    const ht = this.hoistedTbufParams.get(targetExpr.name);
    if (ht) return ht;
    const hlt = this.hoistedLocalTbufs.get(targetExpr.name);
    if (hlt) {
      const dpReg = this.fresh("hlt_dp");
      const lenReg = this.fresh("hlt_len");
      this.emit(`${dpReg} = load ptr, ptr ${hlt.dpSlot}, align 8`);
      this.emit(`${lenReg} = load i32, ptr ${hlt.lenSlot}, align 4`);
      return { dpReg, lenReg };
    }
    return undefined;
  }

  /** Ranks 1 & 8 / Cycle 70: Inline `%VerinTypedBuf` element load directly to `double` using hoisted `(dp, len)` & native `i64` GEP. */
  private emitInlineTbufGetF64(obj: string, idx64: string, elemType: string, hoisted?: { dpReg: string; lenReg: string }): string {
    const inb = this.fresh("tg_ok");
    const inbLbl = this.freshLabel("tg_inb");
    const doneLbl = this.freshLabel("tg_done");
    const slot = this.allocaSlot("double", "tg_r_");
    this.emit(`store double 0.0, ptr ${slot}, align 8`);
    let tp = "";
    let len: string;
    if (hoisted) {
      len = hoisted.lenReg;
    } else {
      const raw = this.fresh("tg_raw");
      tp = this.fresh("tg_tp");
      const lp = this.fresh("tg_lp");
      len = this.fresh("tg_len");
      const lenMd = isOptBetEnabled("str_len_nonneg_range", true) ? ", !range !0" : "";
      this.emit(`${raw} = and i64 ${obj}, 281474976710655`);
      this.emit(`${tp} = inttoptr i64 ${raw} to ptr`);
      this.emit(`${lp} = getelementptr inbounds %VerinTypedBuf, ptr ${tp}, i32 0, i32 1`);
      this.emit(`${len} = load i32, ptr ${lp}, align 4${lenMd}`);
    }
    const len64 = this.fresh("tg_l64");
    this.emit(`${len64} = zext i32 ${len} to i64`);
    this.emit(`${inb} = icmp ult i64 ${idx64}, ${len64}`);
    this.emitTerm(`br i1 ${inb}, label %${inbLbl}, label %${doneLbl}`);

    this.label(inbLbl);
    let dp: string;
    if (hoisted) {
      dp = hoisted.dpReg;
    } else {
      const dpP = this.fresh("tg_dpp");
      dp = this.fresh("tg_dp");
      this.emit(`${dpP} = getelementptr inbounds %VerinTypedBuf, ptr ${tp}, i32 0, i32 7`);
      this.emit(`${dp} = load ptr, ptr ${dpP}, align 8`);
    }
    const ep = this.fresh("tg_ep");
    const lv = this.fresh("tg_lv");
    const dv = this.fresh("tg_dv");
    const irMap: Record<string, { ty: string; align: number; conv: string }> = {
      u8: { ty: "i8", align: 1, conv: "uitofp" }, i8: { ty: "i8", align: 1, conv: "sitofp" },
      u16: { ty: "i16", align: 2, conv: "uitofp" }, i16: { ty: "i16", align: 2, conv: "sitofp" },
      u32: { ty: "i32", align: 4, conv: "uitofp" }, i32: { ty: "i32", align: 4, conv: "sitofp" },
      u64: { ty: "i64", align: 8, conv: "uitofp" }, i64: { ty: "i64", align: 8, conv: "sitofp" },
      f32: { ty: "float", align: 4, conv: "fpext" }, f64: { ty: "double", align: 8, conv: "" },
    };
    const spec = irMap[elemType] ?? irMap.i32;
    this.emit(`${ep} = getelementptr inbounds ${spec.ty}, ptr ${dp}, i64 ${idx64}`);
    this.emit(`${lv} = load ${spec.ty}, ptr ${ep}, align ${spec.align}`);
    if (spec.conv) {
      this.emit(`${dv} = ${spec.conv} ${spec.ty} ${lv} to double`);
      this.emit(`store double ${dv}, ptr ${slot}, align 8`);
    } else {
      this.emit(`store double ${lv}, ptr ${slot}, align 8`);
    }
    this.emitTerm(`br label %${doneLbl}`);

    this.label(doneLbl);
    const out = this.fresh("tg_out");
    this.emit(`${out} = load double, ptr ${slot}, align 8`);
    return out;
  }

  /** Ranks 1 & 8 / Cycle 70: Inline `%VerinTypedBuf` element store directly from `double` using hoisted `(dp, len)` & native `i64` GEP. */
  private emitInlineTbufSetF64(obj: string, idx64: string, valD: string, elemType: string, hoisted?: { dpReg: string; lenReg: string }): void {
    const inb = this.fresh("ts_ok");
    const inbLbl = this.freshLabel("ts_inb");
    const doneLbl = this.freshLabel("ts_done");
    let tp = "";
    let len: string;
    if (hoisted) {
      len = hoisted.lenReg;
    } else {
      const raw = this.fresh("ts_raw");
      tp = this.fresh("ts_tp");
      const lp = this.fresh("ts_lp");
      len = this.fresh("ts_len");
      const lenMd = isOptBetEnabled("str_len_nonneg_range", true) ? ", !range !0" : "";
      this.emit(`${raw} = and i64 ${obj}, 281474976710655`);
      this.emit(`${tp} = inttoptr i64 ${raw} to ptr`);
      this.emit(`${lp} = getelementptr inbounds %VerinTypedBuf, ptr ${tp}, i32 0, i32 1`);
      this.emit(`${len} = load i32, ptr ${lp}, align 4${lenMd}`);
    }
    const len64 = this.fresh("ts_l64");
    this.emit(`${len64} = zext i32 ${len} to i64`);
    this.emit(`${inb} = icmp ult i64 ${idx64}, ${len64}`);
    this.emitTerm(`br i1 ${inb}, label %${inbLbl}, label %${doneLbl}`);

    this.label(inbLbl);
    let dp: string;
    if (hoisted) {
      dp = hoisted.dpReg;
    } else {
      const dpP = this.fresh("ts_dpp");
      dp = this.fresh("ts_dp");
      this.emit(`${dpP} = getelementptr inbounds %VerinTypedBuf, ptr ${tp}, i32 0, i32 7`);
      this.emit(`${dp} = load ptr, ptr ${dpP}, align 8`);
    }
    const ep = this.fresh("ts_ep");
    if (elemType === "f64") {
      this.emit(`${ep} = getelementptr inbounds double, ptr ${dp}, i64 ${idx64}`);
      this.emit(`store double ${valD}, ptr ${ep}, align 8`);
    } else if (elemType === "f32") {
      const fv = this.fresh("ts_f32");
      this.emit(`${fv} = fptrunc double ${valD} to float`);
      this.emit(`${ep} = getelementptr inbounds float, ptr ${dp}, i64 ${idx64}`);
      this.emit(`store float ${fv}, ptr ${ep}, align 4`);
    } else if (elemType === "i64" || elemType === "u64") {
      const iv = this.fresh("ts_i64");
      this.emit(`${iv} = ${elemType === "u64" ? "fptoui" : "fptosi"} double ${valD} to i64`);
      this.emit(`${ep} = getelementptr inbounds i64, ptr ${dp}, i64 ${idx64}`);
      this.emit(`store i64 ${iv}, ptr ${ep}, align 8`);
    } else {
      const iv64 = this.fresh("ts_i64");
      this.emit(`${iv64} = fptosi double ${valD} to i64`);
      const irTy = (elemType === "u8" || elemType === "i8") ? "i8" : (elemType === "u16" || elemType === "i16") ? "i16" : "i32";
      const align = irTy === "i8" ? 1 : irTy === "i16" ? 2 : 4;
      const tr = this.fresh("ts_tr");
      this.emit(`${tr} = trunc i64 ${iv64} to ${irTy}`);
      this.emit(`${ep} = getelementptr inbounds ${irTy}, ptr ${dp}, i64 ${idx64}`);
      this.emit(`store ${irTy} ${tr}, ptr ${ep}, align ${align}`);
    }
    this.emitTerm(`br label %${doneLbl}`);
    this.label(doneLbl);
  }

  /** Cycle 59 / Cycle 70: Inline `%VerinTypedBuf` integer element load directly to `i64` using hoisted `(dp, len)` & native `i64` GEP. */
  private emitInlineTbufGetI64(obj: string, idx64: string, elemType: string, hoisted?: { dpReg: string; lenReg: string }): string {
    if (!hoisted && this.autoStructs) {
      const normTy = (elemType === "u8" || elemType === "i8" || elemType === "u16" || elemType === "i16" || elemType === "u32" || elemType === "i32" || elemType === "i64" || elemType === "u64") ? elemType : "i32";
      const sym = `@verin_tbuf_get_${normTy}_fast`;
      if (!this.autoStructs.inlineHelpers.has(sym)) {
        const lenMd = isOptBetEnabled("str_len_nonneg_range", true) ? ", !range !0" : "";
        let loadLines: string[];
        if (normTy === "i64" || normTy === "u64") {
          loadLines = [
            `  %ep = getelementptr inbounds i64, ptr %dp, i64 %idx`,
            `  %lv = load i64, ptr %ep, align 8`,
            `  ret i64 %lv`,
          ];
        } else {
          const irMap: Record<string, { ty: string; align: number; ext: "zext" | "sext" }> = {
            u8: { ty: "i8", align: 1, ext: "zext" }, i8: { ty: "i8", align: 1, ext: "sext" },
            u16: { ty: "i16", align: 2, ext: "zext" }, i16: { ty: "i16", align: 2, ext: "sext" },
            u32: { ty: "i32", align: 4, ext: "zext" }, i32: { ty: "i32", align: 4, ext: "sext" },
          };
          const spec = irMap[normTy]!;
          loadLines = [
            `  %ep = getelementptr inbounds ${spec.ty}, ptr %dp, i64 %idx`,
            `  %lv = load ${spec.ty}, ptr %ep, align ${spec.align}`,
            `  %iv = ${spec.ext} ${spec.ty} %lv to i64`,
            `  ret i64 %iv`,
          ];
        }
        this.autoStructs.inlineHelpers.set(
          sym,
          [
            `define internal fastcc i64 ${sym}(i64 %obj, i64 %idx) inlinehint {`,
            `entry:`,
            `  %raw = and i64 %obj, 281474976710655`,
            `  %tp = inttoptr i64 %raw to ptr`,
            `  %lp = getelementptr inbounds %VerinTypedBuf, ptr %tp, i32 0, i32 1`,
            `  %len = load i32, ptr %lp, align 4${lenMd}`,
            `  %len64 = zext i32 %len to i64`,
            `  %ok = icmp ult i64 %idx, %len64`,
            `  br i1 %ok, label %inb, label %oob`,
            `inb:`,
            `  %dpp = getelementptr inbounds %VerinTypedBuf, ptr %tp, i32 0, i32 7`,
            `  %dp = load ptr, ptr %dpp, align 8`,
            ...loadLines,
            `oob:`,
            `  ret i64 0`,
            `}`,
          ].join("\n"),
        );
      }
      const out = this.fresh("tgi_out");
      this.emit(`${out} = call fastcc i64 ${sym}(i64 ${obj}, i64 ${idx64})`);
      return out;
    }
    const inb = this.fresh("tgi_ok");
    const inbLbl = this.freshLabel("tgi_inb");
    const doneLbl = this.freshLabel("tgi_done");
    const slot = this.allocaSlot("i64", "tgi_r_");
    this.emit(`store i64 0, ptr ${slot}, align 8`);
    let tp = "";
    let len: string;
    if (hoisted) {
      len = hoisted.lenReg;
    } else {
      const raw = this.fresh("tgi_raw");
      tp = this.fresh("tgi_tp");
      const lp = this.fresh("tgi_lp");
      len = this.fresh("tgi_len");
      const lenMd = isOptBetEnabled("str_len_nonneg_range", true) ? ", !range !0" : "";
      this.emit(`${raw} = and i64 ${obj}, 281474976710655`);
      this.emit(`${tp} = inttoptr i64 ${raw} to ptr`);
      this.emit(`${lp} = getelementptr inbounds %VerinTypedBuf, ptr ${tp}, i32 0, i32 1`);
      this.emit(`${len} = load i32, ptr ${lp}, align 4${lenMd}`);
    }
    const len64 = this.fresh("tgi_l64");
    this.emit(`${len64} = zext i32 ${len} to i64`);
    this.emit(`${inb} = icmp ult i64 ${idx64}, ${len64}`);
    this.emitTerm(`br i1 ${inb}, label %${inbLbl}, label %${doneLbl}`);

    this.label(inbLbl);
    let dp: string;
    if (hoisted) {
      dp = hoisted.dpReg;
    } else {
      const dpP = this.fresh("tgi_dpp");
      dp = this.fresh("tgi_dp");
      this.emit(`${dpP} = getelementptr inbounds %VerinTypedBuf, ptr ${tp}, i32 0, i32 7`);
      this.emit(`${dp} = load ptr, ptr ${dpP}, align 8`);
    }
    const ep = this.fresh("tgi_ep");
    if (elemType === "i64" || elemType === "u64") {
      const lv = this.fresh("tgi_lv");
      this.emit(`${ep} = getelementptr inbounds i64, ptr ${dp}, i64 ${idx64}`);
      this.emit(`${lv} = load i64, ptr ${ep}, align 8`);
      this.emit(`store i64 ${lv}, ptr ${slot}, align 8`);
    } else {
      const lv = this.fresh("tgi_lv");
      const iv = this.fresh("tgi_iv");
      const irMap: Record<string, { ty: string; align: number; ext: "zext" | "sext" }> = {
        u8: { ty: "i8", align: 1, ext: "zext" }, i8: { ty: "i8", align: 1, ext: "sext" },
        u16: { ty: "i16", align: 2, ext: "zext" }, i16: { ty: "i16", align: 2, ext: "sext" },
        u32: { ty: "i32", align: 4, ext: "zext" }, i32: { ty: "i32", align: 4, ext: "sext" },
      };
      const spec = irMap[elemType] ?? irMap.i32;
      this.emit(`${ep} = getelementptr inbounds ${spec.ty}, ptr ${dp}, i64 ${idx64}`);
      this.emit(`${lv} = load ${spec.ty}, ptr ${ep}, align ${spec.align}`);
      this.emit(`${iv} = ${spec.ext} ${spec.ty} ${lv} to i64`);
      this.emit(`store i64 ${iv}, ptr ${slot}, align 8`);
    }
    this.emitTerm(`br label %${doneLbl}`);

    this.label(doneLbl);
    const out = this.fresh("tgi_out");
    this.emit(`${out} = load i64, ptr ${slot}, align 8`);
    return out;
  }

  /** Cycle 59 / Cycle 70: Inline `%VerinTypedBuf` integer element store directly from `i64` using hoisted `(dp, len)` & native `i64` GEP. */
  private emitInlineTbufSetI64(obj: string, idx64: string, valI64: string, elemType: string, hoisted?: { dpReg: string; lenReg: string }): void {
    if (!hoisted && this.autoStructs) {
      const normTy = (elemType === "u8" || elemType === "i8" || elemType === "u16" || elemType === "i16" || elemType === "u32" || elemType === "i32" || elemType === "i64" || elemType === "u64") ? elemType : "i32";
      const sym = `@verin_tbuf_set_${normTy}_fast`;
      if (!this.autoStructs.inlineHelpers.has(sym)) {
        const lenMd = isOptBetEnabled("str_len_nonneg_range", true) ? ", !range !0" : "";
        let storeLines: string[];
        if (normTy === "i64" || normTy === "u64") {
          storeLines = [
            `  %ep = getelementptr inbounds i64, ptr %dp, i64 %idx`,
            `  store i64 %v, ptr %ep, align 8`,
          ];
        } else {
          const irTy = (normTy === "u8" || normTy === "i8") ? "i8" : (normTy === "u16" || normTy === "i16") ? "i16" : "i32";
          const align = irTy === "i8" ? 1 : irTy === "i16" ? 2 : 4;
          storeLines = [
            `  %tr = trunc i64 %v to ${irTy}`,
            `  %ep = getelementptr inbounds ${irTy}, ptr %dp, i64 %idx`,
            `  store ${irTy} %tr, ptr %ep, align ${align}`,
          ];
        }
        this.autoStructs.inlineHelpers.set(
          sym,
          [
            `define internal fastcc void ${sym}(i64 %obj, i64 %idx, i64 %v) inlinehint {`,
            `entry:`,
            `  %raw = and i64 %obj, 281474976710655`,
            `  %tp = inttoptr i64 %raw to ptr`,
            `  %lp = getelementptr inbounds %VerinTypedBuf, ptr %tp, i32 0, i32 1`,
            `  %len = load i32, ptr %lp, align 4${lenMd}`,
            `  %len64 = zext i32 %len to i64`,
            `  %ok = icmp ult i64 %idx, %len64`,
            `  br i1 %ok, label %inb, label %done`,
            `inb:`,
            `  %dpp = getelementptr inbounds %VerinTypedBuf, ptr %tp, i32 0, i32 7`,
            `  %dp = load ptr, ptr %dpp, align 8`,
            ...storeLines,
            `  br label %done`,
            `done:`,
            `  ret void`,
            `}`,
          ].join("\n"),
        );
      }
      this.emit(`call fastcc void ${sym}(i64 ${obj}, i64 ${idx64}, i64 ${valI64})`);
      return;
    }
    const inb = this.fresh("tsi_ok");
    const inbLbl = this.freshLabel("tsi_inb");
    const doneLbl = this.freshLabel("tsi_done");
    let tp = "";
    let len: string;
    if (hoisted) {
      len = hoisted.lenReg;
    } else {
      const raw = this.fresh("tsi_raw");
      tp = this.fresh("tsi_tp");
      const lp = this.fresh("tsi_lp");
      len = this.fresh("tsi_len");
      const lenMd = isOptBetEnabled("str_len_nonneg_range", true) ? ", !range !0" : "";
      this.emit(`${raw} = and i64 ${obj}, 281474976710655`);
      this.emit(`${tp} = inttoptr i64 ${raw} to ptr`);
      this.emit(`${lp} = getelementptr inbounds %VerinTypedBuf, ptr ${tp}, i32 0, i32 1`);
      this.emit(`${len} = load i32, ptr ${lp}, align 4${lenMd}`);
    }
    const len64 = this.fresh("tsi_l64");
    this.emit(`${len64} = zext i32 ${len} to i64`);
    this.emit(`${inb} = icmp ult i64 ${idx64}, ${len64}`);
    this.emitTerm(`br i1 ${inb}, label %${inbLbl}, label %${doneLbl}`);

    this.label(inbLbl);
    let dp: string;
    if (hoisted) {
      dp = hoisted.dpReg;
    } else {
      const dpP = this.fresh("tsi_dpp");
      dp = this.fresh("tsi_dp");
      this.emit(`${dpP} = getelementptr inbounds %VerinTypedBuf, ptr ${tp}, i32 0, i32 7`);
      this.emit(`${dp} = load ptr, ptr ${dpP}, align 8`);
    }
    const ep = this.fresh("tsi_ep");
    if (elemType === "i64" || elemType === "u64") {
      this.emit(`${ep} = getelementptr inbounds i64, ptr ${dp}, i64 ${idx64}`);
      this.emit(`store i64 ${valI64}, ptr ${ep}, align 8`);
    } else {
      const irTy = (elemType === "u8" || elemType === "i8") ? "i8" : (elemType === "u16" || elemType === "i16") ? "i16" : "i32";
      const align = irTy === "i8" ? 1 : irTy === "i16" ? 2 : 4;
      const tr = this.fresh("tsi_tr");
      this.emit(`${tr} = trunc i64 ${valI64} to ${irTy}`);
      this.emit(`${ep} = getelementptr inbounds ${irTy}, ptr ${dp}, i64 ${idx64}`);
      this.emit(`store ${irTy} ${tr}, ptr ${ep}, align ${align}`);
    }
    this.emitTerm(`br label %${doneLbl}`);
    this.label(doneLbl);
  }

  private static readonly CONST_NUM_REGEX_MAP: ReadonlyMap<string, number> = new Map([
    ["^[0-9]+$", 0],
    ["^-?[0-9]+$", 1],
    ["^[+-]?[0-9]+$", 2],
    ["^(0|[1-9][0-9]*)$", 3],
    ["^-?(0|[1-9][0-9]*)$", 4],
    ["^-?(0|[1-9][0-9]*)\\.[0-9]+$", 5],
    ["^-?(0|[1-9][0-9]*)(\\.[0-9]+)?$", 6],
    ["^[+-]?[0-9]+\\.[0-9]+$", 7],
    ["^[0-9]+(\\.[0-9]+)?$", 8],
  ]);

  private static parseConstAsciiCharClass(
    pat: string,
  ): { reqNonEmpty: boolean; lo64: bigint; hi64: bigint; nonAsciiOk: boolean; singleRange?: [number, number] } | null {
    if (pat.length < 5 || pat[0] !== "^" || pat[1] !== "[" || pat[pat.length - 1] !== "$") return null;
    const q = pat[pat.length - 2];
    if (q !== "+" && q !== "*") return null;
    if (pat[pat.length - 3] !== "]") return null;
    let i = 2;
    const end = pat.length - 3;
    let negate = false;
    if (i < end && pat[i] === "^") {
      negate = true;
      i++;
    }
    let lo64 = 0n;
    let hi64 = 0n;
    const setBit = (c: number) => {
      if (c < 0 || c > 127) return false;
      if (c < 64) lo64 |= 1n << BigInt(c);
      else hi64 |= 1n << BigInt(c - 64);
      return true;
    };
    const readAtom = (): number | null => {
      const ch = pat.charCodeAt(i);
      if (ch > 127) return null;
      if (ch === 92 /* \ */) {
        if (i + 1 >= end) return null;
        const nx = pat[i + 1];
        if (nx === "x" && i + 3 < end) {
          const v = parseInt(pat.slice(i + 2, i + 4), 16);
          if (Number.isNaN(v) || v > 127) return null;
          i += 4;
          return v;
        }
        if ("dwsDWSu".includes(nx)) return null;
        i += 2;
        return nx.charCodeAt(0);
      }
      i++;
      return ch;
    };
    const ranges: Array<[number, number]> = [];
    while (i < end) {
      const a = readAtom();
      if (a === null) return null;
      if (i + 1 < end && pat[i] === "-") {
        i++;
        const b = readAtom();
        if (b === null || b < a) return null;
        ranges.push([a, b]);
        for (let c = a; c <= b; c++) setBit(c);
      } else {
        ranges.push([a, a]);
        setBit(a);
      }
    }
    if (negate) {
      lo64 = ~lo64 & ((1n << 64n) - 1n);
      hi64 = ~hi64 & ((1n << 64n) - 1n);
    }
    const singleRange = !negate && ranges.length === 1 ? ranges[0] : undefined;
    return { reqNonEmpty: q === "+", lo64, hi64, nonAsciiOk: negate, singleRange };
  }

  /** Cycle 70 Bet (`inline_const_regex`): inline anchored ASCII charclass loops & zero-regexec numeric regexes. */
  private tryEmitConstRegexMatchI1(objExpr: Expr, preEmittedObj: string | null, patExpr: Expr): string | null {
    if (!isOptBetEnabled("inline_const_regex", true)) return null;
    if (patExpr.kind !== "str") return null;
    const pat = patExpr.value;
    const numKind = LlvmFnBuilder.CONST_NUM_REGEX_MAP.get(pat);
    if (numKind !== undefined && numKind !== 0) {
      const obj = preEmittedObj ?? this.emitExpr(objExpr);
      const c = this.fresh("mn");
      const b = this.fresh("mnb");
      this.emit(`${c} = call i32 @verin_str_match_num(ptr %m, i64 ${obj}, i32 ${numKind})`);
      this.emit(`${b} = icmp ne i32 ${c}, 0`);
      return b;
    }
    const cc = LlvmFnBuilder.parseConstAsciiCharClass(pat);
    if (!cc) return null;
    const resSlot = this.allocaSlot("i1", "rm_res_");
    const idxSlot = this.allocaSlot("i32", "rm_i_");
    const hoisted =
      preEmittedObj === null && objExpr.kind === "ident" ? this.hoistedStrParams.get(objExpr.name) : undefined;
    const fastLbl = this.freshLabel("rm_fast");
    const slowLbl = this.freshLabel("rm_slow");
    const loopLbl = this.freshLabel("rm_loop");
    const bodyLbl = this.freshLabel("rm_body");
    const doneLbl = this.freshLabel("rm_done");

    let objVal: string | null = preEmittedObj;
    let dpReg: string;
    let lenReg: string;
    if (hoisted) {
      const expStr = this.fresh("rm_es");
      this.emit(`${expStr} = call i1 @llvm.expect.i1(i1 ${hoisted.isStrReg}, i1 true)`);
      this.emitTerm(`br i1 ${expStr}, label %${fastLbl}, label %${slowLbl}`);
      this.label(fastLbl);
      dpReg = hoisted.dpReg;
      lenReg = hoisted.lenReg;
    } else {
      objVal = objVal ?? this.emitExpr(objExpr);
      const tag = this.fresh("rm_tag");
      const isStr = this.fresh("rm_is");
      const expStr = this.fresh("rm_es");
      this.emit(`${tag} = and i64 ${objVal}, -281474976710656`);
      this.emit(`${isStr} = icmp eq i64 ${tag}, -1688849860263936`);
      this.emit(`${expStr} = call i1 @llvm.expect.i1(i1 ${isStr}, i1 true)`);
      this.emitTerm(`br i1 ${expStr}, label %${fastLbl}, label %${slowLbl}`);
      this.label(fastLbl);
      const raw = this.fresh("rm_raw");
      const sp = this.fresh("rm_sp");
      const lp = this.fresh("rm_lp");
      const dpp = this.fresh("rm_dpp");
      lenReg = this.fresh("rm_len");
      dpReg = this.fresh("rm_dp");
      this.emit(`${raw} = and i64 ${objVal}, 281474976710655`);
      this.emit(`${sp} = inttoptr i64 ${raw} to ptr`);
      this.emit(`${lp} = getelementptr inbounds %VerinStr, ptr ${sp}, i32 0, i32 1`);
      this.emit(`${lenReg} = load i32, ptr ${lp}, align 4`);
      this.emit(`${dpp} = getelementptr inbounds %VerinStr, ptr ${sp}, i32 0, i32 4`);
      this.emit(`${dpReg} = load ptr, ptr ${dpp}, align 8`);
    }

    if (cc.reqNonEmpty) {
      const empty = this.fresh("rm_emp");
      const nonEmptyLbl = this.freshLabel("rm_ne");
      this.emit(`${empty} = icmp eq i32 ${lenReg}, 0`);
      this.emit(`store i1 false, ptr ${resSlot}, align 1`);
      this.emitTerm(`br i1 ${empty}, label %${doneLbl}, label %${nonEmptyLbl}`);
      this.label(nonEmptyLbl);
    }
    this.emit(`store i32 0, ptr ${idxSlot}, align 4`);
    this.emitTerm(`br label %${loopLbl}`);

    this.label(loopLbl);
    const cur = this.fresh("rm_cur");
    const more = this.fresh("rm_more");
    this.emit(`${cur} = load i32, ptr ${idxSlot}, align 4`);
    this.emit(`${more} = icmp ult i32 ${cur}, ${lenReg}`);
    const okLbl = this.freshLabel("rm_ok");
    this.emitTerm(`br i1 ${more}, label %${bodyLbl}, label %${okLbl}`);

    this.label(bodyLbl);
    const bp = this.fresh("rm_bp");
    const ch = this.fresh("rm_ch");
    this.emit(`${bp} = getelementptr inbounds i8, ptr ${dpReg}, i32 ${cur}`);
    this.emit(`${ch} = load i8, ptr ${bp}, align 1`);
    let okByte: string;
    if (cc.singleRange) {
      const [lo, hi] = cc.singleRange;
      if (lo === hi) {
        okByte = this.fresh("rm_eq");
        this.emit(`${okByte} = icmp eq i8 ${ch}, ${lo}`);
      } else {
        const sub = this.fresh("rm_sub");
        okByte = this.fresh("rm_rng");
        this.emit(`${sub} = sub i8 ${ch}, ${lo}`);
        this.emit(`${okByte} = icmp ule i8 ${sub}, ${hi - lo}`);
      }
    } else {
      const c64 = this.fresh("rm_c64");
      const shAmt = this.fresh("rm_sha");
      const isLo = this.fresh("rm_islo");
      const isAscii = this.fresh("rm_isasc");
      const shLo = this.fresh("rm_shlo");
      const shHi = this.fresh("rm_shhi");
      const maskSel = this.fresh("rm_msel");
      const bit = this.fresh("rm_bit");
      const bitOk = this.fresh("rm_bok");
      this.emit(`${c64} = zext i8 ${ch} to i64`);
      this.emit(`${shAmt} = and i64 ${c64}, 63`);
      this.emit(`${isLo} = icmp ult i64 ${c64}, 64`);
      this.emit(`${isAscii} = icmp ult i64 ${c64}, 128`);
      this.emit(`${shLo} = lshr i64 ${cc.lo64.toString()}, ${shAmt}`);
      this.emit(`${shHi} = lshr i64 ${cc.hi64.toString()}, ${shAmt}`);
      this.emit(`${maskSel} = select i1 ${isLo}, i64 ${shLo}, i64 ${shHi}`);
      this.emit(`${bit} = and i64 ${maskSel}, 1`);
      this.emit(`${bitOk} = icmp ne i64 ${bit}, 0`);
      okByte = this.fresh("rm_okb");
      this.emit(`${okByte} = select i1 ${isAscii}, i1 ${bitOk}, i1 ${cc.nonAsciiOk ? "true" : "false"}`);
    }
    const nxtLbl = this.freshLabel("rm_nxt");
    const failLbl = this.freshLabel("rm_fail");
    this.emitTerm(`br i1 ${okByte}, label %${nxtLbl}, label %${failLbl}`);

    this.label(nxtLbl);
    const nxt = this.fresh("rm_inc");
    this.emit(`${nxt} = add nuw i32 ${cur}, 1`);
    this.emit(`store i32 ${nxt}, ptr ${idxSlot}, align 4`);
    this.emitTerm(`br label %${loopLbl}`);

    this.label(failLbl);
    this.emit(`store i1 false, ptr ${resSlot}, align 1`);
    this.emitTerm(`br label %${doneLbl}`);

    this.label(okLbl);
    this.emit(`store i1 true, ptr ${resSlot}, align 1`);
    this.emitTerm(`br label %${doneLbl}`);

    this.label(slowLbl);
    const slowObj = hoisted ? hoisted.valReg : objVal!;
    if (numKind === 0) {
      const sc = this.fresh("rm_sc");
      const sb = this.fresh("rm_sb");
      this.emit(`${sc} = call i32 @verin_str_match_num(ptr %m, i64 ${slowObj}, i32 0)`);
      this.emit(`${sb} = icmp ne i32 ${sc}, 0`);
      this.emit(`store i1 ${sb}, ptr ${resSlot}, align 1`);
    } else {
      const patV = this.emitStrLit(pat);
      const sc = this.fresh("rm_sc");
      const sb = this.fresh("rm_sb");
      this.emit(`${sc} = call i32 @verin_str_matches(ptr %m, i64 ${slowObj}, i64 ${patV})`);
      this.emit(`${sb} = icmp ne i32 ${sc}, 0`);
      this.emit(`store i1 ${sb}, ptr ${resSlot}, align 1`);
    }
    this.emitTerm(`br label %${doneLbl}`);

    this.label(doneLbl);
    const out = this.fresh("rm_out");
    this.emit(`${out} = load i1, ptr ${resSlot}, align 1`);
    return out;
  }

  /** Cycle 64 Bet (`inline_tbuf_push`): Inline `%VerinTypedBuf` push on known numeric typed arrays (zero boxing / zero C call on fast path!). */
  private emitInlineTbufPush(obj: string, argExpr: Expr, elemType: string): void {
    const useI64 =
      (LlvmFnBuilder.INT_TBUF_ELEMS.has(elemType) || elemType === "i64" || elemType === "u64") &&
      this.isKnownI64Expr(argExpr);
    const valReg = useI64 ? this.emitI64Expr(argExpr) : this.emitNumExpr(argExpr);
    if (this.autoStructs) {
      const sym = `@verin_tbuf_push_${useI64 ? "i64" : "f64"}_${elemType}_fast`;
      if (!this.autoStructs.inlineHelpers.has(sym)) {
        const valTy = useI64 ? "i64" : "double";
        let storeLines: string[];
        if (useI64) {
          if (elemType === "i64" || elemType === "u64") {
            storeLines = [
              `  %ep = getelementptr inbounds i64, ptr %dp, i32 %len`,
              `  store i64 %v, ptr %ep, align 8`,
            ];
          } else {
            const irTy = (elemType === "u8" || elemType === "i8") ? "i8" : (elemType === "u16" || elemType === "i16") ? "i16" : "i32";
            const align = irTy === "i8" ? 1 : irTy === "i16" ? 2 : 4;
            storeLines = [
              `  %tr = trunc i64 %v to ${irTy}`,
              `  %ep = getelementptr inbounds ${irTy}, ptr %dp, i32 %len`,
              `  store ${irTy} %tr, ptr %ep, align ${align}`,
            ];
          }
        } else if (elemType === "f64") {
          storeLines = [
            `  %ep = getelementptr inbounds double, ptr %dp, i32 %len`,
            `  store double %v, ptr %ep, align 8`,
          ];
        } else if (elemType === "f32") {
          storeLines = [
            `  %fv = fptrunc double %v to float`,
            `  %ep = getelementptr inbounds float, ptr %dp, i32 %len`,
            `  store float %fv, ptr %ep, align 4`,
          ];
        } else if (elemType === "i64" || elemType === "u64") {
          storeLines = [
            `  %iv = ${elemType === "u64" ? "fptoui" : "fptosi"} double %v to i64`,
            `  %ep = getelementptr inbounds i64, ptr %dp, i32 %len`,
            `  store i64 %iv, ptr %ep, align 8`,
          ];
        } else {
          const irTy = (elemType === "u8" || elemType === "i8") ? "i8" : (elemType === "u16" || elemType === "i16") ? "i16" : "i32";
          const align = irTy === "i8" ? 1 : irTy === "i16" ? 2 : 4;
          storeLines = [
            `  %iv = fptosi double %v to i64`,
            `  %tr = trunc i64 %iv to ${irTy}`,
            `  %ep = getelementptr inbounds ${irTy}, ptr %dp, i32 %len`,
            `  store ${irTy} %tr, ptr %ep, align ${align}`,
          ];
        }
        const slowBox = useI64
          ? [`  %sd = sitofp i64 %v to double`, `  %bx = call i64 @verin_box_f64(double %sd) cold`]
          : [`  %bx = call i64 @verin_box_f64(double %v) cold`];
        this.autoStructs.inlineHelpers.set(
          sym,
          [
            `define internal fastcc void ${sym}(ptr %m, i64 %obj, ${valTy} %v) inlinehint {`,
            `entry:`,
            `  %raw = and i64 %obj, 281474976710655`,
            `  %tp = inttoptr i64 %raw to ptr`,
            `  %lp = getelementptr inbounds %VerinTypedBuf, ptr %tp, i32 0, i32 1`,
            `  %cp = getelementptr inbounds %VerinTypedBuf, ptr %tp, i32 0, i32 2`,
            `  %fp = getelementptr inbounds %VerinTypedBuf, ptr %tp, i32 0, i32 3`,
            `  %len = load i32, ptr %lp, align 4`,
            `  %cap = load i32, ptr %cp, align 4`,
            `  %fl = load i32, ptr %fp, align 4`,
            `  %hc = icmp ult i32 %len, %cap`,
            `  %sl = and i32 %fl, 64`,
            `  %ns = icmp eq i32 %sl, 0`,
            `  %ok = and i1 %hc, %ns`,
            `  %eok = call i1 @llvm.expect.i1(i1 %ok, i1 true)`,
            `  br i1 %eok, label %fast, label %slow`,
            `fast:`,
            `  %dpp = getelementptr inbounds %VerinTypedBuf, ptr %tp, i32 0, i32 7`,
            `  %dp = load ptr, ptr %dpp, align 8`,
            ...storeLines,
            `  %nl = add nuw i32 %len, 1`,
            `  store i32 %nl, ptr %lp, align 4`,
            `  ret void`,
            `slow:`,
            ...slowBox,
            `  call i64 @verin_tbuf_push(ptr %m, i64 %obj, i64 %bx) cold`,
            `  ret void`,
            `}`,
          ].join("\n"),
        );
      }
      this.emit(`call fastcc void ${sym}(ptr %m, i64 ${obj}, ${useI64 ? "i64" : "double"} ${valReg})`);
      return;
    }
    const raw = this.fresh("tp_raw");
    const tp = this.fresh("tp_p");
    const lp = this.fresh("tp_lp");
    const cp = this.fresh("tp_cp");
    const fp = this.fresh("tp_fp");
    const len = this.fresh("tp_len");
    const cap = this.fresh("tp_cap");
    const fl = this.fresh("tp_fl");
    const hasCap = this.fresh("tp_hc");
    const flSl = this.fresh("tp_sl");
    const notSl = this.fresh("tp_ns");
    const ok = this.fresh("tp_ok");
    const expOk = this.fresh("tp_eok");
    const fastLbl = this.freshLabel("tp_fast");
    const slowLbl = this.freshLabel("tp_slow");
    const doneLbl = this.freshLabel("tp_done");
    this.emit(`${raw} = and i64 ${obj}, 281474976710655`);
    this.emit(`${tp} = inttoptr i64 ${raw} to ptr`);
    this.emit(`${lp} = getelementptr inbounds %VerinTypedBuf, ptr ${tp}, i32 0, i32 1`);
    this.emit(`${cp} = getelementptr inbounds %VerinTypedBuf, ptr ${tp}, i32 0, i32 2`);
    this.emit(`${fp} = getelementptr inbounds %VerinTypedBuf, ptr ${tp}, i32 0, i32 3`);
    this.emit(`${len} = load i32, ptr ${lp}, align 4`);
    this.emit(`${cap} = load i32, ptr ${cp}, align 4`);
    this.emit(`${fl} = load i32, ptr ${fp}, align 4`);
    this.emit(`${hasCap} = icmp ult i32 ${len}, ${cap}`);
    this.emit(`${flSl} = and i32 ${fl}, 64`);
    this.emit(`${notSl} = icmp eq i32 ${flSl}, 0`);
    this.emit(`${ok} = and i1 ${hasCap}, ${notSl}`);
    this.emit(`${expOk} = call i1 @llvm.expect.i1(i1 ${ok}, i1 true)`);
    this.emitTerm(`br i1 ${expOk}, label %${fastLbl}, label %${slowLbl}`);

    this.label(fastLbl);
    const dpP = this.fresh("tp_dpp");
    const dp = this.fresh("tp_dp");
    const ep = this.fresh("tp_ep");
    this.emit(`${dpP} = getelementptr inbounds %VerinTypedBuf, ptr ${tp}, i32 0, i32 7`);
    this.emit(`${dp} = load ptr, ptr ${dpP}, align 8`);
    if (useI64) {
      if (elemType === "i64" || elemType === "u64") {
        this.emit(`${ep} = getelementptr inbounds i64, ptr ${dp}, i32 ${len}`);
        this.emit(`store i64 ${valReg}, ptr ${ep}, align 8`);
      } else {
        const irTy = (elemType === "u8" || elemType === "i8") ? "i8" : (elemType === "u16" || elemType === "i16") ? "i16" : "i32";
        const align = irTy === "i8" ? 1 : irTy === "i16" ? 2 : 4;
        const tr = this.fresh("tp_tr");
        this.emit(`${tr} = trunc i64 ${valReg} to ${irTy}`);
        this.emit(`${ep} = getelementptr inbounds ${irTy}, ptr ${dp}, i32 ${len}`);
        this.emit(`store ${irTy} ${tr}, ptr ${ep}, align ${align}`);
      }
    } else if (elemType === "f64") {
      this.emit(`${ep} = getelementptr inbounds double, ptr ${dp}, i32 ${len}`);
      this.emit(`store double ${valReg}, ptr ${ep}, align 8`);
    } else if (elemType === "f32") {
      const fv = this.fresh("tp_f32");
      this.emit(`${fv} = fptrunc double ${valReg} to float`);
      this.emit(`${ep} = getelementptr inbounds float, ptr ${dp}, i32 ${len}`);
      this.emit(`store float ${fv}, ptr ${ep}, align 4`);
    } else if (elemType === "i64" || elemType === "u64") {
      const iv = this.fresh("tp_i64");
      this.emit(`${iv} = ${elemType === "u64" ? "fptoui" : "fptosi"} double ${valReg} to i64`);
      this.emit(`${ep} = getelementptr inbounds i64, ptr ${dp}, i32 ${len}`);
      this.emit(`store i64 ${iv}, ptr ${ep}, align 8`);
    } else {
      const iv64 = this.fresh("tp_i64");
      const irTy = (elemType === "u8" || elemType === "i8") ? "i8" : (elemType === "u16" || elemType === "i16") ? "i16" : "i32";
      const align = irTy === "i8" ? 1 : irTy === "i16" ? 2 : 4;
      const tr = this.fresh("tp_tr");
      this.emit(`${iv64} = fptosi double ${valReg} to i64`);
      this.emit(`${tr} = trunc i64 ${iv64} to ${irTy}`);
      this.emit(`${ep} = getelementptr inbounds ${irTy}, ptr ${dp}, i32 ${len}`);
      this.emit(`store ${irTy} ${tr}, ptr ${ep}, align ${align}`);
    }
    const nlen = this.fresh("tp_nl");
    this.emit(`${nlen} = add nuw i32 ${len}, 1`);
    this.emit(`store i32 ${nlen}, ptr ${lp}, align 4`);
    this.emitTerm(`br label %${doneLbl}`);

    this.label(slowLbl);
    let dVal = valReg;
    if (useI64) {
      dVal = this.fresh("tp_sd");
      this.emit(`${dVal} = sitofp i64 ${valReg} to double`);
    }
    const bx = this.fresh("tp_bx");
    this.emit(`${bx} = call i64 @verin_box_f64(double ${dVal}) cold`);
    this.emit(`call i64 @verin_tbuf_push(ptr %m, i64 ${obj}, i64 ${bx}) cold`);
    this.emitTerm(`br label %${doneLbl}`);

    this.label(doneLbl);
  }

  /** Ranks 2 & 8: Inline `%VerinCursor` GEP helpers (pos, eof, remaining, peek.byte, next.byte). */
  private emitCursorPtr(obj: string): string {
    const raw = this.fresh("cp_raw");
    const cp = this.fresh("cp_p");
    this.emit(`${raw} = and i64 ${obj}, 281474976710655`);
    this.emit(`${cp} = inttoptr i64 ${raw} to ptr`);
    return cp;
  }

  private emitInlineCursorPosI32(obj: string): string {
    const cp = this.emitCursorPtr(obj);
    const pp = this.fresh("cpos_p");
    const pos = this.fresh("cpos");
    this.emit(`${pp} = getelementptr inbounds %VerinCursor, ptr ${cp}, i32 0, i32 1`);
    this.emit(`${pos} = load i32, ptr ${pp}, align 4`);
    return pos;
  }

  private emitInlineCursorEofI1(obj: string): string {
    const cp = this.emitCursorPtr(obj);
    const pp = this.fresh("ce_pp");
    const lp = this.fresh("ce_lp");
    const pos = this.fresh("ce_pos");
    const len = this.fresh("ce_len");
    const eof = this.fresh("ce_eof");
    this.emit(`${pp} = getelementptr inbounds %VerinCursor, ptr ${cp}, i32 0, i32 1`);
    this.emit(`${lp} = getelementptr inbounds %VerinCursor, ptr ${cp}, i32 0, i32 2`);
    this.emit(`${pos} = load i32, ptr ${pp}, align 4`);
    this.emit(`${len} = load i32, ptr ${lp}, align 4`);
    this.emit(`${eof} = icmp uge i32 ${pos}, ${len}`);
    return eof;
  }

  private emitInlineCursorRemI32(obj: string): string {
    const cp = this.emitCursorPtr(obj);
    const pp = this.fresh("cr_pp");
    const lp = this.fresh("cr_lp");
    const pos = this.fresh("cr_pos");
    const len = this.fresh("cr_len");
    const ok = this.fresh("cr_ok");
    const diff = this.fresh("cr_d");
    const res = this.fresh("cr_r");
    this.emit(`${pp} = getelementptr inbounds %VerinCursor, ptr ${cp}, i32 0, i32 1`);
    this.emit(`${lp} = getelementptr inbounds %VerinCursor, ptr ${cp}, i32 0, i32 2`);
    this.emit(`${pos} = load i32, ptr ${pp}, align 4`);
    this.emit(`${len} = load i32, ptr ${lp}, align 4`);
    this.emit(`${ok} = icmp ult i32 ${pos}, ${len}`);
    this.emit(`${diff} = sub i32 ${len}, ${pos}`);
    this.emit(`${res} = select i1 ${ok}, i32 ${diff}, i32 0`);
    return res;
  }

  private emitInlineCursorByteI32(obj: string, advance: boolean): string {
    const cp = this.emitCursorPtr(obj);
    const pp = this.fresh("cb_pp");
    const lp = this.fresh("cb_lp");
    const pos = this.fresh("cb_pos");
    const len = this.fresh("cb_len");
    const ok = this.fresh("cb_ok");
    const inbLbl = this.freshLabel("cb_inb");
    const doneLbl = this.freshLabel("cb_done");
    const slot = this.allocaSlot("i32", "cb_r_");
    this.emit(`store i32 -1, ptr ${slot}, align 4`);
    this.emit(`${pp} = getelementptr inbounds %VerinCursor, ptr ${cp}, i32 0, i32 1`);
    this.emit(`${lp} = getelementptr inbounds %VerinCursor, ptr ${cp}, i32 0, i32 2`);
    this.emit(`${pos} = load i32, ptr ${pp}, align 4`);
    this.emit(`${len} = load i32, ptr ${lp}, align 4`);
    this.emit(`${ok} = icmp ult i32 ${pos}, ${len}`);
    this.emitTerm(`br i1 ${ok}, label %${inbLbl}, label %${doneLbl}`);

    this.label(inbLbl);
    const bp0 = this.fresh("cb_bp0");
    const base = this.fresh("cb_base");
    const ep = this.fresh("cb_ep");
    const b8 = this.fresh("cb_b8");
    const b32 = this.fresh("cb_b32");
    this.emit(`${bp0} = getelementptr inbounds %VerinCursor, ptr ${cp}, i32 0, i32 0`);
    this.emit(`${base} = load ptr, ptr ${bp0}, align 8`);
    this.emit(`${ep} = getelementptr inbounds i8, ptr ${base}, i32 ${pos}`);
    this.emit(`${b8} = load i8, ptr ${ep}, align 1`);
    this.emit(`${b32} = zext i8 ${b8} to i32`);
    this.emit(`store i32 ${b32}, ptr ${slot}, align 4`);
    if (advance) {
      const nxt = this.fresh("cb_nxt");
      this.emit(`${nxt} = add i32 ${pos}, 1`);
      this.emit(`store i32 ${nxt}, ptr ${pp}, align 4`);
    }
    this.emitTerm(`br label %${doneLbl}`);

    this.label(doneLbl);
    const out = this.fresh("cb_out");
    this.emit(`${out} = load i32, ptr ${slot}, align 4`);
    return out;
  }

  /** Opt #4: Emit a scalar struct directly as an unboxed LLVM `%VerinValStruct_<Name>` SSA value (zero heap alloc, SROA!). */
  emitScalarStructExpr(expr: Expr, structName: string): string {
    if (
      this.ir.mode === "raw" &&
      expr.kind === "call" &&
      expr.callee.kind === "ident" &&
      expr.callee.name.startsWith("__inv_check_") &&
      expr.args.length === 1
    ) {
      return this.emitScalarStructExpr(expr.args[0]!, structName);
    }
    const layout = this.scalarStructs.get(structName)!;
    if (expr.kind === "struct_lit" && expr.structName === structName) {
      const provided = new Map<string, Expr>();
      for (const f of expr.entries) provided.set(f.key, f.value);
      let acc = "undef";
      for (const fld of layout.fields) {
        const valExpr = provided.get(fld.name) ?? fld.defaultExpr;
        let fv: string;
        if (fld.kind === "f64") {
          fv = valExpr ? this.emitNumExpr(valExpr) : "0.0";
        } else {
          const b = valExpr ? this.emitBoolExpr(valExpr) : "false";
          const z = this.fresh("sbz");
          this.emit(`${z} = zext i1 ${b} to i8`);
          fv = z;
        }
        const nxt = this.fresh("svi");
        this.emit(`${nxt} = insertvalue ${layout.llTypeName} ${acc}, ${fld.llTy} ${fv}, ${fld.idx}`);
        acc = nxt;
      }
      return acc;
    }
    if (expr.kind === "struct_with" && this.inferStructType(expr.base) === structName) {
      let acc = this.emitScalarStructExpr(expr.base, structName);
      for (const f of expr.entries) {
        const fld = layout.fields.find((d) => d.name === f.key);
        if (!fld) continue;
        let fv: string;
        if (fld.kind === "f64") {
          fv = this.emitNumExpr(f.value);
        } else {
          const b = this.emitBoolExpr(f.value);
          const z = this.fresh("sbz");
          this.emit(`${z} = zext i1 ${b} to i8`);
          fv = z;
        }
        const nxt = this.fresh("svw");
        this.emit(`${nxt} = insertvalue ${layout.llTypeName} ${acc}, ${fld.llTy} ${fv}, ${fld.idx}`);
        acc = nxt;
      }
      return acc;
    }
    if (expr.kind === "ident") {
      const loc = this.localSlots.get(expr.name);
      if (loc && loc.ty === "sval" && loc.structName === structName) {
        const v = this.fresh("svl");
        this.emit(`${v} = load ${layout.llTypeName}, ptr ${loc.ptr}, align 8`);
        return v;
      }
    }
    if (expr.kind === "call" && expr.callee.kind === "ident" && this.userFnNames.has(expr.callee.name)) {
      const abi = this.userFnAbis.get(expr.callee.name);
      if (abi && abi.retAbi === `struct:${structName}`) {
        return this.emitUserFnCallRaw(expr.callee.name, expr).reg;
      }
    }
    if (expr.kind === "ternary") {
      const slot = this.allocaSlot(layout.llTypeName, "svt_");
      const cond = this.emitBoolExpr(expr.cond);
      const tLbl = this.freshLabel("svt_then");
      const eLbl = this.freshLabel("svt_else");
      const mLbl = this.freshLabel("svt_end");
      this.emitTerm(`br i1 ${cond}, label %${tLbl}, label %${eLbl}`);
      this.label(tLbl);
      this.emit(`store ${layout.llTypeName} ${this.emitScalarStructExpr(expr.thenExpr, structName)}, ptr ${slot}, align 8`);
      this.emitTerm(`br label %${mLbl}`);
      this.label(eLbl);
      this.emit(`store ${layout.llTypeName} ${this.emitScalarStructExpr(expr.elseExpr, structName)}, ptr ${slot}, align 8`);
      this.emitTerm(`br label %${mLbl}`);
      this.label(mLbl);
      const res = this.fresh("svtr");
      this.emit(`${res} = load ${layout.llTypeName}, ptr ${slot}, align 8`);
      return res;
    }
    const boxed = this.emitExpr(expr);
    const unb = this.fresh("svu");
    this.emit(`${unb} = call ${layout.llTypeName} ${layout.unboxFn}(i64 ${boxed})`);
    return unb;
  }

  /** Tier 1 & Base-Relative Tier 2 WAT -> LLVM IR translator (lowers v128 SIMD to <16 x i8>/<4 x i32>/<2 x double>!). */
  private emitInlineWasmRaw(expr: Extract<Expr, { kind: "inline_wasm" }>): { reg: string; ty: "i32" | "i64" | "double" } {
    const { parsed, errors } = parseAndValidateWat(expr.rawWat, expr.unsafe);
    if (!parsed || errors.length > 0) {
      throw new Error(`Invalid inline wasm block: ${errors.map((e) => e.message).join("; ")}`);
    }
    const lastOp = parsed.instrs.length > 0 ? parsed.instrs[parsed.instrs.length - 1].op : "";
    const expectedRet: "i32" | "i64" | "double" =
      lastOp.startsWith("f64.") || lastOp === "f64x2.extract_lane" ? "double" : "i32";
    const resolvedCache = new Map<string, { ptr: string; irType: "i32" | "i64" | "double" | "ptr" }>();
    const paramTypeByName = new Map<string, string>();
    for (const fn of this.ir.checked.program.fns) {
      for (const p of fn.params) {
        if (p.typeName && !paramTypeByName.has(p.name)) paramTypeByName.set(p.name, p.typeName.trim());
      }
    }
    const resolveBinding = (ref: string): { ptr: string; irType: "i32" | "i64" | "double" | "ptr" } | null => {
      if (resolvedCache.has(ref)) return resolvedCache.get(ref)!;
      const bare = ref.startsWith("$") ? ref.slice(1) : ref;
      if (bare.endsWith(".ptr") || bare.endsWith(".len")) {
        const isPtr = bare.endsWith(".ptr");
        const baseName = bare.slice(0, -4);
        const loc = this.localSlots.get(baseName);
        if (!loc || loc.ty !== "val") return null;
        const lv = this.fresh("wbo");
        const tag = this.fresh("wbt");
        const isTb = this.fresh("wbit");
        const raw = this.fresh("wbr");
        const bp = this.fresh("wbp");
        this.emit(`${lv} = load i64, ptr ${loc.ptr}, align 8`);
        this.emit(`${tag} = and i64 ${lv}, ${VERIN_TAG_MASK_S}`);
        this.emit(`${isTb} = icmp eq i64 ${tag}, ${VERIN_TAG_TBUF_S}`);
        this.emit(`${raw} = and i64 ${lv}, 281474976710655`);
        this.emit(`${bp} = inttoptr i64 ${raw} to ptr`);
        if (isPtr) {
          const slot = this.allocaSlot("ptr", "wbptr_");
          const tbLbl = this.freshLabel("wbp_tb");
          const strLbl = this.freshLabel("wbp_str");
          const doneLbl = this.freshLabel("wbp_ok");
          this.emitTerm(`br i1 ${isTb}, label %${tbLbl}, label %${strLbl}`);
          this.label(tbLbl);
          const tdp = this.fresh("wtdp");
          const tdv = this.fresh("wtdv");
          this.emit(`${tdp} = getelementptr inbounds %VerinTypedBuf, ptr ${bp}, i32 0, i32 7`);
          this.emit(`${tdv} = load ptr, ptr ${tdp}, align 8`);
          this.emit(`store ptr ${tdv}, ptr ${slot}, align 8`);
          this.emitTerm(`br label %${doneLbl}`);
          this.label(strLbl);
          const sdp = this.fresh("wsdp");
          const sdv = this.fresh("wsdv");
          this.emit(`${sdp} = getelementptr inbounds %VerinStr, ptr ${bp}, i32 0, i32 4`);
          this.emit(`${sdv} = load ptr, ptr ${sdp}, align 8`);
          this.emit(`store ptr ${sdv}, ptr ${slot}, align 8`);
          this.emitTerm(`br label %${doneLbl}`);
          this.label(doneLbl);
          const entry = { ptr: slot, irType: "ptr" as const };
          resolvedCache.set(ref, entry);
          return entry;
        } else {
          // Both VerinTypedBuf and VerinStr store uint32_t len at field 1 (offset 4)!
          const slot = this.allocaSlot("i32", "wblen_");
          const lp = this.fresh("wlp");
          const lval = this.fresh("wlv");
          this.emit(`${lp} = getelementptr inbounds %VerinStr, ptr ${bp}, i32 0, i32 1`);
          this.emit(`${lval} = load i32, ptr ${lp}, align 4`);
          this.emit(`store i32 ${lval}, ptr ${slot}, align 4`);
          const entry = { ptr: slot, irType: "i32" as const };
          resolvedCache.set(ref, entry);
          return entry;
        }
      }
      const loc = this.localSlots.get(bare);
      if (!loc) return null;
      if (loc.ty === "u32") {
        const entry = { ptr: loc.ptr, irType: "i32" as const };
        resolvedCache.set(ref, entry);
        return entry;
      }
      if (loc.ty === "i64") {
        const slot = this.allocaSlot("i32", "wpi_");
        const v64 = this.fresh("wp64");
        const i32v = this.fresh("wp32");
        this.emit(`${v64} = load i64, ptr ${loc.ptr}, align 8`);
        this.emit(`${i32v} = trunc i64 ${v64} to i32`);
        this.emit(`store i32 ${i32v}, ptr ${slot}, align 4`);
        const entry = { ptr: slot, irType: "i32" as const };
        resolvedCache.set(ref, entry);
        return entry;
      }
      if (loc.ty === "f64") {
        const tn = paramTypeByName.get(bare);
        if (tn === "f64" || tn === "float" || tn === "f32") {
          const entry = { ptr: loc.ptr, irType: "double" as const };
          resolvedCache.set(ref, entry);
          return entry;
        }
        const slot = this.allocaSlot("i32", "wpi_");
        const dv = this.fresh("wpd");
        const i64v = this.fresh("wp64");
        const i32v = this.fresh("wp32");
        this.emit(`${dv} = load double, ptr ${loc.ptr}, align 8`);
        this.emit(`${i64v} = fptosi double ${dv} to i64`);
        this.emit(`${i32v} = trunc i64 ${i64v} to i32`);
        this.emit(`store i32 ${i32v}, ptr ${slot}, align 4`);
        const entry = { ptr: slot, irType: "i32" as const };
        resolvedCache.set(ref, entry);
        return entry;
      }
      if (loc.ty === "i1") {
        const slot = this.allocaSlot("i32", "wpb_");
        const bv = this.fresh("wpbv");
        const zv = this.fresh("wpbz");
        this.emit(`${bv} = load i1, ptr ${loc.ptr}, align 1`);
        this.emit(`${zv} = zext i1 ${bv} to i32`);
        this.emit(`store i32 ${zv}, ptr ${slot}, align 4`);
        const entry = { ptr: slot, irType: "i32" as const };
        resolvedCache.set(ref, entry);
        return entry;
      }
      return null;
    };

    return emitWatToLlvm(
      parsed,
      {
        fresh: (p) => this.fresh(p),
        freshLabel: (p) => this.freshLabel(p),
        allocaSlot: (t, p) => this.allocaSlot(t, p),
        emit: (line) => this.emit(line),
        emitTerm: (line) => this.emitTerm(line),
        label: (name) => this.label(name),
        isTerminated: () => this.terminated,
        resolveBinding,
      },
      expectedRet,
    );
  }

  /** Rank 5 + Opt #4: Direct typed fastcc user fn call returning raw `double`, `i1`, `%VerinValStruct_*`, or `i64`. */
  private emitUserFnCallRaw(name: string, expr: Extract<Expr, { kind: "call" }>): { reg: string; retAbi: LlvmRetAbi } {
    const decl = this.ir.checked.program.fns.find((f) => f.name === name)!;
    const abi = this.userFnAbis.get(name) ?? {
      paramAbis: decl.params.map((p) => (p.mutable ? "mutptr" : "val") as LlvmParamAbi),
      retAbi: "val" as LlvmRetAbi,
    };
    const args: string[] = ["ptr %m"];
    const mutWriteBacks: Array<{ tmpSlot: string; dstPtr: string; ty: "f64" | "i64" | "u32" | "i1" }> = [];
    // If any mutptr ident also appears in another argument of the same call, freeze it first so CoW stays sound.
    const mutIdentNames = new Set<string>();
    for (let i = 0; i < decl.params.length; i++) {
      if ((abi.paramAbis[i] ?? "val") === "mutptr" && expr.args[i]?.kind === "ident") {
        mutIdentNames.add((expr.args[i] as Extract<Expr, { kind: "ident" }>).name);
      }
    }
    if (mutIdentNames.size > 0 && expr.args.length > 1) {
      const exprRefsName = (ex: Expr | undefined, target: string): boolean => {
        if (!ex) return false;
        if (ex.kind === "ident") return ex.name === target;
        if (ex.kind === "prop") return exprRefsName(ex.object, target);
        if (ex.kind === "index") return exprRefsName(ex.object, target) || (ex.index.kind !== "range" && exprRefsName(ex.index, target));
        if (ex.kind === "binary") return exprRefsName(ex.left, target) || exprRefsName(ex.right, target);
        if (ex.kind === "unary" || ex.kind === "spread") return exprRefsName(ex.expr, target);
        if (ex.kind === "ternary") return exprRefsName(ex.cond, target) || exprRefsName(ex.thenExpr, target) || exprRefsName(ex.elseExpr, target);
        if (ex.kind === "call") return exprRefsName(ex.callee, target) || ex.args.some((a) => exprRefsName(a, target));
        return false;
      };
      for (let i = 0; i < decl.params.length; i++) {
        if ((abi.paramAbis[i] ?? "val") === "mutptr" && expr.args[i]?.kind === "ident") {
          const mname = (expr.args[i] as Extract<Expr, { kind: "ident" }>).name;
          let aliased = false;
          for (let j = 0; j < expr.args.length; j++) {
            if (j !== i && exprRefsName(expr.args[j], mname)) { aliased = true; break; }
          }
          if (aliased) {
            const mloc = this.localSlots.get(mname);
            if (mloc && mloc.ty === "val") {
              const mv = this.fresh("ma_v");
              this.emit(`${mv} = load i64, ptr ${mloc.ptr}, align 8`);
              this.emitInlineFreezeStruct(mv);
            }
          }
        }
      }
    }
    for (let i = 0; i < decl.params.length; i++) {
      const param = decl.params[i];
      const pAbi = abi.paramAbis[i] ?? "val";
      if (pAbi === "mutptr") {
        const argExpr = i < expr.args.length ? expr.args[i] : undefined;
        if (argExpr && argExpr.kind === "ident") {
          const loc = this.localSlots.get(argExpr.name);
          if (loc && loc.ty === "val") {
            args.push(`ptr ${loc.ptr}`);
            continue;
          }
          if (loc && (loc.ty === "f64" || loc.ty === "i64" || loc.ty === "u32" || loc.ty === "i1")) {
            const tmpSlot = this.allocaSlot("i64", "varg_");
            let bv: string;
            if (loc.ty === "f64") {
              const dv = this.fresh("vd");
              bv = this.fresh("vb");
              this.emit(`${dv} = load double, ptr ${loc.ptr}, align 8`);
              this.emit(`${bv} = call i64 @verin_box_f64(double ${dv})`);
            } else if (loc.ty === "i64") {
              const iv = this.fresh("vi");
              const dv = this.fresh("vid");
              bv = this.fresh("vb");
              this.emit(`${iv} = load i64, ptr ${loc.ptr}, align 8`);
              this.emit(`${dv} = sitofp i64 ${iv} to double`);
              this.emit(`${bv} = call i64 @verin_box_f64(double ${dv})`);
            } else if (loc.ty === "u32") {
              const uv = this.fresh("vu");
              const dv = this.fresh("vud");
              bv = this.fresh("vb");
              this.emit(`${uv} = load i32, ptr ${loc.ptr}, align 4`);
              this.emit(`${dv} = uitofp i32 ${uv} to double`);
              this.emit(`${bv} = call i64 @verin_box_f64(double ${dv})`);
            } else {
              const bi = this.fresh("vbi");
              bv = this.fresh("vb");
              this.emit(`${bi} = load i1, ptr ${loc.ptr}, align 1`);
              this.emit(`${bv} = select i1 ${bi}, i64 ${VERIN_TRUE}, i64 ${VERIN_FALSE}`);
            }
            this.emit(`store i64 ${bv}, ptr ${tmpSlot}, align 8`);
            args.push(`ptr ${tmpSlot}`);
            mutWriteBacks.push({ tmpSlot, dstPtr: loc.ptr, ty: loc.ty });
            continue;
          }
        }
        const tmpSlot = this.allocaSlot("i64", "varg_");
        const av = argExpr ? this.emitExpr(argExpr) : VERIN_NULL;
        this.emit(`store i64 ${av}, ptr ${tmpSlot}, align 8`);
        args.push(`ptr ${tmpSlot}`);
      } else if (pAbi.startsWith("simd:")) {
        const ps = pAbi.slice(5);
        const pi = getSimdTypeInfo(ps)!;
        const argE = i < expr.args.length ? expr.args[i] : param.defaultExpr;
        const vr = argE ? this.simdEmitter.emitSimdExpr(argE, ps) : "zeroinitializer";
        args.push(`${pi.llvmVec} ${vr}`);
      } else if (pAbi === "f64") {
        const argE = i < expr.args.length ? expr.args[i] : param.defaultExpr;
        const dv = argE ? this.emitNumExpr(argE) : "0.0";
        args.push(`double ${dv}`);
      } else if (pAbi === "i64") {
        const argE = i < expr.args.length ? expr.args[i] : param.defaultExpr;
        const iv = argE ? this.emitI64Expr(argE) : "0";
        args.push(`i64 ${iv}`);
      } else if (pAbi === "i1") {
        const argE = i < expr.args.length ? expr.args[i] : param.defaultExpr;
        const bv = argE ? this.emitBoolExpr(argE) : "false";
        args.push(`i1 ${bv}`);
      } else if (pAbi === "str") {
        const argE = i < expr.args.length ? expr.args[i] : param.defaultExpr;
        if (!argE) {
          args.push(`i64 ${VERIN_NULL}`, `ptr null`, `i32 0`, `i1 false`);
        } else if (argE.kind === "string" && argE.parts.length === 1 && argE.parts[0].kind === "text") {
          const lit = argE.parts[0].value;
          const { sym, byteLen } = this.strings.intern(lit);
          const sv = this.emitStrLit(lit);
          args.push(`i64 ${sv}`, `ptr ${sym}`, `i32 ${byteLen}`, `i1 true`);
        } else if (argE.kind === "ident" && this.hoistedStrParams.has(argE.name)) {
          const h = this.hoistedStrParams.get(argE.name)!;
          args.push(`i64 ${h.valReg}`, `ptr ${h.dpReg}`, `i32 ${h.lenReg}`, `i1 ${h.isStrReg}`);
        } else {
          const sv = this.emitExpr(argE);
          const h = this.emitHoistStrValue(sv, "sa");
          args.push(`i64 ${sv}`, `ptr ${h.dpReg}`, `i32 ${h.lenReg}`, `i1 ${h.isStrReg}`);
        }
      } else if (i < expr.args.length) {
        args.push(`i64 ${this.emitExpr(expr.args[i])}`);
      } else if (param.defaultExpr) {
        args.push(`i64 ${this.emitExpr(param.defaultExpr!)}`);
      } else {
        args.push(`i64 ${VERIN_NULL}`);
      }
    }
    const llRet =
      abi.retAbi === "f64"
        ? "double"
        : abi.retAbi === "i1"
          ? "i1"
          : abi.retAbi === "i64"
            ? "i64"
            : abi.retAbi.startsWith("struct:")
              ? this.scalarStructs.get(abi.retAbi.slice(7))!.llTypeName
              : "i64";
    const r = this.fresh("fnr");
    const mvSfx = this.mvTierSuffix && this.mvClonedNames?.has(name) ? this.mvTierSuffix : "";
    this.emit(`${r} = call fastcc ${llRet} @verin_fn_${sanitizeSym(name)}${mvSfx}(${args.join(", ")})`);
    for (const wb of mutWriteBacks) {
      const nv = this.fresh("vwb");
      this.emit(`${nv} = load i64, ptr ${wb.tmpSlot}, align 8`);
      if (wb.ty === "f64") {
        const nd = this.fresh("vwbd");
        this.emit(`${nd} = call double @verin_unbox_f64(i64 ${nv})`);
        this.emit(`store double ${nd}, ptr ${wb.dstPtr}, align 8`);
      } else if (wb.ty === "i64") {
        const nd = this.fresh("vwbd");
        const ni = this.fresh("vwbi");
        this.emit(`${nd} = call double @verin_unbox_f64(i64 ${nv})`);
        this.emit(`${ni} = fptosi double ${nd} to i64`);
        this.emit(`store i64 ${ni}, ptr ${wb.dstPtr}, align 8`);
      } else if (wb.ty === "u32") {
        const nd = this.fresh("vwbd");
        const n64 = this.fresh("vwb64");
        const n32 = this.fresh("vwb32");
        this.emit(`${nd} = call double @verin_unbox_f64(i64 ${nv})`);
        this.emit(`${n64} = fptosi double ${nd} to i64`);
        this.emit(`${n32} = trunc i64 ${n64} to i32`);
        this.emit(`store i32 ${n32}, ptr ${wb.dstPtr}, align 4`);
      } else {
        const nt = this.fresh("vwbt");
        const nb = this.fresh("vwbb");
        this.emit(`${nt} = call i32 @verin_is_truthy(i64 ${nv})`);
        this.emit(`${nb} = icmp ne i32 ${nt}, 0`);
        this.emit(`store i1 ${nb}, ptr ${wb.dstPtr}, align 1`);
      }
    }
    return { reg: r, retAbi: abi.retAbi };
  }

  private isShadowedLocalOrDurable(name: string): boolean {
    return this.localSlots.has(name) || this.lookupDurable(name) !== undefined;
  }

  private isNonCapMethodCall(
    expr: Expr,
  ): expr is Extract<Expr, { kind: "call" }> & { callee: Extract<Expr, { kind: "prop" }> } {
    if (expr.kind !== "call" || expr.callee.kind !== "prop" || expr.namedArgs.length > 0) return false;
    if (
      expr.callee.object.kind === "ident" &&
      CAP_NAMESPACES.has(expr.callee.object.name) &&
      !this.isShadowedLocalOrDurable(expr.callee.object.name)
    ) return false;
    if (expr.callee.object.kind === "ident" && this.userFnNames.has(`${expr.callee.object.name}__${expr.callee.prop}`)) {
      return false;
    }
    return true;
  }

  private static getAsciiSingleByte(expr: Expr): number | null {
    if (expr.kind === "string" && expr.parts.length === 1 && expr.parts[0].kind === "text") {
      const s = expr.parts[0].value;
      if (s.length === 1) {
        const c = s.charCodeAt(0);
        if (c < 128) return c;
      }
    }
    return null;
  }

  private static getConstAsciiStr(expr: Expr, maxLen: number): string | null {
    if (expr.kind !== "string") return null;
    if (expr.parts.length === 0) return "";
    if (expr.parts.length !== 1 || expr.parts[0].kind !== "text") return null;
    const s = expr.parts[0].value;
    if (s.length > maxLen) return null;
    for (let i = 0; i < s.length; i++) {
      if (s.charCodeAt(i) >= 128) return null;
    }
    return s;
  }

  /** Round 4 Bet (`inline_str_starts_ends_const`): Inline constant ASCII `.starts("...")` / `.ends("...")` on hoisted strings. */
  private emitInlineStartsEndsConstI1(objExpr: Expr, litStr: string, isEnds: boolean): string | null {
    if (objExpr.kind !== "ident") return null;
    const h = this.hoistedStrParams.get(objExpr.name);
    if (!h) return null;
    const k = litStr.length;
    if (k === 0) {
      if (h.isStrReg === "true") return "true";
      return null;
    }
    const { sym } = this.strings.intern(litStr);
    const sizeTy = this.ir.isWasm32 ? "i32" : "i64";
    const slot = this.allocaSlot("i1", "ise_");
    this.emit(`store i1 false, ptr ${slot}, align 1`);
    const fastLbl = this.freshLabel("ise_fast");
    const cmpLbl = this.freshLabel("ise_cmp");
    const slowLbl = this.freshLabel("ise_slow");
    const doneLbl = this.freshLabel("ise_done");

    if (h.isStrReg === "true") {
      this.emitTerm(`br label %${fastLbl}`);
    } else {
      const exp = this.fresh("ise_exp");
      this.emit(`${exp} = call i1 @llvm.expect.i1(i1 ${h.isStrReg}, i1 true)`);
      this.emitTerm(`br i1 ${exp}, label %${fastLbl}, label %${slowLbl}`);
    }

    this.label(fastLbl);
    const lenOk = this.fresh("ise_lok");
    this.emit(`${lenOk} = icmp uge i32 ${h.lenReg}, ${k}`);
    this.emitTerm(`br i1 ${lenOk}, label %${cmpLbl}, label %${doneLbl}`);

    this.label(cmpLbl);
    let ptrReg = h.dpReg;
    if (isEnds) {
      const off = this.fresh("ise_off");
      const ep = this.fresh("ise_ep");
      this.emit(`${off} = sub i32 ${h.lenReg}, ${k}`);
      this.emit(`${ep} = getelementptr inbounds i8, ptr ${h.dpReg}, i32 ${off}`);
      ptrReg = ep;
    }
    let eqBit: string;
    if (k === 1) {
      const b8 = this.fresh("ise_b");
      eqBit = this.fresh("ise_eq");
      this.emit(`${b8} = load i8, ptr ${ptrReg}, align 1`);
      this.emit(`${eqBit} = icmp eq i8 ${b8}, ${litStr.charCodeAt(0)}`);
    } else {
      const mc = this.fresh("ise_mc");
      eqBit = this.fresh("ise_eq");
      this.emit(`${mc} = call i32 @memcmp(ptr ${ptrReg}, ptr ${sym}, ${sizeTy} ${k})`);
      this.emit(`${eqBit} = icmp eq i32 ${mc}, 0`);
    }
    this.emit(`store i1 ${eqBit}, ptr ${slot}, align 1`);
    this.emitTerm(`br label %${doneLbl}`);

    if (h.isStrReg !== "true") {
      this.label(slowLbl);
      const arg = this.emitStrLit(litStr);
      const fn = isEnds ? "verin_str_ends" : "verin_str_starts";
      const sc = this.fresh("ise_sc");
      const sb = this.fresh("ise_sb");
      this.emit(`${sc} = call i32 @${fn}(ptr %m, i64 ${h.valReg}, i64 ${arg}) cold`);
      this.emit(`${sb} = icmp ne i32 ${sc}, 0`);
      this.emit(`store i1 ${sb}, ptr ${slot}, align 1`);
      this.emitTerm(`br label %${doneLbl}`);
    }

    this.label(doneLbl);
    const out = this.fresh("ise_out");
    this.emit(`${out} = load i1, ptr ${slot}, align 1`);
    return out;
  }

  /** Cycle 42 Bet (`inline_single_byte_slice`): Zero-call inline `s.slice(i, i + 1)` via `.rodata` `@VERIN_ASCII_CHARS_RO[128]`. */
  private emitInlineSingleByteSlice(objExpr: Expr, objVal: string, startExpr: Expr): string {
    const pos32 = this.emitI32Expr(startExpr);
    const slot = this.allocaSlot("i64", "isbs_");
    const lenMd = isOptBetEnabled("str_len_nonneg_range", true) ? ", !range !0" : "";
    const idxTy = this.ir.isWasm32 ? "i32" : "i64";
    const chkLbl = this.freshLabel("isbs_chk");
    const loadLbl = this.freshLabel("isbs_ld");
    const fastLbl = this.freshLabel("isbs_ok");
    const slowLbl = this.freshLabel("isbs_slow");
    const doneLbl = this.freshLabel("isbs_done");

    let dpReg: string;
    let lenReg: string;
    if (objExpr.kind === "ident" && this.hoistedStrParams.has(objExpr.name)) {
      const h = this.hoistedStrParams.get(objExpr.name)!;
      dpReg = h.dpReg;
      lenReg = h.lenReg;
      if (h.isStrReg === "true") {
        this.emitTerm(`br label %${chkLbl}`);
      } else {
        const expS = this.fresh("isbs_es");
        this.emit(`${expS} = call i1 @llvm.expect.i1(i1 ${h.isStrReg}, i1 true)`);
        this.emitTerm(`br i1 ${expS}, label %${chkLbl}, label %${slowLbl}`);
      }
    } else {
      const tag = this.fresh("isbs_tag");
      const isStr = this.fresh("isbs_is");
      const expS = this.fresh("isbs_es");
      const strLbl = this.freshLabel("isbs_str");
      this.emit(`${tag} = and i64 ${objVal}, -281474976710656`);
      this.emit(`${isStr} = icmp eq i64 ${tag}, -1688849860263936`);
      this.emit(`${expS} = call i1 @llvm.expect.i1(i1 ${isStr}, i1 true)`);
      this.emitTerm(`br i1 ${expS}, label %${strLbl}, label %${slowLbl}`);
      this.label(strLbl);
      const raw = this.fresh("isbs_raw");
      const sp = this.fresh("isbs_sp");
      const lp = this.fresh("isbs_lp");
      const pp = this.fresh("isbs_pp");
      lenReg = this.fresh("isbs_lv");
      dpReg = this.fresh("isbs_dp");
      this.emit(`${raw} = and i64 ${objVal}, 281474976710655`);
      this.emit(`${sp} = inttoptr i64 ${raw} to ptr`);
      this.emit(`${lp} = getelementptr inbounds %VerinStr, ptr ${sp}, i32 0, i32 1`);
      this.emit(`${lenReg} = load i32, ptr ${lp}, align 4${lenMd}`);
      this.emit(`${pp} = getelementptr inbounds %VerinStr, ptr ${sp}, i32 0, i32 4`);
      this.emit(`${dpReg} = load ptr, ptr ${pp}, align 8`);
      this.emitTerm(`br label %${chkLbl}`);
    }

    this.label(chkLbl);
    const inb = this.fresh("isbs_inb");
    const expInb = this.fresh("isbs_einb");
    this.emit(`${inb} = icmp ult i32 ${pos32}, ${lenReg}`);
    this.emit(`${expInb} = call i1 @llvm.expect.i1(i1 ${inb}, i1 true)`);
    this.emitTerm(`br i1 ${expInb}, label %${loadLbl}, label %${slowLbl}`);

    this.label(loadLbl);
    const bp = this.fresh("isbs_bp");
    const b8 = this.fresh("isbs_b8");
    const isAsc = this.fresh("isbs_asc");
    const expAsc = this.fresh("isbs_easc");
    this.emit(`${bp} = getelementptr inbounds i8, ptr ${dpReg}, i32 ${pos32}`);
    this.emit(`${b8} = load i8, ptr ${bp}, align 1`);
    this.emit(`${isAsc} = icmp sge i8 ${b8}, 0`);
    this.emit(`${expAsc} = call i1 @llvm.expect.i1(i1 ${isAsc}, i1 true)`);
    this.emitTerm(`br i1 ${expAsc}, label %${fastLbl}, label %${slowLbl}`);

    this.label(fastLbl);
    const idx = this.fresh("isbs_idx");
    const cp = this.fresh("isbs_cp");
    const pi = this.fresh("isbs_pi");
    const tv = this.fresh("isbs_tv");
    this.emit(`${idx} = zext i8 ${b8} to ${idxTy}`);
    this.emit(`${cp} = getelementptr inbounds [128 x %VerinStr], ptr @VERIN_ASCII_CHARS_RO, i32 0, ${idxTy} ${idx}`);
    this.emit(`${pi} = ptrtoint ptr ${cp} to i64`);
    this.emit(`${tv} = or i64 ${pi}, -1688849860263936`);
    this.emit(`store i64 ${tv}, ptr ${slot}, align 8`);
    this.emitTerm(`br label %${doneLbl}`);

    this.label(slowLbl);
    const end32 = this.fresh("isbs_en");
    const sv = this.fresh("isbs_sv");
    this.emit(`${end32} = add i32 ${pos32}, 1`);
    this.emit(`${sv} = call i64 @verin_str_slice3(ptr %m, i64 ${objVal}, i32 ${pos32}, i32 ${end32}) cold`);
    this.emit(`store i64 ${sv}, ptr ${slot}, align 8`);
    this.emitTerm(`br label %${doneLbl}`);

    this.label(doneLbl);
    const out = this.fresh("isbs_out");
    this.emit(`${out} = load i64, ptr ${slot}, align 8`);
    return out;
  }

  /** Cycle 41 Bet (`inline_const_str_cmp_1char`): Inline `s < "X"` / `<=` / `>` / `>=` against a 1-byte ASCII literal `chCode`. */
  private emitInlineConstStrCmp1CharI1(
    valExpr: Expr,
    op: "<" | "<=" | ">" | ">=",
    chCode: number,
    litStr: string,
  ): string {
    const slot = this.allocaSlot("i1", "icsc_");
    const emptyTrue = op === "<" || op === "<=";
    const lenMd = isOptBetEnabled("str_len_nonneg_range", true) ? ", !range !0" : "";
    const chkLbl = this.freshLabel("icsc_chk");
    const slowLbl = this.freshLabel("icsc_slow");
    const doneLbl = this.freshLabel("icsc_done");

    let dpReg: string;
    let lenReg: string;
    let valReg: string;
    let needSlow = true;

    if (valExpr.kind === "ident" && this.hoistedStrParams.has(valExpr.name)) {
      const h = this.hoistedStrParams.get(valExpr.name)!;
      dpReg = h.dpReg;
      lenReg = h.lenReg;
      valReg = h.valReg;
      if (h.isStrReg === "true") {
        needSlow = false;
        this.emitTerm(`br label %${chkLbl}`);
      } else {
        const expS = this.fresh("icsc_es");
        this.emit(`${expS} = call i1 @llvm.expect.i1(i1 ${h.isStrReg}, i1 true)`);
        this.emitTerm(`br i1 ${expS}, label %${chkLbl}, label %${slowLbl}`);
      }
    } else {
      valReg = this.emitExpr(valExpr);
      const tag = this.fresh("icsc_tag");
      const isStr = this.fresh("icsc_is");
      const expS = this.fresh("icsc_es");
      const strLbl = this.freshLabel("icsc_str");
      this.emit(`${tag} = and i64 ${valReg}, -281474976710656`);
      this.emit(`${isStr} = icmp eq i64 ${tag}, -1688849860263936`);
      this.emit(`${expS} = call i1 @llvm.expect.i1(i1 ${isStr}, i1 true)`);
      this.emitTerm(`br i1 ${expS}, label %${strLbl}, label %${slowLbl}`);
      this.label(strLbl);
      const raw = this.fresh("icsc_raw");
      const sp = this.fresh("icsc_sp");
      const lp = this.fresh("icsc_lp");
      const pp = this.fresh("icsc_pp");
      lenReg = this.fresh("icsc_lv");
      dpReg = this.fresh("icsc_dp");
      this.emit(`${raw} = and i64 ${valReg}, 281474976710655`);
      this.emit(`${sp} = inttoptr i64 ${raw} to ptr`);
      this.emit(`${lp} = getelementptr inbounds %VerinStr, ptr ${sp}, i32 0, i32 1`);
      this.emit(`${lenReg} = load i32, ptr ${lp}, align 4${lenMd}`);
      this.emit(`${pp} = getelementptr inbounds %VerinStr, ptr ${sp}, i32 0, i32 4`);
      this.emit(`${dpReg} = load ptr, ptr ${pp}, align 8`);
      this.emitTerm(`br label %${chkLbl}`);
    }

    this.label(chkLbl);
    const isEmpty = this.fresh("icsc_emp");
    const nonEmptyLbl = this.freshLabel("icsc_ne");
    const emptyLbl = this.freshLabel("icsc_em");
    this.emit(`${isEmpty} = icmp eq i32 ${lenReg}, 0`);
    this.emitTerm(`br i1 ${isEmpty}, label %${emptyLbl}, label %${nonEmptyLbl}`);

    this.label(emptyLbl);
    this.emit(`store i1 ${emptyTrue ? "true" : "false"}, ptr ${slot}, align 1`);
    this.emitTerm(`br label %${doneLbl}`);

    this.label(nonEmptyLbl);
    const b8 = this.fresh("icsc_b8");
    this.emit(`${b8} = load i8, ptr ${dpReg}, align 1`);
    let resBit: string;
    if (op === "<") {
      resBit = this.fresh("icsc_lt");
      this.emit(`${resBit} = icmp ult i8 ${b8}, ${chCode}`);
    } else if (op === ">=") {
      resBit = this.fresh("icsc_ge");
      this.emit(`${resBit} = icmp uge i8 ${b8}, ${chCode}`);
    } else if (op === "<=") {
      const lt = this.fresh("icsc_lt");
      const eq = this.fresh("icsc_eq");
      const l1 = this.fresh("icsc_l1");
      const eq1 = this.fresh("icsc_eq1");
      resBit = this.fresh("icsc_le");
      this.emit(`${lt} = icmp ult i8 ${b8}, ${chCode}`);
      this.emit(`${eq} = icmp eq i8 ${b8}, ${chCode}`);
      this.emit(`${l1} = icmp eq i32 ${lenReg}, 1`);
      this.emit(`${eq1} = and i1 ${eq}, ${l1}`);
      this.emit(`${resBit} = or i1 ${lt}, ${eq1}`);
    } else {
      const gt = this.fresh("icsc_gt");
      const eq = this.fresh("icsc_eq");
      const lgt1 = this.fresh("icsc_lgt1");
      const eqgt = this.fresh("icsc_eqgt");
      resBit = this.fresh("icsc_g");
      this.emit(`${gt} = icmp ugt i8 ${b8}, ${chCode}`);
      this.emit(`${eq} = icmp eq i8 ${b8}, ${chCode}`);
      this.emit(`${lgt1} = icmp ugt i32 ${lenReg}, 1`);
      this.emit(`${eqgt} = and i1 ${eq}, ${lgt1}`);
      this.emit(`${resBit} = or i1 ${gt}, ${eqgt}`);
    }
    this.emit(`store i1 ${resBit}, ptr ${slot}, align 1`);
    this.emitTerm(`br label %${doneLbl}`);

    if (needSlow) {
      this.label(slowLbl);
      const litVal = this.emitStrLit(litStr);
      const sr = this.fresh("icsc_sr");
      const sb = this.fresh("icsc_sb");
      this.emit(`${sr} = call i64 @verin_bin_op(ptr %m, i32 ${BIN_OP_CODES[op]}, i64 ${valReg}, i64 ${litVal}) cold`);
      this.emit(`${sb} = icmp eq i64 ${sr}, ${VERIN_TRUE}`);
      this.emit(`store i1 ${sb}, ptr ${slot}, align 1`);
      this.emitTerm(`br label %${doneLbl}`);
    }

    this.label(doneLbl);
    const out = this.fresh("icsc_out");
    this.emit(`${out} = load i1, ptr ${slot}, align 1`);
    return out;
  }

  /** Round 4 Bet (`inline_const_str_eq`): Inline `val == "const"` / `val != "const"` for short constant ASCII strings (len 0..8). */
  private emitInlineConstStrEqI1(valExpr: Expr, litStr: string, negate: boolean): string {
    const k = litStr.length;
    const sizeTy = this.ir.isWasm32 ? "i32" : "i64";
    const slot = this.allocaSlot("i1", "icse_");
    this.emit(`store i1 false, ptr ${slot}, align 1`);

    const cmpLbl = this.freshLabel("icse_cmp");
    const doneLbl = this.freshLabel("icse_done");

    let dpReg: string;
    let lenReg: string;
    let isStrReg: string;
    if (valExpr.kind === "ident" && this.hoistedStrParams.has(valExpr.name)) {
      const h = this.hoistedStrParams.get(valExpr.name)!;
      dpReg = h.dpReg;
      lenReg = h.lenReg;
      isStrReg = h.isStrReg;
      const lenLbl = this.freshLabel("icse_len");
      if (isStrReg === "true") {
        this.emitTerm(`br label %${lenLbl}`);
      } else {
        this.emitTerm(`br i1 ${isStrReg}, label %${lenLbl}, label %${doneLbl}`);
      }
      this.label(lenLbl);
      const lok = this.fresh("icse_lok");
      this.emit(`${lok} = icmp eq i32 ${lenReg}, ${k}`);
      if (k === 0) {
        this.emit(`store i1 ${lok}, ptr ${slot}, align 1`);
        this.emitTerm(`br label %${doneLbl}`);
      } else {
        this.emitTerm(`br i1 ${lok}, label %${cmpLbl}, label %${doneLbl}`);
      }
    } else {
      const v = this.emitExpr(valExpr);
      const tag = this.fresh("icse_tag");
      const isStr = this.fresh("icse_is");
      const strLbl = this.freshLabel("icse_str");
      this.emit(`${tag} = and i64 ${v}, -281474976710656`);
      this.emit(`${isStr} = icmp eq i64 ${tag}, -1688849860263936`);
      this.emitTerm(`br i1 ${isStr}, label %${strLbl}, label %${doneLbl}`);
      this.label(strLbl);
      const raw = this.fresh("icse_raw");
      const sp = this.fresh("icse_sp");
      const lp = this.fresh("icse_lp");
      lenReg = this.fresh("icse_lv");
      const lok = this.fresh("icse_lok");
      this.emit(`${raw} = and i64 ${v}, 281474976710655`);
      this.emit(`${sp} = inttoptr i64 ${raw} to ptr`);
      this.emit(`${lp} = getelementptr inbounds %VerinStr, ptr ${sp}, i32 0, i32 1`);
      this.emit(`${lenReg} = load i32, ptr ${lp}, align 4`);
      this.emit(`${lok} = icmp eq i32 ${lenReg}, ${k}`);
      if (k === 0) {
        this.emit(`store i1 ${lok}, ptr ${slot}, align 1`);
        this.emitTerm(`br label %${doneLbl}`);
        dpReg = "null";
      } else {
        const pp = this.fresh("icse_pp");
        dpReg = this.fresh("icse_dp");
        this.emit(`${pp} = getelementptr inbounds %VerinStr, ptr ${sp}, i32 0, i32 4`);
        this.emit(`${dpReg} = load ptr, ptr ${pp}, align 8`);
        this.emitTerm(`br i1 ${lok}, label %${cmpLbl}, label %${doneLbl}`);
      }
    }

    if (k > 0) {
      this.label(cmpLbl);
      let eqBit: string;
      if (k === 1) {
        const b8 = this.fresh("icse_b");
        eqBit = this.fresh("icse_eq");
        this.emit(`${b8} = load i8, ptr ${dpReg}, align 1`);
        this.emit(`${eqBit} = icmp eq i8 ${b8}, ${litStr.charCodeAt(0)}`);
      } else {
        const { sym } = this.strings.intern(litStr);
        const mc = this.fresh("icse_mc");
        eqBit = this.fresh("icse_eq");
        this.emit(`${mc} = call i32 @memcmp(ptr ${dpReg}, ptr ${sym}, ${sizeTy} ${k})`);
        this.emit(`${eqBit} = icmp eq i32 ${mc}, 0`);
      }
      this.emit(`store i1 ${eqBit}, ptr ${slot}, align 1`);
      this.emitTerm(`br label %${doneLbl}`);
    }

    this.label(doneLbl);
    const out = this.fresh("icse_out");
    this.emit(`${out} = load i1, ptr ${slot}, align 1`);
    if (negate) {
      const inv = this.fresh("icse_ne");
      this.emit(`${inv} = xor i1 ${out}, true`);
      return inv;
    }
    return out;
  }

  private static exprStructEq(a: Expr, b: Expr): boolean {
    if (a.kind !== b.kind) return false;
    switch (a.kind) {
      case "ident": return a.name === (b as any).name;
      case "int":
      case "float": return a.value === (b as any).value;
      case "bool": return a.value === (b as any).value;
      case "prop": return a.prop === (b as any).prop && LlvmFnBuilder.exprStructEq(a.object, (b as any).object);
      case "binary":
        return a.op === (b as any).op &&
          LlvmFnBuilder.exprStructEq(a.left, (b as any).left) &&
          LlvmFnBuilder.exprStructEq(a.right, (b as any).right);
      default: return false;
    }
  }

  private static matchConstLenSlice(expr: Expr): { obj: Expr; start: Expr; len: number } | null {
    if (
      expr.kind === "call" &&
      expr.callee.kind === "prop" &&
      expr.callee.prop === "slice" &&
      expr.args.length === 2 &&
      expr.namedArgs.length === 0
    ) {
      const [s, e] = expr.args;
      if (
        e.kind === "binary" &&
        e.op === "+" &&
        e.right.kind === "int" &&
        Number.isInteger(e.right.value) &&
        e.right.value >= 2 &&
        e.right.value <= 4 &&
        LlvmFnBuilder.exprStructEq(e.left, s)
      ) {
        return { obj: expr.callee.object, start: s, len: e.right.value };
      }
      if (
        s.kind === "binary" &&
        s.op === "+" &&
        s.right.kind === "int" &&
        e.kind === "binary" &&
        e.op === "+" &&
        e.right.kind === "int" &&
        LlvmFnBuilder.exprStructEq(s.left, e.left)
      ) {
        const d = e.right.value - s.right.value;
        if (Number.isInteger(d) && d >= 2 && d <= 4) {
          return { obj: expr.callee.object, start: s, len: d };
        }
      }
    }
    return null;
  }

  private emitSliceByteI32(sl: { obj: Expr; start: Expr }): string {
    if (isOptBetEnabled("zext_len_and_i64_str_bounds", true) && this.isKnownI64Expr(sl.start)) {
      return this.emitStrByteFromI64(sl.obj, this.emitI64Expr(sl.start));
    }
    return this.emitStrByteI32(sl.obj, this.emitI32Expr(sl.start));
  }

  private emitInlineConstSliceEqI1(
    sl: { obj: Expr; start: Expr; len: number },
    lit: string,
    negate: boolean,
  ): string | null {
    if (sl.obj.kind !== "ident") return null;
    const h = this.hoistedStrParams.get(sl.obj.name);
    if (!h || h.isStrReg !== "true") return null;
    const pos = this.emitI32Expr(sl.start);
    const slot = this.allocaSlot("i1", "sleq_");
    const nonNeg = this.fresh("sleq_nn");
    const chkLbl = this.freshLabel("sleq_chk");
    const cmpLbl = this.freshLabel("sleq_cmp");
    const slowLbl = this.freshLabel("sleq_slow");
    const doneLbl = this.freshLabel("sleq_done");
    this.emit(`store i1 ${negate ? "true" : "false"}, ptr ${slot}, align 1`);
    this.emit(`${nonNeg} = icmp sge i32 ${pos}, 0`);
    const expNN = this.fresh("sleq_enn");
    this.emit(`${expNN} = call i1 @llvm.expect.i1(i1 ${nonNeg}, i1 true)`);
    this.emitTerm(`br i1 ${expNN}, label %${chkLbl}, label %${slowLbl}`);

    this.label(chkLbl);
    const hasLen = this.fresh("sleq_hl");
    const maxPos = this.fresh("sleq_mp");
    const inb = this.fresh("sleq_ok");
    const allOk = this.fresh("sleq_aok");
    this.emit(`${hasLen} = icmp uge i32 ${h.lenReg}, ${sl.len}`);
    this.emit(`${maxPos} = sub i32 ${h.lenReg}, ${sl.len}`);
    this.emit(`${inb} = icmp ule i32 ${pos}, ${maxPos}`);
    this.emit(`${allOk} = and i1 ${hasLen}, ${inb}`);
    this.emitTerm(`br i1 ${allOk}, label %${cmpLbl}, label %${doneLbl}`);

    this.label(cmpLbl);
    let eqAcc = "";
    for (let i = 0; i < sl.len; i++) {
      const pOff = i === 0 ? pos : (() => { const t = this.fresh("sleq_o"); this.emit(`${t} = add nuw i32 ${pos}, ${i}`); return t; })();
      const bp = this.fresh("sleq_bp");
      const b8 = this.fresh("sleq_b");
      const eq = this.fresh("sleq_c");
      this.emit(`${bp} = getelementptr inbounds i8, ptr ${h.dpReg}, i32 ${pOff}`);
      this.emit(`${b8} = load i8, ptr ${bp}, align 1`);
      this.emit(`${eq} = icmp eq i8 ${b8}, ${lit.charCodeAt(i)}`);
      if (i === 0) {
        eqAcc = eq;
      } else {
        const nextAcc = this.fresh("sleq_and");
        this.emit(`${nextAcc} = and i1 ${eqAcc}, ${eq}`);
        eqAcc = nextAcc;
      }
    }
    if (negate) {
      const neq = this.fresh("sleq_ne");
      this.emit(`${neq} = xor i1 ${eqAcc}, true`);
      this.emit(`store i1 ${neq}, ptr ${slot}, align 1`);
    } else {
      this.emit(`store i1 ${eqAcc}, ptr ${slot}, align 1`);
    }
    this.emitTerm(`br label %${doneLbl}`);

    this.label(slowLbl);
    const endPos = this.fresh("sleq_ep");
    const slVal = this.fresh("sleq_sv");
    const { sym, byteLen } = this.strings.intern(lit);
    const litVal = this.fresh("sleq_lv");
    const eqI = this.fresh("sleq_eqi");
    const eqB = this.fresh("sleq_eqb");
    this.emit(`${endPos} = add i32 ${pos}, ${sl.len}`);
    this.emit(`${slVal} = call i64 @verin_str_slice3(ptr %m, i64 ${h.valReg}, i32 ${pos}, i32 ${endPos}) cold`);
    this.emit(`${litVal} = call i64 @verin_str_lit(ptr %m, ptr ${sym}, i32 ${byteLen}) cold`);
    this.emit(`${eqI} = call i32 @verin_val_eq_i32(i64 ${slVal}, i64 ${litVal}) cold`);
    this.emit(`${eqB} = icmp ${negate ? "eq" : "ne"} i32 ${eqI}, 0`);
    this.emit(`store i1 ${eqB}, ptr ${slot}, align 1`);
    this.emitTerm(`br label %${doneLbl}`);

    this.label(doneLbl);
    const out = this.fresh("sleq_out");
    this.emit(`${out} = load i1, ptr ${slot}, align 1`);
    return out;
  }

  private static matchSingleByteSlice(expr: Expr): { obj: Expr; start: Expr } | null {
    if (
      expr.kind === "call" &&
      expr.callee.kind === "prop" &&
      expr.callee.prop === "slice" &&
      expr.args.length === 2 &&
      expr.namedArgs.length === 0
    ) {
      const [s, e] = expr.args;
      // Match `s.slice(x, x + 1)` or `s.slice(x + k, x + (k+1))`
      if (
        e.kind === "binary" &&
        e.op === "+" &&
        e.right.kind === "int" &&
        e.right.value === 1 &&
        LlvmFnBuilder.exprStructEq(e.left, s)
      ) {
        return { obj: expr.callee.object, start: s };
      }
      if (
        s.kind === "binary" &&
        s.op === "+" &&
        s.right.kind === "int" &&
        e.kind === "binary" &&
        e.op === "+" &&
        e.right.kind === "int" &&
        e.right.value === s.right.value + 1 &&
        LlvmFnBuilder.exprStructEq(s.left, e.left)
      ) {
        return { obj: expr.callee.object, start: s };
      }
      if (s.kind === "int" && e.kind === "int" && e.value === s.value + 1) {
        return { obj: expr.callee.object, start: s };
      }
    }
    return null;
  }

  /** Detects `xs | where(. != target)` directly OR via a 1-statement helper `fn f(a, b) { return a | where(. != b) }`. */
  private matchWhereNotEq(expr: Expr, durableName: string): Expr | null {
    if (
      expr.kind === "pipe" &&
      expr.left.kind === "ident" &&
      expr.left.name === durableName &&
      expr.stage.kind === "verb" &&
      expr.stage.name === "where" &&
      expr.stage.args.length === 1
    ) {
      const pred = expr.stage.args[0];
      if (pred.kind === "binary" && pred.op === "!=") {
        if (pred.left.kind === "subject") return pred.right;
        if (pred.right.kind === "subject") return pred.left;
      }
    }
    if (expr.kind === "call" && expr.callee.kind === "ident" && expr.args.length === 2 && expr.args[0].kind === "ident" && expr.args[0].name === durableName) {
      const fnDecl = this.ir.checked.program.fns.find((f) => f.name === expr.callee.kind && false) ??
        this.ir.checked.program.fns.find((f) => f.name === (expr.callee as Extract<Expr, { kind: "ident" }>).name);
      if (fnDecl && fnDecl.params.length === 2 && fnDecl.body.length === 1) {
        const st = fnDecl.body[0];
        const retExpr = st.kind === "return" ? st.value : st.kind === "expr" ? st.expr : undefined;
        if (
          retExpr &&
          retExpr.kind === "pipe" &&
          retExpr.left.kind === "ident" &&
          retExpr.left.name === fnDecl.params[0].name &&
          retExpr.stage.kind === "verb" &&
          retExpr.stage.name === "where" &&
          retExpr.stage.args.length === 1
        ) {
          const pred = retExpr.stage.args[0];
          if (
            pred.kind === "binary" &&
            pred.op === "!=" &&
            ((pred.left.kind === "subject" && pred.right.kind === "ident" && pred.right.name === fnDecl.params[1].name) ||
              (pred.right.kind === "subject" && pred.left.kind === "ident" && pred.left.name === fnDecl.params[1].name))
          ) {
            return expr.args[1];
          }
        }
      }
    }
    return null;
  }

  emitStrLit(s: string): string {
    const { sstrSym } = this.strings.intern(s);
    const pi = this.fresh("sp");
    const res = this.fresh("str");
    this.emit(`${pi} = ptrtoint ptr ${sstrSym} to i64`);
    this.emit(`${res} = or i64 ${pi}, ${VERIN_TAG_STR}`);
    return res;
  }

  emitNumExpr(expr: Expr): string {
    const sysNum = this.sysEmitter.tryEmitNum(expr);
    if (sysNum !== null) return sysNum;
    const simdNum = this.simdEmitter.tryEmitScalarNum(expr);
    if (simdNum !== null) return simdNum;
    switch (expr.kind) {
      case "int":
      case "float":
        return llvmDouble(expr.value);
      case "ident": {
        const loc = this.localSlots.get(expr.name);
        if (loc) {
          if (loc.ty === "f64") {
            const r = this.fresh("d");
            this.emit(`${r} = load double, ptr ${loc.ptr}, align 8`);
            return r;
          }
          if (loc.ty === "u32") {
            const u = this.fresh("u");
            const r = this.fresh("ud");
            this.emit(`${u} = load i32, ptr ${loc.ptr}, align 4`);
            this.emit(`${r} = uitofp i32 ${u} to double`);
            return r;
          }
          if (loc.ty === "i64") {
            const iv = this.fresh("iv");
            const r = this.fresh("id");
            this.emit(`${iv} = load i64, ptr ${loc.ptr}, align 8`);
            this.emit(`${r} = sitofp i64 ${iv} to double`);
            return r;
          }
          const v = this.fresh("v");
          const d = this.fresh("d");
          this.emit(`${v} = load i64, ptr ${loc.ptr}, align 8`);
          this.emit(`${d} = call double @verin_unbox_f64(i64 ${v})`);
          return d;
        }
        const fld = this.lookupDurable(expr.name);
        if (fld) {
          const p = this.emitFieldPtr(fld.structFieldIdx);
          if (fld.irType === "f64") {
            const r = this.fresh("d");
            this.emit(`${r} = load double, ptr ${p}, align 8`);
            return r;
          }
          const v = this.fresh("v");
          const d = this.fresh("d");
          this.emit(`${v} = load i64, ptr ${p}, align 8`);
          this.emit(`${d} = call double @verin_unbox_f64(i64 ${v})`);
          return d;
        }
        const v = this.emitExpr(expr);
        const d = this.fresh("d");
        this.emit(`${d} = call double @verin_unbox_f64(i64 ${v})`);
        return d;
      }
      case "index":
        if (expr.index.kind !== "range" && expr.object.kind === "ident") {
          const cl = this.constRodataLists.get(expr.object.name);
          if (cl && cl.kind === "i64") {
            const idx = this.emitI32Expr(expr.index);
            const inb = this.fresh("cl_ok");
            const inbLbl = this.freshLabel("cl_inb");
            const doneLbl = this.freshLabel("cl_done");
            const slot = this.allocaSlot("double", "cl_r_");
            this.emit(`store double 0.0, ptr ${slot}, align 8`);
            this.emit(`${inb} = icmp ult i32 ${idx}, ${cl.len}`);
            this.emitTerm(`br i1 ${inb}, label %${inbLbl}, label %${doneLbl}`);
            this.label(inbLbl);
            const ep = this.fresh("cl_ep");
            const lv = this.fresh("cl_lv");
            const dv = this.fresh("cl_dv");
            this.emit(`${ep} = getelementptr inbounds [${cl.len} x i64], ptr ${cl.sym}, i32 0, i32 ${idx}`);
            this.emit(`${lv} = load i64, ptr ${ep}, align 8`);
            this.emit(`${dv} = sitofp i64 ${lv} to double`);
            this.emit(`store double ${dv}, ptr ${slot}, align 8`);
            this.emitTerm(`br label %${doneLbl}`);
            this.label(doneLbl);
            const out = this.fresh("cl_out");
            this.emit(`${out} = load double, ptr ${slot}, align 8`);
            return out;
          }
          const sa = this.localStackArrays.get(expr.object.name);
          if (sa) {
            const idx = this.emitI32Expr(expr.index);
            const inb = this.fresh("sa_ok");
            const inbLbl = this.freshLabel("sa_inb");
            const doneLbl = this.freshLabel("sa_done");
            const slot = this.allocaSlot("double", "sa_r_");
            this.emit(`store double 0.0, ptr ${slot}, align 8`);
            this.emit(`${inb} = icmp ult i32 ${idx}, ${sa.len}`);
            this.emitTerm(`br i1 ${inb}, label %${inbLbl}, label %${doneLbl}`);
            this.label(inbLbl);
            const ep = this.fresh("sa_ep");
            const lv = this.fresh("sa_lv");
            this.emit(`${ep} = getelementptr inbounds [${sa.len} x ${sa.irTy}], ptr ${sa.ptr}, i32 0, i32 ${idx}`);
            this.emit(`${lv} = load ${sa.irTy}, ptr ${ep}, align ${sa.align}`);
            if (sa.elemType === "f64") {
              this.emit(`store double ${lv}, ptr ${slot}, align 8`);
            } else if (sa.elemType === "f32") {
              const dv = this.fresh("sa_dv");
              this.emit(`${dv} = fpext float ${lv} to double`);
              this.emit(`store double ${dv}, ptr ${slot}, align 8`);
            } else {
              const conv = sa.elemType.startsWith("u") ? "uitofp" : "sitofp";
              const dv = this.fresh("sa_dv");
              this.emit(`${dv} = ${conv} ${sa.irTy} ${lv} to double`);
              this.emit(`store double ${dv}, ptr ${slot}, align 8`);
            }
            this.emitTerm(`br label %${doneLbl}`);
            this.label(doneLbl);
            const out = this.fresh("sa_out");
            this.emit(`${out} = load double, ptr ${slot}, align 8`);
            return out;
          }
          const ht = this.hoistedLoopTbufs.get(expr.object.name);
          const hAff = ht ? this.matchHoistedIterAffine(expr.index, ht.iterVar) : undefined;
          if (ht && hAff !== undefined && hAff.stride === ht.stride && hAff.off >= ht.minOff && hAff.off <= ht.maxOff) {
            const idx = this.emitI32Expr(expr.index);
            const ep = this.fresh("htf_ep");
            if (ht.elemType === "f64") {
              const lv = this.fresh("htf_v");
              this.emit(`${ep} = getelementptr inbounds double, ptr ${ht.dpReg}, i32 ${idx}`);
              this.emit(`${lv} = load double, ptr ${ep}, align 8`);
              return lv;
            }
            if (ht.elemType === "f32") {
              const lv = this.fresh("htf_v");
              const dv = this.fresh("htf_d");
              this.emit(`${ep} = getelementptr inbounds float, ptr ${ht.dpReg}, i32 ${idx}`);
              this.emit(`${lv} = load float, ptr ${ep}, align 4`);
              this.emit(`${dv} = fpext float ${lv} to double`);
              return dv;
            }
            const irMap: Record<string, { ty: string; align: number; conv: "uitofp" | "sitofp" }> = {
              u8: { ty: "i8", align: 1, conv: "uitofp" }, i8: { ty: "i8", align: 1, conv: "sitofp" },
              u16: { ty: "i16", align: 2, conv: "uitofp" }, i16: { ty: "i16", align: 2, conv: "sitofp" },
              u32: { ty: "i32", align: 4, conv: "uitofp" }, i32: { ty: "i32", align: 4, conv: "sitofp" },
              u64: { ty: "i64", align: 8, conv: "uitofp" }, i64: { ty: "i64", align: 8, conv: "sitofp" },
            };
            const spec = irMap[ht.elemType] ?? irMap.i32;
            const lv = this.fresh("htf_v");
            const dv = this.fresh("htf_d");
            this.emit(`${ep} = getelementptr inbounds ${spec.ty}, ptr ${ht.dpReg}, i32 ${idx}`);
            this.emit(`${lv} = load ${spec.ty}, ptr ${ep}, align ${spec.align}`);
            this.emit(`${dv} = ${spec.conv} ${spec.ty} ${lv} to double`);
            return dv;
          }
          const elemType = this.localNumArrayElem.get(expr.object.name) ?? (!this.localSlots.has(expr.object.name) ? this.ir.durableNumArrays.get(expr.object.name) : undefined);
          if (elemType) {
            const hoisted = this.resolveHoistedTbufPtrLen(expr.object);
            const obj = hoisted ? "" : this.emitExpr(expr.object);
            const idx64 = this.emitI64Expr(expr.index);
            return this.emitInlineTbufGetF64(obj, idx64, elemType, hoisted);
          }
        }
        if (expr.object.kind === "prop" && expr.index.kind !== "range") {
          const col = this.resolveSoaCol(expr.object);
          if (col) {
            const ht = this.hoistedLoopTbufs.get(col.key);
            const hAff = ht ? this.matchHoistedIterAffine(expr.index, ht.iterVar) : undefined;
            if (ht && hAff !== undefined && hAff.stride === ht.stride && hAff.off >= ht.minOff && hAff.off <= ht.maxOff) {
              const idx = this.emitI32Expr(expr.index);
              const ep = this.fresh("htf_ep");
              if (ht.elemType === "f64") {
                const lv = this.fresh("htf_v");
                this.emit(`${ep} = getelementptr inbounds double, ptr ${ht.dpReg}, i32 ${idx}`);
                this.emit(`${lv} = load double, ptr ${ep}, align 8`);
                return lv;
              }
              if (ht.elemType === "f32") {
                const lv = this.fresh("htf_v");
                const dv = this.fresh("htf_d");
                this.emit(`${ep} = getelementptr inbounds float, ptr ${ht.dpReg}, i32 ${idx}`);
                this.emit(`${lv} = load float, ptr ${ep}, align 4`);
                this.emit(`${dv} = fpext float ${lv} to double`);
                return dv;
              }
              const irMap: Record<string, { ty: string; align: number; conv: "uitofp" | "sitofp" }> = {
                u8: { ty: "i8", align: 1, conv: "uitofp" }, i8: { ty: "i8", align: 1, conv: "sitofp" },
                u16: { ty: "i16", align: 2, conv: "uitofp" }, i16: { ty: "i16", align: 2, conv: "sitofp" },
                u32: { ty: "i32", align: 4, conv: "uitofp" }, i32: { ty: "i32", align: 4, conv: "sitofp" },
                u64: { ty: "i64", align: 8, conv: "uitofp" }, i64: { ty: "i64", align: 8, conv: "sitofp" },
              };
              const spec = irMap[ht.elemType] ?? irMap.i32;
              const lv = this.fresh("htf_v");
              const dv = this.fresh("htf_d");
              this.emit(`${ep} = getelementptr inbounds ${spec.ty}, ptr ${ht.dpReg}, i32 ${idx}`);
              this.emit(`${lv} = load ${spec.ty}, ptr ${ep}, align ${spec.align}`);
              this.emit(`${dv} = ${spec.conv} ${spec.ty} ${lv} to double`);
              return dv;
            }
            const obj = this.emitExpr(expr.object);
            const idx64 = this.emitI64Expr(expr.index);
            return this.emitInlineTbufGetF64(obj, idx64, col.elemType);
          }
          const sfElem = this.resolveStructNumArrayField(expr.object);
          if (sfElem) {
            const obj = this.emitExpr(expr.object);
            const idx64 = this.emitI64Expr(expr.index);
            return this.emitInlineTbufGetF64(obj, idx64, sfElem);
          }
        }
        if (expr.index.kind !== "range" && this.isNumeric(expr.index)) {
          const obj = this.emitExpr(expr.object);
          const idx = this.emitI32Expr(expr.index);
          const tag = this.fresh("igf_t");
          const isTbuf = this.fresh("igf_tb");
          const isList = this.fresh("igf_l");
          const isFast = this.fresh("igf_ok");
          const fastLbl = this.freshLabel("igf_fast");
          const slowLbl = this.freshLabel("igf_slow");
          const doneLbl = this.freshLabel("igf_done");
          const slot = this.allocaSlot("double", "igf_r_");
          this.emit(`${tag} = and i64 ${obj}, -281474976710656`);
          this.emit(`${isTbuf} = icmp eq i64 ${tag}, -562949953421312`);
          this.emit(`${isList} = icmp eq i64 ${tag}, -1407374883553280`);
          this.emit(`${isFast} = or i1 ${isTbuf}, ${isList}`);
          this.emitTerm(`br i1 ${isFast}, label %${fastLbl}, label %${slowLbl}`);
          this.label(fastLbl);
          const fv = this.fresh("igf_fv");
          this.emit(`${fv} = call double @verin_tbuf_get_f64(i64 ${obj}, i32 ${idx})`);
          this.emit(`store double ${fv}, ptr ${slot}, align 8`);
          this.emitTerm(`br label %${doneLbl}`);
          this.label(slowLbl);
          const sv = this.fresh("igf_sv");
          const sd = this.fresh("igf_sd");
          this.emit(`${sv} = call i64 @verin_get_index_i32(ptr %m, i64 ${obj}, i32 ${idx}) cold`);
          this.emit(`${sd} = call double @verin_unbox_f64(i64 ${sv}) cold`);
          this.emit(`store double ${sd}, ptr ${slot}, align 8`);
          this.emitTerm(`br label %${doneLbl}`);
          this.label(doneLbl);
          const out = this.fresh("igf_out");
          this.emit(`${out} = load double, ptr ${slot}, align 8`);
          return out;
        }
        break;
      case "prop":
        if (expr.object.kind === "ident") {
          const ev = this.resolveEnumConst(expr.object.name, expr.prop);
          if (ev !== undefined) return llvmDouble(ev);
          if (expr.prop === "len" && this.localStackArrays.has(expr.object.name)) {
            return llvmDouble(this.localStackArrays.get(expr.object.name)!.len);
          }
          if (expr.prop === "pos" && this.localCursors.has(expr.object.name)) {
            const obj = this.emitExpr(expr.object);
            const pos = this.emitInlineCursorPosI32(obj);
            const d = this.fresh("posd");
            this.emit(`${d} = uitofp i32 ${pos} to double`);
            return d;
          }
          if (
            expr.prop === "len" &&
            (this.localNumArrayElem.has(expr.object.name) ||
              (!this.localSlots.has(expr.object.name) && this.ir.durableNumArrays.has(expr.object.name)))
          ) {
            const obj = this.emitExpr(expr.object);
            const raw = this.fresh("tl_raw");
            const tp = this.fresh("tl_p");
            const lp = this.fresh("tl_lp");
            const n = this.fresh("tl_n");
            const d = this.fresh("tl_d");
            this.emit(`${raw} = and i64 ${obj}, 281474976710655`);
            this.emit(`${tp} = inttoptr i64 ${raw} to ptr`);
            this.emit(`${lp} = getelementptr inbounds %VerinTypedBuf, ptr ${tp}, i32 0, i32 1`);
            this.emit(`${n} = load i32, ptr ${lp}, align 4`);
            this.emit(`${d} = sitofp i32 ${n} to double`);
            return d;
          }
          if (expr.prop === "len" && this.localSoaType.has(expr.object.name)) {
            const obj = this.emitExpr(expr.object);
            const raw = this.fresh("sl_raw");
            const sp = this.fresh("sl_p");
            const fp0 = this.fresh("sl_f0");
            const col0 = this.fresh("sl_c0");
            this.emit(`${raw} = and i64 ${obj}, 281474976710655`);
            this.emit(`${sp} = inttoptr i64 ${raw} to ptr`);
            this.emit(`${fp0} = getelementptr inbounds %VerinStructHdr, ptr ${sp}, i32 1`);
            this.emit(`${col0} = load i64, ptr ${fp0}, align 8`);
            const n = this.emitInlineValLenI32(col0);
            const d = this.fresh("sl_d");
            this.emit(`${d} = sitofp i32 ${n} to double`);
            return d;
          }
        }
        if (expr.prop === "pos") {
          const obj = this.emitExpr(expr.object);
          const tag = this.fresh("ptag");
          const isCur = this.fresh("pisc");
          const fastLbl = this.freshLabel("pos_fast");
          const slowLbl = this.freshLabel("pos_slow");
          const doneLbl = this.freshLabel("pos_done");
          const slot = this.allocaSlot("double", "pos_r_");
          this.emit(`${tag} = and i64 ${obj}, ${VERIN_TAG_MASK_S}`);
          this.emit(`${isCur} = icmp eq i64 ${tag}, ${VERIN_TAG_CURSOR_S}`);
          this.emitTerm(`br i1 ${isCur}, label %${fastLbl}, label %${slowLbl}`);
          this.label(fastLbl);
          const pos = this.emitInlineCursorPosI32(obj);
          const pd = this.fresh("posd");
          this.emit(`${pd} = uitofp i32 ${pos} to double`);
          this.emit(`store double ${pd}, ptr ${slot}, align 8`);
          this.emitTerm(`br label %${doneLbl}`);
          this.label(slowLbl);
          const { sstrSym } = this.strings.intern("pos");
          const pv = this.fresh("pv");
          const pvd = this.fresh("pvd");
          this.emit(`${pv} = call i64 @verin_get_prop_sstr(ptr %m, i64 ${obj}, ptr ${sstrSym})`);
          this.emit(`${pvd} = call double @verin_unbox_f64(i64 ${pv})`);
          this.emit(`store double ${pvd}, ptr ${slot}, align 8`);
          this.emitTerm(`br label %${doneLbl}`);
          this.label(doneLbl);
          const out = this.fresh("pos_o");
          this.emit(`${out} = load double, ptr ${slot}, align 8`);
          return out;
        }
        if (expr.prop === "len") {
          const n = this.emitStrValLenI32(expr.object);
          const d = this.fresh("d");
          this.emit(`${d} = sitofp i32 ${n} to double`);
          return d;
        }
        {
          const stName = this.inferStructType(expr.object);
          const sLayout = stName ? this.scalarStructs.get(stName) : undefined;
          const fld = sLayout?.fields.find((f) => f.name === expr.prop);
          if (sLayout && fld && fld.kind === "f64") {
            if (expr.object.kind === "ident") {
              const loc = this.localSlots.get(expr.object.name);
              if (loc && loc.ty === "sval" && loc.structName === stName) {
                const fp = this.fresh("sfp");
                const fv = this.fresh("sfv");
                this.emit(`${fp} = getelementptr inbounds ${sLayout.llTypeName}, ptr ${loc.ptr}, i32 0, i32 ${fld.idx}`);
                this.emit(`${fv} = load double, ptr ${fp}, align 8`);
                return fv;
              }
            }
            if (
              expr.object.kind === "struct_lit" ||
              expr.object.kind === "struct_with" ||
              (expr.object.kind === "call" && expr.object.callee.kind === "ident" && this.userFnAbis.get(expr.object.callee.name)?.retAbi === `struct:${stName}`)
            ) {
              const sv = this.emitScalarStructExpr(expr.object, stName!);
              const fv = this.fresh("sfe");
              this.emit(`${fv} = extractvalue ${sLayout.llTypeName} ${sv}, ${fld.idx}`);
              return fv;
            }
          }
          if (stName) {
            const sf = this.resolveStructScalarField(expr);
            const slotIdx = this.structFieldIdx.get(stName)?.get(expr.prop);
            if ((sf === "int" || sf === "float") && slotIdx !== undefined) {
              const fv = this.emitStructFieldVal(expr.object, stName, slotIdx, expr.prop);
              return this.emitInlineUnboxF64(fv);
            }
          }
        }
        break;
      case "subject":
        if (this.f64PipeSubjects.length > 0) {
          return this.f64PipeSubjects[this.f64PipeSubjects.length - 1]!;
        }
        if (this.u32PipeSubjects.length > 0) {
          const d = this.fresh("sud");
          this.emit(`${d} = uitofp i32 ${this.u32PipeSubjects[this.u32PipeSubjects.length - 1]} to double`);
          return d;
        }
        break;
      case "pipe": {
        const bw = this.tryEmitPipeBitwiseNum(expr.left, expr.stage);
        if (bw !== null) return bw;
        break;
      }
      case "call": {
        if (expr.callee.kind === "ident" && this.userFnNames.has(expr.callee.name)) {
          const abi = this.userFnAbis.get(expr.callee.name);
          if (abi && abi.retAbi === "f64") {
            return this.emitUserFnCallRaw(expr.callee.name, expr).reg;
          }
          if (abi && abi.retAbi === "i64") {
            const iv = this.emitUserFnCallRaw(expr.callee.name, expr).reg;
            const d = this.fresh("fnid");
            this.emit(`${d} = sitofp i64 ${iv} to double`);
            return d;
          }
        }
        const bw = this.tryEmitBitwiseCallNum(expr);
        if (bw !== null) return bw;
        if (
          expr.callee.kind === "ident" &&
          expr.args.length >= 1 &&
          ["i8", "u8", "i16", "u16", "i32", "u32", "i64", "u64", "f32", "f64"].includes(expr.callee.name)
        ) {
          const cn = expr.callee.name;
          if (cn === "f32" || cn === "f64") return this.emitNumExpr(expr.args[0]);
          const inner = this.emitNumExpr(expr.args[0]);
          if (cn === "i64" || cn === "u64") {
            const d = this.fresh("ti");
            this.emit(`${d} = call double @llvm.trunc.f64(double ${inner})`);
            return d;
          }
          const a64 = this.fresh("c64");
          const a32 = this.fresh("c32");
          this.emit(`${a64} = fptosi double ${inner} to i64`);
          this.emit(`${a32} = trunc i64 ${a64} to i32`);
          const res = this.fresh("cm");
          const d = this.fresh("cd");
          if (cn === "u8") { this.emit(`${res} = and i32 ${a32}, 255`); this.emit(`${d} = uitofp i32 ${res} to double`); }
          else if (cn === "u16") { this.emit(`${res} = and i32 ${a32}, 65535`); this.emit(`${d} = uitofp i32 ${res} to double`); }
          else if (cn === "u32") { this.emit(`${d} = uitofp i32 ${a32} to double`); }
          else if (cn === "i8") { const t8 = this.fresh("t8"); this.emit(`${t8} = trunc i32 ${a32} to i8`); this.emit(`${res} = sext i8 ${t8} to i32`); this.emit(`${d} = sitofp i32 ${res} to double`); }
          else if (cn === "i16") { const t16 = this.fresh("t16"); this.emit(`${t16} = trunc i32 ${a32} to i16`); this.emit(`${res} = sext i16 ${t16} to i32`); this.emit(`${d} = sitofp i32 ${res} to double`); }
          else { this.emit(`${d} = sitofp i32 ${a32} to double`); }
          return d;
        }
        if (expr.callee.kind === "ident" && expr.callee.name === "int" && expr.args.length >= 1) {
          const a0 = expr.args[0];
          if (
            a0.kind === "call" &&
            a0.callee.kind === "prop" &&
            a0.callee.object.kind === "ident" &&
            a0.callee.object.name === "math" &&
            (a0.callee.prop === "floor" || a0.callee.prop === "ceil" || a0.callee.prop === "round") &&
            a0.args.length === 1
          ) {
            return this.emitNumExpr(a0);
          }
          if (isOptBetEnabled("inline_to_int", true) && this.isKnownI64Expr(a0)) {
            const iv = this.emitI64Expr(a0);
            const d = this.fresh("ti_i");
            this.emit(`${d} = sitofp i64 ${iv} to double`);
            return d;
          }
          if (this.isNumeric(a0)) {
            const inner = this.emitNumExpr(a0);
            const d = this.fresh("ti");
            this.emit(`${d} = call double @llvm.trunc.f64(double ${inner})`);
            return d;
          }
          const v = this.emitExpr(a0);
          const d = this.fresh("d");
          this.emit(`${d} = call double @verin_to_int(i64 ${v})`);
          return d;
        }
        if (expr.callee.kind === "ident" && expr.callee.name === "float" && expr.args.length >= 1) {
          if (this.isNumeric(expr.args[0])) {
            return this.emitNumExpr(expr.args[0]);
          }
          const v = this.emitExpr(expr.args[0]);
          const d = this.fresh("d");
          this.emit(`${d} = call double @verin_unbox_f64(i64 ${v})`);
          return d;
        }
        // Hardware LLVM f64 bitcast intrinsics: f64.toBits/fromBits/bitsLo/bitsHi/fromHalves
        if (expr.callee.kind === "prop" && expr.callee.object.kind === "ident" && expr.callee.object.name === "f64") {
          const fp = expr.callee.prop;
          if (fp === "toBits" && expr.args.length === 1) {
            const d = this.emitNumExpr(expr.args[0]);
            const b = this.fresh("fb");
            const r = this.fresh("fbd");
            this.emit(`${b} = bitcast double ${d} to i64`);
            this.emit(`${r} = sitofp i64 ${b} to double`);
            return r;
          }
          if (fp === "fromBits" && expr.args.length === 1) {
            const b = this.emitI64Expr(expr.args[0]);
            const r = this.fresh("ffb");
            this.emit(`${r} = bitcast i64 ${b} to double`);
            return r;
          }
          if (fp === "bitsLo" && expr.args.length === 1) {
            const d = this.emitNumExpr(expr.args[0]);
            const b = this.fresh("fbl");
            const lo = this.fresh("fbl32");
            const r = this.fresh("fbld");
            this.emit(`${b} = bitcast double ${d} to i64`);
            this.emit(`${lo} = trunc i64 ${b} to i32`);
            this.emit(`${r} = uitofp i32 ${lo} to double`);
            return r;
          }
          if (fp === "bitsHi" && expr.args.length === 1) {
            const d = this.emitNumExpr(expr.args[0]);
            const b = this.fresh("fbh");
            const sh = this.fresh("fbhs");
            const hi = this.fresh("fbh32");
            const r = this.fresh("fbhd");
            this.emit(`${b} = bitcast double ${d} to i64`);
            this.emit(`${sh} = lshr i64 ${b}, 32`);
            this.emit(`${hi} = trunc i64 ${sh} to i32`);
            this.emit(`${r} = uitofp i32 ${hi} to double`);
            return r;
          }
          if (fp === "truncSat" && expr.args.length === 1) {
            const d = this.emitNumExpr(expr.args[0]);
            const iv = this.fresh("ftsi");
            const r = this.fresh("ftsd");
            this.emit(`${iv} = call i64 @llvm.fptosi.sat.i64.f64(double ${d})`);
            this.emit(`${r} = sitofp i64 ${iv} to double`);
            return r;
          }
          if (fp === "truncSat32" && expr.args.length === 1) {
            const d = this.emitNumExpr(expr.args[0]);
            const iv = this.fresh("fts32i");
            const r = this.fresh("fts32d");
            this.emit(`${iv} = call i32 @llvm.fptosi.sat.i32.f64(double ${d})`);
            this.emit(`${r} = sitofp i32 ${iv} to double`);
            return r;
          }
          if (fp === "fromHalves" && expr.args.length === 2) {
            const lo = this.emitExprAsU32(expr.args[0]);
            const hi = this.emitExprAsU32(expr.args[1]);
            const lo64 = this.fresh("flo64");
            const hi64 = this.fresh("fhi64");
            const hiSh = this.fresh("fhish");
            const comb = this.fresh("fcomb");
            const r = this.fresh("ffh");
            this.emit(`${lo64} = zext i32 ${lo} to i64`);
            this.emit(`${hi64} = zext i32 ${hi} to i64`);
            this.emit(`${hiSh} = shl i64 ${hi64}, 32`);
            this.emit(`${comb} = or i64 ${hiSh}, ${lo64}`);
            this.emit(`${r} = bitcast i64 ${comb} to double`);
            return r;
          }
        }
        // Hardware LLVM math intrinsics (zero VerinList allocation, single SSE/AVX/ALU instruction!)
        if (expr.callee.kind === "prop" && expr.callee.object.kind === "ident" && expr.callee.object.name === "math") {
          const fn = expr.callee.prop;
          if ((fn === "bxor" || fn === "band" || fn === "bor" || fn === "bshl" || fn === "bshr" || fn === "imul" || fn === "uadd" || fn === "rotl") && expr.args.length === 2) {
            if (isOptBetEnabled("math_bitwise_i32_fusion", true)) {
              const r = this.emitBitwiseOpI32(fn, () => this.emitExprAsU32(expr.args[0]), () => this.emitExprAsU32(expr.args[1]));
              if (r !== null) {
                const d = this.fresh("bwd");
                this.emit(`${d} = uitofp i32 ${r} to double`);
                return d;
              }
            }
            const da = this.emitNumExpr(expr.args[0]);
            const db = this.emitNumExpr(expr.args[1]);
            const a64 = this.fresh("a64");
            const b64 = this.fresh("b64");
            const a = this.fresh("a32");
            const b = this.fresh("b32");
            this.emit(`${a64} = fptosi double ${da} to i64`);
            this.emit(`${a} = trunc i64 ${a64} to i32`);
            this.emit(`${b64} = fptosi double ${db} to i64`);
            this.emit(`${b} = trunc i64 ${b64} to i32`);
            const r = this.fresh("bw");
            const d = this.fresh("bwd");
            if (fn === "bxor") this.emit(`${r} = xor i32 ${a}, ${b}`);
            else if (fn === "band") this.emit(`${r} = and i32 ${a}, ${b}`);
            else if (fn === "bor") this.emit(`${r} = or i32 ${a}, ${b}`);
            else if (fn === "imul") this.emit(`${r} = mul i32 ${a}, ${b}`);
            else if (fn === "uadd") this.emit(`${r} = add i32 ${a}, ${b}`);
            else if (fn === "rotl") this.emit(`${r} = call i32 @llvm.fshl.i32(i32 ${a}, i32 ${a}, i32 ${b})`);
            else if (fn === "bshl") {
              const sh = this.fresh("sh");
              this.emit(`${sh} = and i32 ${b}, 31`);
              this.emit(`${r} = shl i32 ${a}, ${sh}`);
            } else {
              const sh = this.fresh("sh");
              this.emit(`${sh} = and i32 ${b}, 31`);
              this.emit(`${r} = lshr i32 ${a}, ${sh}`);
            }
            this.emit(`${d} = uitofp i32 ${r} to double`);
            return d;
          }
          if (fn === "abs" && expr.args.length === 1) {
            const a = this.emitNumExpr(expr.args[0]);
            const r = this.fresh("mabs");
            this.emit(`${r} = call double @llvm.fabs.f64(double ${a})`);
            return r;
          }
          if (fn === "floor" && expr.args.length === 1) {
            const a = this.emitNumExpr(expr.args[0]);
            const r = this.fresh("mflr");
            this.emit(`${r} = call double @llvm.floor.f64(double ${a})`);
            return r;
          }
          if (fn === "ceil" && expr.args.length === 1) {
            const a = this.emitNumExpr(expr.args[0]);
            const r = this.fresh("mcl");
            this.emit(`${r} = call double @llvm.ceil.f64(double ${a})`);
            return r;
          }
          if (fn === "round" && expr.args.length === 1) {
            const a = this.emitNumExpr(expr.args[0]);
            const h = this.fresh("mrh");
            const r = this.fresh("mrnd");
            this.emit(`${h} = fadd double ${a}, 5.0e-1`);
            this.emit(`${r} = call double @llvm.floor.f64(double ${h})`);
            return r;
          }
          if (fn === "pow" && expr.args.length === 2) {
            const a = this.emitNumExpr(expr.args[0]);
            const b = this.emitNumExpr(expr.args[1]);
            const r = this.fresh("mpow");
            this.emit(`${r} = call double @llvm.pow.f64(double ${a}, double ${b})`);
            return r;
          }
          if ((fn === "min" || fn === "max") && expr.args.length >= 2) {
            const intrinsic = fn === "min" ? "@llvm.minnum.f64" : "@llvm.maxnum.f64";
            let acc = this.emitNumExpr(expr.args[0]);
            for (let i = 1; i < expr.args.length; i++) {
              const nxt = this.emitNumExpr(expr.args[i]);
              const r = this.fresh(fn === "min" ? "mmin" : "mmax");
              this.emit(`${r} = call double ${intrinsic}(double ${acc}, double ${nxt})`);
              acc = r;
            }
            return acc;
          }
        }
        if (this.isNonCapMethodCall(expr)) {
          const m = expr.callee.prop;
          if ((m === "indexOf" || m === "find") && (expr.args.length === 1 || expr.args.length === 2)) {
            const obj = this.emitExpr(expr.callee.object);
            const from = expr.args.length === 2 ? this.emitI32Expr(expr.args[1]) : "0";
            const byteCh = LlvmFnBuilder.getAsciiSingleByte(expr.args[0]);
            const idx = this.fresh("idx");
            const d = this.fresh("d");
            if (byteCh !== null) {
              this.emit(`${idx} = call i32 @verin_str_index_of_byte(ptr %m, i64 ${obj}, i32 ${byteCh}, i32 ${from})`);
            } else {
              const sub = this.emitExpr(expr.args[0]);
              this.emit(`${idx} = call i32 @verin_str_index_of(ptr %m, i64 ${obj}, i64 ${sub}, i32 ${from})`);
            }
            this.emit(`${d} = sitofp i32 ${idx} to double`);
            return d;
          }
          if (expr.callee.object.kind === "prop") {
            const ns = expr.callee.object.prop;
            if (ns === "peek" && m === "byte" && expr.args.length === 0) {
              const recv = this.emitExpr(expr.callee.object.object);
              const v = this.emitInlineCursorByteI32(recv, false);
              const d = this.fresh("cpbd");
              this.emit(`${d} = sitofp i32 ${v} to double`);
              return d;
            }
            if (ns === "next" && m === "byte" && expr.args.length === 0) {
              const recv = this.emitExpr(expr.callee.object.object);
              const v = this.emitInlineCursorByteI32(recv, true);
              const d = this.fresh("cnbd");
              this.emit(`${d} = sitofp i32 ${v} to double`);
              return d;
            }
            if (ns === "skip" && m === "ws" && expr.args.length === 0) {
              const recv = this.emitExpr(expr.callee.object.object);
              const v = this.fresh("csw"); const d = this.fresh("cswd");
              this.emit(`${v} = call i32 @verin_cursor_skip_ws(i64 ${recv})`);
              this.emit(`${d} = sitofp i32 ${v} to double`);
              return d;
            }
            if (ns === "skip" && m === "until" && expr.args.length === 1) {
              const recv = this.emitExpr(expr.callee.object.object);
              const ch = this.emitI32Expr(expr.args[0]);
              const v = this.fresh("csu"); const d = this.fresh("csud");
              this.emit(`${v} = call i32 @verin_cursor_skip_until(i64 ${recv}, i32 ${ch})`);
              this.emit(`${d} = sitofp i32 ${v} to double`);
              return d;
            }
            if (ns === "first" && (m === "one" || m === "zero") && expr.args.length === 0) {
              const recv = this.emitExpr(expr.callee.object.object);
              const v = this.fresh("bsf"); const d = this.fresh("bsfd");
              this.emit(`${v} = call i32 @${m === "one" ? "verin_bitset_first_one" : "verin_bitset_first_zero"}(i64 ${recv})`);
              this.emit(`${d} = sitofp i32 ${v} to double`);
              return d;
            }
          }
          if (m === "count" && expr.args.length === 0) {
            const obj = this.emitExpr(expr.callee.object);
            const v = this.fresh("vcnt"); const d = this.fresh("vcntd");
            this.emit(`${v} = call i32 @verin_val_count0(i64 ${obj})`);
            this.emit(`${d} = sitofp i32 ${v} to double`);
            return d;
          }
          if (m === "remaining" && expr.args.length === 0) {
            const obj = this.emitExpr(expr.callee.object);
            const n = this.emitInlineCursorRemI32(obj);
            const d = this.fresh("remd");
            this.emit(`${d} = sitofp i32 ${n} to double`);
            return d;
          }
          if (
            expr.args.length === 1 &&
            ["u16be", "u16le", "u24be", "u24le", "u32be", "u32le", "u64be", "u64le"].includes(m) &&
            !(expr.callee.object.kind === "prop" && (expr.callee.object.prop === "push" || expr.callee.object.prop === "write"))
          ) {
            const targetObj = expr.callee.object.kind === "prop" && expr.callee.object.prop === "as" ? expr.callee.object.object : expr.callee.object;
            const obj = this.emitExpr(targetObj);
            const off = this.emitI32Expr(expr.args[0]);
            return this.emitInlineBytesReadEndian(obj, m, off);
          }
          if (
            (m === "charCode" || (m === "byte" && !(expr.callee.object.kind === "prop" && ["push", "peek", "next"].includes(expr.callee.object.prop)))) &&
            expr.args.length <= 1
          ) {
            const cc =
              isOptBetEnabled("zext_len_and_i64_str_bounds", true) && expr.args.length === 1 && this.isKnownI64Expr(expr.args[0])
                ? this.emitStrByteFromI64(expr.callee.object, this.emitI64Expr(expr.args[0]))
                : this.emitStrByteI32(expr.callee.object, expr.args.length === 1 ? this.emitI32Expr(expr.args[0]) : "0");
            const d = this.fresh("d");
            this.emit(`${d} = sitofp i32 ${cc} to double`);
            return d;
          }
        }
        break;
      }
      case "unary":
        if (expr.op === "-") {
          const inner = this.emitNumExpr(expr.expr);
          const r = this.fresh("neg");
          this.emit(`${r} = fneg double ${inner}`);
          return r;
        }
        break;
      case "binary":
        if (
          expr.op === "-" ||
          expr.op === "*" ||
          expr.op === "/" ||
          expr.op === "%" ||
          (expr.op === "+" && this.isNumeric(expr.left) && this.isNumeric(expr.right))
        ) {
          // Opt B: Fast hardware `urem i32` for unsigned 32-bit `%` (avoids ~18ns external libc `fmod`!)
          if (isOptBetEnabled("i64_byte_and_int_tbuf", true) && expr.op === "%" && this.isKnownI64Expr(expr)) {
            const iv = this.emitI64Expr(expr);
            const d = this.fresh("imod_d");
            this.emit(`${d} = sitofp i64 ${iv} to double`);
            return d;
          }
          if (expr.op === "%" && this.isKnownU32Expr(expr.left)) {
            const lu = this.emitExprAsU32(expr.left);
            const r = this.emitNumExpr(expr.right);
            const ri = this.fresh("mod_ri");
            const rBack = this.fresh("mod_rb");
            const isInt = this.fresh("mod_ii");
            const isPos = this.fresh("mod_ip");
            const isFast = this.fresh("mod_ok");
            const expFast = this.fresh("mod_exp");
            const fastLbl = this.freshLabel("mod_fast");
            const slowLbl = this.freshLabel("mod_slow");
            const doneLbl = this.freshLabel("mod_done");
            const slot = this.allocaSlot("double", "mod_r_");
            this.emit(`${ri} = fptosi double ${r} to i32`);
            this.emit(`${rBack} = sitofp i32 ${ri} to double`);
            this.emit(`${isInt} = fcmp oeq double ${rBack}, ${r}`);
            this.emit(`${isPos} = icmp sgt i32 ${ri}, 0`);
            this.emit(`${isFast} = and i1 ${isInt}, ${isPos}`);
            this.emit(`${expFast} = call i1 @llvm.expect.i1(i1 ${isFast}, i1 true)`);
            this.emitTerm(`br i1 ${expFast}, label %${fastLbl}, label %${slowLbl}`);

            this.label(fastLbl);
            const rem = this.fresh("mod_u");
            const remD = this.fresh("mod_ud");
            this.emit(`${rem} = urem i32 ${lu}, ${ri}`);
            this.emit(`${remD} = uitofp i32 ${rem} to double`);
            this.emit(`store double ${remD}, ptr ${slot}, align 8`);
            this.emitTerm(`br label %${doneLbl}`);

            this.label(slowLbl);
            const ld = this.fresh("mod_ld");
            const frem = this.fresh("mod_fr");
            this.emit(`${ld} = uitofp i32 ${lu} to double`);
            this.emit(`${frem} = frem double ${ld}, ${r}`);
            this.emit(`store double ${frem}, ptr ${slot}, align 8`);
            this.emitTerm(`br label %${doneLbl}`);

            this.label(doneLbl);
            const out = this.fresh("mod_o");
            this.emit(`${out} = load double, ptr ${slot}, align 8`);
            return out;
          }
          const l = this.emitNumExpr(expr.left);
          const r = this.emitNumExpr(expr.right);
          const res = this.fresh("arith");
          const op =
            expr.op === "+"
              ? "fadd"
              : expr.op === "-"
                ? "fsub"
                : expr.op === "*"
                  ? "fmul"
                  : expr.op === "/"
                    ? "fdiv"
                    : "frem";
          const fmf = this.inFastVecLoop && (op === "fadd" || op === "fsub" || op === "fmul") ? " reassoc contract" : "";
          this.emit(`${res} = ${op}${fmf} double ${l}, ${r}`);
          return res;
        }
        break;
      case "inline_wasm": {
        const { reg, ty } = this.emitInlineWasmRaw(expr);
        if (ty === "double") return reg;
        const d = this.fresh("watd");
        this.emit(`${d} = sitofp ${ty} ${reg} to double`);
        return d;
      }
      case "ternary": {
        if (this.branchlessPureExpr) {
          const cond = this.emitBoolExpr(expr.cond);
          const tv = this.emitNumExpr(expr.thenExpr);
          const ev = this.emitNumExpr(expr.elseExpr);
          const out = this.fresh("tern_sel");
          this.emit(`${out} = select i1 ${cond}, double ${tv}, double ${ev}`);
          return out;
        }
        const cond = this.emitBoolExpr(expr.cond);
        const thenLbl = this.freshLabel("tern_t");
        const elseLbl = this.freshLabel("tern_e");
        const endLbl = this.freshLabel("tern_end");
        const slot = this.allocaSlot("double", "tern_d_");
        this.emitTerm(`br i1 ${cond}, label %${thenLbl}, label %${elseLbl}`);
        this.label(thenLbl);
        const tv = this.emitNumExpr(expr.thenExpr);
        this.emit(`store double ${tv}, ptr ${slot}, align 8`);
        this.emitTerm(`br label %${endLbl}`);
        this.label(elseLbl);
        const ev = this.emitNumExpr(expr.elseExpr);
        this.emit(`store double ${ev}, ptr ${slot}, align 8`);
        this.emitTerm(`br label %${endLbl}`);
        this.label(endLbl);
        const out = this.fresh("tern_v");
        this.emit(`${out} = load double, ptr ${slot}, align 8`);
        return out;
      }
    }
    const v = this.emitExpr(expr);
    const d = this.fresh("d");
    this.emit(`${d} = call double @verin_unbox_f64(i64 ${v})`);
    return d;
  }

  emitI32Expr(expr: Expr): string {
    if (expr.kind === "int") return String(Math.trunc(expr.value) | 0);
    if (expr.kind === "call") {
      const bw = this.tryEmitBitwiseCallI32(expr);
      if (bw !== null) return bw;
    }
    if (isOptBetEnabled("auto_infer_i64_locals", true) && this.isKnownI64Expr(expr)) {
      const v64 = this.emitI64Expr(expr);
      const r = this.fresh("i32");
      this.emit(`${r} = trunc i64 ${v64} to i32`);
      return r;
    }
    if (this.isNumeric(expr)) {
      const d = this.emitNumExpr(expr);
      const r64 = this.fresh("i64_");
      const r = this.fresh("i");
      this.emit(`${r64} = fptosi double ${d} to i64`);
      this.emit(`${r} = trunc i64 ${r64} to i32`);
      return r;
    }
    const v = this.emitExpr(expr);
    const r = this.fresh("i");
    this.emit(`${r} = call i32 @verin_unbox_i32(i64 ${v})`);
    return r;
  }

  emitBoolExpr(expr: Expr): string {
    const sysBool = this.sysEmitter.tryEmitBool(expr);
    if (sysBool !== null) return sysBool;
    const simdBool = this.simdEmitter.tryEmitScalarBool(expr);
    if (simdBool !== null) return simdBool;
    switch (expr.kind) {
      case "bool":
        return expr.value ? "true" : "false";
      case "null":
        return "false";
      case "int":
      case "float":
        return expr.value !== 0 && !Number.isNaN(expr.value) ? "true" : "false";
      case "ident": {
        const loc = this.localSlots.get(expr.name);
        if (loc && loc.ty === "i1") {
          const b = this.fresh("bi");
          this.emit(`${b} = load i1, ptr ${loc.ptr}, align 1`);
          return b;
        }
        break;
      }
      case "unary":
        if (expr.op === "!") {
          const inner = this.emitBoolExpr(expr.expr);
          const r = this.fresh("not");
          this.emit(`${r} = xor i1 ${inner}, true`);
          return r;
        }
        break;
      case "quantifier": {
        const isForall = expr.op === "forall";
        const resSlot = this.allocaSlot("i1", "qres_");
        this.emit(`store i1 ${isForall ? "true" : "false"}, ptr ${resSlot}, align 1`);
        const prevSlot = this.localSlots.get(expr.iterVar);

        if (expr.domain.kind === "range") {
          const idxSlot = this.allocaSlot("i32", "qi_");
          const iterSlot = this.allocaSlot("i64", "qv_");
          const startV = this.emitI32Expr(expr.domain.start);
          const endV = this.emitI32Expr(expr.domain.end);
          if (this.ir.fuelMetering !== "off") {
            const diff = this.fresh("qdiff");
            this.emit(`${diff} = sub nsw i32 ${endV}, ${startV}`);
            if (expr.domain.inclusive) {
              const incDiff = this.fresh("qidiff");
              this.emit(`${incDiff} = add nsw i32 ${diff}, 1`);
              this.emitFuelDyn(incDiff, false);
            } else {
              this.emitFuelDyn(diff, false);
            }
          }
          this.emit(`store i32 ${startV}, ptr ${idxSlot}, align 4`);
          this.localSlots.set(expr.iterVar, { ptr: iterSlot, ty: "i64" });

          const headLbl = this.freshLabel("q_head");
          const bodyLbl = this.freshLabel("q_body");
          const failLbl = this.freshLabel("q_short");
          const stepLbl = this.freshLabel("q_step");
          const exitLbl = this.freshLabel("q_exit");
          this.emitTerm(`br label %${headLbl}`);

          this.label(headLbl);
          const ci = this.fresh("qi");
          const cmp = this.fresh("qcmp");
          this.emit(`${ci} = load i32, ptr ${idxSlot}, align 4`);
          this.emit(`${cmp} = icmp ${expr.domain.inclusive ? "sle" : "slt"} i32 ${ci}, ${endV}`);
          this.emitTerm(`br i1 ${cmp}, label %${bodyLbl}, label %${exitLbl}`);

          this.label(bodyLbl);
          const ci64 = this.fresh("qi64");
          this.emit(`${ci64} = sext i32 ${ci} to i64`);
          this.emit(`store i64 ${ci64}, ptr ${iterSlot}, align 8`);
          const cond = this.emitBoolExpr(expr.body);
          this.emitTerm(
            isForall
              ? `br i1 ${cond}, label %${stepLbl}, label %${failLbl}`
              : `br i1 ${cond}, label %${failLbl}, label %${stepLbl}`,
          );

          this.label(failLbl);
          this.emit(`store i1 ${isForall ? "false" : "true"}, ptr ${resSlot}, align 1`);
          this.emitTerm(`br label %${exitLbl}`);

          this.label(stepLbl);
          const nextI = this.fresh("qni");
          this.emit(`${nextI} = add nsw i32 ${ci}, 1`);
          this.emit(`store i32 ${nextI}, ptr ${idxSlot}, align 4`);
          this.emitTerm(`br label %${headLbl}`);

          this.label(exitLbl);
        } else {
          const listV = this.emitExpr(expr.domain);
          const lenV = this.fresh("qlen");
          this.emit(`${lenV} = call i32 @verin_iter_len(i64 ${listV})`);
          if (this.ir.fuelMetering !== "off") {
            this.emitFuelDyn(lenV, true);
          }
          const idxSlot = this.allocaSlot("i32", "qi_");
          const itemSlot = this.allocaSlot("i64", "qv_");
          this.emit(`store i32 0, ptr ${idxSlot}, align 4`);
          this.localSlots.set(expr.iterVar, { ptr: itemSlot, ty: "val" });

          const headLbl = this.freshLabel("q_head");
          const bodyLbl = this.freshLabel("q_body");
          const failLbl = this.freshLabel("q_short");
          const stepLbl = this.freshLabel("q_step");
          const exitLbl = this.freshLabel("q_exit");
          this.emitTerm(`br label %${headLbl}`);

          this.label(headLbl);
          const ci = this.fresh("qi");
          const cmp = this.fresh("qcmp");
          this.emit(`${ci} = load i32, ptr ${idxSlot}, align 4`);
          this.emit(`${cmp} = icmp slt i32 ${ci}, ${lenV}`);
          this.emitTerm(`br i1 ${cmp}, label %${bodyLbl}, label %${exitLbl}`);

          this.label(bodyLbl);
          const item = this.fresh("qit");
          this.emit(`${item} = call i64 @verin_iter_get(i64 ${listV}, i32 ${ci})`);
          this.emit(`store i64 ${item}, ptr ${itemSlot}, align 8`);
          const cond = this.emitBoolExpr(expr.body);
          this.emitTerm(
            isForall
              ? `br i1 ${cond}, label %${stepLbl}, label %${failLbl}`
              : `br i1 ${cond}, label %${failLbl}, label %${stepLbl}`,
          );

          this.label(failLbl);
          this.emit(`store i1 ${isForall ? "false" : "true"}, ptr ${resSlot}, align 1`);
          this.emitTerm(`br label %${exitLbl}`);

          this.label(stepLbl);
          const nextI = this.fresh("qni");
          this.emit(`${nextI} = add nsw i32 ${ci}, 1`);
          this.emit(`store i32 ${nextI}, ptr ${idxSlot}, align 4`);
          this.emitTerm(`br label %${headLbl}`);

          this.label(exitLbl);
        }

        if (prevSlot !== undefined) this.localSlots.set(expr.iterVar, prevSlot);
        else this.localSlots.delete(expr.iterVar);
        const out = this.fresh("qout");
        this.emit(`${out} = load i1, ptr ${resSlot}, align 1`);
        return out;
      }
      case "binary":
        if (expr.op === "&&" || expr.op === "||") {
          if (this.branchlessPureExpr) {
            const lhs = this.emitBoolExpr(expr.left);
            const rhs = this.emitBoolExpr(expr.right);
            const out = this.fresh("bl_b");
            this.emit(`${out} = ${expr.op === "&&" ? "and" : "or"} i1 ${lhs}, ${rhs}`);
            return out;
          }
          const slot = this.allocaSlot("i1", "sc_");
          const lhs = this.emitBoolExpr(expr.left);
          this.emit(`store i1 ${lhs}, ptr ${slot}, align 1`);
          const rhsLbl = this.freshLabel("sc_rhs");
          const endLbl = this.freshLabel("sc_end");
          if (expr.op === "&&") {
            this.emitTerm(`br i1 ${lhs}, label %${rhsLbl}, label %${endLbl}`);
          } else {
            this.emitTerm(`br i1 ${lhs}, label %${endLbl}, label %${rhsLbl}`);
          }
          this.label(rhsLbl);
          const rhs = this.emitBoolExpr(expr.right);
          this.emit(`store i1 ${rhs}, ptr ${slot}, align 1`);
          this.emitTerm(`br label %${endLbl}`);
          this.label(endLbl);
          const out = this.fresh("sc_v");
          this.emit(`${out} = load i1, ptr ${slot}, align 1`);
          return out;
        }
        if (
          (expr.op === "<" || expr.op === "<=" || expr.op === ">" || expr.op === ">=" || expr.op === "==" || expr.op === "!=") &&
          (this.isNumeric(expr.left) || this.isNumeric(expr.right)) &&
          (expr.op !== "==" && expr.op !== "!=" ? true : this.isNumeric(expr.left) && this.isNumeric(expr.right))
        ) {
          if (
            isOptBetEnabled("math_bitwise_i32_fusion", true) &&
            this.isKnownU32Expr(expr.left) &&
            this.isKnownU32Expr(expr.right)
          ) {
            const lu = this.emitExprAsU32(expr.left);
            const ru = this.emitExprAsU32(expr.right);
            const cmp = this.fresh("ucmp");
            const upred =
              expr.op === "<"
                ? "ult"
                : expr.op === "<="
                  ? "ule"
                  : expr.op === ">"
                    ? "ugt"
                    : expr.op === ">="
                      ? "uge"
                      : expr.op === "=="
                        ? "eq"
                        : "ne";
            this.emit(`${cmp} = icmp ${upred} i32 ${lu}, ${ru}`);
            return cmp;
          }
          if (
            isOptBetEnabled("auto_infer_i64_locals", true) &&
            this.isKnownI64Expr(expr.left) &&
            this.isKnownI64Expr(expr.right)
          ) {
            const li = this.emitI64Expr(expr.left);
            const ri = this.emitI64Expr(expr.right);
            const cmp = this.fresh("icmp");
            const unsig =
              isOptBetEnabled("nonneg_i64_unsigned_cmp", true) &&
              this.isNonNegI64Expr(expr.left) &&
              this.isNonNegI64Expr(expr.right);
            const ipred =
              expr.op === "<"
                ? (unsig ? "ult" : "slt")
                : expr.op === "<="
                  ? (unsig ? "ule" : "sle")
                  : expr.op === ">"
                    ? (unsig ? "ugt" : "sgt")
                    : expr.op === ">="
                      ? (unsig ? "uge" : "sge")
                      : expr.op === "=="
                        ? "eq"
                        : "ne";
            this.emit(`${cmp} = icmp ${ipred} i64 ${li}, ${ri}`);
            return cmp;
          }
          const l = this.emitNumExpr(expr.left);
          const r = this.emitNumExpr(expr.right);
          const cmp = this.fresh("cmp");
          const pred =
            expr.op === "<"
              ? "olt"
              : expr.op === "<="
                ? "ole"
                : expr.op === ">"
                  ? "ogt"
                  : expr.op === ">="
                    ? "oge"
                    : expr.op === "=="
                      ? "oeq"
                      : "une";
          const cmpFmf = this.inFastVecLoop ? " nnan nsz" : "";
          this.emit(`${cmp} = fcmp${cmpFmf} ${pred} double ${l}, ${r}`);
          return cmp;
        }
        if (expr.op === "==" || expr.op === "!=") {
          // Inline `type_of(x) == "list"|"record"|"string"|"number"|"bool"|"null"` as a 1-2 instruction NaN-box tag check!
          const matchTypeOf = (e: Expr): Expr | null => {
            if (e.kind === "call" && e.callee.kind === "ident" && e.callee.name === "type_of" && e.args.length === 1 && !this.userFnNames.has("type_of")) {
              return e.args[0];
            }
            if (e.kind === "call" && e.callee.kind === "prop" && e.callee.prop === "type" && e.args.length === 0) {
              return e.callee.object;
            }
            return null;
          };
          const toArgL = matchTypeOf(expr.left);
          const toArgR = matchTypeOf(expr.right);
          const toTarget = toArgL && expr.right.kind === "str" ? { arg: toArgL, ty: expr.right.value }
            : (toArgR && expr.left.kind === "str" ? { arg: toArgR, ty: expr.left.value } : null);
          if (toTarget && isOptBetEnabled("inline_type_of_cmp", true)) {
            const v = this.emitExpr(toTarget.arg);
            let isMatch: string;
            if (toTarget.ty === "number") {
              isMatch = this.fresh("ty_num");
              this.emit(`${isMatch} = icmp ult i64 ${v}, ${VERIN_QNAN_MASK_S}`);
            } else {
              const tag = this.fresh("ty_tag");
              this.emit(`${tag} = and i64 ${v}, ${VERIN_TAG_MASK_S}`);
              if (toTarget.ty === "string") {
                isMatch = this.fresh("ty_str");
                this.emit(`${isMatch} = icmp eq i64 ${tag}, ${VERIN_TAG_STR_S}`);
              } else if (toTarget.ty === "bool") {
                isMatch = this.fresh("ty_bool");
                this.emit(`${isMatch} = icmp eq i64 ${tag}, ${VERIN_TAG_BOOL_S}`);
              } else if (toTarget.ty === "list") {
                const c1 = this.fresh("ty_l1"); const c2 = this.fresh("ty_l2"); isMatch = this.fresh("ty_list");
                this.emit(`${c1} = icmp eq i64 ${tag}, ${VERIN_TAG_LIST_S}`);
                this.emit(`${c2} = icmp eq i64 ${tag}, ${VERIN_TAG_TBUF_S}`);
                this.emit(`${isMatch} = or i1 ${c1}, ${c2}`);
              } else if (toTarget.ty === "record") {
                const c1 = this.fresh("ty_r1"); const c2 = this.fresh("ty_r2"); isMatch = this.fresh("ty_rec");
                this.emit(`${c1} = icmp eq i64 ${tag}, ${VERIN_TAG_REC_S}`);
                this.emit(`${c2} = icmp eq i64 ${tag}, ${VERIN_TAG_STRUCT_S}`);
                this.emit(`${isMatch} = or i1 ${c1}, ${c2}`);
              } else if (toTarget.ty === "null") {
                const c1 = this.fresh("ty_n1"); const c2 = this.fresh("ty_n2"); isMatch = this.fresh("ty_null");
                this.emit(`${c1} = icmp eq i64 ${tag}, ${VERIN_QNAN_MASK_S}`);
                this.emit(`${c2} = icmp eq i64 ${tag}, ${VERIN_TAG_CURSOR_S}`);
                this.emit(`${isMatch} = or i1 ${c1}, ${c2}`);
              } else {
                isMatch = "false";
              }
            }
            if (expr.op === "!=") {
              const inv = this.fresh("ty_ne");
              this.emit(`${inv} = xor i1 ${isMatch}, true`);
              return inv;
            }
            return isMatch;
          }
          // 1-byte slice equality peephole: `s.slice(i, i + 1) == "x"` -> hoisted byte load (zero C call!)
          const slL = LlvmFnBuilder.matchSingleByteSlice(expr.left);
          const chR = LlvmFnBuilder.getAsciiSingleByte(expr.right);
          if (slL && chR !== null) {
            const cc = isOptBetEnabled("inline_slice_byte_cmp", true)
              ? this.emitSliceByteI32(slL)
              : (() => {
                  const obj = this.emitExpr(slL.obj);
                  const pos = this.emitI32Expr(slL.start);
                  const r = this.fresh("scc");
                  this.emit(`${r} = call i32 @verin_str_char_code(ptr %m, i64 ${obj}, i32 ${pos})`);
                  return r;
                })();
            const cmp = this.fresh("seq");
            this.emit(`${cmp} = icmp ${expr.op === "==" ? "eq" : "ne"} i32 ${cc}, ${chR}`);
            return cmp;
          }
          const slR = LlvmFnBuilder.matchSingleByteSlice(expr.right);
          const chL = LlvmFnBuilder.getAsciiSingleByte(expr.left);
          if (slR && chL !== null) {
            const cc = isOptBetEnabled("inline_slice_byte_cmp", true)
              ? this.emitSliceByteI32(slR)
              : (() => {
                  const obj = this.emitExpr(slR.obj);
                  const pos = this.emitI32Expr(slR.start);
                  const r = this.fresh("scc");
                  this.emit(`${r} = call i32 @verin_str_char_code(ptr %m, i64 ${obj}, i32 ${pos})`);
                  return r;
                })();
            const cmp = this.fresh("seq");
            this.emit(`${cmp} = icmp ${expr.op === "==" ? "eq" : "ne"} i32 ${cc}, ${chL}`);
            return cmp;
          }
          // Zero-alloc 1-byte slice-vs-slice equality peephole: `a.slice(i, i + 1) == b.slice(j, j + 1)`
          if (slL && slR) {
            const ccL = isOptBetEnabled("inline_slice_byte_cmp", true)
              ? this.emitSliceByteI32(slL)
              : (() => {
                  const objL = this.emitExpr(slL.obj);
                  const posL = this.emitI32Expr(slL.start);
                  const r = this.fresh("sccl");
                  this.emit(`${r} = call i32 @verin_str_char_code(ptr %m, i64 ${objL}, i32 ${posL})`);
                  return r;
                })();
            const ccR = isOptBetEnabled("inline_slice_byte_cmp", true)
              ? this.emitSliceByteI32(slR)
              : (() => {
                  const objR = this.emitExpr(slR.obj);
                  const posR = this.emitI32Expr(slR.start);
                  const r = this.fresh("sccr");
                  this.emit(`${r} = call i32 @verin_str_char_code(ptr %m, i64 ${objR}, i32 ${posR})`);
                  return r;
                })();
            const cmp = this.fresh("sseq");
            this.emit(`${cmp} = icmp ${expr.op === "==" ? "eq" : "ne"} i32 ${ccL}, ${ccR}`);
            return cmp;
          }
          // Cycle 65 Bet (`inline_slice_byte_cmp`): Zero-alloc 2..4 byte const slice equality (`s.slice(i, i + 2) == "\r\n"`).
          if (isOptBetEnabled("inline_slice_byte_cmp", true)) {
            const cslL = LlvmFnBuilder.matchConstLenSlice(expr.left);
            const litR4 = LlvmFnBuilder.getConstAsciiStr(expr.right, 4);
            if (cslL && litR4 !== null && litR4.length === cslL.len) {
              const res = this.emitInlineConstSliceEqI1(cslL, litR4, expr.op === "!=");
              if (res !== null) return res;
            }
            const cslR = LlvmFnBuilder.matchConstLenSlice(expr.right);
            const litL4 = LlvmFnBuilder.getConstAsciiStr(expr.left, 4);
            if (cslR && litL4 !== null && litL4.length === cslR.len) {
              const res = this.emitInlineConstSliceEqI1(cslR, litL4, expr.op === "!=");
              if (res !== null) return res;
            }
          }
          // Round 4 Bet (`inline_const_str_eq`): Inline short ASCII string literal equality (`seg == "."`, `seg == ".."`, `line != ""`).
          if (isOptBetEnabled("inline_const_str_eq", true)) {
            const litR = LlvmFnBuilder.getConstAsciiStr(expr.right, 8);
            if (litR !== null) {
              return this.emitInlineConstStrEqI1(expr.left, litR, expr.op === "!=");
            }
            const litL = LlvmFnBuilder.getConstAsciiStr(expr.left, 8);
            if (litL !== null) {
              return this.emitInlineConstStrEqI1(expr.right, litL, expr.op === "!=");
            }
          }
          // Exact 1-instruction NaN-boxed bit-equality for `null` / `true` / `false` literals!
          const exactConstVal = (ex: Expr): string | null =>
            ex.kind === "null" ? VERIN_NULL : ex.kind === "bool" ? (ex.value ? VERIN_TRUE : VERIN_FALSE) : null;
          const cR = exactConstVal(expr.right);
          const cL = cR === null ? exactConstVal(expr.left) : null;
          if (cR !== null || cL !== null) {
            const v = this.emitExpr(cR !== null ? expr.left : expr.right);
            const k = cR ?? cL!;
            const cmp = this.fresh("eqc");
            this.emit(`${cmp} = icmp ${expr.op === "==" ? "eq" : "ne"} i64 ${v}, ${k}`);
            return cmp;
          }
          const a = this.emitExpr(expr.left);
          const b = this.emitExpr(expr.right);
          const eqI = this.fresh("eqi");
          const cmp = this.fresh("eqb");
          this.emit(`${eqI} = call i32 @verin_val_eq_i32(i64 ${a}, i64 ${b})`);
          this.emit(`${cmp} = icmp ${expr.op === "==" ? "ne" : "eq"} i32 ${eqI}, 0`);
          return cmp;
        }
        if (expr.op === "<" || expr.op === "<=" || expr.op === ">" || expr.op === ">=") {
          const slL = LlvmFnBuilder.matchSingleByteSlice(expr.left);
          const chR = LlvmFnBuilder.getAsciiSingleByte(expr.right);
          if (slL && chR !== null) {
            const cc = isOptBetEnabled("inline_slice_byte_cmp", true)
              ? this.emitSliceByteI32(slL)
              : (() => {
                  const obj = this.emitExpr(slL.obj);
                  const pos = this.emitI32Expr(slL.start);
                  const r = this.fresh("scc");
                  this.emit(`${r} = call i32 @verin_str_char_code(ptr %m, i64 ${obj}, i32 ${pos})`);
                  return r;
                })();
            const cmp = this.fresh("scmp");
            const pred = expr.op === "<" ? "slt" : expr.op === "<=" ? "sle" : expr.op === ">" ? "sgt" : "sge";
            this.emit(`${cmp} = icmp ${pred} i32 ${cc}, ${chR}`);
            return cmp;
          }
          if (isOptBetEnabled("inline_const_str_cmp_1char", true)) {
            if (chR !== null && chR > 0) {
              return this.emitInlineConstStrCmp1CharI1(expr.left, expr.op, chR, String.fromCharCode(chR));
            }
            const chL = LlvmFnBuilder.getAsciiSingleByte(expr.left);
            if (chL !== null && chL > 0) {
              const flipped = expr.op === "<" ? ">" : expr.op === "<=" ? ">=" : expr.op === ">" ? "<" : "<=";
              return this.emitInlineConstStrCmp1CharI1(expr.right, flipped, chL, String.fromCharCode(chL));
            }
          }
        }
        break;
      case "prop": {
        const stName = this.inferStructType(expr.object);
        const sLayout = stName ? this.scalarStructs.get(stName) : undefined;
        const fld = sLayout?.fields.find((f) => f.name === expr.prop);
        if (sLayout && fld && fld.kind === "i8") {
          if (expr.object.kind === "ident") {
            const loc = this.localSlots.get(expr.object.name);
            if (loc && loc.ty === "sval" && loc.structName === stName) {
              const fp = this.fresh("sbp");
              const fv = this.fresh("sbv");
              const fb = this.fresh("sbb");
              this.emit(`${fp} = getelementptr inbounds ${sLayout.llTypeName}, ptr ${loc.ptr}, i32 0, i32 ${fld.idx}`);
              this.emit(`${fv} = load i8, ptr ${fp}, align 1`);
              this.emit(`${fb} = icmp ne i8 ${fv}, 0`);
              return fb;
            }
          }
          if (
            expr.object.kind === "struct_lit" ||
            expr.object.kind === "struct_with" ||
            (expr.object.kind === "call" && expr.object.callee.kind === "ident" && this.userFnAbis.get(expr.object.callee.name)?.retAbi === `struct:${stName}`)
          ) {
            const sv = this.emitScalarStructExpr(expr.object, stName!);
            const fv = this.fresh("sbe");
            const fb = this.fresh("sbb");
            this.emit(`${fv} = extractvalue ${sLayout.llTypeName} ${sv}, ${fld.idx}`);
            this.emit(`${fb} = icmp ne i8 ${fv}, 0`);
            return fb;
          }
        }
        break;
      }
      case "call":
        if (expr.callee.kind === "ident" && this.userFnNames.has(expr.callee.name)) {
          const abi = this.userFnAbis.get(expr.callee.name);
          if (abi && abi.retAbi === "i1") {
            return this.emitUserFnCallRaw(expr.callee.name, expr).reg;
          }
        }
        if (this.isNonCapMethodCall(expr)) {
          const m = expr.callee.prop;
          if (m === "eof" && expr.args.length === 0) {
            const obj = this.emitExpr(expr.callee.object);
            return this.emitInlineCursorEofI1(obj);
          }
          if (m === "eat" && expr.args.length === 1) {
            const obj = this.emitExpr(expr.callee.object);
            const pat = this.emitExpr(expr.args[0]);
            const c = this.fresh("eat");
            const b = this.fresh("eatb");
            this.emit(`${c} = call i32 @verin_cursor_eat(i64 ${obj}, i64 ${pat})`);
            this.emit(`${b} = icmp ne i32 ${c}, 0`);
            return b;
          }
          if (m === "starts" && expr.args.length === 1) {
            // Peephole: `json.encode(x).starts("[")` -> O(1) verin_is_list(x), `starts("{")` -> verin_is_record(x)
            const byteCh = LlvmFnBuilder.getAsciiSingleByte(expr.args[0]);
            if (
              (byteCh === 91 || byteCh === 123) &&
              expr.callee.object.kind === "call" &&
              expr.callee.object.callee.kind === "prop" &&
              expr.callee.object.callee.object.kind === "ident" &&
              expr.callee.object.callee.object.name === "json" &&
              expr.callee.object.callee.prop === "encode" &&
              expr.callee.object.args.length === 1
            ) {
              const inner = this.emitExpr(expr.callee.object.args[0]);
              const c = this.fresh("isk");
              const b = this.fresh("b");
              this.emit(`${c} = call i32 @${byteCh === 91 ? "verin_is_list" : "verin_is_record"}(i64 ${inner})`);
              this.emit(`${b} = icmp ne i32 ${c}, 0`);
              return b;
            }
            // Round 4 Bet (`inline_str_starts_ends_const`): Inline constant ASCII `.starts("HTTP/1.")` on hoisted strings.
            if (isOptBetEnabled("inline_str_starts_ends_const", true)) {
              const lit = LlvmFnBuilder.getConstAsciiStr(expr.args[0], 16);
              if (lit !== null) {
                const fast = this.emitInlineStartsEndsConstI1(expr.callee.object, lit, false);
                if (fast !== null) return fast;
              }
            }
            const obj = this.emitExpr(expr.callee.object);
            const c = this.fresh("st");
            const b = this.fresh("b");
            if (byteCh !== null) {
              this.emit(`${c} = call i32 @verin_str_starts_byte(ptr %m, i64 ${obj}, i32 ${byteCh})`);
            } else {
              const arg = this.emitExpr(expr.args[0]);
              this.emit(`${c} = call i32 @verin_str_starts(ptr %m, i64 ${obj}, i64 ${arg})`);
            }
            this.emit(`${b} = icmp ne i32 ${c}, 0`);
            return b;
          }
          if (m === "ends" && expr.args.length === 1) {
            // Round 4 Bet (`inline_str_starts_ends_const`): Inline constant ASCII `.ends("/")` on hoisted strings.
            if (isOptBetEnabled("inline_str_starts_ends_const", true)) {
              const lit = LlvmFnBuilder.getConstAsciiStr(expr.args[0], 16);
              if (lit !== null) {
                const fast = this.emitInlineStartsEndsConstI1(expr.callee.object, lit, true);
                if (fast !== null) return fast;
              }
            }
            const obj = this.emitExpr(expr.callee.object);
            const byteCh = LlvmFnBuilder.getAsciiSingleByte(expr.args[0]);
            const c = this.fresh("en");
            const b = this.fresh("b");
            if (byteCh !== null) {
              this.emit(`${c} = call i32 @verin_str_ends_byte(ptr %m, i64 ${obj}, i32 ${byteCh})`);
            } else {
              const arg = this.emitExpr(expr.args[0]);
              this.emit(`${c} = call i32 @verin_str_ends(ptr %m, i64 ${obj}, i64 ${arg})`);
            }
            this.emit(`${b} = icmp ne i32 ${c}, 0`);
            return b;
          }
          if (m === "has" && expr.args.length === 1) {
            const obj = this.emitExpr(expr.callee.object);
            const arg = this.emitExpr(expr.args[0]);
            const c = this.fresh("hs");
            const b = this.fresh("b");
            this.emit(`${c} = call i32 @verin_val_has(ptr %m, i64 ${obj}, i64 ${arg})`);
            this.emit(`${b} = icmp ne i32 ${c}, 0`);
            return b;
          }
          if (m === "test" && expr.args.length === 1) {
            const obj = this.emitExpr(expr.callee.object);
            const idx = this.emitI32Expr(expr.args[0]);
            return this.emitInlineBitsetTest(obj, idx);
          }
          if (m === "matches" && expr.args.length === 1) {
            const fast = this.tryEmitConstRegexMatchI1(expr.callee.object, null, expr.args[0]);
            if (fast) return fast;
            const obj = this.emitExpr(expr.callee.object);
            const pat = this.emitExpr(expr.args[0]);
            const c = this.fresh("mt");
            const b = this.fresh("b");
            this.emit(`${c} = call i32 @verin_str_matches(ptr %m, i64 ${obj}, i64 ${pat})`);
            this.emit(`${b} = icmp ne i32 ${c}, 0`);
            return b;
          }
        }
        break;
    }
    const v = this.emitExpr(expr);
    const t = this.fresh("tr");
    const b = this.fresh("b");
    this.emit(`${t} = call i32 @verin_is_truthy(i64 ${v})`);
    this.emit(`${b} = icmp ne i32 ${t}, 0`);
    return b;
  }

  emitBoxBool(bReg: string): string {
    const r = this.fresh("bb");
    this.emit(`${r} = select i1 ${bReg}, i64 ${VERIN_TRUE}, i64 ${VERIN_FALSE}`);
    return r;
  }

  emitExpr(expr: Expr): string {
    const sysVal = this.sysEmitter.tryEmitExpr(expr);
    if (sysVal !== null) return sysVal;
    if (this.simdEmitter.tryEmitVoidStore(expr)) return VERIN_NULL;
    const simdBool = this.simdEmitter.tryEmitScalarBool(expr);
    if (simdBool !== null) return this.emitBoxBool(simdBool);
    const simdNum = this.simdEmitter.tryEmitScalarNum(expr);
    if (simdNum !== null) {
      const r = this.fresh("snb");
      this.emit(`${r} = call i64 @verin_box_f64(double ${simdNum})`);
      return r;
    }
    switch (expr.kind) {
      case "int":
      case "float": {
        const imm = llvmBoxedDoubleConst(expr.value);
        if (imm !== null) return imm;
        const r = this.fresh("num");
        this.emit(`${r} = call i64 @verin_box_f64(double ${llvmDouble(expr.value)})`);
        return r;
      }
      case "bool":
        return expr.value ? VERIN_TRUE : VERIN_FALSE;
      case "null":
        return VERIN_NULL;
      case "bytes":
      case "raw":
        return this.emitStrLit(expr.value);
      case "bytes_lit": {
        const { tbufSym } = this.strings.internBytes(expr.hex);
        const pi = this.fresh("bpi");
        const tv = this.fresh("btv");
        this.emit(`${pi} = ptrtoint ptr ${tbufSym} to i64`);
        this.emit(`${tv} = or i64 ${pi}, ${VERIN_TAG_TBUF_S}`);
        return tv;
      }
      case "string": {
        if (expr.parts.length === 0) return this.emitStrLit("");
        let acc =
          expr.parts[0].kind === "text"
            ? this.emitStrLit(expr.parts[0].value)
            : this.emitExpr(expr.parts[0].expr);
        for (let i = 1; i < expr.parts.length; i++) {
          const p = expr.parts[i];
          const rhs = p.kind === "text" ? this.emitStrLit(p.value) : this.emitExpr(p.expr);
          const next = this.fresh("cat");
          this.emit(`${next} = call i64 @verin_str_concat(ptr %m, i64 ${acc}, i64 ${rhs})`);
          acc = next;
        }
        return acc;
      }
      case "ident": {
        const sb = this.localStrBuilders.get(expr.name);
        if (sb) {
          const p = this.fresh("sbf_p");
          const l = this.fresh("sbf_l");
          const a = this.fresh("sbf_a");
          const a32 = this.fresh("sbf_a32");
          const v = this.fresh("sbf_v");
          this.emit(`${p} = load ptr, ptr ${sb.ptrSlot}, align 8`);
          this.emit(`${l} = load i32, ptr ${sb.lenSlot}, align 4`);
          this.emit(`${a} = load i8, ptr ${sb.ascSlot}, align 1`);
          this.emit(`${a32} = zext i8 ${a} to i32`);
          this.emit(`${v} = call i64 @verin_sbuf_finish(ptr %m, ptr ${p}, i32 ${l}, i32 ${a32})`);
          return v;
        }
        const lb = this.localListBuilders.get(expr.name);
        if (lb) {
          const p = this.fresh("lbf_p");
          const l = this.fresh("lbf_l");
          const c = this.fresh("lbf_c");
          const v = this.fresh("lbf_v");
          this.emit(`${p} = load ptr, ptr ${lb.ptrSlot}, align 8`);
          this.emit(`${l} = load i32, ptr ${lb.lenSlot}, align 4`);
          this.emit(`${c} = load i32, ptr ${lb.capSlot}, align 4`);
          this.emit(`${v} = call i64 @verin_lbuf_finish(ptr %m, ptr ${p}, i32 ${l}, i32 ${c})`);
          return v;
        }
        const loc = this.localSlots.get(expr.name);
        if (loc) {
          if (loc.ty === "f64") {
            const d = this.fresh("d");
            const b = this.fresh("bx");
            this.emit(`${d} = load double, ptr ${loc.ptr}, align 8`);
            this.emit(`${b} = call i64 @verin_box_f64(double ${d})`);
            return b;
          }
          if (loc.ty === "u32") {
            const u = this.fresh("u");
            const d = this.fresh("ud");
            const b = this.fresh("ubx");
            this.emit(`${u} = load i32, ptr ${loc.ptr}, align 4`);
            this.emit(`${d} = uitofp i32 ${u} to double`);
            this.emit(`${b} = call i64 @verin_box_f64(double ${d})`);
            return b;
          }
          if (loc.ty === "i64") {
            const iv = this.fresh("iv");
            const d = this.fresh("id");
            const b = this.fresh("ibx");
            this.emit(`${iv} = load i64, ptr ${loc.ptr}, align 8`);
            this.emit(`${d} = sitofp i64 ${iv} to double`);
            this.emit(`${b} = call i64 @verin_box_f64(double ${d})`);
            return b;
          }
          if (loc.ty === "i1") {
            const b = this.fresh("bi");
            this.emit(`${b} = load i1, ptr ${loc.ptr}, align 1`);
            return this.emitBoxBool(b);
          }
          if (loc.ty === "sval" && loc.structName) {
            const sLayout = this.scalarStructs.get(loc.structName)!;
            const sv = this.fresh("svb");
            const bx = this.fresh("svbx");
            this.emit(`${sv} = load ${sLayout.llTypeName}, ptr ${loc.ptr}, align 8`);
            this.emit(`${bx} = call i64 ${sLayout.boxFn}(ptr %m, ${sLayout.llTypeName} ${sv})`);
            return bx;
          }
          const v = this.fresh("lv");
          this.emit(`${v} = load i64, ptr ${loc.ptr}, align 8`);
          return v;
        }
        const fld = this.lookupDurable(expr.name);
        if (fld) {
          const p = this.emitFieldPtr(fld.structFieldIdx);
          if (fld.irType === "f64") {
            const d = this.fresh("gd");
            const b = this.fresh("gbx");
            this.emit(`${d} = load double, ptr ${p}, align 8`);
            this.emit(`${b} = call i64 @verin_box_f64(double ${d})`);
            return b;
          }
          const v = this.fresh("gv");
          this.emit(`${v} = load i64, ptr ${p}, align 8`);
          return v;
        }
        // Zero-arg view referenced as identifier (e.g. inside invariants or guards)
        const vId = this.viewIdByName.get(expr.name);
        if (vId !== undefined) {
          const r = this.fresh("vw");
          this.emit(`${r} = call i64 @verin_machine_eval_view(ptr %m, i32 ${vId}, ptr null, i32 0)`);
          return r;
        }
        return VERIN_NULL;
      }
      case "subject": {
        if (this.f64PipeSubjects.length > 0) {
          const r = this.fresh("subfb");
          this.emit(`${r} = call i64 @verin_box_f64(double ${this.f64PipeSubjects[this.f64PipeSubjects.length - 1]!})`);
          return r;
        }
        const p = this.fresh("subp");
        const v = this.fresh("subv");
        this.emit(`${p} = getelementptr inbounds %VerinRtHeader, ptr %m, i32 0, i32 9`);
        this.emit(`${v} = load i64, ptr ${p}, align 8`);
        return v;
      }
      case "subject_prop": {
        const p = this.fresh("subp");
        const subj = this.fresh("subv");
        this.emit(`${p} = getelementptr inbounds %VerinRtHeader, ptr %m, i32 0, i32 9`);
        this.emit(`${subj} = load i64, ptr ${p}, align 8`);
        const { sym, byteLen, hash } = this.strings.intern(expr.prop);
        const r = this.fresh("sp");
        this.emit(`${r} = call i64 @verin_get_prop_h(ptr %m, i64 ${subj}, ptr ${sym}, i32 ${byteLen}, i32 ${hash})`);
        return r;
      }
      case "list":
      case "tuple": {
        const l = this.fresh("lst");
        this.emit(`${l} = call i64 @verin_list_new(ptr %m)`);
        for (const it of expr.items) {
          if (it.kind === "spread") {
            const sv = this.emitExpr(it.expr);
            this.emit(`call i64 @verin_list_extend(ptr %m, i64 ${l}, i64 ${sv})`);
          } else {
            const iv = this.emitExpr(it);
            this.emit(`call i64 @verin_list_push(ptr %m, i64 ${l}, i64 ${iv})`);
          }
        }
        return l;
      }
      case "record": {
        const hasSpread = expr.entries.some((e) => e.spread);
        // Rank 15: Auto-struct shape inference for closed literal records (zero hash table!)
        if (!hasSpread && expr.entries.length >= 1) {
          const seen = new Set<string>();
          let allUnique = true;
          const keys: string[] = [];
          for (const en of expr.entries) {
            if (seen.has(en.key)) { allUnique = false; break; }
            seen.add(en.key);
            keys.push(en.key);
          }
          if (allUnique) {
            const descSym = this.autoStructs.intern(keys);
            const sv = this.fresh("ast");
            this.emit(`${sv} = call i64 @verin_struct_new(ptr %m, ptr ${descSym})`);
            const raw = this.fresh("ast_raw");
            const sp = this.fresh("ast_p");
            const fp0 = this.fresh("ast_f0");
            this.emit(`${raw} = and i64 ${sv}, 281474976710655`);
            this.emit(`${sp} = inttoptr i64 ${raw} to ptr`);
            this.emit(`${fp0} = getelementptr inbounds %VerinStructHdr, ptr ${sp}, i32 1`);
            for (let i = 0; i < expr.entries.length; i++) {
              const val = this.emitExpr(expr.entries[i].value);
              if (!this.isFreshNonAliasingExpr(expr.entries[i].value)) this.emitInlineFreezeStruct(val);
              const slotP = this.fresh("ast_fp");
              this.emit(`${slotP} = getelementptr inbounds i64, ptr ${fp0}, i32 ${i}`);
              this.emit(`store i64 ${val}, ptr ${slotP}, align 8`);
            }
            return sv;
          }
        }
        const cap = !hasSpread && expr.entries.length <= 2 ? 4 : !hasSpread && expr.entries.length <= 5 ? 8 : 16;
        const r = this.fresh("rec");
        this.emit(`${r} = call i64 @verin_rec_new_cap(ptr %m, i32 ${cap})`);
        for (const en of expr.entries) {
          if (en.spread) {
            const sv = this.emitExpr(en.value);
            this.emit(`call i64 @verin_rec_merge(ptr %m, i64 ${r}, i64 ${sv})`);
          } else {
            const val = this.emitExpr(en.value);
            const { sstrSym } = this.strings.intern(en.key);
            this.emit(`call i64 @verin_rec_set_sstr(ptr %m, i64 ${r}, ptr ${sstrSym}, i64 ${val})`);
          }
        }
        return r;
      }
      case "struct_lit": {
        const decl = this.structDecls.get(expr.structName);
        if (!decl) return VERIN_NULL;
        const sv = this.fresh("st");
        this.emit(`${sv} = call i64 @verin_struct_new(ptr %m, ptr @verin_sdesc_${sanitizeSym(decl.name)})`);
        const raw = this.fresh("st_raw");
        const sp = this.fresh("st_p");
        const fp0 = this.fresh("st_f0");
        this.emit(`${raw} = and i64 ${sv}, 281474976710655`);
        this.emit(`${sp} = inttoptr i64 ${raw} to ptr`);
        this.emit(`${fp0} = getelementptr inbounds %VerinStructHdr, ptr ${sp}, i32 1`);
        const provided = new Map<string, Expr>();
        for (const f of expr.entries) provided.set(f.key, f.value);
        for (let i = 0; i < decl.fields.length; i++) {
          const fld = decl.fields[i];
          const valExpr = provided.get(fld.name) ?? fld.defaultExpr;
          if (!valExpr) continue;
          const v = this.emitExpr(valExpr);
          if (!this.isFreshNonAliasingExpr(valExpr)) this.emitInlineFreezeStruct(v);
          const slotP = this.fresh("st_fp");
          this.emit(`${slotP} = getelementptr inbounds i64, ptr ${fp0}, i32 ${i}`);
          this.emit(`store i64 ${v}, ptr ${slotP}, align 8`);
        }
        return sv;
      }
      case "struct_with": {
        const baseVal = this.emitExpr(expr.base);
        const baseStruct = this.inferStructType(expr.base);
        if (baseStruct) {
          const fm = this.structFieldIdx.get(baseStruct)!;
          const sv = this.fresh("stw");
          this.emit(`${sv} = call i64 @verin_struct_clone(ptr %m, i64 ${baseVal})`);
          const raw = this.fresh("stw_raw");
          const sp = this.fresh("stw_p");
          const fp0 = this.fresh("stw_f0");
          this.emit(`${raw} = and i64 ${sv}, 281474976710655`);
          this.emit(`${sp} = inttoptr i64 ${raw} to ptr`);
          this.emit(`${fp0} = getelementptr inbounds %VerinStructHdr, ptr ${sp}, i32 1`);
          for (const f of expr.entries) {
            const idx = fm.get(f.key);
            if (idx === undefined) continue;
            const v = this.emitExpr(f.value);
            if (!this.isFreshNonAliasingExpr(f.value)) this.emitInlineFreezeStruct(v);
            const slotP = this.fresh("stw_fp");
            this.emit(`${slotP} = getelementptr inbounds i64, ptr ${fp0}, i32 ${idx}`);
            this.emit(`store i64 ${v}, ptr ${slotP}, align 8`);
          }
          return sv;
        }
        const cl = this.fresh("wcl");
        this.emit(`${cl} = call i64 @verin_with_clone(ptr %m, i64 ${baseVal})`);
        for (const f of expr.entries) {
          const v = this.emitExpr(f.value);
          const { sstrSym } = this.strings.intern(f.key);
          this.emit(`call i64 @verin_with_set_sstr(ptr %m, i64 ${cl}, ptr ${sstrSym}, i64 ${v})`);
        }
        return cl;
      }
      case "prop": {
        if (expr.object.kind === "ident") {
          const ev = this.resolveEnumConst(expr.object.name, expr.prop);
          if (ev !== undefined) {
            const boxed = llvmBoxedDoubleConst(ev);
            if (boxed !== null) return boxed;
            const b = this.fresh("eb");
            this.emit(`${b} = call i64 @verin_box_f64(double ${llvmDouble(ev)})`);
            return b;
          }
        }
        const stName = this.inferStructType(expr.object);
        if (stName) {
          const slotIdx = this.structFieldIdx.get(stName)?.get(expr.prop);
          if (slotIdx !== undefined) {
            return this.emitStructFieldVal(expr.object, stName, slotIdx, expr.prop);
          }
        }
        if (expr.object.kind === "ident" && expr.prop === "len" && this.localStackArrays.has(expr.object.name)) {
          const boxed = llvmBoxedDoubleConst(this.localStackArrays.get(expr.object.name)!.len);
          if (boxed !== null) return boxed;
        }
        if (expr.object.kind === "ident" && expr.prop === "len" && this.constRodataLists.has(expr.object.name)) {
          const boxed = llvmBoxedDoubleConst(this.constRodataLists.get(expr.object.name)!.len);
          if (boxed !== null) return boxed;
        }
        if (expr.prop === "len") {
          const isSoa = Boolean(this.resolveSoaExprType(expr.object));
          const n = isSoa
            ? (() => {
                const obj = this.emitExpr(expr.object);
                const raw = this.fresh("sl_raw");
                const sp = this.fresh("sl_p");
                const fp0 = this.fresh("sl_f0");
                const col0 = this.fresh("sl_c0");
                this.emit(`${raw} = and i64 ${obj}, 281474976710655`);
                this.emit(`${sp} = inttoptr i64 ${raw} to ptr`);
                this.emit(`${fp0} = getelementptr inbounds %VerinStructHdr, ptr ${sp}, i32 1`);
                this.emit(`${col0} = load i64, ptr ${fp0}, align 8`);
                return this.emitInlineValLenI32(col0);
              })()
            : this.emitStrValLenI32(expr.object);
          const d = this.fresh("ld");
          const b = this.fresh("lb");
          this.emit(`${d} = sitofp i32 ${n} to double`);
          this.emit(`${b} = call i64 @verin_box_f64(double ${d})`);
          return b;
        }
        const obj = this.emitExpr(expr.object);
        const polyShapes = isOptBetEnabled("poly_struct_prop_ic", true)
          ? this.autoStructs.polyPropMap.get(expr.prop)
          : isOptBetEnabled("mono_struct_prop_ic", true) && this.autoStructs.monoPropMap.has(expr.prop)
            ? [this.autoStructs.monoPropMap.get(expr.prop)!]
            : undefined;
        if (polyShapes && polyShapes.length > 0) {
          // Guarded monomorphic/polymorphic (<=4 shapes) inline struct/auto-record field cache:
          // checks (tag == VERIN_TAG_STRUCT && st->desc == desc_i) -> direct 1-cycle load!
          const tag = this.fresh("ic_tag");
          const isSt = this.fresh("ic_is");
          const expSt = this.fresh("ic_es");
          const chkLbl = this.freshLabel("ic_chk");
          const slowLbl = this.freshLabel("ic_slow");
          const joinLbl = this.freshLabel("ic_join");
          const resSlot = this.allocaSlot("i64", "ic_r_");
          this.emit(`${tag} = and i64 ${obj}, -281474976710656`);
          this.emit(`${isSt} = icmp eq i64 ${tag}, -844424930131968`);
          this.emit(`${expSt} = call i1 @llvm.expect.i1(i1 ${isSt}, i1 true)`);
          this.emitTerm(`br i1 ${expSt}, label %${chkLbl}, label %${slowLbl}`);
          this.label(chkLbl);
          const raw = this.fresh("ic_raw");
          const sp = this.fresh("ic_p");
          const dp = this.fresh("ic_dp");
          const dv = this.fresh("ic_dv");
          this.emit(`${raw} = and i64 ${obj}, 281474976710655`);
          this.emit(`${sp} = inttoptr i64 ${raw} to ptr`);
          this.emit(`${dp} = getelementptr inbounds %VerinStructHdr, ptr ${sp}, i32 0, i32 2`);
          this.emit(`${dv} = load ptr, ptr ${dp}, align 8`);
          const sameSlot = polyShapes.every((s) => s.slotIdx === polyShapes[0].slotIdx);
          if (sameSlot) {
            // Fast path: all shapes store this property at the exact same slot offset!
            let hitReg = this.fresh("ic_ok0");
            this.emit(`${hitReg} = icmp eq ptr ${dv}, ${polyShapes[0].descSym}`);
            for (let i = 1; i < polyShapes.length; i++) {
              const cmpI = this.fresh(`ic_ok${i}`);
              const orI = this.fresh(`ic_or${i}`);
              this.emit(`${cmpI} = icmp eq ptr ${dv}, ${polyShapes[i].descSym}`);
              this.emit(`${orI} = or i1 ${hitReg}, ${cmpI}`);
              hitReg = orI;
            }
            const expHit = this.fresh("ic_eh");
            const fastLbl = this.freshLabel("ic_fast");
            this.emit(`${expHit} = call i1 @llvm.expect.i1(i1 ${hitReg}, i1 true)`);
            this.emitTerm(`br i1 ${expHit}, label %${fastLbl}, label %${slowLbl}`);
            this.label(fastLbl);
            const fp0 = this.fresh("ic_f0");
            const fp = this.fresh("ic_fp");
            const fv = this.fresh("ic_fv");
            this.emit(`${fp0} = getelementptr inbounds %VerinStructHdr, ptr ${sp}, i32 1`);
            this.emit(`${fp} = getelementptr inbounds i64, ptr ${fp0}, i32 ${polyShapes[0].slotIdx}`);
            this.emit(`${fv} = load i64, ptr ${fp}, align 8`);
            this.emit(`store i64 ${fv}, ptr ${resSlot}, align 8`);
            this.emitTerm(`br label %${joinLbl}`);
          } else {
            // Polymorphic distinct slot offsets: compute slot index branchlessly via `select` -> 1 single load!
            let slotReg = "-1";
            for (let i = 0; i < polyShapes.length; i++) {
              const cmpI = this.fresh(`ic_m${i}`);
              const selI = this.fresh(`ic_s${i}`);
              this.emit(`${cmpI} = icmp eq ptr ${dv}, ${polyShapes[i].descSym}`);
              this.emit(`${selI} = select i1 ${cmpI}, i32 ${polyShapes[i].slotIdx}, i32 ${slotReg}`);
              slotReg = selI;
            }
            const hit = this.fresh("ic_hit");
            const expHit = this.fresh("ic_eh");
            const fastLbl = this.freshLabel("ic_fast");
            this.emit(`${hit} = icmp sge i32 ${slotReg}, 0`);
            this.emit(`${expHit} = call i1 @llvm.expect.i1(i1 ${hit}, i1 true)`);
            this.emitTerm(`br i1 ${expHit}, label %${fastLbl}, label %${slowLbl}`);
            this.label(fastLbl);
            const fp0 = this.fresh("ic_f0");
            const fp = this.fresh("ic_fp");
            const fv = this.fresh("ic_fv");
            this.emit(`${fp0} = getelementptr inbounds %VerinStructHdr, ptr ${sp}, i32 1`);
            this.emit(`${fp} = getelementptr inbounds i64, ptr ${fp0}, i32 ${slotReg}`);
            this.emit(`${fv} = load i64, ptr ${fp}, align 8`);
            this.emit(`store i64 ${fv}, ptr ${resSlot}, align 8`);
            this.emitTerm(`br label %${joinLbl}`);
          }
          this.label(slowLbl);
          const { sstrSym } = this.strings.intern(expr.prop);
          const sv = this.fresh("pr");
          this.emit(`${sv} = call i64 @verin_get_prop_sstr(ptr %m, i64 ${obj}, ptr ${sstrSym}) cold`);
          this.emit(`store i64 ${sv}, ptr ${resSlot}, align 8`);
          this.emitTerm(`br label %${joinLbl}`);
          this.label(joinLbl);
          const out = this.fresh("ic_out");
          this.emit(`${out} = load i64, ptr ${resSlot}, align 8`);
          return out;
        }
        const { sstrSym } = this.strings.intern(expr.prop);
        const r = this.fresh("pr");
        this.emit(`${r} = call i64 @verin_get_prop_sstr(ptr %m, i64 ${obj}, ptr ${sstrSym})`);
        return r;
      }
      case "typed_array": {
        const elemKindMap: Record<string, number> = {
          u8: 0, i8: 1, u16: 2, i16: 3, u32: 4, i32: 5,
          u64: 6, i64: 7, f32: 8, f64: 9, bool: 10,
        };
        if (expr.soa && this.structDecls.has(expr.elemType)) {
          // Columnar SoA layout: packed VerinStruct holding one contiguous VerinTypedBuf per field!
          const decl = this.structDecls.get(expr.elemType)!;
          const len = expr.sizeExpr ? this.emitI32Expr(expr.sizeExpr) : "0";
          const cap = expr.capExpr ? this.emitI32Expr(expr.capExpr) : len;
          const sv = this.fresh("soa");
          this.emit(`${sv} = call i64 @verin_struct_new(ptr %m, ptr @verin_sdesc_${sanitizeSym(decl.name)})`);
          const raw = this.fresh("soa_raw");
          const sp = this.fresh("soa_p");
          const fp0 = this.fresh("soa_f0");
          this.emit(`${raw} = and i64 ${sv}, 281474976710655`);
          this.emit(`${sp} = inttoptr i64 ${raw} to ptr`);
          this.emit(`${fp0} = getelementptr inbounds %VerinStructHdr, ptr ${sp}, i32 1`);
          for (let i = 0; i < decl.fields.length; i++) {
            const fld = decl.fields[i];
            const fBase = fld.typeName.replace(/\?$/, "").trim();
            const fKind = elemKindMap[fBase] ?? 11;
            const col = this.fresh("col");
            this.emit(`${col} = call i64 @verin_tbuf_new(ptr %m, i32 ${fKind}, i32 ${len}, i32 ${cap}, i32 0, i64 ${VERIN_NULL})`);
            const slotP = this.fresh("soa_fp");
            this.emit(`${slotP} = getelementptr inbounds i64, ptr ${fp0}, i32 ${i}`);
            this.emit(`store i64 ${col}, ptr ${slotP}, align 8`);
          }
          return sv;
        }
        const kind = elemKindMap[expr.elemType] ?? 11;
        const len = expr.sizeExpr ? this.emitI32Expr(expr.sizeExpr) : "0";
        const cap = expr.capExpr ? this.emitI32Expr(expr.capExpr) : len;
        const hasFill = expr.fillExpr ? 1 : 0;
        const fillVal = expr.fillExpr ? this.emitExpr(expr.fillExpr) : VERIN_NULL;
        const r = this.fresh("tb");
        this.emit(`${r} = call i64 @verin_tbuf_new(ptr %m, i32 ${kind}, i32 ${len}, i32 ${cap}, i32 ${hasFill}, i64 ${fillVal})`);
        return r;
      }
      case "index": {
        if (expr.object.kind === "ident" && this.constRodataLists.has(expr.object.name) && expr.index.kind !== "range") {
          const cl = this.constRodataLists.get(expr.object.name)!;
          const idx = this.emitI32Expr(expr.index);
          const inb = this.fresh("clv_ok");
          const inbLbl = this.freshLabel("clv_inb");
          const doneLbl = this.freshLabel("clv_done");
          const slot = this.allocaSlot("i64", "clv_r_");
          this.emit(`store i64 ${VERIN_NULL}, ptr ${slot}, align 8`);
          this.emit(`${inb} = icmp ult i32 ${idx}, ${cl.len}`);
          this.emitTerm(`br i1 ${inb}, label %${inbLbl}, label %${doneLbl}`);
          this.label(inbLbl);
          const ep = this.fresh("clv_ep");
          if (cl.kind === "i64") {
            const lv = this.fresh("clv_lv");
            const dv = this.fresh("clv_dv");
            const bv = this.fresh("clv_bv");
            this.emit(`${ep} = getelementptr inbounds [${cl.len} x i64], ptr ${cl.sym}, i32 0, i32 ${idx}`);
            this.emit(`${lv} = load i64, ptr ${ep}, align 8`);
            this.emit(`${dv} = sitofp i64 ${lv} to double`);
            this.emit(`${bv} = call i64 @verin_box_f64(double ${dv})`);
            this.emit(`store i64 ${bv}, ptr ${slot}, align 8`);
          } else {
            const sp = this.fresh("clv_sp");
            const pi = this.fresh("clv_pi");
            const tv = this.fresh("clv_tv");
            this.emit(`${ep} = getelementptr inbounds [${cl.len} x ptr], ptr ${cl.sym}, i32 0, i32 ${idx}`);
            this.emit(`${sp} = load ptr, ptr ${ep}, align 8`);
            this.emit(`${pi} = ptrtoint ptr ${sp} to i64`);
            this.emit(`${tv} = or i64 ${pi}, 18445055223849287680`);
            this.emit(`store i64 ${tv}, ptr ${slot}, align 8`);
          }
          this.emitTerm(`br label %${doneLbl}`);
          this.label(doneLbl);
          const out = this.fresh("clv_out");
          this.emit(`${out} = load i64, ptr ${slot}, align 8`);
          return out;
        }
        if (expr.object.kind === "ident" && this.localStackArrays.has(expr.object.name) && expr.index.kind !== "range") {
          const d = this.emitNumExpr(expr);
          const b = this.fresh("sab");
          this.emit(`${b} = call i64 @verin_box_f64(double ${d})`);
          return b;
        }
        if (expr.object.kind === "ident" && this.localListBuilders.has(expr.object.name) && expr.index.kind !== "range") {
          const lb = this.localListBuilders.get(expr.object.name)!;
          const idx = this.emitI32Expr(expr.index);
          const l = this.fresh("lbg_l");
          const inb = this.fresh("lbg_ok");
          const inbLbl = this.freshLabel("lbg_inb");
          const doneLbl = this.freshLabel("lbg_done");
          const slot = this.allocaSlot("i64", "lbg_r_");
          this.emit(`store i64 ${VERIN_NULL}, ptr ${slot}, align 8`);
          this.emit(`${l} = load i32, ptr ${lb.lenSlot}, align 4`);
          this.emit(`${inb} = icmp ult i32 ${idx}, ${l}`);
          this.emitTerm(`br i1 ${inb}, label %${inbLbl}, label %${doneLbl}`);
          this.label(inbLbl);
          const p = this.fresh("lbg_p");
          const ep = this.fresh("lbg_ep");
          const v = this.fresh("lbg_v");
          this.emit(`${p} = load ptr, ptr ${lb.ptrSlot}, align 8`);
          this.emit(`${ep} = getelementptr inbounds i64, ptr ${p}, i32 ${idx}`);
          this.emit(`${v} = load i64, ptr ${ep}, align 8`);
          this.emit(`store i64 ${v}, ptr ${slot}, align 8`);
          this.emitTerm(`br label %${doneLbl}`);
          this.label(doneLbl);
          const out = this.fresh("lbg_out");
          this.emit(`${out} = load i64, ptr ${slot}, align 8`);
          return out;
        }
        // SoA row access: `nodes[i]` / `a.fixes[i]` -> reconstructs packed Struct from parallel columns!
        const soaRowSt = expr.index.kind !== "range" ? this.resolveSoaExprType(expr.object) : undefined;
        if (soaRowSt && expr.index.kind !== "range") {
          const decl = this.structDecls.get(soaRowSt)!;
          const soaVal = this.emitExpr(expr.object);
          const idx = this.emitI32Expr(expr.index);
          const raw = this.fresh("sr_raw");
          const sp = this.fresh("sr_p");
          const cfp0 = this.fresh("sr_c0");
          this.emit(`${raw} = and i64 ${soaVal}, 281474976710655`);
          this.emit(`${sp} = inttoptr i64 ${raw} to ptr`);
          this.emit(`${cfp0} = getelementptr inbounds %VerinStructHdr, ptr ${sp}, i32 1`);
          const row = this.fresh("srow");
          this.emit(`${row} = call i64 @verin_struct_new(ptr %m, ptr @verin_sdesc_${sanitizeSym(decl.name)})`);
          const rraw = this.fresh("srr");
          const rsp = this.fresh("srp");
          const rfp0 = this.fresh("srf0");
          this.emit(`${rraw} = and i64 ${row}, 281474976710655`);
          this.emit(`${rsp} = inttoptr i64 ${rraw} to ptr`);
          this.emit(`${rfp0} = getelementptr inbounds %VerinStructHdr, ptr ${rsp}, i32 1`);
          for (let i = 0; i < decl.fields.length; i++) {
            const cp = this.fresh("scp");
            const col = this.fresh("scol");
            const fv = this.fresh("sfv");
            const rp = this.fresh("srp");
            this.emit(`${cp} = getelementptr inbounds i64, ptr ${cfp0}, i32 ${i}`);
            this.emit(`${col} = load i64, ptr ${cp}, align 8`);
            this.emit(`${fv} = call i64 @verin_tbuf_get_i32(ptr %m, i64 ${col}, i32 ${idx})`);
            this.emit(`${rp} = getelementptr inbounds i64, ptr ${rfp0}, i32 ${i}`);
            this.emit(`store i64 ${fv}, ptr ${rp}, align 8`);
          }
          return row;
        }
        const obj = this.emitExpr(expr.object);
        if (expr.index.kind === "range") {
          const lo = this.emitI32Expr(expr.index.start);
          let hi = this.emitI32Expr(expr.index.end);
          if (expr.index.inclusive) {
            const hi1 = this.fresh("hi1");
            this.emit(`${hi1} = add i32 ${hi}, 1`);
            hi = hi1;
          }
          const r = this.fresh("sl");
          this.emit(`${r} = call i64 @verin_tbuf_slice(ptr %m, i64 ${obj}, i32 ${lo}, i32 ${hi})`);
          return r;
        }
        const r = this.fresh("ix");
        if (this.isNumeric(expr.index)) {
          const idx = this.emitI32Expr(expr.index);
          if (isOptBetEnabled("inline_list_len_and_get", true)) {
            const tag = this.fresh("li_tag");
            const isList = this.fresh("li_il");
            const expL = this.fresh("li_el");
            const listLbl = this.freshLabel("li_list");
            const inbLbl = this.freshLabel("li_inb");
            const slowLbl = this.freshLabel("li_slow");
            const doneLbl = this.freshLabel("li_done");
            const slot = this.allocaSlot("i64", "li_r_");
            this.emit(`${tag} = and i64 ${obj}, ${VERIN_TAG_MASK_S}`);
            this.emit(`${isList} = icmp eq i64 ${tag}, ${VERIN_TAG_LIST_S}`);
            this.emit(`${expL} = call i1 @llvm.expect.i1(i1 ${isList}, i1 true)`);
            this.emitTerm(`br i1 ${expL}, label %${listLbl}, label %${slowLbl}`);

            this.label(listLbl);
            const raw = this.fresh("li_raw");
            const ptr = this.fresh("li_p");
            const lp = this.fresh("li_lp");
            const len = this.fresh("li_len");
            const inb = this.fresh("li_inb");
            const expInb = this.fresh("li_ei");
            this.emit(`${raw} = and i64 ${obj}, 281474976710655`);
            this.emit(`${ptr} = inttoptr i64 ${raw} to ptr`);
            this.emit(`${lp} = getelementptr inbounds %VerinStr, ptr ${ptr}, i32 0, i32 1`);
            this.emit(`${len} = load i32, ptr ${lp}, align 4`);
            this.emit(`${inb} = icmp ult i32 ${idx}, ${len}`);
            this.emit(`${expInb} = call i1 @llvm.expect.i1(i1 ${inb}, i1 true)`);
            this.emitTerm(`br i1 ${expInb}, label %${inbLbl}, label %${slowLbl}`);

            this.label(inbLbl);
            const ip = this.fresh("li_ip");
            const items = this.fresh("li_it");
            const ep = this.fresh("li_ep");
            const ev = this.fresh("li_ev");
            this.emit(`${ip} = getelementptr inbounds %VerinStr, ptr ${ptr}, i32 0, i32 4`);
            this.emit(`${items} = load ptr, ptr ${ip}, align 8`);
            this.emit(`${ep} = getelementptr inbounds i64, ptr ${items}, i32 ${idx}`);
            this.emit(`${ev} = load i64, ptr ${ep}, align 8`);
            this.emit(`store i64 ${ev}, ptr ${slot}, align 8`);
            this.emitTerm(`br label %${doneLbl}`);

            this.label(slowLbl);
            const sv = this.fresh("li_sv");
            this.emit(`${sv} = call i64 @verin_get_index_i32(ptr %m, i64 ${obj}, i32 ${idx}) cold`);
            this.emit(`store i64 ${sv}, ptr ${slot}, align 8`);
            this.emitTerm(`br label %${doneLbl}`);

            this.label(doneLbl);
            this.emit(`${r} = load i64, ptr ${slot}, align 8`);
            return r;
          }
          this.emit(`${r} = call i64 @verin_get_index_i32(ptr %m, i64 ${obj}, i32 ${idx})`);
        } else {
          const idx = this.emitExpr(expr.index);
          if (isOptBetEnabled("inline_dyn_list_get_index", true) && expr.index.kind !== "str") {
            const tag = this.fresh("dli_tag");
            const isList = this.fresh("dli_il");
            const idxMask = this.fresh("dli_im");
            const isNum = this.fresh("dli_in");
            const fastCond = this.fresh("dli_fc");
            const listLbl = this.freshLabel("dli_list");
            const inbLbl = this.freshLabel("dli_inb");
            const slowLbl = this.freshLabel("dli_slow");
            const doneLbl = this.freshLabel("dli_done");
            const slot = this.allocaSlot("i64", "dli_r_");
            this.emit(`${tag} = and i64 ${obj}, ${VERIN_TAG_MASK_S}`);
            this.emit(`${isList} = icmp eq i64 ${tag}, ${VERIN_TAG_LIST_S}`);
            this.emit(`${idxMask} = and i64 ${idx}, -2251799813685248`);
            this.emit(`${isNum} = icmp ne i64 ${idxMask}, -2251799813685248`);
            this.emit(`${fastCond} = and i1 ${isList}, ${isNum}`);
            this.emitTerm(`br i1 ${fastCond}, label %${listLbl}, label %${slowLbl}`);

            this.label(listLbl);
            const dIdx = this.fresh("dli_d");
            const iIdx = this.fresh("dli_i");
            const dBack = this.fresh("dli_db");
            const isInt = this.fresh("dli_ii");
            const raw = this.fresh("dli_raw");
            const ptr = this.fresh("dli_p");
            const lp = this.fresh("dli_lp");
            const len = this.fresh("dli_len");
            const inb = this.fresh("dli_inb");
            const ok = this.fresh("dli_ok");
            this.emit(`${dIdx} = bitcast i64 ${idx} to double`);
            this.emit(`${iIdx} = fptosi double ${dIdx} to i32`);
            this.emit(`${dBack} = sitofp i32 ${iIdx} to double`);
            this.emit(`${isInt} = fcmp oeq double ${dBack}, ${dIdx}`);
            this.emit(`${raw} = and i64 ${obj}, 281474976710655`);
            this.emit(`${ptr} = inttoptr i64 ${raw} to ptr`);
            this.emit(`${lp} = getelementptr inbounds %VerinStr, ptr ${ptr}, i32 0, i32 1`);
            this.emit(`${len} = load i32, ptr ${lp}, align 4`);
            this.emit(`${inb} = icmp ult i32 ${iIdx}, ${len}`);
            this.emit(`${ok} = and i1 ${isInt}, ${inb}`);
            this.emitTerm(`br i1 ${ok}, label %${inbLbl}, label %${slowLbl}`);

            this.label(inbLbl);
            const ip = this.fresh("dli_ip");
            const items = this.fresh("dli_it");
            const ep = this.fresh("dli_ep");
            const ev = this.fresh("dli_ev");
            this.emit(`${ip} = getelementptr inbounds %VerinStr, ptr ${ptr}, i32 0, i32 4`);
            this.emit(`${items} = load ptr, ptr ${ip}, align 8`);
            this.emit(`${ep} = getelementptr inbounds i64, ptr ${items}, i32 ${iIdx}`);
            this.emit(`${ev} = load i64, ptr ${ep}, align 8`);
            this.emit(`store i64 ${ev}, ptr ${slot}, align 8`);
            this.emitTerm(`br label %${doneLbl}`);

            this.label(slowLbl);
            const sv = this.fresh("dli_sv");
            this.emit(`${sv} = call i64 @verin_get_index(ptr %m, i64 ${obj}, i64 ${idx})`);
            this.emit(`store i64 ${sv}, ptr ${slot}, align 8`);
            this.emitTerm(`br label %${doneLbl}`);

            this.label(doneLbl);
            this.emit(`${r} = load i64, ptr ${slot}, align 8`);
            return r;
          }
          this.emit(`${r} = call i64 @verin_get_index(ptr %m, i64 ${obj}, i64 ${idx})`);
        }
        return r;
      }
      case "unary": {
        if (expr.op === "!") return this.emitBoxBool(this.emitBoolExpr(expr));
        if (expr.op === "-") {
          const d = this.emitNumExpr(expr);
          const b = this.fresh("nb");
          this.emit(`${b} = call i64 @verin_box_f64(double ${d})`);
          return b;
        }
        const a = this.emitExpr(expr.expr);
        const r = this.fresh("un");
        this.emit(`${r} = call i64 @verin_un_op(ptr %m, i32 ${UN_OP_CODES[expr.op] ?? 0}, i64 ${a})`);
        return r;
      }
      case "binary": {
        if (expr.op === "&&" || expr.op === "||") {
          const slot = this.allocaSlot("i64", "binsc_");
          const lhs = this.emitExpr(expr.left);
          this.emit(`store i64 ${lhs}, ptr ${slot}, align 8`);
          const tr = this.fresh("tr");
          const cond = this.fresh("b");
          this.emit(`${tr} = call i32 @verin_is_truthy(i64 ${lhs})`);
          this.emit(`${cond} = icmp ne i32 ${tr}, 0`);
          const rhsLbl = this.freshLabel("bin_rhs");
          const endLbl = this.freshLabel("bin_end");
          if (expr.op === "&&") this.emitTerm(`br i1 ${cond}, label %${rhsLbl}, label %${endLbl}`);
          else this.emitTerm(`br i1 ${cond}, label %${endLbl}, label %${rhsLbl}`);
          this.label(rhsLbl);
          const rhs = this.emitExpr(expr.right);
          this.emit(`store i64 ${rhs}, ptr ${slot}, align 8`);
          this.emitTerm(`br label %${endLbl}`);
          this.label(endLbl);
          const out = this.fresh("bin_v");
          this.emit(`${out} = load i64, ptr ${slot}, align 8`);
          return out;
        }
        if (
          expr.op === "-" ||
          expr.op === "*" ||
          expr.op === "/" ||
          expr.op === "%" ||
          (expr.op === "+" && this.isNumeric(expr.left) && this.isNumeric(expr.right))
        ) {
          const d = this.emitNumExpr(expr);
          const b = this.fresh("ab");
          this.emit(`${b} = call i64 @verin_box_f64(double ${d})`);
          return b;
        }
        if (
          (expr.op === "<" || expr.op === "<=" || expr.op === ">" || expr.op === ">=") &&
          (this.isNumeric(expr.left) ||
            this.isNumeric(expr.right) ||
            (isOptBetEnabled("inline_const_str_cmp_1char", true) &&
              ((LlvmFnBuilder.getAsciiSingleByte(expr.right) ?? 0) > 0 ||
                (LlvmFnBuilder.getAsciiSingleByte(expr.left) ?? 0) > 0)))
        ) {
          return this.emitBoxBool(this.emitBoolExpr(expr));
        }
        if (expr.op === "==" || expr.op === "!=") {
          return this.emitBoxBool(this.emitBoolExpr(expr));
        }
        if (expr.op === "+" && (this.isKnownStrExpr(expr.left) || this.isKnownStrExpr(expr.right))) {
          const a = this.emitExpr(expr.left);
          const b = this.emitExpr(expr.right);
          const r = this.fresh("cat");
          this.emit(`${r} = call i64 @verin_str_concat(ptr %m, i64 ${a}, i64 ${b})`);
          return r;
        }
        const a = this.emitExpr(expr.left);
        const b = this.emitExpr(expr.right);
        const r = this.fresh("bin");
        this.emit(`${r} = call i64 @verin_bin_op(ptr %m, i32 ${BIN_OP_CODES[expr.op] ?? 0}, i64 ${a}, i64 ${b})`);
        return r;
      }
      case "ternary": {
        const cond = this.emitBoolExpr(expr.cond);
        const thenLbl = this.freshLabel("tv_t");
        const elseLbl = this.freshLabel("tv_e");
        const endLbl = this.freshLabel("tv_end");
        const slot = this.allocaSlot("i64", "tv_");
        this.emitTerm(`br i1 ${cond}, label %${thenLbl}, label %${elseLbl}`);
        this.label(thenLbl);
        const tv = this.emitExpr(expr.thenExpr);
        this.emit(`store i64 ${tv}, ptr ${slot}, align 8`);
        this.emitTerm(`br label %${endLbl}`);
        this.label(elseLbl);
        const ev = this.emitExpr(expr.elseExpr);
        this.emit(`store i64 ${ev}, ptr ${slot}, align 8`);
        this.emitTerm(`br label %${endLbl}`);
        this.label(endLbl);
        const out = this.fresh("tv_v");
        this.emit(`${out} = load i64, ptr ${slot}, align 8`);
        return out;
      }
      case "range": {
        const s = this.emitExpr(expr.start);
        const e = this.emitExpr(expr.end);
        const r = this.fresh("rng");
        this.emit(`${r} = call i64 @verin_range_new(ptr %m, i64 ${s}, i64 ${e}, i32 ${expr.inclusive ? 1 : 0})`);
        return r;
      }
      case "quantifier": {
        const b = this.emitBoolExpr(expr);
        const r = this.fresh("qbox");
        this.emit(`${r} = select i1 ${b}, i64 ${VERIN_TRUE}, i64 ${VERIN_FALSE}`);
        return r;
      }
      case "call":
        return this.emitCall(expr);
      case "inline_wasm": {
        const { reg, ty } = this.emitInlineWasmRaw(expr);
        let d = reg;
        if (ty !== "double") {
          d = this.fresh("watd");
          this.emit(`${d} = sitofp ${ty} ${reg} to double`);
        }
        const b = this.fresh("watb");
        this.emit(`${b} = call i64 @verin_box_f64(double ${d})`);
        return b;
      }
      case "match":
        return this.emitMatch(expr.subject, expr.arms);
      case "try":
      case "try_propagate":
        return this.emitExpr(expr.expr);
      case "pipe":
        return this.emitPipe(expr);
      case "transact": {
        const szp = this.fresh("mszp");
        const sz = this.fresh("msz");
        this.emit(`${szp} = getelementptr %MachineState, ptr null, i32 1`);
        this.emit(`${sz} = ptrtoint ptr ${szp} to i64`);
        this.emit(`call void @verin_tx_begin(ptr %m, i32 ${expr.mode === "sandbox" ? 1 : 0}, i64 ${sz})`);
        const valSlot = this.allocaSlot("i64", "txv_");
        this.emit(`store i64 ${VERIN_NULL}, ptr ${valSlot}, align 8`);
        for (let i = 0; i < expr.body.length; i++) {
          if (this.terminated) break;
          const st = expr.body[i];
          if (i === expr.body.length - 1 && st.kind === "expr") {
            const v = this.emitExpr(st.expr);
            this.emit(`store i64 ${v}, ptr ${valSlot}, align 8`);
          } else {
            this.emitStmt(st);
          }
        }
        const v = this.fresh("txv");
        const res = this.fresh("txr");
        this.emit(`${v} = load i64, ptr ${valSlot}, align 8`);
        this.emit(`${res} = call i64 @verin_tx_end(ptr %m, i64 ${v}, i64 ${sz})`);
        return res;
      }
      case "shell": {
        const argvL = this.fresh("shargs");
        this.emit(`${argvL} = call i64 @verin_list_new(ptr %m)`);
        for (const p of expr.parts) {
          let pv: string;
          if (p.kind === "word") {
            const s = this.strings.intern(p.value);
            pv = this.fresh("shw");
            this.emit(`${pv} = call i64 @verin_str_lit(ptr %m, ptr ${s.sym}, i32 ${s.byteLen})`);
          } else {
            pv = this.emitExpr(p.expr);
          }
          this.emit(`call i64 @verin_list_push(ptr %m, i64 ${argvL}, i64 ${pv})`);
        }
        const callArgs = this.fresh("shcall");
        this.emit(`${callArgs} = call i64 @verin_list_new(ptr %m)`);
        this.emit(`call i64 @verin_list_push(ptr %m, i64 ${callArgs}, i64 ${argvL})`);
        const nsStr = this.strings.intern("sh");
        const fnStr = this.strings.intern("exec");
        const r = this.fresh("shres");
        this.emit(
          `${r} = call i64 @verin_cap_call(ptr %m, ptr ${nsStr.sym}, i32 ${nsStr.byteLen}, ptr ${fnStr.sym}, i32 ${fnStr.byteLen}, i64 ${callArgs})`,
        );
        return r;
      }
      case "within": {
        const timeEntry = expr.budget.find((b) => b.key === "time");
        let prevDl: string | null = null;
        if (timeEntry) {
          const tv = this.emitExpr(timeEntry.value);
          const td = this.fresh("wtd");
          prevDl = this.fresh("wdl");
          this.emit(`${td} = call double @verin_unbox_f64(i64 ${tv})`);
          this.emit(`${prevDl} = call i64 @verin_rt_within_push_ms(ptr %m, double ${td})`);
        }
        const valSlot = this.allocaSlot("i64", "blkv_");
        this.emit(`store i64 ${VERIN_NULL}, ptr ${valSlot}, align 8`);
        for (let i = 0; i < expr.body.length; i++) {
          if (this.terminated) break;
          const st = expr.body[i];
          if (i === expr.body.length - 1 && st.kind === "expr") {
            const v = this.emitExpr(st.expr);
            this.emit(`store i64 ${v}, ptr ${valSlot}, align 8`);
          } else {
            this.emitStmt(st);
          }
        }
        if (prevDl && !this.terminated) {
          this.emit(`call void @verin_rt_within_pop(ptr %m, i64 ${prevDl})`);
        }
        if (this.terminated) return VERIN_NULL;
        const v = this.fresh("bv");
        this.emit(`${v} = load i64, ptr ${valSlot}, align 8`);
        return v;
      }
      case "with_ctx": {
        let timeExpr: Expr | undefined;
        const scanRefs = (refs: Array<{ name: string; args: Array<{ key: string; value: Expr }> }>, seen: Set<string>): void => {
          for (const ctx of refs) {
            if (ctx.name === "budget") {
              const t = ctx.args.find((a) => a.key === "time");
              if (t) timeExpr = t.value;
            } else if (!seen.has(ctx.name)) {
              const decl = this.ir.checked.program.policies?.find((p) => p.name === ctx.name);
              if (decl) {
                seen.add(ctx.name);
                scanRefs(decl.items, seen);
              }
            }
          }
        };
        scanRefs(expr.contexts, new Set());
        let prevDl: string | null = null;
        if (timeExpr) {
          const tv = this.emitExpr(timeExpr);
          const td = this.fresh("wtd");
          prevDl = this.fresh("wdl");
          this.emit(`${td} = call double @verin_unbox_f64(i64 ${tv})`);
          this.emit(`${prevDl} = call i64 @verin_rt_within_push_ms(ptr %m, double ${td})`);
        }
        const valSlot = this.allocaSlot("i64", "blkv_");
        this.emit(`store i64 ${VERIN_NULL}, ptr ${valSlot}, align 8`);
        for (let i = 0; i < expr.body.length; i++) {
          if (this.terminated) break;
          const st = expr.body[i];
          if (i === expr.body.length - 1 && st.kind === "expr") {
            const v = this.emitExpr(st.expr);
            this.emit(`store i64 ${v}, ptr ${valSlot}, align 8`);
          } else {
            this.emitStmt(st);
          }
        }
        if (prevDl && !this.terminated) {
          this.emit(`call void @verin_rt_within_pop(ptr %m, i64 ${prevDl})`);
        }
        if (this.terminated) return VERIN_NULL;
        const v = this.fresh("bv");
        this.emit(`${v} = load i64, ptr ${valSlot}, align 8`);
        return v;
      }
      case "try_block": {
        const valSlot = this.allocaSlot("i64", "blkv_");
        this.emit(`store i64 ${VERIN_NULL}, ptr ${valSlot}, align 8`);
        for (let i = 0; i < expr.body.length; i++) {
          if (this.terminated) break;
          const st = expr.body[i];
          if (i === expr.body.length - 1 && st.kind === "expr") {
            const v = this.emitExpr(st.expr);
            this.emit(`store i64 ${v}, ptr ${valSlot}, align 8`);
          } else {
            this.emitStmt(st);
          }
        }
        const v = this.fresh("bv");
        this.emit(`${v} = load i64, ptr ${valSlot}, align 8`);
        return v;
      }
      case "concurrent_expr":
        return this.emitConcurrentExpr(expr);
      default:
        return VERIN_NULL;
    }
  }

  private emitParThunkCaptureEnv(): { capNames: string[]; envPtr: string; frozenRegs: string[] } {
    const capNames = Array.from(this.localSlots.keys());
    const frozenRegs: string[] = [];
    if (capNames.length === 0) {
      return { capNames, envPtr: "null", frozenRegs };
    }
    const envArr = this.allocaSlot(`[${capNames.length} x i64]`, "penv_");
    for (let i = 0; i < capNames.length; i++) {
      const name = capNames[i]!;
      const rawV = this.emitExpr({
        kind: "ident",
        name,
        span: { line: 0, col: 0, endLine: 0, endCol: 0, offset: 0, endOffset: 0 },
      });
      const fv = this.fresh("pfz");
      this.emit(`${fv} = call i64 @verin_freeze_shared(ptr null, i64 ${rawV})`);
      frozenRegs.push(fv);
      const gep = this.fresh("penvp");
      this.emit(`${gep} = getelementptr inbounds [${capNames.length} x i64], ptr ${envArr}, i32 0, i32 ${i}`);
      this.emit(`store i64 ${fv}, ptr ${gep}, align 8`);
    }
    return { capNames, envPtr: envArr, frozenRegs };
  }

  private emitParThunkFn(
    capNames: string[],
    bodyExpr: Expr,
    lambdaParam?: string,
  ): string {
    const thunkId = this.autoStructs.parThunks.nextId++;
    const thunkSym = `@verin_par_thunk_${thunkId}`;
    const tb = new LlvmFnBuilder(
      this.ir,
      this.strings,
      "i64",
      true,
      this.userFnAbis,
      this.autoStructs,
      undefined,
      this.scalarStructs,
    );
    // Unpack frozen captured locals from %env and bind them via bindLocals so they aren't cleared
    const thunkParams: Array<{ name: string; reg: string; abi?: "f64" | "i64" | "i1" | "val" }> = [];
    for (let i = 0; i < capNames.length; i++) {
      const name = capNames[i]!;
      if (name === lambdaParam) continue;
      const gep = tb.fresh("cgep");
      const val = tb.fresh("cval");
      tb.emit(`${gep} = getelementptr inbounds i64, ptr %env, i32 ${i}`);
      tb.emit(`${val} = load i64, ptr ${gep}, align 8`);
      thunkParams.push({ name, reg: val, abi: "val" });
    }
    if (lambdaParam) {
      const subjP = tb.fresh("psubjp");
      const subjV = tb.fresh("psubjv");
      tb.emit(`${subjP} = getelementptr inbounds %VerinRtHeader, ptr %m, i32 0, i32 9`);
      tb.emit(`${subjV} = load i64, ptr ${subjP}, align 8`);
      thunkParams.push({ name: lambdaParam, reg: subjV, abi: "val" });
    }
    tb.bindLocals(thunkParams, [{ kind: "expr", expr: bodyExpr, span: bodyExpr.span }]);
    const rv = tb.emitExpr(bodyExpr);
    if (!tb.isTerminated()) {
      tb.emitTerm(`ret i64 ${rv}`);
    }
    this.autoStructs.parThunks.fns.push(
      tb.finish(`define internal i64 ${thunkSym}(ptr noalias %m, ptr %env, i32 %idx)`),
    );
    return thunkSym;
  }

  private isParForAllocFree(stmts: Stmt[], iterVar: string): boolean {
    const pureMathFns = new Set(["abs", "min", "max", "floor", "ceil", "round", "sqrt", "sin", "cos", "tan", "exp", "log", "pow", "f32", "f64", "i32", "i64", "u32", "u8"]);
    const checkE = (e: Expr): boolean => {
      switch (e.kind) {
        case "int":
        case "float":
        case "bool":
        case "null":
          return true;
        case "ident":
          if (e.name !== iterVar && this.localStackArrays.has(e.name)) return false;
          if (this.hoistedStrParams.has(e.name)) return false;
          return true;
        case "unary":
          return checkE(e.expr);
        case "binary":
          if (e.op === "+" && (this.isKnownStrExpr(e.left) || this.isKnownStrExpr(e.right))) return false;
          return checkE(e.left) && checkE(e.right);
        case "ternary":
          return checkE(e.cond) && checkE(e.thenExpr) && checkE(e.elseExpr);
        case "index":
          return checkE(e.object) && e.index.kind !== "range" && checkE(e.index);
        case "prop":
          return checkE(e.object);
        case "call": {
          if (e.callee.kind === "ident" && pureMathFns.has(e.callee.name)) {
            return e.args.every(checkE);
          }
          if (e.callee.kind === "prop" && e.callee.object.kind === "ident" && e.callee.object.name === "math" && pureMathFns.has(e.callee.prop)) {
            return e.args.every(checkE);
          }
          return false;
        }
        default:
          return false;
      }
    };
    const checkS = (ss: Stmt[]): boolean => {
      for (const s of ss) {
        switch (s.kind) {
          case "assign":
            if (!checkE(s.value)) return false;
            break;
          case "var":
            if (!checkE(s.decl.init)) return false;
            break;
          case "index_assign":
            if (!checkE(s.target) || !checkE(s.index) || !checkE(s.value)) return false;
            break;
          case "prop_assign":
            if (!checkE((s as any).target) || !checkE((s as any).value)) return false;
            break;
          case "if":
            if (!checkE(s.cond) || !checkS(s.thenBranch) || !checkS(s.elseBranch)) return false;
            break;
          case "for":
            if (s.isParallel || s.iterable.kind !== "range") return false;
            if (!checkE(s.iterable.start) || !checkE(s.iterable.end) || !checkS(s.body)) return false;
            break;
          default:
            return false;
        }
      }
      return true;
    };
    return checkS(stmts);
  }

  private emitParForChunkThunk(stmt: Extract<Stmt, { kind: "for" }>): { thunkSym: string; envPtr: string } {
    this.autoStructs.parThunks.used = true;
    const capNames = Array.from(this.localSlots.keys()).filter(
      (n) => n !== stmt.iterVar && !this.localStackArrays.has(n),
    );
    let envPtr = "null";
    if (capNames.length > 0) {
      const envArr = this.allocaSlot(`[${capNames.length} x i64]`, "pfenv_");
      for (let i = 0; i < capNames.length; i++) {
        const name = capNames[i]!;
        const rawV = this.emitExpr({
          kind: "ident",
          name,
          span: stmt.span,
        });
        const gep = this.fresh("pfenvp");
        this.emit(`${gep} = getelementptr inbounds [${capNames.length} x i64], ptr ${envArr}, i32 0, i32 ${i}`);
        this.emit(`store i64 ${rawV}, ptr ${gep}, align 8`);
      }
      envPtr = envArr;
    }

    const thunkId = this.autoStructs.parThunks.nextId++;
    const thunkSym = `@verin_par_for_thunk_${thunkId}`;
    const tb = new LlvmFnBuilder(
      this.ir,
      this.strings,
      "void",
      true,
      this.userFnAbis,
      this.autoStructs,
      undefined,
      this.scalarStructs,
    );
    tb.suppressFuelDepth = 1;

    const thunkParams: Array<{ name: string; reg: string; abi?: "f64" | "i64" | "i1" | "val" }> = [];
    for (let i = 0; i < capNames.length; i++) {
      const name = capNames[i]!;
      const gep = tb.fresh("pfcgep");
      const val = tb.fresh("pfcval");
      tb.emit(`${gep} = getelementptr inbounds i64, ptr %env, i32 ${i}`);
      tb.emit(`${val} = load i64, ptr ${gep}, align 8`);
      const origLoc = this.localSlots.get(name);
      if (origLoc && origLoc.ty === "f64") {
        const d = tb.fresh("pfcd");
        tb.emit(`${d} = call double @verin_unbox_f64(i64 ${val})`);
        thunkParams.push({ name, reg: d, abi: "f64" });
      } else if (origLoc && origLoc.ty === "i64") {
        const d = tb.fresh("pfcd");
        const iv = tb.fresh("pfci");
        tb.emit(`${d} = call double @verin_unbox_f64(i64 ${val})`);
        tb.emit(`${iv} = fptosi double ${d} to i64`);
        thunkParams.push({ name, reg: iv, abi: "i64" });
      } else {
        thunkParams.push({ name, reg: val, abi: "val" });
      }
    }
    // Bind chunk bounds as local i64s and run a standard range loop inside the thunk
    const loName = "__pf_lo";
    const hiName = "__pf_hi";
    thunkParams.push({ name: loName, reg: "%chunk_lo", abi: "i64" });
    thunkParams.push({ name: hiName, reg: "%chunk_hi", abi: "i64" });
    const innerFor: Extract<Stmt, { kind: "for" }> = {
      ...stmt,
      isParallel: false,
      noFuelHoist: true,
      iterable: {
        kind: "range",
        start: { kind: "ident", name: loName, span: stmt.span },
        end: { kind: "ident", name: hiName, span: stmt.span },
        inclusive: false,
        span: stmt.span,
      },
    };
    tb.bindLocals(thunkParams, [innerFor]);
    // Propagate typed-array element type hints and SoA annotations after bindLocals for full LLVM vectorization
    for (const [k, v] of this.localNumArrayElem) tb.localNumArrayElem.set(k, v);
    for (const [k, v] of this.localSoaType) tb.localSoaType.set(k, v);
    tb.emitStmt(innerFor);
    if (!tb.isTerminated()) tb.emitTerm("ret void");
    this.autoStructs.parThunks.fns.push(
      tb.finish(`define internal void ${thunkSym}(ptr noalias %m, i64 %chunk_lo, i64 %chunk_hi, ptr %env)`),
    );
    return { thunkSym, envPtr };
  }

  private emitConcurrentExpr(expr: Extract<Expr, { kind: "concurrent_expr" }>): string {
    if (expr.underContexts && expr.underContexts.length > 0) {
      return this.emitExpr({
        kind: "with_ctx",
        contexts: expr.underContexts,
        body: [{ kind: "expr", expr: { ...expr, underContexts: undefined }, span: expr.span }],
        span: expr.span,
      });
    }
    this.autoStructs.parThunks.used = true;
    const count = expr.branches.length;
    if (count === 0) {
      const rec = this.fresh("paremp");
      this.emit(`${rec} = call i64 @verin_rec_new(ptr %m)`);
      return rec;
    }

    const { capNames, envPtr, frozenRegs } = this.emitParThunkCaptureEnv();
    const brArr = this.allocaSlot(`[${count} x %VerinParBranch]`, "pbrs_");
    for (let i = 0; i < count; i++) {
      const br = expr.branches[i]!;
      const thunkSym = this.emitParThunkFn(capNames, br.expr);
      const nameStr = this.strings.intern(br.name);
      const pName = this.fresh("pbn");
      const pLen = this.fresh("pbl");
      const pFn = this.fresh("pbf");
      const pEnv = this.fresh("pbe");
      this.emit(`${pName} = getelementptr inbounds [${count} x %VerinParBranch], ptr ${brArr}, i32 0, i32 ${i}, i32 0`);
      this.emit(`store ptr ${nameStr.sym}, ptr ${pName}, align 8`);
      this.emit(`${pLen} = getelementptr inbounds [${count} x %VerinParBranch], ptr ${brArr}, i32 0, i32 ${i}, i32 1`);
      this.emit(`store i32 ${nameStr.byteLen}, ptr ${pLen}, align 4`);
      this.emit(`${pFn} = getelementptr inbounds [${count} x %VerinParBranch], ptr ${brArr}, i32 0, i32 ${i}, i32 2`);
      this.emit(`store ptr ${thunkSym}, ptr ${pFn}, align 8`);
      this.emit(`${pEnv} = getelementptr inbounds [${count} x %VerinParBranch], ptr ${brArr}, i32 0, i32 ${i}, i32 3`);
      this.emit(`store ptr ${envPtr}, ptr ${pEnv}, align 8`);
    }

    const szp = this.fresh("pmszp");
    const sz = this.fresh("pmsz");
    this.emit(`${szp} = getelementptr %MachineState, ptr null, i32 1`);
    this.emit(`${sz} = ptrtoint ptr ${szp} to i64`);
    const nValFields = this.ir.fields.filter((f) => f.irType === "val").length;
    const offsPtr = nValFields > 0 ? "@verin_par_val_offs" : "null";
    const poolFn = expr.mode === "race" ? "@verin_pool_race" : "@verin_pool_parallel";
    const res = this.fresh("parres");
    this.emit(
      `${res} = call i64 ${poolFn}(ptr %m, i64 ${sz}, ptr ${offsPtr}, i32 ${nValFields}, ptr ${brArr}, i32 ${count}, i32 0)`,
    );
    for (const fv of frozenRegs) {
      this.emit(`call void @verin_val_release(i64 ${fv})`);
    }
    return res;
  }

  private emitCall(expr: Extract<Expr, { kind: "call" }>): string {
    // Direct built-in calls: int(), str(), len(), in_state(), fail(), ok()
    if (expr.callee.kind === "ident") {
      const name = expr.callee.name;
      if ((name === "fail" || name === "err") && !this.userFnNames.has(name)) {
        const msgV = expr.args.length >= 1
          ? this.emitExpr(expr.args[0]!)
          : (() => {
              const s = this.strings.intern("failed");
              const r = this.fresh("fdef");
              this.emit(`${r} = call i64 @verin_str_lit(ptr %m, ptr ${s.sym}, i32 ${s.byteLen})`);
              return r;
            })();
        const kOk = this.strings.intern("ok");
        const kErr = this.strings.intern("error");
        const r = this.fresh("failr");
        this.emit(`${r} = call i64 @verin_rec_make2(ptr %m, ptr ${kOk.sstrSym}, i64 ${VERIN_FALSE}, ptr ${kErr.sstrSym}, i64 ${msgV})`);
        return r;
      }
      if (name === "ok" && !this.userFnNames.has(name)) {
        const valV = expr.args.length >= 1 ? this.emitExpr(expr.args[0]!) : VERIN_NULL;
        const kOk = this.strings.intern("ok");
        const kVal = this.strings.intern("value");
        const r = this.fresh("okr");
        this.emit(`${r} = call i64 @verin_rec_make2(ptr %m, ptr ${kOk.sstrSym}, i64 ${VERIN_TRUE}, ptr ${kVal.sstrSym}, i64 ${valV})`);
        return r;
      }
      if (name === "int" && expr.args.length >= 1) {
        const a0 = expr.args[0];
        if (isOptBetEnabled("inline_to_int", true)) {
          if (this.isKnownI64Expr(a0)) {
            const iv = this.emitI64Expr(a0);
            const d = this.fresh("d");
            const b = this.fresh("b");
            this.emit(`${d} = sitofp i64 ${iv} to double`);
            this.emit(`${b} = call i64 @verin_box_f64(double ${d})`);
            return b;
          }
          if (this.isNumeric(a0)) {
            const inner = this.emitNumExpr(a0);
            const d = this.fresh("d");
            const b = this.fresh("b");
            this.emit(`${d} = call double @llvm.trunc.f64(double ${inner})`);
            this.emit(`${b} = call i64 @verin_box_f64(double ${d})`);
            return b;
          }
        }
        const v = this.emitExpr(a0);
        const d = this.fresh("d");
        const b = this.fresh("b");
        this.emit(`${d} = call double @verin_to_int(i64 ${v})`);
        this.emit(`${b} = call i64 @verin_box_f64(double ${d})`);
        return b;
      }
      if (name === "float" && expr.args.length >= 1) {
        if (isOptBetEnabled("inline_to_int", true) && this.isNumeric(expr.args[0])) {
          const d = this.emitNumExpr(expr.args[0]);
          const b = this.fresh("b");
          this.emit(`${b} = call i64 @verin_box_f64(double ${d})`);
          return b;
        }
        const v = this.emitExpr(expr.args[0]);
        const d = this.fresh("d");
        const b = this.fresh("b");
        this.emit(`${d} = call double @verin_unbox_f64(i64 ${v})`);
        this.emit(`${b} = call i64 @verin_box_f64(double ${d})`);
        return b;
      }
      if (name === "bool" && expr.args.length >= 1) {
        const v = this.emitExpr(expr.args[0]);
        const t = this.fresh("bt");
        const c = this.fresh("bc");
        this.emit(`${t} = call i32 @verin_is_truthy(i64 ${v})`);
        this.emit(`${c} = icmp ne i32 ${t}, 0`);
        return this.emitBoxBool(c);
      }
      if (name === "type_of" && expr.args.length >= 1 && !this.userFnNames.has("type_of")) {
        const v = this.emitExpr(expr.args[0]);
        const r = this.fresh("ty");
        this.emit(`${r} = call i64 @verin_type_of(i64 ${v})`);
        return r;
      }
      if (name === "str" && expr.args.length >= 1) {
        const v = this.emitExpr(expr.args[0]);
        const r = this.fresh("s");
        this.emit(`${r} = call i64 @verin_to_str(ptr %m, i64 ${v})`);
        return r;
      }
      if (name === "len" && expr.args.length >= 1) {
        const n = this.emitStrValLenI32(expr.args[0]);
        const d = this.fresh("d");
        const b = this.fresh("b");
        this.emit(`${d} = sitofp i32 ${n} to double`);
        this.emit(`${b} = call i64 @verin_box_f64(double ${d})`);
        return b;
      }
      if (name === "keys" && expr.args.length === 1) {
        const obj = this.emitExpr(expr.args[0]);
        const r = this.fresh("ks");
        this.emit(`${r} = call i64 @verin_rec_keys(ptr %m, i64 ${obj})`);
        return r;
      }
      if (name === "values" && expr.args.length === 1) {
        const obj = this.emitExpr(expr.args[0]);
        const r = this.fresh("vs");
        this.emit(`${r} = call i64 @verin_rec_values(ptr %m, i64 ${obj})`);
        return r;
      }
      if (name === "entries" && expr.args.length === 1) {
        const obj = this.emitExpr(expr.args[0]);
        const r = this.fresh("es");
        this.emit(`${r} = call i64 @verin_rec_entries(ptr %m, i64 ${obj})`);
        return r;
      }
      if ((name === "inState" || name === "in_state") && expr.args.length === 1) {
        let stName: string | undefined;
        if (expr.args[0].kind === "ident") stName = expr.args[0].name;
        else if (expr.args[0].kind === "string" && expr.args[0].parts.length === 1 && expr.args[0].parts[0].kind === "text") {
          stName = expr.args[0].parts[0].value;
        }
        if (stName !== undefined) {
          const stId = this.ir.checked.stateIds.get(stName) ?? -1;
          const sp = this.fresh("stp");
          const cur = this.fresh("cur");
          const eq = this.fresh("eq");
          this.emit(`${sp} = getelementptr inbounds %VerinRtHeader, ptr %m, i32 0, i32 0`);
          this.emit(`${cur} = load i32, ptr ${sp}, align 4`);
          this.emit(`${eq} = icmp eq i32 ${cur}, ${stId}`);
          return this.emitBoxBool(eq);
        }
      }
      // User-defined `fn` direct typed fastcc call!
      if (this.userFnNames.has(name)) {
        if (this.ir.mode === "raw" && name.startsWith("__inv_check_") && expr.args.length === 1) {
          return this.emitExpr(expr.args[0]!);
        }
        const { reg, retAbi } = this.emitUserFnCallRaw(name, expr);
        if (retAbi === "f64") {
          const b = this.fresh("fnb");
          this.emit(`${b} = call i64 @verin_box_f64(double ${reg})`);
          return b;
        }
        if (retAbi === "i64") {
          const d = this.fresh("fnid");
          const b = this.fresh("fnb");
          this.emit(`${d} = sitofp i64 ${reg} to double`);
          this.emit(`${b} = call i64 @verin_box_f64(double ${d})`);
          return b;
        }
        if (retAbi === "i1") {
          return this.emitBoxBool(reg);
        }
        if (retAbi.startsWith("struct:")) {
          const sLayout = this.scalarStructs.get(retAbi.slice(7))!;
          const b = this.fresh("fnst");
          this.emit(`${b} = call i64 ${sLayout.boxFn}(ptr %m, ${sLayout.llTypeName} ${reg})`);
          return b;
        }
        return reg;
      }
      // Typed `host fn` platform callback with runtime null-safety + `ensures` checks
      const hostFns = this.ir.checked.program.hostFns ?? [];
      const hfIdx = hostFns.findIndex((h) => h.name === name);
      if (hfIdx >= 0) {
        const hf = hostFns[hfIdx]!;
        const enumNamesSet = new Set([
          ...(this.ir.checked.program.enums ?? []).filter((e) => !e.isPayloadEnum).map((e) => e.name),
          ...(this.ir.checked.program.bitsets ?? []).map((b) => b.name),
        ]);
        const hfAbi = (t?: string): "f64" | "i1" | "val" => {
          if (!t) return "val";
          const c = t.trim();
          if (LLVM_SCALAR_NUM_TYPES.has(c) || enumNamesSet.has(c)) return "f64";
          if (c === "bool") return "i1";
          return "val";
        };
        const hfFnsIdx = this.ir.fields.length + 1;
        const hfUdIdx = this.ir.fields.length + 2;

        const fnsSlotP = this.fresh("hft_p");
        const fnsPtr = this.fresh("hft");
        const fnsNull = this.fresh("hft_n");
        const trapNullLbl = this.freshLabel("hf_null_trap");
        const loadFpLbl = this.freshLabel("hf_load_fp");
        const callLbl = this.freshLabel("hf_call");

        this.emit(`${fnsSlotP} = getelementptr inbounds %MachineState, ptr %m, i32 0, i32 ${hfFnsIdx}`);
        this.emit(`${fnsPtr} = load ptr, ptr ${fnsSlotP}, align 8`);
        this.emit(`${fnsNull} = icmp eq ptr ${fnsPtr}, null`);
        this.emitTerm(`br i1 ${fnsNull}, label %${trapNullLbl}, label %${loadFpLbl}`);

        this.label(loadFpLbl);
        const fpSlotP = this.fresh("hfp_p");
        const fpPtr = this.fresh("hfp");
        const fpNull = this.fresh("hfp_n");
        this.emit(`${fpSlotP} = getelementptr inbounds ptr, ptr ${fnsPtr}, i32 ${hfIdx}`);
        this.emit(`${fpPtr} = load ptr, ptr ${fpSlotP}, align 8`);
        this.emit(`${fpNull} = icmp eq ptr ${fpPtr}, null`);
        this.emitTerm(`br i1 ${fpNull}, label %${trapNullLbl}, label %${callLbl}`);

        this.label(trapNullLbl);
        this.emit(`call void @verin_trap_invariant(ptr %m, i32 ${9000 + hfIdx}) cold`);
        this.emitTerm(`unreachable`);

        this.label(callLbl);
        const udSlotP = this.fresh("hfud_p");
        const udPtr = this.fresh("hfud");
        this.emit(`${udSlotP} = getelementptr inbounds %MachineState, ptr %m, i32 0, i32 ${hfUdIdx}`);
        this.emit(`${udPtr} = load ptr, ptr ${udSlotP}, align 8`);

        const callArgs: string[] = [`ptr ${udPtr}`];
        const paramVals: Array<{ name: string; abi: "f64" | "i1" | "val"; reg: string }> = [];
        for (let pi = 0; pi < hf.params.length; pi++) {
          const p = hf.params[pi]!;
          const pAbi = hfAbi(p.typeName);
          const named = expr.namedArgs.find((na) => na.name === p.name);
          const argExpr = named ? named.value : pi < expr.args.length ? expr.args[pi] : p.defaultExpr;
          if (pAbi === "f64") {
            const d = argExpr ? this.emitNumExpr(argExpr) : "0.0";
            callArgs.push(`double ${d}`);
            paramVals.push({ name: p.name, abi: "f64", reg: d });
          } else if (pAbi === "i1") {
            const b = argExpr ? this.emitBoolExpr(argExpr) : "false";
            callArgs.push(`i1 zeroext ${b}`);
            paramVals.push({ name: p.name, abi: "i1", reg: b });
          } else {
            const v = argExpr ? this.emitExpr(argExpr) : VERIN_NULL;
            callArgs.push(`i64 ${v}`);
            paramVals.push({ name: p.name, abi: "val", reg: v });
          }
        }

        const rAbi = hfAbi(hf.returnType);
        const rawRes = this.fresh("hfr");
        let boxedRes: string;
        if (rAbi === "f64") {
          this.emit(`${rawRes} = call double ${fpPtr}(${callArgs.join(", ")})`);
          const b = this.fresh("hfb");
          this.emit(`${b} = call i64 @verin_box_f64(double ${rawRes})`);
          boxedRes = b;
        } else if (rAbi === "i1") {
          this.emit(`${rawRes} = call zeroext i1 ${fpPtr}(${callArgs.join(", ")})`);
          boxedRes = this.emitBoxBool(rawRes);
        } else {
          this.emit(`${rawRes} = call i64 ${fpPtr}(${callArgs.join(", ")})`);
          boxedRes = rawRes;
        }

        // Enforce runtime `ensures` postconditions at the FFI return boundary (elided only in raw mode)
        if (hf.ensures.length > 0 && this.ir.mode !== "raw") {
          const savedSlots = new Map<string, { ptr: string; ty: "f64" | "u32" | "i64" | "i1" | "val" | "sval"; structName?: string } | undefined>();
          const bindTemp = (bName: string, abi: "f64" | "i1" | "val", reg: string) => {
            savedSlots.set(bName, this.localSlots.get(bName));
            if (abi === "f64") {
              const s = this.allocaSlot("double", `hfe_${sanitizeSym(bName)}_`);
              this.emit(`store double ${reg}, ptr ${s}, align 8`);
              this.localSlots.set(bName, { ptr: s, ty: "f64" });
            } else if (abi === "i1") {
              const s = this.allocaSlot("i1", `hfe_${sanitizeSym(bName)}_`);
              this.emit(`store i1 ${reg}, ptr ${s}, align 1`);
              this.localSlots.set(bName, { ptr: s, ty: "i1" });
            } else {
              const s = this.allocaSlot("i64", `hfe_${sanitizeSym(bName)}_`);
              this.emit(`store i64 ${reg}, ptr ${s}, align 8`);
              this.localSlots.set(bName, { ptr: s, ty: "val" });
            }
          };
          bindTemp("result", rAbi, rawRes);
          for (const pv of paramVals) bindTemp(pv.name, pv.abi, pv.reg);

          try {
            for (let ei = 0; ei < hf.ensures.length; ei++) {
              const ok = this.emitBoolExpr(hf.ensures[ei]!);
              const exp = this.fresh("hfe_exp");
              const failLbl = this.freshLabel("hf_ens_fail");
              const okLbl = this.freshLabel("hf_ens_ok");
              this.emit(`${exp} = call i1 @llvm.expect.i1(i1 ${ok}, i1 true)`);
              this.emitTerm(`br i1 ${exp}, label %${okLbl}, label %${failLbl}`);
              this.label(failLbl);
              this.emit(`call void @verin_trap_invariant(ptr %m, i32 ${9100 + hfIdx * 16 + ei}) cold`);
              this.emitTerm(`unreachable`);
              this.label(okLbl);
            }
          } finally {
            for (const [k, v] of savedSlots) {
              if (v !== undefined) this.localSlots.set(k, v);
              else this.localSlots.delete(k);
            }
          }
        }
        return boxedRes;
      }
      // Parameterized view call
      const vId = this.viewIdByName.get(name);
      if (vId !== undefined) {
        const n = expr.args.length;
        if (n === 0) {
          const r = this.fresh("vr");
          this.emit(`${r} = call i64 @verin_machine_eval_view(ptr %m, i32 ${vId}, ptr null, i32 0)`);
          return r;
        }
        const arr = this.fresh("vargs");
        this.allocas.push(`  ${arr} = alloca [${n} x i64], align 8`);
        for (let i = 0; i < n; i++) {
          const v = this.emitExpr(expr.args[i]);
          const ep = this.fresh("va");
          this.emit(`${ep} = getelementptr inbounds [${n} x i64], ptr ${arr}, i32 0, i32 ${i}`);
          this.emit(`store i64 ${v}, ptr ${ep}, align 8`);
        }
        const r = this.fresh("vr");
        this.emit(`${r} = call i64 @verin_machine_eval_view(ptr %m, i32 ${vId}, ptr ${arr}, i32 ${n})`);
        return r;
      }
    }

    // Module-qualified `mod.fn(...)` or synthesized `FrameName.encode/tryDecode/decode(...)`!
    if (expr.callee.kind === "prop" && expr.callee.object.kind === "ident") {
      const qual = `${expr.callee.object.name}__${expr.callee.prop}`;
      if (this.userFnNames.has(qual)) {
        const { reg, retAbi } = this.emitUserFnCallRaw(qual, expr);
        if (retAbi === "f64") {
          const b = this.fresh("fnb");
          this.emit(`${b} = call i64 @verin_box_f64(double ${reg})`);
          return b;
        }
        if (retAbi === "i64") {
          const d = this.fresh("fnid");
          const b = this.fresh("fnb");
          this.emit(`${d} = sitofp i64 ${reg} to double`);
          this.emit(`${b} = call i64 @verin_box_f64(double ${d})`);
          return b;
        }
        if (retAbi === "i1") {
          return this.emitBoxBool(reg);
        }
        if (retAbi.startsWith("struct:")) {
          const sLayout = this.scalarStructs.get(retAbi.slice(7))!;
          const b = this.fresh("fnst");
          this.emit(`${b} = call i64 ${sLayout.boxFn}(ptr %m, ${sLayout.llTypeName} ${reg})`);
          return b;
        }
        return reg;
      }
    }

    // `json.encode(...)` / `json.decode(...)` direct runtime calls
    if (expr.callee.kind === "prop" && expr.callee.object.kind === "ident" && expr.callee.object.name === "json") {
      if (expr.callee.prop === "encode" && expr.args.length >= 1) {
        const v = this.emitExpr(expr.args[0]);
        const r = this.fresh("je");
        this.emit(`${r} = call i64 @verin_json_encode(ptr %m, i64 ${v})`);
        return r;
      }
      if (expr.callee.prop === "decode" && expr.args.length >= 1) {
        const v = this.emitExpr(expr.args[0]);
        const r = this.fresh("jd");
        this.emit(`${r} = call i64 @verin_json_decode(ptr %m, i64 ${v})`);
        return r;
      }
    }

    // v0.5 `bytes.builder(cap: n)` and `bytes(arg)` BEFORE CAP_NAMESPACES
    if (
      expr.callee.kind === "prop" &&
      expr.callee.object.kind === "ident" &&
      expr.callee.object.name === "bytes" &&
      expr.callee.prop === "builder"
    ) {
      const capArg = expr.namedArgs.find((na) => na.name === "cap")?.value ?? expr.args[0];
      const cap = capArg ? this.emitI32Expr(capArg) : "16";
      const r = this.fresh("bb");
      this.emit(`${r} = call i64 @verin_tbuf_new(ptr %m, i32 0, i32 0, i32 ${cap}, i32 0, i64 ${VERIN_NULL})`);
      return r;
    }
    if (
      (expr.callee.kind === "ident" && expr.callee.name === "bytes") ||
      (expr.callee.kind === "prop" &&
        expr.callee.object.kind === "ident" &&
        expr.callee.object.name === "bytes" &&
        expr.callee.prop === "from")
    ) {
      const capArg = expr.namedArgs.find((na) => na.name === "cap")?.value;
      if (capArg) {
        const cap = this.emitI32Expr(capArg);
        const r = this.fresh("by");
        this.emit(`${r} = call i64 @verin_tbuf_new(ptr %m, i32 0, i32 0, i32 ${cap}, i32 0, i64 ${VERIN_NULL})`);
        return r;
      }
      if (expr.args.length >= 1) {
        const a0 = this.emitExpr(expr.args[0]);
        const r = this.fresh("by");
        this.emit(`${r} = call i64 @verin_tbuf_from_str(ptr %m, i64 ${a0})`);
        return r;
      }
      const r = this.fresh("by");
      this.emit(`${r} = call i64 @verin_tbuf_new(ptr %m, i32 0, i32 0, i32 16, i32 0, i64 ${VERIN_NULL})`);
      return r;
    }
    // v0.5 `Cursor(input)` forward scanner constructor
    if (expr.callee.kind === "ident" && expr.callee.name === "Cursor" && expr.args.length >= 1) {
      const inp = this.emitExpr(expr.args[0]);
      const r = this.fresh("cur");
      this.emit(`${r} = call i64 @verin_cursor_new(ptr %m, i64 ${inp})`);
      return r;
    }
    // v0.6 `bitset(nbits)` packed durable u64[] BitSet constructor
    if (expr.callee.kind === "ident" && expr.callee.name === "bitset") {
      const n = expr.args.length >= 1 ? this.emitI32Expr(expr.args[0]) : "64";
      const r = this.fresh("bs");
      this.emit(`${r} = call i64 @verin_bitset_new(ptr %m, i32 ${n})`);
      return r;
    }

    // Native capability & pure namespace calls (`pty.*`, `clock.*`, `rand.*`, `crypto.*`, `bytes.*`, `map.*`, `glob.*`, `path.*`, `ip.*`, etc.)
    const extractChain = (e: Expr): string[] | null => {
      if (e.kind === "ident") return [e.name];
      if (e.kind === "prop") {
        const b = extractChain(e.object);
        return b ? [...b, e.prop] : null;
      }
      return null;
    };
    const capChain = extractChain(expr.callee);
    if (
      capChain &&
      capChain.length >= 2 &&
      CAP_NAMESPACES.has(capChain[0]) &&
      capChain[0] !== "math" &&
      !this.isShadowedLocalOrDurable(capChain[0])
    ) {
      const ns = capChain[0];
      const fn = capChain.slice(1).join(".");
      const argsL = this.fresh("cargs");
      this.emit(`${argsL} = call i64 @verin_list_new(ptr %m)`);
      if (ns === "map" && (fn === "new" || fn === "lru") && expr.args.length === 0) {
        const capArg = expr.namedArgs.find((na) => na.name === "cap")?.value;
        if (capArg) {
          const av = this.emitExpr(capArg);
          this.emit(`call i64 @verin_list_push(ptr %m, i64 ${argsL}, i64 ${av})`);
        }
      }
      for (const a of expr.args) {
        const av = this.emitExpr(a);
        this.emit(`call i64 @verin_list_push(ptr %m, i64 ${argsL}, i64 ${av})`);
      }
      const nsStr = this.strings.intern(ns);
      const fnStr = this.strings.intern(fn);
      const r = this.fresh("cap");
      this.emit(
        `${r} = call i64 @verin_cap_call(ptr %m, ptr ${nsStr.sym}, i32 ${nsStr.byteLen}, ptr ${fnStr.sym}, i32 ${fnStr.byteLen}, i64 ${argsL})`,
      );
      return r;
    }

    // `math.*` direct LLVM hardware intrinsics (zero VerinList alloc!)
    if (expr.callee.kind === "prop" && expr.callee.object.kind === "ident" && expr.callee.object.name === "math") {
      const fn = expr.callee.prop;
      if (
        (fn === "abs" || fn === "floor" || fn === "ceil" || fn === "round") &&
        expr.args.length === 1
      ) {
        const d = this.emitNumExpr(expr);
        const b = this.fresh("mb");
        this.emit(`${b} = call i64 @verin_box_f64(double ${d})`);
        return b;
      }
      if (((fn === "min" || fn === "max") && expr.args.length >= 2) || ((fn === "pow" || fn === "bxor" || fn === "band" || fn === "bor" || fn === "bshl" || fn === "bshr" || fn === "imul" || fn === "uadd" || fn === "rotl") && expr.args.length === 2)) {
        const d = this.emitNumExpr(expr);
        const b = this.fresh("mb");
        this.emit(`${b} = call i64 @verin_box_f64(double ${d})`);
        return b;
      }
      const argsL = this.fresh("margs");
      this.emit(`${argsL} = call i64 @verin_list_new(ptr %m)`);
      for (const a of expr.args) {
        const av = this.emitExpr(a);
        this.emit(`call i64 @verin_list_push(ptr %m, i64 ${argsL}, i64 ${av})`);
      }
      const { sym, byteLen } = this.strings.intern(expr.callee.prop);
      const r = this.fresh("mr");
      this.emit(`${r} = call i64 @verin_math_call(ptr %m, ptr ${sym}, i32 ${byteLen}, i64 ${argsL})`);
      return r;
    }

    // Hardware LLVM f64 bitcast intrinsics
    if (
      expr.callee.kind === "prop" &&
      expr.callee.object.kind === "ident" &&
      expr.callee.object.name === "f64" &&
      ((["toBits", "fromBits", "bitsLo", "bitsHi", "truncSat", "truncSat32"].includes(expr.callee.prop) && expr.args.length === 1) ||
        (expr.callee.prop === "fromHalves" && expr.args.length === 2))
    ) {
      const d = this.emitNumExpr(expr);
      const b = this.fresh("fbb");
      this.emit(`${b} = call i64 @verin_box_f64(double ${d})`);
      return b;
    }

    // v0.5 Bitwise / Wrapping / Clamping method calls (zero VerinList alloc!)
    {
      const bw = this.tryEmitBitwiseCallNum(expr);
      if (bw !== null) {
        const b = this.fresh("bwb");
        this.emit(`${b} = call i64 @verin_box_f64(double ${bw})`);
        return b;
      }
    }

    // v0.5 Scalar casts `u8(x)`..`u64(x)`, `f32(x)`, `f64(x)`
    if (
      expr.callee.kind === "ident" &&
      expr.args.length >= 1 &&
      ["i8", "u8", "i16", "u16", "i32", "u32", "i64", "u64", "f32", "f64"].includes(expr.callee.name)
    ) {
      const d = this.emitNumExpr(expr);
      const b = this.fresh("scb");
      this.emit(`${b} = call i64 @verin_box_f64(double ${d})`);
      return b;
    }

    // v0.5 `str.builder()` constructor
    if (
      expr.callee.kind === "prop" &&
      expr.callee.object.kind === "ident" &&
      expr.callee.object.name === "str" &&
      expr.callee.prop === "builder"
    ) {
      const r = this.fresh("sb");
      this.emit(`${r} = call i64 @verin_str_builder_new(ptr %m)`);
      return r;
    }

    // v0.6 Three-dot method namespaces (`b.base64.url.encode()`, `c.take.until.any(set)`, `c.skip.while.in(set)`, `c.read.u64.dec()`, `c.read.u64.hex()`)
    const s2DotMethodNs = new Set([
      "uri", "parse", "is", "eq", "trim", "strip", "find", "push", "write", "as", "peek", "next", "skip", "take",
      "hex", "base64", "utf8", "heap", "first", "read", "has", "starts", "ends",
    ]);
    if (
      expr.callee.kind === "prop" &&
      expr.callee.object.kind === "prop" &&
      expr.callee.object.object.kind === "prop" &&
      s2DotMethodNs.has(expr.callee.object.object.prop)
    ) {
      const mFull = `${expr.callee.object.object.prop}.${expr.callee.object.prop}.${expr.callee.prop}`;
      const recv = this.emitExpr(expr.callee.object.object.object);
      const argsL = this.fresh("m3args");
      this.emit(`${argsL} = call i64 @verin_list_new(ptr %m)`);
      for (const a of expr.args) {
        const av = this.emitExpr(a);
        this.emit(`call i64 @verin_list_push(ptr %m, i64 ${argsL}, i64 ${av})`);
      }
      const { sym, byteLen } = this.strings.intern(mFull);
      const r = this.fresh("m3c");
      this.emit(`${r} = call i64 @verin_method_call(ptr %m, ptr ${sym}, i32 ${byteLen}, i64 ${recv}, i64 ${argsL})`);
      return r;
    }

    // v0.5/v0.6 Two-dot method namespaces (`s.uri.*`, `s.parse.*`, `s.is.*`, `u8.is.*`, `b.hex.*`, `b.base64.*`, `b.utf8.*`, `a.heap.*`, `bs.first.*`, `c.read.*`, `c.take.*`, `c.skip.*`, `b.push.*`, `b.find.*`)
    if (
      expr.callee.kind === "prop" &&
      expr.callee.object.kind === "prop" &&
      s2DotMethodNs.has(expr.callee.object.prop)
    ) {
      const ns = expr.callee.object.prop;
      const m = expr.callee.prop;
      // Durable CoW guard for mutating 2-dot methods (`arr.heap.push`, `arr.heap.pop`, `b.push.*`)
      if (
        this.ir.hasTransact &&
        (ns === "heap" || ns === "push" || ns === "write") &&
        expr.callee.object.object.kind === "ident" &&
        !this.localSlots.has(expr.callee.object.object.name)
      ) {
        const dSlot = this.lookupDurable(expr.callee.object.object.name);
        if (dSlot && !dSlot.unboxedF64) {
          const ptr = this.emitFieldPtr(dSlot.structFieldIdx);
          this.emit(`call void @verin_tbuf_cow_durable(ptr %m, ptr ${ptr})`);
        }
      }
      const recv = this.emitExpr(expr.callee.object.object);
      if (ns === "peek" && m === "byte") {
        const v = this.emitInlineCursorByteI32(recv, false);
        const d = this.fresh("cpbd"); const b = this.fresh("cpbb");
        this.emit(`${d} = sitofp i32 ${v} to double`);
        this.emit(`${b} = call i64 @verin_box_f64(double ${d})`);
        return b;
      }
      if (ns === "next" && m === "byte") {
        const v = this.emitInlineCursorByteI32(recv, true);
        const d = this.fresh("cnbd"); const b = this.fresh("cnbb");
        this.emit(`${d} = sitofp i32 ${v} to double`);
        this.emit(`${b} = call i64 @verin_box_f64(double ${d})`);
        return b;
      }
      if (ns === "skip" && m === "ws") {
        const v = this.fresh("csw"); const d = this.fresh("cswd"); const b = this.fresh("cswb");
        this.emit(`${v} = call i32 @verin_cursor_skip_ws(i64 ${recv})`);
        this.emit(`${d} = sitofp i32 ${v} to double`);
        this.emit(`${b} = call i64 @verin_box_f64(double ${d})`);
        return b;
      }
      if (ns === "skip" && m === "until" && expr.args.length === 1) {
        const ch = this.emitI32Expr(expr.args[0]);
        const v = this.fresh("csu"); const d = this.fresh("csud"); const b = this.fresh("csub");
        this.emit(`${v} = call i32 @verin_cursor_skip_until(i64 ${recv}, i32 ${ch})`);
        this.emit(`${d} = sitofp i32 ${v} to double`);
        this.emit(`${b} = call i64 @verin_box_f64(double ${d})`);
        return b;
      }
      if (ns === "take" && m === "until" && expr.args.length === 1) {
        const ch = this.emitI32Expr(expr.args[0]);
        const r = this.fresh("ctu");
        this.emit(`${r} = call i64 @verin_cursor_take_until(ptr %m, i64 ${recv}, i32 ${ch})`);
        return r;
      }
      if (ns === "first" && (m === "one" || m === "zero") && expr.args.length === 0) {
        const v = this.fresh("bsf"); const d = this.fresh("bsfd"); const b = this.fresh("bsfb");
        this.emit(`${v} = call i32 @${m === "one" ? "verin_bitset_first_one" : "verin_bitset_first_zero"}(i64 ${recv})`);
        this.emit(`${d} = sitofp i32 ${v} to double`);
        this.emit(`${b} = call i64 @verin_box_f64(double ${d})`);
        return b;
      }
      if (ns === "has" && m === "bit" && expr.args.length === 1) {
        const a = this.emitI32Expr(expr.callee.object.object);
        const mask = this.emitI32Expr(expr.args[0]);
        const masked = this.fresh("hb_a");
        const nz = this.fresh("hb_nz");
        this.emit(`${masked} = and i32 ${a}, ${mask}`);
        this.emit(`${nz} = icmp ne i32 ${masked}, 0`);
        return this.emitBoxBool(nz);
      }
      if (ns === "is" && m === "empty") {
        const l = this.emitInlineValLenI32(recv);
        const b = this.fresh("eb");
        this.emit(`${b} = icmp eq i32 ${l}, 0`);
        return this.emitBoxBool(b);
      }
      if (ns === "parse" && m === "f64") {
        const r = this.fresh("pf"); this.emit(`${r} = call i64 @verin_str_parse_f64(ptr %m, i64 ${recv})`); return r;
      }
      if (ns === "push" && m === "byte" && expr.args.length === 1) {
        const ch = this.emitI32Expr(expr.args[0]);
        if (isOptBetEnabled("inline_tbuf_push", true)) {
          const tag = this.fresh("pb_tag");
          const isTb = this.fresh("pb_is");
          const expTb = this.fresh("pb_et");
          const chkLbl = this.freshLabel("pb_chk");
          const fastLbl = this.freshLabel("pb_fast");
          const slowLbl = this.freshLabel("pb_slow");
          const doneLbl = this.freshLabel("pb_done");
          this.emit(`${tag} = and i64 ${recv}, ${VERIN_TAG_MASK_S}`);
          this.emit(`${isTb} = icmp eq i64 ${tag}, ${VERIN_TAG_TBUF_S}`);
          this.emit(`${expTb} = call i1 @llvm.expect.i1(i1 ${isTb}, i1 true)`);
          this.emitTerm(`br i1 ${expTb}, label %${chkLbl}, label %${slowLbl}`);
          this.label(chkLbl);
          const raw = this.fresh("pb_raw");
          const tp = this.fresh("pb_p");
          const lp = this.fresh("pb_lp");
          const cp = this.fresh("pb_cp");
          const fp = this.fresh("pb_fp");
          const len = this.fresh("pb_len");
          const cap = this.fresh("pb_cap");
          const fl = this.fresh("pb_fl");
          const hasCap = this.fresh("pb_hc");
          const flSl = this.fresh("pb_sl");
          const notSl = this.fresh("pb_ns");
          const ok = this.fresh("pb_ok");
          const expOk = this.fresh("pb_eok");
          this.emit(`${raw} = and i64 ${recv}, 281474976710655`);
          this.emit(`${tp} = inttoptr i64 ${raw} to ptr`);
          this.emit(`${lp} = getelementptr inbounds %VerinTypedBuf, ptr ${tp}, i32 0, i32 1`);
          this.emit(`${cp} = getelementptr inbounds %VerinTypedBuf, ptr ${tp}, i32 0, i32 2`);
          this.emit(`${fp} = getelementptr inbounds %VerinTypedBuf, ptr ${tp}, i32 0, i32 3`);
          this.emit(`${len} = load i32, ptr ${lp}, align 4`);
          this.emit(`${cap} = load i32, ptr ${cp}, align 4`);
          this.emit(`${fl} = load i32, ptr ${fp}, align 4`);
          this.emit(`${hasCap} = icmp ult i32 ${len}, ${cap}`);
          this.emit(`${flSl} = and i32 ${fl}, 64`);
          this.emit(`${notSl} = icmp eq i32 ${flSl}, 0`);
          this.emit(`${ok} = and i1 ${hasCap}, ${notSl}`);
          this.emit(`${expOk} = call i1 @llvm.expect.i1(i1 ${ok}, i1 true)`);
          this.emitTerm(`br i1 ${expOk}, label %${fastLbl}, label %${slowLbl}`);
          this.label(fastLbl);
          const dpP = this.fresh("pb_dpp");
          const dp = this.fresh("pb_dp");
          const ep = this.fresh("pb_ep");
          const b8 = this.fresh("pb_b8");
          const nlen = this.fresh("pb_nl");
          this.emit(`${dpP} = getelementptr inbounds %VerinTypedBuf, ptr ${tp}, i32 0, i32 7`);
          this.emit(`${dp} = load ptr, ptr ${dpP}, align 8`);
          this.emit(`${ep} = getelementptr inbounds i8, ptr ${dp}, i32 ${len}`);
          this.emit(`${b8} = trunc i32 ${ch} to i8`);
          this.emit(`store i8 ${b8}, ptr ${ep}, align 1`);
          this.emit(`${nlen} = add nuw i32 ${len}, 1`);
          this.emit(`store i32 ${nlen}, ptr ${lp}, align 4`);
          this.emitTerm(`br label %${doneLbl}`);
          this.label(slowLbl);
          this.emit(`call i64 @verin_tbuf_push_byte(ptr %m, i64 ${recv}, i32 ${ch}) cold`);
          this.emitTerm(`br label %${doneLbl}`);
          this.label(doneLbl);
          return recv;
        }
        const r = this.fresh("pb"); this.emit(`${r} = call i64 @verin_tbuf_push_byte(ptr %m, i64 ${recv}, i32 ${ch})`); return r;
      }
      const endianMap: Record<string, number> = {
        u16be: 0, u16le: 1, u32be: 2, u32le: 3, u64be: 4, u64le: 5, u24be: 6, u24le: 7,
        i16be: 8, i16le: 9, i32be: 10, i32le: 11,
      };
      if (ns === "push" && expr.args.length === 1 && m in endianMap) {
        const d = this.emitNumExpr(expr.args[0]);
        const r = this.fresh("pbe");
        this.emit(`${r} = call i64 @verin_tbuf_push_endian(ptr %m, i64 ${recv}, i32 ${endianMap[m]}, double ${d})`);
        return r;
      }
      if (ns === "as" && expr.args.length === 1 && m in endianMap) {
        const off = this.emitI32Expr(expr.args[0]);
        const d = this.fresh("as_end");
        const b = this.fresh("as_endb");
        this.emit(`${d} = call double @verin_bytes_read_endian(i64 ${recv}, i32 ${endianMap[m]}, i32 ${off})`);
        this.emit(`${b} = call i64 @verin_box_f64(double ${d})`);
        return b;
      }
      if (ns === "write" && expr.args.length === 2 && m in endianMap) {
        const off = this.emitI32Expr(expr.args[0]);
        const d = this.emitNumExpr(expr.args[1]);
        const r = this.fresh("wbe");
        this.emit(`${r} = call i64 @verin_tbuf_write_endian(ptr %m, i64 ${recv}, i32 ${endianMap[m]}, i32 ${off}, double ${d})`);
        return r;
      }
      if (ns === "utf8" && (m === "at" || m === "len") && expr.args.length === 1) {
        const off = this.emitI32Expr(expr.args[0]);
        const v = this.fresh("u8i");
        const d = this.fresh("u8d");
        const b = this.fresh("u8b");
        this.emit(`${v} = call i32 @${m === "at" ? "verin_bytes_utf8_at" : "verin_bytes_utf8_len"}(i64 ${recv}, i32 ${off})`);
        this.emit(`${d} = sitofp i32 ${v} to double`);
        this.emit(`${b} = call i64 @verin_box_f64(double ${d})`);
        return b;
      }
      if (ns === "push" && m === "int" && expr.args.length === 1) {
        const d = this.emitNumExpr(expr.args[0]);
        const r = this.fresh("pbi"); this.emit(`${r} = call i64 @verin_str_builder_push_int(ptr %m, i64 ${recv}, double ${d})`); return r;
      }
      // Generic 2-dot method dispatch (`b.hex.encode`, `b.base64.encode`, `b.utf8.valid`, `b.find.bytes`, `b.find.any`, `a.heap.push`, `a.heap.pop`, `bs.first.one`, `bs.first.zero`, `c.take.digits`, `c.take.ident`, `c.read.uleb128`, `c.read.varint`, `c.read.zigzag`, `c.read.bits`, `b.push.uleb128`, `b.push.varint`, `b.push.zigzag`, `u8.is.*`)
      const argsL = this.fresh("m2args");
      this.emit(`${argsL} = call i64 @verin_list_new(ptr %m)`);
      for (const a of expr.args) {
        const av = this.emitExpr(a);
        this.emit(`call i64 @verin_list_push(ptr %m, i64 ${argsL}, i64 ${av})`);
      }
      const { sym, byteLen } = this.strings.intern(`${ns}.${m}`);
      const r = this.fresh("m2c");
      this.emit(`${r} = call i64 @verin_method_call(ptr %m, ptr ${sym}, i32 ${byteLen}, i64 ${recv}, i64 ${argsL})`);
      return r;
    }

    // Specialized direct string/collection method calls (inlined under Full LTO!)
    if (this.isNonCapMethodCall(expr)) {
      const m = expr.callee.prop;
      // Durable CoW guard before mutating a durable Map / BitSet / TypedBuf directly (`cache.set`, `cache.del`, `cache.evict`, `bits.set`, `bits.clear`, `buf.copy`)
      if (
        this.ir.hasTransact &&
        ["set", "del", "evict", "clear", "resize", "align", "copy", "consume", "extend", "append", "push", "pop", "swap", "fill"].includes(m) &&
        expr.callee.object.kind === "ident" &&
        !this.localSlots.has(expr.callee.object.name)
      ) {
        const dSlot = this.lookupDurable(expr.callee.object.name);
        if (dSlot && !dSlot.unboxedF64) {
          const ptr = this.emitFieldPtr(dSlot.structFieldIdx);
          this.emit(`call void @verin_map_cow_durable(ptr %m, ptr ${ptr})`);
          this.emit(`call void @verin_tbuf_cow_durable(ptr %m, ptr ${ptr})`);
        }
      }
      const obj = this.emitExpr(expr.callee.object);
      if (m === "type" && expr.args.length === 0) {
        const r = this.fresh("ty");
        this.emit(`${r} = call i64 @verin_type_of(i64 ${obj})`);
        return r;
      }
      if (m === "push" && expr.args.length >= 1) {
        const pushSoaSt = expr.args.length === 1 ? this.resolveSoaExprType(expr.callee.object) : undefined;
        if (pushSoaSt) {
          const decl = this.structDecls.get(pushSoaSt)!;
          const row = this.emitExpr(expr.args[0]);
          const raw = this.fresh("sp_raw");
          const sp = this.fresh("sp_p");
          const cfp0 = this.fresh("sp_c0");
          this.emit(`${raw} = and i64 ${obj}, 281474976710655`);
          this.emit(`${sp} = inttoptr i64 ${raw} to ptr`);
          this.emit(`${cfp0} = getelementptr inbounds %VerinStructHdr, ptr ${sp}, i32 1`);
          for (let i = 0; i < decl.fields.length; i++) {
            const cp = this.fresh("scp");
            const col = this.fresh("scol");
            const { sstrSym } = this.strings.intern(decl.fields[i].name);
            const fv = this.fresh("sfv");
            this.emit(`${cp} = getelementptr inbounds i64, ptr ${cfp0}, i32 ${i}`);
            this.emit(`${col} = load i64, ptr ${cp}, align 8`);
            this.emit(`${fv} = call i64 @verin_get_prop_sstr(ptr %m, i64 ${row}, ptr ${sstrSym})`);
            this.emit(`call i64 @verin_tbuf_push(ptr %m, i64 ${col}, i64 ${fv})`);
          }
          return obj;
        }
        const knownPushElem =
          isOptBetEnabled("inline_tbuf_push", true)
            ? expr.callee.object.kind === "ident"
              ? (this.localNumArrayElem.get(expr.callee.object.name) ??
                  (!this.localSlots.has(expr.callee.object.name) ? this.ir.durableNumArrays.get(expr.callee.object.name) : undefined))
              : expr.callee.object.kind === "prop"
                ? this.resolveStructNumArrayField(expr.callee.object)
                : undefined
            : undefined;
        const inlineSbPush = isOptBetEnabled("inline_sb_push_int_and_lit", true);
        let last = obj;
        for (const a of expr.args) {
          if (knownPushElem && this.isNumeric(a)) {
            this.emitInlineTbufPush(last, a, knownPushElem);
            continue;
          }
          if (
            inlineSbPush &&
            a.kind === "str" &&
            a.value.length >= 1 &&
            a.value.length <= 8 &&
            [...a.value].every((ch) => ch.charCodeAt(0) < 128)
          ) {
            // Fast inline 1..8B ASCII literal push into VerinTypedBuf u8 / str.builder!
            const n = a.value.length;
            const resSlot = this.allocaSlot("i64", "sbl_r_");
            const tag = this.fresh("sbl_tag");
            const isTb = this.fresh("sbl_is");
            const expTb = this.fresh("sbl_et");
            const chkLbl = this.freshLabel("sbl_chk");
            const fastLbl = this.freshLabel("sbl_fast");
            const slowLbl = this.freshLabel("sbl_slow");
            const doneLbl = this.freshLabel("sbl_done");
            this.emit(`${tag} = and i64 ${last}, -281474976710656`);
            this.emit(`${isTb} = icmp eq i64 ${tag}, -562949953421312`);
            this.emit(`${expTb} = call i1 @llvm.expect.i1(i1 ${isTb}, i1 true)`);
            this.emitTerm(`br i1 ${expTb}, label %${chkLbl}, label %${slowLbl}`);

            this.label(chkLbl);
            const raw = this.fresh("sbl_raw");
            const tp = this.fresh("sbl_tp");
            const lp = this.fresh("sbl_lp");
            const cp = this.fresh("sbl_cp");
            const fp = this.fresh("sbl_fp");
            const ekp = this.fresh("sbl_ekp");
            const len = this.fresh("sbl_len");
            const cap = this.fresh("sbl_cap");
            const fl = this.fresh("sbl_fl");
            const ek = this.fresh("sbl_ek");
            const nlen = this.fresh("sbl_nlen");
            const hc = this.fresh("sbl_hc");
            const fls = this.fresh("sbl_fls");
            const ns = this.fresh("sbl_ns");
            const isU8 = this.fresh("sbl_u8");
            const ok1 = this.fresh("sbl_ok1");
            const ok2 = this.fresh("sbl_ok2");
            const eok = this.fresh("sbl_eok");
            this.emit(`${raw} = and i64 ${last}, 281474976710655`);
            this.emit(`${tp} = inttoptr i64 ${raw} to ptr`);
            this.emit(`${lp} = getelementptr inbounds %VerinTypedBuf, ptr ${tp}, i32 0, i32 1`);
            this.emit(`${cp} = getelementptr inbounds %VerinTypedBuf, ptr ${tp}, i32 0, i32 2`);
            this.emit(`${fp} = getelementptr inbounds %VerinTypedBuf, ptr ${tp}, i32 0, i32 3`);
            this.emit(`${ekp} = getelementptr inbounds %VerinTypedBuf, ptr ${tp}, i32 0, i32 4`);
            this.emit(`${len} = load i32, ptr ${lp}, align 4`);
            this.emit(`${cap} = load i32, ptr ${cp}, align 4`);
            this.emit(`${fl} = load i32, ptr ${fp}, align 4`);
            this.emit(`${ek} = load i8, ptr ${ekp}, align 1`);
            this.emit(`${nlen} = add i32 ${len}, ${n}`);
            this.emit(`${hc} = icmp ule i32 ${nlen}, ${cap}`);
            this.emit(`${fls} = and i32 ${fl}, 64`);
            this.emit(`${ns} = icmp eq i32 ${fls}, 0`);
            this.emit(`${isU8} = icmp eq i8 ${ek}, 0`);
            this.emit(`${ok1} = and i1 ${hc}, ${ns}`);
            this.emit(`${ok2} = and i1 ${ok1}, ${isU8}`);
            this.emit(`${eok} = call i1 @llvm.expect.i1(i1 ${ok2}, i1 true)`);
            this.emitTerm(`br i1 ${eok}, label %${fastLbl}, label %${slowLbl}`);

            this.label(fastLbl);
            const dpp = this.fresh("sbl_dpp");
            const dp = this.fresh("sbl_dp");
            const base = this.fresh("sbl_base");
            this.emit(`${dpp} = getelementptr inbounds %VerinTypedBuf, ptr ${tp}, i32 0, i32 7`);
            this.emit(`${dp} = load ptr, ptr ${dpp}, align 8`);
            this.emit(`${base} = getelementptr inbounds i8, ptr ${dp}, i32 ${len}`);
            for (let k = 0; k < n; k++) {
              const dst = k === 0 ? base : this.fresh("sbl_d");
              if (k > 0) this.emit(`${dst} = getelementptr inbounds i8, ptr ${base}, i32 ${k}`);
              this.emit(`store i8 ${a.value.charCodeAt(k)}, ptr ${dst}, align 1`);
            }
            this.emit(`store i32 ${nlen}, ptr ${lp}, align 4`);
            this.emit(`store i64 ${last}, ptr ${resSlot}, align 8`);
            this.emitTerm(`br label %${doneLbl}`);

            this.label(slowLbl);
            const av = this.emitStrLit(a.value);
            const sr = this.fresh("sbl_sr");
            this.emit(`${sr} = call i64 @verin_tbuf_push(ptr %m, i64 ${last}, i64 ${av})`);
            this.emit(`store i64 ${sr}, ptr ${resSlot}, align 8`);
            this.emitTerm(`br label %${doneLbl}`);

            this.label(doneLbl);
            const out = this.fresh("sbl_out");
            this.emit(`${out} = load i64, ptr ${resSlot}, align 8`);
            last = out;
            continue;
          }
          if (
            inlineSbPush &&
            a.kind === "call" &&
            a.callee.kind === "ident" &&
            a.callee.name === "str" &&
            a.args.length === 1 &&
            this.isKnownI64Expr(a.args[0])
          ) {
            // Fast sb.push(str(intExpr)) -> verin_str_builder_push_int (zero VerinStr alloc on str.builder!)
            const iv = this.emitI64Expr(a.args[0]);
            const dv = this.fresh("sbi_d");
            this.emit(`${dv} = sitofp i64 ${iv} to double`);
            const resSlot = this.allocaSlot("i64", "sbi_r_");
            const tag = this.fresh("sbi_tag");
            const isTb = this.fresh("sbi_is");
            const chkLbl = this.freshLabel("sbi_chk");
            const fastLbl = this.freshLabel("sbi_fast");
            const slowLbl = this.freshLabel("sbi_slow");
            const doneLbl = this.freshLabel("sbi_done");
            this.emit(`${tag} = and i64 ${last}, -281474976710656`);
            this.emit(`${isTb} = icmp eq i64 ${tag}, -562949953421312`);
            this.emitTerm(`br i1 ${isTb}, label %${chkLbl}, label %${slowLbl}`);

            this.label(chkLbl);
            const raw = this.fresh("sbi_raw");
            const tp = this.fresh("sbi_tp");
            const fp = this.fresh("sbi_fp");
            const fl = this.fresh("sbi_fl");
            const isSb = this.fresh("sbi_sb");
            const isSbB = this.fresh("sbi_sbb");
            this.emit(`${raw} = and i64 ${last}, 281474976710655`);
            this.emit(`${tp} = inttoptr i64 ${raw} to ptr`);
            this.emit(`${fp} = getelementptr inbounds %VerinTypedBuf, ptr ${tp}, i32 0, i32 3`);
            this.emit(`${fl} = load i32, ptr ${fp}, align 4`);
            this.emit(`${isSb} = and i32 ${fl}, 32`);
            this.emit(`${isSbB} = icmp ne i32 ${isSb}, 0`);
            this.emitTerm(`br i1 ${isSbB}, label %${fastLbl}, label %${slowLbl}`);

            this.label(fastLbl);
            const fr = this.fresh("sbi_fr");
            this.emit(`${fr} = call i64 @verin_str_builder_push_int(ptr %m, i64 ${last}, double ${dv})`);
            this.emit(`store i64 ${fr}, ptr ${resSlot}, align 8`);
            this.emitTerm(`br label %${doneLbl}`);

            this.label(slowLbl);
            const bv = this.fresh("sbi_bv");
            const sv = this.fresh("sbi_sv");
            const sr = this.fresh("sbi_sr");
            this.emit(`${bv} = call i64 @verin_box_f64(double ${dv})`);
            this.emit(`${sv} = call i64 @verin_to_str(ptr %m, i64 ${bv})`);
            this.emit(`${sr} = call i64 @verin_tbuf_push(ptr %m, i64 ${last}, i64 ${sv})`);
            this.emit(`store i64 ${sr}, ptr ${resSlot}, align 8`);
            this.emitTerm(`br label %${doneLbl}`);

            this.label(doneLbl);
            const out = this.fresh("sbi_out");
            this.emit(`${out} = load i64, ptr ${resSlot}, align 8`);
            last = out;
            continue;
          }
          if (
            inlineSbPush &&
            a.kind === "call" &&
            a.callee.kind === "prop" &&
            a.callee.prop === "slice" &&
            a.args.length === 2
          ) {
            const sv = this.emitExpr(a.callee.object);
            const lo = this.emitI32Expr(a.args[0]);
            const hi = this.emitI32Expr(a.args[1]);
            const sr = this.fresh("sbsl");
            this.emit(`${sr} = call i64 @verin_str_builder_push_slice(ptr %m, i64 ${last}, i64 ${sv}, i32 ${lo}, i32 ${hi})`);
            last = sr;
            continue;
          }
          const av = this.emitExpr(a);
          const r = this.fresh("sbp");
          this.emit(`${r} = call i64 @verin_tbuf_push(ptr %m, i64 ${last}, i64 ${av})`);
          last = r;
        }
        return last;
      }
      if (m === "pop" && expr.args.length === 0) {
        const r = this.fresh("pop");
        this.emit(`${r} = call i64 @verin_tbuf_pop(ptr %m, i64 ${obj})`);
        return r;
      }
      if (m === "swap" && expr.args.length === 2) {
        const i = this.emitI32Expr(expr.args[0]);
        const j = this.emitI32Expr(expr.args[1]);
        this.emit(`call void @verin_tbuf_swap(i64 ${obj}, i32 ${i}, i32 ${j})`);
        return obj;
      }
      if (m === "fill" && expr.args.length === 1) {
        const v = this.emitExpr(expr.args[0]);
        this.emit(`call void @verin_tbuf_fill(ptr %m, i64 ${obj}, i64 ${v})`);
        return obj;
      }
      if ((m === "extend" || m === "append") && expr.args.length === 1) {
        const src = this.emitExpr(expr.args[0]);
        const r = this.fresh("ext");
        this.emit(`${r} = call i64 @verin_tbuf_extend(ptr %m, i64 ${obj}, i64 ${src})`);
        return r;
      }
      if (m === "consume" && expr.args.length === 1) {
        const n = this.emitI32Expr(expr.args[0]);
        const r = this.fresh("cns");
        this.emit(`${r} = call i64 @verin_tbuf_consume(ptr %m, i64 ${obj}, i32 ${n})`);
        return r;
      }
      if (m === "align" && (expr.args.length === 1 || expr.args.length === 2)) {
        const a = this.emitI32Expr(expr.args[0]);
        const pad = expr.args.length === 2 ? this.emitI32Expr(expr.args[1]) : "0";
        const r = this.fresh("aln");
        this.emit(`${r} = call i64 @verin_tbuf_align(ptr %m, i64 ${obj}, i32 ${a}, i32 ${pad})`);
        return r;
      }
      if ((m === "resize" && expr.args.length === 1) || (m === "clear" && expr.args.length === 0)) {
        const n = m === "resize" ? this.emitI32Expr(expr.args[0]) : "0";
        const rszSoaSt = this.resolveSoaExprType(expr.callee.object);
        if (rszSoaSt) {
          const decl = this.structDecls.get(rszSoaSt)!;
          const raw = this.fresh("sr_raw");
          const sp = this.fresh("sr_p");
          const cfp0 = this.fresh("sr_c0");
          this.emit(`${raw} = and i64 ${obj}, 281474976710655`);
          this.emit(`${sp} = inttoptr i64 ${raw} to ptr`);
          this.emit(`${cfp0} = getelementptr inbounds %VerinStructHdr, ptr ${sp}, i32 1`);
          for (let i = 0; i < decl.fields.length; i++) {
            const cp = this.fresh("srcp");
            const col = this.fresh("srcol");
            this.emit(`${cp} = getelementptr inbounds i64, ptr ${cfp0}, i32 ${i}`);
            this.emit(`${col} = load i64, ptr ${cp}, align 8`);
            this.emit(`call i64 @verin_tbuf_resize(ptr %m, i64 ${col}, i32 ${n})`);
          }
          return obj;
        }
        const r = this.fresh("rsz");
        this.emit(`${r} = call i64 @verin_tbuf_resize(ptr %m, i64 ${obj}, i32 ${n})`);
        return r;
      }
      if (m === "get" && expr.args.length === 1) {
        if (this.isNumeric(expr.args[0])) {
          const idx = this.emitI32Expr(expr.args[0]);
          const r = this.fresh("tg");
          this.emit(`${r} = call i64 @verin_tbuf_get_i32(ptr %m, i64 ${obj}, i32 ${idx})`);
          return r;
        }
        const idx = this.emitExpr(expr.args[0]);
        const r = this.fresh("tg");
        this.emit(`${r} = call i64 @verin_get_index(ptr %m, i64 ${obj}, i64 ${idx})`);
        return r;
      }
      if ((m === "bytes" || m === "build" || m === "finish") && expr.args.length === 0) {
        return obj;
      }
      if ((m === "str" || m === "toString") && expr.args.length === 0) {
        const r = this.fresh("sbs");
        this.emit(`${r} = call i64 @verin_tbuf_to_str(ptr %m, i64 ${obj})`);
        return r;
      }
      if (expr.args.length === 1 && ["u16be", "u16le", "u24be", "u24le", "u32be", "u32le", "u64be", "u64le"].includes(m)) {
        const endianMap: Record<string, number> = { u16be: 0, u16le: 1, u32be: 2, u32le: 3, u64be: 4, u64le: 5, u24be: 6, u24le: 7 };
        const off = this.emitI32Expr(expr.args[0]);
        const d = this.fresh("end");
        const b = this.fresh("endb");
        this.emit(`${d} = call double @verin_bytes_read_endian(i64 ${obj}, i32 ${endianMap[m]}, i32 ${off})`);
        this.emit(`${b} = call i64 @verin_box_f64(double ${d})`);
        return b;
      }
      if (m === "remaining" && expr.args.length === 0) {
        const n = this.emitInlineCursorRemI32(obj);
        const d = this.fresh("remd"); const b = this.fresh("remb");
        this.emit(`${d} = sitofp i32 ${n} to double`);
        this.emit(`${b} = call i64 @verin_box_f64(double ${d})`);
        return b;
      }
      if (m === "eof" && expr.args.length === 0) {
        const b = this.emitInlineCursorEofI1(obj);
        return this.emitBoxBool(b);
      }
      if (m === "eat" && expr.args.length === 1) {
        const pat = this.emitExpr(expr.args[0]);
        const c = this.fresh("eat"); const b = this.fresh("eatb");
        this.emit(`${c} = call i32 @verin_cursor_eat(i64 ${obj}, i64 ${pat})`);
        this.emit(`${b} = icmp ne i32 ${c}, 0`);
        return this.emitBoxBool(b);
      }
      if ((m === "indexOf" || m === "find") && (expr.args.length === 1 || expr.args.length === 2)) {
        const from = expr.args.length === 2 ? this.emitI32Expr(expr.args[1]) : "0";
        const byteCh = LlvmFnBuilder.getAsciiSingleByte(expr.args[0]);
        const idx = this.fresh("idx");
        const d = this.fresh("d");
        const b = this.fresh("b");
        if (byteCh !== null) {
          this.emit(`${idx} = call i32 @verin_str_index_of_byte(ptr %m, i64 ${obj}, i32 ${byteCh}, i32 ${from})`);
        } else {
          const sub = this.emitExpr(expr.args[0]);
          this.emit(`${idx} = call i32 @verin_str_index_of(ptr %m, i64 ${obj}, i64 ${sub}, i32 ${from})`);
        }
        this.emit(`${d} = sitofp i32 ${idx} to double`);
        this.emit(`${b} = call i64 @verin_box_f64(double ${d})`);
        return b;
      }
      if (m === "slice" && expr.args.length === 1) {
        const st = this.emitI32Expr(expr.args[0]);
        const r = this.fresh("sl");
        this.emit(`${r} = call i64 @verin_str_slice2(ptr %m, i64 ${obj}, i32 ${st})`);
        return r;
      }
      if (m === "slice" && expr.args.length === 2) {
        if (isOptBetEnabled("inline_single_byte_slice", true)) {
          const sl = LlvmFnBuilder.matchSingleByteSlice(expr);
          if (sl) {
            return this.emitInlineSingleByteSlice(sl.obj, obj, sl.start);
          }
        }
        const st = this.emitI32Expr(expr.args[0]);
        const en = this.emitI32Expr(expr.args[1]);
        const r = this.fresh("sl");
        this.emit(`${r} = call i64 @verin_str_slice3(ptr %m, i64 ${obj}, i32 ${st}, i32 ${en})`);
        return r;
      }
      if (m === "starts" && expr.args.length === 1) {
        const p = this.emitExpr(expr.args[0]);
        const c = this.fresh("c");
        const b = this.fresh("b");
        this.emit(`${c} = call i32 @verin_str_starts(ptr %m, i64 ${obj}, i64 ${p})`);
        this.emit(`${b} = icmp ne i32 ${c}, 0`);
        return this.emitBoxBool(b);
      }
      if (m === "ends" && expr.args.length === 1) {
        const p = this.emitExpr(expr.args[0]);
        const c = this.fresh("c");
        const b = this.fresh("b");
        this.emit(`${c} = call i32 @verin_str_ends(ptr %m, i64 ${obj}, i64 ${p})`);
        this.emit(`${b} = icmp ne i32 ${c}, 0`);
        return this.emitBoxBool(b);
      }
      if ((m === "charCode" || m === "byte") && expr.args.length <= 1) {
        const idx = expr.args.length === 1 ? this.emitI32Expr(expr.args[0]) : "0";
        const cc = this.fresh("cc");
        const d = this.fresh("d");
        const b = this.fresh("b");
        this.emit(`${cc} = call i32 @verin_str_char_code(ptr %m, i64 ${obj}, i32 ${idx})`);
        this.emit(`${d} = sitofp i32 ${cc} to double`);
        this.emit(`${b} = call i64 @verin_box_f64(double ${d})`);
        return b;
      }
      if (m === "trim" && expr.args.length === 0) {
        const r = this.fresh("tr");
        this.emit(`${r} = call i64 @verin_str_trim(ptr %m, i64 ${obj})`);
        return r;
      }
      if (m === "split" && expr.args.length === 1) {
        if (isOptBetEnabled("list_pop_and_split_len", true)) {
          const byteCh = LlvmFnBuilder.getAsciiSingleByte(expr.args[0]);
          if (byteCh !== null) {
            const r = this.fresh("sp");
            this.emit(`${r} = call i64 @verin_str_split_byte(ptr %m, i64 ${obj}, i32 ${byteCh})`);
            return r;
          }
        }
        const sep = this.emitExpr(expr.args[0]);
        const r = this.fresh("sp");
        this.emit(`${r} = call i64 @verin_str_split(ptr %m, i64 ${obj}, i64 ${sep})`);
        return r;
      }
      if (m === "has" && expr.args.length === 1) {
        const k = this.emitExpr(expr.args[0]);
        const c = this.fresh("c");
        const b = this.fresh("b");
        this.emit(`${c} = call i32 @verin_val_has(ptr %m, i64 ${obj}, i64 ${k})`);
        this.emit(`${b} = icmp ne i32 ${c}, 0`);
        return this.emitBoxBool(b);
      }
      if (m === "set" && expr.args.length === 2) {
        const k = this.emitExpr(expr.args[0]);
        const v = this.emitExpr(expr.args[1]);
        const r = this.fresh("rs");
        this.emit(`${r} = call i64 @verin_rec_set_dyn(ptr %m, i64 ${obj}, i64 ${k}, i64 ${v})`);
        return r;
      }
      if (m === "del" && expr.args.length === 1) {
        const k = this.emitExpr(expr.args[0]);
        const r = this.fresh("rd");
        this.emit(`${r} = call i64 @verin_rec_del_dyn(ptr %m, i64 ${obj}, i64 ${k})`);
        return r;
      }
      if (m === "peek" && expr.args.length === 1) {
        const k = this.emitExpr(expr.args[0]);
        const r = this.fresh("mpk");
        this.emit(`${r} = call i64 @verin_map_peek(ptr %m, i64 ${obj}, i64 ${k})`);
        return r;
      }
      if (m === "evict" && expr.args.length === 0) {
        const r = this.fresh("mev");
        this.emit(`${r} = call i64 @verin_map_evict(ptr %m, i64 ${obj})`);
        return r;
      }
      if (m === "set" && expr.args.length === 1) {
        const idx = this.emitI32Expr(expr.args[0]);
        return this.emitInlineBitsetMutate(obj, idx, true);
      }
      if (m === "clear" && expr.args.length === 1) {
        const idx = this.emitI32Expr(expr.args[0]);
        return this.emitInlineBitsetMutate(obj, idx, false);
      }
      if (m === "test" && expr.args.length === 1) {
        const idx = this.emitI32Expr(expr.args[0]);
        const b = this.emitInlineBitsetTest(obj, idx);
        return this.emitBoxBool(b);
      }
      if (m === "count" && expr.args.length === 0) {
        const c = this.fresh("vcnt"); const d = this.fresh("vcntd"); const b = this.fresh("vcntb");
        this.emit(`${c} = call i32 @verin_val_count0(i64 ${obj})`);
        this.emit(`${d} = sitofp i32 ${c} to double`);
        this.emit(`${b} = call i64 @verin_box_f64(double ${d})`);
        return b;
      }
      if ((m === "and" || m === "or") && expr.args.length === 1) {
        const rhs = this.emitExpr(expr.args[0]);
        const r = this.fresh("bsb");
        this.emit(`${r} = call i64 @verin_bitset_binop(ptr %m, i64 ${obj}, i64 ${rhs}, i32 ${m === "or" ? 1 : 0})`);
        return r;
      }
      if (m === "lines" && expr.args.length === 0) {
        const r = this.fresh("sln");
        this.emit(`${r} = call i64 @verin_str_lines(ptr %m, i64 ${obj})`);
        return r;
      }
      if (m === "matches" && expr.args.length === 1) {
        const fast = this.tryEmitConstRegexMatchI1(expr.callee.object, obj, expr.args[0]);
        if (fast) return this.emitBoxBool(fast);
        const p = this.emitExpr(expr.args[0]);
        const c = this.fresh("mt");
        const b = this.fresh("b");
        this.emit(`${c} = call i32 @verin_str_matches(ptr %m, i64 ${obj}, i64 ${p})`);
        this.emit(`${b} = icmp ne i32 ${c}, 0`);
        return this.emitBoxBool(b);
      }
      if (m === "join" && expr.args.length === 1) {
        const sep = this.emitExpr(expr.args[0]);
        const r = this.fresh("jn");
        this.emit(`${r} = call i64 @verin_list_join(ptr %m, i64 ${obj}, i64 ${sep})`);
        return r;
      }
      if (m === "keys" && expr.args.length === 0) {
        const r = this.fresh("ks");
        this.emit(`${r} = call i64 @verin_rec_keys(ptr %m, i64 ${obj})`);
        return r;
      }
      if (m === "values" && expr.args.length === 0) {
        const r = this.fresh("vs");
        this.emit(`${r} = call i64 @verin_rec_values(ptr %m, i64 ${obj})`);
        return r;
      }
      if (m === "entries" && expr.args.length === 0) {
        const r = this.fresh("es");
        this.emit(`${r} = call i64 @verin_rec_entries(ptr %m, i64 ${obj})`);
        return r;
      }
      // Generic method fallback (`lower`, `upper`, `replace`, `join`, `before`, `after`, `uriEncode`, `uriDecode`, etc.)
      const argsL = this.fresh("margs");
      this.emit(`${argsL} = call i64 @verin_list_new(ptr %m)`);
      for (const a of expr.args) {
        const av = this.emitExpr(a);
        this.emit(`call i64 @verin_list_push(ptr %m, i64 ${argsL}, i64 ${av})`);
      }
      const { sym, byteLen } = this.strings.intern(m);
      const r = this.fresh("mc");
      this.emit(`${r} = call i64 @verin_method_call(ptr %m, ptr ${sym}, i32 ${byteLen}, i64 ${obj}, i64 ${argsL})`);
      return r;
    }

    return VERIN_NULL;
  }

  private isPureNumericPipeExpr(e: Expr, lambdaParam?: string): boolean {
    switch (e.kind) {
      case "int":
      case "float":
      case "bool":
      case "subject":
        return true;
      case "ident": {
        if (lambdaParam !== undefined && e.name === lambdaParam) return true;
        const loc = this.localSlots.get(e.name);
        if (loc && (loc.ty === "f64" || loc.ty === "i64" || loc.ty === "u32")) return true;
        return this.numericLocalNames.has(e.name);
      }
      case "unary":
        return (e.op === "-" || e.op === "+" || e.op === "!") && this.isPureNumericPipeExpr(e.expr, lambdaParam);
      case "binary":
        if (
          e.op === "+" || e.op === "-" || e.op === "*" || e.op === "/" || e.op === "%" ||
          e.op === "<" || e.op === "<=" || e.op === ">" || e.op === ">=" || e.op === "==" || e.op === "!=" ||
          e.op === "&&" || e.op === "||"
        ) {
          return this.isPureNumericPipeExpr(e.left, lambdaParam) && this.isPureNumericPipeExpr(e.right, lambdaParam);
        }
        return false;
      case "ternary":
        return (
          this.isPureNumericPipeExpr(e.cond, lambdaParam) &&
          this.isPureNumericPipeExpr(e.thenExpr, lambdaParam) &&
          this.isPureNumericPipeExpr(e.elseExpr, lambdaParam)
        );
      case "call":
        if (
          e.callee.kind === "ident" &&
          !this.userFnNames.has(e.callee.name) &&
          ["abs", "sqrt", "min", "max", "floor", "ceil", "round"].includes(e.callee.name)
        ) {
          return e.args.every((a) => this.isPureNumericPipeExpr(a, lambdaParam));
        }
        return false;
      default:
        return false;
    }
  }

  private tryEmitFusedPipe(expr: Extract<Expr, { kind: "pipe" }>): string | null {
    // Flatten chained `|` stages: `source | where(p) | map(f) | take(k) | sum()` / `count()` / `avg()` / list!
    const stages: Array<{ name: string; arg?: Expr }> = [];
    let cur: Expr = expr;
    while (cur.kind === "pipe" && cur.stage.kind === "verb") {
      const n = cur.stage.name;
      if ((n === "where" || n === "map" || n === "take") && cur.stage.args.length === 1) {
        stages.unshift({ name: n, arg: cur.stage.args[0] });
        cur = cur.left;
      } else if ((n === "sum" || n === "count" || n === "avg" || n === "mean") && cur.stage.args.length === 0 && stages.length === 0) {
        stages.unshift({ name: n === "mean" ? "avg" : n });
        cur = cur.left;
      } else {
        break;
      }
    }
    const last = stages[stages.length - 1];
    const isScalarSink = last && (last.name === "sum" || last.name === "count" || last.name === "avg");
    if (stages.length < 2 && !isScalarSink) return null;
    if (stages.length === 0) return null;

    const sink = isScalarSink ? stages.pop()!.name : "list";

    // Bet 123: Branchless unboxed AVX2-vectorizable fused pipeline over contiguous typed arrays & `soa Struct[]` columns!
    let simdElemType: string | undefined;
    if (isScalarSink && cur.kind !== "range") {
      const soaCol = this.resolveSoaCol(cur);
      if (soaCol) {
        simdElemType = soaCol.elemType;
      } else if (cur.kind === "ident") {
        simdElemType =
          this.localNumArrayElem.get(cur.name) ??
          (!this.localSlots.has(cur.name) ? this.ir.durableNumArrays.get(cur.name) : undefined);
      }
    }
    const TBUF_SPECS: Record<string, { ek: number; irTy: string; align: number; conv: string }> = {
      u8: { ek: 0, irTy: "i8", align: 1, conv: "uitofp" },
      i8: { ek: 1, irTy: "i8", align: 1, conv: "sitofp" },
      u16: { ek: 2, irTy: "i16", align: 2, conv: "uitofp" },
      i16: { ek: 3, irTy: "i16", align: 2, conv: "sitofp" },
      u32: { ek: 4, irTy: "i32", align: 4, conv: "uitofp" },
      i32: { ek: 5, irTy: "i32", align: 4, conv: "sitofp" },
      u64: { ek: 6, irTy: "i64", align: 8, conv: "uitofp" },
      i64: { ek: 7, irTy: "i64", align: 8, conv: "sitofp" },
      f32: { ek: 8, irTy: "float", align: 4, conv: "fpext" },
      f64: { ek: 9, irTy: "double", align: 8, conv: "" },
    };
    const simdSpec = simdElemType ? TBUF_SPECS[simdElemType] : undefined;
    const canSimdPipe =
      simdSpec !== undefined &&
      stages.every((st) => {
        if (st.name !== "where" && st.name !== "map") return false;
        const a = st.arg!;
        if (a.kind === "lambda") {
          return a.params.length === 1 && this.isPureNumericPipeExpr(a.body, a.params[0]);
        }
        return this.isPureNumericPipeExpr(a);
      });

    let precomputedSrc: string | null = null;
    let simdResSlot: string | null = null;
    let simdMergeLbl: string | null = null;
    if (canSimdPipe && simdSpec) {
      precomputedSrc = this.emitExpr(cur);
      simdResSlot = this.allocaSlot("i64", "fps_res_");
      const fastChkLbl = this.freshLabel("fps_ek");
      const fastLbl = this.freshLabel("fps_fast");
      const slowLbl = this.freshLabel("fps_slow");
      simdMergeLbl = this.freshLabel("fps_merge");

      const tag = this.fresh("fps_tag");
      const isTb = this.fresh("fps_istb");
      this.emit(`${tag} = and i64 ${precomputedSrc}, ${VERIN_TAG_MASK_S}`);
      this.emit(`${isTb} = icmp eq i64 ${tag}, ${VERIN_TAG_TBUF_S}`);
      this.emitTerm(`br i1 ${isTb}, label %${fastChkLbl}, label %${slowLbl}`);

      this.label(fastChkLbl);
      const rawP = this.fresh("fps_raw");
      const tp = this.fresh("fps_tp");
      const ekp = this.fresh("fps_ekp");
      const ek = this.fresh("fps_ek");
      const ekOk = this.fresh("fps_ekok");
      this.emit(`${rawP} = and i64 ${precomputedSrc}, 281474976710655`);
      this.emit(`${tp} = inttoptr i64 ${rawP} to ptr`);
      this.emit(`${ekp} = getelementptr inbounds %VerinTypedBuf, ptr ${tp}, i32 0, i32 4`);
      this.emit(`${ek} = load i8, ptr ${ekp}, align 1`);
      this.emit(`${ekOk} = icmp eq i8 ${ek}, ${simdSpec.ek}`);
      this.emitTerm(`br i1 ${ekOk}, label %${fastLbl}, label %${slowLbl}`);

      this.label(fastLbl);
      const lp = this.fresh("fps_lp");
      const len32 = this.fresh("fps_len32");
      const dpp = this.fresh("fps_dpp");
      const dp = this.fresh("fps_dp");
      this.emit(`${lp} = getelementptr inbounds %VerinTypedBuf, ptr ${tp}, i32 0, i32 1`);
      this.emit(`${len32} = load i32, ptr ${lp}, align 4`);
      this.emit(`${dpp} = getelementptr inbounds %VerinTypedBuf, ptr ${tp}, i32 0, i32 7`);
      this.emit(`${dp} = load ptr, ptr ${dpp}, align 8`);

      const hasWhere = stages.some((st) => st.name === "where");
      if (sink === "count" && !hasWhere) {
        const dLen = this.fresh("fps_cl");
        const bLen = this.fresh("fps_cb");
        this.emit(`${dLen} = sitofp i32 ${len32} to double`);
        this.emit(`${bLen} = call i64 @verin_box_f64(double ${dLen})`);
        this.emit(`store i64 ${bLen}, ptr ${simdResSlot}, align 8`);
        this.emitTerm(`br label %${simdMergeLbl}`);
      } else {
        this.emitFuelDyn(len32, true);
        const len64 = this.fresh("fps_len64");
        this.emit(`${len64} = zext i32 ${len32} to i64`);
        const iSlot = this.allocaSlot("i64", "fps_i_");
        const sSlot = sink === "sum" || sink === "avg" ? this.allocaSlot("double", "fps_s_") : null;
        const cSlot = sink === "count" || (sink === "avg" && hasWhere) ? this.allocaSlot("i32", "fps_c_") : null;
        this.emit(`store i64 0, ptr ${iSlot}, align 8`);
        if (sSlot) this.emit(`store double 0.0, ptr ${sSlot}, align 8`);
        if (cSlot) this.emit(`store i32 0, ptr ${cSlot}, align 4`);

        // Pre-allocate unboxed f64 lambda slots outside the loop so LLVM mem2reg promotes them cleanly!
        const lamSlots: Array<string | null> = stages.map((st) =>
          st.arg!.kind === "lambda" ? this.allocaSlot("double", `fps_lam_${st.arg!.params[0]}_`) : null,
        );

        const lHead = this.freshLabel("fps_head");
        const lBody = this.freshLabel("fps_body");
        const lExit = this.freshLabel("fps_exit");
        this.emitTerm(`br label %${lHead}`);

        this.label(lHead);
        const iReg = this.fresh("fps_i");
        const cmpI = this.fresh("fps_cmp");
        this.emit(`${iReg} = load i64, ptr ${iSlot}, align 8`);
        this.emit(`${cmpI} = icmp ult i64 ${iReg}, ${len64}`);
        this.emitTerm(`br i1 ${cmpI}, label %${lBody}, label %${lExit}`);

        this.label(lBody);
        const ep = this.fresh("fps_ep");
        const rawV = this.fresh("fps_rv");
        this.emit(`${ep} = getelementptr inbounds ${simdSpec.irTy}, ptr ${dp}, i64 ${iReg}`);
        this.emit(`${rawV} = load ${simdSpec.irTy}, ptr ${ep}, align ${simdSpec.align}`);
        let curD = rawV;
        if (simdSpec.conv) {
          curD = this.fresh("fps_d");
          this.emit(`${curD} = ${simdSpec.conv} ${simdSpec.irTy} ${rawV} to double`);
        }

        let activeReg = "true";
        const prevBranchless = this.branchlessPureExpr;
        this.branchlessPureExpr = true;
        for (let si = 0; si < stages.length; si++) {
          const st = stages[si]!;
          const arg = st.arg!;
          if (arg.kind === "lambda") {
            const pname = arg.params[0]!;
            const lslot = lamSlots[si]!;
            const prevSlot = this.localSlots.get(pname);
            const hadNum = this.numericLocalNames.has(pname);
            this.emit(`store double ${curD}, ptr ${lslot}, align 8`);
            this.localSlots.set(pname, { ptr: lslot, ty: "f64" });
            this.numericLocalNames.add(pname);
            if (st.name === "where") {
              const cond = this.emitBoolExpr(arg.body);
              if (activeReg === "true") activeReg = cond;
              else {
                const nxtA = this.fresh("fps_act");
                this.emit(`${nxtA} = and i1 ${activeReg}, ${cond}`);
                activeReg = nxtA;
              }
            } else {
              curD = this.emitNumExpr(arg.body);
            }
            if (prevSlot) this.localSlots.set(pname, prevSlot);
            else this.localSlots.delete(pname);
            if (!hadNum) this.numericLocalNames.delete(pname);
          } else {
            this.f64PipeSubjects.push(curD);
            if (st.name === "where") {
              const cond = this.emitBoolExpr(arg);
              if (activeReg === "true") activeReg = cond;
              else {
                const nxtA = this.fresh("fps_act");
                this.emit(`${nxtA} = and i1 ${activeReg}, ${cond}`);
                activeReg = nxtA;
              }
            } else {
              curD = this.emitNumExpr(arg);
            }
            this.f64PipeSubjects.pop();
          }
        }
        this.branchlessPureExpr = prevBranchless;

        if (sSlot) {
          let addV = curD;
          if (hasWhere) {
            addV = this.fresh("fps_sel");
            this.emit(`${addV} = select i1 ${activeReg}, double ${curD}, double 0.0`);
          }
          const curS = this.fresh("fps_cs");
          const nxtS = this.fresh("fps_ns");
          this.emit(`${curS} = load double, ptr ${sSlot}, align 8`);
          this.emit(`${nxtS} = fadd reassoc double ${curS}, ${addV}`);
          this.emit(`store double ${nxtS}, ptr ${sSlot}, align 8`);
        }
        if (cSlot) {
          const inc = this.fresh("fps_inc");
          const curC = this.fresh("fps_cc");
          const nxtC = this.fresh("fps_nc");
          this.emit(`${inc} = zext i1 ${activeReg} to i32`);
          this.emit(`${curC} = load i32, ptr ${cSlot}, align 4`);
          this.emit(`${nxtC} = add nsw i32 ${curC}, ${inc}`);
          this.emit(`store i32 ${nxtC}, ptr ${cSlot}, align 4`);
        }

        const nxtI = this.fresh("fps_ni");
        this.emit(`${nxtI} = add nuw nsw i64 ${iReg}, 1`);
        this.emit(`store i64 ${nxtI}, ptr ${iSlot}, align 8`);
        this.emitTerm(`br label %${lHead}`);

        this.label(lExit);
        if (sink === "sum") {
          const finS = this.fresh("fps_fs");
          const boxS = this.fresh("fps_bs");
          this.emit(`${finS} = load double, ptr ${sSlot!}, align 8`);
          this.emit(`${boxS} = call i64 @verin_box_f64(double ${finS})`);
          this.emit(`store i64 ${boxS}, ptr ${simdResSlot}, align 8`);
        } else if (sink === "count") {
          const finC = this.fresh("fps_fc");
          const dC = this.fresh("fps_dc");
          const boxC = this.fresh("fps_bc");
          this.emit(`${finC} = load i32, ptr ${cSlot!}, align 4`);
          this.emit(`${dC} = sitofp i32 ${finC} to double`);
          this.emit(`${boxC} = call i64 @verin_box_f64(double ${dC})`);
          this.emit(`store i64 ${boxC}, ptr ${simdResSlot}, align 8`);
        } else {
          // avg: returns null if count == 0!
          const cntVal = cSlot ? (() => { const v = this.fresh("fps_ac"); this.emit(`${v} = load i32, ptr ${cSlot}, align 4`); return v; })() : len32;
          const isZero = this.fresh("fps_az");
          const avgOk = this.freshLabel("fps_aok");
          const avgNull = this.freshLabel("fps_anul");
          const avgDone = this.freshLabel("fps_adn");
          this.emit(`${isZero} = icmp eq i32 ${cntVal}, 0`);
          this.emitTerm(`br i1 ${isZero}, label %${avgNull}, label %${avgOk}`);
          this.label(avgNull);
          this.emit(`store i64 ${VERIN_NULL}, ptr ${simdResSlot}, align 8`);
          this.emitTerm(`br label %${avgDone}`);
          this.label(avgOk);
          const finS = this.fresh("fps_as");
          const dCnt = this.fresh("fps_adc");
          const avgD = this.fresh("fps_ad");
          const boxA = this.fresh("fps_ba");
          this.emit(`${finS} = load double, ptr ${sSlot!}, align 8`);
          this.emit(`${dCnt} = sitofp i32 ${cntVal} to double`);
          this.emit(`${avgD} = fdiv double ${finS}, ${dCnt}`);
          this.emit(`${boxA} = call i64 @verin_box_f64(double ${avgD})`);
          this.emit(`store i64 ${boxA}, ptr ${simdResSlot}, align 8`);
          this.emitTerm(`br label %${avgDone}`);
          this.label(avgDone);
        }
        this.emitTerm(`br label %${simdMergeLbl}`);
      }

      this.label(slowLbl);
    }

    const subjPtr = this.fresh("fsp");
    const prevSubj = this.fresh("fprev");
    this.emit(`${subjPtr} = getelementptr inbounds %VerinRtHeader, ptr %m, i32 0, i32 9`);
    this.emit(`${prevSubj} = load i64, ptr ${subjPtr}, align 8`);

    const sumSlot = sink === "sum" || sink === "avg" ? this.allocaSlot("double", "fsum_") : null;
    const cntSlot = sink === "count" || sink === "avg" ? this.allocaSlot("i32", "fcnt_") : null;
    let outList = VERIN_NULL;
    if (sumSlot) this.emit(`store double 0.0, ptr ${sumSlot}, align 8`);
    if (cntSlot) this.emit(`store i32 0, ptr ${cntSlot}, align 4`);
    if (!sumSlot && !cntSlot) {
      outList = this.fresh("fout");
      this.emit(`${outList} = call i64 @verin_list_new(ptr %m)`);
    }

    // Prepare take counters (one per `take(k)` stage)
    const takeSlots = stages.map((st) => {
      if (st.name !== "take") return null;
      const lim = this.emitI32Expr(st.arg!);
      const slot = this.allocaSlot("i32", "ftk_");
      this.emit(`store i32 0, ptr ${slot}, align 4`);
      return { slot, lim };
    });

    const isRange = cur.kind === "range";
    const idxSlot = this.allocaSlot("i32", "fi_");
    let endReg = "0";
    let srcList = VERIN_NULL;
    if (isRange) {
      const startReg = this.emitI32Expr(cur.start);
      endReg = this.emitI32Expr(cur.end);
      this.emit(`store i32 ${startReg}, ptr ${idxSlot}, align 4`);
    } else {
      srcList = precomputedSrc ?? this.emitExpr(cur);
      endReg = this.fresh("flen");
      this.emit(`${endReg} = call i32 @verin_iter_len(i64 ${srcList})`);
      this.emit(`store i32 0, ptr ${idxSlot}, align 4`);
    }

    const headLbl = this.freshLabel("fp_head");
    const bodyLbl = this.freshLabel("fp_body");
    const stepLbl = this.freshLabel("fp_step");
    const exitLbl = this.freshLabel("fp_exit");
    this.emitTerm(`br label %${headLbl}`);

    this.label(headLbl);
    const iReg = this.fresh("fi");
    const cmp = this.fresh("fcmp");
    this.emit(`${iReg} = load i32, ptr ${idxSlot}, align 4`);
    this.emit(`${cmp} = icmp ${isRange && cur.inclusive ? "sle" : "slt"} i32 ${iReg}, ${endReg}`);
    this.emitTerm(`br i1 ${cmp}, label %${bodyLbl}, label %${exitLbl}`);

    this.label(bodyLbl);
    this.emitFuel(1, true);
    let itemReg: string;
    if (isRange) {
      const d = this.fresh("frd");
      itemReg = this.fresh("frb");
      this.emit(`${d} = sitofp i32 ${iReg} to double`);
      this.emit(`${itemReg} = call i64 @verin_box_f64(double ${d})`);
    } else {
      itemReg = this.fresh("fit");
      this.emit(`${itemReg} = call i64 @verin_iter_get(i64 ${srcList}, i32 ${iReg})`);
    }
    this.emit(`store i64 ${itemReg}, ptr ${subjPtr}, align 8`);

    // Apply all fused stages inside the SAME loop!
    for (let si = 0; si < stages.length; si++) {
      const st = stages[si];
      if (st.name === "where") {
        let ok: string;
        if (st.arg!.kind === "lambda" && st.arg!.params.length > 0) {
          const pname = st.arg!.params[0];
          const prevSlot = this.localSlots.get(pname);
          const lslot = this.allocaSlot("i64", `flam_${pname}_`);
          this.emit(`store i64 ${itemReg}, ptr ${lslot}, align 8`);
          this.localSlots.set(pname, { ptr: lslot, ty: "val" });
          ok = this.emitBoolExpr(st.arg!.body);
          if (prevSlot) this.localSlots.set(pname, prevSlot);
          else this.localSlots.delete(pname);
        } else {
          ok = this.emitBoolExpr(st.arg!);
        }
        const nextLbl = this.freshLabel("fp_ok");
        this.emitTerm(`br i1 ${ok}, label %${nextLbl}, label %${stepLbl}`);
        this.label(nextLbl);
      } else if (st.name === "map") {
        if (st.arg!.kind === "lambda" && st.arg!.params.length > 0) {
          const pname = st.arg!.params[0];
          const prevSlot = this.localSlots.get(pname);
          const lslot = this.allocaSlot("i64", `flam_${pname}_`);
          this.emit(`store i64 ${itemReg}, ptr ${lslot}, align 8`);
          this.localSlots.set(pname, { ptr: lslot, ty: "val" });
          itemReg = this.emitExpr(st.arg!.body);
          if (prevSlot) this.localSlots.set(pname, prevSlot);
          else this.localSlots.delete(pname);
        } else {
          itemReg = this.emitExpr(st.arg!);
        }
        this.emit(`store i64 ${itemReg}, ptr ${subjPtr}, align 8`);
      } else if (st.name === "take") {
        const tk = takeSlots[si]!;
        const c = this.fresh("tkc");
        const ok = this.fresh("tkok");
        const nxt = this.fresh("tkn");
        const keepLbl = this.freshLabel("fp_tk");
        this.emit(`${c} = load i32, ptr ${tk.slot}, align 4`);
        this.emit(`${ok} = icmp slt i32 ${c}, ${tk.lim}`);
        this.emitTerm(`br i1 ${ok}, label %${keepLbl}, label %${exitLbl}`);
        this.label(keepLbl);
        this.emit(`${nxt} = add nsw i32 ${c}, 1`);
        this.emit(`store i32 ${nxt}, ptr ${tk.slot}, align 4`);
      }
    }

    // Sink!
    if (sumSlot) {
      const curS = this.fresh("fsc");
      const addD = this.fresh("fsa");
      const nxtS = this.fresh("fsn");
      this.emit(`${curS} = load double, ptr ${sumSlot}, align 8`);
      this.emit(`${addD} = call double @verin_unbox_f64(i64 ${itemReg})`);
      this.emit(`${nxtS} = fadd double ${curS}, ${addD}`);
      this.emit(`store double ${nxtS}, ptr ${sumSlot}, align 8`);
    }
    if (cntSlot) {
      const curC = this.fresh("fcc");
      const nxtC = this.fresh("fcn");
      this.emit(`${curC} = load i32, ptr ${cntSlot}, align 4`);
      this.emit(`${nxtC} = add nsw i32 ${curC}, 1`);
      this.emit(`store i32 ${nxtC}, ptr ${cntSlot}, align 4`);
    }
    if (!sumSlot && !cntSlot) {
      this.emit(`call i64 @verin_list_push(ptr %m, i64 ${outList}, i64 ${itemReg})`);
    }
    this.emitTerm(`br label %${stepLbl}`);

    this.label(stepLbl);
    const nxtI = this.fresh("fnxt");
    this.emit(`${nxtI} = add nsw i32 ${iReg}, 1`);
    this.emit(`store i32 ${nxtI}, ptr ${idxSlot}, align 4`);
    this.emitTerm(`br label %${headLbl}`);

    this.label(exitLbl);
    this.emit(`store i64 ${prevSubj}, ptr ${subjPtr}, align 8`);
    let slowRes = outList;
    if (sink === "avg") {
      const finalC = this.fresh("fas_c");
      const isZ = this.fresh("fas_z");
      const aOk = this.freshLabel("fas_ok");
      const aNul = this.freshLabel("fas_nul");
      const aDn = this.freshLabel("fas_dn");
      const aSlot = this.allocaSlot("i64", "fas_r_");
      this.emit(`${finalC} = load i32, ptr ${cntSlot!}, align 4`);
      this.emit(`${isZ} = icmp eq i32 ${finalC}, 0`);
      this.emitTerm(`br i1 ${isZ}, label %${aNul}, label %${aOk}`);
      this.label(aNul);
      this.emit(`store i64 ${VERIN_NULL}, ptr ${aSlot}, align 8`);
      this.emitTerm(`br label %${aDn}`);
      this.label(aOk);
      const finalS = this.fresh("fas_s");
      const dC = this.fresh("fas_dc");
      const aD = this.fresh("fas_d");
      const boxA = this.fresh("fas_b");
      this.emit(`${finalS} = load double, ptr ${sumSlot!}, align 8`);
      this.emit(`${dC} = sitofp i32 ${finalC} to double`);
      this.emit(`${aD} = fdiv double ${finalS}, ${dC}`);
      this.emit(`${boxA} = call i64 @verin_box_f64(double ${aD})`);
      this.emit(`store i64 ${boxA}, ptr ${aSlot}, align 8`);
      this.emitTerm(`br label %${aDn}`);
      this.label(aDn);
      slowRes = this.fresh("fas_out");
      this.emit(`${slowRes} = load i64, ptr ${aSlot}, align 8`);
    } else if (sumSlot) {
      const finalS = this.fresh("fss");
      const boxS = this.fresh("fsb");
      this.emit(`${finalS} = load double, ptr ${sumSlot}, align 8`);
      this.emit(`${boxS} = call i64 @verin_box_f64(double ${finalS})`);
      slowRes = boxS;
    } else if (cntSlot) {
      const finalC = this.fresh("fcs");
      const dC = this.fresh("fcd");
      const boxC = this.fresh("fcb");
      this.emit(`${finalC} = load i32, ptr ${cntSlot}, align 4`);
      this.emit(`${dC} = sitofp i32 ${finalC} to double`);
      this.emit(`${boxC} = call i64 @verin_box_f64(double ${dC})`);
      slowRes = boxC;
    }
    if (simdMergeLbl && simdResSlot) {
      this.emit(`store i64 ${slowRes}, ptr ${simdResSlot}, align 8`);
      this.emitTerm(`br label %${simdMergeLbl}`);
      this.label(simdMergeLbl);
      const merged = this.fresh("fps_m");
      this.emit(`${merged} = load i64, ptr ${simdResSlot}, align 8`);
      return merged;
    }
    return slowRes;
  }

  private emitPipe(expr: Extract<Expr, { kind: "pipe" }>): string {
    // Zero-alloc hardware LLVM bitwise/wrapping/clamping pipe!
    const bw = this.tryEmitPipeBitwiseNum(expr.left, expr.stage);
    if (bw !== null) {
      const b = this.fresh("pbwb");
      this.emit(`${b} = call i64 @verin_box_f64(double ${bw})`);
      return b;
    }
    // User-defined or module-qualified `fn` in pipeline: `x | myFn(a)` -> `myFn(x, a)`!
    if (expr.stage.kind === "verb") {
      const qual = expr.stage.name.replace(/\./g, "__");
      const fnName = this.userFnNames.has(expr.stage.name) ? expr.stage.name : this.userFnNames.has(qual) ? qual : null;
      if (fnName) {
        return this.emitExpr({
          kind: "call",
          callee: { kind: "ident", name: fnName, span: expr.span },
          args: [expr.left, ...expr.stage.args],
          namedArgs: expr.stage.namedArgs,
          span: expr.span,
        });
      }
    }
    // Single-loop zero-intermediate-allocation pipe fusion (`where`/`map`/`take`/`sum`/`count`)!
    const fused = this.tryEmitFusedPipe(expr);
    if (fused !== null) return fused;

    const left = this.emitExpr(expr.left);
    if (expr.stage.kind === "verb") {
      // Native bounded persistent worker pool for `xs | parallel(x => expr)` (and alias `| par(...)`, deterministic order)
      if ((expr.stage.name === "parallel" || expr.stage.name === "par") && expr.stage.args.length >= 1) {
        this.autoStructs.parThunks.used = true;
        const arg0 = expr.stage.args[0]!;
        const lambdaParam = arg0.kind === "lambda" ? arg0.params[0] : undefined;
        const bodyExpr = arg0.kind === "lambda" ? arg0.body : arg0;
        const { capNames, envPtr, frozenRegs } = this.emitParThunkCaptureEnv();
        const thunkSym = this.emitParThunkFn(capNames, bodyExpr, lambdaParam);
        const szp = this.fresh("pmszp");
        const sz = this.fresh("pmsz");
        this.emit(`${szp} = getelementptr %MachineState, ptr null, i32 1`);
        this.emit(`${sz} = ptrtoint ptr ${szp} to i64`);
        const nValFields = this.ir.fields.filter((f) => f.irType === "val").length;
        const offsPtr = nValFields > 0 ? "@verin_par_val_offs" : "null";
        const res = this.fresh("pmres");
        this.emit(
          `${res} = call i64 @verin_pool_par_map(ptr %m, i64 ${sz}, ptr ${offsPtr}, i32 ${nValFields}, i64 ${left}, ptr ${thunkSym}, ptr ${envPtr}, i32 0)`,
        );
        for (const fv of frozenRegs) {
          this.emit(`call void @verin_val_release(i64 ${fv})`);
        }
        return res;
      }
      // Native LLVM loop for `| where(pred)`
      if (expr.stage.name === "where" && expr.stage.args.length === 1) {
        const pred = expr.stage.args[0];
        const out = this.fresh("wout");
        const len = this.fresh("wlen");
        const idxSlot = this.allocaSlot("i32", "wi_");
        const subjPtr = this.fresh("wsp");
        const prevSubj = this.fresh("wprev");
        this.emit(`${subjPtr} = getelementptr inbounds %VerinRtHeader, ptr %m, i32 0, i32 9`);
        this.emit(`${prevSubj} = load i64, ptr ${subjPtr}, align 8`);
        this.emit(`${out} = call i64 @verin_list_new(ptr %m)`);
        this.emit(`${len} = call i32 @verin_iter_len(i64 ${left})`);
        this.emit(`store i32 0, ptr ${idxSlot}, align 4`);

        const headLbl = this.freshLabel("wh_head");
        const bodyLbl = this.freshLabel("wh_body");
        const keepLbl = this.freshLabel("wh_keep");
        const stepLbl = this.freshLabel("wh_step");
        const exitLbl = this.freshLabel("wh_exit");
        this.emitTerm(`br label %${headLbl}`);

        this.label(headLbl);
        const cur = this.fresh("wi");
        const cmp = this.fresh("wcmp");
        this.emit(`${cur} = load i32, ptr ${idxSlot}, align 4`);
        this.emit(`${cmp} = icmp slt i32 ${cur}, ${len}`);
        this.emitTerm(`br i1 ${cmp}, label %${bodyLbl}, label %${exitLbl}`);

        this.label(bodyLbl);
        this.emitFuel(1, true);
        const item = this.fresh("witem");
        this.emit(`${item} = call i64 @verin_iter_get(i64 ${left}, i32 ${cur})`);
        this.emit(`store i64 ${item}, ptr ${subjPtr}, align 8`);
        const ok = this.emitBoolExpr(pred);
        this.emitTerm(`br i1 ${ok}, label %${keepLbl}, label %${stepLbl}`);

        this.label(keepLbl);
        this.emit(`call i64 @verin_list_push(ptr %m, i64 ${out}, i64 ${item})`);
        this.emitTerm(`br label %${stepLbl}`);

        this.label(stepLbl);
        const nxt = this.fresh("wnxt");
        this.emit(`${nxt} = add nsw i32 ${cur}, 1`);
        this.emit(`store i32 ${nxt}, ptr ${idxSlot}, align 4`);
        this.emitTerm(`br label %${headLbl}`);

        this.label(exitLbl);
        this.emit(`store i64 ${prevSubj}, ptr ${subjPtr}, align 8`);
        return out;
      }

      const emitMappedList = (mapper: Expr): string => {
        const out = this.fresh("mout");
        const len = this.fresh("mlen");
        const idxSlot = this.allocaSlot("i32", "mi_");
        const subjPtr = this.fresh("msp");
        const prevSubj = this.fresh("mprev");
        this.emit(`${subjPtr} = getelementptr inbounds %VerinRtHeader, ptr %m, i32 0, i32 9`);
        this.emit(`${prevSubj} = load i64, ptr ${subjPtr}, align 8`);
        this.emit(`${out} = call i64 @verin_list_new(ptr %m)`);
        this.emit(`${len} = call i32 @verin_iter_len(i64 ${left})`);
        this.emit(`store i32 0, ptr ${idxSlot}, align 4`);
        const headLbl = this.freshLabel("mp_head");
        const bodyLbl = this.freshLabel("mp_body");
        const exitLbl = this.freshLabel("mp_exit");
        this.emitTerm(`br label %${headLbl}`);
        this.label(headLbl);
        const cur = this.fresh("mi");
        const cmp = this.fresh("mcmp");
        this.emit(`${cur} = load i32, ptr ${idxSlot}, align 4`);
        this.emit(`${cmp} = icmp slt i32 ${cur}, ${len}`);
        this.emitTerm(`br i1 ${cmp}, label %${bodyLbl}, label %${exitLbl}`);
        this.label(bodyLbl);
        this.emitFuel(1, true);
        const item = this.fresh("mitem");
        this.emit(`${item} = call i64 @verin_iter_get(i64 ${left}, i32 ${cur})`);
        this.emit(`store i64 ${item}, ptr ${subjPtr}, align 8`);
        const mv = this.emitExpr(mapper);
        this.emit(`call i64 @verin_list_push(ptr %m, i64 ${out}, i64 ${mv})`);
        const nxt = this.fresh("mnxt");
        this.emit(`${nxt} = add nsw i32 ${cur}, 1`);
        this.emit(`store i32 ${nxt}, ptr ${idxSlot}, align 4`);
        this.emitTerm(`br label %${headLbl}`);
        this.label(exitLbl);
        this.emit(`store i64 ${prevSubj}, ptr ${subjPtr}, align 8`);
        return out;
      };
      const normalizeFieldSel = (arg: Expr): Expr => {
        if (arg.kind === "string" && arg.parts.length === 1 && arg.parts[0].kind === "text" && arg.parts[0].value.length > 0) {
          return { kind: "subject_prop", prop: arg.parts[0].value, span: arg.span };
        }
        return arg;
      };

      // Native LLVM loop for `| map(expr)`
      if (expr.stage.name === "map" && expr.stage.args.length === 1) {
        return emitMappedList(expr.stage.args[0]);
      }

      // Native LLVM loop for `| count(pred)`
      if (expr.stage.name === "count" && expr.stage.args.length === 1) {
        const pred = expr.stage.args[0];
        const cntSlot = this.allocaSlot("i32", "cpcnt_");
        this.emit(`store i32 0, ptr ${cntSlot}, align 4`);
        const len = this.fresh("cplen");
        const idxSlot = this.allocaSlot("i32", "cpi_");
        const subjPtr = this.fresh("cpsp");
        const prevSubj = this.fresh("cpprev");
        this.emit(`${subjPtr} = getelementptr inbounds %VerinRtHeader, ptr %m, i32 0, i32 9`);
        this.emit(`${prevSubj} = load i64, ptr ${subjPtr}, align 8`);
        this.emit(`${len} = call i32 @verin_iter_len(i64 ${left})`);
        this.emit(`store i32 0, ptr ${idxSlot}, align 4`);
        const headLbl = this.freshLabel("cp_head");
        const bodyLbl = this.freshLabel("cp_body");
        const hitLbl = this.freshLabel("cp_hit");
        const stepLbl = this.freshLabel("cp_step");
        const exitLbl = this.freshLabel("cp_exit");
        this.emitTerm(`br label %${headLbl}`);
        this.label(headLbl);
        const cur = this.fresh("cpi");
        const cmp = this.fresh("cpcmp");
        this.emit(`${cur} = load i32, ptr ${idxSlot}, align 4`);
        this.emit(`${cmp} = icmp slt i32 ${cur}, ${len}`);
        this.emitTerm(`br i1 ${cmp}, label %${bodyLbl}, label %${exitLbl}`);
        this.label(bodyLbl);
        this.emitFuel(1, true);
        const item = this.fresh("cpitem");
        this.emit(`${item} = call i64 @verin_iter_get(i64 ${left}, i32 ${cur})`);
        this.emit(`store i64 ${item}, ptr ${subjPtr}, align 8`);
        const ok = this.emitBoolExpr(pred);
        this.emitTerm(`br i1 ${ok}, label %${hitLbl}, label %${stepLbl}`);
        this.label(hitLbl);
        const c0 = this.fresh("cpc");
        const c1 = this.fresh("cpcn");
        this.emit(`${c0} = load i32, ptr ${cntSlot}, align 4`);
        this.emit(`${c1} = add nsw i32 ${c0}, 1`);
        this.emit(`store i32 ${c1}, ptr ${cntSlot}, align 4`);
        this.emitTerm(`br label %${stepLbl}`);
        this.label(stepLbl);
        const nxt = this.fresh("cpnxt");
        this.emit(`${nxt} = add nsw i32 ${cur}, 1`);
        this.emit(`store i32 ${nxt}, ptr ${idxSlot}, align 4`);
        this.emitTerm(`br label %${headLbl}`);
        this.label(exitLbl);
        this.emit(`store i64 ${prevSubj}, ptr ${subjPtr}, align 8`);
        const cf = this.fresh("cpfin");
        const cd = this.fresh("cpd");
        const cb = this.fresh("cpb");
        this.emit(`${cf} = load i32, ptr ${cntSlot}, align 4`);
        this.emit(`${cd} = sitofp i32 ${cf} to double`);
        this.emit(`${cb} = call i64 @verin_box_f64(double ${cd})`);
        return cb;
      }

      // Native LLVM loop for `| pluck("field")` or `| pluck(.field)`
      if (expr.stage.name === "pluck" && expr.stage.args.length === 1) {
        const a0 = expr.stage.args[0];
        const isPlainStr = a0.kind === "string" && a0.parts.length === 1 && a0.parts[0].kind === "text";
        if (isPlainStr || a0.kind === "subject_prop" || a0.kind === "subject") {
          return emitMappedList(normalizeFieldSel(a0));
        }
      }

      // Native LLVM loop for `| unique(.key)` / `| unique("key")` / `| uniq(.key)`
      if ((expr.stage.name === "unique" || expr.stage.name === "uniq") && expr.stage.args.length === 1) {
        const keys = emitMappedList(normalizeFieldSel(expr.stage.args[0]));
        const argsL = this.fresh("uargs");
        this.emit(`${argsL} = call i64 @verin_list_new(ptr %m)`);
        this.emit(`call i64 @verin_list_push(ptr %m, i64 ${argsL}, i64 ${keys})`);
        const { sym, byteLen } = this.strings.intern("uniq_by_keys");
        const r = this.fresh("ur");
        this.emit(`${r} = call i64 @verin_method_call(ptr %m, ptr ${sym}, i32 ${byteLen}, i64 ${left}, i64 ${argsL})`);
        return r;
      }

      // Native LLVM loop for `| sum(.expr)` / `| min(.expr)` / `| max(.expr)` / `| avg(.expr)` / `| mean(.expr)`
      if (
        (expr.stage.name === "sum" ||
          expr.stage.name === "min" ||
          expr.stage.name === "max" ||
          expr.stage.name === "avg" ||
          expr.stage.name === "mean") &&
        expr.stage.args.length === 1
      ) {
        const a0 = expr.stage.args[0];
        const isPlainStr = a0.kind === "string" && a0.parts.length === 1 && a0.parts[0].kind === "text";
        if (!isPlainStr) {
          const mapped = emitMappedList(a0);
          const argsL = this.fresh("aargs");
          this.emit(`${argsL} = call i64 @verin_list_new(ptr %m)`);
          const { sym, byteLen } = this.strings.intern(expr.stage.name);
          const r = this.fresh("ar");
          this.emit(`${r} = call i64 @verin_method_call(ptr %m, ptr ${sym}, i32 ${byteLen}, i64 ${mapped}, i64 ${argsL})`);
          return r;
        }
      }

      // Native LLVM loop for `| any(pred)`, `| all(pred)`, `| find(pred)`
      if ((expr.stage.name === "any" || expr.stage.name === "all" || expr.stage.name === "find") && expr.stage.args.length === 1) {
        const pred = expr.stage.args[0];
        const kind = expr.stage.name;
        const resSlot = this.allocaSlot("i64", "qres_");
        this.emit(`store i64 ${kind === "any" ? VERIN_FALSE : kind === "all" ? VERIN_TRUE : VERIN_NULL}, ptr ${resSlot}, align 8`);
        const len = this.fresh("qlen");
        const idxSlot = this.allocaSlot("i32", "qi_");
        const subjPtr = this.fresh("qsp");
        const prevSubj = this.fresh("qprev");
        this.emit(`${subjPtr} = getelementptr inbounds %VerinRtHeader, ptr %m, i32 0, i32 9`);
        this.emit(`${prevSubj} = load i64, ptr ${subjPtr}, align 8`);
        this.emit(`${len} = call i32 @verin_iter_len(i64 ${left})`);
        this.emit(`store i32 0, ptr ${idxSlot}, align 4`);
        const headLbl = this.freshLabel("q_head");
        const bodyLbl = this.freshLabel("q_body");
        const hitLbl = this.freshLabel("q_hit");
        const stepLbl = this.freshLabel("q_step");
        const exitLbl = this.freshLabel("q_exit");
        this.emitTerm(`br label %${headLbl}`);
        this.label(headLbl);
        const cur = this.fresh("qi");
        const cmp = this.fresh("qcmp");
        this.emit(`${cur} = load i32, ptr ${idxSlot}, align 4`);
        this.emit(`${cmp} = icmp slt i32 ${cur}, ${len}`);
        this.emitTerm(`br i1 ${cmp}, label %${bodyLbl}, label %${exitLbl}`);
        this.label(bodyLbl);
        this.emitFuel(1, true);
        const item = this.fresh("qitem");
        this.emit(`${item} = call i64 @verin_iter_get(i64 ${left}, i32 ${cur})`);
        this.emit(`store i64 ${item}, ptr ${subjPtr}, align 8`);
        const ok = this.emitBoolExpr(pred);
        if (kind === "all") this.emitTerm(`br i1 ${ok}, label %${stepLbl}, label %${hitLbl}`);
        else this.emitTerm(`br i1 ${ok}, label %${hitLbl}, label %${stepLbl}`);
        this.label(hitLbl);
        this.emit(`store i64 ${kind === "any" ? VERIN_TRUE : kind === "all" ? VERIN_FALSE : item}, ptr ${resSlot}, align 8`);
        this.emitTerm(`br label %${exitLbl}`);
        this.label(stepLbl);
        const nxt = this.fresh("qnxt");
        this.emit(`${nxt} = add nsw i32 ${cur}, 1`);
        this.emit(`store i32 ${nxt}, ptr ${idxSlot}, align 4`);
        this.emitTerm(`br label %${headLbl}`);
        this.label(exitLbl);
        this.emit(`store i64 ${prevSubj}, ptr ${subjPtr}, align 8`);
        const qv = this.fresh("qv");
        this.emit(`${qv} = load i64, ptr ${resSlot}, align 8`);
        return qv;
      }

      const argsL = this.fresh("pargs");
      this.emit(`${argsL} = call i64 @verin_list_new(ptr %m)`);
      for (const a of expr.stage.args) {
        const av = this.emitExpr(a);
        this.emit(`call i64 @verin_list_push(ptr %m, i64 ${argsL}, i64 ${av})`);
      }
      const { sym, byteLen } = this.strings.intern(expr.stage.name);
      const r = this.fresh("pr");
      this.emit(`${r} = call i64 @verin_method_call(ptr %m, ptr ${sym}, i32 ${byteLen}, i64 ${left}, i64 ${argsL})`);
      return r;
    }
    return left;
  }

  private emitPatternMatch(valReg: string, pat: MatchPattern): string {
    switch (pat.kind) {
      case "wildcard":
        return "true";
      case "binding": {
        const loc = this.localSlots.get(pat.name);
        if (loc) {
          if (loc.ty === "f64") {
            const d = this.fresh("pd");
            this.emit(`${d} = call double @verin_unbox_f64(i64 ${valReg})`);
            this.emit(`store double ${d}, ptr ${loc.ptr}, align 8`);
          } else {
            this.emitInlineFreezeStruct(valReg);
            this.emit(`store i64 ${valReg}, ptr ${loc.ptr}, align 8`);
          }
        }
        return "true";
      }
      case "literal": {
        let litReg = VERIN_NULL;
        if (pat.value === null) litReg = VERIN_NULL;
        else if (typeof pat.value === "boolean") litReg = pat.value ? VERIN_TRUE : VERIN_FALSE;
        else if (typeof pat.value === "string") litReg = this.emitStrLit(pat.value);
        else {
          const n = this.fresh("pl");
          this.emit(`${n} = call i64 @verin_box_f64(double ${llvmDouble(pat.value)})`);
          litReg = n;
        }
        const eq = this.fresh("peq");
        const b = this.fresh("pb");
        this.emit(`${eq} = call i64 @verin_bin_op(ptr %m, i32 ${BIN_OP_CODES["=="]}, i64 ${valReg}, i64 ${litReg})`);
        this.emit(`${b} = icmp eq i64 ${eq}, ${VERIN_TRUE}`);
        return b;
      }
      case "range": {
        const c = this.fresh("pr");
        const b = this.fresh("pb");
        this.emit(
          `${c} = call i32 @verin_in_range(i64 ${valReg}, double ${llvmDouble(pat.start)}, double ${llvmDouble(pat.end)}, i32 ${pat.inclusive ? 1 : 0})`,
        );
        this.emit(`${b} = icmp ne i32 ${c}, 0`);
        return b;
      }
      case "or": {
        const okSlot = this.allocaSlot("i1", "por_");
        this.emit(`store i1 false, ptr ${okSlot}, align 1`);
        for (const sub of pat.patterns) {
          const cur = this.fresh("ok");
          const tryLbl = this.freshLabel("por_try");
          const nextLbl = this.freshLabel("por_nxt");
          this.emit(`${cur} = load i1, ptr ${okSlot}, align 1`);
          this.emitTerm(`br i1 ${cur}, label %${nextLbl}, label %${tryLbl}`);
          this.label(tryLbl);
          const m = this.emitPatternMatch(valReg, sub);
          this.emit(`store i1 ${m}, ptr ${okSlot}, align 1`);
          this.emitTerm(`br label %${nextLbl}`);
          this.label(nextLbl);
        }
        const out = this.fresh("por_v");
        this.emit(`${out} = load i1, ptr ${okSlot}, align 1`);
        return out;
      }
      case "enum_variant": {
        const ev = this.resolveEnumConst(pat.enumName, pat.variant) ?? 0;
        const litReg = llvmBoxedDoubleConst(ev) ?? (() => {
          const n = this.fresh("pl");
          this.emit(`${n} = call i64 @verin_box_f64(double ${llvmDouble(ev)})`);
          return n;
        })();
        const eq = this.fresh("peq");
        const b = this.fresh("pb");
        this.emit(`${eq} = call i32 @verin_val_eq_i32(i64 ${valReg}, i64 ${litReg})`);
        this.emit(`${b} = icmp ne i32 ${eq}, 0`);
        return b;
      }
      case "record": {
        const okSlot = this.allocaSlot("i1", "prec_");
        const isRecI = this.fresh("ir");
        const isRec = this.fresh("irb");
        if (pat.structName && this.structDecls.has(pat.structName)) {
          this.emit(`${isRecI} = call i32 @verin_is_struct_desc(i64 ${valReg}, ptr @verin_sdesc_${sanitizeSym(pat.structName)})`);
        } else {
          this.emit(`${isRecI} = call i32 @verin_is_record(i64 ${valReg})`);
        }
        this.emit(`${isRec} = icmp ne i32 ${isRecI}, 0`);
        this.emit(`store i1 ${isRec}, ptr ${okSlot}, align 1`);
        for (const f of pat.fields) {
          const cur = this.fresh("ok");
          const chkLbl = this.freshLabel("prec_chk");
          const nextLbl = this.freshLabel("prec_nxt");
          this.emit(`${cur} = load i1, ptr ${okSlot}, align 1`);
          this.emitTerm(`br i1 ${cur}, label %${chkLbl}, label %${nextLbl}`);
          this.label(chkLbl);
          const { sym, byteLen, hash } = this.strings.intern(f.key);
          const hasI = this.fresh("hp");
          const hasB = this.fresh("hpb");
          const fLbl = this.freshLabel("prec_f");
          const failLbl = this.freshLabel("prec_fail");
          this.emit(`${hasI} = call i32 @verin_has_prop_h(i64 ${valReg}, ptr ${sym}, i32 ${byteLen}, i32 ${hash})`);
          this.emit(`${hasB} = icmp ne i32 ${hasI}, 0`);
          this.emitTerm(`br i1 ${hasB}, label %${fLbl}, label %${failLbl}`);
          this.label(fLbl);
          const fv = this.fresh("fv");
          this.emit(`${fv} = call i64 @verin_get_prop_h(ptr %m, i64 ${valReg}, ptr ${sym}, i32 ${byteLen}, i32 ${hash})`);
          const fm = this.emitPatternMatch(fv, f.pattern);
          this.emit(`store i1 ${fm}, ptr ${okSlot}, align 1`);
          this.emitTerm(`br label %${nextLbl}`);
          this.label(failLbl);
          this.emit(`store i1 false, ptr ${okSlot}, align 1`);
          this.emitTerm(`br label %${nextLbl}`);
          this.label(nextLbl);
        }
        const out = this.fresh("prec_v");
        this.emit(`${out} = load i1, ptr ${okSlot}, align 1`);
        return out;
      }
      case "list": {
        const okSlot = this.allocaSlot("i1", "plst_");
        this.emit(`store i1 false, ptr ${okSlot}, align 1`);
        const isLI = this.fresh("il");
        const isLB = this.fresh("ilb");
        const lenLbl = this.freshLabel("plst_len");
        const endLbl = this.freshLabel("plst_end");
        this.emit(`${isLI} = call i32 @verin_is_list(i64 ${valReg})`);
        this.emit(`${isLB} = icmp ne i32 ${isLI}, 0`);
        this.emitTerm(`br i1 ${isLB}, label %${lenLbl}, label %${endLbl}`);
        this.label(lenLbl);
        const ln = this.fresh("ln");
        const lenOk = this.fresh("lok");
        this.emit(`${ln} = call i32 @verin_iter_len(i64 ${valReg})`);
        this.emit(`${lenOk} = icmp ${pat.rest !== undefined ? "sge" : "eq"} i32 ${ln}, ${pat.items.length}`);
        this.emit(`store i1 ${lenOk}, ptr ${okSlot}, align 1`);
        for (let i = 0; i < pat.items.length; i++) {
          const cur = this.fresh("ok");
          const itemLbl = this.freshLabel("plst_it");
          const nextLbl = this.freshLabel("plst_nxt");
          this.emit(`${cur} = load i1, ptr ${okSlot}, align 1`);
          this.emitTerm(`br i1 ${cur}, label %${itemLbl}, label %${nextLbl}`);
          this.label(itemLbl);
          const iv = this.fresh("iv");
          this.emit(`${iv} = call i64 @verin_iter_get(i64 ${valReg}, i32 ${i})`);
          const im = this.emitPatternMatch(iv, pat.items[i]);
          this.emit(`store i1 ${im}, ptr ${okSlot}, align 1`);
          this.emitTerm(`br label %${nextLbl}`);
          this.label(nextLbl);
        }
        if (pat.rest !== undefined && pat.rest !== "_") {
          const cur = this.fresh("ok");
          const rLbl = this.freshLabel("plst_rest");
          this.emit(`${cur} = load i1, ptr ${okSlot}, align 1`);
          this.emitTerm(`br i1 ${cur}, label %${rLbl}, label %${endLbl}`);
          this.label(rLbl);
          const rv = this.fresh("rv");
          this.emit(`${rv} = call i64 @verin_list_slice(ptr %m, i64 ${valReg}, i32 ${pat.items.length})`);
          const loc = this.localSlots.get(pat.rest);
          if (loc && loc.ty === "val") this.emit(`store i64 ${rv}, ptr ${loc.ptr}, align 8`);
          this.emitTerm(`br label %${endLbl}`);
        } else {
          this.emitTerm(`br label %${endLbl}`);
        }
        this.label(endLbl);
        const out = this.fresh("plst_v");
        this.emit(`${out} = load i1, ptr ${okSlot}, align 1`);
        return out;
      }
    }
  }

  private emitMatch(subject: Expr, arms: MatchArm[]): string {
    // Fast path: direct LLVM `switch i32` for integer/enum/compact-range match expressions (enables .rodata LUT / jump table!)
    const intArms: Array<{ keys: number[]; arm: MatchArm }> = [];
    let defaultArm: MatchArm | null = null;
    let canSwitch = arms.length >= 2;
    const seenKeys = new Set<number>();
    const collectIntKeys = (p: MatchPattern, out: number[]): boolean => {
      if (p.kind === "literal" && typeof p.value === "number" && Number.isInteger(p.value) && p.value >= -2147483648 && p.value <= 2147483647) {
        if (seenKeys.has(p.value)) return false;
        seenKeys.add(p.value);
        out.push(p.value);
        return true;
      }
      if (p.kind === "enum_variant") {
        const ev = this.resolveEnumConst(p.enumName, p.variant);
        if (ev === undefined || !Number.isInteger(ev) || ev < -2147483648 || ev > 2147483647 || seenKeys.has(ev)) return false;
        seenKeys.add(ev);
        out.push(ev);
        return true;
      }
      if (p.kind === "range" && Number.isInteger(p.start) && Number.isInteger(p.end)) {
        const hi = p.inclusive ? p.end : p.end - 1;
        const count = hi - p.start + 1;
        if (count < 1 || count > 256 || p.start < -2147483648 || hi > 2147483647) return false;
        for (let v = p.start; v <= hi; v++) {
          if (seenKeys.has(v)) return false;
          seenKeys.add(v);
          out.push(v);
        }
        return true;
      }
      if (p.kind === "or") {
        if (p.patterns.length === 0) return false;
        for (const sp of p.patterns) {
          if (!collectIntKeys(sp, out)) return false;
        }
        return true;
      }
      return false;
    };
    for (let idx = 0; idx < arms.length && canSwitch; idx++) {
      const arm = arms[idx];
      if (arm.guard) { canSwitch = false; break; }
      const p = arm.pattern;
      if (p.kind === "wildcard" || p.kind === "binding") {
        if (idx !== arms.length - 1) { canSwitch = false; break; }
        defaultArm = arm;
      } else {
        const ks: number[] = [];
        if (!collectIntKeys(p, ks) || ks.length === 0) { canSwitch = false; break; }
        intArms.push({ keys: ks, arm });
      }
    }

    if (canSwitch && intArms.length >= 2) {
      let minKey = Infinity;
      let maxKey = -Infinity;
      for (const ia of intArms) {
        for (const k of ia.keys) {
          if (k < minKey) minKey = k;
          if (k > maxKey) maxKey = k;
        }
      }
      const resSlot = this.allocaSlot("i64", "mres_");
      this.emit(`store i64 ${VERIN_NULL}, ptr ${resSlot}, align 8`);
      const endLbl = this.freshLabel("sw_end");
      const defLbl = this.freshLabel("sw_def");
      const swLbl = this.freshLabel("sw_go");

      const knownI64 = this.isKnownI64Expr(subject);
      const knownNum = !knownI64 && this.isNumeric(subject);
      let subj64 = "";
      let subjD = "";
      let subjV = "";
      let subjI = "";

      if (knownI64) {
        subj64 = this.emitI64Expr(subject);
        subjI = this.fresh("swi");
        const back64 = this.fresh("swb64");
        const exact = this.fresh("swe");
        this.emit(`${subjI} = trunc i64 ${subj64} to i32`);
        this.emit(`${back64} = sext i32 ${subjI} to i64`);
        this.emit(`${exact} = icmp eq i64 ${subj64}, ${back64}`);
        this.emitTerm(`br i1 ${exact}, label %${swLbl}, label %${defLbl}`);
      } else {
        if (knownNum) {
          subjD = this.emitNumExpr(subject);
        } else {
          subjV = this.emitExpr(subject);
          const isNum = this.fresh("swn");
          const numLbl = this.freshLabel("sw_num");
          this.emit(`${isNum} = icmp ult i64 ${subjV}, ${VERIN_QNAN_MASK_S}`);
          this.emitTerm(`br i1 ${isNum}, label %${numLbl}, label %${defLbl}`);
          this.label(numLbl);
          subjD = this.fresh("swd");
          this.emit(`${subjD} = bitcast i64 ${subjV} to double`);
        }
        // Guard [minKey, maxKey] before fptosi so NaN / Inf / out-of-range never trigger LLVM fptosi poison
        const geMin = this.fresh("swge");
        const leMax = this.fresh("swle");
        const inRng = this.fresh("swrng");
        const rngLbl = this.freshLabel("sw_rng");
        this.emit(`${geMin} = fcmp oge double ${subjD}, ${llvmDouble(minKey)}`);
        this.emit(`${leMax} = fcmp ole double ${subjD}, ${llvmDouble(maxKey)}`);
        this.emit(`${inRng} = and i1 ${geMin}, ${leMax}`);
        this.emitTerm(`br i1 ${inRng}, label %${rngLbl}, label %${defLbl}`);
        this.label(rngLbl);
        subjI = this.fresh("swi");
        const backD = this.fresh("swb");
        const exact = this.fresh("swe");
        this.emit(`${subjI} = fptosi double ${subjD} to i32`);
        this.emit(`${backD} = sitofp i32 ${subjI} to double`);
        this.emit(`${exact} = fcmp oeq double ${subjD}, ${backD}`);
        this.emitTerm(`br i1 ${exact}, label %${swLbl}, label %${defLbl}`);
      }

      this.label(swLbl);
      const armLbls = intArms.map(() => this.freshLabel("sw_arm"));
      const cases: string[] = [];
      for (let i = 0; i < intArms.length; i++) {
        for (const k of intArms[i].keys) {
          cases.push(`i32 ${k}, label %${armLbls[i]}`);
        }
      }
      this.emitTerm(`switch i32 ${subjI}, label %${defLbl} [ ${cases.join(" ")} ]`);

      const emitArmBody = (arm: MatchArm) => {
        this.emitMatchArmBodyStmts(arm.body, resSlot);
        if (!this.terminated) this.emitTerm(`br label %${endLbl}`);
      };

      for (let i = 0; i < intArms.length; i++) {
        this.label(armLbls[i]);
        emitArmBody(intArms[i].arm);
      }
      this.label(defLbl);
      if (defaultArm) {
        if (defaultArm.pattern.kind === "binding") {
          const loc = this.localSlots.get(defaultArm.pattern.name);
          if (loc) {
            if (knownI64) {
              if (loc.ty === "i64") {
                this.emit(`store i64 ${subj64}, ptr ${loc.ptr}, align 8`);
              } else if (loc.ty === "u32") {
                const t32 = this.fresh("swu");
                this.emit(`${t32} = trunc i64 ${subj64} to i32`);
                this.emit(`store i32 ${t32}, ptr ${loc.ptr}, align 4`);
              } else if (loc.ty === "f64") {
                const bd = this.fresh("swdf");
                this.emit(`${bd} = sitofp i64 ${subj64} to double`);
                this.emit(`store double ${bd}, ptr ${loc.ptr}, align 8`);
              } else {
                const bd = this.fresh("swdf");
                const bv = this.fresh("swbv");
                this.emit(`${bd} = sitofp i64 ${subj64} to double`);
                this.emit(`${bv} = call i64 @verin_box_f64(double ${bd})`);
                this.emit(`store i64 ${bv}, ptr ${loc.ptr}, align 8`);
              }
            } else if (knownNum) {
              if (loc.ty === "f64") {
                this.emit(`store double ${subjD}, ptr ${loc.ptr}, align 8`);
              } else if (loc.ty === "i64") {
                const bi = this.fresh("swdi");
                this.emit(`${bi} = fptosi double ${subjD} to i64`);
                this.emit(`store i64 ${bi}, ptr ${loc.ptr}, align 8`);
              } else if (loc.ty === "u32") {
                const bu = this.fresh("swdu");
                this.emit(`${bu} = fptoui double ${subjD} to i32`);
                this.emit(`store i32 ${bu}, ptr ${loc.ptr}, align 4`);
              } else {
                const bv = this.fresh("swbv");
                this.emit(`${bv} = call i64 @verin_box_f64(double ${subjD})`);
                this.emit(`store i64 ${bv}, ptr ${loc.ptr}, align 8`);
              }
            } else {
              if (loc.ty === "f64") {
                const bd = this.fresh("swdu");
                this.emit(`${bd} = call double @verin_unbox_f64(i64 ${subjV})`);
                this.emit(`store double ${bd}, ptr ${loc.ptr}, align 8`);
              } else {
                this.emit(`store i64 ${subjV}, ptr ${loc.ptr}, align 8`);
              }
            }
          }
        }
        emitArmBody(defaultArm);
      } else {
        this.emitTerm(`br label %${endLbl}`);
      }
      this.label(endLbl);
      const out = this.fresh("sw_v");
      this.emit(`${out} = load i64, ptr ${resSlot}, align 8`);
      return out;
    }

    // Fast path #2 (Wave 7): direct LLVM `switch i32` for single-byte ASCII string `match`!
    // Turns 16-64 way char-dispatch tables (`hex_val`, `morse`, `base32`, `escape_html`, etc.)
    // into O(1) hardware jump tables / .rodata LUTs, and eliminates slice allocs on `s.slice(i, i+1)`!
    const strCharArms: Array<{ keys: number[]; arm: MatchArm }> = [];
    let strDefaultArm: MatchArm | null = null;
    let canStrSwitch = arms.length >= 2;
    const seenChars = new Set<number>();
    const asciiByte = (s: unknown): number | null => {
      if (typeof s !== "string" || s.length !== 1) return null;
      const c = s.charCodeAt(0);
      return c < 128 ? c : null;
    };
    for (let idx = 0; idx < arms.length && canStrSwitch; idx++) {
      const arm = arms[idx];
      if (arm.guard) { canStrSwitch = false; break; }
      const p = arm.pattern;
      if (p.kind === "wildcard") {
        if (idx !== arms.length - 1) { canStrSwitch = false; break; }
        strDefaultArm = arm;
      } else if (p.kind === "literal") {
        const b = asciiByte(p.value);
        if (b === null || seenChars.has(b)) { canStrSwitch = false; break; }
        seenChars.add(b);
        strCharArms.push({ keys: [b], arm });
      } else if (p.kind === "or") {
        const ks: number[] = [];
        for (const sp of p.patterns) {
          if (sp.kind !== "literal") { canStrSwitch = false; break; }
          const b = asciiByte(sp.value);
          if (b === null || seenChars.has(b)) { canStrSwitch = false; break; }
          seenChars.add(b);
          ks.push(b);
        }
        if (ks.length === 0) canStrSwitch = false;
        else strCharArms.push({ keys: ks, arm });
      } else {
        canStrSwitch = false;
      }
    }

    if (canStrSwitch && strCharArms.length >= 2) {
      const resSlot = this.allocaSlot("i64", "msres_");
      this.emit(`store i64 ${VERIN_NULL}, ptr ${resSlot}, align 8`);
      const endLbl = this.freshLabel("csw_end");
      const defLbl = this.freshLabel("csw_def");
      const cc = this.fresh("csw_c");
      const slSubj = LlvmFnBuilder.matchSingleByteSlice(subject);
      if (slSubj) {
        const obj = this.emitExpr(slSubj.obj);
        const pos = this.emitI32Expr(slSubj.start);
        this.emit(`${cc} = call i32 @verin_str_char_code(ptr %m, i64 ${obj}, i32 ${pos})`);
      } else {
        const sv = this.emitExpr(subject);
        this.emit(`${cc} = call i32 @verin_str_single_byte(i64 ${sv})`);
      }
      const armLbls = strCharArms.map(() => this.freshLabel("csw_arm"));
      const cases: string[] = [];
      for (let i = 0; i < strCharArms.length; i++) {
        for (const k of strCharArms[i].keys) {
          cases.push(`i32 ${k}, label %${armLbls[i]}`);
        }
      }
      this.emitTerm(`switch i32 ${cc}, label %${defLbl} [ ${cases.join(" ")} ]`);

      const emitStrArmBody = (arm: MatchArm) => {
        this.emitMatchArmBodyStmts(arm.body, resSlot);
        if (!this.terminated) this.emitTerm(`br label %${endLbl}`);
      };

      for (let i = 0; i < strCharArms.length; i++) {
        this.label(armLbls[i]);
        emitStrArmBody(strCharArms[i].arm);
      }
      this.label(defLbl);
      if (strDefaultArm) {
        emitStrArmBody(strDefaultArm);
      } else {
        this.emitTerm(`br label %${endLbl}`);
      }
      this.label(endLbl);
      const out = this.fresh("csw_v");
      this.emit(`${out} = load i64, ptr ${resSlot}, align 8`);
      return out;
    }

    // Fast path #3 (Rank 4): Multi-char string literal `match` -> length `switch i32` + first-byte `switch i8` + `@memcmp`!
    const multiStrArms: Array<{ keys: string[]; arm: MatchArm }> = [];
    let multiDefArm: MatchArm | null = null;
    let canMultiStrSwitch = arms.length >= 2;
    const seenStrs = new Set<string>();
    for (let idx = 0; idx < arms.length && canMultiStrSwitch; idx++) {
      const arm = arms[idx];
      if (arm.guard) { canMultiStrSwitch = false; break; }
      const p = arm.pattern;
      if (p.kind === "wildcard") {
        if (idx !== arms.length - 1) { canMultiStrSwitch = false; break; }
        multiDefArm = arm;
      } else if (p.kind === "literal" && typeof p.value === "string") {
        if (seenStrs.has(p.value)) { canMultiStrSwitch = false; break; }
        seenStrs.add(p.value);
        multiStrArms.push({ keys: [p.value], arm });
      } else if (p.kind === "or") {
        const ks: string[] = [];
        for (const sp of p.patterns) {
          if (sp.kind !== "literal" || typeof sp.value !== "string" || seenStrs.has(sp.value)) { canMultiStrSwitch = false; break; }
          seenStrs.add(sp.value);
          ks.push(sp.value);
        }
        if (ks.length === 0) canMultiStrSwitch = false;
        else multiStrArms.push({ keys: ks, arm });
      } else {
        canMultiStrSwitch = false;
      }
    }

    if (canMultiStrSwitch && seenStrs.size >= 3) {
      const resSlot = this.allocaSlot("i64", "msw_r_");
      this.emit(`store i64 ${VERIN_NULL}, ptr ${resSlot}, align 8`);
      const endLbl = this.freshLabel("msw_end");
      const defLbl = this.freshLabel("msw_def");
      const strLbl = this.freshLabel("msw_str");

      const subj = this.emitExpr(subject);
      const tag = this.fresh("msw_tag");
      const isStr = this.fresh("msw_is");
      this.emit(`${tag} = and i64 ${subj}, ${VERIN_TAG_MASK_S}`);
      this.emit(`${isStr} = icmp eq i64 ${tag}, ${VERIN_TAG_STR_S}`);
      this.emitTerm(`br i1 ${isStr}, label %${strLbl}, label %${defLbl}`);

      this.label(strLbl);
      const raw = this.fresh("msw_raw");
      const sp = this.fresh("msw_sp");
      const lp = this.fresh("msw_lp");
      const pp = this.fresh("msw_pp");
      const slen = this.fresh("msw_len");
      const sptr = this.fresh("msw_ptr");
      this.emit(`${raw} = and i64 ${subj}, 281474976710655`);
      this.emit(`${sp} = inttoptr i64 ${raw} to ptr`);
      this.emit(`${lp} = getelementptr inbounds %VerinStr, ptr ${sp}, i32 0, i32 1`);
      this.emit(`${pp} = getelementptr inbounds %VerinStr, ptr ${sp}, i32 0, i32 4`);
      this.emit(`${slen} = load i32, ptr ${lp}, align 4`);
      this.emit(`${sptr} = load ptr, ptr ${pp}, align 8`);

      const armLbls = multiStrArms.map(() => this.freshLabel("msw_arm"));
      // Group all literal keys by UTF-8 byte length -> first byte -> list of { key, armIdx }
      const byLen = new Map<number, Array<{ key: string; byteLen: number; firstByte: number; armIdx: number }>>();
      for (let ai = 0; ai < multiStrArms.length; ai++) {
        for (const key of multiStrArms[ai].keys) {
          const buf = Buffer.from(key, "utf8");
          let arr = byLen.get(buf.length);
          if (!arr) { arr = []; byLen.set(buf.length, arr); }
          arr.push({ key, byteLen: buf.length, firstByte: buf.length > 0 ? buf[0] : -1, armIdx: ai });
        }
      }

      const lenEntries = Array.from(byLen.entries());
      const lenLbls = lenEntries.map(([len]) => this.freshLabel(`msw_l${len}`));
      const lenCases = lenEntries.map(([len], i) => `i32 ${len}, label %${lenLbls[i]}`).join(" ");
      this.emitTerm(`switch i32 ${slen}, label %${defLbl} [ ${lenCases} ]`);

      for (let li = 0; li < lenEntries.length; li++) {
        const [len, items] = lenEntries[li];
        this.label(lenLbls[li]);
        if (len === 0) {
          this.emitTerm(`br label %${armLbls[items[0].armIdx]}`);
          continue;
        }
        const b0 = this.fresh("msw_b0");
        this.emit(`${b0} = load i8, ptr ${sptr}, align 1`);
        const byFirst = new Map<number, typeof items>();
        for (const it of items) {
          let g = byFirst.get(it.firstByte);
          if (!g) { g = []; byFirst.set(it.firstByte, g); }
          g.push(it);
        }
        const fbEntries = Array.from(byFirst.entries());
        const fbLbls = fbEntries.map(([fb]) => this.freshLabel(`msw_f${len}_${fb}`));
        const fbCases = fbEntries.map(([fb], i) => `i8 ${fb}, label %${fbLbls[i]}`).join(" ");
        this.emitTerm(`switch i8 ${b0}, label %${defLbl} [ ${fbCases} ]`);

        for (let fi = 0; fi < fbEntries.length; fi++) {
          const [, group] = fbEntries[fi];
          this.label(fbLbls[fi]);
          if (len === 1) {
            this.emitTerm(`br label %${armLbls[group[0].armIdx]}`);
            continue;
          }
          for (let gi = 0; gi < group.length; gi++) {
            const it = group[gi];
            const nextFail = gi + 1 < group.length ? this.freshLabel("msw_nxt") : defLbl;
            const { sym } = this.strings.intern(it.key);
            const mc = this.fresh("msw_mc");
            const eq = this.fresh("msw_eq");
            const sizeTy = this.ir.isWasm32 ? "i32" : "i64";
            this.emit(`${mc} = call i32 @memcmp(ptr ${sptr}, ptr ${sym}, ${sizeTy} ${len})`);
            this.emit(`${eq} = icmp eq i32 ${mc}, 0`);
            this.emitTerm(`br i1 ${eq}, label %${armLbls[it.armIdx]}, label %${nextFail}`);
            if (gi + 1 < group.length) this.label(nextFail);
          }
        }
      }

      const emitMultiArmBody = (arm: MatchArm) => {
        this.emitMatchArmBodyStmts(arm.body, resSlot);
        if (!this.terminated) this.emitTerm(`br label %${endLbl}`);
      };

      for (let i = 0; i < multiStrArms.length; i++) {
        this.label(armLbls[i]);
        emitMultiArmBody(multiStrArms[i].arm);
      }
      this.label(defLbl);
      if (multiDefArm) emitMultiArmBody(multiDefArm);
      else this.emitTerm(`br label %${endLbl}`);

      this.label(endLbl);
      const out = this.fresh("msw_v");
      this.emit(`${out} = load i64, ptr ${resSlot}, align 8`);
      return out;
    }

    const subj = this.emitExpr(subject);
    const resSlot = this.allocaSlot("i64", "mres_");
    this.emit(`store i64 ${VERIN_NULL}, ptr ${resSlot}, align 8`);
    const endLbl = this.freshLabel("match_end");

    for (const arm of arms) {
      const m = this.emitPatternMatch(subj, arm.pattern);
      const armLbl = this.freshLabel("match_arm");
      const nextLbl = this.freshLabel("match_next");
      this.emitTerm(`br i1 ${m}, label %${armLbl}, label %${nextLbl}`);

      this.label(armLbl);
      if (arm.guard) {
        const g = this.emitBoolExpr(arm.guard);
        const bodyLbl = this.freshLabel("match_body");
        this.emitTerm(`br i1 ${g}, label %${bodyLbl}, label %${nextLbl}`);
        this.label(bodyLbl);
      }
      this.emitMatchArmBodyStmts(arm.body, resSlot);
      if (!this.terminated) this.emitTerm(`br label %${endLbl}`);
      this.label(nextLbl);
    }
    if (!this.terminated) this.emitTerm(`br label %${endLbl}`);
    this.label(endLbl);
    const out = this.fresh("match_v");
    this.emit(`${out} = load i64, ptr ${resSlot}, align 8`);
    return out;
  }

  private emitMatchArmBodyStmts(body: Stmt[], resSlot: string): void {
    for (let i = 0; i < body.length; i++) {
      if (this.terminated) break;
      const st = body[i];
      if (i === body.length - 1 && st.kind === "expr") {
        const v = this.emitExpr(st.expr);
        this.emit(`store i64 ${v}, ptr ${resSlot}, align 8`);
      } else if (i === body.length - 1 && st.kind === "if") {
        const c = this.emitBoolExpr(st.cond);
        const thenLbl = this.freshLabel("mif_then");
        const elseLbl = this.freshLabel("mif_else");
        const joinLbl = this.freshLabel("mif_end");
        this.emitTerm(`br i1 ${c}, label %${thenLbl}, label %${elseLbl}`);
        this.label(thenLbl);
        this.emitMatchArmBodyStmts(st.thenBranch, resSlot);
        if (!this.terminated) this.emitTerm(`br label %${joinLbl}`);
        this.label(elseLbl);
        if (st.elseBranch.length > 0) this.emitMatchArmBodyStmts(st.elseBranch, resSlot);
        if (!this.terminated) this.emitTerm(`br label %${joinLbl}`);
        this.label(joinLbl);
      } else {
        this.emitStmt(st);
      }
    }
  }

  emitStmts(stmts: Stmt[], skipLeadingFuel = false): void {
    let i = 0;
    const isStraightLine = (st: Stmt): boolean =>
      st.kind === "assign" || st.kind === "index_assign" || st.kind === "var" || st.kind === "emit";
    while (i < stmts.length) {
      if (this.terminated) break;
      let run = 1;
      while (i + run < stmts.length && isStraightLine(stmts[i + run - 1]!)) {
        run++;
      }
      const cost = skipLeadingFuel && i === 0 ? run - 1 : run;
      if (cost > 0) this.emitFuel(cost, false);
      for (let k = 0; k < run; k++) {
        if (this.terminated) break;
        this.emitStmt(stmts[i + k]!);
      }
      i += run;
    }
  }

  emitReturnValExpr(expr: Expr): string {
    if (
      this.inUserFn &&
      expr.kind === "call" &&
      expr.args.length === 0 &&
      expr.namedArgs.length === 0 &&
      expr.callee.kind === "prop" &&
      expr.callee.prop === "str" &&
      expr.callee.object.kind === "ident" &&
      this.ownedU8MoveLocals.has(expr.callee.object.name)
    ) {
      const obj = this.emitExpr(expr.callee.object);
      const r = this.fresh("tbmove");
      this.emit(`${r} = call i64 @verin_tbuf_into_str(ptr %m, i64 ${obj})`);
      return r;
    }
    const rv = this.emitExpr(expr);
    if (
      !this.currentFnName.startsWith("__inv_check_") &&
      !this.isFreshNonAliasingExpr(expr) &&
      !(expr.kind === "ident" && this.localSlots.has(expr.name) && !this.currentParamNames.has(expr.name))
    ) {
      this.emitInlineFreezeStruct(rv);
    }
    return rv;
  }

  emitStmt(stmt: Stmt): void {
    switch (stmt.kind) {
      case "assign": {
        if (this.sysEmitter.tryEmitAssign(stmt)) return;
        const simdScalarSlot = this.simdScalarSlots.get(stmt.name);
        if (simdScalarSlot) {
          const vi = getSimdVectorInfo(simdScalarSlot.simdType)!;
          const rhs = this.simdEmitter.emitLane0I64(stmt.value, vi);
          if (stmt.op === "=") {
            this.emit(`store i64 ${rhs}, ptr ${simdScalarSlot.ptr}, align 8`);
          } else {
            const cur = this.fresh("sv0c");
            const upd = this.fresh("sv0u");
            const op = stmt.op === "+=" ? "add" : stmt.op === "-=" ? "sub" : "mul";
            this.emit(`${cur} = load i64, ptr ${simdScalarSlot.ptr}, align 8`);
            this.emit(`${upd} = ${op} i64 ${cur}, ${rhs}`);
            this.emit(`store i64 ${upd}, ptr ${simdScalarSlot.ptr}, align 8`);
          }
          return;
        }
        const simdSlot = this.simdSlots.get(stmt.name);
        if (simdSlot && stmt.op === "=") {
          const sinfo = getSimdTypeInfo(simdSlot.simdType)!;
          const align = sinfo.kind === "vector" ? sinfo.totalBytes : 8;
          const vr = this.simdEmitter.emitSimdExpr(stmt.value, simdSlot.simdType);
          this.emit(`store ${sinfo.llvmVec} ${vr}, ptr ${simdSlot.ptr}, align ${align}`);
          return;
        }
        const sa = this.localStackArrays.get(stmt.name);
        if (sa && stmt.op === "=" && stmt.value.kind === "typed_array") {
          // Rank 12: Zero-init or fill-init stack-allocated fixed array (ZERO arena allocation!)
          if (stmt.value.fillExpr) {
            const fv = this.emitNumExpr(stmt.value.fillExpr);
            const idxSlot = this.allocaSlot("i32", "saf_i_");
            this.emit(`store i32 0, ptr ${idxSlot}, align 4`);
            const hLbl = this.freshLabel("saf_h");
            const bLbl = this.freshLabel("saf_b");
            const eLbl = this.freshLabel("saf_e");
            this.emitTerm(`br label %${hLbl}`);
            this.label(hLbl);
            const ci = this.fresh("saf_c");
            const cmp = this.fresh("saf_cmp");
            this.emit(`${ci} = load i32, ptr ${idxSlot}, align 4`);
            this.emit(`${cmp} = icmp slt i32 ${ci}, ${sa.len}`);
            this.emitTerm(`br i1 ${cmp}, label %${bLbl}, label %${eLbl}`);
            this.label(bLbl);
            const ep = this.fresh("saf_ep");
            this.emit(`${ep} = getelementptr inbounds [${sa.len} x ${sa.irTy}], ptr ${sa.ptr}, i32 0, i32 ${ci}`);
            if (sa.elemType === "f64") {
              this.emit(`store double ${fv}, ptr ${ep}, align 8`);
            } else if (sa.elemType === "f32") {
              const f32v = this.fresh("saf_f32");
              this.emit(`${f32v} = fptrunc double ${fv} to float`);
              this.emit(`store float ${f32v}, ptr ${ep}, align 4`);
            } else if (sa.elemType === "i64" || sa.elemType === "u64") {
              const i64v = this.fresh("saf_i64");
              this.emit(`${i64v} = ${sa.elemType === "u64" ? "fptoui" : "fptosi"} double ${fv} to i64`);
              this.emit(`store i64 ${i64v}, ptr ${ep}, align 8`);
            } else {
              const i64v = this.fresh("saf_i64");
              const tr = this.fresh("saf_tr");
              this.emit(`${i64v} = fptosi double ${fv} to i64`);
              this.emit(`${tr} = trunc i64 ${i64v} to ${sa.irTy}`);
              this.emit(`store ${sa.irTy} ${tr}, ptr ${ep}, align ${sa.align}`);
            }
            const ni = this.fresh("saf_n");
            this.emit(`${ni} = add nsw i32 ${ci}, 1`);
            this.emit(`store i32 ${ni}, ptr ${idxSlot}, align 4`);
            this.emitTerm(`br label %${hLbl}`);
            this.label(eLbl);
          } else {
            const totalBytes = sa.len * sa.align;
            const stackAlign = totalBytes >= 64 ? 64 : totalBytes >= 32 ? 32 : 16;
            if (totalBytes <= 64) {
              this.emit(`store [${sa.len} x ${sa.irTy}] zeroinitializer, ptr ${sa.ptr}, align ${stackAlign}`);
            } else {
              this.emit(`call void @llvm.memset.p0.i64(ptr align ${stackAlign} ${sa.ptr}, i8 0, i64 ${totalBytes}, i1 false)`);
            }
          }
          return;
        }
        if (stmt.op === "=" && this.constRodataLists.has(stmt.name)) {
          return;
        }
        const loc = this.localSlots.get(stmt.name);
        if (loc) {
          if (loc.ty === "u32") {
            if (stmt.op === "=") {
              const u = this.emitExprAsU32(stmt.value);
              this.emit(`store i32 ${u}, ptr ${loc.ptr}, align 4`);
            } else {
              const cur = this.fresh("uc");
              const rhs = this.emitExprAsU32(stmt.value);
              const nxt = this.fresh("un");
              this.emit(`${cur} = load i32, ptr ${loc.ptr}, align 4`);
              this.emit(`${nxt} = ${stmt.op === "+=" ? "add" : "sub"} i32 ${cur}, ${rhs}`);
              this.emit(`store i32 ${nxt}, ptr ${loc.ptr}, align 4`);
            }
          } else if (loc.ty === "i64") {
            if (stmt.op === "=") {
              const v = this.emitI64Expr(stmt.value);
              this.emit(`store i64 ${v}, ptr ${loc.ptr}, align 8`);
            } else {
              const cur = this.fresh("ic");
              const rhs = this.emitI64Expr(stmt.value);
              const nxt = this.fresh("in");
              this.emit(`${cur} = load i64, ptr ${loc.ptr}, align 8`);
              const nuw =
                stmt.op === "+=" &&
                isOptBetEnabled("nonneg_i64_unsigned_cmp", true) &&
                this.localNonNegI64.has(stmt.name) &&
                this.isNonNegI64Expr(stmt.value);
              this.emit(`${nxt} = ${stmt.op === "+=" ? (nuw ? "add nuw nsw" : "add nsw") : "sub nsw"} i64 ${cur}, ${rhs}`);
              this.emit(`store i64 ${nxt}, ptr ${loc.ptr}, align 8`);
            }
          } else if (loc.ty === "f64") {
            if (stmt.op === "=") {
              const d = this.emitNumExpr(stmt.value);
              this.emit(`store double ${d}, ptr ${loc.ptr}, align 8`);
            } else {
              const cur = this.fresh("c");
              const rhs = this.emitNumExpr(stmt.value);
              const nxt = this.fresh("n");
              this.emit(`${cur} = load double, ptr ${loc.ptr}, align 8`);
              const fmf = this.inFastVecLoop ? " reassoc contract" : "";
              this.emit(`${nxt} = ${stmt.op === "+=" ? "fadd" : "fsub"}${fmf} double ${cur}, ${rhs}`);
              this.emit(`store double ${nxt}, ptr ${loc.ptr}, align 8`);
            }
          } else if (loc.ty === "i1") {
            const b = this.emitBoolExpr(stmt.value);
            this.emit(`store i1 ${b}, ptr ${loc.ptr}, align 1`);
          } else if (loc.ty === "sval" && loc.structName) {
            const sLayout = this.scalarStructs.get(loc.structName)!;
            const sv = this.emitScalarStructExpr(stmt.value, loc.structName);
            this.emit(`store ${sLayout.llTypeName} ${sv}, ptr ${loc.ptr}, align 8`);
          } else {
            if (stmt.op === "=") {
              // Cycle 21: 3-register unboxed list builder (`ptr, len, cap`) + stack inline buffer for non-escaping stacks!
              const lb = this.localListBuilders.get(stmt.name);
              if (lb) {
                if (stmt.value.kind === "list" && stmt.value.items.length === 0) {
                  this.emit(`store i32 0, ptr ${lb.lenSlot}, align 4`);
                  return;
                }
                if (
                  stmt.value.kind === "call" &&
                  this.isNonCapMethodCall(stmt.value) &&
                  stmt.value.callee.prop === "slice" &&
                  stmt.value.callee.object.kind === "ident" &&
                  stmt.value.callee.object.name === stmt.name &&
                  stmt.value.args.length === 2 &&
                  stmt.value.args[0].kind === "int" &&
                  stmt.value.args[0].value === 0 &&
                  stmt.value.args[1].kind === "binary" &&
                  stmt.value.args[1].op === "-" &&
                  stmt.value.args[1].left.kind === "prop" &&
                  stmt.value.args[1].left.prop === "len" &&
                  stmt.value.args[1].left.object.kind === "ident" &&
                  stmt.value.args[1].left.object.name === stmt.name &&
                  stmt.value.args[1].right.kind === "int" &&
                  stmt.value.args[1].right.value === 1
                ) {
                  const l = this.fresh("lbp_l");
                  const nz = this.fresh("lbp_nz");
                  const dm = this.fresh("lbp_d");
                  const nl = this.fresh("lbp_nl");
                  this.emit(`${l} = load i32, ptr ${lb.lenSlot}, align 4`);
                  this.emit(`${nz} = icmp sgt i32 ${l}, 0`);
                  this.emit(`${dm} = sub i32 ${l}, 1`);
                  this.emit(`${nl} = select i1 ${nz}, i32 ${dm}, i32 0`);
                  this.emit(`store i32 ${nl}, ptr ${lb.lenSlot}, align 4`);
                  return;
                }
                if (
                  stmt.value.kind === "list" &&
                  stmt.value.items.length >= 2 &&
                  stmt.value.items[0].kind === "spread" &&
                  stmt.value.items[0].expr.kind === "ident" &&
                  stmt.value.items[0].expr.name === stmt.name &&
                  stmt.value.items.slice(1).every((it) => it.kind !== "spread")
                ) {
                  const addItems = stmt.value.items.slice(1).map((it) => this.emitExpr(it as Expr));
                  const k = addItems.length;
                  const l = this.fresh("lba_l");
                  const c = this.fresh("lba_c");
                  const need = this.fresh("lba_need");
                  const ov = this.fresh("lba_ov");
                  const expOv = this.fresh("lba_eov");
                  const growLbl = this.freshLabel("lba_grow");
                  const contLbl = this.freshLabel("lba_cont");
                  this.emit(`${l} = load i32, ptr ${lb.lenSlot}, align 4`);
                  this.emit(`${c} = load i32, ptr ${lb.capSlot}, align 4`);
                  this.emit(`${need} = add i32 ${l}, ${k}`);
                  this.emit(`${ov} = icmp ugt i32 ${need}, ${c}`);
                  this.emit(`${expOv} = call i1 @llvm.expect.i1(i1 ${ov}, i1 false)`);
                  this.emitTerm(`br i1 ${expOv}, label %${growLbl}, label %${contLbl}`);
                  this.label(growLbl);
                  const oldP = this.fresh("lba_op");
                  const newP = this.fresh("lba_np");
                  this.emit(`${oldP} = load ptr, ptr ${lb.ptrSlot}, align 8`);
                  this.emit(`${newP} = call ptr @verin_lbuf_grow(ptr %m, ptr ${oldP}, i32 ${l}, i32 ${need}, ptr ${lb.capSlot}) cold`);
                  this.emit(`store ptr ${newP}, ptr ${lb.ptrSlot}, align 8`);
                  this.emitTerm(`br label %${contLbl}`);
                  this.label(contLbl);
                  const p = this.fresh("lba_p");
                  this.emit(`${p} = load ptr, ptr ${lb.ptrSlot}, align 8`);
                  for (let j = 0; j < k; j++) {
                    const idxReg = j === 0 ? l : (() => { const r = this.fresh("lba_i"); this.emit(`${r} = add i32 ${l}, ${j}`); return r; })();
                    const ep = this.fresh("lba_ep");
                    this.emit(`${ep} = getelementptr inbounds i64, ptr ${p}, i32 ${idxReg}`);
                    this.emit(`store i64 ${addItems[j]}, ptr ${ep}, align 8`);
                  }
                  this.emit(`store i32 ${need}, ptr ${lb.lenSlot}, align 4`);
                  return;
                }
              }
              // O(1) CoW in-place local list pop for `xs = xs.slice(0, xs.len - 1)`!
              if (
                isOptBetEnabled("list_pop_and_split_len", true) &&
                !this.aliasedLocals.has(stmt.name) &&
                stmt.value.kind === "call" &&
                this.isNonCapMethodCall(stmt.value) &&
                stmt.value.callee.prop === "slice" &&
                stmt.value.callee.object.kind === "ident" &&
                stmt.value.callee.object.name === stmt.name &&
                stmt.value.args.length === 2 &&
                stmt.value.args[0].kind === "int" &&
                stmt.value.args[0].value === 0 &&
                stmt.value.args[1].kind === "binary" &&
                stmt.value.args[1].op === "-" &&
                stmt.value.args[1].left.kind === "prop" &&
                stmt.value.args[1].left.prop === "len" &&
                stmt.value.args[1].left.object.kind === "ident" &&
                stmt.value.args[1].left.object.name === stmt.name &&
                stmt.value.args[1].right.kind === "int" &&
                stmt.value.args[1].right.value === 1
              ) {
                const cur = this.fresh("lpc");
                const nxt = this.fresh("lpp");
                this.emit(`${cur} = load i64, ptr ${loc.ptr}, align 8`);
                this.emit(`${nxt} = call i64 @verin_list_pop_local(ptr %m, i64 ${cur})`);
                this.emit(`store i64 ${nxt}, ptr ${loc.ptr}, align 8`);
                return;
              }
              // O(1) CoW in-place local list append for `xs = [...xs, a, ...]`!
              if (
                !this.aliasedLocals.has(stmt.name) &&
                stmt.value.kind === "list" &&
                stmt.value.items.length >= 2 &&
                stmt.value.items[0].kind === "spread" &&
                stmt.value.items[0].expr.kind === "ident" &&
                stmt.value.items[0].expr.name === stmt.name &&
                stmt.value.items.slice(1).every((it) => it.kind !== "spread")
              ) {
                let cur = this.fresh("lc");
                this.emit(`${cur} = load i64, ptr ${loc.ptr}, align 8`);
                for (let k = 1; k < stmt.value.items.length; k++) {
                  const it = this.emitExpr(stmt.value.items[k]);
                  const nxt = this.fresh("lp");
                  this.emit(`${nxt} = call i64 @verin_list_append_local(ptr %m, i64 ${cur}, i64 ${it})`);
                  cur = nxt;
                }
                this.emit(`store i64 ${cur}, ptr ${loc.ptr}, align 8`);
                return;
              }
              // Cycle 16: 3-register unboxed string builder (`ptr, len, cap, asc`) for non-escaping loop accumulators!
              const sb = this.localStrBuilders.get(stmt.name);
              if (sb) {
                if (
                  stmt.value.kind === "string" &&
                  (stmt.value.parts.length === 0 ||
                    (stmt.value.parts.length === 1 && stmt.value.parts[0].kind === "text" && stmt.value.parts[0].value === ""))
                ) {
                  this.emit(`store i32 0, ptr ${sb.lenSlot}, align 4`);
                  this.emit(`store i8 1, ptr ${sb.ascSlot}, align 1`);
                  return;
                }
                if (stmt.value.kind === "binary" && stmt.value.op === "+") {
                  const parts: Expr[] = [];
                  let node: Expr = stmt.value;
                  while (node.kind === "binary" && node.op === "+") {
                    parts.push(node.right);
                    node = node.left;
                  }
                  if (node.kind === "ident" && node.name === stmt.name && parts.length > 0) {
                    parts.reverse();
                    const emitPartByteI32 = (p: Expr): { reg: string; knownAscii: boolean } | null => {
                      const litByte = LlvmFnBuilder.getAsciiSingleByte(p);
                      if (litByte !== null) return { reg: String(litByte), knownAscii: true };
                      const sl1 = LlvmFnBuilder.matchSingleByteSlice(p);
                      if (sl1) {
                        const reg =
                          isOptBetEnabled("zext_len_and_i64_str_bounds", true) && this.isKnownI64Expr(sl1.start)
                            ? this.emitStrByteFromI64(sl1.obj, this.emitI64Expr(sl1.start))
                            : this.emitStrByteI32(sl1.obj, this.emitI32Expr(sl1.start));
                        return { reg, knownAscii: false };
                      }
                      return null;
                    };
                    const isSingleBytePart = (p: Expr): boolean =>
                      LlvmFnBuilder.getAsciiSingleByte(p) !== null || LlvmFnBuilder.matchSingleByteSlice(p) !== null;
                    const emitEnsureCap = (lenReg: string, addBytes: number) => {
                      const cap = this.fresh("sbu_cap");
                      const need = this.fresh("sbu_need");
                      const oob = this.fresh("sbu_oob");
                      const eoob = this.fresh("sbu_eoob");
                      const growLbl = this.freshLabel("sbu_grow");
                      const okLbl = this.freshLabel("sbu_ok");
                      this.emit(`${cap} = load i32, ptr ${sb.capSlot}, align 4`);
                      this.emit(`${need} = add nuw nsw i32 ${lenReg}, ${addBytes + 1}`);
                      this.emit(`${oob} = icmp ugt i32 ${need}, ${cap}`);
                      this.emit(`${eoob} = call i1 @llvm.expect.i1(i1 ${oob}, i1 false)`);
                      this.emitTerm(`br i1 ${eoob}, label %${growLbl}, label %${okLbl}`);
                      this.label(growLbl);
                      const oldP = this.fresh("sbu_op");
                      const newP = this.fresh("sbu_np");
                      this.emit(`${oldP} = load ptr, ptr ${sb.ptrSlot}, align 8`);
                      this.emit(`${newP} = call ptr @verin_sbuf_grow(ptr %m, ptr ${oldP}, i32 ${lenReg}, i32 ${need}, ptr ${sb.capSlot}) cold`);
                      this.emit(`store ptr ${newP}, ptr ${sb.ptrSlot}, align 8`);
                      this.emitTerm(`br label %${okLbl}`);
                      this.label(okLbl);
                    };
                    const emitByteBatch = (bytes: Array<{ reg: string; knownAscii: boolean }>) => {
                      // Guard against negative (-1 OOB) charCode only for non-constant dynamic bytes
                      const dynBytes = bytes.filter((b) => !b.knownAscii);
                      let skipDoneLbl: string | null = null;
                      if (dynBytes.length === 1 && bytes.length === 1) {
                        const valid = this.fresh("sbu_v");
                        const evalid = this.fresh("sbu_ev");
                        const bodyLbl = this.freshLabel("sbu_b");
                        skipDoneLbl = this.freshLabel("sbu_skip");
                        this.emit(`${valid} = icmp sge i32 ${dynBytes[0].reg}, 0`);
                        this.emit(`${evalid} = call i1 @llvm.expect.i1(i1 ${valid}, i1 true)`);
                        this.emitTerm(`br i1 ${evalid}, label %${bodyLbl}, label %${skipDoneLbl}`);
                        this.label(bodyLbl);
                      }
                      const len = this.fresh("sbu_len");
                      this.emit(`${len} = load i32, ptr ${sb.lenSlot}, align 4`);
                      emitEnsureCap(len, bytes.length);
                      const ptr = this.fresh("sbu_p");
                      const len64 = this.fresh("sbu_l64");
                      this.emit(`${ptr} = load ptr, ptr ${sb.ptrSlot}, align 8`);
                      this.emit(`${len64} = zext i32 ${len} to i64`);
                      for (let bi = 0; bi < bytes.length; bi++) {
                        const off = bi === 0 ? len64 : this.fresh("sbu_off");
                        if (bi > 0) this.emit(`${off} = add nuw nsw i64 ${len64}, ${bi}`);
                        const ep = this.fresh("sbu_ep");
                        const b8 = this.fresh("sbu_b8");
                        this.emit(`${ep} = getelementptr inbounds nuw i8, ptr ${ptr}, i64 ${off}`);
                        this.emit(`${b8} = trunc i32 ${bytes[bi].reg} to i8`);
                        this.emit(`store i8 ${b8}, ptr ${ep}, align 1`);
                        if (!bytes[bi].knownAscii) {
                          const hi = this.fresh("sbu_hi");
                          const ehi = this.fresh("sbu_ehi");
                          const nonAscLbl = this.freshLabel("sbu_na");
                          const ascDoneLbl = this.freshLabel("sbu_ad");
                          this.emit(`${hi} = icmp uge i32 ${bytes[bi].reg}, 128`);
                          this.emit(`${ehi} = call i1 @llvm.expect.i1(i1 ${hi}, i1 false)`);
                          this.emitTerm(`br i1 ${ehi}, label %${nonAscLbl}, label %${ascDoneLbl}`);
                          this.label(nonAscLbl);
                          this.emit(`store i8 0, ptr ${sb.ascSlot}, align 1`);
                          this.emitTerm(`br label %${ascDoneLbl}`);
                          this.label(ascDoneLbl);
                        }
                      }
                      const nlen = this.fresh("sbu_nl");
                      this.emit(`${nlen} = add nuw nsw i32 ${len}, ${bytes.length}`);
                      this.emit(`store i32 ${nlen}, ptr ${sb.lenSlot}, align 4`);
                      if (skipDoneLbl) {
                        this.emitTerm(`br label %${skipDoneLbl}`);
                        this.label(skipDoneLbl);
                      }
                    };
                    for (let pi = 0; pi < parts.length; pi++) {
                      const part = parts[pi];
                      if (
                        part.kind === "string" &&
                        (part.parts.length === 0 || (part.parts.length === 1 && part.parts[0].kind === "text" && part.parts[0].value === ""))
                      ) {
                        continue;
                      }
                      if (pi + 2 < parts.length && isSingleBytePart(parts[pi]) && isSingleBytePart(parts[pi + 1]) && isSingleBytePart(parts[pi + 2])) {
                        const b0 = emitPartByteI32(parts[pi])!;
                        const b1 = emitPartByteI32(parts[pi + 1])!;
                        const b2 = emitPartByteI32(parts[pi + 2])!;
                        emitByteBatch([b0, b1, b2]);
                        pi += 2;
                        continue;
                      }
                      if (pi + 1 < parts.length && isSingleBytePart(parts[pi]) && isSingleBytePart(parts[pi + 1])) {
                        const b0 = emitPartByteI32(parts[pi])!;
                        const b1 = emitPartByteI32(parts[pi + 1])!;
                        emitByteBatch([b0, b1]);
                        pi += 1;
                        continue;
                      }
                      const b0 = emitPartByteI32(part);
                      if (b0 !== null) {
                        emitByteBatch([b0]);
                        continue;
                      }
                      // Direct builder-to-builder append (`out = out + cur`) with zero VerinStr boxing!
                      if (part.kind === "ident" && this.localStrBuilders.has(part.name) && part.name !== stmt.name) {
                        const srcSb = this.localStrBuilders.get(part.name)!;
                        const dstP = this.fresh("sbb_dp");
                        const srcP = this.fresh("sbb_sp");
                        const srcL = this.fresh("sbb_sl");
                        const newP = this.fresh("sbb_np");
                        const dA = this.fresh("sbb_da");
                        const sA = this.fresh("sbb_sa");
                        const nA = this.fresh("sbb_na");
                        this.emit(`${dstP} = load ptr, ptr ${sb.ptrSlot}, align 8`);
                        this.emit(`${srcP} = load ptr, ptr ${srcSb.ptrSlot}, align 8`);
                        this.emit(`${srcL} = load i32, ptr ${srcSb.lenSlot}, align 4`);
                        this.emit(`${newP} = call ptr @verin_sbuf_append_raw(ptr %m, ptr ${dstP}, ptr ${sb.lenSlot}, ptr ${sb.capSlot}, ptr ${srcP}, i32 ${srcL})`);
                        this.emit(`store ptr ${newP}, ptr ${sb.ptrSlot}, align 8`);
                        this.emit(`${dA} = load i8, ptr ${sb.ascSlot}, align 1`);
                        this.emit(`${sA} = load i8, ptr ${srcSb.ascSlot}, align 1`);
                        this.emit(`${nA} = and i8 ${dA}, ${sA}`);
                        this.emit(`store i8 ${nA}, ptr ${sb.ascSlot}, align 1`);
                        continue;
                      }
                      // Direct slice append (`out = out + line.slice(a, b)`)
                      if (
                        part.kind === "call" &&
                        this.isNonCapMethodCall(part) &&
                        part.callee.prop === "slice" &&
                        (part.args.length === 1 || part.args.length === 2)
                      ) {
                        const src = this.emitExpr(part.callee.object);
                        const st = this.emitI32Expr(part.args[0]);
                        const en = part.args.length === 2 ? this.emitI32Expr(part.args[1]) : "2147483647";
                        const dstP = this.fresh("sbs_dp");
                        const newP = this.fresh("sbs_np");
                        this.emit(`${dstP} = load ptr, ptr ${sb.ptrSlot}, align 8`);
                        this.emit(`${newP} = call ptr @verin_sbuf_append_slice(ptr %m, ptr ${dstP}, ptr ${sb.lenSlot}, ptr ${sb.capSlot}, ptr ${sb.ascSlot}, i64 ${src}, i32 ${st}, i32 ${en})`);
                        this.emit(`store ptr ${newP}, ptr ${sb.ptrSlot}, align 8`);
                        continue;
                      }
                      const rhs = this.emitExpr(part);
                      const dstP = this.fresh("sbv_dp");
                      const newP = this.fresh("sbv_np");
                      this.emit(`${dstP} = load ptr, ptr ${sb.ptrSlot}, align 8`);
                      this.emit(`${newP} = call ptr @verin_sbuf_append_val(ptr %m, ptr ${dstP}, ptr ${sb.lenSlot}, ptr ${sb.capSlot}, ptr ${sb.ascSlot}, i64 ${rhs})`);
                      this.emit(`store ptr ${newP}, ptr ${sb.ptrSlot}, align 8`);
                    }
                    return;
                  }
                }
              }
              // O(1) amortized in-place arena string builder for unaliased `s = s + e1 + e2 + ...`!
              if (!this.aliasedLocals.has(stmt.name) && stmt.value.kind === "binary" && stmt.value.op === "+") {
                if (isOptBetEnabled("chained_str_append", true)) {
                  const parts: Expr[] = [];
                  let node: Expr = stmt.value;
                  while (node.kind === "binary" && node.op === "+") {
                    parts.push(node.right);
                    node = node.left;
                  }
                  if (node.kind === "ident" && node.name === stmt.name && parts.length > 0) {
                    parts.reverse();
                    let cur = this.fresh("sc");
                    this.emit(`${cur} = load i64, ptr ${loc.ptr}, align 8`);
                    const emitPartByteI32 = (p: Expr): string | null => {
                      const litByte = LlvmFnBuilder.getAsciiSingleByte(p);
                      if (litByte !== null) return String(litByte);
                      const sl1 = LlvmFnBuilder.matchSingleByteSlice(p);
                      if (sl1) {
                        if (isOptBetEnabled("zext_len_and_i64_str_bounds", true) && this.isKnownI64Expr(sl1.start)) {
                          return this.emitStrByteFromI64(sl1.obj, this.emitI64Expr(sl1.start));
                        }
                        const pos = this.emitI32Expr(sl1.start);
                        return this.emitStrByteI32(sl1.obj, pos);
                      }
                      return null;
                    };
                    const isSingleBytePart = (p: Expr): boolean =>
                      LlvmFnBuilder.getAsciiSingleByte(p) !== null || LlvmFnBuilder.matchSingleByteSlice(p) !== null;
                    const coalesceBytes = isOptBetEnabled("coalesce_str_append_bytes", true);
                    for (let pi = 0; pi < parts.length; pi++) {
                      const part = parts[pi];
                      if (
                        isOptBetEnabled("str_append_slice_and_noop", true) &&
                        part.kind === "string" &&
                        (part.parts.length === 0 || (part.parts.length === 1 && part.parts[0].kind === "text" && part.parts[0].value === ""))
                      ) {
                        continue;
                      }
                      if (coalesceBytes && pi + 2 < parts.length && isSingleBytePart(parts[pi]) && isSingleBytePart(parts[pi + 1]) && isSingleBytePart(parts[pi + 2])) {
                        const b0 = emitPartByteI32(parts[pi])!;
                        const b1 = emitPartByteI32(parts[pi + 1])!;
                        const b2 = emitPartByteI32(parts[pi + 2])!;
                        const nxt = this.fresh("sb3");
                        this.emit(`${nxt} = call i64 @verin_str_append_bytes3(ptr %m, i64 ${cur}, i32 ${b0}, i32 ${b1}, i32 ${b2})`);
                        cur = nxt;
                        pi += 2;
                        continue;
                      }
                      if (coalesceBytes && pi + 1 < parts.length && isSingleBytePart(parts[pi]) && isSingleBytePart(parts[pi + 1])) {
                        const b0 = emitPartByteI32(parts[pi])!;
                        const b1 = emitPartByteI32(parts[pi + 1])!;
                        const nxt = this.fresh("sb2");
                        this.emit(`${nxt} = call i64 @verin_str_append_bytes2(ptr %m, i64 ${cur}, i32 ${b0}, i32 ${b1})`);
                        cur = nxt;
                        pi += 1;
                        continue;
                      }
                      const b0 = emitPartByteI32(part);
                      if (b0 !== null) {
                        const nxt = this.fresh("sb");
                        this.emit(`${nxt} = call i64 @verin_str_append_byte(ptr %m, i64 ${cur}, i32 ${b0})`);
                        cur = nxt;
                        continue;
                      }
                      if (
                        isOptBetEnabled("str_append_slice_and_noop", true) &&
                        part.kind === "call" &&
                        this.isNonCapMethodCall(part) &&
                        part.callee.prop === "slice" &&
                        (part.args.length === 1 || part.args.length === 2)
                      ) {
                        const src = this.emitExpr(part.callee.object);
                        const st = this.emitI32Expr(part.args[0]);
                        const en = part.args.length === 2 ? this.emitI32Expr(part.args[1]) : "2147483647";
                        const nxt = this.fresh("sas");
                        this.emit(`${nxt} = call i64 @verin_str_append_slice(ptr %m, i64 ${cur}, i64 ${src}, i32 ${st}, i32 ${en})`);
                        cur = nxt;
                        continue;
                      }
                      const rhs = this.emitExpr(part);
                      const nxt = this.fresh("sp");
                      this.emit(`${nxt} = call i64 @verin_str_append_local(ptr %m, i64 ${cur}, i64 ${rhs})`);
                      cur = nxt;
                    }
                    this.emit(`store i64 ${cur}, ptr ${loc.ptr}, align 8`);
                    return;
                  }
                } else if (stmt.value.left.kind === "ident" && stmt.value.left.name === stmt.name) {
                  const cur = this.fresh("sc");
                  this.emit(`${cur} = load i64, ptr ${loc.ptr}, align 8`);
                  const rhs = this.emitExpr(stmt.value.right);
                  const nxt = this.fresh("sp");
                  this.emit(`${nxt} = call i64 @verin_str_append_local(ptr %m, i64 ${cur}, i64 ${rhs})`);
                  this.emit(`store i64 ${nxt}, ptr ${loc.ptr}, align 8`);
                  return;
                }
              }
              const emitHltInit = (valReg: string) => {
                const hlt = this.hoistedLocalTbufs.get(stmt.name);
                if (!hlt) return;
                const raw = this.fresh("hlt_raw");
                const bp = this.fresh("hlt_bp");
                const lp = this.fresh("hlt_lp");
                const lv = this.fresh("hlt_lv");
                const dp = this.fresh("hlt_dp");
                const dv = this.fresh("hlt_dv");
                const lenMd = isOptBetEnabled("str_len_nonneg_range", true) ? ", !range !0" : "";
                this.emit(`${raw} = and i64 ${valReg}, 281474976710655`);
                this.emit(`${bp} = inttoptr i64 ${raw} to ptr`);
                this.emit(`${lp} = getelementptr inbounds %VerinTypedBuf, ptr ${bp}, i32 0, i32 1`);
                this.emit(`${lv} = load i32, ptr ${lp}, align 4${lenMd}`);
                this.emit(`store i32 ${lv}, ptr ${hlt.lenSlot}, align 4`);
                this.emit(`${dp} = getelementptr inbounds %VerinTypedBuf, ptr ${bp}, i32 0, i32 7`);
                this.emit(`${dv} = load ptr, ptr ${dp}, align 8`);
                this.emit(`store ptr ${dv}, ptr ${hlt.dpSlot}, align 8`);
              };
              if (
                this.readOnlyBytesViewLocals.has(stmt.name) &&
                stmt.value.kind === "call" &&
                stmt.value.callee.kind === "ident" &&
                stmt.value.callee.name === "bytes" &&
                stmt.value.args.length === 1 &&
                stmt.value.namedArgs.length === 0
              ) {
                const a0 = this.emitExpr(stmt.value.args[0]!);
                const vw = this.fresh("tbview");
                this.emit(`${vw} = call i64 @verin_tbuf_view_str(ptr %m, i64 ${a0})`);
                this.emit(`store i64 ${vw}, ptr ${loc.ptr}, align 8`);
                emitHltInit(vw);
                return;
              }
              if (
                this.fullOverwriteU8Locals.has(stmt.name) &&
                stmt.value.kind === "typed_array" &&
                stmt.value.elemType === "u8" &&
                !stmt.value.soa &&
                !stmt.value.fillExpr &&
                !stmt.value.capExpr &&
                stmt.value.sizeExpr
              ) {
                const lenI32 = this.emitI32Expr(stmt.value.sizeExpr);
                const un = this.fresh("tbuninit");
                this.emit(`${un} = call i64 @verin_tbuf_new_uninit_u8(ptr %m, i32 ${lenI32}, i32 ${lenI32})`);
                this.emit(`store i64 ${un}, ptr ${loc.ptr}, align 8`);
                emitHltInit(un);
                return;
              }
              // In-place CoW (`rc == 1 && VERIN_STR_ARENA`) struct self-update for `s = s with { f: v }` and `s = __inv_check_S(s with { f: v })`!
              let cowInvFn: string | null = null;
              let cowWith: Extract<Expr, { kind: "struct_with" }> | null = null;
              if (
                stmt.value.kind === "struct_with" &&
                stmt.value.base.kind === "ident" &&
                stmt.value.base.name === stmt.name
              ) {
                cowWith = stmt.value;
              } else if (
                stmt.value.kind === "call" &&
                stmt.value.callee.kind === "ident" &&
                stmt.value.callee.name.startsWith("__inv_check_") &&
                stmt.value.args.length === 1 &&
                stmt.value.args[0]!.kind === "struct_with" &&
                stmt.value.args[0]!.base.kind === "ident" &&
                stmt.value.args[0]!.base.name === stmt.name
              ) {
                cowInvFn = stmt.value.callee.name;
                cowWith = stmt.value.args[0]! as Extract<Expr, { kind: "struct_with" }>;
              }
              if (cowWith) {
                const baseStruct = this.inferStructType(cowWith.base);
                const fm = baseStruct ? this.structFieldIdx.get(baseStruct) : undefined;
                if (baseStruct && fm) {
                  // Evaluate all RHS entry values FIRST (preserving atomic multi-field `with` semantics like `{ x: p.y, y: p.x }`).
                  const evalEntries: Array<{ slotIdx: number; valReg: string }> = [];
                  for (const f of cowWith.entries) {
                    const idx = fm.get(f.key);
                    if (idx === undefined) continue;
                    const vr = this.emitExpr(f.value);
                    if (!this.isFreshNonAliasingExpr(f.value)) this.emitInlineFreezeStruct(vr);
                    evalEntries.push({ slotIdx: idx, valReg: vr });
                  }
                  const curVal = this.fresh("csw_v");
                  this.emit(`${curVal} = load i64, ptr ${loc.ptr}, align 8`);
                  const tag = this.fresh("csw_t");
                  const isSt = this.fresh("csw_is");
                  const expSt = this.fresh("csw_es");
                  const chkLbl = this.freshLabel("csw_chk");
                  const inplLbl = this.freshLabel("csw_inpl");
                  const cloneLbl = this.freshLabel("csw_clone");
                  const doneLbl = this.freshLabel("csw_done");
                  const outSlot = this.allocaSlot("i64", "csw_r_");
                  this.emit(`${tag} = and i64 ${curVal}, -281474976710656`);
                  this.emit(`${isSt} = icmp eq i64 ${tag}, -844424930131968`);
                  this.emit(`${expSt} = call i1 @llvm.expect.i1(i1 ${isSt}, i1 true)`);
                  this.emitTerm(`br i1 ${expSt}, label %${chkLbl}, label %${cloneLbl}`);

                  this.label(chkLbl);
                  const raw0 = this.fresh("csw_r0");
                  const sp0 = this.fresh("csw_p0");
                  const rc0 = this.fresh("csw_rc");
                  const flp0 = this.fresh("csw_flp");
                  const fl0 = this.fresh("csw_fl");
                  const isRc1 = this.fresh("csw_rc1");
                  const isAr = this.fresh("csw_ar");
                  const okAr = this.fresh("csw_oa");
                  const canInpl = this.fresh("csw_ok");
                  const expInpl = this.fresh("csw_eok");
                  this.emit(`${raw0} = and i64 ${curVal}, 281474976710655`);
                  this.emit(`${sp0} = inttoptr i64 ${raw0} to ptr`);
                  this.emit(`${rc0} = load i32, ptr ${sp0}, align 4`);
                  this.emit(`${flp0} = getelementptr inbounds %VerinStructHdr, ptr ${sp0}, i32 0, i32 1`);
                  this.emit(`${fl0} = load i32, ptr ${flp0}, align 4`);
                  this.emit(`${isRc1} = icmp eq i32 ${rc0}, 1`);
                  this.emit(`${isAr} = and i32 ${fl0}, 2`);
                  this.emit(`${okAr} = icmp ne i32 ${isAr}, 0`);
                  this.emit(`${canInpl} = and i1 ${isRc1}, ${okAr}`);
                  this.emit(`${expInpl} = call i1 @llvm.expect.i1(i1 ${canInpl}, i1 true)`);
                  this.emitTerm(`br i1 ${expInpl}, label %${inplLbl}, label %${cloneLbl}`);

                  this.label(inplLbl);
                  const fp0 = this.fresh("csw_f0");
                  this.emit(`${fp0} = getelementptr inbounds %VerinStructHdr, ptr ${sp0}, i32 1`);
                  for (const e of evalEntries) {
                    const fp = this.fresh("csw_fp");
                    this.emit(`${fp} = getelementptr inbounds i64, ptr ${fp0}, i32 ${e.slotIdx}`);
                    this.emit(`store i64 ${e.valReg}, ptr ${fp}, align 8`);
                  }
                  this.emit(`store i64 ${curVal}, ptr ${outSlot}, align 8`);
                  this.emitTerm(`br label %${doneLbl}`);

                  this.label(cloneLbl);
                  const cl = this.fresh("csw_cl");
                  this.emit(`${cl} = call i64 @verin_struct_clone(ptr %m, i64 ${curVal}) cold`);
                  const craw = this.fresh("csw_cr");
                  const csp = this.fresh("csw_cp");
                  const cfp0 = this.fresh("csw_cf0");
                  this.emit(`${craw} = and i64 ${cl}, 281474976710655`);
                  this.emit(`${csp} = inttoptr i64 ${craw} to ptr`);
                  this.emit(`${cfp0} = getelementptr inbounds %VerinStructHdr, ptr ${csp}, i32 1`);
                  for (const e of evalEntries) {
                    const fp = this.fresh("csw_cfp");
                    this.emit(`${fp} = getelementptr inbounds i64, ptr ${cfp0}, i32 ${e.slotIdx}`);
                    this.emit(`store i64 ${e.valReg}, ptr ${fp}, align 8`);
                  }
                  this.emit(`store i64 ${cl}, ptr ${outSlot}, align 8`);
                  this.emitTerm(`br label %${doneLbl}`);

                  this.label(doneLbl);
                  let finalVal = this.fresh("csw_out");
                  this.emit(`${finalVal} = load i64, ptr ${outSlot}, align 8`);
                  if (cowInvFn) {
                    const chkRes = this.fresh("csw_iv");
                    this.emit(`${chkRes} = call fastcc i64 @verin_fn_${sanitizeSym(cowInvFn)}(ptr %m, i64 ${finalVal})`);
                    finalVal = chkRes;
                  }
                  this.emit(`store i64 ${finalVal}, ptr ${loc.ptr}, align 8`);
                  return;
                }
              }
              const v = this.emitExpr(stmt.value);
              if (
                !this.isFreshNonAliasingExpr(stmt.value) &&
                !(stmt.value.kind === "ident" && stmt.value.name === stmt.name)
              ) {
                this.emitInlineFreezeStruct(v);
              }
              this.emit(`store i64 ${v}, ptr ${loc.ptr}, align 8`);
              emitHltInit(v);
            } else {
              const cur = this.fresh("c");
              const rhs = this.emitExpr(stmt.value);
              const nxt = this.fresh("n");
              this.emit(`${cur} = load i64, ptr ${loc.ptr}, align 8`);
              if (stmt.op === "+=" && !this.aliasedLocals.has(stmt.name)) {
                this.emit(`${nxt} = call i64 @verin_str_append_local(ptr %m, i64 ${cur}, i64 ${rhs})`);
              } else {
                const op = stmt.op === "+=" ? BIN_OP_CODES["+"] : BIN_OP_CODES["-"];
                this.emit(`${nxt} = call i64 @verin_bin_op(ptr %m, i32 ${op}, i64 ${cur}, i64 ${rhs})`);
              }
              this.emit(`store i64 ${nxt}, ptr ${loc.ptr}, align 8`);
            }
          }
          return;
        }
        const fld = this.lookupDurable(stmt.name);
        if (fld) {
          const p = this.emitFieldPtr(fld.structFieldIdx);
          if (fld.irType === "f64") {
            if (stmt.op === "=") {
              const d = this.emitNumExpr(stmt.value);
              this.emit(`store double ${d}, ptr ${p}, align 8`);
            } else {
              const cur = this.fresh("c");
              const rhs = this.emitNumExpr(stmt.value);
              const nxt = this.fresh("n");
              this.emit(`${cur} = load double, ptr ${p}, align 8`);
              const fmf = this.inFastVecLoop ? " reassoc contract" : "";
              this.emit(`${nxt} = ${stmt.op === "+=" ? "fadd" : "fsub"}${fmf} double ${cur}, ${rhs}`);
              this.emit(`store double ${nxt}, ptr ${p}, align 8`);
            }
          } else {
            // O(1) in-place CoW fast paths for self-updating durable records & lists!
            if (stmt.op === "=" && this.isNonCapMethodCall(stmt.value)) {
              const calleeObj = stmt.value.callee.object;
              const m = stmt.value.callee.prop;
              if (calleeObj.kind === "ident" && calleeObj.name === stmt.name) {
                if (m === "set" && stmt.value.args.length === 2) {
                  const k = this.emitExpr(stmt.value.args[0]);
                  const v = this.emitExpr(stmt.value.args[1]);
                  this.emit(`call void @verin_rec_set_durable(ptr %m, ptr ${p}, i64 ${k}, i64 ${v})`);
                  return;
                }
                if (m === "del" && stmt.value.args.length === 1) {
                  const k = this.emitExpr(stmt.value.args[0]);
                  this.emit(`call void @verin_rec_del_durable(ptr %m, ptr ${p}, i64 ${k})`);
                  return;
                }
                if (
                  m === "slice" &&
                  stmt.value.args.length === 1 &&
                  stmt.value.args[0].kind === "int" &&
                  stmt.value.args[0].value === 1
                ) {
                  this.emit(`call void @verin_list_slice1_durable(ptr %m, ptr ${p})`);
                  return;
                }
              }
            }
            if (stmt.op === "=") {
              // O(1)/zero-alloc in-place durable `xs = xs | where(. != k)` & `xs = [...(xs | where(. != k)), k]`!
              const remTarget = this.matchWhereNotEq(stmt.value, stmt.name);
              if (remTarget) {
                const tv = this.emitExpr(remTarget);
                this.emit(`call void @verin_list_remove_eq_durable(ptr %m, ptr ${p}, i64 ${tv})`);
                return;
              }
              if (
                stmt.value.kind === "list" &&
                stmt.value.items.length === 2 &&
                stmt.value.items[0].kind === "spread" &&
                stmt.value.items[1].kind !== "spread"
              ) {
                const moveTarget = this.matchWhereNotEq(stmt.value.items[0].expr, stmt.name);
                if (moveTarget && JSON.stringify(moveTarget) === JSON.stringify(stmt.value.items[1])) {
                  const tv = this.emitExpr(moveTarget);
                  this.emit(`call void @verin_list_move_back_durable(ptr %m, ptr ${p}, i64 ${tv})`);
                  return;
                }
                // Zero-malloc sliding window durable `xs = [...xs.slice(1), item]`!
                const sp0 = stmt.value.items[0].expr;
                if (
                  this.isNonCapMethodCall(sp0) &&
                  sp0.callee.prop === "slice" &&
                  sp0.callee.object.kind === "ident" &&
                  sp0.callee.object.name === stmt.name &&
                  sp0.args.length === 1 &&
                  sp0.args[0].kind === "int" &&
                  sp0.args[0].value === 1
                ) {
                  const iv = this.emitExpr(stmt.value.items[1]);
                  this.emit(`call void @verin_list_shift_push_durable(ptr %m, ptr ${p}, i64 ${iv})`);
                  return;
                }
              }
            }
            if (
              stmt.op === "=" &&
              stmt.value.kind === "list" &&
              stmt.value.items.length === 2 &&
              stmt.value.items[0].kind === "spread" &&
              stmt.value.items[0].expr.kind === "ident" &&
              stmt.value.items[0].expr.name === stmt.name &&
              stmt.value.items[1].kind !== "spread"
            ) {
              const item = this.emitExpr(stmt.value.items[1]);
              this.emit(`call void @verin_list_append_durable(ptr %m, ptr ${p}, i64 ${item})`);
              return;
            }

            let valReg: string;
            if (stmt.op === "=") {
              valReg = this.emitExpr(stmt.value);
            } else {
              const cur = this.fresh("c");
              const rhs = this.emitExpr(stmt.value);
              const nxt = this.fresh("n");
              const op = stmt.op === "+=" ? BIN_OP_CODES["+"] : BIN_OP_CODES["-"];
              this.emit(`${cur} = load i64, ptr ${p}, align 8`);
              this.emit(`${nxt} = call i64 @verin_bin_op(ptr %m, i32 ${op}, i64 ${cur}, i64 ${rhs})`);
              valReg = nxt;
            }
            this.emit(`call void @verin_store_durable(ptr %m, ptr ${p}, i64 ${valReg})`);
          }
        }
        return;
      }
      case "index_assign": {
        if (this.sysEmitter.tryEmitIndexAssign(stmt)) return;
        if ((stmt.op === "=" || stmt.op === "+=" || stmt.op === "-=") && stmt.target.kind === "ident") {
          const sa = this.localStackArrays.get(stmt.target.name);
          if (sa) {
            const idx = this.emitI32Expr(stmt.index);
            const useI64 =
              isOptBetEnabled("i64_byte_and_int_tbuf", true) &&
              (LlvmFnBuilder.INT_TBUF_ELEMS.has(sa.elemType) || sa.elemType === "i64" || sa.elemType === "u64") &&
              this.isKnownI64Expr(stmt.value);
            const valReg = useI64 ? this.emitI64Expr(stmt.value) : this.emitNumExpr(stmt.value);
            const inb = this.fresh("sas_ok");
            const inbLbl = this.freshLabel("sas_inb");
            const doneLbl = this.freshLabel("sas_done");
            this.emit(`${inb} = icmp ult i32 ${idx}, ${sa.len}`);
            this.emitTerm(`br i1 ${inb}, label %${inbLbl}, label %${doneLbl}`);
            this.label(inbLbl);
            const ep = this.fresh("sas_ep");
            this.emit(`${ep} = getelementptr inbounds [${sa.len} x ${sa.irTy}], ptr ${sa.ptr}, i32 0, i32 ${idx}`);
            const isComp = stmt.op === "+=" || stmt.op === "-=";
            const intOp = stmt.op === "+=" ? "add" : "sub";
            const fpOp = stmt.op === "+=" ? "fadd" : "fsub";
            if (useI64) {
              if (sa.elemType === "i64" || sa.elemType === "u64") {
                if (isComp) {
                  const old = this.fresh("sas_old");
                  const nxt = this.fresh("sas_nxt");
                  this.emit(`${old} = load i64, ptr ${ep}, align 8`);
                  this.emit(`${nxt} = ${intOp} i64 ${old}, ${valReg}`);
                  this.emit(`store i64 ${nxt}, ptr ${ep}, align 8`);
                } else {
                  this.emit(`store i64 ${valReg}, ptr ${ep}, align 8`);
                }
              } else {
                const tr = this.fresh("sas_tr");
                this.emit(`${tr} = trunc i64 ${valReg} to ${sa.irTy}`);
                if (isComp) {
                  const old = this.fresh("sas_old");
                  const nxt = this.fresh("sas_nxt");
                  this.emit(`${old} = load ${sa.irTy}, ptr ${ep}, align ${sa.align}`);
                  this.emit(`${nxt} = ${intOp} ${sa.irTy} ${old}, ${tr}`);
                  this.emit(`store ${sa.irTy} ${nxt}, ptr ${ep}, align ${sa.align}`);
                } else {
                  this.emit(`store ${sa.irTy} ${tr}, ptr ${ep}, align ${sa.align}`);
                }
              }
            } else if (sa.elemType === "f64") {
              if (isComp) {
                const old = this.fresh("sas_old");
                const nxt = this.fresh("sas_nxt");
                this.emit(`${old} = load double, ptr ${ep}, align 8`);
                this.emit(`${nxt} = ${fpOp} double ${old}, ${valReg}`);
                this.emit(`store double ${nxt}, ptr ${ep}, align 8`);
              } else {
                this.emit(`store double ${valReg}, ptr ${ep}, align 8`);
              }
            } else if (sa.elemType === "f32") {
              const fv = this.fresh("sas_f32");
              this.emit(`${fv} = fptrunc double ${valReg} to float`);
              if (isComp) {
                const old = this.fresh("sas_old");
                const nxt = this.fresh("sas_nxt");
                this.emit(`${old} = load float, ptr ${ep}, align 4`);
                this.emit(`${nxt} = ${fpOp} float ${old}, ${fv}`);
                this.emit(`store float ${nxt}, ptr ${ep}, align 4`);
              } else {
                this.emit(`store float ${fv}, ptr ${ep}, align 4`);
              }
            } else if (sa.elemType === "i64" || sa.elemType === "u64") {
              const iv = this.fresh("sas_i64");
              this.emit(`${iv} = ${sa.elemType === "u64" ? "fptoui" : "fptosi"} double ${valReg} to i64`);
              if (isComp) {
                const old = this.fresh("sas_old");
                const nxt = this.fresh("sas_nxt");
                this.emit(`${old} = load i64, ptr ${ep}, align 8`);
                this.emit(`${nxt} = ${intOp} i64 ${old}, ${iv}`);
                this.emit(`store i64 ${nxt}, ptr ${ep}, align 8`);
              } else {
                this.emit(`store i64 ${iv}, ptr ${ep}, align 8`);
              }
            } else {
              const iv64 = this.fresh("sas_i64");
              const tr = this.fresh("sas_tr");
              this.emit(`${iv64} = fptosi double ${valReg} to i64`);
              this.emit(`${tr} = trunc i64 ${iv64} to ${sa.irTy}`);
              if (isComp) {
                const old = this.fresh("sas_old");
                const nxt = this.fresh("sas_nxt");
                this.emit(`${old} = load ${sa.irTy}, ptr ${ep}, align ${sa.align}`);
                this.emit(`${nxt} = ${intOp} ${sa.irTy} ${old}, ${tr}`);
                this.emit(`store ${sa.irTy} ${nxt}, ptr ${ep}, align ${sa.align}`);
              } else {
                this.emit(`store ${sa.irTy} ${tr}, ptr ${ep}, align ${sa.align}`);
              }
            }
            this.emitTerm(`br label %${doneLbl}`);
            this.label(doneLbl);
            return;
          }
          if (stmt.op === "=") {
          const lb = this.localListBuilders.get(stmt.target.name);
          if (lb) {
            const idx = this.emitI32Expr(stmt.index);
            const val = this.emitExpr(stmt.value);
            const l = this.fresh("lbs_l");
            const inb = this.fresh("lbs_ok");
            const inbLbl = this.freshLabel("lbs_inb");
            const doneLbl = this.freshLabel("lbs_done");
            this.emit(`${l} = load i32, ptr ${lb.lenSlot}, align 4`);
            this.emit(`${inb} = icmp ult i32 ${idx}, ${l}`);
            this.emitTerm(`br i1 ${inb}, label %${inbLbl}, label %${doneLbl}`);
            this.label(inbLbl);
            const p = this.fresh("lbs_p");
            const ep = this.fresh("lbs_ep");
            this.emit(`${p} = load ptr, ptr ${lb.ptrSlot}, align 8`);
            this.emit(`${ep} = getelementptr inbounds i64, ptr ${p}, i32 ${idx}`);
            this.emit(`store i64 ${val}, ptr ${ep}, align 8`);
            this.emitTerm(`br label %${doneLbl}`);
            this.label(doneLbl);
            return;
          }
          }
        }
        // Opt D: If mutating a durable `var` typed array, trigger O(1) CoW check if machine uses `transact`!
        let durableElemType: string | undefined;
        if (stmt.target.kind === "ident" && !this.localSlots.has(stmt.target.name) && this.ir.durableNumArrays.has(stmt.target.name)) {
          const fld = this.lookupDurable(stmt.target.name);
          if (fld) {
            durableElemType = this.ir.durableNumArrays.get(stmt.target.name);
            if (this.ir.hasTransact) {
              const fp = this.emitFieldPtr(fld.structFieldIdx);
              this.emit(`call void @verin_tbuf_cow_durable(ptr %m, ptr ${fp})`);
            }
          }
        }
        const htKey = stmt.target.kind === "ident" ? stmt.target.name : this.resolveSoaCol(stmt.target)?.key;
        const ht = htKey ? this.hoistedLoopTbufs.get(htKey) : undefined;
        const hAff = ht ? this.matchHoistedIterAffine(stmt.index, ht.iterVar) : undefined;
        if (ht && hAff !== undefined && hAff.stride === ht.stride && hAff.off >= ht.minOff && hAff.off <= ht.maxOff && this.isNumeric(stmt.value)) {
          const idx = this.emitI32Expr(stmt.index);
          const irMap: Record<string, { ty: string; align: number; ext: "zext" | "sext" }> = {
            u8: { ty: "i8", align: 1, ext: "zext" }, i8: { ty: "i8", align: 1, ext: "sext" },
            u16: { ty: "i16", align: 2, ext: "zext" }, i16: { ty: "i16", align: 2, ext: "sext" },
            u32: { ty: "i32", align: 4, ext: "zext" }, i32: { ty: "i32", align: 4, ext: "sext" },
          };
          if (ht.elemType === "f64") {
            const ep = this.fresh("htw_ep");
            this.emit(`${ep} = getelementptr inbounds double, ptr ${ht.dpReg}, i32 ${idx}`);
            if (stmt.op === "=") {
              const d = this.emitNumExpr(stmt.value);
              this.emit(`store double ${d}, ptr ${ep}, align 8`);
            } else {
              const cur = this.fresh("htw_c");
              const rhs = this.emitNumExpr(stmt.value);
              const nxt = this.fresh("htw_n");
              this.emit(`${cur} = load double, ptr ${ep}, align 8`);
              const fmf = this.inFastVecLoop ? " reassoc contract" : "";
              this.emit(`${nxt} = ${stmt.op === "+=" ? "fadd" : "fsub"}${fmf} double ${cur}, ${rhs}`);
              this.emit(`store double ${nxt}, ptr ${ep}, align 8`);
            }
            return;
          }
          if (ht.elemType === "f32") {
            const ep = this.fresh("htw_ep");
            this.emit(`${ep} = getelementptr inbounds float, ptr ${ht.dpReg}, i32 ${idx}`);
            if (stmt.op === "=") {
              const d = this.emitNumExpr(stmt.value);
              const f = this.fresh("htw_f");
              this.emit(`${f} = fptrunc double ${d} to float`);
              this.emit(`store float ${f}, ptr ${ep}, align 4`);
            } else {
              const cf = this.fresh("htw_cf");
              const cd = this.fresh("htw_cd");
              const rhs = this.emitNumExpr(stmt.value);
              const nd = this.fresh("htw_nd");
              const nf = this.fresh("htw_nf");
              this.emit(`${cf} = load float, ptr ${ep}, align 4`);
              this.emit(`${cd} = fpext float ${cf} to double`);
              this.emit(`${nd} = ${stmt.op === "+=" ? "fadd" : "fsub"} double ${cd}, ${rhs}`);
              this.emit(`${nf} = fptrunc double ${nd} to float`);
              this.emit(`store float ${nf}, ptr ${ep}, align 4`);
            }
            return;
          }
          if (LlvmFnBuilder.INT_TBUF_ELEMS.has(ht.elemType)) {
            const spec = irMap[ht.elemType] ?? irMap.i32;
            const ep = this.fresh("htw_ep");
            this.emit(`${ep} = getelementptr inbounds ${spec.ty}, ptr ${ht.dpReg}, i32 ${idx}`);
            const useI64 = isOptBetEnabled("i64_byte_and_int_tbuf", true) && this.isKnownI64Expr(stmt.value);
            if (stmt.op === "=") {
              let iv64: string;
              if (useI64) {
                iv64 = this.emitI64Expr(stmt.value);
              } else {
                const d = this.emitNumExpr(stmt.value);
                iv64 = this.fresh("htw_i64");
                this.emit(`${iv64} = fptosi double ${d} to i64`);
              }
              const tr = this.fresh("htw_tr");
              this.emit(`${tr} = trunc i64 ${iv64} to ${spec.ty}`);
              this.emit(`store ${spec.ty} ${tr}, ptr ${ep}, align ${spec.align}`);
            } else {
              const cur = this.fresh("htw_c");
              const cur64 = this.fresh("htw_c64");
              this.emit(`${cur} = load ${spec.ty}, ptr ${ep}, align ${spec.align}`);
              this.emit(`${cur64} = ${spec.ext} ${spec.ty} ${cur} to i64`);
              const rhs64 = useI64
                ? this.emitI64Expr(stmt.value)
                : (() => {
                    const d = this.emitNumExpr(stmt.value);
                    const r = this.fresh("htw_r64");
                    this.emit(`${r} = fptosi double ${d} to i64`);
                    return r;
                  })();
              const nxt = this.fresh("htw_n");
              const tr = this.fresh("htw_tr");
              this.emit(`${nxt} = ${stmt.op === "+=" ? "add" : "sub"} i64 ${cur64}, ${rhs64}`);
              this.emit(`${tr} = trunc i64 ${nxt} to ${spec.ty}`);
              this.emit(`store ${spec.ty} ${tr}, ptr ${ep}, align ${spec.align}`);
            }
            return;
          }
        }
        const knownElem =
          stmt.target.kind === "ident"
            ? (this.localNumArrayElem.get(stmt.target.name) ?? durableElemType)
            : stmt.target.kind === "prop"
              ? this.resolveStructNumArrayField(stmt.target)
              : undefined;
        if (knownElem && this.isNumeric(stmt.value)) {
          const hoisted = this.resolveHoistedTbufPtrLen(stmt.target);
          const obj = hoisted ? "" : this.emitExpr(stmt.target);
          const idx64 = this.emitI64Expr(stmt.index);
          if (
            isOptBetEnabled("i64_byte_and_int_tbuf", true) &&
            this.isKnownI64Expr(stmt.value) &&
            (stmt.op === "="
              ? (LlvmFnBuilder.INT_TBUF_ELEMS.has(knownElem) || knownElem === "i64" || knownElem === "u64")
              : LlvmFnBuilder.INT_TBUF_ELEMS.has(knownElem))
          ) {
            if (stmt.op === "=") {
              const iv = this.emitI64Expr(stmt.value);
              this.emitInlineTbufSetI64(obj, idx64, iv, knownElem, hoisted);
            } else {
              const cur = this.emitInlineTbufGetI64(obj, idx64, knownElem, hoisted);
              const rhs = this.emitI64Expr(stmt.value);
              const nxt = this.fresh("tbai");
              this.emit(`${nxt} = ${stmt.op === "+=" ? "add" : "sub"} i64 ${cur}, ${rhs}`);
              this.emitInlineTbufSetI64(obj, idx64, nxt, knownElem, hoisted);
            }
            return;
          }
          if (stmt.op === "=") {
            const d = this.emitNumExpr(stmt.value);
            this.emitInlineTbufSetF64(obj, idx64, d, knownElem, hoisted);
          } else {
            const cur = this.emitInlineTbufGetF64(obj, idx64, knownElem, hoisted);
            const rhs = this.emitNumExpr(stmt.value);
            const nxt = this.fresh("tba");
            this.emit(`${nxt} = ${stmt.op === "+=" ? "fadd" : "fsub"} double ${cur}, ${rhs}`);
            this.emitInlineTbufSetF64(obj, idx64, nxt, knownElem, hoisted);
          }
          return;
        }
        const obj = this.emitExpr(stmt.target);
        if (stmt.target.kind === "ident" && !this.localSlots.has(stmt.target.name)) {
          const df = this.lookupDurable(stmt.target.name);
          if (df && !df.unboxedF64) {
            const fp = this.emitFieldPtr(df.structFieldIdx);
            const keyVal = this.emitExpr(stmt.index);
            const rhsVal = this.emitExpr(stmt.value);
            const opCode = stmt.op === "=" ? 0 : stmt.op === "+=" ? 1 : 2;
            this.emit(`call void @verin_list_set_durable(ptr %m, ptr ${fp}, i64 ${keyVal}, i32 ${opCode}, i64 ${rhsVal})`);
            return;
          }
        }
        const keyVal = this.emitExpr(stmt.index);
        const rhsVal = this.emitExpr(stmt.value);
        const opCode = stmt.op === "=" ? 0 : stmt.op === "+=" ? 1 : 2;
        const updated = this.fresh("idxset");
        this.emit(`${updated} = call i64 @verin_index_set_dyn(ptr %m, i64 ${obj}, i64 ${keyVal}, i32 ${opCode}, i64 ${rhsVal})`);
        const changed = this.fresh("idxset_chg");
        const wbLbl = this.freshLabel("idxset_wb");
        const doneLbl = this.freshLabel("idxset_done");
        this.emit(`${changed} = icmp ne i64 ${updated}, ${obj}`);
        this.emitTerm(`br i1 ${changed}, label %${wbLbl}, label %${doneLbl}`);
        this.label(wbLbl);
        const storeBack = (target: Expr, valReg: string) => {
          if (target.kind === "ident") {
            const loc = this.localSlots.get(target.name);
            if (loc && loc.ty === "val") {
              this.emit(`store i64 ${valReg}, ptr ${loc.ptr}, align 8`);
              return;
            }
            const fld = this.lookupDurable(target.name);
            if (fld && !fld.unboxedF64) {
              const p = this.emitFieldPtr(fld.structFieldIdx);
              this.emit(`call void @verin_store_durable(ptr %m, ptr ${p}, i64 ${valReg})`);
            }
            return;
          }
          if (target.kind === "index" || target.kind === "prop") {
            const parentObj = this.emitExpr(target.object);
            const parentKey =
              target.kind === "index"
                ? this.emitExpr(target.index)
                : this.emitExpr({ kind: "string", parts: [{ kind: "text", value: target.prop }], span: target.span });
            const nextParent = this.fresh("idxset_p");
            this.emit(`${nextParent} = call i64 @verin_index_set_dyn(ptr %m, i64 ${parentObj}, i64 ${parentKey}, i32 0, i64 ${valReg})`);
            storeBack(target.object, nextParent);
          }
        };
        storeBack(stmt.target, updated);
        this.emitTerm(`br label %${doneLbl}`);
        this.label(doneLbl);
        return;
      }
      case "emit": {
        const { sym, byteLen } = this.strings.intern(stmt.port);
        if (stmt.args.length === 0) {
          this.emit(`call void @verin_emit0(ptr %m, ptr ${sym}, i32 ${byteLen})`);
        } else if (stmt.args.length === 1) {
          const a0 = this.emitExpr(stmt.args[0]);
          this.emit(`call void @verin_emit1(ptr %m, ptr ${sym}, i32 ${byteLen}, i64 ${a0})`);
        } else if (stmt.args.length === 2) {
          const a0 = this.emitExpr(stmt.args[0]);
          const a1 = this.emitExpr(stmt.args[1]);
          this.emit(`call void @verin_emit2(ptr %m, ptr ${sym}, i32 ${byteLen}, i64 ${a0}, i64 ${a1})`);
        } else if (stmt.args.length === 3) {
          const a0 = this.emitExpr(stmt.args[0]);
          const a1 = this.emitExpr(stmt.args[1]);
          const a2 = this.emitExpr(stmt.args[2]);
          this.emit(`call void @verin_emit3(ptr %m, ptr ${sym}, i32 ${byteLen}, i64 ${a0}, i64 ${a1}, i64 ${a2})`);
        } else if (stmt.args.length === 4) {
          const a0 = this.emitExpr(stmt.args[0]);
          const a1 = this.emitExpr(stmt.args[1]);
          const a2 = this.emitExpr(stmt.args[2]);
          const a3 = this.emitExpr(stmt.args[3]);
          this.emit(`call void @verin_emit4(ptr %m, ptr ${sym}, i32 ${byteLen}, i64 ${a0}, i64 ${a1}, i64 ${a2}, i64 ${a3})`);
        } else {
          const argsL = this.fresh("eargs");
          this.emit(`${argsL} = call i64 @verin_list_new(ptr %m)`);
          for (const a of stmt.args) {
            const av = this.emitExpr(a);
            this.emit(`call i64 @verin_list_push(ptr %m, i64 ${argsL}, i64 ${av})`);
          }
          this.emit(`call void @verin_emit_event(ptr %m, ptr ${sym}, i32 ${byteLen}, i64 ${argsL})`);
        }
        return;
      }
      case "transition": {
        const targetId = this.ir.checked.stateIds.get(stmt.target.state)!;
        if (stmt.target.args.length === 0) {
          this.emit(`call void @verin_transition(ptr %m, i32 ${targetId}, i64 ${VERIN_NULL})`);
        } else {
          const argsL = this.fresh("targs");
          this.emit(`${argsL} = call i64 @verin_list_new(ptr %m)`);
          for (const a of stmt.target.args) {
            const av = this.emitExpr(a);
            this.emit(`call i64 @verin_list_push(ptr %m, i64 ${argsL}, i64 ${av})`);
          }
          this.emit(`call void @verin_transition(ptr %m, i32 ${targetId}, i64 ${argsL})`);
        }
        if (this.returnType === "i32") this.emitTerm(`ret i32 1`);
        else if (this.returnType === "void") this.emitTerm(`ret void`);
        return;
      }
      case "return": {
        if (this.sysEmitter.tryEmitExportCReturn(stmt.value)) return;
        if (this.inUserFn) {
          if (this.returnStructName) {
            const sLayout = this.scalarStructs.get(this.returnStructName)!;
            const sv = stmt.value ? this.emitScalarStructExpr(stmt.value, this.returnStructName) : "zeroinitializer";
            this.emitPendingDefers();
            this.emitTerm(`ret ${sLayout.llTypeName} ${sv}`);
            return;
          }
          if (this.returnType.startsWith("simd:")) {
            const rs = this.returnType.slice(5);
            const rinfo = getSimdTypeInfo(rs)!;
            const vr = stmt.value ? this.simdEmitter.emitSimdExpr(stmt.value, rs) : "zeroinitializer";
            this.emitPendingDefers();
            this.emitTerm(`ret ${rinfo.llvmVec} ${vr}`);
            return;
          }
          if (this.returnType === "double") {
            const d = stmt.value ? this.emitNumExpr(stmt.value) : "0.0";
            this.emitPendingDefers();
            this.emitTerm(`ret double ${d}`);
            return;
          }
          if (this.returnType === "i64int") {
            const iv = stmt.value ? this.emitI64Expr(stmt.value) : "0";
            this.emitPendingDefers();
            this.emitTerm(`ret i64 ${iv}`);
            return;
          }
          if (this.returnType === "i1") {
            const b = stmt.value ? this.emitBoolExpr(stmt.value) : "false";
            this.emitPendingDefers();
            this.emitTerm(`ret i1 ${b}`);
            return;
          }
          const val = stmt.value ? this.emitReturnValExpr(stmt.value) : VERIN_NULL;
          this.emitPendingDefers();
          this.emitTerm(`ret i64 ${val}`);
        } else {
          const val = stmt.value ? this.emitExpr(stmt.value) : VERIN_NULL;
          this.emitPendingDefers();
          this.emit(`call void @verin_finish(ptr %m, i32 ${this.defaultDoneId}, i64 ${val})`);
          if (this.returnType === "i32") this.emitTerm(`ret i32 1`);
          else if (this.returnType === "void") this.emitTerm(`ret void`);
        }
        return;
      }
      case "if": {
        // Bet 130 + Bet 144: Inside hoisted fast-vec loops, lower pure scalar or hoisted typed-array
        // `if (cond) { ... }` / `if (cond) { ... } else { ... }` into branchless LLVM `select`
        // so LLVM LoopVectorize emits AVX2 vmaxpd/vpminub/vpmaxsd/vblendvpd!
        if (this.inFastVecLoop && stmt.thenBranch.length === 1 && stmt.elseBranch.length <= 1) {
          const isPureVecExpr = (ex: Expr): boolean => {
            if (this.isPureNumericPipeExpr(ex)) return true;
            if (ex.kind === "index" && ex.index.kind !== "range") {
              const key = ex.object.kind === "ident" ? ex.object.name : this.resolveSoaCol(ex.object)?.key;
              const ht = key ? this.hoistedLoopTbufs.get(key) : undefined;
              const aff = ht ? this.matchHoistedIterAffine(ex.index, ht.iterVar) : undefined;
              return Boolean(ht && aff && aff.stride === ht.stride && aff.off >= ht.minOff && aff.off <= ht.maxOff);
            }
            if (
              ex.kind === "call" &&
              ex.callee.kind === "prop" &&
              ex.callee.prop === "byte" &&
              ex.callee.object.kind === "ident" &&
              ex.args.length === 1 &&
              ex.namedArgs.length === 0
            ) {
              const hs = this.hoistedLoopStrs.get(ex.callee.object.name);
              return Boolean(hs && ex.args[0]!.kind === "ident" && ex.args[0]!.name === hs.iterVar);
            }
            if (ex.kind === "binary") return isPureVecExpr(ex.left) && isPureVecExpr(ex.right);
            if (ex.kind === "unary") return isPureVecExpr(ex.expr);
            return false;
          };
          const t0 = stmt.thenBranch[0]!;
          const e0 = stmt.elseBranch.length === 1 ? stmt.elseBranch[0]! : null;
          // Subcase A: scalar `if (cond) { x =/+=/-= rhs }` or `if (cond) { x = a } else { x = b }`
          if (t0.kind === "assign" && (!e0 || (e0.kind === "assign" && e0.name === t0.name && t0.op === "=" && e0.op === "="))) {
            const loc = this.localSlots.get(t0.name);
            if (
              loc &&
              (loc.ty === "f64" || loc.ty === "i64") &&
              (t0.op === "=" || t0.op === "+=" || t0.op === "-=") &&
              isPureVecExpr(stmt.cond) &&
              isPureVecExpr(t0.value) &&
              (!e0 || isPureVecExpr((e0 as Extract<Stmt, { kind: "assign" }>).value))
            ) {
              const prevBl = this.branchlessPureExpr;
              this.branchlessPureExpr = true;
              const cond = this.emitBoolExpr(stmt.cond);
              this.branchlessPureExpr = prevBl;
              if (loc.ty === "f64") {
                const rhs = this.emitNumExpr(t0.value);
                if (e0) {
                  const erhs = this.emitNumExpr((e0 as Extract<Stmt, { kind: "assign" }>).value);
                  const nxt = this.fresh("ifs_sel");
                  this.emit(`${nxt} = select nnan nsz i1 ${cond}, double ${rhs}, double ${erhs}`);
                  this.emit(`store double ${nxt}, ptr ${loc.ptr}, align 8`);
                } else {
                  const cur = this.fresh("ifs_c");
                  this.emit(`${cur} = load double, ptr ${loc.ptr}, align 8`);
                  if (t0.op === "=") {
                    const nxt = this.fresh("ifs_sel");
                    this.emit(`${nxt} = select nnan nsz i1 ${cond}, double ${rhs}, double ${cur}`);
                    this.emit(`store double ${nxt}, ptr ${loc.ptr}, align 8`);
                  } else {
                    const delta = this.fresh("ifs_d");
                    const nxt = this.fresh("ifs_n");
                    this.emit(`${delta} = select i1 ${cond}, double ${rhs}, double 0.0`);
                    this.emit(`${nxt} = ${t0.op === "+=" ? "fadd" : "fsub"} reassoc contract double ${cur}, ${delta}`);
                    this.emit(`store double ${nxt}, ptr ${loc.ptr}, align 8`);
                  }
                }
              } else {
                const rhs = this.emitI64Expr(t0.value);
                if (e0) {
                  const erhs = this.emitI64Expr((e0 as Extract<Stmt, { kind: "assign" }>).value);
                  const nxt = this.fresh("ifs_isel");
                  this.emit(`${nxt} = select i1 ${cond}, i64 ${rhs}, i64 ${erhs}`);
                  this.emit(`store i64 ${nxt}, ptr ${loc.ptr}, align 8`);
                } else {
                  const cur = this.fresh("ifs_ic");
                  this.emit(`${cur} = load i64, ptr ${loc.ptr}, align 8`);
                  if (t0.op === "=") {
                    const nxt = this.fresh("ifs_isel");
                    this.emit(`${nxt} = select i1 ${cond}, i64 ${rhs}, i64 ${cur}`);
                    this.emit(`store i64 ${nxt}, ptr ${loc.ptr}, align 8`);
                  } else {
                    const delta = this.fresh("ifs_id");
                    const nxt = this.fresh("ifs_in");
                    this.emit(`${delta} = select i1 ${cond}, i64 ${rhs}, i64 0`);
                    this.emit(`${nxt} = ${t0.op === "+=" ? "add" : "sub"} i64 ${cur}, ${delta}`);
                    this.emit(`store i64 ${nxt}, ptr ${loc.ptr}, align 8`);
                  }
                }
              }
              return;
            }
          }
          // Subcase B: hoisted typed-array element store `if (cond) { a[idx] = tVal }` (clamp/ReLU)
          // or `if (cond) { a[idx] = tVal } else { a[idx] = eVal }` (threshold/blend)!
          if (t0.kind === "index_assign" && t0.op === "=" && (!e0 || (e0.kind === "index_assign" && e0.op === "="))) {
            const tKey = t0.target.kind === "ident" ? t0.target.name : this.resolveSoaCol(t0.target)?.key;
            const ht = tKey ? this.hoistedLoopTbufs.get(tKey) : undefined;
            const tAff = ht ? this.matchHoistedIterAffine(t0.index, ht.iterVar) : undefined;
            let sameTarget = Boolean(ht && tAff && tAff.stride === ht.stride && tAff.off >= ht.minOff && tAff.off <= ht.maxOff);
            if (sameTarget && e0 && e0.kind === "index_assign") {
              const eKey = e0.target.kind === "ident" ? e0.target.name : this.resolveSoaCol(e0.target)?.key;
              const eAff = ht ? this.matchHoistedIterAffine(e0.index, ht.iterVar) : undefined;
              sameTarget = Boolean(eKey === tKey && eAff && tAff && eAff.stride === tAff.stride && eAff.off === tAff.off);
            }
            if (
              sameTarget &&
              ht &&
              isPureVecExpr(stmt.cond) &&
              isPureVecExpr(t0.value) &&
              (!e0 || isPureVecExpr((e0 as Extract<Stmt, { kind: "index_assign" }>).value))
            ) {
              const prevBl = this.branchlessPureExpr;
              this.branchlessPureExpr = true;
              const cond = this.emitBoolExpr(stmt.cond);
              this.branchlessPureExpr = prevBl;
              const idx = this.emitI32Expr(t0.index);
              if (ht.elemType === "f64") {
                const ep = this.fresh("ifh_ep");
                this.emit(`${ep} = getelementptr inbounds double, ptr ${ht.dpReg}, i32 ${idx}`);
                const tv = this.emitNumExpr(t0.value);
                const ev = e0
                  ? this.emitNumExpr((e0 as Extract<Stmt, { kind: "index_assign" }>).value)
                  : (() => {
                      const c = this.fresh("ifh_c");
                      this.emit(`${c} = load double, ptr ${ep}, align 8`);
                      return c;
                    })();
                const sel = this.fresh("ifh_sel");
                this.emit(`${sel} = select nnan nsz i1 ${cond}, double ${tv}, double ${ev}`);
                this.emit(`store double ${sel}, ptr ${ep}, align 8`);
                return;
              }
              if (ht.elemType === "f32") {
                const ep = this.fresh("ifh_ep");
                this.emit(`${ep} = getelementptr inbounds float, ptr ${ht.dpReg}, i32 ${idx}`);
                const td = this.emitNumExpr(t0.value);
                const tv = this.fresh("ifh_tf");
                this.emit(`${tv} = fptrunc double ${td} to float`);
                const ev = e0
                  ? (() => {
                      const ed = this.emitNumExpr((e0 as Extract<Stmt, { kind: "index_assign" }>).value);
                      const ef = this.fresh("ifh_ef");
                      this.emit(`${ef} = fptrunc double ${ed} to float`);
                      return ef;
                    })()
                  : (() => {
                      const c = this.fresh("ifh_c");
                      this.emit(`${c} = load float, ptr ${ep}, align 4`);
                      return c;
                    })();
                const sel = this.fresh("ifh_sel");
                this.emit(`${sel} = select nnan nsz i1 ${cond}, float ${tv}, float ${ev}`);
                this.emit(`store float ${sel}, ptr ${ep}, align 4`);
                return;
              }
              if (LlvmFnBuilder.INT_TBUF_ELEMS.has(ht.elemType)) {
                const irMap: Record<string, { ty: string; align: number }> = {
                  u8: { ty: "i8", align: 1 }, i8: { ty: "i8", align: 1 },
                  u16: { ty: "i16", align: 2 }, i16: { ty: "i16", align: 2 },
                  u32: { ty: "i32", align: 4 }, i32: { ty: "i32", align: 4 },
                };
                const spec = irMap[ht.elemType] ?? irMap.i32;
                const ep = this.fresh("ifh_ep");
                this.emit(`${ep} = getelementptr inbounds ${spec.ty}, ptr ${ht.dpReg}, i32 ${idx}`);
                const emitElemVal = (ex: Expr): string => {
                  const iv64 = this.isKnownI64Expr(ex)
                    ? this.emitI64Expr(ex)
                    : (() => {
                        const d = this.emitNumExpr(ex);
                        const r = this.fresh("ifh_i64");
                        this.emit(`${r} = fptosi double ${d} to i64`);
                        return r;
                      })();
                  const tr = this.fresh("ifh_tr");
                  this.emit(`${tr} = trunc i64 ${iv64} to ${spec.ty}`);
                  return tr;
                };
                const tv = emitElemVal(t0.value);
                const ev = e0
                  ? emitElemVal((e0 as Extract<Stmt, { kind: "index_assign" }>).value)
                  : (() => {
                      const c = this.fresh("ifh_c");
                      this.emit(`${c} = load ${spec.ty}, ptr ${ep}, align ${spec.align}`);
                      return c;
                    })();
                const sel = this.fresh("ifh_sel");
                this.emit(`${sel} = select i1 ${cond}, ${spec.ty} ${tv}, ${spec.ty} ${ev}`);
                this.emit(`store ${spec.ty} ${sel}, ptr ${ep}, align ${spec.align}`);
                return;
              }
            }
          }
        }
        const cond = this.emitBoolExpr(stmt.cond);
        const thenLbl = this.freshLabel("if_then");
        const elseLbl = stmt.elseBranch.length > 0 ? this.freshLabel("if_else") : this.freshLabel("if_end");
        const endLbl = stmt.elseBranch.length > 0 ? this.freshLabel("if_end") : elseLbl;
        this.emitTerm(`br i1 ${cond}, label %${thenLbl}, label %${elseLbl}`);
        this.label(thenLbl);
        this.emitStmts(stmt.thenBranch);
        const thenTerm = this.terminated;
        if (!thenTerm) this.emitTerm(`br label %${endLbl}`);
        let elseTerm = false;
        if (stmt.elseBranch.length > 0) {
          this.label(elseLbl);
          this.emitStmts(stmt.elseBranch);
          elseTerm = this.terminated;
          if (!elseTerm) this.emitTerm(`br label %${endLbl}`);
        }
        if (!(thenTerm && elseTerm)) {
          this.label(endLbl);
        }
        return;
      }
      case "break": {
        if (this.loopExitLabels.length > 0) {
          const exitLbl = this.loopExitLabels[this.loopExitLabels.length - 1]!;
          this.emitTerm(`br label %${exitLbl}`);
        }
        return;
      }
      case "continue": {
        if (this.loopContinueLabels.length > 0) {
          const contLbl = this.loopContinueLabels[this.loopContinueLabels.length - 1]!;
          this.emitTerm(`br label %${contLbl}`);
        }
        return;
      }
      case "for": {
        // Lazy zero-alloc `for line in s.lines()` (zero intermediate VerinList, zero-copy slices!)
        if (
          stmt.iterable.kind === "call" &&
          stmt.iterable.callee.kind === "prop" &&
          stmt.iterable.callee.prop === "lines" &&
          stmt.iterable.args.length === 0
        ) {
          const sv = this.emitExpr(stmt.iterable.callee.object);
          const slen = this.emitInlineValLenI32(sv);
          const posSlot = this.allocaSlot("i32", "ll_p_");
          this.emit(`store i32 0, ptr ${posSlot}, align 4`);
          const headLbl = this.freshLabel("ll_head");
          const bodyLbl = this.freshLabel("ll_body");
          const stepLbl = this.freshLabel("ll_step");
          const exitLbl = this.freshLabel("ll_exit");
          this.emitTerm(`br label %${headLbl}`);

          this.label(headLbl);
          const pos = this.fresh("llp");
          const cont = this.fresh("llc");
          this.emit(`${pos} = load i32, ptr ${posSlot}, align 4`);
          this.emit(`${cont} = icmp slt i32 ${pos}, ${slen}`);
          this.emitTerm(`br i1 ${cont}, label %${bodyLbl}, label %${exitLbl}`);

          this.label(bodyLbl);
          this.emitFuel(1, true);
          const nl = this.fresh("llnl");
          const hasNl = this.fresh("llh");
          const endPos = this.fresh("llend");
          const nextPos = this.fresh("llnxt");
          this.emit(`${nl} = call i32 @verin_str_index_of_byte(ptr %m, i64 ${sv}, i32 10, i32 ${pos})`);
          this.emit(`${hasNl} = icmp sge i32 ${nl}, 0`);
          this.emit(`${endPos} = select i1 ${hasNl}, i32 ${nl}, i32 ${slen}`);
          const nlPlus1 = this.fresh("llnp1");
          this.emit(`${nlPlus1} = add nsw i32 ${nl}, 1`);
          this.emit(`${nextPos} = select i1 ${hasNl}, i32 ${nlPlus1}, i32 ${slen}`);
          // Strip optional trailing '\r'
          const hasLen = this.fresh("llhl");
          const endM1 = this.fresh("llem1");
          const lastCh = this.fresh("llch");
          const isCr = this.fresh("llcr");
          const stripCr = this.fresh("llscr");
          const sliceEnd = this.fresh("llse");
          this.emit(`${hasLen} = icmp sgt i32 ${endPos}, ${pos}`);
          this.emit(`${endM1} = sub nsw i32 ${endPos}, 1`);
          this.emit(`${lastCh} = call i32 @verin_str_char_code(ptr %m, i64 ${sv}, i32 ${endM1})`);
          this.emit(`${isCr} = icmp eq i32 ${lastCh}, 13`);
          this.emit(`${stripCr} = and i1 ${hasLen}, ${isCr}`);
          this.emit(`${sliceEnd} = select i1 ${stripCr}, i32 ${endM1}, i32 ${endPos}`);
          const lineVal = this.fresh("llv");
          this.emit(`${lineVal} = call i64 @verin_str_slice3(ptr %m, i64 ${sv}, i32 ${pos}, i32 ${sliceEnd})`);
          const iterLoc = this.localSlots.get(stmt.iterVar);
          if (iterLoc && iterLoc.ty === "val") {
            this.emit(`store i64 ${lineVal}, ptr ${iterLoc.ptr}, align 8`);
          }
          this.emit(`store i32 ${nextPos}, ptr ${posSlot}, align 4`);
          this.loopExitLabels.push(exitLbl);
          this.loopContinueLabels.push(stepLbl);
          this.emitStmts(stmt.body);
          this.loopContinueLabels.pop();
          this.loopExitLabels.pop();
          if (!this.terminated) this.emitTerm(`br label %${stepLbl}`);
          this.label(stepLbl);
          this.emitTerm(`br label %${headLbl}`);
          this.label(exitLbl);
          return;
        }
        // Lazy zero-alloc `for ch in s.chars()` (zero intermediate VerinList, zero-call `.rodata` ASCII lookup!)
        if (
          stmt.iterable.kind === "call" &&
          stmt.iterable.callee.kind === "prop" &&
          stmt.iterable.callee.prop === "chars" &&
          stmt.iterable.args.length === 0
        ) {
          const sv = this.emitExpr(stmt.iterable.callee.object);
          const slen = this.emitInlineValLenI32(sv);
          const idxSlot = this.allocaSlot("i32", "cl_i_");
          this.emit(`store i32 0, ptr ${idxSlot}, align 4`);
          const inlineChars = isOptBetEnabled("inline_single_byte_slice", true);
          let dpSlot = "";
          let isStrSlot = "";
          let chSlot = "";
          if (inlineChars) {
            dpSlot = this.allocaSlot("ptr", "cl_dp_");
            isStrSlot = this.allocaSlot("i1", "cl_is_");
            chSlot = this.allocaSlot("i64", "cl_cv_");
            this.emit(`store ptr null, ptr ${dpSlot}, align 8`);
            this.emit(`store i1 false, ptr ${isStrSlot}, align 1`);
            const clTag = this.fresh("cl_tag");
            const clIs = this.fresh("cl_is");
            const clExp = this.fresh("cl_es");
            const clStrLbl = this.freshLabel("cl_str");
            const clPreDone = this.freshLabel("cl_pre");
            this.emit(`${clTag} = and i64 ${sv}, -281474976710656`);
            this.emit(`${clIs} = icmp eq i64 ${clTag}, -1688849860263936`);
            this.emit(`${clExp} = call i1 @llvm.expect.i1(i1 ${clIs}, i1 true)`);
            this.emitTerm(`br i1 ${clExp}, label %${clStrLbl}, label %${clPreDone}`);
            this.label(clStrLbl);
            const clRaw = this.fresh("cl_raw");
            const clSp = this.fresh("cl_sp");
            const clPp = this.fresh("cl_pp");
            const clDp = this.fresh("cl_dp");
            this.emit(`${clRaw} = and i64 ${sv}, 281474976710655`);
            this.emit(`${clSp} = inttoptr i64 ${clRaw} to ptr`);
            this.emit(`${clPp} = getelementptr inbounds %VerinStr, ptr ${clSp}, i32 0, i32 4`);
            this.emit(`${clDp} = load ptr, ptr ${clPp}, align 8`);
            this.emit(`store ptr ${clDp}, ptr ${dpSlot}, align 8`);
            this.emit(`store i1 true, ptr ${isStrSlot}, align 1`);
            this.emitTerm(`br label %${clPreDone}`);
            this.label(clPreDone);
          }
          const headLbl = this.freshLabel("cl_head");
          const bodyLbl = this.freshLabel("cl_body");
          const stepLbl = this.freshLabel("cl_step");
          const exitLbl = this.freshLabel("cl_exit");
          this.emitTerm(`br label %${headLbl}`);
          this.label(headLbl);
          const ci = this.fresh("cli");
          const cmp = this.fresh("clc");
          this.emit(`${ci} = load i32, ptr ${idxSlot}, align 4`);
          this.emit(`${cmp} = icmp slt i32 ${ci}, ${slen}`);
          this.emitTerm(`br i1 ${cmp}, label %${bodyLbl}, label %${exitLbl}`);
          this.label(bodyLbl);
          this.emitFuel(1, true);
          const ci1 = this.fresh("cli1");
          this.emit(`${ci1} = add nsw i32 ${ci}, 1`);
          let chVal: string;
          if (inlineChars) {
            const idxTy = this.ir.isWasm32 ? "i32" : "i64";
            const ldLbl = this.freshLabel("cl_ld");
            const fastLbl = this.freshLabel("cl_fast");
            const slowLbl = this.freshLabel("cl_slow");
            const gotLbl = this.freshLabel("cl_got");
            const isS = this.fresh("cl_isv");
            const expS = this.fresh("cl_esv");
            this.emit(`${isS} = load i1, ptr ${isStrSlot}, align 1`);
            this.emit(`${expS} = call i1 @llvm.expect.i1(i1 ${isS}, i1 true)`);
            this.emitTerm(`br i1 ${expS}, label %${ldLbl}, label %${slowLbl}`);
            this.label(ldLbl);
            const dp = this.fresh("cl_dpv");
            const bp = this.fresh("cl_bp");
            const b8 = this.fresh("cl_b8");
            const isAsc = this.fresh("cl_asc");
            const expAsc = this.fresh("cl_easc");
            this.emit(`${dp} = load ptr, ptr ${dpSlot}, align 8`);
            this.emit(`${bp} = getelementptr inbounds i8, ptr ${dp}, i32 ${ci}`);
            this.emit(`${b8} = load i8, ptr ${bp}, align 1`);
            this.emit(`${isAsc} = icmp sge i8 ${b8}, 0`);
            this.emit(`${expAsc} = call i1 @llvm.expect.i1(i1 ${isAsc}, i1 true)`);
            this.emitTerm(`br i1 ${expAsc}, label %${fastLbl}, label %${slowLbl}`);
            this.label(fastLbl);
            const bIdx = this.fresh("cl_bi");
            const cp = this.fresh("cl_cp");
            const pi = this.fresh("cl_pi");
            const tv = this.fresh("cl_tv");
            this.emit(`${bIdx} = zext i8 ${b8} to ${idxTy}`);
            this.emit(`${cp} = getelementptr inbounds [128 x %VerinStr], ptr @VERIN_ASCII_CHARS_RO, i32 0, ${idxTy} ${bIdx}`);
            this.emit(`${pi} = ptrtoint ptr ${cp} to i64`);
            this.emit(`${tv} = or i64 ${pi}, -1688849860263936`);
            this.emit(`store i64 ${tv}, ptr ${chSlot}, align 8`);
            this.emitTerm(`br label %${gotLbl}`);
            this.label(slowLbl);
            const svSlow = this.fresh("cl_sv");
            this.emit(`${svSlow} = call i64 @verin_str_slice3(ptr %m, i64 ${sv}, i32 ${ci}, i32 ${ci1}) cold`);
            this.emit(`store i64 ${svSlow}, ptr ${chSlot}, align 8`);
            this.emitTerm(`br label %${gotLbl}`);
            this.label(gotLbl);
            chVal = this.fresh("clv");
            this.emit(`${chVal} = load i64, ptr ${chSlot}, align 8`);
          } else {
            chVal = this.fresh("clv");
            this.emit(`${chVal} = call i64 @verin_str_slice3(ptr %m, i64 ${sv}, i32 ${ci}, i32 ${ci1})`);
          }
          const iterLoc = this.localSlots.get(stmt.iterVar);
          if (iterLoc && iterLoc.ty === "val") this.emit(`store i64 ${chVal}, ptr ${iterLoc.ptr}, align 8`);
          this.loopExitLabels.push(exitLbl);
          this.loopContinueLabels.push(stepLbl);
          this.emitStmts(stmt.body);
          this.loopContinueLabels.pop();
          this.loopExitLabels.pop();
          if (!this.terminated) this.emitTerm(`br label %${stepLbl}`);
          this.label(stepLbl);
          this.emit(`store i32 ${ci1}, ptr ${idxSlot}, align 4`);
          this.emitTerm(`br label %${headLbl}`);
          this.label(exitLbl);
          return;
        }
        // Lazy zero-alloc `for tok in s.split(sep)` (zero intermediate VerinList, zero-copy slices!)
        if (
          stmt.iterable.kind === "call" &&
          stmt.iterable.callee.kind === "prop" &&
          stmt.iterable.callee.prop === "split" &&
          stmt.iterable.args.length === 1
        ) {
          const sv = this.emitExpr(stmt.iterable.callee.object);
          const sepV = this.emitExpr(stmt.iterable.args[0]);
          const slen = this.emitInlineValLenI32(sv);
          const sepLen = this.emitInlineValLenI32(sepV);
          const posSlot = this.allocaSlot("i32", "sp_p_");
          const doneSlot = this.allocaSlot("i1", "sp_d_");
          this.emit(`store i32 0, ptr ${posSlot}, align 4`);
          this.emit(`store i1 false, ptr ${doneSlot}, align 1`);
          const headLbl = this.freshLabel("sp_head");
          const bodyLbl = this.freshLabel("sp_body");
          const stepLbl = this.freshLabel("sp_step");
          const exitLbl = this.freshLabel("sp_exit");
          this.emitTerm(`br label %${headLbl}`);
          this.label(headLbl);
          const isDone = this.fresh("spd");
          this.emit(`${isDone} = load i1, ptr ${doneSlot}, align 1`);
          this.emitTerm(`br i1 ${isDone}, label %${exitLbl}, label %${bodyLbl}`);
          this.label(bodyLbl);
          this.emitFuel(1, true);
          const pos = this.fresh("spp");
          const hit = this.fresh("sph");
          const found = this.fresh("spf");
          const endPos = this.fresh("spe");
          const nextPos = this.fresh("spn");
          const nextDone = this.fresh("spnd");
          this.emit(`${pos} = load i32, ptr ${posSlot}, align 4`);
          this.emit(`${hit} = call i32 @verin_str_index_of(ptr %m, i64 ${sv}, i64 ${sepV}, i32 ${pos})`);
          this.emit(`${found} = icmp sge i32 ${hit}, 0`);
          this.emit(`${endPos} = select i1 ${found}, i32 ${hit}, i32 ${slen}`);
          const hitAdv = this.fresh("spha");
          this.emit(`${hitAdv} = add nsw i32 ${hit}, ${sepLen}`);
          this.emit(`${nextPos} = select i1 ${found}, i32 ${hitAdv}, i32 ${slen}`);
          this.emit(`${nextDone} = xor i1 ${found}, true`);
          const tokVal = this.fresh("spv");
          this.emit(`${tokVal} = call i64 @verin_str_slice3(ptr %m, i64 ${sv}, i32 ${pos}, i32 ${endPos})`);
          const iterLoc = this.localSlots.get(stmt.iterVar);
          if (iterLoc && iterLoc.ty === "val") this.emit(`store i64 ${tokVal}, ptr ${iterLoc.ptr}, align 8`);
          this.emit(`store i32 ${nextPos}, ptr ${posSlot}, align 4`);
          this.emit(`store i1 ${nextDone}, ptr ${doneSlot}, align 1`);
          this.loopExitLabels.push(exitLbl);
          this.loopContinueLabels.push(stepLbl);
          this.emitStmts(stmt.body);
          this.loopContinueLabels.pop();
          this.loopExitLabels.pop();
          if (!this.terminated) this.emitTerm(`br label %${stepLbl}`);
          this.label(stepLbl);
          this.emitTerm(`br label %${headLbl}`);
          this.label(exitLbl);
          return;
        }
        if (stmt.iterable.kind === "range") {
          // Fast-path: monotonic bounded `while` loop (`while i < hi && ... { ... i += 1 }` or in fast mode `while i + K <= n { ... i += S; j += T }`).
          // Hoists fuel ONCE before the loop and eliminates the dummy `0..2147483647` counter!
          if (
            stmt.noFuelHoist &&
            stmt.iterVar === "_" &&
            stmt.body.length >= 2 &&
            stmt.body[0]?.kind === "if" &&
            stmt.body[0].thenBranch.length === 1 &&
            stmt.body[0].thenBranch[0]?.kind === "break" &&
            stmt.body[0].elseBranch.length === 0 &&
            stmt.body[0].cond.kind === "unary" &&
            stmt.body[0].cond.op === "!"
          ) {
            const whileCond = stmt.body[0].cond.expr;
            const bodyRest = stmt.body.slice(1);
            const allowGeneralized = this.ir.mode === "fast";
            const trailingSteps: Array<{ name: string; dir: 1 | -1; step: number; idx: number }> = [];
            const seenTrail = new Set<string>();
            for (let ti = bodyRest.length - 1; ti >= 0; ti--) {
              const st = bodyRest[ti];
              if (
                st?.kind === "assign" &&
                (st.op === "+=" || st.op === "-=") &&
                st.value.kind === "int" &&
                Number.isInteger(st.value.value) &&
                st.value.value >= 1 &&
                st.value.value <= 1048576 &&
                !seenTrail.has(st.name)
              ) {
                const loc = this.localSlots.get(st.name);
                if (loc && loc.ty === "i64" && (allowGeneralized || (ti === bodyRest.length - 1 && st.value.value === 1))) {
                  trailingSteps.push({ name: st.name, dir: st.op === "+=" ? 1 : -1, step: Math.trunc(st.value.value), idx: ti });
                  seenTrail.add(st.name);
                  if (!allowGeneralized) break;
                  continue;
                }
              }
              break;
            }
            if (trailingSteps.length > 0) {
              // Collect all variables assigned inside bodyRest and verify no nested loops / continue
              const assignedCounts = new Map<string, number>();
              const assignedInBody = new Set<string>();
              let unsafeInner = false;
              let stmtCount = 0;
              const scanBody = (ss: Stmt[]) => {
                for (let idx = 0; idx < ss.length; idx++) {
                  const st = ss[idx]!;
                  stmtCount++;
                  if (st.kind === "for" || st.kind === "while" || st.kind === "repeat" || st.kind === "continue" || st.kind === "match_stmt") {
                    unsafeInner = true;
                    return;
                  }
                  if (st.kind === "assign") {
                    assignedCounts.set(st.name, (assignedCounts.get(st.name) ?? 0) + 1);
                    assignedInBody.add(st.name);
                  } else if (st.kind === "if") {
                    scanBody(st.thenBranch);
                    scanBody(st.elseBranch);
                  } else if (st.kind === "var") {
                    assignedCounts.set(st.decl.name, (assignedCounts.get(st.decl.name) ?? 0) + 2);
                    assignedInBody.add(st.decl.name);
                  }
                }
              };
              scanBody(bodyRest);

              // Collect top-level && conjuncts of whileCond
              const conjuncts: Expr[] = [];
              const splitAnd = (ex: Expr) => {
                if (ex.kind === "binary" && ex.op === "&&") { splitAnd(ex.left); splitAnd(ex.right); }
                else conjuncts.push(ex);
              };
              splitAnd(whileCond);

              const exprUsesAssigned = (ex: Expr): boolean => {
                switch (ex.kind) {
                  case "ident": return assignedInBody.has(ex.name);
                  case "binary": return exprUsesAssigned(ex.left) || exprUsesAssigned(ex.right);
                  case "unary": return exprUsesAssigned(ex.expr);
                  case "prop": return exprUsesAssigned(ex.object);
                  case "int": case "float": return false;
                  default: return true;
                }
              };

              const matchMonoSide = (ex: Expr, vName: string, dir: 1 | -1): number | null => {
                if (ex.kind === "ident" && ex.name === vName) return 0;
                if (!allowGeneralized || ex.kind !== "binary") return null;
                if (dir === 1 && ex.op === "+") {
                  if (ex.left.kind === "ident" && ex.left.name === vName && ex.right.kind === "int" && Number.isInteger(ex.right.value) && ex.right.value >= 0 && ex.right.value <= 1048576) {
                    return Math.trunc(ex.right.value);
                  }
                  if (ex.right.kind === "ident" && ex.right.name === vName && ex.left.kind === "int" && Number.isInteger(ex.left.value) && ex.left.value >= 0 && ex.left.value <= 1048576) {
                    return Math.trunc(ex.left.value);
                  }
                } else if (dir === -1 && ex.op === "-") {
                  if (ex.left.kind === "ident" && ex.left.name === vName && ex.right.kind === "int" && Number.isInteger(ex.right.value) && ex.right.value >= 0 && ex.right.value <= 1048576) {
                    return Math.trunc(ex.right.value);
                  }
                }
                return null;
              };

              let matched: { name: string; dir: 1 | -1; step: number; boundExpr: Expr; off: number; inclusive: boolean } | null = null;
              if (!unsafeInner) {
                for (const cand of trailingSteps) {
                  if (assignedCounts.get(cand.name) !== 1) continue;
                  for (const c of conjuncts) {
                    if (c.kind !== "binary") continue;
                    if (cand.dir === 1 && (c.op === "<" || c.op === "<=")) {
                      const off = matchMonoSide(c.left, cand.name, 1);
                      if (off !== null && !exprUsesAssigned(c.right)) {
                        matched = { name: cand.name, dir: 1, step: cand.step, boundExpr: c.right, off, inclusive: c.op === "<=" };
                        break;
                      }
                    } else if (cand.dir === 1 && allowGeneralized && (c.op === ">" || c.op === ">=")) {
                      const off = matchMonoSide(c.right, cand.name, 1);
                      if (off !== null && !exprUsesAssigned(c.left)) {
                        matched = { name: cand.name, dir: 1, step: cand.step, boundExpr: c.left, off, inclusive: c.op === ">=" };
                        break;
                      }
                    } else if (cand.dir === -1 && (c.op === ">" || c.op === ">=")) {
                      const off = matchMonoSide(c.left, cand.name, -1);
                      if (off !== null && !exprUsesAssigned(c.right)) {
                        matched = { name: cand.name, dir: -1, step: cand.step, boundExpr: c.right, off, inclusive: c.op === ">=" };
                        break;
                      }
                    } else if (cand.dir === -1 && allowGeneralized && (c.op === "<" || c.op === "<=")) {
                      const off = matchMonoSide(c.right, cand.name, -1);
                      if (off !== null && !exprUsesAssigned(c.left)) {
                        matched = { name: cand.name, dir: -1, step: cand.step, boundExpr: c.left, off, inclusive: c.op === "<=" };
                        break;
                      }
                    }
                  }
                  if (matched) break;
                }
              }

              if (matched) {
                if (this.ir.fuelMetering !== "off" && this.suppressFuelDepth === 0) {
                  const vCur64 = this.emitI64Expr({ kind: "ident", name: matched.name, span: stmt.span });
                  const bVal64 = this.emitI64Expr(matched.boundExpr);
                  const diff0 = this.fresh("wdiff");
                  this.emit(matched.dir === 1 ? `${diff0} = sub i64 ${bVal64}, ${vCur64}` : `${diff0} = sub i64 ${vCur64}, ${bVal64}`);
                  const adjConst = (matched.inclusive ? 1 : 0) - matched.off;
                  let span64 = diff0;
                  if (adjConst !== 0) {
                    span64 = this.fresh("wspan");
                    this.emit(`${span64} = add i64 ${diff0}, ${adjConst}`);
                  }
                  const posC = this.fresh("wp_pos");
                  this.emit(`${posC} = icmp sgt i64 ${span64}, 0`);
                  let trips64 = span64;
                  if (matched.step > 1) {
                    const sm1 = this.fresh("wsm1");
                    const q = this.fresh("wq");
                    const qp1 = this.fresh("wqp1");
                    this.emit(`${sm1} = sub i64 ${span64}, 1`);
                    if ((matched.step & (matched.step - 1)) === 0) {
                      const sh = Math.round(Math.log2(matched.step));
                      this.emit(`${q} = lshr i64 ${sm1}, ${sh}`);
                    } else {
                      this.emit(`${q} = udiv i64 ${sm1}, ${matched.step}`);
                    }
                    this.emit(`${qp1} = add i64 ${q}, 1`);
                    trips64 = qp1;
                  }
                  const cPos = this.fresh("wp_cp");
                  this.emit(`${cPos} = select i1 ${posC}, i64 ${trips64}, i64 0`);
                  const mult = this.ir.fuelMetering === "full" ? Math.max(1, stmtCount) : 1;
                  let cost64 = cPos;
                  if (mult > 1) {
                    cost64 = this.fresh("wp_sc");
                    this.emit(`${cost64} = mul i64 ${cPos}, ${mult}`);
                  }
                  const ov = this.fresh("wp_ov");
                  const cl64 = this.fresh("wp_cl");
                  const sc32 = this.fresh("wp_32");
                  this.emit(`${ov} = icmp ugt i64 ${cost64}, 2147483647`);
                  this.emit(`${cl64} = select i1 ${ov}, i64 2147483647, i64 ${cost64}`);
                  this.emit(`${sc32} = trunc i64 ${cl64} to i32`);
                  this.emitFuelDyn(sc32, true);
                }
                const headLbl = this.freshLabel("wh_head");
                const bodyLbl = this.freshLabel("wh_body");
                const exitLbl = this.freshLabel("wh_exit");
                this.emitTerm(`br label %${headLbl}`);
                this.label(headLbl);
                const condBit = this.emitBoolExpr(whileCond);
                this.emitTerm(`br i1 ${condBit}, label %${bodyLbl}, label %${exitLbl}`);
                this.label(bodyLbl);
                this.loopExitLabels.push(exitLbl);
                this.loopContinueLabels.push(headLbl);
                this.suppressFuelDepth++;
                this.emitStmts(bodyRest);
                this.suppressFuelDepth--;
                this.loopContinueLabels.pop();
                this.loopExitLabels.pop();
                if (!this.terminated) this.emitTerm(`br label %${headLbl}`);
                this.label(exitLbl);
                return;
              }
            }
          }
          const idxSlot = this.allocaSlot("i32", "fi_");
          const s = this.emitI32Expr(stmt.iterable.start);
          const e = this.emitI32Expr(stmt.iterable.end);
          if (
            stmt.isParallel &&
            this.ir.mode === "fast" &&
            this.suppressFuelDepth === 0 &&
            this.isParForAllocFree(stmt.body, stmt.iterVar)
          ) {
            const hiExcl = stmt.iterable.inclusive
              ? (() => {
                  const r = this.fresh("pfhi");
                  this.emit(`${r} = add nsw i32 ${e}, 1`);
                  return r;
                })()
              : e;
            if (this.ir.fuelMetering !== "off") {
              const span = this.fresh("pfspan");
              this.emit(`${span} = sub i32 ${hiExcl}, ${s}`);
              this.emitFuelDyn(span, false);
            }
            const lo64 = this.fresh("pflo64");
            const hi64 = this.fresh("pfhi64");
            this.emit(`${lo64} = sext i32 ${s} to i64`);
            this.emit(`${hi64} = sext i32 ${hiExcl} to i64`);
            const { thunkSym, envPtr } = this.emitParForChunkThunk(stmt);
            this.emit(
              `call void @verin_pool_par_for(ptr %m, i64 ${lo64}, i64 ${hi64}, ptr ${thunkSym}, ptr ${envPtr}, i32 0)`,
            );
            return;
          }
          let suppressBodyFuel = false;
          if (this.ir.mode === "fast" && this.ir.fuelMetering !== "off" && !stmt.noFuelHoist && !this.hoistedFuelLoops.has(stmt) && this.suppressFuelDepth === 0) {
            let innerExtra = 0;
            if (isOptBetEnabled("hoist_const_inner_fuel", true)) {
              const getConstTrips = (it: Expr): number | null => {
                if (it.kind !== "range") return null;
                if (it.start.kind !== "int" || it.end.kind !== "int") return null;
                const st = Math.trunc(it.start.value);
                const en = Math.trunc(it.end.value);
                const tr = it.inclusive ? en - st + 1 : en - st;
                return tr > 0 && tr <= 1024 ? tr : null;
              };
              const collectInner = (ss: Stmt[]): { extra: number; loops: Stmt[] } => {
                let extra = 0;
                const loops: Stmt[] = [];
                for (const st of ss) {
                  if (st.kind === "for" && !st.noFuelHoist) {
                    const tr = getConstTrips(st.iterable);
                    if (tr !== null) {
                      const nested = collectInner(st.body);
                      const cost = tr * (1 + nested.extra);
                      if (extra + cost <= 256) {
                        extra += cost;
                        loops.push(st, ...nested.loops);
                      }
                    }
                  }
                }
                return { extra, loops };
              };
              const hoisted = collectInner(stmt.body);
              if (hoisted.extra > 0) {
                innerExtra = hoisted.extra;
                for (const l of hoisted.loops) this.hoistedFuelLoops.add(l);
              }
            }
            const constOuter =
              isOptBetEnabled("hoist_const_inner_fuel", true) &&
              stmt.iterable.start.kind === "int" &&
              stmt.iterable.end.kind === "int"
                ? (stmt.iterable.inclusive
                    ? Math.trunc(stmt.iterable.end.value) - Math.trunc(stmt.iterable.start.value) + 1
                    : Math.trunc(stmt.iterable.end.value) - Math.trunc(stmt.iterable.start.value))
                : null;
            let bodyExtra = 0;
            if (this.ir.fuelMetering === "full") {
              let hasEarlyExit = false;
              let hasUnhoistedInner = false;
              const calcMaxCost = (ss: Stmt[]): number => {
                let c = 0;
                for (const st of ss) {
                  if (st.kind === "for") {
                    if (!this.hoistedFuelLoops.has(st)) {
                      hasUnhoistedInner = true;
                      return 0;
                    }
                    c += 1 + calcMaxCost(st.body);
                  } else if (st.kind === "if") {
                    c += 1 + Math.max(calcMaxCost(st.thenBranch), calcMaxCost(st.elseBranch));
                  } else if (st.kind === "break" || st.kind === "return") {
                    hasEarlyExit = true;
                    c += 1;
                  } else if (st.kind === "switch" || st.kind === "match" || st.kind === "try" || st.kind === "under") {
                    hasUnhoistedInner = true;
                    return 0;
                  } else {
                    c += 1;
                  }
                }
                return c;
              };
              const maxBody = calcMaxCost(stmt.body);
              if (
                !hasUnhoistedInner &&
                maxBody > 0 &&
                maxBody <= 64 &&
                ((constOuter !== null && constOuter <= 64) || !hasEarlyExit || maxBody <= 6)
              ) {
                bodyExtra = maxBody;
                suppressBodyFuel = true;
              }
            }
            const mult = 1 + innerExtra + bodyExtra;
            if (constOuter !== null && constOuter >= 0 && constOuter * mult <= 1000000) {
              if (constOuter * mult > 0) this.emitFuel(constOuter * mult, true);
            } else {
              const span = this.fresh("fspan");
              this.emit(`${span} = sub i32 ${e}, ${s}`);
              let countReg = span;
              if (stmt.iterable.inclusive) {
                const span1 = this.fresh("fspan1");
                this.emit(`${span1} = add i32 ${span}, 1`);
                countReg = span1;
              }
              if (mult > 1) {
                const posC = this.fresh("fpm_pos");
                const cPos = this.fresh("fpm_cp");
                const c64 = this.fresh("fpm_64");
                const scaled64 = this.fresh("fpm_m");
                const tooBig = this.fresh("fpm_ov");
                const clamped64 = this.fresh("fpm_cl");
                const scaled32 = this.fresh("fpm_32");
                this.emit(`${posC} = icmp sgt i32 ${countReg}, 0`);
                this.emit(`${cPos} = select i1 ${posC}, i32 ${countReg}, i32 0`);
                this.emit(`${c64} = zext i32 ${cPos} to i64`);
                this.emit(`${scaled64} = mul nuw nsw i64 ${c64}, ${mult}`);
                this.emit(`${tooBig} = icmp ugt i64 ${scaled64}, 2147483647`);
                this.emit(`${clamped64} = select i1 ${tooBig}, i64 2147483647, i64 ${scaled64}`);
                this.emit(`${scaled32} = trunc i64 ${clamped64} to i32`);
                this.emitFuelDyn(scaled32, true);
              } else {
                const knownNonNeg =
                  stmt.iterable.start.kind === "int" &&
                  stmt.iterable.start.value === 0 &&
                  !stmt.iterable.inclusive &&
                  this.isNonNegI64Expr(stmt.iterable.end);
                this.emitFuelDyn(countReg, knownNonNeg);
              }
            }
          }
          // Loop-invariant typed-array, SoA column, & string ptr/len hoisting for LLVM auto-vectorization (AVX2/NEON)!
          const hoistArrays: Array<{ key: string; name: string; soaFieldIdx?: number; elemType: string; stride: number; minOff: number; maxOff: number }> = [];
          const hoistStrs: Array<{ name: string }> = [];
          const getHoistableArrayElem = (name: string, forWrite: boolean): string | undefined => {
            if (this.localStackArrays.has(name) || this.constRodataLists.has(name)) return undefined;
            const locElem = this.localNumArrayElem.get(name);
            if (locElem) return locElem;
            if (!this.localSlots.has(name)) {
              const durElem = this.ir.durableNumArrays.get(name);
              if (durElem && (!forWrite || !this.ir.hasTransact)) return durElem;
            }
            return undefined;
          };
          if (
            this.ir.mode === "fast" &&
            !stmt.noFuelHoist &&
            stmt.iterVar !== "_" &&
            this.hoistedLoopTbufs.size === 0 &&
            this.hoistedLoopStrs.size === 0
          ) {
            const readCandidates = new Map<string, { name: string; soaFieldIdx?: number; elemType: string; stride: number; minOff: number; maxOff: number }>();
            const tainted = new Set<string>();
            const recordCandidate = (key: string, name: string, elemType: string, stride: number, off: number, soaFieldIdx?: number): void => {
              const prev = readCandidates.get(key);
              if (!prev) readCandidates.set(key, { name, soaFieldIdx, elemType, stride, minOff: off, maxOff: off });
              else if (prev.stride !== stride) {
                tainted.add(name);
              } else {
                if (off < prev.minOff) prev.minOff = off;
                if (off > prev.maxOff) prev.maxOff = off;
              }
            };
            const strCandidates = new Set<string>();
            let hasNestedLoop = false;
            const scanExpr = (ex: Expr, insideCallArg: boolean): void => {
              switch (ex.kind) {
                case "ident":
                  if (insideCallArg) tainted.add(ex.name);
                  break;
                case "index": {
                  const aff = ex.index.kind !== "range" ? this.matchHoistedIterAffine(ex.index, stmt.iterVar) : undefined;
                  const directElem = aff !== undefined && ex.object.kind === "ident" ? getHoistableArrayElem(ex.object.name, false) : undefined;
                  const soaCol = aff !== undefined && ex.object.kind === "prop" ? this.resolveSoaCol(ex.object) : undefined;
                  if (aff !== undefined && directElem && ex.object.kind === "ident") {
                    recordCandidate(ex.object.name, ex.object.name, directElem, aff.stride, aff.off);
                  } else if (aff !== undefined && soaCol && soaCol.soaVar) {
                    recordCandidate(soaCol.key, soaCol.soaVar, soaCol.elemType, aff.stride, aff.off, soaCol.fieldIdx);
                  } else {
                    scanExpr(ex.object, insideCallArg);
                  }
                  if (ex.index.kind === "range") {
                    scanExpr(ex.index.start, false);
                    scanExpr(ex.index.end, false);
                  } else {
                    scanExpr(ex.index, false);
                  }
                  break;
                }
                case "binary":
                  scanExpr(ex.left, false);
                  scanExpr(ex.right, false);
                  break;
                case "unary":
                  scanExpr(ex.expr, false);
                  break;
                case "ternary":
                  scanExpr(ex.cond, false);
                  scanExpr(ex.thenExpr, false);
                  scanExpr(ex.elseExpr, false);
                  break;
                case "prop":
                  scanExpr(ex.object, insideCallArg);
                  break;
                case "call":
                  if (
                    ex.callee.kind === "prop" &&
                    ex.callee.object.kind === "ident" &&
                    (ex.callee.prop === "byte" || ex.callee.prop === "charCode") &&
                    ex.args.length === 1 &&
                    ex.args[0].kind === "ident" &&
                    ex.args[0].name === stmt.iterVar &&
                    this.hoistedStrParams.has(ex.callee.object.name)
                  ) {
                    strCandidates.add(ex.callee.object.name);
                    break;
                  }
                  if (ex.callee.kind === "prop" && ex.callee.object.kind === "ident") {
                    tainted.add(ex.callee.object.name);
                  } else {
                    scanExpr(ex.callee, false);
                  }
                  for (const a of ex.args) scanExpr(a, true);
                  for (const na of ex.namedArgs) scanExpr(na.value, true);
                  break;
              }
            };
            const scanStmts = (ss: Stmt[]): void => {
              for (const st of ss) {
                if (st.kind === "for") { hasNestedLoop = true; return; }
                if (st.kind === "assign") {
                  tainted.add(st.name);
                  scanExpr(st.value, false);
                } else if (st.kind === "index_assign") {
                  const aff = this.matchHoistedIterAffine(st.index, stmt.iterVar);
                  const directElem = aff !== undefined && st.target.kind === "ident" ? getHoistableArrayElem(st.target.name, true) : undefined;
                  const soaCol = aff !== undefined && st.target.kind === "prop" ? this.resolveSoaCol(st.target) : undefined;
                  if (aff !== undefined && directElem && st.target.kind === "ident") {
                    recordCandidate(st.target.name, st.target.name, directElem, aff.stride, aff.off);
                  } else if (aff !== undefined && soaCol && soaCol.soaVar) {
                    recordCandidate(soaCol.key, soaCol.soaVar, soaCol.elemType, aff.stride, aff.off, soaCol.fieldIdx);
                  } else if (st.target.kind === "ident") {
                    tainted.add(st.target.name);
                  } else if (st.target.kind === "prop" && st.target.object.kind === "ident") {
                    tainted.add(st.target.object.name);
                  }
                  scanExpr(st.index, false);
                  scanExpr(st.value, false);
                } else if (st.kind === "prop_assign") {
                  if (st.target.kind === "ident") tainted.add(st.target.name);
                  scanExpr(st.value, false);
                } else if (st.kind === "var") {
                  tainted.add(st.decl.name);
                  if (st.decl.init) scanExpr(st.decl.init, false);
                } else if (st.kind === "if") {
                  scanExpr(st.cond, false);
                  scanStmts(st.thenBranch);
                  scanStmts(st.elseBranch);
                } else if (st.kind === "return" && st.value) {
                  scanExpr(st.value, false);
                } else if (st.kind === "expr") {
                  scanExpr(st.expr, false);
                }
              }
            };
            scanStmts(stmt.body);
            if (!hasNestedLoop && !tainted.has(stmt.iterVar)) {
              for (const [key, info] of readCandidates) {
                if (tainted.has(info.name)) continue;
                if (hoistArrays.length < 8) {
                  hoistArrays.push({ key, name: info.name, soaFieldIdx: info.soaFieldIdx, elemType: info.elemType, stride: info.stride, minOff: info.minOff, maxOff: info.maxOff });
                }
              }
              for (const name of strCandidates) {
                if (tainted.has(name)) continue;
                if (hoistStrs.length < 2) hoistStrs.push({ name });
              }
            }
          }

          const emitRangeLoop = () => {
            this.emit(`store i32 ${s}, ptr ${idxSlot}, align 4`);
            const headLbl = this.freshLabel("for_head");
            const bodyLbl = this.freshLabel("for_body");
            const stepLbl = this.freshLabel("for_step");
            const exitLbl = this.freshLabel("for_exit");
            this.emitTerm(`br label %${headLbl}`);

            this.label(headLbl);
            const cur = this.fresh("fi");
            const cmp = this.fresh("fcmp");
            this.emit(`${cur} = load i32, ptr ${idxSlot}, align 4`);
            this.emit(`${cmp} = icmp ${stmt.iterable.inclusive ? "sle" : "slt"} i32 ${cur}, ${e}`);
            this.emitTerm(`br i1 ${cmp}, label %${bodyLbl}, label %${exitLbl}`);

            this.label(bodyLbl);
            const didLoopFuel = this.ir.mode === "safe" || (Boolean(stmt.noFuelHoist) && this.ir.fuelMetering !== "off");
            if (didLoopFuel) this.emitFuel(1, true);
            const iterLoc = this.localSlots.get(stmt.iterVar);
            if (iterLoc) {
              if (iterLoc.ty === "i64") {
                const i64v = this.fresh("fi64");
                this.emit(`${i64v} = sext i32 ${cur} to i64`);
                this.emit(`store i64 ${i64v}, ptr ${iterLoc.ptr}, align 8`);
              } else if (iterLoc.ty === "f64") {
                const d = this.fresh("fid");
                this.emit(`${d} = sitofp i32 ${cur} to double`);
                this.emit(`store double ${d}, ptr ${iterLoc.ptr}, align 8`);
              } else {
                const d = this.fresh("fid");
                const b = this.fresh("fib");
                this.emit(`${d} = sitofp i32 ${cur} to double`);
                this.emit(`${b} = call i64 @verin_box_f64(double ${d})`);
                this.emit(`store i64 ${b}, ptr ${iterLoc.ptr}, align 8`);
              }
            }
            this.loopExitLabels.push(exitLbl);
            this.loopContinueLabels.push(stepLbl);
            if (suppressBodyFuel) this.suppressFuelDepth++;
            this.emitStmts(stmt.body, didLoopFuel);
            if (suppressBodyFuel) this.suppressFuelDepth--;
            this.loopContinueLabels.pop();
            this.loopExitLabels.pop();
            if (!this.terminated) {
              this.emitTerm(`br label %${stepLbl}`);
            }
            this.label(stepLbl);
            const curStep = this.fresh("fis");
            const nxt = this.fresh("fnxt");
            this.emit(`${curStep} = load i32, ptr ${idxSlot}, align 4`);
            this.emit(`${nxt} = add nsw i32 ${curStep}, 1`);
            this.emit(`store i32 ${nxt}, ptr ${idxSlot}, align 4`);
            this.emitTerm(`br label %${headLbl}`);
            this.label(exitLbl);
          };

          if (hoistArrays.length > 0 || hoistStrs.length > 0) {
            const slowLbl = this.freshLabel("for_slow");
            const mergeLbl = this.freshLabel("for_merge");
            let minStartReq = 0;
            for (const ha of hoistArrays) {
              if (ha.minOff < 0) {
                const req = Math.ceil(-ha.minOff / ha.stride);
                if (req > minStartReq) minStartReq = req;
              }
            }
            const sNonNeg = this.fresh("hs_ge0");
            this.emit(`${sNonNeg} = icmp sge i32 ${s}, ${minStartReq}`);
            let nextCheckLbl = this.freshLabel("ht_chk");
            this.emitTerm(`br i1 ${sNonNeg}, label %${nextCheckLbl}, label %${slowLbl}`);

            const hoistedRegs: Array<{ key: string; elemType: string; dpReg: string; stride: number; minOff: number; maxOff: number }> = [];
            for (let hi = 0; hi < hoistArrays.length; hi++) {
              const ha = hoistArrays[hi]!;
              this.label(nextCheckLbl);
              let valReg = this.emitExpr({ kind: "ident", name: ha.name, span: stmt.span });
              if (ha.soaFieldIdx !== undefined) {
                const stag = this.fresh("hts_tag");
                const isSt = this.fresh("hts_isst");
                const stOkLbl = this.freshLabel("hts_ok");
                this.emit(`${stag} = and i64 ${valReg}, ${VERIN_TAG_MASK_S}`);
                this.emit(`${isSt} = icmp eq i64 ${stag}, ${VERIN_TAG_STRUCT_S}`);
                this.emitTerm(`br i1 ${isSt}, label %${stOkLbl}, label %${slowLbl}`);
                this.label(stOkLbl);
                const sraw = this.fresh("hts_raw");
                const sp = this.fresh("hts_sp");
                const fp0 = this.fresh("hts_f0");
                const cp = this.fresh("hts_cp");
                const colVal = this.fresh("hts_col");
                this.emit(`${sraw} = and i64 ${valReg}, 281474976710655`);
                this.emit(`${sp} = inttoptr i64 ${sraw} to ptr`);
                this.emit(`${fp0} = getelementptr inbounds %VerinStructHdr, ptr ${sp}, i32 1`);
                this.emit(`${cp} = getelementptr inbounds i64, ptr ${fp0}, i32 ${ha.soaFieldIdx}`);
                this.emit(`${colVal} = load i64, ptr ${cp}, align 8`);
                valReg = colVal;
              }
              const tag = this.fresh("ht_tag");
              const isTb = this.fresh("ht_istb");
              const tbOkLbl = this.freshLabel("ht_tbok");
              this.emit(`${tag} = and i64 ${valReg}, ${VERIN_TAG_MASK_S}`);
              this.emit(`${isTb} = icmp eq i64 ${tag}, ${VERIN_TAG_TBUF_S}`);
              this.emitTerm(`br i1 ${isTb}, label %${tbOkLbl}, label %${slowLbl}`);

              this.label(tbOkLbl);
              const raw = this.fresh("ht_raw");
              const tp = this.fresh("ht_tp");
              const lp = this.fresh("ht_lp");
              const len = this.fresh("ht_len");
              const dpp = this.fresh("ht_dpp");
              const dp = this.fresh("ht_dp");
              const inb = this.fresh("ht_inb");
              this.emit(`${raw} = and i64 ${valReg}, 281474976710655`);
              this.emit(`${tp} = inttoptr i64 ${raw} to ptr`);
              this.emit(`${lp} = getelementptr inbounds %VerinTypedBuf, ptr ${tp}, i32 0, i32 1`);
              this.emit(`${len} = load i32, ptr ${lp}, align 4`);
              this.emit(`${dpp} = getelementptr inbounds %VerinTypedBuf, ptr ${tp}, i32 0, i32 7`);
              this.emit(`${dp} = load ptr, ptr ${dpp}, align 8`);
              if (ha.stride === 1) {
                let limReg = len;
                if (ha.maxOff > 0) {
                  limReg = this.fresh("ht_lim");
                  this.emit(`${limReg} = sub i32 ${len}, ${ha.maxOff}`);
                }
                this.emit(`${inb} = icmp ${stmt.iterable.inclusive ? "slt" : "sle"} i32 ${e}, ${limReg}`);
              } else {
                const e64 = this.fresh("ht_e64");
                const len64 = this.fresh("ht_l64");
                this.emit(`${e64} = sext i32 ${e} to i64`);
                this.emit(`${len64} = zext i32 ${len} to i64`);
                let eLast = e64;
                if (!stmt.iterable.inclusive) {
                  eLast = this.fresh("ht_el");
                  this.emit(`${eLast} = sub i64 ${e64}, 1`);
                }
                const scaled = this.fresh("ht_sc");
                this.emit(`${scaled} = mul i64 ${eLast}, ${ha.stride}`);
                let maxIdx = scaled;
                if (ha.maxOff !== 0) {
                  maxIdx = this.fresh("ht_mi");
                  this.emit(`${maxIdx} = add i64 ${scaled}, ${ha.maxOff}`);
                }
                this.emit(`${inb} = icmp slt i64 ${maxIdx}, ${len64}`);
              }
              hoistedRegs.push({ key: ha.key, elemType: ha.elemType, dpReg: dp, stride: ha.stride, minOff: ha.minOff, maxOff: ha.maxOff });
              const isLastCheck = hi === hoistArrays.length - 1 && hoistStrs.length === 0;
              nextCheckLbl = this.freshLabel(isLastCheck ? "for_vec" : "ht_chk");
              this.emitTerm(`br i1 ${inb}, label %${nextCheckLbl}, label %${slowLbl}`);
            }

            const hoistedStrRegs: Array<{ name: string; dpReg: string }> = [];
            for (let si = 0; si < hoistStrs.length; si++) {
              const hs = hoistStrs[si]!;
              const hp = this.hoistedStrParams.get(hs.name)!;
              this.label(nextCheckLbl);
              const inb = this.fresh("hs_inb");
              this.emit(`${inb} = icmp ${stmt.iterable.inclusive ? "slt" : "sle"} i32 ${e}, ${hp.lenReg}`);
              const ok = this.fresh("hs_ok");
              if (hp.isStrReg === "true") {
                this.emit(`${ok} = select i1 ${inb}, i1 true, i1 false`);
              } else {
                this.emit(`${ok} = and i1 ${hp.isStrReg}, ${inb}`);
              }
              hoistedStrRegs.push({ name: hs.name, dpReg: hp.dpReg });
              nextCheckLbl = this.freshLabel(si === hoistStrs.length - 1 ? "for_vec" : "ht_chk");
              this.emitTerm(`br i1 ${ok}, label %${nextCheckLbl}, label %${slowLbl}`);
            }

            this.label(nextCheckLbl);
            for (const hr of hoistedRegs) {
              this.hoistedLoopTbufs.set(hr.key, { dpReg: hr.dpReg, elemType: hr.elemType, iterVar: stmt.iterVar, stride: hr.stride, minOff: hr.minOff, maxOff: hr.maxOff });
            }
            for (const hsr of hoistedStrRegs) {
              this.hoistedLoopStrs.set(hsr.name, { dpReg: hsr.dpReg, iterVar: stmt.iterVar });
            }
            const prevFastVec = this.inFastVecLoop;
            if (this.ir.mode === "fast" && (hoistedRegs.length > 0 || hoistedStrRegs.length > 0)) this.inFastVecLoop = true;

            // Bet 140: Overflow-proof i32 reduction promotion inside hoisted fast-vec loops
            // Unlocks 32-wide AVX2 vpcmpeqb+vpaddd (u8/str counts & u8 sums) and 32-wide memory-operand vpmaxsd/vpminsd (i32 min/max)!
            const tryEmitI32ReductionLoop = (): boolean => {
              if (!this.inFastVecLoop || stmt.body.length !== 1) return false;
              const b0 = stmt.body[0]!;
              const exprMentions = (ex: Expr, nm: string): boolean => {
                if (ex.kind === "ident") return ex.name === nm;
                if (ex.kind === "binary") return exprMentions(ex.left, nm) || exprMentions(ex.right, nm);
                if (ex.kind === "unary") return exprMentions(ex.expr, nm);
                if (ex.kind === "index") return exprMentions(ex.object, nm) || exprMentions(ex.index, nm);
                if (ex.kind === "call") return exprMentions(ex.callee, nm) || ex.args.some((a) => exprMentions(a, nm));
                if (ex.kind === "prop") return exprMentions(ex.object, nm);
                return false;
              };
              const isHoistedPure = (ex: Expr): boolean => {
                if (this.isPureNumericPipeExpr(ex)) return true;
                if (ex.kind === "index" && ex.index.kind !== "range") {
                  const key = ex.object.kind === "ident" ? ex.object.name : this.resolveSoaCol(ex.object)?.key;
                  const ht = key ? this.hoistedLoopTbufs.get(key) : undefined;
                  const aff = ht ? this.matchHoistedIterAffine(ex.index, ht.iterVar) : undefined;
                  return Boolean(ht && aff && aff.stride === ht.stride && aff.off >= ht.minOff && aff.off <= ht.maxOff);
                }
                if (
                  ex.kind === "call" &&
                  ex.callee.kind === "prop" &&
                  ex.callee.prop === "byte" &&
                  ex.callee.object.kind === "ident" &&
                  ex.args.length === 1 &&
                  ex.namedArgs.length === 0
                ) {
                  const hs = this.hoistedLoopStrs.get(ex.callee.object.name);
                  return Boolean(hs && ex.args[0]!.kind === "ident" && ex.args[0]!.name === hs.iterVar);
                }
                if (ex.kind === "binary") return isHoistedPure(ex.left) && isHoistedPure(ex.right);
                if (ex.kind === "unary") return isHoistedPure(ex.expr);
                return false;
              };
              const matchHoistedElemI32 = (ex: Expr): { kind: "u8" | "i32" | "u32"; dpReg: string; idxExpr: Expr } | null => {
                if (ex.kind === "index" && ex.index.kind !== "range") {
                  const key = ex.object.kind === "ident" ? ex.object.name : this.resolveSoaCol(ex.object)?.key;
                  const ht = key ? this.hoistedLoopTbufs.get(key) : undefined;
                  const aff = ht ? this.matchHoistedIterAffine(ex.index, ht.iterVar) : undefined;
                  if (ht && aff && aff.stride === ht.stride && aff.off >= ht.minOff && aff.off <= ht.maxOff) {
                    if (ht.elemType === "u8" || ht.elemType === "i32" || ht.elemType === "u32") {
                      return { kind: ht.elemType, dpReg: ht.dpReg, idxExpr: ex.index };
                    }
                  }
                }
                if (
                  ex.kind === "call" &&
                  ex.callee.kind === "prop" &&
                  ex.callee.prop === "byte" &&
                  ex.callee.object.kind === "ident" &&
                  ex.args.length === 1 &&
                  ex.namedArgs.length === 0
                ) {
                  const hs = this.hoistedLoopStrs.get(ex.callee.object.name);
                  if (hs && ex.args[0]!.kind === "ident" && ex.args[0]!.name === hs.iterVar) {
                    return { kind: "u8", dpReg: hs.dpReg, idxExpr: ex.args[0]! };
                  }
                }
                return null;
              };
              const emitElemI32 = (el: { kind: "u8" | "i32" | "u32"; dpReg: string; idxExpr: Expr }, curI32: string): string => {
                let idxReg = curI32;
                if (!(el.idxExpr.kind === "ident" && el.idxExpr.name === stmt.iterVar)) {
                  idxReg = this.emitI32Expr(el.idxExpr);
                }
                const ep = this.fresh("ri_ep");
                const lv = this.fresh("ri_lv");
                if (el.kind === "u8") {
                  this.emit(`${ep} = getelementptr inbounds i8, ptr ${el.dpReg}, i32 ${idxReg}`);
                  this.emit(`${lv} = load i8, ptr ${ep}, align 1`);
                  const z = this.fresh("ri_z");
                  this.emit(`${z} = zext i8 ${lv} to i32`);
                  return z;
                }
                this.emit(`${ep} = getelementptr inbounds i32, ptr ${el.dpReg}, i32 ${idxReg}`);
                this.emit(`${lv} = load i32, ptr ${ep}, align 4`);
                return lv;
              };
              const iterLoc = this.localSlots.get(stmt.iterVar);

              // Case 1: Bounded i32 counter: `if (cond) { cnt = cnt + 1 }` or `if (cond) { cnt += 1 }`
              if (b0.kind === "if" && b0.elseBranch.length === 0 && b0.thenBranch.length === 1 && b0.thenBranch[0]!.kind === "assign") {
                const asg = b0.thenBranch[0]!;
                const loc = this.localSlots.get(asg.name);
                const isInc1 =
                  (asg.op === "+=" && asg.value.kind === "int" && asg.value.value === 1) ||
                  (asg.op === "=" &&
                    asg.value.kind === "binary" &&
                    asg.value.op === "+" &&
                    ((asg.value.left.kind === "ident" && asg.value.left.name === asg.name && asg.value.right.kind === "int" && asg.value.right.value === 1) ||
                      (asg.value.right.kind === "ident" && asg.value.right.name === asg.name && asg.value.left.kind === "int" && asg.value.left.value === 1)));
                if (loc && loc.ty === "i64" && isInc1 && isHoistedPure(b0.cond) && !exprMentions(b0.cond, asg.name)) {
                  const dSlot = this.allocaSlot("i32", "rcnt_");
                  this.emit(`store i32 0, ptr ${dSlot}, align 4`);
                  this.emit(`store i32 ${s}, ptr ${idxSlot}, align 4`);
                  const headLbl = this.freshLabel("rc_head");
                  const bodyLbl = this.freshLabel("rc_body");
                  const exitLbl = this.freshLabel("rc_exit");
                  this.emitTerm(`br label %${headLbl}`);
                  this.label(headLbl);
                  const cur = this.fresh("rci");
                  const cmp = this.fresh("rcc");
                  this.emit(`${cur} = load i32, ptr ${idxSlot}, align 4`);
                  this.emit(`${cmp} = icmp ${stmt.iterable.inclusive ? "sle" : "slt"} i32 ${cur}, ${e}`);
                  this.emitTerm(`br i1 ${cmp}, label %${bodyLbl}, label %${exitLbl}`);
                  this.label(bodyLbl);
                  if (iterLoc && iterLoc.ty === "i64") {
                    const c64 = this.fresh("rci64");
                    this.emit(`${c64} = sext i32 ${cur} to i64`);
                    this.emit(`store i64 ${c64}, ptr ${iterLoc.ptr}, align 8`);
                  } else if (iterLoc && iterLoc.ty === "f64") {
                    const cf = this.fresh("rcf");
                    this.emit(`${cf} = sitofp i32 ${cur} to double`);
                    this.emit(`store double ${cf}, ptr ${iterLoc.ptr}, align 8`);
                  }
                  const prevBl = this.branchlessPureExpr;
                  this.branchlessPureExpr = true;
                  const cnd = this.emitBoolExpr(b0.cond);
                  this.branchlessPureExpr = prevBl;
                  const cz = this.fresh("rcz");
                  const dc = this.fresh("rcd");
                  const dn = this.fresh("rcn");
                  const nxt = this.fresh("rci_n");
                  this.emit(`${cz} = zext i1 ${cnd} to i32`);
                  this.emit(`${dc} = load i32, ptr ${dSlot}, align 4`);
                  this.emit(`${dn} = add nsw i32 ${dc}, ${cz}`);
                  this.emit(`store i32 ${dn}, ptr ${dSlot}, align 4`);
                  this.emit(`${nxt} = add nsw i32 ${cur}, 1`);
                  this.emit(`store i32 ${nxt}, ptr ${idxSlot}, align 4`);
                  this.emitTerm(`br label %${headLbl}`);
                  this.label(exitLbl);
                  const df = this.fresh("rcdf");
                  const df64 = this.fresh("rcdf64");
                  const old64 = this.fresh("rcold");
                  const sum64 = this.fresh("rcsum");
                  this.emit(`${df} = load i32, ptr ${dSlot}, align 4`);
                  this.emit(`${df64} = zext i32 ${df} to i64`);
                  this.emit(`${old64} = load i64, ptr ${loc.ptr}, align 8`);
                  this.emit(`${sum64} = add i64 ${old64}, ${df64}`);
                  this.emit(`store i64 ${sum64}, ptr ${loc.ptr}, align 8`);
                  return true;
                }

                // Case 1b (Bet 144): Bounded conditional u8[] / s.byte(i) i32 sum: `if (cond) { s += a[i] }` or `s = s + a[i]`
                let condSumRhs: Expr | null = null;
                if (asg.op === "+=") condSumRhs = asg.value;
                else if (asg.op === "=" && asg.value.kind === "binary" && asg.value.op === "+") {
                  if (asg.value.left.kind === "ident" && asg.value.left.name === asg.name) condSumRhs = asg.value.right;
                  else if (asg.value.right.kind === "ident" && asg.value.right.name === asg.name) condSumRhs = asg.value.left;
                }
                const condSumEl = condSumRhs ? matchHoistedElemI32(condSumRhs) : null;
                if (loc && loc.ty === "i64" && condSumEl && condSumEl.kind === "u8" && isHoistedPure(b0.cond) && !exprMentions(b0.cond, asg.name)) {
                  const trip = this.fresh("rcu8_tr");
                  const okTrip = this.fresh("rcu8_ok");
                  const goLbl = this.freshLabel("rcu8_go");
                  this.emit(`${trip} = sub i32 ${e}, ${s}`);
                  this.emit(`${okTrip} = icmp sle i32 ${trip}, 8000000`);
                  this.emitTerm(`br i1 ${okTrip}, label %${goLbl}, label %${slowLbl}`);
                  this.label(goLbl);
                  const dSlot = this.allocaSlot("i32", "rcu8_");
                  this.emit(`store i32 0, ptr ${dSlot}, align 4`);
                  this.emit(`store i32 ${s}, ptr ${idxSlot}, align 4`);
                  const headLbl = this.freshLabel("rcu8_head");
                  const bodyLbl = this.freshLabel("rcu8_body");
                  const exitLbl = this.freshLabel("rcu8_exit");
                  this.emitTerm(`br label %${headLbl}`);
                  this.label(headLbl);
                  const cur = this.fresh("rcu8i");
                  const cmp = this.fresh("rcu8c");
                  this.emit(`${cur} = load i32, ptr ${idxSlot}, align 4`);
                  this.emit(`${cmp} = icmp ${stmt.iterable.inclusive ? "sle" : "slt"} i32 ${cur}, ${e}`);
                  this.emitTerm(`br i1 ${cmp}, label %${bodyLbl}, label %${exitLbl}`);
                  this.label(bodyLbl);
                  if (iterLoc && iterLoc.ty === "i64") {
                    const c64 = this.fresh("rcu8i64");
                    this.emit(`${c64} = sext i32 ${cur} to i64`);
                    this.emit(`store i64 ${c64}, ptr ${iterLoc.ptr}, align 8`);
                  }
                  const prevBl = this.branchlessPureExpr;
                  this.branchlessPureExpr = true;
                  const cnd = this.emitBoolExpr(b0.cond);
                  this.branchlessPureExpr = prevBl;
                  const v32 = emitElemI32(condSumEl, cur);
                  const addVal = this.fresh("rcu8_sel");
                  const dc = this.fresh("rcu8_d");
                  const dn = this.fresh("rcu8_n");
                  const nxt = this.fresh("rcu8i_n");
                  this.emit(`${addVal} = select i1 ${cnd}, i32 ${v32}, i32 0`);
                  this.emit(`${dc} = load i32, ptr ${dSlot}, align 4`);
                  this.emit(`${dn} = add nsw i32 ${dc}, ${addVal}`);
                  this.emit(`store i32 ${dn}, ptr ${dSlot}, align 4`);
                  this.emit(`${nxt} = add nsw i32 ${cur}, 1`);
                  this.emit(`store i32 ${nxt}, ptr ${idxSlot}, align 4`);
                  this.emitTerm(`br label %${headLbl}`);
                  this.label(exitLbl);
                  const df = this.fresh("rcu8_df");
                  const df64 = this.fresh("rcu8_df64");
                  const old64 = this.fresh("rcu8_old");
                  const sum64 = this.fresh("rcu8_sum");
                  this.emit(`${df} = load i32, ptr ${dSlot}, align 4`);
                  this.emit(`${df64} = zext i32 ${df} to i64`);
                  this.emit(`${old64} = load i64, ptr ${loc.ptr}, align 8`);
                  this.emit(`${sum64} = add i64 ${old64}, ${df64}`);
                  this.emit(`store i64 ${sum64}, ptr ${loc.ptr}, align 8`);
                  return true;
                }

                // Case 3: i32[] / u32[] / u8[] min or max: `if (rhs > best) { best = rhs }` / `if (rhs < best) { best = rhs }`
                if (loc && loc.ty === "i64" && asg.op === "=" && b0.cond.kind === "binary") {
                  const el = matchHoistedElemI32(asg.value);
                  const op = b0.cond.op;
                  const sameHoistedElem = (e1: Expr, e2: { kind: "u8" | "i32" | "u32"; dpReg: string; idxExpr: Expr }): boolean => {
                    const m1 = matchHoistedElemI32(e1);
                    if (!m1 || m1.kind !== e2.kind || m1.dpReg !== e2.dpReg) return false;
                    const a1 = this.matchHoistedIterAffine(m1.idxExpr, stmt.iterVar);
                    const a2 = this.matchHoistedIterAffine(e2.idxExpr, stmt.iterVar);
                    return Boolean(a1 && a2 && a1.stride === a2.stride && a1.off === a2.off);
                  };
                  let isGt: boolean | null = null;
                  if (el && (op === ">" || op === ">=" || op === "<" || op === "<=")) {
                    if (sameHoistedElem(b0.cond.left, el) && b0.cond.right.kind === "ident" && b0.cond.right.name === asg.name) {
                      isGt = op === ">" || op === ">=";
                    } else if (sameHoistedElem(b0.cond.right, el) && b0.cond.left.kind === "ident" && b0.cond.left.name === asg.name) {
                      isGt = op === "<" || op === "<=";
                    }
                  }
                  if (el && isGt !== null) {
                    const isUnsigned = el.kind === "u32";
                    const cmpPred = isUnsigned ? (isGt ? "ugt" : "ult") : (isGt ? "sgt" : "slt");
                    const extOp = isUnsigned ? "zext" : "sext";
                    const init64 = this.fresh("rmm_i64");
                    const init32 = this.fresh("rmm_i32");
                    const initChk = this.fresh("rmm_chk");
                    const fits = this.fresh("rmm_fit");
                    const goLbl = this.freshLabel("rmm_go");
                    this.emit(`${init64} = load i64, ptr ${loc.ptr}, align 8`);
                    this.emit(`${init32} = trunc i64 ${init64} to i32`);
                    this.emit(`${initChk} = ${extOp} i32 ${init32} to i64`);
                    this.emit(`${fits} = icmp eq i64 ${init64}, ${initChk}`);
                    this.emitTerm(`br i1 ${fits}, label %${goLbl}, label %${slowLbl}`);
                    this.label(goLbl);
                    const bSlot = this.allocaSlot("i32", "rmm_");
                    this.emit(`store i32 ${init32}, ptr ${bSlot}, align 4`);
                    this.emit(`store i32 ${s}, ptr ${idxSlot}, align 4`);
                    const headLbl = this.freshLabel("rmm_head");
                    const bodyLbl = this.freshLabel("rmm_body");
                    const exitLbl = this.freshLabel("rmm_exit");
                    this.emitTerm(`br label %${headLbl}`);
                    this.label(headLbl);
                    const cur = this.fresh("rmmi");
                    const cmp = this.fresh("rmmc");
                    this.emit(`${cur} = load i32, ptr ${idxSlot}, align 4`);
                    this.emit(`${cmp} = icmp ${stmt.iterable.inclusive ? "sle" : "slt"} i32 ${cur}, ${e}`);
                    this.emitTerm(`br i1 ${cmp}, label %${bodyLbl}, label %${exitLbl}`);
                    this.label(bodyLbl);
                    if (iterLoc && iterLoc.ty === "i64") {
                      const c64 = this.fresh("rmmi64");
                      this.emit(`${c64} = sext i32 ${cur} to i64`);
                      this.emit(`store i64 ${c64}, ptr ${iterLoc.ptr}, align 8`);
                    }
                    const v32 = emitElemI32(el, cur);
                    const bc = this.fresh("rmmb");
                    const cond = this.fresh("rmm_gt");
                    const sel = this.fresh("rmm_sel");
                    const nxt = this.fresh("rmmi_n");
                    this.emit(`${bc} = load i32, ptr ${bSlot}, align 4`);
                    this.emit(`${cond} = icmp ${cmpPred} i32 ${v32}, ${bc}`);
                    this.emit(`${sel} = select i1 ${cond}, i32 ${v32}, i32 ${bc}`);
                    this.emit(`store i32 ${sel}, ptr ${bSlot}, align 4`);
                    this.emit(`${nxt} = add nsw i32 ${cur}, 1`);
                    this.emit(`store i32 ${nxt}, ptr ${idxSlot}, align 4`);
                    this.emitTerm(`br label %${headLbl}`);
                    this.label(exitLbl);
                    const bf = this.fresh("rmmbf");
                    const bf64 = this.fresh("rmmbf64");
                    this.emit(`${bf} = load i32, ptr ${bSlot}, align 4`);
                    this.emit(`${bf64} = ${extOp} i32 ${bf} to i64`);
                    this.emit(`store i64 ${bf64}, ptr ${loc.ptr}, align 8`);
                    return true;
                  }
                }
              }

              // Case 2: Bounded u8[] / s.byte(i) i32 sum: `s = s + a[i]` or `s += a[i]`
              if (b0.kind === "assign") {
                const loc = this.localSlots.get(b0.name);
                let rhsExpr: Expr | null = null;
                if (b0.op === "+=") rhsExpr = b0.value;
                else if (b0.op === "=" && b0.value.kind === "binary" && b0.value.op === "+") {
                  if (b0.value.left.kind === "ident" && b0.value.left.name === b0.name) rhsExpr = b0.value.right;
                  else if (b0.value.right.kind === "ident" && b0.value.right.name === b0.name) rhsExpr = b0.value.left;
                }
                const el = rhsExpr ? matchHoistedElemI32(rhsExpr) : null;
                if (loc && loc.ty === "i64" && el && el.kind === "u8") {
                  const trip = this.fresh("ru8_tr");
                  const okTrip = this.fresh("ru8_ok");
                  const goLbl = this.freshLabel("ru8_go");
                  this.emit(`${trip} = sub i32 ${e}, ${s}`);
                  this.emit(`${okTrip} = icmp sle i32 ${trip}, 8000000`);
                  this.emitTerm(`br i1 ${okTrip}, label %${goLbl}, label %${slowLbl}`);
                  this.label(goLbl);
                  const sSlot = this.allocaSlot("i32", "ru8s_");
                  this.emit(`store i32 0, ptr ${sSlot}, align 4`);
                  this.emit(`store i32 ${s}, ptr ${idxSlot}, align 4`);
                  const headLbl = this.freshLabel("ru8_head");
                  const bodyLbl = this.freshLabel("ru8_body");
                  const exitLbl = this.freshLabel("ru8_exit");
                  this.emitTerm(`br label %${headLbl}`);
                  this.label(headLbl);
                  const cur = this.fresh("ru8i");
                  const cmp = this.fresh("ru8c");
                  this.emit(`${cur} = load i32, ptr ${idxSlot}, align 4`);
                  this.emit(`${cmp} = icmp ${stmt.iterable.inclusive ? "sle" : "slt"} i32 ${cur}, ${e}`);
                  this.emitTerm(`br i1 ${cmp}, label %${bodyLbl}, label %${exitLbl}`);
                  this.label(bodyLbl);
                  const v32 = emitElemI32(el, cur);
                  const sc = this.fresh("ru8sc");
                  const sn = this.fresh("ru8sn");
                  const nxt = this.fresh("ru8i_n");
                  this.emit(`${sc} = load i32, ptr ${sSlot}, align 4`);
                  this.emit(`${sn} = add nsw i32 ${sc}, ${v32}`);
                  this.emit(`store i32 ${sn}, ptr ${sSlot}, align 4`);
                  this.emit(`${nxt} = add nsw i32 ${cur}, 1`);
                  this.emit(`store i32 ${nxt}, ptr ${idxSlot}, align 4`);
                  this.emitTerm(`br label %${headLbl}`);
                  this.label(exitLbl);
                  const sf = this.fresh("ru8sf");
                  const sf64 = this.fresh("ru8sf64");
                  const old64 = this.fresh("ru8old");
                  const sum64 = this.fresh("ru8sum");
                  this.emit(`${sf} = load i32, ptr ${sSlot}, align 4`);
                  this.emit(`${sf64} = zext i32 ${sf} to i64`);
                  this.emit(`${old64} = load i64, ptr ${loc.ptr}, align 8`);
                  this.emit(`${sum64} = add i64 ${old64}, ${sf64}`);
                  this.emit(`store i64 ${sum64}, ptr ${loc.ptr}, align 8`);
                  return true;
                }
              }
              return false;
            };

            if (!tryEmitI32ReductionLoop()) {
              emitRangeLoop();
            }
            this.inFastVecLoop = prevFastVec;
            this.hoistedLoopTbufs.clear();
            this.hoistedLoopStrs.clear();
            if (!this.terminated) this.emitTerm(`br label %${mergeLbl}`);

            this.label(slowLbl);
            emitRangeLoop();
            if (!this.terminated) this.emitTerm(`br label %${mergeLbl}`);

            this.label(mergeLbl);
            return;
          }

          emitRangeLoop();
          return;
        }
        // Generic list iteration
        const lst = this.emitExpr(stmt.iterable);
        const len = this.fresh("flen");
        this.emit(`${len} = call i32 @verin_iter_len(i64 ${lst})`);
        const idxSlot = this.allocaSlot("i32", "fli_");
        this.emit(`store i32 0, ptr ${idxSlot}, align 4`);
        const headLbl = this.freshLabel("forl_head");
        const bodyLbl = this.freshLabel("forl_body");
        const stepLbl = this.freshLabel("forl_step");
        const exitLbl = this.freshLabel("forl_exit");
        this.emitTerm(`br label %${headLbl}`);

        this.label(headLbl);
        const cur = this.fresh("fli");
        const cmp = this.fresh("flcmp");
        this.emit(`${cur} = load i32, ptr ${idxSlot}, align 4`);
        this.emit(`${cmp} = icmp slt i32 ${cur}, ${len}`);
        this.emitTerm(`br i1 ${cmp}, label %${bodyLbl}, label %${exitLbl}`);

        this.label(bodyLbl);
        this.emitFuel(1, true);
        const item = this.fresh("fitem");
        this.emit(`${item} = call i64 @verin_iter_get(i64 ${lst}, i32 ${cur})`);
        const iterLoc = this.localSlots.get(stmt.iterVar);
        if (iterLoc && iterLoc.ty === "val") {
          this.emit(`store i64 ${item}, ptr ${iterLoc.ptr}, align 8`);
        }
        this.loopExitLabels.push(exitLbl);
        this.loopContinueLabels.push(stepLbl);
        this.emitStmts(stmt.body);
        this.loopContinueLabels.pop();
        this.loopExitLabels.pop();
        if (!this.terminated) {
          this.emitTerm(`br label %${stepLbl}`);
        }
        this.label(stepLbl);
        const curStep = this.fresh("flis");
        const nxt = this.fresh("flnxt");
        this.emit(`${curStep} = load i32, ptr ${idxSlot}, align 4`);
        this.emit(`${nxt} = add nsw i32 ${curStep}, 1`);
        this.emit(`store i32 ${nxt}, ptr ${idxSlot}, align 4`);
        this.emitTerm(`br label %${headLbl}`);
        this.label(exitLbl);
        return;
      }
      case "expr":
        if (this.simdEmitter.tryEmitVoidStore(stmt.expr)) return;
        this.emitExpr(stmt.expr);
        return;
      case "commit":
        this.emit(`call void @verin_tx_commit(ptr %m)`);
        return;
      case "rollback": {
        const reason = stmt.reason ? this.emitExpr(stmt.reason) : VERIN_NULL;
        this.emit(`call void @verin_tx_rollback(ptr %m, i64 ${reason})`);
        return;
      }
      case "postpone":
        this.emit(`call void @verin_postpone_event(ptr %m, i32 %event_id)`);
        if (this.returnType === "i32") this.emitTerm(`ret i32 1`);
        return;
      case "assert":
        return;
      case "defer":
        if (!stmt.onErrorOnly) {
          this.fnDefers.push(stmt.body);
        }
        return;
      case "struct_inv_check": {
        if (this.ir.mode === "raw") return;
        const ok = this.emitBoolExpr(stmt.cond);
        const failLbl = this.freshLabel("sinv_fail");
        const okLbl = this.freshLabel("sinv_ok");
        this.emitTerm(`br i1 ${ok}, label %${okLbl}, label %${failLbl}`);
        this.label(failLbl);
        this.emit(`call void @verin_trap_invariant(ptr %m, i32 ${8000 + stmt.index}) cold`);
        this.emitTerm(`unreachable`);
        this.label(okLbl);
        return;
      }
    }
  }

  finish(signature: string, customDefaultRet?: string): string {
    if (!this.terminated && this.fnDefers.length > 0) {
      this.emitPendingDefers();
    }
    const lines = [signature + " {", "entry:"];
    for (const a of this.allocas) lines.push(a);
    for (const b of this.body) lines.push(b);
    if (!this.terminated) {
      if (customDefaultRet) lines.push(`  ${customDefaultRet}`);
      else if (this.returnStructName) {
        const sLayout = this.scalarStructs.get(this.returnStructName)!;
        lines.push(`  ret ${sLayout.llTypeName} zeroinitializer`);
      } else if (this.returnType === "void") lines.push("  ret void");
      else if (this.returnType === "i32") lines.push("  ret i32 0");
      else if (this.returnType === "double") lines.push("  ret double 0.0");
      else if (this.returnType === "i1") lines.push("  ret i1 false");
      else lines.push(`  ret i64 ${VERIN_NULL}`);
    }
    lines.push("}");
    return lines.join("\n");
  }
}

export function emitLlvm(checked: CheckedProgram, options: EmitLlvmOptions = {}): string {
  const pfx = normalizeSymbolPrefix(options.symbolPrefix);
  const isWasm32 = (options.targetTriple ?? "").startsWith("wasm32");
  const sizeTy = isWasm32 ? "i32" : "i64";
  const llvmTarget = options.target ?? defaultLlvmTarget();
  const loweredProg = lowerTargetMatchesInProgram(checked.program, llvmTarget);
  checked = { ...checked, program: loweredProg, states: lowerTargetMatchesInStates(checked.states, llvmTarget) };
  const unboxEventParams = isOptBetEnabled("unboxed_event_params", true);
  const ir = buildIr(checked, {
    mode: options.mode,
    fuelMetering: options.fuelMetering,
    isWasm32,
    unboxTypedEventParams: unboxEventParams,
  });
  const strings = new LlvmStringPool();
  const autoStructs = new AutoStructPool();
  const sysArch: "x86_64" | "arm64" =
    /aarch64|arm64/i.test(options.targetTriple ?? "") || llvmTarget.arch === "arm64" ? "arm64" : "x86_64";
  const sysCtx = buildSysLlvmContext(checked, sysArch);
  autoStructs.sysCtx = sysCtx;
  const sysHeader = emitSysModuleHeader(sysCtx);
  if (options.simdTarget) autoStructs.simdTarget = options.simdTarget;
  if (options.cryptoTarget) autoStructs.cryptoTarget = options.cryptoTarget;
  if (isOptBetEnabled("mono_struct_prop_ic", true)) {
    autoStructs.preScanProgram(checked);
  }
  const fnsOut: string[] = [];

  // 1. User `fn` definitions (internal typed fastcc — unboxed double/i1/%VerinValStruct_* params & returns + `alwaysinline`!)
  const enumNameSet = new Set([
    ...(checked.program.enums ?? []).filter((e) => !e.isPayloadEnum).map((e) => e.name),
    ...(checked.program.bitsets ?? []).map((b) => b.name),
  ]);
  const scalarStructs = buildScalarStructLayouts(checked, enumNameSet);
  const scalarStructTypesIr: string[] = [];
  for (const sLayout of scalarStructs.values()) {
    scalarStructTypesIr.push(`${sLayout.llTypeName} = type { ${sLayout.fields.map((f) => f.llTy).join(", ")} }`);
    // Box helper: %VerinValStruct_<Name> -> arena-allocated VerinStruct VerinVal (only when struct escapes!)
    const boxLines = [
      `define internal i64 ${sLayout.boxFn}(ptr noalias %m, ${sLayout.llTypeName} %sv) alwaysinline {`,
      `entry:`,
      `  %st = call i64 @verin_struct_new(ptr %m, ptr @verin_sdesc_${sanitizeSym(sLayout.name)})`,
      `  %raw = and i64 %st, 281474976710655`,
      `  %sp = inttoptr i64 %raw to ptr`,
      `  %f0 = getelementptr inbounds %VerinStructHdr, ptr %sp, i32 1`,
    ];
    for (const fld of sLayout.fields) {
      boxLines.push(`  %v${fld.idx} = extractvalue ${sLayout.llTypeName} %sv, ${fld.idx}`);
      if (fld.kind === "f64") {
        boxLines.push(`  %b${fld.idx} = call i64 @verin_box_f64(double %v${fld.idx})`);
      } else {
        boxLines.push(`  %c${fld.idx} = icmp ne i8 %v${fld.idx}, 0`);
        boxLines.push(`  %b${fld.idx} = select i1 %c${fld.idx}, i64 ${VERIN_TRUE}, i64 ${VERIN_FALSE}`);
      }
      boxLines.push(`  %p${fld.idx} = getelementptr inbounds i64, ptr %f0, i32 ${fld.idx}`);
      boxLines.push(`  store i64 %b${fld.idx}, ptr %p${fld.idx}, align 8`);
    }
    boxLines.push(`  ret i64 %st`, `}`);
    fnsOut.push(boxLines.join("\n"));

    // Unbox helper: boxed VerinStruct VerinVal -> %VerinValStruct_<Name>
    const unboxLines = [
      `define internal ${sLayout.llTypeName} ${sLayout.unboxFn}(i64 %v) alwaysinline {`,
      `entry:`,
      `  %raw = and i64 %v, 281474976710655`,
      `  %sp = inttoptr i64 %raw to ptr`,
      `  %f0 = getelementptr inbounds %VerinStructHdr, ptr %sp, i32 1`,
    ];
    let acc = "zeroinitializer";
    for (const fld of sLayout.fields) {
      unboxLines.push(`  %p${fld.idx} = getelementptr inbounds i64, ptr %f0, i32 ${fld.idx}`);
      unboxLines.push(`  %rv${fld.idx} = load i64, ptr %p${fld.idx}, align 8`);
      if (fld.kind === "f64") {
        unboxLines.push(`  %d${fld.idx} = call double @verin_unbox_f64(i64 %rv${fld.idx})`);
        unboxLines.push(`  %a${fld.idx} = insertvalue ${sLayout.llTypeName} ${acc}, double %d${fld.idx}, ${fld.idx}`);
      } else {
        unboxLines.push(`  %t${fld.idx} = call i32 @verin_is_truthy(i64 %rv${fld.idx})`);
        unboxLines.push(`  %c${fld.idx} = icmp ne i32 %t${fld.idx}, 0`);
        unboxLines.push(`  %z${fld.idx} = zext i1 %c${fld.idx} to i8`);
        unboxLines.push(`  %a${fld.idx} = insertvalue ${sLayout.llTypeName} ${acc}, i8 %z${fld.idx}, ${fld.idx}`);
      }
      acc = `%a${fld.idx}`;
    }
    unboxLines.push(`  ret ${sLayout.llTypeName} ${acc}`, `}`);
    fnsOut.push(unboxLines.join("\n"));
  }

  const typeToParamAbi = (p: { mutable?: boolean; typeName?: string }): LlvmParamAbi => {
    if (p.mutable) return "mutptr";
    if (!p.typeName) return "val";
    const t = p.typeName.trim();
    if (ALL_SIMD_TYPES.has(t)) return `simd:${t}`;
    if (LLVM_SCALAR_NUM_TYPES.has(t) || enumNameSet.has(t)) return "f64";
    if (t === "bool") return "i1";
    return "val";
  };
  const typeToRetAbi = (t: string | undefined, body: Stmt[]): LlvmRetAbi => {
    if (!t) return "val";
    const clean = t.trim();
    if (ALL_SIMD_TYPES.has(clean)) return `simd:${clean}`;
    if (llvmBodyHasTryPropagateOrNullReturn(body)) return "val";
    if (LLVM_SCALAR_NUM_TYPES.has(clean) || enumNameSet.has(clean)) return "f64";
    if (clean === "bool") return "i1";
    if (scalarStructs.has(clean)) return `struct:${clean}`;
    return "val";
  };
  const userFnAbis = new Map<string, LlvmUserFnAbi>();
  const INT_ABI_TYPES = new Set(["int", "i32", "i64"]);
  const hasFloatExpr = (e: Expr): boolean => {
    if (e.kind === "float") return true;
    if (e.kind === "binary") {
      if (e.op === "/") return true;
      return hasFloatExpr(e.left) || hasFloatExpr(e.right);
    }
    if (e.kind === "unary") return hasFloatExpr(e.expr);
    if (e.kind === "ternary") return hasFloatExpr(e.thenExpr) || hasFloatExpr(e.elseExpr);
    if (e.kind === "call" && e.callee.kind === "prop" && e.callee.object.kind === "ident" && e.callee.object.name === "math") {
      if (["floor", "ceil", "round", "bxor", "band", "bor", "bshl", "bshr", "imul", "uadd", "rotl"].includes(e.callee.prop)) return false;
      return true;
    }
    if (e.kind === "call" && e.callee.kind === "prop" && e.callee.object.kind === "ident" && e.callee.object.name === "f64") {
      return e.callee.prop === "fromBits" || e.callee.prop === "fromHalves";
    }
    return false;
  };
  const fnMutParamIndices = new Map<string, Set<number>>();
  for (const fn of checked.program.fns) {
    const s = new Set<number>();
    fn.params.forEach((p, idx) => { if (p.mutable) s.add(idx); });
    if (s.size > 0) fnMutParamIndices.set(fn.name, s);
  }
  const fnBodyReassigned = (body: Stmt[]): Set<string> => {
    const out = new Set<string>();
    walkStmtTree(
      body,
      (s) => {
        if (s.kind === "assign") out.add(s.name);
        else if (s.kind === "for") out.add(s.iterVar);
      },
      (e) => {
        if (e.kind === "call" && e.callee.kind === "ident") {
          const mp = fnMutParamIndices.get(e.callee.name);
          if (mp) {
            for (const idx of mp) {
              const a = e.args[idx];
              if (a && a.kind === "ident") out.add(a.name);
            }
          }
        }
      },
      (name) => out.add(name),
    );
    return out;
  };
  const fnReturnsCleanInt = (body: Stmt[]): boolean => {
    let ok = true;
    const scanS = (ss: Stmt[]) => {
      for (let i = 0; i < ss.length && ok; i++) {
        const s = ss[i];
        if (s.kind === "return") {
          if (s.value && hasFloatExpr(s.value)) ok = false;
        } else if (s.kind === "if") {
          scanS(s.thenBranch);
          scanS(s.elseBranch);
        } else if (s.kind === "for") {
          scanS(s.body);
        } else if (i === ss.length - 1 && s.kind === "expr" && hasFloatExpr(s.expr)) {
          ok = false;
        }
      }
    };
    scanS(body);
    return ok;
  };
  const useI64FnAbi = isOptBetEnabled("i64_fn_abi", true);
  const useStrFnAbi = isOptBetEnabled("str_fn_abi", true);
  for (const fn of checked.program.fns) {
    const reassigned = fnBodyReassigned(fn.body);
    const paramAbis: LlvmParamAbi[] = fn.params.map((p) => {
      if (p.mutable) return "mutptr";
      const t = p.typeName?.trim();
      if (useI64FnAbi && t && INT_ABI_TYPES.has(t) && !reassigned.has(p.name)) return "i64";
      if (useStrFnAbi && t === "str" && !reassigned.has(p.name)) return "str";
      return typeToParamAbi(p);
    });
    let retAbi = typeToRetAbi(fn.returnType, fn.body);
    if (
      useI64FnAbi &&
      retAbi === "f64" &&
      fn.returnType &&
      INT_ABI_TYPES.has(fn.returnType.trim()) &&
      fnReturnsCleanInt(fn.body)
    ) {
      retAbi = "i64";
    }
    userFnAbis.set(fn.name, { paramAbis, retAbi });
  }

  // Cycle 34 Bet (`nonneg_i64_unsigned_cmp`): Interprocedural proof of non-negative `i64` params for internal `fn`s.
  if (isOptBetEnabled("nonneg_i64_unsigned_cmp", true) && checked.program.fns.length > 0) {
    const isExprNN = (e: Expr, known: Set<string>): boolean => {
      if (e.kind === "int") return Number.isInteger(e.value) && e.value >= 0 && e.value <= 9007199254740991;
      if (e.kind === "ident") return known.has(e.name);
      if (e.kind === "prop" && e.prop === "len") return true;
      if (e.kind === "call" && e.callee.kind === "prop" && e.callee.object.kind === "ident" && e.callee.object.name === "math" &&
        ["bxor", "band", "bor", "bshl", "bshr", "imul", "uadd", "rotl"].includes(e.callee.prop) && e.args.length === 2) return true;
      if (
        isOptBetEnabled("str_len_nonneg_range", true) &&
        e.kind === "call" &&
        e.callee.kind === "prop" &&
        e.callee.object.kind === "ident" &&
        e.callee.object.name === "math" &&
        e.callee.prop === "floor" &&
        e.args.length === 1 &&
        e.args[0].kind === "binary" &&
        e.args[0].op === "/" &&
        e.args[0].right.kind === "int" &&
        e.args[0].right.value >= 2
      ) {
        return isExprNN(e.args[0].left, known);
      }
      if (e.kind === "binary" && (e.op === "+" || e.op === "*")) return isExprNN(e.left, known) && isExprNN(e.right, known);
      if (e.kind === "ternary") return isExprNN(e.thenExpr, known) && isExprNN(e.elseExpr, known);
      return false;
    };
    const inferBodyNonNeg = (stmts: Stmt[], paramNames: Set<string>, knownParams: Set<string>): Set<string> => {
      const assigned = new Set<string>();
      const collectNames = (ss: Stmt[]) => {
        for (const s of ss) {
          if (s.kind === "assign" && !paramNames.has(s.name)) assigned.add(s.name);
          else if (s.kind === "if") { collectNames(s.thenBranch); collectNames(s.elseBranch); }
          else if (s.kind === "for") { if (!paramNames.has(s.iterVar)) assigned.add(s.iterVar); collectNames(s.body); }
        }
      };
      collectNames(stmts);
      const cur = new Set<string>(assigned);
      for (const kp of knownParams) cur.add(kp);
      let ch = true;
      for (let it = 0; it < 5 && ch; it++) {
        ch = false;
        const scanE = (e: Expr) => {
          if (e.kind === "match") { scanE(e.subject); for (const a of e.arms) { if (a.guard) scanE(a.guard); checkS(a.body); } }
          else if (e.kind === "binary") { scanE(e.left); scanE(e.right); }
          else if (e.kind === "unary" || e.kind === "spread") scanE(e.expr);
          else if (e.kind === "ternary") { scanE(e.cond); scanE(e.thenExpr); scanE(e.elseExpr); }
          else if (e.kind === "call") {
            scanE(e.callee);
            for (const a of e.args) {
              // Conservatively drop locals passed to mutable params of any call
              if (a.kind === "ident" && e.callee.kind === "ident") {
                const cfn = checked.program.fns.find((f) => f.name === e.callee.name);
                if (cfn && cfn.params.some((p) => p.mutable)) { cur.delete(a.name); }
              }
              scanE(a);
            }
          }
        };
        const checkS = (ss: Stmt[]) => {
          for (const s of ss) {
            if (s.kind === "assign") {
              scanE(s.value);
              if (assigned.has(s.name) && cur.has(s.name)) {
                if ((s.op !== "=" && s.op !== "+=") || !isExprNN(s.value, cur)) { cur.delete(s.name); ch = true; }
              }
            } else if (s.kind === "if") { scanE(s.cond); checkS(s.thenBranch); checkS(s.elseBranch); }
            else if (s.kind === "for") {
              if (assigned.has(s.iterVar) && cur.has(s.iterVar)) {
                if (s.iterable.kind !== "range" || !isExprNN(s.iterable.start, cur)) { cur.delete(s.iterVar); ch = true; }
              }
              checkS(s.body);
            } else if (s.kind === "expr") scanE(s.expr);
            else if (s.kind === "return" && s.value) scanE(s.value);
          }
        };
        checkS(stmts);
      }
      return cur;
    };

    const fnByName = new Map(checked.program.fns.map((f) => [f.name, f]));
    const candidateParams = new Map<string, Set<string>>();
    for (const fn of checked.program.fns) {
      const abi = userFnAbis.get(fn.name)!;
      const s = new Set<string>();
      fn.params.forEach((p, i) => { if (abi.paramAbis[i] === "i64") s.add(p.name); });
      candidateParams.set(fn.name, s);
    }

    const calledAtLeastOnce = new Set<string>();
    for (let round = 0; round < 3; round++) {
      calledAtLeastOnce.clear();
      const visitCall = (fnName: string, args: Expr[], hasNamed: boolean, callerNN: Set<string>) => {
        const fn = fnByName.get(fnName);
        if (!fn) return;
        calledAtLeastOnce.add(fnName);
        const cands = candidateParams.get(fnName)!;
        if (hasNamed || args.length !== fn.params.length) {
          cands.clear();
          return;
        }
        fn.params.forEach((p, i) => {
          if (cands.has(p.name) && !isExprNN(args[i], callerNN)) cands.delete(p.name);
        });
      };
      const scanExpr = (e: Expr, callerNN: Set<string>) => {
        if (e.kind === "call") {
          if (e.callee.kind === "ident" && fnByName.has(e.callee.name)) {
            visitCall(e.callee.name, e.args, e.namedArgs.length > 0, callerNN);
          }
          scanExpr(e.callee, callerNN);
          for (const a of e.args) scanExpr(a, callerNN);
          for (const na of e.namedArgs) scanExpr(na.value, callerNN);
        } else if (e.kind === "pipe") {
          scanExpr(e.left, callerNN);
          if (e.stage.kind === "verb") {
            const qual = e.stage.name.replace(/\./g, "__");
            const target = fnByName.has(e.stage.name) ? e.stage.name : fnByName.has(qual) ? qual : null;
            if (target) visitCall(target, [e.left, ...e.stage.args], e.stage.namedArgs.length > 0, callerNN);
            for (const a of e.stage.args) scanExpr(a, callerNN);
            for (const na of e.stage.namedArgs) scanExpr(na.value, callerNN);
          } else if (e.stage.kind === "lambda") {
            scanExpr(e.stage.body, callerNN);
          }
        } else if (e.kind === "binary") { scanExpr(e.left, callerNN); scanExpr(e.right, callerNN); }
        else if (e.kind === "unary" || e.kind === "spread") scanExpr(e.expr, callerNN);
        else if (e.kind === "ternary") { scanExpr(e.cond, callerNN); scanExpr(e.thenExpr, callerNN); scanExpr(e.elseExpr, callerNN); }
        else if (e.kind === "prop") scanExpr(e.object, callerNN);
        else if (e.kind === "index") { scanExpr(e.object, callerNN); scanExpr(e.index, callerNN); }
        else if (e.kind === "list") { for (const it of e.items) scanExpr(it, callerNN); }
        else if (e.kind === "record") { for (const en of e.entries) scanExpr(en.value, callerNN); }
        else if (e.kind === "match") {
          scanExpr(e.subject, callerNN);
          for (const a of e.arms) { if (a.guard) scanExpr(a.guard, callerNN); scanStmts(a.body, callerNN); }
        }
      };
      const scanStmts = (ss: Stmt[], callerNN: Set<string>) => {
        for (const s of ss) {
          if (s.kind === "assign") scanExpr(s.value, callerNN);
          else if (s.kind === "index_assign") { scanExpr(s.target, callerNN); scanExpr(s.index, callerNN); scanExpr(s.value, callerNN); }
          else if (s.kind === "expr") scanExpr(s.expr, callerNN);
          else if (s.kind === "return" && s.value) scanExpr(s.value, callerNN);
          else if (s.kind === "if") { scanExpr(s.cond, callerNN); scanStmts(s.thenBranch, callerNN); scanStmts(s.elseBranch, callerNN); }
          else if (s.kind === "for") { scanExpr(s.iterable, callerNN); scanStmts(s.body, callerNN); }
          else if (s.kind === "transition") { for (const a of s.target.args) scanExpr(a, callerNN); }
          else if (s.kind === "var" && s.decl.init) scanExpr(s.decl.init, callerNN);
        }
      };
      const emptyNN = new Set<string>();
      for (const fn of checked.program.fns) {
        const pset = new Set(fn.params.map((p) => p.name));
        const bodyNN = inferBodyNonNeg(fn.body, pset, candidateParams.get(fn.name)!);
        scanStmts(fn.body, bodyNN);
      }
      for (const v of checked.program.views) {
        if (v.expr) scanExpr(v.expr, emptyNN);
        if (v.body) scanStmts(v.body, emptyNN);
      }
      for (const st of checked.program.states) {
        for (const s of st.body) {
          if (s.kind === "on") {
            if (s.guard) scanExpr(s.guard, emptyNN);
            if (s.target) { for (const a of s.target.args) scanExpr(a, emptyNN); }
            if (s.body) scanStmts(s.body, emptyNN);
          } else if (s.kind === "enter" || s.kind === "exit") {
            scanStmts(s.body, emptyNN);
          } else if (s.kind === "after") {
            if (s.target) { for (const a of s.target.args) scanExpr(a, emptyNN); }
            if (s.body) scanStmts(s.body, emptyNN);
          } else {
            scanStmts([s], emptyNN);
          }
        }
      }
      if (checked.program.body) scanStmts(checked.program.body, emptyNN);
    }
    for (const fn of checked.program.fns) {
      const cands = candidateParams.get(fn.name)!;
      if (calledAtLeastOnce.has(fn.name) && cands.size > 0) {
        userFnAbis.get(fn.name)!.nonNegParams = cands;
      }
    }
  }

  const allUserFnNames = new Set(checked.program.fns.map((f) => f.name));
  const analyzeInlineable = (body: Stmt[], allowedCallees: Set<string>, maxStmts: number): boolean => {
    let stmtCount = 0;
    let disallowedCall = false;
    const scanE = (e: Expr): void => {
      if (disallowedCall) return;
      if (e.kind === "call") {
        if (e.callee.kind === "ident" && allUserFnNames.has(e.callee.name) && !allowedCallees.has(e.callee.name)) {
          disallowedCall = true;
          return;
        }
        scanE(e.callee);
        for (const a of e.args) scanE(a);
        for (const na of e.namedArgs) scanE(na.value);
      } else if (e.kind === "binary") { scanE(e.left); scanE(e.right); }
      else if (e.kind === "unary" || e.kind === "spread") { scanE(e.expr); }
      else if (e.kind === "ternary") { scanE(e.cond); scanE(e.thenExpr); scanE(e.elseExpr); }
      else if (e.kind === "prop") { scanE(e.object); }
      else if (e.kind === "index") { scanE(e.object); scanE(e.index); }
      else if (e.kind === "list") { for (const it of e.items) scanE(it); }
      else if (e.kind === "record") { for (const en of e.entries) scanE(en.value); }
      else if (e.kind === "match") {
        scanE(e.subject);
        for (const a of e.arms) { if (a.guard) scanE(a.guard); scanS(a.body); }
      }
    };
    const scanS = (ss: Stmt[]): void => {
      for (const s of ss) {
        stmtCount++;
        if (stmtCount > maxStmts || disallowedCall) return;
        if (s.kind === "return" && s.value) scanE(s.value);
        else if (s.kind === "assign") scanE(s.value);
        else if (s.kind === "index_assign") { scanE(s.target); scanE(s.index); scanE(s.value); }
        else if (s.kind === "prop_assign") { scanE(s.target); scanE(s.value); }
        else if (s.kind === "var" && s.decl.init) scanE(s.decl.init);
        else if (s.kind === "expr") scanE(s.expr);
        else if (s.kind === "if") { scanE(s.cond); scanS(s.thenBranch); scanS(s.elseBranch); }
        else if (s.kind === "for") { stmtCount += 4; scanE(s.iterable); scanS(s.body); }
        else if (s.kind === "while") { stmtCount += 4; scanE(s.cond); scanS(s.body); }
      }
    };
    scanS(body);
    return !disallowedCall && stmtCount <= maxStmts;
  };
  const inlineFnNames = new Set<string>();
  const emptySet = new Set<string>();
  for (const fn of checked.program.fns) {
    if (analyzeInlineable(fn.body, emptySet, 14)) inlineFnNames.add(fn.name);
  }
  if (isOptBetEnabled("inline_small_fns", true)) {
    const tier1 = new Set(inlineFnNames);
    for (const fn of checked.program.fns) {
      if (!inlineFnNames.has(fn.name) && analyzeInlineable(fn.body, tier1, 8)) {
        inlineFnNames.add(fn.name);
      }
    }
  }
  const isSmallLeafFn = (fnName: string): boolean => inlineFnNames.has(fnName);

  // Portable Native SIMD Multi-Versioning (#29): selectively clone ONLY SIMD/crypto/loop fns across ISA tiers
  interface MvTierSpec {
    name: string;
    tierId: number;
    attrId: number;
    simdTarget: LlvmSimdTarget;
    cryptoTarget: import("./simd.ts").LlvmCryptoTarget;
    targetFeatures: string;
  }
  const mvEnabled = options.simdDispatch === "auto";
  const mvArch: "x86_64" | "arm64" =
    options.mvArch ??
    (/aarch64|arm64/i.test(options.targetTriple ?? "") || process.arch === "arm64" ? "arm64" : "x86_64");
  const mvTiers: MvTierSpec[] = mvEnabled
    ? mvArch === "arm64"
      ? [
          {
            name: "baseline",
            tierId: 0,
            attrId: 101,
            simdTarget: "neon",
            cryptoTarget: { aesni: false, pclmul: false, armAes: false, armPmull: false },
            targetFeatures: "+neon",
          },
          {
            name: "crypto",
            tierId: 1,
            attrId: 102,
            simdTarget: "neon",
            cryptoTarget: { aesni: false, pclmul: false, armAes: true, armPmull: true },
            targetFeatures: "+neon,+aes,+pmull,+sha2",
          },
        ]
      : [
          {
            name: "baseline",
            tierId: 0,
            attrId: 101,
            simdTarget: "portable",
            cryptoTarget: { aesni: false, pclmul: false, armAes: false, armPmull: false },
            targetFeatures: "+sse2",
          },
          {
            name: "avx2",
            tierId: 1,
            attrId: 102,
            simdTarget: "avx2",
            cryptoTarget: { aesni: false, pclmul: false, armAes: false, armPmull: false },
            targetFeatures: "+avx2,+fma,+bmi2",
          },
          {
            name: "avx2_crypto",
            tierId: 2,
            attrId: 103,
            simdTarget: "avx2",
            cryptoTarget: { aesni: true, pclmul: true, armAes: false, armPmull: false },
            targetFeatures: "+avx2,+fma,+bmi2,+aes,+pclmul",
          },
          {
            name: "avx512",
            tierId: 3,
            attrId: 104,
            simdTarget: "avx2",
            cryptoTarget: { aesni: true, pclmul: true, armAes: false, armPmull: false },
            targetFeatures: "+avx512f,+avx512bw,+avx512vl,+avx512dq,+avx2,+fma,+bmi2,+aes,+pclmul,+vaes,+vpclmulqdq",
          },
        ]
    : [];

  const mvClonedNames = new Set<string>();
  const mvGlobalsOut: string[] = [];
  if (mvEnabled) {
    const directCalls = new Map<string, Set<string>>();
    const fnHasSimdOrHotLoop = (fn: (typeof checked.program.fns)[number]): boolean => {
      if (fn.returnType && ALL_SIMD_TYPES.has(fn.returnType.trim())) return true;
      if (fn.params.some((p) => p.typeName && ALL_SIMD_TYPES.has(p.typeName.trim()))) return true;
      let hit = false;
      let inLoop = false;
      const calls = new Set<string>();
      const scanE = (e: Expr | undefined): void => {
        if (!e) return;
        switch (e.kind) {
          case "ident":
            if (ALL_SIMD_TYPES.has(e.name)) hit = true;
            break;
          case "prop":
            if (e.object.kind === "ident" && ALL_SIMD_TYPES.has(e.object.name)) hit = true;
            scanE(e.object);
            break;
          case "index":
            if (inLoop) hit = true;
            scanE(e.object);
            scanE(e.index);
            break;
          case "call":
            if (e.callee.kind === "ident" && allUserFnNames.has(e.callee.name)) calls.add(e.callee.name);
            scanE(e.callee);
            for (const a of e.args) scanE(a);
            for (const na of e.namedArgs) scanE(na.value);
            break;
          case "binary": scanE(e.left); scanE(e.right); break;
          case "unary": case "try": case "try_propagate": case "spread": scanE(e.expr); break;
          case "ternary": scanE(e.cond); scanE(e.thenExpr); scanE(e.elseExpr); break;
          case "list": for (const it of e.items) scanE(it); break;
          case "record": case "struct_lit": for (const en of e.entries) scanE(en.value); break;
          case "struct_with": scanE(e.base); for (const en of e.entries) scanE(en.value); break;
          case "match": scanE(e.subject); for (const a of e.arms) { scanE(a.guard); scanS(a.body); } break;
          case "transact": case "try_block": case "with_ctx": case "within": case "cd": scanS(e.body); break;
          default: break;
        }
      };
      const scanS = (ss: Stmt[]): void => {
        for (const s of ss) {
          if (s.kind === "assign") {
            if (s.typeName && ALL_SIMD_TYPES.has(s.typeName.trim())) hit = true;
            scanE(s.value);
          } else if (s.kind === "index_assign") {
            if (inLoop) hit = true;
            scanE(s.target); scanE(s.index); scanE(s.value);
          } else if (s.kind === "for") {
            scanE(s.iterable);
            const prev = inLoop;
            inLoop = true;
            scanS(s.body);
            inLoop = prev;
          } else if (s.kind === "if") {
            scanE(s.cond); scanS(s.thenBranch); scanS(s.elseBranch);
          } else if (s.kind === "return") {
            scanE(s.value);
          } else if (s.kind === "expr") {
            scanE(s.expr);
          }
        }
      };
      scanS(fn.body);
      directCalls.set(fn.name, calls);
      return hit;
    };
    for (const fn of checked.program.fns) {
      if (fnHasSimdOrHotLoop(fn)) mvClonedNames.add(fn.name);
    }
    // Propagate through call graph so wrapper functions calling SIMD kernels also dispatch once at entry
    let mvChanged = true;
    while (mvChanged) {
      mvChanged = false;
      for (const [fname, calls] of directCalls) {
        if (mvClonedNames.has(fname)) continue;
        for (const c of calls) {
          if (mvClonedNames.has(c)) {
            mvClonedNames.add(fname);
            mvChanged = true;
            break;
          }
        }
      }
    }
  }

  const gpuKernelIdByCpuFn = new Map<string, number>();
  if (options.gpuBackend === "webgpu" && checked.gpuMeta && checked.gpuMeta.kernels.length > 0) {
    checked.gpuMeta.kernels.forEach((k, idx) => {
      gpuKernelIdByCpuFn.set(`__gpu_cpu_${k.name}`, idx);
    });
  }
  let usedNativeGpuDispatch = false;

  const emitOneUserFn = (
    fn: (typeof checked.program.fns)[number],
    tier?: MvTierSpec,
  ): string => {
    const abi = userFnAbis.get(fn.name)!;
    const retStructName = abi.retAbi.startsWith("struct:") ? abi.retAbi.slice(7) : undefined;
    const retSLayout = retStructName ? scalarStructs.get(retStructName) : undefined;
    const retSimdName = abi.retAbi.startsWith("simd:") ? abi.retAbi.slice(5) : undefined;
    const retSimdInfo = retSimdName ? getSimdTypeInfo(retSimdName) : undefined;
    const llRet: string = retSimdInfo
      ? retSimdInfo.llvmVec
      : retSLayout
        ? retSLayout.llTypeName
        : abi.retAbi === "f64"
          ? "double"
          : abi.retAbi === "i1"
            ? "i1"
            : "i64";
    const builderRet: "double" | "i1" | "i64" | "i64int" | `simd:${string}` = retSimdName
      ? `simd:${retSimdName}`
      : retSLayout
        ? "i64"
        : abi.retAbi === "i64"
          ? "i64int"
          : (llRet as "double" | "i1" | "i64");
    const prevSimdTarget = autoStructs.simdTarget;
    const prevCryptoTarget = autoStructs.cryptoTarget;
    if (tier) {
      autoStructs.simdTarget = tier.simdTarget;
      autoStructs.cryptoTarget = tier.cryptoTarget;
    }
    try {
      const b = new LlvmFnBuilder(
        ir,
        strings,
        builderRet,
        true,
        userFnAbis,
        autoStructs,
        retStructName,
        scalarStructs,
        fn.name.startsWith("__std_") || (Boolean(fn.unitOwner) && fn.unitOwner !== (ir.checked.program.unitOwner ?? (ir.checked.program.unitName ? `unit:${ir.checked.program.unitName}` : "__root__"))),
        tier ? mvClonedNames : undefined,
        tier ? `__tier_${tier.name}` : "",
        fn.name,
      );
      const paramRegs = fn.params.map((p, idx) => ({
        name: p.name,
        reg: `%arg${idx}`,
        isMutPtr: !!p.mutable,
        typeName: p.typeName,
        abi: abi.paramAbis[idx],
        nonNeg: abi.nonNegParams?.has(p.name) ?? false,
        ...(abi.paramAbis[idx] === "str"
          ? { strDpReg: `%arg${idx}_dp`, strLenReg: `%arg${idx}_len`, strOkReg: `%arg${idx}_ok` }
          : {}),
      }));
      b.bindLocals(paramRegs, fn.body);
      const retAlign = retSimdInfo ? (retSimdInfo.kind === "vector" ? retSimdInfo.totalBytes : 8) : llRet === "i1" ? 1 : 8;
      const retSlot = b.allocaSlot(llRet, "ret_", retAlign);
      if (retSimdInfo) b.emit(`store ${llRet} zeroinitializer, ptr ${retSlot}, align ${retAlign}`);
      else if (retSLayout) b.emit(`store ${llRet} zeroinitializer, ptr ${retSlot}, align 8`);
      else if (llRet === "double") b.emit(`store double 0.0, ptr ${retSlot}, align 8`);
      else if (llRet === "i1") b.emit(`store i1 false, ptr ${retSlot}, align 1`);
      else if (abi.retAbi === "i64") b.emit(`store i64 0, ptr ${retSlot}, align 8`);
      else b.emit(`store i64 ${VERIN_NULL}, ptr ${retSlot}, align 8`);
      const nativeGpuKernelId = gpuKernelIdByCpuFn.get(fn.name);
      if (nativeGpuKernelId !== undefined && fn.params.length >= 3) {
        usedNativeGpuDispatch = true;
        const gxReg = b.emitI64Expr({ kind: "ident", name: fn.params[0]!.name, span: fn.span });
        const gyReg = b.emitI64Expr({ kind: "ident", name: fn.params[1]!.name, span: fn.span });
        const gzReg = b.emitI64Expr({ kind: "ident", name: fn.params[2]!.name, span: fn.span });
        const kArgCount = fn.params.length - 3;
        const arrLen = Math.max(1, kArgCount);
        const argsSlot = b.allocaSlot(`[${arrLen} x i64]`, "gpu_args_", 8);
        for (let ai = 0; ai < kArgCount; ai++) {
          const vReg = b.emitExpr({ kind: "ident", name: fn.params[ai + 3]!.name, span: fn.span });
          const ptrReg = b.fresh("gp_");
          b.emit(`${ptrReg} = getelementptr inbounds [${arrLen} x i64], ptr ${argsSlot}, i64 0, i64 ${ai}`);
          b.emit(`store i64 ${vReg}, ptr ${ptrReg}, align 8`);
        }
        const okReg = b.fresh("gpu_ok_");
        const isOkReg = b.fresh("gpu_is_ok_");
        const doneLbl = b.freshLabel("gpu_done_");
        const fbLbl = b.freshLabel("gpu_cpu_fb_");
        b.emit(
          `${okReg} = call i32 @verin_gpu_try_dispatch(ptr %m, i32 ${nativeGpuKernelId}, i64 ${gxReg}, i64 ${gyReg}, i64 ${gzReg}, i32 ${kArgCount}, ptr ${argsSlot})`,
        );
        b.emit(`${isOkReg} = icmp ne i32 ${okReg}, 0`);
        b.emitTerm(`br i1 ${isOkReg}, label %${doneLbl}, label %${fbLbl}`);
        b.label(doneLbl);
        const grv = b.fresh("grv_");
        b.emit(`${grv} = load ${llRet}, ptr ${retSlot}, align ${retAlign}`);
        b.emitTerm(`ret ${llRet} ${grv}`);
        b.label(fbLbl);
      }
      for (let i = 0; i < fn.body.length; i++) {
        if (b.isTerminated()) break;
        const st = fn.body[i];
        if (i === fn.body.length - 1 && st.kind === "expr") {
          if (retSimdName) {
            const sv = b.emitSimdTopExpr(st.expr, retSimdName);
            b.emit(`store ${llRet} ${sv}, ptr ${retSlot}, align ${retAlign}`);
          } else if (retSLayout) {
            const sv = b.emitScalarStructExpr(st.expr, retStructName!);
            b.emit(`store ${llRet} ${sv}, ptr ${retSlot}, align 8`);
          } else if (llRet === "double") {
            const d = b.emitNumExpr(st.expr);
            b.emit(`store double ${d}, ptr ${retSlot}, align 8`);
          } else if (abi.retAbi === "i64") {
            const iv = b.emitI64Expr(st.expr);
            b.emit(`store i64 ${iv}, ptr ${retSlot}, align 8`);
          } else if (llRet === "i1") {
            const bv = b.emitBoolExpr(st.expr);
            b.emit(`store i1 ${bv}, ptr ${retSlot}, align 1`);
          } else {
            const v = b.emitReturnValExpr(st.expr);
            b.emit(`store i64 ${v}, ptr ${retSlot}, align 8`);
          }
        } else {
          b.emitStmt(st);
        }
      }
      if (!b.isTerminated()) {
        const rv = b.fresh("rv");
        b.emit(`${rv} = load ${llRet}, ptr ${retSlot}, align ${retAlign}`);
        b.emitTerm(`ret ${llRet} ${rv}`);
      }
      const sigParams = [
        "ptr noalias %m",
        ...fn.params.flatMap((_, i) => {
          const pa = abi.paramAbis[i];
          if (pa === "mutptr") return [`ptr %arg${i}`];
          if (pa.startsWith("simd:")) return [`${getSimdTypeInfo(pa.slice(5))!.llvmVec} %arg${i}`];
          if (pa === "f64") return [`double %arg${i}`];
          if (pa === "i64") return [`i64 %arg${i}`];
          if (pa === "i1") return [`i1 %arg${i}`];
          if (pa === "str") return [`i64 %arg${i}`, `ptr %arg${i}_dp`, `i32 %arg${i}_len`, `i1 %arg${i}_ok`];
          return [`i64 %arg${i}`];
        }),
      ].join(", ");
      const sym = sanitizeSym(fn.name);
      if (tier) {
        const inlineAttr = isSmallLeafFn(fn.name) ? " alwaysinline" : " noinline";
        return b.finish(`define internal fastcc ${llRet} @verin_fn_${sym}__tier_${tier.name}(${sigParams})${inlineAttr} #${tier.attrId}`);
      }
      const inlineAttr = isSmallLeafFn(fn.name) ? " alwaysinline" : "";
      return b.finish(`define internal fastcc ${llRet} @verin_fn_${sym}(${sigParams})${inlineAttr}`);
    } finally {
      autoStructs.simdTarget = prevSimdTarget;
      autoStructs.cryptoTarget = prevCryptoTarget;
    }
  };

  for (const fn of checked.program.fns) {
    if (fn.exportAbi === "C") continue;
    if (mvEnabled && mvClonedNames.has(fn.name)) {
      const abi = userFnAbis.get(fn.name)!;
      const retStructName = abi.retAbi.startsWith("struct:") ? abi.retAbi.slice(7) : undefined;
      const retSLayout = retStructName ? scalarStructs.get(retStructName) : undefined;
      const retSimdName = abi.retAbi.startsWith("simd:") ? abi.retAbi.slice(5) : undefined;
      const retSimdInfo = retSimdName ? getSimdTypeInfo(retSimdName) : undefined;
      const llRet: string = retSimdInfo
        ? retSimdInfo.llvmVec
        : retSLayout
          ? retSLayout.llTypeName
          : abi.retAbi === "f64"
            ? "double"
            : abi.retAbi === "i1"
              ? "i1"
              : "i64";
      const sigParams = [
        "ptr noalias %m",
        ...fn.params.flatMap((_, i) => {
          const pa = abi.paramAbis[i];
          if (pa === "mutptr") return [`ptr %arg${i}`];
          if (pa.startsWith("simd:")) return [`${getSimdTypeInfo(pa.slice(5))!.llvmVec} %arg${i}`];
          if (pa === "f64") return [`double %arg${i}`];
          if (pa === "i64") return [`i64 %arg${i}`];
          if (pa === "i1") return [`i1 %arg${i}`];
          if (pa === "str") return [`i64 %arg${i}`, `ptr %arg${i}_dp`, `i32 %arg${i}_len`, `i1 %arg${i}_ok`];
          return [`i64 %arg${i}`];
        }),
      ].join(", ");
      const callArgs = [
        "ptr %m",
        ...fn.params.flatMap((_, i) => {
          const pa = abi.paramAbis[i];
          if (pa === "mutptr") return [`ptr %arg${i}`];
          if (pa.startsWith("simd:")) return [`${getSimdTypeInfo(pa.slice(5))!.llvmVec} %arg${i}`];
          if (pa === "f64") return [`double %arg${i}`];
          if (pa === "i64") return [`i64 %arg${i}`];
          if (pa === "i1") return [`i1 %arg${i}`];
          if (pa === "str") return [`i64 %arg${i}`, `ptr %arg${i}_dp`, `i32 %arg${i}_len`, `i1 %arg${i}_ok`];
          return [`i64 %arg${i}`];
        }),
      ].join(", ");
      const sym = sanitizeSym(fn.name);
      for (const tier of mvTiers) {
        fnsOut.push(emitOneUserFn(fn, tier));
      }
      mvGlobalsOut.push(`@verin_mv_slot_${sym} = internal global ptr null, align 8`);
      // Emit one-time cached startup dispatch trampoline
      const selectLines: string[] = [];
      let curReg = `@verin_fn_${sym}__tier_${mvTiers[0]!.name}`;
      for (let ti = 1; ti < mvTiers.length; ti++) {
        const t = mvTiers[ti]!;
        const cmpReg = `%mv_c${ti}`;
        const selReg = `%mv_s${ti}`;
        selectLines.push(`  ${cmpReg} = icmp eq i32 %mv_tid, ${t.tierId}`);
        selectLines.push(`  ${selReg} = select i1 ${cmpReg}, ptr @verin_fn_${sym}__tier_${t.name}, ptr ${curReg}`);
        curReg = selReg;
      }
      fnsOut.push([
        `define internal fastcc ${llRet} @verin_fn_${sym}(${sigParams}) {`,
        `entry:`,
        `  %mv_fp0 = load ptr, ptr @verin_mv_slot_${sym}, align 8`,
        `  %mv_null = icmp eq ptr %mv_fp0, null`,
        `  br i1 %mv_null, label %init, label %call_it`,
        `init:`,
        `  %mv_tid = call i32 @verin_cpu_tier_id()`,
        ...selectLines,
        `  store ptr ${curReg}, ptr @verin_mv_slot_${sym}, align 8`,
        `  br label %call_it`,
        `call_it:`,
        `  %mv_fp = phi ptr [ %mv_fp0, %entry ], [ ${curReg}, %init ]`,
        `  %mv_res = musttail call fastcc ${llRet} %mv_fp(${callArgs})`,
        `  ret ${llRet} %mv_res`,
        `}`,
      ].join("\n"));
    } else {
      fnsOut.push(emitOneUserFn(fn));
    }
  }

  // 2. verin_machine_init(ptr %m)
  {
    const b = new LlvmFnBuilder(ir, strings, "void", false, userFnAbis, autoStructs, undefined, scalarStructs);
    for (const inp of checked.program.inputs) {
      const slot = ir.inputFieldByName.get(inp.name)!;
      const p = b.emitFieldPtr(slot.structFieldIdx);
      if (slot.irType === "f64") {
        const cur = b.fresh("ivd");
        const isUnset = b.fresh("iuno");
        const defLbl = b.freshLabel("inp_def");
        const okLbl = b.freshLabel("inp_ok");
        b.emit(`${cur} = load double, ptr ${p}, align 8`);
        b.emit(`${isUnset} = fcmp uno double ${cur}, 0.0`);
        b.emitTerm(`br i1 ${isUnset}, label %${defLbl}, label %${okLbl}`);
        b.label(defLbl);
        const dv = inp.defaultExpr ? b.emitNumExpr(inp.defaultExpr) : "0.0";
        b.emit(`store double ${dv}, ptr ${p}, align 8`);
        b.emitTerm(`br label %${okLbl}`);
        b.label(okLbl);
      } else if (inp.defaultExpr) {
        const cur = b.fresh("iv");
        const isNull = b.fresh("inull");
        const defLbl = b.freshLabel("inp_def");
        const okLbl = b.freshLabel("inp_ok");
        b.emit(`${cur} = load i64, ptr ${p}, align 8`);
        b.emit(`${isNull} = icmp eq i64 ${cur}, ${VERIN_NULL}`);
        b.emitTerm(`br i1 ${isNull}, label %${defLbl}, label %${okLbl}`);
        b.label(defLbl);
        const dv = b.emitExpr(inp.defaultExpr);
        const prom = b.fresh("iprom");
        b.emit(`${prom} = call i64 @verin_promote(ptr %m, i64 ${dv})`);
        b.emit(`store i64 ${prom}, ptr ${p}, align 8`);
        b.emitTerm(`br label %${okLbl}`);
        b.label(okLbl);
      }
    }
    const isTrivialDurableInit = (e: Expr): boolean =>
      e.kind === "int" ||
      e.kind === "float" ||
      e.kind === "bool" ||
      e.kind === "null" ||
      (e.kind === "string" && e.parts.every((pt) => pt.kind === "text"));
    for (const v of checked.program.vars) {
      const slot = ir.rootFieldByName.get(v.name)!;
      const p = b.emitFieldPtr(slot.structFieldIdx);
      if (slot.irType === "f64") {
        const d = b.emitNumExpr(v.init);
        b.emit(`store double ${d}, ptr ${p}, align 8`);
      } else {
        const val = b.emitExpr(v.init);
        if (isTrivialDurableInit(v.init)) {
          b.emit(`store i64 ${val}, ptr ${p}, align 8`);
        } else {
          const prom = b.fresh("rprom");
          b.emit(`${prom} = call i64 @verin_promote(ptr %m, i64 ${val})`);
          b.emit(`store i64 ${prom}, ptr ${p}, align 8`);
        }
      }
    }
    fnsOut.push(b.finish(`define internal void @verin_machine_init(ptr noalias %m)`));
  }

  const specializeStepFast = isOptBetEnabled("step_fast_specialize", true);
  const exprHasTransition = (e: Expr | undefined): boolean => {
    if (!e) return false;
    switch (e.kind) {
      case "match": return e.arms.some((a) => stmtsHaveTransition(a.body));
      case "try_block": case "with_ctx": case "within": case "cd": case "transact": return stmtsHaveTransition(e.body);
      default: return false;
    }
  };
  const stmtsHaveTransition = (ss: Stmt[]): boolean => {
    for (const s of ss) {
      if (s.kind === "transition") return true;
      if (s.kind === "if" && (stmtsHaveTransition(s.thenBranch) || stmtsHaveTransition(s.elseBranch))) return true;
      if (s.kind === "for" && stmtsHaveTransition(s.body)) return true;
      if (s.kind === "while" && stmtsHaveTransition(s.body)) return true;
      if (s.kind === "defer" && stmtsHaveTransition(s.body)) return true;
      if (s.kind === "expr" && exprHasTransition(s.expr)) return true;
      if (s.kind === "assign" && exprHasTransition(s.value)) return true;
    }
    return false;
  };
  const hasAnyTransition =
    stmtsHaveTransition(checked.program.topStmts) ||
    (checked.program.fns ?? []).some((f) => stmtsHaveTransition(f.body)) ||
    checked.states.some(
      (st) =>
        stmtsHaveTransition(st.entry) ||
        stmtsHaveTransition(st.body) ||
        stmtsHaveTransition(st.exit) ||
        st.onHandlers.some((h) => h.target !== undefined || stmtsHaveTransition(h.action)) ||
        st.timers.some((t) => t.target !== undefined || stmtsHaveTransition(t.action)),
    );
  const hasAnyEnterWork = checked.states.some(
    (st) => st.params.length > 0 || st.vars.length > 0 || st.entry.length > 0 || st.body.length > 0 || st.isFinal,
  );
  const hasAnyExitWork = checked.states.some((st) => st.exit.length > 0);
  const hasAnySafety =
    ir.mode !== "raw" && checked.program.invariants.length + checked.program.ensures.length > 0;
  const enterFnSym = specializeStepFast ? "@verin_enter_state_impl" : `@${pfx}machine_enter_state`;
  const exitFnSym = specializeStepFast ? "@verin_exit_state_impl" : `@${pfx}machine_exit_state`;
  const handleFnSym = specializeStepFast ? "@verin_handle_event_impl" : `@${pfx}machine_handle_event`;
  const invFnSym = specializeStepFast ? "@verin_check_invariants_impl" : `@${pfx}machine_check_invariants`;

  // 3. verin_machine_enter_state(ptr %m, i32 %state_id)
  {
    const b = new LlvmFnBuilder(ir, strings, "void", false, userFnAbis, autoStructs, undefined, scalarStructs);
    const doneLbl = b.freshLabel("enter_done");
    const stateLabels = checked.states.map((st) => b.freshLabel(`enter_${sanitizeSym(st.name)}`));
    const cases = checked.states.map((st, idx) => `    i32 ${idx}, label %${stateLabels[idx]}`).join("\n");
    b.emitTerm(`switch i32 %state_id, label %${doneLbl} [\n${cases}\n  ]`);
    checked.states.forEach((st, idx) => {
      b.label(stateLabels[idx]);
      if (st.params.length > 0) {
        const paPtr = b.fresh("pap");
        const paVal = b.fresh("pav");
        b.emit(`${paPtr} = getelementptr inbounds %VerinRtHeader, ptr %m, i32 0, i32 13`);
        b.emit(`${paVal} = load i64, ptr ${paPtr}, align 8`);
        for (let pi = 0; pi < st.params.length; pi++) {
          const sf = ir.stateArgFieldByName.get(st.params[pi]!.name);
          if (!sf) continue;
          const p = b.emitFieldPtr(sf.structFieldIdx);
          const av = b.fresh("parg");
          b.emit(`${av} = call i64 @verin_iter_get(i64 ${paVal}, i32 ${pi})`);
          b.emit(`call void @verin_store_durable(ptr %m, ptr ${p}, i64 ${av})`);
        }
      }
      for (const v of st.vars) {
        const slot = ir.stateVarFieldByName.get(v.name)!;
        const p = b.emitFieldPtr(slot.structFieldIdx);
        const val = b.emitExpr(v.init);
        b.emit(`call void @verin_store_durable(ptr %m, ptr ${p}, i64 ${val})`);
      }
      const enterStmts = [...st.entry, ...st.body];
      if (enterStmts.length > 0) b.bindLocals([], enterStmts);
      if (st.entry.length > 0) b.emitStmts(st.entry);
      if (st.body.length > 0) b.emitStmts(st.body);
      if (st.isFinal && !b.isTerminated()) {
        if (st.params.length === 1) {
          const sf = ir.stateArgFieldByName.get(st.params[0].name);
          if (sf) {
            const argP = b.emitFieldPtr(sf.structFieldIdx);
            const argV = b.fresh("foutv");
            const outP = b.fresh("foutp");
            b.emit(`${argV} = load i64, ptr ${argP}, align 8`);
            b.emit(`${outP} = getelementptr inbounds %VerinRtHeader, ptr %m, i32 0, i32 8`);
            b.emit(`call void @verin_store_durable(ptr %m, ptr ${outP}, i64 ${argV})`);
          }
        }
        const doneP = b.fresh("fdonep");
        b.emit(`${doneP} = getelementptr inbounds %VerinRtHeader, ptr %m, i32 0, i32 4`);
        b.emit(`store i8 1, ptr ${doneP}, align 1`);
      }
      if (!b.isTerminated()) b.emitTerm(`br label %${doneLbl}`);
    });
    b.label(doneLbl);
    b.emitTerm(`ret void`);
    if (specializeStepFast) {
      fnsOut.push(b.finish(`define internal void @verin_enter_state_impl(ptr noalias %m, i32 %state_id)`));
      fnsOut.push(
        `define internal void @${pfx}machine_enter_state(ptr noalias %m, i32 %state_id) {\nentry:\n  tail call void @verin_enter_state_impl(ptr %m, i32 %state_id)\n  ret void\n}`,
      );
    } else {
      fnsOut.push(b.finish(`define internal void @${pfx}machine_enter_state(ptr noalias %m, i32 %state_id)`));
    }
  }

  // 4. verin_machine_exit_state(ptr %m, i32 %state_id)
  {
    const b = new LlvmFnBuilder(ir, strings, "void", false, userFnAbis, autoStructs, undefined, scalarStructs);
    const doneLbl = b.freshLabel("exit_done");
    const stateLabels = checked.states.map((st) => b.freshLabel(`exit_${sanitizeSym(st.name)}`));
    const cases = checked.states.map((st, idx) => `    i32 ${idx}, label %${stateLabels[idx]}`).join("\n");
    b.emitTerm(`switch i32 %state_id, label %${doneLbl} [\n${cases}\n  ]`);
    checked.states.forEach((st, idx) => {
      b.label(stateLabels[idx]);
      if (st.exit.length > 0) {
        b.bindLocals([], st.exit);
        b.emitStmts(st.exit);
      }
      if (!b.isTerminated()) b.emitTerm(`br label %${doneLbl}`);
    });
    b.label(doneLbl);
    b.emitTerm(`ret void`);
    if (specializeStepFast) {
      fnsOut.push(b.finish(`define internal void @verin_exit_state_impl(ptr noalias %m, i32 %state_id)`));
      fnsOut.push(
        `define internal void @${pfx}machine_exit_state(ptr noalias %m, i32 %state_id) {\nentry:\n  tail call void @verin_exit_state_impl(ptr %m, i32 %state_id)\n  ret void\n}`,
      );
    } else {
      fnsOut.push(b.finish(`define internal void @${pfx}machine_exit_state(ptr noalias %m, i32 %state_id)`));
    }
  }

  let handleEventIrBytes = 0;
  // 5. verin_machine_handle_event(ptr %m, i32 %state_id, i32 %event_id) -> i32 (1=handled, 0=refused)
  {
    const b = new LlvmFnBuilder(ir, strings, "i32", false, userFnAbis, autoStructs, undefined, scalarStructs);
    const refusedLbl = b.freshLabel("ev_refused");
    const stateLabels = checked.states.map((st) => b.freshLabel(`on_${sanitizeSym(st.name)}`));
    const cases = checked.states.map((st, idx) => `    i32 ${idx}, label %${stateLabels[idx]}`).join("\n");
    b.emitTerm(`switch i32 %state_id, label %${refusedLbl} [\n${cases}\n  ]`);

    checked.states.forEach((st, idx) => {
      b.label(stateLabels[idx]);
      for (const h of st.onHandlers) {
        const evId = checked.eventIds.get(h.event)!;
        const isWildcard = h.event === "*";
        const nextArmLbl = b.freshLabel("arm_next");
        if (!isWildcard) {
          const matchEv = b.fresh("mev");
          const armLbl = b.freshLabel(`arm_${sanitizeSym(h.event)}`);
          b.emit(`${matchEv} = icmp eq i32 %event_id, ${evId}`);
          b.emitTerm(`br i1 ${matchEv}, label %${armLbl}, label %${nextArmLbl}`);
          b.label(armLbl);
        }

        const paramRegs: Array<{ name: string; reg: string; abi?: "val" | "f64" | "i1"; typeName?: string }> = [];
        const assignedInHandler = new Set<string>();
        const collectAssigned = (ss: Stmt[]) => {
          for (const s of ss) {
            if (s.kind === "assign") assignedInHandler.add(s.name);
            else if (s.kind === "if") { collectAssigned(s.thenBranch); collectAssigned(s.elseBranch); }
            else if (s.kind === "for") { assignedInHandler.add(s.iterVar); collectAssigned(s.body); }
            else if (s.kind === "while") collectAssigned(s.body);
          }
        };
        collectAssigned(h.action);
        for (let pIdx = 0; pIdx < h.params.length; pIdx++) {
          const r = b.fresh("ea");
          b.emit(`${r} = call i64 @verin_event_arg(ptr %m, i32 ${pIdx})`);
          const pName = h.params[pIdx];
          const pTy = h.paramTypes?.[pIdx]?.trim();
          if (
            unboxEventParams &&
            pTy &&
            !assignedInHandler.has(pName) &&
            (LLVM_SCALAR_NUM_TYPES.has(pTy) || enumNameSet.has(pTy))
          ) {
            const d = b.fresh("ead");
            b.emit(`${d} = call double @verin_unbox_f64(i64 ${r})`);
            paramRegs.push({ name: pName, reg: d, abi: "f64", typeName: pTy });
          } else if (unboxEventParams && pTy === "bool" && !assignedInHandler.has(pName)) {
            const tr = b.fresh("eat");
            const bi = b.fresh("eab");
            b.emit(`${tr} = call i32 @verin_is_truthy(i64 ${r})`);
            b.emit(`${bi} = icmp ne i32 ${tr}, 0`);
            paramRegs.push({ name: pName, reg: bi, abi: "i1", typeName: pTy });
          } else {
            paramRegs.push({ name: pName, reg: r, abi: "val", typeName: pTy });
          }
        }
        const scanStmts: Stmt[] = [
          ...(h.guard ? [{ kind: "expr", expr: h.guard } as Stmt] : []),
          ...h.action,
          ...(h.target ? h.target.args.map((a) => ({ kind: "expr", expr: a }) as Stmt) : []),
        ];
        b.bindLocals(paramRegs, scanStmts);

        if (h.guard) {
          const g = b.emitBoolExpr(h.guard);
          const bodyLbl = b.freshLabel("guard_ok");
          b.emitTerm(`br i1 ${g}, label %${bodyLbl}, label %${nextArmLbl}`);
          b.label(bodyLbl);
        }

        if (h.action.length > 0) b.emitStmts(h.action);
        if (!b.isTerminated()) {
          if (h.target) {
            const targetId = checked.stateIds.get(h.target.state)!;
            if (h.target.args.length === 0) {
              b.emit(`call void @verin_transition(ptr %m, i32 ${targetId}, i64 ${VERIN_NULL})`);
            } else {
              const argsL = b.fresh("targs");
              b.emit(`${argsL} = call i64 @verin_list_new(ptr %m)`);
              for (const a of h.target.args) {
                const av = b.emitExpr(a);
                b.emit(`call i64 @verin_list_push(ptr %m, i64 ${argsL}, i64 ${av})`);
              }
              b.emit(`call void @verin_transition(ptr %m, i32 ${targetId}, i64 ${argsL})`);
            }
          }
          b.emitTerm(`ret i32 1`);
        }
        b.clearLocals();
        b.label(nextArmLbl);
      }
      b.emitTerm(`br label %${refusedLbl}`);
    });

    b.label(refusedLbl);
    b.emitTerm(`ret i32 0`);
    if (specializeStepFast) {
      const implIr = b.finish(`define internal i32 @verin_handle_event_impl(ptr noalias %m, i32 %state_id, i32 %event_id)`);
      handleEventIrBytes = implIr.length;
      const isCompact = implIr.length < 24000;
      fnsOut.push(
        isCompact
          ? implIr.replace(
              "define internal i32 @verin_handle_event_impl(ptr noalias %m, i32 %state_id, i32 %event_id) {",
              "define internal i32 @verin_handle_event_impl(ptr noalias %m, i32 %state_id, i32 %event_id) inlinehint {",
            )
          : implIr,
      );
      fnsOut.push(
        `define internal i32 @${pfx}machine_handle_event(ptr noalias %m, i32 %state_id, i32 %event_id) {\nentry:\n  %r = tail call i32 @verin_handle_event_impl(ptr %m, i32 %state_id, i32 %event_id)\n  ret i32 %r\n}`,
      );
    } else {
      fnsOut.push(b.finish(`define internal i32 @${pfx}machine_handle_event(ptr noalias %m, i32 %state_id, i32 %event_id)`));
    }
  }

  // 6. <pfx>machine_check_invariants(ptr %m) -> i32 (1 = ok, -(idx+1) = failed; elided in raw mode!)
  {
    const b = new LlvmFnBuilder(ir, strings, "i32", false, userFnAbis, autoStructs, undefined, scalarStructs);
    if (ir.mode !== "raw") {
      const allSafety = [...checked.program.invariants, ...checked.program.ensures];
      allSafety.forEach((inv, idx) => {
        const ok = b.emitBoolExpr(inv);
        const exp = b.fresh("iexp");
        const failLbl = b.freshLabel("inv_fail");
        const nextLbl = b.freshLabel("inv_ok");
        b.emit(`${exp} = call i1 @llvm.expect.i1(i1 ${ok}, i1 true)`);
        b.emitTerm(`br i1 ${exp}, label %${nextLbl}, label %${failLbl}`);
        b.label(failLbl);
        b.emitTerm(`ret i32 ${-(idx + 1)}`);
        b.label(nextLbl);
      });
    }
    b.emitTerm(`ret i32 1`);
    if (specializeStepFast) {
      fnsOut.push(b.finish(`define internal i32 @verin_check_invariants_impl(ptr noalias %m)`));
      fnsOut.push(
        `define i32 @${pfx}machine_check_invariants(ptr noalias %m) {\nentry:\n  %r = tail call i32 @verin_check_invariants_impl(ptr %m)\n  ret i32 %r\n}`,
      );
    } else {
      fnsOut.push(b.finish(`define i32 @${pfx}machine_check_invariants(ptr noalias %m)`));
    }
  }

  // 7. verin_machine_eval_view(ptr %m, i32 %view_id, ptr %args, i32 %argc) -> i64
  //    + Rank 13 + Opt #4: direct typed C view entrypoints `verin_view_<name>(ptr %m, ...)`!
  //    (Scalar structs use an explicit `ptr noalias %out` out-param for 100% portable C ABI across x86_64/ARM64/Win64!)
  for (const vw of checked.program.views ?? []) {
    const pAbis = vw.params.map((p) => typeToParamAbi(p));
    const rAbi = typeToRetAbi(vw.typeName, vw.body);
    const retStructName = rAbi.startsWith("struct:") ? rAbi.slice(7) : undefined;
    const retSLayout = retStructName ? scalarStructs.get(retStructName) : undefined;
    const llRet: string = retSLayout ? "void" : rAbi === "f64" ? "double" : rAbi === "i1" ? "i1" : "i64";
    const vb = new LlvmFnBuilder(
      ir,
      strings,
      retSLayout ? "void" : (llRet as "double" | "i1" | "i64"),
      true,
      userFnAbis,
      autoStructs,
      undefined,
      scalarStructs,
    );
    const pRegs = vw.params.map((p, i) => ({
      name: p.name,
      reg: `%arg${i}`,
      typeName: p.typeName,
      abi: pAbis[i],
    }));
    vb.bindLocals(pRegs, vw.body);
    if (retSLayout) {
      // Emit body writing into `%out` via an internal helper or direct expression!
      // Wrap body cleanly: if body is a single expr or ends with expr/return, call an internal fastcc view helper!
      const helperName = `@verin_view_impl_${sanitizeSym(vw.name)}`;
      const hb = new LlvmFnBuilder(
        ir,
        strings,
        "i64",
        true,
        userFnAbis,
        autoStructs,
        retStructName,
        scalarStructs,
      );
      hb.bindLocals(pRegs, vw.body);
      const rSlot = hb.allocaSlot(retSLayout.llTypeName, "dv_r_");
      hb.emit(`store ${retSLayout.llTypeName} zeroinitializer, ptr ${rSlot}, align 8`);
      for (let i = 0; i < vw.body.length; i++) {
        if (hb.isTerminated()) break;
        const st = vw.body[i];
        if (i === vw.body.length - 1 && st.kind === "expr") {
          hb.emit(`store ${retSLayout.llTypeName} ${hb.emitScalarStructExpr(st.expr, retStructName!)}, ptr ${rSlot}, align 8`);
        } else {
          hb.emitStmt(st);
        }
      }
      if (!hb.isTerminated()) {
        const rv = hb.fresh("dvr");
        hb.emit(`${rv} = load ${retSLayout.llTypeName}, ptr ${rSlot}, align 8`);
        hb.emitTerm(`ret ${retSLayout.llTypeName} ${rv}`);
      }
      const hSigParams = [
        "ptr noalias %m",
        ...vw.params.map((_, i) => (pAbis[i] === "f64" ? `double %arg${i}` : pAbis[i] === "i1" ? `i1 %arg${i}` : `i64 %arg${i}`)),
      ].join(", ");
      fnsOut.push(hb.finish(`define internal fastcc ${retSLayout.llTypeName} ${helperName}(${hSigParams}) alwaysinline`));

      const callArgs = [
        "ptr %m",
        ...vw.params.map((_, i) => (pAbis[i] === "f64" ? `double %arg${i}` : pAbis[i] === "i1" ? `i1 %arg${i}` : `i64 %arg${i}`)),
      ].join(", ");
      const sigParams = [
        "ptr noalias %m",
        ...vw.params.map((_, i) => (pAbis[i] === "f64" ? `double %arg${i}` : pAbis[i] === "i1" ? `i1 %arg${i}` : `i64 %arg${i}`)),
        "ptr noalias %out",
      ].join(", ");
      fnsOut.push(
        `define void @${pfx}view_${sanitizeSym(vw.name)}(${sigParams}) {\nentry:\n  %res = call fastcc ${retSLayout.llTypeName} ${helperName}(${callArgs})\n  store ${retSLayout.llTypeName} %res, ptr %out, align 8\n  ret void\n}`,
      );
      continue;
    }
    const rSlot = vb.allocaSlot(llRet, "dv_r_");
    if (llRet === "double") vb.emit(`store double 0.0, ptr ${rSlot}, align 8`);
    else if (llRet === "i1") vb.emit(`store i1 false, ptr ${rSlot}, align 1`);
    else vb.emit(`store i64 ${VERIN_NULL}, ptr ${rSlot}, align 8`);
    for (let i = 0; i < vw.body.length; i++) {
      if (vb.isTerminated()) break;
      const st = vw.body[i];
      if (i === vw.body.length - 1 && st.kind === "expr") {
        if (llRet === "double") vb.emit(`store double ${vb.emitNumExpr(st.expr)}, ptr ${rSlot}, align 8`);
        else if (llRet === "i1") vb.emit(`store i1 ${vb.emitBoolExpr(st.expr)}, ptr ${rSlot}, align 1`);
        else vb.emit(`store i64 ${vb.emitExpr(st.expr)}, ptr ${rSlot}, align 8`);
      } else {
        vb.emitStmt(st);
      }
    }
    if (!vb.isTerminated()) {
      const rv = vb.fresh("dvr");
      vb.emit(`${rv} = load ${llRet}, ptr ${rSlot}, align ${llRet === "i1" ? 1 : 8}`);
      vb.emitTerm(`ret ${llRet} ${rv}`);
    }
    const sigParams = [
      "ptr noalias %m",
      ...vw.params.map((_, i) => (pAbis[i] === "f64" ? `double %arg${i}` : pAbis[i] === "i1" ? `i1 %arg${i}` : `i64 %arg${i}`)),
    ].join(", ");
    fnsOut.push(vb.finish(`define ${llRet} @${pfx}view_${sanitizeSym(vw.name)}(${sigParams})`));
  }

  // 7b. Direct exported compute entry points (`export fn` & stateless `unit` `interface` `fn`, #46)
  for (const fn of checked.program.fns) {
    if (!fn.isExported || fn.exportAbi === "C" || fn.typeParams?.length || fn.methodOf) continue;
    const pAbis = fn.params.map((p) => {
      const a = typeToParamAbi(p);
      return a === "f64" || a === "i1" ? a : "val";
    });
    const rawR = typeToRetAbi(fn.returnType, fn.body);
    const llRet: "double" | "i1" | "i64" = rawR === "f64" ? "double" : rawR === "i1" ? "i1" : "i64";
    const eb = new LlvmFnBuilder(
      ir,
      strings,
      llRet,
      true,
      userFnAbis,
      autoStructs,
      undefined,
      scalarStructs,
    );
    const pRegs = fn.params.map((p, i) => ({
      name: p.name,
      reg: `%arg${i}`,
      typeName: p.typeName,
      abi: pAbis[i],
    }));
    eb.bindLocals(pRegs, fn.body);
    const rSlot = eb.allocaSlot(llRet, "ef_r_");
    if (llRet === "double") eb.emit(`store double 0.0, ptr ${rSlot}, align 8`);
    else if (llRet === "i1") eb.emit(`store i1 false, ptr ${rSlot}, align 1`);
    else eb.emit(`store i64 ${VERIN_NULL}, ptr ${rSlot}, align 8`);
    for (let i = 0; i < fn.body.length; i++) {
      if (eb.isTerminated()) break;
      const st = fn.body[i];
      if (i === fn.body.length - 1 && st.kind === "expr") {
        if (llRet === "double") eb.emit(`store double ${eb.emitNumExpr(st.expr)}, ptr ${rSlot}, align 8`);
        else if (llRet === "i1") eb.emit(`store i1 ${eb.emitBoolExpr(st.expr)}, ptr ${rSlot}, align 1`);
        else eb.emit(`store i64 ${eb.emitExpr(st.expr)}, ptr ${rSlot}, align 8`);
      } else {
        eb.emitStmt(st);
      }
    }
    if (!eb.isTerminated()) {
      const rv = eb.fresh("efr");
      eb.emit(`${rv} = load ${llRet}, ptr ${rSlot}, align ${llRet === "i1" ? 1 : 8}`);
      eb.emitTerm(`ret ${llRet} ${rv}`);
    }
    const sigParams = [
      "ptr noalias %m",
      ...fn.params.map((_, i) => (pAbis[i] === "f64" ? `double %arg${i}` : pAbis[i] === "i1" ? `i1 %arg${i}` : `i64 %arg${i}`)),
    ].join(", ");
    const exportSym = isWasm32 ? `verin_export_${sanitizeSym(fn.name)}` : `${pfx}${sanitizeSym(fn.name)}`;
    fnsOut.push(eb.finish(`define ${llRet} @${exportSym}(${sigParams})`));
  }

  // 7b2. Machineless native C-ABI callbacks & entry points (`export "C" fn`, #49)
  for (const fn of checked.program.fns) {
    if (fn.exportAbi !== "C" || fn.typeParams?.length || fn.methodOf) continue;
    const cb = new LlvmFnBuilder(
      ir,
      strings,
      "void",
      true,
      userFnAbis,
      autoStructs,
      undefined,
      scalarStructs,
    );
    const { sig, defaultRet } = cb.sysEmitter.bindExportCParams(fn);
    for (let i = 0; i < fn.body.length; i++) {
      if (cb.isTerminated()) break;
      const st = fn.body[i]!;
      if (i === fn.body.length - 1 && st.kind === "expr" && fn.returnType && fn.returnType.trim() !== "void") {
        cb.sysEmitter.tryEmitExportCReturn(st.expr);
      } else {
        cb.emitStmt(st);
      }
    }
    fnsOut.push(cb.finish(sig, defaultRet));
  }

  // 7c. Zero-copy buffer pointer & length accessors for module-level typed arrays & `soa Struct[]` (#44)
  {
    const exposedBuffers = collectExposedBuffers(checked);
    const rootFieldByName = new Map(ir.fields.filter((f) => f.scope === "root").map((f) => [f.name, f]));
    const structByName = new Map((checked.program.structs ?? []).map((s) => [s.name, s]));
    const ptrRet = isWasm32 ? "i32" : "ptr";
    const toPtrRet = (pReg: string) =>
      isWasm32 ? `  %out = ptrtoint ptr ${pReg} to i32\n  ret i32 %out` : `  ret ptr ${pReg}`;
    for (const bm of exposedBuffers) {
      const rf = rootFieldByName.get(bm.name);
      if (!rf) continue;
      const symName = sanitizeSym(bm.name);
      const bufPfx = isWasm32 ? "verin_" : pfx;
      if (bm.kind === "typed_array") {
        fnsOut.push(
          `define ${ptrRet} @${bufPfx}buf_ptr_${symName}(ptr noalias %m) {\nentry:\n` +
            `  %fp = getelementptr inbounds %MachineState, ptr %m, i32 0, i32 ${rf.structFieldIdx}\n` +
            `  %v = load i64, ptr %fp, align 8\n` +
            `  %raw = and i64 %v, 281474976710655\n` +
            `  %tb = inttoptr i64 %raw to ptr\n` +
            `  %dp_slot = getelementptr inbounds %VerinTypedBuf, ptr %tb, i32 0, i32 7\n` +
            `  %dp = load ptr, ptr %dp_slot, align ${isWasm32 ? 4 : 8}\n` +
            `${toPtrRet("%dp")}\n}`,
        );
        fnsOut.push(
          `define i32 @${bufPfx}buf_len_${symName}(ptr noalias %m) {\nentry:\n` +
            `  %fp = getelementptr inbounds %MachineState, ptr %m, i32 0, i32 ${rf.structFieldIdx}\n` +
            `  %v = load i64, ptr %fp, align 8\n` +
            `  %raw = and i64 %v, 281474976710655\n` +
            `  %tb = inttoptr i64 %raw to ptr\n` +
            `  %lp = getelementptr inbounds %VerinTypedBuf, ptr %tb, i32 0, i32 1\n` +
            `  %len = load i32, ptr %lp, align 4\n` +
            `  ret i32 %len\n}`,
        );
      } else if (bm.kind === "soa" && bm.structName && bm.fields) {
        const st = structByName.get(bm.structName);
        if (!st) continue;
        fnsOut.push(
          `define i32 @${bufPfx}buf_len_${symName}(ptr noalias %m) {\nentry:\n` +
            `  %fp = getelementptr inbounds %MachineState, ptr %m, i32 0, i32 ${rf.structFieldIdx}\n` +
            `  %v = load i64, ptr %fp, align 8\n` +
            `  %raw = and i64 %v, 281474976710655\n` +
            `  %sp = inttoptr i64 %raw to ptr\n` +
            `  %c0p = getelementptr inbounds %VerinStructHdr, ptr %sp, i32 1\n` +
            `  %c0v = load i64, ptr %c0p, align 8\n` +
            `  %c0r = and i64 %c0v, 281474976710655\n` +
            `  %tb = inttoptr i64 %c0r to ptr\n` +
            `  %lp = getelementptr inbounds %VerinTypedBuf, ptr %tb, i32 0, i32 1\n` +
            `  %len = load i32, ptr %lp, align 4\n` +
            `  ret i32 %len\n}`,
        );
        for (const f of bm.fields) {
          const fIdx = st.fields.findIndex((x) => x.name === f.name);
          if (fIdx < 0) continue;
          fnsOut.push(
            `define ${ptrRet} @${bufPfx}buf_ptr_${symName}_${sanitizeSym(f.name)}(ptr noalias %m) {\nentry:\n` +
              `  %fp = getelementptr inbounds %MachineState, ptr %m, i32 0, i32 ${rf.structFieldIdx}\n` +
              `  %v = load i64, ptr %fp, align 8\n` +
              `  %raw = and i64 %v, 281474976710655\n` +
              `  %sp = inttoptr i64 %raw to ptr\n` +
              `  %cfp0 = getelementptr inbounds %VerinStructHdr, ptr %sp, i32 1\n` +
              `  %cp = getelementptr inbounds i64, ptr %cfp0, i32 ${fIdx}\n` +
              `  %cv = load i64, ptr %cp, align 8\n` +
              `  %cr = and i64 %cv, 281474976710655\n` +
              `  %tb = inttoptr i64 %cr to ptr\n` +
              `  %dp_slot = getelementptr inbounds %VerinTypedBuf, ptr %tb, i32 0, i32 7\n` +
              `  %dp = load ptr, ptr %dp_slot, align ${isWasm32 ? 4 : 8}\n` +
              `${toPtrRet("%dp")}\n}`,
          );
        }
      }
    }
  }
  {
    const b = new LlvmFnBuilder(ir, strings, "i64", true, userFnAbis, autoStructs, undefined, scalarStructs);
    const viewDecls = checked.program.views ?? [];
    const defLbl = b.freshLabel("view_none");
    if (viewDecls.length > 0) {
      const vLabels = viewDecls.map((vw) => b.freshLabel(`view_${sanitizeSym(vw.name)}`));
      const cases = viewDecls.map((_, idx) => `    i32 ${idx}, label %${vLabels[idx]}`).join("\n");
      b.emitTerm(`switch i32 %view_id, label %${defLbl} [\n${cases}\n  ]`);
      viewDecls.forEach((vw, idx) => {
        b.label(vLabels[idx]);
        const paramRegs: Array<{ name: string; reg: string; typeName?: string }> = [];
        const canFastArgc =
          isOptBetEnabled("fast_view_argc_check", true) &&
          vw.params.length >= 3 &&
          vw.params.every((p) => !p.defaultExpr);
        if (canFastArgc) {
          const pSlots = vw.params.map((p) => b.allocaSlot("i64", `vp_${sanitizeSym(p.name)}_`));
          const allOk = b.fresh("ha_all");
          const expOk = b.fresh("ha_exp");
          const fastLbl = b.freshLabel("vp_fast");
          const slowLbl = b.freshLabel("vp_slow");
          const joinLbl = b.freshLabel("vp_join");
          b.emit(`${allOk} = icmp sge i32 %argc, ${vw.params.length}`);
          b.emit(`${expOk} = call i1 @llvm.expect.i1(i1 ${allOk}, i1 true)`);
          b.emitTerm(`br i1 ${expOk}, label %${fastLbl}, label %${slowLbl}`);
          b.label(fastLbl);
          for (let pi = 0; pi < vw.params.length; pi++) {
            const ap = b.fresh("ap");
            const av = b.fresh("av");
            b.emit(`${ap} = getelementptr inbounds i64, ptr %args, i32 ${pi}`);
            b.emit(`${av} = load i64, ptr ${ap}, align 8`);
            b.emit(`store i64 ${av}, ptr ${pSlots[pi]}, align 8`);
          }
          b.emitTerm(`br label %${joinLbl}`);
          b.label(slowLbl);
          for (let pi = 0; pi < vw.params.length; pi++) {
            const hasA = b.fresh("has");
            const lLbl = b.freshLabel("vps_l");
            const dLbl = b.freshLabel("vps_d");
            const jLbl = b.freshLabel("vps_j");
            b.emit(`${hasA} = icmp slt i32 ${pi}, %argc`);
            b.emitTerm(`br i1 ${hasA}, label %${lLbl}, label %${dLbl}`);
            b.label(lLbl);
            const ap = b.fresh("aps");
            const av = b.fresh("avs");
            b.emit(`${ap} = getelementptr inbounds i64, ptr %args, i32 ${pi}`);
            b.emit(`${av} = load i64, ptr ${ap}, align 8`);
            b.emit(`store i64 ${av}, ptr ${pSlots[pi]}, align 8`);
            b.emitTerm(`br label %${jLbl}`);
            b.label(dLbl);
            b.emit(`store i64 ${VERIN_NULL}, ptr ${pSlots[pi]}, align 8`);
            b.emitTerm(`br label %${jLbl}`);
            b.label(jLbl);
          }
          b.emitTerm(`br label %${joinLbl}`);
          b.label(joinLbl);
          for (let pi = 0; pi < vw.params.length; pi++) {
            const pv = b.fresh("pv");
            b.emit(`${pv} = load i64, ptr ${pSlots[pi]}, align 8`);
            paramRegs.push({ name: vw.params[pi].name, reg: pv, typeName: vw.params[pi].typeName });
          }
        } else {
          for (let pi = 0; pi < vw.params.length; pi++) {
            const p = vw.params[pi];
            const pSlot = b.allocaSlot("i64", `vp_${sanitizeSym(p.name)}_`);
            const hasArg = b.fresh("ha");
            const loadLbl = b.freshLabel("vp_load");
            const dfltLbl = b.freshLabel("vp_def");
            const joinLbl = b.freshLabel("vp_join");
            b.emit(`${hasArg} = icmp slt i32 ${pi}, %argc`);
            b.emitTerm(`br i1 ${hasArg}, label %${loadLbl}, label %${dfltLbl}`);
            b.label(loadLbl);
            const ap = b.fresh("ap");
            const av = b.fresh("av");
            b.emit(`${ap} = getelementptr inbounds i64, ptr %args, i32 ${pi}`);
            b.emit(`${av} = load i64, ptr ${ap}, align 8`);
            b.emit(`store i64 ${av}, ptr ${pSlot}, align 8`);
            b.emitTerm(`br label %${joinLbl}`);
            b.label(dfltLbl);
            const dv = p.defaultExpr ? b.emitExpr(p.defaultExpr) : VERIN_NULL;
            b.emit(`store i64 ${dv}, ptr ${pSlot}, align 8`);
            b.emitTerm(`br label %${joinLbl}`);
            b.label(joinLbl);
            const pv = b.fresh("pv");
            b.emit(`${pv} = load i64, ptr ${pSlot}, align 8`);
            paramRegs.push({ name: p.name, reg: pv, typeName: p.typeName });
          }
        }
        b.bindLocals(paramRegs, vw.body);
        const resSlot = b.allocaSlot("i64", "vres_");
        b.emit(`store i64 ${VERIN_NULL}, ptr ${resSlot}, align 8`);
        for (let i = 0; i < vw.body.length; i++) {
          if (b.isTerminated()) break;
          const st = vw.body[i];
          if (i === vw.body.length - 1 && st.kind === "expr") {
            const v = b.emitExpr(st.expr);
            b.emit(`store i64 ${v}, ptr ${resSlot}, align 8`);
          } else {
            b.emitStmt(st);
          }
        }
        if (!b.isTerminated()) {
          const rv = b.fresh("vr");
          b.emit(`${rv} = load i64, ptr ${resSlot}, align 8`);
          b.emitTerm(`ret i64 ${rv}`);
        }
        b.clearLocals();
      });
    } else {
      b.emitTerm(`br label %${defLbl}`);
    }
    b.label(defLbl);
    b.emitTerm(`ret i64 ${VERIN_NULL}`);
    fnsOut.push(b.finish(`define i64 @${pfx}machine_eval_view(ptr noalias %m, i32 %view_id, ptr %args, i32 %argc)`));
  }

  // 8. verin_machine_step_fast(ptr %m, i32 %event_id, ptr %args, i32 %argc) -> i32
  //    + verin_machine_step_raw(ptr %m, i32 %event_id, ptr %args, i32 %argc) -> i32 (skips arena reset, journal, invariants, postpone)
  const emitStepFn = (fnName: string, skipArenaReset: boolean, isRawStep: boolean) => {
    const b = new LlvmFnBuilder(ir, strings, "i32", false);
    const doneP = b.fresh("dp");
    const isDone = b.fresh("done");
    const isDoneB = b.fresh("doneb");
    const runLbl = b.freshLabel("step_run");
    const retZero = b.freshLabel("step_refused");
    b.emit(`${doneP} = getelementptr inbounds %VerinRtHeader, ptr %m, i32 0, i32 4`);
    b.emit(`${isDone} = load i8, ptr ${doneP}, align 1`);
    b.emit(`${isDoneB} = icmp ne i8 ${isDone}, 0`);
    b.emitTerm(`br i1 ${isDoneB}, label %${retZero}, label %${runLbl}`);

    b.label(runLbl);
    if (!skipArenaReset) {
      b.emit(`call void @verin_rt_reset_step(ptr %m)`);
    }
    const eaP = b.fresh("eap");
    const ecP = b.fresh("ecp");
    b.emit(`${eaP} = getelementptr inbounds %VerinRtHeader, ptr %m, i32 0, i32 10`);
    b.emit(`store ptr %args, ptr ${eaP}, align 8`);
    b.emit(`${ecP} = getelementptr inbounds %VerinRtHeader, ptr %m, i32 0, i32 11`);
    b.emit(`store i32 %argc, ptr ${ecP}, align 4`);

    const stP = b.fresh("stp");
    const curSt = b.fresh("cst");
    const handled = b.fresh("h");
    const okB = b.fresh("okb");
    const postLbl = b.freshLabel("step_post");
    b.emit(`${stP} = getelementptr inbounds %VerinRtHeader, ptr %m, i32 0, i32 0`);
    b.emit(`${curSt} = load i32, ptr ${stP}, align 4`);
    const inlineHandleAttr = specializeStepFast && !isRawStep && handleEventIrBytes < 20000 ? " alwaysinline" : "";
    b.emit(`${handled} = call i32 ${handleFnSym}(ptr %m, i32 ${curSt}, i32 %event_id)${inlineHandleAttr}`);
    b.emit(`${okB} = icmp ne i32 ${handled}, 0`);
    b.emitTerm(`br i1 ${okB}, label %${postLbl}, label %${retZero}`);

    b.label(postLbl);
    const invCheckLbl = b.freshLabel("step_inv");
    if (!specializeStepFast || hasAnyTransition) {
      const pendP = b.fresh("pendp");
      const transLoopLbl = b.freshLabel("step_trans_loop");
      const transLbl = b.freshLabel("step_trans");
      const afterTransLbl = b.freshLabel("step_after_trans");
      const hopSlot = b.allocaSlot("i32", "hops_");
      b.emit(`store i32 0, ptr ${hopSlot}, align 4`);
      b.emit(`${pendP} = getelementptr inbounds %VerinRtHeader, ptr %m, i32 0, i32 3`);
      const emitPostponeReplay = specializeStepFast ? ir.hasPostpone : !isRawStep || ir.hasPostpone;
      const didTransSlot = emitPostponeReplay ? b.allocaSlot("i32", "didt_") : undefined;
      if (didTransSlot) b.emit(`store i32 0, ptr ${didTransSlot}, align 4`);
      b.emitTerm(`br label %${transLoopLbl}`);

      b.label(transLoopLbl);
      const pendId = b.fresh("pid");
      const curHops = b.fresh("chops");
      const hasTrans = b.fresh("ht");
      const underCap = b.fresh("ucap");
      const doTrans = b.fresh("dotr");
      b.emit(`${pendId} = load i32, ptr ${pendP}, align 4`);
      b.emit(`${curHops} = load i32, ptr ${hopSlot}, align 4`);
      b.emit(`${hasTrans} = icmp sge i32 ${pendId}, 0`);
      b.emit(`${underCap} = icmp slt i32 ${curHops}, 64`);
      b.emit(`${doTrans} = and i1 ${hasTrans}, ${underCap}`);
      b.emitTerm(`br i1 ${doTrans}, label %${transLbl}, label %${afterTransLbl}`);

      b.label(transLbl);
      const nextHops = b.fresh("nhops");
      const liveCurSt = b.fresh("lcst");
      b.emit(`${nextHops} = add i32 ${curHops}, 1`);
      b.emit(`store i32 ${nextHops}, ptr ${hopSlot}, align 4`);
      if (didTransSlot) b.emit(`store i32 1, ptr ${didTransSlot}, align 4`);
      b.emit(`${liveCurSt} = load i32, ptr ${stP}, align 4`);
      if (!specializeStepFast || hasAnyExitWork) {
        b.emit(`call void ${exitFnSym}(ptr %m, i32 ${liveCurSt})`);
      }
      b.emit(`store i32 ${pendId}, ptr ${stP}, align 4`);
      b.emit(`store i32 -1, ptr ${pendP}, align 4`);
      if (!isRawStep) {
        const transKind = strings.intern("transition");
        b.emit(`call void @verin_journal_append(ptr %m, ptr ${transKind.sym}, i32 ${liveCurSt}, i32 ${pendId}, i32 %event_id)`);
      }
      if (!specializeStepFast || hasAnyEnterWork) {
        b.emit(`call void ${enterFnSym}(ptr %m, i32 ${pendId})`);
      }
      b.emitTerm(`br label %${transLoopLbl}`);

      b.label(afterTransLbl);
      if (emitPostponeReplay && didTransSlot) {
        const didT = b.fresh("didtv");
        const didTB = b.fresh("didtb");
        const postReplayLbl = b.freshLabel("step_replay");
        b.emit(`${didT} = load i32, ptr ${didTransSlot}, align 4`);
        b.emit(`${didTB} = icmp ne i32 ${didT}, 0`);
        b.emitTerm(`br i1 ${didTB}, label %${postReplayLbl}, label %${invCheckLbl}`);

        b.label(postReplayLbl);
        // Replay any postponed events in FIFO order after transitioning!
        const popEv = b.allocaSlot("i32", "pev_");
        const popArgc = b.allocaSlot("i32", "pac_");
        const popArgs = b.fresh("pargs");
        b.allocas.push(`  ${popArgs} = alloca [8 x i64], align 8`);
        const repHead = b.freshLabel("rep_head");
        const repBody = b.freshLabel("rep_body");
        b.emitTerm(`br label %${repHead}`);
        b.label(repHead);
        const hasPop = b.fresh("hp");
        const hasPopB = b.fresh("hpb");
        b.emit(`${hasPop} = call i32 @verin_pop_postponed(ptr %m, ptr ${popEv}, ptr ${popArgs}, ptr ${popArgc})`);
        b.emit(`${hasPopB} = icmp ne i32 ${hasPop}, 0`);
        b.emitTerm(`br i1 ${hasPopB}, label %${repBody}, label %${invCheckLbl}`);
        b.label(repBody);
        const rEv = b.fresh("rev");
        const rAc = b.fresh("rac");
        b.emit(`${rEv} = load i32, ptr ${popEv}, align 4`);
        b.emit(`${rAc} = load i32, ptr ${popArgc}, align 4`);
        b.emit(`call i32 @${fnName}(ptr %m, i32 ${rEv}, ptr ${popArgs}, i32 ${rAc})`);
        b.emitTerm(`br label %${repHead}`);
      } else {
        b.emitTerm(`br label %${invCheckLbl}`);
      }
    } else {
      b.emitTerm(`br label %${invCheckLbl}`);
    }

    b.label(invCheckLbl);
    if (!isRawStep && (!specializeStepFast || hasAnySafety)) {
      const invFlagP = b.fresh("ifp");
      const invFlag = b.fresh("ifv");
      const doInv = b.fresh("doinv");
      const runInvLbl = b.freshLabel("step_do_inv");
      const okRetLbl = b.freshLabel("step_ok");
      b.emit(`${invFlagP} = getelementptr inbounds %VerinRtHeader, ptr %m, i32 0, i32 5`);
      b.emit(`${invFlag} = load i8, ptr ${invFlagP}, align 1`);
      b.emit(`${doInv} = icmp ne i8 ${invFlag}, 0`);
      b.emitTerm(`br i1 ${doInv}, label %${runInvLbl}, label %${okRetLbl}`);

      b.label(runInvLbl);
      const invRes = b.fresh("ires");
      const invBad = b.fresh("ibad");
      const invExp = b.fresh("iexp");
      const trapLbl = b.freshLabel("step_inv_trap");
      b.emit(`${invRes} = call i32 ${invFnSym}(ptr %m)`);
      b.emit(`${invBad} = icmp slt i32 ${invRes}, 0`);
      b.emit(`${invExp} = call i1 @llvm.expect.i1(i1 ${invBad}, i1 false)`);
      b.emitTerm(`br i1 ${invExp}, label %${trapLbl}, label %${okRetLbl}`);

      b.label(trapLbl);
      const invIdx = b.fresh("iidx");
      const negRes = b.fresh("nres");
      b.emit(`${negRes} = sub nsw i32 0, ${invRes}`);
      b.emit(`${invIdx} = sub nsw i32 ${negRes}, 1`);
      b.emit(`call void @verin_trap_invariant(ptr %m, i32 ${invIdx}) cold`);
      b.emitTerm(`unreachable`);

      b.label(okRetLbl);
    }
    b.emitTerm(`ret i32 1`);

    b.label(retZero);
    b.emitTerm(`ret i32 0`);
    const stepHint = specializeStepFast && !isRawStep && handleEventIrBytes < 20000 ? " inlinehint" : "";
    fnsOut.push(b.finish(`define i32 @${fnName}(ptr noalias %m, i32 %event_id, ptr %args, i32 %argc)${stepHint}`));
  };
  emitStepFn(`${pfx}machine_step_fast`, false, ir.mode === "raw");
  emitStepFn(`${pfx}machine_step_raw`, true, true);

  // 8b. verin_machine_snapshot_json(ptr %m) -> i64 (VerinStr containing durable JSON snapshot)
  {
    const b = new LlvmFnBuilder(ir, strings, "i64", false);
    const snap = b.fresh("sn");
    const rvars = b.fresh("rv");
    b.emit(`${snap} = call i64 @verin_rec_new(ptr %m)`);
    b.emit(`${rvars} = call i64 @verin_rec_new(ptr %m)`);
    const stP = b.fresh("stp");
    const stId = b.fresh("stid");
    const stD = b.fresh("std");
    const stV = b.fresh("stv");
    b.emit(`${stP} = getelementptr inbounds %VerinRtHeader, ptr %m, i32 0, i32 0`);
    b.emit(`${stId} = load i32, ptr ${stP}, align 4`);
    b.emit(`${stD} = sitofp i32 ${stId} to double`);
    b.emit(`${stV} = call i64 @verin_box_f64(double ${stD})`);
    const kStateId = strings.intern("state_id");
    b.emit(`call i64 @verin_rec_set_sstr(ptr %m, i64 ${snap}, ptr ${kStateId.sstrSym}, i64 ${stV})`);
    // Also serialize human-readable `state` name (matches WASM Snapshot format 1:1!)
    const kState = strings.intern("state");
    const stNameSlot = b.fresh("stname_p");
    b.allocas.push(`${stNameSlot} = alloca i64, align 8`);
    const stEmpty = b.emitStrLit("");
    b.emit(`store i64 ${stEmpty}, ptr ${stNameSlot}, align 8`);
    const stDoneLbl = b.freshLabel("sn_st_done");
    for (let si = 0; si < ir.states.length; si++) {
      const stMeta = ir.states[si];
      const matchLbl = b.freshLabel(`sn_st_m${si}`);
      const nextLbl = b.freshLabel(`sn_st_n${si}`);
      const cmp = b.fresh("sn_sc");
      b.emit(`${cmp} = icmp eq i32 ${stId}, ${stMeta.id}`);
      b.emitTerm(`br i1 ${cmp}, label %${matchLbl}, label %${nextLbl}`);
      b.label(matchLbl);
      const sv = b.emitStrLit(stMeta.name);
      b.emit(`store i64 ${sv}, ptr ${stNameSlot}, align 8`);
      b.emitTerm(`br label %${stDoneLbl}`);
      b.label(nextLbl);
    }
    b.emitTerm(`br label %${stDoneLbl}`);
    b.label(stDoneLbl);
    const stNameVal = b.fresh("stname_v");
    b.emit(`${stNameVal} = load i64, ptr ${stNameSlot}, align 8`);
    b.emit(`call i64 @verin_rec_set_sstr(ptr %m, i64 ${snap}, ptr ${kState.sstrSym}, i64 ${stNameVal})`);
    const kVer = strings.intern("version");
    const vVer = b.emitStrLit(ir.version);
    b.emit(`call i64 @verin_rec_set_sstr(ptr %m, i64 ${snap}, ptr ${kVer.sstrSym}, i64 ${vVer})`);
    const kDone = strings.intern("done");
    const dp = b.fresh("dp");
    const dv = b.fresh("dv");
    const db = b.fresh("db");
    b.emit(`${dp} = getelementptr inbounds %VerinRtHeader, ptr %m, i32 0, i32 4`);
    b.emit(`${dv} = load i8, ptr ${dp}, align 1`);
    b.emit(`${db} = icmp ne i8 ${dv}, 0`);
    const dBox = b.emitBoxBool(db);
    b.emit(`call i64 @verin_rec_set_sstr(ptr %m, i64 ${snap}, ptr ${kDone.sstrSym}, i64 ${dBox})`);

    for (const f of ir.fields) {
      if (f.scope !== "root" || f.sealed || f.transient) continue;
      const fp = b.emitFieldPtr(f.structFieldIdx);
      const fk = strings.intern(f.name);
      if (f.irType === "f64") {
        const d = b.fresh("fd");
        const bv = b.fresh("fb");
        b.emit(`${d} = load double, ptr ${fp}, align 8`);
        b.emit(`${bv} = call i64 @verin_box_f64(double ${d})`);
        b.emit(`call i64 @verin_rec_set_sstr(ptr %m, i64 ${rvars}, ptr ${fk.sstrSym}, i64 ${bv})`);
      } else {
        const v = b.fresh("fv");
        b.emit(`${v} = load i64, ptr ${fp}, align 8`);
        b.emit(`call i64 @verin_rec_set_sstr(ptr %m, i64 ${rvars}, ptr ${fk.sstrSym}, i64 ${v})`);
      }
    }
    const kRootVars = strings.intern("rootVars");
    b.emit(`call i64 @verin_rec_set_sstr(ptr %m, i64 ${snap}, ptr ${kRootVars.sstrSym}, i64 ${rvars})`);
    const jlen = b.fresh("jl");
    const jld = b.fresh("jld");
    const jlv = b.fresh("jlv");
    b.emit(`${jlen} = call i32 @verin_journal_len(ptr %m)`);
    b.emit(`${jld} = sitofp i32 ${jlen} to double`);
    b.emit(`${jlv} = call i64 @verin_box_f64(double ${jld})`);
    const kJlen = strings.intern("journalLen");
    b.emit(`call i64 @verin_rec_set_sstr(ptr %m, i64 ${snap}, ptr ${kJlen.sstrSym}, i64 ${jlv})`);
    const outJson = b.fresh("sjson");
    b.emit(`${outJson} = call i64 @verin_json_encode(ptr %m, i64 ${snap})`);
    b.emitTerm(`ret i64 ${outJson}`);
    fnsOut.push(b.finish(`define i64 @${pfx}machine_snapshot_json(ptr noalias %m)`));
  }

  // 8c. <pfx>machine_migrate(ptr %m, i32 %mig_idx) -> i32 (1 = ran, 0 = unknown idx)
  const migrations = checked.program.migrations ?? [];
  {
    const b = new LlvmFnBuilder(ir, strings, "i32", false, userFnAbis, autoStructs, undefined, scalarStructs);
    if (migrations.length > 0) {
      b.bindLocals([], migrations.flatMap((m) => m.body));
    }
    for (let mi = 0; mi < migrations.length; mi++) {
      const mig = migrations[mi];
      const hitLbl = b.freshLabel(`mig_hit_${mi}`);
      const nextLbl = b.freshLabel(`mig_next_${mi}`);
      const cmp = b.fresh("mig_c");
      b.emit(`${cmp} = icmp eq i32 %mig_idx, ${mi}`);
      b.emitTerm(`br i1 ${cmp}, label %${hitLbl}, label %${nextLbl}`);
      b.label(hitLbl);
      b.emitStmts(mig.body);
      if (!b.isTerminated()) b.emitTerm(`ret i32 1`);
      b.label(nextLbl);
    }
    b.emitTerm(`ret i32 0`);
    fnsOut.push(b.finish(`define i32 @${pfx}machine_migrate(ptr noalias %m, i32 %mig_idx)`));
  }

  // 8d. verin_machine_restore_json(ptr %m, i64 %json_str) -> i32
  // Returns: 0 = restored cleanly, 1 = restored + migrated, -1 = bad JSON, -2 = unknown state, -3 = unsupported version, -4 = invariant violated
  {
    const b = new LlvmFnBuilder(ir, strings, "i32", false);
    // 0. Release any previously-held durable heap values before re-initializing slots (safe for repeated restore calls)
    for (const f of ir.fields) {
      if (f.irType === "val" && f.scope !== "input") {
        const p = b.emitFieldPtr(f.structFieldIdx);
        const oldV = b.fresh("rst_old");
        b.emit(`${oldV} = load i64, ptr ${p}, align 8`);
        b.emit(`call void @verin_release_val(i64 ${oldV})`);
        b.emit(`store i64 ${VERIN_NULL}, ptr ${p}, align 8`);
      }
    }
    // 1. Initialize all vars (ensuring new v2 vars AND transient vars have their declared defaults!)
    b.emit(`call void @verin_machine_init(ptr %m)`);
    const dec = b.fresh("rdec");
    const isRec = b.fresh("risrec");
    const isRecB = b.fresh("risrec_b");
    b.emit(`${dec} = call i64 @verin_json_decode(ptr %m, i64 %json_str)`);
    b.emit(`${isRec} = call i32 @verin_is_record(i64 ${dec})`);
    b.emit(`${isRecB} = icmp ne i32 ${isRec}, 0`);
    const okJsonLbl = b.freshLabel("rst_json_ok");
    const badJsonLbl = b.freshLabel("rst_json_bad");
    b.emitTerm(`br i1 ${isRecB}, label %${okJsonLbl}, label %${badJsonLbl}`);
    b.label(badJsonLbl);
    b.emitTerm(`ret i32 -1`);
    b.label(okJsonLbl);

    // 2. Restore state_id (prefer human-readable `state` name, fallback to `state_id`)
    const kState = strings.intern("state");
    const kStateId = strings.intern("state_id");
    const resolvedSt = b.fresh("rst_stid_p");
    b.allocas.push(`${resolvedSt} = alloca i32, align 4`);
    b.emit(`store i32 -1, ptr ${resolvedSt}, align 4`);
    const hasStName = b.fresh("rst_hsn");
    const hasStNameB = b.fresh("rst_hsn_b");
    b.emit(`${hasStName} = call i32 @verin_has_prop_sstr(i64 ${dec}, ptr ${kState.sstrSym})`);
    b.emit(`${hasStNameB} = icmp ne i32 ${hasStName}, 0`);
    const tryNameLbl = b.freshLabel("rst_try_name");
    const tryIdLbl = b.freshLabel("rst_try_id");
    const stResolvedLbl = b.freshLabel("rst_st_resolved");
    b.emitTerm(`br i1 ${hasStNameB}, label %${tryNameLbl}, label %${tryIdLbl}`);
    b.label(tryNameLbl);
    const stNameV = b.fresh("rst_snv");
    b.emit(`${stNameV} = call i64 @verin_get_prop_sstr(ptr %m, i64 ${dec}, ptr ${kState.sstrSym})`);
    for (let si = 0; si < ir.states.length; si++) {
      const stMeta = ir.states[si];
      const mLbl = b.freshLabel(`rst_nm_m${si}`);
      const nLbl = b.freshLabel(`rst_nm_n${si}`);
      const lit = b.emitStrLit(stMeta.name);
      const eq = b.fresh("rst_nmeq");
      const eqB = b.fresh("rst_nmeqb");
      b.emit(`${eq} = call i32 @verin_val_eq_i32(i64 ${stNameV}, i64 ${lit})`);
      b.emit(`${eqB} = icmp ne i32 ${eq}, 0`);
      b.emitTerm(`br i1 ${eqB}, label %${mLbl}, label %${nLbl}`);
      b.label(mLbl);
      b.emit(`store i32 ${stMeta.id}, ptr ${resolvedSt}, align 4`);
      b.emitTerm(`br label %${stResolvedLbl}`);
      b.label(nLbl);
    }
    b.emitTerm(`br label %${tryIdLbl}`);
    b.label(tryIdLbl);
    const hasStId = b.fresh("rst_hsid");
    const hasStIdB = b.fresh("rst_hsid_b");
    b.emit(`${hasStId} = call i32 @verin_has_prop_sstr(i64 ${dec}, ptr ${kStateId.sstrSym})`);
    b.emit(`${hasStIdB} = icmp ne i32 ${hasStId}, 0`);
    const loadIdLbl = b.freshLabel("rst_load_id");
    b.emitTerm(`br i1 ${hasStIdB}, label %${loadIdLbl}, label %${stResolvedLbl}`);
    b.label(loadIdLbl);
    const stIdV = b.fresh("rst_sidv");
    const stIdI = b.fresh("rst_sidi");
    b.emit(`${stIdV} = call i64 @verin_get_prop_sstr(ptr %m, i64 ${dec}, ptr ${kStateId.sstrSym})`);
    b.emit(`${stIdI} = call i32 @verin_unbox_i32(i64 ${stIdV})`);
    const validId = b.fresh("rst_vid");
    const validGe = b.fresh("rst_vge");
    const validLt = b.fresh("rst_vlt");
    b.emit(`${validGe} = icmp sge i32 ${stIdI}, 0`);
    b.emit(`${validLt} = icmp slt i32 ${stIdI}, ${ir.states.length}`);
    b.emit(`${validId} = and i1 ${validGe}, ${validLt}`);
    const storeIdLbl = b.freshLabel("rst_store_id");
    b.emitTerm(`br i1 ${validId}, label %${storeIdLbl}, label %${stResolvedLbl}`);
    b.label(storeIdLbl);
    b.emit(`store i32 ${stIdI}, ptr ${resolvedSt}, align 4`);
    b.emitTerm(`br label %${stResolvedLbl}`);

    b.label(stResolvedLbl);
    const finalStId = b.fresh("rst_fst");
    const stOk = b.fresh("rst_stok");
    b.emit(`${finalStId} = load i32, ptr ${resolvedSt}, align 4`);
    b.emit(`${stOk} = icmp sge i32 ${finalStId}, 0`);
    const stValidLbl = b.freshLabel("rst_st_valid");
    const stBadLbl = b.freshLabel("rst_st_bad");
    b.emitTerm(`br i1 ${stOk}, label %${stValidLbl}, label %${stBadLbl}`);
    b.label(stBadLbl);
    b.emitTerm(`ret i32 -2`);
    b.label(stValidLbl);
    const hdrStP = b.fresh("rst_hstp");
    b.emit(`${hdrStP} = getelementptr inbounds %VerinRtHeader, ptr %m, i32 0, i32 0`);
    b.emit(`store i32 ${finalStId}, ptr ${hdrStP}, align 4`);

    // Restore `done` flag if present
    const kDone = strings.intern("done");
    const hasDone = b.fresh("rst_hdone");
    const hasDoneB = b.fresh("rst_hdone_b");
    b.emit(`${hasDone} = call i32 @verin_has_prop_sstr(i64 ${dec}, ptr ${kDone.sstrSym})`);
    b.emit(`${hasDoneB} = icmp ne i32 ${hasDone}, 0`);
    const setDoneLbl = b.freshLabel("rst_set_done");
    const afterDoneLbl = b.freshLabel("rst_after_done");
    b.emitTerm(`br i1 ${hasDoneB}, label %${setDoneLbl}, label %${afterDoneLbl}`);
    b.label(setDoneLbl);
    const doneV = b.fresh("rst_dv");
    const doneT = b.fresh("rst_dt");
    const doneB = b.fresh("rst_db");
    const hdrDoneP = b.fresh("rst_hdp");
    b.emit(`${doneV} = call i64 @verin_get_prop_sstr(ptr %m, i64 ${dec}, ptr ${kDone.sstrSym})`);
    b.emit(`${doneT} = call i32 @verin_is_truthy(i64 ${doneV})`);
    b.emit(`${doneB} = trunc i32 ${doneT} to i8`);
    b.emit(`${hdrDoneP} = getelementptr inbounds %VerinRtHeader, ptr %m, i32 0, i32 4`);
    b.emit(`store i8 ${doneB}, ptr ${hdrDoneP}, align 1`);
    b.emitTerm(`br label %${afterDoneLbl}`);
    b.label(afterDoneLbl);

    // 3. Restore durable rootVars (skipping `sealed` and `transient` vars!)
    const kRootVars = strings.intern("rootVars");
    const hasRv = b.fresh("rst_hrv");
    const hasRvB = b.fresh("rst_hrv_b");
    b.emit(`${hasRv} = call i32 @verin_has_prop_sstr(i64 ${dec}, ptr ${kRootVars.sstrSym})`);
    b.emit(`${hasRvB} = icmp ne i32 ${hasRv}, 0`);
    const loadRvLbl = b.freshLabel("rst_load_rv");
    const afterRvLbl = b.freshLabel("rst_after_rv");
    b.emitTerm(`br i1 ${hasRvB}, label %${loadRvLbl}, label %${afterRvLbl}`);
    b.label(loadRvLbl);
    const rvarsV = b.fresh("rst_rvv");
    const rvarsIsRec = b.fresh("rst_rvir");
    const rvarsIsRecB = b.fresh("rst_rvir_b");
    b.emit(`${rvarsV} = call i64 @verin_get_prop_sstr(ptr %m, i64 ${dec}, ptr ${kRootVars.sstrSym})`);
    b.emit(`${rvarsIsRec} = call i32 @verin_is_record(i64 ${rvarsV})`);
    b.emit(`${rvarsIsRecB} = icmp ne i32 ${rvarsIsRec}, 0`);
    const copyRvLbl = b.freshLabel("rst_copy_rv");
    b.emitTerm(`br i1 ${rvarsIsRecB}, label %${copyRvLbl}, label %${afterRvLbl}`);
    b.label(copyRvLbl);
    for (const f of ir.fields) {
      if (f.scope !== "root" || f.sealed || f.transient) continue;
      const fk = strings.intern(f.name);
      const hp = b.fresh("rst_hf");
      const hpb = b.fresh("rst_hfb");
      const setLbl = b.freshLabel(`rst_f_set_${f.structFieldIdx}`);
      const skipLbl = b.freshLabel(`rst_f_skip_${f.structFieldIdx}`);
      b.emit(`${hp} = call i32 @verin_has_prop_sstr(i64 ${rvarsV}, ptr ${fk.sstrSym})`);
      b.emit(`${hpb} = icmp ne i32 ${hp}, 0`);
      b.emitTerm(`br i1 ${hpb}, label %${setLbl}, label %${skipLbl}`);
      b.label(setLbl);
      const fv = b.fresh("rst_fv");
      b.emit(`${fv} = call i64 @verin_get_prop_sstr(ptr %m, i64 ${rvarsV}, ptr ${fk.sstrSym})`);
      const fp = b.emitFieldPtr(f.structFieldIdx);
      if (f.irType === "f64") {
        const fd = b.fresh("rst_fd");
        b.emit(`${fd} = call double @verin_unbox_f64(i64 ${fv})`);
        b.emit(`store double ${fd}, ptr ${fp}, align 8`);
      } else {
        b.emit(`call void @verin_restore_slot(ptr %m, ptr ${fp}, i64 ${fv})`);
      }
      b.emitTerm(`br label %${skipLbl}`);
      b.label(skipLbl);
    }
    b.emitTerm(`br label %${afterRvLbl}`);
    b.label(afterRvLbl);

    // 4. Version check + automatic `migrate from vN`
    const migFlag = b.fresh("rst_mig_p");
    b.allocas.push(`${migFlag} = alloca i32, align 4`);
    b.emit(`store i32 0, ptr ${migFlag}, align 4`);
    const kVer = strings.intern("version");
    const hasVer = b.fresh("rst_hv");
    const hasVerB = b.fresh("rst_hvb");
    b.emit(`${hasVer} = call i32 @verin_has_prop_sstr(i64 ${dec}, ptr ${kVer.sstrSym})`);
    b.emit(`${hasVerB} = icmp ne i32 ${hasVer}, 0`);
    const chkVerLbl = b.freshLabel("rst_chk_ver");
    const afterVerLbl = b.freshLabel("rst_after_ver");
    b.emitTerm(`br i1 ${hasVerB}, label %${chkVerLbl}, label %${afterVerLbl}`);
    b.label(chkVerLbl);
    const snapVer = b.fresh("rst_sv");
    const curVerLit = b.emitStrLit(ir.version);
    const verEq = b.fresh("rst_veq");
    const verEqB = b.fresh("rst_veqb");
    b.emit(`${snapVer} = call i64 @verin_get_prop_sstr(ptr %m, i64 ${dec}, ptr ${kVer.sstrSym})`);
    b.emit(`${verEq} = call i32 @verin_val_eq_i32(i64 ${snapVer}, i64 ${curVerLit})`);
    b.emit(`${verEqB} = icmp ne i32 ${verEq}, 0`);
    const needMigLbl = b.freshLabel("rst_need_mig");
    b.emitTerm(`br i1 ${verEqB}, label %${afterVerLbl}, label %${needMigLbl}`);
    b.label(needMigLbl);
    for (let mi = 0; mi < migrations.length; mi++) {
      const mig = migrations[mi];
      const migVerLit = b.emitStrLit(mig.fromVersion);
      const meq = b.fresh("rst_meq");
      const meqB = b.fresh("rst_meqb");
      const runLbl = b.freshLabel(`rst_run_mig_${mi}`);
      const nextLbl = b.freshLabel(`rst_next_mig_${mi}`);
      b.emit(`${meq} = call i32 @verin_val_eq_i32(i64 ${snapVer}, i64 ${migVerLit})`);
      b.emit(`${meqB} = icmp ne i32 ${meq}, 0`);
      b.emitTerm(`br i1 ${meqB}, label %${runLbl}, label %${nextLbl}`);
      b.label(runLbl);
      b.emit(`call i32 @${pfx}machine_migrate(ptr %m, i32 ${mi})`);
      b.emit(`store i32 1, ptr ${migFlag}, align 4`);
      b.emitTerm(`br label %${afterVerLbl}`);
      b.label(nextLbl);
    }
    // No migration handler matched snapVer -> fail closed (-3)!
    b.emitTerm(`ret i32 -3`);

    // 5. Post-restore / post-migration invariant verification (fail closed: -4!)
    b.label(afterVerLbl);
    if (checked.program.invariants.length > 0) {
      const invRes = b.fresh("rst_inv");
      const invFail = b.fresh("rst_invf");
      const invBadLbl = b.freshLabel("rst_inv_bad");
      const invOkLbl = b.freshLabel("rst_inv_ok");
      b.emit(`${invRes} = call i32 @${pfx}machine_check_invariants(ptr %m)`);
      b.emit(`${invFail} = icmp slt i32 ${invRes}, 0`);
      b.emitTerm(`br i1 ${invFail}, label %${invBadLbl}, label %${invOkLbl}`);
      b.label(invBadLbl);
      b.emitTerm(`ret i32 -4`);
      b.label(invOkLbl);
    }
    const retCode = b.fresh("rst_rc");
    b.emit(`${retCode} = load i32, ptr ${migFlag}, align 4`);
    b.emitTerm(`ret i32 ${retCode}`);
    fnsOut.push(b.finish(`define i32 @${pfx}machine_restore_json(ptr noalias %m, i64 %json_str)`));
  }

  // 8e. <pfx>machine_set_inputs_json(ptr %m, ptr %buf, size_t %len) -> i32 (count set, or -1 on invalid JSON)
  {
    const b = new LlvmFnBuilder(ir, strings, "i32", false);
    const badLbl = b.freshLabel("sinp_bad");
    const parseLbl = b.freshLabel("sinp_parse");
    const nullBuf = b.fresh("sinp_nb");
    const zeroLen = b.fresh("sinp_zl");
    const isBad = b.fresh("sinp_badc");
    b.emit(`${nullBuf} = icmp eq ptr %buf, null`);
    b.emit(`${zeroLen} = icmp eq ${sizeTy} %len, 0`);
    b.emit(`${isBad} = or i1 ${nullBuf}, ${zeroLen}`);
    b.emitTerm(`br i1 ${isBad}, label %${badLbl}, label %${parseLbl}`);
    b.label(badLbl);
    b.emitTerm(`ret i32 -1`);
    b.label(parseLbl);
    const len32 = isWasm32 ? "%len" : (() => { const r = b.fresh("sinp_l32"); b.emit(`${r} = trunc i64 %len to i32`); return r; })();
    const sv = b.fresh("sinp_sv");
    const dec = b.fresh("sinp_dec");
    const isRec = b.fresh("sinp_ir");
    const isRecB = b.fresh("sinp_irb");
    const okRecLbl = b.freshLabel("sinp_okrec");
    const badRecLbl = b.freshLabel("sinp_badrec");
    b.emit(`${sv} = call i64 @verin_str_lit(ptr %m, ptr %buf, i32 ${len32})`);
    b.emit(`${dec} = call i64 @verin_json_decode(ptr %m, i64 ${sv})`);
    b.emit(`${isRec} = call i32 @verin_is_record(i64 ${dec})`);
    b.emit(`${isRecB} = icmp ne i32 ${isRec}, 0`);
    b.emitTerm(`br i1 ${isRecB}, label %${okRecLbl}, label %${badRecLbl}`);
    b.label(badRecLbl);
    b.emit(`call void @verin_rt_reset_step(ptr %m)`);
    b.emitTerm(`ret i32 -1`);
    b.label(okRecLbl);
    const cntSlot = b.allocaSlot("i32", "sinp_c_");
    b.emit(`store i32 0, ptr ${cntSlot}, align 4`);
    for (const f of ir.fields) {
      if (f.scope !== "input") continue;
      const fk = strings.intern(f.name);
      const hp = b.fresh("sinp_hf");
      const hpb = b.fresh("sinp_hfb");
      const setLbl = b.freshLabel(`sinp_set_${f.structFieldIdx}`);
      const skipLbl = b.freshLabel(`sinp_skip_${f.structFieldIdx}`);
      b.emit(`${hp} = call i32 @verin_has_prop_sstr(i64 ${dec}, ptr ${fk.sstrSym})`);
      b.emit(`${hpb} = icmp ne i32 ${hp}, 0`);
      b.emitTerm(`br i1 ${hpb}, label %${setLbl}, label %${skipLbl}`);
      b.label(setLbl);
      const fv = b.fresh("sinp_fv");
      b.emit(`${fv} = call i64 @verin_get_prop_sstr(ptr %m, i64 ${dec}, ptr ${fk.sstrSym})`);
      const fp = b.emitFieldPtr(f.structFieldIdx);
      if (f.irType === "f64") {
        const fd = b.fresh("sinp_fd");
        b.emit(`${fd} = call double @verin_unbox_f64(i64 ${fv})`);
        b.emit(`store double ${fd}, ptr ${fp}, align 8`);
      } else {
        b.emit(`call void @verin_store_durable(ptr %m, ptr ${fp}, i64 ${fv})`);
      }
      const cOld = b.fresh("sinp_co");
      const cNew = b.fresh("sinp_cn");
      b.emit(`${cOld} = load i32, ptr ${cntSlot}, align 4`);
      b.emit(`${cNew} = add nsw i32 ${cOld}, 1`);
      b.emit(`store i32 ${cNew}, ptr ${cntSlot}, align 4`);
      b.emitTerm(`br label %${skipLbl}`);
      b.label(skipLbl);
    }
    b.emit(`call void @verin_rt_reset_step(ptr %m)`);
    const outCnt = b.fresh("sinp_out");
    b.emit(`${outCnt} = load i32, ptr ${cntSlot}, align 4`);
    b.emitTerm(`ret i32 ${outCnt}`);
    fnsOut.push(b.finish(`define i32 @${pfx}machine_set_inputs_json(ptr noalias %m, ptr %buf, ${sizeTy} %len)`));
  }

  // 9. <pfx>machine_new / start / free / save / restore / clone / emit_* / state_id / is_done / set_input_* / set_host_fns
  const hostFnsList = checked.program.hostFns ?? [];
  const hasHostFns = hostFnsList.length > 0;
  const fieldTypes = ir.fields.map((f) => (f.irType === "f64" ? "double" : "i64"));
  const hostFieldsIr = hasHostFns ? ", ptr, ptr" : "";
  const machineStruct = `%MachineState = type { %VerinRtHeader${fieldTypes.length > 0 ? ", " + fieldTypes.join(", ") : ""}${hostFieldsIr} }`;

  const hostCloneCopies = hasHostFns
    ? `\n  %cl_hfs_p = getelementptr inbounds %MachineState, ptr %src, i32 0, i32 ${ir.fields.length + 1}
  %cl_hfd_p = getelementptr inbounds %MachineState, ptr %dst, i32 0, i32 ${ir.fields.length + 1}
  %cl_hf_v = load ptr, ptr %cl_hfs_p, align 8
  store ptr %cl_hf_v, ptr %cl_hfd_p, align 8
  %cl_uds_p = getelementptr inbounds %MachineState, ptr %src, i32 0, i32 ${ir.fields.length + 2}
  %cl_udd_p = getelementptr inbounds %MachineState, ptr %dst, i32 0, i32 ${ir.fields.length + 2}
  %cl_ud_v = load ptr, ptr %cl_uds_p, align 8
  store ptr %cl_ud_v, ptr %cl_udd_p, align 8`
    : "";

  const hostSetterIr = hasHostFns
    ? `\ndefine void @${pfx}machine_set_host_fns(ptr noalias %m, ptr %fns, ptr %user_data) {
entry:
  %isnull = icmp eq ptr %m, null
  br i1 %isnull, label %done, label %set
set:
  %fp = getelementptr inbounds %MachineState, ptr %m, i32 0, i32 ${ir.fields.length + 1}
  store ptr %fns, ptr %fp, align 8
  %up = getelementptr inbounds %MachineState, ptr %m, i32 0, i32 ${ir.fields.length + 2}
  store ptr %user_data, ptr %up, align 8
  br label %done
done:
  ret void
}`
    : "";

  const cloneFieldCopies = ir.fields
    .map((f) =>
      f.irType === "f64"
        ? `  %cl_sp_${f.structFieldIdx} = getelementptr inbounds %MachineState, ptr %src, i32 0, i32 ${f.structFieldIdx}
  %cl_dp_${f.structFieldIdx} = getelementptr inbounds %MachineState, ptr %dst, i32 0, i32 ${f.structFieldIdx}
  %cl_dv_${f.structFieldIdx} = load double, ptr %cl_sp_${f.structFieldIdx}, align 8
  store double %cl_dv_${f.structFieldIdx}, ptr %cl_dp_${f.structFieldIdx}, align 8`
        : `  %cl_sp_${f.structFieldIdx} = getelementptr inbounds %MachineState, ptr %src, i32 0, i32 ${f.structFieldIdx}
  %cl_dp_${f.structFieldIdx} = getelementptr inbounds %MachineState, ptr %dst, i32 0, i32 ${f.structFieldIdx}
  %cl_sv_${f.structFieldIdx} = load i64, ptr %cl_sp_${f.structFieldIdx}, align 8
  %cl_cv_${f.structFieldIdx} = call i64 @verin_clone_durable(ptr %dst, i64 %cl_sv_${f.structFieldIdx})
  store i64 %cl_cv_${f.structFieldIdx}, ptr %cl_dp_${f.structFieldIdx}, align 8`,
    )
    .join("\n") + hostCloneCopies;

  const lifecycleIr = `
define ptr @${pfx}machine_new(i32 %fuel_limit, i8 %fast_mode) {
entry:
  %szp = getelementptr %MachineState, ptr null, i32 1
  %sz = ptrtoint ptr %szp to ${sizeTy}
  %raw = call ptr @calloc(${sizeTy} 1, ${sizeTy} %sz)
  call void @verin_rt_init(ptr %raw, i32 ${ir.initialStateId}, i32 %fuel_limit, i8 %fast_mode)
${ir.fields
  .filter((f) => f.irType === "val" || (f.scope === "input" && f.irType === "f64"))
  .map((f) =>
    f.irType === "f64"
      ? `  %init_f_${f.structFieldIdx} = getelementptr inbounds %MachineState, ptr %raw, i32 0, i32 ${f.structFieldIdx}\n  store i64 9221120237041090560, ptr %init_f_${f.structFieldIdx}, align 8`
      : `  %init_f_${f.structFieldIdx} = getelementptr inbounds %MachineState, ptr %raw, i32 0, i32 ${f.structFieldIdx}\n  store i64 ${VERIN_NULL}, ptr %init_f_${f.structFieldIdx}, align 8`,
  )
  .join("\n")}
  ret ptr %raw
}

define void @${pfx}machine_start(ptr noalias %m) {
entry:
  call void @verin_machine_init(ptr %m)
  call void ${enterFnSym}(ptr %m, i32 ${ir.initialStateId})
  br label %start_drain
start_drain:
  %pendp = getelementptr inbounds %VerinRtHeader, ptr %m, i32 0, i32 3
  %pid = load i32, ptr %pendp, align 4
  %has = icmp sge i32 %pid, 0
  br i1 %has, label %start_trans, label %start_done
start_trans:
  %stp = getelementptr inbounds %VerinRtHeader, ptr %m, i32 0, i32 0
  %cur = load i32, ptr %stp, align 4
  call void ${exitFnSym}(ptr %m, i32 %cur)
  store i32 %pid, ptr %stp, align 4
  store i32 -1, ptr %pendp, align 4
  call void ${enterFnSym}(ptr %m, i32 %pid)
  br label %start_drain
start_done:
  ret void
}

define void @${pfx}machine_cancel(ptr %m) {
entry:
  %isnull = icmp eq ptr %m, null
  br i1 %isnull, label %cancel_done, label %cancel_check
cancel_check:
  %donep = getelementptr inbounds %VerinRtHeader, ptr %m, i32 0, i32 4
  %donev = load i8, ptr %donep, align 1
  %already = icmp ne i8 %donev, 0
  br i1 %already, label %cancel_done, label %cancel_run
cancel_run:
  %stp = getelementptr inbounds %VerinRtHeader, ptr %m, i32 0, i32 0
  %cur = load i32, ptr %stp, align 4
  call void ${exitFnSym}(ptr %m, i32 %cur)
  store i8 1, ptr %donep, align 1
  br label %cancel_done
cancel_done:
  ret void
}

define void @${pfx}machine_free(ptr %m) {
entry:
  %isnull = icmp eq ptr %m, null
  br i1 %isnull, label %done, label %cleanup
cleanup:
${ir.fields
  .filter((f) => f.irType === "val")
  .map(
    (f) =>
      `  %free_p_${f.structFieldIdx} = getelementptr inbounds %MachineState, ptr %m, i32 0, i32 ${f.structFieldIdx}\n` +
      `  %free_v_${f.structFieldIdx} = load i64, ptr %free_p_${f.structFieldIdx}, align 8\n` +
      `  call void @verin_release_val(i64 %free_v_${f.structFieldIdx})`,
  )
  .join("\n")}
  call void @verin_rt_destroy(ptr %m)
  call void @free(ptr %m)
  br label %done
done:
  ret void
}

define i32 @${pfx}machine_save(ptr noalias %m, ptr %out_buf, ${sizeTy} %cap, ptr %out_len) {
entry:
  %isnull = icmp eq ptr %m, null
  br i1 %isnull, label %bad, label %run
bad:
  ret i32 -1
run:
  %sv = call i64 @${pfx}machine_snapshot_json(ptr %m)
  %rc = call i32 @verin_str_copy_out(i64 %sv, ptr %out_buf, ${sizeTy} %cap, ptr %out_len)
  call void @verin_rt_reset_step(ptr %m)
  ret i32 %rc
}

define i32 @${pfx}machine_restore(ptr noalias %m, ptr %buf, ${sizeTy} %len) {
entry:
  %mnull = icmp eq ptr %m, null
  %bnull = icmp eq ptr %buf, null
  %zlen = icmp eq ${sizeTy} %len, 0
  %b1 = or i1 %mnull, %bnull
  %badc = or i1 %b1, %zlen
  br i1 %badc, label %bad, label %run
bad:
  ret i32 -1
run:
  ${isWasm32 ? "" : "%len32 = trunc i64 %len to i32"}
  %sv = call i64 @verin_str_lit(ptr %m, ptr %buf, i32 ${isWasm32 ? "%len" : "%len32"})
  %rc = call i32 @${pfx}machine_restore_json(ptr %m, i64 %sv)
  call void @verin_rt_reset_step(ptr %m)
  ret i32 %rc
}

define ptr @${pfx}machine_clone(ptr %src) {
entry:
  %isnull = icmp eq ptr %src, null
  br i1 %isnull, label %ret_null, label %do_clone
ret_null:
  ret ptr null
do_clone:
  %szp = getelementptr %MachineState, ptr null, i32 1
  %sz = ptrtoint ptr %szp to ${sizeTy}
  %dst = call ptr @calloc(${sizeTy} 1, ${sizeTy} %sz)
  %st_p = getelementptr inbounds %VerinRtHeader, ptr %src, i32 0, i32 0
  %st_id = load i32, ptr %st_p, align 4
  %fl_p = getelementptr inbounds %VerinRtHeader, ptr %src, i32 0, i32 2
  %fl_lim = load i32, ptr %fl_p, align 4
  %ci_p = getelementptr inbounds %VerinRtHeader, ptr %src, i32 0, i32 5
  %ci_v = load i8, ptr %ci_p, align 1
  %fast_m = xor i8 %ci_v, 1
  call void @verin_rt_init(ptr %dst, i32 %st_id, i32 %fl_lim, i8 %fast_m)
  call void @verin_rt_clone_header(ptr %dst, ptr %src)
${cloneFieldCopies}
  ret ptr %dst
}

define i32 @${pfx}machine_emit_count(ptr %m) {
entry:
  %n = tail call i32 @verin_rt_emit_count(ptr %m)
  ret i32 %n
}

define i32 @${pfx}machine_emit_json(ptr noalias %m, ptr %out_buf, ${sizeTy} %cap, ptr %out_len) {
entry:
  %rc = tail call i32 @verin_rt_emit_json(ptr %m, ptr %out_buf, ${sizeTy} %cap, ptr %out_len)
  ret i32 %rc
}

define void @${pfx}machine_clear_emits(ptr %m) {
entry:
  tail call void @verin_rt_clear_emits(ptr %m)
  ret void
}

define i32 @${pfx}machine_state_id(ptr %m) {
entry:
  %isnull = icmp eq ptr %m, null
  br i1 %isnull, label %bad, label %ok
bad:
  ret i32 -1
ok:
  %p = getelementptr inbounds %VerinRtHeader, ptr %m, i32 0, i32 0
  %id = load i32, ptr %p, align 4
  ret i32 %id
}

define i8 @${pfx}machine_is_done(ptr %m) {
entry:
  %isnull = icmp eq ptr %m, null
  br i1 %isnull, label %bad, label %ok
bad:
  ret i8 0
ok:
  %p = getelementptr inbounds %VerinRtHeader, ptr %m, i32 0, i32 4
  %d = load i8, ptr %p, align 1
  ret i8 %d
}${hostSetterIr}
`.trim();

  // Optional setter helpers for each declared `input` (zero-overhead C ABI!)
  const inputSetters = ir.fields
    .filter((f) => f.scope === "input")
    .map((f) =>
      f.irType === "f64"
        ? `define void @${pfx}machine_set_input_${sanitizeSym(f.name)}(ptr noalias %m, i64 %val) {
entry:
  %p = getelementptr inbounds %MachineState, ptr %m, i32 0, i32 ${f.structFieldIdx}
  %d = call double @verin_unbox_f64(i64 %val)
  store double %d, ptr %p, align 8
  ret void
}`
        : `define void @${pfx}machine_set_input_${sanitizeSym(f.name)}(ptr noalias %m, i64 %val) {
entry:
  %p = getelementptr inbounds %MachineState, ptr %m, i32 0, i32 ${f.structFieldIdx}
  call void @verin_store_durable(ptr %m, ptr %p, i64 %val)
  ret void
}`,
    )
    .join("\n\n");

  const structDescGlobals: string[] = [];
  for (const st of checked.program.structs ?? []) {
    const sSym = sanitizeSym(st.name);
    const nameStr = strings.intern(st.name);
    const fieldPtrs = st.fields.map((f) => `ptr ${strings.intern(f.name).sstrSym}`);
    const arrSym = `@verin_sfields_${sSym}`;
    if (st.fields.length > 0) {
      structDescGlobals.push(
        `${arrSym} = private unnamed_addr constant [${st.fields.length} x ptr] [ ${fieldPtrs.join(", ")} ], align 8`,
      );
    }
    structDescGlobals.push(
      `@verin_sdesc_${sSym} = private unnamed_addr constant %VerinStructDesc { ptr ${nameStr.sym}, i32 ${nameStr.byteLen}, i32 ${st.fields.length}, ptr ${st.fields.length > 0 ? arrSym : "null"} }, align 8`,
    );
  }

  const autoStructGlobals = autoStructs.emitGlobals(strings);

  const headerLines = [
    `; Verin LLVM IR (opaque pointers, version=${ir.version}, mode=${ir.mode}, fuel=${ir.fuelMetering})`,
    options.targetTriple ? `target triple = "${options.targetTriple}"` : `; target triple = native host`,
    ``,
    `%VerinStr = type { i32, i32, i32, i32, ptr }`,
    `%VerinTypedBuf = type { i32, i32, i32, i32, i8, i8, i16, ptr }`,
    `%VerinCursor = type { ptr, i32, i32, i32 }`,
    `%VerinStructDesc = type { ptr, i32, i32, ptr }`,
    isWasm32 ? `%VerinStructHdr = type { i32, i32, ptr, i32 }` : `%VerinStructHdr = type { i32, i32, ptr }`,
    `%VerinArena = type { ptr, ptr }`,
    `%VerinEmitBuf = type { ptr, i32, i32 }`,
    `%VerinRtHeader = type { i32, i32, i32, i32, i8, i8, i8, i8, i64, i64, ptr, i32, i32, i64, %VerinArena, %VerinEmitBuf, ptr, i32, i32, ptr }`,
    ...scalarStructTypesIr,
    ...sysHeader.typeDefs,
    machineStruct,
    ``,
    ...strings.emitGlobals(),
    ...structDescGlobals,
    ...autoStructGlobals,
    ``,
    `; External C11 runtime & LLVM intrinsics (inlined under clang -O3 -flto=full)`,
    `declare ptr @calloc(${sizeTy}, ${sizeTy})`,
    `declare void @free(ptr)`,
    `declare i32 @memcmp(ptr, ptr, ${sizeTy})`,
    `declare i1 @llvm.expect.i1(i1, i1)`,
    `declare double @llvm.fabs.f64(double)`,
    `declare double @llvm.floor.f64(double)`,
    `declare i32 @llvm.fptosi.sat.i32.f64(double)`,
    `declare i64 @llvm.fptosi.sat.i64.f64(double)`,
    `declare double @llvm.trunc.f64(double)`,
    `declare double @llvm.ceil.f64(double)`,
    `declare double @llvm.pow.f64(double, double)`,
    `declare double @llvm.minnum.f64(double, double)`,
    `declare double @llvm.maxnum.f64(double, double)`,
    `declare i32 @llvm.fshl.i32(i32, i32, i32)`,
    `declare i32 @llvm.fshr.i32(i32, i32, i32)`,
    ...Array.from(autoStructs.extraIntrinsics),
    ...sysHeader.decls,
    `declare i32 @llvm.ctpop.i32(i32)`,
    `declare i32 @llvm.ctlz.i32(i32, i1)`,
    `declare i32 @llvm.cttz.i32(i32, i1)`,
    `declare i16 @llvm.bswap.i16(i16)`,
    `declare i32 @llvm.bswap.i32(i32)`,
    `declare i64 @llvm.bswap.i64(i64)`,
    `declare i32 @llvm.uadd.sat.i32(i32, i32)`,
    `declare i32 @llvm.usub.sat.i32(i32, i32)`,
    `declare void @verin_rt_init(ptr, i32, i32, i8)`,
    `declare void @verin_rt_reset_step(ptr)`,
    `declare void @verin_rt_destroy(ptr)`,
    `declare i32 @verin_str_copy_out(i64, ptr, ${sizeTy}, ptr)`,
    `declare void @verin_restore_slot(ptr, ptr, i64)`,
    `declare i64 @verin_clone_durable(ptr, i64)`,
    `declare void @verin_rt_clone_header(ptr, ptr)`,
    `declare i32 @verin_rt_emit_count(ptr)`,
    `declare i32 @verin_rt_emit_json(ptr, ptr, ${sizeTy}, ptr)`,
    `declare void @verin_rt_clear_emits(ptr)`,
    `declare i64 @verin_box_f64(double)`,
    `declare double @verin_unbox_f64(i64)`,
    `declare i32 @verin_unbox_i32(i64)`,
    `declare i32 @verin_is_truthy(i64)`,
    `declare void @verin_trap_fuel(ptr) cold noreturn`,
    `declare void @verin_trap_invariant(ptr, i32) cold noreturn`,
    `declare i64 @verin_promote(ptr, i64)`,
    `declare void @verin_release_val(i64)`,
    `declare void @verin_store_durable(ptr, ptr, i64)`,
    `declare void @verin_rec_set_durable(ptr, ptr, i64, i64)`,
    `declare void @verin_rec_del_durable(ptr, ptr, i64)`,
    `declare void @verin_list_append_durable(ptr, ptr, i64)`,
    `declare void @verin_list_set_durable(ptr, ptr, i64, i32, i64)`,
    `declare void @verin_list_slice1_durable(ptr, ptr)`,
    `declare void @verin_list_shift_push_durable(ptr, ptr, i64)`,
    `declare void @verin_list_remove_eq_durable(ptr, ptr, i64)`,
    `declare void @verin_list_move_back_durable(ptr, ptr, i64)`,
    `declare i64 @verin_str_lit(ptr, ptr, i32)`,
    `declare i64 @verin_str_concat(ptr, i64, i64)`,
    `declare i64 @verin_str_append_local(ptr, i64, i64)`,
    `declare i64 @verin_str_append_byte(ptr, i64, i32)`,
    `declare i64 @verin_str_append_bytes2(ptr, i64, i32, i32)`,
    `declare i64 @verin_str_append_bytes3(ptr, i64, i32, i32, i32)`,
    `declare ptr @verin_sbuf_grow(ptr, ptr, i32, i32, ptr) cold`,
    `declare i64 @verin_sbuf_finish(ptr, ptr, i32, i32)`,
    `declare ptr @verin_sbuf_append_raw(ptr, ptr, ptr, ptr, ptr, i32)`,
    `declare ptr @verin_sbuf_append_val(ptr, ptr, ptr, ptr, ptr, i64)`,
    `declare ptr @verin_sbuf_append_slice(ptr, ptr, ptr, ptr, ptr, i64, i32, i32)`,
    `declare ptr @verin_lbuf_grow(ptr, ptr, i32, i32, ptr) cold`,
    `declare i64 @verin_lbuf_finish(ptr, ptr, i32, i32)`,
    `declare i64 @verin_str_append_slice(ptr, i64, i64, i32, i32)`,
    `declare i32 @verin_str_index_of(ptr, i64, i64, i32)`,
    `declare i32 @verin_str_index_of_byte(ptr, i64, i32, i32)`,
    `declare i64 @verin_str_slice2(ptr, i64, i32)`,
    `declare i64 @verin_str_slice3(ptr, i64, i32, i32)`,
    `@VERIN_ASCII_CHARS_RO = external constant [128 x %VerinStr]`,
    `declare i32 @verin_str_starts(ptr, i64, i64)`,
    `declare i32 @verin_str_starts_byte(ptr, i64, i32)`,
    `declare i32 @verin_str_ends(ptr, i64, i64)`,
    `declare i32 @verin_str_ends_byte(ptr, i64, i32)`,
    `declare i32 @verin_str_char_code(ptr, i64, i32)`,
    `declare i32 @verin_str_single_byte(i64)`,
    `declare i64 @verin_str_trim(ptr, i64)`,
    `declare i64 @verin_str_split(ptr, i64, i64)`,
    `declare i64 @verin_str_split_byte(ptr, i64, i32)`,
    `declare i32 @verin_str_split_byte_len(ptr, i64, i32)`,
    `declare i64 @verin_str_lines(ptr, i64)`,
    `declare i64 @verin_str_chars(ptr, i64)`,
    `declare i64 @verin_str_parse_f64(ptr, i64)`,
    `declare i64 @verin_str_builder_new(ptr)`,
    `declare i64 @verin_str_builder_push(ptr, i64, i64)`,
    `declare i64 @verin_str_builder_push_byte(ptr, i64, i32)`,
    `declare i64 @verin_str_builder_push_int(ptr, i64, double)`,
    `declare i64 @verin_str_builder_push_slice(ptr, i64, i64, i32, i32)`,
    `declare i64 @verin_str_builder_str(ptr, i64)`,
    `declare i32 @verin_str_matches(ptr, i64, i64)`,
    `declare i32 @verin_str_match_num(ptr, i64, i32)`,
    `declare i64 @verin_json_encode(ptr, i64)`,
    `declare i64 @verin_json_decode(ptr, i64)`,
    `declare void @verin_journal_append(ptr, ptr, i32, i32, i32)`,
    `declare i32 @verin_journal_verify(ptr)`,
    `declare i32 @verin_journal_len(ptr)`,
    `declare void @verin_tx_begin(ptr, i32, i64)`,
    `declare void @verin_tx_commit(ptr)`,
    `declare void @verin_tx_rollback(ptr, i64)`,
    `declare i64 @verin_tx_end(ptr, i64, i64)`,
    `declare i64 @verin_rt_within_push_ms(ptr, double)`,
    `declare void @verin_rt_within_pop(ptr, i64)`,
    `declare i32 @verin_check_propagate(ptr, i64, i32)`,
    `declare void @verin_postpone_event(ptr, i32)`,
    `declare i32 @verin_pop_postponed(ptr, ptr, ptr, ptr)`,
    `declare i64 @verin_cap_call(ptr, ptr, i32, ptr, i32, i64)`,
    `declare i64 @verin_to_str(ptr, i64)`,
    `declare double @verin_to_int(i64)`,
    `declare i64 @verin_type_of(i64)`,
    `declare i64 @verin_list_new(ptr)`,
    `declare i64 @verin_list_push(ptr, i64, i64)`,
    `declare i64 @verin_list_append_local(ptr, i64, i64)`,
    `declare i64 @verin_list_pop_local(ptr, i64)`,
    `declare i64 @verin_list_extend(ptr, i64, i64)`,
    `declare i64 @verin_list_slice(ptr, i64, i32)`,
    `declare i32 @verin_is_list(i64)`,
    `declare i32 @verin_iter_len(i64)`,
    `declare i64 @verin_iter_get(i64, i32)`,
    `declare i64 @verin_list_join(ptr, i64, i64)`,
    `declare i64 @verin_rec_new(ptr)`,
    `declare i64 @verin_rec_new_cap(ptr, i32)`,
    `declare i64 @verin_rec_make2(ptr, ptr, i64, ptr, i64)`,
    `declare i64 @verin_rec_make3(ptr, ptr, i64, ptr, i64, ptr, i64)`,
    `declare i64 @verin_rec_make4(ptr, ptr, i64, ptr, i64, ptr, i64, ptr, i64)`,
    `declare i64 @verin_rec_set_lit(ptr, i64, ptr, i32, i64)`,
    `declare i64 @verin_rec_set_sstr(ptr, i64, ptr, i64)`,
    `declare i64 @verin_rec_set_dyn(ptr, i64, i64, i64)`,
    `declare i64 @verin_index_set_dyn(ptr, i64, i64, i32, i64)`,
    `declare i64 @verin_rec_del_dyn(ptr, i64, i64)`,
    `declare i64 @verin_rec_merge(ptr, i64, i64)`,
    `declare i32 @verin_is_record(i64)`,
    `declare i32 @verin_has_prop_lit(i64, ptr, i32)`,
    `declare i32 @verin_has_prop_h(i64, ptr, i32, i32)`,
    `declare i32 @verin_has_prop_sstr(i64, ptr)`,
    `declare i64 @verin_get_prop_lit(ptr, i64, ptr, i32)`,
    `declare i64 @verin_get_prop_h(ptr, i64, ptr, i32, i32)`,
    `declare i64 @verin_get_prop_sstr(ptr, i64, ptr)`,
    `declare i64 @verin_get_index(ptr, i64, i64)`,
    `declare i64 @verin_get_index_i32(ptr, i64, i32)`,
    `declare i64 @verin_rec_keys(ptr, i64)`,
    `declare i64 @verin_rec_values(ptr, i64)`,
    `declare i64 @verin_rec_entries(ptr, i64)`,
    `declare i64 @verin_struct_new(ptr, ptr)`,
    `declare i64 @verin_struct_clone(ptr, i64)`,
    `declare i64 @verin_struct_set_sstr(ptr, i64, ptr, i64)`,
    `declare i32 @verin_is_struct_desc(i64, ptr)`,
    `declare i64 @verin_with_clone(ptr, i64)`,
    `declare i64 @verin_with_set_sstr(ptr, i64, ptr, i64)`,
    `declare i64 @verin_tbuf_new(ptr, i32, i32, i32, i32, i64)`,
    `declare i64 @verin_tbuf_new_uninit_u8(ptr, i32, i32)`,
    `declare void @llvm.memset.p0.i64(ptr nocapture writeonly, i8, i64, i1 immarg)`,
    `declare i64 @verin_tbuf_from_str(ptr, i64)`,
    `declare i64 @verin_tbuf_view_str(ptr, i64)`,
    `declare i64 @verin_tbuf_get_i32(ptr, i64, i32)`,
    `declare double @verin_tbuf_get_f64(i64, i32)`,
    `declare void @verin_tbuf_set_i32(ptr, i64, i32, i64)`,
    `declare void @verin_tbuf_set_f64(i64, i32, double)`,
    `declare void @verin_tbuf_cow_durable(ptr, ptr)`,
    `declare i64 @verin_map_new(ptr, i32, i32)`,
    `declare void @verin_map_cow_durable(ptr, ptr)`,
    `declare i64 @verin_map_peek(ptr, i64, i64)`,
    `declare i64 @verin_map_evict(ptr, i64)`,
    `declare i64 @verin_bitset_new(ptr, i32)`,
    `declare i32 @verin_bitset_count(i64)`,
    `declare i32 @verin_bitset_first_one(i64)`,
    `declare i32 @verin_bitset_first_zero(i64)`,
    `declare i64 @verin_bitset_binop(ptr, i64, i64, i32)`,
    `declare i32 @verin_val_count0(i64)`,
    `declare void @verin_tbuf_add_i32(ptr, i64, i32, i32, i64)`,
    `declare i64 @verin_tbuf_push(ptr, i64, i64)`,
    `declare i64 @verin_tbuf_push_byte(ptr, i64, i32)`,
    `declare i64 @verin_tbuf_push_endian(ptr, i64, i32, double)`,
    `declare i64 @verin_tbuf_write_endian(ptr, i64, i32, i32, double)`,
    `declare i64 @verin_tbuf_align(ptr, i64, i32, i32)`,
    `declare i64 @verin_tbuf_resize(ptr, i64, i32)`,
    `declare i64 @verin_tbuf_pop(ptr, i64)`,
    `declare void @verin_tbuf_swap(i64, i32, i32)`,
    `declare void @verin_tbuf_fill(ptr, i64, i64)`,
    `declare i64 @verin_tbuf_extend(ptr, i64, i64)`,
    `declare i64 @verin_tbuf_consume(ptr, i64, i32)`,
    `declare i64 @verin_tbuf_slice(ptr, i64, i32, i32)`,
    `declare double @verin_bytes_read_endian(i64, i32, i32)`,
    `declare i32 @verin_bytes_utf8_at(i64, i32)`,
    `declare i32 @verin_bytes_utf8_len(i64, i32)`,
    `declare i64 @verin_tbuf_to_str(ptr, i64)`,
    `declare i64 @verin_tbuf_into_str(ptr, i64)`,
    `declare i64 @verin_cursor_new(ptr, i64)`,
    `declare i32 @verin_cursor_skip_ws(i64)`,
    `declare i32 @verin_cursor_skip_until(i64, i32)`,
    `declare i32 @verin_cursor_eat(i64, i64)`,
    `declare i64 @verin_cursor_take_until(ptr, i64, i32)`,
    `declare i32 @verin_val_len(i64)`,
    `declare i32 @verin_val_eq_i32(i64, i64)`,
    `declare i32 @verin_val_has(ptr, i64, i64)`,
    `declare i64 @verin_bin_op(ptr, i32, i64, i64)`,
    `declare i64 @verin_un_op(ptr, i32, i64)`,
    `declare i32 @verin_in_range(i64, double, double, i32)`,
    `declare i64 @verin_range_new(ptr, i64, i64, i32)`,
    `declare i64 @verin_event_arg(ptr, i32)`,
    `declare void @verin_emit_event(ptr, ptr, i32, i64)`,
    `declare void @verin_emit0(ptr, ptr, i32)`,
    `declare void @verin_emit1(ptr, ptr, i32, i64)`,
    `declare void @verin_emit2(ptr, ptr, i32, i64, i64)`,
    `declare void @verin_emit3(ptr, ptr, i32, i64, i64, i64)`,
    `declare void @verin_emit4(ptr, ptr, i32, i64, i64, i64, i64)`,
    `declare void @verin_transition(ptr, i32, i64)`,
    `declare void @verin_finish(ptr, i32, i64)`,
    `declare i64 @verin_math_call(ptr, ptr, i32, i64)`,
    `declare i64 @verin_method_call(ptr, ptr, i32, i64, i64)`,
    ...(autoStructs.parThunks.used
      ? [
          ``,
          `%VerinParBranch = type { ptr, i32, ptr, ptr }`,
          ...(ir.fields.filter((f) => f.irType === "val").length > 0
            ? [
                `@verin_par_val_offs = private unnamed_addr constant [${ir.fields.filter((f) => f.irType === "val").length} x i32] [ ${ir.fields
                  .filter((f) => f.irType === "val")
                  .map((f) => `i32 ptrtoint (ptr getelementptr (%MachineState, ptr null, i32 0, i32 ${f.structFieldIdx}) to i32)`)
                  .join(", ")} ]`,
              ]
            : []),
          `declare i64 @verin_freeze_shared(ptr, i64)`,
          `declare void @verin_val_release(i64)`,
          `declare i64 @verin_pool_parallel(ptr, i64, ptr, i32, ptr, i32, i32)`,
          `declare i64 @verin_pool_race(ptr, i64, ptr, i32, ptr, i32, i32)`,
          `declare i64 @verin_pool_par_map(ptr, i64, ptr, i32, i64, ptr, ptr, i32)`,
          `declare void @verin_pool_par_for(ptr, i64, i64, ptr, ptr, i32)`,
        ]
      : []),
    ...(usedNativeGpuDispatch
      ? [
          ``,
          `declare i32 @verin_gpu_try_dispatch(ptr, i32, i64, i64, i64, i32, ptr)`,
        ]
      : []),
    ...(mvGlobalsOut.length > 0
      ? [
          ``,
          `declare i32 @verin_cpu_tier_id()`,
          ...mvGlobalsOut,
        ]
      : []),
    ``,
    ...fnsOut,
    ...(sysCtx.threadTrampolines.size > 0 ? ["", ...Array.from(sysCtx.threadTrampolines.values())] : []),
    ...(autoStructs.parThunks.fns.length > 0 ? ["", ...autoStructs.parThunks.fns] : []),
    ...(autoStructs.inlineHelpers.size > 0 ? ["", ...Array.from(autoStructs.inlineHelpers.values())] : []),
    ``,
    lifecycleIr,
    inputSetters ? `\n${inputSetters}` : "",
    ...(mvGlobalsOut.length > 0
      ? [
          ``,
          ...mvTiers.map((t) => `attributes #${t.attrId} = { "target-features"="${t.targetFeatures}" }`),
        ]
      : []),
    isOptBetEnabled("str_len_nonneg_range", true) ? `\n!0 = !{i32 0, i32 2147483647}` : "",
    ``,
  ];

  return headerLines.join("\n");
}

/**
 * Generates a matching C11 header (`.h`) for the compiled StateScript LLVM module
 * with strongly named state IDs, event IDs, view IDs, and input setters.
 */
export function emitCHeader(checked: CheckedProgram, options: EmitLlvmOptions = {}): string {
  const isWasm32 = (options.targetTriple ?? "").startsWith("wasm32");
  const sizeTy = isWasm32 ? "i32" : "i64";
  const llvmTarget = options.target ?? defaultLlvmTarget();
  const loweredProg = lowerTargetMatchesInProgram(checked.program, llvmTarget);
  checked = { ...checked, program: loweredProg, states: lowerTargetMatchesInStates(checked.states, llvmTarget) };
  const unboxEventParams = isOptBetEnabled("unboxed_event_params", true);
  const ir = buildIr(checked, {
    mode: options.mode,
    fuelMetering: options.fuelMetering,
    isWasm32,
    unboxTypedEventParams: unboxEventParams,
  });
  const pfx = normalizeSymbolPrefix(options.symbolPrefix);
  const macroPfx = pfx.toUpperCase();
  const guard = `VERIN_GEN_${sanitizeSym(pfx.slice(0, -1) || "MACHINE").toUpperCase()}_H`;
  const enumNamesHdr = new Set([
    ...(checked.program.enums ?? []).filter((e) => !e.isPayloadEnum).map((e) => e.name),
    ...(checked.program.bitsets ?? []).map((b) => b.name),
  ]);
  const scalarStructsHdr = buildScalarStructLayouts(checked, enumNamesHdr);
  const structTypedefsC: string[] = [];
  for (const sLayout of scalarStructsHdr.values()) {
    structTypedefsC.push(
      `#ifndef VERIN_STRUCT_${sLayout.cTypeName}_DEFINED\n#define VERIN_STRUCT_${sLayout.cTypeName}_DEFINED\ntypedef struct ${sLayout.cTypeName} { ${sLayout.fields.map((f) => `${f.cTy} ${sanitizeSym(f.name)};`).join(" ")} } ${sLayout.cTypeName};\n#endif`,
    );
  }
  const makeUniqueMacro = (prefix: string, seen: Set<string>, raw: string): string => {
    const clean = sanitizeSym(raw.replace(/\*/g, "wildcard")).toUpperCase();
    let sym = `${prefix}${clean}`;
    let n = 2;
    while (seen.has(sym)) sym = `${prefix}${clean}_${n++}`;
    seen.add(sym);
    return sym;
  };
  const seenMacros = new Set<string>();
  const stateDefs = ir.states.map((s) => `#define ${makeUniqueMacro(`${macroPfx}STATE_`, seenMacros, s.name)} ${s.id}`);
  const eventDefs = ir.events.map((e) => `#define ${makeUniqueMacro(`${macroPfx}EVENT_`, seenMacros, e.name)} ${e.id}`);
  const viewDefs = ir.views.map((v) => `#define ${makeUniqueMacro(`${macroPfx}VIEW_`, seenMacros, v.name)} ${v.id}`);
  const bitsetDefs: string[] = [];
  for (const bs of checked.program.bitsets ?? []) {
    const bsPrefix = `${macroPfx}BITSET_${sanitizeSym(bs.name).toUpperCase()}_`;
    bitsetDefs.push(`#define ${bsPrefix}NONE 0u`);
    for (const f of bs.flags) {
      bitsetDefs.push(`#define ${bsPrefix}${sanitizeSym(f.name).toUpperCase()} ${f.mask >>> 0}u`);
    }
    bitsetDefs.push(`#define ${bsPrefix}ALL ${bs.allMask >>> 0}u`);
  }
  const lines: string[] = [
    `#ifndef ${guard}`,
    `#define ${guard}`,
    `#include "verin_rt.h"`,
    ``,
    `#ifdef __cplusplus`,
    `extern "C" {`,
    `#endif`,
    ``,
    `#ifndef VERIN_MACHINE_TYPEDEF_DEFINED`,
    `#define VERIN_MACHINE_TYPEDEF_DEFINED`,
    `typedef struct VerinMachine VerinMachine;`,
    `#endif`,
    ...structTypedefsC,
    ``,
    `/* State IDs */`,
    ...stateDefs,
    ``,
    `/* Event IDs */`,
    ...eventDefs,
    ``,
    `/* View IDs */`,
    ...viewDefs,
    ...(bitsetDefs.length > 0 ? [``, `/* Bitset Masks */`, ...bitsetDefs] : []),
    ``,
    `VerinMachine* ${pfx}machine_new(int32_t fuel_limit, uint8_t fast_mode);`,
    `void ${pfx}machine_start(VerinMachine* m);`,
    `void ${pfx}machine_cancel(VerinMachine* m);`,
    `int32_t ${pfx}machine_step_fast(VerinMachine* m, int32_t event_id, const VerinVal* args, int32_t argc);`,
    `int32_t ${pfx}machine_step_raw(VerinMachine* m, int32_t event_id, const VerinVal* args, int32_t argc);`,
    `VerinVal ${pfx}machine_eval_view(VerinMachine* m, int32_t view_id, const VerinVal* args, int32_t argc);`,
    ...((checked.program.views ?? []).map((vw) => {
      const cParamTy = (t?: string): string => {
        if (!t) return "VerinVal";
        const c = t.trim();
        if (LLVM_SCALAR_NUM_TYPES.has(c) || enumNamesHdr.has(c)) return "double";
        if (c === "bool") return "bool";
        return "VerinVal";
      };
      const cRetTy = (t?: string): string => {
        if (!t) return "VerinVal";
        const c = t.trim();
        if (LLVM_SCALAR_NUM_TYPES.has(c) || enumNamesHdr.has(c)) return "double";
        if (c === "bool") return "bool";
        const sl = scalarStructsHdr.get(c);
        if (sl) return sl.cTypeName;
        return "VerinVal";
      };
      const retClean = (vw.typeName ?? "").trim();
      const retSLayout = !llvmBodyHasTryPropagateOrNullReturn(vw.body) ? scalarStructsHdr.get(retClean) : undefined;
      if (retSLayout) {
        const paramsC = [
          "VerinMachine* m",
          ...vw.params.map((p) => `${cParamTy(p.typeName)} p_${sanitizeSym(p.name)}`),
          `${retSLayout.cTypeName}* out`,
        ].join(", ");
        return `void ${pfx}view_${sanitizeSym(vw.name)}(${paramsC});`;
      }
      const retC = llvmBodyHasTryPropagateOrNullReturn(vw.body) ? "VerinVal" : cRetTy(vw.typeName);
      const paramsC = [
        "VerinMachine* m",
        ...vw.params.map((p) => `${cParamTy(p.typeName)} p_${sanitizeSym(p.name)}`),
      ].join(", ");
      const sym = `${pfx}view_${sanitizeSym(vw.name)}`;
      const snake = `${pfx}view_${sanitizeSym(vw.name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase())}`;
      const callArgs = ["m", ...vw.params.map((p) => `p_${sanitizeSym(p.name)}`)].join(", ");
      const isBytesRet = retClean === "bytes" || retClean === "u8[]";
      const declLines: string[] = [`${retC} ${sym}(${paramsC});`];
      if (snake !== sym) declLines.push(`#define ${snake} ${sym}`);
      if (isBytesRet && retC === "VerinVal") {
        declLines.push(`static inline VerinBytesView ${sym}_bytes(${paramsC}) { return verin_as_bytes_view(${sym}(${callArgs})); }`);
        if (snake !== sym) declLines.push(`#define ${snake}_bytes ${sym}_bytes`);
      }
      return declLines.join("\n");
    })),
    ...(checked.program.fns
      .filter((fn) => fn.isExported && fn.exportAbi !== "C" && !fn.typeParams?.length && !fn.methodOf)
      .map((fn) => {
        const cParamTy = (t?: string): string => {
          if (!t) return "VerinVal";
          const c = t.trim();
          if (LLVM_SCALAR_NUM_TYPES.has(c) || enumNamesHdr.has(c)) return "double";
          if (c === "bool") return "bool";
          return "VerinVal";
        };
        const cRetTy = (t?: string): string => {
          if (!t) return "VerinVal";
          const c = t.trim();
          if (LLVM_SCALAR_NUM_TYPES.has(c) || enumNamesHdr.has(c)) return "double";
          if (c === "bool") return "bool";
          return "VerinVal";
        };
        const retClean = (fn.returnType ?? "").trim();
        const retC = llvmBodyHasTryPropagateOrNullReturn(fn.body) ? "VerinVal" : cRetTy(fn.returnType);
        const paramsC = [
          "VerinMachine* m",
          ...fn.params.map((p) => `${cParamTy(p.typeName)} p_${sanitizeSym(p.name)}`),
        ].join(", ");
        const callArgs = ["m", ...fn.params.map((p) => `p_${sanitizeSym(p.name)}`)].join(", ");
        const sym = `${pfx}${sanitizeSym(fn.name)}`;
        const snake = `${pfx}${sanitizeSym(fn.name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase())}`;
        const isBytesRet = retClean === "bytes" || retClean === "u8[]";
        const declLines: string[] = [`${retC} ${sym}(${paramsC});`];
        if (snake !== sym) declLines.push(`#define ${snake} ${sym}`);
        if (isBytesRet && retC === "VerinVal") {
          declLines.push(`static inline VerinBytesView ${sym}_bytes(${paramsC}) { return verin_as_bytes_view(${sym}(${callArgs})); }`);
          if (snake !== sym) declLines.push(`#define ${snake}_bytes ${sym}_bytes`);
        }
        return declLines.join("\n");
      })),
    ...(collectExposedBuffers(checked).flatMap((bm) => {
      const symName = sanitizeSym(bm.name);
      const cElemPtr = (el?: string) => {
        switch (el) {
          case "u8": case "bool": return "uint8_t*";
          case "i8": return "int8_t*";
          case "u16": return "uint16_t*";
          case "i16": return "int16_t*";
          case "u32": return "uint32_t*";
          case "i32": return "int32_t*";
          case "u64": return "uint64_t*";
          case "i64": return "int64_t*";
          case "f32": return "float*";
          default: return "double*";
        }
      };
      if (bm.kind === "typed_array") {
        return [
          `${cElemPtr(bm.elemType)} ${pfx}buf_ptr_${symName}(VerinMachine* m);`,
          `int32_t ${pfx}buf_len_${symName}(VerinMachine* m);`,
        ];
      }
      return [
        `int32_t ${pfx}buf_len_${symName}(VerinMachine* m);`,
        ...(bm.fields ?? []).map((f) => `${cElemPtr(f.elemType)} ${pfx}buf_ptr_${symName}_${sanitizeSym(f.name)}(VerinMachine* m);`),
      ];
    })),
    `VerinVal ${pfx}machine_snapshot_json(VerinMachine* m);`,
    `int32_t ${pfx}machine_migrate(VerinMachine* m, int32_t mig_idx);`,
    `int32_t ${pfx}machine_restore_json(VerinMachine* m, VerinVal json_str);`,
    `int32_t ${pfx}machine_save(VerinMachine* m, uint8_t* out_buf, size_t cap, size_t* out_len);`,
    `int32_t ${pfx}machine_restore(VerinMachine* m, const uint8_t* buf, size_t len);`,
    `VerinMachine* ${pfx}machine_clone(const VerinMachine* m);`,
    `uint32_t ${pfx}machine_emit_count(const VerinMachine* m);`,
    `int32_t ${pfx}machine_emit_json(VerinMachine* m, uint8_t* out_buf, size_t cap, size_t* out_len);`,
    `void ${pfx}machine_clear_emits(VerinMachine* m);`,
    `int32_t ${pfx}machine_set_inputs_json(VerinMachine* m, const uint8_t* buf, size_t len);`,
    `int32_t ${pfx}machine_state_id(const VerinMachine* m);`,
    `uint8_t ${pfx}machine_is_done(const VerinMachine* m);`,
    `int32_t ${pfx}machine_check_invariants(VerinMachine* m);`,
    `void ${pfx}machine_free(VerinMachine* m);`,
    ...((checked.program.hostFns?.length ?? 0) > 0
      ? (() => {
          const pfxPascal = pfx
            .replace(/_+$/, "")
            .split(/[^a-zA-Z0-9]+/)
            .filter(Boolean)
            .map((w) => w[0]!.toUpperCase() + w.slice(1))
            .join("") || "Verin";
          const hostStruct = `${pfxPascal}HostFns`;
          const cHfTy = (t?: string): string => {
            if (!t) return "VerinVal";
            const c = t.trim();
            if (LLVM_SCALAR_NUM_TYPES.has(c) || enumNamesHdr.has(c)) return "double";
            if (c === "bool") return "bool";
            return "VerinVal";
          };
          const fieldsC = checked.program.hostFns!.map((hf) => {
            const pList = ["void* user_data", ...hf.params.map((p) => `${cHfTy(p.typeName)} p_${sanitizeSym(p.name)}`)].join(", ");
            return `  ${cHfTy(hf.returnType)} (*${sanitizeSym(hf.name)})(${pList});`;
          });
          return [
            ``,
            `/* Hosted Platform Callbacks (\`host fn\`) */`,
            `typedef struct ${hostStruct} {`,
            ...fieldsC,
            `} ${hostStruct};`,
            `void ${pfx}machine_set_host_fns(VerinMachine* m, const ${hostStruct}* fns, void* user_data);`,
          ];
        })()
      : []),
    ...ir.fields
      .filter((f) => f.scope === "input")
      .map((f) => `void ${pfx}machine_set_input_${sanitizeSym(f.name)}(VerinMachine* m, VerinVal val);`),
    ``,
    `#ifdef __cplusplus`,
    `}`,
    `#endif`,
    `#endif /* ${guard} */`,
    ``,
  ];
  return lines.join("\n");
}
