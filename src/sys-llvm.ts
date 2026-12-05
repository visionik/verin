/**
 * #49 Phase 1: Quarantined Native `sys.ffi` / `sys.mem` LLVM Emitter.
 *
 * Emits zero-overhead native LLVM IR for:
 *   - `struct(c)` / `struct(c, packed)` / `struct(c, align: N)` layouts & field access
 *   - `extern "C"` calls with automatic x86-64 SysV & ARM64 AAPCS64 struct lowering (`src/c-abi.ts`)
 *   - `var` out-parameters on `extern "C"` calls
 *   - `export "C" fn` machineless (`no-%m`) callbacks & C entrypoints (`FnPtr[...]`)
 *   - `c"..."` `.rodata` NUL-terminated static strings + `sys.ffi.cstr.*` / `str.read` / `bytes.read` / `errno`
 *   - `sys.mem.*` (`alloc`, `free`, `map`, `unmap`, `view`, `copy`, `fill`, `zero`, `ptr`)
 *   - `MemView` (`.len`, `.ptr`, `[lo..hi]`, `.as.*`, `.write.*`, `.volatile.read.*`, `.volatile.write.*`)
 *   - `Ptr[T]` / `PtrMut[T]` (`.read()`, `.write(v)`, `.volatile.read()`, `.volatile.write(v)`, `.offset(n)`, `.addr()`, `null` compares)
 *   - Exact unboxed 64-bit `i64`/`u64`/`isize`/`usize` arithmetic & comparisons (zero 53-bit `f64` truncation)
 */
import type { Expr, ExternFnDecl, FnDecl, Stmt, StructDecl } from "./ast.ts";
import type { CheckedProgram } from "./checker.ts";
import {
  computeCStructLayout,
  getCTypeInfo,
  isCPointerType,
  isCScalarType,
  isSysThreadHandleType,
  lowerCParam,
  lowerCReturn,
  parseAtomicType,
  parseCFixedArrayType,
  scalarCParamLlvmType,
  unwrapCPointerPointee,
  type CAbiArch,
  type CFieldLayout,
  type CParamLowering,
  type CReturnLowering,
  type CStructLayout,
} from "./c-abi.ts";

export const VERIN_SYS_NULL_VAL = "18444492273895866368"; // VERIN_NULL
export const VERIN_SYS_TRUE_VAL = "18444773748872577025"; // VERIN_TRUE
export const VERIN_SYS_FALSE_VAL = "18444773748872577024"; // VERIN_FALSE

const BUILTIN_LLVM_DECL_SYMS = new Set(["free", "memcmp", "malloc", "calloc", "realloc", "memcpy", "memset"]);

export interface SysLlvmContext {
  enabled: boolean;
  hasSysFfi: boolean;
  hasSysMem: boolean;
  hasSysThread: boolean;
  arch: CAbiArch;
  cStructs: Map<string, StructDecl>;
  cLayouts: Map<string, CStructLayout>;
  externFns: Map<string, ExternFnDecl>;
  exportCFns: Map<string, FnDecl>;
  /** True when module needs `@llvm.memcpy.p0.p0.i64` declaration. */
  needsMemcpy: boolean;
  /** Auto-generated `ptr (ptr)` trampolines for `sys.thread.spawn(export_c_fn, arg)`. */
  threadTrampolines: Map<string, string>;
}

export function buildSysLlvmContext(checked: CheckedProgram, arch: CAbiArch): SysLlvmContext {
  const caps = new Set(checked.manifest.capabilities ?? []);
  const hasSysFfi = caps.has("sys.ffi");
  const hasSysMem = caps.has("sys.mem");
  const hasSysThread = caps.has("sys.thread");
  const cStructs = new Map<string, StructDecl>();
  const cLayouts = new Map<string, CStructLayout>();
  for (const st of checked.program.structs ?? []) {
    if (st.cLayout) cStructs.set(st.name, st);
  }
  for (const name of cStructs.keys()) {
    cLayouts.set(name, computeCStructLayout(name, cStructs, cLayouts));
  }
  const externFns = new Map<string, ExternFnDecl>();
  for (const ef of checked.program.externFns ?? []) {
    externFns.set(ef.name, ef);
  }
  const exportCFns = new Map<string, FnDecl>();
  for (const fn of checked.program.fns) {
    if (fn.exportAbi === "C") exportCFns.set(fn.name, fn);
  }
  const enabled =
    hasSysFfi || hasSysMem || hasSysThread || cStructs.size > 0 || externFns.size > 0 || exportCFns.size > 0;
  return {
    enabled,
    hasSysFfi,
    hasSysMem,
    hasSysThread,
    arch,
    cStructs,
    cLayouts,
    externFns,
    exportCFns,
    needsMemcpy: enabled,
    threadTrampolines: new Map(),
  };
}

export function emitSysModuleHeader(ctx: SysLlvmContext): { typeDefs: string[]; decls: string[] } {
  if (!ctx.enabled) return { typeDefs: [], decls: [] };
  const typeDefs: string[] = [];
  const decls: string[] = [];
  typeDefs.push(`%VerinMemView = type { ptr, i64 }`);
  for (const layout of ctx.cLayouts.values()) {
    typeDefs.push(`${layout.llvmTypeName} = type ${layout.llvmStructBody}`);
  }
  if (ctx.needsMemcpy) {
    decls.push(`declare void @llvm.memcpy.p0.p0.i64(ptr noalias nocapture writeonly, ptr noalias nocapture readonly, i64, i1 immarg)`);
  }
  if (ctx.hasSysFfi || ctx.hasSysMem || ctx.hasSysThread) {
    decls.push(
      `declare ptr @verin_sys_cstr_with_prep(ptr, i64, ptr, i32, ptr)`,
      `declare ptr @verin_sys_cstr_alloc(ptr, i64)`,
      `declare void @verin_sys_cstr_free(ptr)`,
      `declare i64 @verin_sys_cstr_read(ptr, ptr, i64)`,
      `declare i64 @verin_sys_str_read(ptr, ptr, i64)`,
      `declare i64 @verin_sys_bytes_read(ptr, ptr, i64)`,
      `declare i32 @verin_sys_errno()`,
      `declare ptr @verin_sys_mem_alloc(i64, i64)`,
      `declare void @verin_sys_mem_free(ptr)`,
      `declare ptr @verin_sys_mem_map(i64, i32, i32)`,
      `declare i32 @verin_sys_mem_unmap(ptr, i64)`,
    );
  }
  if (ctx.hasSysThread) {
    decls.push(
      `declare ptr @verin_sys_thread_spawn(ptr, ptr)`,
      `declare i64 @verin_sys_thread_join(ptr)`,
      `declare i32 @verin_sys_thread_detach(ptr)`,
      `declare i32 @verin_sys_thread_pin(ptr, i32)`,
      `declare i32 @verin_sys_thread_set_name(ptr, ptr)`,
      `declare i64 @verin_sys_thread_id()`,
      `declare void @verin_sys_thread_sleep_ms(i64)`,
      `declare void @verin_sys_thread_yield()`,
      `declare ptr @verin_sys_mutex_new()`,
      `declare void @verin_sys_mutex_free(ptr)`,
      `declare void @verin_sys_mutex_lock(ptr)`,
      `declare void @verin_sys_mutex_unlock(ptr)`,
      `declare i32 @verin_sys_mutex_try_lock(ptr)`,
      `declare ptr @verin_sys_cond_new()`,
      `declare void @verin_sys_cond_free(ptr)`,
      `declare i32 @verin_sys_cond_wait(ptr, ptr, i64)`,
      `declare void @verin_sys_cond_notify_one(ptr)`,
      `declare void @verin_sys_cond_notify_all(ptr)`,
    );
  }
  const declaredExternSyms = new Set<string>(BUILTIN_LLVM_DECL_SYMS);
  for (const ef of ctx.externFns.values()) {
    if (declaredExternSyms.has(ef.symbol)) continue;
    declaredExternSyms.add(ef.symbol);
    const sig = formatCFunctionDecl(ef.symbol, ef.params, ef.returnType, ef.variadic, ctx);
    decls.push(`declare ${sig}`);
  }
  return { typeDefs, decls };
}

export function formatCFunctionDecl(
  symbol: string,
  params: Array<{ name: string; typeName?: string; mutable?: boolean }>,
  returnType: string | undefined,
  variadic: boolean | undefined,
  ctx: SysLlvmContext,
  namedParams?: string[],
): string {
  const retLow = lowerCReturn(returnType, ctx.cStructs, ctx.arch, ctx.cLayouts);
  const llParams: string[] = [];
  if (retLow.kind === "sret") {
    const sretName = namedParams ? ` %__sret` : "";
    llParams.push(`ptr sret(${retLow.llvmStructType}) align ${retLow.align}${sretName}`);
  }
  for (let i = 0; i < params.length; i++) {
    const p = params[i]!;
    if (p.mutable) {
      llParams.push(namedParams ? `ptr %carg_${i}` : "ptr");
      continue;
    }
    const tn = (p.typeName ?? "i64").trim();
    const pLow = lowerCParam(tn, ctx.cStructs, ctx.arch, ctx.cLayouts);
    if (pLow.kind === "byval") {
      llParams.push(
        namedParams
          ? `ptr byval(${pLow.llvmStructType}) align ${pLow.align} %carg_${i}`
          : `ptr byval(${pLow.llvmStructType}) align ${pLow.align}`,
      );
    } else if (pLow.kind === "indirect") {
      llParams.push(namedParams ? `ptr %carg_${i}` : "ptr");
    } else if (pLow.llvmTypes.length === 1) {
      llParams.push(namedParams ? `${pLow.llvmTypes[0]} %carg_${i}` : pLow.llvmTypes[0]!);
    } else {
      for (let j = 0; j < pLow.llvmTypes.length; j++) {
        llParams.push(namedParams ? `${pLow.llvmTypes[j]} %carg_${i}_${j}` : pLow.llvmTypes[j]!);
      }
    }
  }
  if (variadic) llParams.push("...");
  const retTy = retLow.kind === "direct" ? retLow.llvmType : "void";
  return `${retTy} @${symbol}(${llParams.join(", ")})`;
}

/** Parses exact 64-bit signed decimal string for an integer AST literal (avoiding JS 53-bit float truncation). */
export function parseExactInt64Literal(e: Expr): string | null {
  if (e.kind === "int") {
    if (e.raw) {
      try {
        const clean = e.raw.replace(/_/g, "");
        const bi = BigInt(clean);
        const signed = BigInt.asIntN(64, bi);
        return signed.toString();
      } catch {
        // fall through
      }
    }
    return String(Math.trunc(e.value));
  }
  if (e.kind === "unary" && e.op === "-" && e.expr.kind === "int") {
    const pos = parseExactInt64Literal(e.expr);
    if (pos !== null) {
      try {
        return BigInt.asIntN(64, -BigInt(pos)).toString();
      } catch {
        return String(-Math.trunc(e.expr.value));
      }
    }
  }
  return null;
}

export interface LlvmSysHost {
  emit(line: string): void;
  emitTerm(line: string): void;
  label(name: string): void;
  fresh(prefix: string): string;
  freshLabel(prefix: string): string;
  allocaSlot(llTy: string, prefix: string, align?: number): string;
  internString(s: string): { sym: string; byteLen: number };
  emitExpr(e: Expr): string;
  emitNumExpr(e: Expr): string;
  emitI32Expr(e: Expr): string;
  emitI64Expr(e: Expr): string;
  emitBoolExpr(e: Expr): string;
  emitBoxBool(bReg: string): string;
  emitStmt(st: Stmt): void;
  getLocalSlot(name: string): { ptr: string; ty: "f64" | "u32" | "i64" | "i1" | "val" | "sval"; structName?: string } | undefined;
  setLocalSlot(name: string, slot: { ptr: string; ty: "f64" | "u32" | "i64" | "i1" | "val" | "sval"; structName?: string }): void;
  isTerminated(): boolean;
  emitDefers(): void;
  /** True inside `export "C" fn` where there is no `%m` parameter. */
  isMachineless: boolean;
}

interface EndianSpec {
  llTy: string;
  bytes: number;
  signed: boolean;
  bigEndian: boolean;
  isFloat: boolean;
}

const ENDIAN_SPECS: Record<string, EndianSpec> = {
  u8: { llTy: "i8", bytes: 1, signed: false, bigEndian: false, isFloat: false },
  i8: { llTy: "i8", bytes: 1, signed: true, bigEndian: false, isFloat: false },
  u16le: { llTy: "i16", bytes: 2, signed: false, bigEndian: false, isFloat: false },
  u16be: { llTy: "i16", bytes: 2, signed: false, bigEndian: true, isFloat: false },
  i16le: { llTy: "i16", bytes: 2, signed: true, bigEndian: false, isFloat: false },
  i16be: { llTy: "i16", bytes: 2, signed: true, bigEndian: true, isFloat: false },
  u32le: { llTy: "i32", bytes: 4, signed: false, bigEndian: false, isFloat: false },
  u32be: { llTy: "i32", bytes: 4, signed: false, bigEndian: true, isFloat: false },
  i32le: { llTy: "i32", bytes: 4, signed: true, bigEndian: false, isFloat: false },
  i32be: { llTy: "i32", bytes: 4, signed: true, bigEndian: true, isFloat: false },
  u64le: { llTy: "i64", bytes: 8, signed: false, bigEndian: false, isFloat: false },
  u64be: { llTy: "i64", bytes: 8, signed: false, bigEndian: true, isFloat: false },
  i64le: { llTy: "i64", bytes: 8, signed: true, bigEndian: false, isFloat: false },
  i64be: { llTy: "i64", bytes: 8, signed: true, bigEndian: true, isFloat: false },
  f32le: { llTy: "float", bytes: 4, signed: true, bigEndian: false, isFloat: true },
  f32be: { llTy: "float", bytes: 4, signed: true, bigEndian: true, isFloat: true },
  f64le: { llTy: "double", bytes: 8, signed: true, bigEndian: false, isFloat: true },
  f64be: { llTy: "double", bytes: 8, signed: true, bigEndian: true, isFloat: true },
};

const VOLATILE_SPECS: Record<string, { llTy: string; bytes: number; signed: boolean }> = {
  u8: { llTy: "i8", bytes: 1, signed: false },
  i8: { llTy: "i8", bytes: 1, signed: true },
  u16: { llTy: "i16", bytes: 2, signed: false },
  i16: { llTy: "i16", bytes: 2, signed: true },
  u32: { llTy: "i32", bytes: 4, signed: false },
  i32: { llTy: "i32", bytes: 4, signed: true },
  u64: { llTy: "i64", bytes: 8, signed: false },
  i64: { llTy: "i64", bytes: 8, signed: true },
};

const INT64_TYPE_NAMES = new Set(["i64", "u64", "isize", "usize"]);
const UNSIGNED_INT_TYPES = new Set(["u8", "u16", "u32", "u64", "usize"]);

function dottedPath(e: Expr): string[] | null {
  if (e.kind === "ident") return [e.name];
  if (e.kind === "prop") {
    const p = dottedPath(e.object);
    return p ? [...p, e.prop] : null;
  }
  return null;
}

export class LlvmSysEmitter {
  readonly ctx: SysLlvmContext;
  private readonly h: LlvmSysHost;
  ptrSlots = new Map<string, { ptr: string; pointee?: string }>();
  memViewSlots = new Map<string, string>();
  cStructSlots = new Map<string, { ptr: string; layout: CStructLayout }>();
  i64Slots = new Map<string, { ptr: string; unsigned: boolean }>();
  atomicSlots = new Map<string, { ptr: string; elemType: string }>();
  /** When inside `export "C" fn`, stores return lowering info so `return <expr>` lowers directly to C ABI. */
  exportCReturn?: { returnType?: string; retLow: CReturnLowering; sretPtr?: string };

  constructor(ctx: SysLlvmContext, host: LlvmSysHost) {
    this.ctx = ctx;
    this.h = host;
  }

  hasPtrLocal(name: string): boolean { return this.ptrSlots.has(name); }
  hasMemViewLocal(name: string): boolean { return this.memViewSlots.has(name); }
  hasCStructLocal(name: string): boolean { return this.cStructSlots.has(name); }
  hasI64Local(name: string): boolean { return this.i64Slots.has(name); }

  isNativeSysExpr(e: Expr): boolean {
    if (!this.ctx.enabled) return false;
    return (
      this.isPtrExpr(e) ||
      this.isMemViewExpr(e) ||
      this.getCStructExprType(e) !== null ||
      this.getAtomicElemType(e) !== null ||
      this.isI64SysExpr(e)
    );
  }

  /** Returns `struct(c)` name if `e` is either a by-value `struct(c)` OR a `Ptr[S]`/`PtrMut[S]` to one. */
  getCStructDerefType(e: Expr): string | null {
    const direct = this.getCStructExprType(e);
    if (direct) return direct;
    if (this.isPtrExpr(e)) {
      const pt = this.getPtrPointee(e);
      if (pt && this.ctx.cLayouts.has(pt)) return pt;
    }
    return null;
  }

  /** Returns scalar element type `T` if `e` designates an `Atomic[T]` storage location (local, struct field, or Ptr[Atomic[T]]). */
  getAtomicElemType(e: Expr): string | null {
    if (!this.ctx.enabled) return null;
    if (e.kind === "ident") return this.atomicSlots.get(e.name)?.elemType ?? null;
    if (e.kind === "prop") {
      const cs = this.getCStructDerefType(e.object);
      if (cs) {
        const fld = this.ctx.cLayouts.get(cs)?.fields.find((f) => f.name === e.prop);
        if (fld) return parseAtomicType(fld.typeName);
      }
    }
    if (e.kind === "call") {
      const dp = dottedPath(e.callee);
      if (dp && dp.length === 4 && dp[0] === "sys" && dp[1] === "thread" && dp[2] === "atomic") {
        const t = dp[3]!;
        if (parseAtomicType(`Atomic[${t}]`) !== null) return t;
      }
    }
    if (this.isPtrExpr(e)) {
      const pt = this.getPtrPointee(e);
      if (pt) return parseAtomicType(pt);
    }
    return null;
  }

  isPtrExpr(e: Expr): boolean {
    if (!this.ctx.enabled) return false;
    if (e.kind === "cstr") return true;
    if (e.kind === "ident") {
      return this.ptrSlots.has(e.name) || this.ctx.exportCFns.has(e.name) || this.ctx.externFns.has(e.name);
    }
    if (e.kind === "prop" && e.prop === "ptr" && this.isMemViewExpr(e.object)) return true;
    if (e.kind === "prop") {
      const csn = this.getCStructDerefType(e.object);
      if (csn) {
        const fld = this.ctx.cLayouts.get(csn)?.fields.find((f) => f.name === e.prop);
        if (fld && isCPointerType(fld.typeName)) return true;
      }
    }
    if (e.kind === "call") {
      const dp = dottedPath(e.callee);
      if (dp) {
        const op = dp.join(".");
        if (
          op === "sys.ffi.cstr.alloc" ||
          op === "sys.mem.ptr" ||
          op === "sys.thread.spawn" ||
          op === "sys.thread.mutex" ||
          op === "sys.thread.cond" ||
          op === "Mutex.new" ||
          op === "Cond.new"
        ) {
          return true;
        }
      }
      if (e.callee.kind === "prop" && e.callee.prop === "offset" && this.isPtrExpr(e.callee.object)) return true;
      if (e.callee.kind === "ident") {
        const ef = this.ctx.externFns.get(e.callee.name);
        if (ef?.returnType && isCPointerType(ef.returnType)) return true;
      }
    }
    return false;
  }

  getPtrPointee(e: Expr): string | undefined {
    if (e.kind === "cstr") return "u8";
    if (e.kind === "ident") return this.ptrSlots.get(e.name)?.pointee;
    if (e.kind === "prop" && e.prop === "ptr" && this.isMemViewExpr(e.object)) return "u8";
    if (e.kind === "prop") {
      const csn = this.getCStructDerefType(e.object);
      if (csn) {
        const fld = this.ctx.cLayouts.get(csn)?.fields.find((f) => f.name === e.prop);
        if (fld) {
          if (isSysThreadHandleType(fld.typeName)) return fld.typeName.trim();
          return unwrapCPointerPointee(fld.typeName) ?? undefined;
        }
      }
    }
    if (e.kind === "call") {
      const dp = dottedPath(e.callee);
      if (dp) {
        const op = dp.join(".");
        if (op === "sys.ffi.cstr.alloc" || op === "sys.mem.ptr") return "u8";
        if (op === "sys.thread.spawn") return "Thread";
        if (op === "sys.thread.mutex" || op === "Mutex.new") return "Mutex";
        if (op === "sys.thread.cond" || op === "Cond.new") return "Cond";
      }
      if (e.callee.kind === "prop" && e.callee.prop === "offset") return this.getPtrPointee(e.callee.object);
      if (e.callee.kind === "ident") {
        const ef = this.ctx.externFns.get(e.callee.name);
        if (ef?.returnType) {
          if (isSysThreadHandleType(ef.returnType)) return ef.returnType.trim();
          return unwrapCPointerPointee(ef.returnType) ?? undefined;
        }
      }
    }
    return undefined;
  }

  isMemViewExpr(e: Expr): boolean {
    if (!this.ctx.enabled) return false;
    if (e.kind === "ident") return this.memViewSlots.has(e.name);
    if (e.kind === "index" && e.index.kind === "range" && this.isMemViewExpr(e.object)) return true;
    if (e.kind === "call") {
      const dp = dottedPath(e.callee);
      if (dp) {
        const op = dp.join(".");
        if (op === "sys.mem.alloc" || op === "sys.mem.map" || op === "sys.mem.view") return true;
      }
    }
    return false;
  }

  getCStructExprType(e: Expr): string | null {
    if (!this.ctx.enabled) return null;
    if (e.kind === "struct_lit" && this.ctx.cLayouts.has(e.structName)) return e.structName;
    if (e.kind === "ident") return this.cStructSlots.get(e.name)?.layout.name ?? null;
    if (e.kind === "prop") {
      const parent = this.getCStructExprType(e.object);
      if (parent) {
        const fld = this.ctx.cLayouts.get(parent)?.fields.find((f) => f.name === e.prop);
        if (fld && this.ctx.cLayouts.has(fld.typeName)) return fld.typeName;
      }
    }
    if (e.kind === "call" && e.callee.kind === "ident") {
      const ef = this.ctx.externFns.get(e.callee.name);
      if (ef?.returnType && this.ctx.cLayouts.has(ef.returnType.trim())) return ef.returnType.trim();
      const cf = this.ctx.exportCFns.get(e.callee.name);
      if (cf?.returnType && this.ctx.cLayouts.has(cf.returnType.trim())) return cf.returnType.trim();
    }
    return null;
  }

  isI64SysExpr(e: Expr): boolean {
    if (!this.ctx.enabled) return false;
    if (e.kind === "ident") return this.i64Slots.has(e.name);
    if (e.kind === "prop" && e.prop === "len" && this.isMemViewExpr(e.object)) return true;
    if (e.kind === "prop") {
      const cs = this.getCStructDerefType(e.object);
      if (cs) {
        const fld = this.ctx.cLayouts.get(cs)?.fields.find((f) => f.name === e.prop);
        if (fld && isCScalarType(fld.typeName) && fld.typeName !== "f32" && fld.typeName !== "f64" && fld.typeName !== "float" && fld.typeName !== "bool") {
          return true;
        }
      }
    }
    if (e.kind === "binary") {
      if (["+", "-", "*", "+%", "-%", "*%", "&", "|", "^", "<<", ">>", ">>>"].includes(e.op)) {
        return this.isI64SysExpr(e.left) || this.isI64SysExpr(e.right);
      }
    }
    if (e.kind === "unary" && (e.op === "-" || e.op === "~")) return this.isI64SysExpr(e.expr);
    if (e.kind === "call") {
      const dp = dottedPath(e.callee);
      if (dp) {
        const op = dp.join(".");
        if (op === "sys.ffi.errno" || op === "sys.thread.id" || op === "sys.mem.sizeof" || op === "sys.mem.alignof") return true;
      }
      if (e.callee.kind === "prop") {
        const p = e.callee.prop;
        if (p === "addr" && this.isPtrExpr(e.callee.object)) return true;
        if ((p === "join" || p === "detach" || p === "pin") && this.getPtrPointee(e.callee.object) === "Thread") return true;
        if (p === "load" || p === "swap") {
          const at = this.getAtomicElemType(e.callee.object);
          if (at && at !== "bool") return true;
        }
        if (
          e.callee.object.kind === "prop" &&
          e.callee.object.prop === "fetch" &&
          ["add", "sub", "and", "or", "xor"].includes(p) &&
          this.getAtomicElemType(e.callee.object.object) !== null
        ) {
          return true;
        }
        if (p === "read" && this.isPtrExpr(e.callee.object)) {
          const pt = this.getPtrPointee(e.callee.object) ?? "u8";
          return isCScalarType(pt) && pt !== "f32" && pt !== "f64" && pt !== "float" && pt !== "bool";
        }
        if (e.callee.object.kind === "prop" && e.callee.object.prop === "volatile" && p === "read" && this.isPtrExpr(e.callee.object.object)) {
          return true;
        }
        if (e.callee.object.kind === "prop" && e.callee.object.prop === "as" && this.isMemViewExpr(e.callee.object.object)) {
          const spec = ENDIAN_SPECS[p];
          if (spec && !spec.isFloat) return true;
        }
        if (
          e.callee.object.kind === "prop" &&
          e.callee.object.prop === "read" &&
          e.callee.object.object.kind === "prop" &&
          e.callee.object.object.prop === "volatile" &&
          this.isMemViewExpr(e.callee.object.object.object)
        ) {
          return Object.hasOwn(VOLATILE_SPECS, p);
        }
      }
      if (e.callee.kind === "ident") {
        if (INT64_TYPE_NAMES.has(e.callee.name)) return true;
        const ef = this.ctx.externFns.get(e.callee.name);
        if (ef?.returnType && isCScalarType(ef.returnType) && ef.returnType !== "f32" && ef.returnType !== "f64" && ef.returnType !== "float" && ef.returnType !== "bool") {
          return true;
        }
      }
    }
    return false;
  }

  isNumSysExpr(e: Expr): boolean {
    if (!this.ctx.enabled) return false;
    if (this.isI64SysExpr(e)) return true;
    if (e.kind === "prop") {
      const cs = this.getCStructDerefType(e.object);
      if (cs) {
        const fld = this.ctx.cLayouts.get(cs)?.fields.find((f) => f.name === e.prop);
        if (fld && (fld.typeName === "f32" || fld.typeName === "f64" || fld.typeName === "float")) {
          return true;
        }
      }
    }
    if (e.kind === "call") {
      if (e.callee.kind === "prop") {
        if (e.callee.prop === "read" && this.isPtrExpr(e.callee.object)) {
          const pt = this.getPtrPointee(e.callee.object);
          if (pt === "f32" || pt === "f64" || pt === "float") return true;
        }
        if (e.callee.object.kind === "prop" && e.callee.object.prop === "as" && this.isMemViewExpr(e.callee.object.object)) {
          const spec = ENDIAN_SPECS[e.callee.prop];
          if (spec && spec.isFloat) return true;
        }
      }
      if (e.callee.kind === "ident") {
        const ef = this.ctx.externFns.get(e.callee.name);
        if (ef && (ef.returnType === "f32" || ef.returnType === "f64" || ef.returnType === "float")) return true;
        const cf = this.ctx.exportCFns.get(e.callee.name);
        if (cf && (cf.returnType === "f32" || cf.returnType === "f64" || cf.returnType === "float")) return true;
      }
    }
    if (e.kind === "binary" && ["+", "-", "*", "/", "%"].includes(e.op)) {
      return this.isNumSysExpr(e.left) || this.isNumSysExpr(e.right);
    }
    if (e.kind === "unary" && e.op === "-") return this.isNumSysExpr(e.expr);
    return false;
  }

  private isUnsignedI64Expr(e: Expr): boolean {
    if (e.kind === "ident") return this.i64Slots.get(e.name)?.unsigned ?? false;
    if (e.kind === "call" && e.callee.kind === "ident") {
      if (e.callee.name === "u64" || e.callee.name === "usize") return true;
      const ef = this.ctx.externFns.get(e.callee.name);
      if (ef?.returnType && UNSIGNED_INT_TYPES.has(ef.returnType.trim())) return true;
    }
    if (e.kind === "call" && e.callee.kind === "prop") {
      if (e.callee.prop === "addr") return true;
      if (e.callee.object.kind === "prop" && e.callee.object.prop === "as") {
        const spec = ENDIAN_SPECS[e.callee.prop];
        if (spec && !spec.signed) return true;
      }
    }
    if (e.kind === "prop") {
      const cs = this.getCStructDerefType(e.object);
      if (cs) {
        const fld = this.ctx.cLayouts.get(cs)?.fields.find((f) => f.name === e.prop);
        if (fld && UNSIGNED_INT_TYPES.has(fld.typeName)) return true;
      }
    }
    if (e.kind === "call") {
      const dp = dottedPath(e.callee);
      if (dp?.join(".") === "sys.thread.id") return true;
      if (e.callee.kind === "prop") {
        const at =
          e.callee.prop === "load" || e.callee.prop === "swap"
            ? this.getAtomicElemType(e.callee.object)
            : e.callee.object.kind === "prop" && e.callee.object.prop === "fetch"
              ? this.getAtomicElemType(e.callee.object.object)
              : null;
        if (at && UNSIGNED_INT_TYPES.has(at)) return true;
      }
    }
    return false;
  }

  private parseAtomicOrder(e: Expr | undefined): "monotonic" | "acquire" | "release" | "acq_rel" | "seq_cst" {
    if (!e) return "seq_cst";
    const name =
      e.kind === "ident"
        ? e.name
        : e.kind === "prop"
          ? e.prop
          : e.kind === "subject_prop"
            ? e.prop
            : e.kind === "string" && e.parts[0]?.kind === "text"
              ? e.parts[0].value
              : "";
    switch (name) {
      case "relaxed": case "monotonic": return "monotonic";
      case "acquire": return "acquire";
      case "release": return "release";
      case "acq_rel": case "acqrel": return "acq_rel";
      case "seq": case "seq_cst": case "seqcst": default: return "seq_cst";
    }
  }

  private getOrBuildThreadTrampoline(fnName: string): string {
    const trampName = `__verin_thread_tramp_${fnName}`;
    if (this.ctx.threadTrampolines.has(trampName)) return `@${trampName}`;
    const fn = this.ctx.exportCFns.get(fnName);
    if (!fn) return `@${fnName}`;
    const retLow = lowerCReturn(fn.returnType, this.ctx.cStructs, this.ctx.arch, this.ctx.cLayouts);
    const lines: string[] = [`define internal ptr @${trampName}(ptr %arg) {`, `entry:`];
    let callArgStr = "";
    if (fn.params.length >= 1) {
      const p0 = fn.params[0]!;
      const tn = (p0.typeName ?? "Ptr[u8]").trim();
      if (isCPointerType(tn) || p0.mutable) {
        callArgStr = `ptr %arg`;
      } else {
        const llTy = scalarCParamLlvmType(tn);
        lines.push(`  %a64 = ptrtoint ptr %arg to i64`);
        if (llTy === "i64") {
          callArgStr = `i64 %a64`;
        } else {
          lines.push(`  %at = trunc i64 %a64 to ${llTy}`);
          callArgStr = `${llTy} %at`;
        }
      }
    }
    if (retLow.kind === "void") {
      lines.push(`  call void @${fnName}(${callArgStr})`);
      lines.push(`  ret ptr null`);
    } else if (retLow.kind === "direct" && retLow.llvmType === "ptr") {
      lines.push(`  %r = call ptr @${fnName}(${callArgStr})`);
      lines.push(`  ret ptr %r`);
    } else if (retLow.kind === "direct" && retLow.llvmType === "i64") {
      lines.push(`  %r = call i64 @${fnName}(${callArgStr})`);
      lines.push(`  %rp = inttoptr i64 %r to ptr`);
      lines.push(`  ret ptr %rp`);
    } else if (retLow.kind === "direct" && /^i\d+$/.test(retLow.llvmType)) {
      lines.push(`  %r = call ${retLow.llvmType} @${fnName}(${callArgStr})`);
      lines.push(`  %r64 = sext ${retLow.llvmType} %r to i64`);
      lines.push(`  %rp = inttoptr i64 %r64 to ptr`);
      lines.push(`  ret ptr %rp`);
    } else {
      lines.push(`  call void @${fnName}(${callArgStr})`);
      lines.push(`  ret ptr null`);
    }
    lines.push(`}`);
    this.ctx.threadTrampolines.set(trampName, lines.join("\n"));
    return `@${trampName}`;
  }

  private emitAtomicTarget(e: Expr): { ptr: string; elemType: string; llTy: string; align: number; unsigned: boolean; isBool: boolean } | null {
    const elemType = this.getAtomicElemType(e);
    if (!elemType) return null;
    const info = getCTypeInfo(elemType, this.ctx.cStructs, this.ctx.cLayouts);
    let ptr: string;
    if (e.kind === "ident" && this.atomicSlots.has(e.name)) {
      ptr = this.atomicSlots.get(e.name)!.ptr;
    } else if (e.kind === "prop" && this.getCStructDerefType(e.object) !== null) {
      ptr = this.emitCStructFieldPtr(e.object, e.prop).ptr;
    } else {
      ptr = this.emitCPtr(e);
    }
    return {
      ptr,
      elemType,
      llTy: info.llvmType,
      align: info.align,
      unsigned: UNSIGNED_INT_TYPES.has(elemType),
      isBool: elemType === "bool",
    };
  }

  private emitAtomicValArg(e: Expr, target: { llTy: string; isBool: boolean }): string {
    if (target.isBool) {
      const b = this.h.emitBoolExpr(e);
      const b8 = this.h.fresh("ab8");
      this.h.emit(`${b8} = zext i1 ${b} to i8`);
      return b8;
    }
    const iv = this.emitSysI64(e);
    if (target.llTy === "i64") return iv;
    const tr = this.h.fresh("atr");
    this.h.emit(`${tr} = trunc i64 ${iv} to ${target.llTy}`);
    return tr;
  }

  private emitAtomicExtendToI64(reg: string, target: { llTy: string; unsigned: boolean; isBool: boolean }): string {
    if (target.llTy === "i64") return reg;
    const ext = this.h.fresh("aex");
    const op = target.unsigned || target.isBool ? "zext" : "sext";
    this.h.emit(`${ext} = ${op} ${target.llTy} ${reg} to i64`);
    return ext;
  }

  private emitThreadNameArg(sExpr: Expr): { ptr: string; heapSlot?: string } {
    if (sExpr.kind === "cstr") return { ptr: this.h.internString(sExpr.value).sym };
    if (sExpr.kind === "string" && sExpr.parts.length === 1 && sExpr.parts[0]!.kind === "text") {
      return { ptr: this.h.internString(sExpr.parts[0]!.value).sym };
    }
    const sv = this.h.emitExpr(sExpr);
    const sbuf = this.h.allocaSlot("[64 x i8]", "tnb_", 1);
    const hslot = this.h.allocaSlot("ptr", "tnh_", 8);
    const p = this.h.fresh("tnp");
    this.h.emit(`${p} = call ptr @verin_sys_cstr_with_prep(ptr %m, i64 ${sv}, ptr ${sbuf}, i32 64, ptr ${hslot})`);
    return { ptr: p, heapSlot: hslot };
  }

  private emitFreeThreadNameHeap(heapSlot?: string): void {
    if (!heapSlot) return;
    const hp = this.h.fresh("tnhp");
    this.h.emit(`${hp} = load ptr, ptr ${heapSlot}, align 8`);
    this.h.emit(`call void @verin_sys_cstr_free(ptr ${hp})`);
  }

  // ===================== Raw Ptr / MemView / CStruct Emitters =====================

  emitCPtr(e: Expr): string {
    if (e.kind === "null") return "null";
    if (e.kind === "cstr") {
      return this.h.internString(e.value).sym;
    }
    if (e.kind === "ident") {
      const ps = this.ptrSlots.get(e.name);
      if (ps) {
        const r = this.h.fresh("cp");
        this.h.emit(`${r} = load ptr, ptr ${ps.ptr}, align 8`);
        return r;
      }
      const cf = this.ctx.exportCFns.get(e.name);
      if (cf) return `@${cf.name}`;
      const ef = this.ctx.externFns.get(e.name);
      if (ef) return `@${ef.symbol}`;
      const cs = this.cStructSlots.get(e.name);
      if (cs) return cs.ptr;
      const mv = this.memViewSlots.get(e.name);
      if (mv) {
        const pField = this.h.fresh("mvp");
        const pVal = this.h.fresh("mvpv");
        this.h.emit(`${pField} = getelementptr inbounds %VerinMemView, ptr ${mv}, i32 0, i32 0`);
        this.h.emit(`${pVal} = load ptr, ptr ${pField}, align 8`);
        return pVal;
      }
      const iv = this.emitSysI64(e);
      const r = this.h.fresh("itp");
      this.h.emit(`${r} = inttoptr i64 ${iv} to ptr`);
      return r;
    }
    if (e.kind === "prop" && e.prop === "ptr" && this.isMemViewExpr(e.object)) {
      const mv = this.emitMemViewVal(e.object);
      const r = this.h.fresh("mvp");
      this.h.emit(`${r} = extractvalue %VerinMemView ${mv}, 0`);
      return r;
    }
    if (e.kind === "prop") {
      const cs = this.getCStructDerefType(e.object);
      if (cs) {
        const { ptr, field } = this.emitCStructFieldPtr(e.object, e.prop);
        if (isCPointerType(field.typeName)) {
          const r = this.h.fresh("csfp");
          this.h.emit(`${r} = load ptr, ptr ${ptr}, align ${field.align}`);
          return r;
        }
        return ptr;
      }
    }
    if (e.kind === "call") {
      const dp = dottedPath(e.callee);
      if (dp) {
        const op = dp.join(".");
        if (op === "sys.ffi.cstr.alloc") {
          const sv = this.h.emitExpr(e.args[0]!);
          const r = this.h.fresh("csa");
          this.h.emit(`${r} = call ptr @verin_sys_cstr_alloc(ptr %m, i64 ${sv})`);
          return r;
        }
        if (op === "sys.mem.ptr") {
          const iv = this.emitSysI64(e.args[0]!);
          const r = this.h.fresh("mp");
          this.h.emit(`${r} = inttoptr i64 ${iv} to ptr`);
          return r;
        }
        if (op === "sys.thread.spawn") {
          const fnExpr = e.args[0]!;
          const fnPtr =
            fnExpr.kind === "ident" && this.ctx.exportCFns.has(fnExpr.name)
              ? this.getOrBuildThreadTrampoline(fnExpr.name)
              : this.emitCPtr(fnExpr);
          const argPtr = e.args[1] ? this.emitCPtr(e.args[1]!) : "null";
          const r = this.h.fresh("th");
          this.h.emit(`${r} = call ptr @verin_sys_thread_spawn(ptr ${fnPtr}, ptr ${argPtr})`);
          return r;
        }
        if (op === "sys.thread.mutex" || op === "Mutex.new") {
          const r = this.h.fresh("mx");
          this.h.emit(`${r} = call ptr @verin_sys_mutex_new()`);
          return r;
        }
        if (op === "sys.thread.cond" || op === "Cond.new") {
          const r = this.h.fresh("cv");
          this.h.emit(`${r} = call ptr @verin_sys_cond_new()`);
          return r;
        }
      }
      if (e.callee.kind === "prop" && e.callee.prop === "offset" && this.isPtrExpr(e.callee.object)) {
        const base = this.emitCPtr(e.callee.object);
        const idx = this.emitSysI64(e.args[0]!);
        const pt = this.getPtrPointee(e.callee.object) ?? "u8";
        let elemLl = "i8";
        try {
          elemLl = getCTypeInfo(pt, this.ctx.cStructs, this.ctx.cLayouts).llvmType;
        } catch {
          elemLl = "i8";
        }
        const r = this.h.fresh("poff");
        this.h.emit(`${r} = getelementptr inbounds ${elemLl}, ptr ${base}, i64 ${idx}`);
        return r;
      }
      if (e.callee.kind === "ident" && this.ctx.externFns.has(e.callee.name)) {
        const res = this.emitExternCCall(this.ctx.externFns.get(e.callee.name)!, e.args);
        if (res.kind === "ptr") return res.reg;
      }
    }
    if (this.isMemViewExpr(e)) {
      const mv = this.emitMemViewVal(e);
      const r = this.h.fresh("mvp");
      this.h.emit(`${r} = extractvalue %VerinMemView ${mv}, 0`);
      return r;
    }
    const cs = this.getCStructExprType(e);
    if (cs) return this.emitCStructAddr(e);
    const iv = this.emitSysI64(e);
    const r = this.h.fresh("itp");
    this.h.emit(`${r} = inttoptr i64 ${iv} to ptr`);
    return r;
  }

  private evalProtFlagArg(e: Expr | undefined, def: number): number {
    if (!e) return def;
    if (e.kind === "int") return e.value;
    if (e.kind === "prop" && e.object.kind === "ident" && e.object.name === "") {
      // leading dot shorthand
    }
    const name =
      e.kind === "ident"
        ? e.name
        : e.kind === "prop"
          ? e.prop
          : e.kind === "string" && e.parts[0]?.kind === "text"
            ? e.parts[0].value
            : "";
    switch (name) {
      case "none": return 0;
      case "r": case "read": return 1;
      case "w": case "write": return 2;
      case "rw": return 3;
      case "x": case "exec": return 4;
      case "rx": return 5;
      case "rwx": return 7;
      case "private": return 1;
      case "shared": return 2;
      default: return def;
    }
  }

  emitMemViewVal(e: Expr): string {
    if (e.kind === "ident") {
      const slot = this.memViewSlots.get(e.name);
      if (slot) {
        const r = this.h.fresh("mv");
        this.h.emit(`${r} = load %VerinMemView, ptr ${slot}, align 8`);
        return r;
      }
    }
    if (e.kind === "index" && e.index.kind === "range" && this.isMemViewExpr(e.object)) {
      const base = this.emitMemViewVal(e.object);
      const bp = this.h.fresh("mvbp");
      const bl = this.h.fresh("mvbl");
      this.h.emit(`${bp} = extractvalue %VerinMemView ${base}, 0`);
      this.h.emit(`${bl} = extractvalue %VerinMemView ${base}, 1`);
      const lo = this.emitSysI64(e.index.start);
      const hiRaw = this.emitSysI64(e.index.end);
      const hi = e.index.inclusive
        ? (() => {
            const t = this.h.fresh("mvhi");
            this.h.emit(`${t} = add i64 ${hiRaw}, 1`);
            return t;
          })()
        : hiRaw;
      // Clamp lo/hi to [0, bl]
      const lo0 = this.h.fresh("mvlo0");
      const loC = this.h.fresh("mvloc");
      const hiC = this.h.fresh("mvhic");
      const subLen = this.h.fresh("mvsl");
      const posLen = this.h.fresh("mvpl");
      const newPtr = this.h.fresh("mvnp");
      const v1 = this.h.fresh("mv1");
      const v2 = this.h.fresh("mv2");
      const c1 = this.h.fresh("mvc1");
      const c2 = this.h.fresh("mvc2");
      const c3 = this.h.fresh("mvc3");
      const c4 = this.h.fresh("mvc4");
      this.h.emit(`${c1} = icmp slt i64 ${lo}, 0`);
      this.h.emit(`${lo0} = select i1 ${c1}, i64 0, i64 ${lo}`);
      this.h.emit(`${c2} = icmp sgt i64 ${lo0}, ${bl}`);
      this.h.emit(`${loC} = select i1 ${c2}, i64 ${bl}, i64 ${lo0}`);
      this.h.emit(`${c3} = icmp sgt i64 ${hi}, ${bl}`);
      this.h.emit(`${hiC} = select i1 ${c3}, i64 ${bl}, i64 ${hi}`);
      this.h.emit(`${subLen} = sub i64 ${hiC}, ${loC}`);
      this.h.emit(`${c4} = icmp slt i64 ${subLen}, 0`);
      this.h.emit(`${posLen} = select i1 ${c4}, i64 0, i64 ${subLen}`);
      this.h.emit(`${newPtr} = getelementptr inbounds i8, ptr ${bp}, i64 ${loC}`);
      this.h.emit(`${v1} = insertvalue %VerinMemView undef, ptr ${newPtr}, 0`);
      this.h.emit(`${v2} = insertvalue %VerinMemView ${v1}, i64 ${posLen}, 1`);
      return v2;
    }
    if (e.kind === "call") {
      const dp = dottedPath(e.callee);
      const op = dp?.join(".");
      if (op === "sys.mem.alloc") {
        const sz = this.emitSysI64(e.args[0]!);
        const alArg = e.namedArgs.find((na) => na.name === "align")?.value ?? e.args[1];
        const al = alArg ? this.emitSysI64(alArg) : "16";
        const p = this.h.fresh("ma_p");
        const isNull = this.h.fresh("ma_n");
        const len = this.h.fresh("ma_l");
        const v1 = this.h.fresh("ma_1");
        const v2 = this.h.fresh("ma_2");
        this.h.emit(`${p} = call ptr @verin_sys_mem_alloc(i64 ${sz}, i64 ${al})`);
        this.h.emit(`${isNull} = icmp eq ptr ${p}, null`);
        this.h.emit(`${len} = select i1 ${isNull}, i64 0, i64 ${sz}`);
        this.h.emit(`${v1} = insertvalue %VerinMemView undef, ptr ${p}, 0`);
        this.h.emit(`${v2} = insertvalue %VerinMemView ${v1}, i64 ${len}, 1`);
        return v2;
      }
      if (op === "sys.mem.map") {
        const sz = this.emitSysI64(e.args[0]!);
        const protArg = e.namedArgs.find((na) => na.name === "prot")?.value ?? e.args[1];
        const flagsArg = e.namedArgs.find((na) => na.name === "flags")?.value ?? e.args[2];
        const prot = this.evalProtFlagArg(protArg, 3);
        const flags = this.evalProtFlagArg(flagsArg, 1);
        const p = this.h.fresh("mm_p");
        const isNull = this.h.fresh("mm_n");
        const len = this.h.fresh("mm_l");
        const v1 = this.h.fresh("mm_1");
        const v2 = this.h.fresh("mm_2");
        this.h.emit(`${p} = call ptr @verin_sys_mem_map(i64 ${sz}, i32 ${prot}, i32 ${flags})`);
        this.h.emit(`${isNull} = icmp eq ptr ${p}, null`);
        this.h.emit(`${len} = select i1 ${isNull}, i64 0, i64 ${sz}`);
        this.h.emit(`${v1} = insertvalue %VerinMemView undef, ptr ${p}, 0`);
        this.h.emit(`${v2} = insertvalue %VerinMemView ${v1}, i64 ${len}, 1`);
        return v2;
      }
      if (op === "sys.mem.view") {
        const p = this.emitCPtr(e.args[0]!);
        const sz = this.emitSysI64(e.args[1]!);
        const v1 = this.h.fresh("mv_1");
        const v2 = this.h.fresh("mv_2");
        this.h.emit(`${v1} = insertvalue %VerinMemView undef, ptr ${p}, 0`);
        this.h.emit(`${v2} = insertvalue %VerinMemView ${v1}, i64 ${sz}, 1`);
        return v2;
      }
    }
    throw new Error(`Expected MemView expression, got ${e.kind}`);
  }

  emitCStructAddr(e: Expr): string {
    if (e.kind === "ident") {
      const slot = this.cStructSlots.get(e.name);
      if (slot) return slot.ptr;
    }
    if (e.kind === "struct_lit" && this.ctx.cLayouts.has(e.structName)) {
      const layout = this.ctx.cLayouts.get(e.structName)!;
      const slot = this.h.allocaSlot(layout.llvmTypeName, `cs_${layout.name}_`, layout.align);
      this.h.emit(`call void @llvm.memset.p0.i64(ptr align ${layout.align} ${slot}, i8 0, i64 ${layout.size}, i1 false)`);
      const byName = new Map(e.entries.map((en) => [en.key, en.value]));
      const decl = this.ctx.cStructs.get(layout.name)!;
      for (const f of layout.fields) {
        const valExpr = byName.get(f.name) ?? decl.fields.find((df) => df.name === f.name)?.defaultExpr;
        if (!valExpr) continue;
        const fp = this.h.fresh("csf");
        this.h.emit(`${fp} = getelementptr inbounds ${layout.llvmTypeName}, ptr ${slot}, i32 0, i32 ${f.llvmFieldIdx}`);
        this.storeCValueToPtr(fp, f.typeName, f.align, valExpr);
      }
      return slot;
    }
    if (e.kind === "prop") {
      const { ptr } = this.emitCStructFieldPtr(e.object, e.prop);
      return ptr;
    }
    if (e.kind === "call" && e.callee.kind === "ident") {
      const ef = this.ctx.externFns.get(e.callee.name);
      if (ef) {
        const res = this.emitExternCCall(ef, e.args);
        if (res.kind === "structPtr") return res.reg;
      }
      const cf = this.ctx.exportCFns.get(e.callee.name);
      if (cf) {
        const res = this.emitDirectCFnCall(cf.name, cf.params, cf.returnType, false, e.args);
        if (res.kind === "structPtr") return res.reg;
      }
    }
    throw new Error(`Cannot take C struct address of expression kind '${e.kind}'`);
  }

  private emitCStructFieldPtr(obj: Expr, fieldName: string): { ptr: string; field: CFieldLayout; layout: CStructLayout } {
    const structName = this.getCStructDerefType(obj);
    if (!structName) throw new Error(`Expected struct(c) for field '${fieldName}'`);
    const layout = this.ctx.cLayouts.get(structName)!;
    const field = layout.fields.find((f) => f.name === fieldName);
    if (!field) throw new Error(`struct(c) '${structName}' has no field '${fieldName}'`);
    const base = this.getCStructExprType(obj) !== null ? this.emitCStructAddr(obj) : this.emitCPtr(obj);
    const fp = this.h.fresh("csfp");
    this.h.emit(`${fp} = getelementptr inbounds ${layout.llvmTypeName}, ptr ${base}, i32 0, i32 ${field.llvmFieldIdx}`);
    return { ptr: fp, field, layout };
  }

  private storeCValueToPtr(dstPtr: string, typeName: string, align: number, valExpr: Expr): void {
    const rawS = typeName.trim();
    const s = parseAtomicType(rawS) ?? rawS;
    if (isCPointerType(s)) {
      const p = this.emitCPtr(valExpr);
      this.h.emit(`store ptr ${p}, ptr ${dstPtr}, align ${align}`);
      return;
    }
    if (this.ctx.cLayouts.has(s)) {
      const subLayout = this.ctx.cLayouts.get(s)!;
      const srcPtr = this.emitCStructAddr(valExpr);
      this.h.emit(`call void @llvm.memcpy.p0.p0.i64(ptr align ${align} ${dstPtr}, ptr align ${subLayout.align} ${srcPtr}, i64 ${subLayout.size}, i1 false)`);
      return;
    }
    const arr = parseCFixedArrayType(s);
    if (arr && valExpr.kind === "list") {
      const elemInfo = getCTypeInfo(arr.elemType, this.ctx.cStructs, this.ctx.cLayouts);
      for (let i = 0; i < Math.min(arr.count, valExpr.items.length); i++) {
        const ep = this.h.fresh("csae");
        this.h.emit(`${ep} = getelementptr inbounds [${arr.count} x ${elemInfo.llvmType}], ptr ${dstPtr}, i32 0, i32 ${i}`);
        this.storeCValueToPtr(ep, arr.elemType, Math.min(align, elemInfo.align), valExpr.items[i]!);
      }
      return;
    }
    if (s === "bool") {
      const b = this.h.emitBoolExpr(valExpr);
      const b8 = this.h.fresh("cb8");
      this.h.emit(`${b8} = zext i1 ${b} to i8`);
      this.h.emit(`store i8 ${b8}, ptr ${dstPtr}, align 1`);
      return;
    }
    if (s === "f32") {
      const d = this.h.emitNumExpr(valExpr);
      const f = this.h.fresh("cf32");
      this.h.emit(`${f} = fptrunc double ${d} to float`);
      this.h.emit(`store float ${f}, ptr ${dstPtr}, align ${align}`);
      return;
    }
    if (s === "f64" || s === "float") {
      const d = this.h.emitNumExpr(valExpr);
      this.h.emit(`store double ${d}, ptr ${dstPtr}, align ${align}`);
      return;
    }
    const iv = this.emitSysI64(valExpr);
    const info = getCTypeInfo(s, this.ctx.cStructs, this.ctx.cLayouts);
    if (info.llvmType === "i64") {
      this.h.emit(`store i64 ${iv}, ptr ${dstPtr}, align ${align}`);
    } else {
      const tr = this.h.fresh("ctr");
      this.h.emit(`${tr} = trunc i64 ${iv} to ${info.llvmType}`);
      this.h.emit(`store ${info.llvmType} ${tr}, ptr ${dstPtr}, align ${align}`);
    }
  }

  private loadCScalarAsI64(srcPtr: string, typeName: string, align: number, volatile = false): string {
    const s = typeName.trim();
    const info = getCTypeInfo(s, this.ctx.cStructs, this.ctx.cLayouts);
    const vol = volatile ? "volatile " : "";
    const lv = this.h.fresh("clv");
    this.h.emit(`${lv} = load ${vol}${info.llvmType}, ptr ${srcPtr}, align ${align}`);
    if (info.llvmType === "i64") return lv;
    const ext = this.h.fresh("cext");
    const op = UNSIGNED_INT_TYPES.has(s) || s === "bool" ? "zext" : "sext";
    this.h.emit(`${ext} = ${op} ${info.llvmType} ${lv} to i64`);
    return ext;
  }

  // ===================== Exact Unboxed 64-bit Integer Emitter =====================

  emitSysI64(e: Expr): string {
    const exact = parseExactInt64Literal(e);
    if (exact !== null) return exact;
    if (e.kind === "ident") {
      const s64 = this.i64Slots.get(e.name);
      if (s64) {
        const r = this.h.fresh("si64");
        this.h.emit(`${r} = load i64, ptr ${s64.ptr}, align 8`);
        return r;
      }
      if (this.ptrSlots.has(e.name)) {
        const p = this.emitCPtr(e);
        const r = this.h.fresh("pti");
        this.h.emit(`${r} = ptrtoint ptr ${p} to i64`);
        return r;
      }
    }
    const maybe = this.tryEmitI64(e);
    if (maybe !== null) return maybe;
    return this.h.emitI64Expr(e);
  }

  tryEmitI64(e: Expr): string | null {
    if (!this.ctx.enabled) return null;
    if (e.kind === "ident") {
      const s64 = this.i64Slots.get(e.name);
      if (s64) {
        const r = this.h.fresh("si64");
        this.h.emit(`${r} = load i64, ptr ${s64.ptr}, align 8`);
        return r;
      }
    }
    if (e.kind === "prop" && e.prop === "len" && this.isMemViewExpr(e.object)) {
      const mv = this.emitMemViewVal(e.object);
      const r = this.h.fresh("mvl");
      this.h.emit(`${r} = extractvalue %VerinMemView ${mv}, 1`);
      return r;
    }
    if (e.kind === "prop") {
      const cs = this.getCStructDerefType(e.object);
      if (cs) {
        const { ptr, field } = this.emitCStructFieldPtr(e.object, e.prop);
        if (isCScalarType(field.typeName) && field.typeName !== "f32" && field.typeName !== "f64" && field.typeName !== "float") {
          return this.loadCScalarAsI64(ptr, field.typeName, field.align);
        }
      }
    }
    if (e.kind === "index" && e.index.kind !== "range" && e.object.kind === "prop") {
      const cs = this.getCStructDerefType(e.object.object);
      if (cs) {
        const { ptr, field } = this.emitCStructFieldPtr(e.object.object, e.object.prop);
        const arr = parseCFixedArrayType(field.typeName);
        if (arr && isCScalarType(arr.elemType) && arr.elemType !== "f32" && arr.elemType !== "f64" && arr.elemType !== "float") {
          const elemInfo = getCTypeInfo(arr.elemType, this.ctx.cStructs, this.ctx.cLayouts);
          const idx = this.emitSysI64(e.index);
          const ep = this.h.fresh("csai");
          this.h.emit(`${ep} = getelementptr inbounds [${arr.count} x ${elemInfo.llvmType}], ptr ${ptr}, i64 0, i64 ${idx}`);
          return this.loadCScalarAsI64(ep, arr.elemType, Math.min(field.align, elemInfo.align));
        }
      }
    }
    if (e.kind === "unary" && (e.op === "-" || e.op === "~") && this.isI64SysExpr(e.expr)) {
      const v = this.emitSysI64(e.expr);
      const r = this.h.fresh("su64");
      this.h.emit(e.op === "-" ? `${r} = sub i64 0, ${v}` : `${r} = xor i64 ${v}, -1`);
      return r;
    }
    if (e.kind === "binary" && ["+", "-", "*", "+%", "-%", "*%", "&", "|", "^", "<<", ">>", ">>>", "/", "%"].includes(e.op)) {
      if (this.isI64SysExpr(e.left) || this.isI64SysExpr(e.right)) {
        const l = this.emitSysI64(e.left);
        const r = this.emitSysI64(e.right);
        const uns = this.isUnsignedI64Expr(e.left) || this.isUnsignedI64Expr(e.right);
        const out = this.h.fresh("sb64");
        switch (e.op) {
          case "+": case "+%": this.h.emit(`${out} = add i64 ${l}, ${r}`); return out;
          case "-": case "-%": this.h.emit(`${out} = sub i64 ${l}, ${r}`); return out;
          case "*": case "*%": this.h.emit(`${out} = mul i64 ${l}, ${r}`); return out;
          case "&": this.h.emit(`${out} = and i64 ${l}, ${r}`); return out;
          case "|": this.h.emit(`${out} = or i64 ${l}, ${r}`); return out;
          case "^": this.h.emit(`${out} = xor i64 ${l}, ${r}`); return out;
          case "<<": this.h.emit(`${out} = shl i64 ${l}, ${r}`); return out;
          case ">>": this.h.emit(`${out} = ${uns ? "lshr" : "ashr"} i64 ${l}, ${r}`); return out;
          case ">>>": this.h.emit(`${out} = lshr i64 ${l}, ${r}`); return out;
          case "/": this.h.emit(`${out} = ${uns ? "udiv" : "sdiv"} i64 ${l}, ${r}`); return out;
          case "%": this.h.emit(`${out} = ${uns ? "urem" : "srem"} i64 ${l}, ${r}`); return out;
        }
      }
    }
    if (e.kind === "call") {
      // Scalar casts `i64(x)`, `u64(x)`, `isize(x)`, `usize(x)`
      if (e.callee.kind === "ident" && INT64_TYPE_NAMES.has(e.callee.name) && e.args.length === 1) {
        return this.emitSysI64(e.args[0]!);
      }
      const dp = dottedPath(e.callee);
      const op = dp?.join(".");
      if (op === "sys.ffi.errno") {
        const e32 = this.h.fresh("erno");
        const e64 = this.h.fresh("erno64");
        this.h.emit(`${e32} = call i32 @verin_sys_errno()`);
        this.h.emit(`${e64} = sext i32 ${e32} to i64`);
        return e64;
      }
      if (op === "sys.thread.id") {
        const r = this.h.fresh("tid");
        this.h.emit(`${r} = call i64 @verin_sys_thread_id()`);
        return r;
      }
      if ((op === "sys.mem.sizeof" || op === "sys.mem.alignof") && e.args[0]?.kind === "ident") {
        const info = getCTypeInfo(e.args[0]!.name, this.ctx.cStructs, this.ctx.cLayouts);
        return String(op === "sys.mem.sizeof" ? info.size : info.align);
      }
      if (op === "sys.ffi.cstr.with") {
        const res = this.emitWithCStr(e, "i64");
        return res;
      }
      if (e.callee.kind === "prop") {
        const p = e.callee.prop;
        if (p === "join" && this.getPtrPointee(e.callee.object) === "Thread") {
          const t = this.emitCPtr(e.callee.object);
          const r = this.h.fresh("tjoin");
          this.h.emit(`${r} = call i64 @verin_sys_thread_join(ptr ${t})`);
          return r;
        }
        if (p === "detach" && this.getPtrPointee(e.callee.object) === "Thread") {
          const t = this.emitCPtr(e.callee.object);
          const r32 = this.h.fresh("tdet");
          const r64 = this.h.fresh("tdet64");
          this.h.emit(`${r32} = call i32 @verin_sys_thread_detach(ptr ${t})`);
          this.h.emit(`${r64} = sext i32 ${r32} to i64`);
          return r64;
        }
        if (p === "pin" && this.getPtrPointee(e.callee.object) === "Thread") {
          const t = this.emitCPtr(e.callee.object);
          const coreArg = e.namedArgs.find((na) => na.name === "core")?.value ?? e.args[0];
          const c64 = coreArg ? this.emitSysI64(coreArg) : "0";
          const c32 = this.h.fresh("tpc");
          const r32 = this.h.fresh("tpin");
          const r64 = this.h.fresh("tpin64");
          this.h.emit(`${c32} = trunc i64 ${c64} to i32`);
          this.h.emit(`${r32} = call i32 @verin_sys_thread_pin(ptr ${t}, i32 ${c32})`);
          this.h.emit(`${r64} = sext i32 ${r32} to i64`);
          return r64;
        }
        // `Atomic[T].load(order:)` / `.swap(v, order:)`
        if (p === "load") {
          const at = this.emitAtomicTarget(e.callee.object);
          if (at && !at.isBool) {
            const rawOrd = this.parseAtomicOrder(e.namedArgs.find((na) => na.name === "order")?.value);
            const ord = rawOrd === "release" ? "monotonic" : rawOrd === "acq_rel" ? "acquire" : rawOrd;
            const lv = this.h.fresh("atld");
            this.h.emit(`${lv} = load atomic ${at.llTy}, ptr ${at.ptr} ${ord}, align ${at.align}`);
            return this.emitAtomicExtendToI64(lv, at);
          }
        }
        if (p === "swap") {
          const at = this.emitAtomicTarget(e.callee.object);
          if (at && !at.isBool) {
            const ord = this.parseAtomicOrder(e.namedArgs.find((na) => na.name === "order")?.value);
            const v = this.emitAtomicValArg(e.args[0]!, at);
            const rv = this.h.fresh("atsw");
            this.h.emit(`${rv} = atomicrmw xchg ptr ${at.ptr}, ${at.llTy} ${v} ${ord}, align ${at.align}`);
            return this.emitAtomicExtendToI64(rv, at);
          }
        }
        // `Atomic[T].fetch.{add,sub,and,or,xor}(v, order:)`
        if (e.callee.object.kind === "prop" && e.callee.object.prop === "fetch" && ["add", "sub", "and", "or", "xor"].includes(p)) {
          const at = this.emitAtomicTarget(e.callee.object.object);
          if (at) {
            const ord = this.parseAtomicOrder(e.namedArgs.find((na) => na.name === "order")?.value);
            const v = this.emitAtomicValArg(e.args[0]!, at);
            const rv = this.h.fresh("atfa");
            this.h.emit(`${rv} = atomicrmw ${p} ptr ${at.ptr}, ${at.llTy} ${v} ${ord}, align ${at.align}`);
            return this.emitAtomicExtendToI64(rv, at);
          }
        }
        if (p === "addr" && this.isPtrExpr(e.callee.object)) {
          const ptr = this.emitCPtr(e.callee.object);
          const r = this.h.fresh("paddr");
          this.h.emit(`${r} = ptrtoint ptr ${ptr} to i64`);
          return r;
        }
        if (p === "read" && this.isPtrExpr(e.callee.object)) {
          const ptr = this.emitCPtr(e.callee.object);
          const pt = this.getPtrPointee(e.callee.object) ?? "u8";
          if (isCScalarType(pt) && pt !== "f32" && pt !== "f64" && pt !== "float") {
            const info = getCTypeInfo(pt, this.ctx.cStructs, this.ctx.cLayouts);
            return this.loadCScalarAsI64(ptr, pt, info.align, false);
          }
        }
        if (
          p === "read" &&
          e.callee.object.kind === "prop" &&
          e.callee.object.prop === "volatile" &&
          this.isPtrExpr(e.callee.object.object)
        ) {
          const ptr = this.emitCPtr(e.callee.object.object);
          const pt = this.getPtrPointee(e.callee.object.object) ?? "u32";
          const info = getCTypeInfo(pt, this.ctx.cStructs, this.ctx.cLayouts);
          return this.loadCScalarAsI64(ptr, pt, info.align, true);
        }
        // MemView `v.as.<type>(off)`
        if (e.callee.object.kind === "prop" && e.callee.object.prop === "as" && this.isMemViewExpr(e.callee.object.object)) {
          const spec = ENDIAN_SPECS[p];
          if (spec && !spec.isFloat) {
            return this.emitMemViewReadInt(e.callee.object.object, e.args[0]!, spec);
          }
        }
        // MemView `v.volatile.read.<u8|u16|u32|u64>(off)`
        if (
          e.callee.object.kind === "prop" &&
          e.callee.object.prop === "read" &&
          e.callee.object.object.kind === "prop" &&
          e.callee.object.object.prop === "volatile" &&
          this.isMemViewExpr(e.callee.object.object.object)
        ) {
          const vspec = VOLATILE_SPECS[p];
          if (vspec) {
            const mv = this.emitMemViewVal(e.callee.object.object.object);
            const bp = this.h.fresh("mvrp");
            const off = this.emitSysI64(e.args[0]!);
            const ap = this.h.fresh("mvra");
            const lv = this.h.fresh("mvrv");
            this.h.emit(`${bp} = extractvalue %VerinMemView ${mv}, 0`);
            this.h.emit(`${ap} = getelementptr inbounds i8, ptr ${bp}, i64 ${off}`);
            this.h.emit(`${lv} = load volatile ${vspec.llTy}, ptr ${ap}, align ${vspec.bytes}`);
            if (vspec.llTy === "i64") return lv;
            const ext = this.h.fresh("mvre");
            this.h.emit(`${ext} = ${vspec.signed ? "sext" : "zext"} ${vspec.llTy} ${lv} to i64`);
            return ext;
          }
        }
      }
      // `extern "C"` or `export "C" fn` returning integer
      if (e.callee.kind === "ident") {
        const ef = this.ctx.externFns.get(e.callee.name);
        if (ef) {
          const res = this.emitExternCCall(ef, e.args);
          if (res.kind === "i64") return res.reg;
          if (res.kind === "i1") {
            const z = this.h.fresh("cz");
            this.h.emit(`${z} = zext i1 ${res.reg} to i64`);
            return z;
          }
          if (res.kind === "ptr") {
            const pi = this.h.fresh("cpi");
            this.h.emit(`${pi} = ptrtoint ptr ${res.reg} to i64`);
            return pi;
          }
        }
        const cf = this.ctx.exportCFns.get(e.callee.name);
        if (cf) {
          const res = this.emitDirectCFnCall(cf.name, cf.params, cf.returnType, false, e.args);
          if (res.kind === "i64") return res.reg;
        }
      }
    }
    return null;
  }

  private emitMemViewReadInt(mvExpr: Expr, offExpr: Expr, spec: EndianSpec): string {
    const mv = this.emitMemViewVal(mvExpr);
    const bp = this.h.fresh("mvbp");
    const off = this.emitSysI64(offExpr);
    const ap = this.h.fresh("mvap");
    let lv = this.h.fresh("mvlv");
    this.h.emit(`${bp} = extractvalue %VerinMemView ${mv}, 0`);
    this.h.emit(`${ap} = getelementptr inbounds i8, ptr ${bp}, i64 ${off}`);
    this.h.emit(`${lv} = load ${spec.llTy}, ptr ${ap}, align 1`);
    if (spec.bigEndian && spec.bytes > 1) {
      const sw = this.h.fresh("mvsw");
      this.h.emit(`${sw} = call ${spec.llTy} @llvm.bswap.${spec.llTy}(${spec.llTy} ${lv})`);
      lv = sw;
    }
    if (spec.llTy === "i64") return lv;
    const ext = this.h.fresh("mvex");
    this.h.emit(`${ext} = ${spec.signed ? "sext" : "zext"} ${spec.llTy} ${lv} to i64`);
    return ext;
  }

  private emitMemViewReadFloat(mvExpr: Expr, offExpr: Expr, spec: EndianSpec): string {
    const mv = this.emitMemViewVal(mvExpr);
    const bp = this.h.fresh("mvbp");
    const off = this.emitSysI64(offExpr);
    const ap = this.h.fresh("mvap");
    this.h.emit(`${bp} = extractvalue %VerinMemView ${mv}, 0`);
    this.h.emit(`${ap} = getelementptr inbounds i8, ptr ${bp}, i64 ${off}`);
    if (spec.bigEndian) {
      const iTy = spec.bytes === 4 ? "i32" : "i64";
      const raw = this.h.fresh("mvfr");
      const sw = this.h.fresh("mvfs");
      const bc = this.h.fresh("mvfb");
      this.h.emit(`${raw} = load ${iTy}, ptr ${ap}, align 1`);
      this.h.emit(`${sw} = call ${iTy} @llvm.bswap.${iTy}(${iTy} ${raw})`);
      this.h.emit(`${bc} = bitcast ${iTy} ${sw} to ${spec.llTy}`);
      if (spec.llTy === "double") return bc;
      const d = this.h.fresh("mvfd");
      this.h.emit(`${d} = fpext float ${bc} to double`);
      return d;
    }
    const fv = this.h.fresh("mvfv");
    this.h.emit(`${fv} = load ${spec.llTy}, ptr ${ap}, align 1`);
    if (spec.llTy === "double") return fv;
    const d = this.h.fresh("mvfd");
    this.h.emit(`${d} = fpext float ${fv} to double`);
    return d;
  }

  // ===================== Num / Bool / Val / Stmt Hooks =====================

  tryEmitNum(e: Expr): string | null {
    if (!this.ctx.enabled) return null;
    if (e.kind === "prop") {
      const cs = this.getCStructDerefType(e.object);
      if (cs) {
        const { ptr, field } = this.emitCStructFieldPtr(e.object, e.prop);
        if (field.typeName === "f32") {
          const fv = this.h.fresh("csf32");
          const dv = this.h.fresh("csf64");
          this.h.emit(`${fv} = load float, ptr ${ptr}, align ${field.align}`);
          this.h.emit(`${dv} = fpext float ${fv} to double`);
          return dv;
        }
        if (field.typeName === "f64" || field.typeName === "float") {
          const dv = this.h.fresh("csf64");
          this.h.emit(`${dv} = load double, ptr ${ptr}, align ${field.align}`);
          return dv;
        }
      }
    }
    if (e.kind === "call") {
      if (e.callee.kind === "prop" && e.callee.prop === "read" && this.isPtrExpr(e.callee.object)) {
        const pt = this.getPtrPointee(e.callee.object);
        if (pt === "f32" || pt === "f64" || pt === "float") {
          const p = this.emitCPtr(e.callee.object);
          if (pt === "f32") {
            const fv = this.h.fresh("prf32");
            const dv = this.h.fresh("prf64");
            this.h.emit(`${fv} = load float, ptr ${p}, align 4`);
            this.h.emit(`${dv} = fpext float ${fv} to double`);
            return dv;
          }
          const dv = this.h.fresh("prf64");
          this.h.emit(`${dv} = load double, ptr ${p}, align 8`);
          return dv;
        }
      }
      if (e.callee.kind === "prop" && e.callee.object.kind === "prop" && e.callee.object.prop === "as" && this.isMemViewExpr(e.callee.object.object)) {
        const spec = ENDIAN_SPECS[e.callee.prop];
        if (spec && spec.isFloat) return this.emitMemViewReadFloat(e.callee.object.object, e.args[0]!, spec);
      }
      if (e.callee.kind === "ident") {
        const ef = this.ctx.externFns.get(e.callee.name);
        if (ef && (ef.returnType === "f32" || ef.returnType === "f64" || ef.returnType === "float")) {
          const res = this.emitExternCCall(ef, e.args);
          if (res.kind === "f64") return res.reg;
        }
        const cf = this.ctx.exportCFns.get(e.callee.name);
        if (cf && (cf.returnType === "f32" || cf.returnType === "f64" || cf.returnType === "float")) {
          const res = this.emitDirectCFnCall(cf.name, cf.params, cf.returnType, false, e.args);
          if (res.kind === "f64") return res.reg;
        }
      }
    }
    const i64v = this.tryEmitI64(e);
    if (i64v !== null) {
      const d = this.h.fresh("s2d");
      this.h.emit(`${d} = ${this.isUnsignedI64Expr(e) ? "uitofp" : "sitofp"} i64 ${i64v} to double`);
      return d;
    }
    return null;
  }

  tryEmitBool(e: Expr): string | null {
    if (!this.ctx.enabled) return null;
    if (e.kind === "binary" && (e.op === "==" || e.op === "!=")) {
      if (this.isPtrExpr(e.left) || this.isPtrExpr(e.right)) {
        const lp = this.emitCPtr(e.left);
        const rp = this.emitCPtr(e.right);
        const r = this.h.fresh("pcmp");
        this.h.emit(`${r} = icmp ${e.op === "==" ? "eq" : "ne"} ptr ${lp}, ${rp}`);
        return r;
      }
    }
    if (e.kind === "binary" && ["==", "!=", "<", "<=", ">", ">="].includes(e.op)) {
      if (this.isI64SysExpr(e.left) || this.isI64SysExpr(e.right)) {
        const l = this.emitSysI64(e.left);
        const r = this.emitSysI64(e.right);
        const uns = this.isUnsignedI64Expr(e.left) || this.isUnsignedI64Expr(e.right);
        const pred =
          e.op === "==" ? "eq"
          : e.op === "!=" ? "ne"
          : e.op === "<" ? (uns ? "ult" : "slt")
          : e.op === "<=" ? (uns ? "ule" : "sle")
          : e.op === ">" ? (uns ? "ugt" : "sgt")
          : uns ? "uge" : "sge";
        const c = this.h.fresh("ic64");
        this.h.emit(`${c} = icmp ${pred} i64 ${l}, ${r}`);
        return c;
      }
    }
    if (e.kind === "prop") {
      const cs = this.getCStructDerefType(e.object);
      if (cs) {
        const { ptr, field } = this.emitCStructFieldPtr(e.object, e.prop);
        if (field.typeName === "bool") {
          const b8 = this.h.fresh("csb8");
          const b1 = this.h.fresh("csb1");
          this.h.emit(`${b8} = load i8, ptr ${ptr}, align 1`);
          this.h.emit(`${b1} = icmp ne i8 ${b8}, 0`);
          return b1;
        }
      }
    }
    if (e.kind === "call" && e.callee.kind === "prop") {
      const p = e.callee.prop;
      // `m.try.lock()` -> bool
      if (p === "lock" && e.callee.object.kind === "prop" && e.callee.object.prop === "try" && this.getPtrPointee(e.callee.object.object) === "Mutex") {
        const mx = this.emitCPtr(e.callee.object.object);
        const r32 = this.h.fresh("mtl");
        const b1 = this.h.fresh("mtlb");
        this.h.emit(`${r32} = call i32 @verin_sys_mutex_try_lock(ptr ${mx})`);
        this.h.emit(`${b1} = icmp ne i32 ${r32}, 0`);
        return b1;
      }
      // `cv.wait(m, timeout: 100ms)` -> bool
      if (p === "wait" && this.getPtrPointee(e.callee.object) === "Cond") {
        const cv = this.emitCPtr(e.callee.object);
        const mx = this.emitCPtr(e.args[0]!);
        const toArg = e.namedArgs.find((na) => na.name === "timeout")?.value ?? e.args[1];
        const toMs = toArg ? this.emitSysI64(toArg) : "-1";
        const r32 = this.h.fresh("cvw");
        const b1 = this.h.fresh("cvwb");
        this.h.emit(`${r32} = call i32 @verin_sys_cond_wait(ptr ${cv}, ptr ${mx}, i64 ${toMs})`);
        this.h.emit(`${b1} = icmp ne i32 ${r32}, 0`);
        return b1;
      }
      // `Atomic[bool].load(order:)` / `.swap(v, order:)`
      if (p === "load" || p === "swap") {
        const at = this.emitAtomicTarget(e.callee.object);
        if (at && at.isBool) {
          const rawOrd = this.parseAtomicOrder(e.namedArgs.find((na) => na.name === "order")?.value);
          let b8: string;
          if (p === "load") {
            const ord = rawOrd === "release" ? "monotonic" : rawOrd === "acq_rel" ? "acquire" : rawOrd;
            b8 = this.h.fresh("abld");
            this.h.emit(`${b8} = load atomic i8, ptr ${at.ptr} ${ord}, align 1`);
          } else {
            const v = this.emitAtomicValArg(e.args[0]!, at);
            b8 = this.h.fresh("absw");
            this.h.emit(`${b8} = atomicrmw xchg ptr ${at.ptr}, i8 ${v} ${rawOrd}, align 1`);
          }
          const b1 = this.h.fresh("abb");
          this.h.emit(`${b1} = icmp ne i8 ${b8}, 0`);
          return b1;
        }
      }
      // `Atomic[T].cas(expected, desired, order:)` and `Atomic[T].cas.weak(expected, desired, order:)`
      const isCasStrong = p === "cas" && this.getAtomicElemType(e.callee.object) !== null;
      const isCasWeak =
        p === "weak" &&
        e.callee.object.kind === "prop" &&
        e.callee.object.prop === "cas" &&
        this.getAtomicElemType(e.callee.object.object) !== null;
      if (isCasStrong || isCasWeak) {
        const at = this.emitAtomicTarget(isCasWeak ? (e.callee.object as Extract<Expr, { kind: "prop" }>).object : e.callee.object)!;
        const succOrd = this.parseAtomicOrder(e.namedArgs.find((na) => na.name === "order")?.value);
        const failOrd = succOrd === "seq_cst" ? "seq_cst" : succOrd === "acq_rel" || succOrd === "acquire" ? "acquire" : "monotonic";
        const expV = this.emitAtomicValArg(e.args[0]!, at);
        const desV = this.emitAtomicValArg(e.args[1]!, at);
        const pair = this.h.fresh("cas");
        const ok = this.h.fresh("casok");
        this.h.emit(
          `${pair} = cmpxchg ${isCasWeak ? "weak " : ""}ptr ${at.ptr}, ${at.llTy} ${expV}, ${at.llTy} ${desV} ${succOrd} ${failOrd}, align ${at.align}`,
        );
        this.h.emit(`${ok} = extractvalue { ${at.llTy}, i1 } ${pair}, 1`);
        return ok;
      }
    }
    if (e.kind === "call" && e.callee.kind === "prop" && e.callee.prop === "null" && e.callee.object.kind === "prop" && e.callee.object.prop === "is" && this.isPtrExpr(e.callee.object.object)) {
      const p = this.emitCPtr(e.callee.object.object);
      const r = this.h.fresh("pnull");
      this.h.emit(`${r} = icmp eq ptr ${p}, null`);
      return r;
    }
    if (e.kind === "call" && e.callee.kind === "ident") {
      const ef = this.ctx.externFns.get(e.callee.name);
      if (ef?.returnType === "bool") {
        const res = this.emitExternCCall(ef, e.args);
        if (res.kind === "i1") return res.reg;
      }
    }
    return null;
  }

  tryEmitExpr(e: Expr): string | null {
    if (!this.ctx.enabled) return null;
    if (e.kind === "cstr") {
      const p = this.emitCPtr(e);
      const r = this.h.fresh("cspi");
      this.h.emit(`${r} = ptrtoint ptr ${p} to i64`);
      return r;
    }
    // Check `sys.ffi.*` / `sys.mem.*` / `MemView.write.*` / `Ptr.write` / `extern "C"` calls
    if (e.kind === "call") {
      const dp = dottedPath(e.callee);
      const op = dp?.join(".");
      if (op === "sys.ffi.cstr.with") {
        return this.emitWithCStr(e, "val");
      }
      if (op === "sys.ffi.cstr.free") {
        const p = this.emitCPtr(e.args[0]!);
        this.h.emit(`call void @verin_sys_cstr_free(ptr ${p})`);
        return VERIN_SYS_NULL_VAL;
      }
      if (op === "sys.ffi.cstr.read") {
        const p = this.emitCPtr(e.args[0]!);
        const maxArg = e.namedArgs.find((na) => na.name === "max")?.value ?? e.args[1];
        const maxLen = maxArg ? this.emitSysI64(maxArg) : "-1";
        const r = this.h.fresh("csr");
        this.h.emit(`${r} = call i64 @verin_sys_cstr_read(ptr %m, ptr ${p}, i64 ${maxLen})`);
        return r;
      }
      if (op === "sys.ffi.str.read") {
        const p = this.emitCPtr(e.args[0]!);
        const len = this.emitSysI64(e.args[1]!);
        const r = this.h.fresh("ssr");
        this.h.emit(`${r} = call i64 @verin_sys_str_read(ptr %m, ptr ${p}, i64 ${len})`);
        return r;
      }
      if (op === "sys.ffi.bytes.read") {
        const p = this.emitCPtr(e.args[0]!);
        const len = this.emitSysI64(e.args[1]!);
        const r = this.h.fresh("sbr");
        this.h.emit(`${r} = call i64 @verin_sys_bytes_read(ptr %m, ptr ${p}, i64 ${len})`);
        return r;
      }
      if (op === "sys.mem.free") {
        const p = this.emitCPtr(e.args[0]!);
        this.h.emit(`call void @verin_sys_mem_free(ptr ${p})`);
        return VERIN_SYS_NULL_VAL;
      }
      if (op === "sys.mem.unmap") {
        const mv = this.emitMemViewVal(e.args[0]!);
        const p = this.h.fresh("mup");
        const l = this.h.fresh("mul");
        const r = this.h.fresh("mur");
        this.h.emit(`${p} = extractvalue %VerinMemView ${mv}, 0`);
        this.h.emit(`${l} = extractvalue %VerinMemView ${mv}, 1`);
        this.h.emit(`${r} = call i32 @verin_sys_mem_unmap(ptr ${p}, i64 ${l})`);
        const d = this.h.fresh("mud");
        const b = this.h.fresh("mub");
        this.h.emit(`${d} = sitofp i32 ${r} to double`);
        this.h.emit(`${b} = call i64 @verin_box_f64(double ${d})`);
        return b;
      }
      if (op === "sys.mem.copy") {
        const dst = this.emitCPtr(e.args[0]!);
        const src = this.emitCPtr(e.args[1]!);
        const n = this.emitSysI64(e.args[2]!);
        this.h.emit(`call void @llvm.memcpy.p0.p0.i64(ptr ${dst}, ptr ${src}, i64 ${n}, i1 false)`);
        return VERIN_SYS_NULL_VAL;
      }
      if (op === "sys.mem.fill") {
        const dst = this.emitCPtr(e.args[0]!);
        const byte64 = this.emitSysI64(e.args[1]!);
        const b8 = this.h.fresh("mfb");
        const n = this.emitSysI64(e.args[2]!);
        this.h.emit(`${b8} = trunc i64 ${byte64} to i8`);
        this.h.emit(`call void @llvm.memset.p0.i64(ptr ${dst}, i8 ${b8}, i64 ${n}, i1 false)`);
        return VERIN_SYS_NULL_VAL;
      }
      if (op === "sys.mem.zero") {
        const dst = this.emitCPtr(e.args[0]!);
        const n = this.emitSysI64(e.args[1]!);
        this.h.emit(`call void @llvm.memset.p0.i64(ptr ${dst}, i8 0, i64 ${n}, i1 false)`);
        return VERIN_SYS_NULL_VAL;
      }
      if (op === "sys.thread.sleep") {
        const ms = this.emitSysI64(e.args[0]!);
        this.h.emit(`call void @verin_sys_thread_sleep_ms(i64 ${ms})`);
        return VERIN_SYS_NULL_VAL;
      }
      if (op === "sys.thread.yield") {
        this.h.emit(`call void @verin_sys_thread_yield()`);
        return VERIN_SYS_NULL_VAL;
      }
      if (op === "sys.thread.fence") {
        const rawOrd = this.parseAtomicOrder(e.namedArgs.find((na) => na.name === "order")?.value ?? e.args[0]);
        const ord = rawOrd === "monotonic" ? "acquire" : rawOrd;
        this.h.emit(`fence ${ord}`);
        return VERIN_SYS_NULL_VAL;
      }
      if (op === "sys.thread.name") {
        const { ptr, heapSlot } = this.emitThreadNameArg(e.args[0]!);
        this.h.emit(`call i32 @verin_sys_thread_set_name(ptr null, ptr ${ptr})`);
        this.emitFreeThreadNameHeap(heapSlot);
        return VERIN_SYS_NULL_VAL;
      }
      // `t.name("vcpu-0")`
      if (e.callee.kind === "prop" && e.callee.prop === "name" && this.getPtrPointee(e.callee.object) === "Thread") {
        const t = this.emitCPtr(e.callee.object);
        const { ptr, heapSlot } = this.emitThreadNameArg(e.args[0]!);
        this.h.emit(`call i32 @verin_sys_thread_set_name(ptr ${t}, ptr ${ptr})`);
        this.emitFreeThreadNameHeap(heapSlot);
        return VERIN_SYS_NULL_VAL;
      }
      // `Mutex` methods: `m.lock()`, `m.unlock()`, `m.free()`, `m.with(() => body)`
      if (e.callee.kind === "prop" && this.getPtrPointee(e.callee.object) === "Mutex") {
        const p = e.callee.prop;
        if (p === "lock") {
          const mx = this.emitCPtr(e.callee.object);
          this.h.emit(`call void @verin_sys_mutex_lock(ptr ${mx})`);
          return VERIN_SYS_NULL_VAL;
        }
        if (p === "unlock") {
          const mx = this.emitCPtr(e.callee.object);
          this.h.emit(`call void @verin_sys_mutex_unlock(ptr ${mx})`);
          return VERIN_SYS_NULL_VAL;
        }
        if (p === "free") {
          const mx = this.emitCPtr(e.callee.object);
          this.h.emit(`call void @verin_sys_mutex_free(ptr ${mx})`);
          return VERIN_SYS_NULL_VAL;
        }
        if (p === "with" && e.args[0]?.kind === "lambda") {
          const mx = this.emitCPtr(e.callee.object);
          this.h.emit(`call void @verin_sys_mutex_lock(ptr ${mx})`);
          const bodyVal = this.h.emitExpr(e.args[0]!.body);
          this.h.emit(`call void @verin_sys_mutex_unlock(ptr ${mx})`);
          return bodyVal;
        }
      }
      // `Cond` methods: `cv.free()`, `cv.notify.one()`, `cv.notify.all()`
      if (e.callee.kind === "prop" && e.callee.prop === "free" && this.getPtrPointee(e.callee.object) === "Cond") {
        const cv = this.emitCPtr(e.callee.object);
        this.h.emit(`call void @verin_sys_cond_free(ptr ${cv})`);
        return VERIN_SYS_NULL_VAL;
      }
      if (
        e.callee.kind === "prop" &&
        (e.callee.prop === "one" || e.callee.prop === "all") &&
        e.callee.object.kind === "prop" &&
        e.callee.object.prop === "notify" &&
        this.getPtrPointee(e.callee.object.object) === "Cond"
      ) {
        const cv = this.emitCPtr(e.callee.object.object);
        const fnSym = e.callee.prop === "one" ? "@verin_sys_cond_notify_one" : "@verin_sys_cond_notify_all";
        this.h.emit(`call void ${fnSym}(ptr ${cv})`);
        return VERIN_SYS_NULL_VAL;
      }
      // `Atomic[T].store(v, order:)`
      if (e.callee.kind === "prop" && e.callee.prop === "store") {
        const at = this.emitAtomicTarget(e.callee.object);
        if (at) {
          const rawOrd = this.parseAtomicOrder(e.namedArgs.find((na) => na.name === "order")?.value);
          const ord = rawOrd === "acquire" ? "monotonic" : rawOrd === "acq_rel" ? "release" : rawOrd;
          const v = this.emitAtomicValArg(e.args[0]!, at);
          this.h.emit(`store atomic ${at.llTy} ${v}, ptr ${at.ptr} ${ord}, align ${at.align}`);
          return VERIN_SYS_NULL_VAL;
        }
      }
      // `v.write.<type>(off, val)`
      if (e.callee.kind === "prop" && e.callee.object.kind === "prop" && e.callee.object.prop === "write" && this.isMemViewExpr(e.callee.object.object)) {
        const spec = ENDIAN_SPECS[e.callee.prop];
        if (spec) {
          this.emitMemViewWrite(e.callee.object.object, e.args[0]!, e.args[1]!, spec);
          return VERIN_SYS_NULL_VAL;
        }
      }
      // `v.volatile.write.<u8|u16|u32|u64>(off, val)`
      if (
        e.callee.kind === "prop" &&
        e.callee.object.kind === "prop" &&
        e.callee.object.prop === "write" &&
        e.callee.object.object.kind === "prop" &&
        e.callee.object.object.prop === "volatile" &&
        this.isMemViewExpr(e.callee.object.object.object)
      ) {
        const vspec = VOLATILE_SPECS[e.callee.prop];
        if (vspec) {
          const mv = this.emitMemViewVal(e.callee.object.object.object);
          const bp = this.h.fresh("mvwp");
          const off = this.emitSysI64(e.args[0]!);
          const ap = this.h.fresh("mvwa");
          const v64 = this.emitSysI64(e.args[1]!);
          this.h.emit(`${bp} = extractvalue %VerinMemView ${mv}, 0`);
          this.h.emit(`${ap} = getelementptr inbounds i8, ptr ${bp}, i64 ${off}`);
          if (vspec.llTy === "i64") {
            this.h.emit(`store volatile i64 ${v64}, ptr ${ap}, align 8`);
          } else {
            const tr = this.h.fresh("mvwt");
            this.h.emit(`${tr} = trunc i64 ${v64} to ${vspec.llTy}`);
            this.h.emit(`store volatile ${vspec.llTy} ${tr}, ptr ${ap}, align ${vspec.bytes}`);
          }
          return VERIN_SYS_NULL_VAL;
        }
      }
      // `p.write(val)` / `p.volatile.write(val)`
      if (e.callee.kind === "prop" && e.callee.prop === "write") {
        if (this.isPtrExpr(e.callee.object)) {
          const ptr = this.emitCPtr(e.callee.object);
          const pt = this.getPtrPointee(e.callee.object) ?? "u8";
          const info = getCTypeInfo(pt, this.ctx.cStructs, this.ctx.cLayouts);
          this.storeCValueToPtr(ptr, pt, info.align, e.args[0]!);
          return VERIN_SYS_NULL_VAL;
        }
        if (e.callee.object.kind === "prop" && e.callee.object.prop === "volatile" && this.isPtrExpr(e.callee.object.object)) {
          const ptr = this.emitCPtr(e.callee.object.object);
          const pt = this.getPtrPointee(e.callee.object.object) ?? "u32";
          const info = getCTypeInfo(pt, this.ctx.cStructs, this.ctx.cLayouts);
          const v64 = this.emitSysI64(e.args[0]!);
          if (info.llvmType === "i64") {
            this.h.emit(`store volatile i64 ${v64}, ptr ${ptr}, align 8`);
          } else {
            const tr = this.h.fresh("pvw");
            this.h.emit(`${tr} = trunc i64 ${v64} to ${info.llvmType}`);
            this.h.emit(`store volatile ${info.llvmType} ${tr}, ptr ${ptr}, align ${info.align}`);
          }
          return VERIN_SYS_NULL_VAL;
        }
      }
      // Void `extern "C"` call
      if (e.callee.kind === "ident" && this.ctx.externFns.has(e.callee.name)) {
        const ef = this.ctx.externFns.get(e.callee.name)!;
        const res = this.emitExternCCall(ef, e.args);
        if (res.kind === "void") return VERIN_SYS_NULL_VAL;
        if (res.kind === "i1") return this.h.emitBoxBool(res.reg);
        if (res.kind === "f64") {
          const b = this.h.fresh("cfb");
          this.h.emit(`${b} = call i64 @verin_box_f64(double ${res.reg})`);
          return b;
        }
        if (res.kind === "i64") {
          const d = this.h.fresh("cid");
          const b = this.h.fresh("cib");
          const uns = ef.returnType ? UNSIGNED_INT_TYPES.has(ef.returnType.trim()) : false;
          this.h.emit(`${d} = ${uns ? "uitofp" : "sitofp"} i64 ${res.reg} to double`);
          this.h.emit(`${b} = call i64 @verin_box_f64(double ${d})`);
          return b;
        }
        if (res.kind === "ptr" || res.kind === "structPtr") {
          const pi = this.h.fresh("cpi");
          this.h.emit(`${pi} = ptrtoint ptr ${res.reg} to i64`);
          return pi;
        }
      }
      if (e.callee.kind === "ident" && this.ctx.exportCFns.has(e.callee.name)) {
        const cf = this.ctx.exportCFns.get(e.callee.name)!;
        const res = this.emitDirectCFnCall(cf.name, cf.params, cf.returnType, false, e.args);
        if (res.kind === "void") return VERIN_SYS_NULL_VAL;
        if (res.kind === "i1") return this.h.emitBoxBool(res.reg);
        if (res.kind === "f64") {
          const b = this.h.fresh("cfb");
          this.h.emit(`${b} = call i64 @verin_box_f64(double ${res.reg})`);
          return b;
        }
        if (res.kind === "i64") {
          const d = this.h.fresh("cid");
          const b = this.h.fresh("cib");
          this.h.emit(`${d} = sitofp i64 ${res.reg} to double`);
          this.h.emit(`${b} = call i64 @verin_box_f64(double ${d})`);
          return b;
        }
      }
    }
    const nb = this.tryEmitBool(e);
    if (nb !== null) return this.h.emitBoxBool(nb);
    const nn = this.tryEmitNum(e);
    if (nn !== null) {
      const b = this.h.fresh("snb");
      this.h.emit(`${b} = call i64 @verin_box_f64(double ${nn})`);
      return b;
    }
    return null;
  }

  private emitMemViewWrite(mvExpr: Expr, offExpr: Expr, valExpr: Expr, spec: EndianSpec): void {
    const mv = this.emitMemViewVal(mvExpr);
    const bp = this.h.fresh("mvwp");
    const off = this.emitSysI64(offExpr);
    const ap = this.h.fresh("mvwa");
    this.h.emit(`${bp} = extractvalue %VerinMemView ${mv}, 0`);
    this.h.emit(`${ap} = getelementptr inbounds i8, ptr ${bp}, i64 ${off}`);
    if (spec.isFloat) {
      let fv = this.h.emitNumExpr(valExpr);
      if (spec.llTy === "float") {
        const f32 = this.h.fresh("mvf32");
        this.h.emit(`${f32} = fptrunc double ${fv} to float`);
        fv = f32;
      }
      if (spec.bigEndian) {
        const iTy = spec.bytes === 4 ? "i32" : "i64";
        const bc = this.h.fresh("mvfbc");
        const sw = this.h.fresh("mvfsw");
        this.h.emit(`${bc} = bitcast ${spec.llTy} ${fv} to ${iTy}`);
        this.h.emit(`${sw} = call ${iTy} @llvm.bswap.${iTy}(${iTy} ${bc})`);
        this.h.emit(`store ${iTy} ${sw}, ptr ${ap}, align 1`);
      } else {
        this.h.emit(`store ${spec.llTy} ${fv}, ptr ${ap}, align 1`);
      }
      return;
    }
    const v64 = this.emitSysI64(valExpr);
    let val = v64;
    if (spec.llTy !== "i64") {
      const tr = this.h.fresh("mvwt");
      this.h.emit(`${tr} = trunc i64 ${v64} to ${spec.llTy}`);
      val = tr;
    }
    if (spec.bigEndian && spec.bytes > 1) {
      const sw = this.h.fresh("mvsw");
      this.h.emit(`${sw} = call ${spec.llTy} @llvm.bswap.${spec.llTy}(${spec.llTy} ${val})`);
      val = sw;
    }
    this.h.emit(`store ${spec.llTy} ${val}, ptr ${ap}, align 1`);
  }

  private emitWithCStr(e: Extract<Expr, { kind: "call" }>, wantKind: "val" | "i64"): string {
    const strExpr = e.args[0]!;
    const cb = e.args[1]!;
    if (cb.kind !== "lambda" || cb.params.length < 1) {
      throw new Error("sys.ffi.cstr.with(s, p => ...) requires a callback lambda");
    }
    const sv = this.h.emitExpr(strExpr);
    const stackBuf = this.h.allocaSlot("[512 x i8]", "csw_buf_", 1);
    const heapSlot = this.h.allocaSlot("ptr", "csw_hp_", 8);
    this.h.emit(`store ptr null, ptr ${heapSlot}, align 8`);
    const cptr = this.h.fresh("csw_p");
    this.h.emit(`${cptr} = call ptr @verin_sys_cstr_with_prep(ptr %m, i64 ${sv}, ptr ${stackBuf}, i32 512, ptr ${heapSlot})`);
    const paramSlot = this.h.allocaSlot("ptr", `csw_${cb.params[0]}_`, 8);
    this.h.emit(`store ptr ${cptr}, ptr ${paramSlot}, align 8`);

    const pName = cb.params[0]!;
    const prevPtr = this.ptrSlots.get(pName);
    this.ptrSlots.set(pName, { ptr: paramSlot, pointee: "u8" });
    const res = wantKind === "i64" ? this.emitSysI64(cb.body) : this.h.emitExpr(cb.body);
    if (prevPtr) this.ptrSlots.set(pName, prevPtr);
    else this.ptrSlots.delete(pName);

    const hp = this.h.fresh("csw_hv");
    const needFree = this.h.fresh("csw_nf");
    const freeLbl = this.h.freshLabel("csw_free");
    const doneLbl = this.h.freshLabel("csw_done");
    this.h.emit(`${hp} = load ptr, ptr ${heapSlot}, align 8`);
    this.h.emit(`${needFree} = icmp ne ptr ${hp}, null`);
    this.h.emitTerm(`br i1 ${needFree}, label %${freeLbl}, label %${doneLbl}`);
    this.h.label(freeLbl);
    this.h.emit(`call void @verin_sys_cstr_free(ptr ${hp})`);
    this.h.emitTerm(`br label %${doneLbl}`);
    this.h.label(doneLbl);
    return res;
  }

  // ===================== Extern "C" & Export "C" Call Emission =====================

  emitExternCCall(ef: ExternFnDecl, args: Expr[]) {
    return this.emitDirectCFnCall(ef.symbol, ef.params, ef.returnType, ef.variadic, args);
  }

  emitDirectCFnCall(
    symbol: string,
    params: Array<{ name: string; typeName?: string; mutable?: boolean }>,
    returnType: string | undefined,
    variadic: boolean | undefined,
    args: Expr[],
  ): { kind: "void" } | { kind: "i64" | "f64" | "i1" | "ptr" | "structPtr"; reg: string } {
    const retLow = lowerCReturn(returnType, this.ctx.cStructs, this.ctx.arch, this.ctx.cLayouts);
    const callArgs: string[] = [];
    const postWritebacks: Array<() => void> = [];
    let sretSlot: string | undefined;

    if (retLow.kind === "sret") {
      sretSlot = this.h.allocaSlot(retLow.llvmStructType, "csret_", retLow.align);
      callArgs.push(`ptr sret(${retLow.llvmStructType}) align ${retLow.align} ${sretSlot}`);
    }

    for (let i = 0; i < params.length; i++) {
      const p = params[i]!;
      const argE = args[i]!;
      const tn = (p.typeName ?? "i64").trim();

      // `var` out-parameter: pass pointer to local storage + write back scalar if needed
      if (p.mutable) {
        if (argE.kind === "ident" && this.cStructSlots.has(argE.name)) {
          callArgs.push(`ptr ${this.cStructSlots.get(argE.name)!.ptr}`);
          continue;
        }
        if (argE.kind === "ident" && this.ptrSlots.has(argE.name)) {
          callArgs.push(`ptr ${this.ptrSlots.get(argE.name)!.ptr}`);
          continue;
        }
        const info = getCTypeInfo(tn, this.ctx.cStructs, this.ctx.cLayouts);
        const tmp = this.h.allocaSlot(info.llvmType, `cout_${i}_`, info.align);
        this.storeCValueToPtr(tmp, tn, info.align, argE);
        callArgs.push(`ptr ${tmp}`);
        if (argE.kind === "ident") {
          const varName = argE.name;
          postWritebacks.push(() => {
            if (isCPointerType(tn)) {
              const pVal = this.h.fresh("coutp");
              this.h.emit(`${pVal} = load ptr, ptr ${tmp}, align 8`);
              let ps = this.ptrSlots.get(varName);
              if (!ps) {
                ps = { ptr: this.h.allocaSlot("ptr", `cp_${varName}_`, 8), pointee: unwrapCPointerPointee(tn) ?? undefined };
                this.ptrSlots.set(varName, ps);
              }
              this.h.emit(`store ptr ${pVal}, ptr ${ps.ptr}, align 8`);
            } else if (this.i64Slots.has(varName)) {
              const iv = this.loadCScalarAsI64(tmp, tn, info.align);
              this.h.emit(`store i64 ${iv}, ptr ${this.i64Slots.get(varName)!.ptr}, align 8`);
            } else {
              const loc = this.h.getLocalSlot(varName);
              if (loc) {
                const iv = this.loadCScalarAsI64(tmp, tn, info.align);
                if (loc.ty === "i64") {
                  this.h.emit(`store i64 ${iv}, ptr ${loc.ptr}, align 8`);
                } else if (loc.ty === "f64") {
                  const d = this.h.fresh("coutd");
                  this.h.emit(`${d} = ${UNSIGNED_INT_TYPES.has(tn) ? "uitofp" : "sitofp"} i64 ${iv} to double`);
                  this.h.emit(`store double ${d}, ptr ${loc.ptr}, align 8`);
                } else if (loc.ty === "val") {
                  const d = this.h.fresh("coutd");
                  const b = this.h.fresh("coutb");
                  this.h.emit(`${d} = ${UNSIGNED_INT_TYPES.has(tn) ? "uitofp" : "sitofp"} i64 ${iv} to double`);
                  this.h.emit(`${b} = call i64 @verin_box_f64(double ${d})`);
                  this.h.emit(`store i64 ${b}, ptr ${loc.ptr}, align 8`);
                }
              }
            }
          });
        }
        continue;
      }

      const pLow = lowerCParam(tn, this.ctx.cStructs, this.ctx.arch, this.ctx.cLayouts);
      this.emitLoweredCArg(tn, pLow, argE, callArgs);
    }

    // Extra variadic arguments (if any)
    if (variadic && args.length > params.length) {
      for (let i = params.length; i < args.length; i++) {
        const a = args[i]!;
        if (this.isPtrExpr(a)) {
          callArgs.push(`ptr ${this.emitCPtr(a)}`);
        } else {
          callArgs.push(`i64 ${this.emitSysI64(a)}`);
        }
      }
    }

    const retTy = retLow.kind === "direct" ? retLow.llvmType : "void";
    const fnSigSuffix = variadic
      ? `(${formatCFunctionDecl(symbol, params, returnType, variadic, this.ctx).split("(")[1]}`
      : "";
    const callCallee = variadic ? `${retTy} ${fnSigSuffix} @${symbol}` : `${retTy} @${symbol}`;

    let rawRet: string | undefined;
    if (retTy === "void") {
      this.h.emit(`call ${callCallee}(${callArgs.join(", ")})`);
    } else {
      rawRet = this.h.fresh("cret");
      this.h.emit(`${rawRet} = call ${callCallee}(${callArgs.join(", ")})`);
    }
    for (const wb of postWritebacks) wb();

    if (retLow.kind === "void") return { kind: "void" };
    if (retLow.kind === "sret") return { kind: "structPtr", reg: sretSlot! };

    const rt = (returnType ?? "").trim();
    if (retLow.isStructCoerce) {
      const layout = this.ctx.cLayouts.get(rt)!;
      const dst = this.h.allocaSlot(layout.llvmTypeName, `csr_${layout.name}_`, Math.max(8, layout.align));
      if (retLow.llvmType.startsWith("{")) {
        // 2-reg SysV struct return `{ T0, T1 }`
        const inner = retLow.llvmType.slice(1, -1).trim();
        const [t0, t1] = inner.split(",").map((s) => s.trim()) as [string, string];
        const r0 = this.h.fresh("csr0");
        const r1 = this.h.fresh("csr1");
        const p1 = this.h.fresh("csp1");
        this.h.emit(`${r0} = extractvalue ${retLow.llvmType} ${rawRet}, 0`);
        this.h.emit(`${r1} = extractvalue ${retLow.llvmType} ${rawRet}, 1`);
        this.h.emit(`store ${t0} ${r0}, ptr ${dst}, align 1`);
        this.h.emit(`${p1} = getelementptr inbounds i8, ptr ${dst}, i64 8`);
        this.h.emit(`store ${t1} ${r1}, ptr ${p1}, align 1`);
      } else {
        // Single register (or ARM64 `[2 x i64]` / `[N x float]`) -> store into padded temp then memcpy `layout.size`
        const tmp = this.h.allocaSlot(retLow.llvmType, "csrt_", 16);
        this.h.emit(`store ${retLow.llvmType} ${rawRet}, ptr ${tmp}, align 8`);
        this.h.emit(`call void @llvm.memcpy.p0.p0.i64(ptr align ${layout.align} ${dst}, ptr align 8 ${tmp}, i64 ${layout.size}, i1 false)`);
      }
      return { kind: "structPtr", reg: dst };
    }
    if (isCPointerType(rt)) return { kind: "ptr", reg: rawRet! };
    if (rt === "bool") return { kind: "i1", reg: rawRet! };
    if (rt === "f32") {
      const d = this.h.fresh("crfd");
      this.h.emit(`${d} = fpext float ${rawRet} to double`);
      return { kind: "f64", reg: d };
    }
    if (rt === "f64" || rt === "float") return { kind: "f64", reg: rawRet! };
    if (retLow.llvmType === "i64") return { kind: "i64", reg: rawRet! };
    const ext = this.h.fresh("crex");
    const op = UNSIGNED_INT_TYPES.has(rt) ? "zext" : "sext";
    this.h.emit(`${ext} = ${op} ${retLow.llvmType} ${rawRet} to i64`);
    return { kind: "i64", reg: ext };
  }

  private emitLoweredCArg(typeName: string, pLow: CParamLowering, argE: Expr, outArgs: string[]): void {
    const tn = typeName.trim();
    if (pLow.kind === "byval") {
      const src = this.emitCStructAddr(argE);
      outArgs.push(`ptr byval(${pLow.llvmStructType}) align ${pLow.align} ${src}`);
      return;
    }
    if (pLow.kind === "indirect") {
      // ARM64 AAPCS64 >16B non-HFA: caller passes pointer to a temp copy
      const src = this.emitCStructAddr(argE);
      const copy = this.h.allocaSlot(pLow.llvmStructType, "cind_", pLow.align);
      this.h.emit(`call void @llvm.memcpy.p0.p0.i64(ptr align ${pLow.align} ${copy}, ptr align ${pLow.align} ${src}, i64 ${pLow.size}, i1 false)`);
      outArgs.push(`ptr ${copy}`);
      return;
    }
    if (pLow.isStructCoerce) {
      const src = this.emitCStructAddr(argE);
      const sz = pLow.structSize ?? 16;
      // Copy into 16-byte zeroed aligned temp so register-width loads (e.g. [2 x i64] for 12B) never read OOB!
      const tmp = this.h.allocaSlot("[16 x i8]", "cco_", 16);
      this.h.emit(`call void @llvm.memset.p0.i64(ptr align 16 ${tmp}, i8 0, i64 16, i1 false)`);
      this.h.emit(`call void @llvm.memcpy.p0.p0.i64(ptr align 16 ${tmp}, ptr align 1 ${src}, i64 ${sz}, i1 false)`);
      if (pLow.llvmTypes.length === 1) {
        const ty = pLow.llvmTypes[0]!;
        const r = this.h.fresh("cca");
        this.h.emit(`${r} = load ${ty}, ptr ${tmp}, align 8`);
        outArgs.push(`${ty} ${r}`);
      } else {
        const [t0, t1] = pLow.llvmTypes as [string, string];
        const r0 = this.h.fresh("cca0");
        const p1 = this.h.fresh("ccp1");
        const r1 = this.h.fresh("cca1");
        this.h.emit(`${r0} = load ${t0}, ptr ${tmp}, align 8`);
        this.h.emit(`${p1} = getelementptr inbounds i8, ptr ${tmp}, i64 8`);
        this.h.emit(`${r1} = load ${t1}, ptr ${p1}, align 8`);
        outArgs.push(`${t0} ${r0}`, `${t1} ${r1}`);
      }
      return;
    }
    // Plain scalar / pointer arg
    const llTy = pLow.llvmTypes[0]!;
    if (llTy === "ptr") {
      outArgs.push(`ptr ${this.emitCPtr(argE)}`);
    } else if (llTy === "i1") {
      outArgs.push(`i1 ${this.h.emitBoolExpr(argE)}`);
    } else if (llTy === "float") {
      const d = this.h.emitNumExpr(argE);
      const f = this.h.fresh("caf");
      this.h.emit(`${f} = fptrunc double ${d} to float`);
      outArgs.push(`float ${f}`);
    } else if (llTy === "double") {
      outArgs.push(`double ${this.h.emitNumExpr(argE)}`);
    } else if (llTy === "i64") {
      outArgs.push(`i64 ${this.emitSysI64(argE)}`);
    } else {
      const iv = this.emitSysI64(argE);
      const tr = this.h.fresh("cat");
      this.h.emit(`${tr} = trunc i64 ${iv} to ${llTy}`);
      outArgs.push(`${llTy} ${tr}`);
    }
  }

  // ===================== Statement Hooks (assign / index_assign / return) =====================

  tryEmitAssign(stmt: Extract<Stmt, { kind: "assign" }>): boolean {
    if (!this.ctx.enabled) return false;
    const tn = stmt.typeName?.trim();

    // 1. MemView assignment
    if (stmt.op === "=" && (tn === "MemView" || this.isMemViewExpr(stmt.value) || this.memViewSlots.has(stmt.name))) {
      const mv = this.emitMemViewVal(stmt.value);
      let slot = this.memViewSlots.get(stmt.name);
      if (!slot) {
        slot = this.h.allocaSlot("%VerinMemView", `mv_${stmt.name}_`, 8);
        this.memViewSlots.set(stmt.name, slot);
      }
      this.h.emit(`store %VerinMemView ${mv}, ptr ${slot}, align 8`);
      return true;
    }

    // 2. struct(c) assignment
    const csn = (tn && this.ctx.cLayouts.has(tn) ? tn : null) ?? this.getCStructExprType(stmt.value) ?? this.cStructSlots.get(stmt.name)?.layout.name ?? null;
    if (stmt.op === "=" && csn) {
      const layout = this.ctx.cLayouts.get(csn)!;
      const src = this.emitCStructAddr(stmt.value);
      let entry = this.cStructSlots.get(stmt.name);
      if (!entry) {
        const ptr = this.h.allocaSlot(layout.llvmTypeName, `cs_${stmt.name}_`, layout.align);
        entry = { ptr, layout };
        this.cStructSlots.set(stmt.name, entry);
      }
      if (src !== entry.ptr) {
        this.h.emit(`call void @llvm.memcpy.p0.p0.i64(ptr align ${layout.align} ${entry.ptr}, ptr align ${layout.align} ${src}, i64 ${layout.size}, i1 false)`);
      }
      return true;
    }

    // 2b. Standalone `Atomic[T]` local (`a: Atomic[u64] = 0` or `a = sys.thread.atomic.u64(0)`)
    const atomicTn = tn ? parseAtomicType(tn) : null;
    const atomicCallElem =
      stmt.value.kind === "call"
        ? (() => {
            const dp = dottedPath(stmt.value.callee);
            if (dp && dp.length === 4 && dp[0] === "sys" && dp[1] === "thread" && dp[2] === "atomic") {
              return parseAtomicType(`Atomic[${dp[3]!}]`);
            }
            return null;
          })()
        : null;
    const effAtomic = atomicTn ?? atomicCallElem;
    if (stmt.op === "=" && effAtomic) {
      const info = getCTypeInfo(effAtomic, this.ctx.cStructs, this.ctx.cLayouts);
      let entry = this.atomicSlots.get(stmt.name);
      if (!entry) {
        const ptr = this.h.allocaSlot(info.llvmType, `at_${stmt.name}_`, info.align);
        entry = { ptr, elemType: effAtomic };
        this.atomicSlots.set(stmt.name, entry);
      }
      const initExpr = atomicCallElem && stmt.value.kind === "call" ? stmt.value.args[0] : stmt.value;
      if (initExpr) {
        this.storeCValueToPtr(entry.ptr, effAtomic, info.align, initExpr);
      } else {
        this.h.emit(`store ${info.llvmType} 0, ptr ${entry.ptr}, align ${info.align}`);
      }
      return true;
    }

    // 3. Ptr[T] / PtrMut[T] / FnPtr[...] / Thread / Mutex / Cond assignment
    if (stmt.op === "=" && ((tn && isCPointerType(tn)) || this.isPtrExpr(stmt.value) || this.ptrSlots.has(stmt.name))) {
      const p = this.emitCPtr(stmt.value);
      let entry = this.ptrSlots.get(stmt.name);
      const pointee =
        (tn ? (isSysThreadHandleType(tn) ? tn : unwrapCPointerPointee(tn) ?? undefined) : undefined) ??
        this.getPtrPointee(stmt.value);
      if (!entry) {
        entry = { ptr: this.h.allocaSlot("ptr", `cp_${stmt.name}_`, 8), pointee };
        this.ptrSlots.set(stmt.name, entry);
      } else if (pointee && !entry.pointee) {
        entry.pointee = pointee;
      }
      this.h.emit(`store ptr ${p}, ptr ${entry.ptr}, align 8`);
      return true;
    }

    // 4. Exact unboxed 64-bit integer local (`i64`/`u64`/`isize`/`usize` or sys i64 expr)
    const wantI64 =
      (tn !== undefined && INT64_TYPE_NAMES.has(tn)) ||
      this.i64Slots.has(stmt.name) ||
      (stmt.op === "=" && !this.h.getLocalSlot(stmt.name) && this.isI64SysExpr(stmt.value));
    if (wantI64) {
      const rhs = this.emitSysI64(stmt.value);
      let entry = this.i64Slots.get(stmt.name);
      if (!entry) {
        const unsigned = tn === "u64" || tn === "usize" || this.isUnsignedI64Expr(stmt.value);
        entry = { ptr: this.h.allocaSlot("i64", `s64_${stmt.name}_`, 8), unsigned };
        this.i64Slots.set(stmt.name, entry);
      }
      if (stmt.op === "=") {
        this.h.emit(`store i64 ${rhs}, ptr ${entry.ptr}, align 8`);
      } else {
        const cur = this.h.fresh("s64c");
        const upd = this.h.fresh("s64u");
        this.h.emit(`${cur} = load i64, ptr ${entry.ptr}, align 8`);
        this.h.emit(`${upd} = ${stmt.op === "+=" ? "add" : "sub"} i64 ${cur}, ${rhs}`);
        this.h.emit(`store i64 ${upd}, ptr ${entry.ptr}, align 8`);
      }
      return true;
    }

    return false;
  }

  tryEmitIndexAssign(stmt: Extract<Stmt, { kind: "index_assign" }>): boolean {
    if (!this.ctx.enabled) return false;
    // `s.field = val` on `struct(c)` or `PtrMut[struct(c)]` (represented as index_assign with string literal index)
    if (
      stmt.index.kind === "string" &&
      stmt.index.parts.length === 1 &&
      stmt.index.parts[0]!.kind === "text" &&
      this.getCStructDerefType(stmt.target) !== null
    ) {
      const fieldName = stmt.index.parts[0]!.value;
      const { ptr, field } = this.emitCStructFieldPtr(stmt.target, fieldName);
      if (stmt.op === "=") {
        this.storeCValueToPtr(ptr, field.typeName, field.align, stmt.value);
      } else {
        const cur = this.loadCScalarAsI64(ptr, field.typeName, field.align);
        const rhs = this.emitSysI64(stmt.value);
        const upd = this.h.fresh("csupd");
        this.h.emit(`${upd} = ${stmt.op === "+=" ? "add" : "sub"} i64 ${cur}, ${rhs}`);
        const info = getCTypeInfo(field.typeName, this.ctx.cStructs, this.ctx.cLayouts);
        if (info.llvmType === "i64") {
          this.h.emit(`store i64 ${upd}, ptr ${ptr}, align ${field.align}`);
        } else {
          const tr = this.h.fresh("cstr");
          this.h.emit(`${tr} = trunc i64 ${upd} to ${info.llvmType}`);
          this.h.emit(`store ${info.llvmType} ${tr}, ptr ${ptr}, align ${field.align}`);
        }
      }
      return true;
    }
    // `s.arr[i] = val` on fixed array field of `struct(c)` or `PtrMut[struct(c)]`
    if (stmt.target.kind === "prop" && this.getCStructDerefType(stmt.target.object) !== null) {
      const { ptr, field } = this.emitCStructFieldPtr(stmt.target.object, stmt.target.prop);
      const arr = parseCFixedArrayType(field.typeName);
      if (arr) {
        const elemInfo = getCTypeInfo(arr.elemType, this.ctx.cStructs, this.ctx.cLayouts);
        const idx = this.emitSysI64(stmt.index);
        const ep = this.h.fresh("csae");
        this.h.emit(`${ep} = getelementptr inbounds [${arr.count} x ${elemInfo.llvmType}], ptr ${ptr}, i64 0, i64 ${idx}`);
        this.storeCValueToPtr(ep, arr.elemType, Math.min(field.align, elemInfo.align), stmt.value);
        return true;
      }
    }
    return false;
  }

  /** Emits a C-ABI `return` statement inside an `export "C" fn`. */
  tryEmitExportCReturn(value: Expr | undefined): boolean {
    if (!this.exportCReturn) return false;
    const { returnType, retLow, sretPtr } = this.exportCReturn;
    if (retLow.kind === "void") {
      this.h.emitDefers();
      this.h.emitTerm("ret void");
      return true;
    }
    if (!value) {
      this.h.emitDefers();
      if (retLow.kind === "sret") this.h.emitTerm("ret void");
      else this.h.emitTerm(`ret ${retLow.llvmType} zeroinitializer`);
      return true;
    }
    const rt = (returnType ?? "").trim();
    if (retLow.kind === "sret") {
      const src = this.emitCStructAddr(value);
      this.h.emit(`call void @llvm.memcpy.p0.p0.i64(ptr align ${retLow.align} ${sretPtr}, ptr align ${retLow.align} ${src}, i64 ${retLow.size}, i1 false)`);
      this.h.emitDefers();
      this.h.emitTerm("ret void");
      return true;
    }
    if (retLow.isStructCoerce) {
      const src = this.emitCStructAddr(value);
      const sz = retLow.structSize ?? 16;
      const tmp = this.h.allocaSlot("[16 x i8]", "ecrt_", 16);
      this.h.emit(`call void @llvm.memset.p0.i64(ptr align 16 ${tmp}, i8 0, i64 16, i1 false)`);
      this.h.emit(`call void @llvm.memcpy.p0.p0.i64(ptr align 16 ${tmp}, ptr align 1 ${src}, i64 ${sz}, i1 false)`);
      if (retLow.llvmType.startsWith("{")) {
        const [t0, t1] = retLow.llvmType.slice(1, -1).split(",").map((s) => s.trim()) as [string, string];
        const r0 = this.h.fresh("ecr0");
        const p1 = this.h.fresh("ecp1");
        const r1 = this.h.fresh("ecr1");
        const a0 = this.h.fresh("eca0");
        const a1 = this.h.fresh("eca1");
        this.h.emit(`${r0} = load ${t0}, ptr ${tmp}, align 8`);
        this.h.emit(`${p1} = getelementptr inbounds i8, ptr ${tmp}, i64 8`);
        this.h.emit(`${r1} = load ${t1}, ptr ${p1}, align 8`);
        this.h.emit(`${a0} = insertvalue ${retLow.llvmType} undef, ${t0} ${r0}, 0`);
        this.h.emit(`${a1} = insertvalue ${retLow.llvmType} ${a0}, ${t1} ${r1}, 1`);
        this.h.emitDefers();
        this.h.emitTerm(`ret ${retLow.llvmType} ${a1}`);
      } else {
        const rv = this.h.fresh("ecrv");
        this.h.emit(`${rv} = load ${retLow.llvmType}, ptr ${tmp}, align 8`);
        this.h.emitDefers();
        this.h.emitTerm(`ret ${retLow.llvmType} ${rv}`);
      }
      return true;
    }
    if (isCPointerType(rt)) {
      const pv = this.emitCPtr(value);
      this.h.emitDefers();
      this.h.emitTerm(`ret ptr ${pv}`);
      return true;
    }
    if (rt === "bool") {
      const bv = this.h.emitBoolExpr(value);
      this.h.emitDefers();
      this.h.emitTerm(`ret i1 ${bv}`);
      return true;
    }
    if (rt === "f32") {
      const d = this.h.emitNumExpr(value);
      const f = this.h.fresh("ecrf");
      this.h.emit(`${f} = fptrunc double ${d} to float`);
      this.h.emitDefers();
      this.h.emitTerm(`ret float ${f}`);
      return true;
    }
    if (rt === "f64" || rt === "float") {
      const dv = this.h.emitNumExpr(value);
      this.h.emitDefers();
      this.h.emitTerm(`ret double ${dv}`);
      return true;
    }
    const iv = this.emitSysI64(value);
    if (retLow.llvmType === "i64") {
      this.h.emitDefers();
      this.h.emitTerm(`ret i64 ${iv}`);
    } else {
      const tr = this.h.fresh("ecrt");
      this.h.emit(`${tr} = trunc i64 ${iv} to ${retLow.llvmType}`);
      this.h.emitDefers();
      this.h.emitTerm(`ret ${retLow.llvmType} ${tr}`);
    }
    return true;
  }

  /** Binds incoming C-ABI parameters of an `export "C" fn` into native slots. */
  bindExportCParams(fn: FnDecl): { sig: string; defaultRet: string } {
    const retLow = lowerCReturn(fn.returnType, this.ctx.cStructs, this.ctx.arch, this.ctx.cLayouts);
    this.exportCReturn = {
      returnType: fn.returnType,
      retLow,
      sretPtr: retLow.kind === "sret" ? "%__sret" : undefined,
    };
    for (let i = 0; i < fn.params.length; i++) {
      const p = fn.params[i]!;
      const tn = (p.typeName ?? "i64").trim();
      if (p.mutable) {
        this.ptrSlots.set(p.name, { ptr: `%carg_${i}`, pointee: tn });
        continue;
      }
      const pLow = lowerCParam(tn, this.ctx.cStructs, this.ctx.arch, this.ctx.cLayouts);
      if (this.ctx.cLayouts.has(tn)) {
        const layout = this.ctx.cLayouts.get(tn)!;
        const slot = this.h.allocaSlot(layout.llvmTypeName, `cp_${p.name}_`, Math.max(8, layout.align));
        if (pLow.kind === "byval" || pLow.kind === "indirect") {
          this.h.emit(`call void @llvm.memcpy.p0.p0.i64(ptr align ${layout.align} ${slot}, ptr align ${pLow.align} %carg_${i}, i64 ${layout.size}, i1 false)`);
        } else if (pLow.kind === "direct") {
          const tmp = this.h.allocaSlot("[16 x i8]", `cpt_${p.name}_`, 16);
          if (pLow.llvmTypes.length === 1) {
            this.h.emit(`store ${pLow.llvmTypes[0]} %carg_${i}, ptr ${tmp}, align 8`);
          } else {
            const p1 = this.h.fresh("cpp1");
            this.h.emit(`store ${pLow.llvmTypes[0]} %carg_${i}_0, ptr ${tmp}, align 8`);
            this.h.emit(`${p1} = getelementptr inbounds i8, ptr ${tmp}, i64 8`);
            this.h.emit(`store ${pLow.llvmTypes[1]} %carg_${i}_1, ptr ${p1}, align 8`);
          }
          this.h.emit(`call void @llvm.memcpy.p0.p0.i64(ptr align ${layout.align} ${slot}, ptr align 16 ${tmp}, i64 ${layout.size}, i1 false)`);
        }
        this.cStructSlots.set(p.name, { ptr: slot, layout });
      } else if (isCPointerType(tn)) {
        const slot = this.h.allocaSlot("ptr", `cp_${p.name}_`, 8);
        this.h.emit(`store ptr %carg_${i}, ptr ${slot}, align 8`);
        const pt = isSysThreadHandleType(tn) ? tn : unwrapCPointerPointee(tn) ?? undefined;
        this.ptrSlots.set(p.name, { ptr: slot, pointee: pt });
      } else if (tn === "f32" || tn === "f64" || tn === "float") {
        const slot = this.h.allocaSlot("double", `cf_${p.name}_`, 8);
        if (tn === "f32") {
          const d = this.h.fresh("cfd");
          this.h.emit(`${d} = fpext float %carg_${i} to double`);
          this.h.emit(`store double ${d}, ptr ${slot}, align 8`);
        } else {
          this.h.emit(`store double %carg_${i}, ptr ${slot}, align 8`);
        }
        this.h.setLocalSlot(p.name, { ptr: slot, ty: "f64" });
      } else if (tn === "bool") {
        const slot = this.h.allocaSlot("i1", `cb_${p.name}_`, 1);
        this.h.emit(`store i1 %carg_${i}, ptr ${slot}, align 1`);
        this.h.setLocalSlot(p.name, { ptr: slot, ty: "i1" });
      } else {
        const llTy = scalarCParamLlvmType(tn);
        const slot = this.h.allocaSlot("i64", `ci_${p.name}_`, 8);
        if (llTy === "i64") {
          this.h.emit(`store i64 %carg_${i}, ptr ${slot}, align 8`);
        } else {
          const ext = this.h.fresh("cex");
          const op = UNSIGNED_INT_TYPES.has(tn) ? "zext" : "sext";
          this.h.emit(`${ext} = ${op} ${llTy} %carg_${i} to i64`);
          this.h.emit(`store i64 ${ext}, ptr ${slot}, align 8`);
        }
        this.i64Slots.set(p.name, { ptr: slot, unsigned: UNSIGNED_INT_TYPES.has(tn) });
      }
    }
    const sig = `define ${formatCFunctionDecl(fn.name, fn.params, fn.returnType, false, this.ctx, fn.params.map((p) => p.name))}`;
    const defaultRet = retLow.kind === "direct" ? `ret ${retLow.llvmType} zeroinitializer` : "ret void";
    return { sig, defaultRet };
  }
}
