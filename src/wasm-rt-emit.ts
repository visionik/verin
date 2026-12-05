/**
 * Pure TypeScript zero-dependency WASM binary emitter targeting precompiled
 * `runtime/verin_rt.wasm` with 64-bit NaN-boxed `VerinVal` (`i64`).
 *
 * Compiles `.st` -> tiny ~4-10 KB `.wasm` in ~3-5 ms with ZERO `clang` / `wasm-ld`
 * required at compile time! Every runtime call executes directly WASM -> WASM
 * sharing `verin_rt.wasm`'s linear memory (zero inner-loop JS crossings).
 */
import type { Expr, FnDecl, MatchArm, MatchPattern, PipeStage, Stmt, ViewDecl } from "./ast.ts";
import type { CheckedProgram } from "./checker.ts";
import { buildIr, collectFullOverwriteU8Locals, collectNonEscapingOwnedU8Locals, collectReadOnlyBytesViewLocals, inferBlockLocalTypes, isExprNumericWith, type IrFieldSlot, type IrModule } from "./ir.ts";
import { defaultWasmTarget, lowerTargetMatchesInProgram, lowerTargetMatchesInStates, type CompileTarget } from "./target.ts";
import type { ExecutionMode, FuelMeteringMode } from "./wasm-emit.ts";
import { collectEventArities, collectExposedBuffers, type WasmRtBuildResult, type WasmRtModuleMeta } from "./wasm-rt.ts";
import { emitWatToWasm, parseAndValidateWat, type WatValType } from "./wat.ts";
import {
  ALL_SIMD_TYPES,
  collectLane0ScalarU64Locals,
  collectSimdFnReturnTypes,
  collectSimdLocals,
  collectUnsignedVarNames,
  getSimdChunkCount,
  getSimdVectorInfo,
  inferSimdExprType,
  isSimdScalarI64Expr,
  isSimdScalarResultExpr,
  isSimdVoidExpr,
  isUnsignedBitwiseExpr,
} from "./simd.ts";
import { buildWasmAesRoundHelperBody, buildWasmClmul64HelperBody, scanCryptoSimdUsage, WasmSimdEmitter } from "./simd-wasm.ts";

// WASM value types
const I32 = 0x7f;
const I64 = 0x7e;
const F32 = 0x7d;
const F64 = 0x7c;
const V128 = 0x7b;
const VOID = 0x40;

// WASM opcodes
const OP_UNREACHABLE = 0x00;
const OP_BLOCK = 0x02;
const OP_LOOP = 0x03;
const OP_IF = 0x04;
const OP_ELSE = 0x05;
const OP_END = 0x0b;
const OP_BR = 0x0c;
const OP_BR_IF = 0x0d;
const OP_BR_TABLE = 0x0e;
const OP_RETURN = 0x0f;
const OP_CALL = 0x10;
const OP_DROP = 0x1a;
const OP_SELECT = 0x1b;
const OP_LOCAL_GET = 0x20;
const OP_LOCAL_SET = 0x21;
const OP_LOCAL_TEE = 0x22;
const OP_GLOBAL_GET = 0x23;
const OP_GLOBAL_SET = 0x24;
const OP_I32_LOAD = 0x28;
const OP_I64_LOAD = 0x29;
const OP_F32_LOAD = 0x2a;
const OP_F64_LOAD = 0x2b;
const OP_I32_LOAD8_U = 0x2d;
const OP_I32_LOAD16_U = 0x2f;
const OP_I32_STORE = 0x36;
const OP_I64_STORE = 0x37;
const OP_F32_STORE = 0x38;
const OP_F64_STORE = 0x39;
const OP_I32_STORE8 = 0x3a;
const OP_I32_CONST = 0x41;
const OP_I64_CONST = 0x42;
const OP_F64_CONST = 0x44;
const OP_I32_EQZ = 0x45;
const OP_I32_EQ = 0x46;
const OP_I32_NE = 0x47;
const OP_I32_LT_S = 0x48;
const OP_I32_LT_U = 0x49;
const OP_I32_GT_S = 0x4a;
const OP_I32_GT_U = 0x4b;
const OP_I32_LE_S = 0x4c;
const OP_I32_LE_U = 0x4d;
const OP_I32_GE_S = 0x4e;
const OP_I32_GE_U = 0x4f;
const OP_I64_EQ = 0x51;
const OP_I64_NE = 0x52;
const OP_I64_LT_S = 0x53;
const OP_I64_LT_U = 0x54;
const OP_I64_GT_S = 0x55;
const OP_I64_GT_U = 0x56;
const OP_I64_LE_S = 0x57;
const OP_I64_GE_S = 0x59;
const OP_F64_EQ = 0x61;
const OP_F64_NE = 0x62;
const OP_F64_LT = 0x63;
const OP_F64_GT = 0x64;
const OP_F64_LE = 0x65;
const OP_F64_GE = 0x66;
const OP_I32_CLZ = 0x67;
const OP_I32_CTZ = 0x68;
const OP_I32_POPCNT = 0x69;
const OP_I32_ADD = 0x6a;
const OP_I32_SUB = 0x6b;
const OP_I32_MUL = 0x6c;
const OP_I32_AND = 0x71;
const OP_I32_OR = 0x72;
const OP_I32_XOR = 0x73;
const OP_I32_SHL = 0x74;
const OP_I32_SHR_S = 0x75;
const OP_I32_SHR_U = 0x76;
const OP_I32_ROTL = 0x77;
const OP_I32_ROTR = 0x78;
const OP_I64_ADD = 0x7c;
const OP_I64_SUB = 0x7d;
const OP_I64_MUL = 0x7e;
const OP_I64_DIV_S = 0x7f;
const OP_I64_REM_S = 0x81;
const OP_I64_AND = 0x83;
const OP_I64_OR = 0x84;
const OP_I64_XOR = 0x85;
const OP_I64_SHL = 0x86;
const OP_I64_SHR_U = 0x88;
const OP_F64_ABS = 0x99;
const OP_F64_NEG = 0x9a;
const OP_F64_CEIL = 0x9b;
const OP_F64_FLOOR = 0x9c;
const OP_F64_TRUNC = 0x9d;
const OP_F64_SQRT = 0x9f;
const OP_F64_ADD = 0xa0;
const OP_F64_SUB = 0xa1;
const OP_F64_MUL = 0xa2;
const OP_F64_DIV = 0xa3;
const OP_F64_MIN = 0xa4;
const OP_F64_MAX = 0xa5;
const OP_I32_WRAP_I64 = 0xa7;
const OP_I32_TRUNC_F64_S = 0xaa;
const OP_I32_TRUNC_F64_U = 0xab;
const OP_I64_EXTEND_I32_S = 0xac;
const OP_I64_EXTEND_I32_U = 0xad;
const OP_I64_TRUNC_F64_S = 0xb0;
const OP_F32_DEMOTE_F64 = 0xb6;
const OP_F64_CONVERT_I32_S = 0xb7;
const OP_F64_CONVERT_I32_U = 0xb8;
const OP_F64_CONVERT_I64_S = 0xb9;
const OP_F64_PROMOTE_F32 = 0xbb;
const OP_I64_REINTERPRET_F64 = 0xbd;
const OP_F64_REINTERPRET_I64 = 0xbf;

/** `@deft/accretive` runtime toggle for WASM Fast compiler bets via `VERIN_WASM_BETS`. */
function isWasmBetEnabled(name: string, defaultOn = false): boolean {
  const raw = typeof process !== "undefined" ? process.env?.VERIN_WASM_BETS : undefined;
  if (!raw) return defaultOn;
  if (raw === "baseline") return false;
  if (raw === "all") return true;
  let on = defaultOn;
  for (const part of raw.split(",")) {
    const p = part.trim();
    if (!p) continue;
    if (p === `+${name}` || p === name) on = true;
    else if (p === `-${name}`) on = false;
  }
  return on;
}

// NaN-boxed VerinVal constants (exact match with runtime/verin_rt.h)
const VERIN_NULL = 0xfff8000000000000n;
const VERIN_FALSE = 0xfff9000000000000n;
const VERIN_TRUE = 0xfff9000000000001n;
const VERIN_TAG_STR = 0xfffa000000000000n;
const VERIN_TAG_LIST = 0xfffb000000000000n;
const VERIN_TAG_STRUCT = 0xfffd000000000000n;
const VERIN_TAG_TBUF = 0xfffe000000000000n;
const VERIN_TAG_CURSOR = 0xffff000000000000n;
const VERIN_TAG_MASK = 0xffff000000000000n;
const VERIN_PTR_MASK = 0x0000ffffffffffffn;
const VERIN_UNSET_F64_BITS = 0x7ff8000000000000n;

// Exact wasm32 VerinRtHeader layout offsets (verified via clang --target=wasm32)
const HDR_STATE_ID = 0;
const HDR_FUEL_REM = 4;
const HDR_PEND_TARGET = 12;
const HDR_DONE = 16;
const HDR_CHECK_INV = 17;
const HDR_OUTPUT = 24;
const HDR_SUBJECT = 32;
const HDR_EVENT_ARGS = 40;
const HDR_EVENT_ARGC = 44;
const HDR_SIZE = 104;

const USER_DATA_BASE = 131072; // Above verin_rt.wasm [0..90KB]

const SCALAR_NUM_TYPES = new Set([
  "int", "float", "i8", "u8", "i16", "u16", "i32", "u32", "i64", "u64", "f32", "f64",
]);

const ELEM_KIND_BY_NAME: Record<string, number> = {
  u8: 0, i8: 1, u16: 2, i16: 3, u32: 4, i32: 5, u64: 6, i64: 7, f32: 8, f64: 9, bool: 10,
};

const BIN_OP_CODES: Record<string, number> = {
  "+": 1, "-": 2, "*": 3, "/": 4, "%": 5,
  "==": 6, "!=": 7, "<": 8, "<=": 9, ">": 10, ">=": 11,
  "&&": 12, "||": 13, "??": 14,
};

const ENDIAN_MODES: Record<string, number> = {
  u16be: 0, u16le: 1, u32be: 2, u32le: 3, u64be: 4, u64le: 5, u24be: 6, u24le: 7,
  i16be: 8, i16le: 9, i32be: 10, i32le: 11,
};

const BIT_METHODS = new Set([
  "and", "or", "xor", "not", "and.not", "shr.u",
  "band", "bor", "bxor", "bnot", "shl", "shr", "rotl", "rotr",
  "popcnt", "clz", "ctz", "bswap",
  "wrap.add", "wrap.sub", "wrap.mul", "clamp.add", "clamp.sub",
]);

const CAP_NAMESPACES = new Set([
  "pty", "fs", "os", "git", "web", "sh", "proc", "data", "json", "math", "crypto", "host",
  "frame", "grammar", "flags", "telemetry", "stream", "kv", "sql", "clock", "rand", "bytes",
  "map", "glob", "path", "ip", "u8",
]);

function uleb(v: number): number[] {
  const out: number[] = [];
  let n = v >>> 0;
  do {
    let b = n & 0x7f;
    n >>>= 7;
    if (n !== 0) b |= 0x80;
    out.push(b);
  } while (n !== 0);
  return out;
}

function sleb32(v: number): number[] {
  const out: number[] = [];
  let n = v | 0;
  let more = true;
  while (more) {
    let b = n & 0x7f;
    n >>= 7;
    if ((n === 0 && (b & 0x40) === 0) || (n === -1 && (b & 0x40) !== 0)) more = false;
    else b |= 0x80;
    out.push(b);
  }
  return out;
}

function sleb64(v: bigint): number[] {
  const out: number[] = [];
  let n = BigInt.asIntN(64, v);
  let more = true;
  while (more) {
    let b = Number(n & 0x7fn);
    n >>= 7n;
    if ((n === 0n && (b & 0x40) === 0) || (n === -1n && (b & 0x40) !== 0)) more = false;
    else b |= 0x80;
    out.push(b);
  }
  return out;
}

const _rtF64Buf = new ArrayBuffer(8);
const _rtF64View = new DataView(_rtF64Buf);
const _rtF64U8 = new Uint8Array(_rtF64Buf);
const _rtTextEnc = new TextEncoder();

class RtByteWriter {
  buf: Uint8Array;
  len = 0;

  constructor(initialCap = 256) {
    this.buf = new Uint8Array(initialCap);
  }

  ensure(extra: number): void {
    const need = this.len + extra;
    if (need <= this.buf.length) return;
    let cap = this.buf.length << 1;
    while (cap < need) cap <<= 1;
    const next = new Uint8Array(cap);
    next.set(this.buf.subarray(0, this.len));
    this.buf = next;
  }

  u8(b: number): void {
    if (this.len >= this.buf.length) this.ensure(1);
    this.buf[this.len++] = b;
  }

  uleb(n: number): void {
    let v = n >>> 0;
    if (v < 0x80) {
      if (this.len >= this.buf.length) this.ensure(1);
      this.buf[this.len++] = v;
      return;
    }
    this.ensure(5);
    let p = this.len;
    const buf = this.buf;
    do {
      let b = v & 0x7f;
      v >>>= 7;
      if (v !== 0) b |= 0x80;
      buf[p++] = b;
    } while (v !== 0);
    this.len = p;
  }

  sleb32(n: number): void {
    let v = n | 0;
    if (v >= -64 && v <= 63) {
      if (this.len >= this.buf.length) this.ensure(1);
      this.buf[this.len++] = v & 0x7f;
      return;
    }
    this.ensure(5);
    let p = this.len;
    const buf = this.buf;
    while (true) {
      const b = v & 0x7f;
      v >>= 7;
      if ((v === 0 && (b & 0x40) === 0) || (v === -1 && (b & 0x40) !== 0)) {
        buf[p++] = b;
        this.len = p;
        return;
      }
      buf[p++] = b | 0x80;
    }
  }

  sleb64(v: bigint): void {
    this.ensure(10);
    let n = BigInt.asIntN(64, v);
    let p = this.len;
    const buf = this.buf;
    while (true) {
      const b = Number(n & 0x7fn);
      n >>= 7n;
      if ((n === 0n && (b & 0x40) === 0) || (n === -1n && (b & 0x40) !== 0)) {
        buf[p++] = b;
        this.len = p;
        return;
      }
      buf[p++] = b | 0x80;
    }
  }

  f64(v: number): void {
    this.ensure(8);
    _rtF64View.setFloat64(0, v, true);
    this.buf.set(_rtF64U8, this.len);
    this.len += 8;
  }

  bytes(src: Uint8Array | number[]): void {
    const n = src.length;
    if (n === 0) return;
    this.ensure(n);
    this.buf.set(src, this.len);
    this.len += n;
  }

  writeName(s: string): void {
    const u8 = encodeUtf8U8(s);
    this.uleb(u8.length);
    this.bytes(u8);
  }

  writeSection(id: number, payload: Uint8Array | number[]): void {
    this.u8(id);
    this.uleb(payload.length);
    this.bytes(payload);
  }

  view(): Uint8Array {
    return this.buf.subarray(0, this.len);
  }

  slice(): Uint8Array {
    return this.buf.slice(0, this.len);
  }
}

const _rtScratchBody = new RtByteWriter(4096);

function encodeUtf8U8(s: string): Uint8Array {
  const n = s.length;
  let ascii = true;
  for (let i = 0; i < n; i++) {
    if (s.charCodeAt(i) >= 0x80) { ascii = false; break; }
  }
  if (ascii) {
    const out = new Uint8Array(n);
    for (let i = 0; i < n; i++) out[i] = s.charCodeAt(i);
    return out;
  }
  return _rtTextEnc.encode(s);
}

function f64Bytes(v: number): number[] {
  _rtF64View.setFloat64(0, v, true);
  return [_rtF64U8[0]!, _rtF64U8[1]!, _rtF64U8[2]!, _rtF64U8[3]!, _rtF64U8[4]!, _rtF64U8[5]!, _rtF64U8[6]!, _rtF64U8[7]!];
}

function encodeName(s: string): number[] {
  const b = encodeUtf8U8(s);
  const out = uleb(b.length);
  for (let i = 0; i < b.length; i++) out.push(b[i]!);
  return out;
}

function appendBytes(dst: number[], src: Uint8Array | number[]): void {
  for (let i = 0; i < src.length; i++) dst.push(src[i]!);
}

function encodeSection(id: number, payload: number[]): number[] {
  const out: number[] = [id];
  appendBytes(out, uleb(payload.length));
  appendBytes(out, payload);
  return out;
}

function sanitizeSym(name: string): string {
  return name.replace(/[^a-zA-Z0-9_]/g, "_");
}

function fnv1a32(bytes: Uint8Array): number {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < bytes.length; i++) {
    h ^= bytes[i];
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h === 0 ? 1 : h;
}

/** Static data pool placed at linear memory `USER_DATA_BASE` (131072). */
class WasmDataPool {
  readonly baseAddr = USER_DATA_BASE;
  private buf: number[] = [];
  private rawCache = new Map<string, { ptr: number; len: number }>();
  private sstrCache = new Map<string, { sstrAddr: number; ptr: number; len: number; hash: number }>();
  private bytesCache = new Map<string, { addr: number; dataPtr: number; byteLen: number }>();
  private simdScratchAddr = 0;
  aesHelperDefIdx = -1;
  clmulHelperDefIdx = -1;

  get size(): number {
    return this.buf.length;
  }

  allocSimdScratch(bytes: number): number {
    if (this.simdScratchAddr === 0) {
      const sz = Math.max(128, bytes);
      this.simdScratchAddr = this.allocRawBytes(new Array(sz).fill(0), 16);
    }
    return this.simdScratchAddr;
  }

  align(a: number): void {
    while (this.buf.length % a !== 0) this.buf.push(0);
  }

  allocRawBytes(bytes: number[], alignTo = 4): number {
    this.align(alignTo);
    const addr = this.baseAddr + this.buf.length;
    for (let i = 0; i < bytes.length; i++) this.buf.push(bytes[i]);
    return addr;
  }

  writeU32At(arr: number[], v: number): void {
    arr.push(v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff);
  }

  internRaw(s: string): { ptr: number; len: number } {
    const existing = this.rawCache.get(s);
    if (existing) return existing;
    const b = Buffer.from(s, "utf8");
    const ptr = this.allocRawBytes([...b, 0], 1);
    const entry = { ptr, len: b.length };
    this.rawCache.set(s, entry);
    return entry;
  }

  internSsStr(s: string): { sstrAddr: number; ptr: number; len: number; hash: number } {
    const existing = this.sstrCache.get(s);
    if (existing) return existing;
    const b = Buffer.from(s, "utf8");
    const raw = this.internRaw(s);
    let ascii = true;
    for (let i = 0; i < b.length; i++) {
      if (b[i] > 127) { ascii = false; break; }
    }
    const hash = fnv1a32(b);
    const flags = 4 | (ascii ? 1 : 0); // VERIN_STR_STATIC | (VERIN_STR_ASCII)
    const hdr: number[] = [];
    this.writeU32At(hdr, 1);        // rc = 1
    this.writeU32At(hdr, raw.len);  // len
    this.writeU32At(hdr, flags);    // flags
    this.writeU32At(hdr, hash);     // hash
    this.writeU32At(hdr, raw.ptr);  // ptr (wasm32 4B)
    const sstrAddr = this.allocRawBytes(hdr, 4);
    const entry = { sstrAddr, ptr: raw.ptr, len: raw.len, hash };
    this.sstrCache.set(s, entry);
    return entry;
  }

  internSsBytesInfo(hex: string): { addr: number; dataPtr: number; byteLen: number } {
    const existing = this.bytesCache.get(hex);
    if (existing !== undefined) return existing;
    const raw: number[] = [];
    for (let i = 0; i < hex.length; i += 2) raw.push(parseInt(hex.slice(i, i + 2), 16) & 0xff);
    const dataPtr = this.allocRawBytes(raw.length > 0 ? raw : [0], 4);
    const hdr: number[] = [];
    this.writeU32At(hdr, 1);          // rc = 1
    this.writeU32At(hdr, raw.length); // len
    this.writeU32At(hdr, raw.length); // cap
    this.writeU32At(hdr, 68);         // flags = VERIN_STR_STATIC (4) | VERIN_TBUF_SLICE (64)
    this.writeU32At(hdr, 256);        // elem_kind=0 (u8), elem_size=1, _pad=0
    this.writeU32At(hdr, dataPtr);    // data ptr (wasm32 4B)
    const addr = this.allocRawBytes(hdr, 4);
    const entry = { addr, dataPtr, byteLen: raw.length };
    this.bytesCache.set(hex, entry);
    return entry;
  }

  internSsBytes(hex: string): number {
    return this.internSsBytesInfo(hex).addr;
  }

  internStructDesc(name: string, fieldNames: string[]): number {
    const nRaw = this.internRaw(name);
    let arrAddr = 0;
    if (fieldNames.length > 0) {
      const ptrs: number[] = [];
      for (const fn of fieldNames) {
        const ss = this.internSsStr(fn);
        this.writeU32At(ptrs, ss.sstrAddr);
      }
      arrAddr = this.allocRawBytes(ptrs, 4);
    }
    const desc: number[] = [];
    this.writeU32At(desc, nRaw.ptr);
    this.writeU32At(desc, nRaw.len);
    this.writeU32At(desc, fieldNames.length);
    this.writeU32At(desc, arrAddr);
    return this.allocRawBytes(desc, 4);
  }

  bytes(): number[] {
    return this.buf;
  }
}

class TypeAndImportTable {
  readonly types: Array<{ params: number[]; results: number[] }> = [];
  private typeMap = new Map<string, number>();
  readonly imports: Array<{ name: string; typeIdx: number }> = [];
  private importMap = new Map<string, number>();

  getType(params: number[], results: number[]): number {
    const key = `${params.join(",")}=>${results.join(",")}`;
    const existing = this.typeMap.get(key);
    if (existing !== undefined) return existing;
    const idx = this.types.length;
    this.types.push({ params, results });
    this.typeMap.set(key, idx);
    return idx;
  }

  useImport(name: string, params: number[], results: number[]): number {
    const existing = this.importMap.get(name);
    if (existing !== undefined) return existing;
    const idx = this.imports.length;
    this.imports.push({ name, typeIdx: this.getType(params, results) });
    this.importMap.set(name, idx);
    return idx;
  }
}

type ValAbi = "f64" | "i64" | "bool" | "val" | "mutptr" | `simd:${string}`;
type RetAbi = "f64" | "i64" | "bool" | "val" | `simd:${string}`;

interface UserFnSig {
  defIdx: number;
  name: string;
  params: FnDecl["params"];
  paramAbis: ValAbi[];
  retAbi: RetAbi;
}

interface HoistedStrInfo {
  valSlot: number;
  dpSlot: number;
  lenSlot: number;
  isStrSlot: number;
  constDp?: number;
  constLen?: number;
}

interface StructInfo {
  name: string;
  descAddr: number;
  fields: Array<{ name: string; typeName: string; defaultExpr?: Expr; idx: number }>;
  fieldIdx: Map<string, number>;
}

type CodeChunk = Uint8Array | { defCall: number };

interface LoopTarget {
  breakDepth: number;
  continueDepth: number;
}

class WasmFnEmitter {
  private chunks: CodeChunk[] = [];
  private cur = new RtByteWriter(256);
  private extraLocals: number[] = [];
  private paramCount: number;
  private depth = 0; // block/loop/if nesting depth
  private loops: LoopTarget[] = [];
  private locals = new Map<string, { slot: number; kind: "f64" | "u32" | "i64" | "i1" | "val" | "mutptr" }>();
  private hoistedStrParams = new Map<string, HoistedStrInfo>();
  private hoistedFuelLoops = new Set<Stmt>();
  private localStrBuilders = new Map<string, { ptrSlot: number; lenSlot: number; capSlot: number; ascSlot: number }>();
  private localNumArrays = new Map<string, string>();
  private localBytesLits = new Map<string, { dataPtr: number; byteLen: number }>();
  private localStructType = new Map<string, string>();
  private localSoaType = new Map<string, string>();
  private paramNames = new Set<string>();
  currentFnName = "";
  private localCursors = new Set<string>();
  private numericLocalNames = new Set<string>();
  private f64PipeSubjects: number[] = [];
  private hoistedLoopTbufs = new Map<string, { dpLocal: number; elemType: string; iterVar: string; stride: number; minOff: number; maxOff: number }>();

  private inferStructType(expr: Expr): string | undefined {
    if (expr.kind === "struct_lit") return this.structs.has(expr.structName) ? expr.structName : undefined;
    if (expr.kind === "struct_with") return this.inferStructType(expr.base);
    if (expr.kind === "ident") return this.localStructType.get(expr.name);
    if (expr.kind === "call" && expr.callee.kind === "ident") {
      const fn = this.ir.checked.program.fns.find((f) => f.name === expr.callee.name);
      if (fn?.returnType) {
        const base = fn.returnType.replace(/\?$/, "").trim();
        if (this.structs.has(base)) return base;
      }
      return undefined;
    }
    if (expr.kind === "prop") {
      const base = this.inferStructType(expr.object);
      if (base) {
        const st = this.structs.get(base);
        const fIdx = st?.fieldIdx.get(expr.prop);
        if (st && fIdx !== undefined) {
          const tn = st.fields[fIdx]!.typeName.replace(/\?$/, "").trim();
          if (this.structs.has(tn)) return tn;
        }
      }
    }
    if (expr.kind === "index" && expr.index.kind !== "range") {
      const soaInner = this.resolveSoaExprType(expr.object);
      if (soaInner) return soaInner;
    }
    return undefined;
  }

  private resolveSoaExprType(expr: Expr): string | undefined {
    if (expr.kind === "ident") return this.localSoaType.get(expr.name);
    if (expr.kind === "prop") {
      const base = this.inferStructType(expr.object);
      if (base) {
        const st = this.structs.get(base);
        const fIdx = st?.fieldIdx.get(expr.prop);
        if (st && fIdx !== undefined) {
          const tn = st.fields[fIdx]!.typeName.trim();
          if (tn.startsWith("soa ")) {
            const inner = tn.slice(4).replace(/\[\]\??$/, "").trim();
            if (this.structs.has(inner)) return inner;
          }
        }
      }
    }
    return undefined;
  }

  private resolveSoaCol(obj: Expr): { key: string; soaVar: string; fieldIdx: number; elemType: string } | undefined {
    if (obj.kind !== "prop") return undefined;
    const stName = this.resolveSoaExprType(obj.object);
    if (!stName) return undefined;
    const st = this.structs.get(stName);
    if (!st) return undefined;
    const fIdx = st.fieldIdx.get(obj.prop);
    if (fIdx === undefined) return undefined;
    const fBase = st.fields[fIdx]!.typeName.replace(/\?$/, "").trim();
    const soaVar = obj.object.kind === "ident" ? obj.object.name : "";
    const key = soaVar ? `${soaVar}.${obj.prop}` : "";
    return { key, soaVar, fieldIdx: fIdx, elemType: fBase };
  }

  private resolveStructNumArrayField(expr: Expr): string | undefined {
    if (expr.kind !== "prop") return undefined;
    const stName = this.inferStructType(expr.object);
    if (!stName) return undefined;
    const st = this.structs.get(stName);
    const fIdx = st?.fieldIdx.get(expr.prop);
    if (!st || fIdx === undefined) return undefined;
    const tn = st.fields[fIdx]!.typeName.trim();
    if (tn.endsWith("?")) return undefined;
    if (tn === "bytes") return "u8";
    if (tn.endsWith("[]") && !tn.startsWith("soa ")) {
      const elem = tn.slice(0, -2).trim();
      if (["u8", "i8", "u16", "i16", "u32", "i32", "u64", "i64", "f32", "f64"].includes(elem)) return elem;
    }
    return undefined;
  }

  private resolveStructScalarField(expr: Expr): "int" | "float" | "bool" | undefined {
    if (expr.kind !== "prop") return undefined;
    const stName = this.inferStructType(expr.object);
    if (!stName) return undefined;
    const st = this.structs.get(stName);
    const fIdx = st?.fieldIdx.get(expr.prop);
    if (!st || fIdx === undefined) return undefined;
    const tn = st.fields[fIdx]!.typeName.trim();
    if (tn.endsWith("?")) return undefined;
    if (["int", "i8", "u8", "i16", "u16", "i32", "u32", "i64", "u64"].includes(tn)) return "int";
    if (["float", "f32", "f64"].includes(tn)) return "float";
    if (tn === "bool") return "bool";
    return undefined;
  }

  private isFreshNonAliasingExpr(expr: Expr): boolean {
    switch (expr.kind) {
      case "int": case "float": case "bool": case "null":
      case "string": case "str": case "bytes_lit": case "typed_array":
      case "struct_lit": case "struct_with": case "binary": case "unary":
      case "list": case "record": case "call":
        return true;
      default:
        return this.isNumeric(expr);
    }
  }

  private emitFreezeStructLocal(valSlot: number): void {
    const ptr = this.allocLocal(I32);
    this.lget(valSlot); this.i64(VERIN_TAG_MASK); this.op(OP_I64_AND); this.i64(VERIN_TAG_STRUCT); this.op(OP_I64_EQ);
    this.enterIf(VOID);
    this.lget(valSlot); this.op(OP_I32_WRAP_I64); this.ltee(ptr);
    this.i32Load(4); this.i32(2); this.op(OP_I32_AND);
    this.enterIf(VOID);
    this.lget(ptr); this.i32(2); this.i32Store(0);
    this.endBlock();
    this.endBlock();
  }

  private tryEmitCowStructAssign(stmtName: string, stmtValue: Expr, loc: { kind: "val" | "mutptr"; slot: number }): boolean {
    let cowInvFn: UserFnSig | null = null;
    let cowWith: Extract<Expr, { kind: "struct_with" }> | null = null;
    if (stmtValue.kind === "struct_with" && stmtValue.base.kind === "ident" && stmtValue.base.name === stmtName) {
      cowWith = stmtValue;
    } else if (
      stmtValue.kind === "call" &&
      stmtValue.callee.kind === "ident" &&
      stmtValue.callee.name.startsWith("__inv_check_") &&
      stmtValue.args.length === 1 &&
      stmtValue.args[0]!.kind === "struct_with" &&
      stmtValue.args[0]!.base.kind === "ident" &&
      stmtValue.args[0]!.base.name === stmtName
    ) {
      cowInvFn = this.userFns.get(stmtValue.callee.name) ?? null;
      if (cowInvFn) cowWith = stmtValue.args[0]! as Extract<Expr, { kind: "struct_with" }>;
    }
    if (!cowWith) return false;
    const baseStName = this.inferStructType(cowWith.base);
    const baseSt = baseStName ? this.structs.get(baseStName) : undefined;
    if (!baseSt) return false;
    // Evaluate all RHS entry values FIRST (preserving atomic multi-field `with` semantics).
    const evalEntries: Array<{ fIdx: number; valSlot: number }> = [];
    for (const en of cowWith.entries) {
      const fIdx = baseSt.fieldIdx.get(en.key);
      if (fIdx === undefined) continue;
      const fv = this.allocLocal(I64);
      this.emitValExpr(en.value); this.lset(fv);
      if (!this.isFreshNonAliasingExpr(en.value)) this.emitFreezeStructLocal(fv);
      evalEntries.push({ fIdx, valSlot: fv });
    }
    const curVal = this.allocLocal(I64);
    const outVal = this.allocLocal(I64);
    const ptr = this.allocLocal(I32);
    if (loc.kind === "mutptr") {
      this.lget(loc.slot); this.i64Load(0); this.lset(curVal);
    } else {
      this.lget(loc.slot); this.lset(curVal);
    }
    this.lget(curVal); this.i64(VERIN_TAG_MASK); this.op(OP_I64_AND); this.i64(VERIN_TAG_STRUCT); this.op(OP_I64_EQ);
    this.enterIf(VOID);
    this.lget(curVal); this.op(OP_I32_WRAP_I64); this.ltee(ptr);
    this.i32Load(0); this.i32(1); this.op(OP_I32_EQ);
    this.lget(ptr); this.i32Load(4); this.i32(2); this.op(OP_I32_AND); this.i32(0); this.op(OP_I32_NE);
    this.op(OP_I32_AND);
    this.enterIf(VOID);
    // In-place fast path (rc == 1 && VERIN_STR_ARENA)!
    for (const e of evalEntries) {
      this.lget(ptr); this.lget(e.valSlot); this.i64Store(16 + e.fIdx * 8);
    }
    this.lget(curVal); this.lset(outVal);
    this.emitElse();
    // Clone slow path
    this.pushM(); this.lget(curVal);
    this.callImp("verin_struct_clone", [I32, I64], [I64]);
    this.ltee(outVal); this.op(OP_I32_WRAP_I64); this.lset(ptr);
    for (const e of evalEntries) {
      this.lget(ptr); this.lget(e.valSlot); this.i64Store(16 + e.fIdx * 8);
    }
    this.endBlock();
    this.emitElse();
    this.pushM(); this.lget(curVal);
    this.callImp("verin_struct_clone", [I32, I64], [I64]);
    this.ltee(outVal); this.op(OP_I32_WRAP_I64); this.lset(ptr);
    for (const e of evalEntries) {
      this.lget(ptr); this.lget(e.valSlot); this.i64Store(16 + e.fIdx * 8);
    }
    this.endBlock();
    if (cowInvFn) {
      this.pushM(); this.lget(outVal);
      this.callDef(cowInvFn.defIdx);
      this.lset(outVal);
    }
    if (loc.kind === "mutptr") {
      this.lget(loc.slot); this.lget(outVal); this.i64Store(0);
    } else {
      this.lget(outVal); this.lset(loc.slot);
    }
    return true;
  }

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
    const ds = matchScaled(index);
    if (ds !== undefined) return { stride: ds, off: 0 };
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
  private deferStack: Array<{ onErrorOnly: boolean; body: Stmt[]; armedLocal: number }> = [];
  private unsignedVars: Set<string> = new Set();
  private pipeSubjectUnsigned: boolean[] = [];
  private simdEnv = new Map<string, string>();
  private simdLocals = new Map<string, { slots: number[]; simdType: string }>();
  private simdScalarLocals = new Map<string, { slot: number; simdType: string }>();
  private ownedU8MoveLocals = new Set<string>();
  private readOnlyBytesViewLocals = new Set<string>();
  private fullOverwriteU8Locals = new Set<string>();
  private hoistedTbufs = new Map<string, { dpSlot: number; lenSlot: number }>();
  private hoistedLocalTbufInit = new Set<string>();
  private currentParamNames = new Set<string>();
  private fnRetSimd: ReadonlyMap<string, string>;
  private simdEmitter: WasmSimdEmitter;
  private machineBytes: number;
  private txActive = false;

  readonly ir: IrModule;
  readonly pool: WasmDataPool;
  readonly tbl: TypeAndImportTable;
  readonly userFns: Map<string, UserFnSig>;
  readonly structs: Map<string, StructInfo>;
  readonly enumValues: Map<string, Map<string, number>>;
  readonly viewDefIdxs: Map<string, { defIdx: number; paramAbis: ValAbi[]; retAbi: "f64" | "bool" | "val"; view: ViewDecl }>;
  readonly inUserFn: boolean;
  readonly inStdFn: boolean;
  readonly retAbi: RetAbi | "void";
  readonly spGlobalIdx: number;

  constructor(ctx: {
    paramCount: number;
    ir: IrModule;
    pool: WasmDataPool;
    tbl: TypeAndImportTable;
    userFns: Map<string, UserFnSig>;
    structs: Map<string, StructInfo>;
    enumValues: Map<string, Map<string, number>>;
    viewDefIdxs: Map<string, { defIdx: number; paramAbis: ValAbi[]; retAbi: "f64" | "bool" | "val"; view: ViewDecl }>;
    inUserFn: boolean;
    inStdFn?: boolean;
    retAbi: RetAbi | "void";
    machineBytes: number;
    spGlobalIdx: number;
    fnRetSimd: ReadonlyMap<string, string>;
  }) {
    this.paramCount = ctx.paramCount;
    this.ir = ctx.ir;
    this.unsignedVars = collectUnsignedVarNames(ctx.ir.checked);
    this.pool = ctx.pool;
    this.tbl = ctx.tbl;
    this.userFns = ctx.userFns;
    this.structs = ctx.structs;
    this.enumValues = ctx.enumValues;
    this.viewDefIdxs = ctx.viewDefIdxs;
    this.inUserFn = ctx.inUserFn;
    this.inStdFn = ctx.inStdFn ?? false;
    this.retAbi = ctx.retAbi;
    this.machineBytes = ctx.machineBytes;
    this.spGlobalIdx = ctx.spGlobalIdx;
    this.fnRetSimd = ctx.fnRetSimd;
    this.simdEmitter = new WasmSimdEmitter({
      emit: (...bytes: number[]) => {
        for (const b of bytes) this.cur.u8(b);
      },
      allocI32: () => this.allocLocal(I32),
      allocI64: () => this.allocLocal(I64),
      allocF32: () => this.allocLocal(F32),
      allocF64: () => this.allocLocal(F64),
      allocV128: () => this.allocLocal(V128),
      localGet: (idx) => this.lget(idx),
      localSet: (idx) => this.lset(idx),
      localTee: (idx) => this.ltee(idx),
      i32Const: (v) => this.i32(v),
      i64Const: (v) => this.i64(v),
      f64Const: (v) => this.f64(v),
      v128Load: (off = 0) => this.v128Load(off),
      v128Store: (off = 0) => this.v128Store(off),
      v128Zero: () => this.v128Zero(),
      simd: (op) => this.simd(op),
      simdLane: (op, lane) => this.simdLane(op, lane),
      simdShuffle: (lanes) => this.simdShuffle(lanes),
      emitExprAsI32: (e) => this.emitI32Expr(e),
      emitExprAsI64: (e) => this.emitI64Expr(e),
      emitExprAsF64: (e) => this.emitF64Expr(e),
      emitBoolExpr: (e) => this.emitBoolExpr(e),
      emitBufPtrLen: (e) => this.emitSimdBufPtrLen(e),
      getConstBuf: (e) => {
        if (e.kind === "bytes_lit") {
          const info = this.pool.internSsBytesInfo(e.hex);
          return { dataPtr: info.dataPtr, byteLen: info.byteLen };
        }
        if (e.kind === "ident") {
          const bl = this.localBytesLits.get(e.name);
          if (bl) return bl;
          const h = this.hoistedStrParams.get(e.name);
          if (h && h.constDp !== undefined && h.constLen !== undefined) {
            return { dataPtr: h.constDp, byteLen: h.constLen };
          }
        }
        return null;
      },
      emitAllocScratch: (bytes) => {
        const p = this.simdEmitter.allocI32();
        this.i32(this.pool.allocSimdScratch(bytes));
        this.lset(p);
        return p;
      },
      getSimdLocalSlots: (name) => this.simdLocals.get(name),
      getSimdScalarSlot: (name) => this.simdScalarLocals.get(name),
      emitUserFnCallSimd: (fnName, args) => {
        const fn = this.userFns.get(fnName);
        if (!fn || !fn.retAbi.startsWith("simd:")) return null;
        this.emitUserFnCall(fn, args);
        const k = getSimdChunkCount(fn.retAbi.slice(5));
        const out: number[] = new Array(k);
        for (let c = k - 1; c >= 0; c--) {
          const s = this.simdEmitter.allocV128();
          this.lset(s);
          out[c] = s;
        }
        return out;
      },
      callAesRoundHelper: () => this.callDef(this.pool.aesHelperDefIdx),
      callClmul64Helper: () => this.callDef(this.pool.clmulHelperDefIdx),
      simdEnv: this.simdEnv,
      fnRetSimd: this.fnRetSimd,
    });
  }

  private emitSimdBufPtrLen(e: Expr): { dpLocal: number; lenLocal: number } {
    if (e.kind === "ident") {
      const sb = this.localStrBuilders.get(e.name);
      if (sb) return { dpLocal: sb.ptrSlot, lenLocal: sb.lenSlot };
      const h = this.hoistedStrParams.get(e.name);
      if (h && h.constDp === undefined) return { dpLocal: h.dpSlot, lenLocal: h.lenSlot };
      const ht = this.hoistedTbufs.get(e.name);
      if (ht) return { dpLocal: ht.dpSlot, lenLocal: ht.lenSlot };
    }
    const dpLocal = this.simdEmitter.allocI32();
    const lenLocal = this.simdEmitter.allocI32();
    if (e.kind === "bytes_lit") {
      const info = this.pool.internSsBytesInfo(e.hex);
      this.i32(info.dataPtr); this.lset(dpLocal);
      this.i32(info.byteLen); this.lset(lenLocal);
      return { dpLocal, lenLocal };
    }
    if (e.kind === "ident") {
      const bl = this.localBytesLits.get(e.name);
      if (bl) {
        this.i32(bl.dataPtr); this.lset(dpLocal);
        this.i32(bl.byteLen); this.lset(lenLocal);
        return { dpLocal, lenLocal };
      }
      const h = this.hoistedStrParams.get(e.name);
      if (h && h.constDp !== undefined && h.constLen !== undefined) {
        this.i32(h.constDp); this.lset(dpLocal);
        this.i32(h.constLen); this.lset(lenLocal);
        return { dpLocal, lenLocal };
      }
      const locElem = this.localNumArrays.get(e.name);
      if (locElem && (!this.currentParamNames.has(e.name) || locElem !== "u8")) {
        const ptr = this.simdEmitter.allocI32();
        this.emitValExpr(e);
        this.op(OP_I32_WRAP_I64);
        this.ltee(ptr);
        this.i32Load(4);
        this.lset(lenLocal);
        this.lget(ptr);
        this.i32Load(20);
        this.lset(dpLocal);
        return { dpLocal, lenLocal };
      }
    }
    const v = this.simdEmitter.allocI64();
    const ptr = this.simdEmitter.allocI32();
    this.emitValExpr(e);
    this.ltee(v);
    this.op(OP_I32_WRAP_I64);
    this.lset(ptr);
    this.lget(ptr);
    this.i32Load(4);
    this.lset(lenLocal);
    this.lget(v);
    this.i64(VERIN_TAG_MASK);
    this.op(OP_I64_AND);
    this.i64(VERIN_TAG_STR);
    this.op(OP_I64_EQ);
    this.enterIf(I32);
    this.lget(ptr);
    this.i32Load(16);
    this.emitElse();
    this.lget(ptr);
    this.i32Load(20);
    this.endBlock();
    this.lset(dpLocal);
    return { dpLocal, lenLocal };
  }

  // Raw byte emission
  op(b0: number, b1?: number, b2?: number, ...rest: number[]): void {
    if (b1 === undefined) {
      this.cur.u8(b0);
      return;
    }
    if (b2 === undefined) {
      this.cur.ensure(2);
      const p = this.cur.len;
      this.cur.buf[p] = b0;
      this.cur.buf[p + 1] = b1;
      this.cur.len = p + 2;
      return;
    }
    this.cur.ensure(3 + rest.length);
    let p = this.cur.len;
    const buf = this.cur.buf;
    buf[p++] = b0;
    buf[p++] = b1;
    buf[p++] = b2;
    for (let i = 0; i < rest.length; i++) buf[p++] = rest[i]!;
    this.cur.len = p;
  }
  i32(v: number): void { this.cur.u8(OP_I32_CONST); this.cur.sleb32(v); }
  i64(v: bigint): void { this.cur.u8(OP_I64_CONST); this.cur.sleb64(v); }
  f64(v: number): void { this.cur.u8(OP_F64_CONST); this.cur.f64(v); }
  lget(slot: number): void { this.cur.u8(OP_LOCAL_GET); this.cur.uleb(slot); }
  lset(slot: number): void { this.cur.u8(OP_LOCAL_SET); this.cur.uleb(slot); }
  ltee(slot: number): void { this.cur.u8(OP_LOCAL_TEE); this.cur.uleb(slot); }
  gget(idx: number): void { this.cur.u8(OP_GLOBAL_GET); this.cur.uleb(idx); }
  gset(idx: number): void { this.cur.u8(OP_GLOBAL_SET); this.cur.uleb(idx); }

  private memOp(op: number, align: number, off: number): void {
    this.cur.ensure(7);
    this.cur.buf[this.cur.len++] = op;
    this.cur.buf[this.cur.len++] = align;
    this.cur.uleb(off);
  }
  i32Load(off = 0, align = 2): void { this.memOp(OP_I32_LOAD, align, off); }
  i64Load(off = 0, align = 3): void { this.memOp(OP_I64_LOAD, align, off); }
  f32Load(off = 0, align = 2): void { this.memOp(OP_F32_LOAD, align, off); }
  f64Load(off = 0, align = 3): void { this.memOp(OP_F64_LOAD, align, off); }
  u8Load(off = 0): void { this.memOp(OP_I32_LOAD8_U, 0, off); }
  u16Load(off = 0, align = 0): void { this.memOp(OP_I32_LOAD16_U, align, off); }
  i32Store(off = 0, align = 2): void { this.memOp(OP_I32_STORE, align, off); }
  i64Store(off = 0, align = 3): void { this.memOp(OP_I64_STORE, align, off); }
  f32Store(off = 0, align = 2): void { this.memOp(OP_F32_STORE, align, off); }
  f64Store(off = 0, align = 3): void { this.memOp(OP_F64_STORE, align, off); }
  u8Store(off = 0): void { this.memOp(OP_I32_STORE8, 0, off); }
  // Bet 145: WebAssembly SIMD128 (v128) helpers for hoisted loop auto-vectorization
  v128Load(off = 0): void { this.cur.u8(0xfd); this.cur.u8(0x00); this.cur.u8(0x00); this.cur.uleb(off); }
  v128Store(off = 0): void { this.cur.u8(0xfd); this.cur.u8(0x0b); this.cur.u8(0x00); this.cur.uleb(off); }
  v128Zero(): void { this.cur.u8(0xfd); this.cur.u8(0x0c); for (let i = 0; i < 16; i++) this.cur.u8(0); }
  simd(op: number): void { this.cur.u8(0xfd); this.cur.uleb(op); }
  simdLane(op: number, lane: number): void { this.cur.u8(0xfd); this.cur.uleb(op); this.cur.u8(lane); }
  simdShuffle(lanes: number[]): void { this.cur.u8(0xfd); this.cur.u8(0x0d); for (const l of lanes) this.cur.u8(l); }

  allocLocal(ty: number): number {
    const idx = this.paramCount + this.extraLocals.length;
    this.extraLocals.push(ty);
    return idx;
  }

  callImp(name: string, params: number[], results: number[]): void {
    const idx = this.tbl.useImport(name, params, results);
    this.cur.u8(OP_CALL);
    this.cur.uleb(idx);
  }

  callDef(defIdx: number): void {
    if (this.cur.len > 0) {
      this.chunks.push(this.cur.slice());
      this.cur.len = 0;
    }
    this.chunks.push({ defCall: defIdx });
  }

  enterBlock(bt = VOID): void { this.op(OP_BLOCK, bt); this.depth++; }
  enterLoop(bt = VOID): void { this.op(OP_LOOP, bt); this.depth++; }
  enterIf(bt = VOID): void { this.op(OP_IF, bt); this.depth++; }
  emitElse(): void { this.cur.u8(OP_ELSE); }
  endBlock(): void { this.cur.u8(OP_END); this.depth--; }
  br(rel: number): void { this.cur.u8(OP_BR); this.cur.uleb(rel); }
  brIf(rel: number): void { this.cur.u8(OP_BR_IF); this.cur.uleb(rel); }
  brTable(targets: number[], defaultTarget: number): void {
    this.cur.u8(OP_BR_TABLE);
    this.cur.uleb(targets.length);
    for (const t of targets) this.cur.uleb(t);
    this.cur.uleb(defaultTarget);
  }

  finishInto(out: RtByteWriter, importCount: number): void {
    if (this.cur.len > 0) {
      this.chunks.push(this.cur.view());
    }
    const runs: Array<{ count: number; ty: number }> = [];
    for (let i = 0; i < this.extraLocals.length; i++) {
      const ty = this.extraLocals[i]!;
      if (runs.length > 0 && runs[runs.length - 1]!.ty === ty) runs[runs.length - 1]!.count++;
      else runs.push({ count: 1, ty });
    }
    const body = _rtScratchBody;
    body.len = 0;
    body.uleb(runs.length);
    for (let i = 0; i < runs.length; i++) {
      body.uleb(runs[i]!.count);
      body.u8(runs[i]!.ty);
    }
    for (let i = 0; i < this.chunks.length; i++) {
      const ch = this.chunks[i]!;
      if (ch instanceof Uint8Array) {
        body.bytes(ch);
      } else {
        body.u8(OP_CALL);
        body.uleb(importCount + ch.defCall);
      }
    }
    body.u8(OP_END);
    out.uleb(body.len);
    out.bytes(body.view());
  }

  // Machine field offset (m + 104 + (slot - 1) * 8)
  fieldOff(slot: IrFieldSlot): number {
    return HDR_SIZE + (slot.structFieldIdx - 1) * 8;
  }

  // Push pointer `m` (always local 0!)
  pushM(): void { this.lget(0); }

  emitFuel(cost: number, isLoop = false): void {
    if (this.ir.fuelMetering === "off") return;
    if (this.ir.fuelMetering === "loops" && !isLoop) return;
    const rem = this.allocLocal(I32);
    this.pushM();
    this.i32Load(HDR_FUEL_REM);
    this.i32(cost);
    this.op(OP_I32_SUB);
    this.ltee(rem);
    this.pushM();
    this.lget(rem);
    this.i32Store(HDR_FUEL_REM);
    this.i32(0);
    this.op(OP_I32_LT_S);
    this.enterIf(VOID);
    this.pushM();
    this.callImp("verin_trap_fuel", [I32], []);
    this.op(OP_UNREACHABLE);
    this.endBlock();
  }

  emitFuelDyn(countLocal: number): void {
    if (this.ir.fuelMetering === "off") return;
    this.lget(countLocal);
    this.i32(0);
    this.op(OP_I32_GT_S);
    this.enterIf(VOID);
    const rem = this.allocLocal(I32);
    this.pushM();
    this.i32Load(HDR_FUEL_REM);
    this.lget(countLocal);
    this.op(OP_I32_SUB);
    this.ltee(rem);
    this.pushM();
    this.lget(rem);
    this.i32Store(HDR_FUEL_REM);
    this.i32(0);
    this.op(OP_I32_LT_S);
    this.enterIf(VOID);
    this.pushM();
    this.callImp("verin_trap_fuel", [I32], []);
    this.op(OP_UNREACHABLE);
    this.endBlock();
    this.endBlock();
  }

  // Fast inline box/unbox helpers
  boxF64OnStack(): void {
    // Canonicalize NaN via verin_box_f64? Check f64 == f64 (1 cycle); only NaN falls back to verin_box_f64!
    const tmp = this.allocLocal(F64);
    this.ltee(tmp);
    this.lget(tmp);
    this.op(OP_F64_EQ);
    this.enterIf(I64);
    this.lget(tmp);
    this.op(OP_I64_REINTERPRET_F64);
    this.emitElse();
    this.lget(tmp);
    this.callImp("verin_box_f64", [F64], [I64]);
    this.endBlock();
  }

  unboxF64OnStack(): void {
    const tmp = this.allocLocal(I64);
    this.ltee(tmp);
    this.i64(VERIN_NULL);
    this.op(OP_I64_LT_U);
    this.enterIf(F64);
    this.lget(tmp);
    this.op(OP_F64_REINTERPRET_I64);
    this.emitElse();
    this.lget(tmp);
    this.callImp("verin_unbox_f64", [I64], [F64]);
    this.endBlock();
  }

  unboxI32OnStack(): void {
    const tmp = this.allocLocal(I64);
    this.ltee(tmp);
    this.i64(VERIN_NULL);
    this.op(OP_I64_LT_U);
    this.enterIf(I32);
    this.lget(tmp);
    this.op(OP_F64_REINTERPRET_I64);
    this.f64ToI32();
    this.emitElse();
    this.lget(tmp);
    this.callImp("verin_unbox_i32", [I64], [I32]);
    this.endBlock();
  }

  /** Non-trapping f64 -> i32 truncation covering full signed + unsigned 32-bit range (matches JS ToInt32 / C (uint32_t)(int64_t)d). */
  f64ToI32(): void {
    this.op(0xfc, 0x06, OP_I32_WRAP_I64); // i64.trunc_sat_f64_s ; i32.wrap_i64
  }

  /** Fast inline `.len` load (VerinStr, VerinList, VerinRec/VerinMap, VerinTypedBuf ALL store `uint32_t len` at offset +4!). */
  emitValLenI32OnStack(): void {
    const v = this.allocLocal(I64);
    const tag = this.allocLocal(I64);
    this.ltee(v);
    this.i64(VERIN_TAG_MASK);
    this.op(OP_I64_AND);
    this.ltee(tag);
    this.i64(VERIN_TAG_STR);
    this.op(OP_I64_LT_U);
    this.enterIf(I32);
    this.i32(0);
    this.emitElse();
    this.lget(tag);
    this.i64(VERIN_TAG_STRUCT);
    this.op(OP_I64_NE);
    this.lget(tag);
    this.i64(VERIN_TAG_CURSOR);
    this.op(OP_I64_NE);
    this.op(OP_I32_AND);
    this.enterIf(I32);
    this.lget(v);
    this.op(OP_I32_WRAP_I64);
    this.i32Load(4);
    this.emitElse();
    this.lget(v);
    this.callImp("verin_val_len", [I64], [I32]);
    this.endBlock();
    this.endBlock();
  }

  /** Round 2 WASM Bet (`wasm_hoist_str_params`): Hoist `(dp, len, isStr)` once from a NaN-boxed i64 value slot. */
  private emitHoistStrFromSlot(valSlot: number): HoistedStrInfo {
    const dpSlot = this.allocLocal(I32);
    const lenSlot = this.allocLocal(I32);
    const isStrSlot = this.allocLocal(I32);
    const sp = this.allocLocal(I32);
    this.lget(valSlot);
    this.i64(VERIN_TAG_MASK);
    this.op(OP_I64_AND);
    this.i64(VERIN_TAG_STR);
    this.op(OP_I64_EQ);
    this.ltee(isStrSlot);
    this.enterIf(VOID);
    this.lget(valSlot);
    this.op(OP_I32_WRAP_I64);
    this.ltee(sp);
    this.i32Load(4);
    this.lset(lenSlot);
    this.lget(sp);
    this.i32Load(16);
    this.lset(dpSlot);
    this.endBlock();
    return { valSlot, dpSlot, lenSlot, isStrSlot };
  }

  /** Fast `.len` pushing `i32` onto stack, using hoisted `: str` len when available. */
  emitStrValLenI32(objExpr: Expr): void {
    if (objExpr.kind === "string" && objExpr.parts.length === 1 && objExpr.parts[0].kind === "text") {
      this.i32(Buffer.byteLength(objExpr.parts[0].value, "utf8"));
      return;
    }
    if (
      objExpr.kind === "call" &&
      objExpr.callee.kind === "prop" &&
      objExpr.callee.prop === "split" &&
      objExpr.args.length === 1
    ) {
      const bLit = WasmFnEmitter.getSingleAsciiByteLit(objExpr.args[0]);
      if (bLit !== null) {
        this.pushM(); this.emitValExpr(objExpr.callee.object); this.i32(bLit);
        this.callImp("verin_str_split_byte_len", [I32, I64, I32], [I32]);
        return;
      }
    }
    const soaStExpr = this.resolveSoaExprType(objExpr);
    if (soaStExpr) {
      const st = this.structs.get(soaStExpr);
      if (st && st.fields.length > 0) {
        this.emitValExpr(objExpr);
        this.op(OP_I32_WRAP_I64);
        this.i64Load(16);
        this.op(OP_I32_WRAP_I64);
        this.i32Load(4);
        return;
      }
    }
    if (objExpr.kind === "ident") {
      const sb = this.localStrBuilders.get(objExpr.name);
      if (sb) { this.lget(sb.lenSlot); return; }
      const ht = this.hoistedTbufs.get(objExpr.name);
      if (ht) {
        this.lget(ht.lenSlot);
        return;
      }
      const h = this.hoistedStrParams.get(objExpr.name);
      if (h) {
        if (h.constLen !== undefined) { this.i32(h.constLen); return; }
        this.lget(h.isStrSlot);
        this.enterIf(I32);
        this.lget(h.lenSlot);
        this.emitElse();
        this.lget(h.valSlot);
        this.callImp("verin_val_len", [I64], [I32]);
        this.endBlock();
        return;
      }
    }
    this.emitValExpr(objExpr);
    this.emitValLenI32OnStack();
  }

  /** Fast `.charCode(pos)` pushing `i32` onto stack, using hoisted `(dp, len)` when available. */
  emitStrByteI32(objExpr: Expr, posExpr?: Expr): void {
    let h: HoistedStrInfo | undefined;
    if (objExpr.kind === "ident") {
      h = this.hoistedStrParams.get(objExpr.name);
    } else if (
      isWasmBetEnabled("wasm_hoist_str_params", true) &&
      objExpr.kind === "string" &&
      objExpr.parts.length === 1 &&
      objExpr.parts[0].kind === "text"
    ) {
      const ss = this.pool.internSsStr(objExpr.parts[0].value);
      h = { valSlot: -1, dpSlot: -1, lenSlot: -1, isStrSlot: -1, constDp: ss.ptr, constLen: ss.len };
    }
    if (h) {
      const idx = this.allocLocal(I32);
      if (posExpr) this.emitI32Expr(posExpr); else this.i32(0);
      this.ltee(idx);
      if (h.constDp !== undefined && h.constLen !== undefined) {
        this.i32(h.constLen);
        this.op(OP_I32_LT_U);
        this.enterIf(I32);
        this.i32(h.constDp);
        this.lget(idx);
        this.op(OP_I32_ADD);
        this.u8Load(0);
        this.emitElse();
        this.i32(-1);
        this.endBlock();
        return;
      }
      // Since lenSlot == 0 whenever isStrSlot == 0, `idx <u lenSlot` implies `isStrSlot == 1`!
      this.lget(h.lenSlot);
      this.op(OP_I32_LT_U);
      this.enterIf(I32);
      this.lget(h.dpSlot);
      this.lget(idx);
      this.op(OP_I32_ADD);
      this.u8Load(0);
      this.emitElse();
      this.lget(h.isStrSlot);
      this.enterIf(I32);
      this.i32(-1);
      this.emitElse();
      this.pushM(); this.lget(h.valSlot); this.lget(idx);
      this.callImp("verin_str_char_code", [I32, I64, I32], [I32]);
      this.endBlock();
      this.endBlock();
      return;
    }
    const sv = this.allocLocal(I64);
    const sp = this.allocLocal(I32);
    const idx = this.allocLocal(I32);
    this.emitValExpr(objExpr); this.lset(sv);
    if (posExpr) this.emitI32Expr(posExpr); else this.i32(0);
    this.lset(idx);
    this.lget(sv); this.i64(VERIN_TAG_MASK); this.op(OP_I64_AND); this.i64(VERIN_TAG_STR); this.op(OP_I64_EQ);
    this.enterIf(I32);
    this.lget(sv); this.op(OP_I32_WRAP_I64); this.lset(sp);
    this.lget(idx); this.lget(sp); this.i32Load(4); this.op(OP_I32_LT_U);
    this.enterIf(I32);
    this.lget(sp); this.i32Load(16); this.lget(idx); this.op(OP_I32_ADD); this.u8Load(0);
    this.emitElse();
    this.i32(-1);
    this.endBlock();
    this.emitElse();
    this.pushM(); this.lget(sv); this.lget(idx);
    this.callImp("verin_str_char_code", [I32, I64, I32], [I32]);
    this.endBlock();
  }

  private static exprStructEq(a: Expr, b: Expr): boolean {
    if (a.kind !== b.kind) return false;
    switch (a.kind) {
      case "ident": return a.name === (b as typeof a).name;
      case "int":
      case "float": return a.value === (b as typeof a).value;
      case "bool": return a.value === (b as typeof a).value;
      case "null": return true;
      case "prop": return a.prop === (b as typeof a).prop && WasmFnEmitter.exprStructEq(a.object, (b as typeof a).object);
      case "binary": return a.op === (b as typeof a).op && WasmFnEmitter.exprStructEq(a.left, (b as typeof a).left) && WasmFnEmitter.exprStructEq(a.right, (b as typeof a).right);
      case "unary": return a.op === (b as typeof a).op && WasmFnEmitter.exprStructEq(a.expr, (b as typeof a).expr);
      default: return false;
    }
  }

  private static matchSingleByteSlice(e: Expr): { obj: Expr; start: Expr } | null {
    if (
      e.kind === "call" &&
      e.callee.kind === "prop" &&
      e.callee.prop === "slice" &&
      e.args.length === 2 &&
      e.args[1].kind === "binary" &&
      e.args[1].op === "+" &&
      e.args[1].right.kind === "int" &&
      e.args[1].right.value === 1 &&
      WasmFnEmitter.exprStructEq(e.args[1].left, e.args[0])
    ) {
      return { obj: e.callee.object, start: e.args[0] };
    }
    return null;
  }

  private static getSingleAsciiByteLit(e: Expr): number | null {
    if (e.kind === "string" && e.parts.length === 1 && e.parts[0].kind === "text") {
      const s = e.parts[0].value;
      if (s.length === 1 && s.charCodeAt(0) < 128) return s.charCodeAt(0);
    }
    return null;
  }

  private static readonly INT_TBUF_ELEMS = new Set(["u8", "i32", "u32"]);
  private static readonly METHOD_BITWISE_BIN = new Set(["and", "or", "xor", "band", "bor", "bxor", "shl", "shr", "rotl", "rotr"]);
  private static readonly METHOD_BITWISE_UN = new Set(["not", "bnot", "popcnt", "clz", "ctz", "bswap"]);
  private static readonly METHOD_SUB_NS = new Set([
    "trim", "strip", "parse", "find", "is", "eq", "push", "write", "read", "as", "take", "skip", "peek", "next",
    "hex", "base64", "url", "utf8", "uri", "heap", "bit", "wrap", "clamp",
    "while", "until", "u64", "first", "has", "starts", "ends", "and", "shr",
  ]);

  private isMethodBitwiseI32Call(e: Expr): boolean {
    if (e.kind !== "call" || e.callee.kind !== "prop" || e.namedArgs.length > 0) return false;
    if (e.callee.object.kind === "ident" && CAP_NAMESPACES.has(e.callee.object.name) && !this.locals.has(e.callee.object.name)) return false;
    const p = e.callee.prop;
    if (p === "xor" && !this.isNumeric(e.callee.object) && !(e.args.length === 1 && this.isNumeric(e.args[0]!))) return false;
    if (e.args.length === 1 && e.callee.object.kind === "prop" && ((e.callee.object.prop === "and" && p === "not") || (e.callee.object.prop === "shr" && p === "u"))) return true;
    if (e.args.length === 1 && WasmFnEmitter.METHOD_BITWISE_BIN.has(p)) return true;
    if (e.args.length === 0 && WasmFnEmitter.METHOD_BITWISE_UN.has(p)) return true;
    return false;
  }

  private getIntTbufElem(e: Expr, shadowLocals?: Set<string>): "u8" | "i32" | "u32" | null {
    if (e.kind !== "index" || e.index.kind === "range") return null;
    if (e.object.kind === "bytes_lit") return "u8";
    if (e.object.kind === "prop") {
      const sc = this.resolveSoaCol(e.object);
      if (sc && WasmFnEmitter.INT_TBUF_ELEMS.has(sc.elemType)) return sc.elemType as "u8" | "i32" | "u32";
      const sf = this.resolveStructNumArrayField(e.object);
      if (sf && WasmFnEmitter.INT_TBUF_ELEMS.has(sf)) return sf as "u8" | "i32" | "u32";
      return null;
    }
    if (e.object.kind !== "ident") return null;
    const name = e.object.name;
    const locElem = this.localNumArrays.get(name);
    if (locElem) return WasmFnEmitter.INT_TBUF_ELEMS.has(locElem) ? (locElem as "u8" | "i32" | "u32") : null;
    const isShadowed = shadowLocals ? shadowLocals.has(name) : this.locals.has(name);
    if (!isShadowed) {
      const durElem = this.ir.durableNumArrays.get(name);
      if (durElem && WasmFnEmitter.INT_TBUF_ELEMS.has(durElem)) return durElem as "u8" | "i32" | "u32";
    }
    return null;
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

  /** Inline `%VerinCursor` (wasm32 layout: base@0, pos@4, len@8, flags@12) -> zero WASM->rt call overhead! */
  private emitInlineCursorPosI32(objExpr: Expr): void {
    const cv = this.allocLocal(I64);
    this.emitValExpr(objExpr); this.ltee(cv);
    this.i64(VERIN_TAG_MASK); this.op(OP_I64_AND); this.i64(VERIN_TAG_CURSOR); this.op(OP_I64_EQ);
    this.enterIf(I32);
    this.lget(cv); this.op(OP_I32_WRAP_I64); this.i32Load(4);
    this.emitElse();
    this.i32(0);
    this.endBlock();
  }

  private emitInlineCursorEofI32(objExpr: Expr): void {
    const cv = this.allocLocal(I64);
    const cp = this.allocLocal(I32);
    this.emitValExpr(objExpr); this.ltee(cv);
    this.i64(VERIN_TAG_MASK); this.op(OP_I64_AND); this.i64(VERIN_TAG_CURSOR); this.op(OP_I64_EQ);
    this.enterIf(I32);
    this.lget(cv); this.op(OP_I32_WRAP_I64); this.ltee(cp);
    this.i32Load(4); this.lget(cp); this.i32Load(8); this.op(OP_I32_GE_U);
    this.emitElse();
    this.i32(1);
    this.endBlock();
  }

  private emitInlineCursorRemI32(objExpr: Expr): void {
    const cv = this.allocLocal(I64);
    const cp = this.allocLocal(I32);
    const pos = this.allocLocal(I32);
    const len = this.allocLocal(I32);
    this.emitValExpr(objExpr); this.ltee(cv);
    this.i64(VERIN_TAG_MASK); this.op(OP_I64_AND); this.i64(VERIN_TAG_CURSOR); this.op(OP_I64_EQ);
    this.enterIf(I32);
    this.lget(cv); this.op(OP_I32_WRAP_I64); this.ltee(cp);
    this.i32Load(4); this.ltee(pos);
    this.lget(cp); this.i32Load(8); this.ltee(len);
    this.op(OP_I32_LT_U);
    this.enterIf(I32);
    this.lget(len); this.lget(pos); this.op(OP_I32_SUB);
    this.emitElse();
    this.i32(0);
    this.endBlock();
    this.emitElse();
    this.i32(0);
    this.endBlock();
  }

  private emitInlineCursorByteI32(objExpr: Expr, advance: boolean): void {
    const cv = this.allocLocal(I64);
    const cp = this.allocLocal(I32);
    const pos = this.allocLocal(I32);
    this.emitValExpr(objExpr); this.ltee(cv);
    this.i64(VERIN_TAG_MASK); this.op(OP_I64_AND); this.i64(VERIN_TAG_CURSOR); this.op(OP_I64_EQ);
    this.enterIf(I32);
    this.lget(cv); this.op(OP_I32_WRAP_I64); this.ltee(cp);
    this.i32Load(4); this.ltee(pos);
    this.lget(cp); this.i32Load(8); this.op(OP_I32_LT_U);
    this.enterIf(I32);
    if (advance) {
      this.lget(cp); this.lget(pos); this.i32(1); this.op(OP_I32_ADD); this.i32Store(4);
    }
    this.lget(cp); this.i32Load(0); this.lget(pos); this.op(OP_I32_ADD); this.u8Load(0);
    this.emitElse();
    this.i32(-1);
    this.endBlock();
    this.emitElse();
    this.i32(-1);
    this.endBlock();
  }

  private isKnownI64Expr(e: Expr): boolean {
    if (e.kind === "int") return Number.isInteger(e.value) && Math.abs(e.value) <= 9007199254740991;
    if (e.kind === "ident") {
      const loc = this.locals.get(e.name);
      return loc?.kind === "i64" || loc?.kind === "u32";
    }
    if (e.kind === "unary" && e.op === "-") return this.isKnownI64Expr(e.expr);
    if (e.kind === "prop" && (e.prop === "len" || e.prop === "byteLen")) return true;
    if (e.kind === "prop" && this.resolveStructScalarField(e) === "int") return true;
    if (isWasmBetEnabled("wasm_i64_byte_tbuf_divmod", true)) {
      if (this.getIntTbufElem(e) !== null) return true;
      if (this.isMethodBitwiseI32Call(e)) return true;
      if (this.matchIntTruncDivConstWith(e, (l) => this.isKnownI64Expr(l)) !== null) return true;
      if (this.matchIntModConstWith(e, (l) => this.isKnownI64Expr(l)) !== null) return true;
    }
    if (isSimdScalarI64Expr(e, this.simdEnv, this.fnRetSimd)) return true;
    if (e.kind === "call" && e.callee.kind === "ident") {
      const fn = this.userFns.get(e.callee.name);
      if (fn && fn.retAbi === "i64") return true;
    }
    if (e.kind === "call" && e.callee.kind === "prop") {
      const p = e.callee.prop;
      if ((p === "charCode" || p === "byte") && e.args.length <= 1 && !(e.callee.object.kind === "prop" && ["push", "peek", "next"].includes(e.callee.object.prop))) return true;
      if (p === "byte" && e.args.length === 0 && e.callee.object.kind === "prop" && (e.callee.object.prop === "peek" || e.callee.object.prop === "next")) return true;
      if (p === "count" && e.args.length === 0) return true;
      if (e.callee.object.kind === "prop" && e.callee.object.prop === "first" && (p === "one" || p === "zero") && e.args.length === 0) return true;
      if (e.callee.object.kind === "ident" && e.callee.object.name === "math" &&
        ["bxor", "band", "bor", "bshl", "bshr", "imul", "uadd", "rotl", "rotr", "bnot"].includes(p)) return true;
      if (e.callee.object.kind === "ident" && e.callee.object.name === "f64" &&
        (p === "toBits" || p === "bitsLo" || p === "bitsHi") && e.args.length === 1) return true;
    }
    if (e.kind === "binary" && (e.op === "+" || e.op === "-" || e.op === "*")) {
      return this.isKnownI64Expr(e.left) && this.isKnownI64Expr(e.right);
    }
    if (e.kind === "ternary") {
      return this.isKnownI64Expr(e.thenExpr) && this.isKnownI64Expr(e.elseExpr);
    }
    return false;
  }

  emitI64Expr(e: Expr): void {
    if (this.simdEmitter.tryEmitScalarI64(e)) return;
    if (e.kind === "int" && Number.isInteger(e.value) && Math.abs(e.value) <= 9007199254740991) {
      this.i64(BigInt(Math.trunc(e.value)));
      return;
    }
    if (e.kind === "ident") {
      const loc = this.locals.get(e.name);
      if (loc?.kind === "i64") { this.lget(loc.slot); return; }
      if (loc?.kind === "u32") { this.lget(loc.slot); this.op(OP_I64_EXTEND_I32_U); return; }
    }
    if (e.kind === "unary" && e.op === "-" && this.isKnownI64Expr(e.expr)) {
      this.i64(0n);
      this.emitI64Expr(e.expr);
      this.op(OP_I64_SUB);
      return;
    }
    if (e.kind === "prop" && this.resolveStructScalarField(e) === "int") {
      this.emitValExpr(e);
      this.unboxF64OnStack();
      this.op(0xfc, 0x06); // i64.trunc_sat_f64_s
      return;
    }
    if (e.kind === "prop" && (e.prop === "len" || e.prop === "byteLen")) {
      this.emitStrValLenI32(e.object);
      this.op(OP_I64_EXTEND_I32_S);
      return;
    }
    if (isWasmBetEnabled("wasm_i64_byte_tbuf_divmod", true)) {
      const elemTy = this.getIntTbufElem(e);
      if (elemTy && e.kind === "index" && e.index.kind !== "range") {
        const blit =
          e.object.kind === "bytes_lit"
            ? this.pool.internSsBytesInfo(e.object.hex)
            : e.object.kind === "ident"
              ? this.localBytesLits.get(e.object.name)
              : undefined;
        if (blit) {
          if (blit.byteLen === 0) { this.i64(0n); return; }
          const idx = this.allocLocal(I32);
          this.emitI32Expr(e.index); this.ltee(idx);
          this.i32(blit.byteLen); this.op(OP_I32_LT_U);
          this.enterIf(I64);
          this.lget(idx); this.u8Load(blit.dataPtr, 0); this.op(OP_I64_EXTEND_I32_U);
          this.emitElse();
          this.i64(0n);
          this.endBlock();
          return;
        }
        const hKey = e.object.kind === "ident" ? e.object.name : this.resolveSoaCol(e.object)?.key;
        if (hKey) {
          const ht = this.hoistedLoopTbufs.get(hKey);
          const aff = ht ? this.matchHoistedIterAffine(e.index, ht.iterVar) : undefined;
          if (ht && aff && aff.stride === ht.stride && aff.off >= ht.minOff && aff.off <= ht.maxOff) {
            if (ht.elemType === "u8") {
              this.lget(ht.dpLocal); this.emitI32Expr(e.index); this.op(OP_I32_ADD); this.u8Load(0); this.op(OP_I64_EXTEND_I32_U);
            } else if (ht.elemType === "i32") {
              this.lget(ht.dpLocal); this.emitI32Expr(e.index); this.i32(2); this.op(OP_I32_SHL, OP_I32_ADD); this.i32Load(0); this.op(OP_I64_EXTEND_I32_S);
            } else {
              this.lget(ht.dpLocal); this.emitI32Expr(e.index); this.i32(2); this.op(OP_I32_SHL, OP_I32_ADD); this.i32Load(0); this.op(OP_I64_EXTEND_I32_U);
            }
            return;
          }
        }
        const tv = this.allocLocal(I64);
        const ptr = this.allocLocal(I32);
        const idx = this.allocLocal(I32);
        this.emitValExpr(e.object); this.lset(tv);
        this.emitI32Expr(e.index); this.lset(idx);
        this.lget(tv); this.i64(VERIN_TAG_MASK); this.op(OP_I64_AND); this.i64(0xfffe000000000000n); this.op(OP_I64_EQ);
        this.enterIf(I64);
        this.lget(tv); this.op(OP_I32_WRAP_I64); this.lset(ptr);
        this.lget(idx); this.lget(ptr); this.i32Load(4); this.op(OP_I32_LT_U);
        this.enterIf(I64);
        if (elemTy === "u8") {
          this.lget(ptr); this.i32Load(20); this.lget(idx); this.op(OP_I32_ADD); this.u8Load(0); this.op(OP_I64_EXTEND_I32_U);
        } else if (elemTy === "i32") {
          this.lget(ptr); this.i32Load(20); this.lget(idx); this.i32(2); this.op(OP_I32_SHL); this.op(OP_I32_ADD); this.i32Load(0); this.op(OP_I64_EXTEND_I32_S);
        } else {
          this.lget(ptr); this.i32Load(20); this.lget(idx); this.i32(2); this.op(OP_I32_SHL); this.op(OP_I32_ADD); this.i32Load(0); this.op(OP_I64_EXTEND_I32_U);
        }
        this.emitElse();
        this.i64(0n);
        this.endBlock();
        this.emitElse();
        this.lget(tv); this.lget(idx); this.callImp("verin_tbuf_get_f64", [I64, I32], [F64]);
        this.op(0xfc, 0x06); // i64.trunc_sat_f64_s
        this.endBlock();
        return;
      }
      const td = this.matchIntTruncDivConstWith(e, (l) => this.isKnownI64Expr(l));
      if (td) {
        this.emitI64Expr(td.lhs);
        this.i64(BigInt(td.k));
        this.op(OP_I64_DIV_S);
        return;
      }
      const md = this.matchIntModConstWith(e, (l) => this.isKnownI64Expr(l));
      if (md) {
        this.emitI64Expr(md.lhs);
        this.i64(BigInt(md.k));
        this.op(OP_I64_REM_S);
        return;
      }
    }
    if (e.kind === "call") {
      const norm = this.normalizeCallExpr(e);
      if (norm.callee.kind === "ident") {
        const fn = this.userFns.get(norm.callee.name);
        if (fn && fn.retAbi === "i64") {
          this.emitUserFnCall(fn, norm.args);
          return;
        }
      }
      if (norm.callee.kind === "prop") {
        const p = norm.callee.prop;
        if (norm.callee.object.kind === "ident" && norm.callee.object.name === "f64" && norm.args.length === 1) {
          if (p === "toBits") {
            this.emitF64Expr(norm.args[0]);
            this.op(OP_I64_REINTERPRET_F64);
            return;
          }
          if (p === "bitsLo") {
            this.emitF64Expr(norm.args[0]);
            this.op(OP_I64_REINTERPRET_F64, OP_I32_WRAP_I64, OP_I64_EXTEND_I32_U);
            return;
          }
          if (p === "bitsHi") {
            this.emitF64Expr(norm.args[0]);
            this.op(OP_I64_REINTERPRET_F64);
            this.i64(32n);
            this.op(OP_I64_SHR_U, OP_I32_WRAP_I64, OP_I64_EXTEND_I32_U);
            return;
          }
        }
        if ((p === "charCode" || p === "byte") && norm.args.length <= 1 && !(norm.callee.object.kind === "prop" && ["push", "peek", "next"].includes(norm.callee.object.prop))) {
          this.emitStrByteI32(norm.callee.object, norm.args[0]);
          this.op(OP_I64_EXTEND_I32_S);
          return;
        }
        const i32k = this.tryEmitI32Call(norm);
        if (i32k !== 0) {
          this.op(i32k === 2 ? OP_I64_EXTEND_I32_U : OP_I64_EXTEND_I32_S);
          return;
        }
      }
    }
    if (e.kind === "binary" && (e.op === "+" || e.op === "-" || e.op === "*") && this.isKnownI64Expr(e.left) && this.isKnownI64Expr(e.right)) {
      this.emitI64Expr(e.left);
      this.emitI64Expr(e.right);
      this.op(e.op === "+" ? OP_I64_ADD : e.op === "-" ? OP_I64_SUB : OP_I64_MUL);
      return;
    }
    if (e.kind === "ternary" && this.isKnownI64Expr(e.thenExpr) && this.isKnownI64Expr(e.elseExpr)) {
      const isPureLeaf = (x: Expr) => x.kind === "int" || x.kind === "ident";
      if (isPureLeaf(e.thenExpr) && isPureLeaf(e.elseExpr)) {
        this.emitI64Expr(e.thenExpr);
        this.emitI64Expr(e.elseExpr);
        this.emitBoolExpr(e.cond);
        this.op(OP_SELECT);
        return;
      }
      this.emitBoolExpr(e.cond);
      this.enterIf(I64);
      this.emitI64Expr(e.thenExpr);
      this.emitElse();
      this.emitI64Expr(e.elseExpr);
      this.endBlock();
      return;
    }
    this.emitF64Expr(e);
    this.op(0xfc, 0x06); // i64.trunc_sat_f64_s
  }

  emitInlineWasmRaw(expr: Extract<Expr, { kind: "inline_wasm" }>, wantF64: boolean): void {
    const { parsed, errors } = parseAndValidateWat(expr.rawWat, expr.unsafe);
    if (!parsed || errors.length > 0) {
      throw new Error(`Invalid inline wasm block: ${errors.map((e) => e.message).join("; ")}`);
    }
    const lastOp = parsed.instrs.length > 0 ? parsed.instrs[parsed.instrs.length - 1].op : "";
    const watRet: WatValType = lastOp.startsWith("f64.") || lastOp === "f64x2.extract_lane" ? "f64" : "i32";
    const resolvedCache = new Map<string, { slot: number; type: WatValType }>();
    const resolveBindingLocal = (ref: string): { slot: number; type: WatValType } | null => {
      if (resolvedCache.has(ref)) return resolvedCache.get(ref)!;
      const bare = ref.startsWith("$") ? ref.slice(1) : ref;
      if (bare.endsWith(".ptr") || bare.endsWith(".len")) {
        const isPtr = bare.endsWith(".ptr");
        const baseName = bare.slice(0, -4);
        const loc = this.locals.get(baseName);
        if (!loc || loc.kind !== "val") return null;
        const outSlot = this.allocLocal(I32);
        const pTmp = this.allocLocal(I32);
        this.lget(loc.slot);
        this.op(OP_I32_WRAP_I64);
        this.lset(pTmp);
        if (isPtr) {
          // VerinTypedBuf (0xfffe): data* at +20; VerinStr (0xfffa): ptr* at +16
          this.lget(loc.slot);
          this.i64(VERIN_TAG_MASK);
          this.op(OP_I64_AND);
          this.i64(VERIN_TAG_TBUF);
          this.op(OP_I64_EQ);
          this.enterIf(I32);
          this.lget(pTmp);
          this.i32Load(20);
          this.emitElse();
          this.lget(pTmp);
          this.i32Load(16);
          this.endBlock();
        } else {
          this.lget(pTmp);
          this.i32Load(4);
        }
        this.lset(outSlot);
        const entry = { slot: outSlot, type: "i32" as WatValType };
        resolvedCache.set(ref, entry);
        return entry;
      }
      const loc = this.locals.get(bare);
      if (loc) {
        if (loc.kind === "u32" || loc.kind === "i1") {
          const entry = { slot: loc.slot, type: "i32" as WatValType };
          resolvedCache.set(ref, entry);
          return entry;
        }
        if (loc.kind === "i64") {
          const iSlot = this.allocLocal(I32);
          this.lget(loc.slot);
          this.op(OP_I32_WRAP_I64);
          this.lset(iSlot);
          const entry = { slot: iSlot, type: "i32" as WatValType };
          resolvedCache.set(ref, entry);
          return entry;
        }
        if (loc.kind === "f64") {
          const iSlot = this.allocLocal(I32);
          this.lget(loc.slot);
          this.f64ToI32();
          this.lset(iSlot);
          const entry = { slot: iSlot, type: "i32" as WatValType };
          resolvedCache.set(ref, entry);
          return entry;
        }
        if (loc.kind === "val") {
          const iSlot = this.allocLocal(I32);
          this.lget(loc.slot);
          this.unboxI32OnStack();
          this.lset(iSlot);
          const entry = { slot: iSlot, type: "i32" as WatValType };
          resolvedCache.set(ref, entry);
          return entry;
        }
      }
      return null;
    };
    emitWatToWasm(
      parsed,
      {
        allocLocalOfType: (vtByte) => this.allocLocal(vtByte),
        emit: (...bytes) => this.op(...bytes),
        emitLoopFuelCheck: () => this.emitFuel(1, true),
        resolveBindingLocal,
        resultMode: wantF64 ? "f64" : "val",
        convertReturnValue: (rt) => {
          if (wantF64) {
            if (rt === "i32") this.op(OP_F64_CONVERT_I32_S);
          } else {
            if (rt === "i32") this.op(OP_F64_CONVERT_I32_S);
            this.boxF64OnStack();
          }
        },
      },
      watRet,
    );
    if (wantF64) {
      if (watRet === "i32") this.op(OP_F64_CONVERT_I32_S);
    } else {
      if (watRet === "i32") this.op(OP_F64_CONVERT_I32_S);
      this.boxF64OnStack();
    }
  }

  boxBoolOnStack(): void {
    this.i64(VERIN_TRUE);
    this.i64(VERIN_FALSE);
    // stack currently has [cond: i32, TRUE, FALSE] -> need [TRUE, FALSE, cond]!
    // Use local instead so stack order is clean!
  }

  emitBoxBool(condLocal: number): void {
    this.i64(VERIN_TRUE);
    this.i64(VERIN_FALSE);
    this.lget(condLocal);
    this.op(OP_SELECT);
  }

  emitStrConstVal(s: string): void {
    const { sstrAddr } = this.pool.internSsStr(s);
    this.i64(VERIN_TAG_STR | BigInt(sstrAddr));
  }

  isNumeric(expr: Expr): boolean {
    if (isSimdScalarResultExpr(expr, this.simdEnv, this.fnRetSimd) === "num") return true;
    if (inferSimdExprType(expr, this.simdEnv, this.fnRetSimd)) return false;
    const numNames = new Set<string>([...(this.inStdFn ? [] : this.ir.numericRootVars), ...this.numericLocalNames, ...this.unsignedVars]);
    const arrNames = new Set<string>([...(this.inStdFn ? [] : this.ir.durableNumArrays.keys()), ...this.localNumArrays.keys()]);
    return isExprNumericWith(
      expr,
      numNames,
      this.ir.numericFnNames,
      this.ir.enumNames,
      arrNames,
      this.f64PipeSubjects.length > 0,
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

  bindLocals(
    params: Array<{ name: string; slot: number; slots?: number[]; abi: ValAbi; typeName?: string }>,
    stmts: Stmt[],
  ): void {
    this.locals.clear();
    this.simdEnv.clear();
    this.simdLocals.clear();
    this.simdScalarLocals.clear();
    this.hoistedStrParams.clear();
    this.hoistedFuelLoops.clear();
    this.localStrBuilders.clear();
    this.localNumArrays.clear();
    this.localBytesLits.clear();
    this.localStructType.clear();
    this.paramNames = new Set(params.map((p) => p.name));
    this.localSoaType.clear();
    for (const v of this.ir.checked.program.vars) {
      if (v.init.kind === "typed_array" && v.init.soa && this.structs.has(v.init.elemType)) {
        this.localSoaType.set(v.name, v.init.elemType);
      } else if (v.typeName?.startsWith("soa ")) {
        const stName = v.typeName.slice(4).replace(/\[\]\??$/, "").trim();
        if (this.structs.has(stName)) this.localSoaType.set(v.name, stName);
      } else if (v.init.kind === "struct_lit" && this.structs.has(v.init.structName)) {
        this.localStructType.set(v.name, v.init.structName);
      } else if (v.typeName) {
        const base = v.typeName.replace(/\?$/, "").trim();
        if (this.structs.has(base)) this.localStructType.set(v.name, base);
      }
    }
    this.localCursors.clear();
    this.numericLocalNames.clear();
    this.hoistedLoopTbufs.clear();
    this.unsignedVars = collectUnsignedVarNames(this.ir.checked, params, stmts);

    for (const p of params) {
      if (p.abi.startsWith("simd:")) {
        const simdType = p.abi.slice(5);
        this.simdEnv.set(p.name, simdType);
        const k = getSimdChunkCount(simdType);
        const slots = p.slots ?? Array.from({ length: k }, (_, i) => p.slot + i);
        this.simdLocals.set(p.name, { slots, simdType });
      }
    }
    const inferredSimd = collectSimdLocals(params, stmts, this.fnRetSimd);
    for (const [name, simdType] of inferredSimd) this.simdEnv.set(name, simdType);
    const durableSet = this.inStdFn ? undefined : new Set(this.ir.fields.map((f) => f.name));
    this.ownedU8MoveLocals = this.inUserFn
      ? collectNonEscapingOwnedU8Locals(
          params.map((p) => p.name),
          stmts,
          durableSet,
        )
      : new Set();
    this.readOnlyBytesViewLocals = collectReadOnlyBytesViewLocals(
      params.map((p) => p.name),
      stmts,
      durableSet,
    );
    this.fullOverwriteU8Locals = collectFullOverwriteU8Locals(
      params.map((p) => p.name),
      stmts,
      durableSet,
      this.simdEnv,
    );
    const lane0ScalarU64 = collectLane0ScalarU64Locals(params, stmts, this.simdEnv, this.fnRetSimd);
    for (const [name, simdType] of inferredSimd) {
      if (!this.simdLocals.has(name) && !this.simdScalarLocals.has(name)) {
        if (lane0ScalarU64.has(name)) {
          this.simdScalarLocals.set(name, { slot: this.allocLocal(I64), simdType });
        } else {
          const k = getSimdChunkCount(simdType);
          const slots: number[] = [];
          for (let c = 0; c < k; c++) slots.push(this.allocLocal(V128));
          this.simdLocals.set(name, { slots, simdType });
        }
      }
    }

    const assignedNames = new Set<string>();
    const assignCounts = new Map<string, number>();
    const mutRefPassed = new Set<string>();
    const soaNames = new Set<string>();
    const scanMetaE = (e: Expr) => {
      if (e.kind === "call") {
        if (e.callee.kind === "ident") {
          const fn = this.userFns.get(e.callee.name);
          if (fn) {
            for (let ai = 0; ai < e.args.length; ai++) {
              if (fn.paramAbis[ai] === "mutptr" && e.args[ai].kind === "ident") {
                mutRefPassed.add((e.args[ai] as Extract<Expr, { kind: "ident" }>).name);
              }
            }
          }
        }
        scanMetaE(e.callee);
        for (const a of e.args) scanMetaE(a);
        for (const na of e.namedArgs) scanMetaE(na.value);
      } else if (e.kind === "binary") { scanMetaE(e.left); scanMetaE(e.right); }
      else if (e.kind === "unary" || e.kind === "spread" || e.kind === "try" || e.kind === "try_propagate") { scanMetaE(e.expr); }
      else if (e.kind === "ternary") { scanMetaE(e.cond); scanMetaE(e.thenExpr); scanMetaE(e.elseExpr); }
      else if (e.kind === "prop") { scanMetaE(e.object); }
      else if (e.kind === "index") { scanMetaE(e.object); if (e.index.kind !== "range") scanMetaE(e.index); }
      else if (e.kind === "list") { for (const it of e.items) scanMetaE(it); }
      else if (e.kind === "record") { for (const en of e.entries) scanMetaE(en.value); }
    };
    const scanMetaS = (ss: Stmt[]) => {
      for (const s of ss) {
        if (s.kind === "assign") {
          assignedNames.add(s.name);
          assignCounts.set(s.name, (assignCounts.get(s.name) ?? 0) + 1);
          if (s.value.kind === "typed_array" && s.value.soa) soaNames.add(s.name);
          scanMetaE(s.value);
        } else if (s.kind === "expr") {
          scanMetaE(s.expr);
        } else if (s.kind === "return" && s.value) {
          scanMetaE(s.value);
        } else if (s.kind === "if") {
          scanMetaE(s.cond); scanMetaS(s.thenBranch); scanMetaS(s.elseBranch);
        } else if (s.kind === "for") {
          assignedNames.add(s.iterVar);
          assignCounts.set(s.iterVar, (assignCounts.get(s.iterVar) ?? 0) + 1);
          scanMetaE(s.iterable); scanMetaS(s.body);
        } else if (s.kind === "while") {
          scanMetaE(s.cond); scanMetaS(s.body);
        } else if (s.kind === "match_stmt") {
          scanMetaE(s.subject);
          for (const arm of s.arms) { if (arm.guard) scanMetaE(arm.guard); scanMetaS(arm.body); }
        } else if (s.kind === "repeat") {
          if (s.body) scanMetaS(s.body);
          if (s.fallbackBlock) scanMetaS(s.fallbackBlock);
        } else if (s.kind === "defer") {
          scanMetaS(s.body);
        }
      }
    };
    scanMetaS(stmts);

    // Cycle 62: Scan SIMD buffer usage & prove non-resizing so bytes/T[] params & single-assign locals hoist dp+len once!
    const simdBufUsed = new Set<string>();
    const tbufMaybeResized = new Set<string>();
    const TBUF_RESIZE_METHODS = new Set(["push", "pop", "extend", "consume", "clear", "resize", "align", "append", "shift", "splice"]);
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
          case "unary": case "spread": case "try": case "try_propagate": checkE(e.expr); break;
          case "ternary": case "if_expr": checkE(e.cond); checkE(e.thenExpr); checkE(e.elseExpr); break;
          case "list": for (const el of e.items) checkE(el); break;
          case "record": case "struct_lit": for (const f of e.entries) checkE(f.value); break;
          case "struct_with": checkE(e.base); for (const f of e.entries) checkE(f.value); break;
          default: break;
        }
      };
      const checkS = (ss: Stmt[]) => {
        for (const s of ss) {
          if (res) return;
          if (s.kind === "assign") checkE(s.value);
          else if (s.kind === "index_assign") { checkE(s.target); checkE(s.index); checkE(s.value); }
          else if (s.kind === "expr") checkE(s.expr);
          else if (s.kind === "return" && s.value) checkE(s.value);
          else if (s.kind === "if") { checkE(s.cond); checkS(s.thenBranch); checkS(s.elseBranch); }
          else if (s.kind === "for") { checkE(s.iterable); checkS(s.body); }
          else if (s.kind === "while") { checkE(s.cond); checkS(s.body); }
          else if (s.kind === "repeat") { if (s.until) checkE(s.until); if (s.body) checkS(s.body); if (s.fallbackBlock) checkS(s.fallbackBlock); }
          else if (s.kind === "match_stmt") { checkE(s.subject); for (const arm of s.arms) checkS(arm.body); }
          else if (s.kind === "defer") checkS(s.body);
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
            if ((p === "load" || p === "store") && e.args.length >= 2 && e.args[0]!.kind === "ident") {
              simdBufUsed.add(e.args[0]!.name);
            } else if (
              (p === "pad" || p === "part") &&
              e.callee.object.kind === "prop" &&
              (e.callee.object.prop === "load" || e.callee.object.prop === "store") &&
              e.args.length >= 2 &&
              e.args[0]!.kind === "ident"
            ) {
              simdBufUsed.add(e.args[0]!.name);
            }
            let root: Expr = e.callee;
            let sawResize = false;
            while (root.kind === "prop") {
              if (TBUF_RESIZE_METHODS.has(root.prop)) sawResize = true;
              root = root.object;
            }
            if (sawResize && root.kind === "ident") tbufMaybeResized.add(root.name);
            scanSimdBufE(e.callee);
          } else if (e.callee.kind === "ident") {
            if (fnMayResizeAnyBuf(e.callee.name)) {
              for (const a of e.args) { if (a.kind === "ident") tbufMaybeResized.add(a.name); }
            }
          } else {
            scanSimdBufE(e.callee);
          }
          for (const a of e.args) scanSimdBufE(a);
          for (const na of e.namedArgs) scanSimdBufE(na.value);
          break;
        }
        case "prop": scanSimdBufE(e.object); break;
        case "index": scanSimdBufE(e.object); if (e.index.kind !== "range") scanSimdBufE(e.index); else { if (e.index.start) scanSimdBufE(e.index.start); if (e.index.end) scanSimdBufE(e.index.end); } break;
        case "binary": scanSimdBufE(e.left); scanSimdBufE(e.right); break;
        case "unary": case "spread": case "try": case "try_propagate": scanSimdBufE(e.expr); break;
        case "ternary": case "if_expr": scanSimdBufE(e.cond); scanSimdBufE(e.thenExpr); scanSimdBufE(e.elseExpr); break;
        case "list": for (const el of e.items) scanSimdBufE(el); break;
        case "record": case "struct_lit": for (const f of e.entries) scanSimdBufE(f.value); break;
        case "struct_with": scanSimdBufE(e.base); for (const f of e.entries) scanSimdBufE(f.value); break;
        default: break;
      }
    };
    const scanSimdBufS = (ss: Stmt[]) => {
      for (const s of ss) {
        if (s.kind === "assign") scanSimdBufE(s.value);
        else if (s.kind === "index_assign") { scanSimdBufE(s.target); scanSimdBufE(s.index); scanSimdBufE(s.value); }
        else if (s.kind === "expr") scanSimdBufE(s.expr);
        else if (s.kind === "return" && s.value) scanSimdBufE(s.value);
        else if (s.kind === "if") { scanSimdBufE(s.cond); scanSimdBufS(s.thenBranch); scanSimdBufS(s.elseBranch); }
        else if (s.kind === "for") { scanSimdBufE(s.iterable); scanSimdBufS(s.body); }
        else if (s.kind === "while") { scanSimdBufE(s.cond); scanSimdBufS(s.body); }
        else if (s.kind === "repeat") { if (s.until) scanSimdBufE(s.until); if (s.body) scanSimdBufS(s.body); if (s.fallbackBlock) scanSimdBufS(s.fallbackBlock); }
        else if (s.kind === "match_stmt") { scanSimdBufE(s.subject); for (const arm of s.arms) scanSimdBufS(arm.body); }
        else if (s.kind === "defer") scanSimdBufS(s.body);
      }
    };
    scanSimdBufS(stmts);
    this.hoistedTbufs.clear();
    this.hoistedLocalTbufInit.clear();
    this.currentParamNames.clear();

    const extraNums = new Set<string>();
    const paramNames: string[] = [];
    const paramNameSet = new Set<string>();
    const i64ParamNames = new Set<string>();
    for (const p of params) {
      paramNames.push(p.name);
      paramNameSet.add(p.name);
      this.currentParamNames.add(p.name);
      if (p.abi.startsWith("simd:")) continue;
      if (p.abi === "f64") {
        this.locals.set(p.name, { slot: p.slot, kind: "f64" });
        this.numericLocalNames.add(p.name);
        extraNums.add(p.name);
      } else if (p.abi === "i64") {
        this.locals.set(p.name, { slot: p.slot, kind: "i64" });
        this.numericLocalNames.add(p.name);
        extraNums.add(p.name);
        i64ParamNames.add(p.name);
      } else if (p.abi === "mutptr") {
        this.locals.set(p.name, { slot: p.slot, kind: "mutptr" });
      } else if (p.abi === "bool") {
        if (isWasmBetEnabled("wasm_auto_i1_locals", true) && !mutRefPassed.has(p.name)) {
          this.locals.set(p.name, { slot: p.slot, kind: "i1" });
        } else {
          // Convert i32 bool param into i64 VerinVal local for uniform reads
          const loc = this.allocLocal(I64);
          this.emitBoxBool(p.slot);
          this.lset(loc);
          this.locals.set(p.name, { slot: loc, kind: "val" });
        }
      } else {
        this.locals.set(p.name, { slot: p.slot, kind: "val" });
        if (
          isWasmBetEnabled("wasm_hoist_str_params", true) &&
          (p.typeName ?? "").trim() === "str" &&
          !assignedNames.has(p.name) &&
          !mutRefPassed.has(p.name)
        ) {
          this.hoistedStrParams.set(p.name, this.emitHoistStrFromSlot(p.slot));
        } else {
          const ptn = (p.typeName ?? "").trim();
          const isBufParam =
            ptn === "bytes" ||
            (ptn.endsWith("[]") && !ptn.startsWith("soa ") && SCALAR_NUM_TYPES.has(ptn.slice(0, -2).trim()));
          if (
            isBufParam &&
            !assignedNames.has(p.name) &&
            !mutRefPassed.has(p.name) &&
            !tbufMaybeResized.has(p.name) &&
            simdBufUsed.has(p.name)
          ) {
            const dpSlot = this.allocLocal(I32);
            const lenSlot = this.allocLocal(I32);
            const ptr = this.allocLocal(I32);
            this.lget(p.slot);
            this.op(OP_I32_WRAP_I64);
            this.ltee(ptr);
            this.i32Load(4);
            this.lset(lenSlot);
            if (ptn === "bytes") {
              this.lget(p.slot);
              this.i64(VERIN_TAG_MASK);
              this.op(OP_I64_AND);
              this.i64(VERIN_TAG_STR);
              this.op(OP_I64_EQ);
              this.enterIf(I32);
              this.lget(ptr);
              this.i32Load(16);
              this.emitElse();
              this.lget(ptr);
              this.i32Load(20);
              this.endBlock();
              this.lset(dpSlot);
            } else {
              this.lget(ptr);
              this.i32Load(20);
              this.lset(dpSlot);
            }
            this.hoistedTbufs.set(p.name, { dpSlot, lenSlot });
          }
        }
      }
      const tn = (p.typeName ?? "").trim();
      if (tn.startsWith("soa ")) {
        soaNames.add(p.name);
        const stName = tn.slice(4).replace(/\[\]\??$/, "").trim();
        if (this.structs.has(stName)) this.localSoaType.set(p.name, stName);
      } else if (tn) {
        const base = tn.replace(/\?$/, "").trim();
        if (this.structs.has(base)) this.localStructType.set(p.name, base);
      }
      if (tn === "bytes") this.localNumArrays.set(p.name, "u8");
      else if (tn.endsWith("[]") && !tn.startsWith("soa ")) {
        const el = tn.slice(0, -2).trim();
        if (SCALAR_NUM_TYPES.has(el)) this.localNumArrays.set(p.name, el);
      }
      if (tn === "Cursor") this.localCursors.add(p.name);
    }

    if (isWasmBetEnabled("wasm_hoist_str_params", true)) {
      for (const s of stmts) {
        if (
          s.kind === "assign" &&
          s.op === "=" &&
          !paramNameSet.has(s.name) &&
          !mutRefPassed.has(s.name) &&
          assignCounts.get(s.name) === 1 &&
          s.value.kind === "string" &&
          s.value.parts.length === 1 &&
          s.value.parts[0].kind === "text"
        ) {
          const ss = this.pool.internSsStr(s.value.parts[0].value);
          this.hoistedStrParams.set(s.name, {
            valSlot: -1,
            dpSlot: -1,
            lenSlot: -1,
            isStrSlot: -1,
            constDp: ss.ptr,
            constLen: ss.len,
          });
        }
      }
    }

    // Detect typed arrays & cursors assigned in stmts
    const scanTyped = (ss: Stmt[]) => {
      for (const s of ss) {
        if (s.kind === "assign") {
          if (s.value.kind === "typed_array" && s.value.soa && this.structs.has(s.value.elemType)) {
            this.localSoaType.set(s.name, s.value.elemType);
          } else if (s.value.kind === "typed_array" && !s.value.soa && SCALAR_NUM_TYPES.has(s.value.elemType)) {
            this.localNumArrays.set(s.name, s.value.elemType);
          } else if (s.value.kind === "bytes_lit") {
            this.localNumArrays.set(s.name, "u8");
          } else if (
            s.value.kind === "call" &&
            ((s.value.callee.kind === "ident" && s.value.callee.name === "bytes") ||
              (s.value.callee.kind === "prop" && s.value.callee.prop === "bytes" && s.value.args.length === 0))
          ) {
            this.localNumArrays.set(s.name, "u8");
          } else if (s.value.kind === "call" && s.value.callee.kind === "ident" && s.value.callee.name === "Cursor") {
            this.localCursors.add(s.name);
          } else {
            const soaIn = this.resolveSoaExprType(s.value);
            if (soaIn) {
              this.localSoaType.set(s.name, soaIn);
            } else {
              const ann = s.typeName?.replace(/\?$/, "").trim();
              const stName = (ann && this.structs.has(ann)) ? ann : this.inferStructType(s.value);
              if (stName) this.localStructType.set(s.name, stName);
            }
          }
        } else if (s.kind === "if") {
          scanTyped(s.thenBranch);
          scanTyped(s.elseBranch);
        } else if (s.kind === "for" || s.kind === "while") {
          scanTyped(s.body);
        }
      }
    };
    scanTyped(stmts);
    // Cycle 62: Allocate hoisted (dpSlot, lenSlot) for single-assign non-resizing local typed buffers used in SIMD ops!
    const scanHoistLocals = (ss: Stmt[]) => {
      for (const s of ss) {
        if (
          s.kind === "assign" &&
          s.op === "=" &&
          !paramNameSet.has(s.name) &&
          !this.isDurableField(s.name) &&
          !mutRefPassed.has(s.name) &&
          assignCounts.get(s.name) === 1 &&
          !tbufMaybeResized.has(s.name) &&
          simdBufUsed.has(s.name) &&
          !this.hoistedTbufs.has(s.name)
        ) {
          const isGuaranteedTbuf =
            (s.value.kind === "typed_array" && !s.value.soa && SCALAR_NUM_TYPES.has(s.value.elemType)) ||
            (s.value.kind === "call" &&
              s.value.callee.kind === "ident" &&
              s.value.callee.name === "bytes" &&
              s.value.args.length === 1 &&
              s.value.namedArgs.length === 0);
          if (isGuaranteedTbuf) {
            this.hoistedTbufs.set(s.name, { dpSlot: this.allocLocal(I32), lenSlot: this.allocLocal(I32) });
            this.hoistedLocalTbufInit.add(s.name);
          }
        } else if (s.kind === "if") {
          scanHoistLocals(s.thenBranch);
          scanHoistLocals(s.elseBranch);
        } else if (s.kind === "for" || s.kind === "while") {
          scanHoistLocals(s.body);
        } else if (s.kind === "repeat") {
          if (s.body) scanHoistLocals(s.body);
          if (s.fallbackBlock) scanHoistLocals(s.fallbackBlock);
        } else if (s.kind === "match_stmt") {
          for (const arm of s.arms) scanHoistLocals(arm.body);
        }
      }
    };
    scanHoistLocals(stmts);
    const bytesLitMutated = new Set<string>();
    const scanBlitMut = (ss: Stmt[]) => {
      for (const s of ss) {
        if (s.kind === "index_assign" && s.target.kind === "ident") bytesLitMutated.add(s.target.name);
        else if (s.kind === "if") { scanBlitMut(s.thenBranch); scanBlitMut(s.elseBranch); }
        else if (s.kind === "for" || s.kind === "while") scanBlitMut(s.body);
        else if (s.kind === "repeat" && s.body) scanBlitMut(s.body);
      }
    };
    scanBlitMut(stmts);
    for (const s of stmts) {
      if (
        s.kind === "assign" &&
        s.value.kind === "bytes_lit" &&
        !paramNameSet.has(s.name) &&
        !bytesLitMutated.has(s.name) &&
        !mutRefPassed.has(s.name) &&
        assignCounts.get(s.name) === 1
      ) {
        const bi = this.pool.internSsBytesInfo(s.value.hex);
        this.localBytesLits.set(s.name, { dataPtr: bi.dataPtr, byteLen: bi.byteLen });
      }
    }

    const numArrNames = new Set<string>(this.localNumArrays.keys());
    if (isWasmBetEnabled("wasm_i64_byte_tbuf_divmod", true) && !this.inUserFn) {
      for (const k of this.ir.durableNumArrays.keys()) numArrNames.add(k);
    }
    const inferred = inferBlockLocalTypes(
      this.ir,
      paramNames,
      stmts,
      this.inUserFn,
      extraNums,
      numArrNames,
      this.simdEnv,
      this.fnRetSimd,
      this.inStdFn,
      (e) => {
        if (this.resolveStructNumArrayField(e)) return "num_array";
        const sf = this.resolveStructScalarField(e);
        if (sf === "int" || sf === "float") return "num";
        return null;
      },
    );

    // Also collect any pattern-bound or repeat/for vars
    const allNames = new Set<string>(inferred.keys());
    const scanExtra = (ss: Stmt[]) => {
      for (const s of ss) {
        if (s.kind === "assign" && !this.isDurableField(s.name)) allNames.add(s.name);
        else if (s.kind === "for") {
          allNames.add(s.iterVar);
          scanExtra(s.body);
        } else if (s.kind === "if") {
          scanExtra(s.thenBranch);
          scanExtra(s.elseBranch);
        } else if (s.kind === "repeat") {
          if (s.body) scanExtra(s.body);
          if (s.fallbackBlock) scanExtra(s.fallbackBlock);
        } else if (s.kind === "defer") {
          scanExtra(s.body);
        }
        if (s.kind === "expr" || s.kind === "assign" || s.kind === "return") {
          const e = s.kind === "expr" ? s.expr : s.kind === "assign" ? s.value : s.value;
          if (e) this.collectExprLocals(e, allNames);
        }
      }
    };
    scanExtra(stmts);

    const u32Names = new Set<string>();
    const i64Names = new Set<string>();
    if (isWasmBetEnabled("wasm_auto_u32_i64_locals", true)) {
      const forLoopVarNames = new Set<string>();
      const u32Assigns = new Map<string, { hasBitwise: boolean; allSafe: boolean }>();
      const isBitwiseE = (e: Expr): boolean => {
        if (e.kind === "call" && e.callee.kind === "prop") {
          const p = e.callee.prop;
          if (e.callee.object.kind === "ident" && e.callee.object.name === "math" &&
            ["bxor", "band", "bor", "bshl", "bshr", "imul", "uadd", "rotl", "rotr", "bnot"].includes(p)) return true;
          if (e.callee.object.kind === "prop" && (BIT_METHODS.has(`${e.callee.object.prop}.${p}`) || (e.callee.object.prop === "wrap" && (p === "add" || p === "sub" || p === "mul")))) return true;
          if (p === "rotl" || p === "rotr") return true;
          if (p === "shr") return isUnsignedBitwiseExpr(e.callee.object, this.unsignedVars);
          if (p === "xor") return this.isNumeric(e.callee.object) || (e.args.length === 1 && this.isNumeric(e.args[0]!));
          if (BIT_METHODS.has(p)) return true;
        }
        return false;
      };
      const isSafeU32Init = (e: Expr): boolean => {
        if (e.kind === "int") return Number.isInteger(e.value) && e.value >= 0 && e.value <= 0xffffffff;
        if (isBitwiseE(e)) return true;
        if (e.kind === "ident" && paramNameSet.has(e.name)) return true;
        if (e.kind === "index" && e.index.kind !== "range" && e.object.kind === "ident") {
          const el = this.localNumArrays.get(e.object.name);
          if (el === "u32" || el === "u16" || el === "u8") return true;
        }
        if (e.kind === "call" && e.callee.kind === "prop" && e.callee.prop === "charCode") return true;
        return false;
      };
      const scanU32 = (ss: Stmt[]) => {
        for (const s of ss) {
          if (s.kind === "assign") {
            if (s.typeName?.trim() === "u32" && !paramNameSet.has(s.name) && !mutRefPassed.has(s.name)) u32Names.add(s.name);
            if (!paramNameSet.has(s.name) && !mutRefPassed.has(s.name)) {
              const cur = u32Assigns.get(s.name) ?? { hasBitwise: false, allSafe: true };
              if (s.op !== "=") cur.allSafe = false;
              else {
                if (isBitwiseE(s.value)) cur.hasBitwise = true;
                if (!isSafeU32Init(s.value)) cur.allSafe = false;
              }
              u32Assigns.set(s.name, cur);
            }
          } else if (s.kind === "if") { scanU32(s.thenBranch); scanU32(s.elseBranch); }
          else if (s.kind === "for") { forLoopVarNames.add(s.iterVar); scanU32(s.body); }
        }
      };
      scanU32(stmts);
      for (const [name, info] of u32Assigns) {
        if (info.hasBitwise && info.allSafe && !forLoopVarNames.has(name) && inferred.get(name) === "f64") {
          u32Names.add(name);
        }
      }

      const i64Cands = new Set<string>();
      for (const name of allNames) {
        if (!this.locals.has(name) && inferred.get(name) === "f64" && !u32Names.has(name) && !mutRefPassed.has(name)) {
          i64Cands.add(name);
        }
      }
      const shadowForDur = new Set<string>([...paramNameSet, ...inferred.keys()]);
      const isIntWith = (e: Expr, known: Set<string>): boolean => {
        if (e.kind === "int") return Number.isInteger(e.value) && Math.abs(e.value) <= 9007199254740991;
        if (e.kind === "ident") return known.has(e.name) || i64ParamNames.has(e.name) || u32Names.has(e.name);
        if (e.kind === "unary" && e.op === "-") return isIntWith(e.expr, known);
        if (e.kind === "prop" && (e.prop === "len" || e.prop === "byteLen") && !(e.object.kind === "ident" && soaNames.has(e.object.name))) return true;
        if (e.kind === "prop" && this.resolveStructScalarField(e) === "int") return true;
        if (isWasmBetEnabled("wasm_i64_byte_tbuf_divmod", true)) {
          if (this.getIntTbufElem(e, shadowForDur) !== null) return true;
          if (this.isMethodBitwiseI32Call(e)) return true;
          if (this.matchIntTruncDivConstWith(e, (l) => isIntWith(l, known)) !== null) return true;
          if (this.matchIntModConstWith(e, (l) => isIntWith(l, known)) !== null) return true;
        }
        if (isSimdScalarI64Expr(e, this.simdEnv, this.fnRetSimd)) return true;
        if (e.kind === "call" && e.callee.kind === "ident" && this.userFns.get(e.callee.name)?.retAbi === "i64") return true;
        if (e.kind === "call" && e.callee.kind === "prop") {
          const p = e.callee.prop;
          if (p === "charCode" && e.args.length <= 1) return true;
          if (isWasmBetEnabled("wasm_i64_byte_tbuf_divmod", true) && p === "byte" && e.args.length <= 1 && !(e.callee.object.kind === "prop" && ["push", "peek", "next"].includes(e.callee.object.prop))) return true;
          if (isWasmBetEnabled("wasm_i64_byte_tbuf_divmod", true) && p === "byte" && e.args.length === 0 && e.callee.object.kind === "prop" && (e.callee.object.prop === "peek" || e.callee.object.prop === "next")) return true;
          if (p === "count" && e.args.length === 0) return true;
          if (e.callee.object.kind === "prop" && e.callee.object.prop === "first" && (p === "one" || p === "zero") && e.args.length === 0) return true;
          if (e.callee.object.kind === "ident" && e.callee.object.name === "math" &&
            ["floor", "ceil", "round", "bxor", "band", "bor", "bshl", "bshr", "imul", "uadd", "rotl", "rotr", "bnot"].includes(p)) return true;
          if (e.callee.object.kind === "ident" && e.callee.object.name === "f64" &&
            (p === "toBits" || p === "bitsLo" || p === "bitsHi") && e.args.length === 1) return true;
        }
        if (e.kind === "binary" && (e.op === "+" || e.op === "-" || e.op === "*")) {
          return isIntWith(e.left, known) && isIntWith(e.right, known);
        }
        if (e.kind === "ternary") return isIntWith(e.thenExpr, known) && isIntWith(e.elseExpr, known);
        return false;
      };
      const curInts = new Set<string>(i64Cands);
      let changed = true;
      for (let it = 0; it < 6 && changed; it++) {
        changed = false;
        const checkS = (ss: Stmt[]) => {
          for (const s of ss) {
            if (s.kind === "assign" && curInts.has(s.name)) {
              if ((s.op !== "=" && s.op !== "+=" && s.op !== "-=") || !isIntWith(s.value, curInts)) {
                curInts.delete(s.name);
                changed = true;
              }
            } else if (s.kind === "if") { checkS(s.thenBranch); checkS(s.elseBranch); }
            else if (s.kind === "for") {
              if (s.iterable.kind !== "range" && curInts.has(s.iterVar)) { curInts.delete(s.iterVar); changed = true; }
              checkS(s.body);
            }
          }
        };
        checkS(stmts);
      }
      for (const n of curInts) i64Names.add(n);
    }

    const i1Names = new Set<string>();
    if (isWasmBetEnabled("wasm_auto_i1_locals", true)) {
      const i1ParamNames = new Set<string>();
      for (const p of params) {
        if (p.abi === "bool" && this.locals.get(p.name)?.kind === "i1") i1ParamNames.add(p.name);
      }
      const patBound = new Set<string>();
      const forVars = new Set<string>();
      const scanPatFor = (ss: Stmt[]) => {
        for (const s of ss) {
          if (s.kind === "for") {
            forVars.add(s.iterVar);
            scanPatFor(s.body);
          } else if (s.kind === "if") {
            scanPatFor(s.thenBranch);
            scanPatFor(s.elseBranch);
          } else if (s.kind === "repeat") {
            if (s.body) scanPatFor(s.body);
            if (s.fallbackBlock) scanPatFor(s.fallbackBlock);
          } else if (s.kind === "defer") {
            scanPatFor(s.body);
          }
          if (s.kind === "expr" || s.kind === "assign" || s.kind === "return") {
            const e = s.kind === "expr" ? s.expr : s.value;
            if (e) this.collectExprLocals(e, patBound);
          }
        }
      };
      scanPatFor(stmts);

      const i1Cands = new Set<string>();
      for (const name of allNames) {
        if (
          !this.locals.has(name) &&
          inferred.get(name) !== "f64" &&
          assignedNames.has(name) &&
          !mutRefPassed.has(name) &&
          !forVars.has(name) &&
          !patBound.has(name)
        ) {
          i1Cands.add(name);
        }
      }

      const isBoolWith = (e: Expr, known: Set<string>): boolean => {
        if (e.kind === "bool") return true;
        if (e.kind === "ident") return known.has(e.name) || i1ParamNames.has(e.name);
        if (e.kind === "unary" && e.op === "!") return true;
        if (
          e.kind === "binary" &&
          (e.op === "==" || e.op === "!=" || e.op === "<" || e.op === "<=" || e.op === ">" || e.op === ">=")
        ) {
          return true;
        }
        if (e.kind === "binary" && (e.op === "&&" || e.op === "||")) {
          return isBoolWith(e.left, known) && isBoolWith(e.right, known);
        }
        if (e.kind === "ternary") return isBoolWith(e.thenExpr, known) && isBoolWith(e.elseExpr, known);
        if (isSimdScalarResultExpr(e, this.simdEnv, this.fnRetSimd) === "bool") return true;
        if (e.kind === "call") {
          if (e.callee.kind === "ident") {
            if (this.userFns.get(e.callee.name)?.retAbi === "bool") return true;
            if (this.viewDefIdxs.get(e.callee.name)?.retAbi === "bool") return true;
            if (e.callee.name === "has" || e.callee.name === "glob" || e.callee.name === "inState" || e.callee.name === "in_state") return true;
          } else if (e.callee.kind === "prop") {
            const p = e.callee.prop;
            if (p === "starts" || p === "startsWith" || p === "ends" || p === "endsWith" || p === "matches") return true;
          }
        }
        return false;
      };

      const curBools = new Set<string>(i1Cands);
      let bChanged = true;
      for (let it = 0; it < 6 && bChanged; it++) {
        bChanged = false;
        const checkB = (ss: Stmt[]) => {
          for (const s of ss) {
            if (s.kind === "assign" && curBools.has(s.name)) {
              if (s.op !== "=" || !isBoolWith(s.value, curBools)) {
                curBools.delete(s.name);
                bChanged = true;
              }
            } else if (s.kind === "var" && curBools.has(s.decl.name)) {
              curBools.delete(s.decl.name);
              bChanged = true;
            } else if (s.kind === "if") {
              checkB(s.thenBranch);
              checkB(s.elseBranch);
            } else if (s.kind === "for") {
              checkB(s.body);
            } else if (s.kind === "repeat") {
              if (s.body) checkB(s.body);
              if (s.fallbackBlock) checkB(s.fallbackBlock);
            } else if (s.kind === "defer") {
              checkB(s.body);
            }
          }
        };
        checkB(stmts);
      }
      for (const n of curBools) i1Names.add(n);
    }

    for (const name of allNames) {
      if (this.locals.has(name) || this.simdLocals.has(name) || this.simdScalarLocals.has(name)) continue;
      const ty = inferred.get(name);
      if (ty === "f64" && u32Names.has(name)) {
        const slot = this.allocLocal(I32);
        this.locals.set(name, { slot, kind: "u32" });
        this.numericLocalNames.add(name);
      } else if (ty === "f64" && i64Names.has(name)) {
        const slot = this.allocLocal(I64);
        this.locals.set(name, { slot, kind: "i64" });
        this.numericLocalNames.add(name);
      } else if (ty === "f64") {
        const slot = this.allocLocal(F64);
        this.locals.set(name, { slot, kind: "f64" });
        this.numericLocalNames.add(name);
      } else if (i1Names.has(name)) {
        const slot = this.allocLocal(I32);
        this.locals.set(name, { slot, kind: "i1" });
      } else {
        const slot = this.allocLocal(I64);
        this.i64(VERIN_NULL);
        this.lset(slot);
        this.locals.set(name, { slot, kind: "val" });
      }
    }

    // Cycle 17 Bet (`wasm_unboxed_str_builder`): keep non-escaping loop string accumulators in 4 i32 locals (ptr, len, cap, asc)!
    if (isWasmBetEnabled("wasm_unboxed_str_builder", true)) {
      const paramSet = new Set(params.map((p) => p.name));
      const cand = new Set<string>();
      for (const [name, loc] of this.locals) {
        if (
          loc.kind === "val" &&
          !paramSet.has(name) &&
          !mutRefPassed.has(name) &&
          !soaNames.has(name) &&
          !this.localNumArrays.has(name) &&
          !this.localCursors.has(name) &&
          !this.hoistedStrParams.has(name)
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
        const scanExprDisq = (e: Expr | undefined) => {
          if (!e) return;
          switch (e.kind) {
            case "ident":
              if (cand.has(e.name)) disq.add(e.name);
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
              for (const en of e.entries) scanExprDisq(en.value);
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
            case "try_propagate":
              scanExprDisq(e.expr);
              break;
            case "struct_with":
              scanExprDisq(e.base);
              for (const en of e.entries) scanExprDisq(en.value);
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
              if (st.value && !(st.value.kind === "ident" && cand.has(st.value.name))) {
                scanExprDisq(st.value);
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
          const ptrSlot = this.allocLocal(I32);
          const lenSlot = this.allocLocal(I32);
          const capSlot = this.allocLocal(I32);
          const ascSlot = this.allocLocal(I32);
          this.i32(1);
          this.lset(ascSlot);
          this.localStrBuilders.set(name, { ptrSlot, lenSlot, capSlot, ascSlot });
        }
      }
    }
  }

  private collectPatLocals(p: MatchPattern, out: Set<string>): void {
    if (p.kind === "binding") out.add(p.name);
    else if (p.kind === "record") {
      for (const f of p.fields) this.collectPatLocals(f.pattern, out);
    } else if (p.kind === "list") {
      for (const it of p.items) this.collectPatLocals(it, out);
      if (p.rest && p.rest !== "_") out.add(p.rest);
    } else if (p.kind === "or") {
      for (const sub of p.patterns) this.collectPatLocals(sub, out);
    }
  }

  private collectExprLocals(e: Expr, out: Set<string>): void {
    if (e.kind === "match") {
      this.collectExprLocals(e.subject, out);
      for (const a of e.arms) {
        this.collectPatLocals(a.pattern, out);
        if (a.guard) this.collectExprLocals(a.guard, out);
        for (const st of a.body) {
          if (st.kind === "assign" && !this.isDurableField(st.name)) out.add(st.name);
          else if (st.kind === "for") { out.add(st.iterVar); }
        }
      }
    } else if (e.kind === "transact" || e.kind === "try_block" || e.kind === "within" || e.kind === "with_ctx" || e.kind === "cd") {
      for (const st of e.body) {
        if (st.kind === "assign" && !this.isDurableField(st.name)) out.add(st.name);
      }
    } else if (e.kind === "pipe") {
      this.collectExprLocals(e.left, out);
      if (e.stage.kind === "lambda") {
        for (const p of e.stage.params) out.add(p);
        this.collectExprLocals(e.stage.body, out);
      }
    }
  }

  isDurableField(name: string): boolean {
    if (this.inStdFn) return false;
    if (this.inUserFn) {
      return this.ir.rootFieldByName.has(name) || this.ir.inputFieldByName.has(name);
    }
    return (
      this.ir.stateVarFieldByName.has(name) ||
      this.ir.stateArgFieldByName.has(name) ||
      this.ir.rootFieldByName.has(name) ||
      this.ir.inputFieldByName.has(name)
    );
  }

  lookupDurableField(name: string): IrFieldSlot | undefined {
    if (this.inStdFn) return undefined;
    if (!this.inUserFn) {
      const sv = this.ir.stateVarFieldByName.get(name);
      if (sv) return sv;
      const sa = this.ir.stateArgFieldByName.get(name);
      if (sa) return sa;
    }
    return this.ir.rootFieldByName.get(name) ?? this.ir.inputFieldByName.get(name);
  }

  // ==================== EXPRESSION EMITTERS ====================

  emitF64Expr(expr: Expr): void {
    if (isSimdScalarResultExpr(expr, this.simdEnv, this.fnRetSimd) === "num") {
      this.simdEmitter.tryEmitScalarF64(expr);
      return;
    }
    switch (expr.kind) {
      case "int":
      case "float":
        this.f64(expr.value);
        return;
      case "ident": {
        const loc = this.locals.get(expr.name);
        if (loc) {
          if (loc.kind === "f64") { this.lget(loc.slot); return; }
          if (loc.kind === "u32") { this.lget(loc.slot); this.op(OP_F64_CONVERT_I32_U); return; }
          if (loc.kind === "i64") { this.lget(loc.slot); this.op(OP_F64_CONVERT_I64_S); return; }
          if (loc.kind === "mutptr") { this.lget(loc.slot); this.i64Load(0); this.unboxF64OnStack(); return; }
          this.lget(loc.slot); this.unboxF64OnStack(); return;
        }
        const f = this.lookupDurableField(expr.name);
        if (f) {
          this.pushM();
          if (f.irType === "f64") { this.f64Load(this.fieldOff(f)); return; }
          this.i64Load(this.fieldOff(f));
          this.unboxF64OnStack();
          return;
        }
        this.f64(0);
        return;
      }
      case "unary":
        if (expr.op === "-") {
          this.emitF64Expr(expr.expr);
          this.op(OP_F64_NEG);
          return;
        }
        break;
      case "binary":
        if (expr.op === "+" || expr.op === "-" || expr.op === "*" || expr.op === "/") {
          this.emitF64Expr(expr.left);
          this.emitF64Expr(expr.right);
          this.op(
            expr.op === "+" ? OP_F64_ADD : expr.op === "-" ? OP_F64_SUB : expr.op === "*" ? OP_F64_MUL : OP_F64_DIV,
          );
          return;
        }
        if (expr.op === "%") {
          if (isWasmBetEnabled("wasm_i64_byte_tbuf_divmod", true) && this.isKnownI64Expr(expr)) {
            this.emitI64Expr(expr);
            this.op(OP_F64_CONVERT_I64_S);
            return;
          }
          this.emitF64Expr(expr.left);
          this.emitF64Expr(expr.right);
          this.callImp("fmod", [F64, F64], [F64]);
          return;
        }
        break;
      case "ternary":
        this.emitBoolExpr(expr.cond);
        this.enterIf(F64);
        this.emitF64Expr(expr.thenExpr);
        this.emitElse();
        this.emitF64Expr(expr.elseExpr);
        this.endBlock();
        return;
      case "subject":
        if (this.f64PipeSubjects.length > 0) {
          this.lget(this.f64PipeSubjects[this.f64PipeSubjects.length - 1]);
          return;
        }
        break;
      case "prop": {
        if (expr.object.kind === "ident") {
          const ev = this.enumValues.get(expr.object.name);
          if (ev && ev.has(expr.prop)) {
            this.f64(ev.get(expr.prop)!);
            return;
          }
        }
        if (expr.prop === "len" || expr.prop === "byteLen") {
          this.emitStrValLenI32(expr.object);
          this.op(OP_F64_CONVERT_I32_S);
          return;
        }
        if (expr.prop === "pos" && expr.object.kind === "ident" && this.localCursors.has(expr.object.name)) {
          this.emitInlineCursorPosI32(expr.object);
          this.op(OP_F64_CONVERT_I32_S);
          return;
        }
        break;
      }
      case "index": {
        if (expr.index.kind !== "range") {
          const blit =
            expr.object.kind === "bytes_lit"
              ? this.pool.internSsBytesInfo(expr.object.hex)
              : expr.object.kind === "ident"
                ? this.localBytesLits.get(expr.object.name)
                : undefined;
          if (blit) {
            if (blit.byteLen === 0) { this.f64(0); return; }
            const idx = this.allocLocal(I32);
            this.emitI32Expr(expr.index); this.ltee(idx);
            this.i32(blit.byteLen); this.op(OP_I32_LT_U);
            this.enterIf(F64);
            this.lget(idx); this.u8Load(blit.dataPtr, 0); this.op(OP_F64_CONVERT_I32_U);
            this.emitElse();
            this.f64(0);
            this.endBlock();
            return;
          }
        }
        const soaCol = expr.index.kind !== "range" && expr.object.kind === "prop" ? this.resolveSoaCol(expr.object) : undefined;
        const sfNumElem = expr.index.kind !== "range" && expr.object.kind === "prop" && !soaCol ? this.resolveStructNumArrayField(expr.object) : undefined;
        if (
          expr.index.kind !== "range" &&
          (soaCol !== undefined ||
            sfNumElem !== undefined ||
            (expr.object.kind === "ident" &&
              (this.localNumArrays.has(expr.object.name) || this.ir.durableNumArrays.has(expr.object.name))))
        ) {
          const hKey = soaCol ? soaCol.key : expr.object.kind === "ident" ? expr.object.name : "";
          const ht = hKey ? this.hoistedLoopTbufs.get(hKey) : undefined;
          const aff = ht ? this.matchHoistedIterAffine(expr.index, ht.iterVar) : undefined;
          if (ht && aff && aff.stride === ht.stride && aff.off >= ht.minOff && aff.off <= ht.maxOff) {
            if (ht.elemType === "u8") {
              this.lget(ht.dpLocal); this.emitI32Expr(expr.index); this.op(OP_I32_ADD); this.u8Load(0); this.op(OP_F64_CONVERT_I32_U);
            } else if (ht.elemType === "i32") {
              this.lget(ht.dpLocal); this.emitI32Expr(expr.index); this.i32(2); this.op(OP_I32_SHL, OP_I32_ADD); this.i32Load(0); this.op(OP_F64_CONVERT_I32_S);
            } else if (ht.elemType === "u32") {
              this.lget(ht.dpLocal); this.emitI32Expr(expr.index); this.i32(2); this.op(OP_I32_SHL, OP_I32_ADD); this.i32Load(0); this.op(OP_F64_CONVERT_I32_U);
            } else if (ht.elemType === "f32") {
              this.lget(ht.dpLocal); this.emitI32Expr(expr.index); this.i32(2); this.op(OP_I32_SHL, OP_I32_ADD); this.f32Load(0); this.op(OP_F64_PROMOTE_F32);
            } else {
              this.lget(ht.dpLocal); this.emitI32Expr(expr.index); this.i32(3); this.op(OP_I32_SHL, OP_I32_ADD); this.f64Load(0);
            }
            return;
          }
          const elemTy = soaCol ? soaCol.elemType : sfNumElem ?? (this.localNumArrays.get(hKey) ?? this.ir.durableNumArrays.get(hKey));
          if (elemTy === "u8" || elemTy === "i32" || elemTy === "u32" || elemTy === "f32" || elemTy === "f64") {
            const tv = this.allocLocal(I64);
            const ptr = this.allocLocal(I32);
            const idx = this.allocLocal(I32);
            this.emitValExpr(expr.object); this.lset(tv);
            this.emitI32Expr(expr.index); this.lset(idx);
            this.lget(tv); this.i64(VERIN_TAG_MASK); this.op(OP_I64_AND); this.i64(0xfffe000000000000n); this.op(OP_I64_EQ);
            this.enterIf(F64);
            this.lget(tv); this.op(OP_I32_WRAP_I64); this.lset(ptr);
            this.lget(idx); this.lget(ptr); this.i32Load(4); this.op(OP_I32_LT_U);
            this.enterIf(F64);
            if (elemTy === "u8") {
              this.lget(ptr); this.i32Load(20); this.lget(idx); this.op(OP_I32_ADD); this.u8Load(0); this.op(OP_F64_CONVERT_I32_U);
            } else if (elemTy === "i32") {
              this.lget(ptr); this.i32Load(20); this.lget(idx); this.i32(2); this.op(OP_I32_SHL); this.op(OP_I32_ADD); this.i32Load(0); this.op(OP_F64_CONVERT_I32_S);
            } else if (elemTy === "u32") {
              this.lget(ptr); this.i32Load(20); this.lget(idx); this.i32(2); this.op(OP_I32_SHL); this.op(OP_I32_ADD); this.i32Load(0); this.op(OP_F64_CONVERT_I32_U);
            } else if (elemTy === "f32") {
              this.lget(ptr); this.i32Load(20); this.lget(idx); this.i32(2); this.op(OP_I32_SHL); this.op(OP_I32_ADD); this.f32Load(0); this.op(OP_F64_PROMOTE_F32);
            } else {
              this.lget(ptr); this.i32Load(20); this.lget(idx); this.i32(3); this.op(OP_I32_SHL); this.op(OP_I32_ADD); this.f64Load(0);
            }
            this.emitElse();
            this.f64(0);
            this.endBlock();
            this.emitElse();
            this.lget(tv); this.lget(idx); this.callImp("verin_tbuf_get_f64", [I64, I32], [F64]);
            this.endBlock();
            return;
          }
          this.emitValExpr(expr.object);
          this.emitI32Expr(expr.index);
          this.callImp("verin_tbuf_get_f64", [I64, I32], [F64]);
          return;
        }
        if (expr.index.kind !== "range" && this.isNumeric(expr.index)) {
          const tv = this.allocLocal(I64);
          const tag = this.allocLocal(I64);
          const idx = this.allocLocal(I32);
          this.emitValExpr(expr.object); this.ltee(tv);
          this.i64(VERIN_TAG_MASK); this.op(OP_I64_AND); this.lset(tag);
          this.emitI32Expr(expr.index); this.lset(idx);
          this.lget(tag); this.i64(VERIN_TAG_TBUF); this.op(OP_I64_EQ);
          this.lget(tag); this.i64(VERIN_TAG_LIST); this.op(OP_I64_EQ);
          this.op(OP_I32_OR);
          this.enterIf(F64);
          this.lget(tv); this.lget(idx); this.callImp("verin_tbuf_get_f64", [I64, I32], [F64]);
          this.emitElse();
          this.pushM(); this.lget(tv); this.lget(idx); this.callImp("verin_get_index_i32", [I32, I64, I32], [I64]);
          this.unboxF64OnStack();
          this.endBlock();
          return;
        }
        break;
      }
      case "call": {
        if (this.tryEmitF64Call(expr)) return;
        break;
      }
      case "inline_wasm":
        this.emitInlineWasmRaw(expr, true);
        return;
      case "pipe": {
        if (expr.stage.kind === "verb" && BIT_METHODS.has(expr.stage.name)) {
          const k = this.emitBitOpI32(expr.left, expr.stage.name, expr.stage.args, true);
          this.op(k === 2 ? OP_F64_CONVERT_I32_U : OP_F64_CONVERT_I32_S);
          return;
        }
        break;
      }
    }
    this.emitValExpr(expr);
    this.unboxF64OnStack();
  }

  emitI32Expr(expr: Expr): void {
    if (this.simdEmitter.tryEmitScalarI32(expr)) return;
    if (this.simdEmitter.tryEmitScalarI64(expr)) { this.op(OP_I32_WRAP_I64); return; }
    if (expr.kind === "int") { this.i32(expr.value | 0); return; }
    if (expr.kind === "ident") {
      const loc = this.locals.get(expr.name);
      if (loc?.kind === "u32") { this.lget(loc.slot); return; }
      if (loc?.kind === "i64") { this.lget(loc.slot); this.op(OP_I32_WRAP_I64); return; }
    }
    if (expr.kind === "prop" && (expr.prop === "len" || expr.prop === "byteLen")) {
      this.emitStrValLenI32(expr.object);
      return;
    }
    if (expr.kind === "prop" && expr.object.kind === "ident") {
      const ev = this.enumValues.get(expr.object.name);
      if (ev && ev.has(expr.prop)) { this.i32(ev.get(expr.prop)! | 0); return; }
    }
    if (
      expr.kind === "binary" &&
      (expr.op === "+" || expr.op === "-" || expr.op === "*" || expr.op === "&" || expr.op === "|" || expr.op === "^" || expr.op === "<<" || expr.op === ">>") &&
      (expr.op === "&" || expr.op === "|" || expr.op === "^" || expr.op === "<<" || expr.op === ">>" || (this.isKnownI64Expr(expr.left) && this.isKnownI64Expr(expr.right)))
    ) {
      this.emitI32Expr(expr.left);
      this.emitI32Expr(expr.right);
      const opCode =
        expr.op === "+" ? OP_I32_ADD :
        expr.op === "-" ? OP_I32_SUB :
        expr.op === "*" ? OP_I32_MUL :
        expr.op === "&" ? OP_I32_AND :
        expr.op === "|" ? OP_I32_OR :
        expr.op === "^" ? OP_I32_XOR :
        expr.op === "<<" ? OP_I32_SHL : OP_I32_SHR_S;
      this.op(opCode);
      return;
    }
    if (expr.kind === "index" && expr.index.kind !== "range") {
      const hKey = expr.object.kind === "ident" ? expr.object.name : this.resolveSoaCol(expr.object)?.key;
      const ht = hKey ? this.hoistedLoopTbufs.get(hKey) : undefined;
      const aff = ht ? this.matchHoistedIterAffine(expr.index, ht.iterVar) : undefined;
      if (ht && aff && aff.stride === ht.stride && aff.off >= ht.minOff && aff.off <= ht.maxOff && (ht.elemType === "u8" || ht.elemType === "i32" || ht.elemType === "u32")) {
        if (ht.elemType === "u8") {
          this.lget(ht.dpLocal); this.emitI32Expr(expr.index); this.op(OP_I32_ADD); this.u8Load(0);
        } else {
          this.lget(ht.dpLocal); this.emitI32Expr(expr.index); this.i32(2); this.op(OP_I32_SHL, OP_I32_ADD); this.i32Load(0);
        }
        return;
      }
    }
    if (expr.kind === "call" && this.tryEmitI32Call(expr) !== 0) return;
    if (expr.kind === "pipe" && expr.stage.kind === "verb" && BIT_METHODS.has(expr.stage.name)) {
      this.emitBitOpI32(expr.left, expr.stage.name, expr.stage.args, true);
      return;
    }
    this.emitF64Expr(expr);
    this.f64ToI32();
  }

  private static getShortAsciiLit(e: Expr, minLen: number, maxLen: number): number[] | null {
    if (e.kind !== "string") return null;
    let s = "";
    if (e.parts.length === 0) s = "";
    else if (e.parts.length === 1 && e.parts[0].kind === "text") s = e.parts[0].value;
    else return null;
    if (s.length < minLen || s.length > maxLen) return null;
    const bytes: number[] = [];
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      if (c >= 128) return null;
      bytes.push(c);
    }
    return bytes;
  }

  private emitInlineAsciiBytesEq(dpSlot: number, byteOff: number, bytes: number[]): void {
    const k = bytes.length;
    if (k === 0) {
      this.i32(1);
      return;
    }
    let pos = 0;
    let checks = 0;
    while (pos < k) {
      const rem = k - pos;
      if (rem >= 8) {
        let v = 0n;
        for (let j = 0; j < 8; j++) v |= BigInt(bytes[pos + j]) << BigInt(j * 8);
        this.lget(dpSlot);
        this.i64Load(byteOff + pos, 0);
        this.i64(BigInt.asIntN(64, v));
        this.op(OP_I64_EQ);
        pos += 8;
      } else if (rem >= 4) {
        const v = (bytes[pos] | (bytes[pos + 1] << 8) | (bytes[pos + 2] << 16) | (bytes[pos + 3] << 24)) | 0;
        this.lget(dpSlot);
        this.i32Load(byteOff + pos, 0);
        this.i32(v);
        this.op(OP_I32_EQ);
        pos += 4;
      } else if (rem >= 2) {
        const v = bytes[pos] | (bytes[pos + 1] << 8);
        this.lget(dpSlot);
        this.u16Load(byteOff + pos, 0);
        this.i32(v);
        this.op(OP_I32_EQ);
        pos += 2;
      } else {
        this.lget(dpSlot);
        this.u8Load(byteOff + pos);
        this.i32(bytes[pos]);
        this.op(OP_I32_EQ);
        pos += 1;
      }
      if (checks > 0) this.op(OP_I32_AND);
      checks++;
    }
  }

  private emitInlineConstStrEq(target: Expr, bytes: number[]): void {
    const k = bytes.length;
    if (target.kind === "ident") {
      const h = this.hoistedStrParams.get(target.name);
      if (h && h.constDp === undefined) {
        this.lget(h.isStrSlot);
        this.enterIf(I32);
        this.lget(h.lenSlot);
        this.i32(k);
        this.op(OP_I32_EQ);
        if (k > 0) {
          this.enterIf(I32);
          this.emitInlineAsciiBytesEq(h.dpSlot, 0, bytes);
          this.emitElse();
          this.i32(0);
          this.endBlock();
        }
        this.emitElse();
        this.i32(0);
        this.endBlock();
        return;
      }
    }
    const sv = this.allocLocal(I64);
    const sp = this.allocLocal(I32);
    this.emitValExpr(target);
    this.lset(sv);
    this.lget(sv);
    this.i64(VERIN_TAG_MASK);
    this.op(OP_I64_AND);
    this.i64(VERIN_TAG_STR);
    this.op(OP_I64_EQ);
    this.enterIf(I32);
    this.lget(sv);
    this.op(OP_I32_WRAP_I64);
    this.ltee(sp);
    this.i32Load(4);
    this.i32(k);
    this.op(OP_I32_EQ);
    if (k > 0) {
      this.enterIf(I32);
      const dp = this.allocLocal(I32);
      this.lget(sp);
      this.i32Load(16);
      this.lset(dp);
      this.emitInlineAsciiBytesEq(dp, 0, bytes);
      this.emitElse();
      this.i32(0);
      this.endBlock();
    }
    this.emitElse();
    this.i32(0);
    this.endBlock();
  }

  emitBoolExpr(expr: Expr): void {
    if (isSimdScalarResultExpr(expr, this.simdEnv, this.fnRetSimd) === "bool") {
      this.simdEmitter.tryEmitScalarBool(expr);
      return;
    }
    switch (expr.kind) {
      case "bool":
        this.i32(expr.value ? 1 : 0);
        return;
      case "null":
        this.i32(0);
        return;
      case "ident": {
        const loc = this.locals.get(expr.name);
        if (loc?.kind === "i1") {
          this.lget(loc.slot);
          return;
        }
        break;
      }
      case "unary":
        if (expr.op === "!") {
          this.emitBoolExpr(expr.expr);
          this.op(OP_I32_EQZ);
          return;
        }
        break;
      case "quantifier": {
        const isForall = expr.op === "forall";
        const res = this.allocLocal(I32);
        this.i32(isForall ? 1 : 0);
        this.lset(res);
        const prevLoc = this.locals.get(expr.iterVar);

        if (expr.domain.kind === "range") {
          const idx = this.allocLocal(I32);
          const end = this.allocLocal(I32);
          const iterSlot = this.allocLocal(I64);
          this.emitI32Expr(expr.domain.start);
          this.lset(idx);
          this.emitI32Expr(expr.domain.end);
          this.lset(end);
          this.locals.set(expr.iterVar, { slot: iterSlot, kind: "i64" });

          this.enterBlock(VOID);
          this.enterLoop(VOID);
          this.lget(idx);
          this.lget(end);
          this.op(expr.domain.inclusive ? OP_I32_GT_S : OP_I32_GE_S);
          this.brIf(1);

          this.emitFuel(1, true);
          this.lget(idx);
          this.op(OP_I64_EXTEND_I32_S);
          this.lset(iterSlot);

          this.emitBoolExpr(expr.body);
          if (isForall) this.op(OP_I32_EQZ);
          this.enterIf(VOID);
          this.i32(isForall ? 0 : 1);
          this.lset(res);
          this.br(2);
          this.endBlock();

          this.lget(idx);
          this.i32(1);
          this.op(OP_I32_ADD);
          this.lset(idx);
          this.br(0);
          this.endBlock();
          this.endBlock();
        } else {
          const listV = this.allocLocal(I64);
          const len = this.allocLocal(I32);
          const idx = this.allocLocal(I32);
          const itemSlot = this.allocLocal(I64);
          this.emitValExpr(expr.domain);
          this.lset(listV);
          this.lget(listV);
          this.callImp("verin_iter_len", [I64], [I32]);
          this.lset(len);
          this.i32(0);
          this.lset(idx);
          this.locals.set(expr.iterVar, { slot: itemSlot, kind: "val" });

          this.enterBlock(VOID);
          this.enterLoop(VOID);
          this.lget(idx);
          this.lget(len);
          this.op(OP_I32_GE_S);
          this.brIf(1);

          this.emitFuel(1, true);
          this.lget(listV);
          this.lget(idx);
          this.callImp("verin_iter_get", [I64, I32], [I64]);
          this.lset(itemSlot);

          this.emitBoolExpr(expr.body);
          if (isForall) this.op(OP_I32_EQZ);
          this.enterIf(VOID);
          this.i32(isForall ? 0 : 1);
          this.lset(res);
          this.br(2);
          this.endBlock();

          this.lget(idx);
          this.i32(1);
          this.op(OP_I32_ADD);
          this.lset(idx);
          this.br(0);
          this.endBlock();
          this.endBlock();
        }

        if (prevLoc !== undefined) this.locals.set(expr.iterVar, prevLoc);
        else this.locals.delete(expr.iterVar);
        this.lget(res);
        return;
      }
      case "binary": {
        if (expr.op === "&&") {
          this.emitBoolExpr(expr.left);
          this.enterIf(I32);
          this.emitBoolExpr(expr.right);
          this.emitElse();
          this.i32(0);
          this.endBlock();
          return;
        }
        if (expr.op === "||") {
          this.emitBoolExpr(expr.left);
          this.enterIf(I32);
          this.i32(1);
          this.emitElse();
          this.emitBoolExpr(expr.right);
          this.endBlock();
          return;
        }
        if (expr.op === "==" || expr.op === "!=") {
          if (expr.right.kind === "null") {
            this.emitValExpr(expr.left);
            this.i64(VERIN_NULL);
            this.op(expr.op === "==" ? OP_I64_EQ : OP_I64_NE);
            return;
          }
          if (expr.left.kind === "null") {
            this.emitValExpr(expr.right);
            this.i64(VERIN_NULL);
            this.op(expr.op === "==" ? OP_I64_EQ : OP_I64_NE);
            return;
          }
          if ((isWasmBetEnabled("wasm_auto_u32_i64_locals", true) || isWasmBetEnabled("wasm_i64_fn_abi", true)) && this.isKnownI64Expr(expr.left) && this.isKnownI64Expr(expr.right)) {
            this.emitI64Expr(expr.left);
            this.emitI64Expr(expr.right);
            this.op(expr.op === "==" ? OP_I64_EQ : OP_I64_NE);
            return;
          }
          if (this.isNumeric(expr.left) && this.isNumeric(expr.right)) {
            this.emitF64Expr(expr.left);
            this.emitF64Expr(expr.right);
            this.op(expr.op === "==" ? OP_F64_EQ : OP_F64_NE);
            return;
          }
          if (isWasmBetEnabled("wasm_inline_const_str_eq", true)) {
            const rBytes = WasmFnEmitter.getShortAsciiLit(expr.right, 0, 8);
            if (rBytes !== null) {
              this.emitInlineConstStrEq(expr.left, rBytes);
              if (expr.op === "!=") this.op(OP_I32_EQZ);
              return;
            }
            const lBytes = WasmFnEmitter.getShortAsciiLit(expr.left, 0, 8);
            if (lBytes !== null) {
              this.emitInlineConstStrEq(expr.right, lBytes);
              if (expr.op === "!=") this.op(OP_I32_EQZ);
              return;
            }
          }
          // Exact 1-instruction NaN-boxed bit-equality for `null` / `true` / `false` literals!
          const exactConst = (ex: Expr): bigint | null =>
            ex.kind === "null" ? VERIN_NULL : ex.kind === "bool" ? (ex.value ? VERIN_TRUE : VERIN_FALSE) : null;
          const cR = exactConst(expr.right);
          const cL = cR === null ? exactConst(expr.left) : null;
          if (cR !== null || cL !== null) {
            this.emitValExpr(cR !== null ? expr.left : expr.right);
            this.i64(cR ?? cL!);
            this.op(expr.op === "==" ? OP_I64_EQ : OP_I64_NE);
            return;
          }
          this.emitValExpr(expr.left);
          this.emitValExpr(expr.right);
          this.callImp("verin_val_eq_i32", [I64, I64], [I32]);
          if (expr.op === "!=") this.op(OP_I32_EQZ);
          return;
        }
        if (expr.op === "<" || expr.op === "<=" || expr.op === ">" || expr.op === ">=") {
          if ((isWasmBetEnabled("wasm_auto_u32_i64_locals", true) || isWasmBetEnabled("wasm_i64_fn_abi", true)) && this.isKnownI64Expr(expr.left) && this.isKnownI64Expr(expr.right)) {
            this.emitI64Expr(expr.left);
            this.emitI64Expr(expr.right);
            this.op(
              expr.op === "<" ? OP_I64_LT_S : expr.op === "<=" ? OP_I64_LE_S : expr.op === ">" ? OP_I64_GT_S : OP_I64_GE_S,
            );
            return;
          }
          if (this.isNumeric(expr.left) && this.isNumeric(expr.right)) {
            this.emitF64Expr(expr.left);
            this.emitF64Expr(expr.right);
            this.op(
              expr.op === "<" ? OP_F64_LT : expr.op === "<=" ? OP_F64_LE : expr.op === ">" ? OP_F64_GT : OP_F64_GE,
            );
            return;
          }
          this.pushM();
          this.i32(BIN_OP_CODES[expr.op]);
          this.emitValExpr(expr.left);
          this.emitValExpr(expr.right);
          this.callImp("verin_bin_op", [I32, I32, I64, I64], [I64]);
          this.i64(VERIN_TRUE);
          this.op(OP_I64_EQ);
          return;
        }
        break;
      }
      case "call":
        if (this.tryEmitBoolCall(expr)) return;
        break;
    }
    this.emitValExpr(expr);
    this.callImp("verin_is_truthy", [I64], [I32]);
  }

  private exprUsesSubject(e: Expr): boolean {
    if (e.kind === "subject" || e.kind === "subject_prop") return true;
    if (e.kind === "prop") return this.exprUsesSubject(e.object);
    if (e.kind === "index") return this.exprUsesSubject(e.object) || this.exprUsesSubject(e.index);
    if (e.kind === "call") return this.exprUsesSubject(e.callee) || e.args.some((a) => this.exprUsesSubject(a));
    if (e.kind === "binary") return this.exprUsesSubject(e.left) || this.exprUsesSubject(e.right);
    if (e.kind === "unary") return this.exprUsesSubject(e.operand);
    if (e.kind === "ternary") return this.exprUsesSubject(e.cond) || this.exprUsesSubject(e.thenExpr) || this.exprUsesSubject(e.elseExpr);
    if (e.kind === "pipe") return this.exprUsesSubject(e.left);
    return false;
  }

  private normalizeCallExpr(expr: Extract<Expr, { kind: "call" }>): Extract<Expr, { kind: "call" }> {
    if (expr.callee.kind === "subject_prop") {
      return {
        ...expr,
        callee: {
          kind: "prop",
          object: { kind: "subject", span: expr.callee.span },
          prop: expr.callee.prop,
          span: expr.callee.span,
        },
      };
    }
    if (expr.callee.kind === "prop" && expr.callee.object.kind === "subject_prop") {
      return {
        ...expr,
        callee: {
          kind: "prop",
          object: {
            kind: "prop",
            object: { kind: "subject", span: expr.callee.object.span },
            prop: expr.callee.object.prop,
            span: expr.callee.object.span,
          },
          prop: expr.callee.prop,
          span: expr.callee.span,
        },
      };
    }
    if (expr.callee.kind === "prop" && expr.callee.object.kind === "ident") {
      const qual = `${expr.callee.object.name}__${expr.callee.prop}`;
      if (this.userFns.has(qual)) {
        return {
          ...expr,
          callee: { kind: "ident", name: qual, span: expr.callee.span },
        };
      }
    }
    return expr;
  }

  private emitBitOpI32(lhs: Expr, rawOp: string, args: Expr[], bindSubject = false): 1 | 2 {
    const curSubjUnsigned = this.pipeSubjectUnsigned.length > 0
      ? this.pipeSubjectUnsigned[this.pipeSubjectUnsigned.length - 1]
      : false;
    const lhsUnsigned = isUnsignedBitwiseExpr(lhs, this.unsignedVars, curSubjUnsigned);
    const op = rawOp === "shr" ? (lhsUnsigned ? "shr.u" : "shr.s") : rawOp;
    const needsSubj = bindSubject && args.length > 0 && this.exprUsesSubject(args[0]);
    if (needsSubj) {
      const lhsLoc = this.allocLocal(I32);
      const rhsLoc = this.allocLocal(I32);
      const savedSubj = this.allocLocal(I64);
      this.emitI32Expr(lhs);
      this.lset(lhsLoc);
      this.pushM(); this.i64Load(HDR_SUBJECT); this.lset(savedSubj);
      this.pushM(); this.lget(lhsLoc); this.op(lhsUnsigned ? OP_F64_CONVERT_I32_U : OP_F64_CONVERT_I32_S); this.op(OP_I64_REINTERPRET_F64); this.i64Store(HDR_SUBJECT);
      this.pipeSubjectUnsigned.push(lhsUnsigned);
      this.emitI32Expr(args[0]);
      this.pipeSubjectUnsigned.pop();
      this.lset(rhsLoc);
      this.pushM(); this.lget(savedSubj); this.i64Store(HDR_SUBJECT);
      this.lget(lhsLoc);
      this.lget(rhsLoc);
    } else {
      this.emitI32Expr(lhs);
      if (op === "not" || op === "bnot") { this.i32(-1); this.op(OP_I32_XOR); return 2; }
      if (op === "popcnt") { this.op(OP_I32_POPCNT); return 2; }
      if (op === "clz") { this.op(OP_I32_CLZ); return 2; }
      if (op === "ctz") { this.op(OP_I32_CTZ); return 2; }
      if (op === "bswap") {
        const x = this.allocLocal(I32);
        this.ltee(x);
        // ((x & 0xff) << 24) | ((x & 0xff00) << 8) | ((x >>> 8) & 0xff00) | (x >>> 24)
        this.i32(0xff); this.op(OP_I32_AND); this.i32(24); this.op(OP_I32_SHL);
        this.lget(x); this.i32(0xff00); this.op(OP_I32_AND); this.i32(8); this.op(OP_I32_SHL); this.op(OP_I32_OR);
        this.lget(x); this.i32(8); this.op(OP_I32_SHR_U); this.i32(0xff00); this.op(OP_I32_AND); this.op(OP_I32_OR);
        this.lget(x); this.i32(24); this.op(OP_I32_SHR_U); this.op(OP_I32_OR);
        return 2;
      }
      this.emitI32Expr(args[0]);
    }
    if (op === "and" || op === "band") this.op(OP_I32_AND);
    else if (op === "or" || op === "bor") this.op(OP_I32_OR);
    else if (op === "xor" || op === "bxor") this.op(OP_I32_XOR);
    else if (op === "and.not") { this.i32(-1); this.op(OP_I32_XOR); this.op(OP_I32_AND); }
    else if (op === "shl") this.op(OP_I32_SHL);
    else if (op === "shr.u") this.op(OP_I32_SHR_U);
    else if (op === "shr.s") { this.op(OP_I32_SHR_S); return 1; }
    else if (op === "rotl") this.op(OP_I32_ROTL);
    else if (op === "rotr") this.op(OP_I32_ROTR);
    else if (op === "wrap.add") this.op(OP_I32_ADD);
    else if (op === "wrap.sub") this.op(OP_I32_SUB);
    else if (op === "wrap.mul") this.op(OP_I32_MUL);
    else if (op === "clamp.add") {
      const b = this.allocLocal(I32);
      const a = this.allocLocal(I32);
      const s = this.allocLocal(I32);
      this.lset(b); this.lset(a);
      this.lget(a); this.lget(b); this.op(OP_I32_ADD); this.ltee(s);
      this.i32(-1);
      this.lget(s); this.lget(a); this.op(OP_I32_GE_U);
      this.op(OP_SELECT);
    } else if (op === "clamp.sub") {
      const b = this.allocLocal(I32);
      const a = this.allocLocal(I32);
      this.lset(b); this.lset(a);
      this.lget(a); this.lget(b); this.op(OP_I32_SUB);
      this.i32(0);
      this.lget(a); this.lget(b); this.op(OP_I32_GE_U);
      this.op(OP_SELECT);
    }
    return 2;
  }

  private tryEmitBoolCall(expr: Extract<Expr, { kind: "call" }>): boolean {
    expr = this.normalizeCallExpr(expr);
    if (expr.callee.kind === "ident") {
      const fn = this.userFns.get(expr.callee.name);
      if (fn && fn.retAbi === "bool") {
        this.emitUserFnCall(fn, expr.args);
        return true;
      }
      const vw = this.viewDefIdxs.get(expr.callee.name);
      if (vw && vw.retAbi === "bool") {
        this.emitViewCall(vw, expr.args);
        return true;
      }
      if ((expr.callee.name === "inState" || expr.callee.name === "in_state") && expr.args.length === 1) {
        const arg = expr.args[0];
        const stateName =
          arg.kind === "ident"
            ? arg.name
            : arg.kind === "string" && arg.parts[0]?.kind === "text"
              ? arg.parts[0].value
              : "";
        const sid = this.ir.checked.stateIds.get(stateName);
        if (sid === undefined) {
          this.i32(0);
        } else {
          this.pushM();
          this.i32Load(HDR_STATE_ID);
          this.i32(sid);
          this.op(OP_I32_EQ);
        }
        return true;
      }
      if (expr.callee.name === "has" && expr.args.length === 2) {
        this.pushM();
        this.emitValExpr(expr.args[0]);
        this.emitValExpr(expr.args[1]);
        this.callImp("verin_val_has", [I32, I64, I64], [I32]);
        return true;
      }
    }
    if (expr.callee.kind === "prop") {
      const p = expr.callee.prop;
      const obj = expr.callee.object;
      if ((p === "startsWith" || p === "starts") && expr.args.length === 1) {
        if (isWasmBetEnabled("wasm_inline_str_starts_ends_const", true)) {
          const prefBytes = WasmFnEmitter.getShortAsciiLit(expr.args[0], 1, 16);
          if (prefBytes !== null) {
            const k = prefBytes.length;
            if (obj.kind === "ident") {
              const h = this.hoistedStrParams.get(obj.name);
              if (h && h.constDp === undefined) {
                // Since lenSlot == 0 whenever isStrSlot == 0, `lenSlot >= k` (with k >= 1) implies isStrSlot == 1!
                this.lget(h.lenSlot);
                this.i32(k);
                this.op(OP_I32_GE_U);
                this.enterIf(I32);
                this.emitInlineAsciiBytesEq(h.dpSlot, 0, prefBytes);
                this.emitElse();
                this.lget(h.isStrSlot);
                this.enterIf(I32);
                this.i32(0);
                this.emitElse();
                this.pushM(); this.lget(h.valSlot); this.emitValExpr(expr.args[0]);
                this.callImp("verin_str_starts", [I32, I64, I64], [I32]);
                this.endBlock();
                this.endBlock();
                return true;
              }
            }
            const sv = this.allocLocal(I64);
            const sp = this.allocLocal(I32);
            this.emitValExpr(obj);
            this.lset(sv);
            this.lget(sv);
            this.i64(VERIN_TAG_MASK);
            this.op(OP_I64_AND);
            this.i64(VERIN_TAG_STR);
            this.op(OP_I64_EQ);
            this.enterIf(I32);
            this.lget(sv);
            this.op(OP_I32_WRAP_I64);
            this.ltee(sp);
            this.i32Load(4);
            this.i32(k);
            this.op(OP_I32_GE_U);
            this.enterIf(I32);
            const dp = this.allocLocal(I32);
            this.lget(sp);
            this.i32Load(16);
            this.lset(dp);
            this.emitInlineAsciiBytesEq(dp, 0, prefBytes);
            this.emitElse();
            this.i32(0);
            this.endBlock();
            this.emitElse();
            this.pushM(); this.lget(sv); this.emitValExpr(expr.args[0]);
            this.callImp("verin_str_starts", [I32, I64, I64], [I32]);
            this.endBlock();
            return true;
          }
        }
        if (expr.args[0].kind === "string" && expr.args[0].parts.length === 1 && expr.args[0].parts[0].kind === "text" && expr.args[0].parts[0].value.length === 1 && expr.args[0].parts[0].value.charCodeAt(0) < 128) {
          this.pushM(); this.emitValExpr(obj); this.i32(expr.args[0].parts[0].value.charCodeAt(0));
          this.callImp("verin_str_starts_byte", [I32, I64, I32], [I32]);
          return true;
        }
        this.pushM(); this.emitValExpr(obj); this.emitValExpr(expr.args[0]);
        this.callImp("verin_str_starts", [I32, I64, I64], [I32]);
        return true;
      }
      if ((p === "endsWith" || p === "ends") && expr.args.length === 1) {
        if (isWasmBetEnabled("wasm_inline_str_starts_ends_const", true)) {
          const sufBytes = WasmFnEmitter.getShortAsciiLit(expr.args[0], 1, 16);
          if (sufBytes !== null) {
            const k = sufBytes.length;
            if (obj.kind === "ident") {
              const h = this.hoistedStrParams.get(obj.name);
              if (h && h.constDp === undefined) {
                this.lget(h.lenSlot);
                this.i32(k);
                this.op(OP_I32_GE_U);
                this.enterIf(I32);
                const endPtr = this.allocLocal(I32);
                this.lget(h.dpSlot);
                this.lget(h.lenSlot);
                this.op(OP_I32_ADD);
                this.i32(k);
                this.op(OP_I32_SUB);
                this.lset(endPtr);
                this.emitInlineAsciiBytesEq(endPtr, 0, sufBytes);
                this.emitElse();
                this.lget(h.isStrSlot);
                this.enterIf(I32);
                this.i32(0);
                this.emitElse();
                this.pushM(); this.lget(h.valSlot); this.emitValExpr(expr.args[0]);
                this.callImp("verin_str_ends", [I32, I64, I64], [I32]);
                this.endBlock();
                this.endBlock();
                return true;
              }
            }
            const sv = this.allocLocal(I64);
            const sp = this.allocLocal(I32);
            const slen = this.allocLocal(I32);
            this.emitValExpr(obj);
            this.lset(sv);
            this.lget(sv);
            this.i64(VERIN_TAG_MASK);
            this.op(OP_I64_AND);
            this.i64(VERIN_TAG_STR);
            this.op(OP_I64_EQ);
            this.enterIf(I32);
            this.lget(sv);
            this.op(OP_I32_WRAP_I64);
            this.ltee(sp);
            this.i32Load(4);
            this.ltee(slen);
            this.i32(k);
            this.op(OP_I32_GE_U);
            this.enterIf(I32);
            const endPtr = this.allocLocal(I32);
            this.lget(sp);
            this.i32Load(16);
            this.lget(slen);
            this.op(OP_I32_ADD);
            this.i32(k);
            this.op(OP_I32_SUB);
            this.lset(endPtr);
            this.emitInlineAsciiBytesEq(endPtr, 0, sufBytes);
            this.emitElse();
            this.i32(0);
            this.endBlock();
            this.emitElse();
            this.pushM(); this.lget(sv); this.emitValExpr(expr.args[0]);
            this.callImp("verin_str_ends", [I32, I64, I64], [I32]);
            this.endBlock();
            return true;
          }
        }
        if (expr.args[0].kind === "string" && expr.args[0].parts.length === 1 && expr.args[0].parts[0].kind === "text" && expr.args[0].parts[0].value.length === 1 && expr.args[0].parts[0].value.charCodeAt(0) < 128) {
          this.pushM(); this.emitValExpr(obj); this.i32(expr.args[0].parts[0].value.charCodeAt(0));
          this.callImp("verin_str_ends_byte", [I32, I64, I32], [I32]);
          return true;
        }
        this.pushM(); this.emitValExpr(obj); this.emitValExpr(expr.args[0]);
        this.callImp("verin_str_ends", [I32, I64, I64], [I32]);
        return true;
      }
      if (p === "matches" && expr.args.length === 1) {
        if (isWasmBetEnabled("wasm_inline_const_regex", true) && expr.args[0].kind === "str") {
          const pat = expr.args[0].value;
          const NUM_PATS: Record<string, number> = {
            "^[0-9]+$": 0,
            "^-?[0-9]+$": 1,
            "^[+-]?[0-9]+$": 2,
            "^(0|[1-9][0-9]*)$": 3,
            "^-?(0|[1-9][0-9]*)$": 4,
            "^-?(0|[1-9][0-9]*)\\.[0-9]+$": 5,
            "^-?(0|[1-9][0-9]*)(\\.[0-9]+)?$": 6,
            "^[+-]?[0-9]+\\.[0-9]+$": 7,
            "^[0-9]+(\\.[0-9]+)?$": 8,
          };
          const nk = NUM_PATS[pat];
          if (nk === 0) {
            // Direct inline WASM loop for ^[0-9]+$ (zero cross-instance call!)
            const sv = this.allocLocal(I64);
            const sp = this.allocLocal(I32);
            const dp = this.allocLocal(I32);
            const len = this.allocLocal(I32);
            const idx = this.allocLocal(I32);
            const res = this.allocLocal(I32);
            this.emitValExpr(obj); this.lset(sv);
            this.lget(sv); this.i64(VERIN_TAG_MASK); this.op(OP_I64_AND); this.i64(VERIN_TAG_STR); this.op(OP_I64_EQ);
            this.enterIf(I32);
            this.lget(sv); this.op(OP_I32_WRAP_I64); this.ltee(sp);
            this.i32Load(4); this.ltee(len);
            this.op(OP_I32_EQZ);
            this.enterIf(I32);
            this.i32(0);
            this.emitElse();
            this.lget(sp); this.i32Load(16); this.lset(dp);
            this.i32(0); this.lset(idx);
            this.i32(1); this.lset(res);
            this.enterBlock(VOID);
            this.enterLoop(VOID);
            this.lget(idx); this.lget(len); this.op(OP_I32_GE_U); this.brIf(1);
            this.lget(dp); this.lget(idx); this.op(OP_I32_ADD); this.u8Load(0); this.i32(48); this.op(OP_I32_SUB); this.i32(10); this.op(OP_I32_GE_U);
            this.enterIf(VOID);
            this.i32(0); this.lset(res); this.br(2);
            this.endBlock();
            this.lget(idx); this.i32(1); this.op(OP_I32_ADD); this.lset(idx);
            this.br(0);
            this.endBlock();
            this.endBlock();
            this.lget(res);
            this.endBlock();
            this.emitElse();
            this.pushM(); this.lget(sv); this.i32(0); this.callImp("verin_str_match_num", [I32, I64, I32], [I32]);
            this.endBlock();
            return true;
          }
          if (nk !== undefined) {
            this.pushM(); this.emitValExpr(obj); this.i32(nk);
            this.callImp("verin_str_match_num", [I32, I64, I32], [I32]);
            return true;
          }
        }
        this.pushM(); this.emitValExpr(obj); this.emitValExpr(expr.args[0]);
        this.callImp("verin_str_matches", [I32, I64, I64], [I32]);
        return true;
      }
      if (p === "eof" && expr.args.length === 0) {
        this.emitInlineCursorEofI32(obj);
        return true;
      }
      if (p === "eat" && expr.args.length === 1) {
        this.emitValExpr(obj); this.emitValExpr(expr.args[0]);
        this.callImp("verin_cursor_eat", [I64, I64], [I32]);
        return true;
      }
      if (p === "has" && expr.args.length === 1) {
        this.pushM(); this.emitValExpr(obj); this.emitValExpr(expr.args[0]);
        this.callImp("verin_val_has", [I32, I64, I64], [I32]);
        return true;
      }
      if (p === "test" && expr.args.length === 1) {
        this.emitBitsetTestInline(obj, expr.args[0]);
        return true;
      }
    }
    return false;
  }

  /** Inline `bs.set(i)` / `bs.clear(i)` on wasm32 VerinTypedBuf (len@4, data@20), pushing `bs` (I64). */
  private emitBitsetMutateInline(recv: Expr, idxExpr: Expr, isSet: boolean): void {
    const bv = this.allocLocal(I64);
    const idx = this.allocLocal(I32);
    const ptr = this.allocLocal(I32);
    const waddr = this.allocLocal(I32);
    this.emitValExpr(recv); this.lset(bv);
    this.emitI32Expr(idxExpr); this.lset(idx);
    this.lget(bv); this.i64(VERIN_TAG_MASK); this.op(OP_I64_AND); this.i64(VERIN_TAG_TBUF); this.op(OP_I64_EQ);
    this.enterIf(VOID);
    this.lget(bv); this.op(OP_I32_WRAP_I64); this.lset(ptr);
    this.lget(idx); this.lget(ptr); this.i32Load(4); this.op(OP_I32_LT_U);
    this.enterIf(VOID);
    this.lget(ptr); this.i32Load(20);
    this.lget(idx); this.i32(6); this.op(OP_I32_SHR_U); this.i32(3); this.op(OP_I32_SHL);
    this.op(OP_I32_ADD); this.ltee(waddr);
    this.lget(waddr); this.i64Load(0);
    this.i64(1n); this.lget(idx); this.op(OP_I64_EXTEND_I32_U); this.op(OP_I64_SHL);
    if (isSet) {
      this.op(OP_I64_OR);
    } else {
      this.i64(-1n); this.op(OP_I64_XOR); this.op(OP_I64_AND);
    }
    this.i64Store(0);
    this.endBlock();
    this.endBlock();
    this.lget(bv);
  }

  /** Inline `bs.test(i)` on wasm32 VerinTypedBuf (len@4, data@20), pushing i32 (0 or 1). */
  private emitBitsetTestInline(recv: Expr, idxExpr: Expr): void {
    const bv = this.allocLocal(I64);
    const idx = this.allocLocal(I32);
    const ptr = this.allocLocal(I32);
    const res = this.allocLocal(I32);
    this.emitValExpr(recv); this.lset(bv);
    this.emitI32Expr(idxExpr); this.lset(idx);
    this.i32(0); this.lset(res);
    this.lget(bv); this.i64(VERIN_TAG_MASK); this.op(OP_I64_AND); this.i64(VERIN_TAG_TBUF); this.op(OP_I64_EQ);
    this.enterIf(VOID);
    this.lget(bv); this.op(OP_I32_WRAP_I64); this.lset(ptr);
    this.lget(idx); this.lget(ptr); this.i32Load(4); this.op(OP_I32_LT_U);
    this.enterIf(VOID);
    this.lget(ptr); this.i32Load(20);
    this.lget(idx); this.i32(6); this.op(OP_I32_SHR_U); this.i32(3); this.op(OP_I32_SHL);
    this.op(OP_I32_ADD);
    this.i64Load(0);
    this.lget(idx); this.op(OP_I64_EXTEND_I32_U); this.op(OP_I64_SHR_U);
    this.op(OP_I32_WRAP_I64); this.i32(1); this.op(OP_I32_AND);
    this.lset(res);
    this.endBlock();
    this.endBlock();
    this.lget(res);
  }

  /** Returns 0 if not handled, 1 if signed i32, 2 if unsigned u32. */
  private tryEmitI32Call(expr: Extract<Expr, { kind: "call" }>): 0 | 1 | 2 {
    expr = this.normalizeCallExpr(expr);
    if (expr.callee.kind === "prop") {
      const p = expr.callee.prop;
      const obj = expr.callee.object;
      if (obj.kind === "ident" && obj.name === "f64" && expr.args.length === 1) {
        if (p === "bitsLo") {
          this.emitF64Expr(expr.args[0]);
          this.op(OP_I64_REINTERPRET_F64, OP_I32_WRAP_I64);
          return 2;
        }
        if (p === "bitsHi") {
          this.emitF64Expr(expr.args[0]);
          this.op(OP_I64_REINTERPRET_F64);
          this.i64(32n);
          this.op(OP_I64_SHR_U, OP_I32_WRAP_I64);
          return 2;
        }
      }
      const isMathNs = obj.kind === "ident" && obj.name === "math" && !this.locals.has("math") && !this.isDurableField("math");
      if (isMathNs && isWasmBetEnabled("wasm_math_bitwise_i32", true)) {
        if ((p === "bxor" || p === "band" || p === "bor" || p === "bshl" || p === "bshr" || p === "imul" || p === "uadd" || p === "rotl" || p === "rotr") && expr.args.length === 2) {
          this.emitI32Expr(expr.args[0]);
          this.emitI32Expr(expr.args[1]);
          if (p === "bxor") this.op(OP_I32_XOR);
          else if (p === "band") this.op(OP_I32_AND);
          else if (p === "bor") this.op(OP_I32_OR);
          else if (p === "imul") this.op(OP_I32_MUL);
          else if (p === "uadd") this.op(OP_I32_ADD);
          else if (p === "rotl") this.op(OP_I32_ROTL);
          else if (p === "rotr") this.op(OP_I32_ROTR);
          else if (p === "bshl") { this.i32(31); this.op(OP_I32_AND); this.op(OP_I32_SHL); }
          else { this.i32(31); this.op(OP_I32_AND); this.op(OP_I32_SHR_U); }
          return 2;
        }
        if (p === "bnot" && expr.args.length === 1) {
          this.emitI32Expr(expr.args[0]);
          this.i32(-1); this.op(OP_I32_XOR);
          return 2;
        }
      }
      if (obj.kind === "prop" && BIT_METHODS.has(`${obj.prop}.${p}`)) {
        return this.emitBitOpI32(obj.object, `${obj.prop}.${p}`, expr.args);
      }
      if (!isMathNs && BIT_METHODS.has(p)) {
        if (p === "xor" && !this.isNumeric(obj) && !(expr.args.length === 1 && this.isNumeric(expr.args[0]!))) {
          // Leave `bytes.xor(mask)` for typed-buffer / runtime dispatch
        } else {
          return this.emitBitOpI32(obj, p, expr.args);
        }
      }
      if ((p === "charCode" || p === "byte") && expr.args.length <= 1 && !(obj.kind === "prop" && (obj.prop === "push" || obj.prop === "peek" || obj.prop === "next"))) {
        this.emitStrByteI32(obj, expr.args[0]);
        return 1;
      }
      if ((p === "u32le" || p === "u16le" || p === "u32be" || p === "u16be") && expr.args.length === 1 && !(obj.kind === "prop" && (obj.prop === "push" || obj.prop === "write"))) {
        const targetObj = obj.kind === "prop" && obj.prop === "as" ? obj.object : obj;
        const bytes = p === "u32le" || p === "u32be" ? 4 : 2;
        const blit =
          targetObj.kind === "bytes_lit"
            ? this.pool.internSsBytesInfo(targetObj.hex)
            : targetObj.kind === "ident"
              ? this.localBytesLits.get(targetObj.name)
              : undefined;
        if (blit) {
          if (blit.byteLen < bytes) { this.i32(0); return 2; }
          const maxU32Bound = (ex: Expr): number | null => {
            if (ex.kind === "int" && Number.isInteger(ex.value) && ex.value >= 0 && ex.value <= 0x7fffffff) return ex.value;
            if (ex.kind === "binary" && ex.op === "+") {
              const ml = maxU32Bound(ex.left);
              const mr = maxU32Bound(ex.right);
              if (ml !== null && mr !== null && ml + mr <= 0x7fffffff) return ml + mr;
            }
            if (ex.kind === "call" && ex.callee.kind === "prop" && ex.args.length === 1 && ex.args[0].kind === "int") {
              const c = ex.args[0].value;
              const prop = ex.callee.prop;
              if ((prop === "and" || prop === "band") && c >= 0 && c <= 0x7fffffff) return c;
              if (prop === "u" && ex.callee.object.kind === "prop" && ex.callee.object.prop === "shr" && c >= 1 && c <= 31) {
                return 0xffffffff >>> c;
              }
              if ((prop === "shl" || prop === "bshl") && c >= 0 && c <= 31) {
                const mi = maxU32Bound(ex.callee.object);
                if (mi !== null && mi <= (0x7fffffff >>> c)) return mi << c;
              }
            }
            return null;
          };
          const argE = expr.args[0];
          const emitDirectLoad = (baseAddr: number) => {
            if (p === "u32le") {
              this.i32Load(baseAddr, 0);
            } else if (p === "u16le") {
              this.u16Load(baseAddr, 0);
            } else if (p === "u16be") {
              const v = this.allocLocal(I32);
              this.u16Load(baseAddr, 0); this.ltee(v);
              this.i32(255); this.op(OP_I32_AND); this.i32(8); this.op(OP_I32_SHL);
              this.lget(v); this.i32(8); this.op(OP_I32_SHR_U, OP_I32_OR);
            } else {
              const v = this.allocLocal(I32);
              this.i32Load(baseAddr, 0); this.ltee(v);
              this.i32(255); this.op(OP_I32_AND); this.i32(24); this.op(OP_I32_SHL);
              this.lget(v); this.i32(0xff00); this.op(OP_I32_AND); this.i32(8); this.op(OP_I32_SHL, OP_I32_OR);
              this.lget(v); this.i32(8); this.op(OP_I32_SHR_U); this.i32(0xff00); this.op(OP_I32_AND, OP_I32_OR);
              this.lget(v); this.i32(24); this.op(OP_I32_SHR_U, OP_I32_OR);
            }
          };
          const staticMax = maxU32Bound(argE);
          if (staticMax !== null && staticMax <= blit.byteLen - bytes) {
            if (argE.kind === "binary" && argE.op === "+" && argE.left.kind === "int" && argE.left.value >= 0) {
              this.emitI32Expr(argE.right);
              emitDirectLoad(blit.dataPtr + argE.left.value);
              return 2;
            }
            this.emitI32Expr(argE);
            emitDirectLoad(blit.dataPtr);
            return 2;
          }
          const off = this.allocLocal(I32);
          this.emitI32Expr(argE); this.ltee(off);
          this.i32(blit.byteLen - bytes); this.op(OP_I32_LE_U);
          this.enterIf(I32);
          this.lget(off);
          emitDirectLoad(blit.dataPtr);
          this.emitElse();
          this.i32(0);
          this.endBlock();
          return 2;
        }
        const rv = this.allocLocal(I64);
        const off = this.allocLocal(I32);
        this.emitValExpr(targetObj); this.lset(rv);
        this.emitI32Expr(expr.args[0]); this.lset(off);
        this.lget(rv); this.i64(VERIN_TAG_MASK); this.op(OP_I64_AND); this.i64(VERIN_TAG_TBUF); this.op(OP_I64_EQ);
        this.enterIf(I32);
        const ptr = this.allocLocal(I32);
        const len = this.allocLocal(I32);
        this.lget(rv); this.op(OP_I32_WRAP_I64); this.ltee(ptr);
        this.i32Load(4); this.ltee(len);
        this.i32(bytes); this.op(OP_I32_GE_U);
        this.enterIf(I32);
        this.lget(off); this.lget(len); this.i32(bytes); this.op(OP_I32_SUB, OP_I32_LE_U);
        this.enterIf(I32);
        this.lget(ptr); this.i32Load(20); this.lget(off); this.op(OP_I32_ADD);
        if (p === "u32le") {
          this.i32Load(0, 0);
        } else if (p === "u16le") {
          this.u16Load(0, 0);
        } else if (p === "u16be") {
          const v = this.allocLocal(I32);
          this.u16Load(0, 0); this.ltee(v);
          this.i32(255); this.op(OP_I32_AND); this.i32(8); this.op(OP_I32_SHL);
          this.lget(v); this.i32(8); this.op(OP_I32_SHR_U, OP_I32_OR);
        } else {
          const v = this.allocLocal(I32);
          this.i32Load(0, 0); this.ltee(v);
          this.i32(255); this.op(OP_I32_AND); this.i32(24); this.op(OP_I32_SHL);
          this.lget(v); this.i32(0xff00); this.op(OP_I32_AND); this.i32(8); this.op(OP_I32_SHL, OP_I32_OR);
          this.lget(v); this.i32(8); this.op(OP_I32_SHR_U); this.i32(0xff00); this.op(OP_I32_AND, OP_I32_OR);
          this.lget(v); this.i32(24); this.op(OP_I32_SHR_U, OP_I32_OR);
        }
        this.emitElse();
        this.i32(0);
        this.endBlock();
        this.emitElse();
        this.i32(0);
        this.endBlock();
        this.emitElse();
        this.lget(rv); this.i32(ENDIAN_MODES[p]); this.lget(off);
        this.callImp("verin_bytes_read_endian", [I64, I32, I32], [F64]);
        this.op(OP_I32_TRUNC_F64_U);
        this.endBlock();
        return 2;
      }
      if ((p === "indexOf" || p === "find") && (expr.args.length === 1 || expr.args.length === 2)) {
        if (expr.args[0].kind === "string" && expr.args[0].parts.length === 1 && expr.args[0].parts[0].kind === "text" && expr.args[0].parts[0].value.length === 1 && expr.args[0].parts[0].value.charCodeAt(0) < 128) {
          this.pushM(); this.emitValExpr(obj);
          this.i32(expr.args[0].parts[0].value.charCodeAt(0));
          if (expr.args.length === 2) this.emitI32Expr(expr.args[1]); else this.i32(0);
          this.callImp("verin_str_index_of_byte", [I32, I64, I32, I32], [I32]);
          return 1;
        }
        this.pushM(); this.emitValExpr(obj); this.emitValExpr(expr.args[0]);
        if (expr.args.length === 2) this.emitI32Expr(expr.args[1]); else this.i32(0);
        this.callImp("verin_str_index_of", [I32, I64, I64, I32], [I32]);
        return 1;
      }
      if (p === "remaining" && expr.args.length === 0) {
        this.emitInlineCursorRemI32(obj);
        return 1;
      }
      if (obj.kind === "prop" && p === "byte" && (obj.prop === "peek" || obj.prop === "next") && expr.args.length === 0) {
        this.emitInlineCursorByteI32(obj.object, obj.prop === "next");
        return 1;
      }
      if (obj.kind === "prop" && obj.prop === "skip" && p === "ws" && expr.args.length === 0) {
        this.emitValExpr(obj.object);
        this.callImp("verin_cursor_skip_ws", [I64], [I32]);
        return 1;
      }
      if (obj.kind === "prop" && obj.prop === "skip" && p === "until" && expr.args.length === 1) {
        this.emitValExpr(obj.object); this.emitI32Expr(expr.args[0]);
        this.callImp("verin_cursor_skip_until", [I64, I32], [I32]);
        return 1;
      }
      if (p === "count" && expr.args.length === 0) {
        this.emitValExpr(obj);
        this.callImp("verin_val_count0", [I64], [I32]);
        return 1;
      }
      if (obj.kind === "prop" && obj.prop === "first" && (p === "one" || p === "zero") && expr.args.length === 0) {
        this.emitValExpr(obj.object);
        this.callImp(p === "one" ? "verin_bitset_first_one" : "verin_bitset_first_zero", [I64], [I32]);
        return 1;
      }
    }
    return 0;
  }

  private tryEmitF64Call(expr: Extract<Expr, { kind: "call" }>): boolean {
    expr = this.normalizeCallExpr(expr);
    const i32Kind = this.tryEmitI32Call(expr);
    if (i32Kind !== 0) {
      this.op(i32Kind === 2 ? OP_F64_CONVERT_I32_U : OP_F64_CONVERT_I32_S);
      return true;
    }
    if (expr.callee.kind === "ident") {
      const name = expr.callee.name;
      if (name === "len" && expr.args.length === 1) {
        this.emitStrValLenI32(expr.args[0]);
        this.op(OP_F64_CONVERT_I32_S);
        return true;
      }
      if (name === "int" && expr.args.length === 1) {
        if (this.isNumeric(expr.args[0])) {
          this.emitF64Expr(expr.args[0]);
          this.op(OP_F64_TRUNC);
          return true;
        }
        this.emitValExpr(expr.args[0]);
        this.callImp("verin_to_int", [I64], [F64]);
        return true;
      }
      if ((name === "float" || name === "f64" || name === "f32") && expr.args.length === 1) {
        this.emitF64Expr(expr.args[0]);
        return true;
      }
      if (SCALAR_NUM_TYPES.has(name) && expr.args.length === 1) {
        this.emitF64Expr(expr.args[0]);
        if (name === "u8") { this.f64ToI32(); this.i32(0xff); this.op(OP_I32_AND); this.op(OP_F64_CONVERT_I32_U); }
        else if (name === "u16") { this.f64ToI32(); this.i32(0xffff); this.op(OP_I32_AND); this.op(OP_F64_CONVERT_I32_U); }
        else if (name === "u32") { this.f64ToI32(); this.op(OP_F64_CONVERT_I32_U); }
        else if (name === "i32") { this.f64ToI32(); this.op(OP_F64_CONVERT_I32_S); }
        else if (name === "i8") { this.f64ToI32(); this.i32(24); this.op(OP_I32_SHL); this.i32(24); this.op(OP_I32_SHR_S); this.op(OP_F64_CONVERT_I32_S); }
        else if (name === "i16") { this.f64ToI32(); this.i32(16); this.op(OP_I32_SHL); this.i32(16); this.op(OP_I32_SHR_S); this.op(OP_F64_CONVERT_I32_S); }
        else { this.op(OP_F64_TRUNC); }
        return true;
      }
      const fn = this.userFns.get(name);
      if (fn && fn.retAbi === "f64") {
        this.emitUserFnCall(fn, expr.args);
        return true;
      }
      if (fn && fn.retAbi === "i64") {
        this.emitUserFnCall(fn, expr.args);
        this.op(OP_F64_CONVERT_I64_S);
        return true;
      }
      const vw = this.viewDefIdxs.get(name);
      if (vw && vw.retAbi === "f64") {
        this.emitViewCall(vw, expr.args);
        return true;
      }
    }
    if (expr.callee.kind === "prop") {
      const p = expr.callee.prop;
      const obj = expr.callee.object;
      if (obj.kind === "ident" && obj.name === "f64") {
        if (p === "toBits" && expr.args.length === 1) {
          this.emitF64Expr(expr.args[0]);
          this.op(OP_I64_REINTERPRET_F64, OP_F64_CONVERT_I64_S);
          return true;
        }
        if (p === "fromBits" && expr.args.length === 1) {
          this.emitI64Expr(expr.args[0]);
          this.op(OP_F64_REINTERPRET_I64);
          return true;
        }
        if (p === "bitsLo" && expr.args.length === 1) {
          this.emitF64Expr(expr.args[0]);
          this.op(OP_I64_REINTERPRET_F64, OP_I32_WRAP_I64, OP_F64_CONVERT_I32_U);
          return true;
        }
        if (p === "bitsHi" && expr.args.length === 1) {
          this.emitF64Expr(expr.args[0]);
          this.op(OP_I64_REINTERPRET_F64);
          this.i64(32n);
          this.op(OP_I64_SHR_U, OP_I32_WRAP_I64, OP_F64_CONVERT_I32_U);
          return true;
        }
        if (p === "fromHalves" && expr.args.length === 2) {
          this.emitI32Expr(expr.args[1]);
          this.op(OP_I64_EXTEND_I32_U);
          this.i64(32n);
          this.op(OP_I64_SHL);
          this.emitI32Expr(expr.args[0]);
          this.op(OP_I64_EXTEND_I32_U, OP_I64_OR, OP_F64_REINTERPRET_I64);
          return true;
        }
      }
      if (obj.kind === "ident" && obj.name === "math") {
        if ((p === "bxor" || p === "band" || p === "bor" || p === "bshl" || p === "bshr" || p === "imul" || p === "uadd" || p === "rotl" || p === "rotr") && expr.args.length === 2) {
          this.emitF64Expr(expr.args[0]); this.f64ToI32();
          this.emitF64Expr(expr.args[1]); this.f64ToI32();
          if (p === "bxor") this.op(OP_I32_XOR);
          else if (p === "band") this.op(OP_I32_AND);
          else if (p === "bor") this.op(OP_I32_OR);
          else if (p === "imul") this.op(OP_I32_MUL);
          else if (p === "uadd") this.op(OP_I32_ADD);
          else if (p === "rotl") this.op(OP_I32_ROTL);
          else if (p === "rotr") this.op(OP_I32_ROTR);
          else if (p === "bshl") { this.i32(31); this.op(OP_I32_AND); this.op(OP_I32_SHL); }
          else { this.i32(31); this.op(OP_I32_AND); this.op(OP_I32_SHR_U); }
          this.op(OP_F64_CONVERT_I32_U);
          return true;
        }
        if (p === "bnot" && expr.args.length === 1) {
          this.emitF64Expr(expr.args[0]); this.f64ToI32();
          this.i32(-1); this.op(OP_I32_XOR);
          this.op(OP_F64_CONVERT_I32_U);
          return true;
        }
        if (p === "abs" && expr.args.length === 1) { this.emitF64Expr(expr.args[0]); this.op(OP_F64_ABS); return true; }
        if (p === "floor" && expr.args.length === 1) { this.emitF64Expr(expr.args[0]); this.op(OP_F64_FLOOR); return true; }
        if (p === "ceil" && expr.args.length === 1) { this.emitF64Expr(expr.args[0]); this.op(OP_F64_CEIL); return true; }
        if (p === "trunc" && expr.args.length === 1) { this.emitF64Expr(expr.args[0]); this.op(OP_F64_TRUNC); return true; }
        if (p === "sqrt" && expr.args.length === 1) { this.emitF64Expr(expr.args[0]); this.op(OP_F64_SQRT); return true; }
        if (p === "round" && expr.args.length === 1) { this.emitF64Expr(expr.args[0]); this.f64(0.5); this.op(OP_F64_ADD); this.op(OP_F64_FLOOR); return true; }
        if (p === "min" && expr.args.length >= 2) {
          this.emitF64Expr(expr.args[0]);
          for (let i = 1; i < expr.args.length; i++) { this.emitF64Expr(expr.args[i]); this.op(OP_F64_MIN); }
          return true;
        }
        if (p === "max" && expr.args.length >= 2) {
          this.emitF64Expr(expr.args[0]);
          for (let i = 1; i < expr.args.length; i++) { this.emitF64Expr(expr.args[i]); this.op(OP_F64_MAX); }
          return true;
        }
        if (p === "pow" && expr.args.length === 2) { this.emitF64Expr(expr.args[0]); this.emitF64Expr(expr.args[1]); this.callImp("pow", [F64, F64], [F64]); return true; }
      }
      if (obj.kind === "prop" && obj.prop === "as" && p in ENDIAN_MODES && expr.args.length === 1) {
        this.emitValExpr(obj.object); this.i32(ENDIAN_MODES[p]); this.emitI32Expr(expr.args[0]);
        this.callImp("verin_bytes_read_endian", [I64, I32, I32], [F64]);
        return true;
      }
      if (obj.kind === "prop" && obj.prop === "utf8" && (p === "at" || p === "len") && expr.args.length === 1) {
        this.emitValExpr(obj.object); this.emitI32Expr(expr.args[0]);
        this.callImp(p === "at" ? "verin_bytes_utf8_at" : "verin_bytes_utf8_len", [I64, I32], [I32]);
        this.op(OP_F64_CONVERT_I32_S);
        return true;
      }
      if (p in ENDIAN_MODES && expr.args.length === 1 && !(obj.kind === "prop" && (obj.prop === "push" || obj.prop === "write"))) {
        this.emitValExpr(obj); this.i32(ENDIAN_MODES[p]); this.emitI32Expr(expr.args[0]);
        this.callImp("verin_bytes_read_endian", [I64, I32, I32], [F64]);
        return true;
      }
    }
    return false;
  }

  private emitUserFnCall(fn: UserFnSig, args: Expr[]): void {
    // Handle `var` mutable parameters via temporary scratch stack slots
    const mutFixups: Array<{ argName: string; slotAddr: number }> = [];
    const savedSp = this.allocLocal(I32);
    const hasMut = fn.paramAbis.includes("mutptr");
    if (hasMut) {
      if (args.length > 1) {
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
        for (let i = 0; i < fn.params.length; i++) {
          if (fn.paramAbis[i] === "mutptr" && args[i]?.kind === "ident") {
            const mname = (args[i] as Extract<Expr, { kind: "ident" }>).name;
            let aliased = false;
            for (let j = 0; j < args.length; j++) {
              if (j !== i && exprRefsName(args[j], mname)) { aliased = true; break; }
            }
            if (aliased) {
              const mv = this.allocLocal(I64);
              this.emitValExpr(args[i]!); this.lset(mv);
              this.emitFreezeStructLocal(mv);
            }
          }
        }
      }
      this.gget(this.spGlobalIdx);
      this.lset(savedSp);
    }

    this.pushM();
    for (let i = 0; i < fn.params.length; i++) {
      const abi = fn.paramAbis[i];
      const arg = i < args.length ? args[i] : fn.params[i].defaultExpr;
      if (abi === "mutptr") {
        // Allocate 8 bytes on scratch stack
        const slotAddr = this.allocLocal(I32);
        this.gget(this.spGlobalIdx);
        this.ltee(slotAddr);
        this.i32(8);
        this.op(OP_I32_ADD);
        this.gset(this.spGlobalIdx);
        // Store initial value
        this.lget(slotAddr);
        if (arg) this.emitValExpr(arg); else this.i64(VERIN_NULL);
        this.i64Store(0);
        // Pass pointer
        this.lget(slotAddr);
        if (arg && arg.kind === "ident") mutFixups.push({ argName: arg.name, slotAddr });
      } else if (abi.startsWith("simd:")) {
        const st = abi.slice(5);
        const k = getSimdChunkCount(st);
        if (arg) {
          const slots = this.simdEmitter.emitSimdToLocals(arg, st);
          for (const s of slots) this.lget(s);
        } else {
          for (let c = 0; c < k; c++) this.v128Zero();
        }
      } else if (abi === "f64") {
        if (arg) this.emitF64Expr(arg); else this.f64(0);
      } else if (abi === "i64") {
        if (arg) this.emitI64Expr(arg); else this.i64(0n);
      } else if (abi === "bool") {
        if (arg) this.emitBoolExpr(arg); else this.i32(0);
      } else {
        if (arg) this.emitValExpr(arg); else this.i64(VERIN_NULL);
      }
    }
    this.callDef(fn.defIdx);

    if (hasMut) {
      // Save return value, copy back mutated args, restore SP
      const retTy = fn.retAbi === "f64" ? F64 : fn.retAbi === "bool" ? I32 : I64;
      const retTmp = this.allocLocal(retTy);
      this.lset(retTmp);
      for (const mf of mutFixups) {
        const loc = this.locals.get(mf.argName);
        if (loc) {
          if (loc.kind === "f64") {
            this.lget(mf.slotAddr); this.i64Load(0); this.unboxF64OnStack(); this.lset(loc.slot);
          } else if (loc.kind === "mutptr") {
            this.lget(loc.slot); this.lget(mf.slotAddr); this.i64Load(0); this.i64Store(0);
          } else {
            this.lget(mf.slotAddr); this.i64Load(0); this.lset(loc.slot);
          }
        } else {
          const df = this.lookupDurableField(mf.argName);
          if (df) {
            if (df.irType === "f64") {
              this.pushM(); this.lget(mf.slotAddr); this.i64Load(0); this.unboxF64OnStack(); this.f64Store(this.fieldOff(df));
            } else {
              this.pushM(); this.pushM(); this.i32(this.fieldOff(df)); this.op(OP_I32_ADD);
              this.lget(mf.slotAddr); this.i64Load(0);
              this.callImp("verin_store_durable", [I32, I32, I64], []);
            }
          }
        }
      }
      this.lget(savedSp);
      this.gset(this.spGlobalIdx);
      this.lget(retTmp);
    }
  }

  private emitViewCall(
    vw: { defIdx: number; paramAbis: ValAbi[]; retAbi: "f64" | "bool" | "val"; view: ViewDecl },
    args: Expr[],
  ): void {
    this.pushM();
    for (let i = 0; i < vw.view.params.length; i++) {
      const abi = vw.paramAbis[i];
      const arg = i < args.length ? args[i] : vw.view.params[i].defaultExpr;
      if (abi === "f64") {
        if (arg) this.emitF64Expr(arg); else this.f64(0);
      } else if (abi === "bool") {
        if (arg) this.emitBoolExpr(arg); else this.i32(0);
      } else {
        if (arg) this.emitValExpr(arg); else this.i64(VERIN_NULL);
      }
    }
    this.callDef(vw.defIdx);
  }

  private emitArgsList(args: Expr[]): void {
    const lv = this.allocLocal(I64);
    this.pushM();
    this.callImp("verin_list_new", [I32], [I64]);
    this.lset(lv);
    for (const a of args) {
      if (a.kind === "spread") {
        this.pushM(); this.lget(lv); this.emitValExpr(a.expr);
        this.callImp("verin_list_extend", [I32, I64, I64], [I64]);
        this.op(OP_DROP);
      } else {
        this.pushM(); this.lget(lv); this.emitValExpr(a);
        this.callImp("verin_list_push", [I32, I64, I64], [I64]);
        this.op(OP_DROP);
      }
    }
    this.lget(lv);
  }

  emitValExpr(expr: Expr): void {
    const simdScalar = isSimdScalarResultExpr(expr, this.simdEnv, this.fnRetSimd);
    if (simdScalar === "num") {
      this.simdEmitter.tryEmitScalarF64(expr);
      this.boxF64OnStack();
      return;
    }
    if (simdScalar === "bool") {
      const bTmp = this.allocLocal(I32);
      this.simdEmitter.tryEmitScalarBool(expr);
      this.lset(bTmp);
      this.emitBoxBool(bTmp);
      return;
    }
    if (isSimdVoidExpr(expr, this.simdEnv, this.fnRetSimd)) {
      this.simdEmitter.tryEmitVoidStore(expr);
      this.i64(VERIN_NULL);
      return;
    }
    switch (expr.kind) {
      case "int":
      case "float":
        this.f64(expr.value);
        this.op(OP_I64_REINTERPRET_F64);
        return;
      case "bool":
        this.i64(expr.value ? VERIN_TRUE : VERIN_FALSE);
        return;
      case "null":
        this.i64(VERIN_NULL);
        return;
      case "bytes":
      case "raw":
        this.emitStrConstVal(expr.value);
        return;
      case "bytes_lit": {
        const addr = this.pool.internSsBytes(expr.hex);
        this.i64(VERIN_TAG_TBUF | BigInt(addr));
        return;
      }
      case "string": {
        if (expr.parts.length === 0) { this.emitStrConstVal(""); return; }
        if (expr.parts.length === 1 && expr.parts[0].kind === "text") {
          this.emitStrConstVal(expr.parts[0].value);
          return;
        }
        const acc = this.allocLocal(I64);
        const first = expr.parts[0];
        if (first.kind === "text") this.emitStrConstVal(first.value);
        else { this.pushM(); this.emitValExpr(first.expr); this.callImp("verin_to_str", [I32, I64], [I64]); }
        this.lset(acc);
        for (let i = 1; i < expr.parts.length; i++) {
          const pt = expr.parts[i];
          this.pushM();
          this.lget(acc);
          if (pt.kind === "text") this.emitStrConstVal(pt.value);
          else { this.pushM(); this.emitValExpr(pt.expr); this.callImp("verin_to_str", [I32, I64], [I64]); }
          this.callImp("verin_str_concat", [I32, I64, I64], [I64]);
          this.lset(acc);
        }
        this.lget(acc);
        return;
      }
      case "ident": {
        const sb = this.localStrBuilders.get(expr.name);
        if (sb) {
          this.pushM();
          this.lget(sb.ptrSlot);
          this.lget(sb.lenSlot);
          this.lget(sb.ascSlot);
          this.callImp("verin_sbuf_finish", [I32, I32, I32, I32], [I64]);
          return;
        }
        const loc = this.locals.get(expr.name);
        if (loc) {
          if (loc.kind === "f64") { this.lget(loc.slot); this.boxF64OnStack(); return; }
          if (loc.kind === "u32") { this.lget(loc.slot); this.op(OP_F64_CONVERT_I32_U); this.op(OP_I64_REINTERPRET_F64); return; }
          if (loc.kind === "i64") { this.lget(loc.slot); this.op(OP_F64_CONVERT_I64_S); this.op(OP_I64_REINTERPRET_F64); return; }
          if (loc.kind === "i1") { this.emitBoxBool(loc.slot); return; }
          if (loc.kind === "mutptr") { this.lget(loc.slot); this.i64Load(0); return; }
          this.lget(loc.slot); return;
        }
        const f = this.lookupDurableField(expr.name);
        if (f) {
          this.pushM();
          if (f.irType === "f64") { this.f64Load(this.fieldOff(f)); this.boxF64OnStack(); return; }
          this.i64Load(this.fieldOff(f));
          return;
        }
        // Zero-arg view identifier reference!
        const vw = this.viewDefIdxs.get(expr.name);
        if (vw && vw.view.params.length === 0) {
          this.emitViewCall(vw, []);
          if (vw.retAbi === "f64") this.boxF64OnStack();
          else if (vw.retAbi === "bool") { const c = this.allocLocal(I32); this.lset(c); this.emitBoxBool(c); }
          return;
        }
        this.i64(VERIN_NULL);
        return;
      }
      case "subject":
        if (this.f64PipeSubjects.length > 0) {
          this.lget(this.f64PipeSubjects[this.f64PipeSubjects.length - 1]);
          this.boxF64OnStack();
          return;
        }
        this.pushM();
        this.i64Load(HDR_SUBJECT);
        return;
      case "subject_prop": {
        const ss = this.pool.internSsStr(expr.prop);
        this.pushM();
        this.pushM();
        this.i64Load(HDR_SUBJECT);
        this.i32(ss.sstrAddr);
        this.callImp("verin_get_prop_sstr", [I32, I64, I32], [I64]);
        return;
      }
      case "list":
      case "tuple": {
        this.emitArgsList(expr.items);
        return;
      }
      case "record": {
        const rv = this.allocLocal(I64);
        this.pushM();
        if (expr.entries.length > 4) {
          let cap = 8;
          while (cap < expr.entries.length * 2) cap <<= 1;
          this.i32(cap);
          this.callImp("verin_rec_new_cap", [I32, I32], [I64]);
        } else {
          this.callImp("verin_rec_new", [I32], [I64]);
        }
        this.lset(rv);
        for (const en of expr.entries) {
          if (en.spread) {
            this.pushM(); this.lget(rv); this.emitValExpr(en.value);
            this.callImp("verin_rec_merge", [I32, I64, I64], [I64]);
            this.lset(rv);
          } else {
            const ss = this.pool.internSsStr(en.key);
            this.pushM(); this.lget(rv); this.i32(ss.sstrAddr); this.emitValExpr(en.value);
            this.callImp("verin_rec_set_sstr", [I32, I64, I32, I64], [I64]);
            this.lset(rv);
          }
        }
        this.lget(rv);
        return;
      }
      case "struct_lit": {
        const st = this.structs.get(expr.structName);
        if (!st) { this.i64(VERIN_NULL); return; }
        const sv = this.allocLocal(I64);
        this.pushM(); this.i32(st.descAddr);
        this.callImp("verin_struct_new", [I32, I32], [I64]);
        this.lset(sv);
        const provided = new Map(expr.entries.map((e) => [e.key, e.value]));
        const ptrLoc = this.allocLocal(I32);
        this.lget(sv); this.op(OP_I32_WRAP_I64); this.lset(ptrLoc);
        for (const f of st.fields) {
          const ve = provided.get(f.name) ?? f.defaultExpr;
          if (ve) {
            const fv = this.allocLocal(I64);
            this.emitValExpr(ve); this.lset(fv);
            if (!this.isFreshNonAliasingExpr(ve)) this.emitFreezeStructLocal(fv);
            this.lget(ptrLoc); this.lget(fv);
          } else {
            this.lget(ptrLoc); this.i64(VERIN_NULL);
          }
          this.i64Store(16 + f.idx * 8);
        }
        this.lget(sv);
        return;
      }
      case "struct_with": {
        const baseStName = this.inferStructType(expr.base);
        const baseSt = baseStName ? this.structs.get(baseStName) : undefined;
        if (baseSt) {
          const sv = this.allocLocal(I64);
          const ptrLoc = this.allocLocal(I32);
          this.pushM(); this.emitValExpr(expr.base);
          this.callImp("verin_struct_clone", [I32, I64], [I64]);
          this.ltee(sv); this.op(OP_I32_WRAP_I64); this.lset(ptrLoc);
          for (const en of expr.entries) {
            const fIdx = baseSt.fieldIdx.get(en.key);
            if (fIdx === undefined) continue;
            const fv = this.allocLocal(I64);
            this.emitValExpr(en.value); this.lset(fv);
            if (!this.isFreshNonAliasingExpr(en.value)) this.emitFreezeStructLocal(fv);
            this.lget(ptrLoc); this.lget(fv);
            this.i64Store(16 + fIdx * 8);
          }
          this.lget(sv);
          return;
        }
        const sv = this.allocLocal(I64);
        this.pushM(); this.emitValExpr(expr.base);
        this.callImp("verin_with_clone", [I32, I64], [I64]);
        this.lset(sv);
        for (const en of expr.entries) {
          const ss = this.pool.internSsStr(en.key);
          this.pushM(); this.lget(sv); this.i32(ss.sstrAddr); this.emitValExpr(en.value);
          this.callImp("verin_with_set_sstr", [I32, I64, I32, I64], [I64]);
          this.lset(sv);
        }
        this.lget(sv);
        return;
      }
      case "typed_array": {
        if (expr.soa && this.structs.has(expr.elemType)) {
          // Bet 154: Columnar SoA layout — VerinStruct holding one contiguous VerinTypedBuf per field!
          const st = this.structs.get(expr.elemType)!;
          const lenL = this.allocLocal(I32);
          const capL = this.allocLocal(I32);
          if (expr.sizeExpr) this.emitI32Expr(expr.sizeExpr); else this.i32(0);
          this.lset(lenL);
          if (expr.capExpr) this.emitI32Expr(expr.capExpr);
          else if (expr.sizeExpr) this.lget(lenL);
          else this.i32(16);
          this.lset(capL);
          const sv = this.allocLocal(I64);
          const ptrLoc = this.allocLocal(I32);
          this.pushM(); this.i32(st.descAddr);
          this.callImp("verin_struct_new", [I32, I32], [I64]);
          this.ltee(sv); this.op(OP_I32_WRAP_I64); this.lset(ptrLoc);
          for (const f of st.fields) {
            const fBase = f.typeName.replace(/\?$/, "").trim();
            const fKind = ELEM_KIND_BY_NAME[fBase] ?? 11;
            this.lget(ptrLoc);
            this.pushM(); this.i32(fKind); this.lget(lenL); this.lget(capL); this.i32(0); this.i64(VERIN_NULL);
            this.callImp("verin_tbuf_new", [I32, I32, I32, I32, I32, I64], [I64]);
            this.i64Store(16 + f.idx * 8);
          }
          this.lget(sv);
          return;
        }
        const ek = ELEM_KIND_BY_NAME[expr.elemType] ?? 11;
        this.pushM();
        this.i32(ek);
        if (expr.sizeExpr) this.emitI32Expr(expr.sizeExpr); else this.i32(0);
        if (expr.capExpr) this.emitI32Expr(expr.capExpr);
        else if (expr.sizeExpr) this.emitI32Expr(expr.sizeExpr);
        else this.i32(16);
        if (expr.fillExpr) {
          this.i32(1);
          this.emitValExpr(expr.fillExpr);
        } else {
          this.i32(0);
          this.i64(VERIN_NULL);
        }
        this.callImp("verin_tbuf_new", [I32, I32, I32, I32, I32, I64], [I64]);
        return;
      }
      case "prop": {
        if (expr.object.kind === "ident") {
          const ev = this.enumValues.get(expr.object.name);
          if (ev && ev.has(expr.prop)) {
            this.f64(ev.get(expr.prop)!);
            this.op(OP_I64_REINTERPRET_F64);
            return;
          }
        }
        if (expr.prop === "len" || expr.prop === "byteLen") {
          this.emitStrValLenI32(expr.object);
          this.op(OP_F64_CONVERT_I32_S);
          this.op(OP_I64_REINTERPRET_F64);
          return;
        }
        const soaCol = this.resolveSoaCol(expr);
        if (soaCol) {
          this.emitValExpr(expr.object);
          this.op(OP_I32_WRAP_I64);
          this.i64Load(16 + soaCol.fieldIdx * 8);
          return;
        }
        const ss = this.pool.internSsStr(expr.prop);
        this.pushM(); this.emitValExpr(expr.object); this.i32(ss.sstrAddr);
        this.callImp("verin_get_prop_sstr", [I32, I64, I32], [I64]);
        return;
      }
      case "index": {
        if (expr.index.kind === "range") {
          this.pushM();
          this.emitValExpr(expr.object);
          this.emitI32Expr(expr.index.start);
          this.emitI32Expr(expr.index.end);
          if (expr.index.inclusive) { this.i32(1); this.op(OP_I32_ADD); }
          this.callImp("verin_str_slice3", [I32, I64, I32, I32], [I64]);
          return;
        }
        const soaRowType = this.resolveSoaExprType(expr.object);
        if (soaRowType) {
          const st = this.structs.get(soaRowType)!;
          const soaP = this.allocLocal(I32);
          const idxL = this.allocLocal(I32);
          const rowV = this.allocLocal(I64);
          const rowP = this.allocLocal(I32);
          this.emitValExpr(expr.object); this.op(OP_I32_WRAP_I64); this.lset(soaP);
          this.emitI32Expr(expr.index); this.lset(idxL);
          this.pushM(); this.i32(st.descAddr);
          this.callImp("verin_struct_new", [I32, I32], [I64]);
          this.ltee(rowV); this.op(OP_I32_WRAP_I64); this.lset(rowP);
          for (const f of st.fields) {
            this.lget(rowP);
            this.pushM();
            this.lget(soaP); this.i64Load(16 + f.idx * 8);
            this.lget(idxL);
            this.callImp("verin_tbuf_get_i32", [I32, I64, I32], [I64]);
            this.i64Store(16 + f.idx * 8);
          }
          this.lget(rowV);
          return;
        }
        if (
          expr.object.kind === "ident" &&
          (this.localNumArrays.has(expr.object.name) || this.ir.durableNumArrays.has(expr.object.name))
        ) {
          this.emitF64Expr(expr);
          this.boxF64OnStack();
          return;
        }
        if (this.isNumeric(expr.index)) {
          // Fast zero-call inline VerinList[i] load!
          const ov = this.allocLocal(I64);
          const idx = this.allocLocal(I32);
          const ptr = this.allocLocal(I32);
          this.emitValExpr(expr.object); this.lset(ov);
          this.emitI32Expr(expr.index); this.lset(idx);
          this.lget(ov); this.i64(VERIN_TAG_MASK); this.op(OP_I64_AND); this.i64(VERIN_TAG_LIST); this.op(OP_I64_EQ);
          this.enterIf(I64);
          this.lget(ov); this.op(OP_I32_WRAP_I64); this.lset(ptr);
          this.lget(idx); this.lget(ptr); this.i32Load(4); this.op(OP_I32_LT_U);
          this.enterIf(I64);
          this.lget(ptr); this.i32Load(16); this.lget(idx); this.i32(3); this.op(OP_I32_SHL); this.op(OP_I32_ADD);
          this.i64Load(0);
          this.emitElse();
          this.pushM(); this.lget(ov); this.lget(idx);
          this.callImp("verin_get_index_i32", [I32, I64, I32], [I64]);
          this.endBlock();
          this.emitElse();
          this.pushM(); this.lget(ov); this.lget(idx);
          this.callImp("verin_get_index_i32", [I32, I64, I32], [I64]);
          this.endBlock();
          return;
        }
        this.pushM(); this.emitValExpr(expr.object); this.emitValExpr(expr.index);
        this.callImp("verin_get_index", [I32, I64, I64], [I64]);
        return;
      }
      case "inline_wasm": {
        this.emitInlineWasmRaw(expr, false);
        return;
      }
      case "unary": {
        if (expr.op === "!") {
          const c = this.allocLocal(I32);
          this.emitBoolExpr(expr.expr);
          this.op(OP_I32_EQZ);
          this.lset(c);
          this.emitBoxBool(c);
          return;
        }
        this.emitF64Expr(expr.expr);
        this.op(OP_F64_NEG);
        this.boxF64OnStack();
        return;
      }
      case "binary": {
        if (expr.op === "??") {
          const lv = this.allocLocal(I64);
          this.emitValExpr(expr.left);
          this.ltee(lv);
          this.i64(VERIN_NULL);
          this.op(OP_I64_NE);
          this.enterIf(I64);
          this.lget(lv);
          this.emitElse();
          this.emitValExpr(expr.right);
          this.endBlock();
          return;
        }
        if (expr.op === "&&") {
          const lv = this.allocLocal(I64);
          this.emitValExpr(expr.left);
          this.ltee(lv);
          this.callImp("verin_is_truthy", [I64], [I32]);
          this.enterIf(I64);
          this.emitValExpr(expr.right);
          this.emitElse();
          this.lget(lv);
          this.endBlock();
          return;
        }
        if (expr.op === "||") {
          const lv = this.allocLocal(I64);
          this.emitValExpr(expr.left);
          this.ltee(lv);
          this.callImp("verin_is_truthy", [I64], [I32]);
          this.enterIf(I64);
          this.lget(lv);
          this.emitElse();
          this.emitValExpr(expr.right);
          this.endBlock();
          return;
        }
        if (expr.op === "==" || expr.op === "!=" || expr.op === "<" || expr.op === "<=" || expr.op === ">" || expr.op === ">=") {
          const c = this.allocLocal(I32);
          this.emitBoolExpr(expr);
          this.lset(c);
          this.emitBoxBool(c);
          return;
        }
        if (expr.op === "-" || expr.op === "*" || expr.op === "/" || expr.op === "%") {
          this.emitF64Expr(expr);
          this.boxF64OnStack();
          return;
        }
        if (expr.op === "+" && this.isNumeric(expr.left) && this.isNumeric(expr.right)) {
          this.emitF64Expr(expr.left);
          this.emitF64Expr(expr.right);
          this.op(OP_F64_ADD);
          this.boxF64OnStack();
          return;
        }
        this.pushM();
        this.i32(BIN_OP_CODES[expr.op] ?? 1);
        this.emitValExpr(expr.left);
        this.emitValExpr(expr.right);
        this.callImp("verin_bin_op", [I32, I32, I64, I64], [I64]);
        return;
      }
      case "ternary": {
        this.emitBoolExpr(expr.cond);
        this.enterIf(I64);
        this.emitValExpr(expr.thenExpr);
        this.emitElse();
        this.emitValExpr(expr.elseExpr);
        this.endBlock();
        return;
      }
      case "range": {
        this.pushM();
        this.emitValExpr(expr.start);
        this.emitValExpr(expr.end);
        this.i32(expr.inclusive ? 1 : 0);
        this.callImp("verin_range_new", [I32, I64, I64, I32], [I64]);
        return;
      }
      case "quantifier": {
        this.i64(VERIN_TRUE);
        this.i64(VERIN_FALSE);
        this.emitBoolExpr(expr);
        this.op(OP_SELECT);
        return;
      }
      case "call": {
        if (
          this.ir.mode === "raw" &&
          expr.callee.kind === "ident" &&
          expr.callee.name.startsWith("__inv_check_") &&
          expr.args.length === 1
        ) {
          this.emitValExpr(expr.args[0]!);
          return;
        }
        this.emitCallVal(expr);
        return;
      }
      case "match": {
        this.emitMatchExpr(expr);
        return;
      }
      case "pipe": {
        this.emitPipeExpr(expr);
        return;
      }
      case "try": {
        this.emitValExpr(expr.expr);
        return;
      }
      case "try_propagate": {
        const v = this.allocLocal(I64);
        this.emitValExpr(expr.expr);
        this.lset(v);
        this.pushM();
        this.lget(v);
        this.i32(0);
        this.callImp("verin_check_propagate", [I32, I64, I32], [I32]);
        this.enterIf(VOID);
        this.runDefers(true);
        if (this.retAbi === "val") { this.lget(v); this.op(OP_RETURN); }
        else if (this.retAbi === "f64") { this.f64(0); this.op(OP_RETURN); }
        else if (this.retAbi === "bool") { this.i32(0); this.op(OP_RETURN); }
        else { this.op(OP_RETURN); }
        this.endBlock();
        this.lget(v);
        return;
      }
      case "transact": {
        const wasTx = this.txActive;
        this.txActive = true;
        this.pushM();
        this.i32(expr.mode === "sandbox" ? 1 : 0);
        this.i64(BigInt(this.machineBytes));
        this.callImp("verin_tx_begin", [I32, I32, I64], []);
        const res = this.allocLocal(I64);
        this.i64(VERIN_NULL);
        this.lset(res);
        for (let i = 0; i < expr.body.length; i++) {
          const st = expr.body[i];
          if (i === expr.body.length - 1 && st.kind === "expr") {
            this.emitValExpr(st.expr);
            this.lset(res);
          } else {
            this.emitStmt(st);
          }
        }
        this.pushM();
        this.lget(res);
        this.i64(BigInt(this.machineBytes));
        this.callImp("verin_tx_end", [I32, I64, I64], [I64]);
        this.txActive = wasTx;
        return;
      }
      case "try_block":
      case "within":
      case "with_ctx":
      case "cd": {
        const res = this.allocLocal(I64);
        this.i64(VERIN_NULL);
        this.lset(res);
        for (let i = 0; i < expr.body.length; i++) {
          const st = expr.body[i];
          if (i === expr.body.length - 1 && st.kind === "expr") {
            this.emitValExpr(st.expr);
            this.lset(res);
          } else {
            this.emitStmt(st);
          }
        }
        this.lget(res);
        return;
      }
      default:
        this.i64(VERIN_NULL);
        return;
    }
  }

  private emitCallVal(expr: Extract<Expr, { kind: "call" }>): void {
    expr = this.normalizeCallExpr(expr);
    // Fast scalar/bool calls
    if (this.tryEmitBoolCall(expr)) {
      const c = this.allocLocal(I32);
      this.lset(c);
      this.emitBoxBool(c);
      return;
    }
    if (this.tryEmitF64Call(expr)) {
      this.boxF64OnStack();
      return;
    }

    // 1. Direct identifier calls
    if (expr.callee.kind === "ident") {
      const name = expr.callee.name;
      const fn = this.userFns.get(name);
      if (fn) {
        this.emitUserFnCall(fn, expr.args);
        if (fn.retAbi === "f64") this.boxF64OnStack();
        else if (fn.retAbi === "i64") { this.op(OP_F64_CONVERT_I64_S); this.op(OP_I64_REINTERPRET_F64); }
        else if (fn.retAbi === "bool") { const c = this.allocLocal(I32); this.lset(c); this.emitBoxBool(c); }
        return;
      }
      const vw = this.viewDefIdxs.get(name);
      if (vw) {
        this.emitViewCall(vw, expr.args);
        if (vw.retAbi === "f64") this.boxF64OnStack();
        else if (vw.retAbi === "bool") { const c = this.allocLocal(I32); this.lset(c); this.emitBoxBool(c); }
        return;
      }
      if (name === "str" && expr.args.length === 1) {
        this.pushM(); this.emitValExpr(expr.args[0]); this.callImp("verin_to_str", [I32, I64], [I64]); return;
      }
      if (name === "bytes") {
        this.pushM();
        if (expr.args.length === 1) this.emitValExpr(expr.args[0]); else this.i64(VERIN_NULL);
        this.callImp("verin_tbuf_from_str", [I32, I64], [I64]);
        return;
      }
      if (name === "Cursor" && expr.args.length === 1) {
        this.pushM(); this.emitValExpr(expr.args[0]); this.callImp("verin_cursor_new", [I32, I64], [I64]); return;
      }
      if (name === "Map") {
        this.pushM();
        if (expr.args.length >= 1) this.emitI32Expr(expr.args[0]); else this.i32(16);
        this.i32(0);
        this.callImp("verin_map_new", [I32, I32, I32], [I64]);
        return;
      }
      if (name === "LruMap") {
        this.pushM();
        const cap = this.allocLocal(I32);
        if (expr.args.length >= 1) this.emitI32Expr(expr.args[0]); else this.i32(64);
        this.ltee(cap);
        this.lget(cap);
        this.callImp("verin_map_new", [I32, I32, I32], [I64]);
        return;
      }
      if (name === "BitSet" || name === "bitset") {
        this.pushM();
        if (expr.args.length >= 1) this.emitI32Expr(expr.args[0]); else this.i32(64);
        this.callImp("verin_bitset_new", [I32, I32], [I64]);
        return;
      }
      if (name === "type_of" && expr.args.length === 1) {
        this.emitValExpr(expr.args[0]); this.callImp("verin_type_of", [I64], [I64]); return;
      }
      if (name === "keys" && expr.args.length === 1) {
        this.pushM(); this.emitValExpr(expr.args[0]); this.callImp("verin_rec_keys", [I32, I64], [I64]); return;
      }
      if (name === "values" && expr.args.length === 1) {
        this.pushM(); this.emitValExpr(expr.args[0]); this.callImp("verin_rec_values", [I32, I64], [I64]); return;
      }
      if (name === "entries" && expr.args.length === 1) {
        this.pushM(); this.emitValExpr(expr.args[0]); this.callImp("verin_rec_entries", [I32, I64], [I64]); return;
      }
      if (name === "print" && expr.args.length >= 1) {
        this.emitValExpr(expr.args[0]); this.callImp("verin_val_print", [I64], []); this.i64(VERIN_NULL); return;
      }
      // Fallback: cap_call("", name, args)
      const nRaw = this.pool.internRaw("");
      const fRaw = this.pool.internRaw(name);
      this.pushM(); this.i32(nRaw.ptr); this.i32(0); this.i32(fRaw.ptr); this.i32(fRaw.len);
      this.emitArgsList(expr.args);
      this.callImp("verin_cap_call", [I32, I32, I32, I32, I32, I64], [I64]);
      return;
    }

    // 2. Dotted namespace calls (`ns.fn(...)` or `ns.sub.fn(...)`) and method calls (`obj.method(...)`)
    if (expr.callee.kind === "prop") {
      // Unwind dotted chain: e.g. `crypto.aes.gcm.encrypt` -> ns="crypto", fn="aes.gcm.encrypt"
      const parts: string[] = [];
      let cur: Expr = expr.callee;
      while (cur.kind === "prop") {
        parts.unshift(cur.prop);
        cur = cur.object;
      }
      if (cur.kind === "ident" && CAP_NAMESPACES.has(cur.name) && !this.locals.has(cur.name) && !this.isDurableField(cur.name)) {
        const ns = cur.name;
        const fnName = parts.join(".");
        if (ns === "math") {
          const fRaw = this.pool.internRaw(fnName);
          this.pushM(); this.i32(fRaw.ptr); this.i32(fRaw.len); this.emitArgsList(expr.args);
          this.callImp("verin_math_call", [I32, I32, I32, I64], [I64]);
          return;
        }
        if (ns === "map" && (fnName === "new" || fnName === "lru") && expr.args.length === 0) {
          const capArg = expr.namedArgs?.find((na) => na.name === "cap")?.value;
          const nRaw = this.pool.internRaw(ns);
          const fRaw = this.pool.internRaw(fnName);
          this.pushM(); this.i32(nRaw.ptr); this.i32(nRaw.len); this.i32(fRaw.ptr); this.i32(fRaw.len);
          this.emitArgsList(capArg ? [capArg] : []);
          this.callImp("verin_cap_call", [I32, I32, I32, I32, I32, I64], [I64]);
          return;
        }
        if (ns === "json" && fnName === "encode" && expr.args.length === 1) {
          this.pushM(); this.emitValExpr(expr.args[0]); this.callImp("verin_json_encode", [I32, I64], [I64]); return;
        }
        if (ns === "json" && fnName === "decode" && expr.args.length === 1) {
          this.pushM(); this.emitValExpr(expr.args[0]); this.callImp("verin_json_decode", [I32, I64], [I64]); return;
        }
        if (ns === "bytes" && fnName === "builder") {
          this.pushM(); this.i32(0); this.i32(0);
          if (expr.args.length >= 1) this.emitI32Expr(expr.args[0]); else this.i32(64);
          this.i32(0); this.i64(VERIN_NULL);
          this.callImp("verin_tbuf_new", [I32, I32, I32, I32, I32, I64], [I64]);
          return;
        }
        if (ns === "bytes" && fnName === "from" && expr.args.length >= 1) {
          this.pushM(); this.emitValExpr(expr.args[0]);
          this.callImp("verin_tbuf_from_str", [I32, I64], [I64]);
          return;
        }
        const nRaw = this.pool.internRaw(ns);
        const fRaw = this.pool.internRaw(fnName);
        this.pushM(); this.i32(nRaw.ptr); this.i32(nRaw.len); this.i32(fRaw.ptr); this.i32(fRaw.len);
        this.emitArgsList(expr.args);
        this.callImp("verin_cap_call", [I32, I32, I32, I32, I32, I64], [I64]);
        return;
      }

      // Static namespace `str.builder()`
      if (cur.kind === "ident" && cur.name === "str" && !this.locals.has("str") && !this.isDurableField("str")) {
        if (parts.join(".") === "builder") {
          this.pushM(); this.callImp("verin_str_builder_new", [I32], [I64]); return;
        }
      }

      // Instance method calls (including 2-level & 3-level dot methods like `b.hex.encode()`, `b.base64.url.encode()`, `c.take.digits()`, `s.trim.start()`, `h.heap.push(v)`)!
      // Find the receiver: stop unwinding as soon as we hit a known method-namespace prefix or top object!
      const METHOD_SUB_NS = WasmFnEmitter.METHOD_SUB_NS;
      const mParts: string[] = [expr.callee.prop];
      let recv: Expr = expr.callee.object;
      while (recv.kind === "prop" && METHOD_SUB_NS.has(recv.prop)) {
        mParts.unshift(recv.prop);
        recv = recv.object;
      }
      const mName = mParts.join(".");

      // Durable CoW guard BEFORE mutating durable Map / LruMap / BitSet / TypedBuf methods!
      if (
        recv.kind === "ident" &&
        !this.locals.has(recv.name) &&
        (mName === "set" || mName === "del" || mName === "delete" || mName === "evict" || mName === "clear" || mName === "resize" || mName === "align" || mName === "push" || mName === "pop" ||
          mName === "swap" || mName === "fill" || mName === "extend" || mName === "append" || mName === "consume" || mName === "heap.push" || mName === "heap.pop" ||
          mName.startsWith("push.") || mName.startsWith("write.") || mName === "bit.set" || mName === "bit.clear")
      ) {
        const df = this.lookupDurableField(recv.name);
        if (df && df.irType === "val") {
          const slotOff = this.fieldOff(df);
          this.pushM(); this.pushM(); this.i32(slotOff); this.op(OP_I32_ADD);
          this.callImp("verin_map_cow_durable", [I32, I32], []);
          this.pushM(); this.pushM(); this.i32(slotOff); this.op(OP_I32_ADD);
          this.callImp("verin_tbuf_cow_durable", [I32, I32], []);
        }
      }

      // Direct fast paths for hot methods!
      if (mName === "slice") {
        if (expr.args.length === 1) {
          this.pushM(); this.emitValExpr(recv); this.emitI32Expr(expr.args[0]);
          this.callImp("verin_str_slice2", [I32, I64, I32], [I64]);
          return;
        }
        if (expr.args.length === 2) {
          this.pushM(); this.emitValExpr(recv); this.emitI32Expr(expr.args[0]); this.emitI32Expr(expr.args[1]);
          this.callImp("verin_str_slice3", [I32, I64, I32, I32], [I64]);
          return;
        }
      }
      if (mName === "trim" && expr.args.length === 0) {
        this.pushM(); this.emitValExpr(recv); this.callImp("verin_str_trim", [I32, I64], [I64]); return;
      }
      if (mName === "split" && expr.args.length === 1) {
        const bLit = WasmFnEmitter.getSingleAsciiByteLit(expr.args[0]);
        if (bLit !== null) {
          this.pushM(); this.emitValExpr(recv); this.i32(bLit);
          this.callImp("verin_str_split_byte", [I32, I64, I32], [I64]); return;
        }
        this.pushM(); this.emitValExpr(recv); this.emitValExpr(expr.args[0]);
        this.callImp("verin_str_split", [I32, I64, I64], [I64]); return;
      }
      if (mName === "lines" && expr.args.length === 0) {
        this.pushM(); this.emitValExpr(recv); this.callImp("verin_str_lines", [I32, I64], [I64]); return;
      }
      if (mName === "chars" && expr.args.length === 0) {
        this.pushM(); this.emitValExpr(recv); this.callImp("verin_str_chars", [I32, I64], [I64]); return;
      }
      if (mName === "join" && expr.args.length === 1) {
        this.pushM(); this.emitValExpr(recv); this.emitValExpr(expr.args[0]);
        this.callImp("verin_list_join", [I32, I64, I64], [I64]); return;
      }
      if (mName === "keys" && expr.args.length === 0) {
        this.pushM(); this.emitValExpr(recv); this.callImp("verin_rec_keys", [I32, I64], [I64]); return;
      }
      if (mName === "values" && expr.args.length === 0) {
        this.pushM(); this.emitValExpr(recv); this.callImp("verin_rec_values", [I32, I64], [I64]); return;
      }
      if (mName === "entries" && expr.args.length === 0) {
        this.pushM(); this.emitValExpr(recv); this.callImp("verin_rec_entries", [I32, I64], [I64]); return;
      }
      if (mName === "type" && expr.args.length === 0) {
        this.emitValExpr(recv); this.callImp("verin_type_of", [I64], [I64]); return;
      }
      if (mName === "set" && expr.args.length === 2) {
        this.pushM(); this.emitValExpr(recv); this.emitValExpr(expr.args[0]); this.emitValExpr(expr.args[1]);
        this.callImp("verin_rec_set_dyn", [I32, I64, I64, I64], [I64]);
        return;
      }
      if ((mName === "del" || mName === "delete") && expr.args.length === 1) {
        this.pushM(); this.emitValExpr(recv); this.emitValExpr(expr.args[0]);
        this.callImp("verin_rec_del_dyn", [I32, I64, I64], [I64]);
        return;
      }
      if (mName === "get" && expr.args.length === 1) {
        this.pushM(); this.emitValExpr(recv);
        if (this.isNumeric(expr.args[0])) {
          this.emitI32Expr(expr.args[0]);
          this.callImp("verin_tbuf_get_i32", [I32, I64, I32], [I64]);
        } else {
          this.emitValExpr(expr.args[0]);
          this.callImp("verin_get_index", [I32, I64, I64], [I64]);
        }
        return;
      }
      if (mName === "peek" && expr.args.length === 1) {
        this.pushM(); this.emitValExpr(recv); this.emitValExpr(expr.args[0]);
        this.callImp("verin_map_peek", [I32, I64, I64], [I64]);
        return;
      }
      if (mName === "evict" && expr.args.length === 0) {
        this.pushM(); this.emitValExpr(recv);
        this.callImp("verin_map_evict", [I32, I64], [I64]);
        return;
      }
      if (mName === "set" && expr.args.length === 1) {
        this.emitBitsetMutateInline(recv, expr.args[0], true);
        return;
      }
      if (mName === "clear" && expr.args.length === 1) {
        this.emitBitsetMutateInline(recv, expr.args[0], false);
        return;
      }
      if (mName === "test" && expr.args.length === 1) {
        const c = this.allocLocal(I32);
        this.emitBitsetTestInline(recv, expr.args[0]);
        this.lset(c);
        this.emitBoxBool(c);
        return;
      }
      if (mName === "count" && expr.args.length === 0) {
        this.emitValExpr(recv);
        this.callImp("verin_val_count0", [I64], [I32]);
        this.op(OP_F64_CONVERT_I32_S, OP_I64_REINTERPRET_F64);
        return;
      }
      if ((mName === "first.one" || mName === "first.zero") && expr.args.length === 0) {
        this.emitValExpr(recv);
        this.callImp(mName === "first.one" ? "verin_bitset_first_one" : "verin_bitset_first_zero", [I64], [I32]);
        this.op(OP_F64_CONVERT_I32_S, OP_I64_REINTERPRET_F64);
        return;
      }
      if ((mName === "and" || mName === "or") && expr.args.length === 1) {
        this.pushM(); this.emitValExpr(recv); this.emitValExpr(expr.args[0]); this.i32(mName === "or" ? 1 : 0);
        this.callImp("verin_bitset_binop", [I32, I64, I64, I32], [I64]);
        return;
      }
      if (mName === "parse.f64" && expr.args.length === 0) {
        this.pushM(); this.emitValExpr(recv); this.callImp("verin_str_parse_f64", [I32, I64], [I64]); return;
      }
      if ((mName === "str" || mName === "toString") && expr.args.length === 0) {
        const rv = this.allocLocal(I64);
        this.emitValExpr(recv); this.lset(rv);
        this.lget(rv); this.i64(VERIN_TAG_MASK); this.op(OP_I64_AND); this.i64(0xfffe000000000000n); this.op(OP_I64_EQ);
        this.enterIf(I64);
        this.pushM(); this.lget(rv); this.callImp("verin_tbuf_to_str", [I32, I64], [I64]);
        this.emitElse();
        this.pushM(); this.lget(rv); this.callImp("verin_str_builder_str", [I32, I64], [I64]);
        this.endBlock();
        return;
      }
      if ((mName === "bytes" || mName === "build" || mName === "finish") && expr.args.length === 0) {
        this.pushM(); this.emitValExpr(recv); this.callImp("verin_tbuf_from_str", [I32, I64], [I64]); return;
      }
      if (mName === "push" && expr.args.length >= 1) {
        const pushSoaType = expr.args.length === 1 ? this.resolveSoaExprType(recv) : undefined;
        if (pushSoaType) {
          const st = this.structs.get(pushSoaType)!;
          const soaV = this.allocLocal(I64);
          const soaP = this.allocLocal(I32);
          const rowV = this.allocLocal(I64);
          const rowP = this.allocLocal(I32);
          this.emitValExpr(recv); this.ltee(soaV); this.op(OP_I32_WRAP_I64); this.lset(soaP);
          this.emitValExpr(expr.args[0]); this.ltee(rowV); this.op(OP_I32_WRAP_I64); this.lset(rowP);
          for (const f of st.fields) {
            this.pushM();
            this.lget(soaP); this.i64Load(16 + f.idx * 8);
            this.lget(rowP); this.i64Load(16 + f.idx * 8);
            this.callImp("verin_tbuf_push", [I32, I64, I64], [I64]);
            this.op(OP_DROP);
          }
          this.lget(soaV);
          return;
        }
        const rv = this.allocLocal(I64);
        this.emitValExpr(recv); this.lset(rv);
        const inlineTbufPush = isWasmBetEnabled("wasm_inline_tbuf_push", true);
        const recvElemTy =
          inlineTbufPush
            ? recv.kind === "ident"
              ? (this.localNumArrays.get(recv.name) ?? this.ir.durableNumArrays.get(recv.name))
              : recv.kind === "prop"
                ? this.resolveStructNumArrayField(recv)
                : undefined
            : undefined;
        for (const a of expr.args) {
          if (
            inlineTbufPush &&
            a.kind === "call" &&
            a.callee.kind === "ident" &&
            a.callee.name === "str" &&
            a.args.length === 1 &&
            this.isKnownI64Expr(a.args[0])
          ) {
            const iv = this.allocLocal(I64);
            this.emitI64Expr(a.args[0]); this.lset(iv);
            this.lget(rv); this.i64(VERIN_TAG_MASK); this.op(OP_I64_AND); this.i64(VERIN_TAG_TBUF); this.op(OP_I64_EQ);
            this.enterIf(VOID);
            this.lget(rv); this.op(OP_I32_WRAP_I64); this.i32Load(12); this.i32(32); this.op(OP_I32_AND);
            this.enterIf(VOID);
            this.pushM(); this.lget(rv); this.lget(iv); this.op(OP_F64_CONVERT_I64_S);
            this.callImp("verin_str_builder_push_int", [I32, I64, F64], [I64]); this.op(OP_DROP);
            this.emitElse();
            this.pushM(); this.lget(rv); this.pushM(); this.lget(iv); this.op(OP_F64_CONVERT_I64_S); this.op(OP_I64_REINTERPRET_F64);
            this.callImp("verin_to_str", [I32, I64], [I64]);
            this.callImp("verin_tbuf_push", [I32, I64, I64], [I64]); this.op(OP_DROP);
            this.endBlock();
            this.emitElse();
            const sv = this.allocLocal(I64);
            this.pushM(); this.lget(iv); this.op(OP_F64_CONVERT_I64_S); this.op(OP_I64_REINTERPRET_F64);
            this.callImp("verin_to_str", [I32, I64], [I64]); this.lset(sv);
            this.lget(rv); this.i64(VERIN_TAG_MASK); this.op(OP_I64_AND); this.i64(VERIN_TAG_LIST); this.op(OP_I64_EQ);
            this.enterIf(VOID);
            this.pushM(); this.lget(rv); this.lget(sv);
            this.callImp("verin_list_push", [I32, I64, I64], [I64]); this.op(OP_DROP);
            this.emitElse();
            this.pushM(); this.lget(rv); this.lget(sv);
            this.callImp("verin_str_builder_push", [I32, I64, I64], [I64]); this.op(OP_DROP);
            this.endBlock();
            this.endBlock();
            continue;
          }
          if (
            inlineTbufPush &&
            a.kind === "call" &&
            a.callee.kind === "prop" &&
            a.callee.prop === "slice" &&
            a.args.length === 2
          ) {
            const sv = this.allocLocal(I64);
            const lo = this.allocLocal(I32);
            const hi = this.allocLocal(I32);
            this.emitValExpr(a.callee.object); this.lset(sv);
            this.emitI32Expr(a.args[0]); this.lset(lo);
            this.emitI32Expr(a.args[1]); this.lset(hi);
            this.pushM(); this.lget(rv); this.lget(sv); this.lget(lo); this.lget(hi);
            this.callImp("verin_str_builder_push_slice", [I32, I64, I64, I32, I32], [I64]);
            this.op(OP_DROP);
            continue;
          }
          if (inlineTbufPush && a.kind === "str" && a.value.length === 1 && a.value.charCodeAt(0) < 128) {
            // Fast 1-byte ASCII string literal append directly into VerinTypedBuf u8 / str.builder!
            const ch = a.value.charCodeAt(0);
            const ptr = this.allocLocal(I32);
            const len = this.allocLocal(I32);
            this.lget(rv); this.i64(VERIN_TAG_MASK); this.op(OP_I64_AND); this.i64(VERIN_TAG_TBUF); this.op(OP_I64_EQ);
            this.enterIf(VOID);
            this.lget(rv); this.op(OP_I32_WRAP_I64); this.ltee(ptr);
            this.i32Load(4); this.ltee(len);
            this.lget(ptr); this.i32Load(8); this.op(OP_I32_LT_U);
            this.lget(ptr); this.i32Load(12); this.i32(64); this.op(OP_I32_AND); this.op(OP_I32_EQZ);
            this.op(OP_I32_AND);
            this.lget(ptr); this.u8Load(16); this.op(OP_I32_EQZ);
            this.op(OP_I32_AND);
            this.enterIf(VOID);
            this.lget(ptr); this.i32Load(20); this.lget(len); this.op(OP_I32_ADD); this.i32(ch); this.u8Store(0);
            this.lget(ptr); this.lget(len); this.i32(1); this.op(OP_I32_ADD); this.i32Store(4);
            this.emitElse();
            this.pushM(); this.lget(rv); this.emitValExpr(a); this.callImp("verin_tbuf_push", [I32, I64, I64], [I64]); this.op(OP_DROP);
            this.endBlock();
            this.emitElse();
            this.lget(rv); this.i64(VERIN_TAG_MASK); this.op(OP_I64_AND); this.i64(VERIN_TAG_LIST); this.op(OP_I64_EQ);
            this.enterIf(VOID);
            this.pushM(); this.lget(rv); this.emitValExpr(a); this.callImp("verin_list_push", [I32, I64, I64], [I64]); this.op(OP_DROP);
            this.emitElse();
            this.pushM(); this.lget(rv); this.emitValExpr(a); this.callImp("verin_str_builder_push", [I32, I64, I64], [I64]); this.op(OP_DROP);
            this.endBlock();
            this.endBlock();
            continue;
          }
          if (
            inlineTbufPush &&
            (recvElemTy === "u8" || recvElemTy === "i32" || recvElemTy === "u32" || recvElemTy === "f64") &&
            (recvElemTy !== "u8" || this.isKnownI64Expr(a) || a.kind === "num")
          ) {
            const elemKind = recvElemTy === "u8" ? 0 : recvElemTy === "u32" ? 4 : recvElemTy === "i32" ? 5 : 9;
            const ptr = this.allocLocal(I32);
            const len = this.allocLocal(I32);
            const valLoc = this.allocLocal(recvElemTy === "f64" ? F64 : I32);
            if (recvElemTy === "f64") { this.emitF64Expr(a); this.lset(valLoc); }
            else { this.emitI32Expr(a); this.lset(valLoc); }
            const emitBoxedArg = () => {
              if (recvElemTy === "f64") { this.lget(valLoc); this.boxF64OnStack(); }
              else if (recvElemTy === "u32") { this.lget(valLoc); this.op(OP_F64_CONVERT_I32_U); this.op(OP_I64_REINTERPRET_F64); }
              else { this.lget(valLoc); this.op(OP_F64_CONVERT_I32_S); this.op(OP_I64_REINTERPRET_F64); }
            };
            this.lget(rv); this.i64(VERIN_TAG_MASK); this.op(OP_I64_AND); this.i64(VERIN_TAG_TBUF); this.op(OP_I64_EQ);
            this.enterIf(VOID);
            this.lget(rv); this.op(OP_I32_WRAP_I64); this.ltee(ptr);
            this.i32Load(4); this.ltee(len);
            this.lget(ptr); this.i32Load(8); this.op(OP_I32_LT_U);
            this.lget(ptr); this.i32Load(12); this.i32(96); this.op(OP_I32_AND); this.op(OP_I32_EQZ);
            this.op(OP_I32_AND);
            this.lget(ptr); this.u8Load(16); this.i32(elemKind); this.op(OP_I32_EQ);
            this.op(OP_I32_AND);
            this.enterIf(VOID);
            if (recvElemTy === "u8") {
              this.lget(ptr); this.i32Load(20); this.lget(len); this.op(OP_I32_ADD); this.lget(valLoc); this.u8Store(0);
            } else if (recvElemTy === "i32" || recvElemTy === "u32") {
              this.lget(ptr); this.i32Load(20); this.lget(len); this.i32(2); this.op(OP_I32_SHL); this.op(OP_I32_ADD); this.lget(valLoc); this.i32Store(0);
            } else {
              this.lget(ptr); this.i32Load(20); this.lget(len); this.i32(3); this.op(OP_I32_SHL); this.op(OP_I32_ADD); this.lget(valLoc); this.f64Store(0);
            }
            this.lget(ptr); this.lget(len); this.i32(1); this.op(OP_I32_ADD); this.i32Store(4);
            this.emitElse();
            this.pushM(); this.lget(rv); emitBoxedArg(); this.callImp("verin_tbuf_push", [I32, I64, I64], [I64]); this.op(OP_DROP);
            this.endBlock();
            this.emitElse();
            this.lget(rv); this.i64(VERIN_TAG_MASK); this.op(OP_I64_AND); this.i64(VERIN_TAG_LIST); this.op(OP_I64_EQ);
            this.enterIf(VOID);
            this.pushM(); this.lget(rv); emitBoxedArg(); this.callImp("verin_list_push", [I32, I64, I64], [I64]); this.op(OP_DROP);
            this.emitElse();
            this.pushM(); this.lget(rv); emitBoxedArg(); this.callImp("verin_str_builder_push", [I32, I64, I64], [I64]); this.op(OP_DROP);
            this.endBlock();
            this.endBlock();
            continue;
          }
          this.lget(rv); this.i64(VERIN_TAG_MASK); this.op(OP_I64_AND); this.i64(VERIN_TAG_TBUF); this.op(OP_I64_EQ);
          this.enterIf(I64);
          this.pushM(); this.lget(rv); this.emitValExpr(a); this.callImp("verin_tbuf_push", [I32, I64, I64], [I64]);
          this.emitElse();
          this.lget(rv); this.i64(VERIN_TAG_MASK); this.op(OP_I64_AND); this.i64(VERIN_TAG_LIST); this.op(OP_I64_EQ);
          this.enterIf(I64);
          this.pushM(); this.lget(rv); this.emitValExpr(a); this.callImp("verin_list_push", [I32, I64, I64], [I64]);
          this.emitElse();
          this.pushM(); this.lget(rv); this.emitValExpr(a); this.callImp("verin_str_builder_push", [I32, I64, I64], [I64]);
          this.endBlock();
          this.endBlock();
          this.op(OP_DROP);
        }
        this.lget(rv);
        return;
      }
      if (mName === "push.byte" && expr.args.length === 1) {
        const rv = this.allocLocal(I64);
        this.emitValExpr(recv); this.lset(rv);
        if (isWasmBetEnabled("wasm_inline_tbuf_push", true)) {
          const bv = this.allocLocal(I32);
          const ptr = this.allocLocal(I32);
          const len = this.allocLocal(I32);
          this.emitI32Expr(expr.args[0]); this.lset(bv);
          this.lget(rv); this.i64(VERIN_TAG_MASK); this.op(OP_I64_AND); this.i64(VERIN_TAG_TBUF); this.op(OP_I64_EQ);
          this.enterIf(I64);
          this.lget(rv); this.op(OP_I32_WRAP_I64); this.ltee(ptr);
          this.i32Load(4); this.ltee(len);
          this.lget(ptr); this.i32Load(8); this.op(OP_I32_LT_U);
          this.lget(ptr); this.i32Load(12); this.i32(64); this.op(OP_I32_AND); this.op(OP_I32_EQZ);
          this.op(OP_I32_AND);
          this.lget(ptr); this.u8Load(16); this.op(OP_I32_EQZ);
          this.op(OP_I32_AND);
          this.enterIf(I64);
          this.lget(ptr); this.i32Load(20); this.lget(len); this.op(OP_I32_ADD); this.lget(bv); this.u8Store(0);
          this.lget(ptr); this.lget(len); this.i32(1); this.op(OP_I32_ADD); this.i32Store(4);
          this.lget(rv);
          this.emitElse();
          this.pushM(); this.lget(rv); this.lget(bv); this.callImp("verin_tbuf_push_byte", [I32, I64, I32], [I64]);
          this.endBlock();
          this.emitElse();
          this.pushM(); this.lget(rv); this.lget(bv); this.callImp("verin_str_builder_push_byte", [I32, I64, I32], [I64]);
          this.endBlock();
          return;
        }
        this.lget(rv); this.i64(VERIN_TAG_MASK); this.op(OP_I64_AND); this.i64(VERIN_TAG_TBUF); this.op(OP_I64_EQ);
        this.enterIf(I64);
        this.pushM(); this.lget(rv); this.emitI32Expr(expr.args[0]); this.callImp("verin_tbuf_push_byte", [I32, I64, I32], [I64]);
        this.emitElse();
        this.pushM(); this.lget(rv); this.emitI32Expr(expr.args[0]); this.callImp("verin_str_builder_push_byte", [I32, I64, I32], [I64]);
        this.endBlock();
        return;
      }
      if (mName === "push.int" && expr.args.length === 1) {
        this.pushM(); this.emitValExpr(recv); this.emitF64Expr(expr.args[0]);
        this.callImp("verin_str_builder_push_int", [I32, I64, F64], [I64]); return;
      }
      if (mName.startsWith("as.") && mName.slice(3) in ENDIAN_MODES && expr.args.length === 1) {
        this.emitValExpr(recv); this.i32(ENDIAN_MODES[mName.slice(3)]); this.emitI32Expr(expr.args[0]);
        this.callImp("verin_bytes_read_endian", [I64, I32, I32], [F64]);
        this.op(OP_I64_REINTERPRET_F64); return;
      }
      if (mName.startsWith("write.") && mName.slice(6) in ENDIAN_MODES && expr.args.length === 2) {
        this.pushM(); this.emitValExpr(recv); this.i32(ENDIAN_MODES[mName.slice(6)]); this.emitI32Expr(expr.args[0]); this.emitF64Expr(expr.args[1]);
        this.callImp("verin_tbuf_write_endian", [I32, I64, I32, I32, F64], [I64]); return;
      }
      if (mName === "utf8.at" && expr.args.length === 1) {
        this.emitValExpr(recv); this.emitI32Expr(expr.args[0]);
        this.callImp("verin_bytes_utf8_at", [I64, I32], [I32]);
        this.op(OP_F64_CONVERT_I32_S, OP_I64_REINTERPRET_F64); return;
      }
      if (mName === "utf8.len" && expr.args.length === 1) {
        this.emitValExpr(recv); this.emitI32Expr(expr.args[0]);
        this.callImp("verin_bytes_utf8_len", [I64, I32], [I32]);
        this.op(OP_F64_CONVERT_I32_S, OP_I64_REINTERPRET_F64); return;
      }
      if (mName === "align" && (expr.args.length === 1 || expr.args.length === 2)) {
        this.pushM(); this.emitValExpr(recv); this.emitI32Expr(expr.args[0]);
        if (expr.args.length === 2) this.emitI32Expr(expr.args[1]); else this.i32(0);
        this.callImp("verin_tbuf_align", [I32, I64, I32, I32], [I64]); return;
      }
      if (mName === "resize" && expr.args.length === 1) {
        const rszSoaType = this.resolveSoaExprType(recv);
        if (rszSoaType) {
          const st = this.structs.get(rszSoaType)!;
          const soaV = this.allocLocal(I64);
          const soaP = this.allocLocal(I32);
          const nL = this.allocLocal(I32);
          this.emitValExpr(recv); this.ltee(soaV); this.op(OP_I32_WRAP_I64); this.lset(soaP);
          this.emitI32Expr(expr.args[0]); this.lset(nL);
          for (const f of st.fields) {
            this.pushM();
            this.lget(soaP); this.i64Load(16 + f.idx * 8);
            this.lget(nL);
            this.callImp("verin_tbuf_resize", [I32, I64, I32], [I64]);
            this.op(OP_DROP);
          }
          this.lget(soaV);
          return;
        }
        this.pushM(); this.emitValExpr(recv); this.emitI32Expr(expr.args[0]);
        this.callImp("verin_tbuf_resize", [I32, I64, I32], [I64]); return;
      }
      if (mName.startsWith("push.") && mName.slice(5) in ENDIAN_MODES && expr.args.length === 1) {
        this.pushM(); this.emitValExpr(recv); this.i32(ENDIAN_MODES[mName.slice(5)]); this.emitF64Expr(expr.args[0]);
        this.callImp("verin_tbuf_push_endian", [I32, I64, I32, F64], [I64]); return;
      }
      if (mName === "pop" && expr.args.length === 0) {
        this.pushM(); this.emitValExpr(recv); this.callImp("verin_tbuf_pop", [I32, I64], [I64]); return;
      }
      if (mName === "swap" && expr.args.length === 2) {
        this.emitValExpr(recv); this.emitI32Expr(expr.args[0]); this.emitI32Expr(expr.args[1]);
        this.callImp("verin_tbuf_swap", [I64, I32, I32], []); this.i64(VERIN_NULL); return;
      }
      if (mName === "fill" && expr.args.length === 1) {
        this.pushM(); this.emitValExpr(recv); this.emitValExpr(expr.args[0]);
        this.callImp("verin_tbuf_fill", [I32, I64, I64], []); this.i64(VERIN_NULL); return;
      }
      if ((mName === "extend" || mName === "append") && expr.args.length === 1) {
        this.pushM(); this.emitValExpr(recv); this.emitValExpr(expr.args[0]);
        this.callImp("verin_tbuf_extend", [I32, I64, I64], [I64]); return;
      }
      if (mName === "consume" && expr.args.length === 1) {
        this.pushM(); this.emitValExpr(recv); this.emitI32Expr(expr.args[0]);
        this.callImp("verin_tbuf_consume", [I32, I64, I32], [I64]); return;
      }
      if (mName === "clear" && expr.args.length === 0) {
        const clrSoaType = this.resolveSoaExprType(recv);
        if (clrSoaType) {
          const st = this.structs.get(clrSoaType)!;
          const soaV = this.allocLocal(I64);
          const soaP = this.allocLocal(I32);
          this.emitValExpr(recv); this.ltee(soaV); this.op(OP_I32_WRAP_I64); this.lset(soaP);
          for (const f of st.fields) {
            this.pushM();
            this.lget(soaP); this.i64Load(16 + f.idx * 8);
            this.i32(0);
            this.callImp("verin_tbuf_resize", [I32, I64, I32], [I64]);
            this.op(OP_DROP);
          }
          this.lget(soaV);
          return;
        }
        this.pushM(); this.emitValExpr(recv); this.i32(0);
        this.callImp("verin_tbuf_resize", [I32, I64, I32], [I64]); return;
      }
      if (mName === "has.bit" && expr.args.length === 1) {
        const c = this.allocLocal(I32);
        this.emitI32Expr(recv); this.emitI32Expr(expr.args[0]); this.op(OP_I32_AND);
        this.i32(0); this.op(OP_I32_NE); this.lset(c);
        this.emitBoxBool(c); return;
      }
      if (mName === "take.until" && expr.args.length === 1) {
        this.pushM(); this.emitValExpr(recv); this.emitI32Expr(expr.args[0]);
        this.callImp("verin_cursor_take_until", [I32, I64, I32], [I64]); return;
      }

      // Universal C11 method dispatcher (`verin_method_call` handles ALL remaining str/bytes/Cursor/Map/LruMap/BitSet/tbuf/list/rec methods!)
      const mRaw = this.pool.internRaw(mName);
      this.pushM();
      this.i32(mRaw.ptr);
      this.i32(mRaw.len);
      this.emitValExpr(recv);
      this.emitArgsList(expr.args);
      this.callImp("verin_method_call", [I32, I32, I32, I64, I64], [I64]);
      return;
    }

    this.i64(VERIN_NULL);
  }

  private emitMatchExpr(expr: Extract<Expr, { kind: "match" }>): void {
    if (this.tryEmitMatchBrTable(expr)) return;

    const subj = this.allocLocal(I64);
    const res = this.allocLocal(I64);
    this.emitValExpr(expr.subject);
    this.lset(subj);
    this.i64(VERIN_NULL);
    this.lset(res);

    this.enterBlock(VOID);
    const doneDepth = this.depth;
    for (const arm of expr.arms) {
      this.emitPatternCheck(subj, arm.pattern);
      this.enterIf(VOID);
      this.emitPatternBind(subj, arm.pattern);
      let hasGuard = false;
      if (arm.guard) {
        hasGuard = true;
        this.emitBoolExpr(arm.guard);
        this.enterIf(VOID);
      }
      this.emitMatchArmBody(arm.body, res);
      this.br(this.depth - doneDepth);
      if (hasGuard) this.endBlock();
      this.endBlock();
    }
    this.endBlock();
    this.lget(res);
  }

  private tryEmitMatchBrTable(expr: Extract<Expr, { kind: "match" }>): boolean {
    const arms = expr.arms;
    if (arms.length < 2) return false;

    // Fast path #1: integer / enum / compact-range / or-pattern `match` -> O(1) WASM `br_table`
    const intArms: Array<{ keys: number[]; arm: MatchArm }> = [];
    let defaultArm: MatchArm | null = null;
    let canInt = true;
    const seenKeys = new Set<number>();
    const collectIntKeys = (p: MatchPattern, out: number[]): boolean => {
      if (p.kind === "literal" && typeof p.value === "number" && Number.isInteger(p.value) && p.value >= -2147483648 && p.value <= 2147483647) {
        if (seenKeys.has(p.value)) return false;
        seenKeys.add(p.value);
        out.push(p.value);
        return true;
      }
      if (p.kind === "enum_variant") {
        const ev = this.enumValues.get(p.enumName)?.get(p.variant);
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

    for (let idx = 0; idx < arms.length; idx++) {
      const arm = arms[idx];
      if (arm.guard) { canInt = false; break; }
      const p = arm.pattern;
      if (p.kind === "wildcard" || p.kind === "binding") {
        if (idx !== arms.length - 1) { canInt = false; break; }
        defaultArm = arm;
      } else {
        const ks: number[] = [];
        if (!collectIntKeys(p, ks) || ks.length === 0) { canInt = false; break; }
        intArms.push({ keys: ks, arm });
      }
    }

    if (canInt && intArms.length >= 2) {
      let minKey = Infinity;
      let maxKey = -Infinity;
      let totalKeys = 0;
      for (const ia of intArms) {
        for (const k of ia.keys) {
          if (k < minKey) minKey = k;
          if (k > maxKey) maxKey = k;
          totalKeys++;
        }
      }
      const span = maxKey - minKey;
      if (span >= 0 && span <= 512 && span <= totalKeys * 4 + 16) {
        const n = intArms.length;
        const targets = new Array<number>(span + 1).fill(n);
        for (let i = 0; i < n; i++) {
          for (const k of intArms[i].keys) {
            targets[k - minKey] = i;
          }
        }
        const res = this.allocLocal(I64);
        this.i64(VERIN_NULL);
        this.lset(res);

        const knownI64 = this.isKnownI64Expr(expr.subject);
        const subjI64 = knownI64 ? this.allocLocal(I64) : -1;
        const subjVal = !knownI64 || defaultArm?.pattern.kind === "binding" ? this.allocLocal(I64) : -1;
        if (knownI64) {
          this.emitI64Expr(expr.subject);
          this.lset(subjI64);
        } else {
          this.emitValExpr(expr.subject);
          this.lset(subjVal);
        }

        this.enterBlock(VOID);
        const doneDepth = this.depth;
        this.enterBlock(VOID);
        const defDepth = this.depth;
        for (let i = 0; i < n; i++) this.enterBlock(VOID);

        if (knownI64) {
          const shifted = this.allocLocal(I64);
          this.lget(subjI64);
          if (minKey !== 0) {
            this.i64(BigInt(minKey));
            this.op(OP_I64_SUB);
          }
          this.ltee(shifted);
          this.i64(BigInt(span));
          this.op(OP_I64_GT_U);
          this.brIf(this.depth - defDepth);
          this.lget(shifted);
          this.op(OP_I32_WRAP_I64);
          this.brTable(targets, n);
        } else {
          // Reject non-numeric NaN-boxed tags (null, bool, str, list, struct, tbuf, cursor)
          this.lget(subjVal);
          this.i64(VERIN_NULL);
          this.op(OP_I64_LT_U);
          this.op(OP_I32_EQZ);
          this.brIf(this.depth - defDepth);
          const subjF = this.allocLocal(F64);
          this.lget(subjVal);
          this.op(OP_F64_REINTERPRET_I64);
          this.ltee(subjF);
          this.f64(minKey);
          this.op(OP_F64_GE);
          this.lget(subjF);
          this.f64(maxKey);
          this.op(OP_F64_LE);
          this.op(OP_I32_AND);
          this.op(OP_I32_EQZ);
          this.brIf(this.depth - defDepth);
          const subjI = this.allocLocal(I32);
          this.lget(subjF);
          this.op(OP_I32_TRUNC_F64_S);
          this.ltee(subjI);
          this.op(OP_F64_CONVERT_I32_S);
          this.lget(subjF);
          this.op(OP_F64_NE);
          this.brIf(this.depth - defDepth);
          this.lget(subjI);
          if (minKey !== 0) {
            this.i32(minKey);
            this.op(OP_I32_SUB);
          }
          this.brTable(targets, n);
        }

        for (let i = 0; i < n; i++) {
          this.endBlock();
          this.emitMatchArmBody(intArms[i].arm.body, res);
          this.br(this.depth - doneDepth);
        }
        this.endBlock(); // $default
        if (defaultArm) {
          if (defaultArm.pattern.kind === "binding") {
            if (knownI64) {
              this.lget(subjI64);
              this.op(OP_F64_CONVERT_I64_S);
              this.op(OP_I64_REINTERPRET_F64);
              this.lset(subjVal);
            }
            this.emitPatternBind(subjVal, defaultArm.pattern);
          }
          this.emitMatchArmBody(defaultArm.body, res);
        }
        this.endBlock(); // $done
        this.lget(res);
        return true;
      }
    }

    // Fast path #2: single-byte ASCII string `match` -> O(1) WASM `br_table`
    const strArms: Array<{ keys: number[]; arm: MatchArm }> = [];
    let strDefaultArm: MatchArm | null = null;
    let canStr = true;
    const seenChars = new Set<number>();
    const asciiByte = (v: unknown): number | null => {
      if (typeof v !== "string" || v.length !== 1) return null;
      const c = v.charCodeAt(0);
      return c < 128 ? c : null;
    };
    const collectCharKeys = (p: MatchPattern, out: number[]): boolean => {
      if (p.kind === "literal") {
        const b = asciiByte(p.value);
        if (b === null || seenChars.has(b)) return false;
        seenChars.add(b);
        out.push(b);
        return true;
      }
      if (p.kind === "or") {
        if (p.patterns.length === 0) return false;
        for (const sp of p.patterns) {
          if (!collectCharKeys(sp, out)) return false;
        }
        return true;
      }
      return false;
    };

    for (let idx = 0; idx < arms.length; idx++) {
      const arm = arms[idx];
      if (arm.guard) { canStr = false; break; }
      const p = arm.pattern;
      if (p.kind === "wildcard" || p.kind === "binding") {
        if (idx !== arms.length - 1) { canStr = false; break; }
        strDefaultArm = arm;
      } else {
        const ks: number[] = [];
        if (!collectCharKeys(p, ks) || ks.length === 0) { canStr = false; break; }
        strArms.push({ keys: ks, arm });
      }
    }

    if (canStr && strArms.length >= 2) {
      let minKey = 127;
      let maxKey = 0;
      for (const sa of strArms) {
        for (const k of sa.keys) {
          if (k < minKey) minKey = k;
          if (k > maxKey) maxKey = k;
        }
      }
      const span = maxKey - minKey;
      const n = strArms.length;
      const targets = new Array<number>(span + 1).fill(n);
      for (let i = 0; i < n; i++) {
        for (const k of strArms[i].keys) targets[k - minKey] = i;
      }
      const res = this.allocLocal(I64);
      this.i64(VERIN_NULL);
      this.lset(res);

      const slSubj = strDefaultArm?.pattern.kind !== "binding" ? WasmFnEmitter.matchSingleByteSlice(expr.subject) : null;
      const subjVal = slSubj ? -1 : this.allocLocal(I64);
      const chLocal = slSubj ? this.allocLocal(I32) : -1;
      if (slSubj) {
        this.emitStrByteI32(slSubj.obj, slSubj.start);
        this.lset(chLocal);
      } else {
        this.emitValExpr(expr.subject);
        this.lset(subjVal);
      }

      this.enterBlock(VOID);
      const doneDepth = this.depth;
      this.enterBlock(VOID);
      const defDepth = this.depth;
      for (let i = 0; i < n; i++) this.enterBlock(VOID);

      if (slSubj) {
        this.lget(chLocal);
        if (minKey !== 0) {
          this.i32(minKey);
          this.op(OP_I32_SUB);
        }
        this.brTable(targets, n);
      } else {
        this.lget(subjVal);
        this.i64(VERIN_TAG_MASK);
        this.op(OP_I64_AND);
        this.i64(VERIN_TAG_STR);
        this.op(OP_I64_NE);
        this.brIf(this.depth - defDepth);
        const sp = this.allocLocal(I32);
        this.lget(subjVal);
        this.op(OP_I32_WRAP_I64);
        this.ltee(sp);
        this.i32Load(4);
        this.i32(1);
        this.op(OP_I32_NE);
        this.brIf(this.depth - defDepth);
        this.lget(sp);
        this.i32Load(16);
        this.u8Load(0);
        if (minKey !== 0) {
          this.i32(minKey);
          this.op(OP_I32_SUB);
        }
        this.brTable(targets, n);
      }

      for (let i = 0; i < n; i++) {
        this.endBlock();
        this.emitMatchArmBody(strArms[i].arm.body, res);
        this.br(this.depth - doneDepth);
      }
      this.endBlock(); // $default
      if (strDefaultArm) {
        if (strDefaultArm.pattern.kind === "binding") {
          this.emitPatternBind(subjVal, strDefaultArm.pattern);
        }
        this.emitMatchArmBody(strDefaultArm.body, res);
      }
      this.endBlock(); // $done
      this.lget(res);
      return true;
    }

    return false;
  }

  private emitMatchArmBody(body: Stmt[], res: number): void {
    for (let i = 0; i < body.length; i++) {
      const st = body[i];
      if (i === body.length - 1 && st.kind === "expr") {
        this.emitValExpr(st.expr);
        this.lset(res);
      } else if (i === body.length - 1 && st.kind === "if") {
        this.emitBoolExpr(st.cond);
        this.enterIf(VOID);
        this.emitMatchArmBody(st.thenBranch, res);
        if (st.elseBranch.length > 0) {
          this.emitElse();
          this.emitMatchArmBody(st.elseBranch, res);
        }
        this.endBlock();
      } else {
        this.emitStmt(st);
      }
    }
  }

  private emitPatternCheck(subjLocal: number, pat: MatchPattern): void {
    switch (pat.kind) {
      case "wildcard":
      case "binding":
        this.i32(1);
        return;
      case "literal":
        if (pat.value === null) { this.lget(subjLocal); this.i64(VERIN_NULL); this.op(OP_I64_EQ); return; }
        if (typeof pat.value === "boolean") {
          this.lget(subjLocal); this.i64(pat.value ? VERIN_TRUE : VERIN_FALSE); this.op(OP_I64_EQ); return;
        }
        if (typeof pat.value === "number") {
          this.lget(subjLocal); this.f64(pat.value); this.op(OP_I64_REINTERPRET_F64);
          this.callImp("verin_val_eq_i32", [I64, I64], [I32]);
          return;
        }
        this.lget(subjLocal);
        this.emitStrConstVal(pat.value);
        this.callImp("verin_val_eq_i32", [I64, I64], [I32]);
        return;
      case "enum_variant": {
        const v = this.enumValues.get(pat.enumName)?.get(pat.variant) ?? 0;
        this.lget(subjLocal); this.f64(v); this.op(OP_I64_REINTERPRET_F64);
        this.callImp("verin_val_eq_i32", [I64, I64], [I32]);
        return;
      }
      case "range":
        this.lget(subjLocal); this.f64(pat.start); this.f64(pat.end); this.i32(pat.inclusive ? 1 : 0);
        this.callImp("verin_in_range", [I64, F64, F64, I32], [I32]);
        return;
      case "or": {
        const ok = this.allocLocal(I32);
        this.i32(0); this.lset(ok);
        for (const sub of pat.patterns) {
          this.lget(ok);
          this.op(OP_I32_EQZ);
          this.enterIf(VOID);
          this.emitPatternCheck(subjLocal, sub);
          this.lset(ok);
          this.endBlock();
        }
        this.lget(ok);
        return;
      }
      case "record": {
        const ok = this.allocLocal(I32);
        if (pat.structName && this.structs.has(pat.structName)) {
          this.lget(subjLocal); this.i32(this.structs.get(pat.structName)!.descAddr);
          this.callImp("verin_is_struct_desc", [I64, I32], [I32]);
        } else {
          this.lget(subjLocal);
          this.callImp("verin_is_record", [I64], [I32]);
        }
        this.lset(ok);
        for (const f of pat.fields) {
          this.lget(ok);
          this.enterIf(VOID);
          const ss = this.pool.internSsStr(f.key);
          this.lget(subjLocal); this.i32(ss.sstrAddr);
          this.callImp("verin_has_prop_sstr", [I64, I32], [I32]);
          this.enterIf(VOID);
          const fv = this.allocLocal(I64);
          this.pushM(); this.lget(subjLocal); this.i32(ss.sstrAddr);
          this.callImp("verin_get_prop_sstr", [I32, I64, I32], [I64]);
          this.lset(fv);
          this.emitPatternCheck(fv, f.pattern);
          this.lset(ok);
          this.emitElse();
          this.i32(0); this.lset(ok);
          this.endBlock();
          this.endBlock();
        }
        this.lget(ok);
        return;
      }
      case "list": {
        const ok = this.allocLocal(I32);
        this.lget(subjLocal); this.callImp("verin_is_list", [I64], [I32]);
        this.enterIf(I32);
        this.lget(subjLocal); this.callImp("verin_iter_len", [I64], [I32]);
        this.i32(pat.items.length);
        this.op(pat.rest ? OP_I32_GE_S : OP_I32_EQ);
        this.emitElse();
        this.i32(0);
        this.endBlock();
        this.lset(ok);
        for (let i = 0; i < pat.items.length; i++) {
          this.lget(ok);
          this.enterIf(VOID);
          const iv = this.allocLocal(I64);
          this.lget(subjLocal); this.i32(i);
          this.callImp("verin_iter_get", [I64, I32], [I64]);
          this.lset(iv);
          this.emitPatternCheck(iv, pat.items[i]);
          this.lset(ok);
          this.endBlock();
        }
        this.lget(ok);
        return;
      }
    }
  }

  private emitPatternBind(subjLocal: number, pat: MatchPattern): void {
    if (pat.kind === "binding") {
      this.storeLocalOrDurableVal(pat.name, () => this.lget(subjLocal));
    } else if (pat.kind === "record") {
      for (const f of pat.fields) {
        const ss = this.pool.internSsStr(f.key);
        const fv = this.allocLocal(I64);
        this.pushM(); this.lget(subjLocal); this.i32(ss.sstrAddr);
        this.callImp("verin_get_prop_sstr", [I32, I64, I32], [I64]);
        this.lset(fv);
        this.emitPatternBind(fv, f.pattern);
      }
    } else if (pat.kind === "list") {
      for (let i = 0; i < pat.items.length; i++) {
        const iv = this.allocLocal(I64);
        this.lget(subjLocal); this.i32(i);
        this.callImp("verin_iter_get", [I64, I32], [I64]);
        this.lset(iv);
        this.emitPatternBind(iv, pat.items[i]);
      }
      if (pat.rest && pat.rest !== "_") {
        this.storeLocalOrDurableVal(pat.rest, () => {
          this.pushM(); this.lget(subjLocal); this.i32(pat.items.length);
          this.callImp("verin_list_slice", [I32, I64, I32], [I64]);
        });
      }
    }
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
        const loc = this.locals.get(e.name);
        if (loc && (loc.kind === "f64" || loc.kind === "i64" || loc.kind === "u32")) return true;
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
      default:
        return false;
    }
  }

  /** Bet 129: Single-loop zero-allocation fused pipe over VerinTypedBuf & lists in Fast i64 WASM! */
  private tryEmitFusedPipe(expr: Extract<Expr, { kind: "pipe" }>): boolean {
    const stages: Array<{ name: string; arg?: Expr }> = [];
    let cur: Expr = expr;
    while (cur.kind === "pipe" && cur.stage.kind === "verb") {
      const n = cur.stage.name;
      if ((n === "where" || n === "filter" || n === "map") && cur.stage.args.length === 1) {
        stages.unshift({ name: n === "filter" ? "where" : n, arg: cur.stage.args[0] });
        cur = cur.left;
      } else if ((n === "sum" || n === "count" || n === "avg" || n === "mean") && cur.stage.args.length === 0 && stages.length === 0) {
        stages.unshift({ name: n === "mean" ? "avg" : n });
        cur = cur.left;
      } else {
        break;
      }
    }
    if (stages.length < 2) return false;
    const last = stages[stages.length - 1]!;
    if (last.name !== "sum" && last.name !== "count" && last.name !== "avg") return false;
    const sink = stages.pop()!.name;

    const allPureNum = stages.every((st) => {
      if (st.name !== "where" && st.name !== "map") return false;
      const a = st.arg!;
      if (a.kind === "lambda") return a.params.length === 1 && this.isPureNumericPipeExpr(a.body, a.params[0]);
      return this.isPureNumericPipeExpr(a);
    });
    if (!allPureNum) return false;

    const srcVal = this.allocLocal(I64);
    this.emitValExpr(cur);
    this.lset(srcVal);

    const sumL = sink === "sum" || sink === "avg" ? this.allocLocal(F64) : -1;
    const cntL = sink === "count" || sink === "avg" ? this.allocLocal(I32) : -1;
    if (sumL >= 0) { this.f64(0); this.lset(sumL); }
    if (cntL >= 0) { this.i32(0); this.lset(cntL); }

    const idxL = this.allocLocal(I32);
    const lenL = this.allocLocal(I32);
    const curD = this.allocLocal(F64);
    const lamLocals = stages.map((st) => (st.arg!.kind === "lambda" ? this.allocLocal(F64) : -1));

    const emitStageChain = () => {
      for (let si = 0; si < stages.length; si++) {
        const st = stages[si]!;
        const arg = st.arg!;
        if (arg.kind === "lambda") {
          const pname = arg.params[0]!;
          const lamF64 = lamLocals[si]!;
          const prevLoc = this.locals.get(pname);
          const hadNum = this.numericLocalNames.has(pname);
          this.lget(curD); this.lset(lamF64);
          this.locals.set(pname, { slot: lamF64, kind: "f64" });
          this.numericLocalNames.add(pname);
          if (st.name === "where") {
            this.emitBoolExpr(arg.body);
            this.op(OP_I32_EQZ); this.brIf(0);
          } else {
            this.emitF64Expr(arg.body);
            this.lset(curD);
          }
          if (prevLoc) this.locals.set(pname, prevLoc); else this.locals.delete(pname);
          if (!hadNum) this.numericLocalNames.delete(pname);
        } else {
          this.f64PipeSubjects.push(curD);
          if (st.name === "where") {
            this.emitBoolExpr(arg);
            this.op(OP_I32_EQZ); this.brIf(0);
          } else {
            this.emitF64Expr(arg);
            this.lset(curD);
          }
          this.f64PipeSubjects.pop();
        }
      }
      if (sumL >= 0) { this.lget(sumL); this.lget(curD); this.op(OP_F64_ADD); this.lset(sumL); }
      if (cntL >= 0) { this.lget(cntL); this.i32(1); this.op(OP_I32_ADD); this.lset(cntL); }
    };

    // Runtime check: is srcVal a VerinTypedBuf? If yes, ZERO import calls + direct linear memory loads!
    this.lget(srcVal); this.i64(VERIN_TAG_MASK); this.op(OP_I64_AND); this.i64(VERIN_TAG_TBUF); this.op(OP_I64_EQ);
    this.enterIf(VOID);
    const ptrL = this.allocLocal(I32);
    const ekL = this.allocLocal(I32);
    const dpL = this.allocLocal(I32);
    this.lget(srcVal); this.op(OP_I32_WRAP_I64); this.lset(ptrL);
    this.lget(ptrL); this.i32Load(4); this.lset(lenL);
    this.lget(ptrL); this.u8Load(16); this.lset(ekL);
    this.lget(ptrL); this.i32Load(20); this.lset(dpL);
    this.i32(0); this.lset(idxL);

    this.enterBlock(VOID);
    this.enterLoop(VOID);
    this.lget(idxL); this.lget(lenL); this.op(OP_I32_GE_S); this.brIf(1);
    this.enterBlock(VOID); // continue target (depth 0)
    // Inline fast load for f64(9), i32(5), u32(4), u8(0), else verin_tbuf_get_f64
    this.lget(ekL); this.i32(9); this.op(OP_I32_EQ);
    this.enterIf(F64);
    this.lget(dpL); this.lget(idxL); this.i32(3); this.op(OP_I32_SHL, OP_I32_ADD); this.f64Load(0);
    this.emitElse();
    this.lget(ekL); this.i32(5); this.op(OP_I32_EQ);
    this.enterIf(F64);
    this.lget(dpL); this.lget(idxL); this.i32(2); this.op(OP_I32_SHL, OP_I32_ADD); this.i32Load(0); this.op(OP_F64_CONVERT_I32_S);
    this.emitElse();
    this.lget(ekL); this.i32(4); this.op(OP_I32_EQ);
    this.enterIf(F64);
    this.lget(dpL); this.lget(idxL); this.i32(2); this.op(OP_I32_SHL, OP_I32_ADD); this.i32Load(0); this.op(OP_F64_CONVERT_I32_U);
    this.emitElse();
    this.lget(ekL); this.op(OP_I32_EQZ);
    this.enterIf(F64);
    this.lget(dpL); this.lget(idxL); this.op(OP_I32_ADD); this.u8Load(0); this.op(OP_F64_CONVERT_I32_U);
    this.emitElse();
    this.lget(srcVal); this.lget(idxL); this.callImp("verin_tbuf_get_f64", [I64, I32], [F64]);
    this.endBlock();
    this.endBlock();
    this.endBlock();
    this.endBlock();
    this.lset(curD);
    emitStageChain();
    this.endBlock(); // continue
    this.lget(idxL); this.i32(1); this.op(OP_I32_ADD); this.lset(idxL);
    this.br(0);
    this.endBlock(); // loop
    this.endBlock(); // exit

    this.emitElse();
    // Non-tbuf iterable (VerinList etc.): single fused loop, zero intermediate VerinList!
    this.lget(srcVal); this.callImp("verin_iter_len", [I64], [I32]); this.lset(lenL);
    this.i32(0); this.lset(idxL);
    this.enterBlock(VOID);
    this.enterLoop(VOID);
    this.lget(idxL); this.lget(lenL); this.op(OP_I32_GE_S); this.brIf(1);
    this.enterBlock(VOID);
    this.lget(srcVal); this.lget(idxL); this.callImp("verin_iter_get", [I64, I32], [I64]);
    this.callImp("verin_unbox_f64", [I64], [F64]);
    this.lset(curD);
    emitStageChain();
    this.endBlock();
    this.lget(idxL); this.i32(1); this.op(OP_I32_ADD); this.lset(idxL);
    this.br(0);
    this.endBlock();
    this.endBlock();
    this.endBlock(); // end isTbuf if

    if (sink === "avg") {
      this.lget(cntL); this.op(OP_I32_EQZ);
      this.enterIf(I64);
      this.i64(VERIN_NULL);
      this.emitElse();
      this.lget(sumL); this.lget(cntL); this.op(OP_F64_CONVERT_I32_S, OP_F64_DIV);
      this.boxF64OnStack();
      this.endBlock();
    } else if (sink === "sum") {
      this.lget(sumL);
      this.boxF64OnStack();
    } else {
      this.lget(cntL); this.op(OP_F64_CONVERT_I32_S, OP_I64_REINTERPRET_F64);
    }
    return true;
  }

  private emitPipeExpr(expr: Extract<Expr, { kind: "pipe" }>): void {
    const stage: PipeStage = expr.stage;
    if (stage.kind === "verb") {
      const name = stage.name;
      if (BIT_METHODS.has(name)) {
        const k = this.emitBitOpI32(expr.left, name, stage.args, true);
        this.op(k === 2 ? OP_F64_CONVERT_I32_U : OP_F64_CONVERT_I32_S);
        this.op(OP_I64_REINTERPRET_F64);
        return;
      }
      const qual = name.replace(/\./g, "__");
      const fnName = this.userFns.has(name) ? name : this.userFns.has(qual) ? qual : null;
      if (fnName) {
        this.emitValExpr({
          kind: "call",
          callee: { kind: "ident", name: fnName, span: expr.span },
          args: [expr.left, ...stage.args],
          namedArgs: stage.namedArgs,
          span: expr.span,
        });
        return;
      }
      if (this.tryEmitFusedPipe(expr)) return;
      const lv = this.allocLocal(I64);
      this.emitValExpr(expr.left);
      this.lset(lv);

      const savedSubj = this.allocLocal(I64);
      this.pushM(); this.i64Load(HDR_SUBJECT); this.lset(savedSubj);

      const emitMapToList = (mapper: Expr): number => {
        const n = this.allocLocal(I32);
        const i = this.allocLocal(I32);
        const out = this.allocLocal(I64);
        this.lget(lv); this.callImp("verin_iter_len", [I64], [I32]); this.lset(n);
        this.pushM(); this.callImp("verin_list_new", [I32], [I64]); this.lset(out);
        this.i32(0); this.lset(i);
        this.enterBlock(VOID);
        this.enterLoop(VOID);
        this.lget(i); this.lget(n); this.op(OP_I32_GE_S); this.brIf(1);
        const elem = this.allocLocal(I64);
        this.lget(lv); this.lget(i); this.callImp("verin_iter_get", [I64, I32], [I64]); this.lset(elem);
        this.pushM(); this.lget(elem); this.i64Store(HDR_SUBJECT);
        this.pushM(); this.lget(out); this.emitValExpr(mapper);
        this.callImp("verin_list_push", [I32, I64, I64], [I64]); this.op(OP_DROP);
        this.lget(i); this.i32(1); this.op(OP_I32_ADD); this.lset(i);
        this.br(0);
        this.endBlock();
        this.endBlock();
        this.pushM(); this.lget(savedSubj); this.i64Store(HDR_SUBJECT);
        return out;
      };
      const normalizeFieldSel = (arg: Expr): Expr => {
        if (arg.kind === "string" && arg.parts.length === 1 && arg.parts[0].kind === "text" && arg.parts[0].value.length > 0) {
          return { kind: "subject_prop", prop: arg.parts[0].value, span: arg.span };
        }
        return arg;
      };

      if (name === "count" && stage.args.length === 1) {
        const n = this.allocLocal(I32);
        const i = this.allocLocal(I32);
        const cnt = this.allocLocal(I32);
        this.lget(lv); this.callImp("verin_iter_len", [I64], [I32]); this.lset(n);
        this.i32(0); this.lset(cnt);
        this.i32(0); this.lset(i);
        this.enterBlock(VOID);
        this.enterLoop(VOID);
        this.lget(i); this.lget(n); this.op(OP_I32_GE_S); this.brIf(1);
        const elem = this.allocLocal(I64);
        this.lget(lv); this.lget(i); this.callImp("verin_iter_get", [I64, I32], [I64]); this.lset(elem);
        this.pushM(); this.lget(elem); this.i64Store(HDR_SUBJECT);
        this.emitBoolExpr(stage.args[0]);
        this.enterIf(VOID);
        this.lget(cnt); this.i32(1); this.op(OP_I32_ADD); this.lset(cnt);
        this.endBlock();
        this.lget(i); this.i32(1); this.op(OP_I32_ADD); this.lset(i);
        this.br(0);
        this.endBlock();
        this.endBlock();
        this.pushM(); this.lget(savedSubj); this.i64Store(HDR_SUBJECT);
        this.lget(cnt); this.op(OP_F64_CONVERT_I32_S); this.op(OP_I64_REINTERPRET_F64);
        return;
      }

      if (name === "pluck" && stage.args.length === 1) {
        const a0 = stage.args[0];
        const isPlainStr = a0.kind === "string" && a0.parts.length === 1 && a0.parts[0].kind === "text";
        if (isPlainStr || a0.kind === "subject_prop" || a0.kind === "subject") {
          const out = emitMapToList(normalizeFieldSel(a0));
          this.lget(out);
          return;
        }
      }

      if ((name === "unique" || name === "uniq") && stage.args.length === 1) {
        const keys = emitMapToList(normalizeFieldSel(stage.args[0]));
        const argsL = this.allocLocal(I64);
        this.pushM(); this.callImp("verin_list_new", [I32], [I64]); this.lset(argsL);
        this.pushM(); this.lget(argsL); this.lget(keys);
        this.callImp("verin_list_push", [I32, I64, I64], [I64]); this.op(OP_DROP);
        const mRaw = this.pool.internRaw("uniq_by_keys");
        this.pushM(); this.i32(mRaw.ptr); this.i32(mRaw.len); this.lget(lv); this.lget(argsL);
        this.callImp("verin_method_call", [I32, I32, I32, I64, I64], [I64]);
        return;
      }

      if ((name === "sum" || name === "min" || name === "max" || name === "avg" || name === "mean") && stage.args.length === 1) {
        const a0 = stage.args[0];
        const isPlainStr = a0.kind === "string" && a0.parts.length === 1 && a0.parts[0].kind === "text";
        if (!isPlainStr) {
          const mapped = emitMapToList(a0);
          const mRaw = this.pool.internRaw(name);
          this.pushM(); this.i32(mRaw.ptr); this.i32(mRaw.len); this.lget(mapped); this.emitArgsList([]);
          this.callImp("verin_method_call", [I32, I32, I32, I64, I64], [I64]);
          return;
        }
      }

      if (name === "map" || name === "where" || name === "filter" || name === "takeWhile" || name === "dropWhile" || name === "find" || name === "any" || name === "all") {
        const n = this.allocLocal(I32);
        const i = this.allocLocal(I32);
        const out = this.allocLocal(I64);
        this.lget(lv); this.callImp("verin_iter_len", [I64], [I32]); this.lset(n);
        if (name === "any") { this.i64(VERIN_FALSE); this.lset(out); }
        else if (name === "all") { this.i64(VERIN_TRUE); this.lset(out); }
        else if (name === "find") { this.i64(VERIN_NULL); this.lset(out); }
        else { this.pushM(); this.callImp("verin_list_new", [I32], [I64]); this.lset(out); }
        const dropping = this.allocLocal(I32);
        this.i32(1); this.lset(dropping);
        this.i32(0); this.lset(i);

        this.enterBlock(VOID);
        this.enterLoop(VOID);
        this.lget(i); this.lget(n); this.op(OP_I32_GE_S); this.brIf(1);
        const elem = this.allocLocal(I64);
        this.lget(lv); this.lget(i); this.callImp("verin_iter_get", [I64, I32], [I64]); this.lset(elem);
        this.pushM(); this.lget(elem); this.i64Store(HDR_SUBJECT);

        const pred = stage.args[0];
        if (name === "map" && pred) {
          this.pushM(); this.lget(out); this.emitValExpr(pred);
          this.callImp("verin_list_push", [I32, I64, I64], [I64]); this.op(OP_DROP);
        } else if ((name === "where" || name === "filter") && pred) {
          this.emitBoolExpr(pred);
          this.enterIf(VOID);
          this.pushM(); this.lget(out); this.lget(elem);
          this.callImp("verin_list_push", [I32, I64, I64], [I64]); this.op(OP_DROP);
          this.endBlock();
        } else if (name === "takeWhile" && pred) {
          this.emitBoolExpr(pred);
          this.op(OP_I32_EQZ); this.brIf(1);
          this.pushM(); this.lget(out); this.lget(elem);
          this.callImp("verin_list_push", [I32, I64, I64], [I64]); this.op(OP_DROP);
        } else if (name === "dropWhile" && pred) {
          this.lget(dropping);
          this.enterIf(VOID);
          this.emitBoolExpr(pred);
          this.op(OP_I32_EQZ);
          this.enterIf(VOID);
          this.i32(0); this.lset(dropping);
          this.endBlock();
          this.endBlock();
          this.lget(dropping);
          this.op(OP_I32_EQZ);
          this.enterIf(VOID);
          this.pushM(); this.lget(out); this.lget(elem);
          this.callImp("verin_list_push", [I32, I64, I64], [I64]); this.op(OP_DROP);
          this.endBlock();
        } else if (name === "find" && pred) {
          this.emitBoolExpr(pred);
          this.enterIf(VOID);
          this.lget(elem); this.lset(out);
          this.br(2);
          this.endBlock();
        } else if (name === "any" && pred) {
          this.emitBoolExpr(pred);
          this.enterIf(VOID);
          this.i64(VERIN_TRUE); this.lset(out);
          this.br(2);
          this.endBlock();
        } else if (name === "all" && pred) {
          this.emitBoolExpr(pred);
          this.op(OP_I32_EQZ);
          this.enterIf(VOID);
          this.i64(VERIN_FALSE); this.lset(out);
          this.br(2);
          this.endBlock();
        }
        this.lget(i); this.i32(1); this.op(OP_I32_ADD); this.lset(i);
        this.br(0);
        this.endBlock();
        this.endBlock();

        this.pushM(); this.lget(savedSubj); this.i64Store(HDR_SUBJECT);
        this.lget(out);
        return;
      }

      // Direct method / user-fn pipe fallback
      const fn = this.userFns.get(name);
      if (fn) {
        const fakeArgs: Expr[] = [{ kind: "ident", name: "__pipe_tmp__", span: expr.span }, ...stage.args];
        const prev = this.locals.get("__pipe_tmp__");
        this.locals.set("__pipe_tmp__", { slot: lv, kind: "val" });
        this.emitUserFnCall(fn, fakeArgs);
        if (prev) this.locals.set("__pipe_tmp__", prev); else this.locals.delete("__pipe_tmp__");
        if (fn.retAbi === "f64") this.boxF64OnStack();
        else if (fn.retAbi === "i64") { this.op(OP_F64_CONVERT_I64_S); this.op(OP_I64_REINTERPRET_F64); }
        else if (fn.retAbi === "bool") { const c = this.allocLocal(I32); this.lset(c); this.emitBoxBool(c); }
        return;
      }

      const mRaw = this.pool.internRaw(name);
      this.pushM(); this.i32(mRaw.ptr); this.i32(mRaw.len); this.lget(lv); this.emitArgsList(stage.args);
      this.callImp("verin_method_call", [I32, I32, I32, I64, I64], [I64]);
      return;
    }

    if (stage.kind === "lambda") {
      const lv = this.allocLocal(I64);
      this.emitValExpr(expr.left);
      this.lset(lv);
      const savedSubj = this.allocLocal(I64);
      this.pushM(); this.i64Load(HDR_SUBJECT); this.lset(savedSubj);
      this.pushM(); this.lget(lv); this.i64Store(HDR_SUBJECT);
      if (stage.params.length > 0) this.storeLocalOrDurableVal(stage.params[0], () => this.lget(lv));
      this.emitValExpr(stage.body);
      const out = this.allocLocal(I64);
      this.lset(out);
      this.pushM(); this.lget(savedSubj); this.i64Store(HDR_SUBJECT);
      this.lget(out);
      return;
    }

    this.i64(VERIN_NULL);
  }

  // ==================== STATEMENT EMITTERS ====================

  private storeLocalOrDurableVal(name: string, pushVal: () => void): void {
    const loc = this.locals.get(name);
    if (loc) {
      if (loc.kind === "f64") { pushVal(); this.unboxF64OnStack(); this.lset(loc.slot); return; }
      if (loc.kind === "u32") { pushVal(); this.callImp("verin_unbox_i32", [I64], [I32]); this.lset(loc.slot); return; }
      if (loc.kind === "i64") { pushVal(); this.unboxF64OnStack(); this.op(OP_I64_TRUNC_F64_S); this.lset(loc.slot); return; }
      if (loc.kind === "i1") { pushVal(); this.callImp("verin_is_truthy", [I64], [I32]); this.lset(loc.slot); return; }
      if (loc.kind === "mutptr") { this.lget(loc.slot); pushVal(); this.i64Store(0); return; }
      pushVal(); this.lset(loc.slot); return;
    }
    const df = this.lookupDurableField(name);
    if (df) {
      if (df.irType === "f64") { this.pushM(); pushVal(); this.unboxF64OnStack(); this.f64Store(this.fieldOff(df)); return; }
      this.pushM(); this.pushM(); this.i32(this.fieldOff(df)); this.op(OP_I32_ADD);
      pushVal();
      this.callImp("verin_store_durable", [I32, I32, I64], []);
      return;
    }
    pushVal(); this.op(OP_DROP);
  }

  private runDefers(isError: boolean): void {
    for (let i = this.deferStack.length - 1; i >= 0; i--) {
      const d = this.deferStack[i];
      if (d.onErrorOnly && !isError) continue;
      this.lget(d.armedLocal);
      this.enterIf(VOID);
      this.i32(0); this.lset(d.armedLocal);
      this.emitStmts(d.body);
      this.endBlock();
    }
  }

  emitStmts(stmts: Stmt[]): void {
    let i = 0;
    const isStraightLine = (st: Stmt): boolean =>
      st.kind === "assign" || st.kind === "index_assign" || st.kind === "var" || st.kind === "emit";
    while (i < stmts.length) {
      let run = 1;
      while (i + run < stmts.length && isStraightLine(stmts[i + run - 1]!)) {
        run++;
      }
      this.emitFuel(run, false);
      for (let k = 0; k < run; k++) {
        this.emitStmt(stmts[i + k]!, false);
      }
      i += run;
    }
  }

  emitReturnValExpr(expr: Expr): void {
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
      this.pushM();
      this.emitValExpr(expr.callee.object);
      this.callImp("verin_tbuf_into_str", [I32, I64], [I64]);
      return;
    }
    const rv = this.allocLocal(I64);
    this.emitValExpr(expr); this.lset(rv);
    if (
      !this.currentFnName.startsWith("__inv_check_") &&
      !this.isFreshNonAliasingExpr(expr) &&
      !(expr.kind === "ident" && this.locals.has(expr.name) && !this.paramNames.has(expr.name))
    ) {
      this.emitFreezeStructLocal(rv);
    }
    this.lget(rv);
  }

  emitStmt(stmt: Stmt, chargeFuel = true): void {
    const simdMark = this.simdEmitter.saveScratch();
    try {
      this.emitStmtInner(stmt, chargeFuel);
    } finally {
      this.simdEmitter.restoreScratch(simdMark);
    }
  }

  private emitStmtInner(stmt: Stmt, chargeFuel = true): void {
    if (chargeFuel) this.emitFuel(1, false);
    switch (stmt.kind) {
      case "var": {
        this.storeLocalOrDurableVal(stmt.decl.name, () => this.emitValExpr(stmt.decl.init));
        return;
      }
      case "assign": {
        const ssl = this.simdScalarLocals.get(stmt.name);
        if (ssl) {
          const vi = getSimdVectorInfo(ssl.simdType)!;
          if (stmt.op === "=") {
            this.simdEmitter.emitLane0I64(stmt.value, vi);
            this.lset(ssl.slot);
          } else {
            this.lget(ssl.slot);
            this.simdEmitter.emitLane0I64(stmt.value, vi);
            this.op(stmt.op === "+=" ? OP_I64_ADD : stmt.op === "-=" ? OP_I64_SUB : OP_I64_MUL);
            this.lset(ssl.slot);
          }
          return;
        }
        const sl = this.simdLocals.get(stmt.name);
        if (sl) {
          const rhsExpr: Expr =
            stmt.op === "+=" || stmt.op === "-="
              ? { kind: "binary", op: stmt.op === "+=" ? "+" : "-", left: { kind: "ident", name: stmt.name }, right: stmt.value }
              : stmt.value;
          const res = this.simdEmitter.emitSimdToLocals(rhsExpr, sl.simdType, sl.slots);
          if (res !== sl.slots) {
            for (let c = 0; c < sl.slots.length; c++) {
              this.lget(res[c]!);
              this.lset(sl.slots[c]!);
            }
          }
          return;
        }
        const loc = this.locals.get(stmt.name);
        if (loc) {
          if (loc.kind === "i1") {
            this.emitBoolExpr(stmt.value);
            this.lset(loc.slot);
            return;
          }
          if (loc.kind === "u32") {
            this.emitI32Expr(stmt.value);
            this.lset(loc.slot);
            return;
          }
          if (loc.kind === "i64") {
            if (stmt.op === "=") {
              this.emitI64Expr(stmt.value);
              this.lset(loc.slot);
            } else {
              this.lget(loc.slot);
              this.emitI64Expr(stmt.value);
              this.op(stmt.op === "+=" ? OP_I64_ADD : OP_I64_SUB);
              this.lset(loc.slot);
            }
            return;
          }
          if (loc.kind === "f64") {
            if (stmt.op === "=") { this.emitF64Expr(stmt.value); this.lset(loc.slot); }
            else {
              this.lget(loc.slot); this.emitF64Expr(stmt.value);
              this.op(stmt.op === "+=" ? OP_F64_ADD : OP_F64_SUB);
              this.lset(loc.slot);
            }
            return;
          }
          if (loc.kind === "mutptr") {
            if (stmt.op === "=") {
              if (this.tryEmitCowStructAssign(stmt.name, stmt.value, loc)) return;
              const nv = this.allocLocal(I64);
              this.emitValExpr(stmt.value); this.lset(nv);
              if (!this.isFreshNonAliasingExpr(stmt.value) && !(stmt.value.kind === "ident" && stmt.value.name === stmt.name)) {
                this.emitFreezeStructLocal(nv);
              }
              this.lget(loc.slot); this.lget(nv); this.i64Store(0);
            } else {
              const cur = this.allocLocal(I64);
              this.lget(loc.slot); this.i64Load(0); this.lset(cur);
              this.lget(loc.slot);
              this.pushM(); this.i32(stmt.op === "+=" ? 1 : 2); this.lget(cur); this.emitValExpr(stmt.value);
              this.callImp("verin_bin_op", [I32, I32, I64, I64], [I64]);
              this.i64Store(0);
            }
            return;
          }
          // Dynamic VerinVal local
          if (stmt.op === "=") {
            const sb = this.localStrBuilders.get(stmt.name);
            if (sb) {
              if (
                stmt.value.kind === "string" &&
                (stmt.value.parts.length === 0 ||
                  (stmt.value.parts.length === 1 && stmt.value.parts[0].kind === "text" && stmt.value.parts[0].value === ""))
              ) {
                this.i32(0); this.lset(sb.lenSlot);
                this.i32(1); this.lset(sb.ascSlot);
                return;
              }
              if (stmt.value.kind === "binary" && stmt.value.op === "+") {
                const chain: Expr[] = [];
                let root: Expr = stmt.value;
                while (root.kind === "binary" && root.op === "+") {
                  chain.push(root.right);
                  root = root.left;
                }
                if (root.kind === "ident" && root.name === stmt.name && chain.length >= 1) {
                  chain.reverse();
                  const emitEnsureCapConst = (addBytes: number) => {
                    const need = this.allocLocal(I32);
                    const pk = this.allocLocal(I64);
                    this.lget(sb.lenSlot); this.i32(addBytes + 1); this.op(OP_I32_ADD); this.ltee(need);
                    this.lget(sb.capSlot); this.op(OP_I32_GT_U);
                    this.enterIf(VOID);
                    this.pushM(); this.lget(sb.ptrSlot); this.lget(sb.lenSlot); this.lget(need); this.lget(sb.capSlot);
                    this.callImp("verin_sbuf_grow_pack", [I32, I32, I32, I32, I32], [I64]);
                    this.ltee(pk);
                    this.op(OP_I32_WRAP_I64); this.lset(sb.ptrSlot);
                    this.lget(pk); this.i64(32n); this.op(OP_I64_SHR_U); this.op(OP_I32_WRAP_I64); this.lset(sb.capSlot);
                    this.endBlock();
                  };
                  const emitEnsureCapSlot = (addSlot: number) => {
                    const need = this.allocLocal(I32);
                    const pk = this.allocLocal(I64);
                    this.lget(sb.lenSlot); this.lget(addSlot); this.op(OP_I32_ADD); this.i32(1); this.op(OP_I32_ADD); this.ltee(need);
                    this.lget(sb.capSlot); this.op(OP_I32_GT_U);
                    this.enterIf(VOID);
                    this.pushM(); this.lget(sb.ptrSlot); this.lget(sb.lenSlot); this.lget(need); this.lget(sb.capSlot);
                    this.callImp("verin_sbuf_grow_pack", [I32, I32, I32, I32, I32], [I64]);
                    this.ltee(pk);
                    this.op(OP_I32_WRAP_I64); this.lset(sb.ptrSlot);
                    this.lget(pk); this.i64(32n); this.op(OP_I64_SHR_U); this.op(OP_I32_WRAP_I64); this.lset(sb.capSlot);
                    this.endBlock();
                  };
                  const isSingleBytePart = (p: Expr): boolean =>
                    WasmFnEmitter.getSingleAsciiByteLit(p) !== null || WasmFnEmitter.matchSingleByteSlice(p) !== null;
                  const emitByteSlot = (p: Expr): { lit?: number; slot?: number } => {
                    const bLit = WasmFnEmitter.getSingleAsciiByteLit(p);
                    if (bLit !== null) return { lit: bLit };
                    const sl1 = WasmFnEmitter.matchSingleByteSlice(p)!;
                    const slot = this.allocLocal(I32);
                    this.emitStrByteI32(sl1.obj, sl1.start);
                    this.lset(slot);
                    return { slot };
                  };
                  const emitByteBatch = (items: Array<{ lit?: number; slot?: number }>) => {
                    const singleDyn = items.length === 1 && items[0].slot !== undefined;
                    if (singleDyn) {
                      this.lget(items[0].slot!); this.i32(0); this.op(OP_I32_GE_S);
                      this.enterIf(VOID);
                    }
                    emitEnsureCapConst(items.length);
                    const dst = this.allocLocal(I32);
                    this.lget(sb.ptrSlot); this.lget(sb.lenSlot); this.op(OP_I32_ADD); this.lset(dst);
                    for (let bi = 0; bi < items.length; bi++) {
                      const it = items[bi];
                      this.lget(dst);
                      if (it.lit !== undefined) {
                        this.i32(it.lit);
                      } else {
                        this.lget(it.slot!);
                      }
                      this.u8Store(bi);
                      if (it.slot !== undefined) {
                        this.lget(sb.ascSlot); this.lget(it.slot); this.i32(128); this.op(OP_I32_LT_U); this.op(OP_I32_AND); this.lset(sb.ascSlot);
                      }
                    }
                    this.lget(sb.lenSlot); this.i32(items.length); this.op(OP_I32_ADD); this.lset(sb.lenSlot);
                    if (singleDyn) this.endBlock();
                  };
                  const filtered = chain.filter(
                    (part) =>
                      !(
                        part.kind === "string" &&
                        (part.parts.length === 0 || (part.parts.length === 1 && part.parts[0].kind === "text" && part.parts[0].value === ""))
                      ),
                  );
                  for (let ci = 0; ci < filtered.length; ci++) {
                    const part = filtered[ci];
                    if (isSingleBytePart(part)) {
                      let runLen = 1;
                      while (runLen < 3 && ci + runLen < filtered.length && isSingleBytePart(filtered[ci + runLen])) {
                        runLen++;
                      }
                      const items: Array<{ lit?: number; slot?: number }> = [];
                      for (let r = 0; r < runLen; r++) items.push(emitByteSlot(filtered[ci + r]));
                      emitByteBatch(items);
                      ci += runLen - 1;
                      continue;
                    }
                    // Builder-to-builder (`out = out + cur`) via inline WASM memory.copy!
                    if (part.kind === "ident" && this.localStrBuilders.has(part.name) && part.name !== stmt.name) {
                      const srcSb = this.localStrBuilders.get(part.name)!;
                      this.lget(srcSb.lenSlot); this.i32(0); this.op(OP_I32_GT_U);
                      this.enterIf(VOID);
                      emitEnsureCapSlot(srcSb.lenSlot);
                      this.lget(sb.ptrSlot); this.lget(sb.lenSlot); this.op(OP_I32_ADD);
                      this.lget(srcSb.ptrSlot);
                      this.lget(srcSb.lenSlot);
                      this.op(0xfc, 0x0a, 0x00, 0x00); // memory.copy 0 0
                      this.lget(sb.lenSlot); this.lget(srcSb.lenSlot); this.op(OP_I32_ADD); this.lset(sb.lenSlot);
                      this.lget(sb.ascSlot); this.lget(srcSb.ascSlot); this.op(OP_I32_AND); this.lset(sb.ascSlot);
                      this.endBlock();
                      continue;
                    }
                    // Slice append (`out = out + s.slice(a, b)`) via inline memory.copy!
                    if (
                      part.kind === "call" &&
                      part.callee.kind === "prop" &&
                      part.callee.prop === "slice" &&
                      (part.args.length === 1 || part.args.length === 2)
                    ) {
                      const sv = this.allocLocal(I64);
                      const sp = this.allocLocal(I32);
                      const slen = this.allocLocal(I32);
                      const st = this.allocLocal(I32);
                      const en = this.allocLocal(I32);
                      const clen = this.allocLocal(I32);
                      this.emitValExpr(part.callee.object); this.ltee(sv);
                      this.i64(VERIN_TAG_MASK); this.op(OP_I64_AND); this.i64(VERIN_TAG_STR); this.op(OP_I64_NE);
                      this.enterIf(VOID);
                      this.pushM(); this.lget(sv); this.callImp("verin_to_str", [I32, I64], [I64]); this.lset(sv);
                      this.endBlock();
                      this.lget(sv); this.op(OP_I32_WRAP_I64); this.ltee(sp);
                      this.i32Load(4); this.lset(slen);
                      this.emitI32Expr(part.args[0]); this.lset(st);
                      if (part.args.length === 2) { this.emitI32Expr(part.args[1]); this.lset(en); }
                      else { this.lget(slen); this.lset(en); }
                      // Clamp negative / OOB start & end
                      this.lget(st); this.i32(0); this.op(OP_I32_LT_S);
                      this.enterIf(VOID); this.lget(st); this.lget(slen); this.op(OP_I32_ADD); this.lset(st); this.endBlock();
                      this.lget(st); this.i32(0); this.op(OP_I32_LT_S);
                      this.enterIf(VOID); this.i32(0); this.lset(st); this.endBlock();
                      this.lget(st); this.lget(slen); this.op(OP_I32_GT_S);
                      this.enterIf(VOID); this.lget(slen); this.lset(st); this.endBlock();
                      this.lget(en); this.i32(0); this.op(OP_I32_LT_S);
                      this.enterIf(VOID); this.lget(en); this.lget(slen); this.op(OP_I32_ADD); this.lset(en); this.endBlock();
                      this.lget(en); this.lget(slen); this.op(OP_I32_GT_S);
                      this.enterIf(VOID); this.lget(slen); this.lset(en); this.endBlock();
                      this.lget(en); this.lget(st); this.op(OP_I32_GT_S);
                      this.enterIf(VOID);
                      this.lget(en); this.lget(st); this.op(OP_I32_SUB); this.lset(clen);
                      emitEnsureCapSlot(clen);
                      this.lget(sb.ptrSlot); this.lget(sb.lenSlot); this.op(OP_I32_ADD);
                      this.lget(sp); this.i32Load(16); this.lget(st); this.op(OP_I32_ADD);
                      this.lget(clen);
                      this.op(0xfc, 0x0a, 0x00, 0x00); // memory.copy 0 0
                      this.lget(sb.lenSlot); this.lget(clen); this.op(OP_I32_ADD); this.lset(sb.lenSlot);
                      this.lget(sb.ascSlot); this.lget(sp); this.i32Load(8); this.i32(1); this.op(OP_I32_AND); this.op(OP_I32_AND); this.lset(sb.ascSlot);
                      this.endBlock();
                      continue;
                    }
                    // General value append (`out = out + line` / `stack[i]`) via inline memory.copy!
                    const sv = this.allocLocal(I64);
                    const sp = this.allocLocal(I32);
                    const slen = this.allocLocal(I32);
                    this.emitValExpr(part); this.ltee(sv);
                    this.i64(VERIN_TAG_MASK); this.op(OP_I64_AND); this.i64(VERIN_TAG_STR); this.op(OP_I64_NE);
                    this.enterIf(VOID);
                    this.pushM(); this.lget(sv); this.callImp("verin_to_str", [I32, I64], [I64]); this.lset(sv);
                    this.endBlock();
                    this.lget(sv); this.op(OP_I32_WRAP_I64); this.ltee(sp);
                    this.i32Load(4); this.ltee(slen);
                    this.i32(0); this.op(OP_I32_GT_U);
                    this.enterIf(VOID);
                    emitEnsureCapSlot(slen);
                    this.lget(sb.ptrSlot); this.lget(sb.lenSlot); this.op(OP_I32_ADD);
                    this.lget(sp); this.i32Load(16);
                    this.lget(slen);
                    this.op(0xfc, 0x0a, 0x00, 0x00); // memory.copy 0 0
                    this.lget(sb.lenSlot); this.lget(slen); this.op(OP_I32_ADD); this.lset(sb.lenSlot);
                    this.lget(sb.ascSlot); this.lget(sp); this.i32Load(8); this.i32(1); this.op(OP_I32_AND); this.op(OP_I32_AND); this.lset(sb.ascSlot);
                    this.endBlock();
                  }
                  return;
                }
              }
            }
            // Hot local string/list append optimization: `s = s + a + b + ...`
            if (stmt.value.kind === "binary" && stmt.value.op === "+") {
              if (isWasmBetEnabled("wasm_chained_str_append", true)) {
                const chain: Expr[] = [];
                let root: Expr = stmt.value;
                while (root.kind === "binary" && root.op === "+") {
                  chain.push(root.right);
                  root = root.left;
                }
                if (root.kind === "ident" && root.name === stmt.name && chain.length >= 1) {
                  chain.reverse();
                  const coalesce = isWasmBetEnabled("wasm_coalesce_str_append_bytes", true);
                  const emitSingleBytePart = (part: Expr): boolean => {
                    const bLit = WasmFnEmitter.getSingleAsciiByteLit(part);
                    if (bLit !== null) {
                      this.i32(bLit);
                      return true;
                    }
                    const sl1 = WasmFnEmitter.matchSingleByteSlice(part);
                    if (sl1) {
                      this.emitStrByteI32(sl1.obj, sl1.start);
                      return true;
                    }
                    return false;
                  };
                  const isSingleBytePart = (part: Expr): boolean =>
                    WasmFnEmitter.getSingleAsciiByteLit(part) !== null || WasmFnEmitter.matchSingleByteSlice(part) !== null;
                  const filtered = chain.filter(
                    (part) =>
                      !(
                        part.kind === "string" &&
                        (part.parts.length === 0 || (part.parts.length === 1 && part.parts[0].kind === "text" && part.parts[0].value === ""))
                      ),
                  );
                  for (let ci = 0; ci < filtered.length; ci++) {
                    const part = filtered[ci];
                    if (coalesce && isSingleBytePart(part)) {
                      let runLen = 1;
                      while (runLen < 3 && ci + runLen < filtered.length && isSingleBytePart(filtered[ci + runLen])) {
                        runLen++;
                      }
                      if (runLen === 3) {
                        this.pushM(); this.lget(loc.slot);
                        emitSingleBytePart(filtered[ci]);
                        emitSingleBytePart(filtered[ci + 1]);
                        emitSingleBytePart(filtered[ci + 2]);
                        this.callImp("verin_str_append_bytes3", [I32, I64, I32, I32, I32], [I64]);
                        this.lset(loc.slot);
                        ci += 2;
                        continue;
                      }
                      if (runLen === 2) {
                        this.pushM(); this.lget(loc.slot);
                        emitSingleBytePart(filtered[ci]);
                        emitSingleBytePart(filtered[ci + 1]);
                        this.callImp("verin_str_append_bytes2", [I32, I64, I32, I32], [I64]);
                        this.lset(loc.slot);
                        ci += 1;
                        continue;
                      }
                    }
                    const bLit = WasmFnEmitter.getSingleAsciiByteLit(part);
                    if (bLit !== null) {
                      this.pushM(); this.lget(loc.slot); this.i32(bLit);
                      this.callImp("verin_str_append_byte", [I32, I64, I32], [I64]);
                      this.lset(loc.slot);
                      continue;
                    }
                    const sl1 = WasmFnEmitter.matchSingleByteSlice(part);
                    if (sl1) {
                      this.pushM(); this.lget(loc.slot);
                      this.emitStrByteI32(sl1.obj, sl1.start);
                      this.callImp("verin_str_append_byte", [I32, I64, I32], [I64]);
                      this.lset(loc.slot);
                      continue;
                    }
                    if (
                      part.kind === "call" &&
                      part.callee.kind === "prop" &&
                      part.callee.prop === "slice" &&
                      (part.args.length === 1 || part.args.length === 2)
                    ) {
                      this.pushM(); this.lget(loc.slot); this.emitValExpr(part.callee.object);
                      this.emitI32Expr(part.args[0]);
                      if (part.args.length === 2) this.emitI32Expr(part.args[1]);
                      else this.i32(2147483647);
                      this.callImp("verin_str_append_slice", [I32, I64, I64, I32, I32], [I64]);
                      this.lset(loc.slot);
                      continue;
                    }
                    this.pushM(); this.lget(loc.slot); this.emitValExpr(part);
                    this.callImp("verin_str_append_local", [I32, I64, I64], [I64]);
                    this.lset(loc.slot);
                  }
                  return;
                }
              }
              if (stmt.value.left.kind === "ident" && stmt.value.left.name === stmt.name) {
                this.pushM(); this.lget(loc.slot); this.emitValExpr(stmt.value.right);
                this.callImp("verin_str_append_local", [I32, I64, I64], [I64]);
                this.lset(loc.slot);
                return;
              }
            }
            if (
              stmt.value.kind === "call" &&
              stmt.value.callee.kind === "prop" &&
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
              this.pushM(); this.lget(loc.slot);
              this.callImp("verin_list_pop_local", [I32, I64], [I64]);
              this.lset(loc.slot);
              return;
            }
            if (stmt.value.kind === "list" && stmt.value.items.length === 2 && stmt.value.items[0].kind === "spread" && stmt.value.items[0].expr.kind === "ident" && stmt.value.items[0].expr.name === stmt.name) {
              this.pushM(); this.lget(loc.slot); this.emitValExpr(stmt.value.items[1]);
              this.callImp("verin_list_append_local", [I32, I64, I64], [I64]);
              this.lset(loc.slot);
              return;
            }
            if (
              this.readOnlyBytesViewLocals.has(stmt.name) &&
              stmt.value.kind === "call" &&
              stmt.value.callee.kind === "ident" &&
              stmt.value.callee.name === "bytes" &&
              stmt.value.args.length === 1 &&
              stmt.value.namedArgs.length === 0
            ) {
              this.pushM();
              this.emitValExpr(stmt.value.args[0]!);
              this.callImp("verin_tbuf_view_str", [I32, I64], [I64]);
              this.lset(loc.slot);
              if (this.hoistedLocalTbufInit.has(stmt.name)) {
                const ht = this.hoistedTbufs.get(stmt.name)!;
                const ptr = this.simdEmitter.allocI32();
                this.lget(loc.slot); this.op(OP_I32_WRAP_I64); this.ltee(ptr);
                this.i32Load(4); this.lset(ht.lenSlot);
                this.lget(ptr); this.i32Load(20); this.lset(ht.dpSlot);
              }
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
              const szSlot = this.simdEmitter.allocI32();
              this.pushM();
              this.emitI32Expr(stmt.value.sizeExpr);
              this.ltee(szSlot);
              this.lget(szSlot);
              this.callImp("verin_tbuf_new_uninit_u8", [I32, I32, I32], [I64]);
              this.lset(loc.slot);
              if (this.hoistedLocalTbufInit.has(stmt.name)) {
                const ht = this.hoistedTbufs.get(stmt.name)!;
                const ptr = this.simdEmitter.allocI32();
                this.lget(loc.slot); this.op(OP_I32_WRAP_I64); this.ltee(ptr);
                this.i32Load(4); this.lset(ht.lenSlot);
                this.lget(ptr); this.i32Load(20); this.lset(ht.dpSlot);
              }
              return;
            }
            if (this.tryEmitCowStructAssign(stmt.name, stmt.value, loc)) return;
            this.emitValExpr(stmt.value); this.lset(loc.slot);
            if (!this.isFreshNonAliasingExpr(stmt.value) && !(stmt.value.kind === "ident" && stmt.value.name === stmt.name)) {
              this.emitFreezeStructLocal(loc.slot);
            }
            if (this.hoistedLocalTbufInit.has(stmt.name)) {
              const ht = this.hoistedTbufs.get(stmt.name)!;
              const ptr = this.simdEmitter.allocI32();
              this.lget(loc.slot); this.op(OP_I32_WRAP_I64); this.ltee(ptr);
              this.i32Load(4); this.lset(ht.lenSlot);
              this.lget(ptr); this.i32Load(20); this.lset(ht.dpSlot);
            }
          } else {
            this.pushM(); this.i32(stmt.op === "+=" ? 1 : 2); this.lget(loc.slot); this.emitValExpr(stmt.value);
            this.callImp("verin_bin_op", [I32, I32, I64, I64], [I64]);
            this.lset(loc.slot);
          }
          return;
        }
        // Durable field
        const df = this.lookupDurableField(stmt.name);
        if (!df) return;
        const off = this.fieldOff(df);
        if (df.irType === "f64") {
          this.pushM();
          if (stmt.op === "=") {
            this.emitF64Expr(stmt.value);
          } else {
            this.pushM(); this.f64Load(off); this.emitF64Expr(stmt.value);
            this.op(stmt.op === "+=" ? OP_F64_ADD : OP_F64_SUB);
          }
          this.f64Store(off);
          return;
        }
        // Durable CoW O(1) list append / shift / record set optimizations!
        if (stmt.op === "=" && stmt.value.kind === "list" && stmt.value.items.length === 2 && stmt.value.items[0].kind === "spread" && stmt.value.items[0].expr.kind === "ident" && stmt.value.items[0].expr.name === stmt.name) {
          this.pushM(); this.pushM(); this.i32(off); this.op(OP_I32_ADD); this.emitValExpr(stmt.value.items[1]);
          this.callImp("verin_list_append_durable", [I32, I32, I64], []);
          return;
        }
        if (stmt.op === "=") {
          if (isWasmBetEnabled("wasm_inline_store_durable_prim", true)) {
            const nv = this.allocLocal(I64);
            const ov = this.allocLocal(I64);
            this.emitValExpr(stmt.value); this.lset(nv);
            this.pushM(); this.i64Load(off); this.lset(ov);
            this.lget(ov); this.lget(nv); this.op(OP_I64_NE);
            this.enterIf(VOID);
            this.lget(nv); this.i64(VERIN_TAG_STR); this.op(OP_I64_LT_U);
            this.lget(ov); this.i64(VERIN_TAG_STR); this.op(OP_I64_LT_U);
            this.op(OP_I32_AND);
            this.enterIf(VOID);
            this.pushM(); this.lget(nv); this.i64Store(off);
            this.emitElse();
            this.pushM(); this.pushM(); this.i32(off); this.op(OP_I32_ADD); this.lget(nv);
            this.callImp("verin_store_durable", [I32, I32, I64], []);
            this.endBlock();
            this.endBlock();
          } else {
            this.pushM(); this.pushM(); this.i32(off); this.op(OP_I32_ADD); this.emitValExpr(stmt.value);
            this.callImp("verin_store_durable", [I32, I32, I64], []);
          }
        } else {
          const nv = this.allocLocal(I64);
          this.pushM(); this.i32(stmt.op === "+=" ? 1 : 2);
          this.pushM(); this.i64Load(off);
          this.emitValExpr(stmt.value);
          this.callImp("verin_bin_op", [I32, I32, I64, I64], [I64]);
          this.lset(nv);
          this.pushM(); this.pushM(); this.i32(off); this.op(OP_I32_ADD); this.lget(nv);
          this.callImp("verin_store_durable", [I32, I32, I64], []);
        }
        return;
      }
      case "index_assign": {
        // Durable typed array CoW guard before in-place index mutation (elided when machine never uses `transact`)
        if (stmt.target.kind === "ident" && !this.locals.has(stmt.target.name) && (!isWasmBetEnabled("wasm_i64_byte_tbuf_divmod", true) || this.ir.hasTransact)) {
          const df = this.lookupDurableField(stmt.target.name);
          if (df && df.irType === "val") {
            this.pushM(); this.pushM(); this.i32(this.fieldOff(df)); this.op(OP_I32_ADD);
            this.callImp("verin_tbuf_cow_durable", [I32, I32], []);
          }
        }
        const soaCol = stmt.target.kind === "prop" ? this.resolveSoaCol(stmt.target) : undefined;
        const sfNumElem = stmt.target.kind === "prop" && !soaCol ? this.resolveStructNumArrayField(stmt.target) : undefined;
        const isNumArr =
          soaCol !== undefined ||
          sfNumElem !== undefined ||
          (stmt.target.kind === "ident" &&
            (this.localNumArrays.has(stmt.target.name) || this.ir.durableNumArrays.has(stmt.target.name)));
        if (isNumArr && stmt.op === "=") {
          const hKey = soaCol ? soaCol.key : stmt.target.kind === "ident" ? stmt.target.name : "";
          const ht = hKey ? this.hoistedLoopTbufs.get(hKey) : undefined;
          const aff = ht ? this.matchHoistedIterAffine(stmt.index, ht.iterVar) : undefined;
          if (ht && aff && aff.stride === ht.stride && aff.off >= ht.minOff && aff.off <= ht.maxOff) {
            if (ht.elemType === "f64") {
              this.lget(ht.dpLocal); this.emitI32Expr(stmt.index); this.i32(3); this.op(OP_I32_SHL, OP_I32_ADD);
              this.emitF64Expr(stmt.value);
              this.f64Store(0);
            } else if (ht.elemType === "f32") {
              this.lget(ht.dpLocal); this.emitI32Expr(stmt.index); this.i32(2); this.op(OP_I32_SHL, OP_I32_ADD);
              this.emitF64Expr(stmt.value);
              this.op(OP_F32_DEMOTE_F64);
              this.f32Store(0);
            } else if (ht.elemType === "u8") {
              this.lget(ht.dpLocal); this.emitI32Expr(stmt.index); this.op(OP_I32_ADD);
              this.emitI32Expr(stmt.value);
              this.u8Store(0);
            } else {
              this.lget(ht.dpLocal); this.emitI32Expr(stmt.index); this.i32(2); this.op(OP_I32_SHL, OP_I32_ADD);
              this.emitI32Expr(stmt.value);
              this.i32Store(0);
            }
            return;
          }
          const elemTy = soaCol ? soaCol.elemType : sfNumElem ?? (this.localNumArrays.get(hKey) ?? this.ir.durableNumArrays.get(hKey));
          if (
            isWasmBetEnabled("wasm_i64_byte_tbuf_divmod", true) &&
            (elemTy === "u8" || elemTy === "i32" || elemTy === "u32") &&
            this.isKnownI64Expr(stmt.value)
          ) {
            const tv = this.allocLocal(I64);
            const ptr = this.allocLocal(I32);
            const idx = this.allocLocal(I32);
            const valI64 = this.allocLocal(I64);
            this.emitValExpr(stmt.target); this.lset(tv);
            this.emitI32Expr(stmt.index); this.lset(idx);
            this.emitI64Expr(stmt.value); this.lset(valI64);
            this.lget(tv); this.i64(VERIN_TAG_MASK); this.op(OP_I64_AND); this.i64(0xfffe000000000000n); this.op(OP_I64_EQ);
            this.enterIf(VOID);
            this.lget(tv); this.op(OP_I32_WRAP_I64); this.lset(ptr);
            this.lget(idx); this.lget(ptr); this.i32Load(4); this.op(OP_I32_LT_U);
            this.enterIf(VOID);
            if (elemTy === "u8") {
              this.lget(ptr); this.i32Load(20); this.lget(idx); this.op(OP_I32_ADD);
              this.lget(valI64); this.op(OP_I32_WRAP_I64); this.u8Store(0);
            } else {
              this.lget(ptr); this.i32Load(20); this.lget(idx); this.i32(2); this.op(OP_I32_SHL); this.op(OP_I32_ADD);
              this.lget(valI64); this.op(OP_I32_WRAP_I64); this.i32Store(0);
            }
            this.endBlock();
            this.emitElse();
            this.lget(tv); this.lget(idx); this.lget(valI64); this.op(OP_F64_CONVERT_I64_S);
            this.callImp("verin_tbuf_set_f64", [I64, I32, F64], []);
            this.endBlock();
            return;
          }
          if (elemTy === "u8" || elemTy === "i32" || elemTy === "u32" || elemTy === "f32" || elemTy === "f64") {
            const tv = this.allocLocal(I64);
            const ptr = this.allocLocal(I32);
            const idx = this.allocLocal(I32);
            const val = this.allocLocal(F64);
            this.emitValExpr(stmt.target); this.lset(tv);
            this.emitI32Expr(stmt.index); this.lset(idx);
            this.emitF64Expr(stmt.value); this.lset(val);
            this.lget(tv); this.i64(VERIN_TAG_MASK); this.op(OP_I64_AND); this.i64(0xfffe000000000000n); this.op(OP_I64_EQ);
            this.enterIf(VOID);
            this.lget(tv); this.op(OP_I32_WRAP_I64); this.lset(ptr);
            this.lget(idx); this.lget(ptr); this.i32Load(4); this.op(OP_I32_LT_U);
            this.enterIf(VOID);
            if (elemTy === "u8") {
              this.lget(ptr); this.i32Load(20); this.lget(idx); this.op(OP_I32_ADD);
              this.lget(val); this.f64ToI32(); this.u8Store(0);
            } else if (elemTy === "i32") {
              this.lget(ptr); this.i32Load(20); this.lget(idx); this.i32(2); this.op(OP_I32_SHL); this.op(OP_I32_ADD);
              this.lget(val); this.f64ToI32(); this.i32Store(0);
            } else if (elemTy === "u32") {
              this.lget(ptr); this.i32Load(20); this.lget(idx); this.i32(2); this.op(OP_I32_SHL); this.op(OP_I32_ADD);
              this.lget(val); this.f64ToI32(); this.i32Store(0);
            } else if (elemTy === "f32") {
              this.lget(ptr); this.i32Load(20); this.lget(idx); this.i32(2); this.op(OP_I32_SHL); this.op(OP_I32_ADD);
              this.lget(val); this.op(OP_F32_DEMOTE_F64); this.f32Store(0);
            } else {
              this.lget(ptr); this.i32Load(20); this.lget(idx); this.i32(3); this.op(OP_I32_SHL); this.op(OP_I32_ADD);
              this.lget(val); this.f64Store(0);
            }
            this.endBlock();
            this.emitElse();
            this.lget(tv); this.lget(idx); this.lget(val);
            this.callImp("verin_tbuf_set_f64", [I64, I32, F64], []);
            this.endBlock();
            return;
          }
          this.emitValExpr(stmt.target);
          this.emitI32Expr(stmt.index);
          this.emitF64Expr(stmt.value);
          this.callImp("verin_tbuf_set_f64", [I64, I32, F64], []);
          return;
        }
        const objSlot = this.allocLocal(I64);
        const resSlot = this.allocLocal(I64);
        if (stmt.target.kind === "ident" && !this.locals.has(stmt.target.name)) {
          const df = this.lookupDurableField(stmt.target.name);
          if (df && df.irType !== "f64") {
            const opCode = stmt.op === "=" ? 0 : stmt.op === "+=" ? 1 : 2;
            this.pushM(); this.pushM(); this.i32(this.fieldOff(df)); this.op(OP_I32_ADD);
            this.emitValExpr(stmt.index); this.i32(opCode); this.emitValExpr(stmt.value);
            this.callImp("verin_list_set_durable", [I32, I32, I64, I32, I64], []);
            return;
          }
        }
        const opCode = stmt.op === "=" ? 0 : stmt.op === "+=" ? 1 : 2;
        this.emitValExpr(stmt.target);
        this.lset(objSlot);
        this.pushM();
        this.lget(objSlot);
        this.emitValExpr(stmt.index);
        this.i32(opCode);
        this.emitValExpr(stmt.value);
        this.callImp("verin_index_set_dyn", [I32, I64, I64, I32, I64], [I64]);
        this.lset(resSlot);

        this.lget(resSlot);
        this.lget(objSlot);
        this.op(OP_I64_NE);
        this.enterIf(VOID);
        const storeBack = (target: Expr, valSlot: number) => {
          if (target.kind === "ident") {
            const loc = this.locals.get(target.name);
            if (loc && loc.kind === "mutptr") {
              this.lget(loc.slot);
              this.lget(valSlot);
              this.i64Store(0);
              return;
            }
            if (loc && loc.kind === "val") {
              this.lget(valSlot);
              this.lset(loc.slot);
              return;
            }
            const df = this.lookupDurableField(target.name);
            if (df && df.irType === "val") {
              this.pushM();
              this.pushM();
              this.i32(this.fieldOff(df));
              this.op(OP_I32_ADD);
              this.lget(valSlot);
              this.callImp("verin_store_durable", [I32, I32, I64], []);
            }
            return;
          }
          if (target.kind === "index" || target.kind === "prop") {
            const nextSlot = this.allocLocal(I64);
            this.pushM();
            this.emitValExpr(target.object);
            if (target.kind === "index") {
              this.emitValExpr(target.index);
            } else {
              this.emitValExpr({ kind: "string", parts: [{ kind: "text", value: target.prop }], span: target.span });
            }
            this.i32(0);
            this.lget(valSlot);
            this.callImp("verin_index_set_dyn", [I32, I64, I64, I32, I64], [I64]);
            this.lset(nextSlot);
            storeBack(target.object, nextSlot);
          }
        };
        storeBack(stmt.target, resSlot);
        this.endBlock();
        return;
      }
      case "if": {
        this.emitBoolExpr(stmt.cond);
        this.enterIf(VOID);
        this.emitStmts(stmt.thenBranch);
        if (stmt.elseBranch.length > 0) {
          this.emitElse();
          this.emitStmts(stmt.elseBranch);
        }
        this.endBlock();
        return;
      }
      case "for": {
        // Fast path 1: `for i in start..end` / `start..=end` (unboxed i32 loop!)
        if (stmt.iterable.kind === "range") {
          // Cycle 63: Monotonic bounded `while` fast-path (`while i + K <= n { ... i += S; j += T }`).
          // Hoists fuel ONCE before the loop and eliminates the dummy `0..2147483647` counter & per-iteration fuel check!
          if (
            this.ir.mode === "fast" &&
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
            const trailingSteps: Array<{ name: string; dir: 1 | -1; step: number }> = [];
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
                const loc = this.locals.get(st.name);
                if (loc && loc.kind === "i64") {
                  trailingSteps.push({ name: st.name, dir: st.op === "+=" ? 1 : -1, step: Math.trunc(st.value.value) });
                  seenTrail.add(st.name);
                  continue;
                }
              }
              break;
            }
            if (trailingSteps.length > 0) {
              const assignedCounts = new Map<string, number>();
              const assignedInBody = new Set<string>();
              let unsafeInner = false;
              const scanBody = (ss: Stmt[]) => {
                for (let idx = 0; idx < ss.length; idx++) {
                  const st = ss[idx]!;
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
                if (ex.kind !== "binary") return null;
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
                    } else if (cand.dir === 1 && (c.op === ">" || c.op === ">=")) {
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
                    } else if (cand.dir === -1 && (c.op === "<" || c.op === "<=")) {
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
                if (this.ir.fuelMetering !== "off") {
                  const span64 = this.allocLocal(I64);
                  const trips32 = this.allocLocal(I32);
                  if (matched.dir === 1) {
                    this.emitI64Expr(matched.boundExpr);
                    this.emitI64Expr({ kind: "ident", name: matched.name, span: stmt.span });
                  } else {
                    this.emitI64Expr({ kind: "ident", name: matched.name, span: stmt.span });
                    this.emitI64Expr(matched.boundExpr);
                  }
                  this.op(OP_I64_SUB);
                  const adjConst = (matched.inclusive ? 1 : 0) - matched.off;
                  if (adjConst !== 0) {
                    this.i64(BigInt(adjConst));
                    this.op(OP_I64_ADD);
                  }
                  this.ltee(span64);
                  this.i64(0n);
                  this.op(OP_I64_GT_S);
                  this.enterIf(VOID);
                  if (matched.step > 1) {
                    this.lget(span64);
                    this.i64(1n);
                    this.op(OP_I64_SUB);
                    if ((matched.step & (matched.step - 1)) === 0) {
                      this.i64(BigInt(Math.round(Math.log2(matched.step))));
                      this.op(OP_I64_SHR_U);
                    } else {
                      this.i64(BigInt(matched.step));
                      this.op(OP_I64_DIV_S);
                    }
                    this.i64(1n);
                    this.op(OP_I64_ADD);
                    this.lset(span64);
                  }
                  this.lget(span64);
                  this.i64(2147483647n);
                  this.op(OP_I64_GT_U);
                  this.enterIf(I32);
                  this.i32(2147483647);
                  this.emitElse();
                  this.lget(span64);
                  this.op(OP_I32_WRAP_I64);
                  this.endBlock();
                  this.lset(trips32);
                  this.emitFuelDyn(trips32);
                  this.endBlock();
                }
                this.enterBlock(VOID); // break target
                const breakDepth = this.depth;
                this.enterLoop(VOID);
                const loopDepth = this.depth;
                this.emitBoolExpr(whileCond);
                this.op(OP_I32_EQZ);
                this.brIf(1); // break out
                this.loops.push({ breakDepth, continueDepth: loopDepth });
                this.emitStmts(bodyRest);
                this.loops.pop();
                this.br(this.depth - loopDepth);
                this.endBlock(); // loop
                this.endBlock(); // break target
                return;
              }
            }
          }
          const idx = this.allocLocal(I32);
          const end = this.allocLocal(I32);
          this.emitI32Expr(stmt.iterable.start); this.lset(idx);
          this.emitI32Expr(stmt.iterable.end); this.lset(end);
          if (this.ir.mode === "fast" && this.ir.fuelMetering !== "off" && !stmt.noFuelHoist && !this.hoistedFuelLoops.has(stmt)) {
            let innerExtra = 0;
            if (isWasmBetEnabled("wasm_hoist_const_inner_fuel", true)) {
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
            const mult = 1 + innerExtra;
            const constOuter =
              isWasmBetEnabled("wasm_hoist_const_inner_fuel", true) &&
              stmt.iterable.start.kind === "int" &&
              stmt.iterable.end.kind === "int"
                ? (stmt.iterable.inclusive
                    ? Math.trunc(stmt.iterable.end.value) - Math.trunc(stmt.iterable.start.value) + 1
                    : Math.trunc(stmt.iterable.end.value) - Math.trunc(stmt.iterable.start.value))
                : null;
            if (constOuter !== null && constOuter >= 0 && constOuter * mult <= 1000000) {
              if (constOuter * mult > 0) this.emitFuel(constOuter * mult, true);
            } else {
              const span = this.allocLocal(I32);
              this.lget(end); this.lget(idx); this.op(OP_I32_SUB);
              if (stmt.iterable.inclusive) { this.i32(1); this.op(OP_I32_ADD); }
              this.lset(span);
              if (mult > 1) {
                this.lget(span); this.i32(0); this.op(OP_I32_GT_S);
                this.enterIf(VOID);
                const s64 = this.allocLocal(I64);
                this.lget(span); this.op(OP_I64_EXTEND_I32_U); this.i64(BigInt(mult)); this.op(OP_I64_MUL);
                this.ltee(s64);
                this.i64(2147483647n); this.op(OP_I64_GT_U);
                this.enterIf(I32);
                this.i32(2147483647);
                this.emitElse();
                this.lget(s64); this.op(OP_I32_WRAP_I64);
                this.endBlock();
                this.lset(span);
                this.endBlock();
              }
              this.emitFuelDyn(span);
            }
          }
          // Bet 132 + Bet 152 + Bet 154: Loop-invariant affine typed-array, soa column, & str.byte(i) `(dp, len)` hoisting in Fast i64 WASM!
          const hoistArrays: Array<{ key: string; targetExpr: Expr; rootName: string; elemType: string; ek: number; stride: number; minOff: number; maxOff: number }> = [];
          const hoistStrs: string[] = [];
          const EK_MAP: Record<string, number> = { u8: 0, u32: 4, i32: 5, f32: 8, f64: 9 };
          if (this.ir.mode === "fast" && !stmt.noFuelHoist && stmt.iterVar !== "_" && this.hoistedLoopTbufs.size === 0) {
            const cands = new Map<string, { targetExpr: Expr; rootName: string; elemType: string; ek: number; stride: number; minOff: number; maxOff: number }>();
            const strCands = new Set<string>();
            const tainted = new Set<string>();
            let hasNested = false;
            const getElem = (name: string, forWrite: boolean): string | undefined => {
              const locE = this.localNumArrays.get(name);
              if (locE && locE in EK_MAP) return locE;
              if (!this.locals.has(name)) {
                const durE = this.ir.durableNumArrays.get(name);
                if (durE && durE in EK_MAP && (!forWrite || !this.ir.hasTransact)) return durE;
              }
              return undefined;
            };
            const rec = (key: string, targetExpr: Expr, rootName: string, elemType: string, stride: number, off: number) => {
              if (!(elemType in EK_MAP)) return;
              const prev = cands.get(key);
              if (!prev) cands.set(key, { targetExpr, rootName, elemType, ek: EK_MAP[elemType]!, stride, minOff: off, maxOff: off });
              else if (prev.stride !== stride) tainted.add(rootName);
              else {
                if (off < prev.minOff) prev.minOff = off;
                if (off > prev.maxOff) prev.maxOff = off;
              }
            };
            const scanE = (ex: Expr, inArg: boolean): void => {
              switch (ex.kind) {
                case "ident": if (inArg) tainted.add(ex.name); break;
                case "index": {
                  const aff = ex.index.kind !== "range" ? this.matchHoistedIterAffine(ex.index, stmt.iterVar) : undefined;
                  const et = aff && ex.object.kind === "ident" ? getElem(ex.object.name, false) : undefined;
                  const sc = aff && ex.object.kind === "prop" ? this.resolveSoaCol(ex.object) : undefined;
                  if (aff && et && ex.object.kind === "ident") rec(ex.object.name, ex.object, ex.object.name, et, aff.stride, aff.off);
                  else if (aff && sc && sc.soaVar) rec(sc.key, ex.object, sc.soaVar, sc.elemType, aff.stride, aff.off);
                  else scanE(ex.object, inArg);
                  if (ex.index.kind === "range") { scanE(ex.index.start, false); scanE(ex.index.end, false); }
                  else scanE(ex.index, false);
                  break;
                }
                case "binary": scanE(ex.left, false); scanE(ex.right, false); break;
                case "unary": scanE(ex.expr, false); break;
                case "ternary": scanE(ex.cond, false); scanE(ex.thenExpr, false); scanE(ex.elseExpr, false); break;
                case "prop": scanE(ex.object, inArg); break;
                case "call":
                  if (
                    ex.callee.kind === "prop" &&
                    ex.callee.prop === "byte" &&
                    ex.callee.object.kind === "ident" &&
                    ex.args.length === 1 &&
                    ex.namedArgs.length === 0 &&
                    ex.args[0]!.kind === "ident" &&
                    ex.args[0]!.name === stmt.iterVar
                  ) {
                    strCands.add(ex.callee.object.name);
                  } else if (ex.callee.kind === "prop" && BIT_METHODS.has(ex.callee.prop)) {
                    scanE(ex.callee.object, false);
                    for (const a of ex.args) scanE(a, false);
                  } else {
                    scanE(ex.callee, true);
                    for (const a of ex.args) scanE(a, true);
                  }
                  for (const na of ex.namedArgs) scanE(na.value, true);
                  break;
                case "pipe":
                  scanE(ex.left, true);
                  if (ex.stage.kind === "verb") for (const a of ex.stage.args) scanE(a, true);
                  break;
              }
            };
            const scanS = (ss: Stmt[]): void => {
              for (const st of ss) {
                if (st.kind === "for") { hasNested = true; return; }
                if (st.kind === "assign") { tainted.add(st.name); scanE(st.value, false); }
                else if (st.kind === "index_assign") {
                  const aff = this.matchHoistedIterAffine(st.index, stmt.iterVar);
                  const et = aff && st.target.kind === "ident" ? getElem(st.target.name, true) : undefined;
                  const sc = aff && st.target.kind === "prop" ? this.resolveSoaCol(st.target) : undefined;
                  if (aff && et && st.target.kind === "ident") rec(st.target.name, st.target, st.target.name, et, aff.stride, aff.off);
                  else if (aff && sc && sc.soaVar) rec(sc.key, st.target, sc.soaVar, sc.elemType, aff.stride, aff.off);
                  else if (st.target.kind === "ident") tainted.add(st.target.name);
                  else if (st.target.kind === "prop" && st.target.object.kind === "ident") tainted.add(st.target.object.name);
                  scanE(st.index, false); scanE(st.value, false);
                } else if (st.kind === "var") { tainted.add(st.decl.name); if (st.decl.init) scanE(st.decl.init, false); }
                else if (st.kind === "if") { scanE(st.cond, false); scanS(st.thenBranch); scanS(st.elseBranch); }
                else if (st.kind === "return" && st.value) scanE(st.value, false);
                else if (st.kind === "expr") scanE(st.expr, false);
              }
            };
            scanS(stmt.body);
            if (!hasNested && !tainted.has(stmt.iterVar)) {
              for (const [key, info] of cands) {
                if (!tainted.has(info.rootName) && hoistArrays.length < 8) hoistArrays.push({ key, ...info });
              }
              for (const sn of strCands) {
                if (!tainted.has(sn) && !cands.has(sn) && hoistStrs.length < 4) hoistStrs.push(sn);
              }
            }
          }

          const emitRangeLoopBody = () => {
            this.enterBlock(VOID); // break target
            const breakDepth = this.depth;
            this.enterLoop(VOID);
            const loopDepth = this.depth;
            this.lget(idx); this.lget(end);
            this.op(stmt.iterable.inclusive ? OP_I32_GT_S : OP_I32_GE_S);
            this.brIf(1); // break out
            if (this.ir.mode === "safe" || (stmt.noFuelHoist && this.ir.fuelMetering !== "off")) this.emitFuel(1, true);
            // Bind iterVar
            const loc = this.locals.get(stmt.iterVar);
            if (loc) {
              if (loc.kind === "i64") { this.lget(idx); this.op(OP_I64_EXTEND_I32_S); this.lset(loc.slot); }
              else if (loc.kind === "u32") { this.lget(idx); this.lset(loc.slot); }
              else if (loc.kind === "f64") { this.lget(idx); this.op(OP_F64_CONVERT_I32_S); this.lset(loc.slot); }
              else { this.lget(idx); this.op(OP_F64_CONVERT_I32_S); this.op(OP_I64_REINTERPRET_F64); this.lset(loc.slot); }
            }
            this.enterBlock(VOID); // continue target
            const contDepth = this.depth;
            this.loops.push({ breakDepth, continueDepth: contDepth });
            this.emitStmts(stmt.body);
            this.loops.pop();
            this.endBlock(); // continue target lands here
            this.lget(idx); this.i32(1); this.op(OP_I32_ADD); this.lset(idx);
            this.br(this.depth - loopDepth);
            this.endBlock(); // loop
            this.endBlock(); // break target
          };

          if (hoistArrays.length > 0 || hoistStrs.length > 0) {
            const okLocal = this.allocLocal(I32);
            let minStartReq = 0;
            for (const ha of hoistArrays) {
              if (ha.minOff < 0) {
                const req = Math.ceil(-ha.minOff / ha.stride);
                if (req > minStartReq) minStartReq = req;
              }
            }
            this.lget(idx); this.i32(minStartReq); this.op(OP_I32_GE_S); this.lset(okLocal);
            const dpLocals: number[] = [];
            for (const ha of hoistArrays) {
              const dpL = this.allocLocal(I32);
              dpLocals.push(dpL);
              this.lget(okLocal);
              this.enterIf(VOID);
              const tv = this.allocLocal(I64);
              const ptr = this.allocLocal(I32);
              this.emitValExpr(ha.targetExpr);
              this.ltee(tv);
              this.i64(VERIN_TAG_MASK); this.op(OP_I64_AND); this.i64(VERIN_TAG_TBUF); this.op(OP_I64_EQ);
              this.enterIf(VOID);
              this.lget(tv); this.op(OP_I32_WRAP_I64); this.ltee(ptr);
              this.u8Load(16); this.i32(ha.ek); this.op(OP_I32_EQ);
              this.enterIf(VOID);
              this.lget(ptr); this.i32Load(20); this.lset(dpL);
              if (ha.stride === 1) {
                this.lget(end);
                this.lget(ptr); this.i32Load(4);
                if (ha.maxOff > 0) { this.i32(ha.maxOff); this.op(OP_I32_SUB); }
                this.op(stmt.iterable.inclusive ? OP_I32_LT_S : OP_I32_LE_S);
              } else {
                this.lget(end); this.op(OP_I64_EXTEND_I32_S);
                if (!stmt.iterable.inclusive) { this.i64(1n); this.op(OP_I64_SUB); }
                this.i64(BigInt(ha.stride)); this.op(OP_I64_MUL);
                if (ha.maxOff !== 0) { this.i64(BigInt(ha.maxOff)); this.op(OP_I64_ADD); }
                this.lget(ptr); this.i32Load(4); this.op(OP_I64_EXTEND_I32_U);
                this.op(OP_I64_LT_S);
              }
              this.lset(okLocal);
              this.emitElse();
              this.i32(0); this.lset(okLocal);
              this.endBlock();
              this.emitElse();
              this.i32(0); this.lset(okLocal);
              this.endBlock();
              this.endBlock();
            }
            const strDpLocals: number[] = [];
            for (const sn of hoistStrs) {
              const dpL = this.allocLocal(I32);
              strDpLocals.push(dpL);
              this.lget(okLocal);
              this.enterIf(VOID);
              const sv = this.allocLocal(I64);
              const ptr = this.allocLocal(I32);
              this.emitValExpr({ kind: "ident", name: sn, span: stmt.span });
              this.ltee(sv);
              this.i64(VERIN_TAG_MASK); this.op(OP_I64_AND); this.i64(VERIN_TAG_STR); this.op(OP_I64_EQ);
              this.enterIf(VOID);
              this.lget(sv); this.op(OP_I32_WRAP_I64); this.ltee(ptr);
              this.i32Load(16); this.lset(dpL);
              this.lget(end); this.lget(ptr); this.i32Load(4);
              this.op(stmt.iterable.inclusive ? OP_I32_LT_S : OP_I32_LE_S);
              this.lset(okLocal);
              this.emitElse();
              this.i32(0); this.lset(okLocal);
              this.endBlock();
              this.endBlock();
            }
            this.lget(okLocal);
            this.enterIf(VOID);
            for (let hi = 0; hi < hoistArrays.length; hi++) {
              const ha = hoistArrays[hi]!;
              this.hoistedLoopTbufs.set(ha.key, { dpLocal: dpLocals[hi]!, elemType: ha.elemType, iterVar: stmt.iterVar, stride: ha.stride, minOff: ha.minOff, maxOff: ha.maxOff });
            }
            for (let si = 0; si < hoistStrs.length; si++) {
              this.hoistedLoopTbufs.set(`__str_${hoistStrs[si]!}`, { dpLocal: strDpLocals[si]!, elemType: "u8", iterVar: stmt.iterVar, stride: 1, minOff: 0, maxOff: 0 });
            }
            // Bet 145 + Bet 152 + Bet 154: WebAssembly v128 SIMD Auto-Vectorizer for hoisted unit-stride loops (T[], soa Struct[], & str.byte)!
            // Advances `idx` in chunks of 4/8/16/32 elements using native v128 SIMD, then falls
            // directly into the already-hoisted scalar `emitRangeLoopBody()` for any 0..step-1 tail.
            if (stmt.body.length >= 1 && stmt.body.length <= 4) {
              const exprUsesIter = (ex: Expr): boolean => {
                if (ex.kind === "ident") return ex.name === stmt.iterVar;
                if (ex.kind === "binary") return exprUsesIter(ex.left) || exprUsesIter(ex.right);
                if (ex.kind === "unary") return exprUsesIter(ex.expr);
                if (ex.kind === "index") return exprUsesIter(ex.object) || (ex.index.kind === "range" ? exprUsesIter(ex.index.start) || exprUsesIter(ex.index.end) : exprUsesIter(ex.index));
                if (ex.kind === "prop") return exprUsesIter(ex.object);
                if (ex.kind === "call") {
                  // Issue #35: Never hoist/splat user or impure calls across SIMD lanes; allow only pure math.* scalar builtins.
                  const isPureScalarMath =
                    ex.callee.kind === "prop" &&
                    ex.callee.object.kind === "ident" &&
                    ex.callee.object.name === "math" &&
                    ["floor", "ceil", "round", "abs", "sqrt", "min", "max", "band", "bor", "bxor", "bshl", "bshr"].includes(ex.callee.prop);
                  if (!isPureScalarMath) return true;
                  return exprUsesIter(ex.callee) || ex.args.some(exprUsesIter) || ex.namedArgs.some((na) => exprUsesIter(na.value));
                }
                if (ex.kind === "ternary") return exprUsesIter(ex.cond) || exprUsesIter(ex.thenExpr) || exprUsesIter(ex.elseExpr);
                return false;
              };
              const resolveArrKey = (obj: Expr): string | undefined =>
                obj.kind === "ident" ? obj.name : this.resolveSoaCol(obj)?.key;
              const matchUnit = (ex: Expr): { name: string; dpLocal: number; elemType: string } | null => {
                if (ex.kind === "index" && ex.index.kind === "ident" && ex.index.name === stmt.iterVar) {
                  const k = resolveArrKey(ex.object);
                  const ht = k ? this.hoistedLoopTbufs.get(k) : undefined;
                  if (ht && ht.stride === 1 && ht.minOff <= 0 && ht.maxOff >= 0) {
                    return { name: k!, dpLocal: ht.dpLocal, elemType: ht.elemType };
                  }
                }
                if (
                  ex.kind === "call" &&
                  ex.callee.kind === "prop" &&
                  ex.callee.prop === "byte" &&
                  ex.callee.object.kind === "ident" &&
                  ex.args.length === 1 &&
                  ex.namedArgs.length === 0 &&
                  ex.args[0]!.kind === "ident" &&
                  ex.args[0]!.name === stmt.iterVar
                ) {
                  const k = `__str_${ex.callee.object.name}`;
                  const ht = this.hoistedLoopTbufs.get(k);
                  if (ht) return { name: k, dpLocal: ht.dpLocal, elemType: "u8" };
                }
                return null;
              };
              const makeEndExcl = (): number => {
                const ee = this.allocLocal(I32);
                this.lget(end);
                if (stmt.iterable.inclusive) { this.i32(1); this.op(OP_I32_ADD); }
                this.lset(ee);
                return ee;
              };
              const emitV128Loop = () => {
                // Pattern 0 (Bet 154 + Bet 158 + Bet 169): Multi-statement (1..4) f64[] / f32[] / soa Struct[] SAXPY, elementwise, & scalar affine fusion!
                type FltVecOp =
                  | { kind: "saxpy"; dstKey: string; dstDp: number; xKey: string; xDp: number; cExpr: Expr }
                  | { kind: "bin"; dstKey: string; dstDp: number; aKey: string; aDp: number; bKey: string; bDp: number; simdOp: number }
                  | { kind: "scale"; dstKey: string; dstDp: number; aKey: string; aDp: number; cExpr: Expr; simdOp: number; rev: boolean };
                const fltOps: FltVecOp[] = [];
                let fltTy: "f64" | "f32" | null = null;
                let allFltOps = true;
                for (const st of stmt.body) {
                  if (st.kind !== "index_assign" || st.index.kind !== "ident" || st.index.name !== stmt.iterVar) {
                    allFltOps = false; break;
                  }
                  const dk = resolveArrKey(st.target);
                  const dht = dk ? this.hoistedLoopTbufs.get(dk) : undefined;
                  if (!dht || (dht.elemType !== "f64" && dht.elemType !== "f32") || dht.stride !== 1) { allFltOps = false; break; }
                  if (fltTy === null) fltTy = dht.elemType;
                  else if (fltTy !== dht.elemType) { allFltOps = false; break; }
                  let matched: FltVecOp | null = null;
                  let mulE: Expr | null = null;
                  if (st.op === "+=" && st.value.kind === "binary" && st.value.op === "*") mulE = st.value;
                  else if (st.op === "=" && st.value.kind === "binary" && st.value.op === "+") {
                    const ml = matchUnit(st.value.left);
                    const mr = matchUnit(st.value.right);
                    if (ml && ml.name === dk && st.value.right.kind === "binary" && st.value.right.op === "*") mulE = st.value.right;
                    else if (mr && mr.name === dk && st.value.left.kind === "binary" && st.value.left.op === "*") mulE = st.value.left;
                  }
                  if (mulE && mulE.kind === "binary") {
                    const mxL = matchUnit(mulE.left);
                    const mxR = matchUnit(mulE.right);
                    const mx = mxL?.elemType === fltTy && !exprUsesIter(mulE.right) ? mxL : mxR?.elemType === fltTy && !exprUsesIter(mulE.left) ? mxR : null;
                    const cE = mx === mxL ? mulE.right : mulE.left;
                    if (mx && !exprUsesIter(cE) && this.isNumeric(cE)) {
                      matched = { kind: "saxpy", dstKey: dk!, dstDp: dht.dpLocal, xKey: mx.name, xDp: mx.dpLocal, cExpr: cE };
                    }
                  }
                  if (!matched && st.op === "=" && st.value.kind === "binary" && (st.value.op === "+" || st.value.op === "-" || st.value.op === "*" || st.value.op === "/")) {
                    const ma = matchUnit(st.value.left);
                    const mb = matchUnit(st.value.right);
                    const baseOp = fltTy === "f64" ? 0xf0 : 0xe4;
                    const simdOp = st.value.op === "+" ? baseOp : st.value.op === "-" ? baseOp + 1 : st.value.op === "*" ? baseOp + 2 : baseOp + 3;
                    if (ma && mb && ma.elemType === fltTy && mb.elemType === fltTy) {
                      matched = { kind: "bin", dstKey: dk!, dstDp: dht.dpLocal, aKey: ma.name, aDp: ma.dpLocal, bKey: mb.name, bDp: mb.dpLocal, simdOp };
                    } else if (ma && !mb && ma.elemType === fltTy && !exprUsesIter(st.value.right) && this.isNumeric(st.value.right)) {
                      matched = { kind: "scale", dstKey: dk!, dstDp: dht.dpLocal, aKey: ma.name, aDp: ma.dpLocal, cExpr: st.value.right, simdOp, rev: false };
                    } else if (mb && !ma && mb.elemType === fltTy && !exprUsesIter(st.value.left) && this.isNumeric(st.value.left)) {
                      matched = { kind: "scale", dstKey: dk!, dstDp: dht.dpLocal, aKey: mb.name, aDp: mb.dpLocal, cExpr: st.value.left, simdOp, rev: true };
                    }
                  }
                  if (!matched) { allFltOps = false; break; }
                  fltOps.push(matched);
                }
                if (allFltOps && fltOps.length > 0 && fltTy !== null) {
                  // Ensure no cross-statement write-read aliasing across distinct statements (for 2..4 statements)
                  let aliasSafe = true;
                  if (fltOps.length > 1) {
                    const written = new Set<string>();
                    for (const op of fltOps) {
                      if (op.kind === "saxpy") {
                        if (written.has(op.dstKey) || written.has(op.xKey)) { aliasSafe = false; break; }
                      } else if (op.kind === "scale") {
                        if (written.has(op.dstKey) || written.has(op.aKey)) { aliasSafe = false; break; }
                      } else {
                        if (written.has(op.dstKey) || written.has(op.aKey) || written.has(op.bKey)) { aliasSafe = false; break; }
                      }
                      written.add(op.dstKey);
                    }
                  }
                  if (aliasSafe) {
                    const isF32 = fltTy === "f32";
                    const sh = isF32 ? 2 : 3;
                    const step = isF32 ? 8 : 4;
                    const mulOp = isF32 ? 0xe6 : 0xf2;
                    const addOp = isF32 ? 0xe4 : 0xf0;
                    const ee = makeEndExcl();
                    const ptrMap = new Map<string, number>();
                    const getPtr = (k: string, dpLocal: number): number => {
                      let pl = ptrMap.get(k);
                      if (pl === undefined) {
                        pl = this.allocLocal(I32);
                        this.lget(dpLocal); this.lget(idx); this.i32(sh); this.op(OP_I32_SHL, OP_I32_ADD); this.lset(pl);
                        ptrMap.set(k, pl);
                      }
                      return pl;
                    };
                    const vcLocals: number[] = [];
                    for (const op of fltOps) {
                      getPtr(op.dstKey, op.dstDp);
                      if (op.kind === "saxpy") {
                        getPtr(op.xKey, op.xDp);
                        const vc = this.allocLocal(V128);
                        this.emitF64Expr(op.cExpr);
                        if (isF32) { this.op(OP_F32_DEMOTE_F64); this.simd(0x13); } else { this.simd(0x14); }
                        this.lset(vc);
                        vcLocals.push(vc);
                      } else if (op.kind === "scale") {
                        getPtr(op.aKey, op.aDp);
                        const vc = this.allocLocal(V128);
                        this.emitF64Expr(op.cExpr);
                        if (isF32) { this.op(OP_F32_DEMOTE_F64); this.simd(0x13); } else { this.simd(0x14); }
                        this.lset(vc);
                        vcLocals.push(vc);
                      } else {
                        getPtr(op.aKey, op.aDp);
                        getPtr(op.bKey, op.bDp);
                        vcLocals.push(-1);
                      }
                    }
                    this.enterLoop(VOID);
                    this.lget(idx); this.i32(step); this.op(OP_I32_ADD); this.lget(ee); this.op(OP_I32_LE_S);
                    this.enterIf(VOID);
                    for (let oi = 0; oi < fltOps.length; oi++) {
                      const op = fltOps[oi]!;
                      const pD = ptrMap.get(op.dstKey)!;
                      if (op.kind === "saxpy") {
                        const pX = ptrMap.get(op.xKey)!;
                        const vc = vcLocals[oi]!;
                        this.lget(pD); this.lget(pD); this.v128Load(0); this.lget(pX); this.v128Load(0); this.lget(vc); this.simd(mulOp); this.simd(addOp); this.v128Store(0);
                        this.lget(pD); this.lget(pD); this.v128Load(16); this.lget(pX); this.v128Load(16); this.lget(vc); this.simd(mulOp); this.simd(addOp); this.v128Store(16);
                      } else if (op.kind === "scale") {
                        const pA = ptrMap.get(op.aKey)!;
                        const vc = vcLocals[oi]!;
                        if (op.rev) {
                          this.lget(pD); this.lget(vc); this.lget(pA); this.v128Load(0); this.simd(op.simdOp); this.v128Store(0);
                          this.lget(pD); this.lget(vc); this.lget(pA); this.v128Load(16); this.simd(op.simdOp); this.v128Store(16);
                        } else {
                          this.lget(pD); this.lget(pA); this.v128Load(0); this.lget(vc); this.simd(op.simdOp); this.v128Store(0);
                          this.lget(pD); this.lget(pA); this.v128Load(16); this.lget(vc); this.simd(op.simdOp); this.v128Store(16);
                        }
                      } else {
                        const pA = ptrMap.get(op.aKey)!;
                        const pB = ptrMap.get(op.bKey)!;
                        this.lget(pD); this.lget(pA); this.v128Load(0); this.lget(pB); this.v128Load(0); this.simd(op.simdOp); this.v128Store(0);
                        this.lget(pD); this.lget(pA); this.v128Load(16); this.lget(pB); this.v128Load(16); this.simd(op.simdOp); this.v128Store(16);
                      }
                    }
                    for (const pl of ptrMap.values()) {
                      this.lget(pl); this.i32(32); this.op(OP_I32_ADD); this.lset(pl);
                    }
                    this.lget(idx); this.i32(step); this.op(OP_I32_ADD); this.lset(idx);
                    this.br(1);
                    this.endBlock();
                    this.endBlock();
                    return;
                  }
                }
                if (stmt.body.length !== 1) return;
                const b0 = stmt.body[0]!;
                // Pattern 0b (#43): Purity-checked WebAssembly v128 bitset loop (`dst[i] = a[i] | b[i]` / `&` / `^`) on integer typed arrays!
                if (
                  b0.kind === "index_assign" &&
                  b0.op === "=" &&
                  b0.index.kind === "ident" &&
                  b0.index.name === stmt.iterVar &&
                  b0.value.kind === "binary" &&
                  (b0.value.op === "|" || b0.value.op === "&" || b0.value.op === "^")
                ) {
                  const dk = resolveArrKey(b0.target);
                  const dht = dk ? this.hoistedLoopTbufs.get(dk) : undefined;
                  const ma = matchUnit(b0.value.left);
                  const mb = matchUnit(b0.value.right);
                  const intShifts: Record<string, number> = { u8: 0, i8: 0, u16: 1, i16: 1, u32: 2, i32: 2, u64: 3, i64: 3 };
                  const sh = dht ? intShifts[dht.elemType] : undefined;
                  if (dht && dht.stride === 1 && sh !== undefined && ma && mb && ma.elemType === dht.elemType && mb.elemType === dht.elemType) {
                    const simdOp = b0.value.op === "&" ? 0x4e : b0.value.op === "|" ? 0x50 : 0x51;
                    const step = 32 >> sh;
                    const ee = makeEndExcl();
                    const pD = this.allocLocal(I32);
                    const pA = this.allocLocal(I32);
                    const pB = this.allocLocal(I32);
                    const nBytes = this.allocLocal(I32);
                    this.lget(ee); this.lget(idx); this.op(OP_I32_SUB); this.i32(sh); this.op(OP_I32_SHL); this.lset(nBytes);
                    this.lget(dht.dpLocal); this.lget(idx); this.i32(sh); this.op(OP_I32_SHL, OP_I32_ADD); this.lset(pD);
                    this.lget(ma.dpLocal); this.lget(idx); this.i32(sh); this.op(OP_I32_SHL, OP_I32_ADD); this.lset(pA);
                    this.lget(mb.dpLocal); this.lget(idx); this.i32(sh); this.op(OP_I32_SHL, OP_I32_ADD); this.lset(pB);
                    // Guard against partial slice overlap: allow identical base pointers or disjoint ranges.
                    const emitSafePair = (pX: number) => {
                      this.lget(pD); this.lget(pX); this.op(OP_I32_EQ);
                      this.lget(pD); this.lget(nBytes); this.op(OP_I32_ADD); this.lget(pX); this.op(OP_I32_LE_U); this.op(OP_I32_OR);
                      this.lget(pX); this.lget(nBytes); this.op(OP_I32_ADD); this.lget(pD); this.op(OP_I32_LE_U); this.op(OP_I32_OR);
                    };
                    this.lget(nBytes); this.i32(32); this.op(OP_I32_GE_S);
                    emitSafePair(pA); this.op(OP_I32_AND);
                    emitSafePair(pB); this.op(OP_I32_AND);
                    this.enterIf(VOID);
                    this.enterLoop(VOID);
                    this.lget(idx); this.i32(step); this.op(OP_I32_ADD); this.lget(ee); this.op(OP_I32_LE_S);
                    this.enterIf(VOID);
                    this.lget(pD); this.lget(pA); this.v128Load(0); this.lget(pB); this.v128Load(0); this.simd(simdOp); this.v128Store(0);
                    this.lget(pD); this.lget(pA); this.v128Load(16); this.lget(pB); this.v128Load(16); this.simd(simdOp); this.v128Store(16);
                    this.lget(pD); this.i32(32); this.op(OP_I32_ADD); this.lset(pD);
                    this.lget(pA); this.i32(32); this.op(OP_I32_ADD); this.lset(pA);
                    this.lget(pB); this.i32(32); this.op(OP_I32_ADD); this.lset(pB);
                    this.lget(idx); this.i32(step); this.op(OP_I32_ADD); this.lset(idx);
                    this.br(1);
                    this.endBlock();
                    this.endBlock();
                    this.endBlock();
                    return;
                  }
                }
                // Pattern 1: Assign reductions (`s = s + ...` / `s += ...`)
                if (b0.kind === "assign") {
                  const loc = this.locals.get(b0.name);
                  let rhs: Expr | null = null;
                  if (b0.op === "+=") rhs = b0.value;
                  else if (b0.op === "=" && b0.value.kind === "binary" && b0.value.op === "+") {
                    if (b0.value.left.kind === "ident" && b0.value.left.name === b0.name) rhs = b0.value.right;
                    else if (b0.value.right.kind === "ident" && b0.value.right.name === b0.name) rhs = b0.value.left;
                  }
                  // 1a: f64[] dot product `s += a[i] * b[i]` (2x unrolled f64x2 = 4 doubles/iter)
                  if (loc && loc.kind === "f64" && rhs && rhs.kind === "binary" && rhs.op === "*") {
                    const ma = matchUnit(rhs.left);
                    const mb = matchUnit(rhs.right);
                    if (ma && mb && ma.elemType === "f64" && mb.elemType === "f64") {
                      const ee = makeEndExcl();
                      const acc0 = this.allocLocal(V128);
                      const acc1 = this.allocLocal(V128);
                      const pA = this.allocLocal(I32);
                      const pB = this.allocLocal(I32);
                      const sumV = this.allocLocal(V128);
                      this.v128Zero(); this.lset(acc0);
                      this.v128Zero(); this.lset(acc1);
                      this.lget(ma.dpLocal); this.lget(idx); this.i32(3); this.op(OP_I32_SHL, OP_I32_ADD); this.lset(pA);
                      this.lget(mb.dpLocal); this.lget(idx); this.i32(3); this.op(OP_I32_SHL, OP_I32_ADD); this.lset(pB);
                      this.enterLoop(VOID);
                      this.lget(idx); this.i32(4); this.op(OP_I32_ADD); this.lget(ee); this.op(OP_I32_LE_S);
                      this.enterIf(VOID);
                      this.lget(acc0); this.lget(pA); this.v128Load(0); this.lget(pB); this.v128Load(0); this.simd(0xf2); this.simd(0xf0); this.lset(acc0);
                      this.lget(acc1); this.lget(pA); this.v128Load(16); this.lget(pB); this.v128Load(16); this.simd(0xf2); this.simd(0xf0); this.lset(acc1);
                      this.lget(pA); this.i32(32); this.op(OP_I32_ADD); this.lset(pA);
                      this.lget(pB); this.i32(32); this.op(OP_I32_ADD); this.lset(pB);
                      this.lget(idx); this.i32(4); this.op(OP_I32_ADD); this.lset(idx);
                      this.br(1);
                      this.endBlock();
                      this.endBlock();
                      this.lget(acc0); this.lget(acc1); this.simd(0xf0); this.lset(sumV);
                      this.lget(loc.slot);
                      this.lget(sumV); this.simdLane(0x21, 0);
                      this.lget(sumV); this.simdLane(0x21, 1);
                      this.op(OP_F64_ADD, OP_F64_ADD);
                      this.lset(loc.slot);
                      return;
                    }
                    // 1a-f32 (Bet 169): f32[] dot product `s += a[i] * b[i]` promoted to f64x2 (8 floats/iter, full f64 precision!)
                    if (ma && mb && ma.elemType === "f32" && mb.elemType === "f32") {
                      const ee = makeEndExcl();
                      const hiShuf = [8,9,10,11,12,13,14,15, 8,9,10,11,12,13,14,15];
                      const acc0 = this.allocLocal(V128);
                      const acc1 = this.allocLocal(V128);
                      const va = this.allocLocal(V128);
                      const vb = this.allocLocal(V128);
                      const pA = this.allocLocal(I32);
                      const pB = this.allocLocal(I32);
                      const sumV = this.allocLocal(V128);
                      this.v128Zero(); this.lset(acc0);
                      this.v128Zero(); this.lset(acc1);
                      this.lget(ma.dpLocal); this.lget(idx); this.i32(2); this.op(OP_I32_SHL, OP_I32_ADD); this.lset(pA);
                      this.lget(mb.dpLocal); this.lget(idx); this.i32(2); this.op(OP_I32_SHL, OP_I32_ADD); this.lset(pB);
                      this.enterLoop(VOID);
                      this.lget(idx); this.i32(8); this.op(OP_I32_ADD); this.lget(ee); this.op(OP_I32_LE_S);
                      this.enterIf(VOID);
                      this.lget(pA); this.v128Load(0); this.lset(va);
                      this.lget(pB); this.v128Load(0); this.lset(vb);
                      this.lget(acc0); this.lget(va); this.simd(0x5f); this.lget(vb); this.simd(0x5f); this.simd(0xf2); this.simd(0xf0); this.lset(acc0);
                      this.lget(acc1); this.lget(va); this.lget(va); this.simdShuffle(hiShuf); this.simd(0x5f);
                      this.lget(vb); this.lget(vb); this.simdShuffle(hiShuf); this.simd(0x5f); this.simd(0xf2); this.simd(0xf0); this.lset(acc1);
                      this.lget(pA); this.v128Load(16); this.lset(va);
                      this.lget(pB); this.v128Load(16); this.lset(vb);
                      this.lget(acc0); this.lget(va); this.simd(0x5f); this.lget(vb); this.simd(0x5f); this.simd(0xf2); this.simd(0xf0); this.lset(acc0);
                      this.lget(acc1); this.lget(va); this.lget(va); this.simdShuffle(hiShuf); this.simd(0x5f);
                      this.lget(vb); this.lget(vb); this.simdShuffle(hiShuf); this.simd(0x5f); this.simd(0xf2); this.simd(0xf0); this.lset(acc1);
                      this.lget(pA); this.i32(32); this.op(OP_I32_ADD); this.lset(pA);
                      this.lget(pB); this.i32(32); this.op(OP_I32_ADD); this.lset(pB);
                      this.lget(idx); this.i32(8); this.op(OP_I32_ADD); this.lset(idx);
                      this.br(1);
                      this.endBlock();
                      this.endBlock();
                      this.lget(acc0); this.lget(acc1); this.simd(0xf0); this.lset(sumV);
                      this.lget(loc.slot);
                      this.lget(sumV); this.simdLane(0x21, 0);
                      this.lget(sumV); this.simdLane(0x21, 1);
                      this.op(OP_F64_ADD, OP_F64_ADD);
                      this.lset(loc.slot);
                      return;
                    }
                  }
                  // 1b: f64[] sum `s += a[i]`
                  const mSum = rhs ? matchUnit(rhs) : null;
                  if (loc && loc.kind === "f64" && mSum && mSum.elemType === "f64") {
                    const ee = makeEndExcl();
                    const acc0 = this.allocLocal(V128);
                    const acc1 = this.allocLocal(V128);
                    const pA = this.allocLocal(I32);
                    const sumV = this.allocLocal(V128);
                    this.v128Zero(); this.lset(acc0);
                    this.v128Zero(); this.lset(acc1);
                    this.lget(mSum.dpLocal); this.lget(idx); this.i32(3); this.op(OP_I32_SHL, OP_I32_ADD); this.lset(pA);
                    this.enterLoop(VOID);
                    this.lget(idx); this.i32(4); this.op(OP_I32_ADD); this.lget(ee); this.op(OP_I32_LE_S);
                    this.enterIf(VOID);
                    this.lget(acc0); this.lget(pA); this.v128Load(0); this.simd(0xf0); this.lset(acc0);
                    this.lget(acc1); this.lget(pA); this.v128Load(16); this.simd(0xf0); this.lset(acc1);
                    this.lget(pA); this.i32(32); this.op(OP_I32_ADD); this.lset(pA);
                    this.lget(idx); this.i32(4); this.op(OP_I32_ADD); this.lset(idx);
                    this.br(1);
                    this.endBlock();
                    this.endBlock();
                    this.lget(acc0); this.lget(acc1); this.simd(0xf0); this.lset(sumV);
                    this.lget(loc.slot);
                    this.lget(sumV); this.simdLane(0x21, 0);
                    this.lget(sumV); this.simdLane(0x21, 1);
                    this.op(OP_F64_ADD, OP_F64_ADD);
                    this.lset(loc.slot);
                    return;
                  }
                  // 1b-f32 (Bet 169): f32[] sum `s += a[i]` promoted to f64x2 (8 floats/iter, full f64 precision!)
                  if (loc && loc.kind === "f64" && mSum && mSum.elemType === "f32") {
                    const ee = makeEndExcl();
                    const hiShuf = [8,9,10,11,12,13,14,15, 8,9,10,11,12,13,14,15];
                    const acc0 = this.allocLocal(V128);
                    const acc1 = this.allocLocal(V128);
                    const va = this.allocLocal(V128);
                    const pA = this.allocLocal(I32);
                    const sumV = this.allocLocal(V128);
                    this.v128Zero(); this.lset(acc0);
                    this.v128Zero(); this.lset(acc1);
                    this.lget(mSum.dpLocal); this.lget(idx); this.i32(2); this.op(OP_I32_SHL, OP_I32_ADD); this.lset(pA);
                    this.enterLoop(VOID);
                    this.lget(idx); this.i32(8); this.op(OP_I32_ADD); this.lget(ee); this.op(OP_I32_LE_S);
                    this.enterIf(VOID);
                    this.lget(pA); this.v128Load(0); this.lset(va);
                    this.lget(acc0); this.lget(va); this.simd(0x5f); this.simd(0xf0); this.lset(acc0);
                    this.lget(acc1); this.lget(va); this.lget(va); this.simdShuffle(hiShuf); this.simd(0x5f); this.simd(0xf0); this.lset(acc1);
                    this.lget(pA); this.v128Load(16); this.lset(va);
                    this.lget(acc0); this.lget(va); this.simd(0x5f); this.simd(0xf0); this.lset(acc0);
                    this.lget(acc1); this.lget(va); this.lget(va); this.simdShuffle(hiShuf); this.simd(0x5f); this.simd(0xf0); this.lset(acc1);
                    this.lget(pA); this.i32(32); this.op(OP_I32_ADD); this.lset(pA);
                    this.lget(idx); this.i32(8); this.op(OP_I32_ADD); this.lset(idx);
                    this.br(1);
                    this.endBlock();
                    this.endBlock();
                    this.lget(acc0); this.lget(acc1); this.simd(0xf0); this.lset(sumV);
                    this.lget(loc.slot);
                    this.lget(sumV); this.simdLane(0x21, 0);
                    this.lget(sumV); this.simdLane(0x21, 1);
                    this.op(OP_F64_ADD, OP_F64_ADD);
                    this.lset(loc.slot);
                    return;
                  }
                  // 1c: u8[] sum `s += a[i]` (32B/iter via extadd_pairwise_u -> i32x4.add!)
                  if (loc && (loc.kind === "i64" || loc.kind === "f64") && mSum && mSum.elemType === "u8") {
                    const ee = makeEndExcl();
                    this.lget(ee); this.lget(idx); this.op(OP_I32_SUB); this.i32(8000000); this.op(OP_I32_LE_S);
                    this.enterIf(VOID);
                    const acc = this.allocLocal(V128);
                    const pA = this.allocLocal(I32);
                    const tot = this.allocLocal(I32);
                    this.v128Zero(); this.lset(acc);
                    this.lget(mSum.dpLocal); this.lget(idx); this.op(OP_I32_ADD); this.lset(pA);
                    this.enterLoop(VOID);
                    this.lget(idx); this.i32(32); this.op(OP_I32_ADD); this.lget(ee); this.op(OP_I32_LE_S);
                    this.enterIf(VOID);
                    this.lget(acc);
                    this.lget(pA); this.v128Load(0); this.simd(0x7d); this.simd(0x7f); this.simd(0xae);
                    this.lget(pA); this.v128Load(16); this.simd(0x7d); this.simd(0x7f); this.simd(0xae);
                    this.lset(acc);
                    this.lget(pA); this.i32(32); this.op(OP_I32_ADD); this.lset(pA);
                    this.lget(idx); this.i32(32); this.op(OP_I32_ADD); this.lset(idx);
                    this.br(1);
                    this.endBlock();
                    this.endBlock();
                    this.lget(acc); this.simdLane(0x1b, 0);
                    this.lget(acc); this.simdLane(0x1b, 1); this.op(OP_I32_ADD);
                    this.lget(acc); this.simdLane(0x1b, 2); this.op(OP_I32_ADD);
                    this.lget(acc); this.simdLane(0x1b, 3); this.op(OP_I32_ADD);
                    this.lset(tot);
                    if (loc.kind === "i64") {
                      this.lget(loc.slot); this.lget(tot); this.op(OP_I64_EXTEND_I32_U, OP_I64_ADD); this.lset(loc.slot);
                    } else {
                      this.lget(loc.slot); this.lget(tot); this.op(OP_F64_CONVERT_I32_U, OP_F64_ADD); this.lset(loc.slot);
                    }
                    this.endBlock();
                    return;
                  }
                  // 1d (Bet 158): i32[] / u32[] overflow-proof i64x2 sum `s += a[i]` (8 ints/iter!)
                  if (loc && (loc.kind === "i64" || loc.kind === "f64") && mSum && (mSum.elemType === "i32" || mSum.elemType === "u32")) {
                    const isU = mSum.elemType === "u32";
                    const extLo = isU ? 0xc9 : 0xc7;
                    const extHi = isU ? 0xca : 0xc8;
                    const ee = makeEndExcl();
                    const emitBody = () => {
                      const acc0 = this.allocLocal(V128);
                      const acc1 = this.allocLocal(V128);
                      const v0 = this.allocLocal(V128);
                      const v1 = this.allocLocal(V128);
                      const sumV = this.allocLocal(V128);
                      const pA = this.allocLocal(I32);
                      const tot64 = this.allocLocal(I64);
                      this.v128Zero(); this.lset(acc0);
                      this.v128Zero(); this.lset(acc1);
                      this.lget(mSum.dpLocal); this.lget(idx); this.i32(2); this.op(OP_I32_SHL, OP_I32_ADD); this.lset(pA);
                      this.enterLoop(VOID);
                      this.lget(idx); this.i32(8); this.op(OP_I32_ADD); this.lget(ee); this.op(OP_I32_LE_S);
                      this.enterIf(VOID);
                      this.lget(pA); this.v128Load(0); this.ltee(v0); this.simd(extLo);
                      this.lget(v0); this.simd(extHi); this.simd(0xce);
                      this.lget(acc0); this.simd(0xce); this.lset(acc0);
                      this.lget(pA); this.v128Load(16); this.ltee(v1); this.simd(extLo);
                      this.lget(v1); this.simd(extHi); this.simd(0xce);
                      this.lget(acc1); this.simd(0xce); this.lset(acc1);
                      this.lget(pA); this.i32(32); this.op(OP_I32_ADD); this.lset(pA);
                      this.lget(idx); this.i32(8); this.op(OP_I32_ADD); this.lset(idx);
                      this.br(1);
                      this.endBlock();
                      this.endBlock();
                      this.lget(acc0); this.lget(acc1); this.simd(0xce); this.lset(sumV);
                      this.lget(sumV); this.simdLane(0x1d, 0);
                      this.lget(sumV); this.simdLane(0x1d, 1);
                      this.op(OP_I64_ADD); this.lset(tot64);
                      if (loc.kind === "i64") {
                        this.lget(loc.slot); this.lget(tot64); this.op(OP_I64_ADD); this.lset(loc.slot);
                      } else {
                        this.lget(loc.slot); this.lget(tot64); this.op(OP_F64_CONVERT_I64_S, OP_F64_ADD); this.lset(loc.slot);
                      }
                    };
                    if (loc.kind === "i64") {
                      emitBody();
                    } else {
                      this.lget(ee); this.lget(idx); this.op(OP_I32_SUB); this.i32(1000000); this.op(OP_I32_LE_S);
                      this.enterIf(VOID);
                      emitBody();
                      this.endBlock();
                    }
                    return;
                  }
                }
                // Pattern 2: Elementwise array stores (`dst[i] = ...` / `y[i] += ...`)
                if (b0.kind === "index_assign" && b0.index.kind === "ident" && b0.index.name === stmt.iterVar) {
                  const dk = resolveArrKey(b0.target);
                  const dstHt = dk ? this.hoistedLoopTbufs.get(dk) : undefined;
                  if (dstHt && dstHt.stride === 1 && dstHt.minOff <= 0 && dstHt.maxOff >= 0) {
                    // 2a: SAXPY `y[i] = y[i] + c * x[i]` or `y[i] += c * x[i]` on f64[]
                    if (dstHt.elemType === "f64") {
                      let mulExpr: Expr | null = null;
                      if (b0.op === "+=" && b0.value.kind === "binary" && b0.value.op === "*") mulExpr = b0.value;
                      else if (b0.op === "=" && b0.value.kind === "binary" && b0.value.op === "+") {
                        const ml = matchUnit(b0.value.left);
                        const mr = matchUnit(b0.value.right);
                        if (ml && ml.name === dk && b0.value.right.kind === "binary" && b0.value.right.op === "*") mulExpr = b0.value.right;
                        else if (mr && mr.name === dk && b0.value.left.kind === "binary" && b0.value.left.op === "*") mulExpr = b0.value.left;
                      }
                      if (mulExpr && mulExpr.kind === "binary") {
                        const mxL = matchUnit(mulExpr.left);
                        const mxR = matchUnit(mulExpr.right);
                        const mx = mxL?.elemType === "f64" && !exprUsesIter(mulExpr.right) ? mxL : mxR?.elemType === "f64" && !exprUsesIter(mulExpr.left) ? mxR : null;
                        const cExpr = mx === mxL ? mulExpr.right : mulExpr.left;
                        if (mx && !exprUsesIter(cExpr) && this.isNumeric(cExpr)) {
                          const ee = makeEndExcl();
                          const vc = this.allocLocal(V128);
                          const pY = this.allocLocal(I32);
                          const pX = this.allocLocal(I32);
                          this.emitF64Expr(cExpr); this.simd(0x14); this.lset(vc);
                          this.lget(dstHt.dpLocal); this.lget(idx); this.i32(3); this.op(OP_I32_SHL, OP_I32_ADD); this.lset(pY);
                          this.lget(mx.dpLocal); this.lget(idx); this.i32(3); this.op(OP_I32_SHL, OP_I32_ADD); this.lset(pX);
                          this.enterLoop(VOID);
                          this.lget(idx); this.i32(4); this.op(OP_I32_ADD); this.lget(ee); this.op(OP_I32_LE_S);
                          this.enterIf(VOID);
                          this.lget(pY); this.lget(pY); this.v128Load(0); this.lget(vc); this.lget(pX); this.v128Load(0); this.simd(0xf2); this.simd(0xf0); this.v128Store(0);
                          this.lget(pY); this.lget(pY); this.v128Load(16); this.lget(vc); this.lget(pX); this.v128Load(16); this.simd(0xf2); this.simd(0xf0); this.v128Store(16);
                          this.lget(pY); this.i32(32); this.op(OP_I32_ADD); this.lset(pY);
                          this.lget(pX); this.i32(32); this.op(OP_I32_ADD); this.lset(pX);
                          this.lget(idx); this.i32(4); this.op(OP_I32_ADD); this.lset(idx);
                          this.br(1);
                          this.endBlock();
                          this.endBlock();
                          return;
                        }
                      }
                      // 2b: Elementwise f64[] `dst[i] = a[i] (+|-|*) b[i]`
                      if (b0.op === "=" && b0.value.kind === "binary" && (b0.value.op === "+" || b0.value.op === "-" || b0.value.op === "*")) {
                        const ma = matchUnit(b0.value.left);
                        const mb = matchUnit(b0.value.right);
                        if (ma && mb && ma.elemType === "f64" && mb.elemType === "f64") {
                          const simdOp = b0.value.op === "+" ? 0xf0 : b0.value.op === "-" ? 0xf1 : 0xf2;
                          const ee = makeEndExcl();
                          const pD = this.allocLocal(I32);
                          const pA = this.allocLocal(I32);
                          const pB = this.allocLocal(I32);
                          this.lget(dstHt.dpLocal); this.lget(idx); this.i32(3); this.op(OP_I32_SHL, OP_I32_ADD); this.lset(pD);
                          this.lget(ma.dpLocal); this.lget(idx); this.i32(3); this.op(OP_I32_SHL, OP_I32_ADD); this.lset(pA);
                          this.lget(mb.dpLocal); this.lget(idx); this.i32(3); this.op(OP_I32_SHL, OP_I32_ADD); this.lset(pB);
                          this.enterLoop(VOID);
                          this.lget(idx); this.i32(4); this.op(OP_I32_ADD); this.lget(ee); this.op(OP_I32_LE_S);
                          this.enterIf(VOID);
                          this.lget(pD); this.lget(pA); this.v128Load(0); this.lget(pB); this.v128Load(0); this.simd(simdOp); this.v128Store(0);
                          this.lget(pD); this.lget(pA); this.v128Load(16); this.lget(pB); this.v128Load(16); this.simd(simdOp); this.v128Store(16);
                          this.lget(pD); this.i32(32); this.op(OP_I32_ADD); this.lset(pD);
                          this.lget(pA); this.i32(32); this.op(OP_I32_ADD); this.lset(pA);
                          this.lget(pB); this.i32(32); this.op(OP_I32_ADD); this.lset(pB);
                          this.lget(idx); this.i32(4); this.op(OP_I32_ADD); this.lset(idx);
                          this.br(1);
                          this.endBlock();
                          this.endBlock();
                          return;
                        }
                      }
                    }
                    // 2c: Bitwise elementwise u8[] / i32[] / u32[] `dst[i] = a[i] (^|&||) b[i]` (binary OR math.bxor/band/bor OR .bxor/.band/.bor)
                    if (
                      b0.op === "=" &&
                      (dstHt.elemType === "u8" || dstHt.elemType === "i32" || dstHt.elemType === "u32")
                    ) {
                      let bitOp: "bxor" | "band" | "bor" | null = null;
                      let lhsE: Expr | null = null;
                      let rhsE: Expr | null = null;
                      if (b0.value.kind === "binary" && (b0.value.op === "^" || b0.value.op === "&" || b0.value.op === "|")) {
                        bitOp = b0.value.op === "^" ? "bxor" : b0.value.op === "&" ? "band" : "bor";
                        lhsE = b0.value.left; rhsE = b0.value.right;
                      } else if (b0.value.kind === "call" && b0.value.callee.kind === "prop" && b0.value.namedArgs.length === 0) {
                        const bp = b0.value.callee.prop;
                        const normOp = bp === "xor" ? "bxor" : bp === "and" ? "band" : bp === "or" ? "bor" : bp;
                        if (normOp === "bxor" || normOp === "band" || normOp === "bor") {
                          if (b0.value.callee.object.kind === "ident" && b0.value.callee.object.name === "math" && b0.value.args.length === 2) {
                            bitOp = normOp; lhsE = b0.value.args[0]!; rhsE = b0.value.args[1]!;
                          } else if (b0.value.args.length === 1) {
                            bitOp = normOp; lhsE = b0.value.callee.object; rhsE = b0.value.args[0]!;
                          }
                        }
                      }
                      const ma = lhsE ? matchUnit(lhsE) : null;
                      const mb = rhsE ? matchUnit(rhsE) : null;
                      if (bitOp && ma && mb && ma.elemType === dstHt.elemType && mb.elemType === dstHt.elemType) {
                        const simdOp = bitOp === "bxor" ? 0x51 : bitOp === "band" ? 0x4e : 0x50;
                        const sh = dstHt.elemType === "u8" ? 0 : 2;
                        const step = dstHt.elemType === "u8" ? 32 : 8;
                        const ee = makeEndExcl();
                        const pD = this.allocLocal(I32);
                        const pA = this.allocLocal(I32);
                        const pB = this.allocLocal(I32);
                        this.lget(dstHt.dpLocal); this.lget(idx); if (sh) { this.i32(sh); this.op(OP_I32_SHL); } this.op(OP_I32_ADD); this.lset(pD);
                        this.lget(ma.dpLocal); this.lget(idx); if (sh) { this.i32(sh); this.op(OP_I32_SHL); } this.op(OP_I32_ADD); this.lset(pA);
                        this.lget(mb.dpLocal); this.lget(idx); if (sh) { this.i32(sh); this.op(OP_I32_SHL); } this.op(OP_I32_ADD); this.lset(pB);
                        this.enterLoop(VOID);
                        this.lget(idx); this.i32(step); this.op(OP_I32_ADD); this.lget(ee); this.op(OP_I32_LE_S);
                        this.enterIf(VOID);
                        this.lget(pD); this.lget(pA); this.v128Load(0); this.lget(pB); this.v128Load(0); this.simd(simdOp); this.v128Store(0);
                        this.lget(pD); this.lget(pA); this.v128Load(16); this.lget(pB); this.v128Load(16); this.simd(simdOp); this.v128Store(16);
                        this.lget(pD); this.i32(32); this.op(OP_I32_ADD); this.lset(pD);
                        this.lget(pA); this.i32(32); this.op(OP_I32_ADD); this.lset(pA);
                        this.lget(pB); this.i32(32); this.op(OP_I32_ADD); this.lset(pB);
                        this.lget(idx); this.i32(step); this.op(OP_I32_ADD); this.lset(idx);
                        this.br(1);
                        this.endBlock();
                        this.endBlock();
                        return;
                      }
                      // 2d (Bet 152): Bitwise with loop-invariant scalar constant `dst[i] = a[i] (^|&||) k`
                      const mOne = ma?.elemType === dstHt.elemType && rhsE && !exprUsesIter(rhsE) && this.isNumeric(rhsE)
                        ? { m: ma, kE: rhsE }
                        : mb?.elemType === dstHt.elemType && lhsE && !exprUsesIter(lhsE) && this.isNumeric(lhsE)
                          ? { m: mb, kE: lhsE }
                          : null;
                      if (bitOp && mOne) {
                        const simdOp = bitOp === "bxor" ? 0x51 : bitOp === "band" ? 0x4e : 0x50;
                        const sh = dstHt.elemType === "u8" ? 0 : 2;
                        const step = dstHt.elemType === "u8" ? 32 : 8;
                        const ee = makeEndExcl();
                        const vk = this.allocLocal(V128);
                        const pD = this.allocLocal(I32);
                        const pA = this.allocLocal(I32);
                        this.emitI32Expr(mOne.kE); this.simd(dstHt.elemType === "u8" ? 0x0f : 0x11); this.lset(vk);
                        this.lget(dstHt.dpLocal); this.lget(idx); if (sh) { this.i32(sh); this.op(OP_I32_SHL); } this.op(OP_I32_ADD); this.lset(pD);
                        this.lget(mOne.m.dpLocal); this.lget(idx); if (sh) { this.i32(sh); this.op(OP_I32_SHL); } this.op(OP_I32_ADD); this.lset(pA);
                        this.enterLoop(VOID);
                        this.lget(idx); this.i32(step); this.op(OP_I32_ADD); this.lget(ee); this.op(OP_I32_LE_S);
                        this.enterIf(VOID);
                        this.lget(pD); this.lget(pA); this.v128Load(0); this.lget(vk); this.simd(simdOp); this.v128Store(0);
                        this.lget(pD); this.lget(pA); this.v128Load(16); this.lget(vk); this.simd(simdOp); this.v128Store(16);
                        this.lget(pD); this.i32(32); this.op(OP_I32_ADD); this.lset(pD);
                        this.lget(pA); this.i32(32); this.op(OP_I32_ADD); this.lset(pA);
                        this.lget(idx); this.i32(step); this.op(OP_I32_ADD); this.lset(idx);
                        this.br(1);
                        this.endBlock();
                        this.endBlock();
                        return;
                      }
                    }
                    // 2e (Bet 158): Unit-stride array copy `dst[i] = src[i]` & constant fill `dst[i] = k` (32B/iter!)
                    if (b0.op === "=") {
                      const sh = dstHt.elemType === "u8" ? 0 : dstHt.elemType === "f64" ? 3 : 2;
                      const step = dstHt.elemType === "u8" ? 32 : dstHt.elemType === "f64" ? 4 : 8;
                      const mSrc = matchUnit(b0.value);
                      if (mSrc && mSrc.elemType === dstHt.elemType) {
                        const ee = makeEndExcl();
                        const pD = this.allocLocal(I32);
                        const pS = this.allocLocal(I32);
                        this.lget(dstHt.dpLocal); this.lget(idx); if (sh) { this.i32(sh); this.op(OP_I32_SHL); } this.op(OP_I32_ADD); this.lset(pD);
                        this.lget(mSrc.dpLocal); this.lget(idx); if (sh) { this.i32(sh); this.op(OP_I32_SHL); } this.op(OP_I32_ADD); this.lset(pS);
                        this.enterLoop(VOID);
                        this.lget(idx); this.i32(step); this.op(OP_I32_ADD); this.lget(ee); this.op(OP_I32_LE_S);
                        this.enterIf(VOID);
                        this.lget(pD); this.lget(pS); this.v128Load(0); this.v128Store(0);
                        this.lget(pD); this.lget(pS); this.v128Load(16); this.v128Store(16);
                        this.lget(pD); this.i32(32); this.op(OP_I32_ADD); this.lset(pD);
                        this.lget(pS); this.i32(32); this.op(OP_I32_ADD); this.lset(pS);
                        this.lget(idx); this.i32(step); this.op(OP_I32_ADD); this.lset(idx);
                        this.br(1);
                        this.endBlock();
                        this.endBlock();
                        return;
                      }
                      if (!exprUsesIter(b0.value) && this.isNumeric(b0.value)) {
                        const ee = makeEndExcl();
                        const vk = this.allocLocal(V128);
                        const pD = this.allocLocal(I32);
                        if (dstHt.elemType === "f64") { this.emitF64Expr(b0.value); this.simd(0x14); }
                        else if (dstHt.elemType === "f32") { this.emitF64Expr(b0.value); this.op(OP_F32_DEMOTE_F64); this.simd(0x13); }
                        else if (dstHt.elemType === "u8") { this.emitI32Expr(b0.value); this.simd(0x0f); }
                        else { this.emitI32Expr(b0.value); this.simd(0x11); }
                        this.lset(vk);
                        this.lget(dstHt.dpLocal); this.lget(idx); if (sh) { this.i32(sh); this.op(OP_I32_SHL); } this.op(OP_I32_ADD); this.lset(pD);
                        this.enterLoop(VOID);
                        this.lget(idx); this.i32(step); this.op(OP_I32_ADD); this.lget(ee); this.op(OP_I32_LE_S);
                        this.enterIf(VOID);
                        this.lget(pD); this.lget(vk); this.v128Store(0);
                        this.lget(pD); this.lget(vk); this.v128Store(16);
                        this.lget(pD); this.i32(32); this.op(OP_I32_ADD); this.lset(pD);
                        this.lget(idx); this.i32(step); this.op(OP_I32_ADD); this.lset(idx);
                        this.br(1);
                        this.endBlock();
                        this.endBlock();
                        return;
                      }
                    }
                  }
                }
                // Pattern 3: `if` / `if-else` loops (countEq u8/str, condSum u8/str, clamp u8/f64, threshold u8, min/max f64/i32/u32)
                if (b0.kind === "if" && b0.thenBranch.length === 1 && b0.elseBranch.length <= 1 && b0.cond.kind === "binary") {
                  const t0 = b0.thenBranch[0]!;
                  const e0 = b0.elseBranch.length === 1 ? b0.elseBranch[0]! : null;
                  const op = b0.cond.op;
                  const u8CmpOp = (o: string, flipped: boolean): number | null => {
                    if (o === "==") return 0x23;
                    if (o === "!=") return 0x24;
                    if (o === "<") return flipped ? 0x28 : 0x26;
                    if (o === "<=") return flipped ? 0x2c : 0x2a;
                    if (o === ">") return flipped ? 0x26 : 0x28;
                    if (o === ">=") return flipped ? 0x2a : 0x2c;
                    return null;
                  };
                  // 3-else (Bet 152): u8[] threshold `if (src[i] <cmp> k) { dst[i] = tV } else { dst[i] = eV }` (32B/iter bitselect!)
                  if (
                    e0 &&
                    t0.kind === "index_assign" && t0.op === "=" && t0.index.kind === "ident" && t0.index.name === stmt.iterVar &&
                    e0.kind === "index_assign" && e0.op === "=" && e0.index.kind === "ident" && e0.index.name === stmt.iterVar &&
                    t0.value.kind === "int" && t0.value.value >= 0 && t0.value.value <= 255 &&
                    e0.value.kind === "int" && e0.value.value >= 0 && e0.value.value <= 255
                  ) {
                    const dk = resolveArrKey(t0.target);
                    const ek = resolveArrKey(e0.target);
                    const dstHt = dk && dk === ek ? this.hoistedLoopTbufs.get(dk) : undefined;
                    const mL = matchUnit(b0.cond.left);
                    const mR = matchUnit(b0.cond.right);
                    const ma = mL?.elemType === "u8" && b0.cond.right.kind === "int" && b0.cond.right.value >= 0 && b0.cond.right.value <= 255
                      ? { m: mL, k: b0.cond.right.value, flip: false }
                      : mR?.elemType === "u8" && b0.cond.left.kind === "int" && b0.cond.left.value >= 0 && b0.cond.left.value <= 255
                        ? { m: mR, k: b0.cond.left.value, flip: true }
                        : null;
                    const cmpSimd = ma ? u8CmpOp(op, ma.flip) : null;
                    if (dstHt && dstHt.elemType === "u8" && dstHt.stride === 1 && ma && cmpSimd !== null) {
                      const ee = makeEndExcl();
                      const vk = this.allocLocal(V128);
                      const vt = this.allocLocal(V128);
                      const ve = this.allocLocal(V128);
                      const pS = this.allocLocal(I32);
                      const pD = this.allocLocal(I32);
                      this.i32(ma.k); this.simd(0x0f); this.lset(vk);
                      this.i32(t0.value.value); this.simd(0x0f); this.lset(vt);
                      this.i32(e0.value.value); this.simd(0x0f); this.lset(ve);
                      this.lget(ma.m.dpLocal); this.lget(idx); this.op(OP_I32_ADD); this.lset(pS);
                      this.lget(dstHt.dpLocal); this.lget(idx); this.op(OP_I32_ADD); this.lset(pD);
                      this.enterLoop(VOID);
                      this.lget(idx); this.i32(32); this.op(OP_I32_ADD); this.lget(ee); this.op(OP_I32_LE_S);
                      this.enterIf(VOID);
                      this.lget(pD); this.lget(vt); this.lget(ve); this.lget(pS); this.v128Load(0); this.lget(vk); this.simd(cmpSimd); this.simd(0x52); this.v128Store(0);
                      this.lget(pD); this.lget(vt); this.lget(ve); this.lget(pS); this.v128Load(16); this.lget(vk); this.simd(cmpSimd); this.simd(0x52); this.v128Store(16);
                      this.lget(pS); this.i32(32); this.op(OP_I32_ADD); this.lset(pS);
                      this.lget(pD); this.i32(32); this.op(OP_I32_ADD); this.lset(pD);
                      this.lget(idx); this.i32(32); this.op(OP_I32_ADD); this.lset(idx);
                      this.br(1);
                      this.endBlock();
                      this.endBlock();
                      return;
                    }
                  }
                  // 3-else-flt (Bet 158 + Bet 169): f64[]/f32[]/soa threshold `if (src[i] <cmp> k) { dst[i] = tV } else { dst[i] = eV }` (4 doubles or 8 floats/iter bitselect!)
                  if (
                    e0 &&
                    t0.kind === "index_assign" && t0.op === "=" && t0.index.kind === "ident" && t0.index.name === stmt.iterVar &&
                    e0.kind === "index_assign" && e0.op === "=" && e0.index.kind === "ident" && e0.index.name === stmt.iterVar &&
                    !exprUsesIter(t0.value) && this.isNumeric(t0.value) &&
                    !exprUsesIter(e0.value) && this.isNumeric(e0.value)
                  ) {
                    const dk = resolveArrKey(t0.target);
                    const ek = resolveArrKey(e0.target);
                    const dstHt = dk && dk === ek ? this.hoistedLoopTbufs.get(dk) : undefined;
                    const fltCmpOp = (o: string, flipped: boolean, isF32: boolean): number | null => {
                      const base = isF32 ? 0x41 : 0x47;
                      if (o === "==") return base;
                      if (o === "!=") return base + 1;
                      if (o === "<") return flipped ? base + 3 : base + 2;
                      if (o === "<=") return flipped ? base + 5 : base + 4;
                      if (o === ">") return flipped ? base + 2 : base + 3;
                      if (o === ">=") return flipped ? base + 4 : base + 5;
                      return null;
                    };
                    const mL = matchUnit(b0.cond.left);
                    const mR = matchUnit(b0.cond.right);
                    const ma = (mL?.elemType === "f64" || mL?.elemType === "f32") && !exprUsesIter(b0.cond.right) && this.isNumeric(b0.cond.right)
                      ? { m: mL, kExpr: b0.cond.right, flip: false }
                      : (mR?.elemType === "f64" || mR?.elemType === "f32") && !exprUsesIter(b0.cond.left) && this.isNumeric(b0.cond.left)
                        ? { m: mR, kExpr: b0.cond.left, flip: true }
                        : null;
                    const isF32 = ma?.m.elemType === "f32";
                    const cmpSimd = ma ? fltCmpOp(op, ma.flip, isF32) : null;
                    if (dstHt && dstHt.elemType === ma?.m.elemType && dstHt.stride === 1 && ma && cmpSimd !== null) {
                      const ee = makeEndExcl();
                      const emitThresh = () => {
                        const sh = isF32 ? 2 : 3;
                        const step = isF32 ? 8 : 4;
                        const vk = this.allocLocal(V128);
                        const vt = this.allocLocal(V128);
                        const ve = this.allocLocal(V128);
                        const pS = this.allocLocal(I32);
                        const pD = this.allocLocal(I32);
                        this.emitF64Expr(ma.kExpr); if (isF32) { this.op(OP_F32_DEMOTE_F64); this.simd(0x13); } else { this.simd(0x14); } this.lset(vk);
                        this.emitF64Expr(t0.value); if (isF32) { this.op(OP_F32_DEMOTE_F64); this.simd(0x13); } else { this.simd(0x14); } this.lset(vt);
                        this.emitF64Expr(e0.value); if (isF32) { this.op(OP_F32_DEMOTE_F64); this.simd(0x13); } else { this.simd(0x14); } this.lset(ve);
                        this.lget(ma.m.dpLocal); this.lget(idx); this.i32(sh); this.op(OP_I32_SHL, OP_I32_ADD); this.lset(pS);
                        this.lget(dstHt.dpLocal); this.lget(idx); this.i32(sh); this.op(OP_I32_SHL, OP_I32_ADD); this.lset(pD);
                        this.enterLoop(VOID);
                        this.lget(idx); this.i32(step); this.op(OP_I32_ADD); this.lget(ee); this.op(OP_I32_LE_S);
                        this.enterIf(VOID);
                        this.lget(pD); this.lget(vt); this.lget(ve); this.lget(pS); this.v128Load(0); this.lget(vk); this.simd(cmpSimd); this.simd(0x52); this.v128Store(0);
                        this.lget(pD); this.lget(vt); this.lget(ve); this.lget(pS); this.v128Load(16); this.lget(vk); this.simd(cmpSimd); this.simd(0x52); this.v128Store(16);
                        this.lget(pS); this.i32(32); this.op(OP_I32_ADD); this.lset(pS);
                        this.lget(pD); this.i32(32); this.op(OP_I32_ADD); this.lset(pD);
                        this.lget(idx); this.i32(step); this.op(OP_I32_ADD); this.lset(idx);
                        this.br(1);
                        this.endBlock();
                        this.endBlock();
                      };
                      if (isF32) {
                        const kL = this.allocLocal(F64);
                        this.emitF64Expr(ma.kExpr); this.ltee(kL);
                        this.op(OP_F32_DEMOTE_F64, OP_F64_PROMOTE_F32);
                        this.lget(kL); this.op(OP_F64_EQ);
                        this.enterIf(VOID);
                        emitThresh();
                        this.endBlock();
                      } else {
                        emitThresh();
                      }
                      return;
                    }
                  }
                  if (e0) return;
                  // 3a2 (Bet 152): Conditional u8[]/str sum `if (a[i] <cmp> k) { s += a[i] }` (32B/iter!)
                  if (t0.kind === "assign") {
                    const loc = this.locals.get(t0.name);
                    let rhsS: Expr | null = null;
                    if (t0.op === "+=") rhsS = t0.value;
                    else if (t0.op === "=" && t0.value.kind === "binary" && t0.value.op === "+") {
                      if (t0.value.left.kind === "ident" && t0.value.left.name === t0.name) rhsS = t0.value.right;
                      else if (t0.value.right.kind === "ident" && t0.value.right.name === t0.name) rhsS = t0.value.left;
                    }
                    const mVal = rhsS ? matchUnit(rhsS) : null;
                    const mL = matchUnit(b0.cond.left);
                    const mR = matchUnit(b0.cond.right);
                    const ma = mL?.elemType === "u8" && b0.cond.right.kind === "int" && b0.cond.right.value >= 0 && b0.cond.right.value <= 255
                      ? { m: mL, k: b0.cond.right.value, flip: false }
                      : mR?.elemType === "u8" && b0.cond.left.kind === "int" && b0.cond.left.value >= 0 && b0.cond.left.value <= 255
                        ? { m: mR, k: b0.cond.left.value, flip: true }
                        : null;
                    const cmpSimd = ma ? u8CmpOp(op, ma.flip) : null;
                    if (loc && (loc.kind === "i64" || loc.kind === "f64") && mVal && mVal.elemType === "u8" && ma && cmpSimd !== null) {
                      const ee = makeEndExcl();
                      this.lget(ee); this.lget(idx); this.op(OP_I32_SUB); this.i32(8000000); this.op(OP_I32_LE_S);
                      this.enterIf(VOID);
                      const acc = this.allocLocal(V128);
                      const vk = this.allocLocal(V128);
                      const v0 = this.allocLocal(V128);
                      const pC = this.allocLocal(I32);
                      const pV = this.allocLocal(I32);
                      const tot = this.allocLocal(I32);
                      this.v128Zero(); this.lset(acc);
                      this.i32(ma.k); this.simd(0x0f); this.lset(vk);
                      this.lget(ma.m.dpLocal); this.lget(idx); this.op(OP_I32_ADD); this.lset(pC);
                      this.lget(mVal.dpLocal); this.lget(idx); this.op(OP_I32_ADD); this.lset(pV);
                      this.enterLoop(VOID);
                      this.lget(idx); this.i32(32); this.op(OP_I32_ADD); this.lget(ee); this.op(OP_I32_LE_S);
                      this.enterIf(VOID);
                      this.lget(acc);
                      this.lget(pV); this.v128Load(0); this.ltee(v0);
                      (ma.m.name === mVal.name ? this.lget(v0) : (this.lget(pC), this.v128Load(0)));
                      this.lget(vk); this.simd(cmpSimd); this.simd(0x4e); this.simd(0x7d); this.simd(0x7f); this.simd(0xae);
                      this.lget(pV); this.v128Load(16); this.ltee(v0);
                      (ma.m.name === mVal.name ? this.lget(v0) : (this.lget(pC), this.v128Load(16)));
                      this.lget(vk); this.simd(cmpSimd); this.simd(0x4e); this.simd(0x7d); this.simd(0x7f); this.simd(0xae);
                      this.lset(acc);
                      this.lget(pC); this.i32(32); this.op(OP_I32_ADD); this.lset(pC);
                      this.lget(pV); this.i32(32); this.op(OP_I32_ADD); this.lset(pV);
                      this.lget(idx); this.i32(32); this.op(OP_I32_ADD); this.lset(idx);
                      this.br(1);
                      this.endBlock();
                      this.endBlock();
                      this.lget(acc); this.simdLane(0x1b, 0);
                      this.lget(acc); this.simdLane(0x1b, 1); this.op(OP_I32_ADD);
                      this.lget(acc); this.simdLane(0x1b, 2); this.op(OP_I32_ADD);
                      this.lget(acc); this.simdLane(0x1b, 3); this.op(OP_I32_ADD);
                      this.lset(tot);
                      if (loc.kind === "i64") {
                        this.lget(loc.slot); this.lget(tot); this.op(OP_I64_EXTEND_I32_U, OP_I64_ADD); this.lset(loc.slot);
                      } else {
                        this.lget(loc.slot); this.lget(tot); this.op(OP_F64_CONVERT_I32_U, OP_F64_ADD); this.lset(loc.slot);
                      }
                      this.endBlock();
                      return;
                    }
                  }
                  // 3a (Bet 145 + Bet 169): u8[] count eq/ne (scalar `a[i] == k` / `!= k` OR 2-array `a[i] == b[i]` / `!= b[i]`, 32B/iter!)
                  if (t0.kind === "assign" && (op === "==" || op === "!=")) {
                    const loc = this.locals.get(t0.name);
                    const isInc1 =
                      (t0.op === "+=" && t0.value.kind === "int" && t0.value.value === 1) ||
                      (t0.op === "=" && t0.value.kind === "binary" && t0.value.op === "+" &&
                        ((t0.value.left.kind === "ident" && t0.value.left.name === t0.name && t0.value.right.kind === "int" && t0.value.right.value === 1) ||
                         (t0.value.right.kind === "ident" && t0.value.right.name === t0.name && t0.value.left.kind === "int" && t0.value.left.value === 1)));
                    const mL = matchUnit(b0.cond.left);
                    const mR = matchUnit(b0.cond.right);
                    const cmpOp = op === "==" ? 0x23 : 0x24;
                    if (loc && (loc.kind === "i64" || loc.kind === "f64") && isInc1 && mL?.elemType === "u8" && mR?.elemType === "u8") {
                      const ee = makeEndExcl();
                      const pA = this.allocLocal(I32);
                      const pB = this.allocLocal(I32);
                      const dCnt = this.allocLocal(I32);
                      this.lget(mL.dpLocal); this.lget(idx); this.op(OP_I32_ADD); this.lset(pA);
                      this.lget(mR.dpLocal); this.lget(idx); this.op(OP_I32_ADD); this.lset(pB);
                      this.i32(0); this.lset(dCnt);
                      this.enterLoop(VOID);
                      this.lget(idx); this.i32(32); this.op(OP_I32_ADD); this.lget(ee); this.op(OP_I32_LE_S);
                      this.enterIf(VOID);
                      this.lget(dCnt);
                      this.lget(pA); this.v128Load(0); this.lget(pB); this.v128Load(0); this.simd(cmpOp); this.simd(0x64); this.op(OP_I32_POPCNT, OP_I32_ADD);
                      this.lget(pA); this.v128Load(16); this.lget(pB); this.v128Load(16); this.simd(cmpOp); this.simd(0x64); this.op(OP_I32_POPCNT, OP_I32_ADD);
                      this.lset(dCnt);
                      this.lget(pA); this.i32(32); this.op(OP_I32_ADD); this.lset(pA);
                      this.lget(pB); this.i32(32); this.op(OP_I32_ADD); this.lset(pB);
                      this.lget(idx); this.i32(32); this.op(OP_I32_ADD); this.lset(idx);
                      this.br(1);
                      this.endBlock();
                      this.endBlock();
                      if (loc.kind === "i64") {
                        this.lget(loc.slot); this.lget(dCnt); this.op(OP_I64_EXTEND_I32_U, OP_I64_ADD); this.lset(loc.slot);
                      } else {
                        this.lget(loc.slot); this.lget(dCnt); this.op(OP_F64_CONVERT_I32_U, OP_F64_ADD); this.lset(loc.slot);
                      }
                      return;
                    }
                    const ma = mL?.elemType === "u8" && !exprUsesIter(b0.cond.right) ? mL : mR?.elemType === "u8" && !exprUsesIter(b0.cond.left) ? mR : null;
                    const kExpr = ma === mL ? b0.cond.right : b0.cond.left;
                    if (loc && (loc.kind === "i64" || loc.kind === "f64") && isInc1 && ma && this.isNumeric(kExpr) && !exprUsesIter(kExpr)) {
                      const ee = makeEndExcl();
                      const kL = this.allocLocal(I32);
                      this.emitI32Expr(kExpr); this.lset(kL);
                      this.lget(kL); this.i32(256); this.op(OP_I32_LT_U);
                      this.enterIf(VOID);
                      const vk = this.allocLocal(V128);
                      const pA = this.allocLocal(I32);
                      const dCnt = this.allocLocal(I32);
                      this.lget(kL); this.simd(0x0f); this.lset(vk);
                      this.lget(ma.dpLocal); this.lget(idx); this.op(OP_I32_ADD); this.lset(pA);
                      this.i32(0); this.lset(dCnt);
                      this.enterLoop(VOID);
                      this.lget(idx); this.i32(32); this.op(OP_I32_ADD); this.lget(ee); this.op(OP_I32_LE_S);
                      this.enterIf(VOID);
                      this.lget(dCnt);
                      this.lget(pA); this.v128Load(0); this.lget(vk); this.simd(cmpOp); this.simd(0x64); this.op(OP_I32_POPCNT, OP_I32_ADD);
                      this.lget(pA); this.v128Load(16); this.lget(vk); this.simd(cmpOp); this.simd(0x64); this.op(OP_I32_POPCNT, OP_I32_ADD);
                      this.lset(dCnt);
                      this.lget(pA); this.i32(32); this.op(OP_I32_ADD); this.lset(pA);
                      this.lget(idx); this.i32(32); this.op(OP_I32_ADD); this.lset(idx);
                      this.br(1);
                      this.endBlock();
                      this.endBlock();
                      if (loc.kind === "i64") {
                        this.lget(loc.slot); this.lget(dCnt); this.op(OP_I64_EXTEND_I32_U, OP_I64_ADD); this.lset(loc.slot);
                      } else {
                        this.lget(loc.slot); this.lget(dCnt); this.op(OP_F64_CONVERT_I32_U, OP_F64_ADD); this.lset(loc.slot);
                      }
                      this.endBlock();
                      return;
                    }
                  }
                  // 3a-i32bit (Bet 170): u32[] / i32[] bitwise-mask / CIDR / 2-array eq/ne count (8 lanes/iter via i32x4!)
                  if (t0.kind === "assign" && (op === "==" || op === "!=" || op === "&&")) {
                    const loc = this.locals.get(t0.name);
                    const isInc1 =
                      (t0.op === "+=" && t0.value.kind === "int" && t0.value.value === 1) ||
                      (t0.op === "=" && t0.value.kind === "binary" && t0.value.op === "+" &&
                        ((t0.value.left.kind === "ident" && t0.value.left.name === t0.name && t0.value.right.kind === "int" && t0.value.right.value === 1) ||
                         (t0.value.right.kind === "ident" && t0.value.right.name === t0.name && t0.value.left.kind === "int" && t0.value.left.value === 1)));
                    if (loc && (loc.kind === "i64" || loc.kind === "f64") && isInc1) {
                      type BitNode =
                        | { kind: "arr"; key: string; dpLocal: number }
                        | { kind: "scalar"; expr: Expr }
                        | { kind: "bin"; op: number; left: BitNode; right: BitNode };
                      const hasArr = (n: BitNode): boolean =>
                        n.kind === "arr" ? true : n.kind === "bin" ? hasArr(n.left) || hasArr(n.right) : false;
                      const parseBitNode = (ex: Expr): BitNode | null => {
                        const m = matchUnit(ex);
                        if (m && (m.elemType === "u32" || m.elemType === "i32")) return { kind: "arr", key: m.name, dpLocal: m.dpLocal };
                        if (ex.kind === "binary" && (ex.op === "&" || ex.op === "|" || ex.op === "^")) {
                          const l = parseBitNode(ex.left);
                          const r = parseBitNode(ex.right);
                          if (l && r) return { kind: "bin", op: ex.op === "&" ? 0x4e : ex.op === "|" ? 0x50 : 0x51, left: l, right: r };
                          return null;
                        }
                        if (ex.kind === "call" && ex.callee.kind === "prop" && ex.namedArgs.length === 0) {
                          const bp = ex.callee.prop;
                          if (bp === "and" || bp === "or" || bp === "xor" || bp === "band" || bp === "bor" || bp === "bxor") {
                            const sop = (bp === "and" || bp === "band") ? 0x4e : (bp === "or" || bp === "bor") ? 0x50 : 0x51;
                            if (ex.callee.object.kind === "ident" && ex.callee.object.name === "math" && ex.args.length === 2) {
                              const l = parseBitNode(ex.args[0]!);
                              const r = parseBitNode(ex.args[1]!);
                              if (l && r) return { kind: "bin", op: sop, left: l, right: r };
                            } else if (ex.args.length === 1) {
                              const l = parseBitNode(ex.callee.object);
                              const r = parseBitNode(ex.args[0]!);
                              if (l && r) return { kind: "bin", op: sop, left: l, right: r };
                            }
                          }
                          return null;
                        }
                        if (!exprUsesIter(ex) && this.isNumeric(ex)) return { kind: "scalar", expr: ex };
                        return null;
                      };
                      const parseZeroTerm = (ex: Expr, allowNe: boolean): { node: BitNode; isNe: boolean } | null => {
                        if (ex.kind !== "binary" || (ex.op !== "==" && (!allowNe || ex.op !== "!="))) return null;
                        const isNe = ex.op === "!=";
                        const zL = ex.left.kind === "int" && ex.left.value === 0;
                        const zR = ex.right.kind === "int" && ex.right.value === 0;
                        if (zL || zR) {
                          const n = parseBitNode(zR ? ex.left : ex.right);
                          if (n && n.kind === "bin" && hasArr(n)) return { node: n, isNe };
                        }
                        const mL = matchUnit(ex.left);
                        const mR = matchUnit(ex.right);
                        if (mL && mR && (mL.elemType === "u32" || mL.elemType === "i32") && mL.elemType === mR.elemType) {
                          return { node: { kind: "bin", op: 0x51, left: { kind: "arr", key: mL.name, dpLocal: mL.dpLocal }, right: { kind: "arr", key: mR.name, dpLocal: mR.dpLocal } }, isNe };
                        }
                        return null;
                      };
                      let root: BitNode | null = null;
                      let isNe = false;
                      if (op === "&&") {
                        const flat: Expr[] = [];
                        const collect = (e: Expr) => {
                          if (e.kind === "binary" && e.op === "&&") { collect(e.left); collect(e.right); }
                          else flat.push(e);
                        };
                        collect(b0.cond);
                        if (flat.length >= 2 && flat.length <= 8) {
                          let ok = true;
                          for (const f of flat) {
                            const t = parseZeroTerm(f, false);
                            if (!t) { ok = false; break; }
                            root = root ? { kind: "bin", op: 0x50, left: root, right: t.node } : t.node;
                          }
                          if (!ok) root = null;
                        }
                      } else {
                        const t = parseZeroTerm(b0.cond, true);
                        if (t) { root = t.node; isNe = t.isNe; }
                      }
                      if (root) {
                        const ee = makeEndExcl();
                        const arrPtrs = new Map<string, number>();
                        const scalarVecs = new Map<Expr, number>();
                        const prep = (n: BitNode) => {
                          if (n.kind === "arr") {
                            if (!arrPtrs.has(n.key)) {
                              const p = this.allocLocal(I32);
                              this.lget(n.dpLocal); this.lget(idx); this.i32(2); this.op(OP_I32_SHL, OP_I32_ADD); this.lset(p);
                              arrPtrs.set(n.key, p);
                            }
                          } else if (n.kind === "scalar") {
                            const v = this.allocLocal(V128);
                            this.emitI32Expr(n.expr); this.simd(0x11); this.lset(v);
                            scalarVecs.set(n.expr, v);
                          } else {
                            prep(n.left); prep(n.right);
                          }
                        };
                        prep(root);
                        const vZero = this.allocLocal(V128);
                        const dCnt = this.allocLocal(I32);
                        this.v128Zero(); this.lset(vZero);
                        this.i32(0); this.lset(dCnt);
                        const cmpOp = isNe ? 0x38 : 0x37; // i32x4.ne / i32x4.eq
                        const evalNode = (n: BitNode, off: number) => {
                          if (n.kind === "arr") {
                            this.lget(arrPtrs.get(n.key)!); this.v128Load(off);
                          } else if (n.kind === "scalar") {
                            this.lget(scalarVecs.get(n.expr)!);
                          } else {
                            evalNode(n.left, off); evalNode(n.right, off); this.simd(n.op);
                          }
                        };
                        this.enterLoop(VOID);
                        this.lget(idx); this.i32(8); this.op(OP_I32_ADD); this.lget(ee); this.op(OP_I32_LE_S);
                        this.enterIf(VOID);
                        this.lget(dCnt);
                        evalNode(root, 0); this.lget(vZero); this.simd(cmpOp); this.simd(0xa4); this.op(OP_I32_POPCNT, OP_I32_ADD);
                        evalNode(root, 16); this.lget(vZero); this.simd(cmpOp); this.simd(0xa4); this.op(OP_I32_POPCNT, OP_I32_ADD);
                        this.lset(dCnt);
                        for (const p of arrPtrs.values()) {
                          this.lget(p); this.i32(32); this.op(OP_I32_ADD); this.lset(p);
                        }
                        this.lget(idx); this.i32(8); this.op(OP_I32_ADD); this.lset(idx);
                        this.br(1);
                        this.endBlock();
                        this.endBlock();
                        if (loc.kind === "i64") {
                          this.lget(loc.slot); this.lget(dCnt); this.op(OP_I64_EXTEND_I32_U, OP_I64_ADD); this.lset(loc.slot);
                        } else {
                          this.lget(loc.slot); this.lget(dCnt); this.op(OP_F64_CONVERT_I32_U, OP_F64_ADD); this.lset(loc.slot);
                        }
                        return;
                      }
                    }
                  }
                  // 3b: u8[] clamp `if (a[i] > k) { a[i] = k }` (i8x16.min_u) or `< k` (i8x16.max_u), 32B/iter!
                  if (
                    t0.kind === "index_assign" && t0.op === "=" &&
                    t0.index.kind === "ident" && t0.index.name === stmt.iterVar &&
                    t0.value.kind === "int" && t0.value.value >= 0 && t0.value.value <= 255
                  ) {
                    const dk = resolveArrKey(t0.target);
                    const ht = dk ? this.hoistedLoopTbufs.get(dk) : undefined;
                    if (ht && ht.elemType === "u8" && ht.stride === 1) {
                      const kv = t0.value.value;
                      let isMinU: boolean | null = null;
                      const mL = matchUnit(b0.cond.left);
                      const mR = matchUnit(b0.cond.right);
                      if (mL && mL.name === dk && b0.cond.right.kind === "int" && b0.cond.right.value === kv) {
                        if (op === ">" || op === ">=") isMinU = true;
                        else if (op === "<" || op === "<=") isMinU = false;
                      } else if (mR && mR.name === dk && b0.cond.left.kind === "int" && b0.cond.left.value === kv) {
                        if (op === "<" || op === "<=") isMinU = true;
                        else if (op === ">" || op === ">=") isMinU = false;
                      }
                      if (isMinU !== null) {
                        const ee = makeEndExcl();
                        const vk = this.allocLocal(V128);
                        const pA = this.allocLocal(I32);
                        const simdOp = isMinU ? 0x77 : 0x79;
                        this.i32(kv); this.simd(0x0f); this.lset(vk);
                        this.lget(ht.dpLocal); this.lget(idx); this.op(OP_I32_ADD); this.lset(pA);
                        this.enterLoop(VOID);
                        this.lget(idx); this.i32(32); this.op(OP_I32_ADD); this.lget(ee); this.op(OP_I32_LE_S);
                        this.enterIf(VOID);
                        this.lget(pA); this.lget(pA); this.v128Load(0); this.lget(vk); this.simd(simdOp); this.v128Store(0);
                        this.lget(pA); this.lget(pA); this.v128Load(16); this.lget(vk); this.simd(simdOp); this.v128Store(16);
                        this.lget(pA); this.i32(32); this.op(OP_I32_ADD); this.lset(pA);
                        this.lget(idx); this.i32(32); this.op(OP_I32_ADD); this.lset(idx);
                        this.br(1);
                        this.endBlock();
                        this.endBlock();
                        return;
                      }
                    }
                  }
                  // 3b2 (Bet 152 + Bet 169): f64[] / f32[] ReLU / clamp `if (a[i] < k) { a[i] = k }` (f64x2/f32x4.max) or `> k` (min), 4 doubles or 8 floats/iter!
                  if (
                    t0.kind === "index_assign" && t0.op === "=" &&
                    t0.index.kind === "ident" && t0.index.name === stmt.iterVar &&
                    (t0.value.kind === "float" || t0.value.kind === "int")
                  ) {
                    const dk = resolveArrKey(t0.target);
                    const ht = dk ? this.hoistedLoopTbufs.get(dk) : undefined;
                    if (ht && (ht.elemType === "f64" || ht.elemType === "f32") && ht.stride === 1) {
                      const kv = t0.value.value;
                      const isF32 = ht.elemType === "f32";
                      const exactOk = !isF32 || Math.fround(kv) === kv;
                      let isMinF: boolean | null = null;
                      const mL = matchUnit(b0.cond.left);
                      const mR = matchUnit(b0.cond.right);
                      if (mL && mL.name === dk && (b0.cond.right.kind === "float" || b0.cond.right.kind === "int") && b0.cond.right.value === kv) {
                        if (op === ">" || op === ">=") isMinF = true;
                        else if (op === "<" || op === "<=") isMinF = false;
                      } else if (mR && mR.name === dk && (b0.cond.left.kind === "float" || b0.cond.left.kind === "int") && b0.cond.left.value === kv) {
                        if (op === "<" || op === "<=") isMinF = true;
                        else if (op === ">" || op === ">=") isMinF = false;
                      }
                      if (isMinF !== null && exactOk) {
                        const sh = isF32 ? 2 : 3;
                        const step = isF32 ? 8 : 4;
                        const ee = makeEndExcl();
                        const vk = this.allocLocal(V128);
                        const pA = this.allocLocal(I32);
                        const simdOp = isF32 ? (isMinF ? 0xea : 0xeb) : (isMinF ? 0xf6 : 0xf7);
                        this.f64(kv);
                        if (isF32) { this.op(OP_F32_DEMOTE_F64); this.simd(0x13); } else { this.simd(0x14); }
                        this.lset(vk);
                        this.lget(ht.dpLocal); this.lget(idx); this.i32(sh); this.op(OP_I32_SHL, OP_I32_ADD); this.lset(pA);
                        this.enterLoop(VOID);
                        this.lget(idx); this.i32(step); this.op(OP_I32_ADD); this.lget(ee); this.op(OP_I32_LE_S);
                        this.enterIf(VOID);
                        this.lget(pA); this.lget(pA); this.v128Load(0); this.lget(vk); this.simd(simdOp); this.v128Store(0);
                        this.lget(pA); this.lget(pA); this.v128Load(16); this.lget(vk); this.simd(simdOp); this.v128Store(16);
                        this.lget(pA); this.i32(32); this.op(OP_I32_ADD); this.lset(pA);
                        this.lget(idx); this.i32(step); this.op(OP_I32_ADD); this.lset(idx);
                        this.br(1);
                        this.endBlock();
                        this.endBlock();
                        return;
                      }
                    }
                  }
                  // 3c: f64[] / f32[] / i32[] / u32[] min or max: `if (a[i] > best) { best = a[i] }` or `<`
                  if (t0.kind === "assign" && t0.op === "=" && (op === ">" || op === ">=" || op === "<" || op === "<=")) {
                    const loc = this.locals.get(t0.name);
                    const ma = matchUnit(t0.value);
                    let isMax: boolean | null = null;
                    if (ma) {
                      const mL = matchUnit(b0.cond.left);
                      const mR = matchUnit(b0.cond.right);
                      if (mL && mL.name === ma.name && b0.cond.right.kind === "ident" && b0.cond.right.name === t0.name) {
                        isMax = op === ">" || op === ">=";
                      } else if (mR && mR.name === ma.name && b0.cond.left.kind === "ident" && b0.cond.left.name === t0.name) {
                        isMax = op === "<" || op === "<=";
                      }
                    }
                    if (loc && ma && isMax !== null) {
                      if (ma.elemType === "f64" && loc.kind === "f64") {
                        const ee = makeEndExcl();
                        const acc0 = this.allocLocal(V128);
                        const acc1 = this.allocLocal(V128);
                        const pA = this.allocLocal(I32);
                        const mV = this.allocLocal(V128);
                        const simdOp = isMax ? 0xf7 : 0xf6;
                        this.lget(loc.slot); this.simd(0x14); this.ltee(acc0); this.lset(acc1);
                        this.lget(ma.dpLocal); this.lget(idx); this.i32(3); this.op(OP_I32_SHL, OP_I32_ADD); this.lset(pA);
                        this.enterLoop(VOID);
                        this.lget(idx); this.i32(4); this.op(OP_I32_ADD); this.lget(ee); this.op(OP_I32_LE_S);
                        this.enterIf(VOID);
                        this.lget(acc0); this.lget(pA); this.v128Load(0); this.simd(simdOp); this.lset(acc0);
                        this.lget(acc1); this.lget(pA); this.v128Load(16); this.simd(simdOp); this.lset(acc1);
                        this.lget(pA); this.i32(32); this.op(OP_I32_ADD); this.lset(pA);
                        this.lget(idx); this.i32(4); this.op(OP_I32_ADD); this.lset(idx);
                        this.br(1);
                        this.endBlock();
                        this.endBlock();
                        this.lget(acc0); this.lget(acc1); this.simd(simdOp); this.lset(mV);
                        this.lget(mV); this.simdLane(0x21, 0);
                        this.lget(mV); this.simdLane(0x21, 1);
                        this.op(isMax ? OP_F64_MAX : OP_F64_MIN);
                        this.lset(loc.slot);
                        return;
                      }
                      if (ma.elemType === "f32" && loc.kind === "f64") {
                        this.lget(loc.slot); this.op(OP_F32_DEMOTE_F64, OP_F64_PROMOTE_F32);
                        this.lget(loc.slot); this.op(OP_F64_EQ);
                        this.enterIf(VOID);
                        const ee = makeEndExcl();
                        const acc0 = this.allocLocal(V128);
                        const acc1 = this.allocLocal(V128);
                        const pA = this.allocLocal(I32);
                        const mV = this.allocLocal(V128);
                        const simdOp = isMax ? 0xeb : 0xea;
                        const f64Op = isMax ? OP_F64_MAX : OP_F64_MIN;
                        this.lget(loc.slot); this.op(OP_F32_DEMOTE_F64); this.simd(0x13); this.ltee(acc0); this.lset(acc1);
                        this.lget(ma.dpLocal); this.lget(idx); this.i32(2); this.op(OP_I32_SHL, OP_I32_ADD); this.lset(pA);
                        this.enterLoop(VOID);
                        this.lget(idx); this.i32(8); this.op(OP_I32_ADD); this.lget(ee); this.op(OP_I32_LE_S);
                        this.enterIf(VOID);
                        this.lget(acc0); this.lget(pA); this.v128Load(0); this.simd(simdOp); this.lset(acc0);
                        this.lget(acc1); this.lget(pA); this.v128Load(16); this.simd(simdOp); this.lset(acc1);
                        this.lget(pA); this.i32(32); this.op(OP_I32_ADD); this.lset(pA);
                        this.lget(idx); this.i32(8); this.op(OP_I32_ADD); this.lset(idx);
                        this.br(1);
                        this.endBlock();
                        this.endBlock();
                        this.lget(acc0); this.lget(acc1); this.simd(simdOp); this.lset(mV);
                        this.lget(mV); this.simdLane(0x1f, 0); this.op(OP_F64_PROMOTE_F32);
                        this.lget(mV); this.simdLane(0x1f, 1); this.op(OP_F64_PROMOTE_F32); this.op(f64Op);
                        this.lget(mV); this.simdLane(0x1f, 2); this.op(OP_F64_PROMOTE_F32); this.op(f64Op);
                        this.lget(mV); this.simdLane(0x1f, 3); this.op(OP_F64_PROMOTE_F32); this.op(f64Op);
                        this.lset(loc.slot);
                        this.endBlock();
                        return;
                      }
                      if ((ma.elemType === "i32" || ma.elemType === "u32") && loc.kind === "i64") {
                        const isU = ma.elemType === "u32";
                        const init32 = this.allocLocal(I32);
                        this.lget(loc.slot); this.op(OP_I32_WRAP_I64); this.ltee(init32);
                        this.op(isU ? OP_I64_EXTEND_I32_U : OP_I64_EXTEND_I32_S);
                        this.lget(loc.slot); this.op(OP_I64_EQ);
                        this.enterIf(VOID);
                        const ee = makeEndExcl();
                        const acc0 = this.allocLocal(V128);
                        const acc1 = this.allocLocal(V128);
                        const pA = this.allocLocal(I32);
                        const mV = this.allocLocal(V128);
                        const l0 = this.allocLocal(I32);
                        const l1 = this.allocLocal(I32);
                        const simdOp = isU ? (isMax ? 0xb9 : 0xb7) : (isMax ? 0xb8 : 0xb6);
                        const cmpOp = isU ? (isMax ? OP_I32_GT_U : OP_I32_LT_U) : (isMax ? OP_I32_GT_S : OP_I32_LT_S);
                        this.lget(init32); this.simd(0x11); this.ltee(acc0); this.lset(acc1);
                        this.lget(ma.dpLocal); this.lget(idx); this.i32(2); this.op(OP_I32_SHL, OP_I32_ADD); this.lset(pA);
                        this.enterLoop(VOID);
                        this.lget(idx); this.i32(8); this.op(OP_I32_ADD); this.lget(ee); this.op(OP_I32_LE_S);
                        this.enterIf(VOID);
                        this.lget(acc0); this.lget(pA); this.v128Load(0); this.simd(simdOp); this.lset(acc0);
                        this.lget(acc1); this.lget(pA); this.v128Load(16); this.simd(simdOp); this.lset(acc1);
                        this.lget(pA); this.i32(32); this.op(OP_I32_ADD); this.lset(pA);
                        this.lget(idx); this.i32(8); this.op(OP_I32_ADD); this.lset(idx);
                        this.br(1);
                        this.endBlock();
                        this.endBlock();
                        this.lget(acc0); this.lget(acc1); this.simd(simdOp); this.lset(mV);
                        // Reduce 4 lanes to 1 scalar i32
                        this.lget(mV); this.simdLane(0x1b, 0); this.lset(l0);
                        this.lget(mV); this.simdLane(0x1b, 1); this.lset(l1);
                        this.lget(l0); this.lget(l1); this.lget(l0); this.lget(l1); this.op(cmpOp, OP_SELECT); this.lset(l0);
                        this.lget(mV); this.simdLane(0x1b, 2); this.lset(l1);
                        this.lget(l0); this.lget(l1); this.lget(l0); this.lget(l1); this.op(cmpOp, OP_SELECT); this.lset(l0);
                        this.lget(mV); this.simdLane(0x1b, 3); this.lset(l1);
                        this.lget(l0); this.lget(l1); this.lget(l0); this.lget(l1); this.op(cmpOp, OP_SELECT);
                        this.op(isU ? OP_I64_EXTEND_I32_U : OP_I64_EXTEND_I32_S);
                        this.lset(loc.slot);
                        this.endBlock();
                        return;
                      }
                    }
                  }
                }
              };
              emitV128Loop();
            }
            emitRangeLoopBody();
            this.hoistedLoopTbufs.clear();
            this.emitElse();
            emitRangeLoopBody();
            this.endBlock();
            return;
          }

          emitRangeLoopBody();
          return;
        }
        // General iterable `for x in xs` (with hoisted zero-call VerinList fast path!)
        const coll = this.allocLocal(I64);
        const len = this.allocLocal(I32);
        const idx = this.allocLocal(I32);
        const isList = this.allocLocal(I32);
        const itemsPtr = this.allocLocal(I32);
        this.emitValExpr(stmt.iterable); this.ltee(coll);
        this.i64(VERIN_TAG_MASK); this.op(OP_I64_AND); this.i64(VERIN_TAG_LIST); this.op(OP_I64_EQ);
        this.ltee(isList);
        this.enterIf(VOID);
        const lp = this.allocLocal(I32);
        this.lget(coll); this.op(OP_I32_WRAP_I64); this.ltee(lp);
        this.i32Load(4); this.lset(len);
        this.lget(lp); this.i32Load(16); this.lset(itemsPtr);
        this.emitElse();
        this.lget(coll); this.callImp("verin_iter_len", [I64], [I32]); this.lset(len);
        this.endBlock();
        this.i32(0); this.lset(idx);

        this.enterBlock(VOID);
        const breakDepth = this.depth;
        this.enterLoop(VOID);
        const loopDepth = this.depth;
        this.lget(idx); this.lget(len); this.op(OP_I32_GE_S); this.brIf(1);
        this.emitFuel(1, true);
        this.storeLocalOrDurableVal(stmt.iterVar, () => {
          this.lget(isList);
          this.enterIf(I64);
          this.lget(itemsPtr); this.lget(idx); this.i32(3); this.op(OP_I32_SHL); this.op(OP_I32_ADD);
          this.i64Load(0);
          this.emitElse();
          this.lget(coll); this.lget(idx); this.callImp("verin_iter_get", [I64, I32], [I64]);
          this.endBlock();
        });
        this.enterBlock(VOID);
        const contDepth = this.depth;
        this.loops.push({ breakDepth, continueDepth: contDepth });
        this.emitStmts(stmt.body);
        this.loops.pop();
        this.endBlock();
        this.lget(idx); this.i32(1); this.op(OP_I32_ADD); this.lset(idx);
        this.br(this.depth - loopDepth);
        this.endBlock();
        this.endBlock();
        return;
      }
      case "repeat": {
        const iters = this.allocLocal(I32);
        const maxLim = this.allocLocal(I32);
        this.i32(0); this.lset(iters);
        if (stmt.max) this.emitI32Expr(stmt.max); else this.i32(0x7fffffff);
        this.lset(maxLim);
        this.enterBlock(VOID);
        const breakDepth = this.depth;
        this.enterLoop(VOID);
        const loopDepth = this.depth;
        this.lget(iters); this.lget(maxLim); this.op(OP_I32_GE_S); this.brIf(1);
        this.emitFuel(1, true);
        this.enterBlock(VOID);
        const contDepth = this.depth;
        this.loops.push({ breakDepth, continueDepth: contDepth });
        if (stmt.body) this.emitStmts(stmt.body);
        this.loops.pop();
        this.endBlock();
        this.lget(iters); this.i32(1); this.op(OP_I32_ADD); this.lset(iters);
        if (stmt.until) {
          this.emitBoolExpr(stmt.until);
          this.brIf(this.depth - breakDepth);
        }
        this.br(this.depth - loopDepth);
        this.endBlock();
        this.endBlock();
        return;
      }
      case "until": {
        if (this.loops.length > 0) {
          this.emitBoolExpr(stmt.cond);
          this.brIf(this.depth - this.loops[this.loops.length - 1].breakDepth);
        }
        return;
      }
      case "break": {
        if (this.loops.length > 0) this.br(this.depth - this.loops[this.loops.length - 1].breakDepth);
        return;
      }
      case "continue": {
        if (this.loops.length > 0) this.br(this.depth - this.loops[this.loops.length - 1].continueDepth);
        return;
      }
      case "return": {
        this.runDefers(false);
        if (this.inUserFn) {
          if (this.retAbi.startsWith("simd:")) {
            const st = this.retAbi.slice(5);
            const k = getSimdChunkCount(st);
            if (stmt.value) {
              const slots = this.simdEmitter.emitSimdToLocals(stmt.value, st);
              for (const s of slots) this.lget(s);
            } else {
              for (let c = 0; c < k; c++) this.v128Zero();
            }
          } else if (this.retAbi === "f64") {
            if (stmt.value) this.emitF64Expr(stmt.value); else this.f64(0);
          } else if (this.retAbi === "i64") {
            if (stmt.value) this.emitI64Expr(stmt.value); else this.i64(0n);
          } else if (this.retAbi === "bool") {
            if (stmt.value) this.emitBoolExpr(stmt.value); else this.i32(0);
          } else if (this.retAbi === "val") {
            if (stmt.value) this.emitReturnValExpr(stmt.value); else this.i64(VERIN_NULL);
          }
          this.op(OP_RETURN);
          return;
        }
        // State finish (`return expr`)
        const finalId = this.ir.states.find((s) => s.isFinal)?.id ?? this.ir.initialStateId;
        this.pushM();
        this.i32(finalId);
        if (stmt.value) this.emitValExpr(stmt.value); else this.i64(VERIN_NULL);
        this.callImp("verin_finish", [I32, I32, I64], []);
        return;
      }
      case "emit": {
        const pRaw = this.pool.internRaw(stmt.port);
        if (stmt.args.length === 0) {
          this.pushM(); this.i32(pRaw.ptr); this.i32(pRaw.len);
          this.callImp("verin_emit0", [I32, I32, I32], []);
        } else if (stmt.args.length === 1) {
          this.pushM(); this.i32(pRaw.ptr); this.i32(pRaw.len); this.emitValExpr(stmt.args[0]);
          this.callImp("verin_emit1", [I32, I32, I32, I64], []);
        } else if (stmt.args.length === 2) {
          this.pushM(); this.i32(pRaw.ptr); this.i32(pRaw.len);
          this.emitValExpr(stmt.args[0]); this.emitValExpr(stmt.args[1]);
          this.callImp("verin_emit2", [I32, I32, I32, I64, I64], []);
        } else if (stmt.args.length === 3) {
          this.pushM(); this.i32(pRaw.ptr); this.i32(pRaw.len);
          this.emitValExpr(stmt.args[0]); this.emitValExpr(stmt.args[1]); this.emitValExpr(stmt.args[2]);
          this.callImp("verin_emit3", [I32, I32, I32, I64, I64, I64], []);
        } else {
          this.pushM(); this.i32(pRaw.ptr); this.i32(pRaw.len); this.emitArgsList(stmt.args);
          this.callImp("verin_emit_event", [I32, I32, I32, I64], []);
        }
        return;
      }
      case "transition": {
        const target = this.ir.states.find((s) => s.name === stmt.target.state);
        if (!target) return;
        this.pushM();
        this.i32(target.id);
        if (stmt.target.args.length > 0) this.emitArgsList(stmt.target.args); else this.i64(VERIN_NULL);
        this.callImp("verin_transition", [I32, I32, I64], []);
        return;
      }
      case "postpone": {
        this.pushM(); this.i32(0);
        this.callImp("verin_postpone_event", [I32, I32], []);
        return;
      }
      case "commit": {
        this.pushM(); this.callImp("verin_tx_commit", [I32], []); return;
      }
      case "rollback": {
        this.pushM();
        if (stmt.reason) this.emitValExpr(stmt.reason); else this.i64(VERIN_NULL);
        this.callImp("verin_tx_rollback", [I32, I64], []);
        return;
      }
      case "defer": {
        const armed = this.allocLocal(I32);
        this.i32(1); this.lset(armed);
        this.deferStack.push({ onErrorOnly: stmt.onErrorOnly, body: stmt.body, armedLocal: armed });
        return;
      }
      case "expr": {
        if (isSimdVoidExpr(stmt.expr, this.simdEnv, this.fnRetSimd)) {
          this.simdEmitter.tryEmitVoidStore(stmt.expr);
          return;
        }
        const simdTy = inferSimdExprType(stmt.expr, this.simdEnv, this.fnRetSimd);
        if (simdTy) {
          this.simdEmitter.emitSimdToLocals(stmt.expr, simdTy);
          return;
        }
        this.emitValExpr(stmt.expr);
        this.op(OP_DROP);
        return;
      }
      case "assert":
        return;
      case "struct_inv_check": {
        if (this.ir.mode === "raw") return;
        this.emitBoolExpr(stmt.cond);
        this.op(OP_I32_EQZ);
        this.enterIf(VOID);
        this.pushM();
        this.i32(8000 + stmt.index);
        this.callImp("verin_trap_invariant", [I32, I32], []);
        this.op(OP_UNREACHABLE);
        this.endBlock();
        return;
      }
    }
  }
}

export interface EmitWasmRtOptions {
  mode?: ExecutionMode;
  fuelMetering?: FuelMeteringMode;
  target?: CompileTarget;
}

/**
 * Pure TypeScript zero-dependency `.st` -> `.wasm` compiler targeting the precompiled
 * `runtime/verin_rt.wasm` (`i64` NaN-boxed `VerinVal`, ZERO `clang` / `wasm-ld`!).
 */
export function emitWasmRt(checked: CheckedProgram, options: EmitWasmRtOptions = {}): WasmRtBuildResult {
  const mode: ExecutionMode = options.mode ?? "fast";
  const target = options.target ?? defaultWasmTarget(true);
  const loweredProg = lowerTargetMatchesInProgram(checked.program, target);
  checked = { ...checked, program: loweredProg, states: lowerTargetMatchesInStates(checked.states, target) };
  const ir = buildIr(checked, { mode, fuelMetering: options.fuelMetering, isWasm32: true });

  const pool = new WasmDataPool();
  const tbl = new TypeAndImportTable();

  // Enums
  const enumValues = new Map<string, Map<string, number>>();
  for (const en of checked.program.enums ?? []) {
    if (en.isPayloadEnum) continue;
    const m = new Map<string, number>();
    for (const v of en.variants) m.set(v.name, v.value);
    enumValues.set(en.name, m);
  }
  for (const bs of checked.program.bitsets ?? []) {
    const m = new Map<string, number>();
    for (const f of bs.flags) m.set(f.name, f.mask);
    m.set("ALL", bs.allMask);
    m.set("NONE", 0);
    enumValues.set(bs.name, m);
  }
  const enumNames = new Set(enumValues.keys());

  // Nominal structs
  const structs = new Map<string, StructInfo>();
  for (const st of checked.program.structs ?? []) {
    const descAddr = pool.internStructDesc(st.name, st.fields.map((f) => f.name));
    const fields = st.fields.map((f, idx) => ({ name: f.name, typeName: f.typeName, defaultExpr: f.defaultExpr, idx }));
    structs.set(st.name, { name: st.name, descAddr, fields, fieldIdx: new Map(fields.map((f) => [f.name, f.idx])) });
  }

  const paramAbiOf = (p: { typeName?: string; mutable?: boolean }): ValAbi => {
    if (p.mutable) return "mutptr";
    const t = (p.typeName ?? "").trim();
    if (ALL_SIMD_TYPES.has(t)) return `simd:${t}`;
    if (SCALAR_NUM_TYPES.has(t) || enumNames.has(t)) return "f64";
    if (t === "bool") return "bool";
    return "val";
  };

  const hasTryProp = (stmts: Stmt[]): boolean => {
    const checkE = (e: Expr): boolean => {
      if (e.kind === "try_propagate" || e.kind === "null") return true;
      if (e.kind === "binary") return checkE(e.left) || checkE(e.right);
      if (e.kind === "ternary") return checkE(e.thenExpr) || checkE(e.elseExpr);
      if (e.kind === "match") return e.arms.some((a) => hasTryProp(a.body));
      return false;
    };
    for (const s of stmts) {
      if (s.kind === "return" && (!s.value || checkE(s.value))) return true;
      if (s.kind === "if" && (hasTryProp(s.thenBranch) || hasTryProp(s.elseBranch))) return true;
      if (s.kind === "for" && hasTryProp(s.body)) return true;
      if (s.kind === "expr" && checkE(s.expr)) return true;
    }
    return false;
  };

  const retAbiOf = (t: string | undefined, body: Stmt[]): "f64" | "bool" | "val" => {
    if (!t || hasTryProp(body)) return "val";
    const c = t.trim();
    if (SCALAR_NUM_TYPES.has(c) || enumNames.has(c)) return "f64";
    if (c === "bool") return "bool";
    return "val";
  };

  const fnRetSimd = collectSimdFnReturnTypes(checked.program);
  const abiToWasm = (a: ValAbi): number => (a === "f64" ? F64 : a === "bool" || a === "mutptr" ? I32 : I64);
  const abiToWasmVals = (a: ValAbi): number[] => {
    if (a.startsWith("simd:")) return Array(getSimdChunkCount(a.slice(5))).fill(V128);
    return [abiToWasm(a)];
  };
  const machineBytes = HDR_SIZE + ir.fields.length * 8;
  const spGlobalIdx = 0; // Global 0 = mutable scratch SP, Global 1 = immutable __heap_base

  // Plan defined function indices:
  // 0: verin_machine_init
  // 1: verin_machine_enter_state
  // 2: verin_machine_exit_state
  // 3: verin_machine_handle_event
  // 4: verin_machine_check_invariants
  // 5: verin_machine_eval_view
  // 6: verin_machine_step_fast
  // 7: verin_machine_step_raw
  // 8: verin_machine_new
  // 9: verin_machine_start
  // 10: verin_machine_free
  // 11..: input setters, user fns, direct views
  const DEF_INIT = 0;
  const DEF_ENTER = 1;
  const DEF_EXIT = 2;
  const DEF_HANDLE = 3;
  const DEF_INV = 4;
  const DEF_EVAL_VIEW = 5;
  const DEF_STEP_FAST = 6;
  const DEF_STEP_RAW = 7;
  const DEF_NEW = 8;
  const DEF_START = 9;
  const DEF_FREE = 10;

  let nextDef = 11;
  const inputFields = ir.fields.filter((f) => f.scope === "input");
  const inputSetterDefs = inputFields.map((f) => ({ field: f, defIdx: nextDef++, name: `verin_machine_set_input_${sanitizeSym(f.name)}` }));

  const userFns = new Map<string, UserFnSig>();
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
      if (["floor", "ceil", "round", "bxor", "band", "bor", "bshl", "bshr", "imul", "uadd", "rotl", "rotr", "bnot"].includes(e.callee.prop)) return false;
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
    const scanE = (e: Expr) => {
      if (e.kind === "call") {
        if (e.callee.kind === "ident") {
          const mp = fnMutParamIndices.get(e.callee.name);
          if (mp) for (const idx of mp) { const a = e.args[idx]; if (a && a.kind === "ident") out.add(a.name); }
        }
        scanE(e.callee); for (const a of e.args) scanE(a); for (const na of e.namedArgs) scanE(na.value);
      } else if (e.kind === "binary") { scanE(e.left); scanE(e.right); }
      else if (e.kind === "unary" || e.kind === "spread" || e.kind === "try" || e.kind === "try_propagate") { scanE(e.expr); }
      else if (e.kind === "ternary") { scanE(e.cond); scanE(e.thenExpr); scanE(e.elseExpr); }
      else if (e.kind === "prop") { scanE(e.object); }
      else if (e.kind === "index") { scanE(e.object); if (e.index.kind !== "range") scanE(e.index); }
      else if (e.kind === "list") { for (const it of e.items) scanE(it); }
      else if (e.kind === "record") { for (const en of e.entries) scanE(en.value); }
    };
    const scanS = (ss: Stmt[]) => {
      for (const s of ss) {
        if (s.kind === "assign") { out.add(s.name); scanE(s.value); }
        else if (s.kind === "expr") scanE(s.expr);
        else if (s.kind === "return" && s.value) scanE(s.value);
        else if (s.kind === "if") { scanE(s.cond); scanS(s.thenBranch); scanS(s.elseBranch); }
        else if (s.kind === "for") { out.add(s.iterVar); scanE(s.iterable); scanS(s.body); }
      }
    };
    scanS(body);
    return out;
  };
  const fnReturnsCleanInt = (body: Stmt[]): boolean => {
    let ok = true;
    const scanS = (ss: Stmt[]) => {
      for (let i = 0; i < ss.length && ok; i++) {
        const s = ss[i];
        if (s.kind === "return") { if (s.value && hasFloatExpr(s.value)) ok = false; }
        else if (s.kind === "if") { scanS(s.thenBranch); scanS(s.elseBranch); }
        else if (s.kind === "for") { scanS(s.body); }
        else if (i === ss.length - 1 && s.kind === "expr" && hasFloatExpr(s.expr)) ok = false;
      }
    };
    scanS(body);
    return ok;
  };
  const useWasmI64FnAbi = mode !== "raw" && isWasmBetEnabled("wasm_i64_fn_abi", true);
  for (const fn of checked.program.fns) {
    const reassigned = fnBodyReassigned(fn.body);
    const paramAbis: ValAbi[] = fn.params.map((p) => {
      if (p.mutable) return "mutptr";
      const t = p.typeName?.trim();
      if (useWasmI64FnAbi && t && INT_ABI_TYPES.has(t) && !reassigned.has(p.name)) return "i64";
      return paramAbiOf(p);
    });
    let retAbi: RetAbi = retAbiOf(fn.returnType, fn.body);
    const simdRet = fn.returnType?.trim();
    if (simdRet && ALL_SIMD_TYPES.has(simdRet)) {
      retAbi = `simd:${simdRet}`;
    } else if (useWasmI64FnAbi && retAbi === "f64" && fn.returnType && INT_ABI_TYPES.has(fn.returnType.trim()) && fnReturnsCleanInt(fn.body)) {
      retAbi = "i64";
    }
    userFns.set(fn.name, { defIdx: nextDef++, name: fn.name, params: fn.params, paramAbis, retAbi });
  }

  const viewDefIdxs = new Map<string, { defIdx: number; paramAbis: ValAbi[]; retAbi: "f64" | "bool" | "val"; view: ViewDecl }>();
  for (const vw of checked.program.views ?? []) {
    const paramAbis = vw.params.map(paramAbiOf);
    const retAbi = retAbiOf(vw.typeName, vw.body);
    viewDefIdxs.set(vw.name, { defIdx: nextDef++, paramAbis, retAbi, view: vw });
  }

  const cryptoSimd = scanCryptoSimdUsage(checked.program);
  const cryptoRawBodies = new Map<number, Uint8Array>();
  if (cryptoSimd.usesAes) {
    pool.aesHelperDefIdx = nextDef++;
    cryptoRawBodies.set(pool.aesHelperDefIdx, buildWasmAesRoundHelperBody());
  }
  if (cryptoSimd.usesClmul) {
    pool.clmulHelperDefIdx = nextDef++;
    cryptoRawBodies.set(pool.clmulHelperDefIdx, buildWasmClmul64HelperBody());
  }

  const defTypeIds: number[] = new Array(nextDef);
  const defEmitters: WasmFnEmitter[] = new Array(nextDef);
  if (pool.aesHelperDefIdx >= 0) {
    defTypeIds[pool.aesHelperDefIdx] = tbl.getType([V128, V128, I32], [V128]);
  }
  if (pool.clmulHelperDefIdx >= 0) {
    defTypeIds[pool.clmulHelperDefIdx] = tbl.getType([I64, I64], [V128]);
  }

  const makeEmitter = (paramCount: number, inUserFn: boolean, retAbi: RetAbi | "void", inStdFn = false) =>
    new WasmFnEmitter({
      paramCount,
      ir,
      pool,
      tbl,
      userFns,
      structs,
      enumValues,
      viewDefIdxs,
      inUserFn,
      inStdFn,
      retAbi,
      machineBytes,
      spGlobalIdx,
      fnRetSimd,
    });

  // 0. verin_machine_init(m: i32)
  {
    defTypeIds[DEF_INIT] = tbl.getType([I32], []);
    const b = makeEmitter(1, false, "void");
    for (const inp of checked.program.inputs) {
      if (!inp.defaultExpr) continue;
      const f = ir.inputFieldByName.get(inp.name)!;
      const off = b.fieldOff(f);
      if (f.irType === "f64") {
        // Check if unset (NaN: val != val)
        const v = b.allocLocal(F64);
        b.pushM(); b.f64Load(off); b.ltee(v); b.lget(v); b.op(OP_F64_NE);
        b.enterIf(VOID);
        b.pushM(); b.emitF64Expr(inp.defaultExpr); b.f64Store(off);
        b.endBlock();
      } else {
        b.pushM(); b.i64Load(off); b.i64(VERIN_NULL); b.op(OP_I64_EQ);
        b.enterIf(VOID);
        b.pushM(); b.pushM(); b.i32(off); b.op(OP_I32_ADD); b.emitValExpr(inp.defaultExpr);
        b.callImp("verin_store_durable", [I32, I32, I64], []);
        b.endBlock();
      }
    }
    for (const v of checked.program.vars) {
      const f = ir.rootFieldByName.get(v.name)!;
      const off = b.fieldOff(f);
      if (f.irType === "f64") {
        b.pushM(); b.emitF64Expr(v.init); b.f64Store(off);
      } else {
        b.pushM(); b.pushM(); b.i32(off); b.op(OP_I32_ADD); b.emitValExpr(v.init);
        b.callImp("verin_store_durable", [I32, I32, I64], []);
      }
    }
    defEmitters[DEF_INIT] = b;
  }

  // 1. verin_machine_enter_state(m: i32, state_id: i32)
  {
    defTypeIds[DEF_ENTER] = tbl.getType([I32, I32], []);
    const b = makeEmitter(2, false, "void");
    for (const st of checked.states) {
      const id = checked.stateIds.get(st.name)!;
      b.lget(1); b.i32(id); b.op(OP_I32_EQ);
      b.enterIf(VOID);
      // Bind state params from pending_args
      if (st.params.length > 0) {
        const pa = b.allocLocal(I64);
        b.pushM(); b.i64Load(56); b.lset(pa);
        for (let pi = 0; pi < st.params.length; pi++) {
          const p = st.params[pi];
          const sf = ir.stateArgFieldByName.get(p.name);
          if (!sf) continue;
          const off = b.fieldOff(sf);
          b.pushM(); b.pushM(); b.i32(off); b.op(OP_I32_ADD);
          b.lget(pa); b.i64(VERIN_NULL); b.op(OP_I64_NE);
          b.enterIf(I64);
          b.lget(pa); b.i32(pi); b.callImp("verin_iter_get", [I64, I32], [I64]);
          b.emitElse();
          if (p.defaultExpr) b.emitValExpr(p.defaultExpr); else b.i64(VERIN_NULL);
          b.endBlock();
          b.callImp("verin_store_durable", [I32, I32, I64], []);
        }
      }
      for (const sv of st.vars) {
        const sf = ir.stateVarFieldByName.get(sv.name);
        if (!sf) continue;
        b.pushM(); b.pushM(); b.i32(b.fieldOff(sf)); b.op(OP_I32_ADD); b.emitValExpr(sv.init);
        b.callImp("verin_store_durable", [I32, I32, I64], []);
      }
      const allStmts = [...st.entry, ...st.body];
      b.bindLocals([], allStmts);
      b.emitStmts(allStmts);
      if (st.isFinal) {
        if (st.params.length === 1) {
          const sf = ir.stateArgFieldByName.get(st.params[0].name);
          if (sf) {
            b.pushM(); b.pushM(); b.i32(HDR_OUTPUT); b.op(OP_I32_ADD);
            b.pushM(); b.i64Load(b.fieldOff(sf));
            b.callImp("verin_store_durable", [I32, I32, I64], []);
          }
        }
        b.pushM(); b.i32(1); b.u8Store(HDR_DONE);
      }
      b.op(OP_RETURN);
      b.endBlock();
    }
    defEmitters[DEF_ENTER] = b;
  }

  // 2. verin_machine_exit_state(m: i32, state_id: i32)
  {
    defTypeIds[DEF_EXIT] = tbl.getType([I32, I32], []);
    const b = makeEmitter(2, false, "void");
    for (const st of checked.states) {
      if (st.exit.length === 0) continue;
      const id = checked.stateIds.get(st.name)!;
      b.lget(1); b.i32(id); b.op(OP_I32_EQ);
      b.enterIf(VOID);
      b.bindLocals([], st.exit);
      b.emitStmts(st.exit);
      b.op(OP_RETURN);
      b.endBlock();
    }
    defEmitters[DEF_EXIT] = b;
  }

  // 3. verin_machine_handle_event(m: i32, state_id: i32, event_id: i32) -> i32
  {
    defTypeIds[DEF_HANDLE] = tbl.getType([I32, I32, I32], [I32]);
    const b = makeEmitter(3, false, "bool");
    for (const st of checked.states) {
      const id = checked.stateIds.get(st.name)!;
      const handlers = [...st.onHandlers, ...checked.program.globalOnHandlers];
      if (handlers.length === 0) continue;
      b.lget(1); b.i32(id); b.op(OP_I32_EQ);
      b.enterIf(VOID);
      for (const h of handlers) {
        const evId = checked.eventIds.get(h.event);
        if (evId === undefined) continue;
        if (h.event !== "*") {
          b.lget(2); b.i32(evId); b.op(OP_I32_EQ);
          b.enterIf(VOID);
        }
        const paramSlots: Array<{ name: string; slot: number; abi: ValAbi }> = [];
        for (let pi = 0; pi < h.params.length; pi++) {
          const pLoc = b.allocLocal(I64);
          b.pushM(); b.i32(pi); b.callImp("verin_event_arg", [I32, I32], [I64]);
          b.lset(pLoc);
          paramSlots.push({ name: h.params[pi], slot: pLoc, abi: "val" });
        }
        b.bindLocals(paramSlots, h.action);
        let hasGuard = false;
        if (h.guard) {
          hasGuard = true;
          b.emitBoolExpr(h.guard);
          b.enterIf(VOID);
        }
        b.emitStmts(h.action);
        if (h.target) {
          const tgt = ir.states.find((s) => s.name === h.target!.state);
          if (tgt) {
            b.pushM(); b.i32(tgt.id);
            if (h.target.args.length > 0) {
              const al = b.allocLocal(I64);
              b.pushM(); b.callImp("verin_list_new", [I32], [I64]); b.lset(al);
              for (const a of h.target.args) {
                b.pushM(); b.lget(al); b.emitValExpr(a);
                b.callImp("verin_list_push", [I32, I64, I64], [I64]); b.op(OP_DROP);
              }
              b.lget(al);
            } else {
              b.i64(VERIN_NULL);
            }
            b.callImp("verin_transition", [I32, I32, I64], []);
          }
        }
        b.i32(1); b.op(OP_RETURN);
        if (hasGuard) b.endBlock();
        if (h.event !== "*") b.endBlock();
      }
      b.endBlock();
    }
    b.i32(0);
    defEmitters[DEF_HANDLE] = b;
  }

  // 4. verin_machine_check_invariants(m: i32) -> i32
  {
    defTypeIds[DEF_INV] = tbl.getType([I32], [I32]);
    const b = makeEmitter(1, false, "bool");
    if (mode !== "raw") {
      const allSafety = [...checked.program.invariants, ...checked.program.ensures];
      allSafety.forEach((inv, idx) => {
        b.emitBoolExpr(inv);
        b.op(OP_I32_EQZ);
        b.enterIf(VOID);
        b.i32(-(idx + 1)); b.op(OP_RETURN);
        b.endBlock();
      });
    }
    b.i32(1);
    defEmitters[DEF_INV] = b;
  }

  // 5. verin_machine_eval_view(m: i32, view_id: i32, args: i32, argc: i32) -> i64
  {
    defTypeIds[DEF_EVAL_VIEW] = tbl.getType([I32, I32, I32, I32], [I64]);
    const b = makeEmitter(4, true, "val");
    const views = checked.program.views ?? [];
    views.forEach((vw, idx) => {
      const info = viewDefIdxs.get(vw.name)!;
      b.lget(1); b.i32(idx); b.op(OP_I32_EQ);
      b.enterIf(VOID);
      b.pushM();
      for (let pi = 0; pi < vw.params.length; pi++) {
        const p = vw.params[pi];
        const abi = info.paramAbis[pi];
        b.i32(pi); b.lget(3); b.op(OP_I32_LT_S);
        b.enterIf(abiToWasm(abi));
        b.lget(2); b.i64Load(pi * 8);
        if (abi === "f64") b.unboxF64OnStack();
        else if (abi === "bool") b.callImp("verin_is_truthy", [I64], [I32]);
        b.emitElse();
        if (p.defaultExpr) {
          if (abi === "f64") b.emitF64Expr(p.defaultExpr);
          else if (abi === "bool") b.emitBoolExpr(p.defaultExpr);
          else b.emitValExpr(p.defaultExpr);
        } else {
          if (abi === "f64") b.f64(0);
          else if (abi === "bool") b.i32(0);
          else b.i64(VERIN_NULL);
        }
        b.endBlock();
      }
      b.callDef(info.defIdx);
      if (info.retAbi === "f64") b.boxF64OnStack();
      else if (info.retAbi === "bool") { const c = b.allocLocal(I32); b.lset(c); b.emitBoxBool(c); }
      b.op(OP_RETURN);
      b.endBlock();
    });
    b.i64(VERIN_NULL);
    defEmitters[DEF_EVAL_VIEW] = b;
  }

  // 6 & 7. verin_machine_step_fast & verin_machine_step_raw
  const buildStepFn = (defIdx: number, skipArena: boolean, isRaw: boolean) => {
    defTypeIds[defIdx] = tbl.getType([I32, I32, I32, I32], [I32]);
    const b = makeEmitter(4, false, "bool");
    b.pushM(); b.u8Load(HDR_DONE);
    b.enterIf(VOID); b.i32(0); b.op(OP_RETURN); b.endBlock();

    if (!skipArena) {
      b.pushM(); b.callImp("verin_rt_reset_step", [I32], []);
    }
    b.pushM(); b.lget(2); b.i32Store(HDR_EVENT_ARGS);
    b.pushM(); b.lget(3); b.i32Store(HDR_EVENT_ARGC);

    const curSt = b.allocLocal(I32);
    b.pushM(); b.i32Load(HDR_STATE_ID); b.lset(curSt);
    b.pushM(); b.lget(curSt); b.lget(1); b.callDef(DEF_HANDLE);
    b.op(OP_I32_EQZ);
    b.enterIf(VOID); b.i32(0); b.op(OP_RETURN); b.endBlock();

    const pend = b.allocLocal(I32);
    const hops = b.allocLocal(I32);
    b.i32(0); b.lset(hops);
    b.enterBlock(VOID);
    b.enterLoop(VOID);
    b.pushM(); b.i32Load(HDR_PEND_TARGET); b.ltee(pend);
    b.i32(0); b.op(OP_I32_LT_S); b.brIf(1);
    b.lget(hops); b.i32(64); b.op(OP_I32_GE_S); b.brIf(1);
    b.lget(hops); b.i32(1); b.op(OP_I32_ADD); b.lset(hops);
    b.pushM(); b.i32Load(HDR_STATE_ID); b.lset(curSt);
    b.pushM(); b.lget(curSt); b.callDef(DEF_EXIT);
    b.pushM(); b.lget(pend); b.i32Store(HDR_STATE_ID);
    b.pushM(); b.i32(-1); b.i32Store(HDR_PEND_TARGET);
    if (!isRaw) {
      const tk = pool.internRaw("transition");
      b.pushM(); b.i32(tk.ptr); b.lget(curSt); b.lget(pend); b.lget(1);
      b.callImp("verin_journal_append", [I32, I32, I32, I32, I32], []);
    }
    b.pushM(); b.lget(pend); b.callDef(DEF_ENTER);
    b.br(0);
    b.endBlock();
    b.endBlock();

    if (!isRaw) {
      b.pushM(); b.u8Load(HDR_CHECK_INV);
      b.enterIf(VOID);
      const irv = b.allocLocal(I32);
      b.pushM(); b.callDef(DEF_INV); b.ltee(irv);
      b.i32(0); b.op(OP_I32_LT_S);
      b.enterIf(VOID);
      b.pushM(); b.i32(0); b.lget(irv); b.op(OP_I32_SUB); b.i32(1); b.op(OP_I32_SUB);
      b.callImp("verin_trap_invariant", [I32, I32], []);
      b.op(OP_UNREACHABLE);
      b.endBlock();
      b.endBlock();
    }
    b.i32(1);
    defEmitters[defIdx] = b;
  };
  buildStepFn(DEF_STEP_FAST, false, mode === "raw");
  buildStepFn(DEF_STEP_RAW, true, true);

  // 8. verin_machine_new(fuel_limit: i32, fast_mode: i32) -> i32
  {
    defTypeIds[DEF_NEW] = tbl.getType([I32, I32], [I32]);
    const b = makeEmitter(2, false, "bool");
    const m = b.allocLocal(I32);
    b.i32(1); b.i32(machineBytes);
    b.callImp("calloc", [I32, I32], [I32]);
    b.ltee(m);
    b.i32(ir.initialStateId); b.lget(0); b.lget(1);
    b.callImp("verin_rt_init", [I32, I32, I32, I32], []);
    for (const f of ir.fields) {
      if (f.irType === "f64" && f.scope === "input") {
        b.lget(m); b.i64(VERIN_UNSET_F64_BITS); b.i64Store(b.fieldOff(f));
      } else if (f.irType === "val") {
        b.lget(m); b.i64(VERIN_NULL); b.i64Store(b.fieldOff(f));
      }
    }
    b.lget(m);
    defEmitters[DEF_NEW] = b;
  }

  // 9. verin_machine_start(m: i32)
  {
    defTypeIds[DEF_START] = tbl.getType([I32], []);
    const b = makeEmitter(1, false, "void");
    b.pushM(); b.callDef(DEF_INIT);
    b.pushM(); b.i32(ir.initialStateId); b.callDef(DEF_ENTER);
    const pend = b.allocLocal(I32);
    const curSt = b.allocLocal(I32);
    const hops = b.allocLocal(I32);
    b.i32(0); b.lset(hops);
    b.enterBlock(VOID);
    b.enterLoop(VOID);
    b.pushM(); b.i32Load(HDR_PEND_TARGET); b.ltee(pend);
    b.i32(0); b.op(OP_I32_LT_S); b.brIf(1);
    b.lget(hops); b.i32(64); b.op(OP_I32_GE_S); b.brIf(1);
    b.lget(hops); b.i32(1); b.op(OP_I32_ADD); b.lset(hops);
    b.pushM(); b.i32Load(HDR_STATE_ID); b.lset(curSt);
    b.pushM(); b.lget(curSt); b.callDef(DEF_EXIT);
    b.pushM(); b.lget(pend); b.i32Store(HDR_STATE_ID);
    b.pushM(); b.i32(-1); b.i32Store(HDR_PEND_TARGET);
    b.pushM(); b.lget(pend); b.callDef(DEF_ENTER);
    b.br(0);
    b.endBlock();
    b.endBlock();
    defEmitters[DEF_START] = b;
  }

  // 10. verin_machine_free(m: i32)
  {
    defTypeIds[DEF_FREE] = tbl.getType([I32], []);
    const b = makeEmitter(1, false, "void");
    b.pushM(); b.callImp("verin_rt_destroy", [I32], []);
    b.pushM(); b.callImp("free", [I32], []);
    defEmitters[DEF_FREE] = b;
  }

  // 11+. Input setters
  for (const iset of inputSetterDefs) {
    defTypeIds[iset.defIdx] = tbl.getType([I32, I64], []);
    const b = makeEmitter(2, false, "void");
    const off = b.fieldOff(iset.field);
    if (iset.field.irType === "f64") {
      b.pushM(); b.lget(1); b.unboxF64OnStack(); b.f64Store(off);
    } else {
      b.pushM(); b.pushM(); b.i32(off); b.op(OP_I32_ADD); b.lget(1);
      b.callImp("verin_store_durable", [I32, I32, I64], []);
    }
    defEmitters[iset.defIdx] = b;
  }

  // User fns
  for (const fn of checked.program.fns) {
    const info = userFns.get(fn.name)!;
    const pTypes: number[] = [I32];
    const boundParams: Array<{ name: string; slot: number; slots?: number[]; abi: ValAbi; typeName?: string }> = [];
    for (let idx = 0; idx < fn.params.length; idx++) {
      const p = fn.params[idx]!;
      const abi = info.paramAbis[idx]!;
      const startSlot = pTypes.length;
      const wVals = abiToWasmVals(abi);
      for (const wv of wVals) pTypes.push(wv);
      boundParams.push({
        name: p.name,
        slot: startSlot,
        slots: wVals.length > 1 ? Array.from({ length: wVals.length }, (_, k) => startSlot + k) : undefined,
        abi,
        typeName: p.typeName,
      });
    }
    const rTypes = abiToWasmVals(info.retAbi);
    defTypeIds[info.defIdx] = tbl.getType(pTypes, rTypes);
    const rootUnitOwner = ir.checked.program.unitOwner ?? (ir.checked.program.unitName ? `unit:${ir.checked.program.unitName}` : "__root__");
    const isIsolatedFn = fn.name.startsWith("__std_") || (Boolean(fn.unitOwner) && fn.unitOwner !== rootUnitOwner);
    const b = makeEmitter(pTypes.length, true, info.retAbi, isIsolatedFn);
    b.currentFnName = fn.name;
    b.bindLocals(boundParams, fn.body);
    if (info.retAbi.startsWith("simd:")) {
      const st = info.retAbi.slice(5);
      const k = getSimdChunkCount(st);
      const retSlots: number[] = [];
      for (let c = 0; c < k; c++) {
        const s = b.allocLocal(V128);
        b.v128Zero();
        b.lset(s);
        retSlots.push(s);
      }
      for (let i = 0; i < fn.body.length; i++) {
        const stNode = fn.body[i]!;
        if (i === fn.body.length - 1 && stNode.kind === "expr") {
          const res = (b as unknown as { simdEmitter: WasmSimdEmitter }).simdEmitter.emitSimdToLocals(stNode.expr, st);
          for (let c = 0; c < k; c++) { b.lget(res[c]!); b.lset(retSlots[c]!); }
        } else {
          b.emitStmt(stNode);
        }
      }
      for (let c = 0; c < k; c++) b.lget(retSlots[c]!);
      defEmitters[info.defIdx] = b;
      continue;
    }
    const rType = rTypes[0]!;
    const retSlot = b.allocLocal(rType);
    if (info.retAbi === "f64") { b.f64(0); b.lset(retSlot); }
    else if (info.retAbi === "i64") { b.i64(0n); b.lset(retSlot); }
    else if (info.retAbi === "bool") { b.i32(0); b.lset(retSlot); }
    else { b.i64(VERIN_NULL); b.lset(retSlot); }

    for (let i = 0; i < fn.body.length; i++) {
      const st = fn.body[i];
      if (i === fn.body.length - 1 && st.kind === "expr") {
        if (info.retAbi === "f64") b.emitF64Expr(st.expr);
        else if (info.retAbi === "i64") b.emitI64Expr(st.expr);
        else if (info.retAbi === "bool") b.emitBoolExpr(st.expr);
        else b.emitReturnValExpr(st.expr);
        b.lset(retSlot);
      } else {
        b.emitStmt(st);
      }
    }
    b.lget(retSlot);
    defEmitters[info.defIdx] = b;
  }

  // Direct typed views (`verin_view_<name>`)
  for (const vw of checked.program.views ?? []) {
    const info = viewDefIdxs.get(vw.name)!;
    const pTypes = [I32, ...info.paramAbis.map(abiToWasm)];
    const rType = abiToWasm(info.retAbi);
    defTypeIds[info.defIdx] = tbl.getType(pTypes, [rType]);
    const b = makeEmitter(pTypes.length, true, info.retAbi);
    b.bindLocals(
      vw.params.map((p, idx) => ({ name: p.name, slot: idx + 1, abi: info.paramAbis[idx], typeName: p.typeName })),
      vw.body,
    );
    const retSlot = b.allocLocal(rType);
    if (info.retAbi === "f64") { b.f64(0); b.lset(retSlot); }
    else if (info.retAbi === "bool") { b.i32(0); b.lset(retSlot); }
    else { b.i64(VERIN_NULL); b.lset(retSlot); }

    for (let i = 0; i < vw.body.length; i++) {
      const st = vw.body[i];
      if (i === vw.body.length - 1 && st.kind === "expr") {
        if (info.retAbi === "f64") b.emitF64Expr(st.expr);
        else if (info.retAbi === "bool") b.emitBoolExpr(st.expr);
        else b.emitValExpr(st.expr);
        b.lset(retSlot);
      } else {
        b.emitStmt(st);
      }
    }
    b.lget(retSlot);
    defEmitters[info.defIdx] = b;
  }

  // Direct exported functions (`export fn` & stateless `unit` `interface` `fn`, #46)
  const exportedFnDefs: Array<{
    name: string;
    exportName: string;
    defIdx: number;
    paramKinds: Array<"f64" | "bool" | "val">;
    minArity: number;
    retKind: "f64" | "bool" | "val";
  }> = [];
  for (const fn of checked.program.fns) {
    if (!fn.isExported || fn.typeParams?.length || fn.methodOf) continue;
    const uInfo = userFns.get(fn.name);
    if (!uInfo) continue;
    const pKinds = uInfo.paramAbis.map((a) => (a === "f64" || a === "i64" ? "f64" : a === "bool" ? "bool" : "val")) as Array<"f64" | "bool" | "val">;
    const rKind: "f64" | "bool" | "val" = uInfo.retAbi === "f64" || uInfo.retAbi === "i64" ? "f64" : uInfo.retAbi === "bool" ? "bool" : "val";
    const defIdx = defEmitters.length;
    const pTypes = [I32, ...pKinds.map(abiToWasm)];
    const rType = abiToWasm(rKind);
    defTypeIds[defIdx] = tbl.getType(pTypes, [rType]);
    const b = makeEmitter(pTypes.length, true, rKind);
    b.bindLocals(
      fn.params.map((p, idx) => ({ name: p.name, slot: idx + 1, abi: pKinds[idx], typeName: p.typeName })),
      fn.body,
    );
    const retSlot = b.allocLocal(rType);
    if (rKind === "f64") { b.f64(0); b.lset(retSlot); }
    else if (rKind === "bool") { b.i32(0); b.lset(retSlot); }
    else { b.i64(VERIN_NULL); b.lset(retSlot); }
    for (let i = 0; i < fn.body.length; i++) {
      const st = fn.body[i];
      if (i === fn.body.length - 1 && st.kind === "expr") {
        if (rKind === "f64") b.emitF64Expr(st.expr);
        else if (rKind === "bool") b.emitBoolExpr(st.expr);
        else b.emitValExpr(st.expr);
        b.lset(retSlot);
      } else {
        b.emitStmt(st);
      }
    }
    b.lget(retSlot);
    defEmitters[defIdx] = b;
    exportedFnDefs.push({
      name: fn.name,
      exportName: `verin_export_${sanitizeSym(fn.name)}`,
      defIdx,
      paramKinds: pKinds,
      minArity: fn.params.filter((p) => p.defaultExpr === undefined).length,
      retKind: rKind,
    });
  }

  // Zero-copy buffer pointer & length accessors for module-level typed arrays & `soa Struct[]` (#44)
  const exposedBuffers = collectExposedBuffers(checked);
  const bufferExports: Array<{ name: string; defIdx: number }> = [];
  const rootFieldByName = new Map(ir.fields.filter((f) => f.scope === "root").map((f) => [f.name, f]));
  for (const bm of exposedBuffers) {
    const rf = rootFieldByName.get(bm.name);
    if (!rf) continue;
    const fieldOff = HDR_SIZE + (rf.structFieldIdx - 1) * 8;
    if (bm.kind === "typed_array" && bm.ptrExport) {
      // ptr(mPtr) -> i32: tb = i32.wrap_i64(load64(mPtr + fieldOff)); return load32(tb + 20)
      const ptrDef = defEmitters.length;
      defTypeIds[ptrDef] = tbl.getType([I32], [I32]);
      const pb = makeEmitter(1, true, "val");
      pb.lget(0); pb.i64Load(fieldOff); pb.op(OP_I32_WRAP_I64); pb.i32Load(20);
      defEmitters[ptrDef] = pb;
      bufferExports.push({ name: bm.ptrExport, defIdx: ptrDef });
      // len(mPtr) -> i32: return load32(tb + 4)
      const lenDef = defEmitters.length;
      defTypeIds[lenDef] = tbl.getType([I32], [I32]);
      const lb = makeEmitter(1, true, "val");
      lb.lget(0); lb.i64Load(fieldOff); lb.op(OP_I32_WRAP_I64); lb.i32Load(4);
      defEmitters[lenDef] = lb;
      bufferExports.push({ name: bm.lenExport, defIdx: lenDef });
    } else if (bm.kind === "soa" && bm.fields && bm.structName) {
      const stInfo = structs.get(bm.structName);
      if (!stInfo) continue;
      // len(mPtr) -> i32: col0 = load64(soaPtr + 16); return load32(i32.wrap(col0) + 4)
      const lenDef = defEmitters.length;
      defTypeIds[lenDef] = tbl.getType([I32], [I32]);
      const lb = makeEmitter(1, true, "val");
      lb.lget(0); lb.i64Load(fieldOff); lb.op(OP_I32_WRAP_I64); lb.i64Load(16); lb.op(OP_I32_WRAP_I64); lb.i32Load(4);
      defEmitters[lenDef] = lb;
      bufferExports.push({ name: bm.lenExport, defIdx: lenDef });
      for (const f of bm.fields) {
        const sf = stInfo.fields.find((x) => x.name === f.name);
        if (!sf) continue;
        const ptrDef = defEmitters.length;
        defTypeIds[ptrDef] = tbl.getType([I32], [I32]);
        const pb = makeEmitter(1, true, "val");
        pb.lget(0); pb.i64Load(fieldOff); pb.op(OP_I32_WRAP_I64); pb.i64Load(16 + sf.idx * 8); pb.op(OP_I32_WRAP_I64); pb.i32Load(20);
        defEmitters[ptrDef] = pb;
        bufferExports.push({ name: f.ptrExport, defIdx: ptrDef });
      }
    }
  }

  // Raw-mode direct numeric user-fn wrappers (`__fn_<p>_<r>__<name>`) matching legacy rawExports ABI
  const rawFnExports: Array<{ name: string; defIdx: number }> = [];
  if (mode === "raw") {
    for (const fn of checked.program.fns) {
      const info = userFns.get(fn.name)!;
      if (info.retAbi === "f64" && info.paramAbis.every((a) => a === "f64")) {
        const wDefIdx = defEmitters.length;
        const pTypes = info.paramAbis.map(() => F64);
        defTypeIds[wDefIdx] = tbl.getType(pTypes, [F64]);
        const wb = makeEmitter(pTypes.length, true, "f64");
        wb.i32(0); // dummy mPtr (pure numeric fn in raw mode has zero fuel & zero durable accesses)
        for (let pi = 0; pi < pTypes.length; pi++) wb.lget(pi);
        wb.callDef(info.defIdx);
        defEmitters[wDefIdx] = wb;
        const sig = `${info.paramAbis.map(() => "f").join("")}_${"f"}`;
        rawFnExports.push({ name: `__fn_${sig}__${sanitizeSym(fn.name)}`, defIdx: wDefIdx });
      }
    }
  }

  // Finalize WASM binary sections
  const importCount = tbl.imports.length;
  const dataBytes = pool.bytes();
  const scratchStackBase = (USER_DATA_BASE + dataBytes.length + 15) & ~15;
  const heapBase = (scratchStackBase + 4096 + 15) & ~15;

  const sections = new RtByteWriter(16384);
  sections.bytes([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);

  // Section 1: Types
  const typePayload = new RtByteWriter(512);
  typePayload.uleb(tbl.types.length);
  for (const t of tbl.types) {
    typePayload.u8(0x60);
    typePayload.uleb(t.params.length);
    typePayload.bytes(t.params);
    typePayload.uleb(t.results.length);
    typePayload.bytes(t.results);
  }
  sections.writeSection(1, typePayload.view());

  // Section 2: Imports (env.memory + used env.ss_* functions)
  const impPayload = new RtByteWriter(1024);
  impPayload.uleb(1 + tbl.imports.length);
  impPayload.writeName("env"); impPayload.writeName("memory"); impPayload.u8(0x02); impPayload.u8(0x00); impPayload.uleb(8);
  for (const imp of tbl.imports) {
    impPayload.writeName("env"); impPayload.writeName(imp.name); impPayload.u8(0x00); impPayload.uleb(imp.typeIdx);
  }
  sections.writeSection(2, impPayload.view());

  // Section 3: Functions
  const funcPayload = new RtByteWriter(256);
  funcPayload.uleb(defTypeIds.length);
  for (let i = 0; i < defTypeIds.length; i++) funcPayload.uleb(defTypeIds[i]!);
  sections.writeSection(3, funcPayload.view());

  // Section 6: Globals (0 = mutable scratch SP, 1 = immutable __heap_base)
  const globPayload = new RtByteWriter(32);
  globPayload.uleb(2);
  globPayload.u8(I32); globPayload.u8(0x01); globPayload.u8(OP_I32_CONST); globPayload.sleb32(scratchStackBase); globPayload.u8(OP_END);
  globPayload.u8(I32); globPayload.u8(0x00); globPayload.u8(OP_I32_CONST); globPayload.sleb32(heapBase); globPayload.u8(OP_END);
  sections.writeSection(6, globPayload.view());

  // Section 7: Exports
  const exports: Array<{ name: string; kind: number; idx: number }> = [
    { name: "__heap_base", kind: 0x03, idx: 1 },
    { name: "verin_machine_new", kind: 0x00, idx: importCount + DEF_NEW },
    { name: "verin_machine_start", kind: 0x00, idx: importCount + DEF_START },
    { name: "verin_machine_free", kind: 0x00, idx: importCount + DEF_FREE },
    { name: "verin_machine_step_fast", kind: 0x00, idx: importCount + DEF_STEP_FAST },
    { name: "verin_machine_step_raw", kind: 0x00, idx: importCount + DEF_STEP_RAW },
    { name: "verin_machine_eval_view", kind: 0x00, idx: importCount + DEF_EVAL_VIEW },
    { name: "verin_machine_check_invariants", kind: 0x00, idx: importCount + DEF_INV },
    ...inputSetterDefs.map((s) => ({ name: s.name, kind: 0x00, idx: importCount + s.defIdx })),
    ...(checked.program.views ?? []).map((vw) => ({
      name: `verin_view_${sanitizeSym(vw.name)}`,
      kind: 0x00,
      idx: importCount + viewDefIdxs.get(vw.name)!.defIdx,
    })),
    ...exportedFnDefs.map((ef) => ({
      name: ef.exportName,
      kind: 0x00,
      idx: importCount + ef.defIdx,
    })),
    ...bufferExports.map((be) => ({
      name: be.name,
      kind: 0x00,
      idx: importCount + be.defIdx,
    })),
    ...rawFnExports.map((rf) => ({
      name: rf.name,
      kind: 0x00,
      idx: importCount + rf.defIdx,
    })),
  ];
  const expPayload = new RtByteWriter(512);
  expPayload.uleb(exports.length);
  for (const e of exports) { expPayload.writeName(e.name); expPayload.u8(e.kind); expPayload.uleb(e.idx); }
  sections.writeSection(7, expPayload.view());

  // Section 10: Code
  const codePayload = new RtByteWriter(16384);
  codePayload.uleb(defEmitters.length);
  for (let i = 0; i < defEmitters.length; i++) {
    const raw = cryptoRawBodies.get(i);
    if (raw) codePayload.bytes(raw);
    else defEmitters[i]!.finishInto(codePayload, importCount);
  }
  sections.writeSection(10, codePayload.view());

  // Section 11: Active Data Segment at USER_DATA_BASE (131072)
  if (dataBytes.length > 0) {
    const dataPayload = new RtByteWriter(16 + dataBytes.length);
    dataPayload.uleb(1);
    dataPayload.u8(0x00);
    dataPayload.u8(OP_I32_CONST);
    dataPayload.sleb32(USER_DATA_BASE);
    dataPayload.u8(OP_END);
    dataPayload.uleb(dataBytes.length);
    dataPayload.bytes(dataBytes);
    sections.writeSection(11, dataPayload.view());
  }

  // Check if any `unsafe wasm { ... }` survives target lowering
  const hasUnsafeWasmExpr = (e: Expr | undefined): boolean => {
    if (!e) return false;
    if (e.kind === "inline_wasm") return Boolean(e.unsafe);
    if (e.kind === "binary") return hasUnsafeWasmExpr(e.left) || hasUnsafeWasmExpr(e.right);
    if (e.kind === "unary") return hasUnsafeWasmExpr(e.expr);
    if (e.kind === "ternary") return hasUnsafeWasmExpr(e.cond) || hasUnsafeWasmExpr(e.thenExpr) || hasUnsafeWasmExpr(e.elseExpr);
    if (e.kind === "call") return hasUnsafeWasmExpr(e.callee) || e.args.some(hasUnsafeWasmExpr);
    if (e.kind === "match") return hasUnsafeWasmExpr(e.subject) || e.arms.some((a) => a.body.some(hasUnsafeWasmStmt));
    return false;
  };
  const hasUnsafeWasmStmt = (s: Stmt): boolean => {
    if (s.kind === "expr") return hasUnsafeWasmExpr(s.expr);
    if (s.kind === "return") return s.value ? hasUnsafeWasmExpr(s.value) : false;
    if (s.kind === "assign") return hasUnsafeWasmExpr(s.value);
    if (s.kind === "if") return hasUnsafeWasmExpr(s.cond) || s.thenBranch.some(hasUnsafeWasmStmt) || s.elseBranch.some(hasUnsafeWasmStmt);
    if (s.kind === "for") return s.body.some(hasUnsafeWasmStmt);
    return false;
  };
  const usesUnsafeInTarget =
    checked.program.fns.some((f) => f.body.some(hasUnsafeWasmStmt)) ||
    (checked.program.views ?? []).some((v) => v.body.some(hasUnsafeWasmStmt)) ||
    checked.states.some(
      (st) => st.entry.some(hasUnsafeWasmStmt) || st.body.some(hasUnsafeWasmStmt) || st.onHandlers.some((h) => h.action.some(hasUnsafeWasmStmt)),
    );
  const effectiveCaps = usesUnsafeInTarget
    ? checked.manifest.capabilities
    : checked.manifest.capabilities.filter((c) => c !== "unsafe.wasm");

  const evArities = collectEventArities(checked);
  const meta: WasmRtModuleMeta = {
    states: ir.states.map((s) => ({ id: s.id, name: s.name })),
    events: ir.events.map((e) => {
      const arities = evArities.get(e.name);
      return arities ? { id: e.id, name: e.name, arities } : { id: e.id, name: e.name };
    }),
    views: (checked.program.views ?? []).map((vw, id) => {
      const info = viewDefIdxs.get(vw.name)!;
      return {
        id,
        name: vw.name,
        exportName: `verin_view_${sanitizeSym(vw.name)}`,
        paramKinds: info.paramAbis.map((a) => (a === "f64" ? "f64" : a === "bool" ? "bool" : "val")),
        minArity: vw.params.filter((p) => p.defaultExpr === undefined).length,
        retKind: info.retAbi,
      };
    }),
    ...(exportedFnDefs.length > 0
      ? {
          exportedFns: exportedFnDefs.map((ef) => ({
            name: ef.name,
            exportName: ef.exportName,
            paramKinds: ef.paramKinds,
            minArity: ef.minArity,
            retKind: ef.retKind,
          })),
        }
      : {}),
    ...(exposedBuffers.length > 0 ? { buffers: exposedBuffers } : {}),
    inputs: inputSetterDefs.map((s) => ({ name: s.field.name, setterName: s.name })),
    rootFields: ir.fields
      .filter((f) => f.scope === "root" && !f.transient)
      .map((f) => ({ name: f.name, offset: HDR_SIZE + (f.structFieldIdx - 1) * 8, irType: f.irType })),
    capabilities: effectiveCaps,
    mode,
    fuelMetering: ir.fuelMetering,
    version: checked.program.version ?? "v1",
  };

  // Section 0: Embedded `verin.manifest` + `verin.wasmrt` custom sections!
  const embeddedManifest = {
    ...checked.manifest,
    capabilities: effectiveCaps,
    eventIds: Object.fromEntries(checked.eventIds.entries()),
    machineWasms: {},
    mode,
    fuelMetering: ir.fuelMetering,
    heapBase,
  };
  const manifestBytes = encodeUtf8U8(JSON.stringify(embeddedManifest));
  const manifestPayload = new RtByteWriter(32 + manifestBytes.length);
  manifestPayload.writeName("verin.manifest");
  manifestPayload.bytes(manifestBytes);
  sections.writeSection(0, manifestPayload.view());
  const rtMetaBytes = encodeUtf8U8(JSON.stringify(meta));
  const rtMetaPayload = new RtByteWriter(32 + rtMetaBytes.length);
  rtMetaPayload.writeName("verin.wasmrt");
  rtMetaPayload.bytes(rtMetaBytes);
  sections.writeSection(0, rtMetaPayload.view());

  return { wasm: sections.slice(), meta, llBytes: 0 };
}
