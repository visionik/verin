/**
 * #20 Phases 2 & 3: Portable LLVM Native SIMD Vector Emitter.
 * Lowers all 24 fixed-width vector types (`u8x16`..`f64x8`) and 6 mask types
 * (`boolx2`..`boolx64`) directly to unboxed LLVM SSA `<N x T>` / `<N x i1>`
 * registers with zero heap boxing and portable LLVM intrinsics.
 */
import type { Expr } from "./ast.ts";
import {
  AES_SBOX,
  ALL_SIMD_TYPES,
  SIMD_MASK_MAP,
  SIMD_VECTOR_MAP,
  getSimdMaskInfo,
  getSimdVectorInfo,
  inferSimdExprType,
  type LlvmCryptoTarget,
  type SimdElemType,
  type SimdMaskInfo,
  type SimdVectorInfo,
  vectorNameFor,
} from "./simd.ts";

export type LlvmSimdTarget = "portable" | "ssse3" | "avx2" | "neon";

export interface LlvmSimdHost {
  emit(line: string): void;
  emitTerm(line: string): void;
  label(name: string): void;
  fresh(prefix: string): string;
  freshLabel(prefix: string): string;
  allocaSlot(llTy: string, prefix: string, align?: number): string;
  emitExpr(e: Expr): string;
  emitNumExpr(e: Expr): string;
  emitI32Expr(e: Expr): string;
  emitI64Expr(e: Expr): string;
  emitBoolExpr(e: Expr): string;
  emitUserFnCallSimd(fnName: string, args: Expr[]): string | null;
  getSimdLocalSlot(name: string): { ptr: string; simdType: string } | undefined;
  getSimdScalarSlot?(name: string): { ptr: string; simdType: string } | undefined;
  declareIntrinsic(decl: string): void;
  emitBufPtrLen(e: Expr): { dpReg: string; lenReg: string };
  emitOobTrap(): void;
  simdTarget?: LlvmSimdTarget;
  cryptoTarget?: LlvmCryptoTarget;
  simdEnv: ReadonlyMap<string, string>;
  fnRetSimd: ReadonlyMap<string, string>;
}

function llvmIntrinsicSuffix(vi: SimdVectorInfo): string {
  const e = vi.isFloat ? (vi.elem === "f32" ? "f32" : "f64") : `i${vi.elemBits}`;
  return `v${vi.lanes}${e}`;
}

export class LlvmSimdEmitter {
  private readonly h: LlvmSimdHost;

  constructor(host: LlvmSimdHost) {
    this.h = host;
  }

  inferType(e: Expr): string | null {
    return inferSimdExprType(e, this.h.simdEnv, this.h.fnRetSimd);
  }

  private emitScalarAsLane(e: Expr, vi: SimdVectorInfo): string {
    if (vi.elem === "f64") {
      return this.h.emitNumExpr(e);
    }
    if (vi.elem === "f32") {
      const d = this.h.emitNumExpr(e);
      const r = this.h.fresh("sf32");
      this.h.emit(`${r} = fptrunc double ${d} to float`);
      return r;
    }
    if (vi.elemBits === 64) {
      return this.h.emitI64Expr(e);
    }
    const i32v = this.h.emitI32Expr(e);
    if (vi.elemBits === 32) return i32v;
    const r = this.h.fresh("slane");
    this.h.emit(`${r} = trunc i32 ${i32v} to ${vi.llvmElem}`);
    return r;
  }

  private emitSplatVal(laneReg: string, vi: SimdVectorInfo): string {
    const ins = this.h.fresh("spl_i");
    const res = this.h.fresh("spl_v");
    this.h.emit(`${ins} = insertelement ${vi.llvmVec} poison, ${vi.llvmElem} ${laneReg}, i32 0`);
    this.h.emit(`${res} = shufflevector ${vi.llvmVec} ${ins}, ${vi.llvmVec} poison, <${vi.lanes} x i32> zeroinitializer`);
    return res;
  }

  private emitSplatMask(bitReg: string, mi: SimdMaskInfo): string {
    const ins = this.h.fresh("mspl_i");
    const res = this.h.fresh("mspl_v");
    this.h.emit(`${ins} = insertelement ${mi.llvmVec} poison, i1 ${bitReg}, i32 0`);
    this.h.emit(`${res} = shufflevector ${mi.llvmVec} ${ins}, ${mi.llvmVec} poison, <${mi.lanes} x i32> zeroinitializer`);
    return res;
  }

  private emitVecOrSplat(e: Expr, vi: SimdVectorInfo): string {
    const t = this.inferType(e);
    if (t === vi.name) return this.emitSimdExpr(e, vi.name);
    const s = this.emitScalarAsLane(e, vi);
    return this.emitSplatVal(s, vi);
  }

  private emitLaneToDouble(laneReg: string, vi: SimdVectorInfo): string {
    if (vi.elem === "f64") return laneReg;
    const d = this.h.fresh("l2d");
    if (vi.elem === "f32") {
      this.h.emit(`${d} = fpext float ${laneReg} to double`);
    } else if (vi.isSigned) {
      this.h.emit(`${d} = sitofp ${vi.llvmElem} ${laneReg} to double`);
    } else {
      this.h.emit(`${d} = uitofp ${vi.llvmElem} ${laneReg} to double`);
    }
    return d;
  }

  private emitMaskBitmaskI64(maskReg: string, mi: SimdMaskInfo): string {
    const rawTy = `i${mi.lanes}`;
    const bm = this.h.fresh("bm");
    this.h.emit(`${bm} = bitcast ${mi.llvmVec} ${maskReg} to ${rawTy}`);
    if (mi.lanes === 64) return bm;
    const z = this.h.fresh("bm64");
    this.h.emit(`${z} = zext ${rawTy} ${bm} to i64`);
    return z;
  }

  private emitPMinMax(a: string, b: string, vi: SimdVectorInfo, isMax: boolean): string {
    const cmp = this.h.fresh("pm_c");
    const out = this.h.fresh("pm_r");
    if (vi.isFloat) {
      // Canonical WASM pmin/pmax: pmin(a,b) = (b < a) ? b : a; pmax(a,b) = (a < b) ? b : a
      if (isMax) {
        this.h.emit(`${cmp} = fcmp olt ${vi.llvmVec} ${a}, ${b}`);
        this.h.emit(`${out} = select <${vi.lanes} x i1> ${cmp}, ${vi.llvmVec} ${b}, ${vi.llvmVec} ${a}`);
      } else {
        this.h.emit(`${cmp} = fcmp olt ${vi.llvmVec} ${b}, ${a}`);
        this.h.emit(`${out} = select <${vi.lanes} x i1> ${cmp}, ${vi.llvmVec} ${b}, ${vi.llvmVec} ${a}`);
      }
    } else {
      const pred = vi.isSigned ? (isMax ? "sgt" : "slt") : (isMax ? "ugt" : "ult");
      this.h.emit(`${cmp} = icmp ${pred} ${vi.llvmVec} ${a}, ${b}`);
      this.h.emit(`${out} = select <${vi.lanes} x i1> ${cmp}, ${vi.llvmVec} ${a}, ${vi.llvmVec} ${b}`);
    }
    return out;
  }

  /** Emits a SIMD vector or mask expression, returning the LLVM SSA register of type `expectedType`. */
  emitSimdExpr(expr: Expr, expectedType?: string): string {
    const ty = expectedType ?? this.inferType(expr);
    if (!ty) {
      throw new Error(`LLVM SIMD: cannot infer SIMD type for expression kind '${expr.kind}'`);
    }
    const vi = getSimdVectorInfo(ty);
    const mi = getSimdMaskInfo(ty);

    switch (expr.kind) {
      case "ident": {
        const slot = this.h.getSimdLocalSlot(expr.name);
        if (!slot) throw new Error(`LLVM SIMD: unknown SIMD local '${expr.name}'`);
        const r = this.h.fresh("sv");
        const llTy = vi ? vi.llvmVec : mi!.llvmVec;
        const align = vi ? vi.totalBytes : 8;
        this.h.emit(`${r} = load ${llTy}, ptr ${slot.ptr}, align ${align}`);
        return r;
      }

      case "ternary": {
        const c = this.h.emitBoolExpr(expr.cond);
        const llTy = vi ? vi.llvmVec : mi!.llvmVec;
        const align = vi ? vi.totalBytes : 8;
        const slot = this.h.allocaSlot(llTy, "st_res_", align);
        const tLbl = this.h.freshLabel("st_then");
        const eLbl = this.h.freshLabel("st_else");
        const dLbl = this.h.freshLabel("st_done");
        this.h.emitTerm(`br i1 ${c}, label %${tLbl}, label %${eLbl}`);
        this.h.label(tLbl);
        const tv = this.emitSimdExpr(expr.thenExpr, ty);
        this.h.emit(`store ${llTy} ${tv}, ptr ${slot}, align ${align}`);
        this.h.emitTerm(`br label %${dLbl}`);
        this.h.label(eLbl);
        const ev = this.emitSimdExpr(expr.elseExpr, ty);
        this.h.emit(`store ${llTy} ${ev}, ptr ${slot}, align ${align}`);
        this.h.emitTerm(`br label %${dLbl}`);
        this.h.label(dLbl);
        const out = this.h.fresh("st_v");
        this.h.emit(`${out} = load ${llTy}, ptr ${slot}, align ${align}`);
        return out;
      }

      case "unary": {
        if (expr.op === "-" && vi) {
          const v = this.emitSimdExpr(expr.expr, vi.name);
          const r = this.h.fresh("sneg");
          if (vi.isFloat) this.h.emit(`${r} = fneg ${vi.llvmVec} ${v}`);
          else this.h.emit(`${r} = sub ${vi.llvmVec} zeroinitializer, ${v}`);
          return r;
        }
        if (expr.op === "!" && mi) {
          const v = this.emitSimdExpr(expr.expr, mi.name);
          const ones = this.emitSplatMask("true", mi);
          const r = this.h.fresh("mnot");
          this.h.emit(`${r} = xor ${mi.llvmVec} ${v}, ${ones}`);
          return r;
        }
        throw new Error(`LLVM SIMD: unsupported unary '${expr.op}' on '${ty}'`);
      }

      case "binary": {
        if (vi && ["+", "-", "*", "/"].includes(expr.op)) {
          const a = this.emitVecOrSplat(expr.left, vi);
          const b = this.emitVecOrSplat(expr.right, vi);
          const r = this.h.fresh("sar");
          if (vi.isFloat) {
            const op = expr.op === "+" ? "fadd" : expr.op === "-" ? "fsub" : expr.op === "*" ? "fmul" : "fdiv";
            this.h.emit(`${r} = ${op} ${vi.llvmVec} ${a}, ${b}`);
          } else if (expr.op === "/") {
            // Safe integer division: guard div-by-zero lane -> 0 (matches WASM/Sim deterministic semantics)
            const zc = this.h.fresh("dzc");
            const safeB = this.h.fresh("dzb");
            const ones = this.emitSplatVal("1", vi);
            const q = this.h.fresh("dzq");
            this.h.emit(`${zc} = icmp eq ${vi.llvmVec} ${b}, zeroinitializer`);
            this.h.emit(`${safeB} = select <${vi.lanes} x i1> ${zc}, ${vi.llvmVec} ${ones}, ${vi.llvmVec} ${b}`);
            this.h.emit(`${q} = ${vi.isSigned ? "sdiv" : "udiv"} ${vi.llvmVec} ${a}, ${safeB}`);
            this.h.emit(`${r} = select <${vi.lanes} x i1> ${zc}, ${vi.llvmVec} zeroinitializer, ${vi.llvmVec} ${q}`);
          } else {
            const op = expr.op === "+" ? "add" : expr.op === "-" ? "sub" : "mul";
            this.h.emit(`${r} = ${op} ${vi.llvmVec} ${a}, ${b}`);
          }
          return r;
        }
        if (mi && (expr.op === "&&" || expr.op === "||")) {
          const a = this.emitSimdExpr(expr.left, mi.name);
          const b = this.emitSimdExpr(expr.right, mi.name);
          const r = this.h.fresh("mlog");
          this.h.emit(`${r} = ${expr.op === "&&" ? "and" : "or"} ${mi.llvmVec} ${a}, ${b}`);
          return r;
        }
        if (mi && ["==", "!=", "<", "<=", ">", ">="].includes(expr.op)) {
          const lt = this.inferType(expr.left);
          const rt = this.inferType(expr.right);
          const opTy = lt ?? rt!;
          const cvi = getSimdVectorInfo(opTy);
          if (cvi) {
            const a = this.emitVecOrSplat(expr.left, cvi);
            const b = this.emitVecOrSplat(expr.right, cvi);
            const r = this.h.fresh("scmp");
            if (cvi.isFloat) {
              const pred =
                expr.op === "==" ? "oeq" :
                expr.op === "!=" ? "une" :
                expr.op === "<" ? "olt" :
                expr.op === "<=" ? "ole" :
                expr.op === ">" ? "ogt" : "oge";
              this.h.emit(`${r} = fcmp ${pred} ${cvi.llvmVec} ${a}, ${b}`);
            } else {
              const pred =
                expr.op === "==" ? "eq" :
                expr.op === "!=" ? "ne" :
                expr.op === "<" ? (cvi.isSigned ? "slt" : "ult") :
                expr.op === "<=" ? (cvi.isSigned ? "sle" : "ule") :
                expr.op === ">" ? (cvi.isSigned ? "sgt" : "ugt") :
                (cvi.isSigned ? "sge" : "uge");
              this.h.emit(`${r} = icmp ${pred} ${cvi.llvmVec} ${a}, ${b}`);
            }
            return r;
          }
          // Mask equality `m1 == m2` / `m1 != m2`
          const a = this.emitSimdExpr(expr.left, mi.name);
          const b = this.emitSimdExpr(expr.right, mi.name);
          const r = this.h.fresh("mcmp");
          this.h.emit(`${r} = icmp ${expr.op === "==" ? "eq" : "ne"} ${mi.llvmVec} ${a}, ${b}`);
          return r;
        }
        throw new Error(`LLVM SIMD: unsupported binary '${expr.op}' for '${ty}'`);
      }

      case "call": {
        // Direct lane constructor: `u8x16(a, b, ...)` or user fn call returning SIMD
        if (expr.callee.kind === "ident") {
          if (ALL_SIMD_TYPES.has(expr.callee.name)) {
            if (vi) {
              let acc = "poison";
              for (let k = 0; k < vi.lanes; k++) {
                const lv = this.emitScalarAsLane(expr.args[k]!, vi);
                const nxt = this.h.fresh("vc");
                this.h.emit(`${nxt} = insertelement ${vi.llvmVec} ${acc}, ${vi.llvmElem} ${lv}, i32 ${k}`);
                acc = nxt;
              }
              return acc;
            }
            if (mi) {
              let acc = "poison";
              for (let k = 0; k < mi.lanes; k++) {
                const bv = this.h.emitBoolExpr(expr.args[k]!);
                const nxt = this.h.fresh("mc");
                this.h.emit(`${nxt} = insertelement ${mi.llvmVec} ${acc}, i1 ${bv}, i32 ${k}`);
                acc = nxt;
              }
              return acc;
            }
          }
          const callRes = this.h.emitUserFnCallSimd(expr.callee.name, expr.args);
          if (callRes !== null) return callRes;
        }

        if (expr.callee.kind === "prop") {
          const p = expr.callee.prop;
          const obj = expr.callee.object;

          // Static type methods: `T.zero()`, `T.splat(x)`, `T.load(src, i)`, `T.join(lo, hi)`
          if (obj.kind === "ident" && ALL_SIMD_TYPES.has(obj.name)) {
            if (p === "zero") return "zeroinitializer";
            if (p === "splat" && expr.args.length === 1) {
              if (vi) return this.emitSplatVal(this.emitScalarAsLane(expr.args[0]!, vi), vi);
              if (mi) return this.emitSplatMask(this.h.emitBoolExpr(expr.args[0]!), mi);
            }
            if (p === "load" && vi && expr.args.length === 2) {
              return this.emitLoad(vi, expr.args[0]!, expr.args[1]!);
            }
            if (p === "join" && vi && vi.halfName && expr.args.length === 2) {
              const halfVi = getSimdVectorInfo(vi.halfName)!;
              const lo = this.emitSimdExpr(expr.args[0]!, halfVi.name);
              const hi = this.emitSimdExpr(expr.args[1]!, halfVi.name);
              const mask = Array.from({ length: vi.lanes }, (_, k) => `i32 ${k}`).join(", ");
              const r = this.h.fresh("sjoin");
              this.h.emit(`${r} = shufflevector ${halfVi.llvmVec} ${lo}, ${halfVi.llvmVec} ${hi}, <${vi.lanes} x i32> <${mask}>`);
              return r;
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
                const a = this.emitSimdExpr(recvExpr, rvi.name);
                const b = this.emitVecOrSplat(expr.args[0]!, rvi);
                const sfx = llvmIntrinsicSuffix(rvi);
                const intr = `@llvm.${rvi.isSigned ? "s" : "u"}${ns}.sat.${sfx}`;
                this.h.declareIntrinsic(`declare ${rvi.llvmVec} ${intr}(${rvi.llvmVec}, ${rvi.llvmVec})`);
                const r = this.h.fresh("ssat");
                this.h.emit(`${r} = call ${rvi.llvmVec} ${intr}(${rvi.llvmVec} ${a}, ${rvi.llvmVec} ${b})`);
                return r;
              }
              if (ns === "and" && p === "not" && expr.args.length === 1) {
                const a = this.emitSimdExpr(recvExpr, rvi.name);
                const b = this.emitVecOrSplat(expr.args[0]!, rvi);
                const ones = this.emitSplatVal("-1", rvi);
                const nb = this.h.fresh("snb");
                const r = this.h.fresh("sandn");
                this.h.emit(`${nb} = xor ${rvi.llvmVec} ${b}, ${ones}`);
                this.h.emit(`${r} = and ${rvi.llvmVec} ${a}, ${nb}`);
                return r;
              }
              if (ns === "shr" && p === "u" && expr.args.length === 1) {
                const a = this.emitSimdExpr(recvExpr, rvi.name);
                const sh = this.emitShiftAmountVec(expr.args[0]!, rvi);
                const r = this.h.fresh("sshru");
                this.h.emit(`${r} = lshr ${rvi.llvmVec} ${a}, ${sh}`);
                return r;
              }
              if (ns === "zip" && (p === "lo" || p === "hi") && expr.args.length === 1) {
                if (
                  p === "lo" &&
                  (rvi.name === "u64x2" || rvi.name === "i64x2") &&
                  (this.hasScalarLane0(recvExpr) || this.hasScalarLane0(expr.args[0]!))
                ) {
                  const la = this.emitLane0I64(recvExpr, rvi);
                  const lb = this.emitLane0I64(expr.args[0]!, rvi);
                  const v0 = this.h.fresh("szp0");
                  const v1 = this.h.fresh("szp1");
                  this.h.emit(`${v0} = insertelement <2 x i64> poison, i64 ${la}, i32 0`);
                  this.h.emit(`${v1} = insertelement <2 x i64> ${v0}, i64 ${lb}, i32 1`);
                  return v1;
                }
                const a = this.emitSimdExpr(recvExpr, rvi.name);
                const b = this.emitSimdExpr(expr.args[0]!, rvi.name);
                const half = rvi.lanes / 2;
                const base = p === "lo" ? 0 : half;
                const idxs: string[] = [];
                for (let k = 0; k < half; k++) {
                  idxs.push(`i32 ${base + k}`, `i32 ${rvi.lanes + base + k}`);
                }
                const r = this.h.fresh("szip");
                this.h.emit(`${r} = shufflevector ${rvi.llvmVec} ${a}, ${rvi.llvmVec} ${b}, <${rvi.lanes} x i32> <${idxs.join(", ")}>`);
                return r;
              }
              if (ns === "unzip" && (p === "even" || p === "odd") && expr.args.length === 1) {
                const a = this.emitSimdExpr(recvExpr, rvi.name);
                const b = this.emitSimdExpr(expr.args[0]!, rvi.name);
                const off = p === "even" ? 0 : 1;
                const idxs = Array.from({ length: rvi.lanes }, (_, k) => `i32 ${k * 2 + off}`).join(", ");
                const r = this.h.fresh("sunzip");
                this.h.emit(`${r} = shufflevector ${rvi.llvmVec} ${a}, ${rvi.llvmVec} ${b}, <${rvi.lanes} x i32> <${idxs}>`);
                return r;
              }
              if (ns === "to" && expr.args.length === 0 && vi) {
                return this.emitCast(recvExpr, rvi, vi);
              }
              if (ns === "as" && expr.args.length === 0 && vi) {
                const a = this.emitSimdExpr(recvExpr, rvi.name);
                if (rvi.llvmVec === vi.llvmVec) return a;
                const r = this.h.fresh("sbc");
                this.h.emit(`${r} = bitcast ${rvi.llvmVec} ${a} to ${vi.llvmVec}`);
                return r;
              }
              if (ns === "aes" && (p === "enc" || p === "enclast") && rvi.name === "u8x16" && expr.args.length === 1) {
                return this.emitAesRound(recvExpr, expr.args[0]!, p === "enclast");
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
                const rot = this.tryEmitSimdRotate(obj, expr.args[0]!, rvi);
                if (rot) return rot;
              }
              const a = this.emitSimdExpr(obj, rvi.name);
              const b = this.emitVecOrSplat(expr.args[0]!, rvi);
              const r = this.h.fresh("sbw");
              this.h.emit(`${r} = ${p} ${rvi.llvmVec} ${a}, ${b}`);
              return r;
            }
            if (p === "not" && expr.args.length === 0) {
              const a = this.emitSimdExpr(obj, rvi.name);
              const ones = this.emitSplatVal("-1", rvi);
              const r = this.h.fresh("snot");
              this.h.emit(`${r} = xor ${rvi.llvmVec} ${a}, ${ones}`);
              return r;
            }
            if (p === "shl" && expr.args.length === 1) {
              const a = this.emitSimdExpr(obj, rvi.name);
              const sh = this.emitShiftAmountVec(expr.args[0]!, rvi);
              const r = this.h.fresh("sshl");
              this.h.emit(`${r} = shl ${rvi.llvmVec} ${a}, ${sh}`);
              return r;
            }
            if (p === "shr" && expr.args.length === 1) {
              const a = this.emitSimdExpr(obj, rvi.name);
              const sh = this.emitShiftAmountVec(expr.args[0]!, rvi);
              const r = this.h.fresh("sshr");
              this.h.emit(`${r} = ${rvi.isSigned ? "ashr" : "lshr"} ${rvi.llvmVec} ${a}, ${sh}`);
              return r;
            }
            if (p === "fma" && expr.args.length === 2) {
              const a = this.emitSimdExpr(obj, rvi.name);
              const b = this.emitVecOrSplat(expr.args[0]!, rvi);
              const c = this.emitVecOrSplat(expr.args[1]!, rvi);
              const r = this.h.fresh("sfma");
              if (rvi.isFloat) {
                const intr = `@llvm.fma.${llvmIntrinsicSuffix(rvi)}`;
                this.h.declareIntrinsic(`declare ${rvi.llvmVec} ${intr}(${rvi.llvmVec}, ${rvi.llvmVec}, ${rvi.llvmVec})`);
                this.h.emit(`${r} = call ${rvi.llvmVec} ${intr}(${rvi.llvmVec} ${a}, ${rvi.llvmVec} ${b}, ${rvi.llvmVec} ${c})`);
              } else {
                const m = this.h.fresh("sfmam");
                this.h.emit(`${m} = mul ${rvi.llvmVec} ${a}, ${b}`);
                this.h.emit(`${r} = add ${rvi.llvmVec} ${m}, ${c}`);
              }
              return r;
            }
            if ((p === "min" || p === "max") && expr.args.length === 1) {
              const a = this.emitSimdExpr(obj, rvi.name);
              const b = this.emitVecOrSplat(expr.args[0]!, rvi);
              return this.emitPMinMax(a, b, rvi, p === "max");
            }
            if (p === "clamp" && expr.args.length === 2) {
              const v = this.emitSimdExpr(obj, rvi.name);
              const lo = this.emitVecOrSplat(expr.args[0]!, rvi);
              const hi = this.emitVecOrSplat(expr.args[1]!, rvi);
              const m1 = this.emitPMinMax(v, lo, rvi, true);
              return this.emitPMinMax(m1, hi, rvi, false);
            }
            if (p === "abs" && expr.args.length === 0) {
              const a = this.emitSimdExpr(obj, rvi.name);
              if (!rvi.isSigned) return a;
              const r = this.h.fresh("sabs");
              const sfx = llvmIntrinsicSuffix(rvi);
              if (rvi.isFloat) {
                this.h.declareIntrinsic(`declare ${rvi.llvmVec} @llvm.fabs.${sfx}(${rvi.llvmVec})`);
                this.h.emit(`${r} = call ${rvi.llvmVec} @llvm.fabs.${sfx}(${rvi.llvmVec} ${a})`);
              } else {
                this.h.declareIntrinsic(`declare ${rvi.llvmVec} @llvm.abs.${sfx}(${rvi.llvmVec}, i1)`);
                this.h.emit(`${r} = call ${rvi.llvmVec} @llvm.abs.${sfx}(${rvi.llvmVec} ${a}, i1 false)`);
              }
              return r;
            }
            if (p === "sqrt" && expr.args.length === 0 && rvi.isFloat) {
              const a = this.emitSimdExpr(obj, rvi.name);
              const sfx = llvmIntrinsicSuffix(rvi);
              this.h.declareIntrinsic(`declare ${rvi.llvmVec} @llvm.sqrt.${sfx}(${rvi.llvmVec})`);
              const r = this.h.fresh("ssqrt");
              this.h.emit(`${r} = call ${rvi.llvmVec} @llvm.sqrt.${sfx}(${rvi.llvmVec} ${a})`);
              return r;
            }
            if (p === "with" && expr.args.length === 2) {
              const a = this.emitSimdExpr(obj, rvi.name);
              const k = this.h.emitI32Expr(expr.args[0]!);
              const val = this.emitScalarAsLane(expr.args[1]!, rvi);
              const r = this.h.fresh("swith");
              this.h.emit(`${r} = insertelement ${rvi.llvmVec} ${a}, ${rvi.llvmElem} ${val}, i32 ${k}`);
              return r;
            }
            if ((p === "lo" || p === "hi") && expr.args.length === 0 && rvi.halfName) {
              const a = this.emitSimdExpr(obj, rvi.name);
              const half = rvi.lanes / 2;
              const base = p === "lo" ? 0 : half;
              const idxs = Array.from({ length: half }, (_, k) => `i32 ${base + k}`).join(", ");
              const r = this.h.fresh("shalf");
              this.h.emit(`${r} = shufflevector ${rvi.llvmVec} ${a}, ${rvi.llvmVec} poison, <${half} x i32> <${idxs}>`);
              return r;
            }
            if (p === "slide" && expr.args.length === 2) {
              return this.emitSlide(rvi, obj, expr.args[0]!, expr.args[1]!);
            }
            if (p === "swizzle" && expr.args.length === 1 && rvi.name === "u8x16" && vi) {
              return this.emitSwizzle(obj, expr.args[0]!, vi);
            }
            if (p === "clmul" && expr.args.length === 2 && rvi.name === "u64x2") {
              const imm = expr.args[1]!.kind === "int" ? Math.trunc(expr.args[1]!.value) : 0;
              return this.emitClmul(obj, expr.args[0]!, imm);
            }
          }

          if (rmi) {
            if (p === "select" && expr.args.length === 2 && vi) {
              const m = this.emitSimdExpr(obj, rmi.name);
              const a = this.emitVecOrSplat(expr.args[0]!, vi);
              const b = this.emitVecOrSplat(expr.args[1]!, vi);
              const r = this.h.fresh("ssel");
              this.h.emit(`${r} = select ${rmi.llvmVec} ${m}, ${vi.llvmVec} ${a}, ${vi.llvmVec} ${b}`);
              return r;
            }
            if (p === "with" && expr.args.length === 2) {
              const m = this.emitSimdExpr(obj, rmi.name);
              const k = this.h.emitI32Expr(expr.args[0]!);
              const bv = this.h.emitBoolExpr(expr.args[1]!);
              const r = this.h.fresh("mwith");
              this.h.emit(`${r} = insertelement ${rmi.llvmVec} ${m}, i1 ${bv}, i32 ${k}`);
              return r;
            }
            if ((p === "lo" || p === "hi") && expr.args.length === 0 && rmi.halfName) {
              const m = this.emitSimdExpr(obj, rmi.name);
              const half = rmi.lanes / 2;
              const base = p === "lo" ? 0 : half;
              const idxs = Array.from({ length: half }, (_, k) => `i32 ${base + k}`).join(", ");
              const r = this.h.fresh("mhalf");
              this.h.emit(`${r} = shufflevector ${rmi.llvmVec} ${m}, ${rmi.llvmVec} poison, <${half} x i32> <${idxs}>`);
              return r;
            }
          }
        }
        break;
      }
    }
    throw new Error(`LLVM SIMD: unsupported expression kind '${expr.kind}' for type '${ty}'`);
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

  /** Cycle 41: Emit lane-0 of a `u64x2`/`i64x2` expression directly as native scalar `i64` GPR ops with `@llvm.fshl.i64` (`rorq`). */
  emitLane0I64(expr: Expr, vi: SimdVectorInfo): string {
    if (expr.kind === "ident") {
      const ss = this.h.getSimdScalarSlot?.(expr.name);
      if (ss) {
        const r = this.h.fresh("sl0");
        this.h.emit(`${r} = load i64, ptr ${ss.ptr}, align 8`);
        return r;
      }
      if (!this.h.simdEnv.has(expr.name)) {
        return this.h.emitI64Expr(expr);
      }
      const v = this.emitSimdExpr(expr, vi.name);
      const r = this.h.fresh("slex");
      this.h.emit(`${r} = extractelement <2 x i64> ${v}, i32 0`);
      return r;
    }
    if (expr.kind === "int") {
      return String(Math.trunc(expr.value));
    }
    if (!this.inferType(expr)) {
      return this.h.emitI64Expr(expr);
    }
    if (expr.kind === "binary" && (expr.op === "+" || expr.op === "-" || expr.op === "*")) {
      const a = this.emitLane0I64(expr.left, vi);
      const b = this.emitLane0I64(expr.right, vi);
      const op = expr.op === "+" ? "add" : expr.op === "-" ? "sub" : "mul";
      const r = this.h.fresh("s64");
      this.h.emit(`${r} = ${op} i64 ${a}, ${b}`);
      return r;
    }
    if (expr.kind === "unary" && expr.op === "-") {
      const a = this.emitLane0I64(expr.expr, vi);
      const r = this.h.fresh("s64neg");
      this.h.emit(`${r} = sub i64 0, ${a}`);
      return r;
    }
    if (expr.kind === "ternary") {
      const cond = this.h.emitBoolExpr(expr.cond);
      const t = this.emitLane0I64(expr.thenExpr, vi);
      const f = this.emitLane0I64(expr.elseExpr, vi);
      const r = this.h.fresh("s64sel");
      this.h.emit(`${r} = select i1 ${cond}, i64 ${t}, i64 ${f}`);
      return r;
    }
    if (expr.kind === "call" && expr.namedArgs.length === 0 && expr.callee.kind === "prop") {
      const p = expr.callee.prop;
      const obj = expr.callee.object;
      // `v.slide(w, 1)` lane 0 == lane 1 of `v`!
      if (p === "slide" && expr.args.length === 2 && expr.args[1]!.kind === "int" && expr.args[1]!.value === 1) {
        const v = this.emitSimdExpr(obj, vi.name);
        const r = this.h.fresh("slex1");
        this.h.emit(`${r} = extractelement <2 x i64> ${v}, i32 1`);
        return r;
      }
      // Two-dot methods: `and.not`, `shr.u`
      if (obj.kind === "prop" && expr.args.length === 1) {
        if (obj.prop === "and" && p === "not") {
          const a = this.emitLane0I64(obj.object, vi);
          const b = this.emitLane0I64(expr.args[0]!, vi);
          const nb = this.h.fresh("s64nb");
          const r = this.h.fresh("s64an");
          this.h.emit(`${nb} = xor i64 ${b}, -1`);
          this.h.emit(`${r} = and i64 ${a}, ${nb}`);
          return r;
        }
        if (obj.prop === "shr" && p === "u") {
          const a = this.emitLane0I64(obj.object, vi);
          const sh = this.emitShift64Scalar(expr.args[0]!);
          const r = this.h.fresh("s64sru");
          this.h.emit(`${r} = lshr i64 ${a}, ${sh}`);
          return r;
        }
      }
      // Single-dot bitwise & shift methods (with automatic 64-bit rotate -> @llvm.fshl.i64 / rorq!)
      if ((p === "and" || p === "or" || p === "xor") && expr.args.length === 1) {
        if (p === "or" || p === "xor") {
          const rot = this.tryEmitScalarI64Rotate(obj, expr.args[0]!, vi);
          if (rot) return rot;
        }
        const a = this.emitLane0I64(obj, vi);
        const b = this.emitLane0I64(expr.args[0]!, vi);
        const r = this.h.fresh("s64bw");
        this.h.emit(`${r} = ${p} i64 ${a}, ${b}`);
        return r;
      }
      if (p === "not" && expr.args.length === 0) {
        const a = this.emitLane0I64(obj, vi);
        const r = this.h.fresh("s64not");
        this.h.emit(`${r} = xor i64 ${a}, -1`);
        return r;
      }
      if ((p === "shl" || p === "shr") && expr.args.length === 1) {
        const a = this.emitLane0I64(obj, vi);
        const sh = this.emitShift64Scalar(expr.args[0]!);
        const r = this.h.fresh("s64sh");
        const op = p === "shl" ? "shl" : vi.isSigned ? "ashr" : "lshr";
        this.h.emit(`${r} = ${op} i64 ${a}, ${sh}`);
        return r;
      }
    }
    const v = this.emitSimdExpr(expr, vi.name);
    const r = this.h.fresh("slexf");
    this.h.emit(`${r} = extractelement <2 x i64> ${v}, i32 0`);
    return r;
  }

  private emitShift64Scalar(arg: Expr): string {
    if (arg.kind === "int" && Number.isInteger(arg.value)) {
      return String(arg.value & 63);
    }
    const raw = this.h.emitI64Expr(arg);
    const m = this.h.fresh("sh64m");
    this.h.emit(`${m} = and i64 ${raw}, 63`);
    return m;
  }

  private tryEmitScalarI64Rotate(lhs: Expr, rhs: Expr, vi: SimdVectorInfo): string | null {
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
    if (!m1 || !m2 || m1.ident !== m2.ident || m1.dir === m2.dir || m1.k + m2.k !== 64) return null;
    const shlAmt = m1.dir === "shl" ? m1.k : m2.k;
    const a = this.emitLane0I64({ kind: "ident", name: m1.ident, span: lhs.span }, vi);
    this.h.declareIntrinsic(`declare i64 @llvm.fshl.i64(i64, i64, i64)`);
    const r = this.h.fresh("s64rot");
    this.h.emit(`${r} = call i64 @llvm.fshl.i64(i64 ${a}, i64 ${a}, i64 ${shlAmt})`);
    return r;
  }

  /** Automatic rotate peephole: `x.shl(k).or(x.shr.u(W-k))` / `x.shr.u(k).or(x.shl(W-k))` -> `@llvm.fshl`. */
  private tryEmitSimdRotate(lhs: Expr, rhs: Expr, rvi: SimdVectorInfo): string | null {
    const matchShift = (e: Expr): { ident: string; dir: "shl" | "lshr"; k: number } | null => {
      if (e.kind !== "call" || e.namedArgs.length > 0 || e.args.length !== 1) return null;
      const arg = e.args[0]!;
      if (arg.kind !== "int" || !Number.isInteger(arg.value)) return null;
      const k = arg.value;
      if (k <= 0 || k >= rvi.elemBits) return null;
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
    const shlAmt = m1.dir === "shl" ? m1.k : m2.k;
    const targetExpr: Expr = { kind: "ident", name: m1.ident, span: lhs.span };
    const a = this.emitSimdExpr(targetExpr, rvi.name);
    const kVec = this.emitSplatVal(String(shlAmt), rvi);
    const intr = `@llvm.fshl.${llvmIntrinsicSuffix(rvi)}`;
    this.h.declareIntrinsic(`declare ${rvi.llvmVec} ${intr}(${rvi.llvmVec}, ${rvi.llvmVec}, ${rvi.llvmVec})`);
    const r = this.h.fresh("srot");
    this.h.emit(`${r} = call ${rvi.llvmVec} ${intr}(${rvi.llvmVec} ${a}, ${rvi.llvmVec} ${a}, ${rvi.llvmVec} ${kVec})`);
    return r;
  }

  private emitShiftAmountVec(arg: Expr, vi: SimdVectorInfo): string {
    const raw = this.emitVecOrSplat(arg, vi);
    const mask = this.emitSplatVal(String(vi.elemBits - 1), vi);
    const r = this.h.fresh("shv");
    this.h.emit(`${r} = and ${vi.llvmVec} ${raw}, ${mask}`);
    return r;
  }

  private emitLen64(lenReg: string): string {
    if (/^\d+$/.test(lenReg)) return lenReg;
    const r = this.h.fresh("sl_l64");
    this.h.emit(`${r} = zext i32 ${lenReg} to i64`);
    return r;
  }

  private emitLoad(vi: SimdVectorInfo, srcExpr: Expr, idxExpr: Expr): string {
    const { dpReg, lenReg } = this.h.emitBufPtrLen(srcExpr);
    const idx64 = this.h.emitI64Expr(idxExpr);
    const constSafe =
      idxExpr.kind === "int" &&
      Number.isInteger(idxExpr.value) &&
      idxExpr.value >= 0 &&
      /^\d+$/.test(lenReg) &&
      idxExpr.value + vi.lanes <= Number(lenReg);
    if (!constSafe) {
      const len64 = this.emitLen64(lenReg);
      const maxOff = /^\d+$/.test(len64) ? String(Number(len64) - vi.lanes) : this.h.fresh("sl_max");
      if (!/^-?\d+$/.test(maxOff)) {
        this.h.emit(`${maxOff} = sub nsw i64 ${len64}, ${vi.lanes}`);
      }
      const ge0 = this.h.fresh("sl_ge0");
      const leMax = this.h.fresh("sl_le");
      const ok = this.h.fresh("sl_ok");
      const exp = this.h.fresh("sl_exp");
      const okLbl = this.h.freshLabel("sl_ok");
      const trapLbl = this.h.freshLabel("sl_oob");
      this.h.emit(`${ge0} = icmp sge i64 ${idx64}, 0`);
      this.h.emit(`${leMax} = icmp sle i64 ${idx64}, ${maxOff}`);
      this.h.emit(`${ok} = and i1 ${ge0}, ${leMax}`);
      this.h.emit(`${exp} = call i1 @llvm.expect.i1(i1 ${ok}, i1 true)`);
      this.h.emitTerm(`br i1 ${exp}, label %${okLbl}, label %${trapLbl}`);
      this.h.label(trapLbl);
      this.h.emitOobTrap();
      this.h.label(okLbl);
    }
    const ptr = this.h.fresh("sl_p");
    const res = this.h.fresh("sl_v");
    this.h.emit(`${ptr} = getelementptr inbounds ${vi.llvmElem}, ptr ${dpReg}, i64 ${idx64}`);
    this.h.emit(`${res} = load ${vi.llvmVec}, ptr ${ptr}, align 1`);
    return res;
  }

  private emitLoadPad(vi: SimdVectorInfo, srcExpr: Expr, idxExpr: Expr, padExpr?: Expr): string {
    const { dpReg, lenReg } = this.h.emitBufPtrLen(srcExpr);
    const idx64 = this.h.emitI64Expr(idxExpr);
    const len64 = this.emitLen64(lenReg);
    const maxOff = /^\d+$/.test(len64) ? String(Number(len64) - vi.lanes) : this.h.fresh("slp_max");
    if (!/^-?\d+$/.test(maxOff)) {
      this.h.emit(`${maxOff} = sub nsw i64 ${len64}, ${vi.lanes}`);
    }
    const padVec = padExpr ? this.emitSplatVal(this.emitScalarAsLane(padExpr, vi), vi) : "zeroinitializer";
    const slot = this.h.allocaSlot(vi.llvmVec, "slp_", vi.totalBytes);
    const ge0 = this.h.fresh("slp_ge0");
    const leMax = this.h.fresh("slp_le");
    const fastOk = this.h.fresh("slp_fast");
    const fastLbl = this.h.freshLabel("slp_fast");
    const tailLbl = this.h.freshLabel("slp_tail");
    const copyLbl = this.h.freshLabel("slp_copy");
    const doneLbl = this.h.freshLabel("slp_done");

    this.h.emit(`${ge0} = icmp sge i64 ${idx64}, 0`);
    this.h.emit(`${leMax} = icmp sle i64 ${idx64}, ${maxOff}`);
    this.h.emit(`${fastOk} = and i1 ${ge0}, ${leMax}`);
    this.h.emitTerm(`br i1 ${fastOk}, label %${fastLbl}, label %${tailLbl}`);

    this.h.label(fastLbl);
    const fp = this.h.fresh("slp_fp");
    const fv = this.h.fresh("slp_fv");
    this.h.emit(`${fp} = getelementptr inbounds ${vi.llvmElem}, ptr ${dpReg}, i64 ${idx64}`);
    this.h.emit(`${fv} = load ${vi.llvmVec}, ptr ${fp}, align 1`);
    this.h.emit(`store ${vi.llvmVec} ${fv}, ptr ${slot}, align ${vi.totalBytes}`);
    this.h.emitTerm(`br label %${doneLbl}`);

    this.h.label(tailLbl);
    this.h.emit(`store ${vi.llvmVec} ${padVec}, ptr ${slot}, align ${vi.totalBytes}`);
    // Safe bounded copy for 0 <= idx64 < len64: rem = min(len64 - idx64, N)
    const ltLen = this.h.fresh("slp_ltl");
    const hasSome = this.h.fresh("slp_has");
    this.h.emit(`${ltLen} = icmp slt i64 ${idx64}, ${len64}`);
    this.h.emit(`${hasSome} = and i1 ${ge0}, ${ltLen}`);
    this.h.emitTerm(`br i1 ${hasSome}, label %${copyLbl}, label %${doneLbl}`);

    this.h.label(copyLbl);
    const rem0 = this.h.fresh("slp_rem0");
    const gtN = this.h.fresh("slp_gtn");
    const rem = this.h.fresh("slp_rem");
    const nBytes64 = vi.elemBytes === 1 ? rem : this.h.fresh("slp_nb64");
    const srcP = this.h.fresh("slp_sp");
    this.h.emit(`${rem0} = sub nsw i64 ${len64}, ${idx64}`);
    this.h.emit(`${gtN} = icmp sgt i64 ${rem0}, ${vi.lanes}`);
    this.h.emit(`${rem} = select i1 ${gtN}, i64 ${vi.lanes}, i64 ${rem0}`);
    if (vi.elemBytes !== 1) {
      this.h.emit(`${nBytes64} = mul nuw nsw i64 ${rem}, ${vi.elemBytes}`);
    }
    this.h.emit(`${srcP} = getelementptr inbounds ${vi.llvmElem}, ptr ${dpReg}, i64 ${idx64}`);
    this.h.declareIntrinsic(`declare void @llvm.memcpy.p0.p0.i64(ptr noalias writeonly, ptr noalias readonly, i64, i1 immarg)`);
    this.h.emit(`call void @llvm.memcpy.p0.p0.i64(ptr align 1 ${slot}, ptr align 1 ${srcP}, i64 ${nBytes64}, i1 false)`);
    this.h.emitTerm(`br label %${doneLbl}`);

    this.h.label(doneLbl);
    const out = this.h.fresh("slp_out");
    this.h.emit(`${out} = load ${vi.llvmVec}, ptr ${slot}, align ${vi.totalBytes}`);
    return out;
  }

  private emitSlide(vi: SimdVectorInfo, aExpr: Expr, bExpr: Expr, kExpr: Expr): string {
    const a = this.emitSimdExpr(aExpr, vi.name);
    const b = this.emitSimdExpr(bExpr, vi.name);
    if (kExpr.kind === "int" && Number.isInteger(kExpr.value) && kExpr.value >= 0 && kExpr.value <= vi.lanes) {
      const k = kExpr.value;
      const idxs = Array.from({ length: vi.lanes }, (_, j) => `i32 ${k + j}`).join(", ");
      const r = this.h.fresh("sslide");
      this.h.emit(`${r} = shufflevector ${vi.llvmVec} ${a}, ${vi.llvmVec} ${b}, <${vi.lanes} x i32> <${idxs}>`);
      return r;
    }
    const k = this.h.emitI32Expr(kExpr);
    const kPos0 = this.h.fresh("sk_p0");
    const kPos = this.h.fresh("sk_p");
    const kLe = this.h.fresh("sk_le");
    const kClamped = this.h.fresh("sk_cl");
    this.h.emit(`${kPos0} = icmp slt i32 ${k}, 0`);
    this.h.emit(`${kPos} = select i1 ${kPos0}, i32 0, i32 ${k}`);
    this.h.emit(`${kLe} = icmp sgt i32 ${kPos}, ${vi.lanes}`);
    this.h.emit(`${kClamped} = select i1 ${kLe}, i32 ${vi.lanes}, i32 ${kPos}`);
    const buf = this.h.allocaSlot(`[2 x ${vi.llvmVec}]`, "sslbuf_", vi.totalBytes);
    const p1 = this.h.fresh("sslp1");
    this.h.emit(`store ${vi.llvmVec} ${a}, ptr ${buf}, align ${vi.totalBytes}`);
    this.h.emit(`${p1} = getelementptr inbounds ${vi.llvmVec}, ptr ${buf}, i32 1`);
    this.h.emit(`store ${vi.llvmVec} ${b}, ptr ${p1}, align ${vi.totalBytes}`);
    const pOut = this.h.fresh("sslpo");
    const res = this.h.fresh("sslres");
    this.h.emit(`${pOut} = getelementptr inbounds ${vi.llvmElem}, ptr ${buf}, i32 ${kClamped}`);
    this.h.emit(`${res} = load ${vi.llvmVec}, ptr ${pOut}, align 1`);
    return res;
  }

  private emitAesRound(stateExpr: Expr, rkExpr: Expr, isLast: boolean): string {
    const st = this.emitSimdExpr(stateExpr, "u8x16");
    const rk = this.emitSimdExpr(rkExpr, "u8x16");
    const ct = this.h.cryptoTarget;
    if (ct?.aesni) {
      const intr = isLast ? "@llvm.x86.aesni.aesenclast" : "@llvm.x86.aesni.aesenc";
      this.h.declareIntrinsic(`declare <2 x i64> ${intr}(<2 x i64>, <2 x i64>)`);
      const st64 = this.h.fresh("aes_s64");
      const rk64 = this.h.fresh("aes_k64");
      const r64 = this.h.fresh("aes_r64");
      const r = this.h.fresh("aes_r");
      this.h.emit(`${st64} = bitcast <16 x i8> ${st} to <2 x i64>`);
      this.h.emit(`${rk64} = bitcast <16 x i8> ${rk} to <2 x i64>`);
      this.h.emit(`${r64} = call <2 x i64> ${intr}(<2 x i64> ${st64}, <2 x i64> ${rk64})`);
      this.h.emit(`${r} = bitcast <2 x i64> ${r64} to <16 x i8>`);
      return r;
    }
    if (ct?.armAes) {
      this.h.declareIntrinsic(`declare <16 x i8> @llvm.aarch64.crypto.aese(<16 x i8>, <16 x i8>)`);
      const s1 = this.h.fresh("aes_e");
      this.h.emit(`${s1} = call <16 x i8> @llvm.aarch64.crypto.aese(<16 x i8> ${st}, <16 x i8> zeroinitializer)`);
      let s2 = s1;
      if (!isLast) {
        this.h.declareIntrinsic(`declare <16 x i8> @llvm.aarch64.crypto.aesmc(<16 x i8>)`);
        s2 = this.h.fresh("aes_mc");
        this.h.emit(`${s2} = call <16 x i8> @llvm.aarch64.crypto.aesmc(<16 x i8> ${s1})`);
      }
      const r = this.h.fresh("aes_r");
      this.h.emit(`${r} = xor <16 x i8> ${s2}, ${rk}`);
      return r;
    }
    // Portable software AES round helper (emitted lazily into module IR, zero C runtime dependency)
    const sboxElems = AES_SBOX.map((b) => `i8 ${b}`).join(", ");
    this.h.declareIntrinsic(`@__verin_aes_sbox = private unnamed_addr constant [256 x i8] [${sboxElems}], align 16`);
    const shiftRows = [0, 5, 10, 15, 4, 9, 14, 3, 8, 13, 2, 7, 12, 1, 6, 11];
    const sbLines: string[] = [];
    let acc = "poison";
    for (let k = 0; k < 16; k++) {
      const si = shiftRows[k]!;
      sbLines.push(
        `  %b${k} = extractelement <16 x i8> %st, i32 ${si}`,
        `  %z${k} = zext i8 %b${k} to i64`,
        `  %p${k} = getelementptr inbounds [256 x i8], ptr @__verin_aes_sbox, i64 0, i64 %z${k}`,
        `  %v${k} = load i8, ptr %p${k}, align 1`,
        `  %sr${k} = insertelement <16 x i8> ${acc}, i8 %v${k}, i32 ${k}`,
      );
      acc = `%sr${k}`;
    }
    const splat1 = `<${Array.from({ length: 16 }, () => "i8 1").join(", ")}>`;
    const splat7 = `<${Array.from({ length: 16 }, () => "i8 7").join(", ")}>`;
    const splat27 = `<${Array.from({ length: 16 }, () => "i8 27").join(", ")}>`;
    this.h.declareIntrinsic(
      [
        `define internal <16 x i8> @__verin_aes_round_sw(<16 x i8> %st, <16 x i8> %rk, i1 %do_mc) nounwind readonly {`,
        `entry:`,
        ...sbLines,
        `  br i1 %do_mc, label %mc, label %nomc`,
        `mc:`,
        `  %sh1 = shl <16 x i8> %sr15, ${splat1}`,
        `  %hi = ashr <16 x i8> %sr15, ${splat7}`,
        `  %red = and <16 x i8> %hi, ${splat27}`,
        `  %xt = xor <16 x i8> %sh1, %red`,
        `  %r1 = shufflevector <16 x i8> %sr15, <16 x i8> poison, <16 x i32> <i32 1, i32 2, i32 3, i32 0, i32 5, i32 6, i32 7, i32 4, i32 9, i32 10, i32 11, i32 8, i32 13, i32 14, i32 15, i32 12>`,
        `  %r2 = shufflevector <16 x i8> %sr15, <16 x i8> poison, <16 x i32> <i32 2, i32 3, i32 0, i32 1, i32 6, i32 7, i32 4, i32 5, i32 10, i32 11, i32 8, i32 9, i32 14, i32 15, i32 12, i32 13>`,
        `  %r3 = shufflevector <16 x i8> %sr15, <16 x i8> poison, <16 x i32> <i32 3, i32 0, i32 1, i32 2, i32 7, i32 4, i32 5, i32 6, i32 11, i32 8, i32 9, i32 10, i32 15, i32 12, i32 13, i32 14>`,
        `  %x1 = shufflevector <16 x i8> %xt, <16 x i8> poison, <16 x i32> <i32 1, i32 2, i32 3, i32 0, i32 5, i32 6, i32 7, i32 4, i32 9, i32 10, i32 11, i32 8, i32 13, i32 14, i32 15, i32 12>`,
        `  %m0 = xor <16 x i8> %xt, %x1`,
        `  %m1 = xor <16 x i8> %m0, %r1`,
        `  %m2 = xor <16 x i8> %m1, %r2`,
        `  %m3 = xor <16 x i8> %m2, %r3`,
        `  %res_mc = xor <16 x i8> %m3, %rk`,
        `  ret <16 x i8> %res_mc`,
        `nomc:`,
        `  %res_last = xor <16 x i8> %sr15, %rk`,
        `  ret <16 x i8> %res_last`,
        `}`,
      ].join("\n"),
    );
    const r = this.h.fresh("aes_sw");
    this.h.emit(`${r} = call <16 x i8> @__verin_aes_round_sw(<16 x i8> ${st}, <16 x i8> ${rk}, i1 ${isLast ? "false" : "true"})`);
    return r;
  }

  private emitClmul(aExpr: Expr, bExpr: Expr, imm: number): string {
    const a = this.emitSimdExpr(aExpr, "u64x2");
    const b = this.emitSimdExpr(bExpr, "u64x2");
    const ct = this.h.cryptoTarget;
    if (ct?.pclmul) {
      this.h.declareIntrinsic(`declare <2 x i64> @llvm.x86.pclmulqdq(<2 x i64>, <2 x i64>, i8)`);
      const r = this.h.fresh("clm");
      this.h.emit(`${r} = call <2 x i64> @llvm.x86.pclmulqdq(<2 x i64> ${a}, <2 x i64> ${b}, i8 ${imm & 0x11})`);
      return r;
    }
    const laneA = imm & 1;
    const laneB = (imm >> 4) & 1;
    const la = this.h.fresh("clm_a");
    const lb = this.h.fresh("clm_b");
    this.h.emit(`${la} = extractelement <2 x i64> ${a}, i32 ${laneA}`);
    this.h.emit(`${lb} = extractelement <2 x i64> ${b}, i32 ${laneB}`);
    if (ct?.armPmull) {
      this.h.declareIntrinsic(`declare i128 @llvm.aarch64.neon.pmull64(i64, i64)`);
      const p128 = this.h.fresh("clm_p");
      const r = this.h.fresh("clm");
      this.h.emit(`${p128} = call i128 @llvm.aarch64.neon.pmull64(i64 ${la}, i64 ${lb})`);
      this.h.emit(`${r} = bitcast i128 ${p128} to <2 x i64>`);
      return r;
    }
    this.h.declareIntrinsic(
      [
        `define internal i64 @__verin_clmul32_sw(i64 %x, i64 %y) nounwind readnone alwaysinline {`,
        `entry:`,
        `  %x0 = and i64 %x, 286331153`,
        `  %x1 = and i64 %x, 572662306`,
        `  %x2 = and i64 %x, 1145324612`,
        `  %x3 = and i64 %x, 2290649224`,
        `  %y0 = and i64 %y, 286331153`,
        `  %y1 = and i64 %y, 572662306`,
        `  %y2 = and i64 %y, 1145324612`,
        `  %y3 = and i64 %y, 2290649224`,
        `  %p00 = mul i64 %x0, %y0`,
        `  %p13 = mul i64 %x1, %y3`,
        `  %p22 = mul i64 %x2, %y2`,
        `  %p31 = mul i64 %x3, %y1`,
        `  %a0 = xor i64 %p00, %p13`,
        `  %b0 = xor i64 %p22, %p31`,
        `  %c0 = xor i64 %a0, %b0`,
        `  %z0 = and i64 %c0, 1229782938247303441`,
        `  %p01 = mul i64 %x0, %y1`,
        `  %p10 = mul i64 %x1, %y0`,
        `  %p23 = mul i64 %x2, %y3`,
        `  %p32 = mul i64 %x3, %y2`,
        `  %a1 = xor i64 %p01, %p10`,
        `  %b1 = xor i64 %p23, %p32`,
        `  %c1 = xor i64 %a1, %b1`,
        `  %z1 = and i64 %c1, 2459565876494606882`,
        `  %p02 = mul i64 %x0, %y2`,
        `  %p11 = mul i64 %x1, %y1`,
        `  %p20 = mul i64 %x2, %y0`,
        `  %p33 = mul i64 %x3, %y3`,
        `  %a2 = xor i64 %p02, %p11`,
        `  %b2 = xor i64 %p20, %p33`,
        `  %c2 = xor i64 %a2, %b2`,
        `  %z2 = and i64 %c2, 4919131752989213764`,
        `  %p03 = mul i64 %x0, %y3`,
        `  %p12 = mul i64 %x1, %y2`,
        `  %p21 = mul i64 %x2, %y1`,
        `  %p30 = mul i64 %x3, %y0`,
        `  %a3 = xor i64 %p03, %p12`,
        `  %b3 = xor i64 %p21, %p30`,
        `  %c3 = xor i64 %a3, %b3`,
        `  %z3 = and i64 %c3, -8608480567731124088`,
        `  %z01 = or i64 %z0, %z1`,
        `  %z23 = or i64 %z2, %z3`,
        `  %res = or i64 %z01, %z23`,
        `  ret i64 %res`,
        `}`,
        `define internal <2 x i64> @__verin_clmul64_sw(i64 %x, i64 %y) nounwind readnone {`,
        `entry:`,
        `  %al = and i64 %x, 4294967295`,
        `  %ah = lshr i64 %x, 32`,
        `  %bl = and i64 %y, 4294967295`,
        `  %bh = lshr i64 %y, 32`,
        `  %lo = call i64 @__verin_clmul32_sw(i64 %al, i64 %bl)`,
        `  %hi = call i64 @__verin_clmul32_sw(i64 %ah, i64 %bh)`,
        `  %ax = xor i64 %al, %ah`,
        `  %bx = xor i64 %bl, %bh`,
        `  %mp = call i64 @__verin_clmul32_sw(i64 %ax, i64 %bx)`,
        `  %m1 = xor i64 %mp, %lo`,
        `  %mid = xor i64 %m1, %hi`,
        `  %ml = shl i64 %mid, 32`,
        `  %mh = lshr i64 %mid, 32`,
        `  %rlo = xor i64 %lo, %ml`,
        `  %rhi = xor i64 %hi, %mh`,
        `  %v0 = insertelement <2 x i64> poison, i64 %rlo, i32 0`,
        `  %v1 = insertelement <2 x i64> %v0, i64 %rhi, i32 1`,
        `  ret <2 x i64> %v1`,
        `}`,
      ].join("\n"),
    );
    const r = this.h.fresh("clm_sw");
    this.h.emit(`${r} = call <2 x i64> @__verin_clmul64_sw(i64 ${la}, i64 ${lb})`);
    return r;
  }

  private emitSwizzle(lutExpr: Expr, idxExpr: Expr, dstVi: SimdVectorInfo): string {
    const lut = this.emitSimdExpr(lutExpr, "u8x16");
    // Fast path 1 (100% portable): constant u8x16/u8x32/u8x64 index literal -> single shufflevector!
    if (
      idxExpr.kind === "call" &&
      idxExpr.callee.kind === "ident" &&
      idxExpr.callee.name === dstVi.name &&
      idxExpr.args.length === dstVi.lanes &&
      idxExpr.args.every((a) => a.kind === "int")
    ) {
      const idxs = idxExpr.args.map((a) => {
        const v = (a as { kind: "int"; value: number }).value & 0xff;
        return `i32 ${v < 16 ? v : 16}`;
      });
      const r = this.h.fresh("swz_c");
      this.h.emit(`${r} = shufflevector <16 x i8> ${lut}, <16 x i8> zeroinitializer, <${dstVi.lanes} x i32> <${idxs.join(", ")}>`);
      return r;
    }
    const idx = this.emitSimdExpr(idxExpr, dstVi.name);
    const tgt = this.h.simdTarget ?? "portable";
    const i8Splat = (lanes: number, val: number) => `<${Array.from({ length: lanes }, () => `i8 ${val}`).join(", ")}>`;

    // Fast path 2: Hardware 1-cycle SSSE3 / AVX2 vpshufb (clamp idx >= 16 to -128 so OOB lanes zero identically to WASM i8x16.swizzle!)
    if ((tgt === "ssse3" || tgt === "avx2") && dstVi.lanes === 16) {
      this.h.declareIntrinsic(`declare <16 x i8> @llvm.x86.ssse3.pshuf.b.128(<16 x i8>, <16 x i8>)`);
      const ok = this.h.fresh("swz_ok");
      const m = this.h.fresh("swz_m");
      const r = this.h.fresh("swz_r");
      this.h.emit(`${ok} = icmp ult <16 x i8> ${idx}, ${i8Splat(16, 16)}`);
      this.h.emit(`${m} = select <16 x i1> ${ok}, <16 x i8> ${idx}, <16 x i8> ${i8Splat(16, -128)}`);
      this.h.emit(`${r} = call <16 x i8> @llvm.x86.ssse3.pshuf.b.128(<16 x i8> ${lut}, <16 x i8> ${m})`);
      return r;
    }
    if (tgt === "avx2" && dstVi.lanes === 32) {
      this.h.declareIntrinsic(`declare <32 x i8> @llvm.x86.avx2.pshuf.b(<32 x i8>, <32 x i8>)`);
      const lut32 = this.h.fresh("swz_l32");
      const ok = this.h.fresh("swz_ok");
      const m = this.h.fresh("swz_m");
      const r = this.h.fresh("swz_r");
      const dupIdx = Array.from({ length: 32 }, (_, k) => `i32 ${k & 15}`).join(", ");
      this.h.emit(`${lut32} = shufflevector <16 x i8> ${lut}, <16 x i8> poison, <32 x i32> <${dupIdx}>`);
      this.h.emit(`${ok} = icmp ult <32 x i8> ${idx}, ${i8Splat(32, 16)}`);
      this.h.emit(`${m} = select <32 x i1> ${ok}, <32 x i8> ${idx}, <32 x i8> ${i8Splat(32, -128)}`);
      this.h.emit(`${r} = call <32 x i8> @llvm.x86.avx2.pshuf.b(<32 x i8> ${lut32}, <32 x i8> ${m})`);
      return r;
    }
    if (tgt === "avx2" && dstVi.lanes === 64) {
      this.h.declareIntrinsic(`declare <32 x i8> @llvm.x86.avx2.pshuf.b(<32 x i8>, <32 x i8>)`);
      const lut32 = this.h.fresh("swz_l32");
      const dupIdx = Array.from({ length: 32 }, (_, k) => `i32 ${k & 15}`).join(", ");
      const loMask = Array.from({ length: 32 }, (_, k) => `i32 ${k}`).join(", ");
      const hiMask = Array.from({ length: 32 }, (_, k) => `i32 ${k + 32}`).join(", ");
      const joinMask = Array.from({ length: 64 }, (_, k) => `i32 ${k}`).join(", ");
      const idxLo = this.h.fresh("swz_ilo");
      const idxHi = this.h.fresh("swz_ihi");
      const okLo = this.h.fresh("swz_oklo");
      const okHi = this.h.fresh("swz_okhi");
      const mLo = this.h.fresh("swz_mlo");
      const mHi = this.h.fresh("swz_mhi");
      const rLo = this.h.fresh("swz_rlo");
      const rHi = this.h.fresh("swz_rhi");
      const r = this.h.fresh("swz_r");
      this.h.emit(`${lut32} = shufflevector <16 x i8> ${lut}, <16 x i8> poison, <32 x i32> <${dupIdx}>`);
      this.h.emit(`${idxLo} = shufflevector <64 x i8> ${idx}, <64 x i8> poison, <32 x i32> <${loMask}>`);
      this.h.emit(`${idxHi} = shufflevector <64 x i8> ${idx}, <64 x i8> poison, <32 x i32> <${hiMask}>`);
      this.h.emit(`${okLo} = icmp ult <32 x i8> ${idxLo}, ${i8Splat(32, 16)}`);
      this.h.emit(`${okHi} = icmp ult <32 x i8> ${idxHi}, ${i8Splat(32, 16)}`);
      this.h.emit(`${mLo} = select <32 x i1> ${okLo}, <32 x i8> ${idxLo}, <32 x i8> ${i8Splat(32, -128)}`);
      this.h.emit(`${mHi} = select <32 x i1> ${okHi}, <32 x i8> ${idxHi}, <32 x i8> ${i8Splat(32, -128)}`);
      this.h.emit(`${rLo} = call <32 x i8> @llvm.x86.avx2.pshuf.b(<32 x i8> ${lut32}, <32 x i8> ${mLo})`);
      this.h.emit(`${rHi} = call <32 x i8> @llvm.x86.avx2.pshuf.b(<32 x i8> ${lut32}, <32 x i8> ${mHi})`);
      this.h.emit(`${r} = shufflevector <32 x i8> ${rLo}, <32 x i8> ${rHi}, <64 x i32> <${joinMask}>`);
      return r;
    }
    if (tgt === "neon" && dstVi.lanes === 16) {
      this.h.declareIntrinsic(`declare <16 x i8> @llvm.aarch64.neon.tbl1.v16i8(<16 x i8>, <16 x i8>)`);
      const r = this.h.fresh("swz_r");
      this.h.emit(`${r} = call <16 x i8> @llvm.aarch64.neon.tbl1.v16i8(<16 x i8> ${lut}, <16 x i8> ${idx})`);
      return r;
    }

    // Portable exact swizzle: idx[j] < 16 ? lut[idx[j]] : 0 (zero UB, works on x86/ARM/-mno-ssse3!)
    const lutSlot = this.h.allocaSlot("<16 x i8>", "swz_lut_", 16);
    this.h.emit(`store <16 x i8> ${lut}, ptr ${lutSlot}, align 16`);
    let acc = "zeroinitializer";
    for (let j = 0; j < dstVi.lanes; j++) {
      const iv = this.h.fresh("swz_i");
      const ok = this.h.fresh("swz_ok");
      const cl = this.h.fresh("swz_cl");
      const cl32 = this.h.fresh("swz_c32");
      const ep = this.h.fresh("swz_ep");
      const lv = this.h.fresh("swz_lv");
      const rv = this.h.fresh("swz_rv");
      const nxt = this.h.fresh("swz_v");
      this.h.emit(`${iv} = extractelement ${dstVi.llvmVec} ${idx}, i32 ${j}`);
      this.h.emit(`${ok} = icmp ult i8 ${iv}, 16`);
      this.h.emit(`${cl} = select i1 ${ok}, i8 ${iv}, i8 0`);
      this.h.emit(`${cl32} = zext i8 ${cl} to i32`);
      this.h.emit(`${ep} = getelementptr inbounds i8, ptr ${lutSlot}, i32 ${cl32}`);
      this.h.emit(`${lv} = load i8, ptr ${ep}, align 1`);
      this.h.emit(`${rv} = select i1 ${ok}, i8 ${lv}, i8 0`);
      this.h.emit(`${nxt} = insertelement ${dstVi.llvmVec} ${acc}, i8 ${rv}, i32 ${j}`);
      acc = nxt;
    }
    return acc;
  }

  private emitCast(srcExpr: Expr, src: SimdVectorInfo, dst: SimdVectorInfo): string {
    const a = this.emitSimdExpr(srcExpr, src.name);
    if (src.name === dst.name) return a;
    if (src.llvmVec === dst.llvmVec) return a; // u8x16 -> i8x16 etc.
    const r = this.h.fresh("scast");
    if (src.isFloat && dst.isFloat) {
      this.h.emit(`${r} = ${dst.elemBits > src.elemBits ? "fpext" : "fptrunc"} ${src.llvmVec} ${a} to ${dst.llvmVec}`);
      return r;
    }
    if (!src.isFloat && dst.isFloat) {
      this.h.emit(`${r} = ${src.isSigned ? "sitofp" : "uitofp"} ${src.llvmVec} ${a} to ${dst.llvmVec}`);
      return r;
    }
    if (src.isFloat && !dst.isFloat) {
      const dstSfx = llvmIntrinsicSuffix(dst);
      const srcSfx = llvmIntrinsicSuffix(src);
      const intr = `@llvm.${dst.isSigned ? "fptosi" : "fptoui"}.sat.${dstSfx}.${srcSfx}`;
      this.h.declareIntrinsic(`declare ${dst.llvmVec} ${intr}(${src.llvmVec})`);
      this.h.emit(`${r} = call ${dst.llvmVec} ${intr}(${src.llvmVec} ${a})`);
      return r;
    }
    // Int -> Int
    if (dst.elemBits > src.elemBits) {
      this.h.emit(`${r} = ${src.isSigned ? "sext" : "zext"} ${src.llvmVec} ${a} to ${dst.llvmVec}`);
    } else {
      this.h.emit(`${r} = trunc ${src.llvmVec} ${a} to ${dst.llvmVec}`);
    }
    return r;
  }

  /** Emits `v.store(dst, i)` or `v.store.part(dst, i, count)`. Returns true if handled. */
  tryEmitVoidStore(expr: Expr): boolean {
    if (expr.kind !== "call" || expr.callee.kind !== "prop" || expr.namedArgs.length > 0) return false;
    const p = expr.callee.prop;
    // `v.store(dst, i)`
    if (p === "store" && expr.args.length === 2) {
      const rt = this.inferType(expr.callee.object);
      const vi = rt ? getSimdVectorInfo(rt) : undefined;
      if (!vi) return false;
      const vec = this.emitSimdExpr(expr.callee.object, vi.name);
      const { dpReg, lenReg } = this.h.emitBufPtrLen(expr.args[0]!);
      const idx64 = this.h.emitI64Expr(expr.args[1]!);
      const idxArg = expr.args[1]!;
      const constSafe =
        idxArg.kind === "int" &&
        Number.isInteger(idxArg.value) &&
        idxArg.value >= 0 &&
        /^\d+$/.test(lenReg) &&
        idxArg.value + vi.lanes <= Number(lenReg);
      if (!constSafe) {
        const len64 = this.emitLen64(lenReg);
        const maxOff = /^\d+$/.test(len64) ? String(Number(len64) - vi.lanes) : this.h.fresh("ss_max");
        if (!/^-?\d+$/.test(maxOff)) {
          this.h.emit(`${maxOff} = sub nsw i64 ${len64}, ${vi.lanes}`);
        }
        const ge0 = this.h.fresh("ss_ge0");
        const leMax = this.h.fresh("ss_le");
        const ok = this.h.fresh("ss_ok");
        const exp = this.h.fresh("ss_exp");
        const okLbl = this.h.freshLabel("ss_ok");
        const trapLbl = this.h.freshLabel("ss_oob");
        this.h.emit(`${ge0} = icmp sge i64 ${idx64}, 0`);
        this.h.emit(`${leMax} = icmp sle i64 ${idx64}, ${maxOff}`);
        this.h.emit(`${ok} = and i1 ${ge0}, ${leMax}`);
        this.h.emit(`${exp} = call i1 @llvm.expect.i1(i1 ${ok}, i1 true)`);
        this.h.emitTerm(`br i1 ${exp}, label %${okLbl}, label %${trapLbl}`);
        this.h.label(trapLbl);
        this.h.emitOobTrap();
        this.h.label(okLbl);
      }
      const ptr = this.h.fresh("ss_p");
      this.h.emit(`${ptr} = getelementptr inbounds ${vi.llvmElem}, ptr ${dpReg}, i64 ${idx64}`);
      this.h.emit(`store ${vi.llvmVec} ${vec}, ptr ${ptr}, align 1`);
      return true;
    }
    // `v.store.part(dst, i, count)`
    if (p === "part" && expr.callee.object.kind === "prop" && expr.callee.object.prop === "store" && expr.args.length === 3) {
      const rt = this.inferType(expr.callee.object.object);
      const vi = rt ? getSimdVectorInfo(rt) : undefined;
      if (!vi) return false;
      const vec = this.emitSimdExpr(expr.callee.object.object, vi.name);
      const { dpReg, lenReg } = this.h.emitBufPtrLen(expr.args[0]!);
      const idx64 = this.h.emitI64Expr(expr.args[1]!);
      const cnt64 = this.h.emitI64Expr(expr.args[2]!);
      const len64 = this.emitLen64(lenReg);
      const slot = this.h.allocaSlot(vi.llvmVec, "ssp_", vi.totalBytes);
      this.h.emit(`store ${vi.llvmVec} ${vec}, ptr ${slot}, align ${vi.totalBytes}`);

      // n = min(max(cnt64, 0), N, max(len64 - idx64, 0)) if idx64 >= 0 else 0
      const ge0 = this.h.fresh("ssp_ge0");
      const ltLen = this.h.fresh("ssp_ltl");
      const cGt0 = this.h.fresh("ssp_cg0");
      const can = this.h.fresh("ssp_can1");
      const can2 = this.h.fresh("ssp_can2");
      const writeLbl = this.h.freshLabel("ssp_wr");
      const doneLbl = this.h.freshLabel("ssp_done");
      this.h.emit(`${ge0} = icmp sge i64 ${idx64}, 0`);
      this.h.emit(`${ltLen} = icmp slt i64 ${idx64}, ${len64}`);
      this.h.emit(`${cGt0} = icmp sgt i64 ${cnt64}, 0`);
      this.h.emit(`${can} = and i1 ${ge0}, ${ltLen}`);
      this.h.emit(`${can2} = and i1 ${can}, ${cGt0}`);
      this.h.emitTerm(`br i1 ${can2}, label %${writeLbl}, label %${doneLbl}`);

      this.h.label(writeLbl);
      const c1Gt = this.h.fresh("ssp_c1g");
      const c1 = this.h.fresh("ssp_c1");
      const rem = this.h.fresh("ssp_rem");
      const c2Gt = this.h.fresh("ssp_c2g");
      const n = this.h.fresh("ssp_n");
      const nb64 = vi.elemBytes === 1 ? n : this.h.fresh("ssp_nb64");
      const dstP = this.h.fresh("ssp_dp");
      this.h.emit(`${c1Gt} = icmp sgt i64 ${cnt64}, ${vi.lanes}`);
      this.h.emit(`${c1} = select i1 ${c1Gt}, i64 ${vi.lanes}, i64 ${cnt64}`);
      this.h.emit(`${rem} = sub nsw i64 ${len64}, ${idx64}`);
      this.h.emit(`${c2Gt} = icmp sgt i64 ${c1}, ${rem}`);
      this.h.emit(`${n} = select i1 ${c2Gt}, i64 ${rem}, i64 ${c1}`);
      if (vi.elemBytes !== 1) {
        this.h.emit(`${nb64} = mul nuw nsw i64 ${n}, ${vi.elemBytes}`);
      }
      this.h.emit(`${dstP} = getelementptr inbounds ${vi.llvmElem}, ptr ${dpReg}, i64 ${idx64}`);
      this.h.declareIntrinsic(`declare void @llvm.memcpy.p0.p0.i64(ptr noalias writeonly, ptr noalias readonly, i64, i1 immarg)`);
      this.h.emit(`call void @llvm.memcpy.p0.p0.i64(ptr align 1 ${dstP}, ptr align 1 ${slot}, i64 ${nb64}, i1 false)`);
      this.h.emitTerm(`br label %${doneLbl}`);

      this.h.label(doneLbl);
      return true;
    }
    return false;
  }

  /** Emits scalar `i1` bool result from a SIMD mask op (`m.any()`, `m.all()`, `m.none()`, `m[k]`). */
  tryEmitScalarBool(expr: Expr): string | null {
    if (expr.kind === "index" && expr.index.kind !== "range") {
      const ot = this.inferType(expr.object);
      const mi = ot ? getSimdMaskInfo(ot) : undefined;
      if (!mi) return null;
      const m = this.emitSimdExpr(expr.object, mi.name);
      const k = this.h.emitI32Expr(expr.index);
      const r = this.h.fresh("mlane");
      this.h.emit(`${r} = extractelement ${mi.llvmVec} ${m}, i32 ${k}`);
      return r;
    }
    if (expr.kind === "call" && expr.callee.kind === "prop" && expr.args.length === 0 && expr.namedArgs.length === 0) {
      const ot = this.inferType(expr.callee.object);
      const mi = ot ? getSimdMaskInfo(ot) : undefined;
      if (!mi) return null;
      const p = expr.callee.prop;
      if (p !== "any" && p !== "all" && p !== "none") return null;
      const m = this.emitSimdExpr(expr.callee.object, mi.name);
      const rawTy = `i${mi.lanes}`;
      const bm = this.h.fresh("mbm");
      const r = this.h.fresh("mchk");
      this.h.emit(`${bm} = bitcast ${mi.llvmVec} ${m} to ${rawTy}`);
      if (p === "any") this.h.emit(`${r} = icmp ne ${rawTy} ${bm}, 0`);
      else if (p === "none") this.h.emit(`${r} = icmp eq ${rawTy} ${bm}, 0`);
      else this.h.emit(`${r} = icmp eq ${rawTy} ${bm}, -1`);
      return r;
    }
    return null;
  }

  /** Emits scalar `i32` directly from an integer SIMD lane extract `v[k]` (elemBits <= 32, zero double roundtrip). */
  tryEmitScalarI32(expr: Expr): string | null {
    if (expr.kind === "index" && expr.index.kind !== "range") {
      const ot = this.inferType(expr.object);
      const vi = ot ? getSimdVectorInfo(ot) : undefined;
      if (!vi || vi.isFloat || vi.elemBits > 32) return null;
      const v = this.emitSimdExpr(expr.object, vi.name);
      const k = this.h.emitI32Expr(expr.index);
      const lane = this.h.fresh("vlane32");
      this.h.emit(`${lane} = extractelement ${vi.llvmVec} ${v}, i32 ${k}`);
      if (vi.elemBits === 32) return lane;
      const r = this.h.fresh("vlaneext");
      this.h.emit(`${r} = ${vi.isSigned ? "sext" : "zext"} ${vi.llvmElem} ${lane} to i32`);
      return r;
    }
    return null;
  }

  /** Emits scalar `i64` result from integer SIMD reductions / mask queries / <=32b lane extracts. */
  tryEmitScalarI64(expr: Expr): string | null {
    if (expr.kind === "index" && expr.index.kind !== "range") {
      const ot = this.inferType(expr.object);
      const vi = ot ? getSimdVectorInfo(ot) : undefined;
      if (!vi || vi.isFloat || vi.elemBits > 32) return null;
      const i32v = this.tryEmitScalarI32(expr)!;
      const r = this.h.fresh("vlane64");
      this.h.emit(`${r} = ${vi.isSigned ? "sext" : "zext"} i32 ${i32v} to i64`);
      return r;
    }
    if (expr.kind === "call" && expr.callee.kind === "prop" && expr.args.length === 0 && expr.namedArgs.length === 0) {
      const ot = this.inferType(expr.callee.object);
      if (!ot) return null;
      const p = expr.callee.prop;
      const mi = getSimdMaskInfo(ot);
      if (mi) {
        if (p === "bitmask") {
          const m = this.emitSimdExpr(expr.callee.object, mi.name);
          return this.emitMaskBitmaskI64(m, mi);
        }
        if (p === "count") {
          const m = this.emitSimdExpr(expr.callee.object, mi.name);
          const bm = this.emitMaskBitmaskI64(m, mi);
          this.h.declareIntrinsic(`declare i64 @llvm.ctpop.i64(i64)`);
          const r = this.h.fresh("mcnt");
          this.h.emit(`${r} = call i64 @llvm.ctpop.i64(i64 ${bm})`);
          return r;
        }
        if (p === "first") {
          const m = this.emitSimdExpr(expr.callee.object, mi.name);
          const bm = this.emitMaskBitmaskI64(m, mi);
          this.h.declareIntrinsic(`declare i64 @llvm.cttz.i64(i64, i1 immarg)`);
          const isZ = this.h.fresh("mfz");
          const tz = this.h.fresh("mftz");
          const r = this.h.fresh("mfirst");
          this.h.emit(`${isZ} = icmp eq i64 ${bm}, 0`);
          this.h.emit(`${tz} = call i64 @llvm.cttz.i64(i64 ${bm}, i1 true)`);
          this.h.emit(`${r} = select i1 ${isZ}, i64 -1, i64 ${tz}`);
          return r;
        }
      }
      const vi = getSimdVectorInfo(ot);
      if (vi && !vi.isFloat && p === "sum") {
        const v = this.emitSimdExpr(expr.callee.object, vi.name);
        let w = v;
        if (vi.elemBits < 64) {
          w = this.h.fresh("sw64");
          this.h.emit(`${w} = ${vi.isSigned ? "sext" : "zext"} ${vi.llvmVec} ${v} to <${vi.lanes} x i64>`);
        }
        const r = this.h.fresh("ssum");
        this.h.declareIntrinsic(`declare i64 @llvm.vector.reduce.add.v${vi.lanes}i64(<${vi.lanes} x i64>)`);
        this.h.emit(`${r} = call i64 @llvm.vector.reduce.add.v${vi.lanes}i64(<${vi.lanes} x i64> ${w})`);
        return r;
      }
    }
    return null;
  }

  /** Emits scalar `double` result from any numeric SIMD query (`v[k]`, `v.sum()`, `v.min()`, `v.max()`, `m.count()`, `m.bitmask()`, `m.first()`). */
  tryEmitScalarNum(expr: Expr): string | null {
    if (expr.kind === "index" && expr.index.kind !== "range") {
      const ot = this.inferType(expr.object);
      const vi = ot ? getSimdVectorInfo(ot) : undefined;
      if (!vi) return null;
      if (
        (vi.name === "u64x2" || vi.name === "i64x2") &&
        expr.index.kind === "int" &&
        expr.index.value === 0 &&
        this.hasScalarLane0(expr.object)
      ) {
        const lane = this.emitLane0I64(expr.object, vi);
        return this.emitLaneToDouble(lane, vi);
      }
      const v = this.emitSimdExpr(expr.object, vi.name);
      const k = this.h.emitI32Expr(expr.index);
      const lane = this.h.fresh("vlane");
      this.h.emit(`${lane} = extractelement ${vi.llvmVec} ${v}, i32 ${k}`);
      return this.emitLaneToDouble(lane, vi);
    }
    if (expr.kind === "call" && expr.callee.kind === "prop" && expr.args.length === 0 && expr.namedArgs.length === 0) {
      const ot = this.inferType(expr.callee.object);
      if (!ot) return null;
      const p = expr.callee.prop;
      const mi = getSimdMaskInfo(ot);
      if (mi && (p === "count" || p === "bitmask" || p === "first")) {
        const i64v = this.tryEmitScalarI64(expr)!;
        const d = this.h.fresh("m2d");
        this.h.emit(`${d} = ${p === "bitmask" ? "uitofp" : "sitofp"} i64 ${i64v} to double`);
        return d;
      }
      const vi = getSimdVectorInfo(ot);
      if (vi) {
        if (p === "sum") {
          if (!vi.isFloat) {
            const i64v = this.tryEmitScalarI64(expr)!;
            const d = this.h.fresh("s2d");
            this.h.emit(`${d} = ${vi.elem === "u64" ? "uitofp" : "sitofp"} i64 ${i64v} to double`);
            return d;
          }
          // Deterministic left-to-right f64 sum for bit-exact parity with WASM & Simulator
          const v = this.emitSimdExpr(expr.callee.object, vi.name);
          let acc = "";
          for (let k = 0; k < vi.lanes; k++) {
            const l = this.h.fresh("fsl");
            this.h.emit(`${l} = extractelement ${vi.llvmVec} ${v}, i32 ${k}`);
            const ld = this.emitLaneToDouble(l, vi);
            if (k === 0) {
              acc = ld;
            } else {
              const nxt = this.h.fresh("fsa");
              this.h.emit(`${nxt} = fadd double ${acc}, ${ld}`);
              acc = nxt;
            }
          }
          return acc;
        }
        if (p === "min" || p === "max") {
          const v = this.emitSimdExpr(expr.callee.object, vi.name);
          const isMax = p === "max";
          let acc = this.h.fresh("hrm0");
          this.h.emit(`${acc} = extractelement ${vi.llvmVec} ${v}, i32 0`);
          for (let k = 1; k < vi.lanes; k++) {
            const l = this.h.fresh("hrml");
            const cmp = this.h.fresh("hrmc");
            const nxt = this.h.fresh("hrmn");
            this.h.emit(`${l} = extractelement ${vi.llvmVec} ${v}, i32 ${k}`);
            if (vi.isFloat) {
              if (isMax) {
                this.h.emit(`${cmp} = fcmp olt ${vi.llvmElem} ${acc}, ${l}`);
                this.h.emit(`${nxt} = select i1 ${cmp}, ${vi.llvmElem} ${l}, ${vi.llvmElem} ${acc}`);
              } else {
                this.h.emit(`${cmp} = fcmp olt ${vi.llvmElem} ${l}, ${acc}`);
                this.h.emit(`${nxt} = select i1 ${cmp}, ${vi.llvmElem} ${l}, ${vi.llvmElem} ${acc}`);
              }
            } else {
              const pred = vi.isSigned ? (isMax ? "sgt" : "slt") : (isMax ? "ugt" : "ult");
              this.h.emit(`${cmp} = icmp ${pred} ${vi.llvmElem} ${l}, ${acc}`);
              this.h.emit(`${nxt} = select i1 ${cmp}, ${vi.llvmElem} ${l}, ${vi.llvmElem} ${acc}`);
            }
            acc = nxt;
          }
          return this.emitLaneToDouble(acc, vi);
        }
      }
    }
    return null;
  }
}
