import type { Expr, FnDecl, Program, Span, Stmt, StructDecl } from "./ast.ts";
import type { CheckedProgram, Diagnostic } from "./checker.ts";
import { analyzeFnPurity, findImpureInExpr } from "./comptime.ts";

export type SimdElemType = "u8" | "i8" | "u16" | "i16" | "u32" | "i32" | "u64" | "i64" | "f32" | "f64";

export const AES_SBOX: readonly number[] = [
  0x63,0x7c,0x77,0x7b,0xf2,0x6b,0x6f,0xc5,0x30,0x01,0x67,0x2b,0xfe,0xd7,0xab,0x76,
  0xca,0x82,0xc9,0x7d,0xfa,0x59,0x47,0xf0,0xad,0xd4,0xa2,0xaf,0x9c,0xa4,0x72,0xc0,
  0xb7,0xfd,0x93,0x26,0x36,0x3f,0xf7,0xcc,0x34,0xa5,0xe5,0xf1,0x71,0xd8,0x31,0x15,
  0x04,0xc7,0x23,0xc3,0x18,0x96,0x05,0x9a,0x07,0x12,0x80,0xe2,0xeb,0x27,0xb2,0x75,
  0x09,0x83,0x2c,0x1a,0x1b,0x6e,0x5a,0xa0,0x52,0x3b,0xd6,0xb3,0x29,0xe3,0x2f,0x84,
  0x53,0xd1,0x00,0xed,0x20,0xfc,0xb1,0x5b,0x6a,0xcb,0xbe,0x39,0x4a,0x4c,0x58,0xcf,
  0xd0,0xef,0xaa,0xfb,0x43,0x4d,0x33,0x85,0x45,0xf9,0x02,0x7f,0x50,0x3c,0x9f,0xa8,
  0x51,0xa3,0x40,0x8f,0x92,0x9d,0x38,0xf5,0xbc,0xb6,0xda,0x21,0x10,0xff,0xf3,0xd2,
  0xcd,0x0c,0x13,0xec,0x5f,0x97,0x44,0x17,0xc4,0xa7,0x7e,0x3d,0x64,0x5d,0x19,0x73,
  0x60,0x81,0x4f,0xdc,0x22,0x2a,0x90,0x88,0x46,0xee,0xb8,0x14,0xde,0x5e,0x0b,0xdb,
  0xe0,0x32,0x3a,0x0a,0x49,0x06,0x24,0x5c,0xc2,0xd3,0xac,0x62,0x91,0x95,0xe4,0x79,
  0xe7,0xc8,0x37,0x6d,0x8d,0xd5,0x4e,0xa9,0x6c,0x56,0xf4,0xea,0x65,0x7a,0xae,0x08,
  0xba,0x78,0x25,0x2e,0x1c,0xa6,0xb4,0xc6,0xe8,0xdd,0x74,0x1f,0x4b,0xbd,0x8b,0x8a,
  0x70,0x3e,0xb5,0x66,0x48,0x03,0xf6,0x0e,0x61,0x35,0x57,0xb9,0x86,0xc1,0x1d,0x9e,
  0xe1,0xf8,0x98,0x11,0x69,0xd9,0x8e,0x94,0x9b,0x1e,0x87,0xe9,0xce,0x55,0x28,0xdf,
  0x8c,0xa1,0x89,0x0d,0xbf,0xe6,0x42,0x68,0x41,0x99,0x2d,0x0f,0xb0,0x54,0xbb,0x16,
];

export interface LlvmCryptoTarget {
  aesni: boolean;
  pclmul: boolean;
  armAes: boolean;
  armPmull: boolean;
}

export interface SimdVectorInfo {
  kind: "vector";
  name: string;
  elem: SimdElemType;
  lanes: number;
  elemBits: 8 | 16 | 32 | 64;
  elemBytes: 1 | 2 | 4 | 8;
  totalBits: 128 | 256 | 512;
  totalBytes: 16 | 32 | 64;
  k128: 1 | 2 | 4;
  lanesPer128: number;
  isFloat: boolean;
  isSigned: boolean;
  maskName: string;
  llvmElem: string;
  llvmVec: string;
  halfName?: string;
  doubleName?: string;
}

export interface SimdMaskInfo {
  kind: "mask";
  name: string;
  lanes: 2 | 4 | 8 | 16 | 32 | 64;
  /** Default lane bit width in WASM v128 representation when constructed standalone (e.g. boolx4 -> 32-bit lanes, boolx16 -> 8-bit lanes). */
  defaultElemBits: 8 | 16 | 32 | 64;
  k128: 1 | 2 | 4;
  lanesPer128: number;
  llvmVec: string;
  halfName?: string;
}

export type SimdTypeInfo = SimdVectorInfo | SimdMaskInfo;

const VECTOR_DEFS: Array<[string, SimdElemType, number, 8 | 16 | 32 | 64]> = [
  // 128-bit (K = 1)
  ["u8x16", "u8", 16, 8],
  ["i8x16", "i8", 16, 8],
  ["u16x8", "u16", 8, 16],
  ["i16x8", "i16", 8, 16],
  ["u32x4", "u32", 4, 32],
  ["i32x4", "i32", 4, 32],
  ["u64x2", "u64", 2, 64],
  ["i64x2", "i64", 2, 64],
  ["f32x4", "f32", 4, 32],
  ["f64x2", "f64", 2, 64],
  // 256-bit (K = 2)
  ["u8x32", "u8", 32, 8],
  ["i8x32", "i8", 32, 8],
  ["u16x16", "u16", 16, 16],
  ["i16x16", "i16", 16, 16],
  ["u32x8", "u32", 8, 32],
  ["i32x8", "i32", 8, 32],
  ["u64x4", "u64", 4, 64],
  ["i64x4", "i64", 4, 64],
  ["f32x8", "f32", 8, 32],
  ["f64x4", "f64", 4, 64],
  // 512-bit (K = 4)
  ["u8x64", "u8", 64, 8],
  ["i8x64", "i8", 64, 8],
  ["u16x32", "u16", 32, 16],
  ["i16x32", "i16", 32, 16],
  ["u32x16", "u32", 16, 32],
  ["i32x16", "i32", 16, 32],
  ["u64x8", "u64", 8, 64],
  ["i64x8", "i64", 8, 64],
  ["f32x16", "f32", 16, 32],
  ["f64x8", "f64", 8, 64],
];

function llvmElemType(elem: SimdElemType): string {
  switch (elem) {
    case "u8":
    case "i8":
      return "i8";
    case "u16":
    case "i16":
      return "i16";
    case "u32":
    case "i32":
      return "i32";
    case "u64":
    case "i64":
      return "i64";
    case "f32":
      return "float";
    case "f64":
      return "double";
  }
}

export const SIMD_VECTOR_MAP = new Map<string, SimdVectorInfo>();
for (const [name, elem, lanes, elemBits] of VECTOR_DEFS) {
  const totalBits = (lanes * elemBits) as 128 | 256 | 512;
  const k128 = (totalBits / 128) as 1 | 2 | 4;
  const le = llvmElemType(elem);
  const halfLanes = lanes / 2;
  const doubleLanes = lanes * 2;
  const halfCandidate = `${elem}x${halfLanes}`;
  const doubleCandidate = `${elem}x${doubleLanes}`;
  SIMD_VECTOR_MAP.set(name, {
    kind: "vector",
    name,
    elem,
    lanes,
    elemBits,
    elemBytes: (elemBits / 8) as 1 | 2 | 4 | 8,
    totalBits,
    totalBytes: (totalBits / 8) as 16 | 32 | 64,
    k128,
    lanesPer128: lanes / k128,
    isFloat: elem === "f32" || elem === "f64",
    isSigned: elem === "i8" || elem === "i16" || elem === "i32" || elem === "i64" || elem === "f32" || elem === "f64",
    maskName: `boolx${lanes}`,
    llvmElem: le,
    llvmVec: `<${lanes} x ${le}>`,
    ...(totalBits > 128 ? { halfName: halfCandidate } : {}),
    ...(totalBits < 512 ? { doubleName: doubleCandidate } : {}),
  });
}

const MASK_DEFS: Array<[string, 2 | 4 | 8 | 16 | 32 | 64, 8 | 16 | 32 | 64, 1 | 2 | 4]> = [
  ["boolx2", 2, 64, 1],
  ["boolx4", 4, 32, 1],
  ["boolx8", 8, 16, 1],
  ["boolx16", 16, 8, 1],
  ["boolx32", 32, 8, 2],
  ["boolx64", 64, 8, 4],
];

export const SIMD_MASK_MAP = new Map<string, SimdMaskInfo>();
for (const [name, lanes, defaultElemBits, k128] of MASK_DEFS) {
  SIMD_MASK_MAP.set(name, {
    kind: "mask",
    name,
    lanes,
    defaultElemBits,
    k128,
    lanesPer128: lanes / k128,
    llvmVec: `<${lanes} x i1>`,
    ...(lanes >= 4 ? { halfName: `boolx${lanes / 2}` } : {}),
  });
}

export const SIMD_VECTOR_TYPES = new Set<string>(SIMD_VECTOR_MAP.keys());
export const SIMD_MASK_TYPES = new Set<string>(SIMD_MASK_MAP.keys());
export const ALL_SIMD_TYPES = new Set<string>([...SIMD_VECTOR_TYPES, ...SIMD_MASK_TYPES]);

export function getSimdVectorInfo(name: string): SimdVectorInfo | undefined {
  return SIMD_VECTOR_MAP.get(name);
}

export function getSimdMaskInfo(name: string): SimdMaskInfo | undefined {
  return SIMD_MASK_MAP.get(name);
}

export function getSimdTypeInfo(name: string): SimdTypeInfo | undefined {
  return SIMD_VECTOR_MAP.get(name) ?? SIMD_MASK_MAP.get(name);
}

export function getSimdChunkCount(name: string): number {
  return getSimdTypeInfo(name)?.k128 ?? 1;
}

export function isSimdType(name: string): boolean {
  return ALL_SIMD_TYPES.has(name);
}

export function isSimdVectorType(name: string): boolean {
  return SIMD_VECTOR_TYPES.has(name);
}

export function isSimdMaskType(name: string): boolean {
  return SIMD_MASK_TYPES.has(name);
}

export function vectorNameFor(elem: SimdElemType, lanes: number): string | undefined {
  const candidate = `${elem}x${lanes}`;
  return SIMD_VECTOR_MAP.has(candidate) ? candidate : undefined;
}

export type UnifiedBitwiseOp = "and" | "or" | "xor" | "not" | "and.not" | "shl" | "shr" | "shr.u";

export interface ResolvedBitwiseCall {
  op: UnifiedBitwiseOp;
  receiver: Expr;
  arg?: Expr;
}

/**
 * Recognizes unified scalar & integer-SIMD bitwise method calls:
 *   `a.and(b)`, `a.or(b)`, `a.xor(b)`, `a.not()`, `a.and.not(b)`,
 *   `a.shl(n)`, `a.shr(n)`, `a.shr.u(n)`
 * as well as legacy scalar aliases `a.band(b)`, `a.bor(b)`, `a.bxor(b)`, `a.bnot()`.
 */
export function resolveBitwiseMethodCall(expr: Extract<Expr, { kind: "call" }>): ResolvedBitwiseCall | null {
  if (expr.namedArgs.length > 0) return null;
  if (expr.callee.kind === "subject_prop") {
    const subj: Expr = { kind: "subject", span: expr.span };
    const p = expr.callee.prop;
    if ((p === "not" || p === "bnot") && expr.args.length === 0) return { op: "not", receiver: subj };
    if (expr.args.length === 1) {
      if (p === "and" || p === "band") return { op: "and", receiver: subj, arg: expr.args[0] };
      if (p === "or" || p === "bor") return { op: "or", receiver: subj, arg: expr.args[0] };
      if (p === "xor" || p === "bxor") return { op: "xor", receiver: subj, arg: expr.args[0] };
      if (p === "shl") return { op: "shl", receiver: subj, arg: expr.args[0] };
      if (p === "shr") return { op: "shr", receiver: subj, arg: expr.args[0] };
    }
    return null;
  }
  if (expr.callee.kind !== "prop") return null;
  const p = expr.callee.prop;
  const obj = expr.callee.object;

  // Dotted sub-methods: `a.and.not(b)`, `a.shr.u(n)`, `.and.not(b)`, `.shr.u(n)`
  if (obj.kind === "prop" && expr.args.length === 1) {
    if (obj.prop === "and" && p === "not") return { op: "and.not", receiver: obj.object, arg: expr.args[0] };
    if (obj.prop === "shr" && p === "u") return { op: "shr.u", receiver: obj.object, arg: expr.args[0] };
  }
  if (obj.kind === "subject_prop" && expr.args.length === 1) {
    const subj: Expr = { kind: "subject", span: expr.span };
    if (obj.prop === "and" && p === "not") return { op: "and.not", receiver: subj, arg: expr.args[0] };
    if (obj.prop === "shr" && p === "u") return { op: "shr.u", receiver: subj, arg: expr.args[0] };
  }

  // Avoid colliding with `math.*` 2-arg namespace (note: variables named `flags`, `data`, etc. CAN use `.and`/`.or`/`.xor`!)
  if (obj.kind === "ident" && (obj.name === "math" || (obj.name === "bytes" && p === "xor"))) {
    return null;
  }
  if ((p === "not" || p === "bnot") && expr.args.length === 0) return { op: "not", receiver: obj };
  if (expr.args.length === 1) {
    if (p === "and" || p === "band") return { op: "and", receiver: obj, arg: expr.args[0] };
    if (p === "or" || p === "bor") return { op: "or", receiver: obj, arg: expr.args[0] };
    if (p === "xor" || p === "bxor") return { op: "xor", receiver: obj, arg: expr.args[0] };
    if (p === "shl") return { op: "shl", receiver: obj, arg: expr.args[0] };
    if (p === "shr") return { op: "shr", receiver: obj, arg: expr.args[0] };
  }
  return null;
}

export function isUnsignedScalarType(typeName: string | undefined): boolean {
  if (!typeName) return false;
  const t = typeName.trim();
  return t === "u8" || t === "u16" || t === "u32" || t === "u64";
}

export function collectUnsignedVarNames(
  checked: CheckedProgram,
  params?: ReadonlyArray<{ name: string; typeName?: string }>,
  stmts?: ReadonlyArray<Stmt>,
): Set<string> {
  const out = new Set<string>();
  for (const v of checked.program.vars) {
    if (isUnsignedScalarType(v.typeName)) out.add(v.name);
    else if (!v.typeName && v.init && isUnsignedBitwiseExpr(v.init, out)) out.add(v.name);
  }
  for (const inp of checked.program.inputs) {
    if (isUnsignedScalarType(inp.typeName)) out.add(inp.name);
  }
  for (const st of checked.states) {
    for (const v of st.vars) {
      if (isUnsignedScalarType(v.typeName)) out.add(v.name);
      else if (!v.typeName && v.init && isUnsignedBitwiseExpr(v.init, out)) out.add(v.name);
    }
  }
  if (params) {
    for (const p of params) {
      if (isUnsignedScalarType(p.typeName)) out.add(p.name);
    }
  }
  const scan = (ss?: ReadonlyArray<Stmt>) => {
    if (!ss) return;
    for (const s of ss) {
      if (s.kind === "assign") {
        if (isUnsignedScalarType(s.typeName)) out.add(s.name);
        else if (!s.typeName && s.op === "=" && isUnsignedBitwiseExpr(s.value, out)) out.add(s.name);
      } else if (s.kind === "var") {
        if (isUnsignedScalarType(s.decl.typeName)) out.add(s.decl.name);
        else if (!s.decl.typeName && s.decl.init && isUnsignedBitwiseExpr(s.decl.init, out)) out.add(s.decl.name);
      } else if (s.kind === "if") { scan(s.thenBranch); scan(s.elseBranch); }
      else if (s.kind === "for" || s.kind === "while") scan(s.body);
      else if (s.kind === "match_stmt") { for (const a of s.arms) scan(a.body); }
    }
  };
  scan(stmts);
  return out;
}

export function isUnsignedBitwiseExpr(
  expr: Expr,
  unsignedVars: ReadonlySet<string>,
  subjectUnsigned = false,
): boolean {
  if (expr.kind === "subject") return subjectUnsigned;
  if (expr.kind === "ident") return unsignedVars.has(expr.name);
  if (expr.kind === "pipe") {
    const leftUnsigned = isUnsignedBitwiseExpr(expr.left, unsignedVars, subjectUnsigned);
    if (expr.stage.kind === "verb") {
      if (expr.stage.name === "shr.u") return true;
      if ([
        "and", "or", "xor", "not", "and.not", "shl", "shr",
        "band", "bor", "bxor", "bnot", "rotl", "rotr", "popcnt", "clz", "ctz", "bswap",
        "wrap.add", "wrap.sub", "wrap.mul", "clamp.add", "clamp.sub",
      ].includes(expr.stage.name)) {
        return leftUnsigned;
      }
    }
    return false;
  }
  if (expr.kind === "call") {
    if (expr.callee.kind === "ident" && isUnsignedScalarType(expr.callee.name)) return true;
    if (
      expr.callee.kind === "prop" &&
      ["byte", "u16be", "u16le", "u24be", "u24le", "u32be", "u32le", "u64be", "u64le", "xxhash32", "crc32", "crc32c"].includes(expr.callee.prop)
    ) {
      return true;
    }
    const bw = resolveBitwiseMethodCall(expr);
    if (bw && (bw.op === "shr.u" || isUnsignedBitwiseExpr(bw.receiver, unsignedVars, subjectUnsigned))) return true;
  }
  return false;
}

// ============================================================================
// #20 Phase 1: SIMD-First Default Memory Layouts
//   1. Static unboxed homogeneous typed-array list literals (`xs: f32[] = [1.0, 2.0]`, `bs: bool[] = [true, false]`)
//   2. Automatic SoA promotion for non-escaping primitive `Struct[]` (with `aos Struct[]` opt-out)
// ============================================================================

const PRIMITIVE_LAYOUT_ELEMS = new Set([
  "u8", "i8", "u16", "i16", "u32", "i32", "u64", "i64", "f32", "f64", "bool", "int", "float",
]);

function normalizeLayoutElem(t: string): string {
  if (t === "int") return "i64";
  if (t === "float") return "f64";
  return t;
}

function isPrimitiveStruct(st: StructDecl): boolean {
  if (st.fields.length === 0) return false;
  return st.fields.every((f) => PRIMITIVE_LAYOUT_ELEMS.has(f.typeName.trim()));
}

function lowerSimdLayoutsInStmts(
  stmts: Stmt[],
  primitiveStructs: Map<string, StructDecl>,
  durableNames: Set<string>,
): Stmt[] {
  // Pass 1: normalize `int[]`/`float[]` typed_array elems and unbox typed homogeneous list literals
  const pass1: Stmt[] = [];
  const normExpr = (e: Expr): Expr => {
    switch (e.kind) {
      case "typed_array": {
        const elemType = normalizeLayoutElem(e.elemType);
        const sizeExpr = e.sizeExpr ? normExpr(e.sizeExpr) : undefined;
        const fillExpr = e.fillExpr ? normExpr(e.fillExpr) : undefined;
        const capExpr = e.capExpr ? normExpr(e.capExpr) : undefined;
        return { ...e, elemType, sizeExpr, fillExpr, capExpr };
      }
      case "binary":
        return { ...e, left: normExpr(e.left), right: normExpr(e.right) };
      case "unary":
        return { ...e, expr: normExpr(e.expr) };
      case "ternary":
        return { ...e, cond: normExpr(e.cond), thenExpr: normExpr(e.thenExpr), elseExpr: normExpr(e.elseExpr) };
      case "prop":
        return { ...e, object: normExpr(e.object) };
      case "index":
        return { ...e, object: normExpr(e.object), index: normExpr(e.index) };
      case "call":
        return {
          ...e,
          callee: normExpr(e.callee),
          args: e.args.map(normExpr),
          namedArgs: e.namedArgs.map((na) => ({ ...na, value: normExpr(na.value) })),
        };
      case "list":
        return { ...e, items: e.items.map((it) => (it.kind === "spread" ? { ...it, expr: normExpr(it.expr) } : normExpr(it))) };
      case "record":
        return {
          ...e,
          entries: e.entries.map((en) =>
            en.kind === "spread"
              ? { ...en, expr: normExpr(en.expr) }
              : { ...en, value: normExpr(en.value) },
          ),
        };
      case "struct_lit":
        return { ...e, entries: e.entries.map((en) => ({ ...en, value: normExpr(en.value) })) };
      case "struct_with":
        return { ...e, base: normExpr(e.base), entries: e.entries.map((en) => ({ ...en, value: normExpr(en.value) })) };
      case "pipe":
        return {
          ...e,
          left: normExpr(e.left),
          stage: e.stage.kind === "verb"
            ? { ...e.stage, args: e.stage.args.map(normExpr), namedArgs: e.stage.namedArgs.map((na) => ({ ...na, value: normExpr(na.value) })) }
            : e.stage.kind === "lambda"
              ? { ...e.stage, body: normExpr(e.stage.body) }
              : e.stage,
        };
      case "match":
        return {
          ...e,
          subject: normExpr(e.subject),
          arms: e.arms.map((a) => ({
            ...a,
            guard: a.guard ? normExpr(a.guard) : undefined,
            body: lowerSimdLayoutsInStmts(a.body, primitiveStructs, durableNames),
          })),
        };
      default:
        return e;
    }
  };

  for (const s of stmts) {
    if (
      s.kind === "assign" &&
      s.op === "=" &&
      !durableNames.has(s.name) &&
      s.typeName &&
      s.value.kind === "list" &&
      s.value.items.every((it) => it.kind !== "spread")
    ) {
      const m = /^(u8|i8|u16|i16|u32|i32|u64|i64|f32|f64|bool|int|float)\[\]$/.exec(s.typeName.trim());
      if (m) {
        const elemType = normalizeLayoutElem(m[1]!);
        const items = s.value.items.map((it) => normExpr(it as Expr));
        pass1.push({
          kind: "assign",
          name: s.name,
          typeName: `${elemType}[]`,
          op: "=",
          value: {
            kind: "typed_array",
            elemType,
            sizeExpr: { kind: "int", value: items.length, span: s.span },
            span: s.span,
          },
          span: s.span,
        });
        for (let i = 0; i < items.length; i++) {
          pass1.push({
            kind: "index_assign",
            target: { kind: "ident", name: s.name, span: s.span },
            index: { kind: "int", value: i, span: s.span },
            op: "=",
            value: items[i]!,
            span: s.span,
          });
        }
        continue;
      }
    }
    if (s.kind === "assign") {
      pass1.push({ ...s, value: normExpr(s.value) });
    } else if (s.kind === "index_assign") {
      pass1.push({ ...s, target: normExpr(s.target), index: normExpr(s.index), value: normExpr(s.value) });
    } else if (s.kind === "if") {
      pass1.push({
        ...s,
        cond: normExpr(s.cond),
        thenBranch: lowerSimdLayoutsInStmts(s.thenBranch, primitiveStructs, durableNames),
        elseBranch: lowerSimdLayoutsInStmts(s.elseBranch, primitiveStructs, durableNames),
      });
    } else if (s.kind === "for") {
      pass1.push({
        ...s,
        iterable: normExpr(s.iterable),
        body: lowerSimdLayoutsInStmts(s.body, primitiveStructs, durableNames),
      });
    } else if (s.kind === "while") {
      pass1.push({
        ...s,
        cond: normExpr(s.cond),
        body: lowerSimdLayoutsInStmts(s.body, primitiveStructs, durableNames),
      });
    } else if (s.kind === "return") {
      pass1.push({ ...s, value: s.value ? normExpr(s.value) : undefined });
    } else if (s.kind === "expr") {
      pass1.push({ ...s, expr: normExpr(s.expr) });
    } else {
      pass1.push(s);
    }
  }

  // Pass 2: Auto-SoA for non-escaping primitive `Struct[]` (opt out via `aos Struct[]`)
  const candidates = new Map<string, { structName: string; fields: Set<string>; assignCount: number }>();
  const assignCounts = new Map<string, number>();
  const scanAssigns = (ss: Stmt[]) => {
    for (const s of ss) {
      if (s.kind === "assign") {
        assignCounts.set(s.name, (assignCounts.get(s.name) ?? 0) + 1);
        if (
          s.op === "=" &&
          !durableNames.has(s.name) &&
          !s.typeName?.trim().startsWith("aos ") &&
          s.value.kind === "typed_array" &&
          !s.value.soa &&
          !s.value.aos &&
          primitiveStructs.has(s.value.elemType)
        ) {
          const st = primitiveStructs.get(s.value.elemType)!;
          candidates.set(s.name, {
            structName: st.name,
            fields: new Set(st.fields.map((f) => f.name)),
            assignCount: 0,
          });
        }
      } else if (s.kind === "if") {
        scanAssigns(s.thenBranch);
        scanAssigns(s.elseBranch);
      } else if (s.kind === "for" || s.kind === "while") {
        scanAssigns(s.body);
      } else if (s.kind === "match_stmt") {
        for (const a of s.arms) scanAssigns(a.body);
      }
    }
  };
  scanAssigns(pass1);
  if (candidates.size === 0) return pass1;

  const escaped = new Set<string>();
  for (const [name] of candidates) {
    if ((assignCounts.get(name) ?? 0) > 1) escaped.add(name);
  }

  const checkExpr = (e: Expr | undefined): void => {
    if (!e) return;
    switch (e.kind) {
      case "ident":
        if (candidates.has(e.name)) escaped.add(e.name);
        return;
      case "prop": {
        // Allowed: `pts.len`, `pts.field`
        if (e.object.kind === "ident" && candidates.has(e.object.name)) {
          const c = candidates.get(e.object.name)!;
          if (e.prop === "len" || c.fields.has(e.prop)) return;
          escaped.add(e.object.name);
          return;
        }
        // Allowed: `pts[i].field` (will rewrite to `pts.field[i]`)
        if (
          e.object.kind === "index" &&
          e.object.index.kind !== "range" &&
          e.object.object.kind === "ident" &&
          candidates.has(e.object.object.name)
        ) {
          const c = candidates.get(e.object.object.name)!;
          if (c.fields.has(e.prop)) {
            checkExpr(e.object.index);
            return;
          }
          escaped.add(e.object.object.name);
          checkExpr(e.object.index);
          return;
        }
        checkExpr(e.object);
        return;
      }
      case "call": {
        // Allowed: `pts.push(row)`
        if (
          e.callee.kind === "prop" &&
          e.callee.object.kind === "ident" &&
          candidates.has(e.callee.object.name) &&
          e.callee.prop === "push" &&
          e.args.length === 1 &&
          e.namedArgs.length === 0
        ) {
          checkExpr(e.args[0]);
          return;
        }
        checkExpr(e.callee);
        for (const a of e.args) checkExpr(a);
        for (const na of e.namedArgs) checkExpr(na.value);
        return;
      }
      case "index":
        checkExpr(e.object);
        checkExpr(e.index);
        return;
      case "binary":
        checkExpr(e.left);
        checkExpr(e.right);
        return;
      case "unary":
        checkExpr(e.expr);
        return;
      case "ternary":
        checkExpr(e.cond);
        checkExpr(e.thenExpr);
        checkExpr(e.elseExpr);
        return;
      case "list":
        for (const it of e.items) checkExpr(it.kind === "spread" ? it.expr : it);
        return;
      case "record":
        for (const en of e.entries) checkExpr(en.kind === "spread" ? en.expr : en.value);
        return;
      case "struct_lit":
        for (const en of e.entries) checkExpr(en.value);
        return;
      case "struct_with":
        checkExpr(e.base);
        for (const en of e.entries) checkExpr(en.value);
        return;
      case "typed_array":
        checkExpr(e.sizeExpr);
        checkExpr(e.fillExpr);
        checkExpr(e.capExpr);
        return;
      case "pipe":
        checkExpr(e.left);
        if (e.stage.kind === "verb") {
          for (const a of e.stage.args) checkExpr(a);
          for (const na of e.stage.namedArgs) checkExpr(na.value);
        } else if (e.stage.kind === "lambda") {
          checkExpr(e.stage.body);
        }
        return;
      case "string":
      case "shell":
        for (const p of e.parts) if (p.kind === "expr") checkExpr(p.expr);
        return;
      case "range":
        checkExpr(e.start);
        checkExpr(e.end);
        return;
      case "match":
        checkExpr(e.subject);
        for (const a of e.arms) {
          checkExpr(a.guard);
          checkStmts(a.body);
        }
        return;
      case "lambda":
        checkExpr(e.body);
        return;
      case "transact":
      case "try_block":
      case "with_ctx":
      case "within":
      case "cd":
        checkStmts(e.body);
        return;
      case "concurrent_expr":
        for (const b of e.branches) checkExpr(b.expr);
        return;
      default:
        return;
    }
  };

  const checkStmts = (ss: Stmt[]): void => {
    for (const s of ss) {
      if (s.kind === "assign") {
        checkExpr(s.value);
      } else if (s.kind === "index_assign") {
        // Allowed: `pts[i].field = val` (parsed as target=index(pts, i), index=string(field))
        if (
          s.target.kind === "index" &&
          s.target.index.kind !== "range" &&
          s.target.object.kind === "ident" &&
          candidates.has(s.target.object.name) &&
          s.index.kind === "string" &&
          s.index.parts.length === 1 &&
          s.index.parts[0]!.kind === "text" &&
          candidates.get(s.target.object.name)!.fields.has(s.index.parts[0]!.value)
        ) {
          checkExpr(s.target.index);
          checkExpr(s.value);
          continue;
        }
        // Allowed: `pts.field[i] = val`
        if (
          s.target.kind === "prop" &&
          s.target.object.kind === "ident" &&
          candidates.has(s.target.object.name) &&
          candidates.get(s.target.object.name)!.fields.has(s.target.prop)
        ) {
          checkExpr(s.index);
          checkExpr(s.value);
          continue;
        }
        checkExpr(s.target);
        checkExpr(s.index);
        checkExpr(s.value);
      } else if (s.kind === "if") {
        checkExpr(s.cond);
        checkStmts(s.thenBranch);
        checkStmts(s.elseBranch);
      } else if (s.kind === "for") {
        checkExpr(s.iterable);
        checkStmts(s.body);
      } else if (s.kind === "while") {
        checkExpr(s.cond);
        checkStmts(s.body);
      } else if (s.kind === "return") {
        checkExpr(s.value);
      } else if (s.kind === "expr") {
        checkExpr(s.expr);
      } else if (s.kind === "match_stmt") {
        checkExpr(s.subject);
        for (const a of s.arms) {
          checkExpr(a.guard);
          checkStmts(a.body);
        }
      } else if (s.kind === "emit" || s.kind === "raise") {
        for (const a of s.args) checkExpr(a);
      }
    }
  };
  checkStmts(pass1);

  const promoted = new Map<string, Set<string>>();
  for (const [name, info] of candidates) {
    if (!escaped.has(name)) promoted.set(name, info.fields);
  }
  if (promoted.size === 0) return pass1;

  // Rewrite promoted candidates to `soa: true` and rewrite `pts[i].field` -> `pts.field[i]`
  const rwExpr = (e: Expr): Expr => {
    switch (e.kind) {
      case "prop": {
        if (
          e.object.kind === "index" &&
          e.object.index.kind !== "range" &&
          e.object.object.kind === "ident" &&
          promoted.get(e.object.object.name)?.has(e.prop)
        ) {
          return {
            kind: "index",
            object: { kind: "prop", object: e.object.object, prop: e.prop, span: e.span },
            index: rwExpr(e.object.index),
            span: e.span,
          };
        }
        return { ...e, object: rwExpr(e.object) };
      }
      case "index":
        return { ...e, object: rwExpr(e.object), index: rwExpr(e.index) };
      case "binary":
        return { ...e, left: rwExpr(e.left), right: rwExpr(e.right) };
      case "unary":
        return { ...e, expr: rwExpr(e.expr) };
      case "ternary":
        return { ...e, cond: rwExpr(e.cond), thenExpr: rwExpr(e.thenExpr), elseExpr: rwExpr(e.elseExpr) };
      case "call":
        return {
          ...e,
          callee: rwExpr(e.callee),
          args: e.args.map(rwExpr),
          namedArgs: e.namedArgs.map((na) => ({ ...na, value: rwExpr(na.value) })),
        };
      case "list":
        return { ...e, items: e.items.map((it) => (it.kind === "spread" ? { ...it, expr: rwExpr(it.expr) } : rwExpr(it))) };
      case "record":
        return {
          ...e,
          entries: e.entries.map((en) =>
            en.kind === "spread" ? { ...en, expr: rwExpr(en.expr) } : { ...en, value: rwExpr(en.value) },
          ),
        };
      case "struct_lit":
        return { ...e, entries: e.entries.map((en) => ({ ...en, value: rwExpr(en.value) })) };
      case "struct_with":
        return { ...e, base: rwExpr(e.base), entries: e.entries.map((en) => ({ ...en, value: rwExpr(en.value) })) };
      case "pipe":
        return {
          ...e,
          left: rwExpr(e.left),
          stage: e.stage.kind === "verb"
            ? { ...e.stage, args: e.stage.args.map(rwExpr), namedArgs: e.stage.namedArgs.map((na) => ({ ...na, value: rwExpr(na.value) })) }
            : e.stage.kind === "lambda"
              ? { ...e.stage, body: rwExpr(e.stage.body) }
              : e.stage,
        };
      case "string":
      case "shell":
        return { ...e, parts: e.parts.map((p) => (p.kind === "expr" ? { ...p, expr: rwExpr(p.expr) } : p)) };
      case "range":
        return { ...e, start: rwExpr(e.start), end: rwExpr(e.end) };
      case "match":
        return {
          ...e,
          subject: rwExpr(e.subject),
          arms: e.arms.map((a) => ({ ...a, guard: a.guard ? rwExpr(a.guard) : undefined, body: rwStmts(a.body) })),
        };
      default:
        return e;
    }
  };
  const rwStmts = (ss: Stmt[]): Stmt[] =>
    ss.map((s) => {
      if (s.kind === "assign") {
        if (promoted.has(s.name) && s.value.kind === "typed_array") {
          return {
            ...s,
            typeName: s.typeName ? (s.typeName.startsWith("soa ") ? s.typeName : `soa ${s.typeName}`) : undefined,
            value: { ...s.value, soa: true },
          };
        }
        return { ...s, value: rwExpr(s.value) };
      }
      if (s.kind === "index_assign") {
        if (
          s.target.kind === "index" &&
          s.target.index.kind !== "range" &&
          s.target.object.kind === "ident" &&
          s.index.kind === "string" &&
          s.index.parts.length === 1 &&
          s.index.parts[0]!.kind === "text" &&
          promoted.get(s.target.object.name)?.has(s.index.parts[0]!.value)
        ) {
          const field = s.index.parts[0]!.value;
          return {
            ...s,
            target: { kind: "prop", object: s.target.object, prop: field, span: s.span },
            index: rwExpr(s.target.index),
            value: rwExpr(s.value),
          };
        }
        return { ...s, target: rwExpr(s.target), index: rwExpr(s.index), value: rwExpr(s.value) };
      }
      if (s.kind === "if") return { ...s, cond: rwExpr(s.cond), thenBranch: rwStmts(s.thenBranch), elseBranch: rwStmts(s.elseBranch) };
      if (s.kind === "for") return { ...s, iterable: rwExpr(s.iterable), body: rwStmts(s.body) };
      if (s.kind === "while") return { ...s, cond: rwExpr(s.cond), body: rwStmts(s.body) };
      if (s.kind === "return") return { ...s, value: s.value ? rwExpr(s.value) : undefined };
      if (s.kind === "expr") return { ...s, expr: rwExpr(s.expr) };
      if (s.kind === "match_stmt") {
        return {
          ...s,
          subject: rwExpr(s.subject),
          arms: s.arms.map((a) => ({ ...a, guard: a.guard ? rwExpr(a.guard) : undefined, body: rwStmts(a.body) })),
        };
      }
      return s;
    });

  return rwStmts(pass1);
}

export function lowerSimdLayouts(prog: Program): Program {
  const primitiveStructs = new Map<string, StructDecl>();
  for (const st of prog.structs ?? []) {
    if (isPrimitiveStruct(st)) primitiveStructs.set(st.name, st);
  }
  const durableNames = new Set<string>([
    ...prog.vars.map((v) => v.name),
    ...prog.inputs.map((i) => i.name),
  ]);
  for (const st of prog.states) {
    for (const sv of st.vars) durableNames.add(sv.name);
  }
  const ls = (ss: Stmt[]) => lowerSimdLayoutsInStmts(ss, primitiveStructs, durableNames);
  return {
    ...prog,
    fns: prog.fns.map((fn) => ({ ...fn, body: ls(fn.body) })),
    views: prog.views.map((vw) => ({ ...vw, body: ls(vw.body) })),
    globalOnHandlers: prog.globalOnHandlers.map((oh) => ({ ...oh, action: ls(oh.action) })),
    globalTimers: prog.globalTimers.map((tm) => ({ ...tm, action: ls(tm.action) })),
    states: prog.states.map((st) => ({
      ...st,
      entry: ls(st.entry),
      exit: ls(st.exit),
      body: ls(st.body),
      onHandlers: st.onHandlers.map((oh) => ({ ...oh, action: ls(oh.action) })),
      timers: st.timers.map((tm) => ({ ...tm, action: ls(tm.action) })),
    })),
    tests: prog.tests.map((t) => ({ ...t, body: ls(t.body) })),
    topStmts: ls(prog.topStmts),
  };
}

// ============================================================================
// #20 Phases 2 & 3: Portable SIMD Type Inference, Local Discovery, & Validation
// ============================================================================

const SIMD_CMP_OPS = new Set(["==", "!=", "<", "<=", ">", ">="]);
const SIMD_ARITH_OPS = new Set(["+", "-", "*", "/"]);
const SIMD_ELEM_CAST_TARGETS = new Set<SimdElemType>(["u8", "i8", "u16", "i16", "u32", "i32", "u64", "i64", "f32", "f64"]);

export function collectSimdFnReturnTypes(prog: Program): Map<string, string> {
  const out = new Map<string, string>();
  for (const fn of prog.fns) {
    const rt = fn.returnType?.trim();
    if (rt && ALL_SIMD_TYPES.has(rt)) out.set(fn.name, rt);
  }
  return out;
}

export function inferSimdExprType(
  expr: Expr,
  simdEnv: ReadonlyMap<string, string>,
  fnRetSimd: ReadonlyMap<string, string>,
): string | null {
  switch (expr.kind) {
    case "ident":
      return simdEnv.get(expr.name) ?? null;
    case "unary": {
      const inner = inferSimdExprType(expr.expr, simdEnv, fnRetSimd);
      if (!inner) return null;
      if (expr.op === "-" && SIMD_VECTOR_TYPES.has(inner)) return inner;
      if (expr.op === "!" && SIMD_MASK_TYPES.has(inner)) return inner;
      return null;
    }
    case "binary": {
      const lt = inferSimdExprType(expr.left, simdEnv, fnRetSimd);
      const rt = inferSimdExprType(expr.right, simdEnv, fnRetSimd);
      if (!lt && !rt) return null;
      if (SIMD_ARITH_OPS.has(expr.op)) {
        const vt = lt ?? rt!;
        if (SIMD_VECTOR_TYPES.has(vt)) return vt;
        return null;
      }
      if (SIMD_CMP_OPS.has(expr.op)) {
        const vt = lt ?? rt!;
        const vInfo = SIMD_VECTOR_MAP.get(vt);
        if (vInfo) return vInfo.maskName;
        if (SIMD_MASK_TYPES.has(vt) && (expr.op === "==" || expr.op === "!=")) return vt;
        return null;
      }
      if (expr.op === "&&" || expr.op === "||") {
        const mt = lt ?? rt!;
        if (SIMD_MASK_TYPES.has(mt)) return mt;
        return null;
      }
      return null;
    }
    case "ternary": {
      const tt = inferSimdExprType(expr.thenExpr, simdEnv, fnRetSimd);
      if (tt) return tt;
      return inferSimdExprType(expr.elseExpr, simdEnv, fnRetSimd);
    }
    case "call": {
      if (expr.namedArgs.length > 0) return null;
      // Direct lane constructor: `u8x16(a, b, ...)`, `f32x4(1.0, 2.0, 3.0, 4.0)`, `boolx4(true, ...)`
      if (expr.callee.kind === "ident") {
        if (ALL_SIMD_TYPES.has(expr.callee.name)) return expr.callee.name;
        return fnRetSimd.get(expr.callee.name) ?? null;
      }
      if (expr.callee.kind !== "prop") return null;
      const p = expr.callee.prop;
      const obj = expr.callee.object;

      // Static type-namespace constructors & loads: `T.splat(x)`, `T.zero()`, `T.load(src, i)`, `T.join(lo, hi)`
      if (obj.kind === "ident" && ALL_SIMD_TYPES.has(obj.name)) {
        if (p === "splat" || p === "zero" || p === "load" || p === "join") return obj.name;
        return null;
      }
      // Static two-dot loads: `T.load.pad(src, i, pad?)`
      if (obj.kind === "prop" && obj.object.kind === "ident" && ALL_SIMD_TYPES.has(obj.object.name)) {
        if (obj.prop === "load" && p === "pad") return obj.object.name;
        return null;
      }

      // Two-dot instance methods: `a.add.sat(b)`, `a.sub.sat(b)`, `a.and.not(b)`, `a.shr.u(n)`,
      // `a.zip.lo(b)`, `a.zip.hi(b)`, `a.unzip.even(b)`, `a.unzip.odd(b)`, `v.to.<elem>()`, `v.as.<T>()`
      if (obj.kind === "prop") {
        const recvTy = inferSimdExprType(obj.object, simdEnv, fnRetSimd);
        if (!recvTy) return null;
        const ns = obj.prop;
        if ((ns === "add" || ns === "sub") && p === "sat" && SIMD_VECTOR_TYPES.has(recvTy)) return recvTy;
        if (ns === "and" && p === "not" && SIMD_VECTOR_TYPES.has(recvTy)) return recvTy;
        if (ns === "shr" && p === "u" && SIMD_VECTOR_TYPES.has(recvTy)) return recvTy;
        if (ns === "zip" && (p === "lo" || p === "hi") && SIMD_VECTOR_TYPES.has(recvTy)) return recvTy;
        if (ns === "unzip" && (p === "even" || p === "odd") && SIMD_VECTOR_TYPES.has(recvTy)) return recvTy;
        if (ns === "aes" && (p === "enc" || p === "enclast") && recvTy === "u8x16" && expr.args.length === 1) return "u8x16";
        if (ns === "to" && SIMD_ELEM_CAST_TARGETS.has(p as SimdElemType)) {
          const vi = SIMD_VECTOR_MAP.get(recvTy);
          if (vi) return vectorNameFor(p as SimdElemType, vi.lanes) ?? null;
        }
        if (ns === "as" && SIMD_VECTOR_TYPES.has(p)) {
          const vi = SIMD_VECTOR_MAP.get(recvTy);
          const ti = SIMD_VECTOR_MAP.get(p);
          if (vi && ti && vi.totalBits === ti.totalBits) return p;
        }
        return null;
      }

      // Single-dot instance methods
      const recvTy = inferSimdExprType(obj, simdEnv, fnRetSimd);
      if (!recvTy) return null;
      const vi = SIMD_VECTOR_MAP.get(recvTy);
      const mi = SIMD_MASK_MAP.get(recvTy);

      if (vi) {
        if ((p === "and" || p === "or" || p === "xor" || p === "not" || p === "shl" || p === "shr") && !vi.isFloat) {
          return recvTy;
        }
        if (p === "fma" && expr.args.length === 2) return recvTy;
        if ((p === "min" || p === "max") && expr.args.length === 1) return recvTy;
        if (p === "clamp" && expr.args.length === 2) return recvTy;
        if ((p === "abs" || p === "sqrt") && expr.args.length === 0) return recvTy;
        if (p === "with" && expr.args.length === 2) return recvTy;
        if (p === "slide" && expr.args.length === 2) return recvTy;
        if (p === "swizzle" && expr.args.length === 1 && recvTy === "u8x16") {
          const idxTy = inferSimdExprType(expr.args[0]!, simdEnv, fnRetSimd);
          if (idxTy === "u8x16" || idxTy === "u8x32" || idxTy === "u8x64") return idxTy;
        }
        if (p === "clmul" && expr.args.length === 2 && recvTy === "u64x2") return "u64x2";
        if ((p === "lo" || p === "hi") && expr.args.length === 0 && vi.halfName) return vi.halfName;
        return null;
      }

      if (mi) {
        if (p === "select" && expr.args.length === 2) {
          const t0 = inferSimdExprType(expr.args[0]!, simdEnv, fnRetSimd);
          const t1 = inferSimdExprType(expr.args[1]!, simdEnv, fnRetSimd);
          return t0 ?? t1 ?? null;
        }
        if (p === "with" && expr.args.length === 2) return recvTy;
        if ((p === "lo" || p === "hi") && expr.args.length === 0 && mi.halfName) return mi.halfName;
        return null;
      }
      return null;
    }
    default:
      return null;
  }
}

/** Returns `"num"` or `"bool"` if `expr` is a SIMD operation producing a scalar value, else `null`. */
export function isSimdScalarResultExpr(
  expr: Expr,
  simdEnv: ReadonlyMap<string, string>,
  fnRetSimd: ReadonlyMap<string, string>,
): "num" | "bool" | null {
  if (expr.kind === "index" && expr.index.kind !== "range") {
    const ot = inferSimdExprType(expr.object, simdEnv, fnRetSimd);
    if (!ot) return null;
    return SIMD_MASK_TYPES.has(ot) ? "bool" : "num";
  }
  if (expr.kind === "call" && expr.callee.kind === "prop" && expr.namedArgs.length === 0) {
    const ot = inferSimdExprType(expr.callee.object, simdEnv, fnRetSimd);
    if (!ot) return null;
    const p = expr.callee.prop;
    if (SIMD_VECTOR_TYPES.has(ot)) {
      if ((p === "sum" || p === "min" || p === "max") && expr.args.length === 0) return "num";
    }
    if (SIMD_MASK_TYPES.has(ot)) {
      if ((p === "any" || p === "all" || p === "none") && expr.args.length === 0) return "bool";
      if ((p === "count" || p === "bitmask" || p === "first") && expr.args.length === 0) return "num";
    }
  }
  return null;
}

/** Returns true if `expr` is a SIMD operation producing an exact `i64` scalar (`.count()`, `.bitmask()`, `.first()`, int `.sum()`, or <=32-bit int lane `v[k]`). */
export function isSimdScalarI64Expr(
  expr: Expr,
  simdEnv: ReadonlyMap<string, string>,
  fnRetSimd: ReadonlyMap<string, string>,
): boolean {
  if (expr.kind === "index" && expr.index.kind !== "range") {
    const ot = inferSimdExprType(expr.object, simdEnv, fnRetSimd);
    const vi = ot ? getSimdVectorInfo(ot) : undefined;
    if (vi && !vi.isFloat && vi.elemBits <= 32) return true;
    return false;
  }
  if (expr.kind === "call" && expr.callee.kind === "prop" && expr.args.length === 0 && expr.namedArgs.length === 0) {
    const ot = inferSimdExprType(expr.callee.object, simdEnv, fnRetSimd);
    if (!ot) return false;
    const p = expr.callee.prop;
    if (SIMD_MASK_TYPES.has(ot)) {
      return p === "count" || p === "bitmask" || p === "first";
    }
    const vi = getSimdVectorInfo(ot);
    if (vi && !vi.isFloat && p === "sum") return true;
  }
  return false;
}

export function isSimdVoidExpr(
  expr: Expr,
  simdEnv: ReadonlyMap<string, string>,
  fnRetSimd: ReadonlyMap<string, string>,
): boolean {
  if (expr.kind !== "call" || expr.callee.kind !== "prop" || expr.namedArgs.length > 0) return false;
  const p = expr.callee.prop;
  if (p === "store" && expr.args.length === 2) {
    const ot = inferSimdExprType(expr.callee.object, simdEnv, fnRetSimd);
    return !!(ot && SIMD_VECTOR_TYPES.has(ot));
  }
  if (p === "part" && expr.callee.object.kind === "prop" && expr.callee.object.prop === "store" && expr.args.length === 3) {
    const ot = inferSimdExprType(expr.callee.object.object, simdEnv, fnRetSimd);
    return !!(ot && SIMD_VECTOR_TYPES.has(ot));
  }
  return false;
}

/** Collects all SIMD-typed local variables & parameters in a statement block (fixed-point). */
export function collectSimdLocals(
  params: ReadonlyArray<{ name: string; typeName?: string }>,
  stmts: ReadonlyArray<Stmt>,
  fnRetSimd: ReadonlyMap<string, string>,
): Map<string, string> {
  const env = new Map<string, string>();
  for (const p of params) {
    const tn = p.typeName?.trim();
    if (tn && ALL_SIMD_TYPES.has(tn)) env.set(p.name, tn);
  }
  let changed = true;
  let pass = 0;
  const scan = (ss: ReadonlyArray<Stmt>) => {
    for (const s of ss) {
      if (s.kind === "assign") {
        const ann = s.typeName?.trim();
        const inferred = ann && ALL_SIMD_TYPES.has(ann) ? ann : inferSimdExprType(s.value, env, fnRetSimd);
        if (inferred && env.get(s.name) !== inferred) {
          env.set(s.name, inferred);
          changed = true;
        }
      } else if (s.kind === "if") {
        scan(s.thenBranch);
        scan(s.elseBranch);
      } else if (s.kind === "for" || s.kind === "while") {
        scan(s.body);
      } else if (s.kind === "repeat") {
        if (s.body) scan(s.body);
        if (s.fallbackBlock) scan(s.fallbackBlock);
      } else if (s.kind === "match_stmt") {
        for (const a of s.arms) scan(a.body);
      }
    }
  };
  while (changed && pass++ < 8) {
    changed = false;
    scan(stmts);
  }
  return env;
}

/**
 * Cycle 41: Automatic dead-lane scalarization analysis for `u64x2`/`i64x2` locals.
 * Returns the subset of local (non-param) `u64x2`/`i64x2` variables whose upper lane (lane 1)
 * is mathematically unobservable everywhere in `stmts` (e.g., SHA-512 serial 64-bit round registers
 * `va..vh`, `t1`). Backends automatically lower these locals to native scalar `i64` GPRs with
 * single-cycle `rorq` / `i64.rotl` rotations!
 */
export function collectLane0ScalarU64Locals(
  params: ReadonlyArray<{ name: string; typeName?: string }>,
  stmts: ReadonlyArray<Stmt>,
  simdEnv: ReadonlyMap<string, string>,
  fnRetSimd: ReadonlyMap<string, string>,
): Set<string> {
  const paramSet = new Set(params.map((p) => p.name));
  const cand = new Set<string>();
  for (const [name, ty] of simdEnv) {
    if (!paramSet.has(name) && (ty === "u64x2" || ty === "i64x2")) {
      cand.add(name);
    }
  }
  if (cand.size === 0) return cand;

  const isU64x2Expr = (e: Expr): boolean => {
    const t = inferSimdExprType(e, simdEnv, fnRetSimd);
    return t === "u64x2" || t === "i64x2";
  };

  let changed = true;
  const drop = (name: string) => {
    if (cand.delete(name)) changed = true;
  };

  const visitExpr = (e: Expr | undefined, lane0Only: boolean) => {
    if (!e) return;
    switch (e.kind) {
      case "ident":
        if (!lane0Only) drop(e.name);
        return;
      case "binary":
        if (lane0Only && (e.op === "+" || e.op === "-" || e.op === "*") && isU64x2Expr(e)) {
          visitExpr(e.left, true);
          visitExpr(e.right, true);
        } else {
          visitExpr(e.left, false);
          visitExpr(e.right, false);
        }
        return;
      case "unary":
        if (lane0Only && e.op === "-" && isU64x2Expr(e)) {
          visitExpr(e.expr, true);
        } else {
          visitExpr(e.expr, false);
        }
        return;
      case "ternary":
        visitExpr(e.cond, false);
        visitExpr(e.thenExpr, lane0Only && isU64x2Expr(e));
        visitExpr(e.elseExpr, lane0Only && isU64x2Expr(e));
        return;
      case "index":
        if (e.index.kind === "int" && e.index.value === 0 && isU64x2Expr(e.object)) {
          visitExpr(e.object, true);
        } else {
          visitExpr(e.object, false);
          if (e.index.kind !== "range") visitExpr(e.index, false);
          else { visitExpr(e.index.start, false); visitExpr(e.index.end, false); }
        }
        return;
      case "call": {
        if (e.namedArgs.length === 0 && e.callee.kind === "prop") {
          const p = e.callee.prop;
          const obj = e.callee.object;
          // `a.zip.lo(b)` on u64x2/i64x2 ONLY reads lane 0 of `a` and lane 0 of `b`!
          if (p === "lo" && obj.kind === "prop" && obj.prop === "zip" && e.args.length === 1 && isU64x2Expr(obj.object)) {
            visitExpr(obj.object, true);
            visitExpr(e.args[0], true);
            return;
          }
          // `a.and.not(b)` / `a.shr.u(k)` in lane-0-only context
          if (lane0Only && obj.kind === "prop" && e.args.length === 1 && isU64x2Expr(obj.object)) {
            if ((obj.prop === "and" && p === "not") || (obj.prop === "shr" && p === "u")) {
              visitExpr(obj.object, true);
              visitExpr(e.args[0], obj.prop === "and");
              return;
            }
          }
          // Single-dot pure lane-wise ops in lane-0-only context
          if (lane0Only && isU64x2Expr(obj)) {
            if ((p === "and" || p === "or" || p === "xor") && e.args.length === 1) {
              visitExpr(obj, true);
              visitExpr(e.args[0], true);
              return;
            }
            if (p === "not" && e.args.length === 0) {
              visitExpr(obj, true);
              return;
            }
            if ((p === "shl" || p === "shr") && e.args.length === 1) {
              visitExpr(obj, true);
              visitExpr(e.args[0], false);
              return;
            }
          }
        }
        visitExpr(e.callee, false);
        for (const a of e.args) visitExpr(a, false);
        for (const na of e.namedArgs) visitExpr(na.value, false);
        return;
      }
      case "prop":
        visitExpr(e.object, false);
        return;
      case "list":
        for (const el of e.items) visitExpr(el, false);
        return;
      case "record":
        for (const f of e.entries) visitExpr(f.value, false);
        return;
      case "struct_lit":
        for (const f of e.entries) visitExpr(f.value, false);
        return;
      case "struct_with":
        visitExpr(e.base, false);
        for (const f of e.entries) visitExpr(f.value, false);
        return;
      default:
        return;
    }
  };

  const visitStmts = (ss: ReadonlyArray<Stmt>) => {
    for (const s of ss) {
      if (s.kind === "assign") {
        if (cand.has(s.name)) {
          if (s.op === "=" || s.op === "+=" || s.op === "-=" || s.op === "*=") {
            visitExpr(s.value, true);
          } else {
            drop(s.name);
            visitExpr(s.value, false);
          }
        } else {
          visitExpr(s.value, false);
        }
      } else if (s.kind === "index_assign") {
        visitExpr(s.target, false);
        visitExpr(s.index, false);
        visitExpr(s.value, false);
      } else if (s.kind === "prop_assign") {
        visitExpr(s.object, false);
        visitExpr(s.value, false);
      } else if (s.kind === "expr") {
        visitExpr(s.expr, false);
      } else if (s.kind === "return") {
        visitExpr(s.value, false);
      } else if (s.kind === "if") {
        visitExpr(s.cond, false);
        visitStmts(s.thenBranch);
        visitStmts(s.elseBranch);
      } else if (s.kind === "for") {
        visitExpr(s.iter, false);
        visitStmts(s.body);
      } else if (s.kind === "while") {
        visitExpr(s.cond, false);
        visitStmts(s.body);
      } else if (s.kind === "repeat") {
        visitExpr(s.count, false);
        if (s.body) visitStmts(s.body);
        if (s.fallbackBlock) visitStmts(s.fallbackBlock);
      } else if (s.kind === "match_stmt") {
        visitExpr(s.subject, false);
        for (const arm of s.arms) visitStmts(arm.body);
      }
    }
  };

  let iter = 0;
  while (changed && iter++ < 12) {
    changed = false;
    visitStmts(stmts);
  }
  return cand;
}

export function validateSimdProgram(prog: Program, diagnostics: Diagnostic[]): void {
  const fnRetSimd = collectSimdFnReturnTypes(prog);
  const fnPurity = analyzeFnPurity(prog);
  const hostFnNames = new Set((prog.hostFns ?? []).map((h) => h.name));

  const err = (message: string, span?: Span) => {
    diagnostics.push({ severity: "error", message, span });
  };

  const validateBlock = (params: ReadonlyArray<{ name: string; typeName?: string }>, stmts: ReadonlyArray<Stmt>) => {
    const simdEnv = collectSimdLocals(params, stmts, fnRetSimd);

    const checkExpr = (e: Expr | undefined): void => {
      if (!e) return;
      switch (e.kind) {
        case "unary": {
          checkExpr(e.expr);
          const it = inferSimdExprType(e.expr, simdEnv, fnRetSimd);
          if (e.op === "!" && it && SIMD_MASK_TYPES.has(it)) {
            const imp = findImpureInExpr(e.expr, fnPurity, hostFnNames);
            if (imp) err(`SIMD mask '!' operand must be pure (eager evaluation): ${imp}`, e.span);
          }
          return;
        }
        case "binary": {
          checkExpr(e.left);
          checkExpr(e.right);
          const lt = inferSimdExprType(e.left, simdEnv, fnRetSimd);
          const rt = inferSimdExprType(e.right, simdEnv, fnRetSimd);
          if (!lt && !rt) return;
          if (lt && rt && lt !== rt) {
            err(`SIMD type mismatch in '${e.op}': cannot combine '${lt}' and '${rt}'`, e.span);
            return;
          }
          if ((e.op === "&&" || e.op === "||") && (SIMD_MASK_TYPES.has(lt ?? "") || SIMD_MASK_TYPES.has(rt ?? ""))) {
            if (!lt || !rt) {
              err(`SIMD mask '${e.op}' requires both operands to be '${lt ?? rt}'`, e.span);
            }
            const impL = findImpureInExpr(e.left, fnPurity, hostFnNames);
            if (impL) err(`SIMD mask '${e.op}' left operand must be pure (eager evaluation): ${impL}`, e.span);
            const impR = findImpureInExpr(e.right, fnPurity, hostFnNames);
            if (impR) err(`SIMD mask '${e.op}' right operand must be pure (eager evaluation): ${impR}`, e.span);
          }
          return;
        }
        case "call": {
          for (const a of e.args) checkExpr(a);
          for (const na of e.namedArgs) checkExpr(na.value);
          if (e.callee.kind === "ident" && ALL_SIMD_TYPES.has(e.callee.name)) {
            const info = getSimdTypeInfo(e.callee.name)!;
            if (e.args.length !== info.lanes) {
              err(`SIMD constructor '${info.name}(...)' expects exactly ${info.lanes} lane arguments, got ${e.args.length}`, e.span);
            }
            return;
          }
          if (e.callee.kind === "prop") {
            const p = e.callee.prop;
            const obj = e.callee.object;
            if (obj.kind === "ident" && ALL_SIMD_TYPES.has(obj.name)) {
              const vi = SIMD_VECTOR_MAP.get(obj.name);
              if (p === "join" && vi) {
                if (!vi.halfName) {
                  err(`'${vi.name}.join(lo, hi)' requires a 256-bit or 512-bit vector type`, e.span);
                } else if (e.args.length !== 2) {
                  err(`'${vi.name}.join(lo, hi)' expects 2 arguments`, e.span);
                } else {
                  const t0 = inferSimdExprType(e.args[0]!, simdEnv, fnRetSimd);
                  const t1 = inferSimdExprType(e.args[1]!, simdEnv, fnRetSimd);
                  if (t0 !== vi.halfName || t1 !== vi.halfName) {
                    err(`'${vi.name}.join(lo, hi)' requires two '${vi.halfName}' arguments (got '${t0 ?? "scalar"}', '${t1 ?? "scalar"}')`, e.span);
                  }
                }
              }
              return;
            }
            if (obj.kind === "prop") {
              checkExpr(obj.object);
              const rt = inferSimdExprType(obj.object, simdEnv, fnRetSimd);
              if (rt) {
                const vi = SIMD_VECTOR_MAP.get(rt);
                if (obj.prop === "and" && p === "not" && vi?.isFloat) {
                  err(`Bitwise '.and.not()' is not valid on float SIMD vector '${rt}'`, e.span);
                } else if (obj.prop === "shr" && p === "u" && vi?.isFloat) {
                  err(`Bitwise '.shr.u()' is not valid on float SIMD vector '${rt}'`, e.span);
                } else if (obj.prop === "as" && vi) {
                  const dst = SIMD_VECTOR_MAP.get(p);
                  if (!dst || dst.totalBits !== vi.totalBits) {
                    err(`Invalid SIMD bitcast '${rt}.as.${p}()': target must be a vector type with identical total width (${vi.totalBits} bits)`, e.span);
                  }
                } else if (obj.prop === "to" && vi) {
                  if (!SIMD_ELEM_CAST_TARGETS.has(p as SimdElemType) || !vectorNameFor(p as SimdElemType, vi.lanes)) {
                    err(`Invalid SIMD lane cast '${rt}.to.${p}()': no portable vector type '${p}x${vi.lanes}'`, e.span);
                  }
                } else if (obj.prop === "aes" && (p === "enc" || p === "enclast")) {
                  if (rt !== "u8x16") {
                    err(`'.aes.${p}(rk)' requires a 'u8x16' state receiver (got '${rt}')`, e.span);
                  } else if (e.args.length !== 1) {
                    err(`'u8x16.aes.${p}(rk)' expects 1 round-key argument`, e.span);
                  } else {
                    const rkTy = inferSimdExprType(e.args[0]!, simdEnv, fnRetSimd);
                    if (rkTy !== "u8x16") {
                      err(`'u8x16.aes.${p}(rk)' requires 'rk' of type 'u8x16' (got '${rkTy ?? "scalar"}')`, e.span);
                    }
                  }
                }
              }
              return;
            }
            checkExpr(obj);
            const rt = inferSimdExprType(obj, simdEnv, fnRetSimd);
            if (rt) {
              const vi = SIMD_VECTOR_MAP.get(rt);
              const mi = SIMD_MASK_MAP.get(rt);
              if (vi) {
                if (["and", "or", "xor", "not", "shl", "shr"].includes(p) && vi.isFloat) {
                  err(`Bitwise '.${p}()' is not valid on float SIMD vector '${rt}'`, e.span);
                }
                if ((p === "lo" || p === "hi") && !vi.halfName) {
                  err(`'${rt}.${p}()' is only valid on 256-bit and 512-bit vectors`, e.span);
                }
                if (p === "swizzle") {
                  if (rt !== "u8x16") {
                    err(`'.swizzle(idx)' requires a 'u8x16' 16-byte lookup table receiver (got '${rt}')`, e.span);
                  } else if (e.args.length === 1) {
                    const idxTy = inferSimdExprType(e.args[0]!, simdEnv, fnRetSimd);
                    if (idxTy !== "u8x16" && idxTy !== "u8x32" && idxTy !== "u8x64") {
                      err(`'u8x16.swizzle(idx)' requires 'idx' of type 'u8x16', 'u8x32', or 'u8x64' (got '${idxTy ?? "scalar"}')`, e.span);
                    }
                  }
                }
                if (p === "clmul") {
                  if (rt !== "u64x2") {
                    err(`'.clmul(b, imm)' requires a 'u64x2' receiver (got '${rt}')`, e.span);
                  } else if (e.args.length !== 2) {
                    err(`'u64x2.clmul(b, imm)' expects 2 arguments (b: u64x2, imm: int)`, e.span);
                  } else {
                    const bTy = inferSimdExprType(e.args[0]!, simdEnv, fnRetSimd);
                    if (bTy !== "u64x2") {
                      err(`'u64x2.clmul(b, imm)' requires 'b' of type 'u64x2' (got '${bTy ?? "scalar"}')`, e.span);
                    }
                    const immArg = e.args[1]!;
                    const validImm = immArg.kind === "int" && (immArg.value === 0 || immArg.value === 1 || immArg.value === 16 || immArg.value === 17);
                    if (!validImm) {
                      err(`'u64x2.clmul(b, imm)' requires compile-time integer literal imm in {0, 1, 16, 17} (0x00, 0x01, 0x10, 0x11)`, e.span);
                    }
                  }
                }
              } else if (mi) {
                if (p === "select" && e.args.length === 2) {
                  const t0 = inferSimdExprType(e.args[0]!, simdEnv, fnRetSimd);
                  const t1 = inferSimdExprType(e.args[1]!, simdEnv, fnRetSimd);
                  const vt = t0 ?? t1;
                  const vInfo = vt ? SIMD_VECTOR_MAP.get(vt) : undefined;
                  if (!vInfo || vInfo.lanes !== mi.lanes) {
                    err(`'${mi.name}.select(a, b)' requires ${mi.lanes}-lane vector operands`, e.span);
                  } else if (t0 && t1 && t0 !== t1) {
                    err(`'${mi.name}.select(a, b)' branch types must match (got '${t0}' and '${t1}')`, e.span);
                  }
                }
              }
            }
          }
          return;
        }
        case "prop":
          checkExpr(e.object);
          return;
        case "index":
          checkExpr(e.object);
          checkExpr(e.index);
          return;
        case "ternary":
          checkExpr(e.cond);
          checkExpr(e.thenExpr);
          checkExpr(e.elseExpr);
          return;
        case "list":
          for (const it of e.items) checkExpr(it.kind === "spread" ? it.expr : it);
          return;
        case "record":
          for (const en of e.entries) checkExpr(en.kind === "spread" ? en.expr : en.value);
          return;
        case "struct_lit":
          for (const en of e.entries) checkExpr(en.value);
          return;
        case "pipe":
          checkExpr(e.left);
          if (e.stage.kind === "verb") for (const a of e.stage.args) checkExpr(a);
          return;
        default:
          return;
      }
    };

    const checkStmts = (ss: ReadonlyArray<Stmt>) => {
      for (const s of ss) {
        if (s.kind === "assign") {
          checkExpr(s.value);
          const ann = s.typeName?.trim();
          const valTy = inferSimdExprType(s.value, simdEnv, fnRetSimd);
          if (ann && ALL_SIMD_TYPES.has(ann) && valTy && ann !== valTy) {
            err(`Cannot assign SIMD '${valTy}' to variable '${s.name}: ${ann}'`, s.span);
          }
        } else if (s.kind === "index_assign") {
          checkExpr(s.target);
          checkExpr(s.index);
          checkExpr(s.value);
        } else if (s.kind === "if") {
          checkExpr(s.cond);
          checkStmts(s.thenBranch);
          checkStmts(s.elseBranch);
        } else if (s.kind === "for") {
          checkExpr(s.iterable);
          checkStmts(s.body);
        } else if (s.kind === "while") {
          checkExpr(s.cond);
          checkStmts(s.body);
        } else if (s.kind === "return") {
          checkExpr(s.value);
        } else if (s.kind === "expr") {
          checkExpr(s.expr);
        } else if (s.kind === "match_stmt") {
          checkExpr(s.subject);
          for (const a of s.arms) {
            checkExpr(a.guard);
            checkStmts(a.body);
          }
        }
      }
    };
    checkStmts(stmts);
  };

  for (const fn of prog.fns) validateBlock(fn.params, fn.body);
  for (const vw of prog.views) validateBlock(vw.params, vw.body);
  for (const oh of prog.globalOnHandlers) validateBlock(oh.params.map((n, i) => ({ name: n, typeName: oh.paramTypes?.[i] })), oh.action);
  for (const tm of prog.globalTimers) validateBlock([], tm.action);
  for (const st of prog.states) {
    validateBlock(st.params, [...st.entry, ...st.body, ...st.exit]);
    for (const oh of st.onHandlers) validateBlock(oh.params.map((n, i) => ({ name: n, typeName: oh.paramTypes?.[i] })), oh.action);
    for (const tm of st.timers) validateBlock([], tm.action);
  }
  validateBlock([], prog.topStmts);
}
