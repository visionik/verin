/**
 * #20 Phases 2 & 3: Shared WASM SIMD128 (`0xfd`) Binary Emitter for BOTH
 * Safe WASM (`src/wasm-emit.ts` + Browser Playground) and Fast i64 WASM (`src/wasm-rt-emit.ts`).
 *
 * Represents every vector as `K = totalBits / 128` adjacent unboxed `v128` (`0x7b`) locals,
 * and every `boolxN` mask in a single canonical `v128` lane layout:
 *   boolx2 -> 1x i64x2, boolx4 -> 1x i32x4, boolx8 -> 1x i16x8,
 *   boolx16 -> 1x i8x16, boolx32 -> 2x i8x16, boolx64 -> 4x i8x16.
 */
import type { Expr, Program, Stmt } from "./ast.ts";
import {
  AES_SBOX,
  ALL_SIMD_TYPES,
  getSimdMaskInfo,
  getSimdVectorInfo,
  inferSimdExprType,
  type SimdMaskInfo,
  type SimdVectorInfo,
} from "./simd.ts";

// Core WASM opcodes used inside SIMD sequences
const OP_UNREACHABLE = 0x00;
const OP_IF = 0x04;
const OP_ELSE = 0x05;
const OP_END = 0x0b;
const OP_DROP = 0x1a;
const OP_SELECT = 0x1b;
const OP_I32_LOAD = 0x28;
const OP_I64_LOAD = 0x29;
const OP_F32_LOAD = 0x2a;
const OP_F64_LOAD = 0x2b;
const OP_I32_LOAD8_S = 0x2c;
const OP_I32_LOAD8_U = 0x2d;
const OP_I32_LOAD16_S = 0x2e;
const OP_I32_LOAD16_U = 0x2f;
const OP_I32_STORE = 0x36;
const OP_I64_STORE = 0x37;
const OP_F32_STORE = 0x38;
const OP_F64_STORE = 0x39;
const OP_I32_STORE8 = 0x3a;
const OP_I32_STORE16 = 0x3b;
const OP_I32_EQZ = 0x45;
const OP_I32_EQ = 0x46;
const OP_I32_NE = 0x47;
const OP_I32_LT_S = 0x48;
const OP_I32_GT_S = 0x4a;
const OP_I32_LE_S = 0x4c;
const OP_I32_GE_S = 0x4e;
const OP_I64_EQZ = 0x50;
const OP_I64_EQ = 0x51;
const OP_I64_NE = 0x52;
const OP_I64_LT_S = 0x53;
const OP_I64_LT_U = 0x54;
const OP_I64_GT_S = 0x55;
const OP_I64_GT_U = 0x56;
const OP_F64_LT = 0x63;
const OP_I32_CTZ = 0x68;
const OP_I32_POPCNT = 0x69;
const OP_I32_ADD = 0x6a;
const OP_I32_SUB = 0x6b;
const OP_I32_MUL = 0x6c;
const OP_I32_DIV_S = 0x6d;
const OP_I32_DIV_U = 0x6e;
const OP_I32_AND = 0x71;
const OP_I32_OR = 0x72;
const OP_I32_XOR = 0x73;
const OP_I32_SHL = 0x74;
const OP_I32_SHR_S = 0x75;
const OP_I32_SHR_U = 0x76;
const OP_I64_CTZ = 0x7a;
const OP_I64_POPCNT = 0x7b;
const OP_I64_ADD = 0x7c;
const OP_I64_SUB = 0x7d;
const OP_I64_MUL = 0x7e;
const OP_I64_DIV_S = 0x7f;
const OP_I64_DIV_U = 0x80;
const OP_I64_AND = 0x83;
const OP_I64_OR = 0x84;
const OP_I64_XOR = 0x85;
const OP_I64_SHL = 0x86;
const OP_I64_SHR_S = 0x87;
const OP_I64_SHR_U = 0x88;
const OP_I64_ROTL = 0x89;
const OP_F32_ADD = 0x92;
const OP_F32_MUL = 0x94;
const OP_F64_ADD = 0xa0;
const OP_F64_MUL = 0xa2;
const OP_I32_WRAP_I64 = 0xa7;
const OP_I64_EXTEND_I32_S = 0xac;
const OP_I64_EXTEND_I32_U = 0xad;
const OP_F32_DEMOTE_F64 = 0xb6;
const OP_F64_CONVERT_I32_S = 0xb7;
const OP_F64_CONVERT_I32_U = 0xb8;
const OP_F64_CONVERT_I64_S = 0xb9;
const OP_F64_CONVERT_I64_U = 0xba;
const OP_F64_PROMOTE_F32 = 0xbb;
const OP_PREFIX_MISC = 0xfc;
const OP_MEM_COPY_SUB = 0x0a;

const VAL_I32 = 0x7f;
const VAL_I64 = 0x7e;
const VAL_F32 = 0x7d;
const VAL_F64 = 0x7c;
const BLOCK_VOID = 0x40;

// WASM SIMD128 (`0xfd`) opcodes
const S_SWIZZLE = 0x0e;
const S_SPLAT_I8 = 0x0f;
const S_SPLAT_I16 = 0x10;
const S_SPLAT_I32 = 0x11;
const S_SPLAT_I64 = 0x12;
const S_SPLAT_F32 = 0x13;
const S_SPLAT_F64 = 0x14;
const S_VNOT = 0x4d;
const S_VAND = 0x4e;
const S_VANDNOT = 0x4f;
const S_VOR = 0x50;
const S_VXOR = 0x51;
const S_VBITSELECT = 0x52;

export interface WasmSimdHost {
  emit(...bytes: number[]): void;
  allocI32(): number;
  allocI64(): number;
  allocF32(): number;
  allocF64(): number;
  allocV128(): number;
  localGet(idx: number): void;
  localSet(idx: number): void;
  localTee(idx: number): void;
  i32Const(v: number): void;
  i64Const(v: bigint): void;
  f64Const(v: number): void;
  v128Load(off?: number): void;
  v128Store(off?: number): void;
  v128Zero(): void;
  simd(op: number): void;
  simdLane(op: number, lane: number): void;
  simdShuffle(lanes: number[]): void;
  emitExprAsI32(e: Expr): void;
  emitExprAsI64?(e: Expr): void;
  emitExprAsF64(e: Expr): void;
  emitBoolExpr(e: Expr): void;
  /** Emits buffer `{ dpLocal, lenLocal }` (i32 byte ptr, i32 elem length) for `str` or `TypedBuf` / SoA col. */
  emitBufPtrLen(e: Expr): { dpLocal: number; lenLocal: number };
  /** Optional compile-time `.rodata` constant buffer info (`bytes_lit` / `localBytesLits`) for zero-check loads. */
  getConstBuf?(e: Expr): { dataPtr: number; byteLen: number } | null;
  /** Allocates a temporary `bytes`-byte linear-memory scratch buffer (returns i32 local holding ptr). */
  emitAllocScratch(bytes: number): number;
  /** Optional fuel charge (Safe WASM). */
  emitFuel?(cost: number): void;
  getSimdLocalSlots(name: string): { slots: number[]; simdType: string } | undefined;
  getSimdScalarSlot?(name: string): { slot: number; simdType: string } | undefined;
  emitUserFnCallSimd(fnName: string, args: Expr[]): number[] | null;
  /** Calls module-private `(v128, v128, i32) -> v128` constant-time WASM SIMD128 AES round helper. */
  callAesRoundHelper?(): void;
  /** Calls module-private `(i64, i64) -> v128` constant-time WASM 64x64->128b GF(2) clmul helper. */
  callClmul64Helper?(): void;
  simdEnv: ReadonlyMap<string, string>;
  fnRetSimd: ReadonlyMap<string, string>;
}

/** Scans an AST program to see whether module-private WASM AES / CLMUL SIMD helpers are needed. */
export function scanCryptoSimdUsage(prog: Program): { usesAes: boolean; usesClmul: boolean } {
  let usesAes = false;
  let usesClmul = false;
  const scanE = (e: Expr | undefined): void => {
    if (!e || (usesAes && usesClmul)) return;
    switch (e.kind) {
      case "call":
        if (e.callee.kind === "prop") {
          const p = e.callee.prop;
          if (p === "clmul" && e.args.length === 2) usesClmul = true;
          else if ((p === "enc" || p === "enclast") && e.callee.object.kind === "prop" && e.callee.object.prop === "aes" && e.args.length === 1) {
            usesAes = true;
          }
        }
        scanE(e.callee);
        for (const a of e.args) scanE(a);
        for (const na of e.namedArgs) scanE(na.value);
        break;
      case "binary": scanE(e.left); scanE(e.right); break;
      case "unary": case "spread": case "try": case "try_propagate": scanE(e.expr); break;
      case "ternary": case "if_expr": scanE(e.cond); scanE(e.thenExpr); scanE(e.elseExpr); break;
      case "prop": scanE(e.object); break;
      case "index": scanE(e.object); scanE(e.index); break;
      case "range": scanE(e.start); scanE(e.end); break;
      case "list": for (const it of e.items) scanE(it); break;
      case "record": case "struct_lit": for (const en of e.entries) scanE(en.value); break;
      case "struct_with": scanE(e.base); for (const en of e.entries) scanE(en.value); break;
      case "typed_array": scanE(e.sizeExpr); scanE(e.capExpr); scanE(e.fillExpr); break;
      case "string": case "shell": for (const pt of e.parts) if (pt.kind === "expr") scanE(pt.expr); break;
      case "pipe":
        scanE(e.left);
        if (e.stage.kind === "verb") { for (const a of e.stage.args) scanE(a); for (const na of e.stage.namedArgs) scanE(na.value); }
        else if (e.stage.kind === "lambda") scanE(e.stage.body);
        break;
      case "lambda": scanE(e.body); break;
      case "quantifier": scanE(e.domain); scanE(e.body); break;
      case "match":
        scanE(e.subject);
        for (const a of e.arms) { scanE(a.guard); scanS(a.body); }
        break;
      case "transact": case "try_block": case "within": case "with_ctx": case "cd": scanS(e.body); break;
      case "concurrent_expr": for (const b of e.branches) scanE(b.expr); break;
    }
  };
  const scanS = (ss: ReadonlyArray<Stmt> | undefined): void => {
    if (!ss || (usesAes && usesClmul)) return;
    for (const s of ss) {
      if (usesAes && usesClmul) return;
      switch (s.kind) {
        case "assign": scanE(s.value); break;
        case "multi_assign": scanE(s.value); break;
        case "var": scanE(s.decl.init); break;
        case "index_assign": scanE(s.target); scanE(s.index); scanE(s.value); break;
        case "expr": scanE(s.expr); break;
        case "return": scanE(s.value); break;
        case "if": scanE(s.cond); scanS(s.thenBranch); scanS(s.elseBranch); break;
        case "for": scanE(s.iterable); scanS(s.body); break;
        case "while": scanE(s.cond); scanS(s.body); break;
        case "repeat": scanE(s.until); scanS(s.body); scanS(s.fallbackBlock); break;
        case "until": case "assert": scanE(s.cond); break;
        case "defer": scanS(s.body); break;
        case "emit": for (const a of s.args) scanE(a); break;
        case "transition": for (const a of s.target.args) scanE(a); break;
        case "match_stmt": scanE(s.subject); for (const a of s.arms) { scanE(a.guard); scanS(a.body); } break;
      }
    }
  };
  for (const fn of prog.fns) scanS(fn.body);
  for (const vw of prog.views) scanS(vw.body);
  scanS(prog.topStmts);
  const scanState = (st: Program["states"][number]): void => {
    scanS(st.entry); scanS(st.body); scanS(st.exit);
    for (const h of st.onHandlers) { scanE(h.guard); scanS(h.action); }
    for (const t of st.timers) scanS(t.action);
    if (st.childStates) for (const cs of st.childStates) scanState(cs);
  };
  for (const st of prog.states) scanState(st);
  for (const h of prog.globalOnHandlers) { scanE(h.guard); scanS(h.action); }
  return { usesAes, usesClmul };
}

function encodeUlebLocal(v: number): number[] {
  const out: number[] = [];
  let x = v >>> 0;
  do {
    let b = x & 0x7f;
    x >>>= 7;
    if (x !== 0) b |= 0x80;
    out.push(b);
  } while (x !== 0);
  return out;
}

function encodeSlebI64(v: number | bigint): number[] {
  const out: number[] = [];
  let x = BigInt.asIntN(64, BigInt(v));
  while (true) {
    const b = Number(x & 0x7fn);
    x >>= 7n;
    const done = (x === 0n && (b & 0x40) === 0) || (x === -1n && (b & 0x40) !== 0);
    out.push(done ? b : b | 0x80);
    if (done) break;
  }
  return out;
}

function wrapWasmFuncBody(localDecls: number[], instrs: number[]): Uint8Array {
  const payload = [...localDecls, ...instrs, 0x0b];
  const len = encodeUlebLocal(payload.length);
  const out = new Uint8Array(len.length + payload.length);
  out.set(len, 0);
  out.set(payload, len.length);
  return out;
}

/**
 * Pure register-only, constant-time WASM SIMD128 AES round helper:
 *   `(st: v128, rk: v128, do_mc: i32) -> v128`
 * Uses 16x `i8x16.swizzle` over the 256-byte FIPS-197 S-box reduced via a
 * 4-level balanced binary `v128.or` tree (zero memory loads, zero cache-timing
 * side channels, max ILP), 1x `i8x16.shuffle` ShiftRows, and 9-op parallel
 * SIMD128 MixColumns (`xt ^ x1 ^ r1 ^ r2 ^ r3`) + `v128.xor` AddRoundKey.
 */
export function buildWasmAesRoundHelperBody(): Uint8Array {
  const b: number[] = [];
  const simdOp = (op: number) => b.push(0xfd, ...encodeUlebLocal(op));
  const v128Const = (bytes16: readonly number[]) => {
    b.push(0xfd, 0x0c);
    for (let i = 0; i < 16; i++) b.push(bytes16[i]! & 0xff);
  };
  const v128SplatByte = (val: number) => {
    b.push(0xfd, 0x0c);
    for (let i = 0; i < 16; i++) b.push(val & 0xff);
  };
  const shuffle = (lanes: readonly number[]) => {
    b.push(0xfd, 0x0d);
    for (let i = 0; i < 16; i++) b.push(lanes[i]! & 0xff);
  };
  // Params: 0=st (v128), 1=rk (v128), 2=do_mc (i32). Locals: 3=acc, 4=sr, 5=xt (3x v128).
  // SubBytes via 16x i8x16.swizzle with 4-level balanced binary reduction tree
  const emitSubTree = (lo: number, hi: number): void => {
    if (lo === hi) {
      v128Const(AES_SBOX.slice(lo * 16, lo * 16 + 16));
      b.push(0x20, 0x00); // local.get 0 (st)
      if (lo > 0) {
        v128SplatByte(lo * 16);
        simdOp(0x71); // i8x16.sub
      }
      simdOp(0x0e); // i8x16.swizzle
      return;
    }
    const mid = (lo + hi) >> 1;
    emitSubTree(lo, mid);
    emitSubTree(mid + 1, hi);
    simdOp(0x50); // v128.or
  };
  emitSubTree(0, 15);
  b.push(0x21, 0x03); // local.set 3 (acc)
  // ShiftRows
  b.push(0x20, 0x03, 0x20, 0x03);
  shuffle([0, 5, 10, 15, 4, 9, 14, 3, 8, 13, 2, 7, 12, 1, 6, 11]);
  b.push(0x21, 0x04); // local.set 4 (sr)
  // Conditional MixColumns
  b.push(0x20, 0x02); // local.get 2 (do_mc)
  b.push(0x04, 0x7b); // if (result v128)
  // xt = i8x16.shl(sr, 1) ^ (i8x16.shr_s(sr, 7) & splat(0x1b))
  b.push(0x20, 0x04, 0x41, 0x01); simdOp(0x6b); // i8x16.shl(sr, 1)
  b.push(0x20, 0x04, 0x41, 0x07); simdOp(0x6c); // i8x16.shr_s(sr, 7)
  v128SplatByte(0x1b); simdOp(0x4e); // v128.and
  simdOp(0x51); // v128.xor -> xt
  b.push(0x22, 0x05); // local.tee 5 (xt)
  // ^ x1
  b.push(0x20, 0x05, 0x20, 0x05);
  shuffle([1, 2, 3, 0, 5, 6, 7, 4, 9, 10, 11, 8, 13, 14, 15, 12]);
  simdOp(0x51);
  // ^ r1
  b.push(0x20, 0x04, 0x20, 0x04);
  shuffle([1, 2, 3, 0, 5, 6, 7, 4, 9, 10, 11, 8, 13, 14, 15, 12]);
  simdOp(0x51);
  // ^ r2
  b.push(0x20, 0x04, 0x20, 0x04);
  shuffle([2, 3, 0, 1, 6, 7, 4, 5, 10, 11, 8, 9, 14, 15, 12, 13]);
  simdOp(0x51);
  // ^ r3
  b.push(0x20, 0x04, 0x20, 0x04);
  shuffle([3, 0, 1, 2, 7, 4, 5, 6, 11, 8, 9, 10, 15, 12, 13, 14]);
  simdOp(0x51);
  b.push(0x05); // else
  b.push(0x20, 0x04); // local.get 4 (sr)
  b.push(0x0b); // end if
  // AddRoundKey
  b.push(0x20, 0x01); // local.get 1 (rk)
  simdOp(0x51); // v128.xor
  return wrapWasmFuncBody([0x01, 0x03, 0x7b], b);
}

/**
 * Pure register-only, branchless, constant-time WASM 64x64->128-bit GF(2)
 * carry-less multiply helper: `(a: i64, b: i64) -> v128` (`[lo64, hi64]`).
 * Uses Karatsuba decomposition into three 32x32->64-bit Pornin/BearSSL
 * 4-bit-spaced `i64.mul` carry-less products (zero loops, zero branches, zero memory).
 */
export function buildWasmClmul64HelperBody(): Uint8Array {
  const b: number[] = [];
  const i64Const = (v: number | bigint) => b.push(0x42, ...encodeSlebI64(v));
  const get = (idx: number) => b.push(0x20, idx);
  const set = (idx: number) => b.push(0x21, idx);
  const mul = () => b.push(0x7e);
  const and = () => b.push(0x83);
  const or = () => b.push(0x84);
  const xor = () => b.push(0x85);
  const shl = () => b.push(0x86);
  const shru = () => b.push(0x88);

  // Params: 0=a, 1=b (i64)
  // Locals (15x i64): 2=al, 3=ah, 4=bl, 5=bh, 6=lo, 7=hi, 8=mid,
  //                   9=x0, 10=x1, 11=x2, 12=x3, 13=y0, 14=y1, 15=y2, 16=y3
  const emitClmul32 = (xLoc: number, yLoc: number, dstLoc: number) => {
    const masks32 = [0x11111111n, 0x22222222n, 0x44444444n, 0x88888888n];
    const masks64 = [0x1111111111111111n, 0x2222222222222222n, 0x4444444444444444n, 0x8888888888888888n];
    for (let k = 0; k < 4; k++) {
      get(xLoc); i64Const(masks32[k]!); and(); set(9 + k);
      get(yLoc); i64Const(masks32[k]!); and(); set(13 + k);
    }
    const pairs: Array<Array<[number, number]>> = [
      [[0, 0], [1, 3], [2, 2], [3, 1]],
      [[0, 1], [1, 0], [2, 3], [3, 2]],
      [[0, 2], [1, 1], [2, 0], [3, 3]],
      [[0, 3], [1, 2], [2, 1], [3, 0]],
    ];
    for (let z = 0; z < 4; z++) {
      const ps = pairs[z]!;
      for (let p = 0; p < 4; p++) {
        get(9 + ps[p]![0]); get(13 + ps[p]![1]); mul();
        if (p > 0) xor();
      }
      i64Const(masks64[z]!); and();
      if (z > 0) or();
    }
    set(dstLoc);
  };

  // al = a & 0xffffffff; ah = a >>> 32; bl = b & 0xffffffff; bh = b >>> 32
  get(0); i64Const(0xffffffffn); and(); set(2);
  get(0); i64Const(32); shru(); set(3);
  get(1); i64Const(0xffffffffn); and(); set(4);
  get(1); i64Const(32); shru(); set(5);

  emitClmul32(2, 4, 6); // lo = clmul32(al, bl)
  emitClmul32(3, 5, 7); // hi = clmul32(ah, bh)
  get(2); get(3); xor(); set(2); // al ^= ah
  get(4); get(5); xor(); set(4); // bl ^= bh
  emitClmul32(2, 4, 8); // mid = clmul32(al ^ ah, bl ^ bh)
  // mid = mid ^ lo ^ hi
  get(8); get(6); xor(); get(7); xor(); set(8);
  // res_lo = lo ^ (mid << 32); res_hi = hi ^ (mid >>> 32)
  get(6); get(8); i64Const(32); shl(); xor();
  b.push(0xfd, 0x12); // i64x2.splat(res_lo)
  get(7); get(8); i64Const(32); shru(); xor();
  b.push(0xfd, 0x1e, 0x01); // i64x2.replace_lane 1 (res_hi)
  return wrapWasmFuncBody([0x01, 0x0f, 0x7e], b);
}

function splatOp(vi: SimdVectorInfo): number {
  switch (vi.elem) {
    case "u8":
    case "i8":
      return S_SPLAT_I8;
    case "u16":
    case "i16":
      return S_SPLAT_I16;
    case "u32":
    case "i32":
      return S_SPLAT_I32;
    case "u64":
    case "i64":
      return S_SPLAT_I64;
    case "f32":
      return S_SPLAT_F32;
    case "f64":
      return S_SPLAT_F64;
  }
}

function extractOp(vi: SimdVectorInfo): number {
  switch (vi.elem) {
    case "i8": return 0x15;
    case "u8": return 0x16;
    case "i16": return 0x18;
    case "u16": return 0x19;
    case "i32":
    case "u32": return 0x1b;
    case "i64":
    case "u64": return 0x1d;
    case "f32": return 0x1f;
    case "f64": return 0x21;
  }
}

function replaceOp(vi: SimdVectorInfo): number {
  switch (vi.elem) {
    case "i8":
    case "u8": return 0x17;
    case "i16":
    case "u16": return 0x1a;
    case "i32":
    case "u32": return 0x1c;
    case "i64":
    case "u64": return 0x1e;
    case "f32": return 0x20;
    case "f64": return 0x22;
  }
}

function maskBitmaskOp(elemBits: 8 | 16 | 32 | 64): number {
  if (elemBits === 8) return 0x64;
  if (elemBits === 16) return 0x84;
  if (elemBits === 32) return 0xa4;
  return 0xc4;
}

export class WasmSimdEmitter {
  private readonly h: WasmSimdHost;
  private v128Pool: number[] = [];
  private v128Cursor = 0;
  private i32Pool: number[] = [];
  private i32Cursor = 0;
  private i64Pool: number[] = [];
  private i64Cursor = 0;
  private f32Pool: number[] = [];
  private f32Cursor = 0;
  private f64Pool: number[] = [];
  private f64Cursor = 0;

  constructor(host: WasmSimdHost) {
    this.h = host;
  }

  saveScratch(): [number, number, number, number, number] {
    return [this.v128Cursor, this.i32Cursor, this.i64Cursor, this.f32Cursor, this.f64Cursor];
  }

  restoreScratch(mark: [number, number, number, number, number]): void {
    this.v128Cursor = mark[0];
    this.i32Cursor = mark[1];
    this.i64Cursor = mark[2];
    this.f32Cursor = mark[3];
    this.f64Cursor = mark[4];
  }

  allocV128(): number {
    if (this.v128Cursor < this.v128Pool.length) return this.v128Pool[this.v128Cursor++]!;
    const s = this.h.allocV128();
    this.v128Pool.push(s);
    this.v128Cursor = this.v128Pool.length;
    return s;
  }

  allocI32(): number {
    if (this.i32Cursor < this.i32Pool.length) return this.i32Pool[this.i32Cursor++]!;
    const s = this.h.allocI32();
    this.i32Pool.push(s);
    this.i32Cursor = this.i32Pool.length;
    return s;
  }

  allocI64(): number {
    if (this.i64Cursor < this.i64Pool.length) return this.i64Pool[this.i64Cursor++]!;
    const s = this.h.allocI64();
    this.i64Pool.push(s);
    this.i64Cursor = this.i64Pool.length;
    return s;
  }

  allocF32(): number {
    if (this.f32Cursor < this.f32Pool.length) return this.f32Pool[this.f32Cursor++]!;
    const s = this.h.allocF32();
    this.f32Pool.push(s);
    this.f32Cursor = this.f32Pool.length;
    return s;
  }

  allocF64(): number {
    if (this.f64Cursor < this.f64Pool.length) return this.f64Pool[this.f64Cursor++]!;
    const s = this.h.allocF64();
    this.f64Pool.push(s);
    this.f64Cursor = this.f64Pool.length;
    return s;
  }

  inferType(e: Expr): string | null {
    return inferSimdExprType(e, this.h.simdEnv, this.h.fnRetSimd);
  }

  private allocChunks(k128: number): number[] {
    const out: number[] = [];
    for (let c = 0; c < k128; c++) out.push(this.allocV128());
    return out;
  }

  private emitScalarForLane(e: Expr, vi: SimdVectorInfo): void {
    if (vi.elem === "f64") {
      this.h.emitExprAsF64(e);
    } else if (vi.elem === "f32") {
      this.h.emitExprAsF64(e);
      this.h.emit(OP_F32_DEMOTE_F64);
    } else if (vi.elem === "i64" || vi.elem === "u64") {
      if (this.h.emitExprAsI64) {
        this.h.emitExprAsI64(e);
      } else if (e.kind === "int" && Number.isSafeInteger(e.value)) {
        this.h.i64Const(BigInt(e.value));
      } else if (vi.isSigned) {
        this.h.emitExprAsF64(e);
        this.h.emit(OP_PREFIX_MISC, 0x06); // i64.trunc_sat_f64_s
      } else {
        const tmp = this.allocF64();
        this.h.emitExprAsF64(e);
        this.h.localTee(tmp);
        this.h.f64Const(0);
        this.h.emit(OP_F64_LT, OP_IF, VAL_I64);
        this.h.localGet(tmp);
        this.h.emit(OP_PREFIX_MISC, 0x06); // i64.trunc_sat_f64_s
        this.h.emit(OP_ELSE);
        this.h.localGet(tmp);
        this.h.emit(OP_PREFIX_MISC, 0x07); // i64.trunc_sat_f64_u
        this.h.emit(OP_END);
      }
    } else {
      this.h.emitExprAsI32(e);
    }
  }

  private emitSplatExpr(e: Expr, vi: SimdVectorInfo): number[] {
    const s = this.allocV128();
    this.emitScalarForLane(e, vi);
    this.h.simd(splatOp(vi));
    this.h.localSet(s);
    const out = this.allocChunks(vi.k128);
    for (let c = 0; c < vi.k128; c++) {
      this.h.localGet(s);
      this.h.localSet(out[c]!);
    }
    return out;
  }

  private emitVecOrSplat(e: Expr, vi: SimdVectorInfo): number[] {
    const t = this.inferType(e);
    if (t === vi.name) return this.emitSimdToLocals(e, vi.name);
    return this.emitSplatExpr(e, vi);
  }

  /**
   * Normalizes a raw comparison result (with `srcVi.elemBits`-wide lanes in `srcVi.k128` chunks)
   * into the canonical `boolxN` mask layout (`mi.defaultElemBits`, `mi.k128` chunks).
   */
  private normalizeCmpToMask(rawChunks: number[], srcVi: SimdVectorInfo, mi: SimdMaskInfo): number[] {
    if (srcVi.elemBits === mi.defaultElemBits && rawChunks.length === mi.k128) {
      return rawChunks;
    }
    // Down-narrow wider comparison lanes to canonical mask width!
    // Cases:
    //   f64x4 (2x i64x2) -> boolx4 (1x i32x4)
    //   f64x8 (4x i64x2) -> boolx8 (1x i16x8)
    //   i32x8/u32x8/f32x8 (2x i32x4) -> boolx8 (1x i16x8)
    //   i32x16/u32x16/f32x16 (4x i32x4) -> boolx16 (1x i8x16)
    //   i16x16/u16x16 (2x i16x8) -> boolx16 (1x i8x16)
    //   i16x32/u16x32 (4x i16x8) -> boolx32 (2x i8x16)
    let cur = rawChunks;
    let bits = srcVi.elemBits;
    if (bits === 64 && mi.defaultElemBits < 64) {
      // Narrow each pair of i64x2 -> 1x i32x4 via i8x16.shuffle taking low 32 bits of each 64-bit lane
      const next: number[] = [];
      for (let i = 0; i < cur.length; i += 2) {
        const dst = this.allocV128();
        this.h.localGet(cur[i]!);
        this.h.localGet(cur[i + 1]!);
        this.h.simdShuffle([0, 1, 2, 3, 8, 9, 10, 11, 16, 17, 18, 19, 24, 25, 26, 27]);
        this.h.localSet(dst);
        next.push(dst);
      }
      cur = next;
      bits = 32;
    }
    if (bits === 32 && mi.defaultElemBits < 32) {
      // Narrow pairs of i32x4 -> i16x8 via i16x8.narrow_i32x4_s (0x85)
      const next: number[] = [];
      for (let i = 0; i < cur.length; i += 2) {
        const dst = this.allocV128();
        this.h.localGet(cur[i]!);
        this.h.localGet(cur[i + 1]!);
        this.h.simd(0x85);
        this.h.localSet(dst);
        next.push(dst);
      }
      cur = next;
      bits = 16;
    }
    if (bits === 16 && mi.defaultElemBits < 16) {
      // Narrow pairs of i16x8 -> i8x16 via i8x16.narrow_i16x8_s (0x65)
      const next: number[] = [];
      for (let i = 0; i < cur.length; i += 2) {
        const dst = this.allocV128();
        this.h.localGet(cur[i]!);
        this.h.localGet(cur[i + 1]!);
        this.h.simd(0x65);
        this.h.localSet(dst);
        next.push(dst);
      }
      cur = next;
      bits = 8;
    }
    return cur;
  }

  /**
   * Expands a canonical `boolxN` mask (`mi.defaultElemBits`, `mi.k128` chunks)
   * up to the element width of `dstVi` (`dstVi.elemBits`, `dstVi.k128` chunks) for `v128.bitselect`.
   */
  private expandMaskForVector(maskChunks: number[], mi: SimdMaskInfo, dstVi: SimdVectorInfo): number[] {
    let cur = maskChunks;
    let bits = mi.defaultElemBits;
    if (bits === 8 && dstVi.elemBits > 8) {
      const next: number[] = [];
      for (const c of cur) {
        const lo = this.allocV128();
        const hi = this.allocV128();
        this.h.localGet(c); this.h.simd(0x87); this.h.localSet(lo); // i16x8.extend_low_i8x16_s
        this.h.localGet(c); this.h.simd(0x88); this.h.localSet(hi); // i16x8.extend_high_i8x16_s
        next.push(lo, hi);
      }
      cur = next;
      bits = 16;
    }
    if (bits === 16 && dstVi.elemBits > 16) {
      const next: number[] = [];
      for (const c of cur) {
        const lo = this.allocV128();
        const hi = this.allocV128();
        this.h.localGet(c); this.h.simd(0xa7); this.h.localSet(lo); // i32x4.extend_low_i16x8_s
        this.h.localGet(c); this.h.simd(0xa8); this.h.localSet(hi); // i32x4.extend_high_i16x8_s
        next.push(lo, hi);
      }
      cur = next;
      bits = 32;
    }
    if (bits === 32 && dstVi.elemBits > 32) {
      const next: number[] = [];
      for (const c of cur) {
        const lo = this.allocV128();
        const hi = this.allocV128();
        this.h.localGet(c); this.h.simd(0xc7); this.h.localSet(lo); // i64x2.extend_low_i32x4_s
        this.h.localGet(c); this.h.simd(0xc8); this.h.localSet(hi); // i64x2.extend_high_i32x4_s
        next.push(lo, hi);
      }
      cur = next;
      bits = 64;
    }
    return cur;
  }

  private emitChunkPMinMax(a: number, b: number, vi: SimdVectorInfo, isMax: boolean): void {
    if (vi.elem === "i64") {
      this.h.localGet(a);
      this.h.localGet(b);
      this.h.localGet(a);
      this.h.localGet(b);
      this.h.simd(isMax ? 0xd9 : 0xd8); // i64x2.gt_s / lt_s
      this.h.simd(S_VBITSELECT);
      return;
    }
    if (vi.elem === "u64") {
      const sign = this.allocV128();
      this.h.i64Const(-9223372036854775808n); // 0x8000000000000000
      this.h.simd(S_SPLAT_I64);
      this.h.localSet(sign);
      this.h.localGet(a);
      this.h.localGet(b);
      this.h.localGet(a); this.h.localGet(sign); this.h.simd(S_VXOR);
      this.h.localGet(b); this.h.localGet(sign); this.h.simd(S_VXOR);
      this.h.simd(isMax ? 0xd9 : 0xd8);
      this.h.simd(S_VBITSELECT);
      return;
    }
    this.h.localGet(a);
    this.h.localGet(b);
    switch (vi.elem) {
      case "i8": this.h.simd(isMax ? 0x78 : 0x76); return;
      case "u8": this.h.simd(isMax ? 0x79 : 0x77); return;
      case "i16": this.h.simd(isMax ? 0x98 : 0x96); return;
      case "u16": this.h.simd(isMax ? 0x99 : 0x97); return;
      case "i32": this.h.simd(isMax ? 0xb8 : 0xb6); return;
      case "u32": this.h.simd(isMax ? 0xb9 : 0xb7); return;
      case "f32": this.h.simd(isMax ? 0xeb : 0xea); return; // f32x4.pmax / pmin
      case "f64": this.h.simd(isMax ? 0xf7 : 0xf6); return; // f64x2.pmax / pmin
    }
  }

  /** Evaluates a SIMD expression into `K` `v128` locals (writing directly into `dest` when safe). */
  emitSimdToLocals(expr: Expr, expectedType?: string, dest?: number[]): number[] {
    const ty = expectedType ?? this.inferType(expr);
    if (!ty) throw new Error(`WASM SIMD: cannot infer SIMD type for expr '${expr.kind}'`);
    const vi = getSimdVectorInfo(ty);
    const mi = getSimdMaskInfo(ty);
    const k128 = vi ? vi.k128 : mi!.k128;
    const validDest = dest && dest.length === k128 ? dest : undefined;
    if (this.h.emitFuel) this.h.emitFuel(1);

    switch (expr.kind) {
      case "ident": {
        const slot = this.h.getSimdLocalSlots(expr.name);
        if (!slot) throw new Error(`WASM SIMD: unknown SIMD local '${expr.name}'`);
        return slot.slots;
      }

      case "ternary": {
        const out = this.allocChunks(k128);
        this.h.emitBoolExpr(expr.cond);
        this.h.emit(OP_IF, BLOCK_VOID);
        const tv = this.emitSimdToLocals(expr.thenExpr, ty);
        for (let c = 0; c < k128; c++) { this.h.localGet(tv[c]!); this.h.localSet(out[c]!); }
        this.h.emit(OP_ELSE);
        const ev = this.emitSimdToLocals(expr.elseExpr, ty);
        for (let c = 0; c < k128; c++) { this.h.localGet(ev[c]!); this.h.localSet(out[c]!); }
        this.h.emit(OP_END);
        return out;
      }

      case "unary": {
        if (expr.op === "-" && vi) {
          const a = this.emitSimdToLocals(expr.expr, vi.name);
          const out = this.allocChunks(vi.k128);
          const negOp =
            vi.elemBits === 8 ? 0x61 :
            vi.elemBits === 16 ? 0x81 :
            vi.elem === "f32" ? 0xe1 :
            vi.elem === "f64" ? 0xed :
            vi.elemBits === 64 ? 0xc1 : 0xa1;
          for (let c = 0; c < vi.k128; c++) {
            this.h.localGet(a[c]!);
            this.h.simd(negOp);
            this.h.localSet(out[c]!);
          }
          return out;
        }
        if (expr.op === "!" && mi) {
          const a = this.emitSimdToLocals(expr.expr, mi.name);
          const out = this.allocChunks(mi.k128);
          for (let c = 0; c < mi.k128; c++) {
            this.h.localGet(a[c]!);
            this.h.simd(S_VNOT);
            this.h.localSet(out[c]!);
          }
          return out;
        }
        throw new Error(`WASM SIMD: unsupported unary '${expr.op}' on '${ty}'`);
      }

      case "binary": {
        if (vi && ["+", "-", "*", "/"].includes(expr.op)) {
          // Automatic widening multiply peephole: `a.to.<wide>() * b.to.<wide>()` -> WASM SIMD128 `extmul_{low,high}`!
          if (expr.op === "*" && !vi.isFloat && (vi.elemBits === 64 || vi.elemBits === 32 || vi.elemBits === 16)) {
            const matchWiden = (ex: Expr): { inner: Expr; srcVi: SimdVectorInfo; signed: boolean } | null => {
              if (
                ex.kind === "call" &&
                ex.args.length === 0 &&
                ex.namedArgs.length === 0 &&
                ex.callee.kind === "prop" &&
                ex.callee.object.kind === "prop" &&
                ex.callee.object.prop === "to"
              ) {
                const inner = ex.callee.object.object;
                const srcTy = this.inferType(inner);
                const srcVi = srcTy ? getSimdVectorInfo(srcTy) : undefined;
                if (srcVi && !srcVi.isFloat && srcVi.lanes === vi.lanes && srcVi.elemBits * 2 === vi.elemBits && srcVi.k128 * 2 === vi.k128) {
                  return { inner, srcVi, signed: srcVi.isSigned };
                }
              }
              return null;
            };
            const wl = matchWiden(expr.left);
            const wr = matchWiden(expr.right);
            if (wl && wr && wl.signed === wr.signed) {
              const la = this.emitSimdToLocals(wl.inner, wl.srcVi.name);
              const rb = this.emitSimdToLocals(wr.inner, wr.srcVi.name);
              const loOp =
                vi.elemBits === 64 ? (wl.signed ? 0xdc : 0xde) :
                vi.elemBits === 32 ? (wl.signed ? 0xbc : 0xbe) :
                (wl.signed ? 0x9c : 0x9e);
              const hiOp = loOp + 1;
              const out = validDest ?? this.allocChunks(vi.k128);
              for (let c = 0; c < wl.srcVi.k128; c++) {
                this.h.localGet(la[c]!); this.h.localGet(rb[c]!); this.h.simd(loOp); this.h.localSet(out[c * 2]!);
                this.h.localGet(la[c]!); this.h.localGet(rb[c]!); this.h.simd(hiOp); this.h.localSet(out[c * 2 + 1]!);
              }
              return out;
            }
          }
          const a = this.emitVecOrSplat(expr.left, vi);
          const b = this.emitVecOrSplat(expr.right, vi);
          const out = validDest ?? this.allocChunks(vi.k128);
          for (let c = 0; c < vi.k128; c++) {
            if (expr.op === "+" || expr.op === "-") {
              const op =
                vi.elemBits === 8 ? (expr.op === "+" ? 0x6e : 0x71) :
                vi.elemBits === 16 ? (expr.op === "+" ? 0x8e : 0x91) :
                vi.elem === "f32" ? (expr.op === "+" ? 0xe4 : 0xe5) :
                vi.elem === "f64" ? (expr.op === "+" ? 0xf0 : 0xf1) :
                vi.elemBits === 64 ? (expr.op === "+" ? 0xce : 0xd1) :
                (expr.op === "+" ? 0xae : 0xb1);
              this.h.localGet(a[c]!);
              this.h.localGet(b[c]!);
              this.h.simd(op);
              this.h.localSet(out[c]!);
            } else if (expr.op === "*") {
              if (vi.elemBits === 8) {
                // Emulate i8x16.mul via i16x8 widen-low/high + mul + pack low bytes
                const lo = this.allocV128();
                const hi = this.allocV128();
                this.h.localGet(a[c]!); this.h.simd(0x89); // i16x8.extend_low_i8x16_u
                this.h.localGet(b[c]!); this.h.simd(0x89);
                this.h.simd(0x95); this.h.localSet(lo);
                this.h.localGet(a[c]!); this.h.simd(0x8a); // i16x8.extend_high_i8x16_u
                this.h.localGet(b[c]!); this.h.simd(0x8a);
                this.h.simd(0x95); this.h.localSet(hi);
                this.h.localGet(lo); this.h.localGet(hi);
                this.h.simdShuffle([0, 2, 4, 6, 8, 10, 12, 14, 16, 18, 20, 22, 24, 26, 28, 30]);
                this.h.localSet(out[c]!);
              } else {
                const op =
                  vi.elemBits === 16 ? 0x95 :
                  vi.elem === "f32" ? 0xe6 :
                  vi.elem === "f64" ? 0xf2 :
                  vi.elemBits === 64 ? 0xd5 : 0xb5;
                this.h.localGet(a[c]!); this.h.localGet(b[c]!); this.h.simd(op); this.h.localSet(out[c]!);
              }
            } else {
              // Division `/`
              if (vi.isFloat) {
                this.h.localGet(a[c]!); this.h.localGet(b[c]!);
                this.h.simd(vi.elem === "f32" ? 0xe7 : 0xf3);
                this.h.localSet(out[c]!);
              } else if (vi.elemBits === 64) {
                // Safe 64-bit integer lane-wise division (div-by-zero lane -> 0)
                const divOp = vi.isSigned ? OP_I64_DIV_S : OP_I64_DIV_U;
                const bL = this.allocI64();
                const qL = this.allocI64();
                this.h.v128Zero();
                this.h.localSet(out[c]!);
                for (let j = 0; j < 2; j++) {
                  this.h.localGet(b[c]!); this.h.simdLane(0x1d, j); this.h.localTee(bL);
                  this.h.emit(OP_I64_EQZ);
                  this.h.emit(OP_IF, VAL_I64);
                  this.h.i64Const(0n);
                  this.h.emit(OP_ELSE);
                  this.h.localGet(a[c]!); this.h.simdLane(0x1d, j);
                  this.h.localGet(bL);
                  this.h.emit(divOp);
                  this.h.emit(OP_END);
                  this.h.localSet(qL);
                  this.h.localGet(out[c]!);
                  this.h.localGet(qL);
                  this.h.simdLane(0x1e, j);
                  this.h.localSet(out[c]!);
                }
              } else {
                // Safe integer lane-wise division (div-by-zero lane -> 0)
                const exOp = extractOp(vi);
                const rpOp = replaceOp(vi);
                const divOp = vi.isSigned ? OP_I32_DIV_S : OP_I32_DIV_U;
                const bL = this.allocI32();
                const qL = this.allocI32();
                this.h.v128Zero();
                this.h.localSet(out[c]!);
                for (let j = 0; j < vi.lanesPer128; j++) {
                  this.h.localGet(b[c]!); this.h.simdLane(exOp, j); this.h.localTee(bL);
                  this.h.emit(OP_I32_EQZ);
                  this.h.emit(OP_IF, VAL_I32);
                  this.h.i32Const(0);
                  this.h.emit(OP_ELSE);
                  this.h.localGet(a[c]!); this.h.simdLane(exOp, j);
                  this.h.localGet(bL);
                  this.h.emit(divOp);
                  this.h.emit(OP_END);
                  this.h.localSet(qL);
                  this.h.localGet(out[c]!);
                  this.h.localGet(qL);
                  this.h.simdLane(rpOp, j);
                  this.h.localSet(out[c]!);
                }
              }
            }
          }
          return out;
        }

        if (mi && (expr.op === "&&" || expr.op === "||")) {
          const a = this.emitSimdToLocals(expr.left, mi.name);
          const b = this.emitSimdToLocals(expr.right, mi.name);
          const out = this.allocChunks(mi.k128);
          const op = expr.op === "&&" ? S_VAND : S_VOR;
          for (let c = 0; c < mi.k128; c++) {
            this.h.localGet(a[c]!); this.h.localGet(b[c]!); this.h.simd(op); this.h.localSet(out[c]!);
          }
          return out;
        }

        if (mi && ["==", "!=", "<", "<=", ">", ">="].includes(expr.op)) {
          const lt = this.inferType(expr.left);
          const rt = this.inferType(expr.right);
          const opTy = lt ?? rt!;
          const cvi = getSimdVectorInfo(opTy);
          if (cvi) {
            const a = this.emitVecOrSplat(expr.left, cvi);
            const b = this.emitVecOrSplat(expr.right, cvi);
            const raw = this.allocChunks(cvi.k128);
            const cmpOp = this.getCmpOpcode(cvi, expr.op);
            if (cvi.elem === "u64" && expr.op !== "==" && expr.op !== "!=") {
              // Unsigned 64-bit order via sign-bit flip + signed i64x2 cmp!
              const sign = this.allocV128();
              this.h.i64Const(-9223372036854775808n);
              this.h.simd(S_SPLAT_I64);
              this.h.localSet(sign);
              for (let c = 0; c < cvi.k128; c++) {
                this.h.localGet(a[c]!); this.h.localGet(sign); this.h.simd(S_VXOR);
                this.h.localGet(b[c]!); this.h.localGet(sign); this.h.simd(S_VXOR);
                this.h.simd(cmpOp);
                this.h.localSet(raw[c]!);
              }
            } else {
              for (let c = 0; c < cvi.k128; c++) {
                this.h.localGet(a[c]!); this.h.localGet(b[c]!); this.h.simd(cmpOp); this.h.localSet(raw[c]!);
              }
            }
            return this.normalizeCmpToMask(raw, cvi, mi);
          }
          // Mask == / !=
          const a = this.emitSimdToLocals(expr.left, mi.name);
          const b = this.emitSimdToLocals(expr.right, mi.name);
          const out = this.allocChunks(mi.k128);
          for (let c = 0; c < mi.k128; c++) {
            this.h.localGet(a[c]!); this.h.localGet(b[c]!); this.h.simd(S_VXOR);
            if (expr.op === "==") this.h.simd(S_VNOT);
            this.h.localSet(out[c]!);
          }
          return out;
        }
        throw new Error(`WASM SIMD: unsupported binary '${expr.op}' on '${ty}'`);
      }

      case "call": {
        if (expr.callee.kind === "ident") {
          if (ALL_SIMD_TYPES.has(expr.callee.name)) {
            if (vi) {
              const out = this.allocChunks(vi.k128);
              const rpOp = replaceOp(vi);
              for (let c = 0; c < vi.k128; c++) {
                this.h.v128Zero();
                for (let j = 0; j < vi.lanesPer128; j++) {
                  this.emitScalarForLane(expr.args[c * vi.lanesPer128 + j]!, vi);
                  this.h.simdLane(rpOp, j);
                }
                this.h.localSet(out[c]!);
              }
              return out;
            }
            if (mi) {
              if (mi.defaultElemBits === 64) {
                const out2 = this.allocChunks(1);
                const bTmp = this.allocI32();
                this.h.v128Zero();
                for (let j = 0; j < 2; j++) {
                  this.h.emitBoolExpr(expr.args[j]!);
                  this.h.localSet(bTmp);
                  this.h.i64Const(0n);
                  this.h.localGet(bTmp);
                  this.h.emit(OP_I64_EXTEND_I32_U);
                  this.h.emit(OP_I64_SUB);
                  this.h.simdLane(0x1e, j);
                }
                this.h.localSet(out2[0]!);
                return out2;
              }
              const out = this.allocChunks(mi.k128);
              const rpOp = mi.defaultElemBits === 8 ? 0x17 : mi.defaultElemBits === 16 ? 0x1a : 0x1c;
              const tmp = this.allocI32();
              for (let c = 0; c < mi.k128; c++) {
                this.h.v128Zero();
                for (let j = 0; j < mi.lanesPer128; j++) {
                  this.h.emitBoolExpr(expr.args[c * mi.lanesPer128 + j]!);
                  this.h.localSet(tmp);
                  this.h.i32Const(0);
                  this.h.localGet(tmp);
                  this.h.emit(OP_I32_SUB);
                  this.h.simdLane(rpOp, j);
                }
                this.h.localSet(out[c]!);
              }
              return out;
            }
          }
          const callSlots = this.h.emitUserFnCallSimd(expr.callee.name, expr.args);
          if (callSlots) return callSlots;
        }

        if (expr.callee.kind === "prop") {
          const p = expr.callee.prop;
          const obj = expr.callee.object;

          // Static constructors/loads: `T.zero()`, `T.splat(x)`, `T.load(src, i)`, `T.join(lo, hi)`
          if (obj.kind === "ident" && ALL_SIMD_TYPES.has(obj.name)) {
            if (p === "zero") {
              const out = this.allocChunks(k128);
              for (let c = 0; c < k128; c++) { this.h.v128Zero(); this.h.localSet(out[c]!); }
              return out;
            }
            if (p === "splat" && expr.args.length === 1) {
              if (vi) return this.emitSplatExpr(expr.args[0]!, vi);
              if (mi) {
                const bL = this.allocI32();
                const s = this.allocV128();
                this.h.emitBoolExpr(expr.args[0]!);
                this.h.localSet(bL);
                this.h.i32Const(0); this.h.localGet(bL); this.h.emit(OP_I32_SUB);
                this.h.simd(S_SPLAT_I32);
                this.h.localSet(s);
                const out = this.allocChunks(mi.k128);
                for (let c = 0; c < mi.k128; c++) { this.h.localGet(s); this.h.localSet(out[c]!); }
                return out;
              }
            }
            if (p === "load" && vi && expr.args.length === 2) {
              return this.emitLoad(vi, expr.args[0]!, expr.args[1]!, validDest);
            }
            if (p === "join" && vi && vi.halfName && expr.args.length === 2) {
              const lo = this.emitSimdToLocals(expr.args[0]!, vi.halfName);
              const hi = this.emitSimdToLocals(expr.args[1]!, vi.halfName);
              return [...lo, ...hi];
            }
          }

          // Static two-dot: `T.load.pad(src, i, pad?)`
          if (obj.kind === "prop" && obj.object.kind === "ident" && ALL_SIMD_TYPES.has(obj.object.name)) {
            if (obj.prop === "load" && p === "pad" && vi && (expr.args.length === 2 || expr.args.length === 3)) {
              return this.emitLoadPad(vi, expr.args[0]!, expr.args[1]!, expr.args[2]);
            }
          }

          // Instance two-dot methods
          if (obj.kind === "prop") {
            const ns = obj.prop;
            const recvExpr = obj.object;
            const recvTy = this.inferType(recvExpr);
            const rvi = recvTy ? getSimdVectorInfo(recvTy) : undefined;
            if (rvi) {
              if ((ns === "add" || ns === "sub") && p === "sat" && expr.args.length === 1) {
                return this.emitSatAddSub(rvi, recvExpr, expr.args[0]!, ns === "sub");
              }
              if (ns === "and" && p === "not" && expr.args.length === 1) {
                const a = this.emitSimdToLocals(recvExpr, rvi.name);
                const b = this.emitVecOrSplat(expr.args[0]!, rvi);
                const out = this.allocChunks(rvi.k128);
                for (let c = 0; c < rvi.k128; c++) {
                  this.h.localGet(a[c]!); this.h.localGet(b[c]!); this.h.simd(S_VANDNOT); this.h.localSet(out[c]!);
                }
                return out;
              }
              if (ns === "shr" && p === "u" && expr.args.length === 1) {
                return this.emitShift(rvi, recvExpr, expr.args[0]!, "shr.u", validDest);
              }
              if (ns === "zip" && (p === "lo" || p === "hi") && expr.args.length === 1) {
                if (
                  p === "lo" &&
                  (rvi.name === "u64x2" || rvi.name === "i64x2") &&
                  (this.hasScalarLane0(recvExpr) || this.hasScalarLane0(expr.args[0]!))
                ) {
                  const out = this.allocChunks(1);
                  this.emitLane0I64(recvExpr, rvi);
                  this.h.simd(S_SPLAT_I64);
                  this.emitLane0I64(expr.args[0]!, rvi);
                  this.h.simdLane(replaceOp(rvi), 1);
                  this.h.localSet(out[0]!);
                  return out;
                }
                return this.emitZip(rvi, recvExpr, expr.args[0]!, p === "hi");
              }
              if (ns === "unzip" && (p === "even" || p === "odd") && expr.args.length === 1) {
                return this.emitUnzip(rvi, recvExpr, expr.args[0]!, p === "odd");
              }
              if (ns === "to" && expr.args.length === 0 && vi) {
                return this.emitCast(recvExpr, rvi, vi);
              }
              if (ns === "as" && expr.args.length === 0 && vi) {
                // Zero-cost bitwise reinterpret: same K v128 locals!
                return this.emitSimdToLocals(recvExpr, rvi.name, validDest);
              }
              if (ns === "aes" && (p === "enc" || p === "enclast") && rvi.name === "u8x16" && expr.args.length === 1) {
                const st = this.emitSimdToLocals(recvExpr, "u8x16");
                const rk = this.emitSimdToLocals(expr.args[0]!, "u8x16");
                const out = validDest ?? this.allocChunks(1);
                this.h.localGet(st[0]!);
                this.h.localGet(rk[0]!);
                this.h.i32Const(p === "enclast" ? 0 : 1);
                this.h.callAesRoundHelper!();
                this.h.localSet(out[0]!);
                return out;
              }
            }
          }

          // Instance single-dot methods
          const recvTy = this.inferType(obj);
          const rvi = recvTy ? getSimdVectorInfo(recvTy) : undefined;
          const rmi = recvTy ? getSimdMaskInfo(recvTy) : undefined;

          if (rvi) {
            if (p === "and" || p === "or" || p === "xor") {
              if ((p === "or" || p === "xor") && !rvi.isFloat && expr.args.length === 1) {
                const rot = this.tryEmitByteRotate(obj, expr.args[0]!, rvi, validDest);
                if (rot) return rot;
              }
              const a = this.emitSimdToLocals(obj, rvi.name);
              const b = this.emitVecOrSplat(expr.args[0]!, rvi);
              const out = validDest ?? this.allocChunks(rvi.k128);
              const op = p === "and" ? S_VAND : p === "or" ? S_VOR : S_VXOR;
              for (let c = 0; c < rvi.k128; c++) {
                this.h.localGet(a[c]!); this.h.localGet(b[c]!); this.h.simd(op); this.h.localSet(out[c]!);
              }
              return out;
            }
            if (p === "not" && expr.args.length === 0) {
              const a = this.emitSimdToLocals(obj, rvi.name);
              const out = validDest ?? this.allocChunks(rvi.k128);
              for (let c = 0; c < rvi.k128; c++) {
                this.h.localGet(a[c]!); this.h.simd(S_VNOT); this.h.localSet(out[c]!);
              }
              return out;
            }
            if ((p === "shl" || p === "shr") && expr.args.length === 1) {
              return this.emitShift(rvi, obj, expr.args[0]!, p === "shl" ? "shl" : rvi.isSigned ? "shr.s" : "shr.u", validDest);
            }
            if (p === "fma" && expr.args.length === 2) {
              const a = this.emitSimdToLocals(obj, rvi.name);
              const b = this.emitVecOrSplat(expr.args[0]!, rvi);
              const d = this.emitVecOrSplat(expr.args[1]!, rvi);
              const out = this.allocChunks(rvi.k128);
              for (let c = 0; c < rvi.k128; c++) {
                if (rvi.elem === "f32") {
                  this.h.localGet(a[c]!); this.h.localGet(b[c]!); this.h.simd(0xe6);
                  this.h.localGet(d[c]!); this.h.simd(0xe4); this.h.localSet(out[c]!);
                } else if (rvi.elem === "f64") {
                  this.h.localGet(a[c]!); this.h.localGet(b[c]!); this.h.simd(0xf2);
                  this.h.localGet(d[c]!); this.h.simd(0xf0); this.h.localSet(out[c]!);
                } else if (rvi.elemBits === 16 || rvi.elemBits === 32 || rvi.elemBits === 64) {
                  const mulOp = rvi.elemBits === 16 ? 0x95 : rvi.elemBits === 32 ? 0xb5 : 0xd5;
                  const addOp = rvi.elemBits === 16 ? 0x8e : rvi.elemBits === 32 ? 0xae : 0xce;
                  this.h.localGet(a[c]!); this.h.localGet(b[c]!); this.h.simd(mulOp);
                  this.h.localGet(d[c]!); this.h.simd(addOp); this.h.localSet(out[c]!);
                } else {
                  // u8/i8 fma
                  const lo = this.allocV128();
                  const hi = this.allocV128();
                  this.h.localGet(a[c]!); this.h.simd(0x89); this.h.localGet(b[c]!); this.h.simd(0x89); this.h.simd(0x95); this.h.localSet(lo);
                  this.h.localGet(a[c]!); this.h.simd(0x8a); this.h.localGet(b[c]!); this.h.simd(0x8a); this.h.simd(0x95); this.h.localSet(hi);
                  this.h.localGet(lo); this.h.localGet(hi);
                  this.h.simdShuffle([0, 2, 4, 6, 8, 10, 12, 14, 16, 18, 20, 22, 24, 26, 28, 30]);
                  this.h.localGet(d[c]!); this.h.simd(0x6e); this.h.localSet(out[c]!);
                }
              }
              return out;
            }
            if ((p === "min" || p === "max") && expr.args.length === 1) {
              const a = this.emitSimdToLocals(obj, rvi.name);
              const b = this.emitVecOrSplat(expr.args[0]!, rvi);
              const out = this.allocChunks(rvi.k128);
              for (let c = 0; c < rvi.k128; c++) {
                this.emitChunkPMinMax(a[c]!, b[c]!, rvi, p === "max");
                this.h.localSet(out[c]!);
              }
              return out;
            }
            if (p === "clamp" && expr.args.length === 2) {
              const v = this.emitSimdToLocals(obj, rvi.name);
              const lo = this.emitVecOrSplat(expr.args[0]!, rvi);
              const hi = this.emitVecOrSplat(expr.args[1]!, rvi);
              const out = this.allocChunks(rvi.k128);
              const tmp = this.allocV128();
              for (let c = 0; c < rvi.k128; c++) {
                this.emitChunkPMinMax(v[c]!, lo[c]!, rvi, true);
                this.h.localSet(tmp);
                this.emitChunkPMinMax(tmp, hi[c]!, rvi, false);
                this.h.localSet(out[c]!);
              }
              return out;
            }
            if (p === "abs" && expr.args.length === 0) {
              const a = this.emitSimdToLocals(obj, rvi.name);
              if (!rvi.isSigned) return a;
              const out = this.allocChunks(rvi.k128);
              const absOp =
                rvi.elem === "i8" ? 0x60 :
                rvi.elem === "i16" ? 0x80 :
                rvi.elem === "i32" ? 0xa0 :
                rvi.elem === "i64" ? 0xc0 :
                rvi.elem === "f32" ? 0xe0 : 0xec;
              for (let c = 0; c < rvi.k128; c++) {
                this.h.localGet(a[c]!); this.h.simd(absOp); this.h.localSet(out[c]!);
              }
              return out;
            }
            if (p === "sqrt" && expr.args.length === 0 && rvi.isFloat) {
              const a = this.emitSimdToLocals(obj, rvi.name);
              const out = this.allocChunks(rvi.k128);
              const sqOp = rvi.elem === "f32" ? 0xe3 : 0xef;
              for (let c = 0; c < rvi.k128; c++) {
                this.h.localGet(a[c]!); this.h.simd(sqOp); this.h.localSet(out[c]!);
              }
              return out;
            }
            if (p === "with" && expr.args.length === 2) {
              return this.emitWithLane(rvi, obj, expr.args[0]!, expr.args[1]!);
            }
            if ((p === "lo" || p === "hi") && expr.args.length === 0 && rvi.halfName) {
              const a = this.emitSimdToLocals(obj, rvi.name);
              const half = rvi.k128 / 2;
              return p === "lo" ? a.slice(0, half) : a.slice(half);
            }
            if (p === "slide" && expr.args.length === 2) {
              return this.emitSlide(rvi, obj, expr.args[0]!, expr.args[1]!);
            }
            if (p === "clmul" && expr.args.length === 2 && rvi.name === "u64x2") {
              const a = this.emitSimdToLocals(obj, "u64x2");
              const b = this.emitSimdToLocals(expr.args[0]!, "u64x2");
              const imm = expr.args[1]!.kind === "int" ? Math.trunc(expr.args[1]!.value) : 0;
              const out = validDest ?? this.allocChunks(1);
              this.h.localGet(a[0]!);
              this.h.simdLane(0x1d, imm & 1); // i64x2.extract_lane
              this.h.localGet(b[0]!);
              this.h.simdLane(0x1d, (imm >> 4) & 1); // i64x2.extract_lane
              this.h.callClmul64Helper!();
              this.h.localSet(out[0]!);
              return out;
            }
            if (p === "swizzle" && expr.args.length === 1 && rvi.name === "u8x16" && vi) {
              const lut = this.emitSimdToLocals(obj, "u8x16");
              const idxArg = expr.args[0]!;
              const out = validDest ?? this.allocChunks(vi.k128);
              // Fast path: constant u8x16/u8x32/u8x64 index literal -> single i8x16.shuffle per chunk!
              if (
                idxArg.kind === "call" &&
                idxArg.callee.kind === "ident" &&
                idxArg.callee.name === vi.name &&
                idxArg.args.length === vi.lanes &&
                idxArg.args.every((a) => a.kind === "int" && Number.isInteger(a.value))
              ) {
                for (let c = 0; c < vi.k128; c++) {
                  const lanes: number[] = new Array(16);
                  let needsZero = false;
                  for (let j = 0; j < 16; j++) {
                    const raw = (idxArg.args[c * 16 + j] as Extract<Expr, { kind: "int" }>).value & 0xff;
                    if (raw >= 0 && raw < 16) {
                      lanes[j] = raw;
                    } else {
                      lanes[j] = 16;
                      needsZero = true;
                    }
                  }
                  this.h.localGet(lut[0]!);
                  if (needsZero) this.h.v128Zero();
                  else this.h.localGet(lut[0]!);
                  this.h.simdShuffle(lanes);
                  this.h.localSet(out[c]!);
                }
                return out;
              }
              const idx = this.emitSimdToLocals(idxArg, vi.name);
              for (let c = 0; c < vi.k128; c++) {
                this.h.localGet(lut[0]!);
                this.h.localGet(idx[c]!);
                this.h.simd(S_SWIZZLE);
                this.h.localSet(out[c]!);
              }
              return out;
            }
          }

          if (rmi) {
            if (p === "select" && expr.args.length === 2 && vi) {
              const mRaw = this.emitSimdToLocals(obj, rmi.name);
              const m = this.expandMaskForVector(mRaw, rmi, vi);
              const a = this.emitVecOrSplat(expr.args[0]!, vi);
              const b = this.emitVecOrSplat(expr.args[1]!, vi);
              const out = validDest ?? this.allocChunks(vi.k128);
              for (let c = 0; c < vi.k128; c++) {
                this.h.localGet(a[c]!);
                this.h.localGet(b[c]!);
                this.h.localGet(m[c]!);
                this.h.simd(S_VBITSELECT);
                this.h.localSet(out[c]!);
              }
              return out;
            }
            if (p === "with" && expr.args.length === 2) {
              const m = this.emitSimdToLocals(obj, rmi.name);
              const kL = this.allocI32();
              const bL = this.allocI32();
              this.h.emitExprAsI32(expr.args[0]!);
              this.h.i32Const(rmi.lanes - 1); this.h.emit(OP_I32_AND);
              this.h.localSet(kL);
              this.h.emitBoolExpr(expr.args[1]!);
              this.h.localSet(bL);
              const scr = this.h.emitAllocScratch(64);
              for (let c = 0; c < rmi.k128; c++) { this.h.localGet(scr); this.h.localGet(m[c]!); this.h.v128Store(c * 16); }
              const eb = rmi.defaultElemBits / 8;
              const sh = eb === 1 ? 0 : eb === 2 ? 1 : eb === 4 ? 2 : 3;
              this.h.localGet(scr); this.h.localGet(kL);
              if (sh > 0) { this.h.i32Const(sh); this.h.emit(OP_I32_SHL); }
              this.h.emit(OP_I32_ADD);
              if (eb === 8) {
                this.h.i64Const(0n); this.h.localGet(bL); this.h.emit(OP_I64_EXTEND_I32_U, OP_I64_SUB, 0x37, 0x00, 0x00); // i64.store
              } else {
                this.h.i32Const(0); this.h.localGet(bL); this.h.emit(OP_I32_SUB);
                this.h.emit(eb === 1 ? OP_I32_STORE8 : eb === 2 ? OP_I32_STORE16 : OP_I32_STORE, 0x00, 0x00);
              }
              const out = this.allocChunks(rmi.k128);
              for (let c = 0; c < rmi.k128; c++) { this.h.localGet(scr); this.h.v128Load(c * 16); this.h.localSet(out[c]!); }
              return out;
            }
            if ((p === "lo" || p === "hi") && expr.args.length === 0 && rmi.halfName) {
              const m = this.emitSimdToLocals(obj, rmi.name);
              const dstMi = getSimdMaskInfo(rmi.halfName)!;
              if (rmi.k128 >= 2) {
                const half = rmi.k128 / 2;
                return p === "lo" ? m.slice(0, half) : m.slice(half);
              }
              // Single v128 split (e.g., boolx16 -> boolx8, boolx8 -> boolx4, boolx4 -> boolx2): extend low/high half!
              const out = this.allocChunks(1);
              this.h.localGet(m[0]!);
              if (rmi.defaultElemBits === 8 && dstMi.defaultElemBits === 16) {
                this.h.simd(p === "lo" ? 0x87 : 0x88);
              } else if (rmi.defaultElemBits === 16 && dstMi.defaultElemBits === 32) {
                this.h.simd(p === "lo" ? 0xa7 : 0xa8);
              } else {
                this.h.simd(p === "lo" ? 0xc7 : 0xc8);
              }
              this.h.localSet(out[0]!);
              return out;
            }
          }
        }
        break;
      }
    }
    throw new Error(`WASM SIMD: unsupported expression '${expr.kind}' for '${ty}'`);
  }

  private getCmpOpcode(vi: SimdVectorInfo, op: string): number {
    if (vi.elem === "f32") {
      return op === "==" ? 0x41 : op === "!=" ? 0x42 : op === "<" ? 0x43 : op === ">" ? 0x44 : op === "<=" ? 0x45 : 0x46;
    }
    if (vi.elem === "f64") {
      return op === "==" ? 0x47 : op === "!=" ? 0x48 : op === "<" ? 0x49 : op === ">" ? 0x4a : op === "<=" ? 0x4b : 0x4c;
    }
    if (vi.elemBits === 64) {
      // i64x2.eq/ne/lt_s/gt_s/le_s/ge_s (u64 order flips sign bit before calling this)
      return op === "==" ? 0xd6 : op === "!=" ? 0xd7 : op === "<" ? 0xd8 : op === ">" ? 0xd9 : op === "<=" ? 0xda : 0xdb;
    }
    const base = vi.elemBits === 8 ? 0x23 : vi.elemBits === 16 ? 0x2d : 0x37;
    if (op === "==") return base + 0;
    if (op === "!=") return base + 1;
    const uOff = vi.isSigned ? 0 : 1;
    if (op === "<") return base + 2 + uOff;
    if (op === ">") return base + 4 + uOff;
    if (op === "<=") return base + 6 + uOff;
    return base + 8 + uOff;
  }

  private emitSatAddSub(vi: SimdVectorInfo, aExpr: Expr, bExpr: Expr, isSub: boolean): number[] {
    const a = this.emitSimdToLocals(aExpr, vi.name);
    const b = this.emitVecOrSplat(bExpr, vi);
    const out = this.allocChunks(vi.k128);
    if (vi.elemBits === 8 || vi.elemBits === 16) {
      const op =
        vi.elem === "i8" ? (isSub ? 0x72 : 0x6f) :
        vi.elem === "u8" ? (isSub ? 0x73 : 0x70) :
        vi.elem === "i16" ? (isSub ? 0x92 : 0x8f) :
        (isSub ? 0x93 : 0x90);
      for (let c = 0; c < vi.k128; c++) {
        this.h.localGet(a[c]!); this.h.localGet(b[c]!); this.h.simd(op); this.h.localSet(out[c]!);
      }
      return out;
    }
    if (vi.elemBits === 64) {
      const aL = this.allocI64();
      const bL = this.allocI64();
      const sL = this.allocI64();
      const rL = this.allocI64();
      for (let c = 0; c < vi.k128; c++) {
        this.h.v128Zero();
        this.h.localSet(out[c]!);
        for (let j = 0; j < 2; j++) {
          this.h.localGet(a[c]!); this.h.simdLane(0x1d, j); this.h.localSet(aL);
          this.h.localGet(b[c]!); this.h.simdLane(0x1d, j); this.h.localSet(bL);
          if (!vi.isSigned) {
            if (!isSub) {
              this.h.localGet(aL); this.h.localGet(bL); this.h.emit(OP_I64_ADD); this.h.localTee(sL);
              this.h.localGet(aL); this.h.emit(OP_I64_LT_U, OP_IF, VAL_I64);
              this.h.i64Const(-1n);
              this.h.emit(OP_ELSE);
              this.h.localGet(sL);
              this.h.emit(OP_END);
            } else {
              this.h.localGet(aL); this.h.localGet(bL); this.h.emit(OP_I64_LT_U, OP_IF, VAL_I64);
              this.h.i64Const(0n);
              this.h.emit(OP_ELSE);
              this.h.localGet(aL); this.h.localGet(bL); this.h.emit(OP_I64_SUB);
              this.h.emit(OP_END);
            }
          } else {
            this.h.localGet(aL); this.h.localGet(bL); this.h.emit(isSub ? OP_I64_SUB : OP_I64_ADD); this.h.localSet(sL);
            // ovf: isSub ? ((a^b) & (a^s)) < 0 : (~(a^b) & (s^a)) < 0
            this.h.localGet(aL); this.h.localGet(bL); this.h.emit(OP_I64_XOR);
            if (!isSub) { this.h.i64Const(-1n); this.h.emit(OP_I64_XOR); }
            this.h.localGet(aL); this.h.localGet(sL); this.h.emit(OP_I64_XOR, OP_I64_AND);
            this.h.i64Const(0n); this.h.emit(OP_I64_LT_S, OP_IF, VAL_I64);
            this.h.localGet(aL); this.h.i64Const(0n); this.h.emit(OP_I64_LT_S, OP_IF, VAL_I64);
            this.h.i64Const(-9223372036854775808n);
            this.h.emit(OP_ELSE);
            this.h.i64Const(9223372036854775807n);
            this.h.emit(OP_END);
            this.h.emit(OP_ELSE);
            this.h.localGet(sL);
            this.h.emit(OP_END);
          }
          this.h.localSet(rL);
          this.h.localGet(out[c]!); this.h.localGet(rL); this.h.simdLane(0x1e, j); this.h.localSet(out[c]!);
        }
      }
      return out;
    }
    // 32-bit saturating add/sub via exact i64 clamp per lane
    const s64 = this.allocI64();
    const minV = vi.isSigned ? -2147483648n : 0n;
    const maxV = vi.isSigned ? 2147483647n : 4294967295n;
    const ext = vi.isSigned ? OP_I64_EXTEND_I32_S : OP_I64_EXTEND_I32_U;
    for (let c = 0; c < vi.k128; c++) {
      this.h.v128Zero();
      this.h.localSet(out[c]!);
      for (let j = 0; j < 4; j++) {
        this.h.localGet(a[c]!); this.h.simdLane(0x1b, j); this.h.emit(ext);
        this.h.localGet(b[c]!); this.h.simdLane(0x1b, j); this.h.emit(ext);
        this.h.emit(isSub ? OP_I64_SUB : OP_I64_ADD);
        this.h.localTee(s64);
        this.h.i64Const(minV);
        this.h.emit(0x53); // i64.lt_s
        this.h.emit(OP_IF, VAL_I64);
        this.h.i64Const(minV);
        this.h.emit(OP_ELSE);
        this.h.localGet(s64);
        this.h.i64Const(maxV);
        this.h.emit(0x55); // i64.gt_s
        this.h.emit(OP_IF, VAL_I64);
        this.h.i64Const(maxV);
        this.h.emit(OP_ELSE);
        this.h.localGet(s64);
        this.h.emit(OP_END);
        this.h.emit(OP_END);
        this.h.emit(OP_I32_WRAP_I64);
        const clamped = this.allocI32();
        this.h.localSet(clamped);
        this.h.localGet(out[c]!);
        this.h.localGet(clamped);
        this.h.simdLane(0x1c, j);
        this.h.localSet(out[c]!);
      }
    }
    return out;
  }

  private emitShift(vi: SimdVectorInfo, aExpr: Expr, shExpr: Expr, kind: "shl" | "shr.s" | "shr.u", dest?: number[]): number[] {
    const a = this.emitSimdToLocals(aExpr, vi.name);
    const out = dest ?? this.allocChunks(vi.k128);
    const shTy = this.inferType(shExpr);
    if (!shTy) {
      // Scalar shift amount -> fast single WASM SIMD shift opcode per chunk!
      const base = vi.elemBits === 8 ? 0x6b : vi.elemBits === 16 ? 0x8b : vi.elemBits === 32 ? 0xab : 0xcb;
      const op = kind === "shl" ? base : kind === "shr.s" ? base + 1 : base + 2;
      if (shExpr.kind === "int" && Number.isInteger(shExpr.value)) {
        const imm = shExpr.value & (vi.elemBits - 1);
        for (let c = 0; c < vi.k128; c++) {
          this.h.localGet(a[c]!); this.h.i32Const(imm); this.h.simd(op); this.h.localSet(out[c]!);
        }
        return out;
      }
      const shL = this.allocI32();
      this.h.emitExprAsI32(shExpr);
      this.h.i32Const(vi.elemBits - 1);
      this.h.emit(OP_I32_AND);
      this.h.localSet(shL);
      for (let c = 0; c < vi.k128; c++) {
        this.h.localGet(a[c]!); this.h.localGet(shL); this.h.simd(op); this.h.localSet(out[c]!);
      }
      return out;
    }
    // Per-lane vector shift
    const shVec = this.emitSimdToLocals(shExpr, vi.name);
    if (vi.elemBits === 64) {
      const scOp = kind === "shl" ? OP_I64_SHL : kind === "shr.s" ? OP_I64_SHR_S : OP_I64_SHR_U;
      for (let c = 0; c < vi.k128; c++) {
        this.h.v128Zero();
        for (let j = 0; j < 2; j++) {
          this.h.localGet(a[c]!); this.h.simdLane(0x1d, j);
          this.h.localGet(shVec[c]!); this.h.simdLane(0x1d, j);
          this.h.i64Const(63n); this.h.emit(OP_I64_AND, scOp);
          this.h.simdLane(0x1e, j);
        }
        this.h.localSet(out[c]!);
      }
      return out;
    }
    const exOp = kind === "shr.s" ? (vi.elemBits === 8 ? 0x15 : vi.elemBits === 16 ? 0x18 : 0x1b) : (vi.elemBits === 8 ? 0x16 : vi.elemBits === 16 ? 0x19 : 0x1b);
    const rpOp = replaceOp(vi);
    const scOp = kind === "shl" ? OP_I32_SHL : kind === "shr.s" ? OP_I32_SHR_S : OP_I32_SHR_U;
    for (let c = 0; c < vi.k128; c++) {
      this.h.v128Zero();
      for (let j = 0; j < vi.lanesPer128; j++) {
        this.h.localGet(a[c]!); this.h.simdLane(exOp, j);
        this.h.localGet(shVec[c]!); this.h.simdLane(extractOp(vi), j);
        this.h.i32Const(vi.elemBits - 1); this.h.emit(OP_I32_AND);
        this.h.emit(scOp);
        this.h.simdLane(rpOp, j);
      }
      this.h.localSet(out[c]!);
    }
    return out;
  }

  private emitLoad(vi: SimdVectorInfo, srcExpr: Expr, idxExpr: Expr, dest?: number[]): number[] {
    const out = dest ?? this.allocChunks(vi.k128);
    const constIdx =
      idxExpr.kind === "int" && Number.isInteger(idxExpr.value) && idxExpr.value >= 0 && idxExpr.value <= 0x10000000 ? idxExpr.value : -1;
    const constBuf = this.h.getConstBuf ? this.h.getConstBuf(srcExpr) : null;
    if (constBuf) {
      const elemCount = Math.floor(constBuf.byteLen / vi.elemBytes);
      if (constIdx >= 0 && constIdx + vi.lanes <= elemCount) {
        // Compile-time proven in-bounds .rodata SIMD load: zero bounds check, zero address locals!
        const baseOff = constBuf.dataPtr + constIdx * vi.elemBytes;
        for (let c = 0; c < vi.k128; c++) {
          this.h.i32Const(0);
          this.h.v128Load(baseOff + c * 16);
          this.h.localSet(out[c]!);
        }
        return out;
      }
      const idxL = this.allocI32();
      this.h.emitExprAsI32(idxExpr);
      this.h.localSet(idxL);
      this.h.localGet(idxL); this.h.i32Const(0); this.h.emit(OP_I32_LT_S);
      this.h.localGet(idxL); this.h.i32Const(vi.lanes); this.h.emit(OP_I32_ADD); this.h.i32Const(elemCount); this.h.emit(OP_I32_GT_S);
      this.h.emit(OP_I32_OR);
      this.h.emit(OP_IF, BLOCK_VOID); this.h.emit(OP_UNREACHABLE); this.h.emit(OP_END);
      if (vi.k128 === 1) {
        this.h.localGet(idxL);
        if (vi.elemBytes > 1) {
          this.h.i32Const(vi.elemBytes === 2 ? 1 : vi.elemBytes === 4 ? 2 : 3);
          this.h.emit(OP_I32_SHL);
        }
        this.h.v128Load(constBuf.dataPtr);
        this.h.localSet(out[0]!);
        return out;
      }
      const pL = this.allocI32();
      this.h.localGet(idxL);
      if (vi.elemBytes > 1) {
        this.h.i32Const(vi.elemBytes === 2 ? 1 : vi.elemBytes === 4 ? 2 : 3);
        this.h.emit(OP_I32_SHL);
      }
      this.h.localSet(pL);
      for (let c = 0; c < vi.k128; c++) {
        this.h.localGet(pL);
        this.h.v128Load(constBuf.dataPtr + c * 16);
        this.h.localSet(out[c]!);
      }
      return out;
    }
    const { dpLocal, lenLocal } = this.h.emitBufPtrLen(srcExpr);
    if (constIdx >= 0) {
      // Constant non-negative index: single compare `constIdx + lanes > len` + immediate offset!
      this.h.i32Const(constIdx + vi.lanes);
      this.h.localGet(lenLocal);
      this.h.emit(OP_I32_GT_S);
      this.h.emit(OP_IF, BLOCK_VOID);
      this.h.emit(OP_UNREACHABLE);
      this.h.emit(OP_END);
      const byteOff = constIdx * vi.elemBytes;
      for (let c = 0; c < vi.k128; c++) {
        this.h.localGet(dpLocal);
        this.h.v128Load(byteOff + c * 16);
        this.h.localSet(out[c]!);
      }
      return out;
    }
    const idxL = this.allocI32();
    this.h.emitExprAsI32(idxExpr);
    this.h.localSet(idxL);
    // Bounds check: idx >= 0 && idx + N <= len
    this.h.localGet(idxL); this.h.i32Const(0); this.h.emit(OP_I32_LT_S);
    this.h.localGet(idxL); this.h.i32Const(vi.lanes); this.h.emit(OP_I32_ADD); this.h.localGet(lenLocal); this.h.emit(OP_I32_GT_S);
    this.h.emit(OP_I32_OR);
    this.h.emit(OP_IF, BLOCK_VOID);
    this.h.emit(OP_UNREACHABLE);
    this.h.emit(OP_END);
    if (vi.k128 === 1) {
      this.h.localGet(dpLocal);
      this.h.localGet(idxL);
      if (vi.elemBytes > 1) {
        this.h.i32Const(vi.elemBytes === 2 ? 1 : vi.elemBytes === 4 ? 2 : 3);
        this.h.emit(OP_I32_SHL);
      }
      this.h.emit(OP_I32_ADD);
      this.h.v128Load(0);
      this.h.localSet(out[0]!);
      return out;
    }
    const pL = this.allocI32();
    this.h.localGet(dpLocal);
    this.h.localGet(idxL);
    if (vi.elemBytes > 1) {
      this.h.i32Const(vi.elemBytes === 2 ? 1 : vi.elemBytes === 4 ? 2 : 3);
      this.h.emit(OP_I32_SHL);
    }
    this.h.emit(OP_I32_ADD);
    this.h.localSet(pL);
    for (let c = 0; c < vi.k128; c++) {
      this.h.localGet(pL);
      this.h.v128Load(c * 16);
      this.h.localSet(out[c]!);
    }
    return out;
  }

  private emitLoadPad(vi: SimdVectorInfo, srcExpr: Expr, idxExpr: Expr, padExpr?: Expr): number[] {
    const { dpLocal, lenLocal } = this.h.emitBufPtrLen(srcExpr);
    const idxL = this.allocI32();
    this.h.emitExprAsI32(idxExpr);
    this.h.localSet(idxL);
    const out = this.allocChunks(vi.k128);
    const sh = vi.elemBytes === 1 ? 0 : vi.elemBytes === 2 ? 1 : vi.elemBytes === 4 ? 2 : 3;

    // Fast path: idx >= 0 && idx + N <= len
    this.h.localGet(idxL); this.h.i32Const(0); this.h.emit(OP_I32_GE_S);
    this.h.localGet(idxL); this.h.i32Const(vi.lanes); this.h.emit(OP_I32_ADD); this.h.localGet(lenLocal); this.h.emit(OP_I32_LE_S);
    this.h.emit(OP_I32_AND);
    this.h.emit(OP_IF, BLOCK_VOID);
    const fp = this.allocI32();
    this.h.localGet(dpLocal); this.h.localGet(idxL);
    if (sh > 0) { this.h.i32Const(sh); this.h.emit(OP_I32_SHL); }
    this.h.emit(OP_I32_ADD); this.h.localSet(fp);
    for (let c = 0; c < vi.k128; c++) {
      this.h.localGet(fp); this.h.v128Load(c * 16); this.h.localSet(out[c]!);
    }
    this.h.emit(OP_ELSE);
    // Tail path: fill 64B scratch with pad, copy bounded remaining bytes, load K v128 chunks
    const scr = this.h.emitAllocScratch(64);
    const padChunks = padExpr ? this.emitSplatExpr(padExpr, vi) : null;
    for (let c = 0; c < vi.k128; c++) {
      this.h.localGet(scr);
      if (padChunks) this.h.localGet(padChunks[c]!);
      else this.h.v128Zero();
      this.h.v128Store(c * 16);
    }
    // If idx >= 0 && idx < len: rem = min(len - idx, N), memory.copy(scr, dp + idx*es, rem*es)
    this.h.localGet(idxL); this.h.i32Const(0); this.h.emit(OP_I32_GE_S);
    this.h.localGet(idxL); this.h.localGet(lenLocal); this.h.emit(OP_I32_LT_S);
    this.h.emit(OP_I32_AND);
    this.h.emit(OP_IF, BLOCK_VOID);
    const remL = this.allocI32();
    this.h.localGet(lenLocal); this.h.localGet(idxL); this.h.emit(OP_I32_SUB); this.h.localTee(remL);
    this.h.i32Const(vi.lanes); this.h.emit(OP_I32_GT_S);
    this.h.emit(OP_IF, BLOCK_VOID); this.h.i32Const(vi.lanes); this.h.localSet(remL); this.h.emit(OP_END);
    this.h.localGet(scr);
    this.h.localGet(dpLocal); this.h.localGet(idxL);
    if (sh > 0) { this.h.i32Const(sh); this.h.emit(OP_I32_SHL); }
    this.h.emit(OP_I32_ADD);
    this.h.localGet(remL);
    if (sh > 0) { this.h.i32Const(sh); this.h.emit(OP_I32_SHL); }
    this.h.emit(OP_PREFIX_MISC, OP_MEM_COPY_SUB, 0x00, 0x00);
    this.h.emit(OP_END);
    for (let c = 0; c < vi.k128; c++) {
      this.h.localGet(scr); this.h.v128Load(c * 16); this.h.localSet(out[c]!);
    }
    this.h.emit(OP_END);
    return out;
  }

  private emitWithLane(vi: SimdVectorInfo, vecExpr: Expr, kExpr: Expr, valExpr: Expr): number[] {
    const a = this.emitSimdToLocals(vecExpr, vi.name);
    if (kExpr.kind === "int" && Number.isInteger(kExpr.value) && kExpr.value >= 0 && kExpr.value < vi.lanes) {
      const k = kExpr.value;
      const chunkIdx = Math.floor(k / vi.lanesPer128);
      const laneInChunk = k % vi.lanesPer128;
      const out = [...a];
      const nv = this.allocV128();
      this.h.localGet(a[chunkIdx]!);
      this.emitScalarForLane(valExpr, vi);
      this.h.simdLane(replaceOp(vi), laneInChunk);
      this.h.localSet(nv);
      out[chunkIdx] = nv;
      return out;
    }
    // Dynamic lane replace via scratch (evaluate k and val BEFORE touching static scratch!)
    const kL = this.allocI32();
    this.h.emitExprAsI32(kExpr);
    this.h.i32Const(vi.lanes - 1); this.h.emit(OP_I32_AND);
    this.h.localSet(kL);
    const valL =
      vi.elem === "f32" ? this.allocF32() :
      vi.elem === "f64" ? this.allocF64() :
      vi.elemBits === 64 ? this.allocI64() : this.allocI32();
    this.emitScalarForLane(valExpr, vi);
    this.h.localSet(valL);
    const scr = this.h.emitAllocScratch(64);
    for (let c = 0; c < vi.k128; c++) { this.h.localGet(scr); this.h.localGet(a[c]!); this.h.v128Store(c * 16); }
    const sh = vi.elemBytes === 1 ? 0 : vi.elemBytes === 2 ? 1 : vi.elemBytes === 4 ? 2 : 3;
    this.h.localGet(scr); this.h.localGet(kL);
    if (sh > 0) { this.h.i32Const(sh); this.h.emit(OP_I32_SHL); }
    this.h.emit(OP_I32_ADD);
    this.h.localGet(valL);
    const stOp =
      vi.elemBytes === 1 ? OP_I32_STORE8 :
      vi.elemBytes === 2 ? OP_I32_STORE16 :
      vi.elem === "f32" ? OP_F32_STORE :
      vi.elem === "f64" ? OP_F64_STORE :
      vi.elemBits === 64 ? OP_I64_STORE : OP_I32_STORE;
    this.h.emit(stOp, 0x00, 0x00);
    const out = this.allocChunks(vi.k128);
    for (let c = 0; c < vi.k128; c++) { this.h.localGet(scr); this.h.v128Load(c * 16); this.h.localSet(out[c]!); }
    return out;
  }

  private hasScalarLane0(e: Expr): boolean {
    if (e.kind === "ident") return !!this.h.getSimdScalarSlot?.(e.name);
    if (e.kind === "binary") return this.hasScalarLane0(e.left) || this.hasScalarLane0(e.right);
    if (e.kind === "unary") return this.hasScalarLane0(e.expr);
    if (e.kind === "call") {
      if (e.callee.kind === "prop") {
        let cur: Expr = e.callee;
        while (cur.kind === "prop") cur = cur.object;
        if (this.hasScalarLane0(cur)) return true;
      }
      for (const a of e.args) if (this.hasScalarLane0(a)) return true;
    }
    return false;
  }

  /** Cycle 41: Emit lane-0 of `u64x2`/`i64x2` expression directly onto WASM stack as native `i64` with `i64.rotl`. */
  emitLane0I64(expr: Expr, vi: SimdVectorInfo): void {
    if (expr.kind === "ident") {
      const ss = this.h.getSimdScalarSlot?.(expr.name);
      if (ss) {
        this.h.localGet(ss.slot);
        return;
      }
      if (!this.h.simdEnv.has(expr.name)) {
        if (this.h.emitExprAsI64) this.h.emitExprAsI64(expr);
        else { this.h.emitExprAsI32(expr); this.h.emit(vi.isSigned ? OP_I64_EXTEND_I32_S : OP_I64_EXTEND_I32_U); }
        return;
      }
      const chunks = this.emitSimdToLocals(expr, vi.name);
      this.h.localGet(chunks[0]!);
      this.h.simdLane(extractOp(vi), 0);
      return;
    }
    if (expr.kind === "int") {
      this.h.i64Const(BigInt(Math.trunc(expr.value)));
      return;
    }
    if (!this.inferType(expr)) {
      if (this.h.emitExprAsI64) this.h.emitExprAsI64(expr);
      else { this.h.emitExprAsI32(expr); this.h.emit(vi.isSigned ? OP_I64_EXTEND_I32_S : OP_I64_EXTEND_I32_U); }
      return;
    }
    if (expr.kind === "binary" && (expr.op === "+" || expr.op === "-" || expr.op === "*")) {
      this.emitLane0I64(expr.left, vi);
      this.emitLane0I64(expr.right, vi);
      this.h.emit(expr.op === "+" ? OP_I64_ADD : expr.op === "-" ? OP_I64_SUB : OP_I64_MUL);
      return;
    }
    if (expr.kind === "unary" && expr.op === "-") {
      this.h.i64Const(0n);
      this.emitLane0I64(expr.expr, vi);
      this.h.emit(OP_I64_SUB);
      return;
    }
    if (expr.kind === "ternary") {
      this.h.emitBoolExpr(expr.cond);
      this.h.emit(OP_IF, VAL_I64);
      this.emitLane0I64(expr.thenExpr, vi);
      this.h.emit(OP_ELSE);
      this.emitLane0I64(expr.elseExpr, vi);
      this.h.emit(OP_END);
      return;
    }
    if (expr.kind === "call" && expr.namedArgs.length === 0 && expr.callee.kind === "prop") {
      const p = expr.callee.prop;
      const obj = expr.callee.object;
      if (p === "slide" && expr.args.length === 2 && expr.args[1]!.kind === "int" && expr.args[1]!.value === 1) {
        const chunks = this.emitSimdToLocals(obj, vi.name);
        this.h.localGet(chunks[0]!);
        this.h.simdLane(extractOp(vi), 1);
        return;
      }
      if (obj.kind === "prop" && expr.args.length === 1) {
        if (obj.prop === "and" && p === "not") {
          this.emitLane0I64(obj.object, vi);
          this.emitLane0I64(expr.args[0]!, vi);
          this.h.i64Const(-1n);
          this.h.emit(OP_I64_XOR, OP_I64_AND);
          return;
        }
        if (obj.prop === "shr" && p === "u") {
          this.emitLane0I64(obj.object, vi);
          this.emitShift64Wasm(expr.args[0]!);
          this.h.emit(OP_I64_SHR_U);
          return;
        }
      }
      if ((p === "and" || p === "or" || p === "xor") && expr.args.length === 1) {
        if ((p === "or" || p === "xor") && this.tryEmitScalarI64Rotate(obj, expr.args[0]!, vi)) {
          return;
        }
        this.emitLane0I64(obj, vi);
        this.emitLane0I64(expr.args[0]!, vi);
        this.h.emit(p === "and" ? OP_I64_AND : p === "or" ? OP_I64_OR : OP_I64_XOR);
        return;
      }
      if (p === "not" && expr.args.length === 0) {
        this.emitLane0I64(obj, vi);
        this.h.i64Const(-1n);
        this.h.emit(OP_I64_XOR);
        return;
      }
      if ((p === "shl" || p === "shr") && expr.args.length === 1) {
        this.emitLane0I64(obj, vi);
        this.emitShift64Wasm(expr.args[0]!);
        this.h.emit(p === "shl" ? OP_I64_SHL : vi.isSigned ? OP_I64_SHR_S : OP_I64_SHR_U);
        return;
      }
    }
    const chunks = this.emitSimdToLocals(expr, vi.name);
    this.h.localGet(chunks[0]!);
    this.h.simdLane(extractOp(vi), 0);
  }

  private emitShift64Wasm(arg: Expr): void {
    if (arg.kind === "int" && Number.isInteger(arg.value)) {
      this.h.i64Const(BigInt(arg.value & 63));
      return;
    }
    if (this.h.emitExprAsI64) {
      this.h.emitExprAsI64(arg);
    } else {
      this.h.emitExprAsI32(arg);
      this.h.emit(OP_I64_EXTEND_I32_U);
    }
  }

  private tryEmitScalarI64Rotate(lhs: Expr, rhs: Expr, vi: SimdVectorInfo): boolean {
    const matchShift = (e: Expr): { ident: string; dir: "shl" | "lshr"; k: number } | null => {
      if (e.kind !== "call" || e.namedArgs.length > 0 || e.args.length !== 1) return null;
      const arg = e.args[0]!;
      if (arg.kind !== "int" || !Number.isInteger(arg.value)) return null;
      const k = arg.value;
      if (k <= 0 || k >= 64) return null;
      if (e.callee.kind !== "prop") return null;
      if (e.callee.prop === "shl" && e.callee.object.kind === "ident") {
        return { ident: e.callee.object.name, dir: "shl", k };
      }
      if (e.callee.prop === "shr" && !vi.isSigned && e.callee.object.kind === "ident") {
        return { ident: e.callee.object.name, dir: "lshr", k };
      }
      if (
        e.callee.prop === "u" &&
        e.callee.object.kind === "prop" &&
        e.callee.object.prop === "shr" &&
        e.callee.object.object.kind === "ident"
      ) {
        return { ident: e.callee.object.object.name, dir: "lshr", k };
      }
      return null;
    };
    const m1 = matchShift(lhs);
    const m2 = matchShift(rhs);
    if (!m1 || !m2 || m1.ident !== m2.ident || m1.dir === m2.dir || m1.k + m2.k !== 64) return false;
    const shlAmt = m1.dir === "shl" ? m1.k : m2.k;
    this.emitLane0I64({ kind: "ident", name: m1.ident, span: lhs.span }, vi);
    this.h.i64Const(BigInt(shlAmt));
    this.h.emit(OP_I64_ROTL);
    return true;
  }

  /** Automatic byte-aligned rotate peephole: `x.shl(k).or(x.shr.u(W-k))` -> single `i8x16.shuffle` per v128 chunk. */
  private tryEmitByteRotate(lhs: Expr, rhs: Expr, rvi: SimdVectorInfo, dest?: number[]): number[] | null {
    if (rvi.elemBytes < 2) return null;
    const matchShift = (e: Expr): { ident: string; dir: "shl" | "lshr"; k: number } | null => {
      if (e.kind !== "call" || e.namedArgs.length > 0 || e.args.length !== 1) return null;
      const arg = e.args[0]!;
      if (arg.kind !== "int" || !Number.isInteger(arg.value)) return null;
      const k = arg.value;
      if (k <= 0 || k >= rvi.elemBits || (k & 7) !== 0) return null;
      if (e.callee.kind !== "prop") return null;
      if (e.callee.prop === "shl" && e.callee.object.kind === "ident") {
        return { ident: e.callee.object.name, dir: "shl", k };
      }
      if (e.callee.prop === "shr" && !rvi.isSigned && e.callee.object.kind === "ident") {
        return { ident: e.callee.object.name, dir: "lshr", k };
      }
      if (
        e.callee.prop === "u" &&
        e.callee.object.kind === "prop" &&
        e.callee.object.prop === "shr" &&
        e.callee.object.object.kind === "ident"
      ) {
        return { ident: e.callee.object.object.name, dir: "lshr", k };
      }
      return null;
    };
    const m1 = matchShift(lhs);
    const m2 = matchShift(rhs);
    if (!m1 || !m2 || m1.ident !== m2.ident || m1.dir === m2.dir || m1.k + m2.k !== rvi.elemBits) return null;
    const shlBytes = (m1.dir === "shl" ? m1.k : m2.k) >>> 3;
    const w = rvi.elemBytes;
    const lanes: number[] = new Array(16);
    for (let j = 0; j < 16; j++) {
      const base = Math.floor(j / w) * w;
      const off = j % w;
      lanes[j] = base + ((off - shlBytes + w) % w);
    }
    const targetExpr: Expr = { kind: "ident", name: m1.ident, span: lhs.span };
    const a = this.emitSimdToLocals(targetExpr, rvi.name);
    const out = dest ?? this.allocChunks(rvi.k128);
    for (let c = 0; c < rvi.k128; c++) {
      this.h.localGet(a[c]!);
      this.h.localGet(a[c]!);
      this.h.simdShuffle(lanes);
      this.h.localSet(out[c]!);
    }
    return out;
  }

  private emitSlide(vi: SimdVectorInfo, aExpr: Expr, bExpr: Expr, kExpr: Expr): number[] {
    const a = this.emitSimdToLocals(aExpr, vi.name);
    const b = this.emitSimdToLocals(bExpr, vi.name);
    // Cycle 43: Any-width (128/256/512b) constant slide -> direct `i8x16.shuffle` / chunk copy (zero scratch memory!).
    if (kExpr.kind === "int" && Number.isInteger(kExpr.value) && kExpr.value >= 0 && kExpr.value <= vi.lanes) {
      const byteOff = kExpr.value * vi.elemBytes;
      const all = [...a, ...b];
      const out = this.allocChunks(vi.k128);
      for (let c = 0; c < vi.k128; c++) {
        const startByte = byteOff + c * 16;
        const ci = startByte >>> 4;
        const rem = startByte & 15;
        if (rem === 0) {
          this.h.localGet(all[ci]!);
          this.h.localSet(out[c]!);
        } else {
          const lanes = Array.from({ length: 16 }, (_, j) => rem + j);
          this.h.localGet(all[ci]!);
          this.h.localGet(all[ci + 1]!);
          this.h.simdShuffle(lanes);
          this.h.localSet(out[c]!);
        }
      }
      return out;
    }
    // Multi-chunk or dynamic slide -> evaluate k BEFORE storing [a, b] to 128B scratch
    const kL = this.allocI32();
    this.h.emitExprAsI32(kExpr); this.h.localTee(kL);
    this.h.i32Const(0); this.h.emit(OP_I32_LT_S);
    this.h.emit(OP_IF, BLOCK_VOID); this.h.i32Const(0); this.h.localSet(kL); this.h.emit(OP_END);
    this.h.localGet(kL); this.h.i32Const(vi.lanes); this.h.emit(OP_I32_GT_S);
    this.h.emit(OP_IF, BLOCK_VOID); this.h.i32Const(vi.lanes); this.h.localSet(kL); this.h.emit(OP_END);
    const scr = this.h.emitAllocScratch(128);
    for (let c = 0; c < vi.k128; c++) { this.h.localGet(scr); this.h.localGet(a[c]!); this.h.v128Store(c * 16); }
    for (let c = 0; c < vi.k128; c++) { this.h.localGet(scr); this.h.localGet(b[c]!); this.h.v128Store((vi.k128 + c) * 16); }
    const sh = vi.elemBytes === 1 ? 0 : vi.elemBytes === 2 ? 1 : vi.elemBytes === 4 ? 2 : 3;
    const baseP = this.allocI32();
    this.h.localGet(scr); this.h.localGet(kL);
    if (sh > 0) { this.h.i32Const(sh); this.h.emit(OP_I32_SHL); }
    this.h.emit(OP_I32_ADD); this.h.localSet(baseP);
    const out = this.allocChunks(vi.k128);
    for (let c = 0; c < vi.k128; c++) { this.h.localGet(baseP); this.h.v128Load(c * 16); this.h.localSet(out[c]!); }
    return out;
  }

  private emitZip(vi: SimdVectorInfo, aExpr: Expr, bExpr: Expr, isHi: boolean): number[] {
    const a = this.emitSimdToLocals(aExpr, vi.name);
    const b = this.emitSimdToLocals(bExpr, vi.name);
    const halfChunks = vi.k128 === 1 ? 0 : vi.k128 / 2;
    const out = this.allocChunks(vi.k128);
    const eb = vi.elemBytes;
    const lpc = vi.lanesPer128;
    if (vi.k128 === 1) {
      const base = isHi ? lpc / 2 : 0;
      const shuf: number[] = [];
      for (let j = 0; j < lpc / 2; j++) {
        for (let byte = 0; byte < eb; byte++) shuf.push((base + j) * eb + byte);
        for (let byte = 0; byte < eb; byte++) shuf.push(16 + (base + j) * eb + byte);
      }
      this.h.localGet(a[0]!); this.h.localGet(b[0]!); this.h.simdShuffle(shuf); this.h.localSet(out[0]!);
      return out;
    }
    const startChunk = isHi ? halfChunks : 0;
    const shufLo: number[] = [];
    const shufHi: number[] = [];
    for (let j = 0; j < lpc / 2; j++) {
      for (let byte = 0; byte < eb; byte++) shufLo.push(j * eb + byte);
      for (let byte = 0; byte < eb; byte++) shufLo.push(16 + j * eb + byte);
      for (let byte = 0; byte < eb; byte++) shufHi.push((lpc / 2 + j) * eb + byte);
      for (let byte = 0; byte < eb; byte++) shufHi.push(16 + (lpc / 2 + j) * eb + byte);
    }
    for (let i = 0; i < halfChunks; i++) {
      this.h.localGet(a[startChunk + i]!); this.h.localGet(b[startChunk + i]!); this.h.simdShuffle(shufLo); this.h.localSet(out[i * 2]!);
      this.h.localGet(a[startChunk + i]!); this.h.localGet(b[startChunk + i]!); this.h.simdShuffle(shufHi); this.h.localSet(out[i * 2 + 1]!);
    }
    return out;
  }

  private emitUnzip(vi: SimdVectorInfo, aExpr: Expr, bExpr: Expr, isOdd: boolean): number[] {
    const a = this.emitSimdToLocals(aExpr, vi.name);
    const b = this.emitSimdToLocals(bExpr, vi.name);
    const out = this.allocChunks(vi.k128);
    const eb = vi.elemBytes;
    const lpc = vi.lanesPer128;
    const off = isOdd ? 1 : 0;
    const shuf: number[] = [];
    for (let j = 0; j < lpc / 2; j++) {
      for (let byte = 0; byte < eb; byte++) shuf.push((j * 2 + off) * eb + byte);
    }
    for (let j = 0; j < lpc / 2; j++) {
      for (let byte = 0; byte < eb; byte++) shuf.push(16 + (j * 2 + off) * eb + byte);
    }
    const all = [...a, ...b];
    for (let c = 0; c < vi.k128; c++) {
      this.h.localGet(all[c * 2]!); this.h.localGet(all[c * 2 + 1]!);
      this.h.simdShuffle(shuf);
      this.h.localSet(out[c]!);
    }
    return out;
  }

  private emitCast(srcExpr: Expr, src: SimdVectorInfo, dst: SimdVectorInfo): number[] {
    const a = this.emitSimdToLocals(srcExpr, src.name);
    if (src.name === dst.name) return a;
    if (!src.isFloat && !dst.isFloat && src.elemBits === dst.elemBits) return a; // u8x16 <-> i8x16 etc.
    // Fast direct WASM SIMD conversions for common pairs
    if (src.elem === "f32" && (dst.elem === "i32" || dst.elem === "u32")) {
      const out = this.allocChunks(dst.k128);
      const op = dst.isSigned ? 0xf8 : 0xf9;
      for (let c = 0; c < dst.k128; c++) { this.h.localGet(a[c]!); this.h.simd(op); this.h.localSet(out[c]!); }
      return out;
    }
    if ((src.elem === "i32" || src.elem === "u32") && dst.elem === "f32") {
      const out = this.allocChunks(dst.k128);
      const op = src.isSigned ? 0xfa : 0xfb;
      for (let c = 0; c < dst.k128; c++) { this.h.localGet(a[c]!); this.h.simd(op); this.h.localSet(out[c]!); }
      return out;
    }
    // General exact lane-by-lane conversion across any (src, dst) with same lane count N
    const out = this.allocChunks(dst.k128);
    const exOp = extractOp(src);
    const rpOp = replaceOp(dst);
    for (let dc = 0; dc < dst.k128; dc++) {
      this.h.v128Zero();
      for (let dj = 0; dj < dst.lanesPer128; dj++) {
        const laneIdx = dc * dst.lanesPer128 + dj;
        const sc = Math.floor(laneIdx / src.lanesPer128);
        const sj = laneIdx % src.lanesPer128;
        this.h.localGet(a[sc]!);
        this.h.simdLane(exOp, sj);
        // Convert stack value from src scalar type to dst scalar type
        if (src.elem === "f32" && dst.elem === "f64") {
          this.h.emit(OP_F64_PROMOTE_F32);
        } else if (src.elem === "f64" && dst.elem === "f32") {
          this.h.emit(OP_F32_DEMOTE_F64);
        } else if (!src.isFloat && dst.elem === "f32") {
          if (src.elemBits === 64) this.h.emit(src.isSigned ? 0xb4 : 0xb5); // f32.convert_i64_s / u
          else this.h.emit(src.isSigned ? 0xb2 : 0xb3); // f32.convert_i32_s / u
        } else if (!src.isFloat && dst.elem === "f64") {
          if (src.elemBits === 64) this.h.emit(src.isSigned ? OP_F64_CONVERT_I64_S : OP_F64_CONVERT_I64_U);
          else this.h.emit(src.isSigned ? OP_F64_CONVERT_I32_S : OP_F64_CONVERT_I32_U);
        } else if (src.isFloat && !dst.isFloat) {
          if (dst.elemBits === 64) {
            const satSub = src.elem === "f32" ? (dst.isSigned ? 0x04 : 0x05) : (dst.isSigned ? 0x06 : 0x07);
            this.h.emit(OP_PREFIX_MISC, satSub);
          } else {
            // Saturating trunc to i32 (matches LLVM fptosi.sat / fptoui.sat!)
            const satSub =
              src.elem === "f32" ? (dst.isSigned ? 0x00 : 0x01) : (dst.isSigned ? 0x02 : 0x03);
            this.h.emit(OP_PREFIX_MISC, satSub);
            // Clamp narrow dst ranges if 8/16-bit
            if (dst.elemBits < 32) {
              const lo = dst.isSigned ? -(1 << (dst.elemBits - 1)) : 0;
              const hi = dst.isSigned ? (1 << (dst.elemBits - 1)) - 1 : (1 << dst.elemBits) - 1;
              const tmp = this.allocI32();
              this.h.localTee(tmp);
              this.h.i32Const(lo); this.h.emit(OP_I32_LT_S);
              this.h.emit(OP_IF, VAL_I32); this.h.i32Const(lo);
              this.h.emit(OP_ELSE);
              this.h.localGet(tmp); this.h.i32Const(hi); this.h.emit(OP_I32_GT_S);
              this.h.emit(OP_IF, VAL_I32); this.h.i32Const(hi);
              this.h.emit(OP_ELSE); this.h.localGet(tmp);
              this.h.emit(OP_END);
              this.h.emit(OP_END);
            }
          }
        } else if (!src.isFloat && !dst.isFloat) {
          if (src.elemBits === 64 && dst.elemBits < 64) {
            this.h.emit(OP_I32_WRAP_I64);
          } else if (src.elemBits < 64 && dst.elemBits === 64) {
            this.h.emit(src.isSigned ? OP_I64_EXTEND_I32_S : OP_I64_EXTEND_I32_U);
          }
        }
        // Int -> Int: extract_lane_s/u already sign/zero extended into i32, replace_lane truncates cleanly!
        this.h.simdLane(rpOp, dj);
      }
      this.h.localSet(out[dc]!);
    }
    return out;
  }

  /** Emits `v.store(dst, i)` or `v.store.part(dst, i, count)`. Returns true if handled. */
  tryEmitVoidStore(expr: Expr): boolean {
    const mark = this.saveScratch();
    try {
      return this.tryEmitVoidStoreInner(expr);
    } finally {
      this.restoreScratch(mark);
    }
  }

  private tryEmitVoidStoreInner(expr: Expr): boolean {
    if (expr.kind !== "call" || expr.callee.kind !== "prop" || expr.namedArgs.length > 0) return false;
    const p = expr.callee.prop;
    if (p === "store" && expr.args.length === 2) {
      const rt = this.inferType(expr.callee.object);
      const vi = rt ? getSimdVectorInfo(rt) : undefined;
      if (!vi) return false;
      const vec = this.emitSimdToLocals(expr.callee.object, vi.name);
      const { dpLocal, lenLocal } = this.h.emitBufPtrLen(expr.args[0]!);
      const idxArg = expr.args[1]!;
      const constIdx =
        idxArg.kind === "int" && Number.isInteger(idxArg.value) && idxArg.value >= 0 && idxArg.value <= 0x10000000 ? idxArg.value : -1;
      if (constIdx >= 0) {
        this.h.i32Const(constIdx + vi.lanes);
        this.h.localGet(lenLocal);
        this.h.emit(OP_I32_GT_S);
        this.h.emit(OP_IF, BLOCK_VOID); this.h.emit(OP_UNREACHABLE); this.h.emit(OP_END);
        const byteOff = constIdx * vi.elemBytes;
        for (let c = 0; c < vi.k128; c++) {
          this.h.localGet(dpLocal); this.h.localGet(vec[c]!); this.h.v128Store(byteOff + c * 16);
        }
        return true;
      }
      const idxL = this.allocI32();
      this.h.emitExprAsI32(idxArg);
      this.h.localSet(idxL);
      this.h.localGet(idxL); this.h.i32Const(0); this.h.emit(OP_I32_LT_S);
      this.h.localGet(idxL); this.h.i32Const(vi.lanes); this.h.emit(OP_I32_ADD); this.h.localGet(lenLocal); this.h.emit(OP_I32_GT_S);
      this.h.emit(OP_I32_OR);
      this.h.emit(OP_IF, BLOCK_VOID); this.h.emit(OP_UNREACHABLE); this.h.emit(OP_END);
      const sh = vi.elemBytes === 1 ? 0 : vi.elemBytes === 2 ? 1 : vi.elemBytes === 4 ? 2 : 3;
      if (vi.k128 === 1) {
        this.h.localGet(dpLocal); this.h.localGet(idxL);
        if (sh > 0) { this.h.i32Const(sh); this.h.emit(OP_I32_SHL); }
        this.h.emit(OP_I32_ADD);
        this.h.localGet(vec[0]!);
        this.h.v128Store(0);
        return true;
      }
      const pL = this.allocI32();
      this.h.localGet(dpLocal); this.h.localGet(idxL);
      if (sh > 0) { this.h.i32Const(sh); this.h.emit(OP_I32_SHL); }
      this.h.emit(OP_I32_ADD); this.h.localSet(pL);
      for (let c = 0; c < vi.k128; c++) {
        this.h.localGet(pL); this.h.localGet(vec[c]!); this.h.v128Store(c * 16);
      }
      return true;
    }
    if (p === "part" && expr.callee.object.kind === "prop" && expr.callee.object.prop === "store" && expr.args.length === 3) {
      const rt = this.inferType(expr.callee.object.object);
      const vi = rt ? getSimdVectorInfo(rt) : undefined;
      if (!vi) return false;
      const vec = this.emitSimdToLocals(expr.callee.object.object, vi.name);
      const { dpLocal, lenLocal } = this.h.emitBufPtrLen(expr.args[0]!);
      const idxL = this.allocI32();
      const cntL = this.allocI32();
      this.h.emitExprAsI32(expr.args[1]!); this.h.localSet(idxL);
      this.h.emitExprAsI32(expr.args[2]!); this.h.localSet(cntL);
      this.h.localGet(idxL); this.h.i32Const(0); this.h.emit(OP_I32_GE_S);
      this.h.localGet(idxL); this.h.localGet(lenLocal); this.h.emit(OP_I32_LT_S); this.h.emit(OP_I32_AND);
      this.h.localGet(cntL); this.h.i32Const(0); this.h.emit(OP_I32_GT_S); this.h.emit(OP_I32_AND);
      this.h.emit(OP_IF, BLOCK_VOID);
      const scr = this.h.emitAllocScratch(64);
      for (let c = 0; c < vi.k128; c++) { this.h.localGet(scr); this.h.localGet(vec[c]!); this.h.v128Store(c * 16); }
      this.h.localGet(cntL); this.h.i32Const(vi.lanes); this.h.emit(OP_I32_GT_S);
      this.h.emit(OP_IF, BLOCK_VOID); this.h.i32Const(vi.lanes); this.h.localSet(cntL); this.h.emit(OP_END);
      const remL = this.allocI32();
      this.h.localGet(lenLocal); this.h.localGet(idxL); this.h.emit(OP_I32_SUB); this.h.localSet(remL);
      this.h.localGet(cntL); this.h.localGet(remL); this.h.emit(OP_I32_GT_S);
      this.h.emit(OP_IF, BLOCK_VOID); this.h.localGet(remL); this.h.localSet(cntL); this.h.emit(OP_END);
      const sh = vi.elemBytes === 1 ? 0 : vi.elemBytes === 2 ? 1 : vi.elemBytes === 4 ? 2 : 3;
      this.h.localGet(dpLocal); this.h.localGet(idxL);
      if (sh > 0) { this.h.i32Const(sh); this.h.emit(OP_I32_SHL); }
      this.h.emit(OP_I32_ADD);
      this.h.localGet(scr);
      this.h.localGet(cntL);
      if (sh > 0) { this.h.i32Const(sh); this.h.emit(OP_I32_SHL); }
      this.h.emit(OP_PREFIX_MISC, OP_MEM_COPY_SUB, 0x00, 0x00);
      this.h.emit(OP_END);
      return true;
    }
    return false;
  }

  /** Emits mask bitmask as `i64` on the WASM stack. */
  private emitMaskBitmaskI64(chunks: number[], mi: SimdMaskInfo): void {
    const bmOp = maskBitmaskOp(mi.defaultElemBits);
    if (mi.k128 === 1) {
      this.h.localGet(chunks[0]!);
      this.h.simd(bmOp);
      this.h.emit(OP_I64_EXTEND_I32_U);
      return;
    }
    if (mi.k128 === 2) {
      // boolx32: bm0 | (bm1 << 16) as unsigned 32-bit -> i64
      this.h.localGet(chunks[0]!); this.h.simd(bmOp);
      this.h.localGet(chunks[1]!); this.h.simd(bmOp); this.h.i32Const(16); this.h.emit(OP_I32_SHL);
      this.h.emit(OP_I32_OR);
      this.h.emit(OP_I64_EXTEND_I32_U);
      return;
    }
    // boolx64: lo32 | (hi32 << 32)
    this.h.localGet(chunks[0]!); this.h.simd(bmOp);
    this.h.localGet(chunks[1]!); this.h.simd(bmOp); this.h.i32Const(16); this.h.emit(OP_I32_SHL);
    this.h.emit(OP_I32_OR); this.h.emit(OP_I64_EXTEND_I32_U);
    this.h.localGet(chunks[2]!); this.h.simd(bmOp);
    this.h.localGet(chunks[3]!); this.h.simd(bmOp); this.h.i32Const(16); this.h.emit(OP_I32_SHL);
    this.h.emit(OP_I32_OR); this.h.emit(OP_I64_EXTEND_I32_U);
    this.h.i64Const(32n); this.h.emit(OP_I64_SHL);
    this.h.emit(OP_I64_OR);
  }

  /** Emits `i32` (0/1) bool on WASM stack for `m.any()`, `m.all()`, `m.none()`, `m[k]`. */
  tryEmitScalarBool(expr: Expr): boolean {
    const mark = this.saveScratch();
    try {
      return this.tryEmitScalarBoolInner(expr);
    } finally {
      this.restoreScratch(mark);
    }
  }

  private tryEmitScalarBoolInner(expr: Expr): boolean {
    if (expr.kind === "index" && expr.index.kind !== "range") {
      const ot = this.inferType(expr.object);
      const mi = ot ? getSimdMaskInfo(ot) : undefined;
      if (!mi) return false;
      const chunks = this.emitSimdToLocals(expr.object, mi.name);
      this.emitMaskBitmaskI64(chunks, mi);
      this.h.emitExprAsI32(expr.index);
      this.h.i32Const(mi.lanes - 1); this.h.emit(OP_I32_AND);
      this.h.emit(OP_I64_EXTEND_I32_U);
      this.h.emit(0x88); // i64.shr_u
      this.h.emit(OP_I32_WRAP_I64);
      this.h.i32Const(1); this.h.emit(OP_I32_AND);
      return true;
    }
    if (expr.kind === "call" && expr.callee.kind === "prop" && expr.args.length === 0 && expr.namedArgs.length === 0) {
      const ot = this.inferType(expr.callee.object);
      const mi = ot ? getSimdMaskInfo(ot) : undefined;
      if (!mi) return false;
      const p = expr.callee.prop;
      if (p !== "any" && p !== "all" && p !== "none") return false;
      const chunks = this.emitSimdToLocals(expr.callee.object, mi.name);
      this.emitMaskBitmaskI64(chunks, mi);
      if (p === "any") { this.h.i64Const(0n); this.h.emit(OP_I64_NE); return true; }
      if (p === "none") { this.h.emit(OP_I64_EQZ); return true; }
      // all: bm == fullMask
      const fullMask = mi.lanes === 64 ? -1n : (1n << BigInt(mi.lanes)) - 1n;
      this.h.i64Const(fullMask);
      this.h.emit(OP_I64_EQ);
      return true;
    }
    return false;
  }

  /** Emits `i32` directly on WASM stack for <=32-bit integer SIMD lane extract `v[k]` (zero f64 roundtrip). */
  tryEmitScalarI32(expr: Expr): boolean {
    const mark = this.saveScratch();
    try {
      return this.tryEmitScalarI32Inner(expr);
    } finally {
      this.restoreScratch(mark);
    }
  }

  private tryEmitScalarI32Inner(expr: Expr): boolean {
    if (expr.kind === "index" && expr.index.kind !== "range") {
      const ot = this.inferType(expr.object);
      const vi = ot ? getSimdVectorInfo(ot) : undefined;
      if (!vi || vi.isFloat || vi.elemBits > 32) return false;
      const chunks = this.emitSimdToLocals(expr.object, vi.name);
      if (expr.index.kind === "int" && Number.isInteger(expr.index.value) && expr.index.value >= 0 && expr.index.value < vi.lanes) {
        const k = expr.index.value;
        const c = Math.floor(k / vi.lanesPer128);
        const j = k % vi.lanesPer128;
        this.h.localGet(chunks[c]!);
        this.h.simdLane(extractOp(vi), j);
        return true;
      }
      const scr = this.h.emitAllocScratch(64);
      for (let c = 0; c < vi.k128; c++) { this.h.localGet(scr); this.h.localGet(chunks[c]!); this.h.v128Store(c * 16); }
      const kL = this.allocI32();
      this.h.emitExprAsI32(expr.index);
      this.h.i32Const(vi.lanes - 1); this.h.emit(OP_I32_AND);
      this.h.localSet(kL);
      const sh = vi.elemBytes === 1 ? 0 : vi.elemBytes === 2 ? 1 : 2;
      this.h.localGet(scr); this.h.localGet(kL);
      if (sh > 0) { this.h.i32Const(sh); this.h.emit(OP_I32_SHL); }
      this.h.emit(OP_I32_ADD);
      if (vi.elem === "u8") this.h.emit(OP_I32_LOAD8_U, 0x00, 0x00);
      else if (vi.elem === "i8") this.h.emit(OP_I32_LOAD8_S, 0x00, 0x00);
      else if (vi.elem === "u16") this.h.emit(OP_I32_LOAD16_U, 0x00, 0x00);
      else if (vi.elem === "i16") this.h.emit(OP_I32_LOAD16_S, 0x00, 0x00);
      else this.h.emit(OP_I32_LOAD, 0x00, 0x00);
      return true;
    }
    return false;
  }

  /** Emits `i64` on WASM stack for `.count()`, `.bitmask()`, `.first()`, int `v.sum()`, or <=32b int `v[k]`. */
  tryEmitScalarI64(expr: Expr): boolean {
    const mark = this.saveScratch();
    try {
      return this.tryEmitScalarI64Inner(expr);
    } finally {
      this.restoreScratch(mark);
    }
  }

  private tryEmitScalarI64Inner(expr: Expr): boolean {
    if (expr.kind === "index" && expr.index.kind !== "range") {
      const ot = this.inferType(expr.object);
      const vi = ot ? getSimdVectorInfo(ot) : undefined;
      if (!vi || vi.isFloat || vi.elemBits > 32) return false;
      if (this.tryEmitScalarI32(expr)) {
        this.h.emit(vi.isSigned ? OP_I64_EXTEND_I32_S : OP_I64_EXTEND_I32_U);
        return true;
      }
    }
    if (expr.kind === "call" && expr.callee.kind === "prop" && expr.args.length === 0 && expr.namedArgs.length === 0) {
      const ot = this.inferType(expr.callee.object);
      if (!ot) return false;
      const p = expr.callee.prop;
      const mi = getSimdMaskInfo(ot);
      if (mi) {
        if (p === "bitmask") {
          const chunks = this.emitSimdToLocals(expr.callee.object, mi.name);
          this.emitMaskBitmaskI64(chunks, mi);
          return true;
        }
        if (p === "count") {
          const chunks = this.emitSimdToLocals(expr.callee.object, mi.name);
          this.emitMaskBitmaskI64(chunks, mi);
          this.h.emit(OP_I64_POPCNT);
          return true;
        }
        if (p === "first") {
          const chunks = this.emitSimdToLocals(expr.callee.object, mi.name);
          const bmL = this.allocI64();
          this.emitMaskBitmaskI64(chunks, mi);
          this.h.localTee(bmL);
          this.h.emit(OP_I64_EQZ);
          this.h.emit(OP_IF, VAL_I64);
          this.h.i64Const(-1n);
          this.h.emit(OP_ELSE);
          this.h.localGet(bmL);
          this.h.emit(OP_I64_CTZ);
          this.h.emit(OP_END);
          return true;
        }
      }
      const vi = getSimdVectorInfo(ot);
      if (vi && !vi.isFloat && p === "sum") {
        const chunks = this.emitSimdToLocals(expr.callee.object, vi.name);
        const exOp = extractOp(vi);
        const ext = vi.isSigned ? OP_I64_EXTEND_I32_S : OP_I64_EXTEND_I32_U;
        this.h.i64Const(0n);
        for (let c = 0; c < vi.k128; c++) {
          for (let j = 0; j < vi.lanesPer128; j++) {
            this.h.localGet(chunks[c]!);
            this.h.simdLane(exOp, j);
            if (vi.elemBits === 64) this.h.emit(OP_I64_ADD);
            else this.h.emit(ext, OP_I64_ADD);
          }
        }
        return true;
      }
    }
    return false;
  }

  /** Emits `f64` on WASM stack for any numeric SIMD query (`v[k]`, `v.sum()`, `v.min()`, `v.max()`, `m.count()`, `m.bitmask()`, `m.first()`). */
  tryEmitScalarF64(expr: Expr): boolean {
    const mark = this.saveScratch();
    try {
      return this.tryEmitScalarF64Inner(expr);
    } finally {
      this.restoreScratch(mark);
    }
  }

  private tryEmitScalarF64Inner(expr: Expr): boolean {
    if (expr.kind === "index" && expr.index.kind !== "range") {
      const ot = this.inferType(expr.object);
      const vi = ot ? getSimdVectorInfo(ot) : undefined;
      if (!vi) return false;
      if (
        (vi.name === "u64x2" || vi.name === "i64x2") &&
        expr.index.kind === "int" &&
        expr.index.value === 0 &&
        this.hasScalarLane0(expr.object)
      ) {
        this.emitLane0I64(expr.object, vi);
        this.h.emit(vi.isSigned ? OP_F64_CONVERT_I64_S : OP_F64_CONVERT_I64_U);
        return true;
      }
      const chunks = this.emitSimdToLocals(expr.object, vi.name);
      if (expr.index.kind === "int" && Number.isInteger(expr.index.value) && expr.index.value >= 0 && expr.index.value < vi.lanes) {
        const k = expr.index.value;
        const c = Math.floor(k / vi.lanesPer128);
        const j = k % vi.lanesPer128;
        this.h.localGet(chunks[c]!);
        this.h.simdLane(extractOp(vi), j);
        if (vi.elem === "f32") this.h.emit(OP_F64_PROMOTE_F32);
        else if (!vi.isFloat) {
          if (vi.elemBits === 64) this.h.emit(vi.isSigned ? OP_F64_CONVERT_I64_S : OP_F64_CONVERT_I64_U);
          else this.h.emit(vi.isSigned ? OP_F64_CONVERT_I32_S : OP_F64_CONVERT_I32_U);
        }
        return true;
      }
      // Dynamic lane extract via scratch
      const scr = this.h.emitAllocScratch(64);
      for (let c = 0; c < vi.k128; c++) { this.h.localGet(scr); this.h.localGet(chunks[c]!); this.h.v128Store(c * 16); }
      const kL = this.allocI32();
      this.h.emitExprAsI32(expr.index);
      this.h.i32Const(vi.lanes - 1); this.h.emit(OP_I32_AND);
      this.h.localSet(kL);
      const sh = vi.elemBytes === 1 ? 0 : vi.elemBytes === 2 ? 1 : vi.elemBytes === 4 ? 2 : 3;
      this.h.localGet(scr); this.h.localGet(kL);
      if (sh > 0) { this.h.i32Const(sh); this.h.emit(OP_I32_SHL); }
      this.h.emit(OP_I32_ADD);
      if (vi.elem === "f64") { this.h.emit(OP_F64_LOAD, 0x00, 0x00); }
      else if (vi.elem === "f32") { this.h.emit(OP_F32_LOAD, 0x00, 0x00, OP_F64_PROMOTE_F32); }
      else if (vi.elem === "u8") { this.h.emit(OP_I32_LOAD8_U, 0x00, 0x00, OP_F64_CONVERT_I32_U); }
      else if (vi.elem === "i8") { this.h.emit(OP_I32_LOAD8_S, 0x00, 0x00, OP_F64_CONVERT_I32_S); }
      else if (vi.elem === "u16") { this.h.emit(OP_I32_LOAD16_U, 0x00, 0x00, OP_F64_CONVERT_I32_U); }
      else if (vi.elem === "i16") { this.h.emit(OP_I32_LOAD16_S, 0x00, 0x00, OP_F64_CONVERT_I32_S); }
      else if (vi.elem === "u32") { this.h.emit(OP_I32_LOAD, 0x00, 0x00, OP_F64_CONVERT_I32_U); }
      else if (vi.elem === "u64") { this.h.emit(OP_I64_LOAD, 0x00, 0x00, OP_F64_CONVERT_I64_U); }
      else if (vi.elem === "i64") { this.h.emit(OP_I64_LOAD, 0x00, 0x00, OP_F64_CONVERT_I64_S); }
      else { this.h.emit(OP_I32_LOAD, 0x00, 0x00, OP_F64_CONVERT_I32_S); }
      return true;
    }
    if (expr.kind === "call" && expr.callee.kind === "prop" && expr.args.length === 0 && expr.namedArgs.length === 0) {
      const ot = this.inferType(expr.callee.object);
      if (!ot) return false;
      const p = expr.callee.prop;
      const mi = getSimdMaskInfo(ot);
      if (mi && (p === "count" || p === "bitmask" || p === "first")) {
        this.tryEmitScalarI64(expr);
        this.h.emit(p === "bitmask" ? OP_F64_CONVERT_I64_U : OP_F64_CONVERT_I64_S);
        return true;
      }
      const vi = getSimdVectorInfo(ot);
      if (vi) {
        if (p === "sum") {
          if (!vi.isFloat) {
            this.tryEmitScalarI64(expr);
            this.h.emit(vi.elem === "u64" ? OP_F64_CONVERT_I64_U : OP_F64_CONVERT_I64_S);
            return true;
          }
          const chunks = this.emitSimdToLocals(expr.callee.object, vi.name);
          const exOp = extractOp(vi);
          let first = true;
          for (let c = 0; c < vi.k128; c++) {
            for (let j = 0; j < vi.lanesPer128; j++) {
              this.h.localGet(chunks[c]!);
              this.h.simdLane(exOp, j);
              if (vi.elem === "f32") this.h.emit(OP_F64_PROMOTE_F32);
              if (!first) this.h.emit(OP_F64_ADD);
              first = false;
            }
          }
          return true;
        }
        if (p === "min" || p === "max") {
          const chunks = this.emitSimdToLocals(expr.callee.object, vi.name);
          const isMax = p === "max";
          const exOp = extractOp(vi);
          if (!vi.isFloat && vi.elemBits === 64) {
            const accI = this.allocI64();
            const curI = this.allocI64();
            const cmpOp = vi.isSigned ? (isMax ? OP_I64_GT_S : OP_I64_LT_S) : (isMax ? OP_I64_GT_U : OP_I64_LT_U);
            let first = true;
            for (let c = 0; c < vi.k128; c++) {
              for (let j = 0; j < vi.lanesPer128; j++) {
                this.h.localGet(chunks[c]!);
                this.h.simdLane(exOp, j);
                if (first) {
                  this.h.localSet(accI);
                  first = false;
                } else {
                  this.h.localSet(curI);
                  this.h.localGet(curI);
                  this.h.localGet(accI);
                  this.h.localGet(curI);
                  this.h.localGet(accI);
                  this.h.emit(cmpOp, OP_SELECT);
                  this.h.localSet(accI);
                }
              }
            }
            this.h.localGet(accI);
            this.h.emit(vi.isSigned ? OP_F64_CONVERT_I64_S : OP_F64_CONVERT_I64_U);
            return true;
          }
          const accF = this.allocF64();
          const curF = this.allocF64();
          let first = true;
          for (let c = 0; c < vi.k128; c++) {
            for (let j = 0; j < vi.lanesPer128; j++) {
              this.h.localGet(chunks[c]!);
              this.h.simdLane(exOp, j);
              if (vi.elem === "f32") this.h.emit(OP_F64_PROMOTE_F32);
              else if (!vi.isFloat) this.h.emit(vi.isSigned ? OP_F64_CONVERT_I32_S : OP_F64_CONVERT_I32_U);
              if (first) {
                this.h.localSet(accF);
                first = false;
              } else {
                this.h.localSet(curF);
                // Canonical pmin/pmax: isMax ? (acc < cur ? cur : acc) : (cur < acc ? cur : acc)
                this.h.localGet(curF);
                this.h.localGet(accF);
                if (isMax) { this.h.localGet(accF); this.h.localGet(curF); }
                else { this.h.localGet(curF); this.h.localGet(accF); }
                this.h.emit(OP_F64_LT, OP_SELECT);
                this.h.localSet(accF);
              }
            }
          }
          this.h.localGet(accF);
          return true;
        }
      }
    }
    return false;
  }
}
