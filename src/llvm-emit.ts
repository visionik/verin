import type { Expr, MatchArm, MatchPattern, Stmt } from "./ast.ts";
import type { CheckedProgram } from "./checker.ts";
import { buildIr, inferBlockLocalTypes, isExprNumericWith, type IrFieldSlot, type IrModule } from "./ir.ts";
import { BIN_OP_CODES, UN_OP_CODES, type EmitWasmOptions } from "./wasm-emit.ts";

export interface EmitLlvmOptions extends EmitWasmOptions {
  /** Optional LLVM target triple (defaults to host / unspecified so `clang` picks native target). */
  targetTriple?: string;
  /** Prefix for exported C symbols (defaults to `"ss_machine"`). */
  symbolPrefix?: string;
}

const CAP_NAMESPACES = new Set([
  "pty", "fs", "git", "web", "sh", "proc", "data", "json", "math", "crypto", "host",
  "frame", "grammar", "flags", "telemetry", "stream", "kv", "sql", "clock", "rand", "bytes",
]);

const SS_NULL = "18444492273895866368";   // 0xfff8000000000000ULL
const SS_FALSE = "18444773748872577024";  // 0xfff9000000000000ULL
const SS_TRUE = "18444773748872577025";   // 0xfff9000000000001ULL
const SS_TAG_STR = "18445055223849287680"; // 0xfffa000000000000ULL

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
    const flags = 4 | (isAscii ? 1 : 0); // SS_STR_STATIC | SS_STR_ASCII
    const entry = { sym, sstrSym, byteLen, encoded, flags, hash };
    this.map.set(s, entry);
    this.list.push(entry);
    return { sym, sstrSym, byteLen, hash };
  }

  emitGlobals(): string[] {
    const out: string[] = [];
    for (const e of this.list) {
      out.push(`${e.sym} = private unnamed_addr constant [${e.byteLen + 1} x i8] c"${e.encoded}", align 1`);
      out.push(
        `${e.sstrSym} = private unnamed_addr constant %SsStr { i32 1, i32 ${e.byteLen}, i32 ${e.flags}, i32 ${e.hash}, ptr ${e.sym} }, align 8`,
      );
    }
    return out;
  }
}

class LlvmFnBuilder {
  private ir: IrModule;
  private strings: LlvmStringPool;
  private allocas: string[] = [];
  private body: string[] = [];
  private tmpId = 0;
  private lblId = 0;
  private terminated = false;
  private inUserFn: boolean;
  private returnType: "void" | "i32" | "i64";
  private localSlots = new Map<string, { ptr: string; ty: "f64" | "val" }>();
  private numericLocalNames = new Set<string>();
  private userFnNames: Set<string>;
  private viewIdByName: Map<string, number>;
  private defaultDoneId: number;

  constructor(
    ir: IrModule,
    strings: LlvmStringPool,
    returnType: "void" | "i32" | "i64",
    inUserFn = false,
  ) {
    this.ir = ir;
    this.strings = strings;
    this.returnType = returnType;
    this.inUserFn = inUserFn;
    this.userFnNames = new Set(ir.fns.map((f) => f.name));
    this.viewIdByName = new Map(ir.views.map((v) => [v.name, v.id]));
    this.defaultDoneId =
      ir.checked.stateIds.get("done") ?? ir.states.find((s) => s.isFinal)?.id ?? 0;
  }

  fresh(prefix = "t"): string {
    return `%${prefix}${this.tmpId++}`;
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

  allocaSlot(ty: "double" | "i64" | "i32" | "i1", hint = "loc"): string {
    const p = this.fresh(hint);
    this.allocas.push(`  ${p} = alloca ${ty}, align ${ty === "i1" ? 1 : ty === "i32" ? 4 : 8}`);
    return p;
  }

  bindLocals(
    paramRegs: Array<{ name: string; reg: string }>,
    stmts: Stmt[],
  ): void {
    this.localSlots.clear();
    this.numericLocalNames.clear();
    const paramNames = paramRegs.map((p) => p.name);
    const localTypes = inferBlockLocalTypes(this.ir, paramNames, stmts, this.inUserFn);
    for (const p of paramRegs) {
      const slot = this.allocaSlot("i64", `p_${sanitizeSym(p.name)}_`);
      this.emit(`store i64 ${p.reg}, ptr ${slot}, align 8`);
      this.localSlots.set(p.name, { ptr: slot, ty: "val" });
    }
    for (const [name, ty] of localTypes) {
      if (this.localSlots.has(name)) continue;
      if (ty === "f64") {
        const slot = this.allocaSlot("double", `f_${sanitizeSym(name)}_`);
        this.emit(`store double 0.0, ptr ${slot}, align 8`);
        this.localSlots.set(name, { ptr: slot, ty: "f64" });
        this.numericLocalNames.add(name);
      } else {
        const slot = this.allocaSlot("i64", `v_${sanitizeSym(name)}_`);
        this.emit(`store i64 ${SS_NULL}, ptr ${slot}, align 8`);
        this.localSlots.set(name, { ptr: slot, ty: "val" });
      }
    }
  }

  clearLocals(): void {
    this.localSlots.clear();
    this.numericLocalNames.clear();
  }

  private lookupDurable(name: string): IrFieldSlot | undefined {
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
    if (this.ir.fuelMetering === "off") return;
    if (this.ir.fuelMetering === "loops" && !isLoop) return;
    const fptr = this.fresh("fuel_p");
    const cur = this.fresh("fuel_cur");
    const nxt = this.fresh("fuel_nxt");
    const oob = this.fresh("fuel_oob");
    const exp = this.fresh("fuel_exp");
    const trapLbl = this.freshLabel("fuel_trap");
    const okLbl = this.freshLabel("fuel_ok");

    this.emit(`${fptr} = getelementptr inbounds %SsRtHeader, ptr %m, i32 0, i32 1`);
    this.emit(`${cur} = load i32, ptr ${fptr}, align 4`);
    this.emit(`${nxt} = sub nsw i32 ${cur}, ${cost}`);
    this.emit(`store i32 ${nxt}, ptr ${fptr}, align 4`);
    this.emit(`${oob} = icmp sle i32 ${nxt}, 0`);
    this.emit(`${exp} = call i1 @llvm.expect.i1(i1 ${oob}, i1 false)`);
    this.emitTerm(`br i1 ${exp}, label %${trapLbl}, label %${okLbl}`);

    this.label(trapLbl);
    this.emit(`call void @ss_trap_fuel(ptr %m) cold`);
    this.emitTerm(`unreachable`);

    this.label(okLbl);
  }

  private isNumeric(expr: Expr): boolean {
    const combined = new Set<string>([...this.ir.numericRootVars, ...this.numericLocalNames]);
    return isExprNumericWith(expr, combined, this.ir.numericFnNames);
  }

  private isNonCapMethodCall(
    expr: Expr,
  ): expr is Extract<Expr, { kind: "call" }> & { callee: Extract<Expr, { kind: "prop" }> } {
    if (expr.kind !== "call" || expr.callee.kind !== "prop" || expr.namedArgs.length > 0) return false;
    if (expr.callee.object.kind === "ident" && CAP_NAMESPACES.has(expr.callee.object.name)) return false;
    if (expr.callee.object.kind === "ident" && this.userFnNames.has(`${expr.callee.object.name}__${expr.callee.prop}`)) {
      return false;
    }
    return true;
  }

  emitStrLit(s: string): string {
    const { sstrSym } = this.strings.intern(s);
    const pi = this.fresh("sp");
    const res = this.fresh("str");
    this.emit(`${pi} = ptrtoint ptr ${sstrSym} to i64`);
    this.emit(`${res} = or i64 ${pi}, ${SS_TAG_STR}`);
    return res;
  }

  emitNumExpr(expr: Expr): string {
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
          const v = this.fresh("v");
          const d = this.fresh("d");
          this.emit(`${v} = load i64, ptr ${loc.ptr}, align 8`);
          this.emit(`${d} = call double @ss_unbox_f64(i64 ${v})`);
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
          this.emit(`${d} = call double @ss_unbox_f64(i64 ${v})`);
          return d;
        }
        const v = this.emitExpr(expr);
        const d = this.fresh("d");
        this.emit(`${d} = call double @ss_unbox_f64(i64 ${v})`);
        return d;
      }
      case "prop":
        if (expr.prop === "len") {
          const obj = this.emitExpr(expr.object);
          const n = this.fresh("len");
          const d = this.fresh("d");
          this.emit(`${n} = call i32 @ss_val_len(i64 ${obj})`);
          this.emit(`${d} = sitofp i32 ${n} to double`);
          return d;
        }
        break;
      case "call":
        if (expr.callee.kind === "ident" && expr.callee.name === "int" && expr.args.length >= 1) {
          const v = this.emitExpr(expr.args[0]);
          const d = this.fresh("d");
          this.emit(`${d} = call double @ss_to_int(i64 ${v})`);
          return d;
        }
        // Hardware LLVM math intrinsics (zero SsList allocation, single SSE/AVX instruction!)
        if (expr.callee.kind === "prop" && expr.callee.object.kind === "ident" && expr.callee.object.name === "math") {
          const fn = expr.callee.prop;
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
          if (fn === "min" && expr.args.length === 2) {
            const a = this.emitNumExpr(expr.args[0]);
            const b = this.emitNumExpr(expr.args[1]);
            const r = this.fresh("mmin");
            this.emit(`${r} = call double @llvm.minnum.f64(double ${a}, double ${b})`);
            return r;
          }
          if (fn === "max" && expr.args.length === 2) {
            const a = this.emitNumExpr(expr.args[0]);
            const b = this.emitNumExpr(expr.args[1]);
            const r = this.fresh("mmax");
            this.emit(`${r} = call double @llvm.maxnum.f64(double ${a}, double ${b})`);
            return r;
          }
        }
        if (this.isNonCapMethodCall(expr)) {
          const m = expr.callee.prop;
          if (m === "indexOf" && (expr.args.length === 1 || expr.args.length === 2)) {
            const obj = this.emitExpr(expr.callee.object);
            const sub = this.emitExpr(expr.args[0]);
            const from = expr.args.length === 2 ? this.emitI32Expr(expr.args[1]) : "0";
            const idx = this.fresh("idx");
            const d = this.fresh("d");
            this.emit(`${idx} = call i32 @ss_str_index_of(ptr %m, i64 ${obj}, i64 ${sub}, i32 ${from})`);
            this.emit(`${d} = sitofp i32 ${idx} to double`);
            return d;
          }
          if (m === "charCode" && expr.args.length <= 1) {
            const obj = this.emitExpr(expr.callee.object);
            const pos = expr.args.length === 1 ? this.emitI32Expr(expr.args[0]) : "0";
            const cc = this.fresh("cc");
            const d = this.fresh("d");
            this.emit(`${cc} = call i32 @ss_str_char_code(ptr %m, i64 ${obj}, i32 ${pos})`);
            this.emit(`${d} = sitofp i32 ${cc} to double`);
            return d;
          }
        }
        break;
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
          this.emit(`${res} = ${op} double ${l}, ${r}`);
          return res;
        }
        break;
      case "ternary": {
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
    this.emit(`${d} = call double @ss_unbox_f64(i64 ${v})`);
    return d;
  }

  emitI32Expr(expr: Expr): string {
    if (expr.kind === "int") return String(Math.trunc(expr.value) | 0);
    if (this.isNumeric(expr)) {
      const d = this.emitNumExpr(expr);
      const r = this.fresh("i");
      this.emit(`${r} = fptosi double ${d} to i32`);
      return r;
    }
    const v = this.emitExpr(expr);
    const r = this.fresh("i");
    this.emit(`${r} = call i32 @ss_unbox_i32(i64 ${v})`);
    return r;
  }

  emitBoolExpr(expr: Expr): string {
    switch (expr.kind) {
      case "bool":
        return expr.value ? "true" : "false";
      case "null":
        return "false";
      case "int":
      case "float":
        return expr.value !== 0 && !Number.isNaN(expr.value) ? "true" : "false";
      case "unary":
        if (expr.op === "!") {
          const inner = this.emitBoolExpr(expr.expr);
          const r = this.fresh("not");
          this.emit(`${r} = xor i1 ${inner}, true`);
          return r;
        }
        break;
      case "binary":
        if (expr.op === "&&" || expr.op === "||") {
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
          this.emit(`${cmp} = fcmp ${pred} double ${l}, ${r}`);
          return cmp;
        }
        if (expr.op === "==" || expr.op === "!=") {
          const a = this.emitExpr(expr.left);
          const b = this.emitExpr(expr.right);
          const eqI = this.fresh("eqi");
          const cmp = this.fresh("eqb");
          this.emit(`${eqI} = call i32 @ss_val_eq_i32(i64 ${a}, i64 ${b})`);
          this.emit(`${cmp} = icmp ${expr.op === "==" ? "ne" : "eq"} i32 ${eqI}, 0`);
          return cmp;
        }
        break;
      case "call":
        if (this.isNonCapMethodCall(expr)) {
          const m = expr.callee.prop;
          if (m === "starts" && expr.args.length === 1) {
            const obj = this.emitExpr(expr.callee.object);
            const arg = this.emitExpr(expr.args[0]);
            const c = this.fresh("st");
            const b = this.fresh("b");
            this.emit(`${c} = call i32 @ss_str_starts(ptr %m, i64 ${obj}, i64 ${arg})`);
            this.emit(`${b} = icmp ne i32 ${c}, 0`);
            return b;
          }
          if (m === "ends" && expr.args.length === 1) {
            const obj = this.emitExpr(expr.callee.object);
            const arg = this.emitExpr(expr.args[0]);
            const c = this.fresh("en");
            const b = this.fresh("b");
            this.emit(`${c} = call i32 @ss_str_ends(ptr %m, i64 ${obj}, i64 ${arg})`);
            this.emit(`${b} = icmp ne i32 ${c}, 0`);
            return b;
          }
          if (m === "has" && expr.args.length === 1) {
            const obj = this.emitExpr(expr.callee.object);
            const arg = this.emitExpr(expr.args[0]);
            const c = this.fresh("hs");
            const b = this.fresh("b");
            this.emit(`${c} = call i32 @ss_val_has(ptr %m, i64 ${obj}, i64 ${arg})`);
            this.emit(`${b} = icmp ne i32 ${c}, 0`);
            return b;
          }
          if (m === "isInt" && expr.args.length === 0) {
            const obj = this.emitExpr(expr.callee.object);
            const c = this.fresh("ii");
            const b = this.fresh("b");
            this.emit(`${c} = call i32 @ss_str_is_int(ptr %m, i64 ${obj})`);
            this.emit(`${b} = icmp ne i32 ${c}, 0`);
            return b;
          }
          if (m === "matches" && expr.args.length === 1) {
            const obj = this.emitExpr(expr.callee.object);
            const pat = this.emitExpr(expr.args[0]);
            const c = this.fresh("mt");
            const b = this.fresh("b");
            this.emit(`${c} = call i32 @ss_str_matches(ptr %m, i64 ${obj}, i64 ${pat})`);
            this.emit(`${b} = icmp ne i32 ${c}, 0`);
            return b;
          }
        }
        break;
    }
    const v = this.emitExpr(expr);
    const t = this.fresh("tr");
    const b = this.fresh("b");
    this.emit(`${t} = call i32 @ss_is_truthy(i64 ${v})`);
    this.emit(`${b} = icmp ne i32 ${t}, 0`);
    return b;
  }

  emitBoxBool(bReg: string): string {
    const r = this.fresh("bb");
    this.emit(`${r} = select i1 ${bReg}, i64 ${SS_TRUE}, i64 ${SS_FALSE}`);
    return r;
  }

  emitExpr(expr: Expr): string {
    switch (expr.kind) {
      case "int":
      case "float": {
        const r = this.fresh("num");
        this.emit(`${r} = call i64 @ss_box_f64(double ${llvmDouble(expr.value)})`);
        return r;
      }
      case "bool":
        return expr.value ? SS_TRUE : SS_FALSE;
      case "null":
        return SS_NULL;
      case "bytes":
      case "raw":
        return this.emitStrLit(expr.value);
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
          this.emit(`${next} = call i64 @ss_str_concat(ptr %m, i64 ${acc}, i64 ${rhs})`);
          acc = next;
        }
        return acc;
      }
      case "ident": {
        const loc = this.localSlots.get(expr.name);
        if (loc) {
          if (loc.ty === "f64") {
            const d = this.fresh("d");
            const b = this.fresh("bx");
            this.emit(`${d} = load double, ptr ${loc.ptr}, align 8`);
            this.emit(`${b} = call i64 @ss_box_f64(double ${d})`);
            return b;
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
            this.emit(`${b} = call i64 @ss_box_f64(double ${d})`);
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
          this.emit(`${r} = call i64 @ss_machine_eval_view(ptr %m, i32 ${vId}, ptr null, i32 0)`);
          return r;
        }
        return SS_NULL;
      }
      case "subject": {
        const p = this.fresh("subp");
        const v = this.fresh("subv");
        this.emit(`${p} = getelementptr inbounds %SsRtHeader, ptr %m, i32 0, i32 9`);
        this.emit(`${v} = load i64, ptr ${p}, align 8`);
        return v;
      }
      case "subject_prop": {
        const p = this.fresh("subp");
        const subj = this.fresh("subv");
        this.emit(`${p} = getelementptr inbounds %SsRtHeader, ptr %m, i32 0, i32 9`);
        this.emit(`${subj} = load i64, ptr ${p}, align 8`);
        const { sym, byteLen, hash } = this.strings.intern(expr.prop);
        const r = this.fresh("sp");
        this.emit(`${r} = call i64 @ss_get_prop_h(ptr %m, i64 ${subj}, ptr ${sym}, i32 ${byteLen}, i32 ${hash})`);
        return r;
      }
      case "list": {
        const l = this.fresh("lst");
        this.emit(`${l} = call i64 @ss_list_new(ptr %m)`);
        for (const it of expr.items) {
          if (it.kind === "spread") {
            const sv = this.emitExpr(it.expr);
            this.emit(`call i64 @ss_list_extend(ptr %m, i64 ${l}, i64 ${sv})`);
          } else {
            const iv = this.emitExpr(it);
            this.emit(`call i64 @ss_list_push(ptr %m, i64 ${l}, i64 ${iv})`);
          }
        }
        return l;
      }
      case "record": {
        const hasSpread = expr.entries.some((e) => e.spread);
        const cap = !hasSpread && expr.entries.length <= 2 ? 4 : !hasSpread && expr.entries.length <= 5 ? 8 : 16;
        const r = this.fresh("rec");
        this.emit(`${r} = call i64 @ss_rec_new_cap(ptr %m, i32 ${cap})`);
        for (const en of expr.entries) {
          if (en.spread) {
            const sv = this.emitExpr(en.value);
            this.emit(`call i64 @ss_rec_merge(ptr %m, i64 ${r}, i64 ${sv})`);
          } else {
            const val = this.emitExpr(en.value);
            const { sstrSym } = this.strings.intern(en.key);
            this.emit(`call i64 @ss_rec_set_sstr(ptr %m, i64 ${r}, ptr ${sstrSym}, i64 ${val})`);
          }
        }
        return r;
      }
      case "prop": {
        const obj = this.emitExpr(expr.object);
        if (expr.prop === "len") {
          const n = this.fresh("len");
          const d = this.fresh("ld");
          const b = this.fresh("lb");
          this.emit(`${n} = call i32 @ss_val_len(i64 ${obj})`);
          this.emit(`${d} = sitofp i32 ${n} to double`);
          this.emit(`${b} = call i64 @ss_box_f64(double ${d})`);
          return b;
        }
        const { sym, byteLen, hash } = this.strings.intern(expr.prop);
        const r = this.fresh("pr");
        this.emit(`${r} = call i64 @ss_get_prop_h(ptr %m, i64 ${obj}, ptr ${sym}, i32 ${byteLen}, i32 ${hash})`);
        return r;
      }
      case "index": {
        const obj = this.emitExpr(expr.object);
        const idx = this.emitExpr(expr.index);
        const r = this.fresh("ix");
        this.emit(`${r} = call i64 @ss_get_index(ptr %m, i64 ${obj}, i64 ${idx})`);
        return r;
      }
      case "unary": {
        if (expr.op === "!") return this.emitBoxBool(this.emitBoolExpr(expr));
        if (expr.op === "-") {
          const d = this.emitNumExpr(expr);
          const b = this.fresh("nb");
          this.emit(`${b} = call i64 @ss_box_f64(double ${d})`);
          return b;
        }
        const a = this.emitExpr(expr.expr);
        const r = this.fresh("un");
        this.emit(`${r} = call i64 @ss_un_op(ptr %m, i32 ${UN_OP_CODES[expr.op] ?? 0}, i64 ${a})`);
        return r;
      }
      case "binary": {
        if (expr.op === "&&" || expr.op === "||") {
          const slot = this.allocaSlot("i64", "binsc_");
          const lhs = this.emitExpr(expr.left);
          this.emit(`store i64 ${lhs}, ptr ${slot}, align 8`);
          const tr = this.fresh("tr");
          const cond = this.fresh("b");
          this.emit(`${tr} = call i32 @ss_is_truthy(i64 ${lhs})`);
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
          this.emit(`${b} = call i64 @ss_box_f64(double ${d})`);
          return b;
        }
        if (
          (expr.op === "<" || expr.op === "<=" || expr.op === ">" || expr.op === ">=") &&
          (this.isNumeric(expr.left) || this.isNumeric(expr.right))
        ) {
          return this.emitBoxBool(this.emitBoolExpr(expr));
        }
        if (expr.op === "==" || expr.op === "!=") {
          return this.emitBoxBool(this.emitBoolExpr(expr));
        }
        if (expr.op === "+" && (expr.left.kind === "string" || expr.right.kind === "string")) {
          const a = this.emitExpr(expr.left);
          const b = this.emitExpr(expr.right);
          const r = this.fresh("cat");
          this.emit(`${r} = call i64 @ss_str_concat(ptr %m, i64 ${a}, i64 ${b})`);
          return r;
        }
        const a = this.emitExpr(expr.left);
        const b = this.emitExpr(expr.right);
        const r = this.fresh("bin");
        this.emit(`${r} = call i64 @ss_bin_op(ptr %m, i32 ${BIN_OP_CODES[expr.op] ?? 0}, i64 ${a}, i64 ${b})`);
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
        this.emit(`${r} = call i64 @ss_range_new(ptr %m, i64 ${s}, i64 ${e}, i32 ${expr.inclusive ? 1 : 0})`);
        return r;
      }
      case "call":
        return this.emitCall(expr);
      case "match":
        return this.emitMatch(expr.subject, expr.arms);
      case "try":
      case "try_propagate":
        return this.emitExpr(expr.expr);
      case "pipe":
        return this.emitPipe(expr);
      default:
        return SS_NULL;
    }
  }

  private emitCall(expr: Extract<Expr, { kind: "call" }>): string {
    // Direct built-in calls: int(), str(), len(), in_state()
    if (expr.callee.kind === "ident") {
      const name = expr.callee.name;
      if (name === "int" && expr.args.length >= 1) {
        const v = this.emitExpr(expr.args[0]);
        const d = this.fresh("d");
        const b = this.fresh("b");
        this.emit(`${d} = call double @ss_to_int(i64 ${v})`);
        this.emit(`${b} = call i64 @ss_box_f64(double ${d})`);
        return b;
      }
      if (name === "str" && expr.args.length >= 1) {
        const v = this.emitExpr(expr.args[0]);
        const r = this.fresh("s");
        this.emit(`${r} = call i64 @ss_to_str(ptr %m, i64 ${v})`);
        return r;
      }
      if (name === "len" && expr.args.length >= 1) {
        const v = this.emitExpr(expr.args[0]);
        const n = this.fresh("n");
        const d = this.fresh("d");
        const b = this.fresh("b");
        this.emit(`${n} = call i32 @ss_val_len(i64 ${v})`);
        this.emit(`${d} = sitofp i32 ${n} to double`);
        this.emit(`${b} = call i64 @ss_box_f64(double ${d})`);
        return b;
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
          this.emit(`${sp} = getelementptr inbounds %SsRtHeader, ptr %m, i32 0, i32 0`);
          this.emit(`${cur} = load i32, ptr ${sp}, align 4`);
          this.emit(`${eq} = icmp eq i32 ${cur}, ${stId}`);
          return this.emitBoxBool(eq);
        }
      }
      // User-defined `fn` direct fastcc call!
      if (this.userFnNames.has(name)) {
        const decl = this.ir.checked.program.fns.find((f) => f.name === name)!;
        const args: string[] = ["ptr %m"];
        for (let i = 0; i < decl.params.length; i++) {
          if (i < expr.args.length) {
            args.push(`i64 ${this.emitExpr(expr.args[i])}`);
          } else if (decl.params[i].defaultExpr) {
            args.push(`i64 ${this.emitExpr(decl.params[i].defaultExpr!)}`);
          } else {
            args.push(`i64 ${SS_NULL}`);
          }
        }
        const r = this.fresh("fnr");
        this.emit(`${r} = call fastcc i64 @ss_fn_${sanitizeSym(name)}(${args.join(", ")})`);
        return r;
      }
      // Parameterized view call
      const vId = this.viewIdByName.get(name);
      if (vId !== undefined) {
        const n = expr.args.length;
        if (n === 0) {
          const r = this.fresh("vr");
          this.emit(`${r} = call i64 @ss_machine_eval_view(ptr %m, i32 ${vId}, ptr null, i32 0)`);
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
        this.emit(`${r} = call i64 @ss_machine_eval_view(ptr %m, i32 ${vId}, ptr ${arr}, i32 ${n})`);
        return r;
      }
    }

    // `json.encode(...)` direct runtime call
    if (expr.callee.kind === "prop" && expr.callee.object.kind === "ident" && expr.callee.object.name === "json") {
      if (expr.callee.prop === "encode" && expr.args.length >= 1) {
        const v = this.emitExpr(expr.args[0]);
        const r = this.fresh("je");
        this.emit(`${r} = call i64 @ss_json_encode(ptr %m, i64 ${v})`);
        return r;
      }
    }

    // `math.*` direct LLVM hardware intrinsics (zero SsList alloc!)
    if (expr.callee.kind === "prop" && expr.callee.object.kind === "ident" && expr.callee.object.name === "math") {
      const fn = expr.callee.prop;
      if (
        (fn === "abs" || fn === "floor" || fn === "ceil" || fn === "round") &&
        expr.args.length === 1
      ) {
        const d = this.emitNumExpr(expr);
        const b = this.fresh("mb");
        this.emit(`${b} = call i64 @ss_box_f64(double ${d})`);
        return b;
      }
      if ((fn === "pow" || fn === "min" || fn === "max") && expr.args.length === 2) {
        const d = this.emitNumExpr(expr);
        const b = this.fresh("mb");
        this.emit(`${b} = call i64 @ss_box_f64(double ${d})`);
        return b;
      }
      const argsL = this.fresh("margs");
      this.emit(`${argsL} = call i64 @ss_list_new(ptr %m)`);
      for (const a of expr.args) {
        const av = this.emitExpr(a);
        this.emit(`call i64 @ss_list_push(ptr %m, i64 ${argsL}, i64 ${av})`);
      }
      const { sym, byteLen } = this.strings.intern(expr.callee.prop);
      const r = this.fresh("mr");
      this.emit(`${r} = call i64 @ss_math_call(ptr %m, ptr ${sym}, i32 ${byteLen}, i64 ${argsL})`);
      return r;
    }

    // Specialized direct string/collection method calls (inlined under Full LTO!)
    if (this.isNonCapMethodCall(expr)) {
      const m = expr.callee.prop;
      const obj = this.emitExpr(expr.callee.object);
      if (m === "indexOf" && (expr.args.length === 1 || expr.args.length === 2)) {
        const sub = this.emitExpr(expr.args[0]);
        const from = expr.args.length === 2 ? this.emitI32Expr(expr.args[1]) : "0";
        const idx = this.fresh("idx");
        const d = this.fresh("d");
        const b = this.fresh("b");
        this.emit(`${idx} = call i32 @ss_str_index_of(ptr %m, i64 ${obj}, i64 ${sub}, i32 ${from})`);
        this.emit(`${d} = sitofp i32 ${idx} to double`);
        this.emit(`${b} = call i64 @ss_box_f64(double ${d})`);
        return b;
      }
      if (m === "slice" && expr.args.length === 1) {
        const st = this.emitI32Expr(expr.args[0]);
        const r = this.fresh("sl");
        this.emit(`${r} = call i64 @ss_str_slice2(ptr %m, i64 ${obj}, i32 ${st})`);
        return r;
      }
      if (m === "slice" && expr.args.length === 2) {
        const st = this.emitI32Expr(expr.args[0]);
        const en = this.emitI32Expr(expr.args[1]);
        const r = this.fresh("sl");
        this.emit(`${r} = call i64 @ss_str_slice3(ptr %m, i64 ${obj}, i32 ${st}, i32 ${en})`);
        return r;
      }
      if (m === "starts" && expr.args.length === 1) {
        const p = this.emitExpr(expr.args[0]);
        const c = this.fresh("c");
        const b = this.fresh("b");
        this.emit(`${c} = call i32 @ss_str_starts(ptr %m, i64 ${obj}, i64 ${p})`);
        this.emit(`${b} = icmp ne i32 ${c}, 0`);
        return this.emitBoxBool(b);
      }
      if (m === "ends" && expr.args.length === 1) {
        const p = this.emitExpr(expr.args[0]);
        const c = this.fresh("c");
        const b = this.fresh("b");
        this.emit(`${c} = call i32 @ss_str_ends(ptr %m, i64 ${obj}, i64 ${p})`);
        this.emit(`${b} = icmp ne i32 ${c}, 0`);
        return this.emitBoxBool(b);
      }
      if (m === "charCode" && expr.args.length <= 1) {
        const idx = expr.args.length === 1 ? this.emitI32Expr(expr.args[0]) : "0";
        const cc = this.fresh("cc");
        const d = this.fresh("d");
        const b = this.fresh("b");
        this.emit(`${cc} = call i32 @ss_str_char_code(ptr %m, i64 ${obj}, i32 ${idx})`);
        this.emit(`${d} = sitofp i32 ${cc} to double`);
        this.emit(`${b} = call i64 @ss_box_f64(double ${d})`);
        return b;
      }
      if (m === "trim" && expr.args.length === 0) {
        const r = this.fresh("tr");
        this.emit(`${r} = call i64 @ss_str_trim(ptr %m, i64 ${obj})`);
        return r;
      }
      if (m === "split" && expr.args.length === 1) {
        const sep = this.emitExpr(expr.args[0]);
        const r = this.fresh("sp");
        this.emit(`${r} = call i64 @ss_str_split(ptr %m, i64 ${obj}, i64 ${sep})`);
        return r;
      }
      if (m === "has" && expr.args.length === 1) {
        const k = this.emitExpr(expr.args[0]);
        const c = this.fresh("c");
        const b = this.fresh("b");
        this.emit(`${c} = call i32 @ss_val_has(ptr %m, i64 ${obj}, i64 ${k})`);
        this.emit(`${b} = icmp ne i32 ${c}, 0`);
        return this.emitBoxBool(b);
      }
      if (m === "set" && expr.args.length === 2) {
        const k = this.emitExpr(expr.args[0]);
        const v = this.emitExpr(expr.args[1]);
        const r = this.fresh("rs");
        this.emit(`${r} = call i64 @ss_rec_set_dyn(ptr %m, i64 ${obj}, i64 ${k}, i64 ${v})`);
        return r;
      }
      if (m === "del" && expr.args.length === 1) {
        const k = this.emitExpr(expr.args[0]);
        const r = this.fresh("rd");
        this.emit(`${r} = call i64 @ss_rec_del_dyn(ptr %m, i64 ${obj}, i64 ${k})`);
        return r;
      }
      if (m === "lower" && expr.args.length === 0) {
        const r = this.fresh("lw");
        this.emit(`${r} = call i64 @ss_str_lower(ptr %m, i64 ${obj})`);
        return r;
      }
      if (m === "upper" && expr.args.length === 0) {
        const r = this.fresh("up");
        this.emit(`${r} = call i64 @ss_str_upper(ptr %m, i64 ${obj})`);
        return r;
      }
      if (m === "replace" && expr.args.length === 2) {
        const f = this.emitExpr(expr.args[0]);
        const t = this.emitExpr(expr.args[1]);
        const r = this.fresh("rp");
        this.emit(`${r} = call i64 @ss_str_replace(ptr %m, i64 ${obj}, i64 ${f}, i64 ${t})`);
        return r;
      }
      if (m === "before" && expr.args.length === 1) {
        const d = this.emitExpr(expr.args[0]);
        const r = this.fresh("bf");
        this.emit(`${r} = call i64 @ss_str_before(ptr %m, i64 ${obj}, i64 ${d})`);
        return r;
      }
      if (m === "after" && expr.args.length === 1) {
        const d = this.emitExpr(expr.args[0]);
        const r = this.fresh("af");
        this.emit(`${r} = call i64 @ss_str_after(ptr %m, i64 ${obj}, i64 ${d})`);
        return r;
      }
      if (m === "uriEncode" && expr.args.length === 0) {
        const r = this.fresh("ue");
        this.emit(`${r} = call i64 @ss_str_uri_encode(ptr %m, i64 ${obj})`);
        return r;
      }
      if (m === "uriDecode" && expr.args.length === 0) {
        const r = this.fresh("ud");
        this.emit(`${r} = call i64 @ss_str_uri_decode(ptr %m, i64 ${obj})`);
        return r;
      }
      if (m === "isInt" && expr.args.length === 0) {
        const c = this.fresh("ii");
        const b = this.fresh("b");
        this.emit(`${c} = call i32 @ss_str_is_int(ptr %m, i64 ${obj})`);
        this.emit(`${b} = icmp ne i32 ${c}, 0`);
        return this.emitBoxBool(b);
      }
      if (m === "matches" && expr.args.length === 1) {
        const p = this.emitExpr(expr.args[0]);
        const c = this.fresh("mt");
        const b = this.fresh("b");
        this.emit(`${c} = call i32 @ss_str_matches(ptr %m, i64 ${obj}, i64 ${p})`);
        this.emit(`${b} = icmp ne i32 ${c}, 0`);
        return this.emitBoxBool(b);
      }
      if (m === "join" && expr.args.length === 1) {
        const sep = this.emitExpr(expr.args[0]);
        const r = this.fresh("jn");
        this.emit(`${r} = call i64 @ss_list_join(ptr %m, i64 ${obj}, i64 ${sep})`);
        return r;
      }
      if (m === "reverse" && expr.args.length === 0) {
        const r = this.fresh("rv");
        this.emit(`${r} = call i64 @ss_list_reverse(ptr %m, i64 ${obj})`);
        return r;
      }
      if (m === "keys" && expr.args.length === 0) {
        const r = this.fresh("ks");
        this.emit(`${r} = call i64 @ss_rec_keys(ptr %m, i64 ${obj})`);
        return r;
      }
      if (m === "values" && expr.args.length === 0) {
        const r = this.fresh("vs");
        this.emit(`${r} = call i64 @ss_rec_values(ptr %m, i64 ${obj})`);
        return r;
      }
      if (m === "entries" && expr.args.length === 0) {
        const r = this.fresh("es");
        this.emit(`${r} = call i64 @ss_rec_entries(ptr %m, i64 ${obj})`);
        return r;
      }
      // Generic method fallback (`lower`, `upper`, `replace`, `join`, `before`, `after`, `uriEncode`, `uriDecode`, etc.)
      const argsL = this.fresh("margs");
      this.emit(`${argsL} = call i64 @ss_list_new(ptr %m)`);
      for (const a of expr.args) {
        const av = this.emitExpr(a);
        this.emit(`call i64 @ss_list_push(ptr %m, i64 ${argsL}, i64 ${av})`);
      }
      const { sym, byteLen } = this.strings.intern(m);
      const r = this.fresh("mc");
      this.emit(`${r} = call i64 @ss_method_call(ptr %m, ptr ${sym}, i32 ${byteLen}, i64 ${obj}, i64 ${argsL})`);
      return r;
    }

    return SS_NULL;
  }

  private emitPipe(expr: Extract<Expr, { kind: "pipe" }>): string {
    const left = this.emitExpr(expr.left);
    if (expr.stage.kind === "verb") {
      // Native LLVM loop for `| where(pred)`
      if (expr.stage.name === "where" && expr.stage.args.length === 1) {
        const pred = expr.stage.args[0];
        const out = this.fresh("wout");
        const len = this.fresh("wlen");
        const idxSlot = this.allocaSlot("i32", "wi_");
        const subjPtr = this.fresh("wsp");
        const prevSubj = this.fresh("wprev");
        this.emit(`${subjPtr} = getelementptr inbounds %SsRtHeader, ptr %m, i32 0, i32 9`);
        this.emit(`${prevSubj} = load i64, ptr ${subjPtr}, align 8`);
        this.emit(`${out} = call i64 @ss_list_new(ptr %m)`);
        this.emit(`${len} = call i32 @ss_iter_len(i64 ${left})`);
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
        this.emit(`${item} = call i64 @ss_iter_get(i64 ${left}, i32 ${cur})`);
        this.emit(`store i64 ${item}, ptr ${subjPtr}, align 8`);
        const ok = this.emitBoolExpr(pred);
        this.emitTerm(`br i1 ${ok}, label %${keepLbl}, label %${stepLbl}`);

        this.label(keepLbl);
        this.emit(`call i64 @ss_list_push(ptr %m, i64 ${out}, i64 ${item})`);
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

      const argsL = this.fresh("pargs");
      this.emit(`${argsL} = call i64 @ss_list_new(ptr %m)`);
      for (const a of expr.stage.args) {
        const av = this.emitExpr(a);
        this.emit(`call i64 @ss_list_push(ptr %m, i64 ${argsL}, i64 ${av})`);
      }
      const { sym, byteLen } = this.strings.intern(expr.stage.name);
      const r = this.fresh("pr");
      this.emit(`${r} = call i64 @ss_method_call(ptr %m, ptr ${sym}, i32 ${byteLen}, i64 ${left}, i64 ${argsL})`);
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
            this.emit(`${d} = call double @ss_unbox_f64(i64 ${valReg})`);
            this.emit(`store double ${d}, ptr ${loc.ptr}, align 8`);
          } else {
            this.emit(`store i64 ${valReg}, ptr ${loc.ptr}, align 8`);
          }
        }
        return "true";
      }
      case "literal": {
        let litReg = SS_NULL;
        if (pat.value === null) litReg = SS_NULL;
        else if (typeof pat.value === "boolean") litReg = pat.value ? SS_TRUE : SS_FALSE;
        else if (typeof pat.value === "string") litReg = this.emitStrLit(pat.value);
        else {
          const n = this.fresh("pl");
          this.emit(`${n} = call i64 @ss_box_f64(double ${llvmDouble(pat.value)})`);
          litReg = n;
        }
        const eq = this.fresh("peq");
        const b = this.fresh("pb");
        this.emit(`${eq} = call i64 @ss_bin_op(ptr %m, i32 ${BIN_OP_CODES["=="]}, i64 ${valReg}, i64 ${litReg})`);
        this.emit(`${b} = icmp eq i64 ${eq}, ${SS_TRUE}`);
        return b;
      }
      case "range": {
        const c = this.fresh("pr");
        const b = this.fresh("pb");
        this.emit(
          `${c} = call i32 @ss_in_range(i64 ${valReg}, double ${llvmDouble(pat.start)}, double ${llvmDouble(pat.end)}, i32 ${pat.inclusive ? 1 : 0})`,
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
      case "record": {
        const okSlot = this.allocaSlot("i1", "prec_");
        const isRecI = this.fresh("ir");
        const isRec = this.fresh("irb");
        this.emit(`${isRecI} = call i32 @ss_is_record(i64 ${valReg})`);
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
          this.emit(`${hasI} = call i32 @ss_has_prop_h(i64 ${valReg}, ptr ${sym}, i32 ${byteLen}, i32 ${hash})`);
          this.emit(`${hasB} = icmp ne i32 ${hasI}, 0`);
          this.emitTerm(`br i1 ${hasB}, label %${fLbl}, label %${failLbl}`);
          this.label(fLbl);
          const fv = this.fresh("fv");
          this.emit(`${fv} = call i64 @ss_get_prop_h(ptr %m, i64 ${valReg}, ptr ${sym}, i32 ${byteLen}, i32 ${hash})`);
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
        this.emit(`${isLI} = call i32 @ss_is_list(i64 ${valReg})`);
        this.emit(`${isLB} = icmp ne i32 ${isLI}, 0`);
        this.emitTerm(`br i1 ${isLB}, label %${lenLbl}, label %${endLbl}`);
        this.label(lenLbl);
        const ln = this.fresh("ln");
        const lenOk = this.fresh("lok");
        this.emit(`${ln} = call i32 @ss_iter_len(i64 ${valReg})`);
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
          this.emit(`${iv} = call i64 @ss_iter_get(i64 ${valReg}, i32 ${i})`);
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
          this.emit(`${rv} = call i64 @ss_list_slice(ptr %m, i64 ${valReg}, i32 ${pat.items.length})`);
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
    const subj = this.emitExpr(subject);
    const resSlot = this.allocaSlot("i64", "mres_");
    this.emit(`store i64 ${SS_NULL}, ptr ${resSlot}, align 8`);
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
      for (let i = 0; i < arm.body.length; i++) {
        const st = arm.body[i];
        if (i === arm.body.length - 1 && st.kind === "expr") {
          const v = this.emitExpr(st.expr);
          this.emit(`store i64 ${v}, ptr ${resSlot}, align 8`);
        } else {
          this.emitStmt(st);
        }
      }
      if (!this.terminated) this.emitTerm(`br label %${endLbl}`);
      this.label(nextLbl);
    }
    if (!this.terminated) this.emitTerm(`br label %${endLbl}`);
    this.label(endLbl);
    const out = this.fresh("match_v");
    this.emit(`${out} = load i64, ptr ${resSlot}, align 8`);
    return out;
  }

  emitStmts(stmts: Stmt[]): void {
    for (const st of stmts) {
      if (this.terminated) break;
      this.emitFuel(1, false);
      this.emitStmt(st);
    }
  }

  emitStmt(stmt: Stmt): void {
    switch (stmt.kind) {
      case "assign": {
        const loc = this.localSlots.get(stmt.name);
        if (loc) {
          if (loc.ty === "f64") {
            if (stmt.op === "=") {
              const d = this.emitNumExpr(stmt.value);
              this.emit(`store double ${d}, ptr ${loc.ptr}, align 8`);
            } else {
              const cur = this.fresh("c");
              const rhs = this.emitNumExpr(stmt.value);
              const nxt = this.fresh("n");
              this.emit(`${cur} = load double, ptr ${loc.ptr}, align 8`);
              this.emit(`${nxt} = ${stmt.op === "+=" ? "fadd" : "fsub"} double ${cur}, ${rhs}`);
              this.emit(`store double ${nxt}, ptr ${loc.ptr}, align 8`);
            }
          } else {
            if (stmt.op === "=") {
              const v = this.emitExpr(stmt.value);
              this.emit(`store i64 ${v}, ptr ${loc.ptr}, align 8`);
            } else {
              const cur = this.fresh("c");
              const rhs = this.emitExpr(stmt.value);
              const nxt = this.fresh("n");
              const op = stmt.op === "+=" ? BIN_OP_CODES["+"] : BIN_OP_CODES["-"];
              this.emit(`${cur} = load i64, ptr ${loc.ptr}, align 8`);
              this.emit(`${nxt} = call i64 @ss_bin_op(ptr %m, i32 ${op}, i64 ${cur}, i64 ${rhs})`);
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
              this.emit(`${nxt} = ${stmt.op === "+=" ? "fadd" : "fsub"} double ${cur}, ${rhs}`);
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
                  this.emit(`call void @ss_rec_set_durable(ptr %m, ptr ${p}, i64 ${k}, i64 ${v})`);
                  return;
                }
                if (m === "del" && stmt.value.args.length === 1) {
                  const k = this.emitExpr(stmt.value.args[0]);
                  this.emit(`call void @ss_rec_del_durable(ptr %m, ptr ${p}, i64 ${k})`);
                  return;
                }
                if (
                  m === "slice" &&
                  stmt.value.args.length === 1 &&
                  stmt.value.args[0].kind === "int" &&
                  stmt.value.args[0].value === 1
                ) {
                  this.emit(`call void @ss_list_slice1_durable(ptr %m, ptr ${p})`);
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
              this.emit(`call void @ss_list_append_durable(ptr %m, ptr ${p}, i64 ${item})`);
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
              this.emit(`${nxt} = call i64 @ss_bin_op(ptr %m, i32 ${op}, i64 ${cur}, i64 ${rhs})`);
              valReg = nxt;
            }
            this.emit(`call void @ss_store_durable(ptr %m, ptr ${p}, i64 ${valReg})`);
          }
        }
        return;
      }
      case "emit": {
        const { sym, byteLen } = this.strings.intern(stmt.port);
        if (stmt.args.length === 0) {
          this.emit(`call void @ss_emit0(ptr %m, ptr ${sym}, i32 ${byteLen})`);
        } else if (stmt.args.length === 1) {
          const a0 = this.emitExpr(stmt.args[0]);
          this.emit(`call void @ss_emit1(ptr %m, ptr ${sym}, i32 ${byteLen}, i64 ${a0})`);
        } else if (stmt.args.length === 2) {
          const a0 = this.emitExpr(stmt.args[0]);
          const a1 = this.emitExpr(stmt.args[1]);
          this.emit(`call void @ss_emit2(ptr %m, ptr ${sym}, i32 ${byteLen}, i64 ${a0}, i64 ${a1})`);
        } else if (stmt.args.length === 3) {
          const a0 = this.emitExpr(stmt.args[0]);
          const a1 = this.emitExpr(stmt.args[1]);
          const a2 = this.emitExpr(stmt.args[2]);
          this.emit(`call void @ss_emit3(ptr %m, ptr ${sym}, i32 ${byteLen}, i64 ${a0}, i64 ${a1}, i64 ${a2})`);
        } else {
          const argsL = this.fresh("eargs");
          this.emit(`${argsL} = call i64 @ss_list_new(ptr %m)`);
          for (const a of stmt.args) {
            const av = this.emitExpr(a);
            this.emit(`call i64 @ss_list_push(ptr %m, i64 ${argsL}, i64 ${av})`);
          }
          this.emit(`call void @ss_emit_event(ptr %m, ptr ${sym}, i32 ${byteLen}, i64 ${argsL})`);
        }
        return;
      }
      case "transition": {
        const targetId = this.ir.checked.stateIds.get(stmt.target.state)!;
        const argsL = this.fresh("targs");
        this.emit(`${argsL} = call i64 @ss_list_new(ptr %m)`);
        for (const a of stmt.target.args) {
          const av = this.emitExpr(a);
          this.emit(`call i64 @ss_list_push(ptr %m, i64 ${argsL}, i64 ${av})`);
        }
        this.emit(`call void @ss_transition(ptr %m, i32 ${targetId}, i64 ${argsL})`);
        if (this.returnType === "i32") this.emitTerm(`ret i32 1`);
        else if (this.returnType === "void") this.emitTerm(`ret void`);
        return;
      }
      case "return": {
        const val = stmt.value ? this.emitExpr(stmt.value) : SS_NULL;
        if (this.inUserFn) {
          this.emitTerm(`ret i64 ${val}`);
        } else {
          this.emit(`call void @ss_finish(ptr %m, i32 ${this.defaultDoneId}, i64 ${val})`);
          if (this.returnType === "i32") this.emitTerm(`ret i32 1`);
          else if (this.returnType === "void") this.emitTerm(`ret void`);
        }
        return;
      }
      case "if": {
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
      case "for": {
        if (stmt.iterable.kind === "range") {
          const idxSlot = this.allocaSlot("i32", "fi_");
          const s = this.emitI32Expr(stmt.iterable.start);
          const e = this.emitI32Expr(stmt.iterable.end);
          this.emit(`store i32 ${s}, ptr ${idxSlot}, align 4`);
          const headLbl = this.freshLabel("for_head");
          const bodyLbl = this.freshLabel("for_body");
          const exitLbl = this.freshLabel("for_exit");
          this.emitTerm(`br label %${headLbl}`);

          this.label(headLbl);
          const cur = this.fresh("fi");
          const cmp = this.fresh("fcmp");
          this.emit(`${cur} = load i32, ptr ${idxSlot}, align 4`);
          this.emit(`${cmp} = icmp ${stmt.iterable.inclusive ? "sle" : "slt"} i32 ${cur}, ${e}`);
          this.emitTerm(`br i1 ${cmp}, label %${bodyLbl}, label %${exitLbl}`);

          this.label(bodyLbl);
          this.emitFuel(1, true);
          const iterLoc = this.localSlots.get(stmt.iterVar);
          if (iterLoc) {
            if (iterLoc.ty === "f64") {
              const d = this.fresh("fid");
              this.emit(`${d} = sitofp i32 ${cur} to double`);
              this.emit(`store double ${d}, ptr ${iterLoc.ptr}, align 8`);
            } else {
              const d = this.fresh("fid");
              const b = this.fresh("fib");
              this.emit(`${d} = sitofp i32 ${cur} to double`);
              this.emit(`${b} = call i64 @ss_box_f64(double ${d})`);
              this.emit(`store i64 ${b}, ptr ${iterLoc.ptr}, align 8`);
            }
          }
          this.emitStmts(stmt.body);
          if (!this.terminated) {
            const nxt = this.fresh("fnxt");
            this.emit(`${nxt} = add nsw i32 ${cur}, 1`);
            this.emit(`store i32 ${nxt}, ptr ${idxSlot}, align 4`);
            this.emitTerm(`br label %${headLbl}`);
          }
          this.label(exitLbl);
          return;
        }
        // Generic list iteration
        const lst = this.emitExpr(stmt.iterable);
        const len = this.fresh("flen");
        this.emit(`${len} = call i32 @ss_iter_len(i64 ${lst})`);
        const idxSlot = this.allocaSlot("i32", "fli_");
        this.emit(`store i32 0, ptr ${idxSlot}, align 4`);
        const headLbl = this.freshLabel("forl_head");
        const bodyLbl = this.freshLabel("forl_body");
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
        this.emit(`${item} = call i64 @ss_iter_get(i64 ${lst}, i32 ${cur})`);
        const iterLoc = this.localSlots.get(stmt.iterVar);
        if (iterLoc && iterLoc.ty === "val") {
          this.emit(`store i64 ${item}, ptr ${iterLoc.ptr}, align 8`);
        }
        this.emitStmts(stmt.body);
        if (!this.terminated) {
          const nxt = this.fresh("flnxt");
          this.emit(`${nxt} = add nsw i32 ${cur}, 1`);
          this.emit(`store i32 ${nxt}, ptr ${idxSlot}, align 4`);
          this.emitTerm(`br label %${headLbl}`);
        }
        this.label(exitLbl);
        return;
      }
      case "expr":
        this.emitExpr(stmt.expr);
        return;
      case "assert":
      case "defer":
      case "commit":
      case "rollback":
      case "postpone":
        return;
    }
  }

  finish(signature: string): string {
    const lines = [signature + " {", "entry:"];
    for (const a of this.allocas) lines.push(a);
    for (const b of this.body) lines.push(b);
    if (!this.terminated) {
      if (this.returnType === "void") lines.push("  ret void");
      else if (this.returnType === "i32") lines.push("  ret i32 0");
      else lines.push(`  ret i64 ${SS_NULL}`);
    }
    lines.push("}");
    return lines.join("\n");
  }
}

export function emitLlvm(checked: CheckedProgram, options: EmitLlvmOptions = {}): string {
  const ir = buildIr(checked, { mode: options.mode, fuelMetering: options.fuelMetering });
  const strings = new LlvmStringPool();
  const fnsOut: string[] = [];

  // 1. User `fn` definitions (internal fastcc — inlined aggressively under -O3!)
  for (const fn of checked.program.fns) {
    const b = new LlvmFnBuilder(ir, strings, "i64", true);
    const paramRegs = fn.params.map((p, idx) => ({ name: p.name, reg: `%arg${idx}` }));
    b.bindLocals(paramRegs, fn.body);
    const retSlot = b.allocaSlot("i64", "ret_");
    b.emit(`store i64 ${SS_NULL}, ptr ${retSlot}, align 8`);
    for (let i = 0; i < fn.body.length; i++) {
      if (b.isTerminated()) break;
      const st = fn.body[i];
      if (i === fn.body.length - 1 && st.kind === "expr") {
        const v = b.emitExpr(st.expr);
        b.emit(`store i64 ${v}, ptr ${retSlot}, align 8`);
      } else {
        b.emitStmt(st);
      }
    }
    if (!b.isTerminated()) {
      const rv = b.fresh("rv");
      b.emit(`${rv} = load i64, ptr ${retSlot}, align 8`);
      b.emitTerm(`ret i64 ${rv}`);
    }
    const sigParams = ["ptr noalias %m", ...fn.params.map((_, i) => `i64 %arg${i}`)].join(", ");
    fnsOut.push(b.finish(`define internal fastcc i64 @ss_fn_${sanitizeSym(fn.name)}(${sigParams})`));
  }

  // 2. ss_machine_init(ptr %m)
  {
    const b = new LlvmFnBuilder(ir, strings, "void", false);
    for (const inp of checked.program.inputs) {
      const slot = ir.inputFieldByName.get(inp.name)!;
      const p = b.emitFieldPtr(slot.structFieldIdx);
      if (inp.defaultExpr) {
        const cur = b.fresh("iv");
        const isNull = b.fresh("inull");
        const defLbl = b.freshLabel("inp_def");
        const okLbl = b.freshLabel("inp_ok");
        b.emit(`${cur} = load i64, ptr ${p}, align 8`);
        b.emit(`${isNull} = icmp eq i64 ${cur}, ${SS_NULL}`);
        b.emitTerm(`br i1 ${isNull}, label %${defLbl}, label %${okLbl}`);
        b.label(defLbl);
        const dv = b.emitExpr(inp.defaultExpr);
        const prom = b.fresh("iprom");
        b.emit(`${prom} = call i64 @ss_promote(ptr %m, i64 ${dv})`);
        b.emit(`store i64 ${prom}, ptr ${p}, align 8`);
        b.emitTerm(`br label %${okLbl}`);
        b.label(okLbl);
      }
    }
    for (const v of checked.program.vars) {
      const slot = ir.rootFieldByName.get(v.name)!;
      const p = b.emitFieldPtr(slot.structFieldIdx);
      if (slot.irType === "f64") {
        const d = b.emitNumExpr(v.init);
        b.emit(`store double ${d}, ptr ${p}, align 8`);
      } else {
        const val = b.emitExpr(v.init);
        const prom = b.fresh("rprom");
        b.emit(`${prom} = call i64 @ss_promote(ptr %m, i64 ${val})`);
        b.emit(`store i64 ${prom}, ptr ${p}, align 8`);
      }
    }
    fnsOut.push(b.finish(`define void @ss_machine_init(ptr noalias %m)`));
  }

  // 3. ss_machine_enter_state(ptr %m, i32 %state_id)
  {
    const b = new LlvmFnBuilder(ir, strings, "void", false);
    const doneLbl = b.freshLabel("enter_done");
    const stateLabels = checked.states.map((st) => b.freshLabel(`enter_${sanitizeSym(st.name)}`));
    const cases = checked.states.map((st, idx) => `    i32 ${idx}, label %${stateLabels[idx]}`).join("\n");
    b.emitTerm(`switch i32 %state_id, label %${doneLbl} [\n${cases}\n  ]`);
    checked.states.forEach((st, idx) => {
      b.label(stateLabels[idx]);
      for (const v of st.vars) {
        const slot = ir.stateVarFieldByName.get(v.name)!;
        const p = b.emitFieldPtr(slot.structFieldIdx);
        const val = b.emitExpr(v.init);
        const prom = b.fresh("svprom");
        b.emit(`${prom} = call i64 @ss_promote(ptr %m, i64 ${val})`);
        b.emit(`store i64 ${prom}, ptr ${p}, align 8`);
      }
      if (st.entry.length > 0) b.emitStmts(st.entry);
      if (st.body.length > 0) b.emitStmts(st.body);
      if (!b.isTerminated()) b.emitTerm(`br label %${doneLbl}`);
    });
    b.label(doneLbl);
    b.emitTerm(`ret void`);
    fnsOut.push(b.finish(`define void @ss_machine_enter_state(ptr noalias %m, i32 %state_id)`));
  }

  // 4. ss_machine_exit_state(ptr %m, i32 %state_id)
  {
    const b = new LlvmFnBuilder(ir, strings, "void", false);
    const doneLbl = b.freshLabel("exit_done");
    const stateLabels = checked.states.map((st) => b.freshLabel(`exit_${sanitizeSym(st.name)}`));
    const cases = checked.states.map((st, idx) => `    i32 ${idx}, label %${stateLabels[idx]}`).join("\n");
    b.emitTerm(`switch i32 %state_id, label %${doneLbl} [\n${cases}\n  ]`);
    checked.states.forEach((st, idx) => {
      b.label(stateLabels[idx]);
      if (st.exit.length > 0) b.emitStmts(st.exit);
      if (!b.isTerminated()) b.emitTerm(`br label %${doneLbl}`);
    });
    b.label(doneLbl);
    b.emitTerm(`ret void`);
    fnsOut.push(b.finish(`define void @ss_machine_exit_state(ptr noalias %m, i32 %state_id)`));
  }

  // 5. ss_machine_handle_event(ptr %m, i32 %state_id, i32 %event_id) -> i32 (1=handled, 0=refused)
  {
    const b = new LlvmFnBuilder(ir, strings, "i32", false);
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

        const paramRegs: Array<{ name: string; reg: string }> = [];
        for (let pIdx = 0; pIdx < h.params.length; pIdx++) {
          const r = b.fresh("ea");
          b.emit(`${r} = call i64 @ss_event_arg(ptr %m, i32 ${pIdx})`);
          paramRegs.push({ name: h.params[pIdx], reg: r });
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
            const argsL = b.fresh("targs");
            b.emit(`${argsL} = call i64 @ss_list_new(ptr %m)`);
            for (const a of h.target.args) {
              const av = b.emitExpr(a);
              b.emit(`call i64 @ss_list_push(ptr %m, i64 ${argsL}, i64 ${av})`);
            }
            b.emit(`call void @ss_transition(ptr %m, i32 ${targetId}, i64 ${argsL})`);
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
    fnsOut.push(b.finish(`define i32 @ss_machine_handle_event(ptr noalias %m, i32 %state_id, i32 %event_id)`));
  }

  // 6. ss_machine_check_invariants(ptr %m) -> i32 (1 = ok, -(idx+1) = failed)
  {
    const b = new LlvmFnBuilder(ir, strings, "i32", false);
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
    b.emitTerm(`ret i32 1`);
    fnsOut.push(b.finish(`define i32 @ss_machine_check_invariants(ptr noalias %m)`));
  }

  // 7. ss_machine_eval_view(ptr %m, i32 %view_id, ptr %args, i32 %argc) -> i64
  {
    const b = new LlvmFnBuilder(ir, strings, "i64", true);
    const viewDecls = checked.program.views ?? [];
    const defLbl = b.freshLabel("view_none");
    if (viewDecls.length > 0) {
      const vLabels = viewDecls.map((vw) => b.freshLabel(`view_${sanitizeSym(vw.name)}`));
      const cases = viewDecls.map((_, idx) => `    i32 ${idx}, label %${vLabels[idx]}`).join("\n");
      b.emitTerm(`switch i32 %view_id, label %${defLbl} [\n${cases}\n  ]`);
      viewDecls.forEach((vw, idx) => {
        b.label(vLabels[idx]);
        const paramRegs: Array<{ name: string; reg: string }> = [];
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
          const dv = p.defaultExpr ? b.emitExpr(p.defaultExpr) : SS_NULL;
          b.emit(`store i64 ${dv}, ptr ${pSlot}, align 8`);
          b.emitTerm(`br label %${joinLbl}`);
          b.label(joinLbl);
          const pv = b.fresh("pv");
          b.emit(`${pv} = load i64, ptr ${pSlot}, align 8`);
          paramRegs.push({ name: p.name, reg: pv });
        }
        b.bindLocals(paramRegs, vw.body);
        const resSlot = b.allocaSlot("i64", "vres_");
        b.emit(`store i64 ${SS_NULL}, ptr ${resSlot}, align 8`);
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
    b.emitTerm(`ret i64 ${SS_NULL}`);
    fnsOut.push(b.finish(`define i64 @ss_machine_eval_view(ptr noalias %m, i32 %view_id, ptr %args, i32 %argc)`));
  }

  // 8. ss_machine_step_fast(ptr %m, i32 %event_id, ptr %args, i32 %argc) -> i32
  //    Single-call native hot path: resets step arena, dispatches handle_event, applies transition, checks invariants!
  {
    const b = new LlvmFnBuilder(ir, strings, "i32", false);
    const doneP = b.fresh("dp");
    const isDone = b.fresh("done");
    const isDoneB = b.fresh("doneb");
    const runLbl = b.freshLabel("step_run");
    const retZero = b.freshLabel("step_refused");
    b.emit(`${doneP} = getelementptr inbounds %SsRtHeader, ptr %m, i32 0, i32 4`);
    b.emit(`${isDone} = load i8, ptr ${doneP}, align 1`);
    b.emit(`${isDoneB} = icmp ne i8 ${isDone}, 0`);
    b.emitTerm(`br i1 ${isDoneB}, label %${retZero}, label %${runLbl}`);

    b.label(runLbl);
    b.emit(`call void @ss_rt_reset_step(ptr %m)`);
    const eaP = b.fresh("eap");
    const ecP = b.fresh("ecp");
    b.emit(`${eaP} = getelementptr inbounds %SsRtHeader, ptr %m, i32 0, i32 10`);
    b.emit(`store ptr %args, ptr ${eaP}, align 8`);
    b.emit(`${ecP} = getelementptr inbounds %SsRtHeader, ptr %m, i32 0, i32 11`);
    b.emit(`store i32 %argc, ptr ${ecP}, align 4`);

    const stP = b.fresh("stp");
    const curSt = b.fresh("cst");
    const handled = b.fresh("h");
    const okB = b.fresh("okb");
    const postLbl = b.freshLabel("step_post");
    b.emit(`${stP} = getelementptr inbounds %SsRtHeader, ptr %m, i32 0, i32 0`);
    b.emit(`${curSt} = load i32, ptr ${stP}, align 4`);
    b.emit(`${handled} = call i32 @ss_machine_handle_event(ptr %m, i32 ${curSt}, i32 %event_id)`);
    b.emit(`${okB} = icmp ne i32 ${handled}, 0`);
    b.emitTerm(`br i1 ${okB}, label %${postLbl}, label %${retZero}`);

    b.label(postLbl);
    const pendP = b.fresh("pendp");
    const pendId = b.fresh("pid");
    const hasTrans = b.fresh("ht");
    const transLbl = b.freshLabel("step_trans");
    const invCheckLbl = b.freshLabel("step_inv");
    b.emit(`${pendP} = getelementptr inbounds %SsRtHeader, ptr %m, i32 0, i32 3`);
    b.emit(`${pendId} = load i32, ptr ${pendP}, align 4`);
    b.emit(`${hasTrans} = icmp sge i32 ${pendId}, 0`);
    b.emitTerm(`br i1 ${hasTrans}, label %${transLbl}, label %${invCheckLbl}`);

    b.label(transLbl);
    b.emit(`call void @ss_machine_exit_state(ptr %m, i32 ${curSt})`);
    b.emit(`store i32 ${pendId}, ptr ${stP}, align 4`);
    b.emit(`store i32 -1, ptr ${pendP}, align 4`);
    b.emit(`call void @ss_machine_enter_state(ptr %m, i32 ${pendId})`);
    b.emitTerm(`br label %${invCheckLbl}`);

    b.label(invCheckLbl);
    const invFlagP = b.fresh("ifp");
    const invFlag = b.fresh("ifv");
    const doInv = b.fresh("doinv");
    const runInvLbl = b.freshLabel("step_do_inv");
    const okRetLbl = b.freshLabel("step_ok");
    b.emit(`${invFlagP} = getelementptr inbounds %SsRtHeader, ptr %m, i32 0, i32 5`);
    b.emit(`${invFlag} = load i8, ptr ${invFlagP}, align 1`);
    b.emit(`${doInv} = icmp ne i8 ${invFlag}, 0`);
    b.emitTerm(`br i1 ${doInv}, label %${runInvLbl}, label %${okRetLbl}`);

    b.label(runInvLbl);
    const invRes = b.fresh("ires");
    const invBad = b.fresh("ibad");
    const invExp = b.fresh("iexp");
    const trapLbl = b.freshLabel("step_inv_trap");
    b.emit(`${invRes} = call i32 @ss_machine_check_invariants(ptr %m)`);
    b.emit(`${invBad} = icmp slt i32 ${invRes}, 0`);
    b.emit(`${invExp} = call i1 @llvm.expect.i1(i1 ${invBad}, i1 false)`);
    b.emitTerm(`br i1 ${invExp}, label %${trapLbl}, label %${okRetLbl}`);

    b.label(trapLbl);
    const invIdx = b.fresh("iidx");
    const negRes = b.fresh("nres");
    b.emit(`${negRes} = sub nsw i32 0, ${invRes}`);
    b.emit(`${invIdx} = sub nsw i32 ${negRes}, 1`);
    b.emit(`call void @ss_trap_invariant(ptr %m, i32 ${invIdx}) cold`);
    b.emitTerm(`unreachable`);

    b.label(okRetLbl);
    b.emitTerm(`ret i32 1`);

    b.label(retZero);
    b.emitTerm(`ret i32 0`);
    fnsOut.push(b.finish(`define i32 @ss_machine_step_fast(ptr noalias %m, i32 %event_id, ptr %args, i32 %argc)`));
  }

  // 9. ss_machine_new / ss_machine_set_input / ss_machine_start / ss_machine_free
  const fieldTypes = ir.fields.map((f) => (f.irType === "f64" ? "double" : "i64"));
  const machineStruct = `%MachineState = type { %SsRtHeader${fieldTypes.length > 0 ? ", " + fieldTypes.join(", ") : ""} }`;

  const lifecycleIr = `
define ptr @ss_machine_new(i32 %fuel_limit, i8 %fast_mode) {
entry:
  %szp = getelementptr %MachineState, ptr null, i32 1
  %sz = ptrtoint ptr %szp to i64
  %raw = call ptr @calloc(i64 1, i64 %sz)
  call void @ss_rt_init(ptr %raw, i32 ${ir.initialStateId}, i32 %fuel_limit, i8 %fast_mode)
${ir.fields
  .filter((f) => f.irType === "val")
  .map(
    (f) =>
      `  %init_f_${f.structFieldIdx} = getelementptr inbounds %MachineState, ptr %raw, i32 0, i32 ${f.structFieldIdx}\n  store i64 ${SS_NULL}, ptr %init_f_${f.structFieldIdx}, align 8`,
  )
  .join("\n")}
  ret ptr %raw
}

define void @ss_machine_start(ptr noalias %m) {
entry:
  call void @ss_machine_init(ptr %m)
  call void @ss_machine_enter_state(ptr %m, i32 ${ir.initialStateId})
  ret void
}

define void @ss_machine_free(ptr %m) {
entry:
  call void @ss_rt_destroy(ptr %m)
  call void @free(ptr %m)
  ret void
}
`.trim();

  // Optional setter helpers for each declared `input` (zero-overhead C ABI!)
  const inputSetters = ir.fields
    .filter((f) => f.scope === "input")
    .map(
      (f) => `define void @ss_machine_set_input_${sanitizeSym(f.name)}(ptr noalias %m, i64 %val) {
entry:
  %p = getelementptr inbounds %MachineState, ptr %m, i32 0, i32 ${f.structFieldIdx}
  %prom = call i64 @ss_promote(ptr %m, i64 %val)
  store i64 %prom, ptr %p, align 8
  ret void
}`,
    )
    .join("\n\n");

  const headerLines = [
    `; StateScript LLVM IR (opaque pointers, version=${ir.version}, mode=${ir.mode}, fuel=${ir.fuelMetering})`,
    options.targetTriple ? `target triple = "${options.targetTriple}"` : `; target triple = native host`,
    ``,
    `%SsStr = type { i32, i32, i32, i32, ptr }`,
    `%SsArena = type { ptr, ptr }`,
    `%SsEmitBuf = type { ptr, i32, i32 }`,
    `%SsRtHeader = type { i32, i32, i32, i32, i8, i8, i8, i8, i64, i64, ptr, i32, i32, i64, %SsArena, %SsEmitBuf, ptr, i32, i32 }`,
    machineStruct,
    ``,
    ...strings.emitGlobals(),
    ``,
    `; External C11 runtime & LLVM intrinsics (inlined under clang -O3 -flto=full)`,
    `declare ptr @calloc(i64, i64)`,
    `declare void @free(ptr)`,
    `declare i1 @llvm.expect.i1(i1, i1)`,
    `declare double @llvm.fabs.f64(double)`,
    `declare double @llvm.floor.f64(double)`,
    `declare double @llvm.ceil.f64(double)`,
    `declare double @llvm.pow.f64(double, double)`,
    `declare double @llvm.minnum.f64(double, double)`,
    `declare double @llvm.maxnum.f64(double, double)`,
    `declare void @ss_rt_init(ptr, i32, i32, i8)`,
    `declare void @ss_rt_reset_step(ptr)`,
    `declare void @ss_rt_destroy(ptr)`,
    `declare i64 @ss_box_f64(double)`,
    `declare double @ss_unbox_f64(i64)`,
    `declare i32 @ss_unbox_i32(i64)`,
    `declare i32 @ss_is_truthy(i64)`,
    `declare void @ss_trap_fuel(ptr) cold noreturn`,
    `declare void @ss_trap_invariant(ptr, i32) cold noreturn`,
    `declare i64 @ss_promote(ptr, i64)`,
    `declare void @ss_store_durable(ptr, ptr, i64)`,
    `declare void @ss_rec_set_durable(ptr, ptr, i64, i64)`,
    `declare void @ss_rec_del_durable(ptr, ptr, i64)`,
    `declare void @ss_list_append_durable(ptr, ptr, i64)`,
    `declare void @ss_list_slice1_durable(ptr, ptr)`,
    `declare i64 @ss_str_lit(ptr, ptr, i32)`,
    `declare i64 @ss_str_concat(ptr, i64, i64)`,
    `declare i32 @ss_str_index_of(ptr, i64, i64, i32)`,
    `declare i64 @ss_str_slice2(ptr, i64, i32)`,
    `declare i64 @ss_str_slice3(ptr, i64, i32, i32)`,
    `declare i32 @ss_str_starts(ptr, i64, i64)`,
    `declare i32 @ss_str_ends(ptr, i64, i64)`,
    `declare i32 @ss_str_char_code(ptr, i64, i32)`,
    `declare i64 @ss_str_trim(ptr, i64)`,
    `declare i64 @ss_str_split(ptr, i64, i64)`,
    `declare i64 @ss_str_lower(ptr, i64)`,
    `declare i64 @ss_str_upper(ptr, i64)`,
    `declare i64 @ss_str_replace(ptr, i64, i64, i64)`,
    `declare i64 @ss_str_before(ptr, i64, i64)`,
    `declare i64 @ss_str_after(ptr, i64, i64)`,
    `declare i64 @ss_str_uri_encode(ptr, i64)`,
    `declare i64 @ss_str_uri_decode(ptr, i64)`,
    `declare i32 @ss_str_is_int(ptr, i64)`,
    `declare i32 @ss_str_matches(ptr, i64, i64)`,
    `declare i64 @ss_json_encode(ptr, i64)`,
    `declare i64 @ss_to_str(ptr, i64)`,
    `declare double @ss_to_int(i64)`,
    `declare i64 @ss_list_new(ptr)`,
    `declare i64 @ss_list_push(ptr, i64, i64)`,
    `declare i64 @ss_list_extend(ptr, i64, i64)`,
    `declare i64 @ss_list_slice(ptr, i64, i32)`,
    `declare i32 @ss_is_list(i64)`,
    `declare i32 @ss_iter_len(i64)`,
    `declare i64 @ss_iter_get(i64, i32)`,
    `declare i64 @ss_list_join(ptr, i64, i64)`,
    `declare i64 @ss_list_reverse(ptr, i64)`,
    `declare i64 @ss_rec_new(ptr)`,
    `declare i64 @ss_rec_new_cap(ptr, i32)`,
    `declare i64 @ss_rec_set_lit(ptr, i64, ptr, i32, i64)`,
    `declare i64 @ss_rec_set_sstr(ptr, i64, ptr, i64)`,
    `declare i64 @ss_rec_set_dyn(ptr, i64, i64, i64)`,
    `declare i64 @ss_rec_del_dyn(ptr, i64, i64)`,
    `declare i64 @ss_rec_merge(ptr, i64, i64)`,
    `declare i32 @ss_is_record(i64)`,
    `declare i32 @ss_has_prop_lit(i64, ptr, i32)`,
    `declare i32 @ss_has_prop_h(i64, ptr, i32, i32)`,
    `declare i64 @ss_get_prop_lit(ptr, i64, ptr, i32)`,
    `declare i64 @ss_get_prop_h(ptr, i64, ptr, i32, i32)`,
    `declare i64 @ss_get_index(ptr, i64, i64)`,
    `declare i64 @ss_rec_keys(ptr, i64)`,
    `declare i64 @ss_rec_values(ptr, i64)`,
    `declare i64 @ss_rec_entries(ptr, i64)`,
    `declare i32 @ss_val_len(i64)`,
    `declare i32 @ss_val_eq_i32(i64, i64)`,
    `declare i32 @ss_val_has(ptr, i64, i64)`,
    `declare i64 @ss_bin_op(ptr, i32, i64, i64)`,
    `declare i64 @ss_un_op(ptr, i32, i64)`,
    `declare i32 @ss_in_range(i64, double, double, i32)`,
    `declare i64 @ss_range_new(ptr, i64, i64, i32)`,
    `declare i64 @ss_event_arg(ptr, i32)`,
    `declare void @ss_emit_event(ptr, ptr, i32, i64)`,
    `declare void @ss_emit0(ptr, ptr, i32)`,
    `declare void @ss_emit1(ptr, ptr, i32, i64)`,
    `declare void @ss_emit2(ptr, ptr, i32, i64, i64)`,
    `declare void @ss_emit3(ptr, ptr, i32, i64, i64, i64)`,
    `declare void @ss_transition(ptr, i32, i64)`,
    `declare void @ss_finish(ptr, i32, i64)`,
    `declare i64 @ss_math_call(ptr, ptr, i32, i64)`,
    `declare i64 @ss_method_call(ptr, ptr, i32, i64, i64)`,
    ``,
    ...fnsOut,
    ``,
    lifecycleIr,
    inputSetters ? `\n${inputSetters}` : "",
    ``,
  ];

  return headerLines.join("\n");
}

/**
 * Generates a matching C11 header (`.h`) for the compiled StateScript LLVM module
 * with strongly named state IDs, event IDs, view IDs, and input setters.
 */
export function emitCHeader(checked: CheckedProgram, options: EmitLlvmOptions = {}): string {
  const ir = buildIr(checked, { mode: options.mode, fuelMetering: options.fuelMetering });
  const guard = `SS_GEN_${sanitizeSym(options.symbolPrefix ?? "MACHINE").toUpperCase()}_H`;
  const lines: string[] = [
    `#ifndef ${guard}`,
    `#define ${guard}`,
    `#include "statescript_rt.h"`,
    ``,
    `#ifdef __cplusplus`,
    `extern "C" {`,
    `#endif`,
    ``,
    `typedef struct SsMachine SsMachine;`,
    ``,
    `/* State IDs */`,
    ...ir.states.map((s) => `#define SS_STATE_${sanitizeSym(s.name).toUpperCase()} ${s.id}`),
    ``,
    `/* Event IDs */`,
    ...ir.events.map((e) => `#define SS_EVENT_${sanitizeSym(e.name).toUpperCase()} ${e.id}`),
    ``,
    `/* View IDs */`,
    ...ir.views.map((v) => `#define SS_VIEW_${sanitizeSym(v.name).toUpperCase()} ${v.id}`),
    ``,
    `SsMachine* ss_machine_new(int32_t fuel_limit, uint8_t fast_mode);`,
    `void ss_machine_start(SsMachine* m);`,
    `int32_t ss_machine_step_fast(SsMachine* m, int32_t event_id, const SsVal* args, int32_t argc);`,
    `SsVal ss_machine_eval_view(SsMachine* m, int32_t view_id, const SsVal* args, int32_t argc);`,
    `int32_t ss_machine_check_invariants(SsMachine* m);`,
    `void ss_machine_free(SsMachine* m);`,
    ...ir.fields
      .filter((f) => f.scope === "input")
      .map((f) => `void ss_machine_set_input_${sanitizeSym(f.name)}(SsMachine* m, SsVal val);`),
    ``,
    `#ifdef __cplusplus`,
    `}`,
    `#endif`,
    `#endif /* ${guard} */`,
    ``,
  ];
  return lines.join("\n");
}
