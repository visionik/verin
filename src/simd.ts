import type { Expr, Stmt } from "./ast.ts";
import type { CheckedProgram } from "./checker.ts";

export type SimdElemType = "u8" | "i8" | "u16" | "i16" | "u32" | "i32" | "f32" | "f64";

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
  ["f32x4", "f32", 4, 32],
  ["f64x2", "f64", 2, 64],
  // 256-bit (K = 2)
  ["u8x32", "u8", 32, 8],
  ["i8x32", "i8", 32, 8],
  ["u16x16", "u16", 16, 16],
  ["i16x16", "i16", 16, 16],
  ["u32x8", "u32", 8, 32],
  ["i32x8", "i32", 8, 32],
  ["f32x8", "f32", 8, 32],
  ["f64x4", "f64", 4, 64],
  // 512-bit (K = 4)
  ["u8x64", "u8", 64, 8],
  ["i8x64", "i8", 64, 8],
  ["u16x32", "u16", 32, 16],
  ["i16x32", "i16", 32, 16],
  ["u32x16", "u32", 16, 32],
  ["i32x16", "i32", 16, 32],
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
    isSigned: elem === "i8" || elem === "i16" || elem === "i32" || elem === "f32" || elem === "f64",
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
