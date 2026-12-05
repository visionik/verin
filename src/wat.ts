/**
 * Zero-dependency WebAssembly Text (WAT) Assembler, Static Tier-1/Tier-2 Validator,
 * WASM Binary Emitter, and WAT -> LLVM IR Translator for StateScript inline `wasm { ... }`
 * and `unsafe wasm { ... }` blocks.
 */

export type WatValType = "i32" | "i64" | "f32" | "f64" | "v128";

export interface WatLocalDecl {
  name: string;
  type: WatValType;
}

export interface WatInstr {
  op: string;
  imm?: string;
  imm2?: string;
  label?: string;
  resultType?: WatValType;
}

export interface ParsedWatBlock {
  locals: WatLocalDecl[];
  instrs: WatInstr[];
  referencedBindings: Set<string>; // e.g. "$a", "$buf.ptr", "$buf.len"
  usesMemory: boolean;
  usesUnsafeOps: string[];
}

export interface WatValidationError {
  message: string;
}

const VAL_TYPE_MAP: Record<WatValType, number> = {
  i32: 0x7f,
  i64: 0x7e,
  f32: 0x7d,
  f64: 0x7c,
  v128: 0x7b,
};

const TIER1_FORBIDDEN_OPS = new Set([
  "i32.load", "i32.load8_s", "i32.load8_u", "i32.load16_s", "i32.load16_u",
  "i64.load", "i64.load32_u", "i64.load32_s",
  "f32.load", "f64.load", "v128.load",
  "i32.store", "i32.store8", "i32.store16", "i64.store", "f32.store", "f64.store", "v128.store",
  "memory.grow", "memory.size", "memory.copy", "memory.fill",
  "call", "call_indirect", "global.set", "global.get", "unreachable",
]);

const MEMORY_OPS = new Set([
  "i32.load", "i32.load8_s", "i32.load8_u", "i32.load16_s", "i32.load16_u",
  "i64.load", "i64.load32_u", "i64.load32_s",
  "f32.load", "f64.load", "v128.load",
  "i32.store", "i32.store8", "i32.store16", "i64.store", "f32.store", "f64.store", "v128.store",
  "memory.grow", "memory.size", "memory.copy", "memory.fill",
]);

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
  let more = true;
  while (more) {
    let b = v & 0x7f;
    v >>= 7;
    if ((v === 0 && (b & 0x40) === 0) || (v === -1 && (b & 0x40) !== 0)) more = false;
    else b |= 0x80;
    out.push(b);
  }
  return out;
}

function sleb64(value: bigint): number[] {
  const out: number[] = [];
  let v = value;
  let more = true;
  while (more) {
    let b = Number(v & 0x7fn);
    v >>= 7n;
    if ((v === 0n && (b & 0x40) === 0) || (v === -1n && (b & 0x40) !== 0)) more = false;
    else b |= 0x80;
    out.push(b);
  }
  return out;
}

function f64Bytes(val: number): number[] {
  const buf = new ArrayBuffer(8);
  new DataView(buf).setFloat64(0, val, true);
  return Array.from(new Uint8Array(buf));
}

function f32Bytes(val: number): number[] {
  const buf = new ArrayBuffer(4);
  new DataView(buf).setFloat32(0, val, true);
  return Array.from(new Uint8Array(buf));
}

interface WatToken {
  kind: "(" | ")" | "atom";
  value: string;
}

function tokenizeWat(src: string): WatToken[] {
  const toks: WatToken[] = [];
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") { i++; continue; }
    // Line comment `;; ...` or `// ...`
    if ((ch === ";" && src[i + 1] === ";") || (ch === "/" && src[i + 1] === "/")) {
      while (i < src.length && src[i] !== "\n") i++;
      continue;
    }
    // Block comment `(; ... ;)`
    if (ch === "(" && src[i + 1] === ";") {
      i += 2;
      let depth = 1;
      while (i < src.length && depth > 0) {
        if (src[i] === "(" && src[i + 1] === ";") { depth++; i += 2; }
        else if (src[i] === ";" && src[i + 1] === ")") { depth--; i += 2; }
        else i++;
      }
      continue;
    }
    if (ch === "(" || ch === ")") {
      toks.push({ kind: ch, value: ch });
      i++;
      continue;
    }
    let start = i;
    while (i < src.length && !/[\s()\;]/.test(src[i]) && !(src[i] === "/" && src[i + 1] === "/")) i++;
    if (i > start) toks.push({ kind: "atom", value: src.slice(start, i) });
    else i++;
  }
  return toks;
}

type SNode = { kind: "list"; items: SNode[] } | { kind: "atom"; value: string };

function parseSExprs(toks: WatToken[]): SNode[] {
  let pos = 0;
  const parseOne = (): SNode => {
    const t = toks[pos++];
    if (t.kind === "(") {
      const items: SNode[] = [];
      while (pos < toks.length && toks[pos].kind !== ")") {
        items.push(parseOne());
      }
      if (pos >= toks.length) throw new Error("WAT syntax error: unclosed '('");
      pos++; // ')'
      return { kind: "list", items };
    }
    if (t.kind === ")") throw new Error("WAT syntax error: unexpected ')'");
    return { kind: "atom", value: t.value };
  };
  const out: SNode[] = [];
  while (pos < toks.length) out.push(parseOne());
  return out;
}

function isValType(s: string): s is WatValType {
  return s === "i32" || s === "i64" || s === "f32" || s === "f64" || s === "v128";
}

function parseWatNum(s: string): number {
  const clean = s.replace(/_/g, "");
  if (clean.startsWith("0x") || clean.startsWith("0X") || clean.startsWith("-0x")) return parseInt(clean, 16);
  return Number(clean);
}

/**
 * Parses a WAT body (supporting both flat instructions and S-expression folded forms),
 * validates Tier 1 (safe) vs Tier 2 (unsafe) rules, and extracts declared locals & bindings.
 */
export function parseAndValidateWat(rawWat: string, isUnsafe: boolean): { parsed?: ParsedWatBlock; errors: WatValidationError[] } {
  const errors: WatValidationError[] = [];
  let nodes: SNode[];
  try {
    nodes = parseSExprs(tokenizeWat(rawWat));
  } catch (e) {
    return { errors: [{ message: e instanceof Error ? e.message : String(e) }] };
  }

  const locals: WatLocalDecl[] = [];
  const localNames = new Set<string>();
  const instrs: WatInstr[] = [];
  const referencedBindings = new Set<string>();
  let usesMemory = false;
  const usesUnsafeOps: string[] = [];

  const recordOp = (op: string) => {
    if (MEMORY_OPS.has(op)) usesMemory = true;
    if (TIER1_FORBIDDEN_OPS.has(op)) {
      usesUnsafeOps.push(op);
      if (!isUnsafe) {
        errors.push({
          message: `Inline 'wasm { ... }' cannot use '${op}'; use 'unsafe wasm { ... }' with 'use unsafe.wasm'`,
        });
      }
    }
  };

  const emitFlat = (list: SNode[], startIdx = 0) => {
    let idx = startIdx;
    while (idx < list.length) {
      const node = list[idx++];
      if (node.kind === "list") {
        if (node.items.length === 0) continue;
        const head = node.items[0];
        if (head.kind !== "atom") {
          errors.push({ message: "WAT syntax error: expected opcode at start of S-expression" });
          continue;
        }
        const op = head.value;
        if (op === "local") {
          if (node.items.length === 3 && node.items[1].kind === "atom" && node.items[2].kind === "atom" && isValType(node.items[2].value)) {
            locals.push({ name: node.items[1].value, type: node.items[2].value });
            localNames.add(node.items[1].value);
          } else {
            errors.push({ message: "WAT syntax error: expected (local $name <type>)" });
          }
          continue;
        }
        if (op === "block" || op === "loop") {
          let ci = 1;
          let label: string | undefined;
          let resultType: WatValType | undefined;
          if (ci < node.items.length && node.items[ci].kind === "atom" && node.items[ci].value.startsWith("$")) {
            label = (node.items[ci++] as { kind: "atom"; value: string }).value;
          }
          if (
            ci < node.items.length &&
            node.items[ci].kind === "list" &&
            node.items[ci].items.length === 2 &&
            node.items[ci].items[0].kind === "atom" &&
            (node.items[ci].items[0] as { kind: "atom"; value: string }).value === "result" &&
            node.items[ci].items[1].kind === "atom" &&
            isValType((node.items[ci].items[1] as { kind: "atom"; value: string }).value)
          ) {
            resultType = (node.items[ci++].items[1] as { kind: "atom"; value: string }).value as WatValType;
          }
          instrs.push({ op, label, resultType });
          emitFlat(node.items, ci);
          instrs.push({ op: "end" });
          continue;
        }
        if (op === "if") {
          let ci = 1;
          let label: string | undefined;
          let resultType: WatValType | undefined;
          if (ci < node.items.length && node.items[ci].kind === "atom" && node.items[ci].value.startsWith("$")) {
            label = (node.items[ci++] as { kind: "atom"; value: string }).value;
          }
          if (
            ci < node.items.length &&
            node.items[ci].kind === "list" &&
            node.items[ci].items.length === 2 &&
            node.items[ci].items[0].kind === "atom" &&
            (node.items[ci].items[0] as { kind: "atom"; value: string }).value === "result" &&
            node.items[ci].items[1].kind === "atom" &&
            isValType((node.items[ci].items[1] as { kind: "atom"; value: string }).value)
          ) {
            resultType = (node.items[ci++].items[1] as { kind: "atom"; value: string }).value as WatValType;
          }
          // Any leading non-(then)/(else) S-exprs are condition operands
          let thenNode: SNode | null = null;
          let elseNode: SNode | null = null;
          while (ci < node.items.length) {
            const sub = node.items[ci++];
            if (sub.kind === "list" && sub.items[0]?.kind === "atom" && sub.items[0].value === "then") {
              thenNode = sub;
            } else if (sub.kind === "list" && sub.items[0]?.kind === "atom" && sub.items[0].value === "else") {
              elseNode = sub;
            } else {
              emitFlat([sub], 0);
            }
          }
          instrs.push({ op: "if", label, resultType });
          if (thenNode && thenNode.kind === "list") emitFlat(thenNode.items, 1);
          if (elseNode && elseNode.kind === "list") {
            instrs.push({ op: "else" });
            emitFlat(elseNode.items, 1);
          }
          instrs.push({ op: "end" });
          continue;
        }
        // Folded instruction: `(op imm? operand1 operand2 ...)` -> emit operands first, then op!
        const imms: string[] = [];
        const operands: SNode[] = [];
        for (let k = 1; k < node.items.length; k++) {
          const it = node.items[k];
          if (it.kind === "atom") imms.push(it.value);
          else operands.push(it);
        }
        if (operands.length > 0) emitFlat(operands, 0);
        recordOp(op);
        if ((op === "local.get" || op === "local.set" || op === "local.tee") && imms[0]?.startsWith("$") && !localNames.has(imms[0])) {
          referencedBindings.add(imms[0]);
        }
        instrs.push({ op, imm: imms[0], imm2: imms[1] });
        continue;
      }

      // Flat atom opcode
      const op = node.value;
      if (op === "block" || op === "loop" || op === "if") {
        let label: string | undefined;
        let resultType: WatValType | undefined;
        if (idx < list.length && list[idx].kind === "atom" && (list[idx] as { kind: "atom"; value: string }).value.startsWith("$")) {
          label = (list[idx++] as { kind: "atom"; value: string }).value;
        }
        if (
          idx < list.length &&
          list[idx].kind === "list" &&
          (list[idx] as { kind: "list"; items: SNode[] }).items.length === 2 &&
          (list[idx] as { kind: "list"; items: SNode[] }).items[0].kind === "atom" &&
          ((list[idx] as { kind: "list"; items: SNode[] }).items[0] as { kind: "atom"; value: string }).value === "result"
        ) {
          const rt = ((list[idx++] as { kind: "list"; items: SNode[] }).items[1] as { kind: "atom"; value: string }).value;
          if (isValType(rt)) resultType = rt;
        }
        instrs.push({ op, label, resultType });
        continue;
      }
      if (op === "else" || op === "end" || op === "return" || op === "nop" || op === "drop" || op === "select") {
        instrs.push({ op });
        continue;
      }
      recordOp(op);
      // Ops with 1 immediate argument
      if (
        op === "local.get" || op === "local.set" || op === "local.tee" ||
        op === "br" || op === "br_if" ||
        op === "i32.const" || op === "i64.const" || op === "f32.const" || op === "f64.const" ||
        op === "i8x16.extract_lane_u" || op === "i8x16.extract_lane_s" || op === "i8x16.replace_lane" ||
        op === "i32x4.extract_lane" || op === "i32x4.replace_lane" ||
        op === "f64x2.extract_lane" || op === "f64x2.replace_lane"
      ) {
        const next = list[idx++];
        if (!next || next.kind !== "atom") {
          errors.push({ message: `WAT syntax error: '${op}' expects an immediate argument` });
          continue;
        }
        if ((op === "local.get" || op === "local.set" || op === "local.tee") && next.value.startsWith("$") && !localNames.has(next.value)) {
          referencedBindings.add(next.value);
        }
        instrs.push({ op, imm: next.value });
        continue;
      }
      // Memory loads/stores with optional `offset=N` / `align=N`
      if (op.includes(".load") || op.includes(".store")) {
        let imm: string | undefined;
        let imm2: string | undefined;
        while (idx < list.length && list[idx].kind === "atom") {
          const v = (list[idx] as { kind: "atom"; value: string }).value;
          if (v.startsWith("offset=")) { imm = v.slice(7); idx++; }
          else if (v.startsWith("align=")) { imm2 = v.slice(6); idx++; }
          else break;
        }
        instrs.push({ op, imm, imm2 });
        continue;
      }
      instrs.push({ op });
    }
  };

  emitFlat(nodes, 0);
  return {
    parsed: errors.length === 0 ? { locals, instrs, referencedBindings, usesMemory, usesUnsafeOps } : undefined,
    errors,
  };
}

// === Binary WASM Opcode Tables ===

const SIMPLE_WASM_OPS: Record<string, number[]> = {
  nop: [0x01],
  drop: [0x1a],
  select: [0x1b],
  return: [0x0f],
  else: [0x05],
  end: [0x0b],
  "i32.eqz": [0x45], "i32.eq": [0x46], "i32.ne": [0x47],
  "i32.lt_s": [0x48], "i32.lt_u": [0x49], "i32.gt_s": [0x4a], "i32.gt_u": [0x4b],
  "i32.le_s": [0x4c], "i32.le_u": [0x4d], "i32.ge_s": [0x4e], "i32.ge_u": [0x4f],
  "i64.eqz": [0x50], "i64.eq": [0x51], "i64.ne": [0x52],
  "i64.lt_s": [0x53], "i64.lt_u": [0x54], "i64.gt_s": [0x55], "i64.gt_u": [0x56],
  "i64.le_s": [0x57], "i64.le_u": [0x58], "i64.ge_s": [0x59], "i64.ge_u": [0x5a],
  "f64.eq": [0x61], "f64.ne": [0x62], "f64.lt": [0x63], "f64.gt": [0x64], "f64.le": [0x65], "f64.ge": [0x66],
  "i32.clz": [0x67], "i32.ctz": [0x68], "i32.popcnt": [0x69],
  "i32.add": [0x6a], "i32.sub": [0x6b], "i32.mul": [0x6c],
  "i32.div_s": [0x6d], "i32.div_u": [0x6e], "i32.rem_s": [0x6f], "i32.rem_u": [0x70],
  "i32.and": [0x71], "i32.or": [0x72], "i32.xor": [0x73],
  "i32.shl": [0x74], "i32.shr_s": [0x75], "i32.shr_u": [0x76], "i32.rotl": [0x77], "i32.rotr": [0x78],
  "i64.clz": [0x79], "i64.ctz": [0x7a], "i64.popcnt": [0x7b],
  "i64.add": [0x7c], "i64.sub": [0x7d], "i64.mul": [0x7e],
  "i64.div_s": [0x7f], "i64.div_u": [0x80], "i64.rem_s": [0x81], "i64.rem_u": [0x82],
  "i64.and": [0x83], "i64.or": [0x84], "i64.xor": [0x85],
  "i64.shl": [0x86], "i64.shr_s": [0x87], "i64.shr_u": [0x88], "i64.rotl": [0x89], "i64.rotr": [0x8a],
  "f64.abs": [0x99], "f64.neg": [0x9a], "f64.ceil": [0x9b], "f64.floor": [0x9c], "f64.trunc": [0x9d],
  "f64.sqrt": [0x9f], "f64.add": [0xa0], "f64.sub": [0xa1], "f64.mul": [0xa2], "f64.div": [0xa3],
  "f64.min": [0xa4], "f64.max": [0xa5],
  "i32.wrap_i64": [0xa7], "i32.trunc_f64_s": [0xaa], "i32.trunc_f64_u": [0xab],
  "i64.extend_i32_s": [0xac], "i64.extend_i32_u": [0xad],
  "f64.convert_i32_s": [0xb7], "f64.convert_i32_u": [0xb8],
  "f64.convert_i64_s": [0xb9], "f64.convert_i64_u": [0xba],
  // Memory bulk ops
  "memory.copy": [0xfc, 0x0a, 0x00, 0x00],
  "memory.fill": [0xfc, 0x0b, 0x00],
  // SIMD 128-bit (`0xfd` prefix + LEB128 sub-opcode)
  "i8x16.swizzle": [0xfd, 0x0e],
  "i8x16.splat": [0xfd, 0x0f],
  "i16x8.splat": [0xfd, 0x10],
  "i32x4.splat": [0xfd, 0x11],
  "i64x2.splat": [0xfd, 0x12],
  "f32x4.splat": [0xfd, 0x13],
  "f64x2.splat": [0xfd, 0x14],
  "i8x16.eq": [0xfd, 0x23], "i8x16.ne": [0xfd, 0x24],
  "i8x16.lt_s": [0xfd, 0x25], "i8x16.lt_u": [0xfd, 0x26],
  "i8x16.gt_s": [0xfd, 0x27], "i8x16.gt_u": [0xfd, 0x28],
  "i8x16.le_s": [0xfd, 0x29], "i8x16.le_u": [0xfd, 0x2a],
  "i8x16.ge_s": [0xfd, 0x2b], "i8x16.ge_u": [0xfd, 0x2c],
  "i32x4.eq": [0xfd, 0x37], "i32x4.ne": [0xfd, 0x38],
  "v128.not": [0xfd, 0x4d], "v128.and": [0xfd, 0x4e], "v128.andnot": [0xfd, 0x4f],
  "v128.or": [0xfd, 0x50], "v128.xor": [0xfd, 0x51], "v128.bitselect": [0xfd, 0x52],
  "v128.any_true": [0xfd, 0x53],
  "i8x16.all_true": [0xfd, 0x63],
  "i8x16.bitmask": [0xfd, 0x64],
  "i8x16.shl": [0xfd, 0x6b], "i8x16.shr_u": [0xfd, 0x6d],
  "i8x16.add": [0xfd, 0x6e], "i8x16.sub": [0xfd, 0x71],
  "i8x16.min_u": [0xfd, 0x77], "i8x16.max_u": [0xfd, 0x79],
  "i16x8.shl": [0xfd, ...uleb(0x8b)], "i16x8.shr_u": [0xfd, ...uleb(0x8d)],
  "i16x8.add": [0xfd, ...uleb(0x8e)], "i16x8.sub": [0xfd, ...uleb(0x91)], "i16x8.mul": [0xfd, ...uleb(0x95)],
  "i32x4.dot_i16x8_s": [0xfd, ...uleb(0xba)],
  "i32x4.bitmask": [0xfd, ...uleb(0xa4)],
  "i32x4.shl": [0xfd, ...uleb(0xab)], "i32x4.shr_u": [0xfd, ...uleb(0xad)],
  "i32x4.add": [0xfd, ...uleb(0xae)], "i32x4.sub": [0xfd, ...uleb(0xb1)], "i32x4.mul": [0xfd, ...uleb(0xb5)],
  "i32x4.min_s": [0xfd, ...uleb(0xb6)], "i32x4.min_u": [0xfd, ...uleb(0xb7)],
  "i32x4.max_s": [0xfd, ...uleb(0xb8)], "i32x4.max_u": [0xfd, ...uleb(0xb9)],
  "f64x2.add": [0xfd, ...uleb(0xf0)], "f64x2.sub": [0xfd, ...uleb(0xf1)],
  "f64x2.mul": [0xfd, ...uleb(0xf2)], "f64x2.div": [0xfd, ...uleb(0xf3)],
  "f64x2.min": [0xfd, ...uleb(0xf4)], "f64x2.max": [0xfd, ...uleb(0xf5)],
};

const MEM_WASM_OPS: Record<string, { prefix: number[]; defaultAlign: number }> = {
  "i32.load": { prefix: [0x28], defaultAlign: 2 },
  "i64.load": { prefix: [0x29], defaultAlign: 3 },
  "f32.load": { prefix: [0x2a], defaultAlign: 2 },
  "f64.load": { prefix: [0x2b], defaultAlign: 3 },
  "i32.load8_s": { prefix: [0x2c], defaultAlign: 0 },
  "i32.load8_u": { prefix: [0x2d], defaultAlign: 0 },
  "i32.load16_s": { prefix: [0x2e], defaultAlign: 1 },
  "i32.load16_u": { prefix: [0x2f], defaultAlign: 1 },
  "i32.store": { prefix: [0x36], defaultAlign: 2 },
  "i64.store": { prefix: [0x37], defaultAlign: 3 },
  "f32.store": { prefix: [0x38], defaultAlign: 2 },
  "f64.store": { prefix: [0x39], defaultAlign: 3 },
  "i32.store8": { prefix: [0x3a], defaultAlign: 0 },
  "i32.store16": { prefix: [0x3b], defaultAlign: 1 },
  "v128.load": { prefix: [0xfd, 0x00], defaultAlign: 0 },
  "v128.store": { prefix: [0xfd, 0x0b], defaultAlign: 0 },
};

const LANE_WASM_OPS: Record<string, number[]> = {
  "i8x16.extract_lane_s": [0xfd, 0x15],
  "i8x16.extract_lane_u": [0xfd, 0x16],
  "i8x16.replace_lane": [0xfd, 0x17],
  "i32x4.extract_lane": [0xfd, 0x1b],
  "i32x4.replace_lane": [0xfd, 0x1c],
  "f64x2.extract_lane": [0xfd, 0x21],
  "f64x2.replace_lane": [0xfd, 0x22],
};

export interface WasmEmitWatHost {
  allocLocalOfType(valTypeByte: number): number;
  emit(...bytes: number[]): void;
  emitLoopFuelCheck(): void;
  resolveBindingLocal(name: string): { slot: number; type: WatValType } | null;
  resultMode: "f64" | "i32" | "i64" | "val";
  convertReturnValue?: (watReturnType: WatValType) => void;
}

/**
 * Emits a parsed WAT block directly into a WASM function builder.
 * `return` inside the WAT block converts the top-of-stack value to the enclosing
 * StateScript function's return ABI via `host.convertReturnValue`!
 */
export function emitWatToWasm(
  parsed: ParsedWatBlock,
  host: WasmEmitWatHost,
  expectedWatResult: WatValType = "i32",
): void {
  const localMap = new Map<string, number>();
  for (const decl of parsed.locals) {
    const slot = host.allocLocalOfType(VAL_TYPE_MAP[decl.type]);
    localMap.set(decl.name, slot);
  }
  // Bind external `$param`, `$buf.ptr`, `$buf.len`
  for (const ref of parsed.referencedBindings) {
    if (localMap.has(ref)) continue;
    const resolved = host.resolveBindingLocal(ref);
    if (!resolved) throw new Error(`Inline WAT references unknown binding '${ref}'`);
    localMap.set(ref, resolved.slot);
  }

  // Wrap entire block in a synthetic `block (result <expectedWatResult>)` so internal `return`
  // branches cleanly out to the block exit where the caller converts i32 -> f64/boxed!
  const labelStack: Array<string | undefined> = ["__wat_exit"];
  host.emit(0x02, VAL_TYPE_MAP[expectedWatResult]); // OP_BLOCK (result T)

  const resolveLabelDepth = (lbl: string): number => {
    if (/^\d+$/.test(lbl)) return Number(lbl);
    for (let i = labelStack.length - 1; i >= 0; i--) {
      if (labelStack[i] === lbl) return labelStack.length - 1 - i;
    }
    throw new Error(`Inline WAT references unknown label '${lbl}'`);
  };

  for (const ins of parsed.instrs) {
    const op = ins.op;
    if (op === "block" || op === "loop" || op === "if") {
      const code = op === "block" ? 0x02 : op === "loop" ? 0x03 : 0x04;
      const bt = ins.resultType ? VAL_TYPE_MAP[ins.resultType] : 0x40;
      host.emit(code, bt);
      labelStack.push(ins.label);
      if (op === "loop") host.emitLoopFuelCheck();
      continue;
    }
    if (op === "else") {
      host.emit(0x05);
      continue;
    }
    if (op === "end") {
      host.emit(0x0b);
      labelStack.pop();
      continue;
    }
    if (op === "return") {
      // Branch directly to our outer `__wat_exit` block (leaving the result on the stack!)
      host.emit(0x0c, ...uleb(labelStack.length - 1));
      continue;
    }
    if (op === "br" || op === "br_if") {
      const depth = resolveLabelDepth(ins.imm ?? "0");
      host.emit(op === "br" ? 0x0c : 0x0d, ...uleb(depth));
      continue;
    }
    if (op === "local.get" || op === "local.set" || op === "local.tee") {
      const slot = localMap.get(ins.imm!);
      if (slot === undefined) throw new Error(`Inline WAT unknown local '${ins.imm}'`);
      const code = op === "local.get" ? 0x20 : op === "local.set" ? 0x21 : 0x22;
      host.emit(code, ...uleb(slot));
      continue;
    }
    if (op === "i32.const") {
      host.emit(0x41, ...sleb32(parseWatNum(ins.imm!)));
      continue;
    }
    if (op === "i64.const") {
      const clean = ins.imm!.replace(/_/g, "");
      host.emit(0x42, ...sleb64(BigInt(clean)));
      continue;
    }
    if (op === "f32.const") {
      host.emit(0x43, ...f32Bytes(parseWatNum(ins.imm!)));
      continue;
    }
    if (op === "f64.const") {
      host.emit(0x44, ...f64Bytes(parseWatNum(ins.imm!)));
      continue;
    }
    const mem = MEM_WASM_OPS[op];
    if (mem) {
      const off = ins.imm ? parseWatNum(ins.imm) : 0;
      const alignLog2 = ins.imm2 ? Math.round(Math.log2(Math.max(1, parseWatNum(ins.imm2)))) : mem.defaultAlign;
      host.emit(...mem.prefix, ...uleb(alignLog2), ...uleb(off));
      continue;
    }
    const lane = LANE_WASM_OPS[op];
    if (lane) {
      host.emit(...lane, parseWatNum(ins.imm!) & 0xff);
      continue;
    }
    const simple = SIMPLE_WASM_OPS[op];
    if (simple) {
      host.emit(...simple);
      continue;
    }
    throw new Error(`Unsupported WAT instruction '${op}'`);
  }

  host.emit(0x0b); // end __wat_exit block
}

// === WAT -> LLVM IR Translator (Tier 1 + Base-Relative Tier 2 SIMD!) ===

export interface LlvmWatHost {
  fresh(prefix?: string): string;
  freshLabel(prefix?: string): string;
  allocaSlot(irType: string, prefix: string): string;
  emit(line: string): void;
  emitTerm(line: string): void;
  label(name: string): void;
  isTerminated(): boolean;
  resolveBinding(name: string): { ptr: string; irType: "i32" | "i64" | "double" | "ptr" } | null;
}

interface LlvmStackVal {
  reg: string;
  ty: "i32" | "i64" | "double" | "v128" | "ptr";
}

function watTypeToLlvm(t: WatValType): "i32" | "i64" | "double" | "v128" {
  if (t === "i64") return "i64";
  if (t === "f64" || t === "f32") return "double";
  if (t === "v128") return "v128";
  return "i32";
}

function llvmTyStr(ty: LlvmStackVal["ty"]): string {
  return ty === "v128" ? "<16 x i8>" : ty;
}

/**
 * Translates a parsed WAT block (Tier 1 pure ALU/SIMD or base-relative Tier 2 with `$buf.ptr`)
 * directly into LLVM IR (lowering WASM `v128` to native `<16 x i8>` / `<4 x i32>` / `<2 x double>`
 * so Clang emits SSE2/AVX2/NEON instructions!).
 */
export function emitWatToLlvm(
  parsed: ParsedWatBlock,
  host: LlvmWatHost,
  expectedRet: "i32" | "i64" | "double" = "i32",
): { reg: string; ty: "i32" | "i64" | "double" } {
  const localSlots = new Map<string, { ptr: string; ty: LlvmStackVal["ty"] }>();
  for (const decl of parsed.locals) {
    const ty = watTypeToLlvm(decl.type);
    const slot = host.allocaSlot(llvmTyStr(ty), `wl_${decl.name.slice(1)}_`);
    const z = ty === "double" ? "0.0" : ty === "v128" ? "zeroinitializer" : "0";
    host.emit(`store ${llvmTyStr(ty)} ${z}, ptr ${slot}, align ${ty === "v128" ? 16 : 8}`);
    localSlots.set(decl.name, { ptr: slot, ty });
  }
  for (const ref of parsed.referencedBindings) {
    if (localSlots.has(ref)) continue;
    const b = host.resolveBinding(ref);
    if (!b) throw new Error(`Inline WAT (LLVM) references unknown binding '${ref}'`);
    localSlots.set(ref, { ptr: b.ptr, ty: b.irType });
  }

  const exitSlot = host.allocaSlot(expectedRet, "wat_ret_");
  host.emit(`store ${expectedRet} ${expectedRet === "double" ? "0.0" : "0"}, ptr ${exitSlot}, align 8`);
  const exitLabel = host.freshLabel("wat_exit");

  interface Frame {
    kind: "block" | "loop" | "if";
    label?: string;
    targetLabel: string; // where `br` jumps (head for loop, end for block/if)
    endLabel: string;
    elseLabel?: string;
    hasElse?: boolean;
    stackDepth: number;
  }
  const frames: Frame[] = [];
  const stack: LlvmStackVal[] = [];

  const pop = (): LlvmStackVal => {
    const v = stack.pop();
    if (!v) throw new Error("WAT->LLVM stack underflow");
    return v;
  };
  const push = (reg: string, ty: LlvmStackVal["ty"]) => stack.push({ reg, ty });

  const resolveBr = (lbl: string): Frame => {
    if (/^\d+$/.test(lbl)) {
      const idx = frames.length - 1 - Number(lbl);
      if (idx < 0) throw new Error(`WAT->LLVM br depth out of range: ${lbl}`);
      return frames[idx];
    }
    for (let i = frames.length - 1; i >= 0; i--) {
      if (frames[i].label === lbl) return frames[i];
    }
    throw new Error(`WAT->LLVM unknown label '${lbl}'`);
  };

  const castVec = (v: LlvmStackVal, toVec: string): string => {
    if (toVec === "<16 x i8>") return v.reg;
    const r = host.fresh("vc");
    host.emit(`${r} = bitcast <16 x i8> ${v.reg} to ${toVec}`);
    return r;
  };
  const backToI8x16 = (reg: string, fromVec: string): string => {
    if (fromVec === "<16 x i8>") return reg;
    const r = host.fresh("vb");
    host.emit(`${r} = bitcast ${fromVec} ${reg} to <16 x i8>`);
    return r;
  };
  const coerceExitVal = (v: LlvmStackVal): string => {
    if (v.ty === expectedRet) return v.reg;
    const r = host.fresh("wret");
    if (v.ty === "ptr" && (expectedRet === "i32" || expectedRet === "i64")) {
      host.emit(`${r} = ptrtoint ptr ${v.reg} to ${expectedRet}`);
      return r;
    }
    if (v.ty === "i64" && expectedRet === "i32") {
      host.emit(`${r} = trunc i64 ${v.reg} to i32`);
      return r;
    }
    if (v.ty === "i32" && expectedRet === "i64") {
      host.emit(`${r} = sext i32 ${v.reg} to i64`);
      return r;
    }
    if ((v.ty === "i32" || v.ty === "i64") && expectedRet === "double") {
      host.emit(`${r} = sitofp ${v.ty} ${v.reg} to double`);
      return r;
    }
    return v.reg;
  };

  for (const ins of parsed.instrs) {
    const op = ins.op;

    if (op === "else") {
      const f = frames[frames.length - 1];
      if (!host.isTerminated()) host.emitTerm(`br label %${f.endLabel}`);
      f.hasElse = true;
      host.label(f.elseLabel!);
      stack.length = f.stackDepth;
      continue;
    }
    if (op === "end") {
      const f = frames.pop()!;
      if (!host.isTerminated()) host.emitTerm(`br label %${f.endLabel}`);
      if (f.kind === "if" && !f.hasElse && f.elseLabel) {
        host.label(f.elseLabel);
        host.emitTerm(`br label %${f.endLabel}`);
      }
      host.label(f.endLabel);
      stack.length = f.stackDepth;
      continue;
    }

    if (host.isTerminated()) {
      // Maintain control frame balance even in unreachable tail after `br`/`return`
      if (op === "block" || op === "loop" || op === "if") {
        const endL = host.freshLabel("wu_end");
        frames.push({ kind: op, label: ins.label, targetLabel: endL, endLabel: endL, elseLabel: op === "if" ? host.freshLabel("wu_else") : undefined, stackDepth: stack.length });
      }
      continue;
    }

    if (op === "block") {
      const endL = host.freshLabel("wb_end");
      frames.push({ kind: "block", label: ins.label, targetLabel: endL, endLabel: endL, stackDepth: stack.length });
      continue;
    }
    if (op === "loop") {
      const headL = host.freshLabel("wl_head");
      const endL = host.freshLabel("wl_end");
      host.emitTerm(`br label %${headL}`);
      host.label(headL);
      frames.push({ kind: "loop", label: ins.label, targetLabel: headL, endLabel: endL, stackDepth: stack.length });
      continue;
    }
    if (op === "if") {
      const cond = pop();
      const c1 = host.fresh("wif");
      const thenL = host.freshLabel("wif_t");
      const elseL = host.freshLabel("wif_e");
      const endL = host.freshLabel("wif_end");
      host.emit(`${c1} = icmp ne i32 ${cond.reg}, 0`);
      host.emitTerm(`br i1 ${c1}, label %${thenL}, label %${elseL}`);
      host.label(thenL);
      frames.push({ kind: "if", label: ins.label, targetLabel: endL, endLabel: endL, elseLabel: elseL, hasElse: false, stackDepth: stack.length });
      continue;
    }
    if (op === "br") {
      const target = resolveBr(ins.imm ?? "0");
      host.emitTerm(`br label %${target.targetLabel}`);
      continue;
    }
    if (op === "br_if") {
      const cond = pop();
      const target = resolveBr(ins.imm ?? "0");
      const c1 = host.fresh("wbr");
      const contL = host.freshLabel("wbr_c");
      host.emit(`${c1} = icmp ne i32 ${cond.reg}, 0`);
      host.emitTerm(`br i1 ${c1}, label %${target.targetLabel}, label %${contL}`);
      host.label(contL);
      continue;
    }
    if (op === "return") {
      const v = pop();
      host.emit(`store ${expectedRet} ${coerceExitVal(v)}, ptr ${exitSlot}, align 8`);
      host.emitTerm(`br label %${exitLabel}`);
      continue;
    }
    if (op === "nop") continue;
    if (op === "drop") { pop(); continue; }
    if (op === "select") {
      const c = pop(), b = pop(), a = pop();
      const c1 = host.fresh("wselc");
      const r = host.fresh("wsel");
      host.emit(`${c1} = icmp ne i32 ${c.reg}, 0`);
      host.emit(`${r} = select i1 ${c1}, ${llvmTyStr(a.ty)} ${a.reg}, ${llvmTyStr(b.ty)} ${b.reg}`);
      push(r, a.ty);
      continue;
    }
    if (op === "local.get") {
      const loc = localSlots.get(ins.imm!)!;
      const r = host.fresh("wg");
      host.emit(`${r} = load ${llvmTyStr(loc.ty)}, ptr ${loc.ptr}, align ${loc.ty === "v128" ? 16 : 8}`);
      push(r, loc.ty);
      continue;
    }
    if (op === "local.set" || op === "local.tee") {
      const loc = localSlots.get(ins.imm!)!;
      const v = pop();
      host.emit(`store ${llvmTyStr(loc.ty)} ${v.reg}, ptr ${loc.ptr}, align ${loc.ty === "v128" ? 16 : 8}`);
      if (op === "local.tee") push(v.reg, loc.ty);
      continue;
    }
    if (op === "i32.const") { push(String(parseWatNum(ins.imm!) | 0), "i32"); continue; }
    if (op === "i64.const") { push(String(BigInt(ins.imm!.replace(/_/g, ""))), "i64"); continue; }
    if (op === "f64.const") {
      const n = parseWatNum(ins.imm!);
      push(Number.isInteger(n) ? `${n}.0` : String(n), "double");
      continue;
    }
    // Base-relative pointer arithmetic: `$buf.ptr + offset` -> `getelementptr i8, ptr %base, i32 %off`!
    if (op === "i32.add") {
      const b = pop(), a = pop();
      if (a.ty === "ptr" || b.ty === "ptr") {
        const ptrV = a.ty === "ptr" ? a.reg : b.reg;
        const offV = a.ty === "ptr" ? b.reg : a.reg;
        const r = host.fresh("wgep");
        host.emit(`${r} = getelementptr inbounds i8, ptr ${ptrV}, i32 ${offV}`);
        push(r, "ptr");
      } else {
        const r = host.fresh("wa");
        host.emit(`${r} = add i32 ${a.reg}, ${b.reg}`);
        push(r, "i32");
      }
      continue;
    }
    // Memory loads (base-relative ptr!)
    if (op === "i32.load8_u" || op === "i32.load" || op === "v128.load") {
      const addr = pop();
      let ptrReg = addr.reg;
      const off = ins.imm ? parseWatNum(ins.imm) : 0;
      if (off !== 0) {
        const g = host.fresh("wmo");
        host.emit(`${g} = getelementptr inbounds i8, ptr ${ptrReg}, i32 ${off}`);
        ptrReg = g;
      }
      if (op === "i32.load8_u") {
        const b = host.fresh("wb");
        const z = host.fresh("wz");
        host.emit(`${b} = load i8, ptr ${ptrReg}, align 1`);
        host.emit(`${z} = zext i8 ${b} to i32`);
        push(z, "i32");
      } else if (op === "i32.load") {
        const w = host.fresh("ww");
        host.emit(`${w} = load i32, ptr ${ptrReg}, align 1`);
        push(w, "i32");
      } else {
        const v = host.fresh("wv");
        host.emit(`${v} = load <16 x i8>, ptr ${ptrReg}, align 1`);
        push(v, "v128");
      }
      continue;
    }
    if (op === "i32.store8" || op === "i32.store" || op === "v128.store") {
      const val = pop(), addr = pop();
      let ptrReg = addr.reg;
      const off = ins.imm ? parseWatNum(ins.imm) : 0;
      if (off !== 0) {
        const g = host.fresh("wmo");
        host.emit(`${g} = getelementptr inbounds i8, ptr ${ptrReg}, i32 ${off}`);
        ptrReg = g;
      }
      if (op === "i32.store8") {
        const t = host.fresh("wt");
        host.emit(`${t} = trunc i32 ${val.reg} to i8`);
        host.emit(`store i8 ${t}, ptr ${ptrReg}, align 1`);
      } else if (op === "i32.store") {
        host.emit(`store i32 ${val.reg}, ptr ${ptrReg}, align 1`);
      } else {
        host.emit(`store <16 x i8> ${val.reg}, ptr ${ptrReg}, align 1`);
      }
      continue;
    }

    // Scalar i32 / i64 / f64 ops
    const i32Bin: Record<string, string> = {
      "i32.sub": "sub", "i32.mul": "mul", "i32.div_s": "sdiv", "i32.div_u": "udiv",
      "i32.rem_s": "srem", "i32.rem_u": "urem", "i32.and": "and", "i32.or": "or", "i32.xor": "xor",
    };
    if (i32Bin[op]) {
      const b = pop(), a = pop(), r = host.fresh("wi");
      host.emit(`${r} = ${i32Bin[op]} i32 ${a.reg}, ${b.reg}`);
      push(r, "i32");
      continue;
    }
    if (op === "i32.shl" || op === "i32.shr_u" || op === "i32.shr_s") {
      const b = pop(), a = pop(), sh = host.fresh("wsh"), r = host.fresh("ws");
      host.emit(`${sh} = and i32 ${b.reg}, 31`);
      host.emit(`${r} = ${op === "i32.shl" ? "shl" : op === "i32.shr_u" ? "lshr" : "ashr"} i32 ${a.reg}, ${sh}`);
      push(r, "i32");
      continue;
    }
    if (op === "i32.rotl" || op === "i32.rotr") {
      const b = pop(), a = pop(), r = host.fresh("wr");
      const fn = op === "i32.rotl" ? "@llvm.fshl.i32" : "@llvm.fshr.i32";
      host.emit(`${r} = call i32 ${fn}(i32 ${a.reg}, i32 ${a.reg}, i32 ${b.reg})`);
      push(r, "i32");
      continue;
    }
    if (op === "i32.popcnt" || op === "i32.clz" || op === "i32.ctz") {
      const a = pop(), r = host.fresh("wbq");
      if (op === "i32.popcnt") host.emit(`${r} = call i32 @llvm.ctpop.i32(i32 ${a.reg})`);
      else if (op === "i32.clz") host.emit(`${r} = call i32 @llvm.ctlz.i32(i32 ${a.reg}, i1 false)`);
      else host.emit(`${r} = call i32 @llvm.cttz.i32(i32 ${a.reg}, i1 false)`);
      push(r, "i32");
      continue;
    }
    if (op === "i32.eqz") {
      const a = pop(), c = host.fresh("wc"), r = host.fresh("wz");
      host.emit(`${c} = icmp eq i32 ${a.reg}, 0`);
      host.emit(`${r} = zext i1 ${c} to i32`);
      push(r, "i32");
      continue;
    }
    const i32Cmp: Record<string, string> = {
      "i32.eq": "eq", "i32.ne": "ne",
      "i32.lt_s": "slt", "i32.lt_u": "ult", "i32.gt_s": "sgt", "i32.gt_u": "ugt",
      "i32.le_s": "sle", "i32.le_u": "ule", "i32.ge_s": "sge", "i32.ge_u": "uge",
    };
    if (i32Cmp[op]) {
      const b = pop(), a = pop(), c = host.fresh("wc"), r = host.fresh("wz");
      host.emit(`${c} = icmp ${i32Cmp[op]} i32 ${a.reg}, ${b.reg}`);
      host.emit(`${r} = zext i1 ${c} to i32`);
      push(r, "i32");
      continue;
    }
    const f64Bin: Record<string, string> = { "f64.add": "fadd", "f64.sub": "fsub", "f64.mul": "fmul", "f64.div": "fdiv" };
    if (f64Bin[op]) {
      const b = pop(), a = pop(), r = host.fresh("wf");
      host.emit(`${r} = ${f64Bin[op]} double ${a.reg}, ${b.reg}`);
      push(r, "double");
      continue;
    }
    if (op === "f64.abs" || op === "f64.floor" || op === "f64.ceil" || op === "f64.trunc") {
      const a = pop(), r = host.fresh("wfm");
      const intr = op === "f64.abs" ? "fabs" : op.slice(4);
      host.emit(`${r} = call double @llvm.${intr}.f64(double ${a.reg})`);
      push(r, "double");
      continue;
    }
    if (op === "f64.convert_i32_s" || op === "f64.convert_i32_u") {
      const a = pop(), r = host.fresh("wcv");
      host.emit(`${r} = ${op === "f64.convert_i32_s" ? "sitofp" : "uitofp"} i32 ${a.reg} to double`);
      push(r, "double");
      continue;
    }
    if (op === "i32.trunc_f64_s" || op === "i32.trunc_f64_u") {
      const a = pop(), r = host.fresh("wtr");
      host.emit(`${r} = ${op === "i32.trunc_f64_s" ? "fptosi" : "fptoui"} double ${a.reg} to i32`);
      push(r, "i32");
      continue;
    }

    // 128-bit SIMD -> native LLVM vector IR (`<16 x i8>`, `<4 x i32>`, `<2 x double>`)!
    if (op === "i8x16.splat") {
      const a = pop(), b = host.fresh("wsb"), v0 = host.fresh("wsv0"), v1 = host.fresh("wsv1");
      host.emit(`${b} = trunc i32 ${a.reg} to i8`);
      host.emit(`${v0} = insertelement <16 x i8> undef, i8 ${b}, i32 0`);
      host.emit(`${v1} = shufflevector <16 x i8> ${v0}, <16 x i8> undef, <16 x i32> zeroinitializer`);
      push(v1, "v128");
      continue;
    }
    if (op === "i32x4.splat") {
      const a = pop(), v0 = host.fresh("wsv0"), v1 = host.fresh("wsv1");
      host.emit(`${v0} = insertelement <4 x i32> undef, i32 ${a.reg}, i32 0`);
      host.emit(`${v1} = shufflevector <4 x i32> ${v0}, <4 x i32> undef, <4 x i32> zeroinitializer`);
      push(backToI8x16(v1, "<4 x i32>"), "v128");
      continue;
    }
    if (op === "f64x2.splat") {
      const a = pop(), v0 = host.fresh("wsv0"), v1 = host.fresh("wsv1");
      host.emit(`${v0} = insertelement <2 x double> undef, double ${a.reg}, i32 0`);
      host.emit(`${v1} = shufflevector <2 x double> ${v0}, <2 x double> undef, <2 x i32> zeroinitializer`);
      push(backToI8x16(v1, "<2 x double>"), "v128");
      continue;
    }
    const i8Cmp: Record<string, string> = {
      "i8x16.eq": "eq", "i8x16.ne": "ne",
      "i8x16.lt_s": "slt", "i8x16.lt_u": "ult", "i8x16.gt_s": "sgt", "i8x16.gt_u": "ugt",
      "i8x16.le_s": "sle", "i8x16.le_u": "ule", "i8x16.ge_s": "sge", "i8x16.ge_u": "uge",
    };
    if (i8Cmp[op]) {
      const b = pop(), a = pop(), c = host.fresh("wvc"), r = host.fresh("wvs");
      host.emit(`${c} = icmp ${i8Cmp[op]} <16 x i8> ${a.reg}, ${b.reg}`);
      host.emit(`${r} = sext <16 x i1> ${c} to <16 x i8>`);
      push(r, "v128");
      continue;
    }
    if (op === "i8x16.bitmask") {
      const a = pop(), msb = host.fresh("wmb"), m16 = host.fresh("wm16"), r = host.fresh("wm32");
      host.emit(`${msb} = icmp slt <16 x i8> ${a.reg}, zeroinitializer`);
      host.emit(`${m16} = bitcast <16 x i1> ${msb} to i16`);
      host.emit(`${r} = zext i16 ${m16} to i32`);
      push(r, "i32");
      continue;
    }
    if (op === "v128.and" || op === "v128.or" || op === "v128.xor") {
      const b = pop(), a = pop(), r = host.fresh("wvb");
      host.emit(`${r} = ${op.slice(5)} <16 x i8> ${a.reg}, ${b.reg}`);
      push(r, "v128");
      continue;
    }
    if (op === "v128.not") {
      const a = pop(), r = host.fresh("wvn");
      host.emit(`${r} = xor <16 x i8> ${a.reg}, <i8 -1, i8 -1, i8 -1, i8 -1, i8 -1, i8 -1, i8 -1, i8 -1, i8 -1, i8 -1, i8 -1, i8 -1, i8 -1, i8 -1, i8 -1, i8 -1>`);
      push(r, "v128");
      continue;
    }
    if (op === "v128.andnot") {
      const b = pop(), a = pop(), nb = host.fresh("wvnb"), r = host.fresh("wvan");
      host.emit(`${nb} = xor <16 x i8> ${b.reg}, <i8 -1, i8 -1, i8 -1, i8 -1, i8 -1, i8 -1, i8 -1, i8 -1, i8 -1, i8 -1, i8 -1, i8 -1, i8 -1, i8 -1, i8 -1, i8 -1>`);
      host.emit(`${r} = and <16 x i8> ${a.reg}, ${nb}`);
      push(r, "v128");
      continue;
    }
    if (op === "v128.any_true") {
      const a = pop(), b128 = host.fresh("wvt"), c = host.fresh("wvc"), r = host.fresh("wvr");
      host.emit(`${b128} = bitcast <16 x i8> ${a.reg} to i128`);
      host.emit(`${c} = icmp ne i128 ${b128}, 0`);
      host.emit(`${r} = zext i1 ${c} to i32`);
      push(r, "i32");
      continue;
    }
    if (op === "i8x16.all_true") {
      const a = pop(), nz = host.fresh("wva"), m16 = host.fresh("wvm"), c = host.fresh("wvc"), r = host.fresh("wvr");
      host.emit(`${nz} = icmp ne <16 x i8> ${a.reg}, zeroinitializer`);
      host.emit(`${m16} = bitcast <16 x i1> ${nz} to i16`);
      host.emit(`${c} = icmp eq i16 ${m16}, -1`);
      host.emit(`${r} = zext i1 ${c} to i32`);
      push(r, "i32");
      continue;
    }
    if (op === "i8x16.swizzle") {
      const idx = pop(), src = pop();
      if (typeof process !== "undefined" && process.arch === "x64") {
        // Hardware 1-cycle SSSE3/AVX2 vpshufb! Clamp idx > 15 to -128 (0x80) so OOB lanes zero identically to WASM i8x16.swizzle.
        const oob = host.fresh("wswo");
        const msk = host.fresh("wswm");
        const res = host.fresh("wswr");
        host.emit(`${oob} = icmp ugt <16 x i8> ${idx.reg}, <i8 15, i8 15, i8 15, i8 15, i8 15, i8 15, i8 15, i8 15, i8 15, i8 15, i8 15, i8 15, i8 15, i8 15, i8 15, i8 15>`);
        host.emit(`${msk} = select <16 x i1> ${oob}, <16 x i8> <i8 -128, i8 -128, i8 -128, i8 -128, i8 -128, i8 -128, i8 -128, i8 -128, i8 -128, i8 -128, i8 -128, i8 -128, i8 -128, i8 -128, i8 -128, i8 -128>, <16 x i8> ${idx.reg}`);
        host.emit(`${res} = call <16 x i8> @llvm.x86.ssse3.pshuf.b.128(<16 x i8> ${src.reg}, <16 x i8> ${msk})`);
        push(res, "v128");
        continue;
      }
      const slot = host.allocaSlot("<16 x i8>", "wsw_");
      host.emit(`store <16 x i8> ${src.reg}, ptr ${slot}, align 16`);
      let acc = "zeroinitializer";
      for (let lane = 0; lane < 16; lane++) {
        const iv = host.fresh("wswi");
        const inb = host.fresh("wswb");
        const ci = host.fresh("wswc");
        const gp = host.fresh("wswp");
        const lv = host.fresh("wswv");
        const zv = host.fresh("wswz");
        const nx = host.fresh("wswx");
        host.emit(`${iv} = extractelement <16 x i8> ${idx.reg}, i32 ${lane}`);
        host.emit(`${inb} = icmp ult i8 ${iv}, 16`);
        host.emit(`${ci} = select i1 ${inb}, i8 ${iv}, i8 0`);
        host.emit(`${gp} = getelementptr inbounds i8, ptr ${slot}, i8 ${ci}`);
        host.emit(`${lv} = load i8, ptr ${gp}, align 1`);
        host.emit(`${zv} = select i1 ${inb}, i8 ${lv}, i8 0`);
        host.emit(`${nx} = insertelement <16 x i8> ${acc}, i8 ${zv}, i32 ${lane}`);
        acc = nx;
      }
      push(acc, "v128");
      continue;
    }
    if (op === "i16x8.splat") {
      const a = pop(), h = host.fresh("wsh"), v0 = host.fresh("wsv0"), v1 = host.fresh("wsv1");
      host.emit(`${h} = trunc i32 ${a.reg} to i16`);
      host.emit(`${v0} = insertelement <8 x i16> undef, i16 ${h}, i32 0`);
      host.emit(`${v1} = shufflevector <8 x i16> ${v0}, <8 x i16> undef, <8 x i32> zeroinitializer`);
      push(backToI8x16(v1, "<8 x i16>"), "v128");
      continue;
    }
    if (op === "i16x8.add" || op === "i16x8.sub" || op === "i16x8.mul") {
      const b = pop(), a = pop(), r = host.fresh("wv8h");
      const va = castVec(a, "<8 x i16>"), vb = castVec(b, "<8 x i16>");
      host.emit(`${r} = ${op.slice(6)} <8 x i16> ${va}, ${vb}`);
      push(backToI8x16(r, "<8 x i16>"), "v128");
      continue;
    }
    if (op === "i32x4.dot_i16x8_s") {
      const b = pop(), a = pop();
      const va = castVec(a, "<8 x i16>"), vb = castVec(b, "<8 x i16>");
      const va32 = host.fresh("wda"), vb32 = host.fresh("wdb"), prod = host.fresh("wdp");
      const ev = host.fresh("wde"), od = host.fresh("wdo"), sum = host.fresh("wds");
      host.emit(`${va32} = sext <8 x i16> ${va} to <8 x i32>`);
      host.emit(`${vb32} = sext <8 x i16> ${vb} to <8 x i32>`);
      host.emit(`${prod} = mul nsw <8 x i32> ${va32}, ${vb32}`);
      host.emit(`${ev} = shufflevector <8 x i32> ${prod}, <8 x i32> undef, <4 x i32> <i32 0, i32 2, i32 4, i32 6>`);
      host.emit(`${od} = shufflevector <8 x i32> ${prod}, <8 x i32> undef, <4 x i32> <i32 1, i32 3, i32 5, i32 7>`);
      host.emit(`${sum} = add nsw <4 x i32> ${ev}, ${od}`);
      push(backToI8x16(sum, "<4 x i32>"), "v128");
      continue;
    }
    if (op === "i8x16.extract_lane_u" || op === "i8x16.extract_lane_s") {
      const a = pop(), lane = parseWatNum(ins.imm!), b = host.fresh("wex8"), r = host.fresh("wexr");
      host.emit(`${b} = extractelement <16 x i8> ${a.reg}, i32 ${lane}`);
      host.emit(`${r} = ${op === "i8x16.extract_lane_u" ? "zext" : "sext"} i8 ${b} to i32`);
      push(r, "i32");
      continue;
    }
    if (op === "i8x16.add" || op === "i8x16.sub") {
      const b = pop(), a = pop(), r = host.fresh("wv8");
      host.emit(`${r} = ${op.slice(6)} <16 x i8> ${a.reg}, ${b.reg}`);
      push(r, "v128");
      continue;
    }
    if (op === "i32x4.add" || op === "i32x4.sub" || op === "i32x4.mul") {
      const b = pop(), a = pop(), r = host.fresh("wv4");
      const va = castVec(a, "<4 x i32>"), vb = castVec(b, "<4 x i32>");
      host.emit(`${r} = ${op.slice(6)} <4 x i32> ${va}, ${vb}`);
      push(backToI8x16(r, "<4 x i32>"), "v128");
      continue;
    }
    if (op === "f64x2.add" || op === "f64x2.sub" || op === "f64x2.mul" || op === "f64x2.div") {
      const b = pop(), a = pop(), r = host.fresh("wv2");
      const va = castVec(a, "<2 x double>"), vb = castVec(b, "<2 x double>");
      const lop = op === "f64x2.add" ? "fadd" : op === "f64x2.sub" ? "fsub" : op === "f64x2.mul" ? "fmul" : "fdiv";
      host.emit(`${r} = ${lop} <2 x double> ${va}, ${vb}`);
      push(backToI8x16(r, "<2 x double>"), "v128");
      continue;
    }
    if (op === "f64x2.min" || op === "f64x2.max") {
      const b = pop(), a = pop();
      const va = castVec(a, "<2 x double>"), vb = castVec(b, "<2 x double>");
      const cmp = host.fresh("wfm"), r = host.fresh("wfr");
      host.emit(`${cmp} = fcmp ${op === "f64x2.min" ? "olt" : "ogt"} <2 x double> ${va}, ${vb}`);
      host.emit(`${r} = select <2 x i1> ${cmp}, <2 x double> ${va}, <2 x double> ${vb}`);
      push(backToI8x16(r, "<2 x double>"), "v128");
      continue;
    }
    if (op === "i32x4.min_s" || op === "i32x4.max_s" || op === "i32x4.min_u" || op === "i32x4.max_u") {
      const b = pop(), a = pop();
      const va = castVec(a, "<4 x i32>"), vb = castVec(b, "<4 x i32>");
      const pred = op === "i32x4.min_s" ? "slt" : op === "i32x4.max_s" ? "sgt" : op === "i32x4.min_u" ? "ult" : "ugt";
      const cmp = host.fresh("wim"), r = host.fresh("wir");
      host.emit(`${cmp} = icmp ${pred} <4 x i32> ${va}, ${vb}`);
      host.emit(`${r} = select <4 x i1> ${cmp}, <4 x i32> ${va}, <4 x i32> ${vb}`);
      push(backToI8x16(r, "<4 x i32>"), "v128");
      continue;
    }
    if (op === "i8x16.min_u" || op === "i8x16.max_u") {
      const b = pop(), a = pop();
      const cmp = host.fresh("wbm"), r = host.fresh("wbr");
      host.emit(`${cmp} = icmp ${op === "i8x16.min_u" ? "ult" : "ugt"} <16 x i8> ${a.reg}, ${b.reg}`);
      host.emit(`${r} = select <16 x i1> ${cmp}, <16 x i8> ${a.reg}, <16 x i8> ${b.reg}`);
      push(r, "v128");
      continue;
    }
    if (op === "i8x16.shl" || op === "i8x16.shr_u" || op === "i16x8.shl" || op === "i16x8.shr_u" || op === "i32x4.shl" || op === "i32x4.shr_u") {
      const cnt = pop(), a = pop();
      const is8 = op.startsWith("i8x16"), is16 = op.startsWith("i16x8");
      const mask = is8 ? 7 : is16 ? 15 : 31;
      const laneTy = is8 ? "i8" : is16 ? "i16" : "i32";
      const vecTy = is8 ? "<16 x i8>" : is16 ? "<8 x i16>" : "<4 x i32>";
      const nLanes = is8 ? 16 : is16 ? 8 : 4;
      const va = is8 ? a.reg : castVec(a, vecTy);
      const masked = host.fresh("wsm"), tr = host.fresh("wst"), v0 = host.fresh("wsv0"), vs = host.fresh("wsvs"), r = host.fresh("wsr");
      host.emit(`${masked} = and i32 ${cnt.reg}, ${mask}`);
      if (is8 || is16) {
        host.emit(`${tr} = trunc i32 ${masked} to ${laneTy}`);
      }
      const scalar = (is8 || is16) ? tr : masked;
      host.emit(`${v0} = insertelement ${vecTy} undef, ${laneTy} ${scalar}, i32 0`);
      host.emit(`${vs} = shufflevector ${vecTy} ${v0}, ${vecTy} undef, <${nLanes} x i32> zeroinitializer`);
      host.emit(`${r} = ${op.endsWith("shl") ? "shl" : "lshr"} ${vecTy} ${va}, ${vs}`);
      push(is8 ? r : backToI8x16(r, vecTy), "v128");
      continue;
    }
    if (op === "i32x4.extract_lane" || op === "f64x2.extract_lane") {
      const a = pop(), lane = parseWatNum(ins.imm!), r = host.fresh("wex");
      if (op === "i32x4.extract_lane") {
        const va = castVec(a, "<4 x i32>");
        host.emit(`${r} = extractelement <4 x i32> ${va}, i32 ${lane}`);
        push(r, "i32");
      } else {
        const va = castVec(a, "<2 x double>");
        host.emit(`${r} = extractelement <2 x double> ${va}, i32 ${lane}`);
        push(r, "double");
      }
      continue;
    }
    throw new Error(`WAT->LLVM unsupported instruction '${op}'`);
  }

  if (!host.isTerminated()) {
    const finalVal = stack.length > 0 ? pop() : { reg: expectedRet === "double" ? "0.0" : "0", ty: expectedRet };
    host.emit(`store ${expectedRet} ${coerceExitVal(finalVal)}, ptr ${exitSlot}, align 8`);
    host.emitTerm(`br label %${exitLabel}`);
  }
  host.label(exitLabel);
  const out = host.fresh("wat_out");
  host.emit(`${out} = load ${expectedRet}, ptr ${exitSlot}, align 8`);
  return { reg: out, ty: expectedRet };
}
