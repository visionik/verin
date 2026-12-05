import type { StructDecl } from "./ast.ts";

/**
 * Pure-TypeScript C ABI struct layout & calling-convention lowering (#49).
 *
 * Implements exact C `sizeof` / `alignof` / field offset computation for `struct(c)`
 * (including `packed`, `align: N`, nested `struct(c)`, and fixed arrays `T[N]`),
 * plus automatic struct-by-value register classification for:
 *   - x86-64 System V ABI (eightbyte INTEGER/SSE splitting, `byval` / `sret`)
 *   - ARM64 AAPCS64 (HFA `[N x float/double]`, `<=16B` `[2 x i64]`, indirect / `sret`)
 */

export type CAbiArch = "x86_64" | "arm64";

export interface CTypeInfo {
  size: number;
  align: number;
  llvmType: string;
}

export interface CFieldLayout {
  name: string;
  typeName: string;
  offset: number;
  size: number;
  align: number;
  llvmType: string;
  /** Index inside the emitted LLVM `%CStruct_<Name>` struct (accounting for explicit padding fields). */
  llvmFieldIdx: number;
}

export interface CStructLayout {
  name: string;
  packed: boolean;
  explicitAlign?: number;
  size: number;
  align: number;
  hasUnalignedField: boolean;
  fields: CFieldLayout[];
  llvmTypeName: string;
  llvmStructBody: string;
}

export type CParamLowering =
  | { kind: "direct"; llvmTypes: string[]; isStructCoerce?: boolean; structSize?: number; structAlign?: number }
  | { kind: "byval"; llvmStructType: string; align: number; size: number }
  | { kind: "indirect"; llvmStructType: string; align: number; size: number };

export type CReturnLowering =
  | { kind: "void" }
  | { kind: "direct"; llvmType: string; isStructCoerce?: boolean; structSize?: number; structAlign?: number }
  | { kind: "sret"; llvmStructType: string; align: number; size: number };

const C_SCALAR_MAP: Record<string, CTypeInfo> = {
  bool: { size: 1, align: 1, llvmType: "i8" },
  i8: { size: 1, align: 1, llvmType: "i8" },
  u8: { size: 1, align: 1, llvmType: "i8" },
  i16: { size: 2, align: 2, llvmType: "i16" },
  u16: { size: 2, align: 2, llvmType: "i16" },
  i32: { size: 4, align: 4, llvmType: "i32" },
  u32: { size: 4, align: 4, llvmType: "i32" },
  i64: { size: 8, align: 8, llvmType: "i64" },
  u64: { size: 8, align: 8, llvmType: "i64" },
  isize: { size: 8, align: 8, llvmType: "i64" },
  usize: { size: 8, align: 8, llvmType: "i64" },
  int: { size: 8, align: 8, llvmType: "i64" },
  f32: { size: 4, align: 4, llvmType: "float" },
  f64: { size: 8, align: 8, llvmType: "double" },
  float: { size: 8, align: 8, llvmType: "double" },
};

export function isCScalarType(t: string): boolean {
  return Object.hasOwn(C_SCALAR_MAP, t.trim());
}

export function isSysThreadHandleType(t: string): boolean {
  const s = t.trim();
  return s === "Thread" || s === "Mutex" || s === "Cond" || s === "Condvar";
}

const ATOMIC_SCALAR_TYPES = new Set([
  "bool", "i8", "u8", "i16", "u16", "i32", "u32", "i64", "u64", "isize", "usize",
]);

/** Extracts `T` from `Atomic[T]` when `T` is a valid lock-free integer/bool scalar. */
export function parseAtomicType(t: string): string | null {
  const s = t.trim();
  if (!s.startsWith("Atomic[") || !s.endsWith("]")) return null;
  const inner = s.slice(7, -1).trim();
  return ATOMIC_SCALAR_TYPES.has(inner) ? inner : null;
}

export function isCPointerType(t: string): boolean {
  const s = t.trim();
  return (
    (s.startsWith("Ptr[") && s.endsWith("]")) ||
    (s.startsWith("PtrMut[") && s.endsWith("]")) ||
    (s.startsWith("FnPtr[") && s.endsWith("]")) ||
    s === "Ptr" ||
    s === "PtrMut" ||
    s === "FnPtr" ||
    isSysThreadHandleType(s)
  );
}

/** Extracts `T` from `Ptr[T]` or `PtrMut[T]`. */
export function unwrapCPointerPointee(t: string): string | null {
  const s = t.trim();
  if (s.startsWith("Ptr[") && s.endsWith("]")) return s.slice(4, -1).trim();
  if (s.startsWith("PtrMut[") && s.endsWith("]")) return s.slice(7, -1).trim();
  return null;
}

/** Parses fixed-size C array type `T[N]` (e.g. `u8[16]`, `u64[32]`). Returns null for dynamic `T[]`. */
export function parseCFixedArrayType(t: string): { elemType: string; count: number } | null {
  const s = t.trim();
  if (!s.endsWith("]") || s.endsWith("[]")) return null;
  if (isCPointerType(s)) return null;
  const open = s.lastIndexOf("[");
  if (open <= 0) return null;
  const countStr = s.slice(open + 1, -1).trim();
  if (!/^\d+$/.test(countStr)) return null;
  const count = Number(countStr);
  if (!Number.isInteger(count) || count <= 0) return null;
  return { elemType: s.slice(0, open).trim(), count };
}

export function isCAbiType(typeName: string, cStructs: Map<string, StructDecl>): boolean {
  const s = typeName.trim();
  if (isCScalarType(s) || isCPointerType(s)) return true;
  if (parseAtomicType(s) !== null) return true;
  if (cStructs.has(s)) return true;
  const arr = parseCFixedArrayType(s);
  if (arr) return isCAbiType(arr.elemType, cStructs);
  return false;
}

export function alignUp(n: number, align: number): number {
  if (align <= 1) return n;
  const r = n % align;
  return r === 0 ? n : n + (align - r);
}

export function getCTypeInfo(
  typeName: string,
  cStructs: Map<string, StructDecl>,
  cache: Map<string, CStructLayout>,
  visiting = new Set<string>(),
): CTypeInfo {
  const s = typeName.trim();
  if (Object.hasOwn(C_SCALAR_MAP, s)) return C_SCALAR_MAP[s]!;
  const atomicInner = parseAtomicType(s);
  if (atomicInner !== null) return C_SCALAR_MAP[atomicInner]!;
  if (isCPointerType(s)) return { size: 8, align: 8, llvmType: "ptr" };
  const arr = parseCFixedArrayType(s);
  if (arr) {
    const elem = getCTypeInfo(arr.elemType, cStructs, cache, visiting);
    return {
      size: elem.size * arr.count,
      align: elem.align,
      llvmType: `[${arr.count} x ${elem.llvmType}]`,
    };
  }
  if (cStructs.has(s)) {
    const layout = computeCStructLayout(s, cStructs, cache, visiting);
    return { size: layout.size, align: layout.align, llvmType: layout.llvmTypeName };
  }
  throw new Error(`Type '${typeName}' is not a valid C-ABI type`);
}

export function computeCStructLayout(
  name: string,
  cStructs: Map<string, StructDecl>,
  cache = new Map<string, CStructLayout>(),
  visiting = new Set<string>(),
): CStructLayout {
  const cached = cache.get(name);
  if (cached) return cached;
  if (visiting.has(name)) {
    throw new Error(`Recursive by-value struct(c) '${name}' has infinite size (use Ptr[${name}] instead)`);
  }
  const decl = cStructs.get(name);
  if (!decl || !decl.cLayout) {
    throw new Error(`Struct '${name}' is not declared with struct(c)`);
  }
  visiting.add(name);
  const packed = Boolean(decl.cLayout.packed);
  const explicitAlign = decl.cLayout.align;
  const fields: CFieldLayout[] = [];
  const llvmElems: string[] = [];
  let offset = 0;
  let naturalAlign = 1;
  let hasUnalignedField = false;

  for (const f of decl.fields) {
    const info = getCTypeInfo(f.typeName, cStructs, cache, visiting);
    const fieldAlign = packed ? 1 : info.align;
    const alignedOff = alignUp(offset, fieldAlign);
    if (alignedOff > offset) {
      llvmElems.push(`[${alignedOff - offset} x i8]`);
    }
    if (packed && info.align > 1 && alignedOff % info.align !== 0) {
      hasUnalignedField = true;
    }
    if (cStructs.has(f.typeName.trim())) {
      const sub = computeCStructLayout(f.typeName.trim(), cStructs, cache, visiting);
      if (sub.hasUnalignedField) hasUnalignedField = true;
    }
    const llvmFieldIdx = llvmElems.length;
    llvmElems.push(info.llvmType);
    fields.push({
      name: f.name,
      typeName: f.typeName.trim(),
      offset: alignedOff,
      size: info.size,
      align: fieldAlign,
      llvmType: info.llvmType,
      llvmFieldIdx,
    });
    offset = alignedOff + info.size;
    if (fieldAlign > naturalAlign) naturalAlign = fieldAlign;
  }

  const finalAlign = explicitAlign !== undefined ? Math.max(naturalAlign, explicitAlign) : naturalAlign;
  const finalSize = alignUp(offset, finalAlign);
  if (finalSize > offset) {
    llvmElems.push(`[${finalSize - offset} x i8]`);
  }
  visiting.delete(name);

  const llvmTypeName = `%CStruct_${name.replace(/[^A-Za-z0-9_]/g, "_")}`;
  // Always emit packed LLVM struct `<{ ... }>` with explicit `[N x i8]` padding fields so
  // byte offsets match C `sizeof`/`offsetof` identically across packed, aligned, and natural layouts.
  const llvmStructBody = `<{ ${llvmElems.join(", ")} }>`;
  const layout: CStructLayout = {
    name,
    packed,
    explicitAlign,
    size: finalSize,
    align: finalAlign,
    hasUnalignedField,
    fields,
    llvmTypeName,
    llvmStructBody,
  };
  cache.set(name, layout);
  return layout;
}

// ===================== Scalar Leaf Collector (SysV & ARM64 HFA) =====================

interface LeafField {
  offset: number;
  size: number;
  kind: "int" | "f32" | "f64";
}

function collectLeaves(
  typeName: string,
  baseOffset: number,
  cStructs: Map<string, StructDecl>,
  cache: Map<string, CStructLayout>,
  out: LeafField[],
): void {
  const s = typeName.trim();
  if (s === "f32") {
    out.push({ offset: baseOffset, size: 4, kind: "f32" });
    return;
  }
  if (s === "f64" || s === "float") {
    out.push({ offset: baseOffset, size: 8, kind: "f64" });
    return;
  }
  if (isCScalarType(s) || isCPointerType(s)) {
    const info = getCTypeInfo(s, cStructs, cache);
    out.push({ offset: baseOffset, size: info.size, kind: "int" });
    return;
  }
  const arr = parseCFixedArrayType(s);
  if (arr) {
    const elem = getCTypeInfo(arr.elemType, cStructs, cache);
    for (let i = 0; i < arr.count; i++) {
      collectLeaves(arr.elemType, baseOffset + i * elem.size, cStructs, cache, out);
    }
    return;
  }
  const layout = computeCStructLayout(s, cStructs, cache);
  for (const f of layout.fields) {
    collectLeaves(f.typeName, baseOffset + f.offset, cStructs, cache, out);
  }
}

function intChunkType(bytes: number): string {
  if (bytes <= 1) return "i8";
  if (bytes <= 2) return "i16";
  if (bytes <= 4) return "i32";
  return "i64";
}

type SysVClass = "NO_CLASS" | "SSE" | "INTEGER";

function mergeSysV(a: SysVClass, b: SysVClass): SysVClass {
  if (a === b) return a;
  if (a === "NO_CLASS") return b;
  if (b === "NO_CLASS") return a;
  if (a === "INTEGER" || b === "INTEGER") return "INTEGER";
  return "SSE";
}

function classifySysVStruct(
  layout: CStructLayout,
  cStructs: Map<string, StructDecl>,
  cache: Map<string, CStructLayout>,
): string[] | null {
  if (layout.size === 0 || layout.size > 16 || layout.hasUnalignedField) return null;
  const leaves: LeafField[] = [];
  collectLeaves(layout.name, 0, cStructs, cache, leaves);
  const numChunks = layout.size <= 8 ? 1 : 2;
  const classes: SysVClass[] = new Array<SysVClass>(numChunks).fill("NO_CLASS");
  const chunkLeaves: LeafField[][] = Array.from({ length: numChunks }, () => []);

  for (const lf of leaves) {
    const startChunk = Math.floor(lf.offset / 8);
    const endChunk = Math.floor((lf.offset + lf.size - 1) / 8);
    const cls: SysVClass = lf.kind === "int" ? "INTEGER" : "SSE";
    for (let c = startChunk; c <= endChunk && c < numChunks; c++) {
      classes[c] = mergeSysV(classes[c]!, cls);
      chunkLeaves[c]!.push(lf);
    }
  }

  const llvmRegs: string[] = [];
  for (let c = 0; c < numChunks; c++) {
    const cls = classes[c]!;
    if (cls === "NO_CLASS") continue;
    const rem = Math.min(8, layout.size - c * 8);
    if (cls === "INTEGER") {
      llvmRegs.push(intChunkType(rem));
    } else {
      const lfs = chunkLeaves[c]!;
      if (lfs.some((lf) => lf.kind === "f64")) {
        llvmRegs.push("double");
      } else if (rem <= 4 && lfs.length === 1 && lfs[0]!.offset === c * 8) {
        llvmRegs.push("float");
      } else {
        llvmRegs.push("<2 x float>");
      }
    }
  }
  return llvmRegs.length > 0 ? llvmRegs : null;
}

function detectArm64Hfa(
  layout: CStructLayout,
  cStructs: Map<string, StructDecl>,
  cache: Map<string, CStructLayout>,
): { elemLlvm: "float" | "double"; count: number } | null {
  if (layout.packed || layout.size === 0 || layout.size > 32) return null;
  const leaves: LeafField[] = [];
  collectLeaves(layout.name, 0, cStructs, cache, leaves);
  if (leaves.length < 1 || leaves.length > 4) return null;
  const firstKind = leaves[0]!.kind;
  if (firstKind !== "f32" && firstKind !== "f64") return null;
  const elemSize = firstKind === "f32" ? 4 : 8;
  if (layout.size !== leaves.length * elemSize) return null;
  for (let i = 0; i < leaves.length; i++) {
    if (leaves[i]!.kind !== firstKind || leaves[i]!.offset !== i * elemSize) return null;
  }
  return { elemLlvm: firstKind === "f32" ? "float" : "double", count: leaves.length };
}

export function scalarCParamLlvmType(typeName: string): string {
  const s = typeName.trim();
  if (s === "bool") return "i1";
  if (isCPointerType(s)) return "ptr";
  const info = C_SCALAR_MAP[s];
  if (!info) throw new Error(`Not a scalar C type: '${typeName}'`);
  return info.llvmType;
}

export function lowerCParam(
  typeName: string,
  cStructs: Map<string, StructDecl>,
  arch: CAbiArch,
  cache = new Map<string, CStructLayout>(),
): CParamLowering {
  const s = typeName.trim();
  if (isCScalarType(s) || isCPointerType(s)) {
    return { kind: "direct", llvmTypes: [scalarCParamLlvmType(s)] };
  }
  const layout = computeCStructLayout(s, cStructs, cache);
  if (arch === "x86_64") {
    const regs = classifySysVStruct(layout, cStructs, cache);
    if (regs) {
      return { kind: "direct", llvmTypes: regs, isStructCoerce: true, structSize: layout.size, structAlign: layout.align };
    }
    return { kind: "byval", llvmStructType: layout.llvmTypeName, align: Math.max(8, layout.align), size: layout.size };
  }
  // ARM64 AAPCS64
  const hfa = detectArm64Hfa(layout, cStructs, cache);
  if (hfa) {
    const ty = hfa.count === 1 ? hfa.elemLlvm : `[${hfa.count} x ${hfa.elemLlvm}]`;
    return { kind: "direct", llvmTypes: [ty], isStructCoerce: true, structSize: layout.size, structAlign: layout.align };
  }
  if (layout.size <= 16) {
    const ty = layout.size <= 8 ? intChunkType(layout.size) : "[2 x i64]";
    return { kind: "direct", llvmTypes: [ty], isStructCoerce: true, structSize: layout.size, structAlign: layout.align };
  }
  return { kind: "indirect", llvmStructType: layout.llvmTypeName, align: layout.align, size: layout.size };
}

export function lowerCReturn(
  returnType: string | undefined,
  cStructs: Map<string, StructDecl>,
  arch: CAbiArch,
  cache = new Map<string, CStructLayout>(),
): CReturnLowering {
  if (!returnType || returnType.trim() === "void") return { kind: "void" };
  const s = returnType.trim();
  if (isCScalarType(s) || isCPointerType(s)) {
    return { kind: "direct", llvmType: scalarCParamLlvmType(s) };
  }
  const layout = computeCStructLayout(s, cStructs, cache);
  if (arch === "x86_64") {
    const regs = classifySysVStruct(layout, cStructs, cache);
    if (regs) {
      const llvmType = regs.length === 1 ? regs[0]! : `{ ${regs.join(", ")} }`;
      return { kind: "direct", llvmType, isStructCoerce: true, structSize: layout.size, structAlign: layout.align };
    }
    return { kind: "sret", llvmStructType: layout.llvmTypeName, align: layout.align, size: layout.size };
  }
  // ARM64 AAPCS64
  const hfa = detectArm64Hfa(layout, cStructs, cache);
  if (hfa) {
    const llvmType = hfa.count === 1 ? hfa.elemLlvm : `[${hfa.count} x ${hfa.elemLlvm}]`;
    return { kind: "direct", llvmType, isStructCoerce: true, structSize: layout.size, structAlign: layout.align };
  }
  if (layout.size <= 16) {
    const llvmType = layout.size <= 8 ? intChunkType(layout.size) : "[2 x i64]";
    return { kind: "direct", llvmType, isStructCoerce: true, structSize: layout.size, structAlign: layout.align };
  }
  return { kind: "sret", llvmStructType: layout.llvmTypeName, align: layout.align, size: layout.size };
}
