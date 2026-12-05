import type { Expr, MatchArm, MatchPattern, PipeStage, Program, Stmt } from "./ast.ts";
import { check, type CheckedProgram } from "./checker.ts";
import { buildPolicyTable, type PolicyTable } from "./policy.ts";
import { defaultWasmTarget, lowerTargetMatchesInProgram, lowerTargetMatchesInStates, stmtsUseUnsafeWasm, type CompileTarget } from "./target.ts";
import { emitWatToWasm, parseAndValidateWat, type WatValType } from "./wat.ts";
import { buildLmRuntime, LM_PTR_MASK, LM_TAG, type LmFnTable } from "./wasm-lm.ts";
import {
  ALL_SIMD_TYPES,
  collectSimdFnReturnTypes,
  collectSimdLocals,
  collectUnsignedVarNames,
  getSimdTypeInfo,
  isSimdScalarResultExpr,
  isUnsignedBitwiseExpr,
} from "./simd.ts";
import { buildWasmAesRoundHelperBody, buildWasmClmul64HelperBody, scanCryptoSimdUsage, WasmSimdEmitter } from "./simd-wasm.ts";

const VAL_I32 = 0x7f;
const VAL_I64 = 0x7e;
const VAL_F64 = 0x7c;
const VAL_V128 = 0x7b;
const BLOCK_VOID = 0x40;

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
const OP_F32_LOAD = 0x2a;
const OP_F64_LOAD = 0x2b;
const OP_I32_LOAD8_U = 0x2d;
const OP_I32_LOAD16_U = 0x2f;
const OP_I32_STORE = 0x36;
const OP_F32_STORE = 0x38;
const OP_F64_STORE = 0x39;
const OP_I32_STORE8 = 0x3a;
const OP_I32_STORE16 = 0x3b;
const OP_MEMORY_SIZE = 0x3f;
const OP_MEMORY_GROW = 0x40;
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
const OP_I32_GE_S = 0x4e;
const OP_I32_GE_U = 0x4f;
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
const OP_F64_ABS = 0x99;
const OP_F64_NEG = 0x9a;
const OP_F64_CEIL = 0x9b;
const OP_F64_FLOOR = 0x9c;
const OP_F64_TRUNC = 0x9d;
const OP_F64_ADD = 0xa0;
const OP_F64_SUB = 0xa1;
const OP_F64_MUL = 0xa2;
const OP_F64_DIV = 0xa3;
const OP_F64_MIN = 0xa4;
const OP_F64_MAX = 0xa5;
const OP_I32_WRAP_I64 = 0xa7;
const OP_I32_TRUNC_F64_S = 0xaa;
const OP_I64_EXTEND_I32_U = 0xad;
const OP_I64_TRUNC_F64_S = 0xb0;
const OP_PREFIX_MISC = 0xfc;
const OP_I64_TRUNC_SAT_F64_S_SUB = 0x06;
const OP_F32_DEMOTE_F64 = 0xb6;
const OP_F64_CONVERT_I32_S = 0xb7;
const OP_F64_CONVERT_I32_U = 0xb8;
const OP_F64_CONVERT_I64_S = 0xb9;
const OP_F64_PROMOTE_F32 = 0xbb;
const OP_I64_REINTERPRET_F64 = 0xbd;
const OP_F64_REINTERPRET_I64 = 0xbf;
const OP_I64_OR = 0x84;
const OP_I64_SHL = 0x86;
const OP_I64_SHR_U = 0x88;

export const BIN_OP_CODES: Record<string, number> = {
  "+": 1, "-": 2, "*": 3, "/": 4, "%": 5,
  "==": 6, "!=": 7, "<": 8, "<=": 9, ">": 10, ">=": 11,
  "&&": 12, "||": 13, "??": 14,
};

export const UN_OP_CODES: Record<string, number> = {
  "!": 1,
  "-": 2,
};

interface ImportDef {
  name: string;
  params: number[];
  results: number[];
}

const IMPORTS: ImportDef[] = [
  /* 0  */ { name: "str_const", params: [VAL_I32, VAL_I32], results: [VAL_I32] },
  /* 1  */ { name: "int_const", params: [VAL_I64], results: [VAL_I32] },
  /* 2  */ { name: "float_const", params: [VAL_F64], results: [VAL_I32] },
  /* 3  */ { name: "bool_const", params: [VAL_I32], results: [VAL_I32] },
  /* 4  */ { name: "null_const", params: [], results: [VAL_I32] },
  /* 5  */ { name: "list_new", params: [], results: [VAL_I32] },
  /* 6  */ { name: "list_push", params: [VAL_I32, VAL_I32], results: [VAL_I32] },
  /* 7  */ { name: "rec_new", params: [], results: [VAL_I32] },
  /* 8  */ { name: "rec_set", params: [VAL_I32, VAL_I32, VAL_I32, VAL_I32], results: [VAL_I32] },
  /* 9  */ { name: "get_var", params: [VAL_I32, VAL_I32], results: [VAL_I32] },
  /* 10 */ { name: "set_var", params: [VAL_I32, VAL_I32, VAL_I32], results: [] },
  /* 11 */ { name: "set_durable", params: [VAL_I32, VAL_I32, VAL_I32, VAL_I32], results: [] },
  /* 12 */ { name: "get_prop", params: [VAL_I32, VAL_I32, VAL_I32], results: [VAL_I32] },
  /* 13 */ { name: "get_index", params: [VAL_I32, VAL_I32], results: [VAL_I32] },
  /* 14 */ { name: "bin_op", params: [VAL_I32, VAL_I32, VAL_I32], results: [VAL_I32] },
  /* 15 */ { name: "un_op", params: [VAL_I32, VAL_I32], results: [VAL_I32] },
  /* 16 */ { name: "is_truthy", params: [VAL_I32], results: [VAL_I32] },
  /* 17 */ { name: "call_host", params: [VAL_I32, VAL_I32, VAL_I32, VAL_I32, VAL_I32, VAL_I32], results: [VAL_I32] },
  /* 18 */ { name: "call_shell", params: [VAL_I32, VAL_I32, VAL_I32], results: [VAL_I32] },
  /* 19 */ { name: "set_subject", params: [VAL_I32], results: [] },
  /* 20 */ { name: "get_subject", params: [], results: [VAL_I32] },
  /* 21 */ { name: "iter_len", params: [VAL_I32], results: [VAL_I32] },
  /* 22 */ { name: "iter_get", params: [VAL_I32, VAL_I32], results: [VAL_I32] },
  /* 23 */ { name: "transition", params: [VAL_I32, VAL_I32], results: [] },
  /* 24 */ { name: "finish", params: [VAL_I32, VAL_I32], results: [] },
  /* 25 */ { name: "event_arg", params: [VAL_I32], results: [VAL_I32] },
  /* 26 */ { name: "push_cwd", params: [VAL_I32], results: [] },
  /* 27 */ { name: "pop_cwd", params: [], results: [] },
  /* 28 */ { name: "str_concat", params: [VAL_I32, VAL_I32], results: [VAL_I32] },
  /* 29 */ { name: "sort_by_keys", params: [VAL_I32, VAL_I32, VAL_I32], results: [VAL_I32] },
  /* 30 */ { name: "fuel_tick", params: [VAL_I32], results: [] },
  /* 31 */ { name: "input_present", params: [VAL_I32, VAL_I32], results: [VAL_I32] },
  /* 32 */ { name: "set_input_default", params: [VAL_I32, VAL_I32, VAL_I32], results: [] },
  /* 33 */ { name: "set_local", params: [VAL_I32, VAL_I32, VAL_I32], results: [] },
  /* 34 */ { name: "has_transitioned", params: [], results: [VAL_I32] },
  /* 35 */ { name: "emit_event", params: [VAL_I32, VAL_I32, VAL_I32], results: [] },
  /* 36 */ { name: "postpone_event", params: [], results: [] },
  /* 37 */ { name: "in_state", params: [VAL_I32, VAL_I32], results: [VAL_I32] },
  /* 38 */ { name: "set_secret", params: [VAL_I32, VAL_I32, VAL_I32], results: [] },
  /* 39 */ { name: "range_new", params: [VAL_I32, VAL_I32, VAL_I32], results: [VAL_I32] },
  /* 40 */ { name: "is_record", params: [VAL_I32], results: [VAL_I32] },
  /* 41 */ { name: "has_prop", params: [VAL_I32, VAL_I32, VAL_I32], results: [VAL_I32] },
  /* 42 */ { name: "in_range", params: [VAL_I32, VAL_F64, VAL_F64, VAL_I32], results: [VAL_I32] },
  /* 43 */ { name: "iter_open", params: [VAL_I32], results: [VAL_I32] },
  /* 44 */ { name: "iter_next", params: [VAL_I32], results: [VAL_I32] },
  /* 45 */ { name: "iter_value", params: [VAL_I32], results: [VAL_I32] },
  /* 46 */ { name: "iter_close", params: [VAL_I32], results: [] },
  /* 47 */ { name: "state_arg_present", params: [VAL_I32, VAL_I32], results: [VAL_I32] },
  /* 48 */ { name: "set_state_arg_default", params: [VAL_I32, VAL_I32, VAL_I32], results: [] },
  /* 49 */ { name: "push_frame", params: [], results: [] },
  /* 50 */ { name: "pop_frame", params: [], results: [] },
  /* 51 */ { name: "tx_begin", params: [VAL_I32], results: [] },
  /* 52 */ { name: "tx_commit", params: [], results: [] },
  /* 53 */ { name: "tx_rollback", params: [VAL_I32], results: [] },
  /* 54 */ { name: "tx_end", params: [VAL_I32], results: [VAL_I32] },
  /* 55 */ { name: "check_propagate", params: [VAL_I32, VAL_I32], results: [VAL_I32] },
  /* 56 */ { name: "within_push", params: [VAL_I32], results: [] },
  /* 57 */ { name: "within_pop", params: [], results: [] },
  /* 58 */ { name: "list_extend", params: [VAL_I32, VAL_I32], results: [VAL_I32] },
  /* 59 */ { name: "rec_merge", params: [VAL_I32, VAL_I32], results: [VAL_I32] },
  /* 60 */ { name: "is_list", params: [VAL_I32], results: [VAL_I32] },
  /* 61 */ { name: "list_slice", params: [VAL_I32, VAL_I32], results: [VAL_I32] },
  /* 62 */ { name: "unbox_i32", params: [VAL_I32], results: [VAL_I32] },
  /* 63 */ { name: "unbox_f64", params: [VAL_I32], results: [VAL_F64] },
  /* 64 */ { name: "box_i32", params: [VAL_I32], results: [VAL_I32] },
  /* 65 */ { name: "box_f64", params: [VAL_F64], results: [VAL_I32] },
  /* 66 */ { name: "str_index_of", params: [VAL_I32, VAL_I32, VAL_I32], results: [VAL_I32] },
  /* 67 */ { name: "str_slice2", params: [VAL_I32, VAL_I32], results: [VAL_I32] },
  /* 68 */ { name: "str_slice3", params: [VAL_I32, VAL_I32, VAL_I32], results: [VAL_I32] },
  /* 69 */ { name: "str_starts", params: [VAL_I32, VAL_I32], results: [VAL_I32] },
  /* 70 */ { name: "str_ends", params: [VAL_I32, VAL_I32], results: [VAL_I32] },
  /* 71 */ { name: "str_char_code", params: [VAL_I32, VAL_I32], results: [VAL_I32] },
  /* 72 */ { name: "str_trim", params: [VAL_I32], results: [VAL_I32] },
  /* 73 */ { name: "str_split", params: [VAL_I32, VAL_I32], results: [VAL_I32] },
  /* 74 */ { name: "val_len", params: [VAL_I32], results: [VAL_I32] },
  /* 75 */ { name: "val_has", params: [VAL_I32, VAL_I32], results: [VAL_I32] },
  /* 76 */ { name: "rec_set_dyn", params: [VAL_I32, VAL_I32, VAL_I32], results: [VAL_I32] },
  /* 77 */ { name: "rec_del_dyn", params: [VAL_I32, VAL_I32], results: [VAL_I32] },
  /* 78 */ { name: "lm_copy_bytes", params: [VAL_I32, VAL_I32, VAL_I32], results: [VAL_I32] },
  /* 79 */ { name: "lm_str_from_mem", params: [VAL_I32, VAL_I32], results: [VAL_I32] },
  /* 80 */ { name: "lm_host_index_set", params: [VAL_I32, VAL_I32, VAL_I32], results: [] },
  /* 81 */ { name: "lm_read_endian", params: [VAL_I32, VAL_I32, VAL_I32], results: [VAL_F64] },
  /* 82 */ { name: "lm_host_tbuf_op", params: [VAL_I32, VAL_I32, VAL_I32, VAL_I32, VAL_F64], results: [VAL_I32] },
];

export type ExecutionMode = "safe" | "fast" | "raw";
export type FuelMeteringMode = "full" | "loops" | "off";

export interface EmitWasmOptions {
  /** Preset: `"safe"` (default), `"fast"` (loop fuel + lazy snapshots), or `"raw"` (zero fuel/invariants/journal + direct raw exports). */
  mode?: ExecutionMode;
  /** Compile-time fuel metering: `"full"` (every stmt & loop), `"loops"` (loops only), or `"off"`. */
  fuelMetering?: FuelMeteringMode;
  /** Compile-time target profile for `match target` resolution. */
  target?: CompileTarget;
}

const CAP_NAMESPACES = new Set([
  "pty", "fs", "os", "git", "web", "sh", "proc", "data", "json", "math", "crypto", "host",
  "frame", "grammar", "flags", "telemetry", "stream", "kv", "sql", "clock", "rand", "bytes",
  "map", "glob", "path", "ip",
]);

const FN: Record<string, number> = Object.fromEntries(IMPORTS.map((imp, idx) => [imp.name, idx]));

function uleb(value: number): number[] {
  const out: number[] = [];
  let v = value >>> 0;
  do {
    let b = v & 0x7f;
    v >>>= 7;
    if (v !== 0) b |= 0x80;
    out.push(b);
  } while (v !== 0);
  return out;
}

function sleb32(value: number): number[] {
  const out: number[] = [];
  let v = value | 0;
  while (true) {
    const b = v & 0x7f;
    v >>= 7;
    if ((v === 0 && (b & 0x40) === 0) || (v === -1 && (b & 0x40) !== 0)) {
      out.push(b);
      break;
    }
    out.push(b | 0x80);
  }
  return out;
}

function sleb64(value: bigint): number[] {
  const out: number[] = [];
  let v = value;
  while (true) {
    const b = Number(v & 0x7fn);
    v >>= 7n;
    if ((v === 0n && (b & 0x40) === 0) || (v === -1n && (b & 0x40) !== 0)) {
      out.push(b);
      break;
    }
    out.push(b | 0x80);
  }
  return out;
}

const _wasmF64Buf = new ArrayBuffer(8);
const _wasmF64View = new DataView(_wasmF64Buf);
const _wasmF64U8 = new Uint8Array(_wasmF64Buf);
const _wasmTextEnc = new TextEncoder();
const _wasmScratchHdr = new Uint8Array(256);

class ByteWriter {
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

  sleb64(value: bigint): void {
    this.ensure(10);
    let v = BigInt.asIntN(64, value);
    let p = this.len;
    const buf = this.buf;
    while (true) {
      const b = Number(v & 0x7fn);
      v >>= 7n;
      if ((v === 0n && (b & 0x40) === 0) || (v === -1n && (b & 0x40) !== 0)) {
        buf[p++] = b;
        this.len = p;
        return;
      }
      buf[p++] = b | 0x80;
    }
  }

  f64(value: number): void {
    this.ensure(8);
    _wasmF64View.setFloat64(0, value, true);
    this.buf.set(_wasmF64U8, this.len);
    this.len += 8;
  }

  bytes(src: Uint8Array | number[]): void {
    const n = src.length;
    if (n === 0) return;
    this.ensure(n);
    this.buf.set(src, this.len);
    this.len += n;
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

function f64Bytes(value: number): number[] {
  _wasmF64View.setFloat64(0, value, true);
  return [_wasmF64U8[0]!, _wasmF64U8[1]!, _wasmF64U8[2]!, _wasmF64U8[3]!, _wasmF64U8[4]!, _wasmF64U8[5]!, _wasmF64U8[6]!, _wasmF64U8[7]!];
}

function encodeUtf8U8(str: string): Uint8Array {
  const n = str.length;
  let ascii = true;
  for (let i = 0; i < n; i++) {
    if (str.charCodeAt(i) >= 0x80) { ascii = false; break; }
  }
  if (ascii) {
    const out = new Uint8Array(n);
    for (let i = 0; i < n; i++) out[i] = str.charCodeAt(i);
    return out;
  }
  return _wasmTextEnc.encode(str);
}

function encodeUtf8(str: string): number[] {
  const u8 = encodeUtf8U8(str);
  const out = new Array<number>(u8.length);
  for (let i = 0; i < u8.length; i++) out[i] = u8[i]!;
  return out;
}

function encodeName(str: string): number[] {
  const bytes = encodeUtf8U8(str);
  const out = uleb(bytes.length);
  for (let i = 0; i < bytes.length; i++) out.push(bytes[i]!);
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

interface SharedFnMeta {
  policyTable: PolicyTable;
  enumValues: Map<string, Map<string, number>>;
  structDecls: Map<
    string,
    {
      id: number;
      name: string;
      byteSize: number;
      hasSubtypes?: boolean;
      fields: Array<{ name: string; typeName: string; defaultExpr?: Expr; kind: "f" | "b" | "h"; offset: number }>;
    }
  >;
  fnReturnStruct: Map<string, string>;
  durableNames: Set<string>;
  numericFnNames: Set<string>;
}

class StringPool {
  private offsets = new Map<string, { ptr: number; len: number }>();
  private lmStrHandles = new Map<string, number>();
  private lmBytesHandles = new Map<string, number>();
  private crcS4Tables = new Map<number, number>();
  private chunks = new ByteWriter(512);
  sharedMeta?: SharedFnMeta;
  execMode?: ExecutionMode;
  parThunks: Array<{ name: string; body: Uint8Array }> = [];
  aesHelperFuncIdx = -1;
  clmulHelperFuncIdx = -1;
  readonly calledFns = new Set<number>();

  /** Lazily intern a 4KB slicing-by-4 CRC32 table in WASM .rodata (only emitted if crc32/crc32c is used). */
  internCrc32S4Table(poly: number): number {
    const existing = this.crcS4Tables.get(poly);
    if (existing !== undefined) return existing;
    while ((this.chunks.len & 3) !== 0) this.chunks.u8(0);
    const ptr = this.chunks.len;
    const t0 = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? ((poly ^ (c >>> 1)) >>> 0) : (c >>> 1);
      t0[i] = c >>> 0;
    }
    const tables = [t0, new Uint32Array(256), new Uint32Array(256), new Uint32Array(256)];
    for (let k = 1; k < 4; k++) {
      const prev = tables[k - 1]!;
      const cur = tables[k]!;
      for (let i = 0; i < 256; i++) cur[i] = ((prev[i]! >>> 8) ^ t0[prev[i]! & 0xff]!) >>> 0;
    }
    this.chunks.ensure(4096);
    let p = this.chunks.len;
    const buf = this.chunks.buf;
    for (let k = 0; k < 4; k++) {
      const tk = tables[k]!;
      for (let i = 0; i < 256; i++) {
        const v = tk[i]!;
        buf[p++] = v & 0xff;
        buf[p++] = (v >>> 8) & 0xff;
        buf[p++] = (v >>> 16) & 0xff;
        buf[p++] = (v >>> 24) & 0xff;
      }
    }
    this.chunks.len = p;
    this.crcS4Tables.set(poly, ptr);
    return ptr;
  }

  intern(str: string): { ptr: number; len: number } {
    const existing = this.offsets.get(str);
    if (existing) return existing;
    const bytes = encodeUtf8U8(str);
    const ptr = this.chunks.len;
    this.chunks.bytes(bytes);
    const entry = { ptr, len: bytes.length };
    this.offsets.set(str, entry);
    return entry;
  }

  /** Rank 9: Static 16-byte LmStr (kind=5) header in WASM data section -> ZERO runtime str_const calls! */
  internLmStr(str: string): number {
    const existing = this.lmStrHandles.get(str);
    if (existing !== undefined) return existing;
    const { ptr, len } = this.intern(str);
    while ((this.chunks.len & 3) !== 0) this.chunks.u8(0);
    const hdr = this.chunks.len;
    const pushI32 = (v: number) => {
      this.chunks.ensure(4);
      const p = this.chunks.len;
      this.chunks.buf[p] = v & 0xff;
      this.chunks.buf[p + 1] = (v >>> 8) & 0xff;
      this.chunks.buf[p + 2] = (v >>> 16) & 0xff;
      this.chunks.buf[p + 3] = (v >>> 24) & 0xff;
      this.chunks.len = p + 4;
    };
    pushI32(5);   // kind = 5 (LmStr)
    pushI32(len); // byteLen
    pushI32(ptr); // dataPtr
    pushI32(len === str.length ? 3 : 1); // bit 0 = static, bit 1 = known ASCII
    const h = (hdr | LM_TAG) | 0;
    this.lmStrHandles.set(str, h);
    return h;
  }

  /** Static 20-byte LM_TBUF (kind=1, u8[]) header in WASM .rodata -> ZERO runtime allocation/hex-decode! */
  internLmBytes(hex: string): number {
    const existing = this.lmBytesHandles.get(hex);
    if (existing !== undefined) return existing;
    const rawLen = hex.length >>> 1;
    const dataPtr = this.chunks.len;
    this.chunks.ensure(rawLen + 24);
    for (let i = 0; i < hex.length; i += 2) {
      this.chunks.u8(parseInt(hex.slice(i, i + 2), 16) & 0xff);
    }
    while ((this.chunks.len & 3) !== 0) this.chunks.u8(0);
    const hdr = this.chunks.len;
    const pushI32 = (v: number) => {
      this.chunks.ensure(4);
      const p = this.chunks.len;
      this.chunks.buf[p] = v & 0xff;
      this.chunks.buf[p + 1] = (v >>> 8) & 0xff;
      this.chunks.buf[p + 2] = (v >>> 16) & 0xff;
      this.chunks.buf[p + 3] = (v >>> 24) & 0xff;
      this.chunks.len = p + 4;
    };
    pushI32(1);       // kind = 1 (TypedBuf)
    pushI32(rawLen);  // len
    pushI32(rawLen);  // cap
    pushI32(0);       // elemKind = 0 (u8)
    pushI32(dataPtr); // dataPtr
    const h = (hdr | LM_TAG) | 0;
    this.lmBytesHandles.set(hex, h);
    return h;
  }

  bytes(): Uint8Array {
    return this.chunks.view();
  }
}

type ValueAbi = "val" | "num" | "bool" | `simd:${string}`;

const DOT_METHOD_NS = new Set([
  "uri", "parse", "is", "eq", "trim", "strip", "find", "push",
  "hex", "base64", "utf8", "heap", "first", "take", "skip", "read",
  "has", "starts", "ends",
]);

const EMIT_CAP_NAMESPACES = new Set([
  "pty", "fs", "os", "git", "web", "sh", "proc", "data", "json", "math", "crypto", "host",
  "frame", "grammar", "flags", "telemetry", "stream", "kv", "sql", "clock", "rand", "bytes", "str",
  "map", "glob", "path", "ip",
]);

const WASM_SCALAR_NUM_TYPES = new Set([
  "int", "float", "i8", "u8", "i16", "u16", "i32", "u32", "i64", "u64", "f32", "f64",
]);

function isNumericArrayType(typeName?: string): boolean {
  if (!typeName) return false;
  const t = typeName.trim();
  if (t === "bytes") return true;
  if (t.endsWith("[]") && !t.startsWith("soa ")) {
    const elem = t.slice(0, -2).trim();
    return WASM_SCALAR_NUM_TYPES.has(elem);
  }
  return false;
}

function exprHasTryPropagateOrNullReturn(stmts: Stmt[]): boolean {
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

interface UserFnInfo {
  funcIdx: number;
  params: Array<{ name: string; defaultExpr?: Expr; mutable?: boolean; typeName?: string }>;
  paramAbis: ValueAbi[];
  retAbi: ValueAbi;
}

class FnBuilder {
  private code = new ByteWriter(256);
  private paramCount: number;
  private returnsI32: boolean;
  private inUserFn: boolean;
  private currentFnRetAbi: ValueAbi = "val";
  private pushedHostFrame = false;
  private fuelMetering: FuelMeteringMode;
  private numericRootGlobals: Map<string, number>;
  private durableTbufGlobals: Map<string, number>;
  private varSpGlobalIdx: number;
  private lm: LmFnTable | null;
  private extraLocalTypes: number[] = [];
  private wasmLocals = new Map<string, number>();
  private varParamSlots = new Map<string, number>();
  private f64Locals = new Map<string, number>();
  private boolLocals = new Map<string, number>();
  private localNumArrays = new Set<string>();
  private localNumArrayElem = new Map<string, string>();
  private hoistedLoopTbufs = new Map<string, { dpLocal: number; elemType: string; iterVar: string; stride: number; minOff: number; maxOff: number }>();
  private hoistedLoopIterI32 = new Map<string, number>();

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

  private resolveSoaCol(expr: Expr): { key: string; soaVar: string; elemType: string } | undefined {
    if (expr.kind !== "prop") return undefined;
    const sName = this.resolveSoaExprType(expr.object);
    if (!sName) return undefined;
    const decl = this.structDecls.get(sName);
    if (!decl) return undefined;
    const fld = decl.fields.find((f) => f.name === expr.prop);
    if (!fld) return undefined;
    const base = fld.typeName.replace(/\?$/, "").trim();
    if (!["u8", "i8", "u16", "i16", "u32", "i32", "u64", "i64", "f32", "f64"].includes(base)) return undefined;
    const soaVar = expr.object.kind === "ident" ? expr.object.name : "";
    const key = soaVar ? `${soaVar}.${expr.prop}` : "";
    return { key, soaVar, elemType: base };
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
  private enumValues = new Map<string, Map<string, number>>();
  private structDecls = new Map<string, {
    id: number;
    name: string;
    byteSize: number;
    hasSubtypes?: boolean;
    fields: Array<{ name: string; typeName: string; defaultExpr?: Expr; kind: "f" | "b" | "h"; offset: number }>;
  }>();
  private localStructType = new Map<string, string>();
  private localSoaType = new Map<string, string>();
  private fnReturnStruct = new Map<string, string>();
  private durableNames: Set<string>;
  private numericFnNames: Set<string>;
  private pool: StringPool;
  private checked: CheckedProgram;
  private policyTable: PolicyTable;
  private defaultDoneId: number;
  private userFns: Map<string, UserFnInfo>;
  private activeTxErrLocal: number | null = null;
  private activeTryErrLocal: number | null = null;
  private activeTryErrValLocal: number | null = null;
  private activeDeferList: Array<{ onErrorOnly: boolean; armedLocal: number; body: Stmt[] }> | null = null;
  private activeWithDepth = 0;
  private blockDepth = 0;
  private loopBreakDepths: number[] = [];
  private loopContinueDepths: number[] = [];
  private evalViewFuncIdx: number;

  constructor(
    paramCount: number,
    pool: StringPool,
    checked: CheckedProgram,
    returnsI32 = false,
    userFns: Map<string, UserFnInfo> = new Map(),
    inUserFn = false,
    fuelMetering: FuelMeteringMode = "full",
    numericRootGlobals: Map<string, number> = new Map(),
    varSpGlobalIdx = 1,
    lm: LmFnTable | null = null,
    currentFnRetAbi: ValueAbi = "val",
    durableTbufGlobals: Map<string, number> = new Map(),
    ignoreDurable = false,
  ) {
    this.paramCount = paramCount;
    this.returnsI32 = returnsI32;
    this.inUserFn = inUserFn;
    this.currentFnRetAbi = currentFnRetAbi;
    this.fuelMetering = fuelMetering;
    this.numericRootGlobals = numericRootGlobals;
    this.durableTbufGlobals = durableTbufGlobals;
    this.varSpGlobalIdx = varSpGlobalIdx;
    this.lm = lm;
    this.pool = pool;
    this.checked = checked;
    this.unsignedVars = collectUnsignedVarNames(checked);
    this.fnRetSimd = collectSimdFnReturnTypes(checked.program);
    const self = this;
    this.simdEmitter = new WasmSimdEmitter({
      emit: (...b) => self.emit(...b),
      allocI32: () => self.allocI32(),
      allocI64: () => self.allocLocalOfType(VAL_I64),
      allocF32: () => self.allocLocalOfType(0x7d),
      allocF64: () => self.allocF64(),
      allocV128: () => self.allocV128(),
      localGet: (i) => self.localGet(i),
      localSet: (i) => self.localSet(i),
      localTee: (i) => self.localTee(i),
      i32Const: (v) => self.i32Const(v),
      i64Const: (v) => self.i64Const(v),
      f64Const: (v) => self.f64Const(v),
      v128Load: (o) => self.v128Load(o),
      v128Store: (o) => self.v128Store(o),
      v128Zero: () => self.v128Zero(),
      simd: (op) => self.simd(op),
      simdLane: (op, l) => self.simdLane(op, l),
      simdShuffle: (ls) => self.simdShuffle(ls),
      emitExprAsI32: (e) => self.emitExprAsI32(e),
      emitExprAsF64: (e) => self.emitNumExpr(e),
      emitBoolExpr: (e) => self.emitBoolExpr(e),
      emitBufPtrLen: (e) => self.emitSimdBufPtrLen(e),
      emitAllocScratch: (bytes) => {
        const p = self.allocI32();
        self.i32Const(bytes);
        self.call(self.lm!.alloc);
        self.localSet(p);
        return p;
      },
      emitFuel: (c) => self.emitFuel(c),
      getSimdLocalSlots: (n) => self.simdLocals.get(n),
      emitUserFnCallSimd: (fnName, args) => self.emitUserFnCallSimd(fnName, args),
      callAesRoundHelper: () => self.call(self.pool.aesHelperFuncIdx),
      callClmul64Helper: () => self.call(self.pool.clmulHelperFuncIdx),
      get simdEnv() { return self.simdEnv; },
      get fnRetSimd() { return self.fnRetSimd; },
    });
    this.userFns = userFns;
    this.evalViewFuncIdx = IMPORTS.length + 7;
    this.defaultDoneId =
      checked.stateIds.get("done") ?? checked.manifest.states.find((s) => s.isFinal)?.id ?? 0;

    let meta = pool.sharedMeta;
    if (!meta) {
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
      const structDecls: SharedFnMeta["structDecls"] = new Map();
      (checked.program.structs ?? []).forEach((st, id) => {
        let off = 16;
        const fields = st.fields.map((f) => {
          const tn = (f.typeName ?? "").trim();
          const opt = tn.endsWith("?");
          let kind: "f" | "b" | "h" = "h";
          let offset = off;
          if (!opt && (WASM_SCALAR_NUM_TYPES.has(tn) || enumValues.has(tn))) {
            offset = (off + 7) & ~7;
            kind = "f";
            off = offset + 8;
          } else if (!opt && tn === "bool") {
            kind = "b";
            off = offset + 4;
          } else {
            kind = "h";
            off = offset + 4;
          }
          return { name: f.name, typeName: f.typeName, defaultExpr: f.defaultExpr, kind, offset };
        });
        const byteSize = (off + 7) & ~7;
        structDecls.set(st.name, { id, name: st.name, byteSize, ...(st.hasSubtypes ? { hasSubtypes: true } : {}), fields });
      });
      const fnReturnStruct = new Map<string, string>();
      for (const fn of checked.program.fns) {
        if (fn.returnType) {
          const base = fn.returnType.replace(/\?$/, "").trim();
          if (structDecls.has(base)) fnReturnStruct.set(fn.name, base);
        }
      }
      const durableNames = new Set<string>([
        ...checked.program.vars.map((v) => v.name),
        ...checked.program.inputs.map((i) => i.name),
        ...checked.program.secrets.map((s) => s.name),
        ...(checked.program.views ?? []).map((v) => v.name),
        ...checked.manifest.grammars.map((g) => g.name),
        ...checked.manifest.frames.map((f) => f.name),
      ]);
      for (const st of checked.states) {
        for (const v of st.vars) durableNames.add(v.name);
        for (const p of st.params) durableNames.add(p.name);
      }
      const numTypeNames = new Set([
        "int", "float", "i8", "u8", "i16", "u16", "i32", "u32", "i64", "u64", "f32", "f64",
        ...(checked.program.enums ?? []).filter((e) => !e.isPayloadEnum).map((e) => e.name),
      ]);
      const numericFnNames = new Set<string>(["int", "float", "len", "i8", "u8", "i16", "u16", "i32", "u32", "i64", "u64", "f32", "f64"]);
      for (const fn of checked.program.fns) {
        if (fn.returnType && numTypeNames.has(fn.returnType)) numericFnNames.add(fn.name);
      }
      for (const vw of checked.program.views ?? []) {
        if (vw.typeName && numTypeNames.has(vw.typeName)) numericFnNames.add(vw.name);
      }
      meta = {
        policyTable: buildPolicyTable(checked.program),
        enumValues,
        structDecls,
        fnReturnStruct,
        durableNames,
        numericFnNames,
      };
      pool.sharedMeta = meta;
    }
    this.policyTable = meta.policyTable;
    this.enumValues = meta.enumValues;
    this.structDecls = meta.structDecls;
    this.fnReturnStruct = meta.fnReturnStruct;
    this.durableNames = ignoreDurable ? new Set() : meta.durableNames;
    this.numericFnNames = meta.numericFnNames;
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
          const tn = fld.typeName.replace(/\?$/, "").trim();
          if (this.structDecls.has(tn)) return tn;
        }
      }
    }
    if (expr.kind === "index" && expr.index.kind !== "range") {
      const soaInner = this.resolveSoaExprType(expr.object);
      if (soaInner) return soaInner;
    }
    return undefined;
  }

  private emitValLenI32(emitObj: () => void): void {
    if (!this.lm) {
      emitObj();
      this.call(FN.val_len);
      return;
    }
    const objL = this.allocI32();
    const lenL = this.allocI32();
    emitObj();
    this.localTee(objL);
    this.call(this.lm.val_len_fast);
    this.localTee(lenL);
    this.i32Const(0);
    this.emit(0x48); // i32.lt_s
    this.emit(OP_IF, VAL_I32);
    this.localGet(objL);
    this.call(FN.val_len);
    this.emit(OP_ELSE);
    this.localGet(lenL);
    this.emit(OP_END);
  }

  private f64PipeSubjects: number[] = [];
  private f64PipeSubjectUnsigned: boolean[] = [];
  private unsignedVars: Set<string> = new Set();
  private simdEnv: Map<string, string> = new Map();
  private simdLocals = new Map<string, { slots: number[]; simdType: string }>();
  private fnRetSimd: Map<string, string> = new Map();
  private simdEmitter!: WasmSimdEmitter;

  emitSimdTopLocals(e: Expr, simdType: string): number[] {
    return this.simdEmitter.emitSimdToLocals(e, simdType);
  }

  private emitSimdBufPtrLen(e: Expr): { dpLocal: number; lenLocal: number } {
    const hL = this.allocI32();
    const pL = this.allocI32();
    const dpL = this.allocI32();
    const lenL = this.allocI32();
    this.emitExpr(e, false);
    this.localTee(hL);
    this.i32Const(LM_TAG);
    this.emit(OP_I32_AND);
    this.emit(OP_IF, BLOCK_VOID);
    this.localGet(hL); this.i32Const(LM_PTR_MASK); this.emit(OP_I32_AND); this.localTee(pL);
    this.emit(OP_I32_LOAD, 0x00, 0x04); this.localSet(lenL);
    this.localGet(pL); this.emit(OP_I32_LOAD, 0x00, 0x00); this.i32Const(1); this.emit(OP_I32_EQ);
    this.emit(OP_IF, BLOCK_VOID);
    this.localGet(pL); this.emit(OP_I32_LOAD, 0x00, 16); this.localSet(dpL);
    this.emit(OP_ELSE);
    this.localGet(pL); this.emit(OP_I32_LOAD, 0x00, 0x00); this.i32Const(5); this.emit(OP_I32_EQ);
    this.emit(OP_IF, BLOCK_VOID);
    this.localGet(pL); this.emit(OP_I32_LOAD, 0x00, 8); this.localSet(dpL);
    this.emit(OP_ELSE);
    this.localGet(pL); this.emit(OP_I32_LOAD, 0x00, 12); this.localSet(dpL);
    this.emit(OP_END);
    this.emit(OP_END);
    this.emit(OP_ELSE);
    // Host-boxed JS string: query byte len & copy into linear memory (+16B tail pad)
    this.localGet(hL); this.i32Const(0); this.i32Const(0); this.call(FN.lm_copy_bytes); this.localTee(lenL);
    this.i32Const(16); this.emit(OP_I32_ADD); this.call(this.lm!.alloc); this.localSet(dpL);
    this.localGet(hL); this.localGet(dpL); this.localGet(lenL); this.call(FN.lm_copy_bytes); this.emit(OP_DROP);
    this.emit(OP_END);
    return { dpLocal: dpL, lenLocal: lenL };
  }

  private emitUserFnCallSimd(fnName: string, callArgs: Expr[]): number[] | null {
    const info = this.userFns.get(fnName);
    if (!info || !info.retAbi.startsWith("simd:")) return null;
    const retSimd = info.retAbi.slice(5);
    const retInfo = getSimdTypeInfo(retSimd)!;
    for (let i = 0; i < info.params.length; i++) {
      const pa = info.paramAbis[i] ?? "val";
      const argE = i < callArgs.length ? callArgs[i] : info.params[i]!.defaultExpr;
      if (pa.startsWith("simd:")) {
        const ps = pa.slice(5);
        const pi = getSimdTypeInfo(ps)!;
        if (argE) {
          const cs = this.simdEmitter.emitSimdToLocals(argE, ps);
          for (const c of cs) this.localGet(c);
        } else {
          for (let k = 0; k < pi.k128; k++) this.v128Zero();
        }
      } else if (pa === "num") {
        if (argE) this.emitNumExpr(argE); else this.f64Const(0);
      } else if (pa === "bool") {
        if (argE) this.emitBoolExpr(argE); else this.i32Const(0);
      } else {
        if (argE) this.emitExpr(argE, false); else this.i32Const(0);
      }
    }
    this.call(info.funcIdx);
    const out: number[] = [];
    for (let k = 0; k < retInfo.k128; k++) out.push(this.allocV128());
    for (let k = retInfo.k128 - 1; k >= 0; k--) this.localSet(out[k]!);
    return out;
  }

  setPushedHostFrame(pushed: boolean): void {
    this.pushedHostFrame = pushed;
  }

  allocI32(): number {
    const idx = this.paramCount + this.extraLocalTypes.length;
    this.extraLocalTypes.push(VAL_I32);
    return idx;
  }

  allocF64(): number {
    const idx = this.paramCount + this.extraLocalTypes.length;
    this.extraLocalTypes.push(VAL_F64);
    return idx;
  }

  allocLocalOfType(valTypeByte: number): number {
    const idx = this.paramCount + this.extraLocalTypes.length;
    this.extraLocalTypes.push(valTypeByte);
    return idx;
  }

  allocV128(): number { return this.allocLocalOfType(VAL_V128); }
  v128Load(off = 0): void { this.emit(0xfd, 0x00, 0x00, ...uleb(off)); }
  v128Store(off = 0): void { this.emit(0xfd, 0x0b, 0x00, ...uleb(off)); }
  v128Zero(): void { this.emit(0xfd, 0x0c, 0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0); }
  simd(op: number): void { this.emit(0xfd, ...uleb(op)); }
  simdLane(op: number, lane: number): void { this.emit(0xfd, ...uleb(op), lane); }
  simdShuffle(lanes: number[]): void { this.emit(0xfd, 0x0d, ...lanes); }

  private emitInlineWasmRaw(expr: Extract<Expr, { kind: "inline_wasm" }>, wantF64: boolean): void {
    const { parsed, errors } = parseAndValidateWat(expr.rawWat, expr.unsafe);
    if (!parsed || errors.length > 0) {
      throw new Error(`Invalid inline wasm block: ${errors.map((e) => e.message).join("; ")}`);
    }
    // Check if the block returns f64 (simple heuristic: ends with f64.* op) vs i32
    const lastOp = parsed.instrs.length > 0 ? parsed.instrs[parsed.instrs.length - 1].op : "";
    const watRet: WatValType = lastOp.startsWith("f64.") || lastOp === "f64x2.extract_lane" ? "f64" : "i32";
    const resolvedCache = new Map<string, { slot: number; type: WatValType }>();
    const paramTypeByName = new Map<string, string>();
    for (const fn of this.checked.program.fns) {
      for (const p of fn.params) {
        if (p.typeName && !paramTypeByName.has(p.name)) paramTypeByName.set(p.name, p.typeName.trim());
      }
    }
    const resolveBindingLocal = (ref: string): { slot: number; type: WatValType } | null => {
      if (resolvedCache.has(ref)) return resolvedCache.get(ref)!;
      const bare = ref.startsWith("$") ? ref.slice(1) : ref;
      // Base-relative buffer bindings: `$buf.ptr` and `$buf.len`
      if (bare.endsWith(".ptr") || bare.endsWith(".len")) {
        const isPtr = bare.endsWith(".ptr");
        const baseName = bare.slice(0, -4);
        const hSlot = this.wasmLocals.get(baseName);
        if (hSlot === undefined) return null;
        const pTmp = this.allocI32();
        const outSlot = this.allocI32();
        this.localGet(hSlot);
        this.i32Const(LM_PTR_MASK);
        this.emit(OP_I32_AND);
        this.localTee(pTmp);
        if (isPtr) {
          // TypedBuf (kind=1): dataPtr at +16; LmStr (kind=5) / StrBuilder (kind=2): dataPtr at +8/+12
          this.emit(OP_I32_LOAD, 0x00, 0x00); // kind
          this.i32Const(1);
          this.emit(OP_I32_EQ);
          this.emit(OP_IF, VAL_I32);
          this.localGet(pTmp);
          this.emit(OP_I32_LOAD, 0x00, 16);
          this.emit(OP_ELSE);
          this.localGet(pTmp);
          this.emit(OP_I32_LOAD, 0x00, 0x00);
          this.i32Const(5);
          this.emit(OP_I32_EQ);
          this.emit(OP_IF, VAL_I32);
          this.localGet(pTmp);
          this.emit(OP_I32_LOAD, 0x00, 8);
          this.emit(OP_ELSE);
          this.localGet(pTmp);
          this.emit(OP_I32_LOAD, 0x00, 12);
          this.emit(OP_END);
          this.emit(OP_END);
        } else {
          // len is at +4 for TypedBuf, LmStr, and StrBuilder!
          this.emit(OP_I32_LOAD, 0x00, 4);
        }
        this.localSet(outSlot);
        const entry = { slot: outSlot, type: "i32" as WatValType };
        resolvedCache.set(ref, entry);
        return entry;
      }
      const fSlot = this.f64Locals.get(bare);
      if (fSlot !== undefined) {
        const tn = paramTypeByName.get(bare);
        if (tn === "f64" || tn === "float" || tn === "f32") {
          const entry = { slot: fSlot, type: "f64" as WatValType };
          resolvedCache.set(ref, entry);
          return entry;
        }
        const iSlot = this.allocI32();
        this.localGet(fSlot);
        this.emit(OP_PREFIX_MISC, OP_I64_TRUNC_SAT_F64_S_SUB, OP_I32_WRAP_I64);
        this.localSet(iSlot);
        const entry = { slot: iSlot, type: "i32" as WatValType };
        resolvedCache.set(ref, entry);
        return entry;
      }
      const bSlot = this.boolLocals.get(bare);
      if (bSlot !== undefined) {
        const entry = { slot: bSlot, type: "i32" as WatValType };
        resolvedCache.set(ref, entry);
        return entry;
      }
      const wSlot = this.wasmLocals.get(bare);
      if (wSlot !== undefined) {
        const entry = { slot: wSlot, type: "i32" as WatValType };
        resolvedCache.set(ref, entry);
        return entry;
      }
      return null;
    };

    emitWatToWasm(
      parsed,
      {
        allocLocalOfType: (vt) => this.allocLocalOfType(vt),
        emit: (...bytes) => this.emit(...bytes),
        emitLoopFuelCheck: () => this.emitFuel(1, true),
        resolveBindingLocal,
        resultMode: wantF64 ? "f64" : "val",
      },
      watRet,
    );

    if (wantF64) {
      if (watRet === "i32") {
        // Signed i32 -> f64 (preserves -1 for search kernels like find_byte!)
        this.emit(OP_F64_CONVERT_I32_S);
      }
    } else {
      if (watRet === "f64") this.call(FN.box_f64);
      else this.call(FN.box_i32);
    }
  }

  /**
   * Analyzes strictly-local variables in a `fn` or `view` body and promotes them to
   * native WASM local slots (boxed `i32` handles or unboxed `f64` numbers when provably numeric).
   */
  bindFastLocals(paramBindings: Array<{ name: string; slot: number; mutable?: boolean; typeName?: string; abi?: ValueAbi }>, body: Stmt[]): void {
    this.wasmLocals.clear();
    this.varParamSlots.clear();
    this.f64Locals.clear();
    this.boolLocals.clear();
    this.localNumArrays.clear();
    this.localNumArrayElem.clear();
    this.hoistedLoopTbufs.clear();
    this.hoistedLoopIterI32.clear();
    this.localStructType.clear();
    this.localSoaType.clear();
    for (const v of this.checked.program.vars) {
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
    this.simdLocals.clear();
    this.unsignedVars = collectUnsignedVarNames(this.checked, paramBindings, body);
    this.simdEnv = collectSimdLocals(paramBindings, body, this.fnRetSimd);

    const paramNames = new Set<string>();
    const paramNumNames = new Set<string>();
    const paramBoolNames = new Set<string>();
    for (const pb of paramBindings) {
      if (pb.mutable) {
        this.varParamSlots.set(pb.name, pb.slot);
      } else if (pb.abi && pb.abi.startsWith("simd:")) {
        const st = pb.abi.slice(5);
        const sinfo = getSimdTypeInfo(st)!;
        const slots: number[] = [];
        for (let k = 0; k < sinfo.k128; k++) slots.push(pb.slot + k);
        this.simdLocals.set(pb.name, { slots, simdType: st });
      } else if (pb.abi === "num") {
        this.f64Locals.set(pb.name, pb.slot);
        paramNumNames.add(pb.name);
      } else if (pb.abi === "bool") {
        this.boolLocals.set(pb.name, pb.slot);
        paramBoolNames.add(pb.name);
      } else {
        this.wasmLocals.set(pb.name, pb.slot);
      }
      if (pb.typeName?.startsWith("soa ")) {
        const sb = pb.typeName.slice(4).replace(/\[\]\??$/, "").trim();
        if (this.structDecls.has(sb)) this.localSoaType.set(pb.name, sb);
      } else if (pb.typeName) {
        const base = pb.typeName.replace(/\?$/, "").trim();
        if (this.structDecls.has(base)) this.localStructType.set(pb.name, base);
      }
      if (isNumericArrayType(pb.typeName)) {
        this.localNumArrays.add(pb.name);
        const elemBase = pb.typeName!.replace(/\?$/, "").replace(/\[\]$/, "").trim();
        if (elemBase === "bytes") this.localNumArrayElem.set(pb.name, "u8");
        else if (WASM_SCALAR_NUM_TYPES.has(elemBase)) this.localNumArrayElem.set(pb.name, elemBase);
      }
      paramNames.add(pb.name);
    }
    const scanSoa = (ss: Stmt[]) => {
      for (const s of ss) {
        if (s.kind === "assign") {
          if (s.value.kind === "typed_array") {
            if (s.value.soa && this.structDecls.has(s.value.elemType)) {
              this.localSoaType.set(s.name, s.value.elemType);
            } else if (!s.value.soa && WASM_SCALAR_NUM_TYPES.has(s.value.elemType)) {
              this.localNumArrays.add(s.name);
              this.localNumArrayElem.set(s.name, s.value.elemType);
            }
          } else if (
            s.value.kind === "call" &&
            ((s.value.callee.kind === "ident" && s.value.callee.name === "bytes") ||
              (s.value.callee.kind === "prop" && s.value.callee.prop === "bytes" && s.value.args.length === 0))
          ) {
            this.localNumArrays.add(s.name);
            this.localNumArrayElem.set(s.name, "u8");
          } else if (isNumericArrayType(s.typeName)) {
            this.localNumArrays.add(s.name);
            const elemBase = s.typeName!.replace(/\?$/, "").replace(/\[\]$/, "").trim();
            if (elemBase === "bytes") this.localNumArrayElem.set(s.name, "u8");
            else if (WASM_SCALAR_NUM_TYPES.has(elemBase)) this.localNumArrayElem.set(s.name, elemBase);
          } else {
            const soaIn = this.resolveSoaExprType(s.value);
            if (soaIn) {
              this.localSoaType.set(s.name, soaIn);
            } else {
              const stName = (s.typeName && this.structDecls.has(s.typeName.replace(/\?$/, "").trim()))
                ? s.typeName.replace(/\?$/, "").trim()
                : this.inferStructType(s.value);
              if (stName) this.localStructType.set(s.name, stName);
            }
          }
        } else if (s.kind === "if") { scanSoa(s.thenBranch); scanSoa(s.elseBranch); }
        else if (s.kind === "for" || s.kind === "while") { scanSoa(s.body); }
      }
    };
    scanSoa(body);

    const assignedExprs = new Map<string, Expr[]>();
    const nonNumericForced = new Set<string>();
    const rangeVars = new Set<string>();
    const allLocalCandidates = new Set<string>();

    const recordAssign = (name: string, val: Expr) => {
      if (this.durableNames.has(name)) return;
      allLocalCandidates.add(name);
      let list = assignedExprs.get(name);
      if (!list) { list = []; assignedExprs.set(name, list); }
      list.push(val);
    };

    const markDynamic = (name: string) => {
      if (this.durableNames.has(name)) return;
      allLocalCandidates.add(name);
      nonNumericForced.add(name);
    };

    const scanPat = (pat: MatchPattern) => {
      if (pat.kind === "binding") markDynamic(pat.name);
      else if (pat.kind === "record") for (const f of pat.fields) scanPat(f.pattern);
      else if (pat.kind === "list") {
        for (const it of pat.items) scanPat(it);
        if (pat.rest && pat.rest !== "_") markDynamic(pat.rest);
      } else if (pat.kind === "or") for (const p of pat.patterns) scanPat(p);
    };

    const scanExpr = (e: Expr) => {
      switch (e.kind) {
        case "match":
          scanExpr(e.subject);
          for (const arm of e.arms) {
            scanPat(arm.pattern);
            if (arm.guard) scanExpr(arm.guard);
            scanStmts(arm.body);
          }
          break;
        case "lambda":
          for (const p of e.params) markDynamic(p);
          scanExpr(e.body);
          break;
        case "pipe":
          scanExpr(e.left);
          if (e.stage.kind === "lambda") {
            for (const p of e.stage.params) markDynamic(p);
            scanExpr(e.stage.body);
          } else if (e.stage.kind === "verb") {
            for (const a of e.stage.args) scanExpr(a);
            for (const na of e.stage.namedArgs) scanExpr(na.value);
          }
          break;
        case "transact":
        case "try_block":
        case "with_ctx":
        case "within":
        case "cd":
          scanStmts(e.body);
          break;
        case "concurrent_expr":
          for (const b of e.branches) scanExpr(b.expr);
          break;
        case "binary":
          scanExpr(e.left);
          scanExpr(e.right);
          break;
        case "unary":
        case "try":
        case "try_propagate":
        case "spread":
          scanExpr(e.expr);
          break;
        case "ternary":
          scanExpr(e.cond);
          scanExpr(e.thenExpr);
          scanExpr(e.elseExpr);
          break;
        case "call":
          scanExpr(e.callee);
          for (const a of e.args) scanExpr(a);
          for (const na of e.namedArgs) scanExpr(na.value);
          break;
        case "list":
          for (const it of e.items) scanExpr(it);
          break;
        case "record":
          for (const en of e.entries) scanExpr(en.value);
          break;
        case "struct_lit":
          for (const f of e.entries) scanExpr(f.value);
          break;
        case "struct_with":
          scanExpr(e.base);
          for (const f of e.entries) scanExpr(f.value);
          break;
        case "typed_array":
          if (e.sizeExpr) scanExpr(e.sizeExpr);
          if (e.fillExpr) scanExpr(e.fillExpr);
          if (e.capExpr) scanExpr(e.capExpr);
          break;
        case "prop":
          scanExpr(e.object);
          break;
        case "index":
          scanExpr(e.object);
          scanExpr(e.index);
          break;
        case "string":
        case "shell":
          for (const p of e.parts) if (p.kind === "expr") scanExpr(p.expr);
          break;
      }
    };

    const scanStmts = (stmts: Stmt[]) => {
      for (const s of stmts) {
        if (s.kind === "assign") {
          recordAssign(s.name, s.value);
          scanExpr(s.value);
        } else if (s.kind === "var") {
          recordAssign(s.decl.name, s.decl.init);
          scanExpr(s.decl.init);
        } else if (s.kind === "index_assign") {
          scanExpr(s.target);
          scanExpr(s.index);
          scanExpr(s.value);
        } else if (s.kind === "for") {
          scanExpr(s.iterable);
          if (s.iterable.kind === "range") {
            if (!this.durableNames.has(s.iterVar) && s.iterVar !== "_") {
              allLocalCandidates.add(s.iterVar);
              rangeVars.add(s.iterVar);
            }
          } else {
            markDynamic(s.iterVar);
          }
          scanStmts(s.body);
        } else if (s.kind === "if") {
          scanExpr(s.cond);
          scanStmts(s.thenBranch);
          scanStmts(s.elseBranch);
        } else if (s.kind === "return") {
          if (s.value) scanExpr(s.value);
        } else if (s.kind === "expr") {
          scanExpr(s.expr);
        } else if (s.kind === "emit") {
          for (const a of s.args) scanExpr(a);
        } else if (s.kind === "defer") {
          scanStmts(s.body);
        }
      }
    };

    scanStmts(body);

    // Greatest-fixpoint: determine which non-param locals are provably numeric on every assignment
    // (handles loop accumulators & counters like `pos = 0; pos = pos + 1` cleanly!)
    const numSet = new Set<string>(paramNumNames);
    for (const rv of rangeVars) {
      if (!paramNames.has(rv) && !nonNumericForced.has(rv) && !assignedExprs.has(rv)) {
        numSet.add(rv);
      }
    }
    for (const name of assignedExprs.keys()) {
      if (!paramNames.has(name) && !nonNumericForced.has(name)) {
        numSet.add(name);
      }
    }
    let changed = true;
    while (changed) {
      changed = false;
      for (const [name, exprs] of assignedExprs) {
        if (!numSet.has(name) || paramNumNames.has(name)) continue;
        if (exprs.length === 0 || !exprs.every((ex) => this.isKnownNumericWith(ex, numSet))) {
          numSet.delete(name);
          changed = true;
        }
      }
    }

    // Greatest-fixpoint: determine which remaining non-param locals are provably boolean (native WASM i32 0/1)
    const boolSet = new Set<string>(paramBoolNames);
    for (const name of assignedExprs.keys()) {
      if (!paramNames.has(name) && !nonNumericForced.has(name) && !numSet.has(name)) {
        boolSet.add(name);
      }
    }
    let bChanged = true;
    while (bChanged) {
      bChanged = false;
      for (const [name, exprs] of assignedExprs) {
        if (!boolSet.has(name) || paramBoolNames.has(name)) continue;
        if (exprs.length === 0 || !exprs.every((ex) => this.isKnownBoolWith(ex, boolSet))) {
          boolSet.delete(name);
          bChanged = true;
        }
      }
    }

    for (const [name, simdType] of this.simdEnv) {
      if (this.simdLocals.has(name)) continue;
      const sinfo = getSimdTypeInfo(simdType)!;
      const slots: number[] = [];
      for (let k = 0; k < sinfo.k128; k++) slots.push(this.allocV128());
      this.simdLocals.set(name, { slots, simdType });
    }

    for (const name of allLocalCandidates) {
      if (paramNames.has(name) || this.simdLocals.has(name)) continue;
      if (numSet.has(name)) {
        this.f64Locals.set(name, this.allocF64());
      } else if (boolSet.has(name)) {
        this.boolLocals.set(name, this.allocI32());
      } else {
        this.wasmLocals.set(name, this.allocI32());
      }
    }
  }

  clearFastLocals(): void {
    this.wasmLocals.clear();
    this.varParamSlots.clear();
    this.f64Locals.clear();
    this.boolLocals.clear();
    this.localNumArrays.clear();
    this.localNumArrayElem.clear();
    this.hoistedLoopTbufs.clear();
    this.hoistedLoopIterI32.clear();
  }

  private isKnownBoolWith(expr: Expr, boolSet: Set<string>): boolean {
    if (isSimdScalarResultExpr(expr, this.simdEnv, this.fnRetSimd) === "bool") return true;
    switch (expr.kind) {
      case "bool":
        return true;
      case "ident":
        return boolSet.has(expr.name);
      case "unary":
        return expr.op === "!";
      case "binary":
        return (
          expr.op === "&&" || expr.op === "||" ||
          expr.op === "==" || expr.op === "!=" ||
          expr.op === "<" || expr.op === "<=" || expr.op === ">" || expr.op === ">="
        );
      case "ternary":
        return this.isKnownBoolWith(expr.thenExpr, boolSet) && this.isKnownBoolWith(expr.elseExpr, boolSet);
      case "prop": {
        if (this.lm) {
          const stName = this.inferStructType(expr.object);
          if (stName) {
            const fld = this.structDecls.get(stName)?.fields.find((f) => f.name === expr.prop);
            if (fld?.kind === "b") return true;
          }
        }
        return false;
      }
      case "call": {
        if (expr.callee.kind === "ident") {
          const fn = this.userFns.get(expr.callee.name);
          if (fn && fn.retAbi === "bool") return true;
        }
        if (expr.callee.kind === "prop") {
          const p = expr.callee.prop;
          if (p === "eof" || p === "eat" || p === "starts" || p === "ends" || p === "has") return true;
          if (expr.callee.object.kind === "prop" && expr.callee.object.prop === "utf8" && p === "valid") return true;
        }
        return false;
      }
      default:
        return false;
    }
  }

  private isKnownBool(expr: Expr): boolean {
    return this.isKnownBoolWith(expr, new Set(this.boolLocals.keys()));
  }

  private isKnownNumericWith(expr: Expr, numSet: Set<string>): boolean {
    if (isSimdScalarResultExpr(expr, this.simdEnv, this.fnRetSimd) === "num") return true;
    switch (expr.kind) {
      case "int":
      case "float":
        return true;
      case "subject":
        return this.f64PipeSubjects.length > 0;
      case "ident":
        return numSet.has(expr.name) || this.numericRootGlobals.has(expr.name);
      case "unary":
        return expr.op === "-";
      case "binary":
        if (expr.op === "-" || expr.op === "*" || expr.op === "/" || expr.op === "%") return true;
        if (expr.op === "+") {
          return this.isKnownNumericWith(expr.left, numSet) && this.isKnownNumericWith(expr.right, numSet);
        }
        return false;
      case "ternary":
        return this.isKnownNumericWith(expr.thenExpr, numSet) && this.isKnownNumericWith(expr.elseExpr, numSet);
      case "prop":
        if (expr.prop === "len" || expr.prop === "byteLen" || expr.prop === "pos") return true;
        if (expr.object.kind === "ident" && this.enumValues.has(expr.object.name)) return true;
        if (this.lm) {
          const stName = this.inferStructType(expr.object);
          if (stName) {
            const fld = this.structDecls.get(stName)?.fields.find((f) => f.name === expr.prop);
            if (fld?.kind === "f") return true;
          }
        }
        return false;
      case "index":
        if (expr.index.kind !== "range") {
          if (expr.object.kind === "bytes_lit") return true;
          if (
            this.lm &&
            expr.object.kind === "ident" &&
            (this.localNumArrays.has(expr.object.name) || this.durableTbufGlobals.has(expr.object.name))
          ) {
            return true;
          }
          if (this.lm && this.resolveSoaCol(expr.object) !== undefined) {
            return true;
          }
        }
        return false;
      case "call":
        if (
          expr.callee.kind === "ident" &&
          (
            ["int", "float", "i8", "u8", "i16", "u16", "i32", "u32", "i64", "u64", "f32", "f64"].includes(expr.callee.name) ||
            this.numericFnNames.has(expr.callee.name) ||
            this.userFns.get(expr.callee.name)?.retAbi === "num"
          )
        ) return true;
        if (expr.callee.kind === "prop") {
          const p = expr.callee.prop;
          if (
            p === "indexOf" || p === "charCode" || p === "find" || p === "remaining" || p === "cmp" || p === "xxhash32" || p === "crc32" || p === "crc32c" || p === "bsearch" ||
            (p === "count" && expr.args.length === 0) ||
            (p === "byte" && !(expr.callee.object.kind === "prop" && expr.callee.object.prop === "push")) ||
            (["u16be", "u16le", "u24be", "u24le", "u32be", "u32le", "u64be", "u64le", "i16be", "i16le", "i32be", "i32le"].includes(p) &&
              !(expr.callee.object.kind === "prop" && (expr.callee.object.prop === "push" || expr.callee.object.prop === "write"))) ||
            (expr.callee.object.kind === "prop" && expr.callee.object.prop === "utf8" && (p === "at" || p === "len")) ||
            (["and", "or", "not", "band", "bor", "bxor", "bnot", "shl", "shr", "rotl", "rotr", "popcnt", "clz", "ctz", "bswap"].includes(p) ||
              (p === "xor" && (this.isKnownNumericWith(expr.callee.object, numSet) || (expr.args.length === 1 && this.isKnownNumericWith(expr.args[0]!, numSet)))))
          ) return true;
          if (expr.callee.object.kind === "prop" || expr.callee.object.kind === "subject_prop") {
            const ns = expr.callee.object.prop;
            if ((ns === "wrap" || ns === "clamp") && ["add", "sub", "mul"].includes(p)) return true;
            if (ns === "and" && p === "not") return true;
            if (ns === "shr" && p === "u") return true;
            if (ns === "find" && (p === "last" || p === "any" || p === "bytes")) return true;
            if (ns === "first" && (p === "one" || p === "zero")) return true;
            if ((ns === "peek" || ns === "next") && p === "byte") return true;
            if (ns === "skip" && (p === "ws" || p === "until")) return true;
          }
          if (expr.callee.object.kind === "ident" && expr.callee.object.name === "math") return true;
          if (
            expr.callee.object.kind === "ident" &&
            expr.callee.object.name === "f64" &&
            ["toBits", "fromBits", "bitsLo", "bitsHi", "fromHalves", "truncSat", "truncSat32"].includes(expr.callee.prop)
          ) return true;
        }
        if (
          expr.callee.kind === "subject_prop" &&
          ["and", "or", "xor", "not", "band", "bor", "bxor", "bnot", "shl", "shr", "rotl", "rotr", "popcnt", "clz", "ctz", "bswap"].includes(expr.callee.prop)
        ) return true;
        return false;
      case "pipe":
        if (
          expr.stage.kind === "verb" &&
          ["and", "or", "xor", "not", "and.not", "shr.u", "band", "bor", "bxor", "bnot", "shl", "shr", "rotl", "rotr", "popcnt", "clz", "ctz", "bswap",
            "wrap.add", "wrap.sub", "wrap.mul", "clamp.add", "clamp.sub"].includes(expr.stage.name)
        ) return true;
        return false;
      case "inline_wasm":
        return true;
      default:
        return false;
    }
  }

  private isKnownNumeric(expr: Expr): boolean {
    return this.isKnownNumericWith(expr, new Set(this.f64Locals.keys()));
  }

  private isShadowedLocal(name: string): boolean {
    return (
      this.wasmLocals.has(name) ||
      this.varParamSlots.has(name) ||
      this.f64Locals.has(name) ||
      this.boolLocals.has(name) ||
      this.checked.program.vars.some((v) => v.name === name) ||
      this.checked.program.inputs.some((i) => i.name === name)
    );
  }

  private lookupDirectFn(expr: Extract<Expr, { kind: "call" }>): UserFnInfo | undefined {
    if (expr.callee.kind === "ident") {
      return this.userFns.get(expr.callee.name);
    }
    if (expr.callee.kind === "prop" && expr.callee.object.kind === "ident") {
      return this.userFns.get(`${expr.callee.object.name}__${expr.callee.prop}`);
    }
    return undefined;
  }

  private emitDirectFnCallRaw(directFn: UserFnInfo, expr: Extract<Expr, { kind: "call" }>): void {
    const hasVarParams = directFn.params.some((p) => p.mutable);
    if (!hasVarParams) {
      for (let i = 0; i < directFn.params.length; i++) {
        const abi = directFn.paramAbis[i] ?? "val";
        const argE = i < expr.args.length ? expr.args[i] : directFn.params[i].defaultExpr;
        if (abi.startsWith("simd:")) {
          const ps = abi.slice(5);
          const pi = getSimdTypeInfo(ps)!;
          if (argE) {
            const cs = this.simdEmitter.emitSimdToLocals(argE, ps);
            for (const c of cs) this.localGet(c);
          } else {
            for (let k = 0; k < pi.k128; k++) this.v128Zero();
          }
        } else if (abi === "num") {
          if (argE) this.emitNumExpr(argE);
          else this.f64Const(0);
        } else if (abi === "bool") {
          if (argE) this.emitBoolExpr(argE);
          else this.i32Const(0);
        } else {
          if (argE) this.emitExpr(argE, false);
          else this.i32Const(0);
        }
      }
      this.call(directFn.funcIdx);
      return;
    }
    // Allocate linear-memory ref cells from $var_sp for each `var` param
    const varCells: Array<{ addrLocal: number; argName?: string }> = [];
    const argLocals: number[] = [];
    for (let i = 0; i < directFn.params.length; i++) {
      const p = directFn.params[i];
      const abi = directFn.paramAbis[i] ?? "val";
      if (p.mutable) {
        const addrLocal = this.allocI32();
        this.emit(OP_GLOBAL_GET, ...uleb(this.varSpGlobalIdx));
        this.localTee(addrLocal);
        this.i32Const(4);
        this.emit(OP_I32_ADD);
        this.emit(OP_GLOBAL_SET, ...uleb(this.varSpGlobalIdx));
        this.localGet(addrLocal);
        if (i < expr.args.length) this.emitExpr(expr.args[i], false);
        else this.i32Const(0);
        this.emit(OP_I32_STORE, 0x02, 0x00);
        argLocals.push(addrLocal);
        const argE = i < expr.args.length ? expr.args[i] : undefined;
        varCells.push({ addrLocal, argName: argE?.kind === "ident" ? argE.name : undefined });
      } else if (abi === "num") {
        const al = this.allocF64();
        if (i < expr.args.length) this.emitNumExpr(expr.args[i]);
        else if (p.defaultExpr) this.emitNumExpr(p.defaultExpr);
        else this.f64Const(0);
        this.localSet(al);
        argLocals.push(al);
      } else if (abi === "bool") {
        const al = this.allocI32();
        if (i < expr.args.length) this.emitBoolExpr(expr.args[i]);
        else if (p.defaultExpr) this.emitBoolExpr(p.defaultExpr);
        else this.i32Const(0);
        this.localSet(al);
        argLocals.push(al);
      } else {
        const al = this.allocI32();
        if (i < expr.args.length) this.emitExpr(expr.args[i], false);
        else if (p.defaultExpr) this.emitExpr(p.defaultExpr, false);
        else this.i32Const(0);
        this.localSet(al);
        argLocals.push(al);
      }
    }
    for (const al of argLocals) this.localGet(al);
    const resLocal = directFn.retAbi === "num" ? this.allocF64() : this.allocI32();
    this.call(directFn.funcIdx);
    this.localSet(resLocal);
    // Write back updated handles into caller's locals and restore $var_sp
    for (const cell of varCells) {
      if (cell.argName) {
        const fSlot = this.f64Locals.get(cell.argName);
        const bSlot = this.boolLocals.get(cell.argName);
        const vpSlot = this.varParamSlots.get(cell.argName);
        const wSlot = this.wasmLocals.get(cell.argName);
        if (fSlot !== undefined) {
          this.localGet(cell.addrLocal);
          this.emit(OP_I32_LOAD, 0x02, 0x00);
          this.call(FN.unbox_f64);
          this.localSet(fSlot);
        } else if (bSlot !== undefined) {
          this.localGet(cell.addrLocal);
          this.emit(OP_I32_LOAD, 0x02, 0x00);
          this.call(FN.is_truthy);
          this.localSet(bSlot);
        } else if (vpSlot !== undefined) {
          this.localGet(vpSlot);
          this.localGet(cell.addrLocal);
          this.emit(OP_I32_LOAD, 0x02, 0x00);
          this.emit(OP_I32_STORE, 0x02, 0x00);
        } else if (wSlot !== undefined) {
          this.localGet(cell.addrLocal);
          this.emit(OP_I32_LOAD, 0x02, 0x00);
          this.localSet(wSlot);
        } else {
          this.pushStrPtrLen(cell.argName);
          this.localGet(cell.addrLocal);
          this.emit(OP_I32_LOAD, 0x02, 0x00);
          this.call(FN.set_var);
        }
      }
    }
    if (varCells.length > 0) {
      this.emit(OP_GLOBAL_GET, ...uleb(this.varSpGlobalIdx));
      this.i32Const(varCells.length * 4);
      this.emit(OP_I32_SUB);
      this.emit(OP_GLOBAL_SET, ...uleb(this.varSpGlobalIdx));
    }
    this.localGet(resLocal);
  }

  private isNonCapMethodCall(expr: Expr): expr is Extract<Expr, { kind: "call" }> & { callee: Extract<Expr, { kind: "prop" }> } {
    if (expr.kind !== "call" || expr.callee.kind !== "prop" || expr.namedArgs.length > 0) return false;
    if (expr.callee.object.kind === "ident" && CAP_NAMESPACES.has(expr.callee.object.name) && !this.isShadowedLocal(expr.callee.object.name)) return false;
    if (expr.callee.object.kind === "ident" && this.userFns.has(`${expr.callee.object.name}__${expr.callee.prop}`)) return false;
    if (expr.callee.object.kind === "prop" && DOT_METHOD_NS.has(expr.callee.object.prop)) return false;
    if (expr.callee.object.kind === "prop" && expr.callee.object.object.kind === "prop" && DOT_METHOD_NS.has(expr.callee.object.object.prop)) return false;
    return true;
  }

  private emitBitwiseOpI32(opName: string, emitA: () => void, emitB?: () => void, rawI32 = false): boolean {
    const finish = (signed = false) => {
      if (!rawI32) this.emit(signed ? OP_F64_CONVERT_I32_S : OP_F64_CONVERT_I32_U);
    };
    if (opName === "shr.s" && emitB) {
      emitA();
      emitB();
      this.emit(OP_I32_SHR_S);
      finish(true);
      return true;
    }
    if (opName === "and.not" && emitB) {
      emitA();
      emitB();
      this.i32Const(-1);
      this.emit(OP_I32_XOR);
      this.emit(OP_I32_AND);
      finish();
      return true;
    }
    const binMap: Record<string, number> = {
      xor: OP_I32_XOR,
      bxor: OP_I32_XOR,
      and: OP_I32_AND,
      band: OP_I32_AND,
      or: OP_I32_OR,
      bor: OP_I32_OR,
      bshl: OP_I32_SHL,
      shl: OP_I32_SHL,
      bshr: OP_I32_SHR_U,
      shr: OP_I32_SHR_U,
      "shr.u": OP_I32_SHR_U,
      imul: OP_I32_MUL,
      "wrap.mul": OP_I32_MUL,
      uadd: OP_I32_ADD,
      "wrap.add": OP_I32_ADD,
      "wrap.sub": OP_I32_SUB,
      rotl: OP_I32_ROTL,
      rotr: OP_I32_ROTR,
    };
    if (binMap[opName] !== undefined && emitB) {
      emitA();
      emitB();
      this.emit(binMap[opName]);
      finish();
      return true;
    }
    if (opName === "clamp.add" && emitB) {
      const aL = this.allocI32();
      const sL = this.allocI32();
      emitA();
      this.localTee(aL);
      emitB();
      this.emit(OP_I32_ADD);
      this.localSet(sL);
      this.i32Const(-1);
      this.localGet(sL);
      this.localGet(sL);
      this.localGet(aL);
      this.emit(OP_I32_LT_U, OP_SELECT);
      finish();
      return true;
    }
    if (opName === "clamp.sub" && emitB) {
      const aL = this.allocI32();
      const bL = this.allocI32();
      emitA();
      this.localSet(aL);
      emitB();
      this.localSet(bL);
      this.i32Const(0);
      this.localGet(aL);
      this.localGet(bL);
      this.emit(OP_I32_SUB);
      this.localGet(aL);
      this.localGet(bL);
      this.emit(OP_I32_LT_U, OP_SELECT);
      finish();
      return true;
    }
    if (opName === "not" || opName === "bnot") {
      emitA();
      this.i32Const(-1);
      this.emit(OP_I32_XOR);
      finish();
      return true;
    }
    if (opName === "popcnt") {
      emitA();
      this.emit(OP_I32_POPCNT);
      finish();
      return true;
    }
    if (opName === "clz") {
      emitA();
      this.emit(OP_I32_CLZ);
      finish();
      return true;
    }
    if (opName === "ctz") {
      emitA();
      this.emit(OP_I32_CTZ);
      finish();
      return true;
    }
    if (opName === "bswap") {
      const aL = this.allocI32();
      emitA();
      this.localSet(aL);
      // ((a & 0xFF) << 24) | ((a & 0xFF00) << 8) | ((a >>> 8) & 0xFF00) | (a >>> 24)
      this.localGet(aL); this.i32Const(0xff); this.emit(OP_I32_AND); this.i32Const(24); this.emit(OP_I32_SHL);
      this.localGet(aL); this.i32Const(0xff00); this.emit(OP_I32_AND); this.i32Const(8); this.emit(OP_I32_SHL);
      this.emit(OP_I32_OR);
      this.localGet(aL); this.i32Const(8); this.emit(OP_I32_SHR_U); this.i32Const(0xff00); this.emit(OP_I32_AND);
      this.emit(OP_I32_OR);
      this.localGet(aL); this.i32Const(24); this.emit(OP_I32_SHR_U);
      this.emit(OP_I32_OR);
      finish();
      return true;
    }
    return false;
  }

  private emitExprAsU32(e: Expr): void {
    this.emitExprAsI32(e);
  }

  private tryEmitMathBitwiseAsF64(expr: Extract<Expr, { kind: "call" }>, rawI32 = false): boolean {
    if (expr.namedArgs.length > 0) return false;
    // math.bxor/band/bor/bshl/bshr/imul/uadd/rotl(a, b)
    if (
      expr.callee.kind === "prop" &&
      expr.callee.object.kind === "ident" &&
      expr.callee.object.name === "math" &&
      expr.args.length === 2
    ) {
      return this.emitBitwiseOpI32(
        expr.callee.prop,
        () => this.emitExprAsU32(expr.args[0]),
        () => this.emitExprAsU32(expr.args[1]),
        rawI32,
      );
    }
    const curSubjUnsigned = this.f64PipeSubjectUnsigned.length > 0
      ? this.f64PipeSubjectUnsigned[this.f64PipeSubjectUnsigned.length - 1]
      : false;
    const resolveShrOp = (recv: Expr, op: string): string => {
      if (op !== "shr") return op;
      return isUnsignedBitwiseExpr(recv, this.unsignedVars, curSubjUnsigned) ? "shr.u" : "shr.s";
    };
    // Subject method call inside pipe: `.shr(15)`, `.shr.u(2)`, `.and(0xFF)`, `.not()`, `.and.not(m)`, `.wrap.mul(P2)`
    if (expr.callee.kind === "subject_prop") {
      const op = expr.callee.prop;
      const subjExpr: Expr = { kind: "subject", span: expr.span };
      if (expr.args.length === 0) {
        return this.emitBitwiseOpI32(op, () => this.emitExprAsU32(subjExpr), undefined, rawI32);
      }
      if (expr.args.length === 1) {
        return this.emitBitwiseOpI32(resolveShrOp(subjExpr, op), () => this.emitExprAsU32(subjExpr), () => this.emitExprAsU32(expr.args[0]), rawI32);
      }
    }
    // Two-dot subject call: `.wrap.mul(P2)`, `.clamp.sub(n)`, `.and.not(m)`, `.shr.u(n)`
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
      const op = `${expr.callee.object.prop}.${expr.callee.prop}`;
      const subjExpr: Expr = { kind: "subject", span: expr.span };
      return this.emitBitwiseOpI32(op, () => this.emitExprAsU32(subjExpr), () => this.emitExprAsU32(expr.args[0]), rawI32);
    }
    // Two-dot method call on value: `a.wrap.add(b)`, `a.clamp.sub(b)`, `a.and.not(b)`, `a.shr.u(n)`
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
      const op = `${expr.callee.object.prop}.${expr.callee.prop}`;
      const recv = expr.callee.object.object;
      return this.emitBitwiseOpI32(op, () => this.emitExprAsU32(recv), () => this.emitExprAsU32(expr.args[0]), rawI32);
    }
    // Single-dot method call on value: `a.and(b)`, `a.or(b)`, `a.xor(b)`, `a.not()`, `a.shl(8)`, `a.shr(2)`, `a.rotl(13)`, `a.popcnt()`, `a.bswap()`
    if (expr.callee.kind === "prop" && this.isNonCapMethodCall(expr)) {
      const op = expr.callee.prop;
      const recv = expr.callee.object;
      if (op === "xor" && !this.isKnownNumeric(recv) && !(expr.args.length === 1 && this.isKnownNumeric(expr.args[0]!))) {
        return false;
      }
      if (expr.args.length === 0) {
        return this.emitBitwiseOpI32(op, () => this.emitExprAsU32(recv), undefined, rawI32);
      }
      if (expr.args.length === 1) {
        return this.emitBitwiseOpI32(resolveShrOp(recv, op), () => this.emitExprAsU32(recv), () => this.emitExprAsU32(expr.args[0]), rawI32);
      }
    }
    return false;
  }

  private tryEmitPipeBitwiseAsF64(left: Expr, stage: PipeStage): boolean {
    if (stage.kind !== "verb" || stage.namedArgs.length > 0) return false;
    const rawOp = stage.name;
    const isUn = ["not", "bnot", "popcnt", "clz", "ctz", "bswap"].includes(rawOp) && stage.args.length === 0;
    const isBin = ["and", "or", "xor", "and.not", "shr.u", "band", "bor", "bxor", "shl", "shr", "rotl", "rotr", "wrap.add", "wrap.sub", "wrap.mul", "clamp.add", "clamp.sub"].includes(rawOp) && stage.args.length === 1;
    if (!isUn && !isBin) return false;
    const curSubjUnsigned = this.f64PipeSubjectUnsigned.length > 0
      ? this.f64PipeSubjectUnsigned[this.f64PipeSubjectUnsigned.length - 1]
      : false;
    const leftUnsigned = isUnsignedBitwiseExpr(left, this.unsignedVars, curSubjUnsigned);
    const op = rawOp === "shr" ? (leftUnsigned ? "shr.u" : "shr.s") : rawOp;
    const subjF64 = this.allocF64();
    this.emitNumExpr(left);
    this.localSet(subjF64);
    this.f64PipeSubjects.push(subjF64);
    this.f64PipeSubjectUnsigned.push(leftUnsigned);
    const ok = isUn
      ? this.emitBitwiseOpI32(op, () => { this.localGet(subjF64); this.emit(OP_PREFIX_MISC, OP_I64_TRUNC_SAT_F64_S_SUB, OP_I32_WRAP_I64); })
      : this.emitBitwiseOpI32(
          op,
          () => { this.localGet(subjF64); this.emit(OP_PREFIX_MISC, OP_I64_TRUNC_SAT_F64_S_SUB, OP_I32_WRAP_I64); },
          () => this.emitExprAsU32(stage.args[0]),
        );
    this.f64PipeSubjects.pop();
    this.f64PipeSubjectUnsigned.pop();
    return ok;
  }

  emitNumExpr(expr: Expr): void {
    if (this.simdEmitter.tryEmitScalarF64(expr)) return;
    switch (expr.kind) {
      case "int":
      case "float":
        this.f64Const(expr.value);
        return;
      case "ident": {
        const fSlot = this.f64Locals.get(expr.name);
        if (fSlot !== undefined) {
          this.localGet(fSlot);
          return;
        }
        const gIdx = this.numericRootGlobals.get(expr.name);
        if (gIdx !== undefined && !this.wasmLocals.has(expr.name)) {
          this.emit(OP_GLOBAL_GET, ...uleb(gIdx));
          return;
        }
        this.emitExpr(expr, false);
        this.call(FN.unbox_f64);
        return;
      }
      case "index":
        if (this.lm && expr.index.kind !== "range") {
          const hKey = expr.object.kind === "ident" ? expr.object.name : this.resolveSoaCol(expr.object)?.key;
          const ht = hKey ? this.hoistedLoopTbufs.get(hKey) : undefined;
          const aff = ht ? this.matchHoistedIterAffine(expr.index, ht.iterVar) : undefined;
          if (ht && aff && aff.stride === ht.stride && aff.off >= ht.minOff && aff.off <= ht.maxOff) {
            if (ht.elemType === "f64") {
              this.localGet(ht.dpLocal); this.emitExprAsI32(expr.index); this.i32Const(3);
              this.emit(OP_I32_SHL, OP_I32_ADD, OP_F64_LOAD, 0x00, 0x00);
            } else if (ht.elemType === "f32") {
              this.localGet(ht.dpLocal); this.emitExprAsI32(expr.index); this.i32Const(2);
              this.emit(OP_I32_SHL, OP_I32_ADD, OP_F32_LOAD, 0x00, 0x00, OP_F64_PROMOTE_F32);
            } else if (ht.elemType === "i32") {
              this.localGet(ht.dpLocal); this.emitExprAsI32(expr.index); this.i32Const(2);
              this.emit(OP_I32_SHL, OP_I32_ADD, OP_I32_LOAD, 0x00, 0x00, OP_F64_CONVERT_I32_S);
            } else if (ht.elemType === "u32") {
              this.localGet(ht.dpLocal); this.emitExprAsI32(expr.index); this.i32Const(2);
              this.emit(OP_I32_SHL, OP_I32_ADD, OP_I32_LOAD, 0x00, 0x00, OP_F64_CONVERT_I32_U);
            } else {
              this.localGet(ht.dpLocal); this.emitExprAsI32(expr.index);
              this.emit(OP_I32_ADD, OP_I32_LOAD8_U, 0x00, 0x00, OP_F64_CONVERT_I32_U);
            }
            return;
          }
          this.emitExpr(expr.object, false);
          this.emitExprAsI32(expr.index);
          this.call(this.lm.tbuf_get_f64);
          return;
        }
        this.emitExpr(expr, false);
        this.call(FN.unbox_f64);
        return;
      case "prop":
        if (expr.object.kind === "ident") {
          const ev = this.resolveEnumConst(expr.object.name, expr.prop);
          if (ev !== undefined) {
            this.f64Const(ev);
            return;
          }
        }
        if (expr.prop === "len") {
          if (this.lm && this.resolveSoaExprType(expr.object)) {
            this.emitExpr(expr.object, false);
            this.i32Const(LM_PTR_MASK); this.emit(OP_I32_AND);
            this.emit(OP_I32_LOAD, 0x00, 12);
            this.i32Const(LM_PTR_MASK); this.emit(OP_I32_AND);
            this.emit(OP_I32_LOAD, 0x00, 4);
            this.emit(OP_F64_CONVERT_I32_S);
            return;
          }
          this.emitValLenI32(() => this.emitExpr(expr.object, false));
          this.emit(OP_F64_CONVERT_I32_S);
          return;
        }
        if (expr.prop === "pos") {
          const stNamePos = this.lm ? this.inferStructType(expr.object) : undefined;
          const hasStructPos = stNamePos ? Boolean(this.structDecls.get(stNamePos)?.fields.find((f) => f.name === "pos")) : false;
          if (!hasStructPos) {
            const objL = this.allocI32();
            const ptrL = this.allocI32();
            this.emitExpr(expr.object, false);
            this.localTee(objL);
            this.i32Const(LM_TAG);
            this.emit(OP_I32_AND);
            this.emit(OP_IF, VAL_F64);
            this.localGet(objL);
            this.i32Const(LM_PTR_MASK);
            this.emit(OP_I32_AND);
            this.localTee(ptrL);
            this.emit(OP_I32_LOAD, 0x00, 0x00);
            this.i32Const(3);
            this.emit(OP_I32_EQ);
            this.emit(OP_IF, VAL_F64);
            this.localGet(ptrL);
            this.emit(OP_I32_LOAD, 0x00, 0x04);
            this.emit(OP_F64_CONVERT_I32_S);
            this.emit(OP_ELSE);
            this.localGet(objL);
            this.pushStrPtrLen("pos");
            this.call(FN.get_prop);
            this.call(FN.unbox_f64);
            this.emit(OP_END);
            this.emit(OP_ELSE);
            this.localGet(objL);
            this.pushStrPtrLen("pos");
            this.call(FN.get_prop);
            this.call(FN.unbox_f64);
            this.emit(OP_END);
            return;
          }
        }
        if (this.lm) {
          const stName = this.inferStructType(expr.object);
          if (stName) {
            const fld = this.structDecls.get(stName)?.fields.find((f) => f.name === expr.prop);
            if (fld && fld.kind === "f") {
              const objL = this.allocI32();
              this.emitExpr(expr.object, false);
              this.localTee(objL);
              this.i32Const(LM_TAG);
              this.emit(OP_I32_AND);
              this.emit(OP_IF, VAL_F64);
              this.localGet(objL);
              this.i32Const(LM_PTR_MASK);
              this.emit(OP_I32_AND);
              this.emit(OP_F64_LOAD, 0x00, ...uleb(fld.offset));
              this.emit(OP_ELSE);
              this.localGet(objL);
              this.pushStrPtrLen(expr.prop);
              this.call(FN.get_prop);
              this.call(FN.unbox_f64);
              this.emit(OP_END);
              return;
            }
          }
        }
        this.emitExpr(expr, false);
        this.call(FN.unbox_f64);
        return;
      case "subject":
        if (this.f64PipeSubjects.length > 0) {
          this.localGet(this.f64PipeSubjects[this.f64PipeSubjects.length - 1]);
          return;
        }
        this.call(FN.get_subject);
        this.call(FN.unbox_f64);
        return;
      case "pipe":
        if (this.tryEmitPipeBitwiseAsF64(expr.left, expr.stage)) return;
        this.emitExpr(expr, false);
        this.call(FN.unbox_f64);
        return;
      case "call": {
        const directFn = this.lookupDirectFn(expr);
        if (directFn && directFn.retAbi === "num") {
          this.emitDirectFnCallRaw(directFn, expr);
          return;
        }
        if (this.tryEmitMathBitwiseAsF64(expr)) return;
        // Hardware WASM f64 bitcast intrinsics: f64.toBits/fromBits/bitsLo/bitsHi/fromHalves
        if (expr.callee.kind === "prop" && expr.callee.object.kind === "ident" && expr.callee.object.name === "f64" && expr.namedArgs.length === 0) {
          const fp = expr.callee.prop;
          if (fp === "toBits" && expr.args.length === 1) {
            this.emitNumExpr(expr.args[0]);
            this.emit(OP_I64_REINTERPRET_F64, OP_F64_CONVERT_I64_S);
            return;
          }
          if (fp === "fromBits" && expr.args.length === 1) {
            this.emitNumExpr(expr.args[0]);
            this.emit(OP_PREFIX_MISC, OP_I64_TRUNC_SAT_F64_S_SUB, OP_F64_REINTERPRET_I64);
            return;
          }
          if (fp === "bitsLo" && expr.args.length === 1) {
            this.emitNumExpr(expr.args[0]);
            this.emit(OP_I64_REINTERPRET_F64, OP_I32_WRAP_I64, OP_F64_CONVERT_I32_U);
            return;
          }
          if (fp === "bitsHi" && expr.args.length === 1) {
            this.emitNumExpr(expr.args[0]);
            this.emit(OP_I64_REINTERPRET_F64);
            this.i64Const(32n);
            this.emit(OP_I64_SHR_U, OP_I32_WRAP_I64, OP_F64_CONVERT_I32_U);
            return;
          }
          if (fp === "fromHalves" && expr.args.length === 2) {
            this.emitExprAsU32(expr.args[1]);
            this.emit(OP_I64_EXTEND_I32_U);
            this.i64Const(32n);
            this.emit(OP_I64_SHL);
            this.emitExprAsU32(expr.args[0]);
            this.emit(OP_I64_EXTEND_I32_U, OP_I64_OR, OP_F64_REINTERPRET_I64);
            return;
          }
          if (fp === "truncSat" && expr.args.length === 1) {
            this.emitNumExpr(expr.args[0]);
            this.emit(OP_PREFIX_MISC, OP_I64_TRUNC_SAT_F64_S_SUB, OP_F64_CONVERT_I64_S);
            return;
          }
          if (fp === "truncSat32" && expr.args.length === 1) {
            this.emitNumExpr(expr.args[0]);
            this.emit(OP_PREFIX_MISC, 0x02, OP_F64_CONVERT_I32_S);
            return;
          }
        }
        // Hardware WASM f64 math intrinsics (ZERO JS call_host!)
        if (expr.callee.kind === "prop" && expr.callee.object.kind === "ident" && expr.callee.object.name === "math" && expr.namedArgs.length === 0) {
          const mf = expr.callee.prop;
          if (expr.args.length === 1 && (mf === "abs" || mf === "floor" || mf === "ceil" || mf === "trunc")) {
            this.emitNumExpr(expr.args[0]);
            this.emit(mf === "abs" ? OP_F64_ABS : mf === "floor" ? OP_F64_FLOOR : mf === "ceil" ? OP_F64_CEIL : OP_F64_TRUNC);
            return;
          }
          if (expr.args.length >= 2 && (mf === "min" || mf === "max")) {
            this.emitNumExpr(expr.args[0]);
            for (let i = 1; i < expr.args.length; i++) {
              this.emitNumExpr(expr.args[i]);
              this.emit(mf === "min" ? OP_F64_MIN : OP_F64_MAX);
            }
            return;
          }
        }
        // Fast unboxed scalar cast when arg is already numeric (zero JS host call!)
        if (expr.callee.kind === "ident" && expr.args.length === 1 && expr.namedArgs.length === 0 && this.isKnownNumeric(expr.args[0])) {
          const cn = expr.callee.name;
          if (cn === "float" || cn === "f64" || cn === "f32") {
            this.emitNumExpr(expr.args[0]);
            return;
          }
          if (cn === "int" || cn === "i64" || cn === "u64") {
            this.emitNumExpr(expr.args[0]);
            this.emit(OP_F64_TRUNC);
            // Match LLVM i64 (fptosi+sitofp) and JS int(): integers have no -0.0
            this.f64Const(0);
            this.emit(OP_F64_ADD);
            return;
          }
          if (cn === "u32") {
            this.emitExprAsU32(expr.args[0]);
            this.emit(OP_F64_CONVERT_I32_U);
            return;
          }
          if (cn === "i32") {
            this.emitExprAsU32(expr.args[0]);
            this.emit(OP_F64_CONVERT_I32_S);
            return;
          }
          if (cn === "u8") {
            this.emitExprAsU32(expr.args[0]);
            this.i32Const(0xff);
            this.emit(OP_I32_AND, OP_F64_CONVERT_I32_U);
            return;
          }
          if (cn === "u16") {
            this.emitExprAsU32(expr.args[0]);
            this.i32Const(0xffff);
            this.emit(OP_I32_AND, OP_F64_CONVERT_I32_U);
            return;
          }
        }
        // Two-dot Cursor numeric methods in WASM linear memory (ZERO JS calls!)
        if (expr.callee.kind === "prop" && expr.callee.object.kind === "prop") {
          const ns = expr.callee.object.prop;
          const m = expr.callee.prop;
          if (ns === "peek" && m === "byte" && expr.args.length === 0) {
            this.emitExpr(expr.callee.object.object, false);
            this.call(this.lm.cursor_peek_byte);
            this.emit(OP_F64_CONVERT_I32_S);
            return;
          }
          if (ns === "next" && m === "byte" && expr.args.length === 0) {
            this.emitExpr(expr.callee.object.object, false);
            this.call(this.lm.cursor_next_byte);
            this.emit(OP_F64_CONVERT_I32_S);
            return;
          }
          if (ns === "skip" && m === "ws" && expr.args.length === 0) {
            this.emitExpr(expr.callee.object.object, false);
            this.call(this.lm.cursor_skip_ws);
            this.emit(OP_F64_CONVERT_I32_S);
            return;
          }
          if (this.lm && ns === "find" && m === "last" && expr.args.length === 1 && expr.namedArgs.length === 0) {
            const oL = this.allocI32();
            const nL = this.allocI32();
            const rL = this.allocI32();
            this.emitExpr(expr.callee.object.object, false);
            this.localSet(oL);
            this.emitExpr(expr.args[0], false);
            this.localSet(nL);
            this.localGet(oL);
            this.localGet(nL);
            this.call(this.lm.bytes_find_last);
            this.localTee(rL);
            this.i32Const(-2);
            this.emit(OP_I32_NE);
            this.emit(OP_IF, VAL_F64);
            this.localGet(rL);
            this.emit(OP_F64_CONVERT_I32_S);
            this.emit(OP_ELSE);
            const lL = this.allocI32();
            this.call(FN.list_new); this.localTee(lL);
            this.localGet(oL); this.call(FN.list_push); this.emit(OP_DROP);
            this.localGet(lL); this.localGet(nL); this.call(FN.list_push); this.emit(OP_DROP);
            this.pushStrPtrLen("method"); this.pushStrPtrLen("find.last");
            this.localGet(lL); this.i32Const(0); this.call(FN.call_host);
            this.call(FN.unbox_f64);
            this.emit(OP_END);
            return;
          }
          if (this.lm && ns === "find" && m === "any" && (expr.args.length === 1 || expr.args.length === 2) && expr.namedArgs.length === 0) {
            const oL = this.allocI32();
            const setL = this.allocI32();
            const stL = this.allocI32();
            const rL = this.allocI32();
            this.emitExpr(expr.callee.object.object, false); this.localSet(oL);
            this.emitExpr(expr.args[0], false); this.localSet(setL);
            if (expr.args.length === 2) this.emitExprAsI32(expr.args[1]); else this.i32Const(0);
            this.localSet(stL);
            this.localGet(oL); this.localGet(setL); this.localGet(stL);
            this.call(this.lm.bytes_find_any);
            this.localTee(rL); this.i32Const(-2); this.emit(OP_I32_NE);
            this.emit(OP_IF, VAL_F64);
            this.localGet(rL); this.emit(OP_F64_CONVERT_I32_S);
            this.emit(OP_ELSE);
            const lL = this.allocI32();
            this.call(FN.list_new); this.localTee(lL);
            this.localGet(oL); this.call(FN.list_push); this.emit(OP_DROP);
            this.localGet(lL); this.localGet(setL); this.call(FN.list_push); this.emit(OP_DROP);
            if (expr.args.length === 2) {
              this.localGet(lL); this.localGet(stL); this.call(FN.box_i32); this.call(FN.list_push); this.emit(OP_DROP);
            }
            this.pushStrPtrLen("method"); this.pushStrPtrLen("find.any");
            this.localGet(lL); this.i32Const(0); this.call(FN.call_host);
            this.call(FN.unbox_f64);
            this.emit(OP_END);
            return;
          }
          if (ns === "find" && m === "bytes" && (expr.args.length === 1 || expr.args.length === 2) && expr.namedArgs.length === 0) {
            const oL = this.allocI32();
            const pL = this.allocI32();
            const stL = this.allocI32();
            const rL = this.allocI32();
            this.emitExpr(expr.callee.object.object, false); this.localSet(oL);
            this.emitExpr(expr.args[0], false); this.localSet(pL);
            if (expr.args.length === 2) this.emitExprAsI32(expr.args[1]); else this.i32Const(0);
            this.localSet(stL);
            this.localGet(oL); this.localGet(pL); this.localGet(stL);
            this.call(this.lm.bytes_find_bytes);
            this.localTee(rL); this.i32Const(-2); this.emit(OP_I32_NE);
            this.emit(OP_IF, VAL_F64);
            this.localGet(rL); this.emit(OP_F64_CONVERT_I32_S);
            this.emit(OP_ELSE);
            const lL = this.allocI32();
            this.call(FN.list_new); this.localTee(lL);
            this.localGet(oL); this.call(FN.list_push); this.emit(OP_DROP);
            this.localGet(lL); this.localGet(pL); this.call(FN.list_push); this.emit(OP_DROP);
            if (expr.args.length === 2) {
              this.localGet(lL); this.localGet(stL); this.call(FN.box_i32); this.call(FN.list_push); this.emit(OP_DROP);
            }
            this.pushStrPtrLen("method"); this.pushStrPtrLen("find.bytes");
            this.localGet(lL); this.i32Const(0); this.call(FN.call_host);
            this.call(FN.unbox_f64);
            this.emit(OP_END);
            return;
          }
          if (ns === "skip" && m === "until" && expr.args.length === 1) {
            this.emitExpr(expr.callee.object.object, false);
            this.emitExprAsI32(expr.args[0]);
            this.call(this.lm.cursor_skip_until);
            this.emit(OP_F64_CONVERT_I32_S);
            return;
          }
          if (this.lm && ns === "first" && (m === "one" || m === "zero") && expr.args.length === 0) {
            const oL = this.allocI32();
            const rL = this.allocI32();
            this.emitExpr(expr.callee.object.object, false); this.localSet(oL);
            this.localGet(oL);
            this.call(m === "one" ? this.lm.bitset_first_one : this.lm.bitset_first_zero);
            this.localTee(rL); this.i32Const(-2); this.emit(OP_I32_NE);
            this.emit(OP_IF, VAL_F64);
            this.localGet(rL); this.emit(OP_F64_CONVERT_I32_S);
            this.emit(OP_ELSE);
            const lL = this.allocI32();
            this.call(FN.list_new); this.localTee(lL);
            this.localGet(oL); this.call(FN.list_push); this.emit(OP_DROP);
            this.pushStrPtrLen("method"); this.pushStrPtrLen(m === "one" ? "first.one" : "first.zero");
            this.localGet(lL); this.i32Const(0); this.call(FN.call_host);
            this.call(FN.unbox_f64);
            this.emit(OP_END);
            return;
          }
        }
        if (this.isNonCapMethodCall(expr)) {
          const m = expr.callee.prop;
          if (m === "remaining" && expr.args.length === 0) {
            const p = this.allocI32();
            this.emitExpr(expr.callee.object, false);
            this.i32Const(LM_PTR_MASK);
            this.emit(OP_I32_AND);
            this.localTee(p);
            this.emit(OP_I32_LOAD, 0x00, 0x08); // len
            this.localGet(p);
            this.emit(OP_I32_LOAD, 0x00, 0x04); // pos
            this.emit(OP_I32_SUB);
            this.emit(OP_F64_CONVERT_I32_S);
            return;
          }
          if (this.lm && m === "count" && expr.args.length === 0) {
            const oL = this.allocI32();
            const rL = this.allocI32();
            this.emitExpr(expr.callee.object, false); this.localSet(oL);
            this.localGet(oL); this.call(this.lm.bitset_count);
            this.localTee(rL); this.i32Const(0); this.emit(OP_I32_GE_S);
            this.emit(OP_IF, VAL_F64);
            this.localGet(rL); this.emit(OP_F64_CONVERT_I32_S);
            this.emit(OP_ELSE);
            const lL = this.allocI32();
            this.call(FN.list_new); this.localTee(lL);
            this.localGet(oL); this.call(FN.list_push); this.emit(OP_DROP);
            this.pushStrPtrLen("method"); this.pushStrPtrLen("count");
            this.localGet(lL); this.i32Const(0); this.call(FN.call_host);
            this.call(FN.unbox_f64);
            this.emit(OP_END);
            return;
          }
          if (this.lm && m === "xxhash32" && expr.args.length <= 1 && expr.namedArgs.length === 0) {
            const oL = this.allocI32();
            const sL = this.allocI32();
            const rL = this.allocF64();
            this.emitExpr(expr.callee.object, false); this.localSet(oL);
            if (expr.args.length === 1) this.emitExprAsU32(expr.args[0]); else this.i32Const(0);
            this.localSet(sL);
            this.localGet(oL); this.localGet(sL); this.call(this.lm.bytes_xxhash32);
            this.localTee(rL); this.f64Const(0); this.emit(OP_F64_GE);
            this.emit(OP_IF, VAL_F64);
            this.localGet(rL);
            this.emit(OP_ELSE);
            const lL = this.allocI32();
            this.call(FN.list_new); this.localTee(lL);
            this.localGet(oL); this.call(FN.list_push); this.emit(OP_DROP);
            if (expr.args.length === 1) {
              this.localGet(lL); this.localGet(sL); this.emit(OP_F64_CONVERT_I32_U); this.call(FN.box_f64); this.call(FN.list_push); this.emit(OP_DROP);
            }
            this.pushStrPtrLen("method"); this.pushStrPtrLen("xxhash32");
            this.localGet(lL); this.i32Const(0); this.call(FN.call_host);
            this.call(FN.unbox_f64);
            this.emit(OP_END);
            return;
          }
          if (this.lm && (m === "crc32" || m === "crc32c") && expr.args.length === 0 && expr.namedArgs.length === 0) {
            const oL = this.allocI32();
            const rL = this.allocF64();
            const tblPtr = this.pool.internCrc32S4Table(m === "crc32c" ? 0x82f63b78 : 0xedb88320);
            this.emitExpr(expr.callee.object, false); this.localSet(oL);
            this.localGet(oL); this.i32Const(tblPtr); this.call(this.lm.bytes_crc32_s4);
            this.localTee(rL); this.f64Const(0); this.emit(OP_F64_GE);
            this.emit(OP_IF, VAL_F64);
            this.localGet(rL);
            this.emit(OP_ELSE);
            const lL = this.allocI32();
            this.call(FN.list_new); this.localTee(lL);
            this.localGet(oL); this.call(FN.list_push); this.emit(OP_DROP);
            this.pushStrPtrLen("method"); this.pushStrPtrLen(m);
            this.localGet(lL); this.i32Const(0); this.call(FN.call_host);
            this.call(FN.unbox_f64);
            this.emit(OP_END);
            return;
          }
          if (this.lm && m === "bsearch" && expr.args.length === 1 && expr.namedArgs.length === 0) {
            const oL = this.allocI32();
            const tL = this.allocF64();
            const rL = this.allocI32();
            this.emitExpr(expr.callee.object, false); this.localSet(oL);
            this.emitNumExpr(expr.args[0]); this.localSet(tL);
            this.localGet(oL); this.localGet(tL); this.call(this.lm.tbuf_bsearch);
            this.localTee(rL); this.i32Const(-2147483648); this.emit(OP_I32_NE);
            this.emit(OP_IF, VAL_F64);
            this.localGet(rL); this.emit(OP_F64_CONVERT_I32_S);
            this.emit(OP_ELSE);
            const lL = this.allocI32();
            this.call(FN.list_new); this.localTee(lL);
            this.localGet(oL); this.call(FN.list_push); this.emit(OP_DROP);
            this.localGet(lL); this.localGet(tL); this.call(FN.box_f64); this.call(FN.list_push); this.emit(OP_DROP);
            this.pushStrPtrLen("method"); this.pushStrPtrLen("bsearch");
            this.localGet(lL); this.i32Const(0); this.call(FN.call_host);
            this.call(FN.unbox_f64);
            this.emit(OP_END);
            return;
          }
          if (
            expr.args.length === 1 &&
            expr.callee.object.kind === "prop" &&
            expr.callee.object.prop === "utf8" &&
            (m === "at" || m === "len")
          ) {
            this.emitExpr(expr.callee.object.object, false);
            this.emitExprAsI32(expr.args[0]);
            this.call(m === "at" ? this.lm.bytes_utf8_at : this.lm.bytes_utf8_len);
            this.emit(OP_F64_CONVERT_I32_S);
            return;
          }
          if (
            expr.args.length === 1 &&
            ["u16be", "u16le", "u24be", "u24le", "u32be", "u32le", "u64be", "u64le", "i16be", "i16le", "i32be", "i32le"].includes(m) &&
            !(expr.callee.object.kind === "prop" && (expr.callee.object.prop === "push" || expr.callee.object.prop === "write"))
          ) {
            const endianMap: Record<string, number> = {
              u16be: 0, u16le: 1, u32be: 2, u32le: 3, u64be: 4, u64le: 5, u24be: 6, u24le: 7,
              i16be: 8, i16le: 9, i32be: 10, i32le: 11,
            };
            const target = expr.callee.object.kind === "prop" && expr.callee.object.prop === "as"
              ? expr.callee.object.object
              : expr.callee.object;
            this.emitExpr(target, false);
            this.i32Const(endianMap[m]);
            this.emitExprAsI32(expr.args[0]);
            this.call(this.lm.bytes_read_endian);
            return;
          }
          if ((m === "indexOf" || m === "find") && (expr.args.length === 1 || expr.args.length === 2)) {
            if (this.lm) {
              const oL = this.allocI32();
              const nL = this.allocI32();
              const sL = this.allocI32();
              const rL = this.allocI32();
              this.emitExpr(expr.callee.object, false);
              this.localSet(oL);
              this.emitExpr(expr.args[0], false);
              this.localSet(nL);
              if (expr.args.length === 2) this.emitExprAsI32(expr.args[1]);
              else this.i32Const(0);
              this.localSet(sL);
              this.localGet(oL);
              this.localGet(nL);
              this.localGet(sL);
              this.call(m === "find" ? this.lm.bytes_find_byte : this.lm.bytes_find_bytes);
              this.localTee(rL);
              this.i32Const(-2);
              this.emit(OP_I32_EQ);
              this.emit(OP_IF, VAL_I32);
              if (m === "find") {
                this.localGet(oL); this.localGet(nL); this.localGet(sL);
                this.call(this.lm.bytes_find_bytes);
                this.localTee(rL);
                this.i32Const(-2);
                this.emit(OP_I32_EQ);
                this.emit(OP_IF, VAL_I32);
                this.localGet(oL); this.localGet(nL); this.localGet(sL);
                this.call(FN.str_index_of);
                this.emit(OP_ELSE);
                this.localGet(rL);
                this.emit(OP_END);
              } else {
                this.localGet(oL); this.localGet(nL); this.localGet(sL);
                this.call(FN.str_index_of);
              }
              this.emit(OP_ELSE);
              this.localGet(rL);
              this.emit(OP_END);
              this.emit(OP_F64_CONVERT_I32_S);
              return;
            }
            this.emitExpr(expr.callee.object, false);
            this.emitExpr(expr.args[0], false);
            if (expr.args.length === 2) this.emitExprAsI32(expr.args[1]);
            else this.i32Const(0);
            this.call(FN.str_index_of);
            this.emit(OP_F64_CONVERT_I32_S);
            return;
          }
          if (this.lm && m === "count" && expr.args.length === 1) {
            const oL = this.allocI32();
            const nL = this.allocI32();
            const rL = this.allocI32();
            this.emitExpr(expr.callee.object, false);
            this.localSet(oL);
            this.emitExpr(expr.args[0], false);
            this.localSet(nL);
            this.localGet(oL);
            this.localGet(nL);
            this.call(this.lm.bytes_count);
            this.localTee(rL);
            this.i32Const(0);
            this.emit(OP_I32_GE_S);
            this.emit(OP_IF, VAL_F64);
            this.localGet(rL);
            this.emit(OP_F64_CONVERT_I32_S);
            this.emit(OP_ELSE);
            const lL = this.allocI32();
            this.call(FN.list_new);
            this.localTee(lL);
            this.localGet(oL);
            this.call(FN.list_push);
            this.emit(OP_DROP);
            this.localGet(lL);
            this.localGet(nL);
            this.call(FN.list_push);
            this.emit(OP_DROP);
            this.pushStrPtrLen("method");
            this.pushStrPtrLen("count");
            this.localGet(lL);
            this.i32Const(0);
            this.call(FN.call_host);
            this.call(FN.unbox_f64);
            this.emit(OP_END);
            return;
          }
          if (this.lm && m === "cmp" && expr.args.length === 1) {
            const oL = this.allocI32();
            const aL = this.allocI32();
            const rL = this.allocI32();
            this.emitExpr(expr.callee.object, false);
            this.localSet(oL);
            this.emitExpr(expr.args[0], false);
            this.localSet(aL);
            this.localGet(oL);
            this.localGet(aL);
            this.call(this.lm.bytes_cmp);
            this.localTee(rL);
            this.i32Const(-2);
            this.emit(OP_I32_NE);
            this.emit(OP_IF, VAL_F64);
            this.localGet(rL);
            this.emit(OP_F64_CONVERT_I32_S);
            this.emit(OP_ELSE);
            const lL = this.allocI32();
            this.call(FN.list_new); this.localTee(lL);
            this.localGet(oL); this.call(FN.list_push); this.emit(OP_DROP);
            this.localGet(lL); this.localGet(aL); this.call(FN.list_push); this.emit(OP_DROP);
            this.pushStrPtrLen("method"); this.pushStrPtrLen("cmp");
            this.localGet(lL); this.i32Const(0); this.call(FN.call_host);
            this.call(FN.unbox_f64);
            this.emit(OP_END);
            return;
          }
          if (
            (m === "charCode" || (m === "byte" && !(expr.callee.object.kind === "prop" && ["push", "peek", "next"].includes(expr.callee.object.prop)))) &&
            expr.args.length <= 1
          ) {
            this.emitExpr(expr.callee.object, false);
            if (expr.args.length === 1) this.emitExprAsI32(expr.args[0]);
            else this.i32Const(0);
            if (this.lm) this.call(this.lm.str_byte);
            else this.call(FN.str_char_code);
            this.emit(OP_F64_CONVERT_I32_S);
            return;
          }
        }
        this.emitExpr(expr, false);
        this.call(FN.unbox_f64);
        return;
      }
      case "unary":
        if (expr.op === "-") {
          this.emitNumExpr(expr.expr);
          this.emit(OP_F64_NEG);
          return;
        }
        this.emitExpr(expr, false);
        this.call(FN.unbox_f64);
        return;
      case "binary":
        if (
          expr.op === "-" ||
          expr.op === "*" ||
          expr.op === "/" ||
          expr.op === "%" ||
          (expr.op === "+" && this.isKnownNumeric(expr.left) && this.isKnownNumeric(expr.right))
        ) {
          if (expr.op === "%") {
            const aL = this.allocF64();
            const bL = this.allocF64();
            this.emitNumExpr(expr.left);
            this.localSet(aL);
            this.emitNumExpr(expr.right);
            this.localSet(bL);
            this.localGet(aL);
            this.localGet(aL);
            this.localGet(bL);
            this.emit(OP_F64_DIV, OP_F64_TRUNC);
            this.localGet(bL);
            this.emit(OP_F64_MUL, OP_F64_SUB);
            return;
          }
          this.emitNumExpr(expr.left);
          this.emitNumExpr(expr.right);
          if (expr.op === "+") this.emit(OP_F64_ADD);
          else if (expr.op === "-") this.emit(OP_F64_SUB);
          else if (expr.op === "*") this.emit(OP_F64_MUL);
          else this.emit(OP_F64_DIV);
          return;
        }
        this.emitExpr(expr, false);
        this.call(FN.unbox_f64);
        return;
      case "inline_wasm":
        this.emitInlineWasmRaw(expr, true);
        return;
      case "ternary":
        this.emitBoolExpr(expr.cond);
        this.emit(OP_IF, VAL_F64);
        this.emitNumExpr(expr.thenExpr);
        this.emit(OP_ELSE);
        this.emitNumExpr(expr.elseExpr);
        this.emit(OP_END);
        return;
      default:
        this.emitExpr(expr, false);
        this.call(FN.unbox_f64);
        return;
    }
  }

  emitBoolExpr(expr: Expr): void {
    if (this.simdEmitter.tryEmitScalarBool(expr)) return;
    switch (expr.kind) {
      case "bool":
        this.i32Const(expr.value ? 1 : 0);
        return;
      case "ident": {
        const bSlot = this.boolLocals.get(expr.name);
        if (bSlot !== undefined) {
          this.localGet(bSlot);
          return;
        }
        this.emitExpr(expr, false);
        this.call(FN.is_truthy);
        return;
      }
      case "unary":
        if (expr.op === "!") {
          this.emitBoolExpr(expr.expr);
          this.emit(OP_I32_EQZ);
          return;
        }
        this.emitExpr(expr, false);
        this.call(FN.is_truthy);
        return;
      case "ternary":
        this.emitBoolExpr(expr.cond);
        this.emit(OP_IF, VAL_I32);
        this.emitBoolExpr(expr.thenExpr);
        this.emit(OP_ELSE);
        this.emitBoolExpr(expr.elseExpr);
        this.emit(OP_END);
        return;
      case "quantifier": {
        const isForall = expr.op === "forall";
        const resLocal = this.allocI32();
        this.i32Const(isForall ? 1 : 0);
        this.localSet(resLocal);

        const prevF64 = this.f64Locals.get(expr.iterVar);
        const prevWasm = this.wasmLocals.get(expr.iterVar);
        const prevBool = this.boolLocals.get(expr.iterVar);
        this.f64Locals.delete(expr.iterVar);
        this.wasmLocals.delete(expr.iterVar);
        this.boolLocals.delete(expr.iterVar);

        if (expr.domain.kind === "range") {
          const idxLocal = this.allocI32();
          const endLocal = this.allocI32();
          const iterF64 = this.allocF64();
          this.emitExprAsI32(expr.domain.start);
          this.localSet(idxLocal);
          this.emitExprAsI32(expr.domain.end);
          this.localSet(endLocal);
          this.f64Locals.set(expr.iterVar, iterF64);

          this.emit(OP_BLOCK, BLOCK_VOID);
          this.emit(OP_LOOP, BLOCK_VOID);
          this.localGet(idxLocal);
          this.localGet(endLocal);
          this.emit(expr.domain.inclusive ? OP_I32_GT_S : OP_I32_GE_S);
          this.emit(OP_BR_IF, ...uleb(1));

          this.emitFuel(1, true);
          this.localGet(idxLocal);
          this.emit(OP_F64_CONVERT_I32_S);
          this.localSet(iterF64);

          this.emitBoolExpr(expr.body);
          if (isForall) this.emit(OP_I32_EQZ);
          this.emit(OP_IF, BLOCK_VOID);
          this.i32Const(isForall ? 0 : 1);
          this.localSet(resLocal);
          this.emit(OP_BR, ...uleb(2));
          this.emit(OP_END);

          this.localGet(idxLocal);
          this.i32Const(1);
          this.emit(OP_I32_ADD);
          this.localSet(idxLocal);
          this.emit(OP_BR, ...uleb(0));
          this.emit(OP_END);
          this.emit(OP_END);
        } else {
          const listLocal = this.allocI32();
          const lenLocal = this.allocI32();
          const idxLocal = this.allocI32();
          const itemLocal = this.allocI32();
          this.emitExpr(expr.domain, false);
          this.localSet(listLocal);
          this.localGet(listLocal);
          this.call(FN.iter_len);
          this.localSet(lenLocal);
          this.i32Const(0);
          this.localSet(idxLocal);
          this.wasmLocals.set(expr.iterVar, itemLocal);

          this.emit(OP_BLOCK, BLOCK_VOID);
          this.emit(OP_LOOP, BLOCK_VOID);
          this.localGet(idxLocal);
          this.localGet(lenLocal);
          this.emit(OP_I32_GE_S);
          this.emit(OP_BR_IF, ...uleb(1));

          this.emitFuel(1, true);
          this.localGet(listLocal);
          this.localGet(idxLocal);
          this.call(FN.iter_get);
          this.localSet(itemLocal);

          this.emitBoolExpr(expr.body);
          if (isForall) this.emit(OP_I32_EQZ);
          this.emit(OP_IF, BLOCK_VOID);
          this.i32Const(isForall ? 0 : 1);
          this.localSet(resLocal);
          this.emit(OP_BR, ...uleb(2));
          this.emit(OP_END);

          this.localGet(idxLocal);
          this.i32Const(1);
          this.emit(OP_I32_ADD);
          this.localSet(idxLocal);
          this.emit(OP_BR, ...uleb(0));
          this.emit(OP_END);
          this.emit(OP_END);
        }

        this.f64Locals.delete(expr.iterVar);
        this.wasmLocals.delete(expr.iterVar);
        if (prevF64 !== undefined) this.f64Locals.set(expr.iterVar, prevF64);
        if (prevWasm !== undefined) this.wasmLocals.set(expr.iterVar, prevWasm);
        if (prevBool !== undefined) this.boolLocals.set(expr.iterVar, prevBool);

        this.localGet(resLocal);
        return;
      }
      case "match":
        this.emitMatchBool(expr.subject, expr.arms);
        return;
      case "call": {
        const directFn = this.lookupDirectFn(expr);
        if (directFn && directFn.retAbi === "bool") {
          this.emitDirectFnCallRaw(directFn, expr);
          return;
        }
        if (this.lm && expr.callee.kind === "prop" && expr.callee.object.kind === "prop" && expr.callee.object.prop === "utf8" && expr.callee.prop === "valid" && expr.args.length === 0 && expr.namedArgs.length === 0) {
          const oL = this.allocI32();
          const rL = this.allocI32();
          this.emitExpr(expr.callee.object.object, false);
          this.localSet(oL);
          this.localGet(oL);
          this.call(this.lm.bytes_utf8_valid);
          this.localTee(rL);
          this.i32Const(0);
          this.emit(OP_I32_GE_S);
          this.emit(OP_IF, VAL_I32);
          this.localGet(rL);
          this.emit(OP_ELSE);
          const lL = this.allocI32();
          this.call(FN.list_new); this.localTee(lL);
          this.localGet(oL); this.call(FN.list_push); this.emit(OP_DROP);
          this.pushStrPtrLen("method"); this.pushStrPtrLen("utf8.valid");
          this.localGet(lL); this.i32Const(0); this.call(FN.call_host);
          this.call(FN.is_truthy);
          this.emit(OP_END);
          return;
        }
        if (this.lm && expr.callee.kind === "prop" && expr.callee.object.kind === "prop" && expr.namedArgs.length === 0) {
          const ns = expr.callee.object.prop;
          const m = expr.callee.prop;
          if (ns === "is" && (m === "ascii" || m === "blank" || m === "int") && expr.args.length === 0) {
            const oL = this.allocI32();
            const rL = this.allocI32();
            this.emitExpr(expr.callee.object.object, false); this.localSet(oL);
            this.localGet(oL); this.call(m === "ascii" ? this.lm.str_is_ascii : m === "blank" ? this.lm.str_is_blank : this.lm.str_is_int);
            this.localTee(rL); this.i32Const(0); this.emit(OP_I32_GE_S);
            this.emit(OP_IF, VAL_I32);
            this.localGet(rL);
            this.emit(OP_ELSE);
            const lL = this.allocI32();
            this.call(FN.list_new); this.localTee(lL);
            this.localGet(oL); this.call(FN.list_push); this.emit(OP_DROP);
            this.pushStrPtrLen("method"); this.pushStrPtrLen(m === "ascii" ? "is.ascii" : m === "blank" ? "is.blank" : "is.int");
            this.localGet(lL); this.i32Const(0); this.call(FN.call_host);
            this.call(FN.is_truthy);
            this.emit(OP_END);
            return;
          }
          if (ns === "eq" && m === "nocase" && expr.args.length === 1) {
            const oL = this.allocI32();
            const aL = this.allocI32();
            const rL = this.allocI32();
            this.emitExpr(expr.callee.object.object, false); this.localSet(oL);
            this.emitExpr(expr.args[0], false); this.localSet(aL);
            this.localGet(oL); this.localGet(aL); this.call(this.lm.str_eq_nocase);
            this.localTee(rL); this.i32Const(0); this.emit(OP_I32_GE_S);
            this.emit(OP_IF, VAL_I32);
            this.localGet(rL);
            this.emit(OP_ELSE);
            const lL = this.allocI32();
            this.call(FN.list_new); this.localTee(lL);
            this.localGet(oL); this.call(FN.list_push); this.emit(OP_DROP);
            this.localGet(lL); this.localGet(aL); this.call(FN.list_push); this.emit(OP_DROP);
            this.pushStrPtrLen("method"); this.pushStrPtrLen("eq.nocase");
            this.localGet(lL); this.i32Const(0); this.call(FN.call_host);
            this.call(FN.is_truthy);
            this.emit(OP_END);
            return;
          }
        }
        if (this.isNonCapMethodCall(expr)) {
          const m = expr.callee.prop;
          if (this.lm && m === "eof" && expr.args.length === 0) {
            const p = this.allocI32();
            this.emitExpr(expr.callee.object, false);
            this.i32Const(LM_PTR_MASK);
            this.emit(OP_I32_AND);
            this.localTee(p);
            this.emit(OP_I32_LOAD, 0x00, 0x04);
            this.localGet(p);
            this.emit(OP_I32_LOAD, 0x00, 0x08);
            this.emit(OP_I32_GE_U);
            return;
          }
          if (this.lm && m === "eat" && expr.args.length === 1) {
            this.emitExpr(expr.callee.object, false);
            this.emitExpr(expr.args[0], false);
            this.call(this.lm.cursor_eat);
            return;
          }
          if (this.lm && m === "test" && expr.args.length === 1) {
            const oL = this.allocI32();
            const iL = this.allocI32();
            const rL = this.allocI32();
            this.emitExpr(expr.callee.object, false); this.localSet(oL);
            this.emitExprAsI32(expr.args[0]); this.localSet(iL);
            this.localGet(oL); this.localGet(iL); this.call(this.lm.bitset_test);
            this.localTee(rL); this.i32Const(0); this.emit(OP_I32_GE_S);
            this.emit(OP_IF, VAL_I32);
            this.localGet(rL);
            this.emit(OP_ELSE);
            const lL = this.allocI32();
            this.call(FN.list_new); this.localTee(lL);
            this.localGet(oL); this.call(FN.list_push); this.emit(OP_DROP);
            this.localGet(lL); this.localGet(iL); this.call(FN.box_i32); this.call(FN.list_push); this.emit(OP_DROP);
            this.pushStrPtrLen("method"); this.pushStrPtrLen("test");
            this.localGet(lL); this.i32Const(0); this.call(FN.call_host);
            this.call(FN.is_truthy);
            this.emit(OP_END);
            return;
          }
          if (this.lm && m === "eq" && expr.args.length === 1) {
            const oL = this.allocI32();
            const aL = this.allocI32();
            const rL = this.allocI32();
            this.emitExpr(expr.callee.object, false);
            this.localSet(oL);
            this.emitExpr(expr.args[0], false);
            this.localSet(aL);
            this.localGet(oL);
            this.localGet(aL);
            this.call(this.lm.bytes_eq);
            this.localTee(rL);
            this.i32Const(0);
            this.emit(OP_I32_GE_S);
            this.emit(OP_IF, VAL_I32);
            this.localGet(rL);
            this.emit(OP_ELSE);
            const lL = this.allocI32();
            this.call(FN.list_new);
            this.localTee(lL);
            this.localGet(oL);
            this.call(FN.list_push);
            this.emit(OP_DROP);
            this.localGet(lL);
            this.localGet(aL);
            this.call(FN.list_push);
            this.emit(OP_DROP);
            this.pushStrPtrLen("method");
            this.pushStrPtrLen("eq");
            this.localGet(lL);
            this.i32Const(0);
            this.call(FN.call_host);
            this.call(FN.is_truthy);
            this.emit(OP_END);
            return;
          }
          if (m === "starts" && expr.args.length === 1) {
            if (this.lm) {
              const oL = this.allocI32();
              const aL = this.allocI32();
              const rL = this.allocI32();
              this.emitExpr(expr.callee.object, false); this.localSet(oL);
              this.emitExpr(expr.args[0], false); this.localSet(aL);
              this.localGet(oL); this.localGet(aL); this.call(this.lm.bytes_starts);
              this.localTee(rL); this.i32Const(0); this.emit(OP_I32_GE_S);
              this.emit(OP_IF, VAL_I32);
              this.localGet(rL);
              this.emit(OP_ELSE);
              this.localGet(oL); this.localGet(aL); this.call(FN.str_starts);
              this.emit(OP_END);
              return;
            }
            this.emitExpr(expr.callee.object, false);
            this.emitExpr(expr.args[0], false);
            this.call(FN.str_starts);
            return;
          }
          if (m === "ends" && expr.args.length === 1) {
            if (this.lm) {
              const oL = this.allocI32();
              const aL = this.allocI32();
              const rL = this.allocI32();
              this.emitExpr(expr.callee.object, false); this.localSet(oL);
              this.emitExpr(expr.args[0], false); this.localSet(aL);
              this.localGet(oL); this.localGet(aL); this.call(this.lm.bytes_ends);
              this.localTee(rL); this.i32Const(0); this.emit(OP_I32_GE_S);
              this.emit(OP_IF, VAL_I32);
              this.localGet(rL);
              this.emit(OP_ELSE);
              this.localGet(oL); this.localGet(aL); this.call(FN.str_ends);
              this.emit(OP_END);
              return;
            }
            this.emitExpr(expr.callee.object, false);
            this.emitExpr(expr.args[0], false);
            this.call(FN.str_ends);
            return;
          }
          if (m === "has" && expr.args.length === 1) {
            this.emitExpr(expr.callee.object, false);
            this.emitExpr(expr.args[0], false);
            this.call(FN.val_has);
            return;
          }
        }
        this.emitExpr(expr, false);
        this.call(FN.is_truthy);
        return;
      }
      case "prop":
        if (this.lm) {
          const stName = this.inferStructType(expr.object);
          if (stName) {
            const fld = this.structDecls.get(stName)?.fields.find((f) => f.name === expr.prop);
            if (fld && fld.kind === "b") {
              const objL = this.allocI32();
              this.emitExpr(expr.object, false);
              this.localTee(objL);
              this.i32Const(LM_TAG);
              this.emit(OP_I32_AND);
              this.emit(OP_IF, VAL_I32);
              this.localGet(objL);
              this.i32Const(LM_PTR_MASK);
              this.emit(OP_I32_AND);
              this.emit(OP_I32_LOAD, 0x00, ...uleb(fld.offset));
              this.emit(OP_ELSE);
              this.localGet(objL);
              this.pushStrPtrLen(expr.prop);
              this.call(FN.get_prop);
              this.call(FN.is_truthy);
              this.emit(OP_END);
              return;
            }
          }
        }
        this.emitExpr(expr, false);
        this.call(FN.is_truthy);
        return;
      case "binary":
        if (expr.op === "&&") {
          this.emitBoolExpr(expr.left);
          this.emit(OP_IF, VAL_I32);
          this.emitBoolExpr(expr.right);
          this.emit(OP_ELSE);
          this.i32Const(0);
          this.emit(OP_END);
          return;
        }
        if (expr.op === "||") {
          this.emitBoolExpr(expr.left);
          this.emit(OP_IF, VAL_I32);
          this.i32Const(1);
          this.emit(OP_ELSE);
          this.emitBoolExpr(expr.right);
          this.emit(OP_END);
          return;
        }
        if (
          (expr.op === "==" || expr.op === "!=") &&
          this.isKnownBool(expr.left) &&
          this.isKnownBool(expr.right)
        ) {
          this.emitBoolExpr(expr.left);
          this.emitBoolExpr(expr.right);
          this.emit(expr.op === "==" ? OP_I32_EQ : OP_I32_NE);
          return;
        }
        if (
          (expr.op === "<" || expr.op === "<=" || expr.op === ">" || expr.op === ">=" || expr.op === "==" || expr.op === "!=") &&
          this.isKnownNumeric(expr.left) &&
          this.isKnownNumeric(expr.right)
        ) {
          this.emitNumExpr(expr.left);
          this.emitNumExpr(expr.right);
          if (expr.op === "<") this.emit(OP_F64_LT);
          else if (expr.op === "<=") this.emit(OP_F64_LE);
          else if (expr.op === ">") this.emit(OP_F64_GT);
          else if (expr.op === ">=") this.emit(OP_F64_GE);
          else if (expr.op === "==") this.emit(OP_F64_EQ);
          else this.emit(OP_F64_NE);
          return;
        }
        if (
          (expr.op === "==" || expr.op === "!=") &&
          (expr.left.kind === "null" || expr.right.kind === "null")
        ) {
          const other = expr.left.kind === "null" ? expr.right : expr.left;
          if (!this.isKnownNumeric(other) && !this.isKnownBool(other)) {
            this.emitExpr(other, false);
            if (expr.op === "==") {
              this.emit(OP_I32_EQZ);
            } else {
              this.i32Const(0);
              this.emit(OP_I32_NE);
            }
            return;
          }
        }
        if (this.lm && (expr.op === "==" || expr.op === "!=")) {
          this.emitExpr(expr.left, false);
          this.emitExpr(expr.right, false);
          this.call(this.lm.str_eq);
          if (expr.op === "!=") this.emit(OP_I32_EQZ);
          return;
        }
        this.emitExpr(expr, false);
        this.call(FN.is_truthy);
        return;
      default:
        this.emitExpr(expr, false);
        this.call(FN.is_truthy);
        return;
    }
  }

  private emitExprAsI32(expr: Expr): void {
    if (expr.kind === "int") {
      this.i32Const(expr.value | 0);
      return;
    }
    if (expr.kind === "ident" && this.hoistedLoopIterI32.has(expr.name)) {
      this.localGet(this.hoistedLoopIterI32.get(expr.name)!);
      return;
    }
    if (expr.kind === "binary" && (expr.op === "+" || expr.op === "-" || expr.op === "*")) {
      const isSimpleI32 = (e: Expr): boolean =>
        e.kind === "int" ||
        (e.kind === "ident" && this.hoistedLoopIterI32.has(e.name)) ||
        (e.kind === "binary" && (e.op === "+" || e.op === "-" || e.op === "*") && isSimpleI32(e.left) && isSimpleI32(e.right));
      if (isSimpleI32(expr.left) && isSimpleI32(expr.right)) {
        this.emitExprAsI32(expr.left);
        this.emitExprAsI32(expr.right);
        this.emit(expr.op === "+" ? OP_I32_ADD : expr.op === "-" ? OP_I32_SUB : OP_I32_MUL);
        return;
      }
    }
    if (this.lm && expr.kind === "index" && expr.index.kind !== "range") {
      const hKey = expr.object.kind === "ident" ? expr.object.name : this.resolveSoaCol(expr.object)?.key;
      const ht = hKey ? this.hoistedLoopTbufs.get(hKey) : undefined;
      const aff = ht ? this.matchHoistedIterAffine(expr.index, ht.iterVar) : undefined;
      if (ht && aff && aff.stride === ht.stride && aff.off >= ht.minOff && aff.off <= ht.maxOff && (ht.elemType === "u8" || ht.elemType === "i32" || ht.elemType === "u32")) {
        if (ht.elemType === "u8") {
          this.localGet(ht.dpLocal); this.emitExprAsI32(expr.index);
          this.emit(OP_I32_ADD, OP_I32_LOAD8_U, 0x00, 0x00);
        } else {
          this.localGet(ht.dpLocal); this.emitExprAsI32(expr.index); this.i32Const(2);
          this.emit(OP_I32_SHL, OP_I32_ADD, OP_I32_LOAD, 0x00, 0x00);
        }
        return;
      }
    }
    if (expr.kind === "call" && this.tryEmitMathBitwiseAsF64(expr, true)) {
      return;
    }
    if (this.isKnownNumeric(expr)) {
      this.emitNumExpr(expr);
      this.emit(OP_PREFIX_MISC, OP_I64_TRUNC_SAT_F64_S_SUB, OP_I32_WRAP_I64);
      return;
    }
    this.emitExpr(expr, false);
    this.call(FN.unbox_i32);
  }

  private stmtUsesIdent(stmts: Stmt[], name: string): boolean {
    const checkE = (e: Expr): boolean => {
      switch (e.kind) {
        case "ident": return e.name === name;
        case "binary": return checkE(e.left) || checkE(e.right);
        case "unary": case "try": case "try_propagate": case "spread": return checkE(e.expr);
        case "ternary": return checkE(e.cond) || checkE(e.thenExpr) || checkE(e.elseExpr);
        case "prop": return checkE(e.object);
        case "index": return checkE(e.object) || checkE(e.index);
        case "call": return checkE(e.callee) || e.args.some(checkE) || e.namedArgs.some((n) => checkE(n.value));
        case "list": case "tuple": return e.items.some(checkE);
        case "record": return e.entries.some((en) => checkE(en.value));
        case "struct_lit": return e.entries.some((f) => checkE(f.value));
        case "struct_with": return checkE(e.base) || e.entries.some((f) => checkE(f.value));
        case "typed_array": return (e.sizeExpr ? checkE(e.sizeExpr) : false) || (e.fillExpr ? checkE(e.fillExpr) : false) || (e.capExpr ? checkE(e.capExpr) : false);
        case "string": case "shell": return e.parts.some((p) => p.kind === "expr" && checkE(p.expr));
        case "range": return checkE(e.start) || checkE(e.end);
        case "quantifier": return checkE(e.domain) || (e.iterVar !== name && checkE(e.body));
        case "lambda": return checkE(e.body);
        case "pipe": return checkE(e.left) || (e.stage.kind === "lambda" ? checkE(e.stage.body) : e.stage.kind === "verb" ? e.stage.args.some(checkE) : e.stage.parts.some((p) => p.kind === "expr" && checkE(p.expr)));
        case "match": return checkE(e.subject) || e.arms.some((a) => (a.guard ? checkE(a.guard) : false) || this.stmtUsesIdent(a.body, name));
        case "transact": case "try_block": case "with_ctx": case "within": case "cd": return this.stmtUsesIdent(e.body, name);
        case "concurrent_expr": return e.branches.some((b) => checkE(b.expr));
        default: return false;
      }
    };
    for (const s of stmts) {
      if (s.kind === "assign" && (s.name === name || checkE(s.value))) return true;
      if (s.kind === "index_assign" && (checkE(s.target) || checkE(s.index) || checkE(s.value))) return true;
      if (s.kind === "if" && (checkE(s.cond) || this.stmtUsesIdent(s.thenBranch, name) || this.stmtUsesIdent(s.elseBranch, name))) return true;
      if (s.kind === "for" && (checkE(s.iterable) || this.stmtUsesIdent(s.body, name))) return true;
      if (s.kind === "return" && s.value && checkE(s.value)) return true;
      if (s.kind === "expr" && checkE(s.expr)) return true;
      if (s.kind === "emit" && s.args.some(checkE)) return true;
      if (s.kind === "transition" && s.target.args.some(checkE)) return true;
      if (s.kind === "defer" && this.stmtUsesIdent(s.body, name)) return true;
    }
    return false;
  }

  emit(b0: number, b1?: number, b2?: number, ...rest: number[]): void {
    if (b0 === OP_BLOCK || b0 === OP_LOOP || b0 === OP_IF) this.blockDepth++;
    else if (b0 === OP_END) this.blockDepth--;
    if (b1 === undefined) {
      this.code.u8(b0);
      return;
    }
    if (b2 === undefined) {
      this.code.ensure(2);
      const p = this.code.len;
      this.code.buf[p] = b0;
      this.code.buf[p + 1] = b1;
      this.code.len = p + 2;
      return;
    }
    this.code.ensure(3 + rest.length);
    let p = this.code.len;
    const buf = this.code.buf;
    buf[p++] = b0;
    buf[p++] = b1;
    buf[p++] = b2;
    for (let i = 0; i < rest.length; i++) buf[p++] = rest[i]!;
    this.code.len = p;
  }

  i32Const(v: number): void {
    this.code.u8(OP_I32_CONST);
    this.code.sleb32(v);
  }

  i64Const(v: bigint): void {
    this.code.u8(OP_I64_CONST);
    this.code.sleb64(v);
  }

  f64Const(v: number): void {
    this.code.u8(OP_F64_CONST);
    this.code.f64(v);
  }

  localGet(idx: number): void {
    this.code.u8(OP_LOCAL_GET);
    this.code.uleb(idx);
  }

  localSet(idx: number): void {
    this.code.u8(OP_LOCAL_SET);
    this.code.uleb(idx);
  }

  localTee(idx: number): void {
    this.code.u8(OP_LOCAL_TEE);
    this.code.uleb(idx);
  }

  call(fnIdx: number): void {
    this.pool.calledFns.add(fnIdx);
    this.code.u8(OP_CALL);
    this.code.uleb(fnIdx);
  }

  pushStrPtrLen(s: string): void {
    const { ptr, len } = this.pool.intern(s);
    this.i32Const(ptr);
    this.i32Const(len);
  }

  emitStrHandle(s: string): void {
    if (this.lm) {
      this.i32Const(this.pool.internLmStr(s));
      return;
    }
    this.pushStrPtrLen(s);
    this.call(FN.str_const);
  }

  emitFuel(cost = 1, isLoop = false): void {
    if (this.activeWithDepth > 0) {
      this.i32Const(cost);
      this.call(FN.fuel_tick);
      return;
    }
    if (this.fuelMetering === "off") return;
    if (this.fuelMetering === "loops" && !isLoop) return;
    // Pure WASM global fuel counter: ZERO JS host calls until fuel actually runs out!
    this.emit(OP_GLOBAL_GET, ...uleb(0));
    this.i32Const(cost);
    this.emit(OP_I32_SUB);
    this.emit(OP_GLOBAL_SET, ...uleb(0));
    this.emit(OP_GLOBAL_GET, ...uleb(0));
    this.i32Const(0);
    this.emit(OP_I32_LE_S);
    this.emit(OP_IF, BLOCK_VOID);
    this.i32Const(0);
    this.call(FN.fuel_tick);
    this.emit(OP_END);
  }

  emitBrTableSwitch(selectorLocal: number, caseBodies: Array<() => void>): void {
    const n = caseBodies.length;
    if (n === 0) return;
    this.emit(OP_BLOCK, BLOCK_VOID);
    for (let i = 0; i < n; i++) this.emit(OP_BLOCK, BLOCK_VOID);
    this.localGet(selectorLocal);
    this.emit(OP_BR_TABLE, ...uleb(n));
    for (let i = 0; i < n; i++) this.emit(...uleb(i));
    this.emit(...uleb(n));

    for (let i = 0; i < n; i++) {
      this.emit(OP_END);
      caseBodies[i]();
      this.emit(OP_BR, ...uleb(n - 1 - i));
    }
    this.emit(OP_END);
  }

  emitStmts(stmts: Stmt[], isTopImplicitMain = false): void {
    const hasLocalDefer = stmts.some((s) => s.kind === "defer");
    if (hasLocalDefer && this.activeDeferList === null) {
      this.emitScopedBlock(stmts, isTopImplicitMain, null);
      return;
    }
    for (let i = 0; i < stmts.length; i++) {
      const st = stmts[i];
      const isLast = i === stmts.length - 1;
      if (this.activeTxErrLocal !== null) {
        this.localGet(this.activeTxErrLocal);
        this.emit(OP_I32_EQZ);
        this.emit(OP_IF, BLOCK_VOID);
      }
      if (isTopImplicitMain && isLast && st.kind === "expr") {
        this.emitExpr(st.expr, false);
        const resLocal = this.allocI32();
        this.localSet(resLocal);
        this.i32Const(this.defaultDoneId);
        this.localGet(resLocal);
        this.call(FN.finish);
      } else {
        this.emitStmt(st);
      }
      if (this.activeTxErrLocal !== null) {
        this.emit(OP_END);
      }
    }
  }

  private emitScopedBlock(stmts: Stmt[], isTopImplicitMain: boolean, resultLocal: number | null): void {
    const prevErr = this.activeTxErrLocal;
    const prevDefers = this.activeDeferList;
    const errLocal = prevErr ?? this.allocI32();
    if (prevErr === null) {
      this.i32Const(0);
      this.localSet(errLocal);
    }
    const defers: Array<{ onErrorOnly: boolean; armedLocal: number; body: Stmt[] }> = [];
    this.activeTxErrLocal = errLocal;
    this.activeDeferList = defers;

    for (let i = 0; i < stmts.length; i++) {
      const st = stmts[i];
      const isLast = i === stmts.length - 1;
      this.localGet(errLocal);
      this.emit(OP_I32_EQZ);
      this.emit(OP_IF, BLOCK_VOID);
      if (resultLocal !== null && isLast && st.kind === "expr") {
        this.emitExpr(st.expr, false);
        this.localSet(resultLocal);
      } else if (isTopImplicitMain && isLast && st.kind === "expr") {
        this.emitExpr(st.expr, false);
        const r = this.allocI32();
        this.localSet(r);
        this.i32Const(this.defaultDoneId);
        this.localGet(r);
        this.call(FN.finish);
      } else {
        this.emitStmt(st);
      }
      this.emit(OP_END);
    }

    // Run armed defers in LIFO order
    this.activeTxErrLocal = null;
    this.activeDeferList = prevDefers;
    for (let i = defers.length - 1; i >= 0; i--) {
      const d = defers[i];
      this.localGet(d.armedLocal);
      this.emit(OP_IF, BLOCK_VOID);
      if (d.onErrorOnly) {
        this.localGet(errLocal);
        this.emit(OP_IF, BLOCK_VOID);
        this.emitStmts(d.body);
        this.emit(OP_END);
      } else {
        this.emitStmts(d.body);
      }
      this.emit(OP_END);
    }
    this.activeTxErrLocal = prevErr;
  }

  emitStmt(stmt: Stmt): void {
    const simdMark = this.simdEmitter.saveScratch();
    try {
      this.emitStmtInner(stmt);
    } finally {
      this.simdEmitter.restoreScratch(simdMark);
    }
  }

  private emitStmtInner(stmt: Stmt): void {
    this.emitFuel(1);
    switch (stmt.kind) {
      case "var": {
        const fSlot = this.f64Locals.get(stmt.decl.name);
        if (fSlot !== undefined) {
          this.emitNumExpr(stmt.decl.init);
          this.localSet(fSlot);
          return;
        }
        const bSlot = this.boolLocals.get(stmt.decl.name);
        if (bSlot !== undefined) {
          this.emitBoolExpr(stmt.decl.init);
          this.localSet(bSlot);
          return;
        }
        const wSlot = this.wasmLocals.get(stmt.decl.name);
        if (wSlot !== undefined) {
          this.emitExpr(stmt.decl.init, false);
          this.localSet(wSlot);
          return;
        }
        this.pushStrPtrLen(stmt.decl.name);
        this.emitExpr(stmt.decl.init, false);
        this.i32Const(1);
        this.call(FN.set_durable);
        return;
      }
      case "assign": {
        const sSlot = this.simdLocals.get(stmt.name);
        if (sSlot && stmt.op === "=") {
          const cs = this.simdEmitter.emitSimdToLocals(stmt.value, sSlot.simdType, sSlot.slots);
          if (cs !== sSlot.slots) {
            for (let k = 0; k < sSlot.slots.length; k++) {
              this.localGet(cs[k]!);
              this.localSet(sSlot.slots[k]!);
            }
          }
          return;
        }
        const fSlot = this.f64Locals.get(stmt.name);
        if (fSlot !== undefined) {
          if (stmt.op === "=") {
            this.emitNumExpr(stmt.value);
            this.localSet(fSlot);
          } else {
            this.localGet(fSlot);
            this.emitNumExpr(stmt.value);
            this.emit(stmt.op === "+=" ? OP_F64_ADD : OP_F64_SUB);
            this.localSet(fSlot);
          }
          return;
        }
        const bSlot = this.boolLocals.get(stmt.name);
        if (bSlot !== undefined && stmt.op === "=") {
          this.emitBoolExpr(stmt.value);
          this.localSet(bSlot);
          return;
        }
        const vpSlot = this.varParamSlots.get(stmt.name);
        if (vpSlot !== undefined) {
          if (stmt.op === "=") {
            this.localGet(vpSlot);
            this.emitExpr(stmt.value, false);
            this.emit(OP_I32_STORE, 0x02, 0x00);
          } else {
            const opCode = stmt.op === "+=" ? BIN_OP_CODES["+"] : BIN_OP_CODES["-"];
            this.localGet(vpSlot);
            this.i32Const(opCode);
            this.localGet(vpSlot);
            this.emit(OP_I32_LOAD, 0x02, 0x00);
            this.emitExpr(stmt.value, false);
            this.call(FN.bin_op);
            this.emit(OP_I32_STORE, 0x02, 0x00);
          }
          return;
        }
        const wSlot = this.wasmLocals.get(stmt.name);
        if (wSlot !== undefined) {
          if (stmt.op === "=") {
            this.emitExpr(stmt.value, false);
            this.localSet(wSlot);
          } else {
            const opCode = stmt.op === "+=" ? BIN_OP_CODES["+"] : BIN_OP_CODES["-"];
            this.i32Const(opCode);
            this.localGet(wSlot);
            this.emitExpr(stmt.value, false);
            this.call(FN.bin_op);
            this.localSet(wSlot);
          }
          return;
        }
        const dtIdx = this.durableTbufGlobals.get(stmt.name);
        if (dtIdx !== undefined && stmt.op === "=") {
          this.emitExpr(stmt.value, false);
          this.emit(OP_GLOBAL_SET, ...uleb(dtIdx));
          return;
        }
        const gIdx = this.numericRootGlobals.get(stmt.name);
        if (gIdx !== undefined) {
          if (stmt.op === "=") {
            this.emitNumExpr(stmt.value);
            this.emit(OP_GLOBAL_SET, ...uleb(gIdx));
          } else {
            this.emit(OP_GLOBAL_GET, ...uleb(gIdx));
            this.emitNumExpr(stmt.value);
            this.emit(stmt.op === "+=" ? OP_F64_ADD : OP_F64_SUB);
            this.emit(OP_GLOBAL_SET, ...uleb(gIdx));
          }
          return;
        }
        if (stmt.op === "=") {
          this.pushStrPtrLen(stmt.name);
          this.emitExpr(stmt.value, false);
          this.call(FN.set_var);
        } else {
          const opCode = stmt.op === "+=" ? BIN_OP_CODES["+"] : BIN_OP_CODES["-"];
          this.pushStrPtrLen(stmt.name);
          this.i32Const(opCode);
          this.pushStrPtrLen(stmt.name);
          this.call(FN.get_var);
          this.emitExpr(stmt.value, false);
          this.call(FN.bin_op);
          this.call(FN.set_var);
        }
        return;
      }
      case "index_assign": {
        if (this.lm) {
          const hKey = stmt.target.kind === "ident" ? stmt.target.name : this.resolveSoaCol(stmt.target)?.key;
          const ht = hKey ? this.hoistedLoopTbufs.get(hKey) : undefined;
          const aff = ht ? this.matchHoistedIterAffine(stmt.index, ht.iterVar) : undefined;
          if (ht && aff && aff.stride === ht.stride && aff.off >= ht.minOff && aff.off <= ht.maxOff && (stmt.op !== "=" || this.isKnownNumeric(stmt.value))) {
            if (ht.elemType === "f64") {
              if (stmt.op === "=") {
                this.localGet(ht.dpLocal); this.emitExprAsI32(stmt.index); this.i32Const(3); this.emit(OP_I32_SHL, OP_I32_ADD);
                this.emitNumExpr(stmt.value);
                this.emit(OP_F64_STORE, 0x00, 0x00);
              } else {
                const addrL = this.allocI32();
                this.localGet(ht.dpLocal); this.emitExprAsI32(stmt.index); this.i32Const(3); this.emit(OP_I32_SHL, OP_I32_ADD);
                this.localTee(addrL);
                this.localGet(addrL); this.emit(OP_F64_LOAD, 0x00, 0x00);
                this.emitNumExpr(stmt.value);
                this.emit(stmt.op === "+=" ? OP_F64_ADD : OP_F64_SUB, OP_F64_STORE, 0x00, 0x00);
              }
            } else if (ht.elemType === "f32") {
              if (stmt.op === "=") {
                this.localGet(ht.dpLocal); this.emitExprAsI32(stmt.index); this.i32Const(2); this.emit(OP_I32_SHL, OP_I32_ADD);
                this.emitNumExpr(stmt.value);
                this.emit(OP_F32_DEMOTE_F64, OP_F32_STORE, 0x00, 0x00);
              } else {
                const addrL = this.allocI32();
                this.localGet(ht.dpLocal); this.emitExprAsI32(stmt.index); this.i32Const(2); this.emit(OP_I32_SHL, OP_I32_ADD);
                this.localTee(addrL);
                this.localGet(addrL); this.emit(OP_F32_LOAD, 0x00, 0x00, OP_F64_PROMOTE_F32);
                this.emitNumExpr(stmt.value);
                this.emit(stmt.op === "+=" ? OP_F64_ADD : OP_F64_SUB, OP_F32_DEMOTE_F64, OP_F32_STORE, 0x00, 0x00);
              }
            } else if (ht.elemType === "u8") {
              if (stmt.op === "=") {
                this.localGet(ht.dpLocal); this.emitExprAsI32(stmt.index); this.emit(OP_I32_ADD);
                this.emitExprAsI32(stmt.value);
                this.emit(OP_I32_STORE8, 0x00, 0x00);
              } else {
                const addrL = this.allocI32();
                this.localGet(ht.dpLocal); this.emitExprAsI32(stmt.index); this.emit(OP_I32_ADD);
                this.localTee(addrL);
                this.localGet(addrL); this.emit(OP_I32_LOAD8_U, 0x00, 0x00);
                this.emitExprAsI32(stmt.value);
                this.emit(stmt.op === "+=" ? OP_I32_ADD : OP_I32_SUB, OP_I32_STORE8, 0x00, 0x00);
              }
            } else {
              if (stmt.op === "=") {
                this.localGet(ht.dpLocal); this.emitExprAsI32(stmt.index); this.i32Const(2); this.emit(OP_I32_SHL, OP_I32_ADD);
                this.emitExprAsI32(stmt.value);
                this.emit(OP_I32_STORE, 0x00, 0x00);
              } else {
                const addrL = this.allocI32();
                this.localGet(ht.dpLocal); this.emitExprAsI32(stmt.index); this.i32Const(2); this.emit(OP_I32_SHL, OP_I32_ADD);
                this.localTee(addrL);
                this.localGet(addrL); this.emit(OP_I32_LOAD, 0x00, 0x00);
                this.emitExprAsI32(stmt.value);
                this.emit(stmt.op === "+=" ? OP_I32_ADD : OP_I32_SUB, OP_I32_STORE, 0x00, 0x00);
              }
            }
            return;
          }
        }
        const objL = this.allocI32();
        this.emitExpr(stmt.target, false);
        this.localSet(objL);
        this.localGet(objL);
        this.i32Const(LM_TAG);
        this.emit(OP_I32_AND);
        this.emit(OP_IF, BLOCK_VOID);
        // Linear-memory typed array (`u8[]`, `i32[]`, `f64[]`, `Struct[]`) fast path
        const idxL = this.allocI32();
        this.emitExprAsI32(stmt.index);
        this.localSet(idxL);
        if (stmt.op === "=") {
          if (this.isKnownNumeric(stmt.value)) {
            this.localGet(objL);
            this.localGet(idxL);
            this.emitNumExpr(stmt.value);
            this.call(this.lm.tbuf_set_f64);
          } else {
            this.localGet(objL);
            this.localGet(idxL);
            this.emitExpr(stmt.value, false);
            this.call(this.lm.tbuf_set_h);
          }
        } else {
          this.localGet(objL);
          this.localGet(idxL);
          this.localGet(objL);
          this.localGet(idxL);
          this.call(this.lm.tbuf_get_f64);
          this.emitNumExpr(stmt.value);
          this.emit(stmt.op === "+=" ? OP_F64_ADD : OP_F64_SUB);
          this.call(this.lm.tbuf_set_f64);
        }
        this.emit(OP_ELSE);
        // Host record (`{}`), `Map`, or list (`[]`) index/member assignment (supports `=`, `+=`, `-=`, and nested paths!)
        const keyL = this.allocI32();
        const resL = this.allocI32();
        this.emitExpr(stmt.index, false);
        this.localSet(keyL);
        this.localGet(objL);
        this.localGet(keyL);
        if (stmt.op === "=") {
          this.emitExpr(stmt.value, false);
        } else {
          this.localGet(objL);
          this.localGet(keyL);
          this.call(FN.get_index);
          this.call(FN.unbox_f64);
          this.emitNumExpr(stmt.value);
          this.emit(stmt.op === "+=" ? OP_F64_ADD : OP_F64_SUB);
          this.call(FN.box_f64);
        }
        this.call(FN.rec_set_dyn);
        this.localSet(resL);

        const storeBack = (target: Expr, valLocal: number) => {
          if (target.kind === "ident") {
            const vpSlot = this.varParamSlots.get(target.name);
            if (vpSlot !== undefined) {
              this.localGet(vpSlot);
              this.localGet(valLocal);
              this.emit(OP_I32_STORE, 0x02, 0x00);
              return;
            }
            const wSlot = this.wasmLocals.get(target.name);
            if (wSlot !== undefined) {
              this.localGet(valLocal);
              this.localSet(wSlot);
              return;
            }
            this.pushStrPtrLen(target.name);
            this.localGet(valLocal);
            this.call(FN.set_var);
            return;
          }
          if (target.kind === "index" || target.kind === "prop") {
            const parentL = this.allocI32();
            const parentKeyL = this.allocI32();
            const nextResL = this.allocI32();
            this.emitExpr(target.object, false);
            this.localSet(parentL);
            if (target.kind === "index") {
              this.emitExpr(target.index, false);
            } else {
              this.pushStrPtrLen(target.prop);
              this.call(FN.str_const);
            }
            this.localSet(parentKeyL);
            this.localGet(parentL);
            this.localGet(parentKeyL);
            this.localGet(valLocal);
            this.call(FN.rec_set_dyn);
            this.localSet(nextResL);
            storeBack(target.object, nextResL);
          }
        };
        storeBack(stmt.target, resL);
        this.emit(OP_END);
        return;
      }
      case "emit": {
        const argsLocal = this.allocI32();
        this.call(FN.list_new);
        this.localSet(argsLocal);
        for (const a of stmt.args) {
          this.localGet(argsLocal);
          this.emitExpr(a, false);
          this.call(FN.list_push);
          this.emit(OP_DROP);
        }
        this.pushStrPtrLen(stmt.port);
        this.localGet(argsLocal);
        this.call(FN.emit_event);
        return;
      }
      case "postpone": {
        this.call(FN.postpone_event);
        if (this.returnsI32) this.i32Const(1);
        this.emit(OP_RETURN);
        return;
      }
      case "assert":
        // Inline `assert` statements only run in `test` blocks (stripped from production .wasm)
        return;
      case "struct_inv_check": {
        if (this.pool.execMode === "raw") return;
        this.emitBoolExpr(stmt.cond);
        this.emit(OP_I32_EQZ);
        this.emit(OP_IF, BLOCK_VOID);
        const errArgs = this.allocI32();
        this.call(FN.list_new);
        this.localSet(errArgs);
        this.localGet(errArgs);
        this.emitStrHandle(stmt.structName);
        this.call(FN.list_push);
        this.emit(OP_DROP);
        this.localGet(errArgs);
        this.i32Const(stmt.index + 1);
        this.call(FN.box_i32);
        this.call(FN.list_push);
        this.emit(OP_DROP);
        this.pushStrPtrLen("builtin");
        this.pushStrPtrLen("struct_inv_fail");
        this.localGet(errArgs);
        this.i32Const(0);
        this.call(FN.call_host);
        this.emit(OP_DROP);
        this.emit(OP_END);
        return;
      }
      case "defer": {
        if (this.activeDeferList) {
          const armedLocal = this.allocI32();
          this.i32Const(1);
          this.localSet(armedLocal);
          this.activeDeferList.push({ onErrorOnly: stmt.onErrorOnly, armedLocal, body: stmt.body });
        }
        return;
      }
      case "commit":
        this.call(FN.tx_commit);
        return;
      case "rollback": {
        if (stmt.reason) this.emitExpr(stmt.reason, false);
        else this.i32Const(0);
        this.call(FN.tx_rollback);
        if (this.activeTxErrLocal !== null) {
          this.i32Const(1);
          this.localSet(this.activeTxErrLocal);
        }
        return;
      }
      case "transition": {
        const targetId = this.checked.stateIds.get(stmt.target.state)!;
        const argsLocal = this.allocI32();
        this.call(FN.list_new);
        this.localSet(argsLocal);
        for (const arg of stmt.target.args) {
          this.localGet(argsLocal);
          this.emitExpr(arg, false);
          this.call(FN.list_push);
          this.emit(OP_DROP);
        }
        for (let d = 0; d < this.activeWithDepth; d++) this.call(FN.within_pop);
        this.i32Const(targetId);
        this.localGet(argsLocal);
        this.call(FN.transition);
        if (this.returnsI32) this.i32Const(1);
        this.emit(OP_RETURN);
        return;
      }
      case "return": {
        if (this.inUserFn) {
          if (this.currentFnRetAbi.startsWith("simd:")) {
            const rs = this.currentFnRetAbi.slice(5);
            const rinfo = getSimdTypeInfo(rs)!;
            const cs = stmt.value ? this.simdEmitter.emitSimdToLocals(stmt.value, rs) : [];
            for (let d = 0; d < this.activeWithDepth; d++) this.call(FN.within_pop);
            if (this.pushedHostFrame) this.call(FN.pop_frame);
            if (cs.length > 0) {
              for (const c of cs) this.localGet(c);
            } else {
              for (let k = 0; k < rinfo.k128; k++) this.v128Zero();
            }
            this.emit(OP_RETURN);
            return;
          }
          if (this.currentFnRetAbi === "num") {
            const retLocal = this.allocF64();
            if (stmt.value) this.emitNumExpr(stmt.value);
            else this.f64Const(0);
            this.localSet(retLocal);
            for (let d = 0; d < this.activeWithDepth; d++) this.call(FN.within_pop);
            if (this.pushedHostFrame) this.call(FN.pop_frame);
            this.localGet(retLocal);
            this.emit(OP_RETURN);
            return;
          }
          if (this.currentFnRetAbi === "bool") {
            const retLocal = this.allocI32();
            if (stmt.value) this.emitBoolExpr(stmt.value);
            else this.i32Const(0);
            this.localSet(retLocal);
            for (let d = 0; d < this.activeWithDepth; d++) this.call(FN.within_pop);
            if (this.pushedHostFrame) this.call(FN.pop_frame);
            this.localGet(retLocal);
            this.emit(OP_RETURN);
            return;
          }
          const retLocal = this.allocI32();
          if (stmt.value) this.emitExpr(stmt.value, false);
          else this.i32Const(0);
          this.localSet(retLocal);
          for (let d = 0; d < this.activeWithDepth; d++) this.call(FN.within_pop);
          if (this.pushedHostFrame) this.call(FN.pop_frame);
          this.localGet(retLocal);
          this.emit(OP_RETURN);
          return;
        }
        const retValLocal = this.allocI32();
        if (stmt.value) this.emitExpr(stmt.value, false);
        else this.i32Const(0);
        this.localSet(retValLocal);
        for (let d = 0; d < this.activeWithDepth; d++) this.call(FN.within_pop);
        this.i32Const(this.defaultDoneId);
        this.localGet(retValLocal);
        this.call(FN.finish);
        if (this.returnsI32) this.i32Const(1);
        this.emit(OP_RETURN);
        return;
      }
      case "if": {
        this.emitBoolExpr(stmt.cond);
        this.emit(OP_IF, BLOCK_VOID);
        this.emitStmts(stmt.thenBranch);
        if (stmt.elseBranch.length > 0) {
          this.emit(OP_ELSE);
          this.emitStmts(stmt.elseBranch);
        }
        this.emit(OP_END);
        return;
      }
      case "break": {
        if (this.loopBreakDepths.length > 0) {
          const target = this.loopBreakDepths[this.loopBreakDepths.length - 1]!;
          const rel = this.blockDepth - target;
          this.emit(OP_BR, ...uleb(rel));
        }
        return;
      }
      case "continue": {
        if (this.loopContinueDepths.length > 0) {
          const target = this.loopContinueDepths[this.loopContinueDepths.length - 1]!;
          const rel = this.blockDepth - target;
          this.emit(OP_BR, ...uleb(rel));
        }
        return;
      }
      case "for": {
        // Optimization #1: Lazy pure-WASM i32 counter loop for `for i in start..end` (ZERO array allocation!)
        if (stmt.iterable.kind === "range") {
          const idxLocal = this.allocI32();
          const endLocal = this.allocI32();
          this.emitExprAsI32(stmt.iterable.start);
          this.localSet(idxLocal);
          this.emitExprAsI32(stmt.iterable.end);
          this.localSet(endLocal);
          const needsVar = stmt.iterVar !== "_" && this.stmtUsesIdent(stmt.body, stmt.iterVar);
          const fSlot = this.f64Locals.get(stmt.iterVar);
          const wSlot = this.wasmLocals.get(stmt.iterVar);

          // Bet 133 + Bet 169: Loop-invariant affine typed-array & `soa Struct[]` column `(dp, len)` hoisting in Safe WASM!
          const EK_MAP: Record<string, number> = { u8: 0, u32: 4, i32: 5, f32: 8, f64: 9 };
          const hoistArrays: Array<{ key: string; targetExpr: Expr; rootName: string; elemType: string; ek: number; stride: number; minOff: number; maxOff: number }> = [];
          const hoistStrs: string[] = [];
          let iterUntainted = false;
          if (this.lm && stmt.iterVar !== "_" && this.hoistedLoopTbufs.size === 0) {
            const cands = new Map<string, { targetExpr: Expr; rootName: string; elemType: string; ek: number; stride: number; minOff: number; maxOff: number }>();
            const strCands = new Set<string>();
            const tainted = new Set<string>();
            let hasNested = false;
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
                  const dirElem = aff && ex.object.kind === "ident" ? this.localNumArrayElem.get(ex.object.name) : undefined;
                  const soaCol = aff && ex.object.kind === "prop" ? this.resolveSoaCol(ex.object) : undefined;
                  if (aff && dirElem && ex.object.kind === "ident") {
                    rec(ex.object.name, ex.object, ex.object.name, dirElem, aff.stride, aff.off);
                  } else if (aff && soaCol && soaCol.soaVar) {
                    rec(soaCol.key, ex.object, soaCol.soaVar, soaCol.elemType, aff.stride, aff.off);
                  } else {
                    scanE(ex.object, inArg);
                  }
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
                  } else if (ex.callee.kind === "prop" && ["and", "or", "xor", "not", "u", "band", "bor", "bxor", "bnot", "shl", "shr", "rotl", "rotr", "popcnt", "clz", "ctz", "bswap"].includes(ex.callee.prop)) {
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
                  const dirElem = aff && st.target.kind === "ident" ? this.localNumArrayElem.get(st.target.name) : undefined;
                  const soaCol = aff && st.target.kind === "prop" ? this.resolveSoaCol(st.target) : undefined;
                  if (aff && dirElem && st.target.kind === "ident") {
                    rec(st.target.name, st.target, st.target.name, dirElem, aff.stride, aff.off);
                  } else if (aff && soaCol && soaCol.soaVar) {
                    rec(soaCol.key, st.target, soaCol.soaVar, soaCol.elemType, aff.stride, aff.off);
                  } else if (st.target.kind === "ident") {
                    tainted.add(st.target.name);
                  } else if (st.target.kind === "prop" && st.target.object.kind === "ident") {
                    tainted.add(st.target.object.name);
                  }
                  scanE(st.index, false); scanE(st.value, false);
                } else if (st.kind === "var") { tainted.add(st.decl.name); if (st.decl.init) scanE(st.decl.init, false); }
                else if (st.kind === "if") { scanE(st.cond, false); scanS(st.thenBranch); scanS(st.elseBranch); }
                else if (st.kind === "return" && st.value) scanE(st.value, false);
                else if (st.kind === "expr") scanE(st.expr, false);
              }
            };
            scanS(stmt.body);
            if (!hasNested && !tainted.has(stmt.iterVar)) {
              iterUntainted = true;
              for (const [key, info] of cands) {
                if (!tainted.has(info.rootName) && hoistArrays.length < 8) hoistArrays.push({ key, ...info });
              }
              for (const sn of strCands) {
                if (!tainted.has(sn) && !cands.has(sn) && hoistStrs.length < 4) hoistStrs.push(sn);
              }
            }
          }

          const emitRangeLoopBody = () => {
            this.emit(OP_BLOCK, BLOCK_VOID);
            const breakTarget = this.blockDepth;
            this.emit(OP_LOOP, BLOCK_VOID);
            this.localGet(idxLocal);
            this.localGet(endLocal);
            this.emit(stmt.iterable.inclusive ? OP_I32_GT_S : OP_I32_GE_S);
            this.emit(OP_BR_IF, ...uleb(1));

            this.emitFuel(1, true);
            if (needsVar) {
              if (fSlot !== undefined) {
                this.localGet(idxLocal);
                this.emit(OP_F64_CONVERT_I32_S);
                this.localSet(fSlot);
              } else if (wSlot !== undefined) {
                this.localGet(idxLocal);
                this.call(FN.box_i32);
                this.localSet(wSlot);
              } else {
                this.pushStrPtrLen(stmt.iterVar);
                this.localGet(idxLocal);
                this.call(FN.box_i32);
                this.call(FN.set_local);
              }
            }

            this.emit(OP_BLOCK, BLOCK_VOID);
            const continueTarget = this.blockDepth;
            this.loopBreakDepths.push(breakTarget);
            this.loopContinueDepths.push(continueTarget);
            this.emitStmts(stmt.body);
            this.loopContinueDepths.pop();
            this.loopBreakDepths.pop();
            this.emit(OP_END);

            this.localGet(idxLocal);
            this.i32Const(1);
            this.emit(OP_I32_ADD);
            this.localSet(idxLocal);
            this.emit(OP_BR, ...uleb(0));
            this.emit(OP_END);
            this.emit(OP_END);
          };

          if ((hoistArrays.length > 0 || hoistStrs.length > 0) && this.lm) {
            const okLocal = this.allocI32();
            let minStartReq = 0;
            for (const ha of hoistArrays) {
              if (ha.minOff < 0) {
                const req = Math.ceil(-ha.minOff / ha.stride);
                if (req > minStartReq) minStartReq = req;
              }
            }
            this.localGet(idxLocal); this.i32Const(minStartReq); this.emit(OP_I32_GE_S); this.localSet(okLocal);
            const dpLocals: number[] = [];
            for (const ha of hoistArrays) {
              const dpL = this.allocI32();
              dpLocals.push(dpL);
              this.localGet(okLocal);
              this.emit(OP_IF, BLOCK_VOID);
              const hL = this.allocI32();
              const pL = this.allocI32();
              this.emitExpr(ha.targetExpr, false);
              this.localTee(hL);
              this.i32Const(LM_TAG); this.emit(OP_I32_AND);
              this.emit(OP_IF, BLOCK_VOID);
              this.localGet(hL); this.i32Const(LM_PTR_MASK); this.emit(OP_I32_AND); this.localTee(pL);
              this.emit(OP_I32_LOAD, 0x00, 0x00); this.i32Const(1); this.emit(OP_I32_EQ);
              this.localGet(pL); this.emit(OP_I32_LOAD, 0x00, 0x0c); this.i32Const(ha.ek); this.emit(OP_I32_EQ);
              this.emit(OP_I32_AND);
              this.emit(OP_IF, BLOCK_VOID);
              this.localGet(pL); this.emit(OP_I32_LOAD, 0x00, 0x10); this.localSet(dpL);
              if (ha.stride === 1) {
                this.localGet(endLocal);
                this.localGet(pL); this.emit(OP_I32_LOAD, 0x00, 0x04);
                if (ha.maxOff > 0) { this.i32Const(ha.maxOff); this.emit(OP_I32_SUB); }
                this.emit(stmt.iterable.inclusive ? OP_I32_LT_S : OP_I32_LE_S);
              } else {
                this.localGet(endLocal); this.emit(0xac); // i64.extend_i32_s
                if (!stmt.iterable.inclusive) { this.i64Const(1n); this.emit(0x7d); } // i64.sub
                this.i64Const(BigInt(ha.stride)); this.emit(0x7e); // i64.mul
                if (ha.maxOff !== 0) { this.i64Const(BigInt(ha.maxOff)); this.emit(0x7c); } // i64.add
                this.localGet(pL); this.emit(OP_I32_LOAD, 0x00, 0x04); this.emit(0xad); // i64.extend_i32_u
                this.emit(0x53); // i64.lt_s
              }
              this.localSet(okLocal);
              this.emit(OP_ELSE);
              this.i32Const(0); this.localSet(okLocal);
              this.emit(OP_END);
              this.emit(OP_ELSE);
              this.i32Const(0); this.localSet(okLocal);
              this.emit(OP_END);
              this.emit(OP_END);
            }
            const strDpLocals: number[] = [];
            for (const sn of hoistStrs) {
              const dpL = this.allocI32();
              strDpLocals.push(dpL);
              this.localGet(okLocal);
              this.emit(OP_IF, BLOCK_VOID);
              const hL = this.allocI32();
              const pL = this.allocI32();
              this.emitExpr({ kind: "ident", name: sn, span: stmt.span }, false);
              this.localTee(hL);
              this.i32Const(LM_TAG); this.emit(OP_I32_AND);
              this.emit(OP_IF, BLOCK_VOID);
              this.localGet(hL); this.i32Const(LM_PTR_MASK); this.emit(OP_I32_AND); this.localTee(pL);
              this.emit(OP_I32_LOAD, 0x00, 0x00); this.i32Const(5); this.emit(OP_I32_EQ);
              this.emit(OP_IF, BLOCK_VOID);
              this.localGet(pL); this.emit(OP_I32_LOAD, 0x00, 0x08); this.localSet(dpL);
              this.localGet(endLocal);
              this.localGet(pL); this.emit(OP_I32_LOAD, 0x00, 0x04);
              this.emit(stmt.iterable.inclusive ? OP_I32_LT_S : OP_I32_LE_S);
              this.localSet(okLocal);
              this.emit(OP_ELSE);
              this.i32Const(0); this.localSet(okLocal);
              this.emit(OP_END);
              this.emit(OP_ELSE);
              this.i32Const(0); this.localSet(okLocal);
              this.emit(OP_END);
              this.emit(OP_END);
            }
            this.localGet(okLocal);
            this.emit(OP_IF, BLOCK_VOID);
            for (let hi = 0; hi < hoistArrays.length; hi++) {
              const ha = hoistArrays[hi]!;
              this.hoistedLoopTbufs.set(ha.key, { dpLocal: dpLocals[hi]!, elemType: ha.elemType, iterVar: stmt.iterVar, stride: ha.stride, minOff: ha.minOff, maxOff: ha.maxOff });
            }
            for (let si = 0; si < hoistStrs.length; si++) {
              this.hoistedLoopTbufs.set(`__str_${hoistStrs[si]!}`, { dpLocal: strDpLocals[si]!, elemType: "u8", iterVar: stmt.iterVar, stride: 1, minOff: 0, maxOff: 0 });
            }
            if (iterUntainted) this.hoistedLoopIterI32.set(stmt.iterVar, idxLocal);

            // Bet 146 + Bet 152: Safe-WASM v128 SIMD Auto-Vectorizer for hoisted unit-stride loops (T[], LmStr.byte, & soa Struct[]!)
            // Preserves 100% deterministic fuel metering (deducts v128 trip count upfront if global[0] > vTrips,
            // else falls through to scalar emitRangeLoopBody() so fuel traps at the exact iteration!).
            if (this.activeWithDepth === 0 && stmt.body.length >= 1 && stmt.body.length <= 4) {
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
              const matchUnit = (ex: Expr): { key: string; dpLocal: number; elemType: string } | null => {
                if (ex.kind === "index" && ex.index.kind === "ident" && ex.index.name === stmt.iterVar) {
                  const k = resolveArrKey(ex.object);
                  const ht = k ? this.hoistedLoopTbufs.get(k) : undefined;
                  if (ht && ht.stride === 1 && ht.minOff <= 0 && ht.maxOff >= 0) {
                    return { key: k!, dpLocal: ht.dpLocal, elemType: ht.elemType };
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
                  const sk = `__str_${ex.callee.object.name}`;
                  const ht = this.hoistedLoopTbufs.get(sk);
                  if (ht && ht.elemType === "u8" && ht.stride === 1) {
                    return { key: sk, dpLocal: ht.dpLocal, elemType: "u8" };
                  }
                }
                return null;
              };
              const makeEndExcl = (): number => {
                const ee = this.allocI32();
                this.localGet(endLocal);
                if (stmt.iterable.inclusive) { this.i32Const(1); this.emit(OP_I32_ADD); }
                this.localSet(ee);
                return ee;
              };
              const withFuelGuard = (step: number, ee: number, emitBody: () => void) => {
                if (this.fuelMetering === "off") {
                  emitBody();
                  return;
                }
                const vt = this.allocI32();
                this.localGet(ee); this.localGet(idxLocal); this.emit(OP_I32_SUB);
                this.i32Const(~(step - 1)); this.emit(OP_I32_AND); this.localTee(vt);
                this.i32Const(0); this.emit(OP_I32_GT_S);
                this.emit(OP_GLOBAL_GET, ...uleb(0)); this.localGet(vt); this.emit(OP_I32_GT_S);
                this.emit(OP_I32_AND);
                this.emit(OP_IF, BLOCK_VOID);
                this.emit(OP_GLOBAL_GET, ...uleb(0)); this.localGet(vt); this.emit(OP_I32_SUB);
                this.emit(OP_GLOBAL_SET, ...uleb(0));
                emitBody();
                this.emit(OP_END);
              };

              const emitSafeV128 = () => {
                // Pattern 0: Multi-statement (1..4) f64[] / f32[] / soa Struct[] SAXPY, elementwise, & scalar affine fusion!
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
                  // SAXPY: y[i] = y[i] + c * x[i] or y[i] += c * x[i]
                  let mulE: Expr | null = null;
                  if (st.op === "+=" && st.value.kind === "binary" && st.value.op === "*") mulE = st.value;
                  else if (st.op === "=" && st.value.kind === "binary" && st.value.op === "+") {
                    const ml = matchUnit(st.value.left);
                    const mr = matchUnit(st.value.right);
                    if (ml && ml.key === dk && st.value.right.kind === "binary" && st.value.right.op === "*") mulE = st.value.right;
                    else if (mr && mr.key === dk && st.value.left.kind === "binary" && st.value.left.op === "*") mulE = st.value.left;
                  }
                  if (mulE && mulE.kind === "binary") {
                    const mxL = matchUnit(mulE.left);
                    const mxR = matchUnit(mulE.right);
                    const mx = mxL?.elemType === fltTy && !exprUsesIter(mulE.right) ? mxL : mxR?.elemType === fltTy && !exprUsesIter(mulE.left) ? mxR : null;
                    const cE = mx === mxL ? mulE.right : mulE.left;
                    if (mx && !exprUsesIter(cE) && this.isKnownNumeric(cE)) {
                      matched = { kind: "saxpy", dstKey: dk!, dstDp: dht.dpLocal, xKey: mx.key, xDp: mx.dpLocal, cExpr: cE };
                    }
                  }
                  if (!matched && st.op === "=" && st.value.kind === "binary" && (st.value.op === "+" || st.value.op === "-" || st.value.op === "*" || st.value.op === "/")) {
                    const ma = matchUnit(st.value.left);
                    const mb = matchUnit(st.value.right);
                    const baseOp = fltTy === "f64" ? 0xf0 : 0xe4;
                    const simdOp = st.value.op === "+" ? baseOp : st.value.op === "-" ? baseOp + 1 : st.value.op === "*" ? baseOp + 2 : baseOp + 3;
                    if (ma && mb && ma.elemType === fltTy && mb.elemType === fltTy) {
                      matched = {
                        kind: "bin", dstKey: dk!, dstDp: dht.dpLocal,
                        aKey: ma.key, aDp: ma.dpLocal, bKey: mb.key, bDp: mb.dpLocal,
                        simdOp,
                      };
                    } else if (ma && !mb && ma.elemType === fltTy && !exprUsesIter(st.value.right) && this.isKnownNumeric(st.value.right)) {
                      matched = { kind: "scale", dstKey: dk!, dstDp: dht.dpLocal, aKey: ma.key, aDp: ma.dpLocal, cExpr: st.value.right, simdOp, rev: false };
                    } else if (mb && !ma && mb.elemType === fltTy && !exprUsesIter(st.value.left) && this.isKnownNumeric(st.value.left)) {
                      matched = { kind: "scale", dstKey: dk!, dstDp: dht.dpLocal, aKey: mb.key, aDp: mb.dpLocal, cExpr: st.value.left, simdOp, rev: true };
                    }
                  }
                  if (!matched) { allFltOps = false; break; }
                  fltOps.push(matched);
                }
                if (allFltOps && fltOps.length > 0 && fltTy !== null) {
                  // Ensure no cross-statement WAR/RAW hazard between distinct statements
                  const prevWrites = new Set<string>();
                  let hazard = false;
                  for (const op of fltOps) {
                    const reads = op.kind === "saxpy" ? [op.xKey] : op.kind === "scale" ? [op.aKey] : [op.aKey, op.bKey];
                    for (const rk of reads) if (prevWrites.has(rk)) hazard = true;
                    if (prevWrites.has(op.dstKey)) hazard = true;
                    prevWrites.add(op.dstKey);
                  }
                  if (!hazard) {
                    const isF32 = fltTy === "f32";
                    const sh = isF32 ? 2 : 3;
                    const step = isF32 ? 8 : 4;
                    const mulOp = isF32 ? 0xe6 : 0xf2;
                    const addOp = isF32 ? 0xe4 : 0xf0;
                    const ee = makeEndExcl();
                    withFuelGuard(step, ee, () => {
                      const ptrs = new Map<string, number>();
                      const getPtr = (k: string, dpL: number): number => {
                        let p = ptrs.get(k);
                        if (p === undefined) {
                          p = this.allocI32();
                          this.localGet(dpL); this.localGet(idxLocal); this.i32Const(sh); this.emit(OP_I32_SHL, OP_I32_ADD); this.localSet(p);
                          ptrs.set(k, p);
                        }
                        return p;
                      };
                      const cVecs: number[] = [];
                      for (const op of fltOps) {
                        getPtr(op.dstKey, op.dstDp);
                        if (op.kind === "saxpy") {
                          getPtr(op.xKey, op.xDp);
                          const vc = this.allocV128();
                          this.emitNumExpr(op.cExpr);
                          if (isF32) { this.emit(OP_F32_DEMOTE_F64); this.simd(0x13); } else { this.simd(0x14); }
                          this.localSet(vc);
                          cVecs.push(vc);
                        } else if (op.kind === "scale") {
                          getPtr(op.aKey, op.aDp);
                          const vc = this.allocV128();
                          this.emitNumExpr(op.cExpr);
                          if (isF32) { this.emit(OP_F32_DEMOTE_F64); this.simd(0x13); } else { this.simd(0x14); }
                          this.localSet(vc);
                          cVecs.push(vc);
                        } else {
                          getPtr(op.aKey, op.aDp);
                          getPtr(op.bKey, op.bDp);
                          cVecs.push(-1);
                        }
                      }
                      this.emit(OP_LOOP, BLOCK_VOID);
                      this.localGet(idxLocal); this.i32Const(step); this.emit(OP_I32_ADD); this.localGet(ee); this.emit(OP_I32_LE_S);
                      this.emit(OP_IF, BLOCK_VOID);
                      for (let oi = 0; oi < fltOps.length; oi++) {
                        const op = fltOps[oi]!;
                        const pD = ptrs.get(op.dstKey)!;
                        if (op.kind === "saxpy") {
                          const pX = ptrs.get(op.xKey)!;
                          const vc = cVecs[oi]!;
                          this.localGet(pD); this.localGet(pD); this.v128Load(0); this.localGet(vc); this.localGet(pX); this.v128Load(0); this.simd(mulOp); this.simd(addOp); this.v128Store(0);
                          this.localGet(pD); this.localGet(pD); this.v128Load(16); this.localGet(vc); this.localGet(pX); this.v128Load(16); this.simd(mulOp); this.simd(addOp); this.v128Store(16);
                        } else if (op.kind === "scale") {
                          const pA = ptrs.get(op.aKey)!;
                          const vc = cVecs[oi]!;
                          if (op.rev) {
                            this.localGet(pD); this.localGet(vc); this.localGet(pA); this.v128Load(0); this.simd(op.simdOp); this.v128Store(0);
                            this.localGet(pD); this.localGet(vc); this.localGet(pA); this.v128Load(16); this.simd(op.simdOp); this.v128Store(16);
                          } else {
                            this.localGet(pD); this.localGet(pA); this.v128Load(0); this.localGet(vc); this.simd(op.simdOp); this.v128Store(0);
                            this.localGet(pD); this.localGet(pA); this.v128Load(16); this.localGet(vc); this.simd(op.simdOp); this.v128Store(16);
                          }
                        } else {
                          const pA = ptrs.get(op.aKey)!;
                          const pB = ptrs.get(op.bKey)!;
                          this.localGet(pD); this.localGet(pA); this.v128Load(0); this.localGet(pB); this.v128Load(0); this.simd(op.simdOp); this.v128Store(0);
                          this.localGet(pD); this.localGet(pA); this.v128Load(16); this.localGet(pB); this.v128Load(16); this.simd(op.simdOp); this.v128Store(16);
                        }
                      }
                      for (const p of ptrs.values()) {
                        this.localGet(p); this.i32Const(32); this.emit(OP_I32_ADD); this.localSet(p);
                      }
                      this.localGet(idxLocal); this.i32Const(step); this.emit(OP_I32_ADD); this.localSet(idxLocal);
                      this.emit(OP_BR, ...uleb(1));
                      this.emit(OP_END);
                      this.emit(OP_END);
                    });
                    return;
                  }
                }
                if (stmt.body.length !== 1) return;
                const b0 = stmt.body[0]!;
                // Pattern 1: Assign reductions (`s += a[i] * b[i]`, `s += a[i]` on f64[] or u8[])
                if (b0.kind === "assign") {
                  const fSlot = this.f64Locals.get(b0.name);
                  let rhs: Expr | null = null;
                  if (b0.op === "+=") rhs = b0.value;
                  else if (b0.op === "=" && b0.value.kind === "binary" && b0.value.op === "+") {
                    if (b0.value.left.kind === "ident" && b0.value.left.name === b0.name) rhs = b0.value.right;
                    else if (b0.value.right.kind === "ident" && b0.value.right.name === b0.name) rhs = b0.value.left;
                  }
                  if (fSlot !== undefined && rhs && rhs.kind === "binary" && rhs.op === "*") {
                    const ma = matchUnit(rhs.left);
                    const mb = matchUnit(rhs.right);
                    if (ma && mb && ma.elemType === "f64" && mb.elemType === "f64") {
                      const ee = makeEndExcl();
                      withFuelGuard(4, ee, () => {
                        const acc0 = this.allocV128();
                        const acc1 = this.allocV128();
                        const pA = this.allocI32();
                        const pB = this.allocI32();
                        const sumV = this.allocV128();
                        this.v128Zero(); this.localSet(acc0);
                        this.v128Zero(); this.localSet(acc1);
                        this.localGet(ma.dpLocal); this.localGet(idxLocal); this.i32Const(3); this.emit(OP_I32_SHL, OP_I32_ADD); this.localSet(pA);
                        this.localGet(mb.dpLocal); this.localGet(idxLocal); this.i32Const(3); this.emit(OP_I32_SHL, OP_I32_ADD); this.localSet(pB);
                        this.emit(OP_LOOP, BLOCK_VOID);
                        this.localGet(idxLocal); this.i32Const(4); this.emit(OP_I32_ADD); this.localGet(ee); this.emit(OP_I32_LE_S);
                        this.emit(OP_IF, BLOCK_VOID);
                        this.localGet(acc0); this.localGet(pA); this.v128Load(0); this.localGet(pB); this.v128Load(0); this.simd(0xf2); this.simd(0xf0); this.localSet(acc0);
                        this.localGet(acc1); this.localGet(pA); this.v128Load(16); this.localGet(pB); this.v128Load(16); this.simd(0xf2); this.simd(0xf0); this.localSet(acc1);
                        this.localGet(pA); this.i32Const(32); this.emit(OP_I32_ADD); this.localSet(pA);
                        this.localGet(pB); this.i32Const(32); this.emit(OP_I32_ADD); this.localSet(pB);
                        this.localGet(idxLocal); this.i32Const(4); this.emit(OP_I32_ADD); this.localSet(idxLocal);
                        this.emit(OP_BR, ...uleb(1));
                        this.emit(OP_END);
                        this.emit(OP_END);
                        this.localGet(acc0); this.localGet(acc1); this.simd(0xf0); this.localSet(sumV);
                        this.localGet(fSlot);
                        this.localGet(sumV); this.simdLane(0x21, 0);
                        this.localGet(sumV); this.simdLane(0x21, 1);
                        this.emit(OP_F64_ADD, OP_F64_ADD);
                        this.localSet(fSlot);
                      });
                      return;
                    }
                    // 1a-f32 (Bet 169): f32[] dot product `s += a[i] * b[i]` promoted to f64x2 (8 floats/iter, full f64 precision!)
                    if (ma && mb && ma.elemType === "f32" && mb.elemType === "f32") {
                      const ee = makeEndExcl();
                      const hiShuf = [8,9,10,11,12,13,14,15, 8,9,10,11,12,13,14,15];
                      withFuelGuard(8, ee, () => {
                        const acc0 = this.allocV128();
                        const acc1 = this.allocV128();
                        const va = this.allocV128();
                        const vb = this.allocV128();
                        const pA = this.allocI32();
                        const pB = this.allocI32();
                        const sumV = this.allocV128();
                        this.v128Zero(); this.localSet(acc0);
                        this.v128Zero(); this.localSet(acc1);
                        this.localGet(ma.dpLocal); this.localGet(idxLocal); this.i32Const(2); this.emit(OP_I32_SHL, OP_I32_ADD); this.localSet(pA);
                        this.localGet(mb.dpLocal); this.localGet(idxLocal); this.i32Const(2); this.emit(OP_I32_SHL, OP_I32_ADD); this.localSet(pB);
                        this.emit(OP_LOOP, BLOCK_VOID);
                        this.localGet(idxLocal); this.i32Const(8); this.emit(OP_I32_ADD); this.localGet(ee); this.emit(OP_I32_LE_S);
                        this.emit(OP_IF, BLOCK_VOID);
                        // First 4 floats (lanes 0..3)
                        this.localGet(pA); this.v128Load(0); this.localSet(va);
                        this.localGet(pB); this.v128Load(0); this.localSet(vb);
                        this.localGet(acc0); this.localGet(va); this.simd(0x5f); this.localGet(vb); this.simd(0x5f); this.simd(0xf2); this.simd(0xf0); this.localSet(acc0);
                        this.localGet(acc1); this.localGet(va); this.localGet(va); this.simdShuffle(hiShuf); this.simd(0x5f);
                        this.localGet(vb); this.localGet(vb); this.simdShuffle(hiShuf); this.simd(0x5f); this.simd(0xf2); this.simd(0xf0); this.localSet(acc1);
                        // Next 4 floats (lanes 4..7)
                        this.localGet(pA); this.v128Load(16); this.localSet(va);
                        this.localGet(pB); this.v128Load(16); this.localSet(vb);
                        this.localGet(acc0); this.localGet(va); this.simd(0x5f); this.localGet(vb); this.simd(0x5f); this.simd(0xf2); this.simd(0xf0); this.localSet(acc0);
                        this.localGet(acc1); this.localGet(va); this.localGet(va); this.simdShuffle(hiShuf); this.simd(0x5f);
                        this.localGet(vb); this.localGet(vb); this.simdShuffle(hiShuf); this.simd(0x5f); this.simd(0xf2); this.simd(0xf0); this.localSet(acc1);
                        this.localGet(pA); this.i32Const(32); this.emit(OP_I32_ADD); this.localSet(pA);
                        this.localGet(pB); this.i32Const(32); this.emit(OP_I32_ADD); this.localSet(pB);
                        this.localGet(idxLocal); this.i32Const(8); this.emit(OP_I32_ADD); this.localSet(idxLocal);
                        this.emit(OP_BR, ...uleb(1));
                        this.emit(OP_END);
                        this.emit(OP_END);
                        this.localGet(acc0); this.localGet(acc1); this.simd(0xf0); this.localSet(sumV);
                        this.localGet(fSlot);
                        this.localGet(sumV); this.simdLane(0x21, 0);
                        this.localGet(sumV); this.simdLane(0x21, 1);
                        this.emit(OP_F64_ADD, OP_F64_ADD);
                        this.localSet(fSlot);
                      });
                      return;
                    }
                  }
                  const mSum = rhs ? matchUnit(rhs) : null;
                  if (fSlot !== undefined && mSum && mSum.elemType === "f64") {
                    const ee = makeEndExcl();
                    withFuelGuard(4, ee, () => {
                      const acc0 = this.allocV128();
                      const acc1 = this.allocV128();
                      const pA = this.allocI32();
                      const sumV = this.allocV128();
                      this.v128Zero(); this.localSet(acc0);
                      this.v128Zero(); this.localSet(acc1);
                      this.localGet(mSum.dpLocal); this.localGet(idxLocal); this.i32Const(3); this.emit(OP_I32_SHL, OP_I32_ADD); this.localSet(pA);
                      this.emit(OP_LOOP, BLOCK_VOID);
                      this.localGet(idxLocal); this.i32Const(4); this.emit(OP_I32_ADD); this.localGet(ee); this.emit(OP_I32_LE_S);
                      this.emit(OP_IF, BLOCK_VOID);
                      this.localGet(acc0); this.localGet(pA); this.v128Load(0); this.simd(0xf0); this.localSet(acc0);
                      this.localGet(acc1); this.localGet(pA); this.v128Load(16); this.simd(0xf0); this.localSet(acc1);
                      this.localGet(pA); this.i32Const(32); this.emit(OP_I32_ADD); this.localSet(pA);
                      this.localGet(idxLocal); this.i32Const(4); this.emit(OP_I32_ADD); this.localSet(idxLocal);
                      this.emit(OP_BR, ...uleb(1));
                      this.emit(OP_END);
                      this.emit(OP_END);
                      this.localGet(acc0); this.localGet(acc1); this.simd(0xf0); this.localSet(sumV);
                      this.localGet(fSlot);
                      this.localGet(sumV); this.simdLane(0x21, 0);
                      this.localGet(sumV); this.simdLane(0x21, 1);
                      this.emit(OP_F64_ADD, OP_F64_ADD);
                      this.localSet(fSlot);
                    });
                    return;
                  }
                  // 1b-f32 (Bet 169): f32[] sum `s += a[i]` promoted to f64x2 (8 floats/iter, full f64 precision!)
                  if (fSlot !== undefined && mSum && mSum.elemType === "f32") {
                    const ee = makeEndExcl();
                    const hiShuf = [8,9,10,11,12,13,14,15, 8,9,10,11,12,13,14,15];
                    withFuelGuard(8, ee, () => {
                      const acc0 = this.allocV128();
                      const acc1 = this.allocV128();
                      const va = this.allocV128();
                      const pA = this.allocI32();
                      const sumV = this.allocV128();
                      this.v128Zero(); this.localSet(acc0);
                      this.v128Zero(); this.localSet(acc1);
                      this.localGet(mSum.dpLocal); this.localGet(idxLocal); this.i32Const(2); this.emit(OP_I32_SHL, OP_I32_ADD); this.localSet(pA);
                      this.emit(OP_LOOP, BLOCK_VOID);
                      this.localGet(idxLocal); this.i32Const(8); this.emit(OP_I32_ADD); this.localGet(ee); this.emit(OP_I32_LE_S);
                      this.emit(OP_IF, BLOCK_VOID);
                      this.localGet(pA); this.v128Load(0); this.localSet(va);
                      this.localGet(acc0); this.localGet(va); this.simd(0x5f); this.simd(0xf0); this.localSet(acc0);
                      this.localGet(acc1); this.localGet(va); this.localGet(va); this.simdShuffle(hiShuf); this.simd(0x5f); this.simd(0xf0); this.localSet(acc1);
                      this.localGet(pA); this.v128Load(16); this.localSet(va);
                      this.localGet(acc0); this.localGet(va); this.simd(0x5f); this.simd(0xf0); this.localSet(acc0);
                      this.localGet(acc1); this.localGet(va); this.localGet(va); this.simdShuffle(hiShuf); this.simd(0x5f); this.simd(0xf0); this.localSet(acc1);
                      this.localGet(pA); this.i32Const(32); this.emit(OP_I32_ADD); this.localSet(pA);
                      this.localGet(idxLocal); this.i32Const(8); this.emit(OP_I32_ADD); this.localSet(idxLocal);
                      this.emit(OP_BR, ...uleb(1));
                      this.emit(OP_END);
                      this.emit(OP_END);
                      this.localGet(acc0); this.localGet(acc1); this.simd(0xf0); this.localSet(sumV);
                      this.localGet(fSlot);
                      this.localGet(sumV); this.simdLane(0x21, 0);
                      this.localGet(sumV); this.simdLane(0x21, 1);
                      this.emit(OP_F64_ADD, OP_F64_ADD);
                      this.localSet(fSlot);
                    });
                    return;
                  }
                  if (fSlot !== undefined && mSum && mSum.elemType === "u8") {
                    const ee = makeEndExcl();
                    this.localGet(ee); this.localGet(idxLocal); this.emit(OP_I32_SUB); this.i32Const(8000000); this.emit(OP_I32_LE_S);
                    this.emit(OP_IF, BLOCK_VOID);
                    withFuelGuard(32, ee, () => {
                      const acc = this.allocV128();
                      const pA = this.allocI32();
                      this.v128Zero(); this.localSet(acc);
                      this.localGet(mSum.dpLocal); this.localGet(idxLocal); this.emit(OP_I32_ADD); this.localSet(pA);
                      this.emit(OP_LOOP, BLOCK_VOID);
                      this.localGet(idxLocal); this.i32Const(32); this.emit(OP_I32_ADD); this.localGet(ee); this.emit(OP_I32_LE_S);
                      this.emit(OP_IF, BLOCK_VOID);
                      this.localGet(acc);
                      this.localGet(pA); this.v128Load(0); this.simd(0x7d); this.simd(0x7f); this.simd(0xae);
                      this.localGet(pA); this.v128Load(16); this.simd(0x7d); this.simd(0x7f); this.simd(0xae);
                      this.localSet(acc);
                      this.localGet(pA); this.i32Const(32); this.emit(OP_I32_ADD); this.localSet(pA);
                      this.localGet(idxLocal); this.i32Const(32); this.emit(OP_I32_ADD); this.localSet(idxLocal);
                      this.emit(OP_BR, ...uleb(1));
                      this.emit(OP_END);
                      this.emit(OP_END);
                      this.localGet(fSlot);
                      this.localGet(acc); this.simdLane(0x1b, 0);
                      this.localGet(acc); this.simdLane(0x1b, 1); this.emit(OP_I32_ADD);
                      this.localGet(acc); this.simdLane(0x1b, 2); this.emit(OP_I32_ADD);
                      this.localGet(acc); this.simdLane(0x1b, 3); this.emit(OP_I32_ADD);
                      this.emit(OP_F64_CONVERT_I32_U, OP_F64_ADD);
                      this.localSet(fSlot);
                    });
                    this.emit(OP_END);
                    return;
                  }
                  // 1d (Bet 158): i32[] / u32[] overflow-proof i64x2 sum `s += a[i]` (8 ints/iter!)
                  if (fSlot !== undefined && mSum && (mSum.elemType === "i32" || mSum.elemType === "u32")) {
                    const isU = mSum.elemType === "u32";
                    const extLo = isU ? 0xc9 : 0xc7;
                    const extHi = isU ? 0xca : 0xc8;
                    const ee = makeEndExcl();
                    this.localGet(ee); this.localGet(idxLocal); this.emit(OP_I32_SUB); this.i32Const(1000000); this.emit(OP_I32_LE_S);
                    this.emit(OP_IF, BLOCK_VOID);
                    withFuelGuard(8, ee, () => {
                      const acc0 = this.allocV128();
                      const acc1 = this.allocV128();
                      const v0 = this.allocV128();
                      const v1 = this.allocV128();
                      const sumV = this.allocV128();
                      const pA = this.allocI32();
                      this.v128Zero(); this.localSet(acc0);
                      this.v128Zero(); this.localSet(acc1);
                      this.localGet(mSum.dpLocal); this.localGet(idxLocal); this.i32Const(2); this.emit(OP_I32_SHL, OP_I32_ADD); this.localSet(pA);
                      this.emit(OP_LOOP, BLOCK_VOID);
                      this.localGet(idxLocal); this.i32Const(8); this.emit(OP_I32_ADD); this.localGet(ee); this.emit(OP_I32_LE_S);
                      this.emit(OP_IF, BLOCK_VOID);
                      this.localGet(pA); this.v128Load(0); this.localTee(v0); this.simd(extLo);
                      this.localGet(v0); this.simd(extHi); this.simd(0xce);
                      this.localGet(acc0); this.simd(0xce); this.localSet(acc0);
                      this.localGet(pA); this.v128Load(16); this.localTee(v1); this.simd(extLo);
                      this.localGet(v1); this.simd(extHi); this.simd(0xce);
                      this.localGet(acc1); this.simd(0xce); this.localSet(acc1);
                      this.localGet(pA); this.i32Const(32); this.emit(OP_I32_ADD); this.localSet(pA);
                      this.localGet(idxLocal); this.i32Const(8); this.emit(OP_I32_ADD); this.localSet(idxLocal);
                      this.emit(OP_BR, ...uleb(1));
                      this.emit(OP_END);
                      this.emit(OP_END);
                      this.localGet(acc0); this.localGet(acc1); this.simd(0xce); this.localSet(sumV);
                      this.localGet(fSlot);
                      this.localGet(sumV); this.simdLane(0x1d, 0);
                      this.localGet(sumV); this.simdLane(0x1d, 1);
                      this.emit(0x7c, 0xb9, OP_F64_ADD); // i64.add, f64.convert_i64_s, f64.add
                      this.localSet(fSlot);
                    });
                    this.emit(OP_END);
                    return;
                  }
                }
                // Pattern 2: Bitwise elementwise u8[] / i32[] / u32[] `dst[i] = a[i] (^|&||) b[i]`
                if (b0.kind === "index_assign" && b0.op === "=" && b0.index.kind === "ident" && b0.index.name === stmt.iterVar) {
                  const dk = resolveArrKey(b0.target);
                  const dstHt = dk ? this.hoistedLoopTbufs.get(dk) : undefined;
                  if (dstHt && dstHt.stride === 1 && (dstHt.elemType === "u8" || dstHt.elemType === "i32" || dstHt.elemType === "u32")) {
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
                      withFuelGuard(step, ee, () => {
                        const pD = this.allocI32();
                        const pA = this.allocI32();
                        const pB = this.allocI32();
                        this.localGet(dstHt.dpLocal); this.localGet(idxLocal); if (sh) { this.i32Const(sh); this.emit(OP_I32_SHL); } this.emit(OP_I32_ADD); this.localSet(pD);
                        this.localGet(ma.dpLocal); this.localGet(idxLocal); if (sh) { this.i32Const(sh); this.emit(OP_I32_SHL); } this.emit(OP_I32_ADD); this.localSet(pA);
                        this.localGet(mb.dpLocal); this.localGet(idxLocal); if (sh) { this.i32Const(sh); this.emit(OP_I32_SHL); } this.emit(OP_I32_ADD); this.localSet(pB);
                        this.emit(OP_LOOP, BLOCK_VOID);
                        this.localGet(idxLocal); this.i32Const(step); this.emit(OP_I32_ADD); this.localGet(ee); this.emit(OP_I32_LE_S);
                        this.emit(OP_IF, BLOCK_VOID);
                        this.localGet(pD); this.localGet(pA); this.v128Load(0); this.localGet(pB); this.v128Load(0); this.simd(simdOp); this.v128Store(0);
                        this.localGet(pD); this.localGet(pA); this.v128Load(16); this.localGet(pB); this.v128Load(16); this.simd(simdOp); this.v128Store(16);
                        this.localGet(pD); this.i32Const(32); this.emit(OP_I32_ADD); this.localSet(pD);
                        this.localGet(pA); this.i32Const(32); this.emit(OP_I32_ADD); this.localSet(pA);
                        this.localGet(pB); this.i32Const(32); this.emit(OP_I32_ADD); this.localSet(pB);
                        this.localGet(idxLocal); this.i32Const(step); this.emit(OP_I32_ADD); this.localSet(idxLocal);
                        this.emit(OP_BR, ...uleb(1));
                        this.emit(OP_END);
                        this.emit(OP_END);
                      });
                      return;
                    }
                    // Pattern 2d (Bet 152): Bitwise scalar constant `dst[i] = a[i] (^|&||) k` (u8[]/i32[]/u32[], 32B/iter!)
                    if (bitOp && lhsE && rhsE && ((ma && !mb && !exprUsesIter(rhsE) && this.isKnownNumeric(rhsE)) || (mb && !ma && !exprUsesIter(lhsE) && this.isKnownNumeric(lhsE)))) {
                      const mArr = ma ?? mb!;
                      const kExpr = ma ? rhsE : lhsE;
                      if (mArr.elemType === dstHt.elemType) {
                        const simdOp = bitOp === "bxor" ? 0x51 : bitOp === "band" ? 0x4e : 0x50;
                        const splatOp = dstHt.elemType === "u8" ? 0x0f : 0x11;
                        const sh = dstHt.elemType === "u8" ? 0 : 2;
                        const step = dstHt.elemType === "u8" ? 32 : 8;
                        const ee = makeEndExcl();
                        withFuelGuard(step, ee, () => {
                          const vk = this.allocV128();
                          const pD = this.allocI32();
                          const pA = this.allocI32();
                          this.emitExprAsI32(kExpr); this.simd(splatOp); this.localSet(vk);
                          this.localGet(dstHt.dpLocal); this.localGet(idxLocal); if (sh) { this.i32Const(sh); this.emit(OP_I32_SHL); } this.emit(OP_I32_ADD); this.localSet(pD);
                          this.localGet(mArr.dpLocal); this.localGet(idxLocal); if (sh) { this.i32Const(sh); this.emit(OP_I32_SHL); } this.emit(OP_I32_ADD); this.localSet(pA);
                          this.emit(OP_LOOP, BLOCK_VOID);
                          this.localGet(idxLocal); this.i32Const(step); this.emit(OP_I32_ADD); this.localGet(ee); this.emit(OP_I32_LE_S);
                          this.emit(OP_IF, BLOCK_VOID);
                          this.localGet(pD); this.localGet(pA); this.v128Load(0); this.localGet(vk); this.simd(simdOp); this.v128Store(0);
                          this.localGet(pD); this.localGet(pA); this.v128Load(16); this.localGet(vk); this.simd(simdOp); this.v128Store(16);
                          this.localGet(pD); this.i32Const(32); this.emit(OP_I32_ADD); this.localSet(pD);
                          this.localGet(pA); this.i32Const(32); this.emit(OP_I32_ADD); this.localSet(pA);
                          this.localGet(idxLocal); this.i32Const(step); this.emit(OP_I32_ADD); this.localSet(idxLocal);
                          this.emit(OP_BR, ...uleb(1));
                          this.emit(OP_END);
                          this.emit(OP_END);
                        });
                        return;
                      }
                    }
                  }
                  // Pattern 2e (Bet 158 + Bet 169): Unit-stride array copy `dst[i] = src[i]` & constant fill `dst[i] = k` (32B/iter!)
                  if (dstHt && dstHt.stride === 1 && (dstHt.elemType === "u8" || dstHt.elemType === "i32" || dstHt.elemType === "u32" || dstHt.elemType === "f32" || dstHt.elemType === "f64")) {
                    const sh = dstHt.elemType === "u8" ? 0 : dstHt.elemType === "f64" ? 3 : 2;
                    const step = dstHt.elemType === "u8" ? 32 : dstHt.elemType === "f64" ? 4 : 8;
                    const mSrc = matchUnit(b0.value);
                    if (mSrc && mSrc.elemType === dstHt.elemType) {
                      const ee = makeEndExcl();
                      withFuelGuard(step, ee, () => {
                        const pD = this.allocI32();
                        const pS = this.allocI32();
                        this.localGet(dstHt.dpLocal); this.localGet(idxLocal); if (sh) { this.i32Const(sh); this.emit(OP_I32_SHL); } this.emit(OP_I32_ADD); this.localSet(pD);
                        this.localGet(mSrc.dpLocal); this.localGet(idxLocal); if (sh) { this.i32Const(sh); this.emit(OP_I32_SHL); } this.emit(OP_I32_ADD); this.localSet(pS);
                        this.emit(OP_LOOP, BLOCK_VOID);
                        this.localGet(idxLocal); this.i32Const(step); this.emit(OP_I32_ADD); this.localGet(ee); this.emit(OP_I32_LE_S);
                        this.emit(OP_IF, BLOCK_VOID);
                        this.localGet(pD); this.localGet(pS); this.v128Load(0); this.v128Store(0);
                        this.localGet(pD); this.localGet(pS); this.v128Load(16); this.v128Store(16);
                        this.localGet(pD); this.i32Const(32); this.emit(OP_I32_ADD); this.localSet(pD);
                        this.localGet(pS); this.i32Const(32); this.emit(OP_I32_ADD); this.localSet(pS);
                        this.localGet(idxLocal); this.i32Const(step); this.emit(OP_I32_ADD); this.localSet(idxLocal);
                        this.emit(OP_BR, ...uleb(1));
                        this.emit(OP_END);
                        this.emit(OP_END);
                      });
                      return;
                    }
                    if (!exprUsesIter(b0.value) && this.isKnownNumeric(b0.value)) {
                      const ee = makeEndExcl();
                      withFuelGuard(step, ee, () => {
                        const vk = this.allocV128();
                        const pD = this.allocI32();
                        if (dstHt.elemType === "f64") { this.emitNumExpr(b0.value); this.simd(0x14); }
                        else if (dstHt.elemType === "f32") { this.emitNumExpr(b0.value); this.emit(OP_F32_DEMOTE_F64); this.simd(0x13); }
                        else if (dstHt.elemType === "u8") { this.emitExprAsI32(b0.value); this.simd(0x0f); }
                        else { this.emitExprAsI32(b0.value); this.simd(0x11); }
                        this.localSet(vk);
                        this.localGet(dstHt.dpLocal); this.localGet(idxLocal); if (sh) { this.i32Const(sh); this.emit(OP_I32_SHL); } this.emit(OP_I32_ADD); this.localSet(pD);
                        this.emit(OP_LOOP, BLOCK_VOID);
                        this.localGet(idxLocal); this.i32Const(step); this.emit(OP_I32_ADD); this.localGet(ee); this.emit(OP_I32_LE_S);
                        this.emit(OP_IF, BLOCK_VOID);
                        this.localGet(pD); this.localGet(vk); this.v128Store(0);
                        this.localGet(pD); this.localGet(vk); this.v128Store(16);
                        this.localGet(pD); this.i32Const(32); this.emit(OP_I32_ADD); this.localSet(pD);
                        this.localGet(idxLocal); this.i32Const(step); this.emit(OP_I32_ADD); this.localSet(idxLocal);
                        this.emit(OP_BR, ...uleb(1));
                        this.emit(OP_END);
                        this.emit(OP_END);
                      });
                      return;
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
                      withFuelGuard(32, ee, () => {
                        const vk = this.allocV128();
                        const vt = this.allocV128();
                        const ve = this.allocV128();
                        const pS = this.allocI32();
                        const pD = this.allocI32();
                        this.i32Const(ma.k); this.simd(0x0f); this.localSet(vk);
                        this.i32Const(t0.value.value); this.simd(0x0f); this.localSet(vt);
                        this.i32Const(e0.value.value); this.simd(0x0f); this.localSet(ve);
                        this.localGet(ma.m.dpLocal); this.localGet(idxLocal); this.emit(OP_I32_ADD); this.localSet(pS);
                        this.localGet(dstHt.dpLocal); this.localGet(idxLocal); this.emit(OP_I32_ADD); this.localSet(pD);
                        this.emit(OP_LOOP, BLOCK_VOID);
                        this.localGet(idxLocal); this.i32Const(32); this.emit(OP_I32_ADD); this.localGet(ee); this.emit(OP_I32_LE_S);
                        this.emit(OP_IF, BLOCK_VOID);
                        this.localGet(pD); this.localGet(vt); this.localGet(ve); this.localGet(pS); this.v128Load(0); this.localGet(vk); this.simd(cmpSimd); this.simd(0x52); this.v128Store(0);
                        this.localGet(pD); this.localGet(vt); this.localGet(ve); this.localGet(pS); this.v128Load(16); this.localGet(vk); this.simd(cmpSimd); this.simd(0x52); this.v128Store(16);
                        this.localGet(pS); this.i32Const(32); this.emit(OP_I32_ADD); this.localSet(pS);
                        this.localGet(pD); this.i32Const(32); this.emit(OP_I32_ADD); this.localSet(pD);
                        this.localGet(idxLocal); this.i32Const(32); this.emit(OP_I32_ADD); this.localSet(idxLocal);
                        this.emit(OP_BR, ...uleb(1));
                        this.emit(OP_END);
                        this.emit(OP_END);
                      });
                      return;
                    }
                  }
                  // 3-else-flt (Bet 158 + Bet 169): f64[]/f32[]/soa threshold `if (src[i] <cmp> k) { dst[i] = tV } else { dst[i] = eV }` (4 doubles or 8 floats/iter bitselect!)
                  if (
                    e0 &&
                    t0.kind === "index_assign" && t0.op === "=" && t0.index.kind === "ident" && t0.index.name === stmt.iterVar &&
                    e0.kind === "index_assign" && e0.op === "=" && e0.index.kind === "ident" && e0.index.name === stmt.iterVar &&
                    !exprUsesIter(t0.value) && this.isKnownNumeric(t0.value) &&
                    !exprUsesIter(e0.value) && this.isKnownNumeric(e0.value)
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
                    const ma = (mL?.elemType === "f64" || mL?.elemType === "f32") && !exprUsesIter(b0.cond.right) && this.isKnownNumeric(b0.cond.right)
                      ? { m: mL, kExpr: b0.cond.right, flip: false }
                      : (mR?.elemType === "f64" || mR?.elemType === "f32") && !exprUsesIter(b0.cond.left) && this.isKnownNumeric(b0.cond.left)
                        ? { m: mR, kExpr: b0.cond.left, flip: true }
                        : null;
                    const isF32 = ma?.m.elemType === "f32";
                    const cmpSimd = ma ? fltCmpOp(op, ma.flip, isF32) : null;
                    if (dstHt && dstHt.elemType === ma?.m.elemType && dstHt.stride === 1 && ma && cmpSimd !== null) {
                      const ee = makeEndExcl();
                      const emitThresh = () => {
                        const sh = isF32 ? 2 : 3;
                        const step = isF32 ? 8 : 4;
                        withFuelGuard(step, ee, () => {
                          const vk = this.allocV128();
                          const vt = this.allocV128();
                          const ve = this.allocV128();
                          const pS = this.allocI32();
                          const pD = this.allocI32();
                          this.emitNumExpr(ma.kExpr); if (isF32) { this.emit(OP_F32_DEMOTE_F64); this.simd(0x13); } else { this.simd(0x14); } this.localSet(vk);
                          this.emitNumExpr(t0.value); if (isF32) { this.emit(OP_F32_DEMOTE_F64); this.simd(0x13); } else { this.simd(0x14); } this.localSet(vt);
                          this.emitNumExpr(e0.value); if (isF32) { this.emit(OP_F32_DEMOTE_F64); this.simd(0x13); } else { this.simd(0x14); } this.localSet(ve);
                          this.localGet(ma.m.dpLocal); this.localGet(idxLocal); this.i32Const(sh); this.emit(OP_I32_SHL, OP_I32_ADD); this.localSet(pS);
                          this.localGet(dstHt.dpLocal); this.localGet(idxLocal); this.i32Const(sh); this.emit(OP_I32_SHL, OP_I32_ADD); this.localSet(pD);
                          this.emit(OP_LOOP, BLOCK_VOID);
                          this.localGet(idxLocal); this.i32Const(step); this.emit(OP_I32_ADD); this.localGet(ee); this.emit(OP_I32_LE_S);
                          this.emit(OP_IF, BLOCK_VOID);
                          this.localGet(pD); this.localGet(vt); this.localGet(ve); this.localGet(pS); this.v128Load(0); this.localGet(vk); this.simd(cmpSimd); this.simd(0x52); this.v128Store(0);
                          this.localGet(pD); this.localGet(vt); this.localGet(ve); this.localGet(pS); this.v128Load(16); this.localGet(vk); this.simd(cmpSimd); this.simd(0x52); this.v128Store(16);
                          this.localGet(pS); this.i32Const(32); this.emit(OP_I32_ADD); this.localSet(pS);
                          this.localGet(pD); this.i32Const(32); this.emit(OP_I32_ADD); this.localSet(pD);
                          this.localGet(idxLocal); this.i32Const(step); this.emit(OP_I32_ADD); this.localSet(idxLocal);
                          this.emit(OP_BR, ...uleb(1));
                          this.emit(OP_END);
                          this.emit(OP_END);
                        });
                      };
                      if (isF32) {
                        const kL = this.allocF64();
                        this.emitNumExpr(ma.kExpr); this.localTee(kL);
                        this.emit(OP_F32_DEMOTE_F64, OP_F64_PROMOTE_F32);
                        this.localGet(kL); this.emit(OP_F64_EQ);
                        this.emit(OP_IF, BLOCK_VOID);
                        emitThresh();
                        this.emit(OP_END);
                      } else {
                        emitThresh();
                      }
                      return;
                    }
                  }
                  if (e0) return;
                  // 3a2 (Bet 152): conditional u8[]/str sum `if (a[i] <cmp> k) { s += a[i] }` (32B/iter!)
                  if (t0.kind === "assign") {
                    const fSlot = this.f64Locals.get(t0.name);
                    let addU: { key: string; dpLocal: number; elemType: string } | null = null;
                    if (t0.op === "+=") addU = matchUnit(t0.value);
                    else if (t0.op === "=" && t0.value.kind === "binary" && t0.value.op === "+") {
                      if (t0.value.left.kind === "ident" && t0.value.left.name === t0.name) addU = matchUnit(t0.value.right);
                      else if (t0.value.right.kind === "ident" && t0.value.right.name === t0.name) addU = matchUnit(t0.value.left);
                    }
                    const mL = matchUnit(b0.cond.left);
                    const mR = matchUnit(b0.cond.right);
                    const ma = mL?.elemType === "u8" && !exprUsesIter(b0.cond.right)
                      ? { m: mL, kExpr: b0.cond.right, flip: false }
                      : mR?.elemType === "u8" && !exprUsesIter(b0.cond.left)
                        ? { m: mR, kExpr: b0.cond.left, flip: true }
                        : null;
                    const cmpSimd = ma ? u8CmpOp(op, ma.flip) : null;
                    if (fSlot !== undefined && addU && addU.elemType === "u8" && ma && addU.key === ma.m.key && cmpSimd !== null && this.isKnownNumeric(ma.kExpr)) {
                      const ee = makeEndExcl();
                      const kL = this.allocI32();
                      this.emitExprAsI32(ma.kExpr); this.localSet(kL);
                      this.localGet(kL); this.i32Const(256); this.emit(OP_I32_LT_U);
                      this.localGet(ee); this.localGet(idxLocal); this.emit(OP_I32_SUB); this.i32Const(8_000_000); this.emit(OP_I32_LE_S);
                      this.emit(OP_I32_AND);
                      this.emit(OP_IF, BLOCK_VOID);
                      withFuelGuard(32, ee, () => {
                        const vk = this.allocV128();
                        const acc = this.allocV128();
                        const v0 = this.allocV128();
                        const v1 = this.allocV128();
                        const pA = this.allocI32();
                        this.localGet(kL); this.simd(0x0f); this.localSet(vk);
                        this.i32Const(0); this.simd(0x11); this.localSet(acc);
                        this.localGet(ma.m.dpLocal); this.localGet(idxLocal); this.emit(OP_I32_ADD); this.localSet(pA);
                        this.emit(OP_LOOP, BLOCK_VOID);
                        this.localGet(idxLocal); this.i32Const(32); this.emit(OP_I32_ADD); this.localGet(ee); this.emit(OP_I32_LE_S);
                        this.emit(OP_IF, BLOCK_VOID);
                        this.localGet(pA); this.v128Load(0); this.localTee(v0);
                        this.localGet(v0); this.localGet(vk); this.simd(cmpSimd); this.simd(0x4e);
                        this.simd(0x7d); this.simd(0x7f); this.localGet(acc); this.simd(0xae);
                        this.localGet(pA); this.v128Load(16); this.localTee(v1);
                        this.localGet(v1); this.localGet(vk); this.simd(cmpSimd); this.simd(0x4e);
                        this.simd(0x7d); this.simd(0x7f); this.simd(0xae); this.localSet(acc);
                        this.localGet(pA); this.i32Const(32); this.emit(OP_I32_ADD); this.localSet(pA);
                        this.localGet(idxLocal); this.i32Const(32); this.emit(OP_I32_ADD); this.localSet(idxLocal);
                        this.emit(OP_BR, ...uleb(1));
                        this.emit(OP_END);
                        this.emit(OP_END);
                        this.localGet(fSlot);
                        this.localGet(acc); this.simdLane(0x1b, 0);
                        this.localGet(acc); this.simdLane(0x1b, 1); this.emit(OP_I32_ADD);
                        this.localGet(acc); this.simdLane(0x1b, 2); this.emit(OP_I32_ADD);
                        this.localGet(acc); this.simdLane(0x1b, 3); this.emit(OP_I32_ADD);
                        this.emit(OP_F64_CONVERT_I32_U, OP_F64_ADD);
                        this.localSet(fSlot);
                      });
                      this.emit(OP_END);
                      return;
                    }
                  }
                  // 3a (Bet 146 + Bet 169): u8[] / str count eq/ne (scalar `a[i] == k` / `!= k` OR 2-array `a[i] == b[i]` / `!= b[i]`, 32B/iter!)
                  if (t0.kind === "assign" && (op === "==" || op === "!=")) {
                    const fSlot = this.f64Locals.get(t0.name);
                    const isInc1 =
                      (t0.op === "+=" && t0.value.kind === "int" && t0.value.value === 1) ||
                      (t0.op === "=" && t0.value.kind === "binary" && t0.value.op === "+" &&
                        ((t0.value.left.kind === "ident" && t0.value.left.name === t0.name && t0.value.right.kind === "int" && t0.value.right.value === 1) ||
                         (t0.value.right.kind === "ident" && t0.value.right.name === t0.name && t0.value.left.kind === "int" && t0.value.left.value === 1)));
                    const mL = matchUnit(b0.cond.left);
                    const mR = matchUnit(b0.cond.right);
                    const cmpOp = op === "==" ? 0x23 : 0x24;
                    if (fSlot !== undefined && isInc1 && mL?.elemType === "u8" && mR?.elemType === "u8") {
                      const ee = makeEndExcl();
                      withFuelGuard(32, ee, () => {
                        const pA = this.allocI32();
                        const pB = this.allocI32();
                        const dCnt = this.allocI32();
                        this.localGet(mL.dpLocal); this.localGet(idxLocal); this.emit(OP_I32_ADD); this.localSet(pA);
                        this.localGet(mR.dpLocal); this.localGet(idxLocal); this.emit(OP_I32_ADD); this.localSet(pB);
                        this.i32Const(0); this.localSet(dCnt);
                        this.emit(OP_LOOP, BLOCK_VOID);
                        this.localGet(idxLocal); this.i32Const(32); this.emit(OP_I32_ADD); this.localGet(ee); this.emit(OP_I32_LE_S);
                        this.emit(OP_IF, BLOCK_VOID);
                        this.localGet(dCnt);
                        this.localGet(pA); this.v128Load(0); this.localGet(pB); this.v128Load(0); this.simd(cmpOp); this.simd(0x64); this.emit(OP_I32_POPCNT, OP_I32_ADD);
                        this.localGet(pA); this.v128Load(16); this.localGet(pB); this.v128Load(16); this.simd(cmpOp); this.simd(0x64); this.emit(OP_I32_POPCNT, OP_I32_ADD);
                        this.localSet(dCnt);
                        this.localGet(pA); this.i32Const(32); this.emit(OP_I32_ADD); this.localSet(pA);
                        this.localGet(pB); this.i32Const(32); this.emit(OP_I32_ADD); this.localSet(pB);
                        this.localGet(idxLocal); this.i32Const(32); this.emit(OP_I32_ADD); this.localSet(idxLocal);
                        this.emit(OP_BR, ...uleb(1));
                        this.emit(OP_END);
                        this.emit(OP_END);
                        this.localGet(fSlot); this.localGet(dCnt); this.emit(OP_F64_CONVERT_I32_U, OP_F64_ADD); this.localSet(fSlot);
                      });
                      return;
                    }
                    const ma = mL?.elemType === "u8" && !exprUsesIter(b0.cond.right) ? mL : mR?.elemType === "u8" && !exprUsesIter(b0.cond.left) ? mR : null;
                    const kExpr = ma === mL ? b0.cond.right : b0.cond.left;
                    if (fSlot !== undefined && isInc1 && ma && this.isKnownNumeric(kExpr) && !exprUsesIter(kExpr)) {
                      const ee = makeEndExcl();
                      const kL = this.allocI32();
                      this.emitExprAsI32(kExpr); this.localSet(kL);
                      this.localGet(kL); this.i32Const(256); this.emit(OP_I32_LT_U);
                      this.emit(OP_IF, BLOCK_VOID);
                      withFuelGuard(32, ee, () => {
                        const vk = this.allocV128();
                        const pA = this.allocI32();
                        const dCnt = this.allocI32();
                        this.localGet(kL); this.simd(0x0f); this.localSet(vk);
                        this.localGet(ma.dpLocal); this.localGet(idxLocal); this.emit(OP_I32_ADD); this.localSet(pA);
                        this.i32Const(0); this.localSet(dCnt);
                        this.emit(OP_LOOP, BLOCK_VOID);
                        this.localGet(idxLocal); this.i32Const(32); this.emit(OP_I32_ADD); this.localGet(ee); this.emit(OP_I32_LE_S);
                        this.emit(OP_IF, BLOCK_VOID);
                        this.localGet(dCnt);
                        this.localGet(pA); this.v128Load(0); this.localGet(vk); this.simd(cmpOp); this.simd(0x64); this.emit(OP_I32_POPCNT, OP_I32_ADD);
                        this.localGet(pA); this.v128Load(16); this.localGet(vk); this.simd(cmpOp); this.simd(0x64); this.emit(OP_I32_POPCNT, OP_I32_ADD);
                        this.localSet(dCnt);
                        this.localGet(pA); this.i32Const(32); this.emit(OP_I32_ADD); this.localSet(pA);
                        this.localGet(idxLocal); this.i32Const(32); this.emit(OP_I32_ADD); this.localSet(idxLocal);
                        this.emit(OP_BR, ...uleb(1));
                        this.emit(OP_END);
                        this.emit(OP_END);
                        this.localGet(fSlot); this.localGet(dCnt); this.emit(OP_F64_CONVERT_I32_U, OP_F64_ADD); this.localSet(fSlot);
                      });
                      this.emit(OP_END);
                      return;
                    }
                  }
                  // 3a-i32bit (Bet 170): u32[] / i32[] bitwise-mask / CIDR / 2-array eq/ne count (8 lanes/iter via i32x4!)
                  // Handles `if ((ip & masks[i]) ^ nets[i]) == 0 { hits += 1 }`, multi-word `&&` IPv6 CIDR, & `if a[i] == b[i]`!
                  if (t0.kind === "assign" && (op === "==" || op === "!=" || op === "&&")) {
                    const fSlot = this.f64Locals.get(t0.name);
                    const isInc1 =
                      (t0.op === "+=" && t0.value.kind === "int" && t0.value.value === 1) ||
                      (t0.op === "=" && t0.value.kind === "binary" && t0.value.op === "+" &&
                        ((t0.value.left.kind === "ident" && t0.value.left.name === t0.name && t0.value.right.kind === "int" && t0.value.right.value === 1) ||
                         (t0.value.right.kind === "ident" && t0.value.right.name === t0.name && t0.value.left.kind === "int" && t0.value.left.value === 1)));
                    if (fSlot !== undefined && isInc1) {
                      type BitNode =
                        | { kind: "arr"; key: string; dpLocal: number }
                        | { kind: "scalar"; expr: Expr }
                        | { kind: "bin"; op: number; left: BitNode; right: BitNode };
                      const hasArr = (n: BitNode): boolean =>
                        n.kind === "arr" ? true : n.kind === "bin" ? hasArr(n.left) || hasArr(n.right) : false;
                      const parseBitNode = (ex: Expr): BitNode | null => {
                        const m = matchUnit(ex);
                        if (m && (m.elemType === "u32" || m.elemType === "i32")) return { kind: "arr", key: m.key, dpLocal: m.dpLocal };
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
                        if (!exprUsesIter(ex) && this.isKnownNumeric(ex)) return { kind: "scalar", expr: ex };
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
                          return { node: { kind: "bin", op: 0x51, left: { kind: "arr", key: mL.key, dpLocal: mL.dpLocal }, right: { kind: "arr", key: mR.key, dpLocal: mR.dpLocal } }, isNe };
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
                        withFuelGuard(8, ee, () => {
                          const arrPtrs = new Map<string, number>();
                          const scalarVecs = new Map<Expr, number>();
                          const prep = (n: BitNode) => {
                            if (n.kind === "arr") {
                              if (!arrPtrs.has(n.key)) {
                                const p = this.allocI32();
                                this.localGet(n.dpLocal); this.localGet(idxLocal); this.i32Const(2); this.emit(OP_I32_SHL, OP_I32_ADD); this.localSet(p);
                                arrPtrs.set(n.key, p);
                              }
                            } else if (n.kind === "scalar") {
                              const v = this.allocV128();
                              this.emitExprAsI32(n.expr); this.simd(0x11); this.localSet(v);
                              scalarVecs.set(n.expr, v);
                            } else {
                              prep(n.left); prep(n.right);
                            }
                          };
                          prep(root!);
                          const vZero = this.allocV128();
                          const dCnt = this.allocI32();
                          this.v128Zero(); this.localSet(vZero);
                          this.i32Const(0); this.localSet(dCnt);
                          const cmpOp = isNe ? 0x38 : 0x37; // i32x4.ne / i32x4.eq
                          const evalNode = (n: BitNode, off: number) => {
                            if (n.kind === "arr") {
                              this.localGet(arrPtrs.get(n.key)!); this.v128Load(off);
                            } else if (n.kind === "scalar") {
                              this.localGet(scalarVecs.get(n.expr)!);
                            } else {
                              evalNode(n.left, off); evalNode(n.right, off); this.simd(n.op);
                            }
                          };
                          this.emit(OP_LOOP, BLOCK_VOID);
                          this.localGet(idxLocal); this.i32Const(8); this.emit(OP_I32_ADD); this.localGet(ee); this.emit(OP_I32_LE_S);
                          this.emit(OP_IF, BLOCK_VOID);
                          this.localGet(dCnt);
                          evalNode(root!, 0); this.localGet(vZero); this.simd(cmpOp); this.simd(0xa4); this.emit(OP_I32_POPCNT, OP_I32_ADD);
                          evalNode(root!, 16); this.localGet(vZero); this.simd(cmpOp); this.simd(0xa4); this.emit(OP_I32_POPCNT, OP_I32_ADD);
                          this.localSet(dCnt);
                          for (const p of arrPtrs.values()) {
                            this.localGet(p); this.i32Const(32); this.emit(OP_I32_ADD); this.localSet(p);
                          }
                          this.localGet(idxLocal); this.i32Const(8); this.emit(OP_I32_ADD); this.localSet(idxLocal);
                          this.emit(OP_BR, ...uleb(1));
                          this.emit(OP_END);
                          this.emit(OP_END);
                          this.localGet(fSlot); this.localGet(dCnt); this.emit(OP_F64_CONVERT_I32_U, OP_F64_ADD); this.localSet(fSlot);
                        });
                        return;
                      }
                    }
                  }
                  // 3b: u8[] clamp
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
                      if (mL && mL.key === dk && b0.cond.right.kind === "int" && b0.cond.right.value === kv) {
                        if (op === ">" || op === ">=") isMinU = true;
                        else if (op === "<" || op === "<=") isMinU = false;
                      } else if (mR && mR.key === dk && b0.cond.left.kind === "int" && b0.cond.left.value === kv) {
                        if (op === "<" || op === "<=") isMinU = true;
                        else if (op === ">" || op === ">=") isMinU = false;
                      }
                      if (isMinU !== null) {
                        const ee = makeEndExcl();
                        withFuelGuard(32, ee, () => {
                          const vk = this.allocV128();
                          const pA = this.allocI32();
                          const simdOp = isMinU ? 0x77 : 0x79;
                          this.i32Const(kv); this.simd(0x0f); this.localSet(vk);
                          this.localGet(ht.dpLocal); this.localGet(idxLocal); this.emit(OP_I32_ADD); this.localSet(pA);
                          this.emit(OP_LOOP, BLOCK_VOID);
                          this.localGet(idxLocal); this.i32Const(32); this.emit(OP_I32_ADD); this.localGet(ee); this.emit(OP_I32_LE_S);
                          this.emit(OP_IF, BLOCK_VOID);
                          this.localGet(pA); this.localGet(pA); this.v128Load(0); this.localGet(vk); this.simd(simdOp); this.v128Store(0);
                          this.localGet(pA); this.localGet(pA); this.v128Load(16); this.localGet(vk); this.simd(simdOp); this.v128Store(16);
                          this.localGet(pA); this.i32Const(32); this.emit(OP_I32_ADD); this.localSet(pA);
                          this.localGet(idxLocal); this.i32Const(32); this.emit(OP_I32_ADD); this.localSet(idxLocal);
                          this.emit(OP_BR, ...uleb(1));
                          this.emit(OP_END);
                          this.emit(OP_END);
                        });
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
                      if (mL && mL.key === dk && (b0.cond.right.kind === "float" || b0.cond.right.kind === "int") && b0.cond.right.value === kv) {
                        if (op === ">" || op === ">=") isMinF = true;
                        else if (op === "<" || op === "<=") isMinF = false;
                      } else if (mR && mR.key === dk && (b0.cond.left.kind === "float" || b0.cond.left.kind === "int") && b0.cond.left.value === kv) {
                        if (op === "<" || op === "<=") isMinF = true;
                        else if (op === ">" || op === ">=") isMinF = false;
                      }
                      if (isMinF !== null && exactOk) {
                        const sh = isF32 ? 2 : 3;
                        const step = isF32 ? 8 : 4;
                        const ee = makeEndExcl();
                        withFuelGuard(step, ee, () => {
                          const vk = this.allocV128();
                          const pA = this.allocI32();
                          const simdOp = isF32 ? (isMinF ? 0xea : 0xeb) : (isMinF ? 0xf6 : 0xf7);
                          this.f64Const(kv);
                          if (isF32) { this.emit(OP_F32_DEMOTE_F64); this.simd(0x13); } else { this.simd(0x14); }
                          this.localSet(vk);
                          this.localGet(ht.dpLocal); this.localGet(idxLocal); this.i32Const(sh); this.emit(OP_I32_SHL, OP_I32_ADD); this.localSet(pA);
                          this.emit(OP_LOOP, BLOCK_VOID);
                          this.localGet(idxLocal); this.i32Const(step); this.emit(OP_I32_ADD); this.localGet(ee); this.emit(OP_I32_LE_S);
                          this.emit(OP_IF, BLOCK_VOID);
                          this.localGet(pA); this.localGet(pA); this.v128Load(0); this.localGet(vk); this.simd(simdOp); this.v128Store(0);
                          this.localGet(pA); this.localGet(pA); this.v128Load(16); this.localGet(vk); this.simd(simdOp); this.v128Store(16);
                          this.localGet(pA); this.i32Const(32); this.emit(OP_I32_ADD); this.localSet(pA);
                          this.localGet(idxLocal); this.i32Const(step); this.emit(OP_I32_ADD); this.localSet(idxLocal);
                          this.emit(OP_BR, ...uleb(1));
                          this.emit(OP_END);
                          this.emit(OP_END);
                        });
                        return;
                      }
                    }
                  }
                  // 3c: f64[] / f32[] / i32[] / u32[] min or max
                  if (t0.kind === "assign" && t0.op === "=" && (op === ">" || op === ">=" || op === "<" || op === "<=")) {
                    const fSlot = this.f64Locals.get(t0.name);
                    const ma = matchUnit(t0.value);
                    let isMax: boolean | null = null;
                    if (ma) {
                      const mL = matchUnit(b0.cond.left);
                      const mR = matchUnit(b0.cond.right);
                      if (mL && mL.key === ma.key && b0.cond.right.kind === "ident" && b0.cond.right.name === t0.name) {
                        isMax = op === ">" || op === ">=";
                      } else if (mR && mR.key === ma.key && b0.cond.left.kind === "ident" && b0.cond.left.name === t0.name) {
                        isMax = op === "<" || op === "<=";
                      }
                    }
                    if (fSlot !== undefined && ma && isMax !== null) {
                      if (ma.elemType === "f64") {
                        const ee = makeEndExcl();
                        withFuelGuard(4, ee, () => {
                          const acc0 = this.allocV128();
                          const acc1 = this.allocV128();
                          const pA = this.allocI32();
                          const mV = this.allocV128();
                          const simdOp = isMax ? 0xf7 : 0xf6;
                          this.localGet(fSlot); this.simd(0x14); this.localTee(acc0); this.localSet(acc1);
                          this.localGet(ma.dpLocal); this.localGet(idxLocal); this.i32Const(3); this.emit(OP_I32_SHL, OP_I32_ADD); this.localSet(pA);
                          this.emit(OP_LOOP, BLOCK_VOID);
                          this.localGet(idxLocal); this.i32Const(4); this.emit(OP_I32_ADD); this.localGet(ee); this.emit(OP_I32_LE_S);
                          this.emit(OP_IF, BLOCK_VOID);
                          this.localGet(acc0); this.localGet(pA); this.v128Load(0); this.simd(simdOp); this.localSet(acc0);
                          this.localGet(acc1); this.localGet(pA); this.v128Load(16); this.simd(simdOp); this.localSet(acc1);
                          this.localGet(pA); this.i32Const(32); this.emit(OP_I32_ADD); this.localSet(pA);
                          this.localGet(idxLocal); this.i32Const(4); this.emit(OP_I32_ADD); this.localSet(idxLocal);
                          this.emit(OP_BR, ...uleb(1));
                          this.emit(OP_END);
                          this.emit(OP_END);
                          this.localGet(acc0); this.localGet(acc1); this.simd(simdOp); this.localSet(mV);
                          this.localGet(mV); this.simdLane(0x21, 0);
                          this.localGet(mV); this.simdLane(0x21, 1);
                          this.emit(isMax ? OP_F64_MAX : OP_F64_MIN);
                          this.localSet(fSlot);
                        });
                        return;
                      }
                      if (ma.elemType === "f32") {
                        this.localGet(fSlot); this.emit(OP_F32_DEMOTE_F64, OP_F64_PROMOTE_F32);
                        this.localGet(fSlot); this.emit(OP_F64_EQ);
                        this.emit(OP_IF, BLOCK_VOID);
                        const ee = makeEndExcl();
                        withFuelGuard(8, ee, () => {
                          const acc0 = this.allocV128();
                          const acc1 = this.allocV128();
                          const pA = this.allocI32();
                          const mV = this.allocV128();
                          const simdOp = isMax ? 0xeb : 0xea;
                          const f64Op = isMax ? OP_F64_MAX : OP_F64_MIN;
                          this.localGet(fSlot); this.emit(OP_F32_DEMOTE_F64); this.simd(0x13); this.localTee(acc0); this.localSet(acc1);
                          this.localGet(ma.dpLocal); this.localGet(idxLocal); this.i32Const(2); this.emit(OP_I32_SHL, OP_I32_ADD); this.localSet(pA);
                          this.emit(OP_LOOP, BLOCK_VOID);
                          this.localGet(idxLocal); this.i32Const(8); this.emit(OP_I32_ADD); this.localGet(ee); this.emit(OP_I32_LE_S);
                          this.emit(OP_IF, BLOCK_VOID);
                          this.localGet(acc0); this.localGet(pA); this.v128Load(0); this.simd(simdOp); this.localSet(acc0);
                          this.localGet(acc1); this.localGet(pA); this.v128Load(16); this.simd(simdOp); this.localSet(acc1);
                          this.localGet(pA); this.i32Const(32); this.emit(OP_I32_ADD); this.localSet(pA);
                          this.localGet(idxLocal); this.i32Const(8); this.emit(OP_I32_ADD); this.localSet(idxLocal);
                          this.emit(OP_BR, ...uleb(1));
                          this.emit(OP_END);
                          this.emit(OP_END);
                          this.localGet(acc0); this.localGet(acc1); this.simd(simdOp); this.localSet(mV);
                          this.localGet(mV); this.simdLane(0x1f, 0); this.emit(OP_F64_PROMOTE_F32);
                          this.localGet(mV); this.simdLane(0x1f, 1); this.emit(OP_F64_PROMOTE_F32); this.emit(f64Op);
                          this.localGet(mV); this.simdLane(0x1f, 2); this.emit(OP_F64_PROMOTE_F32); this.emit(f64Op);
                          this.localGet(mV); this.simdLane(0x1f, 3); this.emit(OP_F64_PROMOTE_F32); this.emit(f64Op);
                          this.localSet(fSlot);
                        });
                        this.emit(OP_END);
                        return;
                      }
                      if (ma.elemType === "i32" || ma.elemType === "u32") {
                        const isU = ma.elemType === "u32";
                        const init32 = this.allocI32();
                        this.localGet(fSlot);
                        this.emit(OP_PREFIX_MISC, isU ? 0x03 : 0x02); // i32.trunc_sat_f64_u / _s (trap-free!)
                        this.localTee(init32);
                        this.emit(isU ? OP_F64_CONVERT_I32_U : OP_F64_CONVERT_I32_S);
                        this.localGet(fSlot); this.emit(OP_F64_EQ);
                        this.emit(OP_IF, BLOCK_VOID);
                        const ee = makeEndExcl();
                        withFuelGuard(8, ee, () => {
                          const acc0 = this.allocV128();
                          const acc1 = this.allocV128();
                          const pA = this.allocI32();
                          const mV = this.allocV128();
                          const l0 = this.allocI32();
                          const l1 = this.allocI32();
                          const simdOp = isU ? (isMax ? 0xb9 : 0xb7) : (isMax ? 0xb8 : 0xb6);
                          const cmpOp = isU ? (isMax ? OP_I32_GT_U : OP_I32_LT_U) : (isMax ? OP_I32_GT_S : OP_I32_LT_S);
                          this.localGet(init32); this.simd(0x11); this.localTee(acc0); this.localSet(acc1);
                          this.localGet(ma.dpLocal); this.localGet(idxLocal); this.i32Const(2); this.emit(OP_I32_SHL, OP_I32_ADD); this.localSet(pA);
                          this.emit(OP_LOOP, BLOCK_VOID);
                          this.localGet(idxLocal); this.i32Const(8); this.emit(OP_I32_ADD); this.localGet(ee); this.emit(OP_I32_LE_S);
                          this.emit(OP_IF, BLOCK_VOID);
                          this.localGet(acc0); this.localGet(pA); this.v128Load(0); this.simd(simdOp); this.localSet(acc0);
                          this.localGet(acc1); this.localGet(pA); this.v128Load(16); this.simd(simdOp); this.localSet(acc1);
                          this.localGet(pA); this.i32Const(32); this.emit(OP_I32_ADD); this.localSet(pA);
                          this.localGet(idxLocal); this.i32Const(8); this.emit(OP_I32_ADD); this.localSet(idxLocal);
                          this.emit(OP_BR, ...uleb(1));
                          this.emit(OP_END);
                          this.emit(OP_END);
                          this.localGet(acc0); this.localGet(acc1); this.simd(simdOp); this.localSet(mV);
                          this.localGet(mV); this.simdLane(0x1b, 0); this.localSet(l0);
                          this.localGet(mV); this.simdLane(0x1b, 1); this.localSet(l1);
                          this.localGet(l0); this.localGet(l1); this.localGet(l0); this.localGet(l1); this.emit(cmpOp, OP_SELECT); this.localSet(l0);
                          this.localGet(mV); this.simdLane(0x1b, 2); this.localSet(l1);
                          this.localGet(l0); this.localGet(l1); this.localGet(l0); this.localGet(l1); this.emit(cmpOp, OP_SELECT); this.localSet(l0);
                          this.localGet(mV); this.simdLane(0x1b, 3); this.localSet(l1);
                          this.localGet(l0); this.localGet(l1); this.localGet(l0); this.localGet(l1); this.emit(cmpOp, OP_SELECT);
                          this.emit(isU ? OP_F64_CONVERT_I32_U : OP_F64_CONVERT_I32_S);
                          this.localSet(fSlot);
                        });
                        this.emit(OP_END);
                        return;
                      }
                    }
                  }
                }
              };
              emitSafeV128();
            }

            emitRangeLoopBody();
            this.hoistedLoopTbufs.clear();
            this.hoistedLoopIterI32.delete(stmt.iterVar);
            this.emit(OP_ELSE);
            emitRangeLoopBody();
            this.emit(OP_END);
            return;
          }

          emitRangeLoopBody();
          return;
        }

        const listLocal = this.allocI32();
        const lenLocal = this.allocI32();
        const idxLocal = this.allocI32();
        const wSlot = this.wasmLocals.get(stmt.iterVar);
        this.emitExpr(stmt.iterable, false);
        this.localSet(listLocal);
        this.localGet(listLocal);
        this.call(FN.iter_len);
        this.localSet(lenLocal);
        this.i32Const(0);
        this.localSet(idxLocal);

        this.emit(OP_BLOCK, BLOCK_VOID);
        const breakTarget = this.blockDepth;
        this.emit(OP_LOOP, BLOCK_VOID);
        this.localGet(idxLocal);
        this.localGet(lenLocal);
        this.emit(OP_I32_GE_U);
        this.emit(OP_BR_IF, ...uleb(1));

        this.emitFuel(1, true);
        if (wSlot !== undefined) {
          this.localGet(listLocal);
          this.localGet(idxLocal);
          this.call(FN.iter_get);
          this.localSet(wSlot);
        } else {
          this.pushStrPtrLen(stmt.iterVar);
          this.localGet(listLocal);
          this.localGet(idxLocal);
          this.call(FN.iter_get);
          this.call(FN.set_local);
        }

        this.emit(OP_BLOCK, BLOCK_VOID);
        const continueTarget = this.blockDepth;
        this.loopBreakDepths.push(breakTarget);
        this.loopContinueDepths.push(continueTarget);
        this.emitStmts(stmt.body);
        this.loopContinueDepths.pop();
        this.loopBreakDepths.pop();
        this.emit(OP_END);

        this.localGet(idxLocal);
        this.i32Const(1);
        this.emit(OP_I32_ADD);
        this.localSet(idxLocal);
        this.emit(OP_BR, ...uleb(0));
        this.emit(OP_END);
        this.emit(OP_END);
        return;
      }
      case "expr": {
        if (this.simdEmitter.tryEmitVoidStore(stmt.expr)) return;
        this.emitExpr(stmt.expr, false);
        this.emit(OP_DROP);
        return;
      }
    }
  }

  emitExpr(expr: Expr, tryMode: boolean): void {
    if (this.simdEmitter.tryEmitVoidStore(expr)) { this.i32Const(0); return; }
    if (this.simdEmitter.tryEmitScalarBool(expr)) { this.call(FN.bool_const); return; }
    if (this.simdEmitter.tryEmitScalarF64(expr)) { this.call(FN.float_const); return; }
    switch (expr.kind) {
      case "int":
        this.i64Const(BigInt(Math.trunc(expr.value)));
        this.call(FN.int_const);
        return;
      case "float":
        this.f64Const(expr.value);
        this.call(FN.float_const);
        return;
      case "bool":
        this.i32Const(expr.value ? 1 : 0);
        this.call(FN.bool_const);
        return;
      case "null":
        this.i32Const(0);
        return;
      case "bytes":
      case "raw":
        this.emitStrHandle(expr.value);
        return;
      case "bytes_lit":
        if (this.lm) {
          this.i32Const(this.pool.internLmBytes(expr.hex));
        } else {
          const al = this.allocI32();
          this.call(FN.list_new); this.localSet(al);
          this.localGet(al); this.emitStrHandle(expr.hex); this.call(FN.list_push); this.emit(OP_DROP);
          this.pushStrPtrLen("bytes"); this.pushStrPtrLen("hex.decode"); this.localGet(al); this.i32Const(0);
          this.call(FN.call_host);
        }
        return;
      case "string": {
        if (expr.parts.length === 0) {
          this.emitStrHandle("");
          return;
        }
        const first = expr.parts[0];
        if (first.kind === "text") this.emitStrHandle(first.value);
        else this.emitExpr(first.expr, false);
        for (let i = 1; i < expr.parts.length; i++) {
          const p = expr.parts[i];
          if (p.kind === "text") this.emitStrHandle(p.value);
          else this.emitExpr(p.expr, false);
          this.call(FN.str_concat);
        }
        return;
      }
      case "ident": {
        // Fast path: native WASM local slot (`f64` unboxed, `bool` i32, `var` param ref cell, or `i32` handle)
        const fSlot = this.f64Locals.get(expr.name);
        if (fSlot !== undefined) {
          this.localGet(fSlot);
          this.call(FN.box_f64);
          return;
        }
        const bSlot = this.boolLocals.get(expr.name);
        if (bSlot !== undefined) {
          this.localGet(bSlot);
          this.call(FN.bool_const);
          return;
        }
        const vpSlot = this.varParamSlots.get(expr.name);
        if (vpSlot !== undefined) {
          this.localGet(vpSlot);
          this.emit(OP_I32_LOAD, 0x02, 0x00);
          return;
        }
        const wSlot = this.wasmLocals.get(expr.name);
        if (wSlot !== undefined) {
          this.localGet(wSlot);
          return;
        }
        const dtIdx = this.durableTbufGlobals.get(expr.name);
        if (dtIdx !== undefined) {
          this.emit(OP_GLOBAL_GET, ...uleb(dtIdx));
          return;
        }
        const gIdx = this.numericRootGlobals.get(expr.name);
        if (gIdx !== undefined) {
          this.emit(OP_GLOBAL_GET, ...uleb(gIdx));
          this.call(FN.box_f64);
          return;
        }
        // Grammar / Frame name passed as an argument (e.g. parse(HttpLine)) resolves to its string name if not a var
        if (
          this.checked.manifest.grammars.some((g) => g.name === expr.name) ||
          this.checked.manifest.frames.some((f) => f.name === expr.name)
        ) {
          this.emitStrHandle(expr.name);
          return;
        }
        // Zero-arg read-only `view` evaluates live via `eval_view(viewIdx, 0)`
        const viewIdx = (this.checked.program.views ?? []).findIndex(
          (v) => v.name === expr.name && v.params.length === 0,
        );
        if (viewIdx >= 0) {
          this.i32Const(viewIdx);
          this.i32Const(0);
          this.call(this.evalViewFuncIdx);
          return;
        }
        this.pushStrPtrLen(expr.name);
        this.call(FN.get_var);
        return;
      }
      case "subject":
        if (this.f64PipeSubjects.length > 0) {
          this.localGet(this.f64PipeSubjects[this.f64PipeSubjects.length - 1]);
          this.call(FN.box_f64);
          return;
        }
        this.call(FN.get_subject);
        return;
      case "subject_prop":
        this.call(FN.get_subject);
        this.pushStrPtrLen(expr.prop);
        this.call(FN.get_prop);
        return;
      case "list":
      case "tuple": {
        const l = this.allocI32();
        this.call(FN.list_new);
        this.localSet(l);
        for (const it of expr.items) {
          this.localGet(l);
          if (it.kind === "spread") {
            this.emitExpr(it.expr, false);
            this.call(FN.list_extend);
          } else {
            this.emitExpr(it, false);
            this.call(FN.list_push);
          }
          this.emit(OP_DROP);
        }
        this.localGet(l);
        return;
      }
      case "spread":
        this.emitExpr(expr.expr, false);
        return;
      case "record": {
        const r = this.allocI32();
        this.call(FN.rec_new);
        this.localSet(r);
        for (const ent of expr.entries) {
          this.localGet(r);
          if (ent.spread) {
            this.emitExpr(ent.value, false);
            this.call(FN.rec_merge);
          } else {
            this.pushStrPtrLen(ent.key);
            this.emitExpr(ent.value, false);
            this.call(FN.rec_set);
          }
          this.emit(OP_DROP);
        }
        this.localGet(r);
        return;
      }
      case "struct_lit": {
        const decl = this.structDecls.get(expr.structName);
        if (decl && this.lm) {
          // Packed nominal struct in WASM linear memory (kind = 4, unboxed f64/bool slots, ZERO JS host calls!)
          const ptr = this.allocI32();
          this.i32Const(decl.byteSize);
          this.call(this.lm.alloc);
          this.localTee(ptr);
          this.i32Const(4);
          this.emit(OP_I32_STORE, 0x00, 0x00);
          this.localGet(ptr);
          this.i32Const(decl.id);
          this.emit(OP_I32_STORE, 0x00, 0x04);
          this.localGet(ptr);
          this.i32Const(decl.fields.length);
          this.emit(OP_I32_STORE, 0x00, 0x08);
          this.localGet(ptr);
          this.i32Const(decl.byteSize);
          this.emit(OP_I32_STORE, 0x00, 0x0c);
          const provided = new Map<string, Expr>();
          for (const f of expr.entries) provided.set(f.key, f.value);
          for (let i = 0; i < decl.fields.length; i++) {
            const fld = decl.fields[i];
            const valExpr = provided.get(fld.name) ?? fld.defaultExpr;
            this.localGet(ptr);
            if (fld.kind === "f") {
              if (valExpr) this.emitNumExpr(valExpr);
              else this.f64Const(0);
              this.emit(OP_F64_STORE, 0x00, ...uleb(fld.offset));
            } else if (fld.kind === "b") {
              if (valExpr) this.emitBoolExpr(valExpr);
              else this.i32Const(0);
              this.emit(OP_I32_STORE, 0x00, ...uleb(fld.offset));
            } else {
              if (valExpr) this.emitExpr(valExpr, false);
              else this.i32Const(0);
              this.emit(OP_I32_STORE, 0x00, ...uleb(fld.offset));
            }
          }
          this.localGet(ptr);
          this.i32Const(LM_TAG);
          this.emit(OP_I32_OR);
          return;
        }
        const r = this.allocI32();
        this.call(FN.rec_new);
        this.localSet(r);
        for (const f of expr.entries) {
          this.localGet(r);
          this.pushStrPtrLen(f.key);
          this.emitExpr(f.value, false);
          this.call(FN.rec_set);
          this.emit(OP_DROP);
        }
        this.localGet(r);
        return;
      }
      case "struct_with": {
        const stName = this.inferStructType(expr.base);
        const decl = stName ? this.structDecls.get(stName) : undefined;
        if (decl && this.lm) {
          const baseH = this.allocI32();
          const srcPtr = this.allocI32();
          const dstPtr = this.allocI32();
          this.emitExpr(expr.base, false);
          this.localTee(baseH);
          this.i32Const(LM_TAG);
          this.emit(OP_I32_AND);
          this.emit(OP_IF, VAL_I32);
          this.localGet(baseH);
          this.i32Const(LM_PTR_MASK);
          this.emit(OP_I32_AND);
          this.localSet(srcPtr);
          if (decl.hasSubtypes) {
            const szL = this.allocI32();
            const offL = this.allocI32();
            this.localGet(srcPtr);
            this.emit(OP_I32_LOAD, 0x00, 0x0c);
            this.localTee(szL);
            this.call(this.lm.alloc);
            this.localSet(dstPtr);
            this.i32Const(0);
            this.localSet(offL);
            this.emit(OP_BLOCK, BLOCK_VOID);
            this.emit(OP_LOOP, BLOCK_VOID);
            this.localGet(offL);
            this.localGet(szL);
            this.emit(OP_I32_GE_S);
            this.emit(OP_BR_IF, 1);
            this.localGet(dstPtr);
            this.localGet(offL);
            this.emit(OP_I32_ADD);
            this.localGet(srcPtr);
            this.localGet(offL);
            this.emit(OP_I32_ADD);
            this.emit(OP_I32_LOAD, 0x00, 0x00);
            this.emit(OP_I32_STORE, 0x00, 0x00);
            this.localGet(offL);
            this.i32Const(4);
            this.emit(OP_I32_ADD);
            this.localSet(offL);
            this.emit(OP_BR, 0);
            this.emit(OP_END);
            this.emit(OP_END);
          } else {
            this.i32Const(decl.byteSize);
            this.call(this.lm.alloc);
            this.localSet(dstPtr);
            for (let off = 0; off < decl.byteSize; off += 4) {
              this.localGet(dstPtr);
              this.localGet(srcPtr);
              this.emit(OP_I32_LOAD, 0x00, ...uleb(off));
              this.emit(OP_I32_STORE, 0x00, ...uleb(off));
            }
          }
          for (const f of expr.entries) {
            const fld = decl.fields.find((d) => d.name === f.key);
            if (!fld) continue;
            this.localGet(dstPtr);
            if (fld.kind === "f") {
              this.emitNumExpr(f.value);
              this.emit(OP_F64_STORE, 0x00, ...uleb(fld.offset));
            } else if (fld.kind === "b") {
              this.emitBoolExpr(f.value);
              this.emit(OP_I32_STORE, 0x00, ...uleb(fld.offset));
            } else {
              this.emitExpr(f.value, false);
              this.emit(OP_I32_STORE, 0x00, ...uleb(fld.offset));
            }
          }
          this.localGet(dstPtr);
          this.i32Const(LM_TAG);
          this.emit(OP_I32_OR);
          this.emit(OP_ELSE);
          const r = this.allocI32();
          this.call(FN.rec_new);
          this.localSet(r);
          this.localGet(r);
          this.localGet(baseH);
          this.call(FN.rec_merge);
          this.emit(OP_DROP);
          for (const f of expr.entries) {
            this.localGet(r);
            this.pushStrPtrLen(f.key);
            this.emitExpr(f.value, false);
            this.call(FN.rec_set);
            this.emit(OP_DROP);
          }
          this.localGet(r);
          this.emit(OP_END);
          return;
        }
        const r = this.allocI32();
        this.call(FN.rec_new);
        this.localSet(r);
        this.localGet(r);
        this.emitExpr(expr.base, false);
        this.call(FN.rec_merge);
        this.emit(OP_DROP);
        for (const f of expr.entries) {
          this.localGet(r);
          this.pushStrPtrLen(f.key);
          this.emitExpr(f.value, false);
          this.call(FN.rec_set);
          this.emit(OP_DROP);
        }
        this.localGet(r);
        return;
      }
      case "typed_array": {
        const elemKindMap: Record<string, number> = {
          u8: 0, i8: 1, u16: 2, i16: 3, u32: 4, i32: 5,
          u64: 6, i64: 7, f32: 8, f64: 9, bool: 10,
        };
        if (expr.soa && this.lm && this.structDecls.has(expr.elemType)) {
          // Columnar SoA layout in WASM linear memory: Struct of contiguous TypedBuf columns!
          const decl = this.structDecls.get(expr.elemType)!;
          const ptr = this.allocI32();
          const lenL = this.allocI32();
          const capL = this.allocI32();
          if (expr.sizeExpr) this.emitExprAsI32(expr.sizeExpr);
          else this.i32Const(0);
          this.localSet(lenL);
          if (expr.capExpr) this.emitExprAsI32(expr.capExpr);
          else this.localGet(lenL);
          this.localSet(capL);
          this.i32Const(12 + decl.fields.length * 4);
          this.call(this.lm.alloc);
          this.localTee(ptr);
          this.i32Const(4); this.emit(OP_I32_STORE, 0x00, 0x00);
          this.localGet(ptr); this.i32Const(decl.id); this.emit(OP_I32_STORE, 0x00, 0x04);
          this.localGet(ptr); this.i32Const(decl.fields.length); this.emit(OP_I32_STORE, 0x00, 0x08);
          for (let i = 0; i < decl.fields.length; i++) {
            const fBase = decl.fields[i].typeName.replace(/\?$/, "").trim();
            const fKind = elemKindMap[fBase] ?? 11;
            this.localGet(ptr);
            this.i32Const(fKind);
            this.localGet(lenL);
            this.localGet(capL);
            this.call(this.lm.tbuf_new);
            this.emit(OP_I32_STORE, 0x00, ...uleb(12 + i * 4));
          }
          this.localGet(ptr);
          this.i32Const(LM_TAG);
          this.emit(OP_I32_OR);
          return;
        }
        const kind = elemKindMap[expr.elemType] ?? 11;
        const arrL = this.allocI32();
        this.i32Const(kind);
        if (expr.sizeExpr) this.emitExprAsI32(expr.sizeExpr);
        else this.i32Const(0);
        if (expr.capExpr) this.emitExprAsI32(expr.capExpr);
        else if (expr.sizeExpr) this.emitExprAsI32(expr.sizeExpr);
        else this.i32Const(8);
        this.call(this.lm!.tbuf_new);
        this.localSet(arrL);
        if (expr.fillExpr) {
          this.localGet(arrL);
          this.emitExpr(expr.fillExpr, false);
          this.call(this.lm!.tbuf_fill);
        }
        this.localGet(arrL);
        return;
      }
      case "prop":
        if (expr.object.kind === "ident") {
          const ev = this.resolveEnumConst(expr.object.name, expr.prop);
          if (ev !== undefined) {
            this.i64Const(BigInt(ev));
            this.call(FN.int_const);
            return;
          }
        }
        // Direct zero-host-call column load or `.len` on `soa Struct[]` (ident or struct/object field!) in linear memory
        if (this.lm) {
          const soaStName = this.resolveSoaExprType(expr.object);
          if (soaStName) {
            const decl = this.structDecls.get(soaStName)!;
            if (expr.prop === "len") {
              this.emitExpr(expr.object, false);
              this.i32Const(LM_PTR_MASK); this.emit(OP_I32_AND);
              this.emit(OP_I32_LOAD, 0x00, 12); // col0 handle
              this.i32Const(LM_PTR_MASK); this.emit(OP_I32_AND);
              this.emit(OP_I32_LOAD, 0x00, 4); // col0.len
              this.call(FN.box_i32);
              return;
            }
            const fIdx = decl.fields.findIndex((f) => f.name === expr.prop);
            if (fIdx >= 0) {
              this.emitExpr(expr.object, false);
              this.i32Const(LM_PTR_MASK); this.emit(OP_I32_AND);
              this.emit(OP_I32_LOAD, 0x00, ...uleb(12 + fIdx * 4));
              return;
            }
          }
        }
        if (expr.prop === "len") {
          this.emitValLenI32(() => this.emitExpr(expr.object, false));
          this.call(FN.box_i32);
          return;
        }
        if (expr.prop === "pos") {
          const stNamePos = this.lm ? this.inferStructType(expr.object) : undefined;
          const hasStructPos = stNamePos ? Boolean(this.structDecls.get(stNamePos)?.fields.find((f) => f.name === "pos")) : false;
          if (!hasStructPos) {
            const objL = this.allocI32();
            const ptrL = this.allocI32();
            this.emitExpr(expr.object, false);
            this.localTee(objL);
            this.i32Const(LM_TAG);
            this.emit(OP_I32_AND);
            this.emit(OP_IF, VAL_I32);
            this.localGet(objL);
            this.i32Const(LM_PTR_MASK);
            this.emit(OP_I32_AND);
            this.localTee(ptrL);
            this.emit(OP_I32_LOAD, 0x00, 0x00);
            this.i32Const(3);
            this.emit(OP_I32_EQ);
            this.emit(OP_IF, VAL_I32);
            this.localGet(ptrL);
            this.emit(OP_I32_LOAD, 0x00, 0x04);
            this.call(FN.box_i32);
            this.emit(OP_ELSE);
            this.localGet(objL);
            this.pushStrPtrLen("pos");
            this.call(FN.get_prop);
            this.emit(OP_END);
            this.emit(OP_ELSE);
            this.localGet(objL);
            this.pushStrPtrLen("pos");
            this.call(FN.get_prop);
            this.emit(OP_END);
            return;
          }
        }
        if (this.lm) {
          const stName = this.inferStructType(expr.object);
          if (stName) {
            const fld = this.structDecls.get(stName)?.fields.find((f) => f.name === expr.prop);
            if (fld) {
              const objL = this.allocI32();
              this.emitExpr(expr.object, false);
              this.localTee(objL);
              this.i32Const(LM_TAG);
              this.emit(OP_I32_AND);
              this.emit(OP_IF, VAL_I32);
              this.localGet(objL);
              this.i32Const(LM_PTR_MASK);
              this.emit(OP_I32_AND);
              if (fld.kind === "f") {
                this.emit(OP_F64_LOAD, 0x00, ...uleb(fld.offset));
                this.call(FN.box_f64);
              } else if (fld.kind === "b") {
                this.emit(OP_I32_LOAD, 0x00, ...uleb(fld.offset));
                this.call(FN.bool_const);
              } else {
                this.emit(OP_I32_LOAD, 0x00, ...uleb(fld.offset));
              }
              this.emit(OP_ELSE);
              this.localGet(objL);
              this.pushStrPtrLen(expr.prop);
              this.call(FN.get_prop);
              this.emit(OP_END);
              return;
            }
          }
        }
        this.emitExpr(expr.object, false);
        this.pushStrPtrLen(expr.prop);
        this.call(FN.get_prop);
        return;
      case "index":
        // SoA row access `nodes[i]` / `a.fixes[i]` -> linear-memory Struct reconstructed from parallel columns!
        if (this.lm && expr.index.kind !== "range" && this.resolveSoaExprType(expr.object)) {
          const decl = this.structDecls.get(this.resolveSoaExprType(expr.object)!)!;
          const soaPtr = this.allocI32();
          const idxL = this.allocI32();
          const rowPtr = this.allocI32();
          this.emitExpr(expr.object, false);
          this.i32Const(LM_PTR_MASK); this.emit(OP_I32_AND);
          this.localSet(soaPtr);
          this.emitExprAsI32(expr.index);
          this.localSet(idxL);
          this.i32Const(decl.byteSize);
          this.call(this.lm.alloc);
          this.localTee(rowPtr);
          this.i32Const(4); this.emit(OP_I32_STORE, 0x00, 0x00);
          this.localGet(rowPtr); this.i32Const(decl.id); this.emit(OP_I32_STORE, 0x00, 0x04);
          this.localGet(rowPtr); this.i32Const(decl.fields.length); this.emit(OP_I32_STORE, 0x00, 0x08);
          this.localGet(rowPtr); this.i32Const(decl.byteSize); this.emit(OP_I32_STORE, 0x00, 0x0c);
          for (let i = 0; i < decl.fields.length; i++) {
            const fld = decl.fields[i];
            this.localGet(rowPtr);
            this.localGet(soaPtr);
            this.emit(OP_I32_LOAD, 0x00, ...uleb(12 + i * 4));
            this.localGet(idxL);
            if (fld.kind === "f") {
              this.call(this.lm.tbuf_get_f64);
              this.emit(OP_F64_STORE, 0x00, ...uleb(fld.offset));
            } else if (fld.kind === "b") {
              this.call(this.lm.tbuf_get_f64);
              this.f64Const(0);
              this.emit(OP_F64_NE);
              this.emit(OP_I32_STORE, 0x00, ...uleb(fld.offset));
            } else {
              this.call(this.lm.tbuf_get_h);
              this.emit(OP_I32_STORE, 0x00, ...uleb(fld.offset));
            }
          }
          this.localGet(rowPtr);
          this.i32Const(LM_TAG);
          this.emit(OP_I32_OR);
          return;
        }
        if (expr.index.kind === "range") {
          this.emitExpr(expr.object, false);
          this.emitExprAsI32(expr.index.start);
          this.emitExprAsI32(expr.index.end);
          if (expr.index.inclusive) {
            this.i32Const(1);
            this.emit(OP_I32_ADD);
          }
          this.call(this.lm ? this.lm.tbuf_slice : FN.str_slice3);
          return;
        }
        if (this.lm && this.isKnownNumeric(expr.index)) {
          this.emitExpr(expr.object, false);
          this.emitExprAsI32(expr.index);
          this.call(this.lm.tbuf_get_h);
          return;
        }
        this.emitExpr(expr.object, false);
        this.emitExpr(expr.index, false);
        this.call(FN.get_index);
        return;
      case "try":
        this.emitExpr(expr.expr, true);
        return;
      case "try_propagate": {
        const valLocal = this.allocI32();
        this.emitExpr(expr.expr, true);
        this.localTee(valLocal);
        if (this.activeTxErrLocal !== null) {
          this.i32Const(1);
          this.call(FN.check_propagate);
          this.emit(OP_IF, BLOCK_VOID);
          this.i32Const(1);
          this.localSet(this.activeTxErrLocal);
          this.emit(OP_END);
        } else if (this.activeTryErrLocal !== null && this.activeTryErrValLocal !== null) {
          this.i32Const(2);
          this.call(FN.check_propagate);
          this.emit(OP_IF, BLOCK_VOID);
          this.i32Const(1);
          this.localSet(this.activeTryErrLocal);
          this.localGet(valLocal);
          this.localSet(this.activeTryErrValLocal);
          this.emit(OP_END);
        } else if (this.inUserFn) {
          this.i32Const(2);
          this.call(FN.check_propagate);
          this.emit(OP_IF, BLOCK_VOID);
          for (let d = 0; d < this.activeWithDepth; d++) this.call(FN.within_pop);
          this.call(FN.pop_frame);
          this.localGet(valLocal);
          this.emit(OP_RETURN);
          this.emit(OP_END);
        } else {
          this.i32Const(0);
          this.call(FN.check_propagate);
          this.emit(OP_DROP);
        }
        this.localGet(valLocal);
        return;
      }
      case "try_block": {
        const resLocal = this.allocI32();
        const errFlag = this.allocI32();
        const errVal = this.allocI32();
        this.i32Const(0);
        this.localSet(resLocal);
        this.i32Const(0);
        this.localSet(errFlag);
        this.i32Const(0);
        this.localSet(errVal);

        const prevTryErr = this.activeTryErrLocal;
        const prevTryVal = this.activeTryErrValLocal;
        this.activeTryErrLocal = errFlag;
        this.activeTryErrValLocal = errVal;

        for (let i = 0; i < expr.body.length; i++) {
          const st = expr.body[i];
          this.localGet(errFlag);
          this.emit(OP_I32_EQZ);
          this.emit(OP_IF, BLOCK_VOID);
          if (i === expr.body.length - 1 && st.kind === "expr") {
            this.emitExpr(st.expr, true);
            this.localSet(resLocal);
            // If the final expression itself evaluated to { ok: false }, treat as caught error
            this.localGet(resLocal);
            this.i32Const(2);
            this.call(FN.check_propagate);
            this.emit(OP_IF, BLOCK_VOID);
            this.i32Const(1);
            this.localSet(errFlag);
            this.localGet(resLocal);
            this.localSet(errVal);
            this.emit(OP_END);
          } else {
            this.emitStmt(st);
          }
          this.emit(OP_END);
        }

        this.activeTryErrLocal = prevTryErr;
        this.activeTryErrValLocal = prevTryVal;

        const outLocal = this.allocI32();
        this.localGet(errFlag);
        this.emit(OP_IF, BLOCK_VOID);
        this.localGet(errVal);
        this.localSet(outLocal);
        this.emit(OP_ELSE);
        const recLocal = this.allocI32();
        this.call(FN.rec_new);
        this.localSet(recLocal);
        this.localGet(recLocal);
        this.pushStrPtrLen("ok");
        this.i32Const(1);
        this.call(FN.bool_const);
        this.call(FN.rec_set);
        this.emit(OP_DROP);
        this.localGet(recLocal);
        this.pushStrPtrLen("value");
        this.localGet(resLocal);
        this.call(FN.rec_set);
        this.emit(OP_DROP);
        this.localGet(recLocal);
        this.localSet(outLocal);
        this.emit(OP_END);
        this.localGet(outLocal);
        return;
      }
      case "transact": {
        const resLocal = this.allocI32();
        this.i32Const(0);
        this.localSet(resLocal);
        this.i32Const(expr.mode === "sandbox" ? 1 : 0);
        this.call(FN.tx_begin);
        const prevErr = this.activeTxErrLocal;
        const txErrLocal = this.allocI32();
        this.i32Const(0);
        this.localSet(txErrLocal);
        this.activeTxErrLocal = txErrLocal;
        this.emitScopedBlock(expr.body, false, resLocal);
        this.activeTxErrLocal = prevErr;
        this.localGet(resLocal);
        this.call(FN.tx_end);
        return;
      }
      case "within": {
        const budgetLocal = this.allocI32();
        this.call(FN.rec_new);
        this.localSet(budgetLocal);
        for (const b of expr.budget) {
          this.localGet(budgetLocal);
          this.pushStrPtrLen(b.key);
          this.emitExpr(b.value, false);
          this.call(FN.rec_set);
          this.emit(OP_DROP);
        }
        this.localGet(budgetLocal);
        this.call(FN.within_push);
        this.activeWithDepth++;
        const resLocal = this.allocI32();
        this.i32Const(0);
        this.localSet(resLocal);
        for (let i = 0; i < expr.body.length; i++) {
          const st = expr.body[i];
          if (i === expr.body.length - 1 && st.kind === "expr") {
            this.emitExpr(st.expr, false);
            this.localSet(resLocal);
          } else {
            this.emitStmt(st);
          }
        }
        this.activeWithDepth--;
        this.call(FN.within_pop);
        this.localGet(resLocal);
        return;
      }
      case "with_ctx": {
        // Resolve all runtime context entries (`budget`, `caps`, `flags`, `seed`)
        const budgetEntries: Array<[string, Expr]> = [];
        const capsEntries: Array<[string, Expr]> = [];
        const flagsEntries: Array<[string, Expr]> = [];
        let seedExpr: Expr | undefined;
        let cwdExpr: Expr | undefined;
        for (const ctx of expr.contexts) {
          for (const ent of this.policyTable.resolveRef(ctx)) {
            if (ent.kind === "budget") {
              for (const [k, v] of Object.entries(ent.args)) budgetEntries.push([k, v.value]);
            } else if (ent.kind === "caps") {
              for (const [k, v] of Object.entries(ent.args)) capsEntries.push([k, v.value]);
            } else if (ent.kind === "flags") {
              for (const [k, v] of Object.entries(ent.args)) flagsEntries.push([k, v.value]);
            } else if (ent.kind === "seed") {
              const s = ent.args._value ?? ent.args.seed;
              if (s) seedExpr = s.value;
            } else if (ent.kind === "cwd") {
              const d = ent.args._value ?? ent.args.path;
              if (d) cwdExpr = d.value;
            }
          }
        }
        const hasRuntime =
          budgetEntries.length > 0 ||
          capsEntries.length > 0 ||
          flagsEntries.length > 0 ||
          seedExpr !== undefined ||
          cwdExpr !== undefined;
        if (hasRuntime) {
          const ctxLocal = this.allocI32();
          this.call(FN.rec_new);
          this.localSet(ctxLocal);
          for (const [k, val] of budgetEntries) {
            this.localGet(ctxLocal);
            this.pushStrPtrLen(k);
            this.emitExpr(val, false);
            this.call(FN.rec_set);
            this.emit(OP_DROP);
          }
          if (capsEntries.length > 0) {
            const capsLocal = this.allocI32();
            this.call(FN.rec_new);
            this.localSet(capsLocal);
            for (const [k, val] of capsEntries) {
              this.localGet(capsLocal);
              this.pushStrPtrLen(k);
              this.emitExpr(val, false);
              this.call(FN.rec_set);
              this.emit(OP_DROP);
            }
            this.localGet(ctxLocal);
            this.pushStrPtrLen("__caps");
            this.localGet(capsLocal);
            this.call(FN.rec_set);
            this.emit(OP_DROP);
          }
          if (flagsEntries.length > 0) {
            const flagsLocal = this.allocI32();
            this.call(FN.rec_new);
            this.localSet(flagsLocal);
            for (const [k, val] of flagsEntries) {
              this.localGet(flagsLocal);
              this.pushStrPtrLen(k);
              this.emitExpr(val, false);
              this.call(FN.rec_set);
              this.emit(OP_DROP);
            }
            this.localGet(ctxLocal);
            this.pushStrPtrLen("__flags");
            this.localGet(flagsLocal);
            this.call(FN.rec_set);
            this.emit(OP_DROP);
          }
          if (seedExpr !== undefined) {
            this.localGet(ctxLocal);
            this.pushStrPtrLen("__seed");
            this.emitExpr(seedExpr, false);
            this.call(FN.rec_set);
            this.emit(OP_DROP);
          }
          if (cwdExpr !== undefined) {
            this.localGet(ctxLocal);
            this.pushStrPtrLen("__cwd");
            this.emitExpr(cwdExpr, false);
            this.call(FN.rec_set);
            this.emit(OP_DROP);
          }
          this.localGet(ctxLocal);
          this.call(FN.within_push);
          this.activeWithDepth++;
        }
        const resLocal = this.allocI32();
        this.i32Const(0);
        this.localSet(resLocal);
        for (let i = 0; i < expr.body.length; i++) {
          const st = expr.body[i];
          if (i === expr.body.length - 1 && st.kind === "expr") {
            this.emitExpr(st.expr, false);
            this.localSet(resLocal);
          } else {
            this.emitStmt(st);
          }
        }
        if (hasRuntime) {
          this.activeWithDepth--;
          this.call(FN.within_pop);
        }
        this.localGet(resLocal);
        return;
      }
      case "unary":
        if (expr.op === "!") {
          this.emitBoolExpr(expr.expr);
          this.emit(OP_I32_EQZ);
          this.call(FN.bool_const);
          return;
        }
        if (expr.op === "-" && this.isKnownNumeric(expr.expr)) {
          this.emitNumExpr(expr.expr);
          this.emit(OP_F64_NEG);
          this.call(FN.box_f64);
          return;
        }
        this.i32Const(UN_OP_CODES[expr.op]);
        this.emitExpr(expr.expr, false);
        this.call(FN.un_op);
        return;
      case "binary":
        if (expr.op === "&&" || expr.op === "||") {
          this.emitBoolExpr(expr);
          this.call(FN.bool_const);
          return;
        }
        if (
          (expr.op === "<" || expr.op === "<=" || expr.op === ">" || expr.op === ">=" || expr.op === "==" || expr.op === "!=") &&
          this.isKnownNumeric(expr.left) &&
          this.isKnownNumeric(expr.right)
        ) {
          this.emitBoolExpr(expr);
          this.call(FN.bool_const);
          return;
        }
        if (
          (expr.op === "-" || expr.op === "*" || expr.op === "/" || expr.op === "+") &&
          this.isKnownNumeric(expr.left) &&
          this.isKnownNumeric(expr.right)
        ) {
          this.emitNumExpr(expr);
          this.call(FN.box_f64);
          return;
        }
        this.i32Const(BIN_OP_CODES[expr.op]);
        this.emitExpr(expr.left, false);
        this.emitExpr(expr.right, false);
        this.call(FN.bin_op);
        return;
      case "range":
        this.emitExpr(expr.start, false);
        this.emitExpr(expr.end, false);
        this.i32Const(expr.inclusive ? 1 : 0);
        this.call(FN.range_new);
        return;
      case "quantifier":
        this.emitBoolExpr(expr);
        this.call(FN.bool_const);
        return;
      case "match":
        this.emitMatch(expr.subject, expr.arms);
        return;
      case "inline_wasm":
        this.emitInlineWasmRaw(expr, false);
        return;
      case "ternary": {
        const res = this.allocI32();
        this.emitBoolExpr(expr.cond);
        this.emit(OP_IF, BLOCK_VOID);
        this.emitExpr(expr.thenExpr, false);
        this.localSet(res);
        this.emit(OP_ELSE);
        this.emitExpr(expr.elseExpr, false);
        this.localSet(res);
        this.emit(OP_END);
        this.localGet(res);
        return;
      }
      case "cd": {
        const dirLocal = this.allocI32();
        this.emitExpr(expr.dir, false);
        this.localSet(dirLocal);
        this.localGet(dirLocal);
        this.call(FN.push_cwd);
        const res = this.allocI32();
        this.i32Const(0);
        this.localSet(res);
        for (let i = 0; i < expr.body.length; i++) {
          const st = expr.body[i];
          if (i === expr.body.length - 1 && st.kind === "expr") {
            this.emitExpr(st.expr, false);
            this.localSet(res);
          } else {
            this.emitStmt(st);
          }
        }
        this.call(FN.pop_cwd);
        this.localGet(res);
        return;
      }
      case "shell": {
        const argv = this.allocI32();
        this.call(FN.list_new);
        this.localSet(argv);
        for (const p of expr.parts) {
          this.localGet(argv);
          if (p.kind === "word") this.emitStrHandle(p.value);
          else this.emitExpr(p.expr, false);
          this.call(FN.list_push);
          this.emit(OP_DROP);
        }
        this.localGet(argv);
        this.i32Const(0);
        this.i32Const(tryMode ? 1 : 0);
        this.call(FN.call_shell);
        return;
      }
      case "call": {
        if (
          this.pool.execMode === "raw" &&
          expr.callee.kind === "ident" &&
          expr.callee.name.startsWith("__inv_check_") &&
          expr.args.length === 1
        ) {
          this.emitExpr(expr.args[0]!, tryMode);
          return;
        }
        // Built-in `inState(stateName)` / `in_state(stateName)` predicate for invariants & eventually!
        if (
          expr.callee.kind === "ident" &&
          (expr.callee.name === "inState" || expr.callee.name === "in_state") &&
          expr.args.length === 1
        ) {
          const arg = expr.args[0];
          const stateName =
            arg.kind === "ident"
              ? arg.name
              : arg.kind === "string" && arg.parts[0]?.kind === "text"
                ? arg.parts[0].value
                : "";
          this.pushStrPtrLen(stateName);
          this.call(FN.in_state);
          return;
        }

        // Direct or module-qualified user `fn` call (native typed WASM function call!)
        const directFn = this.lookupDirectFn(expr);
        if (directFn) {
          this.emitDirectFnCallRaw(directFn, expr);
          if (directFn.retAbi === "num") this.call(FN.box_f64);
          else if (directFn.retAbi === "bool") this.call(FN.bool_const);
          return;
        }

        // Typed `host fn` platform callback with runtime `ensures` contract checks
        if (expr.callee.kind === "ident") {
          const hf = (this.checked.program.hostFns ?? []).find((h) => h.name === expr.callee.name);
          if (hf) {
            const hArgs = this.allocI32();
            const paramLocals: Array<{ name: string; local: number }> = [];
            this.call(FN.list_new);
            this.localSet(hArgs);
            for (let i = 0; i < hf.params.length; i++) {
              const p = hf.params[i];
              const pLoc = this.allocI32();
              const named = expr.namedArgs.find((na) => na.name === p.name);
              if (named) this.emitExpr(named.value, false);
              else if (i < expr.args.length) this.emitExpr(expr.args[i], false);
              else if (p.defaultExpr) this.emitExpr(p.defaultExpr, false);
              else this.call(FN.null_const);
              this.localSet(pLoc);
              paramLocals.push({ name: p.name, local: pLoc });
              this.localGet(hArgs);
              this.localGet(pLoc);
              this.call(FN.list_push);
              this.emit(OP_DROP);
            }
            this.pushStrPtrLen("hostfn");
            this.pushStrPtrLen(hf.name);
            this.localGet(hArgs);
            this.i32Const(tryMode ? 1 : 0);
            this.call(FN.call_host);
            if (hf.ensures.length > 0 && this.mode !== "raw" && !tryMode) {
              const resLoc = this.allocI32();
              this.localSet(resLoc);
              this.call(FN.push_frame);
              this.pushStrPtrLen("result");
              this.localGet(resLoc);
              this.call(FN.set_local);
              const boundNames = ["result", ...paramLocals.map((pl) => pl.name)];
              for (const pl of paramLocals) {
                this.pushStrPtrLen(pl.name);
                this.localGet(pl.local);
                this.call(FN.set_local);
              }
              // Temporarily hide any outer unboxed locals with the same name so `ensures` reads the pushed frame locals
              const savedF64 = new Map<string, number>();
              const savedBool = new Map<string, number>();
              const savedWasm = new Map<string, number>();
              for (const bn of boundNames) {
                if (this.f64Locals.has(bn)) { savedF64.set(bn, this.f64Locals.get(bn)!); this.f64Locals.delete(bn); }
                if (this.boolLocals.has(bn)) { savedBool.set(bn, this.boolLocals.get(bn)!); this.boolLocals.delete(bn); }
                if (this.wasmLocals.has(bn)) { savedWasm.set(bn, this.wasmLocals.get(bn)!); this.wasmLocals.delete(bn); }
              }
              try {
                for (let ei = 0; ei < hf.ensures.length; ei++) {
                  this.emitBoolExpr(hf.ensures[ei]);
                  this.emit(OP_I32_EQZ);
                  this.emit(OP_IF, BLOCK_VOID);
                  this.call(FN.pop_frame);
                  const errArgs = this.allocI32();
                  this.call(FN.list_new);
                  this.localSet(errArgs);
                  this.localGet(errArgs);
                  this.emitStrHandle(hf.name);
                  this.call(FN.list_push);
                  this.emit(OP_DROP);
                  this.localGet(errArgs);
                  this.i32Const(ei + 1);
                  this.call(FN.box_i32);
                  this.call(FN.list_push);
                  this.emit(OP_DROP);
                  this.localGet(errArgs);
                  this.localGet(resLoc);
                  this.call(FN.list_push);
                  this.emit(OP_DROP);
                  this.pushStrPtrLen("builtin");
                  this.pushStrPtrLen("host_ensures_fail");
                  this.localGet(errArgs);
                  this.i32Const(0);
                  this.call(FN.call_host);
                  this.emit(OP_DROP);
                  this.emit(OP_END);
                }
              } finally {
                for (const [k, v] of savedF64) this.f64Locals.set(k, v);
                for (const [k, v] of savedBool) this.boolLocals.set(k, v);
                for (const [k, v] of savedWasm) this.wasmLocals.set(k, v);
              }
              this.call(FN.pop_frame);
              this.localGet(resLoc);
            }
            return;
          }
        }

        // Direct read-only `view` call (0-arg or parameterized, e.g. `qty("tea")`, `low_stock(5)`)
        if (expr.callee.kind === "ident") {
          const vIdx = (this.checked.program.views ?? []).findIndex((v) => v.name === expr.callee.name);
          if (vIdx >= 0) {
            const vw = (this.checked.program.views ?? [])[vIdx];
            const vArgs = this.allocI32();
            this.call(FN.list_new);
            this.localSet(vArgs);
            for (let i = 0; i < vw.params.length; i++) {
              const p = vw.params[i];
              const named = expr.namedArgs.find((na) => na.name === p.name);
              this.localGet(vArgs);
              if (named) {
                this.emitExpr(named.value, false);
              } else if (i < expr.args.length) {
                this.emitExpr(expr.args[i], false);
              } else if (p.defaultExpr) {
                this.emitExpr(p.defaultExpr, false);
              } else {
                this.i32Const(0);
              }
              this.call(FN.list_push);
              this.emit(OP_DROP);
            }
            this.i32Const(vIdx);
            this.localGet(vArgs);
            this.call(this.evalViewFuncIdx);
            return;
          }
        }

        // Direct WASM f64 bitcast intrinsics (zero host call!)
        if (
          expr.callee.kind === "prop" &&
          expr.callee.object.kind === "ident" &&
          expr.callee.object.name === "f64" &&
          expr.namedArgs.length === 0 &&
          ((["toBits", "fromBits", "bitsLo", "bitsHi", "truncSat", "truncSat32"].includes(expr.callee.prop) && expr.args.length === 1) ||
            (expr.callee.prop === "fromHalves" && expr.args.length === 2))
        ) {
          this.emitNumExpr(expr);
          this.call(FN.float_const);
          return;
        }

        // Direct WASM bitwise ops for math.bxor/band/bor/bshl/bshr (zero host call!)
        if (this.tryEmitMathBitwiseAsF64(expr)) {
          this.call(FN.float_const);
          return;
        }

        // v0.5 WASM linear-memory constructors: `str.builder(cap:)`, `bytes.builder(cap:)`, `bytes(...)`, `Cursor(...)`
        if (
          expr.callee.kind === "prop" &&
          expr.callee.object.kind === "ident" &&
          expr.callee.object.name === "str" &&
          expr.callee.prop === "builder"
        ) {
          const capArg = expr.namedArgs.find((na) => na.name === "cap")?.value ?? expr.args[0];
          if (capArg) this.emitExprAsI32(capArg);
          else this.i32Const(64);
          this.call(this.lm.str_builder_new);
          return;
        }
        if (
          expr.callee.kind === "prop" &&
          expr.callee.object.kind === "ident" &&
          expr.callee.object.name === "bytes" &&
          expr.callee.prop === "builder"
        ) {
          const capArg = expr.namedArgs.find((na) => na.name === "cap")?.value ?? expr.args[0];
          this.i32Const(0); // u8
          this.i32Const(0); // len
          if (capArg) this.emitExprAsI32(capArg);
          else this.i32Const(16);
          this.call(this.lm.tbuf_new);
          return;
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
            this.i32Const(0); this.i32Const(0); this.emitExprAsI32(capArg);
            this.call(this.lm.tbuf_new);
            return;
          }
          if (expr.args.length >= 1) {
            const srcL = this.allocI32();
            const blenL = this.allocI32();
            const tbL = this.allocI32();
            this.emitExpr(expr.args[0], false);
            this.localTee(srcL);
            this.i32Const(0); this.i32Const(0);
            this.call(FN.lm_copy_bytes);
            this.localSet(blenL);
            this.i32Const(0); this.localGet(blenL); this.localGet(blenL);
            this.call(this.lm.tbuf_new);
            this.localTee(tbL);
            this.localGet(blenL);
            this.i32Const(0);
            this.emit(OP_I32_GT_S);
            this.emit(OP_IF, BLOCK_VOID);
            this.localGet(srcL);
            this.localGet(tbL); this.i32Const(LM_PTR_MASK); this.emit(OP_I32_AND); this.emit(OP_I32_LOAD, 0x00, 0x10);
            this.localGet(blenL);
            this.call(FN.lm_copy_bytes);
            this.emit(OP_DROP);
            this.emit(OP_END);
            return;
          }
          this.i32Const(0); this.i32Const(0); this.i32Const(16);
          this.call(this.lm.tbuf_new);
          return;
        }
        if (expr.callee.kind === "ident" && expr.callee.name === "Cursor" && expr.args.length >= 1) {
          this.emitExpr(expr.args[0], false);
          this.call(this.lm.cursor_new);
          return;
        }
        if (this.lm && expr.callee.kind === "ident" && (expr.callee.name === "bitset" || expr.callee.name === "BitSet") && expr.args.length <= 1 && expr.namedArgs.length === 0) {
          if (expr.args.length === 1) this.emitExprAsI32(expr.args[0]); else this.i32Const(64);
          this.call(this.lm.bitset_new);
          return;
        }

        // v0.5 WASM linear-memory two-dot methods (`b.push.*`, `c.peek.byte`, `c.next.byte`, `c.skip.*`, `c.take.until`)
        if (expr.callee.kind === "prop" && expr.callee.object.kind === "prop") {
          const ns = expr.callee.object.prop;
          const m = expr.callee.prop;
          if (ns === "has" && m === "bit" && expr.args.length === 1) {
            this.emitExprAsU32(expr.callee.object.object);
            this.emitExprAsU32(expr.args[0]);
            this.emit(OP_I32_AND);
            this.i32Const(0);
            this.emit(OP_I32_NE);
            this.call(FN.bool_const);
            return;
          }
          if (this.lm) {
          if (ns === "push" && m === "byte" && expr.args.length === 1) {
            this.emitExpr(expr.callee.object.object, false);
            this.emitExprAsI32(expr.args[0]);
            this.call(this.lm.tbuf_push_byte);
            return;
          }
          if (ns === "push" && m === "int" && expr.args.length === 1) {
            this.emitExpr(expr.callee.object.object, false);
            this.emitNumExpr(expr.args[0]);
            this.call(this.lm.str_builder_push_int);
            return;
          }
          if (ns === "push" && m === "hex" && expr.args.length === 1) {
            this.emitExpr(expr.callee.object.object, false);
            this.emitNumExpr(expr.args[0]);
            this.call(this.lm.str_builder_push_hex);
            return;
          }
          const endianMap: Record<string, number> = {
            u16be: 0, u16le: 1, u32be: 2, u32le: 3, u64be: 4, u64le: 5, u24be: 6, u24le: 7,
            i16be: 8, i16le: 9, i32be: 10, i32le: 11,
          };
          if (ns === "push" && expr.args.length === 1 && m in endianMap) {
            this.emitExpr(expr.callee.object.object, false);
            this.i32Const(endianMap[m]);
            this.emitNumExpr(expr.args[0]);
            this.call(this.lm.bytes_push_endian);
            return;
          }
          if (ns === "as" && expr.args.length === 1 && m in endianMap) {
            this.emitExpr(expr.callee.object.object, false);
            this.i32Const(endianMap[m]);
            this.emitExprAsI32(expr.args[0]);
            this.call(this.lm.bytes_read_endian);
            this.call(FN.box_f64);
            return;
          }
          if (ns === "write" && expr.args.length === 2 && m in endianMap) {
            this.emitExpr(expr.callee.object.object, false);
            this.i32Const(endianMap[m]);
            this.emitExprAsI32(expr.args[0]);
            this.emitNumExpr(expr.args[1]);
            this.call(this.lm.bytes_write_endian);
            return;
          }
          if (ns === "utf8" && (m === "at" || m === "len") && expr.args.length === 1) {
            this.emitExpr(expr.callee.object.object, false);
            this.emitExprAsI32(expr.args[0]);
            this.call(m === "at" ? this.lm.bytes_utf8_at : this.lm.bytes_utf8_len);
            this.call(FN.box_i32);
            return;
          }
          if (ns === "peek" && m === "byte" && expr.args.length === 0) {
            this.emitExpr(expr.callee.object.object, false);
            this.call(this.lm.cursor_peek_byte);
            this.call(FN.box_i32);
            return;
          }
          if (ns === "next" && m === "byte" && expr.args.length === 0) {
            this.emitExpr(expr.callee.object.object, false);
            this.call(this.lm.cursor_next_byte);
            this.call(FN.box_i32);
            return;
          }
          if (ns === "skip" && m === "ws" && expr.args.length === 0) {
            this.emitExpr(expr.callee.object.object, false);
            this.call(this.lm.cursor_skip_ws);
            this.call(FN.box_i32);
            return;
          }
          if (ns === "skip" && m === "until" && expr.args.length === 1) {
            this.emitExpr(expr.callee.object.object, false);
            this.emitExprAsI32(expr.args[0]);
            this.call(this.lm.cursor_skip_until);
            this.call(FN.box_i32);
            return;
          }
          if (ns === "take" && m === "until" && expr.args.length === 1) {
            this.emitExpr(expr.callee.object.object, false);
            this.emitExprAsI32(expr.args[0]);
            this.call(this.lm.cursor_take_until);
            return;
          }
          if (ns === "find" && m === "last" && expr.args.length === 1 && expr.namedArgs.length === 0) {
            const oL = this.allocI32();
            const nL = this.allocI32();
            const rL = this.allocI32();
            this.emitExpr(expr.callee.object.object, false); this.localSet(oL);
            this.emitExpr(expr.args[0], false); this.localSet(nL);
            this.localGet(oL); this.localGet(nL); this.call(this.lm.bytes_find_last);
            this.localTee(rL); this.i32Const(-2); this.emit(OP_I32_NE);
            this.emit(OP_IF, VAL_I32);
            this.localGet(rL); this.call(FN.box_i32);
            this.emit(OP_ELSE);
            const lL = this.allocI32();
            this.call(FN.list_new); this.localTee(lL);
            this.localGet(oL); this.call(FN.list_push); this.emit(OP_DROP);
            this.localGet(lL); this.localGet(nL); this.call(FN.list_push); this.emit(OP_DROP);
            this.pushStrPtrLen("method"); this.pushStrPtrLen("find.last");
            this.localGet(lL); this.i32Const(tryMode ? 1 : 0); this.call(FN.call_host);
            this.emit(OP_END);
            return;
          }
          if (ns === "utf8" && m === "valid" && expr.args.length === 0 && expr.namedArgs.length === 0) {
            const oL = this.allocI32();
            const rL = this.allocI32();
            this.emitExpr(expr.callee.object.object, false); this.localSet(oL);
            this.localGet(oL); this.call(this.lm.bytes_utf8_valid);
            this.localTee(rL); this.i32Const(0); this.emit(OP_I32_GE_S);
            this.emit(OP_IF, VAL_I32);
            this.localGet(rL); this.call(FN.bool_const);
            this.emit(OP_ELSE);
            const lL = this.allocI32();
            this.call(FN.list_new); this.localTee(lL);
            this.localGet(oL); this.call(FN.list_push); this.emit(OP_DROP);
            this.pushStrPtrLen("method"); this.pushStrPtrLen("utf8.valid");
            this.localGet(lL); this.i32Const(tryMode ? 1 : 0); this.call(FN.call_host);
            this.emit(OP_END);
            return;
          }
          if (ns === "find" && m === "any" && (expr.args.length === 1 || expr.args.length === 2) && expr.namedArgs.length === 0) {
            const oL = this.allocI32();
            const setL = this.allocI32();
            const stL = this.allocI32();
            const rL = this.allocI32();
            this.emitExpr(expr.callee.object.object, false); this.localSet(oL);
            this.emitExpr(expr.args[0], false); this.localSet(setL);
            if (expr.args.length === 2) this.emitExprAsI32(expr.args[1]); else this.i32Const(0);
            this.localSet(stL);
            this.localGet(oL); this.localGet(setL); this.localGet(stL);
            this.call(this.lm.bytes_find_any);
            this.localTee(rL); this.i32Const(-2); this.emit(OP_I32_NE);
            this.emit(OP_IF, VAL_I32);
            this.localGet(rL); this.call(FN.box_i32);
            this.emit(OP_ELSE);
            const lL = this.allocI32();
            this.call(FN.list_new); this.localTee(lL);
            this.localGet(oL); this.call(FN.list_push); this.emit(OP_DROP);
            this.localGet(lL); this.localGet(setL); this.call(FN.list_push); this.emit(OP_DROP);
            if (expr.args.length === 2) {
              this.localGet(lL); this.localGet(stL); this.call(FN.box_i32); this.call(FN.list_push); this.emit(OP_DROP);
            }
            this.pushStrPtrLen("method"); this.pushStrPtrLen("find.any");
            this.localGet(lL); this.i32Const(tryMode ? 1 : 0); this.call(FN.call_host);
            this.emit(OP_END);
            return;
          }
          if (ns === "find" && m === "bytes" && (expr.args.length === 1 || expr.args.length === 2) && expr.namedArgs.length === 0) {
            const oL = this.allocI32();
            const pL = this.allocI32();
            const stL = this.allocI32();
            const rL = this.allocI32();
            this.emitExpr(expr.callee.object.object, false); this.localSet(oL);
            this.emitExpr(expr.args[0], false); this.localSet(pL);
            if (expr.args.length === 2) this.emitExprAsI32(expr.args[1]); else this.i32Const(0);
            this.localSet(stL);
            this.localGet(oL); this.localGet(pL); this.localGet(stL);
            this.call(this.lm.bytes_find_bytes);
            this.localTee(rL); this.i32Const(-2); this.emit(OP_I32_NE);
            this.emit(OP_IF, VAL_I32);
            this.localGet(rL); this.call(FN.box_i32);
            this.emit(OP_ELSE);
            const lL = this.allocI32();
            this.call(FN.list_new); this.localTee(lL);
            this.localGet(oL); this.call(FN.list_push); this.emit(OP_DROP);
            this.localGet(lL); this.localGet(pL); this.call(FN.list_push); this.emit(OP_DROP);
            if (expr.args.length === 2) {
              this.localGet(lL); this.localGet(stL); this.call(FN.box_i32); this.call(FN.list_push); this.emit(OP_DROP);
            }
            this.pushStrPtrLen("method"); this.pushStrPtrLen("find.bytes");
            this.localGet(lL); this.i32Const(tryMode ? 1 : 0); this.call(FN.call_host);
            this.emit(OP_END);
            return;
          }
          if (ns === "hex" && m === "encode" && expr.args.length === 0 && expr.namedArgs.length === 0) {
            const oL = this.allocI32();
            const rL = this.allocI32();
            this.emitExpr(expr.callee.object.object, false); this.localSet(oL);
            this.localGet(oL); this.call(this.lm.bytes_hex_encode);
            this.localTee(rL);
            this.emit(OP_IF, VAL_I32);
            this.localGet(rL);
            this.emit(OP_ELSE);
            const lL = this.allocI32();
            this.call(FN.list_new); this.localTee(lL);
            this.localGet(oL); this.call(FN.list_push); this.emit(OP_DROP);
            this.pushStrPtrLen("method"); this.pushStrPtrLen("hex.encode");
            this.localGet(lL); this.i32Const(tryMode ? 1 : 0); this.call(FN.call_host);
            this.emit(OP_END);
            return;
          }
          if (
            ns === "hex" &&
            m === "decode" &&
            expr.callee.object.object.kind === "ident" &&
            expr.callee.object.object.name === "bytes" &&
            !this.isShadowedLocal("bytes") &&
            expr.args.length === 1 &&
            expr.namedArgs.length === 0
          ) {
            const aL = this.allocI32();
            const rL = this.allocI32();
            this.emitExpr(expr.args[0], false); this.localSet(aL);
            this.localGet(aL); this.call(this.lm.bytes_hex_decode);
            this.localTee(rL);
            this.emit(OP_IF, VAL_I32);
            this.localGet(rL);
            this.emit(OP_ELSE);
            const lL = this.allocI32();
            this.call(FN.list_new); this.localTee(lL);
            this.localGet(aL); this.call(FN.list_push); this.emit(OP_DROP);
            this.pushStrPtrLen("bytes"); this.pushStrPtrLen("hex.decode");
            this.localGet(lL); this.i32Const(tryMode ? 1 : 0); this.call(FN.call_host);
            this.emit(OP_END);
            return;
          }
          if (ns === "base64" && m === "encode" && expr.args.length === 0 && expr.namedArgs.length === 0) {
            const oL = this.allocI32();
            const rL = this.allocI32();
            this.emitExpr(expr.callee.object.object, false); this.localSet(oL);
            this.localGet(oL); this.i32Const(0); this.call(this.lm.bytes_base64_encode);
            this.localTee(rL);
            this.emit(OP_IF, VAL_I32);
            this.localGet(rL);
            this.emit(OP_ELSE);
            const lL = this.allocI32();
            this.call(FN.list_new); this.localTee(lL);
            this.localGet(oL); this.call(FN.list_push); this.emit(OP_DROP);
            this.pushStrPtrLen("method"); this.pushStrPtrLen("base64.encode");
            this.localGet(lL); this.i32Const(tryMode ? 1 : 0); this.call(FN.call_host);
            this.emit(OP_END);
            return;
          }
          if (
            ns === "base64" &&
            m === "decode" &&
            expr.callee.object.object.kind === "ident" &&
            expr.callee.object.object.name === "bytes" &&
            !this.isShadowedLocal("bytes") &&
            expr.args.length === 1 &&
            expr.namedArgs.length === 0
          ) {
            const aL = this.allocI32();
            const rL = this.allocI32();
            this.emitExpr(expr.args[0], false); this.localSet(aL);
            this.localGet(aL); this.i32Const(0); this.call(this.lm.bytes_base64_decode);
            this.localTee(rL);
            this.emit(OP_IF, VAL_I32);
            this.localGet(rL);
            this.emit(OP_ELSE);
            const lL = this.allocI32();
            this.call(FN.list_new); this.localTee(lL);
            this.localGet(aL); this.call(FN.list_push); this.emit(OP_DROP);
            this.pushStrPtrLen("bytes"); this.pushStrPtrLen("base64.decode");
            this.localGet(lL); this.i32Const(tryMode ? 1 : 0); this.call(FN.call_host);
            this.emit(OP_END);
            return;
          }
          if (
            expr.callee.object.object.kind === "prop" &&
            expr.callee.object.object.prop === "base64" &&
            ns === "url" &&
            m === "encode" &&
            expr.args.length === 0 &&
            expr.namedArgs.length === 0
          ) {
            const oL = this.allocI32();
            const rL = this.allocI32();
            this.emitExpr(expr.callee.object.object.object, false); this.localSet(oL);
            this.localGet(oL); this.i32Const(1); this.call(this.lm.bytes_base64_encode);
            this.localTee(rL);
            this.emit(OP_IF, VAL_I32);
            this.localGet(rL);
            this.emit(OP_ELSE);
            const lL = this.allocI32();
            this.call(FN.list_new); this.localTee(lL);
            this.localGet(oL); this.call(FN.list_push); this.emit(OP_DROP);
            this.pushStrPtrLen("method"); this.pushStrPtrLen("base64.url.encode");
            this.localGet(lL); this.i32Const(tryMode ? 1 : 0); this.call(FN.call_host);
            this.emit(OP_END);
            return;
          }
          if (
            expr.callee.object.object.kind === "prop" &&
            expr.callee.object.object.prop === "base64" &&
            ns === "url" &&
            m === "decode" &&
            expr.callee.object.object.object.kind === "ident" &&
            expr.callee.object.object.object.name === "bytes" &&
            !this.isShadowedLocal("bytes") &&
            expr.args.length === 1 &&
            expr.namedArgs.length === 0
          ) {
            const aL = this.allocI32();
            const rL = this.allocI32();
            this.emitExpr(expr.args[0], false); this.localSet(aL);
            this.localGet(aL); this.i32Const(1); this.call(this.lm.bytes_base64_decode);
            this.localTee(rL);
            this.emit(OP_IF, VAL_I32);
            this.localGet(rL);
            this.emit(OP_ELSE);
            const lL = this.allocI32();
            this.call(FN.list_new); this.localTee(lL);
            this.localGet(aL); this.call(FN.list_push); this.emit(OP_DROP);
            this.pushStrPtrLen("bytes"); this.pushStrPtrLen("base64.url.decode");
            this.localGet(lL); this.i32Const(tryMode ? 1 : 0); this.call(FN.call_host);
            this.emit(OP_END);
            return;
          }
          if (ns === "take" && m === "digits" && expr.args.length === 0 && expr.namedArgs.length === 0) {
            const oL = this.allocI32();
            const rL = this.allocI32();
            this.emitExpr(expr.callee.object.object, false); this.localSet(oL);
            this.localGet(oL); this.call(this.lm.cursor_take_digits);
            this.localTee(rL);
            this.emit(OP_IF, VAL_I32);
            this.localGet(rL);
            this.emit(OP_ELSE);
            const lL = this.allocI32();
            this.call(FN.list_new); this.localTee(lL);
            this.localGet(oL); this.call(FN.list_push); this.emit(OP_DROP);
            this.pushStrPtrLen("method"); this.pushStrPtrLen("take.digits");
            this.localGet(lL); this.i32Const(tryMode ? 1 : 0); this.call(FN.call_host);
            this.emit(OP_END);
            return;
          }
          if (ns === "take" && m === "ident" && expr.args.length === 0 && expr.namedArgs.length === 0) {
            const oL = this.allocI32();
            const rL = this.allocI32();
            this.emitExpr(expr.callee.object.object, false); this.localSet(oL);
            this.localGet(oL); this.call(this.lm.cursor_take_ident);
            this.localTee(rL);
            this.emit(OP_IF, VAL_I32);
            this.localGet(rL);
            this.emit(OP_ELSE);
            const lL = this.allocI32();
            this.call(FN.list_new); this.localTee(lL);
            this.localGet(oL); this.call(FN.list_push); this.emit(OP_DROP);
            this.pushStrPtrLen("method"); this.pushStrPtrLen("take.ident");
            this.localGet(lL); this.i32Const(tryMode ? 1 : 0); this.call(FN.call_host);
            this.emit(OP_END);
            return;
          }
          if (
            expr.callee.object.object.kind === "prop" &&
            expr.callee.object.object.prop === "take" &&
            ns === "until" &&
            m === "any" &&
            expr.args.length === 1 &&
            expr.namedArgs.length === 0
          ) {
            const oL = this.allocI32();
            const sL = this.allocI32();
            const rL = this.allocI32();
            this.emitExpr(expr.callee.object.object.object, false); this.localSet(oL);
            this.emitExpr(expr.args[0], false); this.localSet(sL);
            this.localGet(oL); this.localGet(sL); this.call(this.lm.cursor_take_until_any);
            this.localTee(rL);
            this.emit(OP_IF, VAL_I32);
            this.localGet(rL);
            this.emit(OP_ELSE);
            const lL = this.allocI32();
            this.call(FN.list_new); this.localTee(lL);
            this.localGet(oL); this.call(FN.list_push); this.emit(OP_DROP);
            this.localGet(lL); this.localGet(sL); this.call(FN.list_push); this.emit(OP_DROP);
            this.pushStrPtrLen("method"); this.pushStrPtrLen("take.until.any");
            this.localGet(lL); this.i32Const(tryMode ? 1 : 0); this.call(FN.call_host);
            this.emit(OP_END);
            return;
          }
          if (
            expr.callee.object.object.kind === "prop" &&
            expr.callee.object.object.prop === "skip" &&
            ns === "while" &&
            m === "in" &&
            expr.args.length === 1 &&
            expr.namedArgs.length === 0
          ) {
            const oL = this.allocI32();
            const sL = this.allocI32();
            const rL = this.allocI32();
            this.emitExpr(expr.callee.object.object.object, false); this.localSet(oL);
            this.emitExpr(expr.args[0], false); this.localSet(sL);
            this.localGet(oL); this.localGet(sL); this.call(this.lm.cursor_skip_while_in);
            this.localTee(rL); this.i32Const(0); this.emit(OP_I32_GE_S);
            this.emit(OP_IF, VAL_I32);
            this.localGet(rL); this.call(FN.box_i32);
            this.emit(OP_ELSE);
            const lL = this.allocI32();
            this.call(FN.list_new); this.localTee(lL);
            this.localGet(oL); this.call(FN.list_push); this.emit(OP_DROP);
            this.localGet(lL); this.localGet(sL); this.call(FN.list_push); this.emit(OP_DROP);
            this.pushStrPtrLen("method"); this.pushStrPtrLen("skip.while.in");
            this.localGet(lL); this.i32Const(tryMode ? 1 : 0); this.call(FN.call_host);
            this.emit(OP_END);
            return;
          }
          if (ns === "trim" && (m === "start" || m === "end") && expr.args.length === 0 && expr.namedArgs.length === 0) {
            const oL = this.allocI32();
            const rL = this.allocI32();
            this.emitExpr(expr.callee.object.object, false); this.localSet(oL);
            this.localGet(oL); this.i32Const(m === "start" ? 1 : 2); this.call(this.lm.str_trim);
            this.localTee(rL);
            this.emit(OP_IF, VAL_I32);
            this.localGet(rL);
            this.emit(OP_ELSE);
            const lL = this.allocI32();
            this.call(FN.list_new); this.localTee(lL);
            this.localGet(oL); this.call(FN.list_push); this.emit(OP_DROP);
            this.pushStrPtrLen("method"); this.pushStrPtrLen(m === "start" ? "trim.start" : "trim.end");
            this.localGet(lL); this.i32Const(tryMode ? 1 : 0); this.call(FN.call_host);
            this.emit(OP_END);
            return;
          }
          if (ns === "is" && (m === "ascii" || m === "blank" || m === "int") && expr.args.length === 0 && expr.namedArgs.length === 0) {
            const oL = this.allocI32();
            const rL = this.allocI32();
            this.emitExpr(expr.callee.object.object, false); this.localSet(oL);
            this.localGet(oL); this.call(m === "ascii" ? this.lm.str_is_ascii : m === "blank" ? this.lm.str_is_blank : this.lm.str_is_int);
            this.localTee(rL); this.i32Const(0); this.emit(OP_I32_GE_S);
            this.emit(OP_IF, VAL_I32);
            this.localGet(rL); this.call(FN.bool_const);
            this.emit(OP_ELSE);
            const lL = this.allocI32();
            this.call(FN.list_new); this.localTee(lL);
            this.localGet(oL); this.call(FN.list_push); this.emit(OP_DROP);
            this.pushStrPtrLen("method"); this.pushStrPtrLen(m === "ascii" ? "is.ascii" : m === "blank" ? "is.blank" : "is.int");
            this.localGet(lL); this.i32Const(tryMode ? 1 : 0); this.call(FN.call_host);
            this.emit(OP_END);
            return;
          }
          if (ns === "uri" && (m === "encode" || m === "decode") && expr.args.length === 0 && expr.namedArgs.length === 0) {
            const oL = this.allocI32();
            const rL = this.allocI32();
            this.emitExpr(expr.callee.object.object, false); this.localSet(oL);
            this.localGet(oL); this.call(m === "encode" ? this.lm.str_uri_encode : this.lm.str_uri_decode);
            this.localTee(rL);
            this.emit(OP_IF, VAL_I32);
            this.localGet(rL);
            this.emit(OP_ELSE);
            const lL = this.allocI32();
            this.call(FN.list_new); this.localTee(lL);
            this.localGet(oL); this.call(FN.list_push); this.emit(OP_DROP);
            this.pushStrPtrLen("method"); this.pushStrPtrLen(m === "encode" ? "uri.encode" : "uri.decode");
            this.localGet(lL); this.i32Const(tryMode ? 1 : 0); this.call(FN.call_host);
            this.emit(OP_END);
            return;
          }
          if (ns === "first" && (m === "one" || m === "zero") && expr.args.length === 0 && expr.namedArgs.length === 0) {
            const oL = this.allocI32();
            const rL = this.allocI32();
            this.emitExpr(expr.callee.object.object, false); this.localSet(oL);
            this.localGet(oL);
            this.call(m === "one" ? this.lm.bitset_first_one : this.lm.bitset_first_zero);
            this.localTee(rL); this.i32Const(-2); this.emit(OP_I32_NE);
            this.emit(OP_IF, VAL_I32);
            this.localGet(rL); this.call(FN.box_i32);
            this.emit(OP_ELSE);
            const lL = this.allocI32();
            this.call(FN.list_new); this.localTee(lL);
            this.localGet(oL); this.call(FN.list_push); this.emit(OP_DROP);
            this.pushStrPtrLen("method"); this.pushStrPtrLen(m === "one" ? "first.one" : "first.zero");
            this.localGet(lL); this.i32Const(tryMode ? 1 : 0); this.call(FN.call_host);
            this.emit(OP_END);
            return;
          }
          if (ns === "strip" && (m === "prefix" || m === "suffix") && expr.args.length === 1 && expr.namedArgs.length === 0) {
            const oL = this.allocI32();
            const aL = this.allocI32();
            const rL = this.allocI32();
            this.emitExpr(expr.callee.object.object, false); this.localSet(oL);
            this.emitExpr(expr.args[0], false); this.localSet(aL);
            this.localGet(oL); this.localGet(aL); this.i32Const(m === "suffix" ? 1 : 0);
            this.call(this.lm.str_strip);
            this.localTee(rL); this.i32Const(-1); this.emit(OP_I32_NE);
            this.emit(OP_IF, VAL_I32);
            this.localGet(rL);
            this.emit(OP_ELSE);
            const lL = this.allocI32();
            this.call(FN.list_new); this.localTee(lL);
            this.localGet(oL); this.call(FN.list_push); this.emit(OP_DROP);
            this.localGet(lL); this.localGet(aL); this.call(FN.list_push); this.emit(OP_DROP);
            this.pushStrPtrLen("method"); this.pushStrPtrLen(m === "suffix" ? "strip.suffix" : "strip.prefix");
            this.localGet(lL); this.i32Const(tryMode ? 1 : 0); this.call(FN.call_host);
            this.emit(OP_END);
            return;
          }
          if (ns === "heap" && m === "push" && expr.args.length === 1 && expr.namedArgs.length === 0) {
            const oL = this.allocI32();
            const vL = this.allocF64();
            const rL = this.allocI32();
            this.emitExpr(expr.callee.object.object, false); this.localSet(oL);
            this.emitNumExpr(expr.args[0]); this.localSet(vL);
            this.localGet(oL); this.localGet(vL); this.call(this.lm.tbuf_heap_push);
            this.localTee(rL);
            this.emit(OP_IF, VAL_I32);
            this.localGet(rL);
            this.emit(OP_ELSE);
            const lL = this.allocI32();
            this.call(FN.list_new); this.localTee(lL);
            this.localGet(oL); this.call(FN.list_push); this.emit(OP_DROP);
            this.localGet(lL); this.localGet(vL); this.call(FN.box_f64); this.call(FN.list_push); this.emit(OP_DROP);
            this.pushStrPtrLen("method"); this.pushStrPtrLen("heap.push");
            this.localGet(lL); this.i32Const(tryMode ? 1 : 0); this.call(FN.call_host);
            this.emit(OP_END);
            return;
          }
          if (ns === "heap" && m === "pop" && expr.args.length === 0 && expr.namedArgs.length === 0) {
            const oL = this.allocI32();
            const rL = this.allocI32();
            this.emitExpr(expr.callee.object.object, false); this.localSet(oL);
            this.localGet(oL); this.call(this.lm.tbuf_heap_pop);
            this.localTee(rL); this.i32Const(-1); this.emit(OP_I32_NE);
            this.emit(OP_IF, VAL_I32);
            this.localGet(rL);
            this.emit(OP_ELSE);
            const lL = this.allocI32();
            this.call(FN.list_new); this.localTee(lL);
            this.localGet(oL); this.call(FN.list_push); this.emit(OP_DROP);
            this.pushStrPtrLen("method"); this.pushStrPtrLen("heap.pop");
            this.localGet(lL); this.i32Const(tryMode ? 1 : 0); this.call(FN.call_host);
            this.emit(OP_END);
            return;
          }
          if (ns === "parse" && (m === "i64" || m === "u64" || m === "hex") && expr.args.length === 0 && expr.namedArgs.length === 0) {
            const oL = this.allocI32();
            const rL = this.allocI32();
            this.emitExpr(expr.callee.object.object, false); this.localSet(oL);
            this.localGet(oL);
            if (m === "hex") {
              this.call(this.lm.str_parse_hex);
            } else {
              this.i32Const(m === "i64" ? 1 : 0);
              this.call(this.lm.str_parse_dec);
            }
            this.localTee(rL); this.i32Const(-1); this.emit(OP_I32_NE);
            this.emit(OP_IF, VAL_I32);
            this.localGet(rL);
            this.emit(OP_ELSE);
            const lL = this.allocI32();
            this.call(FN.list_new); this.localTee(lL);
            this.localGet(oL); this.call(FN.list_push); this.emit(OP_DROP);
            this.pushStrPtrLen("method"); this.pushStrPtrLen(`parse.${m}`);
            this.localGet(lL); this.i32Const(tryMode ? 1 : 0); this.call(FN.call_host);
            this.emit(OP_END);
            return;
          }
          if (ns === "eq" && m === "nocase" && expr.args.length === 1 && expr.namedArgs.length === 0) {
            const oL = this.allocI32();
            const aL = this.allocI32();
            const rL = this.allocI32();
            this.emitExpr(expr.callee.object.object, false); this.localSet(oL);
            this.emitExpr(expr.args[0], false); this.localSet(aL);
            this.localGet(oL); this.localGet(aL); this.call(this.lm.str_eq_nocase);
            this.localTee(rL); this.i32Const(0); this.emit(OP_I32_GE_S);
            this.emit(OP_IF, VAL_I32);
            this.localGet(rL); this.call(FN.bool_const);
            this.emit(OP_ELSE);
            const lL = this.allocI32();
            this.call(FN.list_new); this.localTee(lL);
            this.localGet(oL); this.call(FN.list_push); this.emit(OP_DROP);
            this.localGet(lL); this.localGet(aL); this.call(FN.list_push); this.emit(OP_DROP);
            this.pushStrPtrLen("method"); this.pushStrPtrLen("eq.nocase");
            this.localGet(lL); this.i32Const(tryMode ? 1 : 0); this.call(FN.call_host);
            this.emit(OP_END);
            return;
          }
          }
        }

        // Direct specialized WASM imports & linear-memory methods (ZERO JS calls for linear-memory objects!)
        if (this.isNonCapMethodCall(expr)) {
          const m = expr.callee.prop;
          const obj = expr.callee.object;
          if (this.lm && m === "push" && expr.args.length === 1) {
            const pushSoaSt = this.resolveSoaExprType(obj);
            if (pushSoaSt) {
              const decl = this.structDecls.get(pushSoaSt)!;
              const soaH = this.allocI32();
              const soaPtr = this.allocI32();
              const rowH = this.allocI32();
              this.emitExpr(obj, false);
              this.localTee(soaH);
              this.i32Const(LM_PTR_MASK); this.emit(OP_I32_AND);
              this.localSet(soaPtr);
              this.emitExpr(expr.args[0], false);
              this.localSet(rowH);
              for (let i = 0; i < decl.fields.length; i++) {
                this.localGet(soaPtr);
                this.emit(OP_I32_LOAD, 0x00, ...uleb(12 + i * 4));
                this.localGet(rowH);
                this.pushStrPtrLen(decl.fields[i].name);
                this.call(FN.get_prop);
                this.call(this.lm.tbuf_push_h);
                this.emit(OP_DROP);
              }
              this.localGet(soaH);
              return;
            }
            this.emitExpr(obj, false);
            this.emitExpr(expr.args[0], false);
            this.call(this.lm.tbuf_push_h);
            return;
          }
          if (this.lm && m === "pop" && expr.args.length === 0) {
            const oL = this.allocI32();
            this.emitExpr(obj, false);
            this.localTee(oL);
            this.i32Const(LM_TAG);
            this.emit(OP_I32_AND);
            this.emit(OP_IF, VAL_I32);
            this.localGet(oL);
            this.call(this.lm.tbuf_pop);
            this.emit(OP_ELSE);
            const lL = this.allocI32();
            this.call(FN.list_new);
            this.localTee(lL);
            this.localGet(oL);
            this.call(FN.list_push);
            this.emit(OP_DROP);
            this.pushStrPtrLen("method");
            this.pushStrPtrLen("pop");
            this.localGet(lL);
            this.i32Const(0);
            this.call(FN.call_host);
            this.emit(OP_END);
            return;
          }
          if (this.lm && m === "swap" && expr.args.length === 2) {
            const oL = this.allocI32();
            const iL = this.allocI32();
            const jL = this.allocI32();
            this.emitExpr(obj, false);
            this.localSet(oL);
            this.emitExprAsI32(expr.args[0]);
            this.localSet(iL);
            this.emitExprAsI32(expr.args[1]);
            this.localSet(jL);
            this.localGet(oL);
            this.i32Const(LM_TAG);
            this.emit(OP_I32_AND);
            this.emit(OP_IF, BLOCK_VOID);
            this.localGet(oL);
            this.localGet(iL);
            this.localGet(jL);
            this.call(this.lm.tbuf_swap);
            this.emit(OP_ELSE);
            const lL = this.allocI32();
            this.call(FN.list_new);
            this.localTee(lL);
            this.localGet(oL);
            this.call(FN.list_push);
            this.emit(OP_DROP);
            this.localGet(lL);
            this.localGet(iL);
            this.call(FN.box_i32);
            this.call(FN.list_push);
            this.emit(OP_DROP);
            this.localGet(lL);
            this.localGet(jL);
            this.call(FN.box_i32);
            this.call(FN.list_push);
            this.emit(OP_DROP);
            this.pushStrPtrLen("method");
            this.pushStrPtrLen("swap");
            this.localGet(lL);
            this.i32Const(0);
            this.call(FN.call_host);
            this.emit(OP_DROP);
            this.emit(OP_END);
            this.localGet(oL);
            return;
          }
          if (this.lm && m === "fill" && expr.args.length === 1) {
            const oL = this.allocI32();
            const vL = this.allocI32();
            this.emitExpr(obj, false);
            this.localSet(oL);
            this.emitExpr(expr.args[0], false);
            this.localSet(vL);
            this.localGet(oL);
            this.i32Const(LM_TAG);
            this.emit(OP_I32_AND);
            this.emit(OP_IF, BLOCK_VOID);
            this.localGet(oL);
            this.localGet(vL);
            this.call(this.lm.tbuf_fill);
            this.emit(OP_ELSE);
            const lL = this.allocI32();
            this.call(FN.list_new);
            this.localTee(lL);
            this.localGet(oL);
            this.call(FN.list_push);
            this.emit(OP_DROP);
            this.localGet(lL);
            this.localGet(vL);
            this.call(FN.list_push);
            this.emit(OP_DROP);
            this.pushStrPtrLen("method");
            this.pushStrPtrLen("fill");
            this.localGet(lL);
            this.i32Const(0);
            this.call(FN.call_host);
            this.emit(OP_DROP);
            this.emit(OP_END);
            this.localGet(oL);
            return;
          }
          if (this.lm && m === "extend" && expr.args.length === 1) {
            this.emitExpr(obj, false);
            this.emitExpr(expr.args[0], false);
            this.call(this.lm.tbuf_extend);
            return;
          }
          if (this.lm && m === "append" && expr.args.length === 1) {
            const oL = this.allocI32();
            const aL = this.allocI32();
            this.emitExpr(obj, false);
            this.localTee(oL);
            this.emitExpr(expr.args[0], false);
            this.localSet(aL);
            this.i32Const(LM_TAG);
            this.emit(OP_I32_AND);
            this.emit(OP_IF, VAL_I32);
            this.localGet(oL);
            this.localGet(aL);
            this.call(this.lm.tbuf_extend);
            this.emit(OP_ELSE);
            const lL = this.allocI32();
            this.call(FN.list_new);
            this.localTee(lL);
            this.localGet(oL);
            this.call(FN.list_push);
            this.emit(OP_DROP);
            this.localGet(lL);
            this.localGet(aL);
            this.call(FN.list_push);
            this.emit(OP_DROP);
            this.pushStrPtrLen("method");
            this.pushStrPtrLen("append");
            this.localGet(lL);
            this.i32Const(tryMode ? 1 : 0);
            this.call(FN.call_host);
            this.emit(OP_END);
            return;
          }
          if (this.lm && m === "consume" && expr.args.length === 1) {
            this.emitExpr(obj, false);
            this.emitExprAsI32(expr.args[0]);
            this.call(this.lm.tbuf_consume);
            return;
          }
          if (this.lm && m === "align" && (expr.args.length === 1 || expr.args.length === 2)) {
            this.emitExpr(obj, false);
            this.emitExprAsI32(expr.args[0]);
            if (expr.args.length === 2) this.emitExprAsI32(expr.args[1]); else this.i32Const(0);
            this.call(this.lm.bytes_align);
            return;
          }
          if (this.lm && (m === "resize" && expr.args.length === 1 || m === "clear" && expr.args.length === 0)) {
            const rszSoaSt = this.resolveSoaExprType(obj);
            if (rszSoaSt) {
              const decl = this.structDecls.get(rszSoaSt)!;
              const soaH = this.allocI32();
              const soaPtr = this.allocI32();
              const newLenL = this.allocI32();
              this.emitExpr(obj, false);
              this.localTee(soaH);
              this.i32Const(LM_PTR_MASK); this.emit(OP_I32_AND);
              this.localSet(soaPtr);
              if (m === "resize") this.emitExprAsI32(expr.args[0]); else this.i32Const(0);
              this.localSet(newLenL);
              for (let i = 0; i < decl.fields.length; i++) {
                this.localGet(soaPtr);
                this.emit(OP_I32_LOAD, 0x00, ...uleb(12 + i * 4));
                this.localGet(newLenL);
                this.call(this.lm.tbuf_resize);
                this.emit(OP_DROP);
              }
              this.localGet(soaH);
              return;
            }
            this.emitExpr(obj, false);
            if (m === "resize") this.emitExprAsI32(expr.args[0]); else this.i32Const(0);
            this.call(this.lm.tbuf_resize);
            return;
          }
          if (this.lm && m === "get" && expr.args.length === 1) {
            if (this.isKnownNumeric(expr.args[0])) {
              this.emitExpr(obj, false);
              this.emitExprAsI32(expr.args[0]);
              this.call(this.lm.tbuf_get_h);
              return;
            }
            this.emitExpr(obj, false);
            this.emitExpr(expr.args[0], false);
            this.call(FN.get_index);
            return;
          }
          if (this.lm && (m === "bytes" || m === "build" || m === "finish") && expr.args.length === 0) {
            this.emitExpr(obj, false);
            return;
          }
          if (this.lm && (m === "str" || m === "toString") && expr.args.length === 0) {
            this.emitExpr(obj, false);
            this.call(this.lm.str_builder_str);
            return;
          }
          if (this.lm && expr.args.length === 1 && ["u16be", "u16le", "u24be", "u24le", "u32be", "u32le", "u64be", "u64le"].includes(m)) {
            const endianMap: Record<string, number> = { u16be: 0, u16le: 1, u32be: 2, u32le: 3, u64be: 4, u64le: 5, u24be: 6, u24le: 7 };
            this.emitExpr(obj, false);
            this.i32Const(endianMap[m]);
            this.emitExprAsI32(expr.args[0]);
            this.call(this.lm.bytes_read_endian);
            this.call(FN.box_f64);
            return;
          }
          if (this.lm && m === "remaining" && expr.args.length === 0) {
            const p = this.allocI32();
            this.emitExpr(obj, false);
            this.i32Const(LM_PTR_MASK);
            this.emit(OP_I32_AND);
            this.localTee(p);
            this.emit(OP_I32_LOAD, 0x00, 0x08);
            this.localGet(p);
            this.emit(OP_I32_LOAD, 0x00, 0x04);
            this.emit(OP_I32_SUB);
            this.call(FN.box_i32);
            return;
          }
          if (this.lm && m === "eof" && expr.args.length === 0) {
            const p = this.allocI32();
            this.emitExpr(obj, false);
            this.i32Const(LM_PTR_MASK);
            this.emit(OP_I32_AND);
            this.localTee(p);
            this.emit(OP_I32_LOAD, 0x00, 0x04);
            this.localGet(p);
            this.emit(OP_I32_LOAD, 0x00, 0x08);
            this.emit(OP_I32_GE_U);
            this.call(FN.bool_const);
            return;
          }
          if (this.lm && m === "eat" && expr.args.length === 1) {
            this.emitExpr(obj, false);
            this.emitExpr(expr.args[0], false);
            this.call(this.lm.cursor_eat);
            this.call(FN.bool_const);
            return;
          }
          if ((m === "indexOf" || m === "find") && (expr.args.length === 1 || expr.args.length === 2)) {
            if (this.lm) {
              const oL = this.allocI32();
              const nL = this.allocI32();
              const sL = this.allocI32();
              const rL = this.allocI32();
              this.emitExpr(obj, false);
              this.localSet(oL);
              this.emitExpr(expr.args[0], false);
              this.localSet(nL);
              if (expr.args.length === 2) this.emitExprAsI32(expr.args[1]);
              else this.i32Const(0);
              this.localSet(sL);
              this.localGet(oL);
              this.localGet(nL);
              this.localGet(sL);
              this.call(m === "find" ? this.lm.bytes_find_byte : this.lm.bytes_find_bytes);
              this.localTee(rL);
              this.i32Const(-2);
              this.emit(OP_I32_EQ);
              this.emit(OP_IF, VAL_I32);
              if (m === "find") {
                this.localGet(oL); this.localGet(nL); this.localGet(sL);
                this.call(this.lm.bytes_find_bytes);
                this.localTee(rL);
                this.i32Const(-2);
                this.emit(OP_I32_EQ);
                this.emit(OP_IF, VAL_I32);
                this.localGet(oL); this.localGet(nL); this.localGet(sL);
                this.call(FN.str_index_of);
                this.emit(OP_ELSE);
                this.localGet(rL);
                this.emit(OP_END);
              } else {
                this.localGet(oL); this.localGet(nL); this.localGet(sL);
                this.call(FN.str_index_of);
              }
              this.emit(OP_ELSE);
              this.localGet(rL);
              this.emit(OP_END);
              this.call(FN.box_i32);
              return;
            }
            this.emitExpr(obj, false);
            this.emitExpr(expr.args[0], false);
            if (expr.args.length === 2) this.emitExprAsI32(expr.args[1]);
            else this.i32Const(0);
            this.call(FN.str_index_of);
            this.call(FN.box_i32);
            return;
          }
          if (this.lm && m === "count" && expr.args.length === 1) {
            const oL = this.allocI32();
            const nL = this.allocI32();
            const rL = this.allocI32();
            this.emitExpr(obj, false);
            this.localSet(oL);
            this.emitExpr(expr.args[0], false);
            this.localSet(nL);
            this.localGet(oL);
            this.localGet(nL);
            this.call(this.lm.bytes_count);
            this.localTee(rL);
            this.i32Const(0);
            this.emit(OP_I32_GE_S);
            this.emit(OP_IF, VAL_I32);
            this.localGet(rL);
            this.call(FN.box_i32);
            this.emit(OP_ELSE);
            const lL = this.allocI32();
            this.call(FN.list_new);
            this.localTee(lL);
            this.localGet(oL);
            this.call(FN.list_push);
            this.emit(OP_DROP);
            this.localGet(lL);
            this.localGet(nL);
            this.call(FN.list_push);
            this.emit(OP_DROP);
            this.pushStrPtrLen("method");
            this.pushStrPtrLen("count");
            this.localGet(lL);
            this.i32Const(tryMode ? 1 : 0);
            this.call(FN.call_host);
            this.emit(OP_END);
            return;
          }
          if (this.lm && m === "eq" && expr.args.length === 1) {
            const oL = this.allocI32();
            const aL = this.allocI32();
            const rL = this.allocI32();
            this.emitExpr(obj, false);
            this.localSet(oL);
            this.emitExpr(expr.args[0], false);
            this.localSet(aL);
            this.localGet(oL);
            this.localGet(aL);
            this.call(this.lm.bytes_eq);
            this.localTee(rL);
            this.i32Const(0);
            this.emit(OP_I32_GE_S);
            this.emit(OP_IF, VAL_I32);
            this.localGet(rL);
            this.call(FN.bool_const);
            this.emit(OP_ELSE);
            const lL = this.allocI32();
            this.call(FN.list_new);
            this.localTee(lL);
            this.localGet(oL);
            this.call(FN.list_push);
            this.emit(OP_DROP);
            this.localGet(lL);
            this.localGet(aL);
            this.call(FN.list_push);
            this.emit(OP_DROP);
            this.pushStrPtrLen("method");
            this.pushStrPtrLen("eq");
            this.localGet(lL);
            this.i32Const(tryMode ? 1 : 0);
            this.call(FN.call_host);
            this.emit(OP_END);
            return;
          }
          if (this.lm && m === "xor" && expr.args.length === 1) {
            const oL = this.allocI32();
            const aL = this.allocI32();
            const rL = this.allocI32();
            this.emitExpr(obj, false);
            this.localSet(oL);
            this.emitExpr(expr.args[0], false);
            this.localSet(aL);
            this.localGet(oL);
            this.localGet(aL);
            this.call(this.lm.bytes_xor);
            this.localTee(rL);
            this.emit(OP_IF, VAL_I32);
            this.localGet(rL);
            this.emit(OP_ELSE);
            const lL = this.allocI32();
            this.call(FN.list_new);
            this.localTee(lL);
            this.localGet(oL);
            this.call(FN.list_push);
            this.emit(OP_DROP);
            this.localGet(lL);
            this.localGet(aL);
            this.call(FN.list_push);
            this.emit(OP_DROP);
            this.pushStrPtrLen("method");
            this.pushStrPtrLen("xor");
            this.localGet(lL);
            this.i32Const(tryMode ? 1 : 0);
            this.call(FN.call_host);
            this.emit(OP_END);
            return;
          }
          if (m === "slice" && expr.args.length === 1) {
            this.emitExpr(obj, false);
            this.emitExprAsI32(expr.args[0]);
            this.call(FN.str_slice2);
            return;
          }
          if (m === "slice" && expr.args.length === 2) {
            this.emitExpr(obj, false);
            this.emitExprAsI32(expr.args[0]);
            this.emitExprAsI32(expr.args[1]);
            this.call(FN.str_slice3);
            return;
          }
          if (this.lm && m === "cmp" && expr.args.length === 1) {
            const oL = this.allocI32();
            const aL = this.allocI32();
            const rL = this.allocI32();
            this.emitExpr(obj, false); this.localSet(oL);
            this.emitExpr(expr.args[0], false); this.localSet(aL);
            this.localGet(oL); this.localGet(aL); this.call(this.lm.bytes_cmp);
            this.localTee(rL); this.i32Const(-2); this.emit(OP_I32_NE);
            this.emit(OP_IF, VAL_I32);
            this.localGet(rL); this.call(FN.box_i32);
            this.emit(OP_ELSE);
            const lL = this.allocI32();
            this.call(FN.list_new); this.localTee(lL);
            this.localGet(oL); this.call(FN.list_push); this.emit(OP_DROP);
            this.localGet(lL); this.localGet(aL); this.call(FN.list_push); this.emit(OP_DROP);
            this.pushStrPtrLen("method"); this.pushStrPtrLen("cmp");
            this.localGet(lL); this.i32Const(tryMode ? 1 : 0); this.call(FN.call_host);
            this.emit(OP_END);
            return;
          }
          if (m === "starts" && expr.args.length === 1) {
            if (this.lm) {
              const oL = this.allocI32();
              const aL = this.allocI32();
              const rL = this.allocI32();
              this.emitExpr(obj, false); this.localSet(oL);
              this.emitExpr(expr.args[0], false); this.localSet(aL);
              this.localGet(oL); this.localGet(aL); this.call(this.lm.bytes_starts);
              this.localTee(rL); this.i32Const(0); this.emit(OP_I32_GE_S);
              this.emit(OP_IF, VAL_I32);
              this.localGet(rL);
              this.emit(OP_ELSE);
              this.localGet(oL); this.localGet(aL); this.call(FN.str_starts);
              this.emit(OP_END);
              this.call(FN.bool_const);
              return;
            }
            this.emitExpr(obj, false);
            this.emitExpr(expr.args[0], false);
            this.call(FN.str_starts);
            this.call(FN.bool_const);
            return;
          }
          if (m === "ends" && expr.args.length === 1) {
            if (this.lm) {
              const oL = this.allocI32();
              const aL = this.allocI32();
              const rL = this.allocI32();
              this.emitExpr(obj, false); this.localSet(oL);
              this.emitExpr(expr.args[0], false); this.localSet(aL);
              this.localGet(oL); this.localGet(aL); this.call(this.lm.bytes_ends);
              this.localTee(rL); this.i32Const(0); this.emit(OP_I32_GE_S);
              this.emit(OP_IF, VAL_I32);
              this.localGet(rL);
              this.emit(OP_ELSE);
              this.localGet(oL); this.localGet(aL); this.call(FN.str_ends);
              this.emit(OP_END);
              this.call(FN.bool_const);
              return;
            }
            this.emitExpr(obj, false);
            this.emitExpr(expr.args[0], false);
            this.call(FN.str_ends);
            this.call(FN.bool_const);
            return;
          }
          if (
            (m === "charCode" || (m === "byte" && !(obj.kind === "prop" && obj.prop === "push"))) &&
            expr.args.length <= 1
          ) {
            this.emitExpr(obj, false);
            if (expr.args.length === 1) this.emitExprAsI32(expr.args[0]);
            else this.i32Const(0);
            this.call(FN.str_char_code);
            this.call(FN.box_i32);
            return;
          }
          if (m === "trim" && expr.args.length === 0) {
            if (this.lm) {
              const oL = this.allocI32();
              const rL = this.allocI32();
              this.emitExpr(obj, false); this.localSet(oL);
              this.localGet(oL); this.i32Const(0); this.call(this.lm.str_trim);
              this.localTee(rL);
              this.emit(OP_IF, VAL_I32);
              this.localGet(rL);
              this.emit(OP_ELSE);
              this.localGet(oL); this.call(FN.str_trim);
              this.emit(OP_END);
              return;
            }
            this.emitExpr(obj, false);
            this.call(FN.str_trim);
            return;
          }
          if (this.lm && (m === "lower" || m === "upper") && expr.args.length === 0 && expr.namedArgs.length === 0) {
            const oL = this.allocI32();
            const rL = this.allocI32();
            this.emitExpr(obj, false); this.localSet(oL);
            this.localGet(oL); this.i32Const(m === "upper" ? 1 : 0); this.call(this.lm.str_case);
            this.localTee(rL);
            this.emit(OP_IF, VAL_I32);
            this.localGet(rL);
            this.emit(OP_ELSE);
            const lL = this.allocI32();
            this.call(FN.list_new); this.localTee(lL);
            this.localGet(oL); this.call(FN.list_push); this.emit(OP_DROP);
            this.pushStrPtrLen("method"); this.pushStrPtrLen(m);
            this.localGet(lL); this.i32Const(tryMode ? 1 : 0); this.call(FN.call_host);
            this.emit(OP_END);
            return;
          }
          if (this.lm && m === "replace" && expr.args.length === 2 && expr.namedArgs.length === 0) {
            const oL = this.allocI32();
            const fL = this.allocI32();
            const tL = this.allocI32();
            const rL = this.allocI32();
            this.emitExpr(obj, false); this.localSet(oL);
            this.emitExpr(expr.args[0], false); this.localSet(fL);
            this.emitExpr(expr.args[1], false); this.localSet(tL);
            this.localGet(oL); this.localGet(fL); this.localGet(tL);
            this.call(this.lm.str_replace_1b);
            this.localTee(rL);
            this.emit(OP_IF, VAL_I32);
            this.localGet(rL);
            this.emit(OP_ELSE);
            const lL = this.allocI32();
            this.call(FN.list_new); this.localTee(lL);
            this.localGet(oL); this.call(FN.list_push); this.emit(OP_DROP);
            this.localGet(lL); this.localGet(fL); this.call(FN.list_push); this.emit(OP_DROP);
            this.localGet(lL); this.localGet(tL); this.call(FN.list_push); this.emit(OP_DROP);
            this.pushStrPtrLen("method"); this.pushStrPtrLen("replace");
            this.localGet(lL); this.i32Const(tryMode ? 1 : 0); this.call(FN.call_host);
            this.emit(OP_END);
            return;
          }
          if (m === "split" && expr.args.length === 1) {
            this.emitExpr(obj, false);
            this.emitExpr(expr.args[0], false);
            this.call(FN.str_split);
            return;
          }
          if (m === "has" && expr.args.length === 1) {
            this.emitExpr(obj, false);
            this.emitExpr(expr.args[0], false);
            this.call(FN.val_has);
            this.call(FN.bool_const);
            return;
          }
          if (m === "set" && expr.args.length === 2) {
            this.emitExpr(obj, false);
            this.emitExpr(expr.args[0], false);
            this.emitExpr(expr.args[1], false);
            this.call(FN.rec_set_dyn);
            return;
          }
          if (this.lm && (m === "set" || m === "clear") && expr.args.length === 1 && expr.namedArgs.length === 0) {
            const oL = this.allocI32();
            const iL = this.allocI32();
            const rL = this.allocI32();
            this.emitExpr(obj, false); this.localSet(oL);
            this.emitExprAsI32(expr.args[0]); this.localSet(iL);
            this.localGet(oL); this.localGet(iL);
            this.call(m === "set" ? this.lm.bitset_set : this.lm.bitset_clear);
            this.localTee(rL);
            this.emit(OP_IF, VAL_I32);
            this.localGet(rL);
            this.emit(OP_ELSE);
            const lL = this.allocI32();
            this.call(FN.list_new); this.localTee(lL);
            this.localGet(oL); this.call(FN.list_push); this.emit(OP_DROP);
            this.localGet(lL); this.localGet(iL); this.call(FN.box_i32); this.call(FN.list_push); this.emit(OP_DROP);
            this.pushStrPtrLen("method"); this.pushStrPtrLen(m);
            this.localGet(lL); this.i32Const(tryMode ? 1 : 0); this.call(FN.call_host);
            this.emit(OP_END);
            return;
          }
          if (this.lm && m === "test" && expr.args.length === 1 && expr.namedArgs.length === 0) {
            const oL = this.allocI32();
            const iL = this.allocI32();
            const rL = this.allocI32();
            this.emitExpr(obj, false); this.localSet(oL);
            this.emitExprAsI32(expr.args[0]); this.localSet(iL);
            this.localGet(oL); this.localGet(iL); this.call(this.lm.bitset_test);
            this.localTee(rL); this.i32Const(0); this.emit(OP_I32_GE_S);
            this.emit(OP_IF, VAL_I32);
            this.localGet(rL); this.call(FN.bool_const);
            this.emit(OP_ELSE);
            const lL = this.allocI32();
            this.call(FN.list_new); this.localTee(lL);
            this.localGet(oL); this.call(FN.list_push); this.emit(OP_DROP);
            this.localGet(lL); this.localGet(iL); this.call(FN.box_i32); this.call(FN.list_push); this.emit(OP_DROP);
            this.pushStrPtrLen("method"); this.pushStrPtrLen("test");
            this.localGet(lL); this.i32Const(tryMode ? 1 : 0); this.call(FN.call_host);
            this.emit(OP_END);
            return;
          }
          if (this.lm && m === "count" && expr.args.length === 0 && expr.namedArgs.length === 0) {
            const oL = this.allocI32();
            const rL = this.allocI32();
            this.emitExpr(obj, false); this.localSet(oL);
            this.localGet(oL); this.call(this.lm.bitset_count);
            this.localTee(rL); this.i32Const(0); this.emit(OP_I32_GE_S);
            this.emit(OP_IF, VAL_I32);
            this.localGet(rL); this.call(FN.box_i32);
            this.emit(OP_ELSE);
            const lL = this.allocI32();
            this.call(FN.list_new); this.localTee(lL);
            this.localGet(oL); this.call(FN.list_push); this.emit(OP_DROP);
            this.pushStrPtrLen("method"); this.pushStrPtrLen("count");
            this.localGet(lL); this.i32Const(tryMode ? 1 : 0); this.call(FN.call_host);
            this.emit(OP_END);
            return;
          }
          if (this.lm && (m === "and" || m === "or") && expr.args.length === 1 && expr.namedArgs.length === 0) {
            const oL = this.allocI32();
            const bL = this.allocI32();
            const rL = this.allocI32();
            this.emitExpr(obj, false); this.localSet(oL);
            this.emitExpr(expr.args[0], false); this.localSet(bL);
            this.localGet(oL); this.localGet(bL); this.i32Const(m === "or" ? 1 : 0);
            this.call(this.lm.bitset_binop);
            this.localTee(rL);
            this.emit(OP_IF, VAL_I32);
            this.localGet(rL);
            this.emit(OP_ELSE);
            const lL = this.allocI32();
            this.call(FN.list_new); this.localTee(lL);
            this.localGet(oL); this.call(FN.list_push); this.emit(OP_DROP);
            this.localGet(lL); this.localGet(bL); this.call(FN.list_push); this.emit(OP_DROP);
            this.pushStrPtrLen("method"); this.pushStrPtrLen(m);
            this.localGet(lL); this.i32Const(tryMode ? 1 : 0); this.call(FN.call_host);
            this.emit(OP_END);
            return;
          }
          if (this.lm && (m === "before" || m === "after") && expr.args.length === 1 && expr.namedArgs.length === 0) {
            const oL = this.allocI32();
            const aL = this.allocI32();
            const rL = this.allocI32();
            this.emitExpr(obj, false); this.localSet(oL);
            this.emitExpr(expr.args[0], false); this.localSet(aL);
            this.localGet(oL); this.localGet(aL); this.i32Const(m === "after" ? 1 : 0);
            this.call(this.lm.str_before_after);
            this.localTee(rL);
            this.emit(OP_IF, VAL_I32);
            this.localGet(rL);
            this.emit(OP_ELSE);
            const lL = this.allocI32();
            this.call(FN.list_new); this.localTee(lL);
            this.localGet(oL); this.call(FN.list_push); this.emit(OP_DROP);
            this.localGet(lL); this.localGet(aL); this.call(FN.list_push); this.emit(OP_DROP);
            this.pushStrPtrLen("method"); this.pushStrPtrLen(m);
            this.localGet(lL); this.i32Const(tryMode ? 1 : 0); this.call(FN.call_host);
            this.emit(OP_END);
            return;
          }
          if (this.lm && m === "xxhash32" && expr.args.length <= 1 && expr.namedArgs.length === 0) {
            const oL = this.allocI32();
            const sL = this.allocI32();
            const rL = this.allocF64();
            this.emitExpr(obj, false); this.localSet(oL);
            if (expr.args.length === 1) this.emitExprAsU32(expr.args[0]); else this.i32Const(0);
            this.localSet(sL);
            this.localGet(oL); this.localGet(sL); this.call(this.lm.bytes_xxhash32);
            this.localTee(rL); this.f64Const(0); this.emit(OP_F64_GE);
            this.emit(OP_IF, VAL_I32);
            this.localGet(rL); this.call(FN.box_f64);
            this.emit(OP_ELSE);
            const lL = this.allocI32();
            this.call(FN.list_new); this.localTee(lL);
            this.localGet(oL); this.call(FN.list_push); this.emit(OP_DROP);
            if (expr.args.length === 1) {
              this.localGet(lL); this.localGet(sL); this.emit(OP_F64_CONVERT_I32_U); this.call(FN.box_f64); this.call(FN.list_push); this.emit(OP_DROP);
            }
            this.pushStrPtrLen("method"); this.pushStrPtrLen("xxhash32");
            this.localGet(lL); this.i32Const(tryMode ? 1 : 0); this.call(FN.call_host);
            this.emit(OP_END);
            return;
          }
          if (this.lm && m === "xxhash64" && expr.args.length <= 1 && expr.namedArgs.length === 0) {
            const oL = this.allocI32();
            const sL = this.allocI32();
            const rL = this.allocI32();
            this.emitExpr(obj, false); this.localSet(oL);
            if (expr.args.length === 1) this.emitExprAsU32(expr.args[0]); else this.i32Const(0);
            this.localSet(sL);
            this.localGet(oL); this.localGet(sL); this.call(this.lm.bytes_xxhash64);
            this.localTee(rL);
            this.emit(OP_IF, VAL_I32);
            this.localGet(rL);
            this.emit(OP_ELSE);
            const lL = this.allocI32();
            this.call(FN.list_new); this.localTee(lL);
            this.localGet(oL); this.call(FN.list_push); this.emit(OP_DROP);
            if (expr.args.length === 1) {
              this.localGet(lL); this.localGet(sL); this.emit(OP_F64_CONVERT_I32_U); this.call(FN.box_f64); this.call(FN.list_push); this.emit(OP_DROP);
            }
            this.pushStrPtrLen("method"); this.pushStrPtrLen("xxhash64");
            this.localGet(lL); this.i32Const(tryMode ? 1 : 0); this.call(FN.call_host);
            this.emit(OP_END);
            return;
          }
          if (this.lm && (m === "crc32" || m === "crc32c") && expr.args.length === 0 && expr.namedArgs.length === 0) {
            const oL = this.allocI32();
            const rL = this.allocF64();
            const tblPtr = this.pool.internCrc32S4Table(m === "crc32c" ? 0x82f63b78 : 0xedb88320);
            this.emitExpr(obj, false); this.localSet(oL);
            this.localGet(oL); this.i32Const(tblPtr); this.call(this.lm.bytes_crc32_s4);
            this.localTee(rL); this.f64Const(0); this.emit(OP_F64_GE);
            this.emit(OP_IF, VAL_I32);
            this.localGet(rL); this.call(FN.box_f64);
            this.emit(OP_ELSE);
            const lL = this.allocI32();
            this.call(FN.list_new); this.localTee(lL);
            this.localGet(oL); this.call(FN.list_push); this.emit(OP_DROP);
            this.pushStrPtrLen("method"); this.pushStrPtrLen(m);
            this.localGet(lL); this.i32Const(tryMode ? 1 : 0); this.call(FN.call_host);
            this.emit(OP_END);
            return;
          }
          if (this.lm && m === "bsearch" && expr.args.length === 1 && expr.namedArgs.length === 0) {
            const oL = this.allocI32();
            const tL = this.allocF64();
            const rL = this.allocI32();
            this.emitExpr(obj, false); this.localSet(oL);
            this.emitNumExpr(expr.args[0]); this.localSet(tL);
            this.localGet(oL); this.localGet(tL); this.call(this.lm.tbuf_bsearch);
            this.localTee(rL); this.i32Const(-2147483648); this.emit(OP_I32_NE);
            this.emit(OP_IF, VAL_I32);
            this.localGet(rL); this.call(FN.box_i32);
            this.emit(OP_ELSE);
            const lL = this.allocI32();
            this.call(FN.list_new); this.localTee(lL);
            this.localGet(oL); this.call(FN.list_push); this.emit(OP_DROP);
            this.localGet(lL); this.localGet(tL); this.call(FN.box_f64); this.call(FN.list_push); this.emit(OP_DROP);
            this.pushStrPtrLen("method"); this.pushStrPtrLen("bsearch");
            this.localGet(lL); this.i32Const(tryMode ? 1 : 0); this.call(FN.call_host);
            this.emit(OP_END);
            return;
          }
          if (this.lm && m === "reverse" && expr.args.length === 0 && expr.namedArgs.length === 0) {
            const oL = this.allocI32();
            const rL = this.allocI32();
            this.emitExpr(obj, false); this.localSet(oL);
            this.localGet(oL); this.call(this.lm.lm_reverse);
            this.localTee(rL);
            this.emit(OP_IF, VAL_I32);
            this.localGet(rL);
            this.emit(OP_ELSE);
            const lL = this.allocI32();
            this.call(FN.list_new); this.localTee(lL);
            this.localGet(oL); this.call(FN.list_push); this.emit(OP_DROP);
            this.pushStrPtrLen("method"); this.pushStrPtrLen("reverse");
            this.localGet(lL); this.i32Const(tryMode ? 1 : 0); this.call(FN.call_host);
            this.emit(OP_END);
            return;
          }
          if (m === "del" && expr.args.length === 1) {
            this.emitExpr(obj, false);
            this.emitExpr(expr.args[0], false);
            this.call(FN.rec_del_dyn);
            return;
          }
        }

        let ns = "";
        let fnName = "";
        const argsList = this.allocI32();
        this.call(FN.list_new);
        this.localSet(argsList);

        const capNamespaces = EMIT_CAP_NAMESPACES;
        const dotMethodNamespaces = DOT_METHOD_NS;
        const extractChain = (e: Expr): string[] | null => {
          if (e.kind === "ident") return [e.name];
          if (e.kind === "prop") {
            const b = extractChain(e.object);
            return b ? [...b, e.prop] : null;
          }
          return null;
        };
        const chain = extractChain(expr.callee);
        const is3DotMethod =
          expr.callee.kind === "prop" &&
          expr.callee.object.kind === "prop" &&
          expr.callee.object.object.kind === "prop" &&
          dotMethodNamespaces.has(expr.callee.object.object.prop);

        if (chain && chain.length >= 2 && capNamespaces.has(chain[0]) && !this.isShadowedLocal(chain[0])) {
          ns = chain[0];
          fnName = chain.slice(1).join(".");
          if (ns === "map" && (fnName === "new" || fnName === "lru") && expr.args.length === 0) {
            const capArg = expr.namedArgs.find((na) => na.name === "cap")?.value;
            if (capArg) {
              this.localGet(argsList);
              this.emitExpr(capArg, false);
              this.call(FN.list_push);
              this.emit(OP_DROP);
            }
          }
        } else if (is3DotMethod && expr.callee.kind === "prop" && expr.callee.object.kind === "prop" && expr.callee.object.object.kind === "prop") {
          ns = "method";
          fnName = `${expr.callee.object.object.prop}.${expr.callee.object.prop}.${expr.callee.prop}`;
          this.localGet(argsList);
          this.emitExpr(expr.callee.object.object.object, false);
          this.call(FN.list_push);
          this.emit(OP_DROP);
        } else if (
          expr.callee.kind === "prop" &&
          expr.callee.object.kind === "prop" &&
          dotMethodNamespaces.has(expr.callee.object.prop)
        ) {
          ns = "method";
          fnName = `${expr.callee.object.prop}.${expr.callee.prop}`;
          this.localGet(argsList);
          this.emitExpr(expr.callee.object.object, false);
          this.call(FN.list_push);
          this.emit(OP_DROP);
        } else if (expr.callee.kind === "prop") {
          ns = "method";
          fnName = expr.callee.prop;
          this.localGet(argsList);
          this.emitExpr(expr.callee.object, false);
          this.call(FN.list_push);
          this.emit(OP_DROP);
        } else if (expr.callee.kind === "subject_prop") {
          ns = "method";
          fnName = expr.callee.prop;
          this.localGet(argsList);
          this.call(FN.get_subject);
          this.call(FN.list_push);
          this.emit(OP_DROP);
        } else if (expr.callee.kind === "ident") {
          if (this.checked.manifest.machines.some((m) => m.name === expr.callee.name)) {
            ns = "machine_source";
            fnName = expr.callee.name;
          } else {
            ns = "builtin";
            fnName = expr.callee.name;
          }
        } else {
          throw new Error(`Unsupported callee kind: ${expr.callee.kind}`);
        }

        for (const a of expr.args) {
          this.localGet(argsList);
          this.emitExpr(a, false);
          this.call(FN.list_push);
          this.emit(OP_DROP);
        }
        if (expr.namedArgs.length > 0) {
          const opts = this.allocI32();
          this.call(FN.rec_new);
          this.localSet(opts);
          for (const na of expr.namedArgs) {
            this.localGet(opts);
            this.pushStrPtrLen(na.name);
            this.emitExpr(na.value, false);
            this.call(FN.rec_set);
            this.emit(OP_DROP);
          }
          this.localGet(argsList);
          this.localGet(opts);
          this.call(FN.list_push);
          this.emit(OP_DROP);
        }

        this.pushStrPtrLen(ns);
        this.pushStrPtrLen(fnName);
        this.localGet(argsList);
        this.i32Const(tryMode ? 1 : 0);
        this.call(FN.call_host);
        return;
      }
      case "concurrent_expr": {
        if (expr.underContexts && expr.underContexts.length > 0) {
          this.emitExpr(
            {
              kind: "with_ctx",
              contexts: expr.underContexts,
              body: [{ kind: "expr", expr: { ...expr, underContexts: undefined }, span: expr.span }],
              span: expr.span,
            },
            tryMode,
          );
          return;
        }
        const envLocal = this.emitCaptureWasmLocalsRec();
        const specList = this.allocI32();
        this.call(FN.list_new);
        this.localSet(specList);
        const isRace = expr.mode === "race";
        for (const br of expr.branches) {
          const thunkName = this.registerParThunk(br.expr, tryMode, { wrapRaceTry: isRace });
          const brRec = this.allocI32();
          this.call(FN.rec_new);
          this.localSet(brRec);
          this.localGet(brRec);
          this.pushStrPtrLen("name");
          this.emitStrHandle(br.name);
          this.call(FN.rec_set);
          this.emit(OP_DROP);
          this.localGet(brRec);
          this.pushStrPtrLen("thunk");
          this.emitStrHandle(thunkName);
          this.call(FN.rec_set);
          this.emit(OP_DROP);
          this.localGet(specList);
          this.localGet(brRec);
          this.call(FN.list_push);
          this.emit(OP_DROP);
        }
        const argsList = this.allocI32();
        this.call(FN.list_new);
        this.localSet(argsList);
        this.localGet(argsList);
        this.emitStrHandle(expr.mode);
        this.call(FN.list_push);
        this.emit(OP_DROP);
        this.localGet(argsList);
        this.localGet(specList);
        this.call(FN.list_push);
        this.emit(OP_DROP);
        this.localGet(argsList);
        this.localGet(envLocal);
        this.call(FN.list_push);
        this.emit(OP_DROP);
        this.pushStrPtrLen("builtin");
        this.pushStrPtrLen("__par_run");
        this.localGet(argsList);
        this.i32Const(tryMode ? 1 : 0);
        this.call(FN.call_host);
        return;
      }
      case "pipe": {
        if (expr.stage.underContexts && expr.stage.underContexts.length > 0) {
          this.emitExpr(
            {
              kind: "with_ctx",
              contexts: expr.stage.underContexts,
              body: [
                {
                  kind: "expr",
                  expr: { kind: "pipe", left: expr.left, stage: { ...expr.stage, underContexts: undefined }, span: expr.span },
                  span: expr.span,
                },
              ],
              span: expr.span,
            },
            tryMode,
          );
          return;
        }
        this.emitPipe(expr.left, expr.stage, tryMode);
        return;
      }
      case "lambda":
      case "start":
        this.i32Const(0);
        return;
    }
  }

  private isPureNumericPipeExpr(e: Expr, lambdaParam?: string): boolean {
    switch (e.kind) {
      case "int":
      case "float":
      case "bool":
      case "subject":
        return true;
      case "ident":
        return (
          (lambdaParam !== undefined && e.name === lambdaParam) ||
          this.f64Locals.has(e.name) ||
          this.numericRootGlobals.has(e.name)
        );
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

  private tryEmitFusedPipe(left: Expr, stage: PipeStage): boolean {
    if (stage.kind !== "verb") return false;
    if (this.lm && stage.args.length === 0 && (stage.name === "sum" || stage.name === "avg" || stage.name === "min" || stage.name === "max")) {
      const isDirectNumArr =
        (left.kind === "ident" && this.localNumArrays.has(left.name)) ||
        (left.kind === "prop" && Boolean(this.resolveSoaExprType(left.object)));
      if (isDirectNumArr) {
        this.emitExpr(left, false);
        if (stage.name === "sum") {
          this.call(this.lm.tbuf_sum_f64);
          this.call(FN.box_f64);
        } else if (stage.name === "avg") {
          this.call(this.lm.tbuf_avg_h);
        } else {
          this.i32Const(stage.name === "max" ? 1 : 0);
          this.call(this.lm.tbuf_minmax_h);
        }
        return true;
      }
    }
    const stages: Array<{ name: string; arg?: Expr }> = [];
    const n0 = stage.name;
    if ((n0 === "where" || n0 === "map" || n0 === "take") && stage.args.length === 1) {
      stages.unshift({ name: n0, arg: stage.args[0] });
    } else if ((n0 === "sum" || n0 === "count" || n0 === "avg" || n0 === "mean") && stage.args.length === 0) {
      stages.unshift({ name: n0 === "mean" ? "avg" : n0 });
    } else {
      return false;
    }
    let cur: Expr = left;
    while (cur.kind === "pipe" && cur.stage.kind === "verb") {
      const n = cur.stage.name;
      if ((n === "where" || n === "map" || n === "take") && cur.stage.args.length === 1) {
        stages.unshift({ name: n, arg: cur.stage.args[0] });
        cur = cur.left;
      } else {
        break;
      }
    }
    const last = stages[stages.length - 1];
    const isScalarSink = last.name === "sum" || last.name === "count" || last.name === "avg";
    if (stages.length < 2 && !isScalarSink) return false;

    const sink = isScalarSink ? stages.pop()!.name : "list";

    // Bet 127: Zero-host-call unboxed f64 linear-memory fused pipe over typed arrays & `soa Struct[]` columns!
    const isDirectLmNumArr =
      this.lm &&
      isScalarSink &&
      cur.kind !== "range" &&
      ((cur.kind === "ident" && this.localNumArrays.has(cur.name)) ||
        (cur.kind === "prop" && Boolean(this.resolveSoaExprType(cur.object))));
    const canLmPurePipe =
      isDirectLmNumArr &&
      stages.every((st) => {
        if (st.name !== "where" && st.name !== "map") return false;
        const a = st.arg!;
        if (a.kind === "lambda") {
          return a.params.length === 1 && this.isPureNumericPipeExpr(a.body, a.params[0]);
        }
        return this.isPureNumericPipeExpr(a);
      });
    if (canLmPurePipe && this.lm) {
      const srcL = this.allocI32();
      const pL = this.allocI32();
      const lenL = this.allocI32();
      const ekL = this.allocI32();
      const dpL = this.allocI32();
      const idxL = this.allocI32();
      const curD = this.allocF64();
      const sumL = sink === "sum" || sink === "avg" ? this.allocF64() : -1;
      const cntL = sink === "count" || sink === "avg" ? this.allocI32() : -1;
      this.emitExpr(cur, false);
      this.localTee(srcL);
      this.i32Const(LM_PTR_MASK);
      this.emit(OP_I32_AND);
      this.localTee(pL);
      this.emit(OP_I32_LOAD, 0x00, 0x04);
      this.localSet(lenL);
      this.localGet(pL);
      this.emit(OP_I32_LOAD, 0x00, 0x0c);
      this.localSet(ekL);
      this.localGet(pL);
      this.emit(OP_I32_LOAD, 0x00, 0x10);
      this.localSet(dpL);
      if (sumL >= 0) { this.f64Const(0); this.localSet(sumL); }
      if (cntL >= 0) { this.i32Const(0); this.localSet(cntL); }
      this.i32Const(0);
      this.localSet(idxL);

      const lamLocals = stages.map((st) => (st.arg!.kind === "lambda" ? this.allocF64() : -1));

      this.emit(OP_BLOCK, BLOCK_VOID);
      this.emit(OP_LOOP, BLOCK_VOID);
      this.localGet(idxL);
      this.localGet(lenL);
      this.emit(OP_I32_GE_S);
      this.emit(OP_BR_IF, ...uleb(1));

      this.emit(OP_BLOCK, BLOCK_VOID); // continue target (depth 0)
      // Inline fast load for f64(9), i32(5), u8(0), else lm.tbuf_get_f64
      this.localGet(ekL);
      this.i32Const(9);
      this.emit(OP_I32_EQ);
      this.emit(OP_IF, VAL_F64);
      this.localGet(dpL);
      this.localGet(idxL);
      this.i32Const(3);
      this.emit(OP_I32_SHL, OP_I32_ADD, OP_F64_LOAD, 0x00, 0x00);
      this.emit(OP_ELSE);
      this.localGet(ekL);
      this.i32Const(5);
      this.emit(OP_I32_EQ);
      this.emit(OP_IF, VAL_F64);
      this.localGet(dpL);
      this.localGet(idxL);
      this.i32Const(2);
      this.emit(OP_I32_SHL, OP_I32_ADD, OP_I32_LOAD, 0x00, 0x00, OP_F64_CONVERT_I32_S);
      this.emit(OP_ELSE);
      this.localGet(ekL);
      this.emit(OP_I32_EQZ);
      this.emit(OP_IF, VAL_F64);
      this.localGet(dpL);
      this.localGet(idxL);
      this.emit(OP_I32_ADD, OP_I32_LOAD8_U, 0x00, 0x00, OP_F64_CONVERT_I32_U);
      this.emit(OP_ELSE);
      this.localGet(srcL);
      this.localGet(idxL);
      this.call(this.lm.tbuf_get_f64);
      this.emit(OP_END);
      this.emit(OP_END);
      this.emit(OP_END);
      this.localSet(curD);

      for (let si = 0; si < stages.length; si++) {
        const st = stages[si]!;
        const arg = st.arg!;
        if (arg.kind === "lambda") {
          const pname = arg.params[0]!;
          const lamF64 = lamLocals[si]!;
          const prevF64 = this.f64Locals.get(pname);
          const prevWasm = this.wasmLocals.get(pname);
          const prevBool = this.boolLocals.get(pname);
          this.localGet(curD);
          this.localSet(lamF64);
          this.f64Locals.set(pname, lamF64);
          this.wasmLocals.delete(pname);
          this.boolLocals.delete(pname);
          if (st.name === "where") {
            this.emitBoolExpr(arg.body);
            this.emit(OP_I32_EQZ);
            this.emit(OP_BR_IF, ...uleb(0));
          } else {
            this.emitNumExpr(arg.body);
            this.localSet(curD);
          }
          if (prevF64 !== undefined) this.f64Locals.set(pname, prevF64); else this.f64Locals.delete(pname);
          if (prevWasm !== undefined) this.wasmLocals.set(pname, prevWasm);
          if (prevBool !== undefined) this.boolLocals.set(pname, prevBool);
        } else {
          this.f64PipeSubjects.push(curD);
          if (st.name === "where") {
            this.emitBoolExpr(arg);
            this.emit(OP_I32_EQZ);
            this.emit(OP_BR_IF, ...uleb(0));
          } else {
            this.emitNumExpr(arg);
            this.localSet(curD);
          }
          this.f64PipeSubjects.pop();
        }
      }

      if (sumL >= 0) {
        this.localGet(sumL);
        this.localGet(curD);
        this.emit(OP_F64_ADD);
        this.localSet(sumL);
      }
      if (cntL >= 0) {
        this.localGet(cntL);
        this.i32Const(1);
        this.emit(OP_I32_ADD);
        this.localSet(cntL);
      }
      this.emit(OP_END); // continue block

      this.localGet(idxL);
      this.i32Const(1);
      this.emit(OP_I32_ADD);
      this.localSet(idxL);
      this.emit(OP_BR, ...uleb(0));
      this.emit(OP_END); // loop
      this.emit(OP_END); // exit block

      if (sink === "avg") {
        this.localGet(cntL);
        this.emit(OP_I32_EQZ);
        this.emit(OP_IF, VAL_I32);
        this.call(FN.null_const);
        this.emit(OP_ELSE);
        this.localGet(sumL);
        this.localGet(cntL);
        this.emit(OP_F64_CONVERT_I32_S, OP_F64_DIV);
        this.call(FN.box_f64);
        this.emit(OP_END);
      } else if (sumL >= 0) {
        this.localGet(sumL);
        this.call(FN.box_f64);
      } else {
        this.localGet(cntL);
        this.call(FN.box_i32);
      }
      return true;
    }

    const prevSubj = this.allocI32();
    this.call(FN.get_subject);
    this.localSet(prevSubj);

    const sumL = sink === "sum" || sink === "avg" ? this.allocF64() : -1;
    const cntL = sink === "count" || sink === "avg" ? this.allocI32() : -1;
    const outL = sink === "list" ? this.allocI32() : -1;
    if (sumL >= 0) { this.f64Const(0); this.localSet(sumL); }
    if (cntL >= 0) { this.i32Const(0); this.localSet(cntL); }
    if (outL >= 0) { this.call(FN.list_new); this.localSet(outL); }

    const takeLocals = stages.map((st) => {
      if (st.name !== "take") return null;
      const lim = this.allocI32();
      const cnt = this.allocI32();
      this.emitExprAsI32(st.arg!);
      this.localSet(lim);
      this.i32Const(0);
      this.localSet(cnt);
      return { lim, cnt };
    });

    const isRange = cur.kind === "range";
    const idxL = this.allocI32();
    const endL = this.allocI32();
    const srcL = this.allocI32();
    const itemL = this.allocI32();

    if (isRange) {
      this.emitExprAsI32(cur.start);
      this.localSet(idxL);
      this.emitExprAsI32(cur.end);
      this.localSet(endL);
    } else {
      this.emitExpr(cur, false);
      this.localTee(srcL);
      if (this.lm) {
        this.i32Const(LM_TAG);
        this.emit(OP_I32_AND);
        this.emit(OP_IF, VAL_I32);
        this.localGet(srcL);
        this.call(this.lm.val_len_fast);
        this.emit(OP_ELSE);
        this.localGet(srcL);
        this.call(FN.iter_len);
        this.emit(OP_END);
      } else {
        this.call(FN.iter_len);
      }
      this.localSet(endL);
      this.i32Const(0);
      this.localSet(idxL);
    }

    // Outer exit block (br depth for break), loop, inner continue block (br depth 0 for continue!)
    this.emit(OP_BLOCK, BLOCK_VOID);
    this.emit(OP_LOOP, BLOCK_VOID);
    this.localGet(idxL);
    this.localGet(endL);
    this.emit(isRange && cur.inclusive ? OP_I32_GT_S : OP_I32_GE_S);
    this.emit(OP_BR_IF, ...uleb(1));

    this.emitFuel(1, true);
    this.emit(OP_BLOCK, BLOCK_VOID); // continue block (depth 0 = continue, depth 2 = break!)
    if (isRange) {
      this.localGet(idxL);
      this.call(FN.box_i32);
    } else if (this.lm) {
      this.localGet(srcL);
      this.i32Const(LM_TAG);
      this.emit(OP_I32_AND);
      this.emit(OP_IF, VAL_I32);
      this.localGet(srcL);
      this.localGet(idxL);
      this.call(this.lm.tbuf_get_h);
      this.emit(OP_ELSE);
      this.localGet(srcL);
      this.localGet(idxL);
      this.call(FN.iter_get);
      this.emit(OP_END);
    } else {
      this.localGet(srcL);
      this.localGet(idxL);
      this.call(FN.iter_get);
    }
    this.localTee(itemL);
    this.call(FN.set_subject);

    for (let si = 0; si < stages.length; si++) {
      const st = stages[si];
      if (st.name === "where") {
        if (st.arg!.kind === "lambda") {
          this.emitItemEval(itemL, st.arg!);
          this.call(FN.is_truthy);
        } else {
          this.emitBoolExpr(st.arg!);
        }
        this.emit(OP_I32_EQZ);
        this.emit(OP_BR_IF, ...uleb(0)); // continue!
      } else if (st.name === "map") {
        this.emitItemEval(itemL, st.arg!);
        this.localTee(itemL);
        this.call(FN.set_subject);
      } else if (st.name === "take") {
        const tk = takeLocals[si]!;
        this.localGet(tk.cnt);
        this.localGet(tk.lim);
        this.emit(OP_I32_GE_S);
        this.emit(OP_BR_IF, ...uleb(2)); // break!
        this.localGet(tk.cnt);
        this.i32Const(1);
        this.emit(OP_I32_ADD);
        this.localSet(tk.cnt);
      }
    }

    if (sumL >= 0) {
      this.localGet(sumL);
      this.localGet(itemL);
      this.call(FN.unbox_f64);
      this.emit(OP_F64_ADD);
      this.localSet(sumL);
    }
    if (cntL >= 0) {
      this.localGet(cntL);
      this.i32Const(1);
      this.emit(OP_I32_ADD);
      this.localSet(cntL);
    }
    if (outL >= 0) {
      this.localGet(outL);
      this.localGet(itemL);
      this.call(FN.list_push);
      this.emit(OP_DROP);
    }
    this.emit(OP_END); // end continue block

    this.localGet(idxL);
    this.i32Const(1);
    this.emit(OP_I32_ADD);
    this.localSet(idxL);
    this.emit(OP_BR, ...uleb(0));
    this.emit(OP_END); // end loop
    this.emit(OP_END); // end exit block

    this.localGet(prevSubj);
    this.call(FN.set_subject);
    if (sink === "avg") {
      this.localGet(cntL);
      this.emit(OP_I32_EQZ);
      this.emit(OP_IF, VAL_I32);
      this.call(FN.null_const);
      this.emit(OP_ELSE);
      this.localGet(sumL);
      this.localGet(cntL);
      this.emit(OP_F64_CONVERT_I32_S, OP_F64_DIV);
      this.call(FN.box_f64);
      this.emit(OP_END);
    } else if (sumL >= 0) { this.localGet(sumL); this.call(FN.box_f64); }
    else if (cntL >= 0) { this.localGet(cntL); this.call(FN.box_i32); }
    else { this.localGet(outL); }
    return true;
  }

  private emitPipe(left: Expr, stage: PipeStage, tryMode: boolean): void {
    // Zero-host-call direct WASM bitwise/wrapping/clamping pipe!
    if (this.tryEmitPipeBitwiseAsF64(left, stage)) {
      this.call(FN.float_const);
      return;
    }
    // User-defined or module-qualified `fn` in pipeline: `x | myFn(a)` -> `myFn(x, a)`!
    if (stage.kind === "verb") {
      const qual = stage.name.replace(/\./g, "__");
      const fnName = this.userFns.has(stage.name) ? stage.name : this.userFns.has(qual) ? qual : null;
      if (fnName) {
        this.emitExpr(
          {
            kind: "call",
            callee: { kind: "ident", name: fnName, span: left.span },
            args: [left, ...stage.args],
            namedArgs: stage.namedArgs,
            span: left.span,
          },
          tryMode,
        );
        return;
      }
    }
    // Single-loop zero-intermediate-list pipe fusion (`where`/`map`/`take`/`sum`/`count`)!
    if (this.tryEmitFusedPipe(left, stage)) return;

    const leftLocal = this.allocI32();
    this.emitExpr(left, false);
    this.localSet(leftLocal);

    if (stage.kind === "shell") {
      const argv = this.allocI32();
      this.call(FN.list_new);
      this.localSet(argv);
      for (const p of stage.parts) {
        this.localGet(argv);
        if (p.kind === "word") this.emitStrHandle(p.value);
        else this.emitExpr(p.expr, false);
        this.call(FN.list_push);
        this.emit(OP_DROP);
      }
      this.localGet(argv);
      this.localGet(leftLocal);
      this.i32Const(tryMode ? 1 : 0);
      this.call(FN.call_shell);
      return;
    }

    if (stage.kind === "lambda") {
      const param = stage.params[0];
      const wSlot = this.wasmLocals.get(param);
      if (wSlot !== undefined) {
        this.localGet(leftLocal);
        this.localSet(wSlot);
      } else {
        this.pushStrPtrLen(param);
        this.localGet(leftLocal);
        this.call(FN.set_local);
      }
      this.emitExpr(stage.body, tryMode);
      return;
    }

    if (stage.name === "where" && stage.args.length === 1) {
      this.emitWhereLoop(leftLocal, stage.args[0]);
      return;
    }
    if (stage.name === "map" && stage.args.length === 1) {
      this.emitMapLoop(leftLocal, stage.args[0]);
      return;
    }
    if ((stage.name === "parallel" || stage.name === "par") && stage.args.length === 1) {
      this.emitParLoop(leftLocal, stage.args[0]);
      return;
    }
    const normalizeFieldSelector = (arg: Expr, allowLeadingMinus = false): Expr => {
      if (arg.kind === "list") {
        return { ...arg, items: arg.items.map((it) => normalizeFieldSelector(it, allowLeadingMinus)) };
      }
      if (arg.kind === "string" && arg.parts.length === 1 && arg.parts[0].kind === "text") {
        const s = arg.parts[0].value;
        if (allowLeadingMinus && s.startsWith("-") && s.length > 1) {
          return {
            kind: "unary",
            op: "-",
            expr: { kind: "subject_prop", prop: s.slice(1), span: arg.span },
            span: arg.span,
          };
        }
        if (s.length > 0) {
          return { kind: "subject_prop", prop: s, span: arg.span };
        }
      }
      return arg;
    };
    if (stage.name === "sort" && stage.args.length <= 1) {
      const descArg = stage.namedArgs.find((na) => na.name === "desc");
      const forceDesc = descArg?.value.kind === "bool" && descArg.value.value === true;
      const keyExpr: Expr =
        stage.args.length === 1
          ? normalizeFieldSelector(stage.args[0], true)
          : { kind: "subject", span: stage.span };
      this.emitSortLoop(leftLocal, keyExpr, forceDesc);
      return;
    }
    if (stage.name === "tally" && stage.args.length <= 1) {
      const keyExpr: Expr =
        stage.args.length === 1
          ? normalizeFieldSelector(stage.args[0], false)
          : { kind: "subject", span: stage.span };
      this.emitTallyLoop(leftLocal, keyExpr);
      return;
    }
    if (stage.name === "takeWhile" && stage.args.length === 1) {
      this.emitTakeWhileLoop(leftLocal, stage.args[0]);
      return;
    }
    if (stage.name === "dropWhile" && stage.args.length === 1) {
      this.emitDropWhileLoop(leftLocal, stage.args[0]);
      return;
    }
    if (stage.name === "find" && stage.args.length === 1) {
      this.emitFindLoop(leftLocal, stage.args[0]);
      return;
    }
    if (stage.name === "any" && stage.args.length === 1) {
      this.emitQuantifierLoop(leftLocal, stage.args[0], true);
      return;
    }
    if (stage.name === "all" && stage.args.length === 1) {
      this.emitQuantifierLoop(leftLocal, stage.args[0], false);
      return;
    }
    if (stage.name === "group" && stage.args.length === 1) {
      this.emitGroupLoop(leftLocal, normalizeFieldSelector(stage.args[0], false));
      return;
    }
    if (stage.name === "count" && stage.args.length === 1) {
      this.emitCountPredLoop(leftLocal, stage.args[0]);
      return;
    }
    if ((stage.name === "unique" || stage.name === "uniq") && stage.args.length === 1) {
      this.emitUniqByLoop(leftLocal, normalizeFieldSelector(stage.args[0], false));
      return;
    }
    if (stage.name === "pluck" && stage.args.length === 1) {
      const a0 = stage.args[0];
      const isPlainStr = a0.kind === "string" && a0.parts.length === 1 && a0.parts[0].kind === "text";
      if (isPlainStr || a0.kind === "subject_prop" || a0.kind === "subject" || a0.kind === "lambda") {
        this.emitMapLoop(leftLocal, normalizeFieldSelector(a0, false));
        return;
      }
    }
    if (
      (stage.name === "sum" || stage.name === "min" || stage.name === "max" || stage.name === "avg" || stage.name === "mean") &&
      stage.args.length === 1
    ) {
      const a0 = stage.args[0];
      const isPlainStr = a0.kind === "string" && a0.parts.length === 1 && a0.parts[0].kind === "text";
      if (!isPlainStr) {
        const mappedLocal = this.allocI32();
        this.emitMapLoop(leftLocal, a0);
        this.localSet(mappedLocal);
        const argsList = this.allocI32();
        this.call(FN.list_new);
        this.localSet(argsList);
        this.localGet(argsList);
        this.localGet(mappedLocal);
        this.call(FN.list_push);
        this.emit(OP_DROP);
        this.pushStrPtrLen("pipe");
        this.pushStrPtrLen(stage.name);
        this.localGet(argsList);
        this.i32Const(tryMode ? 1 : 0);
        this.call(FN.call_host);
        return;
      }
    }

    const argsList = this.allocI32();
    this.call(FN.list_new);
    this.localSet(argsList);
    this.localGet(argsList);
    this.localGet(leftLocal);
    this.call(FN.list_push);
    this.emit(OP_DROP);

    for (const a of stage.args) {
      this.localGet(argsList);
      this.emitExpr(a, false);
      this.call(FN.list_push);
      this.emit(OP_DROP);
    }
    if (stage.namedArgs.length > 0) {
      const opts = this.allocI32();
      this.call(FN.rec_new);
      this.localSet(opts);
      for (const na of stage.namedArgs) {
        this.localGet(opts);
        this.pushStrPtrLen(na.name);
        this.emitExpr(na.value, false);
        this.call(FN.rec_set);
        this.emit(OP_DROP);
      }
      this.localGet(argsList);
      this.localGet(opts);
      this.call(FN.list_push);
      this.emit(OP_DROP);
    }

    const dotIdx = stage.name.indexOf(".");
    const isDeclaredMachine = dotIdx < 0 && this.checked.manifest.machines.some((m) => m.name === stage.name);
    const ns = isDeclaredMachine ? "machine_stage" : dotIdx > 0 ? stage.name.slice(0, dotIdx) : "pipe";
    const fnName = dotIdx > 0 ? stage.name.slice(dotIdx + 1) : stage.name;
    this.pushStrPtrLen(ns);
    this.pushStrPtrLen(fnName);
    this.localGet(argsList);
    this.i32Const(tryMode ? 1 : 0);
    this.call(FN.call_host);
  }

  private emitItemEval(itemLocal: number, expr: Expr): void {
    if (expr.kind === "lambda" && expr.params.length > 0) {
      const param = expr.params[0];
      const wSlot = this.wasmLocals.get(param);
      if (wSlot !== undefined) {
        this.localGet(itemLocal);
        this.localSet(wSlot);
      } else {
        this.pushStrPtrLen(param);
        this.localGet(itemLocal);
        this.call(FN.set_local);
      }
      this.emitExpr(expr.body, false);
    } else {
      this.emitExpr(expr, false);
    }
  }

  private emitCaptureWasmLocalsRec(): number {
    const envLocal = this.allocI32();
    this.call(FN.rec_new);
    this.localSet(envLocal);
    for (const [name, slot] of this.wasmLocals) {
      this.localGet(envLocal);
      this.pushStrPtrLen(name);
      this.localGet(slot);
      this.call(FN.rec_set);
      this.emit(OP_DROP);
    }
    for (const [name, slot] of this.f64Locals) {
      this.localGet(envLocal);
      this.pushStrPtrLen(name);
      this.localGet(slot);
      this.call(FN.num_const);
      this.call(FN.rec_set);
      this.emit(OP_DROP);
    }
    for (const [name, slot] of this.boolLocals) {
      this.localGet(envLocal);
      this.pushStrPtrLen(name);
      this.localGet(slot);
      this.call(FN.bool_const);
      this.call(FN.rec_set);
      this.emit(OP_DROP);
    }
    return envLocal;
  }

  private registerParThunk(
    expr: Expr,
    tryMode: boolean,
    opts: { wrapRaceTry?: boolean; lambdaParam?: string } = {},
  ): string {
    const thunkName = `__par_thunk_${this.pool.parThunks.length}`;
    const tb = new FnBuilder(
      2,
      this.pool,
      this.checked,
      true,
      this.userFns,
      false,
      this.fuelMetering,
      this.numericRootGlobals,
      this.varSpGlobalIdx,
      this.lm,
      "val",
      this.durableTbufGlobals,
    );
    // Param 0 = envH (already bound in host frame by caller), Param 1 = itemH
    tb.localGet(1);
    tb.call(FN.set_subject);
    if (opts.lambdaParam) {
      tb.pushStrPtrLen(opts.lambdaParam);
      tb.localGet(1);
      tb.call(FN.set_local);
    }
    if (opts.wrapRaceTry && expr.kind !== "transact") {
      tb.emitExpr(
        { kind: "try_block", body: [{ kind: "expr", expr, span: expr.span }], span: expr.span },
        false,
      );
    } else {
      tb.emitExpr(expr, tryMode);
    }
    this.pool.parThunks.push({ name: thunkName, body: tb.finish() });
    return thunkName;
  }

  private emitParLoop(listLocal: number, mapper: Expr): void {
    const lambdaParam = mapper.kind === "lambda" && mapper.params.length > 0 ? mapper.params[0] : undefined;
    const bodyExpr = mapper.kind === "lambda" ? mapper.body : mapper;
    const thunkName = this.registerParThunk(bodyExpr, false, { lambdaParam });
    const envLocal = this.emitCaptureWasmLocalsRec();
    const argsList = this.allocI32();
    this.call(FN.list_new);
    this.localSet(argsList);
    this.localGet(argsList);
    this.emitStrHandle("map");
    this.call(FN.list_push);
    this.emit(OP_DROP);
    this.localGet(argsList);
    this.emitStrHandle(thunkName);
    this.call(FN.list_push);
    this.emit(OP_DROP);
    this.localGet(argsList);
    this.localGet(listLocal);
    this.call(FN.list_push);
    this.emit(OP_DROP);
    this.localGet(argsList);
    this.localGet(envLocal);
    this.call(FN.list_push);
    this.emit(OP_DROP);
    this.pushStrPtrLen("builtin");
    this.pushStrPtrLen("__par_run");
    this.localGet(argsList);
    this.i32Const(0);
    this.call(FN.call_host);
  }

  private emitWhereLoop(listLocal: number, pred: Expr): void {
    const outLocal = this.allocI32();
    const lenLocal = this.allocI32();
    const idxLocal = this.allocI32();
    const itemLocal = this.allocI32();
    const prevSubj = this.allocI32();

    this.call(FN.get_subject);
    this.localSet(prevSubj);
    this.call(FN.list_new);
    this.localSet(outLocal);
    this.localGet(listLocal);
    this.call(FN.iter_len);
    this.localSet(lenLocal);
    this.i32Const(0);
    this.localSet(idxLocal);

    this.emit(OP_BLOCK, BLOCK_VOID);
    this.emit(OP_LOOP, BLOCK_VOID);
    this.localGet(idxLocal);
    this.localGet(lenLocal);
    this.emit(OP_I32_GE_U);
    this.emit(OP_BR_IF, ...uleb(1));

    this.emitFuel(1, true);
    this.localGet(listLocal);
    this.localGet(idxLocal);
    this.call(FN.iter_get);
    this.localTee(itemLocal);
    this.call(FN.set_subject);

    this.emitItemEval(itemLocal, pred);
    this.call(FN.is_truthy);
    this.emit(OP_IF, BLOCK_VOID);
    this.localGet(outLocal);
    this.localGet(itemLocal);
    this.call(FN.list_push);
    this.emit(OP_DROP);
    this.emit(OP_END);

    this.localGet(idxLocal);
    this.i32Const(1);
    this.emit(OP_I32_ADD);
    this.localSet(idxLocal);
    this.emit(OP_BR, ...uleb(0));
    this.emit(OP_END);
    this.emit(OP_END);

    this.localGet(prevSubj);
    this.call(FN.set_subject);
    this.localGet(outLocal);
  }

  private emitMapLoop(listLocal: number, mapper: Expr): void {
    const outLocal = this.allocI32();
    const lenLocal = this.allocI32();
    const idxLocal = this.allocI32();
    const itemLocal = this.allocI32();
    const prevSubj = this.allocI32();

    this.call(FN.get_subject);
    this.localSet(prevSubj);
    this.call(FN.list_new);
    this.localSet(outLocal);
    this.localGet(listLocal);
    this.call(FN.iter_len);
    this.localSet(lenLocal);
    this.i32Const(0);
    this.localSet(idxLocal);

    this.emit(OP_BLOCK, BLOCK_VOID);
    this.emit(OP_LOOP, BLOCK_VOID);
    this.localGet(idxLocal);
    this.localGet(lenLocal);
    this.emit(OP_I32_GE_U);
    this.emit(OP_BR_IF, ...uleb(1));

    this.emitFuel(1, true);
    this.localGet(listLocal);
    this.localGet(idxLocal);
    this.call(FN.iter_get);
    this.localTee(itemLocal);
    this.call(FN.set_subject);

    this.localGet(outLocal);
    this.emitItemEval(itemLocal, mapper);
    this.call(FN.list_push);
    this.emit(OP_DROP);

    this.localGet(idxLocal);
    this.i32Const(1);
    this.emit(OP_I32_ADD);
    this.localSet(idxLocal);
    this.emit(OP_BR, ...uleb(0));
    this.emit(OP_END);
    this.emit(OP_END);

    this.localGet(prevSubj);
    this.call(FN.set_subject);
    this.localGet(outLocal);
  }

  private emitSortLoop(listLocal: number, keyExpr: Expr, forceDesc = false): void {
    let desc = forceDesc;
    let inner = keyExpr;
    if (keyExpr.kind === "unary" && keyExpr.op === "-") {
      desc = !desc;
      inner = keyExpr.expr;
    }
    const keysLocal = this.allocI32();
    this.emitMapLoop(listLocal, inner);
    this.localSet(keysLocal);
    this.localGet(listLocal);
    this.localGet(keysLocal);
    this.i32Const(desc ? 1 : 0);
    this.call(FN.sort_by_keys);
  }

  private emitTallyLoop(listLocal: number, keyExpr: Expr): void {
    const keysLocal = this.allocI32();
    this.emitMapLoop(listLocal, keyExpr);
    this.localSet(keysLocal);
    const argsList = this.allocI32();
    this.call(FN.list_new);
    this.localSet(argsList);
    this.localGet(argsList);
    this.localGet(keysLocal);
    this.call(FN.list_push);
    this.emit(OP_DROP);
    this.pushStrPtrLen("pipe");
    this.pushStrPtrLen("tally_keys");
    this.localGet(argsList);
    this.i32Const(0);
    this.call(FN.call_host);
  }

  private emitTakeWhileLoop(srcLocal: number, pred: Expr): void {
    const iterLocal = this.allocI32();
    const outLocal = this.allocI32();
    const itemLocal = this.allocI32();
    const prevSubj = this.allocI32();

    this.call(FN.get_subject);
    this.localSet(prevSubj);
    this.call(FN.list_new);
    this.localSet(outLocal);
    this.localGet(srcLocal);
    this.call(FN.iter_open);
    this.localSet(iterLocal);

    this.emit(OP_BLOCK, BLOCK_VOID);
    this.emit(OP_LOOP, BLOCK_VOID);
    this.localGet(iterLocal);
    this.call(FN.iter_next);
    this.emit(OP_I32_EQZ);
    this.emit(OP_BR_IF, ...uleb(1));

    this.emitFuel(1, true);
    this.localGet(iterLocal);
    this.call(FN.iter_value);
    this.localTee(itemLocal);
    this.call(FN.set_subject);

    this.emitItemEval(itemLocal, pred);
    this.call(FN.is_truthy);
    this.emit(OP_I32_EQZ);
    this.emit(OP_BR_IF, ...uleb(1));

    this.localGet(outLocal);
    this.localGet(itemLocal);
    this.call(FN.list_push);
    this.emit(OP_DROP);

    this.emit(OP_BR, ...uleb(0));
    this.emit(OP_END);
    this.emit(OP_END);

    this.localGet(iterLocal);
    this.call(FN.iter_close);
    this.localGet(prevSubj);
    this.call(FN.set_subject);
    this.localGet(outLocal);
  }

  private emitFindLoop(srcLocal: number, pred: Expr): void {
    const iterLocal = this.allocI32();
    const resLocal = this.allocI32();
    const itemLocal = this.allocI32();
    const prevSubj = this.allocI32();

    this.call(FN.get_subject);
    this.localSet(prevSubj);
    this.i32Const(0);
    this.localSet(resLocal);
    this.localGet(srcLocal);
    this.call(FN.iter_open);
    this.localSet(iterLocal);

    this.emit(OP_BLOCK, BLOCK_VOID);
    this.emit(OP_LOOP, BLOCK_VOID);
    this.localGet(iterLocal);
    this.call(FN.iter_next);
    this.emit(OP_I32_EQZ);
    this.emit(OP_BR_IF, ...uleb(1));

    this.emitFuel(1, true);
    this.localGet(iterLocal);
    this.call(FN.iter_value);
    this.localTee(itemLocal);
    this.call(FN.set_subject);

    this.emitItemEval(itemLocal, pred);
    this.call(FN.is_truthy);
    this.emit(OP_IF, BLOCK_VOID);
    this.localGet(itemLocal);
    this.localSet(resLocal);
    this.emit(OP_BR, ...uleb(2));
    this.emit(OP_END);

    this.emit(OP_BR, ...uleb(0));
    this.emit(OP_END);
    this.emit(OP_END);

    this.localGet(iterLocal);
    this.call(FN.iter_close);
    this.localGet(prevSubj);
    this.call(FN.set_subject);
    this.localGet(resLocal);
  }

  private emitDropWhileLoop(srcLocal: number, pred: Expr): void {
    const iterLocal = this.allocI32();
    const outLocal = this.allocI32();
    const itemLocal = this.allocI32();
    const droppingLocal = this.allocI32();
    const prevSubj = this.allocI32();

    this.call(FN.get_subject);
    this.localSet(prevSubj);
    this.call(FN.list_new);
    this.localSet(outLocal);
    this.i32Const(1);
    this.localSet(droppingLocal);
    this.localGet(srcLocal);
    this.call(FN.iter_open);
    this.localSet(iterLocal);

    this.emit(OP_BLOCK, BLOCK_VOID);
    this.emit(OP_LOOP, BLOCK_VOID);
    this.localGet(iterLocal);
    this.call(FN.iter_next);
    this.emit(OP_I32_EQZ);
    this.emit(OP_BR_IF, ...uleb(1));

    this.emitFuel(1, true);
    this.localGet(iterLocal);
    this.call(FN.iter_value);
    this.localTee(itemLocal);
    this.call(FN.set_subject);

    this.localGet(droppingLocal);
    this.emit(OP_IF, BLOCK_VOID);
    this.emitItemEval(itemLocal, pred);
    this.call(FN.is_truthy);
    this.emit(OP_I32_EQZ);
    this.emit(OP_IF, BLOCK_VOID);
    this.i32Const(0);
    this.localSet(droppingLocal);
    this.localGet(outLocal);
    this.localGet(itemLocal);
    this.call(FN.list_push);
    this.emit(OP_DROP);
    this.emit(OP_END);
    this.emit(OP_ELSE);
    this.localGet(outLocal);
    this.localGet(itemLocal);
    this.call(FN.list_push);
    this.emit(OP_DROP);
    this.emit(OP_END);

    this.emit(OP_BR, ...uleb(0));
    this.emit(OP_END);
    this.emit(OP_END);

    this.localGet(iterLocal);
    this.call(FN.iter_close);
    this.localGet(prevSubj);
    this.call(FN.set_subject);
    this.localGet(outLocal);
  }

  private emitQuantifierLoop(srcLocal: number, pred: Expr, isAny: boolean): void {
    const iterLocal = this.allocI32();
    const resLocal = this.allocI32();
    const itemLocal = this.allocI32();
    const prevSubj = this.allocI32();

    this.call(FN.get_subject);
    this.localSet(prevSubj);
    this.i32Const(isAny ? 0 : 1);
    this.call(FN.bool_const);
    this.localSet(resLocal);
    this.localGet(srcLocal);
    this.call(FN.iter_open);
    this.localSet(iterLocal);

    this.emit(OP_BLOCK, BLOCK_VOID);
    this.emit(OP_LOOP, BLOCK_VOID);
    this.localGet(iterLocal);
    this.call(FN.iter_next);
    this.emit(OP_I32_EQZ);
    this.emit(OP_BR_IF, ...uleb(1));

    this.emitFuel(1, true);
    this.localGet(iterLocal);
    this.call(FN.iter_value);
    this.localTee(itemLocal);
    this.call(FN.set_subject);

    this.emitItemEval(itemLocal, pred);
    this.call(FN.is_truthy);
    if (!isAny) this.emit(OP_I32_EQZ);
    this.emit(OP_IF, BLOCK_VOID);
    this.i32Const(isAny ? 1 : 0);
    this.call(FN.bool_const);
    this.localSet(resLocal);
    this.emit(OP_BR, ...uleb(2));
    this.emit(OP_END);

    this.emit(OP_BR, ...uleb(0));
    this.emit(OP_END);
    this.emit(OP_END);

    this.localGet(iterLocal);
    this.call(FN.iter_close);
    this.localGet(prevSubj);
    this.call(FN.set_subject);
    this.localGet(resLocal);
  }

  private emitGroupLoop(listLocal: number, keyExpr: Expr): void {
    const keysLocal = this.allocI32();
    this.emitMapLoop(listLocal, keyExpr);
    this.localSet(keysLocal);
    const argsList = this.allocI32();
    this.call(FN.list_new);
    this.localSet(argsList);
    this.localGet(argsList);
    this.localGet(listLocal);
    this.call(FN.list_push);
    this.emit(OP_DROP);
    this.localGet(argsList);
    this.localGet(keysLocal);
    this.call(FN.list_push);
    this.emit(OP_DROP);
    this.pushStrPtrLen("pipe");
    this.pushStrPtrLen("group_by_keys");
    this.localGet(argsList);
    this.i32Const(0);
    this.call(FN.call_host);
  }

  private emitCountPredLoop(srcLocal: number, pred: Expr): void {
    const iterLocal = this.allocI32();
    const cntLocal = this.allocI32();
    const itemLocal = this.allocI32();
    const prevSubj = this.allocI32();

    this.call(FN.get_subject);
    this.localSet(prevSubj);
    this.i32Const(0);
    this.localSet(cntLocal);
    this.localGet(srcLocal);
    this.call(FN.iter_open);
    this.localSet(iterLocal);

    this.emit(OP_BLOCK, BLOCK_VOID);
    this.emit(OP_LOOP, BLOCK_VOID);
    this.localGet(iterLocal);
    this.call(FN.iter_next);
    this.emit(OP_I32_EQZ);
    this.emit(OP_BR_IF, ...uleb(1));

    this.emitFuel(1, true);
    this.localGet(iterLocal);
    this.call(FN.iter_value);
    this.localTee(itemLocal);
    this.call(FN.set_subject);

    this.emitItemEval(itemLocal, pred);
    this.call(FN.is_truthy);
    this.emit(OP_IF, BLOCK_VOID);
    this.localGet(cntLocal);
    this.i32Const(1);
    this.emit(OP_I32_ADD);
    this.localSet(cntLocal);
    this.emit(OP_END);

    this.emit(OP_BR, ...uleb(0));
    this.emit(OP_END);
    this.emit(OP_END);

    this.localGet(iterLocal);
    this.call(FN.iter_close);
    this.localGet(prevSubj);
    this.call(FN.set_subject);
    this.localGet(cntLocal);
    this.call(FN.box_i32);
  }

  private emitUniqByLoop(listLocal: number, keyExpr: Expr): void {
    const keysLocal = this.allocI32();
    this.emitMapLoop(listLocal, keyExpr);
    this.localSet(keysLocal);
    const argsList = this.allocI32();
    this.call(FN.list_new);
    this.localSet(argsList);
    this.localGet(argsList);
    this.localGet(listLocal);
    this.call(FN.list_push);
    this.emit(OP_DROP);
    this.localGet(argsList);
    this.localGet(keysLocal);
    this.call(FN.list_push);
    this.emit(OP_DROP);
    this.pushStrPtrLen("pipe");
    this.pushStrPtrLen("uniq_by_keys");
    this.localGet(argsList);
    this.i32Const(0);
    this.call(FN.call_host);
  }

  private collectStringLitPatterns(pat: MatchPattern): string[] | null {
    if (pat.kind === "literal" && typeof pat.value === "string") return [pat.value];
    if (pat.kind === "or") {
      const out: string[] = [];
      for (const p of pat.patterns) {
        const sub = this.collectStringLitPatterns(p);
        if (!sub) return null;
        out.push(...sub);
      }
      return out;
    }
    return null;
  }

  private emitStringLitMatchWithLen(subjLocal: number, subjLenLocal: number, lits: string[]): void {
    // Group string literals by length so non-matching lengths skip ALL JS bin_op calls in pure WASM!
    const byLen = new Map<number, string[]>();
    for (const s of lits) {
      let arr = byLen.get(s.length);
      if (!arr) { arr = []; byLen.set(s.length, arr); }
      arr.push(s);
    }
    const matched = this.allocI32();
    this.i32Const(0);
    this.localSet(matched);
    this.emit(OP_BLOCK, BLOCK_VOID);
    for (const [len, group] of byLen) {
      this.localGet(subjLenLocal);
      this.i32Const(len);
      this.emit(OP_I32_EQ);
      this.emit(OP_IF, BLOCK_VOID);
      for (const s of group) {
        if (this.lm) {
          this.localGet(subjLocal);
          this.i32Const(this.pool.internLmStr(s));
          this.call(this.lm.str_eq);
        } else {
          this.i32Const(BIN_OP_CODES["=="]);
          this.localGet(subjLocal);
          this.emitStrHandle(s);
          this.call(FN.bin_op);
          this.call(FN.is_truthy);
        }
        this.emit(OP_IF, BLOCK_VOID);
        this.i32Const(1);
        this.localSet(matched);
        this.emit(OP_BR, ...uleb(2));
        this.emit(OP_END);
      }
      this.emit(OP_BR, ...uleb(1));
      this.emit(OP_END);
    }
    this.emit(OP_END);
    this.localGet(matched);
  }

  private tryEmitMatchBrTable(subject: Expr, arms: MatchArm[], isBool: boolean): boolean {
    if (arms.length < 2 || !this.isKnownNumeric(subject)) return false;

    const intArms: Array<{ keys: number[]; arm: MatchArm }> = [];
    let defaultArm: MatchArm | null = null;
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

    for (let idx = 0; idx < arms.length; idx++) {
      const arm = arms[idx];
      if (arm.guard) return false;
      const p = arm.pattern;
      if (p.kind === "wildcard" || p.kind === "binding") {
        if (idx !== arms.length - 1) return false;
        defaultArm = arm;
      } else {
        const ks: number[] = [];
        if (!collectIntKeys(p, ks) || ks.length === 0) return false;
        intArms.push({ keys: ks, arm });
      }
    }

    if (intArms.length < 2) return false;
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
    if (span < 0 || span > 512 || span > totalKeys * 4 + 16) return false;

    const n = intArms.length;
    const targets = new Array<number>(span + 1).fill(n);
    for (let i = 0; i < n; i++) {
      for (const k of intArms[i].keys) targets[k - minKey] = i;
    }

    const subjF = this.allocF64();
    const subjI = this.allocI32();
    const resLocal = this.allocI32();
    this.emitNumExpr(subject);
    this.localSet(subjF);
    this.i32Const(0);
    this.localSet(resLocal);

    const emitBoolBody = (stmts: Stmt[]) => {
      for (let i = 0; i < stmts.length; i++) {
        const st = stmts[i];
        if (i === stmts.length - 1 && st.kind === "expr") {
          this.emitBoolExpr(st.expr);
          this.localSet(resLocal);
        } else if (i === stmts.length - 1 && st.kind === "if") {
          this.emitBoolExpr(st.cond);
          this.emit(OP_IF, BLOCK_VOID);
          emitBoolBody(st.thenBranch);
          if (st.elseBranch.length > 0) {
            this.emit(OP_ELSE);
            emitBoolBody(st.elseBranch);
          }
          this.emit(OP_END);
        } else {
          this.emitStmt(st);
        }
      }
    };

    this.emit(OP_BLOCK, BLOCK_VOID); // $done
    const doneDepth = this.blockDepth;
    this.emit(OP_BLOCK, BLOCK_VOID); // $default
    const defDepth = this.blockDepth;
    for (let i = 0; i < n; i++) this.emit(OP_BLOCK, BLOCK_VOID);

    // Range check [minKey, maxKey] (auto-rejects NaN / Inf so i32.trunc_f64_s never traps)
    this.localGet(subjF);
    this.f64Const(minKey);
    this.emit(OP_F64_GE);
    this.localGet(subjF);
    this.f64Const(maxKey);
    this.emit(OP_F64_LE);
    this.emit(OP_I32_AND);
    this.emit(OP_I32_EQZ);
    this.emit(OP_BR_IF, ...uleb(this.blockDepth - defDepth));

    this.localGet(subjF);
    this.emit(OP_I32_TRUNC_F64_S);
    this.localSet(subjI);
    this.localGet(subjI);
    this.emit(OP_F64_CONVERT_I32_S);
    this.localGet(subjF);
    this.emit(OP_F64_NE);
    this.emit(OP_BR_IF, ...uleb(this.blockDepth - defDepth));

    this.localGet(subjI);
    if (minKey !== 0) {
      this.i32Const(minKey);
      this.emit(OP_I32_SUB);
    }
    const brTableBytes: number[] = [...uleb(targets.length)];
    for (const t of targets) brTableBytes.push(...uleb(t));
    brTableBytes.push(...uleb(n));
    this.emit(OP_BR_TABLE, ...brTableBytes);

    for (let i = 0; i < n; i++) {
      this.emit(OP_END);
      if (isBool) emitBoolBody(intArms[i].arm.body);
      else this.emitMatchArmBody(intArms[i].arm.body, resLocal);
      this.emit(OP_BR, ...uleb(this.blockDepth - doneDepth));
    }
    this.emit(OP_END); // $default
    if (defaultArm) {
      if (defaultArm.pattern.kind === "binding") {
        const wSlot = this.wasmLocals.get(defaultArm.pattern.name);
        const fSlot = this.f64Locals.get(defaultArm.pattern.name);
        if (fSlot !== undefined) {
          this.localGet(subjF);
          this.localSet(fSlot);
        } else if (wSlot !== undefined) {
          this.localGet(subjF);
          this.call(FN.box_f64);
          this.localSet(wSlot);
        } else {
          this.pushStrPtrLen(defaultArm.pattern.name);
          this.localGet(subjF);
          this.call(FN.box_f64);
          this.call(FN.set_local);
        }
      }
      if (isBool) emitBoolBody(defaultArm.body);
      else this.emitMatchArmBody(defaultArm.body, resLocal);
    }
    this.emit(OP_END); // $done
    this.localGet(resLocal);
    return true;
  }

  private emitMatchBool(subject: Expr, arms: MatchArm[]): void {
    if (this.tryEmitMatchBrTable(subject, arms, true)) return;
    const subjLocal = this.allocI32();
    const resLocal = this.allocI32();
    this.emitExpr(subject, false);
    this.localSet(subjLocal);
    this.i32Const(0);
    this.localSet(resLocal);

    let subjLenLocal = -1;
    const armStrLits = arms.map((a) => this.collectStringLitPatterns(a.pattern));
    if (armStrLits.some((x) => x !== null && x.length >= 2)) {
      subjLenLocal = this.allocI32();
      this.emitValLenI32(() => this.localGet(subjLocal));
      this.localSet(subjLenLocal);
    }

    this.emit(OP_BLOCK, BLOCK_VOID);
    for (let ai = 0; ai < arms.length; ai++) {
      const arm = arms[ai];
      const strLits = armStrLits[ai];
      if (subjLenLocal >= 0 && strLits) {
        this.emitStringLitMatchWithLen(subjLocal, subjLenLocal, strLits);
      } else {
        this.emitPatternMatch(subjLocal, arm.pattern);
      }
      this.emit(OP_IF, BLOCK_VOID);
      const emitBody = (stmts: Stmt[]) => {
        for (let i = 0; i < stmts.length; i++) {
          const st = stmts[i];
          if (i === stmts.length - 1 && st.kind === "expr") {
            this.emitBoolExpr(st.expr);
            this.localSet(resLocal);
          } else if (i === stmts.length - 1 && st.kind === "if") {
            this.emitBoolExpr(st.cond);
            this.emit(OP_IF, BLOCK_VOID);
            emitBody(st.thenBranch);
            if (st.elseBranch.length > 0) {
              this.emit(OP_ELSE);
              emitBody(st.elseBranch);
            }
            this.emit(OP_END);
          } else {
            this.emitStmt(st);
          }
        }
      };
      if (arm.guard) {
        this.emitBoolExpr(arm.guard);
        this.emit(OP_IF, BLOCK_VOID);
        emitBody(arm.body);
        this.emit(OP_BR, ...uleb(2));
        this.emit(OP_END);
      } else {
        emitBody(arm.body);
        this.emit(OP_BR, ...uleb(1));
      }
      this.emit(OP_END);
    }
    this.emit(OP_END);
    this.localGet(resLocal);
  }

  private emitMatch(subject: Expr, arms: MatchArm[]): void {
    if (this.tryEmitMatchBrTable(subject, arms, false)) return;
    const subjLocal = this.allocI32();
    const resLocal = this.allocI32();
    this.emitExpr(subject, false);
    this.localSet(subjLocal);
    this.i32Const(0);
    this.localSet(resLocal);

    let subjLenLocal = -1;
    const armStrLits = arms.map((a) => this.collectStringLitPatterns(a.pattern));
    if (armStrLits.some((x) => x !== null && x.length >= 2)) {
      subjLenLocal = this.allocI32();
      this.emitValLenI32(() => this.localGet(subjLocal));
      this.localSet(subjLenLocal);
    }

    this.emit(OP_BLOCK, BLOCK_VOID);
    for (let ai = 0; ai < arms.length; ai++) {
      const arm = arms[ai];
      const strLits = armStrLits[ai];
      if (subjLenLocal >= 0 && strLits) {
        this.emitStringLitMatchWithLen(subjLocal, subjLenLocal, strLits);
      } else {
        this.emitPatternMatch(subjLocal, arm.pattern);
      }
      this.emit(OP_IF, BLOCK_VOID);
      if (arm.guard) {
        this.emitBoolExpr(arm.guard);
        this.emit(OP_IF, BLOCK_VOID);
        this.emitMatchArmBody(arm.body, resLocal);
        this.emit(OP_BR, ...uleb(2));
        this.emit(OP_END);
      } else {
        this.emitMatchArmBody(arm.body, resLocal);
        this.emit(OP_BR, ...uleb(1));
      }
      this.emit(OP_END);
    }
    this.emit(OP_END);

    this.localGet(resLocal);
  }

  private emitMatchArmBody(body: Stmt[], resLocal: number): void {
    for (let i = 0; i < body.length; i++) {
      const st = body[i];
      if (i === body.length - 1 && st.kind === "expr") {
        this.emitExpr(st.expr, false);
        this.localSet(resLocal);
      } else if (i === body.length - 1 && st.kind === "if") {
        this.emitBoolExpr(st.cond);
        this.emit(OP_IF, BLOCK_VOID);
        this.emitMatchArmBody(st.thenBranch, resLocal);
        if (st.elseBranch.length > 0) {
          this.emit(OP_ELSE);
          this.emitMatchArmBody(st.elseBranch, resLocal);
        }
        this.emit(OP_END);
      } else {
        this.emitStmt(st);
      }
    }
  }

  private emitPatternMatch(valLocal: number, pat: MatchPattern): void {
    switch (pat.kind) {
      case "wildcard":
        this.i32Const(1);
        return;
      case "binding": {
        const wSlot = this.wasmLocals.get(pat.name);
        if (wSlot !== undefined) {
          this.localGet(valLocal);
          this.localSet(wSlot);
        } else {
          this.pushStrPtrLen(pat.name);
          this.localGet(valLocal);
          this.call(FN.set_local);
        }
        this.i32Const(1);
        return;
      }
      case "literal":
        if (this.lm && typeof pat.value === "string") {
          this.localGet(valLocal);
          this.i32Const(this.pool.internLmStr(pat.value));
          this.call(this.lm.str_eq);
          return;
        }
        this.i32Const(BIN_OP_CODES["=="]);
        this.localGet(valLocal);
        if (pat.value === null) {
          this.i32Const(0);
        } else if (typeof pat.value === "boolean") {
          this.i32Const(pat.value ? 1 : 0);
          this.call(FN.bool_const);
        } else if (typeof pat.value === "string") {
          this.emitStrHandle(pat.value);
        } else if (Number.isInteger(pat.value)) {
          this.i64Const(BigInt(pat.value));
          this.call(FN.int_const);
        } else {
          this.f64Const(pat.value);
          this.call(FN.float_const);
        }
        this.call(FN.bin_op);
        this.call(FN.is_truthy);
        return;
      case "enum_variant": {
        const ev = this.resolveEnumConst(pat.enumName, pat.variant) ?? 0;
        this.localGet(valLocal);
        this.call(FN.unbox_f64);
        this.f64Const(ev);
        this.emit(OP_F64_EQ);
        return;
      }
      case "range":
        this.localGet(valLocal);
        this.f64Const(pat.start);
        this.f64Const(pat.end);
        this.i32Const(pat.inclusive ? 1 : 0);
        this.call(FN.in_range);
        return;
      case "or": {
        const okLocal = this.allocI32();
        this.i32Const(0);
        this.localSet(okLocal);
        for (const sub of pat.patterns) {
          this.localGet(okLocal);
          this.emit(OP_I32_EQZ);
          this.emit(OP_IF, BLOCK_VOID);
          this.emitPatternMatch(valLocal, sub);
          this.localSet(okLocal);
          this.emit(OP_END);
        }
        this.localGet(okLocal);
        return;
      }
      case "record": {
        const okLocal = this.allocI32();
        const fieldLocal = this.allocI32();
        this.i32Const(0);
        this.localSet(okLocal);
        this.localGet(valLocal);
        this.call(FN.is_record);
        this.emit(OP_IF, BLOCK_VOID);
        this.i32Const(1);
        this.localSet(okLocal);
        for (const f of pat.fields) {
          this.localGet(okLocal);
          this.emit(OP_IF, BLOCK_VOID);
          this.localGet(valLocal);
          this.pushStrPtrLen(f.key);
          this.call(FN.has_prop);
          this.emit(OP_IF, BLOCK_VOID);
          this.localGet(valLocal);
          this.pushStrPtrLen(f.key);
          this.call(FN.get_prop);
          this.localSet(fieldLocal);
          this.emitPatternMatch(fieldLocal, f.pattern);
          this.localSet(okLocal);
          this.emit(OP_ELSE);
          this.i32Const(0);
          this.localSet(okLocal);
          this.emit(OP_END);
          this.emit(OP_END);
        }
        this.emit(OP_END);
        this.localGet(okLocal);
        return;
      }
      case "list": {
        const okLocal = this.allocI32();
        const itemLocal = this.allocI32();
        const restLocal = this.allocI32();
        this.i32Const(0);
        this.localSet(okLocal);
        this.localGet(valLocal);
        this.call(FN.is_list);
        this.emit(OP_IF, BLOCK_VOID);
        this.localGet(valLocal);
        this.call(FN.iter_len);
        this.i32Const(pat.items.length);
        if (pat.rest !== undefined) {
          this.emit(OP_I32_GE_U);
        } else {
          this.emit(OP_I32_EQ);
        }
        this.emit(OP_IF, BLOCK_VOID);
        this.i32Const(1);
        this.localSet(okLocal);
        for (let i = 0; i < pat.items.length; i++) {
          this.localGet(okLocal);
          this.emit(OP_IF, BLOCK_VOID);
          this.localGet(valLocal);
          this.i32Const(i);
          this.call(FN.iter_get);
          this.localSet(itemLocal);
          this.emitPatternMatch(itemLocal, pat.items[i]);
          this.localSet(okLocal);
          this.emit(OP_END);
        }
        if (pat.rest !== undefined && pat.rest !== "_") {
          this.localGet(okLocal);
          this.emit(OP_IF, BLOCK_VOID);
          this.localGet(valLocal);
          this.i32Const(pat.items.length);
          this.call(FN.list_slice);
          const wRest = this.wasmLocals.get(pat.rest);
          if (wRest !== undefined) {
            this.localSet(wRest);
          } else {
            this.localSet(restLocal);
            this.pushStrPtrLen(pat.rest);
            this.localGet(restLocal);
            this.call(FN.set_local);
          }
          this.emit(OP_END);
        }
        this.emit(OP_END);
        this.emit(OP_END);
        this.localGet(okLocal);
        return;
      }
    }
  }

  finishInto(out: ByteWriter): void {
    // RLE-encode interleaved `i32` / `f64` extra locals into valid WASM local declarations
    const runs: Array<{ count: number; type: number }> = [];
    for (let i = 0; i < this.extraLocalTypes.length; i++) {
      const t = this.extraLocalTypes[i]!;
      const last = runs[runs.length - 1];
      if (last && last.type === t) last.count++;
      else runs.push({ count: 1, type: t });
    }
    const hdrBuf = runs.length * 6 + 8 <= _wasmScratchHdr.length ? _wasmScratchHdr : new Uint8Array(runs.length * 6 + 8);
    let lp = 0;
    const writeUleb = (dst: Uint8Array, off: number, n: number): number => {
      let v = n >>> 0;
      do {
        let b = v & 0x7f;
        v >>>= 7;
        if (v !== 0) b |= 0x80;
        dst[off++] = b;
      } while (v !== 0);
      return off;
    };
    lp = writeUleb(hdrBuf, lp, runs.length);
    for (let i = 0; i < runs.length; i++) {
      lp = writeUleb(hdrBuf, lp, runs[i]!.count);
      hdrBuf[lp++] = runs[i]!.type;
    }
    const bodyLen = lp + this.code.len + 1;
    out.uleb(bodyLen);
    out.bytes(hdrBuf.subarray(0, lp));
    out.bytes(this.code.view());
    out.u8(OP_END);
  }

  finish(): Uint8Array {
    const out = new ByteWriter(this.code.len + 32);
    this.finishInto(out);
    return out.view();
  }
}

function analyzeNumericRootGlobals(checked: CheckedProgram): {
  names: string[];
  map: Map<string, number>;
} {
  const numericFnNames = new Set<string>(["int", "float", "len"]);
  for (const fn of checked.program.fns) {
    if (fn.returnType === "int" || fn.returnType === "float") numericFnNames.add(fn.name);
  }
  for (const vw of checked.program.views ?? []) {
    if (vw.typeName === "int" || vw.typeName === "float") numericFnNames.add(vw.name);
  }

  // Names shadowed anywhere by non-root bindings are excluded conservatively
  const excluded = new Set<string>();
  for (const inp of checked.program.inputs) excluded.add(inp.name);
  for (const sec of checked.program.secrets) excluded.add(sec.name);
  for (const vw of checked.program.views ?? []) {
    excluded.add(vw.name);
    for (const p of vw.params) excluded.add(p.name);
  }
  for (const fn of checked.program.fns) {
    for (const p of fn.params) excluded.add(p.name);
  }
  for (const st of checked.states) {
    for (const v of st.vars) excluded.add(v.name);
    for (const p of st.params) excluded.add(p.name);
    for (const h of st.onHandlers) {
      for (const p of h.params) excluded.add(p);
    }
  }

  const rootAssigns = new Map<string, Array<{ op: "=" | "+=" | "-="; value: Expr; blockId: number }>>();
  const blockLocalAssigns = new Map<number, Map<string, Expr[]>>();
  const blockRangeVars = new Map<number, Set<string>>();
  const blockNonNum = new Map<number, Set<string>>();
  let nextBlockId = 1;

  const candidateNames = new Set<string>();
  for (const v of checked.program.vars) {
    if (!v.sealed && !excluded.has(v.name)) {
      candidateNames.add(v.name);
      rootAssigns.set(v.name, [{ op: "=", value: v.init, blockId: 0 }]);
    }
  }
  if (candidateNames.size === 0) return { names: [], map: new Map() };

  const scanPat = (pat: MatchPattern, blockId: number) => {
    if (pat.kind === "binding") {
      excluded.add(pat.name);
      blockNonNum.get(blockId)?.add(pat.name);
    } else if (pat.kind === "record") {
      for (const f of pat.fields) scanPat(f.pattern, blockId);
    } else if (pat.kind === "list") {
      for (const it of pat.items) scanPat(it, blockId);
      if (pat.rest && pat.rest !== "_") {
        excluded.add(pat.rest);
        blockNonNum.get(blockId)?.add(pat.rest);
      }
    } else if (pat.kind === "or") {
      for (const p of pat.patterns) scanPat(p, blockId);
    }
  };

  const scanExpr = (e: Expr, inPureFn: boolean, blockId: number) => {
    switch (e.kind) {
      case "match":
        scanExpr(e.subject, inPureFn, blockId);
        for (const arm of e.arms) {
          scanPat(arm.pattern, blockId);
          if (arm.guard) scanExpr(arm.guard, inPureFn, blockId);
          scanStmts(arm.body, inPureFn, blockId);
        }
        break;
      case "lambda":
        for (const p of e.params) {
          excluded.add(p);
          blockNonNum.get(blockId)?.add(p);
        }
        scanExpr(e.body, inPureFn, blockId);
        break;
      case "pipe":
        scanExpr(e.left, inPureFn, blockId);
        if (e.stage.kind === "lambda") {
          for (const p of e.stage.params) {
            excluded.add(p);
            blockNonNum.get(blockId)?.add(p);
          }
          scanExpr(e.stage.body, inPureFn, blockId);
        } else if (e.stage.kind === "verb") {
          for (const a of e.stage.args) scanExpr(a, inPureFn, blockId);
          for (const na of e.stage.namedArgs) scanExpr(na.value, inPureFn, blockId);
        }
        break;
      case "transact":
      case "try_block":
      case "with_ctx":
      case "within":
      case "cd":
        scanStmts(e.body, inPureFn, blockId);
        break;
      case "concurrent_expr":
        for (const b of e.branches) scanExpr(b.expr, inPureFn, blockId);
        break;
      case "binary":
        scanExpr(e.left, inPureFn, blockId);
        scanExpr(e.right, inPureFn, blockId);
        break;
      case "unary":
      case "try":
      case "try_propagate":
      case "spread":
        scanExpr(e.expr, inPureFn, blockId);
        break;
      case "ternary":
        scanExpr(e.cond, inPureFn, blockId);
        scanExpr(e.thenExpr, inPureFn, blockId);
        scanExpr(e.elseExpr, inPureFn, blockId);
        break;
      case "call":
        scanExpr(e.callee, inPureFn, blockId);
        for (const a of e.args) scanExpr(a, inPureFn, blockId);
        for (const na of e.namedArgs) scanExpr(na.value, inPureFn, blockId);
        break;
      case "list":
        for (const it of e.items) scanExpr(it, inPureFn, blockId);
        break;
      case "record":
        for (const en of e.entries) scanExpr(en.value, inPureFn, blockId);
        break;
      case "prop":
        scanExpr(e.object, inPureFn, blockId);
        break;
      case "index":
        scanExpr(e.object, inPureFn, blockId);
        scanExpr(e.index, inPureFn, blockId);
        break;
      case "string":
      case "shell":
        for (const p of e.parts) if (p.kind === "expr") scanExpr(p.expr, inPureFn, blockId);
        break;
    }
  };

  const scanStmts = (stmts: Stmt[], inPureFn: boolean, blockId: number) => {
    for (const s of stmts) {
      if (s.kind === "assign") {
        if (inPureFn) {
          excluded.add(s.name);
        } else if (candidateNames.has(s.name)) {
          rootAssigns.get(s.name)!.push({ op: s.op, value: s.value, blockId });
        } else if (blockId > 0) {
          const locals = blockLocalAssigns.get(blockId)!;
          let arr = locals.get(s.name);
          if (!arr) { arr = []; locals.set(s.name, arr); }
          arr.push(s.value);
        }
        scanExpr(s.value, inPureFn, blockId);
      } else if (s.kind === "for") {
        excluded.add(s.iterVar);
        if (blockId > 0) {
          if (s.iterable.kind === "range") blockRangeVars.get(blockId)!.add(s.iterVar);
          else blockNonNum.get(blockId)!.add(s.iterVar);
        }
        scanExpr(s.iterable, inPureFn, blockId);
        scanStmts(s.body, inPureFn, blockId);
      } else if (s.kind === "if") {
        scanExpr(s.cond, inPureFn, blockId);
        scanStmts(s.thenBranch, inPureFn, blockId);
        scanStmts(s.elseBranch, inPureFn, blockId);
      } else if (s.kind === "return") {
        if (s.value) scanExpr(s.value, inPureFn, blockId);
      } else if (s.kind === "expr") {
        scanExpr(s.expr, inPureFn, blockId);
      } else if (s.kind === "emit") {
        for (const a of s.args) scanExpr(a, inPureFn, blockId);
      } else if (s.kind === "defer") {
        scanStmts(s.body, inPureFn, blockId);
      } else if (s.kind === "transition") {
        for (const a of s.target.args) scanExpr(a, inPureFn, blockId);
      }
    }
  };

  const newBlock = (params: string[] = []): number => {
    const id = nextBlockId++;
    blockLocalAssigns.set(id, new Map());
    blockRangeVars.set(id, new Set());
    blockNonNum.set(id, new Set(params));
    return id;
  };

  for (const fn of checked.program.fns) scanStmts(fn.body, true, 0);
  for (const vw of checked.program.views ?? []) scanStmts(vw.body, true, 0);
  for (const st of checked.states) {
    const bEntry = newBlock();
    scanStmts(st.entry, false, bEntry);
    const bExit = newBlock();
    scanStmts(st.exit, false, bExit);
    const bBody = newBlock();
    scanStmts(st.body, false, bBody);
    for (const h of st.onHandlers) {
      const bH = newBlock(h.params);
      if (h.guard) scanExpr(h.guard, false, bH);
      scanStmts(h.action, false, bH);
      if (h.target) for (const a of h.target.args) scanExpr(a, false, bH);
    }
    for (const tm of st.timers) {
      const bTm = newBlock();
      scanStmts(tm.action, false, bTm);
      if (tm.target) for (const a of tm.target.args) scanExpr(a, false, bTm);
    }
  }
  for (const m of checked.program.migrations) {
    const bMig = newBlock();
    scanStmts(m.body, false, bMig);
  }

  const isNumericExpr = (expr: Expr, validSet: Set<string>, localNums?: Set<string>): boolean => {
    switch (expr.kind) {
      case "int":
      case "float":
        return true;
      case "ident":
        return validSet.has(expr.name) || (localNums !== undefined && localNums.has(expr.name));
      case "unary":
        return expr.op === "-";
      case "binary":
        if (expr.op === "-" || expr.op === "*" || expr.op === "/") return true;
        if (expr.op === "+") return isNumericExpr(expr.left, validSet, localNums) && isNumericExpr(expr.right, validSet, localNums);
        return false;
      case "ternary":
        return isNumericExpr(expr.thenExpr, validSet, localNums) && isNumericExpr(expr.elseExpr, validSet, localNums);
      case "prop":
        return expr.prop === "len" || expr.prop === "byteLen";
      case "call":
        if (expr.callee.kind === "ident" && numericFnNames.has(expr.callee.name)) return true;
        if (expr.callee.kind === "prop") {
          const p = expr.callee.prop;
          if (p === "indexOf" || p === "charCode") return true;
          if (expr.callee.object.kind === "ident" && expr.callee.object.name === "math") return true;
          if (
            expr.callee.object.kind === "ident" &&
            expr.callee.object.name === "f64" &&
            ["toBits", "fromBits", "bitsLo", "bitsHi", "fromHalves", "truncSat", "truncSat32"].includes(expr.callee.prop)
          ) return true;
        }
        return false;
      default:
        return false;
    }
  };

  const computeBlockLocalNums = (blockId: number, validSet: Set<string>): Set<string> => {
    const numSet = new Set<string>();
    if (blockId === 0) return numSet;
    const locals = blockLocalAssigns.get(blockId)!;
    const nonNum = blockNonNum.get(blockId)!;
    for (const rv of blockRangeVars.get(blockId)!) {
      if (!nonNum.has(rv) && !locals.has(rv)) numSet.add(rv);
    }
    for (const lname of locals.keys()) {
      if (!nonNum.has(lname)) numSet.add(lname);
    }
    let lChanged = true;
    while (lChanged) {
      lChanged = false;
      for (const [lname, exprs] of locals) {
        if (!numSet.has(lname)) continue;
        if (exprs.length === 0 || !exprs.every((ex) => isNumericExpr(ex, validSet, numSet))) {
          numSet.delete(lname);
          lChanged = true;
        }
      }
    }
    return numSet;
  };

  // Greatest-fixpoint refinement: drop any candidate with a non-numeric assignment
  const valid = new Set<string>();
  for (const name of candidateNames) {
    if (!excluded.has(name)) valid.add(name);
  }
  let changed = true;
  while (changed) {
    changed = false;
    const blockNumCache = new Map<number, Set<string>>();
    const getBlockNums = (bid: number) => {
      let s = blockNumCache.get(bid);
      if (!s) {
        s = computeBlockLocalNums(bid, valid);
        blockNumCache.set(bid, s);
      }
      return s;
    };
    for (const name of Array.from(valid)) {
      const assigns = rootAssigns.get(name) ?? [];
      const ok = assigns.every((a) => isNumericExpr(a.value, valid, getBlockNums(a.blockId)));
      if (!ok) {
        valid.delete(name);
        changed = true;
      }
    }
  }

  const names = Array.from(valid);
  const map = new Map<string, number>();
  // Global 0 is `fuel_remaining`; numeric root globals start at index 1.
  names.forEach((name, i) => map.set(name, 1 + i));
  return { names, map };
}

export function emitWasm(checked: CheckedProgram, options: EmitWasmOptions = {}): Uint8Array {
  const wasmTarget = options.target ?? defaultWasmTarget(true);
  const loweredProg = lowerTargetMatchesInProgram(checked.program, wasmTarget);
  checked = { ...checked, program: loweredProg, states: lowerTargetMatchesInStates(checked.states, wasmTarget) };
  const mode: ExecutionMode = options.mode ?? "safe";
  const isRawMode = mode === "raw";
  const fuelMetering: FuelMeteringMode =
    options.fuelMetering ?? (isRawMode ? "off" : mode === "fast" ? "loops" : "full");
  const { names: numericRootNames, map: numericRootGlobals } = analyzeNumericRootGlobals(checked);
  const pool = new StringPool();
  pool.execMode = mode;

  const types: Array<{ params: number[]; results: number[] }> = [];
  const typeIndex = new Map<string, number>();
  const getType = (params: number[], results: number[]): number => {
    const key = `${params.join(",")}=>${results.join(",")}`;
    const existing = typeIndex.get(key);
    if (existing !== undefined) return existing;
    const idx = types.length;
    types.push({ params, results });
    typeIndex.set(key, idx);
    return idx;
  };

  const importTypeIds = IMPORTS.map((imp) => getType(imp.params, imp.results));

  const tInit = getType([], []);
  const tEnter = getType([VAL_I32], []);
  const tExit = getType([VAL_I32], []);
  const tHandle = getType([VAL_I32, VAL_I32], [VAL_I32]);
  const tInvariants = getType([], [VAL_I32]);
  const tEventually = getType([], [VAL_I32]);
  const tMigrate = getType([VAL_I32], []);
  const tEvalView = getType([VAL_I32, VAL_I32], [VAL_I32]);

  // Register native WASM indices for all user `fn` declarations with unboxed scalar ABIs!
  const enumNameSet = new Set([
    ...(checked.program.enums ?? []).filter((e) => !e.isPayloadEnum).map((e) => e.name),
    ...(checked.program.bitsets ?? []).map((b) => b.name),
  ]);
  const typeToAbi = (t?: string): ValueAbi => {
    if (!t) return "val";
    const clean = t.trim();
    if (ALL_SIMD_TYPES.has(clean)) return `simd:${clean}`;
    if (WASM_SCALAR_NUM_TYPES.has(clean) || enumNameSet.has(clean)) return "num";
    if (clean === "bool") return "bool";
    return "val";
  };
  const abiToWasmVals = (a: ValueAbi): number[] => {
    if (a.startsWith("simd:")) {
      const k = getSimdTypeInfo(a.slice(5))!.k128;
      return Array.from({ length: k }, () => VAL_V128);
    }
    return [a === "num" ? VAL_F64 : VAL_I32];
  };

  const baseIdx = IMPORTS.length;
  const userFns = new Map<string, UserFnInfo>();
  const userFnTypeIds: number[] = [];
  checked.program.fns.forEach((fn, idx) => {
    const funcIdx = baseIdx + 8 + idx;
    const paramAbis: ValueAbi[] = fn.params.map((p) => (p.mutable ? "val" : typeToAbi(p.typeName)));
    const rawRetAbi = typeToAbi(fn.returnType);
    const retAbi: ValueAbi = rawRetAbi !== "val" && !exprHasTryPropagateOrNullReturn(fn.body) ? rawRetAbi : "val";
    userFns.set(fn.name, { funcIdx, params: fn.params, paramAbis, retAbi });
    userFnTypeIds.push(getType(paramAbis.flatMap(abiToWasmVals), abiToWasmVals(retAbi)));
  });

  // Tree-shake WASM linear-memory runtime: emit only if the program actually uses v0.5 linear-memory features!
  const programUsesLm = (): boolean => {
    if ((checked.program.structs ?? []).length > 0) return true;
    const checkE = (e: Expr): boolean => {
      switch (e.kind) {
        case "typed_array":
        case "struct_lit":
        case "inline_wasm":
          return true;
        case "struct_with":
          return true;
        case "index":
          return e.index.kind === "range" || checkE(e.object) || checkE(e.index);
        case "call":
          if (e.callee.kind === "ident" && (e.callee.name === "Cursor" || e.callee.name === "bytes" || e.callee.name === "bitset" || e.callee.name === "BitSet" || ALL_SIMD_TYPES.has(e.callee.name))) return true;
          if (e.callee.kind === "prop" && e.callee.object.kind === "ident" && ALL_SIMD_TYPES.has(e.callee.object.name)) return true;
          if (e.callee.kind === "prop" && e.callee.object.kind === "prop" && e.callee.object.object.kind === "ident" && ALL_SIMD_TYPES.has(e.callee.object.object.name)) return true;
          if (e.callee.kind === "prop" && e.callee.object.kind === "ident" && (e.callee.object.name === "str" || e.callee.object.name === "bytes") && (e.callee.prop === "builder" || e.callee.prop === "from")) return true;
          if (e.callee.kind === "prop" && (e.callee.prop === "byte" || e.callee.prop === "charCode" || e.callee.prop === "xxhash32" || e.callee.prop === "xxhash64" || e.callee.prop === "crc32" || e.callee.prop === "crc32c" || (e.callee.object.kind === "prop" && e.callee.object.prop === "parse" && (e.callee.prop === "i64" || e.callee.prop === "u64" || e.callee.prop === "hex")))) return true;
          return checkE(e.callee) || e.args.some(checkE) || e.namedArgs.some((n) => checkE(n.value));
        case "binary": return checkE(e.left) || checkE(e.right);
        case "unary": case "try": case "try_propagate": case "spread": return checkE(e.expr);
        case "ternary": return checkE(e.cond) || checkE(e.thenExpr) || checkE(e.elseExpr);
        case "prop": return checkE(e.object);
        case "list": case "tuple": return e.items.some(checkE);
        case "record": return e.entries.some((en) => checkE(en.value));
        case "string": case "shell": return e.parts.some((p) => p.kind === "expr" && checkE(p.expr));
        case "range": return checkE(e.start) || checkE(e.end);
        case "quantifier": return checkE(e.domain) || checkE(e.body);
        case "lambda": return checkE(e.body);
        case "pipe": return checkE(e.left) || (e.stage.kind === "lambda" ? checkE(e.stage.body) : e.stage.kind === "verb" ? e.stage.args.some(checkE) : false);
        case "match": return checkE(e.subject) || e.arms.some((a) => (a.guard ? checkE(a.guard) : false) || checkS(a.body));
        case "transact": case "try_block": case "with_ctx": case "within": case "cd": return checkS(e.body);
        case "concurrent_expr": return e.branches.some((b) => checkE(b.expr));
        default: return false;
      }
    };
    const checkS = (ss: Stmt[]): boolean => {
      for (const s of ss) {
        if (s.kind === "index_assign") return true;
        if (s.kind === "assign" && checkE(s.value)) return true;
        if (s.kind === "var" && checkE(s.decl.init)) return true;
        if (s.kind === "if" && (checkE(s.cond) || checkS(s.thenBranch) || checkS(s.elseBranch))) return true;
        if (s.kind === "for" && (checkE(s.iterable) || checkS(s.body))) return true;
        if (s.kind === "return" && s.value && checkE(s.value)) return true;
        if (s.kind === "expr" && checkE(s.expr)) return true;
        if (s.kind === "emit" && s.args.some(checkE)) return true;
        if (s.kind === "transition" && s.target.args.some(checkE)) return true;
        if (s.kind === "defer" && checkS(s.body)) return true;
      }
      return false;
    };
    if (checkS(checked.program.topStmts)) return true;
    for (const v of checked.program.vars) if (checkE(v.init)) return true;
    for (const fn of checked.program.fns) if (checkS(fn.body)) return true;
    for (const vw of checked.program.views ?? []) if (checkS(vw.body)) return true;
    for (const st of checked.states) {
      if (checkS(st.entry) || checkS(st.body) || checkS(st.exit)) return true;
      for (const h of st.onHandlers) if ((h.guard && checkE(h.guard)) || checkS(h.action)) return true;
      for (const t of st.timers) if ((t.guard && checkE(t.guard)) || checkS(t.action)) return true;
    }
    return false;
  };
  const usesLm = programUsesLm();

  // Register direct typed view functions (`__v_<pSig>_<rSig>__<name>`) to eliminate JS arg boxing & eval_view dispatch!
  const viewDecls = checked.program.views ?? [];
  const directViewInfos = viewDecls.map((vw, idx) => {
    const funcIdx = baseIdx + 8 + checked.program.fns.length + idx;
    const paramAbis: ValueAbi[] = vw.params.map((p) => typeToAbi(p.typeName));
    const rawRetAbi = typeToAbi(vw.typeName);
    const retAbi: ValueAbi = rawRetAbi !== "val" && !exprHasTryPropagateOrNullReturn(vw.body) ? rawRetAbi : "val";
    const typeId = getType(paramAbis.flatMap(abiToWasmVals), abiToWasmVals(retAbi));
    const sigChar = (a: ValueAbi, typeName?: string) =>
      a === "num" ? "f" : a === "bool" ? "b" : usesLm && typeName?.trim() === "str" ? "s" : "h";
    const pSig = vw.params.map((p, i) => sigChar(paramAbis[i], p.typeName)).join("");
    const exportName = `__v_${pSig}_${sigChar(retAbi)}__${vw.name}`;
    return { vw, funcIdx, paramAbis, retAbi, typeId, exportName };
  });
  const directViewTypeIds = directViewInfos.map((dv) => dv.typeId);

  // Global indices: K+1 = `$var_sp`, K+2 = `$heap_ptr`, K+3.. = durable typed-array globals (`__dt_<name>`)!
  const varSpGlobalIdx = 1 + numericRootNames.length;
  const heapPtrGlobalIdx = 2 + numericRootNames.length;
  const dtElemSpec: Record<string, { elemKind: number; elemSize: number }> = {
    u8: { elemKind: 0, elemSize: 1 }, i8: { elemKind: 1, elemSize: 1 },
    u16: { elemKind: 2, elemSize: 2 }, i16: { elemKind: 3, elemSize: 2 },
    u32: { elemKind: 4, elemSize: 4 }, i32: { elemKind: 5, elemSize: 4 },
    u64: { elemKind: 6, elemSize: 8 }, i64: { elemKind: 7, elemSize: 8 },
    f32: { elemKind: 8, elemSize: 4 }, f64: { elemKind: 9, elemSize: 8 },
  };
  const durableTbufInfos: Array<{ name: string; elemKind: number; elemSize: number; globalIdx: number }> = [];
  const durableTbufGlobals = new Map<string, number>();
  if (usesLm) {
    for (const v of checked.program.vars) {
      if (v.sealed || numericRootGlobals.has(v.name)) continue;
      let elemType: string | null = null;
      if (v.init.kind === "typed_array" && !v.init.soa && dtElemSpec[v.init.elemType]) {
        elemType = v.init.elemType;
      }
      if (elemType) {
        const spec = dtElemSpec[elemType];
        const globalIdx = 3 + numericRootNames.length + durableTbufInfos.length;
        durableTbufInfos.push({ name: v.name, elemKind: spec.elemKind, elemSize: spec.elemSize, globalIdx });
        durableTbufGlobals.set(v.name, globalIdx);
      }
    }
  }
  const lm = usesLm
    ? buildLmRuntime(baseIdx + 8 + checked.program.fns.length + directViewInfos.length, heapPtrGlobalIdx, getType, {
        null_const: FN.null_const,
        bool_const: FN.bool_const,
        box_i32: FN.box_i32,
        box_f64: FN.box_f64,
        unbox_f64: FN.unbox_f64,
        unbox_i32: FN.unbox_i32,
        is_truthy: FN.is_truthy,
        get_index: FN.get_index,
        list_push: FN.list_push,
        str_slice3: FN.str_slice3,
        str_char_code: FN.str_char_code,
        bin_op: FN.bin_op,
        lm_copy_bytes: FN.lm_copy_bytes,
        lm_str_from_mem: FN.lm_str_from_mem,
        lm_host_index_set: FN.lm_host_index_set,
        lm_read_endian: FN.lm_read_endian,
        lm_host_tbuf_op: FN.lm_host_tbuf_op,
      })
    : { fns: null as LmFnTable | null, typeIds: [] as number[], bodies: [] as Uint8Array[] };

  const cryptoSimd = scanCryptoSimdUsage(checked.program);
  const cryptoHelperBaseIdx = baseIdx + 8 + checked.program.fns.length + directViewInfos.length + lm.bodies.length;
  const cryptoHelperTypeIds: number[] = [];
  const cryptoHelperBodies: Uint8Array[] = [];
  if (cryptoSimd.usesAes) {
    pool.aesHelperFuncIdx = cryptoHelperBaseIdx + cryptoHelperBodies.length;
    cryptoHelperTypeIds.push(getType([VAL_V128, VAL_V128, VAL_I32], [VAL_V128]));
    cryptoHelperBodies.push(buildWasmAesRoundHelperBody());
  }
  if (cryptoSimd.usesClmul) {
    pool.clmulHelperFuncIdx = cryptoHelperBaseIdx + cryptoHelperBodies.length;
    cryptoHelperTypeIds.push(getType([VAL_I64, VAL_I64], [VAL_V128]));
    cryptoHelperBodies.push(buildWasmClmul64HelperBody());
  }

  // 1. init_machine()
  const initFn = new FnBuilder(0, pool, checked, false, userFns, false, fuelMetering, numericRootGlobals, varSpGlobalIdx, lm.fns, "val", durableTbufGlobals);
  for (const inp of checked.program.inputs) {
    if (inp.defaultExpr) {
      initFn.pushStrPtrLen(inp.name);
      initFn.call(FN.input_present);
      initFn.emit(OP_I32_CONST, ...sleb32(0));
      initFn.emit(OP_I32_EQ);
      initFn.emit(OP_IF, BLOCK_VOID);
      initFn.pushStrPtrLen(inp.name);
      initFn.emitExpr(inp.defaultExpr, false);
      initFn.call(FN.set_input_default);
      initFn.emit(OP_END);
    }
  }
  for (const sec of checked.program.secrets) {
    initFn.pushStrPtrLen(sec.name);
    initFn.emitExpr(sec.init, false);
    initFn.call(FN.set_secret);
  }
  for (const v of checked.program.vars) {
    const dtIdx = durableTbufGlobals.get(v.name);
    if (dtIdx !== undefined) {
      initFn.emitExpr(v.init, false);
      initFn.emit(OP_GLOBAL_SET, ...uleb(dtIdx));
      continue;
    }
    const gIdx = numericRootGlobals.get(v.name);
    if (gIdx !== undefined) {
      initFn.emitNumExpr(v.init);
      initFn.emit(OP_GLOBAL_SET, ...uleb(gIdx));
    } else {
      initFn.pushStrPtrLen(v.name);
      initFn.emitExpr(v.init, false);
      initFn.i32Const(0);
      initFn.call(FN.set_durable);
    }
  }

  // 2. enter_state(state_id: i32)
  const enterFn = new FnBuilder(1, pool, checked, false, userFns, false, fuelMetering, numericRootGlobals, varSpGlobalIdx, lm.fns, "val", durableTbufGlobals);
  const terminalStateName = checked.implicitTerminalState;
  enterFn.emitBrTableSwitch(
    0,
    checked.states.map((st) => () => {
      for (const p of st.params) {
        if (p.defaultExpr) {
          enterFn.pushStrPtrLen(p.name);
          enterFn.call(FN.state_arg_present);
          enterFn.emit(OP_I32_EQZ);
          enterFn.emit(OP_IF, BLOCK_VOID);
          enterFn.pushStrPtrLen(p.name);
          enterFn.emitExpr(p.defaultExpr, false);
          enterFn.call(FN.set_state_arg_default);
          enterFn.emit(OP_END);
        }
      }
      for (const v of st.vars) {
        enterFn.pushStrPtrLen(v.name);
        enterFn.emitExpr(v.init, false);
        enterFn.i32Const(1);
        enterFn.call(FN.set_durable);
      }
      if (st.entry.length > 0) enterFn.emitStmts(st.entry);
      const isTerminal = terminalStateName !== undefined && st.name === terminalStateName;
      if (st.body.length > 0) {
        enterFn.emitStmts(st.body, isTerminal);
      }
      if (isTerminal) {
        enterFn.call(FN.has_transitioned);
        enterFn.emit(OP_I32_CONST, ...sleb32(0));
        enterFn.emit(OP_I32_EQ);
        enterFn.emit(OP_IF, BLOCK_VOID);
        enterFn.i32Const(checked.stateIds.get("done")!);
        enterFn.i32Const(0);
        enterFn.call(FN.finish);
        enterFn.emit(OP_END);
      }
    }),
  );

  // 3. exit_state(state_id: i32)
  const exitFn = new FnBuilder(1, pool, checked, false, userFns, false, fuelMetering, numericRootGlobals, varSpGlobalIdx, lm.fns, "val", durableTbufGlobals);
  exitFn.emitBrTableSwitch(
    0,
    checked.states.map((st) => () => {
      if (st.exit.length > 0) exitFn.emitStmts(st.exit);
    }),
  );

  // 4. handle_event(state_id: i32, event_id: i32) -> i32
  const handleFn = new FnBuilder(2, pool, checked, true, userFns, false, fuelMetering, numericRootGlobals, varSpGlobalIdx, lm.fns, "val", durableTbufGlobals);
  handleFn.emitBrTableSwitch(
    0,
    checked.states.map((st) => () => {
      for (const h of st.onHandlers) {
        const evId = checked.eventIds.get(h.event)!;
        const isWildcard = h.event === "*";
        if (!isWildcard) {
          handleFn.localGet(1);
          handleFn.i32Const(evId);
          handleFn.emit(OP_I32_EQ);
          handleFn.emit(OP_IF, BLOCK_VOID);
        }

        const paramBindings: Array<{ name: string; slot: number }> = [];
        for (let pIdx = 0; pIdx < h.params.length; pIdx++) {
          const pSlot = handleFn.allocI32();
          handleFn.i32Const(pIdx);
          handleFn.call(FN.event_arg);
          handleFn.localSet(pSlot);
          paramBindings.push({ name: h.params[pIdx], slot: pSlot });
        }
        const handlerScanStmts: Stmt[] = [
          ...(h.guard ? [{ kind: "expr", expr: h.guard } as Stmt] : []),
          ...h.action,
          ...(h.target ? h.target.args.map((a) => ({ kind: "expr", expr: a }) as Stmt) : []),
        ];
        handleFn.bindFastLocals(paramBindings, handlerScanStmts);

        const emitMatchedBody = () => {
          if (h.action.length > 0) handleFn.emitStmts(h.action);
          if (h.target) {
            const targetId = checked.stateIds.get(h.target.state)!;
            const argsLocal = handleFn.allocI32();
            handleFn.call(FN.list_new);
            handleFn.localSet(argsLocal);
            for (const a of h.target.args) {
              handleFn.localGet(argsLocal);
              handleFn.emitExpr(a, false);
              handleFn.call(FN.list_push);
              handleFn.emit(OP_DROP);
            }
            handleFn.i32Const(targetId);
            handleFn.localGet(argsLocal);
            handleFn.call(FN.transition);
          }
          handleFn.i32Const(1);
          handleFn.emit(OP_RETURN);
        };

        if (h.guard) {
          handleFn.emitBoolExpr(h.guard);
          handleFn.emit(OP_IF, BLOCK_VOID);
          emitMatchedBody();
          handleFn.emit(OP_END);
        } else {
          emitMatchedBody();
        }
        handleFn.clearFastLocals();

        if (!isWildcard) handleFn.emit(OP_END);
      }

      st.timers.forEach((tm, idx) => {
        const evId = checked.eventIds.get(`__timer_${st.name}_${idx}__`)!;
        handleFn.localGet(1);
        handleFn.i32Const(evId);
        handleFn.emit(OP_I32_EQ);
        handleFn.emit(OP_IF, BLOCK_VOID);
        handleFn.bindFastLocals([], tm.action);
        if (tm.action.length > 0) handleFn.emitStmts(tm.action);
        if (tm.target) {
          const targetId = checked.stateIds.get(tm.target.state)!;
          const argsLocal = handleFn.allocI32();
          handleFn.call(FN.list_new);
          handleFn.localSet(argsLocal);
          for (const a of tm.target.args) {
            handleFn.localGet(argsLocal);
            handleFn.emitExpr(a, false);
            handleFn.call(FN.list_push);
            handleFn.emit(OP_DROP);
          }
          handleFn.i32Const(targetId);
          handleFn.localGet(argsLocal);
          handleFn.call(FN.transition);
        }
        handleFn.clearFastLocals();
        handleFn.i32Const(1);
        handleFn.emit(OP_RETURN);
        handleFn.emit(OP_END);
      });
    }),
  );
  handleFn.i32Const(0);

  // 5. check_invariants() -> i32 (1=ok; returns -(idx+1) on invariant/ensure failure; elided in raw mode!)
  const invFn = new FnBuilder(0, pool, checked, true, userFns, false, fuelMetering, numericRootGlobals, varSpGlobalIdx, lm.fns, "val", durableTbufGlobals);
  if (!isRawMode) {
    const allSafety = [...checked.program.invariants, ...checked.program.ensures];
    allSafety.forEach((inv, idx) => {
      invFn.emitBoolExpr(inv);
      invFn.emit(OP_I32_EQZ);
      invFn.emit(OP_IF, BLOCK_VOID);
      invFn.i32Const(-(idx + 1));
      invFn.emit(OP_RETURN);
      invFn.emit(OP_END);
    });
  }
  invFn.i32Const(1);

  // 6. check_eventually() -> i32 (1=all `eventually` goals hold in current state, 0=not yet; elided in raw mode!)
  const evFn = new FnBuilder(0, pool, checked, true, userFns, false, fuelMetering, numericRootGlobals, varSpGlobalIdx, lm.fns, "val", durableTbufGlobals);
  if (!isRawMode) {
    for (const goal of checked.program.eventuallyProps) {
      evFn.emitBoolExpr(goal);
      evFn.emit(OP_I32_EQZ);
      evFn.emit(OP_IF, BLOCK_VOID);
      evFn.i32Const(0);
      evFn.emit(OP_RETURN);
      evFn.emit(OP_END);
    }
  }
  evFn.i32Const(1);

  // 7. migrate_state(from_idx: i32)
  const migFn = new FnBuilder(1, pool, checked, false, userFns, false, fuelMetering, numericRootGlobals, varSpGlobalIdx, lm.fns, "val", durableTbufGlobals);
  if (checked.program.migrations.length > 0) {
    migFn.emitBrTableSwitch(
      0,
      checked.program.migrations.map((m) => () => {
        migFn.emitStmts(m.body);
      }),
    );
  }

  // 8. eval_view(view_idx: i32, args_handle: i32) -> i32 (dispatches to compiled direct view functions!)
  const viewFn = new FnBuilder(2, pool, checked, true, userFns, true, fuelMetering, numericRootGlobals, varSpGlobalIdx, lm.fns, "val", durableTbufGlobals);
  if (directViewInfos.length > 0) {
    viewFn.emitBrTableSwitch(
      0,
      directViewInfos.map((dv) => () => {
        const vw = dv.vw;
        if (vw.params.length > 0) {
          const argsLenLocal = viewFn.allocI32();
          viewFn.i32Const(0);
          viewFn.localSet(argsLenLocal);
          viewFn.localGet(1);
          viewFn.emit(OP_IF, BLOCK_VOID);
          viewFn.localGet(1);
          viewFn.call(FN.iter_len);
          viewFn.localSet(argsLenLocal);
          viewFn.emit(OP_END);

          for (let pi = 0; pi < vw.params.length; pi++) {
            const p = vw.params[pi];
            const abi = dv.paramAbis[pi];
            viewFn.localGet(argsLenLocal);
            viewFn.i32Const(pi + 1);
            viewFn.emit(OP_I32_GE_U);
            viewFn.emit(OP_IF, abi === "num" ? VAL_F64 : VAL_I32);
            viewFn.localGet(1);
            viewFn.i32Const(pi);
            viewFn.call(FN.iter_get);
            if (abi === "num") viewFn.call(FN.unbox_f64);
            else if (abi === "bool") viewFn.call(FN.is_truthy);
            viewFn.emit(OP_ELSE);
            if (p.defaultExpr) {
              if (abi === "num") viewFn.emitNumExpr(p.defaultExpr);
              else if (abi === "bool") viewFn.emitBoolExpr(p.defaultExpr);
              else viewFn.emitExpr(p.defaultExpr, false);
            } else {
              if (abi === "num") viewFn.f64Const(0);
              else if (abi === "bool") viewFn.i32Const(0);
              else viewFn.i32Const(0);
            }
            viewFn.emit(OP_END);
          }
        }
        viewFn.call(dv.funcIdx);
        if (dv.retAbi === "num") viewFn.call(FN.box_f64);
        else if (dv.retAbi === "bool") viewFn.call(FN.bool_const);
        viewFn.emit(OP_RETURN);
      }),
    );
  }
  viewFn.i32Const(0);

  // 9+. User-defined `fn` declarations compiled as native typed WASM functions!
  const userFnBodies: Uint8Array[] = checked.program.fns.map((fn) => {
    const info = userFns.get(fn.name)!;
    let totalWasmParams = 0;
    const paramBindings = fn.params.map((p, idx) => {
      const abi = info.paramAbis[idx];
      const slot = totalWasmParams;
      totalWasmParams += abi.startsWith("simd:") ? getSimdTypeInfo(abi.slice(5))!.k128 : 1;
      return { name: p.name, slot, mutable: p.mutable, typeName: p.typeName, abi };
    });
    const rootUnitOwner = checked.program.unitOwner ?? (checked.program.unitName ? `unit:${checked.program.unitName}` : "__root__");
    const isStdFn = fn.name.startsWith("__std_") || (Boolean(fn.unitOwner) && fn.unitOwner !== rootUnitOwner);
    const b = new FnBuilder(
      totalWasmParams,
      pool,
      checked,
      true,
      userFns,
      true,
      fuelMetering,
      isStdFn ? new Map() : numericRootGlobals,
      varSpGlobalIdx,
      lm.fns,
      info.retAbi,
      isStdFn ? new Map() : durableTbufGlobals,
      isStdFn,
    );
    b.setPushedHostFrame(false);
    b.bindFastLocals(paramBindings, fn.body);
    if (info.retAbi.startsWith("simd:")) {
      const rs = info.retAbi.slice(5);
      const rinfo = getSimdTypeInfo(rs)!;
      const retSlots: number[] = [];
      for (let k = 0; k < rinfo.k128; k++) { const s = b.allocV128(); b.v128Zero(); b.localSet(s); retSlots.push(s); }
      for (let i = 0; i < fn.body.length; i++) {
        const st = fn.body[i];
        if (i === fn.body.length - 1 && st.kind === "expr") {
          const cs = b.emitSimdTopLocals(st.expr, rs);
          for (let k = 0; k < rinfo.k128; k++) { b.localGet(cs[k]!); b.localSet(retSlots[k]!); }
        } else {
          b.emitStmt(st);
        }
      }
      for (const s of retSlots) b.localGet(s);
      return b.finish();
    }
    const retLocal = info.retAbi === "num" ? b.allocF64() : b.allocI32();
    if (info.retAbi === "num") b.f64Const(0);
    else if (info.retAbi === "bool") b.i32Const(0);
    else b.i32Const(0);
    b.localSet(retLocal);
    for (let i = 0; i < fn.body.length; i++) {
      const st = fn.body[i];
      if (i === fn.body.length - 1 && st.kind === "expr") {
        if (info.retAbi === "num") b.emitNumExpr(st.expr);
        else if (info.retAbi === "bool") b.emitBoolExpr(st.expr);
        else b.emitExpr(st.expr, false);
        b.localSet(retLocal);
      } else {
        b.emitStmt(st);
      }
    }
    b.localGet(retLocal);
    return b.finish();
  });

  // Direct typed view bodies (`__v_<pSig>_<rSig>__<name>`)
  const directViewBodies: Uint8Array[] = directViewInfos.map((dv) => {
    const vw = dv.vw;
    const b = new FnBuilder(vw.params.length, pool, checked, true, userFns, true, fuelMetering, numericRootGlobals, varSpGlobalIdx, lm.fns, dv.retAbi, durableTbufGlobals);
    b.setPushedHostFrame(false);
    b.bindFastLocals(
      vw.params.map((p, idx) => ({ name: p.name, slot: idx, typeName: p.typeName, abi: dv.paramAbis[idx] })),
      vw.body,
    );
    const retLocal = dv.retAbi === "num" ? b.allocF64() : b.allocI32();
    if (dv.retAbi === "num") b.f64Const(0);
    else if (dv.retAbi === "bool") b.i32Const(0);
    else b.i32Const(0);
    b.localSet(retLocal);
    for (let i = 0; i < vw.body.length; i++) {
      const st = vw.body[i];
      if (i === vw.body.length - 1 && st.kind === "expr") {
        if (dv.retAbi === "num") b.emitNumExpr(st.expr);
        else if (dv.retAbi === "bool") b.emitBoolExpr(st.expr);
        else b.emitExpr(st.expr, false);
        b.localSet(retLocal);
      } else {
        b.emitStmt(st);
      }
    }
    b.localGet(retLocal);
    return b.finish();
  });

  if (usesLm && lm.bodies.length > 0) {
    const lmStartIdx = baseIdx + 8 + checked.program.fns.length + directViewInfos.length;
    const unreachStub = new Uint8Array([0x03, 0x00, 0x00, 0x0b]);
    for (const fnIdx of [
      lm.fns.bytes_write_endian,
      lm.fns.bytes_align,
      lm.fns.bytes_utf8_at,
      lm.fns.bytes_utf8_len,
      lm.fns.tbuf_resize,
    ]) {
      if (!pool.calledFns.has(fnIdx)) {
        const bi = fnIdx - lmStartIdx;
        if (bi >= 0 && bi < lm.bodies.length) lm.bodies[bi] = unreachStub;
      }
    }
  }

  const parThunkTypeId = pool.parThunks.length > 0 ? getType([VAL_I32, VAL_I32], [VAL_I32]) : -1;
  const parThunkBaseIdx = baseIdx + 8 + userFnBodies.length + directViewBodies.length + lm.bodies.length + cryptoHelperBodies.length;

  const sections = new ByteWriter(16384);
  sections.bytes([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);

  const typePayload = new ByteWriter(512);
  typePayload.uleb(types.length);
  for (const t of types) {
    typePayload.u8(0x60);
    typePayload.uleb(t.params.length);
    typePayload.bytes(t.params);
    typePayload.uleb(t.results.length);
    typePayload.bytes(t.results);
  }
  sections.writeSection(1, typePayload.view());

  const importPayload = new ByteWriter(1024);
  importPayload.uleb(IMPORTS.length);
  IMPORTS.forEach((imp, idx) => {
    importPayload.bytes(encodeName("env"));
    importPayload.bytes(encodeName(imp.name));
    importPayload.u8(0x00);
    importPayload.uleb(importTypeIds[idx]!);
  });
  sections.writeSection(2, importPayload.view());

  const defTypes = [
    tInit,
    tEnter,
    tExit,
    tHandle,
    tInvariants,
    tEventually,
    tMigrate,
    tEvalView,
    ...userFnTypeIds,
    ...directViewTypeIds,
    ...lm.typeIds,
    ...cryptoHelperTypeIds,
    ...pool.parThunks.map(() => parThunkTypeId),
  ];
  const funcPayload = new ByteWriter(256);
  funcPayload.uleb(defTypes.length);
  for (let i = 0; i < defTypes.length; i++) funcPayload.uleb(defTypes[i]!);
  sections.writeSection(3, funcPayload.view());

  const dataBytes = pool.bytes();
  const varStackBase = (dataBytes.length + 15) & ~15;
  const heapBase = (varStackBase + 16384 + 15) & ~15;
  const minPages = Math.max(4, Math.ceil((heapBase + 131072) / 65536));
  sections.writeSection(5, [...uleb(1), 0x00, ...uleb(minPages)]);

  // Section 6: Global 0 = fuel_remaining; Globals 1..K = numeric root vars; K+1 = $var_sp; K+2 = $heap_ptr; K+3.. = durable typed arrays
  const globPayload = new ByteWriter(256);
  globPayload.uleb(3 + numericRootNames.length + durableTbufInfos.length);
  globPayload.u8(VAL_I32); globPayload.u8(0x01); globPayload.u8(OP_I32_CONST); globPayload.sleb32(1_000_000); globPayload.u8(OP_END);
  for (let i = 0; i < numericRootNames.length; i++) {
    globPayload.u8(VAL_F64); globPayload.u8(0x01); globPayload.u8(OP_F64_CONST); globPayload.f64(0); globPayload.u8(OP_END);
  }
  globPayload.u8(VAL_I32); globPayload.u8(0x01); globPayload.u8(OP_I32_CONST); globPayload.sleb32(varStackBase); globPayload.u8(OP_END);
  globPayload.u8(VAL_I32); globPayload.u8(0x01); globPayload.u8(OP_I32_CONST); globPayload.sleb32(heapBase); globPayload.u8(OP_END);
  for (let i = 0; i < durableTbufInfos.length; i++) {
    globPayload.u8(VAL_I32); globPayload.u8(0x01); globPayload.u8(OP_I32_CONST); globPayload.sleb32(0); globPayload.u8(OP_END);
  }
  sections.writeSection(6, globPayload.view());

  const exports: Array<{ name: string; kind: number; idx: number }> = [
    { name: "memory", kind: 0x02, idx: 0 },
    { name: "fuel_remaining", kind: 0x03, idx: 0 },
    { name: "heap_ptr", kind: 0x03, idx: heapPtrGlobalIdx },
    ...numericRootNames.map((name, i) => ({ name: `__rv_${name}`, kind: 0x03, idx: 1 + i })),
    ...durableTbufInfos.map((dt) => ({ name: `__dt_${dt.name}`, kind: 0x03, idx: dt.globalIdx })),
    { name: "init_machine", kind: 0x00, idx: baseIdx + 0 },
    { name: "enter_state", kind: 0x00, idx: baseIdx + 1 },
    { name: "exit_state", kind: 0x00, idx: baseIdx + 2 },
    { name: "handle_event", kind: 0x00, idx: baseIdx + 3 },
    { name: "check_invariants", kind: 0x00, idx: baseIdx + 4 },
    { name: "check_eventually", kind: 0x00, idx: baseIdx + 5 },
    { name: "migrate_state", kind: 0x00, idx: baseIdx + 6 },
    { name: "eval_view", kind: 0x00, idx: baseIdx + 7 },
    ...(lm.fns ? [{ name: "__lm_alloc", kind: 0x00, idx: lm.fns.alloc }] : []),
    ...directViewInfos.map((dv) => ({ name: dv.exportName, kind: 0x00, idx: dv.funcIdx })),
    ...pool.parThunks.map((pt, i) => ({ name: pt.name, kind: 0x00, idx: parThunkBaseIdx + i })),
    ...(isRawMode
      ? checked.program.fns
          .filter((fn) => fn.params.every((p) => !p.mutable))
          .map((fn) => {
            const info = userFns.get(fn.name)!;
            const pSig = info.paramAbis.map((a) => (a === "num" ? "f" : a === "bool" ? "b" : "h")).join("");
            const rSig = info.retAbi === "num" ? "f" : info.retAbi === "bool" ? "b" : "h";
            return { name: `__fn_${pSig}_${rSig}__${fn.name}`, kind: 0x00, idx: info.funcIdx };
          })
      : []),
  ];
  const exportPayload = new ByteWriter(512);
  exportPayload.uleb(exports.length);
  for (const exp of exports) {
    exportPayload.bytes(encodeName(exp.name));
    exportPayload.u8(exp.kind);
    exportPayload.uleb(exp.idx);
  }
  sections.writeSection(7, exportPayload.view());

  const totalFnCount = 8 + userFnBodies.length + directViewBodies.length + lm.bodies.length + cryptoHelperBodies.length + pool.parThunks.length;
  const codePayload = new ByteWriter(16384);
  codePayload.uleb(totalFnCount);
  initFn.finishInto(codePayload);
  enterFn.finishInto(codePayload);
  exitFn.finishInto(codePayload);
  handleFn.finishInto(codePayload);
  invFn.finishInto(codePayload);
  evFn.finishInto(codePayload);
  migFn.finishInto(codePayload);
  viewFn.finishInto(codePayload);
  for (let i = 0; i < userFnBodies.length; i++) codePayload.bytes(userFnBodies[i]!);
  for (let i = 0; i < directViewBodies.length; i++) codePayload.bytes(directViewBodies[i]!);
  for (let i = 0; i < lm.bodies.length; i++) codePayload.bytes(lm.bodies[i]!);
  for (let i = 0; i < cryptoHelperBodies.length; i++) codePayload.bytes(cryptoHelperBodies[i]!);
  for (let i = 0; i < pool.parThunks.length; i++) codePayload.bytes(pool.parThunks[i]!.body);
  sections.writeSection(10, codePayload.view());

  if (dataBytes.length > 0) {
    const dataPayload = new ByteWriter(16 + dataBytes.length);
    dataPayload.uleb(1);
    dataPayload.u8(0x00);
    dataPayload.u8(OP_I32_CONST);
    dataPayload.sleb32(0);
    dataPayload.u8(OP_END);
    dataPayload.uleb(dataBytes.length);
    dataPayload.bytes(dataBytes);
    sections.writeSection(11, dataPayload.view());
  }

  // Compile any declared sub-machines (: Source, : Transform, : Sink, : Codec) into embedded .wasm modules
  const machineWasms: Record<string, string> = {};
  for (const m of checked.program.machines) {
    const subProg: Program = {
      ...m.program,
      uses: Array.from(new Set([...checked.program.uses, ...m.program.uses])),
      fns: [...checked.program.fns, ...m.program.fns],
      frames: [...checked.program.frames, ...m.program.frames],
      grammars: [...checked.program.grammars, ...m.program.grammars],
      machines: [],
      flows: [],
    };
    const subChecked = check(subProg);
    const subErrs = subChecked.diagnostics.filter((d) => d.severity === "error");
    if (subErrs.length === 0) {
      const subBytes = emitWasm(subChecked, options);
      machineWasms[m.name] = Buffer.from(subBytes).toString("base64");
    }
  }

  const usesUnsafeInTarget =
    stmtsUseUnsafeWasm(checked.program.topStmts) ||
    checked.program.fns.some((f) => stmtsUseUnsafeWasm(f.body)) ||
    (checked.program.views ?? []).some((v) => stmtsUseUnsafeWasm(v.body)) ||
    checked.states.some(
      (s) =>
        stmtsUseUnsafeWasm(s.entry) ||
        stmtsUseUnsafeWasm(s.body) ||
        stmtsUseUnsafeWasm(s.exit) ||
        s.onHandlers.some((h) => stmtsUseUnsafeWasm(h.action)) ||
        s.timers.some((t) => stmtsUseUnsafeWasm(t.action)),
    );
  const effectiveCaps = usesUnsafeInTarget
    ? checked.manifest.capabilities
    : checked.manifest.capabilities.filter((c) => c !== "unsafe.wasm");

  const embeddedManifest = {
    ...checked.manifest,
    capabilities: effectiveCaps,
    eventIds: Object.fromEntries(checked.eventIds.entries()),
    machineWasms,
    numericRootGlobals: numericRootNames,
    durableTbufGlobals: durableTbufInfos.map((d) => ({ name: d.name, elemKind: d.elemKind, elemSize: d.elemSize })),
    mode,
    fuelMetering,
    heapBase,
    structs: (checked.program.structs ?? []).map((s) => {
      let off = 16;
      const fieldKinds: Array<"f" | "b" | "h"> = [];
      const fieldOffsets: number[] = [];
      for (const f of s.fields) {
        const tn = (f.typeName ?? "").trim();
        const opt = tn.endsWith("?");
        if (!opt && (WASM_SCALAR_NUM_TYPES.has(tn) || enumNameSet.has(tn))) {
          off = (off + 7) & ~7;
          fieldKinds.push("f");
          fieldOffsets.push(off);
          off += 8;
        } else if (!opt && tn === "bool") {
          fieldKinds.push("b");
          fieldOffsets.push(off);
          off += 4;
        } else {
          fieldKinds.push("h");
          fieldOffsets.push(off);
          off += 4;
        }
      }
      return { name: s.name, fields: s.fields.map((f) => f.name), fieldKinds, fieldOffsets };
    }),
  };
  const manifestBytes = encodeUtf8U8(JSON.stringify(embeddedManifest));
  const manifestPayload = new ByteWriter(32 + manifestBytes.length);
  manifestPayload.bytes(encodeName("verin.manifest"));
  manifestPayload.bytes(manifestBytes);
  sections.writeSection(0, manifestPayload.view());

  return sections.slice();
}
