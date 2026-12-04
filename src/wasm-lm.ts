/**
 * Pure WebAssembly Linear-Memory Runtime (`src/wasm-lm.ts`)
 *
 * Implements contiguous typed arrays (`i8..f64`, `bool`, `Struct[]`/`VAL`),
 * `bytes.builder()`, `str.builder()`, nominal packed `struct`s, and `Cursor(input)`
 * directly inside WASM linear memory with ZERO JS host calls on hot loops.
 *
 * Object pointer tagging:
 *   All linear-memory pointers have bit 30 set (`ptr | 0x40000000`).
 *   Normal JS host handles are small positive integers (< 0x40000000).
 *
 * Linear-memory header layouts (all 8-byte aligned):
 *   kind = 1 (TypedBuf, 20 bytes):
 *     [+0]  i32 kind = 1
 *     [+4]  i32 len
 *     [+8]  i32 cap      (0 for zero-copy slice -> triggers copy-on-grow if pushed)
 *     [+12] i32 elemKind (0=u8,1=i8,2=u16,3=i16,4=u32,5=i32,6=u64,7=i64,8=f32,9=f64,10=bool,11=val)
 *     [+16] i32 dataPtr
 *   kind = 2 (StrBuilder, 20 bytes):
 *     [+0]  i32 kind = 2
 *     [+4]  i32 len
 *     [+8]  i32 cap
 *     [+12] i32 dataPtr
 *     [+16] i32 reserved
 *   kind = 3 (Cursor, 20 bytes):
 *     [+0]  i32 kind = 3
 *     [+4]  i32 pos
 *     [+8]  i32 len
 *     [+12] i32 dataPtr
 *     [+16] i32 reserved
 *   kind = 4 (Struct, 12 + nfields*4 bytes):
 *     [+0]  i32 kind = 4
 *     [+4]  i32 structId
 *     [+8]  i32 nfields
 *     [+12 + i*4] i32 field_i handle
 */

export const LM_TAG = 0x40000000;
export const LM_PTR_MASK = 0x3fffffff;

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
const OP_I32_LE_U = 0x4d;
const OP_I32_GE_S = 0x4e;
const OP_I32_GE_U = 0x4f;

const OP_I32_ADD = 0x6a;
const OP_I32_SUB = 0x6b;
const OP_I32_MUL = 0x6c;
const OP_I32_DIV_U = 0x6e;
const OP_I32_REM_U = 0x70;
const OP_I32_AND = 0x71;
const OP_I32_OR = 0x72;
const OP_I32_XOR = 0x73;
const OP_I32_SHL = 0x74;
const OP_I32_SHR_S = 0x75;
const OP_I32_SHR_U = 0x76;
const OP_I32_ROTL = 0x77;

const OP_I64_EQZ = 0x50;
const OP_I64_ADD = 0x7c;
const OP_I64_SUB = 0x7d;
const OP_I64_MUL = 0x7e;
const OP_I64_AND = 0x83;
const OP_I64_OR = 0x84;
const OP_I64_XOR = 0x85;
const OP_I64_SHL = 0x86;
const OP_I64_SHR_U = 0x88;
const OP_I64_ROTL = 0x89;

const OP_F64_EQ = 0x61;
const OP_F64_NE = 0x62;
const OP_F64_LT = 0x63;
const OP_F64_GT = 0x64;
const OP_F64_LE = 0x65;
const OP_F64_NEG = 0x9a;
const OP_F64_ADD = 0xa0;
const OP_F64_DIV = 0xa3;

const OP_I32_WRAP_I64 = 0xa7;
const OP_I32_TRUNC_F64_S = 0xaa;
const OP_I64_EXTEND_I32_U = 0xad;
const OP_I64_TRUNC_F64_S = 0xb0;
const OP_F32_DEMOTE_F64 = 0xb6;
const OP_F64_CONVERT_I32_S = 0xb7;
const OP_F64_CONVERT_I32_U = 0xb8;
const OP_F64_CONVERT_I64_S = 0xb9;
const OP_F64_CONVERT_I64_U = 0xba;
const OP_F64_PROMOTE_F32 = 0xbb;
const OP_I32_REINTERPRET_F32 = 0xbc;

const _lmF64Buf = new ArrayBuffer(8);
const _lmF64View = new DataView(_lmF64Buf);
const _lmF64U8 = new Uint8Array(_lmF64Buf);

const _lmScratchCode = new Uint8Array(8192);
const _lmScratchLoc = new Uint8Array(256);

class MiniWasm {
  private buf: Uint8Array = _lmScratchCode;
  private len = 0;
  private paramCount: number;
  private locals: number[] = [];

  constructor(paramCount: number) {
    this.paramCount = paramCount;
  }

  private ensure(extra: number): void {
    const need = this.len + extra;
    if (need <= this.buf.length) return;
    let cap = this.buf.length << 1;
    while (cap < need) cap <<= 1;
    const next = new Uint8Array(cap);
    next.set(this.buf.subarray(0, this.len));
    this.buf = next;
  }

  private pushUleb(n: number): void {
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

  private pushSleb32(n: number): void {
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

  allocI32(): number {
    const idx = this.paramCount + this.locals.length;
    this.locals.push(VAL_I32);
    return idx;
  }

  allocI64(): number {
    const idx = this.paramCount + this.locals.length;
    this.locals.push(VAL_I64);
    return idx;
  }

  allocF64(): number {
    const idx = this.paramCount + this.locals.length;
    this.locals.push(VAL_F64);
    return idx;
  }

  allocV128(): number {
    const idx = this.paramCount + this.locals.length;
    this.locals.push(VAL_V128);
    return idx;
  }

  e(b0: number, b1?: number, b2?: number, b3?: number, ...rest: number[]): void {
    if (b1 === undefined) {
      if (this.len >= this.buf.length) this.ensure(1);
      this.buf[this.len++] = b0;
      return;
    }
    if (b2 === undefined) {
      this.ensure(2);
      this.buf[this.len++] = b0;
      this.buf[this.len++] = b1;
      return;
    }
    if (b3 === undefined) {
      this.ensure(3);
      this.buf[this.len++] = b0;
      this.buf[this.len++] = b1;
      this.buf[this.len++] = b2;
      return;
    }
    this.ensure(4 + rest.length);
    this.buf[this.len++] = b0;
    this.buf[this.len++] = b1;
    this.buf[this.len++] = b2;
    this.buf[this.len++] = b3;
    for (let i = 0; i < rest.length; i++) this.buf[this.len++] = rest[i]!;
  }

  private opUleb(op: number, n: number): void {
    this.ensure(6);
    this.buf[this.len++] = op;
    this.pushUleb(n);
  }

  private memOp(op: number, off: number): void {
    this.ensure(7);
    this.buf[this.len++] = op;
    this.buf[this.len++] = 0x00;
    this.pushUleb(off);
  }

  i32(n: number): void { this.ensure(6); this.buf[this.len++] = OP_I32_CONST; this.pushSleb32(n); }
  i64(val: bigint): void {
    let v = BigInt.asIntN(64, val);
    this.ensure(11);
    this.buf[this.len++] = OP_I64_CONST;
    while (true) {
      const b = Number(v & 0x7fn);
      v >>= 7n;
      if ((v === 0n && (b & 0x40) === 0) || (v === -1n && (b & 0x40) !== 0)) {
        this.buf[this.len++] = b;
        return;
      }
      this.buf[this.len++] = b | 0x80;
    }
  }
  f64(n: number): void { this.ensure(9); this.buf[this.len++] = OP_F64_CONST; _lmF64View.setFloat64(0, n, true); this.buf.set(_lmF64U8, this.len); this.len += 8; }
  get(l: number): void { this.opUleb(OP_LOCAL_GET, l); }
  set(l: number): void { this.opUleb(OP_LOCAL_SET, l); }
  tee(l: number): void { this.opUleb(OP_LOCAL_TEE, l); }
  gget(g: number): void { this.opUleb(OP_GLOBAL_GET, g); }
  gset(g: number): void { this.opUleb(OP_GLOBAL_SET, g); }
  call(fn: number): void { this.opUleb(OP_CALL, fn); }
  load32(off = 0): void { this.memOp(OP_I32_LOAD, off); }
  store32(off = 0): void { this.memOp(OP_I32_STORE, off); }
  load8u(off = 0): void { this.memOp(OP_I32_LOAD8_U, off); }
  load8s(off = 0): void { this.memOp(OP_I32_LOAD8_S, off); }
  store8(off = 0): void { this.memOp(OP_I32_STORE8, off); }
  load16u(off = 0): void { this.memOp(OP_I32_LOAD16_U, off); }
  load16s(off = 0): void { this.memOp(OP_I32_LOAD16_S, off); }
  store16(off = 0): void { this.memOp(OP_I32_STORE16, off); }
  load64(off = 0): void { this.memOp(OP_I64_LOAD, off); }
  store64(off = 0): void { this.memOp(OP_I64_STORE, off); }
  loadF32(off = 0): void { this.memOp(OP_F32_LOAD, off); }
  storeF32(off = 0): void { this.memOp(OP_F32_STORE, off); }
  loadF64(off = 0): void { this.memOp(OP_F64_LOAD, off); }
  storeF64(off = 0): void { this.memOp(OP_F64_STORE, off); }
  memFill(): void { this.e(0xfc, 0x0b, 0x00); }
  memCopy(): void { this.e(0xfc, 0x0a, 0x00, 0x00); }
  v128Load(off = 0): void { this.ensure(8); this.buf[this.len++] = 0xfd; this.buf[this.len++] = 0x00; this.buf[this.len++] = 0x00; this.pushUleb(off); }
  v128Store(off = 0): void { this.ensure(8); this.buf[this.len++] = 0xfd; this.buf[this.len++] = 0x0b; this.buf[this.len++] = 0x00; this.pushUleb(off); }
  v128ConstZero(): void { this.ensure(18); this.buf[this.len++] = 0xfd; this.buf[this.len++] = 0x0c; this.buf.fill(0, this.len, this.len + 16); this.len += 16; }
  v128ConstBytes(bytes16: number[]): void { this.ensure(18); this.buf[this.len++] = 0xfd; this.buf[this.len++] = 0x0c; for (let i = 0; i < 16; i++) this.buf[this.len++] = bytes16[i]!; }
  i8x16Shuffle(lanes: number[]): void { this.ensure(18); this.buf[this.len++] = 0xfd; this.buf[this.len++] = 0x0d; for (let i = 0; i < 16; i++) this.buf[this.len++] = lanes[i]!; }
  i8x16Swizzle(): void { this.e(0xfd, 0x0e); }
  i8x16Splat(): void { this.e(0xfd, 0x0f); }
  i16x8Splat(): void { this.e(0xfd, 0x10); }
  i32x4Splat(): void { this.e(0xfd, 0x11); }
  i64x2Splat(): void { this.e(0xfd, 0x12); }
  f64x2Splat(): void { this.e(0xfd, 0x14); }
  i8x16ExtractU(lane: number): void { this.e(0xfd, 0x16, lane); }
  i32x4Extract(lane: number): void { this.e(0xfd, 0x1b, lane); }
  i64x2Extract(lane: number): void { this.e(0xfd, 0x1d, lane); }
  f64x2Extract(lane: number): void { this.e(0xfd, 0x21, lane); }
  i8x16Eq(): void { this.e(0xfd, 0x23); }
  i8x16Ne(): void { this.e(0xfd, 0x24); }
  i8x16LtU(): void { this.e(0xfd, 0x26); }
  v128Not(): void { this.e(0xfd, 0x4d); }
  v128And(): void { this.e(0xfd, 0x4e); }
  v128Or(): void { this.e(0xfd, 0x50); }
  v128Xor(): void { this.e(0xfd, 0x51); }
  v128Bitselect(): void { this.e(0xfd, 0x52); }
  v128AnyTrue(): void { this.e(0xfd, 0x53); }
  i8x16Popcnt(): void { this.e(0xfd, 0x62); }
  i8x16AllTrue(): void { this.e(0xfd, 0x63); }
  i8x16Bitmask(): void { this.e(0xfd, 0x64); }
  i8x16Shl(): void { this.e(0xfd, 0x6b); }
  i8x16ShrU(): void { this.e(0xfd, 0x6d); }
  i8x16Add(): void { this.e(0xfd, 0x6e); }
  i8x16Sub(): void { this.e(0xfd, 0x71); }
  i8x16SubSatU(): void { this.e(0xfd, 0x73); }
  i16x8Shl(): void { this.e(0xfd, 0x8b, 0x01); }
  i16x8ShrU(): void { this.e(0xfd, 0x8d, 0x01); }
  i16x8Add(): void { this.e(0xfd, 0x8e, 0x01); }
  i32x4Shl(): void { this.e(0xfd, 0xab, 0x01); }
  i32x4ShrU(): void { this.e(0xfd, 0xad, 0x01); }
  i8x16MinU(): void { this.e(0xfd, 0x77); }
  i8x16MaxU(): void { this.e(0xfd, 0x79); }
  i16x8ExtaddU8(): void { this.e(0xfd, 0x7d); }
  i32x4ExtaddU16(): void { this.e(0xfd, 0x7f); }
  i32Clz(): void { this.e(0x67); }
  i32Ctz(): void { this.e(0x68); }
  i32Popcnt(): void { this.e(0x69); }
  i32x4Add(): void { this.e(0xfd, 0xae, 0x01); }
  i32x4Mul(): void { this.e(0xfd, 0xb5, 0x01); }
  i32x4MinS(): void { this.e(0xfd, 0xb6, 0x01); }
  i32x4MinU(): void { this.e(0xfd, 0xb7, 0x01); }
  i32x4MaxS(): void { this.e(0xfd, 0xb8, 0x01); }
  i32x4MaxU(): void { this.e(0xfd, 0xb9, 0x01); }
  i64x2ExtendLowI32U(): void { this.e(0xfd, 0xc9, 0x01); }
  i64x2ExtendHighI32U(): void { this.e(0xfd, 0xca, 0x01); }
  i64x2Add(): void { this.e(0xfd, 0xce, 0x01); }
  f64x2Add(): void { this.e(0xfd, 0xf0, 0x01); }
  f64x2Pmin(): void { this.e(0xfd, 0xf6, 0x01); }
  f64x2Pmax(): void { this.e(0xfd, 0xf7, 0x01); }
  f32x4Extract(lane: number): void { this.e(0xfd, 0x1f, lane); }
  f32x4Pmin(): void { this.e(0xfd, 0xea, 0x01); }
  f32x4Pmax(): void { this.e(0xfd, 0xeb, 0x01); }
  f64x2PromoteLowF32x4(): void { this.e(0xfd, 0x5f); }
  i8x16ShuffleHi64(): void { this.e(0xfd, 0x0d, 8, 9, 10, 11, 12, 13, 14, 15, 0, 1, 2, 3, 4, 5, 6, 7); }

  finishInto(out: Uint8Array, outOff: number): number {
    const groups: Array<{ count: number; type: number }> = [];
    for (let i = 0; i < this.locals.length; i++) {
      const ty = this.locals[i]!;
      if (groups.length > 0 && groups[groups.length - 1]!.type === ty) groups[groups.length - 1]!.count++;
      else groups.push({ count: 1, type: ty });
    }
    const locBuf = _lmScratchLoc;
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
    lp = writeUleb(locBuf, lp, groups.length);
    for (let i = 0; i < groups.length; i++) {
      lp = writeUleb(locBuf, lp, groups[i]!.count);
      locBuf[lp++] = groups[i]!.type;
    }
    const bodyLen = lp + this.len + 1;
    let p = writeUleb(out, outOff, bodyLen);
    out.set(locBuf.subarray(0, lp), p);
    p += lp;
    out.set(this.buf.subarray(0, this.len), p);
    p += this.len;
    out[p++] = OP_END;
    return p;
  }
}

export interface LmHostImports {
  null_const: number;
  bool_const: number;
  box_i32: number;
  box_f64: number;
  unbox_f64: number;
  unbox_i32: number;
  is_truthy: number;
  get_index: number;
  list_push: number;
  str_slice3: number;
  str_char_code: number;
  bin_op: number;
  lm_copy_bytes: number;
  lm_str_from_mem: number;
  lm_host_index_set: number;
  lm_read_endian: number;
  lm_host_tbuf_op: number;
}

export interface LmFnTable {
  alloc: number;
  elem_size: number;
  tbuf_new: number;
  tbuf_grow: number;
  tbuf_get_f64: number;
  tbuf_set_f64: number;
  tbuf_get_h: number;
  tbuf_set_h: number;
  tbuf_push_h: number;
  tbuf_push_byte: number;
  tbuf_pop: number;
  tbuf_swap: number;
  tbuf_fill: number;
  tbuf_extend: number;
  tbuf_slice: number;
  bytes_read_endian: number;
  bytes_push_endian: number;
  str_builder_new: number;
  str_builder_push_int: number;
  str_builder_push_hex: number;
  str_builder_str: number;
  cursor_new: number;
  cursor_peek_byte: number;
  cursor_next_byte: number;
  cursor_skip_ws: number;
  cursor_skip_until: number;
  cursor_eat: number;
  cursor_take_until: number;
  cursor_slice: number;
  val_len_fast: number;
  str_byte: number;
  str_eq: number;
  tbuf_sum_f64: number;
  tbuf_consume: number;
  tbuf_avg_h: number;
  tbuf_minmax_h: number;
  bytes_count: number;
  bytes_find_byte: number;
  bytes_eq: number;
  bytes_xor: number;
  bytes_find_last: number;
  bytes_cmp: number;
  bytes_starts: number;
  bytes_ends: number;
  bytes_utf8_valid: number;
  bytes_find_any: number;
  bytes_hex_encode: number;
  bytes_hex_decode: number;
  bytes_base64_encode: number;
  bytes_base64_decode: number;
  cursor_take_digits: number;
  cursor_take_ident: number;
  scan_set_first: number;
  cursor_take_until_any: number;
  cursor_skip_while_in: number;
  str_case: number;
  str_trim: number;
  str_is_ascii: number;
  str_is_blank: number;
  str_eq_nocase: number;
  bytes_find_bytes: number;
  str_replace_1b: number;
  str_is_int: number;
  str_uri_encode: number;
  str_uri_decode: number;
  bitset_new: number;
  bitset_set: number;
  bitset_clear: number;
  bitset_test: number;
  bitset_count: number;
  bitset_first_one: number;
  bitset_first_zero: number;
  bitset_binop: number;
  bytes_xxhash32: number;
  str_strip: number;
  str_before_after: number;
  bytes_xxhash64: number;
  bytes_crc32_s4: number;
  tbuf_bsearch: number;
  tbuf_heap_push: number;
  tbuf_heap_pop: number;
  lm_reverse: number;
  str_parse_dec: number;
  str_parse_hex: number;
  bytes_write_endian: number;
  bytes_align: number;
  bytes_utf8_at: number;
  bytes_utf8_len: number;
  tbuf_resize: number;
}

export interface LmCompiled {
  fns: LmFnTable;
  typeIds: number[];
  bodies: Uint8Array[];
}

export function buildLmRuntime(
  startFuncIdx: number,
  heapPtrGlobalIdx: number,
  getType: (params: number[], results: number[]) => number,
  imp: LmHostImports,
): LmCompiled {
  let nextIdx = startFuncIdx;
  const fns: LmFnTable = {
    alloc: nextIdx++,
    elem_size: nextIdx++,
    tbuf_new: nextIdx++,
    tbuf_grow: nextIdx++,
    tbuf_get_f64: nextIdx++,
    tbuf_set_f64: nextIdx++,
    tbuf_get_h: nextIdx++,
    tbuf_set_h: nextIdx++,
    tbuf_push_h: nextIdx++,
    tbuf_push_byte: nextIdx++,
    tbuf_pop: nextIdx++,
    tbuf_swap: nextIdx++,
    tbuf_fill: nextIdx++,
    tbuf_extend: nextIdx++,
    tbuf_slice: nextIdx++,
    bytes_read_endian: nextIdx++,
    bytes_push_endian: nextIdx++,
    str_builder_new: nextIdx++,
    str_builder_push_int: nextIdx++,
    str_builder_push_hex: nextIdx++,
    str_builder_str: nextIdx++,
    cursor_new: nextIdx++,
    cursor_peek_byte: nextIdx++,
    cursor_next_byte: nextIdx++,
    cursor_skip_ws: nextIdx++,
    cursor_skip_until: nextIdx++,
    cursor_eat: nextIdx++,
    cursor_take_until: nextIdx++,
    cursor_slice: nextIdx++,
    val_len_fast: nextIdx++,
    str_byte: nextIdx++,
    str_eq: nextIdx++,
    tbuf_sum_f64: nextIdx++,
    tbuf_consume: nextIdx++,
    tbuf_avg_h: nextIdx++,
    tbuf_minmax_h: nextIdx++,
    bytes_count: nextIdx++,
    bytes_find_byte: nextIdx++,
    bytes_eq: nextIdx++,
    bytes_xor: nextIdx++,
    bytes_find_last: nextIdx++,
    bytes_cmp: nextIdx++,
    bytes_starts: nextIdx++,
    bytes_ends: nextIdx++,
    bytes_utf8_valid: nextIdx++,
    bytes_find_any: nextIdx++,
    bytes_hex_encode: nextIdx++,
    bytes_hex_decode: nextIdx++,
    bytes_base64_encode: nextIdx++,
    bytes_base64_decode: nextIdx++,
    cursor_take_digits: nextIdx++,
    cursor_take_ident: nextIdx++,
    scan_set_first: nextIdx++,
    cursor_take_until_any: nextIdx++,
    cursor_skip_while_in: nextIdx++,
    str_case: nextIdx++,
    str_trim: nextIdx++,
    str_is_ascii: nextIdx++,
    str_is_blank: nextIdx++,
    str_eq_nocase: nextIdx++,
    bytes_find_bytes: nextIdx++,
    str_replace_1b: nextIdx++,
    str_is_int: nextIdx++,
    str_uri_encode: nextIdx++,
    str_uri_decode: nextIdx++,
    bitset_new: nextIdx++,
    bitset_set: nextIdx++,
    bitset_clear: nextIdx++,
    bitset_test: nextIdx++,
    bitset_count: nextIdx++,
    bitset_first_one: nextIdx++,
    bitset_first_zero: nextIdx++,
    bitset_binop: nextIdx++,
    bytes_xxhash32: nextIdx++,
    str_strip: nextIdx++,
    str_before_after: nextIdx++,
    bytes_xxhash64: nextIdx++,
    bytes_crc32_s4: nextIdx++,
    tbuf_bsearch: nextIdx++,
    tbuf_heap_push: nextIdx++,
    tbuf_heap_pop: nextIdx++,
    lm_reverse: nextIdx++,
    str_parse_dec: nextIdx++,
    str_parse_hex: nextIdx++,
    bytes_write_endian: nextIdx++,
    bytes_align: nextIdx++,
    bytes_utf8_at: nextIdx++,
    bytes_utf8_len: nextIdx++,
    tbuf_resize: nextIdx++,
  };

  const typeIds: number[] = [];
  const bodies: Uint8Array[] = [];
  let lmArena = new Uint8Array(16384);
  let lmArenaPos = 0;
  const addFn = (params: number[], results: number[], build: (w: MiniWasm) => void) => {
    typeIds.push(getType(params, results));
    const w = new MiniWasm(params.length);
    build(w);
    if (lmArenaPos + 4096 > lmArena.length) {
      const next = new Uint8Array(lmArena.length << 1);
      next.set(lmArena.subarray(0, lmArenaPos));
      lmArena = next;
    }
    const start = lmArenaPos;
    lmArenaPos = w.finishInto(lmArena, lmArenaPos);
    bodies.push(lmArena.subarray(start, lmArenaPos));
  };

  // 1. lm_alloc(bytes: i32) -> i32 (geometric memory.grow up to 16MB chunks)
  addFn([VAL_I32], [VAL_I32], (w) => {
    const p = w.allocI32();
    const nxt = w.allocI32();
    const curPages = w.allocI32();
    const curBytes = w.allocI32();
    const needPages = w.allocI32();
    const dblPages = w.allocI32();
    // #20 Phase 1: 16B-aligned linear memory bump allocator (v128-aligned)
    w.get(0); w.i32(15); w.e(OP_I32_ADD); w.i32(-16); w.e(OP_I32_AND); w.set(0);
    w.gget(heapPtrGlobalIdx); w.i32(15); w.e(OP_I32_ADD); w.i32(-16); w.e(OP_I32_AND); w.tee(p);
    w.get(0); w.e(OP_I32_ADD); w.tee(nxt);
    w.e(OP_MEMORY_SIZE, 0x00); w.tee(curPages); w.i32(16); w.e(OP_I32_SHL); w.tee(curBytes);
    w.e(OP_I32_GT_U);
    w.e(OP_IF, BLOCK_VOID);
    w.get(nxt); w.get(curBytes); w.e(OP_I32_SUB); w.i32(65535); w.e(OP_I32_ADD);
    w.i32(16); w.e(OP_I32_SHR_U); w.i32(1); w.e(OP_I32_ADD); w.set(needPages);
    w.get(curPages); w.i32(256); w.get(curPages); w.i32(256); w.e(OP_I32_LT_U, OP_SELECT); w.set(dblPages);
    w.get(needPages); w.get(dblPages); w.get(needPages); w.get(dblPages); w.e(OP_I32_GT_U, OP_SELECT);
    w.e(OP_MEMORY_GROW, 0x00); w.e(OP_DROP);
    w.e(OP_END);
    w.get(nxt); w.gset(heapPtrGlobalIdx);
    w.get(p);
  });

  // 2. lm_elem_size(kind: i32) -> i32
  addFn([VAL_I32], [VAL_I32], (w) => {
    // 0,1,10 -> 1; 2,3 -> 2; 4,5,8,11 -> 4; 6,7,9 -> 8
    w.get(0); w.i32(0); w.e(OP_I32_EQ);
    w.get(0); w.i32(1); w.e(OP_I32_EQ); w.e(OP_I32_OR);
    w.get(0); w.i32(10); w.e(OP_I32_EQ); w.e(OP_I32_OR);
    w.e(OP_IF, BLOCK_VOID); w.i32(1); w.e(OP_RETURN); w.e(OP_END);
    w.get(0); w.i32(2); w.e(OP_I32_EQ);
    w.get(0); w.i32(3); w.e(OP_I32_EQ); w.e(OP_I32_OR);
    w.e(OP_IF, BLOCK_VOID); w.i32(2); w.e(OP_RETURN); w.e(OP_END);
    w.get(0); w.i32(6); w.e(OP_I32_EQ);
    w.get(0); w.i32(7); w.e(OP_I32_EQ); w.e(OP_I32_OR);
    w.get(0); w.i32(9); w.e(OP_I32_EQ); w.e(OP_I32_OR);
    w.e(OP_IF, BLOCK_VOID); w.i32(8); w.e(OP_RETURN); w.e(OP_END);
    w.i32(4);
  });

  // 3. lm_tbuf_new(elemKind: i32, len: i32, cap: i32) -> i32
  addFn([VAL_I32, VAL_I32, VAL_I32], [VAL_I32], (w) => {
    const hdr = w.allocI32();
    const es = w.allocI32();
    const dp = w.allocI32();
    const i = w.allocI32();
    // clamp len >= 0
    w.get(1); w.i32(0); w.e(OP_I32_LT_S); w.e(OP_IF, BLOCK_VOID); w.i32(0); w.set(1); w.e(OP_END);
    w.get(2); w.get(1); w.e(OP_I32_LT_S); w.e(OP_IF, BLOCK_VOID); w.get(1); w.set(2); w.e(OP_END);
    w.get(2); w.i32(8); w.e(OP_I32_LT_S); w.e(OP_IF, BLOCK_VOID); w.i32(8); w.set(2); w.e(OP_END);
    w.i32(24); w.call(fns.alloc); w.set(hdr);
    w.get(0); w.call(fns.elem_size); w.set(es);
    // #20 Phase 1: 16B-aligned TypedBuf data + 16B zeroed tail guard zone
    w.get(2); w.get(es); w.e(OP_I32_MUL); w.i32(16); w.e(OP_I32_ADD); w.call(fns.alloc); w.set(dp);
    w.get(dp); w.i32(0); w.get(2); w.get(es); w.e(OP_I32_MUL); w.i32(16); w.e(OP_I32_ADD); w.memFill();
    w.get(1); w.i32(0); w.e(OP_I32_GT_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(0); w.i32(11); w.e(OP_I32_EQ);
    w.e(OP_IF, BLOCK_VOID);
    // Initialize VAL slots to null handle (handle 0 is null in host.ts)
    const nullH = w.allocI32();
    w.i32(0); w.set(nullH);
    w.i32(0); w.set(i);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.get(1); w.e(OP_I32_LT_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dp); w.get(i); w.i32(2); w.e(OP_I32_SHL); w.e(OP_I32_ADD);
    w.get(nullH); w.store32(0);
    w.get(i); w.i32(1); w.e(OP_I32_ADD); w.set(i);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.e(OP_END);
    w.e(OP_END);
    w.get(hdr); w.i32(1); w.store32(0);
    w.get(hdr); w.get(1); w.store32(4);
    w.get(hdr); w.get(2); w.store32(8);
    w.get(hdr); w.get(0); w.store32(12);
    w.get(hdr); w.get(dp); w.store32(16);
    w.get(hdr); w.i32(LM_TAG); w.e(OP_I32_OR);
  });

  // 4. lm_tbuf_grow(ptr: i32, need: i32)
  addFn([VAL_I32, VAL_I32], [], (w) => {
    const cap = w.allocI32();
    const ncap = w.allocI32();
    const es = w.allocI32();
    const nd = w.allocI32();
    const kind = w.allocI32();
    w.get(0); w.load32(8); w.tee(cap);
    w.get(1); w.e(OP_I32_GE_U);
    w.e(OP_IF, BLOCK_VOID); w.e(OP_RETURN); w.e(OP_END);
    w.get(cap); w.i32(1); w.e(OP_I32_SHL); w.set(ncap);
    w.get(ncap); w.i32(16); w.e(OP_I32_LT_U); w.e(OP_IF, BLOCK_VOID); w.i32(16); w.set(ncap); w.e(OP_END);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(ncap); w.get(1); w.e(OP_I32_LT_U);
    w.e(OP_IF, BLOCK_VOID);
    w.get(ncap); w.i32(1); w.e(OP_I32_SHL); w.set(ncap);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.get(0); w.load32(0); w.set(kind);
    w.get(kind); w.i32(2); w.e(OP_I32_EQ);
    w.e(OP_IF, BLOCK_VOID);
    // StrBuilder: dataPtr is at +12, elemSize = 1 (+ 16B zeroed tail guard zone)
    w.get(ncap); w.i32(16); w.e(OP_I32_ADD); w.call(fns.alloc); w.set(nd);
    w.get(nd); w.i32(0); w.get(ncap); w.i32(16); w.e(OP_I32_ADD); w.memFill();
    w.get(nd); w.get(0); w.load32(12); w.get(0); w.load32(4); w.memCopy();
    w.get(0); w.get(ncap); w.store32(8);
    w.get(0); w.get(nd); w.store32(12);
    w.e(OP_ELSE);
    // TypedBuf: elemKind at +12, dataPtr at +16 (+ 16B zeroed tail guard zone)
    w.get(0); w.load32(12); w.call(fns.elem_size); w.set(es);
    w.get(ncap); w.get(es); w.e(OP_I32_MUL); w.i32(16); w.e(OP_I32_ADD); w.call(fns.alloc); w.set(nd);
    w.get(nd); w.i32(0); w.get(ncap); w.get(es); w.e(OP_I32_MUL); w.i32(16); w.e(OP_I32_ADD); w.memFill();
    w.get(nd); w.get(0); w.load32(16); w.get(0); w.load32(4); w.get(es); w.e(OP_I32_MUL); w.memCopy();
    w.get(0); w.get(ncap); w.store32(8);
    w.get(0); w.get(nd); w.store32(16);
    w.e(OP_END);
  });

  // 5. lm_tbuf_get_f64(h: i32, idx: i32) -> f64
  addFn([VAL_I32, VAL_I32], [VAL_F64], (w) => {
    const p = w.allocI32();
    const len = w.allocI32();
    const ek = w.allocI32();
    const dp = w.allocI32();
    w.get(0); w.i32(LM_TAG); w.e(OP_I32_AND); w.e(OP_I32_EQZ);
    w.e(OP_IF, BLOCK_VOID);
    w.get(0); w.get(1); w.call(imp.box_i32); w.call(imp.get_index); w.call(imp.unbox_f64); w.e(OP_RETURN);
    w.e(OP_END);
    w.get(0); w.i32(LM_PTR_MASK); w.e(OP_I32_AND); w.set(p);
    w.get(p); w.load32(0); w.i32(1); w.e(OP_I32_NE);
    w.e(OP_IF, BLOCK_VOID);
    w.get(0); w.get(1); w.call(imp.box_i32); w.call(imp.get_index); w.call(imp.unbox_f64); w.e(OP_RETURN);
    w.e(OP_END);
    w.get(p); w.load32(4); w.set(len);
    w.get(1); w.i32(0); w.e(OP_I32_LT_S);
    w.e(OP_IF, BLOCK_VOID); w.get(1); w.get(len); w.e(OP_I32_ADD); w.set(1); w.e(OP_END);
    w.get(1); w.get(len); w.e(OP_I32_GE_U);
    w.e(OP_IF, BLOCK_VOID); w.f64(0); w.e(OP_RETURN); w.e(OP_END);
    w.get(p); w.load32(12); w.set(ek);
    w.get(p); w.load32(16); w.set(dp);
    // u8 (0) or bool (10)
    w.get(ek); w.i32(0); w.e(OP_I32_EQ); w.get(ek); w.i32(10); w.e(OP_I32_EQ); w.e(OP_I32_OR);
    w.e(OP_IF, BLOCK_VOID); w.get(dp); w.get(1); w.e(OP_I32_ADD); w.load8u(0); w.e(OP_F64_CONVERT_I32_U); w.e(OP_RETURN); w.e(OP_END);
    // i8 (1)
    w.get(ek); w.i32(1); w.e(OP_I32_EQ);
    w.e(OP_IF, BLOCK_VOID); w.get(dp); w.get(1); w.e(OP_I32_ADD); w.load8s(0); w.e(OP_F64_CONVERT_I32_S); w.e(OP_RETURN); w.e(OP_END);
    // u16 (2)
    w.get(ek); w.i32(2); w.e(OP_I32_EQ);
    w.e(OP_IF, BLOCK_VOID); w.get(dp); w.get(1); w.i32(1); w.e(OP_I32_SHL); w.e(OP_I32_ADD); w.load16u(0); w.e(OP_F64_CONVERT_I32_U); w.e(OP_RETURN); w.e(OP_END);
    // i16 (3)
    w.get(ek); w.i32(3); w.e(OP_I32_EQ);
    w.e(OP_IF, BLOCK_VOID); w.get(dp); w.get(1); w.i32(1); w.e(OP_I32_SHL); w.e(OP_I32_ADD); w.load16s(0); w.e(OP_F64_CONVERT_I32_S); w.e(OP_RETURN); w.e(OP_END);
    // u32 (4)
    w.get(ek); w.i32(4); w.e(OP_I32_EQ);
    w.e(OP_IF, BLOCK_VOID); w.get(dp); w.get(1); w.i32(2); w.e(OP_I32_SHL); w.e(OP_I32_ADD); w.load32(0); w.e(OP_F64_CONVERT_I32_U); w.e(OP_RETURN); w.e(OP_END);
    // i32 (5)
    w.get(ek); w.i32(5); w.e(OP_I32_EQ);
    w.e(OP_IF, BLOCK_VOID); w.get(dp); w.get(1); w.i32(2); w.e(OP_I32_SHL); w.e(OP_I32_ADD); w.load32(0); w.e(OP_F64_CONVERT_I32_S); w.e(OP_RETURN); w.e(OP_END);
    // u64 (6)
    w.get(ek); w.i32(6); w.e(OP_I32_EQ);
    w.e(OP_IF, BLOCK_VOID); w.get(dp); w.get(1); w.i32(3); w.e(OP_I32_SHL); w.e(OP_I32_ADD); w.load64(0); w.e(OP_F64_CONVERT_I64_U); w.e(OP_RETURN); w.e(OP_END);
    // i64 (7)
    w.get(ek); w.i32(7); w.e(OP_I32_EQ);
    w.e(OP_IF, BLOCK_VOID); w.get(dp); w.get(1); w.i32(3); w.e(OP_I32_SHL); w.e(OP_I32_ADD); w.load64(0); w.e(OP_F64_CONVERT_I64_S); w.e(OP_RETURN); w.e(OP_END);
    // f32 (8)
    w.get(ek); w.i32(8); w.e(OP_I32_EQ);
    w.e(OP_IF, BLOCK_VOID); w.get(dp); w.get(1); w.i32(2); w.e(OP_I32_SHL); w.e(OP_I32_ADD); w.loadF32(0); w.e(OP_F64_PROMOTE_F32); w.e(OP_RETURN); w.e(OP_END);
    // f64 (9)
    w.get(ek); w.i32(9); w.e(OP_I32_EQ);
    w.e(OP_IF, BLOCK_VOID); w.get(dp); w.get(1); w.i32(3); w.e(OP_I32_SHL); w.e(OP_I32_ADD); w.loadF64(0); w.e(OP_RETURN); w.e(OP_END);
    // val (11)
    w.get(dp); w.get(1); w.i32(2); w.e(OP_I32_SHL); w.e(OP_I32_ADD); w.load32(0); w.call(imp.unbox_f64);
  });

  // 6. lm_tbuf_set_f64(h: i32, idx: i32, val: f64)
  addFn([VAL_I32, VAL_I32, VAL_F64], [], (w) => {
    const p = w.allocI32();
    const len = w.allocI32();
    const ek = w.allocI32();
    const dp = w.allocI32();
    w.get(0); w.i32(LM_TAG); w.e(OP_I32_AND); w.e(OP_I32_EQZ);
    w.e(OP_IF, BLOCK_VOID);
    w.get(0); w.get(1); w.get(2); w.call(imp.box_f64); w.call(imp.lm_host_index_set); w.e(OP_RETURN);
    w.e(OP_END);
    w.get(0); w.i32(LM_PTR_MASK); w.e(OP_I32_AND); w.set(p);
    w.get(p); w.load32(0); w.i32(1); w.e(OP_I32_NE);
    w.e(OP_IF, BLOCK_VOID);
    w.get(0); w.get(1); w.get(2); w.call(imp.box_f64); w.call(imp.lm_host_index_set); w.e(OP_RETURN);
    w.e(OP_END);
    w.get(p); w.load32(4); w.set(len);
    w.get(1); w.i32(0); w.e(OP_I32_LT_S);
    w.e(OP_IF, BLOCK_VOID); w.get(1); w.get(len); w.e(OP_I32_ADD); w.set(1); w.e(OP_END);
    w.get(1); w.get(len); w.e(OP_I32_GE_U);
    w.e(OP_IF, BLOCK_VOID); w.e(OP_RETURN); w.e(OP_END);
    w.get(p); w.load32(12); w.set(ek);
    w.get(p); w.load32(16); w.set(dp);
    // u8/i8 (0,1)
    w.get(ek); w.i32(0); w.e(OP_I32_EQ); w.get(ek); w.i32(1); w.e(OP_I32_EQ); w.e(OP_I32_OR);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dp); w.get(1); w.e(OP_I32_ADD); w.get(2); w.e(OP_I64_TRUNC_F64_S, OP_I32_WRAP_I64); w.store8(0); w.e(OP_RETURN);
    w.e(OP_END);
    // bool (10)
    w.get(ek); w.i32(10); w.e(OP_I32_EQ);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dp); w.get(1); w.e(OP_I32_ADD); w.get(2); w.f64(0); w.e(OP_F64_NE); w.store8(0); w.e(OP_RETURN);
    w.e(OP_END);
    // u16/i16 (2,3)
    w.get(ek); w.i32(2); w.e(OP_I32_EQ); w.get(ek); w.i32(3); w.e(OP_I32_EQ); w.e(OP_I32_OR);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dp); w.get(1); w.i32(1); w.e(OP_I32_SHL); w.e(OP_I32_ADD); w.get(2); w.e(OP_I64_TRUNC_F64_S, OP_I32_WRAP_I64); w.store16(0); w.e(OP_RETURN);
    w.e(OP_END);
    // u32/i32 (4,5)
    w.get(ek); w.i32(4); w.e(OP_I32_EQ); w.get(ek); w.i32(5); w.e(OP_I32_EQ); w.e(OP_I32_OR);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dp); w.get(1); w.i32(2); w.e(OP_I32_SHL); w.e(OP_I32_ADD); w.get(2); w.e(OP_I64_TRUNC_F64_S, OP_I32_WRAP_I64); w.store32(0); w.e(OP_RETURN);
    w.e(OP_END);
    // u64/i64 (6,7)
    w.get(ek); w.i32(6); w.e(OP_I32_EQ); w.get(ek); w.i32(7); w.e(OP_I32_EQ); w.e(OP_I32_OR);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dp); w.get(1); w.i32(3); w.e(OP_I32_SHL); w.e(OP_I32_ADD); w.get(2); w.e(OP_I64_TRUNC_F64_S); w.store64(0); w.e(OP_RETURN);
    w.e(OP_END);
    // f32 (8)
    w.get(ek); w.i32(8); w.e(OP_I32_EQ);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dp); w.get(1); w.i32(2); w.e(OP_I32_SHL); w.e(OP_I32_ADD); w.get(2); w.e(OP_F32_DEMOTE_F64); w.storeF32(0); w.e(OP_RETURN);
    w.e(OP_END);
    // f64 (9)
    w.get(ek); w.i32(9); w.e(OP_I32_EQ);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dp); w.get(1); w.i32(3); w.e(OP_I32_SHL); w.e(OP_I32_ADD); w.get(2); w.storeF64(0); w.e(OP_RETURN);
    w.e(OP_END);
    // val (11)
    w.get(dp); w.get(1); w.i32(2); w.e(OP_I32_SHL); w.e(OP_I32_ADD); w.get(2); w.call(imp.box_f64); w.store32(0);
  });

  // 7. lm_tbuf_get_h(h: i32, idx: i32) -> i32
  addFn([VAL_I32, VAL_I32], [VAL_I32], (w) => {
    const p = w.allocI32();
    const len = w.allocI32();
    const ek = w.allocI32();
    const dp = w.allocI32();
    w.get(0); w.i32(LM_TAG); w.e(OP_I32_AND); w.e(OP_I32_EQZ);
    w.e(OP_IF, BLOCK_VOID);
    w.get(0); w.get(1); w.call(imp.box_i32); w.call(imp.get_index); w.e(OP_RETURN);
    w.e(OP_END);
    w.get(0); w.i32(LM_PTR_MASK); w.e(OP_I32_AND); w.set(p);
    w.get(p); w.load32(0); w.i32(1); w.e(OP_I32_NE);
    w.e(OP_IF, BLOCK_VOID);
    w.get(0); w.get(1); w.call(imp.box_i32); w.call(imp.get_index); w.e(OP_RETURN);
    w.e(OP_END);
    w.get(p); w.load32(4); w.set(len);
    w.get(1); w.i32(0); w.e(OP_I32_LT_S);
    w.e(OP_IF, BLOCK_VOID); w.get(1); w.get(len); w.e(OP_I32_ADD); w.set(1); w.e(OP_END);
    w.get(1); w.get(len); w.e(OP_I32_GE_U);
    w.e(OP_IF, BLOCK_VOID); w.i32(0); w.e(OP_RETURN); w.e(OP_END);
    w.get(p); w.load32(12); w.set(ek);
    w.get(p); w.load32(16); w.set(dp);
    w.get(ek); w.i32(11); w.e(OP_I32_EQ);
    w.e(OP_IF, BLOCK_VOID); w.get(dp); w.get(1); w.i32(2); w.e(OP_I32_SHL); w.e(OP_I32_ADD); w.load32(0); w.e(OP_RETURN); w.e(OP_END);
    w.get(ek); w.i32(10); w.e(OP_I32_EQ);
    w.e(OP_IF, BLOCK_VOID); w.get(dp); w.get(1); w.e(OP_I32_ADD); w.load8u(0); w.call(imp.bool_const); w.e(OP_RETURN); w.e(OP_END);
    w.get(0); w.get(1); w.call(fns.tbuf_get_f64); w.call(imp.box_f64);
  });

  // 8. lm_tbuf_set_h(h: i32, idx: i32, valH: i32)
  addFn([VAL_I32, VAL_I32, VAL_I32], [], (w) => {
    const p = w.allocI32();
    const len = w.allocI32();
    const ek = w.allocI32();
    const dp = w.allocI32();
    w.get(0); w.i32(LM_TAG); w.e(OP_I32_AND); w.e(OP_I32_EQZ);
    w.e(OP_IF, BLOCK_VOID);
    w.get(0); w.get(1); w.get(2); w.call(imp.lm_host_index_set); w.e(OP_RETURN);
    w.e(OP_END);
    w.get(0); w.i32(LM_PTR_MASK); w.e(OP_I32_AND); w.set(p);
    w.get(p); w.load32(0); w.i32(1); w.e(OP_I32_NE);
    w.e(OP_IF, BLOCK_VOID);
    w.get(0); w.get(1); w.get(2); w.call(imp.lm_host_index_set); w.e(OP_RETURN);
    w.e(OP_END);
    w.get(p); w.load32(4); w.set(len);
    w.get(1); w.i32(0); w.e(OP_I32_LT_S);
    w.e(OP_IF, BLOCK_VOID); w.get(1); w.get(len); w.e(OP_I32_ADD); w.set(1); w.e(OP_END);
    w.get(1); w.get(len); w.e(OP_I32_GE_U);
    w.e(OP_IF, BLOCK_VOID); w.e(OP_RETURN); w.e(OP_END);
    w.get(p); w.load32(12); w.set(ek);
    w.get(p); w.load32(16); w.set(dp);
    w.get(ek); w.i32(11); w.e(OP_I32_EQ);
    w.e(OP_IF, BLOCK_VOID); w.get(dp); w.get(1); w.i32(2); w.e(OP_I32_SHL); w.e(OP_I32_ADD); w.get(2); w.store32(0); w.e(OP_RETURN); w.e(OP_END);
    w.get(ek); w.i32(10); w.e(OP_I32_EQ);
    w.e(OP_IF, BLOCK_VOID); w.get(dp); w.get(1); w.e(OP_I32_ADD); w.get(2); w.call(imp.is_truthy); w.store8(0); w.e(OP_RETURN); w.e(OP_END);
    w.get(0); w.get(1); w.get(2); w.call(imp.unbox_f64); w.call(fns.tbuf_set_f64);
  });

  // 9. lm_tbuf_push_h(h: i32, valH: i32) -> i32
  addFn([VAL_I32, VAL_I32], [VAL_I32], (w) => {
    const p = w.allocI32();
    const kind = w.allocI32();
    const len = w.allocI32();
    const blen = w.allocI32();
    const dp = w.allocI32();
    w.get(0); w.i32(LM_TAG); w.e(OP_I32_AND); w.e(OP_I32_EQZ);
    w.e(OP_IF, BLOCK_VOID); w.get(0); w.get(1); w.call(imp.list_push); w.e(OP_RETURN); w.e(OP_END);
    w.get(0); w.i32(LM_PTR_MASK); w.e(OP_I32_AND); w.set(p);
    w.get(p); w.load32(0); w.set(kind);
    w.get(p); w.load32(4); w.set(len);
    w.get(kind); w.i32(2); w.e(OP_I32_EQ);
    w.e(OP_IF, BLOCK_VOID);
    // StrBuilder: copy UTF-8 bytes of valH
    // Fast zero-JS-call path when StrBuilder.push receives an LmStr (kind == 5) or StrBuilder (kind == 2)
    w.get(1); w.i32(LM_TAG); w.e(OP_I32_AND);
    w.e(OP_IF, BLOCK_VOID);
    const sp0 = w.allocI32();
    const sk0 = w.allocI32();
    const sl0 = w.allocI32();
    const sdp0 = w.allocI32();
    w.get(1); w.i32(LM_PTR_MASK); w.e(OP_I32_AND); w.set(sp0);
    w.get(sp0); w.load32(0); w.set(sk0);
    w.get(sk0); w.i32(5); w.e(OP_I32_EQ);
    w.get(sk0); w.i32(2); w.e(OP_I32_EQ); w.e(OP_I32_OR);
    w.e(OP_IF, BLOCK_VOID);
    w.get(sp0); w.load32(4); w.set(sl0);
    w.get(sk0); w.i32(5); w.e(OP_I32_EQ);
    w.e(OP_IF, VAL_I32); w.get(sp0); w.load32(8); w.e(OP_ELSE); w.get(sp0); w.load32(12); w.e(OP_END);
    w.set(sdp0);
    w.get(sl0); w.i32(0); w.e(OP_I32_GT_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(p); w.get(len); w.get(sl0); w.e(OP_I32_ADD); w.call(fns.tbuf_grow);
    w.get(p); w.load32(12); w.get(len); w.e(OP_I32_ADD); w.get(sdp0); w.get(sl0); w.memCopy();
    w.get(p); w.get(len); w.get(sl0); w.e(OP_I32_ADD); w.store32(4);
    w.e(OP_END);
    w.get(0); w.e(OP_RETURN);
    w.e(OP_END);
    w.e(OP_END);
    w.get(1); w.i32(0); w.i32(0); w.call(imp.lm_copy_bytes); w.set(blen);
    w.get(blen); w.i32(0); w.e(OP_I32_GT_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(p); w.get(len); w.get(blen); w.e(OP_I32_ADD); w.call(fns.tbuf_grow);
    w.get(1); w.get(p); w.load32(12); w.get(len); w.e(OP_I32_ADD); w.get(blen); w.call(imp.lm_copy_bytes); w.e(OP_DROP);
    w.get(p); w.get(len); w.get(blen); w.e(OP_I32_ADD); w.store32(4);
    w.e(OP_END);
    w.get(0); w.e(OP_RETURN);
    w.e(OP_END);
    // TypedBuf (kind == 1): if u8 and valH is linear-memory TypedBuf(u8), bulk copy!
    w.get(p); w.load32(12); w.e(OP_I32_EQZ);
    w.e(OP_IF, BLOCK_VOID);
    w.get(1); w.i32(LM_TAG); w.e(OP_I32_AND);
    w.e(OP_IF, BLOCK_VOID);
    const sp = w.allocI32();
    const slen = w.allocI32();
    w.get(1); w.i32(LM_PTR_MASK); w.e(OP_I32_AND); w.set(sp);
    w.get(sp); w.load32(0); w.i32(1); w.e(OP_I32_EQ);
    w.e(OP_IF, BLOCK_VOID);
    w.get(sp); w.load32(4); w.set(slen);
    w.get(p); w.get(len); w.get(slen); w.e(OP_I32_ADD); w.call(fns.tbuf_grow);
    w.get(p); w.load32(16); w.get(len); w.e(OP_I32_ADD); w.get(sp); w.load32(16); w.get(slen); w.memCopy();
    w.get(p); w.get(len); w.get(slen); w.e(OP_I32_ADD); w.store32(4);
    w.get(0); w.e(OP_RETURN);
    w.e(OP_END);
    w.e(OP_END);
    w.e(OP_END);
    // Single element push
    w.get(p); w.get(len); w.i32(1); w.e(OP_I32_ADD); w.call(fns.tbuf_grow);
    w.get(p); w.get(len); w.i32(1); w.e(OP_I32_ADD); w.store32(4);
    w.get(0); w.get(len); w.get(1); w.call(fns.tbuf_set_h);
    w.get(0);
    void dp;
  });

  // 10. lm_tbuf_push_byte(h: i32, ch: i32) -> i32  (ZERO JS CALLS!)
  addFn([VAL_I32, VAL_I32], [VAL_I32], (w) => {
    const p = w.allocI32();
    const len = w.allocI32();
    const kind = w.allocI32();
    const dp = w.allocI32();
    w.get(0); w.i32(LM_TAG); w.e(OP_I32_AND); w.e(OP_I32_EQZ);
    w.e(OP_IF, BLOCK_VOID); w.get(0); w.e(OP_RETURN); w.e(OP_END);
    w.get(0); w.i32(LM_PTR_MASK); w.e(OP_I32_AND); w.set(p);
    w.get(p); w.load32(4); w.set(len);
    w.get(p); w.get(len); w.i32(1); w.e(OP_I32_ADD); w.call(fns.tbuf_grow);
    w.get(p); w.load32(0); w.set(kind);
    w.get(kind); w.i32(2); w.e(OP_I32_EQ);
    w.e(OP_IF, BLOCK_VOID);
    w.get(p); w.load32(12); w.set(dp);
    w.e(OP_ELSE);
    w.get(p); w.load32(16); w.set(dp);
    w.e(OP_END);
    w.get(dp); w.get(len); w.e(OP_I32_ADD); w.get(1); w.store8(0);
    w.get(p); w.get(len); w.i32(1); w.e(OP_I32_ADD); w.store32(4);
    w.get(0);
  });

  // 11. lm_tbuf_pop(h: i32) -> i32
  addFn([VAL_I32], [VAL_I32], (w) => {
    const p = w.allocI32();
    const len = w.allocI32();
    const out = w.allocI32();
    w.get(0); w.i32(LM_TAG); w.e(OP_I32_AND); w.e(OP_I32_EQZ);
    w.e(OP_IF, BLOCK_VOID); w.i32(0); w.e(OP_RETURN); w.e(OP_END);
    w.get(0); w.i32(LM_PTR_MASK); w.e(OP_I32_AND); w.set(p);
    w.get(p); w.load32(4); w.tee(len); w.e(OP_I32_EQZ);
    w.e(OP_IF, BLOCK_VOID); w.i32(0); w.e(OP_RETURN); w.e(OP_END);
    w.get(0); w.get(len); w.i32(1); w.e(OP_I32_SUB); w.call(fns.tbuf_get_h); w.set(out);
    w.get(p); w.get(len); w.i32(1); w.e(OP_I32_SUB); w.store32(4);
    w.get(out);
  });

  // 12. lm_tbuf_swap(h: i32, i: i32, j: i32)
  addFn([VAL_I32, VAL_I32, VAL_I32], [], (w) => {
    const p = w.allocI32();
    const len = w.allocI32();
    const es = w.allocI32();
    const dp = w.allocI32();
    const pi = w.allocI32();
    const pj = w.allocI32();
    const t32 = w.allocI32();
    const t64 = w.allocI64();
    w.get(0); w.i32(LM_TAG); w.e(OP_I32_AND); w.e(OP_I32_EQZ);
    w.e(OP_IF, BLOCK_VOID); w.e(OP_RETURN); w.e(OP_END);
    w.get(0); w.i32(LM_PTR_MASK); w.e(OP_I32_AND); w.set(p);
    w.get(p); w.load32(4); w.set(len);
    w.get(1); w.i32(0); w.e(OP_I32_LT_S); w.e(OP_IF, BLOCK_VOID); w.get(1); w.get(len); w.e(OP_I32_ADD); w.set(1); w.e(OP_END);
    w.get(2); w.i32(0); w.e(OP_I32_LT_S); w.e(OP_IF, BLOCK_VOID); w.get(2); w.get(len); w.e(OP_I32_ADD); w.set(2); w.e(OP_END);
    w.get(1); w.get(len); w.e(OP_I32_GE_U); w.get(2); w.get(len); w.e(OP_I32_GE_U); w.e(OP_I32_OR);
    w.get(1); w.get(2); w.e(OP_I32_EQ); w.e(OP_I32_OR);
    w.e(OP_IF, BLOCK_VOID); w.e(OP_RETURN); w.e(OP_END);
    w.get(p); w.load32(12); w.call(fns.elem_size); w.set(es);
    w.get(p); w.load32(16); w.set(dp);
    w.get(dp); w.get(1); w.get(es); w.e(OP_I32_MUL); w.e(OP_I32_ADD); w.set(pi);
    w.get(dp); w.get(2); w.get(es); w.e(OP_I32_MUL); w.e(OP_I32_ADD); w.set(pj);
    w.get(es); w.i32(1); w.e(OP_I32_EQ);
    w.e(OP_IF, BLOCK_VOID);
    w.get(pi); w.load8u(0); w.set(t32);
    w.get(pi); w.get(pj); w.load8u(0); w.store8(0);
    w.get(pj); w.get(t32); w.store8(0); w.e(OP_RETURN);
    w.e(OP_END);
    w.get(es); w.i32(2); w.e(OP_I32_EQ);
    w.e(OP_IF, BLOCK_VOID);
    w.get(pi); w.load16u(0); w.set(t32);
    w.get(pi); w.get(pj); w.load16u(0); w.store16(0);
    w.get(pj); w.get(t32); w.store16(0); w.e(OP_RETURN);
    w.e(OP_END);
    w.get(es); w.i32(4); w.e(OP_I32_EQ);
    w.e(OP_IF, BLOCK_VOID);
    w.get(pi); w.load32(0); w.set(t32);
    w.get(pi); w.get(pj); w.load32(0); w.store32(0);
    w.get(pj); w.get(t32); w.store32(0); w.e(OP_RETURN);
    w.e(OP_END);
    w.get(pi); w.load64(0); w.set(t64);
    w.get(pi); w.get(pj); w.load64(0); w.store64(0);
    w.get(pj); w.get(t64); w.store64(0);
  });

  // 13. lm_tbuf_fill(h: i32, valH: i32) — 128-bit WASM SIMD v128 bulk fill for i32/u32/f64!
  addFn([VAL_I32, VAL_I32], [], (w) => {
    const p = w.allocI32();
    const len = w.allocI32();
    const ek = w.allocI32();
    const dp = w.allocI32();
    const i = w.allocI32();
    const v32 = w.allocI32();
    const vf64 = w.allocF64();
    const vec = w.allocV128();
    w.get(0); w.i32(LM_TAG); w.e(OP_I32_AND); w.e(OP_I32_EQZ);
    w.e(OP_IF, BLOCK_VOID); w.e(OP_RETURN); w.e(OP_END);
    w.get(0); w.i32(LM_PTR_MASK); w.e(OP_I32_AND); w.set(p);
    w.get(p); w.load32(4); w.set(len);
    w.get(p); w.load32(12); w.set(ek);
    w.get(p); w.load32(16); w.set(dp);
    // Bulk memory.fill fast path for u8/i8 (ek == 0 || ek == 1) — 1 WASM instruction!
    w.get(ek); w.i32(1); w.e(OP_I32_LE_U);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dp);
    w.get(1); w.call(imp.unbox_f64); w.e(OP_I64_TRUNC_F64_S, OP_I32_WRAP_I64);
    w.get(len);
    w.memFill();
    w.e(OP_RETURN);
    w.e(OP_END);
    // SIMD u16/i16 fast path (ek == 2 || ek == 3: 8 x i16 per v128.store!)
    w.get(ek); w.i32(2); w.e(OP_I32_EQ);
    w.get(ek); w.i32(3); w.e(OP_I32_EQ); w.e(OP_I32_OR);
    w.e(OP_IF, BLOCK_VOID);
    w.get(1); w.call(imp.unbox_f64); w.e(OP_I64_TRUNC_F64_S, OP_I32_WRAP_I64); w.tee(v32);
    w.i16x8Splat(); w.set(vec);
    w.i32(0); w.set(i);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.i32(8); w.e(OP_I32_ADD); w.get(len); w.e(OP_I32_LE_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dp); w.get(i); w.i32(1); w.e(OP_I32_SHL); w.e(OP_I32_ADD); w.get(vec); w.v128Store(0);
    w.get(i); w.i32(8); w.e(OP_I32_ADD); w.set(i);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.get(len); w.e(OP_I32_LT_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dp); w.get(i); w.i32(1); w.e(OP_I32_SHL); w.e(OP_I32_ADD); w.get(v32); w.store16(0);
    w.get(i); w.i32(1); w.e(OP_I32_ADD); w.set(i);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.e(OP_RETURN);
    w.e(OP_END);
    // SIMD i32/u32/f32 fast path (4 x 32-bit per v128.store!)
    w.get(ek); w.i32(4); w.e(OP_I32_EQ);
    w.get(ek); w.i32(5); w.e(OP_I32_EQ); w.e(OP_I32_OR);
    w.get(ek); w.i32(8); w.e(OP_I32_EQ); w.e(OP_I32_OR);
    w.e(OP_IF, BLOCK_VOID);
    w.get(ek); w.i32(8); w.e(OP_I32_EQ);
    w.e(OP_IF, BLOCK_VOID);
    w.get(1); w.call(imp.unbox_f64); w.e(OP_F32_DEMOTE_F64, OP_I32_REINTERPRET_F32); w.set(v32);
    w.e(OP_ELSE);
    w.get(1); w.call(imp.unbox_f64); w.e(OP_I64_TRUNC_F64_S, OP_I32_WRAP_I64); w.set(v32);
    w.e(OP_END);
    w.get(v32);
    w.i32x4Splat(); w.set(vec);
    w.i32(0); w.set(i);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.i32(4); w.e(OP_I32_ADD); w.get(len); w.e(OP_I32_LE_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dp); w.get(i); w.i32(2); w.e(OP_I32_SHL); w.e(OP_I32_ADD); w.get(vec); w.v128Store(0);
    w.get(i); w.i32(4); w.e(OP_I32_ADD); w.set(i);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.get(len); w.e(OP_I32_LT_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dp); w.get(i); w.i32(2); w.e(OP_I32_SHL); w.e(OP_I32_ADD); w.get(v32); w.store32(0);
    w.get(i); w.i32(1); w.e(OP_I32_ADD); w.set(i);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.e(OP_RETURN);
    w.e(OP_END);
    // SIMD f64 fast path (2 x f64 per v128.store!)
    w.get(ek); w.i32(9); w.e(OP_I32_EQ);
    w.e(OP_IF, BLOCK_VOID);
    w.get(1); w.call(imp.unbox_f64); w.tee(vf64);
    w.f64x2Splat(); w.set(vec);
    w.i32(0); w.set(i);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.i32(2); w.e(OP_I32_ADD); w.get(len); w.e(OP_I32_LE_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dp); w.get(i); w.i32(3); w.e(OP_I32_SHL); w.e(OP_I32_ADD); w.get(vec); w.v128Store(0);
    w.get(i); w.i32(2); w.e(OP_I32_ADD); w.set(i);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.get(len); w.e(OP_I32_LT_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dp); w.get(i); w.i32(3); w.e(OP_I32_SHL); w.e(OP_I32_ADD); w.get(vf64); w.storeF64(0);
    w.get(i); w.i32(1); w.e(OP_I32_ADD); w.set(i);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.e(OP_RETURN);
    w.e(OP_END);
    // Generic fallback
    w.i32(0); w.set(i);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.get(len); w.e(OP_I32_LT_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(0); w.get(i); w.get(1); w.call(fns.tbuf_set_h);
    w.get(i); w.i32(1); w.e(OP_I32_ADD); w.set(i);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
  });

  // 14. lm_tbuf_extend(h: i32, srcH: i32) -> i32
  addFn([VAL_I32, VAL_I32], [VAL_I32], (w) => {
    const p = w.allocI32();
    const sp = w.allocI32();
    const len = w.allocI32();
    const slen = w.allocI32();
    const es = w.allocI32();
    const i = w.allocI32();
    const nh = w.allocI32();
    // If target `h` is a JS-host Uint8Array / Array (e.g. hydrated durable var), lift into a fresh linear-memory u8[] first!
    w.get(0); w.i32(LM_TAG); w.e(OP_I32_AND); w.e(OP_I32_EQZ);
    w.e(OP_IF, BLOCK_VOID);
    w.get(0); w.i32(0); w.i32(0); w.call(imp.lm_copy_bytes); w.set(len);
    w.i32(0); w.get(len); w.get(len); w.i32(64); w.e(OP_I32_ADD); w.call(fns.tbuf_new); w.set(nh);
    w.get(len); w.i32(0); w.e(OP_I32_GT_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(0); w.get(nh); w.i32(LM_PTR_MASK); w.e(OP_I32_AND); w.load32(16); w.get(len); w.call(imp.lm_copy_bytes); w.e(OP_DROP);
    w.e(OP_END);
    w.get(nh); w.get(1); w.call(fns.tbuf_extend); w.e(OP_RETURN);
    w.e(OP_END);
    w.get(0); w.i32(LM_PTR_MASK); w.e(OP_I32_AND); w.set(p);
    w.get(1); w.i32(LM_TAG); w.e(OP_I32_AND);
    w.e(OP_IF, BLOCK_VOID);
    w.get(1); w.i32(LM_PTR_MASK); w.e(OP_I32_AND); w.set(sp);
    w.get(p); w.load32(4); w.set(len);
    w.get(sp); w.load32(4); w.set(slen);
    w.get(p); w.load32(12); w.get(sp); w.load32(12); w.e(OP_I32_EQ);
    w.e(OP_IF, BLOCK_VOID);
    w.get(p); w.get(len); w.get(slen); w.e(OP_I32_ADD); w.call(fns.tbuf_grow);
    w.get(p); w.load32(12); w.call(fns.elem_size); w.set(es);
    w.get(p); w.load32(16); w.get(len); w.get(es); w.e(OP_I32_MUL); w.e(OP_I32_ADD);
    w.get(sp); w.load32(16); w.get(slen); w.get(es); w.e(OP_I32_MUL); w.memCopy();
    w.get(p); w.get(len); w.get(slen); w.e(OP_I32_ADD); w.store32(4);
    w.get(0); w.e(OP_RETURN);
    w.e(OP_END);
    w.i32(0); w.set(i);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.get(slen); w.e(OP_I32_LT_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(0); w.get(1); w.get(i); w.call(fns.tbuf_get_h); w.call(fns.tbuf_push_h); w.e(OP_DROP);
    w.get(i); w.i32(1); w.e(OP_I32_ADD); w.set(i);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.e(OP_ELSE);
    // Fallback for JS-host Uint8Array / string into linear-memory u8[] (elemKind === 0)
    w.get(p); w.load32(12); w.e(OP_I32_EQZ);
    w.e(OP_IF, BLOCK_VOID);
    w.get(1); w.i32(0); w.i32(0); w.call(imp.lm_copy_bytes); w.set(slen);
    w.get(slen); w.i32(0); w.e(OP_I32_GT_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(p); w.load32(4); w.set(len);
    w.get(p); w.get(len); w.get(slen); w.e(OP_I32_ADD); w.call(fns.tbuf_grow);
    w.get(1); w.get(p); w.load32(16); w.get(len); w.e(OP_I32_ADD); w.get(slen); w.call(imp.lm_copy_bytes); w.e(OP_DROP);
    w.get(p); w.get(len); w.get(slen); w.e(OP_I32_ADD); w.store32(4);
    w.e(OP_END);
    w.e(OP_END);
    w.e(OP_END);
    w.get(0);
  });

  // 15. lm_tbuf_slice(h: i32, lo: i32, hi: i32) -> i32 (ZERO-COPY linear-memory slice!)
  addFn([VAL_I32, VAL_I32, VAL_I32], [VAL_I32], (w) => {
    const p = w.allocI32();
    const len = w.allocI32();
    const ek = w.allocI32();
    const es = w.allocI32();
    const hdr = w.allocI32();
    w.get(0); w.i32(LM_TAG); w.e(OP_I32_AND); w.e(OP_I32_EQZ);
    w.e(OP_IF, BLOCK_VOID); w.get(0); w.get(1); w.get(2); w.call(imp.str_slice3); w.e(OP_RETURN); w.e(OP_END);
    w.get(0); w.i32(LM_PTR_MASK); w.e(OP_I32_AND); w.set(p);
    w.get(p); w.load32(4); w.set(len);
    w.get(1); w.i32(0); w.e(OP_I32_LT_S); w.e(OP_IF, BLOCK_VOID); w.get(1); w.get(len); w.e(OP_I32_ADD); w.set(1); w.e(OP_END);
    w.get(2); w.i32(0); w.e(OP_I32_LT_S); w.e(OP_IF, BLOCK_VOID); w.get(2); w.get(len); w.e(OP_I32_ADD); w.set(2); w.e(OP_END);
    w.get(1); w.i32(0); w.e(OP_I32_LT_S); w.e(OP_IF, BLOCK_VOID); w.i32(0); w.set(1); w.e(OP_END);
    w.get(2); w.get(len); w.e(OP_I32_GT_S); w.e(OP_IF, BLOCK_VOID); w.get(len); w.set(2); w.e(OP_END);
    w.get(2); w.get(1); w.e(OP_I32_LT_S); w.e(OP_IF, BLOCK_VOID); w.get(1); w.set(2); w.e(OP_END);
    // Zero-copy LmStr (kind == 5) slice!
    w.get(p); w.load32(0); w.i32(5); w.e(OP_I32_EQ);
    w.e(OP_IF, BLOCK_VOID);
    w.i32(16); w.call(fns.alloc); w.set(hdr);
    w.get(hdr); w.i32(5); w.store32(0);
    w.get(hdr); w.get(2); w.get(1); w.e(OP_I32_SUB); w.store32(4);
    w.get(hdr); w.get(p); w.load32(8); w.get(1); w.e(OP_I32_ADD); w.store32(8);
    w.get(hdr); w.i32(0); w.store32(12);
    w.get(hdr); w.i32(LM_TAG); w.e(OP_I32_OR); w.e(OP_RETURN);
    w.e(OP_END);
    w.get(p); w.load32(12); w.tee(ek); w.call(fns.elem_size); w.set(es);
    w.i32(24); w.call(fns.alloc); w.set(hdr);
    w.get(hdr); w.i32(1); w.store32(0);
    w.get(hdr); w.get(2); w.get(1); w.e(OP_I32_SUB); w.store32(4);
    w.get(hdr); w.i32(0); w.store32(8); // cap=0 -> copy-on-grow
    w.get(hdr); w.get(ek); w.store32(12);
    w.get(hdr); w.get(p); w.load32(16); w.get(1); w.get(es); w.e(OP_I32_MUL); w.e(OP_I32_ADD); w.store32(16);
    w.get(hdr); w.i32(LM_TAG); w.e(OP_I32_OR);
  });

  // 16. lm_bytes_read_endian(h: i32, mode: i32, off: i32) -> f64 (0=u16be,1=u16le,2=u32be,3=u32le,4=u64be,5=u64le,6=u24be,7=u24le,8=i16be,9=i16le,10=i32be,11=i32le)
  addFn([VAL_I32, VAL_I32, VAL_I32], [VAL_F64], (w) => {
    const p = w.allocI32();
    const dp = w.allocI32();
    const len = w.allocI32();
    const nb = w.allocI32();
    const u64 = w.allocI64();
    const i = w.allocI32();
    w.get(0); w.i32(LM_TAG); w.e(OP_I32_AND); w.e(OP_I32_EQZ);
    w.e(OP_IF, BLOCK_VOID);
    w.get(0); w.get(1); w.get(2); w.call(imp.lm_read_endian); w.e(OP_RETURN);
    w.e(OP_END);
    w.get(0); w.i32(LM_PTR_MASK); w.e(OP_I32_AND); w.set(p);
    w.get(p); w.load32(4); w.set(len);
    w.get(p); w.load32(0); w.i32(5); w.e(OP_I32_EQ);
    w.e(OP_IF, BLOCK_VOID); w.get(p); w.load32(8); w.set(dp);
    w.e(OP_ELSE); w.get(p); w.load32(16); w.set(dp); w.e(OP_END);
    // nb: 2 for 0,1,8,9; 4 for 2,3,10,11; 8 for 4,5; 3 for 6,7
    w.get(1); w.i32(1); w.e(OP_I32_LE_S); w.get(1); w.i32(8); w.e(OP_I32_EQ); w.e(OP_I32_OR); w.get(1); w.i32(9); w.e(OP_I32_EQ); w.e(OP_I32_OR);
    w.e(OP_IF, BLOCK_VOID); w.i32(2); w.set(nb);
    w.e(OP_ELSE);
    w.get(1); w.i32(3); w.e(OP_I32_LE_S); w.get(1); w.i32(10); w.e(OP_I32_GE_S); w.e(OP_I32_OR);
    w.e(OP_IF, BLOCK_VOID); w.i32(4); w.set(nb);
    w.e(OP_ELSE); w.get(1); w.i32(5); w.e(OP_I32_LE_S); w.e(OP_IF, BLOCK_VOID); w.i32(8); w.set(nb);
    w.e(OP_ELSE); w.i32(3); w.set(nb); w.e(OP_END); w.e(OP_END); w.e(OP_END);
    w.get(2); w.i32(0); w.e(OP_I32_LT_S); w.get(2); w.get(nb); w.e(OP_I32_ADD); w.get(len); w.e(OP_I32_GT_U); w.e(OP_I32_OR);
    w.e(OP_IF, BLOCK_VOID); w.f64(0); w.e(OP_RETURN); w.e(OP_END);
    w.get(dp); w.get(2); w.e(OP_I32_ADD); w.set(dp);
    // u16be (0)
    w.get(1); w.i32(0); w.e(OP_I32_EQ);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dp); w.load8u(0); w.i32(8); w.e(OP_I32_SHL); w.get(dp); w.load8u(1); w.e(OP_I32_OR);
    w.e(OP_F64_CONVERT_I32_U); w.e(OP_RETURN);
    w.e(OP_END);
    // u16le (1)
    w.get(1); w.i32(1); w.e(OP_I32_EQ);
    w.e(OP_IF, BLOCK_VOID); w.get(dp); w.load16u(0); w.e(OP_F64_CONVERT_I32_U); w.e(OP_RETURN); w.e(OP_END);
    // i16be (8)
    w.get(1); w.i32(8); w.e(OP_I32_EQ);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dp); w.load8u(0); w.i32(8); w.e(OP_I32_SHL); w.get(dp); w.load8u(1); w.e(OP_I32_OR);
    w.i32(16); w.e(OP_I32_SHL); w.i32(16); w.e(OP_I32_SHR_S);
    w.e(OP_F64_CONVERT_I32_S); w.e(OP_RETURN);
    w.e(OP_END);
    // i16le (9)
    w.get(1); w.i32(9); w.e(OP_I32_EQ);
    w.e(OP_IF, BLOCK_VOID); w.get(dp); w.load16s(0); w.e(OP_F64_CONVERT_I32_S); w.e(OP_RETURN); w.e(OP_END);
    // u24be (6)
    w.get(1); w.i32(6); w.e(OP_I32_EQ);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dp); w.load8u(0); w.i32(16); w.e(OP_I32_SHL);
    w.get(dp); w.load8u(1); w.i32(8); w.e(OP_I32_SHL); w.e(OP_I32_OR);
    w.get(dp); w.load8u(2); w.e(OP_I32_OR);
    w.e(OP_F64_CONVERT_I32_U); w.e(OP_RETURN);
    w.e(OP_END);
    // u24le (7)
    w.get(1); w.i32(7); w.e(OP_I32_EQ);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dp); w.load8u(0);
    w.get(dp); w.load8u(1); w.i32(8); w.e(OP_I32_SHL); w.e(OP_I32_OR);
    w.get(dp); w.load8u(2); w.i32(16); w.e(OP_I32_SHL); w.e(OP_I32_OR);
    w.e(OP_F64_CONVERT_I32_U); w.e(OP_RETURN);
    w.e(OP_END);
    // u32be (2)
    w.get(1); w.i32(2); w.e(OP_I32_EQ);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dp); w.load8u(0); w.i32(24); w.e(OP_I32_SHL);
    w.get(dp); w.load8u(1); w.i32(16); w.e(OP_I32_SHL); w.e(OP_I32_OR);
    w.get(dp); w.load8u(2); w.i32(8); w.e(OP_I32_SHL); w.e(OP_I32_OR);
    w.get(dp); w.load8u(3); w.e(OP_I32_OR);
    w.e(OP_F64_CONVERT_I32_U); w.e(OP_RETURN);
    w.e(OP_END);
    // u32le (3)
    w.get(1); w.i32(3); w.e(OP_I32_EQ);
    w.e(OP_IF, BLOCK_VOID); w.get(dp); w.load32(0); w.e(OP_F64_CONVERT_I32_U); w.e(OP_RETURN); w.e(OP_END);
    // i32be (10)
    w.get(1); w.i32(10); w.e(OP_I32_EQ);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dp); w.load8u(0); w.i32(24); w.e(OP_I32_SHL);
    w.get(dp); w.load8u(1); w.i32(16); w.e(OP_I32_SHL); w.e(OP_I32_OR);
    w.get(dp); w.load8u(2); w.i32(8); w.e(OP_I32_SHL); w.e(OP_I32_OR);
    w.get(dp); w.load8u(3); w.e(OP_I32_OR);
    w.e(OP_F64_CONVERT_I32_S); w.e(OP_RETURN);
    w.e(OP_END);
    // i32le (11)
    w.get(1); w.i32(11); w.e(OP_I32_EQ);
    w.e(OP_IF, BLOCK_VOID); w.get(dp); w.load32(0); w.e(OP_F64_CONVERT_I32_S); w.e(OP_RETURN); w.e(OP_END);
    // u64le (5)
    w.get(1); w.i32(5); w.e(OP_I32_EQ);
    w.e(OP_IF, BLOCK_VOID); w.get(dp); w.load64(0); w.e(OP_F64_CONVERT_I64_U); w.e(OP_RETURN); w.e(OP_END);
    // u64be (4)
    w.e(OP_I64_CONST, 0); w.set(u64);
    w.i32(0); w.set(i);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.i32(8); w.e(OP_I32_LT_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(u64); w.e(OP_I64_CONST, 8, OP_I64_SHL);
    w.get(dp); w.get(i); w.e(OP_I32_ADD); w.load8u(0); w.e(OP_I64_EXTEND_I32_U, OP_I64_OR); w.set(u64);
    w.get(i); w.i32(1); w.e(OP_I32_ADD); w.set(i);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.get(u64); w.e(OP_F64_CONVERT_I64_U);
  });

  // 17. lm_bytes_push_endian(h: i32, mode: i32, val: f64) -> i32
  addFn([VAL_I32, VAL_I32, VAL_F64], [VAL_I32], (w) => {
    const p = w.allocI32();
    const len = w.allocI32();
    const nb = w.allocI32();
    const dst = w.allocI32();
    const u64 = w.allocI64();
    const i = w.allocI32();
    w.get(0); w.i32(LM_TAG); w.e(OP_I32_AND); w.e(OP_I32_EQZ);
    w.e(OP_IF, BLOCK_VOID); w.i32(0); w.get(0); w.get(1); w.i32(0); w.get(2); w.call(imp.lm_host_tbuf_op); w.e(OP_RETURN); w.e(OP_END);
    // Normalize signed modes 8->0, 9->1, 10->2, 11->3
    w.get(1); w.i32(8); w.e(OP_I32_GE_S);
    w.e(OP_IF, BLOCK_VOID); w.get(1); w.i32(8); w.e(OP_I32_SUB); w.set(1); w.e(OP_END);
    w.get(0); w.i32(LM_PTR_MASK); w.e(OP_I32_AND); w.set(p);
    w.get(p); w.load32(4); w.set(len);
    w.get(1); w.i32(1); w.e(OP_I32_LE_S); w.e(OP_IF, BLOCK_VOID); w.i32(2); w.set(nb);
    w.e(OP_ELSE); w.get(1); w.i32(3); w.e(OP_I32_LE_S); w.e(OP_IF, BLOCK_VOID); w.i32(4); w.set(nb);
    w.e(OP_ELSE); w.get(1); w.i32(5); w.e(OP_I32_LE_S); w.e(OP_IF, BLOCK_VOID); w.i32(8); w.set(nb);
    w.e(OP_ELSE); w.i32(3); w.set(nb); w.e(OP_END); w.e(OP_END); w.e(OP_END);
    w.get(p); w.get(len); w.get(nb); w.e(OP_I32_ADD); w.call(fns.tbuf_grow);
    w.get(p); w.load32(16); w.get(len); w.e(OP_I32_ADD); w.set(dst);
    w.get(2); w.e(OP_I64_TRUNC_F64_S); w.set(u64);
    w.get(1); w.i32(0); w.e(OP_I32_EQ); // u16be
    w.e(OP_IF, BLOCK_VOID);
    w.get(dst); w.get(u64); w.e(OP_I64_CONST, 8, OP_I64_SHR_U, OP_I32_WRAP_I64); w.store8(0);
    w.get(dst); w.get(u64); w.e(OP_I32_WRAP_I64); w.store8(1);
    w.e(OP_ELSE);
    w.get(1); w.i32(1); w.e(OP_I32_EQ); // u16le
    w.e(OP_IF, BLOCK_VOID);
    w.get(dst); w.get(u64); w.e(OP_I32_WRAP_I64); w.store16(0);
    w.e(OP_ELSE);
    w.get(1); w.i32(6); w.e(OP_I32_EQ); // u24be
    w.e(OP_IF, BLOCK_VOID);
    w.get(dst); w.get(u64); w.e(OP_I64_CONST, 16, OP_I64_SHR_U, OP_I32_WRAP_I64); w.store8(0);
    w.get(dst); w.get(u64); w.e(OP_I64_CONST, 8, OP_I64_SHR_U, OP_I32_WRAP_I64); w.store8(1);
    w.get(dst); w.get(u64); w.e(OP_I32_WRAP_I64); w.store8(2);
    w.e(OP_ELSE);
    w.get(1); w.i32(7); w.e(OP_I32_EQ); // u24le
    w.e(OP_IF, BLOCK_VOID);
    w.get(dst); w.get(u64); w.e(OP_I32_WRAP_I64); w.store8(0);
    w.get(dst); w.get(u64); w.e(OP_I64_CONST, 8, OP_I64_SHR_U, OP_I32_WRAP_I64); w.store8(1);
    w.get(dst); w.get(u64); w.e(OP_I64_CONST, 16, OP_I64_SHR_U, OP_I32_WRAP_I64); w.store8(2);
    w.e(OP_ELSE);
    w.get(1); w.i32(2); w.e(OP_I32_EQ); // u32be
    w.e(OP_IF, BLOCK_VOID);
    w.get(dst); w.get(u64); w.e(OP_I64_CONST, 24, OP_I64_SHR_U, OP_I32_WRAP_I64); w.store8(0);
    w.get(dst); w.get(u64); w.e(OP_I64_CONST, 16, OP_I64_SHR_U, OP_I32_WRAP_I64); w.store8(1);
    w.get(dst); w.get(u64); w.e(OP_I64_CONST, 8, OP_I64_SHR_U, OP_I32_WRAP_I64); w.store8(2);
    w.get(dst); w.get(u64); w.e(OP_I32_WRAP_I64); w.store8(3);
    w.e(OP_ELSE);
    w.get(1); w.i32(3); w.e(OP_I32_EQ); // u32le
    w.e(OP_IF, BLOCK_VOID);
    w.get(dst); w.get(u64); w.e(OP_I32_WRAP_I64); w.store32(0);
    w.e(OP_ELSE);
    w.get(1); w.i32(5); w.e(OP_I32_EQ); // u64le
    w.e(OP_IF, BLOCK_VOID);
    w.get(dst); w.get(u64); w.store64(0);
    w.e(OP_ELSE); // u64be
    w.i32(0); w.set(i);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.i32(8); w.e(OP_I32_LT_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dst); w.get(i); w.e(OP_I32_ADD);
    w.get(u64); w.i32(7); w.get(i); w.e(OP_I32_SUB); w.i32(3); w.e(OP_I32_SHL); w.e(OP_I64_EXTEND_I32_U, OP_I64_SHR_U, OP_I32_WRAP_I64);
    w.store8(0);
    w.get(i); w.i32(1); w.e(OP_I32_ADD); w.set(i);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.e(OP_END); w.e(OP_END); w.e(OP_END); w.e(OP_END); w.e(OP_END); w.e(OP_END); w.e(OP_END);
    w.get(p); w.get(len); w.get(nb); w.e(OP_I32_ADD); w.store32(4);
    w.get(0);
  });

  // 18. lm_str_builder_new(cap: i32) -> i32
  addFn([VAL_I32], [VAL_I32], (w) => {
    const hdr = w.allocI32();
    const dp = w.allocI32();
    w.get(0); w.i32(32); w.e(OP_I32_LT_S); w.e(OP_IF, BLOCK_VOID); w.i32(32); w.set(0); w.e(OP_END);
    w.i32(24); w.call(fns.alloc); w.set(hdr);
    w.get(0); w.call(fns.alloc); w.set(dp);
    w.get(hdr); w.i32(2); w.store32(0);
    w.get(hdr); w.i32(0); w.store32(4);
    w.get(hdr); w.get(0); w.store32(8);
    w.get(hdr); w.get(dp); w.store32(12);
    w.get(hdr); w.i32(LM_TAG); w.e(OP_I32_OR);
  });

  // 19. lm_str_builder_push_int(h: i32, val: f64) -> i32 (pure WASM decimal int formatter!)
  addFn([VAL_I32, VAL_F64], [VAL_I32], (w) => {
    const n = w.allocI32();
    const tmp = w.allocI32();
    const cnt = w.allocI32();
    w.get(1); w.f64(0); w.e(OP_F64_LT);
    w.e(OP_IF, BLOCK_VOID);
    w.get(0); w.i32(45); w.call(fns.tbuf_push_byte); w.e(OP_DROP);
    w.get(1); w.e(OP_F64_NEG); w.set(1);
    w.e(OP_END);
    w.get(1); w.e(OP_I32_TRUNC_F64_S); w.set(n);
    w.get(n); w.e(OP_I32_EQZ);
    w.e(OP_IF, BLOCK_VOID); w.get(0); w.i32(48); w.call(fns.tbuf_push_byte); w.e(OP_RETURN); w.e(OP_END);
    w.i32(16); w.call(fns.alloc); w.set(tmp);
    w.i32(0); w.set(cnt);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(n); w.i32(0); w.e(OP_I32_NE);
    w.e(OP_IF, BLOCK_VOID);
    w.get(tmp); w.get(cnt); w.e(OP_I32_ADD);
    w.get(n); w.i32(10); w.e(OP_I32_REM_U); w.i32(48); w.e(OP_I32_ADD); w.store8(0);
    w.get(n); w.i32(10); w.e(OP_I32_DIV_U); w.set(n);
    w.get(cnt); w.i32(1); w.e(OP_I32_ADD); w.set(cnt);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(cnt); w.i32(0); w.e(OP_I32_GT_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(cnt); w.i32(1); w.e(OP_I32_SUB); w.set(cnt);
    w.get(0); w.get(tmp); w.get(cnt); w.e(OP_I32_ADD); w.load8u(0); w.call(fns.tbuf_push_byte); w.e(OP_DROP);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.get(0);
  });

  // 20. lm_str_builder_push_hex(h: i32, val: f64) -> i32
  addFn([VAL_I32, VAL_F64], [VAL_I32], (w) => {
    const n = w.allocI32();
    const tmp = w.allocI32();
    const cnt = w.allocI32();
    const d = w.allocI32();
    w.get(1); w.e(OP_I64_TRUNC_F64_S, OP_I32_WRAP_I64); w.set(n);
    w.get(n); w.e(OP_I32_EQZ);
    w.e(OP_IF, BLOCK_VOID); w.get(0); w.i32(48); w.call(fns.tbuf_push_byte); w.e(OP_RETURN); w.e(OP_END);
    w.i32(16); w.call(fns.alloc); w.set(tmp);
    w.i32(0); w.set(cnt);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(n); w.i32(0); w.e(OP_I32_NE);
    w.e(OP_IF, BLOCK_VOID);
    w.get(n); w.i32(15); w.e(OP_I32_AND); w.set(d);
    w.get(tmp); w.get(cnt); w.e(OP_I32_ADD);
    w.get(d); w.i32(10); w.e(OP_I32_LT_U);
    w.e(OP_IF, VAL_I32); w.get(d); w.i32(48); w.e(OP_I32_ADD);
    w.e(OP_ELSE); w.get(d); w.i32(87); w.e(OP_I32_ADD); w.e(OP_END);
    w.store8(0);
    w.get(n); w.i32(4); w.e(OP_I32_SHR_U); w.set(n);
    w.get(cnt); w.i32(1); w.e(OP_I32_ADD); w.set(cnt);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(cnt); w.i32(0); w.e(OP_I32_GT_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(cnt); w.i32(1); w.e(OP_I32_SUB); w.set(cnt);
    w.get(0); w.get(tmp); w.get(cnt); w.e(OP_I32_ADD); w.load8u(0); w.call(fns.tbuf_push_byte); w.e(OP_DROP);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.get(0);
  });

  // 21. lm_str_builder_str(h: i32) -> i32 (returns zero-copy LmStr kind=5 in linear memory — ZERO JS calls!)
  addFn([VAL_I32], [VAL_I32], (w) => {
    const p = w.allocI32();
    const kind = w.allocI32();
    const hdr = w.allocI32();
    // Fallback for JS-host byte buffers (e.g. Uint8Array from bytes.base64.url.decode):
    // copy UTF-8 bytes into linear-memory LmStr (kind=5) via imp.lm_copy_bytes.
    w.get(0); w.i32(LM_TAG); w.e(OP_I32_AND); w.e(OP_I32_EQZ);
    w.e(OP_IF, BLOCK_VOID);
    const blen = w.allocI32();
    const dp = w.allocI32();
    w.get(0); w.i32(0); w.i32(0); w.call(imp.lm_copy_bytes); w.set(blen);
    w.get(blen); w.call(fns.alloc); w.set(dp);
    w.get(blen); w.i32(0); w.e(OP_I32_GT_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(0); w.get(dp); w.get(blen); w.call(imp.lm_copy_bytes); w.e(OP_DROP);
    w.e(OP_END);
    w.i32(16); w.call(fns.alloc); w.set(hdr);
    w.get(hdr); w.i32(5); w.store32(0);
    w.get(hdr); w.get(blen); w.store32(4);
    w.get(hdr); w.get(dp); w.store32(8);
    w.get(hdr); w.i32(0); w.store32(12);
    w.get(hdr); w.i32(LM_TAG); w.e(OP_I32_OR); w.e(OP_RETURN);
    w.e(OP_END);
    w.get(0); w.i32(LM_PTR_MASK); w.e(OP_I32_AND); w.set(p);
    w.get(p); w.load32(0); w.set(kind);
    const slen = w.allocI32();
    const sdp = w.allocI32();
    w.get(p); w.load32(4); w.set(slen);
    w.i32(16); w.call(fns.alloc); w.set(hdr);
    w.get(hdr); w.i32(5); w.store32(0);
    w.get(hdr); w.get(slen); w.store32(4);
    w.get(kind); w.i32(2); w.e(OP_I32_EQ);
    w.e(OP_IF, BLOCK_VOID);
    w.get(hdr); w.get(p); w.load32(12); w.store32(8);
    w.e(OP_ELSE);
    // Copy mutable TypedBuf bytes so subsequent in-place consume()/extend() cannot alias the string!
    w.get(slen); w.call(fns.alloc); w.set(sdp);
    w.get(slen); w.i32(0); w.e(OP_I32_GT_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(sdp); w.get(p); w.load32(16); w.get(slen); w.memCopy();
    w.e(OP_END);
    w.get(hdr); w.get(sdp); w.store32(8);
    w.e(OP_END);
    w.get(hdr); w.i32(0); w.store32(12);
    w.get(hdr); w.i32(LM_TAG); w.e(OP_I32_OR);
  });

  // 22. lm_cursor_new(inputH: i32) -> i32
  addFn([VAL_I32], [VAL_I32], (w) => {
    const hdr = w.allocI32();
    const blen = w.allocI32();
    const dp = w.allocI32();
    w.i32(24); w.call(fns.alloc); w.set(hdr);
    // Zero-copy if inputH is already a linear-memory TypedBuf(u8) (kind=1) or LmStr (kind=5)!
    w.get(0); w.i32(LM_TAG); w.e(OP_I32_AND);
    w.e(OP_IF, BLOCK_VOID);
    const sp = w.allocI32();
    const sk = w.allocI32();
    w.get(0); w.i32(LM_PTR_MASK); w.e(OP_I32_AND); w.set(sp);
    w.get(sp); w.load32(0); w.set(sk);
    w.get(sk); w.i32(1); w.e(OP_I32_EQ);
    w.e(OP_IF, BLOCK_VOID);
    w.get(hdr); w.i32(3); w.store32(0);
    w.get(hdr); w.i32(0); w.store32(4);
    w.get(hdr); w.get(sp); w.load32(4); w.store32(8);
    w.get(hdr); w.get(sp); w.load32(16); w.store32(12);
    w.get(hdr); w.i32(LM_TAG); w.e(OP_I32_OR); w.e(OP_RETURN);
    w.e(OP_END);
    w.get(sk); w.i32(5); w.e(OP_I32_EQ);
    w.e(OP_IF, BLOCK_VOID);
    w.get(hdr); w.i32(3); w.store32(0);
    w.get(hdr); w.i32(0); w.store32(4);
    w.get(hdr); w.get(sp); w.load32(4); w.store32(8);
    w.get(hdr); w.get(sp); w.load32(8); w.store32(12);
    w.get(hdr); w.i32(LM_TAG); w.e(OP_I32_OR); w.e(OP_RETURN);
    w.e(OP_END);
    w.e(OP_END);
    w.get(0); w.i32(0); w.i32(0); w.call(imp.lm_copy_bytes); w.set(blen);
    w.get(blen); w.call(fns.alloc); w.set(dp);
    w.get(blen); w.i32(0); w.e(OP_I32_GT_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(0); w.get(dp); w.get(blen); w.call(imp.lm_copy_bytes); w.e(OP_DROP);
    w.e(OP_END);
    w.get(hdr); w.i32(3); w.store32(0);
    w.get(hdr); w.i32(0); w.store32(4);
    w.get(hdr); w.get(blen); w.store32(8);
    w.get(hdr); w.get(dp); w.store32(12);
    w.get(hdr); w.i32(LM_TAG); w.e(OP_I32_OR);
  });

  // 23. lm_cursor_peek_byte(h: i32) -> i32
  addFn([VAL_I32], [VAL_I32], (w) => {
    const p = w.allocI32();
    const pos = w.allocI32();
    w.get(0); w.i32(LM_PTR_MASK); w.e(OP_I32_AND); w.set(p);
    w.get(p); w.load32(4); w.tee(pos); w.get(p); w.load32(8); w.e(OP_I32_GE_U);
    w.e(OP_IF, BLOCK_VOID); w.i32(-1); w.e(OP_RETURN); w.e(OP_END);
    w.get(p); w.load32(12); w.get(pos); w.e(OP_I32_ADD); w.load8u(0);
  });

  // 24. lm_cursor_next_byte(h: i32) -> i32
  addFn([VAL_I32], [VAL_I32], (w) => {
    const p = w.allocI32();
    const pos = w.allocI32();
    w.get(0); w.i32(LM_PTR_MASK); w.e(OP_I32_AND); w.set(p);
    w.get(p); w.load32(4); w.tee(pos); w.get(p); w.load32(8); w.e(OP_I32_GE_U);
    w.e(OP_IF, BLOCK_VOID); w.i32(-1); w.e(OP_RETURN); w.e(OP_END);
    w.get(p); w.get(pos); w.i32(1); w.e(OP_I32_ADD); w.store32(4);
    w.get(p); w.load32(12); w.get(pos); w.e(OP_I32_ADD); w.load8u(0);
  });

  // 25. lm_cursor_skip_ws(h: i32) -> i32 (16B/iter WASM v128 SIMD!)
  addFn([VAL_I32], [VAL_I32], (w) => {
    const p = w.allocI32();
    const pos = w.allocI32();
    const start = w.allocI32();
    const len = w.allocI32();
    const dp = w.allocI32();
    const ch = w.allocI32();
    const mask = w.allocI32();
    const v = w.allocV128();
    const vsp = w.allocV128();
    const vtb = w.allocV128();
    const vlf = w.allocV128();
    const vcr = w.allocV128();
    w.get(0); w.i32(LM_PTR_MASK); w.e(OP_I32_AND); w.set(p);
    w.get(p); w.load32(4); w.tee(pos); w.set(start);
    w.get(p); w.load32(8); w.set(len);
    w.get(p); w.load32(12); w.set(dp);
    // SIMD 16-byte whitespace loop
    w.get(pos); w.i32(16); w.e(OP_I32_ADD); w.get(len); w.e(OP_I32_LE_U);
    w.e(OP_IF, BLOCK_VOID);
    w.i32(32); w.i8x16Splat(); w.set(vsp);
    w.i32(9); w.i8x16Splat(); w.set(vtb);
    w.i32(10); w.i8x16Splat(); w.set(vlf);
    w.i32(13); w.i8x16Splat(); w.set(vcr);
    w.e(OP_BLOCK, BLOCK_VOID);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(pos); w.i32(16); w.e(OP_I32_ADD); w.get(len); w.e(OP_I32_GT_U); w.e(OP_BR_IF, 1);
    w.get(dp); w.get(pos); w.e(OP_I32_ADD); w.v128Load(0); w.set(v);
    w.get(v); w.get(vsp); w.i8x16Eq();
    w.get(v); w.get(vtb); w.i8x16Eq(); w.v128Or();
    w.get(v); w.get(vlf); w.i8x16Eq(); w.v128Or();
    w.get(v); w.get(vcr); w.i8x16Eq(); w.v128Or();
    w.i8x16Bitmask(); w.tee(mask); w.i32(0xffff); w.e(OP_I32_NE);
    w.e(OP_IF, BLOCK_VOID);
    // Found non-ws inside chunk: pos += ctz(~mask)
    w.get(pos); w.get(mask); w.i32(-1); w.e(OP_I32_XOR); w.i32Ctz(); w.e(OP_I32_ADD); w.set(pos);
    w.get(p); w.get(pos); w.store32(4);
    w.get(pos); w.get(start); w.e(OP_I32_SUB); w.e(OP_RETURN);
    w.e(OP_END);
    w.get(pos); w.i32(16); w.e(OP_I32_ADD); w.set(pos);
    w.e(OP_BR, 0);
    w.e(OP_END);
    w.e(OP_END);
    w.e(OP_END);
    // Scalar tail (< 16 bytes)
    w.e(OP_BLOCK, BLOCK_VOID);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(pos); w.get(len); w.e(OP_I32_GE_U); w.e(OP_BR_IF, 1);
    w.get(dp); w.get(pos); w.e(OP_I32_ADD); w.load8u(0); w.set(ch);
    w.get(ch); w.i32(32); w.e(OP_I32_EQ);
    w.get(ch); w.i32(9); w.e(OP_I32_EQ); w.e(OP_I32_OR);
    w.get(ch); w.i32(10); w.e(OP_I32_EQ); w.e(OP_I32_OR);
    w.get(ch); w.i32(13); w.e(OP_I32_EQ); w.e(OP_I32_OR);
    w.e(OP_I32_EQZ); w.e(OP_BR_IF, 1);
    w.get(pos); w.i32(1); w.e(OP_I32_ADD); w.set(pos);
    w.e(OP_BR, 0);
    w.e(OP_END);
    w.e(OP_END);
    w.get(p); w.get(pos); w.store32(4);
    w.get(pos); w.get(start); w.e(OP_I32_SUB);
  });

  // 26. lm_cursor_skip_until(h: i32, targetByte: i32) -> i32 (16B/iter WASM v128 SIMD!)
  addFn([VAL_I32, VAL_I32], [VAL_I32], (w) => {
    const p = w.allocI32();
    const pos = w.allocI32();
    const len = w.allocI32();
    const dp = w.allocI32();
    const mask = w.allocI32();
    const vn = w.allocV128();
    w.get(0); w.i32(LM_PTR_MASK); w.e(OP_I32_AND); w.set(p);
    w.get(p); w.load32(4); w.set(pos);
    w.get(p); w.load32(8); w.set(len);
    w.get(p); w.load32(12); w.set(dp);
    w.get(1); w.i32(255); w.e(OP_I32_AND); w.set(1);
    // SIMD 16-byte needle scan
    w.get(pos); w.i32(16); w.e(OP_I32_ADD); w.get(len); w.e(OP_I32_LE_U);
    w.e(OP_IF, BLOCK_VOID);
    w.get(1); w.i8x16Splat(); w.set(vn);
    w.e(OP_BLOCK, BLOCK_VOID);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(pos); w.i32(16); w.e(OP_I32_ADD); w.get(len); w.e(OP_I32_GT_U); w.e(OP_BR_IF, 1);
    w.get(dp); w.get(pos); w.e(OP_I32_ADD); w.v128Load(0); w.get(vn); w.i8x16Eq(); w.i8x16Bitmask(); w.tee(mask);
    w.e(OP_IF, BLOCK_VOID);
    w.get(pos); w.get(mask); w.i32Ctz(); w.e(OP_I32_ADD); w.set(pos);
    w.get(p); w.get(pos); w.store32(4);
    w.get(pos); w.e(OP_RETURN);
    w.e(OP_END);
    w.get(pos); w.i32(16); w.e(OP_I32_ADD); w.set(pos);
    w.e(OP_BR, 0);
    w.e(OP_END);
    w.e(OP_END);
    w.e(OP_END);
    // Scalar tail (< 16 bytes)
    w.e(OP_BLOCK, BLOCK_VOID);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(pos); w.get(len); w.e(OP_I32_GE_U); w.e(OP_BR_IF, 1);
    w.get(dp); w.get(pos); w.e(OP_I32_ADD); w.load8u(0); w.get(1); w.e(OP_I32_EQ); w.e(OP_BR_IF, 1);
    w.get(pos); w.i32(1); w.e(OP_I32_ADD); w.set(pos);
    w.e(OP_BR, 0);
    w.e(OP_END);
    w.e(OP_END);
    w.get(p); w.get(pos); w.store32(4);
    w.get(pos);
  });

  // 27. lm_cursor_eat(h: i32, patH: i32) -> i32 (1=matched & advanced, 0=no)
  addFn([VAL_I32, VAL_I32], [VAL_I32], (w) => {
    const p = w.allocI32();
    const pos = w.allocI32();
    const len = w.allocI32();
    const dp = w.allocI32();
    const plen = w.allocI32();
    const pbuf = w.allocI32();
    const i = w.allocI32();
    w.get(0); w.i32(LM_PTR_MASK); w.e(OP_I32_AND); w.set(p);
    w.get(p); w.load32(4); w.set(pos);
    w.get(p); w.load32(8); w.set(len);
    w.get(p); w.load32(12); w.set(dp);
    // Fast zero-JS-call path when patH is an LmStr (kind == 5)!
    w.get(1); w.i32(LM_TAG); w.e(OP_I32_AND);
    w.e(OP_IF, BLOCK_VOID);
    const pp = w.allocI32();
    w.get(1); w.i32(LM_PTR_MASK); w.e(OP_I32_AND); w.set(pp);
    w.get(pp); w.load32(0); w.i32(5); w.e(OP_I32_EQ);
    w.e(OP_IF, BLOCK_VOID);
    w.get(pp); w.load32(4); w.set(plen);
    w.get(pp); w.load32(8); w.set(pbuf);
    w.get(pos); w.get(plen); w.e(OP_I32_ADD); w.get(len); w.e(OP_I32_GT_U);
    w.e(OP_IF, BLOCK_VOID); w.i32(0); w.e(OP_RETURN); w.e(OP_END);
    w.i32(0); w.set(i);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.get(plen); w.e(OP_I32_LT_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dp); w.get(pos); w.get(i); w.e(OP_I32_ADD); w.e(OP_I32_ADD); w.load8u(0);
    w.get(pbuf); w.get(i); w.e(OP_I32_ADD); w.load8u(0);
    w.e(OP_I32_NE);
    w.e(OP_IF, BLOCK_VOID); w.i32(0); w.e(OP_RETURN); w.e(OP_END);
    w.get(i); w.i32(1); w.e(OP_I32_ADD); w.set(i);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.get(p); w.get(pos); w.get(plen); w.e(OP_I32_ADD); w.store32(4);
    w.i32(1); w.e(OP_RETURN);
    w.e(OP_END);
    w.e(OP_END);
    w.get(1); w.i32(0); w.i32(0); w.call(imp.lm_copy_bytes); w.set(plen);
    w.get(pos); w.get(plen); w.e(OP_I32_ADD); w.get(len); w.e(OP_I32_GT_U);
    w.e(OP_IF, BLOCK_VOID); w.i32(0); w.e(OP_RETURN); w.e(OP_END);
    w.get(plen); w.call(fns.alloc); w.set(pbuf);
    w.get(1); w.get(pbuf); w.get(plen); w.call(imp.lm_copy_bytes); w.e(OP_DROP);
    w.i32(0); w.set(i);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.get(plen); w.e(OP_I32_LT_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dp); w.get(pos); w.get(i); w.e(OP_I32_ADD); w.e(OP_I32_ADD); w.load8u(0);
    w.get(pbuf); w.get(i); w.e(OP_I32_ADD); w.load8u(0);
    w.e(OP_I32_NE);
    w.e(OP_IF, BLOCK_VOID); w.i32(0); w.e(OP_RETURN); w.e(OP_END);
    w.get(i); w.i32(1); w.e(OP_I32_ADD); w.set(i);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.get(p); w.get(pos); w.get(plen); w.e(OP_I32_ADD); w.store32(4);
    w.i32(1);
  });

  // 28. lm_cursor_take_until(h: i32, b: i32) -> i32 (zero-copy LmStr handle!)
  addFn([VAL_I32, VAL_I32], [VAL_I32], (w) => {
    const p = w.allocI32();
    const start = w.allocI32();
    const end = w.allocI32();
    const hdr = w.allocI32();
    w.get(0); w.i32(LM_PTR_MASK); w.e(OP_I32_AND); w.set(p);
    w.get(p); w.load32(4); w.set(start);
    w.get(0); w.get(1); w.call(fns.cursor_skip_until); w.set(end);
    w.i32(16); w.call(fns.alloc); w.set(hdr);
    w.get(hdr); w.i32(5); w.store32(0);
    w.get(hdr); w.get(end); w.get(start); w.e(OP_I32_SUB); w.store32(4);
    w.get(hdr); w.get(p); w.load32(12); w.get(start); w.e(OP_I32_ADD); w.store32(8);
    w.get(hdr); w.i32(0); w.store32(12);
    w.get(hdr); w.i32(LM_TAG); w.e(OP_I32_OR);
  });

  // 29. lm_cursor_slice(h: i32, lo: i32, hi: i32) -> i32 (zero-copy LmStr handle!)
  addFn([VAL_I32, VAL_I32, VAL_I32], [VAL_I32], (w) => {
    const p = w.allocI32();
    const len = w.allocI32();
    const hdr = w.allocI32();
    w.get(0); w.i32(LM_PTR_MASK); w.e(OP_I32_AND); w.set(p);
    w.get(p); w.load32(8); w.set(len);
    w.get(1); w.i32(0); w.e(OP_I32_LT_S); w.e(OP_IF, BLOCK_VOID); w.i32(0); w.set(1); w.e(OP_END);
    w.get(2); w.get(len); w.e(OP_I32_GT_S); w.e(OP_IF, BLOCK_VOID); w.get(len); w.set(2); w.e(OP_END);
    w.get(2); w.get(1); w.e(OP_I32_LT_S); w.e(OP_IF, BLOCK_VOID); w.get(1); w.set(2); w.e(OP_END);
    w.i32(16); w.call(fns.alloc); w.set(hdr);
    w.get(hdr); w.i32(5); w.store32(0);
    w.get(hdr); w.get(2); w.get(1); w.e(OP_I32_SUB); w.store32(4);
    w.get(hdr); w.get(p); w.load32(12); w.get(1); w.e(OP_I32_ADD); w.store32(8);
    w.get(hdr); w.i32(0); w.store32(12);
    w.get(hdr); w.i32(LM_TAG); w.e(OP_I32_OR);
  });

  // 30. lm_val_len_fast(h: i32) -> i32  (returns -1 if not linear-memory so caller calls FN.val_len)
  addFn([VAL_I32], [VAL_I32], (w) => {
    const p = w.allocI32();
    const kind = w.allocI32();
    w.get(0); w.i32(LM_TAG); w.e(OP_I32_AND); w.e(OP_I32_EQZ);
    w.e(OP_IF, BLOCK_VOID); w.i32(-1); w.e(OP_RETURN); w.e(OP_END);
    w.get(0); w.i32(LM_PTR_MASK); w.e(OP_I32_AND); w.set(p);
    w.get(p); w.load32(0); w.set(kind);
    w.get(kind); w.i32(3); w.e(OP_I32_EQ); // Cursor: len is at +8
    w.e(OP_IF, BLOCK_VOID); w.get(p); w.load32(8); w.e(OP_RETURN); w.e(OP_END);
    w.get(kind); w.i32(4); w.e(OP_I32_EQ); // Struct: nfields is at +8
    w.e(OP_IF, BLOCK_VOID); w.get(p); w.load32(8); w.e(OP_RETURN); w.e(OP_END);
    w.get(p); w.load32(4); // TypedBuf, StrBuilder, LmStr: len is at +4
  });

  // 31. lm_str_byte(h: i32, idx: i32) -> i32  (Rank 9: ZERO JS calls for LmStr.byte(i)!)
  addFn([VAL_I32, VAL_I32], [VAL_I32], (w) => {
    const p = w.allocI32();
    w.get(0); w.i32(LM_TAG); w.e(OP_I32_AND);
    w.e(OP_IF, BLOCK_VOID);
    w.get(0); w.i32(LM_PTR_MASK); w.e(OP_I32_AND); w.set(p);
    w.get(p); w.load32(0); w.i32(5); w.e(OP_I32_EQ);
    w.e(OP_IF, BLOCK_VOID);
    w.get(1); w.get(p); w.load32(4); w.e(OP_I32_GE_U);
    w.e(OP_IF, BLOCK_VOID); w.i32(-1); w.e(OP_RETURN); w.e(OP_END);
    w.get(p); w.load32(8); w.get(1); w.e(OP_I32_ADD); w.load8u(0); w.e(OP_RETURN);
    w.e(OP_END);
    w.e(OP_END);
    w.get(0); w.get(1); w.call(imp.str_char_code);
  });

  // 32. lm_str_eq(a: i32, b: i32) -> i32 (Rank 9: pure WASM 4-byte word compare for LmStr == LmStr!)
  addFn([VAL_I32, VAL_I32], [VAL_I32], (w) => {
    const pa = w.allocI32();
    const pb = w.allocI32();
    const la = w.allocI32();
    const da = w.allocI32();
    const db = w.allocI32();
    const i = w.allocI32();
    w.get(0); w.i32(LM_TAG); w.e(OP_I32_AND);
    w.get(1); w.i32(LM_TAG); w.e(OP_I32_AND); w.e(OP_I32_AND);
    w.e(OP_IF, BLOCK_VOID);
    w.get(0); w.i32(LM_PTR_MASK); w.e(OP_I32_AND); w.set(pa);
    w.get(1); w.i32(LM_PTR_MASK); w.e(OP_I32_AND); w.set(pb);
    w.get(pa); w.load32(0); w.i32(5); w.e(OP_I32_EQ);
    w.get(pb); w.load32(0); w.i32(5); w.e(OP_I32_EQ); w.e(OP_I32_AND);
    w.e(OP_IF, BLOCK_VOID);
    w.get(pa); w.load32(4); w.tee(la); w.get(pb); w.load32(4); w.e(OP_I32_NE);
    w.e(OP_IF, BLOCK_VOID); w.i32(0); w.e(OP_RETURN); w.e(OP_END);
    w.get(pa); w.load32(8); w.set(da);
    w.get(pb); w.load32(8); w.set(db);
    w.i32(0); w.set(i);
    // 16-byte WASM v128 SIMD compare loop
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.i32(16); w.e(OP_I32_ADD); w.get(la); w.e(OP_I32_LE_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(da); w.get(i); w.e(OP_I32_ADD); w.v128Load(0);
    w.get(db); w.get(i); w.e(OP_I32_ADD); w.v128Load(0);
    w.i8x16Eq(); w.i8x16AllTrue();
    w.e(OP_I32_EQZ);
    w.e(OP_IF, BLOCK_VOID); w.i32(0); w.e(OP_RETURN); w.e(OP_END);
    w.get(i); w.i32(16); w.e(OP_I32_ADD); w.set(i);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    // 4-byte word compare loop
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.i32(4); w.e(OP_I32_ADD); w.get(la); w.e(OP_I32_LE_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(da); w.get(i); w.e(OP_I32_ADD); w.load32(0);
    w.get(db); w.get(i); w.e(OP_I32_ADD); w.load32(0);
    w.e(OP_I32_NE);
    w.e(OP_IF, BLOCK_VOID); w.i32(0); w.e(OP_RETURN); w.e(OP_END);
    w.get(i); w.i32(4); w.e(OP_I32_ADD); w.set(i);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    // Tail byte compare
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.get(la); w.e(OP_I32_LT_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(da); w.get(i); w.e(OP_I32_ADD); w.load8u(0);
    w.get(db); w.get(i); w.e(OP_I32_ADD); w.load8u(0);
    w.e(OP_I32_NE);
    w.e(OP_IF, BLOCK_VOID); w.i32(0); w.e(OP_RETURN); w.e(OP_END);
    w.get(i); w.i32(1); w.e(OP_I32_ADD); w.set(i);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.i32(1); w.e(OP_RETURN);
    w.e(OP_END);
    w.e(OP_END);
    // Fallback to host bin_op("==")
    w.i32(6); // BIN_OP_CODES["=="] == 6
    w.get(0); w.get(1); w.call(imp.bin_op); w.call(imp.is_truthy);
  });

  // 33. lm_tbuf_sum_f64(h: i32) -> f64 (Rank 14: 128-bit WASM SIMD v128 reduction for i32[] & f64[]!)
  addFn([VAL_I32], [VAL_F64], (w) => {
    const p = w.allocI32();
    const len = w.allocI32();
    const ek = w.allocI32();
    const dp = w.allocI32();
    const i = w.allocI32();
    const acc = w.allocF64();
    const vsum = w.allocV128();
    const vtmp = w.allocV128();
    const isum = w.allocI32();
    const lsum = w.allocI64();
    w.get(0); w.i32(LM_PTR_MASK); w.e(OP_I32_AND); w.set(p);
    w.get(p); w.load32(4); w.set(len);
    w.get(p); w.load32(12); w.set(ek);
    w.get(p); w.load32(16); w.set(dp);
    // SIMD u8[] path (16 x u8 per v128.load + extadd_pairwise -> i32x4.add!)
    w.get(ek); w.i32(0); w.e(OP_I32_EQ);
    w.e(OP_IF, BLOCK_VOID);
    w.v128ConstZero(); w.set(vsum);
    w.i32(0); w.set(i);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.i32(16); w.e(OP_I32_ADD); w.get(len); w.e(OP_I32_LE_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(vsum);
    w.get(dp); w.get(i); w.e(OP_I32_ADD); w.v128Load(0);
    w.i16x8ExtaddU8(); w.i32x4ExtaddU16();
    w.i32x4Add(); w.set(vsum);
    w.get(i); w.i32(16); w.e(OP_I32_ADD); w.set(i);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.get(vsum); w.i32x4Extract(0); w.e(OP_I64_EXTEND_I32_U);
    w.get(vsum); w.i32x4Extract(1); w.e(OP_I64_EXTEND_I32_U); w.e(OP_I64_ADD);
    w.get(vsum); w.i32x4Extract(2); w.e(OP_I64_EXTEND_I32_U); w.e(OP_I64_ADD);
    w.get(vsum); w.i32x4Extract(3); w.e(OP_I64_EXTEND_I32_U); w.e(OP_I64_ADD);
    w.set(lsum);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.get(len); w.e(OP_I32_LT_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(lsum); w.get(dp); w.get(i); w.e(OP_I32_ADD); w.load8u(0); w.e(OP_I64_EXTEND_I32_U, OP_I64_ADD); w.set(lsum);
    w.get(i); w.i32(1); w.e(OP_I32_ADD); w.set(i);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.get(lsum); w.e(OP_F64_CONVERT_I64_U); w.e(OP_RETURN);
    w.e(OP_END);
    // SIMD u32[] path (4 x u32 -> 2 x i64x2.add, exact 64-bit unsigned sum!)
    w.get(ek); w.i32(4); w.e(OP_I32_EQ);
    w.e(OP_IF, BLOCK_VOID);
    w.v128ConstZero(); w.set(vsum);
    w.i32(0); w.set(i);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.i32(4); w.e(OP_I32_ADD); w.get(len); w.e(OP_I32_LE_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dp); w.get(i); w.i32(2); w.e(OP_I32_SHL); w.e(OP_I32_ADD); w.v128Load(0); w.set(vtmp);
    w.get(vsum); w.get(vtmp); w.i64x2ExtendLowI32U(); w.i64x2Add();
    w.get(vtmp); w.i64x2ExtendHighI32U(); w.i64x2Add(); w.set(vsum);
    w.get(i); w.i32(4); w.e(OP_I32_ADD); w.set(i);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.get(vsum); w.i64x2Extract(0);
    w.get(vsum); w.i64x2Extract(1); w.e(OP_I64_ADD);
    w.set(lsum);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.get(len); w.e(OP_I32_LT_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(lsum); w.get(dp); w.get(i); w.i32(2); w.e(OP_I32_SHL); w.e(OP_I32_ADD); w.load32(0); w.e(OP_I64_EXTEND_I32_U, OP_I64_ADD); w.set(lsum);
    w.get(i); w.i32(1); w.e(OP_I32_ADD); w.set(i);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.get(lsum); w.e(OP_F64_CONVERT_I64_U); w.e(OP_RETURN);
    w.e(OP_END);
    // SIMD i32[] path (4 x i32 per v128.load + i32x4.add!)
    w.get(ek); w.i32(5); w.e(OP_I32_EQ);
    w.e(OP_IF, BLOCK_VOID);
    w.v128ConstZero(); w.set(vsum);
    w.i32(0); w.set(i);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.i32(4); w.e(OP_I32_ADD); w.get(len); w.e(OP_I32_LE_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(vsum); w.get(dp); w.get(i); w.i32(2); w.e(OP_I32_SHL); w.e(OP_I32_ADD); w.v128Load(0);
    w.i32x4Add(); w.set(vsum);
    w.get(i); w.i32(4); w.e(OP_I32_ADD); w.set(i);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.get(vsum); w.i32x4Extract(0);
    w.get(vsum); w.i32x4Extract(1); w.e(OP_I32_ADD);
    w.get(vsum); w.i32x4Extract(2); w.e(OP_I32_ADD);
    w.get(vsum); w.i32x4Extract(3); w.e(OP_I32_ADD);
    w.set(isum);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.get(len); w.e(OP_I32_LT_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(isum); w.get(dp); w.get(i); w.i32(2); w.e(OP_I32_SHL); w.e(OP_I32_ADD); w.load32(0); w.e(OP_I32_ADD); w.set(isum);
    w.get(i); w.i32(1); w.e(OP_I32_ADD); w.set(i);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.get(isum); w.e(OP_F64_CONVERT_I32_S); w.e(OP_RETURN);
    w.e(OP_END);
    // SIMD f64[] path (2 x f64 per v128.load + f64x2.add!)
    w.get(ek); w.i32(9); w.e(OP_I32_EQ);
    w.e(OP_IF, BLOCK_VOID);
    w.v128ConstZero(); w.set(vsum);
    w.i32(0); w.set(i);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.i32(2); w.e(OP_I32_ADD); w.get(len); w.e(OP_I32_LE_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(vsum); w.get(dp); w.get(i); w.i32(3); w.e(OP_I32_SHL); w.e(OP_I32_ADD); w.v128Load(0);
    w.f64x2Add(); w.set(vsum);
    w.get(i); w.i32(2); w.e(OP_I32_ADD); w.set(i);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.get(vsum); w.f64x2Extract(0);
    w.get(vsum); w.f64x2Extract(1); w.e(OP_F64_ADD);
    w.set(acc);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.get(len); w.e(OP_I32_LT_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(acc); w.get(dp); w.get(i); w.i32(3); w.e(OP_I32_SHL); w.e(OP_I32_ADD); w.loadF64(0); w.e(OP_F64_ADD); w.set(acc);
    w.get(i); w.i32(1); w.e(OP_I32_ADD); w.set(i);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.get(acc); w.e(OP_RETURN);
    w.e(OP_END);
    // SIMD f32[] path (ek == 8: 4 x f32 -> 2 x f64x2.promote_low_f32x4 + f64x2.add, exact f64 sum!)
    w.get(ek); w.i32(8); w.e(OP_I32_EQ);
    w.e(OP_IF, BLOCK_VOID);
    w.v128ConstZero(); w.set(vsum);
    w.i32(0); w.set(i);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.i32(4); w.e(OP_I32_ADD); w.get(len); w.e(OP_I32_LE_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dp); w.get(i); w.i32(2); w.e(OP_I32_SHL); w.e(OP_I32_ADD); w.v128Load(0); w.set(vtmp);
    w.get(vsum); w.get(vtmp); w.f64x2PromoteLowF32x4(); w.f64x2Add();
    w.get(vtmp); w.get(vtmp); w.i8x16ShuffleHi64(); w.f64x2PromoteLowF32x4(); w.f64x2Add(); w.set(vsum);
    w.get(i); w.i32(4); w.e(OP_I32_ADD); w.set(i);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.get(vsum); w.f64x2Extract(0);
    w.get(vsum); w.f64x2Extract(1); w.e(OP_F64_ADD);
    w.set(acc);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.get(len); w.e(OP_I32_LT_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(acc); w.get(dp); w.get(i); w.i32(2); w.e(OP_I32_SHL); w.e(OP_I32_ADD); w.loadF32(0); w.e(OP_F64_PROMOTE_F32, OP_F64_ADD); w.set(acc);
    w.get(i); w.i32(1); w.e(OP_I32_ADD); w.set(i);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.get(acc); w.e(OP_RETURN);
    w.e(OP_END);
    // Generic scalar fallback
    w.f64(0); w.set(acc);
    w.i32(0); w.set(i);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.get(len); w.e(OP_I32_LT_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(acc); w.get(0); w.get(i); w.call(fns.tbuf_get_f64); w.e(OP_F64_ADD); w.set(acc);
    w.get(i); w.i32(1); w.e(OP_I32_ADD); w.set(i);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.get(acc);
  });

  // 34. lm_tbuf_consume(h: i32, n: i32) -> i32 (in-place O(1)/memmove prefix consumption!)
  addFn([VAL_I32, VAL_I32], [VAL_I32], (w) => {
    const p = w.allocI32();
    const len = w.allocI32();
    const es = w.allocI32();
    const rem = w.allocI32();
    const dp = w.allocI32();
    w.get(0); w.i32(LM_TAG); w.e(OP_I32_AND); w.e(OP_I32_EQZ);
    w.e(OP_IF, BLOCK_VOID);
    w.get(0); w.get(1); w.i32(0x7fffffff); w.call(imp.str_slice3); w.e(OP_RETURN);
    w.e(OP_END);
    w.get(1); w.i32(0); w.e(OP_I32_LE_S);
    w.e(OP_IF, BLOCK_VOID); w.get(0); w.e(OP_RETURN); w.e(OP_END);
    w.get(0); w.i32(LM_PTR_MASK); w.e(OP_I32_AND); w.set(p);
    w.get(p); w.load32(4); w.set(len);
    w.get(1); w.get(len); w.e(OP_I32_GE_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(p); w.i32(0); w.store32(4);
    w.get(0); w.e(OP_RETURN);
    w.e(OP_END);
    w.get(len); w.get(1); w.e(OP_I32_SUB); w.set(rem);
    w.get(p); w.load32(12); w.call(fns.elem_size); w.set(es);
    w.get(p); w.load32(16); w.set(dp);
    w.get(dp);
    w.get(dp); w.get(1); w.get(es); w.e(OP_I32_MUL); w.e(OP_I32_ADD);
    w.get(rem); w.get(es); w.e(OP_I32_MUL);
    w.memCopy();
    w.get(p); w.get(rem); w.store32(4);
    w.get(0);
  });

  // 35. lm_tbuf_avg_h(h: i32) -> i32 (returns null on empty, else box_f64(sum / len) using v128 sum!)
  addFn([VAL_I32], [VAL_I32], (w) => {
    const p = w.allocI32();
    const len = w.allocI32();
    w.get(0); w.i32(LM_PTR_MASK); w.e(OP_I32_AND); w.set(p);
    w.get(p); w.load32(4); w.tee(len); w.e(OP_I32_EQZ);
    w.e(OP_IF, BLOCK_VOID);
    w.call(imp.null_const); w.e(OP_RETURN);
    w.e(OP_END);
    w.get(0); w.call(fns.tbuf_sum_f64);
    w.get(len); w.e(OP_F64_CONVERT_I32_S, OP_F64_DIV);
    w.call(imp.box_f64);
  });

  // 36. lm_tbuf_minmax_h(h: i32, isMax: i32) -> i32 (128-bit WASM SIMD v128 min/max for u8[], i32[], u32[], f64[]!)
  addFn([VAL_I32, VAL_I32], [VAL_I32], (w) => {
    const p = w.allocI32();
    const len = w.allocI32();
    const ek = w.allocI32();
    const dp = w.allocI32();
    const i = w.allocI32();
    const ibest = w.allocI32();
    const icur = w.allocI32();
    const fbest = w.allocF64();
    const fcur = w.allocF64();
    const vb = w.allocV128();
    const vt = w.allocV128();

    w.get(0); w.i32(LM_PTR_MASK); w.e(OP_I32_AND); w.set(p);
    w.get(p); w.load32(4); w.tee(len); w.e(OP_I32_EQZ);
    w.e(OP_IF, BLOCK_VOID);
    w.call(imp.null_const); w.e(OP_RETURN);
    w.e(OP_END);
    w.get(p); w.load32(12); w.set(ek);
    w.get(p); w.load32(16); w.set(dp);

    // Helper: update ibest with icur (signed or unsigned)
    const updateI32 = (unsigned: boolean) => {
      w.get(1);
      w.e(OP_IF, BLOCK_VOID);
      w.get(icur); w.get(ibest); w.e(unsigned ? OP_I32_GT_U : OP_I32_GT_S);
      w.e(OP_IF, BLOCK_VOID); w.get(icur); w.set(ibest); w.e(OP_END);
      w.e(OP_ELSE);
      w.get(icur); w.get(ibest); w.e(unsigned ? OP_I32_LT_U : OP_I32_LT_S);
      w.e(OP_IF, BLOCK_VOID); w.get(icur); w.set(ibest); w.e(OP_END);
      w.e(OP_END);
    };

    // 1. SIMD u8[] path (16 bytes/iter!)
    w.get(ek); w.i32(0); w.e(OP_I32_EQ);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dp); w.load8u(0); w.set(ibest);
    w.i32(1); w.set(i);
    w.get(len); w.i32(16); w.e(OP_I32_GE_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dp); w.v128Load(0); w.set(vb);
    w.i32(16); w.set(i);
    w.get(1);
    w.e(OP_IF, BLOCK_VOID);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.i32(16); w.e(OP_I32_ADD); w.get(len); w.e(OP_I32_LE_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(vb); w.get(dp); w.get(i); w.e(OP_I32_ADD); w.v128Load(0); w.i8x16MaxU(); w.set(vb);
    w.get(i); w.i32(16); w.e(OP_I32_ADD); w.set(i); w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.e(OP_ELSE);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.i32(16); w.e(OP_I32_ADD); w.get(len); w.e(OP_I32_LE_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(vb); w.get(dp); w.get(i); w.e(OP_I32_ADD); w.v128Load(0); w.i8x16MinU(); w.set(vb);
    w.get(i); w.i32(16); w.e(OP_I32_ADD); w.set(i); w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.e(OP_END);
    w.get(vb); w.i8x16ExtractU(0); w.set(ibest);
    for (let lane = 1; lane < 16; lane++) {
      w.get(vb); w.i8x16ExtractU(lane); w.set(icur);
      updateI32(true);
    }
    w.e(OP_END);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.get(len); w.e(OP_I32_LT_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dp); w.get(i); w.e(OP_I32_ADD); w.load8u(0); w.set(icur);
    updateI32(true);
    w.get(i); w.i32(1); w.e(OP_I32_ADD); w.set(i); w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.get(ibest); w.e(OP_F64_CONVERT_I32_U); w.call(imp.box_f64); w.e(OP_RETURN);
    w.e(OP_END);

    // 2. SIMD i32[] path (ek == 5: 4 lanes/iter!)
    w.get(ek); w.i32(5); w.e(OP_I32_EQ);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dp); w.load32(0); w.set(ibest);
    w.i32(1); w.set(i);
    w.get(len); w.i32(4); w.e(OP_I32_GE_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dp); w.v128Load(0); w.set(vb);
    w.i32(4); w.set(i);
    w.get(1);
    w.e(OP_IF, BLOCK_VOID);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.i32(4); w.e(OP_I32_ADD); w.get(len); w.e(OP_I32_LE_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(vb); w.get(dp); w.get(i); w.i32(2); w.e(OP_I32_SHL); w.e(OP_I32_ADD); w.v128Load(0); w.i32x4MaxS(); w.set(vb);
    w.get(i); w.i32(4); w.e(OP_I32_ADD); w.set(i); w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.e(OP_ELSE);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.i32(4); w.e(OP_I32_ADD); w.get(len); w.e(OP_I32_LE_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(vb); w.get(dp); w.get(i); w.i32(2); w.e(OP_I32_SHL); w.e(OP_I32_ADD); w.v128Load(0); w.i32x4MinS(); w.set(vb);
    w.get(i); w.i32(4); w.e(OP_I32_ADD); w.set(i); w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.e(OP_END);
    w.get(vb); w.i32x4Extract(0); w.set(ibest);
    for (let lane = 1; lane < 4; lane++) {
      w.get(vb); w.i32x4Extract(lane); w.set(icur);
      updateI32(false);
    }
    w.e(OP_END);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.get(len); w.e(OP_I32_LT_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dp); w.get(i); w.i32(2); w.e(OP_I32_SHL); w.e(OP_I32_ADD); w.load32(0); w.set(icur);
    updateI32(false);
    w.get(i); w.i32(1); w.e(OP_I32_ADD); w.set(i); w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.get(ibest); w.e(OP_F64_CONVERT_I32_S); w.call(imp.box_f64); w.e(OP_RETURN);
    w.e(OP_END);

    // 3. SIMD u32[] path (ek == 4: 4 lanes/iter!)
    w.get(ek); w.i32(4); w.e(OP_I32_EQ);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dp); w.load32(0); w.set(ibest);
    w.i32(1); w.set(i);
    w.get(len); w.i32(4); w.e(OP_I32_GE_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dp); w.v128Load(0); w.set(vb);
    w.i32(4); w.set(i);
    w.get(1);
    w.e(OP_IF, BLOCK_VOID);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.i32(4); w.e(OP_I32_ADD); w.get(len); w.e(OP_I32_LE_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(vb); w.get(dp); w.get(i); w.i32(2); w.e(OP_I32_SHL); w.e(OP_I32_ADD); w.v128Load(0); w.i32x4MaxU(); w.set(vb);
    w.get(i); w.i32(4); w.e(OP_I32_ADD); w.set(i); w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.e(OP_ELSE);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.i32(4); w.e(OP_I32_ADD); w.get(len); w.e(OP_I32_LE_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(vb); w.get(dp); w.get(i); w.i32(2); w.e(OP_I32_SHL); w.e(OP_I32_ADD); w.v128Load(0); w.i32x4MinU(); w.set(vb);
    w.get(i); w.i32(4); w.e(OP_I32_ADD); w.set(i); w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.e(OP_END);
    w.get(vb); w.i32x4Extract(0); w.set(ibest);
    for (let lane = 1; lane < 4; lane++) {
      w.get(vb); w.i32x4Extract(lane); w.set(icur);
      updateI32(true);
    }
    w.e(OP_END);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.get(len); w.e(OP_I32_LT_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dp); w.get(i); w.i32(2); w.e(OP_I32_SHL); w.e(OP_I32_ADD); w.load32(0); w.set(icur);
    updateI32(true);
    w.get(i); w.i32(1); w.e(OP_I32_ADD); w.set(i); w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.get(ibest); w.e(OP_F64_CONVERT_I32_U); w.call(imp.box_f64); w.e(OP_RETURN);
    w.e(OP_END);

    // 4. SIMD f64[] path (ek == 9: 2 lanes/iter!)
    const updateF64 = () => {
      w.get(1);
      w.e(OP_IF, BLOCK_VOID);
      w.get(fcur); w.get(fbest); w.e(OP_F64_GT);
      w.e(OP_IF, BLOCK_VOID); w.get(fcur); w.set(fbest); w.e(OP_END);
      w.e(OP_ELSE);
      w.get(fcur); w.get(fbest); w.e(OP_F64_LT);
      w.e(OP_IF, BLOCK_VOID); w.get(fcur); w.set(fbest); w.e(OP_END);
      w.e(OP_END);
    };
    w.get(ek); w.i32(9); w.e(OP_I32_EQ);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dp); w.loadF64(0); w.set(fbest);
    w.i32(1); w.set(i);
    w.get(len); w.i32(2); w.e(OP_I32_GE_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dp); w.v128Load(0); w.set(vb);
    w.i32(2); w.set(i);
    w.get(1);
    w.e(OP_IF, BLOCK_VOID);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.i32(2); w.e(OP_I32_ADD); w.get(len); w.e(OP_I32_LE_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dp); w.get(i); w.i32(3); w.e(OP_I32_SHL); w.e(OP_I32_ADD); w.v128Load(0); w.set(vt);
    w.get(vb); w.get(vt); w.f64x2Pmax(); w.set(vb);
    w.get(i); w.i32(2); w.e(OP_I32_ADD); w.set(i); w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.e(OP_ELSE);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.i32(2); w.e(OP_I32_ADD); w.get(len); w.e(OP_I32_LE_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dp); w.get(i); w.i32(3); w.e(OP_I32_SHL); w.e(OP_I32_ADD); w.v128Load(0); w.set(vt);
    w.get(vb); w.get(vt); w.f64x2Pmin(); w.set(vb);
    w.get(i); w.i32(2); w.e(OP_I32_ADD); w.set(i); w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.e(OP_END);
    w.get(vb); w.f64x2Extract(0); w.set(fbest);
    w.get(vb); w.f64x2Extract(1); w.set(fcur);
    updateF64();
    w.e(OP_END);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.get(len); w.e(OP_I32_LT_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dp); w.get(i); w.i32(3); w.e(OP_I32_SHL); w.e(OP_I32_ADD); w.loadF64(0); w.set(fcur);
    updateF64();
    w.get(i); w.i32(1); w.e(OP_I32_ADD); w.set(i); w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.get(fbest); w.call(imp.box_f64); w.e(OP_RETURN);
    w.e(OP_END);

    // 4b. SIMD f32[] path (ek == 8: 4 lanes/iter!)
    w.get(ek); w.i32(8); w.e(OP_I32_EQ);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dp); w.loadF32(0); w.e(OP_F64_PROMOTE_F32); w.set(fbest);
    w.i32(1); w.set(i);
    w.get(len); w.i32(4); w.e(OP_I32_GE_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dp); w.v128Load(0); w.set(vb);
    w.i32(4); w.set(i);
    w.get(1);
    w.e(OP_IF, BLOCK_VOID);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.i32(4); w.e(OP_I32_ADD); w.get(len); w.e(OP_I32_LE_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dp); w.get(i); w.i32(2); w.e(OP_I32_SHL); w.e(OP_I32_ADD); w.v128Load(0); w.set(vt);
    w.get(vb); w.get(vt); w.f32x4Pmax(); w.set(vb);
    w.get(i); w.i32(4); w.e(OP_I32_ADD); w.set(i); w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.e(OP_ELSE);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.i32(4); w.e(OP_I32_ADD); w.get(len); w.e(OP_I32_LE_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dp); w.get(i); w.i32(2); w.e(OP_I32_SHL); w.e(OP_I32_ADD); w.v128Load(0); w.set(vt);
    w.get(vb); w.get(vt); w.f32x4Pmin(); w.set(vb);
    w.get(i); w.i32(4); w.e(OP_I32_ADD); w.set(i); w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.e(OP_END);
    w.get(vb); w.f32x4Extract(0); w.e(OP_F64_PROMOTE_F32); w.set(fbest);
    for (let lane = 1; lane < 4; lane++) {
      w.get(vb); w.f32x4Extract(lane); w.e(OP_F64_PROMOTE_F32); w.set(fcur);
      updateF64();
    }
    w.e(OP_END);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.get(len); w.e(OP_I32_LT_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dp); w.get(i); w.i32(2); w.e(OP_I32_SHL); w.e(OP_I32_ADD); w.loadF32(0); w.e(OP_F64_PROMOTE_F32); w.set(fcur);
    updateF64();
    w.get(i); w.i32(1); w.e(OP_I32_ADD); w.set(i); w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.get(fbest); w.call(imp.box_f64); w.e(OP_RETURN);
    w.e(OP_END);

    // 5. Generic scalar fallback
    w.get(0); w.i32(0); w.call(fns.tbuf_get_f64); w.set(fbest);
    w.i32(1); w.set(i);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.get(len); w.e(OP_I32_LT_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(0); w.get(i); w.call(fns.tbuf_get_f64); w.set(fcur);
    updateF64();
    w.get(i); w.i32(1); w.e(OP_I32_ADD); w.set(i); w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.get(fbest); w.call(imp.box_f64);
  });

  // 37. lm_bytes_count(h: i32, needle_h: i32) -> i32 (-1 sentinel if not LM u8[] or LmStr+1B ASCII LmStr)
  addFn([VAL_I32, VAL_I32], [VAL_I32], (w) => {
    const p = w.allocI32();
    const pn = w.allocI32();
    const kh = w.allocI32();
    const len = w.allocI32();
    const dp = w.allocI32();
    const nb = w.allocI32();
    const i = w.allocI32();
    const cnt = w.allocI32();
    const vn = w.allocV128();
    w.get(0); w.i32(LM_TAG); w.e(OP_I32_AND); w.e(OP_I32_EQZ);
    w.e(OP_IF, BLOCK_VOID); w.i32(-1); w.e(OP_RETURN); w.e(OP_END);
    w.get(0); w.i32(LM_PTR_MASK); w.e(OP_I32_AND); w.set(p);
    w.get(p); w.load32(0); w.set(kh);
    w.get(kh); w.i32(1); w.e(OP_I32_EQ); w.get(p); w.load32(12); w.e(OP_I32_EQZ); w.e(OP_I32_AND);
    w.e(OP_IF, BLOCK_VOID);
    w.get(1); w.i32(LM_TAG); w.e(OP_I32_AND);
    w.e(OP_IF, BLOCK_VOID); w.i32(-1); w.e(OP_RETURN); w.e(OP_END);
    w.get(p); w.load32(4); w.set(len);
    w.get(p); w.load32(16); w.set(dp);
    w.get(1); w.call(imp.unbox_i32); w.i32(255); w.e(OP_I32_AND); w.set(nb);
    w.e(OP_ELSE);
    w.get(kh); w.i32(5); w.e(OP_I32_EQ); w.get(1); w.i32(LM_TAG); w.e(OP_I32_AND); w.i32(0); w.e(OP_I32_NE, OP_I32_AND);
    w.e(OP_IF, BLOCK_VOID);
    w.get(1); w.i32(LM_PTR_MASK); w.e(OP_I32_AND); w.set(pn);
    w.get(pn); w.load32(0); w.i32(5); w.e(OP_I32_NE);
    w.get(pn); w.load32(4); w.i32(1); w.e(OP_I32_NE); w.e(OP_I32_OR);
    w.e(OP_IF, BLOCK_VOID); w.i32(-1); w.e(OP_RETURN); w.e(OP_END);
    w.get(pn); w.load32(8); w.load8u(0); w.tee(nb); w.i32(128); w.e(OP_I32_GE_U);
    w.e(OP_IF, BLOCK_VOID); w.i32(-1); w.e(OP_RETURN); w.e(OP_END);
    w.get(p); w.load32(4); w.set(len);
    w.get(p); w.load32(8); w.set(dp);
    w.e(OP_ELSE);
    w.i32(-1); w.e(OP_RETURN);
    w.e(OP_END);
    w.e(OP_END);
    w.get(nb); w.i8x16Splat(); w.set(vn);
    w.i32(0); w.set(i); w.i32(0); w.set(cnt);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.i32(16); w.e(OP_I32_ADD); w.get(len); w.e(OP_I32_LE_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(cnt);
    w.get(dp); w.get(i); w.e(OP_I32_ADD); w.v128Load(0); w.get(vn); w.i8x16Eq(); w.i8x16Bitmask(); w.i32Popcnt();
    w.e(OP_I32_ADD); w.set(cnt);
    w.get(i); w.i32(16); w.e(OP_I32_ADD); w.set(i);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.get(len); w.e(OP_I32_LT_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(cnt);
    w.get(dp); w.get(i); w.e(OP_I32_ADD); w.load8u(0); w.get(nb); w.e(OP_I32_EQ);
    w.e(OP_I32_ADD); w.set(cnt);
    w.get(i); w.i32(1); w.e(OP_I32_ADD); w.set(i);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.get(cnt);
  });

  // 38. lm_bytes_find_byte(h: i32, needle_h: i32, start: i32) -> i32 (-2 sentinel if not LM u8[] or ASCII LmStr+1B ASCII LmStr)
  addFn([VAL_I32, VAL_I32, VAL_I32], [VAL_I32], (w) => {
    const p = w.allocI32();
    const pn = w.allocI32();
    const kh = w.allocI32();
    const isStr = w.allocI32();
    const len = w.allocI32();
    const dp = w.allocI32();
    const nb = w.allocI32();
    const i = w.allocI32();
    const j = w.allocI32();
    const c = w.allocI32();
    const m = w.allocI32();
    const vn = w.allocV128();
    const vc = w.allocV128();
    w.get(0); w.i32(LM_TAG); w.e(OP_I32_AND); w.e(OP_I32_EQZ);
    w.e(OP_IF, BLOCK_VOID); w.i32(-2); w.e(OP_RETURN); w.e(OP_END);
    w.get(0); w.i32(LM_PTR_MASK); w.e(OP_I32_AND); w.set(p);
    w.get(p); w.load32(0); w.set(kh);
    w.get(kh); w.i32(1); w.e(OP_I32_EQ); w.get(p); w.load32(12); w.e(OP_I32_EQZ); w.e(OP_I32_AND);
    w.e(OP_IF, BLOCK_VOID);
    w.get(1); w.i32(LM_TAG); w.e(OP_I32_AND);
    w.e(OP_IF, BLOCK_VOID); w.i32(-2); w.e(OP_RETURN); w.e(OP_END);
    w.i32(0); w.set(isStr);
    w.get(p); w.load32(4); w.set(len);
    w.get(p); w.load32(16); w.set(dp);
    w.get(1); w.call(imp.unbox_i32); w.i32(255); w.e(OP_I32_AND); w.set(nb);
    w.e(OP_ELSE);
    w.get(kh); w.i32(5); w.e(OP_I32_EQ); w.get(1); w.i32(LM_TAG); w.e(OP_I32_AND); w.i32(0); w.e(OP_I32_NE, OP_I32_AND);
    w.e(OP_IF, BLOCK_VOID);
    w.get(1); w.i32(LM_PTR_MASK); w.e(OP_I32_AND); w.set(pn);
    w.get(pn); w.load32(0); w.i32(5); w.e(OP_I32_NE);
    w.get(pn); w.load32(4); w.i32(1); w.e(OP_I32_NE); w.e(OP_I32_OR);
    w.e(OP_IF, BLOCK_VOID); w.i32(-2); w.e(OP_RETURN); w.e(OP_END);
    w.get(pn); w.load32(8); w.load8u(0); w.tee(nb); w.i32(128); w.e(OP_I32_GE_U);
    w.e(OP_IF, BLOCK_VOID); w.i32(-2); w.e(OP_RETURN); w.e(OP_END);
    w.i32(1); w.set(isStr);
    w.get(p); w.load32(4); w.set(len);
    w.get(p); w.load32(8); w.set(dp);
    w.e(OP_ELSE);
    w.i32(-2); w.e(OP_RETURN);
    w.e(OP_END);
    w.e(OP_END);
    w.get(2); w.set(i);
    w.get(i); w.i32(0); w.e(OP_I32_LT_S);
    w.e(OP_IF, BLOCK_VOID); w.i32(0); w.set(i); w.e(OP_END);
    w.get(i); w.get(len); w.e(OP_I32_GE_S);
    w.e(OP_IF, BLOCK_VOID); w.i32(-1); w.e(OP_RETURN); w.e(OP_END);
    // For LmStr with start > 0, ensure prefix [0..start) is ASCII so byte index == UTF-16 index
    w.get(isStr); w.get(i); w.i32(0); w.e(OP_I32_GT_S, OP_I32_AND);
    w.e(OP_IF, BLOCK_VOID);
    w.i32(0); w.set(j);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(j); w.i32(16); w.e(OP_I32_ADD); w.get(i); w.e(OP_I32_LE_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dp); w.get(j); w.e(OP_I32_ADD); w.v128Load(0); w.i8x16Bitmask();
    w.e(OP_IF, BLOCK_VOID); w.i32(-2); w.e(OP_RETURN); w.e(OP_END);
    w.get(j); w.i32(16); w.e(OP_I32_ADD); w.set(j);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(j); w.get(i); w.e(OP_I32_LT_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dp); w.get(j); w.e(OP_I32_ADD); w.load8u(0); w.i32(128); w.e(OP_I32_GE_U);
    w.e(OP_IF, BLOCK_VOID); w.i32(-2); w.e(OP_RETURN); w.e(OP_END);
    w.get(j); w.i32(1); w.e(OP_I32_ADD); w.set(j);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.e(OP_END);
    w.get(nb); w.i8x16Splat(); w.set(vn);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.i32(16); w.e(OP_I32_ADD); w.get(len); w.e(OP_I32_LE_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dp); w.get(i); w.e(OP_I32_ADD); w.v128Load(0); w.tee(vc);
    w.get(isStr);
    w.e(OP_IF, BLOCK_VOID);
    w.get(vc); w.i8x16Bitmask();
    w.e(OP_IF, BLOCK_VOID); w.i32(-2); w.e(OP_RETURN); w.e(OP_END);
    w.e(OP_END);
    w.get(vn); w.i8x16Eq(); w.i8x16Bitmask(); w.tee(m);
    w.e(OP_IF, BLOCK_VOID);
    w.get(i); w.get(m); w.i32Ctz(); w.e(OP_I32_ADD); w.e(OP_RETURN);
    w.e(OP_END);
    w.get(i); w.i32(16); w.e(OP_I32_ADD); w.set(i);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.get(len); w.e(OP_I32_LT_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dp); w.get(i); w.e(OP_I32_ADD); w.load8u(0); w.tee(c);
    w.get(isStr);
    w.e(OP_IF, BLOCK_VOID);
    w.get(c); w.i32(128); w.e(OP_I32_GE_U);
    w.e(OP_IF, BLOCK_VOID); w.i32(-2); w.e(OP_RETURN); w.e(OP_END);
    w.e(OP_END);
    w.get(nb); w.e(OP_I32_EQ);
    w.e(OP_IF, BLOCK_VOID); w.get(i); w.e(OP_RETURN); w.e(OP_END);
    w.get(i); w.i32(1); w.e(OP_I32_ADD); w.set(i);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.i32(-1);
  });

  // 39. lm_bytes_eq(a_h: i32, b_h: i32) -> i32 (-1 sentinel if not both LM u8[], else 0 or 1)
  addFn([VAL_I32, VAL_I32], [VAL_I32], (w) => {
    const pa = w.allocI32();
    const pb = w.allocI32();
    const len = w.allocI32();
    const dpa = w.allocI32();
    const dpb = w.allocI32();
    const i = w.allocI32();
    w.get(0); w.i32(LM_TAG); w.e(OP_I32_AND); w.e(OP_I32_EQZ);
    w.get(1); w.i32(LM_TAG); w.e(OP_I32_AND); w.e(OP_I32_EQZ); w.e(OP_I32_OR);
    w.e(OP_IF, BLOCK_VOID); w.i32(-1); w.e(OP_RETURN); w.e(OP_END);
    w.get(0); w.i32(LM_PTR_MASK); w.e(OP_I32_AND); w.set(pa);
    w.get(1); w.i32(LM_PTR_MASK); w.e(OP_I32_AND); w.set(pb);
    w.get(pa); w.load32(0); w.i32(1); w.e(OP_I32_NE);
    w.get(pa); w.load32(12); w.i32(0); w.e(OP_I32_NE); w.e(OP_I32_OR);
    w.get(pb); w.load32(0); w.i32(1); w.e(OP_I32_NE); w.e(OP_I32_OR);
    w.get(pb); w.load32(12); w.i32(0); w.e(OP_I32_NE); w.e(OP_I32_OR);
    w.e(OP_IF, BLOCK_VOID); w.i32(-1); w.e(OP_RETURN); w.e(OP_END);
    w.get(pa); w.load32(4); w.set(len);
    w.get(len); w.get(pb); w.load32(4); w.e(OP_I32_NE);
    w.e(OP_IF, BLOCK_VOID); w.i32(0); w.e(OP_RETURN); w.e(OP_END);
    w.get(pa); w.load32(16); w.set(dpa);
    w.get(pb); w.load32(16); w.set(dpb);
    w.i32(0); w.set(i);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.i32(16); w.e(OP_I32_ADD); w.get(len); w.e(OP_I32_LE_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dpa); w.get(i); w.e(OP_I32_ADD); w.v128Load(0);
    w.get(dpb); w.get(i); w.e(OP_I32_ADD); w.v128Load(0);
    w.i8x16Eq(); w.i8x16AllTrue(); w.e(OP_I32_EQZ);
    w.e(OP_IF, BLOCK_VOID); w.i32(0); w.e(OP_RETURN); w.e(OP_END);
    w.get(i); w.i32(16); w.e(OP_I32_ADD); w.set(i);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.get(len); w.e(OP_I32_LT_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dpa); w.get(i); w.e(OP_I32_ADD); w.load8u(0);
    w.get(dpb); w.get(i); w.e(OP_I32_ADD); w.load8u(0);
    w.e(OP_I32_NE);
    w.e(OP_IF, BLOCK_VOID); w.i32(0); w.e(OP_RETURN); w.e(OP_END);
    w.get(i); w.i32(1); w.e(OP_I32_ADD); w.set(i);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.i32(1);
  });

  // 40. lm_bytes_xor(a_h: i32, m_h: i32) -> i32 (0 sentinel if not both LM u8[], else new LM u8[])
  addFn([VAL_I32, VAL_I32], [VAL_I32], (w) => {
    const pa = w.allocI32();
    const pm = w.allocI32();
    const lenA = w.allocI32();
    const lenM = w.allocI32();
    const dpa = w.allocI32();
    const dpm = w.allocI32();
    const outH = w.allocI32();
    const dpo = w.allocI32();
    const i = w.allocI32();
    const j = w.allocI32();
    const vm = w.allocV128();
    w.get(0); w.i32(LM_TAG); w.e(OP_I32_AND); w.e(OP_I32_EQZ);
    w.get(1); w.i32(LM_TAG); w.e(OP_I32_AND); w.e(OP_I32_EQZ); w.e(OP_I32_OR);
    w.e(OP_IF, BLOCK_VOID); w.i32(0); w.e(OP_RETURN); w.e(OP_END);
    w.get(0); w.i32(LM_PTR_MASK); w.e(OP_I32_AND); w.set(pa);
    w.get(1); w.i32(LM_PTR_MASK); w.e(OP_I32_AND); w.set(pm);
    w.get(pa); w.load32(0); w.i32(1); w.e(OP_I32_NE);
    w.get(pa); w.load32(12); w.i32(0); w.e(OP_I32_NE); w.e(OP_I32_OR);
    w.get(pm); w.load32(0); w.i32(1); w.e(OP_I32_NE); w.e(OP_I32_OR);
    w.get(pm); w.load32(12); w.i32(0); w.e(OP_I32_NE); w.e(OP_I32_OR);
    w.e(OP_IF, BLOCK_VOID); w.i32(0); w.e(OP_RETURN); w.e(OP_END);
    w.get(pa); w.load32(4); w.set(lenA);
    w.get(pm); w.load32(4); w.set(lenM);
    // Allocate output u8[lenA] BEFORE reloading dpa/dpm (tbuf_new may grow memory; pointers are byte offsets so stay valid!)
    w.i32(0); w.get(lenA); w.get(lenA); w.call(fns.tbuf_new); w.set(outH);
    w.get(outH); w.i32(LM_PTR_MASK); w.e(OP_I32_AND); w.load32(16); w.set(dpo);
    w.get(pa); w.load32(16); w.set(dpa);
    w.get(pm); w.load32(16); w.set(dpm);
    // Empty mask: bulk copy a -> out
    w.get(lenM); w.e(OP_I32_EQZ);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dpo); w.get(dpa); w.get(lenA); w.memCopy();
    w.get(outH); w.e(OP_RETURN);
    w.e(OP_END);
    // Equal-length (lenM >= lenA): 16B/iter v128.xor
    w.get(lenM); w.get(lenA); w.e(OP_I32_GE_S);
    w.e(OP_IF, BLOCK_VOID);
    w.i32(0); w.set(i);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.i32(16); w.e(OP_I32_ADD); w.get(lenA); w.e(OP_I32_LE_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dpo); w.get(i); w.e(OP_I32_ADD);
    w.get(dpa); w.get(i); w.e(OP_I32_ADD); w.v128Load(0);
    w.get(dpm); w.get(i); w.e(OP_I32_ADD); w.v128Load(0);
    w.v128Xor(); w.v128Store(0);
    w.get(i); w.i32(16); w.e(OP_I32_ADD); w.set(i);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.get(lenA); w.e(OP_I32_LT_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dpo); w.get(i); w.e(OP_I32_ADD);
    w.get(dpa); w.get(i); w.e(OP_I32_ADD); w.load8u(0);
    w.get(dpm); w.get(i); w.e(OP_I32_ADD); w.load8u(0);
    w.e(OP_I32_XOR); w.store8(0);
    w.get(i); w.i32(1); w.e(OP_I32_ADD); w.set(i);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.get(outH); w.e(OP_RETURN);
    w.e(OP_END);
    // Power-of-two repeating masks (1, 2, 4, 8, 16 bytes -> single splatted v128!)
    const emitConstMaskLoop = () => {
      w.i32(0); w.set(i);
      w.e(OP_LOOP, BLOCK_VOID);
      w.get(i); w.i32(16); w.e(OP_I32_ADD); w.get(lenA); w.e(OP_I32_LE_S);
      w.e(OP_IF, BLOCK_VOID);
      w.get(dpo); w.get(i); w.e(OP_I32_ADD);
      w.get(dpa); w.get(i); w.e(OP_I32_ADD); w.v128Load(0);
      w.get(vm); w.v128Xor(); w.v128Store(0);
      w.get(i); w.i32(16); w.e(OP_I32_ADD); w.set(i);
      w.e(OP_BR, 1);
      w.e(OP_END);
      w.e(OP_END);
      w.i32(0); w.set(j);
      w.e(OP_LOOP, BLOCK_VOID);
      w.get(i); w.get(lenA); w.e(OP_I32_LT_S);
      w.e(OP_IF, BLOCK_VOID);
      w.get(dpo); w.get(i); w.e(OP_I32_ADD);
      w.get(dpa); w.get(i); w.e(OP_I32_ADD); w.load8u(0);
      w.get(dpm); w.get(j); w.e(OP_I32_ADD); w.load8u(0);
      w.e(OP_I32_XOR); w.store8(0);
      w.get(j); w.i32(1); w.e(OP_I32_ADD); w.tee(j); w.get(lenM); w.e(OP_I32_EQ);
      w.e(OP_IF, BLOCK_VOID); w.i32(0); w.set(j); w.e(OP_END);
      w.get(i); w.i32(1); w.e(OP_I32_ADD); w.set(i);
      w.e(OP_BR, 1);
      w.e(OP_END);
      w.e(OP_END);
      w.get(outH); w.e(OP_RETURN);
    };
    w.get(lenM); w.i32(4); w.e(OP_I32_EQ);
    w.e(OP_IF, BLOCK_VOID); w.get(dpm); w.load32(0); w.i32x4Splat(); w.set(vm); emitConstMaskLoop(); w.e(OP_END);
    w.get(lenM); w.i32(1); w.e(OP_I32_EQ);
    w.e(OP_IF, BLOCK_VOID); w.get(dpm); w.load8u(0); w.i8x16Splat(); w.set(vm); emitConstMaskLoop(); w.e(OP_END);
    w.get(lenM); w.i32(2); w.e(OP_I32_EQ);
    w.e(OP_IF, BLOCK_VOID); w.get(dpm); w.load16u(0); w.i16x8Splat(); w.set(vm); emitConstMaskLoop(); w.e(OP_END);
    w.get(lenM); w.i32(8); w.e(OP_I32_EQ);
    w.e(OP_IF, BLOCK_VOID); w.get(dpm); w.load64(0); w.i64x2Splat(); w.set(vm); emitConstMaskLoop(); w.e(OP_END);
    w.get(lenM); w.i32(16); w.e(OP_I32_EQ);
    w.e(OP_IF, BLOCK_VOID); w.get(dpm); w.v128Load(0); w.set(vm); emitConstMaskLoop(); w.e(OP_END);
    // Generic repeating mask (zero division!)
    w.i32(0); w.set(i); w.i32(0); w.set(j);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.get(lenA); w.e(OP_I32_LT_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dpo); w.get(i); w.e(OP_I32_ADD);
    w.get(dpa); w.get(i); w.e(OP_I32_ADD); w.load8u(0);
    w.get(dpm); w.get(j); w.e(OP_I32_ADD); w.load8u(0);
    w.e(OP_I32_XOR); w.store8(0);
    w.get(j); w.i32(1); w.e(OP_I32_ADD); w.tee(j); w.get(lenM); w.e(OP_I32_EQ);
    w.e(OP_IF, BLOCK_VOID); w.i32(0); w.set(j); w.e(OP_END);
    w.get(i); w.i32(1); w.e(OP_I32_ADD); w.set(i);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.get(outH);
  });

  // 41. lm_bytes_find_last(h: i32, needle_h: i32) -> i32 (-2 sentinel if not LM u8[] or ASCII LmStr+1B ASCII LmStr)
  addFn([VAL_I32, VAL_I32], [VAL_I32], (w) => {
    const p = w.allocI32();
    const pn = w.allocI32();
    const kh = w.allocI32();
    const isStr = w.allocI32();
    const dp = w.allocI32();
    const nb = w.allocI32();
    const i = w.allocI32();
    const j = w.allocI32();
    const hit = w.allocI32();
    const m = w.allocI32();
    const vn = w.allocV128();
    w.get(0); w.i32(LM_TAG); w.e(OP_I32_AND); w.e(OP_I32_EQZ);
    w.e(OP_IF, BLOCK_VOID); w.i32(-2); w.e(OP_RETURN); w.e(OP_END);
    w.get(0); w.i32(LM_PTR_MASK); w.e(OP_I32_AND); w.set(p);
    w.get(p); w.load32(0); w.set(kh);
    w.get(kh); w.i32(1); w.e(OP_I32_EQ); w.get(p); w.load32(12); w.e(OP_I32_EQZ); w.e(OP_I32_AND);
    w.e(OP_IF, BLOCK_VOID);
    w.get(1); w.i32(LM_TAG); w.e(OP_I32_AND);
    w.e(OP_IF, BLOCK_VOID); w.i32(-2); w.e(OP_RETURN); w.e(OP_END);
    w.i32(0); w.set(isStr);
    w.get(p); w.load32(4); w.set(i);
    w.get(p); w.load32(16); w.set(dp);
    w.get(1); w.call(imp.unbox_i32); w.i32(255); w.e(OP_I32_AND); w.set(nb);
    w.e(OP_ELSE);
    w.get(kh); w.i32(5); w.e(OP_I32_EQ); w.get(1); w.i32(LM_TAG); w.e(OP_I32_AND); w.i32(0); w.e(OP_I32_NE, OP_I32_AND);
    w.e(OP_IF, BLOCK_VOID);
    w.get(1); w.i32(LM_PTR_MASK); w.e(OP_I32_AND); w.set(pn);
    w.get(pn); w.load32(0); w.i32(5); w.e(OP_I32_NE);
    w.get(pn); w.load32(4); w.i32(1); w.e(OP_I32_NE); w.e(OP_I32_OR);
    w.e(OP_IF, BLOCK_VOID); w.i32(-2); w.e(OP_RETURN); w.e(OP_END);
    w.get(pn); w.load32(8); w.load8u(0); w.tee(nb); w.i32(128); w.e(OP_I32_GE_U);
    w.e(OP_IF, BLOCK_VOID); w.i32(-2); w.e(OP_RETURN); w.e(OP_END);
    w.i32(1); w.set(isStr);
    w.get(p); w.load32(4); w.set(i);
    w.get(p); w.load32(8); w.set(dp);
    w.e(OP_ELSE);
    w.i32(-2); w.e(OP_RETURN);
    w.e(OP_END);
    w.e(OP_END);
    w.i32(-1); w.set(hit);
    w.get(nb); w.i8x16Splat(); w.set(vn);
    w.e(OP_BLOCK, BLOCK_VOID);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.i32(16); w.e(OP_I32_GE_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(i); w.i32(16); w.e(OP_I32_SUB); w.set(i);
    w.get(dp); w.get(i); w.e(OP_I32_ADD); w.v128Load(0); w.get(vn); w.i8x16Eq(); w.i8x16Bitmask(); w.tee(m);
    w.e(OP_IF, BLOCK_VOID);
    w.get(i); w.i32(31); w.get(m); w.i32Clz(); w.e(OP_I32_SUB, OP_I32_ADD); w.set(hit);
    w.e(OP_BR, 3);
    w.e(OP_END);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.i32(0); w.e(OP_I32_GT_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(i); w.i32(1); w.e(OP_I32_SUB); w.set(i);
    w.get(dp); w.get(i); w.e(OP_I32_ADD); w.load8u(0); w.get(nb); w.e(OP_I32_EQ);
    w.e(OP_IF, BLOCK_VOID); w.get(i); w.set(hit); w.e(OP_BR, 3); w.e(OP_END);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.e(OP_END);
    w.get(isStr); w.get(hit); w.i32(0); w.e(OP_I32_GT_S, OP_I32_AND);
    w.e(OP_IF, BLOCK_VOID);
    // Verify [0..hit) is ASCII so UTF-8 byte index == UTF-16 char index!
    w.i32(0); w.set(j);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(j); w.i32(16); w.e(OP_I32_ADD); w.get(hit); w.e(OP_I32_LE_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dp); w.get(j); w.e(OP_I32_ADD); w.v128Load(0); w.i8x16Bitmask();
    w.e(OP_IF, BLOCK_VOID); w.i32(-2); w.e(OP_RETURN); w.e(OP_END);
    w.get(j); w.i32(16); w.e(OP_I32_ADD); w.set(j);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(j); w.get(hit); w.e(OP_I32_LT_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dp); w.get(j); w.e(OP_I32_ADD); w.load8u(0); w.i32(128); w.e(OP_I32_GE_U);
    w.e(OP_IF, BLOCK_VOID); w.i32(-2); w.e(OP_RETURN); w.e(OP_END);
    w.get(j); w.i32(1); w.e(OP_I32_ADD); w.set(j);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.e(OP_END);
    w.get(hit);
  });

  // 42. lm_bytes_cmp(a_h: i32, b_h: i32) -> i32 (-2 sentinel if not both LM u8[], else -1 / 0 / 1)
  addFn([VAL_I32, VAL_I32], [VAL_I32], (w) => {
    const pa = w.allocI32();
    const pb = w.allocI32();
    const lenA = w.allocI32();
    const lenB = w.allocI32();
    const minLen = w.allocI32();
    const dpa = w.allocI32();
    const dpb = w.allocI32();
    const i = w.allocI32();
    const m = w.allocI32();
    const k = w.allocI32();
    const va = w.allocI32();
    const vb = w.allocI32();
    w.get(0); w.i32(LM_TAG); w.e(OP_I32_AND); w.e(OP_I32_EQZ);
    w.get(1); w.i32(LM_TAG); w.e(OP_I32_AND); w.e(OP_I32_EQZ); w.e(OP_I32_OR);
    w.e(OP_IF, BLOCK_VOID); w.i32(-2); w.e(OP_RETURN); w.e(OP_END);
    w.get(0); w.i32(LM_PTR_MASK); w.e(OP_I32_AND); w.set(pa);
    w.get(1); w.i32(LM_PTR_MASK); w.e(OP_I32_AND); w.set(pb);
    w.get(pa); w.load32(0); w.i32(1); w.e(OP_I32_NE);
    w.get(pa); w.load32(12); w.i32(0); w.e(OP_I32_NE); w.e(OP_I32_OR);
    w.get(pb); w.load32(0); w.i32(1); w.e(OP_I32_NE); w.e(OP_I32_OR);
    w.get(pb); w.load32(12); w.i32(0); w.e(OP_I32_NE); w.e(OP_I32_OR);
    w.e(OP_IF, BLOCK_VOID); w.i32(-2); w.e(OP_RETURN); w.e(OP_END);
    w.get(pa); w.load32(4); w.set(lenA);
    w.get(pb); w.load32(4); w.set(lenB);
    w.get(lenA); w.get(lenB); w.get(lenA); w.get(lenB); w.e(OP_I32_LT_S, OP_SELECT); w.set(minLen);
    w.get(pa); w.load32(16); w.set(dpa);
    w.get(pb); w.load32(16); w.set(dpb);
    w.i32(0); w.set(i);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.i32(16); w.e(OP_I32_ADD); w.get(minLen); w.e(OP_I32_LE_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dpa); w.get(i); w.e(OP_I32_ADD); w.v128Load(0);
    w.get(dpb); w.get(i); w.e(OP_I32_ADD); w.v128Load(0);
    w.i8x16Eq(); w.i8x16Bitmask(); w.i32(0xffff); w.e(OP_I32_XOR); w.tee(m);
    w.e(OP_IF, BLOCK_VOID);
    w.get(i); w.get(m); w.i32Ctz(); w.e(OP_I32_ADD); w.set(k);
    w.i32(-1); w.i32(1);
    w.get(dpa); w.get(k); w.e(OP_I32_ADD); w.load8u(0);
    w.get(dpb); w.get(k); w.e(OP_I32_ADD); w.load8u(0);
    w.e(OP_I32_LT_U, OP_SELECT, OP_RETURN);
    w.e(OP_END);
    w.get(i); w.i32(16); w.e(OP_I32_ADD); w.set(i);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.get(minLen); w.e(OP_I32_LT_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dpa); w.get(i); w.e(OP_I32_ADD); w.load8u(0); w.set(va);
    w.get(dpb); w.get(i); w.e(OP_I32_ADD); w.load8u(0); w.set(vb);
    w.get(va); w.get(vb); w.e(OP_I32_NE);
    w.e(OP_IF, BLOCK_VOID);
    w.i32(-1); w.i32(1); w.get(va); w.get(vb); w.e(OP_I32_LT_U, OP_SELECT, OP_RETURN);
    w.e(OP_END);
    w.get(i); w.i32(1); w.e(OP_I32_ADD); w.set(i);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.get(lenA); w.get(lenB); w.e(OP_I32_LT_S);
    w.e(OP_IF, BLOCK_VOID); w.i32(-1); w.e(OP_RETURN); w.e(OP_END);
    w.get(lenA); w.get(lenB); w.e(OP_I32_GT_S);
    w.e(OP_IF, BLOCK_VOID); w.i32(1); w.e(OP_RETURN); w.e(OP_END);
    w.i32(0);
  });

  // 43. lm_bytes_starts(a_h: i32, pfx_h: i32) -> i32 (-1 sentinel if not both LM u8[]/LmStr, else 0 or 1)
  addFn([VAL_I32, VAL_I32], [VAL_I32], (w) => {
    const pa = w.allocI32();
    const pp = w.allocI32();
    const ka = w.allocI32();
    const kp = w.allocI32();
    const lenA = w.allocI32();
    const lenP = w.allocI32();
    const dpa = w.allocI32();
    const dpp = w.allocI32();
    const i = w.allocI32();
    w.get(0); w.i32(LM_TAG); w.e(OP_I32_AND); w.e(OP_I32_EQZ);
    w.get(1); w.i32(LM_TAG); w.e(OP_I32_AND); w.e(OP_I32_EQZ); w.e(OP_I32_OR);
    w.e(OP_IF, BLOCK_VOID); w.i32(-1); w.e(OP_RETURN); w.e(OP_END);
    w.get(0); w.i32(LM_PTR_MASK); w.e(OP_I32_AND); w.set(pa);
    w.get(1); w.i32(LM_PTR_MASK); w.e(OP_I32_AND); w.set(pp);
    w.get(pa); w.load32(0); w.set(ka);
    w.get(ka); w.i32(5); w.e(OP_I32_EQ);
    w.e(OP_IF, BLOCK_VOID);
    w.get(pa); w.load32(4); w.set(lenA);
    w.get(pa); w.load32(8); w.set(dpa);
    w.e(OP_ELSE);
    w.get(ka); w.i32(1); w.e(OP_I32_EQ); w.get(pa); w.load32(12); w.e(OP_I32_EQZ); w.e(OP_I32_AND);
    w.e(OP_IF, BLOCK_VOID);
    w.get(pa); w.load32(4); w.set(lenA);
    w.get(pa); w.load32(16); w.set(dpa);
    w.e(OP_ELSE);
    w.i32(-1); w.e(OP_RETURN);
    w.e(OP_END);
    w.e(OP_END);
    w.get(pp); w.load32(0); w.set(kp);
    w.get(kp); w.i32(5); w.e(OP_I32_EQ);
    w.e(OP_IF, BLOCK_VOID);
    w.get(pp); w.load32(4); w.set(lenP);
    w.get(pp); w.load32(8); w.set(dpp);
    w.e(OP_ELSE);
    w.get(kp); w.i32(1); w.e(OP_I32_EQ); w.get(pp); w.load32(12); w.e(OP_I32_EQZ); w.e(OP_I32_AND);
    w.e(OP_IF, BLOCK_VOID);
    w.get(pp); w.load32(4); w.set(lenP);
    w.get(pp); w.load32(16); w.set(dpp);
    w.e(OP_ELSE);
    w.i32(-1); w.e(OP_RETURN);
    w.e(OP_END);
    w.e(OP_END);
    w.get(lenP); w.get(lenA); w.e(OP_I32_GT_S);
    w.e(OP_IF, BLOCK_VOID); w.i32(0); w.e(OP_RETURN); w.e(OP_END);
    w.i32(0); w.set(i);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.i32(16); w.e(OP_I32_ADD); w.get(lenP); w.e(OP_I32_LE_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dpa); w.get(i); w.e(OP_I32_ADD); w.v128Load(0);
    w.get(dpp); w.get(i); w.e(OP_I32_ADD); w.v128Load(0);
    w.i8x16Eq(); w.i8x16AllTrue(); w.e(OP_I32_EQZ);
    w.e(OP_IF, BLOCK_VOID); w.i32(0); w.e(OP_RETURN); w.e(OP_END);
    w.get(i); w.i32(16); w.e(OP_I32_ADD); w.set(i);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.get(lenP); w.e(OP_I32_LT_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dpa); w.get(i); w.e(OP_I32_ADD); w.load8u(0);
    w.get(dpp); w.get(i); w.e(OP_I32_ADD); w.load8u(0);
    w.e(OP_I32_NE);
    w.e(OP_IF, BLOCK_VOID); w.i32(0); w.e(OP_RETURN); w.e(OP_END);
    w.get(i); w.i32(1); w.e(OP_I32_ADD); w.set(i);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.i32(1);
  });

  // 44. lm_bytes_ends(a_h: i32, sfx_h: i32) -> i32 (-1 sentinel if not both LM u8[]/LmStr, else 0 or 1)
  addFn([VAL_I32, VAL_I32], [VAL_I32], (w) => {
    const pa = w.allocI32();
    const ps = w.allocI32();
    const ka = w.allocI32();
    const ks = w.allocI32();
    const lenA = w.allocI32();
    const lenS = w.allocI32();
    const dpa = w.allocI32();
    const dps = w.allocI32();
    const i = w.allocI32();
    w.get(0); w.i32(LM_TAG); w.e(OP_I32_AND); w.e(OP_I32_EQZ);
    w.get(1); w.i32(LM_TAG); w.e(OP_I32_AND); w.e(OP_I32_EQZ); w.e(OP_I32_OR);
    w.e(OP_IF, BLOCK_VOID); w.i32(-1); w.e(OP_RETURN); w.e(OP_END);
    w.get(0); w.i32(LM_PTR_MASK); w.e(OP_I32_AND); w.set(pa);
    w.get(1); w.i32(LM_PTR_MASK); w.e(OP_I32_AND); w.set(ps);
    w.get(pa); w.load32(0); w.set(ka);
    w.get(ka); w.i32(5); w.e(OP_I32_EQ);
    w.e(OP_IF, BLOCK_VOID);
    w.get(pa); w.load32(4); w.set(lenA);
    w.get(pa); w.load32(8); w.set(dpa);
    w.e(OP_ELSE);
    w.get(ka); w.i32(1); w.e(OP_I32_EQ); w.get(pa); w.load32(12); w.e(OP_I32_EQZ); w.e(OP_I32_AND);
    w.e(OP_IF, BLOCK_VOID);
    w.get(pa); w.load32(4); w.set(lenA);
    w.get(pa); w.load32(16); w.set(dpa);
    w.e(OP_ELSE);
    w.i32(-1); w.e(OP_RETURN);
    w.e(OP_END);
    w.e(OP_END);
    w.get(ps); w.load32(0); w.set(ks);
    w.get(ks); w.i32(5); w.e(OP_I32_EQ);
    w.e(OP_IF, BLOCK_VOID);
    w.get(ps); w.load32(4); w.set(lenS);
    w.get(ps); w.load32(8); w.set(dps);
    w.e(OP_ELSE);
    w.get(ks); w.i32(1); w.e(OP_I32_EQ); w.get(ps); w.load32(12); w.e(OP_I32_EQZ); w.e(OP_I32_AND);
    w.e(OP_IF, BLOCK_VOID);
    w.get(ps); w.load32(4); w.set(lenS);
    w.get(ps); w.load32(16); w.set(dps);
    w.e(OP_ELSE);
    w.i32(-1); w.e(OP_RETURN);
    w.e(OP_END);
    w.e(OP_END);
    w.get(lenS); w.get(lenA); w.e(OP_I32_GT_S);
    w.e(OP_IF, BLOCK_VOID); w.i32(0); w.e(OP_RETURN); w.e(OP_END);
    w.get(dpa); w.get(lenA); w.get(lenS); w.e(OP_I32_SUB, OP_I32_ADD); w.set(dpa);
    w.i32(0); w.set(i);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.i32(16); w.e(OP_I32_ADD); w.get(lenS); w.e(OP_I32_LE_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dpa); w.get(i); w.e(OP_I32_ADD); w.v128Load(0);
    w.get(dps); w.get(i); w.e(OP_I32_ADD); w.v128Load(0);
    w.i8x16Eq(); w.i8x16AllTrue(); w.e(OP_I32_EQZ);
    w.e(OP_IF, BLOCK_VOID); w.i32(0); w.e(OP_RETURN); w.e(OP_END);
    w.get(i); w.i32(16); w.e(OP_I32_ADD); w.set(i);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.get(lenS); w.e(OP_I32_LT_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dpa); w.get(i); w.e(OP_I32_ADD); w.load8u(0);
    w.get(dps); w.get(i); w.e(OP_I32_ADD); w.load8u(0);
    w.e(OP_I32_NE);
    w.e(OP_IF, BLOCK_VOID); w.i32(0); w.e(OP_RETURN); w.e(OP_END);
    w.get(i); w.i32(1); w.e(OP_I32_ADD); w.set(i);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.i32(1);
  });

  // 45. lm_bytes_utf8_valid(h: i32) -> i32 (-1 sentinel if not LM u8[], else 0 or 1)
  addFn([VAL_I32], [VAL_I32], (w) => {
    const p = w.allocI32();
    const len = w.allocI32();
    const dp = w.allocI32();
    const i = w.allocI32();
    const b0 = w.allocI32();
    const b1 = w.allocI32();
    const b2 = w.allocI32();
    const b3 = w.allocI32();
    w.get(0); w.i32(LM_TAG); w.e(OP_I32_AND); w.e(OP_I32_EQZ);
    w.e(OP_IF, BLOCK_VOID); w.i32(-1); w.e(OP_RETURN); w.e(OP_END);
    w.get(0); w.i32(LM_PTR_MASK); w.e(OP_I32_AND); w.set(p);
    w.get(p); w.load32(0); w.i32(1); w.e(OP_I32_NE);
    w.get(p); w.load32(12); w.i32(0); w.e(OP_I32_NE); w.e(OP_I32_OR);
    w.e(OP_IF, BLOCK_VOID); w.i32(-1); w.e(OP_RETURN); w.e(OP_END);
    w.get(p); w.load32(4); w.set(len);
    w.get(p); w.load32(16); w.set(dp);
    w.i32(0); w.set(i);
    w.e(OP_LOOP, BLOCK_VOID);
    // 16B/iter v128 ASCII fast skip
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.i32(16); w.e(OP_I32_ADD); w.get(len); w.e(OP_I32_LE_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dp); w.get(i); w.e(OP_I32_ADD); w.v128Load(0); w.i8x16Bitmask(); w.e(OP_I32_EQZ);
    w.e(OP_IF, BLOCK_VOID);
    w.get(i); w.i32(16); w.e(OP_I32_ADD); w.set(i);
    w.e(OP_BR, 2);
    w.e(OP_END);
    w.e(OP_END);
    w.e(OP_END);
    w.get(i); w.get(len); w.e(OP_I32_GE_S);
    w.e(OP_IF, BLOCK_VOID); w.i32(1); w.e(OP_RETURN); w.e(OP_END);
    w.get(dp); w.get(i); w.e(OP_I32_ADD); w.load8u(0); w.set(b0);
    // ASCII byte < 0x80
    w.get(b0); w.i32(0x80); w.e(OP_I32_LT_U);
    w.e(OP_IF, BLOCK_VOID);
    w.get(i); w.i32(1); w.e(OP_I32_ADD); w.set(i);
    w.e(OP_BR, 1);
    w.e(OP_END);
    // 2-byte: 0xc2..0xdf
    w.get(b0); w.i32(0xc2); w.e(OP_I32_GE_U);
    w.get(b0); w.i32(0xdf); w.e(OP_I32_LE_U); w.e(OP_I32_AND);
    w.e(OP_IF, BLOCK_VOID);
    w.get(i); w.i32(1); w.e(OP_I32_ADD); w.get(len); w.e(OP_I32_GE_S);
    w.e(OP_IF, BLOCK_VOID); w.i32(0); w.e(OP_RETURN); w.e(OP_END);
    w.get(dp); w.get(i); w.i32(1); w.e(OP_I32_ADD, OP_I32_ADD); w.load8u(0); w.i32(0xc0); w.e(OP_I32_AND); w.i32(0x80); w.e(OP_I32_NE);
    w.e(OP_IF, BLOCK_VOID); w.i32(0); w.e(OP_RETURN); w.e(OP_END);
    w.get(i); w.i32(2); w.e(OP_I32_ADD); w.set(i);
    w.e(OP_BR, 1);
    w.e(OP_END);
    // 3-byte: 0xe0..0xef
    w.get(b0); w.i32(0xe0); w.e(OP_I32_GE_U);
    w.get(b0); w.i32(0xef); w.e(OP_I32_LE_U); w.e(OP_I32_AND);
    w.e(OP_IF, BLOCK_VOID);
    w.get(i); w.i32(2); w.e(OP_I32_ADD); w.get(len); w.e(OP_I32_GE_S);
    w.e(OP_IF, BLOCK_VOID); w.i32(0); w.e(OP_RETURN); w.e(OP_END);
    w.get(dp); w.get(i); w.i32(1); w.e(OP_I32_ADD, OP_I32_ADD); w.load8u(0); w.set(b1);
    w.get(dp); w.get(i); w.i32(2); w.e(OP_I32_ADD, OP_I32_ADD); w.load8u(0); w.set(b2);
    w.get(b1); w.i32(0xc0); w.e(OP_I32_AND); w.i32(0x80); w.e(OP_I32_NE);
    w.get(b2); w.i32(0xc0); w.e(OP_I32_AND); w.i32(0x80); w.e(OP_I32_NE); w.e(OP_I32_OR);
    w.e(OP_IF, BLOCK_VOID); w.i32(0); w.e(OP_RETURN); w.e(OP_END);
    w.get(b0); w.i32(0xe0); w.e(OP_I32_EQ); w.get(b1); w.i32(0xa0); w.e(OP_I32_LT_U); w.e(OP_I32_AND);
    w.get(b0); w.i32(0xed); w.e(OP_I32_EQ); w.get(b1); w.i32(0xa0); w.e(OP_I32_GE_U); w.e(OP_I32_AND); w.e(OP_I32_OR);
    w.e(OP_IF, BLOCK_VOID); w.i32(0); w.e(OP_RETURN); w.e(OP_END);
    w.get(i); w.i32(3); w.e(OP_I32_ADD); w.set(i);
    w.e(OP_BR, 1);
    w.e(OP_END);
    // 4-byte: 0xf0..0xf4
    w.get(b0); w.i32(0xf0); w.e(OP_I32_GE_U);
    w.get(b0); w.i32(0xf4); w.e(OP_I32_LE_U); w.e(OP_I32_AND);
    w.e(OP_IF, BLOCK_VOID);
    w.get(i); w.i32(3); w.e(OP_I32_ADD); w.get(len); w.e(OP_I32_GE_S);
    w.e(OP_IF, BLOCK_VOID); w.i32(0); w.e(OP_RETURN); w.e(OP_END);
    w.get(dp); w.get(i); w.i32(1); w.e(OP_I32_ADD, OP_I32_ADD); w.load8u(0); w.set(b1);
    w.get(dp); w.get(i); w.i32(2); w.e(OP_I32_ADD, OP_I32_ADD); w.load8u(0); w.set(b2);
    w.get(dp); w.get(i); w.i32(3); w.e(OP_I32_ADD, OP_I32_ADD); w.load8u(0); w.set(b3);
    w.get(b1); w.i32(0xc0); w.e(OP_I32_AND); w.i32(0x80); w.e(OP_I32_NE);
    w.get(b2); w.i32(0xc0); w.e(OP_I32_AND); w.i32(0x80); w.e(OP_I32_NE); w.e(OP_I32_OR);
    w.get(b3); w.i32(0xc0); w.e(OP_I32_AND); w.i32(0x80); w.e(OP_I32_NE); w.e(OP_I32_OR);
    w.e(OP_IF, BLOCK_VOID); w.i32(0); w.e(OP_RETURN); w.e(OP_END);
    w.get(b0); w.i32(0xf0); w.e(OP_I32_EQ); w.get(b1); w.i32(0x90); w.e(OP_I32_LT_U); w.e(OP_I32_AND);
    w.get(b0); w.i32(0xf4); w.e(OP_I32_EQ); w.get(b1); w.i32(0x90); w.e(OP_I32_GE_U); w.e(OP_I32_AND); w.e(OP_I32_OR);
    w.e(OP_IF, BLOCK_VOID); w.i32(0); w.e(OP_RETURN); w.e(OP_END);
    w.get(i); w.i32(4); w.e(OP_I32_ADD); w.set(i);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.i32(0); w.e(OP_RETURN);
    w.e(OP_END);
    w.i32(1);
  });

  // 46. lm_bytes_find_any(h: i32, set_h: i32, start: i32) -> i32 (-2 sentinel if not LM u8[]/LmStr)
  addFn([VAL_I32, VAL_I32, VAL_I32], [VAL_I32], (w) => {
    const ph = w.allocI32();
    const ps = w.allocI32();
    const kh = w.allocI32();
    const ks = w.allocI32();
    const len = w.allocI32();
    const dp = w.allocI32();
    const m = w.allocI32();
    const sp = w.allocI32();
    const i = w.allocI32();
    const k = w.allocI32();
    const ch = w.allocI32();
    const mask = w.allocI32();
    const oldHp = w.allocI32();
    const lutPtr = w.allocI32();
    const v0 = w.allocV128();
    const v1 = w.allocV128();
    const v2 = w.allocV128();
    const v3 = w.allocV128();
    const vc = w.allocV128();
    w.get(0); w.i32(LM_TAG); w.e(OP_I32_AND); w.e(OP_I32_EQZ);
    w.get(1); w.i32(LM_TAG); w.e(OP_I32_AND); w.e(OP_I32_EQZ); w.e(OP_I32_OR);
    w.e(OP_IF, BLOCK_VOID); w.i32(-2); w.e(OP_RETURN); w.e(OP_END);
    w.get(0); w.i32(LM_PTR_MASK); w.e(OP_I32_AND); w.set(ph);
    w.get(1); w.i32(LM_PTR_MASK); w.e(OP_I32_AND); w.set(ps);
    w.get(ph); w.load32(0); w.set(kh);
    w.get(kh); w.i32(1); w.e(OP_I32_EQ);
    w.e(OP_IF, BLOCK_VOID);
    w.get(ph); w.load32(12); w.i32(0); w.e(OP_I32_NE);
    w.e(OP_IF, BLOCK_VOID); w.i32(-2); w.e(OP_RETURN); w.e(OP_END);
    w.get(ph); w.load32(4); w.set(len);
    w.get(ph); w.load32(16); w.set(dp);
    w.e(OP_ELSE);
    w.get(kh); w.i32(5); w.e(OP_I32_EQ);
    w.e(OP_IF, BLOCK_VOID);
    w.get(ph); w.load32(4); w.set(len);
    w.get(ph); w.load32(8); w.set(dp);
    w.e(OP_ELSE);
    w.i32(-2); w.e(OP_RETURN);
    w.e(OP_END);
    w.e(OP_END);
    w.get(ps); w.load32(0); w.set(ks);
    w.get(ks); w.i32(1); w.e(OP_I32_EQ);
    w.e(OP_IF, BLOCK_VOID);
    w.get(ps); w.load32(12); w.i32(0); w.e(OP_I32_NE);
    w.e(OP_IF, BLOCK_VOID); w.i32(-2); w.e(OP_RETURN); w.e(OP_END);
    w.get(ps); w.load32(4); w.set(m);
    w.get(ps); w.load32(16); w.set(sp);
    w.e(OP_ELSE);
    w.get(ks); w.i32(5); w.e(OP_I32_EQ);
    w.e(OP_IF, BLOCK_VOID);
    w.get(ps); w.load32(4); w.set(m);
    w.get(ps); w.load32(8); w.set(sp);
    w.e(OP_ELSE);
    w.i32(-2); w.e(OP_RETURN);
    w.e(OP_END);
    w.e(OP_END);
    w.get(2); w.set(i);
    w.get(i); w.i32(0); w.e(OP_I32_LT_S);
    w.e(OP_IF, BLOCK_VOID); w.i32(0); w.set(i); w.e(OP_END);
    w.get(m); w.e(OP_I32_EQZ); w.get(i); w.get(len); w.e(OP_I32_GE_S); w.e(OP_I32_OR);
    w.e(OP_IF, BLOCK_VOID); w.i32(-1); w.e(OP_RETURN); w.e(OP_END);
    w.get(dp); w.get(i); w.get(len); w.get(sp); w.get(m); w.i32(1);
    w.call(fns.scan_set_first); w.tee(i);
    w.get(len); w.e(OP_I32_LT_S);
    w.e(OP_IF, VAL_I32); w.get(i); w.e(OP_ELSE); w.i32(-1); w.e(OP_END);
  });

  // 47. lm_bytes_hex_encode(h: i32) -> i32 (0 sentinel if not LM u8[], else zero-copy LmStr kind=5)
  addFn([VAL_I32], [VAL_I32], (w) => {
    const p = w.allocI32();
    const len = w.allocI32();
    const outLen = w.allocI32();
    const hdr = w.allocI32();
    const dst = w.allocI32();
    const dp = w.allocI32();
    const i = w.allocI32();
    const b = w.allocI32();
    const nib = w.allocI32();
    const vlut = w.allocV128();
    const v0f = w.allocV128();
    const vv = w.allocV128();
    const vhi = w.allocV128();
    const vlo = w.allocV128();
    w.get(0); w.i32(LM_TAG); w.e(OP_I32_AND); w.e(OP_I32_EQZ);
    w.e(OP_IF, BLOCK_VOID); w.i32(0); w.e(OP_RETURN); w.e(OP_END);
    w.get(0); w.i32(LM_PTR_MASK); w.e(OP_I32_AND); w.set(p);
    w.get(p); w.load32(0); w.i32(1); w.e(OP_I32_NE);
    w.get(p); w.load32(12); w.i32(0); w.e(OP_I32_NE); w.e(OP_I32_OR);
    w.e(OP_IF, BLOCK_VOID); w.i32(0); w.e(OP_RETURN); w.e(OP_END);
    w.get(p); w.load32(4); w.set(len);
    w.get(len); w.i32(1); w.e(OP_I32_SHL); w.set(outLen);
    w.i32(16); w.get(outLen); w.e(OP_I32_ADD); w.call(fns.alloc); w.set(hdr);
    w.get(hdr); w.i32(16); w.e(OP_I32_ADD); w.set(dst);
    w.get(hdr); w.i32(5); w.store32(0);
    w.get(hdr); w.get(outLen); w.store32(4);
    w.get(hdr); w.get(dst); w.store32(8);
    w.get(hdr); w.i32(0); w.store32(12);
    w.get(p); w.load32(16); w.set(dp);
    w.i32(0); w.set(i);
    w.get(len); w.i32(16); w.e(OP_I32_GE_S);
    w.e(OP_IF, BLOCK_VOID);
    w.v128ConstBytes([48,49,50,51,52,53,54,55,56,57,97,98,99,100,101,102]); w.set(vlut);
    w.i32(15); w.i8x16Splat(); w.set(v0f);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.i32(16); w.e(OP_I32_ADD); w.get(len); w.e(OP_I32_LE_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dp); w.get(i); w.e(OP_I32_ADD); w.v128Load(0); w.set(vv);
    w.get(vv); w.i32(4); w.i8x16ShrU(); w.set(vhi);
    w.get(vv); w.get(v0f); w.v128And(); w.set(vlo);
    w.get(dst); w.get(i); w.i32(1); w.e(OP_I32_SHL, OP_I32_ADD);
    w.get(vlut); w.get(vhi); w.get(vlo); w.i8x16Shuffle([0,16,1,17,2,18,3,19,4,20,5,21,6,22,7,23]); w.i8x16Swizzle();
    w.v128Store(0);
    w.get(dst); w.get(i); w.i32(1); w.e(OP_I32_SHL, OP_I32_ADD);
    w.get(vlut); w.get(vhi); w.get(vlo); w.i8x16Shuffle([8,24,9,25,10,26,11,27,12,28,13,29,14,30,15,31]); w.i8x16Swizzle();
    w.v128Store(16);
    w.get(i); w.i32(16); w.e(OP_I32_ADD); w.set(i);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.e(OP_END);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.get(len); w.e(OP_I32_LT_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dp); w.get(i); w.e(OP_I32_ADD); w.load8u(0); w.set(b);
    w.get(b); w.i32(4); w.e(OP_I32_SHR_U); w.set(nib);
    w.get(dst); w.get(i); w.i32(1); w.e(OP_I32_SHL, OP_I32_ADD);
    w.get(nib); w.i32(48); w.e(OP_I32_ADD);
    w.get(nib); w.i32(87); w.e(OP_I32_ADD);
    w.get(nib); w.i32(10); w.e(OP_I32_LT_U, OP_SELECT);
    w.store8(0);
    w.get(b); w.i32(15); w.e(OP_I32_AND); w.set(nib);
    w.get(dst); w.get(i); w.i32(1); w.e(OP_I32_SHL, OP_I32_ADD);
    w.get(nib); w.i32(48); w.e(OP_I32_ADD);
    w.get(nib); w.i32(87); w.e(OP_I32_ADD);
    w.get(nib); w.i32(10); w.e(OP_I32_LT_U, OP_SELECT);
    w.store8(1);
    w.get(i); w.i32(1); w.e(OP_I32_ADD); w.set(i);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.get(hdr); w.i32(LM_TAG); w.e(OP_I32_OR);
  });

  // 48. lm_bytes_hex_decode(h: i32) -> i32 (0 sentinel if not LM LmStr/u8[], null_const on invalid, else LM u8[])
  addFn([VAL_I32], [VAL_I32], (w) => {
    const p = w.allocI32();
    const k = w.allocI32();
    const slen = w.allocI32();
    const sp = w.allocI32();
    const n = w.allocI32();
    const outH = w.allocI32();
    const dpo = w.allocI32();
    const i = w.allocI32();
    const c = w.allocI32();
    const hi = w.allocI32();
    const lo = w.allocI32();
    const v0 = w.allocV128();
    const v10 = w.allocV128();
    const v20 = w.allocV128();
    const va = w.allocV128();
    const v6 = w.allocV128();
    const vaf = w.allocV128();
    const vc = w.allocV128();
    const vd = w.allocV128();
    const vl = w.allocV128();
    const vhx = w.allocV128();
    const vok0 = w.allocV128();
    const vn0 = w.allocV128();
    const vn1 = w.allocV128();
    w.get(0); w.i32(LM_TAG); w.e(OP_I32_AND); w.e(OP_I32_EQZ);
    w.e(OP_IF, BLOCK_VOID); w.i32(0); w.e(OP_RETURN); w.e(OP_END);
    w.get(0); w.i32(LM_PTR_MASK); w.e(OP_I32_AND); w.set(p);
    w.get(p); w.load32(0); w.set(k);
    w.get(k); w.i32(5); w.e(OP_I32_EQ);
    w.e(OP_IF, BLOCK_VOID);
    w.get(p); w.load32(4); w.set(slen);
    w.get(p); w.load32(8); w.set(sp);
    w.e(OP_ELSE);
    w.get(k); w.i32(1); w.e(OP_I32_EQ);
    w.get(p); w.load32(12); w.e(OP_I32_EQZ); w.e(OP_I32_AND);
    w.e(OP_IF, BLOCK_VOID);
    w.get(p); w.load32(4); w.set(slen);
    w.get(p); w.load32(16); w.set(sp);
    w.e(OP_ELSE);
    w.i32(0); w.e(OP_RETURN);
    w.e(OP_END);
    w.e(OP_END);
    w.get(slen); w.i32(1); w.e(OP_I32_AND);
    w.e(OP_IF, BLOCK_VOID); w.call(imp.null_const); w.e(OP_RETURN); w.e(OP_END);
    w.get(slen); w.i32(1); w.e(OP_I32_SHR_U); w.set(n);
    w.i32(0); w.get(n); w.get(n); w.call(fns.tbuf_new); w.set(outH);
    w.get(outH); w.i32(LM_PTR_MASK); w.e(OP_I32_AND); w.load32(16); w.set(dpo);
    w.i32(0); w.set(i);
    // 32 hex chars -> 16 bytes per iteration!
    w.get(n); w.i32(16); w.e(OP_I32_GE_S);
    w.e(OP_IF, BLOCK_VOID);
    w.i32(48); w.i8x16Splat(); w.set(v0);
    w.i32(10); w.i8x16Splat(); w.set(v10);
    w.i32(0x20); w.i8x16Splat(); w.set(v20);
    w.i32(97); w.i8x16Splat(); w.set(va);
    w.i32(6); w.i8x16Splat(); w.set(v6);
    w.i32(87); w.i8x16Splat(); w.set(vaf);
    const decodeChunk16 = (off: number, dstNib: number, dstOk: number | null) => {
      w.get(sp); w.get(i); w.i32(1); w.e(OP_I32_SHL, OP_I32_ADD); w.v128Load(off); w.set(vc);
      w.get(vc); w.get(v0); w.i8x16Sub(); w.get(v10); w.i8x16LtU(); w.set(vd);
      w.get(vc); w.get(v20); w.v128Or(); w.set(vl);
      w.get(vl); w.get(va); w.i8x16Sub(); w.get(v6); w.i8x16LtU(); w.set(vhx);
      if (dstOk !== null) {
        w.get(vd); w.get(vhx); w.v128Or(); w.set(dstOk);
      } else {
        w.get(vok0); w.get(vd); w.get(vhx); w.v128Or(); w.v128And(); w.i8x16AllTrue(); w.e(OP_I32_EQZ);
        w.e(OP_IF, BLOCK_VOID); w.call(imp.null_const); w.e(OP_RETURN); w.e(OP_END);
      }
      w.get(vd); w.get(vc); w.get(v0); w.i8x16Sub(); w.v128And();
      w.get(vhx); w.get(vl); w.get(vaf); w.i8x16Sub(); w.v128And();
      w.v128Or(); w.set(dstNib);
    };
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.i32(16); w.e(OP_I32_ADD); w.get(n); w.e(OP_I32_LE_S);
    w.e(OP_IF, BLOCK_VOID);
    decodeChunk16(0, vn0, vok0);
    decodeChunk16(16, vn1, null);
    w.get(dpo); w.get(i); w.e(OP_I32_ADD);
    w.get(vn0); w.get(vn1); w.i8x16Shuffle([0,2,4,6,8,10,12,14, 16,18,20,22,24,26,28,30]);
    w.i32(4); w.i8x16Shl();
    w.get(vn0); w.get(vn1); w.i8x16Shuffle([1,3,5,7,9,11,13,15, 17,19,21,23,25,27,29,31]);
    w.v128Or();
    w.v128Store(0);
    w.get(i); w.i32(16); w.e(OP_I32_ADD); w.set(i);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.e(OP_END);
    // Scalar tail
    const decodeNib = (off: number, dst: number) => {
      w.get(sp); w.get(i); w.i32(1); w.e(OP_I32_SHL, OP_I32_ADD); w.load8u(off); w.set(c);
      w.get(c); w.i32(48); w.e(OP_I32_SUB); w.i32(10); w.e(OP_I32_LT_U);
      w.e(OP_IF, BLOCK_VOID);
      w.get(c); w.i32(48); w.e(OP_I32_SUB); w.set(dst);
      w.e(OP_ELSE);
      w.get(c); w.i32(0x20); w.e(OP_I32_OR); w.i32(97); w.e(OP_I32_SUB); w.tee(c); w.i32(6); w.e(OP_I32_LT_U);
      w.e(OP_IF, BLOCK_VOID);
      w.get(c); w.i32(10); w.e(OP_I32_ADD); w.set(dst);
      w.e(OP_ELSE);
      w.call(imp.null_const); w.e(OP_RETURN);
      w.e(OP_END);
      w.e(OP_END);
    };
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.get(n); w.e(OP_I32_LT_S);
    w.e(OP_IF, BLOCK_VOID);
    decodeNib(0, hi);
    decodeNib(1, lo);
    w.get(dpo); w.get(i); w.e(OP_I32_ADD);
    w.get(hi); w.i32(4); w.e(OP_I32_SHL); w.get(lo); w.e(OP_I32_OR);
    w.store8(0);
    w.get(i); w.i32(1); w.e(OP_I32_ADD); w.set(i);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.get(outH);
  });

  // 49. lm_bytes_base64_encode(h: i32, urlSafe: i32) -> i32 (0 sentinel if not LM u8[], else LmStr kind=5)
  addFn([VAL_I32, VAL_I32], [VAL_I32], (w) => {
    const p = w.allocI32();
    const len = w.allocI32();
    const maxOut = w.allocI32();
    const hdr = w.allocI32();
    const dst = w.allocI32();
    const dp = w.allocI32();
    const i = w.allocI32();
    const o = w.allocI32();
    const v = w.allocI32();
    const idx = w.allocI32();
    const ma = w.allocV128();
    const mb = w.allocV128();
    const mc = w.allocV128();
    const md = w.allocV128();
    const v51 = w.allocV128();
    const v26 = w.allocV128();
    const v13 = w.allocV128();
    const vlut = w.allocV128();
    const vin = w.allocV128();
    const vidx = w.allocV128();
    w.get(0); w.i32(LM_TAG); w.e(OP_I32_AND); w.e(OP_I32_EQZ);
    w.e(OP_IF, BLOCK_VOID); w.i32(0); w.e(OP_RETURN); w.e(OP_END);
    w.get(0); w.i32(LM_PTR_MASK); w.e(OP_I32_AND); w.set(p);
    w.get(p); w.load32(0); w.i32(1); w.e(OP_I32_NE);
    w.get(p); w.load32(12); w.i32(0); w.e(OP_I32_NE); w.e(OP_I32_OR);
    w.e(OP_IF, BLOCK_VOID); w.i32(0); w.e(OP_RETURN); w.e(OP_END);
    w.get(p); w.load32(4); w.set(len);
    w.get(len); w.i32(2); w.e(OP_I32_ADD); w.i32(3); w.e(OP_I32_DIV_U); w.i32(2); w.e(OP_I32_SHL); w.set(maxOut);
    w.i32(16); w.get(maxOut); w.e(OP_I32_ADD); w.call(fns.alloc); w.set(hdr);
    w.get(hdr); w.i32(16); w.e(OP_I32_ADD); w.set(dst);
    w.get(p); w.load32(16); w.set(dp);
    w.i32(0); w.set(i); w.i32(0); w.set(o);
    // 12 input bytes -> 16 base64 chars per iteration via v128 SIMD!
    w.get(len); w.i32(16); w.e(OP_I32_GE_S);
    w.e(OP_IF, BLOCK_VOID);
    w.i32(0x0000003f); w.i32x4Splat(); w.set(ma);
    w.i32(0x00003f00); w.i32x4Splat(); w.set(mb);
    w.i32(0x003f0000); w.i32x4Splat(); w.set(mc);
    w.i32(0x3f000000); w.i32x4Splat(); w.set(md);
    w.i32(51); w.i8x16Splat(); w.set(v51);
    w.i32(26); w.i8x16Splat(); w.set(v26);
    w.i32(13); w.i8x16Splat(); w.set(v13);
    w.get(1);
    w.e(OP_IF, VAL_V128);
    w.v128ConstBytes([71, 252, 252, 252, 252, 252, 252, 252, 252, 252, 252, 239, 32, 65, 0, 0]);
    w.e(OP_ELSE);
    w.v128ConstBytes([71, 252, 252, 252, 252, 252, 252, 252, 252, 252, 252, 237, 240, 65, 0, 0]);
    w.e(OP_END);
    w.set(vlut);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.i32(16); w.e(OP_I32_ADD); w.get(len); w.e(OP_I32_LE_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dp); w.get(i); w.e(OP_I32_ADD); w.v128Load(0); w.tee(vin);
    w.get(vin); w.i8x16Shuffle([1, 0, 2, 1, 4, 3, 5, 4, 7, 6, 8, 7, 10, 9, 11, 10]); w.set(vin);
    w.get(vin); w.i32(10); w.i32x4ShrU(); w.get(ma); w.v128And();
    w.get(vin); w.i32(4); w.i32x4Shl(); w.get(mb); w.v128And(); w.v128Or();
    w.get(vin); w.i32(6); w.i32x4ShrU(); w.get(mc); w.v128And(); w.v128Or();
    w.get(vin); w.i32(8); w.i32x4Shl(); w.get(md); w.v128And(); w.v128Or();
    w.set(vidx);
    w.get(dst); w.get(o); w.e(OP_I32_ADD);
    w.get(vidx);
    w.get(vlut);
    w.get(vidx); w.get(v51); w.i8x16SubSatU();
    w.get(vidx); w.get(v26); w.i8x16LtU(); w.get(v13); w.v128And();
    w.v128Or();
    w.i8x16Swizzle();
    w.i8x16Add();
    w.v128Store(0);
    w.get(i); w.i32(12); w.e(OP_I32_ADD); w.set(i);
    w.get(o); w.i32(16); w.e(OP_I32_ADD); w.set(o);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.e(OP_END);
    // Scalar tail (3 input bytes -> 2..4 base64 chars)
    const emitChar = () => {
      // stack top: idx (0..63) -> leaves ASCII char on stack
      w.set(idx);
      w.get(idx); w.i32(26); w.e(OP_I32_LT_U);
      w.e(OP_IF, VAL_I32); w.get(idx); w.i32(65); w.e(OP_I32_ADD);
      w.e(OP_ELSE);
      w.get(idx); w.i32(52); w.e(OP_I32_LT_U);
      w.e(OP_IF, VAL_I32); w.get(idx); w.i32(71); w.e(OP_I32_ADD);
      w.e(OP_ELSE);
      w.get(idx); w.i32(62); w.e(OP_I32_LT_U);
      w.e(OP_IF, VAL_I32); w.get(idx); w.i32(4); w.e(OP_I32_SUB);
      w.e(OP_ELSE);
      w.get(idx); w.i32(62); w.e(OP_I32_EQ);
      w.e(OP_IF, VAL_I32); w.i32(45); w.i32(43); w.get(1); w.e(OP_SELECT);
      w.e(OP_ELSE); w.i32(95); w.i32(47); w.get(1); w.e(OP_SELECT);
      w.e(OP_END);
      w.e(OP_END);
      w.e(OP_END);
      w.e(OP_END);
    };
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.get(len); w.e(OP_I32_LT_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dp); w.get(i); w.e(OP_I32_ADD); w.load8u(0); w.i32(16); w.e(OP_I32_SHL); w.set(v);
    w.get(i); w.i32(1); w.e(OP_I32_ADD); w.get(len); w.e(OP_I32_LT_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(v); w.get(dp); w.get(i); w.i32(1); w.e(OP_I32_ADD, OP_I32_ADD); w.load8u(0); w.i32(8); w.e(OP_I32_SHL, OP_I32_OR); w.set(v);
    w.e(OP_END);
    w.get(i); w.i32(2); w.e(OP_I32_ADD); w.get(len); w.e(OP_I32_LT_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(v); w.get(dp); w.get(i); w.i32(2); w.e(OP_I32_ADD, OP_I32_ADD); w.load8u(0); w.e(OP_I32_OR); w.set(v);
    w.e(OP_END);
    w.get(dst); w.get(o); w.e(OP_I32_ADD); w.get(v); w.i32(18); w.e(OP_I32_SHR_U); w.i32(63); w.e(OP_I32_AND); emitChar(); w.store8(0);
    w.get(o); w.i32(1); w.e(OP_I32_ADD); w.set(o);
    w.get(dst); w.get(o); w.e(OP_I32_ADD); w.get(v); w.i32(12); w.e(OP_I32_SHR_U); w.i32(63); w.e(OP_I32_AND); emitChar(); w.store8(0);
    w.get(o); w.i32(1); w.e(OP_I32_ADD); w.set(o);
    w.get(i); w.i32(1); w.e(OP_I32_ADD); w.get(len); w.e(OP_I32_LT_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dst); w.get(o); w.e(OP_I32_ADD); w.get(v); w.i32(6); w.e(OP_I32_SHR_U); w.i32(63); w.e(OP_I32_AND); emitChar(); w.store8(0);
    w.get(o); w.i32(1); w.e(OP_I32_ADD); w.set(o);
    w.e(OP_ELSE);
    w.get(1); w.e(OP_I32_EQZ);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dst); w.get(o); w.e(OP_I32_ADD); w.i32(61); w.store8(0);
    w.get(o); w.i32(1); w.e(OP_I32_ADD); w.set(o);
    w.e(OP_END);
    w.e(OP_END);
    w.get(i); w.i32(2); w.e(OP_I32_ADD); w.get(len); w.e(OP_I32_LT_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dst); w.get(o); w.e(OP_I32_ADD); w.get(v); w.i32(63); w.e(OP_I32_AND); emitChar(); w.store8(0);
    w.get(o); w.i32(1); w.e(OP_I32_ADD); w.set(o);
    w.e(OP_ELSE);
    w.get(1); w.e(OP_I32_EQZ);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dst); w.get(o); w.e(OP_I32_ADD); w.i32(61); w.store8(0);
    w.get(o); w.i32(1); w.e(OP_I32_ADD); w.set(o);
    w.e(OP_END);
    w.e(OP_END);
    w.get(i); w.i32(3); w.e(OP_I32_ADD); w.set(i);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.get(hdr); w.i32(5); w.store32(0);
    w.get(hdr); w.get(o); w.store32(4);
    w.get(hdr); w.get(dst); w.store32(8);
    w.get(hdr); w.i32(0); w.store32(12);
    w.get(hdr); w.i32(LM_TAG); w.e(OP_I32_OR);
  });

  // 50. lm_bytes_base64_decode(h: i32, urlSafe: i32) -> i32 (0 sentinel if not LM LmStr/u8[], else LM u8[])
  addFn([VAL_I32, VAL_I32], [VAL_I32], (w) => {
    const p = w.allocI32();
    const k = w.allocI32();
    const sp = w.allocI32();
    const n = w.allocI32();
    const maxOut = w.allocI32();
    const outH = w.allocI32();
    const outP = w.allocI32();
    const dpo = w.allocI32();
    const i = w.allocI32();
    const o = w.allocI32();
    const acc = w.allocI32();
    const bits = w.allocI32();
    const c = w.allocI32();
    const d = w.allocI32();
    const vA = w.allocV128();
    const va = w.allocV128();
    const v26 = w.allocV128();
    const v0 = w.allocV128();
    const v10 = w.allocV128();
    const vaOff = w.allocV128();
    const v0Off = w.allocV128();
    const vc62 = w.allocV128();
    const vc63 = w.allocV128();
    const v62 = w.allocV128();
    const v63 = w.allocV128();
    const mlo16 = w.allocV128();
    const mlo32 = w.allocV128();
    const vin = w.allocV128();
    const vup = w.allocV128();
    const vlo = w.allocV128();
    const vdg = w.allocV128();
    const v_62 = w.allocV128();
    const v_63 = w.allocV128();
    const vv = w.allocV128();
    const vm0 = w.allocV128();
    const vm1 = w.allocV128();
    w.get(0); w.i32(LM_TAG); w.e(OP_I32_AND); w.e(OP_I32_EQZ);
    w.e(OP_IF, BLOCK_VOID); w.i32(0); w.e(OP_RETURN); w.e(OP_END);
    w.get(0); w.i32(LM_PTR_MASK); w.e(OP_I32_AND); w.set(p);
    w.get(p); w.load32(0); w.set(k);
    w.get(k); w.i32(5); w.e(OP_I32_EQ);
    w.e(OP_IF, BLOCK_VOID);
    w.get(p); w.load32(4); w.set(n);
    w.get(p); w.load32(8); w.set(sp);
    w.e(OP_ELSE);
    w.get(k); w.i32(1); w.e(OP_I32_EQ);
    w.get(p); w.load32(12); w.e(OP_I32_EQZ); w.e(OP_I32_AND);
    w.e(OP_IF, BLOCK_VOID);
    w.get(p); w.load32(4); w.set(n);
    w.get(p); w.load32(16); w.set(sp);
    w.e(OP_ELSE);
    w.i32(0); w.e(OP_RETURN);
    w.e(OP_END);
    w.e(OP_END);
    // Trim leading whitespace
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(n); w.i32(0); w.e(OP_I32_GT_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(sp); w.load8u(0); w.set(c);
    w.get(c); w.i32(32); w.e(OP_I32_EQ);
    w.get(c); w.i32(9); w.e(OP_I32_EQ); w.e(OP_I32_OR);
    w.get(c); w.i32(10); w.e(OP_I32_EQ); w.e(OP_I32_OR);
    w.get(c); w.i32(13); w.e(OP_I32_EQ); w.e(OP_I32_OR);
    w.e(OP_IF, BLOCK_VOID);
    w.get(sp); w.i32(1); w.e(OP_I32_ADD); w.set(sp);
    w.get(n); w.i32(1); w.e(OP_I32_SUB); w.set(n);
    w.e(OP_BR, 2);
    w.e(OP_END);
    w.e(OP_END);
    w.e(OP_END);
    // Trim trailing whitespace
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(n); w.i32(0); w.e(OP_I32_GT_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(sp); w.get(n); w.i32(1); w.e(OP_I32_SUB, OP_I32_ADD); w.load8u(0); w.set(c);
    w.get(c); w.i32(32); w.e(OP_I32_EQ);
    w.get(c); w.i32(9); w.e(OP_I32_EQ); w.e(OP_I32_OR);
    w.get(c); w.i32(10); w.e(OP_I32_EQ); w.e(OP_I32_OR);
    w.get(c); w.i32(13); w.e(OP_I32_EQ); w.e(OP_I32_OR);
    w.e(OP_IF, BLOCK_VOID);
    w.get(n); w.i32(1); w.e(OP_I32_SUB); w.set(n);
    w.e(OP_BR, 2);
    w.e(OP_END);
    w.e(OP_END);
    w.e(OP_END);
    w.get(n); w.i32(3); w.e(OP_I32_ADD); w.i32(2); w.e(OP_I32_SHR_U); w.i32(3); w.e(OP_I32_MUL); w.set(maxOut);
    w.i32(0); w.i32(0); w.get(maxOut); w.i32(16); w.e(OP_I32_ADD); w.call(fns.tbuf_new); w.set(outH);
    w.get(outH); w.i32(LM_PTR_MASK); w.e(OP_I32_AND); w.set(outP);
    w.get(outP); w.load32(16); w.set(dpo);
    w.i32(0); w.set(i); w.i32(0); w.set(o);
    // 16 base64 chars -> 12 output bytes per iteration via v128 SIMD!
    w.get(n); w.i32(16); w.e(OP_I32_GE_S);
    w.e(OP_IF, BLOCK_VOID);
    w.i32(65); w.i8x16Splat(); w.set(vA);
    w.i32(97); w.i8x16Splat(); w.set(va);
    w.i32(26); w.i8x16Splat(); w.set(v26);
    w.i32(48); w.i8x16Splat(); w.set(v0);
    w.i32(10); w.i8x16Splat(); w.set(v10);
    w.i32(71); w.i8x16Splat(); w.set(vaOff);
    w.i32(4); w.i8x16Splat(); w.set(v0Off);
    w.i32(45); w.i32(43); w.get(1); w.e(OP_SELECT); w.i8x16Splat(); w.set(vc62);
    w.i32(95); w.i32(47); w.get(1); w.e(OP_SELECT); w.i8x16Splat(); w.set(vc63);
    w.i32(62); w.i8x16Splat(); w.set(v62);
    w.i32(63); w.i8x16Splat(); w.set(v63);
    w.i32(0x003f003f); w.i32x4Splat(); w.set(mlo16);
    w.i32(0x0000ffff); w.i32x4Splat(); w.set(mlo32);
    w.e(OP_BLOCK, BLOCK_VOID);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.i32(16); w.e(OP_I32_ADD); w.get(n); w.e(OP_I32_LE_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(sp); w.get(i); w.e(OP_I32_ADD); w.v128Load(0); w.set(vin);
    w.get(vin); w.get(vA); w.i8x16Sub(); w.get(v26); w.i8x16LtU(); w.set(vup);
    w.get(vin); w.get(va); w.i8x16Sub(); w.get(v26); w.i8x16LtU(); w.set(vlo);
    w.get(vin); w.get(v0); w.i8x16Sub(); w.get(v10); w.i8x16LtU(); w.set(vdg);
    w.get(vin); w.get(vc62); w.i8x16Eq(); w.set(v_62);
    w.get(vin); w.get(vc63); w.i8x16Eq(); w.set(v_63);
    w.get(vup); w.get(vlo); w.v128Or(); w.get(vdg); w.v128Or(); w.get(v_62); w.v128Or(); w.get(v_63); w.v128Or();
    w.i8x16AllTrue(); w.e(OP_I32_EQZ);
    w.e(OP_IF, BLOCK_VOID); w.e(OP_BR, 3); w.e(OP_END); // break out of block to scalar tail!
    w.get(vup); w.get(vin); w.get(vA); w.i8x16Sub(); w.v128And();
    w.get(vlo); w.get(vin); w.get(vaOff); w.i8x16Sub(); w.v128And(); w.v128Or();
    w.get(vdg); w.get(vin); w.get(v0Off); w.i8x16Add(); w.v128And(); w.v128Or();
    w.get(v_62); w.get(v62); w.v128And(); w.v128Or();
    w.get(v_63); w.get(v63); w.v128And(); w.v128Or();
    w.set(vv);
    w.get(vv); w.get(mlo16); w.v128And(); w.i32(6); w.i16x8Shl();
    w.get(vv); w.i32(8); w.i16x8ShrU();
    w.i16x8Add(); w.set(vm0);
    w.get(vm0); w.get(mlo32); w.v128And(); w.i32(12); w.i32x4Shl();
    w.get(vm0); w.i32(16); w.i32x4ShrU();
    w.i32x4Add(); w.set(vm1);
    w.get(dpo); w.get(o); w.e(OP_I32_ADD);
    w.get(vm1); w.get(vm1); w.i8x16Shuffle([2, 1, 0, 6, 5, 4, 10, 9, 8, 14, 13, 12, 0, 0, 0, 0]);
    w.v128Store(0);
    w.get(i); w.i32(16); w.e(OP_I32_ADD); w.set(i);
    w.get(o); w.i32(12); w.e(OP_I32_ADD); w.set(o);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.e(OP_END);
    w.e(OP_END);
    // Scalar tail (handles padding `=`, whitespace, remaining 1..15 chars)
    w.i32(0); w.set(acc); w.i32(0); w.set(bits);
    w.e(OP_BLOCK, BLOCK_VOID);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.get(n); w.e(OP_I32_LT_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(sp); w.get(i); w.e(OP_I32_ADD); w.load8u(0); w.set(c);
    w.get(i); w.i32(1); w.e(OP_I32_ADD); w.set(i);
    w.get(c); w.i32(61); w.e(OP_I32_EQ); // '='
    w.e(OP_IF, BLOCK_VOID); w.e(OP_BR, 3); w.e(OP_END);
    w.i32(-1); w.set(d);
    w.get(c); w.i32(65); w.e(OP_I32_SUB); w.i32(26); w.e(OP_I32_LT_U);
    w.e(OP_IF, BLOCK_VOID); w.get(c); w.i32(65); w.e(OP_I32_SUB); w.set(d); w.e(OP_END);
    w.get(c); w.i32(97); w.e(OP_I32_SUB); w.i32(26); w.e(OP_I32_LT_U);
    w.e(OP_IF, BLOCK_VOID); w.get(c); w.i32(71); w.e(OP_I32_SUB); w.set(d); w.e(OP_END);
    w.get(c); w.i32(48); w.e(OP_I32_SUB); w.i32(10); w.e(OP_I32_LT_U);
    w.e(OP_IF, BLOCK_VOID); w.get(c); w.i32(4); w.e(OP_I32_ADD); w.set(d); w.e(OP_END);
    w.get(c); w.i32(43); w.e(OP_I32_EQ); w.get(c); w.i32(45); w.e(OP_I32_EQ); w.e(OP_I32_OR);
    w.e(OP_IF, BLOCK_VOID); w.i32(62); w.set(d); w.e(OP_END);
    w.get(c); w.i32(47); w.e(OP_I32_EQ); w.get(c); w.i32(95); w.e(OP_I32_EQ); w.e(OP_I32_OR);
    w.e(OP_IF, BLOCK_VOID); w.i32(63); w.set(d); w.e(OP_END);
    w.get(d); w.i32(0); w.e(OP_I32_GE_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(acc); w.i32(6); w.e(OP_I32_SHL); w.get(d); w.e(OP_I32_OR); w.set(acc);
    w.get(bits); w.i32(6); w.e(OP_I32_ADD); w.set(bits);
    w.get(bits); w.i32(8); w.e(OP_I32_GE_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(bits); w.i32(8); w.e(OP_I32_SUB); w.set(bits);
    w.get(dpo); w.get(o); w.e(OP_I32_ADD);
    w.get(acc); w.get(bits); w.e(OP_I32_SHR_U); w.i32(255); w.e(OP_I32_AND);
    w.store8(0);
    w.get(o); w.i32(1); w.e(OP_I32_ADD); w.set(o);
    w.e(OP_END);
    w.e(OP_END);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.e(OP_END);
    w.get(outP); w.get(o); w.store32(4);
    w.get(outH);
  });

  // 51. lm_cursor_take_digits(h: i32) -> i32 (0 sentinel if not LM Cursor, else zero-copy LmStr)
  addFn([VAL_I32], [VAL_I32], (w) => {
    const p = w.allocI32();
    const start = w.allocI32();
    const pos = w.allocI32();
    const len = w.allocI32();
    const dp = w.allocI32();
    const m = w.allocI32();
    const hdr = w.allocI32();
    const v0 = w.allocV128();
    const v10 = w.allocV128();
    w.get(0); w.i32(LM_TAG); w.e(OP_I32_AND); w.e(OP_I32_EQZ);
    w.e(OP_IF, BLOCK_VOID); w.i32(0); w.e(OP_RETURN); w.e(OP_END);
    w.get(0); w.i32(LM_PTR_MASK); w.e(OP_I32_AND); w.set(p);
    w.get(p); w.load32(0); w.i32(3); w.e(OP_I32_NE);
    w.e(OP_IF, BLOCK_VOID); w.i32(0); w.e(OP_RETURN); w.e(OP_END);
    w.get(p); w.load32(4); w.tee(start); w.set(pos);
    w.get(p); w.load32(8); w.set(len);
    w.get(p); w.load32(12); w.set(dp);
    w.get(len); w.get(pos); w.e(OP_I32_SUB); w.i32(16); w.e(OP_I32_GE_S);
    w.e(OP_IF, BLOCK_VOID);
    w.i32(48); w.i8x16Splat(); w.set(v0);
    w.i32(10); w.i8x16Splat(); w.set(v10);
    w.e(OP_BLOCK, BLOCK_VOID);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(pos); w.i32(16); w.e(OP_I32_ADD); w.get(len); w.e(OP_I32_LE_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dp); w.get(pos); w.e(OP_I32_ADD); w.v128Load(0);
    w.get(v0); w.i8x16Sub(); w.get(v10); w.i8x16LtU();
    w.i8x16Bitmask(); w.i32(0xffff); w.e(OP_I32_XOR); w.tee(m);
    w.e(OP_IF, BLOCK_VOID);
    w.get(pos); w.get(m); w.i32Ctz(); w.e(OP_I32_ADD); w.set(pos);
    w.e(OP_BR, 3);
    w.e(OP_END);
    w.get(pos); w.i32(16); w.e(OP_I32_ADD); w.set(pos);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.e(OP_END);
    w.e(OP_END);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(pos); w.get(len); w.e(OP_I32_LT_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dp); w.get(pos); w.e(OP_I32_ADD); w.load8u(0); w.i32(48); w.e(OP_I32_SUB); w.i32(10); w.e(OP_I32_LT_U);
    w.e(OP_IF, BLOCK_VOID);
    w.get(pos); w.i32(1); w.e(OP_I32_ADD); w.set(pos);
    w.e(OP_BR, 2);
    w.e(OP_END);
    w.e(OP_END);
    w.e(OP_END);
    w.get(p); w.get(pos); w.store32(4);
    w.i32(16); w.call(fns.alloc); w.set(hdr);
    w.get(hdr); w.i32(5); w.store32(0);
    w.get(hdr); w.get(pos); w.get(start); w.e(OP_I32_SUB); w.store32(4);
    w.get(hdr); w.get(dp); w.get(start); w.e(OP_I32_ADD); w.store32(8);
    w.get(hdr); w.i32(0); w.store32(12);
    w.get(hdr); w.i32(LM_TAG); w.e(OP_I32_OR);
  });

  // 52. lm_cursor_take_ident(h: i32) -> i32 (0 sentinel if not LM Cursor, else zero-copy LmStr)
  addFn([VAL_I32], [VAL_I32], (w) => {
    const p = w.allocI32();
    const start = w.allocI32();
    const pos = w.allocI32();
    const len = w.allocI32();
    const dp = w.allocI32();
    const c = w.allocI32();
    const m = w.allocI32();
    const hdr = w.allocI32();
    const v20 = w.allocV128();
    const va = w.allocV128();
    const v26 = w.allocV128();
    const v0 = w.allocV128();
    const v10 = w.allocV128();
    const vus = w.allocV128();
    const vv = w.allocV128();
    w.get(0); w.i32(LM_TAG); w.e(OP_I32_AND); w.e(OP_I32_EQZ);
    w.e(OP_IF, BLOCK_VOID); w.i32(0); w.e(OP_RETURN); w.e(OP_END);
    w.get(0); w.i32(LM_PTR_MASK); w.e(OP_I32_AND); w.set(p);
    w.get(p); w.load32(0); w.i32(3); w.e(OP_I32_NE);
    w.e(OP_IF, BLOCK_VOID); w.i32(0); w.e(OP_RETURN); w.e(OP_END);
    w.get(p); w.load32(4); w.tee(start); w.set(pos);
    w.get(p); w.load32(8); w.set(len);
    w.get(p); w.load32(12); w.set(dp);
    w.get(pos); w.get(len); w.e(OP_I32_LT_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dp); w.get(pos); w.e(OP_I32_ADD); w.load8u(0); w.set(c);
    w.get(c); w.i32(0x20); w.e(OP_I32_OR); w.i32(97); w.e(OP_I32_SUB); w.i32(26); w.e(OP_I32_LT_U);
    w.get(c); w.i32(95); w.e(OP_I32_EQ); w.e(OP_I32_OR);
    w.e(OP_IF, BLOCK_VOID);
    w.get(pos); w.i32(1); w.e(OP_I32_ADD); w.set(pos);
    w.get(len); w.get(pos); w.e(OP_I32_SUB); w.i32(16); w.e(OP_I32_GE_S);
    w.e(OP_IF, BLOCK_VOID);
    w.i32(0x20); w.i8x16Splat(); w.set(v20);
    w.i32(97); w.i8x16Splat(); w.set(va);
    w.i32(26); w.i8x16Splat(); w.set(v26);
    w.i32(48); w.i8x16Splat(); w.set(v0);
    w.i32(10); w.i8x16Splat(); w.set(v10);
    w.i32(95); w.i8x16Splat(); w.set(vus);
    w.e(OP_BLOCK, BLOCK_VOID);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(pos); w.i32(16); w.e(OP_I32_ADD); w.get(len); w.e(OP_I32_LE_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dp); w.get(pos); w.e(OP_I32_ADD); w.v128Load(0); w.set(vv);
    w.get(vv); w.get(v20); w.v128Or(); w.get(va); w.i8x16Sub(); w.get(v26); w.i8x16LtU();
    w.get(vv); w.get(v0); w.i8x16Sub(); w.get(v10); w.i8x16LtU(); w.v128Or();
    w.get(vv); w.get(vus); w.i8x16Eq(); w.v128Or();
    w.i8x16Bitmask(); w.i32(0xffff); w.e(OP_I32_XOR); w.tee(m);
    w.e(OP_IF, BLOCK_VOID);
    w.get(pos); w.get(m); w.i32Ctz(); w.e(OP_I32_ADD); w.set(pos);
    w.e(OP_BR, 3);
    w.e(OP_END);
    w.get(pos); w.i32(16); w.e(OP_I32_ADD); w.set(pos);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.e(OP_END);
    w.e(OP_END);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(pos); w.get(len); w.e(OP_I32_LT_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dp); w.get(pos); w.e(OP_I32_ADD); w.load8u(0); w.set(c);
    w.get(c); w.i32(0x20); w.e(OP_I32_OR); w.i32(97); w.e(OP_I32_SUB); w.i32(26); w.e(OP_I32_LT_U);
    w.get(c); w.i32(48); w.e(OP_I32_SUB); w.i32(10); w.e(OP_I32_LT_U); w.e(OP_I32_OR);
    w.get(c); w.i32(95); w.e(OP_I32_EQ); w.e(OP_I32_OR);
    w.e(OP_IF, BLOCK_VOID);
    w.get(pos); w.i32(1); w.e(OP_I32_ADD); w.set(pos);
    w.e(OP_BR, 2);
    w.e(OP_END);
    w.e(OP_END);
    w.e(OP_END);
    w.e(OP_END);
    w.e(OP_END);
    w.get(p); w.get(pos); w.store32(4);
    w.i32(16); w.call(fns.alloc); w.set(hdr);
    w.get(hdr); w.i32(5); w.store32(0);
    w.get(hdr); w.get(pos); w.get(start); w.e(OP_I32_SUB); w.store32(4);
    w.get(hdr); w.get(dp); w.get(start); w.e(OP_I32_ADD); w.store32(8);
    w.get(hdr); w.i32(0); w.store32(12);
    w.get(hdr); w.i32(LM_TAG); w.e(OP_I32_OR);
  });

  // 53. lm_scan_set_first(dp: i32, start: i32, len: i32, sp: i32, m: i32, wantIn: i32) -> i32
  // Returns first index in [start, len) whose membership in sp[0..m) equals wantIn, or len.
  // 3-tier v128 SIMD: 1..4 (4-way i8x16.eq), 5..8 (2-table i8x16.swizzle nibble-LUT), >8 (256-bit swizzle bitmap).
  addFn([VAL_I32, VAL_I32, VAL_I32, VAL_I32, VAL_I32, VAL_I32], [VAL_I32], (w) => {
    // params: 0=dp, 1=start, 2=len, 3=sp, 4=m, 5=wantIn
    const i = w.allocI32();
    const k = w.allocI32();
    const ch = w.allocI32();
    const mask = w.allocI32();
    const oldHp = w.allocI32();
    const lutPtr = w.allocI32();
    const found = w.allocI32();
    const v0 = w.allocV128();
    const v1 = w.allocV128();
    const v2 = w.allocV128();
    const v3 = w.allocV128();
    const vc = w.allocV128();
    const vidx = w.allocV128();
    const vbit = w.allocV128();
    const v07 = w.allocV128();
    w.get(1); w.set(i);
    w.get(4); w.e(OP_I32_EQZ);
    w.e(OP_IF, BLOCK_VOID);
    w.get(2); w.get(1); w.get(5); w.e(OP_SELECT, OP_RETURN);
    w.e(OP_END);
    // Only enter v128 paths if >= 16 bytes remain
    w.get(2); w.get(i); w.e(OP_I32_SUB); w.i32(16); w.e(OP_I32_GE_S);
    w.e(OP_IF, BLOCK_VOID);
    // Path A: 1 <= m <= 4 -> 4-way i8x16.eq
    w.get(4); w.i32(4); w.e(OP_I32_LE_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(3); w.load8u(0); w.i8x16Splat(); w.set(v0);
    w.get(3); w.i32(1); w.i32(0); w.get(4); w.i32(1); w.e(OP_I32_GT_S, OP_SELECT, OP_I32_ADD); w.load8u(0); w.i8x16Splat(); w.set(v1);
    w.get(3); w.i32(2); w.i32(0); w.get(4); w.i32(2); w.e(OP_I32_GT_S, OP_SELECT, OP_I32_ADD); w.load8u(0); w.i8x16Splat(); w.set(v2);
    w.get(3); w.i32(3); w.i32(0); w.get(4); w.i32(3); w.e(OP_I32_GT_S, OP_SELECT, OP_I32_ADD); w.load8u(0); w.i8x16Splat(); w.set(v3);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.i32(16); w.e(OP_I32_ADD); w.get(2); w.e(OP_I32_LE_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(0); w.get(i); w.e(OP_I32_ADD); w.v128Load(0); w.set(vc);
    w.get(vc); w.get(v0); w.i8x16Eq();
    w.get(vc); w.get(v1); w.i8x16Eq(); w.v128Or();
    w.get(vc); w.get(v2); w.i8x16Eq(); w.v128Or();
    w.get(vc); w.get(v3); w.i8x16Eq(); w.v128Or();
    w.i8x16Bitmask(); w.set(mask);
    w.get(mask); w.get(mask); w.i32(0xffff); w.e(OP_I32_XOR); w.get(5); w.e(OP_SELECT); w.tee(mask);
    w.e(OP_IF, BLOCK_VOID); w.get(i); w.get(mask); w.i32Ctz(); w.e(OP_I32_ADD, OP_RETURN); w.e(OP_END);
    w.get(i); w.i32(16); w.e(OP_I32_ADD); w.set(i);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.e(OP_ELSE);
    // Path B: 5 <= m <= 8 -> zero-false-positive 2-table i8x16.swizzle nibble-LUT
    w.get(4); w.i32(8); w.e(OP_I32_LE_S);
    w.e(OP_IF, BLOCK_VOID);
    w.gget(heapPtrGlobalIdx); w.set(oldHp);
    w.i32(32); w.call(fns.alloc); w.set(lutPtr);
    w.get(lutPtr); w.v128ConstZero(); w.v128Store(0);
    w.get(lutPtr); w.v128ConstZero(); w.v128Store(16);
    w.i32(0); w.set(k);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(k); w.get(4); w.e(OP_I32_LT_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(3); w.get(k); w.e(OP_I32_ADD); w.load8u(0); w.set(ch);
    w.get(lutPtr); w.get(ch); w.i32(15); w.e(OP_I32_AND, OP_I32_ADD);
    w.get(lutPtr); w.get(ch); w.i32(15); w.e(OP_I32_AND, OP_I32_ADD); w.load8u(0);
    w.i32(1); w.get(k); w.e(OP_I32_SHL, OP_I32_OR); w.store8(0);
    w.get(lutPtr); w.i32(16); w.e(OP_I32_ADD); w.get(ch); w.i32(4); w.e(OP_I32_SHR_U, OP_I32_ADD);
    w.get(lutPtr); w.i32(16); w.e(OP_I32_ADD); w.get(ch); w.i32(4); w.e(OP_I32_SHR_U, OP_I32_ADD); w.load8u(0);
    w.i32(1); w.get(k); w.e(OP_I32_SHL, OP_I32_OR); w.store8(0);
    w.get(k); w.i32(1); w.e(OP_I32_ADD); w.set(k);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.get(lutPtr); w.v128Load(0); w.set(v0);
    w.get(lutPtr); w.v128Load(16); w.set(v1);
    w.get(oldHp); w.gset(heapPtrGlobalIdx);
    w.i32(15); w.i8x16Splat(); w.set(v2);
    w.v128ConstZero(); w.set(v3);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.i32(16); w.e(OP_I32_ADD); w.get(2); w.e(OP_I32_LE_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(0); w.get(i); w.e(OP_I32_ADD); w.v128Load(0); w.set(vc);
    w.get(v0); w.get(vc); w.get(v2); w.v128And(); w.i8x16Swizzle();
    w.get(v1); w.get(vc); w.i32(4); w.i8x16ShrU(); w.i8x16Swizzle();
    w.v128And(); w.get(v3); w.i8x16Eq(); w.i8x16Bitmask(); w.set(mask);
    w.get(mask); w.i32(0xffff); w.e(OP_I32_XOR); w.get(mask); w.get(5); w.e(OP_SELECT); w.tee(mask);
    w.e(OP_IF, BLOCK_VOID); w.get(i); w.get(mask); w.i32Ctz(); w.e(OP_I32_ADD, OP_RETURN); w.e(OP_END);
    w.get(i); w.i32(16); w.e(OP_I32_ADD); w.set(i);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.e(OP_ELSE);
    // Path C: m > 8 -> exact 256-bit bitmap lookup via i8x16.swizzle!
    w.gget(heapPtrGlobalIdx); w.set(oldHp);
    w.i32(32); w.call(fns.alloc); w.set(lutPtr);
    w.get(lutPtr); w.v128ConstZero(); w.v128Store(0);
    w.get(lutPtr); w.v128ConstZero(); w.v128Store(16);
    w.i32(0); w.set(k);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(k); w.get(4); w.e(OP_I32_LT_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(3); w.get(k); w.e(OP_I32_ADD); w.load8u(0); w.set(ch);
    w.get(lutPtr); w.get(ch); w.i32(3); w.e(OP_I32_SHR_U, OP_I32_ADD);
    w.get(lutPtr); w.get(ch); w.i32(3); w.e(OP_I32_SHR_U, OP_I32_ADD); w.load8u(0);
    w.i32(1); w.get(ch); w.i32(7); w.e(OP_I32_AND, OP_I32_SHL, OP_I32_OR); w.store8(0);
    w.get(k); w.i32(1); w.e(OP_I32_ADD); w.set(k);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.get(lutPtr); w.v128Load(0); w.set(v0);   // vbm0 (0..127)
    w.get(lutPtr); w.v128Load(16); w.set(v1);  // vbm1 (128..255)
    w.get(oldHp); w.gset(heapPtrGlobalIdx);
    w.i32(16); w.i8x16Splat(); w.set(v2);      // v10
    w.v128ConstZero(); w.set(v3);              // vzero
    w.v128ConstBytes([1, 2, 4, 8, 16, 32, 64, 128, 0, 0, 0, 0, 0, 0, 0, 0]); w.set(vbit);
    w.i32(7); w.i8x16Splat(); w.set(v07);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.i32(16); w.e(OP_I32_ADD); w.get(2); w.e(OP_I32_LE_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(0); w.get(i); w.e(OP_I32_ADD); w.v128Load(0); w.set(vc);
    w.get(vc); w.i32(3); w.i8x16ShrU(); w.set(vidx);
    w.get(v0); w.get(vidx); w.i8x16Swizzle();
    w.get(v1); w.get(vidx); w.get(v2); w.v128Xor(); w.i8x16Swizzle();
    w.v128Or();
    w.get(vbit); w.get(vc); w.get(v07); w.v128And(); w.i8x16Swizzle();
    w.v128And(); w.get(v3); w.i8x16Eq(); w.i8x16Bitmask(); w.set(mask);
    w.get(mask); w.i32(0xffff); w.e(OP_I32_XOR); w.get(mask); w.get(5); w.e(OP_SELECT); w.tee(mask);
    w.e(OP_IF, BLOCK_VOID); w.get(i); w.get(mask); w.i32Ctz(); w.e(OP_I32_ADD, OP_RETURN); w.e(OP_END);
    w.get(i); w.i32(16); w.e(OP_I32_ADD); w.set(i);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.e(OP_END);
    w.e(OP_END);
    w.e(OP_END);
    // Scalar tail (<= 15 bytes)
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.get(2); w.e(OP_I32_LT_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(0); w.get(i); w.e(OP_I32_ADD); w.load8u(0); w.set(ch);
    w.i32(0); w.set(found);
    w.i32(0); w.set(k);
    w.e(OP_BLOCK, BLOCK_VOID);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(k); w.get(4); w.e(OP_I32_LT_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(3); w.get(k); w.e(OP_I32_ADD); w.load8u(0); w.get(ch); w.e(OP_I32_EQ);
    w.e(OP_IF, BLOCK_VOID); w.i32(1); w.set(found); w.e(OP_BR, 3); w.e(OP_END);
    w.get(k); w.i32(1); w.e(OP_I32_ADD); w.set(k);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.e(OP_END);
    w.get(found); w.get(5); w.e(OP_I32_EQ);
    w.e(OP_IF, BLOCK_VOID); w.get(i); w.e(OP_RETURN); w.e(OP_END);
    w.get(i); w.i32(1); w.e(OP_I32_ADD); w.set(i);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.get(2);
  });

  // 54. lm_cursor_take_until_any(h: i32, setH: i32) -> i32 (0 sentinel if not LM Cursor + LM set, else zero-copy LmStr)
  addFn([VAL_I32, VAL_I32], [VAL_I32], (w) => {
    const p = w.allocI32();
    const ps = w.allocI32();
    const ks = w.allocI32();
    const start = w.allocI32();
    const pos = w.allocI32();
    const len = w.allocI32();
    const dp = w.allocI32();
    const sp = w.allocI32();
    const m = w.allocI32();
    const hdr = w.allocI32();
    w.get(0); w.i32(LM_TAG); w.e(OP_I32_AND); w.e(OP_I32_EQZ);
    w.get(1); w.i32(LM_TAG); w.e(OP_I32_AND); w.e(OP_I32_EQZ); w.e(OP_I32_OR);
    w.e(OP_IF, BLOCK_VOID); w.i32(0); w.e(OP_RETURN); w.e(OP_END);
    w.get(0); w.i32(LM_PTR_MASK); w.e(OP_I32_AND); w.set(p);
    w.get(p); w.load32(0); w.i32(3); w.e(OP_I32_NE);
    w.e(OP_IF, BLOCK_VOID); w.i32(0); w.e(OP_RETURN); w.e(OP_END);
    w.get(1); w.i32(LM_PTR_MASK); w.e(OP_I32_AND); w.set(ps);
    w.get(ps); w.load32(0); w.set(ks);
    w.get(ks); w.i32(5); w.e(OP_I32_EQ);
    w.e(OP_IF, BLOCK_VOID);
    w.get(ps); w.load32(4); w.set(m);
    w.get(ps); w.load32(8); w.set(sp);
    w.e(OP_ELSE);
    w.get(ks); w.i32(1); w.e(OP_I32_EQ); w.get(ps); w.load32(12); w.e(OP_I32_EQZ); w.e(OP_I32_AND);
    w.e(OP_IF, BLOCK_VOID);
    w.get(ps); w.load32(4); w.set(m);
    w.get(ps); w.load32(16); w.set(sp);
    w.e(OP_ELSE);
    w.i32(0); w.e(OP_RETURN);
    w.e(OP_END);
    w.e(OP_END);
    w.get(p); w.load32(4); w.set(start);
    w.get(p); w.load32(8); w.set(len);
    w.get(p); w.load32(12); w.set(dp);
    w.get(dp); w.get(start); w.get(len); w.get(sp); w.get(m); w.i32(1);
    w.call(fns.scan_set_first); w.set(pos);
    w.get(p); w.get(pos); w.store32(4);
    w.i32(16); w.call(fns.alloc); w.set(hdr);
    w.get(hdr); w.i32(5); w.store32(0);
    w.get(hdr); w.get(pos); w.get(start); w.e(OP_I32_SUB); w.store32(4);
    w.get(hdr); w.get(dp); w.get(start); w.e(OP_I32_ADD); w.store32(8);
    w.get(hdr); w.i32(0); w.store32(12);
    w.get(hdr); w.i32(LM_TAG); w.e(OP_I32_OR);
  });

  // 55. lm_cursor_skip_while_in(h: i32, setH: i32) -> i32 (-1 sentinel if not LM Cursor + LM set, else skipped count)
  addFn([VAL_I32, VAL_I32], [VAL_I32], (w) => {
    const p = w.allocI32();
    const ps = w.allocI32();
    const ks = w.allocI32();
    const start = w.allocI32();
    const pos = w.allocI32();
    const len = w.allocI32();
    const dp = w.allocI32();
    const sp = w.allocI32();
    const m = w.allocI32();
    w.get(0); w.i32(LM_TAG); w.e(OP_I32_AND); w.e(OP_I32_EQZ);
    w.get(1); w.i32(LM_TAG); w.e(OP_I32_AND); w.e(OP_I32_EQZ); w.e(OP_I32_OR);
    w.e(OP_IF, BLOCK_VOID); w.i32(-1); w.e(OP_RETURN); w.e(OP_END);
    w.get(0); w.i32(LM_PTR_MASK); w.e(OP_I32_AND); w.set(p);
    w.get(p); w.load32(0); w.i32(3); w.e(OP_I32_NE);
    w.e(OP_IF, BLOCK_VOID); w.i32(-1); w.e(OP_RETURN); w.e(OP_END);
    w.get(1); w.i32(LM_PTR_MASK); w.e(OP_I32_AND); w.set(ps);
    w.get(ps); w.load32(0); w.set(ks);
    w.get(ks); w.i32(5); w.e(OP_I32_EQ);
    w.e(OP_IF, BLOCK_VOID);
    w.get(ps); w.load32(4); w.set(m);
    w.get(ps); w.load32(8); w.set(sp);
    w.e(OP_ELSE);
    w.get(ks); w.i32(1); w.e(OP_I32_EQ); w.get(ps); w.load32(12); w.e(OP_I32_EQZ); w.e(OP_I32_AND);
    w.e(OP_IF, BLOCK_VOID);
    w.get(ps); w.load32(4); w.set(m);
    w.get(ps); w.load32(16); w.set(sp);
    w.e(OP_ELSE);
    w.i32(-1); w.e(OP_RETURN);
    w.e(OP_END);
    w.e(OP_END);
    w.get(p); w.load32(4); w.set(start);
    w.get(p); w.load32(8); w.set(len);
    w.get(p); w.load32(12); w.set(dp);
    w.get(dp); w.get(start); w.get(len); w.get(sp); w.get(m); w.i32(0);
    w.call(fns.scan_set_first); w.set(pos);
    w.get(p); w.get(pos); w.store32(4);
    w.get(pos); w.get(start); w.e(OP_I32_SUB);
  });

  // 56. lm_str_case(h: i32, toUpper: i32) -> i32 (0 sentinel if not ASCII LmStr, else new LmStr)
  addFn([VAL_I32, VAL_I32], [VAL_I32], (w) => {
    const p = w.allocI32();
    const len = w.allocI32();
    const dp = w.allocI32();
    const oldHp = w.allocI32();
    const hdr = w.allocI32();
    const dst = w.allocI32();
    const i = w.allocI32();
    const c = w.allocI32();
    const base = w.allocI32();
    const vBase = w.allocV128();
    const v26 = w.allocV128();
    const v20 = w.allocV128();
    const vv = w.allocV128();
    w.get(0); w.i32(LM_TAG); w.e(OP_I32_AND); w.e(OP_I32_EQZ);
    w.e(OP_IF, BLOCK_VOID); w.i32(0); w.e(OP_RETURN); w.e(OP_END);
    w.get(0); w.i32(LM_PTR_MASK); w.e(OP_I32_AND); w.set(p);
    w.get(p); w.load32(0); w.i32(5); w.e(OP_I32_NE);
    w.e(OP_IF, BLOCK_VOID); w.i32(0); w.e(OP_RETURN); w.e(OP_END);
    w.get(p); w.load32(4); w.set(len);
    w.get(len); w.e(OP_I32_EQZ);
    w.e(OP_IF, BLOCK_VOID); w.get(0); w.e(OP_RETURN); w.e(OP_END);
    w.get(p); w.load32(8); w.set(dp);
    w.gget(heapPtrGlobalIdx); w.set(oldHp);
    w.i32(16); w.get(len); w.e(OP_I32_ADD); w.call(fns.alloc); w.set(hdr);
    w.get(hdr); w.i32(16); w.e(OP_I32_ADD); w.set(dst);
    w.i32(97); w.i32(65); w.get(1); w.e(OP_SELECT); w.set(base);
    w.i32(0); w.set(i);
    w.get(len); w.i32(16); w.e(OP_I32_GE_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(base); w.i8x16Splat(); w.set(vBase);
    w.i32(26); w.i8x16Splat(); w.set(v26);
    w.i32(0x20); w.i8x16Splat(); w.set(v20);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.i32(16); w.e(OP_I32_ADD); w.get(len); w.e(OP_I32_LE_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dp); w.get(i); w.e(OP_I32_ADD); w.v128Load(0); w.tee(vv);
    w.i8x16Bitmask();
    w.e(OP_IF, BLOCK_VOID);
    w.get(oldHp); w.gset(heapPtrGlobalIdx);
    w.i32(0); w.e(OP_RETURN);
    w.e(OP_END);
    w.get(dst); w.get(i); w.e(OP_I32_ADD);
    w.get(vv);
    w.get(vv); w.get(vBase); w.i8x16Sub(); w.get(v26); w.i8x16LtU(); w.get(v20); w.v128And();
    w.v128Xor();
    w.v128Store(0);
    w.get(i); w.i32(16); w.e(OP_I32_ADD); w.set(i);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.e(OP_END);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.get(len); w.e(OP_I32_LT_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dp); w.get(i); w.e(OP_I32_ADD); w.load8u(0); w.set(c);
    w.get(c); w.i32(128); w.e(OP_I32_GE_U);
    w.e(OP_IF, BLOCK_VOID);
    w.get(oldHp); w.gset(heapPtrGlobalIdx);
    w.i32(0); w.e(OP_RETURN);
    w.e(OP_END);
    w.get(dst); w.get(i); w.e(OP_I32_ADD);
    w.get(c); w.i32(0x20); w.e(OP_I32_XOR);
    w.get(c);
    w.get(c); w.get(base); w.e(OP_I32_SUB); w.i32(26); w.e(OP_I32_LT_U, OP_SELECT);
    w.store8(0);
    w.get(i); w.i32(1); w.e(OP_I32_ADD); w.set(i);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.get(hdr); w.i32(5); w.store32(0);
    w.get(hdr); w.get(len); w.store32(4);
    w.get(hdr); w.get(dst); w.store32(8);
    w.get(hdr); w.i32(0); w.store32(12);
    w.get(hdr); w.i32(LM_TAG); w.e(OP_I32_OR);
  });

  // 57. lm_str_trim(h: i32, mode: i32) -> i32 (mode: 0=both, 1=start, 2=end; 0 sentinel if not LmStr or non-ASCII/VT/FF boundary in mode 0)
  addFn([VAL_I32, VAL_I32], [VAL_I32], (w) => {
    const p = w.allocI32();
    const dp = w.allocI32();
    const s = w.allocI32();
    const e = w.allocI32();
    const c = w.allocI32();
    const m = w.allocI32();
    const hdr = w.allocI32();
    const vsp = w.allocV128();
    const vtb = w.allocV128();
    const vlf = w.allocV128();
    const vcr = w.allocV128();
    const vv = w.allocV128();
    w.get(0); w.i32(LM_TAG); w.e(OP_I32_AND); w.e(OP_I32_EQZ);
    w.e(OP_IF, BLOCK_VOID); w.i32(0); w.e(OP_RETURN); w.e(OP_END);
    w.get(0); w.i32(LM_PTR_MASK); w.e(OP_I32_AND); w.set(p);
    w.get(p); w.load32(0); w.i32(5); w.e(OP_I32_NE);
    w.e(OP_IF, BLOCK_VOID); w.i32(0); w.e(OP_RETURN); w.e(OP_END);
    w.i32(0); w.set(s);
    w.get(p); w.load32(4); w.set(e);
    w.get(p); w.load32(8); w.set(dp);
    w.i32(32); w.i8x16Splat(); w.set(vsp);
    w.i32(9); w.i8x16Splat(); w.set(vtb);
    w.i32(10); w.i8x16Splat(); w.set(vlf);
    w.i32(13); w.i8x16Splat(); w.set(vcr);
    // Forward trim (mode != 2)
    w.get(1); w.i32(2); w.e(OP_I32_NE);
    w.e(OP_IF, BLOCK_VOID);
    w.e(OP_BLOCK, BLOCK_VOID);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(s); w.i32(16); w.e(OP_I32_ADD); w.get(e); w.e(OP_I32_LE_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dp); w.get(s); w.e(OP_I32_ADD); w.v128Load(0); w.set(vv);
    w.get(vv); w.get(vsp); w.i8x16Eq();
    w.get(vv); w.get(vtb); w.i8x16Eq(); w.v128Or();
    w.get(vv); w.get(vlf); w.i8x16Eq(); w.v128Or();
    w.get(vv); w.get(vcr); w.i8x16Eq(); w.v128Or();
    w.i8x16Bitmask(); w.i32(0xffff); w.e(OP_I32_XOR); w.tee(m);
    w.e(OP_IF, BLOCK_VOID);
    w.get(s); w.get(m); w.i32Ctz(); w.e(OP_I32_ADD); w.set(s);
    w.e(OP_BR, 3);
    w.e(OP_END);
    w.get(s); w.i32(16); w.e(OP_I32_ADD); w.set(s);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.e(OP_END);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(s); w.get(e); w.e(OP_I32_LT_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dp); w.get(s); w.e(OP_I32_ADD); w.load8u(0); w.set(c);
    w.get(c); w.i32(32); w.e(OP_I32_EQ);
    w.get(c); w.i32(9); w.e(OP_I32_EQ); w.e(OP_I32_OR);
    w.get(c); w.i32(10); w.e(OP_I32_EQ); w.e(OP_I32_OR);
    w.get(c); w.i32(13); w.e(OP_I32_EQ); w.e(OP_I32_OR);
    w.e(OP_IF, BLOCK_VOID);
    w.get(s); w.i32(1); w.e(OP_I32_ADD); w.set(s);
    w.e(OP_BR, 2);
    w.e(OP_END);
    w.e(OP_END);
    w.e(OP_END);
    w.e(OP_END);
    // Backward trim (mode != 1)
    w.get(1); w.i32(1); w.e(OP_I32_NE);
    w.e(OP_IF, BLOCK_VOID);
    w.e(OP_BLOCK, BLOCK_VOID);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(e); w.get(s); w.e(OP_I32_SUB); w.i32(16); w.e(OP_I32_GE_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dp); w.get(e); w.i32(16); w.e(OP_I32_SUB, OP_I32_ADD); w.v128Load(0); w.set(vv);
    w.get(vv); w.get(vsp); w.i8x16Eq();
    w.get(vv); w.get(vtb); w.i8x16Eq(); w.v128Or();
    w.get(vv); w.get(vlf); w.i8x16Eq(); w.v128Or();
    w.get(vv); w.get(vcr); w.i8x16Eq(); w.v128Or();
    w.i8x16Bitmask(); w.i32(0xffff); w.e(OP_I32_XOR); w.tee(m);
    w.e(OP_IF, BLOCK_VOID);
    w.get(e); w.i32(16); w.e(OP_I32_SUB); w.i32(32); w.get(m); w.i32Clz(); w.e(OP_I32_SUB, OP_I32_ADD); w.set(e);
    w.e(OP_BR, 3);
    w.e(OP_END);
    w.get(e); w.i32(16); w.e(OP_I32_SUB); w.set(e);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.e(OP_END);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(e); w.get(s); w.e(OP_I32_GT_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dp); w.get(e); w.i32(1); w.e(OP_I32_SUB, OP_I32_ADD); w.load8u(0); w.set(c);
    w.get(c); w.i32(32); w.e(OP_I32_EQ);
    w.get(c); w.i32(9); w.e(OP_I32_EQ); w.e(OP_I32_OR);
    w.get(c); w.i32(10); w.e(OP_I32_EQ); w.e(OP_I32_OR);
    w.get(c); w.i32(13); w.e(OP_I32_EQ); w.e(OP_I32_OR);
    w.e(OP_IF, BLOCK_VOID);
    w.get(e); w.i32(1); w.e(OP_I32_SUB); w.set(e);
    w.e(OP_BR, 2);
    w.e(OP_END);
    w.e(OP_END);
    w.e(OP_END);
    w.e(OP_END);
    // In mode 0 (JS .trim()), guard against VT(11)/FF(12)/Unicode whitespace at boundary
    w.get(1); w.e(OP_I32_EQZ); w.get(s); w.get(e); w.e(OP_I32_LT_S, OP_I32_AND);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dp); w.get(s); w.e(OP_I32_ADD); w.load8u(0); w.set(c);
    w.get(c); w.i32(128); w.e(OP_I32_GE_U); w.get(c); w.i32(11); w.e(OP_I32_EQ, OP_I32_OR); w.get(c); w.i32(12); w.e(OP_I32_EQ, OP_I32_OR);
    w.e(OP_IF, BLOCK_VOID); w.i32(0); w.e(OP_RETURN); w.e(OP_END);
    w.get(dp); w.get(e); w.i32(1); w.e(OP_I32_SUB, OP_I32_ADD); w.load8u(0); w.set(c);
    w.get(c); w.i32(128); w.e(OP_I32_GE_U); w.get(c); w.i32(11); w.e(OP_I32_EQ, OP_I32_OR); w.get(c); w.i32(12); w.e(OP_I32_EQ, OP_I32_OR);
    w.e(OP_IF, BLOCK_VOID); w.i32(0); w.e(OP_RETURN); w.e(OP_END);
    w.e(OP_END);
    // Zero-copy LmStr view (if unchanged, return input handle directly!)
    w.get(s); w.e(OP_I32_EQZ); w.get(e); w.get(p); w.load32(4); w.e(OP_I32_EQ, OP_I32_AND);
    w.e(OP_IF, BLOCK_VOID); w.get(0); w.e(OP_RETURN); w.e(OP_END);
    w.i32(16); w.call(fns.alloc); w.set(hdr);
    w.get(hdr); w.i32(5); w.store32(0);
    w.get(hdr); w.get(e); w.get(s); w.e(OP_I32_SUB); w.store32(4);
    w.get(hdr); w.get(dp); w.get(s); w.e(OP_I32_ADD); w.store32(8);
    w.get(hdr); w.i32(0); w.store32(12);
    w.get(hdr); w.i32(LM_TAG); w.e(OP_I32_OR);
  });

  // 58. lm_str_is_ascii(h: i32) -> i32 (-1 sentinel if not LmStr, else 0 or 1)
  addFn([VAL_I32], [VAL_I32], (w) => {
    const p = w.allocI32();
    const len = w.allocI32();
    const dp = w.allocI32();
    const i = w.allocI32();
    w.get(0); w.i32(LM_TAG); w.e(OP_I32_AND); w.e(OP_I32_EQZ);
    w.e(OP_IF, BLOCK_VOID); w.i32(-1); w.e(OP_RETURN); w.e(OP_END);
    w.get(0); w.i32(LM_PTR_MASK); w.e(OP_I32_AND); w.set(p);
    w.get(p); w.load32(0); w.i32(5); w.e(OP_I32_NE);
    w.e(OP_IF, BLOCK_VOID); w.i32(-1); w.e(OP_RETURN); w.e(OP_END);
    w.get(p); w.load32(12); w.i32(2); w.e(OP_I32_AND);
    w.e(OP_IF, BLOCK_VOID); w.i32(1); w.e(OP_RETURN); w.e(OP_END);
    w.get(p); w.load32(4); w.set(len);
    w.get(p); w.load32(8); w.set(dp);
    w.i32(0); w.set(i);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.i32(16); w.e(OP_I32_ADD); w.get(len); w.e(OP_I32_LE_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dp); w.get(i); w.e(OP_I32_ADD); w.v128Load(0); w.i8x16Bitmask();
    w.e(OP_IF, BLOCK_VOID); w.i32(0); w.e(OP_RETURN); w.e(OP_END);
    w.get(i); w.i32(16); w.e(OP_I32_ADD); w.set(i);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.get(len); w.e(OP_I32_LT_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dp); w.get(i); w.e(OP_I32_ADD); w.load8u(0); w.i32(128); w.e(OP_I32_GE_U);
    w.e(OP_IF, BLOCK_VOID); w.i32(0); w.e(OP_RETURN); w.e(OP_END);
    w.get(i); w.i32(1); w.e(OP_I32_ADD); w.set(i);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.get(p); w.get(p); w.load32(12); w.i32(2); w.e(OP_I32_OR); w.store32(12);
    w.i32(1);
  });

  // 59. lm_str_is_blank(h: i32) -> i32 (-1 sentinel if not LmStr, else 0 or 1)
  addFn([VAL_I32], [VAL_I32], (w) => {
    const p = w.allocI32();
    const len = w.allocI32();
    const dp = w.allocI32();
    const i = w.allocI32();
    const c = w.allocI32();
    const vsp = w.allocV128();
    const vtb = w.allocV128();
    const vlf = w.allocV128();
    const vcr = w.allocV128();
    const vv = w.allocV128();
    w.get(0); w.i32(LM_TAG); w.e(OP_I32_AND); w.e(OP_I32_EQZ);
    w.e(OP_IF, BLOCK_VOID); w.i32(-1); w.e(OP_RETURN); w.e(OP_END);
    w.get(0); w.i32(LM_PTR_MASK); w.e(OP_I32_AND); w.set(p);
    w.get(p); w.load32(0); w.i32(5); w.e(OP_I32_NE);
    w.e(OP_IF, BLOCK_VOID); w.i32(-1); w.e(OP_RETURN); w.e(OP_END);
    w.get(p); w.load32(4); w.set(len);
    w.get(p); w.load32(8); w.set(dp);
    w.i32(0); w.set(i);
    w.get(len); w.i32(16); w.e(OP_I32_GE_S);
    w.e(OP_IF, BLOCK_VOID);
    w.i32(32); w.i8x16Splat(); w.set(vsp);
    w.i32(9); w.i8x16Splat(); w.set(vtb);
    w.i32(10); w.i8x16Splat(); w.set(vlf);
    w.i32(13); w.i8x16Splat(); w.set(vcr);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.i32(16); w.e(OP_I32_ADD); w.get(len); w.e(OP_I32_LE_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dp); w.get(i); w.e(OP_I32_ADD); w.v128Load(0); w.set(vv);
    w.get(vv); w.get(vsp); w.i8x16Eq();
    w.get(vv); w.get(vtb); w.i8x16Eq(); w.v128Or();
    w.get(vv); w.get(vlf); w.i8x16Eq(); w.v128Or();
    w.get(vv); w.get(vcr); w.i8x16Eq(); w.v128Or();
    w.i8x16AllTrue(); w.e(OP_I32_EQZ);
    w.e(OP_IF, BLOCK_VOID); w.i32(0); w.e(OP_RETURN); w.e(OP_END);
    w.get(i); w.i32(16); w.e(OP_I32_ADD); w.set(i);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.e(OP_END);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.get(len); w.e(OP_I32_LT_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dp); w.get(i); w.e(OP_I32_ADD); w.load8u(0); w.set(c);
    w.get(c); w.i32(32); w.e(OP_I32_EQ);
    w.get(c); w.i32(9); w.e(OP_I32_EQ); w.e(OP_I32_OR);
    w.get(c); w.i32(10); w.e(OP_I32_EQ); w.e(OP_I32_OR);
    w.get(c); w.i32(13); w.e(OP_I32_EQ); w.e(OP_I32_OR);
    w.e(OP_I32_EQZ);
    w.e(OP_IF, BLOCK_VOID); w.i32(0); w.e(OP_RETURN); w.e(OP_END);
    w.get(i); w.i32(1); w.e(OP_I32_ADD); w.set(i);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.i32(1);
  });

  // 60. lm_str_eq_nocase(a_h: i32, b_h: i32) -> i32 (-1 sentinel if not both ASCII LmStr, else 0 or 1)
  addFn([VAL_I32, VAL_I32], [VAL_I32], (w) => {
    const pa = w.allocI32();
    const pb = w.allocI32();
    const lenA = w.allocI32();
    const lenB = w.allocI32();
    const dpa = w.allocI32();
    const dpb = w.allocI32();
    const i = w.allocI32();
    const ca = w.allocI32();
    const cb = w.allocI32();
    const vA = w.allocV128();
    const v26 = w.allocV128();
    const v20 = w.allocV128();
    const va = w.allocV128();
    const vb = w.allocV128();
    w.get(0); w.i32(LM_TAG); w.e(OP_I32_AND); w.e(OP_I32_EQZ);
    w.get(1); w.i32(LM_TAG); w.e(OP_I32_AND); w.e(OP_I32_EQZ); w.e(OP_I32_OR);
    w.e(OP_IF, BLOCK_VOID); w.i32(-1); w.e(OP_RETURN); w.e(OP_END);
    w.get(0); w.i32(LM_PTR_MASK); w.e(OP_I32_AND); w.set(pa);
    w.get(1); w.i32(LM_PTR_MASK); w.e(OP_I32_AND); w.set(pb);
    w.get(pa); w.load32(0); w.i32(5); w.e(OP_I32_NE);
    w.get(pb); w.load32(0); w.i32(5); w.e(OP_I32_NE); w.e(OP_I32_OR);
    w.e(OP_IF, BLOCK_VOID); w.i32(-1); w.e(OP_RETURN); w.e(OP_END);
    w.get(pa); w.load32(4); w.set(lenA);
    w.get(pb); w.load32(4); w.set(lenB);
    w.get(lenA); w.get(lenB); w.e(OP_I32_NE);
    w.e(OP_IF, BLOCK_VOID);
    w.get(0); w.call(fns.str_is_ascii); w.i32(1); w.e(OP_I32_EQ);
    w.get(1); w.call(fns.str_is_ascii); w.i32(1); w.e(OP_I32_EQ); w.e(OP_I32_AND);
    w.e(OP_IF, BLOCK_VOID); w.i32(0); w.e(OP_RETURN); w.e(OP_END);
    w.i32(-1); w.e(OP_RETURN);
    w.e(OP_END);
    w.get(pa); w.load32(8); w.set(dpa);
    w.get(pb); w.load32(8); w.set(dpb);
    w.i32(0); w.set(i);
    w.get(lenA); w.i32(16); w.e(OP_I32_GE_S);
    w.e(OP_IF, BLOCK_VOID);
    w.i32(65); w.i8x16Splat(); w.set(vA);
    w.i32(26); w.i8x16Splat(); w.set(v26);
    w.i32(0x20); w.i8x16Splat(); w.set(v20);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.i32(16); w.e(OP_I32_ADD); w.get(lenA); w.e(OP_I32_LE_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dpa); w.get(i); w.e(OP_I32_ADD); w.v128Load(0); w.set(va);
    w.get(dpb); w.get(i); w.e(OP_I32_ADD); w.v128Load(0); w.set(vb);
    w.get(va); w.get(vb); w.v128Or(); w.i8x16Bitmask();
    w.e(OP_IF, BLOCK_VOID); w.i32(-1); w.e(OP_RETURN); w.e(OP_END);
    w.get(va); w.get(va); w.get(vA); w.i8x16Sub(); w.get(v26); w.i8x16LtU(); w.get(v20); w.v128And(); w.v128Or();
    w.get(vb); w.get(vb); w.get(vA); w.i8x16Sub(); w.get(v26); w.i8x16LtU(); w.get(v20); w.v128And(); w.v128Or();
    w.i8x16Eq(); w.i8x16AllTrue(); w.e(OP_I32_EQZ);
    w.e(OP_IF, BLOCK_VOID); w.i32(0); w.e(OP_RETURN); w.e(OP_END);
    w.get(i); w.i32(16); w.e(OP_I32_ADD); w.set(i);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.e(OP_END);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.get(lenA); w.e(OP_I32_LT_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dpa); w.get(i); w.e(OP_I32_ADD); w.load8u(0); w.set(ca);
    w.get(dpb); w.get(i); w.e(OP_I32_ADD); w.load8u(0); w.set(cb);
    w.get(ca); w.get(cb); w.e(OP_I32_OR); w.i32(128); w.e(OP_I32_GE_U);
    w.e(OP_IF, BLOCK_VOID); w.i32(-1); w.e(OP_RETURN); w.e(OP_END);
    w.get(ca); w.i32(0x20); w.e(OP_I32_OR); w.get(ca); w.get(ca); w.i32(65); w.e(OP_I32_SUB); w.i32(26); w.e(OP_I32_LT_U, OP_SELECT);
    w.get(cb); w.i32(0x20); w.e(OP_I32_OR); w.get(cb); w.get(cb); w.i32(65); w.e(OP_I32_SUB); w.i32(26); w.e(OP_I32_LT_U, OP_SELECT);
    w.e(OP_I32_NE);
    w.e(OP_IF, BLOCK_VOID); w.i32(0); w.e(OP_RETURN); w.e(OP_END);
    w.get(i); w.i32(1); w.e(OP_I32_ADD); w.set(i);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.i32(1);
  });

  // 61. lm_find_bytes(hay_h: i32, ndl_h: i32, from: i32) -> i32
  // Bet 157: v128 SIMD dual-mask first+last-byte search for both u8[] (`bytes.find.bytes`) and ASCII LmStr (`s.find`/`indexOf`)!
  // Returns -2 sentinel if JS fallback is needed (non-LM, non-u8, non-ASCII LmStr, or empty needle), -1 if not found, else >= 0.
  addFn([VAL_I32, VAL_I32, VAL_I32], [VAL_I32], (w) => {
    const ph = w.allocI32();
    const pn = w.allocI32();
    const hKind = w.allocI32();
    const nKind = w.allocI32();
    const hLen = w.allocI32();
    const hDp = w.allocI32();
    const nLen = w.allocI32();
    const nDp = w.allocI32();
    const start = w.allocI32();
    const lastStart = w.allocI32();
    const c0 = w.allocI32();
    const cl = w.allocI32();
    const m1 = w.allocI32();
    const i = w.allocI32();
    const mask = w.allocI32();
    const cand = w.allocI32();
    const j = w.allocI32();
    const ok = w.allocI32();
    const vf = w.allocV128();
    const vl = w.allocV128();

    // Check both handles are LM
    w.get(0); w.i32(LM_TAG); w.e(OP_I32_AND); w.e(OP_I32_EQZ);
    w.get(1); w.i32(LM_TAG); w.e(OP_I32_AND); w.e(OP_I32_EQZ); w.e(OP_I32_OR);
    w.e(OP_IF, BLOCK_VOID); w.i32(-2); w.e(OP_RETURN); w.e(OP_END);

    // Unpack hay (u8[] kind=1,ek=0 or LmStr kind=5)
    w.get(0); w.i32(LM_PTR_MASK); w.e(OP_I32_AND); w.tee(ph); w.load32(0); w.set(hKind);
    w.get(hKind); w.i32(5); w.e(OP_I32_EQ);
    w.e(OP_IF, BLOCK_VOID);
    // LmStr: require ASCII for exact UTF-16 index parity!
    w.get(0); w.call(fns.str_is_ascii); w.i32(1); w.e(OP_I32_NE);
    w.e(OP_IF, BLOCK_VOID); w.i32(-2); w.e(OP_RETURN); w.e(OP_END);
    w.get(ph); w.load32(4); w.set(hLen);
    w.get(ph); w.load32(8); w.set(hDp);
    w.e(OP_ELSE);
    w.get(hKind); w.i32(1); w.e(OP_I32_NE);
    w.get(ph); w.load32(12); w.i32(0); w.e(OP_I32_NE); w.e(OP_I32_OR);
    w.e(OP_IF, BLOCK_VOID); w.i32(-2); w.e(OP_RETURN); w.e(OP_END);
    w.get(ph); w.load32(4); w.set(hLen);
    w.get(ph); w.load32(16); w.set(hDp);
    w.e(OP_END);

    // Unpack ndl (u8[] kind=1,ek=0 or LmStr kind=5)
    w.get(1); w.i32(LM_PTR_MASK); w.e(OP_I32_AND); w.tee(pn); w.load32(0); w.set(nKind);
    w.get(nKind); w.i32(5); w.e(OP_I32_EQ);
    w.e(OP_IF, BLOCK_VOID);
    w.get(pn); w.load32(4); w.set(nLen);
    w.get(pn); w.load32(8); w.set(nDp);
    w.e(OP_ELSE);
    w.get(nKind); w.i32(1); w.e(OP_I32_NE);
    w.get(pn); w.load32(12); w.i32(0); w.e(OP_I32_NE); w.e(OP_I32_OR);
    w.e(OP_IF, BLOCK_VOID); w.i32(-2); w.e(OP_RETURN); w.e(OP_END);
    w.get(pn); w.load32(4); w.set(nLen);
    w.get(pn); w.load32(16); w.set(nDp);
    w.e(OP_END);

    // Empty needle -> fallback to JS for exact bytes vs str semantics
    w.get(nLen); w.e(OP_I32_EQZ);
    w.e(OP_IF, BLOCK_VOID); w.i32(-2); w.e(OP_RETURN); w.e(OP_END);

    // Clamp start = max(0, from)
    w.get(2); w.i32(0); w.e(OP_I32_LT_S);
    w.e(OP_IF, VAL_I32); w.i32(0); w.e(OP_ELSE); w.get(2); w.e(OP_END);
    w.set(start);

    // If start > hLen or nLen > hLen - start -> -1
    w.get(start); w.get(hLen); w.e(OP_I32_GT_S);
    w.e(OP_IF, BLOCK_VOID); w.i32(-1); w.e(OP_RETURN); w.e(OP_END);
    w.get(nLen); w.get(hLen); w.get(start); w.e(OP_I32_SUB, OP_I32_GT_S);
    w.e(OP_IF, BLOCK_VOID); w.i32(-1); w.e(OP_RETURN); w.e(OP_END);

    w.get(hLen); w.get(nLen); w.e(OP_I32_SUB); w.set(lastStart);
    w.get(nDp); w.load8u(0); w.set(c0);
    w.get(start); w.set(i);

    // Fast path: 1-byte needle (v128 i8x16.eq + bitmask + ctz)
    w.get(nLen); w.i32(1); w.e(OP_I32_EQ);
    w.e(OP_IF, BLOCK_VOID);
    w.get(c0); w.i8x16Splat(); w.set(vf);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.i32(16); w.e(OP_I32_ADD); w.get(hLen); w.e(OP_I32_LE_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(hDp); w.get(i); w.e(OP_I32_ADD); w.v128Load(0); w.get(vf); w.i8x16Eq(); w.i8x16Bitmask(); w.tee(mask);
    w.e(OP_IF, BLOCK_VOID);
    w.get(i); w.get(mask); w.i32Ctz(); w.e(OP_I32_ADD, OP_RETURN);
    w.e(OP_END);
    w.get(i); w.i32(16); w.e(OP_I32_ADD); w.set(i);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.get(hLen); w.e(OP_I32_LT_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(hDp); w.get(i); w.e(OP_I32_ADD); w.load8u(0); w.get(c0); w.e(OP_I32_EQ);
    w.e(OP_IF, BLOCK_VOID); w.get(i); w.e(OP_RETURN); w.e(OP_END);
    w.get(i); w.i32(1); w.e(OP_I32_ADD); w.set(i);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.i32(-1); w.e(OP_RETURN);
    w.e(OP_END);

    // Multi-byte needle (nLen >= 2): v128 first+last-byte dual-mask search!
    w.get(nLen); w.i32(1); w.e(OP_I32_SUB); w.set(m1);
    w.get(nDp); w.get(m1); w.e(OP_I32_ADD); w.load8u(0); w.set(cl);
    w.get(c0); w.i8x16Splat(); w.set(vf);
    w.get(cl); w.i8x16Splat(); w.set(vl);

    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.i32(15); w.e(OP_I32_ADD); w.get(lastStart); w.e(OP_I32_LE_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(hDp); w.get(i); w.e(OP_I32_ADD); w.v128Load(0); w.get(vf); w.i8x16Eq();
    w.get(hDp); w.get(i); w.get(m1); w.e(OP_I32_ADD, OP_I32_ADD); w.v128Load(0); w.get(vl); w.i8x16Eq();
    w.v128And(); w.i8x16Bitmask(); w.tee(mask);
    w.e(OP_IF, BLOCK_VOID);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(mask);
    w.e(OP_IF, BLOCK_VOID);
    w.get(i); w.get(mask); w.i32Ctz(); w.e(OP_I32_ADD); w.set(cand);
    // Verify middle bytes j = 1 .. m1 - 1
    w.i32(1); w.set(ok);
    w.i32(1); w.set(j);
    w.e(OP_BLOCK, BLOCK_VOID);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(j); w.get(m1); w.e(OP_I32_LT_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(hDp); w.get(cand); w.get(j); w.e(OP_I32_ADD, OP_I32_ADD); w.load8u(0);
    w.get(nDp); w.get(j); w.e(OP_I32_ADD); w.load8u(0);
    w.e(OP_I32_NE);
    w.e(OP_IF, BLOCK_VOID); w.i32(0); w.set(ok); w.e(OP_BR, 3); w.e(OP_END);
    w.get(j); w.i32(1); w.e(OP_I32_ADD); w.set(j);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.e(OP_END);
    w.get(ok);
    w.e(OP_IF, BLOCK_VOID); w.get(cand); w.e(OP_RETURN); w.e(OP_END);
    w.get(mask); w.get(mask); w.i32(1); w.e(OP_I32_SUB, OP_I32_AND); w.set(mask);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.e(OP_END);
    w.get(i); w.i32(16); w.e(OP_I32_ADD); w.set(i);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);

    // Scalar tail: i <= lastStart
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.get(lastStart); w.e(OP_I32_LE_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(hDp); w.get(i); w.e(OP_I32_ADD); w.load8u(0); w.get(c0); w.e(OP_I32_EQ);
    w.get(hDp); w.get(i); w.get(m1); w.e(OP_I32_ADD, OP_I32_ADD); w.load8u(0); w.get(cl); w.e(OP_I32_EQ);
    w.e(OP_I32_AND);
    w.e(OP_IF, BLOCK_VOID);
    w.i32(1); w.set(ok);
    w.i32(1); w.set(j);
    w.e(OP_BLOCK, BLOCK_VOID);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(j); w.get(m1); w.e(OP_I32_LT_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(hDp); w.get(i); w.get(j); w.e(OP_I32_ADD, OP_I32_ADD); w.load8u(0);
    w.get(nDp); w.get(j); w.e(OP_I32_ADD); w.load8u(0);
    w.e(OP_I32_NE);
    w.e(OP_IF, BLOCK_VOID); w.i32(0); w.set(ok); w.e(OP_BR, 3); w.e(OP_END);
    w.get(j); w.i32(1); w.e(OP_I32_ADD); w.set(j);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.e(OP_END);
    w.get(ok);
    w.e(OP_IF, BLOCK_VOID); w.get(i); w.e(OP_RETURN); w.e(OP_END);
    w.e(OP_END);
    w.get(i); w.i32(1); w.e(OP_I32_ADD); w.set(i);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);

    w.i32(-1);
  });

  // 62. lm_str_replace_1b(s_h: i32, from_h: i32, to_h: i32) -> i32
  // Bet 157: v128 SIMD 1-byte ASCII -> 1-byte ASCII replacement via v128.bitselect (zero-copy when not found!)
  // Returns 0 sentinel if fallback to JS is needed (non-LmStr, non-1-byte, or non-ASCII from/to).
  addFn([VAL_I32, VAL_I32, VAL_I32], [VAL_I32], (w) => {
    const ps = w.allocI32();
    const pf = w.allocI32();
    const pt = w.allocI32();
    const len = w.allocI32();
    const dp = w.allocI32();
    const cFrom = w.allocI32();
    const cTo = w.allocI32();
    const first = w.allocI32();
    const i = w.allocI32();
    const mask = w.allocI32();
    const hdr = w.allocI32();
    const outDp = w.allocI32();
    const c = w.allocI32();
    const vFrom = w.allocV128();
    const vTo = w.allocV128();
    const v = w.allocV128();

    // Require all 3 handles to be LmStr (kind=5)
    w.get(0); w.i32(LM_TAG); w.e(OP_I32_AND); w.e(OP_I32_EQZ);
    w.get(1); w.i32(LM_TAG); w.e(OP_I32_AND); w.e(OP_I32_EQZ); w.e(OP_I32_OR);
    w.get(2); w.i32(LM_TAG); w.e(OP_I32_AND); w.e(OP_I32_EQZ); w.e(OP_I32_OR);
    w.e(OP_IF, BLOCK_VOID); w.i32(0); w.e(OP_RETURN); w.e(OP_END);

    w.get(0); w.i32(LM_PTR_MASK); w.e(OP_I32_AND); w.set(ps);
    w.get(1); w.i32(LM_PTR_MASK); w.e(OP_I32_AND); w.set(pf);
    w.get(2); w.i32(LM_PTR_MASK); w.e(OP_I32_AND); w.set(pt);

    w.get(ps); w.load32(0); w.i32(5); w.e(OP_I32_NE);
    w.get(pf); w.load32(0); w.i32(5); w.e(OP_I32_NE); w.e(OP_I32_OR);
    w.get(pt); w.load32(0); w.i32(5); w.e(OP_I32_NE); w.e(OP_I32_OR);
    w.e(OP_IF, BLOCK_VOID); w.i32(0); w.e(OP_RETURN); w.e(OP_END);

    // Require fromLen == 1 and toLen == 1, both ASCII (< 128)
    w.get(pf); w.load32(4); w.i32(1); w.e(OP_I32_NE);
    w.get(pt); w.load32(4); w.i32(1); w.e(OP_I32_NE); w.e(OP_I32_OR);
    w.e(OP_IF, BLOCK_VOID); w.i32(0); w.e(OP_RETURN); w.e(OP_END);

    w.get(pf); w.load32(8); w.load8u(0); w.set(cFrom);
    w.get(pt); w.load32(8); w.load8u(0); w.set(cTo);
    w.get(cFrom); w.get(cTo); w.e(OP_I32_OR); w.i32(128); w.e(OP_I32_GE_U);
    w.e(OP_IF, BLOCK_VOID); w.i32(0); w.e(OP_RETURN); w.e(OP_END);

    w.get(ps); w.load32(4); w.set(len);
    w.get(len); w.e(OP_I32_EQZ); w.get(cFrom); w.get(cTo); w.e(OP_I32_EQ, OP_I32_OR);
    w.e(OP_IF, BLOCK_VOID); w.get(0); w.e(OP_RETURN); w.e(OP_END);

    w.get(ps); w.load32(8); w.set(dp);
    w.get(cFrom); w.i8x16Splat(); w.set(vFrom);

    // Step 1: SIMD scan for first occurrence of cFrom (zero-copy return if absent!)
    w.i32(-1); w.set(first);
    w.i32(0); w.set(i);
    w.e(OP_BLOCK, BLOCK_VOID);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.i32(16); w.e(OP_I32_ADD); w.get(len); w.e(OP_I32_LE_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dp); w.get(i); w.e(OP_I32_ADD); w.v128Load(0); w.get(vFrom); w.i8x16Eq(); w.i8x16Bitmask(); w.tee(mask);
    w.e(OP_IF, BLOCK_VOID);
    w.get(i); w.get(mask); w.i32Ctz(); w.e(OP_I32_ADD); w.set(first);
    w.e(OP_BR, 3);
    w.e(OP_END);
    w.get(i); w.i32(16); w.e(OP_I32_ADD); w.set(i);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.get(len); w.e(OP_I32_LT_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dp); w.get(i); w.e(OP_I32_ADD); w.load8u(0); w.get(cFrom); w.e(OP_I32_EQ);
    w.e(OP_IF, BLOCK_VOID); w.get(i); w.set(first); w.e(OP_BR, 3); w.e(OP_END);
    w.get(i); w.i32(1); w.e(OP_I32_ADD); w.set(i);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.e(OP_END);

    w.get(first); w.i32(0); w.e(OP_I32_LT_S);
    w.e(OP_IF, BLOCK_VOID); w.get(0); w.e(OP_RETURN); w.e(OP_END);

    // Step 2: Single allocation for 16-byte LmStr header + len bytes
    w.i32(16); w.get(len); w.e(OP_I32_ADD); w.call(fns.alloc); w.tee(hdr);
    w.i32(16); w.e(OP_I32_ADD); w.set(outDp);
    // Bulk copy unchanged prefix [0..first)
    w.get(first);
    w.e(OP_IF, BLOCK_VOID);
    w.get(outDp); w.get(dp); w.get(first); w.memCopy();
    w.e(OP_END);

    // Step 3: v128.bitselect 16B/iter replacement from first..len
    w.get(cTo); w.i8x16Splat(); w.set(vTo);
    w.get(first); w.set(i);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.i32(16); w.e(OP_I32_ADD); w.get(len); w.e(OP_I32_LE_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(outDp); w.get(i); w.e(OP_I32_ADD);
    w.get(vTo);
    w.get(dp); w.get(i); w.e(OP_I32_ADD); w.v128Load(0); w.tee(v);
    w.get(v); w.get(vFrom); w.i8x16Eq();
    w.v128Bitselect();
    w.v128Store(0);
    w.get(i); w.i32(16); w.e(OP_I32_ADD); w.set(i);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.get(len); w.e(OP_I32_LT_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dp); w.get(i); w.e(OP_I32_ADD); w.load8u(0); w.set(c);
    w.get(outDp); w.get(i); w.e(OP_I32_ADD);
    w.get(cTo); w.get(c); w.get(c); w.get(cFrom); w.e(OP_I32_EQ, OP_SELECT);
    w.store8(0);
    w.get(i); w.i32(1); w.e(OP_I32_ADD); w.set(i);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);

    w.get(hdr); w.i32(5); w.store32(0);
    w.get(hdr); w.get(len); w.store32(4);
    w.get(hdr); w.get(outDp); w.store32(8);
    w.get(hdr); w.i32(0); w.store32(12);
    w.get(hdr); w.i32(LM_TAG); w.e(OP_I32_OR);
  });

  // 63. lm_str_is_int(h: i32) -> i32 (-1 sentinel if not LmStr, else 0 or 1; matches /^-?\d+$/)
  addFn([VAL_I32], [VAL_I32], (w) => {
    const p = w.allocI32();
    const len = w.allocI32();
    const dp = w.allocI32();
    const i = w.allocI32();
    const v0 = w.allocV128();
    const v10 = w.allocV128();
    w.get(0); w.i32(LM_TAG); w.e(OP_I32_AND); w.e(OP_I32_EQZ);
    w.e(OP_IF, BLOCK_VOID); w.i32(-1); w.e(OP_RETURN); w.e(OP_END);
    w.get(0); w.i32(LM_PTR_MASK); w.e(OP_I32_AND); w.set(p);
    w.get(p); w.load32(0); w.i32(5); w.e(OP_I32_NE);
    w.e(OP_IF, BLOCK_VOID); w.i32(-1); w.e(OP_RETURN); w.e(OP_END);
    w.get(p); w.load32(4); w.set(len);
    w.get(len); w.e(OP_I32_EQZ);
    w.e(OP_IF, BLOCK_VOID); w.i32(0); w.e(OP_RETURN); w.e(OP_END);
    w.get(p); w.load32(8); w.set(dp);
    w.i32(0); w.set(i);
    w.get(dp); w.load8u(0); w.i32(45); w.e(OP_I32_EQ);
    w.e(OP_IF, BLOCK_VOID); w.i32(1); w.set(i); w.e(OP_END);
    w.get(i); w.get(len); w.e(OP_I32_GE_S);
    w.e(OP_IF, BLOCK_VOID); w.i32(0); w.e(OP_RETURN); w.e(OP_END);
    w.get(len); w.get(i); w.e(OP_I32_SUB); w.i32(16); w.e(OP_I32_GE_S);
    w.e(OP_IF, BLOCK_VOID);
    w.i32(48); w.i8x16Splat(); w.set(v0);
    w.i32(10); w.i8x16Splat(); w.set(v10);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.i32(16); w.e(OP_I32_ADD); w.get(len); w.e(OP_I32_LE_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dp); w.get(i); w.e(OP_I32_ADD); w.v128Load(0); w.get(v0); w.i8x16Sub(); w.get(v10); w.i8x16LtU(); w.i8x16AllTrue();
    w.e(OP_I32_EQZ);
    w.e(OP_IF, BLOCK_VOID); w.i32(0); w.e(OP_RETURN); w.e(OP_END);
    w.get(i); w.i32(16); w.e(OP_I32_ADD); w.set(i);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.e(OP_END);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.get(len); w.e(OP_I32_LT_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dp); w.get(i); w.e(OP_I32_ADD); w.load8u(0); w.i32(48); w.e(OP_I32_SUB); w.i32(10); w.e(OP_I32_GE_U);
    w.e(OP_IF, BLOCK_VOID); w.i32(0); w.e(OP_RETURN); w.e(OP_END);
    w.get(i); w.i32(1); w.e(OP_I32_ADD); w.set(i);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.i32(1);
  });

  // 64. lm_str_uri_encode(h: i32) -> i32 (0 sentinel if not LmStr; 100% exact encodeURIComponent via 6-op i8x16.swizzle 256-bit bitmap!)
  addFn([VAL_I32], [VAL_I32], (w) => {
    const p = w.allocI32();
    const len = w.allocI32();
    const dp = w.allocI32();
    const i = w.allocI32();
    const first = w.allocI32();
    const mask = w.allocI32();
    const c = w.allocI32();
    const hdr = w.allocI32();
    const outDp = w.allocI32();
    const out = w.allocI32();
    const run = w.allocI32();
    const nib = w.allocI32();
    const v = w.allocV128();
    const vLoMask = w.allocV128();
    const vLut = w.allocV128();
    const vHiBit = w.allocV128();
    const vZero = w.allocV128();

    // Compute exact 128-bit encodeURIComponent unreserved table: A-Z a-z 0-9 - _ . ! ~ * ' ( )
    const unresLut = new Array<number>(16).fill(0);
    for (let ch = 0; ch < 128; ch++) {
      const ok =
        (ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122) || (ch >= 48 && ch <= 57) ||
        (ch >= 39 && ch <= 42) || ch === 45 || ch === 95 || ch === 46 || ch === 126 || ch === 33;
      if (ok) unresLut[ch & 15] |= 1 << (ch >> 4);
    }
    const hiBitLut = [1, 2, 4, 8, 16, 32, 64, 128, 0, 0, 0, 0, 0, 0, 0, 0];

    const emitVecUnreservedMask = () => {
      // 6-instruction v128 swizzle 256-bit bitmap: bitmask((T_UNRES[v & 15] & T_HIBIT[v >> 4]) != 0)
      w.get(vLut); w.get(v); w.get(vLoMask); w.v128And(); w.i8x16Swizzle();
      w.get(vHiBit); w.get(v); w.i32(4); w.i8x16ShrU(); w.i8x16Swizzle();
      w.v128And(); w.get(vZero); w.i8x16Ne(); w.i8x16Bitmask();
    };
    const emitScalarUnreserved = () => {
      w.get(c); w.i32(65); w.e(OP_I32_SUB); w.i32(26); w.e(OP_I32_LT_U);
      w.get(c); w.i32(97); w.e(OP_I32_SUB); w.i32(26); w.e(OP_I32_LT_U); w.e(OP_I32_OR);
      w.get(c); w.i32(48); w.e(OP_I32_SUB); w.i32(10); w.e(OP_I32_LT_U); w.e(OP_I32_OR);
      w.get(c); w.i32(39); w.e(OP_I32_SUB); w.i32(4); w.e(OP_I32_LT_U); w.e(OP_I32_OR);
      w.get(c); w.i32(45); w.e(OP_I32_EQ); w.e(OP_I32_OR);
      w.get(c); w.i32(95); w.e(OP_I32_EQ); w.e(OP_I32_OR);
      w.get(c); w.i32(46); w.e(OP_I32_EQ); w.e(OP_I32_OR);
      w.get(c); w.i32(126); w.e(OP_I32_EQ); w.e(OP_I32_OR);
      w.get(c); w.i32(33); w.e(OP_I32_EQ); w.e(OP_I32_OR);
    };

    w.get(0); w.i32(LM_TAG); w.e(OP_I32_AND); w.e(OP_I32_EQZ);
    w.e(OP_IF, BLOCK_VOID); w.i32(0); w.e(OP_RETURN); w.e(OP_END);
    w.get(0); w.i32(LM_PTR_MASK); w.e(OP_I32_AND); w.set(p);
    w.get(p); w.load32(0); w.i32(5); w.e(OP_I32_NE);
    w.e(OP_IF, BLOCK_VOID); w.i32(0); w.e(OP_RETURN); w.e(OP_END);
    w.get(p); w.load32(4); w.set(len);
    w.get(len); w.e(OP_I32_EQZ);
    w.e(OP_IF, BLOCK_VOID); w.get(0); w.e(OP_RETURN); w.e(OP_END);
    w.get(p); w.load32(8); w.set(dp);

    w.i32(0x0f); w.i8x16Splat(); w.set(vLoMask);
    w.v128ConstBytes(unresLut); w.set(vLut);
    w.v128ConstBytes(hiBitLut); w.set(vHiBit);
    w.v128ConstZero(); w.set(vZero);

    // Step 1: SIMD 6-op swizzle scan for first byte needing percent-encoding
    w.i32(-1); w.set(first);
    w.i32(0); w.set(i);
    w.e(OP_BLOCK, BLOCK_VOID);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.i32(16); w.e(OP_I32_ADD); w.get(len); w.e(OP_I32_LE_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dp); w.get(i); w.e(OP_I32_ADD); w.v128Load(0); w.set(v);
    emitVecUnreservedMask(); w.tee(mask);
    w.i32(0xffff); w.e(OP_I32_NE);
    w.e(OP_IF, BLOCK_VOID);
    w.get(i); w.get(mask); w.i32(0xffff); w.e(OP_I32_XOR); w.i32Ctz(); w.e(OP_I32_ADD); w.set(first);
    w.e(OP_BR, 3);
    w.e(OP_END);
    w.get(i); w.i32(16); w.e(OP_I32_ADD); w.set(i);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.get(len); w.e(OP_I32_LT_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dp); w.get(i); w.e(OP_I32_ADD); w.load8u(0); w.set(c);
    emitScalarUnreserved(); w.e(OP_I32_EQZ);
    w.e(OP_IF, BLOCK_VOID); w.get(i); w.set(first); w.e(OP_BR, 3); w.e(OP_END);
    w.get(i); w.i32(1); w.e(OP_I32_ADD); w.set(i);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.e(OP_END);

    // Zero-copy fast path if every byte is unreserved!
    w.get(first); w.i32(0); w.e(OP_I32_LT_S);
    w.e(OP_IF, BLOCK_VOID); w.get(0); w.e(OP_RETURN); w.e(OP_END);

    // Step 2: Allocate 16 + len * 3 bytes, copy prefix [0..first)
    w.i32(16); w.get(len); w.i32(3); w.e(OP_I32_MUL, OP_I32_ADD); w.call(fns.alloc); w.tee(hdr);
    w.i32(16); w.e(OP_I32_ADD); w.set(outDp);
    w.get(first);
    w.e(OP_IF, BLOCK_VOID);
    w.get(outDp); w.get(dp); w.get(first); w.memCopy();
    w.e(OP_END);
    w.get(first); w.set(i);
    w.get(first); w.set(out);

    // Step 3: Encode loop — encode reserved byte at i, then fused SIMD 16B store+skip to next reserved byte!
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.get(len); w.e(OP_I32_LT_S);
    w.e(OP_IF, BLOCK_VOID);
    // Encode reserved byte c = dp[i++]
    w.get(dp); w.get(i); w.e(OP_I32_ADD); w.load8u(0); w.set(c);
    w.get(outDp); w.get(out); w.e(OP_I32_ADD); w.i32(37); w.store8(0);
    w.get(c); w.i32(4); w.e(OP_I32_SHR_U); w.set(nib);
    w.get(outDp); w.get(out); w.e(OP_I32_ADD);
    w.get(nib); w.i32(48); w.e(OP_I32_ADD); w.get(nib); w.i32(55); w.e(OP_I32_ADD);
    w.get(nib); w.i32(10); w.e(OP_I32_LT_U, OP_SELECT); w.store8(1);
    w.get(c); w.i32(15); w.e(OP_I32_AND); w.set(nib);
    w.get(outDp); w.get(out); w.e(OP_I32_ADD);
    w.get(nib); w.i32(48); w.e(OP_I32_ADD); w.get(nib); w.i32(55); w.e(OP_I32_ADD);
    w.get(nib); w.i32(10); w.e(OP_I32_LT_U, OP_SELECT); w.store8(2);
    w.get(out); w.i32(3); w.e(OP_I32_ADD); w.set(out);
    w.get(i); w.i32(1); w.e(OP_I32_ADD); w.set(i);

    // Fused SIMD 16B copy+scan until next reserved byte!
    w.e(OP_BLOCK, BLOCK_VOID);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.i32(16); w.e(OP_I32_ADD); w.get(len); w.e(OP_I32_LE_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dp); w.get(i); w.e(OP_I32_ADD); w.v128Load(0); w.set(v);
    w.get(outDp); w.get(out); w.e(OP_I32_ADD); w.get(v); w.v128Store(0);
    emitVecUnreservedMask(); w.tee(mask);
    w.i32(0xffff); w.e(OP_I32_NE);
    w.e(OP_IF, BLOCK_VOID);
    w.get(mask); w.i32(0xffff); w.e(OP_I32_XOR); w.i32Ctz(); w.set(run);
    w.get(i); w.get(run); w.e(OP_I32_ADD); w.set(i);
    w.get(out); w.get(run); w.e(OP_I32_ADD); w.set(out);
    w.e(OP_BR, 3);
    w.e(OP_END);
    w.get(i); w.i32(16); w.e(OP_I32_ADD); w.set(i);
    w.get(out); w.i32(16); w.e(OP_I32_ADD); w.set(out);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    // Scalar tail until next reserved byte or end
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.get(len); w.e(OP_I32_LT_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dp); w.get(i); w.e(OP_I32_ADD); w.load8u(0); w.set(c);
    emitScalarUnreserved();
    w.e(OP_IF, BLOCK_VOID);
    w.get(outDp); w.get(out); w.e(OP_I32_ADD); w.get(c); w.store8(0);
    w.get(i); w.i32(1); w.e(OP_I32_ADD); w.set(i);
    w.get(out); w.i32(1); w.e(OP_I32_ADD); w.set(out);
    w.e(OP_BR, 2);
    w.e(OP_END);
    w.e(OP_END);
    w.e(OP_END);
    w.e(OP_END);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);

    w.get(hdr); w.i32(5); w.store32(0);
    w.get(hdr); w.get(out); w.store32(4);
    w.get(hdr); w.get(outDp); w.store32(8);
    w.get(hdr); w.i32(0); w.store32(12);
    w.get(hdr); w.i32(LM_TAG); w.e(OP_I32_OR);
  });

  // 65. lm_str_uri_decode(h: i32) -> i32 (0 sentinel if not LmStr or non-ASCII escape needing JS UTF-8 check!)
  addFn([VAL_I32], [VAL_I32], (w) => {
    const p = w.allocI32();
    const len = w.allocI32();
    const dp = w.allocI32();
    const i = w.allocI32();
    const first = w.allocI32();
    const mask = w.allocI32();
    const hdr = w.allocI32();
    const outDp = w.allocI32();
    const out = w.allocI32();
    const c = w.allocI32();
    const hi = w.allocI32();
    const lo = w.allocI32();
    const tz = w.allocI32();
    const vPct = w.allocV128();
    const v = w.allocV128();

    const emitHexNib = (dstLocal: number) => {
      // Converts local `c` (ASCII byte) to 0..15 or -1 in dstLocal
      w.i32(-1); w.set(dstLocal);
      w.get(c); w.i32(48); w.e(OP_I32_SUB); w.i32(10); w.e(OP_I32_LT_U);
      w.e(OP_IF, BLOCK_VOID); w.get(c); w.i32(48); w.e(OP_I32_SUB); w.set(dstLocal);
      w.e(OP_ELSE);
      w.get(c); w.i32(0x20); w.e(OP_I32_OR); w.i32(97); w.e(OP_I32_SUB); w.i32(6); w.e(OP_I32_LT_U);
      w.e(OP_IF, BLOCK_VOID); w.get(c); w.i32(0x20); w.e(OP_I32_OR); w.i32(87); w.e(OP_I32_SUB); w.set(dstLocal); w.e(OP_END);
      w.e(OP_END);
    };

    w.get(0); w.i32(LM_TAG); w.e(OP_I32_AND); w.e(OP_I32_EQZ);
    w.e(OP_IF, BLOCK_VOID); w.i32(0); w.e(OP_RETURN); w.e(OP_END);
    w.get(0); w.i32(LM_PTR_MASK); w.e(OP_I32_AND); w.set(p);
    w.get(p); w.load32(0); w.i32(5); w.e(OP_I32_NE);
    w.e(OP_IF, BLOCK_VOID); w.i32(0); w.e(OP_RETURN); w.e(OP_END);
    w.get(p); w.load32(4); w.set(len);
    w.get(len); w.e(OP_I32_EQZ);
    w.e(OP_IF, BLOCK_VOID); w.get(0); w.e(OP_RETURN); w.e(OP_END);
    w.get(p); w.load32(8); w.set(dp);

    w.i32(37); w.i8x16Splat(); w.set(vPct);
    // Step 1: SIMD scan for first '%'
    w.i32(-1); w.set(first);
    w.i32(0); w.set(i);
    w.e(OP_BLOCK, BLOCK_VOID);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.i32(16); w.e(OP_I32_ADD); w.get(len); w.e(OP_I32_LE_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dp); w.get(i); w.e(OP_I32_ADD); w.v128Load(0); w.get(vPct); w.i8x16Eq(); w.i8x16Bitmask(); w.tee(mask);
    w.e(OP_IF, BLOCK_VOID);
    w.get(i); w.get(mask); w.i32Ctz(); w.e(OP_I32_ADD); w.set(first);
    w.e(OP_BR, 3);
    w.e(OP_END);
    w.get(i); w.i32(16); w.e(OP_I32_ADD); w.set(i);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.get(len); w.e(OP_I32_LT_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dp); w.get(i); w.e(OP_I32_ADD); w.load8u(0); w.i32(37); w.e(OP_I32_EQ);
    w.e(OP_IF, BLOCK_VOID); w.get(i); w.set(first); w.e(OP_BR, 3); w.e(OP_END);
    w.get(i); w.i32(1); w.e(OP_I32_ADD); w.set(i);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.e(OP_END);

    // Zero-copy fast path if no '%' present!
    w.get(first); w.i32(0); w.e(OP_I32_LT_S);
    w.e(OP_IF, BLOCK_VOID); w.get(0); w.e(OP_RETURN); w.e(OP_END);

    // Step 2: Allocate 16 + len bytes, copy prefix [0..first)
    w.i32(16); w.get(len); w.e(OP_I32_ADD); w.call(fns.alloc); w.tee(hdr);
    w.i32(16); w.e(OP_I32_ADD); w.set(outDp);
    w.get(first);
    w.e(OP_IF, BLOCK_VOID);
    w.get(outDp); w.get(dp); w.get(first); w.memCopy();
    w.e(OP_END);
    w.get(first); w.set(i);
    w.get(first); w.set(out);

    // Step 3: Decode loop with fused 16B SIMD scan+store!
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.get(len); w.e(OP_I32_LT_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dp); w.get(i); w.e(OP_I32_ADD); w.load8u(0); w.i32(37); w.e(OP_I32_EQ);
    w.e(OP_IF, BLOCK_VOID);
    w.get(i); w.i32(2); w.e(OP_I32_ADD); w.get(len); w.e(OP_I32_GE_S);
    w.e(OP_IF, BLOCK_VOID); w.get(0); w.e(OP_RETURN); w.e(OP_END);
    w.get(dp); w.get(i); w.i32(1); w.e(OP_I32_ADD, OP_I32_ADD); w.load8u(0); w.set(c);
    emitHexNib(hi);
    w.get(dp); w.get(i); w.i32(2); w.e(OP_I32_ADD, OP_I32_ADD); w.load8u(0); w.set(c);
    emitHexNib(lo);
    w.get(hi); w.get(lo); w.e(OP_I32_OR); w.i32(0); w.e(OP_I32_LT_S);
    w.e(OP_IF, BLOCK_VOID); w.get(0); w.e(OP_RETURN); w.e(OP_END);
    // Non-ASCII %80..%FF -> fall back to JS decodeURIComponent for exact UTF-8 validation
    w.get(hi); w.i32(8); w.e(OP_I32_GE_S);
    w.e(OP_IF, BLOCK_VOID); w.i32(0); w.e(OP_RETURN); w.e(OP_END);
    w.get(outDp); w.get(out); w.e(OP_I32_ADD);
    w.get(hi); w.i32(4); w.e(OP_I32_SHL); w.get(lo); w.e(OP_I32_OR); w.store8(0);
    w.get(out); w.i32(1); w.e(OP_I32_ADD); w.set(out);
    w.get(i); w.i32(3); w.e(OP_I32_ADD); w.set(i);
    w.e(OP_END);
    // Fused SIMD 16B copy+scan until next '%'
    w.e(OP_BLOCK, BLOCK_VOID);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.i32(16); w.e(OP_I32_ADD); w.get(len); w.e(OP_I32_LE_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dp); w.get(i); w.e(OP_I32_ADD); w.v128Load(0); w.set(v);
    w.get(outDp); w.get(out); w.e(OP_I32_ADD); w.get(v); w.v128Store(0);
    w.get(v); w.get(vPct); w.i8x16Eq(); w.i8x16Bitmask(); w.tee(mask);
    w.e(OP_IF, BLOCK_VOID);
    w.get(mask); w.i32Ctz(); w.set(tz);
    w.get(i); w.get(tz); w.e(OP_I32_ADD); w.set(i);
    w.get(out); w.get(tz); w.e(OP_I32_ADD); w.set(out);
    w.e(OP_BR, 3);
    w.e(OP_END);
    w.get(i); w.i32(16); w.e(OP_I32_ADD); w.set(i);
    w.get(out); w.i32(16); w.e(OP_I32_ADD); w.set(out);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    // Scalar tail until '%' or end
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.get(len); w.e(OP_I32_LT_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dp); w.get(i); w.e(OP_I32_ADD); w.load8u(0); w.tee(c);
    w.i32(37); w.e(OP_I32_NE);
    w.e(OP_IF, BLOCK_VOID);
    w.get(outDp); w.get(out); w.e(OP_I32_ADD); w.get(c); w.store8(0);
    w.get(i); w.i32(1); w.e(OP_I32_ADD); w.set(i);
    w.get(out); w.i32(1); w.e(OP_I32_ADD); w.set(out);
    w.e(OP_BR, 2);
    w.e(OP_END);
    w.e(OP_END);
    w.e(OP_END);
    w.e(OP_END);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);

    w.get(hdr); w.i32(5); w.store32(0);
    w.get(hdr); w.get(out); w.store32(4);
    w.get(hdr); w.get(outDp); w.store32(8);
    w.get(hdr); w.i32(0); w.store32(12);
    w.get(hdr); w.i32(LM_TAG); w.e(OP_I32_OR);
  });

  // 66. lm_bitset_new(nbits: i32) -> i32 (LM handle, kind=6: [0]=6, [4]=nbits, [8]=nbytes(mult of 16), [12]=dataPtr)
  addFn([VAL_I32], [VAL_I32], (w) => {
    const nb = w.allocI32();
    const nbytes = w.allocI32();
    const hdr = w.allocI32();
    const dp = w.allocI32();
    w.get(0); w.i32(0); w.e(OP_I32_LT_S);
    w.e(OP_IF, VAL_I32); w.i32(0); w.e(OP_ELSE); w.get(0); w.e(OP_END);
    w.tee(nb);
    w.i32(127); w.e(OP_I32_ADD); w.i32(7); w.e(OP_I32_SHR_U); w.i32(4); w.e(OP_I32_SHL);
    w.set(nbytes);
    w.i32(16); w.get(nbytes); w.e(OP_I32_ADD); w.call(fns.alloc); w.tee(hdr);
    w.i32(16); w.e(OP_I32_ADD); w.set(dp);
    w.get(nbytes);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dp); w.i32(0); w.get(nbytes); w.memFill();
    w.e(OP_END);
    w.get(hdr); w.i32(6); w.store32(0);
    w.get(hdr); w.get(nb); w.store32(4);
    w.get(hdr); w.get(nbytes); w.store32(8);
    w.get(hdr); w.get(dp); w.store32(12);
    w.get(hdr); w.i32(LM_TAG); w.e(OP_I32_OR);
  });

  // 67. lm_bitset_set(h: i32, idx: i32) -> i32 (returns h, or 0 if not LM bitset)
  addFn([VAL_I32, VAL_I32], [VAL_I32], (w) => {
    const p = w.allocI32();
    const wp = w.allocI32();
    w.get(0); w.i32(LM_TAG); w.e(OP_I32_AND); w.e(OP_I32_EQZ);
    w.e(OP_IF, BLOCK_VOID); w.i32(0); w.e(OP_RETURN); w.e(OP_END);
    w.get(0); w.i32(LM_PTR_MASK); w.e(OP_I32_AND); w.tee(p);
    w.load32(0); w.i32(6); w.e(OP_I32_NE);
    w.e(OP_IF, BLOCK_VOID); w.i32(0); w.e(OP_RETURN); w.e(OP_END);
    w.get(1); w.get(p); w.load32(4); w.e(OP_I32_LT_U);
    w.e(OP_IF, BLOCK_VOID);
    w.get(p); w.load32(12); w.get(1); w.i32(5); w.e(OP_I32_SHR_U); w.i32(2); w.e(OP_I32_SHL, OP_I32_ADD); w.tee(wp);
    w.get(wp); w.load32(0); w.i32(1); w.get(1); w.i32(31); w.e(OP_I32_AND, OP_I32_SHL, OP_I32_OR);
    w.store32(0);
    w.e(OP_END);
    w.get(0);
  });

  // 68. lm_bitset_clear(h: i32, idx: i32) -> i32 (returns h, or 0 if not LM bitset)
  addFn([VAL_I32, VAL_I32], [VAL_I32], (w) => {
    const p = w.allocI32();
    const wp = w.allocI32();
    w.get(0); w.i32(LM_TAG); w.e(OP_I32_AND); w.e(OP_I32_EQZ);
    w.e(OP_IF, BLOCK_VOID); w.i32(0); w.e(OP_RETURN); w.e(OP_END);
    w.get(0); w.i32(LM_PTR_MASK); w.e(OP_I32_AND); w.tee(p);
    w.load32(0); w.i32(6); w.e(OP_I32_NE);
    w.e(OP_IF, BLOCK_VOID); w.i32(0); w.e(OP_RETURN); w.e(OP_END);
    w.get(1); w.get(p); w.load32(4); w.e(OP_I32_LT_U);
    w.e(OP_IF, BLOCK_VOID);
    w.get(p); w.load32(12); w.get(1); w.i32(5); w.e(OP_I32_SHR_U); w.i32(2); w.e(OP_I32_SHL, OP_I32_ADD); w.tee(wp);
    w.get(wp); w.load32(0); w.i32(1); w.get(1); w.i32(31); w.e(OP_I32_AND, OP_I32_SHL); w.i32(-1); w.e(OP_I32_XOR, OP_I32_AND);
    w.store32(0);
    w.e(OP_END);
    w.get(0);
  });

  // 69. lm_bitset_test(h: i32, idx: i32) -> i32 (0/1, or -1 if not LM bitset)
  addFn([VAL_I32, VAL_I32], [VAL_I32], (w) => {
    const p = w.allocI32();
    w.get(0); w.i32(LM_TAG); w.e(OP_I32_AND); w.e(OP_I32_EQZ);
    w.e(OP_IF, BLOCK_VOID); w.i32(-1); w.e(OP_RETURN); w.e(OP_END);
    w.get(0); w.i32(LM_PTR_MASK); w.e(OP_I32_AND); w.tee(p);
    w.load32(0); w.i32(6); w.e(OP_I32_NE);
    w.e(OP_IF, BLOCK_VOID); w.i32(-1); w.e(OP_RETURN); w.e(OP_END);
    w.get(1); w.get(p); w.load32(4); w.e(OP_I32_GE_U);
    w.e(OP_IF, BLOCK_VOID); w.i32(0); w.e(OP_RETURN); w.e(OP_END);
    w.get(p); w.load32(12); w.get(1); w.i32(5); w.e(OP_I32_SHR_U); w.i32(2); w.e(OP_I32_SHL, OP_I32_ADD);
    w.load32(0); w.get(1); w.i32(31); w.e(OP_I32_AND, OP_I32_SHR_U); w.i32(1); w.e(OP_I32_AND);
  });

  // 70. lm_bitset_count(h: i32) -> i32 (v128 i8x16.popcnt + extadd_pairwise, 128 bits/iter; -1 if not LM bitset)
  addFn([VAL_I32], [VAL_I32], (w) => {
    const p = w.allocI32();
    const nbytes = w.allocI32();
    const dp = w.allocI32();
    const off = w.allocI32();
    const acc = w.allocV128();
    w.get(0); w.i32(LM_TAG); w.e(OP_I32_AND); w.e(OP_I32_EQZ);
    w.e(OP_IF, BLOCK_VOID); w.i32(-1); w.e(OP_RETURN); w.e(OP_END);
    w.get(0); w.i32(LM_PTR_MASK); w.e(OP_I32_AND); w.tee(p);
    w.load32(0); w.i32(6); w.e(OP_I32_NE);
    w.e(OP_IF, BLOCK_VOID); w.i32(-1); w.e(OP_RETURN); w.e(OP_END);
    w.get(p); w.load32(8); w.set(nbytes);
    w.get(p); w.load32(12); w.set(dp);
    w.i32(0); w.i32x4Splat(); w.set(acc);
    w.i32(0); w.set(off);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(off); w.get(nbytes); w.e(OP_I32_LT_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(acc);
    w.get(dp); w.get(off); w.e(OP_I32_ADD); w.v128Load(0);
    w.i8x16Popcnt();
    w.i16x8ExtaddU8();
    w.i32x4ExtaddU16();
    w.i32x4Add();
    w.set(acc);
    w.get(off); w.i32(16); w.e(OP_I32_ADD); w.set(off);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.get(acc); w.i32x4Extract(0);
    w.get(acc); w.i32x4Extract(1); w.e(OP_I32_ADD);
    w.get(acc); w.i32x4Extract(2); w.e(OP_I32_ADD);
    w.get(acc); w.i32x4Extract(3); w.e(OP_I32_ADD);
  });

  // 71. lm_bitset_first_one(h: i32) -> i32 (v128.any_true 128b/iter + i32.ctz; -1 if empty, -2 if not LM bitset)
  addFn([VAL_I32], [VAL_I32], (w) => {
    const p = w.allocI32();
    const nbits = w.allocI32();
    const nbytes = w.allocI32();
    const dp = w.allocI32();
    const off = w.allocI32();
    const end = w.allocI32();
    const wv = w.allocI32();
    const res = w.allocI32();
    w.get(0); w.i32(LM_TAG); w.e(OP_I32_AND); w.e(OP_I32_EQZ);
    w.e(OP_IF, BLOCK_VOID); w.i32(-2); w.e(OP_RETURN); w.e(OP_END);
    w.get(0); w.i32(LM_PTR_MASK); w.e(OP_I32_AND); w.tee(p);
    w.load32(0); w.i32(6); w.e(OP_I32_NE);
    w.e(OP_IF, BLOCK_VOID); w.i32(-2); w.e(OP_RETURN); w.e(OP_END);
    w.get(p); w.load32(4); w.set(nbits);
    w.get(p); w.load32(8); w.set(nbytes);
    w.get(p); w.load32(12); w.set(dp);
    w.i32(0); w.set(off);
    w.e(OP_BLOCK, BLOCK_VOID);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(off); w.get(nbytes); w.e(OP_I32_LT_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dp); w.get(off); w.e(OP_I32_ADD); w.v128Load(0); w.v128AnyTrue();
    w.e(OP_BR_IF, 2);
    w.get(off); w.i32(16); w.e(OP_I32_ADD); w.set(off);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.e(OP_END);
    w.get(off); w.get(nbytes); w.e(OP_I32_GE_S);
    w.e(OP_IF, BLOCK_VOID); w.i32(-1); w.e(OP_RETURN); w.e(OP_END);
    w.get(off); w.i32(16); w.e(OP_I32_ADD); w.set(end);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(off); w.get(end); w.e(OP_I32_LT_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dp); w.get(off); w.e(OP_I32_ADD); w.load32(0); w.tee(wv);
    w.e(OP_IF, BLOCK_VOID);
    w.get(off); w.i32(3); w.e(OP_I32_SHL); w.get(wv); w.i32Ctz(); w.e(OP_I32_ADD); w.tee(res);
    w.get(nbits); w.e(OP_I32_LT_S);
    w.e(OP_IF, VAL_I32); w.get(res); w.e(OP_ELSE); w.i32(-1); w.e(OP_END);
    w.e(OP_RETURN);
    w.e(OP_END);
    w.get(off); w.i32(4); w.e(OP_I32_ADD); w.set(off);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.i32(-1);
  });

  // 72. lm_bitset_first_zero(h: i32) -> i32 (v128.not + any_true 128b/iter + i32.ctz; -1 if full, -2 if not LM bitset)
  addFn([VAL_I32], [VAL_I32], (w) => {
    const p = w.allocI32();
    const nbits = w.allocI32();
    const nbytes = w.allocI32();
    const dp = w.allocI32();
    const off = w.allocI32();
    const end = w.allocI32();
    const inv = w.allocI32();
    const res = w.allocI32();
    w.get(0); w.i32(LM_TAG); w.e(OP_I32_AND); w.e(OP_I32_EQZ);
    w.e(OP_IF, BLOCK_VOID); w.i32(-2); w.e(OP_RETURN); w.e(OP_END);
    w.get(0); w.i32(LM_PTR_MASK); w.e(OP_I32_AND); w.tee(p);
    w.load32(0); w.i32(6); w.e(OP_I32_NE);
    w.e(OP_IF, BLOCK_VOID); w.i32(-2); w.e(OP_RETURN); w.e(OP_END);
    w.get(p); w.load32(4); w.set(nbits);
    w.get(p); w.load32(8); w.set(nbytes);
    w.get(p); w.load32(12); w.set(dp);
    w.i32(0); w.set(off);
    w.e(OP_BLOCK, BLOCK_VOID);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(off); w.get(nbytes); w.e(OP_I32_LT_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dp); w.get(off); w.e(OP_I32_ADD); w.v128Load(0); w.v128Not(); w.v128AnyTrue();
    w.e(OP_BR_IF, 2);
    w.get(off); w.i32(16); w.e(OP_I32_ADD); w.set(off);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.e(OP_END);
    w.get(off); w.get(nbytes); w.e(OP_I32_GE_S);
    w.e(OP_IF, BLOCK_VOID); w.i32(-1); w.e(OP_RETURN); w.e(OP_END);
    w.get(off); w.i32(16); w.e(OP_I32_ADD); w.set(end);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(off); w.get(end); w.e(OP_I32_LT_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dp); w.get(off); w.e(OP_I32_ADD); w.load32(0); w.i32(-1); w.e(OP_I32_XOR); w.tee(inv);
    w.e(OP_IF, BLOCK_VOID);
    w.get(off); w.i32(3); w.e(OP_I32_SHL); w.get(inv); w.i32Ctz(); w.e(OP_I32_ADD); w.tee(res);
    w.get(nbits); w.e(OP_I32_LT_S);
    w.e(OP_IF, VAL_I32); w.get(res); w.e(OP_ELSE); w.i32(-1); w.e(OP_END);
    w.e(OP_RETURN);
    w.e(OP_END);
    w.get(off); w.i32(4); w.e(OP_I32_ADD); w.set(off);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.i32(-1);
  });

  // 73. lm_bitset_binop(a: i32, b: i32, is_or: i32) -> i32 (v128.and/or 128b/iter; 0 if either not LM bitset)
  addFn([VAL_I32, VAL_I32, VAL_I32], [VAL_I32], (w) => {
    const pa = w.allocI32();
    const pb = w.allocI32();
    const na = w.allocI32();
    const nb = w.allocI32();
    const nbits = w.allocI32();
    const outH = w.allocI32();
    const po = w.allocI32();
    const dpa = w.allocI32();
    const dpb = w.allocI32();
    const dpo = w.allocI32();
    const ba = w.allocI32();
    const bb = w.allocI32();
    const bo = w.allocI32();
    const minB = w.allocI32();
    const off = w.allocI32();
    w.get(0); w.i32(LM_TAG); w.e(OP_I32_AND); w.e(OP_I32_EQZ);
    w.e(OP_IF, BLOCK_VOID); w.i32(0); w.e(OP_RETURN); w.e(OP_END);
    w.get(1); w.i32(LM_TAG); w.e(OP_I32_AND); w.e(OP_I32_EQZ);
    w.e(OP_IF, BLOCK_VOID); w.i32(0); w.e(OP_RETURN); w.e(OP_END);
    w.get(0); w.i32(LM_PTR_MASK); w.e(OP_I32_AND); w.tee(pa); w.load32(0); w.i32(6); w.e(OP_I32_NE);
    w.e(OP_IF, BLOCK_VOID); w.i32(0); w.e(OP_RETURN); w.e(OP_END);
    w.get(1); w.i32(LM_PTR_MASK); w.e(OP_I32_AND); w.tee(pb); w.load32(0); w.i32(6); w.e(OP_I32_NE);
    w.e(OP_IF, BLOCK_VOID); w.i32(0); w.e(OP_RETURN); w.e(OP_END);
    w.get(pa); w.load32(4); w.set(na);
    w.get(pb); w.load32(4); w.set(nb);
    w.get(2);
    w.e(OP_IF, VAL_I32);
    w.get(na); w.get(nb); w.e(OP_I32_GT_S);
    w.e(OP_IF, VAL_I32); w.get(na); w.e(OP_ELSE); w.get(nb); w.e(OP_END);
    w.e(OP_ELSE);
    w.get(na); w.get(nb); w.e(OP_I32_LT_S);
    w.e(OP_IF, VAL_I32); w.get(na); w.e(OP_ELSE); w.get(nb); w.e(OP_END);
    w.e(OP_END);
    w.tee(nbits);
    w.call(fns.bitset_new); w.tee(outH);
    w.i32(LM_PTR_MASK); w.e(OP_I32_AND); w.set(po);
    w.get(pa); w.load32(12); w.set(dpa);
    w.get(pb); w.load32(12); w.set(dpb);
    w.get(po); w.load32(12); w.set(dpo);
    w.get(pa); w.load32(8); w.set(ba);
    w.get(pb); w.load32(8); w.set(bb);
    w.get(po); w.load32(8); w.set(bo);
    w.get(ba); w.get(bb); w.e(OP_I32_LT_S);
    w.e(OP_IF, VAL_I32); w.get(ba); w.e(OP_ELSE); w.get(bb); w.e(OP_END);
    w.set(minB);
    w.get(minB); w.get(bo); w.e(OP_I32_GT_S);
    w.e(OP_IF, BLOCK_VOID); w.get(bo); w.set(minB); w.e(OP_END);
    w.i32(0); w.set(off);
    w.get(2);
    w.e(OP_IF, BLOCK_VOID);
    // OR loop
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(off); w.get(minB); w.e(OP_I32_LT_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dpo); w.get(off); w.e(OP_I32_ADD);
    w.get(dpa); w.get(off); w.e(OP_I32_ADD); w.v128Load(0);
    w.get(dpb); w.get(off); w.e(OP_I32_ADD); w.v128Load(0);
    w.v128Or();
    w.v128Store(0);
    w.get(off); w.i32(16); w.e(OP_I32_ADD); w.set(off);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.get(minB); w.get(bo); w.e(OP_I32_LT_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dpo); w.get(minB); w.e(OP_I32_ADD);
    w.get(ba); w.get(bb); w.e(OP_I32_GT_S);
    w.e(OP_IF, VAL_I32); w.get(dpa); w.e(OP_ELSE); w.get(dpb); w.e(OP_END);
    w.get(minB); w.e(OP_I32_ADD);
    w.get(bo); w.get(minB); w.e(OP_I32_SUB);
    w.memCopy();
    w.e(OP_END);
    w.e(OP_ELSE);
    // AND loop
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(off); w.get(minB); w.e(OP_I32_LT_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dpo); w.get(off); w.e(OP_I32_ADD);
    w.get(dpa); w.get(off); w.e(OP_I32_ADD); w.v128Load(0);
    w.get(dpb); w.get(off); w.e(OP_I32_ADD); w.v128Load(0);
    w.v128And();
    w.v128Store(0);
    w.get(off); w.i32(16); w.e(OP_I32_ADD); w.set(off);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.e(OP_END);
    w.get(outH);
  });

  // 74. lm_bytes_xxhash32(h: i32, seed: i32) -> f64 (4-lane i32x4 SIMD stripe loop, 16B/iter; -1.0 if not LM u8[]/LmStr)
  addFn([VAL_I32, VAL_I32], [VAL_F64], (w) => {
    const p = w.allocI32();
    const kind = w.allocI32();
    const len = w.allocI32();
    const dp = w.allocI32();
    const off = w.allocI32();
    const h32 = w.allocI32();
    const v = w.allocV128();
    const vP1 = w.allocV128();
    const vP2 = w.allocV128();

    const P1 = 2654435761 | 0;
    const P2 = 2246822519 | 0;
    const P3 = 3266489917 | 0;
    const P4 = 668265263 | 0;
    const P5 = 374761393 | 0;
    const le32 = (x: number): number[] => [x & 0xff, (x >>> 8) & 0xff, (x >>> 16) & 0xff, (x >>> 24) & 0xff];

    w.get(0); w.i32(LM_TAG); w.e(OP_I32_AND); w.e(OP_I32_EQZ);
    w.e(OP_IF, BLOCK_VOID); w.f64(-1); w.e(OP_RETURN); w.e(OP_END);
    w.get(0); w.i32(LM_PTR_MASK); w.e(OP_I32_AND); w.tee(p); w.load32(0); w.set(kind);
    w.get(kind); w.i32(5); w.e(OP_I32_EQ);
    w.e(OP_IF, BLOCK_VOID);
    w.get(p); w.load32(4); w.set(len);
    w.get(p); w.load32(8); w.set(dp);
    w.e(OP_ELSE);
    w.get(kind); w.i32(1); w.e(OP_I32_EQ); w.get(p); w.load32(12); w.e(OP_I32_EQZ); w.e(OP_I32_AND);
    w.e(OP_IF, BLOCK_VOID);
    w.get(p); w.load32(4); w.set(len);
    w.get(p); w.load32(16); w.set(dp);
    w.e(OP_ELSE);
    w.f64(-1); w.e(OP_RETURN);
    w.e(OP_END);
    w.e(OP_END);

    w.i32(0); w.set(off);
    w.get(len); w.i32(16); w.e(OP_I32_GE_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(1); w.i32x4Splat();
    w.v128ConstBytes([...le32((P1 + P2) | 0), ...le32(P2), ...le32(0), ...le32((-P1) | 0)]);
    w.i32x4Add(); w.set(v);
    w.i32(P1); w.i32x4Splat(); w.set(vP1);
    w.i32(P2); w.i32x4Splat(); w.set(vP2);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(off); w.i32(16); w.e(OP_I32_ADD); w.get(len); w.e(OP_I32_LE_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(v);
    w.get(dp); w.get(off); w.e(OP_I32_ADD); w.v128Load(0);
    w.get(vP2); w.i32x4Mul();
    w.i32x4Add();
    w.set(v);
    w.get(v); w.i32(13); w.i32x4Shl();
    w.get(v); w.i32(19); w.i32x4ShrU();
    w.v128Or();
    w.get(vP1); w.i32x4Mul();
    w.set(v);
    w.get(off); w.i32(16); w.e(OP_I32_ADD); w.set(off);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    // Merge 4 lanes: rotl(v1,1) + rotl(v2,7) + rotl(v3,12) + rotl(v4,18)
    w.get(v); w.i32x4Extract(0); w.i32(1); w.e(OP_I32_ROTL);
    w.get(v); w.i32x4Extract(1); w.i32(7); w.e(OP_I32_ROTL, OP_I32_ADD);
    w.get(v); w.i32x4Extract(2); w.i32(12); w.e(OP_I32_ROTL, OP_I32_ADD);
    w.get(v); w.i32x4Extract(3); w.i32(18); w.e(OP_I32_ROTL, OP_I32_ADD);
    w.set(h32);
    w.e(OP_ELSE);
    w.get(1); w.i32(P5); w.e(OP_I32_ADD); w.set(h32);
    w.e(OP_END);

    w.get(h32); w.get(len); w.e(OP_I32_ADD); w.set(h32);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(off); w.i32(4); w.e(OP_I32_ADD); w.get(len); w.e(OP_I32_LE_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(h32);
    w.get(dp); w.get(off); w.e(OP_I32_ADD); w.load32(0); w.i32(P3); w.e(OP_I32_MUL, OP_I32_ADD);
    w.i32(17); w.e(OP_I32_ROTL); w.i32(P4); w.e(OP_I32_MUL); w.set(h32);
    w.get(off); w.i32(4); w.e(OP_I32_ADD); w.set(off);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);

    w.e(OP_LOOP, BLOCK_VOID);
    w.get(off); w.get(len); w.e(OP_I32_LT_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(h32);
    w.get(dp); w.get(off); w.e(OP_I32_ADD); w.load8u(0); w.i32(P5); w.e(OP_I32_MUL, OP_I32_ADD);
    w.i32(11); w.e(OP_I32_ROTL); w.i32(P1); w.e(OP_I32_MUL); w.set(h32);
    w.get(off); w.i32(1); w.e(OP_I32_ADD); w.set(off);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);

    w.get(h32); w.get(h32); w.i32(15); w.e(OP_I32_SHR_U, OP_I32_XOR); w.i32(P2); w.e(OP_I32_MUL); w.set(h32);
    w.get(h32); w.get(h32); w.i32(13); w.e(OP_I32_SHR_U, OP_I32_XOR); w.i32(P3); w.e(OP_I32_MUL); w.set(h32);
    w.get(h32); w.get(h32); w.i32(16); w.e(OP_I32_SHR_U, OP_I32_XOR);
    w.e(OP_F64_CONVERT_I32_U);
  });

  // 75. lm_str_strip(s_h: i32, aff_h: i32, is_suffix: i32) -> i32 (zero-copy LmStr slice or 0=null; -1 if fallback)
  addFn([VAL_I32, VAL_I32, VAL_I32], [VAL_I32], (w) => {
    const ps = w.allocI32();
    const pa = w.allocI32();
    const sLen = w.allocI32();
    const aLen = w.allocI32();
    const sDp = w.allocI32();
    const hdr = w.allocI32();
    w.get(0); w.i32(LM_TAG); w.e(OP_I32_AND); w.e(OP_I32_EQZ);
    w.get(1); w.i32(LM_TAG); w.e(OP_I32_AND); w.e(OP_I32_EQZ); w.e(OP_I32_OR);
    w.e(OP_IF, BLOCK_VOID); w.i32(-1); w.e(OP_RETURN); w.e(OP_END);
    w.get(0); w.i32(LM_PTR_MASK); w.e(OP_I32_AND); w.tee(ps); w.load32(0); w.i32(5); w.e(OP_I32_NE);
    w.e(OP_IF, BLOCK_VOID); w.i32(-1); w.e(OP_RETURN); w.e(OP_END);
    w.get(1); w.i32(LM_PTR_MASK); w.e(OP_I32_AND); w.tee(pa); w.load32(0); w.i32(5); w.e(OP_I32_NE);
    w.e(OP_IF, BLOCK_VOID); w.i32(-1); w.e(OP_RETURN); w.e(OP_END);
    // Require ASCII LmStr for exact UTF-16 .len parity (O(1) if bit 1 known-ASCII set, else v128 str_is_ascii + cache)
    w.get(ps); w.load32(12); w.i32(2); w.e(OP_I32_AND); w.e(OP_I32_EQZ);
    w.e(OP_IF, BLOCK_VOID);
    w.get(0); w.call(fns.str_is_ascii); w.i32(1); w.e(OP_I32_NE);
    w.e(OP_IF, BLOCK_VOID); w.i32(-1); w.e(OP_RETURN); w.e(OP_END);
    w.get(ps); w.get(ps); w.load32(12); w.i32(2); w.e(OP_I32_OR); w.store32(12);
    w.e(OP_END);
    w.get(pa); w.load32(12); w.i32(2); w.e(OP_I32_AND); w.e(OP_I32_EQZ);
    w.e(OP_IF, BLOCK_VOID);
    w.get(1); w.call(fns.str_is_ascii); w.i32(1); w.e(OP_I32_NE);
    w.e(OP_IF, BLOCK_VOID); w.i32(-1); w.e(OP_RETURN); w.e(OP_END);
    w.get(pa); w.get(pa); w.load32(12); w.i32(2); w.e(OP_I32_OR); w.store32(12);
    w.e(OP_END);
    w.get(pa); w.load32(4); w.tee(aLen); w.e(OP_I32_EQZ);
    w.e(OP_IF, BLOCK_VOID); w.get(0); w.e(OP_RETURN); w.e(OP_END);
    w.get(2);
    w.e(OP_IF, VAL_I32);
    w.get(0); w.get(1); w.call(fns.bytes_ends);
    w.e(OP_ELSE);
    w.get(0); w.get(1); w.call(fns.bytes_starts);
    w.e(OP_END);
    w.i32(1); w.e(OP_I32_NE);
    w.e(OP_IF, BLOCK_VOID); w.i32(0); w.e(OP_RETURN); w.e(OP_END);
    w.get(ps); w.load32(4); w.set(sLen);
    w.get(ps); w.load32(8); w.set(sDp);
    w.i32(16); w.call(fns.alloc); w.set(hdr);
    w.get(hdr); w.i32(5); w.store32(0);
    w.get(hdr); w.get(sLen); w.get(aLen); w.e(OP_I32_SUB); w.store32(4);
    w.get(hdr);
    w.get(2);
    w.e(OP_IF, VAL_I32); w.get(sDp); w.e(OP_ELSE); w.get(sDp); w.get(aLen); w.e(OP_I32_ADD); w.e(OP_END);
    w.store32(8);
    w.get(hdr); w.i32(2); w.store32(12);
    w.get(hdr); w.i32(LM_TAG); w.e(OP_I32_OR);
  });

  // 76. lm_str_before_after(s_h: i32, sep_h: i32, is_after: i32) -> i32 (v128 bytes_find_bytes + zero-copy LmStr slice; 0 if fallback)
  addFn([VAL_I32, VAL_I32, VAL_I32], [VAL_I32], (w) => {
    const ps = w.allocI32();
    const psep = w.allocI32();
    const sLen = w.allocI32();
    const sepLen = w.allocI32();
    const sDp = w.allocI32();
    const idx = w.allocI32();
    const hdr = w.allocI32();
    const start = w.allocI32();
    w.get(0); w.i32(LM_TAG); w.e(OP_I32_AND); w.e(OP_I32_EQZ);
    w.get(1); w.i32(LM_TAG); w.e(OP_I32_AND); w.e(OP_I32_EQZ); w.e(OP_I32_OR);
    w.e(OP_IF, BLOCK_VOID); w.i32(0); w.e(OP_RETURN); w.e(OP_END);
    w.get(0); w.i32(LM_PTR_MASK); w.e(OP_I32_AND); w.tee(ps); w.load32(0); w.i32(5); w.e(OP_I32_NE);
    w.e(OP_IF, BLOCK_VOID); w.i32(0); w.e(OP_RETURN); w.e(OP_END);
    w.get(1); w.i32(LM_PTR_MASK); w.e(OP_I32_AND); w.tee(psep); w.load32(0); w.i32(5); w.e(OP_I32_NE);
    w.e(OP_IF, BLOCK_VOID); w.i32(0); w.e(OP_RETURN); w.e(OP_END);
    w.get(ps); w.load32(12); w.i32(2); w.e(OP_I32_AND); w.e(OP_I32_EQZ);
    w.e(OP_IF, BLOCK_VOID);
    w.get(0); w.call(fns.str_is_ascii); w.i32(1); w.e(OP_I32_NE);
    w.e(OP_IF, BLOCK_VOID); w.i32(0); w.e(OP_RETURN); w.e(OP_END);
    w.get(ps); w.get(ps); w.load32(12); w.i32(2); w.e(OP_I32_OR); w.store32(12);
    w.e(OP_END);
    w.get(psep); w.load32(12); w.i32(2); w.e(OP_I32_AND); w.e(OP_I32_EQZ);
    w.e(OP_IF, BLOCK_VOID);
    w.get(1); w.call(fns.str_is_ascii); w.i32(1); w.e(OP_I32_NE);
    w.e(OP_IF, BLOCK_VOID); w.i32(0); w.e(OP_RETURN); w.e(OP_END);
    w.get(psep); w.get(psep); w.load32(12); w.i32(2); w.e(OP_I32_OR); w.store32(12);
    w.e(OP_END);
    w.get(ps); w.load32(4); w.set(sLen);
    w.get(ps); w.load32(8); w.set(sDp);
    w.get(psep); w.load32(4); w.tee(sepLen); w.e(OP_I32_EQZ);
    w.e(OP_IF, BLOCK_VOID);
    w.get(2);
    w.e(OP_IF, BLOCK_VOID); w.get(0); w.e(OP_RETURN); w.e(OP_END);
    w.i32(16); w.call(fns.alloc); w.set(hdr);
    w.get(hdr); w.i32(5); w.store32(0);
    w.get(hdr); w.i32(0); w.store32(4);
    w.get(hdr); w.get(sDp); w.store32(8);
    w.get(hdr); w.i32(2); w.store32(12);
    w.get(hdr); w.i32(LM_TAG); w.e(OP_I32_OR, OP_RETURN);
    w.e(OP_END);
    w.get(0); w.get(1); w.i32(0); w.call(fns.bytes_find_bytes); w.tee(idx);
    w.i32(-2); w.e(OP_I32_EQ);
    w.e(OP_IF, BLOCK_VOID); w.i32(0); w.e(OP_RETURN); w.e(OP_END);
    w.get(idx); w.i32(0); w.e(OP_I32_LT_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(2); w.e(OP_I32_EQZ);
    w.e(OP_IF, BLOCK_VOID); w.get(0); w.e(OP_RETURN); w.e(OP_END);
    w.i32(16); w.call(fns.alloc); w.set(hdr);
    w.get(hdr); w.i32(5); w.store32(0);
    w.get(hdr); w.i32(0); w.store32(4);
    w.get(hdr); w.get(sDp); w.store32(8);
    w.get(hdr); w.i32(2); w.store32(12);
    w.get(hdr); w.i32(LM_TAG); w.e(OP_I32_OR, OP_RETURN);
    w.e(OP_END);
    w.i32(16); w.call(fns.alloc); w.set(hdr);
    w.get(hdr); w.i32(5); w.store32(0);
    w.get(2);
    w.e(OP_IF, BLOCK_VOID);
    w.get(idx); w.get(sepLen); w.e(OP_I32_ADD); w.set(start);
    w.get(hdr); w.get(sLen); w.get(start); w.e(OP_I32_SUB); w.store32(4);
    w.get(hdr); w.get(sDp); w.get(start); w.e(OP_I32_ADD); w.store32(8);
    w.e(OP_ELSE);
    w.get(hdr); w.get(idx); w.store32(4);
    w.get(hdr); w.get(sDp); w.store32(8);
    w.e(OP_END);
    w.get(hdr); w.i32(2); w.store32(12);
    w.get(hdr); w.i32(LM_TAG); w.e(OP_I32_OR);
  });

  // 77. lm_bytes_xxhash64(h: i32, seed: i32) -> i32 (4-lane native i64 stripe + v128 i8x16.swizzle hex LmStr; 0 if fallback)
  addFn([VAL_I32, VAL_I32], [VAL_I32], (w) => {
    const p = w.allocI32();
    const kind = w.allocI32();
    const len = w.allocI32();
    const dp = w.allocI32();
    const off = w.allocI32();
    const hdr = w.allocI32();
    const outDp = w.allocI32();
    const s64 = w.allocI64();
    const v1 = w.allocI64();
    const v2 = w.allocI64();
    const v3 = w.allocI64();
    const v4 = w.allocI64();
    const h64 = w.allocI64();
    const vrev = w.allocV128();

    const P1 = 11400714785074694791n;
    const P2 = 14029467366897019727n;
    const P3 = 1609587929392839161n;
    const P4 = 9650029242287828579n;
    const P5 = 2870177450012600261n;

    w.get(0); w.i32(LM_TAG); w.e(OP_I32_AND); w.e(OP_I32_EQZ);
    w.e(OP_IF, BLOCK_VOID); w.i32(0); w.e(OP_RETURN); w.e(OP_END);
    w.get(0); w.i32(LM_PTR_MASK); w.e(OP_I32_AND); w.tee(p); w.load32(0); w.set(kind);
    w.get(kind); w.i32(5); w.e(OP_I32_EQ);
    w.e(OP_IF, BLOCK_VOID);
    w.get(p); w.load32(4); w.set(len);
    w.get(p); w.load32(8); w.set(dp);
    w.e(OP_ELSE);
    w.get(kind); w.i32(1); w.e(OP_I32_EQ); w.get(p); w.load32(12); w.e(OP_I32_EQZ); w.e(OP_I32_AND);
    w.e(OP_IF, BLOCK_VOID);
    w.get(p); w.load32(4); w.set(len);
    w.get(p); w.load32(16); w.set(dp);
    w.e(OP_ELSE);
    w.i32(0); w.e(OP_RETURN);
    w.e(OP_END);
    w.e(OP_END);

    w.get(1); w.e(OP_I64_EXTEND_I32_U); w.set(s64);
    w.i32(0); w.set(off);

    const emitRound = (vLoc: number, laneOff: number) => {
      w.get(vLoc);
      w.get(dp); w.get(off); w.e(OP_I32_ADD); w.load64(laneOff);
      w.i64(P2); w.e(OP_I64_MUL, OP_I64_ADD);
      w.i64(31n); w.e(OP_I64_ROTL);
      w.i64(P1); w.e(OP_I64_MUL);
      w.set(vLoc);
    };
    const emitMerge = (vLoc: number) => {
      w.get(h64);
      w.get(vLoc); w.i64(P2); w.e(OP_I64_MUL); w.i64(31n); w.e(OP_I64_ROTL); w.i64(P1); w.e(OP_I64_MUL);
      w.e(OP_I64_XOR);
      w.i64(P1); w.e(OP_I64_MUL); w.i64(P4); w.e(OP_I64_ADD);
      w.set(h64);
    };

    w.get(len); w.i32(32); w.e(OP_I32_GE_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(s64); w.i64(P1 + P2); w.e(OP_I64_ADD); w.set(v1);
    w.get(s64); w.i64(P2); w.e(OP_I64_ADD); w.set(v2);
    w.get(s64); w.set(v3);
    w.get(s64); w.i64(P1); w.e(OP_I64_SUB); w.set(v4);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(off); w.i32(32); w.e(OP_I32_ADD); w.get(len); w.e(OP_I32_LE_S);
    w.e(OP_IF, BLOCK_VOID);
    emitRound(v1, 0);
    emitRound(v2, 8);
    emitRound(v3, 16);
    emitRound(v4, 24);
    w.get(off); w.i32(32); w.e(OP_I32_ADD); w.set(off);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.get(v1); w.i64(1n); w.e(OP_I64_ROTL);
    w.get(v2); w.i64(7n); w.e(OP_I64_ROTL, OP_I64_ADD);
    w.get(v3); w.i64(12n); w.e(OP_I64_ROTL, OP_I64_ADD);
    w.get(v4); w.i64(18n); w.e(OP_I64_ROTL, OP_I64_ADD);
    w.set(h64);
    emitMerge(v1);
    emitMerge(v2);
    emitMerge(v3);
    emitMerge(v4);
    w.e(OP_ELSE);
    w.get(s64); w.i64(P5); w.e(OP_I64_ADD); w.set(h64);
    w.e(OP_END);

    w.get(h64); w.get(len); w.e(OP_I64_EXTEND_I32_U, OP_I64_ADD); w.set(h64);

    // 8B tail
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(off); w.i32(8); w.e(OP_I32_ADD); w.get(len); w.e(OP_I32_LE_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(h64);
    w.get(dp); w.get(off); w.e(OP_I32_ADD); w.load64(0);
    w.i64(P2); w.e(OP_I64_MUL); w.i64(31n); w.e(OP_I64_ROTL); w.i64(P1); w.e(OP_I64_MUL);
    w.e(OP_I64_XOR); w.i64(27n); w.e(OP_I64_ROTL);
    w.i64(P1); w.e(OP_I64_MUL); w.i64(P4); w.e(OP_I64_ADD); w.set(h64);
    w.get(off); w.i32(8); w.e(OP_I32_ADD); w.set(off);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);

    // 4B tail
    w.get(off); w.i32(4); w.e(OP_I32_ADD); w.get(len); w.e(OP_I32_LE_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(h64);
    w.get(dp); w.get(off); w.e(OP_I32_ADD); w.load32(0); w.e(OP_I64_EXTEND_I32_U);
    w.i64(P1); w.e(OP_I64_MUL, OP_I64_XOR); w.i64(23n); w.e(OP_I64_ROTL);
    w.i64(P2); w.e(OP_I64_MUL); w.i64(P3); w.e(OP_I64_ADD); w.set(h64);
    w.get(off); w.i32(4); w.e(OP_I32_ADD); w.set(off);
    w.e(OP_END);

    // 1B tail
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(off); w.get(len); w.e(OP_I32_LT_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(h64);
    w.get(dp); w.get(off); w.e(OP_I32_ADD); w.load8u(0); w.e(OP_I64_EXTEND_I32_U);
    w.i64(P5); w.e(OP_I64_MUL, OP_I64_XOR); w.i64(11n); w.e(OP_I64_ROTL);
    w.i64(P1); w.e(OP_I64_MUL); w.set(h64);
    w.get(off); w.i32(1); w.e(OP_I32_ADD); w.set(off);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);

    // Final avalanche
    w.get(h64); w.get(h64); w.i64(33n); w.e(OP_I64_SHR_U, OP_I64_XOR); w.i64(P2); w.e(OP_I64_MUL); w.set(h64);
    w.get(h64); w.get(h64); w.i64(29n); w.e(OP_I64_SHR_U, OP_I64_XOR); w.i64(P3); w.e(OP_I64_MUL); w.set(h64);
    w.get(h64); w.get(h64); w.i64(32n); w.e(OP_I64_SHR_U, OP_I64_XOR); w.set(h64);

    // Format 16 lowercase hex ASCII chars via v128 i8x16.swizzle in 6 SIMD ops!
    w.i32(32); w.call(fns.alloc); w.tee(hdr);
    w.i32(16); w.e(OP_I32_ADD); w.set(outDp);
    w.get(outDp); w.get(h64); w.store64(0);
    w.get(outDp); w.v128Load(0);
    w.get(outDp); w.v128Load(0);
    w.i8x16Shuffle([7, 6, 5, 4, 3, 2, 1, 0, 7, 6, 5, 4, 3, 2, 1, 0]);
    w.set(vrev);
    w.get(outDp);
    w.v128ConstBytes([48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 97, 98, 99, 100, 101, 102]);
    w.get(vrev); w.i32(4); w.i8x16ShrU();
    w.get(vrev); w.i32(15); w.i8x16Splat(); w.v128And();
    w.i8x16Shuffle([0, 16, 1, 17, 2, 18, 3, 19, 4, 20, 5, 21, 6, 22, 7, 23]);
    w.i8x16Swizzle();
    w.v128Store(0);
    w.get(hdr); w.i32(5); w.store32(0);
    w.get(hdr); w.i32(16); w.store32(4);
    w.get(hdr); w.get(outDp); w.store32(8);
    w.get(hdr); w.i32(2); w.store32(12); // known ASCII
    w.get(hdr); w.i32(LM_TAG); w.e(OP_I32_OR);
  });

  // 78. lm_bytes_crc32_s4(h: i32, tblPtr: i32) -> f64 (slicing-by-4 CRC32/CRC32C in linear memory; -1.0 if fallback)
  addFn([VAL_I32, VAL_I32], [VAL_F64], (w) => {
    const p = w.allocI32();
    const kind = w.allocI32();
    const len = w.allocI32();
    const dp = w.allocI32();
    const off = w.allocI32();
    const c = w.allocI32();
    const t0 = w.allocI32();
    const t1 = w.allocI32();
    const t2 = w.allocI32();
    const t3 = w.allocI32();

    w.get(0); w.i32(LM_TAG); w.e(OP_I32_AND); w.e(OP_I32_EQZ);
    w.e(OP_IF, BLOCK_VOID); w.f64(-1); w.e(OP_RETURN); w.e(OP_END);
    w.get(0); w.i32(LM_PTR_MASK); w.e(OP_I32_AND); w.tee(p); w.load32(0); w.set(kind);
    w.get(kind); w.i32(5); w.e(OP_I32_EQ);
    w.e(OP_IF, BLOCK_VOID);
    w.get(p); w.load32(4); w.set(len);
    w.get(p); w.load32(8); w.set(dp);
    w.e(OP_ELSE);
    w.get(kind); w.i32(1); w.e(OP_I32_EQ); w.get(p); w.load32(12); w.e(OP_I32_EQZ); w.e(OP_I32_AND);
    w.e(OP_IF, BLOCK_VOID);
    w.get(p); w.load32(4); w.set(len);
    w.get(p); w.load32(16); w.set(dp);
    w.e(OP_ELSE);
    w.f64(-1); w.e(OP_RETURN);
    w.e(OP_END);
    w.e(OP_END);

    w.get(1); w.set(t0);
    w.get(1); w.i32(1024); w.e(OP_I32_ADD); w.set(t1);
    w.get(1); w.i32(2048); w.e(OP_I32_ADD); w.set(t2);
    w.get(1); w.i32(3072); w.e(OP_I32_ADD); w.set(t3);
    w.i32(-1); w.set(c);
    w.i32(0); w.set(off);

    // Slicing-by-4 loop (4 bytes per iteration)
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(off); w.i32(4); w.e(OP_I32_ADD); w.get(len); w.e(OP_I32_LE_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(c); w.get(dp); w.get(off); w.e(OP_I32_ADD); w.load32(0); w.e(OP_I32_XOR); w.set(c);
    w.get(t3); w.get(c); w.i32(0xff); w.e(OP_I32_AND); w.i32(2); w.e(OP_I32_SHL, OP_I32_ADD); w.load32(0);
    w.get(t2); w.get(c); w.i32(8); w.e(OP_I32_SHR_U); w.i32(0xff); w.e(OP_I32_AND); w.i32(2); w.e(OP_I32_SHL, OP_I32_ADD); w.load32(0); w.e(OP_I32_XOR);
    w.get(t1); w.get(c); w.i32(16); w.e(OP_I32_SHR_U); w.i32(0xff); w.e(OP_I32_AND); w.i32(2); w.e(OP_I32_SHL, OP_I32_ADD); w.load32(0); w.e(OP_I32_XOR);
    w.get(t0); w.get(c); w.i32(24); w.e(OP_I32_SHR_U); w.i32(2); w.e(OP_I32_SHL, OP_I32_ADD); w.load32(0); w.e(OP_I32_XOR);
    w.set(c);
    w.get(off); w.i32(4); w.e(OP_I32_ADD); w.set(off);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);

    // 1-byte tail
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(off); w.get(len); w.e(OP_I32_LT_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(t0); w.get(c); w.get(dp); w.get(off); w.e(OP_I32_ADD); w.load8u(0); w.e(OP_I32_XOR); w.i32(0xff); w.e(OP_I32_AND); w.i32(2); w.e(OP_I32_SHL, OP_I32_ADD); w.load32(0);
    w.get(c); w.i32(8); w.e(OP_I32_SHR_U, OP_I32_XOR); w.set(c);
    w.get(off); w.i32(1); w.e(OP_I32_ADD); w.set(off);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);

    w.get(c); w.i32(-1); w.e(OP_I32_XOR, OP_F64_CONVERT_I32_U);
  });

  // 79. lm_tbuf_bsearch(h: i32, target: f64) -> i32 (-2147483648 sentinel if not LM TypedBuf; else index or -(lo+1))
  addFn([VAL_I32, VAL_F64], [VAL_I32], (w) => {
    const p = w.allocI32();
    const lo = w.allocI32();
    const hi = w.allocI32();
    const mid = w.allocI32();
    const ek = w.allocI32();
    const dp = w.allocI32();
    const v = w.allocF64();
    w.get(0); w.i32(LM_TAG); w.e(OP_I32_AND); w.e(OP_I32_EQZ);
    w.e(OP_IF, BLOCK_VOID); w.i32(-2147483648); w.e(OP_RETURN); w.e(OP_END);
    w.get(0); w.i32(LM_PTR_MASK); w.e(OP_I32_AND); w.tee(p); w.load32(0); w.i32(1); w.e(OP_I32_NE);
    w.e(OP_IF, BLOCK_VOID); w.i32(-2147483648); w.e(OP_RETURN); w.e(OP_END);
    w.i32(0); w.set(lo);
    w.get(p); w.load32(4); w.i32(1); w.e(OP_I32_SUB); w.set(hi);
    w.get(p); w.load32(12); w.set(ek);
    w.get(p); w.load32(16); w.set(dp);
    // Fast inline i32[] (ek == 5)
    w.get(ek); w.i32(5); w.e(OP_I32_EQ);
    w.e(OP_IF, BLOCK_VOID);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(lo); w.get(hi); w.e(OP_I32_LE_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(lo); w.get(hi); w.get(lo); w.e(OP_I32_SUB); w.i32(1); w.e(OP_I32_SHR_U, OP_I32_ADD); w.tee(mid);
    w.i32(2); w.e(OP_I32_SHL); w.get(dp); w.e(OP_I32_ADD); w.load32(0); w.e(OP_F64_CONVERT_I32_S); w.tee(v);
    w.get(1); w.e(OP_F64_EQ);
    w.e(OP_IF, BLOCK_VOID); w.get(mid); w.e(OP_RETURN); w.e(OP_END);
    w.get(v); w.get(1); w.e(OP_F64_LT);
    w.e(OP_IF, BLOCK_VOID); w.get(mid); w.i32(1); w.e(OP_I32_ADD); w.set(lo);
    w.e(OP_ELSE); w.get(mid); w.i32(1); w.e(OP_I32_SUB); w.set(hi); w.e(OP_END);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.i32(0); w.get(lo); w.i32(1); w.e(OP_I32_ADD, OP_I32_SUB, OP_RETURN);
    w.e(OP_END);
    // Fast inline f64[] (ek == 9)
    w.get(ek); w.i32(9); w.e(OP_I32_EQ);
    w.e(OP_IF, BLOCK_VOID);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(lo); w.get(hi); w.e(OP_I32_LE_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(lo); w.get(hi); w.get(lo); w.e(OP_I32_SUB); w.i32(1); w.e(OP_I32_SHR_U, OP_I32_ADD); w.tee(mid);
    w.i32(3); w.e(OP_I32_SHL); w.get(dp); w.e(OP_I32_ADD); w.loadF64(0); w.tee(v);
    w.get(1); w.e(OP_F64_EQ);
    w.e(OP_IF, BLOCK_VOID); w.get(mid); w.e(OP_RETURN); w.e(OP_END);
    w.get(v); w.get(1); w.e(OP_F64_LT);
    w.e(OP_IF, BLOCK_VOID); w.get(mid); w.i32(1); w.e(OP_I32_ADD); w.set(lo);
    w.e(OP_ELSE); w.get(mid); w.i32(1); w.e(OP_I32_SUB); w.set(hi); w.e(OP_END);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.i32(0); w.get(lo); w.i32(1); w.e(OP_I32_ADD, OP_I32_SUB, OP_RETURN);
    w.e(OP_END);
    // Generic TypedBuf element kind
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(lo); w.get(hi); w.e(OP_I32_LE_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(lo); w.get(hi); w.get(lo); w.e(OP_I32_SUB); w.i32(1); w.e(OP_I32_SHR_U, OP_I32_ADD); w.set(mid);
    w.get(0); w.get(mid); w.call(fns.tbuf_get_f64); w.tee(v);
    w.get(1); w.e(OP_F64_EQ);
    w.e(OP_IF, BLOCK_VOID); w.get(mid); w.e(OP_RETURN); w.e(OP_END);
    w.get(v); w.get(1); w.e(OP_F64_LT);
    w.e(OP_IF, BLOCK_VOID); w.get(mid); w.i32(1); w.e(OP_I32_ADD); w.set(lo);
    w.e(OP_ELSE); w.get(mid); w.i32(1); w.e(OP_I32_SUB); w.set(hi); w.e(OP_END);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.i32(0); w.get(lo); w.i32(1); w.e(OP_I32_ADD, OP_I32_SUB);
  });

  // 80. lm_tbuf_heap_push(h: i32, val: f64) -> i32 (returns h, or 0 if not LM TypedBuf; zero JS copy!)
  addFn([VAL_I32, VAL_F64], [VAL_I32], (w) => {
    const p = w.allocI32();
    const len = w.allocI32();
    const ek = w.allocI32();
    const dp = w.allocI32();
    const i = w.allocI32();
    const par = w.allocI32();
    const curI = w.allocI32();
    const pvI = w.allocI32();
    const pvF = w.allocF64();
    const ivF = w.allocF64();
    w.get(0); w.i32(LM_TAG); w.e(OP_I32_AND); w.e(OP_I32_EQZ);
    w.e(OP_IF, BLOCK_VOID); w.i32(0); w.e(OP_RETURN); w.e(OP_END);
    w.get(0); w.i32(LM_PTR_MASK); w.e(OP_I32_AND); w.tee(p); w.load32(0); w.i32(1); w.e(OP_I32_NE);
    w.e(OP_IF, BLOCK_VOID); w.i32(0); w.e(OP_RETURN); w.e(OP_END);
    w.get(p); w.load32(4); w.set(len);
    w.get(p); w.get(len); w.i32(1); w.e(OP_I32_ADD); w.call(fns.tbuf_grow);
    w.get(p); w.get(len); w.i32(1); w.e(OP_I32_ADD); w.store32(4);
    w.get(p); w.load32(12); w.set(ek);
    w.get(p); w.load32(16); w.set(dp);
    w.get(len); w.set(i);
    // Fast inline i32[] sift-up
    w.get(ek); w.i32(5); w.e(OP_I32_EQ);
    w.e(OP_IF, BLOCK_VOID);
    w.get(1); w.e(OP_I32_TRUNC_F64_S); w.set(curI);
    w.e(OP_BLOCK, BLOCK_VOID);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.i32(0); w.e(OP_I32_GT_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(i); w.i32(1); w.e(OP_I32_SUB); w.i32(1); w.e(OP_I32_SHR_U); w.tee(par);
    w.i32(2); w.e(OP_I32_SHL); w.get(dp); w.e(OP_I32_ADD); w.load32(0); w.tee(pvI);
    w.get(curI); w.e(OP_I32_LE_S); w.e(OP_BR_IF, 2);
    w.get(dp); w.get(i); w.i32(2); w.e(OP_I32_SHL, OP_I32_ADD); w.get(pvI); w.store32(0);
    w.get(par); w.set(i);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.e(OP_END);
    w.get(dp); w.get(i); w.i32(2); w.e(OP_I32_SHL, OP_I32_ADD); w.get(curI); w.store32(0);
    w.get(0); w.e(OP_RETURN);
    w.e(OP_END);
    // Fast inline f64[] sift-up
    w.get(ek); w.i32(9); w.e(OP_I32_EQ);
    w.e(OP_IF, BLOCK_VOID);
    w.e(OP_BLOCK, BLOCK_VOID);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.i32(0); w.e(OP_I32_GT_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(i); w.i32(1); w.e(OP_I32_SUB); w.i32(1); w.e(OP_I32_SHR_U); w.tee(par);
    w.i32(3); w.e(OP_I32_SHL); w.get(dp); w.e(OP_I32_ADD); w.loadF64(0); w.tee(pvF);
    w.get(1); w.e(OP_F64_LE); w.e(OP_BR_IF, 2);
    w.get(dp); w.get(i); w.i32(3); w.e(OP_I32_SHL, OP_I32_ADD); w.get(pvF); w.storeF64(0);
    w.get(par); w.set(i);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.e(OP_END);
    w.get(dp); w.get(i); w.i32(3); w.e(OP_I32_SHL, OP_I32_ADD); w.get(1); w.storeF64(0);
    w.get(0); w.e(OP_RETURN);
    w.e(OP_END);
    // Generic TypedBuf sift-up
    w.get(0); w.get(i); w.get(1); w.call(fns.tbuf_set_f64);
    w.e(OP_BLOCK, BLOCK_VOID);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.i32(0); w.e(OP_I32_GT_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(i); w.i32(1); w.e(OP_I32_SUB); w.i32(1); w.e(OP_I32_SHR_U); w.set(par);
    w.get(0); w.get(par); w.call(fns.tbuf_get_f64); w.set(pvF);
    w.get(0); w.get(i); w.call(fns.tbuf_get_f64); w.set(ivF);
    w.get(pvF); w.get(ivF); w.e(OP_F64_LE); w.e(OP_BR_IF, 2);
    w.get(0); w.get(par); w.get(ivF); w.call(fns.tbuf_set_f64);
    w.get(0); w.get(i); w.get(pvF); w.call(fns.tbuf_set_f64);
    w.get(par); w.set(i);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.e(OP_END);
    w.get(0);
  });

  // 81. lm_tbuf_heap_pop(h: i32) -> i32 (-1 if not LM TypedBuf, 0=null if empty, else boxed f64; zero array copy!)
  addFn([VAL_I32], [VAL_I32], (w) => {
    const p = w.allocI32();
    const n = w.allocI32();
    const ek = w.allocI32();
    const dp = w.allocI32();
    const i = w.allocI32();
    const l = w.allocI32();
    const r = w.allocI32();
    const best = w.allocI32();
    const topI = w.allocI32();
    const lastI = w.allocI32();
    const bestI = w.allocI32();
    const topF = w.allocF64();
    const lastF = w.allocF64();
    const bestF = w.allocF64();
    const tmpF = w.allocF64();
    w.get(0); w.i32(LM_TAG); w.e(OP_I32_AND); w.e(OP_I32_EQZ);
    w.e(OP_IF, BLOCK_VOID); w.i32(-1); w.e(OP_RETURN); w.e(OP_END);
    w.get(0); w.i32(LM_PTR_MASK); w.e(OP_I32_AND); w.tee(p); w.load32(0); w.i32(1); w.e(OP_I32_NE);
    w.e(OP_IF, BLOCK_VOID); w.i32(-1); w.e(OP_RETURN); w.e(OP_END);
    w.get(p); w.load32(4); w.tee(n); w.e(OP_I32_EQZ);
    w.e(OP_IF, BLOCK_VOID); w.i32(0); w.e(OP_RETURN); w.e(OP_END);
    w.get(p); w.load32(12); w.set(ek);
    w.get(p); w.load32(16); w.set(dp);
    w.get(n); w.i32(1); w.e(OP_I32_SUB); w.set(n);
    w.get(p); w.get(n); w.store32(4);
    // Fast inline i32[] sift-down
    w.get(ek); w.i32(5); w.e(OP_I32_EQ);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dp); w.load32(0); w.set(topI);
    w.get(n); w.i32(0); w.e(OP_I32_GT_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dp); w.get(n); w.i32(2); w.e(OP_I32_SHL, OP_I32_ADD); w.load32(0); w.set(lastI);
    w.i32(0); w.set(i);
    w.e(OP_BLOCK, BLOCK_VOID);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.i32(1); w.e(OP_I32_SHL); w.i32(1); w.e(OP_I32_ADD); w.tee(l);
    w.get(n); w.e(OP_I32_GE_S); w.e(OP_BR_IF, 1);
    w.get(l); w.i32(1); w.e(OP_I32_ADD); w.set(r);
    w.get(l); w.set(best);
    w.get(dp); w.get(l); w.i32(2); w.e(OP_I32_SHL, OP_I32_ADD); w.load32(0); w.set(bestI);
    w.get(r); w.get(n); w.e(OP_I32_LT_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dp); w.get(r); w.i32(2); w.e(OP_I32_SHL, OP_I32_ADD); w.load32(0); w.get(bestI); w.e(OP_I32_LT_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(r); w.set(best);
    w.get(dp); w.get(r); w.i32(2); w.e(OP_I32_SHL, OP_I32_ADD); w.load32(0); w.set(bestI);
    w.e(OP_END);
    w.e(OP_END);
    w.get(lastI); w.get(bestI); w.e(OP_I32_LE_S); w.e(OP_BR_IF, 1);
    w.get(dp); w.get(i); w.i32(2); w.e(OP_I32_SHL, OP_I32_ADD); w.get(bestI); w.store32(0);
    w.get(best); w.set(i);
    w.e(OP_BR, 0);
    w.e(OP_END);
    w.e(OP_END);
    w.get(dp); w.get(i); w.i32(2); w.e(OP_I32_SHL, OP_I32_ADD); w.get(lastI); w.store32(0);
    w.e(OP_END);
    w.get(topI); w.call(imp.box_i32); w.e(OP_RETURN);
    w.e(OP_END);
    // Fast inline f64[] sift-down
    w.get(ek); w.i32(9); w.e(OP_I32_EQ);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dp); w.loadF64(0); w.set(topF);
    w.get(n); w.i32(0); w.e(OP_I32_GT_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dp); w.get(n); w.i32(3); w.e(OP_I32_SHL, OP_I32_ADD); w.loadF64(0); w.set(lastF);
    w.i32(0); w.set(i);
    w.e(OP_BLOCK, BLOCK_VOID);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.i32(1); w.e(OP_I32_SHL); w.i32(1); w.e(OP_I32_ADD); w.tee(l);
    w.get(n); w.e(OP_I32_GE_S); w.e(OP_BR_IF, 1);
    w.get(l); w.i32(1); w.e(OP_I32_ADD); w.set(r);
    w.get(l); w.set(best);
    w.get(dp); w.get(l); w.i32(3); w.e(OP_I32_SHL, OP_I32_ADD); w.loadF64(0); w.set(bestF);
    w.get(r); w.get(n); w.e(OP_I32_LT_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dp); w.get(r); w.i32(3); w.e(OP_I32_SHL, OP_I32_ADD); w.loadF64(0); w.tee(tmpF); w.get(bestF); w.e(OP_F64_LT);
    w.e(OP_IF, BLOCK_VOID);
    w.get(r); w.set(best);
    w.get(tmpF); w.set(bestF);
    w.e(OP_END);
    w.e(OP_END);
    w.get(lastF); w.get(bestF); w.e(OP_F64_LE); w.e(OP_BR_IF, 1);
    w.get(dp); w.get(i); w.i32(3); w.e(OP_I32_SHL, OP_I32_ADD); w.get(bestF); w.storeF64(0);
    w.get(best); w.set(i);
    w.e(OP_BR, 0);
    w.e(OP_END);
    w.e(OP_END);
    w.get(dp); w.get(i); w.i32(3); w.e(OP_I32_SHL, OP_I32_ADD); w.get(lastF); w.storeF64(0);
    w.e(OP_END);
    w.get(topF); w.call(imp.box_f64); w.e(OP_RETURN);
    w.e(OP_END);
    // Generic TypedBuf sift-down (temporarily restore len=n+1 to read index 0 & n)
    w.get(p); w.get(n); w.i32(1); w.e(OP_I32_ADD); w.store32(4);
    w.get(0); w.i32(0); w.call(fns.tbuf_get_f64); w.set(topF);
    w.get(0); w.get(n); w.call(fns.tbuf_get_f64); w.set(lastF);
    w.get(p); w.get(n); w.store32(4);
    w.get(n); w.i32(0); w.e(OP_I32_GT_S);
    w.e(OP_IF, BLOCK_VOID);
    w.i32(0); w.set(i);
    w.e(OP_BLOCK, BLOCK_VOID);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.i32(1); w.e(OP_I32_SHL); w.i32(1); w.e(OP_I32_ADD); w.tee(l);
    w.get(n); w.e(OP_I32_GE_S); w.e(OP_BR_IF, 1);
    w.get(l); w.i32(1); w.e(OP_I32_ADD); w.set(r);
    w.get(l); w.set(best);
    w.get(0); w.get(l); w.call(fns.tbuf_get_f64); w.set(bestF);
    w.get(r); w.get(n); w.e(OP_I32_LT_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(0); w.get(r); w.call(fns.tbuf_get_f64); w.tee(tmpF); w.get(bestF); w.e(OP_F64_LT);
    w.e(OP_IF, BLOCK_VOID);
    w.get(r); w.set(best); w.get(tmpF); w.set(bestF);
    w.e(OP_END);
    w.e(OP_END);
    w.get(lastF); w.get(bestF); w.e(OP_F64_LE); w.e(OP_BR_IF, 1);
    w.get(0); w.get(i); w.get(bestF); w.call(fns.tbuf_set_f64);
    w.get(best); w.set(i);
    w.e(OP_BR, 0);
    w.e(OP_END);
    w.e(OP_END);
    w.get(0); w.get(i); w.get(lastF); w.call(fns.tbuf_set_f64);
    w.e(OP_END);
    w.get(topF); w.call(imp.box_f64);
  });

  // 82. lm_reverse(h: i32) -> i32 (v128 SIMD reverse for ASCII LmStr & TypedBuf; 0 if fallback)
  addFn([VAL_I32], [VAL_I32], (w) => {
    const p = w.allocI32();
    const kind = w.allocI32();
    const n = w.allocI32();
    const src = w.allocI32();
    const dst = w.allocI32();
    const hdr = w.allocI32();
    const outH = w.allocI32();
    const ek = w.allocI32();
    const es = w.allocI32();
    const i = w.allocI32();
    const vrev16 = w.allocV128();
    w.get(0); w.i32(LM_TAG); w.e(OP_I32_AND); w.e(OP_I32_EQZ);
    w.e(OP_IF, BLOCK_VOID); w.i32(0); w.e(OP_RETURN); w.e(OP_END);
    w.get(0); w.i32(LM_PTR_MASK); w.e(OP_I32_AND); w.tee(p); w.load32(0); w.set(kind);
    // ASCII LmStr (kind == 5)
    w.get(kind); w.i32(5); w.e(OP_I32_EQ);
    w.e(OP_IF, BLOCK_VOID);
    w.get(0); w.call(fns.str_is_ascii); w.i32(1); w.e(OP_I32_NE);
    w.e(OP_IF, BLOCK_VOID); w.i32(0); w.e(OP_RETURN); w.e(OP_END);
    w.get(p); w.load32(4); w.set(n);
    w.get(p); w.load32(8); w.set(src);
    w.i32(16); w.get(n); w.e(OP_I32_ADD); w.call(fns.alloc); w.tee(hdr);
    w.i32(16); w.e(OP_I32_ADD); w.set(dst);
    w.i32(0); w.set(i);
    w.get(n); w.i32(16); w.e(OP_I32_GE_S);
    w.e(OP_IF, BLOCK_VOID);
    w.v128ConstBytes([15, 14, 13, 12, 11, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1, 0]); w.set(vrev16);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.i32(16); w.e(OP_I32_ADD); w.get(n); w.e(OP_I32_LE_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dst); w.get(i); w.e(OP_I32_ADD);
    w.get(src); w.get(n); w.get(i); w.e(OP_I32_SUB); w.i32(16); w.e(OP_I32_SUB, OP_I32_ADD); w.v128Load(0);
    w.get(vrev16); w.i8x16Swizzle();
    w.v128Store(0);
    w.get(i); w.i32(16); w.e(OP_I32_ADD); w.set(i);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.e(OP_END);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.get(n); w.e(OP_I32_LT_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dst); w.get(i); w.e(OP_I32_ADD);
    w.get(src); w.get(n); w.i32(1); w.e(OP_I32_SUB); w.get(i); w.e(OP_I32_SUB, OP_I32_ADD); w.load8u(0);
    w.store8(0);
    w.get(i); w.i32(1); w.e(OP_I32_ADD); w.set(i);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.get(hdr); w.i32(5); w.store32(0);
    w.get(hdr); w.get(n); w.store32(4);
    w.get(hdr); w.get(dst); w.store32(8);
    w.get(hdr); w.i32(2); w.store32(12);
    w.get(hdr); w.i32(LM_TAG); w.e(OP_I32_OR, OP_RETURN);
    w.e(OP_END);
    // TypedBuf (kind == 1)
    w.get(kind); w.i32(1); w.e(OP_I32_NE);
    w.e(OP_IF, BLOCK_VOID); w.i32(0); w.e(OP_RETURN); w.e(OP_END);
    w.get(p); w.load32(4); w.set(n);
    w.get(p); w.load32(12); w.set(ek);
    w.get(p); w.load32(16); w.set(src);
    w.get(ek); w.call(fns.elem_size); w.set(es);
    w.get(ek); w.i32(0); w.get(n); w.call(fns.tbuf_new); w.tee(outH);
    w.i32(LM_PTR_MASK); w.e(OP_I32_AND); w.tee(hdr); w.get(n); w.store32(4);
    w.get(hdr); w.load32(16); w.set(dst);
    w.i32(0); w.set(i);
    w.get(es); w.i32(1); w.e(OP_I32_EQ);
    w.e(OP_IF, BLOCK_VOID);
    w.v128ConstBytes([15, 14, 13, 12, 11, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1, 0]); w.set(vrev16);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.i32(16); w.e(OP_I32_ADD); w.get(n); w.e(OP_I32_LE_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dst); w.get(i); w.e(OP_I32_ADD);
    w.get(src); w.get(n); w.get(i); w.e(OP_I32_SUB); w.i32(16); w.e(OP_I32_SUB, OP_I32_ADD); w.v128Load(0);
    w.get(vrev16); w.i8x16Swizzle(); w.v128Store(0);
    w.get(i); w.i32(16); w.e(OP_I32_ADD); w.set(i);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.get(n); w.e(OP_I32_LT_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dst); w.get(i); w.e(OP_I32_ADD);
    w.get(src); w.get(n); w.i32(1); w.e(OP_I32_SUB); w.get(i); w.e(OP_I32_SUB, OP_I32_ADD); w.load8u(0); w.store8(0);
    w.get(i); w.i32(1); w.e(OP_I32_ADD); w.set(i);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.get(outH); w.e(OP_RETURN);
    w.e(OP_END);
    w.get(es); w.i32(4); w.e(OP_I32_EQ);
    w.e(OP_IF, BLOCK_VOID);
    w.v128ConstBytes([12, 13, 14, 15, 8, 9, 10, 11, 4, 5, 6, 7, 0, 1, 2, 3]); w.set(vrev16);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.i32(4); w.e(OP_I32_ADD); w.get(n); w.e(OP_I32_LE_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dst); w.get(i); w.i32(2); w.e(OP_I32_SHL, OP_I32_ADD);
    w.get(src); w.get(n); w.get(i); w.e(OP_I32_SUB); w.i32(4); w.e(OP_I32_SUB); w.i32(2); w.e(OP_I32_SHL, OP_I32_ADD); w.v128Load(0);
    w.get(vrev16); w.i8x16Swizzle(); w.v128Store(0);
    w.get(i); w.i32(4); w.e(OP_I32_ADD); w.set(i);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.get(n); w.e(OP_I32_LT_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dst); w.get(i); w.i32(2); w.e(OP_I32_SHL, OP_I32_ADD);
    w.get(src); w.get(n); w.i32(1); w.e(OP_I32_SUB); w.get(i); w.e(OP_I32_SUB); w.i32(2); w.e(OP_I32_SHL, OP_I32_ADD); w.load32(0); w.store32(0);
    w.get(i); w.i32(1); w.e(OP_I32_ADD); w.set(i);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.get(outH); w.e(OP_RETURN);
    w.e(OP_END);
    w.get(es); w.i32(8); w.e(OP_I32_EQ);
    w.e(OP_IF, BLOCK_VOID);
    w.v128ConstBytes([8, 9, 10, 11, 12, 13, 14, 15, 0, 1, 2, 3, 4, 5, 6, 7]); w.set(vrev16);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.i32(2); w.e(OP_I32_ADD); w.get(n); w.e(OP_I32_LE_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dst); w.get(i); w.i32(3); w.e(OP_I32_SHL, OP_I32_ADD);
    w.get(src); w.get(n); w.get(i); w.e(OP_I32_SUB); w.i32(2); w.e(OP_I32_SUB); w.i32(3); w.e(OP_I32_SHL, OP_I32_ADD); w.v128Load(0);
    w.get(vrev16); w.i8x16Swizzle(); w.v128Store(0);
    w.get(i); w.i32(2); w.e(OP_I32_ADD); w.set(i);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.get(n); w.e(OP_I32_LT_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dst); w.get(i); w.i32(3); w.e(OP_I32_SHL, OP_I32_ADD);
    w.get(src); w.get(n); w.i32(1); w.e(OP_I32_SUB); w.get(i); w.e(OP_I32_SUB); w.i32(3); w.e(OP_I32_SHL, OP_I32_ADD); w.load64(0); w.store64(0);
    w.get(i); w.i32(1); w.e(OP_I32_ADD); w.set(i);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.get(outH); w.e(OP_RETURN);
    w.e(OP_END);
    // es == 2 (u16/i16)
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.get(n); w.e(OP_I32_LT_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dst); w.get(i); w.i32(1); w.e(OP_I32_SHL, OP_I32_ADD);
    w.get(src); w.get(n); w.i32(1); w.e(OP_I32_SUB); w.get(i); w.e(OP_I32_SUB); w.i32(1); w.e(OP_I32_SHL, OP_I32_ADD); w.load16u(0); w.store16(0);
    w.get(i); w.i32(1); w.e(OP_I32_ADD); w.set(i);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.get(outH);
  });

  // 83. lm_str_parse_dec(h: i32, is_signed: i32) -> i32 (Lemire/Mula 8-digit SWAR i64; -1 fallback, 0=null invalid, else boxed num)
  addFn([VAL_I32, VAL_I32], [VAL_I32], (w) => {
    const p = w.allocI32();
    const len = w.allocI32();
    const dp = w.allocI32();
    const i = w.allocI32();
    const neg = w.allocI32();
    const c = w.allocI32();
    const rem = w.allocI32();
    const acc = w.allocI64();
    const qw = w.allocI64();
    const d = w.allocI64();
    w.get(0); w.i32(LM_TAG); w.e(OP_I32_AND); w.e(OP_I32_EQZ);
    w.e(OP_IF, BLOCK_VOID); w.i32(-1); w.e(OP_RETURN); w.e(OP_END);
    w.get(0); w.i32(LM_PTR_MASK); w.e(OP_I32_AND); w.tee(p); w.load32(0); w.i32(5); w.e(OP_I32_NE);
    w.e(OP_IF, BLOCK_VOID); w.i32(-1); w.e(OP_RETURN); w.e(OP_END);
    w.get(p); w.load32(4); w.tee(len); w.e(OP_I32_EQZ);
    w.e(OP_IF, BLOCK_VOID); w.i32(0); w.e(OP_RETURN); w.e(OP_END);
    w.get(p); w.load32(8); w.set(dp);
    w.i32(0); w.set(i);
    w.i32(0); w.set(neg);
    w.get(1);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dp); w.load8u(0); w.tee(c); w.i32(45); w.e(OP_I32_EQ);
    w.e(OP_IF, BLOCK_VOID); w.i32(1); w.set(neg); w.i32(1); w.set(i);
    w.e(OP_ELSE);
    w.get(c); w.i32(43); w.e(OP_I32_EQ);
    w.e(OP_IF, BLOCK_VOID); w.i32(1); w.set(i); w.e(OP_END);
    w.e(OP_END);
    w.e(OP_END);
    w.get(len); w.get(i); w.e(OP_I32_SUB); w.tee(rem);
    w.i32(0); w.e(OP_I32_LE_S);
    w.e(OP_IF, BLOCK_VOID); w.i32(0); w.e(OP_RETURN); w.e(OP_END);
    w.get(rem); w.i32(15); w.e(OP_I32_GT_S);
    w.e(OP_IF, BLOCK_VOID); w.i32(-1); w.e(OP_RETURN); w.e(OP_END);
    w.i64(0n); w.set(acc);
    // Lemire/Mula 8-digit SWAR when >= 8 digits remain
    w.get(rem); w.i32(8); w.e(OP_I32_GE_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dp); w.get(i); w.e(OP_I32_ADD); w.load64(0); w.tee(qw);
    w.i64(0x3030303030303030n); w.e(OP_I64_SUB); w.tee(d);
    w.i64(0x3939393939393939n); w.get(qw); w.e(OP_I64_SUB, OP_I64_OR);
    w.i64(0x8080808080808080n); w.e(OP_I64_AND, OP_I64_EQZ, OP_I32_EQZ);
    w.e(OP_IF, BLOCK_VOID); w.i32(0); w.e(OP_RETURN); w.e(OP_END);
    w.get(d); w.i64(2561n); w.e(OP_I64_MUL); w.i64(8n); w.e(OP_I64_SHR_U); w.i64(0x00ff00ff00ff00ffn); w.e(OP_I64_AND);
    w.i64(6553601n); w.e(OP_I64_MUL); w.i64(16n); w.e(OP_I64_SHR_U); w.i64(0x0000ffff0000ffffn); w.e(OP_I64_AND);
    w.i64(42949672960001n); w.e(OP_I64_MUL); w.i64(32n); w.e(OP_I64_SHR_U); w.set(acc);
    w.get(i); w.i32(8); w.e(OP_I32_ADD); w.set(i);
    w.e(OP_END);
    // Scalar tail (remaining < 8 digits)
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.get(len); w.e(OP_I32_LT_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dp); w.get(i); w.e(OP_I32_ADD); w.load8u(0); w.i32(48); w.e(OP_I32_SUB); w.tee(c);
    w.i32(10); w.e(OP_I32_GE_U);
    w.e(OP_IF, BLOCK_VOID); w.i32(0); w.e(OP_RETURN); w.e(OP_END);
    w.get(acc); w.i64(10n); w.e(OP_I64_MUL); w.get(c); w.e(OP_I64_EXTEND_I32_U, OP_I64_ADD); w.set(acc);
    w.get(i); w.i32(1); w.e(OP_I32_ADD); w.set(i);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.get(neg);
    w.e(OP_IF, BLOCK_VOID); w.i64(0n); w.get(acc); w.e(OP_I64_SUB); w.set(acc); w.e(OP_END);
    w.get(acc); w.e(OP_F64_CONVERT_I64_S); w.call(imp.box_f64);
  });

  // 84. lm_str_parse_hex(h: i32) -> i32 (-1 fallback, 0=null invalid, else boxed f64; handles optional 0x/0X)
  addFn([VAL_I32], [VAL_I32], (w) => {
    const p = w.allocI32();
    const len = w.allocI32();
    const dp = w.allocI32();
    const i = w.allocI32();
    const rem = w.allocI32();
    const c = w.allocI32();
    const nib = w.allocI32();
    const acc = w.allocI64();
    w.get(0); w.i32(LM_TAG); w.e(OP_I32_AND); w.e(OP_I32_EQZ);
    w.e(OP_IF, BLOCK_VOID); w.i32(-1); w.e(OP_RETURN); w.e(OP_END);
    w.get(0); w.i32(LM_PTR_MASK); w.e(OP_I32_AND); w.tee(p); w.load32(0); w.i32(5); w.e(OP_I32_NE);
    w.e(OP_IF, BLOCK_VOID); w.i32(-1); w.e(OP_RETURN); w.e(OP_END);
    w.get(p); w.load32(4); w.tee(len); w.e(OP_I32_EQZ);
    w.e(OP_IF, BLOCK_VOID); w.i32(0); w.e(OP_RETURN); w.e(OP_END);
    w.get(p); w.load32(8); w.set(dp);
    w.i32(0); w.set(i);
    w.get(len); w.i32(2); w.e(OP_I32_GE_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dp); w.load8u(0); w.i32(48); w.e(OP_I32_EQ);
    w.get(dp); w.load8u(1); w.i32(32); w.e(OP_I32_OR); w.i32(120); w.e(OP_I32_EQ, OP_I32_AND);
    w.e(OP_IF, BLOCK_VOID); w.i32(2); w.set(i); w.e(OP_END);
    w.e(OP_END);
    w.get(len); w.get(i); w.e(OP_I32_SUB); w.tee(rem);
    w.i32(0); w.e(OP_I32_LE_S);
    w.e(OP_IF, BLOCK_VOID); w.i32(0); w.e(OP_RETURN); w.e(OP_END);
    w.get(rem); w.i32(13); w.e(OP_I32_GT_S);
    w.e(OP_IF, BLOCK_VOID); w.i32(-1); w.e(OP_RETURN); w.e(OP_END);
    w.i64(0n); w.set(acc);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.get(len); w.e(OP_I32_LT_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dp); w.get(i); w.e(OP_I32_ADD); w.load8u(0); w.tee(c); w.i32(48); w.e(OP_I32_SUB); w.tee(nib);
    w.i32(10); w.e(OP_I32_GE_U);
    w.e(OP_IF, BLOCK_VOID);
    w.get(c); w.i32(32); w.e(OP_I32_OR); w.i32(97); w.e(OP_I32_SUB); w.tee(nib);
    w.i32(6); w.e(OP_I32_GE_U);
    w.e(OP_IF, BLOCK_VOID); w.i32(0); w.e(OP_RETURN); w.e(OP_END);
    w.get(nib); w.i32(10); w.e(OP_I32_ADD); w.set(nib);
    w.e(OP_END);
    w.get(acc); w.i64(4n); w.e(OP_I64_SHL); w.get(nib); w.e(OP_I64_EXTEND_I32_U, OP_I64_OR); w.set(acc);
    w.get(i); w.i32(1); w.e(OP_I32_ADD); w.set(i);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.get(acc); w.e(OP_F64_CONVERT_I64_U); w.call(imp.box_f64);
  });

  // 85. lm_bytes_write_endian(h: i32, mode: i32, off: i32, val: f64) -> i32
  addFn([VAL_I32, VAL_I32, VAL_I32, VAL_F64], [VAL_I32], (w) => {
    const p = w.allocI32();
    const len = w.allocI32();
    const nb = w.allocI32();
    const dst = w.allocI32();
    const u64 = w.allocI64();
    const i = w.allocI32();
    w.get(0); w.i32(LM_TAG); w.e(OP_I32_AND); w.e(OP_I32_EQZ);
    w.e(OP_IF, BLOCK_VOID); w.i32(1); w.get(0); w.get(1); w.get(2); w.get(3); w.call(imp.lm_host_tbuf_op); w.e(OP_RETURN); w.e(OP_END);
    w.get(1); w.i32(8); w.e(OP_I32_GE_S);
    w.e(OP_IF, BLOCK_VOID); w.get(1); w.i32(8); w.e(OP_I32_SUB); w.set(1); w.e(OP_END);
    w.get(0); w.i32(LM_PTR_MASK); w.e(OP_I32_AND); w.set(p);
    w.get(p); w.load32(4); w.set(len);
    w.get(1); w.i32(1); w.e(OP_I32_LE_S); w.e(OP_IF, BLOCK_VOID); w.i32(2); w.set(nb);
    w.e(OP_ELSE); w.get(1); w.i32(3); w.e(OP_I32_LE_S); w.e(OP_IF, BLOCK_VOID); w.i32(4); w.set(nb);
    w.e(OP_ELSE); w.get(1); w.i32(5); w.e(OP_I32_LE_S); w.e(OP_IF, BLOCK_VOID); w.i32(8); w.set(nb);
    w.e(OP_ELSE); w.i32(3); w.set(nb); w.e(OP_END); w.e(OP_END); w.e(OP_END);
    w.get(2); w.i32(0); w.e(OP_I32_LT_S); w.get(2); w.get(nb); w.e(OP_I32_ADD); w.get(len); w.e(OP_I32_GT_U); w.e(OP_I32_OR);
    w.e(OP_IF, BLOCK_VOID); w.get(0); w.e(OP_RETURN); w.e(OP_END);
    w.get(p); w.load32(16); w.get(2); w.e(OP_I32_ADD); w.set(dst);
    w.get(3); w.e(OP_I64_TRUNC_F64_S); w.set(u64);
    w.get(1); w.i32(0); w.e(OP_I32_EQ);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dst); w.get(u64); w.e(OP_I64_CONST, 8, OP_I64_SHR_U, OP_I32_WRAP_I64); w.store8(0);
    w.get(dst); w.get(u64); w.e(OP_I32_WRAP_I64); w.store8(1);
    w.e(OP_ELSE);
    w.get(1); w.i32(1); w.e(OP_I32_EQ);
    w.e(OP_IF, BLOCK_VOID); w.get(dst); w.get(u64); w.e(OP_I32_WRAP_I64); w.store16(0);
    w.e(OP_ELSE);
    w.get(1); w.i32(6); w.e(OP_I32_EQ);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dst); w.get(u64); w.e(OP_I64_CONST, 16, OP_I64_SHR_U, OP_I32_WRAP_I64); w.store8(0);
    w.get(dst); w.get(u64); w.e(OP_I64_CONST, 8, OP_I64_SHR_U, OP_I32_WRAP_I64); w.store8(1);
    w.get(dst); w.get(u64); w.e(OP_I32_WRAP_I64); w.store8(2);
    w.e(OP_ELSE);
    w.get(1); w.i32(7); w.e(OP_I32_EQ);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dst); w.get(u64); w.e(OP_I32_WRAP_I64); w.store8(0);
    w.get(dst); w.get(u64); w.e(OP_I64_CONST, 8, OP_I64_SHR_U, OP_I32_WRAP_I64); w.store8(1);
    w.get(dst); w.get(u64); w.e(OP_I64_CONST, 16, OP_I64_SHR_U, OP_I32_WRAP_I64); w.store8(2);
    w.e(OP_ELSE);
    w.get(1); w.i32(2); w.e(OP_I32_EQ);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dst); w.get(u64); w.e(OP_I64_CONST, 24, OP_I64_SHR_U, OP_I32_WRAP_I64); w.store8(0);
    w.get(dst); w.get(u64); w.e(OP_I64_CONST, 16, OP_I64_SHR_U, OP_I32_WRAP_I64); w.store8(1);
    w.get(dst); w.get(u64); w.e(OP_I64_CONST, 8, OP_I64_SHR_U, OP_I32_WRAP_I64); w.store8(2);
    w.get(dst); w.get(u64); w.e(OP_I32_WRAP_I64); w.store8(3);
    w.e(OP_ELSE);
    w.get(1); w.i32(3); w.e(OP_I32_EQ);
    w.e(OP_IF, BLOCK_VOID); w.get(dst); w.get(u64); w.e(OP_I32_WRAP_I64); w.store32(0);
    w.e(OP_ELSE);
    w.get(1); w.i32(5); w.e(OP_I32_EQ);
    w.e(OP_IF, BLOCK_VOID); w.get(dst); w.get(u64); w.store64(0);
    w.e(OP_ELSE);
    w.i32(0); w.set(i);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.i32(8); w.e(OP_I32_LT_S);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dst); w.get(i); w.e(OP_I32_ADD);
    w.get(u64); w.i32(7); w.get(i); w.e(OP_I32_SUB); w.i32(3); w.e(OP_I32_SHL); w.e(OP_I64_EXTEND_I32_U, OP_I64_SHR_U, OP_I32_WRAP_I64);
    w.store8(0);
    w.get(i); w.i32(1); w.e(OP_I32_ADD); w.set(i);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.e(OP_END); w.e(OP_END); w.e(OP_END); w.e(OP_END); w.e(OP_END); w.e(OP_END); w.e(OP_END);
    w.get(0);
  });

  // 86. lm_bytes_align(h: i32, align: i32, pad: i32) -> i32
  addFn([VAL_I32, VAL_I32, VAL_I32], [VAL_I32], (w) => {
    const p = w.allocI32();
    const len = w.allocI32();
    const rem = w.allocI32();
    const need = w.allocI32();
    const dst = w.allocI32();
    const i = w.allocI32();
    w.get(0); w.i32(LM_TAG); w.e(OP_I32_AND); w.e(OP_I32_EQZ);
    w.e(OP_IF, BLOCK_VOID); w.i32(2); w.get(0); w.get(1); w.get(2); w.f64(0); w.call(imp.lm_host_tbuf_op); w.e(OP_RETURN); w.e(OP_END);
    w.get(1); w.i32(1); w.e(OP_I32_LE_S);
    w.e(OP_IF, BLOCK_VOID); w.get(0); w.e(OP_RETURN); w.e(OP_END);
    w.get(0); w.i32(LM_PTR_MASK); w.e(OP_I32_AND); w.set(p);
    w.get(p); w.load32(4); w.tee(len); w.get(1); w.e(OP_I32_REM_U); w.tee(rem);
    w.e(OP_I32_EQZ); w.e(OP_IF, BLOCK_VOID); w.get(0); w.e(OP_RETURN); w.e(OP_END);
    w.get(1); w.get(rem); w.e(OP_I32_SUB); w.set(need);
    w.get(p); w.get(len); w.get(need); w.e(OP_I32_ADD); w.call(fns.tbuf_grow);
    w.get(p); w.load32(16); w.get(len); w.e(OP_I32_ADD); w.set(dst);
    w.i32(0); w.set(i);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.get(need); w.e(OP_I32_LT_U);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dst); w.get(i); w.e(OP_I32_ADD); w.get(2); w.store8(0);
    w.get(i); w.i32(1); w.e(OP_I32_ADD); w.set(i);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.get(p); w.get(len); w.get(need); w.e(OP_I32_ADD); w.store32(4);
    w.get(0);
  });

  // 87. lm_bytes_utf8_at(h: i32, off: i32) -> i32
  addFn([VAL_I32, VAL_I32], [VAL_I32], (w) => {
    const p = w.allocI32();
    const len = w.allocI32();
    const dp = w.allocI32();
    const b0 = w.allocI32();
    const b1 = w.allocI32();
    const b2 = w.allocI32();
    const b3 = w.allocI32();
    const cp = w.allocI32();
    w.get(0); w.i32(LM_TAG); w.e(OP_I32_AND); w.e(OP_I32_EQZ);
    w.e(OP_IF, BLOCK_VOID); w.i32(3); w.get(0); w.get(1); w.i32(0); w.f64(0); w.call(imp.lm_host_tbuf_op); w.e(OP_RETURN); w.e(OP_END);
    w.get(0); w.i32(LM_PTR_MASK); w.e(OP_I32_AND); w.set(p);
    w.get(p); w.load32(4); w.set(len);
    w.get(1); w.i32(0); w.e(OP_I32_LT_S); w.get(1); w.get(len); w.e(OP_I32_GE_U); w.e(OP_I32_OR);
    w.e(OP_IF, BLOCK_VOID); w.i32(-1); w.e(OP_RETURN); w.e(OP_END);
    w.get(p); w.load32(0); w.i32(5); w.e(OP_I32_EQ);
    w.e(OP_IF, BLOCK_VOID); w.get(p); w.load32(8); w.set(dp);
    w.e(OP_ELSE); w.get(p); w.load32(16); w.set(dp); w.e(OP_END);
    w.get(dp); w.get(1); w.e(OP_I32_ADD); w.load8u(0); w.tee(b0);
    w.i32(0x80); w.e(OP_I32_LT_U);
    w.e(OP_IF, BLOCK_VOID); w.get(b0); w.e(OP_RETURN); w.e(OP_END);
    // 2-byte
    w.get(b0); w.i32(0xe0); w.e(OP_I32_AND); w.i32(0xc0); w.e(OP_I32_EQ);
    w.get(1); w.i32(1); w.e(OP_I32_ADD); w.get(len); w.e(OP_I32_LT_U); w.e(OP_I32_AND);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dp); w.get(1); w.e(OP_I32_ADD); w.load8u(1); w.tee(b1); w.i32(0xc0); w.e(OP_I32_AND); w.i32(0x80); w.e(OP_I32_EQ);
    w.e(OP_IF, BLOCK_VOID);
    w.get(b0); w.i32(0x1f); w.e(OP_I32_AND); w.i32(6); w.e(OP_I32_SHL);
    w.get(b1); w.i32(0x3f); w.e(OP_I32_AND); w.e(OP_I32_OR); w.tee(cp);
    w.i32(0x80); w.e(OP_I32_GE_U);
    w.e(OP_IF, BLOCK_VOID); w.get(cp); w.e(OP_RETURN); w.e(OP_END);
    w.e(OP_END);
    w.e(OP_END);
    // 3-byte
    w.get(b0); w.i32(0xf0); w.e(OP_I32_AND); w.i32(0xe0); w.e(OP_I32_EQ);
    w.get(1); w.i32(2); w.e(OP_I32_ADD); w.get(len); w.e(OP_I32_LT_U); w.e(OP_I32_AND);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dp); w.get(1); w.e(OP_I32_ADD); w.load8u(1); w.tee(b1); w.i32(0xc0); w.e(OP_I32_AND); w.i32(0x80); w.e(OP_I32_EQ);
    w.get(dp); w.get(1); w.e(OP_I32_ADD); w.load8u(2); w.tee(b2); w.i32(0xc0); w.e(OP_I32_AND); w.i32(0x80); w.e(OP_I32_EQ); w.e(OP_I32_AND);
    w.e(OP_IF, BLOCK_VOID);
    w.get(b0); w.i32(0x0f); w.e(OP_I32_AND); w.i32(12); w.e(OP_I32_SHL);
    w.get(b1); w.i32(0x3f); w.e(OP_I32_AND); w.i32(6); w.e(OP_I32_SHL); w.e(OP_I32_OR);
    w.get(b2); w.i32(0x3f); w.e(OP_I32_AND); w.e(OP_I32_OR); w.tee(cp);
    w.i32(0x800); w.e(OP_I32_GE_U);
    w.get(cp); w.i32(0xd800); w.e(OP_I32_LT_U); w.get(cp); w.i32(0xdfff); w.e(OP_I32_GT_U); w.e(OP_I32_OR); w.e(OP_I32_AND);
    w.e(OP_IF, BLOCK_VOID); w.get(cp); w.e(OP_RETURN); w.e(OP_END);
    w.e(OP_END);
    w.e(OP_END);
    // 4-byte
    w.get(b0); w.i32(0xf8); w.e(OP_I32_AND); w.i32(0xf0); w.e(OP_I32_EQ);
    w.get(1); w.i32(3); w.e(OP_I32_ADD); w.get(len); w.e(OP_I32_LT_U); w.e(OP_I32_AND);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dp); w.get(1); w.e(OP_I32_ADD); w.load8u(1); w.tee(b1); w.i32(0xc0); w.e(OP_I32_AND); w.i32(0x80); w.e(OP_I32_EQ);
    w.get(dp); w.get(1); w.e(OP_I32_ADD); w.load8u(2); w.tee(b2); w.i32(0xc0); w.e(OP_I32_AND); w.i32(0x80); w.e(OP_I32_EQ); w.e(OP_I32_AND);
    w.get(dp); w.get(1); w.e(OP_I32_ADD); w.load8u(3); w.tee(b3); w.i32(0xc0); w.e(OP_I32_AND); w.i32(0x80); w.e(OP_I32_EQ); w.e(OP_I32_AND);
    w.e(OP_IF, BLOCK_VOID);
    w.get(b0); w.i32(0x07); w.e(OP_I32_AND); w.i32(18); w.e(OP_I32_SHL);
    w.get(b1); w.i32(0x3f); w.e(OP_I32_AND); w.i32(12); w.e(OP_I32_SHL); w.e(OP_I32_OR);
    w.get(b2); w.i32(0x3f); w.e(OP_I32_AND); w.i32(6); w.e(OP_I32_SHL); w.e(OP_I32_OR);
    w.get(b3); w.i32(0x3f); w.e(OP_I32_AND); w.e(OP_I32_OR); w.tee(cp);
    w.i32(0x10000); w.e(OP_I32_GE_U); w.get(cp); w.i32(0x10ffff); w.e(OP_I32_LE_U); w.e(OP_I32_AND);
    w.e(OP_IF, BLOCK_VOID); w.get(cp); w.e(OP_RETURN); w.e(OP_END);
    w.e(OP_END);
    w.e(OP_END);
    w.i32(0xfffd);
  });

  // 88. lm_bytes_utf8_len(h: i32, off: i32) -> i32
  addFn([VAL_I32, VAL_I32], [VAL_I32], (w) => {
    const p = w.allocI32();
    const len = w.allocI32();
    const dp = w.allocI32();
    const b0 = w.allocI32();
    const b1 = w.allocI32();
    const b2 = w.allocI32();
    const b3 = w.allocI32();
    const cp = w.allocI32();
    w.get(0); w.i32(LM_TAG); w.e(OP_I32_AND); w.e(OP_I32_EQZ);
    w.e(OP_IF, BLOCK_VOID); w.i32(4); w.get(0); w.get(1); w.i32(0); w.f64(0); w.call(imp.lm_host_tbuf_op); w.e(OP_RETURN); w.e(OP_END);
    w.get(0); w.i32(LM_PTR_MASK); w.e(OP_I32_AND); w.set(p);
    w.get(p); w.load32(4); w.set(len);
    w.get(1); w.i32(0); w.e(OP_I32_LT_S); w.get(1); w.get(len); w.e(OP_I32_GE_U); w.e(OP_I32_OR);
    w.e(OP_IF, BLOCK_VOID); w.i32(0); w.e(OP_RETURN); w.e(OP_END);
    w.get(p); w.load32(0); w.i32(5); w.e(OP_I32_EQ);
    w.e(OP_IF, BLOCK_VOID); w.get(p); w.load32(8); w.set(dp);
    w.e(OP_ELSE); w.get(p); w.load32(16); w.set(dp); w.e(OP_END);
    w.get(dp); w.get(1); w.e(OP_I32_ADD); w.load8u(0); w.tee(b0);
    w.i32(0x80); w.e(OP_I32_LT_U);
    w.e(OP_IF, BLOCK_VOID); w.i32(1); w.e(OP_RETURN); w.e(OP_END);
    w.get(b0); w.i32(0xe0); w.e(OP_I32_AND); w.i32(0xc0); w.e(OP_I32_EQ);
    w.get(1); w.i32(1); w.e(OP_I32_ADD); w.get(len); w.e(OP_I32_LT_U); w.e(OP_I32_AND);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dp); w.get(1); w.e(OP_I32_ADD); w.load8u(1); w.tee(b1); w.i32(0xc0); w.e(OP_I32_AND); w.i32(0x80); w.e(OP_I32_EQ);
    w.e(OP_IF, BLOCK_VOID);
    w.get(b0); w.i32(0x1f); w.e(OP_I32_AND); w.i32(6); w.e(OP_I32_SHL);
    w.get(b1); w.i32(0x3f); w.e(OP_I32_AND); w.e(OP_I32_OR); w.i32(0x80); w.e(OP_I32_GE_U);
    w.e(OP_IF, BLOCK_VOID); w.i32(2); w.e(OP_RETURN); w.e(OP_END);
    w.e(OP_END);
    w.e(OP_END);
    w.get(b0); w.i32(0xf0); w.e(OP_I32_AND); w.i32(0xe0); w.e(OP_I32_EQ);
    w.get(1); w.i32(2); w.e(OP_I32_ADD); w.get(len); w.e(OP_I32_LT_U); w.e(OP_I32_AND);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dp); w.get(1); w.e(OP_I32_ADD); w.load8u(1); w.tee(b1); w.i32(0xc0); w.e(OP_I32_AND); w.i32(0x80); w.e(OP_I32_EQ);
    w.get(dp); w.get(1); w.e(OP_I32_ADD); w.load8u(2); w.tee(b2); w.i32(0xc0); w.e(OP_I32_AND); w.i32(0x80); w.e(OP_I32_EQ); w.e(OP_I32_AND);
    w.e(OP_IF, BLOCK_VOID);
    w.get(b0); w.i32(0x0f); w.e(OP_I32_AND); w.i32(12); w.e(OP_I32_SHL);
    w.get(b1); w.i32(0x3f); w.e(OP_I32_AND); w.i32(6); w.e(OP_I32_SHL); w.e(OP_I32_OR);
    w.get(b2); w.i32(0x3f); w.e(OP_I32_AND); w.e(OP_I32_OR); w.tee(cp);
    w.i32(0x800); w.e(OP_I32_GE_U);
    w.get(cp); w.i32(0xd800); w.e(OP_I32_LT_U); w.get(cp); w.i32(0xdfff); w.e(OP_I32_GT_U); w.e(OP_I32_OR); w.e(OP_I32_AND);
    w.e(OP_IF, BLOCK_VOID); w.i32(3); w.e(OP_RETURN); w.e(OP_END);
    w.e(OP_END);
    w.e(OP_END);
    w.get(b0); w.i32(0xf8); w.e(OP_I32_AND); w.i32(0xf0); w.e(OP_I32_EQ);
    w.get(1); w.i32(3); w.e(OP_I32_ADD); w.get(len); w.e(OP_I32_LT_U); w.e(OP_I32_AND);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dp); w.get(1); w.e(OP_I32_ADD); w.load8u(1); w.tee(b1); w.i32(0xc0); w.e(OP_I32_AND); w.i32(0x80); w.e(OP_I32_EQ);
    w.get(dp); w.get(1); w.e(OP_I32_ADD); w.load8u(2); w.tee(b2); w.i32(0xc0); w.e(OP_I32_AND); w.i32(0x80); w.e(OP_I32_EQ); w.e(OP_I32_AND);
    w.get(dp); w.get(1); w.e(OP_I32_ADD); w.load8u(3); w.tee(b3); w.i32(0xc0); w.e(OP_I32_AND); w.i32(0x80); w.e(OP_I32_EQ); w.e(OP_I32_AND);
    w.e(OP_IF, BLOCK_VOID);
    w.get(b0); w.i32(0x07); w.e(OP_I32_AND); w.i32(18); w.e(OP_I32_SHL);
    w.get(b1); w.i32(0x3f); w.e(OP_I32_AND); w.i32(12); w.e(OP_I32_SHL); w.e(OP_I32_OR);
    w.get(b2); w.i32(0x3f); w.e(OP_I32_AND); w.i32(6); w.e(OP_I32_SHL); w.e(OP_I32_OR);
    w.get(b3); w.i32(0x3f); w.e(OP_I32_AND); w.e(OP_I32_OR); w.tee(cp);
    w.i32(0x10000); w.e(OP_I32_GE_U); w.get(cp); w.i32(0x10ffff); w.e(OP_I32_LE_U); w.e(OP_I32_AND);
    w.e(OP_IF, BLOCK_VOID); w.i32(4); w.e(OP_RETURN); w.e(OP_END);
    w.e(OP_END);
    w.e(OP_END);
    w.i32(1);
  });

  // 89. lm_tbuf_resize(h: i32, newLen: i32) -> i32
  addFn([VAL_I32, VAL_I32], [VAL_I32], (w) => {
    const p = w.allocI32();
    const oldLen = w.allocI32();
    const esz = w.allocI32();
    const startByte = w.allocI32();
    const endByte = w.allocI32();
    const dp = w.allocI32();
    const i = w.allocI32();
    w.get(0); w.i32(LM_TAG); w.e(OP_I32_AND); w.e(OP_I32_EQZ);
    w.e(OP_IF, BLOCK_VOID); w.i32(5); w.get(0); w.get(1); w.i32(0); w.f64(0); w.call(imp.lm_host_tbuf_op); w.e(OP_RETURN); w.e(OP_END);
    w.get(1); w.i32(0); w.e(OP_I32_LT_S); w.e(OP_IF, BLOCK_VOID); w.i32(0); w.set(1); w.e(OP_END);
    w.get(0); w.i32(LM_PTR_MASK); w.e(OP_I32_AND); w.set(p);
    w.get(p); w.load32(4); w.set(oldLen);
    w.get(1); w.get(oldLen); w.e(OP_I32_GT_U);
    w.e(OP_IF, BLOCK_VOID);
    w.get(p); w.get(1); w.call(fns.tbuf_grow);
    w.get(p); w.load32(12); w.call(fns.elem_size); w.set(esz);
    w.get(p); w.load32(16); w.set(dp);
    w.get(oldLen); w.get(esz); w.e(OP_I32_MUL); w.set(startByte);
    w.get(1); w.get(esz); w.e(OP_I32_MUL); w.set(endByte);
    w.get(startByte); w.set(i);
    w.e(OP_LOOP, BLOCK_VOID);
    w.get(i); w.get(endByte); w.e(OP_I32_LT_U);
    w.e(OP_IF, BLOCK_VOID);
    w.get(dp); w.get(i); w.e(OP_I32_ADD); w.i32(0); w.store8(0);
    w.get(i); w.i32(1); w.e(OP_I32_ADD); w.set(i);
    w.e(OP_BR, 1);
    w.e(OP_END);
    w.e(OP_END);
    w.e(OP_END);
    w.get(p); w.get(1); w.store32(4);
    w.get(0);
  });

  return { fns, typeIds, bodies };
}
