import type { Expr, MatchArm, MatchPattern, PipeStage, Program, Stmt } from "./ast.ts";
import { check, type CheckedProgram } from "./checker.ts";
import { buildPolicyTable, type PolicyTable } from "./policy.ts";

const VAL_I32 = 0x7f;
const VAL_I64 = 0x7e;
const VAL_F64 = 0x7c;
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
const OP_LOCAL_GET = 0x20;
const OP_LOCAL_SET = 0x21;
const OP_LOCAL_TEE = 0x22;
const OP_GLOBAL_GET = 0x23;
const OP_GLOBAL_SET = 0x24;
const OP_I32_CONST = 0x41;
const OP_I64_CONST = 0x42;
const OP_F64_CONST = 0x44;
const OP_I32_EQZ = 0x45;
const OP_I32_EQ = 0x46;
const OP_I32_GT_S = 0x4a;
const OP_I32_LE_S = 0x4c;
const OP_I32_GE_S = 0x4e;
const OP_I32_GE_U = 0x4f;
const OP_F64_EQ = 0x61;
const OP_F64_NE = 0x62;
const OP_F64_LT = 0x63;
const OP_F64_GT = 0x64;
const OP_F64_LE = 0x65;
const OP_F64_GE = 0x66;
const OP_I32_ADD = 0x6a;
const OP_I32_SUB = 0x6b;
const OP_F64_NEG = 0x9a;
const OP_F64_ADD = 0xa0;
const OP_F64_SUB = 0xa1;
const OP_F64_MUL = 0xa2;
const OP_F64_DIV = 0xa3;
const OP_F64_CONVERT_I32_S = 0xb7;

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
];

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

function f64Bytes(value: number): number[] {
  const buf = new ArrayBuffer(8);
  new DataView(buf).setFloat64(0, value, true);
  return Array.from(new Uint8Array(buf));
}

function encodeUtf8(str: string): number[] {
  return Array.from(new TextEncoder().encode(str));
}

function encodeName(str: string): number[] {
  const bytes = encodeUtf8(str);
  return [...uleb(bytes.length), ...bytes];
}

function encodeSection(id: number, payload: number[]): number[] {
  return [id, ...uleb(payload.length), ...payload];
}

class StringPool {
  private offsets = new Map<string, { ptr: number; len: number }>();
  private chunks: number[] = [];

  intern(str: string): { ptr: number; len: number } {
    const existing = this.offsets.get(str);
    if (existing) return existing;
    const bytes = encodeUtf8(str);
    const ptr = this.chunks.length;
    for (const b of bytes) this.chunks.push(b);
    const entry = { ptr, len: bytes.length };
    this.offsets.set(str, entry);
    return entry;
  }

  bytes(): number[] {
    return this.chunks;
  }
}

interface UserFnInfo {
  funcIdx: number;
  params: Array<{ name: string; defaultExpr?: Expr }>;
}

class FnBuilder {
  private code: number[] = [];
  private paramCount: number;
  private returnsI32: boolean;
  private inUserFn: boolean;
  private pushedHostFrame = false;
  private extraLocalTypes: number[] = [];
  private wasmLocals = new Map<string, number>();
  private f64Locals = new Map<string, number>();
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
  private evalViewFuncIdx: number;

  constructor(
    paramCount: number,
    pool: StringPool,
    checked: CheckedProgram,
    returnsI32 = false,
    userFns: Map<string, UserFnInfo> = new Map(),
    inUserFn = false,
  ) {
    this.paramCount = paramCount;
    this.returnsI32 = returnsI32;
    this.inUserFn = inUserFn;
    this.pool = pool;
    this.checked = checked;
    this.policyTable = buildPolicyTable(checked.program);
    this.userFns = userFns;
    this.evalViewFuncIdx = IMPORTS.length + 7;
    this.defaultDoneId =
      checked.stateIds.get("done") ?? checked.manifest.states.find((s) => s.isFinal)?.id ?? 0;

    this.durableNames = new Set<string>([
      ...checked.program.vars.map((v) => v.name),
      ...checked.program.inputs.map((i) => i.name),
      ...checked.program.secrets.map((s) => s.name),
      ...(checked.program.views ?? []).map((v) => v.name),
      ...checked.manifest.grammars.map((g) => g.name),
      ...checked.manifest.frames.map((f) => f.name),
    ]);
    for (const st of checked.states) {
      for (const v of st.vars) this.durableNames.add(v.name);
      for (const p of st.params) this.durableNames.add(p.name);
    }

    this.numericFnNames = new Set<string>(["int", "float", "len"]);
    for (const fn of checked.program.fns) {
      if (fn.returnType === "int" || fn.returnType === "float") this.numericFnNames.add(fn.name);
    }
    for (const vw of checked.program.views ?? []) {
      if (vw.typeName === "int" || vw.typeName === "float") this.numericFnNames.add(vw.name);
    }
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

  /**
   * Analyzes strictly-local variables in a `fn` or `view` body and promotes them to
   * native WASM local slots (boxed `i32` handles or unboxed `f64` numbers when provably numeric).
   */
  bindFastLocals(paramBindings: Array<{ name: string; slot: number }>, body: Stmt[]): void {
    this.wasmLocals.clear();
    this.f64Locals.clear();

    const paramNames = new Set<string>();
    for (const pb of paramBindings) {
      this.wasmLocals.set(pb.name, pb.slot);
      paramNames.add(pb.name);
    }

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

    // Fixpoint: determine which non-param locals are provably numeric on every assignment
    const numSet = new Set<string>();
    for (const rv of rangeVars) {
      if (!paramNames.has(rv) && !nonNumericForced.has(rv) && !assignedExprs.has(rv)) {
        numSet.add(rv);
      }
    }
    for (let pass = 0; pass < 3; pass++) {
      for (const [name, exprs] of assignedExprs) {
        if (paramNames.has(name) || nonNumericForced.has(name) || numSet.has(name)) continue;
        if (exprs.length > 0 && exprs.every((ex) => this.isKnownNumericWith(ex, numSet))) {
          numSet.add(name);
        }
      }
    }

    for (const name of allLocalCandidates) {
      if (paramNames.has(name)) continue;
      if (numSet.has(name)) {
        this.f64Locals.set(name, this.allocF64());
      } else {
        this.wasmLocals.set(name, this.allocI32());
      }
    }
  }

  clearFastLocals(): void {
    this.wasmLocals.clear();
    this.f64Locals.clear();
  }

  private isKnownNumericWith(expr: Expr, numSet: Set<string>): boolean {
    switch (expr.kind) {
      case "int":
      case "float":
        return true;
      case "ident":
        return numSet.has(expr.name);
      case "unary":
        return expr.op === "-";
      case "binary":
        if (expr.op === "-" || expr.op === "*" || expr.op === "/") return true;
        if (expr.op === "+") {
          return this.isKnownNumericWith(expr.left, numSet) && this.isKnownNumericWith(expr.right, numSet);
        }
        return false;
      case "ternary":
        return this.isKnownNumericWith(expr.thenExpr, numSet) && this.isKnownNumericWith(expr.elseExpr, numSet);
      case "prop":
        return expr.prop === "len" || expr.prop === "byteLen";
      case "call":
        if (expr.callee.kind === "ident" && this.numericFnNames.has(expr.callee.name)) return true;
        if (expr.callee.kind === "prop") {
          const p = expr.callee.prop;
          if (p === "indexOf" || p === "charCode") return true;
          if (expr.callee.object.kind === "ident" && expr.callee.object.name === "math") return true;
        }
        return false;
      default:
        return false;
    }
  }

  private isKnownNumeric(expr: Expr): boolean {
    return this.isKnownNumericWith(expr, new Set(this.f64Locals.keys()));
  }

  private emitNumExpr(expr: Expr): void {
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
          (expr.op === "+" && this.isKnownNumeric(expr.left) && this.isKnownNumeric(expr.right))
        ) {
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

  private emitBoolExpr(expr: Expr): void {
    switch (expr.kind) {
      case "bool":
        this.i32Const(expr.value ? 1 : 0);
        return;
      case "unary":
        if (expr.op === "!") {
          this.emitBoolExpr(expr.expr);
          this.emit(OP_I32_EQZ);
          return;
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
        case "list": return e.items.some(checkE);
        case "record": return e.entries.some((en) => checkE(en.value));
        case "string": case "shell": return e.parts.some((p) => p.kind === "expr" && checkE(p.expr));
        case "range": return checkE(e.start) || checkE(e.end);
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

  emit(...bytes: number[]): void {
    for (const b of bytes) this.code.push(b);
  }

  i32Const(v: number): void {
    this.emit(OP_I32_CONST, ...sleb32(v));
  }

  i64Const(v: bigint): void {
    this.emit(OP_I64_CONST, ...sleb64(v));
  }

  f64Const(v: number): void {
    this.emit(OP_F64_CONST, ...f64Bytes(v));
  }

  localGet(idx: number): void {
    this.emit(OP_LOCAL_GET, ...uleb(idx));
  }

  localSet(idx: number): void {
    this.emit(OP_LOCAL_SET, ...uleb(idx));
  }

  localTee(idx: number): void {
    this.emit(OP_LOCAL_TEE, ...uleb(idx));
  }

  call(fnIdx: number): void {
    this.emit(OP_CALL, ...uleb(fnIdx));
  }

  pushStrPtrLen(s: string): void {
    const { ptr, len } = this.pool.intern(s);
    this.i32Const(ptr);
    this.i32Const(len);
  }

  emitStrHandle(s: string): void {
    this.pushStrPtrLen(s);
    this.call(FN.str_const);
  }

  emitFuel(cost = 1): void {
    if (this.activeWithDepth > 0) {
      this.i32Const(cost);
      this.call(FN.fuel_tick);
      return;
    }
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
    this.emitFuel(1);
    switch (stmt.kind) {
      case "var": {
        this.pushStrPtrLen(stmt.decl.name);
        this.emitExpr(stmt.decl.init, false);
        this.i32Const(1);
        this.call(FN.set_durable);
        return;
      }
      case "assign": {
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
        else this.call(FN.null_const);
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
          const retLocal = this.allocI32();
          if (stmt.value) this.emitExpr(stmt.value, false);
          else this.call(FN.null_const);
          this.localSet(retLocal);
          for (let d = 0; d < this.activeWithDepth; d++) this.call(FN.within_pop);
          if (this.pushedHostFrame) this.call(FN.pop_frame);
          this.localGet(retLocal);
          this.emit(OP_RETURN);
          return;
        }
        const retValLocal = this.allocI32();
        if (stmt.value) this.emitExpr(stmt.value, false);
        else this.call(FN.null_const);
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

          this.emit(OP_BLOCK, BLOCK_VOID);
          this.emit(OP_LOOP, BLOCK_VOID);
          this.localGet(idxLocal);
          this.localGet(endLocal);
          this.emit(stmt.iterable.inclusive ? OP_I32_GT_S : OP_I32_GE_S);
          this.emit(OP_BR_IF, ...uleb(1));

          this.emitFuel(1);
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

          this.emitStmts(stmt.body);

          this.localGet(idxLocal);
          this.i32Const(1);
          this.emit(OP_I32_ADD);
          this.localSet(idxLocal);
          this.emit(OP_BR, ...uleb(0));
          this.emit(OP_END);
          this.emit(OP_END);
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
        this.emit(OP_LOOP, BLOCK_VOID);
        this.localGet(idxLocal);
        this.localGet(lenLocal);
        this.emit(OP_I32_GE_U);
        this.emit(OP_BR_IF, ...uleb(1));

        this.emitFuel(1);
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

        this.emitStmts(stmt.body);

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
        this.emitExpr(stmt.expr, false);
        this.emit(OP_DROP);
        return;
      }
    }
  }

  emitExpr(expr: Expr, tryMode: boolean): void {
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
        this.call(FN.null_const);
        return;
      case "bytes":
      case "raw":
        this.emitStrHandle(expr.value);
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
        // Fast path: native WASM local slot (`f64` unboxed or `i32` handle)
        const fSlot = this.f64Locals.get(expr.name);
        if (fSlot !== undefined) {
          this.localGet(fSlot);
          this.call(FN.box_f64);
          return;
        }
        const wSlot = this.wasmLocals.get(expr.name);
        if (wSlot !== undefined) {
          this.localGet(wSlot);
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
        this.call(FN.get_subject);
        return;
      case "subject_prop":
        this.call(FN.get_subject);
        this.pushStrPtrLen(expr.prop);
        this.call(FN.get_prop);
        return;
      case "list": {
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
      case "prop":
        this.emitExpr(expr.object, false);
        this.pushStrPtrLen(expr.prop);
        this.call(FN.get_prop);
        return;
      case "index":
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
        this.call(FN.null_const);
        this.localSet(resLocal);
        this.i32Const(0);
        this.localSet(errFlag);
        this.call(FN.null_const);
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
        this.call(FN.null_const);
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
        this.call(FN.null_const);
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
        this.call(FN.null_const);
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
      case "match":
        this.emitMatch(expr.subject, expr.arms);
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
        this.call(FN.null_const);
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

        // Direct or module-qualified user `fn` call (native WASM function call!)
        let directFn: UserFnInfo | undefined;
        if (expr.callee.kind === "ident") {
          directFn = this.userFns.get(expr.callee.name);
        } else if (expr.callee.kind === "prop" && expr.callee.object.kind === "ident") {
          directFn = this.userFns.get(`${expr.callee.object.name}__${expr.callee.prop}`);
        }
        if (directFn) {
          for (let i = 0; i < directFn.params.length; i++) {
            if (i < expr.args.length) {
              this.emitExpr(expr.args[i], false);
            } else if (directFn.params[i].defaultExpr) {
              this.emitExpr(directFn.params[i].defaultExpr!, false);
            } else {
              this.call(FN.null_const);
            }
          }
          this.call(directFn.funcIdx);
          return;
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
                this.call(FN.null_const);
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

        let ns = "";
        let fnName = "";
        const argsList = this.allocI32();
        this.call(FN.list_new);
        this.localSet(argsList);

        const capNamespaces = new Set([
          "pty", "fs", "git", "web", "sh", "proc", "data", "json", "math", "crypto", "host",
          "frame", "grammar", "flags", "telemetry", "stream", "kv", "sql", "clock", "rand", "bytes",
        ]);
        const extractChain = (e: Expr): string[] | null => {
          if (e.kind === "ident") return [e.name];
          if (e.kind === "prop") {
            const b = extractChain(e.object);
            return b ? [...b, e.prop] : null;
          }
          return null;
        };
        const chain = extractChain(expr.callee);

        if (chain && chain.length >= 2 && capNamespaces.has(chain[0])) {
          ns = chain[0];
          fnName = chain.slice(1).join(".");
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
        if (expr.mode === "parallel") {
          const recLocal = this.allocI32();
          const valLocal = this.allocI32();
          this.call(FN.rec_new);
          this.localSet(recLocal);
          for (const br of expr.branches) {
            this.call(FN.push_frame);
            this.emitExpr(br.expr, tryMode);
            this.localSet(valLocal);
            this.call(FN.pop_frame);
            this.localGet(recLocal);
            this.pushStrPtrLen(br.name);
            this.localGet(valLocal);
            this.call(FN.rec_set);
            this.emit(OP_DROP);
          }
          this.localGet(recLocal);
          return;
        } else {
          // `race { a = expr1; b = expr2 }`: first ok branch wins, returns { winner, value }
          const wonLocal = this.allocI32();
          const outLocal = this.allocI32();
          const errsLocal = this.allocI32();
          const brResLocal = this.allocI32();
          this.i32Const(0);
          this.localSet(wonLocal);
          this.call(FN.null_const);
          this.localSet(outLocal);
          this.call(FN.rec_new);
          this.localSet(errsLocal);

          for (const br of expr.branches) {
            this.localGet(wonLocal);
            this.emit(OP_I32_EQZ);
            this.emit(OP_IF, BLOCK_VOID);
            this.call(FN.push_frame);
            if (br.expr.kind === "transact") {
              this.emitExpr(br.expr, false);
            } else {
              this.emitExpr(
                { kind: "try_block", body: [{ kind: "expr", expr: br.expr, span: br.span }], span: br.span },
                false,
              );
            }
            this.localSet(brResLocal);
            this.call(FN.pop_frame);

            this.localGet(brResLocal);
            this.pushStrPtrLen("ok");
            this.call(FN.get_prop);
            this.call(FN.is_truthy);
            this.emit(OP_IF, BLOCK_VOID);
            this.i32Const(1);
            this.localSet(wonLocal);
            this.call(FN.rec_new);
            this.localSet(outLocal);
            this.localGet(outLocal);
            this.pushStrPtrLen("winner");
            this.emitStrHandle(br.name);
            this.call(FN.rec_set);
            this.emit(OP_DROP);
            this.localGet(outLocal);
            this.pushStrPtrLen("value");
            this.localGet(brResLocal);
            this.pushStrPtrLen("value");
            this.call(FN.get_prop);
            this.call(FN.rec_set);
            this.emit(OP_DROP);
            this.emit(OP_ELSE);
            this.localGet(errsLocal);
            this.pushStrPtrLen(br.name);
            this.localGet(brResLocal);
            this.call(FN.rec_set);
            this.emit(OP_DROP);
            this.emit(OP_END);

            this.emit(OP_END);
          }

          this.localGet(wonLocal);
          this.emit(OP_I32_EQZ);
          this.emit(OP_IF, BLOCK_VOID);
          this.call(FN.rec_new);
          this.localSet(outLocal);
          this.localGet(outLocal);
          this.pushStrPtrLen("ok");
          this.i32Const(0);
          this.call(FN.bool_const);
          this.call(FN.rec_set);
          this.emit(OP_DROP);
          this.localGet(outLocal);
          this.pushStrPtrLen("winner");
          this.call(FN.null_const);
          this.call(FN.rec_set);
          this.emit(OP_DROP);
          this.localGet(outLocal);
          this.pushStrPtrLen("errors");
          this.localGet(errsLocal);
          this.call(FN.rec_set);
          this.emit(OP_DROP);
          this.emit(OP_END);

          this.localGet(outLocal);
          return;
        }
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
        this.call(FN.null_const);
        return;
    }
  }

  private emitPipe(left: Expr, stage: PipeStage, tryMode: boolean): void {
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
    if (stage.name === "par" && stage.args.length === 1) {
      this.emitParLoop(leftLocal, stage.args[0]);
      return;
    }
    if (stage.name === "sort" && stage.args.length === 1) {
      this.emitSortLoop(leftLocal, stage.args[0]);
      return;
    }
    if (stage.name === "tally" && stage.args.length >= 1) {
      this.emitTallyLoop(leftLocal, stage.args[0]);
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
      this.emitGroupLoop(leftLocal, stage.args[0]);
      return;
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

  private emitParLoop(listLocal: number, mapper: Expr): void {
    const outLocal = this.allocI32();
    const lenLocal = this.allocI32();
    const idxLocal = this.allocI32();
    const itemLocal = this.allocI32();
    const valLocal = this.allocI32();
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

    this.emitFuel(1);
    this.localGet(listLocal);
    this.localGet(idxLocal);
    this.call(FN.iter_get);
    this.localTee(itemLocal);
    this.call(FN.set_subject);

    this.call(FN.push_frame);
    this.emitItemEval(itemLocal, mapper);
    this.localSet(valLocal);
    this.call(FN.pop_frame);

    this.localGet(outLocal);
    this.localGet(valLocal);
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

    this.emitFuel(1);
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

    this.emitFuel(1);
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

  private emitSortLoop(listLocal: number, keyExpr: Expr): void {
    let desc = false;
    let inner = keyExpr;
    if (keyExpr.kind === "unary" && keyExpr.op === "-") {
      desc = true;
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

    this.emitFuel(1);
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
    this.call(FN.null_const);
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

    this.emitFuel(1);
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

    this.emitFuel(1);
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

    this.emitFuel(1);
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

  private emitMatch(subject: Expr, arms: MatchArm[]): void {
    const subjLocal = this.allocI32();
    const resLocal = this.allocI32();
    this.emitExpr(subject, false);
    this.localSet(subjLocal);
    this.call(FN.null_const);
    this.localSet(resLocal);

    this.emit(OP_BLOCK, BLOCK_VOID);
    for (const arm of arms) {
      this.emitPatternMatch(subjLocal, arm.pattern);
      this.emit(OP_IF, BLOCK_VOID);
      if (arm.guard) {
        this.emitExpr(arm.guard, false);
        this.call(FN.is_truthy);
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
        this.i32Const(BIN_OP_CODES["=="]);
        this.localGet(valLocal);
        if (pat.value === null) {
          this.call(FN.null_const);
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

  finish(): number[] {
    // RLE-encode interleaved `i32` / `f64` extra locals into valid WASM local declarations
    const runs: Array<{ count: number; type: number }> = [];
    for (const t of this.extraLocalTypes) {
      const last = runs[runs.length - 1];
      if (last && last.type === t) last.count++;
      else runs.push({ count: 1, type: t });
    }
    const localsHeader = [
      ...uleb(runs.length),
      ...runs.flatMap((r) => [...uleb(r.count), r.type]),
    ];
    const body = [...localsHeader, ...this.code, OP_END];
    return [...uleb(body.length), ...body];
  }
}

export function emitWasm(checked: CheckedProgram): Uint8Array {
  const pool = new StringPool();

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

  // Register native WASM indices for all user `fn` declarations
  const baseIdx = IMPORTS.length;
  const userFns = new Map<string, UserFnInfo>();
  const userFnTypeIds: number[] = [];
  checked.program.fns.forEach((fn, idx) => {
    const funcIdx = baseIdx + 8 + idx;
    userFns.set(fn.name, { funcIdx, params: fn.params });
    userFnTypeIds.push(getType(fn.params.map(() => VAL_I32), [VAL_I32]));
  });

  // 1. init_machine()
  const initFn = new FnBuilder(0, pool, checked, false, userFns);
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
    initFn.pushStrPtrLen(v.name);
    initFn.emitExpr(v.init, false);
    initFn.i32Const(0);
    initFn.call(FN.set_durable);
  }

  // 2. enter_state(state_id: i32)
  const enterFn = new FnBuilder(1, pool, checked, false, userFns);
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
        enterFn.call(FN.null_const);
        enterFn.call(FN.finish);
        enterFn.emit(OP_END);
      }
    }),
  );

  // 3. exit_state(state_id: i32)
  const exitFn = new FnBuilder(1, pool, checked, false, userFns);
  exitFn.emitBrTableSwitch(
    0,
    checked.states.map((st) => () => {
      if (st.exit.length > 0) exitFn.emitStmts(st.exit);
    }),
  );

  // 4. handle_event(state_id: i32, event_id: i32) -> i32
  const handleFn = new FnBuilder(2, pool, checked, true, userFns);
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

        for (let pIdx = 0; pIdx < h.params.length; pIdx++) {
          handleFn.pushStrPtrLen(h.params[pIdx]);
          handleFn.i32Const(pIdx);
          handleFn.call(FN.event_arg);
          handleFn.call(FN.set_local);
        }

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
          handleFn.emitExpr(h.guard, false);
          handleFn.call(FN.is_truthy);
          handleFn.emit(OP_IF, BLOCK_VOID);
          emitMatchedBody();
          handleFn.emit(OP_END);
        } else {
          emitMatchedBody();
        }

        if (!isWildcard) handleFn.emit(OP_END);
      }

      st.timers.forEach((tm, idx) => {
        const evId = checked.eventIds.get(`__timer_${st.name}_${idx}__`)!;
        handleFn.localGet(1);
        handleFn.i32Const(evId);
        handleFn.emit(OP_I32_EQ);
        handleFn.emit(OP_IF, BLOCK_VOID);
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
        handleFn.i32Const(1);
        handleFn.emit(OP_RETURN);
        handleFn.emit(OP_END);
      });
    }),
  );
  handleFn.i32Const(0);

  // 5. check_invariants() -> i32 (1=ok; returns -(idx+1) on invariant/ensure failure!)
  const invFn = new FnBuilder(0, pool, checked, true, userFns);
  const allSafety = [...checked.program.invariants, ...checked.program.ensures];
  allSafety.forEach((inv, idx) => {
    invFn.emitExpr(inv, false);
    invFn.call(FN.is_truthy);
    invFn.emit(OP_I32_CONST, ...sleb32(0));
    invFn.emit(OP_I32_EQ);
    invFn.emit(OP_IF, BLOCK_VOID);
    invFn.i32Const(-(idx + 1));
    invFn.emit(OP_RETURN);
    invFn.emit(OP_END);
  });
  invFn.i32Const(1);

  // 6. check_eventually() -> i32 (1=all `eventually` goals hold in current state, 0=not yet)
  const evFn = new FnBuilder(0, pool, checked, true, userFns);
  for (const goal of checked.program.eventuallyProps) {
    evFn.emitExpr(goal, false);
    evFn.call(FN.is_truthy);
    evFn.emit(OP_I32_CONST, ...sleb32(0));
    evFn.emit(OP_I32_EQ);
    evFn.emit(OP_IF, BLOCK_VOID);
    evFn.i32Const(0);
    evFn.emit(OP_RETURN);
    evFn.emit(OP_END);
  }
  evFn.i32Const(1);

  // 7. migrate_state(from_idx: i32)
  const migFn = new FnBuilder(1, pool, checked, false, userFns);
  if (checked.program.migrations.length > 0) {
    migFn.emitBrTableSwitch(
      0,
      checked.program.migrations.map((m) => () => {
        migFn.emitStmts(m.body);
      }),
    );
  }

  // 8. eval_view(view_idx: i32, args_handle: i32) -> i32 (read-only 0-arg or parameterized `view` properties)
  const viewFn = new FnBuilder(2, pool, checked, true, userFns, true);
  const viewDecls = checked.program.views ?? [];
  if (viewDecls.length > 0) {
    viewFn.emitBrTableSwitch(
      0,
      viewDecls.map((vw) => () => {
        const paramBindings: Array<{ name: string; slot: number }> = [];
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
            const pValLocal = viewFn.allocI32();
            viewFn.localGet(argsLenLocal);
            viewFn.i32Const(pi + 1);
            viewFn.emit(OP_I32_GE_U);
            viewFn.emit(OP_IF, BLOCK_VOID);
            viewFn.localGet(1);
            viewFn.i32Const(pi);
            viewFn.call(FN.iter_get);
            viewFn.localSet(pValLocal);
            viewFn.emit(OP_ELSE);
            if (p.defaultExpr) {
              viewFn.emitExpr(p.defaultExpr, false);
            } else {
              viewFn.call(FN.null_const);
            }
            viewFn.localSet(pValLocal);
            viewFn.emit(OP_END);
            paramBindings.push({ name: p.name, slot: pValLocal });
          }
        }

        // Bind strictly-local view variables directly to native WASM local slots (ZERO push_frame / Map!)
        viewFn.setPushedHostFrame(false);
        viewFn.bindFastLocals(paramBindings, vw.body);

        const resLocal = viewFn.allocI32();
        viewFn.call(FN.null_const);
        viewFn.localSet(resLocal);
        for (let i = 0; i < vw.body.length; i++) {
          const st = vw.body[i];
          if (i === vw.body.length - 1 && st.kind === "expr") {
            viewFn.emitExpr(st.expr, false);
            viewFn.localSet(resLocal);
          } else {
            viewFn.emitStmt(st);
          }
        }
        viewFn.clearFastLocals();
        viewFn.localGet(resLocal);
        viewFn.emit(OP_RETURN);
      }),
    );
  }
  viewFn.call(FN.null_const);

  // 9+. User-defined `fn` declarations compiled as native WASM functions with zero-overhead WASM local slots!
  const userFnBodies: number[][] = checked.program.fns.map((fn) => {
    const b = new FnBuilder(fn.params.length, pool, checked, true, userFns, true);
    b.setPushedHostFrame(false);
    b.bindFastLocals(
      fn.params.map((p, idx) => ({ name: p.name, slot: idx })),
      fn.body,
    );
    const retLocal = b.allocI32();
    b.call(FN.null_const);
    b.localSet(retLocal);
    for (let i = 0; i < fn.body.length; i++) {
      const st = fn.body[i];
      if (i === fn.body.length - 1 && st.kind === "expr") {
        b.emitExpr(st.expr, false);
        b.localSet(retLocal);
      } else {
        b.emitStmt(st);
      }
    }
    b.localGet(retLocal);
    return b.finish();
  });

  const sections: number[] = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];

  const typePayload = [...uleb(types.length)];
  for (const t of types) {
    typePayload.push(0x60, ...uleb(t.params.length), ...t.params, ...uleb(t.results.length), ...t.results);
  }
  sections.push(...encodeSection(1, typePayload));

  const importPayload = [...uleb(IMPORTS.length)];
  IMPORTS.forEach((imp, idx) => {
    importPayload.push(...encodeName("env"), ...encodeName(imp.name), 0x00, ...uleb(importTypeIds[idx]));
  });
  sections.push(...encodeSection(2, importPayload));

  const defTypes = [tInit, tEnter, tExit, tHandle, tInvariants, tEventually, tMigrate, tEvalView, ...userFnTypeIds];
  const funcPayload = [...uleb(defTypes.length), ...defTypes.flatMap((t) => uleb(t))];
  sections.push(...encodeSection(3, funcPayload));

  const dataBytes = pool.bytes();
  const minPages = Math.max(1, Math.ceil(dataBytes.length / 65536));
  sections.push(...encodeSection(5, [...uleb(1), 0x00, ...uleb(minPages)]));

  // Section 6: Mutable i32 global 0 = `fuel_remaining` (zero-host-call WASM fuel metering!)
  sections.push(...encodeSection(6, [...uleb(1), VAL_I32, 0x01, OP_I32_CONST, ...sleb32(1_000_000), OP_END]));

  const exports: Array<{ name: string; kind: number; idx: number }> = [
    { name: "memory", kind: 0x02, idx: 0 },
    { name: "fuel_remaining", kind: 0x03, idx: 0 },
    { name: "init_machine", kind: 0x00, idx: baseIdx + 0 },
    { name: "enter_state", kind: 0x00, idx: baseIdx + 1 },
    { name: "exit_state", kind: 0x00, idx: baseIdx + 2 },
    { name: "handle_event", kind: 0x00, idx: baseIdx + 3 },
    { name: "check_invariants", kind: 0x00, idx: baseIdx + 4 },
    { name: "check_eventually", kind: 0x00, idx: baseIdx + 5 },
    { name: "migrate_state", kind: 0x00, idx: baseIdx + 6 },
    { name: "eval_view", kind: 0x00, idx: baseIdx + 7 },
  ];
  const exportPayload = [...uleb(exports.length)];
  for (const exp of exports) exportPayload.push(...encodeName(exp.name), exp.kind, ...uleb(exp.idx));
  sections.push(...encodeSection(7, exportPayload));

  const bodies = [
    initFn.finish(),
    enterFn.finish(),
    exitFn.finish(),
    handleFn.finish(),
    invFn.finish(),
    evFn.finish(),
    migFn.finish(),
    viewFn.finish(),
    ...userFnBodies,
  ];
  sections.push(...encodeSection(10, [...uleb(bodies.length), ...bodies.flat()]));

  if (dataBytes.length > 0) {
    sections.push(
      ...encodeSection(11, [...uleb(1), 0x00, OP_I32_CONST, ...sleb32(0), OP_END, ...uleb(dataBytes.length), ...dataBytes]),
    );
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
      const subBytes = emitWasm(subChecked);
      machineWasms[m.name] = Buffer.from(subBytes).toString("base64");
    }
  }

  const embeddedManifest = {
    ...checked.manifest,
    eventIds: Object.fromEntries(checked.eventIds.entries()),
    machineWasms,
  };
  const manifestBytes = encodeUtf8(JSON.stringify(embeddedManifest));
  sections.push(...encodeSection(0, [...encodeName("statescript.manifest"), ...manifestBytes]));

  return new Uint8Array(sections);
}
